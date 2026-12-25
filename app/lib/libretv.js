// MacKit · LibreTV（后端模块）

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import * as paths from './paths.js';
import * as exec from './exec.js';
import * as proxy from './proxy.js';

const { ERR, AppError } = exec;

/** 启动后等 /api/status 就绪的上限（实测 82ms 起好，留足冷启动余量） */
const READY_TIMEOUT_MS = 45_000;
const READY_POLL_MS = 500;
const STOP_TIMEOUT_MS = 8_000;
const PROBE_TIMEOUT_MS = 1_500;
/** 清理残留进程后，等它把监听 socket 真正交还的上限 */
const PORT_FREE_TIMEOUT_MS = 3_000;
/** 下载超时：直连 GitHub 实测只有 7KB/s，9MB 可能 20 分钟；代理下 1.3 秒 */
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;
const LOG_TAIL_BYTES = 128 * 1024;
const STATUS_CACHE_MS = 2_000;

// API 未认证限流 60/h，改读 releases 页面
const RELEASE_PAGE_URL = 'https://github.com/LibreSpark/LibreTV/releases/latest';
const RELEASE_DOWNLOAD_BASE = 'https://github.com/LibreSpark/LibreTV/releases/download';
const ASSET_RE = /libretv-(\d+(?:\.\d+)*)-standalone\.tar\.gz/;
/** 只认纯数字版本目录名（自己解压出来的），避免把别的东西当版本 */
const VERSION_DIR_RE = /^\d+(?:\.\d+)*$/;
/** Fake-IP 兼容：只动 LibreTV SSRF 名单里的这一条，不做其他改动 */
const SSRF_NEEDLE = '["198.18.0.0",15,"ipv4"],';
const SSRF_ANCHOR = '["192.168.0.0",16,"ipv4"],';
const SSRF_NEXT = '["224.0.0.0",4,"ipv4"],';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 版本号比较（点分段按数值，不看字符串：2.9.0 < 2.10.0）。 */
export function cmpVersion(a, b) {
  const pa = String(a).split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x - y;
  }
  return 0;
}

/** 读日志尾部（只读最后 128KB，避免大日志拖垮内存）。 */
function readTail(file) {
  try {
    const st = fs.statSync(file);
    const size = Math.min(st.size, LOG_TAIL_BYTES);
    const buf = Buffer.alloc(size);
    const fd = fs.openSync(file, 'r');
    try { fs.readSync(fd, buf, 0, size, Math.max(0, st.size - size)); } finally { fs.closeSync(fd); }
    return buf.toString('utf8');
  } catch { return ''; }
}

