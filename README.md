# MacKit

macOS 日常维护工具箱：本地 Node 服务 + 原生网页界面，点鼠标就能完成系统初始化、Rime 输入法管理、备份与恢复、应用解隔离和 LibreTV 运行。

- **零依赖**：只用 Node 内置模块，不需要 `npm install`
- **本机运行**：MacKit 自身只监听 `127.0.0.1`，界面不加载任何 CDN / 外链资源
- **数据在本地**：运行数据集中在 `~/.mackit/`；WebDAV 备份只上传 Rime 用户数据
- **可自更新**：支持 `git pull --ff-only`，不覆盖、不 stash 本地未提交改动

## 功能

| 模块 | 干什么 | 前置 / 说明 |
| --- | --- | --- |
| **系统初始化** | 设置 Git 全局项（`user.name`、`user.email`、`safe.directory`、代理、`credential.helper`），把 GitHub Token 存进钥匙串 | 需要本机已装 `git`；Token 只写入 macOS 钥匙串 |
| **Rime 输入法** | 安装 / 更新万象拼音（官方整包）与雾凇拼音（跟随 `main` 分支），两套可并存切换；管理语法模型、皮肤布局、自定义短语表 | 需要鼠须管（Squirrel）；会写入 `~/Library/Rime` |
| **备份中心** | 把 Rime 用户数据（`*.userdb`、自定义短语表）备份到自己的 WebDAV，或导出为本地 JSON 文件并导入恢复 | WebDAV 需先配置；凭据保存在 `~/.mackit/webdav.json`（权限 600） |
| **应用解隔离** | 扫描 `/Applications` 或手动粘贴路径，批量移除 `com.apple.quarantine` | 个别应用会弹系统管理员授权 |
| **LibreTV** | 下载官方预构建包并以子进程常驻运行（不内置任何点播 / 直播源） | 需要联网下载；默认仅本机 `127.0.0.1:19080` |

MacKit 自身更新在**顶栏右侧的版本胶囊**上（`更新（N）` / `已是最新` / `检查更新`）。

## 环境要求

- macOS 11 或更新
- Node.js 20+（Homebrew 或官网安装包均可；不需要执行 `npm install`）
- `git`（用于 MacKit 自更新；ZIP 下载的副本无法自动更新）
- 可选：鼠须管 Squirrel（Rime 模块）、WebDAV 服务（备份中心云端备份，本地导出 / 导入不需要）

## 安装

### 1. 安装 Node

```bash
brew install node
# 或从 https://nodejs.org 下载安装包
node -v
```

### 2. 克隆到用户主目录

```bash
cd ~
git clone https://github.com/Giaosm/MacKit.git
```

> 不要把程序目录放在「下载 / 桌面 / 文稿 / iCloud 云盘」等 macOS 受保护目录，否则从启动台 / Dock 启动时会被系统拦截。

### 3. 双击 `~/MacKit/install.command`

只需运行一次，脚本会：

- 补可执行位、清除隔离属性
- 在 `/Applications/MacKit.app` 生成启动外壳（`/Applications` 不可写时回落到 `~/Applications/MacKit.app`）
- 复制图标并刷新 LaunchServices / 图标缓存
- 清理另一处的旧副本

### 4. 打开

在启动台或 Spotlight（`⌘ + 空格`）搜索「MacKit」打开，浏览器会自动进入界面。

- **下载 ZIP 的方式**要多一步：`chmod +x install.command app/MacKit.command`，然后**右键** `install.command` → 打开。
- 移动 / 改名目录后，在新位置重新双击一次 `install.command`，数据不受影响。
- 只想临时用：直接双击 `app/MacKit.command`，不装 `.app`。

## 日常使用

### 启动与打开

- 从启动台 / Dock / Spotlight 打开 `.app`，或直接双击 `app/MacKit.command`。
- 服务已在运行时，会直接聚焦已打开的同一地址标签页并刷新；首次会请求控制默认浏览器的自动化授权，不允许也能用，只是每次会新开标签页。
- 支持复用标签页的浏览器：Safari、Chrome、Edge、Brave、Vivaldi 等。

### 关闭

- **关闭服务**：界面右上角按钮，后台服务会优雅退出（先取消运行中任务），之后可以放心关闭标签页。
- **直接关标签页**：服务继续运行，正在进行的任务不会中断；下次点 MacKit 会带你回到已打开的页面。

### 更新

点顶栏版本胶囊 → 确认 → 执行 `git fetch` + 差异预检 + `git pull --ff-only`。

- 只用快进合并，不产生 merge commit；本地未提交改动不会被 stash / 覆盖。若与本次更新冲突，会在动手前列出文件名并停止。
- **后端代码更新后需要重启才生效**：界面会显示横幅，点「立即重启」即可（页面随后自动刷新）；服务空闲时也会自动重启。
- **只改了前端**：提示刷新页面即可。

## 数据与安全

### 应用运行数据

都在 `~/.mackit/`：

| 路径 | 内容 |
| --- | --- |
| `runtime.json` | 当前端口 / pid / 启动时间 |
| `server.out` | 服务启动日志（stdout / stderr） |
| `app-launch.log` | `.app` 启动记录，启动失败先看这里 |
| `logs/`、`history/` | 任务日志与最近 10 条任务历史 |
| `cache/` | 上游版本检查、雾凇安装基线等缓存 |
| `webdav.json` | WebDAV 地址与凭据（权限 600） |
| `backups/` | 本地导入前自动另存的当前用户数据 |
| `libretv/` | LibreTV 程序目录、状态、日志与访问密码（权限 600） |

