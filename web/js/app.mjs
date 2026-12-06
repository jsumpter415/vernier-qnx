import { CODELAB_STEPS } from "./codelab-data.mjs";
import { ScopeCanvas } from "./scope-canvas.mjs";
import { SwimlaneCanvas } from "./swimlane-canvas.mjs";

const state = {
  mode: "replay",
  viewMode: "scope", // "scope" | "swimlane"
  compareLinux: false,
  faults: { cpu: false, prio: false, drift: false, kill: false },
  history: [],
  kernelLog: [],
  audit: null,
  frozen: false,
  completedSteps: new Set(["step-baseline"]),
  activeLabStep: 0,
};

const els = {
  btnReplay: document.getElementById("btn-mode-replay"),
  btnLive: document.getElementById("btn-mode-live"),
  btnViewScope: document.getElementById("btn-view-scope"),
  btnViewSwimlane: document.getElementById("btn-view-swimlane"),
  legendScope: document.getElementById("legend-scope"),
  legendSwimlane: document.getElementById("legend-swimlane"),
  legendCh4: document.getElementById("legend-ch4"),
  scopeCanvas: document.getElementById("scope-canvas"),
  swimlaneCanvas: document.getElementById("swimlane-canvas"),
  clockHz: document.getElementById("clock-hz"),
  annunciator: document.getElementById("annunciator"),
  annunciatorText: document.getElementById("annunciator-text"),
  catchBadge: document.getElementById("catch-badge"),
  busDelta: document.getElementById("bus-delta"),
  platePrimary: document.getElementById("plate-primary"),
  plateBackup: document.getElementById("plate-backup"),
  plateAuditor: document.getElementById("plate-auditor"),
  statusPrimary: document.getElementById("status-primary"),
  statusBackup: document.getElementById("status-backup"),
  statusAuditor: document.getElementById("status-auditor"),
  switches: {
    cpu: document.getElementById("sw-cpu"),
    prio: document.getElementById("sw-prio"),
    drift: document.getElementById("sw-drift"),
    kill: document.getElementById("sw-kill"),
  },
  btnReset: document.getElementById("btn-reset-latch"),
  btnCompareLinux: document.getElementById("btn-compare-linux"),
  btnFreeze: document.getElementById("btn-freeze"),
  btnAuditSample: document.getElementById("btn-audit-sample"),
  btnCaptureLive: document.getElementById("btn-capture-live"),
  keyCell1: document.getElementById("key-cell-1"),
  keyCell2: document.getElementById("key-cell-2"),
  keyCell3: document.getElementById("key-cell-3"),
  keyCell4: document.getElementById("key-cell-4"),
  valRtt: document.getElementById("val-rtt"),
  valDrift: document.getElementById("val-drift"),
  valPrio: document.getElementById("val-prio"),
  valPeak: document.getElementById("val-peak"),
  cellShm: document.getElementById("cell-shm"),
  valShm: document.getElementById("val-shm"),
  cellLinux: document.getElementById("cell-linux"),
  valLinux: document.getElementById("val-linux"),
  cursorHint: document.getElementById("cursor-hint"),
  tabLog: document.getElementById("tab-log"),
  tabLab: document.getElementById("tab-lab"),
  sheetLog: document.getElementById("sheet-log"),
  sheetLab: document.getElementById("sheet-lab"),
  auditSamples: document.getElementById("audit-samples"),
  auditVerdict: document.getElementById("audit-verdict"),
  auditMetrics: document.getElementById("audit-metrics"),
  btnExportMd: document.getElementById("btn-export-md"),
  btnExportJson: document.getElementById("btn-export-json"),
  proofStatus: document.getElementById("proof-status"),
  traceDropwell: document.getElementById("trace-dropwell"),
  dropwellStatus: document.getElementById("dropwell-status"),
  traceFileInput: document.getElementById("trace-file-input"),
  btnPickTrace: document.getElementById("btn-pick-trace"),
  ledgerList: document.getElementById("ledger-list"),
  codelabContainer: document.getElementById("codelab-container"),
  labProgress: document.getElementById("lab-progress"),
};

