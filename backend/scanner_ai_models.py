"""Per-model Local AI Models Scanner (HuggingFace/MLX, LM Studio, Ollama, ModelScope)."""

from __future__ import annotations

import hashlib
import json
import os
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from .models import AIModelItem, AIModelsScanResponse
from .safety_guard import (
    SafetyGuard,
    ScanCancelledError,
    batch_du_size_bytes,
    format_bytes,
    safe_stat_status,
)

_SF_DATALESS_FLAG = 0x40000000

SUPPORTED_AI_PROVIDERS: tuple[dict[str, str], ...] = (
    {"provider": "huggingface", "label": "HuggingFace / MLX"},
    {"provider": "ollama", "label": "Ollama (CLI)"},
    {"provider": "lmstudio", "label": "LM Studio"},
    {"provider": "modelscope", "label": "ModelScope"},
)


def _ai_item_id(provider: str, path_or_key: str) -> str:
    return hashlib.sha1(f"{provider}:{path_or_key}".encode("utf-8", errors="ignore")).hexdigest()[:16]


def _format_hf_model_name(dir_name: str) -> tuple[str, str]:
    raw = str(dir_name or "")
    kind = ""
    if raw.startswith("models--"):
        body = raw[len("models--") :]
        kind = "MLX" if body.lower().startswith("mlx-community--") else "HF"
    elif raw.startswith("datasets--"):
        body = raw[len("datasets--") :]
        kind = "Dataset"
    else:
        body = raw
    parts = [p for p in body.split("--") if p]
    if len(parts) >= 2:
        return f"{parts[0]}/{'--'.join(parts[1:])}", kind
    return body or raw, kind


def _mtime_info(path_obj: Path, now_ts: float) -> tuple[float, str]:
    try:
        st = os.lstat(os.fspath(path_obj))
        mt = float(st.st_mtime)
    except OSError:
        mt = now_ts
    days = max(0.0, round((now_ts - mt) / 86400.0, 1))
    try:
        iso = datetime.fromtimestamp(mt, tz=timezone.utc).astimezone().isoformat(timespec="seconds")
    except (OSError, OverflowError, ValueError):
        iso = ""
    return days, iso


