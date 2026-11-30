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

/** 从 user.yaml 的 var: 块里取 librime 记录的最后一次选中方案（F4 / Ctrl+~ 切换的产物）。 */
function parseSelectedSchema(text) {
  const lines = String(text == null ? '' : text).split(/\r?\n/);
  const varIdx = lines.findIndex((l) => /^var\s*:/.test(l));
  if (varIdx < 0) return null;
  const baseIndent = /^\s*/.exec(lines[varIdx])[0].length;
  for (let i = varIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    if (/^\s*/.exec(line)[0].length <= baseIndent) break;
    const m = /^\s+previously_selected_schema:\s*["']?([\w-]+)/.exec(line);
    if (m) return m[1];
  }
  return null;
}

/** 当前生效的输入方案：user.yaml（F4 切换结果）→ build/default.yaml → default.custom.yaml；
 *  置顶只改 schema_list，与 F4 切换不同步，所以必须先读 user.yaml。都读不到 → null（两套发行版下不能瞎猜）。 */
function readCurrentSchema() {
  return parseSelectedSchema(readTextSafe(paths.RIME_USER_YAML))
      || parseFirstSchema(readTextSafe(paths.RIME_BUILD_DEFAULT))
      || parseFirstSchema(readTextSafe(paths.RIME_DEFAULT_CUSTOM))
      || null;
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

// —— 语法模型开关（按方案独立）——
// 模型文件是共享的一个 .gram，但「用不用」写在每个方案自己的配置里：
//   · 万象包内 wanxiang.schema.yaml 自带 grammar 段 → 默认就吃模型
//   · 雾凇的 rime_ice.schema.yaml 没有 grammar 段 → 模型在也不会读
// 用 rime_deployer 在临时目录实测过两种写法都生效：
//   · patch 能为没有 grammar 的方案**新增**该段
//   · `grammar: null` 能把方案自带的 grammar 段整段删掉（比 `{}` 干净）
const GRAMMAR_PARAMS = Object.freeze([
  ['language', 'wanxiang-lts-zh-hans'],
  ['collocation_max_length', 6],
  ['collocation_min_length', 2],
  ['collocation_penalty', -14],
  ['non_collocation_penalty', -6],
  ['weak_collocation_penalty', -100],
  ['rear_penalty', -18],
]);

/** 当前装着的拼音主方案（万象 + 雾凇；依赖方案不算）。 */
/** 方案选单里实际列出的 id（编译产物 → 用户补丁 → 发行包自带）。
 *  雾凇整包把 8 个主方案文件全带上了，但没进选单的只是「包里的备选」，不算用户装了。 */
function listedSchemas() {
  for (const p of [paths.RIME_BUILD_DEFAULT, paths.RIME_DEFAULT_CUSTOM, rimePath('default.yaml')]) {
    const text = readTextSafe(p);
    if (!text) continue;
    const ids = [];
    for (const line of String(text).split('\n')) {
      const m = /^\s*-\s*schema:\s*["']?([\w-]+)["']?/.exec(line);
      if (m) ids.push(m[1]);
    }
    if (ids.length) return ids;
  }
  return [];
}

function installedSchemes() {
  const out = [];
  const listed = new Set(listedSchemas());
  for (const id of WANXIANG_SCHEMA_IDS) {
    if (listed.has(id) && paths.exists(rimePath(id + '.schema.yaml'))) {
      out.push({ id, name: WANXIANG_SCHEMA_NAMES[id], dist: 'wanxiang', distName: '万象' });
    }
  }
  for (const id of RICE_SCHEMA_IDS) {
    if (listed.has(id) && paths.exists(rimePath(id + '.schema.yaml'))) {
      out.push({ id, name: RICE_SCHEMA_NAMES[id], dist: 'rice', distName: '雾凇' });
    }
  }
  // 兜底：装了方案但选单意外为空/写坏时，至少让当前生效的那个出现在开关列表里
  if (out.length === 0) {
    const wx = WANXIANG_SCHEMA_IDS.find((id) => paths.exists(rimePath(id + '.schema.yaml')));
    if (wx) out.push({ id: wx, name: WANXIANG_SCHEMA_NAMES[wx], dist: 'wanxiang', distName: '万象' });
    const rice = riceInstalledSchema();
    if (rice && !out.some((s) => s.id === rice)) {
      out.push({ id: rice, name: RICE_SCHEMA_NAMES[rice], dist: 'rice', distName: '雾凇' });
    }
  }
  return out;
}

/** 用户补丁里 patch.grammar 的状态：present + off（`null` / `{}` 视为关闭）。 */
function customGrammarPatch(text) {
  if (text === null) return { present: false, off: false };
  const lines = String(text).split('\n');
  let patchIndent = null;
  for (const line of lines) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const indent = /^\s*/.exec(line)[0].length;
    if (patchIndent === null) {
      if (/^\s*patch\s*:\s*(?:#.*)?$/.test(line)) patchIndent = indent;
      continue;
    }
    if (indent <= patchIndent) break;   // 出了 patch 段
    const m = /^\s*grammar\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const value = m[1].replace(/\s+#.*$/, '').trim();
    return { present: true, off: value === 'null' || value === '~' || value === '{}' };
  }
  return { present: false, off: false };
}

/** 方案是否启用语法模型：用户补丁优先，其次看方案包自带的 grammar 段。 */
function grammarState(schema) {
  const custom = customGrammarPatch(readTextSafe(rimePath(schema + '.custom.yaml')));
  if (custom.present) return { enabled: !custom.off, source: custom.off ? 'custom-off' : 'custom' };
  const builtin = /^grammar\s*:/m.test(readTextSafe(rimePath(schema + '.schema.yaml')) || '');
  return { enabled: builtin, source: builtin ? 'builtin' : 'none' };
}

/** 重写 <schema>.custom.yaml 里的 patch.grammar；其余内容（含注释、别的补丁）原样保留。 */
function writeGrammarPatch(schema, enabled) {
  const file = rimePath(schema + '.custom.yaml');
  const raw = readTextSafe(file);
  const lines = (raw === null ? 'patch:\n' : raw).split('\n');

  let patchAt = -1;
  let patchIndent = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^(\s*)patch\s*:\s*(?:#.*)?$/.exec(lines[i]);
    if (m) { patchAt = i; patchIndent = m[1].length; break; }
  }
  if (patchAt < 0) {
    lines.push('patch:');
    patchAt = lines.length - 1;
    patchIndent = 0;
  }

  // 先删掉已有的 grammar 块（含它缩进更深的子行）
  for (let i = patchAt + 1; i < lines.length; i += 1) {
    const line = lines[i];
    const indent = /^\s*/.exec(line)[0].length;
    if (line.trim() !== '' && indent <= patchIndent) break;
    if (!/^\s*grammar\s*:/.test(line)) continue;
    lines.splice(i, 1);
    while (i < lines.length) {
      const sub = lines[i];
      if (sub.trim() === '') { lines.splice(i, 1); continue; }
      if (/^\s*/.exec(sub)[0].length > patchIndent) { lines.splice(i, 1); continue; }
      break;
    }
    break;
  }

  // 再插到 patch 段的末尾（保留用户原有条目与顺序）
  let insertAt = patchAt + 1;
  for (let i = patchAt + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '') continue;
    if (/^\s*/.exec(line)[0].length <= patchIndent) break;
    insertAt = i + 1;
  }
  const base = ' '.repeat(patchIndent + 2);
  const block = enabled
    ? [`${base}grammar:`, ...GRAMMAR_PARAMS.map(([k, v]) => `${base}  ${k}: ${v}`)]
    : [`${base}grammar: null`];
  lines.splice(insertAt, 0, ...block);

  paths.writeText(file, `${lines.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\n*$/, '')}\n`);
}

/** 把开关同步到编译产物 build/<schema>.schema.yaml。
 *  Rime 的 --reload 只重编译源文件有变化的方案；只改 *.custom.yaml 时 build 不刷新，
 *  而且万象/雾凇互覆 default.yaml 后雾凇方案会编译失败。直接改编译产物保证本次开关立即生效；
 *  *.custom.yaml 仍是长期配置，之后成功重建时会沿用同一结果。 */
function syncBuiltGrammar(schema, enabled) {
  const file = path.join(paths.RIME_DIR, 'build', `${schema}.schema.yaml`);
  const raw = readTextSafe(file);
  if (raw === null) return false;
  const lines = raw.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (/^grammar\s*:/.test(lines[i])) {
      i += 1;
      while (i < lines.length && (!lines[i].trim() || /^\s+/.test(lines[i]))) i += 1;
      i -= 1;
      continue;
    }
    out.push(lines[i]);
  }
  if (enabled) {
    while (out.length && !out[out.length - 1].trim()) out.pop();
    out.push('grammar:', ...GRAMMAR_PARAMS.map(([k, v]) => `  ${k}: ${v}`));
  }
  paths.writeText(file, `${out.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\n*$/, '')}\n`);
  return true;
}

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
  base: { file: 'rime-wanxiang-base.zip', label: 'Base 完整标准版（全拼 + 双拼，推荐）', schema: 'wanxiang' },
  lite: { file: 'rime-wanxiang-lite.zip', label: 'Lite 轻量版（裁掉重型 Lua 功能）', schema: 'wanxiang_lite' },
  pure: { file: 'rime-wanxiang-pure.zip', label: 'Pure 兼容版（不含 Lua，老系统用）', schema: 'wanxiang_pure' },
  flypy: { file: 'rime-wanxiang-flypy-fuzhu.zip', label: 'Pro 小鹤双拼 + 辅助码', schema: 'wanxiang_pro' },
  zrm: { file: 'rime-wanxiang-zrm-fuzhu.zip', label: 'Pro 自然码双拼 + 辅助码', schema: 'wanxiang_pro' },
});
/** 主方案只可能是这几个之一；其余 wanxiang_*（reverse / english / abbrev / mixedcode / phrase）是依赖方案 */
const WANXIANG_SCHEMA_IDS = Object.freeze(['wanxiang', 'wanxiang_pro', 'wanxiang_lite', 'wanxiang_pure']);
const WANXIANG_SCHEMA_NAMES = Object.freeze({
  wanxiang: '万象拼音（Base）',
  wanxiang_pro: '万象拼音（Pro 辅助码）',
  wanxiang_lite: '万象拼音（Lite）',
  wanxiang_pure: '万象拼音（Pure）',
});
/** 安装时绝不覆盖的根级文件：用户补丁、用户词典/词频、语法模型、Rime 安装信息、
 *  以及用户手动加的自定义短语表（万象 custom_phrase.dict.yaml / 雾凇 custom_phrase.txt）。
 *  两个发行版共用同一套规则 —— 切换发行版时对方的方案文件不在保护范围内，会被同名覆盖。 */
const DIST_KEEP_RE = /^(?:user|installation)\.yaml$|\.custom\.yaml$|\.userdb$|\.gram$|^custom_phrase(?:\.dict)?\.yaml$|^custom_phrase\.txt$/;

/** Rime 用户目录下的文件（两个发行版共用同一个目录） */
const rimePath = (name) => path.join(paths.RIME_DIR, name);

/** 本地版本（包内 version.txt，形如 `18.2.1`）。 */
function wanxiangVersion() {
  const t = readTextSafe(rimePath('version.txt'));
  return t ? (t.trim() || null) : null;
}

/** 已安装的万象主方案 id（未安装 → null；只认主方案，不算依赖方案）。
 *  换过发行版后旧主方案文件还留在盘上，所以优先取「当前生效」的那个，别报成上一个。 */
function wanxiangInstalledSchema() {
  const installed = WANXIANG_SCHEMA_IDS.filter((s) => paths.exists(rimePath(s + '.schema.yaml')));
  if (installed.length === 0) return null;
  const cur = readCurrentSchema();
  if (cur && WANXIANG_SCHEMA_IDS.includes(cur)) return cur;
  return installed[0];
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
 *  包内 custom/ 是官方示例补丁（含双拼 / 辅助码的 speller/algebra），只在根目录还没有同名补丁时铺上去。
 *  两个发行版都走这里：它们铺的是同一个 ~/Library/Rime，所以另一个发行版的方案 / 词库会留在原地。 */
function copyDistTree(ctx, srcDir, label, opts = {}) {
  const templates = [];
  let copied = 0;
  let kept = 0;
  let replaced = 0;
  const skip = typeof opts.skip === 'function' ? opts.skip : () => false;

  const walk = (rel) => {
    const dir = rel ? path.join(srcDir, rel) : srcDir;
    for (const name of fs.readdirSync(dir)) {
      const r = rel ? `${rel}/${name}` : name;
      if (skip(r)) continue;   // 目录整棵跳过，文件跳过单个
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
      if (!r.includes('/') && DIST_KEEP_RE.test(r) && paths.exists(dest)) { kept += 1; continue; }
      if (paths.exists(dest)) replaced += 1;
      fs.copyFileSync(src, dest);
      copied += 1;
    }
  };
  walk('');

  for (const f of templates) {
    const dest = rimePath(f);
    if (paths.exists(dest)) { kept += 1; continue; }
    fs.copyFileSync(path.join(srcDir, 'custom', f), dest);
    copied += 1;
  }
  ctx.log('info', `${label}：写入 ${copied} 个文件（覆盖 ${replaced} 个旧文件），保留 ${kept} 个用户配置`);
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
    return paths.exists(rimePath(m[1] + '.schema.yaml'));
  }).join('\n');
}

