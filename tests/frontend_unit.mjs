/**
 * Zero-dependency Node unit & state-machine regression suite for Klear frontend ES modules.
 * Run with: `node --test tests/frontend_unit.mjs`
 */
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

// ---------------------------------------------------------------------------
// Minimal Browser / DOM / Storage Shim (installed before dynamic ES imports)
// ---------------------------------------------------------------------------
class MockEvent {
  constructor(type, opts = {}) {
    this.type = type;
    this.bubbles = Boolean(opts.bubbles);
    this.defaultPrevented = false;
    this.stopped = false;
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
  stopPropagation() {
    this.stopped = true;
  }
}

class MockClassList {
  constructor(el) {
    this._el = el;
    this._set = new Set();
  }
  _syncFromAttr(clsStr) {
    this._set = new Set(String(clsStr || "").split(/\s+/).filter(Boolean));
  }
  _syncToAttr() {
    this._el._attrs.set("class", [...this._set].join(" "));
  }
  add(...names) {
    names.forEach((n) => n && this._set.add(n));
    this._syncToAttr();
  }
  remove(...names) {
    names.forEach((n) => this._set.delete(n));
    this._syncToAttr();
  }
  contains(name) {
    return this._set.has(name);
  }
  toggle(name, force) {
    if (force === undefined) {
      if (this._set.has(name)) {
        this._set.delete(name);
        this._syncToAttr();
        return false;
      }
      this._set.add(name);
      this._syncToAttr();
      return true;
    }
    if (force) this._set.add(name);
    else this._set.delete(name);
    this._syncToAttr();
    return Boolean(force);
  }
}

const VOID_TAGS = new Set(["input", "img", "br", "hr", "meta", "link"]);

function attrToCamel(name) {
  return name.slice(5).replace(/-([a-z])/g, (_m, ch) => ch.toUpperCase());
}

class MockElement {
  constructor(tagName = "div") {
    this.tagName = String(tagName || "div").toUpperCase();
    this._attrs = new Map();
    this.classList = new MockClassList(this);
    this.style = {};
    this.dataset = {};
    this.children = [];
    this.parentElement = null;
    this.offsetParent = {};
    this.isContentEditable = false;
    this.checked = false;
    this.disabled = false;
    this.value = "";
    this.scrollTop = 0;
    this._textContent = "";
    this._innerHTML = "";
    this._listeners = new Map();
    this.onclick = null;
    this.onchange = null;
    this.oninput = null;
    this.onmouseenter = null;
  }

  get id() {
    return this._attrs.get("id") || "";
  }
  set id(v) {
    this.setAttribute("id", v);
  }
  get firstElementChild() {
    return this.children[0] || null;
  }
  remove() {
    if (this.parentElement) {
      const idx = this.parentElement.children.indexOf(this);
      if (idx >= 0) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
    }
  }
  get className() {
    return this._attrs.get("class") || "";
  }
  set className(v) {
    this.setAttribute("class", v);
  }
  get textContent() {
    if (this.children.length) {
      return this.children.map((c) => c.textContent).join("");
    }
    return this._textContent;
  }
  set textContent(v) {
    this.children = [];
    this._textContent = String(v ?? "");
  }
  get innerHTML() {
    return this._innerHTML;
  }
  set innerHTML(html) {
    this._innerHTML = String(html ?? "");
    this.children = [];
    this._textContent = "";
    parseHtmlInto(this, this._innerHTML);
  }

