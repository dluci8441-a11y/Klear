/* Smart Scan Overview, Health Score Engine, and Hardware Details Modal. */
import { api, icons, charts, state, runtime, appHooks } from "./state.js";
import {
  escapeHtml,
  copyPlainText,
  openModal,
  closeModal,
  showToast,
  formatSize,
  beginScanToken,
  isCurrentScan,
  finishScanToken,
  cancelActiveScan,
  renderActionDock,
  renderFdaBanner,
  setSidebarCollapsed,
  renderImmersiveStageHtml,
  bindStageParallax,
  syncOverviewIdleLock,
  renderCompletionSummary,
  invalidateAfterDataMutation,
  animateNumberTween,
  getTimeGreeting,
  sleep,
  closeBentoInfoPopovers,
} from "./ui.js";
import { tr, localizeDynamicText } from "./i18n.js";
import { confirmTrashItems, openTrashInspectorModal } from "./actions.js";

export function renderUnifiedStatusFooterHtml(overview, hw, hwLoading) {
  if (!overview) return "";

  // Segment 1: 本机硬件与电池健康 (keep concise so battery % is never truncated)
  let hwDot = hw ? (hw.battery && hw.battery.needs_service || (hw.storage && hw.storage.smart_abnormal) ? "dot-yellow" : "dot-green") : "dot-blue";
  let hwSummary = hwLoading ? tr("正在读取芯片与电池…", "Reading chip & battery…") : tr("本机硬件信息待读取", "Hardware details pending");
  if (hw) {
    const b = hw.basic || {};
    const bat = hw.battery || {};
    const batCond = localizeDynamicText(bat.condition_label || tr("正常", "Normal"));
    const batShort = bat.has_battery
      ? tr(`电池 ${bat.max_capacity_percent !== null && bat.max_capacity_percent !== undefined ? `${bat.max_capacity_percent}%` : batCond}`, `Battery ${bat.max_capacity_percent !== null && bat.max_capacity_percent !== undefined ? `${bat.max_capacity_percent}%` : batCond}`)
      : tr("交流供电", "AC Power");
    hwSummary = [b.chip_name || b.machine_name, b.memory_total_human, batShort].filter(Boolean).join(" · ");
  }

  // Segment 2: 空间小账本 (concise label + colored delta pill, avoid repeating size text)
  const trend = overview.space_trend;
  const hasDiff = Boolean(trend && trend.has_comparison);
  const trendDot = hasDiff && trend.delta_bytes > 0 ? "dot-yellow" : "dot-green";
  const trendLabel = hasDiff ? tr(`近 ${trend.days_ago || 1} 天空间变化`, `${trend.days_ago || 1}d Space Delta`) : tr("空间变化小账本", "Space Ledger");
  const trendPillHtml = hasDiff
    ? `<span class="badge ${trend.delta_bytes > 0 ? "badge-yellow" : "badge-green"} tabular">${escapeHtml(trend.delta_human)}</span>`
    : `<span class="unified-footer-action">${tr("分析空间 ›", "Analyze ›")}</span>`;
  const trendTooltip = localizeDynamicText((trend && trend.summary_text) || tr("空间账本持续追踪变化", "Space ledger tracks storage deltas over time"));

  // Segment 3: 废纸篓状态 (flex: 0 0 auto -> opens Top 30 Inspector modal)
  const trash = overview.trash || { size_human: "0 B", show_hint: false, needs_fda: false };
  const trashDot = trash.needs_fda || trash.show_hint ? "dot-yellow" : "dot-muted";
  const trashText = trash.needs_fda ? tr("废纸篓 需授权", "Trash · Access Needed") : tr(`废纸篓 ${escapeHtml(trash.size_human)}`, `Trash ${escapeHtml(trash.size_human)}`);
  const trashTitle = trash.needs_fda
    ? tr("读取废纸篓体积需要「完全磁盘访问权限」，点击查看指引", "Full Disk Access is required to measure Trash size")
    : tr("查看废纸篓占用大户并按回执还原", "Inspect top Trash items and restore receipts");

  return `
    <div class="unified-status-footer" id="unified-status-footer">
      <button type="button" class="unified-footer-seg is-hw" id="btn-open-hardware-modal" ${!hw && hwLoading ? "disabled" : ""} title="${tr("查看芯片、系统盘 SMART 与电池健康详情", "Inspect chip, SMART storage & battery health")}">
        <span class="unified-footer-seg-main">
          <span class="status-dot ${hwDot}"></span>
          <span class="unified-footer-text"><strong>${tr("本机：", "Mac: ")}</strong>${escapeHtml(hwSummary)}</span>
        </span>
        <span class="unified-footer-action">${tr("详情 ›", "Details ›")}</span>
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
        <span class="unified-footer-action">${tr("透视 ›", "Inspect ›")}</span>
      </button>
    </div>
  `;
}

export function bindUnifiedStatusFooterEvents(rootEl) {
  if (!rootEl) return;
  const hwBtn = rootEl.querySelector("#btn-open-hardware-modal");
  if (hwBtn) {
    hwBtn.onclick = openHardwareDetailsModal;
  }
  rootEl.querySelectorAll("[data-goto]").forEach((btn) => {
    btn.onclick = () => (appHooks.switchView && appHooks.switchView)(btn.dataset.goto);
  });
  rootEl.querySelectorAll("[data-open-trash-overview]").forEach((btn) => {
    btn.onclick = openTrashInspectorModal;
  });
}

