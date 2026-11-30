// MacKit · 备份中心（后端模块）：WebDAV 备份 / 恢复 / 删除

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as paths from './paths.js';
import * as store from './store.js';
import * as exec from './exec.js';
import * as git from './git.js';
import * as webdav from './webdav.js';

const { ERR, AppError } = exec;
const { DAV_ERR } = webdav;

const GIT_KEYS = git.GIT_KEYS;

// 工具
const readTextSafe = paths.readTextSafe;

const runGit = git.run;

// 导出（收集）
/** 雾凇拼音（rime-ice）遗留的补丁文件：MacKit 只维护万象，这些不再备份/恢复。 */
const LEGACY_RIME_RE = /^(rime_ice|double_pinyin[\w-]*|melt_eng|radical_pinyin|t9)\.custom\.yaml$/;

/** Rime 目录下需要备份的配置文件清单（*.custom.yaml 原文）。 */
function collectRimeFiles() {
  const out = [];
  try {
    for (const name of fs.readdirSync(paths.RIME_DIR).sort()) {
      if (!name.endsWith('.custom.yaml') || LEGACY_RIME_RE.test(name)) continue;
      const text = readTextSafe(`${paths.RIME_DIR}/${name}`);
      if (text !== null) out.push({ name, text });
    }
  } catch { /* Rime 目录不存在（未安装）→ 空清单 */ }
  return out;
}

/** 已装的语法模型清单（只记名字与大小，模型文件本体不打包）。 */
function collectGrammarModels() {
  const out = [];
  try {
    for (const name of fs.readdirSync(paths.RIME_DIR).sort()) {
      if (!name.endsWith('.gram')) continue;
      try { out.push({ name, size: fs.statSync(`${paths.RIME_DIR}/${name}`).size }); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return out;
}

/** 单个用户词典文本的体积上限（信封总上限 32MB，留足余量）。 */
const USERDICT_MAX_BYTES = 8 * 1024 * 1024;
const DICT_MANAGER = paths.RIME_DICT_MANAGER;

// 导出用户词典（`*.userdb` LevelDB 目录 → Rime 标准文本）。
async function collectUserDicts(ctx) {
  const out = [];
  let names = [];
  try {
    names = fs.readdirSync(paths.RIME_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.endsWith('.userdb'))
      .map((d) => d.name.slice(0, -'.userdb'.length))
      .sort();
  } catch { return out; }                       // Rime 目录不存在（未安装）
  if (!names.length) return out;
  if (!paths.exists(DICT_MANAGER)) {
    ctx.log('warn', '未找到 rime_dict_manager（Squirrel 未安装？），本次备份不含用户词典');
    return out;
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mackit-userdb-'));
  try {
    for (const name of names) {
      const work = path.join(tmpRoot, name);
      const outFile = path.join(work, `${name}.userdb.txt`);
      try {
        fs.mkdirSync(work, { recursive: true });
        fs.cpSync(`${paths.RIME_DIR}/${name}.userdb`, path.join(work, `${name}.userdb`), { recursive: true });
      } catch (err) {
        ctx.log('warn', `用户词典 ${name} 复制失败，本次不含该词典：${err && err.message}`);
        continue;
      }
      const res = await exec.run(DICT_MANAGER, ['-e', name, outFile], { cwd: work, timeoutMs: 180_000 });
      if (res.code !== 0) {
        ctx.log('warn', `用户词典 ${name} 导出失败（退出码 ${res.code}），本次不含该词典：${paths.tailLines(res.stderr)}`);
        continue;
      }
      let text = '';
      try { text = fs.readFileSync(outFile, 'utf8'); } catch { text = ''; }
      if (!text) { ctx.log('warn', `用户词典 ${name} 导出结果为空，跳过`); continue; }
      const bytes = Buffer.byteLength(text, 'utf8');
      if (bytes > USERDICT_MAX_BYTES) {
        ctx.log('warn', `用户词典 ${name} 文本过大（${Math.round(bytes / 1024)} KB），超过单份上限，跳过`);
        continue;
      }
      const count = text.split('\n').filter((l) => l && !l.startsWith('#')).length;
      out.push({ name, text });
      ctx.log('ok', `已导出用户词典 ${name}（${count} 条，${Math.round(bytes / 1024)} KB）`);
    }
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* 临时目录清理失败不影响备份 */ }
  }
  return out;
}

// 收集备份数据（payload 本体，不含信封）。
async function collectData(ctx) {
  const gitCfg = {};
  for (const key of GIT_KEYS) {
    const v = await git.config(key);
    if (v !== null && v !== '') gitCfg[key] = v;
  }
  // 用户词典要跑 rime_dict_manager（子进程），放在最后收集，失败只降级不中断备份
  const userDicts = await collectUserDicts(ctx);
  return {
    // 移除，这个文件没有任何代码读取；备份它只会让信封里多一段永远用不上的数据。
    git: gitCfg,
    github: await git.readCredential(),
    // userDicts：用户词典文本（个人词频 / 自造词）。唯一无法重建的数据，优先级最高。
    rime: { files: collectRimeFiles(), grammarModels: collectGrammarModels(), userDicts },
  };
}

// 信封校验 + 应用（WebDAV 恢复复用）
function validatePayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new AppError(ERR.PARSE_FAILED, '备份文件格式不正确：应为 JSON 对象');
  }
  if (payload.app !== 'MacKit') {
    throw new AppError(ERR.PARSE_FAILED, `不是 MacKit 的备份文件（app=${JSON.stringify(payload.app || null)}）`);
  }
  if (payload.version !== 1) {
    throw new AppError(ERR.PARSE_FAILED, `不支持的备份版本：${String(payload.version)}（本机支持 version=1）`);
  }
  const data = payload.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new AppError(ERR.PARSE_FAILED, '备份文件缺少 data 字段');
  }
  return { createdAt: typeof payload.createdAt === 'number' ? payload.createdAt : null, data };
}

