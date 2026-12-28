/* Per-Model Local AI Models Cleaner modal (HuggingFace/MLX, LM Studio, Ollama, ModelScope). */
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
  copyPlainText,
  startModalProgressPoll,
} from "./ui.js";
import { confirmTrashItems, revealByPath, showCombinedReceipt } from "./actions.js";
import { tr, localizeDynamicText } from "./i18n.js";

const AI_PROVIDER_LABELS = {
  huggingface: ["HuggingFace / MLX", "HuggingFace / MLX"],
  ollama: ["Ollama (CLI)", "Ollama (CLI)"],
  lmstudio: ["LM Studio", "LM Studio"],
  modelscope: ["ModelScope", "ModelScope"],
};

export async function loadAIModelsAsync() {
  if (state.aiModelsScanController) {
    const prevId = state.aiModelsScanId;
    try {
      state.aiModelsScanController.abort();
    } catch {}
    if (prevId && typeof api.cancelScan === "function") {
      api.cancelScan(prevId);
    }
  }
  const seq = (state.aiModelsScanSeq || 0) + 1;
  state.aiModelsScanSeq = seq;
  const scanId = `aim_${seq}`;
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  state.aiModelsScanController = controller;
  state.aiModelsScanId = scanId;
  state.aiModelsLoading = true;
  state.aiModelsError = null;
  renderAIModelsModalContent();

  const stopPoll = startModalProgressPoll(
    scanId,
    "ai-scan-live-status",
    controller ? controller.signal : undefined,
    () => Boolean(state.aiModelsModalOpen && state.aiModelsScanId === scanId && state.aiModelsLoading)
  );
  try {
    const res = await api.scanAIModels(controller ? controller.signal : undefined, scanId);
    if (state.aiModelsScanSeq !== seq) return;
    state.aiModelsScanController = null;
    state.aiModelsScanId = null;
    state.aiModelsLoading = false;
    state.aiModelsData = res;
    state.aiModelsSelected.clear();
    if (state.aiModelsModalOpen) {
      renderAIModelsModalContent();
    }
  } catch (err) {
    if (state.aiModelsScanSeq !== seq) return;
    state.aiModelsScanController = null;
    state.aiModelsScanId = null;
    state.aiModelsLoading = false;
    if (err && err.isAbort) return;
    state.aiModelsError = (err && err.message) || tr("未能盘点本地 AI 模型目录", "Failed to scan local AI models");
    if (state.aiModelsModalOpen) {
      renderAIModelsModalContent();
    }
  } finally {
    stopPoll();
  }
}

