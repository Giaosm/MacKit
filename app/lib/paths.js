// 路径与可执行文件的唯一来源。其他文件不得自行拼接这些路径。
// 本文件只用 node:fs/path/os/url，唯一的子进程出口是 lib/exec.js。

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const APP_DIR = path.resolve(__dirname, '..');
export const WEB_DIR = path.join(APP_DIR, 'web');

export const HOME = os.homedir();
/** 数据根目录；启动器与 server.js 都要写同一个 server.out，因此必须共用 */
export const MACKIT_DIR = path.join(HOME, '.mackit');
export const RUNTIME_JSON = path.join(MACKIT_DIR, 'runtime.json');
export const LOGS_DIR = path.join(MACKIT_DIR, 'logs');
export const HISTORY_DIR = path.join(MACKIT_DIR, 'history');
/** 已安装的万象发行版 id（Pro 各包主方案同为 wanxiang_pro，靠它区分辅助码版本） */
export const WANXIANG_EDITION = path.join(MACKIT_DIR, 'wanxiang-edition');
export const CACHE_DIR = path.join(MACKIT_DIR, 'cache');

// Rime
export const RIME_DIR = path.join(HOME, 'Library', 'Rime');
export const RIME_CUSTOM = path.join(RIME_DIR, 'squirrel.custom.yaml');
export const RIME_SQUIRREL = path.join(RIME_DIR, 'squirrel.yaml');
export const RIME_BUILD_SQUIRREL = path.join(RIME_DIR, 'build', 'squirrel.yaml');
export const RIME_BUILD_DEFAULT = path.join(RIME_DIR, 'build', 'default.yaml');
export const RIME_DEFAULT_CUSTOM = path.join(RIME_DIR, 'default.custom.yaml');
/** F4 / Ctrl+~ 切换后由 librime 写入 var.previously_selected_schema */
export const RIME_USER_YAML = path.join(RIME_DIR, 'user.yaml');
/** 自定义短语表：全拼方案用 txt，万象用 dict.yaml，双拼用 _double.txt（可能尚未创建） */
export const RIME_CUSTOM_PHRASE = path.join(RIME_DIR, 'custom_phrase.txt');
export const RIME_CUSTOM_PHRASE_DICT = path.join(RIME_DIR, 'custom_phrase.dict.yaml');
export const RIME_CUSTOM_PHRASE_DOUBLE = path.join(RIME_DIR, 'custom_phrase_double.txt');
export const SQUIRREL_APP = '/Library/Input Methods/Squirrel.app';
export const SQUIRREL_PLIST = path.join(SQUIRREL_APP, 'Contents', 'Info.plist');
export const SQUIRREL_BIN = path.join(SQUIRREL_APP, 'Contents', 'MacOS', 'Squirrel');
/** librime 插件目录（官方 pkg 里在 Contents/Frameworks/rime-plugins） */
export const SQUIRREL_PLUGINS = path.join(SQUIRREL_APP, 'Contents', 'Frameworks', 'rime-plugins');
/** librime-lua 插件：万象的处理器/翻译器全是 lua，缺它整包跑不起来 */
export const SQUIRREL_LUA = path.join(SQUIRREL_PLUGINS, 'librime-lua.dylib');
/** 打包版参数与 librime 上游不同（-e <dict> <out>），且以 cwd 作用户目录 */
export const RIME_DICT_MANAGER = path.join(SQUIRREL_APP, 'Contents', 'MacOS', 'rime_dict_manager');

// 自身（自更新）
export const REPO_DIR = path.resolve(APP_DIR, '..');
export const GIT_DIR = path.join(REPO_DIR, '.git');

// LibreTV
export const LIBRETV_DIR = path.join(MACKIT_DIR, 'libretv');
export const LIBRETV_STATE_JSON = path.join(LIBRETV_DIR, 'state.json');
export const LIBRETV_LOG = path.join(LIBRETV_DIR, 'libretv.log');
export const LIBRETV_SSRF_COMPAT_JSON = path.join(LIBRETV_DIR, 'ssrf-compat.json');
/** 避开 8080（LibreTV 默认）与 18080（MacKit） */
export const LIBRETV_DEFAULT_PORT = 19080;

