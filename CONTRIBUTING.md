# Contributing to Klear

Thank you for helping improve Klear! Every contribution must respect Klear's core safety invariants: **zero permanent deletes (`send2trash` only), zero `sudo`, zero background daemons, zero telemetry, and zero external frontend CDN dependencies**.

## Local Development Setup

**Prerequisites:** macOS 12+ and Python 3.10+ (3.11 recommended) + Node.js (for `node --check` frontend linting).

```bash
python3.11 -m venv .venv
source .venv/bin/activate
pip install -r requirements-desktop.txt pytest httpx
```

Run in browser mode or native desktop window:

```bash
./start.command
# or
.venv/bin/python desktop_app.py
```

## Verification Checklist Before Opening a PR

Run all checks locally before submitting:

```bash
# 1. Shell script syntax
bash -n build_app.sh scripts/build_dmg.sh start.command

# 2. Frontend JS syntax & CSS brace balance
node --check frontend/js/api.js
node --check frontend/js/icons.js
node --check frontend/js/emblems.js
node --check frontend/js/charts.js
node --check frontend/js/app.js
.venv/bin/python -c 's=open("frontend/css/style.css").read(); assert s.count("{")==s.count("}"); print("CSS braces:", s.count("{"))'

# 3. Full safety, red-team & engine test suite
.venv/bin/python -m pytest -q
```

If modifying packaging or macOS bundle assets, also test:

```bash
./build_app.sh --dmg
```

---

## Adding a New Chat App Cleaner Rule

All chat cleaners are driven by a single registry in [`backend/chat_registry.py`](backend/chat_registry.py) consumed jointly by `ChatAppScanner` and `SafetyGuard`.

1. Append a `ChatToolSpec` entry to `CHAT_TOOL_SPECS`:

```python
ChatToolSpec(
    app_id="myapp",
    display_name="MyChat",
    bundle_ids=("com.example.mychat",),
    app_bundles=("MyChat.app",),
    process_hints=("mychat",),
    data_roots=(("myapp_root", "Library/Application Support/MyChat"),),
    cache_subpaths=(
        ("myapp_root", ("Cache",), "MyChat 网页缓存", "可安全重建的静态资源缓存。"),
    ),
    quit_aliases=("mychat",),
)
```

2. Map its home-relative container path in `match_chat_root()`, verify core DB/token segments in `is_chat_core_protected_path()`, and strictly whitelist allowed relative subpaths in `is_allowed_chat_cleanup_path()`.
3. Add a sandbox unit test in `tests/test_safety_and_engines.py` proving databases/credentials are blocked across all scopes while safe caches remain cleanable.

---

## Adding a New Proxy or VPN Client Protection Rule

All proxy and VPN rules live in a single registry in [`backend/proxy_registry.py`](backend/proxy_registry.py), consumed by `SafetyGuard`, `NetworkDoctor`, and `CleanupScanner`.

1. Add a client spec dictionary to `PROXY_CLIENT_SPECS`:

```python
{
    "id": "my_proxy",
    "name": "MyProxy",
    "ecosystem": "Mihomo",
    "paths": (
        "Library/Application Support/com.example.myproxy",
        "Library/Preferences/com.example.myproxy.plist",
        ".config/myproxy",
    ),
    "app_names": ("MyProxy.app",),
    "process_keywords": ("myproxy",),
    "default_ports": (7890,),
},
```

2. Pay special attention to short/common app names (≤ 4 chars or single dictionary words like `surge` / `stash`): add them to `PROXY_EXACT_TOKENS` instead of substring `PROXY_CONFIG_KEYWORDS` so unrelated apps are never false-positive matched.
3. Add a regression assertion in `tests/test_safety_and_engines.py` verifying configs, `.app` bundle, LaunchAgents, and process quit are protected.
