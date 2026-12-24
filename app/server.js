// MacKit · HTTP 边界

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

import * as paths from './lib/paths.js';
import * as store from './lib/store.js';
import * as proxy from './lib/proxy.js';
import * as runner from './lib/runner.js';
import { AppError, ERR, toErrObj, hasLiveChildren, spawnDetached } from './lib/exec.js';
import { DAV_ERR, urlHasCredentials, validateDavUrl } from './lib/webdav.js';
import { buildLocalBackup, stageLocalImport } from './lib/backup.js';
import { parseReqUrl } from './lib/requrl.js';
// 模块清单（web/ 下，前后端共用）：决定加载哪些模块、侧边栏有哪些入口。
import { BACKEND_MODULES } from './web/modules.js';

/** 版本号（读取 package.json，失败回落）。 */
function readVersion() {
  try {
    const obj = JSON.parse(fs.readFileSync(path.join(paths.APP_DIR, 'package.json'), 'utf8'));
    return typeof obj.version === 'string' ? obj.version : '1.0.0';
  } catch { return '1.0.0'; }
}
const VERSION = readVersion();

function log(...args) { console.log('[MacKit]', ...args); } // 被启动器重定向到 ~/.mackit/server.out

// 功能模块注册表（动态接入）
const MODULE_FILES = Object.freeze(Object.fromEntries(BACKEND_MODULES.map((m) => [m.id, m.backend])));
const registry = new Map();

async function loadModules() {
  for (const [id, file] of Object.entries(MODULE_FILES)) {
    try {
      const mod = await import(new URL(`./lib/${file}`, import.meta.url));
      const def = mod && mod.default;
      if (def && def.actions && typeof def.actions === 'object') { registry.set(id, def); log(`已加载模块：${id}`); }
      else log(`模块 ${id} 缺少 actions，跳过`);
    } catch (err) {
      log(`模块 ${id} 未加载（${err && err.message}）`);
    }
  }
}

/** 调用模块的只读查询。 */
async function queryModule(moduleId, queryName, params) {
  const def = registry.get(moduleId);
  if (!def) throw new AppError(ERR.NOT_FOUND, `模块「${moduleId}」尚未实现`);
  const q = def.queries && def.queries[queryName];
  if (typeof q !== 'function') throw new AppError(ERR.NOT_FOUND, `模块「${moduleId}」未提供查询「${queryName}」`);
  return await q(params || {});
}

// 响应工具
/** HTTP 状态码映射（body 结构不变，仅状态码便于排查）。 */
function statusForCode(code) {
  switch (code) {
    case ERR.CONFIRM_REQUIRED: return 400;
    case ERR.CMD_NOT_ALLOWED: return 400;
    case ERR.PARSE_FAILED: return 422;
    case ERR.NOT_FOUND: return 404;
    case ERR.ENV_MISSING: return 409;
    case ERR.CANCELLED: return 409;
    case ERR.AUTH_CANCELLED: return 409;
    // 步骤主动跳过：不是失败，但若它意外冒到 HTTP 层，语义上属于「请求无法完成」。
    case ERR.SKIP: return 409;
    case ERR.TIMEOUT: return 504;
    case ERR.NET_UNREACHABLE: return 503;
    case ERR.CMD_FAILED: return 502;
    case ERR.FORBIDDEN: return 403;
    // WebDAV 备份错误码（见 lib/webdav.js DAV_ERR）
    case DAV_ERR.CONFIG: return 400;
    case DAV_ERR.AUTH: return 401;
    case DAV_ERR.FORBIDDEN: return 403;
    case DAV_ERR.NOT_FOUND: return 404;
    case DAV_ERR.UNSUPPORTED: return 405;
    case DAV_ERR.CONFLICT: return 409;
    case DAV_ERR.NO_SPACE: return 507;
    case DAV_ERR.TLS: return 502;
    case DAV_ERR.PARSE: return 502;
    case DAV_ERR.NAME: return 422;
    case ERR.IO_ERROR: return 500;
    default: return 500;
  }
}

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(data) });
  res.end(data);
}
function ok(res, data) { sendJson(res, 200, { ok: true, data }); }
function sendError(res, err) { const obj = toErrObj(err); sendJson(res, statusForCode(obj.code), { ok: false, error: obj }); }

// 请求体
const MAX_BODY = 1_000_000;
const MAX_IMPORT_BODY = 32 * 1024 * 1024;

function readRawBody(req, maxBytes = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > maxBytes) {
        done = true;
        reject(new AppError(ERR.PARSE_FAILED, `请求体过大（>${Math.round(maxBytes / 1024 / 1024)}MB）`));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => { if (!done) resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', (err) => { if (!done) { done = true; reject(err); } });
  });
}

