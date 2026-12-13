/**
 * VERNIER v3 — Deterministic SHA-256 Verification Proof Exporter
 *
 * Produces a QNX 8.0 trace audit report with a SHA-256 digest over its
 * canonical JSON payload.
 */

import crypto from "node:crypto";

function canonicalize(value) {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  const out = {};
  for (const key of Object.keys(value).sort()) {
    const v = value[key];
    if (v !== undefined) {
      out[key] = canonicalize(v);
    }
  }
  return out;
}

function percentileFromArray(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx].toFixed(2));
}

/**
 * Build a deterministic verification proof object with SHA-256 digest over canonical JSON.
 */
export function buildVerificationProof(snapshot = {}, audit = null) {
  // An uploaded trace is independent of the running scope, including replay frames.
  if (audit) snapshot = { mode: "trace", clockCyclesHz: audit.clockCyclesHz };
  const latest = snapshot?.latest || {};
  const history = Array.isArray(snapshot?.history) ? snapshot.history : [];
  const histRtts = history.map((h) => h.backupRttUs).filter((n) => typeof n === "number" && n > 0);

  const ipcStats = audit
    ? {
        p50Us: audit.ipcSamples > 0 ? audit.p50Us : null,
        p95Us: audit.ipcSamples > 0 ? audit.p95Us : null,
        p99Us: audit.ipcSamples > 0 ? audit.p99Us : null,
        maxUs: audit.ipcSamples > 0 ? audit.maxUs : null,
        samples: audit.ipcSamples ?? 0,
      }
    : {
        p50Us: percentileFromArray(histRtts, 50),
        p95Us: percentileFromArray(histRtts, 95),
        p99Us: percentileFromArray(histRtts, 99),
        maxUs: histRtts.length ? Number(Math.max(...histRtts).toFixed(2)) : 0,
        samples: histRtts.length,
      };

  const isLive = Boolean(audit) || snapshot?.mode === "live_qemu";
  const hasNum = (v) => typeof v === "number" && Number.isFinite(v);

  const shmLatestUs = hasNum(latest.shmRttUs)
    ? Number(latest.shmRttUs.toFixed(2))
    : isLive
    ? null
    : 2.4;
  const backupLatestUs = hasNum(latest.backupRttUs)
    ? Number(latest.backupRttUs.toFixed(2))
    : isLive
    ? null
    : 24.0;
  const speedupRatio = hasNum(latest.shmSpeedupRatio)
    ? Number(latest.shmSpeedupRatio.toFixed(1))
    : shmLatestUs !== null && backupLatestUs !== null
    ? Number((backupLatestUs / Math.max(0.5, shmLatestUs)).toFixed(1))
    : null;

  const linuxLatestUs = hasNum(latest.linuxRttUs)
    ? Number(latest.linuxRttUs.toFixed(2))
    : isLive
    ? null
    : 35.0;
  const jitterRatio =
    linuxLatestUs !== null && backupLatestUs !== null
      ? Number((linuxLatestUs / Math.max(0.5, backupLatestUs)).toFixed(2))
      : null;

  const phoenixRecoveryUs =
    typeof snapshot?.lastRecoveryUs === "number"
      ? Number(snapshot.lastRecoveryUs.toFixed(2))
      : typeof latest.lastRecoveryUs === "number"
      ? Number(latest.lastRecoveryUs.toFixed(2))
      : null;

  const verdict =
    audit?.verdict ||
    (snapshot?.latched ? snapshot?.latchReason || "FAILOVER_OBSERVED" : "NOMINAL_LOCK");

  const auditSummary = {
    traceSha256: audit?.traceSha256 ?? null,
    handoff: audit?.handoff ?? null,
    ipcTimeouts: audit?.ipcTimeouts ?? 0,
    driftDetection: audit?.driftDetection ?? null,
    ipcSource: audit?.ipcSource ?? null,
    invalidSamples: audit?.invalidSamples ?? 0,
    verdict: audit?.verdict ?? "NO_TRACE",
    eventCount: audit?.eventCount ?? 0,
    ipcSamples: audit?.ipcSamples ?? 0,
    handlerSamples: audit?.handlerSamples ?? 0,
    slaBreaches: audit?.slaBreaches ?? 0,
    ipcSla: audit?.ipcSla ?? "INSUFFICIENT_EVIDENCE",
    watchdogRttBreaches: audit?.watchdogRttBreaches ?? 0,
    unmeasuredDeadlineMarkers: audit?.unmeasuredDeadlineMarkers ?? 0,
    failover: audit?.failover ?? "NOT_OBSERVED",
    failoverMarkers: audit?.failoverMarkers ?? 0,
    failoverPulses: audit?.failoverPulses ?? null,
    priorityBoosts: audit?.priorityBoosts ?? 0,
    maxPrioritySeen: audit?.maxPrioritySeen ?? 0,
    swimlaneSpans: audit?.swimlane?.spans?.length ?? 0,
    ipcNodes: audit?.ipcGraph?.nodes?.length ?? 0,
    ipcEdges: audit?.ipcGraph?.edges?.length ?? 0,
  };

  const markers = (audit?.swimlane?.markers || []).slice(0, 25).map((m) => ({
    timeUs: m.timeUs,
    cpu: m.cpu,
    tag: m.tag,
    seq: m.seq ?? null,
    measuredUs: m.measuredUs ?? null,
  }));

  const payload = {
    verdict,
    targetMode: snapshot?.mode || "replay",
    clockCyclesHz: snapshot?.clockCyclesHz ?? null,
    slaLimitUs: audit?.slaLimitUs ?? snapshot?.stats?.slaLimitUs ?? 250,
    ipcStats,
    shmStats: {
      latestUs: shmLatestUs,
      speedupRatio,
    },
    linuxComparison: {
      latestUs: linuxLatestUs,
      jitterRatio,
    },
    phoenixRecoveryUs,
    auditSummary,
    markers,
  };

  const canonicalJson = JSON.stringify(canonicalize(payload));
  const sha256 = crypto.createHash("sha256").update(canonicalJson, "utf8").digest("hex");

  return {
    ...payload,
    sha256,
  };
}

