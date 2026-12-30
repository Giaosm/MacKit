// MacKit · 图片压缩（后端模块）
//   JPG / PNG / WebP 在浏览器内用 Canvas 压缩；GIF 动图必须保留帧动画，
//   由本模块调用本机 gifsicle 压到目标字节数以内（见 server.js 的 POST /api/compress/gif）。

import fs from 'node:fs';
import path from 'node:path';
import * as paths from './paths.js';
import * as exec from './exec.js';

const { ERR, AppError } = exec;

const GIF_TIMEOUT = 180_000;
const MIN_SCALE = 0.02;

/** 读 GIF 头里的逻辑屏幕宽高（小端 uint16）。 */
function gifDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 10) return { width: 0, height: 0 };
  return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
}

function isGif(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 6) return false;
  const magic = buf.subarray(0, 6).toString('ascii');
  return magic === 'GIF87a' || magic === 'GIF89a';
}

function gifsicleAvailable() {
  const bin = paths.gifsicleBin();
  return !!(bin && paths.exists(bin));
}

/**
 * 把 GIF 压到 targetBytes 以内：固定 -O3 --lossy=80 --colors 128，按面积比例估计缩放，
 * 再根据实测大小迭代调整缩放（通常 2~3 次 gifsicle 调用），保留全部帧与循环信息。
 */
export async function compressGifBuffer(inputBuf, targetBytes, opts = {}) {
  const target = Number(targetBytes);
  if (!Buffer.isBuffer(inputBuf) || !isGif(inputBuf)) {
    throw new AppError(ERR.PARSE_FAILED, '不是有效的 GIF 文件');
  }
  if (!Number.isFinite(target) || target < 1) {
    throw new AppError(ERR.PARSE_FAILED, '目标大小不合法');
  }
  const originalSize = inputBuf.length;
  const dims = gifDimensions(inputBuf);
  if (originalSize <= target) {
    return { buffer: inputBuf, skipped: true, originalSize, size: originalSize, width: dims.width, height: dims.height, scale: 1 };
  }
  if (!gifsicleAvailable()) {
    throw new AppError(ERR.ENV_MISSING, 'GIF 压缩需要本机安装 gifsicle（在终端执行 brew install gifsicle 后重试）');
  }

  paths.ensureDirs();
  const tmpDir = fs.mkdtempSync(path.join(paths.CACHE_DIR, 'gif-'));
  const inFile = path.join(tmpDir, 'in.gif');
  const outFile = path.join(tmpDir, 'out.gif');
  fs.writeFileSync(inFile, inputBuf);

  const runAt = async (scale) => {
    const args = ['-O3', '--lossy=80', '--colors=128'];
    if (scale < 0.999) {
      const h = Math.max(8, Math.round(dims.height * scale));
      args.push('--resize', `_x${h}`);
    }
    args.push('-o', outFile, inFile);
    const r = await exec.run('gifsicle', args, { timeoutMs: GIF_TIMEOUT, signal: opts.signal, cwd: tmpDir });
    if (r.code !== 0) {
      throw new AppError(ERR.CMD_FAILED, 'GIF 压缩失败', paths.tailLines(r.stderr || r.stdout));
    }
    return fs.readFileSync(outFile);
  };

  try {
    let scale = Math.min(1, Math.max(MIN_SCALE, Math.sqrt(target / originalSize) * 1.05));
    let best = null;
    for (let i = 0; i < 5; i += 1) {
      const buf = await runAt(scale);
      if (buf.length <= target) {
        if (!best || scale > best.scale) best = { buffer: buf, scale };
        const next = Math.min(1, scale * Math.sqrt(target / buf.length) * 0.99);
        if (next <= scale * 1.03) break;
        scale = next;
      } else {
        const next = Math.max(MIN_SCALE, scale * Math.sqrt(target / buf.length) * 0.97);
        if (next >= scale) break;
        scale = next;
      }
    }
    if (!best) {
      throw new AppError(ERR.CMD_FAILED, 'GIF 无法压缩到目标大小以内（已缩到最小尺寸仍超出）');
    }
    const outDims = gifDimensions(best.buffer);
    return {
      buffer: best.buffer,
      skipped: false,
      originalSize,
      size: best.buffer.length,
      width: outDims.width,
      height: outDims.height,
      scale: best.scale,
    };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function status() {
  const bin = paths.gifsicleBin();
  return {
    gifsicle: { available: !!(bin && paths.exists(bin)), path: bin || null },
    // 静态图在浏览器内压缩，不依赖后端；这里列出前端能处理的输入格式
    formats: ['jpg', 'jpeg', 'png', 'webp', 'gif'],
  };
}

export default {
  id: 'compress',
  actions: {},
  queries: { status },
};
