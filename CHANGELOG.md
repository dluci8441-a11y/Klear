# Changelog

All notable changes to **Klear** are documented in this file.

The format loosely follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [1.8.0] - 2026-12-28

### Added
- **macOS TCC Transparency Notices (Junk Cleanup & Space Lens)**:
  - Probes key macOS TCC-protected directories (`~/Library/Mail`, `Mail Downloads`, `~/Library/Messages`, `~/Library/Safari`, `MobileSync/Backup`, `~/.Trash`) when Full Disk Access (FDA) is not granted, surfacing exact skipped paths in both Junk Cleanup and Space Lens (even when fewer than 5 directories are restricted) so unreadable folders are never mistaken for `0 B`, paired with a 1-click **Grant FDA** System Settings shortcut.
- **AI IDE & Creative App Technical Caches + `.xip` Installer Cleanup**:
  - Safely detects and clears strictly rebuildable leaf caches (`Cache`, `Code Cache`, `GPUCache`, `CachedData`, `CachedExtensionVSIXs`, shader caches) for **Visual Studio Code**, **Cursor**, **Windsurf**, **Figma**, **Notion**, and **Obsidian** under `~/Library/Application Support`, while hard-locking settings (`User/`), `globalStorage/`, `workspaceStorage/`, extensions, vaults, logins, and running app processes (with 1-click graceful quit).
  - Expanded Adobe media caches (`Media Cache`, `Peak Files`, medium risk / unchecked by default) and added aged `.xip` installers (>14 days) to `~/Downloads` installer cleanup.
- **Upgraded In-App Update Panel**:
  - Manual **Check Updates** in Preferences now displays a clean Release Notes summary card, direct architecture-matched `.dmg` download link (`Apple Silicon` / `Intel`, strictly allowlisted to official GitHub Releases downloads), and a 1-click `brew upgrade --cask klear` copy button — with zero extra network calls and zero background polling.
- **Dry-Run Pre-Trash Path List Review & Export**:
  - Added **Copy Paths**, **Export .txt** (via native macOS `NSSavePanel` in desktop mode), and inline **Show All** expansion inside the Trash confirmation modal so cautious users can inspect or archive the complete list of paths before moving items to Trash.
- **Real-Time Live Progress Across All Major Scans**:
  - Wired server-side progress reporting into Junk Cleanup (`/api/scan/cleanup`) and live `/api/scan/progress` polling + **Stop Scan** controls into both the **Developer Project Artifacts** and **Local AI Models** modals.

---

## [1.7.1] - 2026-12-15

### Fixed
- **SafetyGuard External Volume & Dev Artifact Hardening**:
  - Extended `is_high_risk_protected()` to external drives (`/Volumes/...`), closing a gap where `.git`, `.vmdk`/`.qcow2`/`.pvm`, `Docker.raw`, `.app` internals, and `.dylib`/`.framework` were skipped outside `$HOME`.
  - Fixed `dev_artifact_cleanup` (`_scan_protected_descendants`) blocking valid `.venv` folders containing host Python interpreter symlinks (`/opt/homebrew/...`, `/usr/bin/...`), `node_modules` containing bundled Electron `.app` packages, and external-volume folders with internal symlinks.
  - Added `Chromium` & `Vivaldi` to `BROWSER_PROFILE_SUBDIRS`, `BROWSER_PROCESS_HINTS`, and `KNOWN_GUI_QUIT_BUNDLES`, filtered `Helper (GPU)`/`(Renderer)` processes from false graceful-quit targets, and fixed APFS case-drift handling in `resolve_external_volume_root` & `is_allowed_browser_profile_cache_path`.
  - Indexed symlinked `.app` bundles (Homebrew Cask / Setapp) in `LeftoverScanner`, refined `is_protected_app_bundle` symlink messaging, fixed Finder reveal on symlinked `.app` bundles, and improved Cask `.rb` `target:` & JSON artifact parsing.
