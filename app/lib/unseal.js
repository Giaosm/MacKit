// MacKit · 应用解隔离（后端模块）

import fs from 'node:fs';
import path from 'node:path';
import * as paths from './paths.js';
import * as exec from './exec.js';

const { ERR, AppError } = exec;

const QUARANTINE = 'com.apple.quarantine';
const QTN_FLAG_USER_APPROVED = 0x40; // 用户在 Gatekeeper 弹窗点过「打开」后置位
/** 手工粘贴路径时的文件夹展开深度（用户可能给一个套了几层的目录）。 */
const MAX_DEPTH = 5;
/** 扫描 /Applications 的递归深度（`/Applications/Foo.app` 在第 1 层；留几层容套装目录）。 */
const APP_SCAN_DEPTH = 4;
/** 图标 data URI 的进程内缓存上限（path+mtime → URI；FIFO 淘汰）。 */
const ICON_CACHE_MAX = 80;
const XATTR_TIMEOUT = 120_000;
const ADMIN_TIMEOUT = 180_000;

// 规范化一个输入路径：剥离首尾引号 / 去空白 / 展开 `~`。
function cleanPath(raw) {
  let s = raw;
  if (s && typeof s === 'object') s = s.path;
  s = String(s == null ? '' : s);
  s = s.trim();
  s = s.replace(/^["']+/, '').replace(/["']+$/, '').trim();
  if (s.startsWith('~')) s = paths.HOME + s.slice(1);
  return s;
}

// 递归发现目录内的 `.app`（≤ maxDepth 层）；命中 `.app` 后不再深入其内部。
function findApps(dir, opts = {}) {
  const maxDepth = Number.isInteger(opts.maxDepth) ? opts.maxDepth : MAX_DEPTH;
  const skipHidden = opts.skipHidden === true;
  const out = [];
  const walk = (d, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (skipHidden && e.name.startsWith('.')) continue;
      const full = path.join(d, e.name);
      if (e.name.endsWith('.app') && (e.isDirectory() || e.isSymbolicLink())) { out.push(full); continue; }
      if (!e.isDirectory()) continue;
      walk(full, depth + 1);
    }
  };
  walk(dir, 1);
  return out;
}

function expandTargets(inputs) {
  const targets = [];
  const seen = new Set();
  for (const raw of inputs) {
    const p = cleanPath(raw);
    if (!p) continue;
    if (!fs.existsSync(p)) { targets.push({ input: cleanPath(raw), path: p, missing: true }); continue; }
    let st;
    try { st = fs.statSync(p); } catch { targets.push({ input: p, path: p, missing: true }); continue; }
    const push = (t) => { if (!seen.has(t)) { seen.add(t); targets.push({ input: p, path: t, missing: false }); } };
    if (st.isDirectory() && !p.endsWith('.app')) {
      const apps = findApps(p, { maxDepth: MAX_DEPTH, skipHidden: false });
      if (apps.length > 0) for (const a of apps) push(a);
      else push(p); // 无 .app 的文件夹：直接对文件夹本身（`-r` 递归）执行
    } else {
      push(p);
    }
  }
  return targets;
}

async function probeQuarantine(p, opts = {}) {
  const recursive = opts.recursive === true;
  try {
    if (!recursive) {
      const r = await exec.run('xattr', ['-px', QUARANTINE, p], { timeoutMs: 10_000 });
      if (r.code !== 0) {
        const err = `${r.stderr || ''} ${r.stdout || ''}`;
        if (/no such xattr/i.test(err)) return { present: false, flags: null };
        return { present: null, flags: null };
      }
      const hex = r.stdout.replace(/\s+/g, '');
      if (!hex) return { present: true, flags: null };
      const token = Buffer.from(hex, 'hex').toString('utf8').split(';')[0];
      const flags = parseInt(token, 16);
      return { present: true, flags: Number.isNaN(flags) ? null : flags };
    }
    const res = await exec.run('xattr', ['-r', '-l', p], { timeoutMs: 20_000 });
    if (res.code !== 0) return { present: null, flags: null };
    const hit = new RegExp(`(^|\\n)[^\\n]*${QUARANTINE.replace(/\./g, '\\.')}`).test(res.stdout);
    return { present: hit, flags: null };
  } catch { return { present: null, flags: null }; }
}

/** 尽力而为判断是否需要管理员权限（文件不可写 → 大概率需要）。 */
function guessNeedsAdmin(p) {
  try { fs.accessSync(p, fs.constants.W_OK); return false; } catch { return true; }
}

// 预检单个输入 → PrecheckItem。
async function precheckOne(raw) {
  const input = String(raw == null ? '' : raw);
  const p = cleanPath(raw);
  const item = { input, path: p, exists: false, isDir: false, hasQuarantine: null, needsAdmin: null };
  if (!p) { item.note = '路径为空'; return item; }
  if (!fs.existsSync(p)) { item.note = '路径不存在'; return item; }

  item.exists = true;
  try { item.isDir = fs.statSync(p).isDirectory(); } catch { item.isDir = false; }
  // .app 只看 bundle 根（与扫描口径一致、且不用递归整个包）；其它路径保留递归语义
  item.hasQuarantine = (await probeQuarantine(p, { recursive: !p.endsWith('.app') })).present;
  item.needsAdmin = guessNeedsAdmin(p);

  if (item.isDir && !p.endsWith('.app')) {
    const apps = findApps(p, { maxDepth: MAX_DEPTH, skipHidden: false });
    item.discovered = apps;
    if (apps.length === 0) item.note = '未发现 .app，将直接对文件夹执行';
    else item.note = `发现 ${apps.length} 个 .app`;
  }
  return item;
}

// GET /api/unseal/precheck?paths=a|b|c → { items: PrecheckItem[] }
async function queryPrecheck(params) {
  const list = Array.isArray(params && params.paths) ? params.paths : [];
  const items = [];
  for (const raw of list) items.push(await precheckOne(raw));
  return { items };
}

const actions = {
  /** 解隔离（批量；文件夹递归展开 .app） */
  unseal_paths: {
    title: '解隔离',
    destructive: false,
    steps: (params) => {
      const inputs = Array.isArray(params && params.paths) ? params.paths : [];
      const targets = expandTargets(inputs);
      if (targets.length === 0) {
        return [{
          id: 'noop', title: '无待处理路径',
          run: async (ctx) => { ctx.log('warn', '未提供任何有效路径'); },
        }];
      }
      return targets.map((t, i) => ({
        id: `unseal_${i}`,
        title: t.missing ? `路径不存在 ${t.path}` : `解隔离 ${path.basename(t.path)}`,
        path: t.path,
        run: async (ctx) => {
          if (t.missing) {
            ctx.log('error', `路径不存在：${t.path}`);
            throw new AppError(ERR.NOT_FOUND, `路径不存在：${t.path}`);
          }
          ctx.log('info', `正在处理: ${t.path}`);

          // ① 普通权限（-dr 递归删除）
          const r1 = await ctx.exec.run('xattr', ['-dr', QUARANTINE, t.path], { timeoutMs: XATTR_TIMEOUT });
          if (r1.code === 0) { ctx.log('ok', '已成功移除隔离属性'); return; }

          // ② 降级为图形授权
          ctx.log('warn', '普通权限不足，需要管理员授权...');
          const cmd = `xattr -dr ${QUARANTINE} ${ctx.exec.posixQuote(t.path)}`;
          const r2 = await ctx.exec.osascriptAdmin(cmd, { timeoutMs: ADMIN_TIMEOUT });
          if (r2.cancelled) {
            // -128：用户取消授权 → 记为 skip，不中断其余项
            throw new AppError(ERR.AUTH_CANCELLED, '用户取消授权');
          }
          if (r2.code === 0) { ctx.log('ok', '已成功移除隔离属性（管理员权限）'); return; }
          throw new AppError(ERR.CMD_FAILED, '移除隔离属性失败，请重试', (r2.stderr || r1.stderr || '').trim());
        },
      }));
    },
    finalize: (task, { log }) => {
      const { ok, fail, skip } = task.counts;
      // 取消优先：不得把已取消的任务改写为 ok
      if (task.status === 'cancelled') {
        log('info', `任务已取消：成功 ${ok} / 跳过 ${skip} / 失败 ${fail}`);
        return;
      }
      // 全失败才判 fail；部分成功视为 ok（对齐批量不中断语义）
      if (fail > 0 && ok === 0) {
        task.status = 'fail';
      } else {
        task.status = 'ok';
        task.error = null;
      }
      log('info', `处理完成：成功 ${ok} / 跳过 ${skip} / 失败 ${fail}`);
      if (ok > 0 && fail > 0) log('warn', '部分应用已解隔离；失败项可复制路径后重试');
      if (ok === 0 && fail === 0) log('warn', '没有任何应用被处理（可能已全部取消授权）');
    },
  },
};

// 简易并发限流：最多 limit 个 fn 同时进行。
async function mapLimit(items, limit, fn) {
  let i = 0;
  const worker = async () => {
    while (i < items.length) {
      const idx = i++;
      await fn(items[idx], idx);
    }
  };
  const n = Math.min(Math.max(limit, 1), items.length || 1);
  await Promise.all(Array.from({ length: n }, () => worker()));
}

/** 图标缓存：`<path>:<mtimeMs>` → data URI（见 ICON_CACHE_MAX）。 */
const iconCache = new Map();

/** 上次硬杀（SIGKILL）可能留下 `.mackit-icon-*.png`；进程内第一次出图标前清一次超 1h 的孤儿。 */
let iconsSwept = false;
function sweepOrphanIcons() {
  if (iconsSwept) return;
  iconsSwept = true;
  try {
    const cutoff = Date.now() - 60 * 60 * 1000;
    for (const name of fs.readdirSync(paths.MACKIT_DIR)) {
      if (!name.startsWith('.mackit-icon-') || !name.endsWith('.png')) continue;
      const full = path.join(paths.MACKIT_DIR, name);
      try { if (fs.statSync(full).mtimeMs < cutoff) fs.rmSync(full, { force: true }); } catch { /* ignore */ }
    }
  } catch { /* 目录不存在 / 读不了都不影响图标生成 */ }
}

// 取应用主图标，转成 PNG 的 data URI（sips 把最大的 .icns 缩放至 128px）。
async function appIconDataUri(app) {
  // 缓存键带上 mtime：应用被更新后图标失效重算，未被更新则直接命中（省掉一次 sips 子进程）
  let mtime = 0;
  try { mtime = fs.statSync(app).mtimeMs; } catch { /* ignore */ }
  const cacheKey = `${app}:${mtime}`;
  const cached = iconCache.get(cacheKey);
  if (cached) return cached;
  sweepOrphanIcons();
  const resDir = path.join(app, 'Contents', 'Resources');
  /** @type {{full:string, size:number}[]} */
  let candidates = [];
  try {
    const walk = (d, depth) => {
      if (depth > 2) return;
      let entries;
      try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (e.name.startsWith('.')) continue;
        const full = path.join(d, e.name);
        try {
          if (e.isDirectory()) { walk(full, depth + 1); continue; }
          if (e.name.toLowerCase().endsWith('.icns')) {
            const st = fs.statSync(full);
            if (st.size > 0) candidates.push({ full, size: st.size });
          }
        } catch { /* ignore */ }
      }
    };
    walk(resDir, 1);
  } catch { /* ignore */ }
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.size - a.size);
  const icns = candidates[0].full;
  const tmp = path.join(paths.MACKIT_DIR, `.mackit-icon-${process.pid}-${Date.now()}.png`);
  try {
    paths.ensureDirs();
    const r = await exec.run('sips', ['-s', 'format', 'png', icns, '--resampleHeightWidth', '128', '128', '--out', tmp], { timeoutMs: 15_000 });
    if (r.code !== 0) return null;
    const buf = fs.readFileSync(tmp);
    const uri = `data:image/png;base64,${buf.toString('base64')}`;
    iconCache.set(cacheKey, uri);
    // FIFO 淘汰（Map 保持插入顺序）：只留最近 ICON_CACHE_MAX 个，避免长会话无限增长
    while (iconCache.size > ICON_CACHE_MAX) iconCache.delete(iconCache.keys().next().value);
    return uri;
  } catch { return null; }
  finally { try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ } }
}

