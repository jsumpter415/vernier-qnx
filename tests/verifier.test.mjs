import assert from "node:assert/strict";
import dgram from "node:dgram";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { auditQnxTrace, buildIpcGraph, buildSwimlane, parseTraceLine } from "../server/trace-parser.mjs";
import { VernierEngine } from "../server/simulator.mjs";
import { createVernierServer } from "../server/server.mjs";
import { buildVerificationProof, formatProofMarkdown } from "../server/proof-export.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE_TRACE = fs.readFileSync(
  path.resolve(__dirname, "../server/fixtures/sample_qnx8_trace.txt"),
  "utf8"
);
const REAL_TRACE_PATH = path.resolve(__dirname, "../server/fixtures/real_qnx8_trace.txt");
const REAL_TRACE = fs.existsSync(REAL_TRACE_PATH) ? fs.readFileSync(REAL_TRACE_PATH, "utf8") : SAMPLE_TRACE;

test("parseTraceLine parses QNX 8.0 traceprinter COMM and USREVENT lines", () => {
  const comm = parseTraceLine("t:1504.20 us CPU:01 COMM :SND_MESSAGE pid:409618 tid:1 scoid:0x40000001", 1);
  assert.equal(comm.timeUs, 1504.2);
  assert.equal(comm.cpu, 1);
  assert.equal(comm.eventClass, "COMM");
  assert.equal(comm.eventName, "SND_MESSAGE");
  assert.equal(comm.pid, 409618);

  const usr = parseTraceLine(
    "t:2791.30 us CPU:01 USREVENT :EVENT_11 pid:409618 tid:1 VERNIER:FAILOVER_DEADLINE_MISS seq=3 rtt=274.40us",
    2
  );
  assert.equal(usr.vernierTag, "FAILOVER_DEADLINE_MISS");
  assert.equal(usr.seq, 3);
  assert.equal(usr.measuredUs, 274.4);
});

test("auditQnxTrace detects SLA breach, priority inheritance, and watchdog failover pulses", () => {
  const report = auditQnxTrace(SAMPLE_TRACE);
  assert.equal(report.verdict, "FAULT_CAUGHT_WITHIN_BUDGET");
  assert.ok(report.eventCount >= 18);
  assert.equal(report.slaBreaches, 1);
  assert.equal(report.failoverPulses, 2);
  assert.equal(report.priorityBoosts, 1);
  assert.equal(report.maxPrioritySeen, 40);
});

test("VernierEngine catches course drift and primary death in microseconds and resets cleanly", () => {
  const engine = new VernierEngine();
  const nominal = engine.step();
  assert.equal(nominal.verdict, "NOMINAL");
  assert.equal(nominal.latched, false);

  engine.setFault("drift", true);
  const driftFrame = engine.step();
  assert.equal(driftFrame.verdict, "FAILOVER_COURSE_DRIFT");
  assert.equal(driftFrame.latched, true);
  assert.ok(driftFrame.latchCatchUs < 250);

  engine.resetLatch();
  assert.equal(engine.latched, false);

  engine.setFault("kill", true);
  const killFrame = engine.step();
  assert.equal(killFrame.verdict, "FAILOVER_PRIMARY_DEAD");
  assert.equal(killFrame.integrity.primary, "OFFLINE");
  assert.equal(killFrame.integrity.backup, "AUTHORITY");
});

test("Host Flight Recorder HTTP endpoints serve state, fault injection, and trace audit", async () => {
  const srv = createVernierServer({ port: 0, enableUdp: false });
  const port = await srv.listen();
  const base = `http://127.0.0.1:${port}`;

  try {
    const stateRes = await fetch(`${base}/api/state`);
    assert.equal(stateRes.status, 200);
    const stateJson = await stateRes.json();
    assert.equal(stateJson.mode, "replay");
    assert.ok(stateJson.audit.verdict);

    const faultRes = await fetch(`${base}/api/fault`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fault: "drift", active: true }),
    });
    assert.equal(faultRes.status, 200);
    const faultJson = await faultRes.json();
    assert.equal(faultJson.faults.drift, true);

    const ingestRes = await fetch(`${base}/api/trace/ingest`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: SAMPLE_TRACE,
    });
    assert.equal(ingestRes.status, 200);
    const ingestJson = await ingestRes.json();
    assert.equal(ingestJson.verdict, "FAULT_CAUGHT_WITHIN_BUDGET");
    assert.ok(Array.isArray(ingestJson.swimlane.spans) && ingestJson.swimlane.spans.length > 0);
    assert.ok(Array.isArray(ingestJson.ipcGraph.edges) && ingestJson.ipcGraph.edges.length > 0);
  } finally {
    await srv.close();
  }
});

