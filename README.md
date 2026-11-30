# MacKit

macOS 日常维护工具箱：本地 Node 服务 + 网页界面，点鼠标就能用。零依赖（只用 Node 内置模块，不跑 `npm install`），只监听 `127.0.0.1`。

## 模块

| 模块 | 干什么 |
| --- | --- |
| **系统初始化** | 设置 Git 全局项、把 GitHub Token 存进钥匙串 |
| **Rime 输入法** | 装 / 更新万象拼音（官方整包）与雾凇拼音（跟 main 分支），两套可并存切换，换皮肤布局 |
| **应用解隔离** | 批量去掉 App 的 quarantine 标记（解决「已损坏 / 打不开」） |
| **LibreTV** | 下载官方预构建包并常驻运行（不内置任何点播源） |
| **备份中心** | 把配置备份到自己的 WebDAV，换机器一键恢复 |

MacKit 自身更新在**顶栏右侧的版本胶囊**上（`更新（N）` / `已是最新` / `检查更新`）。

## 换新电脑：四步

```bash
# 1. 装 Node（建议 20+，越新越省事）。有 Homebrew 就一行：
brew install node          # 没有就去 https://nodejs.org 下安装包
node -v

# 2. 克隆到用户主目录（别放下载 / 桌面 / 文稿 / iCloud，启动会被系统拦）
cd ~
git clone https://github.com/Giaosm/MacKit.git

# 3. 双击 ~/MacKit/install.command（只需一次）
#    补可执行位 + 去隔离标记 + 在 /Applications 生成 MacKit.app（不可写则回落到 ~/Applications）

# 4. 启动台或 Spotlight 搜「MacKit」打开，浏览器会自动进界面
```

- **下载 ZIP 的方式**要多一步（ZIP 会丢可执行位）：`chmod +x install.command app/MacKit.command`，然后**右键** `install.command` → 打开。
- 移动 / 改名目录后，在新位置重新双击一次 `install.command`，数据不受影响。
- 只想临时用：直接双击 `app/MacKit.command`，不装 app。

## 换新电脑：把配置搬过来

1. 新机器上打开 MacKit → **备份中心** → 填**同一个** WebDAV 地址与账号；
2. 在记录列表里点那条备份的「恢复」。

会恢复：Git 全局配置、钥匙串里的 GitHub 凭据、Rime 配置 / 已装模型清单 / **用户词典**（自造词，唯一无法重建的数据）。
不会恢复：LibreTV 的端口与访问密码、WebDAV 凭据本身（要在新机器重填）、MacKit 自己的设置。

## 关闭

- **关闭服务**：界面右上角按钮，后台服务停下，可以放心关标签页。
- **直接关标签页**：服务继续跑，正在进行的任务不会中断；下次点 MacKit 会直接带你回原来那个标签页。

## 更新

点顶栏胶囊 → 确认 → 执行 `git fetch` + `git diff --name-only` 预检 + `git pull --ff-only`。

- 只用快进合并，不产生 merge commit；本地未提交的改动不会被 stash / 覆盖，撞上要改的文件会在动手前报冲突文件名并停下。
- **后端代码改了要重启才生效**。界面会自己发现并挂一条横幅，「立即重启」即可（页面随后自动刷新）；只改了前端则提示刷新页面。

## 数据在哪

都在 `~/.mackit/`：`runtime.json`（端口 / pid）、`logs/`、`history/`、`cache/`、`server.out`（服务日志）、`app-launch.log`（启动记录，启动失败先看它）、`webdav.json`（凭据，600）。

安装只写两处：`/Applications/MacKit.app` 和 `~/.mackit/`。

## 卸载

双击仓库根目录的 `uninstall.command`：停服务 → 删 `/Applications/MacKit.app` → 问是否连 `~/.mackit/` 一起删（默认保留）。**程序目录不删**，自己确认后再删。

MacKit 只往 `~/.mackit/` 写数据，另外会把 GitHub Token 存进钥匙串（钥匙串访问 → 搜 `github.com`，卸载脚本不会删）。

## 其他

- 端口默认 `18080`，被占用自动顺延，实际端口见启动日志。
- 不需要配代理：MacKit 调用的 `git` / `curl` 一律不带代理变量，走不走外网交给系统层（如 Shadowrocket 的 TUN）。
- 改 `~/Library/Rime`、去除系统 App 隔离属性可能需要管理员授权（系统弹窗输入，密码不落盘、不写日志）。所有删除 / 覆盖操作都有二次确认。
- 首次从启动台启动会问「MacKit 想要控制 Google Chrome」，这是为了复用已打开的标签页；不允许也能用，只是每次新开标签页。
