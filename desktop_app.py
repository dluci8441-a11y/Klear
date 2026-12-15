"""Native macOS desktop container for Klear using PyWebView (WKWebView)."""

from __future__ import annotations

import atexit
import fcntl
import http.client
import json
import os
import secrets
import socket
import subprocess
import threading
import time
from pathlib import Path
from typing import Any

# Bypass system/TUN proxies for all local loopback communication
os.environ["NO_PROXY"] = "127.0.0.1,localhost,::1"
os.environ["no_proxy"] = "127.0.0.1,localhost,::1"

import uvicorn

from backend.app import create_app
from backend.storage import StorageManager


def pick_free_port(preferred: int = 18765) -> int:
    """Pick preferred port on 127.0.0.1 if free, otherwise ask OS for an ephemeral port."""
    for candidate in (preferred, 0):
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind(("127.0.0.1", candidate))
            return int(sock.getsockname()[1])
        except OSError:
            continue
        finally:
            sock.close()
    raise RuntimeError("无法在 127.0.0.1 上绑定可用本地端口")


def wait_for_server(
    port: int,
    timeout: float = 10.0,
    token: str | None = None,
    server_thread: threading.Thread | None = None,
) -> bool:
    """Wait until the embedded FastAPI server responds HTTP 200 on /api/health."""
    deadline = time.monotonic() + timeout
    headers = {"Host": f"127.0.0.1:{port}"}
    if token:
        headers["X-Klear-Token"] = token
    while time.monotonic() < deadline:
        if server_thread is not None and not server_thread.is_alive():
            return False
        conn = None
        try:
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=1.0)
            conn.request("GET", "/api/health", headers=headers)
            resp = conn.getresponse()
            if resp.status == 200:
                return True
        except OSError:
            pass
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass
        time.sleep(0.025)
    return False


class LocalServerThread:
    """Daemon thread hosting uvicorn.Server directly on the FastAPI app instance."""

    def __init__(
        self,
        port: int,
        session_token: str | None = None,
        boot_nonce: str | None = None,
    ) -> None:
        self.port = port
        self.app = create_app(
            session_token=session_token,
            allowed_port=port,
            boot_nonce=boot_nonce,
        )
        config = uvicorn.Config(
            app=self.app,
            host="127.0.0.1",
            port=port,
            http="h11",
            ws="none",
            loop="asyncio",
            log_level="warning",
            access_log=False,
            log_config=None,
        )
        self.server = uvicorn.Server(config)
        # Signal handling belongs to the main AppKit/webview event loop
        self.server.install_signal_handlers = lambda: None  # type: ignore[method-assign]
        self._thread = threading.Thread(target=self.server.run, daemon=True, name="KlearAPI")

    def start(self) -> None:
        self._thread.start()

    def stop(self, timeout: float = 2.0) -> None:
        cancel_fn = getattr(self.app.state, "cancel_all_scans", None)
        if callable(cancel_fn):
            try:
                cancel_fn()
            except Exception:
                pass
        close_ql = getattr(self.app.state, "close_quicklook", None)
        if callable(close_ql):
            try:
                close_ql()
            except Exception:
                pass
        self.server.should_exit = True
        if self._thread.is_alive():
            self._thread.join(timeout=timeout)
        if self._thread.is_alive():
            self.server.force_exit = True
            self._thread.join(timeout=1.0)


