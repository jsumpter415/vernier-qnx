import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setTimeout as pause } from "node:timers/promises";
import { createVernierServer } from "../server/server.mjs";

// Isolated replay only. No radio, target, or existing recorder connections.
const seconds = Number(process.argv[2] ?? 60);
assert(Number.isInteger(seconds) && seconds > 0, "Specify a positive whole number of seconds");
const instance = createVernierServer({ port: 0, enableUdp: false });
const base = "http://127.0.0.1:" + await instance.listen();
const input = readFileSync(new URL("../server/fixtures/sample_qnx8_trace.txt", import.meta.url));
const started = performance.now();
const startTime = new Date().toISOString();
let lastCycle = started, lastWall = Date.now(), maxGapMs = 0;
function checkProgress() {
  const now = performance.now(), wall = Date.now();
  maxGapMs = Math.max(maxGapMs, now - lastCycle, wall - lastWall);
  assert(maxGapMs < gapLimit, "Test interrupted for at least 30 seconds");
  lastCycle = now;
  lastWall = wall;
}
const gapLimit = 30000;
let requests = 0, cycles = 0, maxMs = 0, peakRss = 0;
async function json(route, body) {
  const before = performance.now();
  const res = await fetch(base + route, { signal: AbortSignal.timeout(10000),
    ...(body ? {method:"POST",body} : {}) });
  assert.equal(res.status, 200);
  const data = await res.json();
  maxMs = Math.max(maxMs, performance.now() - before);
  requests++;
  return data;
}
function report(status) {
  console.log(JSON.stringify({ status, startTime, at: new Date().toISOString(), pid: process.pid, seconds, maxGapMs: Math.ceil(maxGapMs), elapsedSeconds: Math.round((performance.now()-started)/1000),
    cycles, requests, maxMs: Math.round(maxMs), peakRss }));
}
try {
  report("started");
  const trace = await json("/api/trace/ingest", input);
  const expected = await json("/api/proof/export?format=json");
  assert.equal(expected.auditSummary.traceSha256, trace.traceSha256);
  do {
    checkProgress();
    if (cycles % 60 === 0) {
      const next = await json("/api/trace/ingest", input);
      assert.equal(next.traceSha256, trace.traceSha256);
    }
    await Promise.all(Array.from({length:24}, async (_, i) => {
      if (i % 3) assert.equal((await json("/api/state")).mode, "replay");
      else assert.equal((await json("/api/proof/export?format=json")).sha256, expected.sha256);
    }));
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
    if (++cycles === 1 || cycles % 60 === 0) report("running");
    await pause(1000);
  } while (performance.now() - started < seconds * 1000);
  checkProgress();
  assert(cycles >= seconds * 0.85, "Insufficient completed cycles for this duration");
  report("passed");
} catch (error) {
  report("failed");
  throw error;
} finally { await instance.close(); }
