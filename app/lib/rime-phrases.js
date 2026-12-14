// MacKit · Rime 自定义短语表（纯解析 / 渲染）
//
// 只在内存里处理文本，不碰文件系统，方便单测。
//
// 两种文件形态：
//   · txt  （custom_phrase.txt / custom_phrase_double.txt）：头部是 `#` 注释与
//     `#@/db_name` 指令，之后是数据行；
//   · dict （万象 custom_phrase.dict.yaml）：YAML 头到 `...` 行为止，之后是数据行。
// 数据行统一为：短语 <Tab> 编码 [<Tab> 权重]。

/**
 * 拆分文件为「头部 + 条目」。
 * 头部原样保留（注释 / db_name / YAML 头）；数据区的注释与空行会被丢弃。
 */
export function splitPhraseFile(text, kind = 'txt') {
  const lines = String(text == null ? '' : text).split(/\r?\n/);
  let headerEnd = 0;

  if (kind === 'dict') {
    const sep = lines.findIndex((line) => line.trim() === '...');
    if (sep >= 0) headerEnd = sep + 1;
    else {
      // 没有 `...` 的残缺文件：第一行数据（含 Tab 且不是注释）之前的内容都算头部，
      // 否则 name / version / sort 会被当成数据区丢掉，保存后词库元数据就没了。
      const firstData = lines.findIndex((line) => line.includes('\t') && !line.startsWith('#'));
      headerEnd = firstData >= 0 ? firstData : lines.length;
    }
  }
  if (headerEnd === 0) {
    while (headerEnd < lines.length) {
      const line = lines[headerEnd];
      if (line.trim() === '' || line.startsWith('#')) headerEnd += 1;
      else break;
    }
  }

  const entries = [];
  for (let i = headerEnd; i < lines.length; i += 1) {
    const raw = lines[i];
    if (!raw.trim() || raw.startsWith('#')) continue;
    const parts = raw.split('\t');
    if (parts.length < 2) continue;
    const phrase = parts[0];
    const code = parts[1];
    if (!phrase || !code) continue;
    entries.push({ text: phrase, code, weight: (parts[2] || '').trim() });
  }

  return { header: lines.slice(0, headerEnd), entries };
}

/** 头部 + 条目 → 文件内容（保持原文件的头部写法）。 */
export function renderPhraseFile(header, entries, kind = 'txt') {
  const body = (entries || [])
    .map((e) => (e.weight ? `${e.text}\t${e.code}\t${e.weight}` : `${e.text}\t${e.code}`))
    .join('\n');
  // 头部末尾的空行先全部去掉，再按种类补固定分隔（否则每次保存都会多一行空白）
  const head = (header || []).slice();
  while (head.length && head[head.length - 1].trim() === '') head.pop();
  const text = head.join('\n');
  if (!text) return body ? `${body}\n` : '';
  if (!body) return `${text}\n`;
  // dict 的头部止于 `...`，数据紧接下一行；txt 约定用一行空行隔开
  return kind === 'dict' ? `${text}\n${body}\n` : `${text}\n\n${body}\n`;
}

/**
 * 校验并规整前端提交的条目。
 * 返回 { entries } 或 { error }（用错误文案而不是抛异常，保持本文件无依赖）。
 */
export function normalizePhrases(list) {
  const rows = Array.isArray(list) ? list : [];
  if (rows.length > 5000) return { error: '短语数量过多（最多 5000 条）' };
  const entries = [];
  for (let i = 0; i < rows.length; i += 1) {
    const item = rows[i] || {};
    const text = String(item.text == null ? '' : item.text).trim();
    const code = String(item.code == null ? '' : item.code).trim();
    const weight = String(item.weight == null ? '' : item.weight).trim();
    if (!text && !code && !weight) continue; // 空行直接忽略
    const row = i + 1;
    if (!text) return { error: `第 ${row} 行缺少短语内容` };
    if (!code) return { error: `第 ${row} 行缺少编码` };
    if (/[\t\r\n]/.test(text)) return { error: `第 ${row} 行短语里不能有换行或制表符` };
    if (/\s/.test(code)) return { error: `第 ${row} 行编码里不能有空白` };
    if (text.length > 500) return { error: `第 ${row} 行短语过长（上限 500 字）` };
    if (code.length > 64) return { error: `第 ${row} 行编码过长（上限 64）` };
    // Rime 实测接受负权重（-99 可把短语压到普通候选之后），负数必须放行
    if (weight && !/^-?\d{1,6}$/.test(weight)) {
      return { error: `第 ${row} 行权重应为整数（可用负数把短语压到后面）` };
    }
    entries.push(weight ? { text, code, weight } : { text, code });
  }
  return { entries };
}

/** 文件尚不存在时的最小可用头部（txt 必须带 db_name，否则 Rime 部署会报错）。 */
export function defaultPhraseHeader(kind, fileName) {
  if (kind === 'dict') {
    return [
      '# Rime dictionary',
      '# encoding: utf-8',
      'name: custom_phrase',
      'version: "LTS"',
      'sort: by_weight',
      'use_preset_vocabulary: false',
      '...',
    ];
  }
  return [
    '# Rime table',
    '# coding: utf-8',
    `#@/db_name\t${fileName}`,
    '#@/db_type\ttabledb',
    '',
  ];
}