class DesktopBridge:
    """Native macOS bridge exposed to frontend via window.pywebview.api."""

    def __init__(self, session_token: str = "", guard: Any = None) -> None:
        self._window: Any = None
        self._session_token = session_token
        self._guard = guard

    def get_session_token(self) -> str:
        return self._session_token

    def attach_window(self, window: Any) -> None:
        self._window = window

    def is_desktop(self) -> bool:
        return True

    def select_folder(self, initial_dir: str = "~") -> str | None:
        """Open native macOS Finder folder picker dialog."""
        if self._window is None:
            return None
        try:
            import webview
        except ImportError:
            return None

        start_dir = str(Path(initial_dir or "~").expanduser())
        if not os.path.isdir(start_dir):
            start_dir = str(Path.home())

        dialog_type = getattr(getattr(webview, "FileDialog", None), "FOLDER", None)
        if dialog_type is None:
            dialog_type = getattr(webview, "FOLDER_DIALOG", 20)

        try:
            result = self._window.create_file_dialog(dialog_type, directory=start_dir)
        except Exception:
            return None

        if not result:
            return None
        if isinstance(result, (list, tuple)):
            return str(result[0]) if result else None
        return str(result)

    def save_export_file(self, filename: str, content: str) -> dict[str, Any]:
        """Save an exported JSON/Markdown file via native macOS NSSavePanel."""
        if self._window is None:
            return {"ok": False, "cancelled": False, "error": "Desktop window unavailable"}
        try:
            import webview
        except ImportError:
            return {"ok": False, "cancelled": False, "error": "pywebview unavailable"}

        clean_name = os.path.basename(str(filename or "klear-export.txt")).strip() or "klear-export.txt"
        text = str(content or "")
        if len(text.encode("utf-8")) > 5 * 1024 * 1024:
            return {"ok": False, "cancelled": False, "error": "Export payload too large"}

        save_dialog = getattr(getattr(webview, "FileDialog", None), "SAVE", None)
        if save_dialog is None:
            save_dialog = getattr(webview, "SAVE_DIALOG", 30)

        start_dir = str(Path.home() / "Downloads")
        if not os.path.isdir(start_dir):
            start_dir = str(Path.home())

        try:
            result = self._window.create_file_dialog(
                save_dialog,
                directory=start_dir,
                save_filename=clean_name,
            )
        except Exception as exc:
            return {"ok": False, "cancelled": False, "error": str(exc)}

        if not result:
            return {"ok": False, "cancelled": True, "path": ""}
        chosen = str(result[0] if isinstance(result, (list, tuple)) else result).strip()
        if not chosen:
            return {"ok": False, "cancelled": True, "path": ""}
        try:
            with open(chosen, "w", encoding="utf-8") as fh:
                fh.write(text)
            return {"ok": True, "cancelled": False, "path": chosen}
        except OSError as exc:
            return {"ok": False, "cancelled": False, "error": str(exc)}

    def open_fda_settings(self) -> bool:
        """Open macOS System Settings -> Privacy & Security -> Full Disk Access."""
        url = "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"
        try:
            subprocess.run(["open", url], check=False, timeout=5)
            return True
        except Exception:
            return False

    def set_window_theme(self, theme: str = "light") -> bool:
        """Sync macOS NSWindow appearance and background color with frontend light/dark theme."""
        try:
            import AppKit
            from PyObjCTools import AppHelper
        except ImportError:
            return False

        is_dark = str(theme).lower() == "dark"

        def _apply_theme() -> None:
            try:
                app = AppKit.NSApplication.sharedApplication()
                targets = []
                native_win = getattr(self._window, "native", None) if self._window is not None else None
                if native_win is not None:
                    targets.append(native_win)
                for w in app.windows():
                    if w not in targets:
                        targets.append(w)

                app_name = (
                    getattr(AppKit, "NSAppearanceNameDarkAqua", "NSAppearanceNameDarkAqua")
                    if is_dark
                    else getattr(AppKit, "NSAppearanceNameAqua", "NSAppearanceNameAqua")
                )
                appearance = AppKit.NSAppearance.appearanceNamed_(app_name)
                bg_color = (
                    AppKit.NSColor.colorWithCalibratedRed_green_blue_alpha_(0.086, 0.075, 0.169, 1.0)
                    if is_dark
                    else AppKit.NSColor.colorWithCalibratedRed_green_blue_alpha_(0.961, 0.965, 0.980, 1.0)
                )
                for win in targets:
                    if appearance is not None and hasattr(win, "setAppearance_"):
                        win.setAppearance_(appearance)
                    if hasattr(win, "setBackgroundColor_"):
                        win.setBackgroundColor_(bg_color)
                    try:
                        content_view = win.contentView()
                        theme_frame = content_view.superview() if content_view is not None else None
                        if theme_frame is not None:
                            subviews = list(theme_frame.subviews())
                            for idx, sub in enumerate(subviews):
                                if sub is content_view:
                                    continue
                                cls_name = type(sub).__name__
                                if ("Titlebar" in cls_name or idx == len(subviews) - 1) and hasattr(sub, "setBackgroundColor_"):
                                    sub.setBackgroundColor_(AppKit.NSColor.clearColor())
                        if hasattr(win, "displayIfNeeded"):
                            win.displayIfNeeded()
                    except Exception:
                        pass
            except Exception:
                pass

        try:
            AppHelper.callAfter(_apply_theme)
        except Exception:
            _apply_theme()
        return True

    def set_window_language(self, lang: str = "zh-CN") -> bool:
        """Sync native macOS menu bar items with the active UI language."""
        norm = "en" if str(lang).lower().startswith("en") else "zh-CN"
        win = self._window
        if win is not None and getattr(win, "_klear_menu_lang", None) == norm:
            return True
        try:
            from PyObjCTools import AppHelper

            AppHelper.callAfter(lambda: _install_macos_menu(window=win, lang=norm))
            if win is not None:
                try:
                    win._klear_menu_lang = norm
                except Exception:
                    pass
            return True
        except Exception:
            return False

    def perform_titlebar_double_click(self) -> bool:
        """Respect macOS System Settings AppleActionOnDoubleClick on custom drag titlebar."""
        try:
            import AppKit
            import Foundation
            from PyObjCTools import AppHelper
        except ImportError:
            return False

        action_name = "Maximize"
        try:
            defaults = Foundation.NSUserDefaults.standardUserDefaults()
            raw_pref = defaults.stringForKey_("AppleActionOnDoubleClick") if defaults is not None else None
            if raw_pref:
                action_name = str(raw_pref).strip()
        except Exception:
            action_name = "Maximize"

        if action_name.lower() == "none":
            return False

        def _perform() -> None:
            try:
                app = AppKit.NSApplication.sharedApplication()
                win = getattr(self._window, "native", None) if self._window is not None else None
                if win is None:
                    win = app.keyWindow() or app.mainWindow()
                if win is None:
                    return
                if action_name.lower() == "minimize":
                    win.performMiniaturize_(None)
                else:
                    win.performZoom_(None)
            except Exception:
                pass

        try:
            AppHelper.callAfter(_perform)
        except Exception:
            _perform()
        return True

    def resolve_dropped_paths(self, raw_paths: list[str]) -> dict[str, Any]:
        """Validate Finder-dropped paths against home sandbox and resolve target directory."""
        cleaned: list[str] = []
        for item in raw_paths or []:
            s = str(item or "").strip()
            if not s:
                continue
            if len(s) > 1:
                s = s.rstrip("/")
            if s:
                cleaned.append(s)

        if not cleaned:
            return {
                "ok": False,
                "target_dir": "",
                "display_name": "",
                "resolved_from_file": False,
                "source_name": "",
                "dropped_count": 0,
                "error": "未检测到有效的访达文件或文件夹路径",
            }

        guard = self._guard
        if guard is None:
            from backend.safety_guard import SafetyGuard

            guard = SafetyGuard()

        home_str = str(guard.home_dir)
        for cand in cleaned:
            expanded = os.path.abspath(os.path.expanduser(cand))
            if not os.path.exists(expanded):
                continue
            real_item = os.path.realpath(expanded)
            if guard._check_symlink_escape(expanded, real_item):
                continue
            if not guard.is_allowed_space_path(real_item):
                continue
            if os.path.isdir(real_item):
                real_dir = real_item
                resolved_from_file = False
                source_name = ""
            elif os.path.isfile(real_item):
                real_dir = os.path.realpath(os.path.dirname(real_item))
                resolved_from_file = True
                source_name = os.path.basename(expanded) or os.path.basename(real_item)
            else:
                continue
            if not os.path.isdir(real_dir) or not guard.is_allowed_space_path(real_dir):
                continue
            display_name = "~" if os.path.realpath(home_str) == real_dir else (os.path.basename(real_dir) or real_dir)
            return {
                "ok": True,
                "target_dir": real_dir,
                "display_name": display_name,
                "resolved_from_file": resolved_from_file,
                "source_name": source_name,
                "dropped_count": len(cleaned),
                "error": None,
            }

        return {
            "ok": False,
            "target_dir": "",
            "display_name": "",
            "resolved_from_file": False,
            "source_name": "",
            "dropped_count": len(cleaned),
            "error": "仅支持拖入当前用户主目录或安全外接磁盘中的文件夹或文件",
        }

    def consume_dropped_paths(self) -> dict[str, Any]:
        """Consume native Finder drop paths captured by PyWebView WebKitHost."""
        return self.resolve_dropped_paths(_pop_native_dnd_paths())


def _pop_native_dnd_paths() -> list[str]:
    """Atomically drain Finder drop paths recorded in pywebview's DOM DnD buffer."""
    try:
        from webview.dom import _dnd_state
    except Exception:
        return []
    raw = list(_dnd_state.get("paths") or [])
    _dnd_state["paths"] = []
    out: list[str] = []
    for entry in raw:
        if isinstance(entry, (tuple, list)) and len(entry) >= 2:
            p = str(entry[1] or "").strip()
        else:
            p = str(entry or "").strip()
        if p:
            out.append(p)
    return out


def _eval_wkwebview(window: Any, js_expr: str) -> Any:
    """Evaluate a JS expression via WebKit host bridge without triggering CSP eval()."""
    if window is None:
        return None
    gui = getattr(window, "gui", None)
    uid = getattr(window, "uid", None)
    if gui is not None and uid is not None and hasattr(gui, "evaluate_js"):
        wrapped = f"JSON.stringify((() => ({js_expr}))())"
        return gui.evaluate_js(wrapped, uid, True)
    return window.evaluate_js(js_expr)


_MENU_TARGET_REF: Any = None
_MENU_TARGET_CLASS: Any = None


