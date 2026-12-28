"""Restrained, accurate system resource snapshot for the overview dashboard (Mole-inspired)."""

from __future__ import annotations

import json
import os
import platform
import plistlib
import re
import shutil
import ssl
import subprocess
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import psutil

from .network_doctor import NetworkDoctor, _build_macos_ssl_context
from .safety_guard import SafetyGuard, format_bytes, get_file_disk_usage, safe_stat_status

_HW_CACHE_LOCK = threading.Lock()
_HW_CACHE_TS = 0.0
_HW_CACHE_DATA: dict[str, Any] | None = None
_HW_CACHE_TTL = 30.0

_TRASH_CACHE_LOCK = threading.Lock()
_TRASH_CACHE: dict[str, tuple[float, int | None, dict[str, Any]]] = {}
_TRASH_CACHE_TTL = 10.0


def invalidate_trash_cache(home_dir: Path | None = None) -> None:
    """Clear short-TTL ~/.Trash physical size cache after trash/restore mutations."""
    with _TRASH_CACHE_LOCK:
        if home_dir is None:
            _TRASH_CACHE.clear()
        else:
            key = os.path.realpath(home_dir)
            _TRASH_CACHE.pop(key, None)


def _trash_dir_mtime_ns(home_dir: Path) -> int | None:
    try:
        return (home_dir / ".Trash").stat().st_mtime_ns
    except OSError:
        return None


def _get_trash_staging_info_cached(home_dir: Path, max_entries: int = 20000) -> dict[str, Any]:
    key = os.path.realpath(home_dir)
    cur_mtime = _trash_dir_mtime_ns(home_dir)
    now_mono = time.monotonic()
    with _TRASH_CACHE_LOCK:
        cached = _TRASH_CACHE.get(key)
        if (
            cached is not None
            and (now_mono - cached[0]) < _TRASH_CACHE_TTL
            and cached[1] == cur_mtime
        ):
            return dict(cached[2])
    fresh = _get_trash_staging_info(home_dir, max_entries=max_entries)
    with _TRASH_CACHE_LOCK:
        _TRASH_CACHE[key] = (time.monotonic(), _trash_dir_mtime_ns(home_dir), dict(fresh))
    return fresh


def _get_trash_staging_info(home_dir: Path, max_entries: int = 20000) -> dict[str, Any]:
    """Compute bounded physical size of ~/.Trash for gentle user staging reminder."""
    trash_dir = home_dir / ".Trash"
    total = 0
    needs_fda = False
    t_status = safe_stat_status(trash_dir)
    if t_status == "permission_denied":
        needs_fda = True
    elif t_status == "dir":
        count = 0
        stack: list[Path] = [trash_dir]
        while stack and count < max_entries:
            cur = stack.pop()
            try:
                with os.scandir(cur) as it:
                    for entry in it:
                        count += 1
                        if count >= max_entries:
                            break
                        try:
                            if entry.is_symlink():
                                continue
                            if entry.is_file(follow_symlinks=False):
                                total += get_file_disk_usage(entry.stat(follow_symlinks=False))[0]
                            elif entry.is_dir(follow_symlinks=False):
                                stack.append(Path(entry.path))
                        except PermissionError:
                            needs_fda = True
                        except OSError:
                            continue
            except PermissionError:
                needs_fda = True
            except OSError:
                continue
    threshold = 100 * 1024 * 1024  # 100 MB
    return {
        "size_bytes": total,
        "size_human": format_bytes(total),
        "show_hint": total > threshold,
        "needs_fda": needs_fda,
    }


def parse_memory_pressure(raw_stdout: str) -> tuple[str, str, int | None]:
    """Parse macOS memory_pressure -Q output (free percentage or legacy normal/warn/critical)."""
    out = (raw_stdout or "").strip()
    low = out.lower()
    pct_match = re.search(r"memory\s+free\s+percentage\s*:\s*(\d+)\s*%", low)
    if pct_match:
        free_pct = max(0, min(100, int(pct_match.group(1))))
        if free_pct >= 25:
            return "normal", "正常（绿色）", free_pct
        if free_pct >= 12:
            return "warning", "偏高（黄色）", free_pct
        return "critical", "紧张（红色）", free_pct
    if "normal" in low:
        return "normal", "正常（绿色）", None
    if "warn" in low:
        return "warning", "偏高（黄色）", None
    if "critical" in low:
        return "critical", "紧张（红色）", None
    return "", "", None