test("buildSwimlane builds multi-core CPU0/CPU1 spans and markers for sample and real traces", () => {
  const sampleReport = auditQnxTrace(SAMPLE_TRACE);
  assert.deepEqual(sampleReport.swimlane.cpus, [0, 1]);
  assert.ok(sampleReport.swimlane.tMaxUs > sampleReport.swimlane.tMinUs);
  assert.ok(sampleReport.swimlane.spans.length >= 6);
  for (const sp of sampleReport.swimlane.spans) {
    assert.ok(typeof sp.cpu === "number");
    assert.ok(typeof sp.pid === "number");
    assert.ok(typeof sp.tid === "number");
    assert.ok(typeof sp.priority === "number");
    assert.ok(typeof sp.state === "string");
    assert.ok(sp.endUs >= sp.startUs);
  }
  assert.ok(sampleReport.swimlane.markers.some((m) => m.tag === "FAILOVER_DEADLINE_MISS"));
  assert.ok(sampleReport.swimlane.markers.some((m) => m.tag === "SND_PULSE"));

  const realReport = auditQnxTrace(REAL_TRACE);
  assert.deepEqual(realReport.swimlane.cpus, [0, 1]);
  assert.ok(realReport.swimlane.spans.some((s) => s.cpu === 0));
  assert.ok(realReport.swimlane.spans.some((s) => s.cpu === 1));
  assert.ok(realReport.swimlane.markers.length > 0);

  const empty = buildSwimlane([]);
  assert.deepEqual(empty.cpus, [0, 1]);
  assert.equal(empty.spans.length, 0);
});

test("buildIpcGraph extracts nodes, IPC round-trip edges, p50 latency, and pulses", () => {
  const report = auditQnxTrace(SAMPLE_TRACE);
  const { nodes, edges } = report.ipcGraph;
  assert.ok(nodes.some((n) => n.pid === 409612 && n.role === "primary"));
  assert.ok(nodes.some((n) => n.pid === 409618 && n.role === "backup"));

  const mainEdge = edges.find((e) => e.from === "pid:409618" && e.to === "pid:409612");
  assert.ok(mainEdge);
  assert.equal(mainEdge.count, 4);
  assert.ok(mainEdge.p50Us > 20 && mainEdge.p50Us < 40);
  assert.equal(mainEdge.pulses, 2);

  const empty = buildIpcGraph([]);
  assert.deepEqual(empty, { nodes: [], edges: [] });
});

test("VernierEngine emits realistic Linux CFS baseline in replay mode and spikes under CPU starvation", () => {
  const engine = new VernierEngine();
  const nominal = engine.step();
  assert.ok(nominal.linuxRttUs >= 25 && nominal.linuxRttUs <= 60, `expected ~35us, got ${nominal.linuxRttUs}`);

  engine.setFault("cpu", true);
  let maxLinux = 0;
  for (let i = 0; i < 12; i++) {
    const f = engine.step();
    assert.ok(f.linuxRttUs >= 800 && f.linuxRttUs <= 4500, `expected 800-4500us spike, got ${f.linuxRttUs}`);
    assert.ok(f.backupRttUs < 100, `QNX SCHED_FIFO should remain bounded, got ${f.backupRttUs}`);
    if (f.linuxRttUs > maxLinux) maxLinux = f.linuxRttUs;
  }
  assert.ok(maxLinux >= 1500);
});

test("VernierEngine handles Phoenix respawn and backup relock recovery telemetry", () => {
  const engine = new VernierEngine();
  engine.setMode("live_qemu");

  engine.ingestLiveUdpPacket({
    layer: "phoenix",
    event: "respawn",
    respawn_ms: 4.25,
  });
  assert.equal(engine.lastRecoveryUs, 4250);
  assert.ok(engine.kernelLog.some((e) => e.kind === "PHOENIX" && e.message.includes("respawn")));

  const frame = engine.ingestLiveUdpPacket({
    layer: "backup",
    seq: 42,
    rtt_us: 28.5,
    drift: 0.001,
    verdict: "NOMINAL",
    priority: 40,
    recovery_us: 1380.2,
  });
  assert.ok(frame);
  assert.equal(frame.lastRecoveryUs, 1380.2);
  const snap = engine.getSnapshot();
  assert.equal(snap.lastRecoveryUs, 1380.2);
});