async function readBody(req) {
  const raw = await readRawBody(req);
  if (!raw.trim()) return {};
  try {
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' ? obj : {};
  } catch { throw new AppError(ERR.PARSE_FAILED, '请求体不是合法 JSON'); }
}

// 静态文件
const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
});

function serveStatic(res, pathname) {
  let rel = pathname.replace(/^\/web\//, '').replace(/^\//, '');
  if (rel === '') rel = 'index.html';
  const target = path.resolve(paths.WEB_DIR, rel);
  if (target !== paths.WEB_DIR && !target.startsWith(paths.WEB_DIR + path.sep)) { // 目录穿越防护
    sendJson(res, 403, { ok: false, error: { code: ERR.NOT_FOUND, message: '禁止访问' } });
    return;
  }
  fs.readFile(target, (err, data) => {
    if (err) { sendJson(res, 404, { ok: false, error: { code: ERR.NOT_FOUND, message: '资源不存在' } }); return; }
    const ext = path.extname(target).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store', 'Content-Length': data.length });
    res.end(data);
  });
}

// SSE
const sseClients = new Set();
const HEARTBEAT_MS = 15_000;

function sseFrame(evt, id) {
  let s = '';
  if (id !== undefined && id !== null) s += `id: ${id}\n`;
  return s + `data: ${JSON.stringify(evt)}\n\n`;
}

function handleSse(req, res, taskId, url) {
  const snap = runner.getSnapshot(taskId);
  if (!snap) { sendJson(res, 404, { ok: false, error: { code: ERR.NOT_FOUND, message: '任务不存在' } }); return; }

  const headerId = req.headers['last-event-id'];
  const queryId = url.searchParams.get('lastEventId');
  const lastEventId = Number.parseInt(String(headerId || queryId || '0'), 10) || 0;

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': connected\n\n');

  const backlog = (snap.logs || []).filter((l) => l.seq > lastEventId);
  const lastSeq = backlog.length > 0 ? backlog[backlog.length - 1].seq : lastEventId;
  res.write(sseFrame({ type: 'hello', taskId, backlog, task: snap.task }, lastSeq));
  sseClients.add(res);

  const heartbeat = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* ignore */ } }, HEARTBEAT_MS);
  if (heartbeat.unref) heartbeat.unref();

  let closed = false;
  let unsubscribe = () => {};
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    sseClients.delete(res);
    try { unsubscribe(); } catch { /* ignore */ }
  };

  // 任务已终态：发完 hello 直接收尾
  if (runner.isFinished(taskId)) {
    try { res.write(sseFrame({ type: 'done', taskId, task: snap.task }, lastSeq)); } catch { /* ignore */ }
    cleanup();
    try { res.end(); } catch { /* ignore */ }
    return;
  }

  unsubscribe = runner.subscribe(taskId, (evt) => {
    if (closed) return;
    try {
      const id = evt.type === 'log' && evt.line ? evt.line.seq : undefined;
      res.write(sseFrame(evt, id));
      if (evt.type === 'done') { cleanup(); res.end(); }
    } catch {
      cleanup();
      try { res.end(); } catch { /* ignore */ }
    }
  });
  res.on('close', cleanup);
  req.on('close', cleanup);
}

// 路由

// 任务 id 白名单，与 runner.newTaskId() 的产物一一对应：`t_<毫秒时间戳>_<6 位小写 hex>`。
const TASK_ID_RE = /^t_\d+_[0-9a-f]{6}$/;

// decodeURIComponent 的安全包装：畸形转义（如 `%`、`%zz`、`%E0%A4`）会抛 URIError，
function safeDecode(raw, message = '未找到该目标') {
  try { return decodeURIComponent(raw); }
  catch { throw new AppError(ERR.NOT_FOUND, message); }
}

/** 校验并返回任务 id；不合法一律按「不存在」处理，不泄露路径信息。 */
function requireTaskId(raw) {
  const id = safeDecode(raw, '未找到该任务');
  if (!TASK_ID_RE.test(id)) throw new AppError(ERR.NOT_FOUND, '未找到该任务');
  return id;
}