def _get_macos_memory_pressure_detail() -> tuple[str, str, int | None]:
    """Read real macOS memory_pressure status & free percentage, falling back to psutil percent."""
    try:
        proc = subprocess.run(
            ["memory_pressure", "-Q"],
            capture_output=True,
            text=True,
            timeout=1.5,
            check=False,
        )
        level, label, free_pct = parse_memory_pressure(proc.stdout or "")
        if level:
            return level, label, free_pct
    except (OSError, subprocess.TimeoutExpired):
        pass

    vm = psutil.virtual_memory()
    if vm.percent < 75:
        return "normal", "正常（绿色）", None
    if vm.percent < 90:
        return "warning", "偏高（黄色）", None
    return "critical", "紧张（红色）", None


def _get_macos_memory_pressure() -> tuple[str, str]:
    level, label, _ = _get_macos_memory_pressure_detail()
    return level, label


def format_uptime_cn(uptime_seconds: int) -> str:
    """Format boot duration seconds into concise human Chinese string."""
    secs = max(0, int(uptime_seconds))
    days, rem = divmod(secs, 86400)
    hours, rem = divmod(rem, 3600)
    mins = rem // 60
    if days > 0:
        return f"{days} 天 {hours} 小时"
    if hours > 0:
        return f"{hours} 小时 {mins} 分钟"
    return f"{max(1, mins)} 分钟"


def parse_disk_hardware(root_plist: dict[str, Any], whole_plist: dict[str, Any]) -> dict[str, Any]:
    """Extract system disk model, filesystem personality, protocol, and SMART status."""
    root = root_plist or {}
    whole = whole_plist or {}
    smart_raw = str(whole.get("SMARTStatus") or root.get("SMARTStatus") or "").strip()
    smart_low = smart_raw.lower()
    if smart_low == "verified":
        smart_status, smart_label, smart_abnormal = "verified", "已验证（健康）", False
    elif "fail" in smart_low or "error" in smart_low:
        smart_status, smart_label, smart_abnormal = "failing", "异常（请立即备份）", True
    elif "not supported" in smart_low:
        smart_status, smart_label, smart_abnormal = "unsupported", "硬件不支持", False
    elif smart_raw:
        smart_status, smart_label, smart_abnormal = "unknown", smart_raw, False
    else:
        smart_status, smart_label, smart_abnormal = "unknown", "暂不可用", False

    volume_name = str(root.get("VolumeName") or "Macintosh HD")
    fs_name = str(root.get("FilesystemName") or root.get("FilesystemType") or "APFS")
    model_name = str(whole.get("MediaName") or root.get("MediaName") or "内置系统盘")
    protocol = str(whole.get("BusProtocol") or root.get("BusProtocol") or "")
    is_ssd = whole.get("SolidState")
    if is_ssd is None:
        is_ssd = root.get("SolidState")

    return {
        "volume_name": volume_name,
        "model_name": model_name,
        "filesystem": fs_name,
        "protocol": protocol or ("固态硬盘" if is_ssd else "系统存储"),
        "is_ssd": bool(is_ssd) if is_ssd is not None else True,
        "smart_status": smart_status,
        "smart_label": smart_label,
        "smart_abnormal": smart_abnormal,
    }


def _to_int(val: Any) -> int | None:
    if isinstance(val, bool) or val is None:
        return None
    if isinstance(val, (int, float)):
        return int(val)
    s = str(val).strip().rstrip("%")
    try:
        return int(float(s))
    except ValueError:
        return None


def _pick_battery_entry(sp_power_list: list[dict[str, Any]] | None) -> dict[str, Any]:
    for item in sp_power_list or []:
        if isinstance(item, dict) and (
            "sppower_battery_health_info" in item
            or "sppower_battery_charge_info" in item
            or item.get("_name") == "spbattery_information"
        ):
            return item
    return {}


def parse_battery_temperature_c(temp_raw: int | None) -> float | None:
    """Safely convert AppleSmartBattery / SMC raw temperature into physical [-5.0, 80.0] °C."""
    if temp_raw is None:
        return None
    val: float | None = None
    if 2680 <= temp_raw <= 3550:
        # AppleSmartBattery reports deci-Kelvin (e.g. 3015 -> 28.4 °C)
        val = round((temp_raw / 10.0) - 273.15, 1)
    elif 3551 <= temp_raw <= 8000:
        # Some Intel/third-party SMC sensors report centi-Celsius (e.g. 3850 -> 38.5 °C)
        val = round(temp_raw / 100.0, 1)
    if val is None or val < -5.0 or val > 80.0:
        return None
    return val