/** 应用 Rime 配置文件清单（纯文件写入）。 */
function applyRimeFiles(ctx, files) {
  if (!Array.isArray(files) || files.length === 0) { ctx.log('info', '备份中无 Rime 配置文件，跳过'); return; }
  if (!paths.exists(paths.RIME_DIR)) fs.mkdirSync(paths.RIME_DIR, { recursive: true });
  for (const f of files) {
    if (!f || typeof f.name !== 'string' || !/^[A-Za-z0-9_.-]+\.custom\.yaml$/.test(f.name)) {
      ctx.log('warn', `跳过非法文件名：${f && f.name}`);
      continue;
    }
    // 老备份里可能带着雾凇的补丁：只留万象，别再写回 Rime 目录
    if (LEGACY_RIME_RE.test(f.name)) {
      ctx.log('info', `跳过雾凇遗留配置：${f.name}`);
      continue;
    }
    if (typeof f.text !== 'string') {
      // 不静默跳过：否则恢复后「少了一个配置文件」这件事在日志里完全看不出来
      ctx.log('warn', `跳过内容缺失的 Rime 配置：${f && f.name}`);
      continue;
    }
    paths.writeText(`${paths.RIME_DIR}/${f.name}`, f.text);
    ctx.log('ok', `已写入 Rime 配置：${f.name}`);
  }
}