### 安装产物

`/Applications/MacKit.app`（或 `~/Applications/MacKit.app`）。安装脚本还会刷新 LaunchServices 注册与用户图标缓存。

### 模块会改动的外部位置

- **Rime 输入法**：`~/Library/Rime/` 下的方案、补丁、自定义短语表与用户词库；并通过鼠须管重新部署。
- **系统初始化**：`git config --global` 的上述白名单键；GitHub Token 写入 macOS 钥匙串（`github.com`）。
- **应用解隔离**：所选应用 / 目录的 `com.apple.quarantine` 扩展属性。

### 安全说明

- MacKit 自身只监听 `127.0.0.1`；LibreTV 默认也只监听 `127.0.0.1`，手动开启「允许局域网访问」后会监听 `0.0.0.0`，此时同网段设备只靠访问密码保护，请勿在公共网络开启。
- 界面零外部资源（无 CDN、无外链字体 / 图标），无遥测。
- GitHub Token 只写入钥匙串，不落盘、不写日志；WebDAV 密码保存在 `~/.mackit/webdav.json`（权限 600），只通过请求头发送。
- 修改 `~/Library/Rime`、移除系统 App 隔离属性等操作可能触发系统管理员授权弹窗；密码由系统处理，不落盘、不写日志。
- 删除用户数据、覆盖配置等危险操作会二次确认。

## 卸载

双击仓库根目录的 `uninstall.command`：

1. 停止后台服务（优先调用优雅退出，超时再终止进程）
2. 校验后删除 `/Applications/MacKit.app` 与 `~/Applications/MacKit.app`
3. 询问是否连 `~/.mackit/` 一起删除（默认保留）

卸载脚本**不删除**程序目录本身，也**不删除**钥匙串里的 GitHub 凭据；末尾会列出这些残留项供你自行处理。

## 常见问题

**启动失败 / 点图标没反应？**  
先看 `~/.mackit/app-launch.log` 和 `~/.mackit/server.out`；也可以直接双击 `app/MacKit.command` 在终端里看报错。若程序目录在下载 / 桌面 / 文稿 / iCloud 中，请移到主目录后重跑 `install.command`。

**端口被占用？**  
默认 `18080`，被占用会自动顺延，实际端口见启动日志或界面顶栏。

**一直弹管理员授权？**  
写入 `~/Library/Rime` 或移除系统应用隔离属性需要管理员权限，由系统弹窗输入；密码不会经过 MacKit。

**鼠须管装好了但输入法列表里没有 / 方案不生效？**  
首次安装鼠须管后需要注销或重启一次，再到「系统设置 → 键盘 → 输入法」添加「鼠须管」；之后按 `F4` 或 `Ctrl+~` 切换方案。

**LibreTV 局域网访问安全吗？**  
开启后同网段任何设备都能打开，唯一门槛是访问密码；公共 Wi-Fi / 酒店 / 公司访客网络不要开启。

**为什么打开时问「MacKit 想要控制 Google Chrome」？**  
这是为了复用已打开的 MacKit 标签页并刷新；点「不允许」只会回落到每次新开标签页，不影响使用。

**代理怎么走？**  
`git` / `curl` 子进程会自动跟随 macOS「系统代理」设置（Clash Verge Rev、Shadowrocket 等客户端的「系统代理」模式）；只开 TUN 时检测不到系统代理，不注入任何代理，流量由虚拟网卡接管。软件内没有代理开关。WebDAV 使用 Node 内置 `http` / `https`，不读取代理环境变量，实际路径由系统网络 / TUN 决定。

## 开源项目与致谢

MacKit 自己只负责本地界面、任务调度和配置编排，输入法、方案词库与 LibreTV 都来自以下开源项目（均在安装 / 更新时从对应 GitHub 仓库或官方 Release 获取，不随本仓库分发）：

| 项目 | 在 MacKit 中的用途 | 许可证 |
| --- | --- | --- |
| [Rime 输入法框架（librime）](https://github.com/rime/librime) | Rime 核心（随鼠须管分发） | BSD-3-Clause |
| [鼠须管（Squirrel）](https://github.com/rime/squirrel) | macOS 上的 Rime 前端；MacKit 调用它重新部署 | GPL-3.0 |
| [万象拼音（rime-wanxiang）](https://github.com/amzxyz/rime-wanxiang) | 万象拼音方案、词库与 lua 配置整包 | CC BY 4.0 |
| [万象拼音数据（rime-wanxiang-data）](https://github.com/amzxyz/rime-wanxiang-data) | 万象语法模型 `wanxiang-lts-zh-hans.gram` | CC BY 4.0 |
| [雾凇拼音（rime-ice）](https://github.com/iDvel/rime-ice) | 雾凇拼音方案、词库与配置 | GPL-3.0 |
| [LibreTV](https://github.com/LibreSpark/LibreTV) | 本地影视聚合站（MacKit 下载并运行其官方 standalone 预构建包） | AGPL-3.0 |
| [Node.js](https://nodejs.org/) | MacKit 运行时 | MIT |

- 上述项目各自遵循其许可证，使用、修改或再分发时请遵守对应条款；MacKit 不修改其代码，也不对其内容负责。
- MacKit 自身零第三方 npm 依赖；此外会调用 macOS 自带的命令行工具（`git`、`curl`、`unzip`、`tar`、`sips`、`osascript`、`xattr`、`spctl`、`ps`、`lsof` 等）。
- 感谢以上项目的作者与社区。如果这些项目对你有帮助，欢迎去它们的仓库点个 Star。