- **Blank-Mac Packaging, Launcher, Cask & Backend Fixes**:
  - Fixed **Check for Updates** (`check_github_latest_release`) SSL verification in packaged `Klear.app` using macOS `/etc/ssl/cert.pem` + explicit proxy handlers.
  - Removed stale `PIL` dependency probe from `start.command` so offline/Web UI launches work cleanly with `requirements.txt`.
  - Fixed `desktop_app.py` native `Settings… (⌘,)` menu target after language switching, multi-monitor startup `screen` anchoring, and `⌘Q` Quick Look cleanup.
  - Fixed duplicate `/api/scan/ai-models` route registrations, `/api/report/export` key mapping (`permissions`, `basic`, `system_proxy_enabled`), and 4-arg `progress_cb` calls in Dev Artifacts & AI Models scanners.
  - Fixed EXIF orientation 5/7 transforms in Quartz `dHash` and depth-1 external metadata skips in Space Lens; updated `Casks/klear.rb` `zap trash:` paths and `.github/workflows/release.yml` tagged commit checkouts.
- **Frontend Modal Isolation, Shortcuts & Full English Parity**:
  - Isolated `modal-dev-artifacts` and `modal-ai-models` from `state.chatModalOpen` to eliminate cross-modal overwrites, guarded `⌘,` / `⌘R` / `⌘F` against open modals, aborted Dev/AI scans on view switch, and canceled in-flight Space scans on LRU cache hits.
  - Completed English localization across Chat Cleaner, Launch Agents, Leftovers, Uninstaller, Network Doctor, Smart Scan, Trash Inspector, and API error fallbacks.

---

## [1.7.0] - 2026-12-15

### Added
- **Deep Chromium Technical Cache Cleanup (Strict Login-State Lock)**:
  - Safely detects and clears `Code Cache`, `GPUCache`, `GrShaderCache`, `GraphiteDawnCache`, `DawnWebGPUCache`, `ShaderCache`, and `Service Worker/{CacheStorage,ScriptCache}` across **Google Chrome**, **Microsoft Edge**, **Arc**, **Brave Browser**, **Chromium**, and **Vivaldi** under `~/Library/Application Support`.
  - `Service Worker/{CacheStorage,ScriptCache}` entries default to `medium` risk (unchecked by default); `Cookies`, `Login Data`, `Local Storage`, `IndexedDB`, `Bookmarks`, `History`, `Extensions`, `Preferences`, `Service Worker/Database`, and profile roots remain hard-locked.
- **App Install Source Detection & Homebrew Cask Uninstall Guidance**:
  - Classifies installed apps cleanly (zero subprocesses) into **App Store** (`_MASReceipt/receipt`), **Homebrew Cask** (reading local Caskroom app bundles & `.metadata` recipes), or **Standalone** (`独立安装`).
  - Displays source badges in Applications and provides a 1-click `brew uninstall --cask <token>` copy banner inside the uninstall modal so Homebrew-managed apps are not automatically reinstalled on the next `brew upgrade`.

### Changed
- **Cleanup History Modal Accuracy & Full English Parity**:
  - Properly distinguishes external-volume Trash receipts from missing Full Disk Access (FDA), adds `ai_model_cleanup` labeling, and localizes all remaining History & Application Uninstaller modal strings.

---

## [1.6.0] - 2026-12-15

### Added
- **Safe External Volumes / SSDs in Space Lens & Duplicates**:
  - Added `GET /api/space/volumes` and automatic mounted external drive chips & switcher menu entries in Space Lens, Large Files, Exact Duplicates, Similar Photos, Quick Look, Thumbnails, Finder Reveal, and Finder Drag-and-Drop.
  - Enforced strict volume safety boundaries: `/Volumes` itself, macOS boot/system volumes (`Macintosh HD` / `System/Library/CoreServices`), Time Machine backups (`Backups.backupdb` / `.timemachine`), external volume roots themselves, `.Trashes` / `.Spotlight-V100` / `.fseventsd` metadata, and symlink escapes are all hard-blocked; `auto_cleanup` remains strictly locked to `HOME`.
  - Trashing external volume items routes cleanly to the external drive's macOS Trash (`restore_available: false`, no misleading `~/.Trash` FDA prompt).
