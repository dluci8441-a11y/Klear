/* Shared user actions, trash/restore modals, preferences, exclusions, and image lightbox. */
import { api, icons, state, runtime, appHooks, normSearch, isModalOpen } from "./state.js";
import { tr, getCurrentLang, localizeDynamicText } from "./i18n.js";
import {
  escapeHtml,
  copyPlainText,
  openModal,
  closeModal,
  showToast,
  formatSize,
  formatFriendlyTime,
  formatPathBreadcrumb,
  bindDebouncedSearch,
  applyPreferencesToDOM,
  saveAndApplyPreferences,
  syncPreferencesModalControls,
  invalidateAfterDataMutation,
  markRestoredPaths,
  animateCountUp,
  prefersReducedMotion,
  sleep,
  syncAllSegIndicators,
} from "./ui.js";

export async function quickLookByPath(path) {
  if (!path) return;
  if (typeof api.quickLook !== "function") {
    showToast(tr("当前运行环境不支持快速预览", "Quick Look is not supported here"));
    return;
  }
  try {
    await api.quickLook(path);
  } catch (err) {
    showToast((err && err.message) || tr("无法预览该文件", "Unable to preview this file"));
  }
}

export async function revealByPath(path) {
  try {
    await api.revealPath(path);
    showToast(tr("已在访达中定位", "Revealed in Finder"));
  } catch (err) {
    showToast(err.message);
  }
}

export async function excludeByPath(path, reloadFn) {
  try {
    await api.addExclusion(path, tr("用户手动加入永久排除", "Added manually to exclusions"));
    showToast(tr("已加入永久排除列表", "Added to permanent exclusions"));
    if (reloadFn) await reloadFn();
  } catch (err) {
    showToast(err.message);
  }
}

export function buildDryRunTrashPlanText(items, totalBytes = 0) {
  const safeItems = Array.isArray(items) ? items : [];
  const header = tr(
    `# Klear 待移入废纸篓路径清单（Dry-Run 审阅）\n# 项数：${safeItems.length} · 预计释放：${formatSize(totalBytes)} · 所有项目仅移入 macOS 废纸篓`,
    `# Klear Dry-Run Trash Plan\n# Items: ${safeItems.length} · Estimated Size: ${formatSize(totalBytes)} · Moves safely to macOS Trash only`
  );
  const lines = safeItems.map((it, idx) => {
    const sz = typeof it.size_bytes === "number" && Number.isFinite(it.size_bytes) ? `[${formatSize(it.size_bytes)}] ` : "";
    return `${idx + 1}. ${sz}${it.path || it.name || ""}`;
  });
  return `${header}\n\n${lines.join("\n")}\n`;
}

