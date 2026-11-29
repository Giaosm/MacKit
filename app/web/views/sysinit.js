/**
 * MacKit · 系统初始化（视图）
 *
 * 语义移植自原 `shell/proxy.sh`（参考脚本已于 2026-09-16 从仓库移除）。
 *
 * 设计要点：
 *   - 单一数据源：GET /api/sysinit/state（shell / alias / git / gitForm / tokenExists）
 *   - Git 全局配置：默认值取自 state.gitForm（后端生成，前端不写死任何个人信息）；只提交变更项。
 *   - GitHub 凭据：Token 输入 type=password，提交后立即清空；绝不回显 / 不写浏览器本地存储 / 不进日志。
 *
 * ★ 2026-11-30 删除两张卡（出网改由系统层 TUN 分流后都成了冗余）：
 *   - 「① 代理别名」：往 rc 写 `export http_proxy=127.0.0.1:<端口>` 在 TUN 下是多加一跳，
 *     端口对不上（写死 7897，实际在 1082）时终端还会直接断网。本应用不再改动 shell 配置。
 *   - 「④ 代理端口」：端口不再被任何代码读取。
 */

export default {
  id: 'sysinit',
  title: '系统初始化',

  mount(root, ctx) {
    const { el, ui, api } = ctx;
    const st = { data: null, gitInputs: new Map(), gitDraft: new Map(), userInput: null, tokenInput: null, computeChanges: () => [] };
    const head = el('div', { class: 'view-head' });
    const body = el('div');
    root.append(head, body);

    // ============================ 数据加载 ============================
    async function load() {
      body.innerHTML = '';
      body.append(el('div', { class: 'view-loading', text: '正在读取系统状态…' }));
      try { st.data = await api('GET', '/api/sysinit/state'); }
      catch (err) { body.innerHTML = ''; body.append(el('div', { class: 'err-box', text: `读取失败：${err.message || err}` })); return; }
      render();
    }

    function render() {
      const d = st.data || {};
      head.innerHTML = '';
      head.append(
        el('div', {}, [
          el('h1', { text: '系统初始化' }),
          el('div', { class: 'muted', text: 'Git 全局配置与 GitHub 凭据。出网由系统层（如 Shadowrocket 的 TUN）分流，本页不再改动 shell 配置或代理端口。' }),
        ]),
      );
      body.innerHTML = '';
      body.append(gitSection(d.gitForm || [], d.git || {}), tokenSection(d));
    }

    // ============================ Git 全局配置 ============================
    function gitSection(gitForm, git) {
      const rows = el('div', { class: 'card__rows' });
      st.gitInputs.clear();
      for (const f of gitForm) {
        const cur = f.current == null ? '' : String(f.current);
        // 优先回显用户草稿：done → load() → render() 会重建本卡，若只用服务端值，
        // 「已填但未点应用」的用户名/邮箱会被静默清空。
        const draft = st.gitDraft.has(f.key) ? st.gitDraft.get(f.key) : cur;
        const input = el('input', { type: 'text', value: draft, placeholder: f.placeholder || '', style: 'flex:1; min-width:180px', on: { input: (e) => { st.gitDraft.set(f.key, e.target.value); refreshGitHint(); } } });
        st.gitInputs.set(f.key, { input, current: cur, key: f.key });
        rows.append(el('div', { class: 'field__row' }, [
          el('span', { class: 'mono nowrap', style: 'width:120px', text: f.key }),
          input,
          el('span', { class: 'muted nowrap', text: `当前: ${cur === '' ? '未设置' : cur}` }),
        ]));
      }
      st.computeChanges = () => {
        const out = [];
        for (const rec of st.gitInputs.values()) { const v = rec.input.value.trim(); if (v !== rec.current) out.push({ key: rec.key, value: v }); }
        return out;
      };
      const hint = el('div', { class: 'muted section' });
      refreshGitHint = () => { const n = st.computeChanges().length; hint.textContent = n ? `将修改 ${n} 项 / 跳过 ${st.gitInputs.size - n} 项（值未变化）` : '无变更项（所有输入与当前值一致）'; };
      const card = ui.card('Git 全局配置', el('div', {}, [
        el('div', { class: 'muted', text: '默认值来自系统建议（用户名由当前账号生成，邮箱留空），可自行修改；代理类键在 TUN 下通常应留空。' }),
        rows, hint,
        el('div', { class: 'row' }, [el('button', { class: 'btn btn--primary', type: 'button', text: '应用变更', on: { click: applyGit } })]),
      ]), { light: git.installed ? 'ok' : 'warn' });
      // 延后一拍等 DOM 落地再量宽度；期间若已切走视图，就不再操作脱离文档的节点
      setTimeout(() => { if (card.isConnected) refreshGitHint(); }, 0);
      return card;
    }
    let refreshGitHint = () => {};

    async function applyGit() {
      const changes = st.computeChanges();
      if (!changes.length) { ui.toast('warn', '没有需要应用的变更项（所有输入与当前值一致）'); return; }
      const ok = await ui.confirmDialog({
        title: `确认应用 Git 全局配置（${changes.length} 项）`, confirmLabel: '应用变更',
        body: el('div', {}, [
          el('p', { text: '将执行：' }),
          el('ul', {}, changes.map((c) => el('li', { class: 'mono', text: `git config --global ${c.key} ${c.value}` }))),
          el('p', { class: 'muted', text: `跳过 ${st.gitInputs.size - changes.length} 项（值未变化）` }),
        ]),
      });
      if (ok) { try { await ctx.runTask('sysinit', 'apply_git_config', { changes }, { confirm: true }); } catch { /* runTask 内部已 toast */ } }
    }

    // ============================ GitHub 凭据 ============================
    function tokenSection(d) {
      st.userInput = el('input', { type: 'text', placeholder: 'GitHub 用户名', style: 'min-width:180px', autocomplete: 'off' });
      st.tokenInput = el('input', { type: 'password', placeholder: 'ghp_…（不会回显）', style: 'min-width:240px', autocomplete: 'off' });
      const steps = el('ol', { class: 'card__rows muted' }, [
        el('li', { text: '1. 打开 GitHub 设置 → Developer settings' }),
        el('li', { text: '2. Personal access tokens → Tokens (classic) → Generate new token' }),
        el('li', { text: '3. 勾选 repo 权限' }),
        el('li', { text: '4. 生成并复制以 ghp_ 开头的字符串' }),
      ]);
      const btn = el('button', {
        class: 'btn btn--primary', type: 'button', text: '写入钥匙串',
        on: {
          click: async () => {
            const username = st.userInput.value.trim();
            const token = st.tokenInput.value;
            if (!username || !token) { ui.toast('warn', '请填写用户名与 Token'); return; }
            const ok = await ui.confirmDialog({
              title: '确认写入 GitHub 凭据', confirmLabel: '写入钥匙串',
              body: el('div', {}, [
                el('p', { text: `用户名：${username}` }),
                el('p', { class: 'muted', text: 'Token 将仅写入 macOS 钥匙串（git credential-osxkeychain），不落盘、不进日志。' }),
              ]),
            });
            if (!ok) return;
            try { await ctx.runTask('sysinit', 'store_token', { username, token }, { confirm: true }); }
            catch { /* runTask 内部已 toast */ }
            finally { st.tokenInput.value = ''; /* 提交后立即清空，绝不回显 / 不落浏览器本地存储 */ }
          },
        },
      });
      return ui.card('GitHub 凭据', el('div', {}, [
        el('div', { class: 'muted', text: d.tokenExists ? '状态：🟢 检测到已有凭据' : '状态：⚠ 凭据缺失' }),
        steps,
        // 三个控件排一行：原先全塞在一条 .field__row 里，窗口一窄就换行，
        // 按钮被挤成三行竖排（「写入/钥匙/串」），输入框也各自错位。
        el('div', {
          style: 'display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1.6fr) auto; gap:var(--space-3); align-items:end; margin-top:var(--space-3)',
        }, [
          el('div', { class: 'field', style: 'margin:0' }, [el('span', { class: 'muted', style: 'font-size:12px', text: '用户名' }), st.userInput]),
          el('div', { class: 'field', style: 'margin:0' }, [el('span', { class: 'muted', style: 'font-size:12px', text: 'Token' }), st.tokenInput]),
          btn,
        ]),
        el('div', { class: 'muted', text: '🔒 Token 仅写入 macOS 钥匙串，不落盘、不经过任何配置文件；提交后输入框立即清空。' }),
      ]), { light: d.tokenExists ? 'ok' : 'warn' });
    }

    // 任务结束后刷新状态（别名 / Git / Token 状态可能变化）
    // Git 输入框的草稿由 st.gitDraft 兜住：render 重建时优先回显用户已填但未应用的值。
    ctx.on('done', (t) => { if (t && t.module === 'sysinit') load(); });

    load();
  },

  unmount() { /* 订阅由 app.js 统一回收 */ },
};
