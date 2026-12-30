// MacKit · 执行层（子进程出口）
//   例外：lib/proxy.js 用 spawnSync 同步读一次 `scutil --proxy`（只读、参数固定、无用户输入，
//   且 buildEnv 是同步函数），不经过这里的异步通道。

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import * as paths from './paths.js';
import * as store from './store.js';
import * as proxy from './proxy.js';

export const ERR = Object.freeze({
  ENV_MISSING: 'ENV_MISSING',
  CMD_NOT_ALLOWED: 'CMD_NOT_ALLOWED',
  CMD_FAILED: 'CMD_FAILED',
  TIMEOUT: 'TIMEOUT',
  CANCELLED: 'CANCELLED',
  AUTH_CANCELLED: 'AUTH_CANCELLED',
  CONFIRM_REQUIRED: 'CONFIRM_REQUIRED',
  NOT_FOUND: 'NOT_FOUND',
  PARSE_FAILED: 'PARSE_FAILED',
  IO_ERROR: 'IO_ERROR',
  NET_UNREACHABLE: 'NET_UNREACHABLE',
  FORBIDDEN: 'FORBIDDEN',
  // 步骤**主动跳过**（不是失败）：runner 见到它会把该步记为 `skip`，任务整体不受影响。
  SKIP: 'SKIP',
});

// 统一错误载体：{ code, message, detail? }。
export class AppError extends Error {
  constructor(code, message, detail) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }

  /** 序列化为对外统一的 ErrObj */
  toObj() {
    const obj = { code: this.code, message: this.message };
    if (this.detail) obj.detail = this.detail;
    return obj;
  }
}

// 把任意抛出的异常规范化为 ErrObj。
export function toErrObj(err) {
  if (err && typeof err === 'object') {
    const e = /** @type {any} */ (err);
    const code = typeof e.code === 'string' ? e.code : ERR.CMD_FAILED;
    const message = typeof e.message === 'string' && e.message
      ? e.message
      : '发生未知错误';
    const out = { code, message };
    if (typeof e.detail === 'string' && e.detail) out.detail = e.detail;
    return out;
  }
  return { code: ERR.CMD_FAILED, message: '发生未知错误' };
}

/** 默认单步超时：600s */
export const DEFAULT_TIMEOUT_MS = 600_000;
/** 取消时 SIGTERM → SIGKILL 的等待窗口：3s */
const KILL_GRACE_MS = 3_000;
/** 累积输出上限，避免异常命令撑爆内存 */
const MAX_CAPTURE = 4_000_000;

// 命令白名单：逻辑名 → 固定路径。
const BIN_MAP = Object.freeze({
  git: paths.GIT_BIN,
  xattr: paths.XATTR_BIN,
  security: paths.SECURITY_BIN,
  osascript: paths.OSASCRIPT_BIN,
  curl: paths.CURL_BIN,
  spctl: paths.SPCTL_BIN,
  sips: paths.SIPS_BIN,
  node: paths.NODE_BIN,
  npm: paths.NPM_BIN,
  pnpm: paths.PNPM_BIN,
  // 只读查看进程命令行（libretv 模块核对 pid 归属用）
  ps: paths.PS_BIN,
  // 只读读进程的 cwd（libretv 用：Next standalone 会把进程标题改成 next-server，命令行里没有路径）
  lsof: paths.LSOF_BIN,
  // 解压 LibreTV 官方 standalone 包（lib/libretv.js）。只认这个固定路径，
  // 参数由模块侧给（-xzf <我们下载的文件> -C <我们建的版本目录>），无 HTTP 入参直通。
  tar: paths.TAR_BIN,
  // 解压万象拼音发行包（lib/rime.js）：只认系统自带这个路径，
  // 参数由模块侧给（-q -o <我们下的 zip> -d <我们建的临时目录>），无 HTTP 入参直通。
  unzip: paths.UNZIP_BIN,
});

// 允许直接以绝对路径调用的可执行。
const ABSOLUTE_ALLOWED = Object.freeze([
  paths.SQUIRREL_BIN,
  // Squirrel 自带的用户词典管理工具（保留给有需要的导出/导入场景）。
  // 参数全部由模块侧固定构造（-e/-i + 词典名 + 我们自己造的临时路径），无 HTTP 入参直通。
  paths.RIME_DICT_MANAGER,
  paths.BASH_BIN,
  // 在 Finder 打开目录：只调用 `open <目录>`（参数数组，不拼 shell）。
  paths.OPEN_BIN,
]);

