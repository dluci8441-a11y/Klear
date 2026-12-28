/* Core UI primitives, theme/preferences sync, scan tokens, modals, and toasts. */
import { api, icons, emblems, state, runtime, appHooks, isTrashInProgress } from "./state.js";
import { getCurrentLang, applyStaticI18nToDOM, getViewMeta, tr, localizeDynamicText } from "./i18n.js";

export function escapeHtml(str) {
  if (typeof globalThis.escapeHtml === "function") {
    return globalThis.escapeHtml(str);
  }
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function resolveEffectiveTheme(mode) {
  if (mode === "dark" || mode === "light") return mode;
  if (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches) {
    return "dark";
  }
  return "light";
}

export function applyPreferencesToDOM(rawPrefs) {
  const prevLang = getCurrentLang();
  const allowedAccents = new Set(["blue", "graphite", "green", "amber", "purple"]);
  const allowedDensities = new Set(["comfortable", "compact"]);
  const allowedThresholds = new Set([100, 200, 500, 1024]);
  const allowedModes = new Set(["system", "light", "dark"]);
  const allowedLanguages = new Set(["system", "zh-CN", "en"]);

  const src = rawPrefs && typeof rawPrefs === "object" ? rawPrefs : {};
  const next = {
    theme_mode: allowedModes.has(src.theme_mode) ? src.theme_mode : "dark",
    accent: allowedAccents.has(src.accent) ? src.accent : "blue",
    density: allowedDensities.has(src.density) ? src.density : "comfortable",
    large_file_threshold_mb: allowedThresholds.has(Number(src.large_file_threshold_mb))
      ? Number(src.large_file_threshold_mb)
      : 200,
    pinned_space_dirs: Array.isArray(src.pinned_space_dirs)
      ? src.pinned_space_dirs.filter((x) => typeof x === "string" && x.trim()).slice(0, 2)
      : [],
    display_name: typeof src.display_name === "string"
      ? src.display_name.replace(/[\r\n\t]/g, "").trim().slice(0, 32)
      : "",
    language: allowedLanguages.has(src.language) ? src.language : "system",
  };
  state.prefs = next;

  const effTheme = resolveEffectiveTheme(next.theme_mode);
  const effLang = getCurrentLang();
  document.documentElement.setAttribute("data-theme", effTheme);
  document.documentElement.setAttribute("data-accent", next.accent);
  document.documentElement.setAttribute("data-density", next.density);
  try {
    localStorage.setItem("klear_prefs", JSON.stringify(next));
    localStorage.setItem("klear_theme", effTheme);
  } catch {}
  if (typeof api.setWindowTheme === "function") api.setWindowTheme(effTheme);
  if (typeof api.setWindowLanguage === "function") api.setWindowLanguage(effLang);
  applyStaticI18nToDOM();

  const label = document.getElementById("theme-label");
  const slot = document.getElementById("theme-icon-slot");
  const themeBtn = document.getElementById("btn-toggle-theme");
  if (label && slot) {
    const nextThemeLabel =
      effTheme === "dark"
        ? tr("切换亮色外观", "Switch to Light")
        : tr("切换暗色外观", "Switch to Dark");
    label.textContent = nextThemeLabel;
    slot.innerHTML = effTheme === "dark" ? icons.sun : icons.moon;
    if (themeBtn) {
      themeBtn.setAttribute("title", nextThemeLabel);
      themeBtn.setAttribute("aria-label", nextThemeLabel);
    }
  }
  if (effLang !== prevLang) {
    const titleEl = document.getElementById("view-title");
    const subEl = document.getElementById("view-subtitle");
    const meta = getViewMeta(state.view);
    if (titleEl && meta) titleEl.textContent = meta.title;
    if (subEl && meta) subEl.textContent = meta.subtitle;
    if (appHooks.renderCurrentView) appHooks.renderCurrentView();
  }
  return next;
}

export function syncPreferencesModalControls(prefsObj) {
  const bodyEl = document.getElementById("modal-body");
  if (!bodyEl || !prefsObj) return;
  const effTheme = prefsObj.theme_mode || "dark";
  bodyEl.querySelectorAll("[data-pref-theme]").forEach((b) => {
    b.classList.toggle("active", b.dataset.prefTheme === effTheme);
  });
  bodyEl.querySelectorAll("[data-pref-accent]").forEach((b) => {
    b.classList.toggle("active", b.dataset.prefAccent === prefsObj.accent);
  });
  bodyEl.querySelectorAll("[data-pref-density]").forEach((b) => {
    b.classList.toggle("active", b.dataset.prefDensity === prefsObj.density);
  });
  bodyEl.querySelectorAll("[data-pref-threshold]").forEach((b) => {
    b.classList.toggle("active", Number(b.dataset.prefThreshold) === Number(prefsObj.large_file_threshold_mb));
  });
  bodyEl.querySelectorAll("[data-pref-lang]").forEach((b) => {
    b.classList.toggle("active", b.dataset.prefLang === (prefsObj.language || "system"));
  });
  syncAllSegIndicators(false);
}

export async function saveAndApplyPreferences(nextPrefs, { silent = false } = {}) {
  runtime.prefUserDirty = true;
  runtime.prefSaveSeq += 1;
  const mySeq = runtime.prefSaveSeq;
  const prevPrefs = { ...state.prefs };
  const optimistic = applyPreferencesToDOM(nextPrefs);
  if (typeof api.savePreferences !== "function") return optimistic;
  try {
    const saved = await api.savePreferences(optimistic);
    if (mySeq !== runtime.prefSaveSeq) return saved || optimistic;
    const applied = applyPreferencesToDOM(saved || optimistic);
    return applied;
  } catch (err) {
    if (mySeq === runtime.prefSaveSeq) {
      applyPreferencesToDOM(prevPrefs);
      syncPreferencesModalControls(prevPrefs);
    }
    if (!silent) showToast((err && err.message) || "保存偏好设置失败");
    return prevPrefs;
  }
}

export function syncSegControlIndicator(segEl, animate = true) {
  if (!segEl || typeof segEl.querySelector !== "function") return;
  const activeBtn = segEl.querySelector(".seg-btn.active");
  if (!activeBtn || typeof activeBtn.offsetWidth !== "number") return;

  let ind = segEl.querySelector(".seg-indicator");
  if (!ind && typeof document.createElement === "function") {
    ind = document.createElement("span");
    ind.className = "seg-indicator";
    ind.setAttribute("aria-hidden", "true");
    segEl.prepend(ind);
    segEl.classList.add("has-indicator");
  }
  if (!ind) return;

  const targetLeft = activeBtn.offsetLeft;
  const targetWidth = activeBtn.offsetWidth;
  if (targetWidth <= 0) return;

  const prev = runtime.prevSegRects.get(segEl);
  if (prev && animate && !prefersReducedMotion()) {
    ind.style.transition = "none";
    ind.style.width = `${prev.width}px`;
    ind.style.transform = `translate3d(${prev.left}px, 0, 0)`;
    ind.style.opacity = "1";
    void ind.offsetWidth;
    ind.style.transition = "";
  } else if (!prev || !animate || prefersReducedMotion()) {
    ind.style.transition = "none";
  }

  ind.style.width = `${targetWidth}px`;
  ind.style.transform = `translate3d(${targetLeft}px, 0, 0)`;
  ind.style.opacity = "1";
  runtime.prevSegRects.set(segEl, { left: targetLeft, width: targetWidth });
  if (!prev || !animate || prefersReducedMotion()) {
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        if (ind) ind.style.transition = "";
      });
    }
  }
}

