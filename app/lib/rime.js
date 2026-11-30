// MacKit · Rime 输入法管家（后端模块）

import fs from 'node:fs';
import path from 'node:path';
import * as paths from './paths.js';
import * as exec from './exec.js';
import { parseRimeAppearance } from './rime-appearance.js';

const { ERR, AppError } = exec;

/** 联网安装类超时（下载动辄几百 MB） */
const NET_TIMEOUT = 1_800_000;

/** 兜底皮肤 id 表：squirrel.yaml 解析不出来（未部署 / 文件缺失）时用它撑住界面 */
const SKIN_IDS = Object.freeze([
  'purity_of_form_custom', 'native', 'aqua', 'azure', 'luna',
  'ink', 'lost_temple', 'dark_temple', 'psionics', 'purity_of_form',
  'purity_of_essence', 'starcraft', 'google', 'solarized_rock',
  'clean_white', 'apathy', 'dust', 'mojave_dark', 'solarized_light',
  'solarized_dark', 'retro_green', 'retro_orange',
]);
// 兜底皮肤名称（顺序与 SKIN_IDS 严格一一对应），仅在解析不到 yaml `name:` 时使用。
const SKIN_NAMES = Object.freeze([
  '純粹的形式／Purity of Form Custom', '系統配色', '碧水／Aqua', '青天／Azure',
  '明月／Luna', '墨池／Ink', '孤寺／Lost Temple', '暗堂／Dark Temple',
  '幽能／Psionics', '純粹的形式／Purity of Form', '純粹的本質／Purity of Essence',
  '星際我爭霸／StarCraft', '谷歌／Google', '曬經石／Solarized Rock',
  '简约白／Clean White', '冷漠／Apathy', '浮尘／Dust', '沙漠夜／Mojave Dark',
  '曬經・日／Solarized Light', '曬經・月／Solarized Dark', '綠色熒光屏', '琥珀色熒光屏',
]);

/** 4 种布局 */
const LAYOUTS = Object.freeze([
  { index: 1, layout: 'stacked', orientation: 'horizontal', label: '竖向候选 + 水平文字（默认）' },
  { index: 2, layout: 'linear', orientation: 'horizontal', label: '横向候选 + 水平文字' },
  { index: 3, layout: 'stacked', orientation: 'vertical', label: '竖向候选 + 垂直文字' },
  { index: 4, layout: 'linear', orientation: 'vertical', label: '横向候选 + 垂直文字' },
]);

// 关心的颜色字段 → SkinColors 键。
const COLOR_FIELDS = Object.freeze({
  back_color: 'back',
  border_color: 'border',
  text_color: 'text',
  hilited_text_color: 'hilitedText',
  candidate_text_color: 'candidateText',
  hilited_candidate_text_color: 'hilitedCandidateText',
  hilited_back_color: 'hilitedBack',
  hilited_candidate_back_color: 'hilitedCandidateBack',
  comment_text_color: 'comment',
  hilited_comment_text_color: 'hilitedComment',
  label_color: 'label',
  candidate_label_color: 'candidateLabel',
  hilited_candidate_label_color: 'hilitedCandidateLabel',
});

// 非颜色字段 → meta 键。预览要「像」，光有颜色不够：
const META_FIELDS = Object.freeze({
  corner_radius: 'cornerRadius',
  border_height: 'borderHeight',
  border_width: 'borderWidth',
  font_point: 'fontPoint',
  label_font_point: 'labelFontPoint',
  font_face: 'fontFace',
  candidate_format: 'candidateFormat',
  candidate_list_layout: 'candidateListLayout',
  inline_preedit: 'inlinePreedit',
});
/** meta 里按数字解析的键（其余按字符串 / 布尔） */
const NUMERIC_META = new Set(['cornerRadius', 'borderHeight', 'borderWidth', 'fontPoint', 'labelFontPoint']);

const readTextSafe = paths.readTextSafe;
const writeTextSafe = paths.writeText;
function escapeRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

// 读取一个「即将被整份覆盖」的配置文件。
function readBeforeOverwrite(p) {
  const text = readTextSafe(p);
  if (text !== null) return text;
  if (!paths.exists(p)) return '';
  throw new AppError(ERR.IO_ERROR, `无法读取 ${p}，已中止以免覆盖你的配置`,
    '请检查该文件权限或属主（例如是否被 root 创建），或改用「保留原样」手动添加');
}

/** 剥离值两侧引号并 trim。 */
function unquote(s) {
  let v = String(s == null ? '' : s).trim();
  if (v.length >= 2 && ((v[0] === '"' && v.endsWith('"')) || (v[0] === "'" && v.endsWith("'")))) {
    v = v.slice(1, -1);
  }
  return v.trim();
}

