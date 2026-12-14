/* Network & Proxy Diagnostics, Port Inspector, System Clock Check, and Domain Probe. */
import { api, icons, state, runtime, normSearch } from "./state.js";
import {
  escapeHtml,
  copyPlainText,
  showToast,
  formatFriendlyTime,
  bindDebouncedSearch,
  handleGracefulQuit,
  renderEmblemHtml,
  bindEmblemFallbacks,
  renderSkeletonCards,
  enhanceSearchClearButton,
} from "./ui.js";
import { tr, localizeDynamicText } from "./i18n.js";
import { revealByPath } from "./actions.js";

export async function loadNetworkView() {
  const epoch = state.viewEpoch;
  const actions = document.getElementById("topbar-actions");
  actions.innerHTML = `<button class="btn" id="btn-net-refresh" disabled><span class="btn-spinner"></span> 刷新中...</button>`;

  renderSkeletonCards(document.getElementById("view-container"), {
    title: "正在检测网络与代理环境…",
    subtitle: "检查代理保护锁、虚拟网卡状态、系统时钟偏差与本地端口监听",
    count: 3,
    variant: "network",
  });
  try {
    const [netSnap, timeSnap] = await Promise.all([
      api.getNetworkStatus(),
      api.checkSystemTime(),
    ]);
    if (epoch !== state.viewEpoch || state.view !== "network") return;
    state.networkData = netSnap;
    state.timeData = timeSnap;
    renderNetworkView();
  } catch (err) {
    if (epoch !== state.viewEpoch || state.view !== "network") return;
    document.getElementById("view-container").innerHTML = `<div class="banner banner-danger">${escapeHtml(err.message)}</div>`;
  } finally {
    if (epoch === state.viewEpoch && state.view === "network") {
      actions.innerHTML = `<button class="btn" id="btn-net-refresh">${icons.refresh} 刷新状态</button>`;
      document.getElementById("btn-net-refresh").onclick = loadNetworkView;
    }
  }
}

export function filterListeningPorts(ports, query) {
  const list = Array.isArray(ports) ? ports : [];
  const q = normSearch(query).trim();
  if (!q) return list;
  return list.filter((p) => {
    const hay = normSearch([
      p.port != null ? String(p.port) : "",
      p.address || "",
      p.process || "",
      p.pid != null ? String(p.pid) : "",
      p.proxy_tag || "",
      p.bind_scope === "all" ? "局域网 all" : "仅本机 local",
      p.bundle_path || "",
      p.exe_path || "",
    ].join(" "));
    return hay.includes(q);
  });
}

export function renderNetworkPortsListHtml(filteredPorts) {
  if (!filteredPorts.length) {
    return `<div class="muted" style="padding:10px 4px;">没有匹配的活跃监听端口</div>`;
  }
  return filteredPorts
    .map((p, idx) => {
      const portLabel = p.port != null ? `:${p.port}` : (p.address || "-");
      const scopeBadge =
        p.bind_scope === "all"
          ? `<span class="badge badge-yellow" title="对局域网所有接口开放监听">局域网 *</span>`
          : `<span class="badge badge-muted" title="仅本机回环访问">仅本机</span>`;
      const proxyBadge = p.proxy_tag
        ? `<span class="badge badge-green">${escapeHtml(p.proxy_tag)}</span>`
        : "";
      const pathNote = p.bundle_path || p.exe_path || "";
      const actionsHtml = `
        ${
          p.can_reveal && p.reveal_path
            ? `<button class="icon-action-btn" data-port-reveal="${idx}" title="在访达中定位程序">${icons.folder} <span>定位</span></button>`
            : ""
        }
        ${
          p.can_graceful_quit
            ? `<button class="icon-action-btn" data-port-quit="${idx}" title="优雅退出应用（无强制强杀）"><span>优雅退出</span></button>`
            : p.is_protected
              ? `<span class="badge badge-muted">系统/代理锁定</span>`
              : ""
        }
      `;
      return `
        <div class="port-row">
          <div style="min-width:0; flex:1; display:flex; flex-direction:column; gap:3px;">
            <div style="display:flex; align-items:center; gap:7px; flex-wrap:wrap;">
              <span class="mono tabular" style="font-weight:650;">${escapeHtml(portLabel)}</span>
              ${scopeBadge}
              <strong style="font-size:12.4px;">${escapeHtml(p.process || "-")}</strong>
              ${p.pid ? `<span class="muted mono tabular">PID ${escapeHtml(String(p.pid))}</span>` : ""}
              ${proxyBadge}
            </div>
            <div class="muted mono" style="font-size:11px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${escapeHtml(pathNote || p.address || "")}">
              ${escapeHtml(p.address || "")}${pathNote ? ` · ${escapeHtml(pathNote)}` : ""}
            </div>
          </div>
          <div class="row-actions" style="opacity:1; flex-shrink:0;">${actionsHtml}</div>
        </div>
      `;
    })
    .join("");
}

