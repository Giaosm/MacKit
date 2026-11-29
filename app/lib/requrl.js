// MacKit · HTTP 请求行 URL 解析（纯函数，零依赖、无副作用）

// 把 HTTP 请求行里的 request-target 解析为绝对 URL。
export function parseReqUrl(raw, base) {
  let s = typeof raw === 'string' ? raw.trim() : '';
  if (s === '') s = '/';
  s = s.replace(/^\/+/, '/');
  return new URL(s, base);
}