export function syncAllSegIndicators(animate = true) {
  document.querySelectorAll(".seg-control").forEach((segEl) => syncSegControlIndicator(segEl, animate));
}

export async function handleGracefulQuit(btn, { bundleId, appName, onExited }) {
  if (!btn || btn.disabled) return;
  const prevHtml = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = `<span class="btn-spinner"></span> ${tr("正在请求退出...", "Quitting...")}`;
  try {
    const res = await api.quitApp(bundleId || null, appName || null);
    if (res && res.exited) {
      showToast(res.message || tr("已安全退出，正在刷新...", "App closed. Refreshing..."));
      if (typeof onExited === "function") await onExited();
    } else {
      showToast(
        (res && res.message) || tr("已发送安全退出请求，该软件可能有未保存的窗口，请先处理后再刷新", "Quit signal sent; save any open windows and refresh")
      );
      btn.disabled = false;
      btn.innerHTML = prevHtml;
    }
  } catch (err) {
    showToast((err && err.message) || tr("未能发送安全退出请求", "Failed to send quit request"));
    btn.disabled = false;
    btn.innerHTML = prevHtml;
  }
}

export function prefersReducedMotion() {
  return Boolean(
    window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function triggerViewEnter(el) {
  if (!el || !el.classList || prefersReducedMotion()) return;
  if (el._viewEnterTimer) {
    clearTimeout(el._viewEnterTimer);
    el._viewEnterTimer = null;
  }
  el.classList.remove("view-enter");
  const activate = () => {
    if (!el || !el.classList) return;
    el.classList.add("view-enter");
    el._viewEnterTimer = setTimeout(() => {
      el.classList.remove("view-enter");
      el._viewEnterTimer = null;
    }, 220);
  };
  if (!el._viewEnterBound && typeof el.addEventListener === "function") {
    el._viewEnterBound = true;
    el.addEventListener("animationend", (e) => {
      if (!e || e.animationName === "view-enter") {
        el.classList.remove("view-enter");
        if (el._viewEnterTimer) {
          clearTimeout(el._viewEnterTimer);
          el._viewEnterTimer = null;
        }
      }
    });
  }
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(activate);
  } else {
    activate();
  }
}

export function bindDebouncedSearch(inputEl, onCommit, delayMs = 140) {
  if (!inputEl || typeof onCommit !== "function") return;
  let isComposing = false;
  let timer = null;
  const scheduleCommit = (val, immediate = false) => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (immediate || delayMs <= 0) {
      onCommit(val);
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      onCommit(val);
    }, delayMs);
  };
  inputEl.addEventListener("compositionstart", () => {
    isComposing = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  });
  inputEl.addEventListener("compositionend", () => {
    isComposing = false;
    scheduleCommit(inputEl.value || "", true);
  });
  inputEl.oninput = (e) => {
    if (isComposing) return;
    scheduleCommit((e && e.target ? e.target.value : inputEl.value) || "", false);
  };
}

export function animateNumberTween(el, fromVal, toVal, formatter, durationMs = 340) {
  if (!el || typeof formatter !== "function") return;
  const prevRaf = runtime.activeNumberTweens.get(el);
  if (prevRaf && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(prevRaf);
    runtime.activeNumberTweens.delete(el);
  }
  const startVal = Number(fromVal);
  const endVal = Number(toVal);
  if (
    prefersReducedMotion() ||
    typeof requestAnimationFrame !== "function" ||
    !Number.isFinite(startVal) ||
    !Number.isFinite(endVal) ||
    startVal === endVal
  ) {
    el.textContent = formatter(endVal);
    return;
  }
  const t0 = performance.now();
  const step = (now) => {
    if (el.isConnected === false) {
      runtime.activeNumberTweens.delete(el);
      return;
    }
    const p = Math.min(1, (now - t0) / durationMs);
    const eased = 1 - Math.pow(1 - p, 3);
    el.textContent = formatter(startVal + (endVal - startVal) * eased);
    if (p < 1) {
      runtime.activeNumberTweens.set(el, requestAnimationFrame(step));
    } else {
      runtime.activeNumberTweens.delete(el);
      el.textContent = formatter(endVal);
    }
  };
  runtime.activeNumberTweens.set(el, requestAnimationFrame(step));
}

export function markRestoredPaths(paths) {
  if (!Array.isArray(paths) || !paths.length) return;
  paths.forEach((p) => {
    if (!p) return;
    state.recentlyRestoredPaths.add(p);
    setTimeout(() => {
      state.recentlyRestoredPaths.delete(p);
    }, 8000);
  });
}

export function applyRestoredRowHighlight(rootEl) {
  if (
    !rootEl ||
    typeof rootEl.querySelectorAll !== "function" ||
    !state.recentlyRestoredPaths.size ||
    prefersReducedMotion()
  ) {
    return;
  }
  rootEl.querySelectorAll("[data-item-path]").forEach((el) => {
    const p = el.getAttribute("data-item-path");
    if (p && state.recentlyRestoredPaths.has(p)) {
      state.recentlyRestoredPaths.delete(p);
      el.classList.remove("row-restored-enter");
      void el.offsetWidth;
      el.classList.add("row-restored-enter");
    }
  });
}

export function getTimeGreeting() {
  const h = new Date().getHours();
  if (h < 11) return tr("早上好", "Good morning");
  if (h < 14) return tr("中午好", "Good afternoon");
  if (h < 18) return tr("下午好", "Good afternoon");
  return tr("晚上好", "Good evening");
}

export function animateCountUp(el, targetBytes, durationMs = 640) {
  if (!el) return;
  const total = Math.max(0, Number(targetBytes) || 0);
  if (prefersReducedMotion() || total <= 0 || typeof requestAnimationFrame !== "function") {
    el.textContent = formatSize(total);
    return;
  }
  const start = performance.now();
  function frame(now) {
    if (!el.isConnected) return;
    const progress = Math.min(1, (now - start) / durationMs);
    const eased = 1 - Math.pow(1 - progress, 3);
    el.textContent = formatSize(total * eased);
    if (progress < 1) {
      requestAnimationFrame(frame);
    } else {
      el.textContent = formatSize(total);
    }
  }
  requestAnimationFrame(frame);
}

