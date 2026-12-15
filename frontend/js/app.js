/* Klear Desktop & Offline Flagship Application — Native ES Module Entrypoint. */
import {
  api,
  icons,
  state,
  runtime,
  appHooks,
  VIEW_META,
  _recordRuntimeError,
  isTrashInProgress,
  isModalOpen,
} from "./modules/state.js";
import { getCurrentLang, getViewMeta, applyStaticI18nToDOM, tr } from "./modules/i18n.js";
import {
  escapeHtml,
  resolveEffectiveTheme,
  applyPreferencesToDOM,
  saveAndApplyPreferences,
  syncAllSegIndicators,
  triggerViewEnter,
  showToast,
  closeModal,
  clearScanProgressTimer,
  cancelActiveScan,
  renderActionDock,
  renderFdaBanner,
  syncViewAtmosphere,
  setSidebarCollapsed,
  copyPlainText,
  closeBentoInfoPopovers,
  closeSpaceDirMenus,
} from "./modules/ui.js";
import {
  openExclusionsModal,
  openHistoryModal,
  openTrashInspectorModal,
  openPreferencesModal,
} from "./modules/actions.js";
import {
  computeHealthScore,
  loadOverview,
  runSmartScan,
  renderOverview,
  openHardwareDetailsModal,
} from "./modules/overview.js";
import {
  openChatCleanerModal,
  renderCleanupView,
  runCleanupScan,
} from "./modules/cleanup.js";
import { openDevArtifactsModal } from "./modules/dev_artifacts.js";
import { openAIModelsModal } from "./modules/ai_models.js";
import {
  renderSpaceView,
  mutateSpaceDataAfterTrash,
  renderSpaceActionDock,
  executeSpaceTrash,
  renderSpaceLensTab,
  renderSpaceLargeFilesTab,
  runSpaceScan,
  navigateSpaceHistory,
  openFolderForSpaceScan,
} from "./modules/space.js";
import {
  renderDuplicateTab,
  runSimilarImagesScan,
  runDuplicateScan,
} from "./modules/duplicates.js";
import {
  renderAppsView,
  renderLaunchAgentsTab,
  runLaunchAgentsScan,
  openAppUninstallModal,
  renderUninstallTab,
  runAppsScan,
  renderLeftoversView,
  runLeftoverScan,
} from "./modules/apps.js";
import {
  loadNetworkView,
  renderNetworkView,
  runNetworkDiagnose,
} from "./modules/network.js";
import {
  closeContextMenu,
  handleGlobalContextMenu,
  handleGlobalKeydown,
  openCommandPalette,
  closeCommandPalette,
  toggleCommandPalette,
  initCommandPaletteEvents,
} from "./modules/overlays.js";

Object.assign(appHooks, {
  switchView,
  refreshCurrentView,
  renderCurrentView,
  renderOverview,
  loadOverview,
  runSmartScan,
  openHardwareDetailsModal,
  renderCleanupView,
  runCleanupScan,
  openChatCleanerModal,
  openDevArtifactsModal,
  openAIModelsModal,
  renderSpaceView,
  runSpaceScan,
  navigateSpaceHistory,
  openFolderForSpaceScan,
  executeSpaceTrash,
  renderSpaceActionDock,
  renderSpaceLensTab,
  renderSpaceLargeFilesTab,
  renderDuplicateTab,
  runDuplicateScan,
  runSimilarImagesScan,
  renderAppsView,
  renderUninstallTab,
  openAppUninstallModal,
  runAppsScan,
  runLeftoverScan,
  runLaunchAgentsScan,
  loadNetworkView,
  renderNetworkView,
  runNetworkDiagnose,
  closeContextMenu,
  openCommandPalette,
  closeCommandPalette,
  toggleCommandPalette,
  openPreferencesModal,
  openHistoryModal,
  openTrashInspectorModal,
  openExclusionsModal,
});

function syncDesktopMode() {
  if (api.isDesktop()) {
    document.body.classList.add("is-desktop");
  }
}