def parse_battery_info(
    ioreg_list: list[dict[str, Any]] | None,
    sp_power_list: list[dict[str, Any]] | None,
    pmset_text: str = "",
) -> dict[str, Any]:
    """Adaptively parse battery health (laptop) or desktop AC-only power status."""
    first_ioreg = (ioreg_list or [{}])[0] if ioreg_list else {}
    if not isinstance(first_ioreg, dict):
        first_ioreg = {}
    sp_batt = _pick_battery_entry(sp_power_list)
    health_info = sp_batt.get("sppower_battery_health_info") or {}
    charge_info = sp_batt.get("sppower_battery_charge_info") or {}

    installed_flag = first_ioreg.get("BatteryInstalled")
    has_sp_batt = bool(health_info or charge_info)
    has_pmset_batt = "internalbattery" in (pmset_text or "").lower()
    has_battery = bool(
        (installed_flag is True or str(installed_flag).lower() in ("yes", "true", "1"))
        or (installed_flag is None and (has_sp_batt or has_pmset_batt))
    )

    if not has_battery:
        return {
            "has_battery": False,
            "power_source": "交流电源供电（无内置电池）",
            "summary_label": "交流电源供电（无内置电池）",
            "condition": "not_applicable",
            "condition_label": "无内置电池",
            "needs_service": False,
            "max_capacity_percent": None,
            "cycle_count": None,
            "current_charge_percent": None,
            "is_charging": False,
            "external_connected": True,
            "fully_charged": False,
            "charge_state_label": "交流电源",
            "temperature_c": None,
        }

    batt_data = first_ioreg.get("BatteryData")
    if not isinstance(batt_data, dict):
        batt_data = {}

    cycle_count = _to_int(health_info.get("sppower_battery_cycle_count"))
    if cycle_count is None:
        cycle_count = _to_int(first_ioreg.get("CycleCount"))
    if cycle_count is None:
        cycle_count = _to_int(batt_data.get("CycleCount"))

    # Max capacity percentage: prefer macOS native calibrated percentage if provided
    max_cap_pct = _to_int(health_info.get("sppower_battery_health_maximum_capacity"))
    if max_cap_pct is None:
        design_cap = _to_int(first_ioreg.get("DesignCapacity")) or _to_int(batt_data.get("DesignCapacity"))
        nominal_cap = (
            _to_int(first_ioreg.get("NominalChargeCapacity"))
            or _to_int(batt_data.get("NominalChargeCapacity"))
            or _to_int(first_ioreg.get("AppleRawMaxCapacity"))
            or _to_int(batt_data.get("AppleRawMaxCapacity"))
        )
        if design_cap and design_cap > 0 and nominal_cap and nominal_cap > 0:
            max_cap_pct = round((nominal_cap / design_cap) * 100)
        else:
            raw_max = _to_int(first_ioreg.get("MaxCapacity"))
            if raw_max is not None and 1 <= raw_max <= 100:
                max_cap_pct = raw_max

    if max_cap_pct is not None:
        max_cap_pct = max(1, min(100, max_cap_pct))

    current_charge = _to_int(charge_info.get("sppower_battery_state_of_charge"))
    if current_charge is None:
        current_charge = _to_int(first_ioreg.get("CurrentCapacity"))
    if current_charge is None:
        m_pct = re.search(r"(\d+)%", pmset_text or "")
        if m_pct:
            current_charge = int(m_pct.group(1))
    if current_charge is not None:
        current_charge = max(0, min(100, current_charge))

    is_charging = bool(
        first_ioreg.get("IsCharging") is True
        or str(charge_info.get("sppower_battery_is_charging", "")).upper() == "TRUE"
    )
    fully_charged = bool(
        first_ioreg.get("FullyCharged") is True
        or str(charge_info.get("sppower_battery_fully_charged", "")).upper() == "TRUE"
    )
    external_connected = bool(
        first_ioreg.get("ExternalConnected") is True
        or "ac power" in (pmset_text or "").lower()
    )

    if is_charging:
        charge_state_label = "正在充电"
    elif fully_charged:
        charge_state_label = "已充满（交流电源）"
    elif external_connected:
        charge_state_label = "已接电源（暂未充电）"
    else:
        charge_state_label = "使用电池供电"

    temp_raw = _to_int(first_ioreg.get("Temperature"))
    if temp_raw is None:
        temp_raw = _to_int(batt_data.get("Temperature"))
    temperature_c = parse_battery_temperature_c(temp_raw)

    raw_health = str(health_info.get("sppower_battery_health") or "").strip().lower()
    perm_fail = _to_int(first_ioreg.get("PermanentFailureStatus"))
    needs_service = bool(
        (perm_fail is not None and perm_fail > 0)
        or (raw_health and any(tok in raw_health for tok in ("service", "poor", "fair", "check", "replace")))
        or (max_cap_pct is not None and max_cap_pct < 80)
    )
    condition = "service_recommended" if needs_service else "normal"
    condition_label = "建议维修" if needs_service else "正常"

    cap_part = f"最大容量 {max_cap_pct}%" if max_cap_pct is not None else "电池健康正常"
    cycle_part = f" · {cycle_count} 次循环" if cycle_count is not None else ""
    summary_label = f"电池 {cap_part} ({condition_label}){cycle_part}"

    return {
        "has_battery": True,
        "power_source": "交流电源" if external_connected else "内置电池",
        "summary_label": summary_label,
        "condition": condition,
        "condition_label": condition_label,
        "needs_service": needs_service,
        "max_capacity_percent": max_cap_pct,
        "cycle_count": cycle_count,
        "current_charge_percent": current_charge,
        "is_charging": is_charging,
        "external_connected": external_connected,
        "fully_charged": fully_charged,
        "charge_state_label": charge_state_label,
        "temperature_c": temperature_c,
    }


