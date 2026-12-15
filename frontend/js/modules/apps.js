/* Applications Uninstaller, Leftover Residual Scanner, and Launch Agents Manager. */
import { api, icons, state, PAGE_SIZE_ITEMS, normSearch } from "./state.js";
import {
  escapeHtml,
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
  renderImmersiveStageHtml,
  bindStageParallax,
  renderScanningOrb,
  bindDebouncedSearch,
  animateRemovedRows,
  handleGracefulQuit,
  syncAllSegIndicators,
  triggerViewEnter,
  enhanceSearchClearButton,
  copyPlainText,
} from "./ui.js";
import { tr, localizeDynamicText } from "./i18n.js";
import { confirmTrashItems, excludeByPath, revealByPath, showCombinedReceipt } from "./actions.js";

export function getAppsSubviewContainer() {
  return document.getElementById("apps-subview") || document.getElementById("view-container");
}

export function hideAppsScanningChrome() {
  renderAppsTopbarActions("");
  const stickyBar = document.getElementById("apps-sticky-bar");
  const stickyToolbar = document.getElementById("apps-sticky-toolbar");
  const stickyMeta = document.getElementById("apps-sticky-meta");
  if (stickyToolbar) stickyToolbar.innerHTML = "";
  if (stickyMeta) stickyMeta.textContent = "";
  if (stickyBar) stickyBar.classList.add("is-empty");
}

export function renderAppsTopbarActions(extraHtml = "") {
  const actions = document.getElementById("topbar-actions");
  if (!actions) return;
  actions.innerHTML = `
    ${extraHtml}
    <div class="seg-control">
      <button class="seg-btn ${state.appsSubTab === "uninstall" ? "active" : ""}" id="apps-tab-uninstall">${tr("软件完整卸载", "Uninstaller")}</button>
      <button class="seg-btn ${state.appsSubTab === "leftovers" ? "active" : ""}" id="apps-tab-leftovers">${tr("已删软件残余", "Leftovers")}</button>
      <button class="seg-btn ${state.appsSubTab === "launch_agents" ? "active" : ""}" id="apps-tab-launch-agents">${tr("开机自启项体检", "Launch Agents")}</button>
    </div>
  `;
  const switchAppsSubTab = (nextTab) => {
    if (state.appsSubTab === nextTab) return;
    state.viewEpoch += 1;
    if (state.activeScan) cancelActiveScan(true, state.activeScan.scanId).catch(() => {});
    state.appsSubTab = nextTab;
    renderAppsView();
    triggerViewEnter(document.getElementById("apps-subview"));
  };
  const uBtn = document.getElementById("apps-tab-uninstall");
  if (uBtn) uBtn.onclick = () => switchAppsSubTab("uninstall");
  const lBtn = document.getElementById("apps-tab-leftovers");
  if (lBtn) lBtn.onclick = () => switchAppsSubTab("leftovers");
  const laBtn = document.getElementById("apps-tab-launch-agents");
  if (laBtn) laBtn.onclick = () => switchAppsSubTab("launch_agents");
  syncAllSegIndicators(true);
}

