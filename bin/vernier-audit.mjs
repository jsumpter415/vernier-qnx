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
    if (a === "--sla" && argv[i + 1]) {
      opts.sla = Number(argv[++i]);
    } else if (a === "--proof-out" && argv[i + 1]) {
      opts.proofOut = argv[++i];
    } else if (a === "--json") {
      opts.json = true;
    } else if (!a.startsWith("--") && !opts.file) {
      opts.file = a;
    }
  }
  return opts;
}

function renderHistogram(events, audit) {
  const buckets = [
    { label: "  0–50 µs ", min: 0, max: 50, count: 0 },
    { label: " 50–150 µs", min: 50, max: 150, count: 0 },
    { label: "150–250 µs", min: 150, max: 250, count: 0 },
    { label: "  >250 µs ", min: 250, max: Infinity, count: 0 },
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
  console.log(renderHistogram(audit.events, audit));
  console.log("============================================================");
}

if (audit.verdict === "UNCAUGHT_SLA_BREACH") {
  process.exit(1);
}