export async function animateRemovedRows(paths) {
  if (!paths || !paths.length || prefersReducedMotion()) return;
  const targetSet = new Set(paths);
  const matched = [...document.querySelectorAll("[data-item-path]")].filter((el) =>
    targetSet.has(el.getAttribute("data-item-path"))
  );
  if (!matched.length) return;
  matched.forEach((el) => {
    el.style.maxHeight = `${Math.max(48, el.scrollHeight)}px`;
    void el.offsetHeight;
    el.classList.add("is-removing");
  });
  await sleep(250);
}

export function showToast(msg, opts = {}) {
  const box = document.getElementById("toast-container");
  if (!box) return;
  while (box.children.length >= 2) {
    box.firstElementChild.remove();
  }

  const durationMs = Math.max(1500, Number(opts.durationMs) || 3500);
  const hasAction = Boolean(opts.actionLabel && typeof opts.onAction === "function");
  const t = document.createElement("div");
  t.className = hasAction ? "toast toast-actionable" : "toast";

  let timer = null;
  let dismissed = false;
  let remainingMs = durationMs;
  let armedAt = Date.now();

  function dismiss() {
    if (dismissed) return;
    dismissed = true;
    if (timer) clearTimeout(timer);
    if (prefersReducedMotion()) {
      t.remove();
      return;
    }
    t.classList.add("is-leaving");
    setTimeout(() => t.remove(), 220);
  }

  function armTimer() {
    if (timer) clearTimeout(timer);
    if (dismissed) return;
    armedAt = Date.now();
    timer = setTimeout(dismiss, Math.max(250, remainingMs));
  }

  if (hasAction) {
    const span = document.createElement("span");
    span.className = "toast-msg";
    span.textContent = msg;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "toast-action-btn";
    btn.textContent = String(opts.actionLabel);
    btn.onclick = async () => {
      if (btn.disabled) return;
      btn.disabled = true;
      if (timer) clearTimeout(timer);
      btn.innerHTML = `<span class="btn-spinner"></span> ${tr("还原中...", "Restoring...")}`;
      try {
        await opts.onAction();
      } finally {
        dismiss();
      }
    };
    const bar = document.createElement("div");
    bar.className = "toast-countdown";
    if (!prefersReducedMotion()) {
      bar.style.animationDuration = `${durationMs}ms`;
    }
    t.appendChild(span);
    t.appendChild(btn);
    t.appendChild(bar);
    t.addEventListener("mouseenter", () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
        remainingMs = Math.max(250, remainingMs - (Date.now() - armedAt));
      }
    });
    t.addEventListener("mouseleave", armTimer);
  } else {
    t.textContent = msg;
  }

  box.appendChild(t);
  armTimer();
}

export function openModal(title, bodyHtml, footerHtml = "", cardClass = "", opts = {}) {
  if (appHooks.closeContextMenu) appHooks.closeContextMenu();
  closeSpaceDirMenus();
  closeBentoInfoPopovers();
  const backdrop = document.getElementById("modal-backdrop");
  if (runtime.modalCloseTimer !== null) {
    clearTimeout(runtime.modalCloseTimer);
    runtime.modalCloseTimer = null;
  }
  runtime.pendingModalClose = null;
  if (backdrop) {
    backdrop.classList.remove("is-closing");
    if (backdrop.classList.contains("hidden")) {
      runtime.lastFocusedBeforeModal = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
  }
  runtime.activeModalOnClose = typeof opts.onClose === "function" ? opts.onClose : null;
  runtime.modalParentRestorer = typeof opts.restoreParent === "function" ? opts.restoreParent : null;
  state.chatModalOpen = cardClass === "modal-chat";
  const card = document.getElementById("modal-card");
  card.className = cardClass ? `modal-card ${cardClass}` : "modal-card";
  card.setAttribute("tabindex", "-1");
  document.getElementById("modal-title").textContent = title;
  document.getElementById("modal-body").innerHTML = bodyHtml;
  document.getElementById("modal-footer").innerHTML = footerHtml;
  if (backdrop) backdrop.classList.remove("hidden");
  const closeBtn = document.getElementById("modal-close");
  if (closeBtn && typeof closeBtn.focus === "function") {
    try {
      closeBtn.focus({ preventScroll: true });
    } catch {}
  } else if (card && typeof card.focus === "function") {
    try {
      card.focus({ preventScroll: true });
    } catch {}
  }
}

export function closeModal(opts = {}) {
  if (isTrashInProgress() && !opts.force) return;
  state.chatModalOpen = false;
  state.devModalOpen = false;
  state.aiModelsModalOpen = false;
  const backdrop = document.getElementById("modal-backdrop");
  if (!runtime.pendingModalClose) {
    runtime.pendingModalClose = {
      onClose: runtime.activeModalOnClose,
      parent: runtime.modalParentRestorer,
      skipOnClose: Boolean(opts.skipOnClose),
      skipRestoreParent: Boolean(opts.skipRestoreParent),
    };
    runtime.activeModalOnClose = null;
    runtime.modalParentRestorer = null;
  } else {
    if (opts.skipOnClose) runtime.pendingModalClose.skipOnClose = true;
    if (opts.skipRestoreParent) runtime.pendingModalClose.skipRestoreParent = true;
  }

  if (runtime.modalCloseTimer !== null) {
    clearTimeout(runtime.modalCloseTimer);
    runtime.modalCloseTimer = null;
  }

  const finalize = () => {
    const cbState = runtime.pendingModalClose || {};
    runtime.pendingModalClose = null;
    if (backdrop) {
      backdrop.classList.remove("is-closing");
      backdrop.classList.add("hidden");
    }
    if (!cbState.skipOnClose && typeof cbState.onClose === "function") {
      Promise.resolve().then(() => cbState.onClose());
    }
    if (!cbState.skipRestoreParent && typeof cbState.parent === "function") {
      Promise.resolve().then(() => cbState.parent());
      return;
    }
    if (runtime.lastFocusedBeforeModal && typeof runtime.lastFocusedBeforeModal.focus === "function") {
      const prev = runtime.lastFocusedBeforeModal;
      runtime.lastFocusedBeforeModal = null;
      try {
        prev.focus();
      } catch {}
    } else {
      runtime.lastFocusedBeforeModal = null;
    }
  };

  const instant = Boolean(
    opts.immediate ||
    prefersReducedMotion() ||
    !backdrop ||
    backdrop.classList.contains("hidden") ||
    (runtime.pendingModalClose && !runtime.pendingModalClose.skipRestoreParent && typeof runtime.pendingModalClose.parent === "function")
  );
  if (instant) {
    finalize();
    return;
  }

  backdrop.classList.add("is-closing");
  runtime.modalCloseTimer = setTimeout(() => {
    runtime.modalCloseTimer = null;
    finalize();
  }, 130);
}

export function formatSize(bytes) {
  let val = Math.max(0, Number(bytes) || 0);
  const units = ["B", "KB", "MB", "GB", "TB"];
  for (let i = 0; i < units.length; i++) {
    if (val < 1024 || i === units.length - 1) {
      return i === 0 ? `${Math.round(val)} B` : `${val.toFixed(2)} ${units[i]}`;
    }
    val /= 1024;
  }
  return `${bytes} B`;
}

export function formatFriendlyTime(iso) {
  if (!iso) return "-";
  const s = String(iso);
  const m = s.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/);
  if (m) return `${m[1]} ${m[2]}`;
  return s;
}