// 恢复用户词典：落 txt → 挪开现有 userdb → `-i` 导入 → 交给后续「重新部署」加载。
async function applyUserDicts(ctx, dicts) {
  const list = Array.isArray(dicts) ? dicts : [];
  if (!list.length) { ctx.log('info', '备份中无用户词典，跳过'); return; }
  if (!paths.exists(DICT_MANAGER)) {
    ctx.log('warn', '未找到 rime_dict_manager，无法恢复用户词典（请确认 Squirrel 已安装）');
    return;
  }
  if (!paths.exists(paths.RIME_DIR)) fs.mkdirSync(paths.RIME_DIR, { recursive: true });
  for (const d of list) {
    if (!d || typeof d.name !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(d.name) || typeof d.text !== 'string') {
      ctx.log('warn', `跳过非法的用户词典条目：${d && d.name}`);
      continue;
    }
    const name = d.name;
    const txtPath = `${paths.RIME_DIR}/${name}.userdb.txt`;
    try { paths.writeText(txtPath, d.text); }
    catch (err) { throw new AppError(ERR.IO_ERROR, `写入 ${name}.userdb.txt 失败`, String(err && err.message)); }

    const dbPath = `${paths.RIME_DIR}/${name}.userdb`;
    // 旧的 db 只**临时**挪开（导入期间腾出路径给新库），成功后立即删除 —— 不保留任何 .bak 留档。
    const parkedPath = `${dbPath}.restore-tmp`;
    let parked = false;
    if (paths.exists(dbPath)) {
      try { fs.rmSync(parkedPath, { recursive: true, force: true }); } catch { /* 上次中断的残留 */ }
      try {
        fs.renameSync(dbPath, parkedPath);
        parked = true;
      } catch (err) {
        throw new AppError(ERR.IO_ERROR, `无法挪开现有词典 ${name}.userdb`, String(err && err.message));
      }
    }

    const res = await exec.run(DICT_MANAGER, ['-i', name, txtPath], { cwd: paths.RIME_DIR, timeoutMs: 300_000 });
    if (res.code !== 0) {
      // 回滚：失败的恢复不能把现状弄坏。删掉可能生成了一半的新 db，把挪开的旧库放回去。
      try { fs.rmSync(dbPath, { recursive: true, force: true }); } catch { /* ignore */ }
      if (parked) {
        try { fs.renameSync(parkedPath, dbPath); ctx.log('warn', `已回滚 ${name}.userdb（导入失败，现有词典不受影响）`); }
        catch { ctx.log('warn', `回滚 ${name}.userdb 失败，原词典仍在 ${parkedPath}`); }
      }
      throw new AppError(ERR.CMD_FAILED, `用户词典 ${name} 导入失败（退出码 ${res.code}）`, paths.tailLines(res.stderr));
    }
    // 成功 → 清理临时挪开的旧库（用户明确不要留档）
    if (parked) { try { fs.rmSync(parkedPath, { recursive: true, force: true }); } catch { /* 占用中，重启后自清 */ } }
    const summary = String(res.stdout || '').trim().split('\n').filter(Boolean).pop() || '';
    ctx.log('ok', `用户词典 ${name} 已导入${summary ? `（${summary}）` : ''}`);
  }
  ctx.log('info', '下一步「重新部署输入法」会让 Squirrel 加载这份词典');
}

