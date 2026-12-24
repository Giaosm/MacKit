// MacKit · 备份中心（后端模块）：把 Rime 用户数据备份到 WebDAV / 本地 JSON，或从中恢复。
// 只装四类：自造词 / 词频 / 万象手动排序（*.userdb）与自定义短语表。
// 方案、词库、皮肤、语法模型都能重新下载，不进包。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as paths from './paths.js';
import * as store from './store.js';
import * as exec from './exec.js';
import * as webdav from './webdav.js';
import { deployRime } from './rime.js';

const { ERR, AppError } = exec;
const { DAV_ERR } = webdav;

const PAYLOAD_TYPE = 'rime-userdata';
const PAYLOAD_VERSION = 1;
/** 本地导入的暂存文件名：`import-<16 位 hex>.json`（存 ~/.mackit/cache）。 */
const IMPORT_ID_RE = /^[a-f0-9]{16}$/;
const IMPORT_FILE_RE = /^import-[a-f0-9]{16}\.json$/;

/** 备份包里允许出现的根级名字（与安装保护名单里的「不可重建」数据一致）。 */
export function isUserDataName(name) {
  return /^[^/\\]+\.userdb$/.test(name)
    || /^custom_phrase(?:\.dict)?\.yaml$/.test(name)
    || name === 'custom_phrase.txt'
    || name === 'custom_phrase_double.txt';
}

function userDataNames() {
  if (!paths.exists(paths.RIME_DIR)) return [];
  return fs.readdirSync(paths.RIME_DIR).filter(isUserDataName);
}

/** 读取 Rime 用户数据 → JSON 信封（二进制走 base64，WebDAV 上就是一个 .json 文件）。 */
function collectPayload() {
  if (!paths.exists(paths.RIME_DIR)) {
    throw new AppError(ERR.ENV_MISSING, '还没有 Rime 用户目录', '先装一套拼音方案再备份');
  }
  const names = userDataNames();
  if (names.length === 0) {
    throw new AppError(ERR.NOT_FOUND, '没有可备份的用户数据', '目前既没有 *.userdb 也没有自定义短语表');
  }
  const files = {};
  for (const name of names) {
    const full = path.join(paths.RIME_DIR, name);
    if (fs.statSync(full).isDirectory()) {
      const entries = {};
      const walk = (dir, rel) => {
        for (const item of fs.readdirSync(dir)) {
          const r = rel ? `${rel}/${item}` : item;
          const p = path.join(dir, item);
          if (fs.statSync(p).isDirectory()) walk(p, r);
          else entries[r] = fs.readFileSync(p).toString('base64');
        }
      };
      walk(full, '');
      files[name] = { kind: 'dir', files: entries };
    } else {
      files[name] = { kind: 'file', data: fs.readFileSync(full).toString('base64') };
    }
  }
  return { type: PAYLOAD_TYPE, version: PAYLOAD_VERSION, createdAt: new Date().toISOString(), files };
}

/** 恢复前校验：信封类型、根级文件名、内部相对路径，全部白名单。 */
function validatePayload(payload) {
  if (!payload || payload.type !== PAYLOAD_TYPE || payload.version !== PAYLOAD_VERSION
      || !payload.files || typeof payload.files !== 'object' || Array.isArray(payload.files)) {
    throw new AppError(ERR.PARSE_FAILED, '备份文件格式不对', '不是本应用生成的用户数据备份');
  }
  for (const [name, entry] of Object.entries(payload.files)) {
    if (!isUserDataName(name)) {
      throw new AppError(ERR.PARSE_FAILED, '备份包含范围外的数据，拒绝恢复', name);
    }
    if (entry && entry.kind === 'dir' && entry.files && typeof entry.files === 'object') {
      for (const rel of Object.keys(entry.files)) {
        if (rel.startsWith('/') || rel.split('/').includes('..')) {
          throw new AppError(ERR.PARSE_FAILED, '备份包含非法路径，拒绝恢复', rel);
        }
      }
    } else if (!entry || entry.kind !== 'file' || typeof entry.data !== 'string') {
      throw new AppError(ERR.PARSE_FAILED, '备份内容损坏，拒绝恢复', name);
    }
  }
}