def _get_menu_target_class() -> Any:
    """Create the Objective-C menu target class once per process so repeated calls never fail."""
    global _MENU_TARGET_CLASS
    if _MENU_TARGET_CLASS is not None:
        return _MENU_TARGET_CLASS
    import AppKit
    import objc

    class _KlearMenuTarget(AppKit.NSObject):  # type: ignore[misc]
        def initWithWindow_(self, win: Any) -> Any:
            self = objc.super(_KlearMenuTarget, self).init()
            if self is None:
                return None
            self._target_win = win
            self._closed = False
            return self

        @objc.IBAction
        def toggleAppearance_(self, _sender: Any) -> None:
            if getattr(self, "_closed", False):
                return
            win = getattr(self, "_target_win", None)
            if win is not None:
                def _run() -> None:
                    try:
                        if not getattr(self, "_closed", False):
                            _eval_wkwebview(
                                win,
                                "window.__klearToggleTheme && window.__klearToggleTheme()",
                            )
                    except Exception:
                        pass

                threading.Thread(target=_run, daemon=True).start()

        @objc.IBAction
        def refreshCurrentPage_(self, _sender: Any) -> None:
            if getattr(self, "_closed", False):
                return
            win = getattr(self, "_target_win", None)
            if win is not None:
                def _run() -> None:
                    try:
                        if not getattr(self, "_closed", False):
                            _eval_wkwebview(
                                win,
                                "window.__klearRefreshView && window.__klearRefreshView()",
                            )
                    except Exception:
                        pass

                threading.Thread(target=_run, daemon=True).start()

        def _trigger_js(self, js_expr: str) -> None:
            if getattr(self, "_closed", False):
                return
            win = getattr(self, "_target_win", None)
            if win is not None:
                def _run() -> None:
                    try:
                        if not getattr(self, "_closed", False):
                            _eval_wkwebview(win, js_expr)
                    except Exception:
                        pass

                threading.Thread(target=_run, daemon=True).start()

        @objc.IBAction
        def openPreferences_(self, _sender: Any) -> None:
            self._trigger_js("window.__klearOpenPreferences && window.__klearOpenPreferences()")

        @objc.IBAction
        def gotoOverview_(self, _sender: Any) -> None:
            self._trigger_js("window.__klearSwitchView && window.__klearSwitchView('overview')")

        @objc.IBAction
        def gotoCleanup_(self, _sender: Any) -> None:
            self._trigger_js("window.__klearSwitchView && window.__klearSwitchView('cleanup')")

        @objc.IBAction
        def gotoSpace_(self, _sender: Any) -> None:
            self._trigger_js("window.__klearSwitchView && window.__klearSwitchView('space')")

        @objc.IBAction
        def gotoApps_(self, _sender: Any) -> None:
            self._trigger_js("window.__klearSwitchView && window.__klearSwitchView('leftovers')")

        @objc.IBAction
        def gotoNetwork_(self, _sender: Any) -> None:
            self._trigger_js("window.__klearSwitchView && window.__klearSwitchView('network')")

        @objc.IBAction
        def copyDiagSummary_(self, _sender: Any) -> None:
            self._trigger_js("window.__klearCopyDiagSummary && window.__klearCopyDiagSummary()")

        @objc.IBAction
        def openCommandPalette_(self, _sender: Any) -> None:
            self._trigger_js("window.__klearOpenCommandPalette && window.__klearOpenCommandPalette()")

        @objc.IBAction
        def openSpaceFolder_(self, _sender: Any) -> None:
            self._trigger_js("window.__klearOpenSpaceFolder && window.__klearOpenSpaceFolder()")

    _MENU_TARGET_CLASS = _KlearMenuTarget
    return _MENU_TARGET_CLASS


def _install_macos_menu(window: Any = None, lang: str = "zh-CN") -> list[str]:
    """Install native macOS Edit / Go / View / Window menu items alongside PyWebView's app menu."""
    global _MENU_TARGET_REF
    try:
        import AppKit
    except ImportError:
        return []

    is_en = str(lang).lower().startswith("en")
    target_cls = _get_menu_target_class()

    app = AppKit.NSApplication.sharedApplication()
    main_menu = app.mainMenu()
    if main_menu is None:
        main_menu = AppKit.NSMenu.alloc().init()
        app.setMainMenu_(main_menu)

    while main_menu.numberOfItems() > 1:
        main_menu.removeItemAtIndex_(1)

    _MENU_TARGET_REF = target_cls.alloc().initWithWindow_(window)
    cmd_mask = getattr(AppKit, "NSEventModifierFlagCommand", 1 << 20)
    shift_mask = getattr(AppKit, "NSEventModifierFlagShift", 1 << 17)
    ctrl_mask = getattr(AppKit, "NSEventModifierFlagControl", 1 << 18)

    pref_title = "Settings…" if is_en else "偏好设置…"
    # 0. Ensure 偏好设置… / Settings… (⌘,) exists in Application Menu (index 0)
    if main_menu.numberOfItems() > 0:
        app_menu_item = main_menu.itemAtIndex_(0)
        app_submenu = app_menu_item.submenu() if app_menu_item is not None else None
        if app_submenu is not None:
            has_pref = False
            for idx in range(app_submenu.numberOfItems()):
                it = app_submenu.itemAtIndex_(idx)
                if it is not None and (
                    it.keyEquivalent() == ","
                    or "偏好" in str(it.title() or "")
                    or "Settings" in str(it.title() or "")
                ):
                    it.setTitle_(pref_title)
                    it.setTarget_(_MENU_TARGET_REF)
                    it.setAction_("openPreferences:")
                    has_pref = True
                    break
            if not has_pref:
                pref_mi = AppKit.NSMenuItem.alloc().initWithTitle_action_keyEquivalent_(
                    pref_title, "openPreferences:", ","
                )
                pref_mi.setTarget_(_MENU_TARGET_REF)
                pref_mi.setKeyEquivalentModifierMask_(cmd_mask)
                insert_pos = 2 if app_submenu.numberOfItems() >= 2 else 0
                app_submenu.insertItem_atIndex_(AppKit.NSMenuItem.separatorItem(), insert_pos)
                app_submenu.insertItem_atIndex_(pref_mi, insert_pos)

    # 1. 编辑 / Edit (First-Responder native bindings)
    edit_title = "Edit" if is_en else "编辑"
    edit_item = AppKit.NSMenuItem.alloc().initWithTitle_action_keyEquivalent_(edit_title, None, "")
    edit_menu = AppKit.NSMenu.alloc().initWithTitle_(edit_title)
    edit_menu.addItemWithTitle_action_keyEquivalent_("Undo" if is_en else "撤销", "undo:", "z")
    redo_item = edit_menu.addItemWithTitle_action_keyEquivalent_("Redo" if is_en else "重做", "redo:", "z")
    redo_item.setKeyEquivalentModifierMask_(cmd_mask | shift_mask)
    edit_menu.addItem_(AppKit.NSMenuItem.separatorItem())
    for title, selector, key in (
        ("Cut" if is_en else "剪切", "cut:", "x"),
        ("Copy" if is_en else "复制", "copy:", "c"),
        ("Paste" if is_en else "粘贴", "paste:", "v"),
        ("Select All" if is_en else "全选", "selectAll:", "a"),
    ):
        edit_menu.addItemWithTitle_action_keyEquivalent_(title, selector, key)
    edit_item.setSubmenu_(edit_menu)
    main_menu.addItem_(edit_item)

    # 2. 前往 / Go (⌘K + 5 Modules ⌘1~⌘5 + Analyze Folder ⌘O)
    goto_title = "Go" if is_en else "前往"
    goto_item = AppKit.NSMenuItem.alloc().initWithTitle_action_keyEquivalent_(goto_title, None, "")
    goto_menu = AppKit.NSMenu.alloc().initWithTitle_(goto_title)
    cmdk_mi = AppKit.NSMenuItem.alloc().initWithTitle_action_keyEquivalent_(
        "Command Palette…" if is_en else "快速命令面板…", "openCommandPalette:", "k"
    )
    cmdk_mi.setTarget_(_MENU_TARGET_REF)
    cmdk_mi.setKeyEquivalentModifierMask_(cmd_mask)
    goto_menu.addItem_(cmdk_mi)
    goto_menu.addItem_(AppKit.NSMenuItem.separatorItem())
    for title, sel, key in (
        ("Smart Scan" if is_en else "智能体检", "gotoOverview:", "1"),
        ("Junk Cleanup" if is_en else "垃圾清理", "gotoCleanup:", "2"),
        ("Space Lens" if is_en else "空间透视", "gotoSpace:", "3"),
        ("Applications" if is_en else "应用程序", "gotoApps:", "4"),
        ("Network Doctor" if is_en else "网络诊断", "gotoNetwork:", "5"),
    ):
        mi = AppKit.NSMenuItem.alloc().initWithTitle_action_keyEquivalent_(title, sel, key)
        mi.setTarget_(_MENU_TARGET_REF)
        mi.setKeyEquivalentModifierMask_(cmd_mask)
        goto_menu.addItem_(mi)
    goto_menu.addItem_(AppKit.NSMenuItem.separatorItem())
    open_dir_mi = AppKit.NSMenuItem.alloc().initWithTitle_action_keyEquivalent_(
        "Analyze Folder…" if is_en else "选择文件夹进行空间透视…", "openSpaceFolder:", "o"
    )
    open_dir_mi.setTarget_(_MENU_TARGET_REF)
    open_dir_mi.setKeyEquivalentModifierMask_(cmd_mask)
    goto_menu.addItem_(open_dir_mi)
    goto_item.setSubmenu_(goto_menu)
    main_menu.addItem_(goto_item)

    # 3. 显示 / View
    view_title = "View" if is_en else "显示"
    view_item = AppKit.NSMenuItem.alloc().initWithTitle_action_keyEquivalent_(view_title, None, "")
    view_menu = AppKit.NSMenu.alloc().initWithTitle_(view_title)
    theme_mi = AppKit.NSMenuItem.alloc().initWithTitle_action_keyEquivalent_(
        "Toggle Light / Dark Appearance" if is_en else "切换浅色 / 暗色外观", "toggleAppearance:", ""
    )
    theme_mi.setTarget_(_MENU_TARGET_REF)
    view_menu.addItem_(theme_mi)
    refresh_mi = AppKit.NSMenuItem.alloc().initWithTitle_action_keyEquivalent_(
        "Refresh Current View" if is_en else "刷新当前页面", "refreshCurrentPage:", "r"
    )
    refresh_mi.setTarget_(_MENU_TARGET_REF)
    view_menu.addItem_(refresh_mi)
    diag_mi = AppKit.NSMenuItem.alloc().initWithTitle_action_keyEquivalent_(
        "Copy Read-Only Diagnostics" if is_en else "复制本机只读诊断摘要", "copyDiagSummary:", ""
    )
    diag_mi.setTarget_(_MENU_TARGET_REF)
    view_menu.addItem_(diag_mi)
    view_menu.addItem_(AppKit.NSMenuItem.separatorItem())
    fs_mi = view_menu.addItemWithTitle_action_keyEquivalent_(
        "Toggle Full Screen" if is_en else "进入 / 退出全屏", "toggleFullScreen:", "f"
    )
    fs_mi.setKeyEquivalentModifierMask_(cmd_mask | ctrl_mask)
    view_item.setSubmenu_(view_menu)
    main_menu.addItem_(view_item)

    # 4. 窗口 / Window
    win_title = "Window" if is_en else "窗口"
    win_item = AppKit.NSMenuItem.alloc().initWithTitle_action_keyEquivalent_(win_title, None, "")
    win_menu = AppKit.NSMenu.alloc().initWithTitle_(win_title)
    win_menu.addItemWithTitle_action_keyEquivalent_("Minimize" if is_en else "最小化", "performMiniaturize:", "m")
    win_menu.addItemWithTitle_action_keyEquivalent_("Zoom" if is_en else "缩放", "performZoom:", "")
    win_menu.addItem_(AppKit.NSMenuItem.separatorItem())
    win_menu.addItemWithTitle_action_keyEquivalent_("Close Window" if is_en else "关闭窗口", "performClose:", "w")
    win_item.setSubmenu_(win_menu)
    main_menu.addItem_(win_item)
    app.setWindowsMenu_(win_menu)

    if window is not None:
        try:
            window._klear_menu_lang = "en" if is_en else "zh-CN"
        except Exception:
            pass

    return [edit_title, goto_title, view_title, win_title]