export function renderAppsView() {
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

export function renderLaunchAgentsTab() {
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
      title: tr("检查软件开机自启与后台残留项", "Inspect Launch Agents & Startup Items"),
      desc: tr("扫描用户级后台启动配置，自动置顶原程序已删的孤立残留项，并支持无损停用与一键恢复（绝不修改原配置）。", "Inspect user LaunchAgents, surface orphaned items first, and disable or restore without altering original plists."),
      features: [
        { icon: icons.featPause, text: tr("非系统/代理自启项支持「无损停用 / 一键恢复」闭环", "Lossless Disable / Restore for third-party startup items") },
        { icon: icons.featArchive, text: tr("自动置顶原软件已卸载的孤立 LaunchAgent 残留", "Highlights orphaned LaunchAgents from uninstalled apps") },
        { icon: icons.featLock, text: tr("Apple 系统、输入法、安全守护及代理后台服务全程锁定", "Apple system, input method & proxy agents remain locked") },
      ],
      ctaId: "btn-start-la-inline",
      ctaLabel: tr("检查", "Scan"),
      ctaAria: tr("检查开机自启项", "Scan Launch Agents"),
    });
    bindStageParallax(subview);
    document.getElementById("btn-start-la-inline").onclick = runLaunchAgentsScan;
    return;
  }

  renderAppsTopbarActions(`<button class="btn" id="btn-refresh-la">${icons.refresh} ${tr("重新扫描", "Rescan")}</button>`);
  document.getElementById("btn-refresh-la").onclick = runLaunchAgentsScan;
  if (stickyBar) stickyBar.classList.remove("is-empty");

  const d = state.launchAgentsData;
  if (stickyMeta) {
    stickyMeta.innerHTML = tr(`用户级 <strong>${d.user_count}</strong> 个 · 孤立残留 <strong>${d.orphaned_count}</strong> 个`, `User <strong>${d.user_count}</strong> · Orphaned <strong>${d.orphaned_count}</strong>`);
  }
  const selItems = d.items.filter((x) => state.launchAgentsSelected.has(x.plist_path) && x.can_trash);

  subview.innerHTML = `
    <div class="banner ${d.orphaned_count > 0 ? "banner-warn" : "banner-success"}">
      <div style="display:flex; align-items:center; gap:9px;">
        <span class="status-dot ${d.orphaned_count > 0 ? "dot-yellow" : "dot-green"}"></span>
        <span>${tr(`共检测用户自启项 <strong>${d.user_count}</strong> 个、全局系统只读参考 <strong>${d.system_count}</strong> 个 · 发现孤立失效自启残留 <strong>${d.orphaned_count}</strong> 个`, `User LaunchAgents: <strong>${d.user_count}</strong> · System Read-Only: <strong>${d.system_count}</strong> · Orphaned: <strong>${d.orphaned_count}</strong>`)}</span>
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
                    ? `<span class="badge badge-muted">${icons.lock} ${tr("系统全局 · 只读参考", "System Global · Read-Only")}</span>`
                    : item.is_protected
                      ? `<span class="badge badge-green">${icons.lock} ${tr("系统/代理保护", "System / Proxy Locked")}</span>`
                      : item.is_orphaned
                        ? `<span class="badge badge-yellow">${tr("原软件已删 · 孤立残留", "Orphaned · App Removed")}</span>`
                        : item.run_at_load
                          ? `<span class="badge badge-blue">${tr("开机自动运行", "Run At Load")}</span>`
                          : `<span class="badge badge-muted">${tr("按需后台唤醒", "On-Demand Agent")}</span>`;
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
                              ? `<span class="badge badge-yellow">${tr("已无损停用 · 原配置保留", "Disabled · Config Kept")}</span>`
                              : ""
                          }
                        </div>
                        <div class="path-crumb" title="${escapeHtml(item.plist_path)}">${escapeHtml(formatPathBreadcrumb(item.plist_path))}</div>
                        <div class="scan-explain">${escapeHtml(localizeDynamicText(item.explain))}</div>
                        ${
                          item.program_path
                            ? `<details class="tech-details"><summary>${tr("查看指向程序与路径", "Show Executable & Plist Path")}</summary><div class="tech-details-body mono">${tr("配置：", "Plist: ")}${escapeHtml(item.plist_path)}<br/>${tr("目标程序：", "Program: ")}${escapeHtml(item.program_path)}（${item.program_exists ? tr("存在", "Exists") : tr("已不存在", "Missing")}）</div></details>`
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
                                ? tr("处理中...", "Working...")
                                : item.is_disabled
                                  ? `${icons.play} ${tr("一键恢复", "Re-enable")}`
                                  : `${icons.pause} ${tr("无损停用", "Disable")}`
                            }</button>`
                          : ""
                      }
                      ${
                        item.scope_level === "user"
                          ? `<button class="icon-action-btn" data-la-reveal="${idx}" title="${tr("在访达中定位", "Reveal in Finder")}">${icons.folder} <span>${tr("定位", "Reveal")}</span></button>`
                          : `<span class="muted">${tr("只读", "Read-only")}</span>`
                      }
                    </div>
                  </div>
                `;
              })
              .join("")
          : `<div class="card empty-state">${tr("未发现用户或系统级的第三方开机自启配置。", "No third-party LaunchAgents detected.")}</div>`
      }
    </div>
  `;

  const updateLaunchAgentsDockOnly = () => {
    const nextSelItems = d.items.filter((x) => state.launchAgentsSelected.has(x.plist_path) && x.can_trash);
    renderActionDock(`
      <div class="dock-summary">
        <span class="status-dot ${nextSelItems.length > 0 ? "dot-yellow" : "dot-muted"}"></span>
        <span>${tr(`已选 <strong>${nextSelItems.length}</strong> 项自启配置 · 移除前将自动停用对应后台任务`, `Selected <strong>${nextSelItems.length}</strong> agent(s) · Unloads cleanly before Trash`)}</span>
      </div>
      <div class="dock-actions">
        ${
          d.orphaned_count > 0
            ? `<button class="btn btn-sm" id="btn-la-select-orphans">${tr(`仅选孤立失效项 (${d.orphaned_count})`, `Select Orphaned (${d.orphaned_count})`)}</button>`
            : ""
        }
        <button class="btn btn-sm" id="btn-la-clear" ${nextSelItems.length === 0 ? "disabled" : ""}>${tr("清空选择", "Clear")}</button>
        <button class="btn btn-danger" id="btn-la-trash" ${nextSelItems.length === 0 ? "disabled" : ""}>${icons.trash} ${tr(`安全停用并移入废纸篓 (${nextSelItems.length})`, `Disable & Trash (${nextSelItems.length})`)}</button>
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
          ? tr("已无损停用（原配置文件完好保留，不随系统加载）；需要时可随时一键恢复。", "Disabled safely (plist preserved, won't run on login); re-enable anytime.")
          : it.run_at_load
            ? tr("开机登录后自动启动；支持「无损停用」随时恢复，也可在确认后移入废纸篓。", "Starts automatically on login; disable safely or move to Trash.")
            : tr("随软件按需唤醒的后台服务；支持无损停用，仅在彻底弃用时才建议移入废纸篓。", "On-demand background agent; disable safely or Trash if no longer needed.");
        showToast(res.message || (it.is_disabled ? tr("已无损停用", "Disabled") : tr("已恢复启用", "Re-enabled")));
      } catch (err) {
        showToast((err && err.message) || tr("切换自启状态失败", "Failed to toggle LaunchAgent"));
      } finally {
        state.laTogglingPath = null;
        if (state.view === "leftovers" && state.appsSubTab === "launch_agents") {
          renderLaunchAgentsTab();
        }
      }
    };
  });
}

export async function runLaunchAgentsScan() {
  const token = beginScanToken();
  const epoch = token.epoch;
  const target = getAppsSubviewContainer();
  hideAppsScanningChrome();
  renderActionDock("");
  renderScanningOrb(
    tr("正在检查开机自启与后台项...", "Checking Login & Launch Agents..."),
    tr("排查原软件已删但仍残留的自启配置，严格保护苹果系统与代理服务", "Finding orphaned agents while protecting Apple & proxy services"),
    async () => {
      await cancelActiveScan(true, token.scanId);
      if (epoch !== state.viewEpoch || state.view !== "leftovers" || state.appsSubTab !== "launch_agents") {
        return;
      }
      renderLaunchAgentsTab();
      showToast(tr("已停止当前检查", "Check stopped"));
    },
    target,
    {
      emblemKey: "apps",
      stages: [
        tr("正在扫描用户级 LaunchAgents 配置清单", "Scanning ~/Library/LaunchAgents"),
        tr("正在校验对应主程序路径与代理锁定规则", "Verifying executable paths & proxy locks"),
        tr("正在识别孤立残留与可无损停用项", "Identifying orphaned & toggleable agents"),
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

export function getAppSelectionSet(app) {
  if (!state.appUninstallSelected.has(app.id)) {
    const defaults = new Set([app.app_path, ...app.associated_items.map((a) => a.path)]);
    state.appUninstallSelected.set(app.id, defaults);
  }
  return state.appUninstallSelected.get(app.id);
}

export function openAppUninstallModal(app) {
  if (!app || app.is_protected) return;
  const allParts = [
    {
      name: `${app.name}.app (${tr("主程序本体", "App Bundle")})`,
      location_type: tr("应用程序", "Applications"),
      path: app.app_path,
      size_bytes: app.app_size_bytes,
      size_human: app.app_size_human,
      explain: tr("软件主程序执行包本身，移入废纸篓后可随时还原", "Main application bundle; moves cleanly to macOS Trash"),
    },
    ...app.associated_items,
  ];
  const selSet = getAppSelectionSet(app);
  const iconHtml = app.has_icon
    ? `<img class="app-icon-img" src="${api.appIconUrl(app.app_path)}" alt="${escapeHtml(app.display_name)}" />`
    : icons.appBox;

  function buildModalBodyHtml() {
    const selCount = allParts.filter((p) => selSet.has(p.path)).length;
    const brewBannerHtml =
      app.install_source === "homebrew_cask" && app.brew_uninstall_command
        ? `<div class="banner banner-info" style="justify-content:space-between; flex-wrap:wrap; gap:8px; margin-top:8px;">
             <span>${tr("此软件由 Homebrew Cask 安装，建议搭配命令行卸载以防 <code>brew upgrade</code> 自动装回：", "Installed via Homebrew Cask — run CLI uninstall so <code>brew upgrade</code> won't reinstall it:")} <code class="mono">${escapeHtml(app.brew_uninstall_command)}</code></span>
             <button type="button" class="btn btn-sm" id="btn-modal-copy-brew-uninstall">${icons.copy} ${tr("复制命令", "Copy Cmd")}</button>
           </div>`
        : "";
    return `
      <div style="display:flex; align-items:center; justify-content:space-between; gap:12px; padding-bottom:10px; border-bottom:1px solid var(--border); flex-wrap:wrap;">
        <div style="display:flex; align-items:center; gap:12px; min-width:0;">
          <div class="app-icon-box" style="width:46px; height:46px;">${iconHtml}</div>
          <div style="min-width:0;">
            <div style="font-size:15px; font-weight:700;">${escapeHtml(app.display_name)} ${
      app.version ? `<span class="badge badge-muted">v${escapeHtml(app.version)}</span>` : ""
    }${
      app.install_source === "app_store"
        ? ` <span class="badge badge-blue">App Store</span>`
        : app.install_source === "homebrew_cask"
          ? ` <span class="badge badge-green">Homebrew Cask</span>`
          : ""
    }</div>
            <div class="muted tabular">${tr(`总占用 ${escapeHtml(app.total_size_human)}（本体 ${escapeHtml(app.app_size_human)} + 精准关联 ${escapeHtml(app.associated_size_human)}）`, `Total ${escapeHtml(app.total_size_human)} (App ${escapeHtml(app.app_size_human)} + Companion ${escapeHtml(app.associated_size_human)})`)}</div>
          </div>
        </div>
        <div style="display:flex; gap:6px;">
          <button class="btn btn-sm" id="app-modal-sel-all">${tr(`全选 (${allParts.length})`, `Select All (${allParts.length})`)}</button>
          <button class="btn btn-sm" id="app-modal-sel-none">${tr("取消全选", "Unselect All")}</button>
        </div>
      </div>
      ${brewBannerHtml}
      ${
        app.is_running
          ? `<div class="banner banner-danger" style="justify-content:space-between; flex-wrap:wrap; gap:8px;"><span>${tr(`检测到「${escapeHtml(app.running_app || app.display_name)}」正在运行，请先完全退出软件后再卸载。`, `"${escapeHtml(app.running_app || app.display_name)}" is running — quit it first before uninstalling.`)}</span>${
              !app.is_protected && app.can_graceful_quit
                ? `<button class="btn btn-sm" id="btn-modal-quit-app">${tr("优雅退出并刷新", "Quit & Refresh")}</button>`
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
                      <span class="badge badge-blue">${escapeHtml(localizeDynamicText(sub.location_type))}</span>
                    </div>
                    <div class="path-crumb" title="${escapeHtml(sub.path)}">${escapeHtml(formatPathBreadcrumb(sub.path))}</div>
                    <div class="scan-explain">${escapeHtml(localizeDynamicText(sub.explain))}</div>
                  </div>
                </div>
                <div class="scan-right">
                  <div class="size-tag">${sub.size_human}</div>
                  <button class="icon-action-btn modal-app-reveal" data-mpath="${escapeHtml(sub.path)}" title="${tr("在访达中定位", "Reveal in Finder")}">${icons.folder} <span>${tr("定位", "Reveal")}</span></button>
                </div>
              </div>
            `;
          })
          .join("")}
      </div>
      <div class="muted" style="font-size:12px;">${tr(`已自动排除其他厂商软件及共享总目录；已选 ${selCount} 项，所有内容均移入 macOS 废纸篓，随时可还原。`, `Other vendors & shared folders excluded; ${selCount} selected · moves to macOS Trash only.`)}</div>
    `;
  }

  function updateFooter() {
    const selected = allParts.filter((p) => selSet.has(p.path));
    const selBytes = selected.reduce((s, p) => s + (Number(p.size_bytes) || 0), 0);
    const footerEl = document.getElementById("modal-footer");
    footerEl.innerHTML = `
      <div style="margin-right:auto; font-size:12.6px; color:var(--text-secondary);" class="tabular">
        ${tr(`已选 <strong>${selected.length}</strong> 项 · 预计移入废纸篓 <strong>${formatSize(selBytes)}</strong>`, `Selected <strong>${selected.length}</strong> items · Trash <strong>${formatSize(selBytes)}</strong>`)}
      </div>
      <button class="btn" id="modal-app-cancel">${tr("取消", "Cancel")}</button>
      <button class="btn btn-danger" id="modal-app-confirm" ${app.is_running || selected.length === 0 ? "disabled" : ""}>${icons.trash} ${tr("安全移入废纸篓", "Move to Trash")}</button>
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
            closeModal({ skipRestoreParent: true });
            const trashed = (receipt.results || [])
              .filter((x) => x.status === "trashed")
              .map((x) => x.real_path || x.path);
            await animateRemovedRows(trashed);
            showCombinedReceipt([receipt], runAppsScan);
          };
        },
        { restoreParent: () => openAppUninstallModal(app) }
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
    const copyBrewBtn = document.getElementById("btn-modal-copy-brew-uninstall");
    if (copyBrewBtn && app.brew_uninstall_command) {
      copyBrewBtn.onclick = async () => {
        const ok = await copyPlainText(app.brew_uninstall_command);
        showToast(
          ok
            ? tr(`已复制：${app.brew_uninstall_command}`, `Copied: ${app.brew_uninstall_command}`)
            : app.brew_uninstall_command
        );
      };
    }
    const modalQuitBtn = document.getElementById("btn-modal-quit-app");
    if (modalQuitBtn) {
      modalQuitBtn.onclick = () => {
        handleGracefulQuit(modalQuitBtn, {
          bundleId: app.bundle_id || null,
          appName: app.running_app || app.display_name,
          onExited: async () => {
            closeModal();
            const ep = state.viewEpoch;
            await runAppsScan();
            if (ep !== state.viewEpoch || state.view !== "leftovers" || state.appsSubTab !== "uninstall") {
              return;
            }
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

  openModal(tr(`卸载软件 · ${app.display_name}`, `Uninstall · ${app.display_name}`), "", "", "modal-uninstall");
  renderModalContent();
}

export function renderUninstallTab() {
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
      title: tr("完整卸载软件与芯片架构识别", "Smart Uninstaller & Chip Architecture"),
      desc: tr("纯文件头识别 Apple Silicon 原生与 Intel (Rosetta) 应用，精确关联每款软件自己的配置、缓存与沙盒容器。", "Reads Mach-O headers to distinguish Apple Silicon vs Intel apps and maps associated support files & containers."),
      features: [
        { icon: icons.featChip, text: tr("纯 Mach-O 文件头秒级识别 Apple Silicon / Universal / Intel 应用", "Instant Mach-O detection: Apple Silicon / Universal / Intel") },
        { icon: icons.featBan, text: tr("绝不误伤共享厂商目录、苹果自带应用、代理软件或自身", "Protects Apple apps, shared vendor folders, proxies & Klear") },
        { icon: icons.featTrash, text: tr("所有卸载本体与关联数据均移入废纸篓，随时可撤销", "Everything moves cleanly to Trash for instant undo") },
      ],
      ctaId: "btn-start-apps-inline",
      ctaLabel: tr("扫描", "Scan"),
      ctaAria: tr("扫描已安装应用", "Scan Installed Apps"),
    });
    bindStageParallax(subview);
    document.getElementById("btn-start-apps-inline").onclick = runAppsScan;
    return;
  }

  renderAppsTopbarActions(`<button class="btn" id="btn-refresh-apps">${icons.refresh} ${tr("刷新列表", "Refresh")}</button>`);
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
    stickyMeta.innerHTML = tr(
      `共 <strong>${d.apps_count}</strong> 款应用 · 合计占用 <strong>${escapeHtml(d.total_size_human)}</strong>`,
      `<strong>${d.apps_count}</strong> apps · Total <strong>${escapeHtml(d.total_size_human)}</strong>`
    );
  }
  if (stickyToolbar) {
    stickyToolbar.innerHTML = `
      <div class="app-toolbar">
        <div class="app-search-wrap" style="max-width:340px;">
          <span class="app-search-icon">${icons.search}</span>
          <input class="app-search-input" id="app-search-input" value="${escapeHtml(state.appsSearch)}" placeholder="${tr("搜索软件名称或包名（如 Google Drive、QQ、飞书）", "Search by app name or bundle ID…")}" />
        </div>
        <div class="app-filter-pills" role="group" aria-label="${tr("应用筛选", "App Filters")}">
          <button class="cat-pill ${state.appsFilter === "all" ? "active" : ""}" data-app-filter="all">${tr("全部", "All")} (${allCount})</button>
          <button class="cat-pill ${state.appsFilter === "unused_90d" ? "active" : ""}" data-app-filter="unused_90d">${tr("超过 90 天未使用", "Unused 90d+")} (${unused90Count})</button>
          <button class="cat-pill ${state.appsFilter === "large_500m" ? "active" : ""}" data-app-filter="large_500m">${tr("体积 > 500 MB", "Size > 500 MB")} (${large500Count})</button>
          <button class="cat-pill ${state.appsFilter === "intel" ? "active" : ""}" data-app-filter="intel">${tr("Intel 转译", "Intel Only")} (${intelCount})</button>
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
        normSearch(a.bundle_id).includes(q) ||
        normSearch(a.install_source_label).includes(q) ||
        normSearch(a.brew_cask_token).includes(q)
      );
    });

    if (!filtered.length) {
      const emptyMsg = q
        ? tr(`未找到匹配「${escapeHtml(state.appsSearch)}」的应用程序`, `No apps matching "${escapeHtml(state.appsSearch)}"`)
        : state.appsFilter === "unused_90d"
          ? tr("当前没有可确认超过 90 天未使用的应用（未索引或从未打开的软件均保守归为未知，避免误判）", "No confirmed 90d+ unused apps (unindexed apps are kept safe)")
          : state.appsFilter === "large_500m"
            ? tr("当前没有总占用超过 500 MB 的应用程序", "No apps over 500 MB found")
            : state.appsFilter === "intel"
              ? tr("未检测到仅支持 Intel (Rosetta) 架构的旧应用，本机软件生态非常现代", "No Intel-only (Rosetta) apps detected")
              : tr("未检测到可展示的应用程序", "No applications found");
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
          ? `<span class="badge badge-yellow" title="${tr("仅含 x86_64/i386 指令集，在 Apple Silicon 上需通过 Rosetta 2 转译运行", "x86_64/i386 binary running via Rosetta 2 on Apple Silicon")}">Intel (Rosetta)</span>`
          : app.arch_label
            ? `<span class="badge badge-muted">${escapeHtml(localizeDynamicText(app.arch_label))}</span>`
            : "";

        const sourceBadgeHtml =
          app.install_source === "app_store"
            ? `<span class="badge badge-blue">App Store</span>`
            : app.install_source === "homebrew_cask"
              ? `<span class="badge badge-green" title="${escapeHtml(app.brew_uninstall_command || "Homebrew Cask")}">Homebrew Cask</span>`
              : "";

        const badgesHtml = [
          app.version ? `<span class="badge badge-muted">v${escapeHtml(app.version)}</span>` : "",
          sourceBadgeHtml,
          archBadgeHtml,
          app.is_shortcut ? `<span class="badge badge-muted">${tr("快捷方式组件", "Shortcut")}</span>` : "",
          app.is_unused_90d && !app.is_protected
            ? `<span class="badge badge-yellow">${tr("超 90 天未用", "90d+ Unused")}</span>`
            : "",
          app.is_protected
            ? `<span class="badge badge-muted">${icons.lock} ${tr("系统/代理保护", "Protected")}</span>`
            : app.is_running
              ? `<span class="badge badge-red"><span class="status-dot dot-red"></span> ${tr("运行中 · 请先退出", "Running")}</span>`
              : app.associated_items.length > 0
                ? `<span class="badge badge-blue">${tr(`含 ${app.associated_items.length} 项精确关联数据`, `${app.associated_items.length} companion items`)}</span>`
                : `<span class="badge badge-muted">${tr("仅主程序本体", "Bundle only")}</span>`,
        ].join("");

        const rightActionHtml = app.is_protected
          ? `<button class="btn btn-sm" disabled title="${escapeHtml(localizeDynamicText(app.protect_reason || "") || tr("受保护不可卸载", "Protected"))}">${icons.lock} ${tr("已保护", "Protected")}</button>`
          : app.is_running
            ? app.can_graceful_quit
              ? `<button class="btn btn-sm" data-quit-app-uninstall="1" data-quit-bid="${escapeHtml(app.bundle_id || "")}" data-quit-name="${escapeHtml(app.running_app || app.display_name)}">${tr("优雅退出并刷新", "Quit & Refresh")}</button>`
              : `<button class="btn btn-sm" disabled title="${tr("请先退出运行中的软件", "Quit app first")}">${tr("运行中", "Running")}</button>`
            : `<button class="btn btn-sm btn-uninstall-soft" data-app-open-modal="${escapeHtml(app.id)}">${tr("卸载…", "Uninstall…")}</button>`;

        return `
          <div class="app-item-card ${app.is_protected ? "is-protected" : ""}" tabindex="0" data-ql-path="${escapeHtml(app.app_path)}" data-item-path="${escapeHtml(app.app_path)}">
            <div class="app-item-head" data-app-row="${escapeHtml(app.id)}" style="${app.is_protected ? "cursor:default;" : ""}">
              <div class="app-item-main">
                <div class="app-icon-box">${iconHtml}</div>
                <div style="min-width:0; flex:1;">
                  <div class="scan-title-line">
                    <span style="font-size:14.2px; font-weight:660;">${escapeHtml(app.display_name)}</span>
                    ${badgesHtml}
                  </div>
                  <div class="muted tabular" style="margin-top:2px;">
                    ${tr(`本体 ${app.app_size_human}`, `App ${app.app_size_human}`)}${app.associated_size_bytes > 0 ? tr(` + 关联数据 ${app.associated_size_human}`, ` + Companion ${app.associated_size_human}`) : ""}${
          app.last_used_label ? ` · ${escapeHtml(localizeDynamicText(app.last_used_label))}` : ""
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
             <button type="button" class="btn btn-sm" id="btn-apps-load-more">${tr(`显示更多应用程序（剩余 ${filtered.length - visibleApps.length} 款）`, `Show More Apps (${filtered.length - visibleApps.length} more)`)}</button>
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
    enhanceSearchClearButton(searchInput);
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

export async function runAppsScan() {
  const token = beginScanToken();
  const epoch = token.epoch;
  const target = getAppsSubviewContainer();
  hideAppsScanningChrome();
  renderActionDock("");
  renderScanningOrb(
    tr("正在分析已安装软件及配套数据...", "Analyzing Installed Apps & Companion Data..."),
    tr("自动关联应用支持目录、缓存与沙盒容器体积，绝不触碰系统应用与代理软件", "Mapping support folders & containers while protecting system & proxy apps"),
    async () => {
      await cancelActiveScan(true, token.scanId);
      if (epoch !== state.viewEpoch || state.view !== "leftovers" || state.appsSubTab !== "uninstall") {
        return;
      }
      renderUninstallTab();
      showToast(tr("已停止当前应用扫描", "App scan stopped"));
    },
    target,
    {
      emblemKey: "apps",
      scanId: token.scanId,
      stages: [
        tr("正在扫描应用程序目录与软件配置清单", "Scanning Applications & bundle metadata"),
        tr("正在纯只读识别机器芯片架构", "Detecting Mach-O architecture (ARM64 / Universal / Intel)"),
        tr("正在关联软件偏好、容器与支持文件真实占用", "Correlating companion Library folders"),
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

export function renderLeftoversView() {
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
      title: tr("查找已卸载软件的残余文件", "Find Leftovers from Removed Apps"),
      desc: tr("自动对照已安装的应用程序列表，找出已删除软件遗留在支持目录、容器与偏好设置中的孤立配置。", "Cross-checks installed apps to uncover orphaned data left inside Application Support, Containers & Preferences."),
      features: [
        { icon: icons.featArchive, text: tr("高置信度与低置信度残余分层展示，先在访达核对", "Separates high vs low confidence leftovers for safe review") },
        { icon: icons.featShield, text: tr("Apple 系统数据与全部代理客户端已受严格保护排除", "Apple system data & proxy configs remain strictly excluded") },
        { icon: icons.featLock, text: tr("默认全不勾选，仅由您确认后安全移入废纸篓", "Unchecked by default; moves to Trash only on confirmation") },
      ],
      ctaId: "btn-start-leftovers-inline",
      ctaLabel: tr("比对", "Scan"),
      ctaAria: tr("开始比对残余", "Scan Leftovers"),
    });
    bindStageParallax(container);
    document.getElementById("btn-start-leftovers-inline").onclick = runLeftoverScan;
    return;
  }
  renderAppsTopbarActions(`<button class="btn" id="btn-scan-leftovers">${icons.refresh} ${tr("重新扫描", "Rescan")}</button>`);
  document.getElementById("btn-scan-leftovers").onclick = runLeftoverScan;
  if (stickyBar) stickyBar.classList.remove("is-empty");

  const d = state.leftoverData;
  if (stickyMeta) {
    stickyMeta.innerHTML = tr(`已对照 <strong>${d.installed_apps_count}</strong> 款软件`, `Checked <strong>${d.installed_apps_count}</strong> apps`);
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
        ? `<span class="badge badge-muted">${tr(`已有 ${item.days_inactive} 天未使用`, `Unused ${item.days_inactive}d`)}</span>`
        : "";
    return `
      <div class="scan-row ${item.is_blocked ? "blocked" : ""}" tabindex="0" data-ql-path="${escapeHtml(item.path)}" data-item-path="${escapeHtml(item.path)}">
        <div class="scan-left">
          <input type="checkbox" class="leftover-cb" data-lidx="${idx}" ${checked ? "checked" : ""} ${
      item.is_blocked ? "disabled" : ""
    } />
          <div style="min-width:0; flex:1;">
            <div class="scan-title-line">
              <span>${escapeHtml(primaryTitle)}</span>
              ${subIdTag}
              ${inactiveTag}
              <span class="badge badge-blue">${escapeHtml(localizeDynamicText(item.location_type))}</span>
            </div>
            <div class="path-crumb" title="${escapeHtml(item.path)}">${escapeHtml(formatPathBreadcrumb(item.path))}</div>
            <div class="scan-explain">${escapeHtml(joinExplain(localizeDynamicText(item.what_is_it), localizeDynamicText(item.after_delete)))}</div>
            <details class="tech-details">
              <summary>${tr("查看完整路径", "Show Full Path")}</summary>
              <div class="tech-details-body mono">${escapeHtml(item.path)}</div>
            </details>
          </div>
        </div>
        <div class="scan-right">
          <div class="size-tag">${item.size_human}</div>
          <div class="row-actions">
            <button class="icon-action-btn" data-l-reveal="${idx}" title="${tr("在访达中定位", "Reveal in Finder")}">${icons.folder} <span>${tr("定位", "Reveal")}</span></button>
            <button class="icon-action-btn" data-l-exclude="${idx}" title="${tr("永久排除", "Exclude")}">${icons.ban} <span>${tr("排除", "Exclude")}</span></button>
          </div>
        </div>
      </div>
    `;
  }

  const lowDrawerHtml = lowList.length
    ? `
      <details class="uncertain-drawer">
        <summary class="uncertain-drawer-summary">
          <span>${tr(`更多不确定项（共 <strong class="tabular">${lowList.length}</strong> 项 · 体积 ${formatSize(lowBytes)} · 一般无需清理）`, `Low-Confidence Items (<strong class="tabular">${lowList.length}</strong> · ${formatSize(lowBytes)} · Usually keep)`)}</span>
          <span class="muted">${tr("点击展开核对 ▾", "Expand ▾")}</span>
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
        <span>${tr(`已对照 <strong class="tabular">${d.installed_apps_count}</strong> 个已安装软件（近 14 天活跃及未知沙盒已自动隐藏）· 确认残留 <strong class="tabular">${highList.length}</strong> 项 (${formatSize(highBytes)}) · 默认全不勾选，请先核对`, `Compared <strong class="tabular">${d.installed_apps_count}</strong> installed apps · Found <strong class="tabular">${highList.length}</strong> leftover items (${formatSize(highBytes)}) · Unchecked by default`)}</span>
      </div>
    </div>
    <div class="item-list">
      ${
        visibleHigh.length
          ? visibleHigh.map(renderLeftoverRow).join("")
          : `<div class="card empty-state">${tr("未发现大体积高确信度的已卸载软件残留，当前环境较干净。", "No high-confidence leftovers from uninstalled apps found.")}</div>`
      }
    </div>
    ${
      hasMoreHigh
        ? `<div class="load-more-row"><button class="btn" id="btn-leftover-more">${tr(`展开更多 (还有 ${highList.length - visibleHigh.length} 项)`, `Show More (${highList.length - visibleHigh.length} more)`)}</button></div>`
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
        <span>${tr(`已选 <strong>${nextSelCount}</strong> 项残余 · 预计移入废纸篓 <strong>${formatSize(nextSelBytes)}</strong>`, `Selected <strong>${nextSelCount}</strong> leftover(s) · Trash <strong>${formatSize(nextSelBytes)}</strong>`)}</span>
      </div>
      <div class="dock-actions">
        <button class="btn btn-sm" id="btn-leftovers-clear" ${nextSelCount === 0 ? "disabled" : ""}>${tr("清空选择", "Clear")}</button>
        <button class="btn btn-danger" id="btn-trash-leftovers" ${nextSelCount === 0 ? "disabled" : ""}>${icons.trash} ${tr(`移入废纸篓 (${nextSelCount})`, `Move to Trash (${nextSelCount})`)}</button>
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

export async function runLeftoverScan() {
  const token = beginScanToken();
  const epoch = token.epoch;
  const target = getAppsSubviewContainer();
  hideAppsScanningChrome();
  renderActionDock("");
  renderScanningOrb(
    tr("正在对照已安装软件列表...", "Matching Against Installed Apps..."),
    tr("严格排除系统组件与全部代理软件，只列举孤立遗留数据", "Protects system components & proxies; flags orphaned folders only"),
    async () => {
      await cancelActiveScan(true, token.scanId);
      if (epoch !== state.viewEpoch || state.view !== "leftovers" || state.appsSubTab !== "leftovers") {
        return;
      }
      renderLeftoversView();
      showToast(tr("已停止当前比对", "Scan stopped"));
    },
    target,
    {
      emblemKey: "apps",
      stages: [
        tr("正在盘点当前所有已安装应用 Bundle ID", "Indexing installed app Bundle IDs"),
        tr("正在交叉比对支持目录与沙盒容器", "Comparing ~/Library support & containers"),
        tr("正在按活跃度过滤并锁定系统及代理配置", "Filtering recent activity & locking proxies"),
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
