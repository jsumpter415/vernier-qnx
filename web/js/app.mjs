import { attachRuns } from "./runs.mjs";
import { CODELAB_STEPS } from "./codelab-data.mjs";
import { ScopeCanvas } from "./scope-canvas.mjs";
import { SwimlaneCanvas } from "./swimlane-canvas.mjs";

const state = {
  mode: "replay",
  lastLivePacketAt: null,
  streamConnected: false,
  viewMode: "scope", // "scope" | "swimlane"
  compareLinux: false,
  faults: { cpu: false, prio: false, drift: false, kill: false },
  history: [],
  kernelLog: [],
  audit: null,
  frozen: false,
  completedSteps: new Set(),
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
  controlStatus: document.getElementById("control-status"),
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
  if (state.viewMode !== "scope" || !sample || !hasCurrentTelemetry()) return;
  els.valRtt.textContent = `${sample.backupRttUs.toFixed(2)} µs`;
  els.valRtt.classList.toggle("readout-val--amber", sample.backupRttUs > sample.slaLimitUs || sample.pulseFired);

  els.valDrift.textContent = sample.drift == null ? "—" : `${sample.drift.toFixed(4)} rad`;
  els.valDrift.classList.toggle("readout-val--amber", sample.drift > sample.driftLimit);

  els.valPrio.textContent = sample.activePriority == null ? "—" : `PRIO ${sample.activePriority}`;

  if (els.valShm) {
    const shmUs = Number(sample.shmRttUs ?? 0);
    const ratio = Number(sample.shmSpeedupRatio ?? (shmUs > 0 ? sample.backupRttUs / shmUs : 0));
    els.valShm.textContent = shmUs > 0 ? `${shmUs.toFixed(2)} µs · ${ratio.toFixed(1)}×` : "—";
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
    ? `LOCKED CURSOR · SEQ #${sample.seq}${sample.tUs == null ? "" : " · simulated T=" + sample.tUs + "µs"} (ESC TO LIVE)`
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
    if (!hasCurrentTelemetry()) renderUnavailableTelemetry();
    else updateScopeReadouts(state.history.at(-1), false);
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

function renderUnavailableTelemetry() {
  const message = !state.streamConnected ? "Recorder disconnected"
    : state.lastLivePacketAt ? "Live telemetry stale" : "Waiting for QNX target";
  els.clockHz.textContent = "—";
  els.annunciator.dataset.state = "waiting";
  els.annunciatorText.textContent = message;
  els.catchBadge.textContent = "No current telemetry";
  els.busDelta.textContent = "Δ —";
  for (const [plate, label] of [
    [els.platePrimary, els.statusPrimary],
    [els.plateBackup, els.statusBackup],
    [els.plateAuditor, els.statusAuditor],
  ]) {
    plate.dataset.status = "OFFLINE";
    label.textContent = "—";
  }
  if (state.viewMode === "scope") {
    for (const label of [els.valRtt, els.valDrift, els.valPrio, els.valPeak, els.valShm, els.valLinux]) {
      label.textContent = "—";
    }
  }
  scope.setFrames([]);
}

function hasCurrentTelemetry() {
  return state.streamConnected && (state.mode === "replay" ||
    (state.lastLivePacketAt !== null && Date.now() - state.lastLivePacketAt < 2000));
}

function renderIntegrity(frame) {
  if (!hasCurrentTelemetry()) {
    renderUnavailableTelemetry();
    return;
  }
  if (!frame) return;
  els.clockHz.textContent = state.mode === "replay" ? "Replay" : "Live";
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

const runs = attachRuns(readDownload);

function renderAudit(audit, origin) {
  if (!audit) return;
  if (state.audit?.traceSha256 !== audit.traceSha256) {
    els.proofStatus.textContent = `Current trace · SHA-256 ${audit.traceSha256.slice(0, 12)}…`;
  }
  state.audit = audit;
  document.getElementById("audit-source").textContent = audit.trainingSample
    ? "Training trace · independent of the scope"
    : "Selected trace · independent of the scope";
  runs.show(audit.traceSha256, false, audit.trainingSample ? "Training trace" : origin);
  els.auditSamples.textContent = `${audit.ipcSamples} IPC samples · ${audit.eventCount} events`;
  els.auditVerdict.textContent = {
    PASS: "IPC within limit",
    FAIL: "IPC limit exceeded",
    INSUFFICIENT_EVIDENCE: "Insufficient IPC timing evidence",
  }[audit.ipcSla] ?? "Audit status unavailable";
  els.auditVerdict.dataset.warn = String(audit.ipcSla !== "PASS");
  const timing = audit.ipcSamples > 0 ? `p50 ${audit.p50Us} µs · p99 ${audit.p99Us} µs · limit ${audit.slaLimitUs} µs` : "No matched IPC samples";
  const failover = audit.failover === "SOFTWARE_SELECTION_OBSERVED"
    ? `Backup output selected within ${audit.handoff.maxSelectionUs} µs of detection in this trace.`
    : audit.failover === "INCOMPLETE_HANDOFF" ? "Some backup transitions could not be verified."
    : audit.failoverMarkers > 0 ? "Failover observed. Catch time unverified." : "No watchdog failover marker observed.";
  const watchdog = audit.watchdogRttBreaches > 0
    ? ` The watchdog reported ${audit.watchdogRttBreaches} IPC deadline misses above the limit.` : "";
  const unmeasured = audit.unmeasuredDeadlineMarkers > 0
    ? " Some watchdog deadline markers lack an RTT measurement." : "";
  const drift = audit.driftDetection;
  const detection = drift?.samples ? ` Drift detected in up to ${drift.maxUs} µs across ${drift.samples} paired samples.` : "";
  const gaps = drift?.unmatched ? ` ${drift.unmatched} drift requests could not be paired.` : "";
  const invalid = audit.invalidSamples ? ` ${audit.invalidSamples} invalid round-trip measurements.` : "";
  const h = audit.handoff;
  const cycles = h && (h.completed || h.incomplete)
    ? ` Software backup and return to primary — ${h.completed} complete, ${h.incomplete} incomplete.` : "";
  if (h?.incomplete || drift?.unmatched) {
    els.auditVerdict.dataset.warn = "true";
    els.auditVerdict.textContent += " · Incomplete fault evidence";
  }
  const timeouts = audit.ipcTimeouts ? ` ${audit.ipcTimeouts} requests timed out.` : "";
  els.auditMetrics.textContent = `${timing}. ${failover}${watchdog}${unmeasured}${detection}${gaps}${invalid}${cycles}${timeouts}`;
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
    right.textContent = e.tUs == null ? "LIVE" : `T+${e.tUs}µs`;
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
    statusSpan.textContent = done ? "REVIEWED" : "OPEN";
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

    const review = document.createElement("button");
    review.type = "button";
    review.className = "bezel-btn";
    review.dataset.step = step.id;
    review.textContent = done ? "Undo review" : "Mark as reviewed";
    review.setAttribute("aria-label", review.textContent + " · " + step.title);
    review.addEventListener("click", () => {
      if (done) {
        state.completedSteps.delete(step.id);
        state.activeLabStep = idx;
        renderCodelab();
      } else markLabStepById(step.id, true);
      els.codelabContainer.querySelector(`[data-step="${step.id}"]`).focus({ preventScroll: true });
    });
    article.append(head, summary, cmd, exp, review);
    frag.append(article);
  });
  els.codelabContainer.replaceChildren(frag);

  // Highlight guided fault switch in Left Control Bay
  const currentStep = CODELAB_STEPS[state.activeLabStep];
  document.querySelectorAll(".fault-row").forEach((row) => {
    row.dataset.guided = String(Boolean(currentStep && row.dataset.fault === currentStep.targetFault));
  });
}

function markLabStepById(stepId, reviewed = false) {
  const matchIdx = CODELAB_STEPS.findIndex((s) => s.id === stepId);
  if (matchIdx !== -1) {
    if (reviewed) state.completedSteps.add(stepId);
    if (matchIdx >= state.activeLabStep) {
      state.activeLabStep = Math.min(CODELAB_STEPS.length - 1, matchIdx + 1);
    }
    renderCodelab();
  }
}

function markLabStepForFault(faultKey) {
  const matchIdx = CODELAB_STEPS.findIndex((s) => s.targetFault === faultKey);
  if (matchIdx !== -1) {
    // Operating a switch only highlights the exercise. Review is explicit.
    state.activeLabStep = Math.min(CODELAB_STEPS.length - 1, matchIdx + 1);
    renderCodelab();
  }
}

async function sendControl(url, body, errorMessage) {
  els.controlStatus.textContent = "";
  els.controlStatus.hidden = true;
  try {
    const snap = await postJson(url, url === "/api/fault" ? { ...body, mode: state.mode } : body);
    // Connected clients apply ordered state events. A delayed HTTP reply can
    // otherwise overwrite a newer mode or fault state received over the stream.
    if (!state.streamConnected) applySnapshot(snap);
    return true;
  } catch (error) {
    els.controlStatus.hidden = false;
    els.controlStatus.textContent = error.status === 409
      ? "Recorder mode changed. Check the selected target before retrying." : errorMessage;
    return false;
  }
}

async function postJson(url, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw Object.assign(new Error("Recorder unavailable"), { status: res.status });
  return data;
}

async function uploadTraceFile(file) {
  if (!file) return;
  runs.pending();
  els.proofStatus.textContent = "The previous result remains until this trace is audited.";
  if (file.size > 32 * 1024 * 1024) {
    els.traceDropwell.dataset.state = "error";
    els.dropwellStatus.textContent = "Choose a trace of 32 MB or less.";
    runs.finish(state.audit?.traceSha256);
    return;
  }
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
        renderAudit(data.audit, "Imported file");
        els.traceDropwell.dataset.state = "ready";
        els.dropwellStatus.textContent = `DECODED ${file.name} · ${data.audit.eventCount} events`;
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
      renderAudit(audit, "Imported file");
      els.traceDropwell.dataset.state = "ready";
      els.dropwellStatus.textContent = `AUDITED ${file.name} · ${audit.eventCount} events`;
      markLabStepById("step-swimlane");
    }
  } catch (err) {
    els.traceDropwell.dataset.state = "error";
    els.dropwellStatus.textContent = `ERR: ${err.message}`;
  } finally {
    runs.finish(state.audit?.traceSha256);
  }
}

