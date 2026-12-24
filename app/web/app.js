// MacKit · 前端外壳（无框架）

import { fmtRel } from './reltime.js';
// 模块清单（前后端共用一份；后端也 import 它决定加载哪些模块）
import { MODULES, NAV_MODULES } from './modules.js';

// 常量
const DEFAULT_PORT = 18080;
const HEALTH_POLL_MS = 15_000;
const TOAST_MS = 4200;

/** 内联 SVG 图标（零外链）。 */
const ICON = {
  backups: '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v6c0 1.7 3.6 3 8 3s8-1.3 8-3V5"/><path d="M4 11v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6"/></svg>',
  gear: '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-2.9 1.2v.2a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-2.9-1.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1A1.7 1.7 0 0 0 3 15H2.8a2 2 0 1 1 0-4H3a1.7 1.7 0 0 0 1.2-2.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1A1.7 1.7 0 0 0 10 4.1V4a2 2 0 1 1 4 0v.2a1.7 1.7 0 0 0 2.9 1.2l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1A1.7 1.7 0 0 0 20.9 11h.1a2 2 0 1 1 0 4h-.2a1.7 1.7 0 0 0-1.4.9z"/></svg>',
  ime: '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 9h1M11 9h1M15 9h2"/><path d="M7 13h10"/></svg>',
  lock: '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg>',
  tv: '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="7" width="19" height="13" rx="2.5"/><path d="m8 3 4 4 4-4"/><path d="M8 11.5h3"/></svg>',
  film: '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="4.5" width="19" height="15" rx="2"/><path d="M7 4.5v15M17 4.5v15"/><path d="M2.5 9.5h4.5M2.5 14.5h4.5M17 9.5h4.5M17 14.5h4.5"/></svg>',
};

// 侧边栏导航 / 视图注册表 —— **都由模块清单派生**（`web/modules.js`，前后端共用）。
/** 前端侧的路由 id（清单里没有额外指定 viewId 的模块）。 */
const viewIdOf = (m) => m.viewId || m.id;
const NAV = NAV_MODULES.map((m) => ({ id: viewIdOf(m), title: m.title, icon: m.icon ? (ICON[m.icon] || null) : null }));

/** 把写死的 SVG 标记解析为 SVG DOM 节点（不使用 innerHTML；解析失败返回 null）。 */
const SVG_PARSER = new DOMParser();
function iconNode(markup) {
  if (!markup) return null;
  try {
    const doc = SVG_PARSER.parseFromString(String(markup), 'image/svg+xml');
    if (!doc || doc.getElementsByTagName('parsererror').length > 0) return null;
    const root = doc.documentElement;
    if (!root || root.nodeName.toLowerCase() !== 'svg' || root.namespaceURI !== 'http://www.w3.org/2000/svg') return null;
    return document.importNode(root, true);
  } catch { return null; }
}

/** 动态导入的路径来自清单（`./views/xxx.js`，相对于本文件解析）；没有独立页面的模块不在此表。 */
const VIEW_MODULES = Object.fromEntries(
  MODULES.filter((m) => m.view).map((m) => [viewIdOf(m), () => import(m.view)]),
);

// DOM 引用
const $ = (id) => document.getElementById(id);
const dom = {
  nav: $('nav'), main: $('main'),
  serviceStatus: $('serviceStatus'), serviceText: $('serviceText'),
  appVersion: $('appVersion'),
  updChip: $('updChip'),
  btnShutdown: $('btnShutdown'),
  historyList: $('historyList'), btnHistoryRefresh: $('btnHistoryRefresh'),
  logDrawer: $('logDrawer'), btnLogToggle: $('btnLogToggle'), logTaskLabel: $('logTaskLabel'),
  chkAutoScroll: $('chkAutoScroll'), btnLogClear: $('btnLogClear'), btnLogCopy: $('btnLogCopy'),
  btnLogOpen: $('btnLogOpen'), logBody: $('logBody'), logList: $('logList'),
  shutdownVeil: $('shutdownVeil'), veilTitle: $('shutdownVeilTitle'), veilText: $('shutdownVeilText'),
  toastHost: $('toastHost'), modalHost: $('modalHost'),
};

// 全局状态（仅缓存，非事实源）
const state = {
  task: null,
  running: false, currentTaskId: null, history: [],
  view: null, viewInstance: null,
};

// 事件总线
const bus = new Map();
function on(event, handler) {
  if (!bus.has(event)) bus.set(event, new Set());
  bus.get(event).add(handler);
  return () => { const s = bus.get(event); if (s) s.delete(handler); };
}
function emit(event, ...args) {
  const s = bus.get(event);
  if (s) for (const fn of Array.from(s)) { try { fn(...args); } catch (e) { console.error(e); } }
}

