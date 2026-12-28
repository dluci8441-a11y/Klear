/* Junk & Cache Cleanup view and 8-app Chat Cleaner modal. */
import { api, icons, state, PAGE_SIZE_ITEMS, normSearch } from "./state.js";
import {
  escapeHtml,
  copyPlainText,
  openModal,
  closeModal,
  showToast,
  formatSize,
  formatPathBreadcrumb,
  joinExplain,
  beginScanToken,
  isCurrentScan,
  finishScanToken,
  cancelActiveScan,
  renderActionDock,
  renderFdaBanner,
  renderImmersiveStageHtml,
  bindStageParallax,
  renderScanningOrb,
  bindDebouncedSearch,
  animateRemovedRows,
  applyRestoredRowHighlight,
  handleGracefulQuit,
  bindShiftRangeSelect,
  enhanceSearchClearButton,
} from "./ui.js";
import { tr, localizeDynamicText, getViewMeta } from "./i18n.js";
import { confirmTrashItems, excludeByPath, revealByPath, showCombinedReceipt, openImageLightbox } from "./actions.js";
import { openDevArtifactsModal } from "./dev_artifacts.js";
import { openAIModelsModal } from "./ai_models.js";

export function renderChatCleanerModalContent(restoreScrollTop = null) {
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
      <div class="chat-app-pills" role="tablist" aria-label="${tr("已安装聊天工具", "Installed Chat Apps")}">
        <button type="button" class="chat-app-pill ${state.chatActiveApp === "all" ? "active" : ""}" data-chat-app-filter="all">
          <span>${tr(`全部已安装 (${installedApps.length})`, `All Installed (${installedApps.length})`)}</span>
        </button>
        ${installedApps
          .map((app) => {
            const isAct = state.chatActiveApp === app.app_id;
            const statSuffix = app.is_running
              ? tr(" · 运行中", " · Running")
              : app.reclaimable_bytes > 0
                ? ` · ${escapeHtml(app.reclaimable_human)}`
                : "";
            return `
              <button type="button" class="chat-app-pill ${isAct ? "active" : ""}" data-chat-app-filter="${escapeHtml(app.app_id)}">
                ${app.is_running ? `<span class="status-dot dot-red"></span>` : ""}
                <span>${escapeHtml(localizeDynamicText(app.app_name))}${statSuffix}</span>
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
              <strong>${escapeHtml(localizeDynamicText(app.app_name))}</strong>
              <span class="badge badge-muted tabular">${tr(`共占 ${escapeHtml(app.total_human)}`, `Total ${escapeHtml(app.total_human)}`)}</span>
              ${app.is_estimated ? `<span class="badge badge-muted">${tr("估算值", "Est.")}</span>` : ""}
              ${
                app.is_running
                  ? `<span class="badge badge-red"><span class="status-dot dot-red"></span> ${tr("运行中 · 请先退出后清理", "Running · Quit first")}</span>${
                      app.can_graceful_quit
                        ? `<button class="btn btn-sm" data-quit-app-chat="1" data-quit-bid="${escapeHtml(app.bundle_id || "")}" data-quit-name="${escapeHtml(app.running_app || app.app_name)}">${tr("优雅退出并刷新", "Quit & Refresh")}</button>`
                        : ""
                    }`
                  : `<span class="badge badge-green">${tr("已就绪 · 核心库已锁定", "Ready · DB Locked")}</span>`
              }
            </div>
            ${
              app.needs_fda
                ? `<button class="btn btn-sm btn-primary" data-chat-open-fda="1">${tr("前往授权查看", "Grant Access")}</button>`
                : `<span class="muted tabular">${tr(`可放心省下 ${escapeHtml(app.reclaimable_human)}`, `Reclaimable ${escapeHtml(app.reclaimable_human)}`)}</span>`
            }
          </div>
          <div class="chat-bar-track" aria-hidden="true">
            ${pctTemp > 0 ? `<div class="chat-bar-seg" style="width:${pctTemp}%; background:var(--accent);" title="${tr("纯临时缓存与日志", "Temp Caches & Logs")}"></div>` : ""}
            ${pctMedia > 0 ? `<div class="chat-bar-seg" style="width:${pctMedia}%; background:var(--yellow-dot);" title="${tr("30 天前大文件与视频", "Media & Files > 30d")}"></div>` : ""}
            ${pctCore > 0 ? `<div class="chat-bar-seg" style="width:${pctCore}%; background:var(--green-dot);" title="${tr("受保护核心聊天记录与账号配置", "Locked Chat Databases & Logins")}"></div>` : ""}
          </div>
          <div class="chat-bar-legend tabular">
            <span><span class="legend-dot" style="background:var(--accent);"></span>${tr("临时缓存/日志", "Caches & Logs")} ${escapeHtml(app.temp_cache_human)}</span>
            <span><span class="legend-dot" style="background:var(--yellow-dot);"></span>${tr("30天前媒体", "Media > 30d")} ${escapeHtml(app.old_media_human)}</span>
            <span><span class="legend-dot" style="background:var(--green-dot);"></span>${tr("核心聊天库(锁定)", "Chat DB (Locked)")} ${escapeHtml(app.protected_core_human)}</span>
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
            <strong>${tr(`已检测到 ${installedApps.length} 款聊天工具`, `Detected ${installedApps.length} Chat Apps`)}</strong>
            <span class="badge badge-muted tabular">${tr(`总计占用 ${formatSize(aggTotal)}`, `Total ${formatSize(aggTotal)}`)}</span>
            ${
              runningApps.length
                ? runningApps
                    .map((ra) =>
                      ra.can_graceful_quit
                        ? `<button class="btn btn-sm" data-quit-app-chat="1" data-quit-bid="${escapeHtml(ra.bundle_id || "")}" data-quit-name="${escapeHtml(ra.running_app || ra.app_name)}">${tr(`退出${escapeHtml(ra.app_name)}`, `Quit ${escapeHtml(localizeDynamicText(ra.app_name))}`)}</button>`
                        : `<span class="badge badge-red"><span class="status-dot dot-red"></span>${escapeHtml(localizeDynamicText(ra.app_name))} ${tr("运行中", "Running")}</span>`
                    )
                    .join("")
                : `<span class="badge badge-green">${tr("全部已就绪 · 核心库已锁定", "All Ready · DBs Locked")}</span>`
            }
          </div>
          ${
            needsFdaAny
              ? `<button class="btn btn-sm btn-primary" data-chat-open-fda="1">${tr("部分需完全磁盘权限", "Some Need Full Disk Access")}</button>`
              : `<span class="muted tabular">${tr(`当前可安全省下 ${formatSize(aggReclaim)}`, `Reclaimable ${formatSize(aggReclaim)}`)}</span>`
          }
        </div>
        <div class="chat-bar-track" aria-hidden="true">
          ${pctTemp > 0 ? `<div class="chat-bar-seg" style="width:${pctTemp}%; background:var(--accent);" title="${tr("纯临时缓存与日志", "Temp Caches & Logs")}"></div>` : ""}
          ${pctMedia > 0 ? `<div class="chat-bar-seg" style="width:${pctMedia}%; background:var(--yellow-dot);" title="${tr("30 天前大文件与视频", "Media & Files > 30d")}"></div>` : ""}
          ${pctCore > 0 ? `<div class="chat-bar-seg" style="width:${pctCore}%; background:var(--green-dot);" title="${tr("受保护核心聊天记录与账号配置", "Locked Chat Databases & Logins")}"></div>` : ""}
        </div>
        <div class="chat-bar-legend tabular">
          <span><span class="legend-dot" style="background:var(--accent);"></span>${tr("临时缓存/日志", "Caches & Logs")} ${formatSize(aggTemp)}</span>
          <span><span class="legend-dot" style="background:var(--yellow-dot);"></span>${tr("30天前媒体", "Media > 30d")} ${formatSize(aggMedia)}</span>
          <span><span class="legend-dot" style="background:var(--green-dot);"></span>${tr("核心聊天库(锁定)", "Chat DB (Locked)")} ${formatSize(aggProtected)}</span>
        </div>
      </div>
    `;
  };

  const panelsHtml = renderSummaryPanel();

  const itemsHtml = state.chatLoading
    ? `<div class="card empty-state" style="padding:26px;"><span class="btn-spinner"></span> ${tr("正在安全统计聊天工具空间分布（聊天记录数据库绝对锁定）…", "Measuring chat app footprints safely (chat databases strictly locked)…")}</div>`
    : state.chatError && !chat
      ? `<div class="card empty-state" style="padding:24px; display:flex; flex-direction:column; align-items:center; gap:10px;">
           <div>${escapeHtml(state.chatError)}</div>
           <div style="display:flex; gap:8px;">
             <button class="btn btn-sm" id="btn-chat-modal-retry">${icons.refresh} ${tr("重试", "Retry")}</button>
             <button class="btn btn-sm btn-primary" data-chat-open-fda="1">${tr("前往授权", "Grant Access")}</button>
           </div>
         </div>`
      : !installedApps.length
        ? `<div class="card empty-state" style="padding:26px; display:flex; flex-direction:column; align-items:center; gap:8px;">
             <div style="font-weight:600;">${tr("未检测到已安装支持的聊天工具", "No supported chat apps detected")}</div>
             <div class="muted" style="font-size:12.5px;">${tr("支持：", "Supported: ")}${escapeHtml(supportedList.map((s) => localizeDynamicText(s.app_name)).join(tr("、", ", ")))}</div>
           </div>`
        : filteredItems.length
          ? filteredItems
              .map((item, cidx) => {
                const checked = state.chatSelected.has(item.path) && !item.is_blocked;
                const badgeHtml =
                  item.tier === "temp_cache"
                    ? `<span class="badge badge-muted"><span class="status-dot dot-green"></span> ${tr("纯缓存/日志 · 放心", "Caches & Logs · Safe")}</span>`
                    : `<span class="badge badge-muted"><span class="status-dot dot-yellow"></span> ${tr("30 天前媒体 · 默认不选", "Media > 30d · Review")}</span>`;
                return `
                  <div class="scan-row ${item.is_blocked ? "blocked" : ""}" data-item-path="${escapeHtml(item.path)}">
                    <div class="scan-left">
                      <input type="checkbox" class="chat-cb" data-chatidx="${cidx}" ${checked ? "checked" : ""} ${
                  item.is_blocked ? "disabled" : ""
                } />
                      <div style="min-width:0; flex:1;">
                        <div class="scan-title-line">
                          <span class="badge badge-blue">${escapeHtml(localizeDynamicText(item.app_name))}</span>
                          <span>${escapeHtml(localizeDynamicText(item.name))}</span>
                          ${badgeHtml}
                        </div>
                        <div class="path-crumb" title="${escapeHtml(item.path)}">${escapeHtml(formatPathBreadcrumb(item.path))}</div>
                        <div class="scan-explain">${escapeHtml(joinExplain(localizeDynamicText(item.what_is_it), localizeDynamicText(item.after_delete)))}</div>
                        ${
                          item.block_reason
                            ? `<div class="scan-explain" style="color:var(--red);">${tr("已自动锁定：", "Locked: ")}${escapeHtml(localizeDynamicText(item.block_reason))}</div>`
                            : ""
                        }
                      </div>
                    </div>
                    <div class="scan-right">
                      <div class="size-tag">${item.size_human}</div>
                      <div class="row-actions">
                        ${
                          item.is_image
                            ? `<button class="icon-action-btn" data-chat-preview="${cidx}" title="${tr("预览图片", "Preview Image")}">${icons.eye} <span>${tr("预览", "Preview")}</span></button>`
                            : ""
                        }
                        <button class="icon-action-btn" data-chat-reveal="${cidx}" title="${tr("在访达中定位", "Reveal in Finder")}">${icons.folder} <span>${tr("定位", "Reveal")}</span></button>
                      </div>
                    </div>
                  </div>
                `;
              })
              .join("")
          : `<div class="card empty-state" style="padding:22px;">${tr("当前筛选条件下暂未发现可安全清理的聊天临时缓存或超期大文件。", "No cleanable chat caches or aged media under this filter.")}</div>`;

  const tierToolbarHtml = installedApps.length
    ? `
      <div class="chat-filter-toolbar">
        <div class="chat-tier-pills">
          <button type="button" class="chat-app-pill ${state.chatTierFilter === "all" ? "active" : ""}" data-chat-tier-filter="all">${tr("全部类型", "All Types")}</button>
          <button type="button" class="chat-app-pill ${state.chatTierFilter === "temp_cache" ? "active" : ""}" data-chat-tier-filter="temp_cache">${tr("纯缓存与日志", "Caches & Logs")}</button>
          <button type="button" class="chat-app-pill ${state.chatTierFilter === "old_media" ? "active" : ""}" data-chat-tier-filter="old_media">${tr("30 天前媒体", "Media > 30d")}</button>
        </div>
        <button class="btn btn-sm" id="btn-chat-modal-refresh" ${state.chatLoading ? "disabled" : ""}>${icons.refresh} ${tr("重新统计", "Rescan")}</button>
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
          <span>${escapeHtml((chat && chat.tip ? localizeDynamicText(chat.tip) : "") || tr("铁律锁定聊天记录数据库与账号登录文件；APFS 共享块文件实际释放空间可能略有浮动", "Chat databases & login sessions are strictly locked; reclaimed APFS clones may vary slightly"))}</span>
        </div>
        ${!installedApps.length ? `<button class="btn btn-sm" id="btn-chat-modal-refresh" ${state.chatLoading ? "disabled" : ""}>${icons.refresh} ${tr("重新统计", "Rescan")}</button>` : ""}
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
        ${tr(`已选专清 <strong>${selectedItems.length}</strong> 项 · 预计移入废纸篓 <strong>${formatSize(selBytes)}</strong>`, `Selected <strong>${selectedItems.length}</strong> items · Trash <strong>${formatSize(selBytes)}</strong>`)}
      </div>
      <div style="display:flex; gap:8px; flex-wrap:wrap;">
        <button class="btn btn-sm" id="btn-chat-select-temp" ${!selectableTemp.length || state.chatLoading ? "disabled" : ""}>${tr("仅选纯缓存与日志", "Select Caches Only")}</button>
        <button class="btn btn-sm" id="btn-chat-clear" ${!allChatItems.length || state.chatLoading ? "disabled" : ""}>${tr("清空勾选", "Clear")}</button>
        <button class="btn btn-danger btn-sm" id="btn-chat-trash" ${
          selectedItems.length === 0 || state.chatLoading ? "disabled" : ""
        }>${icons.trash} ${tr(`安全移入废纸篓 (${selectedItems.length})`, `Move to Trash (${selectedItems.length})`)}</button>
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
        .then(() => showToast(tr("请前往系统设置授予完全磁盘访问权限", "Grant Full Disk Access in System Settings")))
        .catch(() => showToast(tr("未能打开系统设置", "Could not open System Settings")));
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

export function openChatCleanerModal(restoreScrollTop = 0) {
  openModal(tr("聊天工具专清", "Chat Apps Cleaner"), "", "", "modal-chat");
  renderChatCleanerModalContent(restoreScrollTop);
  if (!state.chatAppsData && !state.chatLoading && !state.chatError) {
    loadChatAppsAsync(false);
  }
}

export const CLEANUP_CATEGORY_SHORT_LABELS = {
  app_cache: "应用缓存",
  app_residuals: "媒体与更新",
  user_logs: "系统日志",
  proxy_logs: "代理日志",
  old_installers: "安装包",
  dev_ai_cache: "开发与 AI",
};

export function renderTopbarChatCleanerBtnHtml() {
  const chat = state.chatAppsData;
  const suffix = state.chatLoading && !chat
    ? tr(" (检测中…)", " (Checking…)")
    : chat && chat.total_reclaimable_human && chat.total_reclaimable_bytes > 0
      ? ` (${escapeHtml(chat.total_reclaimable_human)})`
      : "";
  return `
    <button type="button" class="btn btn-topbar-chat" id="btn-topbar-chat-cleaner" title="${tr("查看与清理聊天工具临时缓存与超期媒体（聊天记录绝对锁定）", "Clean chat app caches & old media (chat databases stay strictly locked)")}">
      ${icons.messageCircle} <span>${tr("聊天工具专清", "Chat Cleaner")}${suffix}</span>
    </button>
    <button type="button" class="btn btn-topbar-chat" id="btn-topbar-dev-cleaner" title="${tr("识别同目录含工程清单的 node_modules / .venv / target / .next / Pods 并安全移入废纸篓", "Scan & safely trash rebuildable project dependencies (node_modules, .venv, target, Pods)")}">
      ${icons.featDev || icons.layers} <span>${tr("项目构建专清", "Dev Artifacts")}</span>
    </button>
    <button type="button" class="btn btn-topbar-chat" id="btn-topbar-ai-models" title="${tr("按单模型粒度清理 HuggingFace / MLX / LM Studio / Ollama / ModelScope 本地权重", "Inspect & clean local AI weights (HuggingFace, MLX, LM Studio, Ollama, ModelScope)")}">
      ${icons.sparkles} <span>${tr("AI 模型专清", "AI Models")}</span>
    </button>
  `;
}

export function updateChatCleanerSlot() {
  const topChatBtn = document.getElementById("btn-topbar-chat-cleaner");
  if (topChatBtn && state.view === "cleanup") {
    const chat = state.chatAppsData;
    const suffix = state.chatLoading && !chat
      ? tr(" (检测中…)", " (Checking…)")
      : chat && chat.total_reclaimable_human && chat.total_reclaimable_bytes > 0
        ? ` (${escapeHtml(chat.total_reclaimable_human)})`
        : "";
    topChatBtn.innerHTML = `${icons.messageCircle} <span>${tr("聊天工具专清", "Chat Cleaner")}${suffix}</span>`;
  }
  if (state.chatModalOpen) {
    renderChatCleanerModalContent();
  }
}

export async function loadChatAppsAsync(force = false) {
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

export function renderCleanupRow(item, idxAttrName, idxVal) {
  const checked = state.cleanupSelected.has(item.path) && !item.is_blocked;
  const singleBadge = item.running_app
    ? `<span class="badge badge-red"><span class="status-dot dot-red"></span> ${tr("使用中：", "Running: ")}${escapeHtml(item.running_app)}</span>`
    : item.is_system_resident
      ? `<span class="badge badge-muted">${tr("系统常驻", "System Resident")}</span>`
      : item.risk_level === "low"
        ? `<span class="badge badge-muted"><span class="status-dot dot-green"></span> ${tr("放心清理", "Safe")}</span>`
        : `<span class="badge badge-muted"><span class="status-dot dot-yellow"></span> ${tr("建议核对", "Review")}</span>`;
  const crumb = formatPathBreadcrumb(item.path);
  const lockTitle = localizeDynamicText(item.block_reason || (item.running_app ? tr(`${item.running_app} 正在运行，已锁定保护`, `${item.running_app} is running and locked`) : tr("受系统保护", "Protected")));
  const leftIndicator = item.is_blocked
    ? `<span class="space-lock-cell" title="${escapeHtml(lockTitle)}" aria-label="${tr("受保护", "Protected")}">${icons.lock}</span>`
    : `<input type="checkbox" class="cleanup-cb" ${idxAttrName}="${idxVal}" ${checked ? "checked" : ""} aria-label="${tr("选择", "Select")} ${escapeHtml(localizeDynamicText(item.name))}" />`;
  const quitBtnHtml =
    item.running_app && item.is_blocked && item.can_graceful_quit && !item.is_system_resident
      ? `<button type="button" class="btn btn-sm" data-quit-app-cleanup="1" data-quit-bid="${escapeHtml(item.running_bundle_id || "")}" data-quit-name="${escapeHtml(item.running_app)}">${tr("优雅退出", "Quit App")}</button>`
      : "";
  const detailNotes = [
    joinExplain(localizeDynamicText(item.what_is_it), localizeDynamicText(item.after_delete)),
    item.block_reason ? `${tr("已自动保护：", "Locked: ")}${localizeDynamicText(item.block_reason)}` : "",
  ].filter(Boolean);
  const isExpanded = state.cleanupExpandedPaths.has(item.path);
  return `
    <div class="scan-row is-cleanup-compact ${item.is_blocked ? "blocked" : ""}" tabindex="0" data-ql-path="${escapeHtml(item.path)}" data-item-path="${escapeHtml(item.path)}">
      <div class="cleanup-row-main">
        <div class="scan-left">
          ${leftIndicator}
          <div style="min-width:0; flex:1;">
            <div class="cleanup-row-line1">
              <span class="cleanup-row-name">${escapeHtml(localizeDynamicText(item.name))}</span>
              ${singleBadge}
            </div>
            <div class="cleanup-row-line2">
              <span class="cleanup-row-summary" title="${escapeHtml(item.path)}">${escapeHtml(crumb)}</span>
              <button type="button" class="cleanup-detail-toggle" data-c-detail-toggle="1" aria-expanded="${isExpanded ? "true" : "false"}">${isExpanded ? tr("收起 ▴", "Hide ▴") : tr("详情 ▾", "Details ▾")}</button>
            </div>
          </div>
        </div>
        <div class="scan-right">
          <div class="size-tag">${item.size_human}</div>
          <div class="row-actions">
            ${quitBtnHtml}
            <button type="button" class="icon-action-btn" data-c-reveal-path="${escapeHtml(item.path)}" title="${tr("在访达中定位", "Reveal in Finder")}">${icons.folder} <span>${tr("定位", "Reveal")}</span></button>
            <button type="button" class="icon-action-btn" data-c-exclude-path="${escapeHtml(item.path)}" title="${tr("加入永久排除列表", "Add to Exclusions")}">${icons.ban} <span>${tr("排除", "Exclude")}</span></button>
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

export function bindCleanupDetailToggles(rootEl) {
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
      btn.textContent = willOpen ? tr("收起 ▴", "Hide ▴") : tr("详情 ▾", "Details ▾");
    };
  });
}