test("Server ingests live Linux baseline UDP packets and exposes linuxRttUs on frames", async () => {
  const srv = createVernierServer({ port: 0, udpPort: 0, linuxUdpPort: 0, enableUdp: true });
  const httpPort = await srv.listen();
  // Wait briefly for UDP sockets to bind
  await new Promise((r) => setTimeout(r, 40));
  const udpAddrs = srv.getUdpAddresses();
  const sender = dgram.createSocket("udp4");

  try {
    srv.engine.setMode("live_qemu");

    const linuxPayload = JSON.stringify({
      layer: "linux_baseline",
      seq: 7,
      rtt_us: 2418.75,
      cpu_starve: 1,
      scheduler: "linux_cfs",
    });
    await new Promise((resolve, reject) =>
      sender.send(Buffer.from(linuxPayload), udpAddrs.linux.port, "127.0.0.1", (err) =>
        err ? reject(err) : resolve()
      )
    );

    const qnxPayload = JSON.stringify({
      layer: "backup",
      seq: 7,
      rtt_us: 29.4,
      drift: 0.002,
      verdict: "NOMINAL",
      priority: 40,
    });
    await new Promise((resolve, reject) =>
      sender.send(Buffer.from(qnxPayload), udpAddrs.qnx.port, "127.0.0.1", (err) =>
        err ? reject(err) : resolve()
      )
    );

    await new Promise((r) => setTimeout(r, 50));

    const res = await fetch(`http://127.0.0.1:${httpPort}/api/state`);
    assert.equal(res.status, 200);
    const snap = await res.json();
    assert.equal(snap.linuxConnected, true);
    assert.equal(snap.latest.linuxRttUs, 2418.75);
    assert.equal(snap.latest.backupRttUs, 29.4);
  } finally {
    sender.close();
    await srv.close();
  }
});

test("VernierEngine computes deterministic shmRttUs and shmSpeedupRatio in replay and live modes", () => {
  const engine = new VernierEngine();
  for (let i = 0; i < 8; i++) {
    const f = engine.step();
    assert.ok(f.shmRttUs >= 1.8 && f.shmRttUs <= 4.5, `expected 1.8-4.5us, got ${f.shmRttUs}`);
    const expectedRatio = Number((f.backupRttUs / Math.max(0.5, f.shmRttUs)).toFixed(1));
    assert.equal(f.shmSpeedupRatio, expectedRatio);
  }

  engine.setMode("live_qemu");
  const liveWithShm = engine.ingestLiveUdpPacket({
    layer: "backup",
    seq: 100,
    rtt_us: 26.4,
    shm_rtt_us: 1.95,
    drift: 0.001,
    verdict: "NOMINAL",
  });
  assert.equal(liveWithShm.shmRttUs, 1.95);
  assert.equal(liveWithShm.shmSpeedupRatio, Number((26.4 / 1.95).toFixed(1)));

  const liveFallback = engine.ingestLiveUdpPacket({
    layer: "backup",
    seq: 101,
    rtt_us: 24.0,
    drift: 0.001,
    verdict: "NOMINAL",
  });
  assert.equal(liveFallback.shmRttUs, 2.4);
  assert.equal(liveFallback.shmSpeedupRatio, 10.0);
});

test("buildVerificationProof produces deterministic SHA-256 digest and formatted Markdown", () => {
  const engine = new VernierEngine();
  engine.step();
  const snap = engine.getSnapshot();
  const audit = auditQnxTrace(SAMPLE_TRACE);

  const proofA = buildVerificationProof(snap, audit);
  const proofB = buildVerificationProof({ ...snap, mode: snap.mode }, { ...audit });
  assert.match(proofA.sha256, /^[0-9a-f]{64}$/);
  assert.equal(proofA.sha256, proofB.sha256);
  assert.equal(proofA.verdict, "FAULT_CAUGHT_WITHIN_BUDGET");
  assert.ok(proofA.shmStats.latestUs >= 1.8 && proofA.shmStats.latestUs <= 4.5);
  assert.ok(proofA.shmStats.speedupRatio > 1);

  const mutated = buildVerificationProof({ ...snap, clockCyclesHz: 500000000 }, audit);
  assert.notEqual(proofA.sha256, mutated.sha256);

  const md = formatProofMarkdown(proofA);
  assert.ok(md.includes(proofA.sha256));
  assert.ok(md.includes("VERNIER"));
  assert.ok(md.includes("/vernier_ring"));
});