def collect_sysctl_values(keys: list[str], timeout: float = 2.0) -> dict[str, str]:
    """Query sysctl with `-i` and keep valid key:value pairs even if some OIDs fail on Intel Macs."""
    if not keys:
        return {}
    try:
        proc = subprocess.run(
            ["sysctl", "-i", *keys],
            capture_output=True,
            timeout=timeout,
            check=False,
        )
        raw = (proc.stdout or b"").decode("utf-8", "replace")
    except (OSError, subprocess.TimeoutExpired):
        return {}
    allowed = set(keys)
    out: dict[str, str] = {}
    for line in raw.splitlines():
        if ":" not in line:
            continue
        k, v = line.split(":", 1)
        k_s = k.strip()
        v_s = v.strip()
        if k_s in allowed and v_s:
            out[k_s] = v_s
    return out


def _run_read_only_cmd(cmd: list[str], timeout: float = 3.0) -> bytes:
    try:
        proc = subprocess.run(cmd, capture_output=True, timeout=timeout, check=False)
        return proc.stdout if proc.returncode == 0 else b""
    except (OSError, subprocess.TimeoutExpired):
        return b""


def get_hardware_details(force_refresh: bool = False) -> dict[str, Any]:
    """Collect read-only local hardware, storage, memory, and adaptive battery health (<0.5s cached)."""
    global _HW_CACHE_TS, _HW_CACHE_DATA
    now_mono = time.monotonic()
    with _HW_CACHE_LOCK:
        if not force_refresh and _HW_CACHE_DATA is not None and (now_mono - _HW_CACHE_TS) < _HW_CACHE_TTL:
            return _HW_CACHE_DATA

    def _collect_sysctl() -> dict[str, str]:
        keys = [
            "hw.model",
            "machdep.cpu.brand_string",
            "hw.ncpu",
            "hw.perflevel0.physicalcpu",
            "hw.perflevel1.physicalcpu",
            "hw.memsize",
        ]
        return collect_sysctl_values(keys, timeout=2.0)

    def _collect_sw_vers() -> dict[str, str]:
        raw = _run_read_only_cmd(["sw_vers"], timeout=2.0).decode("utf-8", "replace")
        out: dict[str, str] = {}
        for line in raw.splitlines():
            if ":" in line:
                k, v = line.split(":", 1)
                out[k.strip()] = v.strip()
        return out

    def _collect_profiler() -> dict[str, Any]:
        import json

        raw = _run_read_only_cmd(
            ["system_profiler", "SPHardwareDataType", "SPPowerDataType", "-json"],
            timeout=3.5,
        )
        if not raw.strip():
            return {}
        try:
            data = json.loads(raw.decode("utf-8", "replace"))
            return data if isinstance(data, dict) else {}
        except ValueError:
            return {}

    def _collect_disk() -> tuple[dict[str, Any], dict[str, Any]]:
        raw_root = _run_read_only_cmd(["diskutil", "info", "-plist", "/"], timeout=3.0)
        root_pl: dict[str, Any] = {}
        if raw_root.strip():
            try:
                loaded_root = plistlib.loads(raw_root)
                if isinstance(loaded_root, dict):
                    root_pl = loaded_root
            except Exception:
                root_pl = {}
        whole_id = root_pl.get("ParentWholeDisk")
        whole_pl: dict[str, Any] = {}
        if whole_id and isinstance(whole_id, str):
            raw_whole = _run_read_only_cmd(["diskutil", "info", "-plist", whole_id], timeout=3.0)
            if raw_whole.strip():
                try:
                    whole_pl = plistlib.loads(raw_whole)
                except Exception:
                    whole_pl = {}
        return root_pl if isinstance(root_pl, dict) else {}, whole_pl if isinstance(whole_pl, dict) else {}

    def _collect_ioreg_battery() -> list[dict[str, Any]]:
        raw = _run_read_only_cmd(["ioreg", "-r", "-c", "AppleSmartBattery", "-a"], timeout=2.5)
        if not raw.strip():
            return []
        try:
            loaded = plistlib.loads(raw)
            return loaded if isinstance(loaded, list) else []
        except Exception:
            return []

    def _collect_pmset() -> str:
        return _run_read_only_cmd(["pmset", "-g", "batt"], timeout=2.0).decode("utf-8", "replace")

    def _collect_mem_pressure() -> tuple[str, str, int | None]:
        raw = _run_read_only_cmd(["memory_pressure", "-Q"], timeout=2.0).decode("utf-8", "replace")
        level, label, free_pct = parse_memory_pressure(raw)
        if not level:
            level, label = _get_macos_memory_pressure()
        return level, label, free_pct

    with ThreadPoolExecutor(max_workers=6) as pool:
        f_sys = pool.submit(_collect_sysctl)
        f_sw = pool.submit(_collect_sw_vers)
        f_sp = pool.submit(_collect_profiler)
        f_disk = pool.submit(_collect_disk)
        f_ioreg = pool.submit(_collect_ioreg_battery)
        f_pmset = pool.submit(_collect_pmset)
        f_mem = pool.submit(_collect_mem_pressure)

        sys_vals = f_sys.result()
        sw_vals = f_sw.result()
        sp_data = f_sp.result()
        root_pl, whole_pl = f_disk.result()
        ioreg_list = f_ioreg.result()
        pmset_txt = f_pmset.result()
        mem_level, mem_label, mem_free_pct = f_mem.result()

    sp_hw_list = sp_data.get("SPHardwareDataType") or []
    sp_hw = sp_hw_list[0] if sp_hw_list and isinstance(sp_hw_list[0], dict) else {}
    sp_power_list = sp_data.get("SPPowerDataType") or []

    model_id = sys_vals.get("hw.model") or str(sp_hw.get("machine_model") or platform.machine())
    machine_name = str(sp_hw.get("machine_name") or "Mac")
    chip_name = sys_vals.get("machdep.cpu.brand_string") or str(sp_hw.get("chip_type") or platform.processor() or platform.machine())
    total_cores = _to_int(sys_vals.get("hw.ncpu")) or (psutil.cpu_count(logical=True) or 0)
    p_cores = _to_int(sys_vals.get("hw.perflevel0.physicalcpu"))
    e_cores = _to_int(sys_vals.get("hw.perflevel1.physicalcpu"))
    if p_cores is not None and e_cores is not None:
        cores_label = f"{total_cores} 核 ({p_cores} 性能 + {e_cores} 能效)"
    elif total_cores:
        cores_label = f"{total_cores} 核"
    else:
        cores_label = platform.machine()

    vm = psutil.virtual_memory()
    mem_bytes = _to_int(sys_vals.get("hw.memsize")) or vm.total
    mem_total_human = str(sp_hw.get("physical_memory") or format_bytes(mem_bytes))

    os_version = sw_vals.get("ProductVersion") or platform.mac_ver()[0] or "macOS"
    os_build = sw_vals.get("BuildVersion") or ""
    macos_label = f"macOS {os_version}" + (f" ({os_build})" if os_build else "")

    boot_ts = int(psutil.boot_time())
    uptime_secs = max(0, int(time.time()) - boot_ts)
    uptime_label = format_uptime_cn(uptime_secs)

    storage = parse_disk_hardware(root_pl, whole_pl)
    battery = parse_battery_info(ioreg_list, sp_power_list, pmset_txt)

    basic = {
        "machine_name": machine_name,
        "model_identifier": model_id,
        "chip_name": chip_name,
        "cpu_cores_label": cores_label,
        "total_cores": total_cores,
        "memory_total_human": mem_total_human,
        "memory_total_bytes": mem_bytes,
        "os_version": os_version,
        "os_build": os_build,
        "macos_label": macos_label,
        "arch": platform.machine(),
        "uptime_seconds": uptime_secs,
        "uptime_label": uptime_label,
    }
    memory = {
        "total_human": mem_total_human,
        "used_human": format_bytes(vm.used),
        "available_human": format_bytes(vm.available),
        "pressure_level": mem_level,
        "pressure_label": mem_label,
        "free_percent": mem_free_pct,
        "note": "macOS 主动将闲置内存用于系统文件缓存，仅看真实内存压力等级即可",
    }

    copy_lines = [
        f"机型：{machine_name} ({model_id})",
        f"芯片与核心：{chip_name} · {cores_label}",
        f"内存：{mem_total_human}（压力状态：{mem_label}）",
        f"系统：{macos_label}",
        f"连续开机：{uptime_label}",
        f"系统盘：{storage['model_name']} · {storage['filesystem']} · SMART {storage['smart_label']}",
        f"电池/供电：{battery['summary_label']}",
    ]

    result = {
        "fetched_at": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
        "basic": basic,
        "memory": memory,
        "storage": storage,
        "battery": battery,
        "copy_summary": "\n".join(copy_lines),
    }

    with _HW_CACHE_LOCK:
        _HW_CACHE_TS = time.monotonic()
        _HW_CACHE_DATA = result
    return result