// 元素工具
function el(tag, props = {}, children = []) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined) continue;
    if (k === 'class') n.className = v;
    else if (k === 'text') n.textContent = String(v);
    else if (k === 'on') for (const [ev, fn] of Object.entries(v)) n.addEventListener(ev, fn);
    else if (k === 'dataset') Object.assign(n.dataset, v);
    else if (k in n && k !== 'list') n[k] = v;
    else n.setAttribute(k, String(v));
  }
  const kids = Array.isArray(children) ? children : [children];
  for (const c of kids) {
    if (c === null || c === undefined || c === false) continue;
    n.append(c && c.nodeType ? c : document.createTextNode(String(c)));
  }
  return n;
}
const fmtTime = (ms) => { try { return new Date(ms).toLocaleTimeString('zh-CN', { hour12: false }); } catch { return ''; } };
const fmtDateTime = (ms) => { try { return new Date(ms).toLocaleString('zh-CN', { hour12: false }); } catch { return ''; } };
/** 字节数 → 人类可读（B / KB / MB / GB）；null / 非有限 / 负数 → '—'。 */
function fmtSize(bytes) {
  if (bytes === null || bytes === undefined) return '—';
  const b = Number(bytes);
  if (!Number.isFinite(b) || b < 0) return '—';
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

// API 客户端
const netError = (err) => ({ code: 'NET_UNREACHABLE', message: '无法连接后端服务', detail: String(err && err.message) });

async function requestJson(path, init) {
  let res;
  try { res = await fetch(path, init); }
  catch (err) { throw netError(err); }
  let json = null;
  try { json = await res.json(); } catch { throw { code: 'PARSE_FAILED', message: '响应不是合法 JSON' }; }
  if (!json || json.ok !== true) throw (json && json.error) || { code: 'CMD_FAILED', message: `请求失败（HTTP ${res.status}）` };
  return json.data;
}

async function api(method, path, body) {
  const init = { method, headers: {} };
  if (body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
  return requestJson(path, init);
}

/** 发送原始文本请求体（用于本地备份导入，避免 JSON 再包一层字符串）。 */
function apiRaw(method, path, text) {
  return requestJson(path, { method, headers: { 'Content-Type': 'application/json' }, body: text });
}

/** 从后端下载文件（带 Content-Disposition 文件名）并触发浏览器保存。 */
async function downloadFile(path, fallbackName = 'download.json') {
  let res;
  try { res = await fetch(path); }
  catch (err) { throw netError(err); }
  if (!res.ok) {
    let json = null;
    try { json = await res.json(); } catch { /* ignore */ }
    throw (json && json.error) || { code: 'CMD_FAILED', message: `下载失败（HTTP ${res.status}）` };
  }
  const blob = await res.blob();
  const cd = res.headers.get('Content-Disposition') || '';
  const m = /filename="?([^";]+)"?/i.exec(cd);
  const name = (m && m[1]) || fallbackName;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// 共享组件
function toast(level, text) {
  const lvl = ['ok', 'warn', 'err'].includes(level) ? level : 'info';
  const node = el('div', { class: `toast toast--${lvl}`, text });
  dom.toastHost.append(node);
  setTimeout(() => { node.style.opacity = '0'; setTimeout(() => node.remove(), 200); }, TOAST_MS);
}

/** 共享剪贴板：空文本给出可见反馈（否则按钮「点了没反应」）；成功 toast('ok', okMsg)。 */
async function copyText(text, okMsg = '已复制') {
  //   而「复制路径」在无任务 / 无失败项时拿到的就是空串，静默 return 会被当成按钮坏了。
  if (!text) { toast('warn', '没有可复制的内容'); return; }
  try { await navigator.clipboard.writeText(text); toast('ok', okMsg); }
  catch { toast('warn', '复制失败，请手动选择'); }
}

/** 端口字符串校验：纯数字且 1–65535。 */
const portOk = (v) => /^[0-9]+$/.test(v) && Number(v) >= 1 && Number(v) <= 65535;

// 当前打开的弹窗关闭器。同屏只允许一个弹窗：
let activeModalClose = null;

/** 通用弹窗；actions 为 [{label, kind?, onClick?(close)}]。 */
function modal({ title, body, actions = [], danger = false, width }) {
  return new Promise((resolve) => {
    if (activeModalClose) { try { activeModalClose(null); } catch { /* ignore */ } }
    const card = el('div', { class: 'modal' });
    if (width) card.style.width = width;
    card.append(el('div', { class: `modal__head${danger ? ' dot-err' : ''}` }, [danger ? '⚠ ' : '', title]));
    const bodyNode = el('div', { class: 'modal__body' });
    if (body && body.nodeType) bodyNode.append(body); else bodyNode.append(el('div', { text: body || '' }));
    card.append(bodyNode);
    let closed = false;
    const close = (val) => {
      if (closed) return;              // 幂等：叠加打开时可能被新旧两条路径同时调用
      closed = true;
      dom.modalHost.hidden = true; dom.modalHost.replaceChildren();
      document.removeEventListener('keydown', onKey);
      if (activeModalClose === close) activeModalClose = null;
      resolve(val);
    };
    activeModalClose = close;
    const foot = el('div', { class: 'modal__foot' });
    const acts = actions.length ? actions : [{ label: '关闭', kind: 'ghost' }];
    for (const a of acts) {
      foot.append(button({
        label: a.label,
        kind: a.kind,
        onClick: () => { if (a.onClick) { a.onClick(close); } else close(); },
      }));
    }
    card.append(foot);
    dom.modalHost.hidden = false; dom.modalHost.replaceChildren(); dom.modalHost.append(card);
    const onKey = (e) => { if (e.key === 'Escape') close(null); };
    document.addEventListener('keydown', onKey);
    dom.modalHost.onclick = (e) => { if (e.target === dom.modalHost) close(null); };
  });
}

/** 二次确认弹窗基座（供危险操作使用）→ Promise<boolean>。 */
function confirmDialog({ title, body, confirmLabel = '确认', danger = true }) {
  return modal({
    title, body, danger,
    actions: [
      { label: '取消', kind: 'ghost', onClick: (c) => { c(false); } },
      { label: confirmLabel, kind: danger ? 'danger' : 'primary', onClick: (c) => { c(true); } },
    ],
  }).then((v) => v === true);
}

/** 逐行 diff 渲染（lines = [{type:'same'|'add'|'del', text}]）。 */
function diffView(lines) {
  const wrap = el('div', { class: 'diff' });
  const prefix = { add: '+', del: '-', same: ' ' };
  (lines || []).forEach((l, i) => {
    const t = ['add', 'del', 'same'].includes(l.type) ? l.type : 'same';
    wrap.append(el('div', { class: 'diff__line' }, [
      el('span', { class: 'diff__no', text: String(i + 1) }),
      el('span', { class: `diff__${t}`, text: `${prefix[t]} ${l.text}` }),
    ]));
  });
  return wrap;
}

const statusLight = (st) => el('span', { class: `light light--${['ok', 'warn', 'error'].includes(st) ? st : 'warn'}`, title: ({ ok: '正常', warn: '需注意', error: '异常' })[st] || '' });
const badge = (text, kind) => el('span', { class: `badge${kind ? ' badge--' + kind : ''}`, text });

function emptyState({ icon = '·', title, text, actions = [] }) {
  const box = el('div', { class: 'empty' }, [
    el('div', { class: 'empty__icon', text: icon }),
    el('div', { class: 'empty__title', text: title }),
    text ? el('div', { class: 'muted', text }) : null,
  ]);
  if (actions.length) {
    const row = el('div', { class: 'row' });
    for (const a of actions) row.append(button({ label: a.label, kind: a.kind, onClick: a.onClick }));
    box.append(row);
  }
  return box;
}

// —— 按钮 ——
//   按钮的状态（文案 / 禁用 / 悬停说明 / 要不要主色）以前散落在各视图的 paint 里，
//   于是出现过「上游有新版了按钮还是灰的」「运行中启动键仍挂主色」这类不一致。
//   统一走这两个入口：创建用 button()，刷新用 setButton()，只传要改的字段。
const BTN_KIND = { primary: 'btn--primary', danger: 'btn--danger', ghost: 'btn--ghost' };

/** 拼按钮类名：kind 取 primary / danger / ghost / ''（普通），sm 为小号。 */
function btnClass(kind, sm) {
  return ['btn', sm ? 'btn--sm' : '', BTN_KIND[kind] || ''].filter(Boolean).join(' ');
}

/** @param {{label?:string, title?:string, kind?:string, sm?:boolean, style?:string, disabled?:boolean, onClick?:Function}} spec */
function button(spec = {}) {
  return el('button', {
    class: btnClass(spec.kind, spec.sm),
    type: 'button',
    text: spec.label || '',
    title: spec.title || '',
    style: spec.style,
    disabled: spec.disabled || undefined,
    on: spec.onClick ? { click: spec.onClick } : undefined,
  });
}

/** 刷新按钮状态：只传需要改的字段，未传的保持原样（文案/禁用/说明/配色四处原来各写一遍）。 */
function setButton(node, spec = {}) {
  if (!node) return node;
  if (spec.label !== undefined) node.textContent = String(spec.label);
  if (spec.title !== undefined) node.title = spec.title == null ? '' : String(spec.title);
  if (spec.disabled !== undefined) node.disabled = !!spec.disabled;
  if (spec.kind !== undefined || spec.sm !== undefined) {
    const small = spec.sm === undefined ? node.classList.contains('btn--sm') : spec.sm;
    node.className = btnClass(spec.kind, small);
  }
  return node;
}

/** 值 → 可直接放进节点的内容：节点原样返回，null/undefined 显示破折号，其余转字符串。 */
const asText = (v) => (v === null || v === undefined ? '—' : v.nodeType ? v : String(v));

// 紧凑信息块：小标签在上、值在下（**不要**再用 .kv 铺状态行，理由见 style.css 的 .stat-grid 注释）。
const stat = (label, value) => el('div', {}, [
  el('div', { class: 'stat__k', text: label }),
  el('div', { class: 'stat__v' }, [asText(value)]),
]);
// 信息块网格：一行 3~6 个，列宽自适应（窄卡片自然落到 2 列）。
// 次要信息（路径 / 日志 / 命令）：12px 灰字单行一条，标签定宽。

// 网络

function card(title, content, { light = null, extra = null } = {}) {
  const head = el('div', { class: 'card__head' }, [el('div', { class: 'card__title' }, [light ? statusLight(light) : null, title])]);
  if (extra) head.append(extra);
  return el('div', { class: 'card' }, [head, content]);
}

// 通用表格（搜索 + 多选 + 全选 + 空态）。
// 日志抽屉
const logSeen = new Set();
let logOrder = [];
// 前端自己的 DOM/数组上限（与后端 runner 的 RING_MAX 同为 2000，但两者是独立的上限：
// 后端管内存缓冲，这里管浏览器侧 —— 实时日志逐条推送，不设上限会把数组与 DOM 节点堆爆）。
const LOG_MAX = 2000;
function showLogEmpty() {
  dom.logList.replaceChildren();
  dom.logList.append(el('li', { class: 'loglist__empty', text: '暂无日志 · 任务开始后日志会实时显示在这里' }));
}
function appendLogLine(line) {
  if (!line || logSeen.has(line.seq)) return;
  logSeen.add(line.seq); logOrder.push(line);
  const ph = dom.logList.querySelector('.loglist__empty');
  if (ph) ph.remove();
  const li = el('li', { class: `logline logline--${line.level}` }, [
    el('span', { class: 'logline__ts', text: fmtTime(line.ts) }),
    el('span', { class: 'logline__lvl', text: ({ info: 'ℹ', ok: '✓', warn: '⚠', error: '✗' })[line.level] || 'ℹ' }),
    el('span', { class: 'logline__text', text: line.text }),
  ]);
  dom.logList.append(li);
  // 环形裁剪：同步丢掉最旧的数组项与对应的 DOM 节点（整份日志另有落盘文件可查）
  while (logOrder.length > LOG_MAX) {
    const old = logOrder.shift();
    if (old) logSeen.delete(old.seq);
    const first = dom.logList.firstElementChild;
    if (first) first.remove();
  }
  if (dom.chkAutoScroll.checked) dom.logBody.scrollTop = dom.logBody.scrollHeight;
  emit('log', line);
}
function clearLogs() { logSeen.clear(); logOrder = []; showLogEmpty(); }
function setLogTaskLabel(text) { dom.logTaskLabel.textContent = text; }
function openLogDrawer() { dom.logDrawer.classList.remove('logdrawer--collapsed'); dom.btnLogToggle.setAttribute('aria-expanded', 'true'); }
async function openLogFile() {
  const tid = state.currentTaskId || (state.task && state.task.id);
  const p = state.task && state.task.logPath;
  const path = p || (tid ? `~/.mackit/logs/${tid}.log` : '');
  await modal({
    title: '任务日志文件', body: el('div', {}, [
      el('p', { text: '日志已全量落盘（不受内存环形缓冲限制）。在 Finder 中按 ⌘⇧G 粘贴以下路径即可定位：' }),
      el('div', { class: 'diff' }, [el('div', { class: 'diff__line', text: path || '（当前无任务）' })]),
    ]),
    actions: [
      { label: '复制路径', kind: 'primary', onClick: async (c) => { await copyText(path, '日志路径已复制'); c(null); } },
      { label: '关闭', kind: 'ghost' },
    ],
  });
}

// 任务订阅（SSE）
/** SSE 自动重连次数上限：超过则改用一次性查询兜底（防止永久重连 + attach 的 Promise 悬空）。 */
const SSE_MAX_RETRY = 5;
// 订阅（或恢复订阅）一个任务的日志流。
function attach(taskId, opts = {}) {
  return new Promise((resolve) => {
    state.currentTaskId = taskId;
    state.running = true;
    const es = new EventSource(`/api/tasks/${taskId}/log`);
    let settled = false;
    /** 兜底轮询定时器（SSE 断流后接替跟随，见下方 fallback）。 */
    let fallbackTimer = null;
    const finish = (task) => {
      if (settled) return;
      settled = true;
      if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = null; }
      es.close();
      resolve(task);
    };
    es.addEventListener('message', (evt) => {
      let msg; try { msg = JSON.parse(evt.data); } catch { return; }
      if (msg.type === 'hello') {
        if (msg.task) { state.task = msg.task; state.running = !isTerminal(msg.task.status); emit('task', msg.task); setLogTaskLabel(taskLabel(msg.task)); }
        for (const l of msg.backlog || []) appendLogLine(l);
      } else if (msg.type === 'log') appendLogLine(msg.line);
      else if (msg.type === 'task') {
        state.task = msg.task; state.running = !isTerminal(msg.task.status);
        emit('task', msg.task); setLogTaskLabel(taskLabel(msg.task));
      } else if (msg.type === 'done') {
        state.task = msg.task; state.running = false; state.currentTaskId = null;
        emit('task', msg.task); emit('done', msg.task); setLogTaskLabel(taskLabel(msg.task));
        refreshHistory();
        // 任务一结束立刻体检（force）：后端代码若已换新，「重启」横幅要马上出现 ——
        pollHealth({ force: true });
        if (opts.onDone) { try { opts.onDone(msg.task); } catch (e) { console.error(e); } }
        finish(msg.task);
      }
    });
    // 断流兜底：一次性拉取任务终态。SSE 会无限自动重连，若不设上限，
    // 任务已不存在（404）或服务重启时，旧连接会一直重试且 attach 的 Promise 永久悬空。
    let retries = 0;
    // 连接成功（含自动重连成功）→ 复位重试计数。否则长任务（如 400MB 模型下载）
    // 期间累计的几次偶发闪断就会把上限耗光，之后即使网络已恢复也不再跟随日志。
    es.onopen = () => {
      if (settled || retries === 0) return;
      retries = 0;
      pollHealth(); // 顺带把顶栏从「日志流中断…」恢复成真实服务状态
    };
    let fallbackStarted = false;
    let fallbackRunning = false;
    let fallbackTries = 0;
    const FALLBACK_MAX_TRIES = 450;   // 450 × 2s = 15 分钟
    const startFallback = () => {
      if (settled || fallbackStarted) return;
      fallbackStarted = true;
      fallback();
    };
    const fallback = async () => {
      if (settled || fallbackRunning) return;
      fallbackRunning = true;
      let t = null;
      // api() 已把响应解包到 data，而 /api/tasks/:id 返回的**就是任务对象本身**
      // （不是 { task }）。若在这里再取一次 .task 会恒为 undefined，t 恒为 null。
      try { const r = await api('GET', `/api/tasks/${encodeURIComponent(taskId)}`); t = r && typeof r === 'object' && r.id ? r : null; }
      catch { setService('err', '日志流已断开'); }
      fallbackRunning = false;
      if (settled) return;
      if (t) {
        state.task = t; state.running = !isTerminal(t.status);
        emit('task', t); setLogTaskLabel(taskLabel(t));
        if (isTerminal(t.status)) {
          state.currentTaskId = null; emit('done', t); refreshHistory();
          // 同上：任务结束立刻体检（force），不必等下一个 15s 轮询。不限动作 ——
          // 一次体检只是一遍轻量 stat，而「顺手改了代码再跑个任务」同样常见。
          pollHealth({ force: true });
          if (opts.onDone) { try { opts.onDone(t); } catch (e) { console.error(e); } }
          finish(t);
          return;
        }
        fallbackTries += 1;
        if (fallbackTries >= FALLBACK_MAX_TRIES) {
          setService('err', '无法确认任务状态（轮询已超时），请刷新页面查看');
          state.running = false;
          state.currentTaskId = null;
          finish(null);
          return;
        }
        setService('warn', `日志流已断开，任务仍在后台运行（正在轮询 ${fallbackTries}）`);
        fallbackTimer = setTimeout(fallback, 2000);
        return;
      }
      state.running = false;
      state.currentTaskId = null;
      finish(null);
    };
    es.onerror = () => {
      if (settled) return;
      // readyState 已 CLOSED = 浏览器放弃重连（任务不存在 / 服务已退出）→ 立即兜底
      if (es.readyState === EventSource.CLOSED) { startFallback(); return; }
      retries += 1;
      if (retries > SSE_MAX_RETRY) { startFallback(); return; }  // 连续中断超上限 → 兜底，不再无限重试
      setService('warn', `日志流中断，正在重连…（${retries}/${SSE_MAX_RETRY}）`);
    };
  });
}