// GET /api/unseal/scan
async function scanApplications() {
  const apps = findApps('/Applications', { maxDepth: APP_SCAN_DEPTH, skipHidden: true });
  /** @type {{app:string,flags:number|null}[]} */
  const quarantined = [];
  await mapLimit(apps, 24, async (app) => {
    const q = await probeQuarantine(app);
    if (q.present) quarantined.push({ app, flags: q.flags });
  });
  // ② 对隔离且未获用户批准的应用做 Gatekeeper 评估（并发限流，避免一次性起上百个 spctl）
  const blocked = [];
  let unevaluated = 0;
  if (quarantined.length) sweepOrphanIcons();
  await mapLimit(quarantined, 16, async ({ app, flags }) => {
    // 用户已批准：Gatekeeper 弹窗已被放行，实际能打开，不再误报
    // flags 为 null 表示解析失败，此时回退到 spctl 评估，避免漏判
    if (Number.isFinite(flags) && (flags & QTN_FLAG_USER_APPROVED)) return;
    let r;
    try {
      r = await exec.run('spctl', ['-a', '-t', 'exec', '-vv', app], { timeoutMs: 15_000 });
    } catch (err) {
      unevaluated += 1;
      return;
    }
    if (r.code === 0) return; // 能过 Gatekeeper → 实际能打开，跳过
    const raw = (r.stderr || r.stdout || '').trim();
    // 而 `origin=…` 那种行只出现在 accepted 的输出里（已被上面跳过）。
    const reason = raw ? raw.split('\n').filter(Boolean).pop() || 'Gatekeeper 拦截' : 'Gatekeeper 拦截';
    const icon = await appIconDataUri(app);
    blocked.push({ name: path.basename(app), path: app, reason, icon });
  });
  blocked.sort((a, b) => a.name.localeCompare(b.name));
  return { items: blocked, total: apps.length, quarantined: quarantined.length, blocked: blocked.length, unevaluated };
}

/** 扫描的 in-flight 去重：重复点击 / 多标签同时请求复用同一次扫描（不再叠加 16 路 spctl）。 */
let scanInflight = null;

export default {
  id: 'unseal',
  actions,
  queries: {
    precheck: queryPrecheck,
    /** 对外入口：带上 in-flight 去重（同一时刻只跑一轮扫描）。 */
    scan: () => {
      if (scanInflight) return scanInflight;
      scanInflight = scanApplications().finally(() => { scanInflight = null; });
      return scanInflight;
    },
  },
};
