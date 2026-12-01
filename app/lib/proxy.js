// MacKit · 出网通道（跟随系统代理）
//
// 只做一件事：把 macOS 的「系统代理」设置翻译成 curl / git 认的环境变量。
//   - Clash Verge Rev / Shadowrocket 的「系统代理」模式都写在这里，读出来就能用；
//   - 只开 TUN 时系统代理是关的 → 探测为空 → 不注入，流量交给虚拟网卡。
// 软件内不提供任何手动开关：走代理还是走 TUN，完全由系统设置决定。
//
// 注意：node 的 fetch / node:https（WebDAV）不读这些环境变量，只有 curl 和 git 子进程会走。

import { spawnSync } from 'node:child_process';
import * as paths from './paths.js';

/** 探测结果缓存：改完系统代理最多等这么久生效，避免每条命令都去问一次。 */
const TTL_MS = 60_000;
/** scutil 是本地只读查询，卡住就不等了。 */
const SCUTIL_TIMEOUT_MS = 2_000;
/** 本机回环一律直连。 */
const NO_PROXY_LIST = 'localhost,127.0.0.1,::1';

/**
 * @typedef {object} ProxyInfo
 * @property {string} http   http_proxy 的值
 * @property {string} https  https_proxy 的值
 * @property {string} all    all_proxy 的值
 * @property {string} noProxy
 */

/** @type {{ at: number, value: ProxyInfo | null } | null} */
let cache = null;

/**
 * 解析 `scutil --proxy` 的输出（纯函数，便于单测）。
 * 优先 HTTP 代理（绝大多数客户端两种都开），只有 SOCKS 时退回 socks5h。
 * @returns {ProxyInfo | null}
 */
export function parseScutilProxy(text) {
  const val = (key) => {
    const m = new RegExp(`^\\s*${key}\\s*:\\s*(.+?)\\s*$`, 'm').exec(String(text || ''));
    return m ? m[1] : null;
  };
  const on = (key) => val(key) === '1';

  const httpProxy = val('HTTPProxy');
  const httpPort = val('HTTPPort');
  const httpsProxy = val('HTTPSProxy');
  const httpsPort = val('HTTPSPort');
  const socksProxy = val('SOCKSProxy');
  const socksPort = val('SOCKSPort');

  let http = null;
  if (on('HTTPEnable') && httpProxy && httpPort) http = `http://${httpProxy}:${httpPort}`;
  else if (on('SOCKSEnable') && socksProxy && socksPort) http = `socks5h://${socksProxy}:${socksPort}`;
  if (!http) return null;

  // HTTPS 代理没单独启用时沿用 HTTP 那条（客户端通常同一个端口）
  const https = on('HTTPSEnable') && httpsProxy && httpsPort
    ? `http://${httpsProxy}:${httpsPort}`
    : http;

  return { http, https, all: http, noProxy: NO_PROXY_LIST };
}

/** 同步探测（buildEnv 是同步的，故不走 exec.js 的异步封装；参数固定、只读、无用户输入）。 */
export function current() {
  const now = Date.now();
  if (cache && now - cache.at < TTL_MS) return cache.value;

  let value = null;
  try {
    const res = spawnSync(paths.SCUTIL_BIN, ['--proxy'], {
      timeout: SCUTIL_TIMEOUT_MS,
      encoding: 'utf8',
    });
    if (res && res.status === 0) value = parseScutilProxy(res.stdout);
  } catch { value = null; }

  cache = { at: now, value };
  return value;
}

/** 供启动日志 / 报错提示用的一句话描述。 */
export function describe() {
  const p = current();
  return p ? `${p.http}（系统代理）` : '直连（未启用系统代理）';
}