/** 让指定方案在方案选单里真的可见（万象 / 雾凇共用）。
 *  坑：若用户有 default.custom.yaml 且它 patch 了 schema_list，会把 default.yaml 整段盖掉
 *  —— 那样方案既不进选单、也不会被编译，表现就是「装完一点变化都没有」。
 *  只置顶、不删别的条目：另一套发行版已经装过的话，它的方案要留在选单里供 F4 切换。 */
function ensureSchemaVisible(ctx, schema, label) {
  if (!schema || !paths.exists(rimePath(schema + '.schema.yaml'))) return;

  const custom = rimePath('default.custom.yaml');
  const customRaw = readTextSafe(custom);
  if (customRaw === null) return;   // 没有 default.custom.yaml：包内 default.yaml 已是全量列表
  const pruned = pruneStaleSchemaLines(customRaw);
  if (pruned !== customRaw) {
    paths.writeText(custom, pruned);
    ctx.log('ok', '已清掉 default.custom.yaml 里指向不存在方案的死条目');
  }
  const next = insertSchemaIntoList(pruned, schema, false); // 置顶 = 默认方案
  if (next !== null) {
    paths.writeText(custom, next);
    ctx.log('ok', `default.custom.yaml 的 schema_list 已把 ${label || schema} 置顶`);
  }
}

