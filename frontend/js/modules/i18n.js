/* Lightweight zero-dependency bilingual i18n (zh-CN / en) for Klear. */
import { state } from "./state.js";

const VIEW_META_I18N = {
  overview: {
    "zh-CN": {
      title: "智能体检",
      subtitle: "一键检测低风险缓存、硬盘余量与代理保护",
    },
    en: {
      title: "Smart Scan",
      subtitle: "One-click check for safe caches, disk headroom, and proxy protection",
    },
  },
  cleanup: {
    "zh-CN": {
      title: "垃圾清理",
      subtitle: "低风险优先 · 自动避开运行中软件、登录态与代理配置",
    },
    en: {
      title: "Junk Cleanup",
      subtitle: "Safety first · Automatically locks active apps, logins, and proxy configs",
    },
  },
  space: {
    "zh-CN": {
      title: "空间透视",
      subtitle: "双环占比透视、大文件定位与零误删重复清理",
    },
    en: {
      title: "Space Lens",
      subtitle: "Dual-ring storage map, large file filters, and safe duplicate cleanup",
    },
  },
  leftovers: {
    "zh-CN": {
      title: "应用程序",
      subtitle: "完整卸载、残余清理与自启项体检（苹果与代理锁定）",
    },
    en: {
      title: "Applications",
      subtitle: "App uninstaller, leftover scanner, and LaunchAgents (system & proxy locked)",
    },
  },
  network: {
    "zh-CN": {
      title: "网络诊断",
      subtitle: "代理配置锁定保护 · 断网急救、时间校准与 DNS 刷新",
    },
    en: {
      title: "Network Doctor",
      subtitle: "Protected proxy configs · Diagnostics, system clock sync, and DNS flush",
    },
  },
};

const STRINGS_EN = {
  "doc.title": "Klear — Safe Mac Cleanup & Space Organizer",
  "brand.sub": "Local only · Always restorable",
  "nav.overview": "Smart Scan",
  "nav.cleanup": "Junk Cleanup",
  "nav.space": "Space Lens",
  "nav.leftovers": "Applications",
  "nav.network": "Network Doctor",
  "protect.line": "Proxy & privacy protected",
  "protect.title": "Trash-only deletion · Proxy configs locked · Zero telemetry",
  "cmdk.trigger": "Quick Actions",
  "cmdk.triggerTitle": "Command Palette (⌘K)",
  "tool.exclusions": "Permanent Exclusions",
  "tool.history": "Cleanup Receipts",
  "tool.preferences": "Preferences (⌘,)",
  "drop.title": "Drop to open in Space Lens",
  "drop.sub": "Supports folders inside your home directory (files open their parent folder)",
  "cmdk.placeholder": "Search views, actions, scanned apps, or pinned folders…",
  "cmdk.nav": "↑↓ Navigate",
  "cmdk.run": "↵ Run",
  "cmdk.toggle": "⌘K Toggle",
  "modal.close": "Close modal",
};

const STRINGS_ZH = {
  "doc.title": "Klear — Mac 安全清理与空间整理",
  "brand.sub": "本地运行 · 随时可还原",
  "nav.overview": "智能体检",
  "nav.cleanup": "垃圾清理",
  "nav.space": "空间透视",
  "nav.leftovers": "应用程序",
  "nav.network": "网络诊断",
  "protect.line": "代理与隐私保护中",
  "protect.title": "仅移入废纸篓 · 代理配置已锁定 · 零隐私上传",
  "cmdk.trigger": "快速命令",
  "cmdk.triggerTitle": "快速命令面板 (⌘K)",
  "tool.exclusions": "永久排除列表",
  "tool.history": "清理回执记录",
  "tool.preferences": "偏好设置 (⌘,)",
  "drop.title": "松开鼠标，立即进行空间透视",
  "drop.sub": "支持拖入当前用户主目录内的任意文件夹（拖入文件将自动分析其所在目录）",
  "cmdk.placeholder": "搜索页面、操作、已安装软件或钉选目录…",
  "cmdk.nav": "↑↓ 选择",
  "cmdk.run": "↵ 执行",
  "cmdk.toggle": "⌘K 打开/关闭",
  "modal.close": "关闭弹窗",
};

export function resolveEffectiveLanguage(mode) {
  if (mode === "en" || mode === "zh-CN") return mode;
  const isHeadlessNode = typeof process !== "undefined" && Boolean(process.versions && process.versions.node);
  if (!isHeadlessNode && typeof navigator !== "undefined" && navigator.language) {
    return String(navigator.language).toLowerCase().startsWith("zh") ? "zh-CN" : "en";
  }
  return "zh-CN";
}