// 解析并提交一个「模块动作」任务（POST /api/tasks 的唯一实现）。
function submitModuleAction(body) {
  const moduleId = String((body && body.module) || '');
  const action = String((body && body.action) || '');
  const def = registry.get(moduleId);
  if (!def) throw new AppError(ERR.NOT_FOUND, `模块「${moduleId}」尚未实现`);
  const actionDef = def.actions && def.actions[action];
  if (!actionDef || typeof actionDef.steps !== 'function') throw new AppError(ERR.NOT_FOUND, `未知动作：${moduleId}.${action}`);
  if (actionDef.destructive === true && body.confirm !== true) {
    throw new AppError(ERR.CONFIRM_REQUIRED, '该操作为危险操作，缺少二次确认（confirm:true）');
  }
  // 透传模块声明的 lane（当前 6 个模块都不声明 → 一律落 default lane；保留该能力供将来并行模块使用）。
  const task = runner.submit({
    module: moduleId, action,
    params: body.params && typeof body.params === 'object' ? body.params : {},
    actionDef,
    lane: typeof def.lane === 'string' && def.lane ? def.lane : undefined,
  });
  return { taskId: task.id, task };
}

// 只读查询路由表：HTTP 路径 → 模块 query（一行一条）。
const QUERY_ROUTES = Object.freeze([
  // Rime
  { path: '/api/rime/skins', module: 'rime', query: 'skins' },
  { path: '/api/rime/appearance', module: 'rime', query: 'appearance' },
  { path: '/api/rime/grammar-upstream', module: 'rime', query: 'grammarUpstream' },
  { path: '/api/rime/grammar', module: 'rime', query: 'grammar' },
  {
    path: '/api/rime/phrases', module: 'rime', query: 'phrases',
    params: (url) => ({ mode: url.searchParams.get('mode') || '' }),
  },
  { path: '/api/webdav/backups', module: 'backup', query: 'webdavList' },
  // 会真的去 GitHub 查一次 release（有可见的联网副作用）→ 必须由界面发起
  { path: '/api/rime/wanxiang', module: 'rime', query: 'wanxiang', guard: '查询万象拼音版本' },
  { path: '/api/rime/rice', module: 'rime', query: 'rice', guard: '查询雾凇拼音版本' },
  { path: '/api/sysinit/state', module: 'sysinit', query: 'state' },
  // MacKit 自更新（force=1 绕过缓存）
  {
    path: '/api/selfupdate/status', module: 'selfupdate', query: 'status',
    params: (url) => ({ force: url.searchParams.get('force') === '1' }),
  },
  // 解隔离
  {
    path: '/api/unseal/precheck', module: 'unseal', query: 'precheck',
    // 每条路径一个 `path=` 参数：路径名本身可能含 `|`，拼接成一个串会让 items 与输入错位。
    params: (url) => ({ paths: url.searchParams.getAll('path') }),
  },
  // 扫描 /Applications：有可见副作用的 GET（一轮几十个子进程、数秒），必须由界面发起 ——
  // 跨站 `<img src>` 这类不带 Origin 的子资源请求不得触发它（否则任意网页可反复打满 syspolicyd）。
  { path: '/api/unseal/scan', module: 'unseal', query: 'scan', guard: '扫描应用' },
  // LibreTV（本地影视聚合站：安装 / 更新走任务流，状态、上游版本与日志走只读查询）
  {
    path: '/api/libretv/status', module: 'libretv', query: 'status',
    params: (url) => ({ force: url.searchParams.get('force') === '1' }),
  },
  {
    // 会真的去 GitHub 查一次 release（有可见的联网副作用）→ 必须由界面发起
    path: '/api/libretv/latest', module: 'libretv', query: 'latest',
    guard: '查询 LibreTV 最新版本',
  },
  {
    path: '/api/libretv/logs', module: 'libretv', query: 'logs',
    params: (url) => ({ lines: Number(url.searchParams.get('lines')) || 120 }),
  },
]);
/** `${method} ${path}` → 路由定义（启动时构建一次，分发时一次 Map 查找）。 */
const QUERY_ROUTES_BY_KEY = new Map(QUERY_ROUTES.map((r) => [`${r.method || 'GET'} ${r.path}`, r]));

