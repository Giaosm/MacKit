// MacKit · Git 全局配置 / 钥匙串凭据（唯一实现）

import * as exec from './exec.js';

/** 允许读写的 Git 全局配置键（白名单，防止任意键注入） */
export const GIT_KEYS = Object.freeze([
  'user.name', 'user.email', 'safe.directory', 'http.proxy', 'https.proxy', 'credential.helper',
]);

const TIMEOUT_MS = 30_000;
/** 钥匙串读写的统一超时（可能弹系统授权，留宽一点） */
const KEYCHAIN_TIMEOUT_MS = 10_000;

// 执行一条 git 命令（失败不抛错，回落 `{ code:-1, … }`）。
export function run(args, opts = {}) {
  return exec.runSafe('git', args, { timeoutMs: TIMEOUT_MS, ...opts });
}

// 读取一条 git 全局配置。
export async function config(key) {
  const res = await run(['config', '--global', '--get', key], { timeoutMs: KEYCHAIN_TIMEOUT_MS });
  if (res.code !== 0) return null;
  const val = res.stdout.trim();
  return val.length > 0 ? val : null;
}

/** 钥匙串凭据查询用的固定 stdin（protocol / host 两行 + 空行结束）。 */
const CREDENTIAL_QUERY = 'protocol=https\nhost=github.com\n\n';

// 解析 `git credential-osxkeychain get` 的输出（纯函数）。
function parseCredentialOutput(stdout) {
  const get = (k) => {
    const m = new RegExp(`^${k}=(.*)$`, 'm').exec(String(stdout || ''));
    return m ? m[1] : null;
  };
  const username = get('username');
  const password = get('password');
  return username && password ? { username, token: password } : null;
}

// 读取钥匙串里的 GitHub 凭据（不存在 / 读取失败 → null；绝不抛错）。
export async function readCredential() {
  const res = await run(['credential-osxkeychain', 'get'], {
    stdin: CREDENTIAL_QUERY, timeoutMs: KEYCHAIN_TIMEOUT_MS,
  });
  return parseCredentialOutput(res.stdout);
}

// 钥匙串里是否已有可用的 GitHub 凭据。
export async function credentialExists() {
  return (await readCredential()) !== null;
}

// 写入 GitHub 凭据到 macOS 钥匙串（等价 `git credential-osxkeychain store`）。
export function storeCredential(username, token) {
  const stdin = `protocol=https\nhost=github.com\nusername=${String(username)}\npassword=${String(token)}\n\n`;
  return run(['credential-osxkeychain', 'store'], { stdin, timeoutMs: TIMEOUT_MS });
}
