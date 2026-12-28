/* Space Perspective (Sunburst Lens), Large Files Multi-Facet Filter, and Space Trends. */
import { api, icons, charts, state, appHooks, PAGE_SIZE_LARGE_FILES, normSearch, isTrashInProgress, isModalOpen } from "./state.js";
import {
  escapeHtml,
  openModal,
  closeModal,
  showToast,
  formatSize,
  formatFriendlyTime,
  formatPathBreadcrumb,
  beginScanToken,
  isCurrentScan,
  finishScanToken,
  cancelActiveScan,
  renderActionDock,
  renderFdaBanner,
  renderImmersiveStageHtml,
  bindStageParallax,
  renderScanningOrb,
  saveAndApplyPreferences,
  invalidateAfterDataMutation,
  markRestoredPaths,
  animateNumberTween,
  animateRemovedRows,
  applyRestoredRowHighlight,
  syncAllSegIndicators,
  triggerViewEnter,
  closeSpaceDirMenus,
  bindShiftRangeSelect,
  enhanceSearchClearButton,
  copyPlainText,
} from "./ui.js";
import { tr, localizeDynamicText } from "./i18n.js";
import { confirmTrashItems, quickLookByPath, revealByPath, showCombinedReceipt } from "./actions.js";

export async function openFolderForSpaceScan() {
  if (isTrashInProgress()) return;
  if (state.cmdkOpen) (appHooks.closeCommandPalette && appHooks.closeCommandPalette());
  if (isModalOpen()) closeModal({ skipRestoreParent: true });
  const chosen = await api.selectFolder(state.spacePath || "~");
  if (!chosen) return;
  state.spaceSubTab = "lens";
  if (state.view !== "space") {
    await (appHooks.switchView && appHooks.switchView)("space");
  }
  await runSpaceScan(chosen);
}


