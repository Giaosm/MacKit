/**
 * 图片压缩模块单测：
 *   1. status 查询返回支持格式与 gifsicle 可用性；
 *   2. 非 GIF 输入被拒绝、已达标 GIF 原样返回；
 *   3. 多帧 GIF 压到目标字节数以内且保留帧数（需要本机 gifsicle，未安装则跳过）；
 *   4. 前端 ZIP 打包产物结构正确且保留 UTF-8 文件名。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import compressMod, { compressGifBuffer } from '../lib/compress.js';
import * as paths from '../lib/paths.js';
import { makeZip } from '../web/views/compress.js';

const TINY_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

test('compress.status：返回支持格式与 gifsicle 状态', async () => {
  const s = await compressMod.queries.status();
  assert.deepEqual(s.formats, ['jpg', 'jpeg', 'png', 'webp', 'gif']);
  assert.equal(typeof s.gifsicle.available, 'boolean');
  const bin = paths.gifsicleBin();
  assert.equal(s.gifsicle.path, bin || null);
  assert.equal(s.gifsicle.available, !!(bin && paths.exists(bin)));
});

test('compressGifBuffer：非 GIF 输入被拒绝', async () => {
  await assert.rejects(() => compressGifBuffer(Buffer.from('not a gif file'), 100), /不是有效的 GIF/);
});

test('compressGifBuffer：原图已小于目标时原样返回', async () => {
  const r = await compressGifBuffer(TINY_GIF, 1000);
  assert.equal(r.skipped, true);
  assert.equal(r.buffer, TINY_GIF);
  assert.equal(r.size, TINY_GIF.length);
});

test('compressGifBuffer：多帧 GIF 压到目标以内并保留帧数', {
  skip: !paths.gifsicleBin(),
}, async () => {
  const gifsicle = paths.gifsicleBin();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mackit-gif-test-'));
  try {
    const px = path.join(dir, 'px.gif');
    const big = path.join(dir, 'big.gif');
    const anim = path.join(dir, 'anim.gif');
    fs.writeFileSync(px, TINY_GIF);
    let r = spawnSync(gifsicle, ['--resize', '600x600', px, '-o', big], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    r = spawnSync(gifsicle, [big, big, big, big, '-o', anim], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);

    const input = fs.readFileSync(anim);
    const target = 1500;
    const out = await compressGifBuffer(input, target);
    assert.equal(out.skipped, false);
    assert.ok(out.buffer.length <= target, `输出 ${out.buffer.length} 字节，超过目标 ${target}`);
    assert.ok(out.buffer.length < input.length);
    assert.ok(out.width > 0 && out.height > 0);

    const outFile = path.join(dir, 'out.gif');
    fs.writeFileSync(outFile, out.buffer);
    const info = spawnSync(gifsicle, ['--info', outFile], { encoding: 'utf8' });
    assert.match(info.stdout, /4 images/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('makeZip：store 模式打包并保留 UTF-8 文件名', async () => {
  const z = await makeZip([
    { name: 'a.txt', blob: new Blob(['hello']) },
    { name: '中文.txt', blob: new Blob(['世界']) },
  ]);
  const buf = Buffer.from(await z.arrayBuffer());
  assert.equal(buf.readUInt32LE(0), 0x04034b50);
  assert.equal(buf.readUInt32LE(buf.length - 22), 0x06054b50);
  assert.ok(buf.includes(Buffer.from('中文.txt', 'utf8')));
  assert.ok(buf.includes(Buffer.from('hello')));
  assert.ok(buf.includes(Buffer.from('世界', 'utf8')));
});