function init() {
  api.getSessionToken();
  syncDesktopMode();
  syncViewAtmosphere("overview");
  applyStaticI18nToDOM();
  window.addEventListener("pywebviewready", async () => {
    document.body.classList.add("is-desktop");
    await api.hydrateTokenFromDesktop();
    api.setWindowTheme(document.documentElement.getAttribute("data-theme") || "dark");
    if (typeof api.setWindowLanguage === "function") {
      api.setWindowLanguage(getCurrentLang());
    }
    if (state.view === "space") renderSpaceView();
  });

  document.addEventListener("contextmenu", handleGlobalContextMenu);
  document.addEventListener("click", (e) => {
    const ctxMenu = document.getElementById("ctx-menu");
    if (ctxMenu && !ctxMenu.classList.contains("hidden") && !ctxMenu.contains(e.target)) {
      closeContextMenu();
    }
    if (!e.target || typeof e.target.closest !== "function" || !e.target.closest(".space-dir-menu-wrap")) {
      closeSpaceDirMenus();
    }
    if (!e.target || typeof e.target.closest !== "function" || !e.target.closest(".smart-bento-card")) {
      closeBentoInfoPopovers();
    }
  });
  window.addEventListener("scroll", () => closeContextMenu(), { capture: true, passive: true });
  window.addEventListener("blur", () => {
    document.documentElement.classList.add("is-window-inactive");
    closeContextMenu();
    closeSpaceDirMenus();
    closeBentoInfoPopovers();
  });
  window.addEventListener("focus", () => {
    document.documentElement.classList.remove("is-window-inactive");
  });

  // Titlebar double-click zoom / minimize respecting macOS AppleActionOnDoubleClick
  document.addEventListener("dblclick", (e) => {
    const t = e.target;
    if (!t || typeof t.closest !== "function") return;
    if (!t.closest(".pywebview-drag-region")) return;
    if (t.closest("button, input, a, select, textarea, summary, .seg-control, .popover, .icon-action-btn, .topbar-actions")) {
      return;
    }
    api.performTitlebarDoubleClick();
  });

  // Global Finder Drag-and-Drop -> Space Perspective
  const dropOverlayEl = document.getElementById("drop-overlay");
  let dragDepth = 0;
  const isFileDrag = (ev) => {
    const types = ev && ev.dataTransfer && ev.dataTransfer.types;
    return Boolean(types && Array.from(types).includes("Files"));
  };
  const hideDropOverlay = () => {
    dragDepth = 0;
    if (dropOverlayEl) dropOverlayEl.classList.add("hidden");
  };
  document.addEventListener("dragenter", (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    dragDepth += 1;
    if (dropOverlayEl && !isTrashInProgress()) {
      dropOverlayEl.classList.remove("hidden");
    }
  });
  document.addEventListener("dragover", (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = isTrashInProgress() ? "none" : "copy";
  });
  document.addEventListener("dragleave", (e) => {
    if (!isFileDrag(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0 || e.clientX <= 0 || e.clientY <= 0) {
      hideDropOverlay();
    }
  });
  document.addEventListener("drop", async (e) => {
    const hadFiles = isFileDrag(e);
    if (hadFiles || dragDepth > 0) {
      e.preventDefault();
    }
    hideDropOverlay();
    if (!hadFiles) return;
    if (isTrashInProgress()) {
      showToast(tr("正在移入废纸篓，请稍候再拖入文件夹", "Moving items to Trash. Please wait before dropping folders."));
      return;
    }
    const res = await api.consumeDroppedPaths();
    if (!res) {
      showToast(tr("当前窗口暂不支持访达拖拽读取，请使用目录选择器", "Finder drag-and-drop is unavailable here. Use the folder picker instead."));
      return;
    }
    if (!res.ok || !res.target_dir) {
      showToast(res.error || tr("仅支持拖入当前用户主目录内的文件夹或文件", "Only folders or files inside your Home folder are supported."));
      return;
    }
    if (state.cmdkOpen) closeCommandPalette();
    closeContextMenu();
    if (isModalOpen()) closeModal({ skipRestoreParent: true });

    const fromFileMsg = res.resolved_from_file && res.source_name
      ? tr(`已自动定位「${res.source_name}」所在目录：${res.display_name}`, `Located folder for "${res.source_name}": ${res.display_name}`)
      : tr(`正在分析拖入目录：${res.display_name}`, `Analyzing dropped folder: ${res.display_name}`);

    if (state.view === "space" && state.spaceSubTab === "dup") {
      if (state.dupMode === "similar") {
        state.simTargetPath = res.target_dir;
        renderDuplicateTab();
        showToast(res.resolved_from_file ? fromFileMsg : tr(`已更新相似图扫描目录：${res.display_name}`, `Updated Similar Photos folder: ${res.display_name}`));
        runSimilarImagesScan(res.target_dir);
      } else {
        state.dupTargetPath = res.target_dir;
        renderDuplicateTab();
        showToast(res.resolved_from_file ? fromFileMsg : tr(`已更新重复文件扫描目录：${res.display_name}`, `Updated Duplicates folder: ${res.display_name}`));
        runDuplicateScan(res.target_dir);
      }
      return;
    }

    state.spaceSubTab = "lens";
    if (state.view !== "space") {
      await switchView("space");
    }
    showToast(fromFileMsg);
    runSpaceScan(res.target_dir);
  });

  const brandLogoEl = document.getElementById("brand-logo-slot");
  if (brandLogoEl) {
    brandLogoEl.classList.remove("is-svg-fallback");
    brandLogoEl.innerHTML = `<img class="brand-logo-img" src="/static/assets/klear_brand.png" alt="Klear" draggable="false" />`;
    const brandImg = brandLogoEl.querySelector(".brand-logo-img");
    if (brandImg) {
      brandImg.addEventListener("error", () => {
        brandLogoEl.classList.add("is-svg-fallback");
        brandLogoEl.innerHTML = icons.brand;
      });
    }
  }
  document.querySelectorAll("[data-icon]").forEach((el) => {
    const k = el.getAttribute("data-icon");
    if (icons[k]) el.innerHTML = icons[k];
  });

  try {
    const cachedPrefsRaw = localStorage.getItem("klear_prefs");
    if (cachedPrefsRaw) {
      applyPreferencesToDOM(JSON.parse(cachedPrefsRaw));
    } else {
      const legacyTheme = localStorage.getItem("klear_theme");
      applyPreferencesToDOM({
        ...state.prefs,
        theme_mode: legacyTheme === "light" || legacyTheme === "dark" ? legacyTheme : "dark",
      });
    }
  } catch {
    applyPreferencesToDOM(state.prefs);
  }

  if (window.matchMedia) {
    const mql = window.matchMedia("(prefers-color-scheme: dark)");
    const onSysSchemeChange = () => {
      if (state.prefs.theme_mode === "system") {
        applyPreferencesToDOM(state.prefs);
      }
    };
    if (typeof mql.addEventListener === "function") mql.addEventListener("change", onSysSchemeChange);
    else if (typeof mql.addListener === "function") mql.addListener(onSysSchemeChange);
  }

  window.addEventListener("resize", () => {
    closeContextMenu();
    if (runtime.resizeRafId !== null || typeof requestAnimationFrame !== "function") return;
    runtime.resizeRafId = requestAnimationFrame(() => {
      runtime.resizeRafId = null;
      syncAllSegIndicators(false);
    });
  });

  initCommandPaletteEvents();

  document.getElementById("btn-toggle-theme").addEventListener("click", () => {
    const curEff = resolveEffectiveTheme(state.prefs.theme_mode);
    const nextMode = curEff === "light" ? "dark" : "light";
    saveAndApplyPreferences({ ...state.prefs, theme_mode: nextMode });
  });

  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.view));
  });

  document.getElementById("btn-open-exclusions").addEventListener("click", openExclusionsModal);
  document.getElementById("btn-open-history").addEventListener("click", openHistoryModal);
  const prefBtn = document.getElementById("btn-open-preferences");
  if (prefBtn) prefBtn.addEventListener("click", openPreferencesModal);
  const cmdkBtn = document.getElementById("btn-open-cmdk");
  if (cmdkBtn) {
    cmdkBtn.addEventListener("click", () => {
      if (!isTrashInProgress() && !isModalOpen()) openCommandPalette();
    });
  }
  document.getElementById("modal-close").addEventListener("click", () => {
    if (isTrashInProgress()) return;
    closeModal();
  });
  document.getElementById("modal-backdrop").addEventListener("click", (e) => {
    if (e.target.id === "modal-backdrop" && !isTrashInProgress()) {
      closeModal();
    }
  });

  document.addEventListener("keydown", handleGlobalKeydown);

  window.__klearToggleTheme = () => {
    const curEff = resolveEffectiveTheme(state.prefs.theme_mode);
    saveAndApplyPreferences({ ...state.prefs, theme_mode: curEff === "light" ? "dark" : "light" });
  };
  window.__klearOpenPreferences = () => {
    if (isTrashInProgress()) return;
    if (state.cmdkOpen) closeCommandPalette();
    const card = document.querySelector("#modal-backdrop .modal-card");
    if (isModalOpen() && (!card || !card.classList.contains("modal-prefs"))) {
      return;
    }
    return openPreferencesModal();
  };
  window.__klearOpenCommandPalette = () => {
    if (isTrashInProgress() || isModalOpen()) return;
    return toggleCommandPalette();
  };
  window.__klearApplyPrefs = applyPreferencesToDOM;
  window.__klearRefreshView = () => {
    if (isTrashInProgress()) return;
    if (state.cmdkOpen) closeCommandPalette();
    refreshCurrentView();
  };
  window.__klearSwitchView = (targetView) => {
    if (isTrashInProgress()) return;
    if (state.cmdkOpen) closeCommandPalette();
    if (isModalOpen()) closeModal({ skipRestoreParent: true });
    return switchView(targetView);
  };
  window.__klearOpenSpaceFolder = () => {
    return openFolderForSpaceScan();
  };
  window.__klearSwitchSpaceSubTab = (subTab) => {
    const normalized =
      subTab === "duplicates" || subTab === "dup"
        ? "dup"
        : subTab === "large"
          ? "large"
          : "lens";
    state.spaceSubTab = normalized;
    if (state.view === "space") {
      renderSpaceView();
    } else {
      return switchView("space");
    }
    return undefined;
  };
  window.__klearSwitchAppsSubTab = (subTab) => {
    const normalized =
      subTab === "leftovers"
        ? "leftovers"
        : subTab === "launch_agents" || subTab === "launch-agents"
          ? "launch_agents"
          : "uninstall";
    state.appsSubTab = normalized;
    if (state.view === "leftovers") {
      renderAppsView();
    } else {
      return switchView("leftovers");
    }
    return undefined;
  };
  window.__klearComputeHealthScore = computeHealthScore;
  window.__klearMutateSpaceData = mutateSpaceDataAfterTrash;
  window.__klearCopyDiagSummary = async () => {
    try {
      if (!state.hardwareData && typeof api.getHardwareInfo === "function") {
        state.hardwareData = await api.getHardwareInfo(undefined, false).catch(() => null);
      }
      const hw = state.hardwareData;
      const ov = state.overview || (typeof api.getOverview === "function" ? await api.getOverview().catch(() => null) : null);
      const lines = [
        tr("Klear 本机只读诊断摘要", "Klear Read-Only Diagnostic Summary"),
        tr(`生成时间：${new Date().toLocaleString()}`, `Generated: ${new Date().toLocaleString()}`),
      ];
      if (hw && hw.copy_summary) {
        lines.push(hw.copy_summary);
      } else if (ov && ov.machine) {
        lines.push(tr(`系统：macOS ${ov.machine.macos_version} · ${ov.machine.arch}`, `macOS ${ov.machine.macos_version} · ${ov.machine.arch}`));
      }
      if (ov && ov.disk) {
        lines.push(tr(`磁盘：可用 ${ov.disk.free_human} / 总计 ${ov.disk.total_human}（已用 ${ov.disk.used_percent}%）`, `Disk: ${ov.disk.free_human} free / ${ov.disk.total_human} (${ov.disk.used_percent}% used)`));
      }
      if (ov && ov.network_summary) {
        const clients = (ov.network_summary.detected_clients_names || []).join(", ") || tr("无", "None");
        lines.push(tr(`网络模式：${ov.network_summary.mode_summary} · 已保护代理：${clients}`, `Network: ${ov.network_summary.mode_summary} · Protected clients: ${clients}`));
      }
      const ok = await copyPlainText(lines.join("\n"));
      showToast(ok ? tr("已复制本机只读诊断摘要到剪贴板", "Diagnostic summary copied to clipboard") : tr("未能写入剪贴板", "Failed to copy to clipboard"));
    } catch (_err) {
      showToast(tr("未能生成本机诊断摘要", "Failed to generate diagnostic summary"));
    }
  };
  window.__klearGetState = () => ({
    view: state.view,
    viewEpoch: state.viewEpoch,
    spaceSubTab: state.spaceSubTab,
    appsSubTab: state.appsSubTab,
    cleanupScanning: state.cleanupScanning,
    chatLoading: state.chatLoading,
    spaceSelectedCount: state.spaceSelected.size,
    isSidebarCollapsed: Boolean(state.isSidebarCollapsed),
    smartScanState: state.smartScanState,
    prefs: { ...state.prefs },
  });

  if (typeof api.getAvailableEmblems === "function") {
    api.getAvailableEmblems().then((res) => {
      const avail = res && Array.isArray(res.available) ? res.available : [];
      if (!avail.length) return;
      state.availableEmblemPngs = new Set(avail);
      if (state.view === "overview" && state.smartScanState === "idle") {
        if (state.overview) renderOverview();
      } else if (state.view === "cleanup" && !state.cleanupData && !state.cleanupScanning) {
        renderCleanupView();
      } else if (state.view === "space" && !state.spaceData && state.spaceSubTab === "lens") {
        renderSpaceView();
      } else if (state.view === "leftovers" && !state.appsData && state.appsSubTab === "uninstall") {
        renderAppsView();
      } else if (state.view === "network" && state.networkData) {
        renderNetworkView();
      }
    }).catch(() => {});
  }

  if (typeof api.getPreferences === "function") {
    api.getPreferences().then((serverPrefs) => {
      if (!runtime.prefUserDirty && serverPrefs && typeof serverPrefs === "object") {
        const prevLang = getCurrentLang();
        applyPreferencesToDOM(serverPrefs);
        if (getCurrentLang() !== prevLang) {
          renderCurrentView();
        } else if (state.view === "space") {
          renderSpaceView();
        } else if (state.view === "overview" && state.smartScanState === "idle" && state.overview) {
          renderOverview();
        }
      }
    }).catch(() => {});
  }

  switchView("overview");
}