/** 解压写回 Rime 目录（调用方负责先停输入法）。 */
function applyPayload(payload) {
  fs.mkdirSync(paths.RIME_DIR, { recursive: true });
  for (const [name, entry] of Object.entries(payload.files)) {
    const dest = path.join(paths.RIME_DIR, name);
    if (entry.kind === 'dir') {
      fs.mkdirSync(dest, { recursive: true });
      for (const [rel, data] of Object.entries(entry.files)) {
        const file = path.join(dest, rel);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, Buffer.from(data, 'base64'));
      }
    } else {
      fs.writeFileSync(dest, Buffer.from(entry.data, 'base64'));
    }
  }
}

/** 恢复前关掉鼠须管：*.userdb 是 LevelDB，输入法开着时写回可能损坏。 */
async function stopSquirrel(ctx) {
  const ps = await exec.run('ps', ['-axo', 'pid=,command='], { timeoutMs: 15_000 });
  const pids = String(ps.stdout || '').split('\n')
    .map((line) => /^\s*(\d+)\s+(.+)$/.exec(line))
    .filter((m) => m && (m[2].trim() === paths.SQUIRREL_BIN || m[2].trim().startsWith(`${paths.SQUIRREL_BIN} `)))
    .map((m) => Number(m[1]));
  for (const pid of pids) {
    try { process.kill(pid, 'SIGTERM'); ctx.log('info', `已关闭鼠须管（pid ${pid}）`); }
    catch { /* 已退出 */ }
  }
  if (!pids.length) { ctx.log('info', '鼠须管当前没在运行，无需关闭'); return; }

  const waitGone = async (list, timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!list.some((pid) => exec.isPidAlive(pid))) return true;
      if (ctx.signal && ctx.signal.aborted) throw new AppError(ERR.CANCELLED, '任务已取消');
      await new Promise((resolve) => { setTimeout(resolve, 150); });
    }
    return !list.some((pid) => exec.isPidAlive(pid));
  };
  if (await waitGone(pids, 5_000)) { ctx.log('ok', '鼠须管已退出'); return; }

  const alive = pids.filter((pid) => exec.isPidAlive(pid));
  ctx.log('warn', `鼠须管未在 5s 内退出（pid ${alive.join('、')}），尝试强制结束`);
  for (const pid of alive) { try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ } }
  if (!(await waitGone(alive, 1_500))) {
    const left = alive.filter((pid) => exec.isPidAlive(pid));
    throw new AppError(ERR.CMD_FAILED, '无法关闭鼠须管，已中止恢复以免损坏用户词库',
      `仍存活的 pid：${left.join('、')}；请手动退出鼠须管后重试`);
  }
  ctx.log('ok', '鼠须管已强制退出');
}

/** 可被任务取消打断的等待（上传重名重试等场景用）。 */
function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) { reject(new AppError(ERR.CANCELLED, '任务已取消')); return; }
    let timer = null;
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AppError(ERR.CANCELLED, '任务已取消'));
    };
    timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function readConfig(ctx) {
  const cfg = store.readWebdav();
  if (!cfg.url) {
    throw new AppError(DAV_ERR.CONFIG, '请先填写 WebDAV 服务器地址');
  }
  return cfg;
}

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

/** 上传一份用户数据到 WebDAV，返回备份文件名。
 *  名字只精确到秒：同一秒内连传两次会覆盖云端旧备份（恢复前备份尤其危险），所以先查重再传。 */