function updateScopeReadouts(sample, isPinned) {
  if (state.viewMode !== "scope" || !sample) return;
  els.valRtt.textContent = `${sample.backupRttUs.toFixed(2)} µs`;
  els.valRtt.classList.toggle("readout-val--amber", sample.backupRttUs > sample.slaLimitUs || sample.pulseFired);

  els.valDrift.textContent = `${sample.drift.toFixed(4)} rad`;
  els.valDrift.classList.toggle("readout-val--amber", sample.drift > sample.driftLimit);

  els.valPrio.textContent = `PRIO ${sample.activePriority}`;

  if (els.valShm) {
    const shmUs = Number(sample.shmRttUs ?? 0);
    const ratio = Number(sample.shmSpeedupRatio ?? (shmUs > 0 ? sample.backupRttUs / shmUs : 0));
    els.valShm.textContent = `${shmUs.toFixed(2)} µs · ${ratio.toFixed(1)}×`;
  }

  if (state.compareLinux) {
    if (sample.linuxRttUs === null || sample.linuxRttUs === undefined) {
      els.valLinux.textContent = "OFFLINE";
      els.valLinux.classList.remove("readout-val--amber");
    } else {
      const linuxUs = Number(sample.linuxRttUs);
      els.valLinux.textContent = `${linuxUs.toFixed(1)} µs`;
      els.valLinux.classList.toggle("readout-val--amber", linuxUs > sample.slaLimitUs);
    }
  }

  els.cursorHint.textContent = isPinned
    ? `LOCKED CURSOR · SEQ #${sample.seq} · T=${sample.tUs}µs (ESC TO LIVE)`
    : "SCRUB GRATICULE FOR Δt VERNIER CURSOR";
}

function updateSwimlaneReadouts(info, isPinned) {
  if (state.viewMode !== "swimlane") return;
  if (!info) {
    els.valRtt.textContent = "—";
    els.valRtt.classList.remove("readout-val--amber");
    els.valDrift.textContent = "NO TRACE";
    els.valDrift.classList.remove("readout-val--amber");
    els.valPrio.textContent = "0 IPC";
    els.valPeak.textContent = "STANDBY";
    els.valPeak.classList.remove("readout-val--amber");
    els.cursorHint.textContent = "DROP .KEV / .TRACE.TXT OR CLICK AUDIT .KEV TRACE";
    return;
  }

  els.valRtt.textContent = `T+${info.tOffsetUs.toFixed(1)} µs`;
  els.valRtt.classList.toggle("readout-val--amber", Boolean(info.nearestMarker));

  if (info.activeSpans.length) {
    const top = info.activeSpans[0];
    els.valDrift.textContent = `CPU${top.cpu} P${top.pid ?? "?"}:T${top.tid ?? "?"} [${top.priority ?? "?"}]`;
    els.valDrift.classList.toggle("readout-val--amber", top.state === "FAULT" || top.state === "PRIORITY_BOOST");
  } else if (info.nearestMarker) {
    els.valDrift.textContent = String(info.nearestMarker.tag || "MARKER");
    els.valDrift.classList.add("readout-val--amber");
  } else {
    els.valDrift.textContent = `${info.totalSpans} SPANS`;
    els.valDrift.classList.remove("readout-val--amber");
  }

  els.valPrio.textContent = `${info.totalIpc} IPC · ${info.totalPulses} PULSE`;
  els.valPeak.textContent = info.verdict;
  els.valPeak.classList.toggle("readout-val--amber", info.verdict !== "NOMINAL_LOCK");

  els.cursorHint.textContent = isPinned
    ? `SWIMLANE CURSOR · T+${info.tOffsetUs.toFixed(1)}µs / ${info.spanUs.toFixed(0)}µs (ESC CLEAR)`
    : `MULTI-CORE SWIMLANE · ${info.totalSpans} SPANS · ${info.totalMarkers} MARKERS`;
}

const scope = new ScopeCanvas(els.scopeCanvas, updateScopeReadouts);
const swimlane = new SwimlaneCanvas(els.swimlaneCanvas, updateSwimlaneReadouts);