export function computeHealthScore({ overview, cleanupData, timeData, hardwareData } = {}) {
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
        label: tr("硬盘可用空间严重不足", "Critically Low Disk Space"),
        detail: tr(`当前仅剩 ${disk.free_human}（${freePct.toFixed(1)}%），可能影响系统虚拟内存与更新`, `Only ${disk.free_human} (${freePct.toFixed(1)}%) free — may impact swap & updates`),
        points: -28,
        actionLabel: tr("去清理大文件 →", "Clean Large Files →"),
        actionType: "goto",
        actionTarget: "space",
      });
    } else if (freePct < 15 || freeBytes < 20 * GIB) {
      score -= 18;
      deductions.push({
        key: "disk_space",
        label: tr("硬盘可用空间偏低", "Low Disk Headroom"),
        detail: tr(`当前可用 ${disk.free_human}（低于 15% 或 20 GB 舒适线）`, `${disk.free_human} free (below 15% or 20 GB comfort threshold)`),
        points: -18,
        actionLabel: tr("查看空间分布 →", "View Space Lens →"),
        actionType: "goto",
        actionTarget: "space",
      });
    } else {
      checks.push(tr("硬盘可用空间充足", "Healthy disk headroom"));
    }
  }

  // 2. Trash staging > 5 GiB
  const trash = overview && overview.trash;
  if (trash) {
    if (trash.needs_fda) {
      checks.push(tr("废纸篓未授权（跳过体积检测）", "Trash access pending FDA permission"));
    } else {
      const trashBytes = Number(trash.size_bytes) || 0;
      if (trashBytes > 5 * GIB) {
        score -= 8;
        deductions.push({
          key: "trash_staging",
          label: tr("废纸篓暂存体积较大", "Large Trash Staging Footprint"),
          detail: tr(`废纸篓已暂存 ${trash.size_human}（超过 5 GB），确认无误后可手动清空`, `Trash holds ${trash.size_human} (> 5 GB) — empty in Finder when ready`),
          points: -8,
          actionLabel: tr("打开废纸篓", "Open Trash"),
          actionType: "open_trash",
          actionTarget: "",
        });
      } else {
        checks.push(tr("废纸篓暂无大额积压", "Trash footprint healthy"));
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
        label: tr("低风险可清理缓存较多", "High Safe Cache Footprint"),
        detail: tr(`已检测到 ${formatSize(lowRiskBytes)} 100% 低风险临时缓存`, `Found ${formatSize(lowRiskBytes)} of safe temporary caches`),
        points: -15,
        actionLabel: tr("立即清理缓存 →", "Review Caches →"),
        actionType: "goto",
        actionTarget: "cleanup",
      });
    } else if (lowRiskBytes > 2 * GIB) {
      score -= 10;
      deductions.push({
        key: "low_risk_cache",
        label: tr("可清理临时缓存超过 2 GB", "Temporary Caches > 2 GB"),
        detail: tr(`已检测到 ${formatSize(lowRiskBytes)} 低风险可清理缓存`, `Found ${formatSize(lowRiskBytes)} of low-risk caches`),
        points: -10,
        actionLabel: tr("去整理缓存 →", "Clean Caches →"),
        actionType: "goto",
        actionTarget: "cleanup",
      });
    } else {
      checks.push(tr("可清理低风险缓存较少", "Safe caches minimal"));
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
      label: tr("检测到失效系统代理残留", "Stale System Proxy Toggle Detected"),
      detail: tr("系统代理开关开启但对应端口未监听，可能导致网页打不开", "System proxy is enabled but no proxy port is listening"),
      points: -18,
      actionLabel: tr("一键修复代理 →", "Fix Proxy →"),
      actionType: "goto",
      actionTarget: "network",
    });
  }
  if (clockSkewed) {
    score -= 10;
    deductions.push({
      key: "clock_drift",
      label: tr("系统时钟偏差大于 3 秒", "System Clock Drift > 3s"),
      detail: tr(`当前偏差 ${timeData.abs_drift_seconds}s，可能影响部分加密连接握手`, `Clock drift is ${timeData.abs_drift_seconds}s, which may break TLS handshakes`),
      points: -10,
      actionLabel: tr("前往网络校准 →", "Sync Clock →"),
      actionType: "goto",
      actionTarget: "network",
    });
  }
  if (net && !isDeadProxy && !clockSkewed) {
    checks.push(tr("代理保护与系统时钟健康", "Proxy locks & clock healthy"));
  }

  // 5. Storage SMART abnormal or Battery service recommended
  const stor = hardwareData && hardwareData.storage;
  const batt = hardwareData && hardwareData.battery;
  if (stor && stor.smart_abnormal) {
    score -= 25;
    deductions.push({
      key: "disk_smart",
      label: tr("系统盘 SMART 健康状态异常", "Disk SMART Warning"),
      detail: tr(`硬盘报告 ${stor.smart_label}，请第一时间通过时间机器备份重要文件`, `Disk reports ${localizeDynamicText(stor.smart_label)} — back up via Time Machine immediately`),
      points: -25,
      actionLabel: tr("查看硬件详情", "View Hardware"),
      actionType: "open_hardware",
      actionTarget: "",
    });
  }
  if (batt && batt.has_battery && batt.needs_service) {
    score -= 10;
    deductions.push({
      key: "battery_health",
      label: tr("电池提示「建议维修」", "Battery Service Recommended"),
      detail: localizeDynamicText(batt.summary_label || tr("电池健康容量已显著衰减，建议在合适时机检修电池", "Battery health has degraded significantly")),
      points: -10,
      actionLabel: tr("查看电池详情", "View Battery"),
      actionType: "open_hardware",
      actionTarget: "",
    });
  }

  score = Math.max(0, Math.min(100, Math.round(score)));
  const tier =
    score >= 90
      ? { level: "green", dot: "dot-green", label: tr("优秀", "Excellent") }
      : score >= 75
        ? { level: "blue", dot: "dot-blue", label: tr("良好", "Good") }
        : { level: "yellow", dot: "dot-yellow", label: tr("建议整理", "Needs Attention") };

  return { score, tier, deductions, checks };
}
window.__klearComputeHealthScore = computeHealthScore;