/** 从 schema_list 里删掉指定方案，返回新文本；没匹配返回 null。 */
function removeSchemaFromList(text, schema) {
  const lines = String(text == null ? '' : text).split('\n');
  const head = lines.findIndex((l) => /^\s*schema_list\s*:/.test(l));
  if (head < 0) return null;
  const headerIndent = /^\s*/.exec(lines[head])[0].length;
  const re = new RegExp(`^[ \\t]*-[ \\t]*schema:[ \\t]*["']?${escapeRe(schema)}["']?[ \\t]*(?:#.*)?$`);
  const out = lines.slice();
  let removed = false;
  for (let i = head + 1; i < out.length; i += 1) {
    const line = out[i];
    if (!line.trim()) continue;
    if (/^\s*/.exec(line)[0].length <= headerIndent) break;
    if (!re.test(line)) continue;
    out.splice(i, 1);
    removed = true;
    i -= 1;
  }
  return removed ? out.join('\n') : null;
}

/** 关闭方案：只从方案选单移除，本地方案文件一律保留，随时可再启用。 */
function disableSchema(ctx, schema) {
  const custom = rimePath('default.custom.yaml');
  const raw = readTextSafe(custom);
  let next = raw === null ? null : removeSchemaFromList(raw, schema);
  if (next === null) {
    // 没有补丁或补丁里没这条：按当前实际选单重建一份，排除目标
    const rest = listedSchemas().filter((s) => s !== schema && paths.exists(rimePath(s + '.schema.yaml')));
    if (!rest.length) throw new AppError(ERR.FORBIDDEN, '至少保留一个拼音方案', '先启用另一个方案，再关闭当前方案');
    next = ['patch:', '  schema_list:', ...rest.map((s) => `    - schema: ${s}`)].join('\n');
  }
  const remaining = String(next).split('\n').filter((l) => /^\s*-\s*schema:/.test(l)).length;
  if (!remaining) throw new AppError(ERR.FORBIDDEN, '至少保留一个拼音方案', '先启用另一个方案，再关闭当前方案');
  paths.writeText(custom, next);
  ctx.log('ok', `default.custom.yaml 的 schema_list 已移除 ${schema}（本地文件保留）`);
}