// 剥离行内注释：只删除「行内空白 + #」起的尾部注释，保留作为颜色字面量前缀的 `#`。
function stripInlineComment(v) {
  return String(v == null ? '' : v).replace(/\s#.*$/, '').trim();
}

// 归一化一个颜色字面量。
/** Rime 的 BBGGRR 片段 → CSS 的 #RRGGBB（两边字节序相反）。 */
const bgrToHex = (chunk) => `#${chunk.slice(4, 6)}${chunk.slice(2, 4)}${chunk.slice(0, 2)}`.toUpperCase();

function normalizeColor(raw) {
  const INVALID = { hex: '#CCCCCC', alpha: 1, valid: false };
  if (raw === null || raw === undefined) return { ...INVALID };
  const s = unquote(stripInlineComment(raw));
  if (!s) return { ...INVALID };
  let digits = null;
  let m = /^0x([0-9a-fA-F]+)$/.exec(s);
  if (m) digits = m[1];
  if (digits === null) { m = /^#([0-9a-fA-F]+)$/.exec(s); if (m) digits = m[1]; }
  if (digits === null) { m = /^([0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.exec(s); if (m) digits = m[1]; }
  if (digits === null) return { ...INVALID };

  if (digits.length === 6) return { hex: bgrToHex(digits), alpha: 1, valid: true };
  if (digits.length === 8) {
    const alpha = Math.round((Number.parseInt(digits.slice(0, 2), 16) / 255) * 1000) / 1000;
    return { hex: bgrToHex(digits.slice(2)), alpha, valid: true };
  }
  return { ...INVALID };
}

// 解析 squirrel.yaml 的 `preset_color_schemes:` 段，得到 id → { colors, meta }。
function parseSquirrelSchemes(text) {
  const map = new Map();
  const lines = String(text == null ? '' : text).split(/\r?\n/);
  let inSchemes = false;
  let cur = null;

  const flush = () => {
    if (!cur) return;
    map.set(cur.id, {
      colors: resolveColors(cur.raw),
      meta: resolveMeta(cur.metaRaw),
      name: unquote(cur.nameRaw || ''),
    });
    cur = null;
  };

  for (const raw of lines) {
    const line = raw.replace(/\r$/, '');
    if (!inSchemes) {
      if (/^\s*preset_color_schemes\s*:/.test(line)) inSchemes = true;
      continue;
    }
    const trimmed = line.trim();
    if (trimmed === '') continue;
    if (/^\s*#/.test(line)) continue;                 // 跳过整行注释（如 `  # 对 purity...`）
    if (!/^\s/.test(line)) { flush(); break; }        // 回到顶层 → 段落结束

    const mField = /^ {4,}([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/.exec(line);
    if (mField) { if (cur) applyField(cur, mField[1], mField[2]); continue; }
    const mScheme = /^ {2}([A-Za-z0-9_]+):/.exec(line);
    if (mScheme) { flush(); cur = { id: mScheme[1], raw: {}, metaRaw: {}, nameRaw: '' }; continue; }
  }
  flush();
  return map;
}

/** 把一个字段写入当前方案（颜色 / meta / name 分开存）。 */
function applyField(cur, key, rawValue) {
  const value = stripInlineComment(rawValue);
  if (Object.prototype.hasOwnProperty.call(COLOR_FIELDS, key)) { cur.raw[key] = value; return; }
  if (Object.prototype.hasOwnProperty.call(META_FIELDS, key)) { cur.metaRaw[key] = value; return; }
  // name 决定列表里显示什么：自定义皮肤（如 purity_of_form_custom）只有 yaml 里那份名字
  if (key === 'name') cur.nameRaw = value;
}

// 解析顶层 `style:` 段里的 2 空格子键（全局默认值）。
function parseStyleFields(text) {
  const out = {};
  let inStyle = false;
  for (const raw of String(text == null ? '' : text).split(/\r?\n/)) {
    const line = raw.replace(/\r$/, '');
    if (!inStyle) {
      if (/^style\s*:/.test(line)) inStyle = true;
      continue;
    }
    if (!/^\s+\S/.test(line)) { if (/^\S/.test(line) && line.trim() !== '') break; continue; }
    if (/^\s*#/.test(line)) continue;
    const m = /^\s{2}([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(line);
    if (m) out[m[1]] = stripInlineComment(m[2]);
  }
  return out;
}

/** 由原始字段字典解析出 SkinColors（无任何有效色值则返回 null）。 */
function resolveColors(raw) {
  const out = {};
  for (const [field, key] of Object.entries(COLOR_FIELDS)) {
    if (raw[field] === undefined || raw[field] === '') continue;
    const c = normalizeColor(raw[field]);
    if (c.valid) out[key] = c;   // 无效字面量不写入，留给前端按区域回退
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** 解析非颜色字段（圆角 / 字号 / 编号格式 / 排列）。缺省值交给前端决定。 */
function resolveMeta(metaRaw) {
  const out = {};
  for (const [field, key] of Object.entries(META_FIELDS)) {
    if (metaRaw[field] === undefined) continue;
    const value = unquote(stripInlineComment(metaRaw[field]));
    if (value === '') continue;
    if (NUMERIC_META.has(key)) {
      const n = Number.parseFloat(value);
      if (Number.isFinite(n) && n >= 0) out[key] = n;
    } else if (key === 'inlinePreedit') {
      out[key] = /^(true|1|yes|on)$/i.test(value);
    } else if (key === 'candidateFormat') {
      // YAML 里的 \u2005（窄空格）在裸字符串里是字面量，转回真字符，前端才判断得对
      out[key] = value.replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCodePoint(Number.parseInt(h, 16)));
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** 内置名称表查名字（解析不到 name 时用）。 */
function builtinName(id) {
  const i = SKIN_IDS.indexOf(id);
  return i >= 0 ? SKIN_NAMES[i] : id;
}

// 读取皮肤列表（兜底链：**build/squirrel.yaml → squirrel.yaml → 内置 22 款**），**永不抛错**。
function readSkins() {
  const pick = (file) => {
    const text = readTextSafe(file);
    return text === null ? null : text;
  };
  let text = pick(paths.RIME_BUILD_SQUIRREL);
  let source = 'build';
  if (text === null) { text = pick(paths.RIME_SQUIRREL); source = 'squirrel'; }

  const parsed = text === null ? new Map() : parseSquirrelSchemes(text);
  const globalMeta = text === null ? {} : resolveMeta(parseStyleFields(text));

  if (parsed.size === 0) {
    return {
      schemes: SKIN_IDS.map((id, i) => ({
        id, name: SKIN_NAMES[i], colors: null, meta: globalMeta, hasColors: false,
      })),
      source: text === null ? 'degraded' : source,
    };
  }

  const schemes = [...parsed.entries()].map(([id, hit]) => ({
    id,
    name: hit.name || builtinName(id),
    colors: hit.colors,
    // 皮肤自己写的覆盖全局（与 Squirrel 的继承语义一致）
    meta: { ...globalMeta, ...hit.meta },
    hasColors: !!hit.colors,
  }));
  return { schemes, source };
}

// 在 `parent:` **嵌套块**里落地 `parent/child` 键：
function patchYamlNested(lines, key, value) {
  const segs = String(key).split('/');
  if (segs.length !== 2) return null;
  const [parent, child] = segs;
  const parentRe = new RegExp(`^(\\s*)${escapeRe(parent)}\\s*:`);
  const childRe = new RegExp(`^(\\s*)${escapeRe(child)}\\s*:`);
  for (let i = 0; i < lines.length; i += 1) {
    const pm = parentRe.exec(lines[i]);
    if (!pm) continue;
    const baseLen = pm[1].length;
    let insertAt = -1;
    let insertIndent = ' '.repeat(baseLen + 2);
    for (let j = i + 1; j < lines.length; j += 1) {
      const line = lines[j];
      if (line.trim() === '') continue;
      const ind = /^\s*/.exec(line)[0];
      if (ind.length <= baseLen) break;                 // 回到同级 / 更浅 → 该块结束
      const cm = childRe.exec(line);
      if (cm) {
        lines[j] = `${cm[1]}${child}: ${value}${trailingYamlComment(line)}`;
        return lines;
      }
      insertAt = j + 1;                                  // 记住块内最后一个子键之后
      insertIndent = ind;
    }
    lines.splice(insertAt >= 0 ? insertAt : i + 1, 0, `${insertIndent}${child}: ${value}`);
    return lines;
  }
  return null;
}

// patch_yaml：命中 `^\s*<key>:` 则原地替换该行值（保留行尾注释），
function patchYaml(text, key, value) {
  let lines = String(text == null ? '' : text).split('\n');
  if (lines.length === 1 && lines[0] === '') lines = []; // 空文件：不留前导空行
  const re = new RegExp(`^(\\s*)${escapeRe(key)}:`);
  for (let i = 0; i < lines.length; i += 1) {
    if (!re.test(lines[i])) continue;
    lines[i] = `${re.exec(lines[i])[1]}${key}: ${value}${trailingYamlComment(lines[i])}`;
    return lines.join('\n');
  }
  const nested = patchYamlNested(lines, key, value);
  if (nested) return nested.join('\n');
  const patchIdx = findPatchLine(lines);   // 与 mergeGrammarPatch 共用同一套「什么算 patch 行」的判定
  if (patchIdx < 0) { lines.push('patch:', `  ${key}: ${value}`); return lines.join('\n'); }
  lines.splice(patchIdx + 1, 0, `  ${key}: ${value}`);
  return lines.join('\n');
}

/** 读取当前外观（skin / layout / orientation）。 */
function readCurrentAppearance() {
  // 与 /api/rime/status 的状态卡同源（lib/rime-appearance.js，跳过注释行）
  return parseRimeAppearance(readTextSafe(paths.RIME_CUSTOM));
}

// 从 YAML 文本中解析第一个 `- schema: X` 列表项（纯函数）。
function parseFirstSchema(text) {
  const m = /^[ \t]*-[ \t]*schema:[ \t]*["']?([\w-]+)/m.exec(String(text == null ? '' : text));
  return m ? m[1] : null;
}

/** 当前生效的输入方案：build/default.yaml 优先 → default.custom.yaml → 回退 wanxiang。 */
function readCurrentSchema() {
  return parseFirstSchema(readTextSafe(paths.RIME_BUILD_DEFAULT))
      || parseFirstSchema(readTextSafe(paths.RIME_DEFAULT_CUSTOM))
      || 'wanxiang';
}

// 扫描 Rime 目录下已安装的语法模型（*.gram），按文件名排序。
function readGrammarModels() {
  try {
    return fs.readdirSync(paths.RIME_DIR)
      .filter((f) => f.endsWith('.gram'))
      .map((f) => {
        let size = 0;
        try { size = fs.statSync(paths.RIME_DIR + '/' + f).size; } catch { /* 文件刚被删等，忽略 */ }
        return { name: f, size };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

// 联网执行（统一超时与逐行日志）。
function runNet(ctx, desc, bin, args, extra = {}) {
  return exec.runLogged(ctx, desc, bin, args, { timeoutMs: NET_TIMEOUT, ...extra });
}

// —— 运行环境：Squirrel（鼠须管）本体 ——
// 万象的处理器 / 翻译器 / 滤镜几乎全是 lua，所以只判「装没装」不够：
// 老版本不带 librime-lua，文件铺进去也只会部署失败或静默不生效。
const SQUIRREL_DOWNLOAD = 'https://rime.im/download';
/** 安装与启用分两句：装完不注销，输入法列表里根本不会出现它，这一步最容易漏 */
const SQUIRREL_INSTALL_STEP = `先安装：brew install --cask squirrel-app，或从 ${SQUIRREL_DOWNLOAD} 下载`;
const SQUIRREL_ENABLE_STEP = '首次装完必须注销或重启一次，再到「系统设置 → 键盘 → 输入法」添加「鼠须管」';

/** Squirrel 是否已安装（看可执行文件）。 */
const squirrelInstalled = () => paths.exists(paths.SQUIRREL_BIN);
/** 该版本是否带 lua 扩展：true / false / null（插件目录都没有 = 判断不了，不拦）。 */
function squirrelLuaState() {
  if (!paths.exists(paths.SQUIRREL_PLUGINS)) return null;
  return paths.exists(paths.SQUIRREL_LUA);
}

/** 读 Squirrel 版本：官方 pkg（1.1.2）只填 CFBundleVersion，CFBundleShortVersionString 缺失，故按序兜底。读不到 → null。 */
function squirrelVersion() {
  const text = readTextSafe(paths.SQUIRREL_PLIST);
  if (text === null) return null;
  const pick = (k) => {
    const m = new RegExp(`<key>${k}</key>\\s*<string>([^<]+)</string>`).exec(text);
    return m ? m[1].trim() : null;
  };
  return pick('CFBundleShortVersionString') || pick('CFBundleVersion');
}

/** 安装万象前的硬前置：Squirrel 必须在位、且带 lua。缺一样铺进 Rime 目录都不会生效。 */
function requireSquirrel(ctx) {
  if (!squirrelInstalled()) {
    throw new AppError(ERR.ENV_MISSING, '未安装鼠须管（Squirrel）',
      `万象拼音需要由鼠须管加载。${SQUIRREL_INSTALL_STEP}；${SQUIRREL_ENABLE_STEP}，再回来安装万象。`);
  }
  if (squirrelLuaState() === false) {
    throw new AppError(ERR.ENV_MISSING, '当前鼠须管不带 lua 扩展',
      '万象的处理器全部依赖 librime-lua，请升级到较新版本的鼠须管（0.16 或更新）后重试：'
      + SQUIRREL_DOWNLOAD);
  }
  const ver = squirrelVersion();
  ctx.log('ok', `鼠须管${ver ? ` ${ver}` : ''}（已带 lua 扩展）`);
  // 文件在 ≠ 已启用：装完没注销过的话，输入法列表里还看不到它
  ctx.log('info', `若系统输入法里还没有它：${SQUIRREL_ENABLE_STEP}`);
}

/** deploy_rime：存在可执行则 `Squirrel --reload`，否则提示手动重新部署。 */
export async function deployRime(ctx) {
  if (!squirrelInstalled()) {
    ctx.log('warn', '未找到 Squirrel 可执行文件，请手动重新部署（点击菜单栏「重新部署」）');
    return;
  }
  const res = await ctx.exec.run(paths.SQUIRREL_BIN, ['--reload'], { timeoutMs: 60_000 });
  if (res.code === 0) ctx.log('ok', '重新部署完成');
  else ctx.log('warn', `重新部署命令返回码 ${res.code}，如未生效请手动重新部署`);
}

/** 从 params 解析外观选择（skin 为空串=跳过；layout 非 1-4=跳过）。 */
function pickAppearance(params) {
  const skin = String(params.skin == null ? '' : params.skin).trim();
  // skin 会被 patchYaml 直接拼进 YAML 的**值位**（`style/color_scheme: <skin>`），
  if (skin) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(skin)) throw new AppError(ERR.PARSE_FAILED, `无效皮肤名：${skin}`);
    if (!readSkins().schemes.some((s) => s.id === skin)) throw new AppError(ERR.PARSE_FAILED, `未知皮肤：${skin}`);
  }
  const layoutDef = LAYOUTS.find((l) => l.index === Number.parseInt(String(params.layout == null ? '' : params.layout), 10)) || null;
  return { skin, layoutDef };
}

// 写入外观配置（patch → 落盘），apply_appearance 专用。
function writeAppearanceConfig(ctx, skin, layoutDef) {
  if (!paths.exists(paths.RIME_DIR)) throw new AppError(ERR.NOT_FOUND, `Rime 目录不存在：${paths.RIME_DIR}`);
  let text = readBeforeOverwrite(paths.RIME_CUSTOM);
  if (skin) {
    text = patchYaml(text, 'style/color_scheme', skin);
    text = patchYaml(text, 'style/color_scheme_dark', skin);
    ctx.log('info', `皮肤 → ${skin}（含暗色保持一致）`);
  }
  if (layoutDef) {
    text = patchYaml(text, 'style/candidate_list_layout', layoutDef.layout);
    text = patchYaml(text, 'style/text_orientation', layoutDef.orientation);
    ctx.log('info', `布局 → ${layoutDef.layout} / ${layoutDef.orientation}（${layoutDef.label}）`);
  }
  writeTextSafe(paths.RIME_CUSTOM, text);
  ctx.log('ok', '外观配置已更新');
}

// —— 万象语法模型：独立共享文件（下载一次即可，万象方案自己声明了 grammar）——
const GRAMMAR_MODEL_NAME = 'wanxiang-lts-zh-hans.gram';
// 万象的两个仓库很容易搞混，写清楚：
const GRAMMAR_REPO = 'amzxyz/rime-wanxiang-data';
const GRAMMAR_MODEL_URL = `https://github.com/${GRAMMAR_REPO}/releases/download/LTS/${GRAMMAR_MODEL_NAME}`;
const GRAMMAR_RELEASE_API = `https://api.github.com/repos/${GRAMMAR_REPO}/releases/tags/LTS`;
function grammarModelPath() { return paths.RIME_DIR + '/' + GRAMMAR_MODEL_NAME; }

/** 安装 / 更新万象模型步骤：直接从 RIME-LMDG 官方 release 下载，不碰任何方案配置。 */
function grammarDownloadStep() {
  return {
    id: 'download', title: `下载万象模型（${GRAMMAR_MODEL_NAME}，约 400MB）`, timeoutMs: NET_TIMEOUT,
    run: async (ctx) => {
      const target = grammarModelPath();
      const tmp = target + '.download';
      fs.mkdirSync(paths.RIME_DIR, { recursive: true });   // 全新机器还没有 Rime 目录
      let moved = false;
      try {
        ctx.log('info', `开始下载：${GRAMMAR_MODEL_URL}`);
        try {
          await runNet(ctx, '下载万象模型', 'curl',
            ['-fsSL', '--retry', '2', '--max-time', '1700', '-o', tmp, GRAMMAR_MODEL_URL],
            { timeoutMs: NET_TIMEOUT });
        } catch (err) {
          // 归成 NET_UNREACHABLE（而不是 CMD_FAILED）：界面按它提示「检查网络 / 代理」
          throw new AppError(ERR.NET_UNREACHABLE, '万象模型下载失败，可稍后重试', err && err.detail);
        }
        // 常驻进程 rename 可能被 macOS 拒（EPERM，见 store.js writeJsonSafe 同款注释）→ 降级复制
        try {
          fs.renameSync(tmp, target);
        } catch (err) {
          if (err && err.code === 'EPERM') { fs.copyFileSync(tmp, target); fs.unlinkSync(tmp); }
          else { throw err; }
        }
        moved = true;
        ctx.log('ok', `模型已就位：${target}`);
      } finally {
        // 失败路径（含 runNet 抛出的取消 / 超时 / 代理错误，以及非 EPERM 的 rename 失败）统一回收半成品
        if (!moved) { try { fs.unlinkSync(tmp); } catch { /* 文件可能本就没生成，忽略 */ } }
      }
    },
  };
}

// —— 万象拼音（整包发行版）——
// 与上面的「万象语法模型」是两件事：这里是 amzxyz/rime-wanxiang 的完整方案包
// （方案 + 词库 + lua + opencc）。官方只以 zip 发布，解压进 Rime 用户目录即可。
const WANXIANG_RELEASE_API = 'https://api.github.com/repos/amzxyz/rime-wanxiang/releases/latest';
const WANXIANG_LATEST_PAGE = 'https://github.com/amzxyz/rime-wanxiang/releases/latest';
const WANXIANG_DOWNLOAD_BASE = 'https://github.com/amzxyz/rime-wanxiang/releases/download';
/** 四种官方发行 + 两种双拼辅助码包（都是独立整包，只有主方案 id 不同） */
const WANXIANG_EDITIONS = Object.freeze({
  base: { file: 'rime-wanxiang-base.zip', label: 'Base 完整标准版（全拼 + 双拼，推荐）' },
  lite: { file: 'rime-wanxiang-lite.zip', label: 'Lite 轻量版（裁掉重型 Lua 功能）' },
  pure: { file: 'rime-wanxiang-pure.zip', label: 'Pure 兼容版（不含 Lua，老系统用）' },
  flypy: { file: 'rime-wanxiang-flypy-fuzhu.zip', label: 'Pro 小鹤双拼 + 辅助码' },
  zrm: { file: 'rime-wanxiang-zrm-fuzhu.zip', label: 'Pro 自然码双拼 + 辅助码' },
});
/** 主方案只可能是这几个之一；其余 wanxiang_*（reverse / english / abbrev / mixedcode / phrase）是依赖方案 */
const WANXIANG_SCHEMA_IDS = Object.freeze(['wanxiang', 'wanxiang_pro', 'wanxiang_lite', 'wanxiang_pure']);
const WANXIANG_SCHEMA_NAMES = Object.freeze({
  wanxiang: '万象拼音（Base）',
  wanxiang_pro: '万象拼音（Pro 辅助码）',
  wanxiang_lite: '万象拼音（Lite）',
  wanxiang_pure: '万象拼音（Pure）',
});
/** 安装时绝不覆盖的根级文件：用户补丁、用户词库、已有语法模型、Rime 安装信息 */
const WANXIANG_KEEP_RE = /^(?:user|installation)\.yaml$|\.custom\.yaml$|\.userdb$|\.gram$/;

const wanxiangPath = (name) => path.join(paths.RIME_DIR, name);

/** 本地版本（包内 version.txt，形如 `18.2.1`）。 */
function wanxiangVersion() {
  const t = readTextSafe(wanxiangPath('version.txt'));
  return t ? (t.trim() || null) : null;
}

/** 已安装的万象主方案 id（未安装 → null；只认主方案，不算依赖方案）。 */
function wanxiangInstalledSchema() {
  return WANXIANG_SCHEMA_IDS.find((s) => paths.exists(wanxiangPath(s + '.schema.yaml'))) || null;
}

/** tag `v18.2.1` 与 version.txt `18.2.1` 视为同一版。 */
const normVersion = (v) => String(v == null ? '' : v).trim().replace(/^v/i, '');

/** 拉取上游最新 release（tag + 资产表）。
 *  先走 API；api.github.com 被挡/超时时退到 releases/latest 的 302 跳转取 tag（不吃限流，只少 size/时间）。 */
async function fetchWanxiangRelease() {
  const res = await exec.run('curl',
    ['-fsSL', '--max-time', '30', '-H', 'Accept: application/vnd.github+json', WANXIANG_RELEASE_API],
    { timeoutMs: 45_000 });
  if (res.code === 0) {
    let data = null;
    try { data = JSON.parse(res.stdout); } catch { data = null; }
    const tag = String((data && data.tag_name) || '');
    if (tag) {
      const assets = Array.isArray(data.assets) ? data.assets : [];
      return {
        tag,
        publishedAt: data.published_at || null,
        assetOf: (file) => assets.find((a) => a && a.name === file) || null,
      };
    }
  }
  const head = await exec.run('curl',
    ['-fsSI', '--max-time', '30', WANXIANG_LATEST_PAGE],
    { timeoutMs: 45_000 });
  const m = head.code === 0 ? /location:\s*\S*\/tag\/([^\s\r]+)/i.exec(head.stdout) : null;
  if (!m) {
    throw new AppError(ERR.NET_UNREACHABLE, '拉取万象拼音发布信息失败',
      String((head.stderr || res.stderr || '')).trim().slice(-300));
  }
  const tag = m[1].trim();
  return {
    tag,
    publishedAt: null,
    assetOf: (file) => ({ name: file, size: null, browser_download_url: `${WANXIANG_DOWNLOAD_BASE}/${tag}/${file}` }),
  };
}

/** 把解压出来的整包搬进 Rime 目录：用户补丁 / 用户词库 / 已有模型保留，其余同名文件直接覆盖（不留旧副本）。
 *  包内 custom/ 是官方示例补丁（含双拼 / 辅助码的 speller/algebra），只在根目录还没有同名补丁时铺上去。 */
function copyWanxiangTree(ctx, srcDir) {
  const templates = [];
  let copied = 0;
  let kept = 0;
  let replaced = 0;

  const walk = (rel) => {
    const dir = rel ? path.join(srcDir, rel) : srcDir;
    for (const name of fs.readdirSync(dir)) {
      const r = rel ? `${rel}/${name}` : name;
      const src = path.join(srcDir, r);
      if (fs.statSync(src).isDirectory()) {
        if (r === 'custom') { // 只取其中根级补丁，图片等不落盘
          for (const f of fs.readdirSync(src)) if (f.endsWith('.custom.yaml')) templates.push(f);
          continue;
        }
        fs.mkdirSync(path.join(paths.RIME_DIR, r), { recursive: true });
        walk(r);
        continue;
      }
      const dest = path.join(paths.RIME_DIR, r);
      if (!r.includes('/') && WANXIANG_KEEP_RE.test(r) && paths.exists(dest)) { kept += 1; continue; }
      if (paths.exists(dest)) replaced += 1;
      fs.copyFileSync(src, dest);
      copied += 1;
    }
  };
  walk('');

  for (const f of templates) {
    const dest = wanxiangPath(f);
    if (paths.exists(dest)) { kept += 1; continue; }
    fs.copyFileSync(path.join(srcDir, 'custom', f), dest);
    copied += 1;
  }
  ctx.log('info', `写入 ${copied} 个文件（覆盖 ${replaced} 个旧文件），保留 ${kept} 个用户配置`);
  return { copied, kept, replaced };
}

/** 把一条方案插进 YAML 文本的 `schema_list:` 里。
 *  @returns 新文本；文件里没有 schema_list / 已经列着该方案 → null（调用方据此判断是否要写盘）。
 *  @param atEnd true=插在最后一条之后（不抢默认）；false=插在第一条之前（成为默认方案）。 */
function insertSchemaIntoList(text, schema, atEnd) {
  const listed = new RegExp(`^[ \\t]*-[ \\t]*schema:[ \\t]*["']?${escapeRe(schema)}["']?[ \\t]*(?:#.*)?$`, 'm');
  if (listed.test(text)) return null;
  const lines = String(text).split('\n');
  // 头部可能缩进（default.custom.yaml 里它在 `patch:` 之下），所以不能锚定列 0
  const head = lines.findIndex((l) => /^\s*schema_list\s*:/.test(l));
  if (head < 0) return null;
  const headerIndent = /^\s*/.exec(lines[head])[0].length;
  let first = -1;
  let last = -1;
  let itemIndent = null;
  for (let i = head + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '') continue;
    if (/^\s*/.exec(line)[0].length <= headerIndent) break; // 回到同级 = 出了 schema_list
    const m = /^(\s*)-\s*schema:/.exec(line);
    if (!m) continue;
    if (first < 0) { first = i; itemIndent = m[1]; }
    last = i;
  }
  const newLine = (indent) => `${indent}- schema: ${schema}`;
  if (first < 0) {
    // 空的 schema_list（或者只有注释）→ 直接补一条
    lines.splice(head + 1, 0, newLine(' '.repeat(headerIndent + 2)));
  } else if (atEnd) {
    lines.splice(last + 1, 0, newLine(itemIndent));
  } else {
    lines.splice(first, 0, newLine(itemIndent));
  }
  return lines.join('\n');
}

/** 删掉 schema_list 里指向已不存在文件的条目（换发行版、或以前装过别的方案都会留下这类死条目）。 */
function pruneStaleSchemaLines(text) {
  return String(text).split('\n').filter((line) => {
    const m = /^\s*-\s*schema:\s*["']?([\w-]+)["']?\s*(?:#.*)?$/.exec(line);
    if (!m) return true;
    return paths.exists(wanxiangPath(m[1] + '.schema.yaml'));
  }).join('\n');
}

/** 让万象在方案选单里真的可见。
 *  坑：若用户有 default.custom.yaml 且它 patch 了 schema_list，会把 default.yaml 整段盖掉
 *  —— 那样万象既不进选单、也不会被编译，表现就是「装完一点变化都没有」。 */
function ensureWanxiangVisible(ctx) {
  const wan = wanxiangInstalledSchema();
  if (!wan) return;

  const custom = wanxiangPath('default.custom.yaml');
  const customRaw = readTextSafe(custom);
  if (customRaw === null) return;
  const pruned = pruneStaleSchemaLines(customRaw);
  if (pruned !== customRaw) {
    paths.writeText(custom, pruned);
    ctx.log('ok', '已清掉 default.custom.yaml 里指向不存在方案的死条目');
  }
  const next = insertSchemaIntoList(pruned, wan, false); // 置顶 = 默认方案
  if (next !== null) {
    paths.writeText(custom, next);
    ctx.log('ok', `default.custom.yaml 的 schema_list 已补上 ${wan}`);
  }
}

const DEPLOY_STEP = { id: 'deploy', title: '重新部署', run: async (ctx) => { await deployRime(ctx); } };

const actions = {
  /** 安装 / 更新万象拼音（整包发行版）：下载 zip → 解压 → 铺进 Rime 目录 → 补模型 → 重新部署。
   *  包里自带的 default.yaml 会接管方案选单。 */
  install_wanxiang: {
    title: '安装/更新万象拼音',
    destructive: true,
    steps: (params) => {
      const wanted = String(params.edition == null ? '' : params.edition).trim();
      const editionId = WANXIANG_EDITIONS[wanted] ? wanted : 'base';
      const edition = WANXIANG_EDITIONS[editionId];
      return [
        {
          id: 'check', title: '检查运行环境',
          run: async (ctx) => {
            requireSquirrel(ctx);                 // 没装 / 不带 lua → 直接停，别铺一堆没用的文件
            fs.mkdirSync(paths.RIME_DIR, { recursive: true });
            fs.mkdirSync(paths.CACHE_DIR, { recursive: true });
            // 清掉以前中断留下的临时目录（只认自己建的 wanxiang-<数字>，别的不碰）
            try {
              for (const name of fs.readdirSync(paths.CACHE_DIR)) {
                if (/^wanxiang-\d+$/.test(name)) {
                  fs.rmSync(path.join(paths.CACHE_DIR, name), { recursive: true, force: true });
                }
              }
            } catch { /* cache 目录刚建，读不到就算了 */ }
            ctx.log('info', `Rime 目录：${paths.RIME_DIR}`);
            ctx.log('info', `发行版：${edition.label}`);
          },
        },
        {
          id: 'install', title: `下载并安装 ${edition.file}`, timeoutMs: NET_TIMEOUT,
          run: async (ctx) => {
            const rel = await fetchWanxiangRelease();
            const asset = rel.assetOf(edition.file);
            if (!asset) {
              throw new AppError(ERR.NOT_FOUND, `上游 ${rel.tag} 没有 ${edition.file}`,
                '可稍后重试，或到 GitHub Releases 手动下载');
            }
            ctx.log('info', `上游版本 ${rel.tag}${asset.size ? `（${asset.size} 字节）` : ''}`);
            // 压缩包与解压结果都只活在临时目录里，装完立即删除，不留副本
            const dir = path.join(paths.CACHE_DIR, `wanxiang-${Date.now()}`);
            const zip = path.join(dir, edition.file);
            const pkg = path.join(dir, 'pkg');
            try {
              fs.rmSync(dir, { recursive: true, force: true }); // 上次中断可能留下同名目录
              fs.mkdirSync(dir, { recursive: true });
              await runNet(ctx, '下载万象拼音', 'curl',
                ['-fsSL', '--retry', '2', '--max-time', '1700', '-o', zip, asset.browser_download_url]);
              await exec.runLogged(ctx, '解压发行包', 'unzip', ['-q', '-o', zip, '-d', pkg]);
              const r = copyWanxiangTree(ctx, pkg);
              if (r.replaced > 0) ctx.log('info', `${r.replaced} 个旧文件已直接覆盖（不留备份）`);
              const schema = wanxiangInstalledSchema();
              if (schema) ctx.log('ok', `主方案已就位：${schema}（${WANXIANG_SCHEMA_NAMES[schema] || schema}）`);
            } finally {
              fs.rmSync(dir, { recursive: true, force: true });
              ctx.log('info', '压缩包与解压残留已清理');
            }
          },
        },
        // 方案选单归属：包的 default.yaml 已接管，但用户自带的 default.custom.yaml 可能整段盖掉它
        {
          id: 'schemalist', title: '修正方案选单',
          run: async (ctx) => {
            ensureWanxiangVisible(ctx);
            if (wanxiangInstalledSchema()) {
              ctx.log('info', '按 F4 或 Ctrl+~ 选「万象拼音」');
            }
          },
        },
        // 包内不带语法模型：缺了就顺手补上（与「安装万象模型」同一个下载源）
        ...(paths.exists(grammarModelPath()) ? [] : [grammarDownloadStep()]),
        DEPLOY_STEP,
      ];
    },
  },

  /** 安装 / 更新万象模型：仅下载模型文件（已存在则覆盖更新），不改任何方案配置。 */
  install_grammar: {
    title: '安装/更新万象模型',
    destructive: false,
    steps: () => [
      { id: 'check', title: '检查运行环境', run: async (ctx) => { requireSquirrel(ctx); } },
      grammarDownloadStep(),
    ],
  },

  /** 应用外观（皮肤 / 布局）——危险操作：写 squirrel.custom.yaml（confirm:true） */
  apply_appearance: {
    title: '应用外观（皮肤/布局）',
    destructive: true,
    steps: (params) => {
      const { skin, layoutDef } = pickAppearance(params);
      return [{
        id: 'appearance', title: '写入外观配置',
        run: async (ctx) => {
          if (!skin && !layoutDef) { ctx.log('warn', '未选择皮肤或布局，未做任何更改'); return; }
          writeAppearanceConfig(ctx, skin, layoutDef);
          await deployRime(ctx);
        },
      }];
    },
  },

};

/** GET /api/rime/skins → SkinResult */
async function querySkins() { return readSkins(); }

// 拉取万象模型在上游的 size 与上传时间（两级兜底）。
async function fetchGrammarRemote() {
  try {
    const res = await exec.run('curl',
      ['-fsSL', '--max-time', '30', '-H', 'Accept: application/vnd.github+json', GRAMMAR_RELEASE_API],
      { timeoutMs: 45_000 });
    if (res.code === 0) {
      const data = JSON.parse(res.stdout);
      const asset = (data.assets || []).find((a) => a && a.name === GRAMMAR_MODEL_NAME);
      if (asset) return { size: Number(asset.size) || null, updatedAt: asset.updated_at || data.published_at || null, error: null };
      return { size: null, updatedAt: null, error: `LTS 通道里没有 ${GRAMMAR_MODEL_NAME}` };
    }
  } catch { /* 落到 ② */ }

  try {
    const res = await exec.run('curl',
      ['-sSIL', '--max-time', '30', GRAMMAR_MODEL_URL], { timeoutMs: 45_000 });
    if (res.code === 0) {
      const m = /content-length:\s*(\d+)/i.exec(res.stdout || '');
      if (m) return { size: Number(m[1]) || null, updatedAt: null, error: null };
    }
  } catch { /* 两级都失败，下面统一报错 */ }

  return { size: null, updatedAt: null, error: '上游版本信息拉取失败（API 与文件头均不可达）' };
}

// GET /api/rime/grammar-upstream → 万象模型是否有新版本。
async function queryGrammarUpstream() {
  let localSize = null;
  let localMtime = null;
  try {
    const st = fs.statSync(grammarModelPath());
    localSize = st.size;
    localMtime = st.mtimeMs;
  } catch { /* 未安装：installed=false，界面提示去下载 */ }

  const remote = await fetchGrammarRemote();
  const upToDate = (localSize != null && remote.size != null) ? localSize === remote.size : null;
  return {
    installed: localSize != null,
    localSize,
    localMtime,
    remoteSize: remote.size,
    remoteUpdatedAt: remote.updatedAt,
    remoteError: remote.error,
    upToDate,
    modelUrl: GRAMMAR_MODEL_URL,
    checkedAt: Date.now(),
  };
}

function statusSnapshot() {
  const dirExists = paths.exists(paths.RIME_DIR);
  // 主方案就是万象：方案文件在不在
  const wanxiangSchema = wanxiangInstalledSchema();
  const mainSchemaExists = !!wanxiangSchema;
  const wanxiangVer = wanxiangVersion();
  const squirrelDeployable = squirrelInstalled();
  const squirrelLua = squirrelLuaState();
  const squirrelVer = squirrelVersion();

  // 与「应用外观」预览同源（lib/rime-appearance.js，跳过注释行）
  const appearance = parseRimeAppearance(paths.readTextSafe(paths.RIME_CUSTOM));

  return {
    status: (dirExists && mainSchemaExists && squirrelDeployable && squirrelLua !== false) ? 'ok' : 'warn',
    dirExists,
    dir: paths.RIME_DIR,
    squirrelLua,
    squirrelVersion: squirrelVer,
    mainSchemaExists,
    wanxiangSchema,
    wanxiangVersion: wanxiangVer,
    squirrelDeployable,
    squirrelPath: paths.SQUIRREL_BIN,
    currentSkin: appearance.skin,
    currentLayout: appearance.layout,
    currentOrientation: appearance.orientation,
  };
}

// 外观总览（供前端渲染当前值 + 可选项）：当前皮肤/布局/方向 + 4 布局 + 皮肤来源 + 万象发行版。
async function queryAppearance() {
  return {
    status: statusSnapshot(),
    current: readCurrentAppearance(),
    currentSchema: readCurrentSchema(),
    layouts: LAYOUTS.map((l) => ({ ...l })),
    grammarModels: readGrammarModels(),
    // 万象拼音可选的发行版（静态表，不需要联网）
    wanxiangEditions: Object.entries(WANXIANG_EDITIONS).map(([id, e]) => ({ id, label: e.label })),
  };
}

// GET /api/rime/wanxiang → 万象拼音安装状态 + 上游最新版本。
async function queryWanxiang() {
  const schema = wanxiangInstalledSchema();
  const localVersion = wanxiangVersion();
  const editions = Object.entries(WANXIANG_EDITIONS).map(([id, e]) => ({ id, label: e.label, file: e.file }));
  let latest = null;
  let remoteError = null;
  try {
    const rel = await fetchWanxiangRelease();
    const asset = rel.assetOf('rime-wanxiang-base.zip');
    latest = { tag: rel.tag, publishedAt: rel.publishedAt, size: asset ? asset.size : null };
  } catch (err) {
    remoteError = err && err.message ? err.message : String(err);
  }
  const upToDate = (localVersion && latest) ? normVersion(localVersion) === normVersion(latest.tag) : null;
  return {
    installed: !!schema,
    schema,
    schemaName: schema ? (WANXIANG_SCHEMA_NAMES[schema] || schema) : null,
    localVersion,
    latest,
    upToDate,
    remoteError,
    editions,
    checkedAt: Date.now(),
  };
}

export default {
  id: 'rime',
  actions,
  queries: {
    status: async () => statusSnapshot(),
    skins: querySkins,
    appearance: queryAppearance,
    grammarUpstream: queryGrammarUpstream,
    wanxiang: queryWanxiang,
  },
};