function setGraticuleView(mode) {
  state.viewMode = mode === "swimlane" ? "swimlane" : "scope";
  const isScope = state.viewMode === "scope";

  els.btnViewScope.setAttribute("aria-pressed", String(isScope));
  els.btnViewSwimlane.setAttribute("aria-pressed", String(!isScope));
  els.scopeCanvas.hidden = !isScope;
  els.swimlaneCanvas.hidden = isScope;
  els.legendScope.hidden = !isScope;
  els.legendSwimlane.hidden = isScope;
  if (els.cellShm) els.cellShm.hidden = !isScope;
  els.cellLinux.hidden = !isScope || !state.compareLinux;

  if (isScope) {
    els.keyCell1.textContent = "Vernier Δt";
    els.keyCell2.textContent = "Course Drift";
    els.keyCell3.textContent = "QNX Priority";
    els.keyCell4.textContent = "Peak / SLA";
    scope.resize();
    if (state.history.length) {
      updateScopeReadouts(state.history[state.history.length - 1], false);
    }
  } else {
    els.keyCell1.textContent = "Trace Offset";
    els.keyCell2.textContent = "Active Thread";
    els.keyCell3.textContent = "IPC / Pulses";
    els.keyCell4.textContent = "Audit Verdict";
    swimlane.resize();
    swimlane.setAudit(state.audit);
    if (state.audit?.swimlane) {
      markLabStepById("step-swimlane");
    }
  }
}

function renderIntegrity(frame) {
  if (!frame) return;
  const { primary, backup, auditor } = frame.integrity;

  els.platePrimary.dataset.status = primary;
  els.statusPrimary.textContent = primary;
  els.plateBackup.dataset.status = backup;
  els.statusBackup.textContent = backup;
  els.plateAuditor.dataset.status = auditor;
  els.statusAuditor.textContent = auditor;

  els.busDelta.textContent = `Δ ${frame.backupRttUs.toFixed(1)}µs`;

  const tripped = Boolean(frame.latched);
  els.annunciator.dataset.state = tripped ? "tripped" : "nominal";
  els.annunciatorText.textContent = tripped ? frame.latchReason || "FAILOVER LATCHED" : "NOMINAL LOCK";
  if (tripped && frame.latchCatchUs !== null) {
    els.catchBadge.textContent = `CAUGHT ${frame.latchCatchUs}µs`;
  } else if (frame.lastRecoveryUs != null) {
    els.catchBadge.textContent = `PHOENIX ${Math.round(frame.lastRecoveryUs)}µs`;
  } else {
    els.catchBadge.textContent = `SLA ${frame.slaLimitUs}µs`;
  }

  if (state.viewMode === "scope") {
    const peak = state.history.reduce((m, f) => Math.max(m, f.backupRttUs), 0);
    els.valPeak.textContent = `${peak.toFixed(1)} / ${frame.slaLimitUs} µs`;
    els.valPeak.classList.toggle("readout-val--amber", peak > frame.slaLimitUs);
  }
}

function renderFaultSwitches() {
  for (const [key, input] of Object.entries(els.switches)) {
    const active = Boolean(state.faults[key]);
    input.checked = active;
    const row = input.closest(".fault-row");
    if (row) row.dataset.armed = String(active);
  }
}

function renderAudit(audit) {
  if (!audit) return;
  state.audit = audit;
  els.auditSamples.textContent = `${audit.ipcSamples} IPC · ${audit.eventCount} EV`;
  els.auditVerdict.textContent = audit.verdict;
  els.auditVerdict.dataset.warn = String(audit.verdict !== "NOMINAL_LOCK");
  els.auditMetrics.textContent = `p50: ${audit.p50Us}µs · p99: ${audit.p99Us}µs · Pulses: ${audit.failoverPulses}`;
  swimlane.setAudit(audit);
}

function renderLedger(entries) {
  if (!entries) return;
  const frag = document.createDocumentFragment();
  for (const e of entries.slice(0, 28)) {
    const li = document.createElement("li");
    li.className = "ledger-entry";
    li.dataset.severity = String(e.severity ?? "NOMINAL");

    const head = document.createElement("div");
    head.className = "ledger-head";

    const left = document.createElement("span");
    left.textContent = `${e.kind ?? "LOG"} · PRIO ${e.priority ?? 0}`;
    const right = document.createElement("span");
    right.textContent = `T+${e.tUs ?? 0}µs`;
    head.append(left, right);

    const msg = document.createElement("div");
    msg.className = "ledger-msg";
    msg.textContent = String(e.message ?? "");

    li.append(head, msg);
    frag.append(li);
  }
  els.ledgerList.replaceChildren(frag);
}

