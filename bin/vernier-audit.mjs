#!/usr/bin/env node
/**
 * vernier-audit — CI/CD CLI for QNX Neutrino 8.0 `traceprinter` SLA Auditing
 *
 * Usage:
 *   vernier-audit <trace.txt> [--sla 250] [--proof-out vernier-proof.md]
 *
 * Exit codes:
 *   0 — observed IPC samples stayed within the SLA
 *   1 — IPC SLA breach, insufficient IPC evidence, or invalid input
 */

import fs from "node:fs";
import path from "node:path";

import { auditQnxTrace, SLA_DEADLINE_US } from "../server/trace-parser.mjs";
import { buildVerificationProof, formatProofMarkdown } from "../server/proof-export.mjs";

function parseArgs(argv) {
  const opts = { file: null, sla: SLA_DEADLINE_US, proofOut: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--sla") {
      if (i + 1 >= argv.length) {
        console.error("ERROR: --sla requires a positive numeric value in microseconds");
        process.exit(1);
      }
      opts.sla = Number(argv[++i]);
      if (!Number.isFinite(opts.sla) || opts.sla <= 0) {
        console.error(`ERROR: Invalid --sla value: ${argv[i]} (must be a positive number)`);
        process.exit(1);
      }
    } else if (a === "--proof-out") {
      if (i + 1 >= argv.length) {
        console.error("ERROR: --proof-out requires a file path");
        process.exit(1);
      }
      opts.proofOut = argv[++i];
    } else if (a === "--json") {
      opts.json = true;
    } else if (!a.startsWith("--") && !opts.file) {
      opts.file = a;
    }
  }
  return opts;
}

function renderHistogram(values, slaUs) {
  const b3 = slaUs;
  const b1 = Number((b3 * 0.2).toPrecision(10));
  const b2 = Number((b3 * 0.6).toPrecision(10));
  const buckets = [
    { label: `0–${b1} µs`.padStart(10), max: b1, count: 0 },
    { label: `${b1}–${b2} µs`.padStart(10), max: b2, count: 0 },
    { label: `${b2}–${b3} µs`.padStart(10), max: b3, count: 0 },
    { label: `>${b3} µs`.padStart(10), max: Infinity, count: 0 },
  ];

  for (const value of values) {
    const bucket = buckets.find((item) => value <= item.max);
    bucket.count++;
  }

  const maxCount = Math.max(1, ...buckets.map((b) => b.count));
  return buckets
    .map((b) => {
      const barLen = Math.round((b.count / maxCount) * 24);
      const bar = "█".repeat(barLen).padEnd(24, "░");
      return `  ${b.label} | ${bar} | ${b.count}`;
    })
    .join("\n");
}

const opts = parseArgs(process.argv.slice(2));
if (!opts.file) {
  console.error("Usage: vernier-audit <traceprinter.txt> [--sla 250] [--proof-out proof.md] [--json]");
  process.exit(1);
}

const fullPath = path.resolve(process.cwd(), opts.file);
if (!fs.existsSync(fullPath)) {
  console.error(`ERROR: Trace file not found: ${fullPath}`);
  process.exit(1);
}

const text = fs.readFileSync(fullPath, "utf8");
const audit = auditQnxTrace(text, { slaUs: opts.sla, includeIpcLatencies: !opts.json });
if (audit.eventCount === 0) {
  console.error(`ERROR: No parseable QNX traceprinter events found in ${fullPath}`);
  process.exit(1);
}
const proof = buildVerificationProof(
  {},
  audit
);

if (opts.proofOut) {
  const outPath = path.resolve(process.cwd(), opts.proofOut);
  const content = outPath.endsWith(".json")
    ? JSON.stringify(proof, null, 2)
    : formatProofMarkdown(proof);
  fs.writeFileSync(outPath, content, "utf8");
}

if (opts.json) {
  console.log(JSON.stringify(proof, null, 2));
} else {
  console.log("============================================================");
  console.log(" VERNIER — QNX 8.0 CI/CD Determinism Audit");
  console.log("============================================================");
  console.log(` Trace File : ${path.basename(fullPath)}`);
  console.log(` Verdict    : ${audit.verdict}`);
  console.log(` Events     : ${audit.eventCount} total | ${audit.ipcSamples} IPC | ${audit.handlerSamples} handler`);
  const latency = audit.ipcSamples > 0
    ? `p50=${audit.p50Us}µs | p95=${audit.p95Us}µs | p99=${audit.p99Us}µs | max=${audit.maxUs}µs`
    : "No unambiguous IPC samples";
  console.log(` Latency    : ${latency} (SLA=${opts.sla}µs)`);
  console.log(` IPC SLA    : ${audit.ipcSla} (${audit.slaBreaches} matched trace breaches, ${audit.watchdogRttBreaches} watchdog RTT breach markers, ${audit.unmeasuredDeadlineMarkers} unmeasured deadline markers)`);
  console.log(` Failover   : ${audit.failover} (${audit.failoverMarkers} watchdog markers, ${audit.failoverPulses ?? "unknown"} watchdog process pulse events)`);
  const { completed, incomplete, maxSelectionUs } = audit.handoff;
  console.log(` Software   : ${completed} complete selection cycles, ${incomplete} incomplete, detection to selection max ${maxSelectionUs ?? "N/A"} µs, ${audit.ipcTimeouts} IPC timeouts`);
  const drift = audit.driftDetection;
  console.log(` Drift      : ${drift.samples} injection-to-detection pairs, ${drift.unmatched} unmatched, max ${drift.maxUs ?? "N/A"} µs`);
  console.log(` Priority   : ${audit.priorityBoosts} inheritance boosts`);
  console.log(` SHA-256    : ${proof.sha256}`);
  console.log("------------------------------------------------------------");
  console.log(" Microsecond Distribution:");
  console.log(renderHistogram(audit.ipcLatenciesUs, opts.sla));
  console.log("============================================================");
}

if (audit.ipcSla !== "PASS" || audit.handoff.incomplete || audit.driftDetection.unmatched) {
  process.exit(1);
}