export function exists(p) {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

export function readTextSafe(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch { return null; }
}

/** 不能 import exec.js（会成环），因此这里自带一个同形态的 coded error */
export function mkCodedError(code, message, detail) {
  const err = new Error(message);
  err.code = code;
  if (detail) err.detail = detail;
  return err;
}

/** 裸 fs 错误没有 code，会被上层报成 502，所以统一转成 IO_ERROR */
export function writeText(p, text) {
  try { fs.writeFileSync(p, text, 'utf8'); }
  catch (err) { throw mkCodedError('IO_ERROR', `写入失败：${p}`, String(err && err.message)); }
}

export function tailLines(text, n = 3) {
  return String(text || '').trim().split('\n').slice(-n).join('\n');
}

/** 按行拆分并去掉空行与首尾空白（全项目唯一实现） */
export function lines(text) {
  return String(text || '').split(/\r?\n/).map((s) => s.trim()).filter((s) => s.length > 0);
}

function firstExisting(candidates, fallback) {
  for (const c of candidates) {
    if (c && exists(c)) return c;
  }
  return fallback;
}

/** 只在「定位工具」时参考宿主 PATH，绝不把它整体传给子进程 */
function pathDirs() {
  return String(process.env.PATH || '').split(':').filter((d) => d.length > 0);
}

function firstOnPath(name) {
  for (const dir of pathDirs()) {
    const p = path.join(dir, name);
    if (exists(p)) return p;
  }
  return null;
}

const BREW_PREFIX = process.arch === 'arm64' ? '/opt/homebrew' : '/usr/local';
export const GIT_BIN = firstExisting(['/usr/bin/git'], '/usr/bin/git');
export const XATTR_BIN = firstExisting(['/usr/bin/xattr'], '/usr/bin/xattr');
export const SECURITY_BIN = firstExisting(['/usr/bin/security'], '/usr/bin/security');
export const OSASCRIPT_BIN = firstExisting(['/usr/bin/osascript'], '/usr/bin/osascript');
/** 只用于 `open <目录>`，参数数组调用，不拼 shell */
export const OPEN_BIN = firstExisting(['/usr/bin/open'], '/usr/bin/open');
export const CURL_BIN = firstExisting(['/usr/bin/curl'], '/usr/bin/curl');
/** 读 macOS 系统代理设置（`scutil --proxy`，只读查询） */
export const SCUTIL_BIN = firstExisting(['/usr/sbin/scutil'], '/usr/sbin/scutil');
export const SPCTL_BIN = firstExisting(['/usr/sbin/spctl'], '/usr/sbin/spctl');
export const SIPS_BIN = firstExisting(['/usr/bin/sips'], '/usr/bin/sips');
/** GIF 动图压缩用 gifsicle；每次调用现查（装好 / 卸载后点「重新检测」即可生效，无需重启服务） */
export function gifsicleBin() {
  return firstExisting([
    `${BREW_PREFIX}/bin/gifsicle`,
    '/opt/homebrew/bin/gifsicle',
    '/usr/local/bin/gifsicle',
    path.join(HOME, '.local', 'bin', 'gifsicle'),
    path.join(MACKIT_DIR, 'bin', 'gifsicle'),
  ], firstOnPath('gifsicle') || '');
}
/** pid 会被系统复用，发信号前必须核对命令行 */
export const PS_BIN = firstExisting(['/bin/ps', '/usr/bin/ps'], '/bin/ps');
/** Next.js standalone 启动后进程标题被改写，只能靠 cwd 认出是自己那份 */
export const LSOF_BIN = firstExisting(['/usr/sbin/lsof', '/usr/bin/lsof'], '/usr/sbin/lsof');
export const BASH_BIN = firstExisting(['/bin/bash', '/usr/local/bin/bash'], '/bin/bash');
export const NODE_BIN = firstExisting(
  ['/opt/homebrew/bin/node', '/usr/local/bin/node', ...pathDirs().map((d) => path.join(d, 'node'))],
  process.execPath
);

export const NPM_BIN = firstExisting(
  [`${BREW_PREFIX}/bin/npm`, '/opt/homebrew/bin/npm', '/usr/local/bin/npm'],
  firstOnPath('npm') || `${BREW_PREFIX}/bin/npm`
);

export const TAR_BIN = firstExisting(['/usr/bin/tar'], '/usr/bin/tar');
/** 万象拼音等整包发行版是 zip，解压用它（系统自带，不依赖 brew） */
export const UNZIP_BIN = firstExisting(['/usr/bin/unzip'], '/usr/bin/unzip');

export const PNPM_BIN = firstExisting(
  [`${BREW_PREFIX}/bin/pnpm`, '/opt/homebrew/bin/pnpm', '/usr/local/bin/pnpm',
    path.join(HOME, 'Library', 'pnpm', 'pnpm'), path.join(HOME, '.local', 'share', 'pnpm', 'pnpm')],
  firstOnPath('pnpm') || `${BREW_PREFIX}/bin/pnpm`
);

const PATH_PREFIX = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];

/** 注入子进程的真实 PATH：固定前缀 + 各工具自身目录（宿主 PATH 不继承，否则 nvm/fnm 装的 node 找不到） */
export const EXEC_PATH = (() => {
  const dirs = [NODE_BIN, NPM_BIN, PNPM_BIN, GIT_BIN].map((bin) => path.dirname(bin));
  const seen = new Set();
  const out = [];
  for (const d of [...PATH_PREFIX, ...dirs]) {
    if (!seen.has(d)) { seen.add(d); out.push(d); }
  }
  return out;
})();

let dirModeFixed = false;

/** 幂等创建数据目录；权限只在进程内收紧一次（ensureDirs 每写一行日志都会被调用） */
export function ensureDirs() {
  for (const dir of [MACKIT_DIR, LOGS_DIR, HISTORY_DIR, CACHE_DIR]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  if (dirModeFixed) return;
  dirModeFixed = true;
  for (const dir of [MACKIT_DIR, LOGS_DIR, HISTORY_DIR, CACHE_DIR]) {
    try { fs.chmodSync(dir, 0o700); } catch { /* 目录可能不属于当前用户，chmod 失败不致命 */ }
  }
}

export const DEFAULT_PORT = 18080;
export const LOOPBACK = '127.0.0.1';
