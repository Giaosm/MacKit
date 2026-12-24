/**
 * 审查修复回归单测：
 *   1. patchYaml（apply_appearance 依赖）不再因 trailingYamlComment / findPatchLine 缺失而抛错；
 *   2. 备份白名单包含双拼短语表 custom_phrase_double.txt；
 *   3. LibreTV 版本比较与降级保护；
 *   4. redactParams 递归脱敏嵌套敏感字段；
 *   5. 方案选单优先读 default.custom.yaml，避免编译产物滞后导致按钮不刷新。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { patchYaml, lastHeaderDate, digestFromReleasePage } from '../lib/rime.js';
import { isUserDataName } from '../lib/backup.js';
import { cmpVersion } from '../lib/libretv.js';
import { redactParams } from '../lib/store.js';

test('patchYaml：原地替换并保留行尾注释', () => {
  const src = [
    'patch:',
    '  style/color_scheme: aqua # 我的注释',
    '',
  ].join('\n');
  const out = patchYaml(src, 'style/color_scheme', 'ink');
  assert.ok(out.includes('  style/color_scheme: ink # 我的注释'));
  assert.ok(!out.includes('aqua'));
});

test('patchYaml：嵌套 style 块里替换 / 追加子键', () => {
  const src = [
    'patch:',
    '  style:',
    '    color_scheme: aqua',
    '    text_orientation: horizontal',
    '',
  ].join('\n');
  const replaced = patchYaml(src, 'style/color_scheme', 'ink');
  assert.ok(replaced.includes('    color_scheme: ink'));
  const appended = patchYaml(src, 'style/candidate_list_layout', 'linear');
  assert.ok(appended.includes('    candidate_list_layout: linear'));
  assert.ok(appended.includes('    text_orientation: horizontal'));
});

test('patchYaml：键不存在时插到 patch 段下，没有 patch 段则新建', () => {
  const withPatch = 'patch:\n  foo: bar\n';
  const out1 = patchYaml(withPatch, 'style/color_scheme', 'ink');
  assert.ok(out1.includes('  style/color_scheme: ink'));

  const empty = '';
  const out2 = patchYaml(empty, 'style/color_scheme', 'ink');
  assert.equal(out2, 'patch:\n  style/color_scheme: ink');

  const noPatch = 'other: 1\n';
  const out3 = patchYaml(noPatch, 'style/color_scheme', 'ink');
  assert.ok(out3.includes('patch:\n  style/color_scheme: ink'));
});

test('patchYaml：引号内的 # 不当注释', () => {
  const src = 'patch:\n  style/color_scheme: "a#b"\n';
  const out = patchYaml(src, 'style/color_scheme', 'ink');
  assert.ok(out.includes('  style/color_scheme: ink'));
  assert.ok(!out.includes('#b'));
});

test('isUserDataName：覆盖双拼短语表与原有白名单', () => {
  for (const name of [
    'custom_phrase.txt',
    'custom_phrase_double.txt',
    'custom_phrase.dict.yaml',
    'rime_ice.userdb',
    'wanxiang.userdb',
  ]) {
    assert.equal(isUserDataName(name), true, name);
  }
  for (const name of ['custom_phrase_double.txt.bak', '../evil.userdb', 'notes.txt', 'default.yaml']) {
    assert.equal(isUserDataName(name), false, name);
  }
});

test('cmpVersion：按数值分段比较', () => {
  assert.ok(cmpVersion('2.9.0', '2.10.0') < 0);
  assert.equal(cmpVersion('2.10.0', '2.10.0'), 0);
  assert.ok(cmpVersion('2.10.1', '2.10.0') > 0);
  assert.ok(cmpVersion('1.0', '1.0.1') < 0);
});

test('redactParams：顶层与嵌套敏感键都脱敏，且不改原对象', () => {
  const input = {
    name: 'x',
    password: 'p1',
    nested: { token: 't1', keep: 1 },
    list: [{ secret: 's1' }, { ok: true }],
    changes: [{ key: 'user.name', value: 'a' }],
  };
  const out = redactParams(input);
  assert.equal(out.password, '[已隐去]');
  assert.equal(out.changes, '[已隐去]');
  assert.equal(out.nested.token, '[已隐去]');
  assert.equal(out.nested.keep, 1);
  assert.equal(out.list[0].secret, '[已隐去]');
  assert.equal(out.list[1].ok, true);
  assert.equal(input.password, 'p1');
  assert.equal(input.nested.token, 't1');
});

test('lastHeaderDate / digestFromReleasePage：解析上游日期与资产摘要', () => {
  const headers = [
    'HTTP/2 302', 'content-length: 0', '',
    'HTTP/2 200', 'last-modified: Tue, 22 Dec 2026 09:05:09 GMT', 'content-length: 383997996',
  ].join('\n');
  assert.equal(lastHeaderDate(headers), '2026-12-22T09:05:09.000Z');
  assert.equal(lastHeaderDate('no headers'), null);

  const html = [
    '<clipboard-copy aria-label="Copy to clipboard digest for a.dlm" type="button" value="sha256:' + 'a'.repeat(64) + '"></clipboard-copy>',
    '<clipboard-copy id="x" aria-label="Copy to clipboard digest for wanxiang-lts-zh-hans.gram" value="sha256:' + 'b'.repeat(64) + '" data-view="1"></clipboard-copy>',
  ].join('\n');
  assert.equal(digestFromReleasePage(html, 'wanxiang-lts-zh-hans.gram'), `sha256:${'b'.repeat(64)}`);
  assert.equal(digestFromReleasePage(html, 'missing.gram'), null);
});

test('listedSchemas：优先读 default.custom.yaml，编译产物滞后时也能立即反映启用', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mackit-rime-listed-'));
  try {
    const rimeDir = path.join(dir, 'Library', 'Rime');
    fs.mkdirSync(path.join(rimeDir, 'build'), { recursive: true });
    fs.writeFileSync(path.join(rimeDir, 'build', 'default.yaml'), 'schema_list:\n  - schema: rime_ice\n', 'utf8');
    fs.writeFileSync(path.join(rimeDir, 'default.custom.yaml'),
      'patch:\n  schema_list:\n    - schema: double_pinyin_flypy\n    - schema: rime_ice\n', 'utf8');
    fs.writeFileSync(path.join(rimeDir, 'rime_ice.schema.yaml'), 'schema:\n  schema_id: rime_ice\n', 'utf8');
    fs.writeFileSync(path.join(rimeDir, 'double_pinyin_flypy.schema.yaml'), 'schema:\n  schema_id: double_pinyin_flypy\n', 'utf8');
    const rimeUrl = new URL('../lib/rime.js', import.meta.url).href;
    const script = `import rime from ${JSON.stringify(rimeUrl)};`
      + 'const a = await rime.queries.appearance();'
      + "console.log(JSON.stringify({ item: a.riceSchemes.find((x) => x.id === 'double_pinyin_flypy'), currentSchema: a.currentSchema }));";
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, HOME: dir }, encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    const { item, currentSchema } = JSON.parse(r.stdout.trim());
    assert.equal(item.installed, true);
    assert.equal(item.ready, true);
    assert.equal(currentSchema, 'double_pinyin_flypy');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
