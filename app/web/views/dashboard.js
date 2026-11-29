/**
 * MacKit · 总览（Dashboard）
 *
 *   - 环境体检卡网格（与 Homebrew 页的环境卡同源：GET /api/env）
 *   - 状态灯三色；"代理别名与期望格式不一致"必须为 🟡 + 说明
 *   - 空态：可更新为 0 → 「🎉 所有 Homebrew 软件包均为最新」；tapEmpty → 专门解释文案
 *
 * 本视图只读；一切任务状态以后端为准。
 */

export default {
  id: 'dashboard',
  title: '总览',

  mount(root, ctx) {
    const { el, ui } = ctx;
    const grid = el('div', { class: 'grid grid--2 section' });
    // 「上次体检」时间戳：每次成功刷新后更新，让用户能确认体检真的跑过一次
    const envCheckedAt = el('span', { class: 'view-head__meta' });
    // 「重新体检」按钮：请求期间禁用并显示忙碌态（与 brew 视图的 envBusy 同思路），
    // 避免连点造成并发响应乱序覆盖。
    const envBtn = el('button', { class: 'btn btn--ghost', type: 'button', text: '⟳ 重新体检', on: { click: () => load(true) } });
    // MacKit 自身更新按钮（状态由 /api/selfupdate/status 驱动）
    const updBtn = el('button', { class: 'btn', type: 'button', text: '检查 MacKit 更新', on: { click: () => onUpdate() } });
    // ★「⟳ 重新检查」：自更新检查有 30 秒**防抖**（selfupdate.js 的 CHECK_MIN_INTERVAL_MS，
    //   成功结果另落盘复用），而 behind===0 时主按钮是**禁用**的 —— 于是「刚在远端提交」的用户
    //   在这 30 秒内没有任何入口强制重查。这个按钮走 ?force=1 绕过防抖
    //   （后端 /api/selfupdate/status 本来就支持 force，只是界面一直没有入口）。
    const recheckBtn = el('button', {
      class: 'btn btn--ghost', type: 'button', text: '⟳ 重新检查',
      title: '绕过 10 分钟缓存，重新 fetch 比较远端',
      on: { click: () => loadUpdate(true) },
    });

    const head = el('div', { class: 'view-head' }, [
      el('div', {}, [el('h1', { text: '总览' }), el('div', { class: 'muted', text: '环境体检' })]),
      el('div', { class: 'row' }, [
        // 环境体检为单路探测（出网由系统层 TUN 分流，不再有通道开关）。
        envCheckedAt,
        envBtn,
        updBtn,
        recheckBtn,
      ]),
    ]);
    root.append(head, grid);

    /** 最近一次 /api/env 结果（brewmeta 事件到达时要用它重渲染卡片）。 */
    let lastEnv = null;

    function lightOf(st) { return ['ok', 'warn', 'error'].includes(st) ? st : 'warn'; }

    /**
     * 「元数据同步于 X」一行：brew 元数据是「可更新」的判定依据，只由 `brew update` 刷新
     * （启动后服务端会自动同步，实测 1.7~3.2s）。显性化它，用户才知道这个数字有多新。
     */
    function metaLine() {
      const bm = ctx.state.brewMeta;
      if (!bm) return null;
      if (bm.refreshing) return el('div', { class: 'muted', text: '⟳ 正在同步元数据…' });
      const at = bm.refreshedAt ? `元数据同步于 ${ctx.fmtTime(bm.refreshedAt)}` : '元数据尚未同步过';
      if (bm.lastError) return el('div', { class: 'warn-box', text: `${at} · ⚠ 上次同步失败：${bm.lastError}` });
      return el('div', { class: 'muted', text: bm.stale ? `${at}（已过期，可在 Homebrew 管家点「重查可更新项」同步）` : at });
    }
    /**
     * 网络体检的行（单路）。
     * 出网由 Shadowrocket 的 TUN 在内核层分流，所以只探一次实际出口 —— 不再分「直连 / 代理」
     * 两条通道（那两条在 TUN 下本是同一条，且分流规则会让「两个 IP 相同」稳定误报）。
     */
    function netRows(n) {
      const rows = [['网络', n && n.ok ? '🟢 正常' : '🔴 不可达']];
      if (n && n.ok) {
        rows.push(['出口 IP', [n.ip || 'IP 信息获取失败', n.location ? ` · ${n.location}` : ''].join('')]);
        rows.push(['境外可达', n.overseas ? '🟢 是' : '🔴 否']);
      }
      return rows;
    }

    function render(e) {
      e = e || {};   // API 返回 undefined 时不能整卡抛错（会被 emit 的 try/catch 吞掉，页面永久停在「正在体检…」）
      grid.innerHTML = '';
      const b = e.brew || {}, n = e.network || {}, sh = e.shell || {}, rm = e.rime || {}, g = e.git || {}, m = e.mirror || {}, cf = e.configFile || {};
      envCheckedAt.textContent = e.checkedAt ? `环境体检 ${ctx.fmtTime(e.checkedAt)}` : '';

      // Homebrew
      const outdated = (b.outdatedFormula || 0) + (b.outdatedCask || 0);
      const brewRows = el('div', {}, [
        ui.statGrid([
          ['版本', b.version || '未检测到'],
          ['已装', `formula ${b.formulaCount || 0} / cask ${b.caskCount || 0}`],
          // 口径说明（2026-11-14）：这个数字现在与 Homebrew 管家「升级列表」同源（后端 brew 模块的
          // 纠偏计数），不再是体检路径各算一次的近似值 —— 两处数字一致是刻意保证的。
          ['可更新', el('span', {
            title: b.outdatedSource === 'brew-raw'
              ? 'brew 原始口径（brew outdated --quiet），未按应用本体版本纠偏；可能与 Homebrew 管家的升级列表略有出入。'
              : '与 Homebrew 管家「升级列表」同一口径（已按应用本体版本纠偏）。',
            text: outdated > 0 ? `${outdated} 项` : '0 项',
          })],
        ], { min: 200 }),
        ui.detailLines([['路径', b.path || '—']]),
        outdated === 0 ? el('div', { class: 'empty', style: 'padding:12px; margin-top:8px' }, [el('div', { class: 'empty__title', text: '🎉 所有 Homebrew 软件包均为最新' }), el('div', { class: 'muted', text: '无需更新' })]) : null,
        metaLine(),   // 「元数据同步于 X」：说明这个数字有多新
        b.tapEmpty ? el('div', { class: 'muted', style: 'margin-top:4px', text: 'ℹ Homebrew 7 默认不再显式列出 core / cask 等内置源，属正常现象。' }) : null,
      ].filter(Boolean));
      grid.append(ui.card('Homebrew', brewRows, { light: lightOf(b.status) }));

      // 网络
      grid.append(ui.card('网络', el('div', {}, [
        ui.statGrid(netRows(n), { min: 200 }),
        n.ok && !n.overseas
          ? el('div', { class: 'warn-box', style: 'margin-top:8px', text: '基础网络正常，但访问不了境外站点：多半是代理（如 Shadowrocket 的 TUN）没开或节点没选。' })
          : null,
      ].filter(Boolean)), { light: lightOf(n.status) }));

      // Shell（只报位置；本应用不再写 / 检查 proxy 别名）
      grid.append(ui.card('Shell', ui.statGrid([
        ['Shell', `${sh.kind || 'unknown'} · ${sh.rcFile || '未识别'}`],
      ], { min: 200 }), { light: lightOf(sh.status) }));

      // Rime
      grid.append(ui.card('Rime', el('div', {}, [
        ui.statGrid([
          ['plum / 主方案 / Squirrel', `${rm.plumExists ? '✓' : '✗'} · ${rm.mainSchemaExists ? '✓' : '✗'} · ${rm.squirrelDeployable ? '可部署 ✓' : '不可自动部署 ✗'}`],
          ['当前皮肤', rm.currentSkin || '未知'],
          ['当前布局', rm.currentLayout ? `${rm.currentLayout} · ${rm.currentOrientation || ''}` : '未知'],
        ], { min: 200 }),
        ui.detailLines([['目录', `${rm.dir || '—'} ${rm.dirExists ? '✓' : '✗'}`]]),
        !rm.mainSchemaExists ? el('div', { class: 'warn-box', style: 'margin-top:8px', text: '⚠ 未检测到主方案 rime_ice.schema.yaml，请先执行「安装 / 更新词库」。' }) : null,
      ].filter(Boolean)), { light: lightOf(rm.status) }));

      // Git
      grid.append(ui.card('Git', ui.statGrid([
        ['user.name', g.userName || '未设置'],
        ['user.email', g.userEmail || '未设置'],
        ['凭据', g.tokenExists ? '已存在' : '缺失'],
      ], { min: 200 }), { light: lightOf(g.status) }));

      // 镜像源（端口不再展示：出网由系统层 TUN 分流，MacKit 不读也不用代理端口）
      grid.append(ui.card('镜像源', el('div', {}, [
        ui.statGrid([
          ['镜像源', m.label || m.id || '—'],
        ], { min: 200 }),
        ui.detailLines([['配置文件', cf.path || '—']]),
      ]), { light: lightOf(m.status) }));

    }

    let envBusy = false;
    async function load(force) {
      if (envBusy) return;   // 并发守卫：请求期间按钮已禁用，这里再兜一层
      envBusy = true;
      const idleText = envBtn.textContent;
      envBtn.disabled = true; envBtn.textContent = '⏳ 体检中…';
      grid.innerHTML = '';
      grid.append(el('div', { class: 'view-loading', text: '正在体检…' }));
      envCheckedAt.textContent = '正在体检…';
      try {
        // refreshEnv 内部 emit('env') → 下面的订阅会渲染网格，这里不再显式 render()（避免重复渲染）
        const e = await ctx.refreshEnv(force);
        // ★ 用快照里的 checkedAt（2026-10-25 修，与 Homebrew 管家同步）：体检有 30s 缓存，
        //   用 Date.now() 会把「请求返回的时刻」当成体检时间 —— 刷新一次页面数字就变，看着像刚体检过。
        envCheckedAt.textContent = e && e.checkedAt ? `环境体检 ${ctx.fmtTime(e.checkedAt)}` : '';
      } catch (err) {
        grid.innerHTML = '';
        grid.append(el('div', { class: 'err-box', text: `体检失败：${err.message || err}` }));
        envCheckedAt.textContent = '';
      } finally {
        envBusy = false; envBtn.disabled = false; envBtn.textContent = idleText;
      }
    }

    // ============================ MacKit 自身更新 ============================
    // 状态：未检查 / 检查中 / 已是最新（禁用）/ 有新提交（可点）/ 非 git 检出（禁用）/ 检查失败
    let updateState = null;

    function syncUpdateBtn() {
      const s = updateState;
      updBtn.className = 'btn';
      updBtn.title = '';
      // ★ 用严格布尔：`!s || s.checking` 在「有 s 但没有 checking 字段」时求值为 undefined
      //   （浏览器里被 WebIDL 转成 false 看不出问题，但赋值语义不严谨）。
      const checking = !s || s.checking === true;
      recheckBtn.disabled = checking;
      recheckBtn.textContent = checking ? '检查中…' : '⟳ 重新检查';
      if (checking) { updBtn.textContent = '检查 MacKit 更新…'; updBtn.disabled = true; return; }
      if (!s.managed) {
        updBtn.textContent = '无法自动更新';
        updBtn.disabled = true;
        updBtn.title = '当前目录不是 git 检出（可能是 ZIP 下载的），请到 GitHub 重新下载最新版';
        return;
      }
      if (s.behind > 0) {
        updBtn.textContent = `更新 MacKit（${s.behind} 个新提交）`;
        updBtn.className = 'btn btn--primary';
        updBtn.disabled = false;
        updBtn.title = [s.latest && s.latest.subject, s.latest && s.latest.commit].filter(Boolean).join(' · ');
        return;
      }
      if (s.behind === 0) {
        updBtn.textContent = '已是最新';
        updBtn.disabled = true;
        updBtn.title = `已与 ${s.upstream || '远端'} 同步${s.checkedAt ? `（${ctx.fmtTime(s.checkedAt)} 检查）` : ''}`
          + '；30 秒内复用上次结果，可用右侧「重新检查」强制刷新';
        return;
      }
      // behind === null：没查到（fetch 失败 / 网络问题）
      updBtn.textContent = '检查更新';
      updBtn.disabled = false;
      updBtn.title = s.fetchError ? `上次检查失败：${s.fetchError}` : '点一下去远端查有没有新提交';
    }

    async function loadUpdate(force) {
      updateState = { checking: true };
      syncUpdateBtn();
      try { updateState = await ctx.api('GET', `/api/selfupdate/status${force ? '?force=1' : ''}`); }
      catch (err) { updateState = { managed: true, behind: null, fetchError: err.message || String(err) }; }
      syncUpdateBtn();
    }

    async function onUpdate() {
      const s = updateState || {};
      const hasNew = typeof s.behind === 'number' && s.behind > 0;
      const ok = await ui.confirmDialog({
        title: hasNew ? `确认更新 MacKit（${s.behind} 个新提交）` : '确认检查并更新 MacKit',
        confirmLabel: hasNew ? '开始更新' : '检查并更新',
        body: el('div', {}, [
          el('p', { text: hasNew ? '将通过 git 拉取最新代码：' : '会先 fetch 比较，没有新提交就什么都不改；有则执行：' }),
          el('ol', { class: 'card__rows mono' }, [
            el('li', { text: 'git fetch --prune origin' }),
            el('li', { text: 'git pull --ff-only' }),
          ]),
          el('p', { class: 'muted', text: '只用 --ff-only：不会产生 merge commit，也不会 stash / 丢弃你的本地改动。更新后需要重启 MacKit 服务。' }),
          s.dirty > 0 ? el('div', { class: 'warn-box', text: `⚠ 当前有 ${s.dirty} 处未提交改动；若与本次更新冲突，git 会拒绝，工作区保持原样。` }) : null,
        ]),
      });
      if (!ok) return;
      try { await ctx.runTask('selfupdate', 'update', {}, { confirm: true }); }
      catch { /* runTask 内部已提示 */ }
      loadUpdate(true);
    }

    ctx.on('env', (e) => { lastEnv = e; render(e); });          // 订阅由 app.js 在视图卸载时统一回收
    ctx.on('brewmeta', () => render(lastEnv));                    // 元数据同步状态变化 → 重渲染那一行
    load(false);
    loadUpdate(false);
  },

  unmount() { /* 订阅由 app.js 统一回收 */ },
};