def _configure_macos_window(
    window: Any = None,
    port: int | None = None,
    token: str | None = None,
    boot_nonce: str | None = None,
) -> dict[str, Any]:
    """Enable seamless transparent macOS titlebar and preserve native Edit/App shortcuts."""
    diag: dict[str, Any] = {
        "titlebar_transparent": False,
        "full_size_content": False,
        "title_hidden": False,
        "titlebar_bg_cleared": False,
        "titlebar_separator_none": False,
        "menus": [],
    }
    try:
        import AppKit
        from PyObjCTools import AppHelper
    except ImportError:
        return diag

    def _apply() -> None:
        try:
            app = AppKit.NSApplication.sharedApplication()
            targets = []
            native_win = getattr(window, "native", None) if window is not None else None
            if native_win is not None:
                targets.append(native_win)
            for w in app.windows():
                if w not in targets:
                    targets.append(w)

            full_size_mask = getattr(AppKit, "NSWindowStyleMaskFullSizeContentView", 1 << 15)
            title_hidden = getattr(AppKit, "NSWindowTitleHidden", 1)
            sep_none = getattr(AppKit, "NSTitlebarSeparatorStyleNone", 2)

            for win in targets:
                mask = win.styleMask()
                win.setStyleMask_(mask | full_size_mask)
                win.setTitlebarAppearsTransparent_(True)
                win.setTitleVisibility_(title_hidden)
                if hasattr(win, "setTitlebarSeparatorStyle_"):
                    win.setTitlebarSeparatorStyle_(sep_none)
                    diag["titlebar_separator_none"] = True
                win.setMovableByWindowBackground_(False)

                for btn_name in ("NSWindowCloseButton", "NSWindowMiniaturizeButton", "NSWindowZoomButton"):
                    btn_enum = getattr(AppKit, btn_name, None)
                    if btn_enum is not None:
                        btn = win.standardWindowButton_(btn_enum)
                        if btn is not None:
                            btn.setHidden_(False)

                # Clear pywebview's opaque NSTitlebarContainerView backgroundColor
                cleared = False
                content_view = win.contentView()
                theme_frame = content_view.superview() if content_view is not None else None
                if theme_frame is not None:
                    subviews = list(theme_frame.subviews())
                    for idx, sub in enumerate(subviews):
                        if sub is content_view:
                            continue
                        cls_name = type(sub).__name__
                        is_titlebar = "Titlebar" in cls_name or idx == len(subviews) - 1
                        if is_titlebar and hasattr(sub, "setBackgroundColor_"):
                            sub.setBackgroundColor_(AppKit.NSColor.clearColor())
                            cleared = True

                win.layoutIfNeeded()
                diag["titlebar_transparent"] = bool(win.titlebarAppearsTransparent())
                diag["full_size_content"] = bool(win.styleMask() & full_size_mask)
                diag["title_hidden"] = bool(win.titleVisibility() == title_hidden)
                diag["titlebar_bg_cleared"] = cleared or diag["titlebar_bg_cleared"]

            if window is None or not getattr(window, "_klear_menu_installed", False):
                diag["menus"] = _install_macos_menu(window=window)
                if window is not None:
                    try:
                        window._klear_menu_installed = True
                    except Exception:
                        pass
            else:
                diag["menus"] = ["编辑", "前往", "显示", "窗口"]

            if port is not None:
                _write_ready_marker(port, window_style=diag, token=token, boot_nonce=boot_nonce)
        except Exception:
            pass

    try:
        AppHelper.callAfter(_apply)
    except Exception:
        _apply()
    return diag