export function renderHealthScoreBadgeHtml(scoreInfo) {
  if (!scoreInfo) return "";
  const hasDed = scoreInfo.deductions.length > 0;
  const hintTitle = hasDed
    ? tr(`${scoreInfo.deductions.length} 项可改善 · 点击展开评分明细`, `${scoreInfo.deductions.length} suggestions · Click for details`)
    : tr("状态极佳 · 点击查看计分规则", "Optimal · Click to view scoring breakdown");
  return `
    <button type="button" class="topbar-health-badge is-${scoreInfo.tier.level}" id="btn-health-score-badge" title="${hintTitle}" aria-expanded="${state.healthDetailsOpen ? "true" : "false"}">
      <span class="status-dot ${scoreInfo.tier.dot}"></span>
      <strong class="tabular" id="health-score-num">${scoreInfo.score} ${tr("分", "pts")}</strong>
      <span class="topbar-health-sep" aria-hidden="true">·</span>
      <span>${escapeHtml(scoreInfo.tier.label)}</span>
      <span class="topbar-health-chev" style="transform:${state.healthDetailsOpen ? "rotate(180deg)" : "rotate(0deg)"};">${icons.chevronDown}</span>
    </button>
  `;
}

export function tweenHealthScoreIfChanged(newScore) {
  const score = Math.max(0, Math.min(100, Math.round(Number(newScore) || 0)));
  const el = document.getElementById("health-score-num");
  if (el && runtime.lastRenderedHealthScore !== null && runtime.lastRenderedHealthScore !== score) {
    animateNumberTween(el, runtime.lastRenderedHealthScore, score, (v) => `${Math.round(v)} ${tr("分", "pts")}`, 360);
  }
  runtime.lastRenderedHealthScore = score;
}

export function renderHealthScoreDetailsHtml(scoreInfo) {
  if (!scoreInfo || !state.healthDetailsOpen) return "";
  const rowsHtml = scoreInfo.deductions.length
    ? scoreInfo.deductions
        .map(
          (d) => `
          <div class="health-factor-row">
            <div style="min-width:0; flex:1;">
              <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
                <span class="badge badge-yellow tabular">${d.points} ${tr("分", "pts")}</span>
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
          <span><strong>${tr("满分 100 分 · 所有客观检测项均健康", "100 / 100 · All objective health checks passed")}</strong></span>
        </div>
        <span class="muted">${escapeHtml(scoreInfo.checks.join(" · ") || tr("硬盘、缓存、网络与硬件均正常", "Disk, caches, network & hardware healthy"))}</span>
      </div>
    `;

  return `
    <div class="card health-breakdown-card" id="health-breakdown-panel">
      <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap;">
        <span class="card-title" style="font-size:13.4px;">${icons.shield} ${tr("健康评分明细（纯客观可复核规则）", "Health Score Breakdown (Objective Rules)")}</span>
        <span class="muted">${tr("满分 100 分 · 绝不因正常内存缓存或受保护文件扣分", "Max 100 · Never penalizes macOS RAM cache or protected files")}</span>
      </div>
      ${rowsHtml}
    </div>
  `;
}

export function bindHealthScoreEvents(rootEl) {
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
        (appHooks.switchView && appHooks.switchView)(tgt);
      } else if (act === "open_hardware") {
        openHardwareDetailsModal();
      } else if (act === "open_trash") {
        try {
          const res = await api.openTrash();
          showToast(res.message || tr("已在访达中打开废纸篓", "Opened Trash in Finder"));
        } catch (err) {
          showToast(err.message);
        }
      }
    };
  });
}