function renderCurrentView() {
  const meta = getViewMeta(state.view);
  if (meta) {
    const tEl = document.getElementById("view-title");
    const sEl = document.getElementById("view-subtitle");
    if (tEl) tEl.textContent = meta.title;
    if (sEl) sEl.textContent = meta.subtitle;
  }
  if (state.view === "overview") {
    if (state.smartScanState !== "scanning") renderOverview();
  } else if (state.view === "cleanup") {
    if (!state.cleanupScanning) renderCleanupView();
  } else if (state.view === "space") {
    renderSpaceView();
  } else if (state.view === "leftovers") {
    renderAppsView();
  } else if (state.view === "network") {
    renderNetworkView();
  }
}

function refreshCurrentView() {
  if (state.view === "overview") {
    if (state.smartScanState === "scanning") return;
    loadOverview();
  } else if (state.view === "cleanup") {
    if (state.cleanupScanning) return;
    if (state.cleanupData) runCleanupScan();
    else renderCleanupView();
  } else if (state.view === "space") {
    if (state.spaceSubTab === "lens" || state.spaceSubTab === "large") {
      if (state.spaceData) runSpaceScan(state.spacePath || "~");
      else renderSpaceView();
    } else if (state.dupMode === "similar") {
      if (state.simData) runSimilarImagesScan(state.simData.target_path);
      else renderDuplicateTab();
    } else {
      if (state.dupData) runDuplicateScan(state.dupData.target_path);
      else renderDuplicateTab();
    }
  } else if (state.view === "leftovers") {
    if (state.appsSubTab === "uninstall") {
      if (state.appsData) runAppsScan();
      else renderUninstallTab();
    } else if (state.appsSubTab === "leftovers") {
      if (state.leftoverData) runLeftoverScan();
      else renderLeftoversView();
    } else {
      if (state.launchAgentsData) runLaunchAgentsScan();
      else renderLaunchAgentsTab();
    }
  } else if (state.view === "network") {
    loadNetworkView();
  }
}

