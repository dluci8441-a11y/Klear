/* Shared reactive state, runtime refs, error hooks, and global proxies for Klear. */

function createGlobalProxy(key, fallback = {}) {
  return new Proxy({}, {
    get(_target, prop) {
      const win = typeof window !== "undefined" ? window : globalThis;
      const obj = (win && win[key]) || fallback;
      const val = obj[prop];
      return typeof val === "function" ? val.bind(obj) : val;
    },
    set(_target, prop, value) {
      const win = typeof window !== "undefined" ? window : globalThis;
      const obj = (win && win[key]) || fallback;
      obj[prop] = value;
      return true;
    },
    has(_target, prop) {
      const win = typeof window !== "undefined" ? window : globalThis;
      const obj = (win && win[key]) || fallback;
      return prop in obj;
    },
    ownKeys() {
      const win = typeof window !== "undefined" ? window : globalThis;
      const obj = (win && win[key]) || fallback;
      return Reflect.ownKeys(obj);
    },
    getOwnPropertyDescriptor(_target, prop) {
      const win = typeof window !== "undefined" ? window : globalThis;
      const obj = (win && win[key]) || fallback;
      return Object.getOwnPropertyDescriptor(obj, prop);
    },
  });
}

export const api = createGlobalProxy("KlearAPI");
export const icons = createGlobalProxy("KlearIcons");
export const emblems = createGlobalProxy("KlearEmblems");
export const charts = createGlobalProxy("KlearCharts");

// Late-bound cross-view hook registry populated by app.js entrypoint (keeps DAG acyclic)
export const appHooks = {};

export const runtime = {
  scanSeqCounter: 0,
  activeScanProgressTimer: null,
  activeScanProgressPollTimer: null,
  activeModalOnClose: null,
  modalParentRestorer: null,
  lastFocusedBeforeModal: null,
  lastFocusedBeforeCmdk: null,
  modalCloseTimer: null,
  pendingModalClose: null,
  historyModalGen: 0,
  exclusionsModalGen: 0,
  trashModalGen: 0,
  hardwareModalGen: 0,
  prefSaveSeq: 0,
  prefUserDirty: false,
  netProbeSeq: 0,
  netProbeController: null,
  resizeRafId: null,
  lastRenderedHealthScore: null,
  activeNumberTweens: new WeakMap(),
  prevSegRects: new WeakMap(),
};

if (!Array.isArray(window.__klearJsErrors)) {
  window.__klearJsErrors = [];
}
window.__klearLastError = null;

export function _recordRuntimeError(errLike, source = "runtime") {
  const msg =
    (errLike && (errLike.stack || errLike.message)) ||
    (typeof errLike === "string" ? errLike : String(errLike || "Unknown JS error"));
  window.__klearLastError = msg;
  window.__klearJsErrors.push({ source, message: String(msg) });
  if (window.__klearJsErrors.length > 50) {
    window.__klearJsErrors.shift();
  }
}

window.addEventListener("error", (ev) => {
  _recordRuntimeError((ev && (ev.error || ev.message)) || "Window error", "window.error");
});
window.addEventListener("unhandledrejection", (ev) => {
  _recordRuntimeError((ev && ev.reason) || "Unhandled rejection", "unhandledrejection");
});


export const PAGE_SIZE_ITEMS = 60;
export const PAGE_SIZE_DUP_GROUPS = 40;
export const PAGE_SIZE_LARGE_FILES = 50;

