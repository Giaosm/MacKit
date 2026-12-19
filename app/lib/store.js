// MacKit · 持久化层

import fs from 'node:fs';
import path from 'node:path';
import * as paths from './paths.js';
const LOG_KEEP_TASKS = 50;
const LOG_KEEP_DAYS = 30;
/** 任务历史保留条数（用户要求：侧边栏「任务历史」最多只留最近 10 次） */
const HISTORY_KEEP = 10;

// 通用工具
function safeStat(p) { try { return fs.statSync(p); } catch { return null; } }
const readTextSafe = paths.readTextSafe;
function readJsonSafe(p, fallback) {
  const text = readTextSafe(p);
  if (text === null) return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}
// 原子写 JSON：先写同目录临时文件，再 rename 覆盖。
function writeJsonSafe(p, obj) {
  const tmp = `${p}.tmp`;
  const text = JSON.stringify(obj, null, 2);
  const write = (target) => {
    fs.writeFileSync(target, text, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(target, 0o600); } catch { /* 权限设置失败不致命 */ }
  };
  try {
    paths.ensureDirs();
    write(tmp);
    try {
      fs.renameSync(tmp, p); // 同目录内 rename 是原子的（首选路径）
    } catch (err) {
      if (err && err.code === 'EPERM') {
        write(p);
        try { fs.rmSync(tmp, { force: true }); } catch { /* 已降级，tmp 仅是多余副本 */ }
        return true;
      }
      throw err;
    }
    return true;
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 清理失败不影响报错 */ }
    throw paths.mkCodedError('IO_ERROR', '写入 JSON 文件失败', `${p}: ${err && err.message}`);
  }
}
// 列出目录下的文件（跳过点文件与 .tmp 临时文件）。
function listFiles(dir, ext) {
  try {
    return fs.readdirSync(dir)
      .filter((n) => !n.startsWith('.'))
      .filter((n) => (ext ? n.endsWith(ext) : true))
      .map((n) => path.join(dir, n));
  } catch { return []; }
}

// ~/.mackit/webdav.json

const WEBDAV_DEFAULTS = Object.freeze({ url: '', username: '', password: '', allowInsecureTLS: false, version: 1 });

/** 读取 WebDAV 配置（缺文件/字段缺失/类型不符 → 逐字段回落默认值）。 */
export function readWebdav() {
  const raw = readJsonSafe(paths.WEBDAV_JSON, {}) || {};
  return {
    url: stripUrlCredentials(typeof raw.url === 'string' ? raw.url.trim() : WEBDAV_DEFAULTS.url),
    username: typeof raw.username === 'string' ? raw.username : WEBDAV_DEFAULTS.username,
    password: typeof raw.password === 'string' ? raw.password : WEBDAV_DEFAULTS.password,
    allowInsecureTLS: raw.allowInsecureTLS === true,
    version: 1,
  };
}

// 去掉 URL 里内嵌的 userinfo（`https://user:pass@host/dav` → `https://host/dav`）。
function stripUrlCredentials(raw) {
  const s = String(raw || '');
  if (!s.includes('@')) return s;
  try {
    const u = new URL(s);
    if (!u.username && !u.password) return s;
    u.username = '';
    u.password = '';
    return u.toString();
  } catch { return s; }
}

// 局部更新 WebDAV 配置并写盘（写后 chmod 600）。
export function writeWebdav(patch = {}) {
  paths.ensureDirs();
  const cur = readWebdav();
  const next = { ...cur };

  if (patch.url !== undefined) next.url = String(patch.url || '').trim();
  if (patch.username !== undefined) next.username = String(patch.username == null ? '' : patch.username);
  if (patch.password !== undefined) next.password = String(patch.password == null ? '' : patch.password);
  if (patch.allowInsecureTLS !== undefined) next.allowInsecureTLS = !!patch.allowInsecureTLS;
  next.version = 1;

  writeJsonSafe(paths.WEBDAV_JSON, next);
  try { fs.chmodSync(paths.WEBDAV_JSON, 0o600); } catch { /* 权限设置失败不致命 */ }
  return next;
}

// 脱敏的 WebDAV 配置（供 API 下发）——**永不含 password**。
export function publicWebdav() {
  const c = readWebdav();
  return {
    url: c.url,
    username: c.username,
    hasPassword: !!c.password,
    allowInsecureTLS: c.allowInsecureTLS,
  };
}

// 日志（落盘）+ 历史

export function logFilePath(taskId) { return path.join(paths.LOGS_DIR, `${taskId}.log`); }

/** 追加一行日志（逐行 JSON）。 */
export function appendLog(taskId, line) {
  const file = logFilePath(taskId);
  const text = JSON.stringify(line) + '\n';
  // mode 只在**创建**时生效：日志里可能含包名、本机路径，
  // 与 config.json / webdav.json / history 同口径收紧到仅本人可读。
  const opts = { encoding: 'utf8', mode: 0o600 };
  try {
    fs.appendFileSync(file, text, opts);
    return;
  } catch (err) {
    const code = err && err.code;
    if (code !== 'ENOENT' && code !== 'EACCES' && code !== 'EPERM') return; // 其它错误不阻断任务
  }
  try {
    paths.ensureDirs();
    fs.appendFileSync(file, text, opts);
  } catch { /* 日志写失败不阻断任务 */ }
}

