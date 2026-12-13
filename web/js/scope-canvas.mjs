/**
 * VERNIER Phosphor Storage Oscilloscope Renderer
 *
 * 10x8 etched graticule with 3 synchronized channels (+ optional CH4 Linux CFS overlay):
 *   CH1 (Phosphor Green): Primary /dev/sentinel handler latency (µs)
 *   CH2 (Master-Caution Amber): Backup Peer RTT & MsgSendPulse failover spikes
 *   CH3 (Etched Silkscreen): QNX SCHED_FIFO priority rail (10..40)
 *   CH4 (Dashed Silkscreen/Amber): Linux CFS/EEVDF baseline jitter comparison (µs)
 * Plus interactive Vernier Hairline Cursor (mouse/touch + keyboard arrows).
 */

export class ScopeCanvas {
  constructor(canvas, onCursorSample) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.onCursorSample = onCursorSample;

    this.frames = [];
    this.frozen = false;
    this.compareLinux = false;
    this.cursorIndex = null; // null = track latest frame
    this.reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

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
      if (!this.frames.length) return;
      const rect = this.canvas.getBoundingClientRect();
      const rel = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      this.cursorIndex = Math.round(rel * (this.frames.length - 1));
      this.render();
      this._emitCursor();
    };

    this.canvas.addEventListener("pointerdown", (e) => {
      this.canvas.focus();
      pickAtX(e.clientX);
    });

    this.canvas.addEventListener("pointermove", (e) => {
      if (e.buttons === 1 || this.frozen) {
        pickAtX(e.clientX);
      }
    });

    this.canvas.addEventListener("keydown", (e) => {
      if (!this.frames.length) return;
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        const current = this.cursorIndex ?? this.frames.length - 1;
        const delta = e.key === "ArrowLeft" ? -1 : 1;
        this.cursorIndex = Math.max(0, Math.min(this.frames.length - 1, current + delta));
        this.render();
        this._emitCursor();
      } else if (e.key === "Escape") {
        this.cursorIndex = null;
        this.render();
        this._emitCursor();
      }
    });
  }

  setCompareLinux(enabled) {
    this.compareLinux = Boolean(enabled);
    this.render();
    this._emitCursor();
  }

  setFrozen(frozen) {
    this.frozen = Boolean(frozen);
    if (this.frozen) {
      this.frames = this.frames.slice();
    } else {
      this.cursorIndex = null;
    }
    this.render();
  }

  setFrames(frames) {
    if (this.frozen) return;
    this.frames = frames;
    this.render();
    this._emitCursor();
  }

  _emitCursor() {
    if (!this.frames.length || !this.onCursorSample) return;
    const idx = this.cursorIndex ?? this.frames.length - 1;
    this.onCursorSample(this.frames[idx], this.cursorIndex !== null);
  }

  render() {
    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;

    // Chassis phosphor well background
    ctx.fillStyle = "#0C0F0E";
    ctx.fillRect(0, 0, w, h);

    const padX = 16;
    const padY = 16;
    const plotW = w - padX * 2;
    const plotH = h - padY * 2;

    // 10x8 Etched Graticule
    ctx.lineWidth = 1;
    ctx.strokeStyle = "rgba(57, 255, 136, 0.14)";
    for (let i = 0; i <= 10; i++) {
      const x = Math.round(padX + (plotW * i) / 10) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, padY);
      ctx.lineTo(x, padY + plotH);
      ctx.stroke();
    }
    for (let j = 0; j <= 8; j++) {
      const y = Math.round(padY + (plotH * j) / 8) + 0.5;
      ctx.beginPath();
      ctx.moveTo(padX, y);
      ctx.lineTo(padX + plotW, y);
      ctx.stroke();
    }

    // Center crosshair ticks
    ctx.strokeStyle = "rgba(57, 255, 136, 0.28)";
    const midY = Math.round(padY + plotH / 2) + 0.5;
    for (let t = 0; t <= 50; t++) {
      const x = padX + (plotW * t) / 50;
      ctx.beginPath();
      ctx.moveTo(x, midY - 3);
      ctx.lineTo(x, midY + 3);
      ctx.stroke();
    }

    // Latency scale: 0..320µs occupies top 72% of graticule
    const latBottom = padY + plotH * 0.72;
    const latTop = padY + 8;
    const maxScaleUs = 320;
    const usToY = (us) => latBottom - (Math.min(us, maxScaleUs) / maxScaleUs) * (latBottom - latTop);

    // 250µs SLA Ceiling Dashed Hairline
    const slaY = Math.round(usToY(250)) + 0.5;
    ctx.save();
    ctx.setLineDash([6, 4]);
    ctx.strokeStyle = "rgba(255, 159, 28, 0.75)";
    ctx.beginPath();
    ctx.moveTo(padX, slaY);
    ctx.lineTo(padX + plotW, slaY);
    ctx.stroke();
    ctx.restore();

    ctx.fillStyle = "#FF9F1C";
    ctx.font = '600 11px "JetBrains Mono", monospace';
    ctx.fillText("SLA CEILING 250µs", padX + 6, slaY - 5);

    // CH3 Priority Rail Divider (bottom 22%)
    const prioTop = padY + plotH * 0.78;
    const prioBottom = padY + plotH - 6;
    ctx.strokeStyle = "rgba(216, 226, 220, 0.22)";
    ctx.beginPath();
    ctx.moveTo(padX, prioTop);
    ctx.lineTo(padX + plotW, prioTop);
    ctx.stroke();
    ctx.fillStyle = "rgba(216, 226, 220, 0.65)";
    ctx.fillText("CH3 QNX PRIO [10..40]", padX + 6, prioTop + 13);

    if (this.frames.length < 2) return;

    const count = this.frames.length;
    const xAt = (i) => padX + (i / (count - 1)) * plotW;

    // CH1: Primary /dev/sentinel handler latency (Phosphor Green)
    ctx.save();
    ctx.lineWidth = 1.75;
    ctx.strokeStyle = "#39FF88";
    if (!this.reducedMotion) {
      ctx.shadowColor = "rgba(57, 255, 136, 0.45)";
      ctx.shadowBlur = 6;
    }
    ctx.beginPath();
    for (let i = 0; i < count; i++) {
      const x = xAt(i);
      if (this.frames[i].primaryUs == null) continue;
      const y = usToY(this.frames[i].primaryUs);
      if (i === 0 || this.frames[i - 1].primaryUs == null) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.restore();

    // CH2: Backup Peer RTT & MsgSendPulse Failover (Signal Amber)
    ctx.save();
    ctx.lineWidth = 1.75;
    ctx.strokeStyle = "#FF9F1C";
    if (!this.reducedMotion) {
      ctx.shadowColor = "rgba(255, 159, 28, 0.45)";
      ctx.shadowBlur = 6;
    }
    ctx.beginPath();
    for (let i = 0; i < count; i++) {
      const x = xAt(i);
      const y = usToY(this.frames[i].backupRttUs);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // Rising-edge failover pulse markers (keeps graticule & SLA hairline uncluttered)
    for (let i = 0; i < count; i++) {
      const isRisingEdge = this.frames[i].pulseFired && (i === 0 || !this.frames[i - 1].pulseFired);
      if (isRisingEdge) {
        const x = Math.round(xAt(i)) + 0.5;
        ctx.strokeStyle = "rgba(255, 159, 28, 0.85)";
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(x, latTop);
        ctx.lineTo(x, latBottom);
        ctx.stroke();
      }
    }
    ctx.restore();

    // CH4: Linux CFS/EEVDF Baseline Jitter Overlay (Dashed Silkscreen + Amber SLA-breach highlights)
    if (this.compareLinux) {
      let linuxPeak = 0;
      let linuxBreaches = 0;
      let linuxSamples = 0;
      ctx.save();
      ctx.lineWidth = 1.75;
      ctx.setLineDash([6, 4]);
      ctx.strokeStyle = "#D8E2DC";
      ctx.beginPath();
      let started = false;
      for (let i = 0; i < count; i++) {
        const raw = this.frames[i].linuxRttUs;
        if (raw === null || raw === undefined) {
          started = false;
          continue;
        }
        const lUs = Number(raw);
        linuxSamples++;
        if (lUs > linuxPeak) linuxPeak = lUs;
        if (lUs > 250) linuxBreaches++;
        const x = xAt(i);
        const y = usToY(lUs);
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.stroke();

      // Highlight Linux SLA breaches (>250µs) in dashed amber + top-rail clip ticks
      if (linuxBreaches > 0) {
        ctx.strokeStyle = "#FF9F1C";
        ctx.lineWidth = 2;
        ctx.beginPath();
        let inSeg = false;
        for (let i = 0; i < count; i++) {
          const raw = this.frames[i].linuxRttUs;
          if (raw === null || raw === undefined) {
            inSeg = false;
            continue;
          }
          const lUs = Number(raw);
          const x = xAt(i);
          const y = usToY(lUs);
          if (lUs > 250) {
            if (!inSeg) {
              ctx.moveTo(x, y);
              inSeg = true;
            } else {
              ctx.lineTo(x, y);
            }
          } else {
            inSeg = false;
          }
        }
        ctx.stroke();

        // Clipping ticks when Linux exceeds 320µs graticule ceiling
        ctx.setLineDash([]);
        ctx.fillStyle = "#FF9F1C";
        for (let i = 0; i < count; i += 2) {
          const raw = this.frames[i].linuxRttUs;
          if (raw !== null && raw !== undefined && Number(raw) > maxScaleUs) {
            const x = xAt(i);
            ctx.fillRect(x - 1, latTop - 2, 2, 5);
          }
        }
      }

      // In-graticule CH4 peak callout (top-right)
      ctx.setLineDash([]);
      ctx.font = '600 11px "JetBrains Mono", monospace';
      const badge =
        linuxSamples === 0
          ? "CH4 LINUX CFS · OFFLINE"
          : linuxPeak > 250
          ? `CH4 LINUX CFS PEAK ${linuxPeak.toFixed(0)}µs (${(linuxPeak / 250).toFixed(1)}× SLA BREACH)`
          : `CH4 LINUX CFS PEAK ${linuxPeak.toFixed(1)}µs`;
      const tw = ctx.measureText(badge).width;
      ctx.fillStyle = linuxPeak > 250 ? "#FF9F1C" : "#D8E2DC";
      ctx.fillText(badge, padX + plotW - tw - 6, slaY - 5);
      ctx.restore();
    }

    // CH3: QNX Priority Rail (True horizontal-then-vertical step waveform)
    ctx.save();
    ctx.strokeStyle = "#D8E2DC";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    let prevY = null;
    for (let i = 0; i < count; i++) {
      const x = xAt(i);
      if (this.frames[i].activePriority == null) { prevY = null; continue; }
      const prioNorm = Math.max(0, Math.min(1, (this.frames[i].activePriority - 10) / 30));
      const y = prioBottom - prioNorm * (prioBottom - prioTop - 16);
      if (prevY === null) {
        ctx.moveTo(x, y);
      } else {
        ctx.lineTo(x, prevY);
        ctx.lineTo(x, y);
      }
      prevY = y;
    }
    ctx.stroke();
    ctx.restore();

    // Vernier Hairline Cursor
    const activeIdx = this.cursorIndex ?? count - 1;
    const cx = Math.round(xAt(activeIdx)) + 0.5;
    const sample = this.frames[activeIdx];

    ctx.save();
    ctx.strokeStyle = this.cursorIndex !== null ? "#FF9F1C" : "rgba(57, 255, 136, 0.55)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cx, padY);
    ctx.lineTo(cx, padY + plotH);
    ctx.stroke();

    // Cursor intersection bead on CH2
    const cy = usToY(sample.backupRttUs);
    ctx.fillStyle = sample.pulseFired ? "#FF9F1C" : "#39FF88";
    ctx.fillRect(cx - 3, cy - 3, 6, 6);
    ctx.restore();
  }
}