export function formatPathBreadcrumb(fullPath) {
  const raw = String(fullPath || "");
  const home = (state.overview && state.overview.machine && state.overview.machine.home_dir) || "";
  let rel = raw;
  if (home && raw.startsWith(home)) {
    rel = raw.slice(home.length).replace(/^\/+/, "");
  } else {
    const m = raw.match(/^\/Users\/[^/]+\/(.+)$/);
    if (m) rel = m[1];
  }
  if (!rel) return tr("主目录", "Home");

  const parts = rel.split("/").filter(Boolean);
  const folderMap = getCurrentLang() === "en"
    ? {
        Downloads: "Downloads",
        Desktop: "Desktop",
        Documents: "Documents",
        Movies: "Movies",
        Pictures: "Pictures",
        Music: "Music",
        Library: "Library",
        Caches: "Caches",
        Logs: "Logs",
        "Application Support": "Application Support",
        Containers: "Containers",
        "Group Containers": "Group Containers",
        Preferences: "Preferences",
      }
    : {
        Downloads: "下载",
        Desktop: "桌面",
        Documents: "文稿",
        Movies: "影片",
        Pictures: "图片",
        Music: "音乐",
        Library: "资源库",
        Caches: "应用缓存",
        Logs: "运行日志",
        "Application Support": "应用数据",
        Containers: "应用沙盒",
        "Group Containers": "共享数据",
        Preferences: "偏好配置",
      };

  const mapped = [];
  for (let i = 0; i < parts.length; i++) {
    if (i === 0 && parts[0] === "Library" && parts.length > 1 && folderMap[parts[1]]) {
      continue;
    }
    mapped.push(folderMap[parts[i]] || parts[i]);
  }
  if (mapped.length > 4) {
    return `${mapped[0]} › ${mapped[1]} › … › ${mapped[mapped.length - 1]}`;
  }
  return mapped.join(" › ");
}

export function joinExplain(primary, secondary) {
  const a = String(primary || "").trim().replace(/[。；;·\s]+$/u, "");
  const b = String(secondary || "").trim();
  if (a && b) return `${a}${tr("；", "; ")}${b}`;
  return a || b;
}

export function beginScanToken() {
  if (state.activeScan) {
    const prevScanId = state.activeScan.scanId;
    void cancelActiveScan(true, prevScanId).catch(() => {});
  }
  runtime.scanSeqCounter += 1;
  const controller = new AbortController();
  const token = {
    controller,
    seq: runtime.scanSeqCounter,
    scanId: `scan_${runtime.scanSeqCounter}`,
    epoch: state.viewEpoch,
    view: state.view,
  };
  state.activeScan = token;
  return token;
}

export function isCurrentScan(token) {
  return Boolean(
    token &&
      state.activeScan &&
      state.activeScan.seq === token.seq &&
      token.epoch === state.viewEpoch &&
      token.view === state.view
  );
}

export function clearScanProgressTimer() {
  if (runtime.activeScanProgressTimer !== null) {
    clearInterval(runtime.activeScanProgressTimer);
    runtime.activeScanProgressTimer = null;
  }
  if (runtime.activeScanProgressPollTimer !== null) {
    clearInterval(runtime.activeScanProgressPollTimer);
    runtime.activeScanProgressPollTimer = null;
  }
}

export function finishScanToken(token) {
  if (isCurrentScan(token)) {
    state.activeScan = null;
    clearScanProgressTimer();
  }
}

export async function cancelActiveScan(notifyServer = true, onlyScanId = null) {
  if (onlyScanId) {
    if (state.activeScan && state.activeScan.scanId === onlyScanId) {
      clearScanProgressTimer();
      try {
        state.activeScan.controller.abort();
      } catch (_err) {
        // Ignore abort error
      }
      state.activeScan = null;
    }
    if (notifyServer) {
      await api.cancelScan(onlyScanId);
    }
    return;
  }
  clearScanProgressTimer();
  const cancelledScanId = state.activeScan ? state.activeScan.scanId : null;
  if (state.activeScan) {
    try {
      state.activeScan.controller.abort();
    } catch (_err) {
      // Ignore abort error
    }
    state.activeScan = null;
  }
  const cancelledChatScanId = state.chatScanId;
  if (state.chatScanController) {
    try {
      state.chatScanController.abort();
    } catch (_err) {
      // Ignore abort error
    }
    state.chatScanController = null;
    state.chatScanId = null;
    state.chatLoading = false;
  }
  const cancelledDevScanId = state.devScanId;
  if (state.devScanController) {
    try {
      state.devScanController.abort();
    } catch (_err) {
      // Ignore abort error
    }
    state.devScanController = null;
    state.devScanId = null;
    state.devArtifactsLoading = false;
  }
  const cancelledAiScanId = state.aiModelsScanId;
  if (state.aiModelsScanController) {
    try {
      state.aiModelsScanController.abort();
    } catch (_err) {
      // Ignore abort error
    }
    state.aiModelsScanController = null;
    state.aiModelsScanId = null;
    state.aiModelsLoading = false;
  }
  state.cleanupScanning = false;
  if (notifyServer) {
    if (cancelledScanId) {
      await api.cancelScan(cancelledScanId);
    }
    if (cancelledChatScanId && cancelledChatScanId !== cancelledScanId) {
      await api.cancelScan(cancelledChatScanId);
    }
    if (cancelledDevScanId && cancelledDevScanId !== cancelledScanId) {
      await api.cancelScan(cancelledDevScanId);
    }
    if (cancelledAiScanId && cancelledAiScanId !== cancelledScanId) {
      await api.cancelScan(cancelledAiScanId);
    }
  }
}

