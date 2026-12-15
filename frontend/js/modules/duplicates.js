/* Exact Duplicate Finder and Similar Image Perceptual Matcher. */
import { api, icons, state, PAGE_SIZE_DUP_GROUPS } from "./state.js";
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
  renderScanningOrb,
  animateRemovedRows,
  syncAllSegIndicators,
  bindShiftRangeSelect,
} from "./ui.js";
import { tr } from "./i18n.js";
import { confirmTrashItems, quickLookByPath, revealByPath, showCombinedReceipt, openImageLightbox } from "./actions.js";
import { bindSpaceCrumbBarEvents, formatSpaceIdleTargetLabel, renderSpaceDirMenuHtml } from "./space.js";

export function scoreDuplicateKeepPriority(filePath, mtime = 0) {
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

export function renderDuplicateTab() {
  const container = document.getElementById("view-container");
  const modeBarHtml = `
    <div class="subtab-bar">
      <div class="seg-control">
        <button class="seg-btn ${state.dupMode === "exact" ? "active" : ""}" id="dup-mode-exact">${tr("完全相同的文件", "Exact Duplicates")}</button>
        <button class="seg-btn ${state.dupMode === "similar" ? "active" : ""}" id="dup-mode-similar">${tr("画面相似的图片", "Similar Photos")}</button>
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
                        ? `<button class="dup-thumb-btn" data-thumb-group="${gidx}" title="${tr("点击查看大图", "Preview image")}"><img src="${firstThumb}" loading="lazy" alt="${tr("缩略图", "Thumbnail")}" /></button>`
                        : `<div class="dup-thumb-btn">${icons.image}</div>`
                    }
                    <div style="min-width:0;">
                      <div class="scan-title-line">
                        <span>${escapeHtml(g.files[0].name)}</span>
                        <span class="badge badge-muted">${tr(`${g.files.length} 份内容 100% 相同`, `${g.files.length} identical files`)}</span>
                        ${
                          g.has_different_names
                            ? `<span class="badge badge-yellow">${tr("不同文件名", "Different Names")}</span>`
                            : `<span class="badge badge-green">${tr("同名副本", "Same Name")}</span>`
                        }
                        <span class="badge badge-red dup-group-sel-badge ${selectedInGroup > 0 ? "" : "hidden"}">${tr(`已选清理 ${selectedInGroup} 份`, `Selected ${selectedInGroup}`)}</span>
                      </div>
                      <div class="muted tabular" style="margin-top:2px;">
                        ${tr(`单文件 ${g.size_human} · 最多可省 <strong>${g.wasted_human}</strong>`, `Each ${g.size_human} · Save up to <strong>${g.wasted_human}</strong>`)}
                      </div>
                    </div>
                  </div>
                  <div style="display:flex; align-items:center; gap:8px; flex-shrink:0;">
                    <span class="muted">${isExpanded ? tr("收起", "Collapse") : tr("展开核对", "Expand")}</span>
                    <span style="display:inline-flex; transform:${isExpanded ? "rotate(180deg)" : "rotate(0deg)"}; transition:transform 0.15s;">${icons.chevronDown}</span>
                  </div>
                </div>
                ${
                  g.has_different_names
                    ? `<div class="dup-diff-banner">${icons.alertTriangle} <span>${tr("这组文件内容完全相同，但文件名不同，可能是不同编号文件夹的配套素材，删除前请确认。", "Identical bytes with different file names — verify before trashing.")}</span></div>`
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
                              ? `<span class="badge badge-muted dup-row-status-badge">${tr("受保护", "Protected")}</span>`
                              : checked
                              ? `<span class="badge badge-red dup-row-status-badge">${tr("待移入废纸篓", "Will Trash")}</span>`
                              : `<span class="badge badge-green dup-row-status-badge">${isLastSurvivor ? tr("至少保留 1 份", "Keep at least 1") : tr("将保留", "Keep")}</span>`;
                            const thumbHtml = g.is_image
                              ? `<button class="dup-thumb-btn" data-thumb-g="${gidx}" data-thumb-f="${fidx}" title="${tr("点击放大预览图片", "Preview image")}"><img src="${api.thumbnailUrl(f.path)}" loading="lazy" alt="${escapeHtml(f.name)}" /></button>`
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
                                    <div class="muted tabular" style="margin-top:2px;">${tr("修改于 ", "Modified ")}${escapeHtml(formatFriendlyTime(f.mtime_iso))}</div>
                                    <details class="tech-details">
                                      <summary>${tr("查看完整路径", "Full path")}</summary>
                                      <div class="tech-details-body mono">${escapeHtml(f.path)}</div>
                                    </details>
                                  </div>
                                </div>
                                <div class="row-actions" style="opacity:1;">
                                  <button class="icon-action-btn" data-dup-ql-g="${gidx}" data-dup-ql-f="${fidx}" title="${tr("快速预览（或选中行后按空格）", "Quick Look (or press Space)")}">${icons.eye} <span>${tr("预览", "Quick Look")}</span></button>
                                  <button class="icon-action-btn" data-dup-reveal-g="${gidx}" data-dup-reveal-f="${fidx}" title="${tr("在访达中定位", "Reveal in Finder")}">${icons.folder} <span>${tr("定位", "Reveal")}</span></button>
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
      : `<div class="card empty-state">${tr("当前筛选条件下暂无重复文件", "No duplicate files under current filter.")}</div>`
    : "";

  const bodyHtml = d
    ? `
      <div class="banner banner-success">
        <div class="tabular">
          ${tr(`发现 <strong>${d.total_groups}</strong> 组内容 100% 相同的文件 · 最多可节省 <strong>${d.total_wasted_human}</strong>（系统会强制每组至少保留 1 份，绝不会全部删光）`, `Found <strong>${d.total_groups}</strong> duplicate groups · Save up to <strong>${d.total_wasted_human}</strong> (at least 1 copy is always kept per group)`)}
        </div>
        <details class="tech-details" style="margin-top:0;">
          <summary>${tr("查看技术细节", "Technical Details")}</summary>
          <div class="tech-details-body tabular">${tr(`已扫描文件 ${d.funnel.total_files_scanned} 个 → 同体积候选 ${d.funnel.stage1_size_candidates} 个 → 局部比对 ${d.funnel.stage2_partial_hash_candidates} 个 → 完全一致 ${d.funnel.stage3_exact_duplicate_files} 个`, `Scanned ${d.funnel.total_files_scanned} files → Size matches ${d.funnel.stage1_size_candidates} → Partial hash ${d.funnel.stage2_partial_hash_candidates} → Exact duplicates ${d.funnel.stage3_exact_duplicate_files}`)}</div>
        </details>
      </div>

      <div class="category-tabs">
        <button class="cat-pill ${state.dupFilter === "all" ? "active" : ""}" data-dfilter="all">${tr(`全部重复 (${d.groups.length})`, `All Duplicates (${d.groups.length})`)}</button>
        <button class="cat-pill ${state.dupFilter === "same_name" ? "active" : ""}" data-dfilter="same_name">${tr(`仅看同名重复 · 推荐优先清 (${sameNameCount})`, `Same Name · Recommended (${sameNameCount})`)}</button>
        <button class="cat-pill ${state.dupFilter === "diff_name" ? "active" : ""}" data-dfilter="diff_name">${tr(`不同名但内容相同 (${diffNameCount})`, `Different Name (${diffNameCount})`)}</button>
      </div>

      <div class="dup-strategy-bar">
        <button class="btn btn-sm" id="btn-keep-shallow" title="${tr("优先保留文稿/图片等浅层归档路径，自动勾选下载目录与深层副本", "Prefer archive/shallow folders and select Downloads or deep copies")}">${tr("优先保留浅层/归档路径", "Keep Shallow / Archive")}</button>
        <button class="btn btn-sm" id="btn-keep-oldest">${tr("保留最早，选其余", "Keep Oldest")}</button>
        <button class="btn btn-sm" id="btn-keep-newest">${tr("保留最新，选其余", "Keep Newest")}</button>
        <label class="toggle-pill" title="${tr("开启后，所有一键勾选策略仅作用于文件名完全相同的组，自动跳过不同名素材组", "When enabled, smart selectors only pick groups with matching file names")}">
          <input type="checkbox" id="cb-dup-same-name-only" ${state.dupSameNameOnly ? "checked" : ""} />
          <span>${tr("仅在同名副本中勾选", "Same-name groups only")}</span>
        </label>
      </div>

      <div class="item-list">${groupsHtml}</div>
      ${
        hasMoreGroups
          ? `<div class="load-more-row"><button class="btn" id="btn-dup-more">${tr(`展开更多重复组 (还有 ${filteredGroups.length - visibleGroups.length} 组)`, `Load More (${filteredGroups.length - visibleGroups.length} left)`)}</button></div>`
          : ""
      }
    `
    : `<div class="card empty-state">${tr("选择一个文件夹（如「下载」或素材目录），帮您找出内容完全相同的重复图片与文件。每组都会强制至少保留 1 份，支持图片缩略图预览核对。", "Choose a folder (such as Downloads or an external drive) to find byte-identical duplicates. At least 1 copy per group is always locked.")}</div>`;

  container.innerHTML = `
    <div class="card">
      <div class="dup-header-bar">
        ${modeBarHtml}
        <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
          <span class="muted tabular" title="${escapeHtml(defaultTarget)}">${tr("目标：", "Target: ")}<strong style="color:var(--text-primary);">${escapeHtml(formatSpaceIdleTargetLabel(defaultTarget))}</strong></span>
          ${renderSpaceDirMenuHtml(defaultTarget, {
            extraPresets: [
              { path: "~/Downloads", label: tr("下载 (~/Downloads)", "Downloads (~/Downloads)") },
              { path: "~/Desktop", label: tr("桌面 (~/Desktop)", "Desktop (~/Desktop)") },
              { path: "~/Documents", label: tr("文稿 (~/Documents)", "Documents (~/Documents)") },
              { path: "~", label: tr("主目录 (~)", "Home (~)") },
            ],
          })}
          <label class="toggle-pill" title="${tr("关闭后可找出 1 KB ~ 1 MB 的零碎小文件", "Disable to include 1 KB – 1 MB small files")}">
            <input type="checkbox" id="cb-dup-skip-small" ${state.dupSkipSmall ? "checked" : ""} />
            <span>${tr("跳过 <1 MB", "Skip <1 MB")}</span>
          </label>
          <button class="btn btn-primary btn-sm" id="btn-run-dup">${icons.search} ${d ? tr("重新查找", "Rescan") : tr("查找重复文件", "Find Duplicates")}</button>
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
        <span>${tr(`已选 <strong>${nextCount}</strong> 个副本 · 预计移入废纸篓 <strong>${formatSize(nextBytes)}</strong>`, `Selected <strong>${nextCount}</strong> copies · Trash <strong>${formatSize(nextBytes)}</strong>`)}</span>
      </div>
      <div class="dock-actions">
        <button class="btn btn-sm" id="btn-dup-clear">${tr("清空选择", "Clear")}</button>
        <button class="btn btn-danger" id="btn-dup-trash" ${nextCount === 0 ? "disabled" : ""}>${icons.trash} ${tr(`移入废纸篓 (${nextCount})`, `Move to Trash (${nextCount})`)}</button>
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
      if (selectedInGroup > 0) selBadge.textContent = tr(`已选清理 ${selectedInGroup} 份`, `Selected ${selectedInGroup}`);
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
          badge.textContent = tr("受保护", "Protected");
        } else if (checked) {
          badge.classList.add("badge-red");
          badge.textContent = tr("待移入废纸篓", "Will Trash");
        } else {
          badge.classList.add("badge-green");
          badge.textContent = isLastSurvivor ? tr("至少保留 1 份", "Keep at least 1") : tr("将保留", "Keep");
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
            showToast(tr("每组重复文件至少需保留 1 份", "Keep at least 1 copy per duplicate group"));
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
    bindShiftRangeSelect(container, ".dup-cb", (box, _k, targetChecked) => {
      const gidx = Number(box.dataset.dg);
      const g = visibleGroups[gidx];
      const f = g && g.files[Number(box.dataset.df)];
      if (!g || !f || !f.can_trash) return false;
      if (targetChecked) {
        const unchecked = g.files.filter((x) => !state.dupSelected.has(x.path)).length;
        if (unchecked <= 1) {
          showToast(tr("每组重复文件至少需保留 1 份", "Keep at least 1 copy per duplicate group"));
          return false;
        }
        state.dupSelected.add(f.path);
      } else {
        state.dupSelected.delete(f.path);
      }
      syncDupGroupUI(gidx);
      updateDupDockOnly();
      return true;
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
          ? tr(`已按策略选中 ${touchedGroups} 组共 ${selectedFiles} 个可清理副本（每组均保留至少 1 份）`, `Selected ${selectedFiles} copies across ${touchedGroups} groups (at least 1 kept per group)`)
          : tr("当前筛选范围内没有可勾选的副本", "No selectable copies in current filter")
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


export function renderSimilarImagesTab(container, modeBarHtml) {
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
                    <span>${tr(`相似图片组（共 ${g.files.length} 张）`, `Similar Photos (${g.files.length})`)}</span>
                    <span class="badge badge-blue">${tr("预计可释放 ", "Est. reclaimable ")}${escapeHtml(g.reclaimable_human)}</span>
                  </div>
                  <span class="muted tabular">${tr("画质最佳项已标绿推荐保留", "Best quality marked green")}</span>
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
                          <button class="similar-thumb-wrap" data-sim-thumb-g="${gidx}" data-sim-thumb-f="${fidx}" title="${tr("点击查看大图", "Preview image")}">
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
                                ? `<span class="badge badge-green sim-row-status-badge">${tr("画质更高 · 建议保留", "Best quality · Keep")}</span>`
                                : isLastSurvivor
                                  ? `<span class="badge badge-green sim-row-status-badge">${tr("最后 1 张已锁定", "Last photo locked")}</span>`
                                  : `<span class="badge badge-muted sim-row-status-badge">${tr("较低画质/副本", "Lower quality / copy")}</span>`
                            }
                          </div>
                          <div style="display:flex; justify-content:space-between; align-items:center; margin-top:auto; padding-top:4px; border-top:1px solid var(--border);">
                            <label class="toggle-pill">
                              <input type="checkbox" class="sim-cb" data-sg="${gidx}" data-sf="${fidx}" ${checked ? "checked" : ""} ${disabled ? "disabled" : ""} />
                              <span class="sim-cb-label">${checked ? tr("清理此张", "Trash") : tr("保留此张", "Keep")}</span>
                            </label>
                            <div style="display:flex; align-items:center; gap:4px;">
                              <button class="icon-action-btn" data-sim-ql-g="${gidx}" data-sim-ql-f="${fidx}" title="${tr("快速预览（或选中卡片后按空格）", "Quick Look (or press Space)")}">${icons.eye}</button>
                              <button class="icon-action-btn" data-sim-reveal-g="${gidx}" data-sim-reveal-f="${fidx}" title="${tr("在访达中定位", "Reveal in Finder")}">${icons.folder}</button>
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
      : `<div class="card empty-state">${tr(`未在该目录下发现画面相似的重复图片（已扫描 ${d.total_images_scanned} 张图片）。`, `No similar photos found here (${d.total_images_scanned} images scanned).`)}</div>`
    : `<div class="card empty-state">${tr("选择相册或素材目录，自动识别同一画面不同格式（JPG/PNG/WebP）或不同分辨率的相似图片，并智能推荐保留画质最高的一张。", "Choose a folder to detect visually similar photos across formats (JPG/PNG/WebP) and resolutions. Best quality is kept automatically.")}</div>`;

  container.innerHTML = `
    <div class="card">
      <div class="dup-header-bar">
        ${modeBarHtml}
        <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
          <span class="muted tabular" title="${escapeHtml(defaultTarget)}">${tr("目标：", "Target: ")}<strong style="color:var(--text-primary);">${escapeHtml(formatSpaceIdleTargetLabel(defaultTarget))}</strong></span>
          ${renderSpaceDirMenuHtml(defaultTarget, {
            extraPresets: [
              { path: "~/Downloads", label: tr("下载 (~/Downloads)", "Downloads (~/Downloads)") },
              { path: "~/Pictures", label: tr("图片 (~/Pictures)", "Pictures (~/Pictures)") },
              { path: "~/Desktop", label: tr("桌面 (~/Desktop)", "Desktop (~/Desktop)") },
              { path: "~", label: tr("主目录 (~)", "Home (~)") },
            ],
          })}
          <select class="select-input" id="sim-sensitivity-select">
            <option value="strict" ${state.simSensitivity === "strict" ? "selected" : ""}>${tr("极度相似（推荐）", "Very Similar (Recommended)")}</option>
            <option value="relaxed" ${state.simSensitivity === "relaxed" ? "selected" : ""}>${tr("较为相似", "Loosely Similar")}</option>
          </select>
          <button class="btn btn-primary btn-sm" id="btn-run-sim">${icons.search} ${d ? tr("重新识别", "Rescan") : tr("识别相似图片", "Find Similar Photos")}</button>
        </div>
      </div>
    </div>
    ${
      d
        ? `
          <div class="banner banner-success"><span class="tabular">${tr(`已扫描 <strong>${d.total_images_scanned}</strong> 张图片 · 发现 <strong>${d.total_groups}</strong> 组相似图片（建议清理预计可省 <strong>${escapeHtml(d.total_reclaimable_human)}</strong> · 每组强制保留至少 1 张）`, `Scanned <strong>${d.total_images_scanned}</strong> images · Found <strong>${d.total_groups}</strong> similar groups (save up to <strong>${escapeHtml(d.total_reclaimable_human)}</strong> · ≥1 kept per group)`)}</span></div>
          ${
            d.groups && d.groups.length
              ? `
                <div class="dup-strategy-bar">
                  <button type="button" class="btn btn-sm" id="btn-sim-keep-best">${tr("保留画质最高，选其余", "Keep Highest Quality")}</button>
                  <button type="button" class="btn btn-sm" id="btn-sim-keep-newest">${tr("保留最新修改，选其余", "Keep Newest")}</button>
                  <button type="button" class="btn btn-sm" id="btn-sim-keep-non-downloads">${tr("优先保留非下载目录", "Prefer Non-Downloads")}</button>
                </div>
              `
              : ""
          }
        `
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
      if (lbl) lbl.textContent = checked ? tr("清理此张", "Trash") : tr("保留此张", "Keep");
      const badge = sc.querySelector(".sim-row-status-badge");
      if (badge) {
        badge.classList.remove("badge-green", "badge-muted");
        if (f.is_recommended_keep) {
          badge.classList.add("badge-green");
          badge.textContent = tr("画质更高 · 建议保留", "Best quality · Keep");
        } else if (isLastSurvivor) {
          badge.classList.add("badge-green");
          badge.textContent = tr("最后 1 张已锁定", "Last photo locked");
        } else {
          badge.classList.add("badge-muted");
          badge.textContent = tr("较低画质/副本", "Lower quality / copy");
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
        <span>${tr(`已选 <strong>${nextCount}</strong> 张相似副本 · 预计释放 <strong>${formatSize(nextBytes)}</strong>`, `Selected <strong>${nextCount}</strong> photos · Trash <strong>${formatSize(nextBytes)}</strong>`)}</span>
      </div>
      <div class="dock-actions">
        <button class="btn btn-sm" id="btn-sim-pick-lower">${tr("自动勾选非最高画质副本", "Auto-Pick Lower Quality")}</button>
        <button class="btn btn-sm" id="btn-sim-clear">${tr("清空选择", "Clear")}</button>
        <button class="btn btn-danger" id="btn-sim-trash" ${nextCount === 0 ? "disabled" : ""}>${icons.trash} ${tr(`移入废纸篓 (${nextCount})`, `Move to Trash (${nextCount})`)}</button>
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
    const applySimStrategy = (pickKeeperFn, toastMsg) => {
      state.simSelected.clear();
      let pickedCount = 0;
      (d.groups || []).forEach((g, gidx) => {
        const files = Array.isArray(g.files) ? g.files : [];
        if (files.length < 2) return;
        const keeper = pickKeeperFn(files) || files[0];
        files.forEach((f) => {
          if (f !== keeper && f.can_trash) {
            state.simSelected.add(f.path);
            pickedCount += 1;
          }
        });
        syncSimGroupUI(gidx);
      });
      updateSimDockOnly();
      showToast(toastMsg(pickedCount));
    };

    const simKeepBestBtn = document.getElementById("btn-sim-keep-best");
    if (simKeepBestBtn) {
      simKeepBestBtn.onclick = () =>
        applySimStrategy(
          (files) => files.find((f) => f.is_recommended_keep) || files[0],
          (n) => tr(`已勾选 ${n} 张较低画质/副本，保留每组最优画质`, `Selected ${n} lower-quality copies, keeping best quality per group`)
        );
    }

    const simKeepNewestBtn = document.getElementById("btn-sim-keep-newest");
    if (simKeepNewestBtn) {
      simKeepNewestBtn.onclick = () =>
        applySimStrategy(
          (files) =>
            files.reduce((best, cur) => ((Number(cur.mtime) || 0) > (Number(best.mtime) || 0) ? cur : best), files[0]),
          (n) => tr(`已勾选 ${n} 张较早图片，每组保留最新修改的一张`, `Selected ${n} older copies, keeping newest per group`)
        );
    }

    const simKeepNonDlBtn = document.getElementById("btn-sim-keep-non-downloads");
    if (simKeepNonDlBtn) {
      simKeepNonDlBtn.onclick = () =>
        applySimStrategy(
          (files) =>
            files.find((f) => !String(f.path || "").includes("/Downloads/") && f.is_recommended_keep) ||
            files.find((f) => !String(f.path || "").includes("/Downloads/")) ||
            files.find((f) => f.is_recommended_keep) ||
            files[0],
          (n) => tr(`已优先保留相册/非下载目录图片并勾选 ${n} 张副本`, `Selected ${n} copies, preferring non-Downloads locations`)
        );
    }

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
            showToast(tr("每组相似图片至少需保留 1 张", "Keep at least 1 photo per similar group"));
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
    bindShiftRangeSelect(container, ".sim-cb", (box, _k, targetChecked) => {
      const gidx = Number(box.dataset.sg);
      const g = d.groups[gidx];
      const f = g && g.files[Number(box.dataset.sf)];
      if (!g || !f || !f.can_trash) return false;
      if (targetChecked) {
        const unchecked = g.files.filter((x) => !state.simSelected.has(x.path)).length;
        if (unchecked <= 1) {
          showToast(tr("每组相似图片至少需保留 1 张", "Keep at least 1 photo per similar group"));
          return false;
        }
        state.simSelected.add(f.path);
      } else {
        state.simSelected.delete(f.path);
      }
      syncSimGroupUI(gidx);
      updateSimDockOnly();
      return true;
    });
  }
}

export async function runSimilarImagesScan(path) {
  const token = beginScanToken();
  const epoch = token.epoch;
  renderActionDock("");
  renderScanningOrb(
    tr(`正在识别画面相似图片：${path === "~" ? "主目录" : path}`, `Scanning similar photos: ${path === "~" ? "Home" : path}`),
    tr("按视觉特征智能匹配不同格式、不同分辨率的同画面照片（仅本机计算）", "Matching visually similar photos locally across formats and resolutions"),
    async () => {
      await cancelActiveScan(true, token.scanId);
      if (epoch !== state.viewEpoch || state.view !== "space" || state.spaceSubTab !== "dup") return;
      renderDuplicateTab();
      showToast(tr("已停止当前扫描", "Scan stopped"));
    },
    null,
    {
      emblemKey: "space",
      stages: [
        tr("正在收集可见图片路径与只读缩略特征", "Collecting image paths and perceptual features"),
        tr("正在比对画面结构与色彩直方图", "Comparing visual structure and color histograms"),
        tr("正在整理保留建议与可释放体积", "Ranking best-quality keepers and savings"),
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

export async function runDuplicateScan(path) {
  const token = beginScanToken();
  const epoch = token.epoch;
  renderActionDock("");
  const minKb = state.dupSkipSmall ? 1024 : 1;
  renderScanningOrb(
    tr(`正在查找重复文件：${path === "~" ? "主目录" : path}`, `Finding duplicates: ${path === "~" ? "Home" : path}`),
    state.dupSkipSmall
      ? tr("当前已跳过小于 1 MB 的零碎小文件，优先定位真正占空间的重复副本", "Skipping small files under 1 MB to focus on high-impact duplicates")
      : tr("正在对比文件内容，确保 100% 完全相同才会分组展示", "Verifying exact SHA-256 byte matches before grouping"),
    async () => {
      await cancelActiveScan(true, token.scanId);
      if (epoch !== state.viewEpoch || state.view !== "space" || state.spaceSubTab !== "dup") return;
      renderDuplicateTab();
      showToast(tr("已停止当前查找", "Duplicate search stopped"));
    },
    null,
    {
      emblemKey: "space",
      scanId: token.scanId,
      stages: [
        tr("正在按文件精确字节大小分组初筛", "Grouping files by exact byte size"),
        tr("正在分段校验局部与完整 SHA-256 指纹", "Hashing partial & full SHA-256 digests"),
        tr("正在标记同名副本与跨路径保留优先项", "Ranking archive paths & same-name copies"),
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
