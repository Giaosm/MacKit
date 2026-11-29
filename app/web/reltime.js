// 相对时间格式化（纯函数，无 DOM 依赖，可在浏览器与 Node 中直接 import）。
export function fmtRel(ms, now = Date.now()) {
  // 非法输入（含 0 / null / undefined / NaN / 非数字）→ 空串，交由调用方决定占位
  if (!Number.isFinite(ms) || ms <= 0) return '';

  const diff = now - ms;

  // <1 分钟（含未来时间：diff 为负也算「刚刚」）
  if (diff < 60_000) return '刚刚';
  // <1 小时 → 「N 分钟前」（向下取整）
  if (diff < 3_600_000) return `${Math.floor(diff / 60000)} 分钟前`;

  // ≥1 小时：按「自然日」比较（不可用 diff / 86400000 粗略相除，否则跨零点会算错）
  const target = new Date(ms);
  const ref = new Date(now);
  const startOfTarget = new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime();
  const startOfToday = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate()).getTime();
  const dayDiff = Math.round((startOfToday - startOfTarget) / 86400000);

  const hh = String(target.getHours()).padStart(2, '0');
  const mm = String(target.getMinutes()).padStart(2, '0');

  if (dayDiff <= 0) return `${Math.max(0, Math.floor(diff / 3600000))} 小时前`;
  if (dayDiff === 1) return `昨天 ${hh}:${mm}`;
  if (dayDiff === 2) return `前天 ${hh}:${mm}`;
  if (dayDiff >= 3 && dayDiff <= 6) return `${dayDiff} 天前`;

  const MM = String(target.getMonth() + 1).padStart(2, '0');
  const DD = String(target.getDate()).padStart(2, '0');
  if (target.getFullYear() === ref.getFullYear()) return `${MM}-${DD}`;
  return `${target.getFullYear()}-${MM}-${DD}`;
}
