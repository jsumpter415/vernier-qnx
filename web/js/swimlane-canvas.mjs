/**
 * VERNIER Multi-Core QNX 8.0 .kev Swimlane & IPC Topology Renderer
 *
 * Renders:
 *   - Multi-core CPU0 / CPU1 kernel thread execution bands from `audit.swimlane`
 *   - Failover pulse, priority boost, and VERNIER user-event markers
 *   - Bottom IPC Message-Passing & Pulse Graph from `audit.ipcGraph`
 *   - Interactive Vernier hairline cursor (pointer + Left/Right keyboard arrows)
 *
 * Strict 3-color palette: Chassis (#0C0F0E/#111413), Phosphor (#39FF88), Amber (#FF9F1C), Silkscreen (#D8E2DC)
 */

function isAlertTag(tag) {
  if (!tag) return false;
  const upper = String(tag).toUpperCase();
  return (
    upper.includes("FAILOVER") ||
    upper.includes("PULSE") ||
    upper.includes("DRIFT") ||
    upper.includes("KILL") ||
    upper.includes("BREACH") ||
    upper.includes("PHOENIX") ||
    upper.includes("BOOST") ||
    upper.includes("THPRIORITY") ||
    upper.includes("FAULT")
  );
}

function formatTimeDelta(us) {
  if (!Number.isFinite(us)) return "0µs";
  if (Math.abs(us) >= 10000) return `${(us / 1000).toFixed(1)}ms`;
  if (Math.abs(us) >= 1000) return `${(us / 1000).toFixed(2)}ms`;
  return `${us.toFixed(0)}µs`;
}

function nodeLabel(node) {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node || typeof node !== "object") return "NODE";
  return String(node.label || node.name || node.id || (node.pid != null ? `PID ${node.pid}` : "NODE"));
}

function nodeId(node) {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node || typeof node !== "object") return "";
  return String(node.id ?? node.pid ?? node.label ?? node.name ?? "");
}

export class SwimlaneCanvas {
  constructor(canvas, onCursorSelect) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.onCursorSelect = onCursorSelect;

    this.audit = null;
    this.cursorRel = null; // 0..1 relative position across [tMinUs, tMaxUs]
    this.reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    this.width = 300;
    this.height = 260;