export function renderSpaceView() {
  loadExternalVolumesAsync(false);
  const actions = document.getElementById("topbar-actions");
  const largeCount =
    state.spaceData && Array.isArray(state.spaceData.large_files)
      ? state.spaceData.large_files.length
      : null;
  const largeTabLabel = largeCount !== null ? `${tr("大文件速查", "Large Files")} (${largeCount})` : tr("大文件速查", "Large Files");
  const showTopRescan = Boolean(state.spaceData && state.spaceSubTab !== "dup");
  actions.innerHTML = `
    ${showTopRescan ? `<button class="btn" id="btn-run-space">${icons.refresh} ${tr("重新分析", "Re-analyze")}</button>` : ""}
    <div class="seg-control">
      <button class="seg-btn ${state.spaceSubTab === "lens" ? "active" : ""}" id="sub-lens">${tr("空间占比分析", "Space Lens")}</button>
      <button class="seg-btn ${state.spaceSubTab === "large" ? "active" : ""}" id="sub-large">${largeTabLabel}</button>
      <button class="seg-btn ${state.spaceSubTab === "dup" ? "active" : ""}" id="sub-dup">${tr("精准找重复文件", "Duplicates")}</button>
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
  else (appHooks.renderDuplicateTab && appHooks.renderDuplicateTab());
  syncAllSegIndicators(true);
}

export function bindSunburstInteractions(container, topEntries) {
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
        tr(`占比 ${pct}%`, `${pct}% share`),
        innerSlice.classList.contains("is-drillable") ? tr("点击深入查看", "Click to drill down") : ""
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
      tr(`占比 ${pct}%`, `${pct}% share`),
      outerSlice.classList.contains("is-drillable") ? tr("点击深入查看", "Click to drill down") : ""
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

export function getActiveSpaceTrend() {
  return (
    (state.spaceData && state.spaceData.space_trend) ||
    (state.overview && state.overview.space_trend) ||
    null
  );
}

export async function loadLocalSnapshots(force = false) {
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
      notice: tr("未能读取本地快照状态", "Unable to read local snapshots"),
    };
  } finally {
    state.snapshotsLoading = false;
    if (epoch === state.viewEpoch && state.view === "space" && state.spaceSubTab === "lens") {
      updateLocalSnapshotSlot();
    }
  }
}

export function bindLocalSnapshotEvents(rootEl) {
  if (!rootEl) return;
  const refreshSnapBtn = rootEl.querySelector("#btn-refresh-snapshots");
  if (refreshSnapBtn) {
    refreshSnapBtn.onclick = () => loadLocalSnapshots(true);
  }
  const thinSnapBtn = rootEl.querySelector("#btn-thin-snapshots");
  if (thinSnapBtn && state.snapshotsData) {
    thinSnapBtn.onclick = () => openThinSnapshotsModal(state.snapshotsData);
  }
  rootEl.querySelectorAll("[data-copy-snap-cmd]").forEach((btn) => {
    btn.onclick = async () => {
      const cmd = btn.getAttribute("data-copy-snap-cmd") || "";
      if (!cmd) return;
      const ok = await copyPlainText(cmd);
      showToast(ok ? tr("已复制快照命令（可在终端粘贴运行）", "Snapshot command copied") : cmd);
    };
  });
}

export function openThinSnapshotsModal(snapData) {
  const cmd = snapData.thin_command || "tmutil thinlocalsnapshots / 10000000000 4";
  const purgeBytes = Number(snapData.purgeable_bytes || 0);
  const purgeHtml =
    purgeBytes > 0
      ? `<div class="muted" style="margin-bottom:8px;">${tr(`当前系统估算可自动回收空间：`, "Estimated auto-reclaimable disk headroom: ")}<strong class="tabular">${escapeHtml(snapData.purgeable_human || formatSize(purgeBytes))}</strong></div>`
      : "";
  openModal(
    tr("安全释放本地快照空间", "Thin APFS Local Snapshots Safely"),
    `
      <p>${tr("本地快照是 macOS 在系统更新或备份前自动留下的隐藏还原点。执行释放命令只会清理可自动重建的本地快照，<strong>绝对不会删除任何个人文件、照片或应用程序</strong>。", "Local snapshots are temporary APFS restore points created before updates or backups. Thinning them only removes rebuildable snapshots and <strong>never deletes personal files, photos, or apps</strong>.")}</p>
      ${purgeHtml}
      <p class="muted">${tr("你可以直接复制终端命令自行审阅执行，或通过 macOS 原生管理员授权窗口一键释放：", "Copy the standard command below to run manually in Terminal, or run it via macOS's native administrator prompt:")}</p>
      <div class="cmd-box-row">
        <div class="cmd-box">${escapeHtml(cmd)}</div>
        <button type="button" class="btn btn-sm" id="btn-copy-thin-cmd">${icons.copy} ${tr("复制命令", "Copy")}</button>
      </div>
    `,
    `
      <button class="btn" id="modal-cancel-snap">${tr("取消", "Cancel")}</button>
      <button class="btn btn-primary" id="modal-confirm-snap">${icons.snapshot} ${tr("授权并安全释放", "Authorize & Thin Safely")}</button>
    `
  );
  const copyThinBtn = document.getElementById("btn-copy-thin-cmd");
  if (copyThinBtn) {
    copyThinBtn.onclick = async () => {
      const ok = await copyPlainText(cmd);
      showToast(ok ? tr("已复制快照释放命令", "Command copied to clipboard") : cmd);
    };
  }
  document.getElementById("modal-cancel-snap").onclick = closeModal;
  document.getElementById("modal-confirm-snap").onclick = async () => {
    const btn = document.getElementById("modal-confirm-snap");
    const cancelBtn = document.getElementById("modal-cancel-snap");
    btn.disabled = true;
    cancelBtn.disabled = true;
    btn.innerHTML = `<span class="btn-spinner"></span> ${tr("等待授权并释放...", "Waiting for authorization...")}`;
    try {
      const res = await api.thinLocalSnapshots();
      closeModal();
      showToast(localizeDynamicText(res.message) || (res.success ? tr("快照空间已释放", "Snapshots thinned") : tr("操作已取消", "Cancelled")));
      await loadLocalSnapshots(true);
    } catch (err) {
      closeModal();
      showToast((err && err.message) || tr("释放快照空间失败", "Failed to thin snapshots"));
    }
  };
}

export function renderSpaceStatusStripHtml(trend, snap) {
  const hasDiff = Boolean(trend && trend.has_comparison);
  const recentPts = trend && Array.isArray(trend.recent) ? trend.recent : [];
  const hasSpark = recentPts.length >= 2 && typeof charts.renderSpaceTrendSparkline === "function";
  const trendDotClass = hasDiff && trend.delta_bytes > 0 ? "dot-yellow" : "dot-green";
  const trendCopy = hasDiff
    ? tr(
        `较 ${trend.days_ago || 1} 天前 <strong class="tabular" style="color:${trend.delta_bytes > 0 ? "var(--yellow)" : "var(--green)"};">${escapeHtml(trend.delta_human)}</strong>`,
        `vs ${trend.days_ago || 1}d ago <strong class="tabular" style="color:${trend.delta_bytes > 0 ? "var(--yellow)" : "var(--green)"};">${escapeHtml(trend.delta_human)}</strong>`
      )
    : tr("空间账本记录中", "Space ledger active");
  const inlineSparkHtml = hasSpark
    ? `<span class="trend-sparkline-inline" title="${escapeHtml(tr(`近 ${recentPts.length} 次磁盘占用变化曲线`, `Used space trend across ${recentPts.length} snapshots`))}">${charts.renderSpaceTrendSparkline(recentPts, { compact: true })}</span>`
    : "";
  const growthTags = hasDiff && Array.isArray(trend.top_growth) && trend.top_growth.length
    ? `<div class="trend-growth-row">${tr("主要增量：", "Top growth: ")}${trend.top_growth
        .map((g) => `<span class="badge badge-muted tabular">${escapeHtml(g.label || g.name)} ${escapeHtml(g.delta_human)}</span>`)
        .join(" ")}</div>`
    : "";
  const trendDetailsHtml = hasSpark
    ? `
      <details class="trend-details">
        <summary>${tr(`展开 ${recentPts.length} 次空间趋势曲线 ▾`, `View ${recentPts.length}-point storage trend ▾`)}</summary>
        <div class="trend-details-card">
          ${charts.renderSpaceTrendSparkline(recentPts, { compact: false })}
          <div class="trend-details-meta">
            <span class="muted tabular">${escapeHtml(recentPts[0].date || "")} → ${escapeHtml(recentPts[recentPts.length - 1].date || "")}</span>
            <span class="muted tabular">${tr(`当前可用 ${formatSize(recentPts[recentPts.length - 1].free_bytes || 0)}`, `Free now ${formatSize(recentPts[recentPts.length - 1].free_bytes || 0)}`)}</span>
          </div>
          ${growthTags}
        </div>
      </details>
    `
    : "";

  let snapHtml = `<span class="muted">${tr("正在核对本地快照…", "Checking local snapshots…")}</span>`;
  let detailsHtml = "";
  if (snap) {
    const purgeBytes = Number(snap.purgeable_bytes || 0);
    const purgeBadge =
      purgeBytes > 0
        ? `<span class="badge badge-muted tabular" title="${escapeHtml(tr("macOS 系统可按需自动回收的空间估算", "Estimated auto-reclaimable APFS space"))}" style="margin-left:4px;">${tr("可回收", "Reclaimable")} ${escapeHtml(snap.purgeable_human || formatSize(purgeBytes))}</span>`
        : "";
    if (!snap.has_snapshots) {
      snapHtml = `
        <span class="status-dot dot-green"></span>
        <span class="muted">${tr("隐藏快照干净", "Snapshots clean")}</span>
        ${purgeBadge}
        <button type="button" class="space-micro-link" id="btn-refresh-snapshots">${tr("复检", "Recheck")}</button>
      `;
    } else {
      snapHtml = `
        <span class="badge badge-yellow"><span class="status-dot dot-yellow"></span> ${tr(`${snap.count} 个隐藏还原点`, `${snap.count} hidden snapshots`)}</span>
        ${purgeBadge}
        <button type="button" class="space-micro-link" id="btn-refresh-snapshots">${tr("刷新", "Refresh")}</button>
        <button type="button" class="btn btn-primary btn-sm" id="btn-thin-snapshots">${tr("安全释放", "Thin Safely")}</button>
      `;
      const explainText = localizeDynamicText(snap.explanation || snap.notice || "");
      detailsHtml = `
        <details class="snapshot-details">
          <summary>${tr(`查看隐藏快照说明与列表（点击展开 ${snap.count} 项）`, `View APFS local snapshots (${snap.count})`)}</summary>
          <p class="muted" style="margin-top:8px; line-height:1.5;">${escapeHtml(explainText)}</p>
          <div class="snapshot-list">
            ${snap.snapshots
              .map(
                (s) => `
                <div class="snapshot-row">
                  <div>
                    <strong>${escapeHtml(localizeDynamicText(s.kind))}</strong>
                    <div class="muted mono">${escapeHtml(s.name)}</div>
                  </div>
                  <div class="snapshot-row-actions">
                    <span class="badge badge-muted tabular">${escapeHtml(localizeDynamicText(s.timestamp_label))}</span>
                    ${
                      s.delete_command
                        ? `<button type="button" class="icon-action-btn" data-copy-snap-cmd="${escapeHtml(s.delete_command)}" title="${escapeHtml(s.delete_command)}">${icons.copy} <span>${tr("复制命令", "Copy Cmd")}</span></button>`
                        : ""
                    }
                  </div>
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
          ${inlineSparkHtml}
        </div>
        <div class="space-strip-snap">${snapHtml}</div>
      </div>
      ${trendDetailsHtml}
      ${detailsHtml}
    </div>
  `;
}

export function updateLocalSnapshotSlot() {
  const slot = document.getElementById("space-status-strip-slot");
  if (!slot || !state.spaceData) return;
  slot.classList.remove("hidden");
  slot.innerHTML = renderSpaceStatusStripHtml(getActiveSpaceTrend(), state.snapshotsData);
  bindLocalSnapshotEvents(slot);
}

export function formatSpaceIdleTargetLabel(pathStr) {
  const p = String(pathStr || "~").trim() || "~";
  if (p === "~") return tr("主目录 (~)", "Home (~)");
  if (p === "~/Downloads") return tr("下载 (~/Downloads)", "Downloads (~/Downloads)");
  if (p === "~/Library") return tr("资源库 (~/Library)", "Library (~/Library)");
  const vols = Array.isArray(state.externalVolumes) ? state.externalVolumes : [];
  const matchedVol = vols.find((v) => v && v.path === p);
  if (matchedVol) {
    return matchedVol.free_human
      ? `${matchedVol.name} (${matchedVol.free_human} ${tr("可用", "free")})`
      : matchedVol.name;
  }
  const base = p.split("/").filter(Boolean).pop() || p;
  return base;
}

function renderSpaceDirExtMenuHtml(active) {
  const vols = Array.isArray(state.externalVolumes) ? state.externalVolumes : [];
  if (!vols.length) return "";
  const rows = vols
    .map((v) => {
      const sub = v.total_human ? `${v.used_human} / ${v.total_human}` : "";
      const iconHtml = icons.hardDrive || icons.snapshot || "";
      return `
        <button type="button" class="space-dir-menu-item ${active === v.path ? "is-active" : ""}" data-space-menu-dir="${escapeHtml(v.path)}" title="${escapeHtml(v.path)}">
          <span>${iconHtml} ${escapeHtml(v.name)}</span>
          ${sub ? `<span class="muted tabular" style="font-size:11px; margin-left:auto;">${escapeHtml(sub)}</span>` : ""}
        </button>
      `;
    })
    .join("");
  return `
    <div class="space-dir-menu-sep"></div>
    <div class="muted" style="font-size:11px; padding:4px 10px 2px;">${tr("外接磁盘", "External Drives")}</div>
    ${rows}
  `;
}

let _activeExtMenuSelectDir = null;

export async function loadExternalVolumesAsync(force = false) {
  if (state.externalVolumesLoaded && !force) return state.externalVolumes || [];
  if (!api || typeof api.getExternalVolumes !== "function") return [];
  const epoch = state.viewEpoch;
  try {
    const res = await api.getExternalVolumes();
    const vols = res && Array.isArray(res.volumes) ? res.volumes : [];
    const prevJson = JSON.stringify(state.externalVolumes || []);
    state.externalVolumes = vols;
    state.externalVolumesLoaded = true;
    const nextJson = JSON.stringify(vols);
    if (epoch === state.viewEpoch && state.view === "space" && !state.activeScan) {
      const curPath =
        state.spaceSubTab === "dup"
          ? (state.dupMode === "similar" ? state.simTargetPath : state.dupTargetPath) || "~/Downloads"
          : state.spacePath || "~";
      const idleStrip = document.getElementById("space-idle-target-strip");
      if (idleStrip && !state.spaceData && state.spaceSubTab === "lens" && prevJson !== nextJson) {
        const host = idleStrip.parentElement;
        idleStrip.outerHTML = renderSpaceIdleTargetStripHtml(curPath);
        bindSpaceIdleTargetStrip(host || document.getElementById("view-container"), curPath, () => {
          renderSpaceView();
        });
      }
      const extSlot = document.getElementById("space-dir-ext-slot");
      if (extSlot && prevJson !== nextJson) {
        extSlot.innerHTML = renderSpaceDirExtMenuHtml(curPath);
        extSlot.querySelectorAll("[data-space-menu-dir]").forEach((btn) => {
          btn.onclick = () => {
            closeSpaceDirMenus();
            const nextDir = btn.getAttribute("data-space-menu-dir") || "~";
            if (typeof _activeExtMenuSelectDir === "function") {
              _activeExtMenuSelectDir(nextDir);
            } else {
              runSpaceScan(nextDir);
            }
          };
        });
      }
    }
    return vols;
  } catch (_err) {
    return state.externalVolumes || [];
  }
}

export function renderSpaceIdleTargetStripHtml(curPath) {
  const active = curPath || "~";
  const pinnedDirs = Array.isArray(state.prefs.pinned_space_dirs) ? state.prefs.pinned_space_dirs : [];
  const extVols = Array.isArray(state.externalVolumes) ? state.externalVolumes : [];
  const presets = [
    { path: "~", label: tr("主目录", "Home"), title: "~" },
    { path: "~/Downloads", label: tr("下载", "Downloads"), title: "~/Downloads" },
    { path: "~/Library", label: tr("资源库", "Library"), title: "~/Library" },
    ...pinnedDirs.map((dirPath) => ({
      path: dirPath,
      label: dirPath.split("/").filter(Boolean).pop() || dirPath,
      title: dirPath,
    })),
    ...extVols.map((v) => ({
      path: v.path,
      label: v.name,
      isExt: true,
      title: `${v.name} · ${v.used_human || ""} / ${v.total_human || ""} (${v.path})`,
    })),
  ];
  const chipsHtml = presets
    .map((item) => {
      const prefixIcon = item.isExt ? `${icons.hardDrive || icons.snapshot || ""} ` : "";
      return `<button type="button" class="space-idle-chip ${active === item.path ? "is-active" : ""}" data-idle-space-target="${escapeHtml(item.path)}" title="${tr("切换分析目录：", "Switch folder: ")}${escapeHtml(item.title || item.path)}">${prefixIcon}${escapeHtml(item.label)}</button>`;
    })
    .join("");
  const pickHtml = api.isDesktop()
    ? `<button type="button" class="space-idle-chip" id="btn-idle-pick-space-dir" title="${tr("从访达选择自定义文件夹", "Choose custom folder in Finder")}">${tr("选择文件夹…", "Choose Folder…")}</button>`
    : "";
  return `
    <div class="space-idle-target-strip" id="space-idle-target-strip">
      <span class="space-idle-target-label">${tr("分析目标：", "Target: ")}<strong style="color:var(--text-primary); font-weight:600;" title="${escapeHtml(active)}">${escapeHtml(formatSpaceIdleTargetLabel(active))}</strong></span>
      ${chipsHtml}
      ${pickHtml}
    </div>
  `;
}

export function bindSpaceIdleTargetStrip(rootEl, curPath, onUpdated) {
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

export function formatThresholdLabel(mb) {
  const num = Number(mb) || 200;
  return num >= 1024 ? `${Math.round(num / 1024)} GB` : `${num} MB`;
}


export function renderSpaceDirMenuHtml(curPath, { extraPresets = [], allowPin = true } = {}) {
  const active = curPath || "~";
  const pinnedDirs = Array.isArray(state.prefs.pinned_space_dirs) ? state.prefs.pinned_space_dirs : [];
  const basePresets = extraPresets.length
    ? extraPresets
    : [
        { path: "~", label: tr("主目录 (~)", "Home (~)") },
        { path: "~/Downloads", label: tr("下载 (~/Downloads)", "Downloads (~/Downloads)") },
        { path: "~/Library", label: tr("资源库 (~/Library)", "Library (~/Library)") },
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
              <button type="button" class="pin-remove-x" data-unpin-idx="${pidx}" title="${tr("取消钉选", "Unpin")}" aria-label="${tr("取消钉选 ", "Unpin ")}${escapeHtml(shortName)}">✕</button>
            </div>
          `;
        })
        .join("")}
    `
    : "";
  const pickHtml = api.isDesktop()
    ? `<button type="button" class="space-dir-menu-item" id="btn-pick-space-dir">${icons.folderOpen} <span>${tr("选择文件夹…", "Choose Folder…")}</span></button>`
    : "";
  const homeRootReal =
    state.spaceData &&
    Array.isArray(state.spaceData.breadcrumbs) &&
    state.spaceData.breadcrumbs[0] &&
    state.spaceData.breadcrumbs[0].path;
  const extVols = Array.isArray(state.externalVolumes) ? state.externalVolumes : [];
  const isPresetOrHome =
    basePresets.some((p) => p.path === active) ||
    extVols.some((v) => v && v.path === active) ||
    Boolean(homeRootReal && active === homeRootReal);
  const isPinned = pinnedDirs.includes(active);
  const pinActionHtml = allowPin
    ? isPinned
      ? `<button type="button" class="space-dir-menu-item" id="btn-unpin-current-space-dir">${icons.pin} <span>${tr("取消钉选当前目录", "Unpin Current Folder")}</span></button>`
      : !isPresetOrHome && pinnedDirs.length < 2
        ? `<button type="button" class="space-dir-menu-item" id="btn-pin-space-dir">${icons.pin} <span>${tr("钉选当前目录", "Pin Current Folder")}</span></button>`
        : ""
    : "";
  const footerSep = pickHtml || pinActionHtml ? `<div class="space-dir-menu-sep"></div>` : "";
  return `
    <div class="space-dir-menu-wrap">
      <button type="button" class="btn btn-sm btn-glass-soft space-dir-trigger" id="btn-space-dir-menu" aria-haspopup="menu" aria-expanded="false">
        ${icons.folderOpen} <span>${tr("切换目录 ▾", "Switch Folder ▾")}</span>
      </button>
      <div class="space-dir-popover hidden" id="space-dir-popover" role="menu">
        ${presetsHtml}
        <div id="space-dir-ext-slot">${renderSpaceDirExtMenuHtml(active)}</div>
        ${pinnedHtml}
        ${footerSep}
        ${pickHtml}
        ${pinActionHtml}
      </div>
    </div>
  `;
}

export function renderSpaceCrumbBarHtml(curPath, { showHistory = true, breadcrumbs = null, extraPresets = [], allowPin = true } = {}) {
  const canBack = state.spaceHistoryIndex > 0;
  const canForward =
    state.spaceHistoryIndex >= 0 && state.spaceHistoryIndex < state.spaceHistoryStack.length - 1;
  const historyHtml = showHistory
    ? `
      <div class="space-crumb-nav-group" role="group" aria-label="${tr("目录历史前进后退", "Folder History Navigation")}">
        <button type="button" class="space-crumb-nav-btn" id="btn-space-back" title="${tr("后退到上一目录 (⌘[)", "Back (⌘[)")}" ${canBack ? "" : "disabled"} aria-label="${tr("后退", "Back")}">${icons.arrowLeft}</button>
        <button type="button" class="space-crumb-nav-btn" id="btn-space-forward" title="${tr("前进到下一目录 (⌘])", "Forward (⌘])")}" ${canForward ? "" : "disabled"} aria-label="${tr("前进", "Forward")}">${icons.arrowRight}</button>
      </div>
    `
    : "";
  const crumbsHtml = Array.isArray(breadcrumbs) && breadcrumbs.length
    ? `
      <div class="breadcrumbs">
        ${breadcrumbs
          .map(
            (b, bidx) =>
              `<button type="button" class="crumb-btn" data-crumb-idx="${bidx}">${escapeHtml(b.name === "~" ? tr("主目录", "Home") : b.name)}</button>`
          )
          .join(`<span class="muted" style="display:inline-flex;">${icons.chevronRight}</span>`)}
      </div>
    `
    : `<span class="muted tabular" title="${escapeHtml(curPath)}">${tr("当前目录：", "Folder: ")}<strong style="color:var(--text-primary);">${escapeHtml(formatSpaceIdleTargetLabel(curPath))}</strong></span>`;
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

export function bindSpaceCrumbBarEvents(container, curPath, { onSelectDir, onReRender } = {}) {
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
      if (willOpen) {
        loadExternalVolumesAsync(true);
      }
    };
  }
  const selectTarget = (nextDir) => {
    closeSpaceDirMenus();
    if (typeof onSelectDir === "function") onSelectDir(nextDir);
    else runSpaceScan(nextDir);
  };
  _activeExtMenuSelectDir = selectTarget;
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
        showToast(tr("最多支持钉选 2 个常用目录", "Up to 2 folders can be pinned"));
        return;
      }
      if (curPins.includes(rawDir)) {
        showToast(tr("该目录已在快捷栏中", "Folder is already pinned"));
        return;
      }
      const saved = await saveAndApplyPreferences({
        ...state.prefs,
        pinned_space_dirs: [...curPins, rawDir],
      });
      if (saved.pinned_space_dirs.length > curPins.length) {
        showToast(tr("已钉选当前目录", "Pinned current folder"));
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
      showToast(tr("已取消钉选目录", "Unpinned folder"));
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
      showToast(tr("已取消钉选目录", "Unpinned folder"));
      if (typeof onReRender === "function") onReRender();
      else renderSpaceView();
    };
  });
}

