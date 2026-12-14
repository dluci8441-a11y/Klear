"""Network & Proxy Doctor for Klear.

Includes:
- scutil --proxy & networksetup snapshot
- utun* TUN interface detection
- listening port -> process mapping
- dead proxy detection & safe one-click rescue (disables broken system proxy toggles without deleting configs)
- ExceptionsList audit & standard LAN bypass repair
- transparent osascript single-prompt DNS cache flush
- on-demand lightweight network diagnostics (local DNS, direct latency, proxy port reachability)
- pure-stdlib multi-source UTC system time accuracy check (<3s green, 3-8s yellow, >=8s red) + osascript sntp calibration
- mainstream macOS rule proxy & VPN client detection with "已锁定保护" status
"""

from __future__ import annotations

import concurrent.futures
import email.utils
import http.client
import ipaddress
import os
import re
import socket
import ssl
import struct
import subprocess
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from .proxy_registry import (
    PROXY_CLIENT_SPECS,
    PROXY_DOT_CONFIG_PREFIXES,
    PROXY_EXACT_TOKENS,
    PROXY_PORT_TAG_PATTERNS,
)
from pathlib import Path
from typing import Any

import psutil

STANDARD_BYPASS_RULES: tuple[str, ...] = (
    "127.0.0.1",
    "localhost",
    "*.local",
    "169.254/16",
    "10.0.0.0/8",
    "172.16.0.0/12",
    "192.168.0.0/16",
)

NTP_EPOCH_DELTA = 2208988800  # 1900-01-01 to 1970-01-01 in seconds
NTP_SERVERS: tuple[str, ...] = (
    "time.apple.com",
    "ntp.aliyun.com",
    "time.cloudflare.com",
    "pool.ntp.org",
)
HTTPS_TIME_HOSTS: tuple[str, ...] = (
    "www.apple.com",
    "www.baidu.com",
    "cp.cloudflare.com",
)

# Mainstream proxy specs live in backend/proxy_registry.py

def parse_scutil_proxy(output: str) -> dict[str, Any]:
    """Parse `scutil --proxy` text output into structured proxy configuration."""
    kv: dict[str, str] = {}
    exceptions: list[str] = []
    in_exceptions = False

    for raw_line in output.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if line.startswith("ExceptionsList"):
            in_exceptions = True
            continue
        if in_exceptions:
            if line == "}":
                in_exceptions = False
                continue
            m_item = re.match(r"^\d+\s*:\s*(.+)$", line)
            if m_item:
                exceptions.append(m_item.group(1).strip())
            continue
        m_kv = re.match(r"^([A-Za-z0-9_]+)\s*:\s*(.+)$", line)
        if m_kv:
            kv[m_kv.group(1)] = m_kv.group(2).strip()

    def _int_val(key: str, default: int = 0) -> int:
        try:
            return int(kv.get(key, default))
        except (TypeError, ValueError):
            return default

    return {
        "http_enabled": _int_val("HTTPEnable") == 1,
        "http_host": kv.get("HTTPProxy", ""),
        "http_port": _int_val("HTTPPort"),
        "https_enabled": _int_val("HTTPSEnable") == 1,
        "https_host": kv.get("HTTPSProxy", ""),
        "https_port": _int_val("HTTPSPort"),
        "socks_enabled": _int_val("SOCKSEnable") == 1,
        "socks_host": kv.get("SOCKSProxy", ""),
        "socks_port": _int_val("SOCKSPort"),
        "pac_enabled": _int_val("ProxyAutoConfigEnable") == 1,
        "pac_url": kv.get("ProxyAutoConfigURLString", ""),
        "exceptions_list": exceptions,
    }


_INTERNAL_HOST_SUFFIXES: tuple[str, ...] = (
    ".local",
    ".localhost",
    ".localdomain",
    ".internal",
    ".lan",
    ".home",
    ".arpa",
    ".intranet",
    ".corp",
    ".private",
)
_INTERNAL_EXACT_HOSTS: frozenset[str] = frozenset({"localhost", "broadcasthost", "ip6-localhost", "ip6-loopback"})
_DOMAIN_RFC_RE = re.compile(
    r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$"
)
_TLD_RE = re.compile(r"^(?:[a-z]{2,24}|xn--[a-z0-9]{2,59})$")


def validate_public_domain(raw_domain: str) -> tuple[bool, str]:
    """Strictly validate a public FQDN and reject raw IPs, URLs, localhost, and internal domains (SSRF defense)."""
    if not raw_domain or not isinstance(raw_domain, str):
        return False, "请输入要检测的公网域名，例如 github.com"
    s = raw_domain.strip()
    if not s or len(s) > 253:
        return False, "域名不能为空或超过 253 个字符"
    if any(ch.isspace() for ch in s) or any(tok in s for tok in ("://", "/", "?", "#", "@", ":", "\\", "%", "[", "]")):
        return False, "仅允许输入纯公网域名（请勿包含协议前缀、端口、路径或特殊符号）"

    host = s.rstrip(".").lower()
    if not host:
        return False, "域名格式无效"

    try:
        ipaddress.ip_address(host)
        return False, "为防止 SSRF 探测内网，拒绝直接输入 IP 地址"
    except ValueError:
        pass

    if host in _INTERNAL_EXACT_HOSTS or any(host.endswith(suf) for suf in _INTERNAL_HOST_SUFFIXES):
        return False, "拒绝探测本地或内网保留域名（SSRF 防护）"

    if not _DOMAIN_RFC_RE.fullmatch(host):
        return False, "请输入合法的多级公网域名（例如 github.com 或 apple.com）"

    labels = host.split(".")
    if any(lbl.isdigit() for lbl in labels):
        return False, "不支持全数字分段或伪装 IP 格式的域名"
    if not _TLD_RE.fullmatch(labels[-1]):
        return False, "顶级域名格式无效"
    return True, host