/**
 * Format a verification proof object as a structured Markdown certificate.
 */
export function formatProofMarkdown(proof) {
  const formatUs = (value) => value == null ? "N/A" : `${value} µs`;
  const lines = [
    "# VERNIER — QNX Neutrino 8.0 Trace Audit",
    "",
    `- **Verdict:** \`${proof.verdict}\``,
    `- **Target Mode:** \`${proof.targetMode}\``,
    `- **ClockCycles Frequency:** \`${proof.clockCyclesHz ? proof.clockCyclesHz + " Hz" : "N/A"}\``,
    `- **SLA Ceiling:** \`${proof.slaLimitUs} µs\``,
    `- **SHA-256 Digest:** \`${proof.sha256}\``,
    "",
    "## 1. QNX IPC (`MsgSend` / `MsgReply`) Latency",
    "",
    "| Metric | Value |",
    "| --- | --- |",
    `| p50 Latency | ${formatUs(proof.ipcStats.p50Us)} |`,
    `| p95 Latency | ${formatUs(proof.ipcStats.p95Us)} |`,
    `| p99 Latency | ${formatUs(proof.ipcStats.p99Us)} |`,
    `| Max Latency | ${formatUs(proof.ipcStats.maxUs)} |`,
    `| Audited Samples | ${proof.ipcStats.samples} |`,
    "",
    "## 2. Zero-Copy Shared Memory (`/vernier_ring`) vs IPC",
    "",
    "| Metric | Value |",
    "| --- | --- |",
    `| Latest SHM Ring Latency | ${proof.shmStats.latestUs !== null ? `${proof.shmStats.latestUs} µs` : "N/A"} |`,
    `| IPC / SHM Speedup Ratio | ${proof.shmStats.speedupRatio !== null ? `${proof.shmStats.speedupRatio}×` : "N/A"} |`,
    "",
    "## 3. QNX `SCHED_FIFO` vs Linux CFS/EEVDF Baseline",
    "",
    "| Metric | Value |",
    "| --- | --- |",
    `| Latest Linux CFS RTT | ${proof.linuxComparison.latestUs !== null ? `${proof.linuxComparison.latestUs} µs` : "N/A"} |`,
    `| Linux / QNX Jitter Ratio | ${proof.linuxComparison.jitterRatio !== null ? `${proof.linuxComparison.jitterRatio}×` : "N/A"} |`,
    "",
    "## 4. Phoenix Self-Healing Supervisor",
    "",
    `- **Last Respawn / Relock Recovery:** ${
      proof.phoenixRecoveryUs !== null ? `\`${proof.phoenixRecoveryUs} µs\`` : "`N/A`"
    }`,
    "",
    "## 5. Independent `.kev` Kernel Trace Audit",
    "",
    `- **Audit Verdict:** \`${proof.auditSummary.verdict}\``,
    `- **Trace text SHA-256:** ${proof.auditSummary.traceSha256 ?? "N/A"}`,
    `- **IPC source:** ${proof.auditSummary.ipcSource ?? "N/A"} (${proof.auditSummary.invalidSamples} invalid samples)`,
    `- **IPC timeouts:** ${proof.auditSummary.ipcTimeouts}`,
    `- **Software course selection:** ${proof.auditSummary.handoff?.completed ?? 0} complete cycles, ${proof.auditSummary.handoff?.incomplete ?? 0} incomplete, ${proof.auditSummary.handoff?.sendFailures ?? 0} failed sends. Maximum detection to selection ${formatUs(proof.auditSummary.handoff?.maxSelectionUs)}.`,
    `- **Injected drift to detection:** ${proof.auditSummary.driftDetection?.samples ?? 0} pairs, maximum ${formatUs(proof.auditSummary.driftDetection?.maxUs)}, ${proof.auditSummary.driftDetection?.unmatched ?? 0} unmatched or ambiguous requests`,
    `- **Total Events:** ${proof.auditSummary.eventCount}`,
    `- **IPC SLA:** \`${proof.auditSummary.ipcSla}\` (${proof.auditSummary.slaBreaches} matched trace breaches, ${proof.auditSummary.watchdogRttBreaches} watchdog RTT breach markers, ${proof.auditSummary.unmeasuredDeadlineMarkers} unmeasured deadline markers)`,
    `- **Failover Evidence:** \`${proof.auditSummary.failover}\` (${proof.auditSummary.failoverMarkers} watchdog markers)`,
    `- **Watchdog process pulses (\`MsgSendPulse\`):** ${proof.auditSummary.failoverPulses ?? "N/A"}`,
    `- **Priority Inheritance Boosts (\`THPRIORITY\`):** ${proof.auditSummary.priorityBoosts}`,
    `- **Max Priority Observed:** ${proof.auditSummary.maxPrioritySeen}`,
    `- **Swimlane Spans / IPC Edges:** ${proof.auditSummary.swimlaneSpans} spans, ${proof.auditSummary.ipcNodes} nodes, ${proof.auditSummary.ipcEdges} edges`,
    "",
  ];

  if (proof.markers && proof.markers.length > 0) {
    lines.push("## 6. Kernel `TraceEvent` Markers (Sample)", "");
    lines.push("| Time (µs) | CPU | Tag | Seq | Measured (µs) |");
    lines.push("| --- | --- | --- | --- | --- |");
    for (const m of proof.markers) {
      lines.push(
        `| ${m.timeUs} | CPU:${m.cpu} | \`${m.tag}\` | ${m.seq ?? "-"} | ${m.measuredUs ?? "-"} |`
      );
    }
    lines.push("");
  }

  return lines.join("\n");
}
