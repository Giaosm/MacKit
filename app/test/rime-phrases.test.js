/**
 * Rime 自定义短语表单测（纯函数）。
 *
 * 锁住三件事：
 *   1. txt 与 dict 的头部边界不同（dict 止于 `...` 行，txt 是开头的注释块）；
 *   2. 拆分 → 渲染 → 再拆分必须无损（条目与头部都要保住）；
 *   3. normalizePhrases 的每条错误分支都不能漏，否则把非法内容写进词库会部署失败。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  splitPhraseFile, renderPhraseFile, normalizePhrases, defaultPhraseHeader,
} from '../lib/rime-phrases.js';

const TXT = [
  '# Rime table',
  '# coding: utf-8',
  '#@/db_name\tcustom_phrase.txt',
  '#@/db_type\ttabledb',
  '#',
  '',
  '噷\thm',
  '呣\tm',
  '',
  '有\tu\t3',
  '又\tu\t2',
  '',
].join('\n');

const DICT = [
  '# Rime dictionary',
  '# encoding: utf-8',
  '# 时间占位：\\Y-\\m-\\d',
  'name: custom_phrase',
  'version: "LTS"',
  'sort: by_weight',
  'use_preset_vocabulary: false',
  '...',
  '吧\tb\t5',
  '哈\\5\thhhhh\t5',
  '修改时间\\Y-\\m-\\d\txgsj\t5',
  '',
].join('\n');

test('txt：头部是开头注释块，数据区的空行与注释都丢弃', () => {
  const { header, entries } = splitPhraseFile(TXT, 'txt');
  assert.deepEqual(header.slice(0, 4), [
    '# Rime table', '# coding: utf-8',
    '#@/db_name\tcustom_phrase.txt', '#@/db_type\ttabledb',
  ]);
  assert.deepEqual(entries, [
    { text: '噷', code: 'hm', weight: '' },
    { text: '呣', code: 'm', weight: '' },
    { text: '有', code: 'u', weight: '3' },
    { text: '又', code: 'u', weight: '2' },
  ]);
});

test('dict：头部止于 `...`，占位符与重复语法原样保留', () => {
  const { header, entries } = splitPhraseFile(DICT, 'dict');
  assert.equal(header[header.length - 1], '...');
  assert.equal(header.length, 8);
  assert.deepEqual(entries, [
    { text: '吧', code: 'b', weight: '5' },
    { text: '哈\\5', code: 'hhhhh', weight: '5' },
    { text: '修改时间\\Y-\\m-\\d', code: 'xgsj', weight: '5' },
  ]);
});

test('拆分 → 渲染 → 再拆分：条目与头部都不变', () => {
  for (const [text, kind] of [[TXT, 'txt'], [DICT, 'dict']]) {
    const first = splitPhraseFile(text, kind);
    const again = splitPhraseFile(renderPhraseFile(first.header, first.entries, kind), kind);
    assert.deepEqual(again.entries, first.entries);
    assert.deepEqual(again.header, first.header);
  }
});

test('dict 缺少 `...`：YAML 头部按「第一行数据」截断，不丢元数据', () => {
  const noSep = [
    '# Rime dictionary',
    'name: custom_phrase',
    'version: "LTS"',
    'sort: by_weight',
    '吧\tb\t5',
    '',
  ].join('\n');
  const { header, entries } = splitPhraseFile(noSep, 'dict');
  assert.deepEqual(header, ['# Rime dictionary', 'name: custom_phrase', 'version: "LTS"', 'sort: by_weight']);
  assert.deepEqual(entries, [{ text: '吧', code: 'b', weight: '5' }]);

  // 只有头部、没有数据行的残缺文件：整段都当头部，保存时再补 `...`
  const headOnly = splitPhraseFile(['# Rime dictionary', 'name: custom_phrase', ''].join('\n'), 'dict');
  assert.deepEqual(headOnly.header, ['# Rime dictionary', 'name: custom_phrase', '']);
  assert.deepEqual(headOnly.entries, []);
});

test('空表只保留头部', () => {
  const { header } = splitPhraseFile(TXT, 'txt');
  const out = renderPhraseFile(header, [], 'txt');
  assert.ok(out.startsWith('# Rime table\n# coding: utf-8\n'));
  assert.ok(out.includes('#@/db_name\tcustom_phrase.txt'));
  assert.deepEqual(splitPhraseFile(out, 'txt').entries, []);
});

test('缺头部的数据行按 txt 处理时不丢条目', () => {
  const { header, entries } = splitPhraseFile('你好\tnh\n', 'txt');
  assert.deepEqual(header, []);
  assert.deepEqual(entries, [{ text: '你好', code: 'nh', weight: '' }]);
});

test('defaultPhraseHeader：txt 带 db_name，dict 以 `...` 收尾', () => {
  const txt = defaultPhraseHeader('txt', 'custom_phrase_double.txt');
  assert.ok(txt.includes('#@/db_name\tcustom_phrase_double.txt'));
  assert.ok(txt.includes('#@/db_type\ttabledb'));
  const dict = defaultPhraseHeader('dict', 'custom_phrase.dict.yaml');
  assert.equal(dict[dict.length - 1], '...');
  assert.ok(dict.includes('name: custom_phrase'));
});

test('normalizePhrases：去空白、丢空行、可选权重', () => {
  const r = normalizePhrases([
    { text: ' 你好 ', code: ' nh ', weight: '' },
    { text: '', code: '', weight: '' },
    { text: '谢谢', code: 'xx', weight: ' 9 ' },
  ]);
  assert.deepEqual(r, {
    entries: [
      { text: '你好', code: 'nh' },
      { text: '谢谢', code: 'xx', weight: '9' },
    ],
  });
});

test('normalizePhrases：空输入/非数组 → 空列表', () => {
  assert.deepEqual(normalizePhrases([]), { entries: [] });
  assert.deepEqual(normalizePhrases(undefined), { entries: [] });
});

test('normalizePhrases：负权重放行（实测可把短语压到普通候选后面）', () => {
  assert.deepEqual(normalizePhrases([{ text: '电话', code: 'xk', weight: '-99' }]), {
    entries: [{ text: '电话', code: 'xk', weight: '-99' }],
  });
  assert.deepEqual(normalizePhrases([{ text: '电话', code: 'xk', weight: '10000' }]), {
    entries: [{ text: '电话', code: 'xk', weight: '10000' }],
  });
});

test('normalizePhrases：各条校验分支', () => {
  const bad = (item) => normalizePhrases([item]).error || '';
  assert.match(bad({ text: '', code: 'a' }), /缺少短语/);
  assert.match(bad({ text: 'a', code: '' }), /缺少编码/);
  assert.match(bad({ text: 'a\tb', code: 'a' }), /制表符/);
  assert.match(bad({ text: 'a\nb', code: 'a' }), /换行/);
  assert.match(bad({ text: 'a', code: 'a b' }), /空白/);
  assert.match(bad({ text: 'a'.repeat(501), code: 'a' }), /过长/);
  assert.match(bad({ text: 'a', code: 'a'.repeat(65) }), /编码过长/);
  assert.match(bad({ text: 'a', code: 'a', weight: 'x' }), /权重/);
  assert.match(bad({ text: 'a', code: 'a', weight: '1.5' }), /权重/);
  assert.match(bad({ text: 'a', code: 'a', weight: '1234567' }), /权重/);
  assert.match(normalizePhrases(new Array(5001).fill({ text: 'a', code: 'a' })).error, /5000/);
});
