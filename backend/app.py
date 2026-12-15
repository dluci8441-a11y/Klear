"""FastAPI application entry point for Klear (strictly 127.0.0.1 local binding)."""

from __future__ import annotations

import json
import logging
import os
import re
import secrets
import subprocess
import sys
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Literal

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles

from .models import (
    ConfigImportRequest,
    DomainProbeRequest,
    DuplicateScanRequest,
    ExclusionRequest,
    LaunchAgentToggleRequest,
    PathRequest,
    PreferencesPayload,
    QuitAppRequest,
    ReleaseOpenRequest,
    RestoreRequest,
    SimilarImageScanRequest,
    TrashRequest,
)
from .network_doctor import NetworkDoctor
from .safety_guard import SafetyGuard, format_bytes
from .scanner_apps import AppScanner, extract_app_icon_png
from .scanner_ai_models import AIModelsScanner
from .scanner_chat import ChatAppScanner
from .scanner_cleanup import CleanupScanner
from .scanner_dev_artifacts import DevArtifactsScanner
from .scanner_launch_agents import LaunchAgentScanner
from .scanner_leftovers import LeftoverScanner
from .scanner_space import ScanCancelledError, SpaceScanner
from .storage import StorageManager
from .system_info import (
    check_github_latest_release,
    get_hardware_details,
    get_overview_snapshot,
    invalidate_trash_cache,
)

THUMBNAIL_MIME_MAP: dict[str, str] = {
    ".webp": "image/webp",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".gif": "image/gif",
    ".heic": "image/heic",
    ".heif": "image/heif",
}


def _configure_klear_logger() -> logging.Logger:
    logger = logging.getLogger("klear")
    if logger.handlers:
        return logger
    logger.setLevel(logging.INFO)
    try:
        log_dir = Path.home() / "Library" / "Logs" / "Klear"
        log_dir.mkdir(parents=True, exist_ok=True)
        fh = logging.FileHandler(log_dir / "klear.log", encoding="utf-8")
        fh.setFormatter(logging.Formatter("%(asctime)s [%(levelname)s] %(message)s"))
        logger.addHandler(fh)
    except OSError:
        sh = logging.StreamHandler()
        sh.setFormatter(logging.Formatter("%(asctime)s [%(levelname)s] %(message)s"))
        logger.addHandler(sh)
    return logger


_KLEAR_LOGGER = _configure_klear_logger()


def _transcode_heic_thumbnail_jpeg(real_path: str, max_px: int = 384) -> bytes | None:
    """Decode HEIC/HEIF via macOS Quartz into a small JPEG thumbnail for universal browser display."""
    try:
        import Foundation
        import Quartz
    except ImportError:
        return None
    try:
        url = Foundation.NSURL.fileURLWithPath_(real_path)
        src = Quartz.CGImageSourceCreateWithURL(url, None)
        if src is None:
            return None
        thumb_opts = {
            Quartz.kCGImageSourceCreateThumbnailFromImageAlways: True,
            Quartz.kCGImageSourceCreateThumbnailWithTransform: True,
            Quartz.kCGImageSourceThumbnailMaxPixelSize: int(max_px),
        }
        cg_img = Quartz.CGImageSourceCreateThumbnailAtIndex(src, 0, thumb_opts)
        if cg_img is None:
            return None
        data = Foundation.NSMutableData.data()
        dest = Quartz.CGImageDestinationCreateWithData(data, "public.jpeg", 1, None)
        if dest is None:
            return None
        Quartz.CGImageDestinationAddImage(
            dest, cg_img, {Quartz.kCGImageDestinationLossyCompressionQuality: 0.82}
        )
        if not Quartz.CGImageDestinationFinalize(dest):
            return None
        return bytes(data)
    except Exception:
        return None

def _resolve_frontend_dir() -> Path:
    if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
        return Path(sys._MEIPASS) / "frontend"
    return Path(__file__).resolve().parent.parent / "frontend"


FRONTEND_DIR = _resolve_frontend_dir()


def _read_app_version() -> str:
    candidates: list[Path] = []
    if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
        candidates.append(Path(sys._MEIPASS) / "VERSION")
    candidates.append(Path(__file__).resolve().parent.parent / "VERSION")
    for cand in candidates:
        try:
            if cand.is_file():
                raw = cand.read_text(encoding="utf-8").strip().lstrip("v")
                if raw:
                    return raw
        except OSError:
            continue
    return "1.0.1"


APP_VERSION = _read_app_version()


