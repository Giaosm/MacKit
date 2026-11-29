/**
 * MacKit · 系统初始化（后端模块）
 *
 * 只做两件事：
 *   - Git 全局配置：白名单键、只应用变更项、代理类值先脱敏再进日志
 *   - GitHub Token：只写钥匙串，绝不落盘、绝不进日志
 *
 * 已移除（2026-11-30，均因本机出网改由系统层 TUN 分流）：
 *   - ① 代理别名：往 `~/.zshrc` 写 `export http_proxy=http://127.0.0.1:<端口>` 在 TUN 下是多加
 *     一跳；端口对不上（写死 7897，实际代理在 1082）时终端还会直接断网。本应用不再改动用户的
 *     shell 配置文件。
 *   - ④ 代理端口：端口不再被任何代码读取（`brew` / `git` / `curl` 一律以无代理变量启动）。
 *
 * 约束（沿用）：
 *   - 源码不得出现任何个人信息字面量；建议值一律运行时生成
 *   - Token 只写钥匙串，绝不落盘、绝不进日志
 */

import os from 'node:os';
import * as exec from './exec.js';
import * as git from './git.js';

const { ERR, AppError } = exec;

/** 允许写入的 Git 全局配置键（白名单，防止任意键注入；唯一事实源见 lib/git.js） */
const GIT_KEYS = git.GIT_KEYS;

/**
 * 日志用的 URL 脱敏：`http://user:pass@host:8080` → `http://***@host:8080`。
 * 非 URL（或本就不含 userinfo）原样返回；解析失败时整体隐去，绝不冒明文泄漏的风险。
 * @param {unknown} v
 * @returns {string}
 */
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

/**
 * 生成首次运行的占位建议值：一律不含任何姓氏/邮箱/GitHub ID 字面量。
 * ★ 不再给 `http.proxy` / `https.proxy` 建议值：这两个键仍可由用户手动填，但在 TUN 下
 *   通常应当留空（多设一层代理反而会让流量绕远或直接失败）。
 */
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

// ------------------------------ 只读查询 ------------------------------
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

// ------------------------------ 动作定义 ------------------------------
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
          // ★ 代理地址里可能带账号密码（`http://user:pass@proxy:8080`）。此前三元表达式刻意把
          //   proxy 类键排除在 JSON.stringify 之外，反而**按明文**打印 —— 于是凭据进了
          //   ~/.mackit/logs/*.log（同时 params.changes 也会落进 history，见 store.REDACTED_PARAM_KEYS）。
          //   统一走脱敏后再打印。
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
