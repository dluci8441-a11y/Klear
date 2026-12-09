# Security Policy & Architecture

Klear treats user data safety as a non-negotiable invariant rather than a best-effort setting. Every scan engine, API route, and desktop container bridge operates under strict defense-in-depth rules enforced in code and covered by automated red-team tests.

## Core Safety Invariants

1. **Single Deletion Choke Point (Trash-Only)**
   - `backend/safety_guard.py` is the **only** module permitted to import and invoke `send2trash`.
   - Klear never executes `rm -rf`, `shutil.rmtree`, `os.remove`, `os.unlink`, or any permanent Trash-emptying command on user files.
   - Every Klear-initiated Trash move records an atomic JSON receipt (`data/cleanup_history.json` in dev or `~/Library/Application Support/Klear/` in packaged builds), allowing one-click safe restoration verified against `receipt_id`, `item_id`, Trash path validity, and no-overwrite collision checks.

2. **Double `realpath` TOCTOU & Symlink Escape Defense**
   - Paths are checked both at scan time (`validate_for_scan`) and immediately before trashing (`validate_for_trash`), verifying inode consistency, rejecting symlinks and ancestor symlink escapes (`~/` subtrees resolving outside `home_dir`), normalizing macOS APFS NFD/NFC strings, and rejecting system roots (`/System`, `/Library`, `/usr`, `/bin`, `/sbin`) and sensitive home folders (`~/.ssh`, Keychains, Documents/Desktop/Pictures/Movies/Music in auto-cleanup).

3. **Zero `sudo`, Zero Daemons, Zero Telemetry**
   - Klear never requests root privileges, installs no LaunchDaemons or background agents, and performs zero outbound telemetry requests.

4. **Loopback-Only Local API & Desktop Bridge Isolation**
   - The embedded FastAPI server binds strictly to `127.0.0.1` (`NO_PROXY` enforced for loopback).
   - Every `/api/*` request requires a per-session random secret token (`X-Klear-Token`) and passes `Host`, `Origin`, and `Sec-Fetch-Site` validation to prevent DNS rebinding and cross-site request forgery.
   - Browser launch uses a short-lived, single-use `boot_nonce` exchanging into an `HttpOnly; SameSite=Strict` session cookie used strictly for read-only image preview/session hydration while mutating actions continue to require the header token.
   - strict Content Security Policy (`frame-ancestors 'none'`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`).

5. **Domain-Specific Iron Locks**
   - **8-App Chat Core Lock (`backend/chat_registry.py`)**: Protects `.db*`, `.sqlite*`, `.ldb`, `.key`, `.mmkv`, `db_storage`, `nt_db`, `leveldb`, `postbox/db`, `tdata` keys, `Cookies`, `Local Storage`, `IndexedDB`, `settings.json`, and `root-state.json` across WeChat, WeCom, Feishu/Lark, DingTalk, QQ (NTQQ), Telegram, Slack, and Discord.
   - **Proxy / VPN Static + Dynamic Lock (`backend/proxy_registry.py` & `SafetyGuard`)**: Protects 28+ rule proxy & VPN clients' configs, geo databases, app bundles, LaunchAgents, and running processes—plus dynamically discovers active system proxy listeners (`scutil --proxy` + `lsof`) and active `.appex` VPN extensions to lock live proxy directories automatically.
   - **Cloud & Cross-Mount Safety**: `SpaceScanner` tracks `root_dev` (`st_dev`) to avoid crossing into external/virtual mounts and skips `SF_DATALESS` (`0x40000000`) / `.icloud` cloud placeholders so scanning never triggers silent cloud downloads.
   - **SSRF-Safe Domain Probing**: `NetworkDoctor.probe_domain` validates domains, blocks loopback/private/link-local/cloud-metadata IP ranges directly, and blocks forwarding through the local system proxy whenever direct resolution trips an internal-network guard.

## Supported Versions

Security fixes are applied to the latest commit on `main` and the latest tagged `v*` release.

## Reporting a Vulnerability

If you discover a security issue (such as a path traversal bypass, TOCTOU gap, unintended file deletion risk, token leak, or SSRF bypass):

- **Please do not open a public GitHub issue with exploit details first.**
- Use **GitHub Private Vulnerability Reporting / Security Advisories** under the repository's **Security** tab to submit a confidential report with reproduction steps and affected file paths.
- We aim to acknowledge reports promptly, reproduce and patch high-severity issues cleanly with regression tests, and credit reporters in release notes if desired.
