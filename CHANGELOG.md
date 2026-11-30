# 变更记录

> **这个文件是「什么时候改了什么、为什么」的唯一入口。**
>
> 代码注释里只留**约束、反直觉点与事故教训**（"为什么必须这样做"），时间线放这里 ——
> 早先这些历史散落在源码注释里（18,000 行代码中有 163 行带日期、"此前" 52 处），
> 读代码时噪音很大。以后新增改动请写在本文件，不要在代码里追加"2026-xx-xx 修"。

## 未发布

### 移除备份中心 / WebDAV（2026-12-01）
- 删除 `lib/backup.js`、`lib/webdav.js`、`views/backups.js`、`views/backups-webdav.js`，
  一并清掉 server 路由与 DAV 错误码、store 的 `webdav.json` 读写、`paths.WEBDAV_JSON`、
  侧边栏入口与图标、README / 卸载脚本里的相关说明。
- `~/.mackit/webdav.json` 是用户数据，不随代码一起删。

### 语法模型按方案独立开关（2026-12-01）
- 一个 `.gram` 文件是共享的，但「用不用」写在各方案自己的配置里：万象包内自带 `grammar:`，雾凇默认没有。
  「语法模型」卡片现在列出所有已装拼音方案，每个一行开关，并标明来源（方案自带 / 用户补丁 / 未启用）。
- 开关只改 `<方案>.custom.yaml` 的 `patch.grammar`，不动方案包本体 —— 否则更新整包就把开关冲掉了。
  开启写完整参数块，关闭写 `grammar: null`。
- 两种写法都用 `rime_deployer` 在临时目录实跳过：`patch` 能给没有 `grammar` 的方案**新增**该段，
  `grammar: null` 能把方案自带的 `grammar` 段整段删掉（`{}` 会留个空 map，不如 null 干净）。
- 新增 `GET /api/rime/grammar`（纯本地读取，不需要 UI 触发 guard）与 `toggle_grammar` 任务。

### 恢复雾凇拼音，与万象并存可切换（2026-12-01）
- 新增雾凇拼音（iDvel/rime-ice）安装：**直接拉 main 分支快照**（`codeload .../zip/refs/heads/main`），
  不走 release —— 官方正式包停在 `2026.06.30`（半年不发版），`nightly` 又是不在 release 列表里的隐藏 tag，
  两者都不能当稳定来源。8 个可选主方案（全拼 / 自然码 / 小鹤 / 微软 / 搜狗 / ABC / 加加 / 紫光）。
- 更新判定：装完把上游 `HEAD` 的提交号记进 `~/.mackit/cache/rime-ice-install.json`，
  之后用 `git ls-remote` 比对（几 KB）。三态输出：`true` 最新 / `false` 有新提交 / `null` 判断不了（没有基线），
  界面按三态分别措辞，绝不在查不到时冒充"已是最新"。
- main 快照要多做两步：解压时排除 `others/`（里面有非 ASCII 文件名，`unzip` 会报 truncated 并退出非 0），
  铺入时过滤 `.github/`、`build/`、`README.md`、`AGENTS.md`、`LICENSE`（目录要连自己一起匹配，否则留空目录）。
- 两套发行版共用同一个 Rime 目录、互不删除对方文件：装谁就把谁置顶到 `schema_list`，
  另一套的方案仍留在选单里，按 F4 即可切；切回另一套要重装一次（`default.yaml` 等同名文件会被覆盖）。
- 主方案判定改为「优先当前生效方案」，否则换发行版后会报成上一个（`wanxiangInstalledSchema` / `riceInstalledSchema`）。
- 备份恢复的「方案是否已装」判定两套都认。

### Rime 只保留万象拼音（2026-11-30）
- 移除雾凇拼音（rime-ice）整条链路：plum 安装（`~/plum`、`rime-install`）、8 个方案表、词库上游检测、语法补丁合并/移除
  机制（约 200 行）、`/api/rime/upstream`、前端「词库」卡片与方案下拉。
- 新增万象拼音整包安装：官方 release zip（Base / Lite / Pure / 小鹤 / 自然码辅助码）→ 解压进 `~/Library/Rime` → 缺模型则补下 → 重新部署。
  压缩包与解压结果只活在 `~/.mackit/cache` 临时目录里，装完即删；同名文件直接覆盖，不留备份。
- 方案选单兜底：若 `default.custom.yaml` 用 patch 覆盖了 `schema_list`（会整段盖掉包内 default.yaml，表现为「装完一点变化都没有」），
  同步把万象插到首位，并清掉指向不存在方案的死条目。
- 主方案判定、状态接口、备份收集/恢复都只认万象；恢复时若本机没装万象会提示先装。
- 安装前校验运行环境：Squirrel 未安装 → 直接拦下并给出下载 / 添加到输入法的步骤；
  插件目录里没有 `librime-lua.dylib`（万象的 lua 依赖，官方 pkg 位于 `Contents/Frameworks/rime-plugins/`）也拦下
  （目录不存在时判不了，只提示不拦）。状态卡改为显示 Squirrel 版本，缺环境时「安装万象拼音」按钮锁灰；
  模型下载同样先校验，并自建 Rime 目录。
- 提示补上首次安装鼠须管后必须注销/重启一次（系统才会把它注册成输入法），
  否则「设置里添加输入法」这一步会静默失败。同页只讲一次：完整步骤放状态卡，
  「万象拼音」卡片只说明按钮为何锁灰；后端把「安装」与「启用」拆成两个复用片段。

