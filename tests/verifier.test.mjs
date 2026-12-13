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
  assert.equal(report.verdict, "IPC_SLA_BREACH");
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
    assert.equal(ingestJson.verdict, "IPC_SLA_BREACH");
    assert.ok(Array.isArray(ingestJson.swimlane.spans) && ingestJson.swimlane.spans.length > 0);
    assert.ok(Array.isArray(ingestJson.ipcGraph.edges) && ingestJson.ipcGraph.edges.length > 0);
  } finally {
    await srv.close();
  }
});

test("buildSwimlane builds multi-core CPU0/CPU1 spans and markers for the training trace", () => {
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
  assert.equal(liveFallback.shmRttUs, null);
  assert.equal(liveFallback.shmSpeedupRatio, null);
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
  assert.equal(proofA.verdict, "IPC_SLA_BREACH");
  assert.equal(proofA.shmStats.latestUs, null);
  assert.equal(proofA.linuxComparison.latestUs, null);
  assert.equal(proofA.targetMode, "trace");
  assert.equal(buildVerificationProof({}, audit).sha256, proofA.sha256);
  const mutated = buildVerificationProof(snap, auditQnxTrace(SAMPLE_TRACE + "\n# changed"));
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
  assert.equal(deadFrame.shmSpeedupRatio, null);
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
  assert.equal(frame, null);
  assert.equal(engine.getSnapshot().lastLivePacketAt, null);
  assert.equal(engine.getSnapshot().latest, null);
});

