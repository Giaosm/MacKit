// MacKit · 备份中心 · 本地备份与 WebDAV 备份（非路由模块）

// 构建「备份与恢复」卡片：左侧本地文件导入导出，右侧 WebDAV 云端备份。
export function buildBackupSection(ctx) {
  const { el, ui } = ctx;

  const fileInput = el('input', {
    type: 'file', accept: '.json,application/json', style: 'display:none',
    on: {
      change: (e) => {
        const file = e.target.files && e.target.files[0];
        e.target.value = '';
        if (file) importLocal(ctx, file);
      },
    },
  });
  const exportBtn = ui.button({ label: '⬇ 导出到本地', kind: 'primary', onClick: () => exportLocal(ctx, exportBtn) });
  const importBtn = ui.button({ label: '⬆ 从本地导入', onClick: () => pickImportFile(ctx, fileInput) });

  const backupBtn = ui.button({ label: '备份', kind: 'primary', onClick: () => runBackup(ctx, backupBtn) });
  const recordsBtn = ui.button({ label: '查看记录', onClick: () => openRecordsModal(ctx) });
  const configBtn = ui.button({ label: '配置 WEBDAV', onClick: () => openSettingsModal(ctx) });

  return ui.card('备份与恢复', el('div', {}, [
    el('div', { class: 'muted', text: '备份范围：Rime 用户数据（自造词 / 词频 / 万象手动排序 / 自定义短语表）。方案、词库、皮肤与语法模型可重新下载，不包含在备份中。' }),
    el('div', { class: 'split-cols', style: 'margin-top:var(--space-4)' }, [
      el('div', {}, [
        el('div', { class: 'card__title', style: 'font-size:13px; margin-bottom:var(--space-2)', text: '本地备份' }),
        el('div', { class: 'muted', style: 'font-size:13px', text: '导出为一个 JSON 文件，或选择之前导出的文件导入恢复。' }),
        el('div', { class: 'row', style: 'margin-top:var(--space-3)' }, [exportBtn, importBtn, fileInput]),
        el('div', { class: 'muted', style: 'margin-top:var(--space-2); font-size:12px', text: '导入前会自动把当前数据另存到 ~/.mackit/backups/；与 WebDAV 备份格式互通。' }),
      ]),
      el('div', { class: 'split-cols__line' }),
      el('div', {}, [
        el('div', { class: 'card__title', style: 'font-size:13px; margin-bottom:var(--space-2)', text: 'WebDAV 备份' }),
        el('div', { class: 'muted', style: 'font-size:13px', text: '上传到自己的 WebDAV；换机后可从备份记录里恢复。' }),
        el('div', { class: 'row row--between', style: 'margin-top:var(--space-3)' }, [
          el('div', { class: 'row' }, [backupBtn, recordsBtn]),
          configBtn,
        ]),
        el('div', { class: 'muted', style: 'margin-top:var(--space-2); font-size:12px', text: '保存在 WebDAV 的 MacKit/ 目录；恢复前会自动把当前数据再传一份到云端。' }),
      ]),
    ]),
  ]));
}

async function withBusyButton(ctx, btn, busyLabel, fn) {
  if (!btn || btn.disabled) return;
  const idle = btn.textContent;
  ctx.ui.setButton(btn, { label: busyLabel, disabled: true });
  try { await fn(); } finally { ctx.ui.setButton(btn, { label: idle, disabled: false }); }
}

function toastTaskResult(ui, task, { ok, cancelled, fail }) {
  if (task.status === 'ok') ui.toast('ok', ok);
  else if (task.status === 'cancelled') ui.toast('warn', cancelled);
  else ui.toast('err', fail);
}

async function exportLocal(ctx, btn) {
  await withBusyButton(ctx, btn, '⏳ 导出中…', async () => {
    try {
      await ctx.downloadFile('/api/backup/export', 'mackit-backup.json');
      ctx.ui.toast('ok', '已导出本地备份');
    } catch (err) {
      ctx.ui.toast('err', err.message || '导出失败');
    }
  });
}

function pickImportFile(ctx, fileInput) {
  if (ctx.state.running) { ctx.ui.toast('warn', '有任务正在运行，请等待结束后再导入'); return; }
  fileInput.click();
}

