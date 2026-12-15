/* Pure offline SVG charts (Donut + Interactive Sunburst) for Klear. */
const SUNBURST_PALETTE = [
  "#0A84FF",
  "#14B8A6",
  "#22C55E",
  "#6366F1",
  "#F59E0B",
  "#A855F7",
  "#38BDF8",
  "#EC4899",
  "#84CC16",
  "#64748B",
];

function _polarToCartesian(cx, cy, r, angleDeg) {
  const rad = ((angleDeg - 90) * Math.PI) / 180.0;
  return {
    x: cx + r * Math.cos(rad),
    y: cy + r * Math.sin(rad),
  };
}

function _describeRingArc(cx, cy, rInner, rOuter, startAngle, endAngle) {
  const span = Math.max(0.5, endAngle - startAngle);
  const clampedEnd = span >= 359.8 ? startAngle + 359.6 : startAngle + span;
  const largeArc = clampedEnd - startAngle > 180 ? 1 : 0;

  const p1 = _polarToCartesian(cx, cy, rOuter, startAngle);
  const p2 = _polarToCartesian(cx, cy, rOuter, clampedEnd);
  const p3 = _polarToCartesian(cx, cy, rInner, clampedEnd);
  const p4 = _polarToCartesian(cx, cy, rInner, startAngle);

  return [
    `M ${p1.x.toFixed(2)} ${p1.y.toFixed(2)}`,
    `A ${rOuter} ${rOuter} 0 ${largeArc} 1 ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`,
    `L ${p3.x.toFixed(2)} ${p3.y.toFixed(2)}`,
    `A ${rInner} ${rInner} 0 ${largeArc} 0 ${p4.x.toFixed(2)} ${p4.y.toFixed(2)}`,
    "Z",
  ].join(" ");
}

function _radialOffset(startAngle, endAngle, distPx) {
  const midDeg = (Number(startAngle) + Number(endAngle)) * 0.5;
  const rad = ((midDeg - 90) * Math.PI) / 180.0;
  return {
    tx: (Math.cos(rad) * distPx).toFixed(2),
    ty: (Math.sin(rad) * distPx).toFixed(2),
  };
}

function _truncateSunburstLabel(str, maxUnits = 12) {
  const s = String(str ?? "").trim();
  if (!s) return "";
  let units = 0;
  let out = "";
  for (const ch of s) {
    const w = ch.charCodeAt(0) > 255 ? 2 : 1;
    if (units + w > maxUnits) {
      return out.length ? `${out}…` : s.slice(0, 1) + "…";
    }
    units += w;
    out += ch;
  }
  return s;
}

