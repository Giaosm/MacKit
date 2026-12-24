// MacKit · Rime 输入法（视图）

/** 鼠须管缺失时的简短指引（状态卡显示一次） */
const SQUIRREL_SETUP_HINT = '未安装鼠须管（Squirrel）：brew install --cask squirrel-app，'
  + '装完注销或重启一次，再到「系统设置 → 键盘 → 输入法」添加「鼠须管」。';

/** 缩略图共用底：棋盘格表示「候选窗浮在桌面之上」，半透明皮肤（alpha<1）能看出叠色 */
const PREVIEW_BG = 'border-radius:6px; padding:5px; background:repeating-conic-gradient(#ececec 0% 25%, #fafafa 0% 50%) 0 0 / 10px 10px';
/** 卡片「本次挑选」的描边（与「当前生效」的徽章不是一回事） */
const CARD_SELECTED = ' border-color:var(--accent); box-shadow:0 0 0 2px color-mix(in srgb, var(--accent) 35%, transparent);';

// 上游结论的 5 分钟缓存（跨 mount 复用）。
let grammarUpstreamCache = { at: 0, value: null };
let wanxiangCache = { at: 0, value: null };
let riceCache = { at: 0, value: null };
const UPSTREAM_TTL_MS = 5 * 60_000;
const cacheFresh = (c) => !!(c.value && Date.now() - c.at < UPSTREAM_TTL_MS);

/** 语法模型可选项（目前只有万象 LTS；以后新增模型需同步补后端 install_grammar / grammar-upstream 支持）。 */
const GRAMMAR_MODELS = [
  { id: 'wanxiang-lts-zh-hans.gram', label: '万象语法模型（LTS）' },
];

/** 万象主方案 id（其余 wanxiang_* 为依赖方案）。 */
const WANXIANG_SCHEMA_IDS = new Set(['wanxiang', 'wanxiang_pro', 'wanxiang_lite', 'wanxiang_pure']);

/** 万象 / 雾凇方案行共用状态推导的差异配置。 */
const SCHEME_CFG = {
  wanxiang: {
    list: 'wanxiangEditions', stateKey: 'wanxiangEdition', defaultId: 'base', infoKey: 'wanxiang',
    fallbackEnabled: (st, info) => !!(st.wanxiangSchema || (info && info.installed)),
    fallbackReady: (st, info) => !!(st.wanxiangSchema || (info && info.installed)),
    isUpdate: (info) => info.upToDate === false,
  },
  rice: {
    list: 'riceSchemes', stateKey: 'riceScheme', defaultId: 'rime_ice', infoKey: 'rice',
    fallbackEnabled: (st, info) => !!(st.riceSchema || (info && info.installed)),
    fallbackReady: (st, info) => !!(info && info.installed),
    isUpdate: (info) => info.upToDate !== true,
  },
};

/** 日期 → `2026/11/25`（词库与模型两处结论行共用，原先各写了一份）。 */
const fmtDay = (ms) => (ms
  ? new Date(ms).toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' })
  : '未知');