def _maybe_run_ui_probe(window: Any) -> None:
    """Opt-in WKWebView runtime route probe triggered ONLY when KLEAR_UI_PROBE_FILE is set."""
    out_file = os.environ.get("KLEAR_UI_PROBE_FILE")
    if not out_file or window is None:
        return

    def _worker() -> None:
        steps: list[dict[str, Any]] = []
        themes_report: dict[str, Any] = {}
        payload: dict[str, Any] = {
            "ok": False,
            "steps": steps,
            "themes": themes_report,
            "js_errors": [],
            "last_error": None,
        }
        try:
            deadline = time.monotonic() + 12.0
            ready_js = False
            last_poll_err: str | None = None
            while time.monotonic() < deadline:
                try:
                    ready_js = bool(
                        _eval_wkwebview(window, "typeof window.__klearSwitchView === 'function'")
                    )
                    if ready_js:
                        break
                except Exception as exc:
                    last_poll_err = str(exc)
                time.sleep(0.15)
            if not ready_js:
                raise RuntimeError(
                    f"Frontend __klearSwitchView hook never became ready (last_poll_err={last_poll_err})"
                )

            def _eval(js_expr: str) -> Any:
                return _eval_wkwebview(window, js_expr)

            def _snap_dom() -> dict[str, Any]:
                res = _eval(
                    """(() => {
                      const vc = document.getElementById("view-container");
                      const tb = document.getElementById("topbar-actions");
                      const modalBd = document.getElementById("modal-backdrop");
                      return {
                        state: window.__klearGetState ? window.__klearGetState() : null,
                        title: (document.getElementById("view-title") || {}).textContent || "",
                        hasSmartStartBtn: Boolean(document.getElementById("btn-start-smart-scan")),
                        hasHardwareBtn: Boolean(document.getElementById("btn-open-hardware-modal")),
                        hwBtnDisabled: Boolean(document.getElementById("btn-open-hardware-modal")?.disabled),
                        hasHealthScoreBtn: Boolean(document.getElementById("btn-health-score-badge")),
                        hasTrendCard: Boolean(document.querySelector(".trend-card")),
                        hasModalOpen: Boolean(modalBd && !modalBd.classList.contains("hidden")),
                        hasHardwareModalGrid: Boolean(document.getElementById("hw-modal-grid")),
                        hasSpaceTargetOrCrumb: Boolean(document.getElementById("space-idle-target-strip") || document.querySelector(".space-crumb-bar")),
                        hasSpaceStrip: Boolean(document.getElementById("space-status-strip-slot")),
                        hasSpaceSubLens: Boolean(document.getElementById("sub-lens")),
                        hasSpaceSubLarge: Boolean(document.getElementById("sub-large")),
                        hasSpaceSubDup: Boolean(document.getElementById("sub-dup")),
                        hasLargeStartBtn: Boolean(document.getElementById("btn-start-large-scan") || document.querySelector("[data-large-filter]")),
                        hasDupInput: Boolean(document.getElementById("dup-mode-exact") || document.getElementById("btn-run-dup")),
                        hasTopbarChatBtn: Boolean(document.getElementById("btn-topbar-chat-cleaner")),
                        hasCleanupBody: Boolean(document.getElementById("btn-start-cleanup-inline") || document.getElementById("cleanup-list-slot") || document.querySelector(".cleanup-cb")),
                        hasAppsBar: Boolean(document.getElementById("apps-sticky-bar")),
                        hasAppsStartBtn: Boolean(document.getElementById("btn-start-apps-inline") || document.getElementById("app-list-slot")),
                        hasLeftoversStartBtn: Boolean(document.getElementById("btn-start-leftovers-inline") || document.querySelector(".leftover-cb")),
                        hasLaunchAgentsStartBtn: Boolean(document.getElementById("btn-start-la-inline") || document.querySelector(".la-cb")),
                        hasNetDiag: Boolean(document.querySelector(".diag-4-grid") || (vc && vc.innerHTML.indexOf("网络诊断") >= 0)),
                        hasErrorFallback: Boolean(document.getElementById("view-error-fallback") || document.getElementById("btn-retry-view")),
                        viewHtmlLen: vc ? vc.innerHTML.length : 0,
                        topbarLen: tb ? tb.innerHTML.length : 0,
                        jsErrors: window.__klearJsErrors || [],
                        lastError: window.__klearLastError || null
                      };
                    })()"""
                )
                return res if isinstance(res, dict) else {"raw": res}

            def _inspect_emblem_img() -> dict[str, Any]:
                res = _eval(
                    """(() => {
                      const img = document.querySelector("#view-container .emblem-png-img");
                      const brand = document.querySelector(".brand-logo-img");
                      const brandInfo = brand ? {
                        present: true,
                        complete: Boolean(brand.complete),
                        naturalWidth: Number(brand.naturalWidth || 0),
                        naturalHeight: Number(brand.naturalHeight || 0),
                        src: brand.getAttribute("src") || ""
                      } : { present: false };
                      if (!img) {
                        return { present: false, brand: brandInfo };
                      }
                      const wrap = img.closest(".emblem-png-wrap");
                      const srcAttr = img.getAttribute("src") || "";
                      let cornerAlphas = null;
                      let canvasErr = null;
                      let rawWidth = 0;
                      let rawHeight = 0;
                      if (srcAttr) {
                        try {
                          const xhr = new XMLHttpRequest();
                          xhr.open("GET", srcAttr, false);
                          xhr.overrideMimeType("text/plain; charset=x-user-defined");
                          xhr.send(null);
                          if (xhr.status === 200 && xhr.responseText && xhr.responseText.length >= 24) {
                            const s = xhr.responseText;
                            const u8 = (i) => s.charCodeAt(i) & 0xff;
                            if (u8(12) === 73 && u8(13) === 72 && u8(14) === 68 && u8(15) === 82) {
                              rawWidth = (u8(16) << 24) | (u8(17) << 16) | (u8(18) << 8) | u8(19);
                              rawHeight = (u8(20) << 24) | (u8(21) << 16) | (u8(22) << 8) | u8(23);
                            }
                          }
                        } catch {}
                      }
                      if (img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
                        try {
                          const w = img.naturalWidth;
                          const h = img.naturalHeight;
                          const c = document.createElement("canvas");
                          c.width = w;
                          c.height = h;
                          const ctx = c.getContext("2d");
                          ctx.drawImage(img, 0, 0, w, h);
                          cornerAlphas = [
                            ctx.getImageData(0, 0, 1, 1).data[3],
                            ctx.getImageData(w - 1, 0, 1, 1).data[3],
                            ctx.getImageData(0, h - 1, 1, 1).data[3],
                            ctx.getImageData(w - 1, h - 1, 1, 1).data[3]
                          ];
                        } catch (err) {
                          canvasErr = String(err || "canvas");
                        }
                      }
                      return {
                        present: true,
                        key: wrap ? wrap.getAttribute("data-emblem-key") : "",
                        complete: Boolean(img.complete),
                        naturalWidth: Number(img.naturalWidth || 0),
                        naturalHeight: Number(img.naturalHeight || 0),
                        rawWidth,
                        rawHeight,
                        dpr: Number(window.devicePixelRatio || 1),
                        src: srcAttr,
                        cornerAlphas,
                        canvasErr,
                        theme: document.documentElement.getAttribute("data-theme") || "",
                        viewport: [window.innerWidth, window.innerHeight],
                        brand: brandInfo
                      };
                    })()"""
                )
                return res if isinstance(res, dict) else {"raw": res}

            # 1. overview -> wait up to 15s for /api/overview & /api/system/hardware to finish rendering
            _eval("void window.__klearSwitchView('overview')")
            ov_deadline = time.monotonic() + 15.0
            s1 = _snap_dom()
            while time.monotonic() < ov_deadline:
                s1 = _snap_dom()
                if (
                    s1.get("hasSmartStartBtn")
                    and s1.get("hasHardwareBtn")
                    and s1.get("hasHealthScoreBtn")
                    and not s1.get("hwBtnDisabled")
                ):
                    break
                time.sleep(0.15)
            steps.append({"step": "overview", "snap": s1})
            assert s1["state"]["view"] == "overview" and not s1["hasErrorFallback"], s1
            assert s1["hasSmartStartBtn"] and s1["hasHardwareBtn"] and s1["hasHealthScoreBtn"] and not s1["hwBtnDisabled"], s1

            # 1b. Open & close Hardware Details Modal (click once and poll cleanly up to 5.0s)
            _eval("void (document.getElementById('btn-open-hardware-modal') && document.getElementById('btn-open-hardware-modal').click())")
            hw_deadline = time.monotonic() + 5.0
            s1_hw = _snap_dom()
            while time.monotonic() < hw_deadline:
                s1_hw = _snap_dom()
                if s1_hw.get("hasModalOpen") and s1_hw.get("hasHardwareModalGrid"):
                    break
                time.sleep(0.15)
            steps.append({"step": "hardware_modal", "snap": s1_hw})
            assert s1_hw["hasModalOpen"] and s1_hw["hasHardwareModalGrid"], s1_hw
            _eval("void document.getElementById('modal-close').click()")
            time.sleep(0.1)

            # 2. cleanup -> verify no error fallback, brief wait -> immediately switch to space
            _eval("void window.__klearSwitchView('cleanup')")
            time.sleep(0.12)
            s_cl = _snap_dom()
            steps.append({"step": "cleanup", "snap": s_cl})
            assert s_cl["state"]["view"] == "cleanup" and not s_cl["hasErrorFallback"], s_cl
            assert s_cl["hasTopbarChatBtn"] and s_cl["hasCleanupBody"], s_cl

            _eval("void window.__klearSwitchView('space')")
            time.sleep(0.25)
            s2 = _snap_dom()
            steps.append({"step": "cleanup_to_space", "snap": s2})
            assert s2["state"]["view"] == "space" and not s2["hasErrorFallback"], s2
            assert s2["hasSpaceTargetOrCrumb"] and s2["hasSpaceStrip"], s2
            assert not s2["hasTopbarChatBtn"] and not s2["hasCleanupBody"], s2

            # 3. Switch all 3 space sub-tabs: lens -> large -> duplicates -> lens
            _eval("void window.__klearSwitchSpaceSubTab('large')")
            time.sleep(0.15)
            s3a = _snap_dom()
            steps.append({"step": "space_large", "snap": s3a})
            assert s3a["state"]["spaceSubTab"] == "large" and s3a["hasLargeStartBtn"] and not s3a["hasErrorFallback"], s3a

            _eval("void window.__klearSwitchSpaceSubTab('duplicates')")
            time.sleep(0.15)
            s3b = _snap_dom()
            steps.append({"step": "space_dup", "snap": s3b})
            assert s3b["state"]["spaceSubTab"] == "dup" and s3b["hasDupInput"] and not s3b["hasErrorFallback"], s3b

            _eval("void window.__klearSwitchSpaceSubTab('lens')")
            time.sleep(0.15)
            s3c = _snap_dom()
            steps.append({"step": "space_lens", "snap": s3c})
            assert s3c["state"]["spaceSubTab"] == "lens" and s3c["hasSpaceTargetOrCrumb"] and not s3c["hasErrorFallback"], s3c

            # 4. apps (leftovers) all 3 sub-tabs: uninstall -> leftovers -> launch_agents
            _eval("void window.__klearSwitchAppsSubTab('uninstall')")
            time.sleep(0.15)
            s4a = _snap_dom()
            steps.append({"step": "apps_uninstall", "snap": s4a})
            assert s4a["state"]["view"] == "leftovers" and s4a["hasAppsBar"] and s4a["hasAppsStartBtn"] and not s4a["hasErrorFallback"], s4a

            _eval("void window.__klearSwitchAppsSubTab('leftovers')")
            time.sleep(0.15)
            s4b = _snap_dom()
            steps.append({"step": "apps_leftovers", "snap": s4b})
            assert s4b["state"]["appsSubTab"] == "leftovers" and s4b["hasLeftoversStartBtn"] and not s4b["hasErrorFallback"], s4b

            _eval("void window.__klearSwitchAppsSubTab('launch_agents')")
            time.sleep(0.15)
            s4c = _snap_dom()
            steps.append({"step": "apps_launch_agents", "snap": s4c})
            assert s4c["state"]["appsSubTab"] == "launch_agents" and s4c["hasLaunchAgentsStartBtn"] and not s4c["hasErrorFallback"], s4c

            # 5. network -> space + wait 2.2s for any background scan bleed
            _eval("void window.__klearSwitchView('network')")
            net_deadline = time.monotonic() + 5.0
            s_net = _snap_dom()
            while time.monotonic() < net_deadline:
                s_net = _snap_dom()
                if s_net.get("hasNetDiag"):
                    break
                time.sleep(0.15)
            steps.append({"step": "network", "snap": s_net})
            assert s_net["state"]["view"] == "network" and not s_net["hasErrorFallback"], s_net

            _eval("void window.__klearSwitchView('space')")
            time.sleep(2.2)
            s5 = _snap_dom()
            steps.append({"step": "network_to_space_settled", "snap": s5})
            assert s5["state"]["view"] == "space" and not s5["hasErrorFallback"], s5
            assert s5["hasSpaceTargetOrCrumb"] and s5["hasSpaceStrip"], s5
            assert not s5["hasTopbarChatBtn"] and not s5["hasCleanupBody"] and not s5["hasNetDiag"], s5

            # 6. Dev Artifacts modal + Preferences Backup/Report controls + live EN switch
            _eval("void window.__klearSwitchView('cleanup')")
            time.sleep(0.15)
            dev_btn_ok = bool(_eval("Boolean(document.getElementById('btn-topbar-dev-cleaner'))"))
            assert dev_btn_ok, "Missing #btn-topbar-dev-cleaner on cleanup view"
            _eval("void document.getElementById('btn-topbar-dev-cleaner').click()")
            dev_deadline = time.monotonic() + 4.0
            dev_modal_ok = False
            while time.monotonic() < dev_deadline:
                dev_modal_ok = bool(_eval("Boolean(document.getElementById('modal-backdrop') && !document.getElementById('modal-backdrop').classList.contains('hidden') && document.querySelector('#modal-body .dev-modal-toolbar'))"))
                if dev_modal_ok:
                    break
                time.sleep(0.12)
            assert dev_modal_ok, "Dev Artifacts modal did not open"
            _eval("void document.getElementById('modal-close').click()")
            time.sleep(0.28)

            ai_btn_ok = bool(_eval("Boolean(document.getElementById('btn-topbar-ai-models'))"))
            assert ai_btn_ok, "Missing #btn-topbar-ai-models on cleanup view"
            _eval("void document.getElementById('btn-topbar-ai-models').click()")
            ai_deadline = time.monotonic() + 4.0
            ai_modal_ok = False
            while time.monotonic() < ai_deadline:
                ai_modal_ok = bool(_eval("Boolean(document.getElementById('modal-backdrop') && !document.getElementById('modal-backdrop').classList.contains('hidden') && document.querySelector('#modal-body .ai-models-toolbar'))"))
                if ai_modal_ok:
                    break
                time.sleep(0.12)
            assert ai_modal_ok, "AI Models modal did not open"
            _eval("void document.getElementById('modal-close').click()")
            time.sleep(0.28)

            _eval("void (window.__klearOpenPreferences && window.__klearOpenPreferences())")
            pref_deadline = time.monotonic() + 3.0
            pref_controls_ok = False
            while time.monotonic() < pref_deadline:
                pref_controls_ok = bool(_eval("Boolean(document.getElementById('btn-export-config') && document.getElementById('btn-import-config') && document.getElementById('btn-export-report'))"))
                if pref_controls_ok:
                    break
                time.sleep(0.1)
            assert pref_controls_ok, "Preferences backup/report buttons missing"
            _eval("void document.getElementById('modal-close').click()")
            time.sleep(0.28)

            _eval("void window.__klearSwitchView('overview')")
            _eval("window.__klearApplyPrefs && window.__klearApplyPrefs({ ...window.__klearGetState().prefs, language: 'en' })")
            en_deadline = time.monotonic() + 4.0
            en_title = ""
            while time.monotonic() < en_deadline:
                en_title = str(_eval("(document.getElementById('view-title') || {}).textContent || ''") or "")
                if en_title == "Smart Scan":
                    break
                time.sleep(0.12)
            assert en_title == "Smart Scan", f"Expected English overview title 'Smart Scan', got {en_title!r}"
            _eval("window.__klearApplyPrefs && window.__klearApplyPrefs({ ...window.__klearGetState().prefs, language: 'system' })")
            time.sleep(0.2)

            # 7. Dual-theme (dark + light) real PNG emblem + sidebar brand icon verification
            view_emblems = [
                ("overview", "overview"),
                ("cleanup", "cleanup"),
                ("space", "space"),
                ("leftovers", "apps"),
                ("network", "network"),
            ]
            for theme_name in ("dark", "light"):
                _eval(
                    f"window.__klearApplyPrefs && window.__klearApplyPrefs({{theme_mode: '{theme_name}', accent: 'blue', density: 'comfortable', pinned_space_dirs: [], display_name: ''}})"
                )
                time.sleep(0.2)
                theme_views: dict[str, Any] = {}
                themes_report[theme_name] = theme_views
                for view_name, expected_key in view_emblems:
                    if view_name == "leftovers":
                        _eval("void window.__klearSwitchAppsSubTab('uninstall')")
                    elif view_name == "space":
                        _eval("void window.__klearSwitchSpaceSubTab('lens')")
                    else:
                        _eval(f"void window.__klearSwitchView('{view_name}')")

                    img_deadline = time.monotonic() + 4.0
                    info: dict[str, Any] = {}
                    while time.monotonic() < img_deadline:
                        info = _inspect_emblem_img()
                        if (
                            info.get("present")
                            and info.get("complete")
                            and (info.get("naturalWidth") or 0) > 0
                            and info.get("rawWidth") == 512
                            and info.get("cornerAlphas") == [0, 0, 0, 0]
                        ):
                            break
                        time.sleep(0.12)
                    theme_views[view_name] = info
                    assert info.get("present"), f"{theme_name}/{view_name}: missing .emblem-png-img ({info})"
                    assert info.get("key") == expected_key, info
                    assert info.get("complete") is True, info
                    assert (info.get("naturalWidth") or 0) > 0 and (info.get("naturalHeight") or 0) > 0, info
                    assert info.get("rawWidth") == 512 and info.get("rawHeight") == 512, info
                    assert info.get("cornerAlphas") == [0, 0, 0, 0], f"{theme_name}/{view_name}: non-transparent corner ({info})"
                    brand = info.get("brand") or {}
                    assert brand.get("present") and brand.get("complete") and brand.get("naturalWidth") == 128, brand

            final_err = _eval("({jsErrors: window.__klearJsErrors || [], lastError: window.__klearLastError || null})")
            payload["js_errors"] = (final_err or {}).get("jsErrors", [])
            payload["last_error"] = (final_err or {}).get("lastError")
            payload["ok"] = len(payload["js_errors"]) == 0 and payload["last_error"] is None
        except Exception as exc:
            payload["probe_exception"] = str(exc)
        try:
            Path(out_file).write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        except OSError:
            pass
        if os.environ.get("KLEAR_UI_PROBE_AUTO_EXIT") == "1":
            try:
                from PyObjCTools import AppHelper

                AppHelper.callAfter(lambda: window.destroy())
            except Exception:
                try:
                    window.destroy()
                except Exception:
                    pass

    threading.Thread(target=_worker, daemon=True, name="KlearUIProbe").start()