export function bindNetworkPortRowEvents(listEl, filteredPorts) {
  if (!listEl) return;
  listEl.querySelectorAll("[data-port-reveal]").forEach((btn) => {
    btn.onclick = () => {
      const p = filteredPorts[Number(btn.dataset.portReveal)];
      if (p && p.reveal_path) revealByPath(p.reveal_path);
    };
  });
  listEl.querySelectorAll("[data-port-quit]").forEach((btn) => {
    btn.onclick = () => {
      const p = filteredPorts[Number(btn.dataset.portQuit)];
      if (!p || !p.can_graceful_quit) return;
      handleGracefulQuit(btn, {
        bundleId: p.bundle_id || null,
        appName: p.process || null,
        onExited: loadNetworkView,
      });
    };
  });
}

export function renderNetworkView() {
  const n = state.networkData;
  const t = state.timeData;
  if (!n) return;
  const container = document.getElementById("view-container");

  const deadBanner = n.dead_proxy.is_dead_proxy
    ? `<div class="banner banner-danger">
         <div style="display:flex; align-items:center; gap:9px;">
           <span class="status-dot dot-red"></span>
           <div>
             <strong>检测到系统代理开关残留，可能导致无法上网！</strong>
             <div>${n.dead_proxy.dead_endpoints.map((d) => escapeHtml(d.reason)).join("；")}</div>
           </div>
         </div>
         <button class="btn btn-danger" id="btn-fix-dead-proxy">一键安全关闭残留代理</button>
       </div>`
    : "";

  const defaultStages = [
    { key: "local_network", step: "①", title: "本地网络与路由器", status: "muted", status_label: "待检测", detail: "检查网关与网卡连接" },
    { key: "domestic_direct", step: "②", title: "国内直连站点", status: "muted", status_label: "待检测", detail: "检查本地宽带基础连通" },
    { key: "dns_resolution", step: "③", title: "域名解析速度", status: "muted", status_label: "待检测", detail: "检查域名解析响应" },
    { key: "proxy_egress", step: "④", title: "当前代理出口", status: "muted", status_label: "待检测", detail: "检查代理或直连出口" },
  ];
  const dg = state.diagData;
  const stages = (dg && dg.stages) || defaultStages;
  const conc = dg && (dg.conclusion || { level: "green", headline: (dg.summary_hints && dg.summary_hints[0]) || "诊断完成", action_hint: "" });

  let diagSummaryBanner = "";
  if (state.diagLoading) {
    diagSummaryBanner = `
      <div class="banner banner-info">
        <div style="display:flex; align-items:center; gap:9px;">
          <span class="status-dot dot-blue"></span>
          <span><strong>正在并发进行四段式轻量排查…</strong>（仅发送数 KB 探测包，预计 1~3 秒完成）</span>
        </div>
      </div>
    `;
  } else if (dg && conc) {
    const bCls = conc.level === "red" ? "banner-danger" : conc.level === "yellow" ? "banner-warn" : "banner-success";
    const dCls = conc.level === "red" ? "dot-red" : conc.level === "yellow" ? "dot-yellow" : "dot-green";
    diagSummaryBanner = `
      <div class="banner ${bCls}">
        <div style="display:flex; align-items:center; gap:9px;">
          <span class="status-dot ${dCls}"></span>
          <div>
            <strong>${escapeHtml(localizeDynamicText(conc.headline))}</strong>
            ${conc.action_hint ? `<div class="muted">${escapeHtml(localizeDynamicText(conc.action_hint))}</div>` : ""}
          </div>
        </div>
        ${dg.elapsed_seconds !== undefined ? `<span class="badge badge-muted tabular">${tr(`耗时 ${dg.elapsed_seconds}s`, `${dg.elapsed_seconds}s`)}</span>` : ""}
      </div>
    `;
  }

  const probeRes = state.netProbeResult;
  let probeResultHtml = "";
  if (state.netProbeLoading) {
    probeResultHtml = `<div class="domain-probe-result"><span class="btn-spinner"></span> <span>正在探测 <strong>${escapeHtml(state.netProbeDomain)}</strong>（DNS + 直连 + 代理分流）…</span></div>`;
  } else if (probeRes) {
    if (probeRes.error) {
      probeResultHtml = `<div class="domain-probe-result is-error"><span class="badge badge-red">输入拦截</span> <span>${escapeHtml(probeRes.error)}</span></div>`;
    } else {
      const dnsInfo = probeRes.dns || {};
      const directInfo = probeRes.direct || {};
      const proxyInfo = probeRes.proxy || {};
      const dnsChip = dnsInfo.ok
        ? `<span class="badge badge-green tabular">DNS ${dnsInfo.latency_ms} ms (${escapeHtml((dnsInfo.ips && dnsInfo.ips[0]) || "")})</span>`
        : `<span class="badge badge-red">DNS 解析失败</span>`;
      const directChip = directInfo.blocked
        ? `<span class="badge badge-red">直连已拦截：${escapeHtml(directInfo.error || "内网保护")}</span>`
        : directInfo.ok
          ? `<span class="badge badge-green tabular">${directInfo.via_tun_fake_ip ? "TUN 接管" : "直连"} HTTP ${directInfo.status_code} · ${directInfo.latency_ms} ms</span>`
          : `<span class="badge badge-yellow">直连超时${directInfo.latency_ms ? ` (${directInfo.latency_ms} ms)` : ""}</span>`;
      const proxyChip = proxyInfo.enabled
        ? proxyInfo.ok
          ? `<span class="badge badge-green tabular">代理 (${escapeHtml(proxyInfo.endpoint || "")}) HTTP ${proxyInfo.status_code} · ${proxyInfo.latency_ms} ms</span>`
          : `<span class="badge badge-red">代理异常 (${escapeHtml(proxyInfo.endpoint || "")})${proxyInfo.status_code ? ` · HTTP ${proxyInfo.status_code}` : ""}</span>`
        : `<span class="badge badge-muted">未开系统代理</span>`;
      probeResultHtml = `
        <div class="domain-probe-result" id="net-domain-result">
          <strong class="mono">${escapeHtml(probeRes.domain)}</strong>
          ${dnsChip}
          ${directChip}
          ${proxyChip}
        </div>
      `;
    }
  }

  const diagCardHtml = `
    <div class="card">
      <div class="card-header">
        <div style="display:flex; align-items:center; gap:12px; min-width:0;">
          <div class="net-emblem-mini" aria-hidden="true">${renderEmblemHtml("network")}</div>
          <div style="min-width:0;">
            <span class="card-title">${tr("3 秒四段式分流连通诊断", "3s Four-Stage Network Diagnostics")}</span>
            <div class="muted">${
            state.diagLoading
              ? tr("正在同步检查本地网络、国内直连、域名解析与代理节点…", "Checking gateway, direct routes, DNS & active proxy…")
              : dg
                ? tr(`已完成 · 耗时 ${dg.elapsed_seconds || "0.5"}s · 上次检测 ${escapeHtml(formatFriendlyTime(dg.diagnosed_at))}`, `Done in ${dg.elapsed_seconds || "0.5"}s · Checked ${escapeHtml(formatFriendlyTime(dg.diagnosed_at))}`)
                : tr("一键极低流量检查四段网络链路，快速定位「本地断网」还是「代理节点超时」", "Low-traffic 4-stage probe to isolate local network issues from proxy node timeouts")
          }</div>
          </div>
        </div>
        <button class="btn btn-primary" id="btn-card-diagnose" ${state.diagLoading ? "disabled" : ""}>
          ${
            state.diagLoading
              ? `<span class="btn-spinner"></span> ${tr("正在诊断...", "Diagnosing...")}`
              : dg
                ? `${icons.refresh} ${tr("重新诊断", "Re-run")}`
                : `${icons.wifi} ${tr("开始 3 秒诊断", "Run Diagnostics")}`
          }
        </button>
      </div>
      ${diagSummaryBanner}
      <div class="diag-4-grid">
        ${stages
          .map((s) => {
            const probing = state.diagLoading;
            const sd = probing ? "dot-blue" : s.status === "red" ? "dot-red" : s.status === "yellow" ? "dot-yellow" : s.status === "green" ? "dot-green" : "dot-muted";
            const sb = probing ? "badge-blue" : s.status === "red" ? "badge-red" : s.status === "yellow" ? "badge-yellow" : s.status === "green" ? "badge-green" : "badge-muted";
            const stLabel = probing ? tr("检测中…", "Checking…") : localizeDynamicText(s.status_label);
            return `
              <div class="diag-stage-card ${probing ? "is-probing" : ""}">
                <div style="display:flex; justify-content:space-between; align-items:center; gap:6px;">
                  <span style="font-size:12.8px; font-weight:660;">${escapeHtml(s.step)} ${escapeHtml(localizeDynamicText(s.title))}</span>
                  <span class="badge ${sb} tabular"><span class="status-dot ${sd}"></span> ${escapeHtml(stLabel)}</span>
                </div>
                <div class="muted">${escapeHtml(probing ? tr("正在实时探测…", "Probing live…") : localizeDynamicText(s.detail))}</div>
              </div>
            `;
          })
          .join("")}
      </div>
      <div class="domain-probe-bar">
        <div class="domain-probe-form">
          <span class="muted" style="font-weight:600; display:inline-flex; align-items:center; gap:5px; white-space:nowrap;">${icons.globe} ${tr("单域名速测", "Domain Probe")}</span>
          <input class="text-input" id="net-domain-input" value="${escapeHtml(state.netProbeDomain || "")}" placeholder="${tr("输入域名，如 github.com", "Enter domain, e.g. github.com")}" autocomplete="off" spellcheck="false" style="min-width:205px; max-width:240px;" />
          <button class="btn btn-sm btn-primary" id="btn-probe-domain" ${state.netProbeLoading ? "disabled" : ""}>${tr("测速分流", "Test Route")}</button>
          <div class="domain-quick-pills">
            ${["github.com", "apple.com", "google.com", "openai.com"]
              .map((dom) => `<button class="cat-pill ${state.netProbeDomain === dom ? "active" : ""}" data-quick-domain="${dom}">${dom}</button>`)
              .join("")}
          </div>
        </div>
        ${probeResultHtml}
      </div>
    </div>
  `;

  const activeClient = n.detected_proxy_clients.find((c) => c.id === state.diagActiveClientId) || null;
  const proxyCapsulesHtml = n.detected_proxy_clients.length
    ? n.detected_proxy_clients
        .map(
          (c) => `
            <button class="proxy-capsule ${state.diagActiveClientId === c.id ? "is-active" : ""}" data-proxy-capsule="${escapeHtml(c.id)}">
              <span class="status-dot ${c.is_running ? "dot-green" : "dot-muted"}"></span>
              <span>${escapeHtml(c.name)}（${c.is_running ? "运行中" : "已锁定"}）</span>
            </button>
          `
        )
        .join("")
    : `<span class="badge badge-green">全局代理配置锁定保护中</span>`;

  const proxyStripHtml = `
    <div class="card proxy-capsule-bar">
      <div class="proxy-capsule-group">
        <span class="card-title" style="font-size:13.3px;">${icons.shield} 已锁定保护：</span>
        ${proxyCapsulesHtml}
        ${n.detected_proxy_clients.length ? `<span class="muted">点击胶囊查看路径</span>` : ""}
      </div>
      <span class="badge ${n.dead_proxy.is_dead_proxy ? "badge-red" : "badge-green"}">
        <span class="status-dot ${n.dead_proxy.is_dead_proxy ? "dot-red" : "dot-green"}"></span>
        ${n.dead_proxy.is_dead_proxy ? "检测到失效代理残留" : "无残留失效代理"}
      </span>
      ${
        activeClient
          ? `<div class="proxy-capsule-detail" style="width:100%;">
               <div class="scan-title-line">
                 <strong>${escapeHtml(activeClient.name)}</strong>
                 <span class="badge badge-green">${escapeHtml(activeClient.protection_status)}</span>
                 <span class="muted tabular">活跃端口：${activeClient.listening_ports.length ? activeClient.listening_ports.join(", ") : "无活跃端口"}</span>
               </div>
               <div class="tech-details-body mono">${activeClient.protected_paths.map(escapeHtml).join("<br/>")}</div>
             </div>`
          : ""
      }
    </div>
  `;

  let timeBadge = `<span class="badge badge-muted">未校验</span>`;
  let timeBoxClass = "";
  if (t && t.checked) {
    if (t.status === "normal") {
      timeBadge = `<span class="badge badge-green"><span class="status-dot dot-green"></span> 误差 ${t.abs_drift_seconds}s · 正常</span>`;
    } else if (t.status === "warning") {
      timeBadge = `<span class="badge badge-yellow"><span class="status-dot dot-yellow"></span> 误差 ${t.abs_drift_seconds}s · 偏高</span>`;
      timeBoxClass = "border-color: var(--yellow);";
    } else {
      timeBadge = `<span class="badge badge-red"><span class="status-dot dot-red"></span> 误差 ${t.abs_drift_seconds}s · 告警</span>`;
      timeBoxClass = "border-color: var(--red);";
    }
  }

  const bypass = n.bypass_audit;
  const isTunOnlyBypass = Boolean(
    bypass.is_tun_only ||
      (n.interfaces.tun_active &&
        !n.proxy.http_enabled &&
        !n.proxy.https_enabled &&
        !n.proxy.socks_enabled)
  );
  const bypassBadge = bypass.is_healthy
    ? `<span class="badge badge-green"><span class="status-dot dot-green"></span> 内网直连规则完整</span>`
    : isTunOnlyBypass
    ? `<span class="badge badge-blue"><span class="status-dot dot-blue"></span> 虚拟网卡接管中 · 规则待用</span>`
    : `<span class="badge badge-yellow"><span class="status-dot dot-yellow"></span> 缺失 ${bypass.missing.length} 项内网直连</span>`;

  const lan = n.lan_overview || {};
  const lanStripHtml = lan.local_ip
    ? `
      <div class="lan-overview-strip" id="net-lan-strip">
        <span><strong>${escapeHtml(lan.interface_label || "活跃网卡")}</strong>${lan.wifi_ssid ? ` (${escapeHtml(lan.wifi_ssid)})` : ""}</span>
        <span class="mono">本机 IP ${escapeHtml(lan.local_ip)}</span>
        ${lan.gateway ? `<span class="mono muted">网关 ${escapeHtml(lan.gateway)}</span>` : ""}
        <button class="btn btn-sm" id="btn-copy-lan-ip" title="复制本机局域网 IP">${icons.copy} 复制 IP</button>
      </div>
    `
    : `<div class="lan-overview-strip muted" id="net-lan-strip">暂未获取到活跃局域网 IPv4 地址</div>`;

  const connRowsHtml = isTunOnlyBypass
    ? `
        <div class="kv-list">
          <div class="kv-item"><span>当前模式</span><strong>虚拟网卡接管</strong></div>
          <div class="kv-item"><span>内网绕过说明</span><span>仅切换为系统代理时生效</span></div>
        </div>
        ${lanStripHtml}
      `
    : `
        <div class="kv-list">
          <div class="kv-item"><span>${tr("当前模式", "Mode")}</span><strong>${escapeHtml(localizeDynamicText(n.mode_summary))}</strong></div>
          <div class="kv-item"><span>网页代理</span><span class="mono">${
            n.proxy.http_enabled ? `${escapeHtml(n.proxy.http_host)}:${n.proxy.http_port}` : "关闭"
          }</span></div>
          <div class="kv-item"><span>通用代理 (SOCKS)</span><span class="mono">${
            n.proxy.socks_enabled ? `${escapeHtml(n.proxy.socks_host)}:${n.proxy.socks_port}` : "关闭"
          }</span></div>
        </div>
        ${lanStripHtml}
      `;

  container.innerHTML = `
    ${deadBanner}
    ${diagCardHtml}
    ${proxyStripHtml}

    <div class="grid-2">
      <div class="card" style="${timeBoxClass}">
        <div class="card-header">
          <span class="card-title">${icons.clock} ${tr("系统时钟校准", "System Clock Calibration")}</span>
          ${timeBadge}
        </div>
        <div class="metric-big" style="font-size:26px;">${
          t && t.checked ? tr(`误差 ${t.abs_drift_seconds} 秒`, `Drift ${t.abs_drift_seconds}s`) : tr("暂未校验", "Not Checked")
        }</div>
        <div class="kv-list net-clock-kv">
          <div class="kv-item"><span>${tr("状态结论", "Status")}</span><strong>${escapeHtml(t ? t.status_label : tr("等待检测网络时钟", "Waiting to check"))}</strong></div>
          <div class="kv-item"><span>${tr("参考时钟源", "Reference")}</span><span class="mono">${escapeHtml((t && t.source) || "time.apple.com")}</span></div>
          <div class="kv-item"><span>${tr("本机时间", "Local Time")}</span><span class="mono tabular">${escapeHtml((t && t.local_time) || "-")}</span></div>
        </div>
        <details class="tech-details">
          <summary>${tr("查看技术细节", "Technical Details")}</summary>
          <div class="tech-details-body mono">${tr("本机时间：", "Local Time: ")}${escapeHtml(t ? t.local_time : "-")}<br/>${tr("参考来源：", "Reference: ")}${escapeHtml(
            t && t.source ? `${t.source} (${t.standard_time || "-"})` : tr("暂无", "N/A")
          )}<br/>${tr("校准命令：", "Sync Command: ")}${escapeHtml(n.time_sync_command)}</div>
        </details>
        <div class="card-footer-actions">
          <button class="btn btn-sm" id="btn-recheck-time">${tr("重新校验", "Re-check")}</button>
          <button class="btn btn-primary btn-sm" id="btn-sync-time">${tr("一键校准系统时间", "Sync Clock")}</button>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <span class="card-title">连接模式与快速修复</span>
          ${bypassBadge}
        </div>
        ${connRowsHtml}
        <p class="muted" style="margin-top:8px;">切换代理节点后如网页偶发卡顿或内网地址被劫持，可直接刷新域名缓存或补充内网直连规则。</p>
        <details class="tech-details">
          <summary>查看技术细节</summary>
          <div class="tech-details-body mono">绕过列表：${
            bypass.current.length ? escapeHtml(bypass.current.join(", ")) : "（为空）"
          }${
            n.interfaces.utun_interfaces.length
              ? `<br/>虚拟接口：${n.interfaces.utun_interfaces.map((u) => escapeHtml(`${u.name}(${u.ipv4.join(",")})`)).join(" ")}`
              : ""
          }<br/>DNS 刷新命令：${escapeHtml(n.dns_flush_command)}</div>
        </details>
        <div class="card-footer-actions">
          <button class="btn btn-primary btn-sm" id="btn-flush-dns">刷新系统域名缓存</button>
          ${
            bypass.is_healthy
              ? ""
              : `<button class="btn btn-sm" id="btn-fix-bypass">${isTunOnlyBypass ? "预先补充内网绕过" : "一键补充内网绕过"}</button>`
          }
        </div>
      </div>
    </div>

    <details class="uncertain-drawer" id="net-ports-drawer" ${state.netPortsOpen ? "open" : ""}>
      <summary class="uncertain-drawer-summary">
        <span>${tr(`本机监听端口速查与进程溯源（共 <strong class="tabular">${n.listening_ports.length}</strong> 个活跃端口）`, `Listening Ports & Process Inspector (<strong class="tabular">${n.listening_ports.length}</strong> active)`)}</span>
        <span class="muted">${tr("点击展开 ▾", "Expand ▾")}</span>
      </summary>
      <div class="port-search-row">
        <input class="text-input" id="net-port-search" value="${escapeHtml(state.netPortQuery || "")}" placeholder="${tr("搜索端口号、进程名或代理标签（如 7890 / node / Clash）", "Filter port, process name or proxy tag (e.g. 7890 / node)…")}" style="max-width:340px;" />
        <span class="muted tabular" id="net-port-count"></span>
      </div>
      <div id="net-ports-list" style="display:flex; flex-direction:column; gap:6px; max-height:280px; overflow-y:auto; margin-top:8px;"></div>
    </details>
  `;

  bindEmblemFallbacks(container);
  const portsDrawer = document.getElementById("net-ports-drawer");
  const portSearchInput = document.getElementById("net-port-search");
  const portsListEl = document.getElementById("net-ports-list");
  const portCountEl = document.getElementById("net-port-count");
  const renderPortsSection = () => {
    const filtered = filterListeningPorts(n.listening_ports, state.netPortQuery);
    if (portCountEl) {
      portCountEl.textContent = state.netPortQuery
        ? `匹配 ${filtered.length} / ${n.listening_ports.length} 个端口`
        : `共 ${filtered.length} 个活跃监听`;
    }
    if (portsListEl) {
      portsListEl.innerHTML = renderNetworkPortsListHtml(filtered);
      bindNetworkPortRowEvents(portsListEl, filtered);
    }
  };
  renderPortsSection();

  if (portsDrawer) {
    portsDrawer.ontoggle = () => {
      state.netPortsOpen = Boolean(portsDrawer.open);
    };
  }
  if (portSearchInput) {
    bindDebouncedSearch(portSearchInput, (val) => {
      state.netPortQuery = val;
      renderPortsSection();
    });
    enhanceSearchClearButton(portSearchInput);
  }

  const cardDiagBtn = document.getElementById("btn-card-diagnose");
  if (cardDiagBtn) {
    cardDiagBtn.onclick = runNetworkDiagnose;
  }

  const triggerDomainProbe = async (rawDom) => {
    const targetDom = String(rawDom || "").trim();
    if (!targetDom) {
      showToast("请输入要检测的公网域名");
      return;
    }
    const epoch = state.viewEpoch;
    runtime.netProbeSeq += 1;
    const myProbeSeq = runtime.netProbeSeq;
    if (runtime.netProbeController) {
      try {
        runtime.netProbeController.abort();
      } catch (_err) {}
    }
    runtime.netProbeController = typeof AbortController === "function" ? new AbortController() : null;
    state.netProbeDomain = targetDom;
    state.netProbeLoading = true;
    state.netProbeResult = null;
    renderNetworkView();
    try {
      const res = await api.probeDomain(targetDom, runtime.netProbeController ? runtime.netProbeController.signal : undefined);
      if (myProbeSeq !== runtime.netProbeSeq || epoch !== state.viewEpoch || state.view !== "network") return;
      state.netProbeResult = res;
    } catch (err) {
      if ((err && err.isAbort) || myProbeSeq !== runtime.netProbeSeq || epoch !== state.viewEpoch || state.view !== "network") return;
      state.netProbeResult = { domain: targetDom, error: (err && err.message) || "域名探测失败" };
    } finally {
      if (myProbeSeq === runtime.netProbeSeq) {
        state.netProbeLoading = false;
        runtime.netProbeController = null;
        if (epoch === state.viewEpoch && state.view === "network") renderNetworkView();
      }
    }
  };

  const domainInput = document.getElementById("net-domain-input");
  const domainProbeBtn = document.getElementById("btn-probe-domain");
  if (domainInput) {
    domainInput.oninput = () => {
      state.netProbeDomain = domainInput.value;
    };
    domainInput.onkeydown = (ev) => {
      if (ev.key === "Enter" && !ev.isComposing) {
        ev.preventDefault();
        triggerDomainProbe(domainInput.value);
      }
    };
  }
  if (domainProbeBtn) {
    domainProbeBtn.onclick = () => triggerDomainProbe(domainInput ? domainInput.value : state.netProbeDomain);
  }
  container.querySelectorAll("[data-quick-domain]").forEach((btn) => {
    btn.onclick = () => triggerDomainProbe(btn.dataset.quickDomain);
  });
  const copyLanBtn = document.getElementById("btn-copy-lan-ip");
  if (copyLanBtn) {
    copyLanBtn.onclick = async () => {
      const ip = n.lan_overview && n.lan_overview.local_ip;
      if (!ip) return;
      const ok = await copyPlainText(ip);
      showToast(ok ? `已复制局域网 IP：${ip}` : `局域网 IP：${ip}`);
    };
  }

  container.querySelectorAll("[data-proxy-capsule]").forEach((btn) => {
    btn.onclick = () => {
      const cid = btn.dataset.proxyCapsule;
      state.diagActiveClientId = state.diagActiveClientId === cid ? null : cid;
      renderNetworkView();
    };
  });

  const deadBtn = document.getElementById("btn-fix-dead-proxy");
  if (deadBtn) {
    deadBtn.onclick = async () => {
      const epoch = state.viewEpoch;
      try {
        const r = await api.fixDeadProxy();
        showToast(r.message);
        if (epoch === state.viewEpoch && state.view === "network") {
          await loadNetworkView();
        }
      } catch (e) {
        showToast((e && e.message) || "修复代理失败");
      }
    };
  }

  const bypassBtn = document.getElementById("btn-fix-bypass");
  if (bypassBtn) {
    bypassBtn.onclick = async () => {
      const epoch = state.viewEpoch;
      try {
        const r = await api.fixBypass();
        showToast(r.message);
        if (epoch === state.viewEpoch && state.view === "network") {
          await loadNetworkView();
        }
      } catch (e) {
        showToast((e && e.message) || "修复绕过列表失败");
      }
    };
  }

  document.getElementById("btn-recheck-time").onclick = async () => {
    const epoch = state.viewEpoch;
    try {
      const tRes = await api.checkSystemTime();
      if (epoch !== state.viewEpoch || state.view !== "network") return;
      state.timeData = tRes;
      renderNetworkView();
      showToast("系统时间已重新检测");
    } catch (e) {
      showToast((e && e.message) || "系统时间检测失败");
    }
  };

  document.getElementById("btn-sync-time").onclick = async () => {
    const epoch = state.viewEpoch;
    try {
      const r = await api.syncSystemTime();
      showToast(r.message);
      const tRes = await api.checkSystemTime();
      if (epoch !== state.viewEpoch || state.view !== "network") return;
      state.timeData = tRes;
      renderNetworkView();
    } catch (e) {
      showToast((e && e.message) || "系统时间校准失败");
    }
  };

  document.getElementById("btn-flush-dns").onclick = async () => {
    try {
      const r = await api.flushDns();
      showToast(r.message);
    } catch (e) {
      showToast(e.message);
    }
  };
}

export async function runNetworkDiagnose() {
  if (state.diagLoading) return;
  const epoch = state.viewEpoch;
  state.diagLoading = true;
  renderNetworkView();
  try {
    state.diagData = await api.runDiagnostics();
  } catch (err) {
    if (epoch === state.viewEpoch) showToast(err.message);
  } finally {
    state.diagLoading = false;
    if (epoch === state.viewEpoch && state.view === "network") {
      renderNetworkView();
    }
  }
}

// ==================== SHARED ACTIONS & MODALS ====================
