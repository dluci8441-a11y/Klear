/* Native-feel Right-Click Context Menu and Global Command Palette (⌘K). */
import { api, icons, state, runtime, appHooks, normSearch, isModalOpen, isTrashInProgress } from "./state.js";
import {
  escapeHtml,
  copyPlainText,
  closeModal,
  showToast,
  formatSize,
  saveAndApplyPreferences,
  closeBentoInfoPopovers,
  closeSpaceDirMenus,
} from "./ui.js";
import {
  confirmTrashItems,
  quickLookByPath,
  revealByPath,
  showCombinedReceipt,
  exportConfigBackup,
  exportDiagnosticReportFile,
} from "./actions.js";
import { tr } from "./i18n.js";

// ---------------------------------------------------------------------------
// Native-Feel Right-Click Context Menu (Space Lens, Large Files & Duplicates)
// ---------------------------------------------------------------------------
export function closeContextMenu() {
  const el = document.getElementById("ctx-menu");
  if (!el || el.classList.contains("hidden")) return;
  el.classList.add("hidden");
  el.innerHTML = "";
}

export function openContextMenu(clientX, clientY, items) {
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

export function handleGlobalContextMenu(e) {
  const target = e.target;
  const tag = (target && target.tagName) ? target.tagName.toUpperCase() : "";
  const isEditable = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || Boolean(target && target.isContentEditable);
  const hasSelection = Boolean(window.getSelection && window.getSelection().toString().trim());
  if (isEditable || hasSelection) {
    closeContextMenu();
    return;
  }

  const spaceRow = target && typeof target.closest === "function" ? target.closest(".space-row[data-item-path]") : null;
  const sunburstSlice = target && typeof target.closest === "function" ? target.closest(".sunburst-slice[data-sunburst-idx]") : null;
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
  } else if (sunburstSlice && state.spaceData && Array.isArray(state.spaceData.top_entries)) {
    const sIdx = Number(sunburstSlice.getAttribute("data-sunburst-idx"));
    if (sIdx >= 0 && state.spaceData.top_entries[sIdx]) {
      const parentEntry = state.spaceData.top_entries[sIdx];
      const childIdxAttr = sunburstSlice.getAttribute("data-sunburst-child-idx");
      if (childIdxAttr !== null) {
        const cIdx = Number(childIdxAttr);
        const childEntry = Array.isArray(parentEntry.children) ? parentEntry.children[cIdx] : null;
        if (childEntry && childEntry.path) {
          entryObj = childEntry;
          entryKind = "space";
        }
      } else if (parentEntry.path) {
        entryObj = parentEntry;
        entryKind = "space";
      }
    }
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
        label: tr("深入分析此文件夹", "Analyze This Folder"),
        icon: icons.layers,
        onSelect: () => appHooks.runSpaceScan(entryObj.path),
      });
    } else {
      menuItems.push({
        label: tr("Quick Look 快速预览", "Quick Look Preview"),
        icon: icons.eye,
        onSelect: () => quickLookByPath(entryObj.path),
      });
    }
    menuItems.push({
      label: tr("在访达中定位", "Reveal in Finder"),
      icon: icons.folder,
      onSelect: () => revealByPath(entryObj.path),
    });
    menuItems.push({
      label: tr("复制完整路径", "Copy Full Path"),
      icon: icons.copy,
      onSelect: async () => {
        const ok = await copyPlainText(entryObj.path);
        showToast(ok ? tr("已复制完整路径", "Full path copied") : entryObj.path);
      },
    });
    menuItems.push({ separator: true });
    menuItems.push({
      label: tr("加入永久排除列表", "Add to Exclusions"),
      icon: icons.ban,
      onSelect: async () => {
        try {
          await api.addExclusion(entryObj.path, tr("右键上下文菜单快速加入排除", "Added from context menu"));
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
                appHooks.renderDuplicateTab();
              }
            } else {
              appHooks.renderSpaceActionDock();
            }
          }
          showToast(tr(`已将「${entryObj.name || entryObj.path}」加入永久排除`, `Excluded "${entryObj.name || entryObj.path}"`));
        } catch (err) {
          showToast((err && err.message) || tr("加入永久排除失败", "Failed to add exclusion"));
        }
      },
    });

    let trashDisabled = !entryObj.can_trash;
    let trashLabel = entryObj.can_trash ? tr("移入废纸篓", "Move to Trash") : tr("受安全规则保护（禁止删除）", "Protected by safety rules");
    if (entryKind === "dup" && dupGroup) {
      const uncheckedCount = (dupGroup.files || []).filter((f) => !state.dupSelected.has(f.path)).length;
      const isLastSurvivor = !state.dupSelected.has(entryObj.path) && uncheckedCount <= 1;
      if (isLastSurvivor) {
        trashDisabled = true;
        trashLabel = tr("每组至少保留 1 份（已锁定）", "Keep at least 1 copy per group (Locked)");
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
                showCombinedReceipt([receipt], async () => appHooks.runDuplicateScan(state.dupData.target_path));
              };
            }
          );
        } else {
          appHooks.executeSpaceTrash([entryObj]);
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
export function buildCommandPaletteItems() {
  const grpNav = tr("导航", "Navigation");
  const grpScan = tr("执行扫描", "Run Scan");
  const grpTool = tr("工具", "Tools");
  const grpWin = tr("窗口与弹窗", "Windows & Modals");
  const grpAppearance = tr("外观与强调色", "Appearance & Accent");
  const items = [
    { id: "nav-overview", group: grpNav, title: tr("前往：智能体检", "Go to: Smart Checkup"), aliases: "首页 体检 概览 overview checkup", hint: "⌘1", icon: icons.dashboard, action: () => appHooks.switchView("overview") },
    { id: "nav-cleanup", group: grpNav, title: tr("前往：垃圾清理", "Go to: Junk Cleanup"), aliases: "垃圾与缓存 缓存 微信 飞书 开发者 cleanup cache", hint: "⌘2", icon: icons.sparkles, action: () => appHooks.switchView("cleanup") },
    { id: "nav-space", group: grpNav, title: tr("前往：空间透视", "Go to: Space Lens"), aliases: "空间与重复 重复 旭日图 大文件 space sunburst", hint: "⌘3", icon: icons.layers, action: () => appHooks.switchView("space") },
    { id: "nav-large", group: grpNav, title: tr("前往：大文件速查", "Go to: Large Files"), aliases: "空间透视 空间与重复 large files", hint: tr("空间", "Space"), icon: icons.layers, action: () => { state.spaceSubTab = "large"; appHooks.switchView("space"); } },
    { id: "nav-dup", group: grpNav, title: tr("前往：精准找重复文件", "Go to: Find Duplicates"), aliases: "空间与重复 重复图片 查重 duplicates", hint: tr("空间", "Space"), icon: icons.layers, action: () => { state.spaceSubTab = "dup"; appHooks.switchView("space"); } },
    { id: "nav-apps", group: grpNav, title: tr("前往：应用程序与卸载", "Go to: Applications & Uninstaller"), aliases: "应用管理 卸载 架构 apps uninstall", hint: "⌘4", icon: icons.archive, action: () => { state.appsSubTab = "uninstall"; appHooks.switchView("leftovers"); } },
    { id: "nav-leftovers", group: grpNav, title: tr("前往：已删软件残余", "Go to: App Leftovers"), aliases: "应用管理 残余 残留 leftovers", hint: tr("应用", "Apps"), icon: icons.archive, action: () => { state.appsSubTab = "leftovers"; appHooks.switchView("leftovers"); } },
    { id: "nav-la", group: grpNav, title: tr("前往：开机自启项体检", "Go to: Login & Startup Items"), aliases: "应用管理 自启 后台 launch agents", hint: tr("应用", "Apps"), icon: icons.settings, action: () => { state.appsSubTab = "launch_agents"; appHooks.switchView("leftovers"); } },
    { id: "nav-network", group: grpNav, title: tr("前往：网络诊断", "Go to: Network Diagnostics"), aliases: "网络与代理 代理 端口 测速 network proxy", hint: "⌘5", icon: icons.wifi, action: () => appHooks.switchView("network") },

    { id: "act-smart", group: grpScan, title: tr("一键全面体检（智能体检）", "Run Smart Checkup"), hint: tr("操作", "Action"), icon: icons.sparkleHero, action: () => { appHooks.switchView("overview"); const ep = state.viewEpoch; setTimeout(() => { if (ep === state.viewEpoch && state.view === "overview") appHooks.runSmartScan(); }, 40); } },
    { id: "act-cleanup", group: grpScan, title: tr("开始扫描垃圾清理", "Scan Junk & Caches"), aliases: "扫描垃圾与缓存", hint: tr("操作", "Action"), icon: icons.search, action: () => { appHooks.switchView("cleanup"); const ep = state.viewEpoch; setTimeout(() => { if (ep === state.viewEpoch && state.view === "cleanup") appHooks.runCleanupScan(); }, 40); } },
    { id: "act-space-home", group: grpScan, title: tr("分析主目录空间占比", "Analyze Home Folder Space"), hint: tr("操作", "Action"), icon: icons.home, action: () => { state.spaceSubTab = "lens"; appHooks.switchView("space"); const ep = state.viewEpoch; setTimeout(() => { if (ep === state.viewEpoch && state.view === "space") appHooks.runSpaceScan("~"); }, 40); } },
    { id: "act-space-pick", group: grpScan, title: tr("选择文件夹进行空间透视…", "Choose Folder to Analyze…"), aliases: "打开文件夹 选取目录 空间分析", hint: "⌘O", icon: icons.folder, action: () => appHooks.openFolderForSpaceScan && appHooks.openFolderForSpaceScan() },
    { id: "act-apps", group: grpScan, title: tr("扫描本机已安装应用（含芯片架构识别）", "Scan Installed Apps (with Chip Architecture)"), hint: tr("操作", "Action"), icon: icons.search, action: () => { state.appsSubTab = "uninstall"; appHooks.switchView("leftovers"); const ep = state.viewEpoch; setTimeout(() => { if (ep === state.viewEpoch && state.view === "leftovers") appHooks.runAppsScan(); }, 40); } },
    { id: "act-la", group: grpScan, title: tr("检查开机自启项", "Scan Launch Agents"), hint: tr("操作", "Action"), icon: icons.settings, action: () => { state.appsSubTab = "launch_agents"; appHooks.switchView("leftovers"); const ep = state.viewEpoch; setTimeout(() => { if (ep === state.viewEpoch && state.view === "leftovers") appHooks.runLaunchAgentsScan(); }, 40); } },
    { id: "act-net-diag", group: grpScan, title: tr("运行 3 秒四段式网络诊断", "Run 3s 4-Stage Network Diagnostics"), hint: tr("操作", "Action"), icon: icons.wifi, action: () => { appHooks.switchView("network"); const ep = state.viewEpoch; setTimeout(() => { if (ep === state.viewEpoch && state.view === "network") appHooks.runNetworkDiagnose(); }, 60); } },
    { id: "act-dns", group: grpTool, title: tr("刷新系统 DNS 缓存", "Flush System DNS Cache"), hint: tr("网络", "Network"), icon: icons.refresh, action: async () => { try { const r = await api.flushDns(); showToast(r.message); } catch (err) { showToast(err.message); } } },
    { id: "act-diag-copy", group: grpTool, title: tr("复制本机只读诊断摘要", "Copy Read-Only System Diagnostics Summary"), hint: tr("剪贴板", "Clipboard"), icon: icons.copy, action: () => window.__klearCopyDiagSummary && window.__klearCopyDiagSummary() },
    { id: "act-export-config", group: grpTool, title: tr("导出偏好与排除配置 (.json)", "Export Preferences & Exclusions (.json)"), aliases: "备份 迁移 导出 backup export config", hint: tr("导出", "Export"), icon: icons.copy, action: () => exportConfigBackup() },
    { id: "act-export-report", group: grpTool, title: tr("导出脱敏体检报告 (.md)", "Export Privacy-Sanitized Diagnostic Report (.md)"), aliases: "报告 诊断 脱敏 report diagnostic", hint: tr("报告", "Report"), icon: icons.shield, action: () => exportDiagnosticReportFile("markdown") },

    { id: "mod-prefs", group: grpWin, title: tr("打开偏好设置（外观、强调色与大文件阈值）", "Open Preferences (Theme, Language, Accent & Thresholds)"), hint: "⌘,", icon: icons.settings, action: () => appHooks.openPreferencesModal && appHooks.openPreferencesModal() },
    { id: "mod-history", group: grpWin, title: tr("打开清理回执记录与一键还原", "Open Cleanup Receipts & One-Click Restore"), hint: tr("历史", "History"), icon: icons.history, action: () => appHooks.openHistoryModal && appHooks.openHistoryModal() },
    { id: "mod-trash", group: grpWin, title: tr("透视废纸篓占用 Top 30", "Inspect Top 30 Trash Items"), hint: tr("废纸篓", "Trash"), icon: icons.trashOpen, action: () => appHooks.openTrashInspectorModal && appHooks.openTrashInspectorModal() },
    { id: "mod-exclusions", group: grpWin, title: tr("管理永久排除列表", "Manage Permanent Exclusions"), hint: tr("安全", "Safety"), icon: icons.ban, action: () => appHooks.openExclusionsModal && appHooks.openExclusionsModal() },
    { id: "mod-hardware", group: grpWin, title: tr("查看本机详细硬件与电池健康度", "View Hardware & Battery Health Details"), hint: tr("硬件", "Hardware"), icon: icons.shield, action: () => appHooks.openHardwareDetailsModal && appHooks.openHardwareDetailsModal() },
    { id: "mod-chat-cleaner", group: grpTool, title: tr("打开聊天工具专清（微信/企业微信/飞书/钉钉/QQ/Telegram/Slack/Discord）", "Open Chat Apps Cleaner (WeChat / WeCom / Lark / DingTalk / QQ / Telegram / Slack / Discord)"), aliases: "微信 企业微信 飞书 钉钉 QQ Telegram Slack Discord 聊天 专清 chat cleaner", hint: tr("专清", "Chat"), icon: icons.sparkles, action: () => { appHooks.switchView("cleanup"); setTimeout(() => { if (state.view === "cleanup") appHooks.openChatCleanerModal(); }, 40); } },
    { id: "mod-dev-artifacts", group: grpTool, title: tr("打开项目构建专清（node_modules / .venv / target / .next / Pods）", "Open Developer Artifacts Cleaner (node_modules / .venv / target / .next / Pods)"), aliases: "node_modules venv target next pods python rust 构建 开发 专清 dev artifacts", hint: tr("专清", "Dev"), icon: icons.featDev || icons.layers, action: () => { appHooks.switchView("cleanup"); setTimeout(() => { if (state.view === "cleanup" && appHooks.openDevArtifactsModal) appHooks.openDevArtifactsModal(); }, 40); } },
    { id: "mod-ai-models", group: grpTool, title: tr("打开本地 AI 模型专清（HuggingFace / MLX / LM Studio / Ollama）", "Open Local AI Models Cleaner (HuggingFace / MLX / LM Studio / Ollama)"), aliases: "ai model ollama lmstudio huggingface mlx modelscope gguf safetensors 模型 专清", hint: tr("AI", "AI"), icon: icons.sparkles, action: () => { appHooks.switchView("cleanup"); setTimeout(() => { if (state.view === "cleanup" && appHooks.openAIModelsModal) appHooks.openAIModelsModal(); }, 40); } },

    { id: "theme-toggle", group: grpAppearance, title: tr("切换浅色 / 暗色外观", "Toggle Dark / Mist Light Appearance"), hint: tr("外观", "Theme"), icon: icons.moon, action: () => window.__klearToggleTheme && window.__klearToggleTheme() },
    { id: "acc-blue", group: grpAppearance, title: tr("切换强调色：经典蓝 (Blue)", "Switch Accent: Classic Blue"), hint: tr("主题", "Accent"), icon: icons.sparkles, action: () => saveAndApplyPreferences({ ...state.prefs, accent: "blue" }) },
    { id: "acc-green", group: grpAppearance, title: tr("切换强调色：森屿绿 (Green)", "Switch Accent: Forest Green"), hint: tr("主题", "Accent"), icon: icons.sparkles, action: () => saveAndApplyPreferences({ ...state.prefs, accent: "green" }) },
    { id: "acc-amber", group: grpAppearance, title: tr("切换强调色：琥珀金 (Amber)", "Switch Accent: Warm Amber"), hint: tr("主题", "Accent"), icon: icons.sparkles, action: () => saveAndApplyPreferences({ ...state.prefs, accent: "amber" }) },
    { id: "acc-purple", group: grpAppearance, title: tr("切换强调色：星云紫 (Purple)", "Switch Accent: Nebula Purple"), hint: tr("主题", "Accent"), icon: icons.sparkles, action: () => saveAndApplyPreferences({ ...state.prefs, accent: "purple" }) },
    { id: "acc-graphite", group: grpAppearance, title: tr("切换强调色：石墨灰 (Graphite)", "Switch Accent: Graphite Gray"), hint: tr("主题", "Accent"), icon: icons.sparkles, action: () => saveAndApplyPreferences({ ...state.prefs, accent: "graphite" }) },
  ];

  const pins = Array.isArray(state.prefs.pinned_space_dirs) ? state.prefs.pinned_space_dirs : [];
  pins.forEach((pinPath, idx) => {
    const shortName = pinPath.split("/").filter(Boolean).pop() || pinPath;
    items.push({
      id: `pin-${idx}`,
      group: tr("钉选目录", "Pinned Folders"),
      title: tr(`分析钉选目录：${shortName}`, `Analyze Pinned Folder: ${shortName}`),
      subtitle: pinPath,
      hint: tr("目录", "Folder"),
      icon: icons.pin,
      action: () => { state.spaceSubTab = "lens"; appHooks.switchView("space"); const ep = state.viewEpoch; setTimeout(() => { if (ep === state.viewEpoch && state.view === "space") appHooks.runSpaceScan(pinPath); }, 40); },
    });
  });

  if (state.appsData && Array.isArray(state.appsData.items)) {
    state.appsData.items.forEach((appItem) => {
      const label = appItem.display_name || appItem.name;
      items.push({
        id: `app-${appItem.id}`,
        group: tr("已缓存应用", "Cached Apps"),
        title: label,
        subtitle: `${localizeDynamicText(appItem.arch_label || "") || tr("macOS 应用", "macOS App")} · ${appItem.total_size_human || ""}`,
        hint: appItem.is_protected ? tr("受保护", "Protected") : tr("卸载详情", "Details"),
        icon: icons.archive,
        action: () => {
          state.appsSubTab = "uninstall";
          appHooks.switchView("leftovers");
          const ep = state.viewEpoch;
          if (!appItem.is_protected) {
            setTimeout(() => { if (ep === state.viewEpoch && state.view === "leftovers") appHooks.openAppUninstallModal(appItem); }, 60);
          } else {
            state.appsSearch = label;
            setTimeout(() => { if (ep === state.viewEpoch && state.view === "leftovers") appHooks.renderUninstallTab(); }, 40);
          }
        },
      });
    });
  }

  return items;
}

export function scoreCommandMatch(rawQuery, item) {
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

export function renderCommandPaletteList() {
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
    listEl.innerHTML = `<div class="empty-state" style="padding:24px;">${tr(`未找到与「${escapeHtml(state.cmdkQuery)}」匹配的命令或软件`, `No commands or apps matching "${escapeHtml(state.cmdkQuery)}"`)}</div>`;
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

export function moveCommandPaletteSelection(delta) {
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

export function executeActiveCommandItem() {
  const item = state.cmdkFilteredItems[state.cmdkActiveIdx];
  closeCommandPalette();
  const modalOpen = !document.getElementById("modal-backdrop").classList.contains("hidden");
  if (modalOpen && item && item.group !== tr("窗口与弹窗", "Windows & Modals")) {
    closeModal();
  }
  if (item && typeof item.action === "function") {
    item.action();
  }
}

export function openCommandPalette() {
  const bd = document.getElementById("cmdk-backdrop");
  const input = document.getElementById("cmdk-input");
  if (!bd || !input) return;
  closeContextMenu();
  runtime.lastFocusedBeforeCmdk = document.activeElement instanceof HTMLElement ? document.activeElement : null;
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

export function closeCommandPalette() {
  const bd = document.getElementById("cmdk-backdrop");
  if (!bd) return;
  state.cmdkOpen = false;
  bd.classList.add("hidden");
  if (runtime.lastFocusedBeforeCmdk && typeof runtime.lastFocusedBeforeCmdk.focus === "function") {
    try {
      runtime.lastFocusedBeforeCmdk.focus();
    } catch {}
  }
  runtime.lastFocusedBeforeCmdk = null;
}

export function toggleCommandPalette() {
  if (state.cmdkOpen) closeCommandPalette();
  else openCommandPalette();
}

export function initCommandPaletteEvents() {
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

export function handleGlobalKeydown(e) {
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
          if (appHooks.navigateSpaceHistory) appHooks.navigateSpaceHistory(e.key === "[" ? -1 : 1);
          return;
        }
      }
    }
    if (e.key === ",") {
      if (trashLocked) return;
      if (modalOpen) {
        const mc = document.querySelector("#modal-backdrop .modal-card");
        if (mc && mc.classList.contains("modal-prefs")) {
          e.preventDefault();
          closeModal();
        }
        return;
      }
      e.preventDefault();
      if (appHooks.openPreferencesModal) appHooks.openPreferencesModal();
      return;
    }
    if (!modalOpen && VIEW_SHORTCUT_MAP[k]) {
      if (trashLocked) return;
      const ae = document.activeElement;
      const isTyping = ae && (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA" || ae.isContentEditable);
      if (!isTyping || e.metaKey) {
        e.preventDefault();
        if (appHooks.switchView) appHooks.switchView(VIEW_SHORTCUT_MAP[k]);
        return;
      }
    }
    if (k === "o") {
      if (trashLocked || modalOpen) return;
      e.preventDefault();
      if (appHooks.openFolderForSpaceScan) appHooks.openFolderForSpaceScan();
      return;
    }
    if (k === "f") {
      const target = modalOpen
        ? document.getElementById("history-search-input")
        : (
            document.getElementById("cleanup-search-input") ||
            document.getElementById("space-large-search") ||
            document.getElementById("app-search-input") ||
            document.getElementById("net-port-search")
          );
      if (target) {
        e.preventDefault();
        target.focus();
        if (typeof target.select === "function") target.select();
      }
    } else if (k === "r") {
      if (trashLocked || modalOpen) return;
      e.preventDefault();
      if (appHooks.refreshCurrentView) appHooks.refreshCurrentView();
    }
    if (e.key !== "Backspace") return;
  }

  // Finder-style ArrowUp / ArrowDown focus navigation across visible rows + x / Enter / ⌘⌫ + Space Quick Look
  const findNavRow = (el) => {
    if (!el || typeof el.closest !== "function") return null;
    return el.closest("[data-ql-path], .space-row");
  };

  if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key === "Backspace") {
    if (modalOpen || trashLocked) return;
    const ae = document.activeElement;
    const tag = ae && ae.tagName ? ae.tagName.toUpperCase() : "";
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (ae && ae.isContentEditable)) {
      return;
    }
    const dockSelectors = [
      "#btn-trash-cleanup",
      "#btn-trash-space-batch",
      "#btn-dup-trash",
      "#btn-sim-trash",
      "#btn-trash-leftovers",
      "#btn-la-trash",
    ];
    const findDockBtn = () => dockSelectors.map((sel) => document.querySelector(sel)).find(Boolean) || null;
    let dockBtn = findDockBtn();
    if (dockBtn && !dockBtn.disabled) {
      e.preventDefault();
      dockBtn.click();
      return;
    }
    const curRow = findNavRow(ae);
    const rowCb = curRow && typeof curRow.querySelector === "function"
      ? curRow.querySelector("input[type='checkbox']:not([disabled])")
      : null;
    if (rowCb) {
      e.preventDefault();
      if (!rowCb.checked) {
        rowCb.checked = true;
        rowCb.dispatchEvent(new Event("change", { bubbles: true }));
      }
      dockBtn = findDockBtn();
      if (dockBtn && !dockBtn.disabled) {
        dockBtn.click();
      }
    }
    return;
  }

  if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !modalOpen && !e.metaKey && !e.ctrlKey && !e.altKey) {
    const ae = document.activeElement;
    const tag = ae && ae.tagName ? ae.tagName.toUpperCase() : "";
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (ae && ae.isContentEditable)) {
      return;
    }
    const viewContainer = document.getElementById("view-container");
    if (viewContainer) {
      const rows = [...viewContainer.querySelectorAll("[data-ql-path], .space-row")].filter(
        (el) => el.offsetParent !== null
      );
      if (rows.length) {
        const curRow = findNavRow(ae);
        let idx = curRow ? rows.indexOf(curRow) : -1;
        if (idx < 0) {
          idx = e.key === "ArrowDown" ? 0 : rows.length - 1;
        } else {
          idx = e.key === "ArrowDown" ? Math.min(rows.length - 1, idx + 1) : Math.max(0, idx - 1);
        }
        const targetRow = rows[idx];
        if (targetRow && typeof targetRow.focus === "function") {
          e.preventDefault();
          targetRow.focus({ preventScroll: true });
          if (typeof targetRow.scrollIntoView === "function") {
            targetRow.scrollIntoView({ block: "nearest" });
          }
        }
        return;
      }
    }
  }

  if (!modalOpen && !e.metaKey && !e.ctrlKey && !e.altKey && (e.key === "x" || e.key === "X" || e.key === "Enter")) {
    const ae = document.activeElement;
    const tag = ae && ae.tagName ? ae.tagName.toUpperCase() : "";
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || tag === "BUTTON" || tag === "A" || tag === "SUMMARY" || (ae && ae.isContentEditable)) {
      return;
    }
    const curRow = findNavRow(ae);
    if (curRow) {
      if (e.key === "Enter") {
        const drillBtn = curRow.querySelector("[data-space-drill]");
        if (drillBtn && !drillBtn.disabled) {
          e.preventDefault();
          drillBtn.click();
          return;
        }
        const appBtn = curRow.querySelector("[data-app-open-modal]");
        if (appBtn && !appBtn.disabled) {
          e.preventDefault();
          appBtn.click();
          return;
        }
      }
      const rowCb = curRow.querySelector("input[type='checkbox']:not([disabled])");
      if (rowCb) {
        e.preventDefault();
        rowCb.checked = !rowCb.checked;
        rowCb.dispatchEvent(new Event("change", { bubbles: true }));
        return;
      }
    }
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