- **Deep Container / VM & Xcode Simulator Runtime Read-Only Breakdown**:
  - Added `_scan_container_vm_readonly_notices` covering **OrbStack**, **Colima**, **Podman**, **Lima**, and **UTM** (`read_only_notices` only, never trashable), with official safe CLI cleanup commands (`docker system prune`, `colima status && docker system prune`, `podman system prune -a`, `limactl list`).
  - Expanded Xcode read-only notices with `Xcode/tvOS DeviceSupport`, `CoreSimulator/Profiles/Runtimes` (`xcrun simctl runtime delete --notUsedSinceDays 30`), and `CoreSimulator/Volumes`.

### Changed
- **100% English Space Lens & Duplicates UI + Bilingual Screenshot Parity**:
  - Completed full `en` localization across `frontend/js/modules/space.js`, `frontend/js/modules/duplicates.js`, and `frontend/js/charts.js` (sunburst hover tooltips, large-file filters, duplicate group cards, similar photos selectors, and empty states).
  - Updated `README.md` and the GitHub Pages showcase (`docs/index.html`) to automatically match English and Chinese screenshots across all 4 preview tabs.

---

## [1.5.0] - 2026-12-14

### Added
- **Per-Model Local AI Models Cleaner (`ai_model_cleanup`)**:
  - Scans **HuggingFace / MLX** (`models--*`), **LM Studio**, **ModelScope**, and **Ollama** (`~/.ollama/models/manifests`) individually by model weight directory and size.
  - Moves self-contained HuggingFace / MLX / LM Studio / ModelScope models safely to macOS Trash with 1-click receipt restore while never wiping shared hub roots; locks Ollama shared-blob layers behind a 1-click `ollama rm <model>` command copy button.
- **Apple Mail Downloads Cache**:
  - Safely detects `~/Library/Containers/com.apple.mail/Data/Library/Mail Downloads` local attachment copies in Junk Cleanup without touching mail messages or inbox databases.
- **Space Lens File Type Breakdown Bar & In-Memory Scan Cache**:
  - Aggregates files into Media & Photos, Disk Images & PKG, Archives, Models & Data, Docs & Code, and Other Files during `scan_space_lens` with zero extra disk traversal; clicking any category jumps directly into Large Files pre-filtered.
  - Caches visited folders (LRU, max 16 entries, 5-minute TTL) for instant zero-wait `<` / `>` / `⌘[` / `⌘]` / breadcrumb navigation, auto-cleared upon trash actions.
- **Similar Photos Smart Batch Strategies**:
  - Added 1-click Keep Highest Quality, Keep Newest, and Prefer Non-Downloads selectors in Similar Photos (always guaranteeing at least 1 keeper per group).
- **Styled DMG Installer Window & GitHub Pages Landing Page**:
  - Upgraded `scripts/build_dmg.sh` with HiDPI dark-aurora background artwork (`assets/dmg_bg.png` / `@2x`), custom volume icon, centered `Klear.app → Applications` Finder layout, and headless CI fallback.
  - Added zero-dependency bilingual GitHub Pages landing page (`docs/index.html`) with architecture-aware DMG download highlighting, Homebrew Cask copy card, and interactive screenshot preview.

---

## [1.4.0] - 2026-12-14

### Added
- **APFS Local Snapshots Transparent Breakdown & Command Guidance**:
  - Reads zero-`sudo` APFS purgeable space estimates (`diskutil info -plist /`), explains why macOS "System Data" may stay elevated temporarily after deleting large files, and adds 1-click Copy Command actions for individual `tmutil deletelocalsnapshots` timestamps as well as `tmutil thinlocalsnapshots`.
- **Expanded Developer Ecosystem Caches & Build Artifacts**:
  - Added Bun (`.bun/install/cache`), Deno (`deno`), mise (`mise`), Composer (`composer`), NuGet (`.nuget/packages`), and `sccache` (`Mozilla.sccache`) to Junk Cleanup, plus `.dart_tool` (`pubspec.yaml`), `.svelte-kit` (`package.json`), and `.parcel-cache` (`package.json`) to Developer Artifacts Cleaner.
- **Portable Config Import/Export & Privacy-Sanitized Diagnostic Report**:
  - Added `GET /api/config/export`, `POST /api/config/import` (portable `~/` paths, strict preference & exclusion validation), and `GET /api/report/export` (Markdown / JSON reports redacting home directories, usernames, and hostnames), wired to native macOS Save dialogs (`NSSavePanel`) in Preferences and `⌘K`.

