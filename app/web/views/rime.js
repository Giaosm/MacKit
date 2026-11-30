// MacKit · Rime 输入法（视图）

const SOURCE_LABEL = { squirrel: 'squirrel.yaml', build: 'build/squirrel.yaml', degraded: '降级（仅名称）' };

/** 缩略图共用底：棋盘格表示「候选窗浮在桌面之上」，半透明皮肤（alpha<1）能看出叠色 */
const PREVIEW_BG = 'border-radius:6px; padding:5px; background:repeating-conic-gradient(#ececec 0% 25%, #fafafa 0% 50%) 0 0 / 10px 10px';
/** 卡片「本次挑选」的描边（与「当前生效」的徽章不是一回事） */
const CARD_SELECTED = ' border-color:var(--accent); box-shadow:0 0 0 2px color-mix(in srgb, var(--accent) 35%, transparent);';

// 上游结论的 5 分钟缓存（跨 mount 复用）。
let vocabUpstreamCache = { at: 0, value: null };
let grammarUpstreamCache = { at: 0, value: null };
let wanxiangCache = { at: 0, value: null };
const UPSTREAM_TTL_MS = 5 * 60_000;
const cacheFresh = (c) => !!(c.value && Date.now() - c.at < UPSTREAM_TTL_MS);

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
      status: null, skins: null, appearance: null, skin: null, layoutIdx: null, grammarScheme: 'rime_ice',
      // 上游结论：有 5 分钟内缓存就直接用，省掉切页时的一次联网
      upstream: cacheFresh(vocabUpstreamCache) ? vocabUpstreamCache.value : null,
      checkingUpstream: false,
      grammarUpstream: cacheFresh(grammarUpstreamCache) ? grammarUpstreamCache.value : null,
      checkingGrammar: false,
      wanxiang: cacheFresh(wanxiangCache) ? wanxiangCache.value : null,
      checkingWanxiang: false,
      wanxiangEdition: 'base',
    };
    /** 上游是否明确「有新版」：只有这种情况才允许点更新（与 LibreTV 一致）。 */
    const hasNew = (u) => !!(u && !u.remoteError && u.upToDate === false);
    const head = el('div', { class: 'view-head' });
    const body = el('div');
    root.append(head, body);

    // 数据
    /** 重入保护：任务 done 事件可能连发，重复 load 会重复请求并反复重建整页 DOM */
    let loading = false;
    async function load() {
      if (loading) return;
      loading = true;
      body.innerHTML = '';
      body.append(el('div', { class: 'view-loading', text: '正在读取 Rime 状态…' }));
      try {
        const [status, skins, appearance] = await Promise.all([
          api('GET', '/api/rime/status'), api('GET', '/api/rime/skins'), api('GET', '/api/rime/appearance'),
        ]);
        S.status = status; S.skins = skins; S.appearance = appearance;
        // appliedXxx = 配置里**正在生效**的值（决定「当前使用」徽章）；
        if (status.currentSkin) S.appliedSkin = status.currentSkin;
        if (status.currentLayout) {
          S.appliedLayoutIdx = layoutIndexOf(appearance.layouts, status.currentLayout, status.currentOrientation);
        }
        // 预选：只在首次进入时对齐到生效值，之后保留用户的选择
        if (S.skin == null) S.skin = S.appliedSkin || '';
        if (S.layoutIdx == null) S.layoutIdx = S.appliedLayoutIdx || 1;
        // 方案下拉默认对齐当前生效方案（装了万象就默认万象，而不是雾凇）
        if (!S.schemeTouched) {
          const cur = appearance.currentSchema;
          if (cur && (appearance.schemes || []).some((x) => x.id === cur)) S.grammarScheme = cur;
        }
        render();
        // 进页面就把「词库 / 模型有没有新版」查出来（用户诉求：「有新版本我都不知道」）。
        // 不 await、不阻塞渲染；5 分钟内有结论就不重复发请求。
        if (!S.upstream && !S.checkingUpstream) checkUpstream(false);
        if (!S.grammarUpstream && !S.checkingGrammar) checkGrammarUpstream(false);
        if (!S.wanxiang && !S.checkingWanxiang) checkWanxiang(false);
      } catch (err) {
        body.innerHTML = '';
        body.append(el('div', { class: 'err-box', text: `读取失败：${err.message || err}` }));
      } finally {
        loading = false;
      }
    }
    const gated = () => !!(S.status && S.status.mainSchemaExists === false);     // 主方案缺失 → 置灰

    // 渲染
    function render() {
      head.innerHTML = '';
      head.append(
        el('div', {}, [el('h1', { text: 'Rime 输入法' }), el('div', { class: 'muted', text: '词库 · 方案 · 语法模型 · 外观' })]),
        el('div', { class: 'row' }, [
          // 联网无通道可选：出网由系统层 TUN 分流。
          el('button', { class: 'btn', type: 'button', text: '⟳ 重新检测', on: { click: load } }),
        ]),
      );
      body.innerHTML = '';
      body.append(statusCard(), vocabCard(), wanxiangCard(), grammarCard(), skinGrid(), appearanceCard());
    }

    function statusCard() {
      const s = S.status || {};
      const lights = [
        ['Rime 目录', !!s.dirExists, s.rimeDir || '~/Library/Rime'],
        ['plum', !!s.plumExists, '~/plum'],
        ['主方案', !!s.mainSchemaExists, [s.rimeIceExists ? 'rime_ice' : null, s.wanxiangSchema].filter(Boolean).join(' · ') || 'rime_ice'],
        ['Squirrel', !!s.squirrelDeployable, s.squirrelBin || '未找到可执行'],
      ];
      // 四件套（目录 / plum / 主方案 / Squirrel）：一格里「灯 + 名称 + 路径」，
      // 不再用 row--between 把名称和路径拉到卡片两端
      const lightCells = lights.map(([k, ok, extra]) => el('div', {}, [
        el('div', { class: 'stat__k', style: 'display:flex; align-items:center; gap:6px' }, [ui.statusLight(ok ? 'ok' : 'warn'), k]),
        el('div', { class: 'stat__v mono', style: 'font-size:12px; font-weight:400; color:var(--fg-muted)', text: extra }),
      ]));
      const src = s.skinSource ? ui.badge('皮肤来源 ' + (SOURCE_LABEL[s.skinSource] || s.skinSource), 'muted') : null;
      const allOk = s.dirExists && s.plumExists && s.mainSchemaExists;
      const curSchema = (S.appearance && S.appearance.currentSchema) || null;
      return ui.card('状态', el('div', {}, [
        el('div', { class: 'stat-grid', style: '--stat-min:200px' }, lightCells),
        el('div', { class: 'stat-grid', style: '--stat-min:160px; margin-top:var(--space-3)' }, [
          ui.stat('当前方案', curSchema || '—'),
          ui.stat('当前皮肤', s.currentSkin || '—'),
          ui.stat('当前布局', s.currentLayout ? `${s.currentLayout} / ${s.currentOrientation || '—'}` : '—'),
        ]),
        el('div', { class: 'muted', style: 'margin-top:var(--space-3)', text: '输入方案（全拼 / 各类双拼）的日常切换直接在输入法里按 F4（或 Ctrl+`）打开方案选单即可，Rime 会记住你的选择。' }),
        gated() ? el('div', { class: 'warn-box', style: 'margin-top:8px', text: '未检测到主方案，语法模型相关操作已置灰——请先执行「安装 / 更新词库」。' }) : null,
      ]), { light: allOk ? 'ok' : 'warn', extra: src });
    }

    function vocabCard() {
      // 这张卡只管雾凇：只装了万象时仍应显示「安装词库」
      const installed = !!(S.status && S.status.rimeIceExists);
      const upd = hasNew(S.upstream);
      const u = S.upstream;
      const btnTitle = !installed
        ? '按默认配置完整安装雾凇拼音（词库 + 方案 + 皮肤）'
        : upd
          ? `上游有新词库${u.upstreamLatest ? `（${fmtDay(Date.parse(u.upstreamLatest.date))}）` : ''}，点击更新并重新部署`
          : u && u.remoteError
            ? '上游检查失败，无法判断是否有新版：可点「检查词库更新」重试'
            : u ? '词库已是最新，无需更新' : '正在检查上游词库…';
      const installBtn = el('button', {
        class: 'btn' + ((!installed || upd) ? ' btn--primary' : ''),
        type: 'button',
        text: !installed ? '⬇ 安装词库' : (upd ? '⬆ 更新词库' : '更新词库'),
        disabled: installed && !upd,   // 装好且没新版就不让点（与 LibreTV 一致）
        title: btnTitle,
        on: { click: () => { ctx.runTask('rime', 'install_or_update', {}).catch(() => {}); } },
      });
      const checkBtn = el('button', {
        class: 'btn', type: 'button',
        text: S.checkingUpstream ? '⏳ 检查中…' : '⟳ 检查词库更新',
        disabled: S.checkingUpstream,
        on: { click: () => checkUpstream(true) },
      });
      return ui.card('词库', el('div', {}, [
        el('div', { class: 'row' }, [
          installBtn, checkBtn,
          !installed ? el('span', { class: 'muted', text: '未检测到本地安装：将按默认配置完整安装雾凇拼音。' }) : null,
        ].filter(Boolean)),
        upstreamLine(),
      ]));
    }

    // 检查上游词库是否有新版本（对比本地与 GitHub main 的 dict version）。
    async function checkUpstream(showToast) {
      S.checkingUpstream = true;
      render();
      try {
        S.upstream = await api('GET', '/api/rime/upstream');
        vocabUpstreamCache = { at: Date.now(), value: S.upstream };
        if (showToast) {
          if (S.upstream.remoteError) ui.toast('warn', `检查词库更新失败：${S.upstream.remoteError}`);
          else if (S.upstream.upToDate) ui.toast('ok', '词库已是最新');
          else ui.toast('warn', '上游词库有新更新，可点「⬆ 更新词库」');
        }
      } catch (err) {
        if (showToast) ui.toast('warn', `检查词库更新失败：${err.message || err}`);
      }
      S.checkingUpstream = false;
      render();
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
        if (showToast) ui.toast('warn', `检查模型更新失败：${err.message || err}`);
      }
      S.checkingGrammar = false;
      render();
    }

    /** 万象模型版本检测结果行（null = 还在查）。 */
    function grammarUpstreamLine() {
      const g = S.grammarUpstream;
      if (!g) return el('div', { class: 'muted', style: 'margin-top:var(--space-2)', text: '⟳ 正在检查上游模型版本…' });
      if (g.remoteError) {
        return el('div', { class: 'warn-box', style: 'margin-top:var(--space-2)', text: `模型版本检查失败：${g.remoteError}（可点「检查模型更新」重试）` });
      }
      if (!g.installed) return el('div', { class: 'muted', style: 'margin-top:var(--space-2)', text: '尚未安装万象模型，点上方的「⬇ 安装万象模型」即可。' });
      const upDay = g.remoteUpdatedAt ? fmtDay(Date.parse(g.remoteUpdatedAt)) : '未知';
      if (g.upToDate === false) {
        return el('div', {
          class: 'warn-box', style: 'margin-top:var(--space-2)',
          text: `⬆ 万象模型有新版本：上游 ${upDay}（${ctx.fmtSize(g.remoteSize)}），本地 ${fmtDay(g.localMtime)}（${ctx.fmtSize(g.localSize)}）—— 点「⬆ 更新万象模型」下载覆盖。`,
        });
      }
      if (g.upToDate === true) {
        return el('div', { class: 'muted', style: 'margin-top:var(--space-2)', text: `✓ 万象模型已是最新（${ctx.fmtSize(g.localSize)}，本地 ${fmtDay(g.localMtime)} · 上游 ${upDay}）` });
      }
      return el('div', { class: 'muted', style: 'margin-top:var(--space-2)', text: `本地 ${fmtDay(g.localMtime)}（${ctx.fmtSize(g.localSize)}）· 上游大小未知` });
    }

    /** 上游词库更新检测结果展示行（按词库文件同步时间 vs 上游 cn_dicts 最近提交对比）。 */
    function upstreamLine() {
      const u = S.upstream;
      if (!u) return el('div', { class: 'muted', style: 'margin-top:var(--space-2)', text: '⟳ 正在检查上游词库…' });
      if (u.remoteError && !u.upstreamLatest) {
        return el('div', { class: 'warn-box', style: 'margin-top:var(--space-2)', text: `上游检查失败：${u.remoteError}（可点「检查词库更新」重试）` });
      }
      const upDay = u.upstreamLatest ? fmtDay(Date.parse(u.upstreamLatest.date)) : '未知';
      if (u.upToDate === true) {
        return el('div', { class: 'muted', style: 'margin-top:var(--space-2)', text: `✓ 词库已是最新：本地同步于 ${fmtDay(u.localSyncedAt)}，晚于上游最近一次词库更新（${upDay}）。` });
      }
      if (u.upToDate === false) {
        return el('div', { class: 'warn-box', style: 'margin-top:var(--space-2)', text: `⬆ 上游词库有新更新：${upDay}「${u.upstreamLatest.title}」，你的词库同步于 ${fmtDay(u.localSyncedAt)}——点「⬆ 更新词库」即可更新。` });
      }
      return el('div', { class: 'muted', style: 'margin-top:var(--space-2)', text: `本地词库同步于 ${fmtDay(u.localSyncedAt)} · 上游词库最近更新 ${upDay}` });
    }

    /**
     * 万象拼音（整包）：amzxyz/rime-wanxiang 的方案 + 词库 + lua + opencc。
     * 与下面「语法模型（万象）」不是一回事：那个只是 .gram 模型文件。
     */
    function wanxiangCard() {
      const st = S.status || {};
      const editions = (S.appearance && S.appearance.wanxiangEditions) || [];
      const w = S.wanxiang;
      const installed = !!(st.wanxiangSchema || (w && w.installed));
      const upd = !!(w && !w.remoteError && w.upToDate === false);
      const editionId = editions.some((e) => e.id === S.wanxiangEdition) ? S.wanxiangEdition : 'base';

      const sel = el('select', {
        style: 'max-width:300px',
        on: { change: (e) => { S.wanxiangEdition = e.target.value; render(); } },
      }, editions.map((e) => el('option', { value: e.id, text: e.label, selected: editionId === e.id })));

      const installBtn = el('button', {
        class: 'btn' + ((!installed || upd) ? ' btn--primary' : ''),
        type: 'button',
        text: !installed ? '⬇ 安装万象拼音' : (upd ? '⬆ 更新万象拼音' : '重新安装'),
        title: !installed
          ? '下载整包并铺进 ~/Library/Rime，装完自动重新部署'
          : upd
            ? `上游有新版本${w.latest ? `（${w.latest.tag}）` : ''}，点击更新`
            : '已安装：可换发行版重装，或用同一版本强制重装',
        on: { click: () => installWanxiang(editionId) },
      });
      const checkBtn = el('button', {
        class: 'btn', type: 'button',
        text: S.checkingWanxiang ? '⏳ 检测中…' : '⟳ 检查万象版本',
        disabled: S.checkingWanxiang,
        on: { click: () => checkWanxiang(true) },
      });

      const stateLine = installed
        ? el('div', { class: 'muted', style: 'margin-top:var(--space-2)', text: `已安装：${st.wanxiangSchema || (w && w.schema) || 'wanxiang'}${st.wanxiangVersion ? `（v${st.wanxiangVersion}）` : ''}` })
        : el('div', { class: 'muted', style: 'margin-top:var(--space-2)', text: '未安装。万象拼音与雾凇拼音是两套完整方案，可以共存：装完方案选单里两套都在（万象为默认）。' });

      return ui.card('万象拼音（整包方案）', el('div', {}, [
        el('div', { class: 'row' }, [sel, installBtn, checkBtn]),
        stateLine,
        wanxiangUpstreamLine(),
        el('div', { class: 'muted section', text: '装的是官方发行包（方案 + 词库 + lua + opencc），解压进 ~/Library/Rime。包内 default.yaml 会接管方案选单，已装的雾凇会保留在选单里；你的 *.custom.yaml 补丁与 *.userdb 用户词库不会被覆盖，被覆盖的同名文件先备份到 ~/.mackit/cache/rime-wanxiang-backup/。' }),
      ]));
    }

    /** 万象拼音上游版本结论行（null = 还在查）。 */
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
        if (showToast) ui.toast('warn', `检查万象拼音版本失败：${err.message || err}`);
      }
      S.checkingWanxiang = false;
      render();
    }

    /** 安装 / 更新万象拼音（二次确认：会接管 default.yaml 的方案选单）。 */
    async function installWanxiang(editionId) {
      const label = ((S.appearance && S.appearance.wanxiangEditions) || []).find((e) => e.id === editionId);
      const ok = await ui.confirmDialog({
        title: '安装万象拼音', confirmLabel: '开始安装',
        body: el('div', {}, [
          el('p', { class: 'muted', text: `将下载「${(label || {}).label || editionId}」整包（约 25MB 起）并解压到 ~/Library/Rime，随后自动重新部署。` }),
          el('p', { class: 'muted section', text: '包内自带的 default.yaml 会接管方案选单（万象成为默认方案）；已装的雾凇会保留在选单里。被覆盖的同名文件先备份到 ~/.mackit/cache/rime-wanxiang-backup/。' }),
          el('p', { class: 'muted section', text: '若尚未安装万象语法模型（约 400MB），会顺带下载一次——万象的整句语法依赖它；不需要可在任务里取消。' }),
          el('p', { class: 'muted section', text: '你的 *.custom.yaml 补丁与 *.userdb 用户词库不会被覆盖。' }),
        ]),
      });
      if (!ok) return;
      try { await ctx.runTask('rime', 'install_wanxiang', { edition: editionId }, { confirm: true }); } catch { /* runTask 内部已 toast */ }
    }

    function grammarCard() {
      const models = (S.appearance && S.appearance.grammarModels) || [];
      const applied = (S.appearance && S.appearance.grammarApplied) || [];
      const wanxiang = models.find((m) => m.name === 'wanxiang-lts-zh-hans.gram');
      const mdlUpd = hasNew(S.grammarUpstream);
      const g = S.grammarUpstream;
      const modelBtn = el('button', {
        class: 'btn' + ((!wanxiang || mdlUpd) ? ' btn--primary' : ''),
        type: 'button',
        text: !wanxiang ? '⬇ 安装万象模型' : (mdlUpd ? '⬆ 更新万象模型' : '更新万象模型'),
        disabled: !!wanxiang && !mdlUpd,   // 已装且上游没新版 → 不让点
        title: !wanxiang
          ? '下载万象 LTS 模型（约 400MB），所有方案共享'
          : mdlUpd
            ? `上游有新模型${g && g.remoteUpdatedAt ? `（${fmtDay(Date.parse(g.remoteUpdatedAt))}）` : ''}，点击下载覆盖`
            : g && g.remoteError
              ? '模型版本检查失败，无法判断是否有新版：可点「检查模型更新」重试'
              : g ? '已是最新版本，无需更新' : '正在检查上游模型版本…',
        on: { click: () => { ctx.runTask('rime', 'install_grammar', {}).catch(() => {}); } },
      });
      const modelLine = wanxiang
        ? el('span', { class: 'muted', text: `已安装 ${wanxiang.name}（${ctx.fmtSize(wanxiang.size)}）` })
        : el('span', { class: 'muted', text: '未安装。模型是独立共享文件，下载一次即可供所有方案启用。' });

      const sel = el('select', { style: 'max-width:220px', on: { change: (e) => { S.grammarScheme = e.target.value; S.schemeTouched = true; render(); } } },
        ((S.appearance && S.appearance.schemes) || []).map((sc) => el('option', { value: sc.id, text: sc.name, selected: S.grammarScheme === sc.id })));
      const has = applied.includes(S.grammarScheme);
      const applyBtn = el('button', {
        class: 'btn', type: 'button', text: '应用到所选方案', disabled: !wanxiang,
        title: wanxiang ? '' : '请先安装万象模型',
        on: { click: () => applyGrammar() },
      });
      const removeBtn = el('button', {
        class: 'btn', type: 'button', text: '从所选方案移除', disabled: !wanxiang || !has,
        title: !wanxiang ? '请先安装万象模型' : (has ? '' : '该方案未启用语法模型'),
        on: { click: () => removeGrammar() },
      });

      const checkBtn = el('button', {
        class: 'btn', type: 'button',
        text: S.checkingGrammar ? '⏳ 检测中…' : '⟳ 检查模型更新',
        disabled: S.checkingGrammar,
        on: { click: () => checkGrammarUpstream(true) },
      });

      return ui.card('语法模型（万象）', el('div', {}, [
        el('div', { class: 'row' }, [modelBtn, checkBtn, modelLine]),
        grammarUpstreamLine(),
        el('div', { class: 'row section' }, [
          el('span', { class: 'muted', text: '应用到方案' }), sel, applyBtn, removeBtn,
        ]),
        applied.length
          ? el('div', { class: 'muted section', text: '已启用万象的方案：' + applied.map((id) => {
              const sc = ((S.appearance && S.appearance.schemes) || []).find((x) => x.id === id);
              return sc ? sc.name : id;
            }).join(' · ') })
          : el('div', { class: 'muted section', text: '尚未有任何方案启用万象。' }),
        el('div', { class: 'muted', text: '机制说明：模型文件与方案配置相互独立——安装（下载 .gram）一次全方案共享；应用/移除 = 给所选方案写/删语法补丁并重新部署。未启用模型的方案照常打字，只是少了整句语法增强。万象拼音自带 grammar 配置，模型装好即生效，无需再「应用」。' }),
      ]));
    }

    /** 应用万象到所选方案（二次确认）。 */
    async function applyGrammar() {
      const name = (((S.appearance && S.appearance.schemes) || []).find((x) => x.id === S.grammarScheme) || {}).name || S.grammarScheme;
      const ok = await ui.confirmDialog({
        title: '应用万象语法模型', confirmLabel: '确认应用',
        body: el('div', {}, [
          el('p', { class: 'muted', text: `将为「${name}」启用万象语法模型：写入 ${S.grammarScheme}.custom.yaml 并重新部署。` }),
          el('p', { class: 'muted section', text: `只写 ${S.grammarScheme}.custom.yaml，其他方案配置不受影响。本应用不做自动备份，如需留存请先用「备份中心」备份。` }),
        ]),
      });
      if (!ok) return;
      try { await ctx.runTask('rime', 'apply_grammar', { schema: S.grammarScheme }, { confirm: true }); } catch { /* runTask 内部已 toast */ }
    }

    /** 从所选方案移除万象（二次确认）。 */
    async function removeGrammar() {
      const name = (((S.appearance && S.appearance.schemes) || []).find((x) => x.id === S.grammarScheme) || {}).name || S.grammarScheme;
      const ok = await ui.confirmDialog({
        title: '移除万象语法模型', confirmLabel: '确认移除', danger: true,
        body: el('div', {}, [
          el('p', { class: 'muted', text: `将从「${name}」移除万象语法模型：删除 ${S.grammarScheme}.custom.yaml 并重新部署。` }),
          el('p', { class: 'muted section', text: `仅删除 ${S.grammarScheme}.custom.yaml；模型文件本身与其他方案都不受影响。本应用不做自动备份，如需留存请先用「备份中心」备份。` }),
        ]),
      });
      if (!ok) return;
      try { await ctx.runTask('rime', 'remove_grammar', { schema: S.grammarScheme }, { confirm: true }); } catch { /* runTask 内部已 toast */ }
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
        el('div', { class: 'muted', text: '预览按部署后的 squirrel.yaml 渲染：候选窗底色 / 输入区 / 候选文字 / 编号 / 高亮背景 / 注释，并套用圆角、字号、编号格式与横竖排。棋盘格表示半透明底色。' }),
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
      if (!sk.hasColors) btn.append(el('div', { class: 'muted', style: 'font-size:11px', text: '该方案未定义此颜色（中性色兜底）' }));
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
          el('button', { class: 'btn btn--primary', type: 'button', text: '应用外观（预览 diff）', on: { click: applyAppearance } }),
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
          el('p', { class: 'muted', text: '将写入 Rime 目录下的 squirrel.custom.yaml。本应用不做自动备份，如需留存请先用「备份中心」备份。' }),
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
      const vocabChanged = t.action === 'install_or_update' && t.status === 'ok';
      const modelChanged = t.action === 'install_grammar' && t.status === 'ok';
      const wanxiangChanged = t.action === 'install_wanxiang' && t.status === 'ok';
      // 结论和缓存一起作废，load() 会自动复检（否则刚更新完还挂着「有新版本」）
      if (vocabChanged) { S.upstream = null; vocabUpstreamCache = { at: 0, value: null }; }
      if (modelChanged || wanxiangChanged) { S.grammarUpstream = null; grammarUpstreamCache = { at: 0, value: null }; }
      if (wanxiangChanged) { S.wanxiang = null; wanxiangCache = { at: 0, value: null }; }
      await load();
    });

    load();
  },

  unmount() { /* 订阅由 app.js 统一回收 */ },
};