// 共享步骤生成器：把备份信封「应用到本机」的 5 步（validate / git / github /
function applyPayloadSteps(getPayload) {
  return [
    {
      id: 'validate', title: '校验备份文件',
      run: async (ctx) => {
        const { createdAt } = validatePayload(getPayload());
        ctx.log('ok', createdAt ? `备份创建于 ${new Date(createdAt).toLocaleString()}` : '备份（无创建时间戳）');
      },
    },
    {
      id: 'git', title: '恢复 Git 全局配置',
      run: async (ctx) => {
        const { data } = validatePayload(getPayload());
        const git = (data.git && typeof data.git === 'object') ? data.git : null;
        if (!git || Object.keys(git).length === 0) { ctx.log('info', '备份中无 Git 配置，跳过'); return; }
        const installed = await runGit(['--version']);
        if (installed.code !== 0) throw new AppError(ERR.ENV_MISSING, '未检测到 Git，无法恢复 Git 全局配置');
        let applied = 0;
        for (const key of GIT_KEYS) {
          const value = git[key];
          if (value == null || typeof value !== 'string') continue;
          const res = await runGit(['config', '--global', key, value]);
          if (res.code !== 0) throw new AppError(ERR.CMD_FAILED, `设置 ${key} 失败`, res.stderr.trim());
          ctx.log('ok', `git config --global ${key}`);
          applied += 1;
        }
        ctx.log('ok', `Git 全局配置已恢复 ${applied} 项`);
      },
    },
    {
      id: 'github', title: '恢复 GitHub 凭据（钥匙串）',
      run: async (ctx) => {
        const { data } = validatePayload(getPayload());
        const gh = data.github;
        if (!gh || typeof gh !== 'object' || !gh.username || !gh.token) { ctx.log('info', '备份中无 GitHub 凭据，跳过'); return; }
        const res = await git.storeCredential(gh.username, gh.token);
        if (res.code !== 0) throw new AppError(ERR.CMD_FAILED, '写入钥匙串失败', res.stderr.trim());
        ctx.log('ok', `GitHub 凭据已写入钥匙串（用户名 ${String(gh.username)}，Token 不记录）`);
      },
    },
    {
      id: 'rime', title: '恢复 Rime 配置',
      run: async (ctx) => {
        const { data } = validatePayload(getPayload());
        applyRimeFiles(ctx, data.rime && data.rime.files);
        const grams = (data.rime && Array.isArray(data.rime.grammarModels)) ? data.rime.grammarModels : [];
        const missing = grams.filter((g) => g && g.name && !paths.exists(`${paths.RIME_DIR}/${g.name}`));
        if (missing.length) {
          ctx.log('warn', `备份记录了模型文件但本机未安装（模型本体不打包）：${missing.map((g) => g.name).join('、')}——请到「Rime 输入法」重新下载`);
        }
      },
    },
    {
      id: 'userdict', title: '恢复用户词典（个人词频 / 自造词）',
      run: async (ctx) => {
        const { data } = validatePayload(getPayload());
        await applyUserDicts(ctx, data.rime && data.rime.userDicts);
      },
    },
    {
      id: 'deploy', title: '重新部署输入法',
      run: async (ctx) => {
        const { data } = validatePayload(getPayload());
        const hasRime = data.rime && Array.isArray(data.rime.files) && data.rime.files.length > 0;
        // 用户词典也是「必须部署才生效」的变更（Squirrel 在 reload 时才重新加载 userdb）
        const hasUserDict = data.rime && Array.isArray(data.rime.userDicts) && data.rime.userDicts.length > 0;
        if (!hasRime && !hasUserDict) { ctx.log('info', '无 Rime 配置变更，跳过部署'); return; }
        if (!paths.exists(paths.SQUIRREL_BIN)) { ctx.log('warn', '未找到 Squirrel，请手动重新部署（菜单栏「重新部署」）'); return; }
        const res = await exec.run(paths.SQUIRREL_BIN, ['--reload'], { timeoutMs: 60_000 });
        if (res.code === 0) ctx.log('ok', '重新部署完成');
        else ctx.log('warn', `重新部署命令返回码 ${res.code}，如未生效请手动重新部署`);
      },
    },
  ];
}

// WebDAV 备份

/** WebDAV 列表查询（GET /api/webdav/backups）。 */
async function webdavList() {
  const cfg = store.readWebdav();
  if (!cfg.url) return { configured: false, count: 0, items: [] };
  const { count, items } = await webdav.listBackups(cfg, { timeoutMs: 15_000 });
  return {
    configured: true,
    count,
    items: items.map((it) => ({ name: it.name, lastModified: it.lastModified, size: it.size })),
  };
}

