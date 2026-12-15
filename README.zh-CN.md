<div align="center">

<img src="assets/Klear.png" width="110" alt="Klear" />

# Klear

**看得清、删得稳、随时可反悔的 macOS 极简安全清理工具。**

[English](README.md) | 简体中文 | [官网](https://dluci8441-a11y.github.io/Klear/)

[![License: GPLv3](https://img.shields.io/badge/License-GPLv3-blue.svg)](LICENSE)
[![Platform: macOS 12+](https://img.shields.io/badge/macOS-12.0%2B-informational.svg)](#打包-app-与-dmg-镜像)
[![Python: 3.11+](https://img.shields.io/badge/Python-3.11%2B-3776AB.svg)](requirements.txt)
[![Arch: Apple Silicon & Intel](https://img.shields.io/badge/Arch-arm64%20%7C%20x86__64-success.svg)](#打包-app-与-dmg-镜像)

</div>

---

## 界面预览

<p align="center">
  <img src="docs/screenshots/overview-dark.png" width="820" alt="Klear 智能体检 — 流光深境暗色模式" />
  <br />
  <sub><em>智能体检首页 — 真实磁盘余量、本机硬件状态与可解释健康评分</em></sub>
</p>

<p align="center">
  <img src="docs/screenshots/space-lens-dark.png" width="48%" alt="Klear 空间透视 — 双环旭日图与目录占比" />
  <img src="docs/screenshots/cleanup-light.png" width="48%" alt="Klear 垃圾清理 — Mist Light 浅色模式" />
  <br />
  <sub><em>左：空间透视双环旭日图与目录分布 · 右：Mist Light 浅色模式与 8 款聊天工具专清入口</em></sub>
</p>

---

## 核心安全底线

Klear 将「不误删重要数据」放在所有功能之上，每一条清理链路都经过安全卫士双重校验：

- **零永久删除**：所有清理唯一出口均通过 `SafetyGuard.safe_trash` 调用 `send2trash` 移入 macOS 废纸篓——绝不执行 `rm -rf`、绝不提供自动清空废纸篓按钮；每次清理自动保存本地回执，支持**一键无损还原**。
- **零 `sudo` 提权**：全程以普通用户权限运行，严禁修改系统核心目录（`/System`、`/Library`、`/usr`、`/bin`、`/sbin`）。
- **零后台常驻**：无任何隐藏守护进程或菜单栏后台轮询，关闭应用即彻底退出。
- **零隐私上传**：100% 纯本地运行与离线前端渲染；本地 FastAPI 服务强绑定 `127.0.0.1`，启用随机 Token 鉴权、一次性启动票据（`boot_nonce`）、`HttpOnly; SameSite=Strict` 会话 Cookie 以及 `Host` / `Origin` / `Sec-Fetch-Site` 校验。仅支持在偏好设置中**手动触发检查更新**，绝不在启动或后台悄悄联网。
- **聊天数据库与代理/VPN 绝对死锁**：对 8 款主流聊天软件的 SQLite / MMKV / LevelDB 数据库及登录凭证、以及 28+ 款主流代理与组网客户端（含运行时实时探测的活跃代理/TUN 进程目录）实施跨全作用域绝对锁定。
- **原生中英双语 & 全键盘效率流**：可在「偏好设置」一键切换简体中文 / English（含原生 macOS 菜单栏），支持偏好与排除规则导入/导出、脱敏诊断报告导出、`Shift + Click` 连选、`↑` / `↓` + 空格 Quick Look、`x` 勾选、`Enter` 下钻、`⌘⌫` 移入废纸篓、旭日图右键菜单与 `⌘K` 命令面板。

---

## 五大核心模块

| 模块 | 核心能力 |
| :--- | :--- |
| **智能体检** | 一键评估本机可回收缓存、可用磁盘空间、内存压力、时间机器本地快照与废纸篓占用，扫描后以 2×2 毛玻璃 Bento 墙分类复核并支持一键安全清理。 |
| **垃圾清理 + 8 款聊天 / AI 模型 / 项目构建专清** | 精细区分应用缓存（含 Apple 邮件下载附件副本）、浏览器纯 HTTP 缓存与 **Chromium（Chrome/Edge/Arc/Brave/Chromium/Vivaldi）技术缓存**（`Code Cache` / `GPUCache` / `ShaderCache` / `Service Worker` 静态缓存，底层死锁 Cookies/登录态/扩展）、系统日志、开发与 AI 缓存（`~/.cache`、Homebrew、npm、pip、uv、Bun、Deno、mise、Composer、NuGet、sccache、Xcode 缓存等）及 14 天以上安装包；支持 **Docker / OrbStack / Colima / Podman / Lima / UTM** 虚拟盘与 **Xcode 模拟器运行时/真机符号库** 深度只读拆解与官方命令行指引。<br>**聊天工具专清**识别 **微信、企业微信、飞书/Lark、钉钉、QQ (NTQQ)、Telegram、Slack、Discord**，死锁聊天数据库与密钥。<br>**AI 模型专清**按单模型粒度展示 **HuggingFace / MLX**、**LM Studio**、**ModelScope** 与 **Ollama** 本地权重体积（独立模型可安全移入废纸篓，Ollama 共享分片支持一键复制 `ollama rm` 命令）。<br>**项目构建专清**按工程清单精确校验 `node_modules`、`.venv`/`venv`、`target`、`.next`/`.nuxt`/`.turbo`、`Pods`、`.dart_tool`、`.svelte-kit` 与 `.parcel-cache`。 |
| **空间透视** | **4 线程并发**驱动的交互式旭日图（支持访问历史内存秒开缓存与文件类型占比构成条）、**安全外接磁盘/移动 SSD 分析**（自动屏蔽系统启动卷、时间机器备份盘与 `.Trashes`/索引元数据）、14 天趋势曲线、APFS 快照可回收解读与命令复制、跨挂载隔离、跳过 iCloud 占位文件；内置 **大文件速查**、**重复文件** 与带智能选留策略的 **相似图片**。 |
| **应用程序** | 完整 `.app` 卸载器（识别 Apple Silicon / Intel / Universal 架构与 **App Store / Homebrew Cask / 独立安装** 来源，支持一键复制 `brew uninstall --cask` 命令防升级回装）、精确关联容器目录、14 天以上未安装软件残留发现，以及支持「无损停用 / 一键恢复」的 `launchctl` 开机自启项管理。 |
| **网络诊断** | 3 秒四段式连通诊断（本地接口、直连延迟、DNS 解析、代理出口）、零破坏修复失效系统代理开关、内网直连 `ExceptionsList` 一键补全、多源 UTC 系统时钟校准、带 SSRF 防护的单域名直连与代理双通道测速，以及静态+动态活跃代理/VPN 自动锁定。 |

---

## 与同类工具的客观定位对比

| 对比维度 | Klear (GPLv3) | CleanMyMac | DaisyDisk | Pearcleaner |
| :--- | :---: | :---: | :---: | :---: |
| **授权与开源** | 免费、GPLv3 全开源 | 商业订阅制 | 商业买断制 | 免费、Apache-2.0 开源 |
| **删除与反悔保障** | 仅移入废纸篓 + 回执一键还原 | 直接删除或移入废纸篓 | 直接删除 / 收集盘 | 支持移入废纸篓或直接删除 |
| **权限与后台模型** | 零 `sudo`、零后台守护进程 | 含后台助手与菜单栏驻留 | 按需授权扫描磁盘 | 纯用户态工具 |
| **8 款聊天工具专清与锁库** | 原生专项模块 + 数据库死锁 | 仅基础附件与邮件 | 仅磁盘体积视图 | 聚焦应用卸载 |
| **代理 / VPN 铁律保护** | 静态全覆盖 + 运行时动态锁定 | 无专项保护 | 无 | 无 |
| **空间分析与去重** | 旭日图 + 大文件 + 重复文件 + 相似图 | 独立空间透镜模块 | 顶级圆环可视化 | 无 |
| **网络与代理诊断** | 四段式诊断、防 SSRF 测速、时钟/绕过修复 | 测速与 Wi-Fi 检查 | 无 | 无 |

---

## 通过 Homebrew Cask 安装

```bash
brew tap dluci8441-a11y/klear https://github.com/dluci8441-a11y/Klear
brew install --cask klear
```

后续更新：

```bash
brew upgrade --cask klear
```

*（你也可以随时在应用内打开「偏好设置 → 关于与手动检查更新」手动查看是否有新版本，Klear 绝不在后台自动请求网络。）*

---

## 首次打开指引（Gatekeeper 与完全磁盘访问权限）

### 1. macOS Gatekeeper 首次打开放行

GitHub Releases 提供的社区开源版本采用本地 ad-hoc 签名（`-`），未经付费 Apple Developer ID 公证。若首次启动遇到「已损坏，无法打开」或「Apple 无法验证 Klear」提示：

在终端执行以下命令移除隔离属性后重新打开：

```bash
xattr -dr com.apple.quarantine /Applications/Klear.app
```

也可前往 **系统设置 → 隐私与安全性**，在底部安全区点击 **仍要打开**。

### 2. 开启完全磁盘访问权限（推荐）

由于 macOS TCC 沙盒机制限制，未授予 **完全磁盘访问权限（Full Disk Access）** 时无法读取 `~/.Trash` 及微信、企业微信、QQ 等沙盒容器真实占用：

1. 打开 **系统设置 → 隐私与安全性 → 完全磁盘访问权限**。
2. 点击 `+` 添加并勾选 **Klear.app**（如从源码运行，请勾选对应的终端应用）。
3. 重启 Klear 即可准确读取废纸篓明细、软件容器体积与聊天缓存分布。

---

## 从源码运行

**环境要求：** macOS 12.0+（Apple Silicon 或 Intel）与 Python 3.10+（推荐 `brew install python@3.11`）。

### 浏览器版极速启动（`./start.command`）

```bash
git clone https://github.com/dluci8441-a11y/Klear.git
cd Klear
chmod +x start.command
./start.command
```

脚本会自动避开系统未初始化的 `/usr/bin/python3` 占位符，创建 `.venv`、安装 `requirements.txt` 依赖，在 `127.0.0.1` 随机空闲端口拉起本地服务，并携带一次性 `boot_nonce` 在默认浏览器打开界面。

### 原生桌面窗口版（`WKWebView`）

```bash
python3.11 -m venv .venv
source .venv/bin/activate
pip install -r requirements-desktop.txt
python desktop_app.py
```

---

## 打包 `.app` 与 `.dmg` 镜像

仅构建 `dist/Klear.app`：

```bash
./build_app.sh
```

构建 `Klear.app` 并调用 macOS 原生 `hdiutil` 自动封装拖拽安装镜像 `dist/Klear-v1.7.1-<arch>.dmg`（附 SHA-256 校验值）：

```bash
./build_app.sh --dmg
```

常用环境变量与参数：
- `PYTHON_BIN=/opt/homebrew/bin/python3.11`：显式指定 Python 解释器路径
- `KLEAR_SIGN_IDENTITY="Klear Local"`：指定本机代码签名证书（若未创建则自动平滑降级为 ad-hoc `-` 签名，确保任意 Mac 均可无痛构建）
- `--version v1.7.1 --arch arm64`：覆盖镜像版本号或架构后缀

---

## 安全白皮书、参与贡献与开源协议

- 版本更新日志：[CHANGELOG.md](CHANGELOG.md)
- 安全架构与漏洞披露流程：[SECURITY.md](SECURITY.md)
- 本地开发调试与新增聊天/代理规则 PR 指南：[CONTRIBUTING.md](CONTRIBUTING.md)
- 开源协议：[GNU General Public License v3.0 (GPLv3)](LICENSE)
