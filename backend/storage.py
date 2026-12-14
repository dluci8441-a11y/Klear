"""Atomic JSON storage for exclusions.json and cleanup_history.json."""

from __future__ import annotations

import json
import os
import sys
import threading
import unicodedata
import uuid
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any

TREND_FOLDER_LABELS: dict[str, str] = {
    "Documents": "文稿",
    "Downloads": "下载",
    "Desktop": "桌面",
    "Library": "资源库",
    "Pictures": "图片",
    "Movies": "影片",
    "Music": "音乐",
}

DEFAULT_PREFERENCES: dict[str, Any] = {
    "theme_mode": "dark",
    "accent": "blue",
    "density": "comfortable",
    "large_file_threshold_mb": 200,
    "pinned_space_dirs": [],
    "display_name": "",
    "language": "system",
}
_VALID_THEME_MODES = frozenset({"system", "light", "dark"})
_VALID_ACCENTS = frozenset({"blue", "graphite", "green", "amber", "purple"})
_VALID_DENSITIES = frozenset({"comfortable", "compact"})
_VALID_THRESHOLDS = frozenset({100, 200, 500, 1024})
_VALID_LANGUAGES = frozenset({"system", "zh-CN", "en"})


def _fmt_signed_bytes(delta: int) -> str:
    sign = "+" if delta > 0 else "-" if delta < 0 else ""
    val = float(abs(delta))
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if val < 1024.0 or unit == "TB":
            if unit == "B":
                return f"{sign}{int(val)} B"
            return f"{sign}{val:.2f} {unit}"
        val /= 1024.0
    return f"{sign}{delta} B"


def _default_data_dir() -> Path:
    env_dir = os.environ.get("KLEAR_DATA_DIR")
    if env_dir:
        return Path(env_dir).expanduser()
    if getattr(sys, "frozen", False):
        return Path.home() / "Library" / "Application Support" / "Klear"
    return Path(__file__).resolve().parent.parent / "data"