export default {
  id: 'rime',
  title: 'Rime 输入法',

  mount(root, ctx) {
    const { el, ui, api } = ctx;
    const S = {
      status: null, skins: null, appearance: null, skin: null, layoutIdx: null,
      // 上游结论：有 5 分钟内缓存就直接用，省掉切页时的一次联网
      grammarUpstream: cacheFresh(grammarUpstreamCache) ? grammarUpstreamCache.value : null,
      checkingGrammar: false,
      wanxiang: cacheFresh(wanxiangCache) ? wanxiangCache.value : null,
      checkingWanxiang: false,
      wanxiangEdition: 'base',
      rice: cacheFresh(riceCache) ? riceCache.value : null,
      checkingRice: false,
      riceScheme: 'rime_ice',
      grammar: null,
      grammarModel: GRAMMAR_MODELS[0].id,
      grammarScheme: '',
      sync: null,
      // 自定义短语：phrases=服务端读到的表（null=还没读），phraseMode=当前编辑哪一张，
      // phraseDraft=表格里的草稿（输入时不重渲染，避免失焦）
      phrases: null,
      phraseMode: '',
      phraseDraft: [],
      phraseFocus: null,
      phraseError: null,
      phraseShowAll: false,
    };
    /** 上游是否明确「有新版」：只有这种情况才允许点更新（与 LibreTV 一致）。 */
    const hasNew = (u) => !!(u && !u.remoteError && u.upToDate === false);
    const head = el('div', { class: 'view-head' });
    const body = el('div');
    root.append(head, body);

    // 数据
    /** 重入保护：任务 done 事件可能连发，重复 load 会重复请求并反复重建整页 DOM；期间的调用排队补跑一次 */
    let loading = false;
    let queuedLoad = false;
    async function load() {
      if (loading) { queuedLoad = true; return; }
      loading = true;
      queuedLoad = false;
      body.replaceChildren();
      body.append(el('div', { class: 'view-loading', text: '正在读取 Rime 状态…' }));
      try {
        const [status, skins, appearance, grammar, sync] = await Promise.all([
          api('GET', '/api/rime/status'), api('GET', '/api/rime/skins'),
          api('GET', '/api/rime/appearance'), api('GET', '/api/rime/grammar'),
          api('GET', '/api/rime/sync'),
        ]);
        S.status = status; S.skins = skins; S.appearance = appearance; S.grammar = grammar; S.sync = sync;
        // appliedXxx = 配置里**正在生效**的值（决定「当前使用」徽章）；
        if (status.currentSkin) S.appliedSkin = status.currentSkin;
        if (status.currentLayout) {
          S.appliedLayoutIdx = layoutIndexOf(appearance.layouts, status.currentLayout, status.currentOrientation);
        }
        // 预选：只在首次进入时对齐到生效值，之后保留用户的选择
        if (S.skin == null) S.skin = S.appliedSkin || '';
        if (S.layoutIdx == null) S.layoutIdx = S.appliedLayoutIdx || 1;
        render();
        // 进页面就把「整包 / 模型有没有新版」查出来（用户诉求：「有新版本我都不知道」）。
        // 不 await、不阻塞渲染；5 分钟内有结论就不重复发请求。
        if (!S.grammarUpstream && !S.checkingGrammar) checkGrammarUpstream(false);
        if (!S.wanxiang && !S.checkingWanxiang) checkWanxiang(false);
        if (!S.rice && !S.checkingRice) checkRice(false);
        if (!S.phrases) loadPhrases(S.phraseMode);
      } catch (err) {
        body.replaceChildren();
        body.append(el('div', { class: 'err-box', text: `读取失败：${err.message || err}` }));
      } finally {
        loading = false;
        if (queuedLoad) { queuedLoad = false; load(); }
      }
    }
    // 渲染
    function render() {
      head.replaceChildren();
      head.append(
        el('div', {}, [el('h1', { text: 'Rime 输入法' }), el('div', { class: 'muted', text: '万象 / 雾凇 · 语法模型 · 外观' })]),
        el('div', { class: 'row' }, [
          // 联网无通道可选：出网由系统层 TUN 分流。
          ui.button({ label: '⟳ 重新检测', onClick: load }),
        ]),
      );
      body.replaceChildren();
      body.append(statusCard(), schemesCard(), phraseCard(), syncCard(), skinGrid(), appearanceCard());
    }

    function syncCard() {
      const sy = S.sync || {};
      const idInput = el('input', {
        type: 'text',
        value: sy.installationId || '',
        placeholder: 'rime-mac',
        maxlength: 64,
        style: 'flex:1 1 90px; min-width:80px; max-width:160px',
      });
      const dirInput = el('input', {
        type: 'text',
        value: sy.configuredRaw || '',
        placeholder: sy.defaultDir || '~/Library/Rime/sync',
        disabled: true,
        title: sy.syncDir || '',
        style: 'flex:2 1 140px; min-width:120px; max-width:320px; color:var(--fg); cursor:default',
      });
      const saveIdBtn = ui.button({ label: '保存标识', onClick: () => runSyncAction('set_installation_id', { id: idInput.value }, saveIdBtn, '⏳ 保存中…', '设备标识已保存') });
      const pickBtn = ui.button({ label: '选择目录', onClick: () => pickSyncDir(pickBtn, dirInput) });
      const syncBtn = ui.button({ label: '⟳ 立即同步', kind: 'primary', onClick: () => runSyncAction('sync_now', {}, syncBtn, '⏳ 同步中…', '同步完成') });
      return ui.card('多端同步', el('div', {}, [
        el('div', { class: 'muted', text: '使用 Rime 原生同步：写入本机快照并合并其他设备的快照；其他平台在各自 Rime 里指向同一个共享目录即可。' }),
        el('div', { style: 'display:flex; align-items:center; gap:6px; flex-wrap:wrap; margin-top:var(--space-3)' }, [
          el('span', { style: 'flex:none; font-weight:600', text: '标识' }),
          idInput,
          saveIdBtn,
          el('span', { style: 'flex:none; font-weight:600; margin-left:var(--space-1)', text: '目录' }),
          dirInput,
          pickBtn,
          syncBtn,
        ]),
        el('div', {
          class: 'muted', style: 'margin-top:var(--space-2); font-size:12px',
          text: '标识各端唯一（如 rime-mac / rime-win）；目录点「选择目录」挑云盘客户端同步到本机的文件夹，推荐坚果云；未设置时使用 Rime 默认目录。',
        }),
      ]));
    }

    async function pickSyncDir(btn, dirInput) {
      await withBusyButton(btn, '⏳ 选择中…', async () => {
        let r;
        try { r = await ctx.api('GET', '/api/rime/pick-sync-dir'); }
        catch (err) { ui.toast('err', err.message || '选择目录失败'); return; }
        if (!r || r.canceled || !r.path) return;
        dirInput.value = r.path;
        ui.setButton(btn, { label: '⏳ 保存中…', disabled: true });
        try {
          const t = await ctx.runTask('rime', 'set_sync_dir', { dir: r.path });
          if (t === null) return;
          toastTaskResult(t, '同步目录已保存');
        } catch { /* runTask 内部已 toast */ }
      });
    }

    async function withBusyButton(btn, busyLabel, fn) {
      if (!btn || btn.disabled) return;
      const idle = btn.textContent;
      ui.setButton(btn, { label: busyLabel, disabled: true });
      try { await fn(); } finally { ui.setButton(btn, { label: idle, disabled: false }); }
    }

    function toastTaskResult(t, okMsg) {
      if (t.status === 'ok') ui.toast('ok', okMsg);
      else if (t.status === 'cancelled') ui.toast('warn', '任务已取消');
      else ui.toast('err', '任务失败，请查看日志');
    }

    async function runSyncAction(action, params, btn, busyLabel, okMsg) {
      await withBusyButton(btn, busyLabel, async () => {
        try {
          const t = await ctx.runTask('rime', action, params);
          if (t === null) return;
          toastTaskResult(t, okMsg);
        } catch { /* runTask 内部已 toast */ }
      });
    }

    function statusCard() {
      const s = S.status || {};
      const curSchema = (S.appearance && S.appearance.currentSchema) || null;
      const riceSchemes = (S.appearance && S.appearance.riceSchemes) || [];
      const schemaLabel = (id) => {
        if (!id) return '未安装';
        const rice = riceSchemes.find((e) => e.id === id);
        if (rice) return rice.label;
        if (WANXIANG_SCHEMA_IDS.has(id)) return `${id}（万象）`;
        return id;
      };
      const squirrelOk = !!(s.squirrelDeployable && s.squirrelLua !== false);
      const allOk = !!(s.dirExists && s.mainSchemaExists && squirrelOk);
      const squirrelValue = !s.squirrelDeployable
        ? '未安装'
        : (s.squirrelVersion ? `v${s.squirrelVersion}` : '版本未知') + (s.squirrelLua === false ? ' · 不带 lua' : '');
      const schemaValue = schemaLabel(curSchema || s.riceSchema || s.wanxiangSchema);
      const cells = [
        ['Rime 目录', !!s.dirExists, s.rimeDir || '~/Library/Rime', true],
        ['Squirrel', squirrelOk, squirrelValue, true],
        ['当前方案', !!(curSchema || s.mainSchemaExists), schemaValue, false],
      ].map(([label, ok, value, mono]) => el('div', {}, [
        el('div', { class: 'stat__k', style: 'display:flex; align-items:center; gap:6px' }, [ui.statusLight(ok ? 'ok' : 'warn'), label]),
        el('div', { class: `stat__v${mono ? ' mono' : ''}`, style: 'font-size:12px; font-weight:400; color:var(--fg-muted)', text: value }),
      ]));
      return ui.card('状态', el('div', {}, [
        el('div', { class: 'stat-grid', style: '--stat-min:200px' }, cells),
        el('div', { class: 'muted', style: 'margin-top:var(--space-3)', text: '输入法里按 F4 或 Ctrl+~ 切换方案。' }),
        !s.squirrelDeployable ? el('div', { class: 'warn-box', style: 'margin-top:var(--space-3)', text: SQUIRREL_SETUP_HINT }) : null,
        s.squirrelDeployable && s.squirrelLua === false
          ? el('div', { class: 'warn-box', style: 'margin-top:var(--space-3)', text: '当前鼠须管不带 lua 扩展，请升级到较新版本。' })
          : null,
      ]), { light: allOk ? 'ok' : 'warn' });
    }

    // 检查万象模型是否有新版本（对比本地 .gram 与上游 LTS 资产）。
    async function checkGrammarUpstream(showToast) {
      S.checkingGrammar = true;
      render();
      try {
        S.grammarUpstream = await api('GET', '/api/rime/grammar-upstream');
        grammarUpstreamCache = { at: Date.now(), value: S.grammarUpstream };
        if (showToast) {
          const g = S.grammarUpstream;
          if (g.remoteError) ui.toast('warn', `检查模型更新失败：${g.remoteError}`);
          else if (!g.installed) ui.toast('warn', '尚未安装万象模型');
          else if (g.upToDate) ui.toast('ok', '万象模型已是最新');
          else ui.toast('warn', '万象模型有新版本，可点「⬆ 更新万象模型」');
        }
      } catch (err) {
        const msg = err.message || String(err);
        S.grammarUpstream = {
          remoteError: msg, installed: false, upToDate: null,
          localSize: null, localMtime: null, remoteSize: null, remoteUpdatedAt: null,
        };
        if (showToast) ui.toast('warn', `检查模型更新失败：${msg}`);
      }
      S.checkingGrammar = false;
      render();
    }

    function grammarStatusLine(model) {
      const g = S.grammarUpstream;
      const installed = model ? `已装 · ${ctx.fmtSize(model.size)}` : '未装';
      if (!g) return el('div', { class: 'muted', style: 'font-size:12px', text: `${installed} · ⟳ 检查中…` });
      if (g.remoteError) {
        return el('div', { class: 'warn-box', text: `检查失败：${g.remoteError} · 点「检查」重试` });
      }
      if (!g.installed) return el('div', { class: 'muted', text: '未安装 · 点上方安装' });
      const upDay = g.remoteUpdatedAt ? fmtDay(Date.parse(g.remoteUpdatedAt)) : '未知';
      if (g.upToDate === false) {
        return el('div', {
          class: 'warn-box',
          text: `⬆ 有新版本：上游 ${upDay}（${ctx.fmtSize(g.remoteSize)}）· 本地 ${fmtDay(g.localMtime)}（${ctx.fmtSize(g.localSize)}）· 点更新覆盖`,
        });
      }
      if (g.upToDate === true) {
        return el('div', { class: 'muted', text: `✓ 最新 · ${ctx.fmtSize(g.localSize)} · 本地 ${fmtDay(g.localMtime)} / 上游 ${upDay}` });
      }
      return el('div', { class: 'muted', text: `本地 ${fmtDay(g.localMtime)} · ${ctx.fmtSize(g.localSize)} · 上游大小未知` });
    }

    function schemesCard() {
      return ui.card('拼音方案与语法模型', el('div', { class: 'split-cols' }, [
        el('div', {}, [
          el('div', { class: 'card__title', style: 'font-size:13px; margin-bottom:var(--space-2)', text: '拼音方案' }),
          wanxiangRow(),
          el('div', { style: 'height:1px; background:var(--border); margin:10px 0' }),
          riceRow(),
        ]),
        el('div', { class: 'split-cols__line' }),
        grammarColumn(),
      ]));
    }

    /** 统一行块：左侧标签 + 右侧控件，状态信息放下方（方案行 / 模型行 / 语法启停共用）。 */
    function rowBlock(label, controls, statusLine) {
      const kids = Array.isArray(controls) ? controls : [controls];
      return el('div', {}, [
        el('div', { style: 'display:flex; align-items:center; gap:8px; flex-wrap:wrap' }, [
          el('span', { style: 'width:32px; flex:none; font-weight:600', text: label }),
          ...kids,
        ]),
        el('div', { style: 'margin-top:6px' }, [statusLine]),
      ]);
    }

    function buttonGroup(...btns) {
      return el('span', { style: 'display:inline-flex; gap:8px; flex:none' }, btns);
    }

    /** 方案 / 模型共用的下拉框。 */
    function distSelect(items, selectedId, onChange) {
      return el('select', {
        style: 'flex:1 1 170px; min-width:150px; max-width:280px',
        on: { change: (e) => onChange(e.target.value) },
      }, items.map((e) => el('option', { value: e.id, text: e.label || e.name || e.id, selected: e.id === selectedId })));
    }

    /** 方案 / 模型共用的「检查」按钮。 */
    function checkButton(checking, onClick, title) {
      return ui.button({
        label: checking ? '⏳ 检测中…' : '⟳ 检查',
        title: title || '',
        disabled: checking,
        onClick,
      });
    }

    function distRow(label, sel, installBtn, checkBtn, upstreamLine) {
      return rowBlock(label, [sel, buttonGroup(installBtn, checkBtn)], upstreamLine);
    }

    function schemeInstallButton(kind, id, enabled, ready, upd, envOk, upstream) {
      const action = distAction(kind, id, enabled, ready, upd);
      return ui.button({
        label: action.text,
        kind: action.primary ? 'primary' : '',
        disabled: !envOk,
        title: !envOk ? '需先安装鼠须管（含 lua 扩展）' : distButtonTitle(kind, enabled, ready, upstream),
        onClick: action.run,
      });
    }

    function distButtonTitle(kind, enabled, ready, upstream) {
      if (upstream) return upstream;
      if (enabled) return '从方案选单移除，本地文件保留，随时可再启用';
      if (ready) return '方案文件已在本地，只加入方案选单并置顶，不下载';
      return kind === 'wanxiang'
        ? '下载官方整包并铺进 ~/Library/Rime，装完自动重新部署'
        : '拉取 main 分支最新快照并铺进 ~/Library/Rime';
    }

    function distAction(kind, id, enabled, ready, upd) {
      if (upd || !ready) return { text: upd ? '⬆ 更新' : '⬇ 安装', primary: true, run: () => installDist(kind, id) };
      if (enabled) return { text: '关闭', primary: false, run: () => toggleDistLocal(kind, id, false) };
      return { text: '启用', primary: true, run: () => toggleDistLocal(kind, id, true) };
    }

    function installDist(kind, id) {
      if (kind === 'wanxiang') installWanxiang(id);
      else installRice(id);
    }

    async function toggleDistLocal(kind, id, enable) {
      const cfg = kind === 'wanxiang'
        ? { list: 'wanxiangEditions', param: 'edition', action: enable ? 'enable_wanxiang' : 'disable_wanxiang', noun: '万象' }
        : { list: 'riceSchemes', param: 'schema', action: enable ? 'enable_rice' : 'disable_rice', noun: '雾凇' };
      const item = ((S.appearance && S.appearance[cfg.list]) || []).find((e) => e.id === id);
      const labelText = item ? item.label : id;
      const ok = await ui.confirmDialog({
        title: `${enable ? '启用' : '关闭'}${cfg.noun}方案`, confirmLabel: enable ? '启用' : '关闭',
        body: el('div', {}, [
          el('p', { class: 'muted', text: `将「${labelText}」${enable ? '加入' : '从'}方案选单${enable ? '并置顶' : '移除'}，随后重新部署。` }),
          el('p', { class: 'muted section', text: enable
            ? '方案文件已在本地，这一步不下载整包；想拉取上游最新版本请用「⬆ 更新」。'
            : '只改方案选单，不删本地方案文件；之后想用点「启用」即可，不用重新下载。移除后 F4 里不再出现这套方案。' }),
        ]),
      });
      if (!ok) return;
      try { await ctx.runTask('rime', cfg.action, { [cfg.param]: id }); } catch { /* runTask 内部已 toast */ }
    }

    function schemeState(kind) {
      const cfg = SCHEME_CFG[kind];
      const st = S.status || {};
      const items = (S.appearance && S.appearance[cfg.list]) || [];
      const info = S[cfg.infoKey];
      const id = items.some((e) => e.id === S[cfg.stateKey]) ? S[cfg.stateKey] : cfg.defaultId;
      const chosen = items.find((e) => e.id === id);
      // 按「下拉框选中的这一套」判断：enabled=已在选单，ready=本地有主方案文件
      const enabled = chosen ? !!chosen.installed : cfg.fallbackEnabled(st, info);
      const ready = chosen ? !!chosen.ready : cfg.fallbackReady(st, info);
      const upd = enabled && !!(info && !info.remoteError && cfg.isUpdate(info));
      const envOk = !!(st.squirrelDeployable && st.squirrelLua !== false);
      return { items, id, enabled, ready, upd, envOk };
    }

    function wanxiangRow() {
      const { items: editions, id: editionId, enabled, ready, upd, envOk } = schemeState('wanxiang');
      const w = S.wanxiang;
      const sel = distSelect(editions, editionId, (v) => { S.wanxiangEdition = v; render(); });
      const upstream = upd ? `上游有新版本${w.latest ? `（${w.latest.tag}）` : ''}，点击下载并置顶` : '';
      const installBtn = schemeInstallButton('wanxiang', editionId, enabled, ready, upd, envOk, upstream);
      const checkBtn = checkButton(S.checkingWanxiang, () => checkWanxiang(true));
      return distRow('万象', sel, installBtn, checkBtn, wanxiangUpstreamLine());
    }

    function riceRow() {
      const { items: schemes, id: schemeId, enabled, ready, upd, envOk } = schemeState('rice');
      const r = S.rice;
      const sel = distSelect(schemes, schemeId, (v) => { S.riceScheme = v; render(); });
      const upstream = upd
        ? (r.upToDate === null
          ? `没有安装基线，点击重新拉取并建立（上游 ${r.latest ? r.latest.short : 'main'}）`
          : `上游有新提交${r.latest ? `（${r.latest.short}）` : ''}，点击拉取并置顶`)
        : '';
      const installBtn = schemeInstallButton('rice', schemeId, enabled, ready, upd, envOk, upstream);
      const checkBtn = checkButton(S.checkingRice, () => checkRice(true));
      return distRow('雾凇', sel, installBtn, checkBtn, riceUpstreamLine());
    }

    function riceUpstreamLine() {
      const r = S.rice;
      if (!r) return el('div', { class: 'muted', style: 'margin-top:var(--space-2)', text: '⟳ 正在检查上游雾凇版本…' });
      if (r.remoteError) {
        return el('div', { class: 'warn-box', style: 'margin-top:var(--space-2)', text: `雾凇版本检查失败：${r.remoteError}（可点「检查雾凇版本」重试）` });
      }
      const up = (r.latest && r.latest.short) || '未知';
      const base = (r.baseline && r.baseline.short) || null;
      if (r.upToDate === false) {
        return el('div', {
          class: 'warn-box', style: 'margin-top:var(--space-2)',
          text: `⬆ 上游 main 有新提交：本地基线 ${base} → 上游 ${up}——点「⬆ 更新雾凇拼音」重新拉取。`,
        });
      }
      if (r.upToDate === true) {
        return el('div', { class: 'muted', style: 'margin-top:var(--space-2)', text: `✓ 已跟随上游 main 最新提交（${up}）` });
      }
      // 判不了就要明说：没基线（比如用别的方式装的）不能冒充「已是最新」
      if (!r.installed) {
        return el('div', { class: 'muted', style: 'margin-top:var(--space-2)', text: `未安装 · 上游 main ${up}` });
      }
      return el('div', {
        class: 'warn-box', style: 'margin-top:var(--space-2)',
        text: `已安装，但没有安装基线（大概是用别的方式装的），无法判断是否有新提交。上游 main ${up}——点「⬆ 更新」可建立基线。`,
      });
    }

    // 检查雾凇上游版本（服务端读一次远端 rime_ice.dict.yaml 的 version 行）。
    async function checkRice(showToast) {
      S.checkingRice = true;
      render();
      try {
        S.rice = await api('GET', '/api/rime/rice');
        riceCache = { at: Date.now(), value: S.rice };
        if (showToast) {
          const r = S.rice;
          if (r.remoteError) ui.toast('warn', `检查雾凇拼音版本失败：${r.remoteError}`);
          else if (!r.installed) ui.toast('info', `尚未安装雾凇拼音（上游 main ${(r.latest && r.latest.short) || '未知'}）`);
          else if (r.upToDate === true) ui.toast('ok', '已跟随上游 main 最新提交');
          else if (r.upToDate === null) ui.toast('info', '没有安装基线，无法判断是否有更新（点「⬆ 更新」建立）');
          else ui.toast('warn', '上游 main 有新提交，可点「⬆ 更新雾凇拼音」');
        }
      } catch (err) {
        const msg = err.message || String(err);
        S.rice = { remoteError: msg, installed: false, upToDate: null, latest: null, baseline: null };
        if (showToast) ui.toast('warn', `检查雾凇拼音版本失败：${msg}`);
      }
      S.checkingRice = false;
      render();
    }

    async function installRice(schemeId) {
      const label = ((S.appearance && S.appearance.riceSchemes) || []).find((e) => e.id === schemeId);
      const labelText = (label || {}).label || schemeId;
      const ok = await ui.confirmDialog({
        title: '安装雾凇拼音', confirmLabel: '开始安装',
        body: el('div', {}, [
          el('p', { class: 'muted', text: `将从 GitHub 拉 main 分支最新快照解压到 ~/Library/Rime，主方案「${labelText}」置顶，随后重新部署。` }),
          el('p', { class: 'muted section', text: '不用官方 release 包（已长期不发版）：装完会记下上游提交号，之后有新提交能提醒。' }),
          el('p', { class: 'muted section', text: '与万象共用目录：会覆盖 default.yaml 等同名文件；已装万象的话，两套方案仍都留在选单里，装完可用 F4 或 Ctrl+~ 切换。想让切回的那套重新变成默认，点它的「启用」即可，不用重装。' }),
          el('p', { class: 'muted section', text: '*.custom.yaml 与 *.userdb 不覆盖。' }),
          el('p', { class: 'muted section', text: `装完按 F4 或 Ctrl+~ 选「${labelText}」。` }),
        ]),
      });
      if (!ok) return;
      try { await ctx.runTask('rime', 'install_rice', { schema: schemeId }, { confirm: true }); } catch { /* runTask 内部已 toast */ }
    }

    function wanxiangUpstreamLine() {
      const w = S.wanxiang;
      if (!w) return el('div', { class: 'muted', style: 'margin-top:var(--space-2)', text: '⟳ 正在检查上游万象版本…' });
      if (w.remoteError) {
        return el('div', { class: 'warn-box', style: 'margin-top:var(--space-2)', text: `万象版本检查失败：${w.remoteError}（可点「检查万象版本」重试）` });
      }
      const up = w.latest
        ? `${w.latest.tag}${w.latest.publishedAt ? `，${fmtDay(Date.parse(w.latest.publishedAt))}` : ''}`
        : '未知';
      if (w.upToDate === false) {
        return el('div', {
          class: 'warn-box', style: 'margin-top:var(--space-2)',
          text: `⬆ 万象拼音有新版本：上游 ${up}，本地 v${w.localVersion || '?'}——点「⬆ 更新万象拼音」覆盖安装。`,
        });
      }
      if (w.upToDate === true) {
        return el('div', { class: 'muted', style: 'margin-top:var(--space-2)', text: `✓ 万象拼音已是最新（${up}）` });
      }
      return el('div', { class: 'muted', style: 'margin-top:var(--space-2)', text: `本地 ${w.localVersion ? `v${w.localVersion}` : '未安装'} · 上游 ${up}` });
    }

    // 检查万象拼音上游版本（服务端会真的去 GitHub 查一次 release）。
    async function checkWanxiang(showToast) {
      S.checkingWanxiang = true;
      render();
      try {
        S.wanxiang = await api('GET', '/api/rime/wanxiang');
        wanxiangCache = { at: Date.now(), value: S.wanxiang };
        if (showToast) {
          const w = S.wanxiang;
          if (w.remoteError) ui.toast('warn', `检查万象拼音版本失败：${w.remoteError}`);
          else if (!w.installed) ui.toast('info', `尚未安装万象拼音（上游 ${w.latest ? w.latest.tag : '未知'}）`);
          else if (w.upToDate) ui.toast('ok', '万象拼音已是最新');
          else ui.toast('warn', '万象拼音有新版本，可点「⬆ 更新万象拼音」');
        }
      } catch (err) {
        const msg = err.message || String(err);
        S.wanxiang = { remoteError: msg, installed: false, upToDate: null, latest: null, localVersion: null };
        if (showToast) ui.toast('warn', `检查万象拼音版本失败：${msg}`);
      }
      S.checkingWanxiang = false;
      render();
    }

    async function installWanxiang(editionId) {
      const label = ((S.appearance && S.appearance.wanxiangEditions) || []).find((e) => e.id === editionId);
      const labelText = (label || {}).label || editionId;
      const ok = await ui.confirmDialog({
        title: '安装万象拼音', confirmLabel: '开始安装',
        body: el('div', {}, [
          el('p', { class: 'muted', text: `将下载「${labelText}」整包并解压到 ~/Library/Rime，随后重新部署。` }),
          el('p', { class: 'muted section', text: '缺语法模型时（约 400MB）会顺带下载一次。' }),
          el('p', { class: 'muted section', text: '*.custom.yaml 与 *.userdb 不覆盖，其余同名文件直接覆盖。已装雾凇的话，两套方案仍都留在选单里，装完可用 F4 或 Ctrl+~ 切换；想让切回的那套重新变成默认，点它的「启用」即可，不用重装。' }),
          el('p', { class: 'muted section', text: `装完按 F4 或 Ctrl+~ 选「${labelText}」。` }),
        ]),
      });
      if (!ok) return;
      try { await ctx.runTask('rime', 'install_wanxiang', { edition: editionId }, { confirm: true }); } catch { /* runTask 内部已 toast */ }
    }

    function grammarColumn() {
      const models = (S.appearance && S.appearance.grammarModels) || [];
      const modelId = GRAMMAR_MODELS.some((m) => m.id === S.grammarModel) ? S.grammarModel : GRAMMAR_MODELS[0].id;
      const modelDef = GRAMMAR_MODELS.find((m) => m.id === modelId) || GRAMMAR_MODELS[0];
      const wanxiang = models.find((m) => m.name === modelDef.id);
      const mdlUpd = hasNew(S.grammarUpstream);
      const g = S.grammarUpstream;
      const sel = distSelect(GRAMMAR_MODELS, modelId, (v) => { S.grammarModel = v; render(); });
      const modelBtn = ui.button({
        label: !wanxiang ? '⬇ 安装' : (mdlUpd ? '⬆ 更新' : '更新'),
        kind: (!wanxiang || mdlUpd) ? 'primary' : '',
        disabled: !!wanxiang && !mdlUpd,   // 已装且上游没新版 → 不让点
        title: !wanxiang
          ? `下载${modelDef.label}（约 400MB），万象拼音的整句语法依赖它`
          : mdlUpd
            ? `上游有新模型${g && g.remoteUpdatedAt ? `（${fmtDay(Date.parse(g.remoteUpdatedAt))}）` : ''}，点击下载覆盖`
            : g && g.remoteError
              ? '模型版本检查失败，无法判断是否有新版：可点「检查」重试'
              : g ? '已是最新版本，无需更新' : '正在检查上游模型版本…',
        onClick: () => { ctx.runTask('rime', 'install_grammar', { model: modelDef.id }).catch(() => {}); },
      });

      const checkBtn = checkButton(S.checkingGrammar, () => checkGrammarUpstream(true), '检查上游模型版本');

      const schemes = (S.grammar && S.grammar.schemes) || [];
      const schemeId = schemes.some((sc) => sc.id === S.grammarScheme) ? S.grammarScheme : (schemes[0] ? schemes[0].id : '');
      const chosenScheme = schemes.find((sc) => sc.id === schemeId) || null;
      return el('div', {}, [
        el('div', { class: 'card__title', style: 'font-size:13px; margin-bottom:var(--space-2)', text: '语法模型' }),
        rowBlock('模型', [sel, buttonGroup(modelBtn, checkBtn)], grammarStatusLine(wanxiang)),
        schemes.length
          ? el('div', { style: 'margin-top:var(--space-3)' }, [grammarToggleRow(schemes, schemeId, chosenScheme)])
          : el('div', { class: 'muted', style: 'margin-top:var(--space-3)', text: '未装拼音方案' }),
      ]);
    }

    function grammarToggleRow(schemes, schemeId, sc) {
      const on = !!sc.enabled;
      const builtin = sc.source === 'builtin';
      const desc = ({
        builtin: '自带 grammar 段',
        custom: '已启用 · 写入方案补丁 .custom.yaml',
        'custom-off': '已停用 · 补丁里 grammar: null',
        none: '未启用 · 启用时写入方案补丁',
      })[sc.source] || '';
      const sel = distSelect(schemes, schemeId, (v) => { S.grammarScheme = v; render(); });
      const btn = ui.button({
        label: on ? '停用' : '启用',
        kind: on ? '' : 'primary',
        title: on
          ? (builtin ? '写 grammar: null 覆盖方案自带的 grammar（方案包不动）' : '删掉用户补丁里的 grammar 段')
          : '为该方案补上 grammar 段并重新部署',
        onClick: () => toggleGrammar(sc),
      });
      return rowBlock('方案', [sel, buttonGroup(btn)], el('div', { class: 'muted', style: 'font-size:12px', text: desc }));
    }

    async function toggleGrammar(sc) {
      const enable = !sc.enabled;
      const ok = await ui.confirmDialog({
        title: enable ? '启用语法模型' : '停用语法模型',
        confirmLabel: enable ? '启用' : '停用',
        body: el('div', {}, [
          el('p', { class: 'muted', text: `将${enable ? '启用' : '停用'}「${sc.name}」的语法模型，并重新部署。` }),
          el('p', { class: 'muted section', text: enable
            ? '把 grammar 段写进该方案的用户补丁；模型文件已下载才有效果。'
            : '写 grammar: null 覆盖方案里的 grammar 段，方案包本体不动，更新整包不会还原。' }),
        ]),
      });
      if (!ok) return;
      try { await ctx.runTask('rime', 'toggle_grammar', { schema: sc.id, enabled: enable }); } catch { /* runTask 已 toast */ }
    }

    // —— 自定义短语 ——
    /** 表格默认最多渲染多少行（超出的条目照样保存，避免几千个输入框卡死；可手动展开） */
    const PHRASE_SHOW_MAX = 500;
    let loadingPhrases = false;
    /** 读盘期间用户又切了表 → 记下最后一次，读完再补一次（否则下拉与内容会不一致） */
    let queuedPhraseMode = null;

    async function loadPhrases(mode) {
      if (loadingPhrases) { queuedPhraseMode = mode; return; }
      loadingPhrases = true;
      render(); // 先给「读取中」反馈，别让界面看起来没反应
      const previous = S.phrases; // 切换失败时保住旧表，否则下拉框会整个消失
      try {
        S.phrases = await api('GET', `/api/rime/phrases?mode=${encodeURIComponent(mode || '')}`);
        S.phraseMode = S.phrases.mode;
        S.phraseDraft = S.phrases.entries.map((e) => ({ text: e.text, code: e.code, weight: e.weight || '' }));
        S.phraseError = null;
        S.phraseShowAll = false; // 换表后回到默认的折叠状态
      } catch (err) {
        const msg = err.message || String(err);
        S.phraseError = previous ? null : msg; // 旧表还在就只 toast，不把整张卡变成错误态
        if (previous) S.phrases = previous;
        ui.toast('warn', `读取短语表失败：${msg}`);
      }
      loadingPhrases = false;
      render();
      if (queuedPhraseMode != null) {
        const next = queuedPhraseMode;
        queuedPhraseMode = null;
        loadPhrases(next);
      }
    }

    /** 草稿是否与读盘结果不同（切换短语表前用它挡一下，避免静默丢改动） */
    function phraseDirty() {
      const base = (S.phrases && S.phrases.entries) || [];
      if (base.length !== S.phraseDraft.length) return true;
      return S.phraseDraft.some((e, i) => (e.text || '') !== base[i].text
        || (e.code || '') !== base[i].code
        || (e.weight || '') !== (base[i].weight || ''));
    }

    async function switchPhraseMode(next) {
      if (next === S.phraseMode) { render(); return; }
      if (phraseDirty()) {
        const ok = await ui.confirmDialog({
          title: '切换短语表',
          confirmLabel: '放弃修改并切换',
          body: el('p', { class: 'muted', text: '当前表格有未保存的修改，切换后会被丢弃。' }),
        });
        if (!ok) { render(); return; } // 重绘把下拉框还原到当前表
      }
      loadPhrases(next);
    }

    function phraseCard() {
      const p = S.phrases;
      if (!p) {
        return ui.card('自定义短语', S.phraseError
          ? el('div', {}, [
            el('div', { class: 'err-box', text: `读取失败：${S.phraseError}` }),
            el('div', { class: 'row', style: 'margin-top:8px' }, [
              ui.button({ label: '重试', onClick: () => { S.phraseError = null; loadPhrases(S.phraseMode); } }),
            ]),
          ])
          : el('div', { class: 'muted', text: '正在读取短语表…' }));
      }
      const sel = el('select', {
        style: 'max-width:340px',
        on: { change: (e) => { switchPhraseMode(e.target.value); } },
      }, (p.files || []).map((f) => el('option', {
        value: f.id,
        text: `${f.label} · ${f.file}`,
        selected: f.id === p.mode,
      })));
      const fileLine = el('div', { class: 'muted', style: 'font-size:12px; margin-top:4px' }, [
        el('span', { text: `~/Library/Rime/${p.file}` }),
        el('span', { text: p.exists ? ' · 已存在' : ' · 文件不存在，保存时自动创建（保留头部所需的最小配置）' }),
      ]);
      const textNodes = [];
      const rows = [];
      const cap = S.phraseShowAll ? S.phraseDraft.length : PHRASE_SHOW_MAX;
      const shown = Math.min(S.phraseDraft.length, cap);
      for (let i = 0; i < shown; i += 1) rows.push(phraseRow(i, textNodes));
      // 空白行会被服务端丢弃，所以条数只统计真正填了内容的行
      const filled = S.phraseDraft.filter((e) => (e.text || '').trim() || (e.code || '').trim() || (e.weight || '').trim()).length;

      const save = ui.button({
        label: `保存并重新部署（${filled} 条）`,
        kind: 'primary',
        disabled: loadingPhrases,
        onClick: savePhrases,
      });

      // 新增行后把焦点落到新行的第一个输入框：render 是整页重建，等挂载完成再 focus
      if (S.phraseFocus != null) {
        const idx = S.phraseFocus;
        S.phraseFocus = null;
        setTimeout(() => { if (textNodes[idx]) textNodes[idx].focus(); }, 0);
      }

      return ui.card('自定义短语', el('div', {}, [
        el('div', { class: 'row', style: 'gap:8px; align-items:center' }, [
          sel,
          loadingPhrases ? el('span', { class: 'muted', style: 'font-size:12px', text: '读取中…' }) : null,
        ]),
        fileLine,
        el('div', { class: 'muted', style: 'margin-top:6px; font-size:12px' }, [
          el('span', { text: '短语 <Tab> 编码 [<Tab> 权重]，文件即为此格式；权重可留空，越大越靠前，填负数可压到普通候选后面。' }),
          p.mode === 'dict'
            ? el('span', { text: ' 万象方案还支持时间占位符（\\Y-\\m-\\d）与重复语法（哈\\5），直接填在短语里即可。' })
            : null,
        ]),
        S.phraseDraft.length === 0
          ? el('div', { class: 'muted', style: 'margin-top:8px', text: '还没有短语，点下方「＋ 新增一行」开始。' })
          // 条目多时只让表格内部滚动（表头吸顶），卡片本身不跟着变长
          : el('div', {
            style: 'margin-top:8px; max-height:320px; overflow-y:auto;'
              + 'border:1px solid var(--border); border-radius:var(--radius-sm);'
              + 'padding:0 var(--space-2) var(--space-2)',
          }, [
            el('div', {
              class: 'muted',
              style: 'position:sticky; top:0; z-index:1; background:var(--bg-elev);'
                + 'display:grid; grid-template-columns:minmax(0,1fr) 140px 76px 30px; gap:6px;'
                + 'font-size:11px; padding:6px 0 4px',
            }, [
              el('span', { text: '短语' }), el('span', { text: '编码' }),
              el('span', { text: '权重' }), el('span', { text: '' }),
            ]),
            ...rows,
          ]),
        S.phraseDraft.length > PHRASE_SHOW_MAX
          ? el('div', {
            class: 'warn-box',
            style: 'margin-top:8px; display:flex; align-items:center; gap:8px; justify-content:space-between',
          }, [
            el('span', {
              text: S.phraseShowAll
                ? `已展开全部 ${S.phraseDraft.length} 条，行数多时编辑会变慢；保存时按完整列表写入。`
                : `共 ${S.phraseDraft.length} 条，表格只展开前 ${PHRASE_SHOW_MAX} 条，其余条目保存时按原样写入。`,
            }),
            ui.button({
              label: S.phraseShowAll ? '收起' : '显示全部',
              sm: true,
              onClick: () => { S.phraseShowAll = !S.phraseShowAll; render(); },
            }),
          ])
          : null,
        el('div', { class: 'row section', style: 'margin-top:8px' }, [
          ui.button({
            label: '＋ 新增一行',
            onClick: () => {
              S.phraseDraft.push({ text: '', code: '', weight: '' });
              S.phraseFocus = S.phraseDraft.length - 1;
              render();
              if (S.phraseDraft.length > PHRASE_SHOW_MAX && !S.phraseShowAll) {
                ui.toast('warn', `超过 ${PHRASE_SHOW_MAX} 条：新行不在表格里显示，可点「显示全部」查看`);
              }
            },
          }),
          save,
        ]),
      ]));
    }

    function phraseRow(i, textNodes) {
      const item = S.phraseDraft[i] || { text: '', code: '', weight: '' };
      const cell = (key, placeholder) => el('input', {
        type: 'text',
        value: item[key] || '',
        placeholder,
        style: 'width:100%; font-size:12px',
        on: { input: (e) => { S.phraseDraft[i][key] = e.target.value; } },
      });
      const textInput = cell('text', '短语内容');
      textNodes.push(textInput);
      return el('div', {
        style: 'display:grid; grid-template-columns:minmax(0,1fr) 140px 76px 30px; gap:6px; align-items:center; margin-top:4px',
      }, [
        textInput,
        cell('code', '编码'),
        cell('weight', '权重'),
        ui.button({
          label: '✕', sm: true, kind: 'ghost', title: '删除这一行',
          onClick: () => { S.phraseDraft.splice(i, 1); render(); },
        }),
      ]);
    }

    async function savePhrases() {
      const p = S.phrases;
      if (!p) return;
      const entries = S.phraseDraft.map((e) => ({ text: e.text, code: e.code, weight: e.weight }));
      const filled = entries.filter((e) => (e.text || '').trim() || (e.code || '').trim() || (e.weight || '').trim()).length;
      const ok = await ui.confirmDialog({
        title: '保存自定义短语',
        confirmLabel: '保存并部署',
        body: el('div', {}, [
          el('p', { class: 'muted', text: `将写入 ~/Library/Rime/${p.file}（共 ${filled} 条，空白行自动忽略），然后重新部署输入法。` }),
          el('p', { class: 'muted section', text: '整表覆盖：文件头部注释保留，数据行按当前列表重写。' }),
        ]),
      });
      if (!ok) return;
      try { await ctx.runTask('rime', 'save_phrases', { mode: p.mode, entries }, { confirm: true }); } catch { /* runTask 内部已 toast */ }
    }

    // 皮肤网格
    function skinGrid() {
      const list = (S.skins && S.skins.schemes) || [];
      // 比 grid--4 更密：缩略图不需要 190px，一屏能看到更多款
      const grid = el('div', {
        class: 'grid',
        style: 'grid-template-columns:repeat(auto-fill, minmax(168px, 1fr)); gap:var(--space-3)',
      });
      for (const sk of list) grid.append(skinCard(sk));
      return ui.card(`外观 · 皮肤（${list.length} 款，候选窗预览）`, el('div', {}, [
        el('div', { class: 'muted', text: '按 squirrel.yaml 渲染：颜色、圆角、字号、编号与横竖排。棋盘格表示半透明底色。' }),
        grid,
      ]));
    }

    function skinCard(sk) {
      const selected = S.skin === sk.id;      // 蓝框：本次挑选
      const applied = S.appliedSkin === sk.id; // 徽章：配置里正在生效
      const btn = el('button', {
        class: 'card', type: 'button',
        style: 'text-align:left; width:100%; cursor:pointer; padding:var(--space-3);' + (selected ? CARD_SELECTED : ''),
        on: { click: () => { S.skin = sk.id; render(); } },
      }, [
        candidatePreview(sk),
        el('div', { class: 'row row--between', style: 'margin-top:4px; gap:var(--space-2)' }, [
          el('span', { class: 'nowrap', style: 'font-size:12px; overflow:hidden; text-overflow:ellipsis', text: sk.name }),
          applied ? ui.badge('当前使用', 'ok') : null,
        ]),
      ]);
      if (!sk.hasColors) btn.append(el('div', { class: 'muted', style: 'font-size:11px', text: '未定义该颜色，用中性色' }));
      return btn;
    }

    // 候选窗示意：按 squirrel.yaml 的真实字段渲染（颜色按区域取值 + 圆角 / 字号 / 编号 / 排列）。
    function candidatePreview(sk) {
      const c = (sk && sk.colors) || {};
      const m = (sk && sk.meta) || {};

      const inputText = pickColor(c.text) || 'rgba(90,90,90,1)';
      const candText = pickColor(c.candidateText) || inputText;
      const hiText = pickColor(c.hilitedCandidateText, c.hilitedText) || candText;
      const hiBack = pickColor(c.hilitedCandidateBack, c.hilitedBack) || 'rgba(0,122,255,0.16)';
      const comment = pickColor(c.comment) || 'rgba(140,140,140,1)';
      const label = pickColor(c.candidateLabel, c.label) || comment;
      const hiLabel = pickColor(c.hilitedCandidateLabel) || label;
      const border = pickColor(c.border) || 'rgba(0,0,0,0.10)';

      // 字号：以 font_point 为基准缩到缩略图尺寸（16pt → 10px），保持比例但不占版面
      const fs = clamp(Math.round((m.fontPoint || 16) * 0.62), 8, 12);
      const labelFs = clamp(Math.round((m.labelFontPoint || (m.fontPoint || 16) * 0.72) * 0.62), 7, fs);
      const radius = Number.isFinite(m.cornerRadius) ? clamp(m.cornerRadius, 0, 8) : 3;
      const bw = Number.isFinite(m.borderWidth) ? clamp(m.borderWidth, 0, 3) : 0;
      const bh = Number.isFinite(m.borderHeight) ? clamp(m.borderHeight, 0, 8) : 0;
      const stacked = m.candidateListLayout === 'stacked';
      // 编号格式两代语法都要认：老版 `%c %@`，新版 `[label]. [candidate]`
      const fmt = String(m.candidateFormat || '');
      const showLabel = fmt ? (fmt.includes('%c') || fmt.includes('[label]')) : true;
      // inline_preedit=true 时拼音显示在「键入位置」（候选窗之外），窗内只有候选 —— 与真实一致
      const preeditOutside = m.inlinePreedit !== false;

      const padX = Math.round(fs * 0.55);
      const padY = Math.round(fs * 0.32);
      const gapX = Math.round(fs * 0.4);
      const gapY = Math.round(fs * 0.12);

      const preedit = el('span', {
        style: `color:${inputText}; font-size:${fs}px; opacity:.8; white-space:nowrap`,
        text: 'ni hao',
      });

      // 3 个候选足够看出「未选中 / 选中 / 编号」三套颜色，再多只是撑高卡片
      const words = ['你好', '尼号', '你'];
      const items = words.map((w, i) => {
        const sel = i === 0;
        return el('span', {
          style: [
            'display:inline-flex', 'align-items:baseline',
            `gap:${Math.max(2, Math.round(fs * 0.18))}px`,
            `padding:0 ${Math.round(fs * 0.24)}px`,
            `border-radius:${Math.max(radius - 2, 1)}px`,
            `background:${sel ? hiBack : 'transparent'}`,
          ].join(';'),
        }, [
          showLabel ? el('span', { style: `color:${sel ? hiLabel : label}; font-size:${labelFs}px; opacity:.9`, text: String(i + 1) }) : null,
          el('span', { style: `color:${sel ? hiText : candText}; font-size:${fs}px`, text: w }),
        ]);
      });

      // 页码：真实候选窗常有，同时让 comment 色在预览里可见
      const pager = el('span', {
        style: `margin-left:auto; color:${comment}; font-size:${labelFs}px; opacity:.85; white-space:nowrap`,
        text: '3/12',
      });

      const rowStyle = stacked
        ? `display:flex; flex-direction:column; align-items:flex-start; gap:${gapY}px`
        : `display:flex; flex-wrap:wrap; align-items:baseline; gap:${gapY}px ${gapX}px`;

      const row = el('div', { style: rowStyle }, [...items, pager]);
      const body = preeditOutside
        ? [row]
        : [preedit, el('div', { style: `height:${gapY}px` }), row];

      const win = el('div', {
        style: [
          `background:${cssColor(c.back) || 'rgba(255,255,255,0.96)'}`,
          `border-radius:${radius}px`,
          `padding:${padY}px ${padX}px`,
          bw > 0 ? `border:${bw}px solid ${border}` : '',
          bh > 0
            ? `box-shadow:0 ${Math.min(bh, 6)}px ${Math.min(bh * 2, 12)}px rgba(0,0,0,.2)`
            : 'box-shadow:0 1px 2px rgba(0,0,0,.12)',
          `font-family:${m.fontFace ? String(m.fontFace).split(',')[0].trim() : 'inherit'}`,
          'overflow:hidden',
        ].filter(Boolean).join(';'),
      }, body);

      // 棋盘格底：半透明皮肤（0xee……）能看出叠色，而不是被死白底吃掉
      return el('div', { style: PREVIEW_BG }, [
        preeditOutside
          ? el('div', { style: `color:${inputText}; font-size:${fs}px; opacity:.8; margin:0 0 3px 2px; white-space:nowrap`, text: 'ni hao' })
          : null,
        win,
      ]);
    }

    // 布局 + 应用外观
    function layoutPreview(l) {
      const stacked = l.layout === 'stacked';
      const vertical = l.orientation === 'vertical';
      const words = ['你好', '词典', '输入'];
      const items = words.map((w, i) => el('span', {
        style: [
          'display:inline-flex', 'align-items:center', 'gap:2px',
          'padding:1px 3px', 'border-radius:3px',
          vertical ? 'writing-mode:vertical-rl; text-orientation:upright' : '',
          i === 0 ? 'background:color-mix(in srgb, var(--accent) 20%, transparent)' : '',
        ].filter(Boolean).join(';'),
      }, [
        el('span', { style: 'font-size:8px; opacity:.45', text: String(i + 1) }),
        el('span', {
          style: vertical
            ? 'font-size:11px; line-height:1.15; max-height:30px'
            : 'font-size:11px; line-height:1.25',
          text: w,
        }),
      ]));
      return el('div', { style: PREVIEW_BG }, [
        el('div', {
          style: 'background:var(--bg-elev); border:1px solid var(--border); border-radius:4px; padding:4px 5px; min-height:28px; display:flex;',
        }, [
          el('div', {
            style: stacked
              ? 'display:flex; flex-direction:column; align-items:flex-start; gap:2px'
              : 'display:flex; flex-wrap:wrap; align-items:flex-start; gap:4px',
          }, items),
        ]),
      ]);
    }

    function appearanceCard() {
      const grid = el('div', {
        class: 'grid',
        style: 'grid-template-columns:repeat(auto-fill, minmax(150px, 1fr)); gap:var(--space-3)',
      });
      for (const l of (S.appearance && S.appearance.layouts) || []) {
        const selected = S.layoutIdx === l.index;       // 蓝框：本次挑选
        const applied = S.appliedLayoutIdx === l.index; // 徽章：正在生效
        grid.append(el('button', {
          class: 'card', type: 'button',
          style: 'text-align:left; cursor:pointer; padding:var(--space-3);' + (selected ? CARD_SELECTED : ''),
          on: { click: () => { S.layoutIdx = l.index; render(); } },
        }, [
          layoutPreview(l),
          el('div', { class: 'row row--between', style: 'margin-top:4px' }, [
            el('span', { class: 'muted', style: 'font-size:11px', text: String(l.index) }),
            applied ? ui.badge('当前', 'ok') : null,
          ]),
        ]));
      }
      return ui.card('外观 · 布局（4 种）', el('div', {}, [
        el('div', { class: 'muted', text: '点缩略图切换候选排列方式与文字方向。' }),
        grid,
        el('div', { class: 'row section' }, [
          ui.button({ label: '应用外观（预览 diff）', kind: 'primary', onClick: applyAppearance }),
          el('span', { class: 'muted', text: `将写入：皮肤 ${S.skin || '—'} · 布局 ${S.layoutIdx || '—'}` }),
        ]),
      ]));
    }

    async function applyAppearance() {
      const layoutDef = ((S.appearance && S.appearance.layouts) || []).find((l) => l.index === S.layoutIdx) || null;
      const skin = S.skin || '';
      if (!skin && !layoutDef) { ui.toast('warn', '未选择皮肤或布局'); return; }
      const ok = await ui.confirmDialog({
        title: '确认写入 squirrel.custom.yaml', confirmLabel: '确认写入',
        body: el('div', {}, [
          el('p', { class: 'muted', text: '写入 ~/Library/Rime/squirrel.custom.yaml；需要留底请先备份。' }),
          el('div', { class: 'muted section', text: '将写入的 patch（依据 patch_yaml 语义生成）：' }),
          ui.diffView(buildPreview(skin, layoutDef)),
        ]),
      });
      if (ok) { try { await ctx.runTask('rime', 'apply_appearance', { skin, layout: S.layoutIdx }, { confirm: true }); } catch { /* runTask 内部已 toast */ } }
    }

    /** 由「确定性 patch 语义 + 当前值」构造 diff 预览（无独立 preview 端点）。 */
    function buildPreview(skin, layoutDef) {
      const cur = (S.appearance && S.appearance.current) || {};
      const lines = [{ type: 'same', text: 'patch:' }];
      const pair = (key, oldV, newV) => {
        if (newV == null || newV === '') return;
        if (oldV === newV) { lines.push({ type: 'same', text: `    "${key}": ${newV}` }); return; }
        if (oldV) lines.push({ type: 'del', text: `    "${key}": ${oldV}` });
        lines.push({ type: 'add', text: `    "${key}": ${newV}` });
      };
      if (skin) { pair('style/color_scheme', cur.skin, skin); pair('style/color_scheme_dark', cur.skin, skin); }
      if (layoutDef) { pair('style/candidate_list_layout', cur.layout, layoutDef.layout); pair('style/text_orientation', cur.orientation, layoutDef.orientation); }
      return lines;
    }

    // 工具
    const clamp = (n, lo, hi) => Math.min(Math.max(n, lo), hi);
    /** {hex,alpha} → rgba()（后端已把 Rime 的 BGR 转成 #RRGGBB，这里只做合成）。 */
    function cssColor(c) {
      if (!c || typeof c.hex !== 'string' || !c.valid) return null;
      const h = c.hex.replace('#', '');
      const r = parseInt(h.slice(0, 2), 16); const g = parseInt(h.slice(2, 4), 16); const b = parseInt(h.slice(4, 6), 16);
      const a = typeof c.alpha === 'number' ? c.alpha : 1;
      return `rgba(${r}, ${g}, ${b}, ${a})`;
    }
    /** 取第一个有效颜色：候选缺失时按级回退（而不是一律灰），把回退链写成一次遍历。 */
    function pickColor(...candidates) {
      for (const c of candidates) { const s = cssColor(c); if (s) return s; }
      return null;
    }
    function layoutIndexOf(layouts, layout, orientation) {
      const hit = (layouts || []).find((l) => l.layout === layout && l.orientation === orientation);
      return hit ? hit.index : 1; // 未知 → 默认 1
    }

    // 任务结束后刷新状态。
    ctx.on('done', async (t) => {
      if (!t || t.module !== 'rime') return;
      const modelChanged = t.action === 'install_grammar' && t.status === 'ok';
      const wanxiangChanged = t.action === 'install_wanxiang' && t.status === 'ok';
      const riceChanged = t.action === 'install_rice' && t.status === 'ok';
      // 结论和缓存一起作废，load() 会自动复检（否则刚更新完还挂着「有新版本」）
      if (modelChanged || wanxiangChanged) { S.grammarUpstream = null; grammarUpstreamCache = { at: 0, value: null }; }
      if (wanxiangChanged) { S.wanxiang = null; wanxiangCache = { at: 0, value: null }; }
      if (riceChanged) { S.rice = null; riceCache = { at: 0, value: null }; }
      // 保存后重新读盘（否则表格里还是保存前的草稿）
      if (t.action === 'save_phrases' && t.status === 'ok') { S.phrases = null; }
      await load();
    });

    load();
  },

  unmount() { /* 订阅由 app.js 统一回收 */ },
};
