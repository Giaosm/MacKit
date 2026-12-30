// MacKit · 图片压缩（视图）
//   JPG / PNG / WebP 在浏览器内用 Canvas 压缩到目标大小以内；
//   GIF 动图交给后端 gifsicle（保留动画帧）。下载支持单张与 ZIP 打包。

const ACCEPT_EXT = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif']);
const TARGET_MB_MAX = 200;
const MB = 1_000_000;
const GIF_MAX_BYTES = 50 * 1024 * 1024;

let uid = 0;
let cleanupFn = null;

function extOf(name) {
  const m = /\.([a-z0-9]+)$/i.exec(String(name || ''));
  return m ? m[1].toLowerCase() : '';
}
function baseName(name) {
  return String(name || 'image').replace(/\.[^.]+$/, '');
}

/** 十进制单位（与目标大小口径一致：1 MB = 1,000,000 字节） */
function fmtBytes(n) {
  const b = Number(n);
  if (!Number.isFinite(b) || b < 0) return '—';
  if (b < 1000) return `${b} B`;
  if (b < MB) return `${(b / 1000).toFixed(1)} KB`;
  return `${(b / MB).toFixed(2)} MB`;
}

function abortError() {
  const err = new Error('已取消');
  err.name = 'AbortError';
  return err;
}

// 浏览器解码（自动应用 EXIF 方向；优先 createImageBitmap，失败回落 <img>）
async function loadImageSource(file) {
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
      return { src: bmp, width: bmp.width, height: bmp.height, close: () => { try { bmp.close(); } catch { /* ignore */ } } };
    } catch { /* 继续尝试无参数版本 / <img> */ }
    try {
      const bmp = await createImageBitmap(file);
      return { src: bmp, width: bmp.width, height: bmp.height, close: () => { try { bmp.close(); } catch { /* ignore */ } } };
    } catch { /* 回落 <img> */ }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.decoding = 'async';
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = () => reject(new Error('浏览器无法解码该图片'));
      img.src = url;
    });
    return { src: img, width: img.naturalWidth, height: img.naturalHeight, close: () => URL.revokeObjectURL(url) };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

async function readGifDims(file) {
  const buf = new Uint8Array(await file.slice(0, 10).arrayBuffer());
  if (buf.length < 10) return { width: 0, height: 0 };
  const dv = new DataView(buf.buffer);
  return { width: dv.getUint16(6, true), height: dv.getUint16(8, true) };
}

function canvasToBlob(canvas, mime, quality) {
  return new Promise((resolve, reject) => {
    try {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error('浏览器无法编码该图片'));
      }, mime, quality);
    } catch (err) { reject(err); }
  });
}