def _get_real_apfs_disk_usage(home_path: str) -> dict[str, Any]:
    """Read real disk usage on macOS Data volume without inflating 'purgeable' space."""
    target = "/System/Volumes/Data" if os.path.exists("/System/Volumes/Data") else home_path
    du = shutil.disk_usage(target)
    used = du.total - du.free
    used_percent = round((used / du.total) * 100.0, 1) if du.total > 0 else 0.0
    return {
        "mount": target,
        "total_bytes": du.total,
        "total_human": format_bytes(du.total),
        "used_bytes": used,
        "used_human": format_bytes(used),
        "free_bytes": du.free,
        "free_human": format_bytes(du.free),
        "used_percent": used_percent,
        "honesty_note": "严格显示 macOS 真实可用物理空间，不将系统 Purgeable 缓存虚标为可清理垃圾。",
    }


def _check_full_disk_access(home_dir: Path) -> dict[str, Any]:
    """Detect whether the current process appears to have macOS Full Disk Access without bare .exists() crashes."""
    probes = [
        home_dir / ".Trash",
        home_dir / "Library" / "Safari",
        home_dir / "Library" / "Mail",
        home_dir / "Library" / "Messages",
    ]
    denied = False
    checked = 0
    for probe in probes:
        st = safe_stat_status(probe)
        if st == "permission_denied":
            denied = True
            checked += 1
            break
        if st != "dir":
            continue
        checked += 1
        try:
            with os.scandir(probe) as it:
                next(it, None)
        except PermissionError:
            denied = True
            break
        except OSError:
            continue

    has_fda = (not denied) if checked > 0 else True
    return {
        "full_disk_access": has_fda,
        "fda_url": "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
    }