async function handleApi(req, res, url) {
  const { pathname } = url;
  const method = req.method || 'GET';

  if (method === 'GET' && pathname === '/api/health') {
    // force=1 绕过下面那个 3s 检测缓存：前端在任务刚跑完时会立刻体检一次（那时最需要真实结果），
    // 命中旧缓存会让「代码已换新」横幅晚上几秒才出现。
    const code = checkBackendCode(url.searchParams.get('force') === '1');
    ok(res, {
      ok: true, port: currentPort, pid: process.pid, version: VERSION,
      startedAt: BOOT_AT,
      // 磁盘上的后端代码与本进程加载的不一致 → 前端挂横幅提示重启（见 checkBackendCode 注释）
      needsRestart: code.changed,
      changedFiles: code.files,
      // 前端资源最近改动时刻：页面据此判断「自己是否已过期」（见 latestWebMtime 注释）
      webChangedAt: code.webChangedAt,
    });
    return;
  }

  // 只读查询：查表分发
  // 表在上面（QUERY_ROUTES）。命中即：可选同源闸 → 可选解析请求体 → 组参数 → 调模块 query。
  const route = QUERY_ROUTES_BY_KEY.get(`${method} ${pathname}`);
  if (route) {
    if (route.guard) requireUiTriggered(req, route.guard);
    const body = route.body ? await readBody(req) : undefined;
    const params = route.params ? route.params(url, body) : {};
    ok(res, await queryModule(route.module, route.query, params));
    return;
  }

  // Rime
  if (method === 'GET' && pathname === '/api/rime/status') {
    const r = (await queryModule('rime', 'status', {})) || {};
    let skinSource = null;
    try { skinSource = (await queryModule('rime', 'skins', {})).source; } catch { skinSource = null; }
    ok(res, {
      status: r.status || null,
      rimeDir: r.dir || null,
      dirExists: !!r.dirExists,
      mainSchemaExists: !!r.mainSchemaExists,
      wanxiangSchema: r.wanxiangSchema || null,
      wanxiangVersion: r.wanxiangVersion || null,
      riceSchema: r.riceSchema || null,
      riceVersion: r.riceVersion || null,
      squirrelDeployable: !!r.squirrelDeployable,
      squirrelBin: r.squirrelPath || null,
      squirrelVersion: r.squirrelVersion || null,
      squirrelLua: (r.squirrelLua === null || r.squirrelLua === undefined) ? null : !!r.squirrelLua,
      currentSkin: r.currentSkin || null,
      currentLayout: r.currentLayout || null,
      currentOrientation: r.currentOrientation || null,
      skinSource,
    });
    return;
  }
  // 备份中心 · 本地导出 / 导入暂存
  if (method === 'GET' && pathname === '/api/backup/export') {
    requireUiTriggered(req, '导出本地备份');
    const { name, text } = buildLocalBackup();
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="${name}"`,
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(text),
    });
    res.end(text);
    return;
  }
  if (method === 'POST' && pathname === '/api/backup/upload') {
    const raw = await readRawBody(req, MAX_IMPORT_BODY);
    ok(res, stageLocalImport(raw));
    return;
  }

  // WebDAV 备份（配置 / 列表走同步接口；上传 / 恢复 / 删除走任务流 POST /api/tasks）
  if (method === 'GET' && pathname === '/api/webdav/config') {
    const c = store.publicWebdav();
    ok(res, { ...c, configured: !!c.url });
    return;
  }
  if (method === 'PUT' && pathname === '/api/webdav/config') {
    const body = await readBody(req);
    // URL 里内嵌的 userinfo 不参与认证，却会被写进日志 / 回显前端 → 直接拒绝
    if (urlHasCredentials(body.url)) {
      throw new AppError(ERR.PARSE_FAILED, 'WebDAV 地址里不要写账号密码',
        '请把用户名 / 密码填到下面的对应输入框（URL 里的 userinfo 不参与认证）');
    }
    //   坏地址一旦落盘，要等到用户点「上传备份」时才报错，而且症状（打错资源）很难联想回 URL。
    if (body.url) validateDavUrl(body.url);
    // password 缺省（未传）→ 保持原密码；显式传 '' → 清空（见 store.writeWebdav）
    store.writeWebdav({
      url: body.url,
      username: body.username,
      password: body.password,
      allowInsecureTLS: body.allowInsecureTLS,
    });
    const c = store.publicWebdav();
    ok(res, { ...c, configured: !!c.url });
    return;
  }

  if (method === 'GET' && pathname === '/api/history') { ok(res, store.listHistory()); return; }
  const histMatch = /^\/api\/history\/([^/]+)$/.exec(pathname);
  if (method === 'GET' && histMatch) {
    const id = requireTaskId(histMatch[1]);
    const task = runner.getTask(id);
    if (!task) throw new AppError(ERR.NOT_FOUND, '未找到该任务');
    ok(res, { task, log: store.readLog(id) });
    return;
  }

  // 任务
  if (method === 'POST' && pathname === '/api/tasks') {
    const body = await readBody(req);
    ok(res, submitModuleAction(body));
    return;
  }
  if (method === 'GET' && pathname === '/api/tasks') { ok(res, runner.listTasks()); return; }

  const logMatch = /^\/api\/tasks\/([^/]+)\/log$/.exec(pathname);
  if (method === 'GET' && logMatch) { handleSse(req, res, requireTaskId(logMatch[1]), url); return; }

  const cancelMatch = /^\/api\/tasks\/([^/]+)\/cancel$/.exec(pathname);
  if (method === 'POST' && cancelMatch) {
    const id = requireTaskId(cancelMatch[1]);
    if (!runner.cancel(id)) throw new AppError(ERR.NOT_FOUND, '任务不存在或已结束');
    ok(res, { taskId: id, status: 'cancelled' });
    return;
  }

  const taskMatch = /^\/api\/tasks\/([^/]+)$/.exec(pathname);
  if (method === 'GET' && taskMatch) {
    const id = requireTaskId(taskMatch[1]);
    const task = runner.getTask(id);
    if (!task) throw new AppError(ERR.NOT_FOUND, '任务不存在');
    ok(res, task);
    return;
  }

  if (method === 'POST' && pathname === '/api/shutdown') {
    // 走「必须由界面发起」那道闸：这两个动作会「终止正在跑的任务」，不能由任意网页通过
    // 跨站子请求触发（POST 的 Origin 规则已挡住表单，这里再加 Sec-Fetch-Site 一层）。
    requireUiTriggered(req, '关闭服务');
    ok(res, { ok: true });
    log('收到关闭请求，正在优雅退出…');
    setTimeout(() => { gracefulShutdown('api'); }, 100);
    return;
  }

  // 受控重启：拉起一个新的 detached 服务进程后本进程退出（供「更新 MacKit 后立即重启」使用）。
  // 语义上等于「关闭服务 + 重新双击 MacKit.command」，但不需要用户去 Dock / Finder 里操作。
  if (method === 'POST' && pathname === '/api/restart') {
    requireUiTriggered(req, '重启服务');
    if (restarting) throw new AppError(ERR.CMD_FAILED, '重启已在进行中，请稍候');
    restarting = true;
    ok(res, { ok: true, willRestart: true });
    log('收到重启请求：将拉起新服务进程后退出当前进程…');
    setTimeout(() => { restartService('界面请求'); }, 100);
    return;
  }

  throw new AppError(ERR.NOT_FOUND, `未知接口：${method} ${pathname}`);
}

// 本机来源校验（防 CSRF / DNS rebinding）。
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

function checkApiOrigin(req) {
  const host = String(req.headers.host || '');
  const hostname = host.replace(/:\d+$/, '').toLowerCase();
  if (!hostname || !LOOPBACK_HOSTS.has(hostname)) {
    throw new AppError(ERR.FORBIDDEN, '仅允许从本机访问');
  }
  const origin = req.headers.origin;
  if (origin === undefined) return;
  if (origin === 'null') throw new AppError(ERR.FORBIDDEN, '来源不被允许');
  let o;
  try { o = new URL(origin); } catch { throw new AppError(ERR.FORBIDDEN, '来源不被允许'); }
  if (o.host.toLowerCase() !== host.toLowerCase()) throw new AppError(ERR.FORBIDDEN, '来源不被允许');
}

// 要求该请求**确由 MacKit 界面发起**（用于带可见副作用的 GET 路由）。
function requireUiTriggered(req, what) {
  const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (site === 'same-origin' || site === 'none') return;
  if (site) throw new AppError(ERR.FORBIDDEN, `仅允许从 MacKit 界面发起该操作（${what}）`);
  const origin = req.headers.origin;
  if (origin === undefined) return;
  checkApiOrigin(req);
}

async function handler(req, res) {
  try {
    // 解析必须放在 try 内：`new URL('//', base)` 会抛 Invalid URL（`//` 被当作
    const url = parseReqUrl(req.url, `http://${paths.LOOPBACK}`);
    if (url.pathname.startsWith('/api/')) {
      checkApiOrigin(req);
      // 计数给自动重启用（见 inflightApi / lastApiAt 的注释）。SSE 只登记连接就返回，
      // 不算「处理中」—— 它跟着任务走，任务在跑时 runner.isBusy() 已经拦住了重启。
      inflightApi += 1;
      lastApiAt = Date.now();
      try { await handleApi(req, res, url); } finally { inflightApi -= 1; }
    } else serveStatic(res, url.pathname);
  } catch (err) {
    if (!res.headersSent) sendError(res, err);
    else { try { res.end(); } catch { /* ignore */ } }
  }
}