// Wire Graticule Mode Bezel Toggle (SCOPE / SWIMLANE)
els.btnViewScope.addEventListener("click", () => setGraticuleView("scope"));
els.btnViewSwimlane.addEventListener("click", () => setGraticuleView("swimlane"));

// Wire Cryptographic Verification Proof Export (.MD / .JSON)
// Never replay mutations. Retry a dropped GET with the same trace identity.
async function readDownload(url) {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
      if (!response.ok) return { response };
      return { response, blob: await response.blob() };
    } catch (error) {
      const transient = error instanceof TypeError || ["NetworkError", "TimeoutError"].includes(error?.name);
      if (attempt === 2 || !transient) throw error;
      await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)));
    }
  }
}

async function exportProof(format) {
  const fmt = format === "json" ? "json" : "md";
  const trace = state.audit?.traceSha256;
  if (!trace) return;
  els.proofStatus.textContent = `Preparing audit (.${fmt.toUpperCase()})...`;
  try {
    const { response: res, blob } = await readDownload(`/api/proof/export?format=${fmt}&trace=${trace}`);
    if (res.status === 409) throw new Error("The trace changed. Review the new result and retry.");
    if (!res.ok) throw new Error("Download failed. Please retry.");
    const sha = res.headers.get("X-Vernier-SHA256") || "";
    if (trace !== state.audit?.traceSha256) throw new Error("The recording changed. Review it before downloading.");
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = fmt === "json" ? "vernier-qnx8-proof.json" : "vernier-qnx8-proof.md";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    els.proofStatus.textContent = sha
      ? `AUDIT .${fmt.toUpperCase()} · SHA-256 ${sha.slice(0, 12)}…`
      : `AUDIT .${fmt.toUpperCase()} DOWNLOADED`;
  } catch (err) {
    els.proofStatus.textContent = `Download failed. ${err.message}`;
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
    const applied = await sendControl("/api/fault", { fault: key, active }, "Fault switch update failed. Try again.");
    if (!applied) renderFaultSwitches();
    if (applied && active) markLabStepForFault(key);
  });
}