def get_overview_snapshot(guard: SafetyGuard, net_doctor: NetworkDoctor) -> dict[str, Any]:
    disk = _get_real_apfs_disk_usage(str(guard.home_dir))
    cpu_cores_logical = psutil.cpu_count(logical=True) or 0
    cpu_cores_physical = psutil.cpu_count(logical=False) or 0
    load_avg = os.getloadavg() if hasattr(os, "getloadavg") else (0.0, 0.0, 0.0)

    with ThreadPoolExecutor(max_workers=5) as pool:
        f_cpu = pool.submit(psutil.cpu_percent, 0.15)
        f_mem = pool.submit(_get_macos_memory_pressure_detail)
        f_net = pool.submit(
            getattr(net_doctor, "get_network_summary", net_doctor.get_network_snapshot)
        )
        f_trash = pool.submit(_get_trash_staging_info_cached, guard.home_dir)
        f_fda = pool.submit(_check_full_disk_access, guard.home_dir)

        cpu_percent = f_cpu.result()
        pressure_level, pressure_label, mem_free_pct = f_mem.result()
        net_snap = f_net.result()
        trash_info = f_trash.result()
        fda_info = f_fda.result()

    vm = psutil.virtual_memory()
    if mem_free_pct is not None:
        pressure_load_pct = max(4, min(100, 100 - int(mem_free_pct)))
    else:
        pressure_load_pct = {"normal": 28, "warning": 68, "critical": 92}.get(pressure_level, 28)

    guard.storage.record_space_trend(
        used_bytes=disk["used_bytes"],
        total_bytes=disk["total_bytes"],
        free_bytes=disk["free_bytes"],
    )
    space_trend = guard.storage.summarize_space_trend()
    history = guard.storage.get_history(limit=20)
    def _safe_hist_int(val: Any) -> int:
        if isinstance(val, bool) or val is None:
            return 0
        try:
            return int(val)
        except (TypeError, ValueError):
            return 0

    total_reclaimed_history = sum(_safe_hist_int(h.get("reclaimed_bytes")) for h in history)

    return {
        "generated_at": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
        "machine": {
            "hostname": platform.node(),
            "macos_version": platform.mac_ver()[0] or platform.platform(),
            "arch": platform.machine(),
            "home_dir": str(guard.home_dir),
        },
        "disk": disk,
        "cpu": {
            "usage_percent": round(cpu_percent, 1),
            "logical_cores": cpu_cores_logical,
            "physical_cores": cpu_cores_physical,
            "load_avg_1m": round(load_avg[0], 2),
            "load_avg_5m": round(load_avg[1], 2),
            "load_avg_15m": round(load_avg[2], 2),
        },
        "memory": {
            "total_bytes": vm.total,
            "total_human": format_bytes(vm.total),
            "used_bytes": vm.used,
            "used_human": format_bytes(vm.used),
            "available_bytes": vm.available,
            "available_human": format_bytes(vm.available),
            "used_percent": round(vm.percent, 1),
            "free_percent": mem_free_pct,
            "pressure_load_percent": pressure_load_pct,
            "pressure_level": pressure_level,
            "pressure_label": pressure_label,
            "honesty_note": "macOS 会智能将空闲内存用于文件缓存；不提供伪科学“一键释放内存”按钮。",
        },
        "network_summary": {
            "mode_summary": net_snap["mode_summary"],
            "system_proxy_enabled": bool(
                (net_snap.get("system_proxy") or {}).get("http_enabled")
                or (net_snap.get("system_proxy") or {}).get("https_enabled")
                or (net_snap.get("system_proxy") or {}).get("socks_enabled")
            ),
            "tun_active": net_snap["interfaces"]["tun_active"],
            "utun_names": [u["name"] for u in net_snap["interfaces"]["utun_interfaces"]],
            "active_interfaces": net_snap["interfaces"]["active_interfaces"],
            "is_dead_proxy": net_snap["dead_proxy"]["is_dead_proxy"],
            "detected_clients_count": len(net_snap["detected_proxy_clients"]),
            "detected_clients_names": [c["name"] for c in net_snap["detected_proxy_clients"]],
        },
        "cleanup_stats": {
            "exclusions_count": len(guard.storage.get_exclusions()),
            "history_count": len(history),
            "recent_reclaimed_human": format_bytes(total_reclaimed_history),
        },
        "space_trend": space_trend,
        "trash": trash_info,
        "permissions": fda_info,
    }


