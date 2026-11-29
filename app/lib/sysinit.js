// MacKit · 系统初始化（后端模块）

import os from 'node:os';
import * as exec from './exec.js';
import * as git from './git.js';

const { ERR, AppError } = exec;

/** 允许写入的 Git 全局配置键（白名单，防止任意键注入；唯一事实源见 lib/git.js） */
const GIT_KEYS = git.GIT_KEYS;

// 日志用的 URL 脱敏：`http://user:pass@host:8080` → `http://***@host:8080`。
function maskUrlCredentials(v) {
  const s = String(v == null ? '' : v);
  if (!s.includes('@')) return s;
  try {
    const u = new URL(s);
    if (!u.username && !u.password) return s;
    u.username = u.username ? '***' : '';
    u.password = '';
    return u.toString();
  } catch { return '<含凭据的值，已隐去>'; }
}

// 生成首次运行的占位建议值：一律不含任何姓氏/邮箱/GitHub ID 字面量。
function suggestions() {
  let userName = '';
  try { userName = os.userInfo().username || ''; } catch { userName = ''; }
  return {
    'user.name': userName,
    'user.email': '',
    'safe.directory': '*',
    'http.proxy': '',
    'https.proxy': '',
    'credential.helper': 'osxkeychain',
  };
}

/** 归一化 Git 变更项（数组或对象皆可，键必须在白名单内）。 */
function normalizeChanges(params) {
  const out = [];
  if (Array.isArray(params.changes)) {
    for (const it of params.changes) if (it && it.key) out.push({ key: String(it.key), value: it.value == null ? '' : String(it.value) });
  } else if (params.changes && typeof params.changes === 'object') {
    for (const [k, v] of Object.entries(params.changes)) out.push({ key: k, value: v == null ? '' : String(v) });
  }
  return out.filter((c) => GIT_KEYS.includes(c.key));
}

// 只读查询
async function queryState() {
  const gitInfo = {
    installed: false, // 由下方 dirExistsIsGit() 覆盖
    userName: await git.config('user.name'),
    userEmail: await git.config('user.email'),
    safeDirectory: await git.config('safe.directory'),
    httpProxy: await git.config('http.proxy'),
    httpsProxy: await git.config('https.proxy'),
    credentialHelper: await git.config('credential.helper'),
  };
  const gitInstalled = await dirExistsIsGit();
  gitInfo.installed = gitInstalled;

  const sug = suggestions();
  const gitForm = GIT_KEYS.map((key) => ({
    key, label: key,
    current: gitInfo[keyToField(key)],
    placeholder: sug[key],
  }));

  const tokenExistsFlag = gitInstalled ? await git.credentialExists() : false;

  return {
    git: gitInfo,
    gitForm,
    tokenExists: tokenExistsFlag,
  };
}

function keyToField(key) {
  return {
    'user.name': 'userName',
    'user.email': 'userEmail',
    'safe.directory': 'safeDirectory',
    'http.proxy': 'httpProxy',
    'https.proxy': 'httpsProxy',
    'credential.helper': 'credentialHelper',
  }[key];
}

async function dirExistsIsGit() {
  const res = await git.run(['--version']);
  return res.code === 0;
}

// 动作定义
const actions = {
  /** 应用 Git 全局配置变更（只应用发生变化的项） */
  apply_git_config: {
    title: '应用 Git 全局配置变更',
    destructive: true,
    steps: (params) => [{
      id: 'git_config', title: 'Git 全局配置',
      run: async (ctx) => {
        const installed = await git.run(['--version']);
        if (installed.code !== 0) {
          throw new AppError(ERR.ENV_MISSING, '未检测到 Git，请先运行 `brew install git` 或从官网下载安装');
        }
        const changes = normalizeChanges(params);
        if (changes.length === 0) { ctx.log('warn', '没有需要应用的变更项'); return; }
        let applied = 0;
        for (const { key, value } of changes) {
          const cur = await git.config(key);
          if ((cur === null && value === '') || cur === value) {
            ctx.log('info', `跳过未变更项：${key}`);
            continue;
          }
          const shown = key.includes('proxy') ? maskUrlCredentials(value) : JSON.stringify(value);
          ctx.log('info', `git config --global ${key} ${shown}`);
          const res = await git.run(['config', '--global', key, value]);
          if (res.code !== 0) throw new AppError(ERR.CMD_FAILED, `设置 ${key} 失败`, res.stderr.trim());
          applied += 1;
        }
        ctx.log('ok', `已应用 ${applied} 条变更（共提交 ${changes.length} 项）`);
      },
    }],
  },

  /** 写入 GitHub Token 到钥匙串（不落盘） */
  store_token: {
    title: '写入 GitHub Token',
    destructive: true,
    steps: (params) => [{
      id: 'token', title: '写入钥匙串',
      run: async (ctx) => {
        const username = String(params.username || '').trim();
        const token = String(params.token || '');
        if (!username) throw new AppError(ERR.PARSE_FAILED, '未提供用户名');
        if (!token) throw new AppError(ERR.PARSE_FAILED, '未提供 Token');

        const exists = await git.credentialExists();
        ctx.log('info', exists ? '检测到已有 GitHub 凭据，将覆盖' : '未检测到凭据，将新建');
        ctx.log('info', `目标用户名：${username}（Token 不回显、不记录）`);

        // git credential-osxkeychain store：Token 经 stdin 传入，绝不写入日志/文件
        const res = await git.storeCredential(username, token);
        if (res.code !== 0) throw new AppError(ERR.CMD_FAILED, '写入钥匙串失败', res.stderr.trim());
        ctx.log('ok', 'GitHub Token 已写入 macOS 钥匙串（仅钥匙串，无任何落盘）');
      },
    }],
  },
};

export default {
  id: 'sysinit',
  actions,
  queries: {
    state: queryState,
  },
};
