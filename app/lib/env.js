/**
 * MacKit · 环境探测层
 *
 *   - snapshot({force}) 30s 缓存，返回 EnvSnapshot（总览体检卡 / Homebrew 环境卡同源）
 *   - networkTest()：单路体检（基础连通 + 境外可达 + 出口 IP）；出网由系统层 TUN 接管
 *   - Git 的读写在 lib/git.js（2026-09-18 收敛），本文件只负责把它们聚合成快照
 *   - 镜像源表（5 项）
 *
 * 2026-11-30：原「shell rc 别名解析」（analyzeRc / expectedAliasLines /
 * computeAliasRemovalRange）随「① 代理别名」一起移除 —— TUN 下不需要往 rc 里写代理变量。
 *
 * 全部探测走异步子进程（exec.js），不阻塞事件循环。brew 命令串行执行以避免抢锁。
 */

import * as paths from './paths.js';
import * as store from './store.js';
import * as exec from './exec.js';
import * as git from './git.js';
import { parseRimeAppearance } from './rime-appearance.js';

/** 快照缓存时长 */
const CACHE_TTL_MS = 30_000;
const CACHE_KEY = 'env-snapshot';

// ---------------------------------------------------------------------------
// 镜像源表
// ---------------------------------------------------------------------------

const MIRRORS = Object.freeze([
  { id: 'official', label: '官方 (GitHub)', brew: '' },
  // brew 镜像 URL 唯一来源 = exec.MIRROR_REMOTES（applyMirrorEnv 用的也是它）
  { id: 'tuna', label: '清华 TUNA', brew: exec.MIRROR_REMOTES.tuna },
  { id: 'ustc', label: '中科大 USTC', brew: exec.MIRROR_REMOTES.ustc },
  { id: 'aliyun', label: '阿里云', brew: exec.MIRROR_REMOTES.aliyun },
  { id: 'tencent', label: '腾讯云', brew: exec.MIRROR_REMOTES.tencent },
]);

/**
 * 镜像源显示名。
 * @param {string} id
 * @returns {string}
 */
