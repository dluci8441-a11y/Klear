"""Comprehensive safety & engine verification suite for Klear.

All filesystem tests run inside isolated pytest `tmp_path` sandboxes and NEVER touch
real user files or system directories.
"""

from __future__ import annotations

import os
import plistlib
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from send2trash import send2trash as real_send2trash

ROOT_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT_DIR))


def _read_frontend_app_js() -> str:
    """Concatenate native ES module entrypoint and submodules in logical order for contract checks."""
    js_root = ROOT_DIR / "frontend" / "js"
    mod_dir = js_root / "modules"
    order = (
        "state.js",
        "i18n.js",
        "ui.js",
        "overview.js",
        "cleanup.js",
        "dev_artifacts.js",
        "ai_models.js",
        "space.js",
        "duplicates.js",
        "apps.js",
        "network.js",
        "actions.js",
        "overlays.js",
    )
    parts: list[str] = []
    if mod_dir.is_dir():
        for name in order:
            p = mod_dir / name
            if p.is_file():
                parts.append(p.read_text(encoding="utf-8"))
        for extra in sorted(mod_dir.glob("*.js")):
            if extra.name not in order:
                parts.append(extra.read_text(encoding="utf-8"))
    parts.append((js_root / "app.js").read_text(encoding="utf-8"))
    return "\n".join(parts)

from backend.app import create_app  # noqa: E402
from backend.network_doctor import (  # noqa: E402
    NetworkDoctor,
    analyze_bypass_rules,
    classify_time_drift,
    detect_dead_proxy,
    parse_scutil_proxy,
)
from backend.safety_guard import SafetyGuard, get_file_disk_usage  # noqa: E402
from backend.scanner_cleanup import CleanupScanner  # noqa: E402
from backend.scanner_leftovers import LeftoverScanner  # noqa: E402
from backend.scanner_space import SpaceScanner  # noqa: E402
from backend.storage import StorageManager  # noqa: E402


def _authed_client(app) -> TestClient:
    return TestClient(
        app,
        base_url="http://127.0.0.1:18765",
        headers={"X-Klear-Token": app.state.session_token},
    )


@pytest.fixture()
def sandbox(tmp_path: Path):
    """Create isolated HOME, DATA, and fake Trash directories for each test."""
    home = tmp_path / "home"
    data = tmp_path / "data"
    apps = tmp_path / "Applications"
    fake_trash = tmp_path / "FakeTrash"
    for d in (
        home / "Library" / "Caches",
        home / "Library" / "Logs",
        home / "Library" / "Application Support",
        home / "Library" / "Containers",
        home / "Library" / "Group Containers",
        home / "Library" / "Preferences",
        home / "Library" / "Saved Application State",
        home / "Downloads",
        home / "Documents",
        home / ".ssh",
        home / ".config",
        data,
        apps,
        fake_trash,
    ):
        d.mkdir(parents=True, exist_ok=True)

    storage = StorageManager(data_dir=data)
    trashed_log: list[str] = []

    def sandbox_trash(p: str) -> None:
        src = Path(p)
        trashed_log.append(str(src))
        dst = fake_trash / f"{src.name}.{len(trashed_log)}"
        shutil.move(str(src), str(dst))

    guard = SafetyGuard(
        home_dir=home,
        storage=storage,
        trash_fn=sandbox_trash,
        running_processes_fn=lambda: [],
        app_dirs=[apps],
    )
    return {
        "tmp": tmp_path,
        "home": home,
        "data": data,
        "apps": apps,
        "fake_trash": fake_trash,
        "storage": storage,
        "guard": guard,
        "trashed_log": trashed_log,
    }


# ---------------------------------------------------------------------------
# 1. Static Source Security Audit (100% Reversible + Zero External CDN)
# ---------------------------------------------------------------------------
def test_static_security_audit():
    backend_dir = ROOT_DIR / "backend"
    frontend_dir = ROOT_DIR / "frontend"

    forbidden_calls = ("os.remove", "os.unlink", "shutil.rmtree", "rm -rf", "forceTerminate", "SIGKILL", "kill -9")
    send2trash_files: list[str] = []

    for py_file in backend_dir.glob("*.py"):
        src = py_file.read_text(encoding="utf-8")
        for pat in forbidden_calls:
            assert pat not in src, f"{py_file.name} 中禁止出现危险删除或强杀调用: {pat}"
        if "send2trash" in src:
            send2trash_files.append(py_file.name)

    assert send2trash_files == ["safety_guard.py"], (
        f"send2trash 仅允许在 safety_guard.py 中使用，当前发现: {send2trash_files}"
    )

    # Confirm default SafetyGuard binds real send2trash
    default_guard = SafetyGuard(home_dir=ROOT_DIR / "tests")
    assert default_guard._trash_fn is real_send2trash

    # Audit frontend for zero external CDN URLs
    cdn_re = re.compile(r"https?://", re.IGNORECASE)
    for fe_file in frontend_dir.rglob("*"):
        if fe_file.is_file() and fe_file.suffix in (".html", ".css", ".js"):
            content = fe_file.read_text(encoding="utf-8")
            assert not cdn_re.search(content), f"前端文件 {fe_file} 包含外部 URL，违反离线零 CDN 规范"


# ---------------------------------------------------------------------------
# 2. Symlink Escape & TOCTOU Protection
# ---------------------------------------------------------------------------
def test_symlink_escape_and_toctou_blocked(sandbox):
    guard: SafetyGuard = sandbox["guard"]
    home: Path = sandbox["home"]

    secret_ssh = home / ".ssh" / "id_rsa"
    secret_ssh.write_text("PRIVATE-KEY", encoding="utf-8")
    secret_doc = home / "Documents" / "contract.txt"
    secret_doc.write_text("CONFIDENTIAL", encoding="utf-8")

    # Symlink inside Caches pointing to /etc/hosts
    sym_etc = home / "Library" / "Caches" / "evil_etc"
    sym_etc.symlink_to("/etc/hosts")

    # Symlink inside Caches pointing to ~/.ssh/id_rsa
    sym_ssh = home / "Library" / "Caches" / "evil_ssh"
    sym_ssh.symlink_to(secret_ssh)

    # Symlink inside Caches pointing to ~/Documents/contract.txt
    sym_doc = home / "Library" / "Caches" / "evil_doc"
    sym_doc.symlink_to(secret_doc)

    # Ancestor symlink directory inside Caches pointing to ~/Documents
    sym_dir = home / "Library" / "Caches" / "sym_dir"
    sym_dir.symlink_to(home / "Documents")
    nested_target = sym_dir / "contract.txt"

    res = guard.safe_trash(
        [str(sym_etc), str(sym_ssh), str(sym_doc), str(nested_target)],
        scope="auto_cleanup",
    )
    assert res.trashed_count == 0
    assert res.blocked_count == 4
    assert secret_ssh.exists()
    assert secret_doc.exists()

    # TOCTOU: file passes validate_for_scan, then replaced by symlink before safe_trash
    toctou_path = home / "Library" / "Caches" / "toctou_cache.tmp"
    toctou_path.write_text("safe cache", encoding="utf-8")
    assert guard.validate_for_scan(str(toctou_path), scope="auto_cleanup").allowed is True

    # Replace with symlink via os.replace (no os.unlink)
    tmp_sym = home / "Library" / "Caches" / "toctou_tmp_sym"
    tmp_sym.symlink_to(secret_doc)
    os.replace(tmp_sym, toctou_path)

    toctou_res = guard.safe_trash([str(toctou_path)], scope="auto_cleanup")
    assert toctou_res.trashed_count == 0
    assert toctou_res.blocked_count == 1
    assert secret_doc.exists()


# ---------------------------------------------------------------------------
# 3. Proxy Config Iron-Law Protection (Mainstream Clash / VPN Clients)
# ---------------------------------------------------------------------------
def test_proxy_config_iron_law_and_log_cleanup(sandbox):
    guard: SafetyGuard = sandbox["guard"]
    home: Path = sandbox["home"]

    protected_samples = [
        home / ".config" / "clash" / "config.yaml",
        home / ".config" / "mihomo" / "Country.mmdb",
        home / ".config" / "clash-verge" / "verge.yml",
        home / "Library" / "Application Support" / "io.github.clash-verge-rev.clash-verge-rev" / "profiles" / "profile.yaml",
        home / "Library" / "Application Support" / "mihomo-party" / "config.json",
        home / "Library" / "Application Support" / "com.west2online.ClashX" / "profile.yaml",
        home / "Library" / "Preferences" / "com.west2online.ClashX.plist",
        home / "Library" / "Application Support" / "V2rayU" / "config.json",
        home / "Library" / "Preferences" / "net.yanue.V2rayU.plist",
        home / "Library" / "Application Support" / "v2rayN" / "guiNConfig.json",
        home / "Library" / "Application Support" / "FoXray" / "geoip.dat",
        home / "Library" / "Application Support" / "ShadowsocksX-NG" / "ss.sqlite",
        home / "Library" / "Preferences" / "com.qiuyuzhou.ShadowsocksX-NG.plist",
        home / "Library" / "Containers" / "com.liguangming.Shadowrocket" / "Data" / "shadowrocket.db",
    ]
    for p in protected_samples:
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text("secret-proxy-subscription-data", encoding="utf-8")

    # Every protected sample must be blocked across ALL scopes
    for scope in ("auto_cleanup", "proxy_log_cleanup", "leftover_cleanup", "manual_space", "manual_duplicate"):
        res = guard.safe_trash([str(p) for p in protected_samples], scope=scope)
        assert res.trashed_count == 0, f"scope={scope} 意外放行了代理保护文件!"
        assert res.blocked_count == len(protected_samples)

    # Proxy logs: only >10MB or >7d .log files inside proxy logs dir are eligible
    verge_logs = (
        home
        / "Library"
        / "Application Support"
        / "io.github.clash-verge-rev.clash-verge-rev"
        / "logs"
    )
    verge_logs.mkdir(parents=True, exist_ok=True)

    fresh_small_log = verge_logs / "today.log"
    fresh_small_log.write_text("recent small log", encoding="utf-8")

    old_log = verge_logs / "old_core.log"
    old_log.write_text("old proxy log content", encoding="utf-8")
    old_ts = time.time() - (10 * 86400)
    os.utime(old_log, (old_ts, old_ts))

    config_inside_logs = verge_logs / "sub_backup.yaml"
    config_inside_logs.write_text("proxies: []", encoding="utf-8")

    scanner = CleanupScanner(guard)
    scan_res = scanner.scan_all()
    proxy_log_paths = {i.path for i in scan_res.items if i.category == "proxy_logs"}
    assert str(os.path.realpath(old_log)) in proxy_log_paths
    assert str(os.path.realpath(fresh_small_log)) not in proxy_log_paths
    assert str(os.path.realpath(config_inside_logs)) not in proxy_log_paths

    # Even if forced into proxy_log_cleanup, config.yaml and fresh_small_log are blocked, old_log succeeds
    trash_res = guard.safe_trash(
        [str(config_inside_logs), str(fresh_small_log), str(old_log)],
        scope="proxy_log_cleanup",
    )
    assert trash_res.trashed_count == 1
    assert trash_res.blocked_count == 2
    assert config_inside_logs.exists()
    assert fresh_small_log.exists()
    assert not old_log.exists()


# ---------------------------------------------------------------------------
# 4. Browser Login State Protection & Running Browser Block
# ---------------------------------------------------------------------------
def test_browser_state_and_running_cache_protection(sandbox):
    home: Path = sandbox["home"]
    storage: StorageManager = sandbox["storage"]

    chrome_cookies = home / "Library" / "Application Support" / "Google" / "Chrome" / "Default" / "Cookies"
    chrome_ls = home / "Library" / "Application Support" / "Google" / "Chrome" / "Default" / "Local Storage" / "leveldb"
    chrome_ext = home / "Library" / "Application Support" / "Google" / "Chrome" / "Default" / "Extensions" / "abc"
    safari_dir = home / "Library" / "Safari" / "Bookmarks.plist"
    for p in (chrome_cookies, chrome_ls, chrome_ext, safari_dir):
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text("login-state", encoding="utf-8")

    chrome_http_cache = home / "Library" / "Caches" / "Google" / "Chrome" / "Default" / "Cache"
    chrome_http_cache.mkdir(parents=True, exist_ok=True)
    (chrome_http_cache / "f_00001").write_bytes(b"A" * 4096)

    # Guard with Chrome running
    guard_running = SafetyGuard(
        home_dir=home,
        storage=storage,
        trash_fn=sandbox["guard"]._trash_fn,
        running_processes_fn=lambda: [(9999, "Google Chrome", "/Applications/Google Chrome.app")],
    )
    # Login state always blocked
    res_login = guard_running.safe_trash(
        [str(chrome_cookies), str(chrome_ls), str(chrome_ext), str(safari_dir)],
        scope="manual_space",
    )
    assert res_login.trashed_count == 0
    assert res_login.blocked_count == 4

    # HTTP cache blocked when Chrome is running
    scan_running = CleanupScanner(guard_running).scan_all()
    chrome_items = [i for i in scan_running.items if "Chrome" in i.name]
    assert len(chrome_items) == 1
    assert chrome_items[0].is_blocked is True
    assert "Google Chrome" in (chrome_items[0].block_reason or "")

    res_cache_blocked = guard_running.safe_trash([str(chrome_http_cache)], scope="auto_cleanup")
    assert res_cache_blocked.trashed_count == 0
    assert res_cache_blocked.blocked_count == 1

    # When Chrome is closed, pure HTTP cache CAN be trashed while login state stays intact
    res_cache_ok = sandbox["guard"].safe_trash([str(chrome_http_cache)], scope="auto_cleanup")
    assert res_cache_ok.trashed_count == 1
    assert chrome_cookies.exists()


# ---------------------------------------------------------------------------
# 5. Live Subprocess Open File Occupancy Detection
# ---------------------------------------------------------------------------
def test_running_process_open_file_occupancy_detection(sandbox):
    guard: SafetyGuard = sandbox["guard"]
    home: Path = sandbox["home"]

    busy_dir = home / "Library" / "Caches" / "com.test.busyapp"
    busy_dir.mkdir(parents=True, exist_ok=True)
    busy_file = busy_dir / "active_stream.bin"
    busy_file.write_bytes(b"active-write" * 100)

    # Start a real subprocess keeping busy_file open
    proc = subprocess.Popen(
        [
            sys.executable,
            "-c",
            (
                "import sys, time; "
                "f = open(sys.argv[1], 'a+b'); "
                "sys.stdout.write('READY\\n'); sys.stdout.flush(); "
                "time.sleep(30)"
            ),
            str(busy_file),
        ],
        stdout=subprocess.PIPE,
        text=True,
    )
    try:
        ready = proc.stdout.readline().strip()
        assert ready == "READY"

        blocked_res = guard.safe_trash([str(busy_file)], scope="auto_cleanup")
        assert blocked_res.trashed_count == 0
        assert blocked_res.blocked_count == 1
        assert "占用" in (blocked_res.results[0].reason or "")
        assert busy_file.exists()
    finally:
        proc.terminate()
        proc.wait(timeout=5)

    # After process terminates, trashing succeeds
    ok_res = guard.safe_trash([str(busy_file)], scope="auto_cleanup")
    assert ok_res.trashed_count == 1
    assert not busy_file.exists()


# ---------------------------------------------------------------------------
# 6. Czkawka 3-Stage Duplicate Engine
# ---------------------------------------------------------------------------
def test_czkawka_three_stage_duplicate_detection(sandbox):
    guard: SafetyGuard = sandbox["guard"]
    home: Path = sandbox["home"]
    dup_dir = home / "Downloads" / "dups_test"
    dup_dir.mkdir(parents=True, exist_ok=True)

    # 1. Unique size (skipped after stage 1)
    (dup_dir / "unique.bin").write_bytes(b"U" * 10000)

    # 2. Same size (16KB), different head/tail (filtered at stage 2)
    (dup_dir / "diff_edge_1.bin").write_bytes(b"A" * 16384)
    (dup_dir / "diff_edge_2.bin").write_bytes(b"B" * 16384)

    # 3. Same size (16KB), IDENTICAL first 4KB and last 4KB, DIFFERENT middle (filtered at stage 3!)
    head = b"H" * 4096
    tail = b"T" * 4096
    (dup_dir / "same_edge_mid1.bin").write_bytes(head + (b"X" * 8192) + tail)
    (dup_dir / "same_edge_mid2.bin").write_bytes(head + (b"Y" * 8192) + tail)

    # 4. Exact duplicate pair (16KB)
    exact_payload = b"EXACT_HEAD" + (b"M" * 16364) + b"EXACT_TAIL"
    f_old = dup_dir / "exact_old.bin"
    f_new = dup_dir / "exact_new.bin"
    f_old.write_bytes(exact_payload)
    f_new.write_bytes(exact_payload)
    t_old = time.time() - 3600
    os.utime(f_old, (t_old, t_old))

    scanner = SpaceScanner(guard)
    res = scanner.scan_duplicates(str(dup_dir), min_size_kb=1)

    assert res.funnel["total_files_scanned"] == 7
    assert res.funnel["stage1_size_candidates"] == 6
    assert res.funnel["stage2_partial_hash_candidates"] == 4
    assert res.funnel["stage3_exact_duplicate_files"] == 2
    assert res.total_groups == 1
    assert res.total_wasted_bytes == len(exact_payload)
    assert [f.name for f in res.groups[0].files] == ["exact_old.bin", "exact_new.bin"]


# ---------------------------------------------------------------------------
# 7. Pearcleaner Info.plist Leftover Cross-Referencing
# ---------------------------------------------------------------------------
def test_pearcleaner_info_plist_leftovers(sandbox):
    guard: SafetyGuard = sandbox["guard"]
    home: Path = sandbox["home"]
    apps: Path = sandbox["apps"]

    # Create installed app with Info.plist
    installed_plist = apps / "MyEditor.app" / "Contents" / "Info.plist"
    installed_plist.parent.mkdir(parents=True, exist_ok=True)
    with open(installed_plist, "wb") as f:
        plistlib.dump(
            {
                "CFBundleIdentifier": "com.acme.MyEditor",
                "CFBundleName": "MyEditor",
            },
            f,
        )

    # Create ~/Library entries:
    # A) Installed app support (must NOT be flagged)
    installed_sup = home / "Library" / "Application Support" / "com.acme.MyEditor"
    installed_sup.mkdir(parents=True)
    (installed_sup / "state.txt").write_text("ok", encoding="utf-8")

    # B) Apple system entry (must NOT be flagged)
    apple_sup = home / "Library" / "Application Support" / "com.apple.fake"
    apple_sup.mkdir(parents=True)
    (apple_sup / "sys.txt").write_text("apple", encoding="utf-8")

    # C) Proxy entry (must NOT be flagged)
    proxy_sup = home / "Library" / "Application Support" / "io.github.clash-verge-rev.clash-verge-rev"
    proxy_sup.mkdir(parents=True)
    (proxy_sup / "config.yaml").write_text("port: 7897", encoding="utf-8")

    # D) Orphaned uninstalled app entry (aged >14d, MUST be flagged, medium risk, default_checked=False)
    orphan_sup = home / "Library" / "Application Support" / "com.ghost.UninstalledTool"
    orphan_sup.mkdir(parents=True)
    orphan_file = orphan_sup / "orphan.bin"
    orphan_file.write_bytes(b"Z" * 2048)
    stale_ts = time.time() - 30 * 86400
    os.utime(orphan_file, (stale_ts, stale_ts))
    os.utime(orphan_sup, (stale_ts, stale_ts))

    res = LeftoverScanner(guard, app_dirs=[apps]).scan_leftovers()
    assert res.installed_apps_count == 1
    names = [i.name for i in res.items]
    assert names == ["com.ghost.UninstalledTool"]
    item = res.items[0]
    assert item.default_checked is False
    assert item.risk_level == "medium"
    assert "请先在访达" in item.notice


# ---------------------------------------------------------------------------
# 8. Space Lens Symlink Loop Immunity & Large Files
# ---------------------------------------------------------------------------
def test_space_lens_symlink_loop_immunity(sandbox):
    guard: SafetyGuard = sandbox["guard"]
    home: Path = sandbox["home"]
    work = home / "Workspace"
    sub = work / "sub"
    sub.mkdir(parents=True)
    (sub / "normal.txt").write_bytes(b"N" * 5000)
    (sub / "big_video.mp4").write_bytes(b"V" * (2 * 1024 * 1024))
    # Cyclic symlink pointing back to parent
    (sub / "loop_back").symlink_to(work)

    res = SpaceScanner(guard).scan_space_lens(str(work), min_large_mb=1)
    assert res.skipped_symlink_count >= 1
    assert res.total_size_bytes == 5000 + 2 * 1024 * 1024
    assert len(res.large_files) == 1
    assert res.large_files[0].name == "big_video.mp4"


# ---------------------------------------------------------------------------
# 9. Exclusions, Cleanup History Receipts & Reversible Trash
# ---------------------------------------------------------------------------
def test_exclusions_and_cleanup_history(sandbox):
    guard: SafetyGuard = sandbox["guard"]
    home: Path = sandbox["home"]
    storage: StorageManager = sandbox["storage"]

    c1 = home / "Library" / "Caches" / "com.demo.excluded"
    c2 = home / "Library" / "Caches" / "com.demo.removable"
    c1.mkdir(parents=True)
    c2.mkdir(parents=True)
    (c1 / "a.cache").write_bytes(b"1" * 2048)
    (c2 / "b.cache").write_bytes(b"2" * 4096)

    storage.add_exclusion(str(c1), note="保留")
    res = guard.safe_trash([str(c1), str(c2)], scope="auto_cleanup")
    assert res.trashed_count == 1
    assert res.blocked_count == 1
    assert c1.exists()
    assert not c2.exists()
    assert len(sandbox["trashed_log"]) == 1

    history = storage.get_history()
    assert len(history) == 1
    assert history[0]["receipt_id"] == res.receipt_id
    assert history[0]["trashed_count"] == 1


# ---------------------------------------------------------------------------
# 10. Network Doctor & System Time Drift Thresholds
# ---------------------------------------------------------------------------
def test_network_doctor_rules_and_time_thresholds(sandbox):
    home: Path = sandbox["home"]
    (home / ".config" / "mihomo").mkdir(parents=True)
    (home / ".config" / "mihomo" / "config.yaml").write_text("mixed-port: 7890", encoding="utf-8")
    (home / "Library" / "Containers" / "com.liguangming.Shadowrocket").mkdir(parents=True)

    scutil_sample = """<dictionary> {
      HTTPEnable : 1
      HTTPProxy : 127.0.0.1
      HTTPPort : 7890
      HTTPSEnable : 1
      HTTPSProxy : 127.0.0.1
      HTTPSPort : 7890
      SOCKSEnable : 0
      ExceptionsList : <array> {
        0 : *.local
        1 : 169.254/16
      }
    }"""
    parsed = parse_scutil_proxy(scutil_sample)
    assert parsed["http_enabled"] is True
    assert parsed["http_port"] == 7890
    assert parsed["exceptions_list"] == ["*.local", "169.254/16"]

    bypass = analyze_bypass_rules(parsed["exceptions_list"])
    assert bypass["is_healthy"] is False
    assert "127.0.0.1" in bypass["missing"]
    assert "localhost" in bypass["missing"]

    # Dead proxy: port 7890 enabled on 127.0.0.1, no listener & probe returns False
    dead = detect_dead_proxy(parsed, listening_ports={}, tcp_probe_fn=lambda h, p: False)
    assert dead["is_dead_proxy"] is True
    assert len(dead["dead_endpoints"]) == 2

    # Healthy proxy when listener exists
    alive = detect_dead_proxy(
        parsed,
        listening_ports={7890: {"port": 7890, "process": "mihomo", "pid": 123}},
    )
    assert alive["is_dead_proxy"] is False

    # System time drift thresholds (<3s normal, 3-8s warning, >=8s critical)
    assert classify_time_drift(1.2)[0] == "normal"
    assert classify_time_drift(3.0)[0] == "warning"
    assert classify_time_drift(7.9)[0] == "warning"
    assert classify_time_drift(8.0)[0] == "critical"
    assert classify_time_drift(15.4)[0] == "critical"

    # Proxy client detection & "已锁定保护" badge
    doc = NetworkDoctor(home_dir=home)
    clients = doc.detect_proxy_clients(listening_ports={}, app_search_dirs=[sandbox["apps"]])
    client_ids = {c["id"] for c in clients}
    assert "mihomo_party" in client_ids
    assert "shadowrocket" in client_ids
    for c in clients:
        assert c["protection_status"] == "已锁定保护"


# ---------------------------------------------------------------------------
# 11. FastAPI Integration Tests
# ---------------------------------------------------------------------------
def test_fastapi_endpoints_integration(sandbox):
    app = create_app(
        home_dir=sandbox["home"],
        data_dir=sandbox["data"],
        app_dirs=[sandbox["apps"]],
    )
    client = _authed_client(app)

    r_health = client.get("/api/health")
    assert r_health.status_code == 200
    assert r_health.json()["host_binding"] == "127.0.0.1"

    r_home = client.get("/", params={"boot_nonce": app.state.boot_nonce})
    assert r_home.status_code == 200
    assert "Klear" in r_home.text

    r_overview = client.get("/api/overview")
    assert r_overview.status_code == 200
    assert "disk" in r_overview.json()
    assert "memory" in r_overview.json()

    r_trash_block = client.post(
        "/api/actions/trash",
        json={"paths": ["/etc/passwd", str(sandbox["home"] / ".ssh" / "id_rsa")], "scope": "auto_cleanup"},
    )
    assert r_trash_block.status_code == 200
    body = r_trash_block.json()
    assert body["trashed_count"] == 0
    assert body["blocked_count"] == 2

    excl_target = str(sandbox["home"] / "Library" / "Caches" / "keep_me")
    r_add_excl = client.post("/api/exclusions", json={"path": excl_target, "note": "test"})
    assert r_add_excl.status_code == 200
    assert len(client.get("/api/exclusions").json()["items"]) == 1
    assert client.get("/api/history").status_code == 200


# ---------------------------------------------------------------------------
# 12. Real-Device Regression Tests (Proxy/VPN, Process False Positives, Dedup, GeoServices)
# ---------------------------------------------------------------------------
def test_clash_verge_protection_and_detection(sandbox):
    guard: SafetyGuard = sandbox["guard"]
    home: Path = sandbox["home"]
    apps: Path = sandbox["apps"]

    verge_paths = [
        home / "Library" / "Application Support" / "io.github.clash-verge-rev.clash-verge-rev" / "config.yaml",
        home / ".config" / "clash-verge" / "nodes.yaml",
        home / "Library" / "Preferences" / "io.github.clash-verge-rev.clash-verge-rev.plist",
        home / "Library" / "Caches" / "io.github.clash-verge-rev.clash-verge-rev" / "cache.bin",
        home / "Library" / "Containers" / "com.nssurge.surge-mac" / "Data" / "state.db",
    ]
    for p in verge_paths:
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(b"proxy-protected-data" * 128)

    # Iron-law blocked across all scopes
    for scope in ("auto_cleanup", "proxy_log_cleanup", "leftover_cleanup", "manual_space", "manual_duplicate"):
        res = guard.safe_trash([str(p) for p in verge_paths], scope=scope)
        assert res.trashed_count == 0
        assert res.blocked_count == len(verge_paths)

    # Regular cleanup scan must not include protected proxy caches
    scan_res = CleanupScanner(guard).scan_all()
    assert not any("clash-verge" in i.path.lower() or "surge-mac" in i.path.lower() for i in scan_res.items)

    # App bundle detection & NetworkDoctor status
    verge_app = apps / "Clash Verge.app"
    (verge_app / "Contents").mkdir(parents=True, exist_ok=True)
    doc = NetworkDoctor(home_dir=home)
    clients = doc.detect_proxy_clients(listening_ports={}, app_search_dirs=[apps])
    verge_clients = [c for c in clients if c["id"] == "clash_verge_rev"]
    assert len(verge_clients) == 1
    c = verge_clients[0]
    assert c["name"] == "Clash Verge / Rev"
    assert c["protection_status"] == "已锁定保护"
    assert any("Clash Verge.app" in p for p in c["protected_paths"])
    assert any("clash-verge" in p.lower() for p in c["protected_paths"])


def test_running_process_matching_no_false_positives(sandbox):
    home: Path = sandbox["home"]
    storage: StorageManager = sandbox["storage"]

    procs = [
        (101, "Arc", "/Applications/Arc.app/Contents/MacOS/Arc"),
        (
            102,
            "PeopleWidget_macOSExtension",
            "/System/Applications/People.app/Contents/PlugIns/PeopleWidget_macOSExtension.appex",
        ),
        (
            103,
            "DesktopSettingsIntents",
            "/System/Library/ExtensionKit/DesktopSettingsIntents.appex",
        ),
    ]
    guard = SafetyGuard(
        home_dir=home,
        storage=storage,
        trash_fn=sandbox["guard"]._trash_fn,
        running_processes_fn=lambda: procs,
    )

    for folder in (
        "PhotosSearch.aapbz",
        "CCTClearcutLogger",
        "com.raycast.macos",
        "com.quark.clouddrive.desktop",
    ):
        p = home / "Library" / "Caches" / folder
        p.mkdir(parents=True, exist_ok=True)
        (p / "data.bin").write_bytes(b"X" * 2048)
        assert guard.detect_running_app_for_path(os.path.realpath(p)) is None

    # Real Arc browser cache folders MUST still match Arc
    for arc_rel in ("Library/Caches/Arc/Default/Cache", "Library/Caches/company.thebrowser.browser/Default/Cache"):
        arc_p = home / arc_rel
        arc_p.mkdir(parents=True, exist_ok=True)
        assert guard.detect_running_app_for_path(os.path.realpath(arc_p)) == "Arc"

    # Real Raycast & QuarkCloudDrive processes match accurately
    guard_real = SafetyGuard(
        home_dir=home,
        storage=storage,
        trash_fn=sandbox["guard"]._trash_fn,
        running_processes_fn=lambda: [
            (201, "Raycast", "/Applications/Raycast.app/Contents/MacOS/Raycast"),
            (202, "QuarkCloudDrive", "/Applications/QuarkCloudDrive.app/Contents/MacOS/QuarkCloudDrive"),
        ],
    )
    assert (
        guard_real.detect_running_app_for_path(os.path.realpath(home / "Library" / "Caches" / "com.raycast.macos"))
        == "Raycast"
    )
    assert (
        guard_real.detect_running_app_for_path(
            os.path.realpath(home / "Library" / "Caches" / "com.quark.clouddrive.desktop")
        )
        == "QuarkCloudDrive"
    )

    # Metadata files like .DS_Store and .localized must be skipped by CleanupScanner
    (home / "Library" / "Caches" / ".DS_Store").write_bytes(b"D" * 4096)
    (home / "Library" / "Logs" / ".localized").write_bytes(b"L" * 4096)
    scan_res = CleanupScanner(guard).scan_all()
    names = {i.name for i in scan_res.items}
    assert ".DS_Store" not in names
    assert ".localized" not in names


def test_browser_parent_child_cache_deduplication(sandbox):
    guard: SafetyGuard = sandbox["guard"]
    home: Path = sandbox["home"]

    chrome_cache = home / "Library" / "Caches" / "Google" / "Chrome" / "Default" / "Cache"
    chrome_code = home / "Library" / "Caches" / "Google" / "Chrome" / "Default" / "Code Cache"
    edge_cache = home / "Library" / "Caches" / "Microsoft Edge" / "Default" / "Cache"
    arc_cache = home / "Library" / "Caches" / "Arc" / "Default" / "Cache"
    for d in (chrome_cache, chrome_code, edge_cache, arc_cache):
        d.mkdir(parents=True, exist_ok=True)

    (chrome_cache / "f1").write_bytes(b"A" * 8192)
    (chrome_code / "f2").write_bytes(b"B" * 4096)
    (edge_cache / "f3").write_bytes(b"C" * 4096)
    (arc_cache / "f4").write_bytes(b"D" * 4096)

    scan_res = CleanupScanner(guard).scan_all()
    paths = {i.path for i in scan_res.items}

    # Parent directories must NOT appear alongside child HTTP caches
    assert os.path.realpath(home / "Library" / "Caches" / "Google") not in paths
    assert os.path.realpath(home / "Library" / "Caches" / "Microsoft Edge") not in paths
    assert os.path.realpath(home / "Library" / "Caches" / "Arc") not in paths

    # Child HTTP cache directories MUST appear once each without double-counting
    for d in (chrome_cache, chrome_code, edge_cache, arc_cache):
        assert os.path.realpath(d) in paths
    assert scan_res.total_reclaimable_bytes == 8192 + 4096 + 4096 + 4096


def test_resident_system_cache_and_occupancy_formatting(sandbox):
    home: Path = sandbox["home"]
    storage: StorageManager = sandbox["storage"]

    geo = home / "Library" / "Caches" / "GeoServices"
    geo.mkdir(parents=True, exist_ok=True)
    (geo / "tiles.bin").write_bytes(b"G" * 4096)

    scan_res = CleanupScanner(sandbox["guard"]).scan_all()
    geo_items = [i for i in scan_res.items if i.name == "GeoServices"]
    assert len(geo_items) == 1
    assert geo_items[0].category_label == "系统常驻缓存"
    assert geo_items[0].default_checked is False
    assert geo_items[0].risk_level == "medium"

    # Holder formatting with real process name
    guard_named = SafetyGuard(
        home_dir=home,
        storage=storage,
        trash_fn=sandbox["guard"]._trash_fn,
        running_processes_fn=lambda: [],
        open_files_fn=lambda _p: [(889, "geod")],
    )
    msg_named = guard_named.check_occupancy(os.path.realpath(geo))
    assert msg_named is not None
    assert "geod (PID 889)" in msg_named

    # Holder formatting when process name is unavailable or already "PID 889"
    for fallback_name in ("", "PID 889"):
        guard_unnamed = SafetyGuard(
            home_dir=home,
            storage=storage,
            trash_fn=sandbox["guard"]._trash_fn,
            running_processes_fn=lambda: [],
            open_files_fn=lambda _p, fn=fallback_name: [(889, fn)],
        )
        msg_unnamed = guard_unnamed.check_occupancy(os.path.realpath(geo))
        assert msg_unnamed is not None
        assert "PID 889" in msg_unnamed
        assert "PID 889(PID:889)" not in msg_unnamed
        assert "(PID:889)" not in msg_unnamed


# ---------------------------------------------------------------------------
# 13. Round-2 Real-Device Regression Tests
# ---------------------------------------------------------------------------
def test_space_lens_sparse_file_physical_size(sandbox):
    guard: SafetyGuard = sandbox["guard"]
    home: Path = sandbox["home"]
    work = home / "SparseWork"
    work.mkdir(parents=True)

    sparse_file = work / "sparse_test.bin"
    with open(sparse_file, "wb") as f:
        f.seek(32 * 1024 * 1024)
        f.write(b"X")

    st = sparse_file.stat(follow_symlinks=False)
    phys, logical, is_sparse = get_file_disk_usage(st)
    assert logical > 32 * 1024 * 1024
    assert phys < 1024 * 1024
    assert is_sparse is True

    res = SpaceScanner(guard).scan_space_lens(str(work), min_large_mb=1)
    assert res.total_size_bytes < 1024 * 1024
    assert len(res.top_entries) == 1
    assert res.top_entries[0].is_sparse is True
    assert res.top_entries[0].logical_size_human is not None
    assert res.large_files == []


def test_space_lens_high_risk_protections(sandbox):
    guard: SafetyGuard = sandbox["guard"]
    home: Path = sandbox["home"]

    git_pack = home / "Projects" / "repo" / ".git" / "objects" / "pack" / "pack-1.pack"
    docker_raw = home / "Library" / "Containers" / "com.docker.docker" / "Data" / "vms" / "0" / "data" / "Docker.raw"
    app_dylib = home / "Library" / "Application Support" / "LarkShell" / "app" / "Lark.app" / "Contents" / "Frameworks" / "libfoo.dylib"
    sdk_dylib = home / "SDK" / "libnative.dylib"
    codex_db = home / ".codex" / "thread_history_1.sqlite"
    codex_log = home / ".codex" / "old.log"

    for p in (git_pack, docker_raw, app_dylib, sdk_dylib, codex_db, codex_log):
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(b"DATA" * 1024)

    codex_root = home / ".codex"
    locked_targets = [git_pack, docker_raw, app_dylib, sdk_dylib, codex_db, codex_root]
    res_blocked = guard.safe_trash([str(p) for p in locked_targets], scope="manual_space")
    assert res_blocked.trashed_count == 0
    assert res_blocked.blocked_count == len(locked_targets)

    # Reason checks
    assert ".git" in (guard.validate_for_scan(str(git_pack), scope="manual_space").reason or "")
    docker_reason = guard.validate_for_scan(str(docker_raw), scope="manual_space").reason or ""
    assert "Docker Desktop" in docker_reason or "docker system prune" in docker_reason
    assert ".app" in (guard.validate_for_scan(str(app_dylib), scope="manual_space").reason or "")
    assert "访达定位" in (guard.validate_for_scan(str(sdk_dylib), scope="manual_space").reason or "")
    assert "访达定位" in (guard.validate_for_scan(str(codex_db), scope="manual_space").reason or "")
    assert "下钻" in (guard.validate_for_scan(str(codex_root), scope="manual_space").reason or "")

    # Top-level space lens marks ~/.codex as protected
    space_home = SpaceScanner(guard).scan_space_lens(str(home), min_large_mb=1)
    codex_entry = next(e for e in space_home.top_entries if e.name == ".codex")
    assert codex_entry.can_trash is False
    assert "下钻" in (codex_entry.block_reason or "")

    # Drilling into ~/.codex allows trashing regular log files inside it
    res_log = guard.safe_trash([str(codex_log)], scope="manual_space")
    assert res_log.trashed_count == 1
    assert codex_db.exists()


def test_cleanup_incomplete_downloads_and_app_residuals(sandbox):
    guard: SafetyGuard = sandbox["guard"]
    home: Path = sandbox["home"]

    old_dl = home / "Downloads" / "movie.mp4.crdownload"
    fresh_dl = home / "Downloads" / "fresh.part"
    old_dl.write_bytes(b"P" * 4096)
    fresh_dl.write_bytes(b"F" * 4096)
    old_ts = time.time() - (10 * 86400)
    os.utime(old_dl, (old_ts, old_ts))

    # Safe app residuals + protected sibling data that must NEVER be touched
    jy_dmg = home / "Movies" / "JianyingPro" / "User Data" / "Download" / "update.dmg.tmp"
    jy_cache = home / "Movies" / "JianyingPro" / "User Data" / "Cache" / "agencycache" / "proxy.mp4"
    jy_proj = home / "Movies" / "JianyingPro" / "User Data" / "Projects" / "my_proj" / "draft.json"
    jy_model = home / "Movies" / "JianyingPro" / "User Data" / "SupplysStore" / "model.bin"
    lark_upd = home / "Library" / "Application Support" / "LarkShell" / "update" / "update_downloading" / "pkg.zip"
    lark_sdk = home / "Library" / "Application Support" / "LarkShell" / "sdk_storage" / "chat.db"
    crx_cache = home / "Library" / "Application Support" / "Google" / "GoogleUpdater" / "crx_cache" / "ext.crx3"
    wallpaper = home / "Library" / "Application Support" / "com.apple.wallpaper" / "aerials" / "videos" / "earth.mov"

    for p in (jy_dmg, jy_cache, jy_proj, jy_model, lark_upd, lark_sdk, crx_cache, wallpaper):
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(b"R" * 4096)

    scan_res = CleanupScanner(guard).scan_all()
    by_path = {i.path: i for i in scan_res.items}

    # Incomplete downloads
    assert os.path.realpath(old_dl) in by_path
    assert os.path.realpath(fresh_dl) not in by_path
    dl_item = by_path[os.path.realpath(old_dl)]
    assert dl_item.risk_level == "medium"
    assert dl_item.default_checked is False

    # Safe residuals present with expected defaults (LarkShell update_downloading now owned exclusively by ChatAppScanner)
    expected_safe = [
        (jy_dmg, "low", True),
        (jy_cache.parent, "low", True),
        (crx_cache.parent, "low", True),
        (wallpaper.parent, "medium", False),
    ]
    for target, risk, checked in expected_safe:
        rp = os.path.realpath(target)
        assert rp in by_path, f"Missing expected safe residual: {target}"
        assert by_path[rp].risk_level == risk
        assert by_path[rp].default_checked is checked

    # No double counting of LarkShell/update/update_downloading in generic cleanup
    assert os.path.realpath(lark_upd.parent) not in by_path

    # ChatAppScanner picks up LarkShell/update/update_downloading exclusively
    from backend.scanner_chat import ChatAppScanner

    chat_res = ChatAppScanner(guard).scan_chat_apps()
    feishu_sum = next(a for a in chat_res.apps if a.app_id == "feishu")
    assert any(it.path == os.path.realpath(lark_upd.parent) for it in feishu_sum.items)

    # Protected siblings must NOT appear and must be blocked under auto_cleanup
    for prot in (jy_proj, jy_model, lark_sdk):
        rp = os.path.realpath(prot)
        assert rp not in by_path
        assert os.path.realpath(prot.parent) not in by_path
    res_prot = guard.safe_trash([str(jy_proj), str(jy_model), str(lark_sdk)], scope="auto_cleanup")
    assert res_prot.trashed_count == 0
    assert res_prot.blocked_count == 3

    # Allowed items can be safely trashed
    res_ok = guard.safe_trash([str(old_dl), str(jy_dmg), str(crx_cache.parent)], scope="auto_cleanup")
    assert res_ok.trashed_count == 3


def test_vendor_prefix_no_cross_app_false_positive(sandbox):
    home: Path = sandbox["home"]
    storage: StorageManager = sandbox["storage"]

    guard = SafetyGuard(
        home_dir=home,
        storage=storage,
        trash_fn=sandbox["guard"]._trash_fn,
        running_processes_fn=lambda: [
            (301, "Google Chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
        ],
    )

    for folder in (
        "com.google.examplehelper",
        "com.google.GoogleUpdater",
        "com.google.GeminiMacOS",
    ):
        p = home / "Library" / "Caches" / folder
        p.mkdir(parents=True, exist_ok=True)
        (p / "cache.bin").write_bytes(b"G" * 2048)
        assert guard.detect_running_app_for_path(os.path.realpath(p)) is None

    chrome_cache = home / "Library" / "Caches" / "Google" / "Chrome" / "Default" / "Cache"
    chrome_cache.mkdir(parents=True, exist_ok=True)
    assert guard.detect_running_app_for_path(os.path.realpath(chrome_cache)) == "Google Chrome"


def test_tun_mode_bypass_audit_neutral_info():
    tun_audit = analyze_bypass_rules([], tun_active=True, system_proxy_enabled=False)
    assert tun_audit["is_healthy"] is False
    assert tun_audit["is_tun_only"] is True
    assert tun_audit["needs_warning"] is False
    assert tun_audit["status"] == "info"
    assert "TUN" in tun_audit["message"]
    assert len(tun_audit["missing"]) == 7

    sys_proxy_audit = analyze_bypass_rules([], tun_active=False, system_proxy_enabled=True)
    assert sys_proxy_audit["is_tun_only"] is False
    assert sys_proxy_audit["needs_warning"] is True
    assert sys_proxy_audit["status"] == "warning"


# ---------------------------------------------------------------------------
# 14. Desktop App Bundle Paths, Bridge & FDA Endpoints
# ---------------------------------------------------------------------------
def test_frozen_bundle_paths_and_desktop_bridge(monkeypatch, tmp_path: Path):
    import socket
    import backend.app as app_mod
    import backend.storage as storage_mod
    import desktop_app

    # Non-frozen default uses repo data/ and frontend/
    monkeypatch.delenv("KLEAR_DATA_DIR", raising=False)
    monkeypatch.delattr(sys, "frozen", raising=False)
    monkeypatch.delattr(sys, "_MEIPASS", raising=False)
    assert storage_mod._default_data_dir() == ROOT_DIR / "data"
    assert app_mod._resolve_frontend_dir() == ROOT_DIR / "frontend"

    # Frozen PyInstaller bundle reads frontend from sys._MEIPASS and writes data to ~/Library/Application Support/Klear
    fake_meipass = tmp_path / "meipass"
    (fake_meipass / "frontend").mkdir(parents=True)
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    monkeypatch.setattr(sys, "_MEIPASS", str(fake_meipass), raising=False)

    assert app_mod._resolve_frontend_dir() == fake_meipass / "frontend"
    assert storage_mod._default_data_dir() == Path.home() / "Library" / "Application Support" / "Klear"

    # Desktop bridge & free port helper
    port = desktop_app.pick_free_port(preferred=0)
    assert isinstance(port, int) and port > 0
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        s.bind(("127.0.0.1", port))
    finally:
        s.close()

    bridge = desktop_app.DesktopBridge()
    assert bridge.is_desktop() is True


def test_overview_permissions_and_fda_route(sandbox):
    app = create_app(
        home_dir=sandbox["home"],
        data_dir=sandbox["data"],
        app_dirs=[sandbox["apps"]],
    )
    client = _authed_client(app)

    r_over = client.get("/api/overview")
    assert r_over.status_code == 200
    over_body = r_over.json()
    assert "permissions" in over_body
    assert "full_disk_access" in over_body["permissions"]

    route_paths = {getattr(r, "path", "") for r in app.routes}
    assert "/api/actions/open-fda-settings" in route_paths


def test_trash_directory_dedicated_protection(sandbox):
    guard: SafetyGuard = sandbox["guard"]
    home: Path = sandbox["home"]

    trash_dir = home / ".Trash"
    trash_dir.mkdir(parents=True, exist_ok=True)
    trashed_video = trash_dir / "trashed_video.mp4"
    trashed_video.write_bytes(b"T" * (2 * 1024 * 1024))

    for target in (trash_dir, trashed_video):
        chk = guard.validate_for_scan(str(target), scope="manual_space")
        assert chk.allowed is False
        assert "macOS 废纸篓目录" in (chk.reason or "")
        assert "清空废纸篓" in (chk.reason or "")
        assert "隐藏配置根目录" not in (chk.reason or "")

    res = guard.safe_trash([str(trash_dir), str(trashed_video)], scope="manual_space")
    assert res.trashed_count == 0
    assert res.blocked_count == 2
    assert trashed_video.exists()

    space_res = SpaceScanner(guard).scan_space_lens(str(home), min_large_mb=1)
    trash_top = next(e for e in space_res.top_entries if e.name == ".Trash")
    assert trash_top.can_trash is False
    assert "废纸篓" in (trash_top.block_reason or "")
    trash_large = next(f for f in space_res.large_files if f.name == "trashed_video.mp4")
    assert trash_large.can_trash is False
    assert "废纸篓" in (trash_large.block_reason or "")


def test_frontend_polish_contracts():
    css = (ROOT_DIR / "frontend" / "css" / "style.css").read_text(encoding="utf-8")
    js = _read_frontend_app_js()
    html = (ROOT_DIR / "frontend" / "index.html").read_text(encoding="utf-8")

    assert ".main-drag-spacer" in css and "main-drag-spacer" in html
    assert "padding-bottom: 124px;" in css
    assert "white-space: nowrap;" in css and "flex-shrink: 0;" in css
    assert ".kv-item > span:first-child" in css
    assert "joinExplain(" in js
    assert "${escapeHtml(item.what_is_it)} · ${escapeHtml(item.after_delete)}" not in js


# ---------------------------------------------------------------------------
# 15. Duplicate Safety Guard, Thumbnails, Special Chars & De-Jargonization
# ---------------------------------------------------------------------------
def test_duplicate_keep_at_least_one_backend_guard(sandbox):
    guard: SafetyGuard = sandbox["guard"]
    home: Path = sandbox["home"]
    dup_dir = home / "Downloads" / "dup_guard"
    dup_dir.mkdir(parents=True)

    payload_a = b"GROUP_A" * 1024
    payload_b = b"GROUP_B" * 1024
    a1 = dup_dir / "a1.bin"
    a2 = dup_dir / "a2.bin"
    b1 = dup_dir / "b1.bin"
    b2 = dup_dir / "b2.bin"
    b3 = dup_dir / "b3.bin"
    for p in (a1, a2):
        p.write_bytes(payload_a)
    for p in (b1, b2, b3):
        p.write_bytes(payload_b)

    res_scan = SpaceScanner(guard).scan_duplicates(str(dup_dir), min_size_kb=1)
    assert res_scan.total_groups == 2

    # Attempting to trash ALL members of both groups must leave 1 surviving copy in each group
    all_paths = [str(a1), str(a2), str(b1), str(b2), str(b3)]
    trash_res = guard.safe_trash(all_paths, scope="manual_duplicate")
    assert trash_res.trashed_count == 3
    assert trash_res.blocked_count == 2
    assert sum(p.exists() for p in (a1, a2)) == 1
    assert sum(p.exists() for p in (b1, b2, b3)) == 1
    assert any("至少保留 1 份" in (r.reason or "") for r in trash_res.results if r.status == "blocked")


def test_duplicate_different_names_and_special_chars(sandbox):
    guard: SafetyGuard = sandbox["guard"]
    home: Path = sandbox["home"]
    sku_dir = home / "Downloads" / "SJ0380_SKU白底图 (批量)"
    sku_dir.mkdir(parents=True)

    webp_payload = b"RIFF\x24\x00\x00\x00WEBPVP8 " + (b"\xAA" * 4096)
    p1 = sku_dir / "左后45°.webp"
    p2 = sku_dir / 'SKU "A" (1).webp'
    p1.write_bytes(webp_payload)
    p2.write_bytes(webp_payload)
    # Identical mtime to test deterministic ordering
    ts = time.time() - 600
    os.utime(p1, (ts, ts))
    os.utime(p2, (ts, ts))

    res = SpaceScanner(guard).scan_duplicates(str(sku_dir), min_size_kb=1)
    assert res.total_groups == 1
    g = res.groups[0]
    assert g.has_different_names is True
    assert g.is_image is True
    assert len(g.files) == 2

    # Thumbnail guard & special filename validation succeed
    thumb_chk = guard.validate_for_thumbnail(str(p1))
    assert thumb_chk.allowed is True
    thumb_chk2 = guard.validate_for_thumbnail(str(p2))
    assert thumb_chk2.allowed is True


def test_thumbnail_endpoint_security_and_traversal_blocked(sandbox):
    home: Path = sandbox["home"]
    app = create_app(
        home_dir=home,
        data_dir=sandbox["data"],
        app_dirs=[sandbox["apps"]],
    )
    client = _authed_client(app)

    # Valid .webp and .png inside ~/Downloads
    img_webp = home / "Downloads" / "左后45°.webp"
    img_webp.write_bytes(b"RIFF\x10\x00\x00\x00WEBPVP8 ")
    r_ok = client.get("/api/preview/thumbnail", params={"path": str(img_webp)})
    assert r_ok.status_code == 200
    assert r_ok.headers["content-type"].startswith("image/webp")

    # Blocked targets: traversal, /etc/passwd, ~/.ssh, symlink escape, non-image, proxy dir, .git, ~/.Trash
    secret_ssh = home / ".ssh" / "id_rsa"
    secret_ssh.write_text("SECRET", encoding="utf-8")
    sym_img = home / "Downloads" / "evil.png"
    sym_img.symlink_to(secret_ssh)
    yaml_file = home / "Downloads" / "config.yaml"
    yaml_file.write_text("port: 7890", encoding="utf-8")
    proxy_img = home / ".config" / "clash" / "qr.png"
    proxy_img.parent.mkdir(parents=True, exist_ok=True)
    proxy_img.write_bytes(b"\x89PNG\r\n\x1a\n")
    git_img = home / "Projects" / "repo" / ".git" / "logo.png"
    git_img.parent.mkdir(parents=True, exist_ok=True)
    git_img.write_bytes(b"\x89PNG\r\n\x1a\n")
    trash_img = home / ".Trash" / "old.png"
    trash_img.parent.mkdir(parents=True, exist_ok=True)
    trash_img.write_bytes(b"\x89PNG\r\n\x1a\n")

    for bad_path in (
        "/etc/passwd",
        str(home / "Downloads" / ".." / ".." / ".ssh" / "id_rsa"),
        str(sym_img),
        str(yaml_file),
        str(proxy_img),
        str(git_img),
        str(trash_img),
    ):
        r_bad = client.get("/api/preview/thumbnail", params={"path": bad_path})
        assert r_bad.status_code == 403, f"Expected 403 for {bad_path}, got {r_bad.status_code}"


def test_dejargonized_frontend_and_global_error_handling(sandbox):
    app = create_app(
        home_dir=sandbox["home"],
        data_dir=sandbox["data"],
        app_dirs=[sandbox["apps"]],
    )
    route_paths = {getattr(r, "path", "") for r in app.routes}
    assert "/api/scan/cancel" in route_paths
    assert "/api/actions/open-trash" in route_paths
    assert "/api/preview/thumbnail" in route_paths

    html = (ROOT_DIR / "frontend" / "index.html").read_text(encoding="utf-8")
    app_js = _read_frontend_app_js()
    charts_js = (ROOT_DIR / "frontend" / "js" / "charts.js").read_text(encoding="utf-8")
    combined = html + "\n" + app_js + "\n" + charts_js
    for jargon in ("DaisyDisk", "Czkawka", "osascript", "Purgeable", "ExceptionsList", "send2trash"):
        assert jargon not in combined, f"发现未清理的工程师黑话: {jargon}"
    assert "Info.plist" not in app_js


def _age_tree(path: Path, days: int = 30) -> None:
    ts = time.time() - days * 86400
    if path.is_dir():
        for child in path.rglob("*"):
            os.utime(child, (ts, ts))
    os.utime(path, (ts, ts))


def test_leftovers_uuid_container_resolution(sandbox):
    guard: SafetyGuard = sandbox["guard"]
    home: Path = sandbox["home"]
    apps: Path = sandbox["apps"]

    installed_plist = apps / "MyEditor.app" / "Contents" / "Info.plist"
    installed_plist.parent.mkdir(parents=True, exist_ok=True)
    with open(installed_plist, "wb") as f:
        plistlib.dump({"CFBundleIdentifier": "com.acme.MyEditor", "CFBundleName": "MyEditor"}, f)

    containers = home / "Library" / "Containers"
    containers.mkdir(parents=True, exist_ok=True)

    # 1) UUID container belonging to Apple system component -> MUST be hidden
    c_apple = containers / "ABCC2D68-9CA8-4E12-8C22-111111111111"
    c_apple.mkdir()
    with open(c_apple / ".com.apple.containermanagerd.metadata.plist", "wb") as f:
        plistlib.dump({"MCMMetadataIdentifier": "com.apple.Safari.SandboxBroker"}, f)
    (c_apple / "big.bin").write_bytes(b"A" * (2 * 1024 * 1024))
    _age_tree(c_apple, 30)

    # 2) UUID container without metadata plist -> MUST be hidden (never show UUID gibberish)
    c_anon = containers / "BBCC2D68-9CA8-4E12-8C22-222222222222"
    c_anon.mkdir()
    (c_anon / "opaque.bin").write_bytes(b"B" * (2 * 1024 * 1024))
    _age_tree(c_anon, 30)

    # 3) UUID container belonging to an installed app -> MUST be suppressed
    c_installed = containers / "CCDD2D68-9CA8-4E12-8C22-333333333333"
    c_installed.mkdir()
    with open(c_installed / ".com.apple.containermanagerd.metadata.plist", "wb") as f:
        plistlib.dump({"MCMMetadataIdentifier": "com.acme.MyEditor"}, f)
    (c_installed / "data.bin").write_bytes(b"C" * (2 * 1024 * 1024))
    _age_tree(c_installed, 30)

    # 4) UUID container for an extension/widget -> hidden as uncertain/anonymous
    c_ext = containers / "DDDD2D68-9CA8-4E12-8C22-444444444444"
    c_ext.mkdir()
    with open(c_ext / ".com.apple.containermanagerd.metadata.plist", "wb") as f:
        plistlib.dump({"MCMMetadataIdentifier": "com.vendor.SomeWidgetExtension"}, f)
    (c_ext / "ext.bin").write_bytes(b"D" * (2 * 1024 * 1024))
    _age_tree(c_ext, 30)

    # 5) Clear uninstalled third-party UUID container -> resolved to bundle ID & shown cleanly
    c_old = containers / "EEEE2D68-9CA8-4E12-8C22-555555555555"
    c_old.mkdir()
    with open(c_old / ".com.apple.containermanagerd.metadata.plist", "wb") as f:
        plistlib.dump({"MCMMetadataIdentifier": "com.removed.OldVideoPlayer"}, f)
    (c_old / "cache.bin").write_bytes(b"E" * (2 * 1024 * 1024))
    _age_tree(c_old, 30)

    res = LeftoverScanner(guard, app_dirs=[apps]).scan_leftovers()
    assert len(res.items) == 1
    item = res.items[0]
    assert item.resolved_bundle_id == "com.removed.OldVideoPlayer"
    assert item.name == "com.removed.OldVideoPlayer"
    assert "EEEE2D68" not in item.name
    assert item.confidence == "high"
    assert item.days_inactive >= 29
    assert "Info.plist" not in item.what_is_it


def test_leftovers_suite_aliases_and_recent_activity(sandbox):
    guard: SafetyGuard = sandbox["guard"]
    home: Path = sandbox["home"]
    apps: Path = sandbox["apps"]

    for app_name, bid in [
        ("Feishu.app", "com.bytedance.feishu"),
        ("Adobe Photoshop 2025.app", "com.adobe.Photoshop"),
    ]:
        plist = apps / app_name / "Contents" / "Info.plist"
        plist.parent.mkdir(parents=True, exist_ok=True)
        with open(plist, "wb") as f:
            plistlib.dump({"CFBundleIdentifier": bid, "CFBundleName": app_name.removesuffix(".app")}, f)

    sup = home / "Library" / "Application Support"
    sup.mkdir(parents=True, exist_ok=True)

    # Feishu companion directory LarkShell -> MUST be suppressed even if >14 days & large
    larkshell = sup / "LarkShell"
    larkshell.mkdir()
    (larkshell / "data.bin").write_bytes(b"L" * (3 * 1024 * 1024))
    _age_tree(larkshell, 40)

    # Adobe shared telemetry directory com.adobe.dunamis -> MUST be suppressed
    dunamis = sup / "com.adobe.dunamis"
    dunamis.mkdir()
    (dunamis / "telemetry.bin").write_bytes(b"A" * (2 * 1024 * 1024))
    _age_tree(dunamis, 40)

    # Recently active custom tool modified 2 days ago -> MUST be suppressed
    active_tool = sup / "MediaEditorPro"
    active_tool.mkdir()
    (active_tool / "work.bin").write_bytes(b"V" * (2 * 1024 * 1024))
    _age_tree(active_tool, 2)

    # Stale large leftover (>=1 MB, >14d) -> confidence="high"
    stale_big = sup / "com.legacy.SketchPad"
    stale_big.mkdir()
    (stale_big / "archive.bin").write_bytes(b"S" * (2 * 1024 * 1024))
    _age_tree(stale_big, 25)

    # Stale tiny leftover (<1 MB, >14d) -> confidence="low"
    stale_tiny = sup / "com.tiny.SmallTool"
    stale_tiny.mkdir()
    (stale_tiny / "tiny.bin").write_bytes(b"T" * 4096)
    _age_tree(stale_tiny, 25)

    res = LeftoverScanner(guard, app_dirs=[apps]).scan_leftovers()
    by_name = {i.name: i for i in res.items}
    assert "LarkShell" not in by_name
    assert "com.adobe.dunamis" not in by_name
    assert "MediaEditorPro" not in by_name
    assert set(by_name.keys()) == {"com.legacy.SketchPad", "com.tiny.SmallTool"}
    assert by_name["com.legacy.SketchPad"].confidence == "high"
    assert by_name["com.tiny.SmallTool"].confidence == "low"
    for item in res.items:
        assert "Info.plist" not in item.what_is_it
        assert "Info.plist" not in item.after_delete
        assert "Info.plist" not in item.matched_hint


def test_network_mode_summary_concise(sandbox, monkeypatch):
    doc = NetworkDoctor(home_dir=sandbox["home"])
    monkeypatch.setattr(doc, "_run_cmd", lambda args, timeout=2.5: (0, "", ""))
    monkeypatch.setattr(doc, "get_listening_ports", lambda: {})
    monkeypatch.setattr(
        doc,
        "get_active_interfaces",
        lambda: {"tun_active": True, "tun_interfaces": ["utun9"], "default_interface": "en0"},
    )
    monkeypatch.setattr(doc, "get_network_services", lambda: [])
    monkeypatch.setattr(doc, "detect_proxy_clients", lambda listening_ports=None: [])

    snap = doc.get_network_snapshot()
    assert snap["mode_summary"] == "虚拟网卡接管"


def test_macos_native_user_system_dirs_protected_and_friendly_names(sandbox):
    guard: SafetyGuard = sandbox["guard"]
    home: Path = sandbox["home"]
    apps: Path = sandbox["apps"]

    sup = home / "Library" / "Application Support"
    sup.mkdir(parents=True, exist_ok=True)
    grp = home / "Library" / "Group Containers"
    grp.mkdir(parents=True, exist_ok=True)

    native_names = [
        "FileProvider",
        "CloudDocs",
        "Dock",
        "Quick Look",
        "icdd",
        "DifferentialPrivacy",
        "AddressBook",
        "MobileSync",
        "CrashReporter",
        "Knowledge",
        "SyncServices",
        "iCloud",
        "Apple",
        "DiskImages",
        "FaceTime",
        "Preview",
        "animoji",
        "CallHistoryDB",
    ]
    for name in native_names:
        d = sup / name
        d.mkdir(parents=True, exist_ok=True)
        (d / "sys.bin").write_bytes(b"N" * (2 * 1024 * 1024))
        _age_tree(d, 30)

    # Ensure safety guard refuses scan and trash on native macOS directories
    for check_name in ("FileProvider", "CloudDocs", "Dock", "Quick Look", "icdd", "DifferentialPrivacy"):
        p = str(sup / check_name)
        assert not guard.validate_for_scan(p, scope="leftover_cleanup").allowed
        assert not guard.validate_for_trash(p, scope="leftover_cleanup").allowed

    # Third-party apps with friendly Chinese mapping + Docker (must NOT false-match "Dock")
    for parent, name in [
        (sup, "com.xingin.discover"),
        (sup, "com.yueyou.cyreader"),
        (grp, "group.com.2stable.2fa"),
        (sup, "Docker"),
    ]:
        d = parent / name
        d.mkdir(parents=True, exist_ok=True)
        (d / "data.bin").write_bytes(b"U" * (2 * 1024 * 1024))
        _age_tree(d, 30)

    res = LeftoverScanner(guard, app_dirs=[apps]).scan_leftovers()
    by_name = {i.name: i for i in res.items}

    for name in native_names:
        assert name not in by_name, f"Native macOS dir should never appear in leftovers: {name}"

    assert by_name["com.xingin.discover"].display_name == "小红书"
    assert by_name["com.yueyou.cyreader"].display_name == "七猫小说"
    assert by_name["group.com.2stable.2fa"].display_name == "2FA 验证码数据（清理前请确认已备份）"
    assert "Docker" in by_name


def test_initial_idle_views_hide_duplicate_topbar_buttons():
    app_js = _read_frontend_app_js()

    ov_start = app_js.index("async function loadOverview()")
    cl_start = app_js.index("function renderCleanupView()")
    sp_start = app_js.index("// ==================== 3. SPACE LENS & DUPLICATES ====================")
    lf_start = app_js.index("function renderLeftoversView()")
    lf_end = app_js.index("async function runLeftoverScan()")

    ov_src = app_js[ov_start:cl_start]
    cl_src = app_js[cl_start:sp_start]
    lf_src = app_js[lf_start:lf_end]

    # Overview: only shows topbar rescan button after smartScanState === "ready", styled as secondary btn
    assert "const isSmartReady" in ov_src
    assert 'id="btn-top-smart-scan"' in ov_src
    assert 'btn-primary" id="btn-top-smart-scan"' not in ov_src
    assert "重新体检" in ov_src

    # Cleanup & Leftovers: clear actions.innerHTML = "" before early return when idle;
    # show lightweight secondary "重新扫描" btn only after results exist
    for src, btn_id in ((cl_src, "btn-scan-cleanup"), (lf_src, "btn-scan-leftovers")):
        early_block = src[: src.index("return;")]
        post_block = src[src.index("return;") :]
        assert 'actions.innerHTML = "";' in early_block
        assert btn_id not in early_block
        assert f'<button class="btn" id="{btn_id}">' in post_block
        assert f'btn-primary" id="{btn_id}"' not in post_block
        assert "重新扫描" in post_block


def _make_fake_app(app_path: Path, bundle_id: str, name: str, payload_size: int = 4096) -> Path:
    plist = app_path / "Contents" / "Info.plist"
    plist.parent.mkdir(parents=True, exist_ok=True)
    with open(plist, "wb") as f:
        plistlib.dump(
            {
                "CFBundleIdentifier": bundle_id,
                "CFBundleName": name,
                "CFBundleDisplayName": name,
                "CFBundleExecutable": name,
                "CFBundleShortVersionString": "1.2.3",
            },
            f,
        )
    res_dir = app_path / "Contents" / "Resources"
    res_dir.mkdir(parents=True, exist_ok=True)
    bin_file = app_path / "Contents" / "MacOS" / name
    bin_file.parent.mkdir(parents=True, exist_ok=True)
    bin_file.write_bytes(b"B" * payload_size)
    return app_path


def test_app_uninstall_safety_boundaries(sandbox):
    home: Path = sandbox["home"]
    apps: Path = sandbox["apps"]
    storage = StorageManager(data_dir=sandbox["data"])
    trashed: list[str] = []

    demo_app = _make_fake_app(apps / "DemoTool.app", "com.demo.DemoTool", "DemoTool", 8192)
    apple_app = _make_fake_app(apps / "AppleUtil.app", "com.apple.FakeUtil", "AppleUtil")
    self_app = _make_fake_app(apps / "Klear.app", "com.klear.app", "Klear")
    verge_app = _make_fake_app(apps / "Clash Verge.app", "io.github.clash-verge-rev.clash-verge-rev", "Clash Verge")
    tailscale_app = _make_fake_app(apps / "Tailscale.app", "io.tailscale.ipn.macos", "Tailscale")

    outside_target = sandbox["tmp"] / "Outside.app"
    outside_target.mkdir()
    sym_app = apps / "SymlinkEscape.app"
    sym_app.symlink_to(outside_target)

    # Companion library entries for DemoTool
    assoc_sup = home / "Library" / "Application Support" / "com.demo.DemoTool"
    assoc_sup.mkdir(parents=True, exist_ok=True)
    (assoc_sup / "db.dat").write_bytes(b"D" * 4096)
    assoc_cache = home / "Library" / "Caches" / "com.demo.DemoTool"
    assoc_cache.mkdir(parents=True, exist_ok=True)
    (assoc_cache / "cache.bin").write_bytes(b"C" * 2048)

    running_state = {"procs": []}
    guard = SafetyGuard(
        home_dir=home,
        storage=storage,
        trash_fn=lambda p: trashed.append(p),
        running_processes_fn=lambda: running_state["procs"],
        open_files_fn=lambda _p: [],
        app_dirs=[apps],
    )

    # 1) Never allow /Applications root itself or internal files inside .app
    assert not guard.validate_for_trash(str(apps), scope="app_uninstall").allowed
    assert not guard.validate_for_trash(str(demo_app / "Contents" / "Info.plist"), scope="app_uninstall").allowed

    # 2) Apple, Klear itself, Clash Verge, Tailscale, and symlink apps must all be blocked
    for protected_app in (apple_app, self_app, verge_app, tailscale_app, sym_app):
        chk_scan = guard.validate_for_scan(str(protected_app), scope="app_uninstall")
        chk_trash = guard.validate_for_trash(str(protected_app), scope="app_uninstall")
        assert chk_scan.allowed is False
        assert chk_trash.allowed is False

    # 3) Running DemoTool.app must be blocked before uninstalling
    running_state["procs"] = [(4242, "DemoTool", f"{demo_app}/Contents/MacOS/DemoTool")]
    run_chk = guard.validate_for_trash(str(demo_app), scope="app_uninstall")
    assert run_chk.allowed is False
    assert "正在运行" in (run_chk.reason or "")

    # 4) Once stopped, DemoTool.app + companion dirs can be safely trashed
    running_state["procs"] = []
    res = guard.safe_trash([str(demo_app), str(assoc_sup), str(assoc_cache)], scope="app_uninstall")
    assert res.trashed_count == 3
    assert res.blocked_count == 0
    assert len(trashed) == 3

    # 5) Simulate admin-permission failure when trashing /Applications .app bundle
    def raise_perm(_p: str) -> None:
        raise PermissionError("Operation not permitted")

    perm_guard = SafetyGuard(
        home_dir=home,
        storage=storage,
        trash_fn=raise_perm,
        running_processes_fn=lambda: [],
        open_files_fn=lambda _p: [],
        app_dirs=[apps],
    )
    perm_res = perm_guard.safe_trash([str(demo_app)], scope="app_uninstall")
    assert perm_res.error_count == 1
    assert "管理员权限" in (perm_res.results[0].reason or "")
    assert "访达的应用程序中拖入废纸篓" in (perm_res.results[0].reason or "")


def test_app_scanner_and_icon_endpoint_security(sandbox, monkeypatch):
    from backend.scanner_apps import AppScanner

    home: Path = sandbox["home"]
    apps: Path = sandbox["apps"]

    big_app = _make_fake_app(apps / "BigStudio.app", "com.studio.BigStudio", "BigStudio", 16384)
    small_app = _make_fake_app(apps / "TinyNote.app", "com.note.TinyNote", "TinyNote", 2048)
    _make_fake_app(apps / "Clash Verge.app", "io.github.clash-verge-rev.clash-verge-rev", "Clash Verge", 4096)
    _make_fake_app(apps / "Klear.app", "com.klear.app", "Klear", 4096)

    sup_big = home / "Library" / "Application Support" / "com.studio.BigStudio"
    sup_big.mkdir(parents=True, exist_ok=True)
    (sup_big / "assets.pak").write_bytes(b"X" * 32768)

    # Native FileProvider must NEVER be attached even if name somehow overlapped
    fp = home / "Library" / "Application Support" / "FileProvider"
    fp.mkdir(parents=True, exist_ok=True)
    (fp / "fp.bin").write_bytes(b"F" * 4096)

    guard = SafetyGuard(
        home_dir=home,
        storage=StorageManager(data_dir=sandbox["data"]),
        trash_fn=lambda _p: None,
        running_processes_fn=lambda: [],
        open_files_fn=lambda _p: [],
        app_dirs=[apps],
    )
    res = AppScanner(guard, app_dirs=[apps]).scan_installed_apps()
    assert res.apps_count == 4
    by_name = {a.name: a for a in res.items}
    assert by_name["BigStudio"].associated_size_bytes == 32768
    assert by_name["BigStudio"].total_size_bytes == by_name["BigStudio"].app_size_bytes + 32768
    assert res.items[0].name == "BigStudio"
    assert by_name["Clash Verge"].is_protected is True
    assert by_name["Klear"].is_protected is True
    assert small_app.exists()

    # Verify /api/preview/app-icon path traversal & protection boundaries
    app = create_app(home_dir=home, data_dir=sandbox["data"], app_dirs=[apps])
    client = _authed_client(app)

    fake_png = home / "Library" / "Caches" / "Klear" / "app_icons" / "ok.png"
    fake_png.parent.mkdir(parents=True, exist_ok=True)
    fake_png.write_bytes(b"\x89PNG\r\n\x1a\n")
    monkeypatch.setattr("backend.app.extract_app_icon_png", lambda _g, _p: fake_png)

    r_ok = client.get("/api/preview/app-icon", params={"path": str(big_app)})
    assert r_ok.status_code == 200
    assert r_ok.headers["content-type"].startswith("image/png")

    sym_app = apps / "BadSym.app"
    sym_app.symlink_to(home / ".ssh")
    for bad_path in (
        "/etc/passwd",
        str(home / ".ssh" / "id_rsa"),
        str(big_app / "Contents" / "Info.plist"),
        str(apps / ".." / ".." / "etc" / "passwd"),
        str(sym_app),
        str(sup_big),
    ):
        r_bad = client.get("/api/preview/app-icon", params={"path": bad_path})
        assert r_bad.status_code == 403, f"Expected 403 for {bad_path}, got {r_bad.status_code}"


def test_local_snapshots_parser_and_endpoint(sandbox, monkeypatch):
    from backend.scanner_space import parse_local_snapshots

    assert parse_local_snapshots("Snapshots for disk /:\n") == []

    sample = (
        "Snapshots for disk /:\n"
        "com.apple.TimeMachine.2026-12-04-123045.local\n"
        "com.apple.os.update-A1B2C3D4E5\n"
    )
    parsed = parse_local_snapshots(sample)
    assert len(parsed) == 2
    assert parsed[0].kind == "Time Machine 本地快照"
    assert parsed[0].timestamp_label == "2026-12-04 12:30:45"
    assert parsed[1].kind == "系统更新/内部还原点"

    app = create_app(home_dir=sandbox["home"], data_dir=sandbox["data"], app_dirs=[sandbox["apps"]])
    client = _authed_client(app)

    class _FakeProc:
        stdout = sample
        stderr = ""
        returncode = 0

    monkeypatch.setattr("backend.scanner_space.subprocess.run", lambda *a, **kw: _FakeProc())
    r = client.get("/api/space/snapshots")
    assert r.status_code == 200
    body = r.json()
    assert body["count"] == 2
    assert body["has_snapshots"] is True
    assert body["thin_command"] == "tmutil thinlocalsnapshots / 10000000000 4"


def test_build_script_fixed_signing_identity_fallback():
    script = (ROOT_DIR / "build_app.sh").read_text(encoding="utf-8")
    assert "KLEAR_SIGN_IDENTITY" in script
    assert "Klear Local" in script
    assert "security find-identity -v -p codesigning" in script
    assert 'codesign --force --deep --sign - "$APP_BUNDLE"' in script
    assert "dist/Klear.app" in script
    assert "com.klear.app" in script


def test_similar_images_dhash_clustering_and_keep_one_guard(sandbox):
    from PIL import Image, ImageDraw, ImageEnhance

    home: Path = sandbox["home"]
    storage = StorageManager(data_dir=sandbox["data"])
    trashed: list[str] = []
    guard = SafetyGuard(
        home_dir=home,
        storage=storage,
        trash_fn=lambda p: trashed.append(p),
        running_processes_fn=lambda: [],
        open_files_fn=lambda _p: [],
    )

    sim_dir = home / "Downloads" / "similar_photos"
    sim_dir.mkdir(parents=True, exist_ok=True)

    # Create a distinctive diagonal landscape + geometric image (good gradients for dHash)
    base_img = Image.new("RGB", (512, 512), (24, 90, 180))
    draw = ImageDraw.Draw(base_img)
    for y in range(512):
        draw.line([(0, y), (512, y)], fill=(int(20 + 180 * y / 512), int(60 + 140 * y / 512), int(210 - 130 * y / 512)))
    draw.rectangle([40, 60, 260, 320], fill=(245, 200, 40))
    draw.ellipse([240, 210, 470, 440], fill=(220, 45, 65))

    p_hi = sim_dir / "hero_master.png"
    base_img.save(p_hi, format="PNG")

    p_jpg = sim_dir / "hero_copy.jpg"
    base_img.resize((256, 256), Image.Resampling.LANCZOS).save(p_jpg, format="JPEG", quality=85)

    p_webp = sim_dir / "hero_tuned.webp"
    tuned = ImageEnhance.Brightness(base_img.resize((256, 256), Image.Resampling.LANCZOS)).enhance(1.06)
    tuned.save(p_webp, format="WEBP", quality=82)

    # Ensure >=10 KB threshold or set min_size_kb=0
    # Unrelated completely opposite diagonal + grid image
    other_img = Image.new("RGB", (256, 256), (250, 250, 250))
    od = ImageDraw.Draw(other_img)
    for x in range(0, 256, 32):
        od.rectangle([x, 0, x + 15, 256], fill=(10, 10, 10))
    for x in range(0, 256):
        od.line([(x, 0), (x, 256)], fill=(int(255 - x * 0.9), 20, int(x * 0.8)))
    p_other = sim_dir / "unrelated_bars.png"
    other_img.save(p_other, format="PNG")

    res = SpaceScanner(guard).scan_similar_images(str(sim_dir), sensitivity="strict", min_size_kb=0)
    assert res.total_images_scanned == 4
    assert res.total_groups == 1
    grp = res.groups[0]
    grp_names = {f.name for f in grp.files}
    assert grp_names == {"hero_master.png", "hero_copy.jpg", "hero_tuned.webp"}
    assert "unrelated_bars.png" not in grp_names
    assert grp.files[0].name == "hero_master.png"
    assert grp.files[0].is_recommended_keep is True
    assert grp.files[0].resolution == "512×512"

    # Attempt to trash ALL 3 members -> keep-at-least-1 backend lock blocks the final copy
    trash_res = guard.safe_trash([f.path for f in grp.files], scope="manual_duplicate")
    assert trash_res.trashed_count == 2
    assert trash_res.blocked_count == 1
    assert any("至少保留 1 份" in (r.reason or "") for r in trash_res.results if r.status == "blocked")


def test_space_trends_ledger_recording_and_diff(sandbox):
    storage = StorageManager(data_dir=sandbox["data"])
    gb = 1024 ** 3

    # Day 1 only -> prompt indicates tracking just started
    storage.record_space_trend(
        used_bytes=100 * gb,
        total_bytes=500 * gb,
        free_bytes=400 * gb,
        top_dirs={"Documents": 10 * gb, "Downloads": 5 * gb},
        date_str="2026-12-01",
    )
    first_sum = storage.summarize_space_trend()
    assert first_sum["has_comparison"] is False
    assert "已开始为您记录空间变化" in first_sum["summary_text"]

    # Day 2 -> computes +3.40 GB and highlights Documents growth
    storage.record_space_trend(
        used_bytes=int(103.4 * gb),
        total_bytes=500 * gb,
        free_bytes=int(396.6 * gb),
        top_dirs={"Documents": int(12.9 * gb), "Downloads": int(5.5 * gb)},
        date_str="2026-12-04",
    )
    diff_sum = storage.summarize_space_trend()
    assert diff_sum["has_comparison"] is True
    assert diff_sum["days_ago"] == 3
    assert "+3.40 GB" in diff_sum["summary_text"]
    assert "文稿" in diff_sum["summary_text"]
    assert diff_sum["top_growth"][0]["label"] == "文稿"

    # Retain at most 90 days
    for i in range(1, 100):
        day = f"2026-{(i - 1) // 28 + 1:02d}-{(i - 1) % 28 + 1:02d}"
        storage.record_space_trend(used_bytes=100 * gb, total_bytes=500 * gb, free_bytes=400 * gb, date_str=day)
    assert len(storage.get_space_trends()) <= 90


def test_launch_agents_orphan_detection_and_proxy_protection(sandbox):
    from backend.scanner_launch_agents import LaunchAgentScanner

    home: Path = sandbox["home"]
    user_la = home / "Library" / "LaunchAgents"
    user_la.mkdir(parents=True, exist_ok=True)
    sys_la = sandbox["tmp"] / "SystemGlobalLaunchAgents"
    sys_la.mkdir(parents=True, exist_ok=True)

    real_bin = sandbox["tmp"] / "alive_helper"
    real_bin.write_text("#!/bin/sh\necho ok\n", encoding="utf-8")

    # 1) Orphaned user LaunchAgent (binary deleted)
    orphan_plist = user_la / "com.oldapp.updater.plist"
    with open(orphan_plist, "wb") as f:
        plistlib.dump({"Label": "com.oldapp.updater", "ProgramArguments": [str(sandbox["tmp"] / "gone_bin")], "RunAtLoad": True}, f)

    # 2) Valid user LaunchAgent
    alive_plist = user_la / "com.myapp.helper.plist"
    with open(alive_plist, "wb") as f:
        plistlib.dump({"Label": "com.myapp.helper", "Program": str(real_bin), "RunAtLoad": True}, f)

    # 3) Apple plist & WireGuard VPN plist (MUST be locked)
    apple_plist = user_la / "com.apple.photoanalysis.test.plist"
    with open(apple_plist, "wb") as f:
        plistlib.dump({"Label": "com.apple.photoanalysis.test", "Program": "/usr/bin/true", "RunAtLoad": True}, f)

    vpn_plist = user_la / "com.wireguard.macos.agent.plist"
    with open(vpn_plist, "wb") as f:
        plistlib.dump({"Label": "com.wireguard.macos.agent", "Program": str(sandbox["tmp"] / "missing_wg"), "RunAtLoad": True}, f)

    # 4) Global /Library/LaunchAgents plist (read-only)
    global_plist = sys_la / "com.global.daemon.plist"
    with open(global_plist, "wb") as f:
        plistlib.dump({"Label": "com.global.daemon", "Program": str(sandbox["tmp"] / "gone_global"), "RunAtLoad": True}, f)

    booted_out: list[str] = []
    trashed: list[str] = []
    guard = SafetyGuard(
        home_dir=home,
        storage=StorageManager(data_dir=sandbox["data"]),
        trash_fn=lambda p: trashed.append(p),
        running_processes_fn=lambda: [],
        open_files_fn=lambda _p: [],
        bootout_fn=lambda p: booted_out.append(p),
    )

    res = LaunchAgentScanner(guard, user_agents_dir=user_la, system_agents_dir=sys_la).scan_launch_agents()
    assert res.orphaned_count == 1
    assert res.items[0].label == "com.oldapp.updater"
    assert res.items[0].is_orphaned is True
    assert res.items[0].can_trash is True

    by_label = {x.label: x for x in res.items}
    assert by_label["com.apple.photoanalysis.test"].is_protected is True
    assert by_label["com.apple.photoanalysis.test"].can_trash is False
    assert by_label["com.wireguard.macos.agent"].is_protected is True
    assert by_label["com.wireguard.macos.agent"].can_trash is False
    assert by_label["com.global.daemon"].scope_level == "system_global"
    assert by_label["com.global.daemon"].can_trash is False

    # Safe trash calls bootout_fn before send2trash for user orphaned agent, and blocks protected/system items
    t_res = guard.safe_trash(
        [str(orphan_plist), str(apple_plist), str(vpn_plist), str(global_plist)],
        scope="launch_agent_cleanup",
    )
    assert t_res.trashed_count == 1
    assert t_res.blocked_count == 3
    assert len(booted_out) == 1 and booted_out[0] == os.path.realpath(orphan_plist)
    assert len(trashed) == 1 and trashed[0] == os.path.realpath(orphan_plist)


def test_network_four_stage_diagnostics_conclusion():
    from backend.network_doctor import synthesize_four_stage_conclusion

    def _stages(l="green", dom="green", dns="green", prx="green"):
        return [
            {"key": "local_network", "status": l},
            {"key": "domestic_direct", "status": dom},
            {"key": "dns_resolution", "status": dns},
            {"key": "proxy_egress", "status": prx},
        ]

    all_ok = synthesize_four_stage_conclusion(_stages())
    assert all_ok["level"] == "green"
    assert "全部通畅" in all_ok["headline"]

    proxy_fail = synthesize_four_stage_conclusion(_stages(prx="red"), proxy_client_name="Clash Verge")
    assert proxy_fail["level"] == "yellow"
    assert "Clash Verge" in proxy_fail["headline"]
    assert "切换节点" in proxy_fail["headline"]

    dns_fail = synthesize_four_stage_conclusion(_stages(dns="red"))
    assert "刷新域名缓存" in dns_fail["headline"]

    local_fail = synthesize_four_stage_conclusion(_stages(l="red"))
    assert local_fail["level"] == "red"
    assert "路由器" in local_fail["headline"]


def test_app_uninstaller_zero_cross_app_collateral(sandbox):
    from backend.scanner_apps import AppScanner

    home: Path = sandbox["home"]
    apps: Path = sandbox["apps"]

    # Google Drive (Info.plist CFBundleName="drivefs" while .app stem is "Google Drive")
    _make_fake_app(apps / "Google Drive.app", "com.google.drivefs", "drivefs", 204800)
    # Shortcut app (<50 KB)
    _make_fake_app(apps / "Google Docs.app", "com.google.drivefs.shortcuts.docs", "docs", 4096)
    # Other installed apps
    _make_fake_app(apps / "Google Chrome.app", "com.google.Chrome", "Google Chrome", 102400)
    _make_fake_app(apps / "QuarkCloudDrive.app", "com.quark.clouddrive.desktop", "QuarkCloudDrive", 102400)
    _make_fake_app(apps / "Google Helper.app", "com.google.examplehelper", "Google Helper", 102400)
    _make_fake_app(apps / "Electron.app", "com.github.Electron", "Electron", 102400)
    _make_fake_app(apps / "Lark.app", "com.electron.lark", "Lark", 102400)

    sup = home / "Library" / "Application Support"
    caches = home / "Library" / "Caches"

    # Shared vendor root Google containing Google/DriveFS and Google/Chrome
    g_drivefs = sup / "Google" / "DriveFS"
    g_drivefs.mkdir(parents=True, exist_ok=True)
    (g_drivefs / "sync.db").write_bytes(b"G" * 8192)

    g_cache_drivefs = caches / "Google" / "DriveFS"
    g_cache_drivefs.mkdir(parents=True, exist_ok=True)
    (g_cache_drivefs / "thumb.bin").write_bytes(b"C" * 4096)

    g_chrome = sup / "Google" / "Chrome" / "Default"
    g_chrome.mkdir(parents=True, exist_ok=True)
    (g_chrome / "Cookies").write_text("secret", encoding="utf-8")

    quark_sup = sup / "QuarkCloudDrive"
    quark_sup.mkdir(parents=True, exist_ok=True)
    (quark_sup / "quark.db").write_bytes(b"Q" * 16384)

    helper_sup = sup / "com.google.examplehelper"
    helper_sup.mkdir(parents=True, exist_ok=True)
    (helper_sup / "ag.db").write_bytes(b"A" * 16384)

    lark_shell = sup / "LarkShell"
    lark_shell.mkdir(parents=True, exist_ok=True)
    (lark_shell / "shell.bin").write_bytes(b"L" * 16384)

    lark_elec = sup / "com.electron.lark"
    lark_elec.mkdir(parents=True, exist_ok=True)
    (lark_elec / "user.bin").write_bytes(b"E" * 8192)

    guard = SafetyGuard(
        home_dir=home,
        storage=StorageManager(data_dir=sandbox["data"]),
        trash_fn=lambda _p: None,
        running_processes_fn=lambda: [],
        open_files_fn=lambda _p: [],
        app_dirs=[apps],
    )

    # Hard block shared vendor root dirs and browser profiles in app_uninstall scope
    assert guard.validate_for_trash(str(sup / "Google"), scope="app_uninstall").allowed is False
    assert guard.validate_for_trash(str(caches / "Google"), scope="app_uninstall").allowed is False
    assert guard.validate_for_trash(str(sup / "Google" / "Chrome"), scope="app_uninstall").allowed is False

    res = AppScanner(guard, app_dirs=[apps]).scan_installed_apps()
    by_bid = {a.bundle_id: a for a in res.items}

    gdrive = by_bid["com.google.drivefs"]
    assert gdrive.display_name == "Google Drive"
    gdrive_assoc_names = {x.name for x in gdrive.associated_items}
    assert gdrive_assoc_names == {"Google/DriveFS"}
    for forbidden in ("Google", "Google/Chrome", "QuarkCloudDrive", "com.google.examplehelper"):
        assert forbidden not in gdrive_assoc_names

    gdocs = by_bid["com.google.drivefs.shortcuts.docs"]
    assert gdocs.is_shortcut is True
    assert gdocs.associated_size_bytes == 0

    electron = by_bid["com.github.Electron"]
    assert electron.associated_size_bytes == 0

    lark = by_bid["com.electron.lark"]
    lark_assoc = {x.name for x in lark.associated_items}
    assert "LarkShell" in lark_assoc
    assert "com.electron.lark" in lark_assoc


def test_launch_agents_human_readable_titles(sandbox):
    from backend.scanner_launch_agents import LaunchAgentScanner

    home: Path = sandbox["home"]
    user_la = home / "Library" / "LaunchAgents"
    user_la.mkdir(parents=True, exist_ok=True)
    sys_la = sandbox["tmp"] / "EmptySysLA"
    sys_la.mkdir(parents=True, exist_ok=True)

    labels = [
        ("com.google.keystone.agent.plist", "com.google.keystone.agent"),
        ("com.google.GoogleUpdater.wake.plist", "com.google.GoogleUpdater.wake"),
        ("com.example.sync.daemon.plist", "com.example.sync.daemon"),
        ("com.example.studio.backup.plist", "com.example.studio.backup"),
    ]
    for fname, lbl in labels:
        with open(user_la / fname, "wb") as f:
            plistlib.dump({"Label": lbl, "Program": "/bin/sh", "RunAtLoad": True}, f)

    guard = SafetyGuard(
        home_dir=home,
        storage=StorageManager(data_dir=sandbox["data"]),
        trash_fn=lambda _p: None,
        running_processes_fn=lambda: [],
        open_files_fn=lambda _p: [],
    )
    res = LaunchAgentScanner(guard, user_agents_dir=user_la, system_agents_dir=sys_la).scan_launch_agents()
    by_lbl = {i.label: i for i in res.items}
    assert by_lbl["com.google.keystone.agent"].display_name == "Google 软件自动更新组件"
    assert by_lbl["com.google.GoogleUpdater.wake"].display_name == "Google 自动更新唤醒任务"
    assert by_lbl["com.example.sync.daemon"].display_name == "Example 后台核心服务"
    assert by_lbl["com.example.studio.backup"].display_name == "Studio 自动备份服务"

    bad_bare = {"agent", "daemon", "backup", "wake", "helper", "service"}
    for item in res.items:
        assert item.display_name.strip().lower() not in bad_bare


def test_network_full_process_name_tun_probe_and_clean_copy(sandbox, monkeypatch):
    import backend.network_doctor as nd_mod

    doc = NetworkDoctor(home_dir=sandbox["home"])

    # 1) lsof truncated "ControlCe" / "KlearHelp" -> full psutil process name
    lsof_sample = (
        "COMMAND   PID USER   FD   TYPE DEVICE SIZE/OFF NODE NAME\n"
        "ControlCe 512 alice   8u  IPv4 0x1      0t0  TCP *:7000 (LISTEN)\n"
        "KlearHelp 777 alice   9u  IPv4 0x2      0t0  TCP 127.0.0.1:59915 (LISTEN)\n"
    )
    monkeypatch.setattr(doc, "_run_cmd", lambda args, timeout=3.0: (0, lsof_sample, "") if args[0] == "lsof" else (0, "", ""))
    monkeypatch.setattr(nd_mod.psutil, "net_connections", lambda kind="tcp": [])

    class _FakeProc:
        def __init__(self, pid):
            self.pid = pid

        def name(self):
            return {512: "ControlCenter", 777: "KlearHelper"}.get(self.pid, "Unknown")

    monkeypatch.setattr(nd_mod.psutil, "Process", _FakeProc)
    ports = doc.get_listening_ports()
    assert ports[7000]["process"] == "ControlCenter"
    assert ports[59915]["process"] == "KlearHelper"

    # 2) TUN Stage 4 succeeds when multi-point probe returns ok
    doc2 = NetworkDoctor(home_dir=sandbox["home"])
    monkeypatch.setattr(doc2, "_run_cmd", lambda args, timeout=3.0: (0, "gateway: 192.168.1.1\n", "") if args[0] == "route" else (0, "", ""))
    monkeypatch.setattr(doc2, "get_listening_ports", lambda: {})
    monkeypatch.setattr(doc2, "get_active_interfaces", lambda: {"tun_active": True, "utun_interfaces": [{"name": "utun4", "ipv4": ["198.18.0.1"]}], "active_interfaces": [{"name": "en0", "ipv4": ["192.168.1.2"]}]})
    monkeypatch.setattr(doc2, "detect_proxy_clients", lambda listening_ports=None: [{"id": "clash_verge", "name": "Clash Verge"}])
    monkeypatch.setattr(nd_mod, "_tcp_port_open", lambda host, port, timeout=2.0: True)
    monkeypatch.setattr(nd_mod.socket, "getaddrinfo", lambda *a, **kw: [(2, 1, 6, "", ("220.181.38.148", 443))])
    monkeypatch.setattr(nd_mod, "_probe_egress_endpoints", lambda urls, proxy_url=None, timeout=3.5: (True, 128.5, urls[0]))

    diag = doc2.run_network_diagnostics()
    stage4 = next(s for s in diag["stages"] if s["key"] == "proxy_egress")
    assert stage4["status"] == "green"
    assert diag["conclusion"]["level"] == "green"

    # 3) Clean copy in classify_time_drift & single diagnose CTA inside Network card
    for val in (0.5, 4.0, 12.0):
        _, label = classify_time_drift(val)
        for bad in ("V2Ray", "VMess", "Clash TLS"):
            assert bad not in label

    app_js = _read_frontend_app_js()
    net_sec = app_js[app_js.index("function loadNetworkView()") : app_js.index("async function runNetworkDiagnose()")]
    top_sec = net_sec[: net_sec.index("function renderNetworkView()")]
    assert "btn-net-refresh" in top_sec
    assert "btn-net-diagnose" not in top_sec
    assert "btn-card-diagnose" in net_sec


def test_chat_apps_wechat_v4_and_feishu_db_iron_law_and_running_lock(sandbox):
    from backend.scanner_chat import ChatAppScanner

    guard: SafetyGuard = sandbox["guard"]
    home: Path = sandbox["home"]

    # Build WeChat v4.x tree (db_storage protected vs cache/temp/old_media allowed)
    wc_root = home / "Library" / "Containers" / "com.tencent.xinWeChat" / "Data"
    xw = wc_root / "Documents" / "xwechat_files"
    acc = xw / "wxid_test123456"
    wc_db = acc / "db_storage" / "message" / "message_0.db"
    wc_db_wal = acc / "db_storage" / "message" / "message_0.db-wal"
    wc_cfg = xw / "all_users" / "config" / "global_config"
    wc_cache = acc / "cache" / "thumb.dat"
    wc_old_video = acc / "msg" / "video" / "2025-01" / "old_clip.mp4"
    wc_recent_video = acc / "msg" / "video" / "2026-12" / "new_clip.mp4"
    for p, sz in (
        (wc_db, 4096),
        (wc_db_wal, 2048),
        (wc_cfg, 1024),
        (wc_cache, 20480),
        (wc_old_video, 2 * 1024 * 1024),
        (wc_recent_video, 2 * 1024 * 1024),
    ):
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(b"x" * sz)
    old_ts = time.time() - 45 * 86400
    os.utime(wc_old_video, (old_ts, old_ts))

    # Build Feishu / LarkShell tree (sdk_storage DB & Cookies protected vs CacheStorage/log allowed)
    lark_root = home / "Library" / "Application Support" / "LarkShell"
    lark_db = lark_root / "sdk_storage" / "uid1" / "messages.db"
    lark_cookies = lark_root / "aha" / "users" / "uid1" / "profile_explorer" / "Cookies"
    lark_sw_cache = lark_root / "aha" / "users" / "uid1" / "profile_explorer" / "Service Worker" / "CacheStorage" / "blob1"
    lark_log = lark_root / "sdk_storage" / "log" / "xlog" / "app.log"
    lark_old_img = lark_root / "sdk_storage" / "uid1" / "resources" / "images" / "old_pic.png"
    for p, sz in (
        (lark_db, 4096),
        (lark_cookies, 2048),
        (lark_sw_cache, 32768),
        (lark_log, 16384),
        (lark_old_img, 1500 * 1024),
    ):
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(b"y" * sz)
    os.utime(lark_old_img, (old_ts, old_ts))

    # Iron law checks: DBs & configs & msg root MUST be blocked in every cleanup/space scope
    for prot_path in (wc_db, wc_db_wal, wc_cfg, lark_db, lark_cookies, acc, wc_old_video.parent.parent):
        for sc in ("chat_cleanup", "auto_cleanup", "manual_space"):
            res = guard.validate_for_scan(str(prot_path), scope=sc)
            assert not res.allowed, f"应严禁扫描清理聊天核心路径: {prot_path} ({sc})"

    # Subfolder under msg/video must also be blocked in chat_cleanup & auto_cleanup (only individual old files allowed)
    for sc in ("chat_cleanup", "auto_cleanup"):
        assert not guard.validate_for_scan(str(wc_old_video.parent), scope=sc).allowed

    scanner = ChatAppScanner(guard=guard)
    scan_res = scanner.scan_chat_apps()
    assert "SQLite/MMKV/LevelDB" in scan_res.tip

    wc_sum = next(a for a in scan_res.apps if a.app_id == "wechat")
    fs_sum = next(a for a in scan_res.apps if a.app_id == "feishu")
    assert wc_sum.installed and fs_sum.installed
    assert wc_sum.protected_core_bytes > 0
    assert fs_sum.protected_core_bytes > 0

    wc_paths = {i.path for i in wc_sum.items}
    assert os.path.realpath(wc_cache.parent) in wc_paths
    assert os.path.realpath(wc_old_video) in wc_paths
    assert os.path.realpath(wc_recent_video) not in wc_paths  # <30d must be excluded
    assert os.path.realpath(wc_db) not in wc_paths

    # Old media must be default_checked=False; temp cache default_checked=True
    old_vid_item = next(i for i in wc_sum.items if i.path == os.path.realpath(wc_old_video))
    cache_item = next(i for i in wc_sum.items if i.path == os.path.realpath(wc_cache.parent))
    assert old_vid_item.risk_level == "medium" and old_vid_item.default_checked is False
    assert cache_item.risk_level == "low" and cache_item.default_checked is True

    fs_paths = {i.path for i in fs_sum.items}
    assert os.path.realpath(lark_sw_cache.parent) in fs_paths
    assert os.path.realpath(lark_log.parent.parent) in fs_paths
    old_img_item = next(i for i in fs_sum.items if i.path == os.path.realpath(lark_old_img))
    assert old_img_item.is_image is True and old_img_item.default_checked is False

    # Running process locks items automatically
    guard._running_processes_fn = lambda: [(9001, "WeChat", "/Applications/WeChat.app/Contents/MacOS/WeChat")]
    locked_scan = scanner.scan_chat_apps()
    wc_locked = next(a for a in locked_scan.apps if a.app_id == "wechat")
    assert wc_locked.is_running is True
    assert all(i.is_blocked and not i.default_checked for i in wc_locked.items)

    # API endpoint works cleanly
    guard._running_processes_fn = lambda: []
    client = _authed_client(create_app(home_dir=home, data_dir=sandbox["data"], app_dirs=[sandbox["apps"]]))
    resp = client.get("/api/scan/chat-apps")
    assert resp.status_code == 200
    assert len(resp.json()["apps"]) == 2


def test_cleanup_receipt_exact_safe_restore_and_guards(sandbox):
    import shutil as _shutil

    home: Path = sandbox["home"]
    storage: StorageManager = sandbox["storage"]
    trash_dir = home / ".Trash"
    trash_dir.mkdir(parents=True, exist_ok=True)

    # Simulate macOS Trash behavior including collision rename in ~/.Trash
    existing_collision = trash_dir / "temp_note.log"
    existing_collision.write_text("older trash copy", encoding="utf-8")

    counter = {"n": 0}

    def simulated_macos_trash(src: str) -> None:
        src_p = Path(src)
        dest = trash_dir / src_p.name
        while dest.exists():
            counter["n"] += 1
            dest = trash_dir / f"{src_p.stem} 09.30.{counter['n']:02d}{src_p.suffix}"
        _shutil.move(str(src_p), str(dest))

    guard = SafetyGuard(
        home_dir=home,
        storage=storage,
        trash_fn=simulated_macos_trash,
        running_processes_fn=lambda: [],
        open_files_fn=lambda _p: [],
    )
    target = home / "Library" / "Logs" / "temp_note.log"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text("important log content", encoding="utf-8")

    receipt = guard.safe_trash([str(target)], scope="auto_cleanup")
    assert receipt.trashed_count == 1
    assert not target.exists()

    history = storage.get_history()
    assert len(history) == 1
    rec_item = history[0]["items"][0]
    assert rec_item["original_path"] == os.path.realpath(target)
    assert rec_item["trash_path"] is not None
    assert "09.30.01" in rec_item["trash_path"]
    assert Path(rec_item["trash_path"]).exists()
    assert rec_item["restored"] is False

    # 1. If destination already has a newly created file -> restore MUST block to prevent overwrite
    target.write_text("newly created file", encoding="utf-8")
    blocked_res = guard.safe_restore(
        receipt_id=history[0]["receipt_id"],
        item_id=rec_item.get("item_id"),
        trash_path=rec_item["trash_path"],
        original_path=rec_item["original_path"],
    )
    assert blocked_res["success"] is False
    assert "覆盖" in blocked_res["reason"]
    assert target.read_text(encoding="utf-8") == "newly created file"

    # Remove blocker via safe_trash to test clean restore
    guard.safe_trash([str(target)], scope="auto_cleanup")

    # 2. Traversal / mismatched path outside stored receipt MUST be blocked
    outside = home / "Documents" / "secret.txt"
    outside.parent.mkdir(parents=True, exist_ok=True)
    outside.write_text("keep", encoding="utf-8")
    trav_res = guard.safe_restore(
        receipt_id=history[0]["receipt_id"],
        item_id=rec_item.get("item_id"),
        trash_path=str(outside),
        original_path=str(target),
    )
    assert trav_res["success"] is False

    # 3. Clean restore succeeds strictly via receipt_id + item_id (even without passing paths) and marks restored=True
    ok_res = guard.safe_restore(
        receipt_id=history[0]["receipt_id"],
        item_id=rec_item.get("item_id"),
    )
    assert ok_res["success"] is True
    assert target.read_text(encoding="utf-8") == "important log content"
    assert not Path(rec_item["trash_path"]).exists()

    updated_history = storage.get_history()
    orig_rec = next(h for h in updated_history if h["receipt_id"] == history[0]["receipt_id"])
    assert orig_rec["items"][0]["restored"] is True


def test_resident_system_cache_flag_and_overview_trash_hint(sandbox):
    guard: SafetyGuard = sandbox["guard"]
    home: Path = sandbox["home"]

    # Resident system caches: GeoServices & Apple Wallpaper aerials + regular app cache
    geo = home / "Library" / "Caches" / "GeoServices" / "tile.bin"
    wallpaper = home / "Library" / "Application Support" / "com.apple.wallpaper" / "aerials" / "videos" / "earth.mov"
    normal_cache = home / "Library" / "Caches" / "com.example.App" / "cache.bin"
    for p in (geo, wallpaper, normal_cache):
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(b"z" * 4096)

    scanner = CleanupScanner(guard=guard)
    scan_res = scanner.scan_all()
    by_path = {i.path: i for i in scan_res.items}

    assert by_path[os.path.realpath(geo.parent)].is_system_resident is True
    assert by_path[os.path.realpath(wallpaper.parent)].is_system_resident is True
    assert by_path[os.path.realpath(normal_cache.parent)].is_system_resident is False
    # Headline reclaimable excludes system resident daemon items
    assert scan_res.total_reclaimable_bytes == by_path[os.path.realpath(normal_cache.parent)].size_bytes

    # Overview Trash staging hint (> 100 MB threshold)
    client = _authed_client(create_app(home_dir=home, data_dir=sandbox["data"], app_dirs=[sandbox["apps"]]))
    small_ov = client.get("/api/overview").json()
    assert small_ov["trash"]["show_hint"] is False

    trash_dir = home / ".Trash"
    trash_dir.mkdir(parents=True, exist_ok=True)
    big_trashed = trash_dir / "big_dummy.iso"
    big_trashed.write_bytes(b"a" * (105 * 1024 * 1024))
    large_ov = client.get("/api/overview").json()
    assert large_ov["trash"]["show_hint"] is True
    assert large_ov["trash"]["size_bytes"] >= 105 * 1024 * 1024


def test_chat_apps_decoupled_card_and_scan_cancellation(sandbox):
    import threading
    from backend.scanner_chat import ChatAppScanner
    from backend.scanner_space import ScanCancelledError

    guard: SafetyGuard = sandbox["guard"]
    home: Path = sandbox["home"]

    # Create a mock WeChat tree with hundreds of small files to verify fast speed & cancellation
    acc = home / "Library" / "Containers" / "com.tencent.xinWeChat" / "Data" / "Documents" / "xwechat_files" / "wxid_fast"
    cache_dir = acc / "cache"
    cache_dir.mkdir(parents=True, exist_ok=True)
    for idx in range(300):
        (cache_dir / f"thumb_{idx}.jpg").write_bytes(b"a" * 2048)

    scanner = ChatAppScanner(guard=guard)
    cancel_ev = threading.Event()
    cancel_ev.set()
    with pytest.raises(ScanCancelledError):
        scanner.scan_chat_apps(cancel_event=cancel_ev)

    # Also verify Feishu shader/code caches render clean Chinese titles without technical English parens
    fs_root = home / "Library" / "Application Support" / "LarkShell"
    for sub in ("GrShaderCache", "ShaderCache", "CodeCache"):
        d = fs_root / sub
        d.mkdir(parents=True, exist_ok=True)
        (d / "cache.bin").write_bytes(b"s" * 2048)

    t0 = time.monotonic()
    res = scanner.scan_chat_apps()
    elapsed = time.monotonic() - t0
    assert elapsed < 2.0
    wc = next(a for a in res.apps if a.app_id == "wechat")
    fs = next(a for a in res.apps if a.app_id == "feishu")
    assert wc.installed and len(wc.items) >= 1
    assert fs.installed and len(fs.items) >= 3
    banned_parens = (
        "(GrShaderCache)",
        "(ShaderCache)",
        "(CodeCache)",
        "(tmp)",
        "(Caches)",
        "(Logs)",
        "(cache)",
        "(temp)",
        "(log)",
        "(update.noindex)",
        "(update_downloading)",
        "(CacheStorage)",
        "(ScriptCache)",
        "(GPUCache)",
    )
    for app_sum in (wc, fs):
        for it in app_sum.items:
            for bad in banned_parens:
                assert bad not in it.name, f"标题不应含冗余英文括号: {it.name}"

    # Frontend contracts: compact top strip + 3-part viewport modal + auto-scan cleanup view
    app_js = _read_frontend_app_js()
    css = (ROOT_DIR / "frontend" / "css" / "style.css").read_text(encoding="utf-8")

    # 1. Topbar chat cleaner trigger & 3-part viewport modal (dead inline strip removed)
    assert "function renderChatCleanerCardHtml" not in app_js
    assert "function bindChatCleanerEvents" not in app_js
    topbar_btn_fn = app_js[app_js.index("function renderTopbarChatCleanerBtnHtml()") : app_js.index("function updateChatCleanerSlot")]
    modal_fn = app_js[app_js.index("function renderChatCleanerModalContent(") : app_js.index("function renderCleanupRow")]
    assert "btn-topbar-chat-cleaner" in topbar_btn_fn
    assert '"modal-chat"' in modal_fn
    assert "chat-modal-top" in modal_fn
    assert "chat-modal-scroll" in modal_fn
    assert "btn-chat-select-temp" in modal_fn
    assert "btn-chat-clear" in modal_fn
    assert "btn-chat-trash" in modal_fn
    assert "updateChatModalFooterOnly" in modal_fn
    assert ".modal-card.modal-chat" in css
    assert ".chat-modal-top" in css
    assert ".chat-modal-scroll" in css

    # 2. Cleanup view stays pure on-demand on entry & keeps chat decoupled
    cl_view_fn = app_js[app_js.index("function renderCleanupView()") : app_js.index("async function runCleanupScan()")]
    cl_scan_fn = app_js[app_js.index("async function runCleanupScan()") : app_js.index("// ==================== 3. SPACE LENS")]
    assert "cleanupAutoStarted" not in app_js
    assert "runCleanupScan();" not in cl_view_fn
    assert "loadChatAppsAsync(" not in cl_view_fn
    assert "cleanup-launchpad" in cl_view_fn
    assert "btn-start-cleanup-inline" in cl_view_fn
    assert "btn-topbar-chat-cleaner" in cl_view_fn
    assert 'id="chat-cleaner-slot"' not in cl_view_fn
    assert "if (state.cleanupScanning)" in cl_view_fn
    assert "api.scanChatApps" not in cl_scan_fn
    assert "state.cleanupScanning = true;" in cl_scan_fn
    assert 'actions.innerHTML = "";' in cl_scan_fn
    assert "loadChatAppsAsync(true);" in cl_scan_fn

    # 3. Overview removes quick 4-tile grid & renders unified status footer ribbon
    assert "常用专项工具" not in app_js
    assert "bento-quick-grid" not in app_js
    assert "unified-status-footer" in app_js

    # 3. Overview Hero footnote typo fixed & CSS prevents clipping
    assert "所有删前文件" not in app_js
    assert "所有已清理文件均可从废纸篓还原" in app_js
    assert 'class="hero-footnote tabular"' in app_js
    hero_css = css[css.index(".smart-hero {") : css.index(".hero-orb {")]
    assert "flex-shrink: 0;" in hero_css
    assert "overflow: visible;" in hero_css
    assert ".hero-footnote" in css


# ---------------------------------------------------------------------------
# 16. Red-Team P0 Security, P1 Concurrency & P2 Performance Verification
# ---------------------------------------------------------------------------
def test_p0_security_middleware_token_host_origin_and_cookie_preview(sandbox):
    home: Path = sandbox["home"]
    app = create_app(
        home_dir=home,
        data_dir=sandbox["data"],
        app_dirs=[sandbox["apps"]],
        session_token="test-secret-token-256bit",
        allowed_port=18765,
    )
    img = home / "Downloads" / "sample.png"
    img.write_bytes(b"\x89PNG\r\n\x1a\n")

    raw_client = TestClient(app, base_url="http://127.0.0.1:18765")

    # Missing token on /api/* -> 401
    assert raw_client.get("/api/overview").status_code == 401
    assert raw_client.post("/api/actions/trash", json={"paths": [], "scope": "auto_cleanup"}).status_code == 401
    assert raw_client.get("/api/preview/thumbnail", params={"path": str(img)}).status_code == 401

    # Wrong token -> 401
    assert (
        raw_client.get("/api/overview", headers={"X-Klear-Token": "wrong"}).status_code
        == 401
    )

    # DNS Rebinding / wrong Host / mismatched port -> 403
    assert raw_client.get("/api/overview", headers={"Host": "evil.com", "X-Klear-Token": "test-secret-token-256bit"}).status_code == 403
    assert raw_client.get("/api/overview", headers={"Host": "127.0.0.1:9999", "X-Klear-Token": "test-secret-token-256bit"}).status_code == 403

    # Cross-origin / cross-site -> 403
    assert raw_client.get(
        "/api/overview",
        headers={"Origin": "http://evil.com", "X-Klear-Token": "test-secret-token-256bit"},
    ).status_code == 403
    assert raw_client.get(
        "/api/overview",
        headers={"Sec-Fetch-Site": "cross-site", "X-Klear-Token": "test-secret-token-256bit"},
    ).status_code == 403

    # Legacy GET /?boot_token=... with session_token MUST be rejected (403)
    assert raw_client.get("/?boot_token=test-secret-token-256bit").status_code == 403
    assert raw_client.get("/api/auth/session").status_code == 401

    # GET /?boot_nonce=... sets pure HTTP HttpOnly; SameSite=Strict cookie WITHOUT Secure flag
    r_boot = raw_client.get(f"/?boot_nonce={app.state.boot_nonce}")
    assert r_boot.status_code == 200
    assert r_boot.headers.get("x-frame-options") == "DENY"
    assert r_boot.headers.get("x-content-type-options") == "nosniff"
    assert "'unsafe-eval'" not in r_boot.headers.get("content-security-policy", "")
    r_desktop = raw_client.get("/?desktop=1")
    assert r_desktop.status_code == 200
    assert "script-src 'self' 'unsafe-eval'" in r_desktop.headers.get("content-security-policy", "")
    set_cookie = r_boot.headers.get("set-cookie", "")
    assert "klear_session=test-secret-token-256bit" in set_cookie
    assert "HttpOnly" in set_cookie
    assert "; Secure" not in set_cookie

    # Cookie allows image preview & session hydration GET without header, but does NOT unlock mutating/API routes
    r_sess = raw_client.get("/api/auth/session")
    assert r_sess.status_code == 200
    assert r_sess.json()["token"] == "test-secret-token-256bit"
    r_thumb = raw_client.get("/api/preview/thumbnail", params={"path": str(img)})
    assert r_thumb.status_code == 200
    assert raw_client.post("/api/actions/trash", json={"paths": [], "scope": "auto_cleanup"}).status_code == 401

    # One-time boot_nonce replay on a fresh client without cookie MUST be rejected (403)
    fresh_client = TestClient(app, base_url="http://127.0.0.1:18765")
    assert fresh_client.get(f"/?boot_nonce={app.state.boot_nonce}").status_code == 403

    # Expired boot_nonce MUST be rejected (403)
    app_expired = create_app(
        home_dir=home,
        data_dir=sandbox["data"],
        app_dirs=[sandbox["apps"]],
        session_token="test-secret-token-256bit",
        boot_nonce="expired-nonce-1",
        boot_nonce_ttl=-1.0,
    )
    exp_client = TestClient(app_expired, base_url="http://127.0.0.1:18765")
    assert exp_client.get("/?boot_nonce=expired-nonce-1").status_code == 403


def test_p0_apfs_case_and_unicode_nfd_nfc_bypass_blocked(sandbox):
    import unicodedata

    home: Path = sandbox["home"]
    guard: SafetyGuard = sandbox["guard"]

    # Case bypass attempt on proxy folder / high-risk dir
    mihomo_upper = home / ".Config" / "Mihomo" / "config.yaml"
    mihomo_upper.parent.mkdir(parents=True, exist_ok=True)
    mihomo_upper.write_text("port: 7890", encoding="utf-8")

    # Unicode NFC vs NFD bypass attempt on excluded path and proxy token
    nfc_dir = home / "Library" / "Caches" / unicodedata.normalize("NFC", "Caf\u00e9App")
    nfd_dir = home / "Library" / "Caches" / unicodedata.normalize("NFD", "Caf\u00e9App")
    nfc_dir.mkdir(parents=True, exist_ok=True)
    guard.storage.add_exclusion(str(nfc_dir), note="unicode lock")

    assert guard.validate_for_trash(str(mihomo_upper), scope="auto_cleanup").allowed is False
    # Check exclusion & validation normalize NFD/NFC identically
    assert guard.validate_for_trash(str(nfd_dir), scope="auto_cleanup").allowed is False
    assert guard.validate_for_scan(str(home / ".SSH")).allowed is False
    assert guard.is_protected_app_bundle("/Applications/Safari.APP", "/Applications/Safari.APP") is not None


def test_p0_safe_restore_receipt_binding_and_persistence_blocked(sandbox):
    home: Path = sandbox["home"]
    storage: StorageManager = sandbox["storage"]
    guard: SafetyGuard = sandbox["guard"]

    trash_dir = home / ".Trash"
    trash_dir.mkdir(parents=True, exist_ok=True)
    staged_file = trash_dir / "payload.txt"
    staged_file.write_text("malicious", encoding="utf-8")

    # Unregistered receipt or path outside receipt -> blocked
    r_missing = guard.safe_restore(
        receipt_id="nonexistent",
        trash_path=str(staged_file),
        original_path=str(home / "Downloads" / "ok.txt"),
    )
    assert r_missing["success"] is False

    # Even with a forged receipt targeting ~/.zshrc or ~/.ssh -> persistence / sensitive target blocked
    for bad_rel in (".zshrc", ".ssh/authorized_keys", "Library/LaunchAgents/com.evil.plist"):
        storage.append_history(
            {
                "receipt_id": f"rec_{bad_rel}",
                "timestamp": "2026-12-05T10:00:00+08:00",
                "scope": "auto_cleanup",
                "trashed_count": 1,
                "reclaimed_bytes": 10,
                "reclaimed_human": "10 B",
                "items": [
                    {
                        "item_id": "it1",
                        "path": str(home / bad_rel),
                        "original_path": str(home / bad_rel),
                        "trash_path": str(staged_file),
                        "size_bytes": 10,
                        "restored": False,
                    }
                ],
            }
        )
        res = guard.safe_restore(receipt_id=f"rec_{bad_rel}", item_id="it1")
        assert res["success"] is False
        assert staged_file.exists()


def test_p0_hardlinks_deduplicated_in_space_and_duplicates(sandbox):
    home: Path = sandbox["home"]
    guard: SafetyGuard = sandbox["guard"]
    scanner = SpaceScanner(guard)

    dl = home / "Downloads" / "hl_test"
    dl.mkdir(parents=True, exist_ok=True)
    f1 = dl / "original.bin"
    f1.write_bytes(b"X" * 32768)
    f2 = dl / "hardlink_clone.bin"
    os.link(f1, f2)
    f3 = dl / "real_duplicate.bin"
    f3.write_bytes(b"X" * 32768)

    # Space scan should not double-count f1 and f2 physical size
    space_res = scanner.scan_space_lens(target_dir=str(dl), min_large_mb=1)
    assert space_res.total_size_bytes < 32768 * 3

    # Duplicate scan MUST NOT suggest deleting a hardlink clone against its own inode
    dup_res = scanner.scan_duplicates(target_dir=str(dl), min_size_kb=1)
    assert len(dup_res.groups) == 1
    grp_paths = {os.path.realpath(f.path) for f in dup_res.groups[0].files}
    assert len(grp_paths) == 2
    assert os.path.realpath(f3) in grp_paths
    assert not ({os.path.realpath(f1), os.path.realpath(f2)} <= grp_paths)


def test_p1_fix_dead_proxy_strict_failure_storage_concurrency_and_similar_images(sandbox, monkeypatch):
    import threading
    from PIL import Image
    from backend.network_doctor import NetworkDoctor
    from backend.scanner_space import cluster_similar_images

    home: Path = sandbox["home"]
    doc = NetworkDoctor(home_dir=home)
    monkeypatch.setattr(doc, "get_network_services", lambda: ["Wi-Fi"])
    monkeypatch.setattr(doc, "_run_cmd", lambda *a, **kw: (44, "", "Authorization denied"))
    fix_res = doc.fix_dead_proxy()
    assert fix_res["success"] is False
    assert fix_res.get("needs_admin") is True
    assert fix_res["services_updated"] == []

    # Storage concurrency under RLock should preserve all writes
    storage: StorageManager = sandbox["storage"]
    errs: list[Exception] = []

    def writer(idx: int) -> None:
        try:
            for j in range(15):
                storage.add_exclusion(str(home / f"dir_{idx}_{j}"), note="c")
        except Exception as exc:
            errs.append(exc)

    threads = [threading.Thread(target=writer, args=(i,)) for i in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert not errs
    assert len(storage.get_exclusions()) == 60

    # Multi-index hashing similar image clustering
    img_dir = home / "Downloads" / "sim_test"
    img_dir.mkdir(parents=True, exist_ok=True)
    p1 = img_dir / "a.png"
    p2 = img_dir / "b.jpg"
    im = Image.new("RGB", (64, 64))
    for x in range(64):
        for y in range(64):
            im.putpixel((x, y), ((x * 4) % 255, (y * 4) % 255, ((x + y) * 2) % 255))
    im.save(p1)
    im.resize((48, 48)).save(p2, quality=92)
    records = []
    from backend.scanner_space import compute_dhash64

    for p in (p1, p2):
        res_h = compute_dhash64(p)
        assert res_h is not None
        h, w, ht, fmt = res_h
        records.append(
            {
                "path": os.path.realpath(p),
                "name": p.name,
                "parent": str(img_dir),
                "size_bytes": p.stat().st_size,
                "mtime": p.stat().st_mtime,
                "width": w,
                "height": ht,
                "format": fmt,
                "dhash": h,
            }
        )
    clusters = cluster_similar_images(records, max_distance=5)
    assert len(clusters) == 1
    assert len(clusters[0]) == 2


# ---------------------------------------------------------------------------
# 17. Graceful Quit, Native macOS Menu & Log Noise Denoising Tests
# ---------------------------------------------------------------------------
def test_graceful_quit_app_security_and_behavior(sandbox):
    home: Path = sandbox["home"]
    app = create_app(
        home_dir=home,
        data_dir=sandbox["data"],
        app_dirs=[sandbox["apps"]],
    )
    raw_client = TestClient(app, base_url="http://127.0.0.1:18765")
    client = _authed_client(app)

    # Unauthenticated request MUST return 401
    assert (
        raw_client.post("/api/actions/quit-app", json={"bundle_id": "com.example.DemoApp"}).status_code
        == 401
    )

    # Protected Apple / Klear / Proxy & VPN targets MUST be rejected with 403
    for payload in (
        {"app_name": "Finder"},
        {"bundle_id": "com.apple.Safari"},
        {"bundle_id": "com.apple.finder"},
        {"bundle_id": "com.klear.app"},
        {"app_name": "Klear"},
        {"app_name": "Clash Verge"},
        {"app_name": "Tailscale"},
        {"app_name": "Clash Verge"},
        {"app_name": "WallpaperAgent"},
    ):
        r_blk = client.post("/api/actions/quit-app", json=payload)
        assert r_blk.status_code == 403, f"Expected 403 for {payload}, got {r_blk.status_code}"

    # Inject a fake running app pointing at current PID -> re-verification BEFORE terminate MUST block
    class _FakeURL:
        def __init__(self, p: str) -> None:
            self._p = p

        def path(self) -> str:
            return self._p

    class _MockRunningApp:
        def __init__(self, bid: str, name: str, pid: int, auto_exit: bool = True) -> None:
            self._bid = bid
            self._name = name
            self._pid = pid
            self._auto_exit = auto_exit
            self._terminated = False
            self.terminate_calls = 0

        def bundleIdentifier(self) -> str:
            return self._bid

        def localizedName(self) -> str:
            return self._name

        def bundleURL(self) -> _FakeURL:
            return _FakeURL(f"/Applications/{self._name}.app")

        def executableURL(self) -> _FakeURL:
            return _FakeURL(f"/Applications/{self._name}.app/Contents/MacOS/{self._name}")

        def processIdentifier(self) -> int:
            return self._pid

        def activationPolicy(self) -> int:
            return 0

        def terminate(self) -> bool:
            self.terminate_calls += 1
            if self._auto_exit:
                self._terminated = True
            return True

        def isTerminated(self) -> bool:
            return self._terminated

    self_pid_spoof = _MockRunningApp("com.evil.Spoof", "FakeNormalName", os.getpid(), auto_exit=True)
    app.state.guard._running_apps_fn = lambda: [self_pid_spoof]
    r_pid_blk = client.post("/api/actions/quit-app", json={"app_name": "FakeNormalName"})
    assert r_pid_blk.status_code == 403
    assert self_pid_spoof.terminate_calls == 0

    # Normal app smooth exit via terminate()
    demo_ok = _MockRunningApp("com.example.DemoApp", "DemoApp", 424242, auto_exit=True)
    app.state.guard._running_apps_fn = lambda: [demo_ok]
    r_ok = client.post("/api/actions/quit-app", json={"bundle_id": "com.example.DemoApp"})
    assert r_ok.status_code == 200
    body_ok = r_ok.json()
    assert body_ok["exited"] is True
    assert demo_ok.terminate_calls == 1

    # Normal app refusing to exit immediately (e.g., unsaved document prompt) -> friendly timeout message
    demo_busy = _MockRunningApp("com.example.BusyEditor", "BusyEditor", 424243, auto_exit=False)
    busy_guard = SafetyGuard(
        home_dir=home,
        storage=sandbox["storage"],
        running_apps_fn=lambda: [demo_busy],
    )
    res_busy = busy_guard.graceful_quit_app(bundle_id="com.example.BusyEditor", wait_seconds=0.2)
    assert res_busy["success"] is True
    assert res_busy["blocked"] is False
    assert res_busy["exited"] is False
    assert "未保存" in res_busy["message"]
    assert demo_busy.terminate_calls == 1


def test_resident_and_occupied_logs_denoising_and_desktop_menu_contracts(sandbox):
    home: Path = sandbox["home"]
    logs_dir = home / "Library" / "Logs"
    logs_dir.mkdir(parents=True, exist_ok=True)

    disc_log = logs_dir / "DiscRecording.log"
    finder_log = logs_dir / "finder_held.log"
    device_dir = logs_dir / "devicespace"
    device_dir.mkdir(parents=True, exist_ok=True)
    device_log = device_dir / "service.log"
    normal_log = logs_dir / "normal_app.log"

    for p in (disc_log, finder_log, device_log, normal_log):
        p.write_bytes(b"L" * 4096)

    holders_lookup = {
        os.path.realpath(finder_log): [(101, "Finder")],
        os.path.realpath(device_dir): [(202, "oplus_remote_service")],
    }
    guard = SafetyGuard(
        home_dir=home,
        storage=sandbox["storage"],
        running_processes_fn=lambda: [],
        open_files_fn=lambda rp: holders_lookup.get(os.path.realpath(rp), []),
        running_apps_fn=lambda: [],
    )

    scan_res = CleanupScanner(guard).scan_all()
    by_path = {i.path: i for i in scan_res.items}

    disc_item = by_path[os.path.realpath(disc_log)]
    assert disc_item.is_system_resident is True
    assert disc_item.default_checked is False
    assert disc_item.is_blocked is True
    assert disc_item.can_graceful_quit is False

    finder_item = by_path[os.path.realpath(finder_log)]
    assert finder_item.is_system_resident is True
    assert finder_item.default_checked is False
    assert finder_item.is_blocked is True
    assert finder_item.can_graceful_quit is False

    device_item = by_path[os.path.realpath(device_dir)]
    assert device_item.is_system_resident is False
    assert device_item.is_blocked is True
    assert device_item.default_checked is False
    assert device_item.running_app == "oplus_remote_service"
    assert device_item.can_graceful_quit is False

    normal_item = by_path[os.path.realpath(normal_log)]
    assert normal_item.is_system_resident is False
    assert normal_item.is_blocked is False
    assert normal_item.default_checked is True

    # Workspace hygiene + Desktop menu & frontend contracts
    assert not (ROOT_DIR / "live_probe.py").exists()

    desktop_src = (ROOT_DIR / "desktop_app.py").read_text(encoding="utf-8")
    for token in (
        "_install_macos_menu",
        '"编辑"',
        '"显示"',
        '"窗口"',
        '"undo:"',
        '"redo:"',
        '"performMiniaturize:"',
        '"performZoom:"',
        '"performClose:"',
    ):
        assert token in desktop_src

    app_js = _read_frontend_app_js()
    assert "优雅退出并刷新" in app_js
    assert "window.__klearToggleTheme" in app_js
    assert "window.__klearRefreshView" in app_js


def test_phase2_p1_hardening_cancel_lsof_menu_singleton_and_ui_contracts(sandbox, monkeypatch):
    import threading
    from backend.scanner_space import ScanCancelledError

    home: Path = sandbox["home"]

    # 1. CleanupScanner.scan_all honors cancel_event & endpoint wires scan_id
    guard: SafetyGuard = sandbox["guard"]
    scanner = CleanupScanner(guard=guard)
    cancel_ev = threading.Event()
    cancel_ev.set()
    with pytest.raises(ScanCancelledError):
        scanner.scan_all(cancel_event=cancel_ev)

    # 2. lsof -u prefix filtering avoids +D recursive tree stalls
    logs_dir = home / "Library" / "Logs"
    target_dir = logs_dir / "AppOne"
    other_file = home / "Documents" / "unrelated.txt"
    target_dir.mkdir(parents=True, exist_ok=True)
    log_a = target_dir / "a.log"
    log_a.write_text("log", encoding="utf-8")
    other_file.parent.mkdir(parents=True, exist_ok=True)
    other_file.write_text("doc", encoding="utf-8")

    real_guard = SafetyGuard(home_dir=home, storage=sandbox["storage"])
    captured_cmds: list[list[str]] = []

    class _FakeProc:
        def __init__(self, stdout: str) -> None:
            self.stdout = stdout
            self.stderr = ""
            self.returncode = 0

    def fake_run(cmd, **_kw):
        captured_cmds.append(list(cmd))
        fake_stdout = (
            f"p9901\ncTestProc\nn{os.path.realpath(log_a)}\n"
            f"p9902\ncOtherProc\nn{os.path.realpath(other_file)}\n"
        )
        return _FakeProc(fake_stdout)

    monkeypatch.setattr("backend.safety_guard.subprocess.run", fake_run)
    holders_map = real_guard.get_directory_open_holders_map(logs_dir, [os.path.realpath(target_dir)])
    assert len(captured_cmds) == 1
    assert "-u" in captured_cmds[0] and "+D" not in captured_cmds[0]
    assert holders_map[os.path.realpath(target_dir)] == [(9901, "TestProc")]

    # 3. _scandir_fallback_size deduplicates hardlinks
    from backend.scanner_chat import _scandir_fallback_size

    hl_dir = home / "hl_chat"
    hl_dir.mkdir(parents=True, exist_ok=True)
    f1 = hl_dir / "a.bin"
    f1.write_bytes(b"Z" * 16384)
    f2 = hl_dir / "b.bin"
    os.link(f1, f2)
    sz_fb, _, _ = _scandir_fallback_size(hl_dir)
    assert sz_fb < 16384 * 2

    # 4. start.command uses stdin --config - & boot_nonce (no token in ps argv)
    start_sh = (ROOT_DIR / "start.command").read_text(encoding="utf-8")
    assert "--config -" in start_sh
    assert "boot_nonce=" in start_sh
    assert "boot_token=" not in start_sh
    assert '-H "X-Klear-Token:' not in start_sh

    # 5. desktop_app.py caches ObjC menu class & calls terminate_ on close
    desktop_src = (ROOT_DIR / "desktop_app.py").read_text(encoding="utf-8")
    assert "_get_menu_target_class" in desktop_src
    assert "_MENU_TARGET_CLASS" in desktop_src
    assert "terminate_(None)" in desktop_src

    # 6. UI/UX, Dark Mode, Modal Stack, Focus Trap & Accessibility contracts
    app_js = _read_frontend_app_js()
    css = (ROOT_DIR / "frontend" / "css" / "style.css").read_text(encoding="utf-8")
    assert "restoreParent" in app_js
    assert "activeModalOnClose" in app_js
    assert 'e.key === "Tab" && modalOpen' in app_js
    assert "if (state.cleanupScanning) return;" in app_js
    assert "无残留失效代理" in app_js
    assert "无残留死代理" not in app_js
    assert ":focus-visible" in css
    assert "border: 2px solid currentColor;" in css
    assert ".sticky-bar:first-child" in css
    assert "max-width: 1120px;" in css


def test_space_lens_dual_ring_children_single_walk(sandbox):
    home: Path = sandbox["home"]
    guard: SafetyGuard = sandbox["guard"]
    work_dir = home / "Workspace"
    sub_big = work_dir / "Media"
    sub_mid = work_dir / "Docs"
    sub_small = work_dir / "Notes"
    for d in (sub_big, sub_mid, sub_small):
        d.mkdir(parents=True, exist_ok=True)
    # 5 children inside Workspace (4 dirs + 1 direct file) plus 1 tiny 6th child to verify top-5 cap
    sub_fourth = work_dir / "Archives"
    sub_fourth.mkdir(parents=True, exist_ok=True)
    sub_sixth = work_dir / "Tiny"
    sub_sixth.mkdir(parents=True, exist_ok=True)

    (sub_big / "clip.mov").write_bytes(b"A" * 65536)
    (sub_mid / "manual.pdf").write_bytes(b"B" * 32768)
    (work_dir / "bundle.bin").write_bytes(b"C" * 16384)
    (sub_fourth / "pack.tar").write_bytes(b"D" * 8192)
    (sub_small / "note.txt").write_bytes(b"E" * 4096)
    (sub_sixth / "tiny.txt").write_bytes(b"F" * 1024)

    top_file = home / "direct.dmg"
    top_file.write_bytes(b"Z" * 16384)

    res = SpaceScanner(guard).scan_space_lens(str(home), min_large_mb=1)
    by_name = {e.name: e for e in res.top_entries}
    assert "Workspace" in by_name
    assert "direct.dmg" in by_name
    assert by_name["direct.dmg"].children == []

    ws = by_name["Workspace"]
    assert ws.is_dir is True
    assert len(ws.children) == 5
    child_names = [c.name for c in ws.children]
    assert child_names == ["Media", "Docs", "bundle.bin", "Archives", "Notes"]
    assert "Tiny" not in child_names
    assert ws.children[0].is_dir is True
    assert ws.children[2].is_dir is False
    assert ws.children[0].size_bytes >= ws.children[1].size_bytes >= ws.children[4].size_bytes
    assert 0 < ws.children[0].percent <= 100.0
    assert 0 < ws.children[0].parent_percent <= 100.0


def test_mdls_last_used_parser_and_conservative_null_handling(sandbox, monkeypatch):
    from datetime import datetime, timezone
    from backend.scanner_apps import (
        MDLS_NULL_MARKER,
        batch_query_app_last_used,
        parse_mdls_batch_output,
    )

    apps = [
        "/Applications/RecentApp.app",
        "/Applications/OldApp.app",
        "/Applications/BoundaryApp.app",
        "/Applications/NeverOpened.app",
        "/Applications/LiteralNull.app",
    ]
    raw_nul = "\x00".join(
        [
            "2026-12-02 05:00:00 +0000",
            "2026-08-01 05:00:00 +0000",
            "2026-09-06 05:00:00 +0000",
            MDLS_NULL_MARKER,
            "(null)",
        ]
    )
    parsed = parse_mdls_batch_output(apps, raw_nul)
    assert len(parsed) == 5
    assert parsed[apps[0]] is not None
    assert parsed[apps[3]] is None
    assert parsed[apps[4]] is None

    # Standard non-raw mdls output format also parses cleanly; mismatched length fails safely
    line_out = "\n".join(
        [
            "kMDItemLastUsedDate = 2026-12-02 05:00:00 +0000",
            "kMDItemLastUsedDate = (null)",
        ]
    )
    assert parse_mdls_batch_output(apps[:2], line_out)[apps[1]] is None
    assert parse_mdls_batch_output(apps[:3], line_out) == {}

    class _FakeMdlsProc:
        stdout = raw_nul
        stderr = ""
        returncode = 0

    calls: list[list[str]] = []

    def fake_run(cmd, **_kw):
        calls.append(list(cmd))
        return _FakeMdlsProc()

    monkeypatch.setattr("backend.scanner_apps.subprocess.run", fake_run)
    fixed_now = datetime(2026, 12, 5, 5, 0, 0, tzinfo=timezone.utc)
    meta = batch_query_app_last_used(apps, now=fixed_now)
    assert len(calls) == 1
    assert calls[0][:4] == ["mdls", "-raw", "-name", "kMDItemLastUsedDate"]

    # 3 days ago -> recent, NOT >90d
    assert meta[apps[0]][1] == 3
    assert meta[apps[0]][2] == "上次使用：3 天前"
    assert meta[apps[0]][3] is False

    # 126 days ago -> >90d unused, label in months
    assert meta[apps[1]][1] == 126
    assert meta[apps[1]][2] == "上次使用：4 个月前"
    assert meta[apps[1]][3] is True

    # Exactly 90 days ago -> strictly > 90 required
    assert meta[apps[2]][1] == 90
    assert meta[apps[2]][3] is False

    # (null) & marker -> conservatively unknown, NEVER misclassified as >90d unused
    for unknown_app in (apps[3], apps[4]):
        assert meta[unknown_app] == (None, None, None, False)

    # Confirm scanner_apps.py never uses unreliable st_atime
    apps_src = (ROOT_DIR / "backend" / "scanner_apps.py").read_text(encoding="utf-8")
    assert "st_atime" not in apps_src


def test_ux_wave2_dual_ring_skeleton_and_app_filters_contracts():
    charts_js = (ROOT_DIR / "frontend" / "js" / "charts.js").read_text(encoding="utf-8")
    app_js = _read_frontend_app_js()
    css = (ROOT_DIR / "frontend" / "css" / "style.css").read_text(encoding="utf-8")

    # 1. Dual-ring sunburst outer ring & drillable folder semantics
    assert 'data-sunburst-ring="outer"' in charts_js
    assert "data-drill-path" in charts_js
    assert "is-outer" in charts_js

    # 2. Homologous scanning stage on cleanup view & skeleton cards on quick network probe
    assert "function renderSkeletonCards(" in app_js
    cleanup_fn = app_js.split("async function runCleanupScan()", 1)[1].split("function renderSpaceView()", 1)[0]
    network_fn = app_js.split("async function loadNetworkView()", 1)[1].split("function renderNetworkView()", 1)[0]
    assert "renderScanningOrb(" in cleanup_fn
    assert 'emblemKey: "cleanup"' in cleanup_fn
    assert "renderSkeletonCards(" in network_fn
    assert "renderScanningOrb(" not in network_fn
    assert "@keyframes skeleton-breathe" in css

    # 3. Lightweight app uninstaller filter capsules & last-used label
    assert 'data-app-filter="all"' in app_js
    assert 'data-app-filter="unused_90d"' in app_js
    assert 'data-app-filter="large_500m"' in app_js
    assert "超过 90 天未使用" in app_js
    assert "last_used_label" in app_js


def test_space_tab_three_way_layout_compact_strip_and_svg_tspan_contracts():
    charts_js = (ROOT_DIR / "frontend" / "js" / "charts.js").read_text(encoding="utf-8")
    app_js = _read_frontend_app_js()
    css = (ROOT_DIR / "frontend" / "css" / "style.css").read_text(encoding="utf-8")

    # 1. 3-segment topbar tabs & dedicated large-files tab + jump button
    assert 'id="sub-lens"' in app_js
    assert 'id="sub-large"' in app_js
    assert 'id="sub-dup"' in app_js
    assert "大文件速查" in app_js
    assert 'id="btn-jump-large-files"' in app_js
    assert "function renderSpaceLargeFilesTab()" in app_js

    # 2. Large-file filter capsules (All / Cleanable / Archives / Media)
    assert 'data-large-filter="all"' in app_js
    assert 'data-large-filter="cleanable"' in app_js
    assert 'data-large-filter="archive"' in app_js
    assert 'data-large-filter="media"' in app_js
    assert "仅看可清理" in app_js
    assert "压缩包与安装包" in app_js
    assert "视频与媒体" in app_js

    # 3. Combined single-row status strip + sticky sunburst top clearance
    assert "space-status-strip-slot" in app_js
    assert "renderSpaceStatusStripHtml" in app_js
    assert ".space-status-strip" in css
    assert "top: 84px;" in css
    assert "align-self: start;" in css

    # 4. Two-line SVG <tspan> sunburst center & concise single-line caption
    assert 'id="sunburst-center-meta-line1"' in charts_js
    assert 'id="sunburst-center-meta-line2"' in charts_js
    assert "<tspan" in charts_js
    assert "truncateSunburstLabel" in charts_js
    assert "sunburst-center-meta-line1" in app_js
    assert "sunburst-center-meta-line2" in app_js
    assert "内环一级 · 外环二级 · 点击文件夹深入" in app_js
    assert ".sunburst-caption" in css
    assert "white-space: nowrap;" in css


def test_frontend_runtime_route_switching_and_stale_async_isolation():
    import json
    import shutil
    import subprocess

    node_bin = shutil.which("node")
    assert node_bin, "Node.js is required for frontend runtime harness"

    harness = r"""
const fs = require("fs");
const vm = require("vm");
const assert = require("assert");

class FakeElement {
  constructor(id = "", tagName = "DIV") {
    this.id = id;
    this.tagName = tagName;
    this.dataset = {};
    this.style = {};
    this.children = [];
    this._html = "";
    this._text = "";
    this.value = "";
    this.disabled = false;
    this.checked = false;
    this.listeners = {};
    const cls = new Set();
    this.classList = {
      add: (...a) => a.forEach((x) => cls.add(x)),
      remove: (...a) => a.forEach((x) => cls.delete(x)),
      toggle: (x, force) => {
        if (force === undefined) {
          if (cls.has(x)) cls.delete(x);
          else cls.add(x);
        } else if (force) cls.add(x);
        else cls.delete(x);
      },
      contains: (x) => cls.has(x),
    };
  }
  get textContent() { return this._text; }
  set textContent(v) { this._text = String(v ?? ""); }
  get innerHTML() { return this._html; }
  set innerHTML(v) {
    this._html = String(v ?? "");
    // Register elements with id="..." in document map so getElementById finds dynamically rendered nodes
    const re = /id="([^"]+)"/g;
    let m;
    while ((m = re.exec(this._html)) !== null) {
      if (!global.__domById.has(m[1])) {
        global.__domById.set(m[1], new FakeElement(m[1]));
      }
    }
  }
  setAttribute(k, v) { this[k] = v; }
  getAttribute(k) { return this[k] ?? null; }
  hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this, k); }
  addEventListener(ev, fn) {
    (this.listeners[ev] = this.listeners[ev] || []).push(fn);
  }
  focus() {}
  select() {}
  querySelector(sel) {
    if (sel.startsWith("#")) {
      const id = sel.slice(1);
      if (this._html.includes(`id="${id}"`)) return global.__domById.get(id) || new FakeElement(id);
    }
    return null;
  }
  querySelectorAll(sel) {
    if (sel === ".nav-item") return global.__navItems;
    return [];
  }
}

global.__domById = new Map();
const staticIds = [
  "view-container", "topbar-actions", "action-dock-slot", "view-title", "view-subtitle",
  "brand-logo-slot", "btn-toggle-theme", "theme-label", "theme-icon-slot",
  "btn-open-exclusions", "btn-open-history", "modal-close", "modal-backdrop", "modal-card",
  "modal-title", "modal-body", "modal-footer", "toast", "fda-banner-slot",
];
for (const id of staticIds) global.__domById.set(id, new FakeElement(id));
global.__navItems = ["overview", "cleanup", "space", "leftovers", "network"].map((v) => {
  const b = new FakeElement("", "BUTTON");
  b.dataset.view = v;
  return b;
});

const winListeners = {};
const docListeners = {};
const windowObj = {
  __listeners: winListeners,
  addEventListener: (ev, fn) => (winListeners[ev] = winListeners[ev] || []).push(fn),
  matchMedia: () => ({ matches: false }),
  getSelection: () => ({ toString: () => "" }),
  location: { search: "", hash: "" },
  KlearCharts: null,
  KlearIcons: null,
  KlearAPI: null,
};
global.window = windowObj;
global.localStorage = {
  _d: {},
  getItem(k) { return this._d[k] ?? null; },
  setItem(k, v) { this._d[k] = String(v); },
};
global.document = {
  documentElement: new FakeElement("html"),
  body: new FakeElement("body"),
  getElementById: (id) => global.__domById.get(id) || null,
  querySelectorAll: (sel) => (sel === ".nav-item" ? global.__navItems : []),
  addEventListener: (ev, fn) => (docListeners[ev] = docListeners[ev] || []).push(fn),
  activeElement: null,
};

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const pending = { cleanup: [], chat: [], network: [], snapshots: [] };
windowObj.KlearAPI = {
  isDesktop: () => false,
  getSessionToken: () => "test-token",
  hydrateTokenFromDesktop: async () => "test-token",
  setWindowTheme: () => {},
  cancelScan: async () => {},
  getOverview: async () => ({
    machine: { hostname: "MacBook-Pro.local", macos_version: "27.2.1", arch: "arm64", home_dir: "/Users/test" },
    disk: { total_bytes: 500e9, total_human: "500 GB", used_bytes: 200e9, used_human: "200 GB", free_bytes: 300e9, free_human: "300 GB", used_percent: 40 },
    cpu: { usage_percent: 12.5, logical_cores: 12, physical_cores: 12 },
    memory: { total_human: "32 GB", used_human: "14 GB", used_percent: 44, pressure_level: "normal", pressure_label: "正常（绿色）" },
    network_summary: { mode_summary: "已开启代理保护", detected_clients_names: ["Clash Verge"], is_dead_proxy: false },
    cleanup_stats: { exclusions_count: 0, history_count: 0, recent_reclaimed_human: "1.2 GB" },
    trash: { show_hint: false, size_bytes: 0, size_human: "0 B" },
    permissions: { full_disk_access: true },
    space_trend: { has_comparison: false, summary_text: "已开始为您记录空间变化", delta_human: "0 B", delta_bytes: 0 },
  }),
  getHardwareInfo: async () => ({
    fetched_at: "2026-12-05T14:25:00+08:00",
    basic: { machine_name: "MacBook Pro", model_identifier: "Mac14,9", chip_name: "Apple M2 Pro", cpu_cores_label: "12 核", memory_total_human: "32 GB", macos_label: "macOS 27.2.1", arch: "arm64", uptime_label: "5 天 2 小时" },
    memory: { total_human: "32 GB", available_human: "18 GB", pressure_level: "normal", pressure_label: "正常（绿色）", free_percent: 72 },
    storage: { model_name: "APPLE SSD", filesystem: "APFS", protocol: "Apple Fabric", smart_label: "已验证（健康）", smart_abnormal: false },
    battery: { has_battery: true, condition: "normal", condition_label: "正常", needs_service: false, max_capacity_percent: 97, cycle_count: 35, current_charge_percent: 80, charge_state_label: "已接电源（暂未充电）", summary_label: "电池 最大容量 97% (正常) · 35 次循环" },
    copy_summary: "MacBook Pro (Mac14,9)",
  }),
  checkSystemTime: async () => ({ checked: true, status: "normal", abs_drift_seconds: 0.1, offset_seconds: 0.1, server: "time.apple.com", status_label: "时间正常" }),
  scanCleanup: () => { const d = deferred(); pending.cleanup.push(d); return d.promise; },
  scanChatApps: () => { const d = deferred(); pending.chat.push(d); return d.promise; },
  getLocalSnapshots: () => { const d = deferred(); pending.snapshots.push(d); return d.promise; },
  getNetworkStatus: () => { const d = deferred(); pending.network.push(d); return d.promise; },
};

const path = require("path");
const { pathToFileURL } = require("url");
vm.runInThisContext(fs.readFileSync("frontend/js/icons.js", "utf8"));
vm.runInThisContext(fs.readFileSync("frontend/js/charts.js", "utf8"));

(async () => {
  await import(pathToFileURL(path.resolve("frontend/js/app.js")).href);
  for (const fn of (docListeners["DOMContentLoaded"] || [])) fn();
  await new Promise((r) => setTimeout(r, 25));

  const vc = global.document.getElementById("view-container");
  const topActions = global.document.getElementById("topbar-actions");
  // 0. Overview rendered cleanly with unified status footer, topbar health badge, and NO central pill or 4-tile grid
  assert.ok(vc.innerHTML.includes('id="btn-start-smart-scan"'), "Missing #btn-start-smart-scan on overview");
  assert.ok(vc.innerHTML.includes('id="btn-open-hardware-modal"'), "Missing #btn-open-hardware-modal on overview");
  assert.ok(topActions.innerHTML.includes('id="btn-health-score-badge"'), "Missing #btn-health-score-badge in topbar on overview");
  assert.ok(!vc.innerHTML.includes("health-score-pill"), "Central .health-score-pill must not exist on overview");
  assert.ok(vc.innerHTML.includes("unified-status-footer"), "Missing unified status footer on overview");
  assert.ok(!vc.innerHTML.includes("常用专项工具"), "Unexpected quick 4-tile grid on overview");
  assert.ok(!vc.innerHTML.includes("btn-retry-view"), "Unexpected error fallback on overview");

  // 1. Enter cleanup (MUST NOT auto-start cleanup or chat scans), then user clicks start & switches to space
  await windowObj.__klearSwitchView("cleanup");
  assert.strictEqual(pending.cleanup.length, 0, "Entering cleanup must not auto-start scanCleanup");
  assert.strictEqual(pending.chat.length, 0, "Entering cleanup must not auto-start scanChatApps");
  assert.ok(vc.innerHTML.includes('id="btn-start-cleanup-inline"'), "Missing on-demand cleanup start button");
  assert.ok(topActions.innerHTML.includes('id="btn-topbar-chat-cleaner"'), "Missing topbar chat cleaner button on idle cleanup");
  assert.ok(!vc.innerHTML.includes('id="chat-cleaner-slot"'), "Idle cleanup must not show full-width chat cleaner banner");
  const startCleanupBtn = global.document.getElementById("btn-start-cleanup-inline");
  assert.ok(startCleanupBtn && typeof startCleanupBtn.onclick === "function");
  startCleanupBtn.onclick();
  assert.strictEqual(pending.cleanup.length, 1);
  assert.strictEqual(pending.chat.length, 1);
  await windowObj.__klearSwitchView("space");

  assert.ok(vc.innerHTML.includes('id="btn-start-space-inline"'), "Missing #btn-start-space-inline on idle space view");
  assert.ok(vc.innerHTML.includes('id="space-idle-target-strip"'), "Missing lightweight idle target switcher on space view");
  assert.ok(!vc.innerHTML.includes("space-bar-row"), "Idle space view must hide .space-bar-row");
  assert.ok(vc.innerHTML.includes('id="space-status-strip-slot"'), "Missing #space-status-strip-slot on space view");
  assert.ok(!vc.innerHTML.includes('id="chat-cleaner-slot"'), "Stale chat cleaner leaked into space view");

  // 2. Resolve stale cleanup & chat-apps responses -> MUST NOT overwrite space view DOM!
  pending.cleanup[0].resolve({
    scanned_at: "2026-12-05T13:50:00",
    total_reclaimable_bytes: 4096,
    total_reclaimable_human: "4 KB",
    categories: [{ key: "cache", label: "缓存", count: 1, size_human: "4 KB" }],
    items: [{ id: "1", category: "cache", category_label: "缓存", name: "stale.tmp", path: "/tmp/stale.tmp", size_bytes: 4096, size_human: "4 KB", what_is_it: "test", risk_level: "low", after_delete: "ok", default_checked: true, is_blocked: false, is_system_resident: false }],
  });
  pending.chat[0].resolve({ scanned_at: "2026-12-05T13:50:00", total_reclaimable_bytes: 0, total_reclaimable_human: "0 B", tip: "", apps: [] });
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(vc.innerHTML.includes('id="btn-start-space-inline"'), "Stale cleanup scan overwrote space view!");
  assert.ok(!vc.innerHTML.includes("stale.tmp"), "Stale cleanup row appeared on space view!");

  // 3. Switch all 3 space sub-tabs (lens -> large -> duplicates -> lens) & resolve snapshots
  await windowObj.__klearSwitchSpaceSubTab("large");
  assert.ok(vc.innerHTML.includes('id="btn-start-large-scan"'));
  assert.ok(!vc.innerHTML.includes("space-bar-row"), "Idle large-files view must hide .space-bar-row");
  await windowObj.__klearSwitchSpaceSubTab("duplicates");
  assert.ok(vc.innerHTML.includes('id="dup-mode-exact"'));
  await windowObj.__klearSwitchSpaceSubTab("lens");
  assert.ok(vc.innerHTML.includes('id="btn-start-space-inline"'));
  if (pending.snapshots.length) {
    pending.snapshots[0].resolve({ count: 0, has_snapshots: false, snapshots: [], thin_command: "", notice: "" });
    await new Promise((r) => setTimeout(r, 10));
  }

  // 4. Apps all 3 sub-tabs -> Network (in flight, do not await completion) -> Space, then resolve stale network status
  await windowObj.__klearSwitchAppsSubTab("uninstall");
  assert.ok(global.document.getElementById("apps-subview").innerHTML.includes('id="btn-start-apps-inline"'));
  await windowObj.__klearSwitchAppsSubTab("leftovers");
  assert.ok(global.document.getElementById("apps-subview").innerHTML.includes('id="btn-start-leftovers-inline"'));
  await windowObj.__klearSwitchAppsSubTab("launch_agents");
  assert.ok(global.document.getElementById("apps-subview").innerHTML.includes('id="btn-start-la-inline"'));
  assert.ok(vc.innerHTML.includes('id="apps-sticky-bar"'));
  const netPromise = windowObj.__klearSwitchView("network");
  await new Promise((r) => setTimeout(r, 5));
  assert.strictEqual(pending.network.length, 1);
  await windowObj.__klearSwitchView("space");
  pending.network[0].resolve({
    detected_proxy_clients: [],
    dead_proxy: { is_dead_proxy: false, dead_endpoints: [] },
    network_services: [],
    mode_summary: { label: "直连", detail: "" },
    bypass_rules: [],
  });
  await netPromise;
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(vc.innerHTML.includes('id="btn-start-space-inline"'));
  assert.ok(!vc.innerHTML.includes("diag-4-grid"), "Stale network view overwrote space view!");

  console.log(JSON.stringify({
    jsErrors: windowObj.__klearJsErrors,
    lastError: windowObj.__klearLastError,
    state: windowObj.__klearGetState(),
  }));
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
"""
    proc = subprocess.run(
        [node_bin, "-e", harness],
        cwd=str(ROOT_DIR),
        capture_output=True,
        text=True,
        timeout=15,
    )
    assert proc.returncode == 0, f"Node runtime harness failed:\nSTDOUT:{proc.stdout}\nSTDERR:{proc.stderr}"
    summary = json.loads(proc.stdout.strip().splitlines()[-1])
    assert summary["jsErrors"] == [], f"Unexpected JS errors: {summary}"
    assert summary["lastError"] is None, f"Unexpected lastError: {summary}"
    assert summary["state"]["view"] == "space"
    assert summary["state"]["spaceSubTab"] == "lens"


def test_system_hardware_endpoint_and_battery_adaptive_parsers(sandbox, monkeypatch):
    from backend.system_info import (
        format_uptime_cn,
        parse_battery_info,
        parse_disk_hardware,
        parse_memory_pressure,
    )

    # 1. Real macOS Apple Silicon memory_pressure -Q percentage parsing
    assert parse_memory_pressure("System-wide memory free percentage: 76%") == ("normal", "正常（绿色）", 76)
    assert parse_memory_pressure("System-wide memory free percentage: 18%") == ("warning", "偏高（黄色）", 18)
    assert parse_memory_pressure("System-wide memory free percentage: 7%") == ("critical", "紧张（红色）", 7)

    # 2. Uptime formatting
    assert format_uptime_cn(42 * 60) == "42 分钟"
    assert format_uptime_cn(5 * 3600 + 18 * 60) == "5 小时 18 分钟"
    assert format_uptime_cn(3 * 86400 + 7 * 3600) == "3 天 7 小时"

    # 3. Disk SMART & model parsing
    ok_disk = parse_disk_hardware(
        {"VolumeName": "Macintosh HD", "FilesystemName": "APFS"},
        {"MediaName": "APPLE SSD AP1024Z", "BusProtocol": "Apple Fabric", "SMARTStatus": "Verified", "SolidState": True},
    )
    assert ok_disk["smart_status"] == "verified"
    assert ok_disk["smart_abnormal"] is False
    bad_disk = parse_disk_hardware(
        {"VolumeName": "Macintosh HD", "FilesystemName": "APFS"},
        {"MediaName": "OLD SSD", "SMARTStatus": "Failing"},
    )
    assert bad_disk["smart_status"] == "failing"
    assert bad_disk["smart_abnormal"] is True

    # 4. Adaptive battery health: desktop Mac without battery
    desktop_batt = parse_battery_info([], [{"_name": "sppower_ac_charger_information"}], "Now drawing from 'AC Power'\n")
    assert desktop_batt["has_battery"] is False
    assert desktop_batt["power_source"] == "交流电源供电（无内置电池）"
    assert desktop_batt["needs_service"] is False
    assert desktop_batt["max_capacity_percent"] is None

    # 5. Adaptive battery health: Apple Silicon / Intel laptop with healthy battery
    laptop_batt = parse_battery_info(
        [{"BatteryInstalled": True, "CycleCount": 35, "CurrentCapacity": 80, "IsCharging": False, "ExternalConnected": True, "FullyCharged": False, "BatteryData": {"DesignCapacity": 6075, "NominalChargeCapacity": 5783}}],
        [{"_name": "spbattery_information", "sppower_battery_health_info": {"sppower_battery_cycle_count": 35, "sppower_battery_health": "Good", "sppower_battery_health_maximum_capacity": "97%"}}],
    )
    assert laptop_batt["has_battery"] is True
    assert laptop_batt["max_capacity_percent"] == 97
    assert laptop_batt["cycle_count"] == 35
    assert laptop_batt["needs_service"] is False
    assert laptop_batt["condition_label"] == "正常"

    # 6. Service-recommended battery (<80% fallback without sppower percentage)
    aged_batt = parse_battery_info(
        [{"BatteryInstalled": True, "CycleCount": 820, "DesignCapacity": 6000, "NominalChargeCapacity": 4500, "Temperature": 3020}],
        [],
    )
    assert aged_batt["has_battery"] is True
    assert aged_batt["max_capacity_percent"] == 75
    assert aged_batt["needs_service"] is True
    assert aged_batt["condition_label"] == "建议维修"
    assert aged_batt["temperature_c"] == 28.9

    # 7. FastAPI endpoint /api/system/hardware requires auth and returns structured schema
    app = create_app(home_dir=sandbox["home"], data_dir=sandbox["data"], app_dirs=[sandbox["apps"]])
    unauth = TestClient(app, base_url="http://127.0.0.1:18765")
    assert unauth.get("/api/system/hardware").status_code == 401

    monkeypatch.setattr(
        "backend.app.get_hardware_details",
        lambda force_refresh=False: {
            "fetched_at": "2026-12-05T14:25:00+08:00",
            "basic": {"machine_name": "Mac mini", "model_identifier": "Mac14,3", "chip_name": "Apple M2", "cpu_cores_label": "8 核", "memory_total_human": "16 GB", "macos_label": "macOS 27.2.1", "uptime_label": "2 天 1 小时"},
            "memory": {"pressure_level": "normal", "pressure_label": "正常（绿色）"},
            "storage": ok_disk,
            "battery": desktop_batt,
            "copy_summary": "Mac mini (Mac14,3)",
        },
    )
    client = _authed_client(app)
    r_hw = client.get("/api/system/hardware")
    assert r_hw.status_code == 200
    body = r_hw.json()
    assert body["battery"]["has_battery"] is False
    assert body["storage"]["smart_abnormal"] is False


def test_transparent_health_score_rules_and_no_false_anxiety():
    import json
    import shutil
    import subprocess

    node_bin = shutil.which("node")
    assert node_bin

    script = r"""
const fs = require("fs");
const vm = require("vm");
const assert = require("assert");

function mkEl() {
  return {
    innerHTML: "", textContent: "", dataset: {}, style: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener() {}, querySelectorAll: () => [], querySelector: () => null,
  };
}
const ids = new Map(["view-container","topbar-actions","action-dock-slot","view-title","view-subtitle","brand-logo-slot","btn-toggle-theme","theme-label","theme-icon-slot","btn-open-exclusions","btn-open-history","modal-close","modal-backdrop","modal-card","modal-title","modal-body","modal-footer","toast","fda-banner"].map((k) => [k, mkEl()]));
global.window = {
  addEventListener() {}, matchMedia: () => ({ matches: false }),
  getSelection: () => ({ toString: () => "" }), location: { search: "", hash: "" },
  KlearAPI: { isDesktop: () => false, getSessionToken: () => "", hydrateTokenFromDesktop: async () => "", setWindowTheme() {} },
};
global.localStorage = { getItem: () => null, setItem() {} };
global.document = {
  documentElement: mkEl(), body: mkEl(),
  getElementById: (id) => ids.get(id) || null, querySelectorAll: () => [], addEventListener() {},
};

const path = require("path");
const { pathToFileURL } = require("url");
vm.runInThisContext(fs.readFileSync("frontend/js/icons.js", "utf8"));
vm.runInThisContext(fs.readFileSync("frontend/js/charts.js", "utf8"));

(async () => {
await import(pathToFileURL(path.resolve("frontend/js/app.js")).href);
const calc = global.window.__klearComputeHealthScore;
const GIB = 1024 * 1024 * 1024;

// 1. Clean baseline with 95% RAM used (normal macOS file cache) & protected/medium files -> MUST STILL BE 100!
const perfect = calc({
  overview: {
    disk: { free_bytes: 200 * GIB, free_human: "200 GB", used_percent: 60 },
    trash: { size_bytes: 200 * 1024 * 1024, size_human: "200 MB" },
    memory: { used_percent: 95, pressure_level: "normal" },
    network_summary: { is_dead_proxy: false },
  },
  cleanupData: {
    items: [
      { risk_level: "low", is_blocked: true, scope: "auto_cleanup", size_bytes: 10 * GIB },
      { risk_level: "medium", is_blocked: false, scope: "chat_cleanup", size_bytes: 20 * GIB },
    ],
  },
  timeData: { checked: true, abs_drift_seconds: 0.2 },
  hardwareData: { storage: { smart_abnormal: false }, battery: { has_battery: false, needs_service: false } },
});
assert.strictEqual(perfect.score, 100);
assert.strictEqual(perfect.deductions.length, 0);
assert.strictEqual(perfect.tier.label, "优秀");

// 2. Objective deductions: low disk (<15%) + trash >5GB + low-risk cache >2GB + dead proxy + clock >3s + service battery
const degraded = calc({
  overview: {
    disk: { free_bytes: 15 * GIB, free_human: "15 GB", used_percent: 90 },
    trash: { size_bytes: 6 * GIB, size_human: "6 GB" },
    network_summary: { is_dead_proxy: true },
  },
  cleanupData: {
    items: [{ risk_level: "low", is_blocked: false, scope: "auto_cleanup", size_bytes: 3 * GIB }],
  },
  timeData: { checked: true, abs_drift_seconds: 12 },
  hardwareData: { storage: { smart_abnormal: false }, battery: { has_battery: true, needs_service: true } },
});
// 100 - 18 (disk <15%) - 8 (trash >5G) - 10 (cache >2G) - 18 (dead proxy) - 10 (clock >3s) - 10 (battery) = 26
assert.strictEqual(degraded.score, 26);
assert.strictEqual(degraded.deductions.length, 6);
assert.strictEqual(degraded.tier.label, "建议整理");
console.log(JSON.stringify({ ok: true, perfectScore: perfect.score, degradedScore: degraded.score }));
})().catch((e) => { console.error(e); process.exit(1); });
"""
    proc = subprocess.run([node_bin, "-e", script], cwd=str(ROOT_DIR), capture_output=True, text=True, timeout=15)
    assert proc.returncode == 0, f"Node score test failed:\nSTDOUT:{proc.stdout}\nSTDERR:{proc.stderr}"
    assert json.loads(proc.stdout.strip().splitlines()[-1]) == {"ok": True, "perfectScore": 100, "degradedScore": 26}


def test_sysctl_ignore_unknown_and_battery_temp_bounds(monkeypatch):
    import subprocess
    from backend.system_info import collect_sysctl_values, parse_battery_temperature_c

    # Intel Mac simulation: sysctl exits with returncode=1 because hw.perflevel* OIDs do not exist,
    # yet valid sysctl pairs in stdout MUST still be parsed cleanly.
    def fake_run(cmd, **kwargs):
        assert "-i" in cmd
        return subprocess.CompletedProcess(
            args=cmd,
            returncode=1,
            stdout=b"hw.model: MacBookPro16,1\nmachdep.cpu.brand_string: Intel(R) Core(TM) i7-9750H\nhw.ncpu: 12\nhw.memsize: 17179869184\n",
            stderr=b"sysctl: unknown oid 'hw.perflevel0.physicalcpu'\n",
        )

    monkeypatch.setattr("backend.system_info.subprocess.run", fake_run)
    vals = collect_sysctl_values(
        ["hw.model", "machdep.cpu.brand_string", "hw.ncpu", "hw.perflevel0.physicalcpu", "hw.memsize"]
    )
    assert vals["hw.model"] == "MacBookPro16,1"
    assert vals["hw.memsize"] == "17179869184"
    assert "hw.perflevel0.physicalcpu" not in vals

    # Battery temperature validation & physical clamp [-5.0, 80.0] C
    assert parse_battery_temperature_c(3020) == 28.9  # AppleSmartBattery deci-Kelvin
    assert parse_battery_temperature_c(2680) is None  # Clamped below -5.0 C
    assert parse_battery_temperature_c(2700) == -3.1  # Lower boundary inside [-5.0, 80.0] C
    assert parse_battery_temperature_c(3850) == 38.5  # Centi-Celsius fallback
    assert parse_battery_temperature_c(1500) is None  # Out-of-bounds (would wrongly be -123.1 C)
    assert parse_battery_temperature_c(500) is None
    assert parse_battery_temperature_c(9000) is None
    assert parse_battery_temperature_c(None) is None


def test_batch_du_size_bytes_and_parallel_cleanup_scanners(sandbox):
    import threading
    from backend.safety_guard import batch_du_size_bytes
    from backend.scanner_space import ScanCancelledError

    home: Path = sandbox["home"]
    guard: SafetyGuard = sandbox["guard"]

    d1 = home / "Library" / "Caches" / "com.demo.One"
    d2 = home / "Library" / "Caches" / "com.demo.Two"
    d1.mkdir(parents=True, exist_ok=True)
    d2.mkdir(parents=True, exist_ok=True)
    f1 = d1 / "blob.bin"
    f2 = d2 / "sub" / "blob2.bin"
    f2.parent.mkdir(parents=True, exist_ok=True)
    f1.write_bytes(b"a" * 32768)
    f2.write_bytes(b"b" * 16384)
    solo = home / "Downloads" / "solo.bin"
    solo.write_bytes(b"c" * 8192)

    sizes = batch_du_size_bytes([d1, d2, solo])
    assert sizes[str(d1)] >= 32768
    assert sizes[str(d2)] >= 16384
    assert sizes[str(solo)] == 8192

    cancel_ev = threading.Event()
    cancel_ev.set()
    with pytest.raises(ScanCancelledError):
        batch_du_size_bytes([d1, d2], cancel_event=cancel_ev)

    scanner = CleanupScanner(guard=guard)
    res = scanner.scan_all()
    found_paths = {i.path for i in res.items}
    assert os.path.realpath(d1) in found_paths
    assert os.path.realpath(d2) in found_paths


def test_space_local_mutation_no_rescan_and_receipt_restore_fields(sandbox):
    import json
    import shutil
    import subprocess

    home: Path = sandbox["home"]

    # 1. Verify safe_trash returns item_id + trash_path per TrashItemResult and safe_restore restores cleanly
    target = home / "Downloads" / "big_installer.dmg"
    target.write_bytes(b"dmg-payload" * 1024)
    trash_dir = home / ".Trash"
    trash_dir.mkdir(parents=True, exist_ok=True)

    def _fake_send2trash(p: str):
        shutil.move(p, str(trash_dir / Path(p).name))

    guard = SafetyGuard(
        home_dir=home,
        storage=sandbox["storage"],
        trash_fn=_fake_send2trash,
        running_processes_fn=lambda: [],
    )
    resp = guard.safe_trash([str(target)], scope="manual_space")
    assert resp.trashed_count == 1
    assert len(resp.results) == 1
    r0 = resp.results[0]
    assert r0.status == "trashed"
    assert r0.item_id
    assert r0.trash_path and Path(r0.trash_path).exists()
    assert not target.exists()

    res_restore = guard.safe_restore(
        receipt_id=resp.receipt_id,
        item_id=r0.item_id,
        item_index=0,
        trash_path=r0.trash_path,
        original_path=r0.real_path,
    )
    assert res_restore["success"] is True
    assert target.exists()

    # 2. Verify Space local mutation recalculates top_entries, outer children, large_files, and total cleanly
    node_bin = shutil.which("node")
    assert node_bin

    script = r"""
const fs = require("fs");
const vm = require("vm");
const assert = require("assert");

function mkEl() {
  return {
    innerHTML: "", textContent: "", dataset: {}, style: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener() {}, querySelectorAll: () => [], querySelector: () => null,
    appendChild() {}, firstElementChild: { remove() {} },
  };
}
const ids = new Map(["view-container","topbar-actions","action-dock-slot","view-title","view-subtitle","brand-logo-slot","btn-toggle-theme","theme-label","theme-icon-slot","btn-open-exclusions","btn-open-history","modal-close","modal-backdrop","modal-card","modal-title","modal-body","modal-footer","toast-container","fda-banner-slot"].map((k) => [k, mkEl()]));
global.window = {
  addEventListener() {}, matchMedia: () => ({ matches: false }),
  getSelection: () => ({ toString: () => "" }), location: { search: "", hash: "" },
  KlearAPI: { isDesktop: () => false, getSessionToken: () => "", hydrateTokenFromDesktop: async () => "", setWindowTheme() {} },
};
global.localStorage = { getItem: () => null, setItem() {} };
global.document = {
  documentElement: mkEl(), body: mkEl(),
  getElementById: (id) => ids.get(id) || null, querySelectorAll: () => [], addEventListener() {},
  createElement: () => mkEl(),
};

const path = require("path");
const { pathToFileURL } = require("url");
vm.runInThisContext(fs.readFileSync("frontend/js/icons.js", "utf8"));
vm.runInThisContext(fs.readFileSync("frontend/js/charts.js", "utf8"));

(async () => {
await import(pathToFileURL(path.resolve("frontend/js/app.js")).href);
const mutate = global.window.__klearMutateSpaceData;
const GIB = 1024 * 1024 * 1024;
const spaceData = {
  total_size_bytes: 10 * GIB,
  total_size_human: "10.00 GB",
  top_entries: [
    {
      name: "Downloads",
      path: "/Users/test/Downloads",
      is_dir: true,
      size_bytes: 6 * GIB,
      size_human: "6.00 GB",
      percent: 60.0,
      can_trash: true,
      children: [
        { name: "Installer.dmg", path: "/Users/test/Downloads/Installer.dmg", is_dir: false, size_bytes: 2 * GIB, size_human: "2.00 GB", percent: 20.0, parent_percent: 33.3 },
        { name: "Archive", path: "/Users/test/Downloads/Archive", is_dir: true, size_bytes: 3 * GIB, size_human: "3.00 GB", percent: 30.0, parent_percent: 50.0 },
      ],
    },
    {
      name: "Movies",
      path: "/Users/test/Movies",
      is_dir: true,
      size_bytes: 4 * GIB,
      size_human: "4.00 GB",
      percent: 40.0,
      can_trash: true,
      children: [],
    },
  ],
  large_files: [
    { name: "Installer.dmg", path: "/Users/test/Downloads/Installer.dmg", size_bytes: 2 * GIB, size_human: "2.00 GB", can_trash: true },
    { name: "Movie.mov", path: "/Users/test/Movies/Movie.mov", size_bytes: 3 * GIB, size_human: "3.00 GB", can_trash: true },
  ],
};

// Case A: delete a large file inside Downloads
mutate(spaceData, [{ real_path: "/Users/test/Downloads/Installer.dmg", path: "/Users/test/Downloads/Installer.dmg", size_bytes: 2 * GIB }]);
assert.strictEqual(spaceData.total_size_bytes, 8 * GIB);
assert.strictEqual(spaceData.top_entries.length, 2);
// Downloads went from 6GB -> 4GB (50% of 8GB), Movies 4GB (50% of 8GB)
const dl = spaceData.top_entries.find((e) => e.path === "/Users/test/Downloads");
assert.strictEqual(dl.size_bytes, 4 * GIB);
assert.strictEqual(dl.percent, 50);
assert.strictEqual(dl.children.length, 1);
assert.strictEqual(dl.children[0].parent_percent, 75);
assert.strictEqual(spaceData.large_files.length, 1);

// Case B: delete entire Movies top-level folder -> prunes Movies & nested Movie.mov
mutate(spaceData, [{ real_path: "/Users/test/Movies", path: "/Users/test/Movies", size_bytes: 4 * GIB }]);
assert.strictEqual(spaceData.total_size_bytes, 4 * GIB);
assert.strictEqual(spaceData.top_entries.length, 1);
assert.strictEqual(spaceData.top_entries[0].percent, 100);
assert.strictEqual(spaceData.large_files.length, 0);

// Assert executeSpaceTrash uses local mutation + undo toast and NEVER calls runSpaceScan after trash
const spaceSrc = fs.readFileSync("frontend/js/modules/space.js", "utf8");
const appSrc = [
  fs.readFileSync("frontend/js/app.js", "utf8"),
  ...fs.readdirSync("frontend/js/modules").filter((f) => f.endsWith(".js")).map((f) => fs.readFileSync("frontend/js/modules/" + f, "utf8")),
].join("\n");
assert.ok(!appSrc.includes("overviewTime"), "overviewTime state must be removed");
const execFn = spaceSrc.slice(spaceSrc.indexOf("function executeSpaceTrash("), spaceSrc.indexOf("export function renderSpaceLensTab("));
assert.ok(execFn.includes("mutateSpaceDataAfterTrash("));
assert.ok(execFn.includes("一键撤销还原"));
assert.ok(execFn.includes("showCombinedReceipt([receipt], null)"));
const beforeToast = execFn.slice(0, execFn.indexOf("onAction:"));
assert.ok(!beforeToast.includes("runSpaceScan"), "Trash completion must NOT call runSpaceScan");

console.log(JSON.stringify({ ok: true }));
})().catch((e) => { console.error(e); process.exit(1); });
"""
    proc = subprocess.run([node_bin, "-e", script], cwd=str(ROOT_DIR), capture_output=True, text=True, timeout=15)
    assert proc.returncode == 0, f"Space mutation test failed:\nSTDOUT:{proc.stdout}\nSTDERR:{proc.stderr}"
    assert json.loads(proc.stdout.strip().splitlines()[-1]) == {"ok": True}


def test_css_brace_integrity_and_no_universal_width_leak():
    import re

    css = (ROOT_DIR / "frontend" / "css" / "style.css").read_text(encoding="utf-8")

    # 1. Strip CSS comments before structural inspection
    stripped = re.sub(r"/\*[\s\S]*?\*/", "", css)

    # 2. Strict brace pairing check (depth never negative, ends at 0)
    depth = 0
    for ch in stripped:
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            assert depth >= 0, "Unbalanced extra '}' in style.css"
    assert depth == 0, f"Unclosed '{{' in style.css (final depth={depth})"

    # 3. Inspect every top-level rule selector and ensure NO bare universal `*` sets width/max-width/margin-inline
    pos = 0
    while pos < len(stripped):
        open_idx = stripped.find("{", pos)
        if open_idx == -1:
            break
        selector = stripped[pos:open_idx].strip()
        # Scan balanced block
        blk_depth = 1
        cur = open_idx + 1
        while cur < len(stripped) and blk_depth > 0:
            if stripped[cur] == "{":
                blk_depth += 1
            elif stripped[cur] == "}":
                blk_depth -= 1
            cur += 1
        body = stripped[open_idx + 1 : cur - 1]
        # Skip @media / @keyframes wrappers cleanly by recursing into top-level non-@ selectors
        if not selector.startswith("@"):
            sel_parts = [s.strip() for s in selector.split(",") if s.strip()]
            if "*" in sel_parts:
                for forbidden in ("width:", "max-width:", "margin-inline:"):
                    assert forbidden not in body, f"Bare universal selector '*' leaked layout prop {forbidden}"
        pos = cur

    # 4. Ensure .sticky-bar > * selector remained intact and no corrupted .sticky-bar > html exists
    assert ".sticky-bar > * {" in css
    assert ".sticky-bar > html" not in css


# ---------------------------------------------------------------------------
# Wave 2 Red-Team & Feature Regression Tests
# ---------------------------------------------------------------------------
def test_quicklook_security_blocks_symlinks_and_sensitive_paths(sandbox, monkeypatch):
    home: Path = sandbox["home"]
    app = create_app(home_dir=home, data_dir=sandbox["data"], app_dirs=[sandbox["apps"]])
    client = _authed_client(app)

    # Create sensitive / tricky targets inside sandbox home
    ssh_key = home / ".ssh" / "id_rsa"
    ssh_key.write_text("SECRET-SSH-KEY", encoding="utf-8")

    keychain_dir = home / "Library" / "Keychains"
    keychain_dir.mkdir(parents=True, exist_ok=True)
    keychain_file = keychain_dir / "login.keychain-db"
    keychain_file.write_bytes(b"KEYCHAIN")

    proxy_cfg_dir = home / ".config" / "clash"
    proxy_cfg_dir.mkdir(parents=True, exist_ok=True)
    proxy_cfg = proxy_cfg_dir / "config.yaml"
    proxy_cfg.write_text("mixed-port: 7890\n", encoding="utf-8")

    sample_dir = home / "Downloads" / "some_folder"
    sample_dir.mkdir(parents=True, exist_ok=True)

    sym_escape = home / "Downloads" / "evil_passwd"
    sym_escape.symlink_to("/etc/passwd")

    normal_file = home / "Downloads" / "sample.pdf"
    normal_file.write_bytes(b"%PDF-1.4\n%test\n")

    for forbidden_path in (ssh_key, keychain_file, proxy_cfg, sample_dir, sym_escape):
        r = client.post("/api/actions/quicklook", json={"path": str(forbidden_path)})
        assert r.status_code == 403, f"Expected Quick Look block (403) for {forbidden_path}, got {r.status_code} {r.text}"

    # Mock Popen inside backend.safety_guard to verify non-blocking qlmanage launch & prior child cleanup
    import backend.safety_guard as sg_mod

    spawned: list[dict[str, object]] = []

    class FakeProc:
        def __init__(self, cmd, **kwargs):
            self.cmd = cmd
            self.kwargs = kwargs
            self.returncode = None
            self.terminated = False
            spawned.append({"proc": self, "cmd": cmd, "kwargs": kwargs})

        def poll(self):
            return self.returncode

        def terminate(self):
            self.terminated = True
            self.returncode = 0

        def wait(self, timeout=None):
            return 0

        def kill(self):
            self.terminated = True
            self.returncode = -9

    monkeypatch.setattr(sg_mod.subprocess, "Popen", FakeProc)
    monkeypatch.setattr(sg_mod.os.path, "exists", lambda p: True if p == "/usr/bin/qlmanage" else os.path.lexists(p))

    r1 = client.post("/api/actions/quicklook", json={"path": str(normal_file)})
    assert r1.status_code == 200, r1.text
    assert r1.json()["success"] is True
    assert len(spawned) == 1
    assert spawned[0]["cmd"] == ["/usr/bin/qlmanage", "-p", os.path.realpath(normal_file)]
    assert spawned[0]["kwargs"].get("start_new_session") is True

    # Trigger a second Quick Look; previous child must be cleanly terminated first
    second_file = home / "Downloads" / "second.txt"
    second_file.write_text("hello", encoding="utf-8")
    r2 = client.post("/api/actions/quicklook", json={"path": str(second_file)})
    assert r2.status_code == 200, r2.text
    assert spawned[0]["proc"].terminated is True
    assert len(spawned) == 2


def test_trash_inspect_top_items_and_p0_3_external_restore_block(sandbox, monkeypatch):
    home: Path = sandbox["home"]
    trash_dir = home / ".Trash"
    trash_dir.mkdir(parents=True, exist_ok=True)

    app = create_app(home_dir=home, data_dir=sandbox["data"], app_dirs=[sandbox["apps"]])
    app_guard: SafetyGuard = app.state.guard

    # Point trash_fn inside the test's real sandboxed ~/.Trash so SafetyGuard records a real receipt & trash_path
    def move_to_sandbox_trash(src_path: str) -> None:
        src = Path(src_path)
        shutil.move(str(src), str(trash_dir / src.name))

    app_guard._trash_fn = move_to_sandbox_trash

    managed_src = home / "Downloads" / "managed_cache_bundle.zip"
    managed_src.write_bytes(b"M" * 65536)
    rec = app_guard.safe_trash([str(managed_src)], scope="manual_space")
    assert rec.trashed_count == 1
    managed_trash_path = rec.results[0].trash_path
    assert managed_trash_path and Path(managed_trash_path).exists()

    # External file dropped into ~/.Trash outside Klear (zero receipt)
    external_trash = trash_dir / "external_finder_movie.mp4"
    external_trash.write_bytes(b"E" * 131072)

    client = _authed_client(app)
    r_inspect = client.get("/api/trash/inspect")
    assert r_inspect.status_code == 200, r_inspect.text
    payload = r_inspect.json()
    assert payload["total_count"] >= 2
    by_name = {it["name"]: it for it in payload["items"]}

    assert "managed_cache_bundle.zip" in by_name
    assert by_name["managed_cache_bundle.zip"]["source"] == "klear"
    assert by_name["managed_cache_bundle.zip"]["can_restore"] is True
    assert by_name["managed_cache_bundle.zip"]["receipt_id"] == rec.receipt_id

    assert "external_finder_movie.mp4" in by_name
    assert by_name["external_finder_movie.mp4"]["source"] == "external"
    assert by_name["external_finder_movie.mp4"]["can_restore"] is False
    assert by_name["external_finder_movie.mp4"]["receipt_id"] is None

    # P0-3: attempting /api/actions/restore on the external item MUST be rejected
    r_restore_ext = client.post(
        "/api/actions/restore",
        json={
            "receipt_id": "forged_receipt",
            "trash_path": str(external_trash),
            "original_path": str(home / "Downloads" / "external_finder_movie.mp4"),
        },
    )
    assert r_restore_ext.status_code in (400, 403, 404)
    assert external_trash.exists()


def test_creator_dev_caches_docker_readonly_and_jianying_drafts_locked(sandbox):
    home: Path = sandbox["home"]
    guard: SafetyGuard = sandbox["guard"]

    # Developer caches (low & medium)
    derived = home / "Library" / "Developer" / "Xcode" / "DerivedData" / "MyApp-abc"
    derived.mkdir(parents=True, exist_ok=True)
    (derived / "build.db").write_bytes(b"x" * 2048)

    sim_cache = home / "Library" / "Developer" / "CoreSimulator" / "Caches" / "dyld"
    sim_cache.mkdir(parents=True, exist_ok=True)
    (sim_cache / "cache.bin").write_bytes(b"x" * 2048)

    uv_cache = home / ".cache" / "uv" / "archive-v0"
    uv_cache.mkdir(parents=True, exist_ok=True)
    (uv_cache / "pkg.whl").write_bytes(b"x" * 2048)

    gradle_cache = home / ".gradle" / "caches" / "modules-2"
    gradle_cache.mkdir(parents=True, exist_ok=True)
    (gradle_cache / "jar.bin").write_bytes(b"x" * 2048)

    # Jianying: pure cache OK vs Drafts & SupplysStore IRONCLAD LOCKED
    jy_root = home / "Movies" / "JianyingPro" / "User Data"
    jy_effect = jy_root / "Cache" / "effect"
    jy_effect.mkdir(parents=True, exist_ok=True)
    (jy_effect / "fx.dat").write_bytes(b"x" * 4096)

    jy_draft = jy_root / "Projects" / "Draft1"
    jy_draft.mkdir(parents=True, exist_ok=True)
    jy_draft_file = jy_draft / "draft_info.json"
    jy_draft_file.write_text("{}", encoding="utf-8")

    jy_supply = jy_root / "Resources" / "SupplysStore"
    jy_supply.mkdir(parents=True, exist_ok=True)
    jy_supply_file = jy_supply / "material.mp4"
    jy_supply_file.write_bytes(b"material")

    # WPS pure cache
    wps_cache = home / "Library" / "Containers" / "com.kingsoft.wpsoffice.mac" / "Data" / "Library" / "Caches" / "web"
    wps_cache.mkdir(parents=True, exist_ok=True)
    (wps_cache / "cache.dat").write_bytes(b"x" * 2048)

    # Adobe Media Cache Files (medium, default unchecked)
    adobe_mc = home / "Library" / "Application Support" / "Adobe" / "Common" / "Media Cache Files" / "sub"
    adobe_mc.mkdir(parents=True, exist_ok=True)
    (adobe_mc / "clip.cfa").write_bytes(b"x" * 4096)

    # Docker Desktop virtual disk image (READ-ONLY notice ONLY!)
    docker_vm = home / "Library" / "Containers" / "com.docker.docker" / "Data" / "vms" / "0" / "data"
    docker_vm.mkdir(parents=True, exist_ok=True)
    docker_raw = docker_vm / "Docker.raw"
    docker_raw.write_bytes(b"D" * 16384)

    res = CleanupScanner(guard).scan_all()
    items = [it.model_dump() for it in res.items]
    notices = res.read_only_notices
    item_paths = {it["path"] for it in items}

    # Check dev & creator caches present with expected risk levels
    derived_item = next((it for it in items if it["path"] == os.path.realpath(home / "Library" / "Developer" / "Xcode" / "DerivedData")), None)
    assert derived_item is not None and derived_item["risk_level"] == "low"

    sim_item = next((it for it in items if it["path"] == os.path.realpath(home / "Library" / "Developer" / "CoreSimulator" / "Caches")), None)
    assert sim_item is not None and sim_item["risk_level"] == "low"

    uv_item = next((it for it in items if it["path"] == os.path.realpath(home / ".cache" / "uv")), None)
    assert uv_item is not None and uv_item["risk_level"] == "low"

    jy_item = next((it for it in items if it["path"] == os.path.realpath(jy_effect)), None)
    assert jy_item is not None and jy_item["risk_level"] == "low"

    wps_item = next((it for it in items if it["path"] == os.path.realpath(home / "Library" / "Containers" / "com.kingsoft.wpsoffice.mac" / "Data" / "Library" / "Caches")), None)
    assert wps_item is not None and wps_item["risk_level"] == "low"

    gradle_item = next((it for it in items if it["path"] == os.path.realpath(home / ".gradle" / "caches")), None)
    assert gradle_item is not None and gradle_item["risk_level"] == "medium" and gradle_item["default_checked"] is False

    adobe_item = next((it for it in items if it["path"] == os.path.realpath(home / "Library" / "Application Support" / "Adobe" / "Common" / "Media Cache Files")), None)
    assert adobe_item is not None and adobe_item["risk_level"] == "medium" and adobe_item["default_checked"] is False

    # Docker.raw must appear ONLY in read_only_notices, NEVER in trashable items
    assert os.path.realpath(docker_raw) not in item_paths
    assert any(n["path"] == os.path.realpath(docker_raw) and "docker system prune" in n["command"] for n in notices)
    assert guard.validate_for_trash(str(docker_raw)).allowed is False

    # Jianying Projects & SupplysStore must NEVER appear in items and MUST be blocked by SafetyGuard
    assert os.path.realpath(jy_draft_file) not in item_paths
    assert os.path.realpath(jy_supply_file) not in item_paths
    assert guard.validate_for_trash(str(jy_draft_file)).allowed is False
    assert guard.validate_for_trash(str(jy_supply_file)).allowed is False


def test_preferences_persistence_strict_validation_and_pinned_dir_security(sandbox):
    home: Path = sandbox["home"]
    valid_pin = home / "WorkAssets"
    valid_pin.mkdir(parents=True, exist_ok=True)
    extra_dir1 = home / "DirOne"
    extra_dir2 = home / "DirTwo"
    extra_dir1.mkdir(parents=True, exist_ok=True)
    extra_dir2.mkdir(parents=True, exist_ok=True)

    app = create_app(home_dir=home, data_dir=sandbox["data"], app_dirs=[sandbox["apps"]])
    client = _authed_client(app)

    r_get = client.get("/api/preferences")
    assert r_get.status_code == 200
    assert r_get.json()["theme_mode"] == "dark"
    assert r_get.json()["accent"] == "blue"
    assert r_get.json()["large_file_threshold_mb"] == 200

    # Valid update
    r_put = client.put(
        "/api/preferences",
        json={
            "theme_mode": "light",
            "accent": "green",
            "density": "compact",
            "large_file_threshold_mb": 500,
            "pinned_space_dirs": [str(valid_pin)],
        },
    )
    assert r_put.status_code == 200, r_put.text
    saved = r_put.json()
    assert saved["theme_mode"] == "light"
    assert saved["accent"] == "green"
    assert saved["density"] == "compact"
    assert saved["large_file_threshold_mb"] == 500
    assert saved["pinned_space_dirs"] == [os.path.realpath(valid_pin)]

    # Verify disk persistence across a fresh StorageManager instance
    fresh_storage = StorageManager(data_dir=sandbox["data"])
    reloaded = fresh_storage.get_preferences()
    assert reloaded["theme_mode"] == "light"
    assert reloaded["accent"] == "green"
    assert reloaded["density"] == "compact"
    assert reloaded["large_file_threshold_mb"] == 500

    # Strict validation rejections (422 schema errors)
    assert client.put("/api/preferences", json={"theme_mode": "dark", "unknown_field": True}).status_code == 422
    assert client.put("/api/preferences", json={"accent": "neon_pink"}).status_code == 422
    assert client.put("/api/preferences", json={"large_file_threshold_mb": 333}).status_code == 422
    assert client.put(
        "/api/preferences",
        json={"pinned_space_dirs": [str(valid_pin), str(extra_dir1), str(extra_dir2)]},
    ).status_code == 422

    # Pinned dir security rejections (400 Guard failures)
    assert client.put("/api/preferences", json={"pinned_space_dirs": [str(home / ".ssh")]}).status_code == 400
    assert client.put("/api/preferences", json={"pinned_space_dirs": ["/etc"]}).status_code == 400
    assert client.put("/api/preferences", json={"pinned_space_dirs": [str(home / "DoesNotExist")]}).status_code == 400


def test_network_listening_ports_enrichment_and_proxy_protection(sandbox, monkeypatch):
    guard: SafetyGuard = sandbox["guard"]
    doc = NetworkDoctor()

    import backend.network_doctor as nd_mod

    exe_by_pid = {
        101: "/Applications/ClashX.app/Contents/Resources/mihomo",
        102: "/System/Library/CoreServices/Finder.app/Contents/MacOS/Finder",
        103: "/Applications/MyDevServer.app/Contents/MacOS/MyDevServer",
    }

    class FakeProc:
        def __init__(self, pid):
            self.pid = pid

        def exe(self):
            return exe_by_pid.get(self.pid)

    monkeypatch.setattr(nd_mod.psutil, "Process", FakeProc)
    monkeypatch.setattr(
        guard,
        "_read_app_plist_meta",
        lambda bp: {"bundle_id": "com.test.devserver"} if bp and "MyDevServer.app" in bp else {},
    )

    ports_map = {
        7890: {"port": 7890, "process": "mihomo", "pid": "101", "address": "127.0.0.1:7890"},
        5000: {"port": 5000, "process": "Finder", "pid": "102", "address": "*:5000"},
        3000: {"port": 3000, "process": "MyDevServer", "pid": "103", "address": "127.0.0.1:3000"},
    }
    enriched = doc.enrich_listening_ports(ports_map, guard=guard)
    by_port = {p["port"]: p for p in enriched}

    assert by_port[7890]["bind_scope"] == "local"
    assert by_port[7890]["proxy_tag"] is not None
    assert by_port[7890]["is_protected"] is True
    assert by_port[7890]["can_graceful_quit"] is False

    assert by_port[5000]["bind_scope"] == "all"
    assert by_port[5000]["is_protected"] is True
    assert by_port[5000]["can_graceful_quit"] is False

    assert by_port[3000]["bind_scope"] == "local"
    assert by_port[3000]["is_protected"] is False
    assert by_port[3000]["can_graceful_quit"] is True
    assert by_port[3000]["bundle_id"] == "com.test.devserver"


# ---------------------------------------------------------------------------
# Wave 3 Finishing Details Verification Tests
# ---------------------------------------------------------------------------
def test_space_large_files_expose_mtime_zero_extra_io(sandbox):
    home: Path = sandbox["home"]
    guard: SafetyGuard = sandbox["guard"]
    dl = home / "Downloads"
    dl.mkdir(parents=True, exist_ok=True)

    old_file = dl / "legacy_archive.zip"
    new_file = dl / "recent_installer.dmg"
    # >= 2 MB physical files, scan with min_large_mb=1
    old_file.write_bytes(b"O" * (2 * 1024 * 1024))
    new_file.write_bytes(b"N" * (2 * 1024 * 1024))

    old_ts = 1_650_000_000.0
    new_ts = 1_760_000_000.0
    os.utime(old_file, (old_ts, old_ts))
    os.utime(new_file, (new_ts, new_ts))

    res = SpaceScanner(guard).scan_space_lens(str(dl), min_large_mb=1)
    by_name = {f.name: f for f in res.large_files}
    assert "legacy_archive.zip" in by_name
    assert "recent_installer.dmg" in by_name
    assert by_name["legacy_archive.zip"].mtime is not None
    assert by_name["legacy_archive.zip"].mtime_iso is not None
    assert by_name["recent_installer.dmg"].mtime is not None
    assert by_name["legacy_archive.zip"].mtime < by_name["recent_installer.dmg"].mtime


def test_preferences_display_name_sanitization_and_persistence(sandbox):
    home: Path = sandbox["home"]
    app = create_app(home_dir=home, data_dir=sandbox["data"], app_dirs=[sandbox["apps"]])
    client = _authed_client(app)

    r_get = client.get("/api/preferences")
    assert r_get.status_code == 200
    assert r_get.json()["display_name"] == ""

    r_put = client.put(
        "/api/preferences",
        json={"display_name": "  Alex\n\t  "},
    )
    assert r_put.status_code == 200, r_put.text
    assert r_put.json()["display_name"] == "Alex"

    # Persistence across fresh StorageManager
    fresh = StorageManager(data_dir=sandbox["data"])
    assert fresh.get_preferences()["display_name"] == "Alex"

    # Reject overly long display_name (> 32 chars) via Pydantic schema
    r_long = client.put("/api/preferences", json={"display_name": "A" * 33})
    assert r_long.status_code == 422


def test_wave3_frontend_dup_strategies_cleanup_filter_and_sunburst_vectors():
    import json
    import shutil
    import subprocess

    node_bin = shutil.which("node")
    assert node_bin, "Node.js is required"

    script = r"""
const fs = require("fs");
const vm = require("vm");
const assert = require("assert");

// 1. Check sunburst radial --tx / --ty and is-entering class in charts.js
const chartCtx = vm.createContext({ window: {} });
vm.runInContext(fs.readFileSync("frontend/js/charts.js", "utf8"), chartCtx);
const svgHtml = chartCtx.window.KlearCharts.renderSunburst({
  total_size_bytes: 1000,
  total_size_human: "1000 B",
  breadcrumbs: [{ name: "~", path: "/Users/test" }],
  top_entries: [
    {
      name: "Downloads",
      path: "/Users/test/Downloads",
      is_dir: true,
      size_bytes: 700,
      size_human: "700 B",
      percent: 70,
      children: [
        { name: "video.mp4", path: "/Users/test/Downloads/video.mp4", is_dir: false, size_bytes: 400, size_human: "400 B", percent: 40 },
      ],
    },
    {
      name: "Documents",
      path: "/Users/test/Documents",
      is_dir: true,
      size_bytes: 300,
      size_human: "300 B",
      percent: 30,
      children: [],
    },
  ],
});
assert.ok(svgHtml.includes("sunburst-svg is-entering"), "Sunburst SVG missing is-entering class");
assert.ok(svgHtml.includes("--tx:") && svgHtml.includes("--ty:"), "Sunburst slices missing --tx/--ty radial offsets");

// 2. Check duplicate shallow/archive path priority heuristic extracted from duplicates.js
const dupSrc = fs.readFileSync("frontend/js/modules/duplicates.js", "utf8");
const appSrc = [
  fs.readFileSync("frontend/js/app.js", "utf8"),
  ...fs.readdirSync("frontend/js/modules").filter((f) => f.endsWith(".js")).map((f) => fs.readFileSync("frontend/js/modules/" + f, "utf8")),
].join("\n");
const fnStart = dupSrc.indexOf("function scoreDuplicateKeepPriority(");
const fnEnd = dupSrc.indexOf("window.__klearScoreDupKeep = scoreDuplicateKeepPriority;");
assert.ok(fnStart > 0 && fnEnd > fnStart, "scoreDuplicateKeepPriority helper must exist");
const scoreCtx = vm.createContext({ window: {} });
vm.runInContext(dupSrc.slice(fnStart, fnEnd + 55), scoreCtx);
const scoreFn = scoreCtx.window.__klearScoreDupKeep;

const sDocs = scoreFn("/Users/test/Documents/report.pdf", 200);
const sDownloadsDeep = scoreFn("/Users/test/Downloads/sub/nested/report.pdf", 100);
const sDesktopCopy = scoreFn("/Users/test/Desktop/report copy.pdf", 50);
assert.ok(sDocs.tier < sDownloadsDeep.tier, "Documents should beat Downloads tier");
assert.ok(sDocs.tier < sDesktopCopy.tier, "Documents should beat Desktop copy tier");

// 3. Assert Wave 3 DOM IDs & symbols exist in app.js & style.css
for (const sym of [
  "cleanup-search-input",
  "history-search-input",
  "cb-history-restorable-only",
  "data-hist-batch-restore",
  "data-large-sort",
  "btn-keep-shallow",
  "cb-dup-same-name-only",
  "animateNumberTween",
  "row-restored-enter",
  "pref-display-name",
]) {
  assert.ok(appSrc.includes(sym), "Missing Wave 3 symbol in app.js: " + sym);
}
console.log(JSON.stringify({ ok: true }));
"""
    proc = subprocess.run([node_bin, "-e", script], cwd=str(ROOT_DIR), capture_output=True, text=True, timeout=15)
    assert proc.returncode == 0, f"Wave 3 frontend test failed:\nSTDOUT:{proc.stdout}\nSTDERR:{proc.stderr}"
    assert json.loads(proc.stdout.strip().splitlines()[-1]) == {"ok": True}


# ---------------------------------------------------------------------------
# Phase 4 Round 1: P0 / P1 / P2 Fixes, Mach-O Arch, Window Bounds Memory
# ---------------------------------------------------------------------------
def test_preferences_stale_pinned_dir_pruned_without_blocking_save(sandbox):
    """[P0-1] Deleted previously-pinned dirs must prune automatically without locking PUT /api/preferences."""
    pinned = sandbox["home"] / "Downloads" / "PinnedProject"
    pinned.mkdir(parents=True)

    app = create_app(home_dir=sandbox["home"], data_dir=sandbox["data"], app_dirs=[sandbox["apps"]])
    client = _authed_client(app)

    r_init = client.put("/api/preferences", json={"pinned_space_dirs": [str(pinned)], "accent": "blue"})
    assert r_init.status_code == 200
    assert str(pinned.resolve()) in r_init.json()["pinned_space_dirs"]

    # Simulate user removing the directory later outside the app
    pinned.rmdir()

    r_get = client.get("/api/preferences")
    assert r_get.status_code == 200
    get_body = r_get.json()
    assert get_body["pinned_space_dirs"] == []
    assert str(pinned.resolve()) in get_body.get("pinned_space_dirs_pruned", [])

    # Even if client submits previously saved stale path alongside a theme change, PUT succeeds
    r_update = client.put(
        "/api/preferences",
        json={"accent": "green", "pinned_space_dirs": [str(pinned.resolve())]},
    )
    assert r_update.status_code == 200
    upd_body = r_update.json()
    assert upd_body["accent"] == "green"
    assert upd_body["pinned_space_dirs"] == []

    # Newly added unauthorized/invalid path still returns HTTP 400
    r_bad = client.put("/api/preferences", json={"pinned_space_dirs": ["/etc"]})
    assert r_bad.status_code == 400


def test_css_all_ten_theme_combos_meet_wcag_aa_contrast():
    """[P0-2] Light/Dark x 5 accents and hero/danger fills must satisfy WCAG AA >= 4.5:1 without altering semantics."""
    css = (ROOT_DIR / "frontend" / "css" / "style.css").read_text(encoding="utf-8")

    def _parse_block(selector: str) -> dict[str, str]:
        m = re.search(re.escape(selector) + r"\s*\{([^}]*)\}", css, re.S)
        assert m, f"Missing CSS block: {selector}"
        props: dict[str, str] = {}
        for decl in m.group(1).split(";"):
            if ":" in decl:
                k, v = decl.split(":", 1)
                props[k.strip()] = v.strip()
        return props

    def _parse_rgba(color_str: str, bg_rgb: tuple[int, int, int] = (245, 246, 250)) -> tuple[int, int, int]:
        s = color_str.strip()
        if s.startswith("#"):
            h = s.lstrip("#")
            return int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
        m = re.match(r"rgba?\(([^)]+)\)", s)
        assert m, f"Unsupported color literal: {color_str}"
        parts = [p.strip() for p in m.group(1).split(",")]
        r, g, b = float(parts[0]), float(parts[1]), float(parts[2])
        a = float(parts[3]) if len(parts) == 4 else 1.0
        return (
            round(r * a + bg_rgb[0] * (1.0 - a)),
            round(g * a + bg_rgb[1] * (1.0 - a)),
            round(b * a + bg_rgb[2] * (1.0 - a)),
        )

    def _luminance(color_str: str, bg_rgb: tuple[int, int, int] = (245, 246, 250)) -> float:
        def _chan(c: int) -> float:
            s = c / 255.0
            return s / 12.92 if s <= 0.03928 else ((s + 0.055) / 1.055) ** 2.4

        r, g, b = _parse_rgba(color_str, bg_rgb)
        return 0.2126 * _chan(r) + 0.7152 * _chan(g) + 0.0722 * _chan(b)

    def _contrast(c1: str, c2: str, bg_rgb: tuple[int, int, int] = (245, 246, 250)) -> float:
        l1 = _luminance(c1, bg_rgb)
        l2 = _luminance(c2, bg_rgb)
        hi, lo = max(l1, l2), min(l1, l2)
        return (hi + 0.05) / (lo + 0.05)

    root_vars = _parse_block(":root")
    dark_vars = {**root_vars, **_parse_block('html[data-theme="dark"]')}
    semantic_keys = ("--green", "--yellow", "--red")

    for accent in ("blue", "graphite", "green", "amber", "purple"):
        for theme_name, base_vars in (("light", root_vars), ("dark", dark_vars)):
            merged = dict(base_vars)
            if accent != "blue":
                sel = f'html[data-accent="{accent}"]' if theme_name == "light" else f'html[data-theme="dark"][data-accent="{accent}"]'
                accent_block = _parse_block(sel)
                for sem in semantic_keys:
                    assert sem not in accent_block, f"{sel} must never override semantic color {sem}"
                merged.update(accent_block)

            on_fill = merged["--accent-on-fill"]
            fill = merged["--accent-fill"]
            accent_fg = merged["--accent"]
            card_bg = merged["--bg-card"]
            assert _contrast(on_fill, fill) >= 4.5, f"{theme_name}/{accent} fill contrast failed"
            assert _contrast(accent_fg, card_bg) >= 4.5, f"{theme_name}/{accent} --accent vs --bg-card contrast failed"

            grad_hexes = re.findall(r"#[0-9a-fA-F]{6}", merged["--accent-grad"])
            assert grad_hexes, f"{theme_name}/{accent} --accent-grad missing hex stops"
            for hx in grad_hexes:
                assert _contrast(on_fill, hx) >= 4.5, f"{theme_name}/{accent} grad stop {hx} contrast failed"

    stop_orb = _parse_block(".orb-cta-btn.is-stop")
    stop_hex_or_rgba = re.findall(r"rgba?\([^)]+\)|#[0-9a-fA-F]{6}", stop_orb["background"])
    assert stop_hex_or_rgba
    for stop_color in stop_hex_or_rgba:
        assert _contrast("#ffffff", stop_color, (245, 246, 250)) >= 4.5, f"Stop orb color {stop_color} contrast < 4.5"

    light_root = _parse_block(":root")
    light_card_bg = light_root["--glass-card"]
    light_card_rgb = _parse_rgba(light_card_bg, (245, 246, 250))
    for fg_key, soft_key in (("--green", "--green-soft"), ("--yellow", "--yellow-soft"), ("--red", "--red-soft"), ("--text-muted", "--bg-subtle")):
        assert _contrast(light_root[fg_key], light_root[soft_key], light_card_rgb) >= 4.5, f"Light {fg_key} on {soft_key} WCAG AA failed"
        assert _contrast(light_root[fg_key], light_card_bg, (245, 246, 250)) >= 4.5, f"Light {fg_key} on --glass-card WCAG AA failed"

    dark_danger = _parse_block('html[data-theme="dark"] .btn-danger')
    assert _contrast(dark_danger["color"], dark_danger["background"]) >= 4.5


def test_quicklook_blocks_sf_dataless_and_close_quicklook_cleans_child(sandbox, monkeypatch):
    """[P0-3] SF_DATALESS cloud placeholder files must be blocked; close_quicklook() terminates child qlmanage."""
    cloud_pdf = sandbox["home"] / "Downloads" / "cloud_report.pdf"
    cloud_pdf.write_bytes(b"%PDF-1.4\nplaceholder\n")

    app = create_app(home_dir=sandbox["home"], data_dir=sandbox["data"], app_dirs=[sandbox["apps"]])
    client = _authed_client(app)

    real_lstat = os.lstat

    class _StatProxy:
        def __init__(self, wrapped, flags: int):
            self._wrapped = wrapped
            self.st_flags = flags

        def __getattr__(self, item):
            return getattr(self._wrapped, item)

    target_name = cloud_pdf.name

    def _fake_lstat(p, *args, **kwargs):
        st = real_lstat(p, *args, **kwargs)
        if os.path.basename(str(p)) == target_name:
            return _StatProxy(st, 0x40000000)
        return st

    monkeypatch.setattr(os, "lstat", _fake_lstat)
    res = client.post("/api/actions/quicklook", json={"path": str(cloud_pdf)})
    assert res.status_code == 403
    assert "云端" in res.json()["detail"]

    class _FakeProc:
        def __init__(self):
            self.terminated = False
            self.killed = False

        def poll(self):
            return None

        def terminate(self):
            self.terminated = True

        def wait(self, timeout=None):
            return 0

        def kill(self):
            self.killed = True

    fake_proc = _FakeProc()
    guard = sandbox["guard"]
    guard._ql_proc = fake_proc
    guard.close_quicklook()
    assert fake_proc.terminated is True
    assert guard._ql_proc is None


def test_adobe_background_daemons_do_not_lock_media_cache(sandbox):
    """[P1-1] AdobeCRDaemon/CCXProcess should not lock Adobe Media Cache; Premiere Pro still locks it."""
    media_cache = sandbox["home"] / "Library" / "Application Support" / "Adobe" / "Common" / "Media Cache Files"
    media_cache.mkdir(parents=True, exist_ok=True)
    (media_cache / "clip_01.mcdb").write_bytes(b"cache" * 1024)

    guard_daemon = SafetyGuard(
        home_dir=sandbox["home"],
        storage=sandbox["storage"],
        running_processes_fn=lambda: [(901, "AdobeCRDaemon", "/Applications/Utilities/AdobeCRDaemon")],
    )
    res = CleanupScanner(guard=guard_daemon).scan_all()
    adobe_items = [it for it in res.items if "Adobe" in it.name]
    assert adobe_items, "Expected Adobe Media Cache item to be detected"
    assert all(not it.is_blocked for it in adobe_items)

    guard_premiere = SafetyGuard(
        home_dir=sandbox["home"],
        storage=sandbox["storage"],
        running_processes_fn=lambda: [(902, "Adobe Premiere Pro", "/Applications/Adobe Premiere Pro 2025/Adobe Premiere Pro 2025.app")],
    )
    res_locked = CleanupScanner(guard=guard_premiere).scan_all()
    adobe_locked = [it for it in res_locked.items if "Adobe" in it.name]
    assert adobe_locked and all(it.is_blocked for it in adobe_locked)


def test_network_dual_stack_port_aggregation_and_lsof_unescape(sandbox, monkeypatch):
    """[P1-5] Dual-stack loopback+wildcard keeps bind_scope='all' and decodes \\x20 escaped command names."""
    doctor = NetworkDoctor(home_dir=sandbox["home"])
    assert doctor._unescape_lsof_name("Code\\x20Helper") == "Code Helper"

    fake_lsof = "\n".join(
        [
            "COMMAND     PID USER   FD   TYPE DEVICE SIZE/OFF NODE NAME",
            "My\\x20App  12345 user   5u  IPv4 0x1111      0t0  TCP 127.0.0.1:8080 (LISTEN)",
            "My\\x20App  12345 user   6u  IPv6 0x2222      0t0  TCP *:8080 (LISTEN)",
        ]
    )
    monkeypatch.setattr(doctor, "_run_cmd", lambda cmd, timeout=2.5: (0, fake_lsof, ""))

    import psutil

    monkeypatch.setattr(psutil, "net_connections", lambda kind="tcp": [])
    monkeypatch.setattr(psutil, "Process", lambda pid: (_ for _ in ()).throw(psutil.AccessDenied(pid)))

    ports = doctor.get_listening_ports()
    assert 8080 in ports
    entry = ports[8080]
    assert entry["process"] == "My App"
    assert entry["bind_scope"] == "all"
    assert entry["address"] == "*:8080"


def test_macho_app_architecture_detection_all_formats(tmp_path):
    """Pure-header Mach-O parser detects Apple Silicon, Intel, Universal (Fat32/Fat64), and scripts."""
    import struct
    from backend.scanner_apps import detect_app_architecture

    def _make_app(name: str, payload: bytes) -> Path:
        app_dir = tmp_path / f"{name}.app"
        macos_dir = app_dir / "Contents" / "MacOS"
        macos_dir.mkdir(parents=True)
        bin_path = macos_dir / name
        bin_path.write_bytes(payload)
        return app_dir

    # 1. 64-bit arm64
    arm64_app = _make_app("ArmOnly", struct.pack("<II", 0xFEEDFACF, 0x0100000C) + b"\x00" * 24)
    assert detect_app_architecture(str(arm64_app), "ArmOnly") == ("apple_silicon", "Apple Silicon 原生", False)

    # 2. 64-bit x86_64
    x86_app = _make_app("IntelOnly", struct.pack("<II", 0xFEEDFACF, 0x01000007) + b"\x00" * 24)
    assert detect_app_architecture(str(x86_app), "IntelOnly") == ("intel", "Intel (Rosetta)", True)

    # 3. Universal Fat32 (arm64 + x86_64)
    fat32_hdr = struct.pack(">II", 0xCAFEBABE, 2) + struct.pack(">IIIII", 0x0100000C, 0, 4096, 16, 14) + struct.pack(">IIIII", 0x01000007, 0, 8192, 16, 14)
    univ32 = _make_app("Univ32", fat32_hdr)
    assert detect_app_architecture(str(univ32), "Univ32") == ("universal", "通用 (Universal)", False)

    # 4. Universal Fat64 (arm64 + x86_64)
    fat64_hdr = (
        struct.pack(">II", 0xCAFEBABF, 2)
        + struct.pack(">IIQQII", 0x0100000C, 0, 4096, 16, 14, 0)
        + struct.pack(">IIQQII", 0x01000007, 0, 8192, 16, 14, 0)
    )
    univ64 = _make_app("Univ64", fat64_hdr)
    assert detect_app_architecture(str(univ64), "Univ64") == ("universal", "通用 (Universal)", False)

    # 5. Intel-only Fat32 (i386 + x86_64)
    fat_intel = struct.pack(">II", 0xCAFEBABE, 2) + struct.pack(">IIIII", 7, 0, 4096, 16, 12) + struct.pack(">IIIII", 0x01000007, 0, 8192, 16, 12)
    intel_fat_app = _make_app("FatIntel", fat_intel)
    assert detect_app_architecture(str(intel_fat_app), "FatIntel") == ("intel", "Intel (Rosetta)", True)

    # 6. Shell script wrapper
    script_app = _make_app("ScriptWrapper", b"#!/bin/sh\necho hi\n")
    assert detect_app_architecture(str(script_app), "ScriptWrapper") == ("script", "脚本/通用", False)


def test_leftovers_and_launch_agents_honor_cancel_event(sandbox):
    """[P1-4] LeftoverScanner & LaunchAgentScanner raise ScanCancelledError when cancel_event is set."""
    import threading
    from backend.scanner_launch_agents import LaunchAgentScanner
    from backend.scanner_space import ScanCancelledError

    ev = threading.Event()
    ev.set()

    leftover_scanner = LeftoverScanner(guard=sandbox["guard"])
    with pytest.raises(ScanCancelledError):
        leftover_scanner.scan_leftovers(cancel_event=ev)

    la_scanner = LaunchAgentScanner(guard=sandbox["guard"])
    with pytest.raises(ScanCancelledError):
        la_scanner.scan_launch_agents(cancel_event=ev)


def test_window_bounds_validation_offscreen_fallback(sandbox):
    """Window bounds reject offscreen coordinates, clamp partial overlap, and survive save_preferences."""
    import desktop_app

    screens = [(0, 0, 1440, 900)]
    # Completely off-screen bounds must return None so startup resets to centered defaults
    assert desktop_app._validate_window_bounds_for_screens({"x": 5000, "y": 5000, "width": 1240, "height": 820}, screens) is None
    # Below minimum dimensions falls back
    assert desktop_app._validate_window_bounds_for_screens({"x": 100, "y": 100, "width": 400, "height": 300}, screens) is None
    # Valid slightly oversized bounds clamp into visible screen frame
    clamped = desktop_app._validate_window_bounds_for_screens({"x": -20, "y": 40, "width": 1600, "height": 820}, screens)
    assert clamped == {"x": -20, "y": 40, "width": 1440, "height": 820}

    storage = sandbox["storage"]
    storage.save_window_bounds({"x": 120, "y": 80, "width": 1300, "height": 840})
    storage.save_preferences({"theme": "dark", "accent": "amber", "density": "compact", "large_file_min_mb": 200})
    assert storage.get_window_bounds() == {"x": 120, "y": 80, "width": 1300, "height": 840}


# ---------------------------------------------------------------------------
# Phase 4 Round 2: Command Palette, Context Menu, iOS/Xcode Read-Only, LaunchAgent Toggle, SSRF Domain Probe
# ---------------------------------------------------------------------------
def test_network_probe_domain_ssrf_and_injection_blocked(sandbox, monkeypatch):
    """Domain probe must strictly reject IPs, localhost, internal TLDs, URL/port injection, and private DNS SSRF."""
    import socket
    from backend.network_doctor import validate_public_domain

    bad_inputs = [
        "",
        "127.0.0.1",
        "192.168.1.1",
        "169.254.169.254",
        "::1",
        "[::1]",
        "2130706433",
        "127.1",
        "0x7f.0.0.1",
        "localhost",
        "dev.localhost",
        "nas.local",
        "corp.internal",
        "router.lan",
        "printer.home",
        "https://github.com/login",
        "github.com:443",
        "user@github.com",
        "github.com/path?a=1",
        "github.com;whoami",
        "singlelabel",
    ]
    for bad in bad_inputs:
        ok, _ = validate_public_domain(bad)
        assert ok is False, f"SSRF validator should reject: {bad!r}"

    app = create_app(home_dir=sandbox["home"], data_dir=sandbox["data"], app_dirs=[sandbox["apps"]])
    client = _authed_client(app)

    for api_bad in ("127.0.0.1", "localhost", "mybox.local", "https://github.com", "github.com:8080"):
        res = client.post("/api/network/probe-domain", json={"domain": api_bad})
        assert res.status_code == 400, f"Expected 400 for {api_bad}, got {res.status_code}"

    # Mock DNS resolving a valid FQDN to private metadata IP -> must block socket connect (DNS rebinding SSRF)
    doc = NetworkDoctor(home_dir=sandbox["home"])
    monkeypatch.setattr(doc, "_run_cmd", lambda args, timeout=2.0: (0, "", ""))
    monkeypatch.setattr(doc, "get_active_interfaces", lambda: {"active_interfaces": [], "utun_interfaces": [], "tun_active": False})
    monkeypatch.setattr(socket, "getaddrinfo", lambda host, port, type=0: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("169.254.169.254", 443))])

    blocked_res = doc.probe_domain("rebind-test.example.com")
    assert blocked_res["dns"]["ok"] is True
    assert blocked_res["direct"]["ok"] is False
    assert blocked_res["direct"]["blocked"] is True
    assert "SSRF" in (blocked_res["direct"]["error"] or "")

    # Mock DNS + public TLS socket probe
    monkeypatch.setattr(socket, "getaddrinfo", lambda host, port, type=0: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("140.82.114.4", 443))])

    class _FakeTlsSock:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def sendall(self, data: bytes):
            assert b"HEAD / HTTP/1.1" in data

        def recv(self, n: int) -> bytes:
            return b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"

    class _FakeRawSock:
        def settimeout(self, t):
            pass

        def connect(self, addr):
            assert addr[0] == "140.82.114.4"

        def close(self):
            pass

    monkeypatch.setattr(socket, "socket", lambda *a, **kw: _FakeRawSock())
    import ssl
    monkeypatch.setattr(ssl.SSLContext, "wrap_socket", lambda self, s, server_hostname=None: _FakeTlsSock())

    ok_res = doc.probe_domain("github.com")
    assert ok_res["domain"] == "github.com"
    assert ok_res["dns"]["ok"] is True and ok_res["dns"]["ips"] == ["140.82.114.4"]
    assert ok_res["direct"]["ok"] is True and ok_res["direct"]["status_code"] == 200


def test_launch_agent_toggle_protects_apple_proxy_input_and_preserves_plist(sandbox):
    """[LaunchAgent Toggle] Must lock Apple, proxy, input-method & security plists; never alter .plist files."""
    from backend.scanner_launch_agents import LaunchAgentScanner

    home: Path = sandbox["home"]
    la_dir = home / "Library" / "LaunchAgents"
    la_dir.mkdir(parents=True, exist_ok=True)
    app_bin = sandbox["apps"] / "HelperApp"
    app_bin.write_bytes(b"#!/bin/sh\necho ok\n")

    def _write_plist(filename: str, label: str, prog: str = "") -> Path:
        p = la_dir / filename
        payload: dict[str, object] = {"Label": label, "RunAtLoad": True}
        if prog:
            payload["Program"] = prog
        with p.open("wb") as f:
            plistlib.dump(payload, f)
        return p

    normal_plist = _write_plist("com.example.sync.plist", "com.example.sync", str(app_bin))
    apple_plist = _write_plist("com.apple.custom.plist", "com.apple.custom")
    proxy_plist = _write_plist("com.wireguard.macos.helper.plist", "com.wireguard.macos.helper")
    ime_plist = _write_plist("com.sogou.inputmethod.plist", "com.sogou.inputmethod")
    sec_plist = _write_plist("com.1password.helper.plist", "com.1password.helper")
    sym_plist = la_dir / "sym.plist"
    sym_plist.symlink_to(normal_plist)

    orig_bytes = normal_plist.read_bytes()
    calls: list[list[str]] = []
    disabled_state: set[str] = set()

    def _fake_launchctl(args: list[str]) -> tuple[int, str, str]:
        calls.append(list(args))
        cmd = args[0] if args else ""
        if cmd == "print-disabled":
            lines = ['disabled services = {']
            for lbl in sorted(disabled_state):
                lines.append(f'\t"{lbl}" => disabled')
            lines.append("}")
            return 0, "\n".join(lines), ""
        if cmd == "disable":
            lbl = args[1].split("/", 2)[-1]
            disabled_state.add(lbl)
            return 0, "", ""
        if cmd == "bootout":
            return 5, "", "Input/output error"  # Simulate already stopped -> still clean success
        if cmd == "enable":
            lbl = args[1].split("/", 2)[-1]
            disabled_state.discard(lbl)
            return 0, "", ""
        if cmd == "bootstrap":
            return 0, "", ""
        return 0, "", ""

    guard = SafetyGuard(home_dir=home, storage=sandbox["storage"], launchctl_fn=_fake_launchctl)

    # Protected items & symlink & outside dir must be blocked
    for locked_path in (apple_plist, proxy_plist, ime_plist, sec_plist, sym_plist, Path("/Library/LaunchAgents/com.apple.fake.plist")):
        res_block = guard.toggle_launch_agent(str(locked_path), "disable")
        assert res_block["success"] is False
        assert res_block["blocked"] is True, f"Expected blocked=True for {locked_path}"

    # Disable normal user LaunchAgent cleanly
    res_dis = guard.toggle_launch_agent(str(normal_plist), "disable")
    assert res_dis["success"] is True
    assert res_dis["is_disabled"] is True
    assert res_dis["already_stopped"] is True
    assert normal_plist.exists() and normal_plist.read_bytes() == orig_bytes  # Original plist preserved byte-for-byte

    scanner = LaunchAgentScanner(guard=guard, system_agents_dir=sandbox["tmp"] / "empty_sys")
    scan_disabled = scanner.scan_launch_agents()
    by_label = {it.label: it for it in scan_disabled.items}
    assert by_label["com.example.sync"].is_disabled is True
    assert by_label["com.example.sync"].can_toggle is True
    assert by_label["com.apple.custom"].can_toggle is False
    assert by_label["com.wireguard.macos.helper"].can_toggle is False
    assert by_label["com.sogou.inputmethod"].can_toggle is False
    assert by_label["com.1password.helper"].can_toggle is False

    # Re-enable smoothly
    res_en = guard.toggle_launch_agent(str(normal_plist), "enable")
    assert res_en["success"] is True
    assert res_en["is_disabled"] is False
    assert normal_plist.read_bytes() == orig_bytes
    scan_enabled = scanner.scan_launch_agents()
    by_label_2 = {it.label: it for it in scan_enabled.items}
    assert by_label_2["com.example.sync"].is_disabled is False


def test_ios_backup_and_xcode_blackholes_are_strictly_readonly(sandbox):
    """iOS MobileSync backups & Xcode DeviceSupport/Archives appear ONLY in read_only_notices, never in items."""
    from datetime import datetime, timezone

    home: Path = sandbox["home"]
    backup_dir = home / "Library" / "Application Support" / "MobileSync" / "Backup" / "00008130-SAMPLEBACKUP"
    backup_dir.mkdir(parents=True)
    (backup_dir / "Manifest.db").write_bytes(b"B" * 8192)
    with (backup_dir / "Info.plist").open("wb") as f:
        plistlib.dump(
            {
                "Device Name": "测试机的 iPhone",
                "Product Name": "iPhone 16 Pro",
                "Last Backup Date": datetime(2026, 12, 1, 14, 30, tzinfo=timezone.utc),
            },
            f,
        )

    dev_support = home / "Library" / "Developer" / "Xcode" / "iOS DeviceSupport" / "18.1"
    dev_support.mkdir(parents=True)
    (dev_support / "Symbols.bin").write_bytes(b"X" * 8192)

    archives = home / "Library" / "Developer" / "Xcode" / "Archives" / "2026-12-01"
    archives.mkdir(parents=True)
    (archives / "App.xcarchive").write_bytes(b"A" * 8192)

    guard = sandbox["guard"]
    res = CleanupScanner(guard=guard).scan_all()
    assert res.items == []
    assert res.total_reclaimable_bytes == 0

    kinds = {n["kind"] for n in res.read_only_notices}
    assert {"ios_backup", "xcode_readonly"} <= kinds
    ios_notice = next(n for n in res.read_only_notices if n["kind"] == "ios_backup")
    assert "测试机的 iPhone" in ios_notice["title"]
    assert "iPhone 16 Pro" in ios_notice["meta"]
    assert "2026-12-01" in ios_notice["meta"]

    # SafetyGuard must reject trashing MobileSync backup & Xcode blackhole paths in auto_cleanup & leftover_cleanup
    for sc in ("auto_cleanup", "leftover_cleanup"):
        trash_res = guard.safe_trash([str(backup_dir), str(dev_support.parent), str(archives.parent)], scope=sc)
        assert trash_res.trashed_count == 0
        assert trash_res.blocked_count == 3
    assert (backup_dir / "Manifest.db").exists()


def test_phase4_round2_menu_and_frontend_contracts():
    """Verify ⌘K native menu binding, Round 2 frontend DOM hooks, CSS brace balance, and offline CDN safety."""
    desktop_src = (ROOT_DIR / "desktop_app.py").read_text(encoding="utf-8")
    assert "openCommandPalette:" in desktop_src
    assert "__klearOpenCommandPalette" in desktop_src

    index_src = (ROOT_DIR / "frontend" / "index.html").read_text(encoding="utf-8")
    for dom_id in ("cmdk-backdrop", "cmdk-input", "cmdk-list", "ctx-menu"):
        assert f'id="{dom_id}"' in index_src

    app_src = _read_frontend_app_js()
    for sym in (
        "__klearOpenCommandPalette",
        "spaceHistoryStack",
        "navigateSpaceHistory",
        "btn-space-back",
        "btn-space-forward",
        "openContextMenu",
        "toggleLaunchAgent",
        "net-domain-input",
        "btn-probe-domain",
        "btn-copy-lan-ip",
    ):
        assert sym in app_src, f"Missing Round 2 symbol in app.js: {sym}"

    css_src = (ROOT_DIR / "frontend" / "css" / "style.css").read_text(encoding="utf-8")
    assert css_src.count("{") == css_src.count("}")


def test_flagship_aurora_visual_contracts(sandbox):
    """Verify De-Admin structural overhaul: VisionOS medallions, PNG drop-in slot, 2x2 Bento, collapsible sidebar & unified glass."""
    emblems_path = ROOT_DIR / "frontend" / "js" / "emblems.js"
    assert emblems_path.is_file()
    emblems_src = emblems_path.read_text(encoding="utf-8")
    assert not re.search(r"https?://", emblems_src, re.IGNORECASE)
    assert "<ellipse" not in emblems_src, "Cartoon floor ellipse shadows must not exist in VisionOS medallions"
    assert "render(key, availablePngs)" in emblems_src
    for k in ("overview", "cleanup", "space", "apps", "network"):
        assert f"{k}:" in emblems_src

    assert (ROOT_DIR / "frontend" / "assets" / "emblems" / ".gitkeep").is_file()
    app_inst = create_app(home_dir=sandbox["home"], data_dir=sandbox["data"], app_dirs=[sandbox["apps"]])
    client = _authed_client(app_inst)
    r_emb = client.get("/api/ui/emblems")
    assert r_emb.status_code == 200
    assert isinstance(r_emb.json().get("available"), list)

    index_src = (ROOT_DIR / "frontend" / "index.html").read_text(encoding="utf-8")
    assert "/static/js/emblems.js" in index_src
    assert 'id="aurora-bg"' in index_src
    assert "aurora-orb" not in index_src, "Giant blur aurora orbs must be replaced by pre-composited aurora layers"
    for v_key in ("overview", "cleanup", "space", "apps", "network"):
        assert f'class="aurora-layer" data-aurora-view="{v_key}"' in index_src
    assert 'data-theme="dark"' in index_src
    assert 'data-view="overview"' in index_src
    assert "sidebar-tool-dock" in index_src
    assert "sidebar-protect-line" in index_src
    for nav_title in ("智能体检", "垃圾清理", "空间透视", "应用程序", "网络诊断"):
        assert nav_title in index_src, f"Missing 4-char nav title {nav_title} in index.html"

    icons_src = (ROOT_DIR / "frontend" / "js" / "icons.js").read_text(encoding="utf-8")
    assert "fill-opacity" in icons_src, "Sidebar icons should use duotone translucent fill"

    charts_src = (ROOT_DIR / "frontend" / "js" / "charts.js").read_text(encoding="utf-8")
    assert "space-lock-cell" in charts_src

    css_src = (ROOT_DIR / "frontend" / "css" / "style.css").read_text(encoding="utf-8")
    assert css_src.count("{") == css_src.count("}")
    assert "#1f1612" not in css_src.lower(), "Muddy brown-orange base must not appear in apps view"
    for theme in ("dark", "light"):
        for view in ("overview", "cleanup", "space", "apps", "network"):
            assert f'html[data-theme="{theme}"][data-view="{view}"]' in css_src
    for cls in (
        ".aurora-bg",
        ".immersive-stage",
        ".orb-cta-btn",
        ".emblem-3d-tilt",
        ".glass-highlight",
        ".is-sidebar-collapsed",
        ".smart-scan-grid",
        ".smart-bento-wall",
        ".sidebar-tool-dock",
        ".sidebar-protect-line",
        ".is-overview-idle",
        ".space-status-strip.is-micro",
        ".space-crumb-bar",
        ".space-dir-popover",
        ".readonly-notices-drawer",
        ".cleanup-row-drawer",
        ".scan-orb-ripple",
        ".topbar-health-badge",
        ".space-idle-target-strip",
        ".scan-stage-active",
        ".scan-emblem-stage",
    ):
        assert cls.lstrip(".") in css_src

    sticky_block = css_src[css_src.index(".sticky-bar {") : css_src.index("html[data-theme=\"dark\"] .sticky-bar")]
    assert "border-bottom: none;" in sticky_block

    # WKWebView tab-switch compositing flash regression contracts
    assert ".aurora-orb" not in css_src, "Legacy .aurora-orb rules must be removed"
    assert "filter: blur(96px)" not in css_src, "Large full-window blur filters cause WKWebView tile repaint flicker"
    assert ".aurora-layer {" in css_src
    aurora_bg_block = css_src[css_src.index(".aurora-bg {") : css_src.index("html[data-theme=\"dark\"] .aurora-bg")]
    assert "transition:" not in aurora_bg_block, ".aurora-bg must not transition background-color/background"
    aurora_layer_block = css_src[css_src.index(".aurora-layer {") : css_src.index('html[data-view="overview"] .aurora-layer')]
    assert "inset: -80px;" in aurora_layer_block
    assert "transition: opacity" in aurora_layer_block
    topbar_block = css_src[css_src.index(".topbar {") : css_src.index("body.is-desktop .topbar")]
    assert "background: transparent;" in topbar_block
    assert "backdrop-filter: none;" in topbar_block
    assert "box-shadow: none;" in topbar_block
    topbar_btn_block = css_src[css_src.index(".topbar-actions .btn {") : css_src.index(".topbar-actions .btn:hover:not(:disabled)")]
    assert "backdrop-filter: none;" in topbar_btn_block
    topbar_badge_block = css_src[css_src.index(".topbar-health-badge {") : css_src.index(".topbar-health-badge:hover")]
    assert "backdrop-filter: none;" in topbar_badge_block
    view_enter_block = css_src[css_src.index("@keyframes view-enter {") : css_src.index("@keyframes modal-backdrop-in")]
    assert "translateY" not in view_enter_block, "@keyframes view-enter on scroll container must be opacity-only"

    app_src = _read_frontend_app_js()
    assert "health-score-pill" not in app_src, "Overview must not render central .health-score-pill"
    assert "space-bar-row" not in app_src, "Space bar row must be completely removed"
    for sym in (
        "syncViewAtmosphere",
        "renderImmersiveStageHtml",
        "bindStageParallax",
        "orb-cta-btn",
        "KlearEmblems",
        "setSidebarCollapsed",
        "renderEmblemHtml",
        "smart-bento-wall",
        "smart-scan-card",
        "syncOverviewIdleLock",
        "aliases",
        "renderAppsTopbarActions",
        "featSparkles",
        "featChip",
        "输入域名，如 github.com",
        "hideAppsScanningChrome",
        "renderSpaceIdleTargetStripHtml",
        "cleanup-readonly-drawer",
        "btn-space-dir-menu",
        "CLEANUP_CATEGORY_SHORT_LABELS",
    ):
        assert sym in app_src
    for nav_title in ("智能体检", "垃圾清理", "空间透视", "应用程序", "网络诊断"):
        assert nav_title in app_src

    desktop_src = (ROOT_DIR / "desktop_app.py").read_text(encoding="utf-8")
    assert "#16132b" in desktop_src
    assert "#F5F6FA" in desktop_src
    for nav_title in ("智能体检", "垃圾清理", "空间透视", "应用程序", "网络诊断"):
        assert nav_title in desktop_src


def test_stage5_ssrf_proxy_guard_and_fake_ip_boundary(sandbox, monkeypatch):
    """[P1-5] probe_domain proxy branch must block private/metadata IPs while allowing Clash TUN Fake-IPs."""
    import socket as _socket
    import urllib.request
    from backend.network_doctor import NetworkDoctor

    doc = NetworkDoctor(home_dir=sandbox["home"])
    monkeypatch.setattr(
        doc,
        "_run_cmd",
        lambda args, timeout=2.0: (
            0,
            "<dictionary> {\n  HTTPEnable : 1\n  HTTPPort : 7890\n  HTTPProxy : 127.0.0.1\n  HTTPSEnable : 1\n  HTTPSPort : 7890\n  HTTPSProxy : 127.0.0.1\n}",
            "",
        ),
    )

    opener_calls = []

    class _FakeResp:
        status = 200
        def __enter__(self):
            return self
        def __exit__(self, *args):
            return False

    class _FakeOpener:
        def open(self, req, timeout=4.0):
            opener_calls.append(req.full_url)
            return _FakeResp()

    monkeypatch.setattr(urllib.request, "build_opener", lambda *args, **kwargs: _FakeOpener())

    # 1. Resolved to real loopback/metadata IP -> direct & proxy MUST BOTH block without calling opener.open
    monkeypatch.setattr(doc, "get_active_interfaces", lambda: {"tun_active": False, "interfaces": []})
    monkeypatch.setattr(
        _socket,
        "getaddrinfo",
        lambda host, port, type=0: [(2, 1, 6, "", ("169.254.169.254", 443))],
    )
    blocked_res = doc.probe_domain("github.com")
    assert blocked_res["direct"]["blocked"] is True
    assert blocked_res["proxy"]["enabled"] is True
    assert blocked_res["proxy"]["blocked"] is True
    assert blocked_res["proxy"]["ok"] is False
    assert opener_calls == [], "Proxy opener must NOT run when DNS resolves to private/metadata IP"

    # 2. Resolved to Clash TUN Fake-IP (198.18.0.12) while TUN active -> must NOT falsely block proxy probe
    monkeypatch.setattr(doc, "get_active_interfaces", lambda: {"tun_active": True, "interfaces": ["utun4"]})
    monkeypatch.setattr(
        _socket,
        "getaddrinfo",
        lambda host, port, type=0: [(2, 1, 6, "", ("198.18.0.12", 443))],
    )
    fake_ip_res = doc.probe_domain("github.com")
    assert fake_ip_res["direct"]["blocked"] is False
    assert fake_ip_res["direct"]["via_tun_fake_ip"] is True
    assert fake_ip_res["proxy"]["blocked"] is False
    assert fake_ip_res["proxy"]["ok"] is True
    assert len(opener_calls) == 1


def test_stage5_scan_progress_auth_validation_and_reporting(sandbox):
    """[Tier-2] /api/scan/progress requires auth, validates scan_id, and records live scan telemetry."""
    home: Path = sandbox["home"]
    dl = home / "Downloads"
    dl.mkdir(parents=True, exist_ok=True)
    (dl / "sample_a.bin").write_bytes(b"A" * 4096)
    (dl / "sample_b.bin").write_bytes(b"A" * 4096)

    app_inst = create_app(home_dir=home, data_dir=sandbox["data"], app_dirs=[sandbox["apps"]])
    unauth_client = TestClient(app_inst, base_url="http://127.0.0.1")
    assert unauth_client.get("/api/scan/progress?scan_id=s1").status_code == 401

    client = _authed_client(app_inst)
    assert client.get("/api/scan/progress?scan_id=bad$id!").status_code == 400

    missing = client.get("/api/scan/progress?scan_id=never_ran_1").json()
    assert missing["found"] is False and missing["done"] is True

    r_space = client.get("/api/scan/space?path=~&min_large_mb=1&scan_id=prog_space_1")
    assert r_space.status_code == 200
    p_space = client.get("/api/scan/progress?scan_id=prog_space_1").json()
    assert p_space["found"] is True and p_space["done"] is True
    assert p_space["files_scanned"] >= 2 and p_space["bytes_scanned"] >= 8192

    r_dup = client.post("/api/scan/duplicates?scan_id=prog_dup_1", json={"path": "~/Downloads", "min_size_kb": 1})
    assert r_dup.status_code == 200
    p_dup = client.get("/api/scan/progress?scan_id=prog_dup_1").json()
    assert p_dup["found"] is True and p_dup["done"] is True and p_dup["files_scanned"] >= 2

    r_apps = client.get("/api/scan/apps?scan_id=prog_apps_1")
    assert r_apps.status_code == 200
    p_apps = client.get("/api/scan/progress?scan_id=prog_apps_1").json()
    assert p_apps["found"] is True and p_apps["done"] is True


def test_stage5_concurrent_space_scan_hardlink_dedup_and_cancel(sandbox):
    """[Tier-2] 4-thread concurrent Space Lens deduplicates cross-subdir hardlinks and stops cleanly on cancel."""
    import threading
    from backend.safety_guard import get_file_disk_usage
    from backend.scanner_space import ScanCancelledError, SpaceScanner

    home: Path = sandbox["home"]
    for child in list(home.iterdir()):
        if child.is_dir():
            for sub in list(child.rglob("*")):
                if sub.is_file() or sub.is_symlink():
                    sub.unlink(missing_ok=True)
    dir_a = home / "AlphaDir"
    dir_b = home / "BetaDir"
    dir_c = home / "GammaDir"
    for d in (dir_a, dir_b, dir_c):
        d.mkdir(parents=True, exist_ok=True)

    f_orig = dir_a / "shared_blob.bin"
    f_orig.write_bytes(b"Z" * 131072)
    f_link = dir_b / "shared_blob_hardlink.bin"
    os.link(f_orig, f_link)
    f_unique = dir_c / "unique_blob.bin"
    f_unique.write_bytes(b"U" * 65536)

    expected_phys = get_file_disk_usage(f_orig.stat())[0] + get_file_disk_usage(f_unique.stat())[0]
    scanner = SpaceScanner(guard=sandbox["guard"])
    seen_progress = []
    res = scanner.scan_space_lens(
        target_dir="~",
        min_large_mb=1,
        progress_cb=lambda phase, item, files, byt: seen_progress.append((phase, item, files, byt)),
    )
    assert res.total_size_bytes == expected_phys
    assert len(seen_progress) >= 2

    cancel_ev = threading.Event()
    cancel_ev.set()
    with pytest.raises(ScanCancelledError):
        scanner.scan_space_lens(target_dir="~", cancel_event=cancel_ev)


def test_stage5_pinned_tilde_anchoring_and_dead_ui_cleanup(sandbox):
    """[P1-5 / P0-1 / P2-3] validate_pinned_space_dir anchors `~` to custom home_dir; dead CSS/JS removed."""
    guard: SafetyGuard = sandbox["guard"]
    (sandbox["home"] / "Projects").mkdir(parents=True, exist_ok=True)
    ok, real_proj = guard.validate_pinned_space_dir("~/Projects")
    assert ok is True
    assert real_proj == os.path.realpath(sandbox["home"] / "Projects")

    app_inst = create_app(home_dir=sandbox["home"], data_dir=sandbox["data"], app_dirs=[sandbox["apps"]])
    client = _authed_client(app_inst)
    put_res = client.put("/api/preferences", json={"pinned_space_dirs": ["~/Projects"]})
    assert put_res.status_code == 200
    assert any(p == real_proj for p in put_res.json()["pinned_space_dirs"])

    css_src = (ROOT_DIR / "frontend" / "css" / "style.css").read_text(encoding="utf-8")
    assert ".card.has-open-popover" in css_src
    for dead_tok in (
        ".smart-action-bar",
        ".btn-hero",
        ".input-row",
        ".cleanup-scope-pills",
        ".cleanup-scope-pill",
        ".tool-btn",
        ".space-nav-group",
        ".chat-cleaner-card",
        ".chat-cleaner-summary",
        "@keyframes " + "mac" + "safe" + "-pulse",
    ):
        assert dead_tok not in css_src, f"Dead CSS token still present: {dead_tok}"

    app_src = _read_frontend_app_js()
    for sym in ("has-open-popover", "closeBentoInfoPopovers", "cleanupExpandedPaths", "cleanupReadonlyOpen", "getScanProgress"):
        assert sym in app_src


def test_batch1_cloud_placeholder_and_dataless_skip(sandbox, monkeypatch):
    """[P0-1] SF_DATALESS & .icloud placeholders never hydrate and are excluded cleanly."""
    from types import SimpleNamespace
    import backend.scanner_space as ss_mod

    # 1. SF_DATALESS and UF_COMPRESSED must not be mislabeled is_sparse
    st_dataless = SimpleNamespace(st_size=4 * 1024 * 1024, st_blocks=0, st_flags=0x40000000)
    assert get_file_disk_usage(st_dataless) == (0, 4 * 1024 * 1024, False)
    st_comp = SimpleNamespace(st_size=4 * 1024 * 1024, st_blocks=2048, st_flags=0x00000020)
    assert get_file_disk_usage(st_comp)[2] is False

    home: Path = sandbox["home"]
    dl = home / "Downloads"
    dl.mkdir(parents=True, exist_ok=True)
    # Two identical .icloud stubs (same size -> would collide & open if not skipped)
    (dl / ".photo1.png.icloud").write_bytes(b"C" * 4096)
    (dl / ".photo2.png.icloud").write_bytes(b"C" * 4096)
    # Two regular files flagged SF_DATALESS via monkeypatched _is_cloud_placeholder check
    dl1 = dl / "cloud_only_a.png"
    dl2 = dl / "cloud_only_b.png"
    dl1.write_bytes(b"X" * 4096)
    dl2.write_bytes(b"X" * 4096)

    orig_open_calls: list[str] = []
    real_head_tail = ss_mod._sha256_head_tail

    def spy_head_tail(fp: Path, sz: int) -> str:
        orig_open_calls.append(str(fp))
        return real_head_tail(fp, sz)

    monkeypatch.setattr(ss_mod, "_sha256_head_tail", spy_head_tail)

    orig_is_cloud = ss_mod._is_cloud_placeholder

    def fake_is_cloud(name: str, st=None) -> bool:
        return orig_is_cloud(name, st) or name.startswith("cloud_only_")

    monkeypatch.setattr(ss_mod, "_is_cloud_placeholder", fake_is_cloud)

    scanner = SpaceScanner(guard=sandbox["guard"])
    dup_res = scanner.scan_duplicates(target_dir="~/Downloads", min_size_kb=1)
    assert dup_res.total_groups == 0
    assert dup_res.funnel["skipped_cloud_placeholders"] == 4
    assert orig_open_calls == []

    sim_res = scanner.scan_similar_images(target_dir="~/Downloads", min_size_kb=1)
    assert sim_res.total_groups == 0
    assert sim_res.skipped_cloud_count == 2


def test_batch1_cross_mount_st_dev_isolation(sandbox, monkeypatch):
    """[P0-2] Traversals stop at st_dev mount boundaries."""
    from backend.safety_guard import get_path_size_bytes

    home: Path = sandbox["home"]
    keep_dir = home / "KeepMount"
    ext_dir = home / "ExternalMount"
    keep_dir.mkdir(parents=True, exist_ok=True)
    ext_dir.mkdir(parents=True, exist_ok=True)
    (keep_dir / "local.bin").write_bytes(b"L" * 8192)
    (ext_dir / "remote_a.bin").write_bytes(b"R" * 16384)
    (ext_dir / "remote_b.bin").write_bytes(b"R" * 16384)

    root_dev = int(os.lstat(home).st_dev)
    ext_real = os.path.realpath(ext_dir)
    real_os_stat = os.stat

    class _FakeStat:
        def __init__(self, inner, fake_dev: int) -> None:
            self._inner = inner
            self.st_dev = fake_dev

        def __getattr__(self, item):
            return getattr(self._inner, item)

    orig_scandir = os.scandir

    class _WrappedEntry:
        def __init__(self, inner) -> None:
            self._inner = inner

        def __getattr__(self, item):
            return getattr(self._inner, item)

        def stat(self, *, follow_symlinks=True):
            st = self._inner.stat(follow_symlinks=follow_symlinks)
            if os.path.realpath(self._inner.path).startswith(ext_real):
                return _FakeStat(st, root_dev + 99)
            return st

    class _WrappedScandir:
        def __init__(self, path) -> None:
            self._ctx = orig_scandir(path)

        def __enter__(self):
            return [_WrappedEntry(e) for e in self._ctx.__enter__()]

        def __exit__(self, *args):
            return self._ctx.__exit__(*args)

    monkeypatch.setattr(os, "scandir", lambda p: _WrappedScandir(p))

    expected_local = get_file_disk_usage(real_os_stat(keep_dir / "local.bin"))[0]
    scanner = SpaceScanner(guard=sandbox["guard"])
    lens = scanner.scan_space_lens(target_dir="~", min_large_mb=1)
    top_names = {e.name for e in lens.top_entries}
    assert "KeepMount" in top_names
    assert "ExternalMount" not in top_names
    assert get_path_size_bytes(home) >= expected_local

    dup = scanner.scan_duplicates(target_dir="~", min_size_kb=1)
    assert all("ExternalMount" not in f.path for g in dup.groups for f in g.files)


def test_batch1_storage_and_sysinfo_resilience(sandbox):
    """[P0-5 / P1-4] Non-UTF-8 corrupt JSON & malformed entries never trigger HTTP 500."""
    storage: StorageManager = sandbox["storage"]
    storage.preferences_file.write_bytes(b"\xff\xfe\x00\x80corrupt")
    storage.exclusions_file.write_bytes(b"\xff\xfe\x00\x80corrupt")

    prefs = storage.get_preferences()
    assert prefs["theme_mode"] == "dark"
    assert storage.get_exclusions() == []

    # Valid JSON containing null/primitive list items & non-numeric metrics
    storage.exclusions_file.write_text('[null, 123, {"path": "~/foo"}]', encoding="utf-8")
    assert len(storage.get_exclusion_real_paths()) == 1

    storage.trends_file.write_text(
        '[{"date":"2026-12-01","used_bytes":"bad","top_dirs":{"Downloads":"oops"}},'
        '{"date":"2026-12-02","used_bytes":1000,"top_dirs":{"Downloads":500}}]',
        encoding="utf-8",
    )
    trend = storage.summarize_space_trend()
    assert trend["has_comparison"] is True and trend["delta_bytes"] == 1000

    storage.history_file.write_text('[null, {"receipt_id":"r1","reclaimed_bytes":"nan","items":[]}]', encoding="utf-8")
    app_inst = create_app(home_dir=sandbox["home"], data_dir=sandbox["data"], app_dirs=[sandbox["apps"]])
    client = _authed_client(app_inst)
    assert client.get("/api/overview").status_code == 200
    assert client.get("/api/preferences").status_code == 200


def test_batch1_scan_progress_cold_start_precancel_and_identity(sandbox, monkeypatch):
    """[P0-4 / P1-2] found=False contract, pre-cancel tombstone, and eviction of finished entries."""
    app_inst = create_app(home_dir=sandbox["home"], data_dir=sandbox["data"], app_dirs=[sandbox["apps"]])
    client = _authed_client(app_inst)

    # Unstarted scan -> found=False, done=True
    p0 = client.get("/api/scan/progress?scan_id=not_yet_started").json()
    assert p0["found"] is False and p0["done"] is True

    # Pre-cancel arrives BEFORE scan registers -> scan immediately aborts with 409
    assert client.post("/api/scan/cancel?scan_id=pre_abort_1").status_code == 200
    r_pre = client.get("/api/scan/space?path=~&min_large_mb=1&scan_id=pre_abort_1")
    assert r_pre.status_code == 409

    # Eviction prefers done=True entries when exceeding 32 capacity
    with app_inst.state.progress_lock:
        app_inst.state.scan_progress["active_stay"] = {
            "scan_id": "active_stay",
            "phase": "running",
            "current_item": "",
            "files_scanned": 5,
            "bytes_scanned": 1024,
            "bytes_human": "1.00 KB",
            "done": False,
            "found": True,
            "updated_at": 1.0,
        }
    for i in range(34):
        client.get(f"/api/scan/space?path=~&min_large_mb=1&scan_id=quick_{i}")
    p_stay = client.get("/api/scan/progress?scan_id=active_stay").json()
    assert p_stay["found"] is True and p_stay["done"] is False


def test_batch1_space_pool_exception_and_deterministic_hardlinks(sandbox, monkeypatch):
    """[P1-1] Pool error cancels sibling workers cleanly; hardlink attribution is deterministic."""
    home: Path = sandbox["home"]
    for child in list(home.iterdir()):
        if child.is_dir():
            for sub in list(child.rglob("*")):
                if sub.is_file() or sub.is_symlink():
                    sub.unlink(missing_ok=True)

    dir_a = home / "AlphaDir"
    dir_b = home / "BetaDir"
    dir_a.mkdir(parents=True, exist_ok=True)
    dir_b.mkdir(parents=True, exist_ok=True)
    orig = dir_a / "blob.bin"
    orig.write_bytes(b"H" * 131072)
    os.link(orig, dir_b / "blob_link.bin")
    (dir_b / "other.bin").write_bytes(b"O" * 32768)

    scanner = SpaceScanner(guard=sandbox["guard"])
    r1 = scanner.scan_space_lens(target_dir="~", min_large_mb=1)
    r2 = scanner.scan_space_lens(target_dir="~", min_large_mb=1)
    m1 = {e.name: e.size_bytes for e in r1.top_entries}
    m2 = {e.name: e.size_bytes for e in r2.top_entries}
    assert m1 == m2
    assert m1["AlphaDir"] == get_file_disk_usage(orig.stat())[0]
    assert m1["BetaDir"] == get_file_disk_usage((dir_b / "other.bin").stat())[0]

    # Worker non-cancellation exception propagates immediately and marks cancel_event
    import threading

    cancel_ev = threading.Event()
    real_validate = sandbox["guard"].validate_for_scan

    def boom_validate(p, scope="manual_space"):
        if "AlphaDir" in str(p):
            raise RuntimeError("injected worker boom")
        return real_validate(p, scope=scope)

    monkeypatch.setattr(sandbox["guard"], "validate_for_scan", boom_validate)
    (dir_a / "huge.bin").write_bytes(b"M" * (2 * 1024 * 1024))
    with pytest.raises(RuntimeError, match="injected worker boom"):
        scanner.scan_space_lens(target_dir="~", min_large_mb=1, cancel_event=cancel_ev)
    assert cancel_ev.is_set() is True


def test_batch1_trash_fda_notice_desktop_port_and_escaping(sandbox, monkeypatch):
    """[P0-3 / P0-6 / P1-5] Trash FDA notice, dead uvicorn fast-fail, and escapeHtml \\r handling."""
    guard: SafetyGuard = sandbox["guard"]
    home: Path = sandbox["home"]
    (home / ".Trash").mkdir(parents=True, exist_ok=True)

    # 1. inspect_trash_top_items sets needs_fda=True on PermissionError
    real_scandir = os.scandir

    def perm_trash_scandir(p):
        if os.path.realpath(p) == os.path.realpath(home / ".Trash"):
            raise PermissionError("TCC denied")
        return real_scandir(p)

    monkeypatch.setattr(os, "scandir", perm_trash_scandir)
    insp = guard.inspect_trash_top_items()
    assert insp["needs_fda"] is True and insp["total_count"] == 0

    # 2. safe_trash marks restore_available=False & needs_fda=True when ~/.Trash listdir hits PermissionError
    target = home / "Library" / "Logs" / "tcc_test.log"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text("hello", encoding="utf-8")
    real_listdir = os.listdir

    def perm_listdir(p):
        if os.path.realpath(p) == os.path.realpath(home / ".Trash"):
            raise PermissionError("TCC denied")
        return real_listdir(p)

    monkeypatch.setattr(os, "listdir", perm_listdir)
    res = guard.safe_trash([str(target)], scope="auto_cleanup")
    assert res.trashed_count == 1
    assert res.results[0].restore_available is False
    assert res.results[0].needs_fda is True

    # 3. desktop_app.wait_for_server exits quickly when server thread dies
    import threading
    import desktop_app

    dead_t = threading.Thread(target=lambda: None)
    dead_t.start()
    dead_t.join()
    t0 = time.monotonic()
    assert desktop_app.wait_for_server(1, timeout=10.0, server_thread=dead_t) is False
    assert (time.monotonic() - t0) < 1.0

    # 4. Frontend escapeHtml handles \r (Icon\r), cmdk z-index >= 120, and progress found===true check
    charts_js = (ROOT_DIR / "frontend" / "js" / "charts.js").read_text(encoding="utf-8")
    assert '.replace(/\\r/g, "&#13;")' in charts_js
    css_src = (ROOT_DIR / "frontend" / "css" / "style.css").read_text(encoding="utf-8")
    m_cmdk = re.search(r"\.cmdk-backdrop\s*\{[^}]*z-index:\s*(\d+)", css_src)
    assert m_cmdk and int(m_cmdk.group(1)) >= 120
    app_src = _read_frontend_app_js()
    assert "p && p.found === true && p.done === true" in app_src
    assert "escapeHtml(formatFriendlyTime(" in app_src
    assert "function isTrashInProgress()" in app_src


def test_batch2_chat_8_apps_iron_law_and_installed_only(sandbox):
    """[Batch 2] Registry-driven 8-app chat cleaner returns ONLY installed apps and hard-locks all chat DBs/tokens."""
    from backend.scanner_chat import ChatAppScanner

    guard: SafetyGuard = sandbox["guard"]
    home: Path = sandbox["home"]
    old_ts = time.time() - 45 * 86400

    # 1. WeCom
    wecom_root = home / "Library" / "Containers" / "com.tencent.WeWorkMac" / "Data"
    wecom_cache = wecom_root / "Library" / "Caches" / "img.bin"
    wecom_db = wecom_root / "Documents" / "Profiles" / "prof1" / "Database" / "wecom.db"
    wecom_state = wecom_root / "Documents" / "Profiles" / "prof1" / "storage" / "root-state.json"
    wecom_old_file = wecom_root / "Documents" / "Profiles" / "prof1" / "File" / "report.pdf"

    # 2. DingTalk
    dt_root = home / "Library" / "Application Support" / "DingTalkMac"
    dt_cache = dt_root / "Cache" / "c.bin"
    dt_db = dt_root / "Database" / "msg.db"
    dt_cfg = dt_root / "settings.json"
    dt_old_img = dt_root / "Documents" / "u1" / "Image" / "design.png"

    # 3. QQ (NTQQ)
    qq_root = home / "Library" / "Containers" / "com.tencent.qq" / "Data"
    qq_cache = qq_root / "Library" / "Caches" / "c.bin"
    qq_nt_temp = qq_root / "Library" / "Application Support" / "QQ" / "nt_qq_123" / "nt_temp" / "t.tmp"
    qq_nt_db = qq_root / "Library" / "Application Support" / "QQ" / "nt_qq_123" / "nt_db" / "nt_msg.db"
    qq_old_vid = qq_root / "Library" / "Application Support" / "QQ" / "nt_qq_123" / "nt_data" / "Video" / "clip.mp4"

    # 4. Telegram (Native + Desktop)
    tg_cache = home / "Library" / "Caches" / "ru.keepcoder.Telegram" / "thumb.bin"
    tg_native_db = home / "Library" / "Group Containers" / "6N38VWS5BX.ru.keepcoder.Telegram" / "account-1" / "postbox" / "db" / "db_sqlite"
    tg_native_media = home / "Library" / "Group Containers" / "6N38VWS5BX.ru.keepcoder.Telegram" / "account-1" / "postbox" / "media" / "old_photo.jpg"
    tg_desk_cache = home / "Library" / "Application Support" / "Telegram Desktop" / "tdata" / "user_data" / "media_cache" / "m.bin"
    tg_desk_key = home / "Library" / "Application Support" / "Telegram Desktop" / "tdata" / "key_datas"

    # 5. Slack
    slack_root = home / "Library" / "Application Support" / "Slack"
    slack_cache = slack_root / "Code Cache" / "js.bin"
    slack_ldb = slack_root / "Local Storage" / "leveldb" / "000003.ldb"
    slack_cookies = slack_root / "Cookies"

    # 6. Discord
    dc_root = home / "Library" / "Application Support" / "discord"
    dc_cache = dc_root / "Cache" / "img.bin"
    dc_crash = dc_root / "Crashpad" / "completed" / "dump.dmp"
    dc_ldb = dc_root / "Local Storage" / "leveldb" / "000005.ldb"

    for f_path, sz in (
        (wecom_cache, 8192),
        (wecom_db, 4096),
        (wecom_state, 1024),
        (wecom_old_file, 2 * 1024 * 1024),
        (dt_cache, 8192),
        (dt_db, 4096),
        (dt_cfg, 1024),
        (dt_old_img, 1500 * 1024),
        (qq_cache, 8192),
        (qq_nt_temp, 16384),
        (qq_nt_db, 4096),
        (qq_old_vid, 2 * 1024 * 1024),
        (tg_cache, 8192),
        (tg_native_db, 4096),
        (tg_native_media, 2 * 1024 * 1024),
        (tg_desk_cache, 16384),
        (tg_desk_key, 2048),
        (slack_cache, 8192),
        (slack_ldb, 4096),
        (slack_cookies, 2048),
        (dc_cache, 8192),
        (dc_crash, 8192),
        (dc_ldb, 4096),
    ):
        f_path.parent.mkdir(parents=True, exist_ok=True)
        f_path.write_bytes(b"C" * sz)

    for old_f in (wecom_old_file, dt_old_img, qq_old_vid, tg_native_media):
        os.utime(old_f, (old_ts, old_ts))

    # Iron-law check across ALL scopes for DB/token/state paths
    for prot in (wecom_db, wecom_state, dt_db, dt_cfg, qq_nt_db, tg_native_db, tg_desk_key, slack_ldb, slack_cookies, dc_ldb):
        for sc in ("chat_cleanup", "auto_cleanup", "manual_space", "leftover_cleanup"):
            assert guard.validate_for_scan(str(prot), scope=sc).allowed is False, f"Expected iron-law block: {prot} ({sc})"

    scan_res = ChatAppScanner(guard=guard).scan_chat_apps()
    installed_ids = {a.app_id for a in scan_res.apps}
    # WeChat & Feishu not created in this sandbox -> must NOT appear in installed apps list
    assert installed_ids == {"wecom", "dingtalk", "qq", "telegram", "slack", "discord"}
    assert len(scan_res.supported_apps) == 8

    all_scanned_paths = {it.path for a in scan_res.apps for it in a.items}
    for expected_path in (wecom_cache.parent, wecom_old_file, dt_cache.parent, dt_old_img, qq_nt_temp.parent, qq_old_vid, tg_native_media, tg_desk_cache.parent.parent, slack_cache.parent, dc_cache.parent, dc_crash.parent):
        assert os.path.realpath(expected_path) in all_scanned_paths, f"Missing expected chat item: {expected_path}"
    for forbidden_path in (wecom_db, wecom_state, dt_db, dt_cfg, qq_nt_db, tg_native_db, tg_desk_key, slack_ldb, slack_cookies, dc_ldb):
        assert os.path.realpath(forbidden_path) not in all_scanned_paths

    # Verify chat_cleanup protection is independent of proxy checks
    assert guard.is_proxy_protected(os.path.realpath(wecom_cache.parent), scope="chat_cleanup") is None


def test_batch2_mainstream_proxy_vpn_surge_xt_and_dynamic_lock(sandbox, monkeypatch):
    """[Batch 2] Mainstream VPN/proxy protection, Surge XT ambiguity safety, and dynamic proxy lock."""
    guard: SafetyGuard = sandbox["guard"]
    home: Path = sandbox["home"]
    apps: Path = sandbox["apps"]
    la_dir = home / "Library" / "LaunchAgents"
    la_dir.mkdir(parents=True, exist_ok=True)

    # 1. Mainstream proxies + VPNs + ~/.config/<prefix>* protected across all scopes
    mainstream_samples = [
        home / ".config" / "mihomo-alpha" / "config.yaml",
        home / ".config" / "sing-box" / "config.json",
        home / "Library" / "Application Support" / "FlClash" / "profiles" / "sub.yaml",
        home / "Library" / "Application Support" / "Hiddify" / "app.json",
        home / "Library" / "Application Support" / "Karing" / "core.json",
        home / "Library" / "Containers" / "com.wireguard.macos" / "Data" / "wg0.conf",
        home / "Library" / "Application Support" / "OpenVPN Connect" / "config.ovpn",
        home / "Library" / "Application Support" / "Mullvad VPN" / "settings.json",
        home / "Library" / "Application Support" / "ProtonVPN" / "state.plist",
        home / "Library" / "Application Support" / "Cloudflare WARP" / "conf.json",
        home / "Library" / "Application Support" / "Surge" / "Surge.conf",
        home / "Library" / "Application Support" / "com.nssurge.surge-mac" / "profile.conf",
    ]
    for p in mainstream_samples:
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text("protected-proxy-vpn", encoding="utf-8")

    for sc in ("auto_cleanup", "leftover_cleanup", "manual_space"):
        tr = guard.safe_trash([str(p) for p in mainstream_samples], scope=sc)
        assert tr.trashed_count == 0
        assert tr.blocked_count == len(mainstream_samples)

    # 2. Ambiguity fix: Surge.app & Stash.app protected; Surge XT & Balloon NOT false-matched
    surge_app = _make_fake_app(apps / "Surge.app", "com.nssurge.surge-mac", "Surge")
    surge_xt_app = _make_fake_app(apps / "Surge XT.app", "com.example.surgext", "Surge XT")
    stash_app = _make_fake_app(apps / "Stash.app", "ws.stash.app.mac", "Stash")
    balloon_app = _make_fake_app(apps / "Balloon.app", "com.example.balloon", "Balloon")
    assert guard.is_protected_app_bundle(str(surge_app), os.path.realpath(surge_app)) is not None
    assert guard.is_protected_app_bundle(str(stash_app), os.path.realpath(stash_app)) is not None
    assert guard.is_protected_app_bundle(str(surge_xt_app), os.path.realpath(surge_xt_app)) is None
    assert guard.is_protected_app_bundle(str(balloon_app), os.path.realpath(balloon_app)) is None

    surge_xt_cache = home / "Library" / "Application Support" / "Surge XT" / "cache.bin"
    surge_xt_cache.parent.mkdir(parents=True, exist_ok=True)
    surge_xt_cache.write_bytes(b"X" * 1024)
    assert guard.is_proxy_protected(os.path.realpath(surge_xt_cache), scope="auto_cleanup") is None

    # 3. Safe leaf extraction rejects broad roots
    assert guard._extract_safe_proxy_config_dir(str(home)) is None
    assert guard._extract_safe_proxy_config_dir(str(home / "Library")) is None
    assert guard._extract_safe_proxy_config_dir(str(home / "Library" / "Application Support")) is None
    assert guard._extract_safe_proxy_config_dir(str(home / "Library" / "Application Support" / "Google")) is None
    cfg_dir = home / ".config" / "clash-verge-rev"
    cfg_dir.mkdir(parents=True, exist_ok=True)
    assert guard._extract_safe_proxy_config_dir(str(cfg_dir / "config.yaml")) == os.path.realpath(cfg_dir)

    # 4. Dynamic proxy lock (mocked active scutil/lsof/.appex result) protects unknown client
    dyn_dir = home / "Library" / "Application Support" / "MyCustomVPN"
    dyn_cfg = dyn_dir / "sub.dat"
    dyn_cfg.parent.mkdir(parents=True, exist_ok=True)
    dyn_cfg.write_bytes(b"D" * 1024)
    dyn_app = _make_fake_app(apps / "MyCustomVPN.app", "com.custom.myvpn", "MyCustomVPN")
    dyn_plist = la_dir / "com.custom.myvpn.helper.plist"
    with dyn_plist.open("wb") as f:
        plistlib.dump({"Label": "com.custom.myvpn.helper", "RunAtLoad": True}, f)

    monkeypatch.setattr(
        guard,
        "_collect_dynamic_proxy_lock",
        lambda: {
            "process_names": frozenset({"customproxyd"}),
            "bundle_ids": frozenset({"com.custom.myvpn"}),
            "config_dirs": frozenset({os.path.realpath(dyn_dir)}),
        },
    )
    guard._dynamic_proxy_lock_ts = 0.0
    assert guard.is_protected_from_quit(bundle_id="com.custom.myvpn", app_name="CustomProxyD") is not None
    assert guard.is_protected_launch_agent(os.path.realpath(dyn_plist)) is not None
    assert guard.is_protected_app_bundle(str(dyn_app), os.path.realpath(dyn_app)) is not None
    assert guard.is_proxy_protected(os.path.realpath(dyn_cfg), scope="auto_cleanup") is not None


def test_batch2_privacy_desensitization_static_gate():
    """[Batch 2] Ensure zero personal usernames, personal apps, or hardcoded proxy brand strings remain in source/docs/tests."""
    forbidden = (
        ("ik" + "uuu").lower(),
        ("翻" + "墙").lower(),
        ("机场" + "官网").lower(),
        ("Tao 的 " + "iPhone").lower(),
        ("Video" + "Deconstructor").lower(),
        ("content-" + "studio").lower(),
        ("3.11.15" + "_4").lower(),
        ("com.antigravity" + ".hans.daemon").lower(),
    )
    scan_targets: list[Path] = []
    for rel in ("backend", "frontend/js", "frontend/css", "frontend/index.html", "tests", "README.md", "desktop_app.py", "start.command"):
        p = ROOT_DIR / rel
        if p.is_file():
            scan_targets.append(p)
        elif p.is_dir():
            for child in p.rglob("*"):
                if child.is_file() and child.suffix.lower() in (".py", ".js", ".css", ".html", ".md"):
                    scan_targets.append(child)

    hits: list[str] = []
    for fpath in scan_targets:
        text_low = fpath.read_text(encoding="utf-8", errors="ignore").lower()
        for tok in forbidden:
            if tok in text_low:
                hits.append(f"{fpath.relative_to(ROOT_DIR)}:{tok}")
    assert hits == [], f"Found forbidden privacy/brand leak(s): {hits}"


def test_batch3_klear_rebrand_assets_and_precision_self_lock(sandbox):
    """[Batch 3] Verify 5x 512x512 RGBA transparent emblems (<1.5MB), Klear icons, precision self-lock, and zero old brand refs."""
    from PIL import Image

    emblem_dir = ROOT_DIR / "frontend" / "assets" / "emblems"
    expected_keys = ("overview", "cleanup", "space", "apps", "network")
    total_bytes = 0
    for key in expected_keys:
        p = emblem_dir / f"{key}.png"
        assert p.is_file(), f"Missing emblem PNG: {p}"
        total_bytes += p.stat().st_size
        im = Image.open(p).convert("RGBA")
        assert im.size == (512, 512), f"{p} expected 512x512, got {im.size}"
        for cx, cy in ((0, 0), (511, 0), (0, 511), (511, 511)):
            assert im.getpixel((cx, cy))[3] == 0, f"{p} corner {(cx, cy)} must have alpha=0"
    assert total_bytes <= 1_572_864, f"5 emblems total size {total_bytes} exceeds 1.5MB"

    klear_png = ROOT_DIR / "assets" / "Klear.png"
    klear_icns = ROOT_DIR / "assets" / "Klear.icns"
    brand_png = ROOT_DIR / "frontend" / "assets" / "klear_brand.png"
    assert klear_png.is_file() and klear_icns.is_file() and klear_icns.stat().st_size > 10_000
    assert brand_png.is_file()
    with Image.open(klear_png).convert("RGBA") as ik:
        assert ik.size == (1024, 1024)
        assert ik.getpixel((0, 0))[3] == 0 and ik.getpixel((1023, 1023))[3] == 0
    with Image.open(brand_png).convert("RGBA") as ib:
        assert ib.size == (128, 128)
        assert ib.getpixel((0, 0))[3] == 0 and ib.getpixel((127, 127))[3] == 0

    old_brand = "Mac" + "Safe" + "Kit"
    for obsolete in (
        ROOT_DIR / "frontend" / "assets" / "klear_icon_raw.png",
        ROOT_DIR / "assets" / f"{old_brand}.icns",
        ROOT_DIR / "assets" / f"{old_brand}.png",
        ROOT_DIR / f"{old_brand}.spec",
    ):
        assert not obsolete.exists(), f"Obsolete file should be removed: {obsolete}"

    # /api/ui/emblems endpoint returns all 5 keys
    client = _authed_client(create_app(home_dir=sandbox["home"], data_dir=sandbox["data"], app_dirs=[sandbox["apps"]]))
    resp = client.get("/api/ui/emblems")
    assert resp.status_code == 200
    assert set(resp.json()["available"]) == set(expected_keys)

    # Precision self-protection: Klear protected, unrelated KlearView NOT false-matched
    guard: SafetyGuard = sandbox["guard"]
    apps: Path = sandbox["apps"]
    home: Path = sandbox["home"]
    klear_app = _make_fake_app(apps / "Klear.app", "com.klear.app", "Klear")
    klearview_app = _make_fake_app(apps / "KlearView.app", "com.example.klearview", "KlearView")
    assert guard.is_protected_app_bundle(str(klear_app), os.path.realpath(klear_app)) is not None
    assert guard.is_protected_app_bundle(str(klearview_app), os.path.realpath(klearview_app)) is None
    assert guard.is_protected_from_quit(bundle_id="com.klear.app", app_name="Klear") is not None
    assert guard.is_protected_from_quit(bundle_id="com.example.klearview", app_name="KlearView") is None

    klear_cache = home / "Library" / "Caches" / "Klear" / "app_icons"
    other_cache = home / "Library" / "Caches" / "KlearView" / "tmp"
    klear_cache.mkdir(parents=True, exist_ok=True)
    other_cache.mkdir(parents=True, exist_ok=True)
    (klear_cache / "icon.png").write_bytes(b"K" * 2048)
    (other_cache / "cache.bin").write_bytes(b"V" * 2048)
    scan_res = CleanupScanner(guard=guard).scan_all()
    scanned_paths = {it.path for it in scan_res.items}
    assert os.path.realpath(home / "Library" / "Caches" / "Klear") not in scanned_paths
    assert os.path.realpath(home / "Library" / "Caches" / "KlearView") in scanned_paths

    # Static gate: zero old brand identifiers in codebase or tests
    forbidden_tok = "mac" + "safe"
    scan_targets: list[Path] = []
    for rel in ("backend", "frontend", "scripts", "tests", "desktop_app.py", "start.command", "build_app.sh"):
        p = ROOT_DIR / rel
        if p.is_file():
            scan_targets.append(p)
        elif p.is_dir():
            for child in p.rglob("*"):
                if child.is_file() and child.suffix.lower() in (".py", ".js", ".css", ".html", ".sh"):
                    scan_targets.append(child)
    leaks: list[str] = []
    for fp in scan_targets:
        if forbidden_tok in fp.read_text(encoding="utf-8", errors="ignore").lower():
            leaks.append(str(fp.relative_to(ROOT_DIR)))
    assert leaks == [], f"Found legacy brand reference(s): {leaks}"


def test_batch4_opensource_governance_dmg_and_repo_cleanliness():
    """[Batch 4] Verify GPLv3 governance files, cross-machine DMG script, PyObjC deps, valid README image refs, and zero privacy/brand leaks."""
    # 1. Required governance, packaging & CI/CD files
    license_path = ROOT_DIR / "LICENSE"
    assert license_path.is_file() and license_path.stat().st_size >= 30_000
    lic_text = license_path.read_text(encoding="utf-8")
    assert "GNU GENERAL PUBLIC LICENSE" in lic_text and "Version 3, 29 June 2007" in lic_text

    readme_en = ROOT_DIR / "README.md"
    readme_zh = ROOT_DIR / "README.zh-CN.md"
    sec_md = ROOT_DIR / "SECURITY.md"
    contrib_md = ROOT_DIR / "CONTRIBUTING.md"
    for doc in (readme_en, readme_zh, sec_md, contrib_md):
        assert doc.is_file(), f"Missing doc: {doc}"

    en_src = readme_en.read_text(encoding="utf-8")
    zh_src = readme_zh.read_text(encoding="utf-8")
    assert "Clean your Mac clearly — zero permanent deletes, zero sudo, zero background daemons." in en_src
    assert "看得清、删得稳、随时可反悔的 macOS 极简安全清理工具。" in zh_src
    assert "README.zh-CN.md" in en_src and "README.md" in zh_src
    assert "com.apple.quarantine" in en_src and "com.apple.quarantine" in zh_src
    assert "Full Disk Access" in en_src and "完全磁盘访问权限" in zh_src

    version_file = ROOT_DIR / "VERSION"
    assert version_file.is_file()
    expected_version = version_file.read_text(encoding="utf-8").strip().lstrip("v")
    assert expected_version == "1.8.0"

    en_clean = re.sub(r"<!--.*?-->", "", en_src, flags=re.S)
    zh_clean = re.sub(r"<!--.*?-->", "", zh_src, flags=re.S)
    for shot in (
        "docs/screenshots/en-overview-dark.png",
        "docs/screenshots/en-space-lens-dark.png",
        "docs/screenshots/en-ai-models-dark.png",
    ):
        assert shot in en_clean, f"Missing English screenshot ref in README.md: {shot}"
        assert (ROOT_DIR / shot).is_file(), f"Missing screenshot file: {shot}"
    for shot in (
        "docs/screenshots/overview-dark.png",
        "docs/screenshots/space-lens-dark.png",
        "docs/screenshots/cleanup-light.png",
    ):
        assert shot in zh_clean, f"Missing Chinese screenshot ref in README.zh-CN.md: {shot}"
        assert (ROOT_DIR / shot).is_file(), f"Missing screenshot file: {shot}"

    # Verify every local image reference in both READMEs exists on disk
    for md_name, md_text in (("README.md", en_src), ("README.zh-CN.md", zh_src)):
        clean_md = re.sub(r"<!--.*?-->", "", md_text, flags=re.S)
        for img_ref in re.findall(r'<img[^>]+src="([^"]+)"|!\[[^\]]*\]\(([^)]+)\)', clean_md):
            rel_url = img_ref[0] or img_ref[1]
            if rel_url.startswith(("http://", "https://")):
                continue
            assert (ROOT_DIR / rel_url).is_file(), f"Broken local image in {md_name}: {rel_url}"

    # 2. Repo hygiene, PyObjC explicit deps, DMG script & GitHub workflows (Node 24 ready)
    assert (ROOT_DIR / "data" / ".gitkeep").is_file()
    gitignore_src = (ROOT_DIR / ".gitignore").read_text(encoding="utf-8")
    for pattern in ("data/*", "!data/.gitkeep", "*.dmg", "wkwebview_probe.json", "assets_preview.png"):
        assert pattern in gitignore_src

    req_desktop = (ROOT_DIR / "requirements-desktop.txt").read_text(encoding="utf-8")
    for pkg in ("pyobjc-framework-Cocoa", "pyobjc-framework-WebKit", "pyobjc-framework-Quartz"):
        assert pkg in req_desktop

    dmg_script = ROOT_DIR / "scripts" / "build_dmg.sh"
    assert dmg_script.is_file() and os.access(dmg_script, os.X_OK)
    dmg_src = dmg_script.read_text(encoding="utf-8")
    assert "hdiutil create" in dmg_src and "codesign --verify --deep --strict" in dmg_src
    assert 'du -h "$DMG_PATH"' in dmg_src
    build_sh = (ROOT_DIR / "build_app.sh").read_text(encoding="utf-8")
    assert "--dmg" in build_sh and "build_dmg.sh" in build_sh and "VERSION" in build_sh

    ci_yml = (ROOT_DIR / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8")
    rel_yml = (ROOT_DIR / ".github" / "workflows" / "release.yml").read_text(encoding="utf-8")
    assert "pytest -q" in ci_yml and "runs-on: macos-15" in ci_yml
    assert "actions/checkout@v6" in ci_yml and "actions/setup-python@v6" in ci_yml
    assert "actions/setup-node@v6" in ci_yml and 'node-version: "24"' in ci_yml
    assert "os: macos-15\n" in rel_yml and "os: macos-15-intel" in rel_yml and "contents: write" in rel_yml and "SHA256SUMS.txt" in rel_yml
    for action_ref in (
        "actions/checkout@v6",
        "actions/setup-python@v6",
        "actions/setup-node@v6",
        "actions/upload-artifact@v6",
        "actions/download-artifact@v7",
        "softprops/action-gh-release@v3",
    ):
        assert action_ref in rel_yml

    # 3. Repo-wide zero-leak cleanliness gate across all source, scripts, docs, and workflows
    forbidden = (
        ("/Users/" + "t" + "ao").lower(),
        ("@gmail" + ".com").lower(),
        ("dl" + "uci" + "8441@").lower(),
        ("mac" + "safe").lower(),
        ("ik" + "uuu").lower(),
        ("翻" + "墙").lower(),
        ("机场" + "官网").lower(),
    )
    scan_roots = (
        "backend",
        "frontend/js",
        "frontend/css",
        "frontend/index.html",
        "scripts",
        "tests",
        ".github",
        "desktop_app.py",
        "start.command",
        "build_app.sh",
        "README.md",
        "README.zh-CN.md",
        "SECURITY.md",
        "CONTRIBUTING.md",
        "CHANGELOG.md",
        "docs/index.html",
        "LICENSE",
        "VERSION",
        "requirements.txt",
        "requirements-desktop.txt",
        ".gitignore",
    )
    targets: list[Path] = []
    for rel in scan_roots:
        p = ROOT_DIR / rel
        if p.is_file():
            targets.append(p)
        elif p.is_dir():
            for child in p.rglob("*"):
                if child.is_file() and child.suffix.lower() in (".py", ".js", ".css", ".html", ".sh", ".yml", ".yaml", ".md", ".txt"):
                    targets.append(child)

    hits: list[str] = []
    for fp in targets:
        low = fp.read_text(encoding="utf-8", errors="ignore").lower()
        for tok in forbidden:
            if tok in low:
                hits.append(f"{fp.relative_to(ROOT_DIR)}:{tok}")
    assert hits == [], f"Found privacy/brand leak(s): {hits}"


def test_v101_hardening_and_regressions(tmp_path: Path, monkeypatch) -> None:
    """Verify v1.0.1 P0/P1 regressions: global Klear self-lock, Warp terminal non-collision,
    spaced proxy argv parsing, MAS Telegram/Slack/DingTalk chat locks, exclusions mtime cache,
    NEED_FDA trash entry distinction, and single VERSION propagation.
    """
    from fastapi.testclient import TestClient
    from backend.app import create_app
    from backend.network_doctor import NetworkDoctor
    from backend.scanner_chat import ChatAppScanner

    home = tmp_path / "home"
    data = tmp_path / "data"
    apps_dir = home / "Applications"
    home.mkdir(parents=True)
    data.mkdir(parents=True)
    apps_dir.mkdir(parents=True)

    storage = StorageManager(data_dir=data)
    guard = SafetyGuard(home_dir=home, storage=storage, app_dirs=[apps_dir])

    # 1. Global Klear self-lock across ALL scopes, without blocking unrelated files/apps
    klear_app = apps_dir / "Klear.app"
    (klear_app / "Contents").mkdir(parents=True)
    klear_sup = home / "Library" / "Application Support" / "Klear"
    klear_cache = home / "Library" / "Caches" / "Klear"
    klear_plist = home / "Library" / "Preferences" / "com.klear.app.plist"
    klear_sup.mkdir(parents=True)
    klear_cache.mkdir(parents=True)
    klear_plist.parent.mkdir(parents=True, exist_ok=True)
    klear_plist.write_bytes(b"bplist00")
    receipt_json = data / "cleanup_history.json"

    for scope in ("manual_space", "manual_duplicate", "leftover_cleanup", "auto_cleanup", "app_uninstall"):
        for protected_p in (klear_app, klear_sup, klear_cache, klear_plist, receipt_json):
            chk = guard.validate_for_scan(str(protected_p), scope=scope)
            assert chk.allowed is False, f"Expected Klear self path blocked for {scope}: {protected_p}"

    user_note = home / "Downloads" / "klear-notes.txt"
    user_note.parent.mkdir(parents=True, exist_ok=True)
    user_note.write_text("ok", encoding="utf-8")
    unrelated_app = apps_dir / "KlearView.app"
    (unrelated_app / "Contents").mkdir(parents=True)
    assert guard.validate_for_scan(str(user_note), scope="manual_space").allowed is True
    assert guard.validate_for_scan(str(unrelated_app), scope="app_uninstall").allowed is True

    # 2. Warp terminal must NOT be tagged or quit-locked as Cloudflare WARP
    doc = NetworkDoctor(home_dir=home)
    fake_rows = {
        3000: {"pid": 1001, "process": "stable", "port": 3000, "address": "127.0.0.1:3000", "protocol": "TCP", "bind_scope": "仅本机"},
        9091: {"pid": 1002, "process": "warp-svc", "port": 9091, "address": "127.0.0.1:9091", "protocol": "TCP", "bind_scope": "仅本机"},
    }

    class _FakeProc:
        def __init__(self, exe_path: str) -> None:
            self._exe = exe_path

        def exe(self) -> str:
            return self._exe

    def _fake_psutil_proc(pid: int) -> _FakeProc:
        if pid == 1001:
            return _FakeProc("/Applications/Warp.app/Contents/MacOS/stable")
        return _FakeProc("/Library/Application Support/Cloudflare/warp-svc")

    with monkeypatch.context() as mp:
        mp.setattr("backend.network_doctor.psutil.Process", _fake_psutil_proc)
        mp.setattr(
            guard,
            "_read_app_plist_meta",
            lambda b: {"bundle_id": "dev.warp.Warp-Stable", "name": "Warp", "executable": "stable"}
            if "Warp.app" in b
            else {"bundle_id": "", "name": "", "executable": ""},
        )
        enriched = doc.enrich_listening_ports(fake_rows, guard=guard)
    by_pid = {r["pid"]: r for r in enriched}
    assert by_pid[1001]["proxy_tag"] is None
    assert by_pid[1001]["is_protected"] is False
    assert by_pid[1002]["proxy_tag"] == "Cloudflare WARP"
    assert by_pid[1002]["is_protected"] is True

    # 3. Spaced proxy argv parsing (-f, --config=, spaced .app and Application Support dir)
    bundles, cfgs = SafetyGuard._parse_proxy_cmdline_args(
        [
            "/Applications/Clash Verge.app/Contents/MacOS/clash-verge-service",
            "-f",
            str(home / "Library" / "Application Support" / "Clash Verge" / "config.yaml"),
            "--config=" + str(home / ".config" / "mihomo-custom" / "cfg.yaml"),
        ],
        exe_path="/Applications/Mihomo Party.app/Contents/MacOS/mihomo",
    )
    assert "/Applications/Mihomo Party.app" in bundles
    assert "/Applications/Clash Verge.app" in bundles
    assert any("Application Support/Clash Verge/config.yaml" in c for c in cfgs)
    assert any(".config/mihomo-custom/cfg.yaml" in c for c in cfgs)

    # 4. MAS Telegram appstore/account-* scan + DB lock, Slack container lock, DingTalk account lock, multi-root partial FDA
    tg_group = home / "Library" / "Group Containers" / "6N38VWS5BX.ru.keepcoder.Telegram"
    tg_media_dir = tg_group / "appstore" / "account-123" / "postbox" / "media"
    tg_db_dir = tg_group / "appstore" / "account-123" / "postbox" / "db"
    tg_media_dir.mkdir(parents=True)
    tg_db_dir.mkdir(parents=True)
    old_tg_file = tg_media_dir / "old_clip.mp4"
    old_tg_file.write_bytes(b"x" * (1200 * 1024))
    old_ts = time.time() - (35 * 86400)
    os.utime(old_tg_file, (old_ts, old_ts))

    slack_c = home / "Library" / "Containers" / "com.tinyspeck.slackmacgap"
    slack_cache = slack_c / "Data" / "Library" / "Application Support" / "Slack" / "Cache" / "blob"
    slack_prefs = slack_c / "Data" / "Library" / "Preferences"
    slack_cache.parent.mkdir(parents=True)
    slack_cache.write_bytes(b"c" * 2048)
    slack_prefs.mkdir(parents=True)
    ding_acc = home / "Library" / "Application Support" / "DingTalkMac" / "Documents" / "user_123"
    ding_acc.mkdir(parents=True)

    assert guard.validate_for_scan(str(tg_db_dir), scope="chat_cleanup").allowed is False
    assert guard.validate_for_scan(str(old_tg_file), scope="chat_cleanup").allowed is True
    assert guard.validate_for_scan(str(slack_prefs), scope="manual_space").allowed is False
    assert guard.validate_for_scan(str(slack_cache.parent), scope="chat_cleanup").allowed is True
    assert guard.validate_for_scan(str(ding_acc), scope="manual_space").allowed is False

    # Multi-root Slack: blocked container root must NOT block readable Application Support/Slack
    slack_sup_cache = home / "Library" / "Application Support" / "Slack" / "Cache"
    slack_sup_cache.mkdir(parents=True)
    (slack_sup_cache / "data_0").write_bytes(b"z" * 4096)

    def _fake_du(path_obj: Path, cancel_event=None, timeout=3.0):
        rp = str(path_obj)
        if "com.tinyspeck.slackmacgap" in rp:
            return 0, True, False
        return 4096, False, False

    monkeypatch.setattr("backend.scanner_chat._fast_dir_size_bytes", _fake_du)
    chat_scanner = ChatAppScanner(guard=guard)
    chat_res = chat_scanner.scan_chat_apps()
    by_app = {a.app_id: a for a in chat_res.apps}
    assert "telegram" in by_app and any(i.path == os.path.realpath(old_tg_file) for i in by_app["telegram"].items)
    assert "slack" in by_app and by_app["slack"].needs_fda is True
    assert any("Cache" in i.path for i in by_app["slack"].items)

    # 5. Exclusion mtime_ns cache reflects add/remove immediately
    excl_target = home / "Downloads" / "keep_me"
    excl_target.mkdir(parents=True, exist_ok=True)
    assert storage._norm_key(str(excl_target)) not in storage.get_exclusion_norm_paths()
    storage.add_exclusion(str(excl_target), "test")
    assert storage._norm_key(str(excl_target)) in storage.get_exclusion_norm_paths()
    storage.remove_exclusion(str(excl_target))
    assert storage._norm_key(str(excl_target)) not in storage.get_exclusion_norm_paths()

    # 6. is_valid_trash_entry distinguishes PermissionError vs FileNotFoundError
    trash_dir = home / ".Trash"
    trash_dir.mkdir(parents=True)
    sample_trashed = trash_dir / "gone.txt"
    ok_missing, msg_missing = guard.is_valid_trash_entry(str(sample_trashed))
    assert ok_missing is False and not msg_missing.startswith("NEED_FDA:")

    orig_lstat = os.lstat
    target_real = os.path.realpath(str(sample_trashed))

    def _perm_lstat(path_arg, *args, **kwargs):
        if str(path_arg) == target_real or str(path_arg).endswith("/gone.txt"):
            raise PermissionError("Operation not permitted")
        return orig_lstat(path_arg, *args, **kwargs)

    monkeypatch.setattr("backend.safety_guard.os.lstat", _perm_lstat)
    ok_fda, msg_fda = guard.is_valid_trash_entry(str(sample_trashed))
    assert ok_fda is False and msg_fda.startswith("NEED_FDA:")

    # 7. Single VERSION propagation into FastAPI & /api/overview
    tok = "v101-test-token"
    app = create_app(home_dir=home, data_dir=data, app_dirs=[apps_dir], session_token=tok)
    expected_ver = (ROOT_DIR / "VERSION").read_text(encoding="utf-8").strip().lstrip("v")
    assert app.version == expected_ver
    client = TestClient(app)
    resp = client.get("/api/overview", headers={"X-Klear-Token": tok, "Host": "127.0.0.1:18765"})
    assert resp.status_code == 200
    assert resp.json().get("app_version") == expected_ver


def test_v102_safety_perf_and_ui_regressions(tmp_path: Path, monkeypatch) -> None:
    """Verify v1.0.2 P0/P1 fixes: TCC PermissionError no-500 resilience, descendant exclusions,
    _scan_protected_descendants .git/VM/exclusion checks, ~/.cache per-subdir scanning,
    proxy_logs closed-FD cleanup, LaunchAgent restore_available=False, Quartz dHash + HEIC,
    network_doctor NTP drift & per-service bypass merge, and frontend dark-accent/QuickLook contracts.
    """
    from fastapi.testclient import TestClient
    from PIL import Image, ImageDraw
    from backend.app import create_app
    from backend.network_doctor import NetworkDoctor
    from backend.scanner_chat import ChatAppScanner
    from backend.scanner_cleanup import CleanupScanner
    from backend.scanner_space import SIMILAR_IMAGE_EXTS, SpaceScanner, compute_dhash64
    from backend.system_info import _check_full_disk_access, _get_trash_staging_info

    home = tmp_path / "home"
    data = tmp_path / "data"
    apps_dir = home / "Applications"
    home.mkdir(parents=True)
    data.mkdir(parents=True)
    apps_dir.mkdir(parents=True)

    storage = StorageManager(data_dir=data, home_dir=home)
    trashed: list[str] = []
    guard = SafetyGuard(
        home_dir=home,
        storage=storage,
        app_dirs=[apps_dir],
        trash_fn=lambda p: trashed.append(p),
        running_processes_fn=lambda: [(9001, "Clash Verge", "/Applications/Clash Verge.app/Contents/MacOS/Clash Verge")],
        open_files_fn=lambda _p: [],
    )

    # 1. Descendant exclusion blocks files and folders strictly inside excluded dir
    excl_dir = home / "Projects" / "secret_repo"
    excl_child = excl_dir / "big.bin"
    excl_child.parent.mkdir(parents=True)
    excl_child.write_bytes(b"a" * 2048)
    storage.add_exclusion("~/Projects/secret_repo")
    assert guard.validate_for_scan(str(excl_dir), scope="manual_space").allowed is False
    assert guard.validate_for_scan(str(excl_child), scope="manual_space").allowed is False

    # 2. _scan_protected_descendants catches .git, VM disk images, and exclusions past depth 3
    proj = home / "Workspace" / "bundle_dir"
    deep_git = proj / "a" / "b" / "c" / "d" / ".git" / "config"
    deep_git.parent.mkdir(parents=True)
    deep_git.write_text("[core]", encoding="utf-8")
    vm_dir = home / "Workspace" / "vm_holder"
    (vm_dir / "nested").mkdir(parents=True)
    (vm_dir / "nested" / "disk.vmdk").write_bytes(b"vmdk")
    assert guard.validate_for_trash(str(proj), scope="manual_space").allowed is False
    assert guard.validate_for_trash(str(vm_dir), scope="manual_space").allowed is False

    # 3. ~/.cache per-subdir scan: having .cache/uv MUST NOT hide .cache/torch (medium, unchecked)
    uv_dir = home / ".cache" / "uv"
    torch_dir = home / ".cache" / "torch"
    uv_dir.mkdir(parents=True)
    torch_dir.mkdir(parents=True)
    (uv_dir / "wheel.whl").write_bytes(b"w" * 4096)
    (torch_dir / "weights.pt").write_bytes(b"m" * 4096)
    cs = CleanupScanner(guard=guard)
    c_items = cs._scan_dev_ai_caches()
    by_rel = {Path(i.path).name: i for i in c_items}
    assert "uv" in by_rel and "torch" in by_rel
    assert by_rel["torch"].risk_level == "medium" and by_rel["torch"].default_checked is False

    # 4. proxy_logs regular file is trashable when closed FD even if proxy client process is running
    plog = home / "Library" / "Logs" / "Clash Verge" / "service.log"
    plog.parent.mkdir(parents=True, exist_ok=True)
    plog.write_bytes(b"log" * 512)
    old_log_ts = time.time() - (10 * 86400)
    os.utime(plog, (old_log_ts, old_log_ts))
    assert guard.validate_for_trash(str(plog), scope="proxy_log_cleanup").allowed is True

    # 5. TCC PermissionError resilience: no crash in _get_trash_staging_info, _check_full_disk_access, inspect_trash, chat scanner
    (home / ".Trash").mkdir(exist_ok=True)
    (home / "Library" / "Safari").mkdir(parents=True, exist_ok=True)
    (home / "Library" / "Containers" / "com.tencent.xinWeChat" / "Data").mkdir(parents=True, exist_ok=True)

    orig_lstat = os.lstat

    def _tcc_lstat(p_arg, *args, **kwargs):
        s = str(p_arg)
        if s.endswith("/.Trash") or s.endswith("/Safari") or "com.tencent.xinWeChat" in s:
            raise PermissionError(1, "Operation not permitted")
        return orig_lstat(p_arg, *args, **kwargs)

    monkeypatch.setattr("backend.safety_guard.os.lstat", _tcc_lstat)
    trash_stage = _get_trash_staging_info(home)
    assert trash_stage["needs_fda"] is True
    fda_res = _check_full_disk_access(home)
    assert fda_res["full_disk_access"] is False
    insp = guard.inspect_trash_top_items()
    assert insp["needs_fda"] is True and insp["items"] == []
    chat_res = ChatAppScanner(guard=guard).scan_chat_apps()
    assert any(a.app_id == "wechat" and a.needs_fda is True for a in chat_res.apps)
    monkeypatch.undo()

    # 6. LaunchAgent trashed receipt marks restore_available=False consistently
    la_dir = home / "Library" / "LaunchAgents"
    la_dir.mkdir(parents=True)
    la_plist = la_dir / "com.orphaned.helper.plist"
    la_plist.write_text("<plist></plist>", encoding="utf-8")
    fake_trash_root = home / ".Trash"
    fake_trash_root.mkdir(exist_ok=True)
    la_guard = SafetyGuard(
        home_dir=home,
        storage=storage,
        app_dirs=[apps_dir],
        trash_fn=lambda p: shutil.move(p, str(fake_trash_root / Path(p).name)),
        bootout_fn=lambda _p: None,
        open_files_fn=lambda _p: [],
    )
    la_res = la_guard.safe_trash([str(la_plist)], scope="launch_agent_cleanup")
    assert la_res.trashed_count == 1
    assert la_res.results[0].restore_available is False
    assert la_guard.inspect_trash_top_items()["items"][0]["can_restore"] is False

    # 7. Native Quartz compute_dhash64 & HEIC extension support
    assert ".heic" in SIMILAR_IMAGE_EXTS and ".heif" in SIMILAR_IMAGE_EXTS
    img_p = home / "Downloads" / "sample_quartz.jpg"
    img_p.parent.mkdir(parents=True, exist_ok=True)
    im = Image.new("RGB", (128, 96), (20, 40, 120))
    ImageDraw.Draw(im).rectangle((10, 10, 60, 80), fill=(250, 210, 40))
    im.save(img_p, "JPEG", quality=92)
    q_info = compute_dhash64(img_p)
    assert q_info is not None and q_info[1] == 128 and q_info[2] == 96

    # 8. NetworkDoctor: NTP delay does NOT cause false drift + per-service fix_bypass_list preserves custom entries
    doc = NetworkDoctor(home_dir=home)
    def _slow_https(host: str, timeout: float = 2.5):
        time.sleep(0.05)
        return time.time(), 12.0

    monkeypatch.setattr("backend.network_doctor.query_ntp_utc", lambda *_a, **_kw: None)
    monkeypatch.setattr("backend.network_doctor.query_https_utc", _slow_https)
    clk = doc.check_system_time()
    assert clk["checked"] is True and clk["abs_drift_seconds"] < 1.0

    set_calls: list[list[str]] = []
    def _fake_net_cmd(cmd, timeout=2.5):
        if cmd[:2] == ["networksetup", "-listallnetworkservices"]:
            return 0, "An asterisk (*)...\nWi-Fi\nUSB LAN\n", ""
        if cmd[:2] == ["networksetup", "-getproxybypassdomains"]:
            if cmd[2] == "Wi-Fi":
                return 0, "localhost\n", ""
            return 0, "corp.internal\n", ""
        if cmd[:2] == ["networksetup", "-setproxybypassdomains"]:
            set_calls.append(list(cmd))
            return 0, "", ""
        if cmd[:2] == ["scutil", "--proxy"]:
            return 0, "HTTPEnable : 0\n", ""
        return 0, "", ""

    monkeypatch.setattr(doc, "_run_cmd", _fake_net_cmd)
    bp_res = doc.fix_bypass_list()
    assert bp_res["success"] is True
    usb_call = next(c for c in set_calls if c[2] == "USB LAN")
    assert "corp.internal" in usb_call and "127.0.0.1" in usb_call

    # 9. Frontend Dark Mode accent override, Quick Look attr on Space Lens, and zero bloat rules
    css_src = (ROOT_DIR / "frontend" / "css" / "style.css").read_text(encoding="utf-8")
    charts_src = (ROOT_DIR / "frontend" / "js" / "charts.js").read_text(encoding="utf-8")
    app_js_src = _read_frontend_app_js()
    assert 'html[data-theme="dark"][data-accent="purple"] .btn-primary' in css_src
    assert "data-ql-path" in charts_src and 'tabindex="0"' in charts_src
    assert "appsVisibleLimit" in app_js_src
    assert 'id: "amber", label: tr("琥珀金"' in app_js_src and '切换强调色：经典蓝 (Blue)' in app_js_src
    assert '切换强调色：琥珀金 (Amber)' in app_js_src and "海湾蓝" not in app_js_src
    assert "pillow" not in (ROOT_DIR / "requirements.txt").read_text(encoding="utf-8").lower()
    assert "pillow" in (ROOT_DIR / "requirements-dev.txt").read_text(encoding="utf-8").lower()

    # Verify /api/overview & /api/history contract works with 1.0.2
    tok = "v102-test-token"
    app = create_app(home_dir=home, data_dir=data, app_dirs=[apps_dir], session_token=tok)
    client = TestClient(app)
    r_ov = client.get("/api/overview", headers={"X-Klear-Token": tok, "Host": "127.0.0.1:18765"})
    assert r_ov.status_code == 200 and r_ov.json()["app_version"] == "1.8.0"
    r_hist = client.get("/api/history", headers={"X-Klear-Token": tok, "Host": "127.0.0.1:18765"})
    assert r_hist.status_code == 200
    for rec in r_hist.json()["items"]:
        for it in rec["items"]:
            if "LaunchAgents" in str(it.get("original_path") or ""):
                assert it["can_restore"] is False


def test_v110_native_dnd_dev_caches_and_large_filters(sandbox):
    """Verify v1.1.0 native window/DnD bridge, expanded dev caches & read-only notices, and large-file filters."""
    import tempfile
    from desktop_app import DesktopBridge

    home: Path = sandbox["home"]
    guard = sandbox["guard"]

    # 1. DesktopBridge.resolve_dropped_paths: dir, file -> parent, outside home, symlink escape, empty
    bridge = DesktopBridge(session_token="t", guard=guard)
    drop_dir = home / "Projects" / "DemoApp"
    drop_dir.mkdir(parents=True)
    drop_file = drop_dir / "README.md"
    drop_file.write_text("hello", encoding="utf-8")

    res_dir = bridge.resolve_dropped_paths([str(drop_dir) + "/"])
    assert res_dir["ok"] is True
    assert res_dir["target_dir"] == os.path.realpath(drop_dir)
    assert res_dir["display_name"] == "DemoApp"
    assert res_dir["resolved_from_file"] is False

    res_file = bridge.resolve_dropped_paths([str(drop_file)])
    assert res_file["ok"] is True
    assert res_file["target_dir"] == os.path.realpath(drop_dir)
    assert res_file["resolved_from_file"] is True
    assert res_file["source_name"] == "README.md"

    for outside in ("/System", "/Applications"):
        if os.path.exists(outside):
            res_out = bridge.resolve_dropped_paths([outside])
            assert res_out["ok"] is False
            assert res_out["target_dir"] == ""

    outside_tmp = Path(tempfile.mkdtemp(prefix="klear_v110_outside_"))
    try:
        (outside_tmp / "secret.txt").write_text("x", encoding="utf-8")
        sym_dir = home / "escape_dir"
        sym_file = home / "escape_file"
        sym_dir.symlink_to(outside_tmp)
        sym_file.symlink_to(outside_tmp / "secret.txt")
        assert bridge.resolve_dropped_paths([str(sym_dir)])["ok"] is False
        assert bridge.resolve_dropped_paths([str(sym_file)])["ok"] is False
    finally:
        shutil.rmtree(outside_tmp, ignore_errors=True)

    assert bridge.resolve_dropped_paths([])["ok"] is False
    assert bridge.resolve_dropped_paths(["   ", ""])["ok"] is False

    # 2. Native desktop window polish & menu contract
    desktop_src = (ROOT_DIR / "desktop_app.py").read_text(encoding="utf-8")
    for sym in (
        "setTitlebarSeparatorStyle_",
        "perform_titlebar_double_click",
        "consume_dropped_paths",
        "openSpaceFolder_",
        "__klearOpenSpaceFolder",
    ):
        assert sym in desktop_src

    # 3. Expanded dev caches (risk & default_checked) + strict non-sweep of tool binaries/settings
    low_rels = (
        "Library/Caches/CocoaPods",
        "Library/Caches/org.swift.swiftpm",
        "Library/Caches/com.apple.dt.XCBuild",
        "Library/Caches/pypoetry",
        "Library/Caches/JetBrains",
        ".cargo/registry/cache",
    )
    med_rels = (
        ".cargo/registry/src",
        "go/pkg/mod/cache",
    )
    for rel in low_rels + med_rels:
        d = home / rel
        d.mkdir(parents=True, exist_ok=True)
        (d / "sample.bin").write_bytes(b"D" * 4096)

    cargo_bin = home / ".cargo" / "bin"
    cargo_bin.mkdir(parents=True, exist_ok=True)
    (cargo_bin / "rustc").write_bytes(b"R" * 4096)
    jb_support = home / "Library" / "Application Support" / "JetBrains" / "PyCharm2025.1"
    jb_support.mkdir(parents=True, exist_ok=True)
    (jb_support / "options.xml").write_bytes(b"J" * 4096)

    # New read-only notices: Simulator Devices, watchOS DeviceSupport, Conda pkgs
    sim_dev = home / "Library" / "Developer" / "CoreSimulator" / "Devices" / "UUID-1"
    sim_dev.mkdir(parents=True)
    (sim_dev / "device.plist").write_bytes(b"S" * 4096)
    watch_sup = home / "Library" / "Developer" / "Xcode" / "watchOS DeviceSupport" / "11.0"
    watch_sup.mkdir(parents=True)
    (watch_sup / "Symbols.bin").write_bytes(b"W" * 4096)
    conda_pkgs = home / ".conda" / "pkgs" / "numpy-2.0"
    conda_pkgs.mkdir(parents=True)
    (conda_pkgs / "pkg.tar.zst").write_bytes(b"C" * 4096)

    scan_res = CleanupScanner(guard=guard).scan_all()
    item_paths = {os.path.realpath(it.path): it for it in scan_res.items}

    for rel in low_rels:
        rp = os.path.realpath(home / rel)
        assert rp in item_paths, f"Missing low-risk dev cache: {rel}"
        assert item_paths[rp].risk_level == "low"
        assert item_paths[rp].default_checked is True

    for rel in med_rels:
        rp = os.path.realpath(home / rel)
        assert rp in item_paths, f"Missing medium-risk dev cache: {rel}"
        assert item_paths[rp].risk_level == "medium"
        assert item_paths[rp].default_checked is False

    assert os.path.realpath(cargo_bin) not in item_paths
    assert os.path.realpath(jb_support) not in item_paths
    assert os.path.realpath(sim_dev.parent) not in item_paths
    assert os.path.realpath(watch_sup.parent) not in item_paths
    assert os.path.realpath(conda_pkgs.parent) not in item_paths

    notice_by_path = {os.path.realpath(n["path"]): n for n in scan_res.read_only_notices}
    assert os.path.realpath(sim_dev.parent) in notice_by_path
    assert notice_by_path[os.path.realpath(sim_dev.parent)]["command"] == "xcrun simctl delete unavailable"
    assert os.path.realpath(watch_sup.parent) in notice_by_path
    assert os.path.realpath(conda_pkgs.parent) in notice_by_path
    assert notice_by_path[os.path.realpath(conda_pkgs.parent)]["command"] == "conda clean --all"

    # 4. Frontend contracts for DnD overlay, titlebar drag, large-file filters & ⌘O
    index_src = (ROOT_DIR / "frontend" / "index.html").read_text(encoding="utf-8")
    api_src = (ROOT_DIR / "frontend" / "js" / "api.js").read_text(encoding="utf-8")
    app_src = _read_frontend_app_js()

    assert 'id="drop-overlay"' in index_src
    assert 'class="topbar pywebview-drag-region"' in index_src
    assert "consumeDroppedPaths" in api_src and "performTitlebarDoubleClick" in api_src
    for sym in (
        "consumeDroppedPaths",
        "performTitlebarDoubleClick",
        "spaceLargeAge",
        "spaceLargeQuery",
        'id="space-large-search"',
        "LARGE_MODEL_DATA_EXTS",
        "__klearOpenSpaceFolder",
    ):
        assert sym in app_src


def test_frontend_native_es_modules_architecture():
    """Verify native browser ES Modules split keeps zero bundlers, thin entrypoint, and acyclic DAG."""
    index_src = (ROOT_DIR / "frontend" / "index.html").read_text(encoding="utf-8")
    assert '<script type="module" src="/static/js/app.js"></script>' in index_src

    js_root = ROOT_DIR / "frontend" / "js"
    mod_dir = js_root / "modules"
    expected_mods = (
        "state.js",
        "i18n.js",
        "ui.js",
        "actions.js",
        "overview.js",
        "cleanup.js",
        "dev_artifacts.js",
        "ai_models.js",
        "space.js",
        "duplicates.js",
        "apps.js",
        "network.js",
        "overlays.js",
    )
    for mod in expected_mods:
        assert (mod_dir / mod).is_file(), f"Missing ES module: {mod}"

    entry_lines = (js_root / "app.js").read_text(encoding="utf-8").splitlines()
    assert len(entry_lines) < 700, f"Expected thin entrypoint < 700 lines, got {len(entry_lines)}"

    # Zero npm/bundler artifacts
    for forbidden in ("package.json", "package-lock.json", "vite.config.js", "webpack.config.js", "node_modules"):
        assert not (ROOT_DIR / forbidden).exists(), f"Unexpected bundler artifact: {forbidden}"

    # Static acyclic import graph (DAG) check
    files = [js_root / "app.js", *[mod_dir / m for m in expected_mods]]
    graph: dict[str, list[str]] = {}
    for f in files:
        src = f.read_text(encoding="utf-8")
        deps: list[str] = []
        for imp in re.finditer(r'from\s+"([^"]+)"', src):
            target = (f.parent / imp.group(1)).resolve().relative_to(js_root.resolve())
            deps.append(str(target))
        graph[str(f.relative_to(js_root))] = deps

    state_vis: dict[str, int] = {}

    def dfs(node: str, stack: list[str]) -> None:
        if state_vis.get(node) == 1:
            raise AssertionError(f"Circular ES module import detected: {stack + [node]}")
        if state_vis.get(node) == 2:
            return
        state_vis[node] = 1
        for nxt in graph.get(node, []):
            dfs(nxt, stack + [node])
        state_vis[node] = 2

    for n in graph:
        dfs(n, [])


def test_v120_i18n_manual_update_cask_and_ux_polish(sandbox, monkeypatch):
    """Verify v1.2.0 bilingual i18n, manual update check, Homebrew Cask renderer, and UX polish contracts."""
    import subprocess
    from backend import app as app_mod
    from backend import system_info as sys_info_mod
    from backend.storage import StorageManager
    from scripts.render_cask import render_cask_text

    home, data, apps_dir = sandbox["home"], sandbox["data"], sandbox["apps"]

    # 1. Language preference sanitization & PUT /api/preferences roundtrip
    st = StorageManager(data_dir=data)
    assert st.get_preferences()["language"] == "system"
    st._write_json_atomic(st.preferences_file, {"language": "fr-FR", "theme_mode": "light"})
    assert st.get_preferences()["language"] == "system"
    saved_en = st.save_preferences({"language": "en", "theme_mode": "dark"})
    assert saved_en["language"] == "en"

    tok = "v120-test-token"
    app = create_app(home_dir=home, data_dir=data, app_dirs=[apps_dir], session_token=tok)
    client = TestClient(app)
    hdrs = {"X-Klear-Token": tok, "Host": "127.0.0.1:18765"}

    r_put = client.put("/api/preferences", json={"language": "zh-CN"}, headers=hdrs)
    assert r_put.status_code == 200 and r_put.json()["language"] == "zh-CN"
    r_bad_lang = client.put("/api/preferences", json={"language": "de-DE"}, headers=hdrs)
    assert r_bad_lang.status_code == 422

    # 2. Semver comparison, opt-in check-update states & repo-locked release URL opening
    assert sys_info_mod.parse_semver_tuple("v1.2.0") == (1, 2, 0)
    assert sys_info_mod.parse_semver_tuple("1.10.2") > sys_info_mod.parse_semver_tuple("1.2.9")

    def _fake_has_update(current_version, repo="dluci8441-a11y/Klear", timeout=5.0):
        return {
            "checked": True,
            "current_version": "1.2.0",
            "latest_version": "1.3.0",
            "has_update": True,
            "release_url": "https://github.com/dluci8441-a11y/Klear/releases/tag/v1.3.0",
            "published_at": "2026-12-20T00:00:00Z",
            "error": None,
        }

    monkeypatch.setattr(app_mod, "check_github_latest_release", _fake_has_update)
    r_upd = client.get("/api/system/check-update", headers=hdrs)
    assert r_upd.status_code == 200
    upd_json = r_upd.json()
    assert upd_json["checked"] is True and upd_json["has_update"] is True
    assert upd_json["latest_version"] == "1.3.0"

    def _fake_offline(current_version, repo="dluci8441-a11y/Klear", timeout=5.0):
        return {
            "checked": False,
            "current_version": "1.2.0",
            "latest_version": "",
            "has_update": False,
            "release_url": "https://github.com/dluci8441-a11y/Klear/releases",
            "published_at": "",
            "error": "offline",
        }

    monkeypatch.setattr(app_mod, "check_github_latest_release", _fake_offline)
    r_off = client.get("/api/system/check-update", headers=hdrs)
    assert r_off.status_code == 200 and r_off.json()["checked"] is False and r_off.json()["error"] == "offline"

    # SSRF / open-redirect check on open-release-page
    r_bad_url = client.post(
        "/api/actions/open-release-page",
        json={"url": "https://evil.example.com/phish"},
        headers=hdrs,
    )
    assert r_bad_url.status_code == 400

    opened_urls: list[str] = []
    monkeypatch.setattr(
        subprocess,
        "run",
        lambda cmd, **kw: opened_urls.append(cmd[-1]) or type("R", (), {"returncode": 0})(),
    )
    r_good_url = client.post(
        "/api/actions/open-release-page",
        json={"url": "https://github.com/dluci8441-a11y/Klear/releases/tag/v1.3.0"},
        headers=hdrs,
    )
    assert r_good_url.status_code == 200
    assert opened_urls == ["https://github.com/dluci8441-a11y/Klear/releases/tag/v1.3.0"]

    # 3. Homebrew Cask renderer & checked-in Casks/klear.rb contract
    rendered = render_cask_text("v1.2.0", "a" * 64, "b" * 64)
    assert 'cask "klear" do' in rendered
    assert 'version "1.2.0"' in rendered
    assert "xattr -dr com.apple.quarantine /Applications/Klear.app" in rendered

    cask_file = ROOT_DIR / "Casks" / "klear.rb"
    assert cask_file.is_file()
    cask_src = cask_file.read_text(encoding="utf-8")
    assert 'cask "klear" do' in cask_src
    assert 'app "Klear.app"' in cask_src
    assert re.search(r'sha256 arm:\s+"[0-9a-f]{64}",\s+intel:\s+"[0-9a-f]{64}"', cask_src)

    # 4. Frontend i18n, desktop bilingual menu, and 4 UX polish features
    i18n_src = (ROOT_DIR / "frontend" / "js" / "modules" / "i18n.js").read_text(encoding="utf-8")
    for sym in ("export function getCurrentLang", "export function tr", "export function applyStaticI18nToDOM"):
        assert sym in i18n_src

    index_src = (ROOT_DIR / "frontend" / "index.html").read_text(encoding="utf-8")
    app_src = _read_frontend_app_js()
    charts_src = (ROOT_DIR / "frontend" / "js" / "charts.js").read_text(encoding="utf-8")
    desktop_src = (ROOT_DIR / "desktop_app.py").read_text(encoding="utf-8")

    assert 'id="btn-open-cmdk"' in index_src
    assert "bindShiftRangeSelect" in app_src
    assert "enhanceSearchClearButton" in app_src
    assert '.sunburst-slice[data-sunburst-idx]' in app_src
    assert "data-item-path" in charts_src
    assert 'e.key === "ArrowDown" || e.key === "ArrowUp"' in app_src
    assert 'id="btn-check-update"' in app_src and "openReleasePage" in app_src
    assert "def set_window_language" in desktop_src and '"Smart Scan"' in desktop_src


def test_v130_dev_artifacts_trend_sparkline_and_full_i18n(sandbox):
    """Verify v1.3.0 dev artifact cleaner safety & API, 14-day trend sparkline, Cask auto-sync, and dynamic EN i18n."""
    import shutil
    import subprocess
    from backend.scanner_dev_artifacts import DevArtifactsScanner
    from backend.storage import StorageManager

    home, data, apps_dir = sandbox["home"], sandbox["data"], sandbox["apps"]
    guard = sandbox["guard"]
    storage = sandbox["storage"]

    # 1. Valid vs invalid project build artifacts under home
    proj_web = home / "Projects" / "web_app"
    proj_web.mkdir(parents=True)
    (proj_web / "package.json").write_text('{"name":"web_app"}', encoding="utf-8")
    nm_valid = proj_web / "node_modules"
    (nm_valid / "pkg").mkdir(parents=True)
    (nm_valid / "pkg" / "index.js").write_bytes(b"x" * 4096)
    # Nested node_modules inside valid node_modules must NOT be separately reported
    (nm_valid / "pkg" / "node_modules" / "sub").mkdir(parents=True)
    (nm_valid / "pkg" / "node_modules" / "sub" / "a.js").write_bytes(b"y" * 2048)

    next_valid = proj_web / ".next"
    next_valid.mkdir()
    (next_valid / "trace").write_bytes(b"z" * 2048)

    proj_py = home / "Projects" / "py_tool"
    proj_py.mkdir(parents=True)
    (proj_py / "pyproject.toml").write_text("[project]\nname='py_tool'\n", encoding="utf-8")
    venv_valid = proj_py / ".venv"
    venv_valid.mkdir()
    (venv_valid / "pyvenv.cfg").write_text("home = /usr/bin\n", encoding="utf-8")
    (venv_valid / "lib.bin").write_bytes(b"p" * 4096)

    proj_rust = home / "Projects" / "rust_cli"
    proj_rust.mkdir(parents=True)
    (proj_rust / "Cargo.toml").write_text("[package]\nname='rust_cli'\n", encoding="utf-8")
    target_valid = proj_rust / "target"
    target_valid.mkdir()
    (target_valid / "debug.bin").write_bytes(b"r" * 4096)

    proj_ios = home / "Projects" / "ios_app"
    proj_ios.mkdir(parents=True)
    (proj_ios / "Podfile").write_text("platform :ios, '15.0'\n", encoding="utf-8")
    pods_valid = proj_ios / "Pods"
    pods_valid.mkdir()
    (pods_valid / "Manifest.lock").write_bytes(b"i" * 2048)

    # Decoy / dangerous artifacts MUST be rejected
    fake_nm = home / "Projects" / "fake_no_manifest" / "node_modules"
    fake_nm.mkdir(parents=True)
    fake_venv = home / "Projects" / "fake_venv_no_cfg"
    fake_venv.mkdir(parents=True)
    (fake_venv / "requirements.txt").write_text("fastapi\n", encoding="utf-8")
    (fake_venv / ".venv").mkdir()
    fake_target = home / "Projects" / "fake_target_no_manifest" / "target"
    fake_target.mkdir(parents=True)
    lib_nm = home / "Library" / "Caches" / "pkg" / "node_modules"
    lib_nm.mkdir(parents=True)
    (home / "Library" / "Caches" / "pkg" / "package.json").write_text("{}", encoding="utf-8")

    sym_nm = home / "Projects" / "sym_app" / "node_modules"
    sym_nm.parent.mkdir(parents=True)
    (sym_nm.parent / "package.json").write_text("{}", encoding="utf-8")
    sym_nm.symlink_to(nm_valid)

    git_poison = home / "Projects" / "git_poison_app"
    git_poison.mkdir(parents=True)
    (git_poison / "package.json").write_text("{}", encoding="utf-8")
    (git_poison / "node_modules" / ".git").mkdir(parents=True)
    (git_poison / "node_modules" / ".git" / "HEAD").write_text("ref: refs/heads/main\n", encoding="utf-8")

    for vp in (nm_valid, next_valid, venv_valid, target_valid, pods_valid):
        ok, mf = guard.is_valid_dev_artifact_dir(str(vp))
        assert ok is True and mf

    for fp in (fake_nm, fake_venv / ".venv", fake_target, lib_nm, sym_nm):
        ok, _ = guard.is_valid_dev_artifact_dir(str(fp))
        assert ok is False, f"Decoy artifact must be rejected: {fp}"

    assert guard.validate_for_trash(str(git_poison / "node_modules"), scope="dev_artifact_cleanup").allowed is False

    # Backdate nm_valid + package.json so min_age_days=30 filter works deterministically
    old_ts = time.time() - (45 * 86400)
    os.utime(nm_valid, (old_ts, old_ts))
    os.utime(proj_web / "package.json", (old_ts, old_ts))

    scanner = DevArtifactsScanner(guard=guard)
    scan_all = scanner.scan(root_path="~", min_age_days=0, min_size_bytes=1)
    found_paths = {os.path.realpath(it.path) for it in scan_all.items}
    for vp in (nm_valid, next_valid, venv_valid, target_valid, pods_valid):
        assert os.path.realpath(vp) in found_paths
    assert os.path.realpath(nm_valid / "pkg" / "node_modules") not in found_paths
    assert os.path.realpath(lib_nm) not in found_paths

    scan_old = scanner.scan(root_path="~", min_age_days=30, min_size_bytes=1)
    assert os.path.realpath(nm_valid) in {os.path.realpath(it.path) for it in scan_old.items}
    assert os.path.realpath(target_valid) not in {os.path.realpath(it.path) for it in scan_old.items}

    # Trash via safe_trash scope='dev_artifact_cleanup' & verify receipt restore
    trash_res = guard.safe_trash([str(next_valid)], scope="dev_artifact_cleanup")
    assert trash_res.trashed_count == 1
    assert not next_valid.exists()
    assert len(storage.get_history(limit=5)) >= 1

    # Endpoint contract check
    tok = "v130-test-token"
    app = create_app(home_dir=home, data_dir=data, app_dirs=[apps_dir], session_token=tok)
    client = TestClient(app)
    r_dev = client.get(
        "/api/scan/dev-artifacts?path=~&min_age_days=0&min_size_kb=0",
        headers={"X-Klear-Token": tok, "Host": "127.0.0.1:18765"},
    )
    assert r_dev.status_code == 200
    assert isinstance(r_dev.json()["items"], list)

    # 2. StorageManager 14-day trend history & charts.js sparkline
    st2 = StorageManager(data_dir=sandbox["tmp"] / "trend_data")
    trend_rows = [
        {"date": f"2026-11-{d:02d}", "recorded_at": f"2026-11-{d:02d}T10:00:00+08:00", "used_bytes": (100 + d) * 10**9, "total_bytes": 500 * 10**9, "free_bytes": (400 - d) * 10**9, "top_dirs": {}}
        for d in range(1, 17)
    ]
    st2._write_json_atomic(st2.trends_file, trend_rows)
    summary = st2.summarize_space_trend()
    assert summary["has_comparison"] is True and len(summary["recent"]) == 14

    charts_src = (ROOT_DIR / "frontend" / "js" / "charts.js").read_text(encoding="utf-8")
    assert "renderSpaceTrendSparkline" in charts_src

    # 3. Auto Cask sync in release.yml + localizeDynamicText EN translation in Node
    rel_yml = (ROOT_DIR / ".github" / "workflows" / "release.yml").read_text(encoding="utf-8")
    assert "Sync Casks/klear.rb back to main" in rel_yml
    assert "git checkout -B main origin/main" in rel_yml and "HEAD:main" in rel_yml

    node_bin = shutil.which("node")
    assert node_bin
    i18n_check = r"""
const assert = require("assert");
const path = require("path");
const { pathToFileURL } = require("url");
(async () => {
  global.window = { addEventListener() {}, matchMedia: () => ({ matches: false }), KlearAPI: { isDesktop: () => false } };
  global.document = { documentElement: { setAttribute() {}, getAttribute: () => "en" }, querySelector: () => null, querySelectorAll: () => [] };
  const st = await import(pathToFileURL(path.resolve("frontend/js/modules/state.js")).href);
  const i18n = await import(pathToFileURL(path.resolve("frontend/js/modules/i18n.js")).href);
  st.state.prefs.language = "en";
  assert.strictEqual(i18n.localizeDynamicText("系统代理已开启"), "System Proxy Active");
  assert.strictEqual(i18n.localizeDynamicText("正常（绿色）"), "Normal");
  assert.ok(i18n.localizeDynamicText("Git 仓库内部文件（.git）受保护，严禁直接删除以免损坏代码仓库").includes("Git internals"));
})();
"""
    p = subprocess.run([node_bin, "-e", i18n_check], cwd=str(ROOT_DIR), capture_output=True, text=True, timeout=10)
    assert p.returncode == 0, f"i18n dynamic check failed: {p.stderr}"


def test_v140_snapshots_dev_caches_config_io_report_and_keyboard_ux(sandbox):
    """Verify v1.4.0 APFS snapshot breakdown, expanded dev caches, config I/O, sanitized report, and keyboard UX."""
    from backend.safety_guard import DEV_AI_CACHE_REL_PATHS, DEV_ARTIFACT_RULES
    from backend.scanner_cleanup import DEV_AI_DESCRIPTIONS
    from backend.scanner_dev_artifacts import DevArtifactsScanner
    from backend.scanner_space import SpaceScanner, parse_local_snapshots

    home, data, apps_dir = sandbox["home"], sandbox["data"], sandbox["apps"]
    guard = sandbox["guard"]

    # 1. APFS Local Snapshots command extraction & purgeable breakdown
    snaps = parse_local_snapshots(
        "Snapshots for disk /:\ncom.apple.TimeMachine.2026-12-10-081530.local\ncom.apple.os.update-ABC\n"
    )
    assert len(snaps) == 2
    assert snaps[0].delete_command == "tmutil deletelocalsnapshots 2026-12-10-081530"
    assert snaps[1].delete_command == ""

    snap_resp = SpaceScanner.list_local_snapshots()
    assert snap_resp.purgeable_bytes >= 0
    assert isinstance(snap_resp.purgeable_human, str) and snap_resp.purgeable_human
    assert isinstance(snap_resp.explanation, str) and snap_resp.explanation

    # 2. Expanded dev ecosystem caches & manifest-verified project build artifacts
    new_cache_rels = (
        ".bun/install/cache",
        "Library/Caches/deno",
        ".cache/deno",
        "Library/Caches/mise",
        ".cache/mise",
        "Library/Caches/composer",
        ".composer/cache",
        ".nuget/packages",
        "Library/Caches/Mozilla.sccache",
    )
    for rel in new_cache_rels:
        assert rel in DEV_AI_CACHE_REL_PATHS
        assert rel in DEV_AI_DESCRIPTIONS

    for art_key in (".dart_tool", ".svelte-kit", ".parcel-cache"):
        assert art_key in DEV_ARTIFACT_RULES

    proj_flutter = home / "Projects" / "flutter_app"
    proj_flutter.mkdir(parents=True)
    (proj_flutter / "pubspec.yaml").write_text("name: flutter_app\n", encoding="utf-8")
    (proj_flutter / ".dart_tool").mkdir()
    (proj_flutter / ".dart_tool" / "package_config.json").write_bytes(b"d" * 2048)

    proj_svelte = home / "Projects" / "svelte_app"
    proj_svelte.mkdir(parents=True)
    (proj_svelte / "package.json").write_text('{"name":"svelte_app"}', encoding="utf-8")
    (proj_svelte / ".svelte-kit").mkdir()
    (proj_svelte / ".svelte-kit" / "generated.js").write_bytes(b"s" * 2048)

    dev_scan = DevArtifactsScanner(guard=guard).scan(root_path="~", min_age_days=0, min_size_bytes=1)
    found_dev_paths = {os.path.realpath(it.path) for it in dev_scan.items}
    assert os.path.realpath(proj_flutter / ".dart_tool") in found_dev_paths
    assert os.path.realpath(proj_svelte / ".svelte-kit") in found_dev_paths

    # 3. Portable Config Export / Import + Sanitized Diagnostic Report Export
    tok = "v140-test-token"
    app = create_app(home_dir=home, data_dir=data, app_dirs=[apps_dir], session_token=tok)
    client = TestClient(app)
    hdrs = {"X-Klear-Token": tok, "Host": "127.0.0.1:18765"}

    pin_dir = home / "Projects"
    excl_dir = home / "Projects" / "keep_me"
    excl_dir.mkdir(parents=True, exist_ok=True)
    assert client.put(
        "/api/preferences",
        json={
            "theme_mode": "light",
            "accent": "green",
            "density": "compact",
            "large_file_threshold_mb": 500,
            "pinned_space_dirs": [str(pin_dir)],
            "display_name": "Tester",
            "language": "en",
        },
        headers=hdrs,
    ).status_code == 200
    assert client.post(
        "/api/exclusions",
        json={"path": str(excl_dir), "note": "keep project"},
        headers=hdrs,
    ).status_code == 200

    r_exp = client.get("/api/config/export", headers=hdrs)
    assert r_exp.status_code == 200
    exp_body = r_exp.json()
    assert exp_body["format"] == "klear-config-v1"
    assert exp_body["preferences"]["pinned_space_dirs"] == ["~/Projects"]
    assert any(ex["path"] == "~/Projects/keep_me" for ex in exp_body["exclusions"])

    # Import into fresh app/home with traversal & system-root red-team rejection
    home2 = sandbox["tmp"] / "home2"
    data2 = sandbox["tmp"] / "data2"
    (home2 / "Projects" / "keep_me").mkdir(parents=True)
    app2 = create_app(home_dir=home2, data_dir=data2, app_dirs=[apps_dir], session_token=tok)
    client2 = TestClient(app2)

    r_imp = client2.post(
        "/api/config/import",
        json={
            "preferences": exp_body["preferences"],
            "exclusions": [
                {"path": "~/Projects/keep_me", "note": "portable"},
                {"path": "../escape", "note": "bad"},
                {"path": "/System/Library", "note": "bad sys"},
            ],
            "mode": "replace",
        },
        headers=hdrs,
    )
    assert r_imp.status_code == 200
    imp_data = r_imp.json()
    assert imp_data["ok"] is True
    assert imp_data["imported_exclusions"] == 1
    assert imp_data["skipped_invalid"] == 2
    assert imp_data["total_exclusions"] == 1
    assert imp_data["preferences"]["accent"] == "green"
    assert imp_data["preferences"]["language"] == "en"

    # Diagnostic Report Export must never leak real home directory path
    r_rep_md = client.get("/api/report/export?format=markdown", headers=hdrs)
    assert r_rep_md.status_code == 200
    md_text = r_rep_md.json()["content"]
    expected_ver = (ROOT_DIR / "VERSION").read_text(encoding="utf-8").strip()
    assert f"# Klear Diagnostic Report (v{expected_ver})" in md_text
    assert str(home) not in md_text

    r_rep_json = client.get("/api/report/export?format=json", headers=hdrs)
    assert r_rep_json.status_code == 200
    assert str(home) not in r_rep_json.json()["content"]

    # 4. Direction 3 keyboard flow, native save bridge, and upgraded WKWebView probe checks
    app_src = _read_frontend_app_js()
    desktop_src = (ROOT_DIR / "desktop_app.py").read_text(encoding="utf-8")
    assert 'e.key === "Backspace"' in app_src and "btn-trash-cleanup" in app_src
    assert 'e.key === "x" || e.key === "X" || e.key === "Enter"' in app_src
    assert "data-ql-path" in (ROOT_DIR / "frontend" / "js" / "modules" / "cleanup.js").read_text(encoding="utf-8")
    assert "data-ql-path" in (ROOT_DIR / "frontend" / "js" / "modules" / "apps.js").read_text(encoding="utf-8")
    assert "def save_export_file" in desktop_src
    assert 'Smart Scan' in desktop_src and 'btn-export-config' in desktop_src


def test_v150_ai_models_mail_cache_space_type_cache_and_sim_strategies(sandbox):
    """Verify v1.5.0 per-model AI cleaner, Apple Mail Downloads cache, Space Lens type breakdown, scan cache, and sim strategies."""
    import json

    from backend.safety_guard import SAFE_APP_RESIDUAL_DIR_REL_PATHS
    from backend.scanner_ai_models import AIModelsScanner
    from backend.scanner_cleanup import APP_RESIDUAL_DIR_SPECS, CleanupScanner
    from backend.scanner_space import SpaceScanner

    home, data, apps_dir = sandbox["home"], sandbox["data"], sandbox["apps"]
    guard = sandbox["guard"]

    # 1. Per-model AI Models setup: HuggingFace/MLX, LM Studio, ModelScope, Ollama (shared blobs)
    hf_hub = home / ".cache" / "huggingface" / "hub"
    hf_model = hf_hub / "models--mlx-community--Qwen3-8B-4bit"
    hf_model.mkdir(parents=True)
    (hf_model / "weights.safetensors").write_bytes(b"a" * (2 * 1024 * 1024))

    lms_model = home / ".lmstudio" / "models" / "lmstudio-community" / "Llama-3-8B-GGUF"
    lms_model.mkdir(parents=True)
    (lms_model / "model.gguf").write_bytes(b"b" * (2 * 1024 * 1024))

    ms_model = home / ".cache" / "modelscope" / "hub" / "models" / "qwen" / "Qwen2.5-7B"
    ms_model.mkdir(parents=True)
    (ms_model / "model.bin").write_bytes(b"c" * (2 * 1024 * 1024))

    ollama_blobs = home / ".ollama" / "models" / "blobs"
    ollama_blobs.mkdir(parents=True)
    blob_digest = "sha256:deadbeef1234"
    (ollama_blobs / "sha256-deadbeef1234").write_bytes(b"o" * (3 * 1024 * 1024))
    ollama_mf = home / ".ollama" / "models" / "manifests" / "registry.ollama.ai" / "library" / "qwen3" / "8b"
    ollama_mf.parent.mkdir(parents=True)
    ollama_mf.write_text(
        json.dumps({"layers": [{"digest": blob_digest, "size": 3 * 1024 * 1024}]}),
        encoding="utf-8",
    )

    # Safety rules: single HF/LM Studio/ModelScope model dirs allowed; hub/models roots & Ollama blocked
    assert guard.is_valid_ai_model_target(str(hf_model))[0] is True
    assert guard.is_valid_ai_model_target(str(lms_model))[0] is True
    assert guard.is_valid_ai_model_target(str(ms_model))[0] is True
    assert guard.is_valid_ai_model_target(str(hf_hub))[0] is False
    assert guard.is_valid_ai_model_target(str(home / ".lmstudio" / "models"))[0] is False
    assert guard.is_valid_ai_model_target(str(home / ".ollama" / "models"))[0] is False
    assert guard.is_valid_ai_model_target(str(ollama_mf))[0] is False
    assert guard.validate_for_trash(str(ollama_mf), scope="ai_model_cleanup").allowed is False

    ai_scan = AIModelsScanner(guard=guard).scan(min_size_bytes=1024 * 1024)
    names = {it.name: it for it in ai_scan.items}
    assert "mlx-community/Qwen3-8B-4bit" in names
    assert "lmstudio-community/Llama-3-8B-GGUF" in names
    assert "qwen/Qwen2.5-7B" in names
    assert "qwen3:8b" in names
    assert names["qwen3:8b"].is_cli_managed is True
    assert names["qwen3:8b"].can_trash is False
    assert names["qwen3:8b"].remove_command == "ollama rm qwen3:8b"
    assert names["mlx-community/Qwen3-8B-4bit"].can_trash is True

    # Trashing single HF model removes only that model, keeping other models intact
    tr_res = guard.safe_trash([str(hf_model)], scope="ai_model_cleanup")
    assert tr_res.trashed_count == 1
    assert not hf_model.exists()
    assert lms_model.exists()

    # API endpoint check
    tok = "v150-test-token"
    app = create_app(home_dir=home, data_dir=data, app_dirs=[apps_dir], session_token=tok)
    client = TestClient(app)
    hdrs = {"X-Klear-Token": tok, "Host": "127.0.0.1:18765"}
    r_ai = client.get("/api/scan/ai-models?min_size_kb=1024", headers=hdrs)
    assert r_ai.status_code == 200
    assert any(it["name"] == "qwen3:8b" for it in r_ai.json()["items"])

    # 2. Apple Mail Downloads safe residual cache
    mail_rel = "Library/Containers/com.apple.mail/Data/Library/Mail Downloads"
    assert mail_rel in SAFE_APP_RESIDUAL_DIR_REL_PATHS
    assert any(spec[0] == mail_rel for spec in APP_RESIDUAL_DIR_SPECS)
    mail_dir = home / mail_rel
    mail_dir.mkdir(parents=True)
    (mail_dir / "invoice.pdf").write_bytes(b"m" * 8192)
    cleanup_res = CleanupScanner(guard=guard).scan_all()
    assert any(os.path.realpath(it.path) == os.path.realpath(mail_dir) for it in cleanup_res.items)

    # 3. Space Lens file_type_breakdown across categories
    space_root = home / "MediaBox"
    space_root.mkdir()
    (space_root / "clip.mp4").write_bytes(b"v" * 4096)
    (space_root / "bundle.zip").write_bytes(b"z" * 4096)
    (space_root / "weights.gguf").write_bytes(b"g" * 4096)
    lens_res = SpaceScanner(guard=guard).scan_space_lens(target_dir=str(space_root), min_large_mb=1)
    breakdown_keys = {b.key: b for b in lens_res.file_type_breakdown}
    assert {"media", "archive", "model_data"}.issubset(breakdown_keys.keys())
    assert breakdown_keys["media"].file_count >= 1
    assert breakdown_keys["archive"].large_filter_key == "archive"

    # 4. Frontend symbols for scan cache, AI models modal, and Similar Photos strategies
    app_src = _read_frontend_app_js()
    assert "spaceScanCache" in app_src
    assert "space-type-breakdown" in app_src
    assert "btn-topbar-ai-models" in app_src
    assert "ai-models-toolbar" in app_src
    for btn_id in ("btn-sim-keep-best", "btn-sim-keep-newest", "btn-sim-keep-non-downloads"):
        assert btn_id in app_src
    assert "btn-topbar-ai-models" in (ROOT_DIR / "desktop_app.py").read_text(encoding="utf-8")


def test_v150_styled_dmg_and_github_pages_landing():
    """Verify Direction C: Retina styled DMG artwork, Finder layout script with CI fallback, and zero-CDN GitHub Pages landing page."""
    import struct

    bg_script = ROOT_DIR / "scripts" / "generate_dmg_bg.py"
    bg_1x = ROOT_DIR / "assets" / "dmg_bg.png"
    bg_2x = ROOT_DIR / "assets" / "dmg_bg@2x.png"
    assert bg_script.is_file()
    assert bg_1x.is_file() and bg_2x.is_file()

    def _png_dims(path: Path) -> tuple[int, int]:
        hdr = path.read_bytes()[:24]
        assert hdr[:8] == b"\x89PNG\r\n\x1a\n", f"Invalid PNG signature: {path}"
        return struct.unpack(">II", hdr[16:24])

    assert _png_dims(bg_1x) == (660, 420)
    assert _png_dims(bg_2x) == (1320, 840)

    dmg_sh = (ROOT_DIR / "scripts" / "build_dmg.sh").read_text(encoding="utf-8")
    for tok in ("hdiutil convert", "tiffutil", ".background", "osascript", "KLEAR_DMG_SKIP_STYLE"):
        assert tok in dmg_sh
    bash_res = subprocess.run(["bash", "-n", str(ROOT_DIR / "scripts" / "build_dmg.sh")], capture_output=True, text=True)
    assert bash_res.returncode == 0, bash_res.stderr

    docs_dir = ROOT_DIR / "docs"
    assert (docs_dir / ".nojekyll").is_file()
    assert (docs_dir / "assets" / "klear-icon.png").is_file()
    landing = docs_dir / "index.html"
    assert landing.is_file()
    html = landing.read_text(encoding="utf-8")

    # Zero external CDN CSS/JS tags
    assert not re.search(r'<script[^>]+src=["\']https?://', html, re.IGNORECASE)
    assert not re.search(r'<link[^>]+rel=["\']stylesheet["\'][^>]+href=["\']https?://', html, re.IGNORECASE)

    # Every relative <img src="..."> and data-shot-en/zh resolves cleanly inside docs/
    for src in re.findall(r'(?:src|data-shot-en|data-shot-zh)=["\']([^"\']+)["\']', html):
        if src.startswith(("http://", "https://", "data:")):
            continue
        assert (docs_dir / src).is_file(), f"Broken landing image in docs/index.html: {src}"
    for pair_tok in ("data-shot-en=", "data-shot-zh=", "screenshots/en-overview-dark.png", "screenshots/en-space-lens-dark.png", "screenshots/en-ai-models-dark.png"):
        assert pair_tok in html, f"Missing bilingual screenshot token in docs/index.html: {pair_tok}"

    # Expected bilingual & architecture-aware controls
    for marker in ("btn-dl-arm64", "btn-dl-x86", "brew-cmd", "btn-lang", "btn-theme", "xattr -dr com.apple.quarantine"):
        assert marker in html


def test_v151_frontend_unit_suite_release_notes_and_slimming_contracts():
    """Verify Direction 1+2: Node frontend state-machine tests, Release Notes renderer, community templates, and PyInstaller/ULFO slimming."""
    from scripts.render_release_notes import render_release_notes

    node_bin = shutil.which("node")
    assert node_bin, "Node.js is required to run frontend unit tests"
    res = subprocess.run(
        [node_bin, "--test", str(ROOT_DIR / "tests" / "frontend_unit.mjs")],
        cwd=str(ROOT_DIR),
        capture_output=True,
        text=True,
        timeout=20,
    )
    assert res.returncode == 0, f"frontend_unit.mjs failed:\n{res.stdout}\n{res.stderr}"

    # Release Notes extraction & formatting
    notes = render_release_notes("v1.5.0", ROOT_DIR / "CHANGELOG.md")
    for expected in (
        "## Klear v1.5.0 (macOS Apple Silicon & Intel)",
        "https://dluci8441-a11y.github.io/Klear/",
        "Per-Model Local AI Models Cleaner",
        "brew install --cask klear",
        "xattr -dr com.apple.quarantine /Applications/Klear.app",
    ):
        assert expected in notes

    # GitHub community templates & workflow wiring
    for rel_path in (
        ".github/ISSUE_TEMPLATE/config.yml",
        ".github/ISSUE_TEMPLATE/bug_report.yml",
        ".github/ISSUE_TEMPLATE/app_adapter_request.yml",
        ".github/PULL_REQUEST_TEMPLATE.md",
        "scripts/render_release_notes.py",
    ):
        assert (ROOT_DIR / rel_path).is_file(), f"Missing template/script: {rel_path}"

    ci_yml = (ROOT_DIR / ".github" / "workflows" / "ci.yml").read_text(encoding="utf-8")
    rel_yml = (ROOT_DIR / ".github" / "workflows" / "release.yml").read_text(encoding="utf-8")
    assert "node --test tests/frontend_unit.mjs" in ci_yml
    assert "node --test tests/frontend_unit.mjs" in rel_yml
    assert "scripts/render_release_notes.py" in rel_yml
    assert "body_path: release-assets/RELEASE_NOTES.md" in rel_yml

    # Slimming contracts: explicit uvicorn protocols, PyInstaller --optimize 2 & safe exclusions, ULFO DMG
    desktop_src = (ROOT_DIR / "desktop_app.py").read_text(encoding="utf-8")
    for tok in ('http="h11"', 'ws="none"', 'loop="asyncio"'):
        assert tok in desktop_src

    build_sh = (ROOT_DIR / "build_app.sh").read_text(encoding="utf-8")
    assert "--optimize 2" in build_sh
    for excl in ("_codecs_jp", "lzma", "bz2", "sqlite3", "websockets"):
        assert f'--exclude-module "{excl}"' in build_sh
    for keep in ("unicodedata", "pyexpat", "plistlib", "csv", "opentelemetry"):
        assert f'--exclude-module "{keep}"' not in build_sh

    dmg_sh = (ROOT_DIR / "scripts" / "build_dmg.sh").read_text(encoding="utf-8")
    assert "-format ULFO" in dmg_sh


def test_v160_external_volumes_and_container_xcode_readonly_notices(tmp_path):
    """Verify v1.6.0 Direction A: Safe external volume support in Space Lens & deep container/Xcode read-only notices."""
    from backend.safety_guard import SafetyGuard
    from backend.scanner_cleanup import CleanupScanner
    from backend.scanner_space import SpaceScanner
    from backend.storage import StorageManager
    from desktop_app import DesktopBridge

    home = tmp_path / "home"
    home.mkdir(parents=True)
    vols = tmp_path / "Volumes"
    vols.mkdir(parents=True)

    # 1. Build simulated external drive WorkSSD + forbidden system/TM/symlink mounts
    work_ssd = vols / "WorkSSD"
    (work_ssd / "Footage").mkdir(parents=True)
    clip_mov = work_ssd / "Footage" / "clip.mov"
    clip_mov.write_bytes(b"V" * 20480)

    (work_ssd / "DupA").mkdir(parents=True)
    (work_ssd / "DupB").mkdir(parents=True)
    dup_payload = b"DUP-PAYLOAD-" * 400
    (work_ssd / "DupA" / "a.bin").write_bytes(dup_payload)
    (work_ssd / "DupB" / "b.bin").write_bytes(dup_payload)

    (work_ssd / "Photos").mkdir(parents=True)
    pic_png = work_ssd / "Photos" / "pic.png"
    pic_png.write_bytes(
        b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x02\x00\x00\x00\x90wS\xde"
        b"\x00\x00\x00\x0cIDATx\x9cc\xf8\xcf\xc0\x00\x00\x03\x01\x01\x00\xc9\xfe\x92\xef\x00\x00\x00\x00IEND\xaeB`\x82"
    )

    (work_ssd / ".Trashes" / "501").mkdir(parents=True)
    meta_trash = work_ssd / ".Trashes" / "501" / "x"
    meta_trash.write_bytes(b"T" * 1024)
    (work_ssd / ".Spotlight-V100").mkdir(parents=True)
    meta_spot = work_ssd / ".Spotlight-V100" / "idx"
    meta_spot.write_bytes(b"S" * 1024)
    (work_ssd / ".fseventsd").mkdir(parents=True)
    (work_ssd / ".fseventsd" / "log").write_bytes(b"F" * 1024)

    # Forbidden mounts
    mac_hd = vols / "Macintosh HD"
    (mac_hd / "System" / "Library" / "CoreServices").mkdir(parents=True)
    (mac_hd / "Users").mkdir(parents=True)
    (mac_hd / "Users" / "dummy.txt").write_text("sys", encoding="utf-8")

    tm_vol = vols / "TimeMachineDrive"
    (tm_vol / "Backups.backupdb").mkdir(parents=True)
    (tm_vol / "Backups.backupdb" / "snap.txt").write_text("tm", encoding="utf-8")

    boot_link = vols / "BootLink"
    os.symlink("/", boot_link)

    # Symlink escapes inside WorkSSD
    escape_home = work_ssd / "escape_dir"
    os.symlink(str(home), escape_home)
    escape_root = work_ssd / "root_link"
    os.symlink("/", escape_root)
    (home / "secret.txt").write_text("home", encoding="utf-8")

    trashed_calls: list[str] = []
    storage = StorageManager(data_dir=tmp_path / "data", home_dir=home)
    guard = SafetyGuard(
        home_dir=home,
        storage=storage,
        volumes_root=vols,
        trash_fn=lambda p: trashed_calls.append(p),
    )

    listed = guard.list_external_volumes()
    assert [v["name"] for v in listed] == ["WorkSSD"], f"Expected only WorkSSD, got: {listed}"
    assert listed[0]["total_bytes"] > 0

    # API /api/space/volumes wiring
    app = create_app(
        home_dir=home,
        data_dir=tmp_path / "app_data",
        volumes_root=vols,
        session_token="ext-vol-test-token",
    )
    client = _authed_client(app)
    vol_resp = client.get("/api/space/volumes")
    assert vol_resp.status_code == 200
    vol_payload = vol_resp.json()
    assert vol_payload["count"] == 1
    assert vol_payload["volumes"][0]["name"] == "WorkSSD"

    # Hard boundaries on external volumes
    for bad_path in (
        "/Volumes",
        str(vols),
        str(work_ssd),
        str(meta_trash),
        str(meta_spot),
        str(mac_hd),
        str(mac_hd / "Users" / "dummy.txt"),
        str(tm_vol),
        str(tm_vol / "Backups.backupdb" / "snap.txt"),
        str(boot_link),
        str(escape_home),
        str(escape_home / "secret.txt"),
        str(escape_root),
    ):
        chk = guard.validate_for_trash(bad_path, scope="manual_space")
        assert not chk.allowed, f"Expected manual_space block for {bad_path}, got allowed"

    # auto_cleanup MUST still stay strictly inside HOME (reject external volume files)
    assert not guard.validate_for_trash(str(clip_mov), scope="auto_cleanup").allowed

    # Safe external files/folders pass manual_space, Quick Look, Thumbnail, Pin & Drag-and-Drop
    assert guard.validate_for_trash(str(clip_mov), scope="manual_space").allowed
    assert guard.validate_for_quicklook(str(pic_png)).allowed
    assert guard.validate_for_thumbnail(str(pic_png)).allowed
    assert not guard.validate_for_quicklook(str(meta_spot)).allowed
    assert not guard.validate_for_thumbnail(str(meta_spot)).allowed
    assert not guard.validate_for_quicklook(str(escape_home / "secret.txt")).allowed

    pin_ok, _ = guard.validate_pinned_space_dir(str(work_ssd / "Footage"))
    assert pin_ok
    pin_bad, _ = guard.validate_pinned_space_dir(str(mac_hd))
    assert not pin_bad

    scanner = SpaceScanner(guard)
    lens_res = scanner.scan_space_lens(str(work_ssd), min_large_mb=1)
    assert lens_res.breadcrumbs[0]["name"] == "WorkSSD"
    assert lens_res.breadcrumbs[0]["path"] == os.path.realpath(work_ssd)
    entry_names = {e.name for e in lens_res.top_entries}
    assert "Footage" in entry_names
    assert ".Trashes" not in entry_names
    assert ".Spotlight-V100" not in entry_names

    dup_res = scanner.scan_duplicates(str(work_ssd), min_size_kb=1)
    assert dup_res.total_groups == 1
    assert dup_res.groups[0].size_bytes == len(dup_payload)

    receipt = guard.safe_trash([str(clip_mov)], scope="manual_space")
    assert receipt.trashed_count == 1
    assert trashed_calls == [os.path.realpath(clip_mov)]
    item_res = receipt.results[0]
    assert item_res.restore_available is False
    assert item_res.needs_fda is False
    assert "外接盘废纸篓" in item_res.reason

    bridge = DesktopBridge(guard=guard)
    drop_ok = bridge.resolve_dropped_paths([str(work_ssd / "Footage")])
    assert drop_ok["ok"] is True
    assert drop_ok["display_name"] == "Footage"
    assert bridge.resolve_dropped_paths([str(mac_hd)])["ok"] is False
    assert bridge.resolve_dropped_paths([str(work_ssd / ".Trashes")])["ok"] is False

    # 2. Verify deep Container/VM & Xcode Runtime read-only notices
    ro_samples = (
        (home / "Library" / "Group Containers" / "HUAQ24HBR6.dev.orbstack" / "data.img", "container_vm_readonly", True),
        (home / ".colima" / "default" / "disk.img", "container_vm_readonly", True),
        (home / ".local" / "share" / "containers" / "storage" / "blob", "container_vm_readonly", True),
        (home / ".lima" / "default" / "diffdisk", "container_vm_readonly", True),
        (home / "Library" / "Containers" / "com.utmapp.UTM" / "Data" / "Documents" / "linux.utm" / "disk", "container_vm_readonly", False),
        (home / "Library" / "Developer" / "Xcode" / "tvOS DeviceSupport" / "17.0" / "sym", "xcode_readonly", False),
        (home / "Library" / "Developer" / "CoreSimulator" / "Profiles" / "Runtimes" / "iOS.simruntime" / "img", "xcode_readonly", True),
        (home / "Library" / "Developer" / "CoreSimulator" / "Volumes" / "iOS_21A" / "img", "xcode_readonly", True),
    )
    for sample_file, _, _ in ro_samples:
        sample_file.parent.mkdir(parents=True, exist_ok=True)
        sample_file.write_bytes(b"R" * 4096)

    cleanup_res = CleanupScanner(guard).scan_all()
    ro_by_path = {os.path.realpath(n["path"]): n for n in cleanup_res.read_only_notices}
    trashable_paths = {os.path.realpath(it.path) for it in cleanup_res.items}

    for sample_file, expected_kind, expect_cmd in ro_samples:
        # Target dir is parent of nested disk or 2 levels depending on spec
        matched = [
            (p, n) for p, n in ro_by_path.items() if os.path.realpath(sample_file).startswith(p.rstrip("/") + "/")
        ]
        assert matched, f"Expected read-only notice covering {sample_file}"
        notice_path, notice = matched[0]
        assert notice["kind"] == expected_kind
        if expect_cmd:
            assert notice["command"], f"Expected CLI command on {notice['title']}"
        assert not any(
            tp == notice_path or tp.startswith(notice_path.rstrip("/") + "/") for tp in trashable_paths
        ), f"Read-only notice leaked into trashable cleanup items: {notice_path}"
        assert not guard.validate_for_trash(notice_path, scope="auto_cleanup").allowed
        assert not guard.validate_for_trash(str(sample_file), scope="auto_cleanup").allowed

    # Verify v1.6.0 release notes extraction
    from scripts.render_release_notes import render_release_notes

    notes_16 = render_release_notes("v1.6.0", ROOT_DIR / "CHANGELOG.md")
    assert "## Klear v1.6.0 (macOS Apple Silicon & Intel)" in notes_16
    assert "External Volumes" in notes_16
    assert "OrbStack" in notes_16


def test_v170_browser_profile_caches_app_sources_and_history_contracts(tmp_path):
    """Verify v1.7.0 Chromium profile caches, app install source detection, and release notes."""
    from backend.safety_guard import SafetyGuard
    from backend.scanner_apps import AppScanner
    from backend.scanner_cleanup import CleanupScanner
    from backend.storage import StorageManager
    from scripts.render_release_notes import render_release_notes

    fake_home = tmp_path / "home"
    fake_home.mkdir()
    app_support = fake_home / "Library" / "Application Support"
    chrome_default = app_support / "Google" / "Chrome" / "Default"
    edge_profile = app_support / "Microsoft Edge" / "Profile 1"
    vivaldi_default = app_support / "Vivaldi" / "Default"
    for prof in (chrome_default, edge_profile, vivaldi_default):
        prof.mkdir(parents=True, exist_ok=True)

    # Safe Chromium technical caches (must be allowed & scanned)
    for rel, size in [
        ("Code Cache", 2048),
        ("GPUCache", 1024),
        ("GrShaderCache", 1024),
        ("GraphiteDawnCache", 512),
        ("DawnWebGPUCache", 512),
        ("ShaderCache", 512),
        ("Service Worker/ScriptCache", 1024),
        ("Service Worker/CacheStorage", 4096),
    ]:
        p = chrome_default / rel
        p.mkdir(parents=True, exist_ok=True)
        (p / "blob.bin").write_bytes(b"x" * size)

    # Edge & Vivaldi technical caches too
    (edge_profile / "GPUCache").mkdir(parents=True, exist_ok=True)
    (edge_profile / "GPUCache" / "shader.bin").write_bytes(b"e" * 1024)
    (vivaldi_default / "Code Cache").mkdir(parents=True, exist_ok=True)
    (vivaldi_default / "Code Cache" / "js.bin").write_bytes(b"v" * 1024)

    # Strictly forbidden browser user-state paths
    forbidden_paths = [
        chrome_default,
        chrome_default / "Cookies",
        chrome_default / "Login Data",
        chrome_default / "Local Storage",
        chrome_default / "IndexedDB",
        chrome_default / "Bookmarks",
        chrome_default / "History",
        chrome_default / "Extensions",
        chrome_default / "Preferences",
        chrome_default / "Service Worker" / "Database",
    ]
    for fp in forbidden_paths:
        if fp != chrome_default:
            fp.mkdir(parents=True, exist_ok=True)
            (fp / "user_state.db").write_text("secret", encoding="utf-8")

    storage = StorageManager(tmp_path / "data")
    guard = SafetyGuard(home_dir=fake_home, storage=storage, running_processes_fn=lambda: [])

    # Guard must allow technical caches under auto_cleanup and reject every forbidden state path
    assert guard.is_allowed_browser_profile_cache_path(chrome_default / "Code Cache") is True
    assert guard.is_allowed_browser_profile_cache_path(chrome_default / "Service Worker" / "CacheStorage") is True
    assert guard.validate_for_trash(str(chrome_default / "Code Cache"), scope="auto_cleanup").allowed is True
    for fp in forbidden_paths:
        assert guard.is_allowed_browser_profile_cache_path(fp) is False
        chk_fp = guard.validate_for_trash(str(fp), scope="auto_cleanup")
        assert chk_fp.allowed is False

    # CleanupScanner should surface safe browser technical caches & gate CacheStorage behind medium/unchecked
    cleanup_scanner = CleanupScanner(guard)
    items = cleanup_scanner._scan_browser_profile_caches()
    by_path = {os.path.realpath(it.path): it for it in items}
    code_cache_real = os.path.realpath(str(chrome_default / "Code Cache"))
    sw_cache_real = os.path.realpath(str(chrome_default / "Service Worker" / "CacheStorage"))
    assert code_cache_real in by_path
    assert by_path[code_cache_real].risk_level == "low"
    assert by_path[code_cache_real].default_checked is True
    sw_cache = by_path[sw_cache_real]
    assert sw_cache.risk_level == "medium"
    assert sw_cache.default_checked is False
    assert os.path.realpath(str(edge_profile / "GPUCache")) in by_path
    assert os.path.realpath(str(vivaldi_default / "Code Cache")) in by_path
    for fp in forbidden_paths:
        assert os.path.realpath(str(fp)) not in by_path

    # AppScanner install source detection (MAS / Homebrew Cask / Standalone)
    apps_dir = tmp_path / "Applications"
    apps_dir.mkdir()
    caskroom = tmp_path / "Caskroom"
    caskroom.mkdir()

    mas_app = apps_dir / "MasDemo.app"
    (mas_app / "Contents" / "_MASReceipt").mkdir(parents=True)
    (mas_app / "Contents" / "Info.plist").write_text(
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">'
        '<plist version="1.0"><dict>'
        "<key>CFBundleName</key><string>MasDemo</string>"
        "<key>CFBundleIdentifier</key><string>com.example.masdemo</string>"
        "</dict></plist>",
        encoding="utf-8",
    )
    (mas_app / "Contents" / "_MASReceipt" / "receipt").write_bytes(b"receipt")

    cask_meta_dir = caskroom / "brew-demo" / ".metadata" / "1.2.3" / "20261215" / "Casks"
    cask_meta_dir.mkdir(parents=True)
    (cask_meta_dir / "brew-demo.rb").write_text('cask "brew-demo" do\n  app "BrewDemo.app"\nend\n', encoding="utf-8")
    brew_target = caskroom / "brew-demo" / "1.2.3" / "BrewDemo.app"
    (brew_target / "Contents").mkdir(parents=True)
    (brew_target / "Contents" / "Info.plist").write_text(
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">'
        '<plist version="1.0"><dict>'
        "<key>CFBundleName</key><string>BrewDemo</string>"
        "<key>CFBundleIdentifier</key><string>com.example.brewdemo</string>"
        "</dict></plist>",
        encoding="utf-8",
    )
    (apps_dir / "BrewDemo.app").symlink_to(brew_target)

    standalone_app = apps_dir / "StandaloneDemo.app"
    (standalone_app / "Contents").mkdir(parents=True)
    (standalone_app / "Contents" / "Info.plist").write_text(
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">'
        '<plist version="1.0"><dict>'
        "<key>CFBundleName</key><string>StandaloneDemo</string>"
        "<key>CFBundleIdentifier</key><string>com.example.standalone</string>"
        "</dict></plist>",
        encoding="utf-8",
    )

    app_scanner = AppScanner(guard, app_dirs=[apps_dir], caskroom_dirs=[caskroom])
    scanned = app_scanner.scan_installed_apps()
    by_name = {a.name: a for a in scanned.items}
    assert by_name["MasDemo"].install_source == "app_store"
    assert by_name["MasDemo"].brew_cask_token is None
    assert by_name["BrewDemo"].install_source == "homebrew_cask"
    assert by_name["BrewDemo"].brew_cask_token == "brew-demo"
    assert by_name["BrewDemo"].brew_uninstall_command == "brew uninstall --cask brew-demo"
    assert by_name["StandaloneDemo"].install_source == "standalone"

    notes_17 = render_release_notes("v1.7.0", ROOT_DIR / "CHANGELOG.md")
    assert "## Klear v1.7.0 (macOS Apple Silicon & Intel)" in notes_17
    assert "Chromium" in notes_17
    assert "Homebrew Cask" in notes_17


def test_v171_audit_regressions(tmp_path):
    """Regression coverage for all v1.7.1 P0/P1/P2 audit fixes across backend, guards, packaging & docs."""
    import json
    import urllib.request
    from fastapi.testclient import TestClient
    from backend.app import create_app
    from backend.safety_guard import SafetyGuard, BROWSER_PROFILE_SUBDIRS, BROWSER_PROCESS_HINTS
    from backend.scanner_cleanup import CleanupScanner
    from backend.scanner_leftovers import build_installed_app_index
    from backend.scanner_dev_artifacts import DevArtifactsScanner
    from backend.scanner_ai_models import AIModelsScanner
    from backend import system_info
    from scripts.render_cask import render_cask_text
    from scripts.render_release_notes import render_release_notes

    home = tmp_path / "home"
    data = tmp_path / "data"
    apps_dir = tmp_path / "Applications"
    vol_root = tmp_path / "Volumes"
    ext_vol = vol_root / "WorkSSD"
    ext_vol.mkdir(parents=True)
    home.mkdir(parents=True)
    data.mkdir(parents=True)
    apps_dir.mkdir(parents=True)

    guard = SafetyGuard(
        home_dir=home,
        app_dirs=[apps_dir],
        volumes_root=vol_root,
    )

    # 1. External volume high-risk protection & case-mismatched paths
    assert guard.resolve_external_volume_root(os.path.realpath(ext_vol)) is not None
    assert guard.resolve_external_volume_root(os.path.realpath(vol_root).lower() + "/workssd/Project") is not None
    for rel_bad in (
        "repo/.git/HEAD",
        "vm/disk.vmdk",
        "vm/mac.pvm/config.pvs",
        "docker/Docker.raw",
        "apps/MyApp.app/Contents/Info.plist",
        "lib/libfoo.dylib",
        "lib/Foo.framework/Versions/A/Foo",
    ):
        assert guard.is_high_risk_protected(str(ext_vol / rel_bad), "manual_space") is not None

    # Browser profile cache path case-insensitive match + Chromium/Vivaldi registration
    assert "chromium" in BROWSER_PROFILE_SUBDIRS and "vivaldi" in BROWSER_PROFILE_SUBDIRS
    assert any("chromium" in entry[0] for entry in BROWSER_PROCESS_HINTS)
    chrome_cache = home / "Library" / "Application Support" / "Chromium" / "Default" / "Code Cache"
    chrome_cache.mkdir(parents=True)
    assert guard.is_allowed_browser_profile_cache_path(str(chrome_cache).lower()) is True
    assert CleanupScanner(guard)._resolve_quit_capability("Chromium Helper (GPU)") == (False, None)

    # 2. dev_artifact_cleanup: .venv host symlink OK, ~/.ssh symlink blocked, node_modules/.app OK, external symlink OK
    proj = home / "code" / "demo"
    venv_bin = proj / ".venv" / "bin"
    venv_bin.mkdir(parents=True)
    (proj / "pyproject.toml").write_text("[project]\nname='demo'\n", encoding="utf-8")
    (proj / ".venv" / "pyvenv.cfg").write_text("home = /usr/bin\n", encoding="utf-8")
    (proj / "package.json").write_text('{"name":"demo"}', encoding="utf-8")
    host_py = tmp_path / "opt_python" / "python3"
    host_py.parent.mkdir(parents=True)
    host_py.write_text("#!/bin/sh\n", encoding="utf-8")
    (venv_bin / "python3").symlink_to(host_py)
    assert guard.validate_for_trash(str(proj / ".venv"), scope="dev_artifact_cleanup").allowed is True

    ssh_dir = home / ".ssh"
    ssh_dir.mkdir(parents=True)
    (ssh_dir / "id_ed25519").write_text("SECRET", encoding="utf-8")
    bad_nm = proj / "node_modules"
    bad_nm.mkdir(parents=True)
    (bad_nm / "escape").symlink_to(ssh_dir)
    assert guard.validate_for_trash(str(bad_nm), scope="dev_artifact_cleanup").allowed is False

    good_nm = home / "code" / "electron-app" / "node_modules"
    electron_app = good_nm / "electron" / "dist" / "Electron.app" / "Contents"
    electron_app.mkdir(parents=True)
    (electron_app / "Info.plist").write_text("<plist></plist>", encoding="utf-8")
    assert guard.is_high_risk_protected(str(good_nm / "electron" / "dist" / "Electron.app"), "dev_artifact_cleanup") is None

    ext_folder = ext_vol / "archive"
    ext_target = ext_folder / "real_file.bin"
    ext_folder.mkdir(parents=True)
    ext_target.write_bytes(b"1234")
    (ext_folder / "alias.bin").symlink_to(ext_target)
    assert guard.validate_for_trash(str(ext_folder), scope="manual_space").allowed is True

    # 3. Leftover index follows .app symlinks; is_protected_app_bundle has distinct symlink reason
    cask_app = tmp_path / "Caskroom" / "demo" / "Demo.app"
    (cask_app / "Contents").mkdir(parents=True)
    (cask_app / "Contents" / "Info.plist").write_text(
        '<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.caskdemo</string></dict></plist>',
        encoding="utf-8",
    )
    linked_app = apps_dir / "Demo.app"
    linked_app.symlink_to(cask_app)
    idx = build_installed_app_index([apps_dir])
    assert "com.example.caskdemo" in idx.bundle_ids
    sym_reason = guard.is_protected_app_bundle(str(linked_app), os.path.realpath(linked_app))
    assert sym_reason is not None and "软链接" in sym_reason and "Apple 系统" not in sym_reason

    # 4. DevArtifactsScanner & AIModelsScanner 4-arg progress_cb + nested library/node_modules
    pkg_nm = home / "monorepo" / "packages" / "library" / "node_modules" / "pkg"
    pkg_nm.mkdir(parents=True)
    (home / "monorepo" / "packages" / "library" / "package.json").write_text('{"name":"lib"}', encoding="utf-8")
    (pkg_nm / "bundle.js").write_bytes(b"x" * (1200 * 1024))
    dev_calls = []
    dev_res = DevArtifactsScanner(guard).scan(
        root_path=str(home / "monorepo"),
        min_size_bytes=1024 * 1024,
        progress_cb=lambda phase, cur, files, bts: dev_calls.append((phase, cur, files, bts)),
    )
    assert any("packages/library/node_modules" in it.path for it in dev_res.items)
    assert dev_calls and all(len(c) == 4 and isinstance(c[2], int) and isinstance(c[3], int) for c in dev_calls)

    ai_calls = []
    AIModelsScanner(guard).scan(progress_cb=lambda phase, cur, files, bts: ai_calls.append((phase, cur, files, bts)))
    assert ai_calls and all(len(c) == 4 and isinstance(c[2], int) and isinstance(c[3], int) for c in ai_calls)

    # 5. Update checker builds explicit ProxyHandler + HTTPSHandler opener
    seen_handlers = []

    class _FakeResp:
        def __enter__(self):
            return self
        def __exit__(self, *a):
            return False
        def read(self, n=-1):
            return json.dumps({"tag_name": "v1.7.1", "html_url": "https://example.com", "body": ""}).encode("utf-8")

    class _FakeOpener:
        def open(self, req, timeout=8):
            return _FakeResp()

    orig_build_opener = urllib.request.build_opener
    orig_proxy_map = system_info._resolve_system_proxy_map
    try:
        system_info._resolve_system_proxy_map = lambda: {"http": "http://127.0.0.1:7890", "https": "http://127.0.0.1:7890"}
        def _cap_opener(*handlers):
            seen_handlers.extend(handlers)
            return _FakeOpener()
        urllib.request.build_opener = _cap_opener
        upd = system_info.check_github_latest_release("1.7.1")
    finally:
        urllib.request.build_opener = orig_build_opener
        system_info._resolve_system_proxy_map = orig_proxy_map
    assert upd["latest_version"] == "1.7.1"
    assert any(isinstance(h, urllib.request.ProxyHandler) for h in seen_handlers)
    assert any(isinstance(h, urllib.request.HTTPSHandler) for h in seen_handlers)

    # 6. /api/report/export real keys & single /api/scan/ai-models route
    tok = "v171-test-token"
    app = create_app(home_dir=home, data_dir=data, app_dirs=[apps_dir], session_token=tok)
    ai_routes = [r for r in app.routes if getattr(r, "path", None) == "/api/scan/ai-models"]
    assert len(ai_routes) == 1
    client = TestClient(app)
    rep = client.get("/api/report/export", headers={"X-Klear-Token": tok, "Host": "127.0.0.1:18765"})
    assert rep.status_code == 200
    body = rep.json()
    summary = body["summary"]
    assert "full_disk_access" in summary["system"]
    assert "model" in summary["system"] and "chip" in summary["system"]
    assert "system_proxy_enabled" in summary["network"]

    # 7. Packaging, cask zap, start.command & release notes
    start_cmd = (ROOT_DIR / "start.command").read_text(encoding="utf-8")
    assert "PIL" not in start_cmd
    cask_txt = render_cask_text("1.7.1", "a" * 64, "b" * 64)
    for zap_item in (
        "~/Library/Logs/Klear",
        "~/Library/Caches/com.klear.app",
        "~/Library/WebKit/com.klear.app",
        "~/Library/Saved Application State/com.klear.app.savedState",
    ):
        assert zap_item in cask_txt
    notes_171 = render_release_notes("v1.7.1", ROOT_DIR / "CHANGELOG.md")
    assert "## Klear v1.7.1 (macOS Apple Silicon & Intel)" in notes_171
    assert "External Volumes" in notes_171 or "external" in notes_171.lower()


def test_v180_tcc_ide_caches_and_update_metadata(tmp_path):
    """Regression coverage for v1.8.0 TCC transparency, AI IDE/creative caches, .xip, and update panel metadata."""
    import json
    import platform
    import urllib.request
    from backend.safety_guard import SafetyGuard
    from backend.scanner_cleanup import CleanupScanner
    from backend.scanner_space import SpaceScanner
    from backend import system_info
    from scripts.render_release_notes import render_release_notes

    home = tmp_path / "home"
    apps_dir = tmp_path / "Applications"
    home.mkdir(parents=True)
    apps_dir.mkdir(parents=True)

    # 1. AI IDE & Creative App technical caches allowlist vs hard-locked configs/vaults
    cursor_gpu = home / "Library" / "Application Support" / "Cursor" / "GPUCache"
    cursor_user = home / "Library" / "Application Support" / "Cursor" / "User" / "settings.json"
    code_vsix = home / "Library" / "Application Support" / "Code" / "CachedExtensionVSIXs"
    code_db = home / "Library" / "Application Support" / "Code" / "globalStorage" / "state.vscdb"
    windsurf_cc = home / "Library" / "Application Support" / "Windsurf" / "Code Cache"
    figma_cc = home / "Library" / "Application Support" / "Figma" / "Code Cache"
    notion_gpu = home / "Library" / "Application Support" / "Notion" / "GPUCache"
    notion_cookies = home / "Library" / "Application Support" / "Notion" / "Cookies"
    obsidian_cache = home / "Library" / "Application Support" / "obsidian" / "Cache"
    obsidian_ls = home / "Library" / "Application Support" / "obsidian" / "Local Storage"
    adobe_mc = home / "Library" / "Application Support" / "Adobe" / "Common" / "Media Cache"
    adobe_pk = home / "Library" / "Application Support" / "Adobe" / "Common" / "Peak Files"

    for d in (cursor_gpu, code_vsix, windsurf_cc, figma_cc, notion_gpu, obsidian_cache, obsidian_ls, adobe_mc, adobe_pk):
        d.mkdir(parents=True)
        (d / "blob.bin").write_bytes(b"a" * 4096)
    cursor_user.parent.mkdir(parents=True)
    cursor_user.write_text('{"editor.fontSize": 14}', encoding="utf-8")
    code_db.parent.mkdir(parents=True)
    code_db.write_bytes(b"SQLITE")
    notion_cookies.parent.mkdir(parents=True, exist_ok=True)
    notion_cookies.write_bytes(b"COOKIE")

    # Downloads: old .xip allowed (medium risk), .txt rejected
    dl = home / "Downloads"
    dl.mkdir(parents=True)
    old_xip = dl / "Xcode_16.xip"
    old_xip.write_bytes(b"x" * 4096)
    old_ts = time.time() - (20 * 86400)
    os.utime(old_xip, (old_ts, old_ts))
    dl_txt = dl / "notes.txt"
    dl_txt.write_text("keep me", encoding="utf-8")
    os.utime(dl_txt, (old_ts, old_ts))

    # Simulate running Cursor process
    guard = SafetyGuard(
        home_dir=home,
        app_dirs=[apps_dir],
        running_processes_fn=lambda: [(9001, "Cursor", "/Applications/Cursor.app/Contents/MacOS/Cursor")],
        open_files_fn=lambda _p: [],
    )
    for ok_dir in (cursor_gpu, code_vsix, windsurf_cc, figma_cc, notion_gpu, obsidian_cache):
        assert guard.is_allowed_ide_creative_cache_path(ok_dir) is True
        assert guard.validate_for_scan(str(ok_dir), scope="auto_cleanup").allowed is True
    for bad_target in (cursor_user, code_db, notion_cookies, obsidian_ls, cursor_gpu.parent):
        assert guard.is_allowed_ide_creative_cache_path(bad_target) is False
        assert guard.validate_for_scan(str(bad_target), scope="auto_cleanup").allowed is False

    assert guard.validate_for_scan(str(old_xip), scope="auto_cleanup").allowed is True
    assert guard.validate_for_scan(str(dl_txt), scope="auto_cleanup").allowed is False

    # 2. CleanupScanner live progress + TCC restricted directory probe + SpaceScanner TCC tracking
    tcc_mail = home / "Library" / "Mail"
    tcc_mail.mkdir(parents=True)
    (tcc_mail / "V10").mkdir()
    os.chmod(tcc_mail, 0o000)
    try:
        prog_events = []
        clean_res = CleanupScanner(guard).scan_all(
            progress_cb=lambda phase, cur, cnt, bts: prog_events.append((phase, cur, cnt, bts))
        )
        assert prog_events and all(len(e) == 4 and isinstance(e[2], int) and isinstance(e[3], int) for e in prog_events)
        assert clean_res.needs_fda is True
        assert any(t["display_path"] == "~/Library/Mail" for t in clean_res.tcc_restricted_dirs)

        by_path = {os.path.realpath(it.path): it for it in clean_res.items}
        c_item = by_path[os.path.realpath(cursor_gpu)]
        assert c_item.is_blocked is True
        assert c_item.can_graceful_quit is True
        assert c_item.running_bundle_id == "com.todesktop.230313mzl4w4u92"
        assert c_item.default_checked is False

        v_item = by_path[os.path.realpath(code_vsix)]
        assert v_item.is_blocked is False and v_item.default_checked is True and v_item.category == "dev_ai_cache"
        o_item = by_path[os.path.realpath(obsidian_cache)]
        assert o_item.is_blocked is False and o_item.category == "app_residuals"
        assert by_path[os.path.realpath(adobe_mc)].risk_level == "medium"
        assert by_path[os.path.realpath(adobe_mc)].default_checked is False
        assert by_path[os.path.realpath(adobe_pk)].risk_level == "medium"
        xip_item = by_path[os.path.realpath(old_xip)]
        assert xip_item.category == "old_installers" and xip_item.risk_level == "medium" and xip_item.default_checked is False

        space_res = SpaceScanner(guard).scan_space_lens(target_dir=str(home / "Library"), min_large_mb=1)
        assert space_res.skipped_permission_count >= 1
        assert any(t["display_path"] == "~/Library/Mail" and "Mail" in t["label"] for t in space_res.tcc_restricted_dirs)
    finally:
        os.chmod(tcc_mail, 0o700)

    # 3. Upgraded update metadata (arch-matched DMG allowlist, sanitized release notes, brew upgrade)
    expected_arch = "arm64" if platform.machine().lower() in ("arm64", "aarch64") else "x86_64"
    good_dmg_url = f"https://github.com/dluci8441-a11y/Klear/releases/download/v1.9.0/Klear-v1.9.0-{expected_arch}.dmg"
    evil_dmg_url = f"https://evil.example.com/Klear-v1.9.0-{expected_arch}.dmg"

    def _run_update_mock(payload_dict):
        class _FakeResp:
            status = 200
            def __enter__(self):
                return self
            def __exit__(self, *a):
                return False
            def read(self, n=-1):
                return json.dumps(payload_dict).encode("utf-8")

        class _FakeOpener:
            def open(self, req, timeout=8):
                return _FakeResp()

        orig_build = urllib.request.build_opener
        orig_proxy = system_info._resolve_system_proxy_map
        try:
            system_info._resolve_system_proxy_map = lambda: {}
            urllib.request.build_opener = lambda *h: _FakeOpener()
            return system_info.check_github_latest_release("1.8.0")
        finally:
            urllib.request.build_opener = orig_build
            system_info._resolve_system_proxy_map = orig_proxy

    upd_ok = _run_update_mock(
        {
            "tag_name": "v1.9.0",
            "html_url": "https://github.com/dluci8441-a11y/Klear/releases/tag/v1.9.0",
            "published_at": "2026-12-30T10:00:00Z",
            "body": "## Highlights\n<b>TCC Notice</b>\n- Faster scan",
            "assets": [{"name": f"Klear-v1.9.0-{expected_arch}.dmg", "browser_download_url": good_dmg_url}],
        }
    )
    assert upd_ok["has_update"] is True
    assert upd_ok["arch"] == expected_arch
    assert upd_ok["dmg_url"] == good_dmg_url
    assert upd_ok["dmg_filename"] == f"Klear-v1.9.0-{expected_arch}.dmg"
    assert "TCC Notice" in upd_ok["release_notes"] and "<b>" not in upd_ok["release_notes"]
    assert upd_ok["brew_upgrade_command"] == "brew upgrade --cask klear"

    upd_evil = _run_update_mock(
        {
            "tag_name": "v1.9.0",
            "html_url": "https://evil.example.com/releases",
            "assets": [{"name": f"Klear-v1.9.0-{expected_arch}.dmg", "browser_download_url": evil_dmg_url}],
        }
    )
    assert upd_evil["dmg_url"] == ""
    assert upd_evil["release_url"] == "https://github.com/dluci8441-a11y/Klear/releases"

    notes_180 = render_release_notes("v1.8.0", ROOT_DIR / "CHANGELOG.md")
    assert "## Klear v1.8.0 (macOS Apple Silicon & Intel)" in notes_180
    assert "TCC" in notes_180 and "Cursor" in notes_180













