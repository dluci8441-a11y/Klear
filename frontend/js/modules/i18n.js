/* Lightweight zero-dependency bilingual i18n (zh-CN / en) for Klear. */
import { state } from "./state.js";

const VIEW_META_I18N = {
  overview: {
    "zh-CN": {
      title: "智能体检",
      subtitle: "一键检测低风险缓存、硬盘余量与代理保护",
    },
    en: {
      title: "Smart Scan",
      subtitle: "One-click check for safe caches, disk headroom, and proxy protection",
    },
  },
  cleanup: {
    "zh-CN": {
      title: "垃圾清理",
      subtitle: "低风险优先 · 自动避开运行中软件、登录态与代理配置",
    },
    en: {
      title: "Junk Cleanup",
      subtitle: "Safety first · Automatically locks active apps, logins, and proxy configs",
    },
  },
  space: {
    "zh-CN": {
      title: "空间透视",
      subtitle: "双环占比透视、大文件定位与零误删重复清理",
    },
    en: {
      title: "Space Lens",
      subtitle: "Dual-ring storage map, large file filters, and safe duplicate cleanup",
    },
  },
  leftovers: {
    "zh-CN": {
      title: "应用程序",
      subtitle: "完整卸载、残余清理与自启项体检（苹果与代理锁定）",
    },
    en: {
      title: "Applications",
      subtitle: "App uninstaller, leftover scanner, and LaunchAgents (system & proxy locked)",
    },
  },
  network: {
    "zh-CN": {
      title: "网络诊断",
      subtitle: "代理配置锁定保护 · 断网急救、时间校准与 DNS 刷新",
    },
    en: {
      title: "Network Doctor",
      subtitle: "Protected proxy configs · Diagnostics, system clock sync, and DNS flush",
    },
  },
};

const STRINGS_EN = {
  "doc.title": "Klear — Safe Mac Cleanup & Space Organizer",
  "brand.sub": "Local only · Always restorable",
  "nav.overview": "Smart Scan",
  "nav.cleanup": "Junk Cleanup",
  "nav.space": "Space Lens",
  "nav.leftovers": "Applications",
  "nav.network": "Network Doctor",
  "protect.line": "Proxy & privacy protected",
  "protect.title": "Trash-only deletion · Proxy configs locked · Zero telemetry",
  "cmdk.trigger": "Quick Actions",
  "cmdk.triggerTitle": "Command Palette (⌘K)",
  "tool.exclusions": "Permanent Exclusions",
  "tool.history": "Cleanup Receipts",
  "tool.preferences": "Preferences (⌘,)",
  "drop.title": "Drop to open in Space Lens",
  "drop.sub": "Supports folders inside your home directory (files open their parent folder)",
  "cmdk.placeholder": "Search views, actions, scanned apps, or pinned folders…",
  "cmdk.nav": "↑↓ Navigate",
  "cmdk.run": "↵ Run",
  "cmdk.toggle": "⌘K Toggle",
  "modal.close": "Close modal",
};

const STRINGS_ZH = {
  "doc.title": "Klear — Mac 安全清理与空间整理",
  "brand.sub": "本地运行 · 随时可还原",
  "nav.overview": "智能体检",
  "nav.cleanup": "垃圾清理",
  "nav.space": "空间透视",
  "nav.leftovers": "应用程序",
  "nav.network": "网络诊断",
  "protect.line": "代理与隐私保护中",
  "protect.title": "仅移入废纸篓 · 代理配置已锁定 · 零隐私上传",
  "cmdk.trigger": "快速命令",
  "cmdk.triggerTitle": "快速命令面板 (⌘K)",
  "tool.exclusions": "永久排除列表",
  "tool.history": "清理回执记录",
  "tool.preferences": "偏好设置 (⌘,)",
  "drop.title": "松开鼠标，立即进行空间透视",
  "drop.sub": "支持拖入当前用户主目录内的任意文件夹（拖入文件将自动分析其所在目录）",
  "cmdk.placeholder": "搜索页面、操作、已安装软件或钉选目录…",
  "cmdk.nav": "↑↓ 选择",
  "cmdk.run": "↵ 执行",
  "cmdk.toggle": "⌘K 打开/关闭",
  "modal.close": "关闭弹窗",
};