export function renderActionDock(innerHtml) {
  const slot = document.getElementById("action-dock-slot");
  const container = document.getElementById("view-container");
  if (!innerHtml) {
    slot.innerHTML = "";
    slot.classList.add("hidden");
    container.classList.remove("has-dock");
    return;
  }
  slot.innerHTML = `<div class="action-dock">${innerHtml}</div>`;
  slot.classList.remove("hidden");
  container.classList.add("has-dock");
}

export function renderFdaBanner(show, reasonText = "") {
  const slot = document.getElementById("fda-banner-slot");
  const dismissed = localStorage.getItem("klear_fda_dismissed") === "1";
  if (!show || dismissed) {
    slot.innerHTML = "";
    slot.classList.add("hidden");
    return;
  }
  slot.innerHTML = `
    <div class="banner banner-info">
      <div style="display:flex; align-items:center; gap:10px; min-width:0;">
        <span class="status-dot dot-blue"></span>
        <div style="min-width:0;">
          <strong>${tr("建议开启「完全磁盘访问权限」", "Full Disk Access Recommended")}</strong>
          <span class="muted"> — ${escapeHtml(reasonText || tr("开启后可完整扫描应用数据与受保护文件夹的真实占用。", "Granting access lets Klear read Trash and sandboxed container sizes accurately."))}</span>
        </div>
      </div>
      <div style="display:flex; gap:8px; flex-shrink:0;">
        <button class="btn btn-primary btn-sm" id="btn-open-fda">${icons.settings} ${tr("前往系统设置授权", "Open System Settings")}</button>
        <button class="btn btn-ghost btn-sm" id="btn-dismiss-fda">${tr("不再提示", "Dismiss")}</button>
      </div>
    </div>
  `;
  slot.classList.remove("hidden");
  document.getElementById("btn-open-fda").onclick = async () => {
    try {
      await api.openFdaSettings();
      showToast(tr("已打开系统设置「完全磁盘访问权限」，请勾选 Klear 并重启 Klear 使权限生效", "Opened Full Disk Access settings — enable Klear and restart the app."));
    } catch (err) {
      showToast(err.message);
    }
  };
  document.getElementById("btn-dismiss-fda").onclick = () => {
    localStorage.setItem("klear_fda_dismissed", "1");
    renderFdaBanner(false);
  };
}

export function syncViewAtmosphere(view) {
  const mapped = view === "leftovers" || view === "apps" ? "apps" : view;
  if (mapped) {
    document.documentElement.setAttribute("data-view", mapped);
  }
}

export function setSidebarCollapsed(collapsed) {
  const next = Boolean(collapsed);
  state.isSidebarCollapsed = next;
  const shell = typeof document.querySelector === "function" ? document.querySelector(".app-shell") : null;
  if (shell) shell.classList.toggle("is-sidebar-collapsed", next);
}

export function renderEmblemHtml(key) {
  if (emblems && typeof emblems.render === "function") {
    return emblems.render(key, state.availableEmblemPngs);
  }
  return (emblems && emblems[key]) || icons.sparkleHero;
}

export function bindEmblemFallbacks(rootEl) {
  if (!rootEl || typeof rootEl.querySelectorAll !== "function") return;
  rootEl.querySelectorAll(".emblem-png-img").forEach((img) => {
    if (img.dataset.boundFallback) return;
    img.dataset.boundFallback = "1";
    img.addEventListener("error", () => {
      const wrap = img.closest(".emblem-png-wrap");
      const key = wrap && wrap.getAttribute("data-emblem-key");
      const parent = wrap && wrap.parentElement;
      if (parent && key && emblems && emblems[key]) {
        state.availableEmblemPngs.delete(key);
        parent.innerHTML = emblems[key];
      }
    });
  });
}

export function renderImmersiveStageHtml({
  emblemKey = "overview",
  stageClass = "",
  greetingHtml = "",
  title = "",
  desc = "",
  features = [],
  extraHtml = "",
  ctaId = "",
  ctaLabel = tr("扫描", "Scan"),
  ctaAria = "",
  ctaSubLabel = "",
  footnoteHtml = "",
}) {
  const emblemSvg = renderEmblemHtml(emblemKey);
  const featHtml = (features || [])
    .map(
      (f) => `
      <div class="stage-feat-item">
        <span class="stage-feat-icon">${f.icon || icons.shield}</span>
        <span>${f.html || escapeHtml(f.text || "")}</span>
      </div>
    `
    )
    .join("");
  const safeAria = escapeHtml(ctaAria || `${title} ${ctaLabel}`);
  const extraCls = stageClass ? ` ${escapeHtml(stageClass)}` : "";
  return `
    <div class="immersive-stage${extraCls}">
      <div class="stage-grid">
        <div class="stage-emblem-col">
          <div class="emblem-3d-wrap">
            <div class="emblem-3d-tilt">${emblemSvg}</div>
          </div>
        </div>
        <div class="stage-copy-col">
          ${greetingHtml}
          <div class="stage-title">${escapeHtml(title)}</div>
          <p class="stage-desc">${escapeHtml(desc)}</p>
          ${featHtml ? `<div class="stage-features">${featHtml}</div>` : ""}
        </div>
      </div>
      ${extraHtml ? `<div class="stage-extra-slot">${extraHtml}</div>` : ""}
      ${
        ctaId
          ? `<div class="stage-cta-row">
               <button type="button" class="orb-cta-btn" id="${escapeHtml(ctaId)}" aria-label="${safeAria}">
                 <span>${escapeHtml(ctaLabel)}</span>
               </button>
               ${ctaSubLabel ? `<span class="orb-cta-caption">${escapeHtml(ctaSubLabel)}</span>` : ""}
             </div>`
          : ""
      }
      ${footnoteHtml ? `<div class="hero-footnote tabular" style="margin-top:0;">${footnoteHtml}</div>` : ""}
    </div>
  `;
}

export function bindStageParallax(rootEl) {
  if (!rootEl) return;
  bindEmblemFallbacks(rootEl);
  if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const stage = rootEl.querySelector(".immersive-stage");
  const tilt = stage ? stage.querySelector(".emblem-3d-tilt") : null;
  if (!stage || !tilt) return;

  let rafPending = false;
  let nextRx = 0;
  let nextRy = 0;

  stage.onmousemove = (ev) => {
    const rect = stage.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const nx = (ev.clientX - rect.left) / rect.width - 0.5;
    const ny = (ev.clientY - rect.top) / rect.height - 0.5;
    nextRy = Math.max(-8, Math.min(8, nx * 14));
    nextRx = Math.max(-8, Math.min(8, -ny * 14));
    if (!rafPending && typeof requestAnimationFrame === "function") {
      rafPending = true;
      requestAnimationFrame(() => {
        rafPending = false;
        tilt.style.setProperty("--rx", `${nextRx.toFixed(2)}deg`);
        tilt.style.setProperty("--ry", `${nextRy.toFixed(2)}deg`);
      });
    }
  };
  stage.onmouseleave = () => {
    tilt.style.setProperty("--rx", "0deg");
    tilt.style.setProperty("--ry", "0deg");
  };
}