test("POST /api/trace/ingest rejects unparseable text with 400 without clobbering lastAudit", async () => {
  const srv = createVernierServer({ port: 0, enableUdp: false });
  const port = await srv.listen();
  const base = `http://127.0.0.1:${port}`;

  try {
    const seed = await fetch(`${base}/api/trace/ingest`, { method: "POST", body: SAMPLE_TRACE });
    assert.equal(seed.status, 200);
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

test("auditor keeps failover timing separate from IPC SLA evidence", () => {
  const report = auditQnxTrace(SAMPLE_TRACE);
  assert.equal(report.ipcSla, "FAIL");
  assert.equal(report.failover, "OBSERVED_TIMING_UNVERIFIED");
  const handlerOnly = SAMPLE_TRACE.split("\n").filter((line) => line.includes("COURSE_OK")).join("\n");
  const incomplete = auditQnxTrace(handlerOnly);
  assert.equal(incomplete.ipcSla, "INSUFFICIENT_EVIDENCE");
  assert.equal(incomplete.ipcSamples, 0);
  assert.ok(incomplete.handlerSamples > 0);
  const replay = new VernierEngine();
  replay.step();
  assert.equal(buildVerificationProof(replay.getSnapshot(), incomplete).ipcStats.samples, 0);
  const passing = auditQnxTrace(SAMPLE_TRACE, { slaUs: 300 });
  assert.equal(passing.ipcSla, "PASS");
  assert.equal(passing.verdict, "FAILOVER_OBSERVED");
  const unknown = auditQnxTrace(SAMPLE_TRACE.replace("rtt=274.40us", ""), { slaUs: 300 });
  assert.equal(unknown.ipcSla, "INSUFFICIENT_EVIDENCE");
  assert.equal(unknown.unmeasuredDeadlineMarkers, 1);
  assert.equal(buildVerificationProof({}, incomplete).ipcStats.p99Us, null);
});

test("oversize uploads get a 413 response and leave the audit intact", async () => {
  const srv = createVernierServer({ port: 0, enableUdp: false });
  const port = await srv.listen();
  const base = `http://127.0.0.1:${port}`;
  try {
    const before = await (await fetch(`${base}/api/state`)).json();
    for (const endpoint of ["ingest", "kev"]) {
      const res = await fetch(`${base}/api/trace/${endpoint}`, {
        method: "POST", body: Buffer.alloc(33 * 1024 * 1024),
      });
      assert.equal(res.status, 413);
      assert.match((await res.json()).error, /32 MB/);
    }
    const after = await (await fetch(`${base}/api/state`)).json();
    assert.deepEqual(after.audit, before.audit);
  } finally {
    await srv.close();
  }
});

test("live mode requires valid backup telemetry and clears replay history", () => {
  const engine = new VernierEngine();
  engine.step();
  engine.setMode("live_qemu");
  assert.deepEqual(engine.getSnapshot().history, []);
  assert.equal(engine.getSnapshot().liveConnected, false);
  engine.ingestLiveUdpPacket({ layer: "phoenix", respawn_ms: 4 });
  assert.equal(engine.getSnapshot().liveConnected, false);
  const failover = engine.ingestLiveUdpPacket({ layer: "backup", seq: 1, rtt_us: 300, verdict: "FAILOVER_DEADLINE_MISS" });
  assert.equal(failover.latchCatchUs, null);
  assert.equal(failover.integrity.auditor, "FAULT_REPORTED");
  assert.equal(engine.getSnapshot().liveConnected, true);
  engine.lastLivePacketAt = Date.now() - 2100;
  assert.equal(engine.getSnapshot().liveConnected, false);
  engine.setMode("replay");
  const snap = engine.getSnapshot();
  assert.equal(snap.latest.source, "replay");
  assert.equal(snap.latched, false);
});

test("ambiguous IPC replies cannot clear the SLA and watchdog RTT breaches remain evidence", () => {
  const ambiguous = [
    "t:10.00 us CPU:00 COMM :SND_MESSAGE pid:1 tid:1",
    "t:20.00 us CPU:01 COMM :SND_MESSAGE pid:2 tid:1",
    "t:50.00 us CPU:00 COMM :REPLY_MESSAGE pid:3 tid:1",
  ].join("\n");
  assert.equal(auditQnxTrace(ambiguous).ipcSla, "INSUFFICIENT_EVIDENCE");
  const report = auditQnxTrace("t:1000.00 us CPU:00 USREVENT :EVENT_11 VERNIER:FAILOVER_DEADLINE_MISS seq=1 rtt=512.00us");
  assert.equal(report.ipcSamples, 0);
  assert.equal(report.watchdogRttBreaches, 1);
  assert.equal(report.ipcSla, "FAIL");
  assert.equal(report.failover, "OBSERVED_TIMING_UNVERIFIED");
});

test("drift detection requires a unique ordered pair on the same request and a known time scale", () => {
  const start = "t:0x1000 CPU:01 USREVENT :EVENT:10 VERNIER:DRIFT_ONSET seq=7 tx=9007199254740992";
  const end = "t:0x1100 CPU:00 USREVENT :EVENT:11 VERNIER:DRIFT_DETECTED seq=7 tx=9007199254740992";
  const clock = "TRACE_CYCLES_PER_SEC:: 1000000";
  const audit = (...lines) => auditQnxTrace(lines.join("\n"));
  const result = audit(clock, start, end);
  assert.deepEqual(result.driftDetection, { samples: 1, unmatched: 0, maxUs: 256 });
  assert.equal(result.ipcSla, "INSUFFICIENT_EVIDENCE");
  assert.match(formatProofMarkdown(buildVerificationProof({}, result)), /maximum 256 µs/);
  for (const bad of [audit(start,end), audit(clock,start,start,end), audit(clock,start,end,end),
    audit(clock,start,end.replace("992","993")), audit(clock,start,end.replace("0x1100","0x999"))]) {
    assert.equal(bad.driftDetection.samples, 0);
    assert.equal(bad.driftDetection.maxUs, null);
  }
});

test("direct watchdog RTT replaces inferred samples and rejects missing or invalid measurements", () => {
  const line = "t:100 us CPU:00 USREVENT :EVENT:11 VERNIER:IPC_RTT seq=1 rtt=250.001us";
  const res = auditQnxTrace(line);
  assert.equal(res.ipcSla, "FAIL");
  assert.equal(res.ipcSamples, 1);
  assert.equal(auditQnxTrace(line.replace("250.001","250")).ipcSla, "PASS");
  assert.equal(auditQnxTrace(SAMPLE_TRACE + "\n" + line).ipcSamples, 1);
  const invalid = auditQnxTrace(line.replace("250.001","200") + "\n" + line.replace("rtt=250.001us","us=5"));
  assert.equal(invalid.ipcSla,"INSUFFICIENT_EVIDENCE");
});

test("live frames do not invent measurements or treat a fault as proof of pulse delivery", () => {
  const engine = new VernierEngine();
  engine.setMode("live_qemu");
  engine.ingestLiveUdpPacket({layer:"primary", seq:1, handler_us:15});
  const packet = {layer:"backup", seq:2, rtt_us:300, verdict:"FAILOVER_DEADLINE_MISS"};
  const frame = engine.ingestLiveUdpPacket(packet);
  for (const key of ["primaryUs","activePriority","cpuLoadPct","drift","shmRttUs","shmSpeedupRatio"]) assert.equal(frame[key],null);
  assert.equal(frame.pulseFired,false);
  const measured = engine.ingestLiveUdpPacket({...packet, handler_us:9, pulse_sent:1});
  assert.equal(measured.primaryUs,9);
  assert.equal(measured.pulseFired,true);
});

test("unidentified kernel pulses cannot be attributed to the watchdog", () => {
  const trace = "t:1 us CPU:00 COMM :SND_PULSE pid:123\nt:2 us CPU:00 USREVENT :EVENT:11 VERNIER:FAILOVER_PRIMARY_DEAD seq=1";
  const report = auditQnxTrace(trace);
  assert.equal(report.failoverPulses, null);
  assert.equal(buildVerificationProof({},report).auditSummary.failoverPulses, null);
});

test("download rejects a trace that has been replaced since review", async () => {
  const srv = createVernierServer({port:0,enableUdp:false});
  const base = "http://127.0.0.1:" + await srv.listen();
  try {
    const response = await fetch(base + "/api/trace/ingest", {method:"POST",body:SAMPLE_TRACE});
    const {traceSha256} = await response.json();
    const url = base + "/api/proof/export?format=json&trace=" + traceSha256;
    assert.equal((await (await fetch(url)).json()).auditSummary.traceSha256,traceSha256);
    await fetch(base + "/api/trace/ingest", {method:"POST",body:SAMPLE_TRACE+"\n# new"});
    assert.equal((await fetch(url)).status,409);
  } finally { await srv.close(); }
});

const lifecycle = ["FAULT_DETECTED", "PULSE_RECEIVED", "PULSE_SENT", "FAILOVER_COURSE_DRIFT",
  "BACKUP_SELECTED", "PRIMARY_HEALTHY", "PRIMARY_SELECTED"];
function incidentTrace(tags = lifecycle) {
  return tags.map((tag, i) => `t:${10+i} us CPU:01 USREVENT :EVENT:11 VERNIER:${tag} seq=42 session=910000000000000012`).join("\n");
}

test("software selection requires receipt, send success, selection and healthy restoration in one session", () => {
  const trace = incidentTrace();
  const audit = auditQnxTrace(trace);
  assert.equal(audit.handoff.completed, 1);
  assert.equal(audit.handoff.maxSelectionUs, 4);
  assert.equal(audit.ipcSla, "INSUFFICIENT_EVIDENCE");
  assert.equal(buildVerificationProof({}, audit).auditSummary.handoff.incidents[0].id, "910000000000000012:42");
  for (const invalid of [
    ...lifecycle.map((_, i) => incidentTrace(lifecycle.filter((tag, j) => j !== i))),
    trace.replace("000012", "000013"), trace.replace("seq=42","seq=43"),
    trace.replace("t:15 us", "t:12 us"), trace + "\n" + trace,
    trace.replace("PULSE_SENT", "PULSE_FAILED"),
  ]) {
    const handoff = auditQnxTrace(invalid).handoff;
    assert.equal(handoff.completed, 0);
    assert.ok(handoff.incomplete > 0);
  }
});

test("native word-only markers are recognized and gaps in the data are rejected", () => {
  const raw = "t:0x351c51b70 CPU:00 USREVENT :EVENT:11 , d0:0x4e524556 d1:0x3a524549 d2:0x4c494146 d3:0x5245564f d4:0x4145445f d5:0x4e494c44 d6:0x494d5f45 d7:0x73205353 d8:0x373d7165 d9:0x72203436 d10:0x323d7474 d11:0x322e3137 d12:0x73753434 d13:0x73657320 d14:0x6e6f6973 d15:0x3132313d d16:0x30333934 d17:0x30303038";
  const event = parseTraceLine(raw);
  assert.equal(event.seq,764);
  assert.equal(event.session,"12149308000");
  assert.equal(event.measuredUs,271.244);
  assert.equal(parseTraceLine(raw.replace("d6:","d7:")).vernierTag,null);
});

test("one timed out IPC fails an otherwise passing trace", () => {
  const report = auditQnxTrace("t:1 us CPU:00 USREVENT :EVENT:11 VERNIER:IPC_RTT seq=1 rtt=25us\nt:2 us CPU:00 USREVENT :EVENT:11 VERNIER:IPC_TIMEOUT seq=2 session=4");
  assert.equal(report.ipcTimeouts, 1);
  assert.equal(report.ipcSla, "FAIL");
});

test("a latched live fault is not an authority signal and replay settings stay in replay", () => {
  const engine = new VernierEngine();
  engine.setFault("kill", true);
  engine.setMode("live_qemu");
  assert.equal(engine.faults.kill, false);
  const sample = {layer:"backup", seq:9, verdict:"FAILOVER_PRIMARY_DEAD", rtt_us:5, latched:1};
  assert.equal(engine.ingestLiveUdpPacket(sample).integrity.backup,"UNKNOWN");
  assert.equal(engine.ingestLiveUdpPacket({...sample, course_source:"backup", heading_rad:0}).integrity.backup,"SELECTED");
  assert.equal(engine.ingestLiveUdpPacket({...sample, verdict:"NOMINAL",course_source:"primary",heading_rad:0}).integrity.backup,"ARMED");
});

test("local recorder serializes imports while health, state and export remain available", async () => {
  const { request } = await import("node:http");
  const srv = createVernierServer({port:0,enableUdp:false});
  const base = "http://127.0.0.1:" + await srv.listen();
  const upload = request(base+"/api/trace/ingest",{method:"POST"});
  const response = new Promise((resolve,reject) => {
    upload.once("response", r => { r.resume(); resolve(r.statusCode); });
    upload.once("error",reject);
  });
  try {
    upload.write("# reading\n");
    const health = async () => (await fetch(base+"/api/health")).json();
    for (let n=0; n<10 && !(await health()).busy; n++) await new Promise(r=>setTimeout(r,10));
    assert.equal((await health()).busy,true);
    for (const path of ["sample","ingest","kev","capture"]) {
      assert.equal((await fetch(base+"/api/trace/"+path,{method:"POST"})).status,409);
    }
    assert.equal((await fetch(base+"/api/state")).status,200);
    assert.equal((await fetch(base+"/api/proof/export")).status,200);
    upload.end(SAMPLE_TRACE);
    assert.equal(await response,200);
    assert.equal((await health()).busy,false);
    const fault = body => fetch(base+"/api/fault",{method:"POST",body:JSON.stringify(body)});
    assert.equal((await fault({mode:"live_qemu",fault:"kill",active:true})).status,409);
    assert.equal((await fault({fault:"cpu",active:"false"})).status,400);
    assert.equal((await fetch(base+"/api/mode",{method:"POST",headers:{origin:"https://example.invalid"},body:'{"mode":"live_qemu"}'})).status,403);
    assert.equal(srv.engine.mode,"replay");
  } finally {upload.destroy();await srv.close();}
});

test("passing IPC does not override failed pulse delivery or missing drift evidence", () => {
  const nominal = "t:1 us CPU:00 USREVENT :EVENT:11 VERNIER:IPC_RTT seq=1 rtt=20us\n";
  for (const tag of ["PULSE_FAILED","ACK_MISSING"]) {
    const report = auditQnxTrace(nominal + incidentTrace([...lifecycle, tag]));
    assert.equal(report.ipcSla,"PASS");
    assert.equal(report.verdict,"INCOMPLETE_HANDOFF");
    assert.equal(buildVerificationProof({},report).auditSummary.failover,"INCOMPLETE_HANDOFF");
  }
  const drift = auditQnxTrace(nominal+"t:10 us CPU:01 USREVENT :EVENT:10 VERNIER:DRIFT_ONSET seq=1 tx=5");
  assert.equal(drift.verdict,"INCOMPLETE_DRIFT_EVIDENCE");
});

test("live commands require an explicit matching mode", async () => {
  const srv = createVernierServer({port:0,enableUdp:false});
  const base = "http://127.0.0.1:" + await srv.listen();
  try {
    srv.engine.setMode("live_qemu");
    const res = await fetch(base+"/api/fault",{method:"POST",body:JSON.stringify({fault:"drift",active:true})});
    assert.equal(res.status,409);
    assert.equal(srv.engine.faults.drift,false);
  } finally { await srv.close(); }
});

import { compareRuns } from "../web/js/runs.mjs";

test("saved runs compare p99 only across compatible, measured traces", () => {
  const run = { auditSummary: { ipcSource: "WATCHDOG_RTT" }, slaLimitUs: 250,
    ipcStats: { samples: 100, p99Us: 121.333 } };
  const next = { ...run, ipcStats: { samples: 150, p99Us: 123.445 } };
  assert.match(compareRuns(run, next), /\+2\.112 µs/);
  assert.match(compareRuns(next, run), /-2\.112 µs/);
  for (const override of [
    { slaLimitUs: 500 }, { ipcStats: { samples: 0, p99Us: null } },
    { auditSummary: { ipcSource: "HANDLER" } },
    { auditSummary: { ...run.auditSummary, ipcTimeouts: 1 } },
    { auditSummary: { ...run.auditSummary, invalidSamples: 1 } }
  ]) assert.match(compareRuns(run, { ...next, ...override }), /Review separately/);
});

test("training files keep the median fixed while the last round trip crosses the limit", () => {
  for (const [name, p99, verdict] of [["baseline", 110, "PASS"], ["delayed", 320, "FAIL"]]) {
    const trace = fs.readFileSync(path.resolve(__dirname, "../server/fixtures/" + name + ".trace.txt"), "utf8");
    const audit = auditQnxTrace(trace);
    assert.equal(audit.ipcSamples, 4);
    assert.equal(audit.p50Us, 100);
    assert.equal(audit.p99Us, p99);
    assert.equal(audit.ipcSla, verdict);
  }
});