export function resolveEffectiveLanguage(mode) {
  if (mode === "en" || mode === "zh-CN") return mode;
  const isHeadlessNode = typeof process !== "undefined" && Boolean(process.versions && process.versions.node);
  if (!isHeadlessNode && typeof navigator !== "undefined" && navigator.language) {
    return String(navigator.language).toLowerCase().startsWith("zh") ? "zh-CN" : "en";
  }
  return "zh-CN";
}

export function getCurrentLang() {
  return resolveEffectiveLanguage(state && state.prefs ? state.prefs.language : "system");
}

export function isEn() {
  return getCurrentLang() === "en";
}

export function tr(zh, en) {
  return isEn() ? en : zh;
}

export function t(key, vars = {}) {
  const dict = isEn() ? STRINGS_EN : STRINGS_ZH;
  let out = dict[key] ?? STRINGS_ZH[key] ?? key;
  for (const [k, v] of Object.entries(vars || {})) {
    out = out.replaceAll(`{${k}}`, String(v ?? ""));
  }
  return out;
}

export function getViewMeta(view) {
  const key = view === "apps" ? "leftovers" : view;
  const entry = VIEW_META_I18N[key] || VIEW_META_I18N.overview;
  return entry[getCurrentLang()] || entry["zh-CN"];
}

export function applyStaticI18nToDOM() {
  if (typeof document === "undefined") return;
  const lang = getCurrentLang();
  if (document.documentElement && typeof document.documentElement.setAttribute === "function") {
    document.documentElement.setAttribute("lang", lang);
    document.documentElement.setAttribute("data-lang", lang);
  }
  if ("title" in document) {
    document.title = t("doc.title");
  }

  const q = typeof document.querySelector === "function" ? (sel) => document.querySelector(sel) : () => null;
  const qa = typeof document.querySelectorAll === "function" ? (sel) => document.querySelectorAll(sel) : () => [];

  const brandSub = q(".brand-sub");
  if (brandSub) brandSub.textContent = t("brand.sub");

  const navMap = {
    overview: t("nav.overview"),
    cleanup: t("nav.cleanup"),
    space: t("nav.space"),
    leftovers: t("nav.leftovers"),
    network: t("nav.network"),
  };
  qa(".nav-item").forEach((btn) => {
    const labelEl = typeof btn.querySelector === "function" ? btn.querySelector("span:not(.nav-icon)") : null;
    const viewKey = btn.dataset && btn.dataset.view;
    if (labelEl && viewKey && navMap[viewKey]) {
      labelEl.textContent = navMap[viewKey];
    }
  });

  const protLine = q(".sidebar-protect-line");
  if (protLine && typeof protLine.setAttribute === "function") {
    protLine.setAttribute("title", t("protect.title"));
  }
  const protText = q(".sb-micro-text");
  if (protText) protText.textContent = t("protect.line");

  const cmdkTrigger = document.getElementById("btn-open-cmdk");
  if (cmdkTrigger) {
    if (typeof cmdkTrigger.setAttribute === "function") {
      cmdkTrigger.setAttribute("title", t("cmdk.triggerTitle"));
      cmdkTrigger.setAttribute("aria-label", t("cmdk.triggerTitle"));
    }
    const lbl = typeof cmdkTrigger.querySelector === "function" ? cmdkTrigger.querySelector(".sidebar-cmdk-label") : null;
    if (lbl) lbl.textContent = t("cmdk.trigger");
  }

  const setBtnLabel = (id, text) => {
    const el = document.getElementById(id);
    if (el && typeof el.setAttribute === "function") {
      el.setAttribute("title", text);
      el.setAttribute("aria-label", text);
    }
  };
  setBtnLabel("btn-open-exclusions", t("tool.exclusions"));
  setBtnLabel("btn-open-history", t("tool.history"));
  setBtnLabel("btn-open-preferences", t("tool.preferences"));

  const dropTitle = q(".drop-overlay-title");
  if (dropTitle) dropTitle.textContent = t("drop.title");
  const dropSub = q(".drop-overlay-sub");
  if (dropSub) dropSub.textContent = t("drop.sub");

  const cmdkInput = document.getElementById("cmdk-input");
  if (cmdkInput && typeof cmdkInput.setAttribute === "function") {
    cmdkInput.setAttribute("placeholder", t("cmdk.placeholder"));
  }
  const cmdkFooter = q(".cmdk-footer");
  if (cmdkFooter) {
    const spans = typeof cmdkFooter.querySelectorAll === "function" ? cmdkFooter.querySelectorAll("span") : [];
    if (spans.length >= 3) {
      spans[0].textContent = t("cmdk.nav");
      spans[1].textContent = t("cmdk.run");
      spans[2].textContent = t("cmdk.toggle");
    }
  }

  const navList = document.getElementById("nav-list");
  if (navList && typeof navList.setAttribute === "function") {
    navList.setAttribute("aria-label", lang === "en" ? "Primary Navigation" : "主导航");
  }
  const sidebarDock = q(".sidebar-tool-dock");
  if (sidebarDock && typeof sidebarDock.setAttribute === "function") {
    sidebarDock.setAttribute("aria-label", lang === "en" ? "Utilities" : "常用工具");
  }
  const cmdkDialog = document.getElementById("cmdk-backdrop");
  if (cmdkDialog && typeof cmdkDialog.setAttribute === "function") {
    cmdkDialog.setAttribute("aria-label", lang === "en" ? "Quick Command Palette" : "快速命令面板");
  }
  const fdaBtn = document.getElementById("btn-fda-settings");
  if (fdaBtn && typeof fdaBtn.setAttribute === "function") {
    fdaBtn.setAttribute("title", lang === "en" ? "Open Full Disk Access Settings" : "打开完全磁盘访问权限设置");
  }
  const openFda = q("[data-action='open-fda']");
  if (openFda) openFda.textContent = lang === "en" ? "Grant Access…" : "前往授权…";
  const modalClose = document.getElementById("modal-close");
  if (modalClose && typeof modalClose.setAttribute === "function") {
    modalClose.setAttribute("aria-label", t("modal.close"));
  }
}

