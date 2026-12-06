import { CODELAB_STEPS } from "./codelab-data.mjs";
import { ScopeCanvas } from "./scope-canvas.mjs";

const state = {
  mode: "replay",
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
  btnFreeze: document.getElementById("btn-freeze"),
  btnAuditSample: document.getElementById("btn-audit-sample"),
  valRtt: document.getElementById("val-rtt"),
  valDrift: document.getElementById("val-drift"),
  valPrio: document.getElementById("val-prio"),
  valPeak: document.getElementById("val-peak"),
  cursorHint: document.getElementById("cursor-hint"),
  tabLog: document.getElementById("tab-log"),
  tabLab: document.getElementById("tab-lab"),
  sheetLog: document.getElementById("sheet-log"),
  sheetLab: document.getElementById("sheet-lab"),
  auditSamples: document.getElementById("audit-samples"),
  auditVerdict: document.getElementById("audit-verdict"),
  auditMetrics: document.getElementById("audit-metrics"),
  ledgerList: document.getElementById("ledger-list"),
  codelabContainer: document.getElementById("codelab-container"),
  labProgress: document.getElementById("lab-progress"),
};

const scope = new ScopeCanvas(document.getElementById("scope-canvas"), (sample, isPinned) => {
  if (!sample) return;
  els.valRtt.textContent = `${sample.backupRttUs.toFixed(2)} µs`;
  els.valRtt.classList.toggle("readout-val--amber", sample.backupRttUs > sample.slaLimitUs || sample.pulseFired);

  els.valDrift.textContent = `${sample.drift.toFixed(4)} rad`;
  els.valDrift.classList.toggle("readout-val--amber", sample.drift > sample.driftLimit);

  els.valPrio.textContent = `PRIO ${sample.activePriority}`;
  els.cursorHint.textContent = isPinned
    ? `LOCKED CURSOR · SEQ #${sample.seq} · T=${sample.tUs}µs (ESC TO LIVE)`
    : "SCRUB GRATICULE FOR Δt VERNIER CURSOR";
});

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
  els.catchBadge.textContent = tripped && frame.latchCatchUs !== null
    ? `CAUGHT ${frame.latchCatchUs}µs`
    : `SLA ${frame.slaLimitUs}µs`;

  const peak = state.history.reduce((m, f) => Math.max(m, f.backupRttUs), 0);
  els.valPeak.textContent = `${peak.toFixed(1)} / ${frame.slaLimitUs} µs`;
  els.valPeak.classList.toggle("readout-val--amber", peak > frame.slaLimitUs);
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
}

function renderLedger(entries) {
  if (!entries) return;
  els.ledgerList.innerHTML = entries
    .slice(0, 28)
    .map(
      (e) => `
      <li class="ledger-entry" data-severity="${e.severity}">
        <div class="ledger-head">
          <span>${e.kind} · PRIO ${e.priority}</span>
          <span>T+${e.tUs}µs</span>
        </div>
        <div class="ledger-msg">${e.message}</div>
      </li>`
    )
    .join("");
}

function renderCodelab() {
  els.labProgress.textContent = `${state.completedSteps.size} / ${CODELAB_STEPS.length}`;
  els.codelabContainer.innerHTML = CODELAB_STEPS.map((step, idx) => {
    const done = state.completedSteps.has(step.id);
    const active = idx === state.activeLabStep;
    return `
      <article class="codelab-step" data-complete="${done}" data-active="${active}">
        <div class="codelab-step-head">
          <span>${step.stepNum}. ${step.title}</span>
          <span>${done ? "VERIFIED" : "PENDING"}</span>
        </div>
        <p class="codelab-body">${step.summary}</p>
        <pre class="codelab-cmd">${step.command}</pre>
        <p class="codelab-body"><strong>Expected:</strong> ${step.expected}</p>
      </article>
    `;
  }).join("");

  // Highlight guided fault switch in Left Control Bay
  const currentStep = CODELAB_STEPS[state.activeLabStep];
  document.querySelectorAll(".fault-row").forEach((row) => {
    row.dataset.guided = String(Boolean(currentStep && row.dataset.fault === currentStep.targetFault));
  });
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
  state.completedSteps.add("step-baseline");
  if (state.activeLabStep === 0) state.activeLabStep = 1;
  renderCodelab();
});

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