// 运行态与生命周期
let currentPort = 0;
let server = null;
/** 本进程启动时刻（自更新后用于让用户一眼看出「服务是什么时候起来的」）。 */
const BOOT_AT = Date.now();
/** 重启流程互斥标记（见 restartService）。 */
let restarting = false;
// 正在处理中的 `/api/` 请求数，以及最近一个请求的到达时刻。
let inflightApi = 0;
let lastApiAt = 0;

function writeRuntime(port) {
  try {
    paths.ensureDirs();
    fs.writeFileSync(paths.RUNTIME_JSON, JSON.stringify({ port, pid: process.pid, startedAt: Date.now() }, null, 2), 'utf8');
  } catch (err) { log('写入 runtime.json 失败：', err && err.message); }
}
// 删除运行态文件。
function removeRuntime() {
  try {
    const cur = JSON.parse(fs.readFileSync(paths.RUNTIME_JSON, 'utf8'));
    if (cur && typeof cur.pid === 'number' && cur.pid !== process.pid) return;
  } catch { /* 读不到 / 损坏：当作自己那份处理 */ }
  try { fs.rmSync(paths.RUNTIME_JSON, { force: true }); } catch { /* ignore */ }
}

// 「磁盘代码已换新」检测
function scanBackendCode(dir, out = []) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      // 只跟 lib/（后端全部在这）与 web/（仅为了 modules.js；其余前端文件会被下面的过滤器排除）
      const top = path.relative(paths.APP_DIR, full).split(path.sep)[0];
      if (top === 'lib' || top === 'web') scanBackendCode(full, out);
      continue;   // test/ 等目录整体跳过
    }
    if (!e.name.endsWith('.js')) continue;
    if (!isBackendCodeFile(full)) continue;
    try { const st = fs.statSync(full); out.push([full, st.mtimeMs, st.size]); } catch { /* ignore */ }
  }
  return out;
}
// 某个文件是否属于「后端代码」（改了必须重启）。
function isBackendCodeFile(full) {
  const rel = path.relative(paths.APP_DIR, full);
  if (rel === 'server.js') return true;
  if (rel === path.join('web', 'modules.js')) return true;
  return rel.startsWith(`lib${path.sep}`);
}
// `web/` 下前端资源的**最近改动时刻**（毫秒）。
function latestWebMtime(dir, acc = 0) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { acc = latestWebMtime(full, acc); continue; }
    try { const st = fs.statSync(full); if (st.mtimeMs > acc) acc = st.mtimeMs; } catch { /* ignore */ }
  }
  return acc;
}