### 移除「音乐下载」模块（2026-10-09）
- 删除 `lib/music.js`、`lib/music/`（bridge.py / sources / session / stream / env / ndjson）、`web/views/music.js`，
  并清理 12 个文件里的引用：路由与在线播放/封面/音视频缓存处理器、11 个配置键与 4 个校验助手、
  Python 环境路径、命令白名单里两个**只为它开的放宽层**、导航项、236 行音乐样式、README 章节。
- 规模：JS 18,545 → 12,732 行（**−31%**）；接口从 36 个降到 28 个。用户数据（`~/.mackit/py`、音频缓存）另行清理。
- 副作用是好的：`exec.js` 的解释器白名单放宽层随模块一起删掉，可执行的来源只剩 BIN_MAP 与 ABSOLUTE_ALLOWED。

### 工程配套（2026-10-09）
- 新增 `app/test/`（Node 自带测试器，零依赖）：版本工具、通道策略、Rime 外观解析、cask 版本判定，19 个用例；
  `npm test` 跑测试，`npm run check` 做全量语法检查。
- 新增本文件，把变更史从代码注释里搬出来。

## 2026-10-08
- **brew**：上游版本探测新增第二个来源 —— 应用自带的 Sparkle 更新源（`SUFeedURL`）。
  此前只认 cask url 里的 github.com，像 input-source-pro 这类 url/homepage 都不是 GitHub 的 cask 会整类漏掉。
  appcast 常 307 跳到 GitHub release 资产，因此先 HEAD 解析跳转目标再按最终主机选通道（否则白等满 `--max-time`，实测整次查询 23s → 5s）。
- **brew**：修 cask 升级**漏报** —— `sameAsCask` 的约定 C 由「前缀判定」改为「前三段相同 or 完整相等」，
  「应用 1.2 / cask 1.2.5」不再被判成同一版；同时保住 codebuddy-cn 那类「同一版」不被误报成可更新。
- **brew**：应用真实版本读取加单次查询缓存；读不到版本时仍列出但打 `unverified` 标记（不再假装核对过）。
- **web**：SSE 断流后的兜底轮询加 15 分钟上限（否则后端进程已死时会一直每 2s 轮询）。

## 2026-09-30
- 「代码已换新」横幅两条合并为一条、只给一个按钮（重启会自动刷新页面，不需要用户判断先点哪个）。
- 全项目审计修复（4×P0 / 20+×P1 / 30+×P2）、清理死代码。

## 2026-09-25
- 死代码与错误注释清理；版本比较收敛到 `lib/version.js`。
- 修 wechat 漏报；修「总览可更新计数静默为 0」（`--greedy-latest` 不被支持时回落并告警）。
- Rime：`readBeforeOverwrite` 护栏（读不到就中止，避免把用户配置覆盖成几行补丁）；语法补丁支持 plum 的 `- patch/+:` 写法；
  `patch_yaml` 保留行尾注释、支持嵌套写法；移除补丁失败时改抛 FORBIDDEN（此前误报 500）。
- 解隔离：`xattr` 退出码三义区分（无属性 / 路径不存在 / 权限不足），不再把「读不到」当「无隔离」。
- WebDAV：写入口校验地址形状（协议 / userinfo / 查询串与片段）；`remoteDirUrl` 用 origin+pathname 重建。
- 服务端：`queryInfo` 的参数白名单（挡 `--json=v2` 这类以 `-` 开头的取值注入）；`ERR.SKIP` 收编；解隔离预检改 `path=` 多值（兼容旧的 `paths=|`）。
- 端口保存改用写入返回值回显；rc 与端口改动后作废环境体检缓存。

## 2026-09-22
- **每模块网络通道档位**（`lib/netpolicy.js`）：auto / proxy_first / direct_first，替代原来那个无人读取的全局 `defaultChannel`。
- **brew**：以应用真实版本判定可更新；自带更新（auto_updates）的应用照常参与 brew 升级；
  修复 auto_updates 应用被 brew **反向降级**的事故；新增上游版本探测。
- 删除整个 DeepSeek Harness（dsh）模块及其引用（此前刚修过它的更新频道与回滚）。

## 2026-09-21
- brew：启动后自动同步元数据（`brew update`，实测 1.7~3.2s），让「可更新 N 项」重开即为真值。
- brew：上游滞后核对剥离 Homebrew revision（`1.5.7_1`）。
- 解隔离：移除拖拽、新增 /Applications 扫描、4 板块合并为单卡片、修「已允许应用误报」。
- 自更新：检查改为「每次打开都重查」（10 分钟缓存 → 30 秒防抖）。
- 前端：设计系统重做（衬线标题、暖纸／墨黑双主题）。

## 2026-09-20
- 前端：过期提示 + 一键更新收尾核对上游元数据是否滞后；识别「后端代码已换新」并支持一键重启服务。
- brew：一键更新本体并刷新索引；统一两条「可更新」路径的口径；更新本体自愈陈旧 git 锁；修直连通道的代理变量泄漏。
- music：新增搜索下载模块 → 在线播放/封面/歌词与音频缓存 → musicdl 上游新版本检测与一键升级（同日三批）。
- 全项目审计修复（P0 数据损坏 / 播放链路 / 缓存与并发 / 死代码）。

## 2026-09-19 与更早
- 首次提交：macOS 日常维护工具箱（Homebrew 管家首发）。
- 一键安装到 `/Applications`（生成 .app 外壳）；新增自更新模块。
- brew 的搜索／安装／卸载同时支持 Formula 与 Cask。