/** 发起任务：POST → attach。confirm=true 满足后端的危险操作校验。 */
async function runTask(module, action, params = {}, opts = {}) {
  if (state.running) { toast('warn', '有任务正在运行，请等待结束或取消后再试'); return null; }
  state.running = true;
  const body = { module, action, params };
  if (opts.confirm === true) body.confirm = true;
  let submitted;
  try { submitted = await api('POST', '/api/tasks', body); }
  catch (err) { state.running = false; toast('err', err.message || '提交任务失败'); throw err; }
  const t = submitted.task;
  clearLogs();
  state.task = t; state.running = true;
  emit('task', t); setLogTaskLabel(taskLabel(t)); openLogDrawer();
  appendLogLine({ seq: 0, ts: Date.now(), level: 'info', text: `任务已提交：${t.title}` });
  return attach(submitted.taskId, opts);
}

const isTerminal = (s) => s === 'ok' || s === 'fail' || s === 'cancelled';
const taskLabel = (t) => t ? `${t.title} · ${{ pending: '排队中', running: '运行中', ok: '已完成', fail: '失败', cancelled: '已取消' }[t.status] || t.status}` : '暂无任务';

// 历史
async function refreshHistory() {
  try { state.history = await api('GET', '/api/history'); } catch { state.history = []; }
  renderHistory();
}
function renderHistory() {
  dom.historyList.replaceChildren();
  if (!state.history.length) { dom.historyList.append(el('li', { class: 'history__empty', text: '📋 暂无任务记录' })); startRelTimer(); return; }
  // 条数上限由后端 store.HISTORY_KEEP 在写盘时裁剪（/api/history 返回的已是最多 10 条），前端不重复设限
  for (const h of state.history) {
    const dot = h.status === 'ok' ? 'dot-ok' : h.status === 'fail' ? 'dot-err' : 'muted';
    dom.historyList.append(el('li', {}, [el('button', {
      class: 'history__item', type: 'button',
      title: `${fmtDateTime(h.startedAt)}${h.seq ? ` · 任务 #${h.seq}` : ''}`,
      on: { click: () => showHistory(h) },
    }, [
      el('span', { class: `history__dot ${dot}` }),
      el('span', { class: 'history__label', text: h.title || h.action }),
      el('span', {
        class: 'history__time',
        dataset: { rel: String(h.startedAt || 0) },
        text: h.startedAt ? fmtRel(h.startedAt) : '',
      }),
    ])]));
  }
  startRelTimer();
}