const DYN_EXACT_EN = new Map([
  ["应用缓存", "App Caches"],
  ["应用残留与媒体", "App Media & Updates"],
  ["系统与用户日志", "User Logs"],
  ["代理膨胀日志", "Proxy Logs"],
  ["过旧安装包", "Old Installers"],
  ["开发与 AI 工具缓存", "Dev & AI Caches"],
  ["Xcode 大型目录", "Xcode Large Dirs"],
  ["Xcode 模拟器", "Xcode Simulators"],
  ["Xcode 模拟器运行时", "Xcode Simulator Runtimes"],
  ["Conda 包缓存", "Conda Package Cache"],
  ["容器与虚拟机磁盘", "Container & VM Disks"],
  ["外接磁盘", "External Drives"],
  ["影音与图片", "Media & Photos"],
  ["镜像与安装包", "Disk Images & PKG"],
  ["压缩归档", "Archives"],
  ["模型与数据", "Models & Data"],
  ["文档与代码", "Docs & Code"],
  ["其他文件", "Other Files"],
  ["系统常驻", "System Resident"],
  ["正常", "Normal"],
  ["正常（绿色）", "Normal"],
  ["流畅", "Smooth"],
  ["偏高", "Elevated"],
  ["较高", "Elevated"],
  ["严重", "Critical"],
  ["告警", "Alert"],
  ["优秀", "Excellent"],
  ["良好", "Good"],
  ["建议整理", "Needs Attention"],
  ["待检测", "Pending"],
  ["检测中…", "Checking…"],
  ["检测中", "Checking"],
  ["畅通", "Reachable"],
  ["超时", "Timed Out"],
  ["异常", "Error"],
  ["已通过", "Passed"],
  ["已连接本地网络", "Local network connected"],
  ["系统代理已开启", "System Proxy Active"],
  ["虚拟网卡 (TUN) 运行中", "Virtual Interface (TUN) Active"],
  ["虚拟网卡接管", "TUN / Virtual Interface"],
  ["直连模式", "Direct Mode"],
  ["全局配置已保护", "All proxy configs locked"],
  ["已验证（健康）", "Verified (Healthy)"],
  ["已验证", "Verified"],
  ["建议维修", "Service Recommended"],
  ["交流电源供电（无内置电池）", "AC Power (No Internal Battery)"],
  ["已接电源（暂未充电）", "Plugged In (Not Charging)"],
  ["已充满", "Fully Charged"],
  ["正在充电", "Charging"],
  ["电池供电中", "On Battery"],
  ["本地网络与路由器", "Local Network & Gateway"],
  ["国内直连站点", "Direct Domestic Route"],
  ["域名解析速度", "DNS Resolution"],
  ["当前代理出口", "Proxy Egress"],
  ["检查网关与网卡连接", "Check gateway and active interface"],
  ["检查本地宽带基础连通", "Check direct ISP reachability"],
  ["检查域名解析响应", "Measure DNS resolution speed"],
  ["检查代理或直连出口", "Check active proxy or direct egress"],
  ["已锁定（静态配置 + 进程保护）", "Locked (Config & Process Guard)"],
  ["已锁定", "Locked"],
  ["已停用", "Disabled"],
  ["已开启代理保护", "Proxy protection active"],
  ["空间账本持续追踪变化", "Space ledger tracks storage deltas over time"],
  ["已开始为您记录空间变化，后续扫描即可追踪增长来源", "Space ledger started; future scans will track storage deltas"],
  ["受系统或隐私保护", "Protected by system or privacy rules"],
  ["受保护", "Protected"],
  ["通用二进制 (Universal)", "Universal"],
  ["Apple 芯片原生", "Apple Silicon"],
  ["仅 Intel (Rosetta)", "Intel Only (Rosetta)"],
  ["独立安装", "Standalone"],
  ["主程序本体", "App Bundle"],
  ["应用程序", "Applications"],
  ["微信", "WeChat"],
  ["企业微信", "WeCom"],
  ["飞书", "Lark / Feishu"],
  ["钉钉", "DingTalk"],
  ["正在读取已安装应用", "Scanning installed applications"],
  ["正在盘点本地 AI 模型权重", "Scanning local AI model weights"],
  ["正在扫描工程构建产物", "Scanning developer artifacts"],
  ["正在检索工程构建产物", "Scanning developer artifacts"],
  ["已完成工程构建产物整理", "Developer artifacts scan complete"],
  ["正在识别本地 AI 模型目录", "Scanning local AI model folders"],
  ["正在解析 Ollama 本地模型清单", "Parsing Ollama manifests"],
  ["已完成本地 AI 模型盘点", "AI model inventory complete"],
  ["正在扫描大文件与目录体积", "Scanning directory sizes"],
  ["正在统计目录体积", "Measuring folder footprint"],
  ["正在检索重复文件", "Scanning duplicate files"],
  ["正在扫描常规垃圾与缓存", "Scanning junk & caches"],
  ["正在检查运行中进程与安全边界", "Checking running apps & safety guards"],
  ["正在扫描低风险缓存与技术目录", "Scanning safe & technical caches"],
  ["正在核对只读空间与 TCC 权限边界", "Checking read-only spaces & TCC permissions"],
  ["扫描完成", "Scan complete"],
  ["AI IDE 与创作工具技术缓存", "AI IDE & Creative App Caches"],
  ["创作与效率工具缓存", "Creative & Productivity Caches"],
  ["Apple 邮件库 (Mail)", "Apple Mail Library"],
  ["Apple 邮件下载附件缓存", "Apple Mail Downloads Cache"],
  ["信息 (Messages) 附件库", "Messages Attachments Library"],
  ["Safari 浏览器受保护数据", "Safari Protected Data"],
  ["iOS / iPadOS 本地设备备份", "iOS / iPadOS Local Backups"],
  ["系统废纸篓 (~/.Trash)", "macOS User Trash (~/.Trash)"],
  ["Adobe 媒体索引数据库缓存 (Media Cache · 中风险)", "Adobe Media Cache Database (Medium Risk)"],
  ["Adobe 音频波形峰值缓存 (Peak Files · 中风险)", "Adobe Audio Peak Files Cache (Medium Risk)"],
  ["Adobe 音视频剪辑软件生成的临时媒体元数据索引（绝不触碰工程文件与原始素材）。", "Temporary Adobe media index cache (projects and source media untouched)."],
  ["默认不勾选；清理后再次打开工程时软件会自动按需重建索引。", "Unchecked by default; Adobe rebuilds media indexes automatically on next open."],
  ["Premiere Pro / Audition 渲染时间线音频波形时生成的 .pek 缓存文件（绝不触碰源音频）。", "Timeline audio waveform .pek cache for Premiere Pro / Audition (source audio untouched)."],
  ["默认不勾选；清理后打开旧工程时会重新扫描生成波形图。", "Unchecked by default; waveforms regenerate automatically when reopening projects."],
  ["账号登录、插件、设置与本地项目完全保留，下次启动应用时按需重建技术缓存。", "Accounts, extensions, settings, and projects stay intact; technical caches rebuild on launch."],
  ["系统/代理锁定", "System / Proxy Locked"],
  ["只读", "Read-only"],
  ["正常（已校准）", "Normal (Synced)"],
  ["时钟略微偏差", "Slight Clock Drift"],
  ["时钟偏差较大", "Large Clock Skew"],
  ["全部就绪", "All Ready"],
  ["Time Machine 本地快照", "Time Machine Local Snapshot"],
  ["系统更新/内部还原点", "macOS Update / System Snapshot"],
  ["系统在更新或备份前自动留下的还原点，通常系统会在空间紧张时自动释放；如急需腾出空间可手动清理", "macOS saves these automatic restore points before updates or backups. They are purged automatically when space runs low, or you can thin them manually below."],
  ["未发现隐藏本地快照，系统空间干净", "No hidden local snapshots detected"],
  ["未检测到阻塞空间回收的 APFS 本地快照。", "No APFS local snapshots are holding back disk reclamation."],
  ["删除大文件后若「系统数据」或可用空间未立刻回升，通常是 APFS 本地快照仍在临时保留历史数据块；系统会在存储紧张时自动收回，也可手动复制下方命令按时间逐个移除或整体瘦身。", "If available space or System Data does not shrink immediately after deleting large files, APFS local snapshots are still holding older blocks. macOS reclaims them automatically when needed, or you can copy a command below."],
]);