/** 把静态图压到 target 字节以内：有损格式二分质量，PNG 无损只能逐级缩小尺寸。 */
async function encodeToTarget(src, mime, target, cancelled) {
  const W = src.width;
  const H = src.height;
  if (!W || !H) throw new Error('无法读取图片尺寸');
  // 超大图先限制画布面积，避免浏览器画布超限
  const MAX_AREA = 40_000_000;
  let scale = (W * H > MAX_AREA) ? Math.sqrt(MAX_AREA / (W * H)) : 1;

  for (let round = 0; round < 8; round += 1) {
    if (cancelled()) throw abortError();
    const w = Math.max(1, Math.round(W * scale));
    const h = Math.max(1, Math.round(H * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('浏览器无法创建画布');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    if (mime === 'image/jpeg') { ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, w, h); }
    ctx.drawImage(src.src, 0, 0, w, h);

    if (mime === 'image/png') {
      const blob = await canvasToBlob(canvas, mime);
      if (cancelled()) throw abortError();
      if (blob.size <= target) return { blob, width: w, height: h, scale, quality: null };
      const next = Math.max(0.15, scale * Math.min(0.92, Math.max(0.5, Math.sqrt(target / blob.size) * 0.97)));
      if (next >= scale * 0.999) break;
      scale = next;
      continue;
    }

    // 有损格式：先试最高质量，不达标再二分质量
    const top = await canvasToBlob(canvas, mime, 0.95);
    if (cancelled()) throw abortError();
    if (top.type !== mime) {
      throw new Error(`当前浏览器不支持导出 ${mime === 'image/webp' ? 'WebP' : mime}，请改用 Chrome / Edge 或先转为其他格式`);
    }
    if (top.size <= target) return { blob: top, width: w, height: h, scale, quality: 0.95 };

    let lo = 0.02;
    let hi = 0.95;
    let best = null;
    let smallest = top;
    for (let i = 0; i < 7; i += 1) {
      if (cancelled()) throw abortError();
      const q = (lo + hi) / 2;
      const blob = await canvasToBlob(canvas, mime, q);
      if (blob.size < smallest.size) smallest = blob;
      if (blob.size <= target) { best = { blob, quality: q }; lo = q; } else { hi = q; }
    }
    if (best) return { blob: best.blob, width: w, height: h, scale, quality: best.quality };

    // 最低质量仍超标 → 缩小尺寸再来
    const next = Math.max(0.15, scale * Math.min(0.9, Math.max(0.5, Math.sqrt(target / smallest.size) * 0.92)));
    if (next >= scale * 0.999) break;
    scale = next;
  }
  throw new Error('无法压缩到目标大小以内（尺寸已缩到最小仍超出）');
}

// —— ZIP（store 模式，不压缩，仅打包）——
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();
function crc32(u8) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < u8.length; i += 1) c = CRC_TABLE[(c ^ u8[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function dosDateTime(d = new Date()) {
  const time = ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | ((d.getSeconds() >> 1) & 31);
  const date = (((d.getFullYear() - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31);
  return { time, date };
}
async function makeZip(entries) {
  const enc = new TextEncoder();
  const { time, date } = dosDateTime();
  const parts = [];
  const central = [];
  let offset = 0;
  for (const { name, blob } of entries) {
    const data = new Uint8Array(await blob.arrayBuffer());
    const nameBytes = enc.encode(name);
    const crc = crc32(data);
    const lh = new Uint8Array(30 + nameBytes.length);
    const ldv = new DataView(lh.buffer);
    ldv.setUint32(0, 0x04034b50, true);
    ldv.setUint16(4, 20, true);
    ldv.setUint16(6, 0x0800, true);
    ldv.setUint16(8, 0, true);
    ldv.setUint16(10, time, true);
    ldv.setUint16(12, date, true);
    ldv.setUint32(14, crc, true);
    ldv.setUint32(18, data.length, true);
    ldv.setUint32(22, data.length, true);
    ldv.setUint16(26, nameBytes.length, true);
    ldv.setUint16(28, 0, true);
    lh.set(nameBytes, 30);
    parts.push(lh, data);

    const ch = new Uint8Array(46 + nameBytes.length);
    const cdv = new DataView(ch.buffer);
    cdv.setUint32(0, 0x02014b50, true);
    cdv.setUint16(4, 20, true);
    cdv.setUint16(6, 20, true);
    cdv.setUint16(8, 0x0800, true);
    cdv.setUint16(10, 0, true);
    cdv.setUint16(12, time, true);
    cdv.setUint16(14, date, true);
    cdv.setUint32(16, crc, true);
    cdv.setUint32(20, data.length, true);
    cdv.setUint32(24, data.length, true);
    cdv.setUint16(28, nameBytes.length, true);
    cdv.setUint16(30, 0, true);
    cdv.setUint16(32, 0, true);
    cdv.setUint16(34, 0, true);
    cdv.setUint16(36, 0, true);
    cdv.setUint32(38, 0, true);
    cdv.setUint32(42, offset, true);
    ch.set(nameBytes, 46);
    central.push(ch);
    offset += lh.length + data.length;
  }
  const centralSize = central.reduce((a, b) => a + b.length, 0);
  const eocd = new Uint8Array(22);
  const edv = new DataView(eocd.buffer);
  edv.setUint32(0, 0x06054b50, true);
  edv.setUint16(4, 0, true);
  edv.setUint16(6, 0, true);
  edv.setUint16(8, entries.length, true);
  edv.setUint16(10, entries.length, true);
  edv.setUint32(12, centralSize, true);
  edv.setUint32(16, offset, true);
  edv.setUint16(20, 0, true);
  return new Blob([...parts, ...central, eocd], { type: 'application/zip' });
}

export default {
  id: 'compress',
  title: '图片压缩',

  mount(root, ctx) {
    const { el, ui, api } = ctx;
    const S = {
      items: [], running: false, cancel: false, abort: null,
      gifsicleOk: true, progress: '',
    };
    let destroyed = false;

    // 头部
    const clearBtn = ui.button({ label: '清空', kind: 'ghost', onClick: () => clearAll() });
    root.append(el('div', { class: 'view-head' }, [
      el('div', { style: 'flex:1; min-width:240px' }, [
        el('h1', { text: '图片压缩' }),
        el('div', { class: 'muted', text: '上传一张或多张图片，设置每张的目标大小上限，一键压到目标以内并下载。' }),
      ]),
    ]));

    // 选择图片
    const fileInput = el('input', {
      type: 'file', multiple: true, hidden: true,
      accept: 'image/jpeg,image/png,image/webp,image/gif,.jpg,.jpeg,.png,.webp,.gif',
      on: { change: (e) => { addFiles(e.target.files); e.target.value = ''; } },
    });
    const drop = el('div', {
      class: 'compress-drop', role: 'button', tabindex: '0',
      on: {
        click: () => fileInput.click(),
        keydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } },
        dragover: (e) => { e.preventDefault(); drop.classList.add('is-over'); },
        dragleave: () => drop.classList.remove('is-over'),
        drop: (e) => {
          e.preventDefault();
          drop.classList.remove('is-over');
          if (e.dataTransfer && e.dataTransfer.files) addFiles(e.dataTransfer.files);
        },
      },
    }, [
      el('div', { class: 'compress-drop__title', text: '拖拽图片到这里，或点击选择' }),
      el('div', { class: 'muted', text: '支持 JPG / PNG / WebP / GIF，可一次选择多张' }),
    ]);
    // 压缩设置
    const targetInput = el('input', {
      type: 'number', min: '0.1', max: String(TARGET_MB_MAX), step: '0.1', value: '2',
      style: 'width:110px',
      on: { keydown: (e) => { if (e.key === 'Enter') startCompress(); } },
    });
    const startBtn = ui.button({ label: '开始压缩', kind: 'primary', onClick: () => startCompress() });
    const cancelBtn = ui.button({ label: '取消', kind: 'ghost', onClick: () => cancelCompress() });
    cancelBtn.hidden = true;
    const progressNode = el('div', { class: 'muted', style: 'font-size:12px; margin-top:var(--space-2)' });
    // gifsicle 监测：压缩设置卡片标题右侧的紧凑状态（绿灯可用 / 红灯缺失）
    const gifLamp = el('span', { class: 'light', title: '检测中' });
    const gifStatusText = el('span', {
      class: 'nowrap', style: 'font-size:12px; color:var(--fg-muted)',
      text: 'gifsicle 检测中…',
    });
    const gifRecheckBtn = ui.button({ label: '重新检测', sm: true, onClick: () => checkGifsicle(true) });
    const gifHeaderExtra = el('div', { class: 'row', style: 'gap:6px; flex-wrap:nowrap' }, [
      el('span', { class: 'row', style: 'gap:6px; flex-wrap:nowrap' }, [gifLamp, gifStatusText]),
      gifRecheckBtn,
    ]);
    // 选择图片 + 压缩设置：同一张卡片左右分栏（同 Rime「拼音方案与语法模型」）
    root.append(fileInput, el('div', { class: 'section' }, [ui.card('选择图片与压缩设置', el('div', { class: 'split-cols' }, [
      el('div', {}, [
        el('div', { class: 'card__title', style: 'font-size:13px; margin-bottom:var(--space-2)', text: '选择图片' }),
        drop,
      ]),
      el('div', { class: 'split-cols__line' }),
      el('div', {}, [
        el('div', { class: 'card__title', style: 'font-size:13px; margin-bottom:var(--space-2)', text: '压缩设置' }),
        el('div', { class: 'row' }, [
          el('span', { text: '每张图片不超过' }),
          targetInput,
          el('span', { class: 'muted', text: 'MB' }),
          startBtn,
          cancelBtn,
        ]),
        el('div', {
          class: 'muted', style: 'font-size:12px; margin-top:var(--space-2)',
          text: '按 1 MB = 1,000,000 字节计算。JPG / PNG / WebP 在浏览器内完成压缩，GIF 动图由本机 gifsicle 处理（保留全部帧，单文件上限 50 MB），图片不会上传到网络。',
        }),
        progressNode,
      ]),
    ]), { extra: gifHeaderExtra })]));

    // 图片列表
    const listBox = el('div');
    const zipBtn = ui.button({ label: '下载全部（ZIP）', onClick: () => downloadAllZip() });
    root.append(el('div', { class: 'section' }, [ui.card('图片列表', listBox, { extra: clearBtn })]));

    // —— 渲染 ——
    function renderList() {
      listBox.replaceChildren();
      if (!S.items.length) {
        listBox.append(ui.empty({ title: '还没有图片', text: '选择或拖入图片后会显示在这里。' }));
        return;
      }
      const okN = S.items.filter((it) => it.status === 'done').length;
      const skipN = S.items.filter((it) => it.status === 'skipped').length;
      const errN = S.items.filter((it) => it.status === 'error').length;
      if (okN + skipN + errN > 0) {
        const ready = S.items.filter((it) => it.outBlob).length;
        listBox.append(el('div', { class: 'row row--between section' }, [
          el('span', { class: 'row' }, [
            ui.badge(`成功 ${okN}`, 'ok'),
            skipN ? ui.badge(`无需压缩 ${skipN}`, 'muted') : null,
            errN ? ui.badge(`失败 ${errN}`, 'err') : null,
          ]),
          ready >= 2 ? zipBtn : null,
        ]));
      }
      const ul = el('ul', { class: 'compress-list' }, S.items.map(renderItem));
      listBox.append(ul);
    }

    function renderItem(it) {
      const metaBits = [it.ext.toUpperCase()];
      if (it.width && it.height) metaBits.push(`${it.width}×${it.height}`);
      metaBits.push(fmtBytes(it.size));
      const statusKids = [];
      if (it.status === 'pending') {
        statusKids.push(el('span', { class: 'muted', text: '待压缩' }));
      } else if (it.status === 'running') {
        statusKids.push(el('span', { class: 'muted', text: '压缩中…' }));
      } else if (it.status === 'skipped') {
        statusKids.push(ui.badge('无需压缩', 'muted'), el('span', { class: 'muted', text: '原图已小于目标大小' }));
      } else if (it.status === 'done') {
        const saved = it.size > 0 ? Math.max(0, Math.round((1 - it.outSize / it.size) * 100)) : 0;
        const detail = [];
        if (it.quality !== null && it.quality !== undefined) detail.push(`质量 ${Math.round(it.quality * 100)}`);
        if (it.scale && it.scale < 0.995) detail.push(`缩到 ${Math.round(it.scale * 100)}%`);
        if (it.outWidth && it.outHeight && (it.outWidth !== it.width || it.outHeight !== it.height)) detail.push(`${it.outWidth}×${it.outHeight}`);
        statusKids.push(
          ui.badge(`已压缩 ${fmtBytes(it.outSize)}`, 'ok'),
          el('span', { class: 'muted', text: `省 ${saved}%${detail.length ? ' · ' + detail.join(' · ') : ''}` }),
        );
      } else if (it.status === 'error') {
        statusKids.push(ui.badge('失败', 'err'), el('span', { class: 'compress-err', text: it.error || '压缩失败' }));
      }
      return el('li', { class: 'compress-item' }, [
        el('img', { class: 'compress-thumb', src: it.url, alt: '' }),
        el('div', { class: 'compress-info' }, [
          el('div', { class: 'compress-name', title: it.name, text: it.name }),
          el('div', { class: 'compress-meta muted', text: metaBits.join(' · ') }),
          el('div', { class: 'compress-status' }, statusKids),
        ]),
        el('div', { class: 'compress-actions' }, [
          ui.button({ label: '下载', sm: true, disabled: !it.outBlob, onClick: () => downloadItem(it) }),
          ui.button({ label: '移除', sm: true, disabled: S.running, onClick: () => removeItem(it) }),
        ]),
      ]);
    }

    function updateControls() {
      const hasItems = S.items.length > 0;
      ui.setButton(startBtn, {
        label: S.running ? '压缩中…' : '开始压缩',
        disabled: S.running || !hasItems,
        kind: (!S.running && hasItems) ? 'primary' : '',
      });
      cancelBtn.hidden = !S.running;
      cancelBtn.disabled = !S.running;
      clearBtn.disabled = S.running || !hasItems;
      targetInput.disabled = S.running;
      const ready = S.items.filter((it) => it.outBlob).length;
      ui.setButton(zipBtn, { label: '下载全部（ZIP）', disabled: S.running || ready < 2 });
      progressNode.textContent = S.progress;
    }

    // —— 数据 ——
    function addFiles(fileList) {
      const files = Array.from(fileList || []);
      if (!files.length) return;
      if (S.running) { ui.toast('warn', '正在压缩中，请等待结束或取消后再添加'); return; }
      let skipped = 0;
      let added = 0;
      for (const file of files) {
        const ext = extOf(file.name);
        if (!ACCEPT_EXT.has(ext)) { skipped += 1; continue; }
        if (S.items.some((it) => it.file.name === file.name && it.size === file.size && it.file.lastModified === file.lastModified)) continue;
        const it = {
          id: ++uid, file, name: file.name, ext, kind: ext === 'gif' ? 'gif' : 'static',
          size: file.size, width: 0, height: 0, url: URL.createObjectURL(file),
          status: 'pending', outBlob: null, outSize: 0, outName: '', outUrl: null,
          outWidth: 0, outHeight: 0, quality: null, scale: 1, error: '',
        };
        S.items.push(it);
        added += 1;
        probeDimensions(it);
      }
      if (skipped) ui.toast('warn', `已跳过 ${skipped} 个不支持的文件（仅支持 JPG / PNG / WebP / GIF）`);
      if (added) { S.progress = ''; renderList(); updateControls(); }
    }

    async function probeDimensions(it) {
      try {
        const d = it.kind === 'gif' ? await readGifDims(it.file) : await (async () => {
          const src = await loadImageSource(it.file);
          try { return { width: src.width, height: src.height }; } finally { src.close(); }
        })();
        if (destroyed) return;
        it.width = d.width || 0;
        it.height = d.height || 0;
        renderList();
      } catch { /* 尺寸读不到不影响后续压缩时的报错 */ }
    }

    function resetItemResult(it) {
      if (it.outUrl) { URL.revokeObjectURL(it.outUrl); it.outUrl = null; }
      it.status = 'pending';
      it.error = '';
      it.outBlob = null;
      it.outSize = 0;
      it.outName = '';
      it.outWidth = 0;
      it.outHeight = 0;
      it.quality = null;
      it.scale = 1;
    }

    function setResult(it, blob, name, extra = {}) {
      if (it.outUrl) URL.revokeObjectURL(it.outUrl);
      it.outBlob = blob;
      it.outSize = blob.size;
      it.outName = name;
      it.outUrl = URL.createObjectURL(blob);
      it.outWidth = extra.width || it.width || 0;
      it.outHeight = extra.height || it.height || 0;
      it.quality = extra.quality === undefined ? null : extra.quality;
      it.scale = extra.scale || 1;
    }

    function removeItem(it) {
      if (S.running) return;
      const i = S.items.indexOf(it);
      if (i < 0) return;
      S.items.splice(i, 1);
      try { URL.revokeObjectURL(it.url); } catch { /* ignore */ }
      if (it.outUrl) { try { URL.revokeObjectURL(it.outUrl); } catch { /* ignore */ } }
      renderList();
      updateControls();
    }

    function clearAll() {
      if (S.running || !S.items.length) return;
      for (const it of S.items) {
        try { URL.revokeObjectURL(it.url); } catch { /* ignore */ }
        if (it.outUrl) { try { URL.revokeObjectURL(it.outUrl); } catch { /* ignore */ } }
      }
      S.items = [];
      S.progress = '';
      renderList();
      updateControls();
    }

    // —— 压缩 ——
    async function compressStaticItem(it, targetBytes) {
      const mime = it.ext === 'png' ? 'image/png' : it.ext === 'webp' ? 'image/webp' : 'image/jpeg';
      const src = await loadImageSource(it.file);
      try {
        const res = await encodeToTarget(src, mime, targetBytes, () => S.cancel || destroyed);
        const ext = it.ext === 'jpeg' ? 'jpeg' : it.ext;
        setResult(it, res.blob, `${baseName(it.name)}_compressed.${ext}`, {
          width: res.width, height: res.height, quality: res.quality, scale: res.scale,
        });
      } finally {
        src.close();
      }
    }

    async function compressGifItem(it, targetBytes) {
      if (it.size > GIF_MAX_BYTES) throw new Error('GIF 文件过大（单文件上限 50 MB）');
      const ctrl = new AbortController();
      S.abort = ctrl;
      try {
        let res;
        try {
          res = await fetch(`/api/compress/gif?target=${targetBytes}`, {
            method: 'POST',
            headers: { 'Content-Type': 'image/gif' },
            body: it.file,
            signal: ctrl.signal,
          });
        } catch (err) {
          if (err && err.name === 'AbortError') throw err;
          throw new Error('无法连接 MacKit 服务');
        }
        if (!res.ok) {
          let msg = `GIF 压缩失败（HTTP ${res.status}）`;
          try {
            const j = await res.json();
            if (j && j.error && j.error.message) msg = j.error.message;
          } catch { /* ignore */ }
          throw new Error(msg);
        }
        const blob = await res.blob();
        const w = Number(res.headers.get('X-Mackit-Output-Width')) || 0;
        const h = Number(res.headers.get('X-Mackit-Output-Height')) || 0;
        setResult(it, blob, `${baseName(it.name)}_compressed.gif`, { width: w, height: h });
      } finally {
        if (S.abort === ctrl) S.abort = null;
      }
    }

    async function startCompress() {
      if (S.running) return;
      if (!S.items.length) { ui.toast('warn', '请先选择图片'); return; }
      const mb = Number(targetInput.value);
      if (!Number.isFinite(mb) || mb <= 0) { ui.toast('warn', '目标大小需为大于 0 的数字'); targetInput.focus(); return; }
      if (mb > TARGET_MB_MAX) { ui.toast('warn', `目标大小上限为 ${TARGET_MB_MAX} MB`); targetInput.focus(); return; }
      const targetBytes = Math.floor(mb * MB);

      S.running = true;
      S.cancel = false;
      S.abort = null;
      for (const it of S.items) resetItemResult(it);
      updateControls();
      renderList();

      let ok = 0;
      let skipped = 0;
      let failed = 0;
      const total = S.items.length;
      for (let i = 0; i < total; i += 1) {
        if (S.cancel || destroyed) break;
        const it = S.items[i];
        S.progress = `正在压缩 ${i + 1} / ${total}：${it.name}`;
        if (it.size <= targetBytes) {
          it.status = 'skipped';
          setResult(it, it.file, it.name);
          skipped += 1;
          updateControls();
          renderList();
          continue;
        }
        it.status = 'running';
        updateControls();
        renderList();
        try {
          if (it.kind === 'gif') await compressGifItem(it, targetBytes);
          else await compressStaticItem(it, targetBytes);
          if (!it.outBlob) throw new Error('未能生成压缩结果');
          if (it.outBlob.size > targetBytes) throw new Error('未能压缩到目标大小以内');
          it.status = 'done';
          ok += 1;
        } catch (err) {
          if ((S.cancel || destroyed) && err && err.name === 'AbortError') {
            it.status = 'pending';
            it.error = '';
          } else {
            it.status = 'error';
            it.error = (err && err.message) || String(err);
            failed += 1;
          }
        }
        renderList();
      }

      const cancelled = S.cancel && !destroyed;
      S.running = false;
      S.cancel = false;
      S.abort = null;
      S.progress = '';
      if (!destroyed) { updateControls(); renderList(); }
      if (cancelled) ui.toast('warn', '已取消压缩，未完成的图片保持待压缩状态');
      else if (!destroyed) {
        if (failed) ui.toast(failed === total ? 'err' : 'warn', `压缩完成：成功 ${ok}，无需压缩 ${skipped}，失败 ${failed}`);
        else ui.toast('ok', `压缩完成：${ok + skipped} 张全部 ≤ ${mb} MB`);
      }
    }

    function cancelCompress() {
      if (!S.running) return;
      S.cancel = true;
      if (S.abort) { try { S.abort.abort(); } catch { /* ignore */ } }
    }

    // —— 下载 ——
    function downloadItem(it) {
      if (!it.outBlob) { ui.toast('warn', '还没有压缩结果'); return; }
      if (!it.outUrl) it.outUrl = URL.createObjectURL(it.outBlob);
      const a = el('a', { href: it.outUrl, download: it.outName || it.name });
      document.body.append(a);
      a.click();
      a.remove();
    }

    function triggerDownload(blob, name) {
      const url = URL.createObjectURL(blob);
      const a = el('a', { href: url, download: name });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => { try { URL.revokeObjectURL(url); } catch { /* ignore */ } }, 60_000);
    }

    async function downloadAllZip() {
      const items = S.items.filter((it) => it.outBlob);
      if (!items.length) { ui.toast('warn', '还没有可下载的压缩结果'); return; }
      ui.setButton(zipBtn, { label: '打包中…', disabled: true });
      try {
        const used = new Set();
        const entries = [];
        for (const it of items) {
          let name = it.outName || `${baseName(it.name)}_compressed.${it.ext}`;
          const dot = name.lastIndexOf('.');
          const stem = dot > 0 ? name.slice(0, dot) : name;
          const suffix = dot > 0 ? name.slice(dot) : '';
          let n = 1;
          while (used.has(name)) { name = `${stem}_${n}${suffix}`; n += 1; }
          used.add(name);
          entries.push({ name, blob: it.outBlob });
        }
        const zip = await makeZip(entries);
        triggerDownload(zip, `compressed_${Number(targetInput.value) || ''}MB.zip`);
        ui.toast('ok', `已打包 ${entries.length} 张图片`);
      } catch (err) {
        ui.toast('err', `打包失败：${(err && err.message) || err}`);
      } finally {
        updateControls();
      }
    }

    // —— 启动 / 清理 ——
    updateControls();
    renderList();

    async function checkGifsicle(showToast) {
      gifLamp.className = 'light';
      gifLamp.title = '检测中';
      gifStatusText.title = '';
      gifStatusText.textContent = 'gifsicle 检测中…';
      try {
        const d = await api('GET', '/api/compress/status');
        if (destroyed) return;
        const g = d && d.gifsicle ? d.gifsicle : null;
        S.gifsicleOk = !!(g && g.available);
        if (S.gifsicleOk) {
          gifLamp.className = 'light light--ok';
          gifLamp.title = '已检测到';
          gifStatusText.title = g.path ? `路径：${g.path}` : '已检测到 gifsicle';
          gifStatusText.textContent = 'gifsicle 已检测到';
          if (showToast) ui.toast('ok', '已检测到 gifsicle');
        } else {
          gifLamp.className = 'light light--error';
          gifLamp.title = '未检测到';
          gifStatusText.title = 'GIF 动图无法压缩；在终端执行 brew install gifsicle 后点「重新检测」';
          gifStatusText.textContent = 'gifsicle 未检测到';
          if (showToast) ui.toast('warn', '未检测到 gifsicle');
        }
      } catch (err) {
        if (destroyed) return;
        S.gifsicleOk = false;
        gifLamp.className = 'light light--error';
        gifLamp.title = '检测失败';
        gifStatusText.title = (err && err.message) || '';
        gifStatusText.textContent = 'gifsicle 检测失败';
        if (showToast) ui.toast('err', '检测 gifsicle 失败');
      }
    }
    checkGifsicle(false);

    cleanupFn = () => {
      destroyed = true;
      if (S.abort) { try { S.abort.abort(); } catch { /* ignore */ } }
      for (const it of S.items) {
        try { URL.revokeObjectURL(it.url); } catch { /* ignore */ }
        if (it.outUrl) { try { URL.revokeObjectURL(it.outUrl); } catch { /* ignore */ } }
      }
      S.items = [];
    };
  },

  unmount() {
    if (cleanupFn) { try { cleanupFn(); } catch { /* ignore */ } cleanupFn = null; }
  },
};

export { makeZip };