/** 读取某任务日志（跳过损坏行，按 seq 升序）。 */
export function readLog(taskId) {
  const text = readTextSafe(logFilePath(taskId));
  if (text === null) return [];
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj.seq === 'number') out.push(obj);
    } catch { /* 跳过损坏行 */ }
  }
  out.sort((a, b) => a.seq - b.seq);
  return out;
}

function historyFilePath(taskId) { return path.join(paths.HISTORY_DIR, `${taskId}.json`); }

// 敏感参数键：绝不落盘、也绝不出现在对外快照里。
const REDACTED_PARAM_KEYS = Object.freeze(['token', 'password', 'secret', 'payload', 'changes']);

// 任务参数脱敏：敏感键（含嵌套对象 / 数组内）替换为占位符，其余键原样保留。
export function redactParams(params, depth = 0) {
  if (!params || typeof params !== 'object') return params;
  if (depth > 8) return '[已隐去]';
  if (Array.isArray(params)) {
    let changed = false;
    const out = params.map((item) => {
      if (!item || typeof item !== 'object') return item;
      const next = redactParams(item, depth + 1);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : params;
  }
  let hit = false;
  const safe = { ...params };
  for (const key of Object.keys(safe)) {
    if (REDACTED_PARAM_KEYS.includes(key)) { safe[key] = '[已隐去]'; hit = true; continue; }
    const value = safe[key];
    if (value && typeof value === 'object') {
      const next = redactParams(value, depth + 1);
      if (next !== value) { safe[key] = next; hit = true; }
    }
  }
  return hit ? safe : params;
}

export function writeHistory(task) {
  if (!task || typeof task.id !== 'string') return;
  paths.ensureDirs();
  const file = historyFilePath(task.id);
  writeJsonSafe(file, { ...task, params: redactParams(task.params) });
  try { fs.chmodSync(file, 0o600); } catch { /* 权限设置失败不致命 */ }
  try { pruneHistory(); } catch { /* 保留策略失败不影响历史本身 */ }
}

/** 列出任务历史摘要（按开始时间倒序）。 */
export function listHistory() {
  const out = [];
  for (const file of listFiles(paths.HISTORY_DIR, '.json')) {
    const t = readJsonSafe(file, null);
    if (!t || typeof t.id !== 'string') continue;
    out.push({
      id: t.id,
      seq: typeof t.seq === 'number' ? t.seq : 0,
      module: t.module,
      action: t.action,
      title: t.title || t.action || '',
      status: t.status,
      startedAt: t.startedAt ?? t.createdAt ?? null,
      endedAt: t.endedAt ?? null,
      counts: t.counts || { ok: 0, fail: 0, skip: 0 },
    });
  }
  out.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0) || b.seq - a.seq);
  return out;
}

export function readHistory(taskId) {
  const t = readJsonSafe(historyFilePath(taskId), null);
  return t && typeof t === 'object' ? t : null;
}

// 保留策略：任务日志「最近 50 个任务 或 30 天，先到者为准」。
export function pruneLogs() {
  pruneByPolicy(paths.LOGS_DIR, '.log', LOG_KEEP_TASKS);
}

/** 只保留最近 HISTORY_KEEP 份任务历史（按 mtime 倒序）。 */
function pruneHistory() {
  pruneByPolicy(paths.HISTORY_DIR, '.json', HISTORY_KEEP);
}

function pruneByPolicy(dir, ext, keepCount = LOG_KEEP_TASKS) {
  const files = listFiles(dir, ext);
  if (files.length === 0) return;
  const cutoff = Date.now() - LOG_KEEP_DAYS * 24 * 60 * 60 * 1000;
  // stat 失败（权限 / 竞态）时**跳过该文件**，而不是把 mtime 当 0 直接归入「超 30 天」删除
  const withStat = files
    .map((f) => ({ f, m: safeStat(f)?.mtimeMs ?? null }))
    .filter((x) => x.m !== null);
  const remain = [];
  for (const item of withStat) {
    if (item.m < cutoff) {
      try { fs.rmSync(item.f, { force: true }); } catch { /* ignore */ }
    } else {
      remain.push(item);
    }
  }
  remain.sort((a, b) => b.m - a.m);
  for (const item of remain.slice(keepCount)) {
    try { fs.rmSync(item.f, { force: true }); } catch { /* ignore */ }
  }
}

// 缓存
function cachePath(key) {
  const safe = String(key).replace(/[^A-Za-z0-9_.-]/g, '_');
  return path.join(paths.CACHE_DIR, `${safe}.json`);
}

export function getCached(key) {
  const obj = readJsonSafe(cachePath(key), null);
  if (!obj || typeof obj.at !== 'number') return null;
  return { value: obj.value, at: obj.at };
}

export function setCached(key, value) {
  paths.ensureDirs();
  writeJsonSafe(cachePath(key), { value, at: Date.now() });
}