export function syncOverviewIdleLock() {
  const container = document.getElementById("view-container");
  if (!container) return;
  const isIdle = state.view === "overview" && state.smartScanState === "idle";
  const fdaSlot = document.getElementById("fda-banner-slot");
  const hasFdaBanner = Boolean(fdaSlot && !fdaSlot.classList.contains("hidden") && fdaSlot.innerHTML.trim());
  container.classList.toggle("is-overview-idle", isIdle);
  container.classList.toggle("has-expanded-details", Boolean(isIdle && (state.healthDetailsOpen || hasFdaBanner)));
}

export function renderScanningOrb(title, subtitle, onCancel, targetEl = null, opts = {}) {
  clearScanProgressTimer();
  const container = targetEl || document.getElementById("view-container");
  const emblemKey =
    (opts && opts.emblemKey) ||
    (state.view === "leftovers" ? "apps" : state.view || "overview");
  const emblemHtml = renderEmblemHtml(emblemKey);
  const stages = Array.isArray(opts.stages) && opts.stages.length
    ? opts.stages
    : [tr("正在安全读取目录元数据", "Reading folder metadata safely"), tr("正在校验只读保护边界", "Verifying safety protection rules"), tr("正在整理视图数据", "Organizing scan results")];
  let stageIdx = 0;
  const startedAt = Date.now();
  container.innerHTML = `
    <div class="immersive-stage scan-stage-active">
      <div class="scan-emblem-stage">
        <div class="scan-orb-ripple"></div>
        <div class="scan-orb-ripple is-delay"></div>
        <div class="scan-aura-orbit"></div>
        <div class="emblem-3d-wrap">${emblemHtml}</div>
      </div>
      <div class="scan-stage-copy">
        <div class="scan-stage-title">${escapeHtml(title)}</div>
        <div class="scan-stage-desc">${escapeHtml(subtitle)}</div>
        <div class="scan-live-meta" id="scan-live-meta">
          <span id="scan-stage-text">${escapeHtml(stages[0])}</span>
          <span class="scan-meta-sep" aria-hidden="true">·</span>
          <span class="tabular" id="scan-elapsed-text">${tr("已耗时 0s", "Elapsed 0s")}</span>
        </div>
      </div>
      ${
        onCancel
          ? `<div class="stage-cta-row">
               <button type="button" class="orb-cta-btn is-stop" id="btn-stop-scan" aria-label="${tr("停止扫描", "Stop Scan")}">
                 <span>${tr("停止", "Stop")}</span>
               </button>
             </div>`
          : ""
      }
    </div>
  `;
  bindEmblemFallbacks(container);
  const stopBtn = document.getElementById("btn-stop-scan");
  if (stopBtn && onCancel) {
    stopBtn.onclick = () => {
      clearScanProgressTimer();
      onCancel();
    };
  }
  const scanId = opts && opts.scanId ? String(opts.scanId) : "";
  let hasLiveServerProgress = false;
  let pollInFlight = false;
  runtime.activeScanProgressTimer = setInterval(() => {
    const stageEl = document.getElementById("scan-stage-text");
    const elapsedEl = document.getElementById("scan-elapsed-text");
    if (!stageEl || !elapsedEl) {
      clearScanProgressTimer();
      return;
    }
    const sec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
    elapsedEl.textContent = tr(`已耗时 ${sec}s`, `Elapsed ${sec}s`);
    if (!hasLiveServerProgress) {
      const nextIdx = Math.min(stages.length - 1, Math.floor(sec / 2)) % stages.length;
      if (nextIdx !== stageIdx) {
        stageIdx = nextIdx;
        stageEl.textContent = stages[stageIdx];
      }
    }
  }, 500);

  if (scanId && typeof api.getScanProgress === "function") {
    const pollProgress = async () => {
      if (pollInFlight) return;
      const stageEl = document.getElementById("scan-stage-text");
      if (!stageEl || !state.activeScan || state.activeScan.scanId !== scanId) {
        if (runtime.activeScanProgressPollTimer !== null) {
          clearInterval(runtime.activeScanProgressPollTimer);
          runtime.activeScanProgressPollTimer = null;
        }
        return;
      }
      pollInFlight = true;
      try {
        const p = await api.getScanProgress(scanId, state.activeScan.controller.signal);
        const curStageEl = document.getElementById("scan-stage-text");
        if (!curStageEl || !state.activeScan || state.activeScan.scanId !== scanId) return;
        if (p && p.found && (p.phase || Number(p.files_scanned) > 0)) {
          hasLiveServerProgress = true;
          const phaseTxt = localizeDynamicText(p.phase || stages[0]);
          const itemTxt = p.current_item ? `${tr("：", ": ")}${p.current_item}` : "";
          const countTxt =
            Number(p.files_scanned) > 0
              ? tr(
                  `（已扫 ${Number(p.files_scanned).toLocaleString()} 项${Number(p.bytes_scanned) > 0 ? ` · ${p.bytes_human || formatSize(p.bytes_scanned)}` : ""}）`,
                  ` (${Number(p.files_scanned).toLocaleString()} items${Number(p.bytes_scanned) > 0 ? ` · ${p.bytes_human || formatSize(p.bytes_scanned)}` : ""})`
                )
              : "";
          curStageEl.textContent = `${phaseTxt}${itemTxt}${countTxt}`;
        }
        if (p && p.found === true && p.done === true && runtime.activeScanProgressPollTimer !== null) {
          clearInterval(runtime.activeScanProgressPollTimer);
          runtime.activeScanProgressPollTimer = null;
        }
      } catch (_err) {
        // Ignore transient poll errors
      } finally {
        pollInFlight = false;
      }
    };
    runtime.activeScanProgressPollTimer = setInterval(pollProgress, 350);
  }
}