// 相对时间自动刷新：只改 textContent，绝不重渲染整个列表（否则会打断用户点击/hover）
const REL_TICK_MS = 30_000;
let relTimer = null;
function refreshRelTimes() {
  for (const node of dom.historyList.querySelectorAll('[data-rel]')) {
    const ts = Number(node.dataset.rel);
    const next = ts ? fmtRel(ts) : '';
    if (node.textContent !== next) node.textContent = next;
  }
}
function startRelTimer() {
  if (relTimer !== null) return;
  relTimer = setInterval(() => { if (!document.hidden) refreshRelTimes(); }, REL_TICK_MS);
}
async function showHistory(h) {
  if (state.running) {
    toast('warn', '有任务正在运行，日志抽屉正跟随实时任务；结束后再查看历史');
    return;
  }
  clearLogs(); openLogDrawer(); setLogTaskLabel(`${h.startedAt ? fmtDateTime(h.startedAt) + ' · ' : ''}${h.title} · ${{ ok: '已完成', fail: '失败', cancelled: '已取消' }[h.status] || h.status}`);
  try {
    const rec = await api('GET', `/api/history/${encodeURIComponent(h.id)}`);
    for (const l of (rec.log || [])) appendLogLine(l);
    state.task = rec.task || null;
  } catch (err) { toast('err', err.message || '读取日志失败'); }
}