/** @type {Map<string, string>|null} 启动基线：路径 → `${mtimeMs}:${size}` */
let codeBaseline = null;
function captureCodeBaseline() {
  codeBaseline = new Map(scanBackendCode(paths.APP_DIR).map(([f, m, sz]) => [f, `${m}:${sz}`]));
}
// 与基线比对。结果缓存 3s（/api/health 被多个标签页按 15s 轮询，没必要每次都 stat 一遍）。
let codeCheckCache = { at: 0, value: { changed: false, files: [], webChangedAt: 0 } };
function checkBackendCode(force = false) {
  if (!force && Date.now() - codeCheckCache.at < 3000) return codeCheckCache.value;
  const changed = [];
  const now = new Map(scanBackendCode(paths.APP_DIR).map(([f, m, sz]) => [f, `${m}:${sz}`]));
  if (codeBaseline) {
    for (const [f, sig] of now) if (codeBaseline.get(f) !== sig) changed.push(path.relative(paths.APP_DIR, f));
    // 新增 / 删除的后端文件也算变化（例如新模块文件）
    for (const f of codeBaseline.keys()) if (!now.has(f)) changed.push(path.relative(paths.APP_DIR, f));
  }
  codeCheckCache = {
    at: Date.now(),
    // mtimeMs 是浮点（含亚毫秒），取整后回给前端 —— 前端拿它和 Date.now() 比较，整数更直观
    value: { changed: changed.length > 0, files: changed.slice(0, 8), webChangedAt: Math.floor(latestWebMtime(paths.WEB_DIR)) },
  };
  return codeCheckCache.value;
}

// 代码换新后自动重启
const AUTO_RESTART_CHECK_MS = 10_000;
const AUTO_RESTART_MIN_UPTIME_MS = 20_000;
const AUTO_RESTART_COOLDOWN_MS = 60_000;
/** 「最近有请求进来」的安静窗口：刚进来的请求要给它跑完，别在重启瞬间拦腰截断。 */
const API_QUIET_MS = 2_000;
let lastAutoRestartAt = 0;
// 上一次自动重启所针对的**代码指纹**（见 {@link codeSignature}）。
let autoRestartFailedSig = null;

/** 当前后端代码的指纹（路径 + mtime + size），用于识别「还是那份起不来的代码」。 */
function codeSignature() {
  return scanBackendCode(paths.APP_DIR).map(([f, m, sz]) => `${f}:${m}:${sz}`).join('|');
}