export function _normPosixPath(p) {
  const s = String(p || "").trim();
  if (s.length > 1 && s.endsWith("/")) return s.replace(/\/+$/, "");
  return s;
}

export function _isSelfOrUnderPath(candidate, root) {
  const c = _normPosixPath(candidate);
  const r = _normPosixPath(root);
  if (!c || !r) return false;
  return c === r || (r === "/" ? c.startsWith("/") : c.startsWith(r + "/"));
}

export function mutateSpaceDataAfterTrash(spaceData, trashedItems) {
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

export function getSelectedSpaceItems() {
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

export function renderSpaceActionDock() {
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
      <span>${tr(`已选 <strong>${chosen.length}</strong> 项 · 预计移入废纸篓 <strong>${formatSize(selBytes)}</strong>`, `Selected <strong>${chosen.length}</strong> items · Trash <strong>${formatSize(selBytes)}</strong>`)}</span>
    </div>
    <div class="dock-actions">
      <button class="btn btn-sm" id="btn-clear-space-sel">${tr("取消选择", "Clear")}</button>
      <button class="btn btn-danger" id="btn-trash-space-batch">${icons.trash} ${tr(`移入废纸篓 (${chosen.length})`, `Move to Trash (${chosen.length})`)}</button>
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

export function executeSpaceTrash(items) {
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
        if (state.spaceScanCache && typeof state.spaceScanCache.clear === "function") {
          state.spaceScanCache.clear();
        }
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
        const anyNeedsFda = trashedResults.some((x) => Boolean(x.needs_fda));
        const anyExtTrash = trashedResults.some(
          (x) => !x.needs_fda && x.restore_available === false && String(x.reason || "").includes("外接盘")
        );
        const anyUnrestorable = trashedResults.some((x) => x.restore_available === false || !x.trash_path);
        if (anyNeedsFda) {
          showToast(
            tr(
              `已将 ${receipt.trashed_count} 项移入废纸篓，但未授予完全磁盘访问权限无法自动还原，请前往系统废纸篓手动放回或授权后重启 Klear`,
              `Moved ${receipt.trashed_count} item(s) to Trash, but Full Disk Access is required for auto-restore. Put back via Finder Trash or grant Full Disk Access.`
            ),
            {
              durationMs: 7000,
              actionLabel: tr("打开废纸篓", "Open Trash"),
              onAction: async () => {
                try {
                  const res = await api.openTrash();
                  showToast(res.message || tr("已在访达中打开废纸篓", "Opened Trash in Finder"));
                } catch (err) {
                  showToast((err && err.message) || tr("无法打开废纸篓", "Failed to open Trash"));
                }
              },
            }
          );
          return;
        }
        if (anyExtTrash || anyUnrestorable) {
          const msg = anyExtTrash
            ? tr(
                `已将 ${receipt.trashed_count} 项 (${receipt.reclaimed_human}) 移入外接盘废纸篓，可在访达废纸篓中放回`,
                `Moved ${receipt.trashed_count} item(s) (${receipt.reclaimed_human}) to External Drive Trash — put back via Finder Trash`
              )
            : tr(
                `已将 ${receipt.trashed_count} 项移入废纸篓，可在访达废纸篓中手动放回`,
                `Moved ${receipt.trashed_count} item(s) to Trash — put back via Finder Trash`
              );
          showToast(msg, {
            durationMs: 7000,
            actionLabel: tr("打开废纸篓", "Open Trash"),
            onAction: async () => {
              try {
                const res = await api.openTrash();
                showToast(res.message || tr("已在访达中打开废纸篓", "Opened Trash in Finder"));
              } catch (err) {
                showToast((err && err.message) || tr("无法打开废纸篓", "Failed to open Trash"));
              }
            },
          });
          return;
        }
        showToast(
          tr(
            `已将 ${receipt.trashed_count} 项 (${receipt.reclaimed_human}) 移入废纸篓`,
            `Moved ${receipt.trashed_count} item(s) (${receipt.reclaimed_human}) to Trash`
          ),
          {
            durationMs: 6000,
            actionLabel: tr("一键撤销还原", "Undo Restore"),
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
                  if (!firstErr) firstErr = (err && err.message) || tr("部分项目未能还原", "Some items could not be restored");
                }
              }
              if (restoredOrigPaths.length) markRestoredPaths(restoredOrigPaths);
              invalidateAfterDataMutation({ invalidateCleanup: false, invalidateOverview: true });
              if (restoredCnt === indexedPairs.length) {
                showToast(tr(`已撤销还原 ${restoredCnt} 项至原位置`, `Restored ${restoredCnt} item(s) to original location`));
              } else if (restoredCnt > 0) {
                showToast(
                  tr(
                    `已还原 ${restoredCnt} 项（${firstErr || "其余项目请查看清理回执记录"}）`,
                    `Restored ${restoredCnt} item(s) (${firstErr || "check History for remaining items"})`
                  )
                );
              } else {
                showToast(firstErr || tr("未能还原，请在清理回执记录中查看", "Restore failed; check Cleanup History"));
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

export function renderSpaceLensTab() {
  if (state.snapshotsData === null && !state.snapshotsLoading) {
    loadLocalSnapshots(false);
  }
  const container = document.getElementById("view-container");
  const curPath = state.spacePath || "~";
  const d = state.spaceData;

  if (d && d.skipped_permission_count >= 5) {
    renderFdaBanner(
      true,
      tr(
        `本次分析跳过 ${d.skipped_permission_count} 个受权限保护文件夹，授予完全磁盘访问权限后结果更完整。`,
        `Skipped ${d.skipped_permission_count} permission-restricted folders. Grant Full Disk Access for complete visibility.`
      )
    );
  }

  const largeCount = d && Array.isArray(d.large_files) ? d.large_files.length : 0;
  const jumpLargeBtnHtml =
    largeCount > 0
      ? `<button class="btn btn-sm" id="btn-jump-large-files">${tr(`查看 ${largeCount} 个大文件 →`, `View ${largeCount} Large Files →`)}</button>`
      : "";

  const spaceTccDirs = d && Array.isArray(d.tcc_restricted_dirs) ? d.tcc_restricted_dirs : [];
  const spaceTccNoticeHtml =
    d && Number(d.skipped_permission_count || 0) > 0
      ? `
        <details class="tcc-notice-banner tcc-notice-inline" id="space-tcc-banner">
          <summary class="tcc-notice-summary">
            <span class="tcc-notice-main">
              ${icons.shield}
              <span>${tr(
                `因 macOS TCC 权限限制跳过了 <strong>${d.skipped_permission_count}</strong> 个受保护目录（未计入当前占用，不代表 0 B）`,
                `Skipped <strong>${d.skipped_permission_count}</strong> TCC/permission-restricted folder(s) (excluded from total — does not mean 0 B)`
              )}</span>
            </span>
            <span class="tcc-notice-actions">
              <button type="button" class="btn btn-sm" id="btn-space-tcc-fda">${tr("前往授权 FDA", "Grant FDA")}</button>
            </span>
          </summary>
          ${
            spaceTccDirs.length
              ? `
                <div class="tcc-notice-body">
                  <div class="tcc-dir-chips">
                    ${spaceTccDirs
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
              `
              : ""
          }
        </details>
      `
      : "";

  const resultHtml = d
    ? `
      <div class="card">
        ${renderSpaceCrumbBarHtml(curPath, { showHistory: true, breadcrumbs: d.breadcrumbs })}
        <div class="card-header">
          <span class="card-title">${tr("当前文件夹实际占用：", "Folder actual size: ")}<strong class="tabular" id="space-total-size-num">${d.total_size_human}</strong></span>
          <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
            <span class="muted tabular">${tr(`跳过无权限 ${d.skipped_permission_count} 个`, `${d.skipped_permission_count} restricted skipped`)}</span>
            ${jumpLargeBtnHtml}
          </div>
        </div>
        ${spaceTccNoticeHtml}
        <div id="space-status-strip-slot">${renderSpaceStatusStripHtml(getActiveSpaceTrend(), state.snapshotsData)}</div>
        ${renderSpaceTypeBreakdownHtml(d.file_type_breakdown)}
        <div class="space-hero-grid">
          <div class="card sunburst-card">
            ${charts.renderSunburst(d)}
            <div class="muted sunburst-caption">${tr("内环一级 · 外环二级 · 点击文件夹深入", "Inner: top level · Outer: subfolders · Click folder to drill down")}</div>
          </div>
          <div class="item-list">
            ${charts.renderSpaceBars(d.top_entries, state.spaceSelected)}
          </div>
        </div>
      </div>
    `
    : renderImmersiveStageHtml({
        emblemKey: "space",
        title: tr("透视磁盘空间与隐藏大文件", "Visualize Disk Space & Large Files"),
        desc: tr("交互式双环旭日图穿透定位体积大户，支持空格 Quick Look 预览与右键快捷整理。", "Interactive dual-ring sunburst reveals storage hogs with Spacebar Quick Look and right-click actions."),
        features: [
          { icon: icons.featLayers, text: tr("双环旭日图悬浮联动与 ⌘[ / ⌘] 历史目录前进后退", "Dual-ring sunburst chart with ⌘[ / ⌘] folder history") },
          { icon: icons.featEye, text: tr("选中行按空格呼出 macOS 原生 Quick Look 快速预览", "Press Spacebar on any file row for macOS Quick Look") },
          { icon: icons.featShield, text: tr("自动加锁 .git 代码仓库、虚拟机镜像与软件本体文件", "Automatically locks .git repos, VMs, and app bundles") },
        ],
        ctaId: "btn-start-space-inline",
        ctaLabel: tr("分析", "Analyze"),
        ctaAria: tr("开始分析空间占用", "Start Space Analysis"),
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
    const spaceTccFdaBtn = document.getElementById("btn-space-tcc-fda");
    if (spaceTccFdaBtn) {
      spaceTccFdaBtn.onclick = async (ev) => {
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
    const jumpBtn = document.getElementById("btn-jump-large-files");
    if (jumpBtn) {
      jumpBtn.onclick = () => {
        state.spaceSubTab = "large";
        triggerViewEnter(document.getElementById("view-container"));
        renderSpaceView();
      };
    }
    container.querySelectorAll("[data-crumb-idx]").forEach((b) => {
      b.onclick = () => runSpaceScan(d.breadcrumbs[Number(b.dataset.crumbIdx)].path, { useCache: true });
    });
    container.querySelectorAll("[data-space-type-filter]").forEach((btn) => {
      btn.onclick = () => {
        const filterKey = btn.dataset.spaceTypeFilter || "all";
        state.spaceLargeFilter = filterKey;
        state.spaceLargeLimit = PAGE_SIZE_LARGE_FILES;
        state.spaceSubTab = "large";
        triggerViewEnter(document.getElementById("view-container"));
        renderSpaceView();
      };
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
    bindShiftRangeSelect(container, ".space-cb", (box, _k, targetChecked) => {
      const entry = d.top_entries[Number(box.dataset.spaceSel)];
      if (!entry || !entry.can_trash) return false;
      if (targetChecked) state.spaceSelected.add(entry.path);
      else state.spaceSelected.delete(entry.path);
      renderSpaceActionDock();
      return true;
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

export const LARGE_ARCHIVE_EXTS = new Set([
  ".zip", ".tar", ".gz", ".tgz", ".bz2", ".xz", ".7z", ".rar",
  ".dmg", ".pkg", ".iso", ".xip", ".ipsw", ".msi", ".deb", ".rpm",
]);
export const LARGE_DISK_IMAGE_EXTS = new Set([
  ".dmg", ".iso", ".img", ".ipsw", ".sparsebundle", ".sparseimage",
  ".vmdk", ".ova", ".ovf", ".qcow2", ".raw", ".vhd",
]);
export const LARGE_MEDIA_EXTS = new Set([
  ".mp4", ".mov", ".mkv", ".avi", ".wmv", ".flv", ".webm", ".m4v", ".mpg", ".mpeg", ".ts",
  ".mp3", ".wav", ".flac", ".aac", ".m4a", ".aiff", ".ogg",
  ".psd", ".ai", ".raw", ".cr2", ".nef", ".arw", ".dng", ".heic", ".tiff", ".tif", ".png", ".jpg", ".jpeg", ".gif", ".webp",
]);
export const LARGE_MODEL_DATA_EXTS = new Set([
  ".safetensors", ".gguf", ".bin", ".pt", ".pth", ".onnx", ".ckpt", ".mlmodel",
  ".parquet", ".sqlite", ".sqlite3", ".db", ".sql", ".dump",
]);
export const LARGE_DOC_EXTS = new Set([
  ".pdf", ".key", ".pptx", ".ppt", ".docx", ".doc", ".xlsx", ".xls",
  ".pages", ".numbers", ".sketch", ".fig", ".xd", ".epub",
]);

export function getFileLowerExt(nameOrPath) {
  const base = String(nameOrPath || "").split("/").pop() || "";
  const dotIdx = base.lastIndexOf(".");
  return dotIdx > 0 ? base.slice(dotIdx).toLowerCase() : "";
}

export function matchesLargeFileFilter(file, filterKey) {
  if (filterKey === "cleanable") return Boolean(file && file.can_trash);
  const ext = getFileLowerExt(file && file.name);
  if (filterKey === "archive") return LARGE_ARCHIVE_EXTS.has(ext);
  if (filterKey === "disk_image") return LARGE_DISK_IMAGE_EXTS.has(ext);
  if (filterKey === "media") return LARGE_MEDIA_EXTS.has(ext);
  if (filterKey === "model_data") return LARGE_MODEL_DATA_EXTS.has(ext);
  if (filterKey === "doc") return LARGE_DOC_EXTS.has(ext);
  return true;
}

export function matchesLargeFileAge(file, ageKey, nowSec = Date.now() / 1000) {
  if (!ageKey || ageKey === "all") return true;
  const minDays = ageKey === "365d" ? 365 : ageKey === "90d" ? 90 : ageKey === "30d" ? 30 : 0;
  if (!minDays) return true;
  const mtime = Number(file && file.mtime);
  if (!Number.isFinite(mtime) || mtime <= 0) return false;
  return (nowSec - mtime) / 86400 >= minDays;
}

export function matchesLargeFileQuery(file, rawQuery) {
  const q = normSearch(rawQuery || "").trim();
  if (!q) return true;
  const hay = normSearch(`${(file && file.name) || ""} ${(file && file.path) || ""}`);
  return hay.includes(q);
}

export function renderSpaceLargeFilesTab() {
  const container = document.getElementById("view-container");
  const curPath = state.spacePath || "~";
  const d = state.spaceData;
  const thresholdMb = Number(state.prefs.large_file_threshold_mb) || 200;
  const thresholdLabel = formatThresholdLabel(thresholdMb);

  if (!d) {
    renderActionDock("");
    container.innerHTML = `
      <div class="card empty-state" style="display:flex; flex-direction:column; align-items:center; gap:14px;">
        <div>${tr(`尚未分析任何目录。点击「开始分析」扫描大于 ${escapeHtml(thresholdLabel)} 的大文件（自动锁定代码仓库、虚拟机与软件内部文件）`, `No folder analyzed yet. Click Analyze to scan files larger than ${escapeHtml(thresholdLabel)} (repos, VMs & app bundles are locked).`)}</div>
        ${renderSpaceIdleTargetStripHtml(curPath)}
        <button class="btn btn-primary" id="btn-start-large-scan">${icons.search} ${tr("开始分析", "Analyze")}</button>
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
    ["disk_image", tr("磁盘镜像", "Disk Images")],
    ["model_data", tr("模型与数据", "Models & Data")],
    ["doc", tr("文档与设计", "Docs & Design")],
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
    `<button class="cat-pill ${state.spaceLargeFilter === "all" ? "active" : ""}" data-large-filter="all">${tr("全部", "All")} (${typeCounts.all})</button>`,
    `<button class="cat-pill ${state.spaceLargeFilter === "cleanable" ? "active" : ""}" data-large-filter="cleanable">${tr("仅看可清理", "Cleanable")} (${typeCounts.cleanable})</button>`,
    `<button class="cat-pill ${state.spaceLargeFilter === "archive" ? "active" : ""}" data-large-filter="archive">${tr("压缩包与安装包", "Archives & Installers")} (${typeCounts.archive})</button>`,
    `<button class="cat-pill ${state.spaceLargeFilter === "media" ? "active" : ""}" data-large-filter="media">${tr("视频与媒体", "Video & Media")} (${typeCounts.media})</button>`,
    ...optionalTypeDefs
      .filter(([key]) => typeCounts[key] > 0)
      .map(
        ([key, label]) =>
          `<button class="cat-pill ${state.spaceLargeFilter === key ? "active" : ""}" data-large-filter="${key}">${label} (${typeCounts[key]})</button>`
      ),
  ].join("");

  const thresholdBannerHtml = needsLowerRescan
    ? `<div class="banner banner-info" style="margin-bottom:12px;">
         <span>${tr(`大文件阈值已从 <strong>${escapeHtml(formatThresholdLabel(scannedMinMb))}</strong> 调低至 <strong>${escapeHtml(thresholdLabel)}</strong>，当前结果暂未包含较小的文件。`, `Large-file threshold was lowered from <strong>${escapeHtml(formatThresholdLabel(scannedMinMb))}</strong> to <strong>${escapeHtml(thresholdLabel)}</strong>; smaller files are not yet listed.`)}</span>
         <button class="btn btn-sm btn-primary" id="btn-rescan-threshold">${tr("重新分析以补全", "Re-analyze Now")}</button>
       </div>`
    : "";

  container.innerHTML = `
    <div class="card">
      ${renderSpaceCrumbBarHtml(curPath, { showHistory: true, breadcrumbs: d.breadcrumbs })}
      <div class="card-header" style="flex-wrap:wrap;">
        <div>
          <span class="card-title" id="space-large-summary-slot">${tr(`大于 ${escapeHtml(thresholdLabel)} 的大文件`, `Files Larger Than ${escapeHtml(thresholdLabel)}`)}</span>
          <div class="muted">${tr("代码仓库、软件内部包与系统虚拟磁盘已自动加锁防误删 · 选中行按空格可快速预览", "Repos, app bundles & VM disks are locked · Select a row and press Space for Quick Look")}</div>
        </div>
        <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
          <button class="btn btn-sm" id="btn-large-toggle-select-all">${tr("全选当前可清理项", "Select Cleanable")}</button>
          <button class="btn btn-sm" id="btn-back-to-lens">${tr("← 返回空间占比", "← Back to Space Lens")}</button>
        </div>
      </div>
      ${thresholdBannerHtml}
      <div class="large-filter-toolbar">
        <div class="large-controls-row">
          <div class="app-filter-pills" role="group" aria-label="${tr("大文件类型筛选", "Large File Type Filter")}">
            ${typePillsHtml}
          </div>
          <div class="seg-control" role="group" aria-label="${tr("大文件排序", "Sort Large Files")}">
            <button class="seg-btn ${state.spaceLargeSort !== "oldest" ? "active" : ""}" data-large-sort="size">${tr("按体积最大", "Largest")}</button>
            <button class="seg-btn ${state.spaceLargeSort === "oldest" ? "active" : ""}" data-large-sort="oldest">${tr("按最久未动", "Oldest")}</button>
          </div>
        </div>
        <div class="large-controls-secondary">
          <div class="large-age-pills" role="group" aria-label="${tr("未修改时间筛选", "Last Modified Filter")}">
            <button class="cat-pill ${state.spaceLargeAge === "all" ? "active" : ""}" data-large-age="all">${tr("不限时间", "Any Time")}</button>
            <button class="cat-pill ${state.spaceLargeAge === "30d" ? "active" : ""}" data-large-age="30d">${tr("30 天未动", "30d+ Idle")}</button>
            <button class="cat-pill ${state.spaceLargeAge === "90d" ? "active" : ""}" data-large-age="90d">${tr("90 天未动", "90d+ Idle")}</button>
            <button class="cat-pill ${state.spaceLargeAge === "365d" ? "active" : ""}" data-large-age="365d">${tr("1 年未动", "1y+ Idle")}</button>
          </div>
          <input class="text-input large-search-input" id="space-large-search" value="${escapeHtml(state.spaceLargeQuery || "")}" placeholder="${tr("按文件名或路径筛选…", "Filter by file name or path…")}" />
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
    bulkBtn.textContent = allSelected
      ? tr(`取消全选当前 (${selectable.length})`, `Unselect All (${selectable.length})`)
      : tr(`全选当前可清理项 (${selectable.length})`, `Select Cleanable (${selectable.length})`);
  };

  const renderSpaceLargeListOnly = () => {
    const listSlot = document.getElementById("space-large-list-slot");
    const summarySlot = document.getElementById("space-large-summary-slot");
    if (!listSlot) return;

    const filteredLarge = getFilteredLarge();
    currentFilteredLarge = filteredLarge;
    const filteredTotalBytes = filteredLarge.reduce((sum, f) => sum + (Number(f.size_bytes) || 0), 0);
    if (summarySlot) {
      summarySlot.innerHTML = tr(
        `大于 ${escapeHtml(thresholdLabel)} 的大文件 (<span class="tabular">${filteredLarge.length}</span> · 共 <span class="tabular">${escapeHtml(formatSize(filteredTotalBytes))}</span>)`,
        `Files > ${escapeHtml(thresholdLabel)} (<span class="tabular">${filteredLarge.length}</span> · <span class="tabular">${escapeHtml(formatSize(filteredTotalBytes))}</span> total)`
      );
    }
    syncBulkBtnLabel();

    const visibleLarge = filteredLarge.slice(0, state.spaceLargeLimit);
    const hasMoreLarge = filteredLarge.length > visibleLarge.length;

    const hasExtraCondition = state.spaceLargeAge !== "all" || Boolean((state.spaceLargeQuery || "").trim());
    const emptyFilterMsg = hasExtraCondition
      ? tr("当前时间/关键词条件下未匹配到大文件，可放宽筛选条件重试", "No large files match current age or search filters.")
      : state.spaceLargeFilter === "cleanable"
        ? tr(`当前路径下没有可安全清理的 ${escapeHtml(thresholdLabel)} 以上大文件（受保护的 Docker/虚拟机/.git 已自动隐藏）`, `No cleanable files larger than ${escapeHtml(thresholdLabel)} here (Docker/VM/.git locked).`)
        : state.spaceLargeFilter === "archive"
          ? tr(`当前路径下未发现大于 ${escapeHtml(thresholdLabel)} 的压缩包或安装包文件`, `No archives or installers larger than ${escapeHtml(thresholdLabel)} found here.`)
          : state.spaceLargeFilter === "disk_image"
            ? tr(`当前路径下未发现大于 ${escapeHtml(thresholdLabel)} 的磁盘镜像文件`, `No disk images larger than ${escapeHtml(thresholdLabel)} found here.`)
            : state.spaceLargeFilter === "media"
              ? tr(`当前路径下未发现大于 ${escapeHtml(thresholdLabel)} 的视频或媒体文件`, `No video or media files larger than ${escapeHtml(thresholdLabel)} found here.`)
              : state.spaceLargeFilter === "model_data"
                ? tr(`当前路径下未发现大于 ${escapeHtml(thresholdLabel)} 的模型权重或数据库文件`, `No AI weights or database files larger than ${escapeHtml(thresholdLabel)} found here.`)
                : state.spaceLargeFilter === "doc"
                  ? tr(`当前路径下未发现大于 ${escapeHtml(thresholdLabel)} 的文档或设计源文件`, `No documents or design files larger than ${escapeHtml(thresholdLabel)} found here.`)
                  : tr(`当前文件夹下未发现实际占用大于 ${escapeHtml(thresholdLabel)} 的单个文件`, `No single file larger than ${escapeHtml(thresholdLabel)} found in this folder.`);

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
                            ? `<input type="checkbox" class="space-large-cb" data-large-sel="${fidx}" ${isChecked ? "checked" : ""} aria-label="${tr("选择 ", "Select ")}${escapeHtml(f.name)}" />`
                            : `<span class="space-lock-cell" title="${escapeHtml(localizeDynamicText(f.block_reason || "") || tr("受系统或隐私保护", "Protected by system or privacy rules"))}" aria-label="${tr("受保护", "Protected")}">${icons.lock}</span>`
                        }
                        <div style="min-width:0; flex:1;">
                          <div class="scan-title-line">
                            <span>${escapeHtml(f.name)}</span>
                            ${
                              f.is_sparse && f.logical_size_human
                                ? `<span class="badge badge-blue">${tr(`虚占文件 · 上限 ${escapeHtml(f.logical_size_human)}`, `Sparse · Max ${escapeHtml(f.logical_size_human)}`)}</span>`
                                : ""
                            }
                            ${
                              ageDays !== null && ageDays >= 90
                                ? `<span class="badge badge-muted tabular">${tr(`${ageDays} 天未动`, `${ageDays}d idle`)}</span>`
                                : ""
                            }
                          </div>
                          <div class="path-crumb" title="${escapeHtml(f.path)}">${escapeHtml(crumb)}</div>
                          ${
                            f.mtime_iso
                              ? `<div class="muted tabular" style="margin-top:2px; font-size:11.6px;">${tr("最后修改：", "Modified: ")}${escapeHtml(formatFriendlyTime(f.mtime_iso))}</div>`
                              : ""
                          }
                          <details class="tech-details">
                            <summary>${tr("查看完整路径", "Full path")}</summary>
                            <div class="tech-details-body mono">${escapeHtml(f.path)}</div>
                          </details>
                        </div>
                      </div>
                      <div class="scan-right">
                        <div class="size-tag">${f.size_human}</div>
                        <div class="row-actions">
                          <button class="icon-action-btn" data-large-ql="${fidx}" title="${tr("快速预览（或选中行后按空格）", "Quick Look (or press Space)")}">${icons.eye} <span>${tr("预览", "Quick Look")}</span></button>
                          <button class="icon-action-btn" data-large-reveal="${fidx}" title="${tr("在访达中定位", "Reveal in Finder")}">${icons.folder} <span>${tr("定位", "Reveal")}</span></button>
                          ${
                            f.can_trash
                              ? `<button class="icon-action-btn danger" data-large-trash="${fidx}" title="${tr("移入废纸篓", "Move to Trash")}">${icons.trash} <span>${tr("移入废纸篓", "Move to Trash")}</span></button>`
                              : `<span class="badge badge-muted" title="${escapeHtml(localizeDynamicText(f.block_reason || "") || tr("受保护", "Protected"))}">${tr("受保护", "Protected")}</span>`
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
          ? `<div class="load-more-row"><button class="btn" id="btn-space-more">${tr(`展开更多大文件 (还有 ${filteredLarge.length - visibleLarge.length} 个)`, `Load More (${filteredLarge.length - visibleLarge.length} left)`)}</button></div>`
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
    bindShiftRangeSelect(listSlot, ".space-large-cb", (box, _k, targetChecked) => {
      const f = visibleLarge[Number(box.dataset.largeSel)];
      if (!f || !f.can_trash) return false;
      if (targetChecked) state.spaceSelected.add(f.path);
      else state.spaceSelected.delete(f.path);
      syncBulkBtnLabel();
      renderSpaceActionDock();
      return true;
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
    enhanceSearchClearButton(largeSearchInput);
  }

  syncAllSegIndicators(true);
  renderSpaceLargeListOnly();
}

const SPACE_TYPE_COLORS = {
  media: "#38BDF8",
  disk_image: "#F59E0B",
  archive: "#14B8A6",
  model_data: "#A855F7",
  doc: "#22C55E",
  other: "#64748B",
};
const SPACE_CACHE_MAX_ENTRIES = 16;
const SPACE_CACHE_TTL_MS = 5 * 60 * 1000;

function renderSpaceTypeBreakdownHtml(buckets) {
  if (!Array.isArray(buckets) || !buckets.length) return "";
  const visible = buckets.filter((b) => Number(b.size_bytes || 0) > 0);
  if (!visible.length) return "";
  const segsHtml = visible
    .map((b) => {
      const pct = Math.max(1.5, Number(b.percent) || 0);
      const col = SPACE_TYPE_COLORS[b.key] || "#64748B";
      const lbl = localizeDynamicText(b.label);
      return `<button type="button" class="space-type-seg" data-space-type-filter="${escapeHtml(b.large_filter_key || "all")}" style="flex:${pct} 0 0; background:${col};" title="${escapeHtml(`${lbl} · ${b.size_human} (${b.percent}%)`)}"></button>`;
    })
    .join("");
  const legendHtml = visible
    .map((b) => {
      const col = SPACE_TYPE_COLORS[b.key] || "#64748B";
      const lbl = localizeDynamicText(b.label);
      return `
        <button type="button" class="space-type-pill" data-space-type-filter="${escapeHtml(b.large_filter_key || "all")}" title="${escapeHtml(tr("点击跳转至大文件列表并筛选此类型", "Click to filter Large Files by this type"))}">
          <span class="legend-dot" style="background:${col};"></span>
          <span>${escapeHtml(lbl)}</span>
          <strong class="tabular">${escapeHtml(b.size_human)}</strong>
        </button>
      `;
    })
    .join("");
  return `
    <div class="space-type-breakdown" id="space-type-breakdown">
      <div class="space-type-bar" role="group" aria-label="${escapeHtml(tr("文件类型占用构成", "Storage breakdown by file type"))}">${segsHtml}</div>
      <div class="space-type-legend">${legendHtml}</div>
    </div>
  `;
}

function getCachedSpaceScan(rawPath, minLargeMb) {
  if (!state.spaceScanCache || typeof state.spaceScanCache.get !== "function") return null;
  const norm = _normPosixPath(rawPath || "~") || "~";
  const key = `${norm}::${minLargeMb}`;
  const hit = state.spaceScanCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts > SPACE_CACHE_TTL_MS) {
    state.spaceScanCache.delete(key);
    return null;
  }
  state.spaceScanCache.delete(key);
  state.spaceScanCache.set(key, hit);
  return hit.data;
}

function putCachedSpaceScan(rawPath, minLargeMb, res) {
  if (!res || !state.spaceScanCache || typeof state.spaceScanCache.set !== "function") return;
  const now = Date.now();
  const keys = new Set([
    `${_normPosixPath(rawPath || "~") || "~"}::${minLargeMb}`,
    `${_normPosixPath(res.real_path || rawPath || "~") || "~"}::${minLargeMb}`,
  ]);
  keys.forEach((k) => {
    state.spaceScanCache.delete(k);
    state.spaceScanCache.set(k, { ts: now, data: res });
  });
  while (state.spaceScanCache.size > SPACE_CACHE_MAX_ENTRIES) {
    const oldestKey = state.spaceScanCache.keys().next().value;
    if (!oldestKey) break;
    state.spaceScanCache.delete(oldestKey);
  }
}

export async function runSpaceScan(path, opts = {}) {
  const minLargeMb = Number(state.prefs.large_file_threshold_mb) || 200;
  const historyMode = (opts && opts.historyMode) || "push";
  const targetHistoryIndex = opts && Number.isInteger(opts.targetHistoryIndex) ? opts.targetHistoryIndex : null;
  const applySpaceSuccess = (res) => {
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
  };

  if (opts && opts.useCache) {
    const cached = getCachedSpaceScan(path, minLargeMb);
    if (cached) {
      if (state.activeScan) {
        cancelActiveScan(true, state.activeScan.scanId).catch(() => {});
      }
      applySpaceSuccess(cached);
      return;
    }
  }

  const token = beginScanToken();
  const epoch = token.epoch;
  const prevSpacePath = state.spacePath;
  const prevHistoryIndex = state.spaceHistoryIndex;
  state.spaceSelected.clear();
  renderActionDock("");
  renderScanningOrb(
    tr(`正在统计空间占用：${path === "~" ? "主目录" : path}`, `Analyzing disk usage: ${path === "~" ? "Home" : path}`),
    tr("按实际占用磁盘空间精确计算，已自动跳过软链接死循环", "Calculating true physical disk usage (symlink loops skipped)"),
    async () => {
      await cancelActiveScan(true, token.scanId);
      state.spacePath = prevSpacePath;
      state.spaceHistoryIndex = prevHistoryIndex;
      if (epoch !== state.viewEpoch || state.view !== "space") return;
      renderSpaceView();
      showToast(tr("已停止当前分析", "Analysis stopped"));
    },
    null,
    {
      emblemKey: "space",
      scanId: token.scanId,
      stages: [
        tr("正在并发遍历一级子目录结构", "Scanning top-level folders concurrently"),
        tr("正在计算实际物理占用（识别 APFS 稀疏文件）", "Measuring physical block usage & sparse files"),
        tr("正在聚合大文件排行榜与双环占比树", "Building sunburst chart & large file index"),
      ],
    }
  );
  try {
    const res = await api.scanSpace(path, minLargeMb, token.controller.signal, token.scanId);
    if (!isCurrentScan(token) || epoch !== state.viewEpoch || state.view !== "space") return;
    finishScanToken(token);
    putCachedSpaceScan(path, minLargeMb, res);
    applySpaceSuccess(res);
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

export function navigateSpaceHistory(delta) {
  if (!Array.isArray(state.spaceHistoryStack) || !state.spaceHistoryStack.length) return;
  const nextIdx = state.spaceHistoryIndex + delta;
  if (nextIdx < 0 || nextIdx >= state.spaceHistoryStack.length) {
    showToast(
      delta < 0
        ? tr("已在最早访问的目录", "Already at oldest visited folder")
        : tr("已在最新的目录", "Already at latest visited folder")
    );
    return;
  }
  const targetPath = state.spaceHistoryStack[nextIdx];
  if (targetPath) {
    runSpaceScan(targetPath, { historyMode: "navigate", targetHistoryIndex: nextIdx, useCache: true });
  }
}
