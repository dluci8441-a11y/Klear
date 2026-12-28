/* Safe Developer Project Build Artifacts Cleaner modal (node_modules, .venv, target, .next, Pods). */
import { api, icons, state } from "./state.js";
import {
  escapeHtml,
  openModal,
  closeModal,
  showToast,
  formatSize,
  formatPathBreadcrumb,
  formatFriendlyTime,
  bindShiftRangeSelect,
  invalidateAfterDataMutation,
  startModalProgressPoll,
} from "./ui.js";
import { confirmTrashItems, revealByPath, showCombinedReceipt } from "./actions.js";
import { tr, localizeDynamicText } from "./i18n.js";

const DEV_TYPE_LABELS = {
  node_modules: ["Node.js (node_modules)", "Node.js (node_modules)"],
  ".venv": ["Python (.venv)", "Python (.venv)"],
  venv: ["Python (venv)", "Python (venv)"],
  target: ["Rust / Maven (target)", "Rust / Maven (target)"],
  ".next": ["Next.js (.next)", "Next.js (.next)"],
  ".nuxt": ["Nuxt (.nuxt)", "Nuxt (.nuxt)"],
  ".turbo": ["Turborepo (.turbo)", "Turborepo (.turbo)"],
  Pods: ["CocoaPods (Pods)", "CocoaPods (Pods)"],
  ".dart_tool": ["Flutter / Dart (.dart_tool)", "Flutter / Dart (.dart_tool)"],
  ".svelte-kit": ["SvelteKit (.svelte-kit)", "SvelteKit (.svelte-kit)"],
  ".parcel-cache": ["Parcel (.parcel-cache)", "Parcel (.parcel-cache)"],
};

function _minDaysForFilter(filterKey) {
  if (filterKey === "90d") return 90;
  if (filterKey === "30d") return 30;
  return 0;
}

export async function loadDevArtifactsAsync(targetPath = null) {
  if (state.devScanController) {
    const prevId = state.devScanId;
    try {
      state.devScanController.abort();
    } catch {}
    if (prevId && typeof api.cancelScan === "function") {
      api.cancelScan(prevId);
    }
  }
  const seq = (state.devScanSeq || 0) + 1;
  state.devScanSeq = seq;
  const scanId = `dev_${seq}`;
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  state.devScanController = controller;
  state.devScanId = scanId;
  state.devArtifactsLoading = true;
  state.devArtifactsError = null;
  const scanRoot = targetPath || state.devArtifactsPath || "~";
  state.devArtifactsPath = scanRoot;
  renderDevArtifactsModalContent();

  const stopPoll = startModalProgressPoll(
    scanId,
    "dev-scan-live-status",
    controller ? controller.signal : undefined,
    () => Boolean(state.devModalOpen && state.devScanId === scanId && state.devArtifactsLoading)
  );
  try {
    const res = await api.scanDevArtifacts(scanRoot, 0, controller ? controller.signal : undefined, scanId);
    if (state.devScanSeq !== seq) return;
    state.devScanController = null;
    state.devScanId = null;
    state.devArtifactsLoading = false;
    state.devArtifactsData = res;
    state.devArtifactsSelected.clear();
    if (state.devModalOpen) {
      renderDevArtifactsModalContent();
    }
  } catch (err) {
    if (state.devScanSeq !== seq) return;
    state.devScanController = null;
    state.devScanId = null;
    state.devArtifactsLoading = false;
    if (err && err.isAbort) return;
    state.devArtifactsError = (err && err.message) || tr("未能扫描开发者工程构建目录", "Failed to scan project build artifacts");
    if (state.devModalOpen) {
      renderDevArtifactsModalContent();
    }
  } finally {
    stopPoll();
  }
}