class AIModelsScanner:
    """Safely inventory local AI model weights by individual model (never wiping entire shared hubs)."""

    def __init__(self, guard: SafetyGuard) -> None:
        self.guard = guard
        self.home = guard.home_dir

    def scan(
        self,
        min_size_bytes: int = 1024 * 1024,
        cancel_event: threading.Event | None = None,
        progress_cb: Callable[[dict[str, Any]], None] | None = None,
    ) -> AIModelsScanResponse:
        def _check_cancel() -> None:
            if cancel_event is not None and cancel_event.is_set():
                raise ScanCancelledError("已停止当前扫描")

        now_ts = time.time()
        dir_candidates: list[dict[str, Any]] = []

        if progress_cb:
            progress_cb(
                {
                    "phase": "正在识别本地 AI 模型目录",
                    "current_item": "HuggingFace / LM Studio / ModelScope",
                    "files_scanned": 0,
                    "bytes_scanned": 0,
                }
            )

        # 1. HuggingFace / MLX hubs
        for hub_rel in (".cache/huggingface/hub", "Library/Caches/huggingface/hub"):
            _check_cancel()
            hub_dir = self.home / hub_rel
            if safe_stat_status(hub_dir) != "dir":
                continue
            try:
                with os.scandir(hub_dir) as it:
                    for entry in it:
                        _check_cancel()
                        try:
                            if entry.is_symlink() or not entry.is_dir(follow_symlinks=False):
                                continue
                            st = entry.stat(follow_symlinks=False)
                            if getattr(st, "st_flags", 0) & _SF_DATALESS_FLAG:
                                continue
                            name = entry.name
                            if not (name.startswith("models--") or name.startswith("datasets--")):
                                continue
                            disp_name, variant = _format_hf_model_name(name)
                            dir_candidates.append(
                                {
                                    "provider": "huggingface",
                                    "provider_label": "HuggingFace / MLX",
                                    "name": disp_name,
                                    "variant": variant,
                                    "path": Path(os.path.realpath(entry.path)),
                                    "note": "单模型完整目录，移入废纸篓后不影响其余本地模型，再次加载时按需下载。",
                                }
                            )
                        except OSError:
                            continue
            except OSError:
                continue

        # 2. LM Studio (~/.lmstudio/models/<publisher>/<repo> & ~/.cache/lm-studio/models/<publisher>/<repo>)
        for lms_rel in (".lmstudio/models", ".cache/lm-studio/models"):
            _check_cancel()
            lms_dir = self.home / lms_rel
            if safe_stat_status(lms_dir) != "dir":
                continue
            try:
                with os.scandir(lms_dir) as pubs:
                    for pub in pubs:
                        _check_cancel()
                        try:
                            if pub.is_symlink() or not pub.is_dir(follow_symlinks=False) or pub.name.startswith("."):
                                continue
                            with os.scandir(pub.path) as repos:
                                for repo in repos:
                                    _check_cancel()
                                    try:
                                        if repo.is_symlink() or not repo.is_dir(follow_symlinks=False) or repo.name.startswith("."):
                                            continue
                                        st = repo.stat(follow_symlinks=False)
                                        if getattr(st, "st_flags", 0) & _SF_DATALESS_FLAG:
                                            continue
                                        dir_candidates.append(
                                            {
                                                "provider": "lmstudio",
                                                "provider_label": "LM Studio",
                                                "name": f"{pub.name}/{repo.name}",
                                                "variant": "GGUF / MLX",
                                                "path": Path(os.path.realpath(repo.path)),
                                                "note": "LM Studio 本地模型权重目录，移入废纸篓后仅移除当前模型。",
                                            }
                                        )
                                    except OSError:
                                        continue
                        except OSError:
                            continue
            except OSError:
                continue

        # 3. ModelScope (~/.cache/modelscope/hub/models/<org>/<repo> or ~/.cache/modelscope/hub/<org>/<repo>)
        ms_hub = self.home / ".cache" / "modelscope" / "hub"
        if safe_stat_status(ms_hub) == "dir":
            ms_roots: list[Path] = []
            if safe_stat_status(ms_hub / "models") == "dir":
                ms_roots.append(ms_hub / "models")
            ms_roots.append(ms_hub)
            seen_ms: set[str] = set()
            for root_dir in ms_roots:
                try:
                    with os.scandir(root_dir) as orgs:
                        for org in orgs:
                            _check_cancel()
                            try:
                                if org.is_symlink() or not org.is_dir(follow_symlinks=False):
                                    continue
                                if org.name.startswith(".") or org.name.lower() in ("models", "temp", "tmp"):
                                    continue
                                with os.scandir(org.path) as repos:
                                    for repo in repos:
                                        _check_cancel()
                                        try:
                                            if repo.is_symlink() or not repo.is_dir(follow_symlinks=False) or repo.name.startswith("."):
                                                continue
                                            rp = os.path.realpath(repo.path)
                                            if rp in seen_ms:
                                                continue
                                            st = repo.stat(follow_symlinks=False)
                                            if getattr(st, "st_flags", 0) & _SF_DATALESS_FLAG:
                                                continue
                                            seen_ms.add(rp)
                                            dir_candidates.append(
                                                {
                                                    "provider": "modelscope",
                                                    "provider_label": "ModelScope",
                                                    "name": f"{org.name}/{repo.name}",
                                                    "variant": "ModelScope",
                                                    "path": Path(rp),
                                                    "note": "魔搭 ModelScope 单模型本地缓存，移入废纸篓不影响其他模型。",
                                                }
                                            )
                                        except OSError:
                                            continue
                            except OSError:
                                continue
                except OSError:
                    continue

        _check_cancel()
        sizes_map = (
            batch_du_size_bytes(
                [c["path"] for c in dir_candidates],
                cancel_event=cancel_event,
                max_workers=4,
                chunk_size=8,
                timeout=8.0,
            )
            if dir_candidates
            else {}
        )

        items: list[AIModelItem] = []
        provider_counts: dict[str, int] = {}
        total_bytes = 0
        trashable_bytes = 0
        cli_managed_bytes = 0

        for cand in dir_candidates:
            _check_cancel()
            p_str = str(cand["path"])
            sz = max(0, int(sizes_map.get(p_str, 0) or 0))
            if sz < min_size_bytes:
                continue
            chk = self.guard.validate_for_scan(p_str, scope="ai_model_cleanup")
            days_ago, mt_iso = _mtime_info(cand["path"], now_ts)
            is_blocked = not chk.allowed
            can_trash = bool(chk.allowed)
            if can_trash:
                trashable_bytes += sz
            total_bytes += sz
            prov = cand["provider"]
            provider_counts[prov] = provider_counts.get(prov, 0) + 1
            items.append(
                AIModelItem(
                    id=_ai_item_id(prov, chk.real_path),
                    provider=prov,
                    provider_label=cand["provider_label"],
                    name=cand["name"],
                    variant=cand["variant"],
                    path=chk.real_path,
                    size_bytes=sz,
                    size_human=format_bytes(sz),
                    modified_days_ago=days_ago,
                    mtime_iso=mt_iso,
                    can_trash=can_trash,
                    is_cli_managed=False,
                    remove_command="",
                    note=cand["note"],
                    is_blocked=is_blocked,
                    block_reason=chk.reason if is_blocked else None,
                    scope="ai_model_cleanup",
                )
            )

        # 4. Ollama CLI-managed models (~/.ollama/models/manifests + blobs) — NEVER directly trashed
        _check_cancel()
        ollama_root = self.home / ".ollama" / "models"
        manifests_root = ollama_root / "manifests"
        blobs_root = ollama_root / "blobs"
        if safe_stat_status(manifests_root) == "dir":
            if progress_cb:
                progress_cb(
                    {
                        "phase": "正在解析 Ollama 本地模型清单",
                        "current_item": str(manifests_root),
                        "files_scanned": len(items),
                        "bytes_scanned": total_bytes,
                    }
                )
            for dirpath, _dirnames, filenames in os.walk(manifests_root, followlinks=False):
                _check_cancel()
                for fname in filenames:
                    if fname.startswith("."):
                        continue
                    mf_path = Path(dirpath) / fname
                    if mf_path.is_symlink():
                        continue
                    try:
                        rel_parts = mf_path.relative_to(manifests_root).parts
                    except ValueError:
                        continue
                    if len(rel_parts) >= 4:
                        registry, namespace, model_name, tag = rel_parts[0], rel_parts[1], rel_parts[2], rel_parts[3]
                        if registry == "registry.ollama.ai" and namespace == "library":
                            model_ref = f"{model_name}:{tag}"
                        elif registry == "registry.ollama.ai":
                            model_ref = f"{namespace}/{model_name}:{tag}"
                        else:
                            model_ref = f"{registry}/{namespace}/{model_name}:{tag}"
                    elif len(rel_parts) >= 2:
                        model_ref = f"{rel_parts[-2]}:{rel_parts[-1]}"
                    else:
                        model_ref = fname

                    try:
                        raw_mf = json.loads(mf_path.read_text(encoding="utf-8", errors="replace"))
                    except Exception:
                        continue
                    if not isinstance(raw_mf, dict):
                        continue

                    model_bytes = 0
                    seen_digests: set[str] = set()
                    entries = list(raw_mf.get("layers") or [])
                    cfg = raw_mf.get("config")
                    if isinstance(cfg, dict):
                        entries.append(cfg)
                    for layer in entries:
                        if not isinstance(layer, dict):
                            continue
                        dig = str(layer.get("digest") or "").strip()
                        lsz = layer.get("size")
                        if dig and dig in seen_digests:
                            continue
                        if dig:
                            seen_digests.add(dig)
                        blob_sz = 0
                        if dig:
                            blob_path = blobs_root / dig.replace(":", "-")
                            try:
                                blob_sz = int(blob_path.stat(follow_symlinks=False).st_size)
                            except OSError:
                                blob_sz = 0
                        if blob_sz <= 0 and isinstance(lsz, (int, float)) and lsz > 0:
                            blob_sz = int(lsz)
                        model_bytes += max(0, blob_sz)

                    if model_bytes < min_size_bytes:
                        continue

                    days_ago, mt_iso = _mtime_info(mf_path, now_ts)
                    rm_cmd = f"ollama rm {model_ref}"
                    total_bytes += model_bytes
                    cli_managed_bytes += model_bytes
                    provider_counts["ollama"] = provider_counts.get("ollama", 0) + 1
                    items.append(
                        AIModelItem(
                            id=_ai_item_id("ollama", str(mf_path)),
                            provider="ollama",
                            provider_label="Ollama (CLI)",
                            name=model_ref,
                            variant="Ollama Blob",
                            path=os.path.realpath(mf_path),
                            size_bytes=model_bytes,
                            size_human=format_bytes(model_bytes),
                            modified_days_ago=days_ago,
                            mtime_iso=mt_iso,
                            can_trash=False,
                            is_cli_managed=True,
                            remove_command=rm_cmd,
                            note="Ollama 多个模型可能共用同一分片 Blob；为防连带损坏，请复制命令并在终端用官方命令卸载。",
                            is_blocked=True,
                            block_reason="Ollama 共享分片模型：请使用 `ollama rm` 命令安全卸载",
                            scope="ai_model_cleanup",
                        )
                    )

        items.sort(key=lambda x: (-int(x.size_bytes), x.name.lower(), x.path))
        if progress_cb:
            progress_cb(
                {
                    "phase": "已完成本地 AI 模型盘点",
                    "current_item": "",
                    "files_scanned": len(items),
                    "bytes_scanned": total_bytes,
                }
            )

        return AIModelsScanResponse(
            scanned_at=datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
            total_bytes=total_bytes,
            total_human=format_bytes(total_bytes),
            trashable_bytes=trashable_bytes,
            trashable_human=format_bytes(trashable_bytes),
            cli_managed_bytes=cli_managed_bytes,
            cli_managed_human=format_bytes(cli_managed_bytes),
            provider_counts=provider_counts,
            items=items,
            supported_providers=[dict(p) for p in SUPPORTED_AI_PROVIDERS],
        )