export function startModalProgressPoll(scanId, statusElId, signal, isActiveFn) {
  if (!scanId || typeof api.getScanProgress !== "function") {
    return () => {};
  }
  let stopped = false;
  let inFlight = false;
  let timer = null;
  const stop = () => {
    stopped = true;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };
  const poll = async () => {
    if (stopped || inFlight) return;
    if (typeof isActiveFn === "function" && !isActiveFn()) {
      stop();
      return;
    }
    const el = document.getElementById(statusElId);
    if (!el) return;
    inFlight = true;
    try {
      const p = await api.getScanProgress(scanId, signal);
      if (stopped || (typeof isActiveFn === "function" && !isActiveFn())) {
        stop();
        return;
      }
      const curEl = document.getElementById(statusElId);
      if (curEl && p && p.found && (p.phase || Number(p.files_scanned) > 0)) {
        const phaseTxt = localizeDynamicText(p.phase || "");
        const itemTxt = p.current_item ? `${tr("：", ": ")}${formatPathBreadcrumb(p.current_item)}` : "";
        const countTxt =
          Number(p.files_scanned) > 0
            ? tr(
                `（已发现 ${Number(p.files_scanned).toLocaleString()} 项${Number(p.bytes_scanned) > 0 ? ` · ${p.bytes_human || formatSize(p.bytes_scanned)}` : ""}）`,
                ` (${Number(p.files_scanned).toLocaleString()} found${Number(p.bytes_scanned) > 0 ? ` · ${p.bytes_human || formatSize(p.bytes_scanned)}` : ""})`
              )
            : "";
        curEl.textContent = `${phaseTxt}${itemTxt}${countTxt}`;
      }
      if (p && p.found === true && p.done === true) {
        stop();
      }
    } catch (_err) {
      // Ignore transient poll errors
    } finally {
      inFlight = false;
    }
  };
  timer = setInterval(poll, 350);
  if (timer && typeof timer.unref === "function") {
    timer.unref();
  }
  void poll();
  return stop;
}

export function renderSkeletonCards(
  targetEl,
  { title, subtitle = "", count = 3, variant = "cleanup", onCancel = null } = {}
) {
  const container = targetEl || document.getElementById("view-container");
  if (!container) return;

  const statusBarHtml = title
    ? `
      <div class="skeleton-status-bar">
        <div style="display:flex; align-items:center; gap:10px; min-width:0;">
          <span class="btn-spinner" style="border-color:rgba(10,132,255,0.22); border-top-color:var(--accent);"></span>
          <div style="min-width:0;">
            <div style="font-size:13.5px; font-weight:660;">${escapeHtml(title)}</div>
            ${subtitle ? `<div class="muted">${escapeHtml(subtitle)}</div>` : ""}
          </div>
        </div>
        ${
          onCancel
            ? `<button class="btn btn-sm" id="btn-stop-scan">${icons.stop} ${tr("停止扫描", "Stop Scan")}</button>`
            : ""
        }
      </div>
    `
    : "";

  let cardsHtml = "";
  if (variant === "network") {
    cardsHtml = `
      <div class="skeleton-card">
        <div class="skeleton-row" style="justify-content:space-between;">
          <div style="display:flex; flex-direction:column; gap:7px; flex:1;">
            <div class="skeleton-line lg" style="width:36%;"></div>
            <div class="skeleton-line sm" style="width:58%;"></div>
          </div>
          <div class="skeleton-pill" style="width:112px; height:32px; border-radius:9px;"></div>
        </div>
        <div class="skeleton-grid-4">
          ${Array.from({ length: 4 }, () => `
            <div class="skeleton-card" style="padding:11px 12px; background:var(--bg-card-alt); box-shadow:none; gap:8px;">
              <div class="skeleton-line" style="width:62%;"></div>
              <div class="skeleton-line sm" style="width:84%;"></div>
            </div>
          `).join("")}
        </div>
      </div>
      <div class="skeleton-card" style="padding:12px 16px;">
        <div class="skeleton-row" style="justify-content:space-between;">
          <div style="display:flex; align-items:center; gap:8px; flex:1;">
            <div class="skeleton-line" style="width:110px;"></div>
            <div class="skeleton-pill"></div>
            <div class="skeleton-pill"></div>
          </div>
          <div class="skeleton-pill" style="width:104px;"></div>
        </div>
      </div>
      <div class="skeleton-grid-2">
        ${Array.from({ length: 2 }, () => `
          <div class="skeleton-card">
            <div class="skeleton-line lg" style="width:44%;"></div>
            <div class="skeleton-line sm" style="width:76%;"></div>
            <div class="skeleton-line sm" style="width:52%;"></div>
          </div>
        `).join("")}
      </div>
    `;
  } else {
    const widths = [
      ["38%", "68%"],
      ["46%", "62%"],
      ["34%", "74%"],
    ];
    cardsHtml = Array.from({ length: Math.max(1, count) }, (_, i) => {
      const [w1, w2] = widths[i % widths.length];
      return `
        <div class="skeleton-card">
          <div class="skeleton-row" style="justify-content:space-between;">
            <div style="display:flex; align-items:center; gap:12px; flex:1; min-width:0;">
              <div class="skeleton-box"></div>
              <div style="flex:1; display:flex; flex-direction:column; gap:8px; min-width:0;">
                <div class="skeleton-line lg" style="width:${w1};"></div>
                <div class="skeleton-line sm" style="width:${w2};"></div>
              </div>
            </div>
            <div class="skeleton-pill"></div>
          </div>
        </div>
      `;
    }).join("");
  }

  container.innerHTML = `<div class="skeleton-stack">${statusBarHtml}${cardsHtml}</div>`;
  const stopBtn = document.getElementById("btn-stop-scan");
  if (stopBtn && onCancel) {
    stopBtn.onclick = onCancel;
  }
}

export function renderCompletionSummary({ reclaimedBytes, count, onBackHome }) {
  renderActionDock("");
  const o = state.overview;
  const protectedClients =
    o && o.network_summary && o.network_summary.detected_clients_names.length
      ? o.network_summary.detected_clients_names.join(", ")
      : tr("全部代理与浏览器登录数据", "all proxy configs & browser logins");
  const container = document.getElementById("view-container");
  container.innerHTML = `
    <div class="smart-hero">
      <div class="hero-orb is-green">${icons.checkAnimated}</div>
      <div class="hero-title">${tr("安全清理完成！", "Cleanup Complete!")}</div>
      <div class="complete-amount" id="complete-amount-num">0 B</div>
      <p class="hero-desc">
        ${tr(`已将 <strong>${count}</strong> 项安全移入 macOS 废纸篓（随时可在访达中还原）。`, `Moved <strong>${count}</strong> items safely to macOS Trash (restorable anytime in Finder).`)}<br/>
        ${tr(`已全程保护 <strong>${escapeHtml(protectedClients)}</strong>、个人文稿及系统核心文件。`, `Protected <strong>${escapeHtml(protectedClients)}</strong>, personal documents, and system files.`)}
      </p>
      <div style="display:flex; gap:10px; flex-wrap:wrap; justify-content:center; margin-top:6px;">
        <button class="btn btn-primary" id="btn-open-trash-finder">${icons.trashOpen} ${tr("在访达中打开废纸篓", "Open Trash in Finder")}</button>
        <button class="btn" id="btn-complete-home">${icons.home} ${tr("返回智能体检", "Back to Smart Scan")}</button>
      </div>
    </div>
  `;
  animateCountUp(document.getElementById("complete-amount-num"), reclaimedBytes);
  document.getElementById("btn-open-trash-finder").onclick = async () => {
    try {
      const res = await api.openTrash();
      showToast(res.message || tr("已在访达中打开废纸篓", "Trash opened in Finder"));
    } catch (err) {
      showToast(err.message);
    }
  };
  document.getElementById("btn-complete-home").onclick = onBackHome;
}


