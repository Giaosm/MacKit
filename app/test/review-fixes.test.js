/**
 * 审查修复回归单测：
 *   1. patchYaml（apply_appearance 依赖）不再因 trailingYamlComment / findPatchLine 缺失而抛错；
 *   2. LibreTV 版本比较与降级保护；
 *   3. redactParams 递归脱敏嵌套敏感字段；
 *   4. 方案选单优先读 default.custom.yaml，避免编译产物滞后导致按钮不刷新；
 *   5. 上游 Last-Modified 与 release 资产页 sha256 摘要解析。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { patchYaml, lastHeaderDate, digestFromReleasePage } from '../lib/rime.js';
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

test('SSRF 兼容补丁：移除 198.18.0.0/15 后可幂等恢复', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mackit-ssrf-'));
  try {
    const chunkDir = path.join(dir, '.mackit', 'libretv', '2.24.5', '.next', 'server', 'chunks');
    fs.mkdirSync(chunkDir, { recursive: true });
    const chunk = path.join(chunkDir, '378.js');
    const orig = '["192.168.0.0",16,"ipv4"],["198.18.0.0",15,"ipv4"],["224.0.0.0",4,"ipv4"],';
    const patched = '["192.168.0.0",16,"ipv4"],["224.0.0.0",4,"ipv4"],';
    fs.writeFileSync(chunk, orig, 'utf8');
    const libretvUrl = new URL('../lib/libretv.js', import.meta.url).href;
    const script = `import { applySsrfCompat, restoreSsrfCompat } from ${JSON.stringify(libretvUrl)};`
      + 'const ctx = { log: () => {} };'
      + 'console.log(JSON.stringify({'
      + '  n1: applySsrfCompat("2.24.5", ctx, true),'
      + '  afterApply: (await import("node:fs")).readFileSync(process.argv[1], "utf8"),'
      + '  n2: applySsrfCompat("2.24.5", ctx, true),'
      + '  n3: restoreSsrfCompat(ctx),'
      + '  afterRestore: (await import("node:fs")).readFileSync(process.argv[1], "utf8"),'
      + '  n4: restoreSsrfCompat(ctx),'
      + '}));';
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script, chunk], {
      env: { ...process.env, HOME: dir }, encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout.trim());
    assert.equal(out.n1, 1);
    assert.equal(out.afterApply, patched);
    assert.equal(out.n2, 0);
    assert.equal(out.n3, 1);
    assert.equal(out.afterRestore, orig);
    assert.equal(out.n4, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SSRF 兼容补丁：上游文件变化时不误还原', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mackit-ssrf-'));
  try {
    const chunkDir = path.join(dir, '.mackit', 'libretv', '2.24.5', '.next', 'server', 'chunks');
    fs.mkdirSync(chunkDir, { recursive: true });
    const chunk = path.join(chunkDir, '378.js');
    const orig = '["192.168.0.0",16,"ipv4"],["198.18.0.0",15,"ipv4"],["224.0.0.0",4,"ipv4"],';
    const upstream = '["192.168.0.0",16,"ipv4"],["224.0.0.0",4,"ipv4"],// upstream changed\n';
    fs.writeFileSync(chunk, orig, 'utf8');
    const libretvUrl = new URL('../lib/libretv.js', import.meta.url).href;
    const script = `import { applySsrfCompat, restoreSsrfCompat } from ${JSON.stringify(libretvUrl)};`
      + 'const fs = await import("node:fs");'
      + 'const ctx = { log: () => {} };'
      + 'const n1 = applySsrfCompat("2.24.5", ctx, true);'
      + 'fs.writeFileSync(process.argv[1], process.argv[2], "utf8");'
      + 'const n2 = restoreSsrfCompat(ctx);'
      + 'console.log(JSON.stringify({ n1, n2, after: fs.readFileSync(process.argv[1], "utf8") }));';
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script, chunk, upstream], {
      env: { ...process.env, HOME: dir }, encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout.trim());
    assert.equal(out.n1, 1);
    assert.equal(out.n2, 0);
    assert.equal(out.after, upstream);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