function renderCodelab() {
  els.labProgress.textContent = `${state.completedSteps.size} / ${CODELAB_STEPS.length}`;
  const frag = document.createDocumentFragment();
  CODELAB_STEPS.forEach((step, idx) => {
    const done = state.completedSteps.has(step.id);
    const active = idx === state.activeLabStep;

    const article = document.createElement("article");
    article.className = "codelab-step";
    article.dataset.complete = String(done);
    article.dataset.active = String(active);

    const head = document.createElement("div");
    head.className = "codelab-step-head";
    const titleSpan = document.createElement("span");
    titleSpan.textContent = `${step.stepNum}. ${step.title}`;
    const statusSpan = document.createElement("span");
    statusSpan.textContent = done ? "VERIFIED" : "PENDING";
    head.append(titleSpan, statusSpan);

    const summary = document.createElement("p");
    summary.className = "codelab-body";
    summary.textContent = step.summary;

    const cmd = document.createElement("pre");
    cmd.className = "codelab-cmd";
    cmd.textContent = step.command;

    const exp = document.createElement("p");
    exp.className = "codelab-body";
    const strong = document.createElement("strong");
    strong.textContent = "Expected: ";
    exp.append(strong, document.createTextNode(step.expected));

    article.append(head, summary, cmd, exp);
    frag.append(article);
  });
  els.codelabContainer.replaceChildren(frag);

  // Highlight guided fault switch in Left Control Bay
  const currentStep = CODELAB_STEPS[state.activeLabStep];
  document.querySelectorAll(".fault-row").forEach((row) => {
    row.dataset.guided = String(Boolean(currentStep && row.dataset.fault === currentStep.targetFault));
  });
}

function markLabStepById(stepId) {
  const matchIdx = CODELAB_STEPS.findIndex((s) => s.id === stepId);
  if (matchIdx !== -1) {
    state.completedSteps.add(stepId);
    if (matchIdx >= state.activeLabStep) {
      state.activeLabStep = Math.min(CODELAB_STEPS.length - 1, matchIdx + 1);
    }
    renderCodelab();
  }
}

function markLabStepForFault(faultKey) {
  const matchIdx = CODELAB_STEPS.findIndex((s) => s.targetFault === faultKey);
  if (matchIdx !== -1) {
    state.completedSteps.add(CODELAB_STEPS[matchIdx].id);
    state.activeLabStep = Math.min(CODELAB_STEPS.length - 1, matchIdx + 1);
    renderCodelab();
  }
}

