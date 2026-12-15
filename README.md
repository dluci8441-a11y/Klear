<div align="center">

<img src="assets/Klear.png" width="110" alt="Klear" />

# Klear

**Clean your Mac clearly — zero permanent deletes, zero sudo, zero background daemons.**

English | [简体中文](README.zh-CN.md) | [Website](https://dluci8441-a11y.github.io/Klear/)

[![License: GPLv3](https://img.shields.io/badge/License-GPLv3-blue.svg)](LICENSE)
[![Platform: macOS 12+](https://img.shields.io/badge/macOS-12.0%2B-informational.svg)](#building-app-and-dmg-packages)
[![Python: 3.11+](https://img.shields.io/badge/Python-3.11%2B-3776AB.svg)](requirements.txt)
[![Arch: Apple Silicon & Intel](https://img.shields.io/badge/Arch-arm64%20%7C%20x86__64-success.svg)](#building-app-and-dmg-packages)

</div>

---

## Preview

<p align="center">
  <img src="docs/screenshots/en-overview-dark.png" width="820" alt="Klear Smart Scan — Dark Mode" />
  <br />
  <sub><em>Smart Scan — Real disk space, hardware vitals, and transparent health scoring</em></sub>
</p>

<p align="center">
  <img src="docs/screenshots/en-space-lens-dark.png" width="48%" alt="Klear Space Lens — Sunburst & Directory Breakdown" />
  <img src="docs/screenshots/en-ai-models-dark.png" width="48%" alt="Klear Per-Model Local AI Cleaner — Dark Mode" />
  <br />
  <sub><em>Left: Space Lens dual-ring sunburst &amp; file type bar · Right: Per-Model Local AI Cleaner (MLX / Ollama / LM Studio)</em></sub>
</p>

---

## Core Safety Guarantees

Klear is built on strict engineering guardrails so a cleanup action never costs you chat history, proxy profiles, SSH keys, or unrecoverable files:

- **Zero Permanent Deletes**: Every cleanup operation goes through a single choke point (`SafetyGuard.safe_trash` using macOS Trash via `send2trash`) — Klear never invokes `rm -rf`, never empties Trash, and records a local receipt so Klear-trashed items can be restored in one click.
- **Zero `sudo` / Zero Root Privileges**: Runs strictly under your unprivileged user account. System directories (`/System`, `/Library`, `/usr`, `/bin`, `/sbin`) and rootless internals are hard-blocked.
- **Zero Background Daemons**: No launch daemons, no menu-bar agents, no scheduled polling after you quit the window.
- **Zero Telemetry & Loopback-Only API**: Runs 100% locally with zero external analytics, bound exclusively to `127.0.0.1` with ephemeral token auth, single-use boot nonce, `Host`/`Origin`/`Sec-Fetch-Site` checks, and `X-Frame-Options: DENY`. User-initiated update checks in Preferences are strictly manual — Klear never phones home in the background.
- **Chat DB & Proxy/VPN Iron Locks**: SQLite/MMKV/LevelDB databases, login tokens, and subscription/rule configs for 8 chat apps and 28+ proxy/VPN clients (plus dynamically active proxy/TUN processes) are hard-locked across all cleanup scopes.
- **Bilingual Native UI (`zh-CN` / `en`) & Full Keyboard Flow**: Switchable anytime from **Preferences** (including native macOS menus), alongside portable config import/export, sanitized diagnostic report export, `Shift + Click` range selection, `↑` / `↓` + `Space` Quick Look, `x` toggle, `Enter` drill-down, `⌘⌫` Trash trigger, sunburst right-click actions, and a sidebar `⌘K` Command Palette trigger.

---

## Five Focused Modules

| Module | What It Does |
| :--- | :--- |
| **Smart Scan (`智能体检`)** | One-click overview of reclaimable caches, real free disk space, memory pressure, Time Machine local snapshots, Trash footprint, and a 2×2 review wall before cleaning. |
| **Junk Cleanup (`垃圾清理`) + Chat / AI Models / Dev Artifacts** | Separates safe HTTP/app caches (including Apple Mail Downloads attachment copies and Chromium `Code Cache` / `GPUCache` / `ShaderCache` / `Service Worker` technical caches while hard-locking Cookies, Logins, Bookmarks & Extensions), logs, dev/AI caches (`~/.cache`, Homebrew, npm, pip, uv, Bun, Deno, mise, Composer, NuGet, sccache, Xcode caches), and >14d installers, with collapsible read-only notices for **Docker / OrbStack / Colima / Podman / Lima / UTM** virtual disks, **iOS backups**, and **Xcode DeviceSupport / Simulator Runtimes**.<br>**Chat Tools Cleaner (`聊天工具专清`)** detects **WeChat, WeCom, Feishu/Lark, DingTalk, QQ (NTQQ), Telegram, Slack, and Discord**, locking DB/key files while cleaning temp caches & >30d media.<br>**AI Models Cleaner (`AI 模型专清`)** inventories individual **HuggingFace/MLX**, **LM Studio**, **ModelScope**, and **Ollama** models (Trash-only per model, or 1-click `ollama rm` copy for shared blobs).<br>**Developer Artifacts Cleaner (`项目构建专清`)** detects `node_modules`, `.venv`/`venv`, `target`, `.next`/`.nuxt`/`.turbo`, `Pods`, `.dart_tool`, `.svelte-kit`, and `.parcel-cache` verified against sibling manifests. |
| **Space Lens (`空间透视`)** | 4-thread concurrent sunburst with instant LRU back/forward folder cache, Apple Storage-style file type breakdown bar, **safe external SSD/drive analysis** (blocking boot/Time Machine/metadata mounts), 14-day trend sparkline, APFS local snapshot breakdown & copyable commands, cross-mount (`st_dev`) isolation, APFS `SF_DATALESS` / `.icloud` skips, Large Files, Exact Duplicates, and Similar Photos with batch keep strategies. |
| **Applications (`应用程序`)** | Full `.app` uninstaller with Universal/Apple Silicon/Intel badges, **App Store / Homebrew Cask / Standalone install source detection** + 1-click `brew uninstall --cask` copy guidance, exact `Info.plist` + companion container resolution, >14d leftover scan, and reversible `launchctl` LaunchAgent toggles. |
| **Network Doctor (`网络诊断`)** | 3-second 4-stage diagnostics (local interface, direct reachability, DNS resolution, proxy egress), dead system proxy toggle cleanup without touching proxy files, LAN `ExceptionsList` repair, UTC clock drift check, SSRF-safe domain latency probe, and static + live `.appex`/listening-port proxy/VPN protection locks. |

---

## How Klear Compares

| Dimension | Klear (GPLv3) | CleanMyMac | DaisyDisk | Pearcleaner |
| :--- | :---: | :---: | :---: | :---: |
| **Pricing & License** | Free, Open Source (GPLv3) | Commercial Subscription | Commercial One-Time | Free, Open Source (Apache-2.0) |
| **Deletion Safety** | macOS Trash only + 1-click receipt restore | Direct delete or Trash | Direct delete / Collector | Trash / Direct options |
| **Privilege Model** | Zero `sudo`, zero helper daemon | Privileged helper daemon | Optional admin scan | User-space focused |
| **8-App Chat DB Lock & Cleaner** | Dedicated DB-locked cleaner | Basic mail/attachments | Disk map only | App uninstall focus |
| **Proxy / VPN Config Iron Lock** | Static + live `scutil`/`lsof`/`.appex` lock | Not specialized | No | No |
| **Space Sunburst & Duplicates** | Sunburst + Large + Duplicates + Similar Photos | Space Lens only (separate feature) | Best-in-class disk map | No |
| **Network & Proxy Diagnostics** | 4-stage check, SSRF-safe probe, DNS/Bypass | Speed / Wi-Fi tools | No | No |

---

## Installing via Homebrew Cask

```bash
brew tap dluci8441-a11y/klear https://github.com/dluci8441-a11y/Klear
brew install --cask klear
```

Upgrade later with:

```bash
brew upgrade --cask klear
```

*(Prefer a manual check inside the app? Open **Preferences → About & Manual Update Check** and click **Check for Updates**. Klear never polls the network on startup or in the background.)*

---

## First-Launch Guide (macOS Gatekeeper & Full Disk Access)

### 1. Opening Unsigned / Ad-hoc Open-Source `.app` Builds (Gatekeeper)

Prebuilt GitHub Releases of Klear are open-source community builds signed with an ad-hoc signature (`-`) rather than a paid Apple Developer ID notarization. If macOS displays *"Klear is damaged and can't be opened"* or *"Apple could not verify Klear"*:

```bash
xattr -dr com.apple.quarantine /Applications/Klear.app
```

Or go to **System Settings → Privacy & Security**, scroll to the **Security** section, and click **Open Anyway**.

### 2. Granting Full Disk Access (Recommended)

macOS TCC restricts read access to `~/.Trash` and sandboxed app containers (`~/Library/Containers/...`, e.g., WeChat, WeCom, QQ, Mail) unless **Full Disk Access** is enabled:

1. Open **System Settings → Privacy & Security → Full Disk Access**.
2. Click `+` (or toggle on) **Klear.app** (or your Terminal app if running from source).
3. Restart Klear so container sizes, Trash inspection, and chat cache scans report accurate numbers.

---

## Running from Source

**Requirements:** macOS 12.0+ (Apple Silicon or Intel) and Python 3.10+ (3.11+ recommended via `brew install python@3.11`).

### Web UI Mode (`./start.command`)

```bash
git clone https://github.com/dluci8441-a11y/Klear.git
cd Klear
chmod +x start.command
./start.command
```

Creates `.venv`, installs core dependencies from `requirements.txt`, binds a random loopback port on `127.0.0.1`, and opens your default browser using a single-use boot nonce.

### Native Desktop Container (`WKWebView`)

```bash
python3.11 -m venv .venv
source .venv/bin/activate
pip install -r requirements-desktop.txt
python desktop_app.py
```

---

## Building `.app` and `.dmg` Packages

Build a standalone `dist/Klear.app` bundle:

```bash
./build_app.sh
```

Build and package a drag-to-install `dist/Klear-v1.7.1-<arch>.dmg` using native `hdiutil`:

```bash
./build_app.sh --dmg
```

Optional environment variables & flags:
- `PYTHON_BIN=/opt/homebrew/bin/python3.11` — choose a specific Python interpreter
- `KLEAR_SIGN_IDENTITY="Klear Local"` — sign with a local keychain code-signing certificate (falls back automatically to ad-hoc `-` signing if absent)
- `--version v1.7.1 --arch arm64` — override version or architecture tag in the DMG filename

---

## Security, Contributing & License

- Release History: [CHANGELOG.md](CHANGELOG.md)
- Security Architecture & Vulnerability Disclosure: [SECURITY.md](SECURITY.md)
- Developer Guide & Adding New Chat/Proxy Rules: [CONTRIBUTING.md](CONTRIBUTING.md)
- License: [GNU General Public License v3.0 (GPLv3)](LICENSE)
