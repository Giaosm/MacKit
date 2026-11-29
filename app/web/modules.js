// MacKit · 模块清单（**前后端唯一事实源**）
export const MODULES = Object.freeze([
  {
    id: 'sysinit',
    title: '系统初始化',
    icon: 'gear',
    view: './views/sysinit.js',
    backend: 'sysinit.js',
  },
  {
    id: 'rime',
    title: 'Rime 输入法',
    icon: 'ime',
    view: './views/rime.js',
    backend: 'rime.js',
  },
  {
    id: 'unseal',
    title: '应用解隔离',
    icon: 'lock',
    view: './views/unseal.js',
    backend: 'unseal.js',
  },
  {
    // LibreTV：托管官方 Next.js standalone 预构建包（下载 → 解压 → 常驻子进程）。
    // 不内置任何点播 / 直播源，只把官方包体跑起来；安装 / 更新要连 GitHub（是否走代理由系统层决定）。
    id: 'libretv',
    title: 'LibreTV',
    icon: 'film',
    view: './views/libretv.js',
    backend: 'libretv.js',
  },
  {
    id: 'backup',          // 后端注册表键与 runTask('backup', …) 用这个
    viewId: 'backups',     // 前端路由 #/backups
    title: '备份中心',
    icon: 'backups',
    view: './views/backups.js',
    backend: 'backup.js',
  },
  {
    // 没有独立页面、也不占侧边栏：入口是**顶栏**的版本号胶囊（见 app.js 的 initUpdateChip）。
    id: 'selfupdate',
    title: 'MacKit 自更新',
    icon: null,
    view: null,
    backend: 'selfupdate.js',
    nav: false,
  },
]);

/** 侧边栏顺序 = 清单顺序（过滤掉 nav:false 的）。 */
export const NAV_MODULES = MODULES.filter((m) => m.nav !== false);

/** 后端模块 id → 文件名。 */
export const BACKEND_MODULES = MODULES.filter((m) => m.backend);