window.KlearCharts = {
  palette: SUNBURST_PALETTE,
  truncateSunburstLabel: _truncateSunburstLabel,

  renderDonut(percent, label, color) {
    const r = 38;
    const c = 2 * Math.PI * r;
    const clamped = Math.max(0, Math.min(100, Number(percent) || 0));
    const dash = (clamped / 100) * c;
    return `
      <svg width="92" height="92" viewBox="0 0 96 96" aria-label="${escapeHtml(label)}">
        <circle cx="48" cy="48" r="${r}" fill="none" stroke="var(--bg-subtle)" stroke-width="9"/>
        <circle cx="48" cy="48" r="${r}" fill="none" stroke="${color}" stroke-width="9"
          stroke-dasharray="${dash} ${c}" stroke-linecap="round" transform="rotate(-90 48 48)"/>
        <text x="48" y="53" text-anchor="middle" font-size="14" font-weight="700"
          style="font-variant-numeric: tabular-nums;" fill="var(--text-primary)">${clamped.toFixed(0)}%</text>
      </svg>
    `;
  },

  renderSunburst(spaceData) {
    const entries = (spaceData && spaceData.top_entries) || [];
    const totalBytes = Math.max(1, Number(spaceData && spaceData.total_size_bytes) || 0);
    const en = _isEnChart();
    const dirName = (spaceData && spaceData.breadcrumbs && spaceData.breadcrumbs.length)
      ? spaceData.breadcrumbs[spaceData.breadcrumbs.length - 1].name
      : (en ? "Home" : "主目录");
    const friendlyName = dirName === "~" ? (en ? "Home" : "主目录") : dirName;
    const totalHuman = (spaceData && spaceData.total_size_human) || "0 B";

    if (!entries.length || totalBytes <= 0) {
      return `
        <div class="sunburst-wrap">
          <svg class="sunburst-svg" viewBox="0 0 320 320" aria-label="${en ? "Space usage sunburst chart" : "空间占用双环分布图"}">
            <circle cx="160" cy="160" r="102" fill="none" stroke="var(--bg-subtle)" stroke-width="40"/>
            <text class="sunburst-svg-name" id="sunburst-center-name" x="160" y="138" text-anchor="middle">${escapeHtml(_truncateSunburstLabel(friendlyName))}</text>
            <text class="sunburst-svg-size" id="sunburst-center-size" x="160" y="164" text-anchor="middle">${escapeHtml(totalHuman)}</text>
            <text class="sunburst-svg-meta" id="sunburst-center-meta" x="160" y="185" text-anchor="middle">
              <tspan id="sunburst-center-meta-line1" x="160" dy="0">${en ? "Folder is empty" : "当前文件夹为空"}</tspan>
              <tspan id="sunburst-center-meta-line2" x="160" dy="15"></tspan>
            </text>
          </svg>
        </div>
      `;
    }

    const slices = [];
    let accBytes = 0;
    let cursorAngle = 0;
    const maxSlices = 10;

    entries.slice(0, maxSlices).forEach((entry, idx) => {
      if (entry.size_bytes <= 0) return;
      accBytes += entry.size_bytes;
      const frac = entry.size_bytes / totalBytes;
      const sweep = Math.max(2.2, frac * 360.0);
      const endAngle = Math.min(360.0, cursorAngle + sweep);
      const color = SUNBURST_PALETTE[idx % SUNBURST_PALETTE.length];
      slices.push({
        idx,
        color,
        startAngle: cursorAngle,
        endAngle,
        pathD: _describeRingArc(160, 160, 68, 110, cursorAngle + 0.6, endAngle - 0.6),
        entry,
      });
      cursorAngle = endAngle;
    });

    const remainder = Math.max(0, totalBytes - accBytes);
    if (remainder > totalBytes * 0.01 && cursorAngle < 357) {
      slices.push({
        idx: -1,
        color: "var(--bg-subtle)",
        startAngle: cursorAngle,
        endAngle: 360.0,
        pathD: _describeRingArc(160, 160, 68, 110, cursorAngle + 0.6, 359.4),
        entry: {
          name: en ? "Other smaller items" : "其余较小项",
          size_human: `${((remainder / totalBytes) * 100).toFixed(1)}%`,
          percent: Number(((remainder / totalBytes) * 100).toFixed(1)),
          is_dir: false,
          path: "",
          children: [],
        },
      });
    }

    const outerOpacities = [0.64, 0.52, 0.42, 0.33, 0.26];
    const outerPaths = [];

    slices.forEach((s) => {
      if (s.idx < 0 || !s.entry.is_dir || !Array.isArray(s.entry.children) || !s.entry.children.length) {
        return;
      }
      if (s.endAngle - s.startAngle < 5.0) return;
      const pStart = s.startAngle + 0.6;
      const pEnd = s.endAngle - 0.6;
      const pSpan = pEnd - pStart;
      let cCursor = pStart;
      const parentBytes = Math.max(1, Number(s.entry.size_bytes) || 0);

      s.entry.children.slice(0, 5).forEach((child, cidx) => {
        const cBytes = Number(child.size_bytes) || 0;
        if (cBytes <= 0 || cCursor >= pEnd - 1.0) return;
        const cSweep = (cBytes / parentBytes) * pSpan;
        if (cSweep < 2.2) return;
        const cEnd = Math.min(pEnd, cCursor + cSweep);
        const childDrillable = Boolean(child.is_dir && child.path);
        const childDrillAttr = childDrillable ? `data-drill-path="${escapeHtml(child.path)}"` : "";
        const childArcD = _describeRingArc(160, 160, 113, 146, cCursor + 0.25, cEnd - 0.25);
        const op = outerOpacities[cidx % outerOpacities.length];
        const outerVec = _radialOffset(cCursor, cEnd, 7.0);
        const outerDelay = Math.min(240, 90 + cidx * 24);

        outerPaths.push(
          `<path class="sunburst-slice is-outer ${childDrillable ? "is-drillable" : ""}" d="${childArcD}" fill="${s.color}" fill-opacity="${op}" stroke="var(--bg-card-alt)" stroke-width="1"
            style="--tx:${outerVec.tx}px; --ty:${outerVec.ty}px; --enter-delay:${outerDelay}ms;"
            data-sunburst-ring="outer"
            data-sunburst-idx="${s.idx}"
            data-sunburst-child-idx="${cidx}"
            data-label="${escapeHtml(child.name)}"
            data-parent-label="${escapeHtml(s.entry.name)}"
            data-size="${escapeHtml(child.size_human)}"
            data-percent="${child.percent}"
            data-item-path="${escapeHtml(child.path || "")}"
            ${childDrillAttr}
          />`
        );
        cCursor = cEnd;
      });
    });

    const pathsHtml = slices
      .map((s, sOrder) => {
        const drillable = Boolean(s.entry.is_dir && s.entry.path);
        const drillAttr = drillable
          ? `data-drill-idx="${s.idx}" data-drill-path="${escapeHtml(s.entry.path)}"`
          : "";
        const innerVec = _radialOffset(s.startAngle, s.endAngle, 5.5);
        const innerDelay = Math.min(180, sOrder * 22);
        return `<path class="sunburst-slice is-inner ${drillable ? "is-drillable" : ""}" d="${s.pathD}" fill="${s.color}"
          style="--tx:${innerVec.tx}px; --ty:${innerVec.ty}px; --enter-delay:${innerDelay}ms;"
          data-sunburst-ring="inner"
          data-sunburst-idx="${s.idx}"
          data-label="${escapeHtml(s.entry.name)}"
          data-size="${escapeHtml(s.entry.size_human)}"
          data-percent="${s.entry.percent}"
          data-item-path="${escapeHtml(s.entry.path || "")}"
          ${drillAttr}
        />`;
      })
      .join("");

    const meta1 = en ? "Actual size" : "实际占用";
    const meta2 = en ? `${entries.length} items` : `共 ${entries.length} 项`;
    return `
      <div class="sunburst-wrap" data-default-name="${escapeHtml(friendlyName)}" data-default-size="${escapeHtml(totalHuman)}" data-default-meta1="${meta1}" data-default-meta2="${meta2}">
        <svg class="sunburst-svg is-entering" viewBox="0 0 320 320" aria-label="${en ? "Space usage sunburst chart" : "空间占用双环分布图"}">
          <circle cx="160" cy="160" r="63" fill="none" stroke="var(--border)" stroke-width="1"/>
          <circle cx="160" cy="160" r="151" fill="none" stroke="var(--border)" stroke-width="1" stroke-dasharray="2 4"/>
          ${outerPaths.join("")}
          ${pathsHtml}
          <text class="sunburst-svg-name" id="sunburst-center-name" x="160" y="138" text-anchor="middle">${escapeHtml(_truncateSunburstLabel(friendlyName))}</text>
          <text class="sunburst-svg-size" id="sunburst-center-size" x="160" y="164" text-anchor="middle">${escapeHtml(totalHuman)}</text>
          <text class="sunburst-svg-meta" id="sunburst-center-meta" x="160" y="185" text-anchor="middle">
            <tspan id="sunburst-center-meta-line1" x="160" dy="0">${meta1}</tspan>
            <tspan id="sunburst-center-meta-line2" x="160" dy="15">${meta2}</tspan>
          </text>
        </svg>
      </div>
    `;
  },

  renderSpaceBars(entries, selectedSet = null) {
    const en = _isEnChart();
    if (!entries || !entries.length) {
      return `<div class="empty-state">${en ? "Current folder is empty or has no displayable items" : "当前文件夹为空或无可显示子项"}</div>`;
    }
    const maxBytes = Math.max(...entries.map((e) => e.size_bytes), 1);
    const icons = window.KlearIcons || {};
    return entries
      .map((entry, idx) => {
        const w = Math.max(3, Math.round((entry.size_bytes / maxBytes) * 100));
        const color = idx < 10 ? SUNBURST_PALETTE[idx % SUNBURST_PALETTE.length] : "#8E8E93";
        const isChecked = Boolean(selectedSet && entry.can_trash && selectedSet.has(entry.path));
        const lockReason = window.KlearLocalizeDynamicText
          ? window.KlearLocalizeDynamicText(entry.block_reason || "")
          : entry.block_reason || "";
        const leadControl = entry.can_trash
          ? `<input type="checkbox" class="space-cb" data-space-sel="${idx}" ${isChecked ? "checked" : ""} aria-label="${en ? "Select" : "选择"} ${escapeHtml(entry.name)}" />`
          : `<span class="space-lock-cell" title="${escapeHtml(lockReason || (en ? "Protected by system or privacy rules" : "受系统或隐私保护"))}" aria-label="${en ? "Protected" : "受保护"}">${icons.lock || ""}</span>`;
        const qlAttr = !entry.is_dir ? ` data-ql-path="${escapeHtml(entry.path)}"` : "";
        return `
          <div class="scan-row space-row" tabindex="0"${qlAttr} data-sunburst-idx="${idx < 10 ? idx : -1}" data-space-idx="${idx}" data-is-dir="${entry.is_dir ? "1" : "0"}" data-can-trash="${entry.can_trash ? "1" : "0"}" data-item-path="${escapeHtml(entry.path)}" style="align-items:center; padding:9px 14px;">
            <div class="scan-left" style="align-items:center;">
              ${leadControl}
              <div style="flex:1; min-width:0;">
                <div style="display:flex; align-items:center; gap:8px; margin-bottom:5px; flex-wrap:wrap;">
                  <span class="swatch-dot" style="background:${color};"></span>
                  ${
                    entry.is_dir
                      ? `<button class="btn btn-sm btn-drill-link" data-space-drill="${idx}" style="font-weight:600;">${escapeHtml(entry.name)} ↘</button>`
                      : `<span style="font-weight:600;">${escapeHtml(entry.name)}</span>`
                  }
                  <span class="badge badge-muted">${entry.is_dir ? (en ? "Folder" : "文件夹") : (en ? "File" : "文件")}</span>
                  ${
                    !entry.is_dir && entry.is_sparse && entry.logical_size_human
                      ? `<span class="badge badge-blue" title="${en ? "Sparse or dataless virtual disk file: nominal max exceeds physical footprint" : "虚拟盘或系统按需分配的文件，标称上限较大但实际占用较小"}">${en ? `Sparse · Max ${escapeHtml(entry.logical_size_human)}` : `虚占文件 · 上限 ${escapeHtml(entry.logical_size_human)}`}</span>`
                      : ""
                  }
                  <span class="muted tabular">${entry.percent}%</span>
                </div>
                <div class="meter-track">
                  <div class="meter-fill" style="width:${w}%; background:${color};"></div>
                </div>
              </div>
            </div>
            <div class="scan-right">
              <div class="size-tag">${entry.size_human}</div>
              <div class="row-actions">
                <button class="icon-action-btn" data-space-reveal="${idx}" title="${en ? "Reveal in Finder" : "在访达中定位"}">${icons.folder || ""} <span>${en ? "Reveal" : "定位"}</span></button>
                ${
                  entry.can_trash
                    ? `<button class="icon-action-btn danger" data-space-trash="${idx}" title="${en ? "Move to Trash" : "移入废纸篓"}">${icons.trash || ""} <span>${en ? "Move to Trash" : "移入废纸篓"}</span></button>`
                    : `<span class="badge badge-muted" title="${escapeHtml(lockReason || (en ? "Protected" : "受保护"))}">${en ? "Protected" : "受保护"}</span>`
                }
              </div>
            </div>
          </div>
        `;
      })
      .join("");
  },

  renderSpaceTrendSparkline(recentPoints, opts = {}) {
    if (!Array.isArray(recentPoints) || recentPoints.length < 2) return "";
    const compact = Boolean(opts.compact);
    const width = Number(opts.width) || (compact ? 112 : 340);
    const height = Number(opts.height) || (compact ? 26 : 74);
    const padX = compact ? 3 : 8;
    const padY = compact ? 4 : 10;
    const vals = recentPoints.map((p) => Number(p && p.used_bytes) || 0);
    const minV = Math.min(...vals);
    const maxV = Math.max(...vals);
    const span = Math.max(1, maxV - minV);
    const coords = vals.map((v, i) => {
      const x = padX + (i / Math.max(1, vals.length - 1)) * (width - padX * 2);
      const normY = maxV === minV ? 0.5 : (v - minV) / span;
      const y = height - padY - normY * (height - padY * 2);
      return [Number(x.toFixed(1)), Number(y.toFixed(1))];
    });
    const linePts = coords.map(([x, y]) => `${x},${y}`).join(" ");
    const areaPath = `M ${coords[0][0]} ${height - padY} ` +
      coords.map(([x, y]) => `L ${x} ${y}`).join(" ") +
      ` L ${coords[coords.length - 1][0]} ${height - padY} Z`;
    const [lastX, lastY] = coords[coords.length - 1];
    const lastDelta = vals[vals.length - 1] - vals[0];
    const strokeCol = lastDelta > 0 ? "var(--yellow)" : "var(--green)";
    const gradId = compact ? "klearTrendSparkCompact" : "klearTrendSparkWide";
    const en = _isEnChart();
    const aria = opts.ariaLabel || (en
      ? `Storage trend over ${recentPoints.length} snapshots`
      : `最近 ${recentPoints.length} 次记录的存储趋势曲线`);

    return `
      <svg class="trend-spark-svg ${compact ? "is-compact" : "is-wide"}" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(aria)}">
        <defs>
          <linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="${strokeCol}" stop-opacity="0.34"/>
            <stop offset="100%" stop-color="${strokeCol}" stop-opacity="0.02"/>
          </linearGradient>
        </defs>
        <path d="${areaPath}" fill="url(#${gradId})"/>
        <polyline fill="none" stroke="${strokeCol}" stroke-width="${compact ? 1.7 : 2.1}" stroke-linecap="round" stroke-linejoin="round" points="${linePts}"/>
        <circle cx="${lastX}" cy="${lastY}" r="${compact ? 2.4 : 3.2}" fill="${strokeCol}"/>
      </svg>
    `;
  },
};

function _isEnChart() {
  return typeof document !== "undefined" && document.documentElement && document.documentElement.getAttribute("data-lang") === "en";
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/\r/g, "&#13;");
}