// —— 雾凇拼音（iDvel/rime-ice，直接跟 main）——
// 官方正式 release 长期不发版（停在半年前），nightly 又是不在列表里的隐藏 tag：
// 两者都不能当稳定来源。所以直接拉 main 分支快照，与仓库完全同步、不依赖任何 release 资产。
// 和万象铺的是同一个 ~/Library/Rime：两套可以同时留在盘上，方案选单里各占一条，
// 装谁就把谁置顶；切回去要重新装一次（同名文件会被对方覆盖）。
const RICE_GIT_URL = 'https://github.com/iDvel/rime-ice';
const RICE_ZIP_URL = 'https://codeload.github.com/iDvel/rime-ice/zip/refs/heads/main';
const RICE_DICT_FILE = 'rime_ice.dict.yaml';
/** main 快照里这些不是 Rime 配置（release 包本来就不含），别铺进用户目录。
 *  目录要连自己一起匹配（`^\.github` 而非 `^\.github\/`），否则会留下一个空目录。 */
const RICE_SKIP_RE = /^(?:\.github|others|build)(?:\/|$)|^(?:\.gitignore|AGENTS\.md|README\.md|LICENSE)$/;
/** 安装基线：记下装的时候上游 main 是哪个提交，之后靠它判断有没有新提交 */
const RICE_BASELINE = path.join(paths.CACHE_DIR, 'rime-ice-install.json');
/** 可选主方案；melt_eng / radical_pinyin / t9 是依赖方案，不进选单 */
const RICE_SCHEMA_NAMES = Object.freeze({
  rime_ice: '雾凇拼音（全拼，推荐）',
  double_pinyin: '雾凇 · 自然码双拼',
  double_pinyin_flypy: '雾凇 · 小鹤双拼',
  double_pinyin_mspy: '雾凇 · 微软双拼',
  double_pinyin_sogou: '雾凇 · 搜狗双拼',
  double_pinyin_abc: '雾凇 · 智能ABC 双拼',
  double_pinyin_jiajia: '雾凇 · 拼音加加双拼',
  double_pinyin_ziguang: '雾凇 · 紫光双拼',
});
const RICE_SCHEMA_IDS = Object.freeze(Object.keys(RICE_SCHEMA_NAMES));