// 服务状态
// 健康轮询定时器：常规 15s；「服务已关闭 / 重启中」遮罩期间压到 2s，以便尽快发现服务回来。
let healthTimer = null;
/**
 * 切换健康轮询间隔。始终只保留一个定时器：否则遮罩期间的 2s 轮询会和常规 15s 轮询并行发请求。
 * @param {number} ms 轮询间隔（毫秒）
 */
function startHealthPoll(ms) {
  if (healthTimer !== null) clearInterval(healthTimer);
  healthTimer = setInterval(pollHealth, ms);
}

function setService(level, text) {
  dom.serviceStatus.className = `service-status is-${level}`;
  dom.serviceText.textContent = text;
}
/** 最近一次 /api/health 结果（needsRestart 等由它驱动横幅）。 */
let lastHealth = null;
/** 上一次体检时服务是否可达（用于识别「服务刚被重启过」→ 页面该重载了）。 */
let serviceReachable = true;

// 体检一次：刷新顶栏服务状态 + 「代码已换新」横幅。
async function pollHealth(opts = {}) {
  const force = opts && opts.force === true;
  try {
    const d = await api('GET', force ? '/api/health?force=1' : '/api/health');
    // 「重启中」遮罩，所以这里补一手：前端资源比本页面新就重载，否则页面会一直跑旧 JS。
    const recovered = !serviceReachable;
    serviceReachable = true;
    lastHealth = d;
    if (dom.appVersion && d.version) {
      dom.appVersion.textContent = `v${d.version}`;
      dom.appVersion.hidden = false;
    }
    if (recovered) {
      const webAt = Number(d.webChangedAt) || 0;
      if (webAt > PAGE_LOADED_AT + FRONTEND_STALE_SKEW_MS) { location.reload(); return; }
    }
    syncHealthBanners();
    // 服务回来了，页面却还停在「服务已关闭」遮罩上 —— 说明用户点了关闭服务后，
    if (!dom.shutdownVeil.hidden) { location.reload(); return; }
    if (d.port && d.port !== DEFAULT_PORT) setService('warn', `服务运行中 · 127.0.0.1:${d.port}（${DEFAULT_PORT} 被占用，已顺延）`);
    else setService('ok', `服务运行中 · 127.0.0.1:${d.port || DEFAULT_PORT}`);
  } catch (err) {
    serviceReachable = false;
    setService('err', '服务不可用');
  }
}