function mirrorLabel(id) {
  const m = MIRRORS.find((x) => x.id === id);
  return m ? m.label : '未知';
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

const readTextSafe = paths.readTextSafe;
// 本文件别名：多处 brew 快照统计使用（实现统一在 lib/paths.js）
const nonEmptyLines = paths.lines;

/**
 * 运行一条只读探测命令并吞掉异常（默认不注入 brew 镜像源）。
 * 兜底逻辑本身在 exec.runSafe（2026-09-18 收敛），这里只额外做「白名单拒绝只告警一次」：
 * 这类失败若静默吞掉，会把真 bug 伪装成「探测不到」。
 * @param {string} bin
 * @param {string[]} args
 * @param {import('./exec.js').RunOpts} [opts]
 * @returns {Promise<{code:number, stdout:string, stderr:string}>}
 */
const warnedNotAllowed = new Set();
/** `--greedy-latest` 不被支持时只告警一次（见 outdatedCask 的回落逻辑）。 */
let warnedGreedyLatest = false;
async function runQuiet(bin, args, opts = {}) {
  // ★ 2026-09-21：brew 的读命令统一带上与 brew.js 相同的 env（常量唯一在 paths.BREW_READ_ENV）。
  //   此前这条体检路径没带 HOMEBREW_NO_AUTO_UPDATE=1，于是 brew 可能在命令执行中途自己刷新元数据：
  //   同一个「可更新 N 项」在仪表盘与 brew 视图里就会不一致，还可能去抢 index.lock。
  //   现在两条路径读的是同一份元数据快照，新鲜度只由「一键更新本体并刷新索引」驱动。
  const env = bin === 'brew' ? { env: paths.BREW_READ_ENV } : null;
  const res = await exec.runSafe(bin, args, { noMirror: true, ...env, ...opts });
  if (res.errCode === exec.ERR.CMD_NOT_ALLOWED && !warnedNotAllowed.has(bin)) {
    warnedNotAllowed.add(bin);
    console.warn(`[env] 命令不在白名单，已跳过（应改用裸命令名）：${bin}`);
  }
  return res;
}

/**
 * 检测 shell 类型与 rc 文件。
 * @returns {{kind:'zsh'|'bash'|'unknown', rcFile:string|null}}
 */
export function detectShell() {
  const sh = String(process.env.SHELL || '');
  if (sh.includes('zsh')) return { kind: 'zsh', rcFile: paths.RC_ZSH };
  if (sh.includes('bash')) return { kind: 'bash', rcFile: paths.RC_BASH };
  if (paths.exists(paths.RC_ZSH)) return { kind: 'zsh', rcFile: paths.RC_ZSH };
  if (paths.exists(paths.RC_BASH)) return { kind: 'bash', rcFile: paths.RC_BASH };
  return { kind: 'unknown', rcFile: null };
}

// ---------------------------------------------------------------------------
// 网络体检
// ---------------------------------------------------------------------------

/**
 * 解析 myip.ipip.net 返回值，尽力抽取 IP 与归属地。
 * @param {string} text
 * @returns {{ip:string|null, location:string|null}}
 */
function parseIpInfo(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t) return { ip: null, location: null };
  const m = t.match(/(\d{1,3}(?:\.\d{1,3}){3})/);
  const ip = m ? m[1] : null;
  let location = t;
  if (m) location = t.replace(m[0], '').replace(/^[\s：:]+/, '').trim();
  // 去掉回显文本里的标签残留。myip.ipip.net 的原文是
  //   「当前 IP：117.174.233.140  来自于：中国 四川 成都 移动」
  // 摘掉 IP 后剩「当前 IP： 来自于：中国 四川 成都 移动」，直接铺到卡片上就是
  // 「· 当前 IP： 来自于：中国 四川 成都 移动」（2026-11-17 实测截图）。只留归属地正文。
  location = location
    .replace(/当前\s*IP[\s：:]*/gi, '')
    .replace(/来自于[\s：:]*/g, '')
    .replace(/^IP[\s：:]*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  return { ip, location: location || null };
}

/** 出口回显：优先国内服务（能给中文归属地），失败再退回境外 JSON 接口。 */
const IP_ECHO_CN = 'https://myip.ipip.net';
const IP_ECHO_GLOBAL = 'https://api.ip.sb/geoip';

/**
 * 出口 IP 探测（**单路**）。
 *
 * ★ 2026-11-30：不再区分「直连 / 代理」两条通道。本机出网由 Shadowrocket 的 TUN
 *   在内核层分流，两个方向探到的都是同一个实际出口；此前的「两个 IP 相同 → 代理没生效」
 *   提示在 TUN 下会稳定误报（分流规则常把国内回显判成直连）。
 * @returns {Promise<{ip:string|null, location:string|null}>}
 */
async function probeIp() {
  const cn = await runQuiet('curl', ['--max-time', '5', '-sSf', IP_ECHO_CN], { timeoutMs: 8000 });
  if (cn.code === 0) return parseIpInfo(cn.stdout);

  const global = await runQuiet('curl', ['--max-time', '6', '-sSf', IP_ECHO_GLOBAL], { timeoutMs: 9000 });
  if (global.code !== 0) return { ip: null, location: null };
  try {
    const j = JSON.parse(String(global.stdout).trim());
    // region 与 city 常常同名（Tokyo / Tokyo），去重后再拼，避免「Japan · Tokyo · Tokyo」
    const parts = [...new Set([j.country, j.region, j.city]
      .filter((s) => typeof s === 'string' && s.trim())
      .map((s) => s.trim()))];
    return {
      ip: typeof j.ip === 'string' && j.ip ? j.ip : null,
      location: parts.length ? parts.join(' · ') : (typeof j.isp === 'string' && j.isp ? j.isp : null),
    };
  } catch {
    // 服务端偶尔返回纯文本 IP（或 HTML），退回通用解析
    return parseIpInfo(global.stdout);
  }
}

/**
 * 网络体检（**单路**）：
 *   ① 基础连通：curl https://www.baidu.com
 *   ② 境外可达：curl https://www.google.com —— TUN 分流是否真的生效，只有这一个信号
 *   ③ 出口 IP / 归属地
 * ①②任一可达即算网络正常（国内回显被规则拦掉时仍能给出结论）。
 * @returns {Promise<{ok:boolean, ip:string|null, location:string|null, overseas:boolean, error?:any}>}
 */
async function networkTest() {
  const [base, abroad] = await Promise.all([
    runQuiet('curl', ['--max-time', '3', '-sSf', 'https://www.baidu.com'], { timeoutMs: 8000 }),
    runQuiet('curl', ['--max-time', '5', '-sSfL', 'https://www.google.com'], { timeoutMs: 10000 }),
  ]);

  const out = {
    ok: base.code === 0 || abroad.code === 0,
    ip: null,
    location: null,
    overseas: abroad.code === 0,
  };
  if (!out.ok) {
    out.error = { code: exec.ERR.NET_UNREACHABLE, message: '网络不通' };
    return out;
  }
  const info = await probeIp();
  out.ip = info.ip;
  out.location = info.location;
  return out;
}

// ---------------------------------------------------------------------------
// git / token（具体读写见 lib/git.js）
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 快照
// ---------------------------------------------------------------------------

/**
 * 终端是否已配置 Homebrew 环境变量：检查 ~/.zprofile / ~/.bash_profile 是否含 `brew shellenv`。
 * 用于前端提示「已装 Homebrew 但终端未配置」并提供一键配置入口（2026-09-16 新增）。
 * @returns {boolean}
 */
function readShellenvConfigured() {
  for (const f of [paths.RC_ZPROFILE, paths.RC_BASH_PROFILE]) {
    const text = paths.readTextSafe(f);
    if (text !== null && paths.SHELLENV_RE.test(text)) return true;
  }
  return false;
}

/**
 * 「可更新」计数提供者 —— 由 lib/brew.js 在模块加载时注册（见该文件的 outdatedCounts）。
 *
 * ★ 为什么要有这层间接（2026-11-14）：Homebrew 管家列表的口径是「纠偏后」的
 *   （auto_updates 应用按 .app 本体真实版本判定，假阳性会被剔除），而体检快照此前自己跑
 *   `brew outdated --cask --greedy-latest --quiet` 另算一次 —— 两条路各算一次，
 *   同一屏就会出现「顶部可更新 2 项 / 列表 Formula 2 + Cask 1」这种自相矛盾。
 *   依赖方向只能是 brew.js → env.js（brew.js 已 import env 做缓存作废），所以这里留一个
 *   注入点，由 brew.js 反向注册，避免循环 import。
 */
let outdatedProvider = null;

/**
 * 注册「可更新」计数提供者（传 null 可注销）。
 * @param {null | (() => Promise<{formula:number,cask:number,checkedAt?:number|null}>)} fn
 */
export function registerOutdatedProvider(fn) {
  outdatedProvider = typeof fn === 'function' ? fn : null;
}

async function brewSnapshot() {
  const installed = paths.exists(paths.BREW_BIN);
  const snap = {
    status: installed ? 'ok' : 'error',
    installed,
    version: null,
    path: installed ? paths.BREW_BIN : null,
    formulaCount: 0,
    caskCount: 0,
    outdatedFormula: 0,
    outdatedCask: 0,
    // 可更新计数的来源：'brew-view' = 与 Homebrew 管家列表同一口径（含 auto_updates 纠偏）；
    // 'brew-raw' = 提供者不可用时的回落口径。界面据此标注，不假装两边天然一致。
    outdatedSource: 'brew-raw',
    outdatedCheckedAt: null,
    tapList: [],
    tapEmpty: true,
    // 终端环境变量是否已配置（~/.zprofile 或 ~/.bash_profile 内是否含 brew shellenv）
    shellenvConfigured: readShellenvConfigured(),
    // 未配置时「一键配置环境变量」实际会写入的目标（供前端如实预览）
    shellenvRc: paths.SHELL_RC,
    shellenvRcDisplay: paths.SHELL_RC.replace(`${paths.HOME}/`, '~/'),
    shellKind: paths.SHELL_KIND,
    shellenvLine: `eval "$(${paths.BREW_PREFIX}/bin/brew shellenv ${paths.SHELL_KIND})"`,
  };
  if (!installed) return snap;

  // 「可更新」计数与下面几条 brew 命令**并行**启动：提供者内部自己会跑 brew 查询，
  // 串起来等就白白多花几秒（实测这一路冷启动 3~5s，其余探测加起来差不多，并行后总耗时取大者）。
  const pCounts = outdatedProvider
    ? Promise.resolve().then(() => outdatedProvider()).catch(() => null)
    : null;

  const ver = await runQuiet('brew', ['--version'], { timeoutMs: 15_000 });
  if (ver.code === 0) snap.version = nonEmptyLines(ver.stdout)[0] || null;

  const fList = await runQuiet('brew', ['list', '--formula'], { timeoutMs: 30_000 });
  snap.formulaCount = nonEmptyLines(fList.stdout).length;

  const cList = await runQuiet('brew', ['list', '--cask'], { timeoutMs: 30_000 });
  snap.caskCount = nonEmptyLines(cList.stdout).length;

  // ★ 2026-11-14：可更新计数优先用 brew 模块提供的口径（与 Homebrew 管家列表同一事实源，
  //   含 auto_updates 纠偏）。此前这里自己跑 --greedy-latest 另算一次，于是总览与列表在同屏打架。
  //   提供者缺失（模块未加载）或抛错时才回落到下面的轻量口径 —— 总览不能因为一条链路挂掉就空白。
  snap.outdatedSource = 'brew-raw';
  const counts = pCounts ? await pCounts : null;
  if (counts && Number.isFinite(counts.formula) && Number.isFinite(counts.cask)) {
    snap.outdatedFormula = counts.formula;
    snap.outdatedCask = counts.cask;
    snap.outdatedSource = 'brew-view';
    snap.outdatedCheckedAt = counts.checkedAt || null;
  } else {
    // ↓ 以下为回落口径（仅当 brew 模块的提供者不可用时才会执行），保留以保证总览不空白。
    const oF = await runQuiet('brew', ['outdated', '--formula', '--quiet'], { timeoutMs: 60_000 });
    snap.outdatedFormula = nonEmptyLines(oF.stdout).length;

    // 口径：`--greedy-latest` = **brew 默认口径 + `version :latest` 的 cask**，不带 auto_updates
    // 那一档 greedy。
    // ★ 为什么不用 `--greedy`（2026-09-25 查 brew 源码 cask.rb#outdated_version 后更正）：
    //   不带 greedy 时，brew 对 `auto_updates true` 的 cask 会走 `auto_updates_bundle_outdated?`
    //   —— 真去读已装 .app 的 Info.plist 判断是否落后（由 HOMEBREW_NO_UPGRADE_AUTO_UPDATES_CASKS
    //   控制，默认关 → 即默认启用该检查）。所以「应用已自更新到位、只是 brew 记账滞后」的假阳性
    //   （本机实测 codebuddy-cn）**本来就不会被列出**；而 `--greedy` 会跳过这个 bundle 检查、
    //   无条件纳入，于是总览常年虚报 1 项。
    //   （更正：此前这里写「--greedy-latest 排除 auto_updates 应用」是错的 —— keka / wechat 同样是
    //     auto_updates，但它们确实落后，所以照常列出，实测两边都是 3 项。）
    //   注：回落口径与管家列表（纠偏后）仍可能有差 —— 所以快照里带 outdatedSource，
    //   界面据此如实标注，不再假装两边天然一致。
    //
    // ★ 回落（2026-09-25）：`--greedy-latest` 是较新的开关，老 brew 不认会直接报错，而 runQuiet
    //   把错误吞掉了 → 总览会**静默显示 0 项**（数字错得无声无息，最难排查）。故失败时回落到
    //   不带 greedy 的口径（至少不漏普通 cask）；**不要回落 `--greedy`** —— 那会把上面那个假阳性
    //   算回来。附带一条一次性 console.warn（与 warnedNotAllowed 同款），让「为什么是 0」有据可查。
    let oC = await runQuiet('brew', ['outdated', '--cask', '--greedy-latest', '--quiet'], { timeoutMs: 60_000 });
    if (oC.code !== 0) {
      if (!warnedGreedyLatest) {
        warnedGreedyLatest = true;
        console.warn(`[env] 本机 brew 不支持 --greedy-latest（exit=${oC.code}），可更新计数回落到 --cask 口径`);
      }
      oC = await runQuiet('brew', ['outdated', '--cask', '--quiet'], { timeoutMs: 60_000 });
    }
    snap.outdatedCask = nonEmptyLines(oC.stdout).length;
  }

  const taps = await runQuiet('brew', ['tap'], { timeoutMs: 15_000 });
  snap.tapList = nonEmptyLines(taps.stdout);
  // brew 7 下 brew tap 输出为空属正常，不视为错误
  snap.tapEmpty = snap.tapList.length === 0;

  return snap;
}

async function gitSnapshot() {
  const installed = paths.exists(paths.GIT_BIN);
  const snap = {
    status: installed ? 'ok' : 'error',
    installed,
    userName: null,
    userEmail: null,
    safeDirectory: null,
    httpProxy: null,
    httpsProxy: null,
    credentialHelper: null,
    tokenExists: false,
  };
  if (!installed) return snap;

  snap.userName = await git.config('user.name');
  snap.userEmail = await git.config('user.email');
  snap.safeDirectory = await git.config('safe.directory');
  snap.httpProxy = await git.config('http.proxy');
  snap.httpsProxy = await git.config('https.proxy');
  snap.credentialHelper = await git.config('credential.helper');
  snap.tokenExists = await git.credentialExists();
  snap.status = snap.userName ? 'ok' : 'warn';
  return snap;
}

function rimeSnapshot() {
  const dirExists = paths.exists(paths.RIME_DIR);
  const plumExists = paths.exists(paths.PLUM_DIR);
  const mainSchemaExists = paths.exists(paths.RIME_MAIN_SCHEMA);
  const squirrelDeployable = paths.exists(paths.SQUIRREL_BIN);

  // 与 rime.js 的「应用外观」预览同源（lib/rime-appearance.js，跳过注释行）
  const appearance = parseRimeAppearance(readTextSafe(paths.RIME_CUSTOM));
  const currentSkin = appearance.skin;
  const currentLayout = appearance.layout;
  const currentOrientation = appearance.orientation;

  return {
    status: (dirExists && mainSchemaExists && squirrelDeployable) ? 'ok' : 'warn',
    dirExists,
    dir: paths.RIME_DIR,
    plumExists,
    plumDir: paths.PLUM_DIR,
    mainSchemaExists,
    squirrelDeployable,
    squirrelPath: paths.SQUIRREL_BIN,
    currentSkin,
    currentLayout,
    currentOrientation,
  };
}

/**
 * Shell 快照：只报「是哪个 shell、rc 文件在哪」。
 * 2026-11-30 起不再检查 proxy / unproxy 别名 —— 本应用不再往 rc 里写代理变量，也就没有
 * 「别名缺失 / 格式不一致」这个概念了。
 */
function shellSnapshot() {
  const { kind, rcFile } = detectShell();
  return { status: kind === 'unknown' ? 'warn' : 'ok', kind, rcFile };
}

/**
 * 生成完整环境快照（30s 缓存）。
 * @param {{force?:boolean}} [opts]
 * @returns {Promise<any>}
 */
export async function snapshot(opts = {}) {
  const force = !!opts.force;
  if (!force) {
    const cached = store.getCached(CACHE_KEY);
    // `cached.value != null` 不可省：invalidate() 用「写入 null」来作废缓存，
    // 若只判 `cached` 真值就会把那个 null 当成命中返回，导致保存配置后
    // 30s 内 /api/env 一直回 data:null（首屏「体检失败」）。
    if (cached && cached.value != null && Date.now() - cached.at < CACHE_TTL_MS) {
      return cached.value;
    }
  }
  // ★ 并发去重：一次体检要跑 5 条 brew 命令 + 4 次网络探测，而首屏多个视图会同时请求
  //   /api/env（还有 15s 一次的健康轮询与各处 refreshEnv(true)）。没有这层去重就会并行
  //   跑多轮 brew —— 与本文件「brew 命令串行以避免抢锁」的约束冲突（index.lock）。
  if (inflight) {
    // 同 generation 的构建直接复用（无论 force：新的那一轮已经在算了）。
    if (inflightGen === generation) return inflight;
    // 否则那次构建基于「配置已被改动」之前的旧数据（invalidate 提升了 generation）。
    // force 本意是「不要缓存、要新的」，把过期结果回给它就等于失效没生效；
    // 这里先等旧构建收尾（仍不并行 → 不抢 index.lock），再重新构建一次。
    await inflight.catch(() => { /* 旧构建失败无所谓，下面重建 */ });
    if (inflight) return inflight; // 等待期间又有人发起了构建
  }
  const gen = generation;
  inflightGen = gen;
  inflight = buildSnapshot(gen).finally(() => { inflight = null; });
  return inflight;
}

/** 正在构建的快照（并发去重）；generation 用于丢弃「构建期间配置已变」的过期结果。 */
let inflight = null;
/** 上面那次 inflight 构建发起时的 generation（用于判断它是否已被 invalidate 作废）。 */
let inflightGen = -1;
let generation = 0;

async function buildSnapshot(gen) {
  const cfg = store.readBrewgo();
  const mackit = store.readMackit();

  const brew = await brewSnapshot();
  const network = await networkTest();
  const gitInfo = await gitSnapshot(); // 变量名避开上方的 git 模块导入
  const rime = rimeSnapshot();
  const shell = shellSnapshot();

  const result = {
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    nodeBin: paths.NODE_BIN,
    brew,
    // 单路体检结果（本机出网由 TUN 接管，不再分直连 / 代理两条）
    network: { status: network.ok ? 'ok' : 'error', ...network },
    mirror: {
      status: 'ok',
      id: cfg.mirror,
      // mirrorRaw 是文件里 MIRROR 行的原值：自定义镜像（枚举外）时 id 会回落 'official'，
      // 只回 id 会把自建源显示成官方源（误导用户以为镜像被改了）。
      raw: cfg.mirrorRaw,
      label: cfg.mirrorRaw && cfg.mirrorRaw !== cfg.mirror ? `自定义（${cfg.mirrorRaw}）` : mirrorLabel(cfg.mirror),
      isCustom: !!(cfg.mirrorRaw && cfg.mirrorRaw !== cfg.mirror),
    },
    configFile: {
      status: cfg.exists ? 'ok' : 'warn',
      path: paths.BREWGO_CONFIG,
      hadMirrorKey: cfg.hadMirrorKey,
    },
    shell,
    git: gitInfo,
    rime,
    mackit,
    checkedAt: Date.now(),
  };

  // 构建期间配置被改过（invalidate 提升 generation）→ 结果已过期，不写缓存，
  // 让下一次请求自然重算；否则会把旧配置的快照重新喂给 30s 内的所有调用方。
  // 缓存写失败绝不能拖垮体检本身：快照是算出来的、缓存只是加速。
  // （此前未包裹：~/.mackit/cache 不可写时整个 /api/env 直接报 IO_ERROR，
  //   而 store.getCached / 其它 3 处 setCached 都是静默兜底的。）
  if (gen === generation) { try { store.setCached(CACHE_KEY, result); } catch { /* ignore */ } }
  return result;
}

/**
 * 清空环境快照缓存（并作废正在构建中的那一次，见 buildSnapshot 的 gen 校验）。
 */
/** 是否正在构建体检快照（供 server.js 决定「brew 元数据同步」的时机，避免两边抢 brew 锁）。 */
export function isBuilding() { return inflight !== null; }

export function invalidate() {
  generation += 1;
  try { store.setCached(CACHE_KEY, null); } catch { /* ignore */ }
}