def _resolve_startup_is_dark(storage: StorageManager | None = None) -> bool:
    """Resolve initial dark/light appearance from persisted preferences.json to avoid white flash."""
    try:
        mgr = storage if storage is not None else StorageManager()
        mode = str(mgr.get_preferences().get("theme_mode") or "dark").lower()
    except Exception:
        mode = "dark"
    if mode == "dark":
        return True
    if mode == "light":
        return False
    try:
        proc = subprocess.run(
            ["defaults", "read", "-g", "AppleInterfaceStyle"],
            capture_output=True,
            text=True,
            timeout=1.0,
            check=False,
        )
        return proc.returncode == 0 and "dark" in (proc.stdout or "").lower()
    except Exception:
        return False


def _write_ready_marker(
    port: int,
    window_style: dict[str, Any] | None = None,
    token: str | None = None,
    boot_nonce: str | None = None,
) -> None:
    ready_file = os.environ.get("KLEAR_READY_FILE")
    if not ready_file:
        return
    try:
        payload: dict[str, Any] = {"port": port, "pid": os.getpid()}
        if window_style is not None:
            payload["window_style"] = window_style
        if token:
            payload["token"] = token
        if boot_nonce:
            payload["boot_nonce"] = boot_nonce
        Path(ready_file).write_text(
            json.dumps(payload),
            encoding="utf-8",
        )
    except OSError:
        pass