def parse_semver_tuple(raw: str | None) -> tuple[int, int, int]:
    """Parse a semantic version string such as 'v1.2.0' into a comparable 3-int tuple."""
    text = str(raw or "").strip().lstrip("vV")
    m = re.search(r"(\d+)\.(\d+)(?:\.(\d+))?", text)
    if not m:
        return (0, 0, 0)
    return (int(m.group(1)), int(m.group(2)), int(m.group(3) or 0))


def _resolve_system_proxy_map() -> dict[str, str]:
    """Read macOS HTTP/HTTPS proxy from env or scutil --proxy for manual update checks."""
    proxies: dict[str, str] = {}
    env_http = os.environ.get("HTTP_PROXY") or os.environ.get("http_proxy")
    env_https = os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy")
    if env_http:
        proxies["http"] = env_http
    if env_https:
        proxies["https"] = env_https
    if proxies:
        if "http" in proxies and "https" not in proxies:
            proxies["https"] = proxies["http"]
        return proxies
    try:
        proc = subprocess.run(
            ["scutil", "--proxy"],
            capture_output=True,
            text=True,
            timeout=1.5,
            check=False,
        )
        if proc.returncode != 0 or not proc.stdout:
            return proxies
        kv: dict[str, str] = {}
        for line in proc.stdout.splitlines():
            if ":" in line:
                k, v = line.split(":", 1)
                kv[k.strip()] = v.strip()
        if kv.get("HTTPSEnable") == "1" and kv.get("HTTPSProxy") and kv.get("HTTPSPort"):
            proxies["https"] = f"http://{kv['HTTPSProxy']}:{kv['HTTPSPort']}"
        if kv.get("HTTPEnable") == "1" and kv.get("HTTPProxy") and kv.get("HTTPPort"):
            proxies["http"] = f"http://{kv['HTTPProxy']}:{kv['HTTPPort']}"
        if "http" in proxies and "https" not in proxies:
            proxies["https"] = proxies["http"]
    except Exception:
        pass
    return proxies