const actions = {
  // 备份到 WebDAV（上传信封）
  webdav_backup: {
    title: '备份到 WebDAV',
    destructive: false,
    steps: (params) => {
      /** @type {object|null} */
      let cfgRef = null;
      /** @type {object|null} */
      let payloadRef = null;
      /** @type {string|null} */
      let nameRef = null;
      return [
        {
          id: 'config', title: '读取 WebDAV 配置',
          run: async (ctx) => {
            cfgRef = store.readWebdav();
            if (!cfgRef.url) throw new AppError(DAV_ERR.CONFIG, '请先在「WebDAV 设置」中填写服务器地址');
            ctx.log('ok', `目标服务器：${cfgRef.url}（${cfgRef.username ? '已设置账号' : '匿名'}）`);
          },
        },
        {
          id: 'collect', title: '收集本机设置',
          run: async (ctx) => {
            payloadRef = { app: 'MacKit', version: 1, createdAt: Date.now(), data: await collectData(ctx) };
            if (payloadRef.data.github) ctx.log('ok', '已收集本机设置（含钥匙串 GitHub 凭据，绝不写日志）');
            else ctx.log('warn', '未读到钥匙串 GitHub 凭据（可能未配置，或读取被拒绝 / 超时）——本次备份不含 Token');
          },
        },
        {
          id: 'ensure', title: '确保远程目录',
          run: async (ctx) => {
            await webdav.ensureCollection(cfgRef, webdav.remoteDirUrl(cfgRef), { signal: ctx.signal });
            ctx.log('ok', '远程目录已就绪');
          },
        },
        {
          id: 'upload', title: '上传备份（PUT）',
          run: async (ctx) => {
            nameRef = (typeof params.name === 'string' && params.name) ? params.name : webdav.buildBackupName();
            if (!webdav.isAllowedBackupName(nameRef)) throw new AppError(DAV_ERR.NAME, '备份文件名不合法');
            const text = JSON.stringify(payloadRef, null, 2);
            await webdav.uploadBackup(cfgRef, nameRef, text, { signal: ctx.signal });
            ctx.log('ok', `已上传：${nameRef}`);
          },
        },
        {
          id: 'verify', title: '校验上传结果',
          run: async (ctx) => {
            const { items } = await webdav.listBackups(cfgRef, { signal: ctx.signal });
            if (!items.some((it) => it.name === nameRef)) {
              throw new AppError(ERR.CMD_FAILED, '上传后未在远程目录找到该文件，请检查服务器行为');
            }
            ctx.log('ok', `远程已确认：${nameRef}`);
          },
        },
      ];
    },
  },

  // 从 WebDAV 恢复（下载 + 复用导入 7 步）
  webdav_restore: {
    title: '从 WebDAV 恢复备份',
    destructive: true,
    steps: (params) => {
      /** @type {object|null} */
      let cfgRef = null;
      /** @type {object|null} */
      let payloadRef = null;
      return [
        {
          id: 'connect', title: '连接 WebDAV',
          run: async (ctx) => {
            cfgRef = store.readWebdav();
            if (!cfgRef.url) throw new AppError(DAV_ERR.CONFIG, '请先在「WebDAV 设置」中填写服务器地址');
            await webdav.testConnection(cfgRef, { signal: ctx.signal });
            ctx.log('ok', `WebDAV 连接正常：${cfgRef.url}`);
          },
        },
        {
          id: 'download', title: '下载备份文件',
          run: async (ctx) => {
            const name = String(params.name || '');
            if (!webdav.isAllowedBackupName(name)) throw new AppError(DAV_ERR.NAME, '备份文件名不合法');
            const text = await webdav.downloadBackup(cfgRef, name, { signal: ctx.signal });
            try {
              payloadRef = JSON.parse(text);
            } catch (err) {
              throw new AppError(ERR.PARSE_FAILED, '下载到的备份文件不是合法 JSON', String(err && err.message));
            }
            ctx.log('ok', `已下载：${name}`);
          },
        },
        ...applyPayloadSteps(() => payloadRef),
      ];
    },
  },

  // 删除远程记录
  webdav_delete: {
    title: '删除 WebDAV 备份',
    destructive: true,
    steps: (params) => {
      /** @type {object|null} */
      let cfgRef = null;
      const nameRef = String(params.name || '');
      return [
        {
          id: 'guard', title: '校验文件名',
          run: async (ctx) => {
            if (!webdav.isAllowedBackupName(nameRef)) throw new AppError(DAV_ERR.NAME, '备份文件名不合法');
            ctx.log('ok', `待删除：${nameRef}`);
          },
        },
        {
          id: 'delete', title: '删除远程备份（DELETE）',
          run: async (ctx) => {
            cfgRef = store.readWebdav();
            if (!cfgRef.url) throw new AppError(DAV_ERR.CONFIG, '请先在「WebDAV 设置」中填写服务器地址');
            await webdav.deleteBackup(cfgRef, nameRef, { signal: ctx.signal });
            ctx.log('ok', `已请求删除：${nameRef}`);
          },
        },
        {
          id: 'verify', title: '确认已删除',
          run: async (ctx) => {
            const { items } = await webdav.listBackups(cfgRef, { signal: ctx.signal });
            if (items.some((it) => it.name === nameRef)) {
              throw new AppError(ERR.CMD_FAILED, '删除后该文件仍存在，请检查服务器行为');
            }
            ctx.log('ok', '远程已确认删除');
          },
        },
      ];
    },
  },
};

export default {
  id: 'backup',
  actions,
  queries: {
    webdavList,
  },
};