export function renderDevArtifactsModalContent(restoreScrollTop = null) {
  if (!state.devModalOpen) return;
  const modalBody = document.getElementById("modal-body");
  const modalFooter = document.getElementById("modal-footer");
  if (!modalBody || !modalFooter) return;

  const data = state.devArtifactsData;
  const allItems = data && Array.isArray(data.items) ? data.items : [];
  const minDays = _minDaysForFilter(state.devArtifactsAgeFilter);

  const ageFiltered = allItems.filter((it) => Number(it.modified_days_ago || 0) >= minDays);
  const typeCounts = {};
  ageFiltered.forEach((it) => {
    typeCounts[it.artifact_type] = (typeCounts[it.artifact_type] || 0) + 1;
  });
  if (state.devArtifactsTypeFilter !== "all" && !(typeCounts[state.devArtifactsTypeFilter] > 0)) {
    state.devArtifactsTypeFilter = "all";
  }

  const visibleItems =
    state.devArtifactsTypeFilter === "all"
      ? ageFiltered
      : ageFiltered.filter((it) => it.artifact_type === state.devArtifactsTypeFilter);

  const typePillsHtml = [
    `<button type="button" class="chat-app-pill ${state.devArtifactsTypeFilter === "all" ? "active" : ""}" data-dev-type="all">${tr(`全部 (${ageFiltered.length})`, `All (${ageFiltered.length})`)}</button>`,
    ...Object.entries(DEV_TYPE_LABELS)
      .filter(([key]) => (typeCounts[key] || 0) > 0)
      .map(([key, [zh, en]]) => {
        const isAct = state.devArtifactsTypeFilter === key;
        return `<button type="button" class="chat-app-pill ${isAct ? "active" : ""}" data-dev-type="${escapeHtml(key)}">${escapeHtml(tr(zh, en))} (${typeCounts[key]})</button>`;
      }),
  ].join("");

  const agePillsHtml = [
    ["all", tr("不限时间", "Any Age")],
    ["30d", tr("30 天未改", "Idle 30d+")],
    ["90d", tr("90 天未改", "Idle 90d+")],
  ]
    .map(
      ([k, lbl]) =>
        `<button type="button" class="chat-app-pill ${state.devArtifactsAgeFilter === k ? "active" : ""}" data-dev-age="${k}">${lbl}</button>`
    )
    .join("");

  const rootLabel = formatPathBreadcrumb(state.devArtifactsPath || "~");
  const pickDirBtnHtml = api.isDesktop()
    ? `<button type="button" class="btn btn-sm" id="btn-dev-pick-dir">${icons.folderOpen} ${tr("选择目录…", "Folder…")}</button>`
    : "";

  const listHtml = state.devArtifactsLoading
    ? `<div class="card empty-state" style="padding:28px; display:flex; flex-direction:column; align-items:center; gap:10px;">
         <div><span class="btn-spinner"></span> <span id="dev-scan-live-status">${tr("正在识别已声明工程清单的构建缓存（node_modules / .venv / target / .next / Pods）…", "Scanning project build artifacts (node_modules / .venv / target / .next / Pods)…")}</span></div>
         <button type="button" class="btn btn-sm" id="btn-dev-stop-scan">${icons.stop} ${tr("停止扫描", "Stop Scan")}</button>
       </div>`
    : state.devArtifactsError
      ? `<div class="banner banner-danger">${escapeHtml(state.devArtifactsError)}</div>`
      : !data
        ? `<div class="card empty-state">${tr("准备开始扫描…", "Ready to scan…")}</div>`
        : visibleItems.length
          ? `<div class="item-list">
              ${visibleItems
                .map((it, idx) => {
                  const checked = !it.is_blocked && state.devArtifactsSelected.has(it.path);
                  const ageText = tr(`${Math.round(it.modified_days_ago || 0)} 天未改`, `${Math.round(it.modified_days_ago || 0)}d idle`);
                  const leftCtrl = it.is_blocked
                    ? `<span class="space-lock-cell" title="${escapeHtml(localizeDynamicText(it.block_reason || "") || tr("受保护", "Protected"))}" aria-label="${tr("受保护", "Protected")}">${icons.lock}</span>`
                    : `<input type="checkbox" class="dev-art-cb" data-devidx="${idx}" ${checked ? "checked" : ""} aria-label="${tr("选择", "Select")} ${escapeHtml(it.project_name)}/${escapeHtml(it.artifact_type)}" />`;
                  return `
                    <div class="scan-row dev-artifact-row ${it.is_blocked ? "blocked" : ""}" data-item-path="${escapeHtml(it.path)}">
                      <div class="scan-left">
                        ${leftCtrl}
                        <div style="min-width:0; flex:1;">
                          <div class="scan-title-line">
                            <strong>${escapeHtml(it.project_name)} / ${escapeHtml(it.artifact_type)}</strong>
                            <span class="badge badge-muted">${escapeHtml(it.manifest_file)}</span>
                            <span class="badge ${it.modified_days_ago >= 30 ? "badge-yellow" : "badge-muted"} tabular">${escapeHtml(ageText)}</span>
                          </div>
                          <div class="path-crumb" title="${escapeHtml(it.path)}">${escapeHtml(formatPathBreadcrumb(it.path))} · ${tr("重建命令：", "Rebuild: ")}<span class="mono">${escapeHtml(it.rebuild_hint)}</span> · ${escapeHtml(formatFriendlyTime(it.mtime_iso))}</div>
                        </div>
                      </div>
                      <div class="scan-right">
                        <div class="size-tag">${escapeHtml(it.size_human)}</div>
                        <div class="row-actions">
                          <button type="button" class="icon-action-btn" data-dev-reveal="${idx}" title="${tr("在访达中定位", "Reveal in Finder")}">${icons.folder} <span>${tr("定位", "Reveal")}</span></button>
                        </div>
                      </div>
                    </div>
                  `;
                })
                .join("")}
            </div>`
          : `<div class="card empty-state" style="padding:26px;">${
              allItems.length
                ? tr("当前年龄或类型筛选下没有匹配的构建目录，可切换「不限时间」查看全部项目。", "No artifacts match the active age/type filter. Try switching to Any Age.")
                : tr(`在「${escapeHtml(rootLabel)}」下未发现大于 1 MB 的闲置工程构建目录。`, `No project build artifacts over 1 MB found under "${escapeHtml(rootLabel)}".`)
            }</div>`;

  modalBody.innerHTML = `
    <div class="chat-modal-top">
      <div class="dev-modal-toolbar">
        <div class="chat-tier-pills">${agePillsHtml}</div>
        <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
          <span class="badge badge-muted tabular" title="${escapeHtml(state.devArtifactsPath || "~")}">${escapeHtml(rootLabel)}</span>
          ${pickDirBtnHtml}
          <button type="button" class="btn btn-sm" id="btn-dev-refresh" ${state.devArtifactsLoading ? "disabled" : ""}>${icons.refresh} ${tr("重新扫描", "Rescan")}</button>
        </div>
      </div>
      ${ageFiltered.length ? `<div class="chat-app-pills" style="margin-top:8px;">${typePillsHtml}</div>` : ""}
      <div class="chat-tip-banner">
        <span>🛡️</span>
        <span>${tr("仅匹配同目录含 package.json / pyproject.toml / Cargo.toml / Podfile 的可重建依赖与构建产物；绝不触碰 .git 或源码目录，清理仅移入废纸篓。", "Only matches verified rebuildable directories alongside manifests (package.json, pyproject.toml, Cargo.toml, Podfile). Source files & .git remain strictly untouched.")}</span>
      </div>
    </div>
    <div class="chat-modal-scroll">${listHtml}</div>
  `;

  const updateDevFooterOnly = () => {
    const selectedItems = allItems.filter((it) => state.devArtifactsSelected.has(it.path) && !it.is_blocked);
    const selBytes = selectedItems.reduce((s, it) => s + (Number(it.size_bytes) || 0), 0);
    const selectableVisible = visibleItems.filter((it) => !it.is_blocked);
    modalFooter.innerHTML = `
      <div class="muted tabular" style="margin-right:auto;">
        ${tr(`已选 <strong>${selectedItems.length}</strong> 项 · 预计移入废纸篓 <strong>${formatSize(selBytes)}</strong>`, `Selected <strong>${selectedItems.length}</strong> items · Trash <strong>${formatSize(selBytes)}</strong>`)}
      </div>
      <div style="display:flex; gap:8px; flex-wrap:wrap;">
        <button type="button" class="btn btn-sm" id="btn-dev-select-visible" ${!selectableVisible.length || state.devArtifactsLoading ? "disabled" : ""}>${tr(`勾选当前 (${selectableVisible.length})`, `Select Visible (${selectableVisible.length})`)}</button>
        <button type="button" class="btn btn-sm" id="btn-dev-clear" ${!selectedItems.length || state.devArtifactsLoading ? "disabled" : ""}>${tr("清空选择", "Clear")}</button>
        <button type="button" class="btn btn-danger btn-sm" id="btn-dev-trash" ${!selectedItems.length || state.devArtifactsLoading ? "disabled" : ""}>${icons.trash} ${tr(`移入废纸篓 (${selectedItems.length})`, `Move to Trash (${selectedItems.length})`)}</button>
      </div>
    `;
    const selVisBtn = document.getElementById("btn-dev-select-visible");
    if (selVisBtn) {
      selVisBtn.onclick = () => {
        selectableVisible.forEach((it) => state.devArtifactsSelected.add(it.path));
        modalBody.querySelectorAll(".dev-art-cb").forEach((cb) => {
          cb.checked = true;
        });
        updateDevFooterOnly();
      };
    }
    const clearBtn = document.getElementById("btn-dev-clear");
    if (clearBtn) {
      clearBtn.onclick = () => {
        state.devArtifactsSelected.clear();
        modalBody.querySelectorAll(".dev-art-cb").forEach((cb) => {
          cb.checked = false;
        });
        updateDevFooterOnly();
      };
    }
    const trashBtn = document.getElementById("btn-dev-trash");
    if (trashBtn) {
      trashBtn.onclick = () => {
        const scrollerEl = modalBody.querySelector(".chat-modal-scroll");
        const savedScroll = scrollerEl ? scrollerEl.scrollTop : 0;
        confirmTrashItems(
          selectedItems.map((it) => ({
            name: `${it.project_name}/${it.artifact_type}`,
            path: it.path,
            size_bytes: it.size_bytes,
            size_human: it.size_human,
          })),
          async () => {
            const receipt = await api.trashPaths(
              selectedItems.map((it) => it.path),
              "dev_artifact_cleanup"
            );
            return async () => {
              closeModal({ skipRestoreParent: true });
              invalidateAfterDataMutation({ invalidateSpace: true, invalidateOverview: true, invalidateDevArtifacts: true });
              state.devArtifactsData = null;
              state.devArtifactsSelected.clear();
              showCombinedReceipt([receipt], () => {
                openDevArtifactsModal();
              });
            };
          },
          { restoreParent: () => openDevArtifactsModal() || void savedScroll }
        );
      };
    }
  };

  updateDevFooterOnly();

  const refreshBtn = document.getElementById("btn-dev-refresh");
  if (refreshBtn) {
    refreshBtn.onclick = () => loadDevArtifactsAsync(state.devArtifactsPath || "~");
  }
  const pickBtn = document.getElementById("btn-dev-pick-dir");
  if (pickBtn) {
    pickBtn.onclick = async () => {
      const chosen = await api.selectFolder(state.devArtifactsPath || "~");
      if (chosen) loadDevArtifactsAsync(chosen);
    };
  }
  modalBody.querySelectorAll("[data-dev-age]").forEach((btn) => {
    btn.onclick = () => {
      state.devArtifactsAgeFilter = btn.dataset.devAge || "all";
      renderDevArtifactsModalContent(0);
    };
  });
  modalBody.querySelectorAll("[data-dev-type]").forEach((btn) => {
    btn.onclick = () => {
      state.devArtifactsTypeFilter = btn.dataset.devType || "all";
      renderDevArtifactsModalContent(0);
    };
  });
  modalBody.querySelectorAll("[data-dev-reveal]").forEach((btn) => {
    btn.onclick = () => {
      const item = visibleItems[Number(btn.dataset.devReveal)];
      if (item) revealByPath(item.path);
    };
  });
  modalBody.querySelectorAll(".dev-art-cb").forEach((cb) => {
    cb.onchange = () => {
      const item = visibleItems[Number(cb.dataset.devidx)];
      if (!item || item.is_blocked) return;
      if (cb.checked) state.devArtifactsSelected.add(item.path);
      else state.devArtifactsSelected.delete(item.path);
      updateDevFooterOnly();
    };
  });
  bindShiftRangeSelect(modalBody, ".dev-art-cb", (box, _k, targetChecked) => {
    const item = visibleItems[Number(box.dataset.devidx)];
    if (!item || item.is_blocked) return false;
    if (targetChecked) state.devArtifactsSelected.add(item.path);
    else state.devArtifactsSelected.delete(item.path);
    updateDevFooterOnly();
    return true;
  });

  if (restoreScrollTop !== null && Number.isFinite(restoreScrollTop)) {
    const scroller = modalBody.querySelector(".chat-modal-scroll");
    if (scroller) scroller.scrollTop = restoreScrollTop;
  }

  const stopDevBtn = document.getElementById("btn-dev-stop-scan");
  if (stopDevBtn) {
    stopDevBtn.onclick = () => {
      const sid = state.devScanId;
      if (state.devScanController) {
        try {
          state.devScanController.abort();
        } catch {}
      }
      state.devScanController = null;
      state.devScanId = null;
      state.devArtifactsLoading = false;
      if (sid && typeof api.cancelScan === "function") {
        api.cancelScan(sid);
      }
      renderDevArtifactsModalContent();
      showToast(tr("已停止当前扫描", "Scan stopped"));
    };
  }
}

export function openDevArtifactsModal() {
  state.devModalOpen = true;
  openModal(tr("项目构建专清", "Developer Project Artifacts"), "", "", "modal-dev-artifacts", {
    onClose: () => {
      state.devModalOpen = false;
      if (state.devScanController) {
        const sid = state.devScanId;
        try {
          state.devScanController.abort();
        } catch {}
        state.devScanController = null;
        state.devScanId = null;
        state.devArtifactsLoading = false;
        if (sid && typeof api.cancelScan === "function") {
          api.cancelScan(sid);
        }
      }
    },
  });
  renderDevArtifactsModalContent(0);
  if (!state.devArtifactsData && !state.devArtifactsLoading && !state.devArtifactsError) {
    loadDevArtifactsAsync(state.devArtifactsPath || "~");
  }
}