// 「代码已换新」横幅
const PAGE_LOADED_AT = Date.now(); // 本页面加载时刻（与后端 mtime 同一台机器的时钟）
/** 判定前端过期的容差：更新与刷新几乎同时发生时，避免误报（同机时钟，3s 足够）。 */
const FRONTEND_STALE_SKEW_MS = 3000;
/** 当前横幅节点（route() 会清空 main，故需要留引用以便重申 / 移除）。 */
let healthBannerNode = null;

/** 挂 / 撤顶部横幅；spec 为 null 表示撤下。 */
function setHealthBanner(spec) {
  if (healthBannerNode && healthBannerNode.parentNode) healthBannerNode.parentNode.removeChild(healthBannerNode);
  healthBannerNode = null;
  if (!spec) return;
  healthBannerNode = el('div', { class: 'warn-box restart-banner' }, [
    el('div', { class: 'restart-banner__text' }, [
      el('div', { text: spec.text }),
      spec.sub ? el('div', { class: 'muted', text: spec.sub }) : null,
    ]),
    el('button', { class: 'btn btn--primary btn--sm', type: 'button', text: spec.action, on: { click: spec.onClick } }),
  ]);
  dom.main.insertBefore(healthBannerNode, dom.main.firstChild);
}

/** 依据最近一次 /api/health 结果同步顶部横幅（后端优先：一条就够，见上方说明）。 */
function syncHealthBanners() {
  if (!dom.main) return;
  const h = lastHealth || {};
  // 前端过期：web/ 最近改动晚于本页面加载时刻
  const webAt = Number(h.webChangedAt) || 0;
  const frontStale = webAt > PAGE_LOADED_AT + FRONTEND_STALE_SKEW_MS;
  const backStale = h.needsRestart === true;
  const files = Array.isArray(h.changedFiles) ? h.changedFiles : [];
  const list = files.length ? files.slice(0, 3).join('、') + (files.length > 3 ? ` 等 ${files.length} 个文件` : '') : '后端代码';

  // 后端过期 → 只给「立即重启」：它会先拉起新服务再退出旧进程，页面随后自动刷新，
  // 前端的新界面也在同一步里生效，不需要用户再点一次「刷新页面」。
  if (backStale) {
    //   所以这个按钮是「提前一点」，不是唯一出路；有任务在跑时如实说明它在等。
    setHealthBanner({
      text: state.running
        ? '后端代码已更新 —— 当前有任务在运行，任务结束后服务会自动重启。'
        : (frontStale
          ? 'MacKit 已更新 —— 服务会自动重启，前后端一起生效（也可点右侧立即重启）。'
          : '后端代码已更新 —— 服务会在空闲时自动重启（也可点右侧立即重启）。'),
      sub: `变更：${list}${frontStale ? ' · 重启后页面会自动刷新，无需再手动刷新' : ''}`,
      action: '立即重启',
      onClick: restartService,
    });
    return;
  }
  // 只有前端过期（后端没变）→ 刷新页面即可，不需要重启服务
  if (frontStale) {
    setHealthBanner({
      text: '前端文件已更新，当前页面仍在运行旧版本 —— 刷新页面即可加载新界面。',
      sub: `前端改动于 ${fmtTime(webAt)}，本页面加载于 ${fmtTime(PAGE_LOADED_AT)}`,
      action: '刷新页面',
      onClick: () => location.reload(),
    });
    return;
  }
  setHealthBanner(null);
}

/** 显示服务遮罩（关闭 / 重启共用），文案由调用方给。 */
function showVeil(title, text) {
  if (dom.veilTitle) dom.veilTitle.textContent = title;
  if (dom.veilText) dom.veilText.textContent = text;
  dom.shutdownVeil.hidden = false;
  // 用户很可能马上又从启动台把 MacKit 点开，而浏览器复用的正是这个标签页。
  // 常规轮询 15s 太慢（会让人以为点了没反应），遮罩期间把探测间隔压到 2s。
  startHealthPoll(2000);
}