def _validate_window_bounds_for_screens(
    bounds: dict[str, Any] | None,
    screen_frames: list[tuple[float, float, float, float]],
) -> dict[str, int] | None:
    """Validate persisted Cocoa window frame sits safely inside current visible displays."""
    if not isinstance(bounds, dict) or not screen_frames:
        return None
    try:
        bx = float(bounds["x"])
        by = float(bounds["y"])
        bw = float(bounds["width"])
        bh = float(bounds["height"])
    except (KeyError, TypeError, ValueError):
        return None
    if bw < 1080 or bh < 720:
        return None
    bx2 = bx + bw
    by2 = by + bh
    mid_x = bx + bw * 0.5
    title_y = by2 - 18.0
    for sx, sy, sw, sh in screen_frames:
        sx2 = sx + sw
        sy2 = sy + sh
        ov_w = max(0.0, min(bx2, sx2) - max(bx, sx))
        ov_h = max(0.0, min(by2, sy2) - max(by, sy))
        title_visible = (sx <= mid_x <= sx2) and (sy + 24.0 <= title_y <= sy2 + 24.0)
        if ov_w >= 240.0 and ov_h >= 160.0 and title_visible:
            clamped_w = min(int(round(bw)), max(1080, int(round(sw))))
            clamped_h = min(int(round(bh)), max(720, int(round(sh))))
            return {
                "x": int(round(bx)),
                "y": int(round(by)),
                "width": clamped_w,
                "height": clamped_h,
            }
    return None


