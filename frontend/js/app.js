/* Klear Desktop & Offline Flagship Application */
(function () {
  const api = window.KlearAPI;
  const icons = window.KlearIcons;
  const emblems = window.KlearEmblems || {};
  const charts = window.KlearCharts;

  if (!Array.isArray(window.__klearJsErrors)) {
    window.__klearJsErrors = [];
  }
  window.__klearLastError = null;

  function _recordRuntimeError(errLike, source = "runtime") {
    const msg =
      (errLike && (errLike.stack || errLike.message)) ||
      (typeof errLike === "string" ? errLike : String(errLike || "Unknown JS error"));
    window.__klearLastError = msg;
    window.__klearJsErrors.push({ source, message: String(msg) });
    if (window.__klearJsErrors.length > 50) {
      window.__klearJsErrors.shift();
    }
  }

  window.addEventListener("error", (ev) => {
    _recordRuntimeError((ev && (ev.error || ev.message)) || "Window error", "window.error");
  });
  window.addEventListener("unhandledrejection", (ev) => {
    _recordRuntimeError((ev && ev.reason) || "Unhandled rejection", "unhandledrejection");
  });

  const PAGE_SIZE_ITEMS = 60;
  const PAGE_SIZE_DUP_GROUPS = 40;
  const PAGE_SIZE_LARGE_FILES = 50;

  const state = {
    view: "overview",
    smartScanState: "idle", // idle | scanning | ready | cleaned
    smartCleanupData: null,
    smartReceipt: null,
    overview: null,
    hardwareData: null,
    hardwareLoading: false,
    healthDetailsOpen: false,
    cleanupData: null,
    cleanupCategory: "all",
    cleanupQuery: "",
    cleanupSelected: new Set(),
    cleanupExpandedPaths: new Set(),
    cleanupReadonlyOpen: false,
    cleanupVisibleLimit: PAGE_SIZE_ITEMS,
    cleanupScanning: false,
    chatAppsData: null,
    chatLoading: false,
    chatError: null,
    chatScanController: null,
    chatScanSeq: 0,
    chatSelected: new Set(),
    chatActiveApp: "all",
    chatTierFilter: "all",
    chatModalOpen: false,
    spaceSubTab: "lens", // lens | large | dup
    spaceData: null,
    spacePath: "",
    spaceHistoryStack: [],
    spaceHistoryIndex: -1,
    spaceSelected: new Set(),
    spaceLargeLimit: PAGE_SIZE_LARGE_FILES,
    spaceLargeFilter: "all", // all | cleanable | archive | disk_image | media | model_data | doc
    spaceLargeSort: "size", // size | oldest
    spaceLargeAge: "all", // all | 30d | 90d | 365d
    spaceLargeQuery: "",
    spaceTweenFromBytes: null,
    snapshotsData: null,
    snapshotsLoading: false,
    dupMode: "exact", // exact | similar
    dupTargetPath: "~/Downloads",
    dupData: null,
    dupSelected: new Set(),
    dupFilter: "all", // all | same_name | diff_name
    dupSameNameOnly: false,
    dupSkipSmall: true,
    dupExpanded: new Set(),
    dupGroupLimit: PAGE_SIZE_DUP_GROUPS,
    simSensitivity: "strict", // strict | relaxed
    simTargetPath: "~/Downloads",
    simData: null,
    simSelected: new Set(),
    appsSubTab: "uninstall", // uninstall | leftovers | launch_agents
    appsData: null,
    appsSearch: "",
    appsFilter: "all", // all | unused_90d | large_500m
    appsVisibleLimit: PAGE_SIZE_ITEMS,
    appUninstallSelected: new Map(), // appId -> Set<path>
    launchAgentsData: null,
    launchAgentsSelected: new Set(),
    leftoverData: null,
    leftoverSelected: new Set(),
    leftoverLimit: PAGE_SIZE_ITEMS,
    networkData: null,
    timeData: null,
    diagData: null,
    diagLoading: false,
    diagActiveClientId: null,
    netPortsOpen: false,
    netPortQuery: "",
    netProbeDomain: "",
    netProbeLoading: false,
    netProbeResult: null,
    laTogglingPath: null,
    cmdkOpen: false,
    cmdkQuery: "",
    cmdkActiveIdx: 0,
    cmdkFilteredItems: [],
    historyQuery: "",
    historyRestorableOnly: false,
    historyVisibleLimit: 25,
    recentlyRestoredPaths: new Set(),
    prefs: {
      theme_mode: "dark",
      accent: "blue",
      density: "comfortable",
      large_file_threshold_mb: 200,
      pinned_space_dirs: [],
      display_name: "",
    },
    availableEmblemPngs: new Set(),
    isSidebarCollapsed: false,
    activeScan: null, // { controller, seq, scanId }
    chatScanId: null,
    viewEpoch: 0,
  };

  let scanSeqCounter = 0;
  let activeScanProgressTimer = null;
  let activeScanProgressPollTimer = null;
  let activeModalOnClose = null;
  let modalParentRestorer = null;
  let lastFocusedBeforeModal = null;
  let lastFocusedBeforeCmdk = null;
  let modalCloseTimer = null;
  let pendingModalClose = null;
  let historyModalGen = 0;
  let exclusionsModalGen = 0;
  let trashModalGen = 0;
  let hardwareModalGen = 0;
  let prefSaveSeq = 0;
  let prefUserDirty = false;
  let netProbeSeq = 0;
  let netProbeController = null;
  let resizeRafId = null;
  let lastRenderedHealthScore = null;
  const activeNumberTweens = new WeakMap();
  const prevSegRects = new WeakMap();

  function normSearch(val) {
    return String(val || "").normalize("NFC").toLowerCase();
  }

  function isTrashInProgress() {
    return Boolean(document.getElementById("trash-progress-box"));
  }

  function isModalOpen() {
    const bd = document.getElementById("modal-backdrop");
    return Boolean(bd && !bd.classList.contains("hidden"));
  }

  const VIEW_META = {
    overview: {
      title: "智能体检",
      subtitle: "一键检测低风险缓存、硬盘余量与代理保护",
    },
    cleanup: {
      title: "垃圾清理",
      subtitle: "低风险优先 · 自动避开运行中软件、登录态与代理配置",
    },
    space: {
      title: "空间透视",
      subtitle: "双环占比透视、大文件定位与零误删重复清理",
    },
    leftovers: {
      title: "应用程序",
      subtitle: "完整卸载、残余清理与自启项体检（苹果与代理锁定）",
    },
    network: {
      title: "网络诊断",
      subtitle: "代理配置锁定保护 · 断网急救、时间校准与 DNS 刷新",
    },
  };

  function syncDesktopMode() {
    if (api.isDesktop()) {
      document.body.classList.add("is-desktop");
    }
  }

  async function openFolderForSpaceScan() {
    if (isTrashInProgress()) return;
    if (state.cmdkOpen) closeCommandPalette();
    if (isModalOpen()) closeModal({ skipRestoreParent: true });
    const chosen = await api.selectFolder(state.spacePath || "~");
    if (!chosen) return;
    state.spaceSubTab = "lens";
    if (state.view !== "space") {
      await switchView("space");
    }
    await runSpaceScan(chosen);
  }

  function init() {
    api.getSessionToken();
    syncDesktopMode();
    syncViewAtmosphere("overview");
    window.addEventListener("pywebviewready", async () => {
      document.body.classList.add("is-desktop");
      await api.hydrateTokenFromDesktop();
      api.setWindowTheme(document.documentElement.getAttribute("data-theme") || "dark");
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
        showToast("正在移入废纸篓，请稍候再拖入文件夹");
        return;
      }
      const res = await api.consumeDroppedPaths();
      if (!res) {
        showToast("当前窗口暂不支持访达拖拽读取，请使用目录选择器");
        return;
      }
      if (!res.ok || !res.target_dir) {
        showToast(res.error || "仅支持拖入当前用户主目录内的文件夹或文件");
        return;
      }
      if (state.cmdkOpen) closeCommandPalette();
      closeContextMenu();
      if (isModalOpen()) closeModal({ skipRestoreParent: true });

      const fromFileMsg = res.resolved_from_file && res.source_name
        ? `已自动定位「${res.source_name}」所在目录：${res.display_name}`
        : `正在分析拖入目录：${res.display_name}`;

      if (state.view === "space" && state.spaceSubTab === "dup") {
        if (state.dupMode === "similar") {
          state.simTargetPath = res.target_dir;
          renderDuplicateTab();
          showToast(res.resolved_from_file ? fromFileMsg : `已更新相似图扫描目录：${res.display_name}`);
          runSimilarImagesScan(res.target_dir);
        } else {
          state.dupTargetPath = res.target_dir;
          renderDuplicateTab();
          showToast(res.resolved_from_file ? fromFileMsg : `已更新重复文件扫描目录：${res.display_name}`);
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
      if (resizeRafId !== null || typeof requestAnimationFrame !== "function") return;
      resizeRafId = requestAnimationFrame(() => {
        resizeRafId = null;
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
        const lines = ["Klear 本机只读诊断摘要", `生成时间：${new Date().toLocaleString()}`];
        if (hw && hw.copy_summary) {
          lines.push(hw.copy_summary);
        } else if (ov && ov.machine) {
          lines.push(`系统：macOS ${ov.machine.macos_version} · ${ov.machine.arch}`);
        }
        if (ov && ov.disk) {
          lines.push(`磁盘：可用 ${ov.disk.free_human} / 总计 ${ov.disk.total_human}（已用 ${ov.disk.used_percent}%）`);
        }
        if (ov && ov.network_summary) {
          const clients = (ov.network_summary.detected_clients_names || []).join("、") || "无";
          lines.push(`网络模式：${ov.network_summary.mode_summary} · 已保护代理：${clients}`);
        }
        const ok = await copyPlainText(lines.join("\n"));
        showToast(ok ? "已复制本机只读诊断摘要到剪贴板" : "未能写入剪贴板");
      } catch (_err) {
        showToast("未能生成本机诊断摘要");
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
        if (!prefUserDirty && serverPrefs && typeof serverPrefs === "object") {
          applyPreferencesToDOM(serverPrefs);
          if (state.view === "space") renderSpaceView();
          else if (state.view === "overview" && state.smartScanState === "idle" && state.overview) {
            renderOverview();
          }
        }
      }).catch(() => {});
    }

    switchView("overview");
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

  function handleGlobalKeydown(e) {
    if (e.isComposing || e.keyCode === 229) return;
    const modalOpen = isModalOpen();
    const trashLocked = isTrashInProgress();
    const cmdkKey = (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && (e.key || "").toLowerCase() === "k";
    if (cmdkKey) {
      if (trashLocked || modalOpen) return;
      e.preventDefault();
      closeContextMenu();
      toggleCommandPalette();
      return;
    }

    if (state.cmdkOpen) {
      if (e.key === "Escape") {
        e.preventDefault();
        closeCommandPalette();
      } else if (e.key === "Tab") {
        const bd = document.getElementById("cmdk-backdrop");
        const focusables = bd
          ? [...bd.querySelectorAll("input, button, [href], [tabindex]:not([tabindex='-1'])")].filter(
              (el) => !el.disabled && el.offsetParent !== null
            )
          : [];
        if (focusables.length) {
          const first = focusables[0];
          const last = focusables[focusables.length - 1];
          if (e.shiftKey && (document.activeElement === first || !bd.contains(document.activeElement))) {
            e.preventDefault();
            last.focus();
          } else if (!e.shiftKey && (document.activeElement === last || !bd.contains(document.activeElement))) {
            e.preventDefault();
            first.focus();
          }
        }
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        moveCommandPaletteSelection(1);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        moveCommandPaletteSelection(-1);
      } else if (e.key === "Enter") {
        e.preventDefault();
        executeActiveCommandItem();
      }
      return;
    }

    const ctxMenu = document.getElementById("ctx-menu");
    if (e.key === "Escape" && ctxMenu && !ctxMenu.classList.contains("hidden")) {
      e.preventDefault();
      closeContextMenu();
      return;
    }

    if (e.key === "Escape" && modalOpen) {
      if (!trashLocked) {
        e.preventDefault();
        closeModal();
      }
      return;
    }

    if (e.key === "Escape" && document.querySelector(".space-dir-popover:not(.hidden)")) {
      e.preventDefault();
      closeSpaceDirMenus();
      return;
    }

    if (e.key === "Escape" && document.querySelector(".bento-info-popover.is-open")) {
      e.preventDefault();
      closeBentoInfoPopovers();
      return;
    }

    if (e.key === "Escape" && (state.activeScan || state.smartScanState === "scanning" || state.cleanupScanning)) {
      const stopBtn = document.getElementById("btn-stop-scan");
      if (stopBtn && !stopBtn.disabled) {
        e.preventDefault();
        stopBtn.click();
        return;
      }
    }
    if (e.key === "Tab" && modalOpen) {
      const modalCard = document.getElementById("modal-card");
      if (modalCard) {
        const focusables = [
          ...modalCard.querySelectorAll(
            'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])'
          ),
        ].filter((el) => el.offsetParent !== null);
        if (focusables.length) {
          const first = focusables[0];
          const last = focusables[focusables.length - 1];
          if (e.shiftKey && (document.activeElement === first || !modalCard.contains(document.activeElement))) {
            e.preventDefault();
            last.focus();
          } else if (!e.shiftKey && (document.activeElement === last || !modalCard.contains(document.activeElement))) {
            e.preventDefault();
            first.focus();
          }
        }
      }
      return;
    }

    const VIEW_SHORTCUT_MAP = {
      "1": "overview",
      "2": "cleanup",
      "3": "space",
      "4": "leftovers",
      "5": "network",
    };

    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey) {
      const k = (e.key || "").toLowerCase();
      if (e.key === "[" || e.key === "]") {
        if (!modalOpen && state.view === "space") {
          const ae = document.activeElement;
          const isTyping = ae && (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA" || ae.isContentEditable);
          if (!isTyping) {
            e.preventDefault();
            navigateSpaceHistory(e.key === "[" ? -1 : 1);
            return;
          }
        }
      }
      if (e.key === ",") {
        if (trashLocked) return;
        e.preventDefault();
        openPreferencesModal();
        return;
      }
      if (!modalOpen && VIEW_SHORTCUT_MAP[k]) {
        if (trashLocked) return;
        const ae = document.activeElement;
        const isTyping = ae && (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA" || ae.isContentEditable);
        if (!isTyping || e.metaKey) {
          e.preventDefault();
          switchView(VIEW_SHORTCUT_MAP[k]);
          return;
        }
      }
      if (k === "o") {
        if (trashLocked || modalOpen) return;
        e.preventDefault();
        openFolderForSpaceScan();
        return;
      }
      if (k === "f") {
        const target =
          document.getElementById("cleanup-search-input") ||
          document.getElementById("space-large-search") ||
          document.getElementById("app-search-input") ||
          document.getElementById("net-port-search");
        if (target) {
          e.preventDefault();
          target.focus();
          if (typeof target.select === "function") target.select();
        }
      } else if (k === "r") {
        if (trashLocked) return;
        e.preventDefault();
        refreshCurrentView();
      }
      return;
    }

    // Spacebar -> native macOS Quick Look on focused file row when safe
    if (e.key === " " && !modalOpen && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const ae = document.activeElement;
      const tag = ae && ae.tagName ? ae.tagName.toUpperCase() : "";
      if (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        tag === "BUTTON" ||
        tag === "A" ||
        tag === "SUMMARY" ||
        (ae && ae.isContentEditable)
      ) {
        return;
      }
      const qlEl = ae && typeof ae.closest === "function" ? ae.closest("[data-ql-path]") : null;
      const qlPath = qlEl && qlEl.getAttribute("data-ql-path");
      if (qlPath) {
        e.preventDefault();
        quickLookByPath(qlPath);
      }
    }
  }

  function resolveEffectiveTheme(mode) {
    if (mode === "dark" || mode === "light") return mode;
    if (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches) {
      return "dark";
    }
    return "light";
  }

  function applyPreferencesToDOM(rawPrefs) {
    const allowedAccents = new Set(["blue", "graphite", "green", "amber", "purple"]);
    const allowedDensities = new Set(["comfortable", "compact"]);
    const allowedThresholds = new Set([100, 200, 500, 1024]);
    const allowedModes = new Set(["system", "light", "dark"]);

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
    };
    state.prefs = next;

    const effTheme = resolveEffectiveTheme(next.theme_mode);
    document.documentElement.setAttribute("data-theme", effTheme);
    document.documentElement.setAttribute("data-accent", next.accent);
    document.documentElement.setAttribute("data-density", next.density);
    try {
      localStorage.setItem("klear_prefs", JSON.stringify(next));
      localStorage.setItem("klear_theme", effTheme);
    } catch {}
    api.setWindowTheme(effTheme);

    const label = document.getElementById("theme-label");
    const slot = document.getElementById("theme-icon-slot");
    const themeBtn = document.getElementById("btn-toggle-theme");
    if (label && slot) {
      const nextThemeLabel = effTheme === "dark" ? "切换亮色外观" : "切换暗色外观";
      label.textContent = nextThemeLabel;
      slot.innerHTML = effTheme === "dark" ? icons.sun : icons.moon;
      if (themeBtn) {
        themeBtn.setAttribute("title", nextThemeLabel);
        themeBtn.setAttribute("aria-label", nextThemeLabel);
      }
    }
    return next;
  }

  function syncPreferencesModalControls(prefsObj) {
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
    syncAllSegIndicators(false);
  }

  async function saveAndApplyPreferences(nextPrefs, { silent = false } = {}) {
    prefUserDirty = true;
    prefSaveSeq += 1;
    const mySeq = prefSaveSeq;
    const prevPrefs = { ...state.prefs };
    const optimistic = applyPreferencesToDOM(nextPrefs);
    if (typeof api.savePreferences !== "function") return optimistic;
    try {
      const saved = await api.savePreferences(optimistic);
      if (mySeq !== prefSaveSeq) return saved || optimistic;
      const applied = applyPreferencesToDOM(saved || optimistic);
      return applied;
    } catch (err) {
      if (mySeq === prefSaveSeq) {
        applyPreferencesToDOM(prevPrefs);
        syncPreferencesModalControls(prevPrefs);
      }
      if (!silent) showToast((err && err.message) || "保存偏好设置失败");
      return prevPrefs;
    }
  }

  function syncSegControlIndicator(segEl, animate = true) {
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

    const prev = prevSegRects.get(segEl);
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
    prevSegRects.set(segEl, { left: targetLeft, width: targetWidth });
    if (!prev || !animate || prefersReducedMotion()) {
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => {
          if (ind) ind.style.transition = "";
        });
      }
    }
  }

  function syncAllSegIndicators(animate = true) {
    document.querySelectorAll(".seg-control").forEach((segEl) => syncSegControlIndicator(segEl, animate));
  }

  async function handleGracefulQuit(btn, { bundleId, appName, onExited }) {
    if (!btn || btn.disabled) return;
    const prevHtml = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = `<span class="btn-spinner"></span> 正在请求退出...`;
    try {
      const res = await api.quitApp(bundleId || null, appName || null);
      if (res && res.exited) {
        showToast(res.message || "已安全退出，正在刷新...");
        if (typeof onExited === "function") await onExited();
      } else {
        showToast(
          (res && res.message) || "已发送安全退出请求，该软件可能有未保存的窗口，请先处理后再刷新"
        );
        btn.disabled = false;
        btn.innerHTML = prevHtml;
      }
    } catch (err) {
      showToast((err && err.message) || "未能发送安全退出请求");
      btn.disabled = false;
      btn.innerHTML = prevHtml;
    }
  }

  function prefersReducedMotion() {
    return Boolean(
      window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches
    );
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function triggerViewEnter(el) {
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

  function bindDebouncedSearch(inputEl, onCommit, delayMs = 140) {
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

  function animateNumberTween(el, fromVal, toVal, formatter, durationMs = 340) {
    if (!el || typeof formatter !== "function") return;
    const prevRaf = activeNumberTweens.get(el);
    if (prevRaf && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(prevRaf);
      activeNumberTweens.delete(el);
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
        activeNumberTweens.delete(el);
        return;
      }
      const p = Math.min(1, (now - t0) / durationMs);
      const eased = 1 - Math.pow(1 - p, 3);
      el.textContent = formatter(startVal + (endVal - startVal) * eased);
      if (p < 1) {
        activeNumberTweens.set(el, requestAnimationFrame(step));
      } else {
        activeNumberTweens.delete(el);
        el.textContent = formatter(endVal);
      }
    };
    activeNumberTweens.set(el, requestAnimationFrame(step));
  }

  function markRestoredPaths(paths) {
    if (!Array.isArray(paths) || !paths.length) return;
    paths.forEach((p) => {
      if (!p) return;
      state.recentlyRestoredPaths.add(p);
      setTimeout(() => {
        state.recentlyRestoredPaths.delete(p);
      }, 8000);
    });
  }

  function applyRestoredRowHighlight(rootEl) {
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

  function getTimeGreeting() {
    const h = new Date().getHours();
    if (h < 11) return "早上好";
    if (h < 14) return "中午好";
    if (h < 18) return "下午好";
    return "晚上好";
  }

  function animateCountUp(el, targetBytes, durationMs = 640) {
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

  async function animateRemovedRows(paths) {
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

  function showToast(msg, opts = {}) {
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
        btn.innerHTML = `<span class="btn-spinner"></span> 还原中...`;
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

  function openModal(title, bodyHtml, footerHtml = "", cardClass = "", opts = {}) {
    closeContextMenu();
    closeSpaceDirMenus();
    closeBentoInfoPopovers();
    const backdrop = document.getElementById("modal-backdrop");
    if (modalCloseTimer !== null) {
      clearTimeout(modalCloseTimer);
      modalCloseTimer = null;
    }
    pendingModalClose = null;
    if (backdrop) {
      backdrop.classList.remove("is-closing");
      if (backdrop.classList.contains("hidden")) {
        lastFocusedBeforeModal = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      }
    }
    activeModalOnClose = typeof opts.onClose === "function" ? opts.onClose : null;
    modalParentRestorer = typeof opts.restoreParent === "function" ? opts.restoreParent : null;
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

  function closeModal(opts = {}) {
    if (isTrashInProgress() && !opts.force) return;
    state.chatModalOpen = false;
    const backdrop = document.getElementById("modal-backdrop");
    if (!pendingModalClose) {
      pendingModalClose = {
        onClose: activeModalOnClose,
        parent: modalParentRestorer,
        skipOnClose: Boolean(opts.skipOnClose),
        skipRestoreParent: Boolean(opts.skipRestoreParent),
      };
      activeModalOnClose = null;
      modalParentRestorer = null;
    } else {
      if (opts.skipOnClose) pendingModalClose.skipOnClose = true;
      if (opts.skipRestoreParent) pendingModalClose.skipRestoreParent = true;
    }

    if (modalCloseTimer !== null) {
      clearTimeout(modalCloseTimer);
      modalCloseTimer = null;
    }

    const finalize = () => {
      const cbState = pendingModalClose || {};
      pendingModalClose = null;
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
      if (lastFocusedBeforeModal && typeof lastFocusedBeforeModal.focus === "function") {
        const prev = lastFocusedBeforeModal;
        lastFocusedBeforeModal = null;
        try {
          prev.focus();
        } catch {}
      } else {
        lastFocusedBeforeModal = null;
      }
    };

    const instant = Boolean(
      opts.immediate ||
      prefersReducedMotion() ||
      !backdrop ||
      backdrop.classList.contains("hidden") ||
      (pendingModalClose && !pendingModalClose.skipRestoreParent && typeof pendingModalClose.parent === "function")
    );
    if (instant) {
      finalize();
      return;
    }

    backdrop.classList.add("is-closing");
    modalCloseTimer = setTimeout(() => {
      modalCloseTimer = null;
      finalize();
    }, 130);
  }

  function formatSize(bytes) {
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

  function formatFriendlyTime(iso) {
    if (!iso) return "-";
    const s = String(iso);
    const m = s.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/);
    if (m) return `${m[1]} ${m[2]}`;
    return s;
  }

  function formatPathBreadcrumb(fullPath) {
    const raw = String(fullPath || "");
    const home = (state.overview && state.overview.machine && state.overview.machine.home_dir) || "";
    let rel = raw;
    if (home && raw.startsWith(home)) {
      rel = raw.slice(home.length).replace(/^\/+/, "");
    } else {
      const m = raw.match(/^\/Users\/[^/]+\/(.+)$/);
      if (m) rel = m[1];
    }
    if (!rel) return "主目录";

    const parts = rel.split("/").filter(Boolean);
    const folderMap = {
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

  function joinExplain(primary, secondary) {
    const a = String(primary || "").trim().replace(/[。；;·\s]+$/u, "");
    const b = String(secondary || "").trim();
    if (a && b) return `${a}；${b}`;
    return a || b;
  }

  function beginScanToken() {
    if (state.activeScan) {
      const prevScanId = state.activeScan.scanId;
      void cancelActiveScan(true, prevScanId).catch(() => {});
    }
    scanSeqCounter += 1;
    const controller = new AbortController();
    const token = {
      controller,
      seq: scanSeqCounter,
      scanId: `scan_${scanSeqCounter}`,
      epoch: state.viewEpoch,
      view: state.view,
    };
    state.activeScan = token;
    return token;
  }

  function isCurrentScan(token) {
    return Boolean(
      token &&
        state.activeScan &&
        state.activeScan.seq === token.seq &&
        token.epoch === state.viewEpoch &&
        token.view === state.view
    );
  }

  function clearScanProgressTimer() {
    if (activeScanProgressTimer !== null) {
      clearInterval(activeScanProgressTimer);
      activeScanProgressTimer = null;
    }
    if (activeScanProgressPollTimer !== null) {
      clearInterval(activeScanProgressPollTimer);
      activeScanProgressPollTimer = null;
    }
  }

  function finishScanToken(token) {
    if (isCurrentScan(token)) {
      state.activeScan = null;
      clearScanProgressTimer();
    }
  }

  async function cancelActiveScan(notifyServer = true, onlyScanId = null) {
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
    state.cleanupScanning = false;
    if (notifyServer) {
      if (cancelledScanId) {
        await api.cancelScan(cancelledScanId);
      }
      if (cancelledChatScanId && cancelledChatScanId !== cancelledScanId) {
        await api.cancelScan(cancelledChatScanId);
      }
    }
  }

  function renderActionDock(innerHtml) {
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

  function renderFdaBanner(show, reasonText = "") {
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
            <strong>建议开启「完全磁盘访问权限」</strong>
            <span class="muted"> — ${escapeHtml(reasonText || "开启后可完整扫描应用数据与受保护文件夹的真实占用。")}</span>
          </div>
        </div>
        <div style="display:flex; gap:8px; flex-shrink:0;">
          <button class="btn btn-primary btn-sm" id="btn-open-fda">${icons.settings} 前往系统设置授权</button>
          <button class="btn btn-ghost btn-sm" id="btn-dismiss-fda">不再提示</button>
        </div>
      </div>
    `;
    slot.classList.remove("hidden");
    document.getElementById("btn-open-fda").onclick = async () => {
      try {
        await api.openFdaSettings();
        showToast("已打开系统设置「完全磁盘访问权限」，请勾选 Klear 并重启 Klear 使权限生效");
      } catch (err) {
        showToast(err.message);
      }
    };
    document.getElementById("btn-dismiss-fda").onclick = () => {
      localStorage.setItem("klear_fda_dismissed", "1");
      renderFdaBanner(false);
    };
  }

  function syncViewAtmosphere(view) {
    const mapped = view === "leftovers" || view === "apps" ? "apps" : view;
    if (mapped) {
      document.documentElement.setAttribute("data-view", mapped);
    }
  }

  function setSidebarCollapsed(collapsed) {
    const next = Boolean(collapsed);
    state.isSidebarCollapsed = next;
    const shell = typeof document.querySelector === "function" ? document.querySelector(".app-shell") : null;
    if (shell) shell.classList.toggle("is-sidebar-collapsed", next);
  }

  function renderEmblemHtml(key) {
    if (emblems && typeof emblems.render === "function") {
      return emblems.render(key, state.availableEmblemPngs);
    }
    return (emblems && emblems[key]) || icons.sparkleHero;
  }

  function bindEmblemFallbacks(rootEl) {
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

  function renderImmersiveStageHtml({
    emblemKey = "overview",
    stageClass = "",
    greetingHtml = "",
    title = "",
    desc = "",
    features = [],
    extraHtml = "",
    ctaId = "",
    ctaLabel = "扫描",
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

  function bindStageParallax(rootEl) {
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

  function syncOverviewIdleLock() {
    const container = document.getElementById("view-container");
    if (!container) return;
    const isIdle = state.view === "overview" && state.smartScanState === "idle";
    const fdaSlot = document.getElementById("fda-banner-slot");
    const hasFdaBanner = Boolean(fdaSlot && !fdaSlot.classList.contains("hidden") && fdaSlot.innerHTML.trim());
    container.classList.toggle("is-overview-idle", isIdle);
    container.classList.toggle("has-expanded-details", Boolean(isIdle && (state.healthDetailsOpen || hasFdaBanner)));
  }

  function renderScanningOrb(title, subtitle, onCancel, targetEl = null, opts = {}) {
    clearScanProgressTimer();
    const container = targetEl || document.getElementById("view-container");
    const emblemKey =
      (opts && opts.emblemKey) ||
      (state.view === "leftovers" ? "apps" : state.view || "overview");
    const emblemHtml = renderEmblemHtml(emblemKey);
    const stages = Array.isArray(opts.stages) && opts.stages.length
      ? opts.stages
      : ["正在安全读取目录元数据", "正在校验只读保护边界", "正在整理视图数据"];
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
            <span class="tabular" id="scan-elapsed-text">已耗时 0s</span>
          </div>
        </div>
        ${
          onCancel
            ? `<div class="stage-cta-row">
                 <button type="button" class="orb-cta-btn is-stop" id="btn-stop-scan" aria-label="停止扫描">
                   <span>停止</span>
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
    activeScanProgressTimer = setInterval(() => {
      const stageEl = document.getElementById("scan-stage-text");
      const elapsedEl = document.getElementById("scan-elapsed-text");
      if (!stageEl || !elapsedEl) {
        clearScanProgressTimer();
        return;
      }
      const sec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
      elapsedEl.textContent = `已耗时 ${sec}s`;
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
          if (activeScanProgressPollTimer !== null) {
            clearInterval(activeScanProgressPollTimer);
            activeScanProgressPollTimer = null;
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
            const itemTxt = p.current_item ? `：${p.current_item}` : "";
            const countTxt =
              Number(p.files_scanned) > 0
                ? `（已扫 ${Number(p.files_scanned).toLocaleString()} 项${Number(p.bytes_scanned) > 0 ? ` · ${p.bytes_human || formatSize(p.bytes_scanned)}` : ""}）`
                : "";
            curStageEl.textContent = `${p.phase || stages[0]}${itemTxt}${countTxt}`;
          }
          if (p && p.found === true && p.done === true && activeScanProgressPollTimer !== null) {
            clearInterval(activeScanProgressPollTimer);
            activeScanProgressPollTimer = null;
          }
        } catch (_err) {
          // Ignore transient poll errors
        } finally {
          pollInFlight = false;
        }
      };
      activeScanProgressPollTimer = setInterval(pollProgress, 350);
    }
  }

  function renderSkeletonCards(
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
              ? `<button class="btn btn-sm" id="btn-stop-scan">${icons.stop} 停止扫描</button>`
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

  function renderCompletionSummary({ reclaimedBytes, count, onBackHome }) {
    renderActionDock("");
    const o = state.overview;
    const protectedClients =
      o && o.network_summary && o.network_summary.detected_clients_names.length
        ? o.network_summary.detected_clients_names.join("、")
        : "全部代理与浏览器登录数据";
    const container = document.getElementById("view-container");
    container.innerHTML = `
      <div class="smart-hero">
        <div class="hero-orb is-green">${icons.checkAnimated}</div>
        <div class="hero-title">安全清理完成！</div>
        <div class="complete-amount" id="complete-amount-num">0 B</div>
        <p class="hero-desc">
          已将 <strong>${count}</strong> 项安全移入 macOS 废纸篓（随时可在访达中还原）。<br/>
          已全程保护 <strong>${escapeHtml(protectedClients)}</strong>、个人文稿及系统核心文件。
        </p>
        <div style="display:flex; gap:10px; flex-wrap:wrap; justify-content:center; margin-top:6px;">
          <button class="btn btn-primary" id="btn-open-trash-finder">${icons.trashOpen} 在访达中打开废纸篓</button>
          <button class="btn" id="btn-complete-home">${icons.home} 返回智能体检</button>
        </div>
      </div>
    `;
    animateCountUp(document.getElementById("complete-amount-num"), reclaimedBytes);
    document.getElementById("btn-open-trash-finder").onclick = async () => {
      try {
        const res = await api.openTrash();
        showToast(res.message || "已在访达中打开废纸篓");
      } catch (err) {
        showToast(err.message);
      }
    };
    document.getElementById("btn-complete-home").onclick = onBackHome;
  }

  async function switchView(view) {
    const targetView = view === "apps" ? "leftovers" : view;
    const meta = VIEW_META[targetView];
    if (!meta || isTrashInProgress()) return;

    state.viewEpoch += 1;
    const epoch = state.viewEpoch;

    if (state.activeScan || state.chatScanController) {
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
      const errMsg = (err && err.message) || "页面渲染时发生意外错误";
      container.innerHTML = `
        <div class="card empty-state" id="view-error-fallback" style="display:flex; flex-direction:column; align-items:center; gap:12px;">
          <div style="font-size:15px; font-weight:660;">当前页面加载异常</div>
          <div class="muted">${escapeHtml(errMsg)}</div>
          <button class="btn btn-primary" id="btn-retry-view">${icons.refresh} 重试加载</button>
        </div>
      `;
      const retryBtn = document.getElementById("btn-retry-view");
      if (retryBtn) {
        retryBtn.onclick = () => switchView(targetView);
      }
    }
  }

  function invalidateAfterDataMutation({
    invalidateCleanup = false,
    invalidateOverview = true,
    invalidateSpace = false,
    invalidateDuplicates = false,
    invalidateApps = false,
    invalidateLeftovers = false,
    invalidateLaunchAgents = false,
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
  }

  // ==================== 1. SMART SCAN OVERVIEW ====================
  function renderUnifiedStatusFooterHtml(overview, hw, hwLoading) {
    if (!overview) return "";

    // Segment 1: 本机硬件与电池健康 (keep concise so battery % is never truncated)
    let hwDot = hw ? (hw.battery && hw.battery.needs_service || (hw.storage && hw.storage.smart_abnormal) ? "dot-yellow" : "dot-green") : "dot-blue";
    let hwSummary = hwLoading ? "正在读取芯片与电池…" : "本机硬件信息待读取";
    if (hw) {
      const b = hw.basic || {};
      const bat = hw.battery || {};
      const batShort = bat.has_battery
        ? `电池 ${bat.max_capacity_percent !== null && bat.max_capacity_percent !== undefined ? `${bat.max_capacity_percent}%` : bat.condition_label}`
        : "交流供电";
      hwSummary = [b.chip_name || b.machine_name, b.memory_total_human, batShort].filter(Boolean).join(" · ");
    }

    // Segment 2: 空间小账本 (concise label + colored delta pill, avoid repeating size text)
    const trend = overview.space_trend;
    const hasDiff = Boolean(trend && trend.has_comparison);
    const trendDot = hasDiff && trend.delta_bytes > 0 ? "dot-yellow" : "dot-green";
    const trendLabel = hasDiff ? `近 ${trend.days_ago || 1} 天空间变化` : "空间变化小账本";
    const trendPillHtml = hasDiff
      ? `<span class="badge ${trend.delta_bytes > 0 ? "badge-yellow" : "badge-green"} tabular">${escapeHtml(trend.delta_human)}</span>`
      : `<span class="unified-footer-action">分析空间 ›</span>`;
    const trendTooltip = (trend && trend.summary_text) || "空间账本持续追踪变化";

    // Segment 3: 废纸篓状态 (flex: 0 0 auto -> opens Top 30 Inspector modal)
    const trash = overview.trash || { size_human: "0 B", show_hint: false, needs_fda: false };
    const trashDot = trash.needs_fda || trash.show_hint ? "dot-yellow" : "dot-muted";
    const trashText = trash.needs_fda ? "废纸篓 需授权" : `废纸篓 ${escapeHtml(trash.size_human)}`;
    const trashTitle = trash.needs_fda
      ? "读取废纸篓体积需要「完全磁盘访问权限」，点击查看指引"
      : "查看废纸篓占用大户并按回执还原";

    return `
      <div class="unified-status-footer" id="unified-status-footer">
        <button type="button" class="unified-footer-seg is-hw" id="btn-open-hardware-modal" ${!hw && hwLoading ? "disabled" : ""} title="查看芯片、系统盘 SMART 与电池健康详情">
          <span class="unified-footer-seg-main">
            <span class="status-dot ${hwDot}"></span>
            <span class="unified-footer-text"><strong>本机：</strong>${escapeHtml(hwSummary)}</span>
          </span>
          <span class="unified-footer-action">详情 ›</span>
        </button>
        <div class="unified-footer-divider" aria-hidden="true"></div>
        <button type="button" class="unified-footer-seg is-trend" data-goto="space" title="${escapeHtml(trendTooltip)}">
          <span class="unified-footer-seg-main">
            <span class="status-dot ${trendDot}"></span>
            <span class="unified-footer-text">${escapeHtml(trendLabel)}</span>
          </span>
          ${trendPillHtml}
        </button>
        <div class="unified-footer-divider" aria-hidden="true"></div>
        <button type="button" class="unified-footer-seg is-trash" data-open-trash-overview="1" title="${escapeHtml(trashTitle)}">
          <span class="unified-footer-seg-main">
            <span class="status-dot ${trashDot}"></span>
            <span class="unified-footer-text">${trashText}</span>
          </span>
          <span class="unified-footer-action">透视 ›</span>
        </button>
      </div>
    `;
  }

  function bindUnifiedStatusFooterEvents(rootEl) {
    if (!rootEl) return;
    const hwBtn = rootEl.querySelector("#btn-open-hardware-modal");
    if (hwBtn) {
      hwBtn.onclick = openHardwareDetailsModal;
    }
    rootEl.querySelectorAll("[data-goto]").forEach((btn) => {
      btn.onclick = () => switchView(btn.dataset.goto);
    });
    rootEl.querySelectorAll("[data-open-trash-overview]").forEach((btn) => {
      btn.onclick = openTrashInspectorModal;
    });
  }

  function computeHealthScore({ overview, cleanupData, timeData, hardwareData } = {}) {
    let score = 100;
    const deductions = [];
    const checks = [];
    const GIB = 1024 * 1024 * 1024;

    // 1. Disk free space (<15% or <20 GiB)
    const disk = overview && overview.disk;
    if (disk) {
      const freeBytes = Number(disk.free_bytes) || 0;
      const usedPct = Number(disk.used_percent) || 0;
      const freePct = Math.max(0, 100 - usedPct);
      if (freePct < 8 || freeBytes < 10 * GIB) {
        score -= 28;
        deductions.push({
          key: "disk_space",
          label: "硬盘可用空间严重不足",
          detail: `当前仅剩 ${disk.free_human}（${freePct.toFixed(1)}%），可能影响系统虚拟内存与更新`,
          points: -28,
          actionLabel: "去清理大文件 →",
          actionType: "goto",
          actionTarget: "space",
        });
      } else if (freePct < 15 || freeBytes < 20 * GIB) {
        score -= 18;
        deductions.push({
          key: "disk_space",
          label: "硬盘可用空间偏低",
          detail: `当前可用 ${disk.free_human}（低于 15% 或 20 GB 舒适线）`,
          points: -18,
          actionLabel: "查看空间分布 →",
          actionType: "goto",
          actionTarget: "space",
        });
      } else {
        checks.push("硬盘可用空间充足");
      }
    }

    // 2. Trash staging > 5 GiB
    const trash = overview && overview.trash;
    if (trash) {
      if (trash.needs_fda) {
        checks.push("废纸篓未授权（跳过体积检测）");
      } else {
        const trashBytes = Number(trash.size_bytes) || 0;
        if (trashBytes > 5 * GIB) {
          score -= 8;
          deductions.push({
            key: "trash_staging",
            label: "废纸篓暂存体积较大",
            detail: `废纸篓已暂存 ${trash.size_human}（超过 5 GB），确认无误后可手动清空`,
            points: -8,
            actionLabel: "打开废纸篓",
            actionType: "open_trash",
            actionTarget: "",
          });
        } else {
          checks.push("废纸篓暂无大额积压");
        }
      }
    }

    // 3. Reclaimable low-risk cache > 2 GiB (when scanned)
    if (cleanupData && Array.isArray(cleanupData.items)) {
      const lowRiskBytes = cleanupData.items
        .filter((i) => i.risk_level === "low" && !i.is_blocked && i.scope === "auto_cleanup")
        .reduce((s, i) => s + (Number(i.size_bytes) || 0), 0);
      if (lowRiskBytes > 5 * GIB) {
        score -= 15;
        deductions.push({
          key: "low_risk_cache",
          label: "低风险可清理缓存较多",
          detail: `已检测到 ${formatSize(lowRiskBytes)} 100% 低风险临时缓存`,
          points: -15,
          actionLabel: "立即清理缓存 →",
          actionType: "goto",
          actionTarget: "cleanup",
        });
      } else if (lowRiskBytes > 2 * GIB) {
        score -= 10;
        deductions.push({
          key: "low_risk_cache",
          label: "可清理临时缓存超过 2 GB",
          detail: `已检测到 ${formatSize(lowRiskBytes)} 低风险可清理缓存`,
          points: -10,
          actionLabel: "去整理缓存 →",
          actionType: "goto",
          actionTarget: "cleanup",
        });
      } else {
        checks.push("可清理低风险缓存较少");
      }
    }

    // 4. Dead proxy or clock drift > 3s
    const net = overview && overview.network_summary;
    const isDeadProxy = Boolean(net && net.is_dead_proxy);
    const clockSkewed = Boolean(
      timeData && timeData.checked && Number(timeData.abs_drift_seconds || 0) > 3
    );
    if (isDeadProxy) {
      score -= 18;
      deductions.push({
        key: "dead_proxy",
        label: "检测到失效系统代理残留",
        detail: "系统代理开关开启但对应端口未监听，可能导致网页打不开",
        points: -18,
        actionLabel: "一键修复代理 →",
        actionType: "goto",
        actionTarget: "network",
      });
    }
    if (clockSkewed) {
      score -= 10;
      deductions.push({
        key: "clock_drift",
        label: "系统时钟偏差大于 3 秒",
        detail: `当前偏差 ${timeData.abs_drift_seconds}s，可能影响部分加密连接握手`,
        points: -10,
        actionLabel: "前往网络校准 →",
        actionType: "goto",
        actionTarget: "network",
      });
    }
    if (net && !isDeadProxy && !clockSkewed) {
      checks.push("代理保护与系统时钟健康");
    }

    // 5. Storage SMART abnormal or Battery service recommended
    const stor = hardwareData && hardwareData.storage;
    const batt = hardwareData && hardwareData.battery;
    if (stor && stor.smart_abnormal) {
      score -= 25;
      deductions.push({
        key: "disk_smart",
        label: "系统盘 SMART 健康状态异常",
        detail: `硬盘报告 ${stor.smart_label}，请第一时间通过时间机器备份重要文件`,
        points: -25,
        actionLabel: "查看硬件详情",
        actionType: "open_hardware",
        actionTarget: "",
      });
    }
    if (batt && batt.has_battery && batt.needs_service) {
      score -= 10;
      deductions.push({
        key: "battery_health",
        label: "电池提示「建议维修」",
        detail: batt.summary_label || "电池健康容量已显著衰减，建议在合适时机检修电池",
        points: -10,
        actionLabel: "查看电池详情",
        actionType: "open_hardware",
        actionTarget: "",
      });
    }

    score = Math.max(0, Math.min(100, Math.round(score)));
    const tier =
      score >= 90
        ? { level: "green", dot: "dot-green", label: "优秀" }
        : score >= 75
          ? { level: "blue", dot: "dot-blue", label: "良好" }
          : { level: "yellow", dot: "dot-yellow", label: "建议整理" };

    return { score, tier, deductions, checks };
  }
  window.__klearComputeHealthScore = computeHealthScore;

  function renderHealthScoreBadgeHtml(scoreInfo) {
    if (!scoreInfo) return "";
    const hasDed = scoreInfo.deductions.length > 0;
    const hintTitle = hasDed
      ? `${scoreInfo.deductions.length} 项可改善 · 点击展开评分明细`
      : "状态极佳 · 点击查看计分规则";
    return `
      <button type="button" class="topbar-health-badge is-${scoreInfo.tier.level}" id="btn-health-score-badge" title="${hintTitle}" aria-expanded="${state.healthDetailsOpen ? "true" : "false"}">
        <span class="status-dot ${scoreInfo.tier.dot}"></span>
        <strong class="tabular" id="health-score-num">${scoreInfo.score} 分</strong>
        <span class="topbar-health-sep" aria-hidden="true">·</span>
        <span>${escapeHtml(scoreInfo.tier.label)}</span>
        <span class="topbar-health-chev" style="transform:${state.healthDetailsOpen ? "rotate(180deg)" : "rotate(0deg)"};">${icons.chevronDown}</span>
      </button>
    `;
  }

  function tweenHealthScoreIfChanged(newScore) {
    const score = Math.max(0, Math.min(100, Math.round(Number(newScore) || 0)));
    const el = document.getElementById("health-score-num");
    if (el && lastRenderedHealthScore !== null && lastRenderedHealthScore !== score) {
      animateNumberTween(el, lastRenderedHealthScore, score, (v) => `${Math.round(v)} 分`, 360);
    }
    lastRenderedHealthScore = score;
  }

  function renderHealthScoreDetailsHtml(scoreInfo) {
    if (!scoreInfo || !state.healthDetailsOpen) return "";
    const rowsHtml = scoreInfo.deductions.length
      ? scoreInfo.deductions
          .map(
            (d) => `
            <div class="health-factor-row">
              <div style="min-width:0; flex:1;">
                <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
                  <span class="badge badge-yellow tabular">${d.points} 分</span>
                  <strong>${escapeHtml(d.label)}</strong>
                </div>
                <div class="muted" style="margin-top:3px;">${escapeHtml(d.detail)}</div>
              </div>
              <button class="btn btn-sm" data-health-action="${escapeHtml(d.actionType)}" data-health-target="${escapeHtml(d.actionTarget)}">${escapeHtml(d.actionLabel)}</button>
            </div>
          `
          )
          .join("")
      : `
        <div class="health-factor-row">
          <div style="display:flex; align-items:center; gap:8px;">
            <span class="status-dot dot-green"></span>
            <span><strong>满分 100 分 · 所有客观检测项均健康</strong></span>
          </div>
          <span class="muted">${escapeHtml(scoreInfo.checks.join(" · ") || "硬盘、缓存、网络与硬件均正常")}</span>
        </div>
      `;

    return `
      <div class="card health-breakdown-card" id="health-breakdown-panel">
        <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap;">
          <span class="card-title" style="font-size:13.4px;">${icons.shield} 健康评分明细（纯客观可复核规则）</span>
          <span class="muted">满分 100 分 · 绝不因正常内存缓存或受保护文件扣分</span>
        </div>
        ${rowsHtml}
      </div>
    `;
  }

  function bindHealthScoreEvents(rootEl) {
    if (!rootEl) return;
    const badgeBtn = rootEl.querySelector("#btn-health-score-badge");
    if (badgeBtn) {
      badgeBtn.onclick = () => {
        state.healthDetailsOpen = !state.healthDetailsOpen;
        updateHealthScoreSlot();
        syncOverviewIdleLock();
      };
    }
    rootEl.querySelectorAll("[data-health-action]").forEach((btn) => {
      btn.onclick = async () => {
        const act = btn.getAttribute("data-health-action");
        const tgt = btn.getAttribute("data-health-target");
        if (act === "goto" && tgt) {
          switchView(tgt);
        } else if (act === "open_hardware") {
          openHardwareDetailsModal();
        } else if (act === "open_trash") {
          try {
            const res = await api.openTrash();
            showToast(res.message || "已在访达中打开废纸篓");
          } catch (err) {
            showToast(err.message);
          }
        }
      };
    });
  }

  function updateHealthScoreSlot() {
    if (!state.overview) return;
    const badgeWrap = document.getElementById("health-score-badge-wrap");
    const detailWrap = document.getElementById("health-score-detail-wrap");
    if (!badgeWrap && !detailWrap) return;
    const isSmartReady = state.smartScanState === "ready" && Boolean(state.smartCleanupData);
    const scoreInfo = computeHealthScore({
      overview: state.overview,
      cleanupData: isSmartReady ? state.smartCleanupData : state.cleanupData,
      timeData: state.timeData,
      hardwareData: state.hardwareData,
    });
    if (badgeWrap) {
      badgeWrap.innerHTML = renderHealthScoreBadgeHtml(scoreInfo);
      bindHealthScoreEvents(badgeWrap);
      tweenHealthScoreIfChanged(scoreInfo.score);
    }
    if (detailWrap) {
      detailWrap.innerHTML = renderHealthScoreDetailsHtml(scoreInfo);
      bindHealthScoreEvents(detailWrap);
    }
  }

  function updateHardwareStripSlot() {
    const slot = document.getElementById("overview-status-footer-slot");
    if (!slot || !state.overview) return;
    slot.innerHTML = renderUnifiedStatusFooterHtml(state.overview, state.hardwareData, state.hardwareLoading);
    bindUnifiedStatusFooterEvents(slot);
  }

  async function loadHardwareInfoAsync(force = false) {
    if (!force && (state.hardwareLoading || state.hardwareData)) return;
    state.hardwareLoading = true;
    if (state.view === "overview") updateHardwareStripSlot();
    try {
      const hw = await api.getHardwareInfo(undefined, force);
      state.hardwareData = hw;
    } catch (_err) {
      // Leave fallback intact on transient failure
    } finally {
      state.hardwareLoading = false;
      if (state.view === "overview") {
        updateHardwareStripSlot();
        updateHealthScoreSlot();
      }
    }
  }

  async function copyPlainText(text) {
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

  async function openHardwareDetailsModal() {
    hardwareModalGen += 1;
    const myGen = hardwareModalGen;
    if (!state.hardwareData) {
      await loadHardwareInfoAsync(true);
      if (myGen !== hardwareModalGen) return;
    }
    const hw = state.hardwareData;
    if (!hw) {
      showToast("未能读取本机硬件信息，请稍后重试");
      return;
    }
    const b = hw.basic || {};
    const m = hw.memory || {};
    const s = hw.storage || {};
    const bat = hw.battery || {};

    const batteryCardHtml = bat.has_battery
      ? `
        <div class="hw-section-card">
          <div class="hw-section-title">
            <span>电池健康度</span>
            <span class="badge ${bat.needs_service ? "badge-yellow" : "badge-green"}">${escapeHtml(bat.condition_label || "正常")}</span>
          </div>
          ${
            bat.max_capacity_percent !== null && bat.max_capacity_percent !== undefined
              ? `
                <div>
                  <div class="hw-kv"><span>最大容量（校准后）</span><strong>${bat.max_capacity_percent}%</strong></div>
                  <div class="hw-batt-bar"><div class="hw-batt-fill ${bat.needs_service ? "is-warn" : ""}" style="width:${Math.min(100, bat.max_capacity_percent)}%;"></div></div>
                </div>
              `
              : ""
          }
          <div class="hw-kv"><span>充电循环次数</span><strong>${bat.cycle_count !== null && bat.cycle_count !== undefined ? `${bat.cycle_count} 次` : "暂无数据"}</strong></div>
          <div class="hw-kv"><span>当前电量与供电</span><strong>${bat.current_charge_percent !== null && bat.current_charge_percent !== undefined ? `${bat.current_charge_percent}% · ` : ""}${escapeHtml(bat.charge_state_label || "正常")}</strong></div>
          ${bat.temperature_c !== null && bat.temperature_c !== undefined ? `<div class="hw-kv"><span>电池温度</span><strong>${bat.temperature_c} ℃</strong></div>` : ""}
        </div>
      `
      : `
        <div class="hw-section-card">
          <div class="hw-section-title">
            <span>供电与电池</span>
            <span class="badge badge-blue">台式设备 / 交流电源</span>
          </div>
          <div class="hw-kv"><span>供电模式</span><strong>${escapeHtml(bat.power_source || "交流电源供电（无内置电池）")}</strong></div>
          <div class="muted">当前 Mac 未搭载内置锂电池，无需关注电池循环与衰减损耗。</div>
        </div>
      `;

    const bodyHtml = `
      <div class="hw-modal-grid" id="hw-modal-grid">
        <div class="hw-section-card">
          <div class="hw-section-title"><span>处理器与机型信息</span><span class="badge badge-muted">${escapeHtml(b.arch || "Apple Silicon")}</span></div>
          <div class="hw-kv"><span>机型名称</span><strong>${escapeHtml(b.machine_name || "Mac")} (${escapeHtml(b.model_identifier || "-")})</strong></div>
          <div class="hw-kv"><span>芯片型号</span><strong>${escapeHtml(b.chip_name || "-")}</strong></div>
          <div class="hw-kv"><span>核心规模</span><strong>${escapeHtml(b.cpu_cores_label || "-")}</strong></div>
          <div class="hw-kv"><span>系统版本</span><strong>${escapeHtml(b.macos_label || "-")}</strong></div>
          <div class="hw-kv"><span>连续开机时长</span><strong>${escapeHtml(b.uptime_label || "-")}</strong></div>
        </div>

        <div class="hw-section-card">
          <div class="hw-section-title">
            <span>内存与系统盘健康</span>
            <span class="badge ${m.pressure_level === "normal" ? "badge-green" : "badge-yellow"}">内存压力 ${escapeHtml(m.pressure_label || "正常")}</span>
          </div>
          <div class="hw-kv"><span>物理内存总量</span><strong>${escapeHtml(m.total_human || b.memory_total_human || "-")}</strong></div>
          <div class="hw-kv"><span>可用余量</span><strong>${escapeHtml(m.available_human || "-")}${m.free_percent !== null && m.free_percent !== undefined ? `（空闲率 ${m.free_percent}%）` : ""}</strong></div>
          <div class="hw-kv"><span>系统盘型号</span><strong>${escapeHtml(s.model_name || "-")}</strong></div>
          <div class="hw-kv"><span>文件系统</span><strong>${escapeHtml(s.filesystem || "APFS")}${s.protocol ? ` · ${escapeHtml(s.protocol)}` : ""}</strong></div>
          <div class="hw-kv"><span>SMART 健康</span><strong>${escapeHtml(s.smart_label || "已验证")}</strong></div>
        </div>
      </div>
      ${batteryCardHtml}
      <div class="muted" style="font-size:12px;">全部数据均通过本机系统只读命令实时采集，零后台驻留、零 sudo、零网络上传。</div>
    `;

    const footerHtml = `
      <button class="btn" id="btn-refresh-hw">${icons.refresh} 重新检测</button>
      <button class="btn" id="btn-copy-hw-summary">复制配置摘要</button>
      <button class="btn btn-primary" id="btn-close-hw-modal">关闭</button>
    `;

    openModal("本机硬件与健康详情", bodyHtml, footerHtml, "modal-uninstall");
    document.getElementById("btn-close-hw-modal").onclick = closeModal;
    document.getElementById("btn-copy-hw-summary").onclick = async () => {
      const ok = await copyPlainText(hw.copy_summary || "");
      showToast(ok ? "已复制本机配置摘要到剪贴板" : "当前环境暂不支持直接写入剪贴板");
    };
    document.getElementById("btn-refresh-hw").onclick = async () => {
      const rbtn = document.getElementById("btn-refresh-hw");
      if (rbtn) rbtn.disabled = true;
      await loadHardwareInfoAsync(true);
      await openHardwareDetailsModal();
      showToast("已刷新本机硬件状态");
    };
  }

  async function loadOverview() {
    if (state.smartScanState === "scanning") return;
    const epoch = state.viewEpoch;
    const actions = document.getElementById("topbar-actions");
    actions.innerHTML = `<button class="btn" id="btn-refresh-overview">${icons.refresh} 刷新状态</button>`;
    document.getElementById("btn-refresh-overview").onclick = loadOverview;

    if (!state.overview) {
      const container = document.getElementById("view-container");
      syncOverviewIdleLock();
      container.innerHTML = renderImmersiveStageHtml({
        emblemKey: "overview",
        title: "让 Mac 保持轻快与整洁",
        desc: "一键筛查低风险缓存、硬盘真实余量与代理保护健康度。",
        features: [
          { icon: icons.featSparkles, text: "深度识别软件缓存、开发与 AI 缓存，绝不触碰个人文稿" },
          { icon: icons.featLayers, text: "真实硬盘余量、内存压力与客观可复核健康评分明细" },
          { icon: icons.featShield, text: "代理配置与浏览器登录态全程锁定，清理仅移入废纸篓" },
        ],
        ctaId: "btn-start-smart-scan",
        ctaLabel: "体检",
        ctaAria: "一键全面体检",
      });
      bindStageParallax(container);
      document.getElementById("btn-start-smart-scan").onclick = runSmartScan;
    } else {
      renderOverview();
    }

    if (!state.hardwareData && !state.hardwareLoading) {
      loadHardwareInfoAsync(false);
    }

    let o = null;
    try {
      o = await api.getOverview();
    } catch (err) {
      if (epoch !== state.viewEpoch || state.view !== "overview" || state.smartScanState === "scanning") return;
      if (!state.overview) {
        document.getElementById("view-container").innerHTML = `<div class="banner banner-danger">${escapeHtml(err.message)}</div>`;
      }
      return;
    }

    if (epoch !== state.viewEpoch || state.view !== "overview" || state.smartScanState === "scanning") return;
    state.overview = o;
    renderOverview();
    api.checkSystemTime().then((t) => {
      if (epoch !== state.viewEpoch || state.view !== "overview") return;
      state.timeData = t;
      updateHealthScoreSlot();
      if (state.smartScanState === "ready") {
        renderOverview();
      }
    }).catch(() => {});
  }

  function renderSmartScanStageHtml(cards) {
    const stepItems = cards
      .map((c) => {
        const cls = c.status === "active" ? "is-active" : c.status === "done" ? "is-done" : "";
        const pillHtml =
          c.status === "active"
            ? `<span class="badge badge-blue"><span class="btn-spinner"></span> 扫描中</span>`
            : c.status === "done"
              ? `<span class="badge badge-green">已完成</span>`
              : `<span class="badge badge-muted">排队中</span>`;
        return `
          <div class="smart-scan-card ${cls}" data-scan-card="${escapeHtml(c.key)}">
            <div class="smart-scan-card-top">
              <span class="smart-scan-card-icon">${c.icon}</span>
              ${pillHtml}
            </div>
            <div class="smart-scan-card-title">${escapeHtml(c.title)}</div>
            <div class="muted">${escapeHtml(c.desc)}</div>
            <div class="smart-scan-bar" aria-hidden="true"><div class="smart-scan-bar-fill"></div></div>
            <div class="smart-scan-card-metric">${escapeHtml(c.metric)}</div>
          </div>
        `;
      })
      .join("");
    return `
      <div class="smart-scan-stage" id="smart-scan-stage">
        <div class="smart-scan-head">
          <div class="stage-title" style="font-size:24px;">正在全面体检您的 Mac…</div>
          <div class="stage-desc" style="margin-inline:auto;">零修改、零永久删除 · 正在依次汇总四维健康状态</div>
        </div>
        <div class="smart-scan-grid">${stepItems}</div>
        <div class="stage-cta-row">
          <button type="button" class="orb-cta-btn is-stop" id="btn-stop-scan" aria-label="停止体检">
            <span>停止</span>
          </button>
          <span class="orb-cta-caption">点击可随时中断体检</span>
        </div>
      </div>
    `;
  }

  async function runSmartScan() {
    const token = beginScanToken();
    const epoch = token.epoch;
    state.smartScanState = "scanning";
    setSidebarCollapsed(true);
    syncOverviewIdleLock();
    const topActions = document.getElementById("topbar-actions");
    if (topActions) topActions.innerHTML = "";
    renderActionDock("");

    const scanCards = [
      { key: "cleanup", title: "垃圾清理", desc: "软件、开发与创作缓存", icon: icons.sparkles, status: "active", metric: "正在检索安全缓存…" },
      { key: "space", title: "空间与废纸篓", desc: "硬盘真实余量与暂存", icon: icons.layers, status: "pending", metric: "等待核对空间" },
      { key: "network", title: "网络诊断", desc: "代理保护锁与时钟误差", icon: icons.wifi, status: "pending", metric: "等待检查连通" },
      { key: "hardware", title: "硬件与健康", desc: "芯片、内存与电池健康", icon: icons.shield, status: "pending", metric: "等待读取传感" },
    ];

    const cancelHandler = async () => {
      await cancelActiveScan(true);
      state.smartScanState = "idle";
      setSidebarCollapsed(false);
      if (epoch === state.viewEpoch && state.view === "overview") {
        renderOverview();
      }
      showToast("已停止当前体检");
    };

    const paintScanStage = () => {
      if (epoch !== state.viewEpoch || state.view !== "overview") return;
      const container = document.getElementById("view-container");
      if (!container) return;
      container.innerHTML = renderSmartScanStageHtml(scanCards);
      const stopBtn = document.getElementById("btn-stop-scan");
      if (stopBtn) stopBtn.onclick = cancelHandler;
    };

    paintScanStage();
    const stepDwell = 280;

    try {
      const cleanupStarted = Date.now();
      const cleanupPromise = api.scanCleanup(token.controller.signal, token.scanId);
      const overviewPromise = api.getOverview(token.controller.signal);
      const timePromise = api.checkSystemTime().catch(() => null);
      const hwPromise = state.hardwareData
        ? Promise.resolve(state.hardwareData)
        : api.getHardwareInfo(token.controller.signal, false).catch(() => null);

      const [cleanupRes, overviewRes] = await Promise.all([cleanupPromise, overviewPromise]);
      const rem0 = stepDwell - (Date.now() - cleanupStarted);
      if (rem0 > 0) await sleep(rem0);
      if (!isCurrentScan(token) || epoch !== state.viewEpoch || state.view !== "overview") {
        if (state.smartScanState === "scanning") state.smartScanState = "idle";
        setSidebarCollapsed(false);
        return;
      }

      const lowItems = (cleanupRes.items || []).filter(
        (i) => i.risk_level === "low" && !i.is_blocked && i.scope === "auto_cleanup"
      );
      const lowBytes = lowItems.reduce((s, i) => s + (Number(i.size_bytes) || 0), 0);
      scanCards[0].status = "done";
      scanCards[0].metric = `${formatSize(lowBytes)}（${lowItems.length} 项低风险）`;
      scanCards[1].status = "active";
      scanCards[1].metric = "正在核对硬盘可用余量…";
      paintScanStage();
      await sleep(stepDwell);
      if (!isCurrentScan(token) || epoch !== state.viewEpoch || state.view !== "overview") {
        if (isCurrentScan(token) || !state.activeScan) {
          if (state.smartScanState === "scanning") state.smartScanState = "idle";
          setSidebarCollapsed(false);
        }
        return;
      }

      scanCards[1].status = "done";
      const smartTrashTxt = overviewRes.trash && overviewRes.trash.needs_fda
        ? "需授权"
        : ((overviewRes.trash && overviewRes.trash.size_human) || "0 B");
      scanCards[1].metric = `可用 ${overviewRes.disk.free_human} · 废纸篓 ${smartTrashTxt}`;
      scanCards[2].status = "active";
      scanCards[2].metric = "正在核对代理保护与时钟…";
      paintScanStage();

      const netStarted = Date.now();
      const [timeRes, hwRes] = await Promise.all([timePromise, hwPromise]);
      const rem2 = stepDwell - (Date.now() - netStarted);
      if (rem2 > 0) await sleep(rem2);
      if (!isCurrentScan(token) || epoch !== state.viewEpoch || state.view !== "overview") {
        if (isCurrentScan(token) || !state.activeScan) {
          if (state.smartScanState === "scanning") state.smartScanState = "idle";
          setSidebarCollapsed(false);
        }
        return;
      }

      scanCards[2].status = "done";
      scanCards[2].metric = overviewRes.network_summary.is_dead_proxy
        ? "检测到代理开关残留"
        : (timeRes && timeRes.checked && timeRes.status !== "normal" ? `时钟偏差 ${timeRes.abs_drift_seconds}s` : "代理锁定 · 时钟正常");
      scanCards[3].status = "active";
      scanCards[3].metric = "正在汇总健康评分…";
      paintScanStage();
      await sleep(stepDwell);
      if (!isCurrentScan(token) || epoch !== state.viewEpoch || state.view !== "overview") {
        if (isCurrentScan(token) || !state.activeScan) {
          if (state.smartScanState === "scanning") state.smartScanState = "idle";
          setSidebarCollapsed(false);
        }
        return;
      }

      if (hwRes) state.hardwareData = hwRes;
      const previewScore = computeHealthScore({
        overview: overviewRes,
        cleanupData: cleanupRes,
        timeData: timeRes || state.timeData,
        hardwareData: hwRes || state.hardwareData,
      });
      scanCards[3].status = "done";
      scanCards[3].metric = `健康评分 ${previewScore.score} 分 · ${previewScore.tier.label}`;
      paintScanStage();
      await sleep(220);
      if (!isCurrentScan(token) || epoch !== state.viewEpoch || state.view !== "overview") {
        if (isCurrentScan(token) || !state.activeScan) {
          if (state.smartScanState === "scanning") state.smartScanState = "idle";
          setSidebarCollapsed(false);
        }
        return;
      }

      finishScanToken(token);
      setSidebarCollapsed(false);
      state.overview = overviewRes;
      state.cleanupData = cleanupRes;
      state.smartCleanupData = cleanupRes;
      state.chatAppsData = null;
      state.chatError = null;
      state.timeData = timeRes || state.timeData;
      state.smartScanState = "ready";

      state.cleanupSelected.clear();
      cleanupRes.items.forEach((item) => {
        if (item.default_checked && !item.is_blocked && !item.is_system_resident && !item.running_app) {
          state.cleanupSelected.add(item.path);
        }
      });

      renderOverview();
    } catch (err) {
      const wasActiveToken = isCurrentScan(token);
      finishScanToken(token);
      if (wasActiveToken || !state.activeScan) {
        setSidebarCollapsed(false);
        if (state.smartScanState === "scanning") {
          state.smartScanState = "idle";
        }
      }
      if (!wasActiveToken || (err && err.isAbort)) return;
      if (epoch !== state.viewEpoch || state.view !== "overview") return;
      renderOverview();
      showToast(err.message || "体检未完成，请重试");
    }
  }

  function renderOverview() {
    const o = state.overview;
    const container = document.getElementById("view-container");

    if (state.smartScanState === "cleaned" && state.smartReceipt) {
      renderCompletionSummary({
        reclaimedBytes: state.smartReceipt.reclaimed_bytes,
        count: state.smartReceipt.trashed_count,
        onBackHome: () => {
          state.smartScanState = "idle";
          state.smartReceipt = null;
          loadOverview();
        },
      });
      return;
    }

    if (!o) return;

    const needsFda = o.permissions && o.permissions.full_disk_access === false;
    renderFdaBanner(needsFda, "开启后可更完整地评估应用目录真实体积，提升扫描准确度。");

    const isSmartReady = state.smartScanState === "ready" && Boolean(state.smartCleanupData);
    const actions = document.getElementById("topbar-actions");
    const t = state.timeData;
    const scoreInfo = computeHealthScore({
      overview: o,
      cleanupData: isSmartReady ? state.smartCleanupData : state.cleanupData,
      timeData: t,
      hardwareData: state.hardwareData,
    });

    actions.innerHTML = isSmartReady
      ? `
        <div id="health-score-badge-wrap" class="topbar-health-wrap">${renderHealthScoreBadgeHtml(scoreInfo)}</div>
        <button class="btn" id="btn-refresh-overview">${icons.refresh} 刷新快照</button>
        <button class="btn" id="btn-top-smart-scan">${icons.refresh} 重新体检</button>
      `
      : `
        <div id="health-score-badge-wrap" class="topbar-health-wrap">${renderHealthScoreBadgeHtml(scoreInfo)}</div>
        <button class="btn" id="btn-refresh-overview">${icons.refresh} 刷新快照</button>
      `;
    document.getElementById("btn-refresh-overview").onclick = loadOverview;
    const topSmartBtn = document.getElementById("btn-top-smart-scan");
    if (topSmartBtn) topSmartBtn.onclick = runSmartScan;
    bindHealthScoreEvents(document.getElementById("health-score-badge-wrap"));

    const netAlert = o.network_summary.is_dead_proxy
      ? `<div class="banner banner-danger">
           <div style="display:flex; align-items:center; gap:9px;">
             <span class="status-dot dot-red"></span>
             <div><strong>检测到系统代理开关残留</strong> · 代理端口未运行，可能导致网页打不开</div>
           </div>
           <button class="btn btn-danger btn-sm" data-goto="network">一键修复断网</button>
         </div>`
      : "";

    const clientSummary = o.network_summary.detected_clients_names.length
      ? o.network_summary.detected_clients_names.join("、")
      : "全局配置已保护";
    const cleanPressure =
      String(o.memory.pressure_label || "正常")
        .replace(/\s*[（(][^）)]*[）)]\s*/g, "")
        .trim() || "正常";

    const timeShort = t && t.checked
      ? (t.status === "normal" ? "网络时钟正常" : t.status === "warning" ? `时钟偏差 ${t.abs_drift_seconds}s` : `时钟偏差较大 (${t.abs_drift_seconds}s)`)
      : "已连接本地网络";

    // Idle Hero + Compact Live Snapshot Cards
    if (!isSmartReady) {
      const pressureDot =
        o.memory.pressure_level === "normal" ? "dot-green" : o.memory.pressure_level === "warning" ? "dot-yellow" : "dot-red";
      const memBarColor =
        o.memory.pressure_level === "normal" ? "var(--green-dot)" : o.memory.pressure_level === "warning" ? "var(--yellow-dot)" : "var(--red-dot)";
      const memLoadPct = Number.isFinite(Number(o.memory.pressure_load_percent))
        ? Number(o.memory.pressure_load_percent)
        : (o.memory.pressure_level === "critical" ? 92 : o.memory.pressure_level === "warning" ? 68 : 28);
      const heroName = (state.prefs && state.prefs.display_name ? state.prefs.display_name : "").trim();
      const greetingHtml = heroName
        ? `<div class="hero-greeting-eyebrow" id="overview-greeting-eyebrow">${getTimeGreeting()}，${escapeHtml(heroName)}</div>`
        : "";
      const stageHtml = renderImmersiveStageHtml({
        emblemKey: "overview",
        greetingHtml,
        title: "让 Mac 保持轻快与整洁",
        desc: "一键筛查低风险缓存、硬盘真实余量与代理保护健康度。",
        features: [
          { icon: icons.featSparkles, text: "深度识别软件缓存、开发与 AI 缓存，绝不触碰个人文稿" },
          { icon: icons.featLayers, text: "真实硬盘余量、内存压力与客观可复核健康评分明细" },
          { icon: icons.featShield, text: "代理配置与浏览器登录态全程锁定，清理仅移入废纸篓" },
        ],
        ctaId: "btn-start-smart-scan",
        ctaLabel: "体检",
        ctaAria: "一键全面体检",
        footnoteHtml: `已累计安全回收 ${escapeHtml(o.cleanup_stats.recent_reclaimed_human)} · 所有已清理文件均可从废纸篓还原`,
      });
      syncOverviewIdleLock();
      container.innerHTML = `
        ${netAlert}
        ${stageHtml}
        <div id="health-score-detail-wrap" style="display:flex; flex-direction:column; gap:10px;">
          ${renderHealthScoreDetailsHtml(scoreInfo)}
        </div>

        <div class="bento-3">
          <div class="card">
            <div class="card-header">
              <span class="card-title"><span class="status-dot dot-blue"></span> 硬盘真实可用空间</span>
              <span class="badge badge-blue">${o.disk.used_percent > 85 ? "余量偏紧" : "空间充足"}</span>
            </div>
            <div class="disk-row">
              ${charts.renderDonut(o.disk.used_percent, "磁盘使用率", "var(--accent)")}
              <div style="min-width:0;">
                <div class="metric-big">${o.disk.free_human}</div>
                <div class="muted tabular disk-sub-meta">
                  <span>总容量 ${o.disk.total_human}</span>
                  <span>已用 ${o.disk.used_human}</span>
                </div>
              </div>
            </div>
          </div>

          <div class="card">
            <div class="card-header">
              <span class="card-title"><span class="status-dot ${pressureDot}"></span> 运行流畅度</span>
              <span class="badge badge-muted">${o.memory.pressure_level === "normal" ? "流畅" : "负载偏高"}</span>
            </div>
            <div style="display:flex; flex-direction:column; gap:10px;">
              <div class="meter-row">
                <div class="meter-head"><span>处理器使用率</span><strong>${o.cpu.usage_percent}%</strong></div>
                <div class="meter-track"><div class="meter-fill" style="width:${Math.min(100, o.cpu.usage_percent)}%;"></div></div>
              </div>
              <div class="meter-row" title="macOS 会主动利用空闲内存缓存文件，压力为绿色即流畅">
                <div class="meter-head"><span>内存压力 · ${escapeHtml(cleanPressure)}</span><strong>可用 ${escapeHtml(o.memory.available_human || o.memory.used_human)}</strong></div>
                <div class="meter-track"><div class="meter-fill" style="width:${Math.min(100, Math.max(4, memLoadPct))}%; background:${memBarColor};"></div></div>
              </div>
            </div>
          </div>

          <div class="card">
            <div class="card-header">
              <span class="card-title"><span class="status-dot ${o.network_summary.is_dead_proxy ? "dot-red" : "dot-green"}"></span> 代理与安全状态</span>
              <span class="badge badge-green">已保护</span>
            </div>
            <div class="kv-list">
              <div class="kv-item"><span>当前模式</span><strong>${escapeHtml(o.network_summary.mode_summary)}</strong></div>
              <div class="kv-item"><span>代理软件</span><strong style="text-align:right;">${escapeHtml(clientSummary)}</strong></div>
              <div class="kv-item"><span>系统时钟</span><span>${escapeHtml(timeShort)}</span></div>
            </div>
          </div>
        </div>
        <div id="overview-status-footer-slot">${renderUnifiedStatusFooterHtml(o, state.hardwareData, state.hardwareLoading)}</div>
      `;
      document.getElementById("btn-start-smart-scan").onclick = runSmartScan;
      bindStageParallax(container);
      bindHealthScoreEvents(document.getElementById("health-score-detail-wrap"));
      bindUnifiedStatusFooterEvents(document.getElementById("overview-status-footer-slot"));
      tweenHealthScoreIfChanged(scoreInfo.score);
      return;
    }

    syncOverviewIdleLock();

    // Smart Scan Ready — CleanMyMac 2x2 Bento Result Wall + Bottom Glowing CTA Orb
    const cData = state.smartCleanupData;
    const lowRiskItems = cData.items.filter(
      (i) => i.risk_level === "low" && !i.is_blocked && i.scope === "auto_cleanup"
    );
    const lowRiskBytes = lowRiskItems.reduce((s, i) => s + i.size_bytes, 0);
    const diskHealthy = o.disk.used_percent < 85;
    const netHealthy = !o.network_summary.is_dead_proxy && (!t || !t.checked || t.status === "normal");
    const hw = state.hardwareData;
    const hwChipLine = hw && hw.basic
      ? `${hw.basic.chip_name || hw.basic.machine_name} · ${hw.basic.memory_total_human || o.memory.total_human || ""}`
      : `内存压力 ${o.memory.pressure_label || "正常"}`;

    container.innerHTML = `
      ${netAlert}
      <div class="smart-bento-header">
        <div>
          <div style="font-size:20px; font-weight:740; letter-spacing:-0.4px;">
            ${
              lowRiskItems.length
                ? `体检完成：发现 <span class="tabular">${formatSize(lowRiskBytes)}</span> 可放心清理`
                : "体检完成：您的 Mac 非常干净"
            }
          </div>
          <div class="muted" style="margin-top:3px;">
            ${
              lowRiskItems.length
                ? `已精挑 ${lowRiskItems.length} 项 100% 低风险缓存，绝不触碰个人文稿、应用数据与代理配置`
                : "暂未发现可清理的低风险缓存，空间、网络与硬件状态良好"
            }
          </div>
        </div>
      </div>

      <div id="health-score-detail-wrap" style="display:flex; flex-direction:column; gap:10px;">
        ${renderHealthScoreDetailsHtml(scoreInfo)}
      </div>

      <div class="smart-bento-wall" id="smart-bento-wall">
        <div class="smart-bento-card">
          <div class="smart-bento-top">
            <div class="smart-bento-label">
              <span class="bento-icon-glow is-cleanup">${icons.sparkles}</span>
              <span>垃圾清理</span>
            </div>
            <button type="button" class="bento-info-btn" data-bento-info="cleanup" title="查看检测说明" aria-label="查看垃圾清理说明">i</button>
          </div>
          <div class="bento-info-popover" id="bento-popover-cleanup">仅筛选软件临时日志、浏览器纯缓存与开发构建产物；个人文档、登录 Cookie 与聊天数据库全程隔离锁定。</div>
          <div class="metric-big">${formatSize(lowRiskBytes)}</div>
          <div class="muted">共精选 ${lowRiskItems.length} 项低风险缓存 · 随时可从废纸篓还原</div>
          <div class="smart-bento-bottom">
            <span class="badge ${lowRiskItems.length ? "badge-blue" : "badge-green"}">${lowRiskItems.length ? "可安全释放" : "已清爽"}</span>
            <button type="button" class="btn btn-sm btn-glass-soft" data-goto="cleanup">查看</button>
          </div>
        </div>

        <div class="smart-bento-card">
          <div class="smart-bento-top">
            <div class="smart-bento-label">
              <span class="bento-icon-glow is-space">${icons.layers}</span>
              <span>空间与废纸篓</span>
            </div>
            <button type="button" class="bento-info-btn" data-bento-info="space" title="查看检测说明" aria-label="查看空间与废纸篓说明">i</button>
          </div>
          <div class="bento-info-popover" id="bento-popover-space">统计系统容器真实 APFS 可用余量与当前废纸篓暂存体积，支持进入双环旭日图和 Quick Look 透视清理。</div>
          <div class="metric-big">${escapeHtml(o.disk.free_human)}</div>
          <div class="muted tabular">总容量 ${escapeHtml(o.disk.total_human)} · 已用 ${o.disk.used_percent}% · 废纸篓 ${escapeHtml(o.trash.needs_fda ? "需授权" : o.trash.size_human)}</div>
          <div class="smart-bento-bottom">
            <span class="badge ${diskHealthy ? "badge-green" : "badge-yellow"}">${diskHealthy ? "空间充足" : "建议腾挪"}</span>
            <button type="button" class="btn btn-sm btn-glass-soft" data-goto="space">查看</button>
          </div>
        </div>

        <div class="smart-bento-card">
          <div class="smart-bento-top">
            <div class="smart-bento-label">
              <span class="bento-icon-glow is-network">${icons.wifi}</span>
              <span>网络诊断</span>
            </div>
            <button type="button" class="bento-info-btn" data-bento-info="network" title="查看检测说明" aria-label="查看网络诊断说明">i</button>
          </div>
          <div class="bento-info-popover" id="bento-popover-network">只读检查代理客户端配置锁、系统代理端口是否失效残留以及系统网络时钟精度，零干扰日常代理与办公网络。</div>
          <div style="font-size:21px; font-weight:740; letter-spacing:-0.4px; margin-top:2px;">${escapeHtml(timeShort)}</div>
          <div class="muted">${escapeHtml(clientSummary)} · ${escapeHtml(o.network_summary.mode_summary)}</div>
          <div class="smart-bento-bottom">
            <span class="badge ${netHealthy ? "badge-green" : "badge-yellow"}">${netHealthy ? "已保护" : "需关注"}</span>
            <button type="button" class="btn btn-sm btn-glass-soft" data-goto="network">查看</button>
          </div>
        </div>

        <div class="smart-bento-card">
          <div class="smart-bento-top">
            <div class="smart-bento-label">
              <span class="bento-icon-glow is-hardware">${icons.shield}</span>
              <span>硬件与健康</span>
            </div>
            <button type="button" class="bento-info-btn" data-bento-info="hardware" title="查看检测说明" aria-label="查看硬件与健康说明">i</button>
          </div>
          <div class="bento-info-popover" id="bento-popover-hardware">综合磁盘余量、内存压力、SMART 健康与电池最大容量给出客观评分，点击下方可展开完整只读硬件档案。</div>
          <div class="metric-big tabular">${scoreInfo.score} 分</div>
          <div class="muted">${escapeHtml(hwChipLine)}</div>
          <div class="smart-bento-bottom">
            <span class="badge ${scoreInfo.tier.level === "green" ? "badge-green" : scoreInfo.tier.level === "blue" ? "badge-blue" : "badge-yellow"}">${escapeHtml(scoreInfo.tier.label)}</span>
            <button type="button" class="btn btn-sm btn-glass-soft" data-bento-hardware="1">查看</button>
          </div>
        </div>
      </div>

      <div class="smart-bento-cta-wrap">
        ${
          lowRiskItems.length
            ? `<button type="button" class="orb-cta-btn is-primary-clean" id="btn-smart-safe-clean" aria-label="一键安全清理 (${formatSize(lowRiskBytes)})">
                 <span>一键清理</span>
               </button>
               <span class="orb-cta-caption tabular">安全移入废纸篓 (${formatSize(lowRiskBytes)})</span>`
            : `<button type="button" class="orb-cta-btn" data-goto="space" aria-label="整理大文件与重复图">
                 <span>整理空间</span>
               </button>
               <span class="orb-cta-caption">系统非常干净，可前往整理大文件与重复图片</span>`
        }
      </div>

      <div id="overview-status-footer-slot">${renderUnifiedStatusFooterHtml(o, state.hardwareData, state.hardwareLoading)}</div>
    `;

    bindUnifiedStatusFooterEvents(document.getElementById("overview-status-footer-slot"));
    bindHealthScoreEvents(container);
    tweenHealthScoreIfChanged(scoreInfo.score);

    container.querySelectorAll("[data-bento-info]").forEach((infoBtn) => {
      infoBtn.onclick = (ev) => {
        ev.stopPropagation();
        const key = infoBtn.getAttribute("data-bento-info");
        const targetPop = container.querySelector(`#bento-popover-${key}`);
        const wasOpen = targetPop && targetPop.classList.contains("is-open");
        closeBentoInfoPopovers();
        if (targetPop && !wasOpen) {
          targetPop.classList.add("is-open");
          const cardEl = typeof targetPop.closest === "function" ? targetPop.closest(".smart-bento-card") : null;
          if (cardEl && cardEl.classList) cardEl.classList.add("has-open-popover");
        }
      };
    });
    const hwBentoBtn = container.querySelector('[data-bento-hardware="1"]');
    if (hwBentoBtn) {
      hwBentoBtn.onclick = openHardwareDetailsModal;
    }

    const smartCleanBtn = document.getElementById("btn-smart-safe-clean");
    if (smartCleanBtn) {
      smartCleanBtn.onclick = () => {
        confirmTrashItems(lowRiskItems, async () => {
          const receipt = await api.trashPaths(
            lowRiskItems.map((i) => i.path),
            "auto_cleanup"
          );
          return async () => {
            closeModal();
            invalidateAfterDataMutation({ invalidateCleanup: true, invalidateOverview: true });
            state.smartReceipt = receipt;
            state.smartScanState = "cleaned";
            state.overview = await api.getOverview().catch(() => state.overview);
            renderOverview();
          };
        });
      };
    }

    container.querySelectorAll("[data-goto]").forEach((btn) => {
      btn.onclick = () => switchView(btn.dataset.goto);
    });
  }

  // ==================== 2. CLEANUP ====================
  function renderChatCleanerModalContent(restoreScrollTop = null) {
    if (!state.chatModalOpen) return;
    const modalBody = document.getElementById("modal-body");
    const modalFooter = document.getElementById("modal-footer");
    if (!modalBody || !modalFooter) return;
    const prevPillsEl = modalBody.querySelector(".chat-app-pills");
    const prevPillsScrollLeft = prevPillsEl ? prevPillsEl.scrollLeft : 0;

    const chat = state.chatAppsData;
    const installedApps = chat ? (chat.apps || []).filter((a) => a.installed) : [];
    const supportedList = chat && Array.isArray(chat.supported_apps) && chat.supported_apps.length
      ? chat.supported_apps
      : [
          { app_id: "wechat", app_name: "微信" },
          { app_id: "wecom", app_name: "企业微信" },
          { app_id: "feishu", app_name: "飞书" },
          { app_id: "dingtalk", app_name: "钉钉" },
          { app_id: "qq", app_name: "QQ" },
          { app_id: "telegram", app_name: "Telegram" },
          { app_id: "slack", app_name: "Slack" },
          { app_id: "discord", app_name: "Discord" },
        ];
    if (
      state.chatActiveApp !== "all"
      && !installedApps.some((a) => a.app_id === state.chatActiveApp)
    ) {
      state.chatActiveApp = "all";
    }

    const allChatItems = installedApps.flatMap((a) => a.items || []);
    const activeAppObj =
      state.chatActiveApp === "all"
        ? null
        : installedApps.find((a) => a.app_id === state.chatActiveApp) || null;
    const filteredItems = allChatItems.filter((it) => {
      if (state.chatActiveApp !== "all" && it.app_id !== state.chatActiveApp) return false;
      if (state.chatTierFilter !== "all" && it.tier !== state.chatTierFilter) return false;
      return true;
    });

    const appPillsHtml = installedApps.length
      ? `
        <div class="chat-app-pills" role="tablist" aria-label="已安装聊天工具">
          <button type="button" class="chat-app-pill ${state.chatActiveApp === "all" ? "active" : ""}" data-chat-app-filter="all">
            <span>全部已安装 (${installedApps.length})</span>
          </button>
          ${installedApps
            .map((app) => {
              const isAct = state.chatActiveApp === app.app_id;
              const statSuffix = app.is_running
                ? " · 运行中"
                : app.reclaimable_bytes > 0
                  ? ` · ${escapeHtml(app.reclaimable_human)}`
                  : "";
              return `
                <button type="button" class="chat-app-pill ${isAct ? "active" : ""}" data-chat-app-filter="${escapeHtml(app.app_id)}">
                  ${app.is_running ? `<span class="status-dot dot-red"></span>` : ""}
                  <span>${escapeHtml(app.app_name)}${statSuffix}</span>
                </button>
              `;
            })
            .join("")}
        </div>
      `
      : "";

    const renderSummaryPanel = () => {
      if (!installedApps.length) return "";
      if (activeAppObj) {
        const app = activeAppObj;
        const total = Math.max(1, app.total_bytes || 0);
        const pctTemp = app.temp_cache_bytes > 0 ? Math.max(3, Math.round((app.temp_cache_bytes / total) * 100)) : 0;
        const pctMedia = app.old_media_bytes > 0 ? Math.max(3, Math.round((app.old_media_bytes / total) * 100)) : 0;
        const pctCore = Math.max(0, 100 - pctTemp - pctMedia);
        return `
          <div class="chat-app-panel">
            <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
              <div class="scan-title-line">
                <strong>${escapeHtml(app.app_name)}</strong>
                <span class="badge badge-muted tabular">共占 ${escapeHtml(app.total_human)}</span>
                ${app.is_estimated ? `<span class="badge badge-muted">估算值</span>` : ""}
                ${
                  app.is_running
                    ? `<span class="badge badge-red"><span class="status-dot dot-red"></span> 运行中 · 请先退出后清理</span>${
                        app.can_graceful_quit
                          ? `<button class="btn btn-sm" data-quit-app-chat="1" data-quit-bid="${escapeHtml(app.bundle_id || "")}" data-quit-name="${escapeHtml(app.running_app || app.app_name)}">优雅退出并刷新</button>`
                          : ""
                      }`
                    : `<span class="badge badge-green">已就绪 · 核心库已锁定</span>`
                }
              </div>
              ${
                app.needs_fda
                  ? `<button class="btn btn-sm btn-primary" data-chat-open-fda="1">前往授权查看</button>`
                  : `<span class="muted tabular">可放心省下 ${escapeHtml(app.reclaimable_human)}</span>`
              }
            </div>
            <div class="chat-bar-track" aria-hidden="true">
              ${pctTemp > 0 ? `<div class="chat-bar-seg" style="width:${pctTemp}%; background:var(--accent);" title="纯临时缓存与日志"></div>` : ""}
              ${pctMedia > 0 ? `<div class="chat-bar-seg" style="width:${pctMedia}%; background:var(--yellow-dot);" title="30 天前大文件与视频"></div>` : ""}
              ${pctCore > 0 ? `<div class="chat-bar-seg" style="width:${pctCore}%; background:var(--green-dot);" title="受保护核心聊天记录与账号配置"></div>` : ""}
            </div>
            <div class="chat-bar-legend tabular">
              <span><span class="legend-dot" style="background:var(--accent);"></span>临时缓存/日志 ${escapeHtml(app.temp_cache_human)}</span>
              <span><span class="legend-dot" style="background:var(--yellow-dot);"></span>30天前媒体 ${escapeHtml(app.old_media_human)}</span>
              <span><span class="legend-dot" style="background:var(--green-dot);"></span>核心聊天库(锁定) ${escapeHtml(app.protected_core_human)}</span>
            </div>
          </div>
        `;
      }

      const aggTotal = installedApps.reduce((s, a) => s + (a.total_bytes || 0), 0);
      const aggTemp = installedApps.reduce((s, a) => s + (a.temp_cache_bytes || 0), 0);
      const aggMedia = installedApps.reduce((s, a) => s + (a.old_media_bytes || 0), 0);
      const aggProtected = installedApps.reduce((s, a) => s + (a.protected_core_bytes || 0), 0);
      const aggReclaim = installedApps.reduce((s, a) => s + (a.reclaimable_bytes || 0), 0);
      const denom = Math.max(1, aggTotal);
      const pctTemp = aggTemp > 0 ? Math.max(3, Math.round((aggTemp / denom) * 100)) : 0;
      const pctMedia = aggMedia > 0 ? Math.max(3, Math.round((aggMedia / denom) * 100)) : 0;
      const pctCore = Math.max(0, 100 - pctTemp - pctMedia);
      const runningApps = installedApps.filter((a) => a.is_running);
      const needsFdaAny = installedApps.some((a) => a.needs_fda);

      return `
        <div class="chat-app-panel">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
            <div class="scan-title-line">
              <strong>已检测到 ${installedApps.length} 款聊天工具</strong>
              <span class="badge badge-muted tabular">总计占用 ${formatSize(aggTotal)}</span>
              ${
                runningApps.length
                  ? runningApps
                      .map((ra) =>
                        ra.can_graceful_quit
                          ? `<button class="btn btn-sm" data-quit-app-chat="1" data-quit-bid="${escapeHtml(ra.bundle_id || "")}" data-quit-name="${escapeHtml(ra.running_app || ra.app_name)}">退出${escapeHtml(ra.app_name)}</button>`
                          : `<span class="badge badge-red"><span class="status-dot dot-red"></span>${escapeHtml(ra.app_name)} 运行中</span>`
                      )
                      .join("")
                  : `<span class="badge badge-green">全部已就绪 · 核心库已锁定</span>`
              }
            </div>
            ${
              needsFdaAny
                ? `<button class="btn btn-sm btn-primary" data-chat-open-fda="1">部分需完全磁盘权限</button>`
                : `<span class="muted tabular">当前可安全省下 ${formatSize(aggReclaim)}</span>`
            }
          </div>
          <div class="chat-bar-track" aria-hidden="true">
            ${pctTemp > 0 ? `<div class="chat-bar-seg" style="width:${pctTemp}%; background:var(--accent);" title="纯临时缓存与日志"></div>` : ""}
            ${pctMedia > 0 ? `<div class="chat-bar-seg" style="width:${pctMedia}%; background:var(--yellow-dot);" title="30 天前大文件与视频"></div>` : ""}
            ${pctCore > 0 ? `<div class="chat-bar-seg" style="width:${pctCore}%; background:var(--green-dot);" title="受保护核心聊天记录与账号配置"></div>` : ""}
          </div>
          <div class="chat-bar-legend tabular">
            <span><span class="legend-dot" style="background:var(--accent);"></span>临时缓存/日志 ${formatSize(aggTemp)}</span>
            <span><span class="legend-dot" style="background:var(--yellow-dot);"></span>30天前媒体 ${formatSize(aggMedia)}</span>
            <span><span class="legend-dot" style="background:var(--green-dot);"></span>核心聊天库(锁定) ${formatSize(aggProtected)}</span>
          </div>
        </div>
      `;
    };

    const panelsHtml = renderSummaryPanel();

    const itemsHtml = state.chatLoading
      ? `<div class="card empty-state" style="padding:26px;"><span class="btn-spinner"></span> 正在安全统计聊天工具空间分布（聊天记录数据库绝对锁定）…</div>`
      : state.chatError && !chat
        ? `<div class="card empty-state" style="padding:24px; display:flex; flex-direction:column; align-items:center; gap:10px;">
             <div>${escapeHtml(state.chatError)}</div>
             <div style="display:flex; gap:8px;">
               <button class="btn btn-sm" id="btn-chat-modal-retry">${icons.refresh} 重试</button>
               <button class="btn btn-sm btn-primary" data-chat-open-fda="1">前往授权</button>
             </div>
           </div>`
        : !installedApps.length
          ? `<div class="card empty-state" style="padding:26px; display:flex; flex-direction:column; align-items:center; gap:8px;">
               <div style="font-weight:600;">未检测到已安装支持的聊天工具</div>
               <div class="muted" style="font-size:12.5px;">支持：${escapeHtml(supportedList.map((s) => s.app_name).join("、"))}</div>
             </div>`
          : filteredItems.length
            ? filteredItems
                .map((item, cidx) => {
                  const checked = state.chatSelected.has(item.path) && !item.is_blocked;
                  const badgeHtml =
                    item.tier === "temp_cache"
                      ? `<span class="badge badge-muted"><span class="status-dot dot-green"></span> 纯缓存/日志 · 放心</span>`
                      : `<span class="badge badge-muted"><span class="status-dot dot-yellow"></span> 30 天前媒体 · 默认不选</span>`;
                  return `
                    <div class="scan-row ${item.is_blocked ? "blocked" : ""}" data-item-path="${escapeHtml(item.path)}">
                      <div class="scan-left">
                        <input type="checkbox" class="chat-cb" data-chatidx="${cidx}" ${checked ? "checked" : ""} ${
                    item.is_blocked ? "disabled" : ""
                  } />
                        <div style="min-width:0; flex:1;">
                          <div class="scan-title-line">
                            <span class="badge badge-blue">${escapeHtml(item.app_name)}</span>
                            <span>${escapeHtml(item.name)}</span>
                            ${badgeHtml}
                          </div>
                          <div class="path-crumb" title="${escapeHtml(item.path)}">${escapeHtml(formatPathBreadcrumb(item.path))}</div>
                          <div class="scan-explain">${escapeHtml(joinExplain(item.what_is_it, item.after_delete))}</div>
                          ${
                            item.block_reason
                              ? `<div class="scan-explain" style="color:var(--red);">已自动锁定：${escapeHtml(item.block_reason)}</div>`
                              : ""
                          }
                        </div>
                      </div>
                      <div class="scan-right">
                        <div class="size-tag">${item.size_human}</div>
                        <div class="row-actions">
                          ${
                            item.is_image
                              ? `<button class="icon-action-btn" data-chat-preview="${cidx}" title="预览图片">${icons.eye} <span>预览</span></button>`
                              : ""
                          }
                          <button class="icon-action-btn" data-chat-reveal="${cidx}" title="在访达中定位">${icons.folder} <span>定位</span></button>
                        </div>
                      </div>
                    </div>
                  `;
                })
                .join("")
            : `<div class="card empty-state" style="padding:22px;">当前筛选条件下暂未发现可安全清理的聊天临时缓存或超期大文件。</div>`;

    const tierToolbarHtml = installedApps.length
      ? `
        <div class="chat-filter-toolbar">
          <div class="chat-tier-pills">
            <button type="button" class="chat-app-pill ${state.chatTierFilter === "all" ? "active" : ""}" data-chat-tier-filter="all">全部类型</button>
            <button type="button" class="chat-app-pill ${state.chatTierFilter === "temp_cache" ? "active" : ""}" data-chat-tier-filter="temp_cache">纯缓存与日志</button>
            <button type="button" class="chat-app-pill ${state.chatTierFilter === "old_media" ? "active" : ""}" data-chat-tier-filter="old_media">30 天前媒体</button>
          </div>
          <button class="btn btn-sm" id="btn-chat-modal-refresh" ${state.chatLoading ? "disabled" : ""}>${icons.refresh} 重新统计</button>
        </div>
      `
      : "";

    modalBody.innerHTML = `
      <div class="chat-modal-top">
        ${appPillsHtml}
        ${panelsHtml}
        ${tierToolbarHtml}
        <div class="chat-tip-banner" style="justify-content:space-between; flex-wrap:wrap;">
          <div style="display:flex; align-items:center; gap:8px; min-width:0;">
            <span>💡</span>
            <span>${escapeHtml((chat && chat.tip) || "铁律锁定聊天记录数据库与账号登录文件；APFS 共享块文件实际释放空间可能略有浮动")}</span>
          </div>
          ${!installedApps.length ? `<button class="btn btn-sm" id="btn-chat-modal-refresh" ${state.chatLoading ? "disabled" : ""}>${icons.refresh} 重新统计</button>` : ""}
        </div>
      </div>
      <div class="chat-modal-scroll">${itemsHtml}</div>
    `;

    const updateChatModalFooterOnly = () => {
      const selectedItems = allChatItems.filter(
        (i) => state.chatSelected.has(i.path) && !i.is_blocked
      );
      const selectableTemp = filteredItems.filter(
        (it) => it.tier === "temp_cache" && !it.is_blocked
      );
      const selBytes = selectedItems.reduce((s, x) => s + (x.size_bytes || 0), 0);
      modalFooter.innerHTML = `
        <div class="muted tabular" style="margin-right:auto;">
          已选专清 <strong>${selectedItems.length}</strong> 项 · 预计移入废纸篓 <strong>${formatSize(selBytes)}</strong>
        </div>
        <div style="display:flex; gap:8px; flex-wrap:wrap;">
          <button class="btn btn-sm" id="btn-chat-select-temp" ${!selectableTemp.length || state.chatLoading ? "disabled" : ""}>仅选纯缓存与日志</button>
          <button class="btn btn-sm" id="btn-chat-clear" ${!allChatItems.length || state.chatLoading ? "disabled" : ""}>清空勾选</button>
          <button class="btn btn-danger btn-sm" id="btn-chat-trash" ${
            selectedItems.length === 0 || state.chatLoading ? "disabled" : ""
          }>${icons.trash} 安全移入废纸篓 (${selectedItems.length})</button>
        </div>
      `;
      const chatSelTempBtn = document.getElementById("btn-chat-select-temp");
      if (chatSelTempBtn) {
        chatSelTempBtn.onclick = () => {
          filteredItems.forEach((it) => {
            if (it.tier === "temp_cache" && !it.is_blocked) {
              state.chatSelected.add(it.path);
            } else {
              state.chatSelected.delete(it.path);
            }
          });
          modalBody.querySelectorAll(".chat-cb").forEach((cb) => {
            const it = filteredItems[Number(cb.dataset.chatidx)];
            if (it && !it.is_blocked) cb.checked = state.chatSelected.has(it.path);
          });
          updateChatModalFooterOnly();
        };
      }
      const chatClearBtn = document.getElementById("btn-chat-clear");
      if (chatClearBtn) {
        chatClearBtn.onclick = () => {
          state.chatSelected.clear();
          modalBody.querySelectorAll(".chat-cb").forEach((cb) => {
            cb.checked = false;
          });
          updateChatModalFooterOnly();
        };
      }
      const chatTrashBtn = document.getElementById("btn-chat-trash");
      if (chatTrashBtn) {
        chatTrashBtn.onclick = () => {
          const chosen = allChatItems.filter((i) => state.chatSelected.has(i.path) && !i.is_blocked);
          const scroller = modalBody.querySelector(".chat-modal-scroll");
          const savedScroll = scroller ? scroller.scrollTop : 0;
          confirmTrashItems(
            chosen,
            async () => {
              const receipt = await api.trashPaths(chosen.map((x) => x.path), "chat_cleanup");
              return async () => {
                closeModal({ skipRestoreParent: true });
                showCombinedReceipt([receipt], async () => {
                  await loadChatAppsAsync(true);
                  if (state.view === "cleanup") {
                    renderCleanupView();
                  }
                });
              };
            },
            { restoreParent: () => openChatCleanerModal(savedScroll) }
          );
        };
      }
    };

    updateChatModalFooterOnly();

    modalBody.querySelectorAll("[data-chat-app-filter]").forEach((btn) => {
      btn.onclick = () => {
        state.chatActiveApp = btn.getAttribute("data-chat-app-filter") || "all";
        renderChatCleanerModalContent(0);
      };
    });
    modalBody.querySelectorAll("[data-chat-tier-filter]").forEach((btn) => {
      btn.onclick = () => {
        state.chatTierFilter = btn.getAttribute("data-chat-tier-filter") || "all";
        renderChatCleanerModalContent(0);
      };
    });

    const refreshModalBtn = document.getElementById("btn-chat-modal-refresh");
    if (refreshModalBtn) {
      refreshModalBtn.onclick = () => loadChatAppsAsync(true);
    }
    const retryModalBtn = document.getElementById("btn-chat-modal-retry");
    if (retryModalBtn) {
      retryModalBtn.onclick = () => loadChatAppsAsync(true);
    }
    modalBody.querySelectorAll("[data-chat-open-fda]").forEach((btn) => {
      btn.onclick = () =>
        api
          .openFdaSettings()
          .then(() => showToast("请前往系统设置授予完全磁盘访问权限"))
          .catch(() => showToast("未能打开系统设置"));
    });
    modalBody.querySelectorAll("[data-quit-app-chat]").forEach((btn) => {
      btn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        handleGracefulQuit(btn, {
          bundleId: btn.getAttribute("data-quit-bid") || null,
          appName: btn.getAttribute("data-quit-name") || null,
          onExited: () => loadChatAppsAsync(true),
        });
      };
    });
    modalBody.querySelectorAll(".chat-cb").forEach((cb) => {
      cb.onchange = () => {
        const it = filteredItems[Number(cb.dataset.chatidx)];
        if (!it || it.is_blocked) return;
        if (cb.checked) state.chatSelected.add(it.path);
        else state.chatSelected.delete(it.path);
        updateChatModalFooterOnly();
      };
    });
    modalBody.querySelectorAll("[data-chat-reveal]").forEach((btn) => {
      btn.onclick = () => {
        const it = filteredItems[Number(btn.dataset.chatReveal)];
        if (it) revealByPath(it.path);
      };
    });
    modalBody.querySelectorAll("[data-chat-preview]").forEach((btn) => {
      btn.onclick = () => {
        const it = filteredItems[Number(btn.dataset.chatPreview)];
        if (!it) return;
        const scroller = modalBody.querySelector(".chat-modal-scroll");
        const savedScroll = scroller ? scroller.scrollTop : 0;
        openImageLightbox(
          { name: it.name, path: it.path, mtime_iso: "" },
          { restoreParent: () => openChatCleanerModal(savedScroll) }
        );
      };
    });

    const nextPillsEl = modalBody.querySelector(".chat-app-pills");
    if (nextPillsEl) {
      nextPillsEl.scrollLeft = prevPillsScrollLeft;
      const activePill = nextPillsEl.querySelector(".chat-app-pill.active");
      if (activePill && typeof activePill.scrollIntoView === "function") {
        activePill.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    }
    if (restoreScrollTop !== null && Number.isFinite(restoreScrollTop)) {
      const scroller = modalBody.querySelector(".chat-modal-scroll");
      if (scroller) scroller.scrollTop = restoreScrollTop;
    }
  }

  function openChatCleanerModal(restoreScrollTop = 0) {
    openModal("聊天工具专清", "", "", "modal-chat");
    renderChatCleanerModalContent(restoreScrollTop);
    if (!state.chatAppsData && !state.chatLoading && !state.chatError) {
      loadChatAppsAsync(false);
    }
  }

  const CLEANUP_CATEGORY_SHORT_LABELS = {
    app_cache: "应用缓存",
    app_residuals: "媒体与更新",
    user_logs: "系统日志",
    proxy_logs: "代理日志",
    old_installers: "安装包",
    dev_ai_cache: "开发与 AI",
  };

  function renderTopbarChatCleanerBtnHtml() {
    const chat = state.chatAppsData;
    const suffix = state.chatLoading && !chat
      ? " (检测中…)"
      : chat && chat.total_reclaimable_human && chat.total_reclaimable_bytes > 0
        ? ` (${escapeHtml(chat.total_reclaimable_human)})`
        : "";
    return `
      <button type="button" class="btn btn-topbar-chat" id="btn-topbar-chat-cleaner" title="查看与清理聊天工具临时缓存与超期媒体（聊天记录绝对锁定）">
        ${icons.messageCircle} <span>聊天工具专清${suffix}</span>
      </button>
    `;
  }

  function updateChatCleanerSlot() {
    const topChatBtn = document.getElementById("btn-topbar-chat-cleaner");
    if (topChatBtn && state.view === "cleanup") {
      const chat = state.chatAppsData;
      const suffix = state.chatLoading && !chat
        ? " (检测中…)"
        : chat && chat.total_reclaimable_human && chat.total_reclaimable_bytes > 0
          ? ` (${escapeHtml(chat.total_reclaimable_human)})`
          : "";
      topChatBtn.innerHTML = `${icons.messageCircle} <span>聊天工具专清${suffix}</span>`;
    }
    if (state.chatModalOpen) {
      renderChatCleanerModalContent();
    }
  }

  async function loadChatAppsAsync(force = false) {
    if (!force && state.chatLoading) return;
    if (state.chatScanController) {
      const prevChatScanId = state.chatScanId;
      try {
        state.chatScanController.abort();
      } catch (_err) {
        // Ignore abort
      }
      if (prevChatScanId) {
        api.cancelScan(prevChatScanId);
      }
    }
    const epoch = state.viewEpoch;
    const seq = (state.chatScanSeq || 0) + 1;
    state.chatScanSeq = seq;
    const chatScanId = `chat_${seq}`;
    const controller = new AbortController();
    state.chatScanController = controller;
    state.chatScanId = chatScanId;
    state.chatLoading = true;
    state.chatError = null;
    if (epoch === state.viewEpoch && state.view === "cleanup") {
      updateChatCleanerSlot();
    }

    try {
      const chatRes = await api.scanChatApps(controller.signal, chatScanId);
      if (state.chatScanSeq !== seq) return;
      state.chatScanController = null;
      state.chatScanId = null;
      state.chatLoading = false;
      state.chatError = null;
      state.chatAppsData = chatRes;
      state.chatSelected.clear();
      if (chatRes && Array.isArray(chatRes.apps)) {
        chatRes.apps.forEach((a) => {
          (a.items || []).forEach((it) => {
            if (it.default_checked && !it.is_blocked) {
              state.chatSelected.add(it.path);
            }
          });
        });
      }
      if (epoch === state.viewEpoch && state.view === "cleanup") {
        updateChatCleanerSlot();
      }
    } catch (err) {
      if (state.chatScanSeq !== seq) return;
      state.chatScanController = null;
      state.chatScanId = null;
      state.chatLoading = false;
      if (err && err.isAbort) {
        if (epoch === state.viewEpoch && state.view === "cleanup") {
          updateChatCleanerSlot();
        }
        return;
      }
      state.chatError = (err && err.message) || "未能读取聊天工具空间分布";
      if (epoch === state.viewEpoch && state.view === "cleanup") {
        updateChatCleanerSlot();
      }
    }
  }

  function renderCleanupRow(item, idxAttrName, idxVal) {
    const checked = state.cleanupSelected.has(item.path) && !item.is_blocked;
    const singleBadge = item.running_app
      ? `<span class="badge badge-red"><span class="status-dot dot-red"></span> 使用中：${escapeHtml(item.running_app)}</span>`
      : item.is_system_resident
        ? `<span class="badge badge-muted">系统常驻</span>`
        : item.risk_level === "low"
          ? `<span class="badge badge-muted"><span class="status-dot dot-green"></span> 放心清理</span>`
          : `<span class="badge badge-muted"><span class="status-dot dot-yellow"></span> 建议核对</span>`;
    const crumb = formatPathBreadcrumb(item.path);
    const lockTitle = item.block_reason || (item.running_app ? `${item.running_app} 正在运行，已锁定保护` : "受系统保护");
    const leftIndicator = item.is_blocked
      ? `<span class="space-lock-cell" title="${escapeHtml(lockTitle)}" aria-label="受保护">${icons.lock}</span>`
      : `<input type="checkbox" class="cleanup-cb" ${idxAttrName}="${idxVal}" ${checked ? "checked" : ""} aria-label="选择 ${escapeHtml(item.name)}" />`;
    const quitBtnHtml =
      item.running_app && item.is_blocked && item.can_graceful_quit && !item.is_system_resident
        ? `<button type="button" class="btn btn-sm" data-quit-app-cleanup="1" data-quit-bid="${escapeHtml(item.running_bundle_id || "")}" data-quit-name="${escapeHtml(item.running_app)}">优雅退出</button>`
        : "";
    const detailNotes = [
      joinExplain(item.what_is_it, item.after_delete),
      item.block_reason ? `已自动保护：${item.block_reason}` : "",
    ].filter(Boolean);
    const isExpanded = state.cleanupExpandedPaths.has(item.path);
    return `
      <div class="scan-row is-cleanup-compact ${item.is_blocked ? "blocked" : ""}" data-item-path="${escapeHtml(item.path)}">
        <div class="cleanup-row-main">
          <div class="scan-left">
            ${leftIndicator}
            <div style="min-width:0; flex:1;">
              <div class="cleanup-row-line1">
                <span class="cleanup-row-name">${escapeHtml(item.name)}</span>
                ${singleBadge}
              </div>
              <div class="cleanup-row-line2">
                <span class="cleanup-row-summary" title="${escapeHtml(item.path)}">${escapeHtml(crumb)}</span>
                <button type="button" class="cleanup-detail-toggle" data-c-detail-toggle="1" aria-expanded="${isExpanded ? "true" : "false"}">${isExpanded ? "收起 ▴" : "详情 ▾"}</button>
              </div>
            </div>
          </div>
          <div class="scan-right">
            <div class="size-tag">${item.size_human}</div>
            <div class="row-actions">
              ${quitBtnHtml}
              <button type="button" class="icon-action-btn" data-c-reveal-path="${escapeHtml(item.path)}" title="在访达中定位">${icons.folder} <span>定位</span></button>
              <button type="button" class="icon-action-btn" data-c-exclude-path="${escapeHtml(item.path)}" title="加入永久排除列表">${icons.ban} <span>排除</span></button>
            </div>
          </div>
        </div>
        <div class="cleanup-row-drawer ${isExpanded ? "" : "hidden"}">
          ${detailNotes
            .map((line, lidx) =>
              lidx === 1
                ? `<div style="color:var(--red);">${escapeHtml(line)}</div>`
                : `<div>${escapeHtml(line)}</div>`
            )
            .join("")}
          <div class="mono" style="font-size:11.2px; color:var(--text-muted); word-break:break-all;">${escapeHtml(item.path)}</div>
        </div>
      </div>
    `;
  }

  function bindCleanupDetailToggles(rootEl) {
    if (!rootEl) return;
    rootEl.querySelectorAll("[data-c-detail-toggle]").forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const row = typeof btn.closest === "function" ? btn.closest(".scan-row") : null;
        const drawer = row ? row.querySelector(".cleanup-row-drawer") : null;
        if (!drawer) return;
        const willOpen = drawer.classList.contains("hidden");
        const itemPath = row.getAttribute("data-item-path");
        if (itemPath) {
          if (willOpen) state.cleanupExpandedPaths.add(itemPath);
          else state.cleanupExpandedPaths.delete(itemPath);
        }
        drawer.classList.toggle("hidden", !willOpen);
        btn.setAttribute("aria-expanded", willOpen ? "true" : "false");
        btn.textContent = willOpen ? "收起 ▴" : "详情 ▾";
      };
    });
  }

  function renderCleanupView() {
    const actions = document.getElementById("topbar-actions");
    const container = document.getElementById("view-container");
    const subtitleEl = document.getElementById("view-subtitle");
    if (!state.cleanupData) {
      if (subtitleEl) subtitleEl.textContent = VIEW_META.cleanup.subtitle;
      actions.innerHTML = "";
      renderActionDock("");
      if (state.cleanupScanning) {
        return;
      }
      actions.innerHTML = renderTopbarChatCleanerBtnHtml();
      const topChatBtn = document.getElementById("btn-topbar-chat-cleaner");
      if (topChatBtn) {
        topChatBtn.onclick = () => openChatCleanerModal();
      }
      const cleanupStageHtml = renderImmersiveStageHtml({
        emblemKey: "cleanup",
        stageClass: "cleanup-launchpad",
        title: "按需扫描垃圾与缓存",
        desc: "仅在您主动点击后开始磁盘扫描。全程仅移入 macOS 废纸篓，自动锁定运行中软件、浏览器登录态与代理配置。",
        features: [
          { icon: icons.featSparkles, text: "应用纯缓存、浏览器磁盘缓存与系统安全日志" },
          { icon: icons.featDev, text: "Xcode、Homebrew、uv/pip/npm/Gradle 与 AI 模型缓存" },
          { icon: icons.featLock, text: "Docker 虚拟盘、iOS 整机备份与 Xcode 归档仅只读提示" },
        ],
        ctaId: "btn-start-cleanup-inline",
        ctaLabel: "扫描",
        ctaAria: "开始扫描垃圾与缓存",
      });
      container.innerHTML = cleanupStageHtml;
      bindStageParallax(container);
      document.getElementById("btn-start-cleanup-inline").onclick = runCleanupScan;
      return;
    }

    const d = state.cleanupData;
    const actionableItems = d.items.filter((i) => !i.is_system_resident);
    const residentItems = d.items.filter((i) => i.is_system_resident);
    const residentBytes = residentItems.reduce((s, i) => s + i.size_bytes, 0);
    if (subtitleEl) {
      subtitleEl.textContent = `共 ${actionableItems.length} 项 · 可考虑清理 ${d.total_reclaimable_human} · 全部仅移入废纸篓`;
    }
    if (d.needs_fda) {
      renderFdaBanner(true, "部分受隐私保护的备份或容器目录需要完全磁盘访问权限后才能完整检测（授权后重启 Klear 生效）。");
    } else {
      renderFdaBanner(false);
    }

    if (state.cleanupScanning) {
      actions.innerHTML = "";
    } else {
      actions.innerHTML = `
        ${renderTopbarChatCleanerBtnHtml()}
        <button class="btn" id="btn-scan-cleanup">${icons.refresh} 重新扫描</button>
      `;
      const topChatBtn = document.getElementById("btn-topbar-chat-cleaner");
      if (topChatBtn) {
        topChatBtn.onclick = () => openChatCleanerModal();
      }
      document.getElementById("btn-scan-cleanup").onclick = runCleanupScan;
    }

    const nonEmptyCats = d.categories.filter((c) => Number(c.count) > 0);
    if (state.cleanupCategory !== "all" && !nonEmptyCats.some((c) => c.key === state.cleanupCategory)) {
      state.cleanupCategory = "all";
    }

    const getFilteredCleanupItems = () => {
      const catList =
        state.cleanupCategory === "all"
          ? actionableItems
          : actionableItems.filter((i) => i.category === state.cleanupCategory);
      const q = normSearch(state.cleanupQuery).trim();
      if (!q) return catList;
      return catList.filter((i) => {
        const hay = normSearch(`${i.name || ""} ${i.path || ""} ${i.category_label || ""} ${i.what_is_it || ""}`);
        return hay.includes(q);
      });
    };

    const catPills = [
      `<button class="cat-pill ${state.cleanupCategory === "all" ? "active" : ""}" data-cat="all">全部 (${actionableItems.length})</button>`,
      ...nonEmptyCats.map((c) => {
        const shortLabel = CLEANUP_CATEGORY_SHORT_LABELS[c.key] || c.label;
        return `<button class="cat-pill ${state.cleanupCategory === c.key ? "active" : ""}" data-cat="${c.key}" title="${escapeHtml(c.label)} · ${escapeHtml(c.size_human)}">${escapeHtml(shortLabel)} (${c.count})</button>`;
      }),
    ].join("");

    const residentDrawerHtml = residentItems.length
      ? `
        <details class="uncertain-drawer">
          <summary class="uncertain-drawer-summary">
            <span>系统常驻受保护缓存与日志（一般无需手动处理 · 共 <strong class="tabular">${residentItems.length}</strong> 项 · ${formatSize(residentBytes)}）</span>
            <span class="muted">点击展开查看 ▾</span>
          </summary>
          <div class="item-list">
            ${residentItems.map((item, ridx) => renderCleanupRow(item, "data-ridx", ridx)).join("")}
          </div>
        </details>
      `
      : "";

    const notices = Array.isArray(d.read_only_notices) ? d.read_only_notices : [];
    const noticesTotalBytes = notices.reduce((sum, n) => sum + (Number(n && n.size_bytes) || 0), 0);
    const dockerNoticesHtml = notices.length
      ? `
        <details class="readonly-notices-drawer" id="cleanup-readonly-drawer" ${state.cleanupReadonlyOpen ? "open" : ""}>
          <summary class="readonly-notices-summary">
            <span class="readonly-notices-summary-main">
              ${icons.lock}
              <span>大型只读空间提示：<strong>${escapeHtml(notices[0].title)} ${escapeHtml(notices[0].size_human)}</strong>${notices.length > 1 ? ` 等 ${notices.length} 项 · 共 ${escapeHtml(formatSize(noticesTotalBytes))}` : ""}（受保护不删）</span>
            </span>
            <span class="readonly-notices-toggle">${state.cleanupReadonlyOpen ? "收起 ▴" : "展开查看 ▾"}</span>
          </summary>
          <div class="readonly-notices-body">
            ${notices
              .map((n, nidx) => {
                const badgeLabel = n.kind_label || "只读提示";
                const copyBtnHtml = n.command
                  ? `<button class="btn btn-sm" data-docker-copy="${nidx}">${icons.copy} 复制清理命令</button>`
                  : "";
                const metaHtml = n.meta
                  ? `<div class="muted tabular" style="margin-top:3px; font-size:12px;">${escapeHtml(n.meta)}</div>`
                  : "";
                return `
                  <div class="docker-notice-card" data-notice-kind="${escapeHtml(n.kind || "readonly")}">
                    <div style="min-width:0; flex:1;">
                      <div class="scan-title-line">
                        <span class="badge badge-muted">${icons.lock} ${escapeHtml(badgeLabel)}</span>
                        <span>${escapeHtml(n.title)}</span>
                        <strong class="tabular">${escapeHtml(n.size_human)}</strong>
                        ${n.logical_size_human ? `<span class="muted tabular">(上限 ${escapeHtml(n.logical_size_human)})</span>` : ""}
                      </div>
                      ${metaHtml}
                      <div class="muted" style="margin-top:4px;">${escapeHtml(n.tip)}</div>
                    </div>
                    <div class="docker-notice-actions">
                      ${copyBtnHtml}
                      <button class="icon-action-btn" data-docker-reveal="${nidx}" title="在访达中定位">${icons.folder} <span>定位</span></button>
                    </div>
                  </div>
                `;
              })
              .join("")}
          </div>
        </details>
      `
      : "";

    container.innerHTML = `
      ${dockerNoticesHtml}
      <div class="sticky-bar">
        <div class="cleanup-filter-bar">
          <div class="category-tabs">${catPills}</div>
          <input class="text-input cleanup-search-input" id="cleanup-search-input" value="${escapeHtml(state.cleanupQuery || "")}" placeholder="筛选名称或路径…" />
        </div>
      </div>
      <div id="cleanup-list-slot" style="display:flex; flex-direction:column; gap:10px;"></div>
      ${residentDrawerHtml}
    `;

    const roDrawer = document.getElementById("cleanup-readonly-drawer");
    if (roDrawer) {
      roDrawer.ontoggle = () => {
        state.cleanupReadonlyOpen = Boolean(roDrawer.open);
        const lbl = roDrawer.querySelector(".readonly-notices-toggle");
        if (lbl) lbl.textContent = roDrawer.open ? "收起 ▴" : "展开查看 ▾";
      };
    }

    container.querySelectorAll("[data-docker-copy]").forEach((btn) => {
      btn.onclick = async () => {
        const notice = d.read_only_notices[Number(btn.dataset.dockerCopy)];
        if (!notice) return;
        const ok = await copyPlainText(notice.command || "docker system prune");
        showToast(ok ? `已复制命令「${notice.command || "docker system prune"}」` : "未能写入剪贴板，请在终端运行 docker system prune");
      };
    });
    container.querySelectorAll("[data-docker-reveal]").forEach((btn) => {
      btn.onclick = () => {
        const notice = d.read_only_notices[Number(btn.dataset.dockerReveal)];
        if (notice && notice.path) revealByPath(notice.path);
      };
    });

    const updateCleanupDockOnly = () => {
      const filtered = getFilteredCleanupItems();
      let selectedBytes = 0;
      let selectedCount = 0;
      actionableItems.forEach((item) => {
        if (state.cleanupSelected.has(item.path) && !item.is_blocked) {
          selectedBytes += item.size_bytes;
          selectedCount += 1;
        }
      });

      const isScopedFilter = state.cleanupCategory !== "all" || Boolean((state.cleanupQuery || "").trim());
      const selectLowRiskLabel = isScopedFilter ? "全选当前分类放心项" : "全选放心清理项";

      renderActionDock(`
        <div class="dock-summary">
          <span class="status-dot ${selectedCount > 0 ? "dot-blue" : "dot-muted"}"></span>
          <span>已选 <strong>${selectedCount}</strong> 项 · 预计移入废纸篓 <strong>${formatSize(selectedBytes)}</strong></span>
        </div>
        <div class="dock-actions">
          <button class="btn btn-sm" id="btn-select-low-risk">${selectLowRiskLabel}</button>
          <button class="btn btn-sm" id="btn-clear-cleanup-sel">取消全选</button>
          <button class="btn btn-danger" id="btn-trash-cleanup" ${selectedCount === 0 ? "disabled" : ""}>${icons.trash} 移入废纸篓 (${selectedCount})</button>
        </div>
      `);

      const syncVisibleCleanupCheckboxes = () => {
        container.querySelectorAll(".cleanup-cb").forEach((cb) => {
          const row = typeof cb.closest === "function" ? cb.closest("[data-item-path]") : null;
          const p = row ? row.getAttribute("data-item-path") : "";
          if (p) cb.checked = state.cleanupSelected.has(p);
        });
      };

      const selectLowBtn = document.getElementById("btn-select-low-risk");
      if (selectLowBtn) {
        selectLowBtn.onclick = () => {
          const scopeList = isScopedFilter ? filtered : actionableItems;
          if (!isScopedFilter) {
            state.cleanupSelected.clear();
          }
          let added = 0;
          scopeList.forEach((i) => {
            if (i.risk_level === "low" && !i.is_blocked && !i.is_system_resident && !i.running_app) {
              if (!state.cleanupSelected.has(i.path)) added += 1;
              state.cleanupSelected.add(i.path);
            }
          });
          if (isScopedFilter) {
            showToast(added > 0 ? `已勾选当前分类下 ${added} 个放心清理项` : "当前可见分类中的放心清理项已全部勾选");
          }
          syncVisibleCleanupCheckboxes();
          updateCleanupDockOnly();
        };
      }
      const clearSelBtn = document.getElementById("btn-clear-cleanup-sel");
      if (clearSelBtn) {
        clearSelBtn.onclick = () => {
          state.cleanupSelected.clear();
          syncVisibleCleanupCheckboxes();
          updateCleanupDockOnly();
        };
      }
      const trashCleanupBtn = document.getElementById("btn-trash-cleanup");
      if (trashCleanupBtn) {
        trashCleanupBtn.onclick = () => {
          const selectedItems = actionableItems.filter(
            (i) => state.cleanupSelected.has(i.path) && !i.is_blocked
          );
          confirmTrashItems(selectedItems, async () => {
            const proxyLogs = selectedItems.filter((i) => i.scope === "proxy_log_cleanup").map((i) => i.path);
            const normalPaths = selectedItems.filter((i) => i.scope !== "proxy_log_cleanup").map((i) => i.path);
            const receipts = [];
            if (normalPaths.length) receipts.push(await api.trashPaths(normalPaths, "auto_cleanup"));
            if (proxyLogs.length) receipts.push(await api.trashPaths(proxyLogs, "proxy_log_cleanup"));
            return async () => {
              closeModal();
              const trashed = receipts.flatMap((r) =>
                (r.results || []).filter((x) => x.status === "trashed").map((x) => x.real_path || x.path)
              );
              await animateRemovedRows(trashed);
              showCombinedReceipt(receipts, async () => runCleanupScan());
            };
          });
        };
      }
    };

    const renderCleanupListAndDock = () => {
      const listSlot = document.getElementById("cleanup-list-slot");
      if (state.view !== "cleanup" || !listSlot) return;
      const filtered = getFilteredCleanupItems();
      const visibleItems = filtered.slice(0, state.cleanupVisibleLimit);
      const hasMore = filtered.length > visibleItems.length;
      const rowsHtml = visibleItems.length
        ? visibleItems.map((item, idx) => renderCleanupRow(item, "data-cidx", idx)).join("")
        : `<div class="card empty-state">${(state.cleanupQuery || "").trim() ? "当前筛选条件下没有匹配的清理项" : "当前分类下暂无可清理项"}</div>`;

      if (listSlot) {
        listSlot.innerHTML = `
          <div class="item-list">${rowsHtml}</div>
          ${
            hasMore
              ? `<div class="load-more-row"><button class="btn" id="btn-cleanup-more">展开更多 (还有 ${filtered.length - visibleItems.length} 项)</button></div>`
              : ""
          }
        `;
        applyRestoredRowHighlight(listSlot);
      }

      const bindScopeRoot = listSlot || container;
      bindScopeRoot.querySelectorAll(".cleanup-cb").forEach((cb) => {
        cb.onchange = () => {
          const item = cb.hasAttribute("data-cidx")
            ? visibleItems[Number(cb.getAttribute("data-cidx"))]
            : residentItems[Number(cb.getAttribute("data-ridx"))];
          if (!item) return;
          if (cb.checked) state.cleanupSelected.add(item.path);
          else state.cleanupSelected.delete(item.path);
          updateCleanupDockOnly();
        };
      });
      bindScopeRoot.querySelectorAll("[data-c-reveal-path]").forEach((btn) => {
        btn.onclick = () => revealByPath(btn.getAttribute("data-c-reveal-path"));
      });
      bindScopeRoot.querySelectorAll("[data-c-exclude-path]").forEach((btn) => {
        btn.onclick = () => excludeByPath(btn.getAttribute("data-c-exclude-path"), runCleanupScan);
      });
      bindScopeRoot.querySelectorAll("[data-quit-app-cleanup]").forEach((btn) => {
        btn.onclick = (e) => {
          e.preventDefault();
          e.stopPropagation();
          handleGracefulQuit(btn, {
            bundleId: btn.getAttribute("data-quit-bid") || null,
            appName: btn.getAttribute("data-quit-name") || null,
            onExited: () => runCleanupScan(),
          });
        };
      });

      bindCleanupDetailToggles(bindScopeRoot);
      const moreBtn = document.getElementById("btn-cleanup-more");
      if (moreBtn) {
        moreBtn.onclick = () => {
          state.cleanupVisibleLimit += PAGE_SIZE_ITEMS;
          renderCleanupListAndDock();
        };
      }

      updateCleanupDockOnly();
    };

    renderCleanupListAndDock();

    container.querySelectorAll(".uncertain-drawer .cleanup-cb").forEach((cb) => {
      cb.onchange = () => {
        const item = residentItems[Number(cb.getAttribute("data-ridx"))];
        if (!item) return;
        if (cb.checked) state.cleanupSelected.add(item.path);
        else state.cleanupSelected.delete(item.path);
        updateCleanupDockOnly();
      };
    });
    container.querySelectorAll(".uncertain-drawer [data-c-reveal-path]").forEach((btn) => {
      btn.onclick = () => revealByPath(btn.getAttribute("data-c-reveal-path"));
    });
    container.querySelectorAll(".uncertain-drawer [data-c-exclude-path]").forEach((btn) => {
      btn.onclick = () => excludeByPath(btn.getAttribute("data-c-exclude-path"), runCleanupScan);
    });

    bindCleanupDetailToggles(container.querySelector(".uncertain-drawer"));
    container.querySelectorAll("[data-cat]").forEach((btn) => {
      btn.onclick = () => {
        state.cleanupCategory = btn.dataset.cat;
        state.cleanupVisibleLimit = PAGE_SIZE_ITEMS;
        container.querySelectorAll("[data-cat]").forEach((b) => {
          b.classList.toggle("active", b === btn);
        });
        renderCleanupListAndDock();
      };
    });
    const searchInput = document.getElementById("cleanup-search-input");
    if (searchInput) {
      bindDebouncedSearch(searchInput, (val) => {
        state.cleanupQuery = val;
        state.cleanupVisibleLimit = PAGE_SIZE_ITEMS;
        renderCleanupListAndDock();
      });
    }
  }

  async function runCleanupScan() {
    const token = beginScanToken();
    const epoch = token.epoch;
    state.cleanupScanning = true;
    const actions = document.getElementById("topbar-actions");
    if (actions) actions.innerHTML = "";
    renderActionDock("");
    const container = document.getElementById("view-container");
    renderScanningOrb(
      "正在扫描垃圾与缓存…",
      "按需核查应用缓存、开发构建产物与聊天工具临时文件，聊天库与代理配置全程锁定",
      async () => {
        state.cleanupScanning = false;
        const stoppedChatScanId = state.chatScanId;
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
        if (stoppedChatScanId) {
          api.cancelScan(stoppedChatScanId);
        }
        await cancelActiveScan(true, token.scanId);
        if (epoch !== state.viewEpoch || state.view !== "cleanup") return;
        renderCleanupView();
        showToast("已停止当前扫描");
      },
      container,
      {
        emblemKey: "cleanup",
        stages: [
          "正在检索常规应用与浏览器纯缓存",
          "正在扫描开发工具与 AI 模型缓存",
          "正在同步核查聊天工具空间分布",
        ],
      }
    );
    loadChatAppsAsync(true);
    try {
      const res = await api.scanCleanup(token.controller.signal, token.scanId);
      if (!isCurrentScan(token) || epoch !== state.viewEpoch || state.view !== "cleanup") return;
      finishScanToken(token);
      state.cleanupScanning = false;
      state.cleanupData = res;
      state.cleanupVisibleLimit = PAGE_SIZE_ITEMS;
      state.cleanupSelected.clear();
      state.cleanupExpandedPaths.clear();
      res.items.forEach((item) => {
        if (item.default_checked && !item.is_blocked && !item.is_system_resident && !item.running_app) {
          state.cleanupSelected.add(item.path);
        }
      });
      if (epoch === state.viewEpoch && state.view === "cleanup") {
        renderCleanupView();
      }
    } catch (err) {
      const wasActiveToken = isCurrentScan(token);
      finishScanToken(token);
      if (wasActiveToken || !state.activeScan) {
        state.cleanupScanning = false;
      }
      if (!wasActiveToken || (err && err.isAbort)) return;
      if (epoch !== state.viewEpoch || state.view !== "cleanup") return;
      renderCleanupView();
      showToast(err.message || "常规缓存扫描失败");
    }
  }

  // ==================== 3. SPACE LENS & DUPLICATES ====================
  function renderSpaceView() {
    const actions = document.getElementById("topbar-actions");
    const largeCount =
      state.spaceData && Array.isArray(state.spaceData.large_files)
        ? state.spaceData.large_files.length
        : null;
    const largeTabLabel = largeCount !== null ? `大文件速查 (${largeCount})` : "大文件速查";
    const showTopRescan = Boolean(state.spaceData && state.spaceSubTab !== "dup");
    actions.innerHTML = `
      ${showTopRescan ? `<button class="btn" id="btn-run-space">${icons.refresh} 重新分析</button>` : ""}
      <div class="seg-control">
        <button class="seg-btn ${state.spaceSubTab === "lens" ? "active" : ""}" id="sub-lens">空间占比分析</button>
        <button class="seg-btn ${state.spaceSubTab === "large" ? "active" : ""}" id="sub-large">${largeTabLabel}</button>
        <button class="seg-btn ${state.spaceSubTab === "dup" ? "active" : ""}" id="sub-dup">精准找重复文件</button>
      </div>
    `;
    const topRescanBtn = document.getElementById("btn-run-space");
    if (topRescanBtn) {
      topRescanBtn.onclick = () => runSpaceScan(state.spacePath || "~");
    }
    const switchSpaceSubTab = (nextSubTab) => {
      if (state.spaceSubTab === nextSubTab) return;
      state.viewEpoch += 1;
      if (state.activeScan) {
        cancelActiveScan(true, state.activeScan.scanId).catch(() => {});
      }
      state.spaceSubTab = nextSubTab;
      triggerViewEnter(document.getElementById("view-container"));
      renderSpaceView();
    };
    document.getElementById("sub-lens").onclick = () => switchSpaceSubTab("lens");
    document.getElementById("sub-large").onclick = () => switchSpaceSubTab("large");
    document.getElementById("sub-dup").onclick = () => switchSpaceSubTab("dup");

    if (state.spaceSubTab === "lens") renderSpaceLensTab();
    else if (state.spaceSubTab === "large") renderSpaceLargeFilesTab();
    else renderDuplicateTab();
    syncAllSegIndicators(true);
  }

  function bindSunburstInteractions(container, topEntries) {
    const wrap = container.querySelector(".sunburst-wrap");
    if (!wrap) return;
    const centerName = document.getElementById("sunburst-center-name");
    const centerSize = document.getElementById("sunburst-center-size");
    const centerMetaLine1 = document.getElementById("sunburst-center-meta-line1");
    const centerMetaLine2 = document.getElementById("sunburst-center-meta-line2");
    const slices = [...container.querySelectorAll(".sunburst-slice")];
    const rows = [...container.querySelectorAll(".space-row")];
    const trunc = (s) => (charts.truncateSunburstLabel ? charts.truncateSunburstLabel(s, 12) : s);

    function setCenterReadout(name, size, line1, line2) {
      if (centerName) centerName.textContent = trunc(name || "");
      if (centerSize) centerSize.textContent = size || "";
      if (centerMetaLine1) centerMetaLine1.textContent = line1 || "";
      if (centerMetaLine2) centerMetaLine2.textContent = line2 || "";
    }

    function resetHighlight() {
      slices.forEach((s) =>
        s.classList.remove("is-active", "is-dimmed", "is-parent-active", "is-child-of-active")
      );
      rows.forEach((r) => r.classList.remove("is-highlighted"));
      setCenterReadout(
        wrap.dataset.defaultName || "",
        wrap.dataset.defaultSize || "",
        wrap.dataset.defaultMeta1 || "",
        wrap.dataset.defaultMeta2 || ""
      );
    }

    function highlightInnerByIdx(idx, fallbackLabel, fallbackSize, fallbackPercent) {
      let innerSlice = null;
      slices.forEach((s) => {
        s.classList.remove("is-active", "is-dimmed", "is-parent-active", "is-child-of-active");
        const sIdx = Number(s.dataset.sunburstIdx);
        const ring = s.dataset.sunburstRing || "inner";
        if (sIdx === idx && ring === "inner") {
          s.classList.add("is-active");
          innerSlice = s;
        } else if (sIdx === idx && ring === "outer") {
          s.classList.add("is-child-of-active");
        } else {
          s.classList.add("is-dimmed");
        }
      });
      if (innerSlice) {
        const pct = innerSlice.dataset.percent || fallbackPercent || 0;
        setCenterReadout(
          innerSlice.dataset.label || fallbackLabel || "",
          innerSlice.dataset.size || fallbackSize || "",
          `占比 ${pct}%`,
          innerSlice.classList.contains("is-drillable") ? "点击深入查看" : ""
        );
      }
      rows.forEach((r) => {
        const rIdx = Number(r.dataset.sunburstIdx);
        r.classList.toggle("is-highlighted", idx >= 0 && rIdx === idx);
      });
    }

    function highlightOuterSlice(outerSlice) {
      const parentIdx = Number(outerSlice.dataset.sunburstIdx);
      slices.forEach((s) => {
        s.classList.remove("is-active", "is-dimmed", "is-parent-active", "is-child-of-active");
        if (s === outerSlice) {
          s.classList.add("is-active");
        } else if (Number(s.dataset.sunburstIdx) === parentIdx && (s.dataset.sunburstRing || "inner") === "inner") {
          s.classList.add("is-parent-active");
        } else {
          s.classList.add("is-dimmed");
        }
      });
      const pct = outerSlice.dataset.percent || 0;
      setCenterReadout(
        outerSlice.dataset.label || "",
        outerSlice.dataset.size || "",
        `占比 ${pct}%`,
        outerSlice.classList.contains("is-drillable") ? "点击深入查看" : ""
      );
      rows.forEach((r) => {
        const rIdx = Number(r.dataset.sunburstIdx);
        r.classList.toggle("is-highlighted", parentIdx >= 0 && rIdx === parentIdx);
      });
    }

    slices.forEach((s) => {
      s.addEventListener("mouseenter", () => {
        if (s.dataset.sunburstRing === "outer") {
          highlightOuterSlice(s);
        } else {
          highlightInnerByIdx(Number(s.dataset.sunburstIdx), s.dataset.label, s.dataset.size, s.dataset.percent);
        }
      });
      s.addEventListener("mouseleave", resetHighlight);
      const drillPath = s.getAttribute("data-drill-path");
      const drillIdx = s.getAttribute("data-drill-idx");
      if (drillPath) {
        s.addEventListener("click", () => runSpaceScan(drillPath));
      } else if (drillIdx !== null) {
        s.addEventListener("click", () => {
          const target = topEntries[Number(drillIdx)];
          if (target && target.is_dir) runSpaceScan(target.path);
        });
      }
    });

    rows.forEach((r) => {
      const idx = Number(r.dataset.sunburstIdx);
      if (idx < 0) return;
      r.addEventListener("mouseenter", () => highlightInnerByIdx(idx));
      r.addEventListener("mouseleave", resetHighlight);
    });
  }

  function getActiveSpaceTrend() {
    return (
      (state.spaceData && state.spaceData.space_trend) ||
      (state.overview && state.overview.space_trend) ||
      null
    );
  }

  async function loadLocalSnapshots(force = false) {
    if (state.snapshotsLoading) return;
    if (!force && state.snapshotsData !== null) return;
    const epoch = state.viewEpoch;
    state.snapshotsLoading = true;
    try {
      const snap = await api.getLocalSnapshots();
      state.snapshotsData = snap;
    } catch (_err) {
      state.snapshotsData = {
        count: 0,
        has_snapshots: false,
        snapshots: [],
        thin_command: "tmutil thinlocalsnapshots / 10000000000 4",
        notice: "未能读取本地快照状态",
      };
    } finally {
      state.snapshotsLoading = false;
      if (epoch === state.viewEpoch && state.view === "space" && state.spaceSubTab === "lens") {
        updateLocalSnapshotSlot();
      }
    }
  }

  function bindLocalSnapshotEvents(rootEl) {
    if (!rootEl) return;
    const refreshSnapBtn = rootEl.querySelector("#btn-refresh-snapshots");
    if (refreshSnapBtn) {
      refreshSnapBtn.onclick = () => loadLocalSnapshots(true);
    }
    const thinSnapBtn = rootEl.querySelector("#btn-thin-snapshots");
    if (thinSnapBtn && state.snapshotsData) {
      thinSnapBtn.onclick = () => openThinSnapshotsModal(state.snapshotsData);
    }
  }

  function openThinSnapshotsModal(snapData) {
    const cmd = snapData.thin_command || "tmutil thinlocalsnapshots / 10000000000 4";
    openModal(
      "安全释放本地快照空间",
      `
        <p>本地快照是 macOS 在系统更新或备份前自动留下的隐藏还原点。执行释放命令只会清理可自动重建的本地快照，<strong>绝对不会删除任何个人文件、照片或应用程序</strong>。</p>
        <p class="muted">将通过 macOS 原生管理员授权窗口执行以下单条标准命令：</p>
        <div class="cmd-box">${escapeHtml(cmd)}</div>
      `,
      `
        <button class="btn" id="modal-cancel-snap">取消</button>
        <button class="btn btn-primary" id="modal-confirm-snap">${icons.snapshot} 授权并安全释放</button>
      `
    );
    document.getElementById("modal-cancel-snap").onclick = closeModal;
    document.getElementById("modal-confirm-snap").onclick = async () => {
      const btn = document.getElementById("modal-confirm-snap");
      const cancelBtn = document.getElementById("modal-cancel-snap");
      btn.disabled = true;
      cancelBtn.disabled = true;
      btn.innerHTML = `<span class="btn-spinner"></span> 等待授权并释放...`;
      try {
        const res = await api.thinLocalSnapshots();
        closeModal();
        showToast(res.message || (res.success ? "快照空间已释放" : "操作已取消"));
        await loadLocalSnapshots(true);
      } catch (err) {
        closeModal();
        showToast(err.message || "释放快照空间失败");
      }
    };
  }

  function renderSpaceStatusStripHtml(trend, snap) {
    const hasDiff = Boolean(trend && trend.has_comparison);
    const trendDotClass = hasDiff && trend.delta_bytes > 0 ? "dot-yellow" : "dot-green";
    const trendCopy = hasDiff
      ? `较 ${trend.days_ago || 1} 天前 <strong class="tabular" style="color:${trend.delta_bytes > 0 ? "var(--yellow)" : "var(--green)"};">${escapeHtml(trend.delta_human)}</strong>`
      : "空间账本记录中";

    let snapHtml = `<span class="muted">正在核对本地快照…</span>`;
    let detailsHtml = "";
    if (snap) {
      if (!snap.has_snapshots) {
        snapHtml = `
          <span class="status-dot dot-green"></span>
          <span class="muted">隐藏快照干净</span>
          <button type="button" class="space-micro-link" id="btn-refresh-snapshots">复检</button>
        `;
      } else {
        snapHtml = `
          <span class="badge badge-yellow"><span class="status-dot dot-yellow"></span> ${snap.count} 个隐藏还原点</span>
          <button type="button" class="space-micro-link" id="btn-refresh-snapshots">刷新</button>
          <button type="button" class="btn btn-primary btn-sm" id="btn-thin-snapshots">安全释放</button>
        `;
        detailsHtml = `
          <details class="snapshot-details">
            <summary>查看隐藏快照说明与列表（点击展开 ${snap.count} 项）</summary>
            <p class="muted" style="margin-top:8px;">${escapeHtml(snap.notice)}</p>
            <div class="snapshot-list">
              ${snap.snapshots
                .map(
                  (s) => `
                  <div class="snapshot-row">
                    <div>
                      <strong>${escapeHtml(s.kind)}</strong>
                      <div class="muted mono">${escapeHtml(s.name)}</div>
                    </div>
                    <span class="badge badge-muted tabular">${escapeHtml(s.timestamp_label)}</span>
                  </div>
                `
                )
                .join("")}
            </div>
          </details>
        `;
      }
    }

    return `
      <div class="space-status-strip is-micro">
        <div class="space-strip-row">
          <div class="space-strip-item">
            <span class="status-dot ${trendDotClass}"></span>
            <span class="muted">${trendCopy}</span>
          </div>
          <div class="space-strip-snap">${snapHtml}</div>
        </div>
        ${detailsHtml}
      </div>
    `;
  }

  function updateLocalSnapshotSlot() {
    const slot = document.getElementById("space-status-strip-slot");
    if (!slot || !state.spaceData) return;
    slot.classList.remove("hidden");
    slot.innerHTML = renderSpaceStatusStripHtml(getActiveSpaceTrend(), state.snapshotsData);
    bindLocalSnapshotEvents(slot);
  }

  function formatSpaceIdleTargetLabel(pathStr) {
    const p = String(pathStr || "~").trim() || "~";
    if (p === "~") return "主目录 (~)";
    if (p === "~/Downloads") return "下载 (~/Downloads)";
    if (p === "~/Library") return "资源库 (~/Library)";
    const base = p.split("/").filter(Boolean).pop() || p;
    return base;
  }

  function renderSpaceIdleTargetStripHtml(curPath) {
    const active = curPath || "~";
    const pinnedDirs = Array.isArray(state.prefs.pinned_space_dirs) ? state.prefs.pinned_space_dirs : [];
    const presets = [
      { path: "~", label: "主目录" },
      { path: "~/Downloads", label: "下载" },
      { path: "~/Library", label: "资源库" },
      ...pinnedDirs.map((dirPath) => ({
        path: dirPath,
        label: dirPath.split("/").filter(Boolean).pop() || dirPath,
      })),
    ];
    const chipsHtml = presets
      .map(
        (item) =>
          `<button type="button" class="space-idle-chip ${active === item.path ? "is-active" : ""}" data-idle-space-target="${escapeHtml(item.path)}" title="切换分析目录：${escapeHtml(item.path)}">${escapeHtml(item.label)}</button>`
      )
      .join("");
    const pickHtml = api.isDesktop()
      ? `<button type="button" class="space-idle-chip" id="btn-idle-pick-space-dir" title="从访达选择自定义文件夹">选择文件夹…</button>`
      : "";
    return `
      <div class="space-idle-target-strip" id="space-idle-target-strip">
        <span class="space-idle-target-label">分析目标：<strong style="color:var(--text-primary); font-weight:600;" title="${escapeHtml(active)}">${escapeHtml(formatSpaceIdleTargetLabel(active))}</strong></span>
        ${chipsHtml}
        ${pickHtml}
      </div>
    `;
  }

  function bindSpaceIdleTargetStrip(rootEl, curPath, onUpdated) {
    if (!rootEl) return;
    rootEl.querySelectorAll("[data-idle-space-target]").forEach((btn) => {
      btn.onclick = () => {
        const nextPath = btn.getAttribute("data-idle-space-target") || "~";
        state.spacePath = nextPath;
        if (typeof onUpdated === "function") onUpdated();
      };
    });
    const pickBtn = rootEl.querySelector("#btn-idle-pick-space-dir");
    if (pickBtn) {
      pickBtn.onclick = async () => {
        const chosen = await api.selectFolder(curPath || "~");
        if (chosen) {
          state.spacePath = chosen;
          if (typeof onUpdated === "function") onUpdated();
        }
      };
    }
  }

  function formatThresholdLabel(mb) {
    const num = Number(mb) || 200;
    return num >= 1024 ? `${Math.round(num / 1024)} GB` : `${num} MB`;
  }

  function closeBentoInfoPopovers() {
    document.querySelectorAll(".bento-info-popover.is-open").forEach((el) => el.classList.remove("is-open"));
    document.querySelectorAll(".smart-bento-card.has-open-popover").forEach((el) => el.classList.remove("has-open-popover"));
  }

  function closeSpaceDirMenus() {
    document.querySelectorAll(".space-dir-popover").forEach((el) => el.classList.add("hidden"));
    document.querySelectorAll(".has-open-popover").forEach((el) => {
      if (el.querySelector && el.querySelector(".space-dir-popover")) {
        el.classList.remove("has-open-popover");
      }
    });
    document.querySelectorAll("#btn-space-dir-menu").forEach((btn) => btn.setAttribute("aria-expanded", "false"));
  }

  function renderSpaceDirMenuHtml(curPath, { extraPresets = [], allowPin = true } = {}) {
    const active = curPath || "~";
    const pinnedDirs = Array.isArray(state.prefs.pinned_space_dirs) ? state.prefs.pinned_space_dirs : [];
    const basePresets = extraPresets.length
      ? extraPresets
      : [
          { path: "~", label: "主目录 (~)" },
          { path: "~/Downloads", label: "下载 (~/Downloads)" },
          { path: "~/Library", label: "资源库 (~/Library)" },
        ];
    const presetsHtml = basePresets
      .map(
        (p) => `
          <button type="button" class="space-dir-menu-item ${active === p.path ? "is-active" : ""}" data-space-menu-dir="${escapeHtml(p.path)}">
            <span>${escapeHtml(p.label)}</span>
          </button>
        `
      )
      .join("");
    const pinnedHtml = pinnedDirs.length
      ? `
        <div class="space-dir-menu-sep"></div>
        ${pinnedDirs
          .map((dirPath, pidx) => {
            const shortName = dirPath.split("/").filter(Boolean).pop() || dirPath;
            return `
              <div class="space-dir-pin-row">
                <button type="button" class="space-dir-menu-item ${active === dirPath ? "is-active" : ""}" data-space-menu-dir="${escapeHtml(dirPath)}" title="${escapeHtml(dirPath)}">
                  <span>${icons.pin} ${escapeHtml(shortName)}</span>
                </button>
                <button type="button" class="pin-remove-x" data-unpin-idx="${pidx}" title="取消钉选" aria-label="取消钉选 ${escapeHtml(shortName)}">✕</button>
              </div>
            `;
          })
          .join("")}
      `
      : "";
    const pickHtml = api.isDesktop()
      ? `<button type="button" class="space-dir-menu-item" id="btn-pick-space-dir">${icons.folderOpen} <span>选择文件夹…</span></button>`
      : "";
    const homeRootReal =
      state.spaceData &&
      Array.isArray(state.spaceData.breadcrumbs) &&
      state.spaceData.breadcrumbs[0] &&
      state.spaceData.breadcrumbs[0].path;
    const isPresetOrHome =
      basePresets.some((p) => p.path === active) ||
      Boolean(homeRootReal && active === homeRootReal);
    const isPinned = pinnedDirs.includes(active);
    const pinActionHtml = allowPin
      ? isPinned
        ? `<button type="button" class="space-dir-menu-item" id="btn-unpin-current-space-dir">${icons.pin} <span>取消钉选当前目录</span></button>`
        : !isPresetOrHome && pinnedDirs.length < 2
          ? `<button type="button" class="space-dir-menu-item" id="btn-pin-space-dir">${icons.pin} <span>钉选当前目录</span></button>`
          : ""
      : "";
    const footerSep = pickHtml || pinActionHtml ? `<div class="space-dir-menu-sep"></div>` : "";
    return `
      <div class="space-dir-menu-wrap">
        <button type="button" class="btn btn-sm btn-glass-soft space-dir-trigger" id="btn-space-dir-menu" aria-haspopup="menu" aria-expanded="false">
          ${icons.folderOpen} <span>切换目录 ▾</span>
        </button>
        <div class="space-dir-popover hidden" id="space-dir-popover" role="menu">
          ${presetsHtml}
          ${pinnedHtml}
          ${footerSep}
          ${pickHtml}
          ${pinActionHtml}
        </div>
      </div>
    `;
  }

  function renderSpaceCrumbBarHtml(curPath, { showHistory = true, breadcrumbs = null, extraPresets = [], allowPin = true } = {}) {
    const canBack = state.spaceHistoryIndex > 0;
    const canForward =
      state.spaceHistoryIndex >= 0 && state.spaceHistoryIndex < state.spaceHistoryStack.length - 1;
    const historyHtml = showHistory
      ? `
        <div class="space-crumb-nav-group" role="group" aria-label="目录历史前进后退">
          <button type="button" class="space-crumb-nav-btn" id="btn-space-back" title="后退到上一目录 (⌘[)" ${canBack ? "" : "disabled"} aria-label="后退">${icons.arrowLeft}</button>
          <button type="button" class="space-crumb-nav-btn" id="btn-space-forward" title="前进到下一目录 (⌘])" ${canForward ? "" : "disabled"} aria-label="前进">${icons.arrowRight}</button>
        </div>
      `
      : "";
    const crumbsHtml = Array.isArray(breadcrumbs) && breadcrumbs.length
      ? `
        <div class="breadcrumbs">
          ${breadcrumbs
            .map(
              (b, bidx) =>
                `<button type="button" class="crumb-btn" data-crumb-idx="${bidx}">${escapeHtml(b.name === "~" ? "主目录" : b.name)}</button>`
            )
            .join(`<span class="muted" style="display:inline-flex;">${icons.chevronRight}</span>`)}
        </div>
      `
      : `<span class="muted tabular" title="${escapeHtml(curPath)}">当前目录：<strong style="color:var(--text-primary);">${escapeHtml(formatSpaceIdleTargetLabel(curPath))}</strong></span>`;
    return `
      <div class="space-crumb-bar">
        <div class="space-crumb-left">
          ${historyHtml}
          ${crumbsHtml}
        </div>
        ${renderSpaceDirMenuHtml(curPath, { extraPresets, allowPin })}
      </div>
    `;
  }

  function bindSpaceCrumbBarEvents(container, curPath, { onSelectDir, onReRender } = {}) {
    const backBtn = document.getElementById("btn-space-back");
    if (backBtn) {
      backBtn.onclick = () => navigateSpaceHistory(-1);
    }
    const forwardBtn = document.getElementById("btn-space-forward");
    if (forwardBtn) {
      forwardBtn.onclick = () => navigateSpaceHistory(1);
    }
    const triggerBtn = document.getElementById("btn-space-dir-menu");
    const popover = document.getElementById("space-dir-popover");
    if (triggerBtn && popover) {
      triggerBtn.onclick = (e) => {
        e.stopPropagation();
        const willOpen = popover.classList.contains("hidden");
        closeSpaceDirMenus();
        popover.classList.toggle("hidden", !willOpen);
        triggerBtn.setAttribute("aria-expanded", willOpen ? "true" : "false");
        const hostCard = typeof popover.closest === "function" ? popover.closest(".card") : null;
        if (hostCard && hostCard.classList) {
          hostCard.classList.toggle("has-open-popover", willOpen);
        }
      };
    }
    const selectTarget = (nextDir) => {
      closeSpaceDirMenus();
      if (typeof onSelectDir === "function") onSelectDir(nextDir);
      else runSpaceScan(nextDir);
    };
    container.querySelectorAll("[data-space-menu-dir]").forEach((btn) => {
      btn.onclick = () => selectTarget(btn.getAttribute("data-space-menu-dir") || "~");
    });
    const pickBtn = document.getElementById("btn-pick-space-dir");
    if (pickBtn) {
      pickBtn.onclick = async () => {
        closeSpaceDirMenus();
        const chosen = await api.selectFolder(curPath || "~");
        if (chosen) selectTarget(chosen);
      };
    }
    const pinBtn = document.getElementById("btn-pin-space-dir");
    if (pinBtn) {
      pinBtn.onclick = async () => {
        closeSpaceDirMenus();
        const rawDir = curPath || "~";
        const curPins = Array.isArray(state.prefs.pinned_space_dirs) ? state.prefs.pinned_space_dirs : [];
        if (curPins.length >= 2) {
          showToast("最多支持钉选 2 个常用目录");
          return;
        }
        if (curPins.includes(rawDir)) {
          showToast("该目录已在快捷栏中");
          return;
        }
        const saved = await saveAndApplyPreferences({
          ...state.prefs,
          pinned_space_dirs: [...curPins, rawDir],
        });
        if (saved.pinned_space_dirs.length > curPins.length) {
          showToast("已钉选当前目录");
          if (typeof onReRender === "function") onReRender();
          else renderSpaceView();
        }
      };
    }
    const unpinCurBtn = document.getElementById("btn-unpin-current-space-dir");
    if (unpinCurBtn) {
      unpinCurBtn.onclick = async () => {
        closeSpaceDirMenus();
        const curPins = Array.isArray(state.prefs.pinned_space_dirs) ? state.prefs.pinned_space_dirs : [];
        const nextPins = curPins.filter((p) => p !== curPath);
        await saveAndApplyPreferences({ ...state.prefs, pinned_space_dirs: nextPins });
        showToast("已取消钉选目录");
        if (typeof onReRender === "function") onReRender();
        else renderSpaceView();
      };
    }
    container.querySelectorAll("[data-unpin-idx]").forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        const idx = Number(btn.dataset.unpinIdx);
        const curPins = Array.isArray(state.prefs.pinned_space_dirs) ? state.prefs.pinned_space_dirs : [];
        const nextPins = curPins.filter((_, i) => i !== idx);
        await saveAndApplyPreferences({ ...state.prefs, pinned_space_dirs: nextPins });
        showToast("已取消钉选目录");
        if (typeof onReRender === "function") onReRender();
        else renderSpaceView();
      };
    });
  }

  function _normPosixPath(p) {
    const s = String(p || "").trim();
    if (s.length > 1 && s.endsWith("/")) return s.replace(/\/+$/, "");
    return s;
  }

  function _isSelfOrUnderPath(candidate, root) {
    const c = _normPosixPath(candidate);
    const r = _normPosixPath(root);
    if (!c || !r) return false;
    return c === r || (r === "/" ? c.startsWith("/") : c.startsWith(r + "/"));
  }

  function mutateSpaceDataAfterTrash(spaceData, trashedItems) {
    if (!spaceData || !Array.isArray(trashedItems) || !trashedItems.length) return spaceData;

    const existingLargeSizeMap = new Map();
    const existingLarge = Array.isArray(spaceData.large_files) ? spaceData.large_files : [];
    existingLarge.forEach((f) => {
      if (f && f.path) existingLargeSizeMap.set(_normPosixPath(f.path), Math.max(0, Number(f.size_bytes) || 0));
    });

    const normalizedTargets = [];
    const seenNorm = new Set();
    trashedItems.forEach((it) => {
      const rawP = typeof it === "string" ? it : (it && (it.real_path || it.path));
      const np = _normPosixPath(rawP);
      if (!np || seenNorm.has(np)) return;
      seenNorm.add(np);
      const rawSize = typeof it === "object" && it ? Number(it.size_bytes) || 0 : 0;
      const sz = rawSize > 0 ? rawSize : (existingLargeSizeMap.get(np) || 0);
      normalizedTargets.push({ normPath: np, sizeBytes: Math.max(0, sz) });
    });
    if (!normalizedTargets.length) return spaceData;

    const topEntries = Array.isArray(spaceData.top_entries) ? spaceData.top_entries : [];
    const removedTopRoots = [];
    let totalDeducted = 0;

    // 1. Remove any top-level entry directly trashed (or enclosed by a trashed ancestor)
    const survivingTop = [];
    topEntries.forEach((entry) => {
      const eNorm = _normPosixPath(entry && entry.path);
      const matchedTarget = normalizedTargets.find((t) => _isSelfOrUnderPath(eNorm, t.normPath));
      if (matchedTarget) {
        removedTopRoots.push(eNorm);
        totalDeducted += Math.max(0, Number(entry.size_bytes) || matchedTarget.sizeBytes || 0);
      } else {
        survivingTop.push(entry);
      }
    });

    // 2. For trashed descendants inside surviving top-level directories, deduct size & prune outer children
    const childTargets = normalizedTargets.filter(
      (t) => !removedTopRoots.some((rTop) => _isSelfOrUnderPath(t.normPath, rTop))
    );

    const nextTopEntries = survivingTop.map((entry) => {
      const eNorm = _normPosixPath(entry.path);
      const insideTargets = childTargets.filter((t) => _isSelfOrUnderPath(t.normPath, eNorm));
      const prevChildren = Array.isArray(entry.children) ? entry.children : [];
      if (!insideTargets.length) {
        return { ...entry, children: prevChildren.map((c) => ({ ...c })) };
      }

      let entryDeduct = 0;
      const matchedChildPaths = new Set();
      insideTargets.forEach((t) => {
        let delta = t.sizeBytes;
        const matchedChild = prevChildren.find((c) => _isSelfOrUnderPath(_normPosixPath(c.path), t.normPath));
        if (matchedChild) {
          matchedChildPaths.add(_normPosixPath(matchedChild.path));
          if (delta <= 0) delta = Math.max(0, Number(matchedChild.size_bytes) || 0);
        }
        entryDeduct += Math.max(0, delta);
      });

      const nextChildren = prevChildren
        .filter((c) => {
          const cNorm = _normPosixPath(c.path);
          return !insideTargets.some((t) => _isSelfOrUnderPath(cNorm, t.normPath));
        })
        .map((c) => ({ ...c }));

      const oldSize = Math.max(0, Number(entry.size_bytes) || 0);
      const nextSize = Math.max(0, oldSize - entryDeduct);
      const actualDeduct = oldSize - nextSize;
      totalDeducted += actualDeduct;

      return {
        ...entry,
        size_bytes: nextSize,
        size_human: formatSize(nextSize),
        children: nextChildren,
      };
    });

    // 3. Remove trashed files (and files inside trashed directories) from large_files
    const nextLargeFiles = existingLarge.filter((f) => {
      const fNorm = _normPosixPath(f && f.path);
      return !normalizedTargets.some((t) => _isSelfOrUnderPath(fNorm, t.normPath));
    });

    // 4. Recompute total_size_bytes (clamped >= remaining top sum & >= 0) and percentages
    const prevTotal = Math.max(0, Number(spaceData.total_size_bytes) || 0);
    const remainingTopSum = nextTopEntries.reduce((s, e) => s + Math.max(0, Number(e.size_bytes) || 0), 0);
    const nextTotal = Math.max(remainingTopSum, Math.max(0, prevTotal - totalDeducted));

    nextTopEntries.sort((a, b) => (b.size_bytes || 0) - (a.size_bytes || 0));
    nextTopEntries.forEach((entry) => {
      entry.percent = nextTotal > 0 ? Number(((entry.size_bytes / nextTotal) * 100).toFixed(1)) : 0;
      if (Array.isArray(entry.children)) {
        entry.children.sort((a, b) => (b.size_bytes || 0) - (a.size_bytes || 0));
        entry.children.forEach((child) => {
          const cs = Math.max(0, Number(child.size_bytes) || 0);
          child.size_human = formatSize(cs);
          child.percent = nextTotal > 0 ? Number(((cs / nextTotal) * 100).toFixed(1)) : 0;
          child.parent_percent = entry.size_bytes > 0 ? Number(((cs / entry.size_bytes) * 100).toFixed(1)) : 0;
        });
      }
    });

    spaceData.top_entries = nextTopEntries;
    spaceData.large_files = nextLargeFiles;
    spaceData.total_size_bytes = nextTotal;
    spaceData.total_size_human = formatSize(nextTotal);
    return spaceData;
  }
  window.__klearMutateSpaceData = mutateSpaceDataAfterTrash;

  function getSelectedSpaceItems() {
    const d = state.spaceData;
    if (!d || !state.spaceSelected.size) return [];
    const byPath = new Map();
    [...(d.top_entries || []), ...(d.large_files || [])].forEach((entry) => {
      if (entry && entry.can_trash && entry.path && state.spaceSelected.has(entry.path) && !byPath.has(entry.path)) {
        byPath.set(entry.path, entry);
      }
    });
    return [...byPath.values()];
  }

  function renderSpaceActionDock() {
    if (state.spaceSubTab !== "lens" && state.spaceSubTab !== "large") {
      return;
    }
    const chosen = getSelectedSpaceItems();
    if (!chosen.length) {
      renderActionDock("");
      return;
    }
    const selBytes = chosen.reduce((s, x) => s + (Number(x.size_bytes) || 0), 0);
    renderActionDock(`
      <div class="dock-summary">
        <span class="status-dot dot-blue"></span>
        <span>已选 <strong>${chosen.length}</strong> 项 · 预计移入废纸篓 <strong>${formatSize(selBytes)}</strong></span>
      </div>
      <div class="dock-actions">
        <button class="btn btn-sm" id="btn-clear-space-sel">取消选择</button>
        <button class="btn btn-danger" id="btn-trash-space-batch">${icons.trash} 移入废纸篓 (${chosen.length})</button>
      </div>
    `);
    const clearBtn = document.getElementById("btn-clear-space-sel");
    if (clearBtn) {
      clearBtn.onclick = () => {
        state.spaceSelected.clear();
        const scroller = document.getElementById("view-container");
        const savedScroll = scroller ? scroller.scrollTop : 0;
        renderSpaceView();
        if (scroller) scroller.scrollTop = savedScroll;
      };
    }
    const trashBtn = document.getElementById("btn-trash-space-batch");
    if (trashBtn) {
      trashBtn.onclick = () => executeSpaceTrash(chosen);
    }
  }

  function executeSpaceTrash(items) {
    if (!items || !items.length) return;
    const normalized = items.map((item) => ({
      name: item.name || item.path.split("/").pop(),
      path: item.path,
      size_bytes: item.size_bytes,
      size_human: item.size_human || formatSize(item.size_bytes),
    }));
    confirmTrashItems(normalized, async () => {
      const receipt = await api.trashPaths(normalized.map((i) => i.path), "manual_space");
      return async () => {
        closeModal();
        const trashedResults = (receipt.results || []).filter((x) => x.status === "trashed");
        const trashedPaths = trashedResults.map((x) => x.real_path || x.path);
        await animateRemovedRows(trashedPaths);

        const scroller = document.getElementById("view-container");
        const savedScroll = scroller ? scroller.scrollTop : 0;

        if (trashedResults.length > 0 && state.spaceData) {
          state.spaceTweenFromBytes = Number(state.spaceData.total_size_bytes) || 0;
          mutateSpaceDataAfterTrash(state.spaceData, trashedResults);
          trashedResults.forEach((x) => {
            state.spaceSelected.delete(x.path);
            if (x.real_path) state.spaceSelected.delete(x.real_path);
          });
          invalidateAfterDataMutation({ invalidateOverview: true });
          if (state.view === "space") {
            renderSpaceView();
            if (scroller) scroller.scrollTop = savedScroll;
          }
        }

        const hasBlockedOrError = Number(receipt.blocked_count || 0) > 0 || Number(receipt.error_count || 0) > 0;
        if (hasBlockedOrError) {
          showCombinedReceipt([receipt], null);
          return;
        }

        if (trashedResults.length > 0) {
          const anyNeedsFda = trashedResults.some(
            (x) => x.needs_fda || x.restore_available === false || !x.trash_path
          );
          if (anyNeedsFda) {
            showToast(
              `已将 ${receipt.trashed_count} 项移入废纸篓，但未授予完全磁盘访问权限无法自动还原，请前往系统废纸篓手动放回或授权后重启 Klear`,
              {
                durationMs: 7000,
                actionLabel: "打开废纸篓",
                onAction: async () => {
                  try {
                    const res = await api.openTrash();
                    showToast(res.message || "已在访达中打开废纸篓");
                  } catch (err) {
                    showToast((err && err.message) || "无法打开废纸篓");
                  }
                },
              }
            );
            return;
          }
          showToast(
            `已将 ${receipt.trashed_count} 项 (${receipt.reclaimed_human}) 移入废纸篓`,
            {
              durationMs: 6000,
              actionLabel: "一键撤销还原",
              onAction: async () => {
                let restoredCnt = 0;
                let firstErr = "";
                const indexedPairs = [];
                (receipt.results || []).forEach((resItem, resIdx) => {
                  if (resItem.status === "trashed") {
                    indexedPairs.push({ resItem, restoreIdx: indexedPairs.length, resIdx });
                  }
                });
                const restoredOrigPaths = [];
                for (let k = indexedPairs.length - 1; k >= 0; k--) {
                  const { resItem, restoreIdx } = indexedPairs[k];
                  try {
                    const origP = resItem.real_path || resItem.path;
                    await api.restoreItem(
                      receipt.receipt_id,
                      resItem.item_id || null,
                      restoreIdx,
                      resItem.trash_path || null,
                      origP
                    );
                    restoredCnt += 1;
                    if (origP) restoredOrigPaths.push(origP);
                  } catch (err) {
                    if (!firstErr) firstErr = (err && err.message) || "部分项目未能还原";
                  }
                }
                if (restoredOrigPaths.length) markRestoredPaths(restoredOrigPaths);
                invalidateAfterDataMutation({ invalidateCleanup: false, invalidateOverview: true });
                if (restoredCnt === indexedPairs.length) {
                  showToast(`已撤销还原 ${restoredCnt} 项至原位置`);
                } else if (restoredCnt > 0) {
                  showToast(`已还原 ${restoredCnt} 项（${firstErr || "其余项目请查看清理回执记录"}）`);
                } else {
                  showToast(firstErr || "未能还原，请在清理回执记录中查看");
                }
                if (state.view === "space" && restoredCnt > 0) {
                  await runSpaceScan(state.spacePath || "~");
                }
              },
            }
          );
        }
      };
    });
  }

  function renderSpaceLensTab() {
    if (state.snapshotsData === null && !state.snapshotsLoading) {
      loadLocalSnapshots(false);
    }
    const container = document.getElementById("view-container");
    const curPath = state.spacePath || "~";
    const d = state.spaceData;

    if (d && d.skipped_permission_count >= 5) {
      renderFdaBanner(true, `本次分析跳过 ${d.skipped_permission_count} 个受权限保护文件夹，授予完全磁盘访问权限后结果更完整。`);
    }

    const largeCount = d && Array.isArray(d.large_files) ? d.large_files.length : 0;
    const jumpLargeBtnHtml =
      largeCount > 0
        ? `<button class="btn btn-sm" id="btn-jump-large-files">查看 ${largeCount} 个大文件 →</button>`
        : "";

    const resultHtml = d
      ? `
        <div class="card">
          ${renderSpaceCrumbBarHtml(curPath, { showHistory: true, breadcrumbs: d.breadcrumbs })}
          <div class="card-header">
            <span class="card-title">当前文件夹实际占用：<strong class="tabular" id="space-total-size-num">${d.total_size_human}</strong></span>
            <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
              <span class="muted tabular">跳过无权限 ${d.skipped_permission_count} 个</span>
              ${jumpLargeBtnHtml}
            </div>
          </div>
          <div id="space-status-strip-slot">${renderSpaceStatusStripHtml(getActiveSpaceTrend(), state.snapshotsData)}</div>
          <div class="space-hero-grid">
            <div class="card sunburst-card">
              ${charts.renderSunburst(d)}
              <div class="muted sunburst-caption">内环一级 · 外环二级 · 点击文件夹深入</div>
            </div>
            <div class="item-list">
              ${charts.renderSpaceBars(d.top_entries, state.spaceSelected)}
            </div>
          </div>
        </div>
      `
      : renderImmersiveStageHtml({
          emblemKey: "space",
          title: "透视磁盘空间与隐藏大文件",
          desc: "交互式双环旭日图穿透定位体积大户，支持空格 Quick Look 预览与右键快捷整理。",
          features: [
            { icon: icons.featLayers, text: "双环旭日图悬浮联动与 ⌘[ / ⌘] 历史目录前进后退" },
            { icon: icons.featEye, text: "选中行按空格呼出 macOS 原生 Quick Look 快速预览" },
            { icon: icons.featShield, text: "自动加锁 .git 代码仓库、虚拟机镜像与软件本体文件" },
          ],
          ctaId: "btn-start-space-inline",
          ctaLabel: "分析",
          ctaAria: "开始分析空间占用",
          footnoteHtml: renderSpaceIdleTargetStripHtml(curPath),
        });

    container.innerHTML = d
      ? resultHtml
      : `
        <div id="space-status-strip-slot" class="hidden"></div>
        ${resultHtml}
      `;

    bindLocalSnapshotEvents(document.getElementById("space-status-strip-slot"));
    if (d) {
      bindSpaceCrumbBarEvents(container, curPath, { onSelectDir: (nextDir) => runSpaceScan(nextDir) });
    } else {
      bindSpaceIdleTargetStrip(container, curPath, () => renderSpaceLensTab());
      bindStageParallax(container);
      const startSpaceBtn = document.getElementById("btn-start-space-inline");
      if (startSpaceBtn) {
        startSpaceBtn.onclick = () => runSpaceScan(state.spacePath || curPath || "~");
      }
    }

    if (d) {
      const jumpBtn = document.getElementById("btn-jump-large-files");
      if (jumpBtn) {
        jumpBtn.onclick = () => {
          state.spaceSubTab = "large";
          triggerViewEnter(document.getElementById("view-container"));
          renderSpaceView();
        };
      }
      container.querySelectorAll("[data-crumb-idx]").forEach((b) => {
        b.onclick = () => runSpaceScan(d.breadcrumbs[Number(b.dataset.crumbIdx)].path);
      });
      container.querySelectorAll("[data-space-drill]").forEach((b) => {
        b.onclick = () => runSpaceScan(d.top_entries[Number(b.dataset.spaceDrill)].path);
      });
      container.querySelectorAll("[data-space-reveal]").forEach((b) => {
        b.onclick = () => revealByPath(d.top_entries[Number(b.dataset.spaceReveal)].path);
      });
      container.querySelectorAll("[data-space-trash]").forEach((b) => {
        b.onclick = () => {
          const entry = d.top_entries[Number(b.dataset.spaceTrash)];
          if (entry) executeSpaceTrash([entry]);
        };
      });
      container.querySelectorAll(".space-cb").forEach((cb) => {
        cb.onchange = () => {
          const entry = d.top_entries[Number(cb.dataset.spaceSel)];
          if (!entry || !entry.can_trash) return;
          if (cb.checked) state.spaceSelected.add(entry.path);
          else state.spaceSelected.delete(entry.path);
          renderSpaceActionDock();
        };
      });
      bindSunburstInteractions(container, d.top_entries);
      if (state.spaceTweenFromBytes !== null && state.spaceTweenFromBytes !== d.total_size_bytes) {
        const fromB = state.spaceTweenFromBytes;
        const toB = d.total_size_bytes;
        const fmt = (v) => formatSize(Math.max(0, Math.round(v)));
        animateNumberTween(document.getElementById("space-total-size-num"), fromB, toB, fmt, 380);
        animateNumberTween(document.getElementById("sunburst-center-size"), fromB, toB, fmt, 380);
      }
      state.spaceTweenFromBytes = null;
      applyRestoredRowHighlight(container);
    }
    renderSpaceActionDock();
  }

  const LARGE_ARCHIVE_EXTS = new Set([
    ".zip", ".tar", ".gz", ".tgz", ".bz2", ".xz", ".7z", ".rar",
    ".dmg", ".pkg", ".iso", ".xip", ".ipsw", ".msi", ".deb", ".rpm",
  ]);
  const LARGE_DISK_IMAGE_EXTS = new Set([
    ".dmg", ".iso", ".img", ".ipsw", ".sparsebundle", ".sparseimage",
    ".vmdk", ".ova", ".ovf", ".qcow2", ".raw", ".vhd",
  ]);
  const LARGE_MEDIA_EXTS = new Set([
    ".mp4", ".mov", ".mkv", ".avi", ".wmv", ".flv", ".webm", ".m4v", ".mpg", ".mpeg", ".ts",
    ".mp3", ".wav", ".flac", ".aac", ".m4a", ".aiff", ".ogg",
    ".psd", ".ai", ".raw", ".cr2", ".nef", ".arw", ".dng", ".heic", ".tiff", ".tif", ".png", ".jpg", ".jpeg", ".gif", ".webp",
  ]);
  const LARGE_MODEL_DATA_EXTS = new Set([
    ".safetensors", ".gguf", ".bin", ".pt", ".pth", ".onnx", ".ckpt", ".mlmodel",
    ".parquet", ".sqlite", ".sqlite3", ".db", ".sql", ".dump",
  ]);
  const LARGE_DOC_EXTS = new Set([
    ".pdf", ".key", ".pptx", ".ppt", ".docx", ".doc", ".xlsx", ".xls",
    ".pages", ".numbers", ".sketch", ".fig", ".xd", ".epub",
  ]);

  function getFileLowerExt(nameOrPath) {
    const base = String(nameOrPath || "").split("/").pop() || "";
    const dotIdx = base.lastIndexOf(".");
    return dotIdx > 0 ? base.slice(dotIdx).toLowerCase() : "";
  }

  function matchesLargeFileFilter(file, filterKey) {
    if (filterKey === "cleanable") return Boolean(file && file.can_trash);
    const ext = getFileLowerExt(file && file.name);
    if (filterKey === "archive") return LARGE_ARCHIVE_EXTS.has(ext);
    if (filterKey === "disk_image") return LARGE_DISK_IMAGE_EXTS.has(ext);
    if (filterKey === "media") return LARGE_MEDIA_EXTS.has(ext);
    if (filterKey === "model_data") return LARGE_MODEL_DATA_EXTS.has(ext);
    if (filterKey === "doc") return LARGE_DOC_EXTS.has(ext);
    return true;
  }

  function matchesLargeFileAge(file, ageKey, nowSec = Date.now() / 1000) {
    if (!ageKey || ageKey === "all") return true;
    const minDays = ageKey === "365d" ? 365 : ageKey === "90d" ? 90 : ageKey === "30d" ? 30 : 0;
    if (!minDays) return true;
    const mtime = Number(file && file.mtime);
    if (!Number.isFinite(mtime) || mtime <= 0) return false;
    return (nowSec - mtime) / 86400 >= minDays;
  }

  function matchesLargeFileQuery(file, rawQuery) {
    const q = normSearch(rawQuery || "").trim();
    if (!q) return true;
    const hay = normSearch(`${(file && file.name) || ""} ${(file && file.path) || ""}`);
    return hay.includes(q);
  }

  function renderSpaceLargeFilesTab() {
    const container = document.getElementById("view-container");
    const curPath = state.spacePath || "~";
    const d = state.spaceData;
    const thresholdMb = Number(state.prefs.large_file_threshold_mb) || 200;
    const thresholdLabel = formatThresholdLabel(thresholdMb);

    if (!d) {
      renderActionDock("");
      container.innerHTML = `
        <div class="card empty-state" style="display:flex; flex-direction:column; align-items:center; gap:14px;">
          <div>尚未分析任何目录。点击「开始分析」扫描大于 ${escapeHtml(thresholdLabel)} 的大文件（自动锁定代码仓库、虚拟机与软件内部文件）</div>
          ${renderSpaceIdleTargetStripHtml(curPath)}
          <button class="btn btn-primary" id="btn-start-large-scan">${icons.search} 开始分析</button>
        </div>
      `;
      bindSpaceIdleTargetStrip(container, curPath, () => renderSpaceLargeFilesTab());
      const startBtn = document.getElementById("btn-start-large-scan");
      if (startBtn) startBtn.onclick = () => runSpaceScan(state.spacePath || curPath || "~");
      return;
    }

    const allLargeRaw = Array.isArray(d.large_files) ? d.large_files : [];
    const scannedMinMb = Number(d._scannedMinLargeMb || 200);
    const minBytesFilter = thresholdMb * 1024 * 1024;
    const allLarge =
      thresholdMb > scannedMinMb
        ? allLargeRaw.filter((f) => Number(f.size_bytes || 0) >= minBytesFilter)
        : allLargeRaw;
    const needsLowerRescan = thresholdMb < scannedMinMb;
    const typeCounts = {
      all: allLarge.length,
      cleanable: allLarge.filter((f) => matchesLargeFileFilter(f, "cleanable")).length,
      archive: allLarge.filter((f) => matchesLargeFileFilter(f, "archive")).length,
      disk_image: allLarge.filter((f) => matchesLargeFileFilter(f, "disk_image")).length,
      media: allLarge.filter((f) => matchesLargeFileFilter(f, "media")).length,
      model_data: allLarge.filter((f) => matchesLargeFileFilter(f, "model_data")).length,
      doc: allLarge.filter((f) => matchesLargeFileFilter(f, "doc")).length,
    };
    const optionalTypeDefs = [
      ["disk_image", "磁盘镜像"],
      ["model_data", "模型与数据"],
      ["doc", "文档与设计"],
    ];
    if (
      state.spaceLargeFilter !== "all" &&
      state.spaceLargeFilter !== "cleanable" &&
      state.spaceLargeFilter !== "archive" &&
      state.spaceLargeFilter !== "media" &&
      !(typeCounts[state.spaceLargeFilter] > 0)
    ) {
      state.spaceLargeFilter = "all";
    }
    const typePillsHtml = [
      `<button class="cat-pill ${state.spaceLargeFilter === "all" ? "active" : ""}" data-large-filter="all">全部 (${typeCounts.all})</button>`,
      `<button class="cat-pill ${state.spaceLargeFilter === "cleanable" ? "active" : ""}" data-large-filter="cleanable">仅看可清理 (${typeCounts.cleanable})</button>`,
      `<button class="cat-pill ${state.spaceLargeFilter === "archive" ? "active" : ""}" data-large-filter="archive">压缩包与安装包 (${typeCounts.archive})</button>`,
      `<button class="cat-pill ${state.spaceLargeFilter === "media" ? "active" : ""}" data-large-filter="media">视频与媒体 (${typeCounts.media})</button>`,
      ...optionalTypeDefs
        .filter(([key]) => typeCounts[key] > 0)
        .map(
          ([key, label]) =>
            `<button class="cat-pill ${state.spaceLargeFilter === key ? "active" : ""}" data-large-filter="${key}">${label} (${typeCounts[key]})</button>`
        ),
    ].join("");

    const thresholdBannerHtml = needsLowerRescan
      ? `<div class="banner banner-info" style="margin-bottom:12px;">
           <span>大文件阈值已从 <strong>${escapeHtml(formatThresholdLabel(scannedMinMb))}</strong> 调低至 <strong>${escapeHtml(thresholdLabel)}</strong>，当前结果暂未包含较小的文件。</span>
           <button class="btn btn-sm btn-primary" id="btn-rescan-threshold">重新分析以补全</button>
         </div>`
      : "";

    container.innerHTML = `
      <div class="card">
        ${renderSpaceCrumbBarHtml(curPath, { showHistory: true, breadcrumbs: d.breadcrumbs })}
        <div class="card-header" style="flex-wrap:wrap;">
          <div>
            <span class="card-title" id="space-large-summary-slot">大于 ${escapeHtml(thresholdLabel)} 的大文件</span>
            <div class="muted">代码仓库、软件内部包与系统虚拟磁盘已自动加锁防误删 · 选中行按空格可快速预览</div>
          </div>
          <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
            <button class="btn btn-sm" id="btn-large-toggle-select-all">全选当前可清理项</button>
            <button class="btn btn-sm" id="btn-back-to-lens">← 返回空间占比</button>
          </div>
        </div>
        ${thresholdBannerHtml}
        <div class="large-filter-toolbar">
          <div class="large-controls-row">
            <div class="app-filter-pills" role="group" aria-label="大文件类型筛选">
              ${typePillsHtml}
            </div>
            <div class="seg-control" role="group" aria-label="大文件排序">
              <button class="seg-btn ${state.spaceLargeSort !== "oldest" ? "active" : ""}" data-large-sort="size">按体积最大</button>
              <button class="seg-btn ${state.spaceLargeSort === "oldest" ? "active" : ""}" data-large-sort="oldest">按最久未动</button>
            </div>
          </div>
          <div class="large-controls-secondary">
            <div class="large-age-pills" role="group" aria-label="未修改时间筛选">
              <button class="cat-pill ${state.spaceLargeAge === "all" ? "active" : ""}" data-large-age="all">不限时间</button>
              <button class="cat-pill ${state.spaceLargeAge === "30d" ? "active" : ""}" data-large-age="30d">30 天未动</button>
              <button class="cat-pill ${state.spaceLargeAge === "90d" ? "active" : ""}" data-large-age="90d">90 天未动</button>
              <button class="cat-pill ${state.spaceLargeAge === "365d" ? "active" : ""}" data-large-age="365d">1 年未动</button>
            </div>
            <input class="text-input large-search-input" id="space-large-search" value="${escapeHtml(state.spaceLargeQuery || "")}" placeholder="按文件名或路径筛选…" />
          </div>
        </div>
        <div id="space-large-list-slot"></div>
      </div>
    `;

    let currentFilteredLarge = [];
    const getFilteredLarge = () => {
      const nowSec = Date.now() / 1000;
      return allLarge
        .filter(
          (f) =>
            matchesLargeFileFilter(f, state.spaceLargeFilter) &&
            matchesLargeFileAge(f, state.spaceLargeAge, nowSec) &&
            matchesLargeFileQuery(f, state.spaceLargeQuery)
        )
        .slice()
        .sort((a, b) => {
          if (state.spaceLargeSort === "oldest") {
            const ma = typeof a.mtime === "number" ? a.mtime : Number.MAX_SAFE_INTEGER;
            const mb = typeof b.mtime === "number" ? b.mtime : Number.MAX_SAFE_INTEGER;
            if (ma !== mb) return ma - mb;
          }
          return (b.size_bytes || 0) - (a.size_bytes || 0);
        });
    };

    const syncBulkBtnLabel = () => {
      const bulkBtn = document.getElementById("btn-large-toggle-select-all");
      if (!bulkBtn) return;
      const selectable = currentFilteredLarge.filter((f) => f && f.can_trash);
      const allSelected = selectable.length > 0 && selectable.every((f) => state.spaceSelected.has(f.path));
      bulkBtn.disabled = selectable.length === 0;
      bulkBtn.textContent = allSelected ? `取消全选当前 (${selectable.length})` : `全选当前可清理项 (${selectable.length})`;
    };

    const renderSpaceLargeListOnly = () => {
      const listSlot = document.getElementById("space-large-list-slot");
      const summarySlot = document.getElementById("space-large-summary-slot");
      if (!listSlot) return;

      const filteredLarge = getFilteredLarge();
      currentFilteredLarge = filteredLarge;
      const filteredTotalBytes = filteredLarge.reduce((sum, f) => sum + (Number(f.size_bytes) || 0), 0);
      if (summarySlot) {
        summarySlot.innerHTML = `大于 ${escapeHtml(thresholdLabel)} 的大文件 (<span class="tabular">${filteredLarge.length}</span> · 共 <span class="tabular">${escapeHtml(formatSize(filteredTotalBytes))}</span>)`;
      }
      syncBulkBtnLabel();

      const visibleLarge = filteredLarge.slice(0, state.spaceLargeLimit);
      const hasMoreLarge = filteredLarge.length > visibleLarge.length;

      const hasExtraCondition = state.spaceLargeAge !== "all" || Boolean((state.spaceLargeQuery || "").trim());
      const emptyFilterMsg = hasExtraCondition
        ? "当前时间/关键词条件下未匹配到大文件，可放宽筛选条件重试"
        : state.spaceLargeFilter === "cleanable"
          ? `当前路径下没有可安全清理的 ${escapeHtml(thresholdLabel)} 以上大文件（受保护的 Docker/虚拟机/.git 已自动隐藏）`
          : state.spaceLargeFilter === "archive"
            ? `当前路径下未发现大于 ${escapeHtml(thresholdLabel)} 的压缩包或安装包文件`
            : state.spaceLargeFilter === "disk_image"
              ? `当前路径下未发现大于 ${escapeHtml(thresholdLabel)} 的磁盘镜像文件`
              : state.spaceLargeFilter === "media"
                ? `当前路径下未发现大于 ${escapeHtml(thresholdLabel)} 的视频或媒体文件`
                : state.spaceLargeFilter === "model_data"
                  ? `当前路径下未发现大于 ${escapeHtml(thresholdLabel)} 的模型权重或数据库文件`
                  : state.spaceLargeFilter === "doc"
                    ? `当前路径下未发现大于 ${escapeHtml(thresholdLabel)} 的文档或设计源文件`
                    : `当前文件夹下未发现实际占用大于 ${escapeHtml(thresholdLabel)} 的单个文件`;

      listSlot.innerHTML = `
        <div class="item-list">
          ${
            visibleLarge.length
              ? visibleLarge
                  .map((f, fidx) => {
                    const crumb = formatPathBreadcrumb(f.path);
                    const isChecked = Boolean(f.can_trash && state.spaceSelected.has(f.path));
                    const ageDays =
                      typeof f.mtime === "number" && f.mtime > 0
                        ? Math.floor((Date.now() / 1000 - f.mtime) / 86400)
                        : null;
                    return `
                      <div class="scan-row" tabindex="0" data-ql-path="${escapeHtml(f.path)}" data-ctx-type="large" data-ctx-path="${escapeHtml(f.path)}" data-item-path="${escapeHtml(f.path)}">
                        <div class="scan-left">
                          ${
                            f.can_trash
                              ? `<input type="checkbox" class="space-large-cb" data-large-sel="${fidx}" ${isChecked ? "checked" : ""} aria-label="选择 ${escapeHtml(f.name)}" />`
                              : `<span class="space-lock-cell" title="${escapeHtml(f.block_reason || "受系统或隐私保护")}" aria-label="受保护">${icons.lock}</span>`
                          }
                          <div style="min-width:0; flex:1;">
                            <div class="scan-title-line">
                              <span>${escapeHtml(f.name)}</span>
                              ${
                                f.is_sparse && f.logical_size_human
                                  ? `<span class="badge badge-blue">虚占文件 · 上限 ${escapeHtml(f.logical_size_human)}</span>`
                                  : ""
                              }
                              ${
                                ageDays !== null && ageDays >= 90
                                  ? `<span class="badge badge-muted tabular">${ageDays} 天未动</span>`
                                  : ""
                              }
                            </div>
                            <div class="path-crumb" title="${escapeHtml(f.path)}">${escapeHtml(crumb)}</div>
                            ${
                              f.mtime_iso
                                ? `<div class="muted tabular" style="margin-top:2px; font-size:11.6px;">最后修改：${escapeHtml(formatFriendlyTime(f.mtime_iso))}</div>`
                                : ""
                            }
                            <details class="tech-details">
                              <summary>查看完整路径</summary>
                              <div class="tech-details-body mono">${escapeHtml(f.path)}</div>
                            </details>
                          </div>
                        </div>
                        <div class="scan-right">
                          <div class="size-tag">${f.size_human}</div>
                          <div class="row-actions">
                            <button class="icon-action-btn" data-large-ql="${fidx}" title="快速预览（或选中行后按空格）">${icons.eye} <span>预览</span></button>
                            <button class="icon-action-btn" data-large-reveal="${fidx}" title="在访达中定位">${icons.folder} <span>定位</span></button>
                            ${
                              f.can_trash
                                ? `<button class="icon-action-btn danger" data-large-trash="${fidx}" title="移入废纸篓">${icons.trash} <span>移入废纸篓</span></button>`
                                : `<span class="badge badge-muted" title="${escapeHtml(f.block_reason || "受保护")}">受保护</span>`
                            }
                          </div>
                        </div>
                      </div>
                    `;
                  })
                  .join("")
              : `<div class="empty-state">${emptyFilterMsg}</div>`
          }
        </div>
        ${
          hasMoreLarge
            ? `<div class="load-more-row"><button class="btn" id="btn-space-more">展开更多大文件 (还有 ${filteredLarge.length - visibleLarge.length} 个)</button></div>`
            : ""
        }
      `;

      applyRestoredRowHighlight(listSlot);
      listSlot.querySelectorAll(".scan-row[data-ql-path]").forEach((row) => {
        row.onclick = (e) => {
          if (e.target && e.target.closest("button, input, a, summary, details")) return;
          if (typeof row.focus === "function") row.focus({ preventScroll: true });
        };
      });
      listSlot.querySelectorAll(".space-large-cb").forEach((cb) => {
        cb.onchange = () => {
          const f = visibleLarge[Number(cb.dataset.largeSel)];
          if (!f || !f.can_trash) return;
          if (cb.checked) state.spaceSelected.add(f.path);
          else state.spaceSelected.delete(f.path);
          syncBulkBtnLabel();
          renderSpaceActionDock();
        };
      });
      listSlot.querySelectorAll("[data-large-ql]").forEach((b) => {
        b.onclick = (e) => {
          e.stopPropagation();
          const f = visibleLarge[Number(b.dataset.largeQl)];
          if (f) quickLookByPath(f.path);
        };
      });
      listSlot.querySelectorAll("[data-large-reveal]").forEach((b) => {
        b.onclick = () => revealByPath(visibleLarge[Number(b.dataset.largeReveal)].path);
      });
      listSlot.querySelectorAll("[data-large-trash]").forEach((b) => {
        b.onclick = () => {
          const f = visibleLarge[Number(b.dataset.largeTrash)];
          if (f) executeSpaceTrash([f]);
        };
      });
      const moreLargeBtn = document.getElementById("btn-space-more");
      if (moreLargeBtn) {
        moreLargeBtn.onclick = () => {
          state.spaceLargeLimit += PAGE_SIZE_LARGE_FILES;
          renderSpaceLargeListOnly();
        };
      }
      renderSpaceActionDock();
    };

    bindSpaceCrumbBarEvents(container, curPath, { onSelectDir: (nextDir) => runSpaceScan(nextDir) });
    container.querySelectorAll("[data-crumb-idx]").forEach((b) => {
      b.onclick = () => runSpaceScan(d.breadcrumbs[Number(b.dataset.crumbIdx)].path);
    });

    const rescanThreshBtn = document.getElementById("btn-rescan-threshold");
    if (rescanThreshBtn) {
      rescanThreshBtn.onclick = () => runSpaceScan(curPath);
    }

    const backBtn = document.getElementById("btn-back-to-lens");
    if (backBtn) {
      backBtn.onclick = () => {
        state.spaceSubTab = "lens";
        triggerViewEnter(document.getElementById("view-container"));
        renderSpaceView();
      };
    }

    const bulkToggleBtn = document.getElementById("btn-large-toggle-select-all");
    if (bulkToggleBtn) {
      bulkToggleBtn.onclick = () => {
        const selectable = currentFilteredLarge.filter((f) => f && f.can_trash);
        if (!selectable.length) return;
        const allSelected = selectable.every((f) => state.spaceSelected.has(f.path));
        selectable.forEach((f) => {
          if (allSelected) state.spaceSelected.delete(f.path);
          else state.spaceSelected.add(f.path);
        });
        renderSpaceLargeListOnly();
      };
    }

    container.querySelectorAll("[data-large-filter]").forEach((btn) => {
      btn.onclick = () => {
        state.spaceLargeFilter = btn.dataset.largeFilter || "all";
        state.spaceLargeLimit = PAGE_SIZE_LARGE_FILES;
        container.querySelectorAll("[data-large-filter]").forEach((b) => {
          b.classList.toggle("active", b === btn);
        });
        renderSpaceLargeListOnly();
      };
    });
    container.querySelectorAll("[data-large-age]").forEach((btn) => {
      btn.onclick = () => {
        state.spaceLargeAge = btn.dataset.largeAge || "all";
        state.spaceLargeLimit = PAGE_SIZE_LARGE_FILES;
        container.querySelectorAll("[data-large-age]").forEach((b) => {
          b.classList.toggle("active", b === btn);
        });
        renderSpaceLargeListOnly();
      };
    });
    container.querySelectorAll("[data-large-sort]").forEach((btn) => {
      btn.onclick = () => {
        state.spaceLargeSort = btn.dataset.largeSort === "oldest" ? "oldest" : "size";
        state.spaceLargeLimit = PAGE_SIZE_LARGE_FILES;
        container.querySelectorAll("[data-large-sort]").forEach((b) => {
          b.classList.toggle("active", b === btn);
        });
        syncAllSegIndicators(true);
        renderSpaceLargeListOnly();
      };
    });

    const largeSearchInput = document.getElementById("space-large-search");
    if (largeSearchInput) {
      let composing = false;
      largeSearchInput.oncompositionstart = () => {
        composing = true;
      };
      largeSearchInput.oncompositionend = () => {
        composing = false;
        state.spaceLargeQuery = largeSearchInput.value;
        state.spaceLargeLimit = PAGE_SIZE_LARGE_FILES;
        renderSpaceLargeListOnly();
      };
      largeSearchInput.oninput = () => {
        if (composing) return;
        state.spaceLargeQuery = largeSearchInput.value;
        state.spaceLargeLimit = PAGE_SIZE_LARGE_FILES;
        renderSpaceLargeListOnly();
      };
    }

    syncAllSegIndicators(true);
    renderSpaceLargeListOnly();
  }

  async function runSpaceScan(path, opts = {}) {
    const token = beginScanToken();
    const epoch = token.epoch;
    const minLargeMb = Number(state.prefs.large_file_threshold_mb) || 200;
    const historyMode = (opts && opts.historyMode) || "push";
    const targetHistoryIndex = opts && Number.isInteger(opts.targetHistoryIndex) ? opts.targetHistoryIndex : null;
    const prevSpacePath = state.spacePath;
    const prevHistoryIndex = state.spaceHistoryIndex;
    state.spaceSelected.clear();
    renderActionDock("");
    renderScanningOrb(
      `正在统计空间占用：${path === "~" ? "主目录" : path}`,
      "按实际占用磁盘空间精确计算，已自动跳过软链接死循环",
      async () => {
        await cancelActiveScan(true, token.scanId);
        state.spacePath = prevSpacePath;
        state.spaceHistoryIndex = prevHistoryIndex;
        if (epoch !== state.viewEpoch || state.view !== "space") return;
        renderSpaceView();
        showToast("已停止当前分析");
      },
      null,
      {
        emblemKey: "space",
        scanId: token.scanId,
        stages: [
          "正在并发遍历一级子目录结构",
          "正在计算实际物理占用（识别 APFS 稀疏文件）",
          "正在聚合大文件排行榜与双环占比树",
        ],
      }
    );
    try {
      const res = await api.scanSpace(path, minLargeMb, token.controller.signal, token.scanId);
      if (!isCurrentScan(token) || epoch !== state.viewEpoch || state.view !== "space") return;
      finishScanToken(token);
      res._scannedMinLargeMb = minLargeMb;
      state.spaceData = res;
      state.spacePath = res.real_path;
      if (historyMode === "navigate" && targetHistoryIndex !== null) {
        state.spaceHistoryIndex = Math.max(0, Math.min(state.spaceHistoryStack.length - 1, targetHistoryIndex));
      } else if (historyMode !== "navigate" && res.real_path) {
        const curAt = state.spaceHistoryStack[state.spaceHistoryIndex];
        if (curAt !== res.real_path) {
          const nextStack = state.spaceHistoryStack.slice(0, state.spaceHistoryIndex + 1);
          nextStack.push(res.real_path);
          if (nextStack.length > 30) nextStack.shift();
          state.spaceHistoryStack = nextStack;
          state.spaceHistoryIndex = nextStack.length - 1;
        }
      }
      state.spaceSelected.clear();
      state.spaceLargeLimit = PAGE_SIZE_LARGE_FILES;
      renderSpaceView();
    } catch (err) {
      finishScanToken(token);
      if (state.viewEpoch === epoch) {
        state.spacePath = prevSpacePath;
        state.spaceHistoryIndex = prevHistoryIndex;
      }
      if (err && err.isAbort) return;
      if (epoch !== state.viewEpoch || state.view !== "space") return;
      renderSpaceView();
      showToast(err.message);
    }
  }

  function navigateSpaceHistory(delta) {
    if (!Array.isArray(state.spaceHistoryStack) || !state.spaceHistoryStack.length) return;
    const nextIdx = state.spaceHistoryIndex + delta;
    if (nextIdx < 0 || nextIdx >= state.spaceHistoryStack.length) {
      showToast(delta < 0 ? "已在最早访问的目录" : "已在最新的目录");
      return;
    }
    const targetPath = state.spaceHistoryStack[nextIdx];
    if (targetPath) {
      runSpaceScan(targetPath, { historyMode: "navigate", targetHistoryIndex: nextIdx });
    }
  }

  function scoreDuplicateKeepPriority(filePath, mtime = 0) {
    const raw = String(filePath || "");
    const lower = raw.toLowerCase();
    const parts = raw.split("/").filter(Boolean);
    const depth = parts.length;
    const baseName = (parts[parts.length - 1] || "").toLowerCase();

    const archiveTokens = [
      "/documents/", "/pictures/", "/movies/", "/music/",
      "/projects/", "/archive/", "/work/", "/归档/", "/素材/",
    ];
    const inboxTokens = ["/downloads/", "/desktop/", "/tmp/", "/temp/"];
    const looksCopyName =
      /副本| copy(\.[^.]*)?$| \(\d+\)(\.[^.]*)?$|_\d+(\.[^.]*)?$/.test(baseName);

    let tier = 1;
    if (inboxTokens.some((tok) => lower.includes(tok)) || looksCopyName) {
      tier = 2;
    } else if (archiveTokens.some((tok) => lower.includes(tok))) {
      tier = 0;
    }
    return {
      tier,
      depth,
      len: raw.length,
      mtime: Number(mtime) || 0,
      path: raw,
    };
  }
  window.__klearScoreDupKeep = scoreDuplicateKeepPriority;

  function renderDuplicateTab() {
    const container = document.getElementById("view-container");
    const modeBarHtml = `
      <div class="subtab-bar">
        <div class="seg-control">
          <button class="seg-btn ${state.dupMode === "exact" ? "active" : ""}" id="dup-mode-exact">完全相同的文件</button>
          <button class="seg-btn ${state.dupMode === "similar" ? "active" : ""}" id="dup-mode-similar">画面相似的图片</button>
        </div>
      </div>
    `;
    if (state.dupMode === "similar") {
      renderSimilarImagesTab(container, modeBarHtml);
      return;
    }

    const d = state.dupData;
    const defaultTarget = state.dupTargetPath || (d && d.target_path) || "~/Downloads";

    const filteredGroups = d
      ? d.groups.filter((g) => {
          if (state.dupFilter === "same_name") return !g.has_different_names;
          if (state.dupFilter === "diff_name") return g.has_different_names;
          return true;
        })
      : [];

    const sameNameCount = d ? d.groups.filter((g) => !g.has_different_names).length : 0;
    const diffNameCount = d ? d.groups.filter((g) => g.has_different_names).length : 0;

    let selCount = 0;
    let selBytes = 0;
    if (d) {
      d.groups.forEach((g) => {
        g.files.forEach((f) => {
          if (state.dupSelected.has(f.path) && f.can_trash) {
            selCount += 1;
            selBytes += g.size_bytes;
          }
        });
      });
    }

    const visibleGroups = filteredGroups.slice(0, state.dupGroupLimit);
    const hasMoreGroups = filteredGroups.length > visibleGroups.length;

    const groupsHtml = d
      ? visibleGroups.length
        ? visibleGroups
            .map((g, gidx) => {
              const isExpanded = state.dupExpanded.has(g.group_id);
              const uncheckedCount = g.files.filter((f) => !state.dupSelected.has(f.path)).length;
              const selectedInGroup = g.files.filter((f) => state.dupSelected.has(f.path) && f.can_trash).length;
              const firstThumb = g.is_image ? api.thumbnailUrl(g.files[0].path) : "";

              return `
                <div class="dup-group-card" data-dup-group-idx="${gidx}">
                  <div class="dup-group-head" data-dup-toggle="${gidx}">
                    <div style="display:flex; align-items:center; gap:12px; min-width:0;">
                      ${
                        g.is_image
                          ? `<button class="dup-thumb-btn" data-thumb-group="${gidx}" title="点击查看大图"><img src="${firstThumb}" loading="lazy" alt="缩略图" /></button>`
                          : `<div class="dup-thumb-btn">${icons.image}</div>`
                      }
                      <div style="min-width:0;">
                        <div class="scan-title-line">
                          <span>${escapeHtml(g.files[0].name)}</span>
                          <span class="badge badge-muted">${g.files.length} 份内容 100% 相同</span>
                          ${
                            g.has_different_names
                              ? `<span class="badge badge-yellow">不同文件名</span>`
                              : `<span class="badge badge-green">同名副本</span>`
                          }
                          <span class="badge badge-red dup-group-sel-badge ${selectedInGroup > 0 ? "" : "hidden"}">已选清理 ${selectedInGroup} 份</span>
                        </div>
                        <div class="muted tabular" style="margin-top:2px;">
                          单文件 ${g.size_human} · 最多可省 <strong>${g.wasted_human}</strong>
                        </div>
                      </div>
                    </div>
                    <div style="display:flex; align-items:center; gap:8px; flex-shrink:0;">
                      <span class="muted">${isExpanded ? "收起" : "展开核对"}</span>
                      <span style="display:inline-flex; transform:${isExpanded ? "rotate(180deg)" : "rotate(0deg)"}; transition:transform 0.15s;">${icons.chevronDown}</span>
                    </div>
                  </div>
                  ${
                    g.has_different_names
                      ? `<div class="dup-diff-banner">${icons.alertTriangle} <span>这组文件内容完全相同，但文件名不同，可能是不同编号文件夹的配套素材，删除前请确认。</span></div>`
                      : ""
                  }
                  ${
                    isExpanded
                      ? `<div class="dup-group-body">
                          ${g.files
                            .map((f, fidx) => {
                              const checked = state.dupSelected.has(f.path);
                              const isLastSurvivor = !checked && uncheckedCount <= 1;
                              const disabled = !f.can_trash || isLastSurvivor;
                              const rowCls = checked ? "is-trash" : "is-keep";
                              const statusBadge = !f.can_trash
                                ? `<span class="badge badge-muted dup-row-status-badge">受保护</span>`
                                : checked
                                ? `<span class="badge badge-red dup-row-status-badge">待移入废纸篓</span>`
                                : `<span class="badge badge-green dup-row-status-badge">${isLastSurvivor ? "至少保留 1 份" : "将保留"}</span>`;
                              const thumbHtml = g.is_image
                                ? `<button class="dup-thumb-btn" data-thumb-g="${gidx}" data-thumb-f="${fidx}" title="点击放大预览图片"><img src="${api.thumbnailUrl(f.path)}" loading="lazy" alt="${escapeHtml(f.name)}" /></button>`
                                : "";

                              return `
                                <div class="dup-file-row ${rowCls}" tabindex="0" data-ql-path="${escapeHtml(f.path)}" data-ctx-type="dup" data-ctx-group-id="${escapeHtml(g.group_id)}" data-ctx-path="${escapeHtml(f.path)}">
                                  <div class="scan-left" style="align-items:center;">
                                    <input type="checkbox" class="dup-cb" data-dg="${gidx}" data-df="${fidx}" ${checked ? "checked" : ""} ${disabled ? "disabled" : ""} />
                                    ${thumbHtml}
                                    <div style="min-width:0; flex:1;">
                                      <div class="scan-title-line">
                                        <span>${escapeHtml(f.name)}</span>
                                        ${statusBadge}
                                      </div>
                                      <div class="path-crumb" title="${escapeHtml(f.path)}">${escapeHtml(formatPathBreadcrumb(f.path))}</div>
                                      <div class="muted tabular" style="margin-top:2px;">修改于 ${escapeHtml(formatFriendlyTime(f.mtime_iso))}</div>
                                      <details class="tech-details">
                                        <summary>查看完整路径</summary>
                                        <div class="tech-details-body mono">${escapeHtml(f.path)}</div>
                                      </details>
                                    </div>
                                  </div>
                                  <div class="row-actions" style="opacity:1;">
                                    <button class="icon-action-btn" data-dup-ql-g="${gidx}" data-dup-ql-f="${fidx}" title="快速预览（或选中行后按空格）">${icons.eye} <span>预览</span></button>
                                    <button class="icon-action-btn" data-dup-reveal-g="${gidx}" data-dup-reveal-f="${fidx}" title="在访达中定位">${icons.folder} <span>定位</span></button>
                                  </div>
                                </div>
                              `;
                            })
                            .join("")}
                        </div>`
                      : ""
                  }
                </div>
              `;
            })
            .join("")
        : `<div class="card empty-state">当前筛选条件下暂无重复文件</div>`
      : "";

    const bodyHtml = d
      ? `
        <div class="banner banner-success">
          <div class="tabular">
            发现 <strong>${d.total_groups}</strong> 组内容 100% 相同的文件 · 最多可节省 <strong>${d.total_wasted_human}</strong>（系统会强制每组至少保留 1 份，绝不会全部删光）
          </div>
          <details class="tech-details" style="margin-top:0;">
            <summary>查看技术细节</summary>
            <div class="tech-details-body tabular">已扫描文件 ${d.funnel.total_files_scanned} 个 → 同体积候选 ${d.funnel.stage1_size_candidates} 个 → 局部比对 ${d.funnel.stage2_partial_hash_candidates} 个 → 完全一致 ${d.funnel.stage3_exact_duplicate_files} 个</div>
          </details>
        </div>

        <div class="category-tabs">
          <button class="cat-pill ${state.dupFilter === "all" ? "active" : ""}" data-dfilter="all">全部重复 (${d.groups.length})</button>
          <button class="cat-pill ${state.dupFilter === "same_name" ? "active" : ""}" data-dfilter="same_name">仅看同名重复 · 推荐优先清 (${sameNameCount})</button>
          <button class="cat-pill ${state.dupFilter === "diff_name" ? "active" : ""}" data-dfilter="diff_name">不同名但内容相同 (${diffNameCount})</button>
        </div>

        <div class="dup-strategy-bar">
          <button class="btn btn-sm" id="btn-keep-shallow" title="优先保留文稿/图片等浅层归档路径，自动勾选下载目录与深层副本">优先保留浅层/归档路径</button>
          <button class="btn btn-sm" id="btn-keep-oldest">保留最早，选其余</button>
          <button class="btn btn-sm" id="btn-keep-newest">保留最新，选其余</button>
          <label class="toggle-pill" title="开启后，所有一键勾选策略仅作用于文件名完全相同的组，自动跳过不同名素材组">
            <input type="checkbox" id="cb-dup-same-name-only" ${state.dupSameNameOnly ? "checked" : ""} />
            <span>仅在同名副本中勾选</span>
          </label>
        </div>

        <div class="item-list">${groupsHtml}</div>
        ${
          hasMoreGroups
            ? `<div class="load-more-row"><button class="btn" id="btn-dup-more">展开更多重复组 (还有 ${filteredGroups.length - visibleGroups.length} 组)</button></div>`
            : ""
        }
      `
      : `<div class="card empty-state">选择一个文件夹（如「下载」或素材目录），帮您找出内容完全相同的重复图片与文件。每组都会强制至少保留 1 份，支持图片缩略图预览核对。</div>`;

    container.innerHTML = `
      <div class="card">
        <div class="dup-header-bar">
          ${modeBarHtml}
          <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
            <span class="muted tabular" title="${escapeHtml(defaultTarget)}">目标：<strong style="color:var(--text-primary);">${escapeHtml(formatSpaceIdleTargetLabel(defaultTarget))}</strong></span>
            ${renderSpaceDirMenuHtml(defaultTarget, {
              extraPresets: [
                { path: "~/Downloads", label: "下载 (~/Downloads)" },
                { path: "~/Desktop", label: "桌面 (~/Desktop)" },
                { path: "~/Documents", label: "文稿 (~/Documents)" },
                { path: "~", label: "主目录 (~)" },
              ],
            })}
            <label class="toggle-pill" title="关闭后可找出 1 KB ~ 1 MB 的零碎小文件">
              <input type="checkbox" id="cb-dup-skip-small" ${state.dupSkipSmall ? "checked" : ""} />
              <span>跳过 &lt;1 MB</span>
            </label>
            <button class="btn btn-primary btn-sm" id="btn-run-dup">${icons.search} ${d ? "重新查找" : "查找重复文件"}</button>
          </div>
        </div>
      </div>
      ${bodyHtml}
    `;
    syncAllSegIndicators(true);
    bindSpaceCrumbBarEvents(container, defaultTarget, {
      onSelectDir: (nextDir) => {
        state.dupTargetPath = nextDir;
        runDuplicateScan(nextDir);
      },
      onReRender: () => renderDuplicateTab(),
    });

    const bindDupDockEvents = () => {
      const dupClear = document.getElementById("btn-dup-clear");
      if (dupClear) {
        dupClear.onclick = () => {
          state.dupSelected.clear();
          if (d) {
            visibleGroups.forEach((_, gidx) => syncDupGroupUI(gidx));
          }
          updateDupDockOnly();
        };
      }
      const dupTrash = document.getElementById("btn-dup-trash");
      if (dupTrash && d) {
        dupTrash.onclick = () => {
          const metaByPath = new Map();
          d.groups.forEach((g) => {
            g.files.forEach((f) => {
              metaByPath.set(f.path, { size_bytes: g.size_bytes, size_human: g.size_human });
            });
          });
          const paths = [...state.dupSelected];
          const groupLists = d.groups.map((g) => g.files.map((f) => f.path));
          confirmTrashItems(
            paths.map((p) => {
              const meta = metaByPath.get(p) || {};
              return {
                name: p.split("/").pop(),
                path: p,
                size_bytes: meta.size_bytes,
                size_human: meta.size_human || "",
              };
            }),
            async () => {
              const receipt = await api.trashPaths(paths, "manual_duplicate", groupLists);
              return async () => {
                closeModal();
                showCombinedReceipt([receipt], async () => runDuplicateScan(d.target_path));
              };
            }
          );
        };
      }
    };

    const updateDupDockOnly = () => {
      if (!d || !d.groups.length) {
        renderActionDock("");
        return;
      }
      let nextCount = 0;
      let nextBytes = 0;
      d.groups.forEach((g) => {
        g.files.forEach((f) => {
          if (state.dupSelected.has(f.path) && f.can_trash) {
            nextCount += 1;
            nextBytes += g.size_bytes;
          }
        });
      });
      renderActionDock(`
        <div class="dock-summary">
          <span class="status-dot ${nextCount > 0 ? "dot-blue" : "dot-muted"}"></span>
          <span>已选 <strong>${nextCount}</strong> 个副本 · 预计移入废纸篓 <strong>${formatSize(nextBytes)}</strong></span>
        </div>
        <div class="dock-actions">
          <button class="btn btn-sm" id="btn-dup-clear">清空选择</button>
          <button class="btn btn-danger" id="btn-dup-trash" ${nextCount === 0 ? "disabled" : ""}>${icons.trash} 移入废纸篓 (${nextCount})</button>
        </div>
      `);
      bindDupDockEvents();
    };

    const syncDupGroupUI = (gidx) => {
      const g = visibleGroups[gidx];
      if (!g) return;
      const cardEl = container.querySelector(`.dup-group-card[data-dup-group-idx="${gidx}"]`);
      if (!cardEl) return;
      const uncheckedCount = g.files.filter((x) => !state.dupSelected.has(x.path)).length;
      const selectedInGroup = g.files.filter((x) => state.dupSelected.has(x.path) && x.can_trash).length;
      const selBadge = cardEl.querySelector(".dup-group-sel-badge");
      if (selBadge) {
        selBadge.classList.toggle("hidden", selectedInGroup === 0);
        if (selectedInGroup > 0) selBadge.textContent = `已选清理 ${selectedInGroup} 份`;
      }
      const rowEls = [...cardEl.querySelectorAll(".dup-file-row")];
      rowEls.forEach((rowEl, fidx) => {
        const f = g.files[fidx];
        if (!f) return;
        const checked = state.dupSelected.has(f.path);
        const isLastSurvivor = !checked && uncheckedCount <= 1;
        rowEl.classList.toggle("is-trash", checked);
        rowEl.classList.toggle("is-keep", !checked);
        const cb = rowEl.querySelector(".dup-cb");
        if (cb) {
          cb.checked = checked;
          cb.disabled = !f.can_trash || isLastSurvivor;
        }
        const badge = rowEl.querySelector(".dup-row-status-badge");
        if (badge) {
          badge.classList.remove("badge-muted", "badge-red", "badge-green");
          if (!f.can_trash) {
            badge.classList.add("badge-muted");
            badge.textContent = "受保护";
          } else if (checked) {
            badge.classList.add("badge-red");
            badge.textContent = "待移入废纸篓";
          } else {
            badge.classList.add("badge-green");
            badge.textContent = isLastSurvivor ? "至少保留 1 份" : "将保留";
          }
        }
      });
    };

    if (d && d.groups.length) {
      updateDupDockOnly();
    } else {
      renderActionDock("");
    }

    document.getElementById("dup-mode-exact").onclick = () => {
      if (state.dupMode === "exact") return;
      state.viewEpoch += 1;
      if (state.activeScan) cancelActiveScan(true, state.activeScan.scanId).catch(() => {});
      state.dupMode = "exact";
      renderDuplicateTab();
    };
    document.getElementById("dup-mode-similar").onclick = () => {
      if (state.dupMode === "similar") return;
      state.viewEpoch += 1;
      if (state.activeScan) cancelActiveScan(true, state.activeScan.scanId).catch(() => {});
      state.dupMode = "similar";
      renderDuplicateTab();
    };
    document.getElementById("cb-dup-skip-small").onchange = (e) => {
      state.dupSkipSmall = Boolean(e.target.checked);
    };
    document.getElementById("btn-run-dup").onclick = () => {
      runDuplicateScan(defaultTarget);
    };

    if (d) {
      container.querySelectorAll("[data-dfilter]").forEach((btn) => {
        btn.onclick = () => {
          state.dupFilter = btn.dataset.dfilter;
          state.dupGroupLimit = PAGE_SIZE_DUP_GROUPS;
          renderDuplicateTab();
        };
      });

      container.querySelectorAll("[data-dup-toggle]").forEach((head) => {
        head.onclick = (e) => {
          if (e.target.closest("[data-thumb-group]")) return;
          const g = visibleGroups[Number(head.dataset.dupToggle)];
          if (!g) return;
          if (state.dupExpanded.has(g.group_id)) state.dupExpanded.delete(g.group_id);
          else state.dupExpanded.add(g.group_id);
          renderDuplicateTab();
        };
      });

      container.querySelectorAll("[data-thumb-group]").forEach((btn) => {
        btn.onclick = (e) => {
          e.stopPropagation();
          const g = visibleGroups[Number(btn.dataset.thumbGroup)];
          if (g && g.files.length) openImageLightbox(g.files[0]);
        };
      });

      container.querySelectorAll("[data-thumb-g]").forEach((btn) => {
        btn.onclick = () => {
          const g = visibleGroups[Number(btn.dataset.thumbG)];
          const f = g && g.files[Number(btn.dataset.thumbF)];
          if (f) openImageLightbox(f);
        };
      });

      container.querySelectorAll(".dup-cb").forEach((cb) => {
        cb.onchange = () => {
          const gidx = Number(cb.dataset.dg);
          const g = visibleGroups[gidx];
          const f = g && g.files[Number(cb.dataset.df)];
          if (!g || !f) return;
          if (cb.checked) {
            const unchecked = g.files.filter((x) => !state.dupSelected.has(x.path)).length;
            if (unchecked <= 1) {
              cb.checked = false;
              showToast("每组重复文件至少需保留 1 份");
              return;
            }
            state.dupSelected.add(f.path);
          } else {
            state.dupSelected.delete(f.path);
          }
          syncDupGroupUI(gidx);
          updateDupDockOnly();
        };
      });

      container.querySelectorAll(".dup-file-row[data-ql-path]").forEach((row) => {
        row.onclick = (e) => {
          if (e.target && e.target.closest("button, input, a, summary, details")) return;
          if (typeof row.focus === "function") row.focus({ preventScroll: true });
        };
      });

      container.querySelectorAll("[data-dup-ql-g]").forEach((btn) => {
        btn.onclick = (e) => {
          e.stopPropagation();
          const g = visibleGroups[Number(btn.dataset.dupQlG)];
          const f = g && g.files[Number(btn.dataset.dupQlF)];
          if (f) quickLookByPath(f.path);
        };
      });

      container.querySelectorAll("[data-dup-reveal-g]").forEach((btn) => {
        btn.onclick = () => {
          const g = visibleGroups[Number(btn.dataset.dupRevealG)];
          const f = g && g.files[Number(btn.dataset.dupRevealF)];
          if (f) revealByPath(f.path);
        };
      });

      const moreDupBtn = document.getElementById("btn-dup-more");
      if (moreDupBtn) {
        moreDupBtn.onclick = () => {
          state.dupGroupLimit += PAGE_SIZE_DUP_GROUPS;
          renderDuplicateTab();
        };
      }

      const selectByStrategy = (mode) => {
        state.dupSelected.clear();
        let touchedGroups = 0;
        let selectedFiles = 0;
        filteredGroups.forEach((g) => {
          if (state.dupSameNameOnly && g.has_different_names) return;
          const protectedFiles = g.files.filter((f) => !f.can_trash);
          const trashable = g.files
            .filter((f) => f.can_trash)
            .sort((a, b) => {
              if (mode === "shallow") {
                const sa = scoreDuplicateKeepPriority(a.path, a.mtime);
                const sb = scoreDuplicateKeepPriority(b.path, b.mtime);
                if (sa.tier !== sb.tier) return sa.tier - sb.tier;
                if (sa.depth !== sb.depth) return sa.depth - sb.depth;
                if (sa.len !== sb.len) return sa.len - sb.len;
                if (sa.mtime !== sb.mtime) return sa.mtime - sb.mtime;
                return sa.path.localeCompare(sb.path);
              }
              const diff = mode === "newest" ? b.mtime - a.mtime : a.mtime - b.mtime;
              if (diff !== 0) return diff;
              return a.path.localeCompare(b.path);
            });
          // If a protected file already survives, all trashable files can be selected; otherwise keep index 0!
          const toSelect = protectedFiles.length > 0 ? trashable : trashable.slice(1);
          if (toSelect.length > 0) touchedGroups += 1;
          toSelect.forEach((f) => {
            state.dupSelected.add(f.path);
            selectedFiles += 1;
          });
        });
        showToast(
          selectedFiles > 0
            ? `已按策略选中 ${touchedGroups} 组共 ${selectedFiles} 个可清理副本（每组均保留至少 1 份）`
            : "当前筛选范围内没有可勾选的副本"
        );
        renderDuplicateTab();
      };

      const keepShallow = document.getElementById("btn-keep-shallow");
      if (keepShallow) keepShallow.onclick = () => selectByStrategy("shallow");
      const keepOld = document.getElementById("btn-keep-oldest");
      if (keepOld) keepOld.onclick = () => selectByStrategy("oldest");
      const keepNew = document.getElementById("btn-keep-newest");
      if (keepNew) keepNew.onclick = () => selectByStrategy("newest");
      const sameNameCb = document.getElementById("cb-dup-same-name-only");
      if (sameNameCb) {
        sameNameCb.onchange = (e) => {
          state.dupSameNameOnly = Boolean(e.target.checked);
          if (state.dupSameNameOnly) {
            filteredGroups.forEach((g) => {
              if (g.has_different_names) {
                g.files.forEach((f) => state.dupSelected.delete(f.path));
              }
            });
          }
          renderDuplicateTab();
        };
      }
    }
  }

  function openImageLightbox(file, modalOpts = {}) {
    openModal(
      `图片预览 · ${file.name}`,
      `
        <img class="dup-lightbox-img" src="${api.thumbnailUrl(file.path)}" alt="${escapeHtml(file.name)}" />
        <div class="muted" style="text-align:center;">${escapeHtml(formatPathBreadcrumb(file.path))} · 修改于 ${escapeHtml(formatFriendlyTime(file.mtime_iso))}</div>
        <details class="tech-details">
          <summary>查看完整路径</summary>
          <div class="tech-details-body mono">${escapeHtml(file.path)}</div>
        </details>
      `,
      `
        <button class="btn" id="btn-lightbox-reveal">${icons.folder} 在访达中定位</button>
        <button class="btn btn-primary" id="btn-lightbox-close">关闭</button>
      `,
      "",
      modalOpts
    );
    document.getElementById("btn-lightbox-reveal").onclick = () => revealByPath(file.path);
    document.getElementById("btn-lightbox-close").onclick = () => closeModal();
  }

  function renderSimilarImagesTab(container, modeBarHtml) {
    const d = state.simData;
    const defaultTarget = state.simTargetPath || (d && d.target_path) || "~/Downloads";

    let selCount = 0;
    let selBytes = 0;
    if (d) {
      d.groups.forEach((g) => {
        g.files.forEach((f) => {
          if (state.simSelected.has(f.path) && f.can_trash) {
            selCount += 1;
            selBytes += f.size_bytes;
          }
        });
      });
    }

    const groupsHtml = d
      ? d.groups.length
        ? d.groups
            .map((g, gidx) => {
              const uncheckedCount = g.files.filter((f) => !state.simSelected.has(f.path)).length;
              return `
                <div class="dup-group-card" data-sim-group-idx="${gidx}">
                  <div class="dup-group-head" style="cursor:default;">
                    <div class="scan-title-line">
                      <span>相似图片组（共 ${g.files.length} 张）</span>
                      <span class="badge badge-blue">预计可释放 ${escapeHtml(g.reclaimable_human)}</span>
                    </div>
                    <span class="muted tabular">画质最佳项已标绿推荐保留</span>
                  </div>
                  <div class="similar-grid">
                    ${g.files
                      .map((f, fidx) => {
                        const checked = state.simSelected.has(f.path);
                        const isLastSurvivor = !checked && uncheckedCount <= 1;
                        const disabled = !f.can_trash || isLastSurvivor;
                        const cardCls = checked ? "is-trash" : f.is_recommended_keep ? "is-keep" : "";
                        return `
                          <div class="similar-card ${cardCls}" tabindex="0" data-ql-path="${escapeHtml(f.path)}" data-item-path="${escapeHtml(f.path)}">
                            <button class="similar-thumb-wrap" data-sim-thumb-g="${gidx}" data-sim-thumb-f="${fidx}" title="点击查看大图">
                              <img class="similar-thumb-img" src="${api.thumbnailUrl(f.path)}" loading="lazy" alt="${escapeHtml(f.name)}" />
                            </button>
                            <div style="display:flex; flex-direction:column; gap:4px; min-width:0;">
                              <div class="path-crumb" title="${escapeHtml(f.path)}">${escapeHtml(f.name)}</div>
                              <div style="display:flex; gap:5px; flex-wrap:wrap;">
                                <span class="badge badge-muted tabular">${escapeHtml(f.resolution)}</span>
                                <span class="badge badge-muted">${escapeHtml(f.format_label)}</span>
                                <span class="badge badge-muted tabular">${escapeHtml(f.size_human)}</span>
                              </div>
                              ${
                                f.is_recommended_keep
                                  ? `<span class="badge badge-green sim-row-status-badge">画质更高 · 建议保留</span>`
                                  : isLastSurvivor
                                    ? `<span class="badge badge-green sim-row-status-badge">最后 1 张已锁定</span>`
                                    : `<span class="badge badge-muted sim-row-status-badge">较低画质/副本</span>`
                              }
                            </div>
                            <div style="display:flex; justify-content:space-between; align-items:center; margin-top:auto; padding-top:4px; border-top:1px solid var(--border);">
                              <label class="toggle-pill">
                                <input type="checkbox" class="sim-cb" data-sg="${gidx}" data-sf="${fidx}" ${checked ? "checked" : ""} ${disabled ? "disabled" : ""} />
                                <span class="sim-cb-label">${checked ? "清理此张" : "保留此张"}</span>
                              </label>
                              <div style="display:flex; align-items:center; gap:4px;">
                                <button class="icon-action-btn" data-sim-ql-g="${gidx}" data-sim-ql-f="${fidx}" title="快速预览（或选中卡片后按空格）">${icons.eye}</button>
                                <button class="icon-action-btn" data-sim-reveal-g="${gidx}" data-sim-reveal-f="${fidx}" title="在访达中定位">${icons.folder}</button>
                              </div>
                            </div>
                          </div>
                        `;
                      })
                      .join("")}
                  </div>
                </div>
              `;
            })
            .join("")
        : `<div class="card empty-state">未在该目录下发现画面相似的重复图片（已扫描 ${d.total_images_scanned} 张图片）。</div>`
      : `<div class="card empty-state">选择相册或素材目录，自动识别同一画面不同格式（JPG/PNG/WebP）或不同分辨率的相似图片，并智能推荐保留画质最高的一张。</div>`;

    container.innerHTML = `
      <div class="card">
        <div class="dup-header-bar">
          ${modeBarHtml}
          <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
            <span class="muted tabular" title="${escapeHtml(defaultTarget)}">目标：<strong style="color:var(--text-primary);">${escapeHtml(formatSpaceIdleTargetLabel(defaultTarget))}</strong></span>
            ${renderSpaceDirMenuHtml(defaultTarget, {
              extraPresets: [
                { path: "~/Downloads", label: "下载 (~/Downloads)" },
                { path: "~/Pictures", label: "图片 (~/Pictures)" },
                { path: "~/Desktop", label: "桌面 (~/Desktop)" },
                { path: "~", label: "主目录 (~)" },
              ],
            })}
            <select class="select-input" id="sim-sensitivity-select">
              <option value="strict" ${state.simSensitivity === "strict" ? "selected" : ""}>极度相似（推荐）</option>
              <option value="relaxed" ${state.simSensitivity === "relaxed" ? "selected" : ""}>较为相似</option>
            </select>
            <button class="btn btn-primary btn-sm" id="btn-run-sim">${icons.search} ${d ? "重新识别" : "识别相似图片"}</button>
          </div>
        </div>
      </div>
      ${
        d
          ? `<div class="banner banner-success"><span class="tabular">已扫描 <strong>${d.total_images_scanned}</strong> 张图片 · 发现 <strong>${d.total_groups}</strong> 组相似图片（建议清理预计可省 <strong>${escapeHtml(d.total_reclaimable_human)}</strong> · 每组强制保留至少 1 张）</span></div>`
          : ""
      }
      <div class="item-list">${groupsHtml}</div>
    `;
    syncAllSegIndicators(true);
    bindSpaceCrumbBarEvents(container, defaultTarget, {
      onSelectDir: (nextDir) => {
        state.simTargetPath = nextDir;
        runSimilarImagesScan(nextDir);
      },
      onReRender: () => renderDuplicateTab(),
    });

    const syncSimGroupUI = (gidx) => {
      if (!d) return;
      const g = d.groups[gidx];
      if (!g) return;
      const cardWrap = container.querySelector(`.dup-group-card[data-sim-group-idx="${gidx}"]`);
      if (!cardWrap) return;
      const uncheckedCount = g.files.filter((x) => !state.simSelected.has(x.path)).length;
      const simCards = [...cardWrap.querySelectorAll(".similar-card")];
      simCards.forEach((sc, fidx) => {
        const f = g.files[fidx];
        if (!f) return;
        const checked = state.simSelected.has(f.path);
        const isLastSurvivor = !checked && uncheckedCount <= 1;
        sc.classList.toggle("is-trash", checked);
        sc.classList.toggle("is-keep", !checked && Boolean(f.is_recommended_keep));
        const cb = sc.querySelector(".sim-cb");
        if (cb) {
          cb.checked = checked;
          cb.disabled = !f.can_trash || isLastSurvivor;
        }
        const lbl = sc.querySelector(".sim-cb-label");
        if (lbl) lbl.textContent = checked ? "清理此张" : "保留此张";
        const badge = sc.querySelector(".sim-row-status-badge");
        if (badge) {
          badge.classList.remove("badge-green", "badge-muted");
          if (f.is_recommended_keep) {
            badge.classList.add("badge-green");
            badge.textContent = "画质更高 · 建议保留";
          } else if (isLastSurvivor) {
            badge.classList.add("badge-green");
            badge.textContent = "最后 1 张已锁定";
          } else {
            badge.classList.add("badge-muted");
            badge.textContent = "较低画质/副本";
          }
        }
      });
    };

    const bindSimDockEvents = () => {
      const pickLowerBtn = document.getElementById("btn-sim-pick-lower");
      if (pickLowerBtn && d) {
        pickLowerBtn.onclick = () => {
          state.simSelected.clear();
          d.groups.forEach((g, gidx) => {
            g.files.forEach((f, idx) => {
              if (idx > 0 && f.can_trash && !f.is_recommended_keep) {
                state.simSelected.add(f.path);
              }
            });
            syncSimGroupUI(gidx);
          });
          updateSimDockOnly();
        };
      }
      const simClearBtn = document.getElementById("btn-sim-clear");
      if (simClearBtn && d) {
        simClearBtn.onclick = () => {
          state.simSelected.clear();
          d.groups.forEach((_, gidx) => syncSimGroupUI(gidx));
          updateSimDockOnly();
        };
      }
      const simTrashBtn = document.getElementById("btn-sim-trash");
      if (simTrashBtn && d) {
        simTrashBtn.onclick = () => {
          const metaByPath = new Map();
          d.groups.forEach((g) => g.files.forEach((f) => metaByPath.set(f.path, f)));
          const paths = [...state.simSelected];
          const groupLists = d.groups.map((g) => g.files.map((f) => f.path));
          confirmTrashItems(
            paths.map((p) => {
              const f = metaByPath.get(p) || {};
              return { name: f.name || p.split("/").pop(), path: p, size_bytes: f.size_bytes, size_human: f.size_human || "" };
            }),
            async () => {
              const receipt = await api.trashPaths(paths, "manual_duplicate", groupLists);
              return async () => {
                closeModal();
                const trashed = (receipt.results || []).filter((x) => x.status === "trashed").map((x) => x.real_path || x.path);
                await animateRemovedRows(trashed);
                showCombinedReceipt([receipt], () => runSimilarImagesScan(d.target_path));
              };
            }
          );
        };
      }
    };

    const updateSimDockOnly = () => {
      if (!d || !d.groups.length) {
        renderActionDock("");
        return;
      }
      let nextCount = 0;
      let nextBytes = 0;
      d.groups.forEach((g) => {
        g.files.forEach((f) => {
          if (state.simSelected.has(f.path) && f.can_trash) {
            nextCount += 1;
            nextBytes += f.size_bytes;
          }
        });
      });
      renderActionDock(`
        <div class="dock-summary">
          <span class="status-dot ${nextCount > 0 ? "dot-blue" : "dot-muted"}"></span>
          <span>已选 <strong>${nextCount}</strong> 张相似副本 · 预计释放 <strong>${formatSize(nextBytes)}</strong></span>
        </div>
        <div class="dock-actions">
          <button class="btn btn-sm" id="btn-sim-pick-lower">自动勾选非最高画质副本</button>
          <button class="btn btn-sm" id="btn-sim-clear">清空选择</button>
          <button class="btn btn-danger" id="btn-sim-trash" ${nextCount === 0 ? "disabled" : ""}>${icons.trash} 移入废纸篓 (${nextCount})</button>
        </div>
      `);
      bindSimDockEvents();
    };

    if (d && d.groups.length) {
      updateSimDockOnly();
    } else {
      renderActionDock("");
    }

    document.getElementById("dup-mode-exact").onclick = () => {
      if (state.dupMode === "exact") return;
      state.viewEpoch += 1;
      if (state.activeScan) cancelActiveScan(true, state.activeScan.scanId).catch(() => {});
      state.dupMode = "exact";
      renderDuplicateTab();
    };
    document.getElementById("dup-mode-similar").onclick = () => {
      if (state.dupMode === "similar") return;
      state.viewEpoch += 1;
      if (state.activeScan) cancelActiveScan(true, state.activeScan.scanId).catch(() => {});
      state.dupMode = "similar";
      renderDuplicateTab();
    };
    document.getElementById("sim-sensitivity-select").onchange = (e) => {
      state.simSensitivity = e.target.value === "relaxed" ? "relaxed" : "strict";
    };
    document.getElementById("btn-run-sim").onclick = () => {
      runSimilarImagesScan(defaultTarget);
    };

    if (d) {
      container.querySelectorAll(".similar-card[data-ql-path]").forEach((card) => {
        card.onclick = (e) => {
          if (e.target && e.target.closest("button, input, label, a")) return;
          if (typeof card.focus === "function") card.focus({ preventScroll: true });
        };
      });
      container.querySelectorAll("[data-sim-ql-g]").forEach((btn) => {
        btn.onclick = (e) => {
          e.stopPropagation();
          const g = d.groups[Number(btn.dataset.simQlG)];
          const f = g && g.files[Number(btn.dataset.simQlF)];
          if (f) quickLookByPath(f.path);
        };
      });
      container.querySelectorAll("[data-sim-thumb-g]").forEach((btn) => {
        btn.onclick = () => {
          const g = d.groups[Number(btn.dataset.simThumbG)];
          const f = g && g.files[Number(btn.dataset.simThumbF)];
          if (f) openImageLightbox(f);
        };
      });
      container.querySelectorAll("[data-sim-reveal-g]").forEach((btn) => {
        btn.onclick = () => {
          const g = d.groups[Number(btn.dataset.simRevealG)];
          const f = g && g.files[Number(btn.dataset.simRevealF)];
          if (f) revealByPath(f.path);
        };
      });
      container.querySelectorAll(".sim-cb").forEach((cb) => {
        cb.onchange = () => {
          const gidx = Number(cb.dataset.sg);
          const g = d.groups[gidx];
          const f = g && g.files[Number(cb.dataset.sf)];
          if (!g || !f) return;
          if (cb.checked) {
            const unchecked = g.files.filter((x) => !state.simSelected.has(x.path)).length;
            if (unchecked <= 1) {
              cb.checked = false;
              showToast("每组相似图片至少需保留 1 张");
              return;
            }
            state.simSelected.add(f.path);
          } else {
            state.simSelected.delete(f.path);
          }
          syncSimGroupUI(gidx);
          updateSimDockOnly();
        };
      });
    }
  }

  async function runSimilarImagesScan(path) {
    const token = beginScanToken();
    const epoch = token.epoch;
    renderActionDock("");
    renderScanningOrb(
      `正在识别画面相似图片：${path === "~" ? "主目录" : path}`,
      "按视觉特征智能匹配不同格式、不同分辨率的同画面照片（仅本机计算）",
      async () => {
        await cancelActiveScan(true, token.scanId);
        if (epoch !== state.viewEpoch || state.view !== "space" || state.spaceSubTab !== "dup") return;
        renderDuplicateTab();
        showToast("已停止当前扫描");
      },
      null,
      {
        emblemKey: "space",
        stages: [
          "正在收集可见图片路径与只读缩略特征",
          "正在比对画面结构与色彩直方图",
          "正在整理保留建议与可释放体积",
        ],
      }
    );
    try {
      const res = await api.scanSimilarImages(path, state.simSensitivity, 10, token.controller.signal, token.scanId);
      if (
        !isCurrentScan(token) ||
        epoch !== state.viewEpoch ||
        state.view !== "space" ||
        state.spaceSubTab !== "dup" ||
        state.dupMode !== "similar"
      ) {
        return;
      }
      finishScanToken(token);
      state.simData = res;
      state.simSelected.clear();
      res.groups.forEach((g) => {
        g.files.forEach((f, idx) => {
          if (idx > 0 && f.can_trash && !f.is_recommended_keep) {
            state.simSelected.add(f.path);
          }
        });
      });
      renderDuplicateTab();
    } catch (err) {
      finishScanToken(token);
      if (err && err.isAbort) return;
      if (epoch !== state.viewEpoch || state.view !== "space" || state.spaceSubTab !== "dup") return;
      renderDuplicateTab();
      showToast(err.message);
    }
  }

  async function runDuplicateScan(path) {
    const token = beginScanToken();
    const epoch = token.epoch;
    renderActionDock("");
    const minKb = state.dupSkipSmall ? 1024 : 1;
    renderScanningOrb(
      `正在查找重复文件：${path === "~" ? "主目录" : path}`,
      state.dupSkipSmall
        ? "当前已跳过小于 1 MB 的零碎小文件，优先定位真正占空间的重复副本"
        : "正在对比文件内容，确保 100% 完全相同才会分组展示",
      async () => {
        await cancelActiveScan(true, token.scanId);
        if (epoch !== state.viewEpoch || state.view !== "space" || state.spaceSubTab !== "dup") return;
        renderDuplicateTab();
        showToast("已停止当前查找");
      },
      null,
      {
        emblemKey: "space",
        scanId: token.scanId,
        stages: [
          "正在按文件精确字节大小分组初筛",
          "正在分段校验局部与完整 SHA-256 指纹",
          "正在标记同名副本与跨路径保留优先项",
        ],
      }
    );
    try {
      const res = await api.scanDuplicates(path, minKb, token.controller.signal, token.scanId);
      if (
        !isCurrentScan(token) ||
        epoch !== state.viewEpoch ||
        state.view !== "space" ||
        state.spaceSubTab !== "dup" ||
        state.dupMode !== "exact"
      ) {
        return;
      }
      finishScanToken(token);
      state.dupData = res;
      state.dupSelected.clear();
      state.dupGroupLimit = PAGE_SIZE_DUP_GROUPS;
      state.dupExpanded.clear();
      res.groups.slice(0, 6).forEach((g) => state.dupExpanded.add(g.group_id));
      renderDuplicateTab();
    } catch (err) {
      finishScanToken(token);
      if (err && err.isAbort) return;
      if (epoch !== state.viewEpoch || state.view !== "space" || state.spaceSubTab !== "dup") return;
      renderDuplicateTab();
      showToast(err.message);
    }
  }

  // ==================== 4. APP MANAGER & LEFTOVERS ====================
  function getAppsSubviewContainer() {
    return document.getElementById("apps-subview") || document.getElementById("view-container");
  }

  function hideAppsScanningChrome() {
    renderAppsTopbarActions("");
    const stickyBar = document.getElementById("apps-sticky-bar");
    const stickyToolbar = document.getElementById("apps-sticky-toolbar");
    const stickyMeta = document.getElementById("apps-sticky-meta");
    if (stickyToolbar) stickyToolbar.innerHTML = "";
    if (stickyMeta) stickyMeta.textContent = "";
    if (stickyBar) stickyBar.classList.add("is-empty");
  }

  function renderAppsTopbarActions(extraHtml = "") {
    const actions = document.getElementById("topbar-actions");
    if (!actions) return;
    actions.innerHTML = `
      ${extraHtml}
      <div class="seg-control">
        <button class="seg-btn ${state.appsSubTab === "uninstall" ? "active" : ""}" id="apps-tab-uninstall">软件完整卸载</button>
        <button class="seg-btn ${state.appsSubTab === "leftovers" ? "active" : ""}" id="apps-tab-leftovers">已删软件残余</button>
        <button class="seg-btn ${state.appsSubTab === "launch_agents" ? "active" : ""}" id="apps-tab-launch-agents">开机自启项体检</button>
      </div>
    `;
    const switchAppsSubTab = (nextTab) => {
      if (state.appsSubTab === nextTab) return;
      state.viewEpoch += 1;
      if (state.activeScan) cancelActiveScan(true, state.activeScan.scanId).catch(() => {});
      state.appsSubTab = nextTab;
      triggerViewEnter(document.getElementById("apps-subview"));
      renderAppsView();
    };
    const uBtn = document.getElementById("apps-tab-uninstall");
    if (uBtn) uBtn.onclick = () => switchAppsSubTab("uninstall");
    const lBtn = document.getElementById("apps-tab-leftovers");
    if (lBtn) lBtn.onclick = () => switchAppsSubTab("leftovers");
    const laBtn = document.getElementById("apps-tab-launch-agents");
    if (laBtn) laBtn.onclick = () => switchAppsSubTab("launch_agents");
    syncAllSegIndicators(true);
  }

  function renderAppsView() {
    const container = document.getElementById("view-container");
    container.innerHTML = `
      <div class="sticky-bar is-empty" id="apps-sticky-bar">
        <div class="subtab-bar">
          <div id="apps-sticky-meta" class="muted tabular"></div>
        </div>
        <div id="apps-sticky-toolbar"></div>
      </div>
      <div id="apps-subview" style="display:flex; flex-direction:column; gap:14px;"></div>
    `;

    if (state.appsSubTab === "uninstall") renderUninstallTab();
    else if (state.appsSubTab === "leftovers") renderLeftoversView();
    else renderLaunchAgentsTab();
  }

  function renderLaunchAgentsTab() {
    const subview = getAppsSubviewContainer();
    const stickyBar = document.getElementById("apps-sticky-bar");
    const stickyToolbar = document.getElementById("apps-sticky-toolbar");
    const stickyMeta = document.getElementById("apps-sticky-meta");
    if (stickyToolbar) stickyToolbar.innerHTML = "";
    if (!state.launchAgentsData) {
      renderAppsTopbarActions("");
      if (stickyMeta) stickyMeta.textContent = "";
      if (stickyBar) stickyBar.classList.add("is-empty");
      renderActionDock("");
      subview.innerHTML = renderImmersiveStageHtml({
        emblemKey: "apps",
        title: "检查软件开机自启与后台残留项",
        desc: "扫描用户级后台启动配置，自动置顶原程序已删的孤立残留项，并支持无损停用与一键恢复（绝不修改原配置）。",
        features: [
          { icon: icons.featPause, text: "非系统/代理自启项支持「无损停用 / 一键恢复」闭环" },
          { icon: icons.featArchive, text: "自动置顶原软件已卸载的孤立 LaunchAgent 残留" },
          { icon: icons.featLock, text: "Apple 系统、输入法、安全守护及代理后台服务全程锁定" },
        ],
        ctaId: "btn-start-la-inline",
        ctaLabel: "检查",
        ctaAria: "检查开机自启项",
      });
      bindStageParallax(subview);
      document.getElementById("btn-start-la-inline").onclick = runLaunchAgentsScan;
      return;
    }

    renderAppsTopbarActions(`<button class="btn" id="btn-refresh-la">${icons.refresh} 重新扫描</button>`);
    document.getElementById("btn-refresh-la").onclick = runLaunchAgentsScan;
    if (stickyBar) stickyBar.classList.remove("is-empty");

    const d = state.launchAgentsData;
    if (stickyMeta) {
      stickyMeta.innerHTML = `用户级 <strong>${d.user_count}</strong> 个 · 孤立残留 <strong>${d.orphaned_count}</strong> 个`;
    }
    const selItems = d.items.filter((x) => state.launchAgentsSelected.has(x.plist_path) && x.can_trash);

    subview.innerHTML = `
      <div class="banner ${d.orphaned_count > 0 ? "banner-warn" : "banner-success"}">
        <div style="display:flex; align-items:center; gap:9px;">
          <span class="status-dot ${d.orphaned_count > 0 ? "dot-yellow" : "dot-green"}"></span>
          <span>共检测用户自启项 <strong>${d.user_count}</strong> 个、全局系统只读参考 <strong>${d.system_count}</strong> 个 · 发现孤立失效自启残留 <strong>${d.orphaned_count}</strong> 个</span>
        </div>
      </div>
      <div class="item-list">
        ${
          d.items.length
            ? d.items
                .map((item, idx) => {
                  const checked = state.launchAgentsSelected.has(item.plist_path) && item.can_trash;
                  const scopeBadge =
                    item.scope_level === "system_global"
                      ? `<span class="badge badge-muted">${icons.lock} 系统全局 · 只读参考</span>`
                      : item.is_protected
                        ? `<span class="badge badge-green">${icons.lock} 系统/代理保护</span>`
                        : item.is_orphaned
                          ? `<span class="badge badge-yellow">原软件已删 · 孤立残留</span>`
                          : item.run_at_load
                            ? `<span class="badge badge-blue">开机自动运行</span>`
                            : `<span class="badge badge-muted">按需后台唤醒</span>`;
                  return `
                    <div class="scan-row ${!item.can_trash ? "blocked" : ""}" data-item-path="${escapeHtml(item.plist_path)}">
                      <div class="scan-left">
                        <input type="checkbox" class="la-cb" data-laidx="${idx}" ${checked ? "checked" : ""} ${item.can_trash ? "" : "disabled"} />
                        <div style="min-width:0; flex:1;">
                          <div class="scan-title-line">
                            <span>${escapeHtml(item.display_name)}</span>
                            <span class="badge badge-muted">${escapeHtml(item.label)}</span>
                            ${scopeBadge}
                            ${
                              item.is_disabled
                                ? `<span class="badge badge-yellow">已无损停用 · 原配置保留</span>`
                                : ""
                            }
                          </div>
                          <div class="path-crumb" title="${escapeHtml(item.plist_path)}">${escapeHtml(formatPathBreadcrumb(item.plist_path))}</div>
                          <div class="scan-explain">${escapeHtml(item.explain)}</div>
                          ${
                            item.program_path
                              ? `<details class="tech-details"><summary>查看指向程序与路径</summary><div class="tech-details-body mono">配置：${escapeHtml(item.plist_path)}<br/>目标程序：${escapeHtml(item.program_path)}（${item.program_exists ? "存在" : "已不存在"}）</div></details>`
                              : ""
                          }
                        </div>
                      </div>
                      <div class="scan-right">
                        ${
                          item.can_toggle
                            ? `<button class="btn btn-sm ${item.is_disabled ? "btn-primary" : ""}" data-la-toggle="${idx}" ${
                                state.laTogglingPath === item.plist_path ? "disabled" : ""
                              }>${
                                state.laTogglingPath === item.plist_path
                                  ? "处理中..."
                                  : item.is_disabled
                                    ? `${icons.play} 一键恢复`
                                    : `${icons.pause} 无损停用`
                              }</button>`
                            : ""
                        }
                        ${
                          item.scope_level === "user"
                            ? `<button class="icon-action-btn" data-la-reveal="${idx}" title="在访达中定位">${icons.folder} <span>定位</span></button>`
                            : `<span class="muted">只读</span>`
                        }
                      </div>
                    </div>
                  `;
                })
                .join("")
            : `<div class="card empty-state">未发现用户或系统级的第三方开机自启配置。</div>`
        }
      </div>
    `;

    const updateLaunchAgentsDockOnly = () => {
      const nextSelItems = d.items.filter((x) => state.launchAgentsSelected.has(x.plist_path) && x.can_trash);
      renderActionDock(`
        <div class="dock-summary">
          <span class="status-dot ${nextSelItems.length > 0 ? "dot-yellow" : "dot-muted"}"></span>
          <span>已选 <strong>${nextSelItems.length}</strong> 项自启配置 · 移除前将自动停用对应后台任务</span>
        </div>
        <div class="dock-actions">
          ${
            d.orphaned_count > 0
              ? `<button class="btn btn-sm" id="btn-la-select-orphans">仅选孤立失效项 (${d.orphaned_count})</button>`
              : ""
          }
          <button class="btn btn-sm" id="btn-la-clear" ${nextSelItems.length === 0 ? "disabled" : ""}>清空选择</button>
          <button class="btn btn-danger" id="btn-la-trash" ${nextSelItems.length === 0 ? "disabled" : ""}>${icons.trash} 安全停用并移入废纸篓 (${nextSelItems.length})</button>
        </div>
      `);
      const orphanBtn = document.getElementById("btn-la-select-orphans");
      if (orphanBtn) {
        orphanBtn.onclick = () => {
          state.launchAgentsSelected.clear();
          d.items.forEach((it) => {
            if (it.is_orphaned && it.can_trash) state.launchAgentsSelected.add(it.plist_path);
          });
          subview.querySelectorAll(".la-cb").forEach((cb) => {
            const it = d.items[Number(cb.dataset.laidx)];
            if (it && it.can_trash) cb.checked = state.launchAgentsSelected.has(it.plist_path);
          });
          updateLaunchAgentsDockOnly();
        };
      }
      const clearLaBtn = document.getElementById("btn-la-clear");
      if (clearLaBtn) {
        clearLaBtn.onclick = () => {
          state.launchAgentsSelected.clear();
          subview.querySelectorAll(".la-cb").forEach((cb) => {
            cb.checked = false;
          });
          updateLaunchAgentsDockOnly();
        };
      }
      const trashLaBtn = document.getElementById("btn-la-trash");
      if (trashLaBtn) {
        trashLaBtn.onclick = () => {
          confirmTrashItems(
            nextSelItems.map((x) => ({ name: x.label, path: x.plist_path, size_bytes: 0 })),
            async () => {
              const receipt = await api.trashPaths(
                nextSelItems.map((x) => x.plist_path),
                "launch_agent_cleanup"
              );
              return async () => {
                closeModal();
                const trashed = (receipt.results || []).filter((x) => x.status === "trashed").map((x) => x.real_path || x.path);
                await animateRemovedRows(trashed);
                showCombinedReceipt([receipt], runLaunchAgentsScan);
              };
            }
          );
        };
      }
    };

    updateLaunchAgentsDockOnly();

    subview.querySelectorAll(".la-cb").forEach((cb) => {
      cb.onchange = () => {
        const it = d.items[Number(cb.dataset.laidx)];
        if (!it || !it.can_trash) return;
        if (cb.checked) state.launchAgentsSelected.add(it.plist_path);
        else state.launchAgentsSelected.delete(it.plist_path);
        updateLaunchAgentsDockOnly();
      };
    });
    subview.querySelectorAll("[data-la-reveal]").forEach((btn) => {
      btn.onclick = () => revealByPath(d.items[Number(btn.dataset.laReveal)].plist_path);
    });
    subview.querySelectorAll("[data-la-toggle]").forEach((btn) => {
      btn.onclick = async () => {
        const it = d.items[Number(btn.dataset.laToggle)];
        if (!it || !it.can_toggle || state.laTogglingPath) return;
        const action = it.is_disabled ? "enable" : "disable";
        state.laTogglingPath = it.plist_path;
        renderLaunchAgentsTab();
        try {
          const res = await api.toggleLaunchAgent(it.plist_path, action);
          it.is_disabled = Boolean(res.is_disabled);
          it.explain = it.is_disabled
            ? "已无损停用（原配置文件完好保留，不随系统加载）；需要时可随时一键恢复。"
            : it.run_at_load
              ? "开机登录后自动启动；支持「无损停用」随时恢复，也可在确认后移入废纸篓。"
              : "随软件按需唤醒的后台服务；支持无损停用，仅在彻底弃用时才建议移入废纸篓。";
          showToast(res.message || (it.is_disabled ? "已无损停用" : "已恢复启用"));
        } catch (err) {
          showToast((err && err.message) || "切换自启状态失败");
        } finally {
          state.laTogglingPath = null;
          if (state.view === "leftovers" && state.appsSubTab === "launch_agents") {
            renderLaunchAgentsTab();
          }
        }
      };
    });
  }

  async function runLaunchAgentsScan() {
    const token = beginScanToken();
    const epoch = token.epoch;
    const target = getAppsSubviewContainer();
    hideAppsScanningChrome();
    renderActionDock("");
    renderScanningOrb(
      "正在检查开机自启与后台项...",
      "排查原软件已删但仍残留的自启配置，严格保护苹果系统与代理服务",
      async () => {
        await cancelActiveScan(true, token.scanId);
        if (epoch !== state.viewEpoch || state.view !== "leftovers" || state.appsSubTab !== "launch_agents") {
          return;
        }
        renderLaunchAgentsTab();
        showToast("已停止当前检查");
      },
      target,
      {
        emblemKey: "apps",
        stages: [
          "正在扫描用户级 LaunchAgents 配置清单",
          "正在校验对应主程序路径与代理锁定规则",
          "正在识别孤立残留与可无损停用项",
        ],
      }
    );
    try {
      const res = await api.scanLaunchAgents(token.controller.signal, token.scanId);
      if (
        !isCurrentScan(token) ||
        epoch !== state.viewEpoch ||
        state.view !== "leftovers" ||
        state.appsSubTab !== "launch_agents"
      ) {
        return;
      }
      finishScanToken(token);
      state.launchAgentsData = res;
      state.launchAgentsSelected.clear();
      renderLaunchAgentsTab();
    } catch (err) {
      finishScanToken(token);
      if (err && err.isAbort) return;
      if (epoch !== state.viewEpoch || state.view !== "leftovers" || state.appsSubTab !== "launch_agents") {
        return;
      }
      target.innerHTML = `<div class="banner banner-danger">${escapeHtml(err.message)}</div>`;
    }
  }

  function getAppSelectionSet(app) {
    if (!state.appUninstallSelected.has(app.id)) {
      const defaults = new Set([app.app_path, ...app.associated_items.map((a) => a.path)]);
      state.appUninstallSelected.set(app.id, defaults);
    }
    return state.appUninstallSelected.get(app.id);
  }

  function openAppUninstallModal(app) {
    if (!app || app.is_protected) return;
    const allParts = [
      {
        name: `${app.name}.app（主程序本体）`,
        location_type: "应用程序",
        path: app.app_path,
        size_bytes: app.app_size_bytes,
        size_human: app.app_size_human,
        explain: "软件主程序执行包本身，移入废纸篓后可随时还原",
      },
      ...app.associated_items,
    ];
    const selSet = getAppSelectionSet(app);
    const iconHtml = app.has_icon
      ? `<img class="app-icon-img" src="${api.appIconUrl(app.app_path)}" alt="${escapeHtml(app.display_name)}" />`
      : icons.appBox;

    function buildModalBodyHtml() {
      const selCount = allParts.filter((p) => selSet.has(p.path)).length;
      return `
        <div style="display:flex; align-items:center; justify-content:space-between; gap:12px; padding-bottom:10px; border-bottom:1px solid var(--border); flex-wrap:wrap;">
          <div style="display:flex; align-items:center; gap:12px; min-width:0;">
            <div class="app-icon-box" style="width:46px; height:46px;">${iconHtml}</div>
            <div style="min-width:0;">
              <div style="font-size:15px; font-weight:700;">${escapeHtml(app.display_name)} ${
        app.version ? `<span class="badge badge-muted">v${escapeHtml(app.version)}</span>` : ""
      }</div>
              <div class="muted tabular">总占用 ${escapeHtml(app.total_size_human)}（本体 ${escapeHtml(app.app_size_human)} + 精准关联 ${escapeHtml(app.associated_size_human)}）</div>
            </div>
          </div>
          <div style="display:flex; gap:6px;">
            <button class="btn btn-sm" id="app-modal-sel-all">全选 (${allParts.length})</button>
            <button class="btn btn-sm" id="app-modal-sel-none">取消全选</button>
          </div>
        </div>
        ${
          app.is_running
            ? `<div class="banner banner-danger" style="justify-content:space-between; flex-wrap:wrap; gap:8px;"><span>检测到「${escapeHtml(app.running_app || app.display_name)}」正在运行，请先完全退出软件后再卸载。</span>${
                !app.is_protected && app.can_graceful_quit
                  ? `<button class="btn btn-sm" id="btn-modal-quit-app">优雅退出并刷新</button>`
                  : ""
              }</div>`
            : ""
        }
        <div class="app-assoc-list">
          ${allParts
            .map((sub, sidx) => {
              const checked = selSet.has(sub.path);
              return `
                <div class="scan-row" style="padding:9px 12px;">
                  <div class="scan-left">
                    <input type="checkbox" class="modal-app-cb" data-mpidx="${sidx}" ${checked ? "checked" : ""} />
                    <div style="min-width:0; flex:1;">
                      <div class="scan-title-line">
                        <span>${escapeHtml(sub.name)}</span>
                        <span class="badge badge-blue">${escapeHtml(sub.location_type)}</span>
                      </div>
                      <div class="path-crumb" title="${escapeHtml(sub.path)}">${escapeHtml(formatPathBreadcrumb(sub.path))}</div>
                      <div class="scan-explain">${escapeHtml(sub.explain)}</div>
                    </div>
                  </div>
                  <div class="scan-right">
                    <div class="size-tag">${sub.size_human}</div>
                    <button class="icon-action-btn modal-app-reveal" data-mpath="${escapeHtml(sub.path)}" title="在访达中定位">${icons.folder} <span>定位</span></button>
                  </div>
                </div>
              `;
            })
            .join("")}
        </div>
        <div class="muted" style="font-size:12px;">已自动排除其他厂商软件及共享总目录；已选 ${selCount} 项，所有内容均移入 macOS 废纸篓，随时可还原。</div>
      `;
    }

    function updateFooter() {
      const selected = allParts.filter((p) => selSet.has(p.path));
      const selBytes = selected.reduce((s, p) => s + (Number(p.size_bytes) || 0), 0);
      const footerEl = document.getElementById("modal-footer");
      footerEl.innerHTML = `
        <div style="margin-right:auto; font-size:12.6px; color:var(--text-secondary);" class="tabular">
          已选 <strong>${selected.length}</strong> 项 · 预计移入废纸篓 <strong>${formatSize(selBytes)}</strong>
        </div>
        <button class="btn" id="modal-app-cancel">取消</button>
        <button class="btn btn-danger" id="modal-app-confirm" ${app.is_running || selected.length === 0 ? "disabled" : ""}>${icons.trash} 安全移入废纸篓</button>
      `;
      document.getElementById("modal-app-cancel").onclick = closeModal;
      document.getElementById("modal-app-confirm").onclick = () => {
        confirmTrashItems(
          selected.map((x) => ({ name: x.name, path: x.path, size_bytes: x.size_bytes })),
          async () => {
            const receipt = await api.trashPaths(
              selected.map((x) => x.path),
              "app_uninstall"
            );
            return async () => {
              closeModal();
              const trashed = (receipt.results || [])
                .filter((x) => x.status === "trashed")
                .map((x) => x.real_path || x.path);
              await animateRemovedRows(trashed);
              showCombinedReceipt([receipt], runAppsScan);
            };
          }
        );
      };
    }

    function renderModalContent() {
      document.getElementById("modal-body").innerHTML = buildModalBodyHtml();
      const selAllBtn = document.getElementById("app-modal-sel-all");
      if (selAllBtn) {
        selAllBtn.onclick = () => {
          allParts.forEach((p) => selSet.add(p.path));
          renderModalContent();
        };
      }
      const selNoneBtn = document.getElementById("app-modal-sel-none");
      if (selNoneBtn) {
        selNoneBtn.onclick = () => {
          selSet.clear();
          renderModalContent();
        };
      }
      document.querySelectorAll(".modal-app-cb").forEach((cb) => {
        cb.onchange = () => {
          const target = allParts[Number(cb.dataset.mpidx)];
          if (!target) return;
          if (cb.checked) selSet.add(target.path);
          else selSet.delete(target.path);
          renderModalContent();
        };
      });
      document.querySelectorAll(".modal-app-reveal").forEach((btn) => {
        btn.onclick = () => revealByPath(btn.dataset.mpath);
      });
      const modalQuitBtn = document.getElementById("btn-modal-quit-app");
      if (modalQuitBtn) {
        modalQuitBtn.onclick = () => {
          handleGracefulQuit(modalQuitBtn, {
            bundleId: app.bundle_id || null,
            appName: app.running_app || app.display_name,
            onExited: async () => {
              closeModal();
              await runAppsScan();
              const updated =
                state.appsData &&
                Array.isArray(state.appsData.items) &&
                state.appsData.items.find((x) => x.id === app.id);
              if (updated && !updated.is_running && !updated.is_protected) {
                openAppUninstallModal(updated);
              }
            },
          });
        };
      }
      updateFooter();
    }

    openModal(`卸载软件 · ${app.display_name}`, "", "", "modal-uninstall");
    renderModalContent();
  }

  function renderUninstallTab() {
    const subview = getAppsSubviewContainer();
    const stickyBar = document.getElementById("apps-sticky-bar");
    const stickyToolbar = document.getElementById("apps-sticky-toolbar");
    const stickyMeta = document.getElementById("apps-sticky-meta");

    if (!state.appsData) {
      renderAppsTopbarActions("");
      if (stickyToolbar) stickyToolbar.innerHTML = "";
      if (stickyMeta) stickyMeta.textContent = "";
      if (stickyBar) stickyBar.classList.add("is-empty");
      renderActionDock("");
      subview.innerHTML = renderImmersiveStageHtml({
        emblemKey: "apps",
        title: "完整卸载软件与芯片架构识别",
        desc: "纯文件头识别 Apple Silicon 原生与 Intel (Rosetta) 应用，精确关联每款软件自己的配置、缓存与沙盒容器。",
        features: [
          { icon: icons.featChip, text: "纯 Mach-O 文件头秒级识别 Apple Silicon / Universal / Intel 应用" },
          { icon: icons.featBan, text: "绝不误伤共享厂商目录、苹果自带应用、代理软件或自身" },
          { icon: icons.featTrash, text: "所有卸载本体与关联数据均移入废纸篓，随时可撤销" },
        ],
        ctaId: "btn-start-apps-inline",
        ctaLabel: "扫描",
        ctaAria: "扫描已安装应用",
      });
      bindStageParallax(subview);
      document.getElementById("btn-start-apps-inline").onclick = runAppsScan;
      return;
    }

    renderAppsTopbarActions(`<button class="btn" id="btn-refresh-apps">${icons.refresh} 刷新列表</button>`);
    document.getElementById("btn-refresh-apps").onclick = runAppsScan;
    if (stickyBar) stickyBar.classList.remove("is-empty");
    renderActionDock("");

    const d = state.appsData;
    const LARGE_500M_BYTES = 500 * 1024 * 1024;
    const allCount = d.items.length;
    const unused90Count = d.items.filter((a) => Boolean(a.is_unused_90d)).length;
    const large500Count = d.items.filter((a) => Number(a.total_size_bytes) > LARGE_500M_BYTES).length;
    const intelCount = d.items.filter((a) => Boolean(a.is_intel_only)).length;

    if (stickyMeta) {
      stickyMeta.innerHTML = `共 <strong>${d.apps_count}</strong> 款应用 · 合计占用 <strong>${escapeHtml(d.total_size_human)}</strong>`;
    }
    if (stickyToolbar) {
      stickyToolbar.innerHTML = `
        <div class="app-toolbar">
          <div class="app-search-wrap" style="max-width:340px;">
            <span class="app-search-icon">${icons.search}</span>
            <input class="app-search-input" id="app-search-input" value="${escapeHtml(state.appsSearch)}" placeholder="搜索软件名称或包名（如 Google Drive、QQ、飞书）" />
          </div>
          <div class="app-filter-pills" role="group" aria-label="应用筛选">
            <button class="cat-pill ${state.appsFilter === "all" ? "active" : ""}" data-app-filter="all">全部 (${allCount})</button>
            <button class="cat-pill ${state.appsFilter === "unused_90d" ? "active" : ""}" data-app-filter="unused_90d">超过 90 天未使用 (${unused90Count})</button>
            <button class="cat-pill ${state.appsFilter === "large_500m" ? "active" : ""}" data-app-filter="large_500m">体积 &gt; 500 MB (${large500Count})</button>
            <button class="cat-pill ${state.appsFilter === "intel" ? "active" : ""}" data-app-filter="intel">Intel 转译 (${intelCount})</button>
          </div>
        </div>
      `;
    }
    subview.innerHTML = `<div class="app-list" id="app-list-slot"></div>`;

    function renderAppCards() {
      const slot = document.getElementById("app-list-slot");
      if (!slot) return;
      const q = normSearch(state.appsSearch).trim();
      const filtered = d.items.filter((a) => {
        if (state.appsFilter === "unused_90d" && !a.is_unused_90d) return false;
        if (state.appsFilter === "large_500m" && Number(a.total_size_bytes) <= LARGE_500M_BYTES) {
          return false;
        }
        if (state.appsFilter === "intel" && !a.is_intel_only) return false;
        if (!q) return true;
        return (
          normSearch(a.display_name).includes(q) ||
          normSearch(a.name).includes(q) ||
          normSearch(a.bundle_id).includes(q)
        );
      });

      if (!filtered.length) {
        const emptyMsg = q
          ? `未找到匹配「${escapeHtml(state.appsSearch)}」的应用程序`
          : state.appsFilter === "unused_90d"
            ? "当前没有可确认超过 90 天未使用的应用（未索引或从未打开的软件均保守归为未知，避免误判）"
            : state.appsFilter === "large_500m"
              ? "当前没有总占用超过 500 MB 的应用程序"
              : state.appsFilter === "intel"
                ? "未检测到仅支持 Intel (Rosetta) 架构的旧应用，本机软件生态非常现代"
                : "未检测到可展示的应用程序";
        slot.innerHTML = `<div class="card empty-state">${emptyMsg}</div>`;
        return;
      }

      const visibleApps = filtered.slice(0, state.appsVisibleLimit);
      const hasMoreApps = filtered.length > visibleApps.length;

      slot.innerHTML = visibleApps
        .map((app) => {
          const iconHtml = app.has_icon
            ? `<img class="app-icon-img" src="${api.appIconUrl(app.app_path)}" alt="${escapeHtml(app.display_name)}" loading="lazy" data-app-icon-fallback="1" />`
            : icons.appBox;

          const archBadgeHtml = app.is_intel_only
            ? `<span class="badge badge-yellow" title="仅含 x86_64/i386 指令集，在 Apple Silicon 上需通过 Rosetta 2 转译运行">Intel (Rosetta)</span>`
            : app.arch_label
              ? `<span class="badge badge-muted">${escapeHtml(app.arch_label)}</span>`
              : "";

          const badgesHtml = [
            app.version ? `<span class="badge badge-muted">v${escapeHtml(app.version)}</span>` : "",
            archBadgeHtml,
            app.is_shortcut ? `<span class="badge badge-muted">快捷方式组件</span>` : "",
            app.is_unused_90d && !app.is_protected
              ? `<span class="badge badge-yellow">超 90 天未用</span>`
              : "",
            app.is_protected
              ? `<span class="badge badge-muted">${icons.lock} 系统/代理保护</span>`
              : app.is_running
                ? `<span class="badge badge-red"><span class="status-dot dot-red"></span> 运行中 · 请先退出</span>`
                : app.associated_items.length > 0
                  ? `<span class="badge badge-blue">含 ${app.associated_items.length} 项精确关联数据</span>`
                  : `<span class="badge badge-muted">仅主程序本体</span>`,
          ].join("");

          const rightActionHtml = app.is_protected
            ? `<button class="btn btn-sm" disabled title="${escapeHtml(app.protect_reason || "受保护不可卸载")}">${icons.lock} 已保护</button>`
            : app.is_running
              ? app.can_graceful_quit
                ? `<button class="btn btn-sm" data-quit-app-uninstall="1" data-quit-bid="${escapeHtml(app.bundle_id || "")}" data-quit-name="${escapeHtml(app.running_app || app.display_name)}">优雅退出并刷新</button>`
                : `<button class="btn btn-sm" disabled title="请先退出运行中的软件">运行中</button>`
              : `<button class="btn btn-sm btn-uninstall-soft" data-app-open-modal="${escapeHtml(app.id)}">卸载…</button>`;

          return `
            <div class="app-item-card ${app.is_protected ? "is-protected" : ""}" data-item-path="${escapeHtml(app.app_path)}">
              <div class="app-item-head" data-app-row="${escapeHtml(app.id)}" style="${app.is_protected ? "cursor:default;" : ""}">
                <div class="app-item-main">
                  <div class="app-icon-box">${iconHtml}</div>
                  <div style="min-width:0; flex:1;">
                    <div class="scan-title-line">
                      <span style="font-size:14.2px; font-weight:660;">${escapeHtml(app.display_name)}</span>
                      ${badgesHtml}
                    </div>
                    <div class="muted tabular" style="margin-top:2px;">
                      本体 ${app.app_size_human}${app.associated_size_bytes > 0 ? ` + 关联数据 ${app.associated_size_human}` : ""}${
            app.last_used_label ? ` · ${escapeHtml(app.last_used_label)}` : ""
          }${
            app.bundle_id ? ` · <span style="opacity:0.78;">${escapeHtml(app.bundle_id)}</span>` : ""
          }
                    </div>
                  </div>
                </div>
                <div style="display:flex; align-items:center; gap:12px;">
                  <div class="size-tag">${app.total_size_human}</div>
                  ${rightActionHtml}
                </div>
              </div>
            </div>
          `;
        })
        .join("") +
        (hasMoreApps
          ? `<div style="display:flex; justify-content:center; padding-top:6px;">
               <button type="button" class="btn btn-sm" id="btn-apps-load-more">显示更多应用程序（剩余 ${filtered.length - visibleApps.length} 款）</button>
             </div>`
          : "");

      const moreAppsBtn = document.getElementById("btn-apps-load-more");
      if (moreAppsBtn) {
        moreAppsBtn.onclick = () => {
          state.appsVisibleLimit += PAGE_SIZE_ITEMS;
          renderAppCards();
        };
      }

      slot.querySelectorAll("img[data-app-icon-fallback]").forEach((img) => {
        img.onerror = () => {
          const box = img.parentElement;
          if (box) box.innerHTML = icons.appBox;
        };
      });
      slot.querySelectorAll("[data-app-open-modal]").forEach((btn) => {
        btn.onclick = (e) => {
          e.stopPropagation();
          const app = d.items.find((x) => x.id === btn.dataset.appOpenModal);
          if (app) openAppUninstallModal(app);
        };
      });
      slot.querySelectorAll("[data-quit-app-uninstall]").forEach((btn) => {
        btn.onclick = (e) => {
          e.preventDefault();
          e.stopPropagation();
          handleGracefulQuit(btn, {
            bundleId: btn.getAttribute("data-quit-bid") || null,
            appName: btn.getAttribute("data-quit-name") || null,
            onExited: () => runAppsScan(),
          });
        };
      });
      slot.querySelectorAll("[data-app-row]").forEach((row) => {
        row.onclick = () => {
          const app = d.items.find((x) => x.id === row.dataset.appRow);
          if (app && !app.is_protected) openAppUninstallModal(app);
        };
      });
    }

    const searchInput = document.getElementById("app-search-input");
    if (searchInput) {
      bindDebouncedSearch(searchInput, (val) => {
        state.appsSearch = val;
        state.appsVisibleLimit = PAGE_SIZE_ITEMS;
        renderAppCards();
      });
    }
    if (stickyToolbar) {
      stickyToolbar.querySelectorAll("[data-app-filter]").forEach((btn) => {
        btn.onclick = () => {
          state.appsFilter = btn.dataset.appFilter || "all";
          state.appsVisibleLimit = PAGE_SIZE_ITEMS;
          stickyToolbar.querySelectorAll("[data-app-filter]").forEach((b) => {
            b.classList.toggle("active", b === btn);
          });
          renderAppCards();
        };
      });
    }
    renderAppCards();
  }

  async function runAppsScan() {
    const token = beginScanToken();
    const epoch = token.epoch;
    const target = getAppsSubviewContainer();
    hideAppsScanningChrome();
    renderActionDock("");
    renderScanningOrb(
      "正在分析已安装软件及配套数据...",
      "自动关联应用支持目录、缓存与沙盒容器体积，绝不触碰系统应用与代理软件",
      async () => {
        await cancelActiveScan(true, token.scanId);
        if (epoch !== state.viewEpoch || state.view !== "leftovers" || state.appsSubTab !== "uninstall") {
          return;
        }
        renderUninstallTab();
        showToast("已停止当前应用扫描");
      },
      target,
      {
        emblemKey: "apps",
        scanId: token.scanId,
        stages: [
          "正在扫描应用程序目录与软件配置清单",
          "正在纯只读识别机器芯片架构",
          "正在关联软件偏好、容器与支持文件真实占用",
        ],
      }
    );
    try {
      const res = await api.scanApps(token.controller.signal, token.scanId);
      if (
        !isCurrentScan(token) ||
        epoch !== state.viewEpoch ||
        state.view !== "leftovers" ||
        state.appsSubTab !== "uninstall"
      ) {
        return;
      }
      finishScanToken(token);
      state.appsData = res;
      state.appUninstallSelected.clear();
      renderUninstallTab();
    } catch (err) {
      finishScanToken(token);
      if (err && err.isAbort) return;
      if (epoch !== state.viewEpoch || state.view !== "leftovers" || state.appsSubTab !== "uninstall") {
        return;
      }
      target.innerHTML = `<div class="banner banner-danger">${escapeHtml(err.message)}</div>`;
    }
  }

  function renderLeftoversView() {
    const actions = document.getElementById("topbar-actions");
    const container = getAppsSubviewContainer();
    const stickyBar = document.getElementById("apps-sticky-bar");
    const stickyToolbar = document.getElementById("apps-sticky-toolbar");
    const stickyMeta = document.getElementById("apps-sticky-meta");
    if (stickyToolbar) stickyToolbar.innerHTML = "";
    if (!state.leftoverData) {
      if (actions) actions.innerHTML = "";
      renderAppsTopbarActions("");
      if (stickyMeta) stickyMeta.textContent = "";
      if (stickyBar) stickyBar.classList.add("is-empty");
      renderActionDock("");
      container.innerHTML = renderImmersiveStageHtml({
        emblemKey: "apps",
        title: "查找已卸载软件的残余文件",
        desc: "自动对照已安装的应用程序列表，找出已删除软件遗留在支持目录、容器与偏好设置中的孤立配置。",
        features: [
          { icon: icons.featArchive, text: "高置信度与低置信度残余分层展示，先在访达核对" },
          { icon: icons.featShield, text: "Apple 系统数据与全部代理客户端已受严格保护排除" },
          { icon: icons.featLock, text: "默认全不勾选，仅由您确认后安全移入废纸篓" },
        ],
        ctaId: "btn-start-leftovers-inline",
        ctaLabel: "比对",
        ctaAria: "开始比对残余",
      });
      bindStageParallax(container);
      document.getElementById("btn-start-leftovers-inline").onclick = runLeftoverScan;
      return;
    }
    renderAppsTopbarActions(`<button class="btn" id="btn-scan-leftovers">${icons.refresh} 重新扫描</button>`);
    document.getElementById("btn-scan-leftovers").onclick = runLeftoverScan;
    if (stickyBar) stickyBar.classList.remove("is-empty");

    const d = state.leftoverData;
    if (stickyMeta) {
      stickyMeta.innerHTML = `已对照 <strong>${d.installed_apps_count}</strong> 款软件`;
    }
    const selectedItems = d.items.filter((i) => state.leftoverSelected.has(i.path) && !i.is_blocked);
    const selCount = selectedItems.length;
    const selBytes = selectedItems.reduce((sum, i) => sum + i.size_bytes, 0);

    const indexedItems = d.items.map((item, idx) => ({ item, idx }));
    const highList = indexedItems.filter((x) => x.item.confidence !== "low");
    const lowList = indexedItems.filter((x) => x.item.confidence === "low");
    const visibleHigh = highList.slice(0, state.leftoverLimit);
    const hasMoreHigh = highList.length > visibleHigh.length;
    const highBytes = highList.reduce((sum, x) => sum + x.item.size_bytes, 0);
    const lowBytes = lowList.reduce((sum, x) => sum + x.item.size_bytes, 0);

    function renderLeftoverRow(entry) {
      const { item, idx } = entry;
      const checked = state.leftoverSelected.has(item.path) && !item.is_blocked;
      const primaryTitle = item.display_name || item.name;
      const subIdTag =
        item.display_name && item.display_name !== item.name
          ? `<span class="badge badge-muted">${escapeHtml(item.name)}</span>`
          : "";
      const inactiveTag =
        item.days_inactive > 0
          ? `<span class="badge badge-muted">已有 ${item.days_inactive} 天未使用</span>`
          : "";
      return `
        <div class="scan-row ${item.is_blocked ? "blocked" : ""}" data-item-path="${escapeHtml(item.path)}">
          <div class="scan-left">
            <input type="checkbox" class="leftover-cb" data-lidx="${idx}" ${checked ? "checked" : ""} ${
        item.is_blocked ? "disabled" : ""
      } />
            <div style="min-width:0; flex:1;">
              <div class="scan-title-line">
                <span>${escapeHtml(primaryTitle)}</span>
                ${subIdTag}
                ${inactiveTag}
                <span class="badge badge-blue">${escapeHtml(item.location_type)}</span>
              </div>
              <div class="path-crumb" title="${escapeHtml(item.path)}">${escapeHtml(formatPathBreadcrumb(item.path))}</div>
              <div class="scan-explain">${escapeHtml(joinExplain(item.what_is_it, item.after_delete))}</div>
              <details class="tech-details">
                <summary>查看完整路径</summary>
                <div class="tech-details-body mono">${escapeHtml(item.path)}</div>
              </details>
            </div>
          </div>
          <div class="scan-right">
            <div class="size-tag">${item.size_human}</div>
            <div class="row-actions">
              <button class="icon-action-btn" data-l-reveal="${idx}" title="在访达中定位">${icons.folder} <span>定位</span></button>
              <button class="icon-action-btn" data-l-exclude="${idx}" title="永久排除">${icons.ban} <span>排除</span></button>
            </div>
          </div>
        </div>
      `;
    }

    const lowDrawerHtml = lowList.length
      ? `
        <details class="uncertain-drawer">
          <summary class="uncertain-drawer-summary">
            <span>更多不确定项（共 <strong class="tabular">${lowList.length}</strong> 项 · 体积 ${formatSize(lowBytes)} · 一般无需清理）</span>
            <span class="muted">点击展开核对 ▾</span>
          </summary>
          <div class="item-list">
            ${lowList.map(renderLeftoverRow).join("")}
          </div>
        </details>
      `
      : "";

    container.innerHTML = `
      <div class="banner banner-warn">
        <div style="display:flex; align-items:center; gap:9px;">
          <span class="status-dot dot-yellow"></span>
          <span>已对照 <strong class="tabular">${d.installed_apps_count}</strong> 个已安装软件（近 14 天活跃及未知沙盒已自动隐藏）· 确认残留 <strong class="tabular">${highList.length}</strong> 项 (${formatSize(highBytes)}) · 默认全不勾选，请先核对</span>
        </div>
      </div>
      <div class="item-list">
        ${
          visibleHigh.length
            ? visibleHigh.map(renderLeftoverRow).join("")
            : `<div class="card empty-state">未发现大体积高确信度的已卸载软件残留，当前环境较干净。</div>`
        }
      </div>
      ${
        hasMoreHigh
          ? `<div class="load-more-row"><button class="btn" id="btn-leftover-more">展开更多 (还有 ${highList.length - visibleHigh.length} 项)</button></div>`
          : ""
      }
      ${lowDrawerHtml}
    `;

    const updateLeftoversDockOnly = () => {
      const nextSelectedItems = d.items.filter((i) => state.leftoverSelected.has(i.path) && !i.is_blocked);
      const nextSelCount = nextSelectedItems.length;
      const nextSelBytes = nextSelectedItems.reduce((s, i) => s + i.size_bytes, 0);
      renderActionDock(`
        <div class="dock-summary">
          <span class="status-dot ${nextSelCount > 0 ? "dot-yellow" : "dot-muted"}"></span>
          <span>已选 <strong>${nextSelCount}</strong> 项残余 · 预计移入废纸篓 <strong>${formatSize(nextSelBytes)}</strong></span>
        </div>
        <div class="dock-actions">
          <button class="btn btn-sm" id="btn-leftovers-clear" ${nextSelCount === 0 ? "disabled" : ""}>清空选择</button>
          <button class="btn btn-danger" id="btn-trash-leftovers" ${nextSelCount === 0 ? "disabled" : ""}>${icons.trash} 移入废纸篓 (${nextSelCount})</button>
        </div>
      `);
      const clearLeftBtn = document.getElementById("btn-leftovers-clear");
      if (clearLeftBtn) {
        clearLeftBtn.onclick = () => {
          state.leftoverSelected.clear();
          container.querySelectorAll(".leftover-cb").forEach((cb) => {
            cb.checked = false;
          });
          updateLeftoversDockOnly();
        };
      }
      const trashLeftBtn = document.getElementById("btn-trash-leftovers");
      if (trashLeftBtn) {
        trashLeftBtn.onclick = () => {
          confirmTrashItems(nextSelectedItems, async () => {
            const receipt = await api.trashPaths(
              nextSelectedItems.map((i) => i.path),
              "leftover_cleanup"
            );
            return async () => {
              closeModal();
              const trashed = (receipt.results || [])
                .filter((x) => x.status === "trashed")
                .map((x) => x.real_path || x.path);
              await animateRemovedRows(trashed);
              showCombinedReceipt([receipt], runLeftoverScan);
            };
          });
        };
      }
    };

    updateLeftoversDockOnly();

    container.querySelectorAll(".leftover-cb").forEach((cb) => {
      cb.onchange = () => {
        const item = d.items[Number(cb.dataset.lidx)];
        if (!item) return;
        if (cb.checked) state.leftoverSelected.add(item.path);
        else state.leftoverSelected.delete(item.path);
        updateLeftoversDockOnly();
      };
    });
    container.querySelectorAll("[data-l-reveal]").forEach((btn) => {
      btn.onclick = () => revealByPath(d.items[Number(btn.dataset.lReveal)].path);
    });
    container.querySelectorAll("[data-l-exclude]").forEach((btn) => {
      btn.onclick = () => excludeByPath(d.items[Number(btn.dataset.lExclude)].path, runLeftoverScan);
    });
    const moreLeftBtn = document.getElementById("btn-leftover-more");
    if (moreLeftBtn) {
      moreLeftBtn.onclick = () => {
        state.leftoverLimit += PAGE_SIZE_ITEMS;
        renderLeftoversView();
      };
    }
  }

  async function runLeftoverScan() {
    const token = beginScanToken();
    const epoch = token.epoch;
    const target = getAppsSubviewContainer();
    hideAppsScanningChrome();
    renderActionDock("");
    renderScanningOrb(
      "正在对照已安装软件列表...",
      "严格排除系统组件与全部代理软件，只列举孤立遗留数据",
      async () => {
        await cancelActiveScan(true, token.scanId);
        if (epoch !== state.viewEpoch || state.view !== "leftovers" || state.appsSubTab !== "leftovers") {
          return;
        }
        renderLeftoversView();
        showToast("已停止当前比对");
      },
      target,
      {
        emblemKey: "apps",
        stages: [
          "正在盘点当前所有已安装应用 Bundle ID",
          "正在交叉比对支持目录与沙盒容器",
          "正在按活跃度过滤并锁定系统及代理配置",
        ],
      }
    );
    try {
      const res = await api.scanLeftovers(token.controller.signal, token.scanId);
      if (
        !isCurrentScan(token) ||
        epoch !== state.viewEpoch ||
        state.view !== "leftovers" ||
        state.appsSubTab !== "leftovers"
      ) {
        return;
      }
      finishScanToken(token);
      state.leftoverData = res;
      state.leftoverLimit = PAGE_SIZE_ITEMS;
      state.leftoverSelected.clear();
      renderLeftoversView();
    } catch (err) {
      finishScanToken(token);
      if (err && err.isAbort) return;
      if (epoch !== state.viewEpoch || state.view !== "leftovers" || state.appsSubTab !== "leftovers") {
        return;
      }
      target.innerHTML = `<div class="banner banner-danger">${escapeHtml(err.message)}</div>`;
    }
  }

  // ==================== 5. NETWORK & PROXY DOCTOR ====================
  async function loadNetworkView() {
    const epoch = state.viewEpoch;
    const actions = document.getElementById("topbar-actions");
    actions.innerHTML = `<button class="btn" id="btn-net-refresh" disabled><span class="btn-spinner"></span> 刷新中...</button>`;

    renderSkeletonCards(document.getElementById("view-container"), {
      title: "正在检测网络与代理环境…",
      subtitle: "检查代理保护锁、虚拟网卡状态、系统时钟偏差与本地端口监听",
      count: 3,
      variant: "network",
    });
    try {
      const [netSnap, timeSnap] = await Promise.all([
        api.getNetworkStatus(),
        api.checkSystemTime(),
      ]);
      if (epoch !== state.viewEpoch || state.view !== "network") return;
      state.networkData = netSnap;
      state.timeData = timeSnap;
      renderNetworkView();
    } catch (err) {
      if (epoch !== state.viewEpoch || state.view !== "network") return;
      document.getElementById("view-container").innerHTML = `<div class="banner banner-danger">${escapeHtml(err.message)}</div>`;
    } finally {
      if (epoch === state.viewEpoch && state.view === "network") {
        actions.innerHTML = `<button class="btn" id="btn-net-refresh">${icons.refresh} 刷新状态</button>`;
        document.getElementById("btn-net-refresh").onclick = loadNetworkView;
      }
    }
  }

  function filterListeningPorts(ports, query) {
    const list = Array.isArray(ports) ? ports : [];
    const q = normSearch(query).trim();
    if (!q) return list;
    return list.filter((p) => {
      const hay = normSearch([
        p.port != null ? String(p.port) : "",
        p.address || "",
        p.process || "",
        p.pid != null ? String(p.pid) : "",
        p.proxy_tag || "",
        p.bind_scope === "all" ? "局域网 all" : "仅本机 local",
        p.bundle_path || "",
        p.exe_path || "",
      ].join(" "));
      return hay.includes(q);
    });
  }

  function renderNetworkPortsListHtml(filteredPorts) {
    if (!filteredPorts.length) {
      return `<div class="muted" style="padding:10px 4px;">没有匹配的活跃监听端口</div>`;
    }
    return filteredPorts
      .map((p, idx) => {
        const portLabel = p.port != null ? `:${p.port}` : (p.address || "-");
        const scopeBadge =
          p.bind_scope === "all"
            ? `<span class="badge badge-yellow" title="对局域网所有接口开放监听">局域网 *</span>`
            : `<span class="badge badge-muted" title="仅本机回环访问">仅本机</span>`;
        const proxyBadge = p.proxy_tag
          ? `<span class="badge badge-green">${escapeHtml(p.proxy_tag)}</span>`
          : "";
        const pathNote = p.bundle_path || p.exe_path || "";
        const actionsHtml = `
          ${
            p.can_reveal && p.reveal_path
              ? `<button class="icon-action-btn" data-port-reveal="${idx}" title="在访达中定位程序">${icons.folder} <span>定位</span></button>`
              : ""
          }
          ${
            p.can_graceful_quit
              ? `<button class="icon-action-btn" data-port-quit="${idx}" title="优雅退出应用（无强制强杀）"><span>优雅退出</span></button>`
              : p.is_protected
                ? `<span class="badge badge-muted">系统/代理锁定</span>`
                : ""
          }
        `;
        return `
          <div class="port-row">
            <div style="min-width:0; flex:1; display:flex; flex-direction:column; gap:3px;">
              <div style="display:flex; align-items:center; gap:7px; flex-wrap:wrap;">
                <span class="mono tabular" style="font-weight:650;">${escapeHtml(portLabel)}</span>
                ${scopeBadge}
                <strong style="font-size:12.4px;">${escapeHtml(p.process || "-")}</strong>
                ${p.pid ? `<span class="muted mono tabular">PID ${escapeHtml(String(p.pid))}</span>` : ""}
                ${proxyBadge}
              </div>
              <div class="muted mono" style="font-size:11px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${escapeHtml(pathNote || p.address || "")}">
                ${escapeHtml(p.address || "")}${pathNote ? ` · ${escapeHtml(pathNote)}` : ""}
              </div>
            </div>
            <div class="row-actions" style="opacity:1; flex-shrink:0;">${actionsHtml}</div>
          </div>
        `;
      })
      .join("");
  }

  function bindNetworkPortRowEvents(listEl, filteredPorts) {
    if (!listEl) return;
    listEl.querySelectorAll("[data-port-reveal]").forEach((btn) => {
      btn.onclick = () => {
        const p = filteredPorts[Number(btn.dataset.portReveal)];
        if (p && p.reveal_path) revealByPath(p.reveal_path);
      };
    });
    listEl.querySelectorAll("[data-port-quit]").forEach((btn) => {
      btn.onclick = () => {
        const p = filteredPorts[Number(btn.dataset.portQuit)];
        if (!p || !p.can_graceful_quit) return;
        handleGracefulQuit(btn, {
          bundleId: p.bundle_id || null,
          appName: p.process || null,
          onExited: loadNetworkView,
        });
      };
    });
  }

  function renderNetworkView() {
    const n = state.networkData;
    const t = state.timeData;
    if (!n) return;
    const container = document.getElementById("view-container");

    const deadBanner = n.dead_proxy.is_dead_proxy
      ? `<div class="banner banner-danger">
           <div style="display:flex; align-items:center; gap:9px;">
             <span class="status-dot dot-red"></span>
             <div>
               <strong>检测到系统代理开关残留，可能导致无法上网！</strong>
               <div>${n.dead_proxy.dead_endpoints.map((d) => escapeHtml(d.reason)).join("；")}</div>
             </div>
           </div>
           <button class="btn btn-danger" id="btn-fix-dead-proxy">一键安全关闭残留代理</button>
         </div>`
      : "";

    const defaultStages = [
      { key: "local_network", step: "①", title: "本地网络与路由器", status: "muted", status_label: "待检测", detail: "检查网关与网卡连接" },
      { key: "domestic_direct", step: "②", title: "国内直连站点", status: "muted", status_label: "待检测", detail: "检查本地宽带基础连通" },
      { key: "dns_resolution", step: "③", title: "域名解析速度", status: "muted", status_label: "待检测", detail: "检查域名解析响应" },
      { key: "proxy_egress", step: "④", title: "当前代理出口", status: "muted", status_label: "待检测", detail: "检查代理或直连出口" },
    ];
    const dg = state.diagData;
    const stages = (dg && dg.stages) || defaultStages;
    const conc = dg && (dg.conclusion || { level: "green", headline: (dg.summary_hints && dg.summary_hints[0]) || "诊断完成", action_hint: "" });

    let diagSummaryBanner = "";
    if (state.diagLoading) {
      diagSummaryBanner = `
        <div class="banner banner-info">
          <div style="display:flex; align-items:center; gap:9px;">
            <span class="status-dot dot-blue"></span>
            <span><strong>正在并发进行四段式轻量排查…</strong>（仅发送数 KB 探测包，预计 1~3 秒完成）</span>
          </div>
        </div>
      `;
    } else if (dg && conc) {
      const bCls = conc.level === "red" ? "banner-danger" : conc.level === "yellow" ? "banner-warn" : "banner-success";
      const dCls = conc.level === "red" ? "dot-red" : conc.level === "yellow" ? "dot-yellow" : "dot-green";
      diagSummaryBanner = `
        <div class="banner ${bCls}">
          <div style="display:flex; align-items:center; gap:9px;">
            <span class="status-dot ${dCls}"></span>
            <div>
              <strong>${escapeHtml(conc.headline)}</strong>
              ${conc.action_hint ? `<div class="muted">${escapeHtml(conc.action_hint)}</div>` : ""}
            </div>
          </div>
          ${dg.elapsed_seconds !== undefined ? `<span class="badge badge-muted tabular">耗时 ${dg.elapsed_seconds}s</span>` : ""}
        </div>
      `;
    }

    const probeRes = state.netProbeResult;
    let probeResultHtml = "";
    if (state.netProbeLoading) {
      probeResultHtml = `<div class="domain-probe-result"><span class="btn-spinner"></span> <span>正在探测 <strong>${escapeHtml(state.netProbeDomain)}</strong>（DNS + 直连 + 代理分流）…</span></div>`;
    } else if (probeRes) {
      if (probeRes.error) {
        probeResultHtml = `<div class="domain-probe-result is-error"><span class="badge badge-red">输入拦截</span> <span>${escapeHtml(probeRes.error)}</span></div>`;
      } else {
        const dnsInfo = probeRes.dns || {};
        const directInfo = probeRes.direct || {};
        const proxyInfo = probeRes.proxy || {};
        const dnsChip = dnsInfo.ok
          ? `<span class="badge badge-green tabular">DNS ${dnsInfo.latency_ms} ms (${escapeHtml((dnsInfo.ips && dnsInfo.ips[0]) || "")})</span>`
          : `<span class="badge badge-red">DNS 解析失败</span>`;
        const directChip = directInfo.blocked
          ? `<span class="badge badge-red">直连已拦截：${escapeHtml(directInfo.error || "内网保护")}</span>`
          : directInfo.ok
            ? `<span class="badge badge-green tabular">${directInfo.via_tun_fake_ip ? "TUN 接管" : "直连"} HTTP ${directInfo.status_code} · ${directInfo.latency_ms} ms</span>`
            : `<span class="badge badge-yellow">直连超时${directInfo.latency_ms ? ` (${directInfo.latency_ms} ms)` : ""}</span>`;
        const proxyChip = proxyInfo.enabled
          ? proxyInfo.ok
            ? `<span class="badge badge-green tabular">代理 (${escapeHtml(proxyInfo.endpoint || "")}) HTTP ${proxyInfo.status_code} · ${proxyInfo.latency_ms} ms</span>`
            : `<span class="badge badge-red">代理异常 (${escapeHtml(proxyInfo.endpoint || "")})${proxyInfo.status_code ? ` · HTTP ${proxyInfo.status_code}` : ""}</span>`
          : `<span class="badge badge-muted">未开系统代理</span>`;
        probeResultHtml = `
          <div class="domain-probe-result" id="net-domain-result">
            <strong class="mono">${escapeHtml(probeRes.domain)}</strong>
            ${dnsChip}
            ${directChip}
            ${proxyChip}
          </div>
        `;
      }
    }

    const diagCardHtml = `
      <div class="card">
        <div class="card-header">
          <div style="display:flex; align-items:center; gap:12px; min-width:0;">
            <div class="net-emblem-mini" aria-hidden="true">${renderEmblemHtml("network")}</div>
            <div style="min-width:0;">
              <span class="card-title">3 秒四段式分流连通诊断</span>
              <div class="muted">${
              state.diagLoading
                ? "正在同步检查本地网络、国内直连、域名解析与代理节点…"
                : dg
                  ? `已完成 · 耗时 ${dg.elapsed_seconds || "0.5"}s · 上次检测 ${escapeHtml(formatFriendlyTime(dg.diagnosed_at))}`
                  : "一键极低流量检查四段网络链路，快速定位「本地断网」还是「代理节点超时」"
            }</div>
            </div>
          </div>
          <button class="btn btn-primary" id="btn-card-diagnose" ${state.diagLoading ? "disabled" : ""}>
            ${
              state.diagLoading
                ? `<span class="btn-spinner"></span> 正在诊断...`
                : dg
                  ? `${icons.refresh} 重新诊断`
                  : `${icons.wifi} 开始 3 秒诊断`
            }
          </button>
        </div>
        ${diagSummaryBanner}
        <div class="diag-4-grid">
          ${stages
            .map((s) => {
              const probing = state.diagLoading;
              const sd = probing ? "dot-blue" : s.status === "red" ? "dot-red" : s.status === "yellow" ? "dot-yellow" : s.status === "green" ? "dot-green" : "dot-muted";
              const sb = probing ? "badge-blue" : s.status === "red" ? "badge-red" : s.status === "yellow" ? "badge-yellow" : s.status === "green" ? "badge-green" : "badge-muted";
              const stLabel = probing ? "检测中…" : s.status_label;
              return `
                <div class="diag-stage-card ${probing ? "is-probing" : ""}">
                  <div style="display:flex; justify-content:space-between; align-items:center; gap:6px;">
                    <span style="font-size:12.8px; font-weight:660;">${escapeHtml(s.step)} ${escapeHtml(s.title)}</span>
                    <span class="badge ${sb} tabular"><span class="status-dot ${sd}"></span> ${escapeHtml(stLabel)}</span>
                  </div>
                  <div class="muted">${escapeHtml(probing ? "正在实时探测…" : s.detail)}</div>
                </div>
              `;
            })
            .join("")}
        </div>
        <div class="domain-probe-bar">
          <div class="domain-probe-form">
            <span class="muted" style="font-weight:600; display:inline-flex; align-items:center; gap:5px; white-space:nowrap;">${icons.globe} 单域名速测</span>
            <input class="text-input" id="net-domain-input" value="${escapeHtml(state.netProbeDomain || "")}" placeholder="输入域名，如 github.com" autocomplete="off" spellcheck="false" style="min-width:205px; max-width:240px;" />
            <button class="btn btn-sm btn-primary" id="btn-probe-domain" ${state.netProbeLoading ? "disabled" : ""}>测速分流</button>
            <div class="domain-quick-pills">
              ${["github.com", "apple.com", "google.com", "openai.com"]
                .map((dom) => `<button class="cat-pill ${state.netProbeDomain === dom ? "active" : ""}" data-quick-domain="${dom}">${dom}</button>`)
                .join("")}
            </div>
          </div>
          ${probeResultHtml}
        </div>
      </div>
    `;

    const activeClient = n.detected_proxy_clients.find((c) => c.id === state.diagActiveClientId) || null;
    const proxyCapsulesHtml = n.detected_proxy_clients.length
      ? n.detected_proxy_clients
          .map(
            (c) => `
              <button class="proxy-capsule ${state.diagActiveClientId === c.id ? "is-active" : ""}" data-proxy-capsule="${escapeHtml(c.id)}">
                <span class="status-dot ${c.is_running ? "dot-green" : "dot-muted"}"></span>
                <span>${escapeHtml(c.name)}（${c.is_running ? "运行中" : "已锁定"}）</span>
              </button>
            `
          )
          .join("")
      : `<span class="badge badge-green">全局代理配置锁定保护中</span>`;

    const proxyStripHtml = `
      <div class="card proxy-capsule-bar">
        <div class="proxy-capsule-group">
          <span class="card-title" style="font-size:13.3px;">${icons.shield} 已锁定保护：</span>
          ${proxyCapsulesHtml}
          ${n.detected_proxy_clients.length ? `<span class="muted">点击胶囊查看路径</span>` : ""}
        </div>
        <span class="badge ${n.dead_proxy.is_dead_proxy ? "badge-red" : "badge-green"}">
          <span class="status-dot ${n.dead_proxy.is_dead_proxy ? "dot-red" : "dot-green"}"></span>
          ${n.dead_proxy.is_dead_proxy ? "检测到失效代理残留" : "无残留失效代理"}
        </span>
        ${
          activeClient
            ? `<div class="proxy-capsule-detail" style="width:100%;">
                 <div class="scan-title-line">
                   <strong>${escapeHtml(activeClient.name)}</strong>
                   <span class="badge badge-green">${escapeHtml(activeClient.protection_status)}</span>
                   <span class="muted tabular">活跃端口：${activeClient.listening_ports.length ? activeClient.listening_ports.join(", ") : "无活跃端口"}</span>
                 </div>
                 <div class="tech-details-body mono">${activeClient.protected_paths.map(escapeHtml).join("<br/>")}</div>
               </div>`
            : ""
        }
      </div>
    `;

    let timeBadge = `<span class="badge badge-muted">未校验</span>`;
    let timeBoxClass = "";
    if (t && t.checked) {
      if (t.status === "normal") {
        timeBadge = `<span class="badge badge-green"><span class="status-dot dot-green"></span> 误差 ${t.abs_drift_seconds}s · 正常</span>`;
      } else if (t.status === "warning") {
        timeBadge = `<span class="badge badge-yellow"><span class="status-dot dot-yellow"></span> 误差 ${t.abs_drift_seconds}s · 偏高</span>`;
        timeBoxClass = "border-color: var(--yellow);";
      } else {
        timeBadge = `<span class="badge badge-red"><span class="status-dot dot-red"></span> 误差 ${t.abs_drift_seconds}s · 告警</span>`;
        timeBoxClass = "border-color: var(--red);";
      }
    }

    const bypass = n.bypass_audit;
    const isTunOnlyBypass = Boolean(
      bypass.is_tun_only ||
        (n.interfaces.tun_active &&
          !n.proxy.http_enabled &&
          !n.proxy.https_enabled &&
          !n.proxy.socks_enabled)
    );
    const bypassBadge = bypass.is_healthy
      ? `<span class="badge badge-green"><span class="status-dot dot-green"></span> 内网直连规则完整</span>`
      : isTunOnlyBypass
      ? `<span class="badge badge-blue"><span class="status-dot dot-blue"></span> 虚拟网卡接管中 · 规则待用</span>`
      : `<span class="badge badge-yellow"><span class="status-dot dot-yellow"></span> 缺失 ${bypass.missing.length} 项内网直连</span>`;

    const lan = n.lan_overview || {};
    const lanStripHtml = lan.local_ip
      ? `
        <div class="lan-overview-strip" id="net-lan-strip">
          <span><strong>${escapeHtml(lan.interface_label || "活跃网卡")}</strong>${lan.wifi_ssid ? ` (${escapeHtml(lan.wifi_ssid)})` : ""}</span>
          <span class="mono">本机 IP ${escapeHtml(lan.local_ip)}</span>
          ${lan.gateway ? `<span class="mono muted">网关 ${escapeHtml(lan.gateway)}</span>` : ""}
          <button class="btn btn-sm" id="btn-copy-lan-ip" title="复制本机局域网 IP">${icons.copy} 复制 IP</button>
        </div>
      `
      : `<div class="lan-overview-strip muted" id="net-lan-strip">暂未获取到活跃局域网 IPv4 地址</div>`;

    const connRowsHtml = isTunOnlyBypass
      ? `
          <div class="kv-list">
            <div class="kv-item"><span>当前模式</span><strong>虚拟网卡接管</strong></div>
            <div class="kv-item"><span>内网绕过说明</span><span>仅切换为系统代理时生效</span></div>
          </div>
          ${lanStripHtml}
        `
      : `
          <div class="kv-list">
            <div class="kv-item"><span>当前模式</span><strong>${escapeHtml(n.mode_summary)}</strong></div>
            <div class="kv-item"><span>网页代理</span><span class="mono">${
              n.proxy.http_enabled ? `${escapeHtml(n.proxy.http_host)}:${n.proxy.http_port}` : "关闭"
            }</span></div>
            <div class="kv-item"><span>通用代理 (SOCKS)</span><span class="mono">${
              n.proxy.socks_enabled ? `${escapeHtml(n.proxy.socks_host)}:${n.proxy.socks_port}` : "关闭"
            }</span></div>
          </div>
          ${lanStripHtml}
        `;

    container.innerHTML = `
      ${deadBanner}
      ${diagCardHtml}
      ${proxyStripHtml}

      <div class="grid-2">
        <div class="card" style="${timeBoxClass}">
          <div class="card-header">
            <span class="card-title">${icons.clock} 系统时钟校准</span>
            ${timeBadge}
          </div>
          <div class="metric-big" style="font-size:26px;">${
            t && t.checked ? `误差 ${t.abs_drift_seconds} 秒` : "暂未校验"
          }</div>
          <div class="kv-list net-clock-kv">
            <div class="kv-item"><span>状态结论</span><strong>${escapeHtml(t ? t.status_label : "等待检测网络时钟")}</strong></div>
            <div class="kv-item"><span>参考时钟源</span><span class="mono">${escapeHtml((t && t.source) || "time.apple.com")}</span></div>
            <div class="kv-item"><span>本机时间</span><span class="mono tabular">${escapeHtml((t && t.local_time) || "-")}</span></div>
          </div>
          <details class="tech-details">
            <summary>查看技术细节</summary>
            <div class="tech-details-body mono">本机时间：${escapeHtml(t ? t.local_time : "-")}<br/>参考来源：${escapeHtml(
              t && t.source ? `${t.source} (${t.standard_time || "-"})` : "暂无"
            )}<br/>校准命令：${escapeHtml(n.time_sync_command)}</div>
          </details>
          <div class="card-footer-actions">
            <button class="btn btn-sm" id="btn-recheck-time">重新校验</button>
            <button class="btn btn-primary btn-sm" id="btn-sync-time">一键校准系统时间</button>
          </div>
        </div>

        <div class="card">
          <div class="card-header">
            <span class="card-title">连接模式与快速修复</span>
            ${bypassBadge}
          </div>
          ${connRowsHtml}
          <p class="muted" style="margin-top:8px;">切换代理节点后如网页偶发卡顿或内网地址被劫持，可直接刷新域名缓存或补充内网直连规则。</p>
          <details class="tech-details">
            <summary>查看技术细节</summary>
            <div class="tech-details-body mono">绕过列表：${
              bypass.current.length ? escapeHtml(bypass.current.join(", ")) : "（为空）"
            }${
              n.interfaces.utun_interfaces.length
                ? `<br/>虚拟接口：${n.interfaces.utun_interfaces.map((u) => escapeHtml(`${u.name}(${u.ipv4.join(",")})`)).join(" ")}`
                : ""
            }<br/>DNS 刷新命令：${escapeHtml(n.dns_flush_command)}</div>
          </details>
          <div class="card-footer-actions">
            <button class="btn btn-primary btn-sm" id="btn-flush-dns">刷新系统域名缓存</button>
            ${
              bypass.is_healthy
                ? ""
                : `<button class="btn btn-sm" id="btn-fix-bypass">${isTunOnlyBypass ? "预先补充内网绕过" : "一键补充内网绕过"}</button>`
            }
          </div>
        </div>
      </div>

      <details class="uncertain-drawer" id="net-ports-drawer" ${state.netPortsOpen ? "open" : ""}>
        <summary class="uncertain-drawer-summary">
          <span>本机监听端口速查与进程溯源（共 <strong class="tabular">${n.listening_ports.length}</strong> 个活跃端口）</span>
          <span class="muted">点击展开 ▾</span>
        </summary>
        <div class="port-search-row">
          <input class="text-input" id="net-port-search" value="${escapeHtml(state.netPortQuery || "")}" placeholder="搜索端口号、进程名或代理标签（如 7890 / node / Clash）" style="max-width:340px;" />
          <span class="muted tabular" id="net-port-count"></span>
        </div>
        <div id="net-ports-list" style="display:flex; flex-direction:column; gap:6px; max-height:280px; overflow-y:auto; margin-top:8px;"></div>
      </details>
    `;

    bindEmblemFallbacks(container);
    const portsDrawer = document.getElementById("net-ports-drawer");
    const portSearchInput = document.getElementById("net-port-search");
    const portsListEl = document.getElementById("net-ports-list");
    const portCountEl = document.getElementById("net-port-count");
    const renderPortsSection = () => {
      const filtered = filterListeningPorts(n.listening_ports, state.netPortQuery);
      if (portCountEl) {
        portCountEl.textContent = state.netPortQuery
          ? `匹配 ${filtered.length} / ${n.listening_ports.length} 个端口`
          : `共 ${filtered.length} 个活跃监听`;
      }
      if (portsListEl) {
        portsListEl.innerHTML = renderNetworkPortsListHtml(filtered);
        bindNetworkPortRowEvents(portsListEl, filtered);
      }
    };
    renderPortsSection();

    if (portsDrawer) {
      portsDrawer.ontoggle = () => {
        state.netPortsOpen = Boolean(portsDrawer.open);
      };
    }
    if (portSearchInput) {
      bindDebouncedSearch(portSearchInput, (val) => {
        state.netPortQuery = val;
        renderPortsSection();
      });
    }

    const cardDiagBtn = document.getElementById("btn-card-diagnose");
    if (cardDiagBtn) {
      cardDiagBtn.onclick = runNetworkDiagnose;
    }

    const triggerDomainProbe = async (rawDom) => {
      const targetDom = String(rawDom || "").trim();
      if (!targetDom) {
        showToast("请输入要检测的公网域名");
        return;
      }
      const epoch = state.viewEpoch;
      netProbeSeq += 1;
      const myProbeSeq = netProbeSeq;
      if (netProbeController) {
        try {
          netProbeController.abort();
        } catch (_err) {}
      }
      netProbeController = typeof AbortController === "function" ? new AbortController() : null;
      state.netProbeDomain = targetDom;
      state.netProbeLoading = true;
      state.netProbeResult = null;
      renderNetworkView();
      try {
        const res = await api.probeDomain(targetDom, netProbeController ? netProbeController.signal : undefined);
        if (myProbeSeq !== netProbeSeq || epoch !== state.viewEpoch || state.view !== "network") return;
        state.netProbeResult = res;
      } catch (err) {
        if ((err && err.isAbort) || myProbeSeq !== netProbeSeq || epoch !== state.viewEpoch || state.view !== "network") return;
        state.netProbeResult = { domain: targetDom, error: (err && err.message) || "域名探测失败" };
      } finally {
        if (myProbeSeq === netProbeSeq) {
          state.netProbeLoading = false;
          netProbeController = null;
          if (epoch === state.viewEpoch && state.view === "network") renderNetworkView();
        }
      }
    };

    const domainInput = document.getElementById("net-domain-input");
    const domainProbeBtn = document.getElementById("btn-probe-domain");
    if (domainInput) {
      domainInput.oninput = () => {
        state.netProbeDomain = domainInput.value;
      };
      domainInput.onkeydown = (ev) => {
        if (ev.key === "Enter" && !ev.isComposing) {
          ev.preventDefault();
          triggerDomainProbe(domainInput.value);
        }
      };
    }
    if (domainProbeBtn) {
      domainProbeBtn.onclick = () => triggerDomainProbe(domainInput ? domainInput.value : state.netProbeDomain);
    }
    container.querySelectorAll("[data-quick-domain]").forEach((btn) => {
      btn.onclick = () => triggerDomainProbe(btn.dataset.quickDomain);
    });
    const copyLanBtn = document.getElementById("btn-copy-lan-ip");
    if (copyLanBtn) {
      copyLanBtn.onclick = async () => {
        const ip = n.lan_overview && n.lan_overview.local_ip;
        if (!ip) return;
        const ok = await copyPlainText(ip);
        showToast(ok ? `已复制局域网 IP：${ip}` : `局域网 IP：${ip}`);
      };
    }

    container.querySelectorAll("[data-proxy-capsule]").forEach((btn) => {
      btn.onclick = () => {
        const cid = btn.dataset.proxyCapsule;
        state.diagActiveClientId = state.diagActiveClientId === cid ? null : cid;
        renderNetworkView();
      };
    });

    const deadBtn = document.getElementById("btn-fix-dead-proxy");
    if (deadBtn) {
      deadBtn.onclick = async () => {
        const epoch = state.viewEpoch;
        try {
          const r = await api.fixDeadProxy();
          showToast(r.message);
          if (epoch === state.viewEpoch && state.view === "network") {
            await loadNetworkView();
          }
        } catch (e) {
          showToast((e && e.message) || "修复代理失败");
        }
      };
    }

    const bypassBtn = document.getElementById("btn-fix-bypass");
    if (bypassBtn) {
      bypassBtn.onclick = async () => {
        const epoch = state.viewEpoch;
        try {
          const r = await api.fixBypass();
          showToast(r.message);
          if (epoch === state.viewEpoch && state.view === "network") {
            await loadNetworkView();
          }
        } catch (e) {
          showToast((e && e.message) || "修复绕过列表失败");
        }
      };
    }

    document.getElementById("btn-recheck-time").onclick = async () => {
      const epoch = state.viewEpoch;
      try {
        const tRes = await api.checkSystemTime();
        if (epoch !== state.viewEpoch || state.view !== "network") return;
        state.timeData = tRes;
        renderNetworkView();
        showToast("系统时间已重新检测");
      } catch (e) {
        showToast((e && e.message) || "系统时间检测失败");
      }
    };

    document.getElementById("btn-sync-time").onclick = async () => {
      const epoch = state.viewEpoch;
      try {
        const r = await api.syncSystemTime();
        showToast(r.message);
        const tRes = await api.checkSystemTime();
        if (epoch !== state.viewEpoch || state.view !== "network") return;
        state.timeData = tRes;
        renderNetworkView();
      } catch (e) {
        showToast((e && e.message) || "系统时间校准失败");
      }
    };

    document.getElementById("btn-flush-dns").onclick = async () => {
      try {
        const r = await api.flushDns();
        showToast(r.message);
      } catch (e) {
        showToast(e.message);
      }
    };
  }

  async function runNetworkDiagnose() {
    if (state.diagLoading) return;
    const epoch = state.viewEpoch;
    state.diagLoading = true;
    renderNetworkView();
    try {
      state.diagData = await api.runDiagnostics();
    } catch (err) {
      if (epoch === state.viewEpoch) showToast(err.message);
    } finally {
      state.diagLoading = false;
      if (epoch === state.viewEpoch && state.view === "network") {
        renderNetworkView();
      }
    }
  }

  // ==================== SHARED ACTIONS & MODALS ====================
  async function quickLookByPath(path) {
    if (!path) return;
    if (typeof api.quickLook !== "function") {
      showToast("当前运行环境不支持快速预览");
      return;
    }
    try {
      await api.quickLook(path);
    } catch (err) {
      showToast((err && err.message) || "无法预览该文件");
    }
  }

  async function revealByPath(path) {
    try {
      await api.revealPath(path);
      showToast("已在访达中定位");
    } catch (err) {
      showToast(err.message);
    }
  }

  async function excludeByPath(path, reloadFn) {
    try {
      await api.addExclusion(path, "用户手动加入永久排除");
      showToast("已加入永久排除列表");
      if (reloadFn) await reloadFn();
    } catch (err) {
      showToast(err.message);
    }
  }

  function confirmTrashItems(items, onConfirm, modalOpts = {}) {
    const hasSize = items.some(
      (i) => typeof i.size_bytes === "number" && Number.isFinite(i.size_bytes)
    );
    const totalBytes = items.reduce((sum, i) => sum + (Number(i.size_bytes) || 0), 0);
    const modalTitle = hasSize
      ? `确认移入废纸篓（共 ${items.length} 项 · 预计 ${formatSize(totalBytes)}）`
      : `确认移入废纸篓（共 ${items.length} 项）`;
    const listHtml = items
      .slice(0, 20)
      .map((i) => `<div class="cmd-box">${escapeHtml(i.name)} — ${escapeHtml(formatPathBreadcrumb(i.path))}</div>`)
      .join("");
    const extra = items.length > 20 ? `<div class="muted">... 另有 ${items.length - 20} 项</div>` : "";
    openModal(
      modalTitle,
      `
        <p>所有选定项目都将安全移入 <strong>macOS 废纸篓</strong>（100% 可在访达中还原，绝不永久销毁）。移入前将自动复核文件是否被占用。</p>
        ${listHtml}
        ${extra}
      `,
      `
        <button class="btn" id="modal-cancel-btn">取消</button>
        <button class="btn btn-danger" id="modal-confirm-trash">确认移入废纸篓</button>
      `,
      "",
      modalOpts
    );
    let isBusy = false;
    const cancelBtn = document.getElementById("modal-cancel-btn");
    const confirmBtn = document.getElementById("modal-confirm-trash");
    cancelBtn.onclick = () => {
      if (!isBusy) closeModal();
    };
    confirmBtn.onclick = async () => {
      if (isBusy) return;
      isBusy = true;
      cancelBtn.disabled = true;
      confirmBtn.disabled = true;
      confirmBtn.innerHTML = `<span class="btn-spinner"></span> 正在安全移入废纸篓...`;
      const body = document.getElementById("modal-body");
      if (body && !document.getElementById("trash-progress-box")) {
        const box = document.createElement("div");
        box.id = "trash-progress-box";
        box.className = "trash-progress-box";
        box.innerHTML = `
          <div style="display:flex; justify-content:space-between; font-size:12.4px; color:var(--text-secondary);">
            <span>正在核验文件占用并移入 macOS 废纸篓...</span>
            <span class="tabular">共 ${items.length} 项</span>
          </div>
          <div class="trash-progress-track"><div class="trash-progress-fill"></div></div>
        `;
        body.prepend(box);
      }
      const minTransitionMs = prefersReducedMotion() ? 0 : 650;
      try {
        const [postAction] = await Promise.all([onConfirm(), sleep(minTransitionMs)]);
        const progBox = document.getElementById("trash-progress-box");
        if (progBox) progBox.remove();
        if (typeof postAction === "function") {
          await postAction();
        }
      } catch (err) {
        const progBox = document.getElementById("trash-progress-box");
        if (progBox) progBox.remove();
        closeModal({ force: true });
        showToast(err.message || "操作未能完成");
      }
    };
  }

  function showCombinedReceipt(receipts, afterReloadFn = null) {
    const originEpoch = state.viewEpoch;
    const originView = state.view;
    const totalTrashed = receipts.reduce((s, r) => s + r.trashed_count, 0);
    const totalBlocked = receipts.reduce((s, r) => s + r.blocked_count, 0);
    const totalBytes = receipts.reduce((s, r) => s + r.reclaimed_bytes, 0);
    const rows = receipts.flatMap((r) => r.results);
    const anyNeedsFda = rows.some(
      (x) => x.status === "trashed" && (x.needs_fda || x.restore_available === false || !x.trash_path)
    );

    openModal(
      "清理完成报告",
      `
        <div class="banner ${totalBlocked > 0 ? "banner-warn" : "banner-success"}">
          <div style="display:flex; align-items:center; gap:10px;">
            <span style="color:var(--green); display:inline-flex;">${icons.checkAnimated}</span>
            <div class="tabular">已安全移入废纸篓 <strong>${totalTrashed}</strong> 项 (<strong id="receipt-reclaimed-count">0 B</strong>) · 安全保护拦截 <strong>${totalBlocked}</strong> 项</div>
          </div>
        </div>
        ${
          anyNeedsFda
            ? `
              <div class="banner banner-warn" style="margin-top:8px; justify-content:space-between; gap:10px; flex-wrap:wrap;">
                <span class="muted">未授予「完全磁盘访问权限」，上述项目已安全移入系统废纸篓但暂无法自动记录还原路径；授权后需重启 Klear 生效。</span>
                <button class="btn btn-sm" id="btn-receipt-open-fda">前往系统设置授权</button>
              </div>
            `
            : ""
        }
        ${rows
          .map(
            (x) => `
            <div class="scan-row" style="padding:8px 10px;">
              <div style="min-width:0;">
                <div class="path-crumb" title="${escapeHtml(x.path)}">${escapeHtml(formatPathBreadcrumb(x.path))}</div>
                <div class="muted">${escapeHtml(x.reason || "")}</div>
              </div>
              <span class="badge ${x.status === "trashed" ? "badge-green" : "badge-red"}">${
              x.status === "trashed" ? "已入废纸篓" : "已拦截"
            }</span>
            </div>
          `
          )
          .join("")}
      `,
      `
        <button class="btn" id="modal-open-trash">${icons.trashOpen} 打开废纸篓</button>
        <button class="btn btn-primary" id="modal-ok-receipt">完成</button>
      `,
      "",
      {
        onClose: async () => {
          invalidateAfterDataMutation({ invalidateOverview: true });
          if (typeof afterReloadFn === "function" && state.viewEpoch === originEpoch && state.view === originView) {
            await afterReloadFn();
          }
        },
      }
    );
    animateCountUp(document.getElementById("receipt-reclaimed-count"), totalBytes);
    const receiptFdaBtn = document.getElementById("btn-receipt-open-fda");
    if (receiptFdaBtn) {
      receiptFdaBtn.onclick = async () => {
        try {
          await api.openFdaSettings();
          showToast("已打开系统设置「完全磁盘访问权限」，请勾选 Klear 并重启 Klear 使权限生效");
        } catch (err) {
          showToast((err && err.message) || "无法打开系统设置");
        }
      };
    }
    document.getElementById("modal-open-trash").onclick = async () => {
      try {
        const res = await api.openTrash();
        showToast(res.message || "已在访达中打开废纸篓");
      } catch (e) {
        showToast(e.message);
      }
    };
    document.getElementById("modal-ok-receipt").onclick = () => closeModal();
  }

  async function openExclusionsModal() {
    exclusionsModalGen += 1;
    const myGen = exclusionsModalGen;
    const isExclStillOpen = () => myGen === exclusionsModalGen && isModalOpen();
    openModal("永久排除列表", `<div class="muted">加载中...</div>`);
    try {
      const data = await api.getExclusions();
      if (!isExclStillOpen()) return;
      const body = document.getElementById("modal-body");
      body.innerHTML = data.items.length
        ? data.items
            .map(
              (item, idx) => `
              <div class="scan-row" style="padding:8px 12px;">
                <div style="min-width:0;">
                  <div class="path-crumb" title="${escapeHtml(item.real_path || item.path)}">${escapeHtml(formatPathBreadcrumb(item.real_path || item.path))}</div>
                  <div class="muted tabular">添加于 ${escapeHtml(formatFriendlyTime(item.added_at))}</div>
                </div>
                <button class="btn btn-sm" data-del-excl="${idx}">移除</button>
              </div>
            `
            )
            .join("")
        : `<div class="empty-state">暂无永久排除路径</div>`;
      body.querySelectorAll("[data-del-excl]").forEach((btn) => {
        btn.onclick = async () => {
          const item = data.items[Number(btn.dataset.delExcl)];
          if (!item) return;
          try {
            await api.deleteExclusion(item.real_path || item.path);
            showToast("已从排除列表移除");
            if (isExclStillOpen()) openExclusionsModal();
          } catch (err) {
            showToast((err && err.message) || "移除排除项失败");
          }
        };
      });
    } catch (err) {
      if (!isExclStillOpen()) return;
      document.getElementById("modal-body").innerHTML = `<div class="banner banner-danger">${escapeHtml(err.message)}</div>`;
    }
  }

  async function openHistoryModal() {
    historyModalGen += 1;
    const myGen = historyModalGen;
    const isHistoryStillOpen = () => {
      const bd = document.getElementById("modal-backdrop");
      return myGen === historyModalGen && bd && !bd.classList.contains("hidden");
    };

    openModal(
      "清理回执记录",
      `<div class="muted">加载中...</div>`,
      `<button class="btn btn-sm" id="btn-history-close">关闭</button>`,
      "modal-trash"
    );
    const initCloseBtn = document.getElementById("btn-history-close");
    if (initCloseBtn) initCloseBtn.onclick = () => closeModal();

    try {
      const data = await api.getHistory();
      if (!isHistoryStillOpen()) return;
      const body = document.getElementById("modal-body");
      const footerEl = document.getElementById("modal-footer");
      const records = Array.isArray(data && data.items) ? data.items : [];
      const scopeMap = {
        auto_cleanup: "安全缓存清理",
        proxy_log_cleanup: "代理日志清理",
        chat_cleanup: "聊天工具专清",
        leftover_cleanup: "已删软件残余",
        app_uninstall: "软件完整卸载",
        launch_agent_cleanup: "开机自启项清理",
        manual_space: "大文件整理",
        manual_duplicate: "重复文件清理",
      };

      const buildScopeInvalidation = (scope) => ({
        invalidateCleanup: true,
        invalidateOverview: true,
        invalidateSpace: !scope || scope === "manual_space",
        invalidateDuplicates: !scope || scope === "manual_duplicate",
        invalidateApps: !scope || scope === "app_uninstall",
        invalidateLeftovers: !scope || scope === "leftover_cleanup",
        invalidateLaunchAgents: !scope || scope === "launch_agent_cleanup",
      });

      let totalTrashedItems = 0;
      let totalReclaimedBytes = 0;
      let totalRestorable = 0;
      let totalRestored = 0;
      records.forEach((h) => {
        totalReclaimedBytes += Number(h.reclaimed_bytes) || 0;
        (h.items || []).forEach((it) => {
          totalTrashedItems += 1;
          if (it.restored) totalRestored += 1;
          else if (it.can_restore && it.trash_path) totalRestorable += 1;
        });
      });

      body.innerHTML = `
        <div class="trash-modal-top">
          <div class="history-milestone-bar">
            <span>累计执行 <strong class="tabular">${records.length}</strong> 批清理 · 共 <strong class="tabular">${totalTrashedItems}</strong> 项 · 累计安全释放 <strong class="tabular">${escapeHtml(formatSize(totalReclaimedBytes))}</strong></span>
            <span class="tabular">可还原 <strong>${totalRestorable}</strong> 项 · 已还原 <strong>${totalRestored}</strong> 项</span>
          </div>
          <div class="history-filter-bar">
            <input class="text-input" id="history-search-input" value="${escapeHtml(state.historyQuery || "")}" placeholder="搜索文件名、原路径、回执号或清理类型…" />
            <label class="toggle-pill" title="仅显示仍在废纸篓中且可一键还原的记录">
              <input type="checkbox" id="cb-history-restorable-only" ${state.historyRestorableOnly ? "checked" : ""} />
              <span>仅看可还原</span>
            </label>
          </div>
        </div>
        <div class="trash-modal-scroll" id="history-list-slot"></div>
      `;

      footerEl.innerHTML = `
        <button class="btn btn-sm" id="btn-history-refresh">${icons.refresh} 刷新</button>
        <button class="btn btn-primary btn-sm" id="btn-history-close">关闭</button>
      `;

      const renderHistoryList = () => {
        const listSlot = document.getElementById("history-list-slot");
        if (!listSlot) return;
        const q = normSearch(state.historyQuery).trim();
        const restOnly = Boolean(state.historyRestorableOnly);

        if (!records.length) {
          listSlot.innerHTML = `<div class="empty-state">暂无清理记录</div>`;
          return;
        }

        const matchedCards = records
          .map((h, hIdx) => {
            const scopeLabel = scopeMap[h.scope] || "安全清理";
            const recHay = normSearch(`${scopeLabel} ${h.receipt_id || ""} ${h.timestamp || ""}`);
            const batchMatches = q && recHay.includes(q);
            const allItems = (h.items || []).map((it, iIdx) => ({ it, iIdx }));
            const visiblePairs = allItems.filter(({ it }) => {
              const canRes = Boolean(!it.restored && it.can_restore && it.trash_path);
              if (restOnly && !canRes) return false;
              if (!q || batchMatches) return true;
              const itHay = normSearch(`${it.name || ""} ${it.original_path || it.path || ""}`);
              return itHay.includes(q);
            });
            if (!visiblePairs.length) return "";

            const restorablePairs = visiblePairs.filter(
              ({ it }) => !it.restored && it.can_restore && it.trash_path
            );
            const batchRestoreBtnHtml = restorablePairs.length
              ? `<button class="btn btn-sm" data-hist-batch-restore="${hIdx}">${icons.undo} 整批一键还原 (${restorablePairs.length})</button>`
              : "";

            const itemsRowsHtml = visiblePairs
              .map(({ it, iIdx }) => {
                const orig = it.original_path || it.path || "";
                let actionHtml = `<span class="badge badge-muted">早期记录</span>`;
                if (it.restored) {
                  actionHtml = `<span class="badge badge-green">已还原</span>`;
                } else if (it.can_restore && it.trash_path) {
                  actionHtml = `
                    <button class="btn btn-sm" data-hist-restore="${hIdx}:${iIdx}">${icons.undo} 一键还原</button>
                    <button class="icon-action-btn" data-hist-trash="${hIdx}:${iIdx}" title="在废纸篓中查看">${icons.folder} <span>废纸篓中查看</span></button>
                  `;
                } else if (it.needs_fda || it.restore_available === false) {
                  actionHtml = `<button class="btn btn-sm" data-hist-open-fda="1" title="移入时缺少完全磁盘访问权限，请前往授权并重启 Klear 后再手动放回">需完全磁盘访问权限</button>`;
                } else if (it.trash_path) {
                  actionHtml = `<span class="badge badge-muted">已不在废纸篓</span>`;
                }
                return `
                  <div class="history-item-row">
                    <div style="min-width:0; flex:1;">
                      <div style="font-weight:560; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${escapeHtml(orig)}">${escapeHtml(it.name || orig)}</div>
                      <div class="path-crumb" title="${escapeHtml(orig)}">${escapeHtml(formatPathBreadcrumb(orig))} · ${escapeHtml(it.size_human || "")}</div>
                    </div>
                    <div class="history-item-actions">${actionHtml}</div>
                  </div>
                `;
              })
              .join("");

            return `
              <div class="card" style="padding:12px 14px; margin-bottom:10px;">
                <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
                  <strong>${escapeHtml(scopeLabel)} · #${escapeHtml(h.receipt_id)}</strong>
                  <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
                    ${batchRestoreBtnHtml}
                    <span class="badge badge-green">${h.trashed_count} 项 · ${escapeHtml(h.reclaimed_human)}</span>
                  </div>
                </div>
                <div class="muted tabular" style="margin:2px 0 8px;">${escapeHtml(formatFriendlyTime(h.timestamp))}</div>
                ${itemsRowsHtml}
              </div>
            `;
          })
          .filter(Boolean);

        const histLimit = Math.max(25, Number(state.historyVisibleLimit) || 25);
        const visibleCards = matchedCards.slice(0, histLimit);
        const hasMoreHist = matchedCards.length > visibleCards.length;
        const moreHistHtml = hasMoreHist
          ? `<div class="load-more-row" style="margin-top:4px;"><button class="btn btn-sm" id="btn-history-more">展开更多回执 (还有 ${matchedCards.length - visibleCards.length} 批)</button></div>`
          : "";

        listSlot.innerHTML = visibleCards.length
          ? `${visibleCards.join("")}${moreHistHtml}`
          : `<div class="empty-state">当前筛选条件下暂无匹配的回执记录</div>`;

        const moreHistBtn = document.getElementById("btn-history-more");
        if (moreHistBtn) {
          moreHistBtn.onclick = () => {
            state.historyVisibleLimit = histLimit + 25;
            renderHistoryList();
          };
        }

        listSlot.querySelectorAll("[data-hist-batch-restore]").forEach((btn) => {
          btn.onclick = async () => {
            const hIdx = Number(btn.getAttribute("data-hist-batch-restore"));
            const rec = records[hIdx];
            if (!rec || !Array.isArray(rec.items)) return;
            const targets = [];
            rec.items.forEach((it, iIdx) => {
              if (!it.restored && it.can_restore && it.trash_path) {
                targets.push({ it, iIdx });
              }
            });
            if (!targets.length) return;
            btn.disabled = true;
            btn.innerHTML = `<span class="btn-spinner"></span> 批量还原中...`;
            let restoredCnt = 0;
            let firstErr = "";
            const restoredPaths = [];
            for (let k = targets.length - 1; k >= 0; k--) {
              const { it, iIdx } = targets[k];
              const origP = it.original_path || it.path;
              try {
                await api.restoreItem(rec.receipt_id, it.item_id || null, iIdx, it.trash_path, origP);
                restoredCnt += 1;
                if (origP) restoredPaths.push(origP);
              } catch (err) {
                if (!firstErr) firstErr = (err && err.message) || "部分项目还原失败";
              }
            }
            if (restoredPaths.length) markRestoredPaths(restoredPaths);
            invalidateAfterDataMutation(buildScopeInvalidation(rec.scope));
            if (state.view === "overview") loadOverview();
            showToast(
              restoredCnt === targets.length
                ? `已整批还原 ${restoredCnt} 项至原位置`
                : restoredCnt > 0
                  ? `已还原 ${restoredCnt} / ${targets.length} 项（${firstErr}）`
                  : firstErr || "整批还原失败"
            );
            if (isHistoryStillOpen()) {
              await openHistoryModal();
            }
          };
        });

        listSlot.querySelectorAll("[data-hist-restore]").forEach((btn) => {
          btn.onclick = async () => {
            const [hIdx, iIdx] = btn.getAttribute("data-hist-restore").split(":").map(Number);
            const rec = records[hIdx];
            const it = rec && rec.items && rec.items[iIdx];
            if (!rec || !it || !it.trash_path) return;
            btn.disabled = true;
            btn.innerHTML = `<span class="btn-spinner"></span> 还原中...`;
            try {
              const origP = it.original_path || it.path;
              const res = await api.restoreItem(
                rec.receipt_id,
                it.item_id || null,
                iIdx,
                it.trash_path,
                origP
              );
              if (origP) markRestoredPaths([origP]);
              invalidateAfterDataMutation(buildScopeInvalidation(rec.scope));
              if (state.view === "overview") loadOverview();
              showToast(res.message || "已安全还原至原位置");
              if (isHistoryStillOpen()) {
                await openHistoryModal();
              }
            } catch (err) {
              showToast(err.message || "还原失败");
              if (isHistoryStillOpen()) {
                await openHistoryModal();
              }
            }
          };
        });

        listSlot.querySelectorAll("[data-hist-trash]").forEach((btn) => {
          btn.onclick = () => {
            const [hIdx, iIdx] = btn.getAttribute("data-hist-trash").split(":").map(Number);
            const rec = records[hIdx];
            const it = rec && rec.items && rec.items[iIdx];
            if (it && it.trash_path) revealByPath(it.trash_path);
          };
        });
        listSlot.querySelectorAll("[data-hist-open-fda]").forEach((btn) => {
          btn.onclick = async () => {
            try {
              await api.openFdaSettings();
              showToast("已打开系统设置「完全磁盘访问权限」，请勾选 Klear 并重启 Klear 使权限生效");
            } catch (err) {
              showToast((err && err.message) || "无法打开系统设置");
            }
          };
        });
      };

      renderHistoryList();

      const searchEl = document.getElementById("history-search-input");
      if (searchEl) {
        bindDebouncedSearch(searchEl, (val) => {
          state.historyQuery = val;
          state.historyVisibleLimit = 25;
          renderHistoryList();
        });
      }
      const restOnlyEl = document.getElementById("cb-history-restorable-only");
      if (restOnlyEl) {
        restOnlyEl.onchange = (e) => {
          state.historyRestorableOnly = Boolean(e.target.checked);
          state.historyVisibleLimit = 25;
          renderHistoryList();
        };
      }
      const refreshBtn = document.getElementById("btn-history-refresh");
      if (refreshBtn) refreshBtn.onclick = () => openHistoryModal();
      const closeBtn = document.getElementById("btn-history-close");
      if (closeBtn) closeBtn.onclick = () => closeModal();
    } catch (err) {
      if (isHistoryStillOpen()) {
        document.getElementById("modal-body").innerHTML = `<div class="banner banner-danger">${escapeHtml(err.message)}</div>`;
      }
    }
  }

  async function openTrashInspectorModal() {
    trashModalGen += 1;
    const myGen = trashModalGen;
    const isTrashStillOpen = () => myGen === trashModalGen && isModalOpen();
    openModal(
      "废纸篓大户透视（Top 30）",
      `<div class="muted">正在扫描废纸篓大体积项目…</div>`,
      `<button class="btn btn-sm" id="btn-trash-modal-close">关闭</button>`,
      "modal-trash"
    );
    const closeInitBtn = document.getElementById("btn-trash-modal-close");
    if (closeInitBtn) closeInitBtn.onclick = () => closeModal();

    if (typeof api.inspectTrash !== "function") {
      document.getElementById("modal-body").innerHTML = `<div class="banner banner-danger">当前环境不支持废纸篓透视</div>`;
      return;
    }

    try {
      const data = await api.inspectTrash();
      if (!isTrashStillOpen()) return;
      const bodyEl = document.getElementById("modal-body");
      const footerEl = document.getElementById("modal-footer");
      const items = Array.isArray(data && data.items) ? data.items : [];
      const needsFda = Boolean(data && data.needs_fda);

      const rowsHtml = needsFda
        ? `
          <div class="banner banner-warn" style="margin-top:8px;">
            <div>
              <strong>读取废纸篓需要「完全磁盘访问权限」</strong>
              <div class="muted" style="margin-top:3px;">macOS 受系统隐私保护限制，未授权时无法直接列举 ~/.Trash 文件或记录一键还原路径。请前往系统设置授权并重启 Klear 后生效。</div>
            </div>
            <button class="btn btn-sm" id="btn-trash-open-fda">打开系统设置</button>
          </div>
        `
        : items.length
        ? items
            .map((it, idx) => {
              const barPct = Math.max(2, Math.min(100, Number(it.percent) || 0));
              const sourceBadge =
                it.source === "klear"
                  ? `<span class="badge badge-blue">Klear 清理</span>`
                  : `<span class="badge badge-muted">外部移入</span>`;
              const actionHtml =
                it.can_restore && it.receipt_id
                  ? `
                    <button class="btn btn-sm" data-trash-restore="${idx}">${icons.undo} 一键还原</button>
                    <button class="icon-action-btn" data-trash-reveal="${idx}" title="在访达中定位">${icons.folder} <span>定位</span></button>
                  `
                  : `<button class="icon-action-btn" data-trash-reveal="${idx}" title="在访达中定位">${icons.folder} <span>在访达中定位</span></button>`;

              return `
                <div class="history-item-row" style="padding:9px 2px;">
                  <div style="min-width:0; flex:1;">
                    <div style="display:flex; align-items:center; gap:7px; flex-wrap:wrap;">
                      <strong style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:340px;" title="${escapeHtml(it.name)}">${escapeHtml(it.name)}</strong>
                      ${it.is_dir ? `<span class="badge badge-muted">文件夹</span>` : ""}
                      ${sourceBadge}
                      <span class="tabular" style="font-weight:620;">${escapeHtml(it.size_human || "")}</span>
                      <span class="muted tabular">(${Number(it.percent || 0).toFixed(1)}%)</span>
                    </div>
                    <div class="trash-item-bar-track">
                      <div class="trash-item-bar-fill" style="width:${barPct}%;"></div>
                    </div>
                    <div class="muted tabular" style="font-size:11.2px; margin-top:3px;">
                      移入时间：${escapeHtml(formatFriendlyTime(it.trashed_at))}${
                        it.original_path ? ` · 原位置：${escapeHtml(formatPathBreadcrumb(it.original_path))}` : ""
                      }
                    </div>
                  </div>
                  <div class="history-item-actions">${actionHtml}</div>
                </div>
              `;
            })
            .join("")
        : `<div class="empty-state">废纸篓当前为空，暂无占用项目。</div>`;

      bodyEl.innerHTML = `
        <div class="trash-modal-top">
          <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap;">
            <div>
              <strong>废纸篓总占用：</strong><span class="tabular" style="font-weight:700;">${escapeHtml(needsFda ? "需授权" : (data && data.total_human) || "0 B")}</span>
              ${
                needsFda
                  ? `<span class="muted">（授权并重启 Klear 后可查看明细与一键还原）</span>`
                  : `<span class="muted tabular">（共 ${Number((data && data.total_count) || 0)} 项，展示前 ${items.length} 大占用项）</span>`
              }
            </div>
          </div>
          <div class="muted" style="margin-top:4px;">仅由 Klear 清理移入且保留回执的记录支持「一键还原」，外部移入项仅支持在访达中定位。本工具绝不提供永久清空按钮，如需释放空间请前往访达废纸篓确认清空。</div>
        </div>
        <div class="trash-modal-scroll">${rowsHtml}</div>
      `;

      footerEl.innerHTML = `
        <button class="btn btn-sm" id="btn-trash-modal-refresh">${icons.refresh} 刷新</button>
        <button class="btn btn-primary btn-sm" id="btn-trash-modal-finder">${icons.folderOpen} 打开访达废纸篓确认清空</button>
        <button class="btn btn-sm" id="btn-trash-modal-close">关闭</button>
      `;

      const fdaTrashBtn = document.getElementById("btn-trash-open-fda");
      if (fdaTrashBtn) {
        fdaTrashBtn.onclick = () =>
          api
            .openFdaSettings()
            .then(() => showToast("请前往系统设置授予完全磁盘访问权限"))
            .catch(() => showToast("未能打开系统设置"));
      }

      bodyEl.querySelectorAll("[data-trash-restore]").forEach((btn) => {
        btn.onclick = async () => {
          const it = items[Number(btn.dataset.trashRestore)];
          if (!it || !it.can_restore || !it.receipt_id) return;
          btn.disabled = true;
          btn.innerHTML = `<span class="btn-spinner"></span> 还原中...`;
          try {
            const res = await api.restoreItem(
              it.receipt_id,
              it.item_id || null,
              it.item_index != null ? it.item_index : null,
              it.trash_path,
              it.original_path || null
            );
            if (it.original_path) markRestoredPaths([it.original_path]);
            invalidateAfterDataMutation({
              invalidateCleanup: true,
              invalidateOverview: true,
              invalidateSpace: true,
              invalidateDuplicates: true,
              invalidateApps: true,
              invalidateLeftovers: true,
              invalidateLaunchAgents: true,
            });
            showToast((res && res.message) || "已安全还原至原位置");
            if (state.view === "overview") loadOverview();
            if (isTrashStillOpen()) await openTrashInspectorModal();
          } catch (err) {
            showToast((err && err.message) || "还原失败");
            if (isTrashStillOpen()) await openTrashInspectorModal();
          }
        };
      });

      bodyEl.querySelectorAll("[data-trash-reveal]").forEach((btn) => {
        btn.onclick = () => {
          const it = items[Number(btn.dataset.trashReveal)];
          if (it && it.trash_path) revealByPath(it.trash_path);
        };
      });

      const refreshBtn = document.getElementById("btn-trash-modal-refresh");
      if (refreshBtn) refreshBtn.onclick = () => openTrashInspectorModal();
      const finderBtn = document.getElementById("btn-trash-modal-finder");
      if (finderBtn) {
        finderBtn.onclick = async () => {
          try {
            const res = await api.openTrash();
            showToast((res && res.message) || "已在访达中打开废纸篓");
          } catch (err) {
            showToast((err && err.message) || "未能打开废纸篓");
          }
        };
      }
      const closeBtn = document.getElementById("btn-trash-modal-close");
      if (closeBtn) closeBtn.onclick = () => closeModal();
    } catch (err) {
      if (!isTrashStillOpen()) return;
      document.getElementById("modal-body").innerHTML = `<div class="banner banner-danger">${escapeHtml((err && err.message) || "扫描废纸篓失败")}</div>`;
    }
  }

  function openPreferencesModal() {
    const accents = [
      { id: "blue", label: "经典蓝", color: "#0071e3" },
      { id: "graphite", label: "石墨灰", color: "#586374" },
      { id: "green", label: "森屿绿", color: "#1e8e4e" },
      { id: "amber", label: "琥珀金", color: "#c87000" },
      { id: "purple", label: "星云紫", color: "#7b4dff" },
    ];
    const p = state.prefs;

    const renderPinnedChipsHtml = (dirs) => {
      if (!dirs || !dirs.length) {
        return `<div class="pref-hint">尚未钉选快捷目录，可在「空间透视」路径栏点击图钉图标钉选（最多 2 个）。</div>`;
      }
      return `
        <div style="display:flex; gap:8px; flex-wrap:wrap;">
          ${dirs
            .map(
              (dir, idx) => `
                <span class="badge badge-muted btn-pinned-dir" title="${escapeHtml(dir)}">
                  <span class="mono">${escapeHtml(formatPathBreadcrumb(dir))}</span>
                  <button class="pin-remove-x" data-pref-unpin="${idx}" title="移除钉选">×</button>
                </span>
              `
            )
            .join("")}
        </div>
      `;
    };

    const bodyHtml = `
      <div class="pref-group">
        <div class="pref-row">
          <div>
            <div class="pref-label">外观模式</div>
            <div class="pref-hint">支持实时跟随 macOS 深色/浅色切换</div>
          </div>
          <div class="seg-control" id="pref-theme-seg">
            <button class="seg-btn ${p.theme_mode === "system" ? "active" : ""}" data-pref-theme="system">跟随系统</button>
            <button class="seg-btn ${p.theme_mode === "light" ? "active" : ""}" data-pref-theme="light">浅色</button>
            <button class="seg-btn ${p.theme_mode === "dark" ? "active" : ""}" data-pref-theme="dark">暗色</button>
          </div>
        </div>
      </div>

      <div class="pref-group">
        <div class="pref-label">强调色</div>
        <div class="accent-swatch-row">
          ${accents
            .map(
              (a) => `
                <button class="accent-swatch ${p.accent === a.id ? "active" : ""}" data-pref-accent="${a.id}">
                  <span class="accent-swatch-dot" style="background:${a.color};"></span>
                  <span>${a.label}</span>
                </button>
              `
            )
            .join("")}
        </div>
        <div class="pref-hint">仅调整主按钮与选中态强调色，红/黄/绿安全语义色始终固定不变。</div>
      </div>

      <div class="pref-group">
        <div class="pref-row">
          <div>
            <div class="pref-label">列表密度</div>
            <div class="pref-hint">紧凑模式可在同屏浏览更多扫描条目</div>
          </div>
          <div class="seg-control" id="pref-density-seg">
            <button class="seg-btn ${p.density === "comfortable" ? "active" : ""}" data-pref-density="comfortable">舒适</button>
            <button class="seg-btn ${p.density === "compact" ? "active" : ""}" data-pref-density="compact">紧凑</button>
          </div>
        </div>
      </div>

      <div class="pref-group">
        <div class="pref-row">
          <div>
            <div class="pref-label">大文件速查阈值</div>
            <div class="pref-hint">用于「空间透视 → 大文件速查」扫描筛选</div>
          </div>
          <div class="seg-control" id="pref-threshold-seg">
            <button class="seg-btn ${Number(p.large_file_threshold_mb) === 100 ? "active" : ""}" data-pref-threshold="100">100 MB</button>
            <button class="seg-btn ${Number(p.large_file_threshold_mb) === 200 ? "active" : ""}" data-pref-threshold="200">200 MB</button>
            <button class="seg-btn ${Number(p.large_file_threshold_mb) === 500 ? "active" : ""}" data-pref-threshold="500">500 MB</button>
            <button class="seg-btn ${Number(p.large_file_threshold_mb) === 1024 ? "active" : ""}" data-pref-threshold="1024">1 GB</button>
          </div>
        </div>
      </div>

      <div class="pref-group">
        <div class="pref-row">
          <div>
            <div class="pref-label">本机称呼（可选）</div>
            <div class="pref-hint">在智能体检首页显示随时段变化的简洁问候，仅保存在本机</div>
          </div>
          <input class="text-input" id="pref-display-name" maxlength="32" value="${escapeHtml(p.display_name || "")}" placeholder="例如 Alex（留空不显示）" style="max-width:220px;" />
        </div>
      </div>

      <div class="pref-group">
        <div class="pref-label">空间分析已钉选目录</div>
        <div id="pref-pinned-wrap">${renderPinnedChipsHtml(p.pinned_space_dirs)}</div>
      </div>
    `;

    let prefNameEl = null;
    const commitDisplayName = async () => {
      if (!prefNameEl) return;
      const clean = (prefNameEl.value || "").replace(/[\r\n\t]/g, "").trim().slice(0, 32);
      if (clean !== prefNameEl.value) prefNameEl.value = clean;
      if (clean === (state.prefs.display_name || "")) return;
      await saveAndApplyPreferences({ ...state.prefs, display_name: clean });
      if (state.view === "overview") renderOverview();
    };

    const appVersionLabel = escapeHtml((state.overview && state.overview.app_version) || "1.1.0");
    openModal(
      "偏好设置",
      bodyHtml,
      `<span class="muted" style="margin-right:auto; font-size:11.6px;">Klear v${appVersionLabel} · 快捷键 ⌘, 打开 · 更改已自动持久保存至本机</span><button class="btn btn-primary btn-sm" id="btn-pref-close">完成</button>`,
      "",
      {
        onClose: () => {
          void commitDisplayName();
        },
      }
    );

    const bodyEl = document.getElementById("modal-body");
    const nameInput = document.getElementById("pref-display-name");
    prefNameEl = nameInput;
    if (nameInput) {
      nameInput.onblur = commitDisplayName;
      nameInput.onkeydown = (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          commitDisplayName();
        }
      };
    }

    const closeBtn = document.getElementById("btn-pref-close");
    if (closeBtn) {
      closeBtn.onclick = async () => {
        await commitDisplayName();
        closeModal();
      };
    }

    bodyEl.querySelectorAll("[data-pref-theme]").forEach((btn) => {
      btn.onclick = async () => {
        const mode = btn.dataset.prefTheme;
        bodyEl.querySelectorAll("[data-pref-theme]").forEach((b) => b.classList.toggle("active", b === btn));
        syncAllSegIndicators(true);
        await saveAndApplyPreferences({ ...state.prefs, theme_mode: mode });
      };
    });

    bodyEl.querySelectorAll("[data-pref-accent]").forEach((btn) => {
      btn.onclick = async () => {
        const accent = btn.dataset.prefAccent;
        bodyEl.querySelectorAll("[data-pref-accent]").forEach((b) => b.classList.toggle("active", b === btn));
        await saveAndApplyPreferences({ ...state.prefs, accent });
      };
    });

    bodyEl.querySelectorAll("[data-pref-density]").forEach((btn) => {
      btn.onclick = async () => {
        const density = btn.dataset.prefDensity;
        bodyEl.querySelectorAll("[data-pref-density]").forEach((b) => b.classList.toggle("active", b === btn));
        syncAllSegIndicators(true);
        await saveAndApplyPreferences({ ...state.prefs, density });
      };
    });

    bodyEl.querySelectorAll("[data-pref-threshold]").forEach((btn) => {
      btn.onclick = async () => {
        const threshold = Number(btn.dataset.prefThreshold) || 200;
        bodyEl.querySelectorAll("[data-pref-threshold]").forEach((b) => b.classList.toggle("active", b === btn));
        syncAllSegIndicators(true);
        await saveAndApplyPreferences({ ...state.prefs, large_file_threshold_mb: threshold });
        if (state.view === "space") renderSpaceView();
      };
    });

    const bindUnpinHandlers = () => {
      bodyEl.querySelectorAll("[data-pref-unpin]").forEach((btn) => {
        btn.onclick = async () => {
          const idx = Number(btn.dataset.prefUnpin);
          const nextDirs = (state.prefs.pinned_space_dirs || []).filter((_, i) => i !== idx);
          const applied = await saveAndApplyPreferences({ ...state.prefs, pinned_space_dirs: nextDirs });
          const wrap = document.getElementById("pref-pinned-wrap");
          if (wrap) {
            wrap.innerHTML = renderPinnedChipsHtml(applied.pinned_space_dirs);
            bindUnpinHandlers();
          }
          if (state.view === "space") renderSpaceView();
        };
      });
    };
    bindUnpinHandlers();
    syncAllSegIndicators(false);
  }

  // ---------------------------------------------------------------------------
  // Native-Feel Right-Click Context Menu (Space Lens, Large Files & Duplicates)
  // ---------------------------------------------------------------------------
  function closeContextMenu() {
    const el = document.getElementById("ctx-menu");
    if (!el || el.classList.contains("hidden")) return;
    el.classList.add("hidden");
    el.innerHTML = "";
  }

  function openContextMenu(clientX, clientY, items) {
    const el = document.getElementById("ctx-menu");
    if (!el || !Array.isArray(items) || !items.length) return;
    el.innerHTML = items
      .map((item, idx) => {
        if (item.separator) return `<div class="ctx-menu-sep" role="separator"></div>`;
        const cls = item.danger ? "ctx-menu-item is-danger" : "ctx-menu-item";
        return `
          <button type="button" class="${cls}" role="menuitem" data-ctx-action="${idx}" ${item.disabled ? "disabled" : ""}>
            <span class="ctx-menu-icon">${item.icon || ""}</span>
            <span class="ctx-menu-label">${escapeHtml(item.label)}</span>
          </button>
        `;
      })
      .join("");
    el.classList.remove("hidden");

    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 820;
    const rect = el.getBoundingClientRect();
    const left = Math.max(8, Math.min(clientX, vw - Math.max(rect.width, 200) - 8));
    const top = Math.max(8, Math.min(clientY, vh - Math.max(rect.height, 140) - 8));
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;

    el.querySelectorAll("[data-ctx-action]").forEach((btn) => {
      btn.onclick = (ev) => {
        ev.stopPropagation();
        const item = items[Number(btn.dataset.ctxAction)];
        closeContextMenu();
        if (item && !item.disabled && typeof item.onSelect === "function") {
          item.onSelect();
        }
      };
    });
  }

  function handleGlobalContextMenu(e) {
    const target = e.target;
    const tag = (target && target.tagName) ? target.tagName.toUpperCase() : "";
    const isEditable = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || Boolean(target && target.isContentEditable);
    const hasSelection = Boolean(window.getSelection && window.getSelection().toString().trim());
    if (isEditable || hasSelection) {
      closeContextMenu();
      return;
    }

    const spaceRow = target && typeof target.closest === "function" ? target.closest(".space-row[data-item-path]") : null;
    const largeRow = target && typeof target.closest === "function" ? target.closest('[data-ctx-type="large"]') : null;
    const dupRow = target && typeof target.closest === "function" ? target.closest('[data-ctx-type="dup"]') : null;

    let entryObj = null;
    let entryKind = "";
    let dupGroup = null;

    if (spaceRow && state.spaceData && Array.isArray(state.spaceData.top_entries)) {
      const idxAttr = spaceRow.getAttribute("data-space-idx");
      const p = spaceRow.getAttribute("data-item-path");
      entryObj =
        (idxAttr !== null ? state.spaceData.top_entries[Number(idxAttr)] : null) ||
        state.spaceData.top_entries.find((x) => x && x.path === p);
      entryKind = "space";
    } else if (largeRow && state.spaceData && Array.isArray(state.spaceData.large_files)) {
      const p = largeRow.getAttribute("data-ctx-path");
      entryObj = state.spaceData.large_files.find((x) => x && x.path === p);
      entryKind = "large";
    } else if (dupRow && state.dupData && Array.isArray(state.dupData.groups)) {
      const gid = dupRow.getAttribute("data-ctx-group-id");
      const p = dupRow.getAttribute("data-ctx-path");
      dupGroup = state.dupData.groups.find((g) => g && g.group_id === gid) || null;
      entryObj = dupGroup && Array.isArray(dupGroup.files) ? dupGroup.files.find((f) => f && f.path === p) : null;
      entryKind = "dup";
    }

    if (entryObj && entryObj.path) {
      e.preventDefault();
      const menuItems = [];
      if (entryKind === "space" && entryObj.is_dir) {
        menuItems.push({
          label: "深入分析此文件夹",
          icon: icons.layers,
          onSelect: () => runSpaceScan(entryObj.path),
        });
      } else {
        menuItems.push({
          label: "Quick Look 快速预览",
          icon: icons.eye,
          onSelect: () => quickLookByPath(entryObj.path),
        });
      }
      menuItems.push({
        label: "在访达中定位",
        icon: icons.folder,
        onSelect: () => revealByPath(entryObj.path),
      });
      menuItems.push({
        label: "复制完整路径",
        icon: icons.copy,
        onSelect: async () => {
          const ok = await copyPlainText(entryObj.path);
          showToast(ok ? "已复制完整路径" : entryObj.path);
        },
      });
      menuItems.push({ separator: true });
      menuItems.push({
        label: "加入永久排除列表",
        icon: icons.ban,
        onSelect: async () => {
          try {
            await api.addExclusion(entryObj.path, "右键上下文菜单快速加入排除");
            state.spaceSelected.delete(entryObj.path);
            state.dupSelected.delete(entryObj.path);
            document.querySelectorAll("[data-item-path], [data-ctx-path]").forEach((row) => {
              const p = row.getAttribute("data-item-path") || row.getAttribute("data-ctx-path") || "";
              if (p === entryObj.path) {
                row.querySelectorAll("input[type='checkbox']").forEach((cb) => {
                  cb.checked = false;
                });
                row.classList.remove("is-trash");
              }
            });
            if (state.view === "space") {
              if (state.spaceSubTab === "dup") {
                if (state.dupData) {
                  renderDuplicateTab();
                }
              } else {
                renderSpaceActionDock();
              }
            }
            showToast(`已将「${entryObj.name || entryObj.path}」加入永久排除`);
          } catch (err) {
            showToast((err && err.message) || "加入永久排除失败");
          }
        },
      });

      let trashDisabled = !entryObj.can_trash;
      let trashLabel = entryObj.can_trash ? "移入废纸篓" : "受安全规则保护（禁止删除）";
      if (entryKind === "dup" && dupGroup) {
        const uncheckedCount = (dupGroup.files || []).filter((f) => !state.dupSelected.has(f.path)).length;
        const isLastSurvivor = !state.dupSelected.has(entryObj.path) && uncheckedCount <= 1;
        if (isLastSurvivor) {
          trashDisabled = true;
          trashLabel = "每组至少保留 1 份（已锁定）";
        }
      }

      menuItems.push({
        label: trashLabel,
        icon: icons.trash,
        danger: !trashDisabled,
        disabled: trashDisabled,
        onSelect: () => {
          if (entryKind === "dup" && dupGroup && state.dupData) {
            const sz = Number(dupGroup.size_bytes) || 0;
            const groupLists = (state.dupData.groups || []).map((g) => (g.files || []).map((x) => x.path));
            confirmTrashItems(
              [{ name: entryObj.name || entryObj.path, path: entryObj.path, size_bytes: sz, size_human: formatSize(sz) }],
              async () => {
                const receipt = await api.trashPaths([entryObj.path], "manual_duplicate", groupLists);
                return async () => {
                  closeModal();
                  showCombinedReceipt([receipt], async () => runDuplicateScan(state.dupData.target_path));
                };
              }
            );
          } else {
            executeSpaceTrash([entryObj]);
          }
        },
      });

      openContextMenu(e.clientX, e.clientY, menuItems);
      return;
    }

    closeContextMenu();
    if (api.isDesktop()) {
      e.preventDefault();
    }
  }

  // ---------------------------------------------------------------------------
  // Global Raycast-style Command Palette (⌘K)
  // ---------------------------------------------------------------------------
  function buildCommandPaletteItems() {
    const items = [
      { id: "nav-overview", group: "导航", title: "前往：智能体检", aliases: "首页 体检 概览", hint: "⌘1", icon: icons.dashboard, action: () => switchView("overview") },
      { id: "nav-cleanup", group: "导航", title: "前往：垃圾清理", aliases: "垃圾与缓存 缓存 微信 飞书 开发者", hint: "⌘2", icon: icons.sparkles, action: () => switchView("cleanup") },
      { id: "nav-space", group: "导航", title: "前往：空间透视", aliases: "空间与重复 重复 旭日图 大文件", hint: "⌘3", icon: icons.layers, action: () => switchView("space") },
      { id: "nav-large", group: "导航", title: "前往：大文件速查", aliases: "空间透视 空间与重复", hint: "空间", icon: icons.layers, action: () => { state.spaceSubTab = "large"; switchView("space"); } },
      { id: "nav-dup", group: "导航", title: "前往：精准找重复文件", aliases: "空间与重复 重复图片 查重", hint: "空间", icon: icons.layers, action: () => { state.spaceSubTab = "dup"; switchView("space"); } },
      { id: "nav-apps", group: "导航", title: "前往：应用程序与卸载", aliases: "应用管理 卸载 架构", hint: "⌘4", icon: icons.archive, action: () => { state.appsSubTab = "uninstall"; switchView("leftovers"); } },
      { id: "nav-leftovers", group: "导航", title: "前往：已删软件残余", aliases: "应用管理 残余 残留", hint: "应用", icon: icons.archive, action: () => { state.appsSubTab = "leftovers"; switchView("leftovers"); } },
      { id: "nav-la", group: "导航", title: "前往：开机自启项体检", aliases: "应用管理 自启 后台", hint: "应用", icon: icons.settings, action: () => { state.appsSubTab = "launch_agents"; switchView("leftovers"); } },
      { id: "nav-network", group: "导航", title: "前往：网络诊断", aliases: "网络与代理 代理 端口 测速", hint: "⌘5", icon: icons.wifi, action: () => switchView("network") },

      { id: "act-smart", group: "执行扫描", title: "一键全面体检（智能体检）", hint: "操作", icon: icons.sparkleHero, action: () => { switchView("overview"); setTimeout(() => runSmartScan(), 40); } },
      { id: "act-cleanup", group: "执行扫描", title: "开始扫描垃圾清理", aliases: "扫描垃圾与缓存", hint: "操作", icon: icons.search, action: () => { switchView("cleanup"); setTimeout(() => runCleanupScan(), 40); } },
      { id: "act-space-home", group: "执行扫描", title: "分析主目录空间占比", hint: "操作", icon: icons.home, action: () => { state.spaceSubTab = "lens"; switchView("space"); setTimeout(() => runSpaceScan("~"), 40); } },
      { id: "act-space-pick", group: "执行扫描", title: "选择文件夹进行空间透视…", aliases: "打开文件夹 选取目录 空间分析", hint: "⌘O", icon: icons.folder, action: openFolderForSpaceScan },
      { id: "act-apps", group: "执行扫描", title: "扫描本机已安装应用（含芯片架构识别）", hint: "操作", icon: icons.search, action: () => { state.appsSubTab = "uninstall"; switchView("leftovers"); setTimeout(() => runAppsScan(), 40); } },
      { id: "act-la", group: "执行扫描", title: "检查开机自启项", hint: "操作", icon: icons.settings, action: () => { state.appsSubTab = "launch_agents"; switchView("leftovers"); setTimeout(() => runLaunchAgentsScan(), 40); } },
      { id: "act-net-diag", group: "执行扫描", title: "运行 3 秒四段式网络诊断", hint: "操作", icon: icons.wifi, action: () => { switchView("network"); setTimeout(() => runNetworkDiagnose(), 60); } },
      { id: "act-dns", group: "工具", title: "刷新系统 DNS 缓存", hint: "网络", icon: icons.refresh, action: async () => { try { const r = await api.flushDns(); showToast(r.message); } catch (err) { showToast(err.message); } } },
      { id: "act-diag-copy", group: "工具", title: "复制本机只读诊断摘要", hint: "剪贴板", icon: icons.copy, action: () => window.__klearCopyDiagSummary && window.__klearCopyDiagSummary() },

      { id: "mod-prefs", group: "窗口与弹窗", title: "打开偏好设置（外观、强调色与大文件阈值）", hint: "⌘,", icon: icons.settings, action: openPreferencesModal },
      { id: "mod-history", group: "窗口与弹窗", title: "打开清理回执记录与一键还原", hint: "历史", icon: icons.history, action: openHistoryModal },
      { id: "mod-trash", group: "窗口与弹窗", title: "透视废纸篓占用 Top 30", hint: "废纸篓", icon: icons.trashOpen, action: openTrashInspectorModal },
      { id: "mod-exclusions", group: "窗口与弹窗", title: "管理永久排除列表", hint: "安全", icon: icons.ban, action: openExclusionsModal },
      { id: "mod-hardware", group: "窗口与弹窗", title: "查看本机详细硬件与电池健康度", hint: "硬件", icon: icons.shield, action: openHardwareDetailsModal },
      { id: "mod-chat-cleaner", group: "工具", title: "打开聊天工具专清（微信/企业微信/飞书/钉钉/QQ/Telegram/Slack/Discord）", aliases: "微信 企业微信 飞书 钉钉 QQ Telegram Slack Discord 聊天 专清", hint: "专清", icon: icons.sparkles, action: () => { switchView("cleanup"); setTimeout(() => { if (state.view === "cleanup") openChatCleanerModal(); }, 40); } },

      { id: "theme-toggle", group: "外观与强调色", title: "切换浅色 / 暗色外观", hint: "外观", icon: icons.moon, action: () => window.__klearToggleTheme && window.__klearToggleTheme() },
      { id: "acc-blue", group: "外观与强调色", title: "切换强调色：经典蓝 (Blue)", hint: "主题", icon: icons.sparkles, action: () => saveAndApplyPreferences({ ...state.prefs, accent: "blue" }) },
      { id: "acc-green", group: "外观与强调色", title: "切换强调色：森屿绿 (Green)", hint: "主题", icon: icons.sparkles, action: () => saveAndApplyPreferences({ ...state.prefs, accent: "green" }) },
      { id: "acc-amber", group: "外观与强调色", title: "切换强调色：琥珀金 (Amber)", hint: "主题", icon: icons.sparkles, action: () => saveAndApplyPreferences({ ...state.prefs, accent: "amber" }) },
      { id: "acc-purple", group: "外观与强调色", title: "切换强调色：星云紫 (Purple)", hint: "主题", icon: icons.sparkles, action: () => saveAndApplyPreferences({ ...state.prefs, accent: "purple" }) },
      { id: "acc-graphite", group: "外观与强调色", title: "切换强调色：石墨灰 (Graphite)", hint: "主题", icon: icons.sparkles, action: () => saveAndApplyPreferences({ ...state.prefs, accent: "graphite" }) },
    ];

    const pins = Array.isArray(state.prefs.pinned_space_dirs) ? state.prefs.pinned_space_dirs : [];
    pins.forEach((pinPath, idx) => {
      const shortName = pinPath.split("/").filter(Boolean).pop() || pinPath;
      items.push({
        id: `pin-${idx}`,
        group: "钉选目录",
        title: `分析钉选目录：${shortName}`,
        subtitle: pinPath,
        hint: "目录",
        icon: icons.pin,
        action: () => { state.spaceSubTab = "lens"; switchView("space"); setTimeout(() => runSpaceScan(pinPath), 40); },
      });
    });

    if (state.appsData && Array.isArray(state.appsData.items)) {
      state.appsData.items.forEach((appItem) => {
        const label = appItem.display_name || appItem.name;
        items.push({
          id: `app-${appItem.id}`,
          group: "已缓存应用",
          title: label,
          subtitle: `${appItem.arch_label || "macOS 应用"} · ${appItem.total_size_human || ""}`,
          hint: appItem.is_protected ? "受保护" : "卸载详情",
          icon: icons.archive,
          action: () => {
            state.appsSubTab = "uninstall";
            switchView("leftovers");
            if (!appItem.is_protected) {
              setTimeout(() => openAppUninstallModal(appItem), 60);
            } else {
              state.appsSearch = label;
              setTimeout(() => renderUninstallTab(), 40);
            }
          },
        });
      });
    }

    return items;
  }

  function scoreCommandMatch(rawQuery, item) {
    const q = normSearch(rawQuery).trim();
    if (!q) return 1;
    const hay = normSearch(`${item.title || ""} ${item.aliases || ""} ${item.subtitle || ""} ${item.group || ""} ${item.hint || ""}`);
    if (normSearch(item.title).includes(q)) return 100;
    if (hay.includes(q)) return 60;
    // Ordered subsequence fuzzy match
    let qi = 0;
    for (let i = 0; i < hay.length && qi < q.length; i++) {
      if (hay[i] === q[qi]) qi += 1;
    }
    return qi === q.length ? 20 : 0;
  }

  function renderCommandPaletteList() {
    const listEl = document.getElementById("cmdk-list");
    if (!listEl) return;
    const allItems = buildCommandPaletteItems();
    const filtered = allItems
      .map((it, idx) => ({ it, score: scoreCommandMatch(state.cmdkQuery, it), idx }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.idx - b.idx)
      .slice(0, 30)
      .map((x) => x.it);

    state.cmdkFilteredItems = filtered;
    if (state.cmdkActiveIdx >= filtered.length) {
      state.cmdkActiveIdx = Math.max(0, filtered.length - 1);
    }

    if (!filtered.length) {
      listEl.innerHTML = `<div class="empty-state" style="padding:24px;">未找到与「${escapeHtml(state.cmdkQuery)}」匹配的命令或软件</div>`;
      return;
    }

    listEl.innerHTML = filtered
      .map((item, idx) => {
        const activeCls = idx === state.cmdkActiveIdx ? "is-active" : "";
        return `
          <button type="button" class="cmdk-item ${activeCls}" role="option" aria-selected="${idx === state.cmdkActiveIdx ? "true" : "false"}" data-cmdk-idx="${idx}">
            <span class="cmdk-item-icon">${item.icon || icons.command}</span>
            <div class="cmdk-item-copy">
              <div class="cmdk-item-title">${escapeHtml(item.title)}</div>
              ${item.subtitle ? `<div class="cmdk-item-sub mono">${escapeHtml(item.subtitle)}</div>` : ""}
            </div>
            <span class="cmdk-item-group">${escapeHtml(item.group)}</span>
            ${item.hint ? `<span class="cmdk-kbd">${escapeHtml(item.hint)}</span>` : ""}
          </button>
        `;
      })
      .join("");

    listEl.querySelectorAll("[data-cmdk-idx]").forEach((btn) => {
      btn.onmouseenter = () => {
        state.cmdkActiveIdx = Number(btn.dataset.cmdkIdx);
        listEl.querySelectorAll("[data-cmdk-idx]").forEach((el, elIdx) => {
          el.classList.toggle("is-active", elIdx === state.cmdkActiveIdx);
        });
      };
      btn.onclick = () => {
        state.cmdkActiveIdx = Number(btn.dataset.cmdkIdx);
        executeActiveCommandItem();
      };
    });
  }

  function moveCommandPaletteSelection(delta) {
    const len = state.cmdkFilteredItems.length;
    if (!len) return;
    state.cmdkActiveIdx = (state.cmdkActiveIdx + delta + len) % len;
    const listEl = document.getElementById("cmdk-list");
    if (!listEl) return;
    const rows = [...listEl.querySelectorAll("[data-cmdk-idx]")];
    rows.forEach((el, idx) => {
      const isAct = idx === state.cmdkActiveIdx;
      el.classList.toggle("is-active", isAct);
      el.setAttribute("aria-selected", isAct ? "true" : "false");
      if (isAct && typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ block: "nearest" });
      }
    });
  }

  function executeActiveCommandItem() {
    const item = state.cmdkFilteredItems[state.cmdkActiveIdx];
    closeCommandPalette();
    const modalOpen = !document.getElementById("modal-backdrop").classList.contains("hidden");
    if (modalOpen && item && item.group !== "窗口与弹窗") {
      closeModal();
    }
    if (item && typeof item.action === "function") {
      item.action();
    }
  }

  function openCommandPalette() {
    const bd = document.getElementById("cmdk-backdrop");
    const input = document.getElementById("cmdk-input");
    if (!bd || !input) return;
    closeContextMenu();
    lastFocusedBeforeCmdk = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    state.cmdkOpen = true;
    state.cmdkQuery = "";
    state.cmdkActiveIdx = 0;
    input.value = "";
    bd.classList.remove("hidden");
    renderCommandPaletteList();
    setTimeout(() => {
      if (state.cmdkOpen) input.focus();
    }, 10);
  }

  function closeCommandPalette() {
    const bd = document.getElementById("cmdk-backdrop");
    if (!bd) return;
    state.cmdkOpen = false;
    bd.classList.add("hidden");
    if (lastFocusedBeforeCmdk && typeof lastFocusedBeforeCmdk.focus === "function") {
      try {
        lastFocusedBeforeCmdk.focus();
      } catch {}
    }
    lastFocusedBeforeCmdk = null;
  }

  function toggleCommandPalette() {
    if (state.cmdkOpen) closeCommandPalette();
    else openCommandPalette();
  }

  function initCommandPaletteEvents() {
    const bd = document.getElementById("cmdk-backdrop");
    const input = document.getElementById("cmdk-input");
    if (bd) {
      bd.addEventListener("click", (ev) => {
        if (ev.target === bd) closeCommandPalette();
      });
    }
    if (input) {
      let composing = false;
      input.addEventListener("compositionstart", () => {
        composing = true;
      });
      input.addEventListener("compositionend", () => {
        composing = false;
        state.cmdkQuery = input.value;
        state.cmdkActiveIdx = 0;
        renderCommandPaletteList();
      });
      input.addEventListener("input", () => {
        if (composing) return;
        state.cmdkQuery = input.value;
        state.cmdkActiveIdx = 0;
        renderCommandPaletteList();
      });
    }
  }

  document.addEventListener("DOMContentLoaded", init);
})();