async function importLocal(ctx, file) {
  const { el, ui } = ctx;
  const ok = await ui.confirmDialog({
    title: '从本地文件导入？',
    confirmLabel: '确认导入',
    body: el('div', {}, [
      el('p', { class: 'muted', text: `将从「${file.name}」恢复：自造词、词频、万象手动排序与自定义短语表。` }),
      el('div', { class: 'err-box section', text: '⚠ 会覆盖本机对应的用户数据；导入前会先把当前数据另存到 ~/.mackit/backups/。' }),
    ]),
  });
  if (!ok) return;

  let text;
  try { text = await file.text(); }
  catch { ui.toast('err', '读取本地文件失败'); return; }

  let staged;
  try { staged = await ctx.apiRaw('POST', '/api/backup/upload', text); }
  catch (err) { ui.toast('err', err.message || '备份文件校验失败'); return; }

  try {
    const t = await ctx.runTask('backup', 'local_import', { id: staged.id }, { confirm: true });
    if (t === null) return;
    toastTaskResult(ui, t, {
      ok: `已从本地文件导入「${file.name}」`, cancelled: '导入已取消', fail: '导入失败，请查看日志',
    });
  } catch { /* runTask 内部已 toast */ }
}

// 立即备份：直接跑 `webdav_backup`（新增文件、不覆盖本机任何东西，故无需二次确认）。
async function runBackup(ctx, btn) {
  await withBusyButton(ctx, btn, '⏳ 备份中…', async () => {
    try {
      const t = await ctx.runTask('backup', 'webdav_backup', {});
      if (t === null) return; // 已有任务在运行，runTask 内部已 toast 提示
      toastTaskResult(ctx.ui, t, {
        ok: '已备份到 WebDAV', cancelled: '备份已取消', fail: '备份失败，请查看日志',
      });
    } catch {
      /* runTask 提交失败时内部已 toast，这里不重复 */
    }
  });
}