async function switchView(view) {
  const targetView = view === "apps" ? "leftovers" : view;
  const meta = getViewMeta(targetView);
  if (!meta || isTrashInProgress()) return;

  state.viewEpoch += 1;
  const epoch = state.viewEpoch;

  if (state.activeScan || state.chatScanController || state.devScanController || state.aiModelsScanController) {
    cancelActiveScan(true).catch(() => {});
  }
  if (state.smartScanState === "scanning") {
    state.smartScanState = "idle";
  }
  clearScanProgressTimer();
  renderFdaBanner(false);
  closeSpaceDirMenus();
  closeBentoInfoPopovers();
  setSidebarCollapsed(false);
  state.view = targetView;
  syncViewAtmosphere(targetView);

  document.querySelectorAll(".nav-item").forEach((b) => {
    b.classList.toggle("active", b.dataset.view === targetView);
  });
  document.getElementById("view-title").textContent = meta.title;
  document.getElementById("view-subtitle").textContent = meta.subtitle;

  const actions = document.getElementById("topbar-actions");
  if (actions) actions.innerHTML = "";
  const container = document.getElementById("view-container");
  if (container) {
    container.classList.remove("is-overview-idle", "has-expanded-details", "view-enter");
    container.innerHTML = "";
    container.scrollTop = 0;
  }
  renderActionDock("");

  try {
    if (targetView === "overview") {
      const pendingOverview = loadOverview();
      if (epoch === state.viewEpoch && state.view === targetView) {
        triggerViewEnter(container);
      }
      await pendingOverview;
    } else if (targetView === "cleanup") {
      renderCleanupView();
      triggerViewEnter(container);
    } else if (targetView === "space") {
      renderSpaceView();
      triggerViewEnter(container);
    } else if (targetView === "leftovers") {
      renderAppsView();
      triggerViewEnter(container);
    } else if (targetView === "network") {
      const pendingNetwork = loadNetworkView();
      if (epoch === state.viewEpoch && state.view === targetView) {
        triggerViewEnter(container);
      }
      await pendingNetwork;
    }
  } catch (err) {
    _recordRuntimeError(err, `switchView:${targetView}`);
    if (epoch !== state.viewEpoch || state.view !== targetView || !container) return;
    if (actions) actions.innerHTML = "";
    renderActionDock("");
    const errMsg = (err && err.message) || tr("页面渲染时发生意外错误", "Unexpected error rendering this view");
    container.innerHTML = `
      <div class="card empty-state" id="view-error-fallback" style="display:flex; flex-direction:column; align-items:center; gap:12px;">
        <div style="font-size:15px; font-weight:660;">${tr("当前页面加载异常", "Failed to load this view")}</div>
        <div class="muted">${escapeHtml(errMsg)}</div>
        <button class="btn btn-primary" id="btn-retry-view">${icons.refresh} ${tr("重试加载", "Retry")}</button>
      </div>
    `;
    const retryBtn = document.getElementById("btn-retry-view");
    if (retryBtn) {
      retryBtn.onclick = () => switchView(targetView);
    }
  }
}


if (!document.readyState || document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init, { once: true });
} else {
  init();
}