    this._resize();
    this._bindEvents();
  }

  resize() {
    this._resize();
    this.render();
  }

  _resize() {
    const parent = this.canvas.parentElement;
    if (!parent) return;
    const rect = parent.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.width = Math.max(300, Math.floor(rect.width));
    this.height = Math.max(260, Math.floor(rect.height));
    this.canvas.width = this.width * dpr;
    this.canvas.height = this.height * dpr;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  _bindEvents() {
    const syncSize = () => {
      if (!this.canvas.hidden) {
        this._resize();
        this.render();
      }
    };
    window.addEventListener("resize", syncSize);
    if (typeof ResizeObserver !== "undefined" && this.canvas.parentElement) {
      this._ro = new ResizeObserver(syncSize);
      this._ro.observe(this.canvas.parentElement);
    }

    const pickAtX = (clientX) => {
      const sl = this.audit?.swimlane;
      if (!sl) return;
      const rect = this.canvas.getBoundingClientRect();
      const padLeft = 64;
      const padRight = 16;
      const plotW = Math.max(1, rect.width - padLeft - padRight);
      const rel = Math.max(0, Math.min(1, (clientX - rect.left - padLeft) / plotW));
      this.cursorRel = rel;
      this.render();
      this._emitCursor();
    };

    this.canvas.addEventListener("pointerdown", (e) => {
      this.canvas.focus();
      pickAtX(e.clientX);
    });

    this.canvas.addEventListener("pointermove", (e) => {
      if (e.buttons === 1) {
        pickAtX(e.clientX);
      }
    });

    this.canvas.addEventListener("keydown", (e) => {
      if (!this.audit?.swimlane) return;
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        const cur = this.cursorRel ?? 0.5;
        const step = e.shiftKey ? 0.05 : 0.015;
        this.cursorRel = Math.max(0, Math.min(1, cur + (e.key === "ArrowLeft" ? -step : step)));
        this.render();
        this._emitCursor();
      } else if (e.key === "Escape") {
        this.cursorRel = null;
        this.render();
        this._emitCursor();
      }
    });
  }

  setAudit(audit) {
    this.audit = audit || null;
    this.cursorRel = null;
    if (!this.canvas.hidden) {
      this._resize();
    }
    this.render();
    this._emitCursor();
  }

  _emitCursor() {
    if (!this.onCursorSelect) return;
    const sl = this.audit?.swimlane;
    if (!sl) {
      this.onCursorSelect(null, false);
      return;
    }

    const tMin = Number(sl.tMinUs ?? 0);
    const tMax = Number(sl.tMaxUs ?? tMin + 1000);
    const spanUs = Math.max(1, tMax - tMin);
    const rel = this.cursorRel ?? 1;
    const tUs = tMin + rel * spanUs;

    const spans = Array.isArray(sl.spans) ? sl.spans : [];
    const activeSpans = spans.filter((s) => tUs >= s.startUs && tUs <= s.endUs);

    const markers = Array.isArray(sl.markers) ? sl.markers : [];
    let nearestMarker = null;
    let bestDist = Infinity;
    for (const m of markers) {
      const d = Math.abs(m.timeUs - tUs);
      if (d < bestDist) {
        bestDist = d;
        nearestMarker = m;
      }
    }

    const edges = Array.isArray(this.audit?.ipcGraph?.edges) ? this.audit.ipcGraph.edges : [];
    const totalIpc = edges.reduce((acc, e) => acc + (Number(e.count) || 0), 0);
    const totalPulses = edges.reduce((acc, e) => acc + (Number(e.pulses) || 0), 0);

    this.onCursorSelect(
      {
        tUs,
        tOffsetUs: tUs - tMin,
        spanUs,
        activeSpans,
        nearestMarker: bestDist <= spanUs * 0.08 ? nearestMarker : null,
        totalSpans: spans.length,
        totalMarkers: markers.length,
        totalIpc,
        totalPulses,
        verdict: this.audit?.verdict || "UNKNOWN",
      },
      this.cursorRel !== null
    );
  }

  render() {
    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;

    // Recessed phosphor well background
    ctx.fillStyle = "#0C0F0E";
    ctx.fillRect(0, 0, w, h);

    const sl = this.audit?.swimlane;
    const ipc = this.audit?.ipcGraph;

    const padLeft = 64;
    const padRight = 16;
    const padTop = 26;
    const padBottom = 14;
    const plotW = Math.max(120, w - padLeft - padRight);

    if (!sl || (!sl.spans?.length && !sl.markers?.length)) {
      this._renderEmpty(ctx, w, h);
      return;
    }

    const cpus = Array.isArray(sl.cpus) && sl.cpus.length ? sl.cpus : [0, 1];
    const tMin = Number(sl.tMinUs ?? 0);
    const tMaxRaw = Number(sl.tMaxUs ?? tMin + 1000);
    const tMax = tMaxRaw > tMin ? tMaxRaw : tMin + 1000;
    const spanUs = tMax - tMin;
    const tToX = (t) => padLeft + ((Math.max(tMin, Math.min(tMax, t)) - tMin) / spanUs) * plotW;

    // Layout zones: Top 68% = CPU swimlanes, Bottom 28% = IPC Topology strip
    const usableH = h - padTop - padBottom;
    const lanesTop = padTop;
    const lanesH = Math.max(110, Math.floor(usableH * 0.66));
    const lanesBottom = lanesTop + lanesH;
    const ipcTop = lanesBottom + 14;
    const ipcH = Math.max(64, h - ipcTop - padBottom);

    // Vertical time graticule (8 divisions) with collision-free right-edge ruler labels
    ctx.lineWidth = 1;
    ctx.font = '600 10px "JetBrains Mono", monospace';
    const endLabel = `+${formatTimeDelta(spanUs)}`;
    const endLabelW = ctx.measureText(endLabel).width;
    const endLabelX = Math.max(padLeft, padLeft + plotW - endLabelW);
    let lastTickRightX = -Infinity;

    for (let i = 0; i <= 8; i++) {
      const x = Math.round(padLeft + (plotW * i) / 8) + 0.5;
      ctx.strokeStyle = "rgba(57, 255, 136, 0.14)";
      ctx.beginPath();
      ctx.moveTo(x, lanesTop);
      ctx.lineTo(x, lanesBottom);
      ctx.stroke();

      const tickUs = (spanUs * i) / 8;
      const label = i === 8 ? endLabel : `+${formatTimeDelta(tickUs)}`;
      const labelW = i === 8 ? endLabelW : ctx.measureText(label).width;
      const tx = i === 8 ? endLabelX : Math.max(padLeft, x - 2);

      // Skip intermediate labels that would collide with previous tick or the right-aligned final tick
      if (i < 8 && (tx < lastTickRightX + 10 || tx + labelW + 12 > endLabelX)) {
        continue;
      }

      ctx.fillStyle = "rgba(216, 226, 220, 0.65)";
      ctx.fillText(label, tx, lanesTop - 8);
      lastTickRightX = tx + labelW;
    }

    // Left gutter divider
    ctx.strokeStyle = "rgba(57, 255, 136, 0.28)";
    ctx.beginPath();
    ctx.moveTo(padLeft + 0.5, lanesTop);
    ctx.lineTo(padLeft + 0.5, lanesBottom);
    ctx.stroke();

    // CPU Swimlane bands
    const bandH = lanesH / cpus.length;
    const cpuIndexMap = new Map();
    cpus.forEach((cpu, idx) => cpuIndexMap.set(Number(cpu), idx));

    cpus.forEach((cpu, idx) => {
      const y0 = Math.round(lanesTop + idx * bandH);
      const y1 = Math.round(lanesTop + (idx + 1) * bandH);

      // Subtle alternating band recess
      if (idx % 2 === 1) {
        ctx.fillStyle = "rgba(216, 226, 220, 0.025)";
        ctx.fillRect(padLeft, y0, plotW, y1 - y0);
      }

      // Horizontal machined groove
      ctx.strokeStyle = "rgba(57, 255, 136, 0.22)";
      ctx.beginPath();
      ctx.moveTo(8, y0 + 0.5);
      ctx.lineTo(padLeft + plotW, y0 + 0.5);
      ctx.stroke();

      // CPU silkscreen plate label
      ctx.fillStyle = "#D8E2DC";
      ctx.font = '700 11px "Space Grotesk", sans-serif';
      ctx.fillText(`CPU ${cpu}`, 12, y0 + Math.floor((y1 - y0) / 2) + 4);
    });

    // Bottom border of swimlanes
    ctx.strokeStyle = "rgba(57, 255, 136, 0.28)";
    ctx.beginPath();
    ctx.moveTo(8, lanesBottom + 0.5);
    ctx.lineTo(padLeft + plotW, lanesBottom + 0.5);
    ctx.stroke();

    // Draw thread execution spans
    const spans = Array.isArray(sl.spans) ? sl.spans : [];
    for (const s of spans) {
      const cIdx = cpuIndexMap.has(Number(s.cpu)) ? cpuIndexMap.get(Number(s.cpu)) : 0;
      const y0 = lanesTop + cIdx * bandH;
      const barPad = Math.max(8, Math.floor(bandH * 0.18));
      const barH = Math.max(14, bandH - barPad * 2);
      const barY = Math.round(y0 + barPad);

      const xStart = tToX(s.startUs);
      const xEnd = tToX(s.endUs);
      const barW = Math.max(3, xEnd - xStart);

      const prio = Number(s.priority ?? 0);
      const stateUpper = String(s.state || "").toUpperCase();

      let fill = "rgba(216, 226, 220, 0.20)";
      let stroke = "rgba(216, 226, 220, 0.50)";
      let textColor = "#D8E2DC";

      if (
        stateUpper.includes("FAULT") ||
        stateUpper.includes("BOOST") ||
        stateUpper.includes("PULSE") ||
        stateUpper.includes("BLOCK") ||
        (prio > 0 && prio <= 15)
      ) {
        fill = "rgba(255, 159, 28, 0.34)";
        stroke = "#FF9F1C";
        textColor = "#FF9F1C";
      } else if (prio >= 35 || stateUpper === "IPC_SEND" || stateUpper === "IPC_REPLY") {
        fill = "rgba(57, 255, 136, 0.42)";
        stroke = "#39FF88";
        textColor = "#39FF88";
      } else if (prio >= 25 || stateUpper === "RUNNING") {
        fill = "rgba(57, 255, 136, 0.22)";
        stroke = "rgba(57, 255, 136, 0.85)";
        textColor = "#D8E2DC";
      }

      ctx.fillStyle = fill;
      ctx.fillRect(xStart, barY, barW, barH);
      ctx.strokeStyle = stroke;
      ctx.lineWidth = 1;
      ctx.strokeRect(Math.round(xStart) + 0.5, barY + 0.5, Math.max(2, Math.round(barW) - 1), barH - 1);

      if (barW >= 48) {
        const lbl = `P${s.pid ?? "?"}:T${s.tid ?? "?"}${prio ? ` [${prio}]` : ""}`;
        ctx.fillStyle = textColor;
        ctx.font = '600 10px "JetBrains Mono", monospace';
        ctx.save();
        ctx.beginPath();
        ctx.rect(xStart + 2, barY, barW - 4, barH);
        ctx.clip();
        ctx.fillText(lbl, xStart + 4, barY + Math.floor(barH / 2) + 3);
        ctx.restore();
      }
    }

    // Draw markers (IPC pulses, failover catches, VERNIER user events)
    const markers = Array.isArray(sl.markers) ? sl.markers : [];
    let lastLabelRightX = -Infinity;
    for (const m of markers) {
      const mx = Math.round(tToX(m.timeUs)) + 0.5;
      const alert = isAlertTag(m.tag);
      const cIdx = cpuIndexMap.has(Number(m.cpu)) ? cpuIndexMap.get(Number(m.cpu)) : 0;
      const bandTop = lanesTop + cIdx * bandH;
      const bandMid = bandTop + bandH / 2;

      ctx.save();
      ctx.strokeStyle = alert ? "rgba(255, 159, 28, 0.9)" : "rgba(57, 255, 136, 0.65)";
      ctx.lineWidth = alert ? 1.5 : 1;
      if (!alert) ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(mx, alert ? lanesTop : bandTop + 3);
      ctx.lineTo(mx, alert ? lanesBottom : bandTop + bandH - 3);
      ctx.stroke();

      // Diamond bead
      ctx.setLineDash([]);
      ctx.fillStyle = alert ? "#FF9F1C" : "#39FF88";
      ctx.beginPath();
      ctx.moveTo(mx, bandMid - 4);
      ctx.lineTo(mx + 4, bandMid);
      ctx.lineTo(mx, bandMid + 4);
      ctx.lineTo(mx - 4, bandMid);
      ctx.closePath();
      ctx.fill();

      // Non-overlapping tag label for alert markers (or sparse nominal markers)
      if (m.tag && (alert || mx > lastLabelRightX + 24)) {
        const shortTag = String(m.tag).replace(/^VERNIER:/, "").slice(0, 18);
        ctx.font = '700 9px "JetBrains Mono", monospace';
        const tw = ctx.measureText(shortTag).width;
        if (mx + 4 > lastLabelRightX) {
          const lx = Math.min(padLeft + plotW - tw - 2, mx + 4);
          ctx.fillStyle = alert ? "#FF9F1C" : "rgba(57, 255, 136, 0.9)";
          ctx.fillText(shortTag, lx, alert ? lanesTop + 11 : bandTop + 12);
          lastLabelRightX = lx + tw + 6;
        }
      }
      ctx.restore();
    }

    // Bottom Strip: IPC Message-Passing & Pulse Graph
    this._renderIpcStrip(ctx, ipc, 12, ipcTop, w - 24, ipcH);

    // Interactive Vernier Hairline Cursor
    if (this.cursorRel !== null) {
      const cx = Math.round(padLeft + this.cursorRel * plotW) + 0.5;
      ctx.save();
      ctx.strokeStyle = "#FF9F1C";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(cx, lanesTop);
      ctx.lineTo(cx, lanesBottom);
      ctx.stroke();

      ctx.fillStyle = "#FF9F1C";
      ctx.fillRect(cx - 3, lanesTop - 3, 6, 6);
      ctx.restore();
    }
  }

  _renderIpcStrip(ctx, ipc, x, y, w, h) {
    ctx.save();
    ctx.fillStyle = "rgba(17, 20, 19, 0.9)";
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = "rgba(216, 226, 220, 0.22)";
    ctx.lineWidth = 1;
    ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);

    ctx.fillStyle = "rgba(216, 226, 220, 0.72)";
    ctx.font = '700 10px "Space Grotesk", sans-serif';
    ctx.fillText("IPC MESSAGE-PASSING & PULSE GRAPH", x + 10, y + 15);

    const nodes = Array.isArray(ipc?.nodes) ? ipc.nodes : [];
    const edges = Array.isArray(ipc?.edges) ? ipc.edges : [];

    if (!nodes.length && !edges.length) {
      ctx.fillStyle = "rgba(216, 226, 220, 0.5)";
      ctx.font = '400 11px "JetBrains Mono", monospace';
      ctx.fillText("NO IPC EDGES RECORDED IN THIS TRACE", x + 10, y + Math.floor(h / 2) + 8);
      ctx.restore();
      return;
    }

    // Responsive node cap so plates never overlap on 375px mobile viewports
    const maxNodes = Math.max(2, Math.min(6, Math.floor((w - 24) / 88)));
    const edgeScore = new Map();
    for (const e of edges) {
      const f = String(e.from);
      const t = String(e.to);
      edgeScore.set(f, (edgeScore.get(f) || 0) + (e.count || 1) + (e.pulses || 0) * 5);
      edgeScore.set(t, (edgeScore.get(t) || 0) + (e.count || 1) + (e.pulses || 0) * 5);
    }

    const baseNodes = nodes.length
      ? [...nodes].sort((a, b) => (edgeScore.get(nodeId(b)) || 0) - (edgeScore.get(nodeId(a)) || 0))
      : Array.from(new Set(edges.flatMap((e) => [String(e.from), String(e.to)])));
    const displayNodes = baseNodes.slice(0, maxNodes);

    const innerTop = y + 24;
    const innerH = Math.max(28, h - 30);
    const nodeW = Math.min(132, Math.max(68, Math.floor((w - 24 - Math.max(0, displayNodes.length - 1) * 12) / Math.max(displayNodes.length, 1))));
    const nodeH = Math.min(30, Math.max(22, innerH - 12));
    const nodeY = innerTop + Math.floor((innerH - nodeH) / 2);

    const positions = new Map();
    const count = displayNodes.length;
    const gap = count > 1 ? Math.max(8, (w - 24 - nodeW * count) / (count - 1)) : 0;

    displayNodes.forEach((n, idx) => {
      const nx = count === 1 ? x + Math.floor((w - nodeW) / 2) : x + 12 + idx * (nodeW + gap);
      positions.set(nodeId(n), { x: nx, y: nodeY, w: nodeW, h: nodeH, label: nodeLabel(n) });
    });

    // Draw edges first
    for (const e of edges.slice(0, 8)) {
      const src = positions.get(String(e.from));
      const dst = positions.get(String(e.to));
      if (!src || !dst || src === dst) continue;

      const hasPulse = Number(e.pulses || 0) > 0;
      const forward = src.x < dst.x;
      const sx = forward ? src.x + src.w : src.x;
      const dx = forward ? dst.x : dst.x + dst.w;
      const ey = forward ? src.y + src.h * 0.35 : src.y + src.h * 0.72;

      ctx.strokeStyle = hasPulse ? "#FF9F1C" : "#39FF88";
      ctx.lineWidth = hasPulse ? 1.75 : 1.25;
      ctx.beginPath();
      ctx.moveTo(sx, ey);
      ctx.lineTo(dx, ey);
      ctx.stroke();

      // Arrowhead
      const dir = forward ? 1 : -1;
      ctx.fillStyle = hasPulse ? "#FF9F1C" : "#39FF88";
      ctx.beginPath();
      ctx.moveTo(dx, ey);
      ctx.lineTo(dx - dir * 6, ey - 3.5);
      ctx.lineTo(dx - dir * 6, ey + 3.5);
      ctx.closePath();
      ctx.fill();

      // Inline metric label
      const midX = (sx + dx) / 2;
      const p50 = e.p50Us != null ? ` p50:${Number(e.p50Us).toFixed(1)}µs` : "";
      const pulseTxt = hasPulse ? ` · ${e.pulses}P` : "";
      const edgeTxt = `${e.count ?? 0} IPC${p50}${pulseTxt}`;
      ctx.font = '600 9px "JetBrains Mono", monospace';
      const tw = ctx.measureText(edgeTxt).width;
      ctx.fillStyle = hasPulse ? "#FF9F1C" : "#D8E2DC";
      ctx.fillText(edgeTxt, midX - tw / 2, forward ? ey - 5 : ey + 11);
    }

    // Draw node plates
    for (const pos of positions.values()) {
      ctx.fillStyle = "#111413";
      ctx.fillRect(pos.x, pos.y, pos.w, pos.h);
      ctx.strokeStyle = "#39FF88";
      ctx.lineWidth = 1;
      ctx.strokeRect(Math.round(pos.x) + 0.5, Math.round(pos.y) + 0.5, pos.w - 1, pos.h - 1);

      ctx.fillStyle = "#D8E2DC";
      ctx.font = '600 10px "JetBrains Mono", monospace';
      const lbl = pos.label.slice(0, 16);
      const tw = ctx.measureText(lbl).width;
      ctx.fillText(lbl, pos.x + Math.max(4, (pos.w - tw) / 2), pos.y + Math.floor(pos.h / 2) + 3);
    }

    ctx.restore();
  }

  _renderEmpty(ctx, w, h) {
    ctx.save();
    ctx.strokeStyle = "rgba(57, 255, 136, 0.16)";
    ctx.lineWidth = 1;
    ctx.strokeRect(16.5, 16.5, w - 33, h - 33);

    ctx.fillStyle = "#D8E2DC";
    ctx.font = '700 13px "Space Grotesk", sans-serif';
    const title = "MULTI-CORE .KEV SWIMLANE STANDBY";
    ctx.fillText(title, Math.max(24, (w - ctx.measureText(title).width) / 2), Math.floor(h / 2) - 8);

    ctx.fillStyle = "rgba(216, 226, 220, 0.65)";
    ctx.font = '400 11px "JetBrains Mono", monospace';
    const sub = "Click 'Audit .kev Trace' or drop a .kev / .trace.txt file in LOG folio";
    ctx.fillText(sub, Math.max(24, (w - ctx.measureText(sub).width) / 2), Math.floor(h / 2) + 14);
    ctx.restore();
  }
}