// 关闭 / 重启服务
async function shutdown() {
  if (state.running && state.task) {
    const ok = await confirmDialog({
      title: `有任务正在运行`,
      body: el('div', {}, [
        el('p', { text: `关闭服务将终止「${state.task.title}」。` }),
        el('p', { class: 'muted', text: '取消后已完成的步骤不会回滚。' }),
      ]),
      confirmLabel: '终止任务并关闭服务',
    });
    if (!ok) return;
  }
  try { await api('POST', '/api/shutdown'); } catch { /* 服务可能已退出 */ }
  // 只留一行：遮罩正文由这里全权负责（index.html 里不再另有一句静态文案，避免重复显示）
  showVeil('服务已关闭', 'MacKit 后台服务已停止，可以关闭此标签页。');
}

// 受控重启：后端会先拉起一个 detached 的新服务进程，再退出旧进程。
async function restartService() {
  const running = state.running && state.task;
  const okd = await confirmDialog({
    title: running ? '有任务正在运行' : '重启 MacKit 服务？',
    body: el('div', {}, [
      el('p', { text: running ? `重启服务将终止「${state.task.title}」。` : '将用磁盘上的最新代码重新启动后台服务，页面会自动刷新。' }),
      el('p', { class: 'muted', text: running ? '取消后已完成的步骤不会回滚。' : '服务会重启约 1–3 秒；正在跑的任务（若有）会被终止。' }),
    ]),
    confirmLabel: running ? '终止任务并重启' : '立即重启',
  });
  if (!okd) return;
  try { await api('POST', '/api/restart'); } catch (err) { toast('err', err.message || '重启请求失败'); return; }
  showVeil('正在重启 MacKit…', '后台服务正在用最新代码重新启动，页面会自动刷新。若 10 秒后仍未恢复，请重新双击 app/MacKit.command。');
}