class StorageManager:
    """Manages exclusions.json and cleanup_history.json using atomic os.replace writes."""

    def __init__(self, data_dir: Path | str | None = None, home_dir: Path | str | None = None) -> None:
        self._lock = threading.RLock()
        self._home_dir: Path | None = (
            Path(os.path.realpath(Path(home_dir).expanduser())) if home_dir is not None else None
        )
        self._excl_cache_mtime_ns: int | None = None
        self._excl_cache_norm_paths: frozenset[str] | None = None
        self.data_dir = Path(data_dir) if data_dir is not None else _default_data_dir()
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.exclusions_file = self.data_dir / "exclusions.json"
        self.history_file = self.data_dir / "cleanup_history.json"
        self.trends_file = self.data_dir / "space_trends.json"
        self.preferences_file = self.data_dir / "preferences.json"
        self._ensure_file(self.exclusions_file, [])
        self._ensure_file(self.history_file, [])
        self._ensure_file(self.trends_file, [])
        self._ensure_file(self.preferences_file, dict(DEFAULT_PREFERENCES))

    def _expand_user_path(self, raw: str) -> str:
        s = str(raw or "")
        if self._home_dir is not None:
            if s == "~":
                return str(self._home_dir)
            if s.startswith("~/") or s.startswith("~\\"):
                return str(self._home_dir / s[2:])
        return os.path.expanduser(s)

    @staticmethod
    def _norm_key(p: str) -> str:
        return unicodedata.normalize("NFD", os.path.realpath(os.path.abspath(os.path.expanduser(p)))).casefold()

    @staticmethod
    def _ensure_file(path: Path, default_value: Any) -> None:
        if not path.exists():
            path.write_text(json.dumps(default_value, ensure_ascii=False, indent=2), encoding="utf-8")

    @staticmethod
    def _read_json_list(path: Path) -> list[dict[str, Any]]:
        try:
            raw = path.read_text(encoding="utf-8")
            data = json.loads(raw)
            return [item for item in data if isinstance(item, dict)] if isinstance(data, list) else []
        except (OSError, UnicodeDecodeError, ValueError, json.JSONDecodeError):
            return []

    @staticmethod
    def _safe_int(val: Any, default: int = 0) -> int:
        if isinstance(val, bool) or val is None:
            return default
        try:
            return int(val)
        except (TypeError, ValueError):
            return default

    def _write_json_atomic(self, path: Path, payload: Any) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = path.parent / f".{path.name}.{uuid.uuid4().hex}.tmp"
        try:
            tmp_path.write_text(
                json.dumps(payload, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
            try:
                os.chmod(tmp_path, 0o600)
            except OSError:
                pass
            os.replace(tmp_path, path)
        except Exception:
            try:
                if tmp_path.exists():
                    tmp_path.unlink()
            except OSError:
                pass
            raise

    def get_exclusions(self) -> list[dict[str, Any]]:
        with self._lock:
            return self._read_json_list(self.exclusions_file)

    def get_exclusion_real_paths(self) -> set[str]:
        with self._lock:
            result: set[str] = set()
            for entry in self._read_json_list(self.exclusions_file):
                rp = entry.get("real_path") or entry.get("path")
                if rp:
                    result.add(os.path.realpath(os.path.expanduser(str(rp))))
            return result

    def get_exclusion_norm_paths(self) -> set[str]:
        with self._lock:
            try:
                cur_mtime: int | None = os.stat(self.exclusions_file).st_mtime_ns
            except OSError:
                cur_mtime = None
            if (
                self._excl_cache_norm_paths is not None
                and cur_mtime is not None
                and self._excl_cache_mtime_ns == cur_mtime
            ):
                return set(self._excl_cache_norm_paths)
            result: set[str] = set()
            for entry in self._read_json_list(self.exclusions_file):
                rp = entry.get("real_path") or entry.get("path")
                if rp:
                    result.add(self._norm_key(str(rp)))
            self._excl_cache_norm_paths = frozenset(result)
            try:
                self._excl_cache_mtime_ns = os.stat(self.exclusions_file).st_mtime_ns
            except OSError:
                self._excl_cache_mtime_ns = None
            return result

    def add_exclusion(self, path: str, note: str | None = None) -> dict[str, Any]:
        expanded = self._expand_user_path(path)
        real_path = os.path.realpath(expanded)
        norm_new = self._norm_key(real_path)
        with self._lock:
            items = self._read_json_list(self.exclusions_file)
            for existing in items:
                ex_rp = existing.get("real_path") or existing.get("path") or ""
                if ex_rp and self._norm_key(str(ex_rp)) == norm_new:
                    return existing
            record = {
                "id": uuid.uuid4().hex[:12],
                "path": str(expanded),
                "real_path": real_path,
                "note": note or "",
                "added_at": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
            }
            items.insert(0, record)
            self._write_json_atomic(self.exclusions_file, items)
            self._excl_cache_norm_paths = None
            self._excl_cache_mtime_ns = None
            return record

    def remove_exclusion(self, path: str) -> bool:
        expanded = self._expand_user_path(path)
        real_path = os.path.realpath(expanded)
        norm_target = self._norm_key(real_path)
        with self._lock:
            items = self._read_json_list(self.exclusions_file)
            filtered = [
                item
                for item in items
                if self._norm_key(str(item.get("real_path") or item.get("path") or "")) != norm_target
                and item.get("path") != path
            ]
            if len(filtered) == len(items):
                return False
            self._write_json_atomic(self.exclusions_file, filtered)
            self._excl_cache_norm_paths = None
            self._excl_cache_mtime_ns = None
            return True

    def replace_exclusions(self, records: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Atomically replace all saved exclusion entries and clear the lookup cache."""
        clean_items: list[dict[str, Any]] = []
        seen: set[str] = set()
        for entry in records:
            if not isinstance(entry, dict):
                continue
            raw_p = str(entry.get("path") or "").strip()
            if not raw_p:
                continue
            expanded = self._expand_user_path(raw_p)
            real_path = os.path.realpath(expanded)
            nk = self._norm_key(real_path)
            if nk in seen:
                continue
            seen.add(nk)
            clean_items.append(
                {
                    "id": str(entry.get("id") or uuid.uuid4().hex[:12])[:16],
                    "path": str(expanded),
                    "real_path": real_path,
                    "note": str(entry.get("note") or "")[:200],
                    "added_at": str(entry.get("added_at") or "")
                    or datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
                }
            )
        with self._lock:
            self._write_json_atomic(self.exclusions_file, clean_items)
            self._excl_cache_norm_paths = None
            self._excl_cache_mtime_ns = None
        return clean_items

    def get_history(self, limit: int = 100) -> list[dict[str, Any]]:
        with self._lock:
            items = self._read_json_list(self.history_file)
            return items[:limit]

    def append_history(self, receipt: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            items = self._read_json_list(self.history_file)
            items.insert(0, receipt)
            # Keep most recent 500 receipts
            self._write_json_atomic(self.history_file, items[:500])
            return receipt

    def find_history_item(
        self,
        receipt_id: str,
        item_id: str | None = None,
        item_index: int | None = None,
        trash_path: str | None = None,
        original_path: str | None = None,
    ) -> tuple[dict[str, Any], dict[str, Any]] | None:
        """Locate an exact receipt item on the server side under lock."""
        with self._lock:
            records = self._read_json_list(self.history_file)
            for rec in records:
                if rec.get("receipt_id") != receipt_id:
                    continue
                items = rec.get("items") or []
                if item_id:
                    for it in items:
                        if it.get("item_id") == item_id:
                            return dict(rec), dict(it)
                if item_index is not None and 0 <= item_index < len(items):
                    return dict(rec), dict(items[item_index])
                if trash_path and original_path:
                    t_norm = self._norm_key(trash_path)
                    o_norm = self._norm_key(original_path)
                    for it in items:
                        it_t = it.get("trash_path") or ""
                        it_o = it.get("original_path") or it.get("path") or ""
                        if it_t and it_o and self._norm_key(it_t) == t_norm and self._norm_key(it_o) == o_norm:
                            return dict(rec), dict(it)
            return None

    def mark_history_item_restored(
        self,
        receipt_id: str | None,
        trash_path: str,
        original_path: str,
        item_id: str | None = None,
    ) -> bool:
        """Mark a trashed history record item as restored using a locked atomic JSON write."""
        with self._lock:
            records = self._read_json_list(self.history_file)
            if not records:
                return False

            trash_norm = self._norm_key(trash_path)
            orig_norm = self._norm_key(original_path)
            changed = False
            now_iso = datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")

            for rec in records:
                if receipt_id and rec.get("receipt_id") != receipt_id:
                    continue
                for item in rec.get("items") or []:
                    if item_id and item.get("item_id") == item_id:
                        item["restored"] = True
                        item["restored_at"] = now_iso
                        changed = True
                        break
                    item_trash = item.get("trash_path") or ""
                    item_orig = item.get("original_path") or item.get("path") or ""
                    trash_match = bool(item_trash and self._norm_key(item_trash) == trash_norm)
                    orig_match = bool(item_orig and self._norm_key(item_orig) == orig_norm)
                    if trash_match and (orig_match or not item_orig):
                        item["restored"] = True
                        item["restored_at"] = now_iso
                        changed = True
                if receipt_id and changed:
                    break

            if changed:
                self._write_json_atomic(self.history_file, records)
            return changed

    @staticmethod
    def _sanitize_preferences(raw: Any) -> dict[str, Any]:
        src = raw if isinstance(raw, dict) else {}
        theme = str(src.get("theme_mode") or DEFAULT_PREFERENCES["theme_mode"])
        accent = str(src.get("accent") or DEFAULT_PREFERENCES["accent"])
        density = str(src.get("density") or DEFAULT_PREFERENCES["density"])
        try:
            thresh = int(src.get("large_file_threshold_mb") or DEFAULT_PREFERENCES["large_file_threshold_mb"])
        except (TypeError, ValueError):
            thresh = int(DEFAULT_PREFERENCES["large_file_threshold_mb"])
        raw_pins = src.get("pinned_space_dirs")
        pins: list[str] = []
        if isinstance(raw_pins, list):
            for p in raw_pins:
                if isinstance(p, str):
                    cleaned = p.strip()
                    if cleaned and len(cleaned) <= 512 and cleaned not in pins:
                        pins.append(cleaned)
                if len(pins) >= 2:
                    break
        raw_name = src.get("display_name")
        if isinstance(raw_name, str):
            clean_name = "".join(ch for ch in raw_name if ch.isprintable() and ch not in "\r\n\t").strip()[:32]
        else:
            clean_name = ""
        lang = str(src.get("language") or DEFAULT_PREFERENCES["language"])
        return {
            "theme_mode": theme if theme in _VALID_THEME_MODES else str(DEFAULT_PREFERENCES["theme_mode"]),
            "accent": accent if accent in _VALID_ACCENTS else str(DEFAULT_PREFERENCES["accent"]),
            "density": density if density in _VALID_DENSITIES else str(DEFAULT_PREFERENCES["density"]),
            "large_file_threshold_mb": thresh if thresh in _VALID_THRESHOLDS else int(DEFAULT_PREFERENCES["large_file_threshold_mb"]),
            "pinned_space_dirs": pins,
            "display_name": clean_name,
            "language": lang if lang in _VALID_LANGUAGES else str(DEFAULT_PREFERENCES["language"]),
        }

    @staticmethod
    def _sanitize_window_bounds(raw: Any) -> dict[str, int] | None:
        if not isinstance(raw, dict):
            return None
        try:
            x = int(round(float(raw["x"])))
            y = int(round(float(raw["y"])))
            w = int(round(float(raw["width"])))
            h = int(round(float(raw["height"])))
        except (KeyError, TypeError, ValueError, OverflowError):
            return None
        if w < 1000 or h < 660 or w > 12000 or h > 8000:
            return None
        if abs(x) > 20000 or abs(y) > 20000:
            return None
        return {"x": x, "y": y, "width": w, "height": h}

    def _read_raw_preferences_dict(self) -> dict[str, Any]:
        try:
            raw = self.preferences_file.read_text(encoding="utf-8")
            data = json.loads(raw)
            return data if isinstance(data, dict) else {}
        except (OSError, UnicodeDecodeError, ValueError, json.JSONDecodeError):
            return {}

    def get_preferences(self) -> dict[str, Any]:
        with self._lock:
            return self._sanitize_preferences(self._read_raw_preferences_dict())

    def save_preferences(self, prefs: dict[str, Any]) -> dict[str, Any]:
        clean = self._sanitize_preferences(prefs)
        with self._lock:
            existing = self._read_raw_preferences_dict()
            wb = self._sanitize_window_bounds(existing.get("window_bounds"))
            to_write = dict(clean)
            if wb is not None:
                to_write["window_bounds"] = wb
            self._write_json_atomic(self.preferences_file, to_write)
        return dict(clean)

    def get_window_bounds(self) -> dict[str, int] | None:
        with self._lock:
            return self._sanitize_window_bounds(self._read_raw_preferences_dict().get("window_bounds"))

    def save_window_bounds(self, bounds: dict[str, Any]) -> dict[str, int] | None:
        clean_bounds = self._sanitize_window_bounds(bounds)
        if clean_bounds is None:
            return None
        with self._lock:
            existing = self._read_raw_preferences_dict()
            payload = self._sanitize_preferences(existing)
            payload["window_bounds"] = clean_bounds
            self._write_json_atomic(self.preferences_file, payload)
        return dict(clean_bounds)

    def get_space_trends(self) -> list[dict[str, Any]]:
        with self._lock:
            items = self._read_json_list(self.trends_file)
            items.sort(key=lambda x: str(x.get("date") or ""))
            return items

    def record_space_trend(
        self,
        used_bytes: int,
        total_bytes: int,
        free_bytes: int,
        top_dirs: dict[str, int] | None = None,
        date_str: str | None = None,
    ) -> dict[str, Any]:
        today = date_str or datetime.now(timezone.utc).astimezone().strftime("%Y-%m-%d")
        with self._lock:
            items = self._read_json_list(self.trends_file)
            items.sort(key=lambda x: str(x.get("date") or ""))
            existing = next((x for x in items if x.get("date") == today), None)
            if existing is not None and not top_dirs:
                prev_used = self._safe_int(existing.get("used_bytes"), -1)
                if prev_used >= 0 and abs(int(used_bytes) - prev_used) < 50 * 1024 * 1024:
                    try:
                        prev_ts = datetime.fromisoformat(str(existing.get("recorded_at") or ""))
                        age_sec = (datetime.now(timezone.utc) - prev_ts.astimezone(timezone.utc)).total_seconds()
                        if 0 <= age_sec < 900:
                            return dict(existing)
                    except Exception:
                        pass
            merged_dirs = dict(existing.get("top_dirs") or {}) if existing else {}
            if top_dirs:
                for k, v in top_dirs.items():
                    merged_dirs[str(k)] = max(0, self._safe_int(v, 0))

            entry = {
                "date": today,
                "recorded_at": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
                "used_bytes": max(0, int(used_bytes)),
                "total_bytes": max(0, int(total_bytes)),
                "free_bytes": max(0, int(free_bytes)),
                "top_dirs": merged_dirs,
            }
            items = [x for x in items if x.get("date") != today]
            items.append(entry)
            items.sort(key=lambda x: str(x.get("date") or ""))
            if len(items) > 90:
                items = items[-90:]
            self._write_json_atomic(self.trends_file, items)
            return entry

    def summarize_space_trend(self) -> dict[str, Any]:
        items = self.get_space_trends()
        if len(items) < 2:
            return {
                "has_comparison": False,
                "days_recorded": len(items),
                "days_ago": 0,
                "delta_bytes": 0,
                "delta_human": "0 B",
                "top_growth": [],
                "summary_text": "已开始为您记录空间变化，后续扫描即可追踪增长来源",
                "recent": items[-14:],
            }

        prev = items[-2]
        latest = items[-1]
        try:
            d_prev = date.fromisoformat(str(prev["date"]))
            d_lat = date.fromisoformat(str(latest["date"]))
            days_ago = max(1, (d_lat - d_prev).days)
        except Exception:
            days_ago = 1

        delta_bytes = self._safe_int(latest.get("used_bytes"), 0) - self._safe_int(prev.get("used_bytes"), 0)
        delta_human = _fmt_signed_bytes(delta_bytes)

        # Find top folder changes using the latest two entries that recorded top_dirs
        dir_records = [x for x in items if isinstance(x.get("top_dirs"), dict) and x["top_dirs"]]
        top_growth: list[dict[str, Any]] = []
        if len(dir_records) >= 2:
            d_old = dir_records[-2]["top_dirs"]
            d_new = dir_records[-1]["top_dirs"]
            all_keys = set(d_old.keys()) | set(d_new.keys())
            diffs = []
            for k in all_keys:
                diff = self._safe_int(d_new.get(k), 0) - self._safe_int(d_old.get(k), 0)
                if diff != 0:
                    diffs.append((diff, k))
            diffs.sort(reverse=True)
            for diff, k in diffs[:3]:
                if diff > 0:
                    label = TREND_FOLDER_LABELS.get(k, k)
                    top_growth.append(
                        {
                            "name": k,
                            "label": label,
                            "delta_bytes": diff,
                            "delta_human": _fmt_signed_bytes(diff),
                        }
                    )

        base_msg = f"较上次（{days_ago} 天前）变化：{delta_human}"
        if top_growth:
            lead = top_growth[0]
            summary_text = f"{base_msg}，主要增长在「{lead['label']}」{lead['delta_human']}"
        elif delta_bytes < 0:
            summary_text = f"{base_msg}（已成功腾出更多可用空间）"
        else:
            summary_text = f"{base_msg}（空间使用整体平稳）"

        return {
            "has_comparison": True,
            "days_recorded": len(items),
            "days_ago": days_ago,
            "delta_bytes": delta_bytes,
            "delta_human": delta_human,
            "top_growth": top_growth,
            "summary_text": summary_text,
            "recent": items[-14:],
        }