export function updateHealthScoreSlot() {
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

export function updateHardwareStripSlot() {
  const slot = document.getElementById("overview-status-footer-slot");
  if (!slot || !state.overview) return;
  slot.innerHTML = renderUnifiedStatusFooterHtml(state.overview, state.hardwareData, state.hardwareLoading);
  bindUnifiedStatusFooterEvents(slot);
}

export async function loadHardwareInfoAsync(force = false) {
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


export async function openHardwareDetailsModal() {
  runtime.hardwareModalGen += 1;
  const myGen = runtime.hardwareModalGen;
  if (!state.hardwareData) {
    await loadHardwareInfoAsync(true);
    if (myGen !== runtime.hardwareModalGen) return;
  }
  const hw = state.hardwareData;
  if (!hw) {
    showToast(tr("未能读取本机硬件信息，请稍后重试", "Failed to read hardware details; try again later"));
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
          <span>${tr("电池健康度", "Battery Health")}</span>
          <span class="badge ${bat.needs_service ? "badge-yellow" : "badge-green"}">${escapeHtml(localizeDynamicText(bat.condition_label || "正常"))}</span>
        </div>
        ${
          bat.max_capacity_percent !== null && bat.max_capacity_percent !== undefined
            ? `
              <div>
                <div class="hw-kv"><span>${tr("最大容量（校准后）", "Max Capacity")}</span><strong>${bat.max_capacity_percent}%</strong></div>
                <div class="hw-batt-bar"><div class="hw-batt-fill ${bat.needs_service ? "is-warn" : ""}" style="width:${Math.min(100, bat.max_capacity_percent)}%;"></div></div>
              </div>
            `
            : ""
        }
        <div class="hw-kv"><span>${tr("充电循环次数", "Cycle Count")}</span><strong>${bat.cycle_count !== null && bat.cycle_count !== undefined ? tr(`${bat.cycle_count} 次`, `${bat.cycle_count} cycles`) : tr("暂无数据", "N/A")}</strong></div>
        <div class="hw-kv"><span>${tr("当前电量与供电", "Charge & Power")}</span><strong>${bat.current_charge_percent !== null && bat.current_charge_percent !== undefined ? `${bat.current_charge_percent}% · ` : ""}${escapeHtml(localizeDynamicText(bat.charge_state_label || "正常"))}</strong></div>
        ${bat.temperature_c !== null && bat.temperature_c !== undefined ? `<div class="hw-kv"><span>${tr("电池温度", "Temperature")}</span><strong>${bat.temperature_c} ℃</strong></div>` : ""}
      </div>
    `
    : `
      <div class="hw-section-card">
        <div class="hw-section-title">
          <span>${tr("供电与电池", "Power & Battery")}</span>
          <span class="badge badge-blue">${tr("台式设备 / 交流电源", "Desktop / AC Power")}</span>
        </div>
        <div class="hw-kv"><span>${tr("供电模式", "Power Source")}</span><strong>${escapeHtml(localizeDynamicText(bat.power_source || "交流电源供电（无内置电池）"))}</strong></div>
        <div class="muted">${tr("当前 Mac 未搭载内置锂电池，无需关注电池循环与衰减损耗。", "This Mac has no built-in battery.")}</div>
      </div>
    `;

  const bodyHtml = `
    <div class="hw-modal-grid" id="hw-modal-grid">
      <div class="hw-section-card">
        <div class="hw-section-title"><span>${tr("处理器与机型信息", "Processor & Model")}</span><span class="badge badge-muted">${escapeHtml(b.arch || "Apple Silicon")}</span></div>
        <div class="hw-kv"><span>${tr("机型名称", "Model")}</span><strong>${escapeHtml(b.machine_name || "Mac")} (${escapeHtml(b.model_identifier || "-")})</strong></div>
        <div class="hw-kv"><span>${tr("芯片型号", "Chip")}</span><strong>${escapeHtml(b.chip_name || "-")}</strong></div>
        <div class="hw-kv"><span>${tr("核心规模", "Cores")}</span><strong>${escapeHtml(localizeDynamicText(b.cpu_cores_label || "-"))}</strong></div>
        <div class="hw-kv"><span>${tr("系统版本", "macOS")}</span><strong>${escapeHtml(b.macos_label || "-")}</strong></div>
        <div class="hw-kv"><span>${tr("连续开机时长", "Uptime")}</span><strong>${escapeHtml(localizeDynamicText(b.uptime_label || "-"))}</strong></div>
      </div>

      <div class="hw-section-card">
        <div class="hw-section-title">
          <span>${tr("内存与系统盘健康", "Memory & Disk SMART")}</span>
          <span class="badge ${m.pressure_level === "normal" ? "badge-green" : "badge-yellow"}">${tr("内存压力", "Pressure")} ${escapeHtml(localizeDynamicText(m.pressure_label || "正常"))}</span>
        </div>
        <div class="hw-kv"><span>${tr("物理内存总量", "Physical Memory")}</span><strong>${escapeHtml(m.total_human || b.memory_total_human || "-")}</strong></div>
        <div class="hw-kv"><span>${tr("可用余量", "Available")}</span><strong>${escapeHtml(m.available_human || "-")}${m.free_percent !== null && m.free_percent !== undefined ? ` (${tr("空闲率", "Free")} ${m.free_percent}%)` : ""}</strong></div>
        <div class="hw-kv"><span>${tr("系统盘型号", "Storage Model")}</span><strong>${escapeHtml(s.model_name || "-")}</strong></div>
        <div class="hw-kv"><span>${tr("文件系统", "Filesystem")}</span><strong>${escapeHtml(s.filesystem || "APFS")}${s.protocol ? ` · ${escapeHtml(s.protocol)}` : ""}</strong></div>
        <div class="hw-kv"><span>${tr("SMART 健康", "SMART Status")}</span><strong>${escapeHtml(localizeDynamicText(s.smart_label || "已验证"))}</strong></div>
      </div>
    </div>
    ${batteryCardHtml}
    <div class="muted" style="font-size:12px;">${tr("全部数据均通过本机系统只读命令实时采集，零后台驻留、零 sudo、零网络上传。", "All data collected locally via read-only macOS commands — zero daemons, zero sudo, zero uploads.")}</div>
  `;

  const footerHtml = `
    <button class="btn" id="btn-refresh-hw">${icons.refresh} ${tr("重新检测", "Refresh")}</button>
    <button class="btn" id="btn-copy-hw-summary">${tr("复制配置摘要", "Copy Summary")}</button>
    <button class="btn btn-primary" id="btn-close-hw-modal">${tr("关闭", "Done")}</button>
  `;

  openModal(tr("本机硬件与健康详情", "Hardware & Battery Details"), bodyHtml, footerHtml, "modal-uninstall");
  document.getElementById("btn-close-hw-modal").onclick = closeModal;
  document.getElementById("btn-copy-hw-summary").onclick = async () => {
    const ok = await copyPlainText(hw.copy_summary || "");
    showToast(ok ? tr("已复制本机配置摘要到剪贴板", "Hardware summary copied") : tr("当前环境暂不支持直接写入剪贴板", "Clipboard unavailable"));
  };
  document.getElementById("btn-refresh-hw").onclick = async () => {
    const rbtn = document.getElementById("btn-refresh-hw");
    if (rbtn) rbtn.disabled = true;
    await loadHardwareInfoAsync(true);
    if (myGen !== runtime.hardwareModalGen || !isModalOpen()) return;
    await openHardwareDetailsModal();
    showToast(tr("已刷新本机硬件状态", "Hardware status refreshed"));
  };
}

export async function loadOverview() {
  if (state.smartScanState === "scanning") return;
  const epoch = state.viewEpoch;
  const actions = document.getElementById("topbar-actions");
  actions.innerHTML = `<button class="btn" id="btn-refresh-overview">${icons.refresh} ${tr("刷新状态", "Refresh")}</button>`;
  document.getElementById("btn-refresh-overview").onclick = loadOverview;

  if (!state.overview) {
    const container = document.getElementById("view-container");
    syncOverviewIdleLock();
    container.innerHTML = renderImmersiveStageHtml({
      emblemKey: "overview",
      title: tr("让 Mac 保持轻快与整洁", "Keep Your Mac Fast & Clean"),
      desc: tr("一键筛查低风险缓存、硬盘真实余量与代理保护健康度。", "Scan low-risk caches, real APFS disk headroom, and proxy protection in one click."),
      features: [
        { icon: icons.featSparkles, text: tr("深度识别软件缓存、开发与 AI 缓存，绝不触碰个人文稿", "Detects app, dev, and AI caches without touching personal files") },
        { icon: icons.featLayers, text: tr("真实硬盘余量、内存压力与客观可复核健康评分明细", "Measures true APFS headroom, memory pressure & health score") },
        { icon: icons.featShield, text: tr("代理配置与浏览器登录态全程锁定，清理仅移入废纸篓", "Keeps proxies and logins locked; everything moves to Trash only") },
      ],
      ctaId: "btn-start-smart-scan",
      ctaLabel: tr("体检", "Scan"),
      ctaAria: tr("一键全面体检", "Start Smart Scan"),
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

export function renderSmartScanStageHtml(cards) {
  const stepItems = cards
    .map((c) => {
      const cls = c.status === "active" ? "is-active" : c.status === "done" ? "is-done" : "";
      const pillHtml =
        c.status === "active"
          ? `<span class="badge badge-blue"><span class="btn-spinner"></span> ${tr("扫描中", "Scanning")}</span>`
          : c.status === "done"
            ? `<span class="badge badge-green">${tr("已完成", "Done")}</span>`
            : `<span class="badge badge-muted">${tr("排队中", "Queued")}</span>`;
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
        <div class="stage-title" style="font-size:24px;">${tr("正在全面体检您的 Mac…", "Checking Your Mac…")}</div>
        <div class="stage-desc" style="margin-inline:auto;">${tr("零修改、零永久删除 · 正在依次汇总四维健康状态", "Zero edits, zero permanent deletes · Collecting 4-part health diagnostics")}</div>
      </div>
      <div class="smart-scan-grid">${stepItems}</div>
      <div class="stage-cta-row">
        <button type="button" class="orb-cta-btn is-stop" id="btn-stop-scan" aria-label="${tr("停止体检", "Stop Smart Scan")}">
          <span>${tr("停止", "Stop")}</span>
        </button>
        <span class="orb-cta-caption">${tr("点击可随时中断体检", "Click anytime to cancel")}</span>
      </div>
    </div>
  `;
}

export async function runSmartScan() {
  const token = beginScanToken();
  const epoch = token.epoch;
  state.smartScanState = "scanning";
  setSidebarCollapsed(true);
  syncOverviewIdleLock();
  const topActions = document.getElementById("topbar-actions");
  if (topActions) topActions.innerHTML = "";
  renderActionDock("");

  const scanCards = [
    { key: "cleanup", title: tr("垃圾清理", "Junk Cleanup"), desc: tr("软件、开发与创作缓存", "App, dev & creative caches"), icon: icons.sparkles, status: "active", metric: tr("正在检索安全缓存…", "Scanning safe caches…") },
    { key: "space", title: tr("空间与废纸篓", "Space & Trash"), desc: tr("硬盘真实余量与暂存", "True disk headroom & Trash"), icon: icons.layers, status: "pending", metric: tr("等待核对空间", "Queued") },
    { key: "network", title: tr("网络诊断", "Network Doctor"), desc: tr("代理保护锁与时钟误差", "Proxy locks & clock drift"), icon: icons.wifi, status: "pending", metric: tr("等待检查连通", "Queued") },
    { key: "hardware", title: tr("硬件与健康", "Hardware & Health"), desc: tr("芯片、内存与电池健康", "Chip, memory & battery"), icon: icons.shield, status: "pending", metric: tr("等待读取传感", "Queued") },
  ];

  const cancelHandler = async () => {
    await cancelActiveScan(true);
    state.smartScanState = "idle";
    setSidebarCollapsed(false);
    if (epoch === state.viewEpoch && state.view === "overview") {
      renderOverview();
    }
    showToast(tr("已停止当前体检", "Checkup stopped"));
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
    scanCards[0].metric = tr(`${formatSize(lowBytes)}（${lowItems.length} 项低风险）`, `${formatSize(lowBytes)} (${lowItems.length} low-risk)`);
    scanCards[1].status = "active";
    scanCards[1].metric = tr("正在核对硬盘可用余量…", "Checking APFS disk headroom…");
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
      ? tr("需授权", "Needs FDA")
      : ((overviewRes.trash && overviewRes.trash.size_human) || "0 B");
    scanCards[1].metric = tr(`可用 ${overviewRes.disk.free_human} · 废纸篓 ${smartTrashTxt}`, `Free ${overviewRes.disk.free_human} · Trash ${smartTrashTxt}`);
    scanCards[2].status = "active";
    scanCards[2].metric = tr("正在核对代理保护与时钟…", "Verifying proxy guard & clock…");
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
      ? tr("检测到代理开关残留", "Stale Proxy Detected")
      : (timeRes && timeRes.checked && timeRes.status !== "normal" ? tr(`时钟偏差 ${timeRes.abs_drift_seconds}s`, `Drift ${timeRes.abs_drift_seconds}s`) : tr("代理锁定 · 时钟正常", "Proxy Locked · Clock OK"));
    scanCards[3].status = "active";
    scanCards[3].metric = tr("正在汇总健康评分…", "Calculating health score…");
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
    scanCards[3].metric = tr(`健康评分 ${previewScore.score} 分 · ${previewScore.tier.label}`, `Score ${previewScore.score} · ${previewScore.tier.label}`);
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
    showToast(err.message || tr("体检未完成，请重试", "Smart scan could not complete"));
  }
}

export function renderOverview() {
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
  renderFdaBanner(needsFda, tr("开启后可更完整地评估应用目录真实体积，提升扫描准确度。", "Grant Full Disk Access for accurate app & container sizes."));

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
      <button class="btn" id="btn-refresh-overview">${icons.refresh} ${tr("刷新快照", "Refresh")}</button>
      <button class="btn" id="btn-top-smart-scan">${icons.refresh} ${tr("重新体检", "Rescan")}</button>
    `
    : `
      <div id="health-score-badge-wrap" class="topbar-health-wrap">${renderHealthScoreBadgeHtml(scoreInfo)}</div>
      <button class="btn" id="btn-refresh-overview">${icons.refresh} ${tr("刷新快照", "Refresh")}</button>
    `;
  document.getElementById("btn-refresh-overview").onclick = loadOverview;
  const topSmartBtn = document.getElementById("btn-top-smart-scan");
  if (topSmartBtn) topSmartBtn.onclick = runSmartScan;
  bindHealthScoreEvents(document.getElementById("health-score-badge-wrap"));

  const netAlert = o.network_summary.is_dead_proxy
    ? `<div class="banner banner-danger">
         <div style="display:flex; align-items:center; gap:9px;">
           <span class="status-dot dot-red"></span>
           <div>${tr("<strong>检测到系统代理开关残留</strong> · 代理端口未运行，可能导致网页打不开", "<strong>Stale System Proxy Detected</strong> · Proxy port is inactive and may block web traffic")}</div>
         </div>
         <button class="btn btn-danger btn-sm" data-goto="network">${tr("一键修复断网", "Fix Now")}</button>
       </div>`
    : "";

  const clientSummary = o.network_summary.detected_clients_names.length
    ? o.network_summary.detected_clients_names.join(tr("、", ", "))
    : tr("全局配置已保护", "All proxy configs locked");
    const cleanPressure =
      String(localizeDynamicText(o.memory.pressure_label || "正常"))
        .replace(/\s*[（(][^）)]*[）)]\s*/g, "")
        .trim() || tr("正常", "Normal");

  const timeShort = t && t.checked
    ? (t.status === "normal" ? tr("网络时钟正常", "Clock Normal") : t.status === "warning" ? tr(`时钟偏差 ${t.abs_drift_seconds}s`, `Drift ${t.abs_drift_seconds}s`) : tr(`时钟偏差较大 (${t.abs_drift_seconds}s)`, `Clock Skew (${t.abs_drift_seconds}s)`))
    : tr("已连接本地网络", "Local Network Connected");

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
      ? `<div class="hero-greeting-eyebrow" id="overview-greeting-eyebrow">${getTimeGreeting()}${tr("，", ", ")}${escapeHtml(heroName)}</div>`
      : "";
    const stageHtml = renderImmersiveStageHtml({
      emblemKey: "overview",
      greetingHtml,
      title: tr("让 Mac 保持轻快与整洁", "Keep Your Mac Fast & Clean"),
      desc: tr("一键筛查低风险缓存、硬盘真实余量与代理保护健康度。", "Scan low-risk caches, real APFS disk headroom, and proxy protection in one click."),
      features: [
        { icon: icons.featSparkles, text: tr("深度识别软件缓存、开发与 AI 缓存，绝不触碰个人文稿", "Detects app, dev, and AI caches without touching personal files") },
        { icon: icons.featLayers, text: tr("真实硬盘余量、内存压力与客观可复核健康评分明细", "Measures true APFS headroom, memory pressure & health score") },
        { icon: icons.featShield, text: tr("代理配置与浏览器登录态全程锁定，清理仅移入废纸篓", "Keeps proxies and logins locked; everything moves to Trash only") },
      ],
      ctaId: "btn-start-smart-scan",
      ctaLabel: tr("体检", "Scan"),
      ctaAria: tr("一键全面体检", "Start Smart Scan"),
      footnoteHtml: tr(
        `已累计安全回收 ${escapeHtml(o.cleanup_stats.recent_reclaimed_human)} · 所有已清理文件均可从废纸篓还原`,
        `Safely reclaimed ${escapeHtml(o.cleanup_stats.recent_reclaimed_human)} · All cleaned items restorable from Trash`
      ),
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
            <span class="card-title"><span class="status-dot dot-blue"></span> ${tr("硬盘真实可用空间", "Available Disk Space")}</span>
            <span class="badge badge-blue">${o.disk.used_percent > 85 ? tr("余量偏紧", "Low Headroom") : tr("空间充足", "Healthy")}</span>
          </div>
          <div class="disk-row">
            ${charts.renderDonut(o.disk.used_percent, tr("磁盘使用率", "Disk Usage"), "var(--accent)")}
            <div style="min-width:0;">
              <div class="metric-big">${o.disk.free_human}</div>
              <div class="muted tabular disk-sub-meta">
                <span>${tr("总容量", "Total")} ${o.disk.total_human}</span>
                <span>${tr("已用", "Used")} ${o.disk.used_human}</span>
              </div>
            </div>
          </div>
        </div>

        <div class="card">
          <div class="card-header">
            <span class="card-title"><span class="status-dot ${pressureDot}"></span> ${tr("运行流畅度", "System Performance")}</span>
            <span class="badge badge-muted">${o.memory.pressure_level === "normal" ? tr("流畅", "Smooth") : tr("负载偏高", "Busy")}</span>
          </div>
          <div style="display:flex; flex-direction:column; gap:10px;">
            <div class="meter-row">
              <div class="meter-head"><span>${tr("处理器使用率", "CPU Load")}</span><strong>${o.cpu.usage_percent}%</strong></div>
              <div class="meter-track"><div class="meter-fill" style="width:${Math.min(100, o.cpu.usage_percent)}%;"></div></div>
            </div>
            <div class="meter-row" title="${tr("macOS 会主动利用空闲内存缓存文件，压力为绿色即流畅", "macOS uses free RAM as file cache; green pressure means smooth")}">
              <div class="meter-head"><span>${tr("内存压力 · ", "Memory · ")}${escapeHtml(cleanPressure)}</span><strong>${tr("可用 ", "Avail ")}${escapeHtml(o.memory.available_human || o.memory.used_human)}</strong></div>
              <div class="meter-track"><div class="meter-fill" style="width:${Math.min(100, Math.max(4, memLoadPct))}%; background:${memBarColor};"></div></div>
            </div>
          </div>
        </div>

        <div class="card">
          <div class="card-header">
            <span class="card-title"><span class="status-dot ${o.network_summary.is_dead_proxy ? "dot-red" : "dot-green"}"></span> ${tr("代理与安全状态", "Proxy & Safety Lock")}</span>
            <span class="badge badge-green">${tr("已保护", "Protected")}</span>
          </div>
          <div class="kv-list">
            <div class="kv-item"><span>${tr("当前模式", "Mode")}</span><strong>${escapeHtml(localizeDynamicText(o.network_summary.mode_summary))}</strong></div>
            <div class="kv-item"><span>${tr("代理软件", "Proxies")}</span><strong style="text-align:right;">${escapeHtml(clientSummary)}</strong></div>
            <div class="kv-item"><span>${tr("系统时钟", "Clock")}</span><span>${escapeHtml(timeShort)}</span></div>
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
    : tr(`内存压力 ${localizeDynamicText(o.memory.pressure_label || "正常")}`, `Memory Pressure: ${localizeDynamicText(o.memory.pressure_label || "正常")}`);

  container.innerHTML = `
    ${netAlert}
    <div class="smart-bento-header">
      <div>
        <div style="font-size:20px; font-weight:740; letter-spacing:-0.4px;">
          ${
            lowRiskItems.length
              ? tr(`体检完成：发现 <span class="tabular">${formatSize(lowRiskBytes)}</span> 可放心清理`, `Checkup Complete: <span class="tabular">${formatSize(lowRiskBytes)}</span> Safe to Clean`)
              : tr("体检完成：您的 Mac 非常干净", "Checkup Complete: Your Mac Looks Clean")
          }
        </div>
        <div class="muted" style="margin-top:3px;">
          ${
            lowRiskItems.length
              ? tr(`已精挑 ${lowRiskItems.length} 项 100% 低风险缓存，绝不触碰个人文稿、应用数据与代理配置`, `Curated ${lowRiskItems.length} low-risk cache items · Personal files and proxy configs remain locked`)
              : tr("暂未发现可清理的低风险缓存，空间、网络与硬件状态良好", "No safe junk caches pending · Storage, network & hardware look healthy")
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
            <span>${tr("垃圾清理", "Junk Cleanup")}</span>
          </div>
          <button type="button" class="bento-info-btn" data-bento-info="cleanup" title="${tr("查看检测说明", "View details")}" aria-label="${tr("查看垃圾清理说明", "Junk cleanup details")}">i</button>
        </div>
        <div class="bento-info-popover" id="bento-popover-cleanup">${tr("仅筛选软件临时日志、浏览器纯缓存与开发构建产物；个人文档、登录 Cookie 与聊天数据库全程隔离锁定。", "Only selects temporary logs, browser disk caches & dev artifacts. Documents, cookies and chat databases are locked.")}</div>
        <div class="metric-big">${formatSize(lowRiskBytes)}</div>
        <div class="muted">${tr(`共精选 ${lowRiskItems.length} 项低风险缓存 · 随时可从废纸篓还原`, `${lowRiskItems.length} safe cache items · Always restorable from Trash`)}</div>
        <div class="smart-bento-bottom">
          <span class="badge ${lowRiskItems.length ? "badge-blue" : "badge-green"}">${lowRiskItems.length ? tr("可安全释放", "Cleanable") : tr("已清爽", "Clean")}</span>
          <button type="button" class="btn btn-sm btn-glass-soft" data-goto="cleanup">${tr("查看", "Review")}</button>
        </div>
      </div>

      <div class="smart-bento-card">
        <div class="smart-bento-top">
          <div class="smart-bento-label">
            <span class="bento-icon-glow is-space">${icons.layers}</span>
            <span>${tr("空间与废纸篓", "Space & Trash")}</span>
          </div>
          <button type="button" class="bento-info-btn" data-bento-info="space" title="${tr("查看检测说明", "View details")}" aria-label="${tr("查看空间与废纸篓说明", "Space & Trash details")}">i</button>
        </div>
        <div class="bento-info-popover" id="bento-popover-space">${tr("统计系统容器真实 APFS 可用余量与当前废纸篓暂存体积，支持进入双环旭日图和 Quick Look 透视清理。", "Inspects real APFS container headroom and Trash footprint with dual-ring sunburst & Quick Look.")}</div>
        <div class="metric-big">${escapeHtml(o.disk.free_human)}</div>
        <div class="muted tabular">${tr(`总容量 ${escapeHtml(o.disk.total_human)} · 已用 ${o.disk.used_percent}% · 废纸篓 ${escapeHtml(o.trash.needs_fda ? "需授权" : o.trash.size_human)}`, `Total ${escapeHtml(o.disk.total_human)} · Used ${o.disk.used_percent}% · Trash ${escapeHtml(o.trash.needs_fda ? "Needs Access" : o.trash.size_human)}`)}</div>
        <div class="smart-bento-bottom">
          <span class="badge ${diskHealthy ? "badge-green" : "badge-yellow"}">${diskHealthy ? tr("空间充足", "Healthy") : tr("建议腾挪", "Low Space")}</span>
          <button type="button" class="btn btn-sm btn-glass-soft" data-goto="space">${tr("查看", "Review")}</button>
        </div>
      </div>

      <div class="smart-bento-card">
        <div class="smart-bento-top">
          <div class="smart-bento-label">
            <span class="bento-icon-glow is-network">${icons.wifi}</span>
            <span>${tr("网络诊断", "Network Doctor")}</span>
          </div>
          <button type="button" class="bento-info-btn" data-bento-info="network" title="${tr("查看检测说明", "View details")}" aria-label="${tr("查看网络诊断说明", "Network diagnostics details")}">i</button>
        </div>
        <div class="bento-info-popover" id="bento-popover-network">${tr("只读检查代理客户端配置锁、系统代理端口是否失效残留以及系统网络时钟精度，零干扰日常代理与办公网络。", "Checks proxy config locks, dead proxy toggles & clock drift read-only without touching traffic.")}</div>
        <div style="font-size:21px; font-weight:740; letter-spacing:-0.4px; margin-top:2px;">${escapeHtml(timeShort)}</div>
        <div class="muted">${escapeHtml(clientSummary)} · ${escapeHtml(localizeDynamicText(o.network_summary.mode_summary))}</div>
        <div class="smart-bento-bottom">
          <span class="badge ${netHealthy ? "badge-green" : "badge-yellow"}">${netHealthy ? tr("已保护", "Protected") : tr("需关注", "Attention")}</span>
          <button type="button" class="btn btn-sm btn-glass-soft" data-goto="network">${tr("查看", "Review")}</button>
        </div>
      </div>

      <div class="smart-bento-card">
        <div class="smart-bento-top">
          <div class="smart-bento-label">
            <span class="bento-icon-glow is-hardware">${icons.shield}</span>
            <span>${tr("硬件与健康", "Hardware & Health")}</span>
          </div>
          <button type="button" class="bento-info-btn" data-bento-info="hardware" title="${tr("查看检测说明", "View details")}" aria-label="${tr("查看硬件与健康说明", "Hardware & Health details")}">i</button>
        </div>
        <div class="bento-info-popover" id="bento-popover-hardware">${tr("综合磁盘余量、内存压力、SMART 健康与电池最大容量给出客观评分，点击下方可展开完整只读硬件档案。", "Combines disk headroom, memory pressure, SMART health & battery capacity into an inspectable score.")}</div>
        <div class="metric-big tabular">${scoreInfo.score} ${tr("分", "pts")}</div>
        <div class="muted">${escapeHtml(hwChipLine)}</div>
        <div class="smart-bento-bottom">
          <span class="badge ${scoreInfo.tier.level === "green" ? "badge-green" : scoreInfo.tier.level === "blue" ? "badge-blue" : "badge-yellow"}">${escapeHtml(scoreInfo.tier.label)}</span>
          <button type="button" class="btn btn-sm btn-glass-soft" data-bento-hardware="1">${tr("查看", "Details")}</button>
        </div>
      </div>
    </div>

    <div class="smart-bento-cta-wrap">
      ${
        lowRiskItems.length
          ? `<button type="button" class="orb-cta-btn is-primary-clean" id="btn-smart-safe-clean" aria-label="${tr(`一键安全清理 (${formatSize(lowRiskBytes)})`, `Clean Now (${formatSize(lowRiskBytes)})`)}">
               <span>${tr("一键清理", "Clean")}</span>
             </button>
             <span class="orb-cta-caption tabular">${tr(`安全移入废纸篓 (${formatSize(lowRiskBytes)})`, `Move to Trash (${formatSize(lowRiskBytes)})`)}</span>`
          : `<button type="button" class="orb-cta-btn" data-goto="space" aria-label="${tr("整理大文件与重复图", "Organize Space & Duplicates")}">
               <span>${tr("整理空间", "Space Lens")}</span>
             </button>
             <span class="orb-cta-caption">${tr("系统非常干净，可前往整理大文件与重复图片", "Your Mac looks clean — inspect large files & duplicates")}</span>`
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
      const epoch = state.viewEpoch;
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
          if (epoch === state.viewEpoch && state.view === "overview") {
            renderOverview();
          }
        };
      });
    };
  }

  container.querySelectorAll("[data-goto]").forEach((btn) => {
    btn.onclick = () => (appHooks.switchView && appHooks.switchView)(btn.dataset.goto);
  });
}

// ==================== 2. CLEANUP ====================