// 路由 + 视图注册
function buildNav() {
  dom.nav.replaceChildren();
  for (const item of NAV) {
    const icon = item.icon ? iconNode(item.icon) : null;
    dom.nav.append(el('button', {
      class: `nav__item${state.view === item.id ? ' is-active' : ''}`, type: 'button', dataset: { view: item.id },
      on: { click: () => { location.hash = `#/${item.id}`; } },
    }, [
      el('span', { class: 'nav__icon' }, icon ? [icon] : []),
      el('span', { text: item.title }),
    ]));
  }
}
function hashView() {
  const raw = (location.hash || '').replace(/^#\/?/, '').split('/')[0];
  // 必须走 hasOwnProperty：直接 VIEW_MODULES[raw] 会让 #/constructor、#/toString、
  const fallback = (NAV_MODULES[0] && NAV_MODULES[0].viewId) || (NAV_MODULES[0] && NAV_MODULES[0].id) || 'sysinit';
  return Object.prototype.hasOwnProperty.call(VIEW_MODULES, raw) ? raw : fallback;
}
let routeToken = 0;
async function route() {
  // 竞态令牌：快速切换视图时会有多次 route 并发挂在 await 上，
  // 不校验令牌的话，先完成的 mount 会覆盖后者的 viewInstance → 前者订阅永不回收。
  const token = ++routeToken;
  const id = hashView();
  if (state.viewInstance && typeof state.viewInstance.unmount === 'function') {
    try { state.viewInstance.unmount(); } catch (e) { console.error(e); }
  }
  state.view = id; state.viewInstance = null; buildNav();
  dom.main.replaceChildren();
  dom.main.append(el('div', { class: 'view-loading', text: '正在载入…' }));
  let mod;
  try { mod = await VIEW_MODULES[id](); }
  catch (err) {
    if (token !== routeToken) return;   // 已被更新的路由取代：不要动 DOM（否则会抹掉新视图）
    dom.main.replaceChildren();
    dom.main.append(emptyState({ icon: '🚧', title: '该视图尚未实现', text: `views/${id}.js 加载失败或不存在（${err && err.message}）。` }));
    return;
  }
  if (token !== routeToken) return;
  const view = mod && mod.default;
  if (!view || typeof view.mount !== 'function') {
    dom.main.replaceChildren();
    dom.main.append(emptyState({ icon: '🚧', title: '视图契约不完整', text: `views/${id}.js 需默认导出 { id, title, mount(root, ctx) }。` }));
    return;
  }
  if (view.title) { const item = NAV.find((n) => n.id === id); if (item) item.title = view.title; buildNav(); }
  dom.main.replaceChildren();
  const root = el('div');
  dom.main.append(root);
  // 上面那句 replaceChildren() 把横幅节点从 DOM 里摘掉了（引用还在），这里清掉引用并按最新体检结果重申。
  healthBannerNode = null;
  syncHealthBanners();
  const subs = [];
  const viewCtx = makeCtx(subs);
  const teardown = () => {
    // 必须先快照再遍历：makeCtx 的解绑器会把自己从 subs 移出，直接 for...of 边遍历边删
    // 会跳过一半条目，导致订阅泄漏。
    for (const u of subs.slice()) { try { u(); } catch { /* ignore */ } }
    if (typeof view.unmount === 'function') { try { view.unmount(); } catch (e) { console.error(e); } }
  };
  try { await view.mount(root, viewCtx); }
  catch (err) { root.append(el('div', { class: 'err-box', text: `视图渲染失败：${err && err.message}` })); console.error(err); }
  // 已被更新的路由取代：本次 mount 的订阅不属于当前视图，就地回收，绝不挂到 viewInstance
  if (token !== routeToken) { teardown(); return; }
  state.viewInstance = { unmount: teardown };
}

// ctx（视图上下文）
function makeCtx(subs) {
  return {
    api, apiRaw, downloadFile, el, state, navigate: (h) => { location.hash = h; },
    runTask,
    // 解绑器被主动调用时同步从视图级 subs 移出：视图/面板自己解绑后条目若仍留在
    // subs，会无界增长且闭包一直持有已卸载的 DOM。
    on: (ev, fn) => {
      const off = on(ev, fn);
      const u = () => { try { off(); } finally { const i = subs.indexOf(u); if (i >= 0) subs.splice(i, 1); } };
      subs.push(u); return u;
    },
    fmtTime, fmtDateTime, fmtRel, fmtSize,
    ui: {
      toast, modal, confirmDialog, diffView, statusLight, badge, empty: emptyState, card, stat,
      copy: copyText, portOk, button, setButton,
    },
  };
}
// 顶栏版本胶囊（自更新）
async function initUpdateChip(force = false) {
  const box = dom.updChip;
  if (!box) return;
  let s = null;
  try { s = await api('GET', `/api/selfupdate/status${force ? '?force=1' : ''}`); }
  catch { s = null; }

  box.replaceChildren();
  box.hidden = false;
  const commit = (s && s.head && s.head.commit) || null;
  const ver = el('span', {
    class: 'upd-chip__ver',
    text: commit ? `v${commit}` : 'v—',
    title: (s && s.head && s.head.subject) || '',
  });

  if (!s || s.managed !== true) {
    ver.title = '当前副本不是 git 检出（ZIP 下载），无法自动更新';
    box.append(ver);
    return;
  }

  const behind = Number(s.behind) || 0;
  const btn = el('button', { class: 'upd-chip__btn', type: 'button' });
  if (!s.fetchOk) {
    btn.textContent = '检查更新';
    btn.title = `上次检查失败：${s.fetchError || '网络不可用'}`;
    btn.addEventListener('click', () => recheck());
  } else if (behind > 0) {
    btn.classList.add('upd-chip__btn--new');
    btn.textContent = `更新（${behind}）`;
    btn.title = s.latest ? `最新：${s.latest.subject}` : '远端有新提交';
    btn.addEventListener('click', () => confirmUpdate(behind));
  } else {
    btn.textContent = '已是最新';
    btn.title = '点击重新检查（绕过 30 秒防抖）';
    btn.addEventListener('click', () => recheck());
  }
  box.append(ver, btn);

  function recheck() {
    if (btn.disabled) return;
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = '检查中…';
    initUpdateChip(true).catch(() => { btn.disabled = false; btn.textContent = label; });
  }
}

/** 二次确认后执行自更新（失败由 runTask 内部 toast）。 */
async function confirmUpdate(behind) {
  const ok = await confirmDialog({
    title: '更新 MacKit？',
    confirmLabel: '更新',
    body: el('div', {}, [
      el('div', { class: 'muted', text: `将从远端拉取 ${behind} 个新提交（git pull --ff-only）。` }),
      el('div', { class: 'muted section', text: '本地未提交的改动不会被丢弃：遇到冲突 git 会拒绝，日志里会列出受影响的文件。' }),
      el('div', { class: 'muted section', text: '更新完成后需要重启服务（顶栏「关闭服务」后重新打开 MacKit）。' }),
    ]),
  });
  if (!ok) return;
  try { await runTask('selfupdate', 'update', {}, { confirm: true }); } catch { /* runTask 已 toast */ }
  initUpdateChip(true).catch(() => { /* 忽略 */ });
}

// 启动
async function recoverTasks() {
  try {
    const tasks = await api('GET', '/api/tasks');
    const running = tasks.find((t) => t.status === 'running' || t.status === 'pending');
    if (running) {
      state.task = running; setLogTaskLabel(taskLabel(running)); openLogDrawer();
      appendLogLine({ seq: 0, ts: Date.now(), level: 'info', text: `检测到正在运行的任务「${running.title}」，已重新订阅日志…` });
      attach(running.id);
    }
  } catch { /* 忽略 */ }
}

function boot() {
  buildNav();
  dom.btnLogToggle.addEventListener('click', () => {
    const collapsed = dom.logDrawer.classList.toggle('logdrawer--collapsed');
    dom.btnLogToggle.setAttribute('aria-expanded', String(!collapsed));
  });
  clearLogs(); // 首屏空态由 JS 生成（index.html 里不再存一份文案，见 showLogEmpty）
  dom.btnLogClear.addEventListener('click', clearLogs);
  dom.btnLogCopy.addEventListener('click', async () => {
    const text = logOrder.map((l) => `${fmtTime(l.ts)} [${l.level}] ${l.text}`).join('\n');
    await copyText(text, '已复制全部日志');
  });
  dom.btnLogOpen.addEventListener('click', openLogFile);
  // 刷新按钮必须有可见反馈（本项目硬性要求，曾出过「点了没反应」）：
  // 图标按钮改不了文案，用「禁用 + 图标旋转 + is-busy」表达忙碌态。
  dom.btnHistoryRefresh.addEventListener('click', async () => {
    const btn = dom.btnHistoryRefresh;
    if (btn.disabled) return;
    btn.disabled = true;
    btn.classList.add('is-busy');
    btn.setAttribute('aria-busy', 'true');
    try { await refreshHistory(); } finally {
      btn.disabled = false;
      btn.classList.remove('is-busy');
      btn.removeAttribute('aria-busy');
    }
  });
  dom.btnShutdown.addEventListener('click', shutdown);
  window.addEventListener('hashchange', route);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshRelTimes(); });
  pollHealth();
  startHealthPoll(HEALTH_POLL_MS);
  initUpdateChip().catch(() => { /* 顶栏胶囊失败不影响主界面 */ });
  refreshHistory();
  route();
  recoverTasks();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else boot();