function scheduleAutoRestart() {
  const timer = setInterval(() => {
    try {
      if (restarting || shuttingDown) return;
      if (Date.now() - BOOT_AT < AUTO_RESTART_MIN_UPTIME_MS) return;
      if (Date.now() - lastAutoRestartAt < AUTO_RESTART_COOLDOWN_MS) return;
      if (runner.isBusy() || hasLiveChildren()) return;   // 有活儿在跑：让用户的任务先跑完
      // 只读查询不经过 runner，所以还要看「有没有 API 请求正在处理 / 刚刚进来」
      if (inflightApi > 0) return;
      if (Date.now() - lastApiAt < API_QUIET_MS) return;
      const code = checkBackendCode();
      if (!code.changed) return;
      // 同一份代码已经自动拉起过一次 → 别再反复拉进程（等你改代码后自动恢复）
      const sig = codeSignature();
      if (autoRestartFailedSig !== null && autoRestartFailedSig === sig) return;
      lastAutoRestartAt = Date.now();
      autoRestartFailedSig = sig;
      const files = code.files.length ? code.files.join('、') : '新增 / 删除的文件';
      log(`检测到后端代码已更新（${files}），当前无任务在跑 → 自动重启服务`);
      restartService('自动');   // 内部会置 restarting，校验新进程就绪后才退出本进程
    } catch (err) {
      log('自动重启检查失败（忽略，继续用当前代码跑）：', err && err.message);
    }
  }, AUTO_RESTART_CHECK_MS);
  if (timer.unref) timer.unref();   // 不拖住进程退出
  return timer;
}

function waitForIdle(timeoutMs) {
  return new Promise((resolve) => {
    const start = Date.now();
    const tick = () => { if (!runner.isBusy() || Date.now() - start > timeoutMs) resolve(); else setTimeout(tick, 150); };
    tick();
  });
}

/** 优雅关闭时等待「当前任务自然结束」的上限（ms）。 */
const GRACEFUL_WAIT_MS = 6_000;

let shuttingDown = false;
// 优雅关闭：取消运行中任务 → 关 SSE → 关服务 → 退出 → 删 runtime.json。
async function gracefulShutdown(reason, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`开始优雅关闭（${reason}）…`);
  await quiesce();
  finishExit(exitCode);
}

// 「静默」阶段：取消所有在执行的工作、回收子进程、关掉全部 SSE 连接。
async function quiesce() {
  try {
    // 多 lane 并行：逐个取消所有 lane 上的当前任务（而非仅 default lane 的那一个）。
    const ids = runner.activeTaskIds();
    if (ids.length) {
      for (const id of ids) { try { runner.cancel(id); } catch { /* ignore */ } }
    }

    // 模块可选声明的优雅退出钩子（经 registry 动态取，用 ?. 调用）：
    for (const [id, def] of registry) {
      if (!def || typeof def.shutdown !== 'function') continue;
      try { def.shutdown(); } catch (err) { log(`模块 ${id} 优雅退出钩子失败（继续退出）：`, err && err.message); }
    }

    if (ids.length) await waitForIdle(GRACEFUL_WAIT_MS);

    // 等满上限仍未空闲，**或**仍有任何存活子进程（含 runner 看不见的搜索会话）→ 整组 SIGKILL 补一刀。
    if (runner.isBusy() || hasLiveChildren()) {
      const n = runner.forceKill();
      log(`仍有子进程未结束，已强杀 ${n} 个`);
    }
  } catch (err) { log('关闭前回收任务失败（继续退出）：', err && err.message); }
  for (const res of sseClients) { try { res.end(); } catch { /* ignore */ } }
  sseClients.clear();
}

/** 退出阶段：关监听、删运行态、按退出码结束进程（gracefulShutdown 与重启共用）。 */
function finishExit(exitCode) {
  let exited = false;
  let fallback = null;
  const done = () => {
    if (exited) return; // server.close 回调与兜底定时器都可能触发，只允许退出一次
    exited = true;
    if (fallback) clearTimeout(fallback);
    removeRuntime();
    restarting = false;
    process.exit(exitCode);
  };
  if (server) {
    server.close(() => done());
    // 兜底定时器刻意**不 unref**：unref 过的定时器在事件循环空转时不会触发，
    fallback = setTimeout(done, 1500);
  } else done();
}