test("GET /api/proof/export serves downloadable Markdown and JSON proofs with X-Vernier-SHA256", async () => {
  const srv = createVernierServer({ port: 0, enableUdp: false });
  const port = await srv.listen();
  const base = `http://127.0.0.1:${port}`;

  try {
    const jsonRes = await fetch(`${base}/api/proof/export?format=json`);
    assert.equal(jsonRes.status, 200);
    assert.match(jsonRes.headers.get("content-type"), /application\/json/);
    assert.match(jsonRes.headers.get("content-disposition"), /attachment; filename="vernier-qnx8-proof\.json"/);
    const jsonSha = jsonRes.headers.get("x-vernier-sha256");
    assert.match(jsonSha, /^[0-9a-f]{64}$/);
    const proofObj = await jsonRes.json();
    assert.equal(proofObj.sha256, jsonSha);
    assert.ok(proofObj.ipcStats && proofObj.shmStats && proofObj.linuxComparison);

    const mdRes = await fetch(`${base}/api/proof/export?format=md`);
    assert.equal(mdRes.status, 200);
    assert.match(mdRes.headers.get("content-type"), /text\/markdown/);
    assert.match(mdRes.headers.get("content-disposition"), /attachment; filename="vernier-qnx8-proof\.md"/);
    const mdSha = mdRes.headers.get("x-vernier-sha256");
    assert.match(mdSha, /^[0-9a-f]{64}$/);
    const mdBody = await mdRes.text();
    assert.ok(mdBody.includes(mdSha));

    const badRes = await fetch(`${base}/api/proof/export?format=xml`);
    assert.equal(badRes.status, 400);
  } finally {
    await srv.close();
  }
});

test("VernierEngine deduplicates Phoenix relock logs and clears lastRecoveryUs on resetLatch", () => {
  const engine = new VernierEngine();
  engine.setMode("live_qemu");

  engine.ingestLiveUdpPacket({ layer: "backup", seq: 10, rtt_us: 45, drift: 0, recovery_us: 1240.5, verdict: "NOMINAL" });
  engine.ingestLiveUdpPacket({ layer: "backup", seq: 11, rtt_us: 44, drift: 0, recovery_us: 1240.5, verdict: "NOMINAL" });
  engine.ingestLiveUdpPacket({ layer: "backup", seq: 12, rtt_us: 46, drift: 0, recovery_us: 1240.5, verdict: "NOMINAL" });

  const phoenixLogs = engine.kernelLog.filter((e) => e.kind === "PHOENIX");
  assert.equal(phoenixLogs.length, 1);
  assert.equal(engine.lastRecoveryUs, 1240.5);

  engine.resetLatch();
  assert.equal(engine.lastRecoveryUs, null);
});

test("VernierEngine uses live Linux CFS UDP telemetry even in replay mode when connected", () => {
  const engine = new VernierEngine();
  engine.setFault("cpu", true);
  engine.ingestLinuxUdpPacket({ layer: "linux_baseline", seq: 42, rtt_us: 3912.75, cpu_starve: 1 });

  const frame = engine.step();
  assert.equal(frame.linuxRttUs, 3912.75);
});

test("VernierEngine preserves explicit shm_rtt_us=0 and clears faults.kill on Phoenix relock in live_qemu", () => {
  const engine = new VernierEngine();
  engine.setMode("live_qemu");
  engine.setFault("kill", true);

  const deadFrame = engine.ingestLiveUdpPacket({
    layer: "backup",
    seq: 840,
    rtt_us: 22.0,
    shm_rtt_us: 0.0,
    drift: 0,
    verdict: "FAILOVER_PRIMARY_DEAD",
  });
  assert.equal(deadFrame.shmRttUs, 0);
  assert.equal(deadFrame.shmSpeedupRatio, 0);
  assert.equal(deadFrame.integrity.primary, "OFFLINE");
  assert.equal(deadFrame.linuxRttUs, null);

  const relockFrame = engine.ingestLiveUdpPacket({
    layer: "backup",
    seq: 849,
    rtt_us: 180.0,
    shm_rtt_us: 2.0,
    recovery_us: 24311.0,
    drift: 0,
    verdict: "NOMINAL",
  });
  assert.equal(engine.faults.kill, false);
  assert.equal(relockFrame.integrity.primary, "LOCKED");
  assert.equal(relockFrame.shmRttUs, 2);
});