function stripAnsi(text) {
  // eslint-disable-next-line no-control-regex
  return String(text || '').replace(/\u001B\[[0-9;]*[A-Za-z]/g, '');
}

function tailText(lines = 20) {
  const text = stripAnsi(readTail(paths.LIBRETV_LOG));
  if (!text) return '';
  const all = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  return all.slice(-lines).join('\n');
}

// 读 state.json。永远返回一个完整对象（缺字段用默认值补齐），
function readState() {
  const fallback = {
    version: null,
    port: paths.LIBRETV_DEFAULT_PORT,
    livePort: 0,
    password: '',
    lan: false,
    pid: 0,
    startedAt: 0,
    restartPending: false,
  };
  const asPort = (v, dft) => (Number.isInteger(v) && v > 0 && v < 65536 ? v : dft);
  try {
    const raw = JSON.parse(fs.readFileSync(paths.LIBRETV_STATE_JSON, 'utf8'));
    if (!raw || typeof raw !== 'object') return fallback;
    return {
      version: typeof raw.version === 'string' && raw.version ? raw.version : null,
      port: asPort(raw.port, fallback.port),
      livePort: asPort(raw.livePort, 0),
      password: typeof raw.password === 'string' ? raw.password : '',
      lan: raw.lan === true,
      pid: Number.isInteger(raw.pid) && raw.pid > 1 ? raw.pid : 0,
      startedAt: typeof raw.startedAt === 'number' ? raw.startedAt : 0,
      restartPending: raw.restartPending === true,
    };
  } catch { return fallback; }
}

// 该去探测哪个端口：有 pid 且记了 livePort 就用它（运行中改过端口的情形），
const probePort = (st) => (st.pid && st.livePort ? st.livePort : st.port);

/** 合并写回 state.json（600）。写失败不致命：界面会如实显示「未运行」。 */
function writeState(patch) {
  const next = { ...readState(), ...patch };
  try {
    fs.mkdirSync(paths.LIBRETV_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(paths.LIBRETV_STATE_JSON, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(paths.LIBRETV_STATE_JSON, 0o600); } catch { /* 目录已是 0700 */ }
  } catch { /* ignore */ }
  return next;
}

/** 只在仍是同一个 pid 时清运行态，避免并发路径下抹掉别人刚写的记录。 */
function clearPid(pid) {
  const cur = readState();
  if (cur.pid && pid && cur.pid !== pid) return;
  writeState({ pid: 0, startedAt: 0, livePort: 0 });
}

const versionDir = (version) => path.join(paths.LIBRETV_DIR, version);

/** 已解压的版本目录（升序）。 */
function installedVersions() {
  try {
    return fs.readdirSync(paths.LIBRETV_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory() && VERSION_DIR_RE.test(d.name))
      .map((d) => d.name)
      .sort(cmpVersion);
  } catch { return []; }
}

/** 一个版本目录是否「可运行」（server.js + .next 都在才算完整）。 */
function versionReady(version) {
  if (!version) return false;
  const dir = versionDir(version);
  return fs.existsSync(path.join(dir, 'server.js')) && fs.existsSync(path.join(dir, '.next'));
}

/** 是否检测到 TUN Fake-IP 网段（198.18.0.0/15）。 */
function hasFakeIpTun() {
  let ifaces = {};
  try { ifaces = os.networkInterfaces(); } catch { return false; }
  return Object.values(ifaces).flat()
    .some((i) => /^198\.(18|19)\./.test(String((i && i.address) || '')));
}

/** 只记录我们实际改过的文件 + 原始/改后哈希，避免误把上游文件当成自己的补丁 */
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
function readCompat() {
  try {
    const raw = JSON.parse(fs.readFileSync(paths.LIBRETV_SSRF_COMPAT_JSON, 'utf8'));
    return Array.isArray(raw && raw.files) ? raw.files : [];
  } catch { return []; }
}
function writeCompat(files) {
  try {
    if (!files.length) { fs.rmSync(paths.LIBRETV_SSRF_COMPAT_JSON, { force: true }); return; }
    fs.mkdirSync(paths.LIBRETV_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(paths.LIBRETV_SSRF_COMPAT_JSON, JSON.stringify({ files }, null, 2), { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(paths.LIBRETV_SSRF_COMPAT_JSON, 0o600); } catch { /* 目录已是 0700 */ }
  } catch { /* ignore */ }
}

/** 遍历某版本的 .next/server/chunks/*.js；读写失败时如实告警，不静默吞掉。 */
function eachSsrfChunk(version, fn, ctx) {
  const chunksDir = path.join(versionDir(version), '.next', 'server', 'chunks');
  let files = [];
  try { files = fs.readdirSync(chunksDir).filter((f) => f.endsWith('.js')); }
  catch (err) { ctx.log('warn', `读取 ${chunksDir} 失败：${err && err.message}`); return []; }
  const changed = [];
  for (const f of files) {
    const p = path.join(chunksDir, f);
    try {
      const src = fs.readFileSync(p, 'utf8');
      const out = fn(src);
      if (out !== src) {
        fs.writeFileSync(p, out, 'utf8');
        changed.push({ rel: path.relative(versionDir(version), p), src, out });
      }
    } catch (err) { ctx.log('warn', `处理 ${p} 失败：${err && err.message}`); }
  }
  return changed;
}

/** 启动时移除 SSRF 名单中的 198.18.0.0/15（仅 Fake-IP 存在时）；幂等。 */
export function applySsrfCompat(version, ctx, fakeIp = hasFakeIpTun()) {
  if (!fakeIp) return 0;
  const changed = eachSsrfChunk(version, (s) => (s.includes(SSRF_ANCHOR + SSRF_NEEDLE)
    ? s.replace(SSRF_ANCHOR + SSRF_NEEDLE, SSRF_ANCHOR)
    : s), ctx);
  if (!changed.length) return 0;
  const records = readCompat();
  for (const c of changed) {
    const entry = { version, rel: c.rel, origSha: sha256(c.src), patchedSha: sha256(c.out) };
    const i = records.findIndex((r) => r.version === version && r.rel === c.rel);
    if (i >= 0) records[i] = entry; else records.push(entry);
  }
  writeCompat(records);
  ctx.log('info', '已临时放行 LibreTV SSRF 名单中的 198.18.0.0/15（Fake-IP 兼容，停止时自动恢复）');
  return changed.length;
}

/** 停止时按补丁记录精确还原；文件已升级/改动就跳过，绝不误改上游文件。 */
export function restoreSsrfCompat(ctx) {
  const records = readCompat();
  if (!records.length) return 0;
  const rest = [];
  let n = 0;
  for (const r of records) {
    if (!VERSION_DIR_RE.test(String(r && r.version)) || String((r && r.rel) || '').includes('..')) continue;
    const p = path.join(versionDir(r.version), r.rel);
    let cur = '';
    try { cur = fs.readFileSync(p, 'utf8'); }
    catch { continue; } // 版本/文件已删除，丢弃记录
    const h = sha256(cur);
    if (h === r.origSha) continue; // 已还原
    if (h !== r.patchedSha || !cur.includes(SSRF_ANCHOR + SSRF_NEXT)) {
      ctx.log('warn', `跳过恢复 ${p}：文件已变化（可能已升级或手工修改）`);
      continue;
    }
    const out = cur.replace(SSRF_ANCHOR + SSRF_NEXT, SSRF_ANCHOR + SSRF_NEEDLE + SSRF_NEXT);
    if (sha256(out) !== r.origSha) {
      ctx.log('warn', `跳过恢复 ${p}：还原结果校验不一致`);
      continue;
    }
    try { fs.writeFileSync(p, out, 'utf8'); n += 1; }
    catch (err) { ctx.log('warn', `恢复 ${p} 失败：${err && err.message}`); rest.push(r); }
  }
  writeCompat(rest);
  if (n) ctx.log('info', `已恢复 LibreTV SSRF 名单中的 198.18.0.0/15（${n} 个文件）`);
  return n;
}

/** 当前该用哪个版本：优先 state 里记的（且目录完好），否则取最大的可用版本。 */
function pickVersion(st) {
  if (st.version && versionReady(st.version)) return st.version;
  const ready = installedVersions().filter(versionReady);
  return ready.length ? ready[ready.length - 1] : null;
}

/** 端口是否可监听（仅判本机 127.0.0.1，够用：服务默认也只绑这里）。 */
function isPortFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
}

/** 从 start 起找一个空闲端口（最多试 20 个）。 */
async function pickPort(start) {
  const from = Math.max(1024, Math.min(Number(start) || paths.LIBRETV_DEFAULT_PORT, 65535));
  for (let port = from; port < from + 20 && port < 65536; port += 1) {
    if (await isPortFree(port)) return port;
  }
  throw new AppError(ERR.CMD_FAILED, `端口 ${from}~${from + 19} 全被占用，请换一个起始端口`);
}

// 等端口真正释放再继续。
async function waitPortFree(port, timeoutMs = PORT_FREE_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isPortFree(port)) return true;
    await sleep(100);
  }
  return isPortFree(port);
}

async function probeStatus(port, timeoutMs = PROBE_TIMEOUT_MS) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/status`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data && typeof data === 'object' ? data : null;
  } catch { return null; }
}

/** 取真实路径（不存在时原样返回）。`/tmp` ↔ `/private/tmp` 这类软链会让字符串比较失效。 */
function realish(p) {
  try { return fs.realpathSync(p); } catch { return p; }
}

// 核对 pid 是否真的是我们拉起的那份 LibreTV。
async function checkOwner(pid) {
  const roots = [paths.LIBRETV_DIR, realish(paths.LIBRETV_DIR)];
  const under = (p) => roots.some((root) => p === root || p.startsWith(root + path.sep));

  const r = await exec.runSafe('ps', ['-o', 'command=', '-p', String(pid)], { timeoutMs: 8_000 });
  if (r.code === 0 && roots.some((root) => String(r.stdout || '').includes(root))) return true;

  const w = await exec.runSafe('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { timeoutMs: 8_000 });
  if (w.code !== 0) return false;
  return String(w.stdout || '').split(/\r?\n/)
    .filter((line) => line.startsWith('n'))
    .some((line) => under(realish(line.slice(1))));
}

// 归属结论的短缓存：状态页 5s 刷一次，每次都 spawn `ps` + `lsof` 两个子进程没必要。
let ownerCache = { pid: 0, at: 0, ours: false };
const OWNER_TTL_MS = 10_000;
const forgetOwner = () => { ownerCache = { pid: 0, at: 0, ours: false }; };

async function pidOwnedByUs(pid) {
  if (!exec.isPidAlive(pid)) return false;
  if (ownerCache.pid === pid && Date.now() - ownerCache.at < OWNER_TTL_MS) return ownerCache.ours;
  const ours = await checkOwner(pid);
  ownerCache = { pid, at: Date.now(), ours };
  return ours;
}

/** 轮询直到 /api/status 可达（或进程提前退出 / 超时）。 */
async function waitReady(ctx, pid, port) {
  const start = Date.now();
  let lastNotice = 0;
  while (Date.now() - start < READY_TIMEOUT_MS) {
    if (ctx.signal && ctx.signal.aborted) throw new AppError(ERR.CANCELLED, '任务已取消');
    const info = await probeStatus(port);
    if (info) return info;
    if (!exec.isPidAlive(pid)) {
      ctx.log('error', '进程已退出，未能监听端口');
      return null;
    }
    const waited = Date.now() - start;
    if (waited - lastNotice >= 5_000) {
      lastNotice = waited;
      ctx.log('info', `仍在等待 http://127.0.0.1:${port} 就绪（${Math.round(waited / 1000)}s）…`);
    }
    await sleep(READY_POLL_MS);
  }
  return null;
}