export function renderAIModelsModalContent(restoreScrollTop = null) {
  if (!state.aiModelsModalOpen) return;
  const modalBody = document.getElementById("modal-body");
  const modalFooter = document.getElementById("modal-footer");
  if (!modalBody || !modalFooter) return;

  const data = state.aiModelsData;
  const allItems = data && Array.isArray(data.items) ? data.items : [];
  const provCounts = {};
  allItems.forEach((it) => {
    provCounts[it.provider] = (provCounts[it.provider] || 0) + 1;
  });
  if (state.aiModelsProviderFilter !== "all" && !(provCounts[state.aiModelsProviderFilter] > 0)) {
    state.aiModelsProviderFilter = "all";
  }

  const visibleItems =
    state.aiModelsProviderFilter === "all"
      ? allItems
      : allItems.filter((it) => it.provider === state.aiModelsProviderFilter);

  const provPillsHtml = [
    `<button type="button" class="chat-app-pill ${state.aiModelsProviderFilter === "all" ? "active" : ""}" data-ai-prov="all">${tr(`全部 (${allItems.length})`, `All (${allItems.length})`)}</button>`,
    ...Object.entries(AI_PROVIDER_LABELS)
      .filter(([key]) => (provCounts[key] || 0) > 0)
      .map(([key, [zh, en]]) => {
        const isAct = state.aiModelsProviderFilter === key;
        return `<button type="button" class="chat-app-pill ${isAct ? "active" : ""}" data-ai-prov="${escapeHtml(key)}">${escapeHtml(tr(zh, en))} (${provCounts[key]})</button>`;
      }),
  ].join("");

  const summaryHtml = data
    ? `<div class="muted tabular" style="font-size:12px;">${tr(`总计占用 <strong>${escapeHtml(data.total_human || "0 B")}</strong> · 可直接移入废纸篓 <strong>${escapeHtml(data.trashable_human || "0 B")}</strong>`, `Total <strong>${escapeHtml(data.total_human || "0 B")}</strong> · Trashable <strong>${escapeHtml(data.trashable_human || "0 B")}</strong>`)}${
        Number(data.cli_managed_bytes || 0) > 0
          ? ` · ${tr(`Ollama 命令行管理 <strong>${escapeHtml(data.cli_managed_human)}</strong>`, `Ollama CLI <strong>${escapeHtml(data.cli_managed_human)}</strong>`)}`
          : ""
      }</div>`
    : `<div class="muted" style="font-size:12px;">${tr("按单模型粒度展示 HuggingFace / MLX / LM Studio / Ollama / ModelScope", "Inspect individual local weights for HuggingFace, MLX, LM Studio, Ollama & ModelScope")}</div>`;

  const listHtml = state.aiModelsLoading
    ? `<div class="card empty-state" style="padding:28px; display:flex; flex-direction:column; align-items:center; gap:10px;">
         <div><span class="btn-spinner"></span> <span id="ai-scan-live-status">${tr("正在按单个模型盘点本地 AI 权重体积…", "Scanning local AI model weights…")}</span></div>
         <button type="button" class="btn btn-sm" id="btn-ai-stop-scan">${icons.stop} ${tr("停止扫描", "Stop Scan")}</button>
       </div>`
    : state.aiModelsError
      ? `<div class="banner banner-danger">${escapeHtml(state.aiModelsError)}</div>`
      : !data
        ? `<div class="card empty-state">${tr("准备扫描本地模型…", "Ready to scan…")}</div>`
        : visibleItems.length
          ? `<div class="item-list">
              ${visibleItems
                .map((it, idx) => {
                  const isCli = Boolean(it.is_cli_managed);
                  const checked = !it.is_blocked && !isCli && state.aiModelsSelected.has(it.path);
                  const ageText = tr(`${Math.round(it.modified_days_ago || 0)} 天未动`, `${Math.round(it.modified_days_ago || 0)}d idle`);
                  const leftCtrl = isCli || it.is_blocked
                    ? `<span class="space-lock-cell" title="${escapeHtml(localizeDynamicText(it.block_reason || "") || tr("命令行管理", "CLI managed"))}" aria-label="${tr("命令行管理", "CLI managed")}">${icons.lock}</span>`
                    : `<input type="checkbox" class="ai-model-cb" data-aiidx="${idx}" ${checked ? "checked" : ""} aria-label="${tr("选择", "Select")} ${escapeHtml(it.name)}" />`;
                  const cmdOrReveal = isCli && it.remove_command
                    ? `<button type="button" class="btn btn-sm" data-ai-copy-cmd="${escapeHtml(it.remove_command)}" title="${escapeHtml(it.remove_command)}">${icons.copy} <span>${tr("复制卸载命令", "Copy rm")}</span></button>`
                    : `<button type="button" class="icon-action-btn" data-ai-reveal="${idx}" title="${tr("在访达中定位", "Reveal in Finder")}">${icons.folder} <span>${tr("定位", "Reveal")}</span></button>`;
                  return `
                    <div class="scan-row ai-model-row ${it.is_blocked && !isCli ? "blocked" : ""}" data-item-path="${escapeHtml(it.path)}">
                      <div class="scan-left">
                        ${leftCtrl}
                        <div style="min-width:0; flex:1;">
                          <div class="scan-title-line">
                            <span class="badge badge-blue">${escapeHtml(it.provider_label)}</span>
                            <strong>${escapeHtml(it.name)}</strong>
                            ${it.variant ? `<span class="badge badge-muted">${escapeHtml(it.variant)}</span>` : ""}
                            <span class="badge badge-muted tabular">${escapeHtml(ageText)}</span>
                          </div>
                          <div class="path-crumb" title="${escapeHtml(it.path)}">${
                            isCli && it.remove_command
                              ? `<span class="mono">${escapeHtml(it.remove_command)}</span> · ${escapeHtml(tr("共享分片结构，请用终端命令移除", "Shared blobs — remove safely via Ollama CLI"))}`
                              : `${escapeHtml(formatPathBreadcrumb(it.path))} · ${escapeHtml(formatFriendlyTime(it.mtime_iso))}`
                          }</div>
                        </div>
                      </div>
                      <div class="scan-right">
                        <div class="size-tag">${escapeHtml(it.size_human)}</div>
                        <div class="row-actions">${cmdOrReveal}</div>
                      </div>
                    </div>
                  `;
                })
                .join("")}
            </div>`
          : `<div class="card empty-state" style="padding:26px;">${tr("当前筛选下未检测到大于 1 MB 的本地 AI 模型文件（支持 Ollama / LM Studio / HuggingFace / MLX / ModelScope）。", "No local AI model weights over 1 MB found (Ollama / LM Studio / HuggingFace / MLX / ModelScope).")}</div>`;

  modalBody.innerHTML = `
    <div class="chat-modal-top">
      <div class="ai-models-toolbar">
        ${summaryHtml}
        <button type="button" class="btn btn-sm" id="btn-ai-refresh" ${state.aiModelsLoading ? "disabled" : ""}>${icons.refresh} ${tr("重新扫描", "Rescan")}</button>
      </div>
      ${allItems.length ? `<div class="chat-app-pills" style="margin-top:8px;">${provPillsHtml}</div>` : ""}
      <div class="chat-tip-banner">
        <span>🧠</span>
        <span>${tr("仅列出独立完整模型目录（如 HuggingFace models--*、LM Studio、ModelScope），不误删整个模型仓；Ollama 共享分片提供一键复制 `ollama rm` 命令防连带损坏。", "Lists self-contained models individually without wiping whole hubs. Ollama models offer a safe `ollama rm` command copy to protect shared blobs.")}</span>
      </div>
    </div>
    <div class="chat-modal-scroll">${listHtml}</div>
  `;

  const updateFooterOnly = () => {
    const selectedItems = allItems.filter((it) => !it.is_cli_managed && !it.is_blocked && state.aiModelsSelected.has(it.path));
    const selBytes = selectedItems.reduce((s, it) => s + (Number(it.size_bytes) || 0), 0);
    const selectableVisible = visibleItems.filter((it) => !it.is_cli_managed && !it.is_blocked);
    modalFooter.innerHTML = `
      <div class="muted tabular" style="margin-right:auto;">
        ${tr(`已选 <strong>${selectedItems.length}</strong> 个模型 · 预计移入废纸篓 <strong>${formatSize(selBytes)}</strong>`, `Selected <strong>${selectedItems.length}</strong> model(s) · Trash <strong>${formatSize(selBytes)}</strong>`)}
      </div>
      <div style="display:flex; gap:8px; flex-wrap:wrap;">
        <button type="button" class="btn btn-sm" id="btn-ai-select-visible" ${!selectableVisible.length || state.aiModelsLoading ? "disabled" : ""}>${tr(`勾选当前 (${selectableVisible.length})`, `Select Visible (${selectableVisible.length})`)}</button>
        <button type="button" class="btn btn-sm" id="btn-ai-clear" ${!selectedItems.length || state.aiModelsLoading ? "disabled" : ""}>${tr("清空选择", "Clear")}</button>
        <button type="button" class="btn btn-danger btn-sm" id="btn-ai-trash" ${!selectedItems.length || state.aiModelsLoading ? "disabled" : ""}>${icons.trash} ${tr(`移入废纸篓 (${selectedItems.length})`, `Move to Trash (${selectedItems.length})`)}</button>
      </div>
    `;
    const selVisBtn = document.getElementById("btn-ai-select-visible");
    if (selVisBtn) {
      selVisBtn.onclick = () => {
        selectableVisible.forEach((it) => state.aiModelsSelected.add(it.path));
        modalBody.querySelectorAll(".ai-model-cb").forEach((cb) => {
          cb.checked = true;
        });
        updateFooterOnly();
      };
    }
    const clearBtn = document.getElementById("btn-ai-clear");
    if (clearBtn) {
      clearBtn.onclick = () => {
        state.aiModelsSelected.clear();
        modalBody.querySelectorAll(".ai-model-cb").forEach((cb) => {
          cb.checked = false;
        });
        updateFooterOnly();
      };
    }
    const trashBtn = document.getElementById("btn-ai-trash");
    if (trashBtn) {
      trashBtn.onclick = () => {
        const chosen = allItems.filter((it) => !it.is_cli_managed && !it.is_blocked && state.aiModelsSelected.has(it.path));
        if (!chosen.length) return;
        confirmTrashItems(
          chosen.map((it) => ({
            name: `${it.provider_label}: ${it.name}`,
            path: it.path,
            size_bytes: it.size_bytes,
            size_human: it.size_human,
          })),
          async () => {
            const receipt = await api.trashPaths(chosen.map((it) => it.path), "ai_model_cleanup");
            return async () => {
              closeModal({ skipRestoreParent: true });
              invalidateAfterDataMutation({ invalidateCleanup: true, invalidateOverview: true, invalidateAiModels: true });
              state.aiModelsData = null;
              state.aiModelsSelected.clear();
              showCombinedReceipt([receipt], () => openAIModelsModal());
            };
          },
          { restoreParent: () => openAIModelsModal() }
        );
      };
    }
  };

  updateFooterOnly();

  const refreshBtn = document.getElementById("btn-ai-refresh");
  if (refreshBtn) {
    refreshBtn.onclick = () => loadAIModelsAsync();
  }
  modalBody.querySelectorAll("[data-ai-prov]").forEach((btn) => {
    btn.onclick = () => {
      state.aiModelsProviderFilter = btn.dataset.aiProv || "all";
      renderAIModelsModalContent(0);
    };
  });
  modalBody.querySelectorAll("[data-ai-copy-cmd]").forEach((btn) => {
    btn.onclick = async () => {
      const cmd = btn.getAttribute("data-ai-copy-cmd") || "";
      if (!cmd) return;
      const ok = await copyPlainText(cmd);
      showToast(ok ? tr("已复制 Ollama 卸载命令（请在终端粘贴运行）", "Copied `ollama rm` command") : cmd);
    };
  });
  modalBody.querySelectorAll("[data-ai-reveal]").forEach((btn) => {
    btn.onclick = () => {
      const item = visibleItems[Number(btn.dataset.aiReveal)];
      if (item) revealByPath(item.path);
    };
  });
  modalBody.querySelectorAll(".ai-model-cb").forEach((cb) => {
    cb.onchange = () => {
      const item = visibleItems[Number(cb.dataset.aiidx)];
      if (!item || item.is_blocked || item.is_cli_managed) return;
      if (cb.checked) state.aiModelsSelected.add(item.path);
      else state.aiModelsSelected.delete(item.path);
      updateFooterOnly();
    };
  });
  bindShiftRangeSelect(modalBody, ".ai-model-cb", (box, _k, targetChecked) => {
    const item = visibleItems[Number(box.dataset.aiidx)];
    if (!item || item.is_blocked || item.is_cli_managed) return false;
    if (targetChecked) state.aiModelsSelected.add(item.path);
    else state.aiModelsSelected.delete(item.path);
    updateFooterOnly();
    return true;
  });

  if (restoreScrollTop !== null && Number.isFinite(restoreScrollTop)) {
    const scroller = modalBody.querySelector(".chat-modal-scroll");
    if (scroller) scroller.scrollTop = restoreScrollTop;
  }

  const stopAiBtn = document.getElementById("btn-ai-stop-scan");
  if (stopAiBtn) {
    stopAiBtn.onclick = () => {
      const sid = state.aiModelsScanId;
      if (state.aiModelsScanController) {
        try {
          state.aiModelsScanController.abort();
        } catch {}
      }
      state.aiModelsScanController = null;
      state.aiModelsScanId = null;
      state.aiModelsLoading = false;
      if (sid && typeof api.cancelScan === "function") {
        api.cancelScan(sid);
      }
      renderAIModelsModalContent();
      showToast(tr("已停止当前扫描", "Scan stopped"));
    };
  }
}

export function openAIModelsModal() {
  state.aiModelsModalOpen = true;
  openModal(tr("本地 AI 模型专清", "Local AI Models Cleaner"), "", "", "modal-ai-models", {
    onClose: () => {
      state.aiModelsModalOpen = false;
      if (state.aiModelsScanController) {
        const sid = state.aiModelsScanId;
        try {
          state.aiModelsScanController.abort();
        } catch {}
        state.aiModelsScanController = null;
        state.aiModelsScanId = null;
        state.aiModelsLoading = false;
        if (sid && typeof api.cancelScan === "function") {
          api.cancelScan(sid);
        }
      }
    },
  });
  renderAIModelsModalContent(0);
  if (!state.aiModelsData && !state.aiModelsLoading && !state.aiModelsError) {
    loadAIModelsAsync();
  }
}