def _resolve_startup_window_kwargs(storage: StorageManager | None = None) -> dict[str, Any]:
    """Resolve startup window size and top-left coordinates from persisted bounds."""
    if os.environ.get("KLEAR_UI_PROBE_FILE"):
        return {"width": 1280, "height": 820, "x": None, "y": None}
    defaults: dict[str, Any] = {"width": 1220, "height": 800, "x": None, "y": None}
    try:
        mgr = storage if storage is not None else StorageManager()
        saved = mgr.get_window_bounds()
    except Exception:
        saved = None
    if saved is None:
        return defaults
    try:
        import AppKit

        screens = list(AppKit.NSScreen.screens() or [])
        frames = [
            (float(s.visibleFrame().origin.x), float(s.visibleFrame().origin.y),
             float(s.visibleFrame().size.width), float(s.visibleFrame().size.height))
            for s in screens
        ]
        valid = _validate_window_bounds_for_screens(saved, frames)
        if valid is None:
            return defaults
        # Cocoa global coordinate origin (0, 0) is always anchored to screens[0], not focus-dependent mainScreen()
        primary = screens[0] if screens else AppKit.NSScreen.mainScreen()
        if primary is None:
            return defaults
        pframe = primary.frame()
        tl_x = int(round(valid["x"] - float(pframe.origin.x)))
        tl_y = int(round((float(pframe.origin.y) + float(pframe.size.height)) - (valid["y"] + valid["height"])))
        return {"width": valid["width"], "height": valid["height"], "x": tl_x, "y": tl_y}
    except Exception:
        return defaults


def _persist_window_bounds(window: Any, storage: StorageManager | None = None) -> bool:
    """Capture current Cocoa window frame before closing and persist atomically."""
    if window is None:
        return False
    try:
        native_win = getattr(window, "native", None)
        if native_win is None:
            return False
        style_mask = int(native_win.styleMask()) if hasattr(native_win, "styleMask") else 0
        fullscreen_mask = 1 << 14  # NSWindowStyleMaskFullScreen
        if style_mask & fullscreen_mask:
            return False
        frame = native_win.frame()
        mgr = storage if storage is not None else StorageManager()
        mgr.save_window_bounds(
            {
                "x": int(round(float(frame.origin.x))),
                "y": int(round(float(frame.origin.y))),
                "width": int(round(float(frame.size.width))),
                "height": int(round(float(frame.size.height))),
            }
        )
        return True
    except Exception:
        return False


def _acquire_single_instance_lock(lock_path: Path) -> Any | None:
    """Prevent dual interactive Klear servers/windows racing on data/*.json; return open locked file or None."""
    try:
        lock_path.parent.mkdir(parents=True, exist_ok=True)
        fh = open(lock_path, "a+", encoding="utf-8")
        fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        fh.seek(0)
        fh.truncate()
        fh.write(str(os.getpid()))
        fh.flush()
        return fh
    except OSError:
        return None


def _focus_existing_klear_instance() -> None:
    try:
        import AppKit

        apps = AppKit.NSRunningApplication.runningApplicationsWithBundleIdentifier_("com.klear.app")
        cur_pid = os.getpid()
        for app_inst in apps or []:
            try:
                if int(app_inst.processIdentifier()) != cur_pid:
                    app_inst.activateWithOptions_(AppKit.NSApplicationActivateIgnoringOtherApps)
                    return
            except Exception:
                continue
    except Exception:
        pass


def main() -> int:
    import webview

    lock_fh = None
    if not os.environ.get("KLEAR_UI_PROBE_FILE"):
        lock_storage = StorageManager()
        lock_fh = _acquire_single_instance_lock(lock_storage.data_dir / ".klear.lock")
        if lock_fh is None:
            _focus_existing_klear_instance()
            return 0
        atexit.register(lambda: lock_fh.close() if lock_fh else None)

    webview.settings["DRAG_REGION_DIRECT_TARGET_ONLY"] = True

    raw_port = (os.environ.get("KLEAR_PORT") or "").strip()
    preferred_port = int(raw_port) if raw_port.isdigit() else 0
    port = pick_free_port(preferred_port)
    session_token = os.environ.get("KLEAR_TOKEN") or secrets.token_urlsafe(32)
    boot_nonce = os.environ.get("KLEAR_BOOT_NONCE") or secrets.token_urlsafe(32)
    server = LocalServerThread(port=port, session_token=session_token, boot_nonce=boot_nonce)
    server.start()
    atexit.register(server.stop)

    if not wait_for_server(port, timeout=12.0, token=session_token, server_thread=server._thread):
        server.stop()
        raise RuntimeError(f"Klear 本地服务未能及时在 127.0.0.1:{port} 启动")

    _write_ready_marker(port, token=session_token, boot_nonce=boot_nonce)

    shared_storage: StorageManager | None = getattr(server.app.state, "storage", None)
    shared_guard: Any = getattr(server.app.state, "guard", None)
    bridge = DesktopBridge(session_token=session_token, guard=shared_guard)
    startup_dark = _resolve_startup_is_dark(storage=shared_storage)
    win_kwargs = _resolve_startup_window_kwargs(storage=shared_storage)
    create_kwargs: dict[str, Any] = {
        "title": "Klear",
        "url": f"http://127.0.0.1:{port}/?desktop=1&boot_nonce={boot_nonce}",
        "js_api": bridge,
        "width": win_kwargs["width"],
        "height": win_kwargs["height"],
        "min_size": (1080, 720),
        "resizable": True,
        "background_color": "#16132b" if startup_dark else "#F5F6FA",
        "text_select": True,
        "easy_drag": False,
    }
    if win_kwargs["x"] is not None and win_kwargs["y"] is not None:
        create_kwargs["x"] = win_kwargs["x"]
        create_kwargs["y"] = win_kwargs["y"]
        try:
            screens_list = getattr(webview, "screens", None) or []
            if screens_list:
                create_kwargs["screen"] = screens_list[0]
        except Exception:
            pass
    window = webview.create_window(**create_kwargs)
    bridge.attach_window(window)
    try:
        from webview.dom import _dnd_state

        _dnd_state["num_listeners"] = max(1, int(_dnd_state.get("num_listeners", 0)))
    except Exception:
        pass
    bounds_persisted = False

    def _on_closing() -> None:
        nonlocal bounds_persisted
        if _persist_window_bounds(window, storage=shared_storage):
            bounds_persisted = True
        try:
            close_ql = getattr(server.app.state, "close_quicklook", None)
            if callable(close_ql):
                close_ql()
        except Exception:
            pass

    def _on_closed() -> None:
        nonlocal bounds_persisted
        if not bounds_persisted:
            bounds_persisted = _persist_window_bounds(window, storage=shared_storage)
        if _MENU_TARGET_REF is not None:
            try:
                _MENU_TARGET_REF._closed = True
                _MENU_TARGET_REF._target_win = None
            except Exception:
                pass
        server.stop()
        try:
            import AppKit
            from PyObjCTools import AppHelper

            AppHelper.callAfter(lambda: AppKit.NSApplication.sharedApplication().terminate_(None))
        except Exception:
            pass

    def _on_before_show() -> None:
        _configure_macos_window(window=window)

    def _on_shown() -> None:
        _configure_macos_window(window=window, port=port, token=session_token, boot_nonce=boot_nonce)

    try:
        if hasattr(window.events, "before_show"):
            window.events.before_show += _on_before_show
        if hasattr(window.events, "closing"):
            window.events.closing += _on_closing
        window.events.closed += _on_closed
        window.events.shown += _on_shown
        window.events.loaded += lambda: _maybe_run_ui_probe(window)
    except Exception:
        pass

    try:
        webview.start(
            func=lambda: _configure_macos_window(
                window=window, port=port, token=session_token, boot_nonce=boot_nonce
            ),
            debug=False,
            private_mode=False,
        )
    finally:
        server.stop()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