export function renderCleanupView() {
  const actions = document.getElementById("topbar-actions");
  const container = document.getElementById("view-container");
  const subtitleEl = document.getElementById("view-subtitle");
  if (!state.cleanupData) {
    if (subtitleEl) subtitleEl.textContent = getViewMeta("cleanup").subtitle;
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
    const topDevBtn = document.getElementById("btn-topbar-dev-cleaner");
    if (topDevBtn) {
      topDevBtn.onclick = () => openDevArtifactsModal();
    }
    const topAiBtn = document.getElementById("btn-topbar-ai-models");
    if (topAiBtn) {
      topAiBtn.onclick = () => openAIModelsModal();
    }
    const cleanupStageHtml = renderImmersiveStageHtml({
      emblemKey: "cleanup",
      stageClass: "cleanup-launchpad",
      title: tr("按需扫描垃圾与缓存", "Scan Junk & Caches On Demand"),
      desc: tr("仅在您主动点击后开始磁盘扫描。全程仅移入 macOS 废纸篓，自动锁定运行中软件、浏览器登录态与代理配置。", "Only scans when triggered. Moves items to Trash only and keeps running apps, browser logins, and proxy configs locked."),
      features: [
        { icon: icons.featSparkles, text: tr("应用纯缓存、浏览器磁盘缓存与系统安全日志", "App caches, browser disk caches, and safe system logs") },
        { icon: icons.featDev, text: tr("Xcode、Homebrew、uv/pip/npm/Gradle 与 AI 模型缓存", "Xcode, Homebrew, uv/pip/npm/Gradle & AI model caches") },
        { icon: icons.featLock, text: tr("Docker 虚拟盘、iOS 整机备份与 Xcode 归档仅只读提示", "Docker VM disks, iOS backups & Xcode archives shown read-only") },
      ],
      ctaId: "btn-start-cleanup-inline",
      ctaLabel: tr("扫描", "Scan"),
      ctaAria: tr("开始扫描垃圾与缓存", "Start Junk & Cache Scan"),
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
    subtitleEl.textContent = tr(
      `共 ${actionableItems.length} 项 · 可考虑清理 ${d.total_reclaimable_human} · 全部仅移入废纸篓`,
      `${actionableItems.length} items · ${d.total_reclaimable_human} reclaimable · Move to Trash only`
    );
  }
  if (d.needs_fda) {
    renderFdaBanner(true, tr("部分受隐私保护的备份或容器目录需要完全磁盘访问权限后才能完整检测（授权后重启 Klear 生效）。", "Full Disk Access is required to inspect some protected backups or containers (restart Klear after granting)."));
  } else {
    renderFdaBanner(false);
  }

  if (state.cleanupScanning) {
    actions.innerHTML = "";
  } else {
    actions.innerHTML = `
      ${renderTopbarChatCleanerBtnHtml()}
      <button class="btn" id="btn-scan-cleanup">${icons.refresh} ${tr("重新扫描", "Rescan")}</button>
    `;
    const topChatBtn = document.getElementById("btn-topbar-chat-cleaner");
    if (topChatBtn) {
      topChatBtn.onclick = () => openChatCleanerModal();
    }
    const topDevBtn = document.getElementById("btn-topbar-dev-cleaner");
    if (topDevBtn) {
      topDevBtn.onclick = () => openDevArtifactsModal();
    }
    const topAiBtn = document.getElementById("btn-topbar-ai-models");
    if (topAiBtn) {
      topAiBtn.onclick = () => openAIModelsModal();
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

  const enShortLabels = {
    app_cache: "App Caches",
    app_residuals: "Media & Updates",
    user_logs: "System Logs",
    proxy_logs: "Proxy Logs",
    old_installers: "Installers",
    dev_ai_cache: "Dev & AI",
  };
  const catPills = [
    `<button class="cat-pill ${state.cleanupCategory === "all" ? "active" : ""}" data-cat="all">${tr(`全部 (${actionableItems.length})`, `All (${actionableItems.length})`)}</button>`,
    ...nonEmptyCats.map((c) => {
      const zhShort = CLEANUP_CATEGORY_SHORT_LABELS[c.key] || c.label;
      const shortLabel = tr(zhShort, enShortLabels[c.key] || c.label);
      return `<button class="cat-pill ${state.cleanupCategory === c.key ? "active" : ""}" data-cat="${c.key}" title="${escapeHtml(localizeDynamicText(c.label))} · ${escapeHtml(c.size_human)}">${escapeHtml(shortLabel)} (${c.count})</button>`;
    }),
  ].join("");

  const residentDrawerHtml = residentItems.length
    ? `
      <details class="uncertain-drawer">
        <summary class="uncertain-drawer-summary">
          <span>${tr(`系统常驻受保护缓存与日志（一般无需手动处理 · 共 <strong class="tabular">${residentItems.length}</strong> 项 · ${formatSize(residentBytes)}）`, `System Resident Protected Items (<strong class="tabular">${residentItems.length}</strong> items · ${formatSize(residentBytes)})`)}</span>
          <span class="muted">${tr("点击展开查看 ▾", "Expand ▾")}</span>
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
            <span>${tr(`大型只读空间提示：<strong>${escapeHtml(notices[0].title)} ${escapeHtml(notices[0].size_human)}</strong>${notices.length > 1 ? ` 等 ${notices.length} 项 · 共 ${escapeHtml(formatSize(noticesTotalBytes))}` : ""}（受保护不删）`, `Large Read-Only Spaces: <strong>${escapeHtml(notices[0].title)} ${escapeHtml(notices[0].size_human)}</strong>${notices.length > 1 ? ` + ${notices.length - 1} more · ${escapeHtml(formatSize(noticesTotalBytes))}` : ""} (Protected)`)}</span>
          </span>
          <span class="readonly-notices-toggle">${state.cleanupReadonlyOpen ? tr("收起 ▴", "Hide ▴") : tr("展开查看 ▾", "View ▾")}</span>
        </summary>
        <div class="readonly-notices-body">
          ${notices
            .map((n, nidx) => {
              const badgeLabel = localizeDynamicText(n.kind_label || "") || tr("只读提示", "Read-Only");
              const copyBtnHtml = n.command
                ? `<button class="btn btn-sm" data-docker-copy="${nidx}">${icons.copy} ${tr("复制清理命令", "Copy Command")}</button>`
                : "";
              const metaHtml = n.meta
                ? `<div class="muted tabular" style="margin-top:3px; font-size:12px;">${escapeHtml(localizeDynamicText(n.meta))}</div>`
                : "";
              return `
                <div class="docker-notice-card" data-notice-kind="${escapeHtml(n.kind || "readonly")}">
                  <div style="min-width:0; flex:1;">
                    <div class="scan-title-line">
                      <span class="badge badge-muted">${icons.lock} ${escapeHtml(badgeLabel)}</span>
                      <span>${escapeHtml(localizeDynamicText(n.title))}</span>
                      <strong class="tabular">${escapeHtml(n.size_human)}</strong>
                      ${n.logical_size_human ? `<span class="muted tabular">${tr(`(上限 ${escapeHtml(n.logical_size_human)})`, `(Max ${escapeHtml(n.logical_size_human)})`)}</span>` : ""}
                    </div>
                    ${metaHtml}
                    <div class="muted" style="margin-top:4px;">${escapeHtml(localizeDynamicText(n.tip))}</div>
                  </div>
                  <div class="docker-notice-actions">
                    ${copyBtnHtml}
                    <button class="icon-action-btn" data-docker-reveal="${nidx}" title="${tr("在访达中定位", "Reveal in Finder")}">${icons.folder} <span>${tr("定位", "Reveal")}</span></button>
                  </div>
                </div>
              `;
            })
            .join("")}
        </div>
      </details>
    `
    : "";

  const tccDirs = Array.isArray(d.tcc_restricted_dirs) ? d.tcc_restricted_dirs : [];
  const tccNoticeHtml = tccDirs.length
    ? `
      <details class="tcc-notice-banner" id="cleanup-tcc-banner">
        <summary class="tcc-notice-summary">
          <span class="tcc-notice-main">
            ${icons.shield}
            <span>${tr(
              `未授权完全磁盘访问权限（FDA）：已跳过 <strong>${tccDirs.length}</strong> 个受 macOS TCC 保护的目录（未计入扫描体积，不代表无占用）`,
              `Full Disk Access (FDA) not granted: skipped <strong>${tccDirs.length}</strong> macOS TCC-protected directories (not counted — does not mean 0 B)`
            )}</span>
          </span>
          <span class="tcc-notice-actions">
            <button type="button" class="btn btn-sm" id="btn-cleanup-tcc-fda">${tr("前往授权 FDA", "Grant FDA")}</button>
          </span>
        </summary>
        <div class="tcc-notice-body">
          <div class="muted" style="margin-bottom:8px;">${tr(
            "macOS 隐私机制会阻止未获 FDA 授权的应用读取以下目录（扫描时无法统计或显示为空，绝非实际没有占用）：",
            "macOS TCC blocks apps without Full Disk Access from reading these folders (unreadable does not mean empty):"
          )}</div>
          <div class="tcc-dir-chips">
            ${tccDirs
              .map(
                (t) => `
                  <div class="tcc-dir-chip" title="${escapeHtml(t.path || t.display_path || "")}">
                    <strong>${escapeHtml(localizeDynamicText(t.label || ""))}</strong>
                    <span class="mono muted">${escapeHtml(t.display_path || formatPathBreadcrumb(t.path || ""))}</span>
                  </div>
                `
              )
              .join("")}
          </div>
        </div>
      </details>
    `
    : "";

  container.innerHTML = `
    ${tccNoticeHtml}
    ${dockerNoticesHtml}
    <div class="sticky-bar">
      <div class="cleanup-filter-bar">
        <div class="category-tabs">${catPills}</div>
        <input class="text-input cleanup-search-input" id="cleanup-search-input" value="${escapeHtml(state.cleanupQuery || "")}" placeholder="${tr("筛选名称或路径…", "Filter by name or path…")}" />
      </div>
    </div>
    <div id="cleanup-list-slot" style="display:flex; flex-direction:column; gap:10px;"></div>
    ${residentDrawerHtml}
  `;

  const cleanupTccFdaBtn = document.getElementById("btn-cleanup-tcc-fda");
  if (cleanupTccFdaBtn) {
    cleanupTccFdaBtn.onclick = async (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      try {
        await api.openFdaSettings();
        showToast(tr("已打开系统设置「完全磁盘访问权限」，请勾选 Klear 并重启 Klear 生效", "Opened Full Disk Access settings — enable Klear and relaunch"));
      } catch (err) {
        showToast((err && err.message) || tr("无法打开系统设置", "Could not open System Settings"));
      }
    };
  }

  const roDrawer = document.getElementById("cleanup-readonly-drawer");
  if (roDrawer) {
    roDrawer.ontoggle = () => {
      state.cleanupReadonlyOpen = Boolean(roDrawer.open);
      const lbl = roDrawer.querySelector(".readonly-notices-toggle");
      if (lbl) lbl.textContent = roDrawer.open ? tr("收起 ▴", "Hide ▴") : tr("展开查看 ▾", "View ▾");
    };
  }

  container.querySelectorAll("[data-docker-copy]").forEach((btn) => {
    btn.onclick = async () => {
      const notice = d.read_only_notices[Number(btn.dataset.dockerCopy)];
      if (!notice) return;
      const ok = await copyPlainText(notice.command || "docker system prune");
      showToast(ok ? tr(`已复制命令「${notice.command || "docker system prune"}」`, `Copied "${notice.command || "docker system prune"}"`) : tr("未能写入剪贴板，请在终端运行 docker system prune", "Clipboard unavailable; run `docker system prune` in Terminal"));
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
    const selectLowRiskLabel = isScopedFilter ? tr("全选当前分类放心项", "Select Safe in View") : tr("全选放心清理项", "Select All Safe");

    renderActionDock(`
      <div class="dock-summary">
        <span class="status-dot ${selectedCount > 0 ? "dot-blue" : "dot-muted"}"></span>
        <span>${tr(`已选 <strong>${selectedCount}</strong> 项 · 预计移入废纸篓 <strong>${formatSize(selectedBytes)}</strong>`, `Selected <strong>${selectedCount}</strong> items · Trash <strong>${formatSize(selectedBytes)}</strong>`)}</span>
      </div>
      <div class="dock-actions">
        <button class="btn btn-sm" id="btn-select-low-risk">${selectLowRiskLabel}</button>
        <button class="btn btn-sm" id="btn-clear-cleanup-sel">${tr("取消全选", "Clear")}</button>
        <button class="btn btn-danger" id="btn-trash-cleanup" ${selectedCount === 0 ? "disabled" : ""}>${icons.trash} ${tr(`移入废纸篓 (${selectedCount})`, `Move to Trash (${selectedCount})`)}</button>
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
          showToast(added > 0 ? tr(`已勾选当前分类下 ${added} 个放心清理项`, `Selected ${added} safe items in view`) : tr("当前可见分类中的放心清理项已全部勾选", "All safe items in this view are already selected"));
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
      : `<div class="card empty-state">${(state.cleanupQuery || "").trim() ? tr("当前筛选条件下没有匹配的清理项", "No matching items for this filter") : tr("当前分类下暂无可清理项", "No cleanable items in this category")}</div>`;

    if (listSlot) {
      listSlot.innerHTML = `
        <div class="item-list">${rowsHtml}</div>
        ${
          hasMore
            ? `<div class="load-more-row"><button class="btn" id="btn-cleanup-more">${tr(`展开更多 (还有 ${filtered.length - visibleItems.length} 项)`, `Show More (${filtered.length - visibleItems.length} more)`)}</button></div>`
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
    bindShiftRangeSelect(bindScopeRoot, ".cleanup-cb", (box, _k, targetChecked) => {
      const item = box.hasAttribute("data-cidx")
        ? visibleItems[Number(box.getAttribute("data-cidx"))]
        : residentItems[Number(box.getAttribute("data-ridx"))];
      if (!item || item.is_blocked) return false;
      if (targetChecked) state.cleanupSelected.add(item.path);
      else state.cleanupSelected.delete(item.path);
      updateCleanupDockOnly();
      return true;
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
    enhanceSearchClearButton(searchInput);
  }
}

export async function runCleanupScan() {
  const token = beginScanToken();
  const epoch = token.epoch;
  state.cleanupScanning = true;
  const actions = document.getElementById("topbar-actions");
  if (actions) actions.innerHTML = "";
  renderActionDock("");
  const container = document.getElementById("view-container");
  renderScanningOrb(
    tr("正在扫描垃圾与缓存…", "Scanning Junk & Caches…"),
    tr("按需核查应用缓存、开发构建产物与聊天工具临时文件，聊天库与代理配置全程锁定", "Checking app caches, dev artifacts & chat temp files with databases and proxies locked"),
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
      showToast(tr("已停止当前扫描", "Scan stopped"));
    },
    container,
    {
      emblemKey: "cleanup",
      scanId: token.scanId,
      stages: [
        tr("正在检索常规应用与浏览器纯缓存", "Scanning app & browser disk caches"),
        tr("正在扫描 AI IDE、创作工具与开发缓存", "Scanning AI IDE, creative & developer caches"),
        tr("正在同步核查聊天工具空间与 TCC 权限", "Inspecting chat footprints & TCC boundaries"),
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
    showToast(err.message || tr("常规缓存扫描失败", "Junk scan failed"));
  }
}

// ==================== 3. SPACE LENS & DUPLICATES ====================