// 下载 / 查询用的 curl（统一超时与逐行日志）；非零退出即抛错。
function runNet(ctx, desc, args, extra = {}) {
  return exec.runLogged(ctx, desc, 'curl', args, { timeoutMs: DOWNLOAD_TIMEOUT_MS, ...extra });
}

async function probeAssetSize(url) {
  try {
    const res = await exec.run('curl', ['-sSIL', '--max-time', '30', url], { timeoutMs: 45_000 });
    const all = [...String(res.stdout || '').matchAll(/content-length:\s*(\d+)/gi)];
    const hit = all[all.length - 1];
    return hit ? Number(hit[1]) || 0 : 0;
  } catch { return 0; }
}

// 从 releases 页面解析版本与资产，避开 API 限流
async function fetchLatestRelease(ctx) {
  ctx.log('info', '正在查询 LibreTV 最新版本…');
  let res;
  try {
    // 页面约 15 万字节，不能逐行写日志
    res = await exec.run('curl', ['-fsSL', '--max-time', '60', RELEASE_PAGE_URL], { timeoutMs: 90_000 });
    if (res.code !== 0) {
      throw new AppError(ERR.NET_UNREACHABLE, '查询最新版本失败', paths.tailLines(res.stderr || res.stdout));
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(ERR.NET_UNREACHABLE, '查询最新版本失败', err && err.detail);
  }
  const html = String(res.stdout || '');
  const assetHit = ASSET_RE.exec(html);
  if (!assetHit) {
    throw new AppError(ERR.PARSE_FAILED, '未能在 releases 页面找到 standalone 包',
      `${RELEASE_PAGE_URL} 里没有匹配 ${ASSET_RE.source}`);
  }
  const version = assetHit[1];
  const assetName = assetHit[0];
  const base = `${RELEASE_DOWNLOAD_BASE}/v${version}`;
  const url = `${base}/${assetName}`;
  return {
    version,
    asset: { name: assetName, url, size: await probeAssetSize(url) },
    sumsUrl: `${base}/SHA256SUMS`,
    publishedAt: (/<relative-time[^>]*datetime="([^"]+)"/.exec(html) || [])[1] || null,
  };
}