els.btnReset.addEventListener("click", async () => {
  await sendControl("/api/fault", { action: "reset" }, "Reset failed. Try again.");
});

for (const [button, mode] of [[els.btnReplay, "replay"], [els.btnLive, "live_qemu"]]) {
  button.addEventListener("click", async () => {
    await sendControl("/api/mode", { mode }, "Mode change failed. Try again.");
  });
}

els.btnFreeze.addEventListener("click", () => {
  state.frozen = !state.frozen;
  els.btnFreeze.setAttribute("aria-pressed", String(state.frozen));
  els.btnFreeze.textContent = state.frozen ? "Resume Sweep" : "Freeze Sweep";
  scope.setFrozen(state.frozen);
  if (!state.frozen) renderIntegrity(state.history.at(-1));
});

els.btnAuditSample.addEventListener("click", async () => {
  selectFolio("log");
  els.auditVerdict.scrollIntoView({ block: "nearest" });
  try {
    runs.pending();
    const res = await fetch("/api/trace/sample", { method: "POST" });
    if (!res.ok) throw new Error("Sample unavailable");
    renderAudit(await res.json(), "Bundled sample");
    els.dropwellStatus.textContent = "Showing the bundled sample trace.";
    markLabStepById("step-baseline");
  } catch {
    els.dropwellStatus.textContent = "Could not load the sample. Try again or import a trace.";
  } finally {
    runs.finish(state.audit?.traceSha256);
  }
});