def _normalize_ip_obj(ip_str: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address | None:
    try:
        ip_obj = ipaddress.ip_address(ip_str.split("%", 1)[0].strip())
        if isinstance(ip_obj, ipaddress.IPv6Address) and ip_obj.ipv4_mapped is not None:
            return ip_obj.ipv4_mapped
        return ip_obj
    except ValueError:
        return None


def _is_clash_fake_ip(ip_str: str) -> bool:
    ip_obj = _normalize_ip_obj(ip_str)
    if ip_obj is None:
        return False
    return isinstance(ip_obj, ipaddress.IPv4Address) and ip_obj in ipaddress.ip_network("198.18.0.0/15")


def _is_global_public_ip(ip_str: str) -> bool:
    ip_obj = _normalize_ip_obj(ip_str)
    if ip_obj is None:
        return False
    if ip_obj.is_private or ip_obj.is_loopback or ip_obj.is_link_local or ip_obj.is_multicast or ip_obj.is_reserved or ip_obj.is_unspecified:
        return False
    if isinstance(ip_obj, ipaddress.IPv4Address) and ip_obj in ipaddress.ip_network("100.64.0.0/10"):
        return False
    return bool(ip_obj.is_global)


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Prevent redirect following during bounded single-hop domain probes."""

    def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> None:
        return None


def _build_macos_ssl_context() -> ssl.SSLContext:
    """Create SSL context using macOS system CA bundle so standalone venv/PyInstaller verifies HTTPS properly."""
    for cafile in ("/etc/ssl/cert.pem", "/private/etc/ssl/cert.pem"):
        if os.path.isfile(cafile):
            try:
                return ssl.create_default_context(cafile=cafile)
            except Exception:
                pass
    return ssl.create_default_context()


def _probe_egress_endpoints(
    urls: tuple[str, ...],
    proxy_url: str | None = None,
    timeout: float = 3.5,
) -> tuple[bool, float | None, str | None]:
    """Probe multiple lightweight endpoints concurrently; succeed as soon as any returns HTTP < 500."""
    ctx = _build_macos_ssl_context()

    def _one(url: str) -> tuple[bool, float, str]:
        t0 = time.monotonic()
        try:
            handlers: list[urllib.request.BaseHandler] = []
            if proxy_url:
                handlers.append(urllib.request.ProxyHandler({"http": proxy_url, "https": proxy_url}))
            if url.startswith("https://"):
                handlers.append(urllib.request.HTTPSHandler(context=ctx))
            opener = urllib.request.build_opener(*handlers)
            req = urllib.request.Request(url, method="HEAD")
            with opener.open(req, timeout=timeout) as resp:
                ms = round((time.monotonic() - t0) * 1000.0, 1)
                return (resp.status < 500), ms, url
        except Exception:
            ms = round((time.monotonic() - t0) * 1000.0, 1)
            return False, ms, url

    best_ms: float | None = None
    best_url: str | None = None
    pool = concurrent.futures.ThreadPoolExecutor(max_workers=min(4, len(urls)))
    try:
        futures = [pool.submit(_one, u) for u in urls]
        for fut in concurrent.futures.as_completed(futures, timeout=4.0):
            ok, ms, u = fut.result()
            if ok:
                best_ms = ms
                best_url = u
                for rem in futures:
                    rem.cancel()
                break
    except concurrent.futures.TimeoutError:
        pass
    finally:
        pool.shutdown(wait=False, cancel_futures=True)
    return (best_url is not None), best_ms, best_url


def classify_time_drift(abs_drift_seconds: float) -> tuple[str, str]:
    """Classify UTC clock drift according to <3s normal / 3-8s warning / >=8s critical thresholds."""
    if abs_drift_seconds < 3.0:
        return "normal", "绿色正常（误差小于 3 秒，加密网络连接时间准确）"
    if abs_drift_seconds < 8.0:
        return "warning", "黄色提醒（误差 3~8 秒，接近安全连接时间容忍上限，建议校准）"
    return "critical", "红色告警（误差超过 8 秒，可能导致加密连接握手失败，请立即校准）"


def _resolve_host_bounded(host: str, port: int = 443, timeout: float = 2.5) -> list[Any]:
    """Run socket.getaddrinfo with a bounded wall-clock timeout so offline/dead DNS cannot stall."""
    pool = concurrent.futures.ThreadPoolExecutor(max_workers=1)
    fut = pool.submit(socket.getaddrinfo, host, port, type=socket.SOCK_STREAM)
    try:
        return fut.result(timeout=timeout)
    except concurrent.futures.TimeoutError as exc:
        raise TimeoutError(f"DNS 解析超时 ({timeout:.1f}s)") from exc
    finally:
        pool.shutdown(wait=False, cancel_futures=True)


def query_ntp_utc(server: str, timeout: float = 2.0) -> tuple[float, float] | None:
    """Send pure-stdlib UDP 123 SNTP v3 request; returns (utc_timestamp, rtt_ms) or None."""
    packet = bytearray(48)
    packet[0] = 0x1B  # LI=0, VN=3, Mode=3 (client)
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.settimeout(timeout)
    try:
        addrs = _resolve_host_bounded(server, 123, timeout=timeout)
        target_addr = addrs[0][4][0] if addrs else server
        t0 = time.monotonic()
        sock.sendto(packet, (target_addr, 123))
        data, _ = sock.recvfrom(1024)
        rtt_ms = (time.monotonic() - t0) * 1000.0
        if len(data) < 48:
            return None
        sec, frac = struct.unpack("!II", data[40:48])
        ntp_ts = sec + frac / float(1 << 32)
        unix_ts = ntp_ts - NTP_EPOCH_DELTA
        return unix_ts + (rtt_ms / 2000.0), round(rtt_ms, 1)
    except (OSError, TimeoutError):
        return None
    finally:
        sock.close()


def query_https_utc(host: str, timeout: float = 2.5) -> tuple[float, float] | None:
    """Fallback UTC query via HTTPS HEAD `Date` header using stdlib http.client."""
    conn = None
    try:
        t0 = time.monotonic()
        addrs = _resolve_host_bounded(host, 443, timeout=min(timeout, 2.0))
        if not addrs:
            return None
        conn = http.client.HTTPSConnection(host, timeout=timeout, context=_build_macos_ssl_context())
        conn.request("HEAD", "/")
        resp = conn.getresponse()
        rtt_ms = (time.monotonic() - t0) * 1000.0
        date_hdr = resp.getheader("Date")
        if not date_hdr:
            return None
        dt = email.utils.parsedate_to_datetime(date_hdr)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.timestamp() + (rtt_ms / 2000.0), round(rtt_ms, 1)
    except Exception:
        return None
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


def analyze_bypass_rules(
    exceptions_list: list[str],
    *,
    tun_active: bool = False,
    system_proxy_enabled: bool = True,
) -> dict[str, Any]:
    """Check whether standard local/LAN bypass entries are present."""
    existing_norm = {item.strip().lower() for item in exceptions_list if item.strip()}
    missing = [rule for rule in STANDARD_BYPASS_RULES if rule.lower() not in existing_norm]
    is_tun_only = bool(tun_active and not system_proxy_enabled)
    needs_warning = bool(missing) and not is_tun_only
    if not missing:
        status = "healthy"
        message = "标准内网绕过规则完整"
    elif is_tun_only:
        status = "info"
        message = "当前为 TUN 接管模式，系统代理未开启；绕过列表仅在切换回系统代理模式时生效"
    else:
        status = "warning"
        message = f"缺失 {len(missing)} 项：{', '.join(missing)}"
    return {
        "current": exceptions_list,
        "missing": missing,
        "is_healthy": len(missing) == 0,
        "is_tun_only": is_tun_only,
        "needs_warning": needs_warning,
        "status": status,
        "message": message,
        "recommended_additions": missing,
    }


def detect_dead_proxy(
    proxy_cfg: dict[str, Any],
    listening_ports: dict[int, dict[str, Any]],
    tcp_probe_fn: Any | None = None,
) -> dict[str, Any]:
    """Detect enabled loopback system proxy pointing to a port with no active listener."""
    local_hosts = {"127.0.0.1", "localhost", "::1", "0.0.0.0"}
    dead_endpoints: list[dict[str, Any]] = []

    checks = [
        ("HTTP", proxy_cfg.get("http_enabled"), proxy_cfg.get("http_host"), proxy_cfg.get("http_port")),
        ("HTTPS", proxy_cfg.get("https_enabled"), proxy_cfg.get("https_host"), proxy_cfg.get("https_port")),
        ("SOCKS", proxy_cfg.get("socks_enabled"), proxy_cfg.get("socks_host"), proxy_cfg.get("socks_port")),
    ]
    if proxy_cfg.get("pac_enabled") and proxy_cfg.get("pac_url"):
        try:
            pac_parsed = urllib.parse.urlparse(str(proxy_cfg.get("pac_url") or ""))
            pac_host = (pac_parsed.hostname or "").strip()
            pac_port = pac_parsed.port
            if pac_host and pac_port:
                checks.append(("PAC", True, pac_host, pac_port))
        except Exception:
            pass

    for proto, enabled, host, port in checks:
        if not enabled or not port:
            continue
        host_str = str(host or "").strip().strip("[]").lower()
        if host_str not in local_hosts:
            continue
        if int(port) in listening_ports:
            continue
        probe_host = "::1" if host_str == "::1" else "127.0.0.1"
        if tcp_probe_fn is not None:
            reachable = bool(tcp_probe_fn(probe_host, int(port)))
        else:
            reachable = _tcp_port_open(probe_host, int(port), timeout=0.35)
        if not reachable:
            disp_host = f"[{host_str}]" if ":" in host_str else (host_str or "127.0.0.1")
            dead_endpoints.append(
                {
                    "protocol": proto,
                    "host": host_str or "127.0.0.1",
                    "port": int(port),
                    "reason": f"{proto} 系统代理指向 {disp_host}:{port}，但该端口当前无进程监听",
                }
            )

    return {
        "is_dead_proxy": len(dead_endpoints) > 0,
        "dead_endpoints": dead_endpoints,
        "message": (
            "检测到残留“死代理”：系统代理开关仍开启，但代理端口无进程监听，可能导致浏览器或终端断网！"
            if dead_endpoints
            else "未发现残留死代理，系统代理状态与本地端口监听一致。"
        ),
    }


def _tcp_port_open(host: str, port: int, timeout: float = 0.5) -> bool:
    clean_host = (host or "").strip().strip("[]") or "127.0.0.1"
    family = socket.AF_INET6 if ":" in clean_host else socket.AF_INET
    sock = socket.socket(family, socket.SOCK_STREAM)
    sock.settimeout(timeout)
    try:
        return sock.connect_ex((clean_host, port)) == 0
    except OSError:
        return False
    finally:
        sock.close()


def synthesize_four_stage_conclusion(
    stages: list[dict[str, Any]],
    proxy_client_name: str | None = None,
) -> dict[str, str]:
    """Synthesize an actionable plain-Chinese diagnosis headline from the 4 connectivity stages."""
    by_key = {str(s.get("key") or ""): s for s in stages}
    local = by_key.get("local_network", {})
    direct = by_key.get("domestic_direct", {})
    dns = by_key.get("dns_resolution", {})
    proxy = by_key.get("proxy_egress", {})

    client_label = proxy_client_name or "代理软件"

    if local.get("status") == "red":
        return {
            "level": "red",
            "headline": "本地网络未连通，请先检查 Wi-Fi、网线或路由器连接状态",
            "action_hint": "确认路由器工作正常且本机已分配局域网 IP 后再重试诊断。",
        }

    if direct.get("status") == "red":
        return {
            "level": "red",
            "headline": "本地接口已连接，但国内基础网络不通，可能宽带中断或存在残留死代理",
            "action_hint": "如代理软件已关闭却网页打不开，请点击上方「关闭残留死代理」一键恢复。",
        }

    if dns.get("status") == "red":
        return {
            "level": "yellow",
            "headline": "宽带连接正常，但域名解析异常，建议点击「刷新域名缓存」或核对代理开关",
            "action_hint": "系统域名缓存陈旧或代理虚拟解析异常时，刷新缓存通常可立即恢复。",
        }

    if proxy.get("status") == "red":
        return {
            "level": "yellow",
            "headline": f"宽带与国内正常，但当前代理节点超时，建议在 {client_label} 中切换节点",
            "action_hint": "本地网络和国内网站均畅通，仅代理出口未响应，请在客户端更换可用线路。",
        }

    if dns.get("status") == "yellow" or proxy.get("status") == "yellow" or direct.get("status") == "yellow":
        return {
            "level": "yellow",
            "headline": "核心链路均已连通，但个别环节延迟略高，建议按需切换更近节点",
            "action_hint": "网页和常用工具可正常使用，如体感偏慢可在客户端测速优选低延迟节点。",
        }

    return {
        "level": "green",
        "headline": "全部通畅，可放心使用",
        "action_hint": "本地接口、国内直连、域名解析及当前出口状态均表现优秀。",
    }


class NetworkDoctor:
    """macOS Network, Proxy, Time Drift, and Client Protection inspector."""

    def __init__(self, home_dir: Path | str | None = None) -> None:
        self.home_dir = Path(os.path.realpath(Path(home_dir or Path.home()).expanduser()))

    @staticmethod
    def _run_cmd(args: list[str], timeout: float = 3.0) -> tuple[int, str, str]:
        try:
            proc = subprocess.run(
                args,
                capture_output=True,
                text=True,
                errors="replace",
                timeout=timeout,
                check=False,
            )
            return proc.returncode, proc.stdout or "", proc.stderr or ""
        except (OSError, subprocess.TimeoutExpired) as exc:
            return -1, "", str(exc)

    def get_network_services(self) -> list[str]:
        rc, out, _ = self._run_cmd(["networksetup", "-listallnetworkservices"])
        if rc != 0 or not out:
            return []
        services: list[str] = []
        for line in out.splitlines():
            line = line.strip()
            if not line or line.startswith("An asterisk") or line.startswith("*"):
                continue
            services.append(line)
        return services

    @staticmethod
    def _unescape_lsof_name(raw: str) -> str:
        """Decode lsof hex escapes such as \\x20 back to UTF-8 cleanly."""
        if "\\x" not in raw:
            return raw
        out_bytes = bytearray()
        i = 0
        n = len(raw)
        while i < n:
            if raw[i : i + 2] == "\\x" and i + 4 <= n:
                hex_part = raw[i + 2 : i + 4]
                try:
                    out_bytes.append(int(hex_part, 16))
                    i += 4
                    continue
                except ValueError:
                    pass
            out_bytes.extend(raw[i].encode("utf-8", errors="replace"))
            i += 1
        return out_bytes.decode("utf-8", errors="replace")

    @staticmethod
    def _addr_bind_scope(addr: str) -> str:
        if ":" not in addr:
            return "all"
        host_part = addr.rsplit(":", 1)[0].strip()
        host_low = host_part.strip("[]").lower()
        return "local" if host_low in ("127.0.0.1", "::1", "localhost") else "all"

    def get_listening_ports(self) -> dict[int, dict[str, Any]]:
        ports: dict[int, dict[str, Any]] = {}
        proc_cache: dict[int, tuple[str | None, str | None]] = {}

        def _get_proc_meta(pid: int | None) -> tuple[str | None, str | None]:
            if not pid or pid <= 0:
                return None, None
            cached = proc_cache.get(pid)
            if cached is not None:
                return cached
            pname: str | None = None
            pexe: str | None = None
            try:
                p = psutil.Process(pid)
                pname = p.name() or None
                exe_fn = getattr(p, "exe", None)
                pexe = (exe_fn() or None) if callable(exe_fn) else None
            except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess, OSError, AttributeError):
                pass
            res = (pname.strip() if pname else None, pexe)
            proc_cache[pid] = res
            return res

        def _merge_port_entry(port: int, pid: int | None, proc_name: str, addr_field: str, exe_path: str | None) -> None:
            new_scope = self._addr_bind_scope(addr_field)
            existing = ports.get(port)
            if existing is None:
                ports[port] = {
                    "port": port,
                    "pid": pid,
                    "process": proc_name,
                    "address": addr_field,
                    "addresses": [addr_field],
                    "bind_scope": new_scope,
                    "exe_path": exe_path,
                }
                return
            addrs = existing.setdefault("addresses", [existing["address"]])
            if addr_field not in addrs:
                addrs.append(addr_field)
            # Ensure dual-stack IPv4/IPv6 never masks a wildcard/LAN listener behind localhost
            if new_scope == "all" and existing.get("bind_scope") != "all":
                existing["address"] = addr_field
                existing["bind_scope"] = "all"
            if not existing.get("exe_path") and exe_path:
                existing["exe_path"] = exe_path

        # 1. Try lsof for user-visible TCP LISTEN sockets
        rc, out, _ = self._run_cmd(["lsof", "-nP", "-iTCP", "-sTCP:LISTEN"], timeout=2.5)
        if rc == 0 and out:
            for line in out.splitlines()[1:]:
                parts = line.split()
                if len(parts) < 9:
                    continue
                cmd_name = self._unescape_lsof_name(parts[0])
                try:
                    pid = int(parts[1])
                except ValueError:
                    continue
                cached_name, exe_path = _get_proc_meta(pid)
                full_name = cached_name or cmd_name
                addr_field = parts[-2] if parts[-1] == "(LISTEN)" else parts[-1]
                m_port = re.search(r":(\d+)$", addr_field)
                if not m_port:
                    continue
                port = int(m_port.group(1))
                _merge_port_entry(port, pid, full_name, addr_field, exe_path)

        # 2. psutil fallback for current user's listening connections
        try:
            for conn in psutil.net_connections(kind="tcp"):
                if conn.status == psutil.CONN_LISTEN and conn.laddr:
                    port = int(conn.laddr.port)
                    cached_name, exe_path = _get_proc_meta(conn.pid)
                    pname = cached_name or "未知进程"
                    addr_field = f"{conn.laddr.ip}:{port}"
                    _merge_port_entry(port, conn.pid, pname, addr_field, exe_path)
        except (psutil.AccessDenied, OSError):
            pass

        return ports

    def get_active_interfaces(self) -> dict[str, Any]:
        if_addrs = psutil.net_if_addrs()
        if_stats = psutil.net_if_stats()
        active_ifaces: list[dict[str, Any]] = []
        utun_ifaces: list[dict[str, Any]] = []

        for name, addrs in if_addrs.items():
            stat = if_stats.get(name)
            is_up = bool(stat.isup) if stat else False
            ipv4 = [a.address for a in addrs if a.family == socket.AF_INET]
            if not is_up or not ipv4:
                continue
            if name == "lo0":
                continue
            item = {"name": name, "ipv4": ipv4, "mtu": stat.mtu if stat else None}
            if name.startswith("utun"):
                utun_ifaces.append(item)
            else:
                active_ifaces.append(item)

        return {
            "active_interfaces": active_ifaces,
            "utun_interfaces": utun_ifaces,
            "tun_active": len(utun_ifaces) > 0,
        }

    def detect_proxy_clients(
        self,
        listening_ports: dict[int, dict[str, Any]] | None = None,
        app_search_dirs: list[Path] | None = None,
    ) -> list[dict[str, Any]]:
        """Detect installed/configured/running proxy & VPN clients with protection badge."""
        ports_map = listening_ports if listening_ports is not None else self.get_listening_ports()
        app_roots = (
            app_search_dirs
            if app_search_dirs is not None
            else [Path("/Applications"), self.home_dir / "Applications"]
        )

        # Collect running process list
        running_procs: list[tuple[int, str]] = []
        for proc in psutil.process_iter(["pid", "name"]):
            try:
                running_procs.append((int(proc.info["pid"]), str(proc.info.get("name") or "")))
            except (psutil.NoSuchProcess, psutil.AccessDenied):
                continue

        library_roots = (
            self.home_dir / "Library" / "Application Support",
            self.home_dir / "Library" / "Preferences",
            self.home_dir / "Library" / "Caches",
            self.home_dir / "Library" / "Containers",
            self.home_dir / "Library" / "Group Containers",
        )

        detected: list[dict[str, Any]] = []
        for spec in PROXY_CLIENT_SPECS:
            found_paths: list[str] = []
            seen_found: set[str] = set()

            def _add_found(p: Path) -> None:
                s = str(p)
                if s not in seen_found:
                    seen_found.add(s)
                    found_paths.append(s)

            for rel in spec["paths"]:
                candidate = self.home_dir / rel
                if candidate.exists():
                    _add_found(candidate)

            path_prefixes = tuple(spec.get("path_prefixes", ()))
            path_keywords = tuple(kw.lower() for kw in spec.get("path_keywords", ()))
            if path_keywords:
                scan_roots = (
                    tuple(self.home_dir / pp.rstrip("/") for pp in path_prefixes)
                    if path_prefixes
                    else library_roots
                )
                for lib_root in scan_roots:
                    if not lib_root.is_dir():
                        continue
                    try:
                        with os.scandir(lib_root) as it:
                            for entry in it:
                                low_name = entry.name.lower()
                                if any(kw in low_name for kw in path_keywords):
                                    _add_found(Path(entry.path))
                    except OSError:
                        continue

            # Also pick up ~/.config/<prefix>* directories matching the client's dot-config ecosystem
            dot_cfg_root = self.home_dir / ".config"
            if dot_cfg_root.is_dir():
                try:
                    spec_prefixes = [
                        p.split("/", 1)[1].lower()
                        for p in spec["paths"]
                        if p.startswith(".config/") and "/" in p
                    ]
                    if spec_prefixes:
                        with os.scandir(dot_cfg_root) as it:
                            for entry in it:
                                low_name = entry.name.lower()
                                if any(low_name.startswith(sp) for sp in spec_prefixes) and any(
                                    low_name.startswith(dp) for dp in PROXY_DOT_CONFIG_PREFIXES
                                ):
                                    _add_found(Path(entry.path))
                except OSError:
                    pass

            for app_name in spec["app_names"]:
                for root in app_roots:
                    app_bundle = root / app_name
                    if app_bundle.exists():
                        _add_found(app_bundle)

            app_name_keywords = tuple(kw.lower() for kw in spec.get("app_name_keywords", ()))
            if app_name_keywords:
                for root in app_roots:
                    if not root.is_dir():
                        continue
                    try:
                        with os.scandir(root) as it:
                            for entry in it:
                                low_name = entry.name.lower()
                                if low_name.endswith(".app") and any(
                                    kw in low_name for kw in app_name_keywords
                                ):
                                    _add_found(Path(entry.path))
                    except OSError:
                        continue

            def _proc_matches_kw(text: str, kws: tuple[str, ...]) -> bool:
                low = text.lower()
                for kw in kws:
                    if kw in PROXY_EXACT_TOKENS:
                        if low == kw or low == f"{kw}.app":
                            return True
                    elif kw in low:
                        return True
                return False

            matched_procs = [
                (pid, pname)
                for pid, pname in running_procs
                if _proc_matches_kw(pname, spec["process_keywords"])
            ]

            matched_ports: list[int] = []
            for port, info in ports_map.items():
                if _proc_matches_kw(str(info.get("process") or ""), spec["process_keywords"]):
                    matched_ports.append(port)
            # Also check default ports if process matched
            if matched_procs:
                for dp in spec["default_ports"]:
                    if dp in ports_map and dp not in matched_ports:
                        matched_ports.append(dp)

            if found_paths or matched_procs or matched_ports:
                detected.append(
                    {
                        "id": spec["id"],
                        "name": spec["name"],
                        "ecosystem": spec["ecosystem"],
                        "is_running": len(matched_procs) > 0 or len(matched_ports) > 0,
                        "running_pids": [pid for pid, _ in matched_procs],
                        "listening_ports": sorted(matched_ports),
                        "protected_paths": found_paths,
                        "protection_status": "已锁定保护",
                        "protection_detail": "所有配置/规则/订阅/Geo数据库已硬编码锁定，绝不纳入任何清理",
                    }
                )
        return detected

    def enrich_listening_ports(
        self,
        ports_map: dict[int, dict[str, Any]],
        guard: Any | None = None,
    ) -> list[dict[str, Any]]:
        """Enrich listening port entries with bind_scope, proxy badge, revealability, and safe quit flags."""
        proxy_patterns = PROXY_PORT_TAG_PATTERNS
        home_real = os.path.realpath(guard.home_dir) if guard is not None else os.path.realpath(Path.home())
        allowed_apps = [os.path.realpath("/Applications"), os.path.realpath(Path(home_real) / "Applications")]
        enriched: list[dict[str, Any]] = []

        for item in sorted(ports_map.values(), key=lambda x: int(x.get("port") or 0)):
            port = int(item.get("port") or 0)
            pid_raw = item.get("pid")
            pid = int(pid_raw) if pid_raw is not None else None
            proc_name = str(item.get("process") or "未知进程")
            addr = str(item.get("address") or f":{port}")
            bind_scope = item.get("bind_scope") or self._addr_bind_scope(addr)

            exe_path: str | None = item.get("exe_path")
            bundle_path: str | None = None
            bundle_id: str | None = None
            if exe_path is None and pid and pid > 0:
                try:
                    exe_path = psutil.Process(pid).exe() or None
                except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess, OSError):
                    exe_path = None
            if exe_path and ".app/Contents/" in exe_path:
                bundle_path = exe_path.split(".app/Contents/", 1)[0] + ".app"
                if guard is not None and hasattr(guard, "_read_app_plist_meta"):
                    try:
                        meta = guard._read_app_plist_meta(bundle_path)
                        bundle_id = meta.get("bundle_id") or None
                    except Exception:
                        bundle_id = None

            hay = f"{proc_name} {exe_path or ''} {bundle_id or ''}".lower()
            is_warp_terminal = bool(
                (bundle_id and bundle_id.lower().startswith("dev.warp."))
                or (exe_path and "/warp.app/" in exe_path.lower())
                or (proc_name.lower() == "warp" and "cloudflare" not in hay)
            )
            proxy_tag: str | None = None
            short_boundary_tokens = {"surge", "stash", "xray"}
            for tok, label in proxy_patterns:
                if is_warp_terminal and "warp" in label.lower():
                    continue
                if tok == "surge" and "surge xt" in hay:
                    continue
                if tok in short_boundary_tokens:
                    if re.search(rf"(?<![a-z0-9]){re.escape(tok)}(?![a-z0-9])", hay):
                        proxy_tag = label
                        break
                elif tok in hay:
                    proxy_tag = label
                    break

            is_protected = bool(proxy_tag)
            if guard is not None and hasattr(guard, "is_protected_from_quit"):
                if guard.is_protected_from_quit(bundle_id=bundle_id, app_name=proc_name, pid=pid) is not None:
                    is_protected = True
            if (exe_path and exe_path.startswith(("/System/", "/usr/", "/sbin/", "/bin/", "/Library/Apple/"))) or (
                bundle_id and bundle_id.lower().startswith("com.apple.")
            ):
                is_protected = True

            reveal_target = bundle_path or exe_path
            can_reveal = False
            if reveal_target:
                rt_real = os.path.realpath(reveal_target)
                if rt_real == home_real or rt_real.startswith(home_real + "/"):
                    can_reveal = True
                elif any(rt_real == ar or rt_real.startswith(ar + "/") for ar in allowed_apps):
                    can_reveal = True

            can_graceful_quit = bool(
                not is_protected
                and bundle_path
                and (not bundle_id or not bundle_id.lower().startswith("com.apple."))
            )

            enriched.append(
                {
                    "port": port,
                    "pid": pid,
                    "process": proc_name,
                    "address": addr,
                    "bind_scope": bind_scope,
                    "exe_path": exe_path,
                    "bundle_path": bundle_path,
                    "bundle_id": bundle_id,
                    "reveal_path": reveal_target if can_reveal else None,
                    "proxy_tag": proxy_tag,
                    "is_protected": is_protected,
                    "can_reveal": can_reveal,
                    "can_graceful_quit": can_graceful_quit,
                }
            )
        return enriched

    def get_network_snapshot(self, guard: Any | None = None) -> dict[str, Any]:
        rc, scutil_out, scutil_err = self._run_cmd(["scutil", "--proxy"], timeout=2.5)
        proxy_cfg = parse_scutil_proxy(scutil_out) if rc == 0 else parse_scutil_proxy("")
        listening_ports = self.get_listening_ports()
        iface_info = self.get_active_interfaces()
        dead_proxy = detect_dead_proxy(proxy_cfg, listening_ports)
        system_proxy_enabled = bool(
            proxy_cfg["http_enabled"] or proxy_cfg["https_enabled"] or proxy_cfg["socks_enabled"]
        )
        bypass_audit = analyze_bypass_rules(
            proxy_cfg.get("exceptions_list", []),
            tun_active=bool(iface_info["tun_active"]),
            system_proxy_enabled=system_proxy_enabled,
        )
        services = self.get_network_services()
        clients = self.detect_proxy_clients(listening_ports=listening_ports)
        enriched_ports = self.enrich_listening_ports(listening_ports, guard=guard)
        lan_overview = self.get_lan_overview(iface_info=iface_info)

        if proxy_cfg["http_enabled"] or proxy_cfg["https_enabled"] or proxy_cfg["socks_enabled"]:
            mode_summary = "系统代理模式"
            if iface_info["tun_active"]:
                mode_summary = "系统代理 + 虚拟网卡"
        elif iface_info["tun_active"]:
            mode_summary = "虚拟网卡接管"
        else:
            mode_summary = "直连模式"

        return {
            "checked_at": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
            "mode_summary": mode_summary,
            "proxy": proxy_cfg,
            "scutil_error": scutil_err if rc != 0 else None,
            "network_services": services,
            "interfaces": iface_info,
            "lan_overview": lan_overview,
            "listening_ports": enriched_ports,
            "dead_proxy": dead_proxy,
            "bypass_audit": bypass_audit,
            "detected_proxy_clients": clients,
            "dns_flush_command": "dscacheutil -flushcache && killall -HUP mDNSResponder",
            "time_sync_command": "sntp -sS time.apple.com",
        }

    def get_network_summary(self) -> dict[str, Any]:
        """Lightweight network & proxy summary for /api/overview (avoids expensive LAN/networksetup calls)."""
        rc, scutil_out, _ = self._run_cmd(["scutil", "--proxy"], timeout=2.0)
        proxy_cfg = parse_scutil_proxy(scutil_out) if rc == 0 else parse_scutil_proxy("")
        iface_info = self.get_active_interfaces()
        dead_proxy = detect_dead_proxy(proxy_cfg, {})
        clients = self.detect_proxy_clients(listening_ports={})

        if proxy_cfg["http_enabled"] or proxy_cfg["https_enabled"] or proxy_cfg["socks_enabled"]:
            mode_summary = "系统代理模式"
            if iface_info["tun_active"]:
                mode_summary = "系统代理 + 虚拟网卡"
        elif iface_info["tun_active"]:
            mode_summary = "虚拟网卡接管"
        else:
            mode_summary = "直连模式"

        return {
            "mode_summary": mode_summary,
            "interfaces": iface_info,
            "dead_proxy": dead_proxy,
            "detected_proxy_clients": clients,
        }

    def fix_dead_proxy(self) -> dict[str, Any]:
        """Safely disable stale system proxy toggles via networksetup without deleting any config."""
        services = self.get_network_services()
        if not services:
            return {
                "success": False,
                "message": "未能获取可用网络服务列表（可能在当前环境中受限），请前往「系统设置 -> 网络 -> 代理」手动关闭。",
                "services_updated": [],
            }

        updated: list[str] = []
        errors: list[str] = []
        for svc in services:
            svc_ok = True
            for flag in ("-setwebproxystate", "-setsecurewebproxystate", "-setsocksfirewallproxystate", "-setautoproxystate"):
                rc, _, err = self._run_cmd(["networksetup", flag, svc, "off"], timeout=3.0)
                if rc != 0:
                    svc_ok = False
                    if err:
                        errors.append(f"{svc} {flag}: {err.strip()}")
            if svc_ok:
                updated.append(svc)

        if not updated:
            return {
                "success": False,
                "needs_admin": True,
                "services_updated": [],
                "errors": errors,
                "message": "系统阻止直接修改网络代理开关，请前往「系统设置 -> 网络 -> 代理」手动关闭，或使用管理员权限关闭。",
            }

        return {
            "success": True,
            "services_updated": updated,
            "errors": errors,
            "message": f"已为 {len(updated)} 个网络服务关闭残留系统代理开关（所有代理客户端配置文件零改动）。",
        }

    def fix_bypass_list(self) -> dict[str, Any]:
        """Append missing local/LAN rules to system proxy bypass domains."""
        services = self.get_network_services()
        if not services:
            return {
                "success": False,
                "message": "未能获取网络服务列表，无法自动更新绕过列表。",
                "updated_services": [],
            }

        _, scutil_out, _ = self._run_cmd(["scutil", "--proxy"], timeout=2.5)
        scutil_fallback = parse_scutil_proxy(scutil_out).get("exceptions_list", [])

        updated: list[str] = []
        errors: list[str] = []
        last_merged: list[str] = list(scutil_fallback)
        for svc in services:
            rc_get, bp_out, _ = self._run_cmd(["networksetup", "-getproxybypassdomains", svc], timeout=2.5)
            svc_current: list[str] = []
            if rc_get == 0 and bp_out:
                for raw_l in bp_out.splitlines():
                    val = raw_l.strip()
                    if not val or "aren't any bypass" in val.lower() or "there aren't" in val.lower():
                        continue
                    svc_current.append(val)
            else:
                svc_current = list(scutil_fallback)

            merged = list(svc_current)
            existing_low = {x.lower() for x in merged}
            for rule in STANDARD_BYPASS_RULES:
                if rule.lower() not in existing_low:
                    merged.append(rule)
                    existing_low.add(rule.lower())
            last_merged = merged

            rc, _, err = self._run_cmd(
                ["networksetup", "-setproxybypassdomains", svc, *merged],
                timeout=3.0,
            )
            if rc == 0:
                updated.append(svc)
            elif err:
                errors.append(f"{svc}: {err.strip()}")

        return {
            "success": len(updated) > 0,
            "updated_services": updated,
            "bypass_domains": last_merged,
            "errors": errors,
            "message": "已补充标准内网绕过规则（保留原有规则不变）。"
            if updated
            else "更新绕过列表失败，请检查系统网络设置权限。",
        }

    def flush_dns_cache(self) -> dict[str, Any]:
        """Flush macOS DNS cache via native osascript single-time authorization prompt."""
        cmd_text = "dscacheutil -flushcache && killall -HUP mDNSResponder"
        osa_script = f'do shell script "{cmd_text}" with administrator privileges'
        rc, out, err = self._run_cmd(["osascript", "-e", osa_script], timeout=60.0)
        if rc == 0:
            return {
                "success": True,
                "command": cmd_text,
                "message": "系统 DNS 缓存已刷新成功。",
                "output": out.strip(),
            }
        return {
            "success": False,
            "command": cmd_text,
            "message": f"未完成授权或执行失败：{err.strip() or '用户取消'}",
            "output": out.strip(),
        }

    def check_system_time(self) -> dict[str, Any]:
        """Check local clock against NTP (UDP 123) or HTTPS Date header fallback."""
        local_now: float | None = None
        ref_ts: float | None = None
        source = ""
        rtt_ms: float | None = None

        # Race NTP servers concurrently; short-circuit on the first valid response
        ntp_pool = concurrent.futures.ThreadPoolExecutor(max_workers=len(NTP_SERVERS))
        try:
            ntp_futures = {ntp_pool.submit(query_ntp_utc, srv, 1.8): srv for srv in NTP_SERVERS}
            for fut in concurrent.futures.as_completed(ntp_futures, timeout=2.5):
                res = fut.result()
                if res is not None:
                    ref_ts, rtt_ms = res
                    local_now = time.time()
                    source = f"NTP ({ntp_futures[fut]})"
                    for rem in ntp_futures:
                        rem.cancel()
                    break
        except concurrent.futures.TimeoutError:
            pass
        finally:
            ntp_pool.shutdown(wait=False, cancel_futures=True)

        if ref_ts is None:
            https_pool = concurrent.futures.ThreadPoolExecutor(max_workers=len(HTTPS_TIME_HOSTS))
            try:
                https_futures = {https_pool.submit(query_https_utc, host, 2.5): host for host in HTTPS_TIME_HOSTS}
                for fut in concurrent.futures.as_completed(https_futures, timeout=3.0):
                    res = fut.result()
                    if res is not None:
                        ref_ts, rtt_ms = res
                        local_now = time.time()
                        source = f"HTTPS Date ({https_futures[fut]})"
                        for rem in https_futures:
                            rem.cancel()
                        break
            except concurrent.futures.TimeoutError:
                pass
            finally:
                https_pool.shutdown(wait=False, cancel_futures=True)

        if local_now is None:
            local_now = time.time()
        local_dt = datetime.fromtimestamp(local_now, tz=timezone.utc).astimezone()
        if ref_ts is None:
            return {
                "checked": False,
                "status": "unknown",
                "status_label": "无法连接外部时间源（请检查当前网络连接）",
                "local_time": local_dt.strftime("%Y-%m-%d %H:%M:%S %Z"),
                "standard_time": None,
                "drift_seconds": None,
                "abs_drift_seconds": None,
                "source": None,
                "rtt_ms": None,
                "sync_command": "sntp -sS time.apple.com",
                "manual_tip": "也可前往「系统设置 -> 通用 -> 日期与时间」开启「自动设置日期与时间」。",
            }

        drift = local_now - ref_ts
        abs_drift = round(abs(drift), 2)
        level, label = classify_time_drift(abs_drift)
        std_dt = datetime.fromtimestamp(ref_ts, tz=timezone.utc).astimezone()

        return {
            "checked": True,
            "status": level,
            "status_label": label,
            "local_time": local_dt.strftime("%Y-%m-%d %H:%M:%S %Z"),
            "standard_time": std_dt.strftime("%Y-%m-%d %H:%M:%S %Z"),
            "drift_seconds": round(drift, 2),
            "abs_drift_seconds": abs_drift,
            "source": source,
            "rtt_ms": rtt_ms,
            "sync_command": "sntp -sS time.apple.com",
            "manual_tip": "也可前往「系统设置 -> 通用 -> 日期与时间」开启「自动设置日期与时间」。",
        }

    def sync_system_time(self) -> dict[str, Any]:
        """Calibrate macOS clock via native osascript single-time authorization prompt."""
        cmd_text = "sntp -sS time.apple.com"
        osa_script = f'do shell script "{cmd_text}" with administrator privileges'
        rc, out, err = self._run_cmd(["osascript", "-e", osa_script], timeout=60.0)
        if rc == 0:
            return {
                "success": True,
                "command": cmd_text,
                "message": "系统时间已通过 time.apple.com 完成校准。",
                "output": out.strip(),
            }
        return {
            "success": False,
            "command": cmd_text,
            "message": f"校准未完成或被取消：{err.strip() or '用户取消'}。也可前往「系统设置 -> 通用 -> 日期与时间」开启自动设置。",
            "output": out.strip(),
        }

    def run_network_diagnostics(self) -> dict[str, Any]:
        """Concurrent 4-stage ultra-low-bandwidth connectivity diagnosis (~3s total)."""
        diag_t0 = time.monotonic()
        _, scutil_out, _ = self._run_cmd(["scutil", "--proxy"], timeout=2.0)
        proxy_cfg = parse_scutil_proxy(scutil_out)
        listening_ports = self.get_listening_ports()
        iface_info = self.get_active_interfaces()
        clients = self.detect_proxy_clients(listening_ports=listening_ports)
        primary_client = clients[0]["name"] if clients else None

        def _check_local() -> dict[str, Any]:
            t0 = time.monotonic()
            has_iface = bool(iface_info.get("active_interfaces"))
            rc_gw, gw_out, _ = self._run_cmd(["route", "-n", "get", "default"], timeout=1.5)
            gw_ok = rc_gw == 0 and "gateway:" in gw_out
            elapsed_ms = round((time.monotonic() - t0) * 1000.0, 1)
            ok = has_iface and gw_ok
            detail = "默认网关与网卡接口活跃" if ok else ("已联网接口存在但未发现默认网关" if has_iface else "未检测到活跃局域网接口")
            return {
                "stage": {
                    "key": "local_network",
                    "step": "①",
                    "title": "本地网络与路由器",
                    "status": "green" if ok else ("yellow" if has_iface else "red"),
                    "status_label": "正常" if ok else ("仅接口活跃" if has_iface else "未连接"),
                    "latency_ms": elapsed_ms,
                    "detail": detail,
                }
            }

        def _check_domestic() -> dict[str, Any]:
            direct_checks: list[dict[str, Any]] = []
            for label, host, port in (("阿里云节点", "223.5.5.5", 443), ("腾讯节点", "119.29.29.29", 80)):
                t0 = time.monotonic()
                ok = _tcp_port_open(host, port, timeout=2.0)
                elapsed_ms = round((time.monotonic() - t0) * 1000.0, 1)
                direct_checks.append({"name": label, "target": f"{host}:{port}", "ok": ok, "latency_ms": elapsed_ms})
            ok_list = [c for c in direct_checks if c["ok"]]
            avg_ms = round(sum(c["latency_ms"] for c in ok_list) / len(ok_list), 1) if ok_list else 0.0
            if len(ok_list) == len(direct_checks):
                st = "yellow" if avg_ms > 250 else "green"
                st_label = "延迟偏高" if st == "yellow" else f"{avg_ms} ms"
            elif ok_list:
                st = "yellow"
                st_label = "部分通畅"
            else:
                st = "red"
                st_label = "超时"
            return {
                "direct_checks": direct_checks,
                "stage": {
                    "key": "domestic_direct",
                    "step": "②",
                    "title": "国内直连站点",
                    "status": st,
                    "status_label": st_label,
                    "latency_ms": avg_ms if ok_list else None,
                    "detail": f"{len(ok_list)}/{len(direct_checks)} 国内基准节点响应正常",
                },
            }

        def _check_dns() -> dict[str, Any]:
            dns_results: list[dict[str, Any]] = []
            for host in ("www.baidu.com", "www.apple.com"):
                t0 = time.monotonic()
                try:
                    addrs = _resolve_host_bounded(host, 443, timeout=2.5)
                    elapsed_ms = round((time.monotonic() - t0) * 1000.0, 1)
                    ip = addrs[0][4][0] if addrs else ""
                    dns_results.append({"host": host, "ok": True, "latency_ms": elapsed_ms, "resolved_ip": ip})
                except (OSError, TimeoutError) as exc:
                    elapsed_ms = round((time.monotonic() - t0) * 1000.0, 1)
                    dns_results.append({"host": host, "ok": False, "latency_ms": elapsed_ms, "error": str(exc)})
            ok_dns = [d for d in dns_results if d["ok"]]
            avg_ms = round(sum(d["latency_ms"] for d in ok_dns) / len(ok_dns), 1) if ok_dns else 0.0
            if len(ok_dns) == len(dns_results):
                st = "yellow" if avg_ms > 300 else "green"
                st_label = "解析略慢" if st == "yellow" else f"{avg_ms} ms"
            elif ok_dns:
                st = "yellow"
                st_label = "部分异常"
            else:
                st = "red"
                st_label = "解析失败"
            return {
                "dns_checks": dns_results,
                "stage": {
                    "key": "dns_resolution",
                    "step": "③",
                    "title": "域名解析速度",
                    "status": st,
                    "status_label": st_label,
                    "latency_ms": avg_ms if ok_dns else None,
                    "detail": f"{len(ok_dns)}/{len(dns_results)} 常用域名解析完成",
                },
            }

        def _check_proxy_egress() -> dict[str, Any]:
            proxy_checks: list[dict[str, Any]] = []
            for proto, en_k, host_k, port_k in (
                ("HTTP", "http_enabled", "http_host", "http_port"),
                ("HTTPS", "https_enabled", "https_host", "https_port"),
                ("SOCKS", "socks_enabled", "socks_host", "socks_port"),
            ):
                if proxy_cfg.get(en_k) and proxy_cfg.get(port_k):
                    host = str(proxy_cfg.get(host_k) or "127.0.0.1")
                    port = int(proxy_cfg[port_k])
                    t0 = time.monotonic()
                    ok = _tcp_port_open(host, port, timeout=1.5)
                    elapsed_ms = round((time.monotonic() - t0) * 1000.0, 1)
                    proxy_checks.append(
                        {"protocol": proto, "endpoint": f"{host}:{port}", "ok": ok, "latency_ms": elapsed_ms}
                    )

            tun_active = bool(iface_info.get("tun_active"))
            if proxy_checks:
                all_ports_ok = all(p["ok"] for p in proxy_checks)
                if not all_ports_ok:
                    return {
                        "proxy_checks": proxy_checks,
                        "stage": {
                            "key": "proxy_egress",
                            "step": "④",
                            "title": "当前代理出口",
                            "status": "red",
                            "status_label": "本地端口未开启",
                            "latency_ms": None,
                            "detail": "系统代理开关已开但本地端口未响应",
                        },
                    }
                http_p = next((p for p in proxy_checks if p["protocol"] in ("HTTP", "HTTPS")), None)
                if http_p:
                    egress_urls = (
                        "https://www.gstatic.com/generate_204",
                        "https://cp.cloudflare.com/generate_204",
                        "https://www.apple.com/library/test/success.html",
                    )
                    ok_egress, ms, _hit = _probe_egress_endpoints(
                        egress_urls,
                        proxy_url=(
                            f"http://[{http_p['host']}]:{http_p['port']}"
                            if ":" in str(http_p.get("host") or "")
                            else f"http://{http_p['endpoint']}"
                        ),
                        timeout=3.5,
                    )
                    return {
                        "proxy_checks": proxy_checks,
                        "stage": {
                            "key": "proxy_egress",
                            "step": "④",
                            "title": "当前代理出口",
                            "status": ("yellow" if (ms or 0) > 1500 else "green") if ok_egress else "red",
                            "status_label": f"{ms} ms" if ok_egress and ms is not None else "出口超时",
                            "latency_ms": ms if ok_egress else None,
                            "detail": "经由当前系统代理多点探测通畅" if ok_egress else "本地代理端口存活，但远程节点无响应",
                        },
                    }
                return {
                    "proxy_checks": proxy_checks,
                    "stage": {
                        "key": "proxy_egress",
                        "step": "④",
                        "title": "当前代理出口",
                        "status": "green",
                        "status_label": "端口可达",
                        "latency_ms": proxy_checks[0]["latency_ms"],
                        "detail": "本地 SOCKS 代理端口响应正常",
                    },
                }

            if tun_active:
                egress_urls = (
                    "https://www.gstatic.com/generate_204",
                    "https://cp.cloudflare.com/generate_204",
                    "https://www.apple.com/library/test/success.html",
                )
                ok_tun, ms, _hit = _probe_egress_endpoints(egress_urls, proxy_url=None, timeout=3.5)
                return {
                    "proxy_checks": proxy_checks,
                    "stage": {
                        "key": "proxy_egress",
                        "step": "④",
                        "title": "当前代理出口",
                        "status": ("yellow" if (ms or 0) > 1500 else "green") if ok_tun else "red",
                        "status_label": f"{ms} ms" if ok_tun and ms is not None else "节点超时",
                        "latency_ms": ms if ok_tun else None,
                        "detail": "虚拟网卡接管模式下代理出口探测通畅" if ok_tun else "虚拟网卡接管活跃但多个出口节点均超时",
                    },
                }

            return {
                "proxy_checks": proxy_checks,
                "stage": {
                    "key": "proxy_egress",
                    "step": "④",
                    "title": "当前代理出口",
                    "status": "green",
                    "status_label": "直连模式",
                    "latency_ms": None,
                    "detail": "当前未启用代理，直接走本地宽带网络",
                },
            }

        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            f_local = pool.submit(_check_local)
            f_dom = pool.submit(_check_domestic)
            f_dns = pool.submit(_check_dns)
            f_proxy = pool.submit(_check_proxy_egress)
            r_local = f_local.result()
            r_dom = f_dom.result()
            r_dns = f_dns.result()
            r_proxy = f_proxy.result()

        stages = [r_local["stage"], r_dom["stage"], r_dns["stage"], r_proxy["stage"]]
        conclusion = synthesize_four_stage_conclusion(stages, proxy_client_name=primary_client)

        return {
            "diagnosed_at": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
            "elapsed_seconds": round(time.monotonic() - diag_t0, 2),
            "stages": stages,
            "conclusion": conclusion,
            "dns_checks": r_dns["dns_checks"],
            "direct_checks": r_dom["direct_checks"],
            "proxy_checks": r_proxy["proxy_checks"],
            "summary_hints": [conclusion["headline"]],
        }

    def get_lan_overview(self, iface_info: dict[str, Any] | None = None) -> dict[str, Any]:
        """Collect concise read-only LAN / Wi-Fi interface overview without leaking credentials."""
        ifaces = iface_info if iface_info is not None else self.get_active_interfaces()
        active_list = list(ifaces.get("active_interfaces") or [])
        default_iface = ""
        gateway_ip = ""

        rc_rt, rt_out, _ = self._run_cmd(["route", "-n", "get", "default"], timeout=1.5)
        if rc_rt == 0 and rt_out:
            m_gw = re.search(r"^\s*gateway:\s*(\S+)", rt_out, re.MULTILINE)
            m_if = re.search(r"^\s*interface:\s*(\S+)", rt_out, re.MULTILINE)
            if m_gw:
                gateway_ip = m_gw.group(1).strip()
            if m_if:
                default_iface = m_if.group(1).strip()

        primary_entry = None
        if default_iface:
            primary_entry = next((it for it in active_list if it.get("name") == default_iface), None)
        if primary_entry is None and active_list:
            primary_entry = active_list[0]
            default_iface = str(primary_entry.get("name") or "")

        local_ip = ""
        if primary_entry and primary_entry.get("ipv4"):
            local_ip = str(primary_entry["ipv4"][0])

        iface_label = "活跃网卡"
        if default_iface:
            rc_hw, hw_out, _ = self._run_cmd(["networksetup", "-listallhardwareports"], timeout=1.5)
            if rc_hw == 0 and hw_out:
                blocks = hw_out.split("Hardware Port:")
                dev_pat = re.compile(rf"(?m)^Device:\s*{re.escape(default_iface)}\s*$")
                for blk in blocks:
                    if dev_pat.search(blk):
                        port_line = blk.splitlines()[0].strip() if blk.splitlines() else ""
                        if "wi-fi" in port_line.lower() or "airport" in port_line.lower():
                            iface_label = "Wi-Fi 无线"
                        elif port_line:
                            iface_label = port_line
                        break

        wifi_ssid = ""
        if default_iface and "Wi-Fi" in iface_label:
            rc_ip, ip_out, _ = self._run_cmd(["ipconfig", "getsummary", default_iface], timeout=1.5)
            if rc_ip == 0 and ip_out:
                m_ssid = re.search(r"^\s*SSID\s*:\s*(.+)$", ip_out, re.MULTILINE)
                if m_ssid:
                    cand = m_ssid.group(1).strip()
                    if cand and "redacted" not in cand.lower():
                        wifi_ssid = cand

        return {
            "interface": default_iface or None,
            "interface_label": iface_label if default_iface else "未连接",
            "local_ip": local_ip or None,
            "gateway": gateway_ip or None,
            "wifi_ssid": wifi_ssid or None,
        }

    def probe_domain(self, raw_domain: str) -> dict[str, Any]:
        """Run an SSRF-hardened DNS + Direct/System-Proxy single-hop latency probe on one public domain."""
        ok_dom, domain_or_err = validate_public_domain(raw_domain)
        if not ok_dom:
            raise ValueError(domain_or_err)
        domain = domain_or_err

        rc_sc, scutil_out, _ = self._run_cmd(["scutil", "--proxy"], timeout=2.0)
        proxy_cfg = parse_scutil_proxy(scutil_out) if rc_sc == 0 else parse_scutil_proxy("")
        iface_info = self.get_active_interfaces()
        tun_active = bool(iface_info.get("tun_active"))

        # 1. DNS resolution
        dns_t0 = time.monotonic()
        resolved_ips: list[str] = []
        dns_error = None
        try:
            addrs = _resolve_host_bounded(domain, 443, timeout=3.0)
            for item in addrs:
                ip_val = str(item[4][0])
                if ip_val not in resolved_ips:
                    resolved_ips.append(ip_val)
        except (OSError, TimeoutError) as exc:
            dns_error = str(exc)
        dns_ms = round((time.monotonic() - dns_t0) * 1000.0, 1)
        dns_ok = len(resolved_ips) > 0 and dns_error is None

        # 2. Direct single-hop HTTPS HEAD against validated resolved IP (prevents DNS rebinding SSRF)
        direct_res: dict[str, Any] = {
            "ok": False,
            "blocked": False,
            "status_code": None,
            "latency_ms": None,
            "via_tun_fake_ip": False,
            "error": None,
        }
        if dns_ok:
            unsafe_ips = [ip for ip in resolved_ips if not _is_global_public_ip(ip)]
            all_fake_ip_in_tun = bool(unsafe_ips) and tun_active and all(_is_clash_fake_ip(ip) for ip in unsafe_ips)
            if unsafe_ips and not all_fake_ip_in_tun:
                direct_res["blocked"] = True
                direct_res["error"] = "域名解析包含内网或保留地址，已拒绝连接以防止 SSRF"
            else:
                target_ip = next((ip for ip in resolved_ips if _is_global_public_ip(ip)), resolved_ips[0])
                if all_fake_ip_in_tun:
                    direct_res["via_tun_fake_ip"] = True
                ctx = _build_macos_ssl_context()
                ip_obj = _normalize_ip_obj(target_ip)
                family = socket.AF_INET6 if isinstance(ip_obj, ipaddress.IPv6Address) else socket.AF_INET
                t0 = time.monotonic()
                raw_sock = None
                try:
                    raw_sock = socket.socket(family, socket.SOCK_STREAM)
                    raw_sock.settimeout(3.5)
                    raw_sock.connect((target_ip.split("%", 1)[0], 443))
                    with ctx.wrap_socket(raw_sock, server_hostname=domain) as tls_sock:
                        req_bytes = (
                            f"HEAD / HTTP/1.1\r\nHost: {domain}\r\n"
                            "User-Agent: Klear-Probe/1.0\r\nConnection: close\r\n\r\n"
                        ).encode("ascii", errors="ignore")
                        tls_sock.sendall(req_bytes)
                        first_chunk = tls_sock.recv(256).decode("latin-1", errors="replace")
                    direct_res["latency_ms"] = round((time.monotonic() - t0) * 1000.0, 1)
                    m_status = re.search(r"HTTP/\d(?:\.\d)?\s+(\d{3})", first_chunk)
                    if m_status:
                        direct_res["status_code"] = int(m_status.group(1))
                        direct_res["ok"] = True
                    else:
                        direct_res["error"] = "对端未返回标准 HTTP 响应"
                except Exception as exc:
                    direct_res["latency_ms"] = round((time.monotonic() - t0) * 1000.0, 1)
                    direct_res["error"] = str(exc) or "直连超时或握手失败"
                finally:
                    if raw_sock is not None:
                        try:
                            raw_sock.close()
                        except Exception:
                            pass
        else:
            direct_res["error"] = dns_error or "域名解析失败"

        # 3. System proxy single-hop HEAD (only when HTTP/HTTPS proxy is active)
        proxy_res: dict[str, Any] = {
            "enabled": False,
            "blocked": False,
            "endpoint": None,
            "ok": False,
            "status_code": None,
            "latency_ms": None,
            "error": None,
        }
        proxy_host = ""
        proxy_port = 0
        if proxy_cfg.get("https_enabled") and proxy_cfg.get("https_port"):
            proxy_host = str(proxy_cfg.get("https_host") or "127.0.0.1").strip()
            proxy_port = int(proxy_cfg["https_port"])
        elif proxy_cfg.get("http_enabled") and proxy_cfg.get("http_port"):
            proxy_host = str(proxy_cfg.get("http_host") or "127.0.0.1").strip()
            proxy_port = int(proxy_cfg["http_port"])

        if proxy_host and proxy_port > 0:
            clean_ph = proxy_host.strip("[]")
            fmt_ph = f"[{clean_ph}]" if ":" in clean_ph else clean_ph
            proxy_url = f"http://{fmt_ph}:{proxy_port}"
            proxy_res["enabled"] = True
            proxy_res["endpoint"] = f"{fmt_ph}:{proxy_port}"
            if direct_res["blocked"]:
                proxy_res["blocked"] = True
                proxy_res["error"] = "域名解析包含内网或保留地址，已同步拒绝通过系统代理探测以防止 SSRF"
            else:
                ctx = _build_macos_ssl_context()
                t0 = time.monotonic()
                try:
                    opener = urllib.request.build_opener(
                        urllib.request.ProxyHandler({"http": proxy_url, "https": proxy_url}),
                        urllib.request.HTTPSHandler(context=ctx),
                        _NoRedirectHandler(),
                    )
                    req = urllib.request.Request(
                        f"https://{domain}/",
                        method="HEAD",
                        headers={"User-Agent": "Klear-Probe/1.0"},
                    )
                    with opener.open(req, timeout=4.0) as resp:
                        proxy_res["latency_ms"] = round((time.monotonic() - t0) * 1000.0, 1)
                        proxy_res["status_code"] = int(resp.status)
                        proxy_res["ok"] = True
                except urllib.error.HTTPError as http_err:
                    proxy_res["latency_ms"] = round((time.monotonic() - t0) * 1000.0, 1)
                    proxy_res["status_code"] = int(http_err.code)
                    proxy_res["ok"] = int(http_err.code) < 500
                    if not proxy_res["ok"]:
                        proxy_res["error"] = f"代理返回 HTTP {http_err.code}"
                except Exception as exc:
                    proxy_res["latency_ms"] = round((time.monotonic() - t0) * 1000.0, 1)
                    proxy_res["error"] = str(exc) or "代理通道请求失败"

        return {
            "domain": domain,
            "checked_at": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
            "dns": {
                "ok": dns_ok,
                "latency_ms": dns_ms,
                "ips": resolved_ips[:4],
                "error": dns_error,
            },
            "direct": direct_res,
            "proxy": proxy_res,
        }