### Changed
- **Full Keyboard Flow & Live Window Chrome Sync**:
  - Extended focusable `↑` / `↓` + `Space` Quick Look rows across Cleanup, Applications, and Leftovers; added `x` to toggle selection, `Enter` to drill into folders or inspect apps, and `⌘⌫` to trigger the Trash confirmation dialog.
  - Enhanced live macOS `NSWindow` appearance switching to clear titlebar tint immediately on Dark / Mist Light toggles.

---

## [1.3.0] - 2026-12-14

### Added
- **Safe Developer Project Build Artifacts Cleaner (`dev_artifact_cleanup`)**:
  - Scans and safely trashes stale `node_modules`, `.venv`/`venv`, `target`, `.next`/`.nuxt`/`.turbo`, and `Pods` folders verified against sibling project manifests (`package.json`, `pyproject.toml`, `Cargo.toml`, `Podfile`).
  - Supports age filters (14/30/60 days or all), artifact type filters, folder switching, `Shift + Click` range selection, Finder reveal, and 1-click receipt restore.
  - Accessible from the Junk Cleanup toolbar and `⌘K` Command Palette.
- **14-Day Storage Trend Sparkline**:
  - Expanded storage snapshot history (`recent` up to 14 points) with a compact SVG area sparkline and collapsible breakdown panel inside Space Lens.
- **Automated Homebrew Cask Sync**:
  - Release workflow now automatically updates `Casks/klear.rb` back to `main` with verified Apple Silicon and Intel DMG SHA-256 checksums.

### Changed
- **100% English Localization**:
  - Added dynamic backend phrase localization alongside full English translations across Overview, Cleanup, Space Lens, Applications, Network Doctor, health/hardware breakdowns, uninstaller modals, and progress banners.

---

## [1.2.0] - 2026-12-14

### Added
- **Bilingual Native UI (`zh-CN` / `en`)**:
  - Switchable anytime from **Preferences** (including native macOS menu items), defaulting automatically to system locale when set to `system`.
- **Homebrew Cask Support & Manual Update Check**:
  - Added `Casks/klear.rb` dual-arch cask definition and strict manual-only GitHub Releases update check inside Preferences.
- **Efficiency & Navigation Polish**:
  - Added `Shift + Click` range selection across multi-select lists, `↑` / `↓` + `Space` Quick Look keyboard navigation, and Space Lens sunburst right-click context actions.

---

## [1.1.0] - 2026-12-13

### Changed
- **Zero-Bundler Native ES Modules Architecture**:
  - Refactored the monolithic frontend script into clean modular browser ES modules (`frontend/js/modules/`) with zero build step and zero external dependencies.

---

## [1.0.2] - 2026-12-12

### Security & Performance
- Hardened local token, host/origin, and symlink boundaries across all cleanup scopes.
- Compressed bundled image assets and eliminated PyInstaller bloat for ~40% smaller `.app` / `.dmg` bundles.
- Improved concurrent scan scheduling and reduced UI re-render jitter.

---

## [1.0.1] - 2026-12-10

### Added & Fixed
- Introduced single-source `VERSION` file and upgraded GitHub Actions workflows to Node.js 24.
- Added global Klear self-protection across all uninstall/leftover/cleanup scopes.
- Improved honest reporting and UX when Full Disk Access (FDA) is not yet granted.
- Refined dynamic active proxy/TUN detection to avoid false-positive terminal matches.

---

## [1.0.0] - 2026-12-09

### Added
- Initial public GPLv3 release of **Klear** with 5 focused modules: Smart Scan, Junk Cleanup (with 8-app DB-locked Chat Tools Cleaner), Space Lens (4-thread concurrent sunburst, Large Files, Exact Duplicates, Similar Photos), Applications (Uninstaller, Leftovers, LaunchAgents), and Network Doctor.
- Dual-mode glassmorphism UI (`Dark` & `Mist Light`), local Trash receipt 1-click restore, zero `sudo`, zero background daemons, and zero telemetry.