// 受控重启：静默当前进程 → 删掉自己的运行态 → 拉起一个 detached 的新服务 → 退出。
async function restartService(reason = '手动') {
  restarting = true;
  log(`开始重启服务（${reason}）…`);
  try { await quiesce(); } catch (err) { log('重启前静默失败（继续）：', err && err.message); }
  // 等监听套接字真正关闭（最多 3s；quiesce 已结束 SSE，正常情况几十毫秒内返回）
  await new Promise((resolve) => {
    if (!server) { resolve(); return; }
    let settled = false;
    const t = setTimeout(() => { if (!settled) { settled = true; resolve(); } }, 3000);
    try {
      server.close(() => { if (!settled) { settled = true; clearTimeout(t); resolve(); } });
    } catch { if (!settled) { settled = true; clearTimeout(t); resolve(); } }
  });
  removeRuntime(); // 先删自己那份（新进程会写它自己的），避免旧 pid 残留把启动器引到已死进程

  const serverJs = path.join(paths.APP_DIR, 'server.js');
  // 续写启动器用的同一个日志文件（MacKit.command 里是 $MACKIT_DIR/server.out）
  const outFile = path.join(paths.MACKIT_DIR, 'server.out');
  let pid = 0;
  try {
    pid = spawnDetached('node', [serverJs], {
      cwd: paths.APP_DIR,
      outFile,
      // 让新进程知道自己是「接替旧进程」起的：端口被短暂占住时它会在同一端口上重试，
      // 而不是顺延到 18081（顺延会让用户手里的地址失效）。
      env: { MACKIT_RESTARTED: '1' },
    });
  } catch (err) {
    log('拉起新服务进程失败：', err && err.message);
  }
  if (!pid) {
    log('重启失败：未能启动新的服务进程。请手动双击 app/MacKit.command 重新打开 MacKit');
    process.exit(1);
  }
  log(`已启动新服务进程（pid ${pid}），当前进程退出以完成重启`);
  process.exit(0);
}

// 启动
async function main() {
  paths.ensureDirs();
  removeRuntime(); // 清理上一次可能残留的运行态
  captureCodeBaseline(); // 必须在 loadModules 之前：基线 = 即将被加载的那份磁盘代码
  await loadModules();
  server = http.createServer(handler);

  let port = paths.DEFAULT_PORT;
  const maxPort = paths.DEFAULT_PORT + 50;

  // 重启场景（MACKIT_RESTARTED=1）：旧进程刚释放端口，新进程可能抢跑几毫秒。
  // 此时**不能**顺延到 18081 —— 用户手里的地址/书签会全部失效，所以先在原端口重试几轮。
  let restartRetries = process.env.MACKIT_RESTARTED === '1' ? 20 : 0;
  server.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE' && restartRetries > 0) {
      restartRetries -= 1;
      log(`端口 ${port} 尚未释放（重启接管中），200ms 后重试（剩余 ${restartRetries} 次）`);
      setTimeout(() => server.listen(port, paths.LOOPBACK), 200);
      return;
    }
    if (err && err.code === 'EADDRINUSE' && port < maxPort) {
      port += 1;
      log(`端口被占用，顺延到 ${port}`);
      setTimeout(() => server.listen(port, paths.LOOPBACK), 50);
      return;
    }
    log('服务错误：', err && err.message);
    process.exit(1);
  });

  server.on('listening', () => {
    const addr = server.address();
    currentPort = typeof addr === 'object' && addr ? addr.port : port;
    writeRuntime(currentPort);
    log(`已在 http://${paths.LOOPBACK}:${currentPort} 启动（pid ${process.pid}）`
      + (currentPort !== paths.DEFAULT_PORT ? `  ⚠ ${paths.DEFAULT_PORT} 被占用，已顺延` : ''));
    // 出网通道只影响 curl / git 子进程（WebDAV 走 node:https，不读环境变量）
    log(`出网通道：${proxy.describe()}`);
  });

  server.listen(port, paths.LOOPBACK);

  //   详见 scheduleAutoRestart 的注释。有任务在跑时会一直等到空闲。
  scheduleAutoRestart();
}

process.on('SIGINT', () => { gracefulShutdown('SIGINT'); });
process.on('SIGTERM', () => { gracefulShutdown('SIGTERM'); });
process.on('exit', () => { removeRuntime(); });
// 未捕获异常后进程状态已不可信（可能已丢状态、句柄泄漏、半截写盘）。
process.on('uncaughtException', (err) => {
  log('未捕获异常，服务即将退出：', err && err.stack ? err.stack : err);
  gracefulShutdown('uncaughtException', 1);
});
// 未处理的 Promise 拒绝仍只记日志：它不影响同步主流程，一个被遗忘的 promise
// 不该让正在跑的任务（可能已执行到第 8 步）半途而废。此处保留原语义，但显式写明。
process.on('unhandledRejection', (err) => { log('未处理的 Promise 拒绝：', err && err.stack ? err.stack : err); });

main().catch((err) => { log('启动失败：', err && err.stack ? err.stack : err); process.exit(1); });