/** 从 SHA256SUMS 文本里取某个文件的期望哈希。 */
function findExpectedHash(sumsText, fileName) {
  for (const line of String(sumsText || '').split(/\r?\n/)) {
    const m = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim());
    if (m && m[2].trim() === fileName) return m[1].toLowerCase();
  }
  return null;
}

// 下载 + 校验 + 解压到 `~/.mackit/libretv/<版本>/`。
async function prepareVersion(ctx, rel) {
  const version = rel.version;
  const target = versionDir(version);
  if (versionReady(version)) {
    ctx.log('info', `v${version} 已存在，跳过下载`);
    return version;
  }
  const tmp = path.join(os.tmpdir(), `mackit-libretv-${version}-${Date.now()}.tar.gz`);
  try {
    const sizeHint = rel.asset.size ? `（${(rel.asset.size / 1024 / 1024).toFixed(1)} MB）` : '';
    ctx.log('info', `下载 ${rel.asset.name}${sizeHint}…`);
    try {
      await runNet(ctx, '下载 LibreTV 包',
        ['-fsSL', '--retry', '2', '--max-time', '1800', '-o', tmp, rel.asset.url]);
    } catch (err) {
      throw new AppError(ERR.NET_UNREACHABLE, '下载失败',
        err && err.detail
          ? err.detail
          : `当前出网通道：${proxy.describe()}；请确认代理 / TUN 可用后重试`);
    }
    const size = (() => { try { return fs.statSync(tmp).size; } catch { return 0; } })();
    if (!size) throw new AppError(ERR.IO_ERROR, '下载得到的文件为空', tmp);
    ctx.log('ok', `已下载 ${(size / 1024 / 1024).toFixed(1)} MB`);

    // 校验：有 SHA256SUMS 就一定用；拿不到（网络问题）只告警不中断 —— 但也明确告诉用户
    if (rel.sumsUrl) {
      let sumsRes = null;
      try {
        sumsRes = await runNet(ctx, '获取校验和', ['-fsSL', '--max-time', '60', rel.sumsUrl], { timeoutMs: 90_000 });
      } catch (err) {
        const detail = (err && (err.detail || err.message)) || '网络错误';
        ctx.log('warn', `获取 SHA256SUMS 失败（${detail}），跳过完整性校验`);
      }
      const expected = sumsRes && sumsRes.code === 0 ? findExpectedHash(sumsRes.stdout, rel.asset.name) : null;
      if (sumsRes && sumsRes.code === 0 && !expected) {
        ctx.log('warn', '未能从 SHA256SUMS 中取到校验值，跳过完整性校验');
      } else if (expected) {
        const actual = crypto.createHash('sha256').update(fs.readFileSync(tmp)).digest('hex');
        if (actual !== expected) {
          throw new AppError(ERR.PARSE_FAILED, 'SHA256 校验失败，包可能被篡改或下载不完整',
            `期望 ${expected}\n实际 ${actual}`);
        }
        ctx.log('ok', 'SHA256 校验通过');
      }
    }

    fs.mkdirSync(target, { recursive: true, mode: 0o700 });
    const ex = await exec.runSafe('tar', ['-xzf', tmp, '-C', target], { timeoutMs: 180_000 });
    if (ex.code !== 0) {
      try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* ignore */ }
      throw new AppError(ERR.CMD_FAILED, `解压失败（tar 退出码 ${ex.code}）`, paths.tailLines(ex.stderr));
    }
    if (!versionReady(version)) {
      try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* ignore */ }
      throw new AppError(ERR.PARSE_FAILED, '解压结果不完整（缺少 server.js 或 .next）', target);
    }
    ctx.log('ok', `已解压到 ${target}`);
    return version;
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
  }
}