  setAttribute(name, val) {
    const key = String(name);
    const sVal = val === undefined || val === null ? "" : String(val);
    this._attrs.set(key, sVal);
    if (key === "class") this.classList._syncFromAttr(sVal);
    else if (key === "disabled") this.disabled = true;
    else if (key === "checked") this.checked = true;
    else if (key === "value") this.value = sVal;
    else if (key.startsWith("data-")) this.dataset[attrToCamel(key)] = sVal;
  }
  getAttribute(name) {
    const key = String(name);
    if (key === "class") return this._attrs.get("class") ?? null;
    return this._attrs.has(key) ? this._attrs.get(key) : null;
  }
  hasAttribute(name) {
    return this._attrs.has(String(name));
  }
  removeAttribute(name) {
    const key = String(name);
    this._attrs.delete(key);
    if (key === "disabled") this.disabled = false;
    if (key === "checked") this.checked = false;
  }
  appendChild(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  focus() {
    globalThis.document.activeElement = this;
  }
  select() {}
  scrollIntoView() {}
  getBoundingClientRect() {
    return { width: 240, height: 180, top: 0, left: 0, right: 240, bottom: 180 };
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  dispatchEvent(ev) {
    const propHandler = this[`on${ev.type}`];
    if (typeof propHandler === "function") propHandler.call(this, ev);
    for (const fn of this._listeners.get(ev.type) || []) {
      fn.call(this, ev);
    }
    if (ev.bubbles && !ev.stopped && this.parentElement) {
      this.parentElement.dispatchEvent(ev);
    }
    return !ev.defaultPrevented;
  }
  click() {
    if (this.disabled) return;
    if (this.tagName === "INPUT" && this.getAttribute("type") === "checkbox") {
      this.checked = !this.checked;
      this.dispatchEvent(new MockEvent("change", { bubbles: true }));
    }
    this.dispatchEvent(new MockEvent("click", { bubbles: true }));
  }
  matches(selector) {
    return String(selector)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .some((sel) => matchSimpleSelector(this, sel));
  }
  closest(selector) {
    let cur = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const ch of node.children) {
        if (ch.matches(selector)) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

function matchSimpleSelector(el, sel) {
  // Handle simple descendant chain e.g. ".a .b" or compound e.g. "button.cls[data-x='1']:not([disabled])"
  const parts = sel.trim().split(/\s+/);
  if (parts.length > 1) {
    const tail = parts[parts.length - 1];
    if (!matchCompound(el, tail)) return false;
    let cur = el.parentElement;
    for (let i = parts.length - 2; i >= 0; i--) {
      while (cur && !matchCompound(cur, parts[i])) cur = cur.parentElement;
      if (!cur) return false;
      cur = cur.parentElement;
    }
    return true;
  }
  return matchCompound(el, parts[0]);
}

function matchCompound(el, raw) {
  let s = raw;
  const notMatch = s.match(/:not\(([^)]+)\)/g);
  if (notMatch) {
    for (const nm of notMatch) {
      const inner = nm.slice(5, -1);
      if (matchCompound(el, inner)) return false;
      s = s.replace(nm, "");
    }
  }
  const attrRe = /\[([a-zA-Z0-9_-]+)(?:=["']?([^"'\]]*)["']?)?\]/g;
  let m;
  while ((m = attrRe.exec(s)) !== null) {
    const attrName = m[1];
    const attrVal = m[2];
    if (attrName === "disabled") {
      if (!el.disabled && !el.hasAttribute("disabled")) return false;
    } else if (attrVal === undefined) {
      if (!el.hasAttribute(attrName)) return false;
    } else if (el.getAttribute(attrName) !== attrVal) {
      return false;
    }
  }
  s = s.replace(attrRe, "");
  const idMatch = s.match(/#([a-zA-Z0-9_-]+)/);
  if (idMatch && el.id !== idMatch[1]) return false;
  s = s.replace(/#[a-zA-Z0-9_-]+/g, "");
  const clsMatches = [...s.matchAll(/\.([a-zA-Z0-9_-]+)/g)];
  for (const cm of clsMatches) {
    if (!el.classList.contains(cm[1])) return false;
  }
  s = s.replace(/\.[a-zA-Z0-9_-]+/g, "");
  if (s && s !== "*" && el.tagName !== s.toUpperCase()) return false;
  return true;
}

function parseHtmlInto(root, html) {
  const stack = [root];
  const tokenRe = /<(\/?)([a-zA-Z0-9-]+)([^>]*)>|([^<]+)/g;
  let tok;
  while ((tok = tokenRe.exec(html)) !== null) {
    const [, closing, tagRaw, attrStr, text] = tok;
    const parent = stack[stack.length - 1];
    if (text !== undefined) {
      if (parent && text) parent._textContent += text;
      continue;
    }
    const tag = tagRaw.toLowerCase();
    if (closing) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const el = new MockElement(tag);
    const attrRe = /([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
    let am;
    while ((am = attrRe.exec(attrStr || "")) !== null) {
      if (am[1] === "/") continue;
      const val = am[2] ?? am[3] ?? am[4] ?? "";
      el.setAttribute(am[1], val);
    }
    parent.appendChild(el);
    const selfClosing = VOID_TAGS.has(tag) || /\s*\/\s*$/.test(attrStr || "");
    if (!selfClosing) stack.push(el);
  }
}

const storageMap = new Map();
const rootDocEl = new MockElement("html");
const rootBody = new MockElement("body");
const knownIds = [
  "view-container",
  "topbar-actions",
  "action-dock-slot",
  "view-title",
  "view-subtitle",
  "modal-backdrop",
  "modal-title",
  "modal-body",
  "modal-footer",
  "modal-close",
  "cmdk-backdrop",
  "cmdk-input",
  "cmdk-list",
  "ctx-menu",
  "toast-container",
  "fda-banner-slot",
  "theme-label",
  "theme-icon-slot",
  "btn-toggle-theme",
];
for (const id of knownIds) {
  const node = new MockElement(id === "cmdk-input" ? "input" : "div");
  node.id = id;
  if (id === "modal-backdrop" || id === "cmdk-backdrop" || id === "ctx-menu") {
    node.classList.add("hidden");
  }
  rootBody.appendChild(node);
  if (id === "modal-backdrop") {
    const card = new MockElement("div");
    card.id = "modal-card";
    card.className = "modal-card";
    node.appendChild(card);
  }
}

globalThis.Event = MockEvent;
globalThis.HTMLElement = MockElement;
globalThis.localStorage = {
  getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
  setItem: (k, v) => storageMap.set(k, String(v)),
  removeItem: (k) => storageMap.delete(k),
};
Object.defineProperty(globalThis, "navigator", {
  value: { language: "zh-CN" },
  configurable: true,
});
globalThis.window = {
  innerWidth: 1280,
  innerHeight: 820,
  addEventListener: () => {},
  removeEventListener: () => {},
  matchMedia: () => ({ matches: false }),
  getSelection: () => ({ toString: () => "" }),
  KlearAPI: {
    isDesktop: () => false,
    thumbnailUrl: (p) => `/api/preview/thumbnail?path=${encodeURIComponent(p)}`,
    appIconUrl: (p) => `/api/apps/icon?path=${encodeURIComponent(p)}`,
    savePreferences: async (p) => p,
    flushDns: async () => ({ message: "DNS flushed" }),
    selectFolder: async () => null,
    getHistory: async () => ({ records: [] }),
  },
  KlearIcons: new Proxy({}, { get: (_t, prop) => `<svg data-icon="${String(prop)}"></svg>` }),
  KlearEmblems: { render: () => "<div></div>" },
  KlearCharts: { renderSunburst: () => "", renderSpaceBars: () => "", renderDonut: () => "", renderSpaceTrendSparkline: () => "" },
};
globalThis.document = {
  documentElement: rootDocEl,
  body: rootBody,
  activeElement: rootBody,
  querySelector: (sel) => rootBody.querySelector(sel),
  querySelectorAll: (sel) => rootBody.querySelectorAll(sel),
  getElementById: (id) => rootBody.querySelector(`#${id}`),
  createElement: (tag) => new MockElement(tag),
  addEventListener: () => {},
};
globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
const _origSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => {
  const handle = _origSetTimeout(fn, ms, ...args);
  if (handle && typeof handle.unref === "function") handle.unref();
  return handle;
};

// Dynamic ES imports AFTER globals are mounted
const modDir = path.resolve("frontend/js/modules");
const { state, appHooks, runtime } = await import(pathToFileURL(path.join(modDir, "state.js")).href);
const i18n = await import(pathToFileURL(path.join(modDir, "i18n.js")).href);
const ui = await import(pathToFileURL(path.join(modDir, "ui.js")).href);
const space = await import(pathToFileURL(path.join(modDir, "space.js")).href);
const duplicates = await import(pathToFileURL(path.join(modDir, "duplicates.js")).href);
const overview = await import(pathToFileURL(path.join(modDir, "overview.js")).href);
const cleanup = await import(pathToFileURL(path.join(modDir, "cleanup.js")).href);
const overlays = await import(pathToFileURL(path.join(modDir, "overlays.js")).href);
const network = await import(pathToFileURL(path.join(modDir, "network.js")).href);
const apps = await import(pathToFileURL(path.join(modDir, "apps.js")).href);
const actions = await import(pathToFileURL(path.join(modDir, "actions.js")).href);
const devArtifacts = await import(pathToFileURL(path.join(modDir, "dev_artifacts.js")).href);
const aiModels = await import(pathToFileURL(path.join(modDir, "ai_models.js")).href);

function resetState() {
  state.view = "overview";
  state.viewEpoch = 0;
  state.smartScanState = "idle";
  state.cleanupScanning = false;
  state.activeScan = null;
  state.cmdkOpen = false;
  state.cmdkQuery = "";
  state.cmdkActiveIdx = 0;
  state.prefs = {
    theme_mode: "dark",
    accent: "blue",
    density: "comfortable",
    large_file_threshold_mb: 200,
    pinned_space_dirs: [],
    display_name: "",
    language: "zh-CN",
  };
  state.spaceScanCache.clear();
  state.spaceSelected.clear();
  state.dupSelected.clear();
  state.simSelected.clear();
  state.spaceData = null;
  state.dupData = null;
  state.simData = null;
  rootBody.querySelector("#modal-backdrop").classList.add("hidden");
  rootBody.querySelector("#cmdk-backdrop").classList.add("hidden");
  rootBody.querySelector("#ctx-menu").classList.add("hidden");
  globalThis.document.activeElement = rootBody;
}

// ---------------------------------------------------------------------------
// 1. i18n Bilingual & Dynamic Localization
// ---------------------------------------------------------------------------
test("i18n resolves system/explicit languages and translates dynamic phrases", () => {
  resetState();
  state.prefs.language = "zh-CN";
  assert.equal(i18n.getCurrentLang(), "zh-CN");
  assert.equal(i18n.tr("中文", "English"), "中文");
  assert.equal(i18n.getViewMeta("space").title, "空间透视");

  state.prefs.language = "en";
  assert.equal(i18n.getCurrentLang(), "en");
  assert.equal(i18n.tr("中文", "English"), "English");
  assert.equal(i18n.getViewMeta("overview").title, "Smart Scan");
  assert.equal(i18n.localizeDynamicText("系统代理已开启"), "System Proxy Active");
  assert.equal(i18n.localizeDynamicText("正常（绿色）"), "Normal");
  assert.match(
    i18n.localizeDynamicText("Git 仓库内部文件（.git）受保护，严禁直接删除以免损坏代码仓库"),
    /Git internals/
  );
  assert.equal(i18n.resolveEffectiveLanguage("en"), "en");
  assert.equal(i18n.resolveEffectiveLanguage("zh-CN"), "zh-CN");
  assert.equal(i18n.resolveEffectiveLanguage("system"), "zh-CN");

  // Regression guard: Junk Cleanup idle view uses localized subtitle (never hardcoded Chinese)
  state.prefs.language = "en";
  state.cleanupData = null;
  cleanup.renderCleanupView();
  const subText = globalThis.document.getElementById("view-subtitle").textContent;
  assert.match(subText, /Safety first/);
  assert.equal(/[\u4e00-\u9fff]/.test(subText), false);
});

// ---------------------------------------------------------------------------
// 2. Duplicate Priority & Similar Photos "Keep >= 1" Guard
// ---------------------------------------------------------------------------
test("duplicates & similar photos enforce keep-at-least-1 invariant and smart batch strategies", () => {
  resetState();
  const sDocs = duplicates.scoreDuplicateKeepPriority("/Users/demo/Documents/photo.jpg", 100);
  const sDl = duplicates.scoreDuplicateKeepPriority("/Users/demo/Downloads/photo (1).jpg", 200);
  assert.ok(sDocs.tier < sDl.tier, "Documents original should outrank Downloads copy");

  state.view = "space";
  state.spaceSubTab = "dup";
  state.dupMode = "similar";
  state.simData = {
    target_path: "~/Pictures",
    total_images_scanned: 12,
    total_groups: 2,
    total_reclaimable_human: "8.0 MB",
    groups: [
      {
        group_id: "g1",
        files: [
          { path: "/Users/demo/Downloads/shot_copy.jpg", name: "shot_copy.jpg", size_bytes: 2_000_000, size_human: "1.9 MB", width: 1200, height: 900, mtime: 300, is_recommended_keep: false, can_trash: true },
          { path: "/Users/demo/Pictures/shot_master.png", name: "shot_master.png", size_bytes: 5_000_000, size_human: "4.8 MB", width: 2400, height: 1800, mtime: 100, is_recommended_keep: true, can_trash: true },
        ],
      },
      {
        group_id: "g2",
        files: [
          { path: "/Users/demo/Downloads/trip_a.jpg", name: "trip_a.jpg", size_bytes: 1_500_000, size_human: "1.4 MB", width: 1000, height: 800, mtime: 200, is_recommended_keep: true, can_trash: true },
          { path: "/Users/demo/Desktop/trip_b.jpg", name: "trip_b.jpg", size_bytes: 1_200_000, size_human: "1.1 MB", width: 800, height: 600, mtime: 500, is_recommended_keep: false, can_trash: true },
        ],
      },
    ],
  };

  duplicates.renderDuplicateTab();

  // Keep Best Quality
  globalThis.document.getElementById("btn-sim-keep-best").click();
  assert.equal(state.simSelected.has("/Users/demo/Pictures/shot_master.png"), false);
  assert.equal(state.simSelected.has("/Users/demo/Downloads/shot_copy.jpg"), true);
  assert.equal(state.simSelected.has("/Users/demo/Downloads/trip_a.jpg"), false);
  assert.equal(state.simSelected.has("/Users/demo/Desktop/trip_b.jpg"), true);

  // Keep Newest
  globalThis.document.getElementById("btn-sim-keep-newest").click();
  assert.equal(state.simSelected.has("/Users/demo/Downloads/shot_copy.jpg"), false);
  assert.equal(state.simSelected.has("/Users/demo/Pictures/shot_master.png"), true);
  assert.equal(state.simSelected.has("/Users/demo/Desktop/trip_b.jpg"), false);
  assert.equal(state.simSelected.has("/Users/demo/Downloads/trip_a.jpg"), true);

  // Prefer Non-Downloads
  globalThis.document.getElementById("btn-sim-keep-non-downloads").click();
  assert.equal(state.simSelected.has("/Users/demo/Pictures/shot_master.png"), false);
  assert.equal(state.simSelected.has("/Users/demo/Desktop/trip_b.jpg"), false);
  assert.equal(state.simSelected.has("/Users/demo/Downloads/trip_a.jpg"), true);

  // Manual guard: attempting to check the last surviving photo in g1 MUST be blocked
  const lastSurvivorCb = globalThis.document
    .getElementById("view-container")
    .querySelectorAll(".sim-cb")
    .find((cb) => Number(cb.dataset.sg) === 0 && !cb.checked);
  assert.ok(lastSurvivorCb, "Expected one unchecked survivor in group 0");
  assert.equal(lastSurvivorCb.disabled, true, "Last survivor checkbox must be disabled");
  lastSurvivorCb.disabled = false;
  lastSurvivorCb.checked = true;
  lastSurvivorCb.dispatchEvent(new MockEvent("change", { bubbles: true }));
  assert.equal(lastSurvivorCb.checked, false, "Even forced change event must refuse checking last survivor");
});

// ---------------------------------------------------------------------------
// 3. Space Lens Path Helpers, Post-Trash Tree Mutation & LRU Cache
// ---------------------------------------------------------------------------
test("space helpers normalize paths, prune trashed subtrees, and invalidate cache", () => {
  resetState();
  assert.equal(space._normPosixPath("/Users/demo/Downloads/"), "/Users/demo/Downloads");
  assert.equal(space._isSelfOrUnderPath("/Users/demo/Downloads/a.zip", "/Users/demo/Downloads"), true);
  assert.equal(space._isSelfOrUnderPath("/Users/demo/Downloads2/a.zip", "/Users/demo/Downloads"), false);
  assert.equal(space.formatThresholdLabel(1024), "1 GB");

  state.spaceData = {
    real_path: "/Users/demo",
    total_size_bytes: 1000,
    total_size_human: "1000 B",
    top_entries: [
      {
        path: "/Users/demo/Downloads",
        name: "Downloads",
        size_bytes: 700,
        size_human: "700 B",
        percent: 70,
        can_trash: true,
        children: [
          { path: "/Users/demo/Downloads/iso.dmg", name: "iso.dmg", size_bytes: 500, size_human: "500 B", can_trash: true },
          { path: "/Users/demo/Downloads/keep.txt", name: "keep.txt", size_bytes: 200, size_human: "200 B", can_trash: true },
        ],
      },
      { path: "/Users/demo/Documents", name: "Documents", size_bytes: 300, size_human: "300 B", percent: 30, can_trash: false, children: [] },
    ],
    large_files: [
      { path: "/Users/demo/Downloads/iso.dmg", name: "iso.dmg", size_bytes: 500, can_trash: true },
    ],
  };
  state.spaceSelected.add("/Users/demo/Downloads");
  assert.equal(space.getSelectedSpaceItems().length, 1);

  state.spaceScanCache.set("/Users/demo::200", { ts: Date.now(), data: state.spaceData });
  space.mutateSpaceDataAfterTrash(state.spaceData, [
    { path: "/Users/demo/Downloads/iso.dmg", real_path: "/Users/demo/Downloads/iso.dmg", size_bytes: 500 },
  ]);
  assert.equal(state.spaceData.total_size_bytes, 500);
  assert.equal(state.spaceData.large_files.length, 0);
  const docsTop = state.spaceData.top_entries.find((e) => e.name === "Documents");
  const dlTop = state.spaceData.top_entries.find((e) => e.name === "Downloads");
  assert.equal(docsTop.size_bytes, 300);
  assert.equal(dlTop.size_bytes, 200);
  assert.equal(dlTop.children.length, 1);

  ui.invalidateAfterDataMutation({ invalidateSpace: true });
  assert.equal(state.spaceScanCache.size, 0, "Data mutation must clear spaceScanCache");
});

// ---------------------------------------------------------------------------
// 4. Overview Health Score & No-FDA Guard
// ---------------------------------------------------------------------------
test("computeHealthScore deducts dead proxy & low disk while honoring needs_fda", () => {
  resetState();
  const baseOverview = {
    disk: { free_bytes: 120 * 1024 ** 3, free_human: "120 GB", used_percent: 50 },
    trash: { size_bytes: 0, size_human: "0 B", needs_fda: true },
    network_summary: { is_dead_proxy: false },
  };
  const okScore = overview.computeHealthScore({ overview: baseOverview });
  assert.equal(okScore.score, 100);
  assert.ok(okScore.checks.some((c) => c.includes("未授权")));

  const badOverview = {
    disk: { free_bytes: 5 * 1024 ** 3, free_human: "5 GB", used_percent: 96 },
    trash: { size_bytes: 6 * 1024 ** 3, size_human: "6 GB", needs_fda: false },
    network_summary: { is_dead_proxy: true },
  };
  const badScore = overview.computeHealthScore({ overview: badOverview });
  assert.ok(badScore.score <= 46, `Expected severe deduction, got ${badScore.score}`);
  assert.ok(badScore.deductions.some((d) => d.key === "dead_proxy"));
});

// ---------------------------------------------------------------------------
// 5. Command Palette & Global Keyboard Flow
// ---------------------------------------------------------------------------
test("overlays handle ⌘K palette filtering and ↑/↓/x/⌘⌫/Escape keyboard flow", () => {
  resetState();
  const items = overlays.buildCommandPaletteItems();
  assert.ok(items.some((i) => i.id === "mod-ai-models"));
  assert.ok(items.some((i) => i.id === "mod-dev-artifacts"));
  assert.ok(items.some((i) => i.id === "act-export-config"));

  const aiItem = items.find((i) => i.id === "mod-ai-models");
  assert.ok(overlays.scoreCommandMatch("ollama", aiItem) > 0);
  assert.equal(overlays.scoreCommandMatch("zzzz_nonexistent", aiItem), 0);

  // ⌘K toggles palette open & Escape closes it
  const cmdkEv = { metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, key: "k", preventDefault() { this.p = true; } };
  overlays.handleGlobalKeydown(cmdkEv);
  assert.equal(state.cmdkOpen, true);
  assert.equal(cmdkEv.p, true);

  const escEv = { metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, key: "Escape", preventDefault() { this.p = true; } };
  overlays.handleGlobalKeydown(escEv);
  assert.equal(state.cmdkOpen, false);

  // ↑ / ↓ row navigation + x checkbox toggle + ⌘⌫ trash action
  const vc = globalThis.document.getElementById("view-container");
  let trashTriggered = 0;
  vc.innerHTML = `
    <div class="space-row" tabindex="-1" data-ql-path="/tmp/a.bin"><input type="checkbox" class="row-cb" /><span>A</span></div>
    <div class="space-row" tabindex="-1" data-ql-path="/tmp/b.bin"><input type="checkbox" class="row-cb" /><span>B</span></div>
    <button id="btn-trash-space-batch" disabled>Trash</button>
  `;
  const [row0, row1] = vc.querySelectorAll(".space-row");
  const cb1 = row1.querySelector(".row-cb");
  const trashBtn = vc.querySelector("#btn-trash-space-batch");
  cb1.addEventListener("change", () => {
    trashBtn.disabled = !cb1.checked;
  });
  trashBtn.onclick = () => {
    trashTriggered += 1;
  };

  overlays.handleGlobalKeydown({ metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, key: "ArrowDown", preventDefault() {} });
  assert.equal(globalThis.document.activeElement, row0);

  overlays.handleGlobalKeydown({ metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, key: "ArrowDown", preventDefault() {} });
  assert.equal(globalThis.document.activeElement, row1);

  overlays.handleGlobalKeydown({ metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, key: "x", preventDefault() {} });
  assert.equal(cb1.checked, true);
  assert.equal(trashBtn.disabled, false);

  overlays.handleGlobalKeydown({ metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, key: "Backspace", preventDefault() {} });
  assert.equal(trashTriggered, 1);

  // Typing inside <input> must NOT intercept plain 'x'
  const inputEl = new MockElement("input");
  globalThis.document.activeElement = inputEl;
  overlays.handleGlobalKeydown({ metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, key: "x", preventDefault() {} });
  assert.equal(cb1.checked, true);
});

// ---------------------------------------------------------------------------
// 6. UI Escaping & Network Port Filtering
// ---------------------------------------------------------------------------
test("ui escapeHtml neutralizes XSS and network filters active ports", () => {
  resetState();
  assert.equal(ui.escapeHtml(`<script>"a"&'b'</script>`), "&lt;script&gt;&quot;a&quot;&amp;&#39;b&#39;&lt;/script&gt;");
  assert.equal(ui.resolveEffectiveTheme("light"), "light");
  assert.equal(ui.resolveEffectiveTheme("system"), "light");

  const ports = [
    { port: 7890, address: "127.0.0.1:7890", process: "mihomo", bind_scope: "local", proxy_tag: "Clash" },
    { port: 5432, address: "*:5432", process: "postgres", bind_scope: "all", proxy_tag: "" },
  ];
  assert.equal(network.filterListeningPorts(ports, "7890").length, 1);
  assert.equal(network.filterListeningPorts(ports, "postgres").length, 1);
  assert.equal(network.filterListeningPorts(ports, "局域网").length, 1);
  assert.equal(network.filterListeningPorts(ports, "").length, 2);
});

// ---------------------------------------------------------------------------
// 7. External Volumes UI & v1.6 Read-Only Localization
// ---------------------------------------------------------------------------
test("space module renders external drives and i18n translates v1.6 read-only labels", () => {
  resetState();
  state.externalVolumes = [
    {
      name: "WorkSSD",
      path: "/Volumes/WorkSSD",
      total_bytes: 1000 * 1024 ** 3,
      total_human: "1000 GB",
      free_bytes: 400 * 1024 ** 3,
      free_human: "400 GB",
      used_bytes: 600 * 1024 ** 3,
      used_human: "600 GB",
      writable: true,
    },
  ];
  state.externalVolumesLoaded = true;

  assert.ok(space.formatSpaceIdleTargetLabel("/Volumes/WorkSSD").includes("WorkSSD"));
  const stripHtml = space.renderSpaceIdleTargetStripHtml("/Volumes/WorkSSD");
  assert.ok(stripHtml.includes("WorkSSD"));
  assert.ok(stripHtml.includes('data-idle-space-target="/Volumes/WorkSSD"'));

  const menuHtml = space.renderSpaceDirMenuHtml("/Volumes/WorkSSD");
  assert.ok(menuHtml.includes("外接磁盘"));
  assert.ok(menuHtml.includes("WorkSSD"));
  assert.ok(menuHtml.includes("600 GB / 1000 GB"));

  state.prefs.language = "en";
  assert.ok(space.renderSpaceDirMenuHtml("~").includes("External Drives"));
  assert.equal(i18n.localizeDynamicText("容器与虚拟机磁盘"), "Container & VM Disks");
  assert.equal(i18n.localizeDynamicText("Xcode 模拟器运行时"), "Xcode Simulator Runtimes");

  // Full English rendering across Space Lens, Large Files, Exact Duplicates & Similar Photos
  state.view = "space";
  state.spaceSubTab = "lens";
  state.spacePath = "~";
  state.spaceData = {
    real_path: "/Users/demo",
    total_size_bytes: 5000,
    total_size_human: "5000 B",
    skipped_permission_count: 1,
    breadcrumbs: [{ name: "~", path: "/Users/demo" }],
    top_entries: [
      { path: "/Users/demo/Projects", name: "Projects", size_bytes: 5000, size_human: "5000 B", percent: 100, is_dir: true, can_trash: true, children: [] },
    ],
    large_files: [
      { path: "/Users/demo/Projects/a.dmg", name: "a.dmg", size_bytes: 2500, size_human: "2500 B", can_trash: true, mtime: 1700000000, mtime_iso: "2026-10-01T00:00:00Z" },
    ],
    file_type_breakdown: [],
  };
  space.renderSpaceLensTab();
  const lensHtml = globalThis.document.getElementById("view-container").innerHTML;
  assert.ok(lensHtml.includes("Folder actual size:"));
  assert.ok(!lensHtml.includes("当前文件夹实际占用"));

  space.renderSpaceLargeFilesTab();
  const largeHtml = globalThis.document.getElementById("view-container").innerHTML;
  assert.ok(largeHtml.includes("← Back to Space Lens"));
  assert.ok(!largeHtml.includes("磁盘镜像") && !largeHtml.includes("当前文件夹下未发现"));

  state.dupMode = "exact";
  state.dupData = {
    target_path: "/Users/demo/Downloads",
    total_groups: 1,
    total_wasted_human: "100 B",
    funnel: { total_files_scanned: 2, stage1_size_candidates: 2, stage2_partial_hash_candidates: 2, stage3_exact_duplicate_files: 2 },
    groups: [
      {
        group_id: "dg1",
        has_different_names: false,
        size_bytes: 100,
        size_human: "100 B",
        wasted_human: "100 B",
        is_image: false,
        files: [
          { path: "/Users/demo/Downloads/a.bin", name: "a.bin", can_trash: true, mtime_iso: "2026-10-01T00:00:00Z" },
          { path: "/Users/demo/Downloads/a_copy.bin", name: "a_copy.bin", can_trash: true, mtime_iso: "2026-10-02T00:00:00Z" },
        ],
      },
    ],
  };
  state.dupExpanded.add("dg1");
  duplicates.renderDuplicateTab();
  const dupHtml = globalThis.document.getElementById("view-container").innerHTML;
  assert.ok(dupHtml.includes("2 identical files") && dupHtml.includes("Same Name"));
  assert.ok(!dupHtml.includes("同名副本") && !dupHtml.includes("展开核对"));

  state.dupMode = "similar";
  state.simData = {
    target_path: "/Users/demo/Pictures",
    total_images_scanned: 2,
    total_groups: 1,
    total_reclaimable_human: "100 B",
    groups: [
      {
        group_id: "sg1",
        reclaimable_human: "100 B",
        files: [
          { path: "/Users/demo/Pictures/1.jpg", name: "1.jpg", resolution: "4000x3000", format_label: "JPG", size_human: "200 B", size_bytes: 200, is_recommended_keep: true, can_trash: true },
          { path: "/Users/demo/Pictures/2.jpg", name: "2.jpg", resolution: "1000x750", format_label: "JPG", size_human: "100 B", size_bytes: 100, is_recommended_keep: false, can_trash: true },
        ],
      },
    ],
  };
  duplicates.renderDuplicateTab();
  const simHtml = globalThis.document.getElementById("view-container").innerHTML;
  assert.ok(simHtml.includes("Similar Photos (2)") && simHtml.includes("Best quality marked green"));
  assert.ok(!simHtml.includes("画质最佳项") && !simHtml.includes("保留此张"));
});

test("8. v1.7.0 app install sources, brew uninstall banner, and history modal localization", async () => {
  state.lang = "en";
  state.appsFilter = "all";
  state.appsSearch = "";
  const fakeApps = [
    {
      id: "app-raycast",
      name: "Raycast",
      display_name: "Raycast",
      app_path: "/Applications/Raycast.app",
      bundle_id: "com.raycast.macos",
      version: "1.80.0",
      app_size_bytes: 100 * 1024 * 1024,
      app_size_human: "100.0 MB",
      associated_size_human: "20.0 MB",
      total_size_bytes: 120 * 1024 * 1024,
      total_size_human: "120.0 MB",
      associated_items: [],
      is_running: false,
      is_protected: false,
      is_unused_90d: false,
      is_intel_only: false,
      install_source: "homebrew_cask",
      install_source_label: "Homebrew Cask",
      brew_cask_token: "raycast",
      brew_uninstall_command: "brew uninstall --cask raycast",
    },
    {
      id: "app-xcode",
      name: "Xcode",
      display_name: "Xcode",
      app_path: "/Applications/Xcode.app",
      bundle_id: "com.apple.dt.Xcode",
      version: "16.0",
      app_size_bytes: 1024 * 1024 * 1024,
      app_size_human: "1.00 GB",
      associated_size_human: "0 B",
      total_size_bytes: 1024 * 1024 * 1024,
      total_size_human: "1.00 GB",
      associated_items: [],
      is_running: false,
      is_protected: false,
      is_unused_90d: false,
      is_intel_only: false,
      install_source: "app_store",
      install_source_label: "App Store",
      brew_cask_token: "",
      brew_uninstall_command: "",
    },
  ];
  state.appsData = { items: fakeApps, apps_count: 2, total_size_human: "1.12 GB" };
  apps.renderUninstallTab();
  const listHtml = globalThis.document.getElementById("app-list-slot").innerHTML;
  assert.ok(listHtml.includes("Homebrew Cask"));
  assert.ok(listHtml.includes("App Store"));

  apps.openAppUninstallModal(fakeApps[0]);
  const modalHtml = globalThis.document.getElementById("modal-body").innerHTML;
  assert.ok(modalHtml.includes("brew uninstall --cask raycast"));
  assert.ok(modalHtml.includes("btn-modal-copy-brew-uninstall"));

  globalThis.window.KlearAPI.getHistory = async () => ({
    items: [
      {
        receipt_id: "hist-1",
        timestamp: "2026-12-15T12:00:00+08:00",
        scope: "ai_model_cleanup",
        trashed_count: 1,
        reclaimed_bytes: 2400000000,
        reclaimed_human: "2.40 GB",
        items: [
          {
            name: "model.gguf",
            original_path: "/Volumes/WorkSSD/LLM/model.gguf",
            size_human: "2.40 GB",
            restore_available: false,
            needs_fda: false,
          },
        ],
      },
    ],
  });
  await actions.openHistoryModal();
  const histHtml = globalThis.document.getElementById("history-list-slot").innerHTML;
  assert.ok(histHtml.includes("AI Models Cleaner"));
  assert.ok(histHtml.includes("External Trash (Finder)"));
  assert.ok(histHtml.includes("1 items · 2.40 GB"));
  assert.ok(!histHtml.includes("外接盘废纸篓"));
});

test("9. v1.7.1 modal class isolation, shortcut guards, and English i18n parity", async () => {
  state.lang = "en";
  state.chatModalOpen = false;
  state.devModalOpen = false;
  state.aiModelsModalOpen = false;
  state.devArtifactsData = { target_path: "~", items: [], total_bytes: 0, total_human: "0 B" };
  state.aiModelsData = { items: [], total_bytes: 0, total_human: "0 B", by_provider: {} };

  const card = globalThis.document.getElementById("modal-card");
  devArtifacts.openDevArtifactsModal();
  assert.equal(state.chatModalOpen, false);
  assert.equal(state.devModalOpen, true);
  assert.ok(card.classList.contains("modal-dev-artifacts"));
  assert.ok(!card.classList.contains("modal-chat"));

  aiModels.openAIModelsModal();
  assert.equal(state.chatModalOpen, false);
  assert.equal(state.aiModelsModalOpen, true);
  assert.ok(card.classList.contains("modal-ai-models"));
  assert.ok(!card.classList.contains("modal-chat"));

  let prefsOpened = 0;
  let refreshed = 0;
  const { appHooks } = await import(pathToFileURL(path.join(modDir, "state.js")).href);
  appHooks.openPreferencesModal = () => { prefsOpened += 1; };
  appHooks.refreshCurrentView = () => { refreshed += 1; };

  // Non-prefs modal open: Cmd+, and Cmd+R must not trigger
  overlays.handleGlobalKeydown({ key: ",", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, preventDefault() {} });
  overlays.handleGlobalKeydown({ key: "r", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, preventDefault() {} });
  assert.equal(prefsOpened, 0);
  assert.equal(refreshed, 0);

  // Preferences modal uses modal-prefs and toggles closed cleanly
  actions.openPreferencesModal();
  assert.ok(card.classList.contains("modal-prefs"));
  const prefHtml = globalThis.document.getElementById("modal-body").innerHTML;
  assert.ok(!prefHtml.includes("语言") && !prefHtml.includes("检查更新"));
  ui.closeModal();

  // Overview greeting punctuation and English widgets
  state.prefs = { ...(state.prefs || {}), display_name: "Tao" };
  state.overview = {
    app_version: "1.7.1",
    full_disk_access: true,
    disk: { total_human: "500 GB", used_human: "200 GB", free_human: "300 GB", used_percent: 40 },
    memory: { pressure_label: "正常", pressure_level: "normal", pressure_load_percent: 25, available_human: "12 GB", used_human: "8 GB" },
    cpu: { usage_percent: 12 },
    cleanup_stats: { recent_reclaimed_human: "1.20 GB" },
    network_summary: {
      is_dead_proxy: false,
      mode_summary: "系统代理已关闭",
      detected_clients_names: ["Clash Verge", "Tailscale"],
      dns_servers: ["1.1.1.1"],
      system_proxy_enabled: false,
      listening_ports_count: 0,
    },
  };
  overview.renderOverview();
  const ovHtml = globalThis.document.getElementById("view-container").innerHTML;
  assert.ok(!ovHtml.includes("，") && ovHtml.includes(", Tao"));

  // Chat cleaner modal, Launch Agents, and Network Doctor render zero Chinese in English mode
  state.chatAppsData = { apps: [], total_bytes: 0, total_human: "0 B" };
  cleanup.openChatCleanerModal();
  assert.ok(card.classList.contains("modal-chat"));
  const chatHtml = globalThis.document.getElementById("modal-body").innerHTML;
  assert.ok(!/[\u4e00-\u9fff]/.test(chatHtml), `Unexpected Chinese in Chat modal: ${chatHtml}`);
  ui.closeModal();

  state.appsSubTab = "launch_agents";
  state.launchAgentsData = { items: [], count: 0 };
  apps.renderLaunchAgentsTab();
  const laHtml = globalThis.document.getElementById("view-container").innerHTML;
  assert.ok(!/[\u4e00-\u9fff]/.test(laHtml), `Unexpected Chinese in Launch Agents: ${laHtml}`);

  state.netData = {
    status: "ok",
    interfaces: [],
    dns_servers: ["1.1.1.1"],
    proxy_tools: [],
    listening_ports: [],
    summary_lines: [],
  };
  network.renderNetworkView();
  const netHtml = globalThis.document.getElementById("view-container").innerHTML;
  assert.ok(!/[\u4e00-\u9fff]/.test(netHtml), `Unexpected Chinese in Network view: ${netHtml}`);
});

test("10. v1.8.0 TCC notices, Dry-Run export, upgraded update card, and modal live progress", async () => {
  state.lang = "en";
  state.view = "cleanup";
  state.cleanupData = {
    total_reclaimable_bytes: 4096,
    total_reclaimable_human: "4.0 KB",
    categories: [{ key: "dev_ai_cache", label: "开发与 AI 工具缓存", count: 1, size_bytes: 4096, size_human: "4.0 KB" }],
    items: [
      {
        id: "cursor-gpu",
        category: "dev_ai_cache",
        category_label: "开发与 AI 工具缓存",
        name: "Cursor 技术缓存 (GPUCache)",
        path: "/Users/demo/Library/Application Support/Cursor/GPUCache",
        size_bytes: 4096,
        size_human: "4.0 KB",
        what_is_it: "Cursor 界面渲染、脚本编译或扩展安装包缓存（绝不触碰设置、登录态、工作区与笔记库）。",
        risk_level: "low",
        after_delete: "账号登录、插件、设置与本地项目完全保留，下次启动应用时按需重建技术缓存。",
        default_checked: true,
        is_blocked: false,
        is_system_resident: false,
      },
    ],
    read_only_notices: [],
    tcc_restricted_dirs: [
      { label: "Apple 邮件库 (Mail)", path: "/Users/demo/Library/Mail", display_path: "~/Library/Mail" },
      { label: "信息 (Messages) 附件库", path: "/Users/demo/Library/Messages", display_path: "~/Library/Messages" },
    ],
    needs_fda: true,
  };
  cleanup.renderCleanupView();
  const cleanHtml = globalThis.document.getElementById("view-container").innerHTML;
  const cleanListHtml = globalThis.document.getElementById("cleanup-list-slot").innerHTML;
  assert.ok(cleanHtml.includes("cleanup-tcc-banner"));
  assert.ok(cleanHtml.includes("~/Library/Mail") && cleanHtml.includes("Grant FDA"));
  assert.ok(cleanListHtml.includes("Cursor Technical Cache (GPUCache)"));
  assert.ok(!/[\u4e00-\u9fff]/.test(cleanHtml), `Unexpected Chinese in Cleanup EN view: ${cleanHtml}`);
  assert.ok(!/[\u4e00-\u9fff]/.test(cleanListHtml), `Unexpected Chinese in Cleanup EN rows: ${cleanListHtml}`);

  // Space Lens renders TCC banner even when skipped_permission_count === 2 (< 5)
  state.view = "space";
  state.spacePath = "/Users/demo/Library";
  state.spaceData = {
    current_path: "/Users/demo/Library",
    real_path: "/Users/demo/Library",
    parent_path: "/Users/demo",
    breadcrumbs: [{ name: "~", path: "/Users/demo" }, { name: "Library", path: "/Users/demo/Library" }],
    total_size_bytes: 1024 * 1024,
    total_size_human: "1.0 MB",
    top_entries: [],
    large_files: [],
    skipped_permission_count: 2,
    skipped_symlink_count: 0,
    file_type_breakdown: [],
    tcc_restricted_dirs: [
      { label: "Safari 浏览器受保护数据", path: "/Users/demo/Library/Safari", display_path: "~/Library/Safari" },
    ],
  };
  space.renderSpaceLensTab();
  const spaceHtml = globalThis.document.getElementById("view-container").innerHTML;
  assert.ok(spaceHtml.includes("space-tcc-banner"));
  assert.ok(spaceHtml.includes("~/Library/Safari") && spaceHtml.includes("does not mean 0 B"));
  assert.ok(!/[\u4e00-\u9fff]/.test(spaceHtml), `Unexpected Chinese in Space EN view: ${spaceHtml}`);

  // Dry-Run Trash Plan review & export for >20 items
  let exportedFile = null;
  globalThis.window.KlearAPI.saveExportFile = async (fname, content) => {
    exportedFile = { fname, content };
    return { ok: true, cancelled: false, path: `/tmp/${fname}` };
  };
  const manyItems = Array.from({ length: 25 }, (_, i) => ({
    name: `cache-${i + 1}`,
    path: `/Users/demo/Library/Caches/item-${i + 1}`,
    size_bytes: 1024 * (i + 1),
  }));
  actions.confirmTrashItems(manyItems, async () => {});
  const dryBody = globalThis.document.getElementById("modal-body").innerHTML;
  assert.ok(dryBody.includes("btn-dryrun-copy") && dryBody.includes("btn-dryrun-export") && dryBody.includes("btn-dryrun-expand"));
  globalThis.document.getElementById("btn-dryrun-export").click();
  await new Promise((r) => _origSetTimeout(r, 15));
  assert.ok(exportedFile && exportedFile.fname.endsWith(".txt"));
  assert.ok(exportedFile.content.includes("/Users/demo/Library/Caches/item-25"));
  ui.closeModal();

  // Upgraded Update Panel in Preferences
  globalThis.window.KlearAPI.checkUpdate = async () => ({
    checked: true,
    current_version: "1.8.0",
    latest_version: "1.9.0",
    has_update: true,
    release_url: "https://github.com/dluci8441-a11y/Klear/releases/tag/v1.9.0",
    published_at: "2026-12-30T10:00:00Z",
    arch: "arm64",
    dmg_url: "https://github.com/dluci8441-a11y/Klear/releases/download/v1.9.0/Klear-v1.9.0-arm64.dmg",
    dmg_filename: "Klear-v1.9.0-arm64.dmg",
    release_notes: "- Improved scan speed\n- New TCC banner",
    brew_upgrade_command: "brew upgrade --cask klear",
    error: null,
  });
  actions.openPreferencesModal();
  globalThis.document.getElementById("btn-check-update").click();
  await new Promise((r) => _origSetTimeout(r, 20));
  const updHtml = globalThis.document.getElementById("pref-update-status").innerHTML;
  assert.ok(updHtml.includes("pref-update-card") && updHtml.includes("Download Apple Silicon (.dmg)"));
  assert.ok(updHtml.includes("btn-copy-brew-upgrade") && updHtml.includes("Improved scan speed"));
  ui.closeModal();

  // Dev Artifacts & AI Models live modal progress polling
  let devResolve;
  let aiResolve;
  globalThis.window.KlearAPI.getScanProgress = async (scanId) => ({
    scan_id: scanId,
    phase: scanId.startsWith("dev_") ? "正在检索工程构建产物" : "正在识别本地 AI 模型目录",
    current_item: scanId.startsWith("dev_") ? "/Users/demo/Projects/web" : "HuggingFace / MLX",
    files_scanned: 7,
    bytes_scanned: 2048,
    bytes_human: "2.0 KB",
    done: false,
    found: true,
  });
  globalThis.window.KlearAPI.scanDevArtifacts = () => new Promise((r) => { devResolve = r; });
  globalThis.window.KlearAPI.scanAIModels = () => new Promise((r) => { aiResolve = r; });

  state.devArtifactsData = null;
  devArtifacts.openDevArtifactsModal();
  await new Promise((r) => _origSetTimeout(r, 25));
  const devLiveText = globalThis.document.getElementById("dev-scan-live-status").textContent;
  assert.ok(devLiveText.includes("Scanning developer artifacts") && devLiveText.includes("7 found"), `Unexpected devLiveText: ${JSON.stringify(devLiveText)}`);
  devResolve({ target_path: "~", items: [], total_reclaimable_bytes: 0, total_reclaimable_human: "0 B" });
  await new Promise((r) => _origSetTimeout(r, 15));
  ui.closeModal();

  state.aiModelsData = null;
  aiModels.openAIModelsModal();
  await new Promise((r) => _origSetTimeout(r, 25));
  const aiLiveText = globalThis.document.getElementById("ai-scan-live-status").textContent;
  assert.ok(aiLiveText.includes("Scanning local AI model folders") && aiLiveText.includes("7 found"));
  aiResolve({ items: [], total_bytes: 0, total_human: "0 B", trashable_bytes: 0, trashable_human: "0 B", cli_managed_bytes: 0, cli_managed_human: "0 B" });
  await new Promise((r) => _origSetTimeout(r, 15));
  ui.closeModal();
});
