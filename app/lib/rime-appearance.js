// MacKit · Rime 外观解析（纯函数，零依赖、无副作用）

/** 三个外观字段的扁平写法提取正则（与 patchYaml 写入的键一一对应）。 */
const SKIN_RE = /style\/color_scheme\b["']?\s*:\s*["']?([\w-]+)/;
const LAYOUT_RE = /style\/candidate_list_layout["']?\s*:\s*["']?([\w-]+)/;
const ORIENTATION_RE = /style\/text_orientation["']?\s*:\s*["']?([\w-]+)/;

// 在嵌套写法（`style:` 块下的同名子键）里取值。
function getNested(body, child) {
  const lines = body.split('\n');
  const parentRe = /^(\s*)style\s*:/;
  const childRe = new RegExp(`^\\s*${child}\\s*:\\s*["']?([\\w-]+)`);
  for (let i = 0; i < lines.length; i += 1) {
    const pm = parentRe.exec(lines[i]);
    if (!pm) continue;
    const baseLen = pm[1].length;
    for (let j = i + 1; j < lines.length; j += 1) {
      const line = lines[j];
      if (line.trim() === '') continue;
      const ind = /^\s*/.exec(line)[0];
      if (ind.length <= baseLen) break;               // 块结束
      const cm = childRe.exec(line);
      if (cm) return cm[1];
    }
  }
  return null;
}

// 解析当前外观。
export function parseRimeAppearance(text) {
  const body = String(text == null ? '' : text)
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');
  const get = (re) => {
    const m = re.exec(body);
    return m ? m[1] : null;
  };
  return {
    skin: get(SKIN_RE) || getNested(body, 'color_scheme'),
    layout: get(LAYOUT_RE) || getNested(body, 'candidate_list_layout'),
    orientation: get(ORIENTATION_RE) || getNested(body, 'text_orientation'),
  };
}