async function uploadNow(ctx, cfg, avoidName = null) {
  const payload = collectPayload();
  let name = webdav.buildBackupName();
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const { items } = await webdav.listBackups(cfg, { signal: ctx.signal });
    if (name !== avoidName && !items.some((it) => it.name === name)) break;
    await abortableSleep(1_100, ctx.signal);
    name = webdav.buildBackupName();
  }
  ctx.log('info', `待上传：${name}（${Object.keys(payload.files).length} 项用户数据）`);
  await webdav.ensureCollection(cfg, webdav.remoteDirUrl(cfg), { signal: ctx.signal });
  await webdav.uploadBackup(cfg, name, JSON.stringify(payload), { signal: ctx.signal });
  ctx.log('ok', `已上传到 WebDAV：${name}`);
  return name;
}

/** 清理 1 小时前遗留的导入暂存文件（任务被取消 / 上传后未提交任务）。 */
function cleanupStaleImports() {
  try {
    const cutoff = Date.now() - 60 * 60 * 1000;
    for (const name of fs.readdirSync(paths.CACHE_DIR)) {
      if (!IMPORT_FILE_RE.test(name)) continue;
      const full = path.join(paths.CACHE_DIR, name);
      try { if (fs.statSync(full).mtimeMs < cutoff) fs.rmSync(full, { force: true }); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

/** 解析并校验备份 JSON 文本，返回 payload。 */
function parsePayloadText(text) {
  let payload;
  try { payload = JSON.parse(text); } catch { throw new AppError(ERR.PARSE_FAILED, '备份文件不是合法 JSON'); }
  validatePayload(payload);
  return payload;
}

/** 本地导出：生成与 WebDAV 备份相同格式的 JSON 文件内容。 */
export function buildLocalBackup() {
  const payload = collectPayload();
  return { name: webdav.buildBackupName(), text: JSON.stringify(payload) };
}

/** 本地导入第一步：校验上传内容并暂存到 cache，返回任务用的短 id。 */
export function stageLocalImport(raw) {
  const text = String(raw == null ? '' : raw);
  if (!text.trim()) throw new AppError(ERR.PARSE_FAILED, '备份文件为空');
  const payload = parsePayloadText(text);
  paths.ensureDirs();
  cleanupStaleImports();
  const id = crypto.randomBytes(8).toString('hex');
  const file = path.join(paths.CACHE_DIR, `import-${id}.json`);
  try {
    fs.writeFileSync(file, text, { encoding: 'utf8', mode: 0o600 });
  } catch (err) {
    throw new AppError(ERR.IO_ERROR, '暂存导入文件失败', String(err && err.message));
  }
  return { id, count: Object.keys(payload.files).length };
}

/** 本地导入前把当前用户数据另存一份到 ~/.mackit/backups/。 */
function saveLocalPreImport(ctx) {
  const { name, text } = buildLocalBackup();
  const dir = path.join(paths.MACKIT_DIR, 'backups');
  const dest = path.join(dir, `pre-import-${name}`);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(dest, text, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(dest, 0o600); } catch { /* ignore */ }
  } catch (err) {
    throw new AppError(ERR.IO_ERROR, '保存导入前备份失败', `${dest}: ${err && err.message}`);
  }
  ctx.log('ok', `当前数据已另存：${dest}`);
}

/** 恢复类任务的公共收尾步骤：关闭输入法 → 写回用户数据 → 重新部署。 */
function restoreTailSteps(getPayload) {
  return [
    { id: 'stop', title: '关闭鼠须管', run: async (ctx) => { await stopSquirrel(ctx); } },
    {
      id: 'apply', title: '写回用户数据',
      run: async (ctx) => {
        applyPayload(getPayload());
        ctx.log('ok', '已写回：自造词 / 词频 / 手动排序 / 自定义短语表');
      },
    },
    { id: 'deploy', title: '重新部署', run: async (ctx) => { await deployRime(ctx); } },
  ];
}

const actions = {
  /** 从本地上传的备份文件恢复：校验 → 本地另存当前数据 → 停输入法 → 写回 → 部署。 */
  local_import: {
    title: '从本地文件导入',
    destructive: true,
    steps: (params) => {
      let payloadRef = null;
      const id = String(params.id || '');
      return [
        {
          id: 'read', title: '读取并校验备份文件',
          run: async (ctx) => {
            if (!IMPORT_ID_RE.test(id)) throw new AppError(ERR.PARSE_FAILED, '导入标识无效', '请重新选择文件');
            const file = path.join(paths.CACHE_DIR, `import-${id}.json`);
            let text;
            try { text = fs.readFileSync(file, 'utf8'); }
            catch { throw new AppError(ERR.NOT_FOUND, '导入文件不存在或已过期', '请重新选择文件'); }
            try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
            payloadRef = parsePayloadText(text);
            ctx.log('ok', `校验通过（${Object.keys(payloadRef.files).length} 项）`);
          },
        },
        {
          id: 'prebackup', title: '先把当前数据另存到本地',
          run: async (ctx) => {
            if (userDataNames().length) saveLocalPreImport(ctx);
            else ctx.log('info', '当前没有用户数据，跳过导入前备份');
          },
        },
        ...restoreTailSteps(() => payloadRef),
      ];
    },
  },

  /** 备份到 WebDAV：只收集自造词 / 词频 / 手动排序 / 自定义短语表。 */
  webdav_backup: {
    title: '备份到 WebDAV',
    destructive: false,
    steps: () => {
      let cfgRef = null;
      return [
        {
          id: 'config', title: '检查 WebDAV 配置',
          run: async (ctx) => {
            cfgRef = await readConfig(ctx);
            ctx.log('info', `服务器：${webdav.remoteDirUrl(cfgRef)}`);
          },
        },
        {
          id: 'upload', title: '上传用户数据',
          run: async (ctx) => { await uploadNow(ctx, cfgRef); },
        },
      ];
    },
  },

  /** 从 WebDAV 恢复：校验 → 恢复前再传一份当前数据 → 停输入法 → 写回 → 部署。 */
  webdav_restore: {
    title: '从 WebDAV 恢复',
    destructive: true,
    steps: (params) => {
      let cfgRef = null;
      let payloadRef = null;
      const name = String(params.name || '');
      return [
        {
          id: 'guard', title: '校验备份文件',
          run: async (ctx) => {
            if (!webdav.isAllowedBackupName(name)) {
              throw new AppError(DAV_ERR.NAME, '备份文件名不合法', name);
            }
            cfgRef = await readConfig(ctx);
            const text = await webdav.downloadBackup(cfgRef, name, { signal: ctx.signal });
            payloadRef = parsePayloadText(text);
            ctx.log('ok', `校验通过：${name}（${Object.keys(payloadRef.files).length} 项）`);
          },
        },
        {
          id: 'prebackup', title: '先把当前数据也传上云',
          run: async (ctx) => {
            if (userDataNames().length) await uploadNow(ctx, cfgRef, name);
            else ctx.log('info', '当前没有用户数据，跳过恢复前备份');
          },
        },
        ...restoreTailSteps(() => payloadRef),
      ];
    },
  },

  /** 删除云端备份记录。 */
  webdav_delete: {
    title: '删除 WebDAV 备份',
    destructive: true,
    steps: (params) => {
      let cfgRef = null;
      const name = String(params.name || '');
      return [
        {
          id: 'guard', title: '校验文件名',
          run: async (ctx) => {
            if (!webdav.isAllowedBackupName(name)) throw new AppError(DAV_ERR.NAME, '备份文件名不合法');
            cfgRef = await readConfig(ctx);
            ctx.log('ok', `待删除：${name}`);
          },
        },
        {
          id: 'delete', title: '删除远程备份（DELETE）',
          run: async (ctx) => {
            await webdav.deleteBackup(cfgRef, name, { signal: ctx.signal });
            ctx.log('ok', `已请求删除：${name}`);
          },
        },
        {
          id: 'verify', title: '确认已删除',
          run: async (ctx) => {
            const { items } = await webdav.listBackups(cfgRef, { signal: ctx.signal });
            if (items.some((it) => it.name === name)) {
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
  queries: { webdavList },
};