export function confirmTrashItems(items, onConfirm, modalOpts = {}) {
  const hasSize = items.some(
    (i) => typeof i.size_bytes === "number" && Number.isFinite(i.size_bytes)
  );
  const totalBytes = items.reduce((sum, i) => sum + (Number(i.size_bytes) || 0), 0);
  const modalTitle = hasSize
    ? tr(`确认移入废纸篓（共 ${items.length} 项 · 预计 ${formatSize(totalBytes)}）`, `Move ${items.length} Items to Trash (${formatSize(totalBytes)})`)
    : tr(`确认移入废纸篓（共 ${items.length} 项）`, `Move ${items.length} Items to Trash`);
  const renderDryRunRows = (expanded) => {
    const limit = expanded ? Math.min(items.length, 200) : 20;
    const rowsHtml = items
      .slice(0, limit)
      .map((i) => `<div class="cmd-box">${escapeHtml(i.name)} — ${escapeHtml(formatPathBreadcrumb(i.path))}</div>`)
      .join("");
    const remaining = items.length - limit;
    const extraHtml =
      remaining > 0
        ? `<div class="muted" style="margin-top:4px;">${tr(`... 另有 ${remaining} 项（可导出完整 .txt 清单核对全部路径）`, `... and ${remaining} more (export full .txt list to inspect every path)`)}</div>`
        : "";
    return `${rowsHtml}${extraHtml}`;
  };
  const expandBtnHtml =
    items.length > 20
      ? `<button type="button" class="btn btn-sm" id="btn-dryrun-expand">${tr(`展开查看全部 (${items.length})`, `Show All (${items.length})`)}</button>`
      : "";
  openModal(
    modalTitle,
    `
      <p>${tr("所有选定项目都将安全移入 <strong>macOS 废纸篓</strong>（100% 可在访达中还原，绝不永久销毁）。移入前将自动复核文件是否被占用。", "Selected items will move safely to <strong>macOS Trash</strong> (100% restorable in Finder, never permanently deleted). File occupancy is verified first.")}</p>
      <div class="dryrun-toolbar">
        <span class="muted" style="font-size:12px;">${tr("清理前清单审阅 (Dry-Run)", "Pre-Trash Path Review (Dry-Run)")}</span>
        <div class="dryrun-actions">
          ${expandBtnHtml}
          <button type="button" class="btn btn-sm" id="btn-dryrun-copy">${icons.copy} ${tr("复制路径清单", "Copy Paths")}</button>
          <button type="button" class="btn btn-sm" id="btn-dryrun-export">${icons.folderOpen} ${tr("导出清单 (.txt)", "Export .txt")}</button>
        </div>
      </div>
      <div class="dryrun-list-wrap" id="dryrun-list-wrap">${renderDryRunRows(false)}</div>
    `,
    `
      <button class="btn" id="modal-cancel-btn">${tr("取消", "Cancel")}</button>
      <button class="btn btn-danger" id="modal-confirm-trash">${tr("确认移入废纸篓", "Move to Trash")}</button>
    `,
    "",
    modalOpts
  );
  let isBusy = false;
  let isExpanded = false;
  const cancelBtn = document.getElementById("modal-cancel-btn");
  const confirmBtn = document.getElementById("modal-confirm-trash");
  const dryCopyBtn = document.getElementById("btn-dryrun-copy");
  const dryExportBtn = document.getElementById("btn-dryrun-export");
  const dryExpandBtn = document.getElementById("btn-dryrun-expand");

  if (dryExpandBtn) {
    dryExpandBtn.onclick = () => {
      if (isBusy) return;
      isExpanded = !isExpanded;
      const wrap = document.getElementById("dryrun-list-wrap");
      if (wrap) wrap.innerHTML = renderDryRunRows(isExpanded);
      dryExpandBtn.textContent = isExpanded
        ? tr("收起预览", "Show Fewer")
        : tr(`展开查看全部 (${items.length})`, `Show All (${items.length})`);
    };
  }
  if (dryCopyBtn) {
    dryCopyBtn.onclick = async () => {
      if (isBusy) return;
      const ok = await copyPlainText(buildDryRunTrashPlanText(items, totalBytes));
      showToast(
        ok
          ? tr(`已复制全部 ${items.length} 条待清理路径清单`, `Copied all ${items.length} paths to clipboard`)
          : tr("无法写入剪贴板，请改用「导出清单」", "Clipboard unavailable — use Export .txt instead")
      );
    };
  }
  if (dryExportBtn) {
    dryExportBtn.onclick = async () => {
      if (isBusy) return;
      const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
      const content = buildDryRunTrashPlanText(items, totalBytes);
      if (typeof api.saveExportFile === "function") {
        const res = await api.saveExportFile(`klear-trash-plan-${stamp}.txt`, content, "text/plain;charset=utf-8");
        if (res && res.cancelled) return;
        if (res && res.ok) {
          showToast(tr(`已导出待清理路径清单（共 ${items.length} 项）`, `Exported path list (${items.length} items)`));
          return;
        }
      }
      const ok = await copyPlainText(content);
      showToast(ok ? tr("已复制完整清单到剪贴板", "Copied full path list to clipboard") : tr("导出清单失败", "Failed to export path list"));
    };
  }

  cancelBtn.onclick = () => {
    if (!isBusy) closeModal();
  };
  confirmBtn.onclick = async () => {
    if (isBusy) return;
    isBusy = true;
    cancelBtn.disabled = true;
    confirmBtn.disabled = true;
    if (dryCopyBtn) dryCopyBtn.disabled = true;
    if (dryExportBtn) dryExportBtn.disabled = true;
    if (dryExpandBtn) dryExpandBtn.disabled = true;
    confirmBtn.innerHTML = `<span class="btn-spinner"></span> ${tr("正在安全移入废纸篓...", "Moving to Trash...")}`;
    const body = document.getElementById("modal-body");
    if (body && !document.getElementById("trash-progress-box")) {
      const box = document.createElement("div");
      box.id = "trash-progress-box";
      box.className = "trash-progress-box";
      box.innerHTML = `
        <div style="display:flex; justify-content:space-between; font-size:12.4px; color:var(--text-secondary);">
          <span>${tr("正在核验文件占用并移入 macOS 废纸篓...", "Verifying occupancy and moving to macOS Trash...")}</span>
          <span class="tabular">${tr(`共 ${items.length} 项`, `${items.length} items`)}</span>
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
      showToast(err.message || tr("操作未能完成", "Action could not be completed"));
    }
  };
}

export function showCombinedReceipt(receipts, afterReloadFn = null) {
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
    tr("清理完成报告", "Cleanup Receipt"),
    `
      <div class="banner ${totalBlocked > 0 ? "banner-warn" : "banner-success"}">
        <div style="display:flex; align-items:center; gap:10px;">
          <span style="color:var(--green); display:inline-flex;">${icons.checkAnimated}</span>
          <div class="tabular">${tr(`已安全移入废纸篓 <strong>${totalTrashed}</strong> 项 (<strong id="receipt-reclaimed-count">0 B</strong>) · 安全保护拦截 <strong>${totalBlocked}</strong> 项`, `Moved <strong>${totalTrashed}</strong> items to Trash (<strong id="receipt-reclaimed-count">0 B</strong>) · Blocked <strong>${totalBlocked}</strong> protected items`)}</div>
        </div>
      </div>
      ${
        anyNeedsFda
          ? `
            <div class="banner banner-warn" style="margin-top:8px; justify-content:space-between; gap:10px; flex-wrap:wrap;">
              <span class="muted">${tr("未授予「完全磁盘访问权限」，上述项目已安全移入系统废纸篓但暂无法自动记录还原路径；授权后需重启 Klear 生效。", "Full Disk Access was not granted — items are in Trash, but automatic restore paths couldn't be recorded.")}</span>
              <button class="btn btn-sm" id="btn-receipt-open-fda">${tr("前往系统设置授权", "Open System Settings")}</button>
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
              <div class="muted">${escapeHtml(localizeDynamicText(x.reason || ""))}</div>
            </div>
            <span class="badge ${x.status === "trashed" ? "badge-green" : "badge-red"}">${
            x.status === "trashed" ? tr("已入废纸篓", "Trashed") : tr("已拦截", "Blocked")
          }</span>
          </div>
        `
        )
        .join("")}
    `,
    `
      <button class="btn" id="modal-open-trash">${icons.trashOpen} ${tr("打开废纸篓", "Open Trash")}</button>
      <button class="btn btn-primary" id="modal-ok-receipt">${tr("完成", "Done")}</button>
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
        showToast(tr("已打开系统设置「完全磁盘访问权限」，请勾选 Klear 并重启 Klear 使权限生效", "Opened Full Disk Access settings — enable Klear and relaunch"));
      } catch (err) {
        showToast((err && err.message) || tr("无法打开系统设置", "Could not open System Settings"));
      }
    };
  }
  document.getElementById("modal-open-trash").onclick = async () => {
    try {
      const res = await api.openTrash();
      showToast(res.message || tr("已在访达中打开废纸篓", "Opened Trash in Finder"));
    } catch (e) {
      showToast(e.message);
    }
  };
  document.getElementById("modal-ok-receipt").onclick = () => closeModal();
}