def check_github_latest_release(
    current_version: str,
    repo: str = "dluci8441-a11y/Klear",
    timeout: float = 5.0,
) -> dict[str, Any]:
    """User-triggered manual check against GitHub Releases API (never called in background)."""
    clean_cur = str(current_version or "0.0.0").strip().lstrip("vV") or "0.0.0"
    default_releases_url = f"https://github.com/{repo}/releases"
    allowed_download_prefix = f"https://github.com/{repo}/releases/download/"
    arch = "arm64" if platform.machine().lower() in ("arm64", "aarch64") else "x86_64"
    brew_upgrade_cmd = "brew upgrade --cask klear"
    api_url = f"https://api.github.com/repos/{repo}/releases/latest"
    req = urllib.request.Request(
        api_url,
        headers={
            "Accept": "application/vnd.github+json",
            "User-Agent": f"Klear/{clean_cur}",
        },
        method="GET",
    )
    proxy_map = _resolve_system_proxy_map()
    ssl_ctx = _build_macos_ssl_context()
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler(proxy_map),
        urllib.request.HTTPSHandler(context=ssl_ctx),
    )
    try:
        with opener.open(req, timeout=timeout) as resp:
            status = getattr(resp, "status", 200)
            raw_bytes = resp.read(256 * 1024)
        if int(status) >= 400:
            return {
                "checked": False,
                "current_version": clean_cur,
                "latest_version": "",
                "has_update": False,
                "release_url": default_releases_url,
                "published_at": "",
                "arch": arch,
                "dmg_url": "",
                "dmg_filename": "",
                "release_notes": "",
                "brew_upgrade_command": brew_upgrade_cmd,
                "error": f"GitHub API 返回状态码 {status}",
            }
        data = json.loads(raw_bytes.decode("utf-8", errors="replace"))
        if not isinstance(data, dict):
            raise ValueError("Invalid release payload")
        tag_name = str(data.get("tag_name") or data.get("name") or "").strip()
        latest_clean = tag_name.lstrip("vV")
        raw_html = str(data.get("html_url") or "").strip()
        release_url = (
            raw_html
            if raw_html.startswith(default_releases_url)
            else default_releases_url
        )
        dmg_url = ""
        dmg_filename = ""
        assets = data.get("assets")
        if isinstance(assets, list):
            expected_suffix = f"-{arch}.dmg"
            for asset in assets:
                if not isinstance(asset, dict):
                    continue
                aname = str(asset.get("name") or "").strip()
                aurl = str(asset.get("browser_download_url") or "").strip()
                if aname.lower().endswith(expected_suffix) and aurl.startswith(allowed_download_prefix):
                    dmg_url = aurl
                    dmg_filename = aname
                    break
        raw_body = str(data.get("body") or "")
        clean_lines: list[str] = []
        for raw_ln in raw_body.splitlines():
            ln = re.sub(r"<[^>]+>", "", raw_ln).strip()
            if not ln:
                continue
            if ln.startswith("```"):
                continue
            clean_lines.append(ln)
            if sum(len(x) + 1 for x in clean_lines) >= 1200:
                break
        release_notes = "\n".join(clean_lines)[:1200]
        has_update = bool(
            latest_clean and parse_semver_tuple(latest_clean) > parse_semver_tuple(clean_cur)
        )
        return {
            "checked": True,
            "current_version": clean_cur,
            "latest_version": latest_clean or clean_cur,
            "has_update": has_update,
            "release_url": release_url,
            "published_at": str(data.get("published_at") or "").strip(),
            "arch": arch,
            "dmg_url": dmg_url,
            "dmg_filename": dmg_filename,
            "release_notes": release_notes,
            "brew_upgrade_command": brew_upgrade_cmd,
            "error": None,
        }
    except urllib.error.HTTPError as exc:
        return {
            "checked": False,
            "current_version": clean_cur,
            "latest_version": "",
            "has_update": False,
            "release_url": default_releases_url,
            "published_at": "",
            "arch": arch,
            "dmg_url": "",
            "dmg_filename": "",
            "release_notes": "",
            "brew_upgrade_command": brew_upgrade_cmd,
            "error": f"GitHub API 请求受限或失败 (HTTP {exc.code})",
        }
    except Exception as exc:
        return {
            "checked": False,
            "current_version": clean_cur,
            "latest_version": "",
            "has_update": False,
            "release_url": default_releases_url,
            "published_at": "",
            "arch": arch,
            "dmg_url": "",
            "dmg_filename": "",
            "release_notes": "",
            "brew_upgrade_command": brew_upgrade_cmd,
            "error": str(exc) or "网络连接超时或无法访问 GitHub",
        }