async function postJson(url, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

async function uploadTraceFile(file) {
  if (!file) return;
  const isKev = file.name.toLowerCase().endsWith(".kev");
  els.traceDropwell.dataset.state = "uploading";
  els.dropwellStatus.textContent = `UPLOADING ${file.name}...`;

  try {
    if (isKev) {
      const buf = await file.arrayBuffer();
      const res = await fetch("/api/trace/kev", {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: buf,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Upload failed");
      if (data.audit) {
        renderAudit(data.audit);
        els.traceDropwell.dataset.state = "ready";
        els.dropwellStatus.textContent = `DECODED ${file.name} · ${data.audit.eventCount} EV · ${data.audit.verdict}`;
        markLabStepById("step-swimlane");
      } else if (data.error) {
        els.traceDropwell.dataset.state = "error";
        els.dropwellStatus.textContent = `DECODE ERROR: ${data.error}`;
      } else {
        els.traceDropwell.dataset.state = "ready";
        els.dropwellStatus.textContent = `SAVED ${file.name} (${data.bytes} B) · SDP DECODE UNAVAILABLE`;
      }
    } else {
      const text = await file.text();
      const res = await fetch("/api/trace/ingest", {
        method: "POST",
        headers: { "Content-Type": "text/plain; charset=utf-8" },
        body: text,
      });
      const audit = await res.json();
      if (!res.ok) throw new Error(audit.error || "Ingest failed");
      renderAudit(audit);
      els.traceDropwell.dataset.state = "ready";
      els.dropwellStatus.textContent = `AUDITED ${file.name} · ${audit.eventCount} EV · ${audit.verdict}`;
      markLabStepById("step-swimlane");
    }
  } catch (err) {
    els.traceDropwell.dataset.state = "error";
    els.dropwellStatus.textContent = `ERR: ${err.message}`;
  }
}

// Wire Graticule Mode Bezel Toggle (SCOPE / SWIMLANE)
els.btnViewScope.addEventListener("click", () => setGraticuleView("scope"));
els.btnViewSwimlane.addEventListener("click", () => setGraticuleView("swimlane"));

// Wire Cryptographic Verification Proof Export (.MD / .JSON)
async function exportProof(format) {
  const fmt = format === "json" ? "json" : "md";
  els.proofStatus.textContent = `EXPORTING PROOF (.${fmt.toUpperCase()})...`;
  try {
    const res = await fetch(`/api/proof/export?format=${fmt}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const sha = res.headers.get("X-Vernier-SHA256") || "";
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = fmt === "json" ? "vernier-qnx8-proof.json" : "vernier-qnx8-proof.md";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    els.proofStatus.textContent = sha
      ? `PROOF .${fmt.toUpperCase()} · SHA-256 ${sha.slice(0, 12)}…`
      : `PROOF .${fmt.toUpperCase()} DOWNLOADED`;
  } catch (err) {
    els.proofStatus.textContent = `PROOF EXPORT ERR: ${err.message}`;
  }
}

els.btnExportMd.addEventListener("click", () => exportProof("md"));
els.btnExportJson.addEventListener("click", () => exportProof("json"));

// Wire Compare Linux Bezel Toggle
els.btnCompareLinux.addEventListener("click", () => {
  state.compareLinux = !state.compareLinux;
  els.btnCompareLinux.setAttribute("aria-pressed", String(state.compareLinux));
  els.legendCh4.hidden = !state.compareLinux;
  els.cellLinux.hidden = !state.compareLinux || state.viewMode !== "scope";
  scope.setCompareLinux(state.compareLinux);
  if (state.compareLinux && state.faults.cpu) {
    markLabStepById("step-cpu-linux");
  }
});

// Wire Drag-and-Drop Well & File Picker inside LOG Folio
els.btnPickTrace.addEventListener("click", () => {
  els.traceFileInput.click();
});

els.traceFileInput.addEventListener("change", () => {
  const file = els.traceFileInput.files?.[0];
  if (file) uploadTraceFile(file);
  els.traceFileInput.value = "";
});

["dragenter", "dragover"].forEach((evName) => {
  els.traceDropwell.addEventListener(evName, (e) => {
    e.preventDefault();
    els.traceDropwell.dataset.dragover = "true";
  });
});

["dragleave", "dragend"].forEach((evName) => {
  els.traceDropwell.addEventListener(evName, () => {
    els.traceDropwell.dataset.dragover = "false";
  });
});

els.traceDropwell.addEventListener("drop", (e) => {
  e.preventDefault();
  els.traceDropwell.dataset.dragover = "false";
  const file = e.dataTransfer?.files?.[0];
  if (file) uploadTraceFile(file);
});

// Wire Fault-Injection Switches
for (const [key, input] of Object.entries(els.switches)) {
  input.addEventListener("change", async () => {
    const active = input.checked;
    state.faults[key] = active;
    renderFaultSwitches();
    if (active) markLabStepForFault(key);
    await postJson("/api/fault", { fault: key, active });
  });
}

els.btnReset.addEventListener("click", async () => {
  await postJson("/api/fault", { action: "reset" });
});

els.btnReplay.addEventListener("click", async () => {
  state.mode = "replay";
  els.btnReplay.setAttribute("aria-pressed", "true");
  els.btnLive.setAttribute("aria-pressed", "false");
  await postJson("/api/mode", { mode: "replay" });
});

els.btnLive.addEventListener("click", async () => {
  state.mode = "live_qemu";
  els.btnReplay.setAttribute("aria-pressed", "false");
  els.btnLive.setAttribute("aria-pressed", "true");
  await postJson("/api/mode", { mode: "live_qemu" });
});

els.btnFreeze.addEventListener("click", () => {
  state.frozen = !state.frozen;
  els.btnFreeze.setAttribute("aria-pressed", String(state.frozen));
  els.btnFreeze.textContent = state.frozen ? "Resume Sweep" : "Freeze Sweep";
  scope.setFrozen(state.frozen);
});

els.btnAuditSample.addEventListener("click", async () => {
  const res = await fetch("/api/trace/sample");
  const audit = await res.json();
  renderAudit(audit);
  selectFolio("log");
  markLabStepById("step-baseline");
});

if (els.btnCaptureLive) {
  els.btnCaptureLive.addEventListener("click", async () => {
    const prev = els.btnCaptureLive.textContent;
    els.btnCaptureLive.textContent = "Capturing…";
    els.btnCaptureLive.disabled = true;
    try {
      const res = await fetch("/api/trace/capture", { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Capture failed");
      if (data.audit) {
        renderAudit(data.audit);
        setGraticuleView("swimlane");
        selectFolio("log");
        markLabStepById("step-swimlane");
      } else {
        selectFolio("log");
        if (els.dropwellStatus) {
          els.traceDropwell.dataset.state = data.error ? "error" : "ready";
          els.dropwellStatus.textContent = data.error || "Captured .kev (SDP decode unavailable)";
        }
      }
    } catch (err) {
      selectFolio("log");
      if (els.dropwellStatus) {
        els.traceDropwell.dataset.state = "error";
        els.dropwellStatus.textContent = err?.message || "QNX SSH capture unavailable";
      }
    } finally {
      els.btnCaptureLive.textContent = prev;
      els.btnCaptureLive.disabled = false;
    }
  });
}

// Notched Folio Tabs
function selectFolio(which) {
  const isLog = which === "log";
  els.tabLog.setAttribute("aria-selected", String(isLog));
  els.tabLab.setAttribute("aria-selected", String(!isLog));
  els.sheetLog.hidden = !isLog;
  els.sheetLab.hidden = isLog;
}
els.tabLog.addEventListener("click", () => selectFolio("log"));
els.tabLab.addEventListener("click", () => selectFolio("lab"));

// Live SSE Stream
function connectStream() {
  const es = new EventSource("/api/stream");

  es.addEventListener("init", (ev) => {
    const data = JSON.parse(ev.data);
    state.mode = data.mode;
    state.faults = data.faults;
    state.history = data.history || [];
    state.kernelLog = data.kernelLog || [];

    els.btnReplay.setAttribute("aria-pressed", String(state.mode === "replay"));
    els.btnLive.setAttribute("aria-pressed", String(state.mode === "live_qemu"));
    renderFaultSwitches();
    renderIntegrity(data.latest);
    renderLedger(state.kernelLog);
    renderAudit(data.audit);
    scope.setFrames(state.history);
  });

  es.addEventListener("frame", (ev) => {
    const { frame, faults, kernelLog } = JSON.parse(ev.data);
    state.faults = faults;
    state.history.push(frame);
    if (state.history.length > 240) state.history.shift();
    renderFaultSwitches();
    renderIntegrity(frame);
    if (kernelLog) renderLedger(kernelLog);
    scope.setFrames(state.history);
  });

  es.addEventListener("state", (ev) => {
    const snap = JSON.parse(ev.data);
    state.mode = snap.mode;
    state.faults = snap.faults;
    els.btnReplay.setAttribute("aria-pressed", String(state.mode === "replay"));
    els.btnLive.setAttribute("aria-pressed", String(state.mode === "live_qemu"));
    renderFaultSwitches();
    if (snap.latest) {
      renderIntegrity({
        ...snap.latest,
        latched: snap.latched,
        latchReason: snap.latchReason,
        latchCatchUs: snap.latchCatchUs,
        lastRecoveryUs: snap.lastRecoveryUs,
      });
    }
    renderLedger(snap.kernelLog);
  });

  es.addEventListener("audit", (ev) => {
    renderAudit(JSON.parse(ev.data));
  });
}

renderCodelab();
connectStream();
