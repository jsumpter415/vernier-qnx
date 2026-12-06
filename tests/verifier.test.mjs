import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { auditQnxTrace, parseTraceLine } from "../server/trace-parser.mjs";
import { VernierEngine } from "../server/simulator.mjs";
import { createVernierServer } from "../server/server.mjs";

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
  } finally {
    await srv.close();
  }
});
