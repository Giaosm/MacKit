/**
 * 审查修复回归单测：
 *   1. patchYaml（apply_appearance 依赖）不再因 trailingYamlComment / findPatchLine 缺失而抛错；
 *   2. 备份白名单包含双拼短语表 custom_phrase_double.txt；
 *   3. LibreTV 版本比较与降级保护；
 *   4. redactParams 递归脱敏嵌套敏感字段。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { patchYaml } from '../lib/rime.js';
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