// 弹窗 A：WebDAV 备份记录。
function openRecordsModal(ctx) {
  const { el, ui, api } = ctx;

  const statEl = el('span', { class: 'muted' });
  const host = el('div');
  const refreshBtn = ui.button({ label: '⟳ 刷新', sm: true, onClick: () => load() });
  let busy = false;

  const setStat = (text) => { statEl.textContent = text || ''; };

  const body = el('div', {}, [
    el('div', { class: 'row row--between section' }, [statEl, refreshBtn]),
    host,
  ]);

  async function load() {
    if (busy) return;
    busy = true;
    // 刷新按钮的可见反馈（本项目原则：任何刷新按钮都不能「点了没反应」）
    ui.setButton(refreshBtn, { label: '⏳ 刷新中…', disabled: true });
    setStat('');
    host.replaceChildren();
    host.append(el('div', { class: 'view-loading', text: '正在读取远程备份…' }));
    try {
      const data = await api('GET', '/api/webdav/backups');
      if (!host.isConnected) return; // 竞态：用户已关闭弹窗 → 不写 DOM
      renderList(data);
    } catch (err) {
      if (!host.isConnected) return;
      setStat('');
      host.replaceChildren();
      host.append(el('div', { class: 'err-box', text: `读取失败：${err.message || err}` }));
      host.append(el('div', { class: 'muted section', text: '请检查「配置 WEBDAV」中的地址与凭据，或稍后点「刷新」重试。' }));
    } finally {
      busy = false;
      if (refreshBtn.isConnected) ui.setButton(refreshBtn, { label: '⟳ 刷新', disabled: false });
    }
  }

  function renderList(data) {
    host.replaceChildren();
    if (!data || data.configured === false) {
      setStat('');
      host.append(ui.empty({
        icon: '☁',
        title: '尚未配置 WebDAV',
        text: '先在「WebDAV 设置」里填写服务器地址，之后即可在这里查看远程备份记录。',
        actions: [{ label: '去配置', kind: 'primary', onClick: () => openSettingsModal(ctx) }],
      }));
      return;
    }
    const items = Array.isArray(data.items) ? data.items.slice() : [];
    // 服务端已按时间倒序；这里再兜一次，容错任何顺序
    items.sort((a, b) => (Number(b.lastModified) || 0) - (Number(a.lastModified) || 0));
    const latest = items.length ? (Number(items[0].lastModified) || 0) : 0;
    setStat(items.length
      ? `共 ${items.length} 份备份 · 最近 ${ctx.fmtRel(latest) || '—'}`
      : '共 0 份备份');

    if (!items.length) {
      host.append(ui.empty({
        icon: '📭',
        title: '暂无远程备份',
        text: '点区块里的「备份」即可把 Rime 用户数据上传到这里；文件名带时间戳，不会覆盖历史备份。',
      }));
      return;
    }
    const list = el('div', { class: 'wvd-list' });
    for (const it of items) list.append(recordRow(it));
    host.append(list);
  }

  /** 单条记录行：主行文件名（.mono），副行完整时间 + 大小，右侧 [恢复] [删除]。 */
  function recordRow(it) {
    const ts = Number(it.lastModified) || 0;
    const full = ctx.fmtDateTime(ts);
    const nameEl = el('div', { class: 'mono', text: it.name, title: full });
    const metaEl = el('div', { class: 'muted', text: [full, ctx.fmtSize(it.size)].join(' · ') });
    const restoreBtn = ui.button({ label: '恢复', sm: true, onClick: () => doRestore(it) });
    const delBtn = ui.button({ label: '删除', sm: true, kind: 'danger', onClick: () => doDelete(it) });
    return el('div', { class: 'row row--between wvd-item' }, [
      el('div', { style: 'min-width:0' }, [nameEl, metaEl]),
      el('div', { class: 'row wvd-item__ops' }, [restoreBtn, delBtn]),
    ]);
  }

  // 恢复：危险确认 → 任务流。
  async function doRestore(it) {
    const ok = await ui.confirmDialog({
      title: '从 WebDAV 恢复备份',
      confirmLabel: '确认恢复',
      body: el('div', {}, [
        el('p', { class: 'muted', text: `将从远程下载「${it.name}」并恢复：自造词、词频、万象手动排序与自定义短语表；完成后自动重新部署输入法。` }),
        el('div', { class: 'err-box section', text: '⚠ 会覆盖本机对应的用户数据；恢复前会自动把当前数据再传一份到云端。' }),
      ]),
    });
    if (!ok) return;
    try {
      const t = await ctx.runTask('backup', 'webdav_restore', { name: it.name }, { confirm: true });
      if (t === null) return; // 已有任务在运行，runTask 内部已 toast（finally 仍会重开记录弹窗）
      toastTaskResult(ui, t, {
        ok: `已从 WebDAV 恢复「${it.name}」`, cancelled: '恢复已取消', fail: '恢复失败，请查看日志',
      });
    } catch { /* runTask 内部已 toast */ }
    finally {
      // 记录弹窗已被危险确认顶掉（同屏单例）→ 无论如何都重新打开，拉取最新列表与统计行
      openRecordsModal(ctx);
    }
  }

  /** 删除：危险确认 → 任务流 → 任务结束后重开记录弹窗刷新列表与统计行。 */
  async function doDelete(it) {
    const ok = await ui.confirmDialog({
      title: '删除远程备份',
      confirmLabel: '确认删除',
      body: el('div', {}, [
        el('p', { class: 'muted', text: `将删除 WebDAV 服务器上的「${it.name}」。` }),
        el('div', { class: 'err-box section', text: '⚠ 此操作不可撤销。' }),
      ]),
    });
    if (!ok) return;
    try {
      const t = await ctx.runTask('backup', 'webdav_delete', { name: it.name }, { confirm: true });
      if (t === null) return; // 已有任务在运行，runTask 内部已 toast（finally 仍会重开记录弹窗）
      toastTaskResult(ui, t, {
        ok: `已删除「${it.name}」`, cancelled: '删除已取消', fail: '删除失败，请查看日志',
      });
    } catch { /* runTask 内部已 toast */ }
    finally {
      // 记录弹窗已被危险确认顶掉（同屏单例）→ 无论如何都重新打开，拉取最新列表与统计行
      openRecordsModal(ctx);
    }
  }

  ui.modal({ title: 'WebDAV 备份记录', body });
  load();
}