def create_app(
    home_dir: Path | str | None = None,
    data_dir: Path | str | None = None,
    app_dirs: list[Path] | None = None,
    session_token: str | None = None,
    allowed_port: int | None = None,
    boot_nonce: str | None = None,
    boot_nonce_ttl: float = 45.0,
    volumes_root: Path | str | None = None,
) -> FastAPI:
    storage = StorageManager(data_dir=data_dir)
    guard = SafetyGuard(home_dir=home_dir, storage=storage, app_dirs=app_dirs, volumes_root=volumes_root)
    cleanup_scanner = CleanupScanner(guard=guard)
    chat_scanner = ChatAppScanner(guard=guard)
    dev_artifacts_scanner = DevArtifactsScanner(guard=guard)
    ai_models_scanner = AIModelsScanner(guard=guard)
    space_scanner = SpaceScanner(guard=guard)
    leftover_scanner = LeftoverScanner(guard=guard, app_dirs=app_dirs)
    app_scanner = AppScanner(guard=guard, app_dirs=app_dirs)
    launch_agent_scanner = LaunchAgentScanner(guard=guard)
    network_doctor = NetworkDoctor(home_dir=guard.home_dir)

    resolved_token = (
        session_token
        or os.environ.get("KLEAR_TOKEN")
        or secrets.token_urlsafe(32)
    )
    resolved_nonce = (
        boot_nonce
        or os.environ.get("KLEAR_BOOT_NONCE")
        or secrets.token_urlsafe(32)
    )
    env_allowed_port = os.environ.get("KLEAR_ALLOWED_PORT")
    resolved_port = (
        allowed_port
        if allowed_port is not None
        else (int(env_allowed_port) if env_allowed_port and env_allowed_port.isdigit() else None)
    )

    app = FastAPI(
        title="Klear",
        description="macOS 本地安全清理、空间分析与代理网络优化工具",
        version=APP_VERSION,
    )

    # Store instances on app.state for testability & cancellation
    app.state.guard = guard
    app.state.storage = storage
    app.state.cleanup_scanner = cleanup_scanner
    app.state.chat_scanner = chat_scanner
    app.state.dev_artifacts_scanner = dev_artifacts_scanner
    app.state.space_scanner = space_scanner
    app.state.leftover_scanner = leftover_scanner
    app.state.app_scanner = app_scanner
    app.state.launch_agent_scanner = launch_agent_scanner
    app.state.network_doctor = network_doctor
    app.state.session_token = resolved_token
    app.state.boot_nonce = resolved_nonce
    app.state.boot_nonce_expires_at = time.monotonic() + float(boot_nonce_ttl)
    app.state.boot_nonce_used = False
    app.state.boot_nonce_lock = threading.Lock()
    app.state.allowed_port = resolved_port
    app.state.active_cancels = {}
    app.state.pre_cancels = {}
    app.state.cancel_lock = threading.Lock()
    app.state.scan_progress = {}
    app.state.progress_lock = threading.Lock()

    _SCAN_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
    _MAX_PROGRESS_ENTRIES = 32
    _PRE_CANCEL_TTL = 15.0
    _MAX_PRE_CANCELS = 128

    def _init_progress(sid: str, phase: str = "准备扫描") -> tuple[Any, Any]:
        entry = {
            "scan_id": sid,
            "phase": phase,
            "current_item": "",
            "files_scanned": 0,
            "bytes_scanned": 0,
            "bytes_human": "0 B",
            "done": False,
            "found": True,
            "updated_at": time.monotonic(),
        }
        with app.state.progress_lock:
            app.state.scan_progress.pop(sid, None)
            app.state.scan_progress[sid] = entry
            while len(app.state.scan_progress) > _MAX_PROGRESS_ENTRIES:
                done_key = next(
                    (k for k, v in app.state.scan_progress.items() if k != sid and v.get("done")),
                    None,
                )
                evict_key = done_key if done_key is not None else next(iter(app.state.scan_progress))
                app.state.scan_progress.pop(evict_key, None)

        def _report(phase_text: str, current_item: str = "", files_scanned: int = 0, bytes_scanned: int = 0) -> None:
            safe_bytes = max(0, int(bytes_scanned))
            safe_files = max(0, int(files_scanned))
            with app.state.progress_lock:
                cur = app.state.scan_progress.get(sid)
                if cur is not entry:
                    return
                cur["phase"] = str(phase_text or "")[:64]
                cur["current_item"] = str(current_item or "")[:80]
                mono_files = max(int(cur.get("files_scanned") or 0), safe_files)
                mono_bytes = max(int(cur.get("bytes_scanned") or 0), safe_bytes)
                cur["files_scanned"] = mono_files
                cur["bytes_scanned"] = mono_bytes
                cur["bytes_human"] = format_bytes(mono_bytes)
                cur["updated_at"] = time.monotonic()

        def _finish() -> None:
            with app.state.progress_lock:
                cur = app.state.scan_progress.get(sid)
                if cur is entry:
                    cur["done"] = True
                    cur["updated_at"] = time.monotonic()

        return _report, _finish

    def _prune_pre_cancels_locked(now: float) -> None:
        expired = [k for k, ts in app.state.pre_cancels.items() if (now - ts) > _PRE_CANCEL_TTL]
        for k in expired:
            app.state.pre_cancels.pop(k, None)
        while len(app.state.pre_cancels) > _MAX_PRE_CANCELS:
            app.state.pre_cancels.pop(next(iter(app.state.pre_cancels)), None)

    def _register_cancel(scan_id: str | None = None) -> tuple[str, threading.Event]:
        raw_sid = str(scan_id or "").strip()
        sid = raw_sid if _SCAN_ID_RE.fullmatch(raw_sid) else uuid.uuid4().hex[:12]
        ev = threading.Event()
        now = time.monotonic()
        with app.state.cancel_lock:
            old_ev = app.state.active_cancels.get(sid)
            if old_ev is not None:
                old_ev.set()
            app.state.active_cancels[sid] = ev
            _prune_pre_cancels_locked(now)
            pre_ts = app.state.pre_cancels.pop(sid, None)
            if pre_ts is not None and (now - pre_ts) <= _PRE_CANCEL_TTL:
                ev.set()
        return sid, ev

    def _unregister_cancel(sid: str, ev: threading.Event | None = None) -> None:
        with app.state.cancel_lock:
            if ev is None or app.state.active_cancels.get(sid) is ev:
                app.state.active_cancels.pop(sid, None)

    def cancel_all_scans(scan_id: str | None = None) -> None:
        now = time.monotonic()
        with app.state.cancel_lock:
            _prune_pre_cancels_locked(now)
            if scan_id:
                sid = str(scan_id).strip()
                ev = app.state.active_cancels.get(sid)
                if ev is not None:
                    ev.set()
                elif _SCAN_ID_RE.fullmatch(sid):
                    app.state.pre_cancels[sid] = now
                    _prune_pre_cancels_locked(now)
            else:
                for ev in list(app.state.active_cancels.values()):
                    ev.set()

    app.state.cancel_all_scans = cancel_all_scans
    app.state.close_quicklook = guard.close_quicklook

    _HOST_RE = re.compile(r"^(?:127\.0\.0\.1|localhost)(?::\d+)?$", re.IGNORECASE)
    _IMG_COOKIE_ALLOW_PATHS = ("/api/preview/thumbnail", "/api/preview/app-icon", "/api/auth/session")
    _CSP_POLICY = (
        "default-src 'self'; "
        "script-src 'self'; "
        "style-src 'self' 'unsafe-inline'; "
        "img-src 'self' data:; "
        "font-src 'self'; "
        "connect-src 'self'; "
        "object-src 'none'; "
        "frame-ancestors 'none'; "
        "base-uri 'self'"
    )
    _CSP_POLICY_DESKTOP = _CSP_POLICY.replace("script-src 'self';", "script-src 'self' 'unsafe-eval';", 1)

    def _apply_security_headers(resp: JSONResponse | FileResponse | Any, desktop_webview: bool = False) -> Any:
        resp.headers["X-Content-Type-Options"] = "nosniff"
        resp.headers["Referrer-Policy"] = "no-referrer"
        resp.headers["X-Frame-Options"] = "DENY"
        resp.headers["Content-Security-Policy"] = _CSP_POLICY_DESKTOP if desktop_webview else _CSP_POLICY
        return resp

    @app.middleware("http")
    async def local_security_middleware(request: Request, call_next: Any) -> Any:
        host_hdr = (request.headers.get("host") or "").strip()
        host_low = host_hdr.lower()
        if resolved_port is not None:
            valid_hosts = {f"127.0.0.1:{resolved_port}", f"localhost:{resolved_port}"}
            host_ok = host_low in valid_hosts
        else:
            host_ok = bool(_HOST_RE.fullmatch(host_low))
        if not host_ok:
            return _apply_security_headers(
                JSONResponse(
                    status_code=403,
                    content={"detail": "非法的本地 Host 请求头，已拦截"},
                )
            )

        origin_hdr = (request.headers.get("origin") or "").strip()
        if origin_hdr:
            if origin_hdr.lower() != f"http://{host_low}":
                return _apply_security_headers(
                    JSONResponse(
                        status_code=403,
                        content={"detail": "跨源请求已被本地安全策略拒绝"},
                    )
                )

        fetch_site = (request.headers.get("sec-fetch-site") or "").strip().lower()
        if fetch_site and fetch_site not in ("same-origin", "none"):
            return _apply_security_headers(
                JSONResponse(
                    status_code=403,
                    content={"detail": "跨站请求已被本地安全策略拒绝"},
                )
            )

        req_path = request.url.path
        if req_path.startswith("/api/"):
            hdr_token = request.headers.get("x-klear-token") or ""
            header_ok = bool(hdr_token and secrets.compare_digest(hdr_token, resolved_token))
            if req_path in _IMG_COOKIE_ALLOW_PATHS:
                cookie_token = request.cookies.get("klear_session") or ""
                cookie_ok = bool(cookie_token and secrets.compare_digest(cookie_token, resolved_token))
                if not (header_ok or cookie_ok):
                    return _apply_security_headers(
                        JSONResponse(
                            status_code=401,
                            content={"detail": "缺少或无效的本地会话令牌"},
                        )
                    )
            elif not header_ok:
                return _apply_security_headers(
                    JSONResponse(
                        status_code=401,
                        content={"detail": "缺少或无效的本地会话令牌"},
                    )
                )

        response = await call_next(request)
        desktop_webview = bool(
            req_path == "/"
            and request.query_params.get("desktop") == "1"
            and getattr(response, "status_code", 0) == 200
        )
        return _apply_security_headers(response, desktop_webview=desktop_webview)

    @app.exception_handler(Exception)
    def unhandled_exception_handler(request: Request, exc: Exception) -> JSONResponse:
        _KLEAR_LOGGER.exception("Unhandled error on %s %s", request.method, request.url.path, exc_info=exc)
        return JSONResponse(
            status_code=500,
            content={"detail": "本机操作暂时未能完成，请检查目录权限或稍后重试"},
        )

    @app.get("/api/health")
    def health() -> dict[str, Any]:
        return {
            "status": "ok",
            "app": "Klear",
            "host_binding": "127.0.0.1",
            "telemetry": "zero",
        }

    @app.get("/api/auth/session")
    def auth_session() -> JSONResponse:
        return JSONResponse(
            content={"token": resolved_token},
            headers={"Cache-Control": "no-store"},
        )

    @app.get("/api/overview")
    def overview() -> dict[str, Any]:
        snap = get_overview_snapshot(guard, network_doctor)
        snap["app_version"] = APP_VERSION
        return snap

    @app.get("/api/ui/emblems")
    def ui_emblems() -> dict[str, Any]:
        emblem_dir = _resolve_frontend_dir() / "assets" / "emblems"
        available: list[str] = []
        if emblem_dir.is_dir():
            for key in ("overview", "cleanup", "space", "apps", "network"):
                if (emblem_dir / f"{key}.png").is_file():
                    available.append(key)
        return {"available": available}

    @app.get("/api/system/hardware")
    def system_hardware(refresh: bool = Query(default=False)) -> dict[str, Any]:
        return get_hardware_details(force_refresh=refresh)

    @app.get("/api/system/check-update")
    def system_check_update() -> dict[str, Any]:
        return check_github_latest_release(APP_VERSION)

    @app.get("/api/scan/cleanup")
    def scan_cleanup(scan_id: str | None = Query(default=None)) -> Any:
        sid, cancel_ev = _register_cancel(scan_id)
        try:
            return cleanup_scanner.scan_all(cancel_event=cancel_ev)
        except ScanCancelledError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        finally:
            _unregister_cancel(sid, cancel_ev)

    @app.get("/api/scan/chat-apps")
    def scan_chat_apps(scan_id: str | None = Query(default=None)) -> Any:
        sid, cancel_ev = _register_cancel(scan_id)
        try:
            return chat_scanner.scan_chat_apps(cancel_event=cancel_ev)
        except ScanCancelledError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        finally:
            _unregister_cancel(sid, cancel_ev)

    @app.get("/api/scan/dev-artifacts")
    def scan_dev_artifacts(
        path: str = Query(default="~"),
        min_age_days: int = Query(default=0, ge=0, le=3650),
        min_size_kb: int = Query(default=1024, ge=0, le=1048576),
        scan_id: str | None = Query(default=None),
    ) -> Any:
        sid, cancel_ev = _register_cancel(scan_id)
        progress_cb, finish_progress = _init_progress(sid, phase="正在扫描开发者工程构建产物")
        try:
            return dev_artifacts_scanner.scan(
                root_path=path,
                min_age_days=min_age_days,
                min_size_bytes=int(min_size_kb) * 1024,
                cancel_event=cancel_ev,
                progress_cb=progress_cb,
            )
        except ScanCancelledError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        finally:
            finish_progress()
            _unregister_cancel(sid, cancel_ev)

    @app.get("/api/scan/ai-models")
    def scan_ai_models(
        min_size_kb: int = Query(default=1024, ge=0, le=1048576),
        scan_id: str | None = Query(default=None),
    ) -> Any:
        sid, cancel_ev = _register_cancel(scan_id)
        progress_cb, finish_progress = _init_progress(sid, phase="正在盘点本地 AI 模型权重")
        try:
            return ai_models_scanner.scan(
                min_size_bytes=int(min_size_kb) * 1024,
                cancel_event=cancel_ev,
                progress_cb=progress_cb,
            )
        except ScanCancelledError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        finally:
            finish_progress()
            _unregister_cancel(sid, cancel_ev)

    @app.get("/api/scan/progress")
    def get_scan_progress(scan_id: str = Query(...)) -> dict[str, Any]:
        sid = str(scan_id or "").strip()
        if not _SCAN_ID_RE.fullmatch(sid):
            raise HTTPException(status_code=400, detail="无效的扫描编号")
        with app.state.progress_lock:
            entry = app.state.scan_progress.get(sid)
            if entry is None:
                return {
                    "scan_id": sid,
                    "phase": "",
                    "current_item": "",
                    "files_scanned": 0,
                    "bytes_scanned": 0,
                    "bytes_human": "0 B",
                    "done": True,
                    "found": False,
                }
            return {
                "scan_id": entry["scan_id"],
                "phase": entry["phase"],
                "current_item": entry["current_item"],
                "files_scanned": entry["files_scanned"],
                "bytes_scanned": entry["bytes_scanned"],
                "bytes_human": entry["bytes_human"],
                "done": bool(entry["done"]),
                "found": True,
            }

    @app.get("/api/space/volumes")
    def get_external_volumes() -> dict[str, Any]:
        vols = guard.list_external_volumes()
        return {"volumes": vols, "count": len(vols)}

    @app.get("/api/scan/space")
    def scan_space(
        path: str | None = Query(default=None),
        min_large_mb: int = Query(default=200, ge=1, le=102400),
        scan_id: str | None = Query(default=None),
    ) -> Any:
        sid, cancel_ev = _register_cancel(scan_id)
        progress_cb, finish_progress = _init_progress(sid, phase="正在准备分析空间目录")
        try:
            return space_scanner.scan_space_lens(
                target_dir=path,
                min_large_mb=min_large_mb,
                cancel_event=cancel_ev,
                progress_cb=progress_cb,
            )
        except ScanCancelledError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        finally:
            finish_progress()
            _unregister_cancel(sid, cancel_ev)

    @app.get("/api/scan/ai-models")
    def scan_ai_models(
        min_size_kb: int = Query(default=1024, ge=0, le=1048576),
        scan_id: str | None = Query(default=None),
    ) -> Any:
        sid, cancel_ev = _register_cancel(scan_id)
        progress_cb, finish_progress = _init_progress(sid, phase="正在盘点本地 AI 模型权重")
        try:
            return ai_models_scanner.scan(
                min_size_bytes=int(min_size_kb) * 1024,
                cancel_event=cancel_ev,
                progress_cb=progress_cb,
            )
        except ScanCancelledError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        finally:
            finish_progress()
            _unregister_cancel(sid, cancel_ev)

    @app.post("/api/scan/duplicates")
    def scan_duplicates(
        req: DuplicateScanRequest,
        scan_id: str | None = Query(default=None),
    ) -> Any:
        sid, cancel_ev = _register_cancel(scan_id)
        progress_cb, finish_progress = _init_progress(sid, phase="正在检索重复文件")
        try:
            return space_scanner.scan_duplicates(
                target_dir=req.path,
                min_size_kb=req.min_size_kb,
                cancel_event=cancel_ev,
                progress_cb=progress_cb,
            )
        except ScanCancelledError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        finally:
            finish_progress()
            _unregister_cancel(sid, cancel_ev)

    @app.get("/api/scan/ai-models")
    def scan_ai_models(
        min_size_kb: int = Query(default=1024, ge=0, le=1048576),
        scan_id: str | None = Query(default=None),
    ) -> Any:
        sid, cancel_ev = _register_cancel(scan_id)
        progress_cb, finish_progress = _init_progress(sid, phase="正在盘点本地 AI 模型权重")
        try:
            return ai_models_scanner.scan(
                min_size_bytes=int(min_size_kb) * 1024,
                cancel_event=cancel_ev,
                progress_cb=progress_cb,
            )
        except ScanCancelledError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        finally:
            finish_progress()
            _unregister_cancel(sid, cancel_ev)

    @app.post("/api/scan/similar-images")
    def scan_similar_images(
        req: SimilarImageScanRequest,
        scan_id: str | None = Query(default=None),
    ) -> Any:
        sid, cancel_ev = _register_cancel(scan_id)
        try:
            return space_scanner.scan_similar_images(
                target_dir=req.path,
                sensitivity=req.sensitivity,
                min_size_kb=req.min_size_kb,
                cancel_event=cancel_ev,
            )
        except ScanCancelledError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        finally:
            _unregister_cancel(sid, cancel_ev)

    @app.get("/api/space/trends")
    def get_space_trends() -> dict[str, Any]:
        return storage.summarize_space_trend()

    @app.post("/api/scan/cancel")
    def cancel_scans(scan_id: str | None = Query(default=None)) -> dict[str, Any]:
        cancel_all_scans(scan_id=scan_id)
        return {"success": True, "message": "已停止正在进行的扫描"}

    @app.get("/api/scan/leftovers")
    def scan_leftovers(scan_id: str | None = Query(default=None)) -> Any:
        sid, cancel_ev = _register_cancel(scan_id)
        try:
            return leftover_scanner.scan_leftovers(cancel_event=cancel_ev)
        except ScanCancelledError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        finally:
            _unregister_cancel(sid, cancel_ev)

    @app.get("/api/scan/apps")
    def scan_apps(scan_id: str | None = Query(default=None)) -> Any:
        sid, cancel_ev = _register_cancel(scan_id)
        progress_cb, finish_progress = _init_progress(sid, phase="正在读取已安装应用")
        try:
            return app_scanner.scan_installed_apps(cancel_event=cancel_ev, progress_cb=progress_cb)
        except ScanCancelledError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        finally:
            finish_progress()
            _unregister_cancel(sid, cancel_ev)

    @app.get("/api/scan/ai-models")
    def scan_ai_models(
        min_size_kb: int = Query(default=1024, ge=0, le=1048576),
        scan_id: str | None = Query(default=None),
    ) -> Any:
        sid, cancel_ev = _register_cancel(scan_id)
        progress_cb, finish_progress = _init_progress(sid, phase="正在盘点本地 AI 模型权重")
        try:
            return ai_models_scanner.scan(
                min_size_bytes=int(min_size_kb) * 1024,
                cancel_event=cancel_ev,
                progress_cb=progress_cb,
            )
        except ScanCancelledError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        finally:
            finish_progress()
            _unregister_cancel(sid, cancel_ev)

    @app.get("/api/scan/launch-agents")
    def scan_launch_agents(scan_id: str | None = Query(default=None)) -> Any:
        sid, cancel_ev = _register_cancel(scan_id)
        try:
            return launch_agent_scanner.scan_launch_agents(cancel_event=cancel_ev)
        except ScanCancelledError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        finally:
            _unregister_cancel(sid, cancel_ev)

    @app.post("/api/launch-agents/toggle")
    def toggle_launch_agent(req: LaunchAgentToggleRequest) -> dict[str, Any]:
        res = guard.toggle_launch_agent(req.plist_path, req.action)
        if res.get("blocked"):
            raise HTTPException(status_code=403, detail=res.get("reason") or "该自启配置受保护，禁止操作")
        if not res.get("success"):
            raise HTTPException(status_code=400, detail=res.get("reason") or "未能修改该自启项状态")
        return res

    @app.get("/api/preview/app-icon")
    def preview_app_icon(path: str = Query(...)) -> FileResponse:
        chk = guard.validate_for_app_icon(path)
        if not chk.allowed:
            raise HTTPException(status_code=403, detail=chk.reason or "不支持读取该应用图标")
        png_path = extract_app_icon_png(guard, chk.real_path)
        if png_path is None or not png_path.is_file():
            raise HTTPException(status_code=404, detail="该应用暂无可提取图标")
        return FileResponse(
            str(png_path),
            media_type="image/png",
            headers={"Cache-Control": "private, max-age=3600"},
        )

    @app.get("/api/space/snapshots")
    def get_local_snapshots() -> Any:
        return space_scanner.list_local_snapshots()

    @app.post("/api/space/snapshots/thin")
    def thin_local_snapshots() -> Any:
        return space_scanner.thin_local_snapshots()

    @app.post("/api/actions/trash")
    def action_trash(req: TrashRequest) -> Any:
        res = guard.safe_trash(
            paths=req.paths, scope=req.scope, duplicate_groups=req.duplicate_groups
        )
        if res.trashed_count > 0:
            invalidate_trash_cache(guard.home_dir)
        return res

    @app.post("/api/actions/restore")
    def action_restore(req: RestoreRequest) -> dict[str, Any]:
        res = guard.safe_restore(
            receipt_id=req.receipt_id,
            item_id=req.item_id,
            item_index=req.item_index,
            trash_path=req.trash_path,
            original_path=req.original_path,
        )
        if not res.get("success"):
            raise HTTPException(status_code=400, detail=res.get("reason") or "还原未能完成")
        invalidate_trash_cache(guard.home_dir)
        return res

    @app.post("/api/actions/reveal")
    def action_reveal(req: PathRequest) -> dict[str, Any]:
        ok, msg = guard.reveal_in_finder(req.path)
        if not ok:
            raise HTTPException(status_code=400, detail=msg)
        return {"success": True, "message": msg}

    @app.post("/api/actions/open-trash")
    def action_open_trash() -> dict[str, Any]:
        ok, msg = guard.open_trash_in_finder()
        if not ok:
            raise HTTPException(status_code=400, detail=msg)
        return {"success": True, "message": msg}

    @app.post("/api/actions/quicklook")
    def action_quicklook(req: PathRequest) -> dict[str, Any]:
        ok, msg = guard.quicklook_path(req.path)
        if not ok:
            raise HTTPException(status_code=403, detail=msg)
        return {"success": True, "message": msg}

    @app.get("/api/trash/inspect")
    def inspect_trash() -> dict[str, Any]:
        return guard.inspect_trash_top_items(limit=30)

    @app.get("/api/preferences")
    def get_preferences() -> dict[str, Any]:
        prefs = storage.get_preferences()
        raw_pins = list(prefs.get("pinned_space_dirs") or [])
        valid_pins: list[str] = []
        pruned_pins: list[str] = []
        for raw_pin in raw_pins:
            ok, msg_or_real = guard.validate_pinned_space_dir(raw_pin)
            if ok and msg_or_real not in valid_pins:
                valid_pins.append(msg_or_real)
            elif raw_pin not in pruned_pins:
                pruned_pins.append(raw_pin)
        prefs["pinned_space_dirs"] = valid_pins[:2]
        if pruned_pins:
            prefs["pinned_space_dirs_pruned"] = pruned_pins
        return prefs

    @app.put("/api/preferences")
    def update_preferences(req: PreferencesPayload) -> dict[str, Any]:
        existing_prefs = storage.get_preferences()
        raw_existing_pins = existing_prefs.get("pinned_space_dirs") or []
        prev_pins = {
            os.path.realpath(guard.expand_home_path(str(p)))
            for p in raw_existing_pins
        }
        prev_raw_pins = set(raw_existing_pins)
        validated_pins: list[str] = []
        pruned_pins: list[str] = []
        for raw_pin in req.pinned_space_dirs:
            ok, msg_or_real = guard.validate_pinned_space_dir(raw_pin)
            if ok:
                if msg_or_real not in validated_pins:
                    validated_pins.append(msg_or_real)
                continue
            exp_path = guard.expand_home_path(str(raw_pin))
            exp_real = os.path.realpath(exp_path)
            is_known_stale = (raw_pin in prev_raw_pins or exp_real in prev_pins) and not os.path.exists(exp_path)
            if is_known_stale:
                pruned_pins.append(raw_pin)
            else:
                raise HTTPException(status_code=400, detail=msg_or_real)
        saved = storage.save_preferences(
            {
                "theme_mode": req.theme_mode,
                "accent": req.accent,
                "density": req.density,
                "large_file_threshold_mb": req.large_file_threshold_mb,
                "pinned_space_dirs": validated_pins[:2],
                "display_name": req.display_name,
                "language": req.language,
            }
        )
        if pruned_pins:
            saved["pinned_space_dirs_pruned"] = pruned_pins
        return saved

    def _to_portable_path(raw_path: str) -> str:
        text = str(raw_path or "").strip()
        if not text:
            return ""
        home_real = os.path.realpath(guard.home_dir)
        home_raw = str(guard.home_dir).rstrip("/")
        for prefix in (home_real, home_raw):
            if prefix and (text == prefix or text.startswith(prefix + "/")):
                rel = text[len(prefix) :].lstrip("/")
                return f"~/{rel}" if rel else "~"
        return text

    def _sanitize_report_text(text: str) -> str:
        out = str(text or "")
        home_real = os.path.realpath(guard.home_dir)
        for prefix in sorted({home_real, str(guard.home_dir).rstrip("/")}, key=len, reverse=True):
            if prefix:
                out = out.replace(prefix, "~")
        out = re.sub(r"/Users/[^/\s\"'`]+", "~", out)
        return out

    @app.get("/api/config/export")
    def export_config() -> dict[str, Any]:
        prefs = dict(storage.get_preferences())
        pins = [_to_portable_path(p) for p in (prefs.get("pinned_space_dirs") or []) if p]
        prefs["pinned_space_dirs"] = pins[:2]
        exclusions_out: list[dict[str, str]] = []
        for ex in storage.get_exclusions():
            raw_p = str(ex.get("real_path") or ex.get("path") or "").strip()
            if not raw_p:
                continue
            exclusions_out.append(
                {
                    "path": _to_portable_path(raw_p),
                    "note": str(ex.get("note") or "")[:200],
                    "added_at": str(ex.get("added_at") or ""),
                }
            )
        return {
            "format": "klear-config-v1",
            "app_version": APP_VERSION,
            "exported_at": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
            "preferences": prefs,
            "exclusions": exclusions_out,
        }

    @app.post("/api/config/import")
    def import_config(req: ConfigImportRequest) -> dict[str, Any]:
        saved_prefs = storage.get_preferences()
        if req.preferences is not None:
            raw_pref = dict(req.preferences)
            raw_pins_in = raw_pref.get("pinned_space_dirs") or []
            if not isinstance(raw_pins_in, list):
                raise HTTPException(status_code=400, detail="pinned_space_dirs 必须是列表")
            expanded_pins: list[str] = []
            for p_item in raw_pins_in[:2]:
                p_str = str(p_item or "").strip()
                if not p_str:
                    continue
                ok, msg_or_real = guard.validate_pinned_space_dir(p_str)
                if ok and msg_or_real not in expanded_pins:
                    expanded_pins.append(msg_or_real)
            raw_pref["pinned_space_dirs"] = expanded_pins
            try:
                pref_model = PreferencesPayload.model_validate(raw_pref)
            except Exception as exc:
                raise HTTPException(status_code=400, detail=f"偏好设置格式无效：{exc}") from exc
            saved_prefs = storage.save_preferences(pref_model.model_dump())

        imported_exclusions = 0
        skipped_invalid = 0
        if req.exclusions is not None:
            blocked_sys_roots = ("/", "/System", "/Library", "/usr", "/bin", "/sbin", "/private", "/etc", "/var")
            valid_records: list[dict[str, Any]] = []
            home_real = os.path.realpath(guard.home_dir)
            for item in req.exclusions[:500]:
                if not isinstance(item, dict):
                    skipped_invalid += 1
                    continue
                raw_p = str(item.get("path") or "").strip()
                if not raw_p or "\x00" in raw_p or ".." in Path(raw_p).parts:
                    skipped_invalid += 1
                    continue
                expanded_p = os.path.abspath(guard.expand_home_path(raw_p))
                real_p = os.path.realpath(expanded_p)
                in_home = guard._is_under(real_p, home_real) and real_p != home_real
                in_apps = guard._is_under(real_p, "/Applications") and real_p != "/Applications"
                if not in_home and (
                    real_p in blocked_sys_roots
                    or any(
                        real_p == sr or real_p.startswith(sr + "/")
                        for sr in blocked_sys_roots
                        if sr != "/"
                    )
                ):
                    skipped_invalid += 1
                    continue
                if not (in_home or in_apps):
                    skipped_invalid += 1
                    continue
                valid_records.append(
                    {
                        "path": expanded_p,
                        "note": str(item.get("note") or "")[:200],
                        "added_at": str(item.get("added_at") or ""),
                    }
                )
            if req.mode == "replace":
                storage.replace_exclusions(valid_records)
                imported_exclusions = len(valid_records)
            else:
                before_n = len(storage.get_exclusions())
                for rec in valid_records:
                    storage.add_exclusion(rec["path"], rec["note"])
                after_n = len(storage.get_exclusions())
                imported_exclusions = max(0, after_n - before_n)

        return {
            "ok": True,
            "preferences": saved_prefs,
            "imported_exclusions": imported_exclusions,
            "skipped_invalid": skipped_invalid,
            "total_exclusions": len(storage.get_exclusions()),
        }

    @app.get("/api/report/export")
    def export_diagnostic_report(
        format: Literal["markdown", "json"] = Query(default="markdown"),
    ) -> dict[str, Any]:
        ov = get_overview_snapshot(guard, network_doctor)
        hw = get_hardware_details(force_refresh=False)
        snaps = space_scanner.list_local_snapshots()
        now_local = datetime.now(timezone.utc).astimezone()
        date_stamp = now_local.strftime("%Y%m%d")
        gen_iso = now_local.isoformat(timespec="seconds")

        machine = ov.get("machine") or {}
        disk = ov.get("disk") or {}
        mem = ov.get("memory") or {}
        trash = ov.get("trash") or {}
        net_sum = ov.get("network_summary") or {}
        fda = ov.get("fda") or {}

        sanitized_payload = {
            "report_type": "klear-sanitized-diagnostic-v1",
            "app_version": APP_VERSION,
            "generated_at": gen_iso,
            "system": {
                "macos_version": str(machine.get("macos_version") or ""),
                "arch": str(machine.get("arch") or ""),
                "model": _sanitize_report_text(str((hw.get("overview") or {}).get("model_name") or "")),
                "chip": _sanitize_report_text(str((hw.get("overview") or {}).get("chip") or "")),
                "full_disk_access": bool(fda.get("full_disk_access")),
            },
            "disk": {
                "used_human": str(disk.get("used_human") or ""),
                "free_human": str(disk.get("free_human") or ""),
                "total_human": str(disk.get("total_human") or ""),
                "used_percent": disk.get("used_percent"),
                "purgeable_human": str(snaps.purgeable_human),
                "local_snapshots_count": int(snaps.count),
            },
            "memory": {
                "pressure_label": _sanitize_report_text(str(mem.get("pressure_label") or "")),
                "used_percent": mem.get("used_percent"),
            },
            "trash": {
                "size_human": "Requires FDA" if trash.get("needs_fda") else str(trash.get("size_human") or "0 B"),
                "needs_fda": bool(trash.get("needs_fda")),
            },
            "network": {
                "mode_summary": _sanitize_report_text(str(net_sum.get("mode_summary") or "")),
                "system_proxy_enabled": bool(net_sum.get("system_proxy_enabled")),
                "tun_active": bool(net_sum.get("tun_active")),
                "protected_clients_count": len(net_sum.get("detected_clients_names") or []),
            },
            "hardware_summary": _sanitize_report_text(str(hw.get("copy_summary") or "")),
        }

        if format == "json":
            return {
                "format": "json",
                "filename": f"klear-report-{date_stamp}.json",
                "generated_at": gen_iso,
                "content": json.dumps(sanitized_payload, ensure_ascii=False, indent=2),
                "summary": sanitized_payload,
            }

        md_lines = [
            f"# Klear Diagnostic Report (v{APP_VERSION})",
            "",
            f"- Generated: `{gen_iso}`",
            f"- macOS: `{sanitized_payload['system']['macos_version']}` ({sanitized_payload['system']['arch']})",
            f"- Chip / Model: {sanitized_payload['system']['chip'] or 'Apple Mac'} · {sanitized_payload['system']['model'] or 'Mac'}",
            f"- Full Disk Access (FDA): `{'Granted' if sanitized_payload['system']['full_disk_access'] else 'Not Granted'}`",
            "",
            "## Storage & APFS Snapshots",
            f"- Used: **{sanitized_payload['disk']['used_human']}** / {sanitized_payload['disk']['total_human']} ({sanitized_payload['disk']['used_percent']}%)",
            f"- Available: **{sanitized_payload['disk']['free_human']}**",
            f"- APFS Purgeable Estimate: `{sanitized_payload['disk']['purgeable_human']}`",
            f"- Local Snapshots: `{sanitized_payload['disk']['local_snapshots_count']}`",
            f"- Trash Footprint: `{sanitized_payload['trash']['size_human']}`",
            "",
            "## Memory & Network",
            f"- Memory Pressure: `{sanitized_payload['memory']['pressure_label']}` ({sanitized_payload['memory']['used_percent']}%)",
            f"- Network Mode: `{sanitized_payload['network']['mode_summary']}`",
            f"- Protected Proxy/VPN Clients Detected: `{sanitized_payload['network']['protected_clients_count']}`",
            "",
            "## Privacy Notice",
            "- Home paths, usernames, hostnames, personal folders, and chat details are omitted/redacted (`~`).",
        ]
        return {
            "format": "markdown",
            "filename": f"klear-report-{date_stamp}.md",
            "generated_at": gen_iso,
            "content": _sanitize_report_text("\n".join(md_lines) + "\n"),
            "summary": sanitized_payload,
        }

    @app.post("/api/actions/quit-app")
    def action_quit_app(req: QuitAppRequest) -> dict[str, Any]:
        if not (req.bundle_id or req.app_name):
            raise HTTPException(status_code=400, detail="请指定要退出的应用标识")
        res = guard.graceful_quit_app(bundle_id=req.bundle_id, app_name=req.app_name)
        if res.get("blocked"):
            raise HTTPException(status_code=403, detail=res.get("message") or "该应用受保护，禁止退出")
        return res

    @app.get("/api/preview/thumbnail")
    def preview_thumbnail(path: str = Query(...)) -> Response:
        chk = guard.validate_for_thumbnail(path)
        if not chk.allowed:
            raise HTTPException(status_code=403, detail=chk.reason or "不支持预览该文件")
        ext = Path(chk.real_path).suffix.lower()
        if ext in (".heic", ".heif"):
            jpg_bytes = _transcode_heic_thumbnail_jpeg(chk.real_path)
            if jpg_bytes:
                return Response(
                    content=jpg_bytes,
                    media_type="image/jpeg",
                    headers={"Cache-Control": "private, max-age=300"},
                )
        mime = THUMBNAIL_MIME_MAP.get(ext, "application/octet-stream")
        return FileResponse(
            chk.real_path,
            media_type=mime,
            headers={"Cache-Control": "private, max-age=300"},
        )

    @app.post("/api/actions/open-fda-settings")
    def action_open_fda_settings() -> dict[str, Any]:
        url = "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"
        try:
            subprocess.run(["open", url], check=False, timeout=5)
            return {"success": True, "url": url}
        except Exception as exc:
            raise HTTPException(status_code=500, detail="无法打开系统设置，请手动前往隐私与安全性") from exc

    @app.post("/api/actions/open-release-page")
    def action_open_release_page(req: ReleaseOpenRequest | None = None) -> dict[str, Any]:
        raw = str(req.url if req is not None else "").strip()
        official_prefix = "https://github.com/dluci8441-a11y/Klear"
        target_url = raw if raw else f"{official_prefix}/releases"
        if not target_url.startswith(official_prefix):
            raise HTTPException(status_code=400, detail="仅允许打开 Klear 官方 GitHub Release 页面")
        try:
            subprocess.run(["open", target_url], check=False, timeout=5)
            return {"success": True, "url": target_url}
        except Exception as exc:
            raise HTTPException(status_code=500, detail="无法在浏览器中打开发布页面") from exc

    @app.get("/api/exclusions")
    def get_exclusions() -> dict[str, Any]:
        return {"items": storage.get_exclusions()}

    @app.post("/api/exclusions")
    def add_exclusion(req: ExclusionRequest) -> dict[str, Any]:
        record = storage.add_exclusion(req.path, note=req.note)
        return {"success": True, "item": record}

    @app.delete("/api/exclusions")
    def delete_exclusion(path: str = Query(...)) -> dict[str, Any]:
        removed = storage.remove_exclusion(path)
        return {"success": removed}

    @app.get("/api/history")
    def get_history() -> dict[str, Any]:
        records = storage.get_history(limit=200)
        enriched: list[dict[str, Any]] = []
        for rec in records:
            rec_copy = dict(rec)
            new_items: list[dict[str, Any]] = []
            for item in rec.get("items") or []:
                it_copy = dict(item)
                is_restored = bool(it_copy.get("restored"))
                trash_p = it_copy.get("trash_path")
                if not is_restored and trash_p:
                    can_res, reason = guard.is_valid_trash_entry(trash_p)
                    if can_res and not guard.can_restore_original_path(it_copy.get("original_path") or it_copy.get("path")):
                        can_res = False
                    elif not can_res and str(reason).startswith("NEED_FDA:"):
                        it_copy["needs_fda"] = True
                else:
                    can_res = False
                it_copy["can_restore"] = can_res
                new_items.append(it_copy)
            rec_copy["items"] = new_items
            enriched.append(rec_copy)
        return {"items": enriched}

    @app.get("/api/network/status")
    def network_status() -> dict[str, Any]:
        return network_doctor.get_network_snapshot(guard=guard)

    @app.get("/api/network/time-check")
    def network_time_check() -> dict[str, Any]:
        return network_doctor.check_system_time()

    @app.post("/api/network/sync-time")
    def network_sync_time() -> dict[str, Any]:
        return network_doctor.sync_system_time()

    @app.post("/api/network/fix-dead-proxy")
    def network_fix_dead_proxy() -> dict[str, Any]:
        return network_doctor.fix_dead_proxy()

    @app.post("/api/network/fix-bypass")
    def network_fix_bypass() -> dict[str, Any]:
        return network_doctor.fix_bypass_list()

    @app.post("/api/network/flush-dns")
    def network_flush_dns() -> dict[str, Any]:
        return network_doctor.flush_dns_cache()

    @app.post("/api/network/diagnose")
    def network_diagnose() -> dict[str, Any]:
        return network_doctor.run_network_diagnostics()

    @app.post("/api/network/probe-domain")
    def network_probe_domain(req: DomainProbeRequest) -> dict[str, Any]:
        try:
            return network_doctor.probe_domain(req.domain)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    frontend_dir = _resolve_frontend_dir()
    if frontend_dir.is_dir():
        app.mount("/static", StaticFiles(directory=str(frontend_dir)), name="static")

        @app.get("/")
        def index(request: Request, boot_nonce: str | None = Query(default=None)) -> FileResponse:
            cookie_token = request.cookies.get("klear_session") or ""
            cookie_ok = bool(cookie_token and secrets.compare_digest(cookie_token, resolved_token))
            boot_ok = False
            if not cookie_ok and boot_nonce:
                with app.state.boot_nonce_lock:
                    if (
                        not app.state.boot_nonce_used
                        and time.monotonic() <= app.state.boot_nonce_expires_at
                        and secrets.compare_digest(boot_nonce, resolved_nonce)
                    ):
                        app.state.boot_nonce_used = True
                        boot_ok = True
            if not (boot_ok or cookie_ok):
                raise HTTPException(status_code=403, detail="请从 Klear 桌面应用或启动脚本访问")
            resp = FileResponse(
                str(frontend_dir / "index.html"),
                headers={"Cache-Control": "no-store"},
            )
            # HttpOnly + SameSite=Strict without Secure (pure local HTTP for WKWebView & Safari)
            resp.set_cookie(
                key="klear_session",
                value=resolved_token,
                httponly=True,
                samesite="strict",
                secure=False,
                path="/",
            )
            return resp

    return app


app = create_app()


if __name__ == "__main__":
    import uvicorn

    port = int(os.environ.get("KLEAR_PORT", "18765"))
    uvicorn.run("backend.app:app", host="127.0.0.1", port=port, reload=False)