export async function openExclusionsModal() {
  runtime.exclusionsModalGen += 1;
  const myGen = runtime.exclusionsModalGen;
  const isExclStillOpen = () => myGen === runtime.exclusionsModalGen && isModalOpen();
  openModal(tr("永久排除列表", "Permanent Exclusions"), `<div class="muted">${tr("加载中...", "Loading...")}</div>`);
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
                <div class="muted tabular">${tr("添加于", "Added")} ${escapeHtml(formatFriendlyTime(item.added_at))}</div>
              </div>
              <button class="btn btn-sm" data-del-excl="${idx}">${tr("移除", "Remove")}</button>
            </div>
          `
          )
          .join("")
      : `<div class="empty-state">${tr("暂无永久排除路径", "No permanent exclusions yet")}</div>`;
    body.querySelectorAll("[data-del-excl]").forEach((btn) => {
      btn.onclick = async () => {
        const item = data.items[Number(btn.dataset.delExcl)];
        if (!item) return;
        try {
          await api.deleteExclusion(item.real_path || item.path);
          showToast(tr("已从排除列表移除", "Removed from exclusions"));
          if (isExclStillOpen()) openExclusionsModal();
        } catch (err) {
          showToast((err && err.message) || tr("移除排除项失败", "Failed to remove exclusion"));
        }
      };
    });
  } catch (err) {
    if (!isExclStillOpen()) return;
    document.getElementById("modal-body").innerHTML = `<div class="banner banner-danger">${escapeHtml(err.message)}</div>`;
  }
}

export async function openHistoryModal() {
  runtime.historyModalGen += 1;
  const myGen = runtime.historyModalGen;
  const isHistoryStillOpen = () => {
    const bd = document.getElementById("modal-backdrop");
    return myGen === runtime.historyModalGen && bd && !bd.classList.contains("hidden");
  };

  openModal(
    tr("清理回执记录", "Cleanup Receipts & Restore"),
    `<div class="muted">${tr("加载中...", "Loading...")}</div>`,
    `<button class="btn btn-sm" id="btn-history-close">${tr("关闭", "Close")}</button>`,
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
      auto_cleanup: tr("安全缓存清理", "Junk & Caches"),
      proxy_log_cleanup: tr("代理日志清理", "Proxy Logs"),
      chat_cleanup: tr("聊天工具专清", "Chat Cleaner"),
      ai_model_cleanup: tr("AI 模型专清", "AI Models Cleaner"),
      dev_artifact_cleanup: tr("项目构建专清", "Dev Artifacts"),
      leftover_cleanup: tr("已删软件残余", "App Leftovers"),
      app_uninstall: tr("软件完整卸载", "App Uninstaller"),
      launch_agent_cleanup: tr("开机自启项清理", "Launch Agents"),
      manual_space: tr("大文件整理", "Space Organizer"),
      manual_duplicate: tr("重复文件清理", "Duplicates"),
    };

    const buildScopeInvalidation = (scope) => ({
      invalidateCleanup: true,
      invalidateOverview: true,
      invalidateSpace: !scope || scope === "manual_space" || scope === "dev_artifact_cleanup",
      invalidateDuplicates: !scope || scope === "manual_duplicate",
      invalidateApps: !scope || scope === "app_uninstall",
      invalidateLeftovers: !scope || scope === "leftover_cleanup",
      invalidateLaunchAgents: !scope || scope === "launch_agent_cleanup",
      invalidateDevArtifacts: !scope || scope === "dev_artifact_cleanup",
      invalidateAiModels: !scope || scope === "ai_model_cleanup",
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
          <span>${tr(`累计执行 <strong class="tabular">${records.length}</strong> 批清理 · 共 <strong class="tabular">${totalTrashedItems}</strong> 项 · 累计安全释放 <strong class="tabular">${escapeHtml(formatSize(totalReclaimedBytes))}</strong>`, `<strong>${records.length}</strong> batches · <strong>${totalTrashedItems}</strong> items · Reclaimed <strong class="tabular">${escapeHtml(formatSize(totalReclaimedBytes))}</strong>`)}</span>
          <span class="tabular">${tr(`可还原 <strong>${totalRestorable}</strong> 项 · 已还原 <strong>${totalRestored}</strong> 项`, `Restorable <strong>${totalRestorable}</strong> · Restored <strong>${totalRestored}</strong>`)}</span>
        </div>
        <div class="history-filter-bar">
          <input class="text-input" id="history-search-input" value="${escapeHtml(state.historyQuery || "")}" placeholder="${tr("搜索文件名、原路径、回执号或清理类型…", "Filter by file name, path, receipt ID or type…")}" />
          <label class="toggle-pill" title="${tr("仅显示仍在废纸篓中且可一键还原的记录", "Show only restorable items still in Trash")}">
            <input type="checkbox" id="cb-history-restorable-only" ${state.historyRestorableOnly ? "checked" : ""} />
            <span>${tr("仅看可还原", "Restorable only")}</span>
          </label>
        </div>
      </div>
      <div class="trash-modal-scroll" id="history-list-slot"></div>
    `;

    footerEl.innerHTML = `
      <button class="btn btn-sm" id="btn-history-refresh">${icons.refresh} ${tr("刷新", "Refresh")}</button>
      <button class="btn btn-primary btn-sm" id="btn-history-close">${tr("关闭", "Close")}</button>
    `;

    const renderHistoryList = () => {
      const listSlot = document.getElementById("history-list-slot");
      if (!listSlot) return;
      const q = normSearch(state.historyQuery).trim();
      const restOnly = Boolean(state.historyRestorableOnly);

      if (!records.length) {
        listSlot.innerHTML = `<div class="empty-state">${tr("暂无清理记录", "No cleanup receipts yet")}</div>`;
        return;
      }

      const matchedCards = records
        .map((h, hIdx) => {
          const scopeLabel = scopeMap[h.scope] || tr("安全清理", "Safe Cleanup");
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
            ? `<button class="btn btn-sm" data-hist-batch-restore="${hIdx}">${icons.undo} ${tr(`整批一键还原 (${restorablePairs.length})`, `Restore Batch (${restorablePairs.length})`)}</button>`
            : "";

          const itemsRowsHtml = visiblePairs
            .map(({ it, iIdx }) => {
              const orig = it.original_path || it.path || "";
              let actionHtml = `<span class="badge badge-muted">${tr("早期记录", "Legacy Receipt")}</span>`;
              if (it.restored) {
                actionHtml = `<span class="badge badge-green">${tr("已还原", "Restored")}</span>`;
              } else if (it.can_restore && it.trash_path) {
                actionHtml = `
                  <button class="btn btn-sm" data-hist-restore="${hIdx}:${iIdx}">${icons.undo} ${tr("一键还原", "Restore")}</button>
                  <button class="icon-action-btn" data-hist-trash="${hIdx}:${iIdx}" title="${tr("在废纸篓中查看", "Show in Trash")}">${icons.folder} <span>${tr("废纸篓中查看", "View in Trash")}</span></button>
                `;
              } else if (it.needs_fda) {
                actionHtml = `<button class="btn btn-sm" data-hist-open-fda="1" title="${tr("移入时缺少完全磁盘访问权限，请前往授权并重启 Klear 后再手动放回", "Moved without Full Disk Access; grant FDA & relaunch Klear or restore via Finder Trash")}">${tr("需完全磁盘访问权限", "Needs Full Disk Access")}</button>`;
              } else if (it.restore_available === false) {
                actionHtml = `<span class="badge badge-muted" title="${tr("外接磁盘废纸篓或受限目标请直接在访达废纸篓中放回", "Put back via Finder Trash (external drive or protected destination)")}">${tr("外接盘废纸篓（请在访达放回）", "External Trash (Finder)")}</span>`;
              } else if (it.trash_path) {
                actionHtml = `<span class="badge badge-muted">${tr("已不在废纸篓", "Not in Trash")}</span>`;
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
                  <span class="badge badge-green">${escapeHtml(tr(`${h.trashed_count} 项 · ${h.reclaimed_human}`, `${h.trashed_count} items · ${h.reclaimed_human}`))}</span>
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
        ? `<div class="load-more-row" style="margin-top:4px;"><button class="btn btn-sm" id="btn-history-more">${tr(`展开更多回执 (还有 ${matchedCards.length - visibleCards.length} 批)`, `Show More Receipts (${matchedCards.length - visibleCards.length} remaining)`)}</button></div>`
        : "";

      listSlot.innerHTML = visibleCards.length
        ? `${visibleCards.join("")}${moreHistHtml}`
        : `<div class="empty-state">${tr("当前筛选条件下暂无匹配的回执记录", "No cleanup receipts match the current filter")}</div>`;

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
          btn.innerHTML = `<span class="btn-spinner"></span> ${tr("批量还原中...", "Restoring...")}`;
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
              if (!firstErr) firstErr = (err && err.message) || tr("部分项目还原失败", "Some items failed to restore");
            }
          }
          if (restoredPaths.length) markRestoredPaths(restoredPaths);
          invalidateAfterDataMutation(buildScopeInvalidation(rec.scope));
          if (state.view === "overview") (appHooks.loadOverview ? appHooks.loadOverview() : Promise.resolve());
          showToast(
            restoredCnt === targets.length
              ? tr(`已整批还原 ${restoredCnt} 项至原位置`, `Restored ${restoredCnt} items to original locations`)
              : restoredCnt > 0
                ? tr(`已还原 ${restoredCnt} / ${targets.length} 项（${firstErr}）`, `Restored ${restoredCnt} / ${targets.length} (${firstErr})`)
                : firstErr || tr("整批还原失败", "Batch restore failed")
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
          btn.innerHTML = `<span class="btn-spinner"></span> ${tr("还原中...", "Restoring...")}`;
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
            if (state.view === "overview") (appHooks.loadOverview ? appHooks.loadOverview() : Promise.resolve());
            showToast(res.message || tr("已安全还原至原位置", "Restored to original location"));
            if (isHistoryStillOpen()) {
              await openHistoryModal();
            }
          } catch (err) {
            showToast(err.message || tr("还原失败", "Restore failed"));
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
            showToast(tr("已打开系统设置「完全磁盘访问权限」，请勾选 Klear 并重启 Klear 使权限生效", "Opened Full Disk Access settings — enable Klear and relaunch"));
          } catch (err) {
            showToast((err && err.message) || tr("无法打开系统设置", "Could not open System Settings"));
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

export async function openTrashInspectorModal() {
  runtime.trashModalGen += 1;
  const myGen = runtime.trashModalGen;
  const isTrashStillOpen = () => myGen === runtime.trashModalGen && isModalOpen();
  openModal(
    tr("废纸篓大户透视（Top 30）", "Trash Inspector (Top 30)"),
    `<div class="muted">${tr("正在扫描废纸篓大体积项目…", "Scanning largest items in Trash…")}</div>`,
    `<button class="btn btn-sm" id="btn-trash-modal-close">${tr("关闭", "Close")}</button>`,
    "modal-trash"
  );
  const closeInitBtn = document.getElementById("btn-trash-modal-close");
  if (closeInitBtn) closeInitBtn.onclick = () => closeModal();

  if (typeof api.inspectTrash !== "function") {
    document.getElementById("modal-body").innerHTML = `<div class="banner banner-danger">${tr("当前环境不支持废纸篓透视", "Trash inspector is unavailable in this environment")}</div>`;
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
            <strong>${tr("读取废纸篓需要「完全磁盘访问权限」", "Full Disk Access Required to Inspect Trash")}</strong>
            <div class="muted" style="margin-top:3px;">${tr("macOS 受系统隐私保护限制，未授权时无法直接列举 ~/.Trash 文件或记录一键还原路径。请前往系统设置授权并重启 Klear 后生效。", "macOS TCC restricts reading ~/.Trash without Full Disk Access. Grant access in System Settings and restart Klear.")}</div>
          </div>
          <button class="btn btn-sm" id="btn-trash-open-fda">${tr("打开系统设置", "Open System Settings")}</button>
        </div>
      `
      : items.length
      ? items
          .map((it, idx) => {
            const barPct = Math.max(2, Math.min(100, Number(it.percent) || 0));
            const sourceBadge =
              it.source === "klear"
                ? `<span class="badge badge-blue">${tr("Klear 清理", "Klear")}</span>`
                : `<span class="badge badge-muted">${tr("外部移入", "External")}</span>`;
            const actionHtml =
              it.can_restore && it.receipt_id
                ? `
                  <button class="btn btn-sm" data-trash-restore="${idx}">${icons.undo} ${tr("一键还原", "Restore")}</button>
                  <button class="icon-action-btn" data-trash-reveal="${idx}" title="${tr("在访达中定位", "Reveal in Finder")}">${icons.folder} <span>${tr("定位", "Reveal")}</span></button>
                `
                : `<button class="icon-action-btn" data-trash-reveal="${idx}" title="${tr("在访达中定位", "Reveal in Finder")}">${icons.folder} <span>${tr("在访达中定位", "Reveal in Finder")}</span></button>`;

            return `
              <div class="history-item-row" style="padding:9px 2px;">
                <div style="min-width:0; flex:1;">
                  <div style="display:flex; align-items:center; gap:7px; flex-wrap:wrap;">
                    <strong style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:340px;" title="${escapeHtml(it.name)}">${escapeHtml(it.name)}</strong>
                    ${it.is_dir ? `<span class="badge badge-muted">${tr("文件夹", "Folder")}</span>` : ""}
                    ${sourceBadge}
                    <span class="tabular" style="font-weight:620;">${escapeHtml(it.size_human || "")}</span>
                    <span class="muted tabular">(${Number(it.percent || 0).toFixed(1)}%)</span>
                  </div>
                  <div class="trash-item-bar-track">
                    <div class="trash-item-bar-fill" style="width:${barPct}%;"></div>
                  </div>
                  <div class="muted tabular" style="font-size:11.2px; margin-top:3px;">
                    ${tr("移入时间：", "Trashed: ")}${escapeHtml(formatFriendlyTime(it.trashed_at))}${
                      it.original_path ? ` · ${tr("原位置：", "Original: ")}${escapeHtml(formatPathBreadcrumb(it.original_path))}` : ""
                    }
                  </div>
                </div>
                <div class="history-item-actions">${actionHtml}</div>
              </div>
            `;
          })
          .join("")
      : `<div class="empty-state">${tr("废纸篓当前为空，暂无占用项目。", "Trash is currently empty.")}</div>`;

    bodyEl.innerHTML = `
      <div class="trash-modal-top">
        <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap;">
          <div>
            <strong>${tr("废纸篓总占用：", "Total Trash Size: ")}</strong><span class="tabular" style="font-weight:700;">${escapeHtml(needsFda ? tr("需授权", "Needs FDA") : (data && data.total_human) || "0 B")}</span>
            ${
              needsFda
                ? `<span class="muted">${tr("（授权并重启 Klear 后可查看明细与一键还原）", "(Grant access and restart Klear to inspect items)")}</span>`
                : `<span class="muted tabular">${tr(`（共 ${Number((data && data.total_count) || 0)} 项，展示前 ${items.length} 大占用项）`, `(${Number((data && data.total_count) || 0)} total, showing top ${items.length})`)}</span>`
            }
          </div>
        </div>
        <div class="muted" style="margin-top:4px;">${tr("仅由 Klear 清理移入且保留回执的记录支持「一键还原」，外部移入项仅支持在访达中定位。本工具绝不提供永久清空按钮，如需释放空间请前往访达废纸篓确认清空。", "Only items moved by Klear with a saved receipt support 1-click restore. Klear never offers an auto-empty Trash button; empty Trash manually in Finder when ready.")}</div>
      </div>
      <div class="trash-modal-scroll">${rowsHtml}</div>
    `;

    footerEl.innerHTML = `
      <button class="btn btn-sm" id="btn-trash-modal-refresh">${icons.refresh} ${tr("刷新", "Refresh")}</button>
      <button class="btn btn-primary btn-sm" id="btn-trash-modal-finder">${icons.folderOpen} ${tr("打开访达废纸篓确认清空", "Open Trash in Finder")}</button>
      <button class="btn btn-sm" id="btn-trash-modal-close">${tr("关闭", "Close")}</button>
    `;

    const fdaTrashBtn = document.getElementById("btn-trash-open-fda");
    if (fdaTrashBtn) {
      fdaTrashBtn.onclick = () =>
        api
          .openFdaSettings()
          .then(() => showToast(tr("请前往系统设置授予完全磁盘访问权限", "Grant Full Disk Access in System Settings")))
          .catch(() => showToast(tr("未能打开系统设置", "Could not open System Settings")));
    }

    bodyEl.querySelectorAll("[data-trash-restore]").forEach((btn) => {
      btn.onclick = async () => {
        const it = items[Number(btn.dataset.trashRestore)];
        if (!it || !it.can_restore || !it.receipt_id) return;
        btn.disabled = true;
        btn.innerHTML = `<span class="btn-spinner"></span> ${tr("还原中...", "Restoring...")}`;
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
            invalidateDevArtifacts: true,
            invalidateAiModels: true,
          });
          showToast((res && res.message) || tr("已安全还原至原位置", "Restored to original location"));
          if (state.view === "overview") (appHooks.loadOverview ? appHooks.loadOverview() : Promise.resolve());
          if (isTrashStillOpen()) await openTrashInspectorModal();
        } catch (err) {
          showToast((err && err.message) || tr("还原失败", "Restore failed"));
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
          showToast((res && res.message) || tr("已在访达中打开废纸篓", "Opened Trash in Finder"));
        } catch (err) {
          showToast((err && err.message) || tr("未能打开废纸篓", "Failed to open Trash"));
        }
      };
    }
    const closeBtn = document.getElementById("btn-trash-modal-close");
    if (closeBtn) closeBtn.onclick = () => closeModal();
  } catch (err) {
    if (!isTrashStillOpen()) return;
    document.getElementById("modal-body").innerHTML = `<div class="banner banner-danger">${escapeHtml((err && err.message) || tr("扫描废纸篓失败", "Failed to inspect Trash"))}</div>`;
  }
}

export async function exportConfigBackup() {
  try {
    const data = await api.exportConfig();
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    const fname = `klear-config-${stamp}.json`;
    const res = await api.saveExportFile(fname, JSON.stringify(data, null, 2), "application/json;charset=utf-8");
    if (res && res.cancelled) return;
    if (res && res.ok) {
      showToast(tr("已导出 Klear 偏好与排除规则配置", "Exported Klear config & exclusions"));
    } else {
      showToast((res && res.error) || tr("导出配置失败", "Failed to export config"));
    }
  } catch (err) {
    showToast((err && err.message) || tr("导出配置失败", "Failed to export config"));
  }
}

export async function exportDiagnosticReportFile(format = "markdown") {
  try {
    const data = await api.exportDiagnosticReport(format);
    const fname = (data && data.filename) || `klear-report.${format === "json" ? "json" : "md"}`;
    const mime = format === "json" ? "application/json;charset=utf-8" : "text/markdown;charset=utf-8";
    const res = await api.saveExportFile(fname, (data && data.content) || "", mime);
    if (res && res.cancelled) return;
    if (res && res.ok) {
      showToast(tr("已导出脱敏体检报告（不含用户名与个人目录）", "Exported privacy-sanitized diagnostic report"));
    } else {
      showToast((res && res.error) || tr("导出体检报告失败", "Failed to export report"));
    }
  } catch (err) {
    showToast((err && err.message) || tr("导出体检报告失败", "Failed to export report"));
  }
}

export function openPreferencesModal() {
  const accents = [
    { id: "blue", label: tr("经典蓝", "Blue"), color: "#0071e3" },
    { id: "graphite", label: tr("石墨灰", "Graphite"), color: "#586374" },
    { id: "green", label: tr("森屿绿", "Green"), color: "#1e8e4e" },
    { id: "amber", label: tr("琥珀金", "Amber"), color: "#c87000" },
    { id: "purple", label: tr("星云紫", "Purple"), color: "#7b4dff" },
  ];
  const p = state.prefs;
  const appVersionLabel = escapeHtml((state.overview && state.overview.app_version) || "1.8.0");

  const renderPinnedChipsHtml = (dirs) => {
    if (!dirs || !dirs.length) {
      return `<div class="pref-hint">${tr("尚未钉选快捷目录，可在「空间透视」路径栏点击图钉图标钉选（最多 2 个）。", "No pinned folders yet. Use the folder menu in Space Lens to pin up to 2 folders.")}</div>`;
    }
    return `
      <div style="display:flex; gap:8px; flex-wrap:wrap;">
        ${dirs
          .map(
            (dir, idx) => `
              <span class="badge badge-muted btn-pinned-dir" title="${escapeHtml(dir)}">
                <span class="mono">${escapeHtml(formatPathBreadcrumb(dir))}</span>
                <button class="pin-remove-x" data-pref-unpin="${idx}" title="${tr("移除钉选", "Unpin")}">×</button>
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
          <div class="pref-label">${tr("界面语言", "Language")}</div>
          <div class="pref-hint">${tr("支持实时切换中文 / English（菜单栏同步切换）", "Switch between English and Simplified Chinese live")}</div>
        </div>
        <div class="seg-control" id="pref-lang-seg">
          <button class="seg-btn ${(p.language || "system") === "system" ? "active" : ""}" data-pref-lang="system">${tr("跟随系统", "System")}</button>
          <button class="seg-btn ${p.language === "zh-CN" ? "active" : ""}" data-pref-lang="zh-CN">简体中文</button>
          <button class="seg-btn ${p.language === "en" ? "active" : ""}" data-pref-lang="en">English</button>
        </div>
      </div>
    </div>

    <div class="pref-group">
      <div class="pref-row">
        <div>
          <div class="pref-label">${tr("外观模式", "Appearance")}</div>
          <div class="pref-hint">${tr("支持实时跟随 macOS 深色/浅色切换", "Follows macOS Light or Dark appearance")}</div>
        </div>
        <div class="seg-control" id="pref-theme-seg">
          <button class="seg-btn ${p.theme_mode === "system" ? "active" : ""}" data-pref-theme="system">${tr("跟随系统", "System")}</button>
          <button class="seg-btn ${p.theme_mode === "light" ? "active" : ""}" data-pref-theme="light">${tr("浅色", "Light")}</button>
          <button class="seg-btn ${p.theme_mode === "dark" ? "active" : ""}" data-pref-theme="dark">${tr("暗色", "Dark")}</button>
        </div>
      </div>
    </div>

    <div class="pref-group">
      <div class="pref-label">${tr("强调色", "Accent Color")}</div>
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
      <div class="pref-hint">${tr("仅调整主按钮与选中态强调色，红/黄/绿安全语义色始终固定不变。", "Adjusts primary controls only; red/amber/green safety semantics stay fixed.")}</div>
    </div>

    <div class="pref-group">
      <div class="pref-row">
        <div>
          <div class="pref-label">${tr("列表密度", "List Density")}</div>
          <div class="pref-hint">${tr("紧凑模式可在同屏浏览更多扫描条目", "Compact fits more items per screen")}</div>
        </div>
        <div class="seg-control" id="pref-density-seg">
          <button class="seg-btn ${p.density === "comfortable" ? "active" : ""}" data-pref-density="comfortable">${tr("舒适", "Comfortable")}</button>
          <button class="seg-btn ${p.density === "compact" ? "active" : ""}" data-pref-density="compact">${tr("紧凑", "Compact")}</button>
        </div>
      </div>
    </div>

    <div class="pref-group">
      <div class="pref-row">
        <div>
          <div class="pref-label">${tr("大文件速查阈值", "Large File Threshold")}</div>
          <div class="pref-hint">${tr("用于「空间透视 → 大文件速查」扫描筛选", "Minimum size used in Space Lens → Large Files")}</div>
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
          <div class="pref-label">${tr("本机称呼（可选）", "Greeting Name (Optional)")}</div>
          <div class="pref-hint">${tr("在智能体检首页显示随时段变化的简洁问候，仅保存在本机", "Shown in Smart Scan hero greeting; stored locally only")}</div>
        </div>
        <input class="text-input" id="pref-display-name" maxlength="32" value="${escapeHtml(p.display_name || "")}" placeholder="${tr("例如 Alex（留空不显示）", "e.g. Alex (leave blank to hide)")}" style="max-width:220px;" />
      </div>
    </div>

    <div class="pref-group">
      <div class="pref-label">${tr("空间分析已钉选目录", "Pinned Space Lens Folders")}</div>
      <div id="pref-pinned-wrap">${renderPinnedChipsHtml(p.pinned_space_dirs)}</div>
    </div>

    <div class="pref-group">
      <div class="pref-row">
        <div>
          <div class="pref-label">${tr("配置迁移与脱敏诊断报告", "Config Backup & Sanitized Report")}</div>
          <div class="pref-hint">${tr("可换机迁移偏好与排除列表（自动转为 ~ 相对路径），或导出不含个人隐私的排查报告", "Portable preferences & exclusions (~ relative), plus privacy-redacted diagnostics")}</div>
        </div>
        <div class="pref-backup-actions">
          <button type="button" class="btn btn-sm" id="btn-export-config">${icons.copy} ${tr("导出配置", "Export Config")}</button>
          <button type="button" class="btn btn-sm" id="btn-import-config">${icons.folderOpen} ${tr("导入配置", "Import Config")}</button>
          <input type="file" id="pref-import-file" accept=".json,application/json" style="display:none;" />
          <button type="button" class="btn btn-sm" id="btn-export-report">${icons.shield} ${tr("导出报告 (.md)", "Sanitized Report")}</button>
        </div>
      </div>
    </div>

    <div class="pref-group">
      <div class="pref-row">
        <div>
          <div class="pref-label">${tr("关于与手动检查更新", "About & Manual Update Check")}</div>
          <div class="pref-hint">${tr("零后台静默联网：仅在您手动点击时向 GitHub 查询最新版本", "Zero background polling: checks GitHub Releases only when clicked")}</div>
        </div>
        <div class="pref-update-actions">
          <button type="button" class="btn btn-sm" id="btn-check-update">${icons.refresh} ${tr("检查更新", "Check Updates")}</button>
          <button type="button" class="btn btn-sm" id="btn-open-github">GitHub</button>
        </div>
      </div>
      <div class="pref-update-status muted" id="pref-update-status">Klear v${appVersionLabel} · GPLv3 Open Source</div>
    </div>
  `;

  let prefNameEl = null;
  const commitDisplayName = async () => {
    if (!prefNameEl) return;
    const clean = (prefNameEl.value || "").replace(/[\r\n\t]/g, "").trim().slice(0, 32);
    if (clean !== prefNameEl.value) prefNameEl.value = clean;
    if (clean === (state.prefs.display_name || "")) return;
    await saveAndApplyPreferences({ ...state.prefs, display_name: clean });
    if (state.view === "overview") (appHooks.renderOverview && appHooks.renderOverview());
  };

  openModal(
    tr("偏好设置", "Preferences"),
    bodyHtml,
    `<span class="muted" style="margin-right:auto; font-size:11.6px;">Klear v${appVersionLabel} · ${tr("快捷键 ⌘, 打开 · 更改已自动持久保存至本机", "Shortcut ⌘, · Saved locally")}</span><button class="btn btn-primary btn-sm" id="btn-pref-close">${tr("完成", "Done")}</button>`,
    "modal-prefs",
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

  bodyEl.querySelectorAll("[data-pref-lang]").forEach((btn) => {
    btn.onclick = async () => {
      const nextLang = btn.dataset.prefLang || "system";
      const prevEff = getCurrentLang();
      bodyEl.querySelectorAll("[data-pref-lang]").forEach((b) => b.classList.toggle("active", b === btn));
      syncAllSegIndicators(true);
      await saveAndApplyPreferences({ ...state.prefs, language: nextLang });
      if (getCurrentLang() !== prevEff) {
        openPreferencesModal();
      }
    };
  });

  const checkUpdBtn = document.getElementById("btn-check-update");
  const updStatusEl = document.getElementById("pref-update-status");
  if (checkUpdBtn && updStatusEl) {
    checkUpdBtn.onclick = async () => {
      checkUpdBtn.disabled = true;
      updStatusEl.textContent = tr("正在查询 GitHub Releases 最新版本…", "Checking GitHub Releases…");
      try {
        const res = await api.checkUpdate();
        if (!res || !res.checked) {
          updStatusEl.textContent = tr(
            `未能完成检查：${(res && res.error) || "请确认网络或代理连接"}`,
            `Check failed: ${(res && res.error) || "Check network or proxy"}`
          );
        } else if (res.has_update) {
          const archLabel = res.arch === "arm64" ? "Apple Silicon" : "Intel";
          const pubDate = res.published_at ? String(res.published_at).slice(0, 10) : "";
          const brewCmd = res.brew_upgrade_command || "brew upgrade --cask klear";
          const notesHtml = res.release_notes
            ? `<pre class="pref-update-notes">${escapeHtml(res.release_notes)}</pre>`
            : "";
          const dmgBtnLabel = res.dmg_url
            ? tr(`下载 ${archLabel} (.dmg)`, `Download ${archLabel} (.dmg)`)
            : tr("前往下载更新", "Download Release");
          updStatusEl.innerHTML = `
            <div class="pref-update-card">
              <div class="pref-update-head">
                <span class="badge badge-blue">v${escapeHtml(res.latest_version)}</span>
                <strong>${tr(`发现新版本（当前 v${escapeHtml(res.current_version)}）`, `Update available (current v${escapeHtml(res.current_version)})`)}</strong>
                ${pubDate ? `<span class="muted tabular">${escapeHtml(pubDate)}</span>` : ""}
              </div>
              ${notesHtml}
              <div class="pref-update-cta">
                <button type="button" class="btn btn-sm btn-primary" id="btn-open-release">${dmgBtnLabel}</button>
                <button type="button" class="btn btn-sm" id="btn-copy-brew-upgrade">${icons.copy} ${tr("复制 brew upgrade", "Copy brew upgrade")}</button>
                <button type="button" class="btn btn-sm" id="btn-open-release-notes">${tr("查看发布说明 ↗", "Release Page ↗")}</button>
              </div>
            </div>
          `;
          const relBtn = document.getElementById("btn-open-release");
          if (relBtn) {
            relBtn.onclick = () => {
              api.openReleasePage(res.dmg_url || res.release_url || "").catch(() => {});
            };
          }
          const brewBtn = document.getElementById("btn-copy-brew-upgrade");
          if (brewBtn) {
            brewBtn.onclick = async () => {
              const ok = await copyPlainText(brewCmd);
              showToast(ok ? tr(`已复制「${brewCmd}」`, `Copied "${brewCmd}"`) : brewCmd);
            };
          }
          const notesPageBtn = document.getElementById("btn-open-release-notes");
          if (notesPageBtn) {
            notesPageBtn.onclick = () => {
              api.openReleasePage(res.release_url || "").catch(() => {});
            };
          }
        } else {
          updStatusEl.textContent = tr(
            `已是最新版本 (v${res.current_version})`,
            `You're up to date (v${res.current_version})`
          );
        }
      } catch (err) {
        updStatusEl.textContent = (err && err.message) || tr("检查更新失败", "Update check failed");
      } finally {
        checkUpdBtn.disabled = false;
      }
    };
  }

  const githubBtn = document.getElementById("btn-open-github");
  if (githubBtn) {
    githubBtn.onclick = () => {
      api.openReleasePage("").catch(() => {});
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
      if (state.view === "space") (appHooks.renderSpaceView && appHooks.renderSpaceView());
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
        if (state.view === "space") (appHooks.renderSpaceView && appHooks.renderSpaceView());
      };
    });
  };
  bindUnpinHandlers();

  const exportCfgBtn = document.getElementById("btn-export-config");
  if (exportCfgBtn) exportCfgBtn.onclick = () => exportConfigBackup();
  const exportRepBtn = document.getElementById("btn-export-report");
  if (exportRepBtn) exportRepBtn.onclick = () => exportDiagnosticReportFile("markdown");
  const importCfgBtn = document.getElementById("btn-import-config");
  const importFileEl = document.getElementById("pref-import-file");
  if (importCfgBtn && importFileEl) {
    importCfgBtn.onclick = () => {
      importFileEl.value = "";
      importFileEl.click();
    };
    importFileEl.onchange = async () => {
      const file = importFileEl.files && importFileEl.files[0];
      if (!file) return;
      try {
        const raw = await file.text();
        const parsed = JSON.parse(raw);
        const payload = {
          preferences: parsed && typeof parsed.preferences === "object" ? parsed.preferences : null,
          exclusions: Array.isArray(parsed && parsed.exclusions) ? parsed.exclusions : null,
          mode: "merge",
        };
        const res = await api.importConfig(payload);
        if (res && res.preferences) {
          const prevLang = getCurrentLang();
          applyPreferencesToDOM(res.preferences);
          syncPreferencesModalControls(res.preferences);
          if (getCurrentLang() !== prevLang) {
            openPreferencesModal();
          } else {
            const wrap = document.getElementById("pref-pinned-wrap");
            if (wrap) {
              wrap.innerHTML = renderPinnedChipsHtml(res.preferences.pinned_space_dirs);
              bindUnpinHandlers();
            }
          }
        }
        invalidateAfterDataMutation({ invalidateCleanup: true, invalidateSpace: true, invalidateLeftovers: true });
        showToast(
          tr(
            `已导入配置：新增 ${Number(res.imported_exclusions || 0)} 条排除规则`,
            `Config imported: ${Number(res.imported_exclusions || 0)} exclusion(s) added`
          )
        );
      } catch (err) {
        showToast((err && err.message) || tr("导入配置失败，请检查 JSON 文件", "Failed to import config JSON"));
      }
    };
  }
  syncAllSegIndicators(false);
}


export function openImageLightbox(file, modalOpts = {}) {
  openModal(
    `${tr("图片预览", "Image Preview")} · ${file.name}`,
    `
      <img class="dup-lightbox-img" src="${api.thumbnailUrl(file.path)}" alt="${escapeHtml(file.name)}" />
      <div class="muted" style="text-align:center;">${escapeHtml(formatPathBreadcrumb(file.path))} · ${tr("修改于", "Modified")} ${escapeHtml(formatFriendlyTime(file.mtime_iso))}</div>
      <details class="tech-details">
        <summary>${tr("查看完整路径", "Full Path")}</summary>
        <div class="tech-details-body mono">${escapeHtml(file.path)}</div>
      </details>
    `,
    `
      <button class="btn" id="btn-lightbox-reveal">${icons.folder} ${tr("在访达中定位", "Reveal in Finder")}</button>
      <button class="btn btn-primary" id="btn-lightbox-close">${tr("关闭", "Close")}</button>
    `,
    "",
    modalOpts
  );
  document.getElementById("btn-lightbox-reveal").onclick = () => revealByPath(file.path);
  document.getElementById("btn-lightbox-close").onclick = () => closeModal();
}