export function invalidateAfterDataMutation({
  invalidateCleanup = false,
  invalidateOverview = true,
  invalidateSpace = false,
  invalidateDuplicates = false,
  invalidateApps = false,
  invalidateLeftovers = false,
  invalidateLaunchAgents = false,
  invalidateDevArtifacts = false,
  invalidateAiModels = false,
} = {}) {
  if (invalidateOverview) {
    state.overview = null;
  }
  state.smartCleanupData = null;
  if (state.smartScanState === "ready") {
    state.smartScanState = "idle";
  }
  if (invalidateCleanup) {
    state.cleanupData = null;
  }
  if (invalidateSpace) {
    state.spaceData = null;
    state.spaceSelected.clear();
    if (state.spaceScanCache && typeof state.spaceScanCache.clear === "function") {
      state.spaceScanCache.clear();
    }
  }
  if (invalidateDuplicates) {
    state.dupData = null;
    state.simData = null;
    state.dupSelected.clear();
    state.simSelected.clear();
  }
  if (invalidateApps) {
    state.appsData = null;
    state.appUninstallSelected.clear();
  }
  if (invalidateLeftovers) {
    state.leftoverData = null;
    state.leftoverSelected.clear();
  }
  if (invalidateLaunchAgents) {
    state.launchAgentsData = null;
    state.launchAgentsSelected.clear();
  }
  if (invalidateDevArtifacts) {
    state.devArtifactsData = null;
    state.devArtifactsSelected.clear();
  }
  if (invalidateAiModels) {
    state.aiModelsData = null;
    state.aiModelsSelected.clear();
  }
}

// ==================== 1. SMART SCAN OVERVIEW ====================

export async function copyPlainText(text) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (_err) {
      // Fallback below
    }
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return Boolean(ok);
  } catch (_err) {
    return false;
  }
}


export function closeBentoInfoPopovers() {
  document.querySelectorAll(".bento-info-popover.is-open").forEach((el) => el.classList.remove("is-open"));
  document.querySelectorAll(".smart-bento-card.has-open-popover").forEach((el) => el.classList.remove("has-open-popover"));
}

export function closeSpaceDirMenus() {
  document.querySelectorAll(".space-dir-popover").forEach((el) => el.classList.add("hidden"));
  document.querySelectorAll(".has-open-popover").forEach((el) => {
    if (el.querySelector && el.querySelector(".space-dir-popover")) {
      el.classList.remove("has-open-popover");
    }
  });
  document.querySelectorAll("#btn-space-dir-menu").forEach((btn) => btn.setAttribute("aria-expanded", "false"));
}

export function bindShiftRangeSelect(rootEl, selector, onApplyCheck) {
  if (!rootEl || typeof rootEl.querySelectorAll !== "function") return;
  let lastIdx = -1;
  const boxes = [...rootEl.querySelectorAll(selector)];
  boxes.forEach((cb, idx) => {
    cb.addEventListener("click", (e) => {
      if (e && e.shiftKey && lastIdx >= 0 && lastIdx !== idx) {
        const lo = Math.min(lastIdx, idx);
        const hi = Math.max(lastIdx, idx);
        const targetChecked = Boolean(cb.checked);
        for (let k = lo; k <= hi; k += 1) {
          const box = boxes[k];
          if (!box || box.disabled || k === idx) continue;
          box.checked = targetChecked;
          if (typeof onApplyCheck === "function") {
            const ok = onApplyCheck(box, k, targetChecked);
            if (ok === false) {
              box.checked = !targetChecked;
            }
          }
        }
      }
      lastIdx = idx;
    });
  });
}

export function enhanceSearchClearButton(inputEl) {
  if (!inputEl || typeof document === "undefined" || typeof document.createElement !== "function") return;
  let clearBtn = null;
  if (inputEl.dataset && inputEl.dataset.hasClearBtn === "1") {
    const parent = inputEl.parentElement;
    clearBtn = parent && typeof parent.querySelector === "function" ? parent.querySelector(".search-clear-btn") : null;
    if (clearBtn) {
      clearBtn.classList.toggle("is-visible", Boolean(inputEl.value));
    }
    return;
  }
  const parent = inputEl.parentElement;
  if (!parent || typeof parent.insertBefore !== "function") return;
  const wrap = document.createElement("div");
  wrap.className = "search-input-wrap";
  for (const cls of ["cleanup-search-input", "large-search-input"]) {
    if (inputEl.classList && inputEl.classList.contains(cls)) {
      wrap.classList.add(cls);
      inputEl.classList.remove(cls);
    }
  }
  if (inputEl.style && inputEl.style.width) {
    wrap.style.width = inputEl.style.width;
    inputEl.style.width = "100%";
  }
  if (inputEl.style && inputEl.style.maxWidth) {
    wrap.style.maxWidth = inputEl.style.maxWidth;
    inputEl.style.maxWidth = "100%";
  }
  if (inputEl.style && inputEl.style.minWidth) {
    wrap.style.minWidth = inputEl.style.minWidth;
    inputEl.style.minWidth = "0";
  }
  parent.insertBefore(wrap, inputEl);
  wrap.appendChild(inputEl);
  clearBtn = document.createElement("button");
  clearBtn.type = "button";
  clearBtn.className = "search-clear-btn" + (inputEl.value ? " is-visible" : "");
  const clearLbl = tr("清空筛选关键词", "Clear search");
  clearBtn.setAttribute("aria-label", clearLbl);
  clearBtn.setAttribute("title", clearLbl);
  clearBtn.innerHTML = "&times;";
  wrap.appendChild(clearBtn);
  if (inputEl.dataset) inputEl.dataset.hasClearBtn = "1";

  const syncVis = () => {
    clearBtn.classList.toggle("is-visible", Boolean(inputEl.value));
  };
  inputEl.addEventListener("input", syncVis);
  clearBtn.addEventListener("click", () => {
    inputEl.value = "";
    syncVis();
    if (typeof inputEl.oninput === "function") {
      inputEl.oninput({ target: inputEl });
    } else if (typeof Event === "function") {
      inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    }
    if (typeof inputEl.focus === "function") inputEl.focus();
  });
}