export const state = {
  view: "overview",
  smartScanState: "idle", // idle | scanning | ready | cleaned
  smartCleanupData: null,
  smartReceipt: null,
  overview: null,
  hardwareData: null,
  hardwareLoading: false,
  healthDetailsOpen: false,
  cleanupData: null,
  cleanupCategory: "all",
  cleanupQuery: "",
  cleanupSelected: new Set(),
  cleanupExpandedPaths: new Set(),
  cleanupReadonlyOpen: false,
  cleanupVisibleLimit: PAGE_SIZE_ITEMS,
  cleanupScanning: false,
  chatAppsData: null,
  chatLoading: false,
  chatError: null,
  chatScanController: null,
  chatScanSeq: 0,
  chatSelected: new Set(),
  chatActiveApp: "all",
  chatTierFilter: "all",
  chatModalOpen: false,
  devArtifactsData: null,
  devArtifactsLoading: false,
  devArtifactsError: null,
  devArtifactsPath: "~",
  devArtifactsAgeFilter: "30d", // all | 30d | 90d
  devArtifactsTypeFilter: "all",
  devArtifactsSelected: new Set(),
  devModalOpen: false,
  devScanController: null,
  devScanSeq: 0,
  devScanId: null,
  aiModelsData: null,
  aiModelsLoading: false,
  aiModelsError: null,
  aiModelsProviderFilter: "all",
  aiModelsSelected: new Set(),
  aiModelsModalOpen: false,
  aiModelsScanController: null,
  aiModelsScanSeq: 0,
  aiModelsScanId: null,
  spaceScanCache: new Map(),
  externalVolumes: [],
  externalVolumesLoaded: false,
  spaceSubTab: "lens", // lens | large | dup
  spaceData: null,
  spacePath: "",
  spaceHistoryStack: [],
  spaceHistoryIndex: -1,
  spaceSelected: new Set(),
  spaceLargeLimit: PAGE_SIZE_LARGE_FILES,
  spaceLargeFilter: "all", // all | cleanable | archive | disk_image | media | model_data | doc
  spaceLargeSort: "size", // size | oldest
  spaceLargeAge: "all", // all | 30d | 90d | 365d
  spaceLargeQuery: "",
  spaceTweenFromBytes: null,
  snapshotsData: null,
  snapshotsLoading: false,
  dupMode: "exact", // exact | similar
  dupTargetPath: "~/Downloads",
  dupData: null,
  dupSelected: new Set(),
  dupFilter: "all", // all | same_name | diff_name
  dupSameNameOnly: false,
  dupSkipSmall: true,
  dupExpanded: new Set(),
  dupGroupLimit: PAGE_SIZE_DUP_GROUPS,
  simSensitivity: "strict", // strict | relaxed
  simTargetPath: "~/Downloads",
  simData: null,
  simSelected: new Set(),
  appsSubTab: "uninstall", // uninstall | leftovers | launch_agents
  appsData: null,
  appsSearch: "",
  appsFilter: "all", // all | unused_90d | large_500m
  appsVisibleLimit: PAGE_SIZE_ITEMS,
  appUninstallSelected: new Map(), // appId -> Set<path>
  launchAgentsData: null,
  launchAgentsSelected: new Set(),
  leftoverData: null,
  leftoverSelected: new Set(),
  leftoverLimit: PAGE_SIZE_ITEMS,
  networkData: null,
  timeData: null,
  diagData: null,
  diagLoading: false,
  diagActiveClientId: null,
  netPortsOpen: false,
  netPortQuery: "",
  netProbeDomain: "",
  netProbeLoading: false,
  netProbeResult: null,
  laTogglingPath: null,
  cmdkOpen: false,
  cmdkQuery: "",
  cmdkActiveIdx: 0,
  cmdkFilteredItems: [],
  historyQuery: "",
  historyRestorableOnly: false,
  historyVisibleLimit: 25,
  recentlyRestoredPaths: new Set(),
  prefs: {
    theme_mode: "dark",
    accent: "blue",
    density: "comfortable",
    large_file_threshold_mb: 200,
    pinned_space_dirs: [],
    display_name: "",
    language: "system",
  },
  availableEmblemPngs: new Set(),
  isSidebarCollapsed: false,
  activeScan: null, // { controller, seq, scanId }
  chatScanId: null,
  viewEpoch: 0,
};


export function normSearch(val) {
  return String(val || "").normalize("NFC").toLowerCase();
}

export function isTrashInProgress() {
  return Boolean(document.getElementById("trash-progress-box"));
}

export function isModalOpen() {
  const bd = document.getElementById("modal-backdrop");
  return Boolean(bd && !bd.classList.contains("hidden"));
}

export const VIEW_META = {
  overview: {
    title: "智能体检",
    subtitle: "一键检测低风险缓存、硬盘余量与代理保护",
  },
  cleanup: {
    title: "垃圾清理",
    subtitle: "低风险优先 · 自动避开运行中软件、登录态与代理配置",
  },
  space: {
    title: "空间透视",
    subtitle: "双环占比透视、大文件定位与零误删重复清理",
  },
  leftovers: {
    title: "应用程序",
    subtitle: "完整卸载、残余清理与自启项体检（苹果与代理锁定）",
  },
  network: {
    title: "网络诊断",
    subtitle: "代理配置锁定保护 · 断网急救、时间校准与 DNS 刷新",
  },
};
