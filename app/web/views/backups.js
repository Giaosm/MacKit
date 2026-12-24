// MacKit · 备份中心（视图）

// 备份与恢复卡片 + WebDAV 弹窗：非路由子模块（必须落在 web/ 下，由本文件相对引入；
// 切勿把它加进 app.js 的 VIEW_MODULES，否则会多出一个空白路由页）。
import { buildBackupSection } from './backups-webdav.js';

export default {
  id: 'backups',
  title: '备份中心',

  mount(root, ctx) {
    const { el } = ctx;
    const head = el('div', { class: 'view-head' });
    const body = el('div');
    root.append(head, body);

    head.append(el('h1', { text: '备份中心' }));
    body.append(buildBackupSection(ctx));
  },

  unmount() { /* 订阅由 app.js 统一回收 */ },
};