const LIVE_CHILDREN = new Set();

// 立即对全部存活子进程**整组**发信号（默认 SIGKILL），用于进程退出前的强制回收。
export function killAllNow(signal = 'SIGKILL') {
  let n = 0;
  for (const child of Array.from(LIVE_CHILDREN)) {
    const pid = child.pid;
    try {
      // 优先对进程组发信号（spawn 时 detached:true → 子进程自成进程组），
      // 这样子进程 fork 出的孙进程也会一起结束；无进程组时退回单进程 kill。
      if (pid) process.kill(-pid, signal);
      else child.kill(signal);
      n += 1;
    } catch {
      try { child.kill(signal); n += 1; } catch { /* 进程已退出 */ }
    }
  }
  return n;
}

// 是否存在存活子进程。
export function hasLiveChildren() {
  return LIVE_CHILDREN.size > 0;
}

// pid 是否还活着（signal 0 只探测存在性，不真的发信号）。
export function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 1) return false;
  try { process.kill(n, 0); return true; } catch (err) {
    // EPERM = 进程存在但属于别的用户（本应用只启自己的进程，按存活处理更安全：
    // 宁可报「还在运行」，也不要误判成已退出而再拉一个实例抢端口）
    return !!(err && err.code === 'EPERM');
  }
}

// 给**进程组**（spawn 时 detached:true → 该 pid 即组长）发信号，组长不存在时退回单进程。
export function killPid(pid, signal = 'SIGTERM') {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 1) return false;
  try { process.kill(-n, signal); return true; } catch { /* 不是进程组组长 / 组已空 */ }
  try { process.kill(n, signal); return true; } catch { return false; }
}

// 判断并解析可执行文件路径；不在白名单则抛 CMD_NOT_ALLOWED。
function resolveBin(name) {
  if (typeof name !== 'string' || name.length === 0) {
    throw new AppError(ERR.CMD_NOT_ALLOWED, '命令为空');
  }
  // 绝对路径：仅允许白名单内的绝对可执行
  if (name.includes('/')) {
    if (ABSOLUTE_ALLOWED.includes(name)) return name;
    throw new AppError(ERR.CMD_NOT_ALLOWED, `不允许的命令路径：${name}`);
  }
  // GIF 压缩用：每次现查（装好 gifsicle 后无需重启服务）；参数由 lib/compress.js 固定构造
  if (name === 'gifsicle') {
    const p = paths.gifsicleBin();
    if (!p) throw new AppError(ERR.ENV_MISSING, '未找到 gifsicle（可执行 brew install gifsicle 后重试）');
    return p;
  }
  const fixed = BIN_MAP[name];
  if (!fixed) {
    throw new AppError(ERR.CMD_NOT_ALLOWED, `命令不在白名单：${name}`);
  }
  return fixed;
}

// 摘掉全部代理环境变量（大小写不敏感）。
function stripProxyEnv(env) {
  for (const k of Object.keys(env)) {
    if (/^(https?_proxy|all_proxy|no_proxy)$/i.test(k)) delete env[k];
  }
}

// 构造子进程环境变量。
function buildEnv(opts) {
  /** @type {Record<string,string>} */
  const env = {};
  // envReplace=true：调用方给出**完整**环境 —— 不继承宿主。
  const replace = opts.envReplace === true;
  if (!replace) {
    for (const [k, v] of Object.entries(process.env)) {
      if (typeof v === 'string') env[k] = v;
    }
    env.PATH = paths.EXEC_PATH.join(':');
    // 剥离会向子 shell 注入行为的变量：BASH_ENV 会被每个非交互 bash source；
    // BASH_FUNC_* 是 bash 导出函数（同名命令会被函数拦截）。
    delete env.BASH_ENV;
    delete env.ENV;
    for (const k of Object.keys(env)) {
      if (k.startsWith('BASH_FUNC_')) delete env[k];
    }
    // 先清掉宿主 shell 里可能残留的失效代理，再注入**我们自己探测到的那一条**：
    // 开着系统代理（Clash Verge Rev / Shadowrocket 的「系统代理」）就走它，
    // 只开 TUN 时探测为空、这里不注入，流量交给虚拟网卡。详见 lib/proxy.js。
    stripProxyEnv(env);
    const px = proxy.current();
    if (px) {
      env.http_proxy = px.http;
      env.https_proxy = px.https;
      env.all_proxy = px.all;
      // 回环直连：curl / git / 子进程里的 Node 都认这两个写法
      env.no_proxy = px.noProxy;
      env.NO_PROXY = px.noProxy;
    }
  }
  // 显式追加的环境变量优先级最高
  if (opts.env) {
    for (const [k, v] of Object.entries(opts.env)) {
      if (v === undefined || v === null) delete env[k];
      else env[k] = String(v);
    }
  }
  return env;
}