if (els.btnCaptureLive) {
  els.btnCaptureLive.addEventListener("click", async () => {
    const prev = els.btnCaptureLive.textContent;
    els.btnCaptureLive.textContent = "Capturing…";
    els.btnCaptureLive.disabled = true;
    try {
      runs.pending();
      const res = await fetch("/api/trace/capture", { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Capture failed");
      if (data.audit) {
        renderAudit(data.audit, "Target capture");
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
      runs.finish(state.audit?.traceSha256);
      els.btnCaptureLive.textContent = prev;
      els.btnCaptureLive.disabled = false;
    }
  });
}

// Notched Folio Tabs
const tabs = [...document.querySelectorAll(".folio-tabs [role=tab]")];
function selectFolio(which) {
  for (const tab of tabs) {
    const active = tab.id === "tab-" + which;
    tab.setAttribute("aria-selected", String(active));
    tab.tabIndex = active ? 0 : -1;
    document.getElementById(tab.getAttribute("aria-controls")).hidden = !active;
  }
}
const compact = matchMedia("(max-width: 68rem)");
function orientTabs() {
  tabs[0].parentElement.setAttribute("aria-orientation", compact.matches ? "horizontal" : "vertical");
}
orientTabs();
compact.addEventListener("change", orientTabs);
tabs.forEach((tab, index) => {
  tab.addEventListener("click", () => selectFolio(tab.id.slice(4)));
  tab.addEventListener("keydown", event => {
    const next = (index + 1) % tabs.length;
    const prev = (index + tabs.length - 1) % tabs.length;
    const destination = { ArrowRight: next, ArrowDown: next, ArrowLeft: prev,
      ArrowUp: prev, Home: 0, End: tabs.length - 1 }[event.key];
    if (destination === undefined) return;
    event.preventDefault();
    tabs[destination].focus();
    tabs[destination].click();
  });
});

function applySnapshot(snap) {
  if (state.mode !== snap.mode && state.frozen) {
    state.frozen = false;
    els.btnFreeze.setAttribute("aria-pressed", "false");
    els.btnFreeze.textContent = "Freeze Sweep";
    scope.setFrozen(false);
  }
  state.mode = snap.mode;
  document.getElementById("ledger-source").textContent = snap.mode === "replay" ? "REPLAY" : "QNX";
  state.faults = snap.faults;
  state.history = snap.history || [];
  state.lastLivePacketAt = snap.lastLivePacketAt;
  els.btnReplay.setAttribute("aria-pressed", String(state.mode === "replay"));
  els.btnLive.setAttribute("aria-pressed", String(state.mode === "live_qemu"));
  renderFaultSwitches();
  renderLedger(snap.kernelLog);
  scope.setFrames(state.history);
  renderIntegrity(snap.latest ? {
    ...snap.latest,
    latched: snap.latched,
    latchReason: snap.latchReason,
    latchCatchUs: snap.latchCatchUs,
    lastRecoveryUs: snap.lastRecoveryUs,
  } : null);
}

function connectStream() {
  const es = new EventSource("/api/stream");
  es.addEventListener("init", (ev) => {
    const snap = JSON.parse(ev.data);
    state.streamConnected = true;
    applySnapshot(snap);
    renderAudit(snap.audit);
  });

  es.addEventListener("error", () => {
    state.streamConnected = false;
    renderUnavailableTelemetry();
  });

  es.addEventListener("frame", (ev) => {
    const { frame, faults, kernelLog } = JSON.parse(ev.data);
    if (frame.source !== state.mode) return;
    if (state.mode === "live_qemu") state.lastLivePacketAt = frame.ts;
    state.faults = faults;
    state.history.push(frame);
    if (state.history.length > 240) state.history.shift();
    renderFaultSwitches();
    if (kernelLog) renderLedger(kernelLog);
    scope.setFrames(state.history);
    renderIntegrity(frame);
  });

  es.addEventListener("state", (ev) => applySnapshot(JSON.parse(ev.data)));
  es.addEventListener("audit", (ev) => renderAudit(JSON.parse(ev.data)));

  setInterval(() => {
    if (state.mode === "live_qemu" && state.lastLivePacketAt &&
        Date.now() - state.lastLivePacketAt >= 2000 && els.annunciator.dataset.state !== "waiting") {
      renderUnavailableTelemetry();
    }
  }, 250);
}

renderCodelab();
connectStream();