const DYN_REPLACE_EN = [
  [/Git 仓库内部文件（\.git）受保护，严禁直接删除以免损坏代码仓库/g, "Git internals (.git) are strictly locked to prevent repository corruption"],
  [/Docker 镜像与虚拟磁盘数据受保护.*/g, "Docker VM disks are read-only; run `docker system prune` in Docker Desktop"],
  [/虚拟机磁盘镜像受保护.*/g, "VM disk images are strictly protected; manage inside your hypervisor"],
  [/受系统或隐私保护/g, "Protected by system/privacy guard"],
  [/正在运行，已锁定保护/g, "is running and locked"],
  [/已在永久排除列表中/g, "Excluded permanently"],
  [/软件会按需自动重建/g, "automatically rebuilt by the app when needed"],
  [/删除后软件会按需重建/g, "safely rebuilt on next launch"],
  [/删除后不影响.*功能/g, "safe to remove without affecting core features"],
  [/安全移入 macOS 废纸篓，随时可还原/g, "Moved to macOS Trash only; always restorable"],
  [/较上次（(\d+) 天前）变化：/g, "vs $1d ago: "],
  [/，主要增长在「([^」]+)」/g, ", top growth in $1 "],
  [/（已成功腾出更多可用空间）/g, " (freed headroom)"],
  [/（空间使用整体平稳）/g, " (stable)"],
  [/(\d+) 天 (\d+) 小时/g, "$1d $2h"],
  [/(\d+) 小时/g, "$1h"],
  [/(\d+) 分钟/g, "$1m"],
  [/(\d+) 核/g, "$1 Cores"],
  [/耗时 (\d+(?:\.\d+)?)s/g, "$1s"],
  [/软链接应用受保护.*/g, "Symlinked app protected (use `brew uninstall --cask` if managed by Homebrew)"],
  [/Apple 系统应用受保护，不可卸载/g, "Apple system app is protected and cannot be uninstalled"],
  [/Klear 自身受保护，不可卸载/g, "Klear itself is protected"],
  [/检测到「([^」]+)」正在运行，已禁止清理.*/g, "$1 is running — quit the app before cleaning"],
  [/^(.+?) 技术缓存 \(([^)]+)\)$/g, "$1 Technical Cache ($2)"],
  [/^(.+?) 界面渲染、脚本编译或扩展安装包缓存（绝不触碰设置、登录态、工作区与笔记库）。$/g, "$1 UI rendering, compiled script, or VSIX installer cache (settings, logins, workspaces & vaults locked)."],
  [/已自动排除其他厂商软件.*/g, "Shared vendor directories are automatically excluded."],
  [/软件主程序执行包本身，移入废纸篓后可随时还原/g, "Main application bundle; moves cleanly to macOS Trash"],
  [/^最近 (\d+) 天使用过$/g, "Used $1d ago"],
  [/^(\d+) 天前使用过$/g, "Used $1d ago"],
  [/^今天使用过$/g, "Used today"],
];

export function localizeDynamicText(text) {
  const raw = String(text ?? "");
  if (!raw || !isEn()) return raw;
  const exact = DYN_EXACT_EN.get(raw.trim());
  if (exact) return exact;
  let out = raw;
  for (const [pat, rep] of DYN_REPLACE_EN) {
    out = out.replace(pat, rep);
  }
  return out;
}

if (typeof window !== "undefined") {
  window.KlearLocalizeDynamicText = localizeDynamicText;
}