/** 已安装的雾凇主方案 id（都没装 → null）。
 *  main 快照里 8 个方案文件全都在，所以不能拿「第一个存在的文件」当主方案：
 *  先看当前生效方案，若不是雾凇的再退回全拼。 */
function riceInstalledSchema() {
  const installed = RICE_SCHEMA_IDS.filter((s) => paths.exists(rimePath(s + '.schema.yaml')));
  if (installed.length === 0) return null;
  const cur = readCurrentSchema();
  if (cur && RICE_SCHEMA_IDS.includes(cur)) return cur;
  return installed.includes('rime_ice') ? 'rime_ice' : installed[0];
}

/** 本地版本：rime_ice.dict.yaml 的 `version: "2026-01-26"`，就是上游给整包打的日期。 */
function riceVersion() {
  const text = readTextSafe(rimePath(RICE_DICT_FILE));
  const m = text ? /^version:\s*["']?([\d.\-]+)["']?/m.exec(text) : null;
  return m ? m[1] : null;
}

/** 上游 main 当前的提交 SHA（`ls-remote`，几 KB；不用下包也不用查 API，不吃限流）。 */
async function fetchRiceHead() {
  const res = await exec.run('git', ['ls-remote', RICE_GIT_URL, 'HEAD'], { timeoutMs: 45_000 });
  const sha = res.code === 0 ? String(res.stdout || '').trim().split(/\s+/)[0] : '';
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new AppError(ERR.NET_UNREACHABLE, '查询雾凇上游版本失败', String(res.stderr || '').trim().slice(-300));
  }
  return sha;
}

function readRiceBaseline() {
  try {
    const data = JSON.parse(fs.readFileSync(RICE_BASELINE, 'utf8'));
    return data && typeof data.sha === 'string' ? data : null;
  } catch { return null; }
}

/** 装完立刻记基线；写不进去只影响「能否判断更新」，不能让它把安装判失败。 */
function writeRiceBaseline(ctx, sha) {
  try {
    fs.mkdirSync(paths.CACHE_DIR, { recursive: true });
    fs.writeFileSync(RICE_BASELINE, `${JSON.stringify({ sha, at: Date.now() }, null, 2)}\n`, { mode: 0o600 });
  } catch (err) {
    ctx.log('warn', `写入安装基线失败（不影响使用，但之后无法判断上游是否有更新）：${err && err.message}`);
  }
}