// 创建一个受控子进程并等待结束。
export function run(bin, args, opts = {}) {
  const binPath = resolveBin(bin);
  const argsArr = Array.isArray(args) ? args.slice() : [];
  const env = buildEnv(opts);
  const timeoutMs = typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0
    ? opts.timeoutMs
    : DEFAULT_TIMEOUT_MS;

  return new Promise((resolve, reject) => {
    // 已取消：直接拒绝
    if (opts.signal && opts.signal.aborted) {
      reject(new AppError(ERR.CANCELLED, '任务已取消'));
      return;
    }

    let child;
    try {
      child = spawn(binPath, argsArr, {
        cwd: opts.cwd || paths.HOME,
        env,
        shell: false,            // ★ 红线：绝不使用 shell
        windowsHide: true,
        // 自成进程组：超时/取消时可整组回收。
        detached: true,
        stdio: [opts.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
      LIVE_CHILDREN.add(child);
    } catch (err) {
      reject(new AppError(ERR.CMD_FAILED, `无法启动命令 ${bin}`, String(err && err.message)));
      return;
    }

    /** @type {{stdout:string, stderr:string}} */
    const cap = { stdout: '', stderr: '' };
    // 单行累计上限：`makeLineReader.buf` 只在遇到 `\n` 时才吐出，命令若输出大量
    const LINE_MAX = 64 * 1024;
    let settled = false;
    let killedByUs = false;
    let killReason = null; // 'cancel' | 'timeout' | null
    let killTimer = null;

    const append = (which, chunk) => {
      if (cap[which].length < MAX_CAPTURE) {
        cap[which] += chunk;
        if (cap[which].length > MAX_CAPTURE) cap[which] = cap[which].slice(0, MAX_CAPTURE);
      }
    };

    // 逐行回调（保留残余，结束时 flush）
    const makeLineReader = (which) => {
      let buf = '';
      /** 把一行交给回调（回调异常不影响执行）。 */
      const emitLine = (line) => {
        if (!opts.onLine) return;
        try { opts.onLine(line, which); } catch { /* 回调异常不影响执行 */ }
      };
      return {
        push(chunk) {
          buf += chunk;
          let idx;
          while ((idx = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, idx).replace(/\r$/, '');
            buf = buf.slice(idx + 1);
            emitLine(line);
          }
          // 超长且始终没有换行 → 截断发一行，避免 buf 无界增长（见 LINE_MAX 注释）
          if (buf.length > LINE_MAX) {
            emitLine(`${buf.slice(0, LINE_MAX)} …（本行超过 ${LINE_MAX / 1024}KB，已截断）`);
            buf = '';
          }
        },
        flush() {
          if (buf.length === 0) return;
          const line = buf.replace(/\r$/, '');
          buf = '';
          emitLine(line.length > LINE_MAX ? `${line.slice(0, LINE_MAX)} …（本行已截断）` : line);
        },
      };
    };
    const outReader = makeLineReader('stdout');
    const errReader = makeLineReader('stderr');

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (d) => { append('stdout', d); outReader.push(d); });
    child.stderr?.on('data', (d) => { append('stderr', d); errReader.push(d); });

    // stdin
    if (opts.stdin !== undefined && child.stdin) {
      child.stdin.on('error', () => { /* 子进程没读 stdin 就退出：忽略 */ });
      try {
        child.stdin.write(opts.stdin);
        child.stdin.end();
      } catch { /* ignore */ }
    }

    // 整组回收：优先对子进程所属进程组发信号（负 pid），
    const killTree = (sig) => {
      const pid = child.pid;
      if (pid) {
        try { process.kill(-pid, sig); return; } catch { /* 退回单进程 */ }
      }
      try { child.kill(sig); } catch { /* ignore */ }
    };

    const doKill = (reason) => {
      if (settled || killedByUs) return;
      killedByUs = true;
      killReason = reason;
      killTree('SIGTERM');
      killTimer = setTimeout(() => killTree('SIGKILL'), KILL_GRACE_MS);
      if (killTimer.unref) killTimer.unref();
    };

    // 超时 / 取消都归到 doKill（SIGTERM → 宽限期 → SIGKILL）
    const timeoutTimer = setTimeout(() => doKill('timeout'), timeoutMs);
    if (timeoutTimer.unref) timeoutTimer.unref();

    const onAbort = () => doKill('cancel');
    if (opts.signal) {
      // executor 开头已对同一 signal 做过 aborted 早退，此处只需挂监听
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      if (killTimer) { clearTimeout(killTimer); killTimer = null; }
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
      LIVE_CHILDREN.delete(child); // 结束即注销，killAllNow 不会误伤已退出的进程
    };

    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      outReader.flush();
      errReader.flush();
      if (killReason === 'cancel') {
        reject(new AppError(ERR.CANCELLED, '任务已取消'));
      } else if (killReason === 'timeout') {
        reject(new AppError(
          ERR.TIMEOUT,
          `命令超时（>${Math.round(timeoutMs / 1000)}s）`,
          paths.tailLines(cap.stderr, 5) || undefined
        ));
      } else {
        resolve({ code: code === null ? -1 : code, signal: signal || null, stdout: cap.stdout, stderr: cap.stderr });
      }
    };

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new AppError(ERR.CMD_FAILED, `无法执行 ${bin}`, String(err && err.message)));
    });
    child.on('close', (code, signal) => finish(code, signal));
  });
}
export function spawnDetached(bin, args, opts = {}) {
  const binPath = resolveBin(bin);
  const argsArr = Array.isArray(args) ? args.slice() : [];
  // 服务进程要一个干净环境：宿主代理变量在 buildEnv 里统一摘掉
  const env = buildEnv({ env: opts.env });
  let out = 'ignore';
  let fd = null;
  if (opts.outFile) {
    try { fd = fs.openSync(opts.outFile, 'a'); out = fd; } catch { out = 'ignore'; }
  }
  let child;
  try {
    child = spawn(binPath, argsArr, {
      cwd: opts.cwd || paths.APP_DIR,
      env,
      shell: false,
      windowsHide: true,
      detached: true, // setsid：新会话、无控制终端，父进程退出后继续存活
      stdio: ['ignore', out, out],
    });
  } finally {
    // 子进程已经 dup 了这两个 fd，父侧立刻关掉，避免句柄泄漏
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
  child.unref();
  return child.pid || 0;
}

// 跑命令并把输出逐行转进任务日志；非零退出抛 CMD_FAILED（各模块原先各写一份）。
export async function runLogged(ctx, desc, bin, args, opts = {}) {
  const res = await ctx.exec.run(bin, args, {
    onLine: (line, stream) => { if (line.trim()) ctx.log(stream === 'stderr' ? 'warn' : 'info', line); },
    ...opts,
  });
  if (res.code !== 0) {
    throw new AppError(ERR.CMD_FAILED, `${desc}失败`, paths.tailLines(res.stderr || res.stdout));
  }
  return res;
}

// 执行并吞掉异常，返回统一的「子进程退出码」结构。
export async function runSafe(bin, args, opts = {}) {
  try {
    return await run(bin, args, opts);
  } catch (err) {
    return {
      code: -1,
      signal: null,
      stdout: '',
      stderr: (err && err.message) || String(err),
      errCode: (err && err.code) || null,
    };
  }
}

// POSIX 单引号转义：把任意字符串安全嵌入单引号 shell 片段。
export function posixQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

// 把字符串转义为 AppleScript 双引号字符串字面量的内容。
function escapeAppleScript(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

// 以管理员权限执行一条 shell 命令（弹系统密码框；密码不经过应用）。
export async function osascriptAdmin(shellCmd, opts = {}) {
  const script = `do shell script "${escapeAppleScript(shellCmd)}" with administrator privileges`;
  const timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS;

  const res = await run('osascript', ['-e', script], {
    timeoutMs,
    signal: opts.signal,
  });
  return {
    code: res.code,
    stdout: res.stdout,
    stderr: res.stderr,
    cancelled: res.code === -128,
  };
}

// 在 Finder 中打开一个目录（音乐模块 P0-6「在 Finder 打开下载目录」）。
export function openInFinder(dir, opts = {}) {
  const target = String(dir == null ? '' : dir);
  if (!target) return Promise.reject(new AppError(ERR.PARSE_FAILED, '目录为空'));
  return run(paths.OPEN_BIN, ['--', target], { ...opts });
}