export function getCurrentLang() {
  return resolveEffectiveLanguage(state && state.prefs ? state.prefs.language : "system");
}

export function isEn() {
  return getCurrentLang() === "en";
}

export function tr(zh, en) {
  return isEn() ? en : zh;
}

export function t(key, vars = {}) {
  const dict = isEn() ? STRINGS_EN : STRINGS_ZH;
  let out = dict[key] ?? STRINGS_ZH[key] ?? key;
  for (const [k, v] of Object.entries(vars || {})) {
    out = out.replaceAll(`{${k}}`, String(v ?? ""));
  }
  return out;
}

export function getViewMeta(view) {
  const key = view === "apps" ? "leftovers" : view;
  const entry = VIEW_META_I18N[key] || VIEW_META_I18N.overview;
  return entry[getCurrentLang()] || entry["zh-CN"];
}

export function applyStaticI18nToDOM() {
  if (typeof document === "undefined") return;
  const lang = getCurrentLang();
  if (document.documentElement && typeof document.documentElement.setAttribute === "function") {
    document.documentElement.setAttribute("lang", lang);
    document.documentElement.setAttribute("data-lang", lang);
  }
  if ("title" in document) {
    document.title = t("doc.title");
  }

  const q = typeof document.querySelector === "function" ? (sel) => document.querySelector(sel) : () => null;
  const qa = typeof document.querySelectorAll === "function" ? (sel) => document.querySelectorAll(sel) : () => [];

  const brandSub = q(".brand-sub");
  if (brandSub) brandSub.textContent = t("brand.sub");

  const navMap = {
    overview: t("nav.overview"),
    cleanup: t("nav.cleanup"),
    space: t("nav.space"),
    leftovers: t("nav.leftovers"),
    network: t("nav.network"),
  };
  qa(".nav-item").forEach((btn) => {
    const labelEl = typeof btn.querySelector === "function" ? btn.querySelector("span:not(.nav-icon)") : null;
    const viewKey = btn.dataset && btn.dataset.view;
    if (labelEl && viewKey && navMap[viewKey]) {
      labelEl.textContent = navMap[viewKey];
    }
  });

  const protLine = q(".sidebar-protect-line");
  if (protLine && typeof protLine.setAttribute === "function") {
    protLine.setAttribute("title", t("protect.title"));
  }
  const protText = q(".sb-micro-text");
  if (protText) protText.textContent = t("protect.line");

  const cmdkTrigger = document.getElementById("btn-open-cmdk");
  if (cmdkTrigger) {
    if (typeof cmdkTrigger.setAttribute === "function") {
      cmdkTrigger.setAttribute("title", t("cmdk.triggerTitle"));
      cmdkTrigger.setAttribute("aria-label", t("cmdk.triggerTitle"));
    }
    const lbl = typeof cmdkTrigger.querySelector === "function" ? cmdkTrigger.querySelector(".sidebar-cmdk-label") : null;
    if (lbl) lbl.textContent = t("cmdk.trigger");
  }

  const setBtnLabel = (id, text) => {
    const el = document.getElementById(id);
    if (el && typeof el.setAttribute === "function") {
      el.setAttribute("title", text);
      el.setAttribute("aria-label", text);
    }
  };
  setBtnLabel("btn-open-exclusions", t("tool.exclusions"));
  setBtnLabel("btn-open-history", t("tool.history"));
  setBtnLabel("btn-open-preferences", t("tool.preferences"));

  const dropTitle = q(".drop-overlay-title");
  if (dropTitle) dropTitle.textContent = t("drop.title");
  const dropSub = q(".drop-overlay-sub");
  if (dropSub) dropSub.textContent = t("drop.sub");

  const cmdkInput = document.getElementById("cmdk-input");
  if (cmdkInput && typeof cmdkInput.setAttribute === "function") {
    cmdkInput.setAttribute("placeholder", t("cmdk.placeholder"));
  }
  const cmdkFooter = q(".cmdk-footer");
  if (cmdkFooter) {
    const spans = typeof cmdkFooter.querySelectorAll === "function" ? cmdkFooter.querySelectorAll("span") : [];
    if (spans.length >= 3) {
      spans[0].textContent = t("cmdk.nav");
      spans[1].textContent = t("cmdk.run");
      spans[2].textContent = t("cmdk.toggle");
    }
  }

  const modalClose = document.getElementById("modal-close");
  if (modalClose && typeof modalClose.setAttribute === "function") {
    modalClose.setAttribute("aria-label", t("modal.close"));
  }
}