/** codeload 的 zip 会多包一层 `<repo>-<branch>/`，解压后拆掉它。 */
function peelSingleTopDir(dir) {
  const names = fs.readdirSync(dir).filter((n) => n !== '__MACOSX');
  if (names.length === 1) {
    const only = path.join(dir, names[0]);
    if (fs.statSync(only).isDirectory()) return only;
  }
  return dir;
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
              const r = copyDistTree(ctx, pkg, '万象拼音');
              if (r.replaced > 0) ctx.log('info', `${r.replaced} 个旧文件已直接覆盖（不留备份）`);
              // 只认本次发行的主方案：盘上可能还留着上次装的旧主方案文件
              if (!paths.exists(rimePath(edition.schema + '.schema.yaml'))) {
                throw new AppError(ERR.NOT_FOUND, `压缩包里没找到主方案 ${edition.schema}`,
                  '上游可能改了包结构，请到 GitHub 手动下载');
              }
              ctx.log('ok', `主方案已就位：${edition.schema}（${WANXIANG_SCHEMA_NAMES[edition.schema]}）`);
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
            const schema = paths.exists(rimePath(edition.schema + '.schema.yaml'))
              ? edition.schema : wanxiangInstalledSchema();
            ensureSchemaVisible(ctx, schema, '万象拼音');
            if (schema) {
              ctx.log('info', `按 F4 或 Ctrl+~ 选「${WANXIANG_SCHEMA_NAMES[schema] || '万象拼音'}」`);
              if (riceInstalledSchema()) ctx.log('info', '雾凇拼音仍在方案选单里，随时可按 F4 切过去');
            }
          },
        },
        // 包内不带语法模型：缺了就顺手补上（与「安装万象模型」同一个下载源）
        ...(paths.exists(grammarModelPath()) ? [] : [grammarDownloadStep()]),
        DEPLOY_STEP,
      ];
    },
  },

  /** 仅启用本地已有的万象发行版：只改方案选单，不下载整包。 */
  enable_wanxiang: {
    title: '启用万象方案',
    destructive: false,
    steps: (params) => {
      const wanted = String(params.edition == null ? '' : params.edition).trim();
      const editionId = WANXIANG_EDITIONS[wanted] ? wanted : 'base';
      const edition = WANXIANG_EDITIONS[editionId];
      return [
        {
          id: 'check', title: '检查本地方案',
          run: async (ctx) => {
            requireSquirrel(ctx);
            if (!paths.exists(rimePath(edition.schema + '.schema.yaml'))) {
              throw new AppError(ERR.NOT_FOUND, `本地没有 ${edition.schema} 的方案文件`,
                '先装一次这个发行版，之后启用就不用再下载了');
            }
            ctx.log('info', `目标方案：${WANXIANG_SCHEMA_NAMES[edition.schema] || edition.label}`);
          },
        },
        {
          id: 'schemalist', title: '加入方案选单',
          run: async (ctx) => {
            ensureSchemaVisible(ctx, edition.schema, '万象拼音');
            ctx.log('ok', `已把 ${edition.schema} 加入方案选单并置顶（未下载整包）`);
          },
        },
        DEPLOY_STEP,
      ];
    },
  },

  /** 关闭万象方案：只从方案选单移除，本地文件保留，随时可再启用。 */
  disable_wanxiang: {
    title: '关闭万象方案',
    destructive: false,
    steps: (params) => {
      const wanted = String(params.edition == null ? '' : params.edition).trim();
      const editionId = WANXIANG_EDITIONS[wanted] ? wanted : 'base';
      const edition = WANXIANG_EDITIONS[editionId];
      return [
        {
          id: 'check', title: '检查方案选单',
          run: async (ctx) => {
            requireSquirrel(ctx);
            if (!listedSchemas().includes(edition.schema)) throw new AppError(ERR.SKIP, '该方案不在选单里', '无需关闭');
            ctx.log('info', `目标方案：${WANXIANG_SCHEMA_NAMES[edition.schema] || edition.label}`);
          },
        },
        {
          id: 'schemalist', title: '从方案选单移除',
          run: async (ctx) => {
            disableSchema(ctx, edition.schema);
            ctx.log('info', '本地方案文件未删除，随时可以再启用');
          },
        },
        DEPLOY_STEP,
      ];
    },
  },

  /** 安装 / 更新雾凇拼音：拉 main 分支快照 zip → 解压 → 铺进 Rime 目录 → 记基线 → 置顶方案 → 重新部署。
   *  与万象共用 ~/Library/Rime，装完两套方案都在选单里，切换靠 F4，不删对方文件。 */
  install_rice: {
    title: '安装/更新雾凇拼音',
    destructive: true,
    steps: (params) => {
      const wanted = String(params.schema == null ? '' : params.schema).trim();
      const schema = RICE_SCHEMA_IDS.includes(wanted) ? wanted : 'rime_ice';
      const label = RICE_SCHEMA_NAMES[schema];
      return [
        {
          id: 'check', title: '检查运行环境',
          run: async (ctx) => {
            requireSquirrel(ctx);
            fs.mkdirSync(paths.RIME_DIR, { recursive: true });
            fs.mkdirSync(paths.CACHE_DIR, { recursive: true });
            // 只清自己建的临时目录（rime-ice-<数字>），别的不碰
            try {
              for (const name of fs.readdirSync(paths.CACHE_DIR)) {
                if (/^rime-ice-\d+$/.test(name)) {
                  fs.rmSync(path.join(paths.CACHE_DIR, name), { recursive: true, force: true });
                }
              }
            } catch { /* cache 目录刚建，读不到就算了 */ }
            ctx.log('info', `Rime 目录：${paths.RIME_DIR}`);
            ctx.log('info', `发行版：${label}`);
          },
        },
        {
          id: 'install', title: '下载并安装 main 分支快照', timeoutMs: NET_TIMEOUT,
          run: async (ctx) => {
            const dir = path.join(paths.CACHE_DIR, `rime-ice-${Date.now()}`);
            const zip = path.join(dir, 'rime-ice-main.zip');
            const pkg = path.join(dir, 'pkg');
            // 基线要在下载前取：内容对应的是「下载那一刻的 HEAD」，
            // 万一期间上游又提交，宁可之后多提示一次更新，也不要漏报。
            const sha = await fetchRiceHead();
            ctx.log('info', `上游 main：${sha.slice(0, 7)}`);
            try {
              fs.rmSync(dir, { recursive: true, force: true });
              fs.mkdirSync(dir, { recursive: true });
              await runNet(ctx, '下载雾凇拼音（main 快照）', 'curl',
                ['-fsSL', '--retry', '2', '--max-time', '1700', '-o', zip, RICE_ZIP_URL]);
              // others/ 里有 emoji 等非 ASCII 文件名，unzip 解它必报「probably truncated」并以非 0 退出；
              // 那些方案本来也不装，直接在解压阶段排除（下面的 skip 是双保险）。
              await exec.runLogged(ctx, '解压发行包', 'unzip',
                ['-q', '-o', zip, '-d', pkg, '-x', '*/others/*']);
              const root = peelSingleTopDir(pkg);   // codeload 多包一层 rime-ice-main/
              const r = copyDistTree(ctx, root, '雾凇拼音', { skip: (rel) => RICE_SKIP_RE.test(rel) });
              if (r.replaced > 0) ctx.log('info', `${r.replaced} 个旧文件已直接覆盖（不留备份）`);
              // 只认用户选的主方案（main 里 8 个方案文件全都在，按「第一个存在」判断会报成全拼）
              if (!paths.exists(rimePath(schema + '.schema.yaml'))) {
                throw new AppError(ERR.NOT_FOUND, `快照里没找到主方案 ${schema}`,
                  '上游可能改了仓库结构，请到 GitHub 手动下载');
              }
              ctx.log('ok', `主方案已就位：${schema}（${RICE_SCHEMA_NAMES[schema]}）`);
              writeRiceBaseline(ctx, sha);
            } finally {
              fs.rmSync(dir, { recursive: true, force: true });
              ctx.log('info', '压缩包与解压残留已清理');
            }
          },
        },
        {
          id: 'schemalist', title: '修正方案选单',
          run: async (ctx) => {
            ensureSchemaVisible(ctx, schema, '雾凇拼音');
            if (paths.exists(rimePath(schema + '.schema.yaml'))) {
              ctx.log('info', `按 F4 或 Ctrl+~ 选「${RICE_SCHEMA_NAMES[schema] || schema}」`);
            }
          },
        },
        DEPLOY_STEP,
      ];
    },
  },

  /** 仅启用本地已有的雾凇方案：首次安装时 8 个方案文件就全铺好了，
   *  之后再启用别的方案只改 default.custom.yaml 并部署，不重复下载整包。 */
  enable_rice: {
    title: '启用雾凇方案',
    destructive: false,
    steps: (params) => {
      const wanted = String(params.schema == null ? '' : params.schema).trim();
      const schema = RICE_SCHEMA_IDS.includes(wanted) ? wanted : 'rime_ice';
      return [
        {
          id: 'check', title: '检查本地方案',
          run: async (ctx) => {
            requireSquirrel(ctx);
            if (!paths.exists(rimePath(schema + '.schema.yaml'))) {
              throw new AppError(ERR.NOT_FOUND, `本地没有 ${schema} 的方案文件`,
                '先装一次雾凇拼音，之后启用其他方案就不用再下载了');
            }
            ctx.log('info', `目标方案：${RICE_SCHEMA_NAMES[schema]}（雾凇）`);
          },
        },
        {
          id: 'schemalist', title: '加入方案选单',
          run: async (ctx) => {
            ensureSchemaVisible(ctx, schema, '雾凇拼音');
            ctx.log('ok', `已把 ${schema} 加入方案选单并置顶（未下载整包）`);
          },
        },
        DEPLOY_STEP,
      ];
    },
  },

  /** 关闭雾凇方案：只从方案选单移除，本地文件保留，随时可再启用。 */
  disable_rice: {
    title: '关闭雾凇方案',
    destructive: false,
    steps: (params) => {
      const wanted = String(params.schema == null ? '' : params.schema).trim();
      const schema = RICE_SCHEMA_IDS.includes(wanted) ? wanted : 'rime_ice';
      return [
        {
          id: 'check', title: '检查方案选单',
          run: async (ctx) => {
            requireSquirrel(ctx);
            if (!listedSchemas().includes(schema)) throw new AppError(ERR.SKIP, '该方案不在选单里', '无需关闭');
            ctx.log('info', `目标方案：${RICE_SCHEMA_NAMES[schema]}（雾凇）`);
          },
        },
        {
          id: 'schemalist', title: '从方案选单移除',
          run: async (ctx) => {
            disableSchema(ctx, schema);
            ctx.log('info', '本地方案文件未删除，随时可以再启用');
          },
        },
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

  /** 启用 / 停用某个拼音方案的语法模型：只改 <schema>.custom.yaml 的 patch.grammar，再部署。
   *  不动方案包本体 —— 否则下次更新整包就被覆盖回去了。 */
  toggle_grammar: {
    title: '启用/停用语法模型',
    destructive: false,
    steps: (params) => {
      const schema = String(params.schema == null ? '' : params.schema).trim();
      const enabled = params.enabled !== false;
      return [
        {
          id: 'check', title: '检查运行环境',
          run: async (ctx) => {
            requireSquirrel(ctx);
            const target = installedSchemes().find((s) => s.id === schema);
            if (!target) {
              throw new AppError(ERR.NOT_FOUND, `方案 ${schema || '（空）'} 未安装`,
                '先在上面安装对应的拼音方案，再回来开关语法模型');
            }
            ctx.log('info', `目标方案：${target.name}（${target.distName}）`);
            // 只有「开」需要模型：关的时候模型在不在无所谓，补丁照样写得进去
            if (enabled && !paths.exists(grammarModelPath())) {
              throw new AppError(ERR.ENV_MISSING, '还没有安装语法模型',
                '先点「⬇ 安装万象模型」（约 400MB）；模型不在，开了也不会有语法效果');
            }
          },
        },
        {
          id: 'patch', title: '写入方案补丁',
          run: async (ctx) => {
            writeGrammarPatch(schema, enabled);
            ctx.log('ok', `已${enabled ? '启用' : '停用'}语法模型：${schema}.custom.yaml 的 patch.grammar 已${enabled ? '写入' : '置为 null'}`);
            const synced = syncBuiltGrammar(schema, enabled);
            ctx.log(synced ? 'ok' : 'warn', synced
              ? `已同步编译产物 build/${schema}.schema.yaml，本次开关立即生效`
              : `没找到 build/${schema}.schema.yaml，开关会在下次成功部署后生效`);
            ctx.log('info', '方案包本体没动，更新整包不会把开关冲掉');
          },
        },
        DEPLOY_STEP,
      ];
    },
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
  // 两个发行版任一在位就算有主方案（用户可以随时切，不强绑万象）
  const wanxiangSchema = wanxiangInstalledSchema();
  const riceSchema = riceInstalledSchema();
  const mainSchemaExists = !!wanxiangSchema || !!riceSchema;
  const wanxiangVer = wanxiangVersion();
  const riceVer = riceVersion();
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
    riceSchema,
    riceVersion: riceVer,
    squirrelDeployable,
    squirrelPath: paths.SQUIRREL_BIN,
    currentSkin: appearance.skin,
    currentLayout: appearance.layout,
    currentOrientation: appearance.orientation,
  };
}

// 外观总览（供前端渲染当前值 + 可选项）：当前皮肤/布局/方向 + 4 布局 + 皮肤来源 + 万象发行版。
async function queryAppearance() {
  // 与 installedSchemes() 同口径：文件在盘上不等于「装了」，还必须进方案选单。
  // 雾凇整包把 8 个方案文件都铺了，但选单里只有用户留下的那几个。
  const listed = new Set(listedSchemas());
  const isInstalled = (schema) => listed.has(schema) && paths.exists(rimePath(schema + '.schema.yaml'));
  return {
    status: statusSnapshot(),
    current: readCurrentAppearance(),
    currentSchema: readCurrentSchema(),
    layouts: LAYOUTS.map((l) => ({ ...l })),
    grammarModels: readGrammarModels(),
    // 万象发行版：installed=已在选单/启用；ready=主方案文件已在本地（启用不必再下载）
    wanxiangEditions: Object.entries(WANXIANG_EDITIONS).map(([id, e]) => ({
      id, label: e.label, schema: e.schema,
      installed: isInstalled(e.schema),
      ready: paths.exists(rimePath(e.schema + '.schema.yaml')),
    })),
    // 雾凇可选主方案：installed=已在选单/启用；ready=本地已有快照文件（启用不必再下载）
    riceSchemes: Object.entries(RICE_SCHEMA_NAMES).map(([id, label]) => ({
      id, label, installed: isInstalled(id),
      ready: paths.exists(RICE_BASELINE) && paths.exists(rimePath(id + '.schema.yaml')),
    })),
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

// GET /api/rime/rice → 雾凇拼音安装状态 + 上游最新词库版本。
async function queryRice() {
  const schema = riceInstalledSchema();
  const localVersion = riceVersion();
  const baseline = readRiceBaseline();
  let latest = null;          // 上游 main 当前 HEAD
  let remoteError = null;
  try {
    const sha = await fetchRiceHead();
    latest = { sha, short: sha.slice(0, 7) };
  } catch (err) {
    remoteError = err && err.message ? err.message : String(err);
  }
  // 判据只有一条：基线里的提交 == 上游 HEAD？缺基线（或上游查不到）→ null，界面必须说「判断不了」。
  const upToDate = (baseline && latest) ? baseline.sha === latest.sha : null;
  return {
    installed: !!schema,
    schema,
    schemaName: schema ? (RICE_SCHEMA_NAMES[schema] || schema) : null,
    localVersion,
    source: 'main',
    latest,
    baseline: baseline ? { sha: baseline.sha, short: baseline.sha.slice(0, 7), at: baseline.at || null } : null,
    upToDate,
    remoteError,
    schemes: Object.entries(RICE_SCHEMA_NAMES).map(([id, label]) => ({ id, label })),
    checkedAt: Date.now(),
  };
}

// GET /api/rime/grammar → 模型是否就位 + 每个已装拼音方案的开关状态。
async function queryGrammar() {
  let size = null;
  try { size = fs.statSync(grammarModelPath()).size; } catch { /* 未安装 */ }
  return {
    model: { name: GRAMMAR_MODEL_NAME, installed: size !== null, size },
    schemes: installedSchemes().map((s) => ({ ...s, ...grammarState(s.id) })),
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
    rice: queryRice,
    grammar: queryGrammar,
  },
};