// 弹窗 B：WebDAV 设置。
function openSettingsModal(ctx) {
  const { el, ui, api } = ctx;

  const bodyHost = el('div');
  const statusEl = el('div', { class: 'muted section' });
  let form = null;
  let saving = false;

  const setStatus = (text) => { statusEl.textContent = text || ''; };

  function renderForm(cfg) {
    bodyHost.replaceChildren();
    const urlInput = el('input', {
      type: 'text', placeholder: 'https://nas.example.com/dav/',
      value: cfg.url || '', autocomplete: 'off',
    });
    const userInput = el('input', {
      type: 'text', placeholder: '（可选）用户名', value: cfg.username || '', autocomplete: 'off',
    });
    // 密码绝不回填：已保存过则留空 + 占位文案
    const passInput = el('input', {
      type: 'password', value: '', autocomplete: 'new-password',
      placeholder: cfg.hasPassword ? '已保存，如需修改请输入新密码' : '（未设置）',
    });
    const toggleBtn = ui.button({
      label: '显示',
      sm: true,
      onClick: () => {
        const show = passInput.type === 'password';
        passInput.type = show ? 'text' : 'password';
        ui.setButton(toggleBtn, { label: show ? '隐藏' : '显示' });
      },
    });
    const tlsChk = el('input', { type: 'checkbox', checked: !!cfg.allowInsecureTLS });

    // http://（明文）实时告警
    const httpWarn = el('div');
    const refreshHttpWarn = () => {
      httpWarn.replaceChildren();
      if (/^http:\/\//i.test(urlInput.value.trim())) {
        httpWarn.append(el('div', { class: 'warn-box section', text: '未加密：凭据将以 Base64 明文传输，建议改用 https。' }));
      }
    };
    urlInput.addEventListener('input', refreshHttpWarn);

    bodyHost.append(
      el('div', { class: 'field' }, [
        el('label', { class: 'muted', text: '服务器地址（WebDAV 根目录 URL）' }),
        urlInput,
      ]),
      httpWarn,
      el('div', { class: 'field' }, [
        el('label', { class: 'muted', text: '用户名' }),
        userInput,
      ]),
      el('div', { class: 'field' }, [
        el('label', { class: 'muted', text: '密码' }),
        el('div', { class: 'field__row' }, [passInput, toggleBtn]),
      ]),
      el('div', { class: 'field' }, [
        el('label', { class: 'check' }, [
          tlsChk,
          el('span', { text: '允许自签名证书（不校验证书）' }),
        ]),
        el('div', { class: 'muted', text: '勾选后将不校验证书，存在中间人风险；仅在自建 NAS 使用自签名证书时启用。' }),
      ]),
      el('div', { class: 'muted', text: '备份会存到该地址下的 MacKit/ 目录；保存后会自动做一次连通性探测。' }),
    );

    form = { urlInput, userInput, passInput, tlsChk };
    refreshHttpWarn();
  }

  async function load() {
    bodyHost.replaceChildren();
    bodyHost.append(el('div', { class: 'view-loading', text: '正在读取 WebDAV 配置…' }));
    try {
      const cfg = await api('GET', '/api/webdav/config');
      if (!bodyHost.isConnected) return; // 竞态：用户已关闭弹窗
      renderForm(cfg || {});
    } catch (err) {
      if (!bodyHost.isConnected) return;
      bodyHost.replaceChildren();
      bodyHost.append(el('div', { class: 'err-box', text: `读取配置失败：${err.message || err}` }));
    }
  }

  async function save() {
    if (saving || !form) return;
    saving = true;
    setStatus('正在保存…');

    // 只发送用户实际填写的字段：密码留空则不带 password（保持原密码不变）
    const patch = {
      url: form.urlInput.value.trim(),
      username: form.userInput.value,
      allowInsecureTLS: form.tlsChk.checked,
    };
    const pwd = form.passInput.value;
    if (pwd) patch.password = pwd;

    try {
      await api('PUT', '/api/webdav/config', patch);
    } catch (err) {
      setStatus('');
      ui.toast('err', err.message || '保存失败');
      saving = false;
      return;
    }

    if (pwd) {
      // 已保存则清空输入框，绝不把密码留在 DOM 里
      form.passInput.value = '';
      form.passInput.placeholder = '已保存，如需修改请输入新密码';
    }

    // 保存成功后自动做一次连通性探测（界面上不另设「连接」按钮，就地把结果告诉用户）
    setStatus('正在探测连接…');
    try {
      await api('GET', '/api/webdav/backups');
      if (bodyHost.isConnected) setStatus('已保存 · 连接正常');
      ui.toast('ok', '已保存，连接正常');
    } catch (err) {
      if (bodyHost.isConnected) setStatus('');
      ui.toast('err', err.message || '已保存，但连接失败');
    }
    saving = false;
  }

  ui.modal({
    title: 'WebDAV 设置',
    body: el('div', {}, [bodyHost, statusEl]),
    actions: [
      { label: '取消', kind: 'ghost' },
      { label: '保存', kind: 'primary', onClick: () => { save(); } },
    ],
  });
  load();
}