test("parseTraceLine extracts recovery_us and ms on Phoenix markers", () => {
  const relock = parseTraceLine(
    't:0x1f00000 CPU:00 USREVENT :EVENT:11 STR:"VERNIER:PHOENIX_RELOCK seq=849 recovery_us=24311.00"',
    1
  );
  assert.equal(relock.vernierTag, "PHOENIX_RELOCK");
  assert.equal(relock.measuredUs, 24311);
});

test("vernier-audit CLI rejects NaN --sla and empty trace files with exit code 1", async () => {
  const { spawnSync } = await import("node:child_process");
  const cli = path.resolve(__dirname, "../bin/vernier-audit.mjs");
  const sample = path.resolve(__dirname, "../server/fixtures/sample_qnx8_trace.txt");

  const badSla = spawnSync(process.execPath, [cli, sample, "--sla", "abc"], { encoding: "utf8" });
  assert.equal(badSla.status, 1);

  const tmpEmpty = path.resolve(__dirname, "../captures/empty_test_trace.txt");
  fs.mkdirSync(path.dirname(tmpEmpty), { recursive: true });
  fs.writeFileSync(tmpEmpty, "# empty comment only\n", "utf8");
  try {
    const emptyRes = spawnSync(process.execPath, [cli, tmpEmpty], { encoding: "utf8" });
    assert.equal(emptyRes.status, 1);
  } finally {
    fs.rmSync(tmpEmpty, { force: true });
  }
});

test("VernierEngine ignores non-finite UDP numeric fields without producing NaN", () => {
  const engine = new VernierEngine();
  engine.setMode("live_qemu");
  engine.ingestLiveUdpPacket({ layer: "primary", handler_us: Number.POSITIVE_INFINITY });
  const frame = engine.ingestLiveUdpPacket({
    layer: "backup",
    seq: "not-a-number",
    rtt_us: "bad",
    priority: "bad",
    drift: "bad",
    recovery_us: Number.POSITIVE_INFINITY,
    verdict: "NOMINAL",
  });
  assert.ok(Number.isFinite(frame.backupRttUs));
  assert.ok(Number.isFinite(frame.activePriority));
  assert.ok(Number.isFinite(frame.drift));
  assert.equal(frame.integrity.auditor, "PASS");
});

test("POST /api/trace/ingest rejects unparseable text with 400 without clobbering lastAudit", async () => {
  const srv = createVernierServer({ port: 0, enableUdp: false });
  const port = await srv.listen();
  const base = `http://127.0.0.1:${port}`;

  try {
    const beforeRes = await fetch(`${base}/api/proof/export?format=json`);
    const beforeProof = await beforeRes.json();
    assert.ok(beforeProof.ipcStats.samples > 0);

    const badRes = await fetch(`${base}/api/trace/ingest`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "not a qnx traceprinter file at all\njust random prose\n",
    });
    assert.equal(badRes.status, 400);

    const afterRes = await fetch(`${base}/api/proof/export?format=json`);
    const afterProof = await afterRes.json();
    assert.equal(afterProof.ipcStats.samples, beforeProof.ipcStats.samples);
    assert.equal(afterProof.verdict, beforeProof.verdict);
  } finally {
    await srv.close();
  }
});

test("ingestLinuxUdpPacket rejects negative rtt_us and vernier-audit handles small --sla monotonically", async () => {
  const engine = new VernierEngine();
  assert.equal(engine.ingestLinuxUdpPacket({ layer: "linux_baseline", seq: 1, rtt_us: -12.5 }), null);
  assert.equal(engine.lastLinuxPacketAt, 0);

  const { spawnSync } = await import("node:child_process");
  const cli = path.resolve(__dirname, "../bin/vernier-audit.mjs");
  const sample = path.resolve(__dirname, "../server/fixtures/sample_qnx8_trace.txt");
  const res = spawnSync(process.execPath, [cli, sample, "--sla", "10"], { encoding: "utf8" });
  assert.match(res.stdout, /0–2 µs/);
  assert.match(res.stdout, /2–6 µs/);
  assert.match(res.stdout, /6–10 µs/);
  assert.match(res.stdout, />10 µs/);
});
