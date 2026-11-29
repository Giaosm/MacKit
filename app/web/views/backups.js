// MacKit · 备份中心（视图）

// WebDAV 备份区块 + 弹窗：非路由子模块（必须落在 web/ 下，由本文件相对引入；
// 切勿把它加进 app.js 的 VIEW_MODULES，否则会多出一个空白路由页）。
import { buildWebdavSection } from './backups-webdav.js';

export default {
  id: 'backups',
  title: '备份中心',

  mount(root, ctx) {
    const { el } = ctx;
    const head = el('div', { class: 'view-head' });
    const body = el('div');
    root.append(head, body);

    head.append(
      el('div', {}, [
        el('h1', { text: '备份中心' }),
        el('div', { class: 'muted', text: '把本机配置备份到你的 WebDAV 服务器（NAS）· 换电脑一键恢复' }),
      ]),
    );
    body.append(buildWebdavSection(ctx));
  },

  unmount() { /* 订阅由 app.js 统一回收 */ },
};
