# Changelog

All notable changes to **Klear** are documented in this file.

The format loosely follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
