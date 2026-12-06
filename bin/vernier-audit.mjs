#!/usr/bin/env node
/**
 * vernier-audit — CI/CD CLI for QNX Neutrino 8.0 `traceprinter` SLA Auditing
 *
 * Usage:
 *   vernier-audit <trace.txt> [--sla 250] [--proof-out vernier-proof.md]
 *
 * Exit codes:
 *   0 — NOMINAL_LOCK, FAILOVER_VERIFIED, or FAULT_CAUGHT_WITHIN_BUDGET
 *   1 — UNCAUGHT_SLA_BREACH or invalid input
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

function renderHistogram(events, audit, slaUs) {
  const b3 = Math.max(3, Math.round(slaUs));
  const b1 = Math.max(1, Math.min(b3 - 2, Math.floor(b3 * 0.2)));
  const b2 = Math.max(b1 + 1, Math.min(b3 - 1, Math.floor(b3 * 0.6)));
  const buckets = [
    { label: `0–${b1} µs`.padStart(10), min: 0, max: b1, count: 0 },
    { label: `${b1}–${b2} µs`.padStart(10), min: b1, max: b2, count: 0 },
    { label: `${b2}–${b3} µs`.padStart(10), min: b2, max: b3, count: 0 },
    { label: `>${b3} µs`.padStart(10), min: b3, max: Infinity, count: 0 },
  ];

  // Collect measured latency markers from events
  const vals = [];
  for (const ev of events) {
    if (typeof ev.measuredUs === "number" && Number.isFinite(ev.measuredUs) && ev.measuredUs >= 0 && ev.measuredUs < 5000) {
      vals.push(ev.measuredUs);
    }
  }
  if (!vals.length && audit.p50Us > 0) vals.push(audit.p50Us, audit.maxUs);

  for (const v of vals) {
    const b = buckets.find((x) => v >= x.min && v < x.max);
    if (b) b.count++;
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
const audit = auditQnxTrace(text, { slaUs: opts.sla });
if (audit.eventCount === 0) {
  console.error(`ERROR: No parseable QNX traceprinter events found in ${fullPath}`);
  process.exit(1);
}
const proof = buildVerificationProof(
  { mode: "ci_audit", clockCyclesHz: 1000000000, latest: { backupRttUs: audit.p50Us } },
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
  console.log(` Latency    : p50=${audit.p50Us}µs | p95=${audit.p95Us}µs | p99=${audit.p99Us}µs | max=${audit.maxUs}µs (SLA=${opts.sla}µs)`);
  console.log(` Failovers  : ${audit.failoverPulses} native MsgSendPulse | ${audit.priorityBoosts} priority boosts`);
  console.log(` SHA-256    : ${proof.sha256}`);
  console.log("------------------------------------------------------------");
  console.log(" Microsecond Distribution:");
  console.log(renderHistogram(audit.events, audit, opts.sla));
  console.log("============================================================");
}

if (audit.verdict === "UNCAUGHT_SLA_BREACH") {
  process.exit(1);
}
