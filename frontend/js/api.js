/* Local API client & PyWebView native bridge helpers for Klear. */
window.KlearAPI = {
  _sessionToken: "",
  _hydratingPromise: null,
  scrubBootUrlParams() {
    try {
      const params = new URLSearchParams(window.location.search || "");
      let changed = false;
      for (const key of ["boot_nonce", "boot_token"]) {
        if (params.has(key)) {
          params.delete(key);
          changed = true;
        }
      }
      if (changed) {
        const cleanQs = params.toString();
        const nextUrl = `${window.location.pathname}${cleanQs ? "?" + cleanQs : ""}${window.location.hash || ""}`;
        window.history.replaceState({}, "", nextUrl);
      }
    } catch {}
  },
  getSessionToken() {
    this.scrubBootUrlParams();
    if (this._sessionToken) return this._sessionToken;
    try {
      const saved = sessionStorage.getItem("klear_token");
      if (saved) {
        this._sessionToken = saved;
        return saved;
      }
    } catch {}
    return "";
  },
  async hydrateTokenFromDesktop() {
    this.scrubBootUrlParams();
    if (this._sessionToken) return this._sessionToken;
    try {
      if (window.pywebview?.api?.get_session_token) {
        const tok = await window.pywebview.api.get_session_token();
        if (tok) {
          this._sessionToken = String(tok);
          try {
            sessionStorage.setItem("klear_token", this._sessionToken);
          } catch {}
          return this._sessionToken;
        }
      }
    } catch {}
    try {
      const saved = sessionStorage.getItem("klear_token");
      if (saved) {
        this._sessionToken = saved;
        return saved;
      }
    } catch {}
    if (!this._hydratingPromise) {
      this._hydratingPromise = fetch("/api/auth/session", { credentials: "same-origin" })
        .then((r) => (r.ok ? r.json() : null))
        .then((data) => {
          if (data && data.token) {
            this._sessionToken = String(data.token);
            try {
              sessionStorage.setItem("klear_token", this._sessionToken);
            } catch {}
          }
          return this._sessionToken;
        })
        .catch(() => "")
        .finally(() => {
          this._hydratingPromise = null;
        });
    }
    return await this._hydratingPromise;
  },
  async request(url, options = {}) {
    await this.hydrateTokenFromDesktop();
    const token = this.getSessionToken();
    const extraHeaders = token ? { "X-Klear-Token": token } : {};
    const isEn = () => document.documentElement.getAttribute("data-lang") === "en";
    let resp;
    try {
      resp = await fetch(url, {
        headers: { "Content-Type": "application/json", ...extraHeaders, ...(options.headers || {}) },
        ...options,
      });
    } catch (err) {
      if (err && err.name === "AbortError") {
        const abortErr = new Error(isEn() ? "Scan stopped" : "已停止当前扫描");
        abortErr.isAbort = true;
        throw abortErr;
      }
      throw new Error(
        isEn()
          ? "Local service connection interrupted. Please refresh or reopen Klear."
          : "本地服务连接中断，请刷新页面或重新打开应用"
      );
    }
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      if (resp.status === 409) {
        const cancelErr = new Error(data.detail || (isEn() ? "Scan stopped" : "已停止当前扫描"));
        cancelErr.isAbort = true;
        throw cancelErr;
      }
      if (resp.status >= 500) {
        throw new Error(
          data.detail ||
            (isEn()
              ? "Local action could not be completed. Check permissions and retry."
              : "本机操作暂时未能完成，请检查权限或稍后重试")
        );
      }
      throw new Error(data.detail || data.message || (isEn() ? "Action failed. Please try again." : "操作未能完成，请重试"));
    }
    return data;
  },

  isDesktop() {
    return Boolean(
      (window.pywebview && window.pywebview.api) ||
        window.location.search.includes("desktop=1")
    );
  },

  async selectFolder(initialDir = "~") {
    if (window.pywebview && window.pywebview.api && typeof window.pywebview.api.select_folder === "function") {
      try {
        return await window.pywebview.api.select_folder(initialDir);
      } catch (_err) {
        return null;
      }
    }
    return null;
  },

  async openFdaSettings() {
    if (window.pywebview && window.pywebview.api && typeof window.pywebview.api.open_fda_settings === "function") {
      try {
        const opened = await window.pywebview.api.open_fda_settings();
        if (opened) {
          return { success: true };
        }
      } catch (_err) {
        // Fall through to HTTP endpoint fallback
      }
    }
    return this.request("/api/actions/open-fda-settings", { method: "POST" });
  },

  setWindowTheme(theme) {
    if (window.pywebview && window.pywebview.api && typeof window.pywebview.api.set_window_theme === "function") {
      try {
        window.pywebview.api.set_window_theme(theme);
      } catch (_err) {
        // Ignore bridge call error outside desktop shell
      }
    }
  },

  setWindowLanguage(lang) {
    if (window.pywebview && window.pywebview.api && typeof window.pywebview.api.set_window_language === "function") {
      try {
        window.pywebview.api.set_window_language(lang);
      } catch (_err) {
        // Ignore bridge call error outside desktop shell
      }
    }
  },

  async performTitlebarDoubleClick() {
    if (
      window.pywebview &&
      window.pywebview.api &&
      typeof window.pywebview.api.perform_titlebar_double_click === "function"
    ) {
      try {
        return await window.pywebview.api.perform_titlebar_double_click();
      } catch (_err) {
        return false;
      }
    }
    return false;
  },

  async consumeDroppedPaths() {
    if (
      window.pywebview &&
      window.pywebview.api &&
      typeof window.pywebview.api.consume_dropped_paths === "function"
    ) {
      try {
        return await window.pywebview.api.consume_dropped_paths();
      } catch (_err) {
        return null;
      }
    }
    return null;
  },

  async saveExportFile(filename, content, mimeType = "text/plain;charset=utf-8") {
    if (
      window.pywebview &&
      window.pywebview.api &&
      typeof window.pywebview.api.save_export_file === "function"
    ) {
      try {
        return await window.pywebview.api.save_export_file(String(filename || "klear-export.txt"), String(content || ""));
      } catch (err) {
        return { ok: false, cancelled: false, error: (err && err.message) || "Save failed" };
      }
    }
    try {
      const blob = new Blob([String(content || "")], { type: mimeType });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename || "klear-export.txt";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      return { ok: true, cancelled: false, path: filename || "" };
    } catch (err) {
      return { ok: false, cancelled: false, error: (err && err.message) || "Download failed" };
    }
  },

  thumbnailUrl(path) {
    return `/api/preview/thumbnail?path=${encodeURIComponent(path)}`;
  },

  getOverview(signal) {
    return this.request("/api/overview", { signal });
  },
  getAvailableEmblems() {
    return this.request("/api/ui/emblems").catch(() => ({ available: [] }));
  },
  getHardwareInfo(signal, refresh = false) {
    return this.request(`/api/system/hardware${refresh ? "?refresh=true" : ""}`, { signal });
  },
  checkUpdate(signal) {
    return this.request("/api/system/check-update", { signal });
  },
  openReleasePage(url = "") {
    return this.request("/api/actions/open-release-page", {
      method: "POST",
      body: JSON.stringify({ url: url || "" }),
    });
  },
  scanCleanup(signal, scanId = null) {
    return this.request(`/api/scan/cleanup${scanId ? `?scan_id=${encodeURIComponent(scanId)}` : ""}`, { signal });
  },
  scanChatApps(signal, scanId = null) {
    return this.request(`/api/scan/chat-apps${scanId ? `?scan_id=${encodeURIComponent(scanId)}` : ""}`, { signal });
  },
  scanDevArtifacts(path = "~", minAgeDays = 0, signal, scanId = null) {
    const params = new URLSearchParams();
    if (path) params.set("path", path);
    params.set("min_age_days", String(Math.max(0, Number(minAgeDays) || 0)));
    if (scanId) params.set("scan_id", scanId);
    return this.request(`/api/scan/dev-artifacts?${params.toString()}`, { signal });
  },
  scanAIModels(signal, scanId = null) {
    return this.request(`/api/scan/ai-models${scanId ? `?scan_id=${encodeURIComponent(scanId)}` : ""}`, { signal });
  },
  scanSpace(path, minLargeMb = 200, signal, scanId = null) {
    const params = new URLSearchParams();
    if (path) params.set("path", path);
    params.set("min_large_mb", String(minLargeMb));
    if (scanId) params.set("scan_id", scanId);
    return this.request(`/api/scan/space?${params.toString()}`, { signal });
  },
  scanDuplicates(path, minSizeKb = 1024, signal, scanId = null) {
    return this.request(`/api/scan/duplicates${scanId ? `?scan_id=${encodeURIComponent(scanId)}` : ""}`, {
      method: "POST",
      body: JSON.stringify({ path, min_size_kb: minSizeKb }),
      signal,
    });
  },
  scanSimilarImages(path, sensitivity = "strict", minSizeKb = 10, signal, scanId = null) {
    return this.request(`/api/scan/similar-images${scanId ? `?scan_id=${encodeURIComponent(scanId)}` : ""}`, {
      method: "POST",
      body: JSON.stringify({ path, sensitivity, min_size_kb: minSizeKb }),
      signal,
    });
  },
  getSpaceTrends(signal) {
    return this.request("/api/space/trends", { signal });
  },
  cancelScan(scanId = null) {
    return this.request(`/api/scan/cancel${scanId ? `?scan_id=${encodeURIComponent(scanId)}` : ""}`, {
      method: "POST",
    }).catch(() => ({ success: false }));
  },
  getScanProgress(scanId, signal) {
    return this.request(`/api/scan/progress?scan_id=${encodeURIComponent(scanId)}`, { signal }).catch(() => null);
  },
  scanLeftovers(signal, scanId = null) {
    return this.request(`/api/scan/leftovers${scanId ? `?scan_id=${encodeURIComponent(scanId)}` : ""}`, { signal });
  },
  scanApps(signal, scanId = null) {
    return this.request(`/api/scan/apps${scanId ? `?scan_id=${encodeURIComponent(scanId)}` : ""}`, { signal });
  },
  scanLaunchAgents(signal, scanId = null) {
    return this.request(`/api/scan/launch-agents${scanId ? `?scan_id=${encodeURIComponent(scanId)}` : ""}`, { signal });
  },
  toggleLaunchAgent(plistPath, action) {
    return this.request("/api/launch-agents/toggle", {
      method: "POST",
      body: JSON.stringify({ plist_path: plistPath, action }),
    });
  },
  appIconUrl(appPath) {
    return `/api/preview/app-icon?path=${encodeURIComponent(appPath)}`;
  },
  getLocalSnapshots(signal) {
    return this.request("/api/space/snapshots", { signal });
  },
  thinLocalSnapshots() {
    return this.request("/api/space/snapshots/thin", { method: "POST" });
  },
  trashPaths(paths, scope, duplicateGroups = null) {
    const payload = { paths, scope };
    if (duplicateGroups) payload.duplicate_groups = duplicateGroups;
    return this.request("/api/actions/trash", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },
  restoreItem(receiptId, itemId = null, itemIndex = null, trashPath = null, originalPath = null) {
    return this.request("/api/actions/restore", {
      method: "POST",
      body: JSON.stringify({
        receipt_id: receiptId,
        item_id: itemId,
        item_index: itemIndex,
        trash_path: trashPath,
        original_path: originalPath,
      }),
    });
  },
  revealPath(path) {
    return this.request("/api/actions/reveal", {
      method: "POST",
      body: JSON.stringify({ path }),
    });
  },
  openTrash() {
    return this.request("/api/actions/open-trash", { method: "POST" });
  },
  quickLook(path) {
    return this.request("/api/actions/quicklook", {
      method: "POST",
      body: JSON.stringify({ path }),
    });
  },
  inspectTrash() {
    return this.request("/api/trash/inspect");
  },
  getPreferences() {
    return this.request("/api/preferences");
  },
  savePreferences(prefs) {
    return this.request("/api/preferences", {
      method: "PUT",
      body: JSON.stringify(prefs),
    });
  },
  exportConfig() {
    return this.request("/api/config/export");
  },
  importConfig(payload) {
    return this.request("/api/config/import", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },
  exportDiagnosticReport(format = "markdown") {
    return this.request(`/api/report/export?format=${encodeURIComponent(format || "markdown")}`);
  },
  quitApp(bundleId = null, appName = null) {
    return this.request("/api/actions/quit-app", {
      method: "POST",
      body: JSON.stringify({ bundle_id: bundleId, app_name: appName }),
    });
  },
  getExclusions() {
    return this.request("/api/exclusions");
  },
  addExclusion(path, note = "") {
    return this.request("/api/exclusions", {
      method: "POST",
      body: JSON.stringify({ path, note }),
    });
  },
  deleteExclusion(path) {
    return this.request(`/api/exclusions?path=${encodeURIComponent(path)}`, {
      method: "DELETE",
    });
  },
  getHistory() {
    return this.request("/api/history");
  },
  getNetworkStatus() {
    return this.request("/api/network/status");
  },
  checkSystemTime() {
    return this.request("/api/network/time-check");
  },
  syncSystemTime() {
    return this.request("/api/network/sync-time", { method: "POST" });
  },
  fixDeadProxy() {
    return this.request("/api/network/fix-dead-proxy", { method: "POST" });
  },
  fixBypass() {
    return this.request("/api/network/fix-bypass", { method: "POST" });
  },
  flushDns() {
    return this.request("/api/network/flush-dns", { method: "POST" });
  },
  runDiagnostics() {
    return this.request("/api/network/diagnose", { method: "POST" });
  },
  probeDomain(domain, signal) {
    return this.request("/api/network/probe-domain", {
      method: "POST",
      body: JSON.stringify({ domain }),
      signal,
    });
  },
  getExternalVolumes() {
    return this.request("/api/space/volumes");
  },
};