function genPassword() {
  // 去掉容易看错的 0/O/1/l/I
  const alphabet = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(14);
  let out = '';
  for (let i = 0; i < 14; i += 1) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

// 启动（内部实现）。已在运行会抛 SKIP；端口被占则自动顺延并持久化。
async function startVersion(ctx, version) {
  const dir = versionDir(version);
  if (!versionReady(version)) {
    throw new AppError(ERR.ENV_MISSING, `v${version} 的文件不完整`, `请重新安装（缺 server.js 或 .next）：${dir}`);
  }
  applySsrfCompat(version, ctx);
  const st = readState();
  const prevOurs = st.pid ? await pidOwnedByUs(st.pid) : false;
  const prevPort = probePort(st);
  if (prevOurs && await probeStatus(prevPort)) {
    throw new AppError(ERR.SKIP, `服务已在运行（端口 ${prevPort}）`);
  }
  if (prevOurs) {
    // 有 pid 但探测不到 —— 半死状态，先收掉再起，避免留下僵尸占端口
    ctx.log('warn', `发现残留进程（pid ${st.pid}）无响应，先清理`);
    exec.killPid(st.pid, 'SIGTERM');
    forgetOwner();
    await waitPortFree(prevPort);
    clearPid(st.pid);
  }

  const want = st.port || paths.LIBRETV_DEFAULT_PORT;
  const port = (await isPortFree(want)) ? want : await pickPort(want + 1);
  if (port !== want) ctx.log('warn', `端口 ${want} 被占用，改用 ${port}`);

  const password = st.password || genPassword();
  const host = st.lan ? '0.0.0.0' : '127.0.0.1';
  fs.mkdirSync(paths.LIBRETV_DIR, { recursive: true, mode: 0o700 });

  const nodeBin = paths.NODE_BIN;
  if (!fs.existsSync(nodeBin)) {
    throw new AppError(ERR.ENV_MISSING, '未找到 node', `期望路径：${nodeBin}`);
  }

  const pid = exec.spawnDetached('node', [path.join(dir, 'server.js')], {
    cwd: dir,
    outFile: paths.LIBRETV_LOG,
    env: { PORT: String(port), HOSTNAME: host, PASSWORD: password, NODE_ENV: 'production' },
  });
  if (!pid) throw new AppError(ERR.CMD_FAILED, '未能拉起 LibreTV 进程', `请查看日志：${paths.LIBRETV_LOG}`);
  forgetOwner();

  // port 是配置值，livePort 是这一份实例真正监听的端口；restartPending 到这里就算消费掉了
  writeState({ version, port, livePort: port, password, lan: st.lan, pid, startedAt: Date.now(), restartPending: false });
  ctx.log('info', `已拉起进程（pid ${pid}，v${version}），等待 http://127.0.0.1:${port} 就绪…`);

  // 启动失败 / 取消时同样要把兼容补丁还原，避免留下放行状态
  let info = null;
  try { info = await waitReady(ctx, pid, port); }
  catch (err) {
    exec.killPid(pid, 'SIGTERM');
    clearPid(pid);
    restoreSsrfCompat(ctx);
    throw err;
  }
  if (!info) {
    exec.killPid(pid, 'SIGTERM');
    clearPid(pid);
    restoreSsrfCompat(ctx);
    throw new AppError(ERR.CMD_FAILED, '启动失败：端口未就绪', tailText(20) || '日志为空');
  }
  ctx.log('ok', `LibreTV v${info.version || version} 已就绪：http://127.0.0.1:${port}`);
  ctx.log('info', '访问密码可在页面「访问密码」一栏查看 / 复制');
  if (st.lan) ctx.log('warn', `已允许局域网访问：同网段设备可用 http://<本机IP>:${port} 打开`);
  return { port, info };
}

/** 停止（内部实现）。未运行时抛 SKIP。 */
async function stopVersion(ctx) {
  const st = readState();
  const pid = st.pid;
  const ours = pid ? await pidOwnedByUs(pid) : false;
  if (!ours) {
    if (pid && exec.isPidAlive(pid)) {
      ctx.log('warn', `记录的 pid ${pid} 已不是 LibreTV（可能被系统复用），不发任何信号，仅清理记录`);
    }
    clearPid(pid);
    const port = probePort(st);
    if (await probeStatus(port)) {
      ctx.log('warn', `端口 ${port} 上仍有服务响应，但不是 MacKit 启动的，不做处理`);
      throw new AppError(ERR.SKIP, `端口 ${port} 上的实例不是 MacKit 启动的`);
    }
    throw new AppError(ERR.SKIP, '服务未在运行');
  }

  const uptime = st.startedAt ? `，已运行 ${Math.round((Date.now() - st.startedAt) / 1000)}s` : '';
  ctx.log('info', `正在停止（pid ${pid}${uptime}）…`);
  exec.killPid(pid, 'SIGTERM');
  const deadline = Date.now() + STOP_TIMEOUT_MS;
  while (Date.now() < deadline && exec.isPidAlive(pid)) {
    if (ctx.signal && ctx.signal.aborted) break;
    await sleep(200);
  }
  if (exec.isPidAlive(pid)) {
    ctx.log('warn', `进程 ${STOP_TIMEOUT_MS / 1000}s 内未退出，改用 SIGKILL`);
    exec.killPid(pid, 'SIGKILL');
    await sleep(400);
  }
  if (exec.isPidAlive(pid)) {
    throw new AppError(ERR.CMD_FAILED, '停止失败：进程仍在运行', `请手动结束 pid ${pid}`);
  }
  forgetOwner();
  clearPid(pid);
  restoreSsrfCompat(ctx);
  ctx.log('ok', '服务已停止');
}

/** 安装步骤组（install 与 update 共用）。 */
function prepareSteps(slot) {
  return [
    {
      id: 'resolve', title: '查询最新版本',
      run: async (ctx) => {
        slot.rel = await fetchLatestRelease(ctx);
        ctx.log('ok', `最新版本 v${slot.rel.version}${slot.rel.publishedAt ? `（${String(slot.rel.publishedAt).slice(0, 10)}）` : ''}`);
        const cur = pickVersion(readState());
        if (cur) ctx.log('info', `当前已安装：v${cur}`);
      },
    },
    {
      id: 'fetch', title: '下载并解压',
      run: async (ctx) => {
        if (!slot.rel) throw new AppError(ERR.SKIP, '版本查询失败，跳过下载');
        slot.version = await prepareVersion(ctx, slot.rel);
      },
    },
  ];
}

const actions = {
  install: {
    title: '安装 LibreTV',
    destructive: false,
    steps: () => {
      /** @type {{rel?:object, version?:string}} */
      const slot = {};
      return [
        ...prepareSteps(slot),
        {
          id: 'record', title: '记录安装版本',
          run: async (ctx) => {
            if (!slot.version) throw new AppError(ERR.SKIP, '下载解压未完成，不记录版本');
            const st = readState();
            writeState({ version: slot.version, password: st.password || genPassword() });
            ctx.log('ok', `已安装 LibreTV v${slot.version}`);
            ctx.log('info', '下一步点「启动」即可；首次启动会自动分配端口并生成访问密码');
          },
        },
      ];
    },
  },

  start: {
    title: '启动 LibreTV',
    destructive: false,
    steps: () => [{
      id: 'start', title: '启动 LibreTV',
      run: async (ctx) => {
        const version = pickVersion(readState());
        if (!version) {
          throw new AppError(ERR.ENV_MISSING, '尚未安装 LibreTV', '请先点「安装」下载官方包');
        }
        await startVersion(ctx, version);
      },
    }],
  },

  stop: {
    title: '停止 LibreTV',
    destructive: false,
    steps: () => [{ id: 'stop', title: '停止 LibreTV', run: async (ctx) => { await stopVersion(ctx); } }],
  },

  restart: {
    title: '重启 LibreTV',
    destructive: false,
    steps: () => [
      { id: 'stop', title: '停止 LibreTV', run: async (ctx) => { await stopVersion(ctx); } },
      {
        id: 'start', title: '启动 LibreTV',
        run: async (ctx) => {
          const version = pickVersion(readState());
          if (!version) throw new AppError(ERR.ENV_MISSING, '尚未安装 LibreTV', '请先点「安装」');
          await startVersion(ctx, version);
        },
      },
    ],
  },

  update: {
    title: '更新 LibreTV',
    destructive: false,
    steps: () => {
      /** @type {{rel?:object, version?:string}} */
      const slot = {};
      return [
        ...prepareSteps(slot),
        {
          id: 'switch', title: '切换到新版本',
          run: async (ctx) => {
            const prev = readState();
            const prevVersion = pickVersion(prev);
            const wasRunning = prev.pid ? await pidOwnedByUs(prev.pid) : false;
            // <= 0：上游不比本地新就不动。用 === 0 的话，本地版本比上游新时会被「降级」过去
            if (prevVersion && cmpVersion(slot.version, prevVersion) <= 0 && versionReady(slot.version)) {
              const cmp = cmpVersion(slot.version, prevVersion);
              ctx.log('info', cmp === 0
                ? `已是最新版本 v${prevVersion}，无需切换`
                : `本地版本 v${prevVersion} 比上游 v${slot.version} 更新，保持本地版本`);
              if (!wasRunning) {
                ctx.log('info', '顺带启动服务');
                await startVersion(ctx, prevVersion);
              }
              return;
            }
            if (wasRunning) {
              await stopVersion(ctx).catch((err) => {
                if (err instanceof AppError && err.code === ERR.SKIP) return;
                throw err;
              });
            }
            try {
              await startVersion(ctx, slot.version);
            } catch (err) {
              // 回滚：新版本起不来就退回旧版本继续跑，别让用户落到「更新完服务不可用」
              if (prevVersion && versionReady(prevVersion)) {
                ctx.log('warn', `新版本启动失败，回滚到 v${prevVersion}`);
                await startVersion(ctx, prevVersion).catch(() => {
                  ctx.log('error', `回滚也失败了，请查看日志：${paths.LIBRETV_LOG}`);
                });
              }
              throw err;
            }
            writeState({ version: slot.version });
            // 切换成功后清理旧版本目录（只留当前这一份，避免每次更新堆 48MB）
            for (const v of installedVersions()) {
              if (v === slot.version) continue;
              try {
                fs.rmSync(versionDir(v), { recursive: true, force: true });
                ctx.log('info', `已清理旧版本 v${v}`);
              } catch { /* 删不掉不影响使用 */ }
            }
          },
        },
      ];
    },
  },

  uninstall: {
    title: '卸载 LibreTV',
    destructive: true,
    steps: () => [
      {
        id: 'stop', title: '停止服务',
        run: async (ctx) => {
          // 未在运行时抛 SKIP → runner 记为跳过，不中断后续删除
          await stopVersion(ctx);
        },
      },
      {
        id: 'purge', title: '删除程序与状态',
        run: async (ctx) => {
          try { fs.rmSync(paths.LIBRETV_DIR, { recursive: true, force: true }); }
          catch (err) {
            throw new AppError(ERR.IO_ERROR, '删除目录失败', `${paths.LIBRETV_DIR}\n${err && err.message}`);
          }
          ctx.log('ok', `已删除 ${paths.LIBRETV_DIR}`);
          ctx.log('info', '浏览器里的观看历史存在本地 IndexedDB，不受影响');
        },
      },
    ],
  },

  configure: {
    title: '修改 LibreTV 配置',
    destructive: false,
    steps: (params) => [{
      id: 'config', title: '写入配置',
      run: async (ctx) => {
        const st = readState();
        const patch = {};
        if (params && params.password !== undefined) {
          const pw = String(params.password || '');
          if (pw.length > 0 && pw.length < 6) {
            throw new AppError(ERR.PARSE_FAILED, '访问密码至少 6 位');
          }
          patch.password = pw || genPassword();
          ctx.log('ok', pw ? '访问密码已更新' : '已重置为随机密码（可在页面「访问密码」一栏查看）');
        }
        if (params && params.port !== undefined && params.port !== null && params.port !== '') {
          const port = Number(params.port);
          if (!Number.isInteger(port) || port < 1024 || port > 65535) {
            throw new AppError(ERR.PARSE_FAILED, '端口需为 1024~65535 的整数');
          }
          patch.port = port;
          ctx.log('ok', `端口已设为 ${port}`);
        }
        if (params && params.lan !== undefined) {
          patch.lan = !!params.lan;
          ctx.log('ok', patch.lan ? '已允许局域网访问（注意：同网段设备都能打开）' : '已限制为仅本机访问');
        }
        if (Object.keys(patch).length === 0) {
          ctx.log('warn', '没有需要修改的项');
          return;
        }
        // 运行中改配置：进程还跑在旧端口 / 旧密码上，打个标记让状态页如实说明，
        // 否则界面会把「新端口、新密码」当成正在生效的值（复制过去必然登录失败）
        const running = st.pid ? await pidOwnedByUs(st.pid) : false;
        if (running) {
          patch.restartPending = true;
          // 只报真正改了的项，别在只改密码时说「端口变更」
          const changed = [];
          if (patch.port !== undefined && patch.port !== st.port) changed.push(`端口 ${patch.port}`);
          if (patch.password !== undefined) changed.push('访问密码');
          if (patch.lan !== undefined) changed.push('监听地址');
          ctx.log('warn', `${changed.join('、') || '设置'}已保存；当前实例仍在端口 ${probePort(st)} 上按旧配置运行，点「重启」后生效（几秒，播放中的页面刷新一下即可）`);
        }
        writeState(patch);
      },
    }],
  },

  open: {
    title: '在浏览器打开',
    destructive: false,
    steps: () => [{
      id: 'open', title: '打开站点',
      run: async (ctx) => {
        const st = readState();
        const port = probePort(st);
        if (!await probeStatus(port)) {
          throw new AppError(ERR.NOT_FOUND, `服务未在运行（端口 ${port} 无响应）`, '请先点「启动」');
        }
        const url = `http://127.0.0.1:${port}/`;
        const res = await exec.runSafe(paths.OPEN_BIN, [url], { timeoutMs: 15_000 });
        if (res.code !== 0) throw new AppError(ERR.CMD_FAILED, '打开浏览器失败', paths.tailLines(res.stderr));
        ctx.log('ok', `已在浏览器打开 ${url}`);
      },
    }],
  },
};

let statusCache = { at: 0, value: null };

async function collectStatus() {
  const st = readState();
  const installed = installedVersions();
  const version = pickVersion(st);
  const alive = st.pid ? exec.isPidAlive(st.pid) : false;
  const ours = alive ? await pidOwnedByUs(st.pid) : false;
  const info = await probeStatus(probePort(st));
  const running = !!info;
  // 实际能访问的端口：跑着就是 livePort，没跑就是配置里的端口
  const urlPort = running ? probePort(st) : st.port;
  return {
    installed: !!version,
    installedVersions: installed,
    version,
    dir: version ? versionDir(version) : null,
    /** 目录里的版本与 state 记录不一致（手工动过目录）时前端应提示重新启动 */
    versionMismatch: !!(version && st.version && version !== st.version),
    /** 配置端口（下次启动用）；运行中改过端口时它与 livePort 不同 */
    port: st.port,
    /** 这次实例实际监听的端口（没在跑 → 0） */
    livePort: running ? probePort(st) : 0,
    /** 配置改过但还没重启：界面要明确提示「重启后生效」 */
    restartPending: running && st.restartPending,
    password: st.password,
    lan: st.lan,
    running,
    /** 是 MacKit 拉起的实例（可以停） */
    managed: running && ours,
    /** 端口有响应但 pid 不是我们的（用户手动跑的 / 别的工具）→ 只能提示 */
    foreign: running && !ours,
    pid: ours ? st.pid : null,
    startedAt: ours ? st.startedAt : 0,
    serverVersion: running ? (info.version || null) : null,
    passwordRequired: running ? info.passwordRequired === true : null,
    url: `http://127.0.0.1:${urlPort}/`,
    /** 局域网模式下的可用地址（只给本机第一个物理网卡） */
    lanUrl: st.lan ? `http://${firstLanIp()}:${urlPort}/` : null,
    logFile: paths.LIBRETV_LOG,
    stateFile: paths.LIBRETV_STATE_JSON,
    defaultPort: paths.LIBRETV_DEFAULT_PORT,
    node: { bin: paths.NODE_BIN, exists: fs.existsSync(paths.NODE_BIN) },
  };
}

/** 第一个物理网卡 IPv4（局域网地址用；取不到返回 127.0.0.1）。 */
function firstLanIp() {
  let ifaces = {};
  try { ifaces = os.networkInterfaces(); } catch { return '127.0.0.1'; }
  for (const [name, list] of Object.entries(ifaces)) {
    if (/^(utun|awdl|llw|gif|stf|anpi|bridge)/i.test(name)) continue;
    for (const item of list || []) {
      const family = typeof item.family === 'string' ? item.family : `IPv${item.family}`;
      if (family === 'IPv4' && !item.internal && !item.address.startsWith('169.254.')) return item.address;
    }
  }
  return '127.0.0.1';
}

// GET /api/libretv/status
async function status(params) {
  const force = !!(params && params.force === true);
  const now = Date.now();
  if (!force && statusCache.value && now - statusCache.at < STATUS_CACHE_MS) return statusCache.value;
  const value = await collectStatus();
  statusCache = { at: now, value };
  return value;
}

/** GET /api/libretv/latest —— 上游最新版本（与本地对比）。 */
async function latest(params) {
  const st = readState();
  const version = pickVersion(st);
  const ctx = {
    params: params || {},
    log: () => {},
    setChannel: () => {},
    exec,
  };
  try {
    const rel = await fetchLatestRelease(ctx);
    return {
      version: rel.version,
      publishedAt: rel.publishedAt,
      size: rel.asset.size,
      upToDate: version ? cmpVersion(rel.version, version) <= 0 : null,
      localVersion: version,
      error: null,
      checkedAt: Date.now(),
    };
  } catch (err) {
    return {
      version: null,
      publishedAt: null,
      size: null,
      upToDate: null,
      localVersion: version,
      error: err instanceof AppError ? (err.detail || err.message) : String(err && err.message),
      checkedAt: Date.now(),
    };
  }
}

/** GET /api/libretv/logs?lines=N */
function logs(params) {
  const want = Number(params && params.lines);
  const lines = Number.isInteger(want) ? Math.min(Math.max(want, 20), 500) : 120;
  const text = stripAnsi(readTail(paths.LIBRETV_LOG));
  if (!text) return { exists: false, file: paths.LIBRETV_LOG, text: '' };
  const all = text.split(/\r?\n/).filter((l) => l.length > 0);
  return { exists: true, file: paths.LIBRETV_LOG, text: all.slice(-lines).join('\n') };
}

export default {
  id: 'libretv',
  actions,
  queries: { status, latest, logs },
};
