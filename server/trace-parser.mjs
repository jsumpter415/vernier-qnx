/**
 * VERNIER Layer 2 — Independent QNX 8.0 `traceprinter` & Kernel Event Auditor
 *
 * Parses standard QNX Neutrino `traceprinter` output (generated from `tracelogger -w`)
 * and audits microsecond SLA compliance, IPC MsgSend/MsgReply round-trips,
 * thread priority inversions, and mutual-watchdog MsgSendPulse failovers.
 */

import { createHash } from "node:crypto";

export const SLA_DEADLINE_US = 250;
export const DRIFT_LIMIT = 0.015;

const LINE_RE =
  /t:(?:0x)?([0-9a-fA-F]+|\d+(?:\.\d+)?)\s+(?:(us|ms|ns)\s+)?CPU:(\d+)\s+([A-Z_]+)\s*:\s*([A-Z0-9_:]+)\s*(.*)$/;

/**
 * Parse a single QNX `traceprinter` line into a structured kernel event.
 */
export function parseTraceLine(rawLine, index = 0, cyclesPerSec = 1000000000) {
  const line = rawLine.trim();
  if (!line || line.startsWith("#") || line.startsWith("--")) return null;

  const m = LINE_RE.exec(line);
  if (!m) return null;

  const [, rawTime, unit, cpuStr, eventClass, eventName, detail] = m;
  let detailStr = detail;
  // traceprinter can omit STR for a word-aligned, non-NUL-terminated marker.
  // Only decode contiguous little-endian words with the VERNIER: prefix.
  if (eventClass === "USREVENT" && /^,?\s*d0:0x4e524556\s+d1:0x3a524549\b/i.test(detail)) {
    const words = [...detail.matchAll(/\bd(\d+):0x([0-9a-f]{8})\b/gi)];
    if (words.length <= 32 && words.every((w, i) => Number(w[1]) === i)) {
      const bytes = Buffer.alloc(words.length * 4);
      words.forEach((word, i) => bytes.writeUInt32LE(parseInt(word[2], 16), i * 4));
      const decoded = bytes.toString("latin1").replace(/\0+$/, "");
      if (/^VERNIER:[A-Z_0-9]+( [a-z_]+=[\w.+-]+)*$/.test(decoded)) detailStr = decoded;
    }
  }
  let timeUs = 0;
  if (rawTime.includes(".") || unit) {
    const val = Number(rawTime);
    if (unit === "ms") timeUs = val * 1000;
    else if (unit === "ns") timeUs = val / 1000;
    else timeUs = val;
  } else if (line.includes("t:0x") || /[a-fA-F]/.test(rawTime)) {
    timeUs = (parseInt(rawTime, 16) * 1000000) / cyclesPerSec;
  } else {
    timeUs = Number(rawTime);
  }

  const fields = {};
  const kvRe = /(\w+)=([^\s,"]+)|(\w+):([^\s,"]+)/g;
  let kv;
  while ((kv = kvRe.exec(detailStr)) !== null) {
    const k = kv[1] || kv[3];
    const v = kv[2] || kv[4];
    fields[k] = v;
  }

  const vernierMatch = /VERNIER:([A-Z0-9_]+)/.exec(detailStr);
  const vernierTag = vernierMatch ? vernierMatch[1] : null;

  return {
    id: index,
    timeUs: Number(timeUs.toFixed(2)),
    cpu: Number(cpuStr),
    eventClass,
    eventName,
    pid: fields.pid ? Number(fields.pid) : null,
    tid: fields.tid ? Number(fields.tid) : null,
    priority: fields.priority ? Number(fields.priority) : fields.prio ? Number(fields.prio) : null,
    seq: fields.seq ? Number(fields.seq) : null,
    session: fields.session ?? null,
    tx: fields.tx ?? null,
    usesCycles: !unit && line.includes("t:0x"),
    measuredUs: ["IPC_RTT", "FAILOVER_DEADLINE_MISS"].includes(vernierTag)
      ? (/^\d+(?:\.\d+)?us$/.test(fields.rtt) ? Number(fields.rtt.slice(0, -2)) : null)
      : fields.us
      ? Number(fields.us)
      : fields.rtt
      ? Number(fields.rtt.replace("us", ""))
      : fields.recovery_us
      ? Number(fields.recovery_us)
      : fields.ms
      ? Number((Number(fields.ms) * 1000).toFixed(2))
      : null,
    vernierTag,
    raw: line,
  };
}

/**
 * Build a multi-core CPU swimlane timeline + event markers from parsed trace events.
 */
export function buildSwimlane(events) {
  if (!Array.isArray(events) || events.length === 0) {
    return {
      cpus: [0, 1],
      tMinUs: 0,
      tMaxUs: 0,
      spans: [],
      markers: [],
    };
  }

  const sorted = [...events].sort((a, b) => a.timeUs - b.timeUs);
  const cpuSet = new Set([0, 1]);
  for (const ev of sorted) {
    if (Number.isFinite(ev.cpu)) cpuSet.add(ev.cpu);
  }
  const cpus = [...cpuSet].sort((a, b) => a - b);

  const tMinUs = Number(sorted[0].timeUs.toFixed(2));
  let tMaxUs = Number(sorted[sorted.length - 1].timeUs.toFixed(2));
  const totalRange = Math.max(tMaxUs - tMinUs, 100);
  const defaultDur = Number(Math.max(6, Math.min(40, totalRange * 0.008)).toFixed(2));

  const spans = [];
  const markers = [];
  const activeByCpu = new Map();

  for (const ev of sorted) {
    const cpu = Number.isFinite(ev.cpu) ? ev.cpu : 0;

    if (ev.eventClass === "THREAD") {
      if (ev.eventName === "THRUNNING") {
        const prev = activeByCpu.get(cpu);
        if (prev) {
          const endUs =
            ev.timeUs > prev.startUs && ev.timeUs - prev.startUs <= 5000
              ? ev.timeUs
              : Number((prev.startUs + defaultDur).toFixed(2));
          spans.push({ ...prev, endUs: Number(endUs.toFixed(2)) });
        }
        activeByCpu.set(cpu, {
          cpu,
          pid: ev.pid ?? 0,
          tid: ev.tid ?? 1,
          priority: ev.priority ?? 10,
          state: "RUNNING",
          startUs: ev.timeUs,
          endUs: ev.timeUs,
        });
      } else if (ev.eventName === "THPRIORITY") {
        markers.push({
          timeUs: ev.timeUs,
          cpu,
          tag: "THPRIORITY",
          seq: ev.seq,
          measuredUs: ev.measuredUs,
        });
        spans.push({
          cpu,
          pid: ev.pid ?? 0,
          tid: ev.tid ?? 1,
          priority: ev.priority ?? 30,
          state: "PRIORITY_BOOST",
          startUs: ev.timeUs,
          endUs: Number((ev.timeUs + defaultDur).toFixed(2)),
        });
      } else if (ev.eventName === "THREADY") {
        const prev = activeByCpu.get(cpu);
        if (prev && prev.pid === (ev.pid ?? 0)) {
          const endUs =
            ev.timeUs > prev.startUs && ev.timeUs - prev.startUs <= 5000
              ? ev.timeUs
              : Number((prev.startUs + defaultDur).toFixed(2));
          spans.push({ ...prev, endUs: Number(endUs.toFixed(2)) });
          activeByCpu.delete(cpu);
        }
        spans.push({
          cpu,
          pid: ev.pid ?? 0,
          tid: ev.tid ?? 1,
          priority: ev.priority ?? 10,
          state: "READY",
          startUs: ev.timeUs,
          endUs: Number((ev.timeUs + defaultDur * 0.6).toFixed(2)),
        });
      }
    } else if (
      ev.eventClass === "COMM" &&
      (ev.eventName === "SND_MESSAGE" ||
        ev.eventName === "REPLY_MESSAGE" ||
        ev.eventName === "SND_PULSE" ||
        ev.eventName === "SND_PULSE_EXE")
    ) {
      const prev = activeByCpu.get(cpu);
      if (prev && ev.timeUs > prev.startUs) {
        const endUs =
          ev.timeUs - prev.startUs <= 5000
            ? ev.timeUs
            : Number((prev.startUs + defaultDur).toFixed(2));
        spans.push({ ...prev, endUs: Number(endUs.toFixed(2)) });
        activeByCpu.delete(cpu);
      }
      const state =
        ev.eventName === "SND_MESSAGE"
          ? "IPC_SEND"
          : ev.eventName === "REPLY_MESSAGE"
          ? "IPC_REPLY"
          : "PULSE";
      spans.push({
        cpu,
        pid: ev.pid ?? 0,
        tid: ev.tid ?? 1,
        priority: ev.priority ?? (state === "PULSE" ? 40 : 30),
        state,
        startUs: ev.timeUs,
        endUs: Number((ev.timeUs + defaultDur).toFixed(2)),
      });
      if (state === "PULSE") {
        markers.push({
          timeUs: ev.timeUs,
          cpu,
          tag: "SND_PULSE",
          seq: ev.seq,
          measuredUs: ev.measuredUs,
        });
      }
    }

    if (ev.vernierTag) {
      markers.push({
        timeUs: ev.timeUs,
        cpu,
        tag: ev.vernierTag,
        seq: ev.seq,
        measuredUs: ev.measuredUs,
      });
      const isFaultTag =
        ev.vernierTag.startsWith("FAILOVER_") ||
        ev.vernierTag === "COURSE_DRIFT" ||
        ev.vernierTag === "PRIMARY_KILLED" ||
        ev.vernierTag === "FAULT_ARMED";
      const dur = ev.measuredUs && ev.measuredUs > 0 ? Math.min(ev.measuredUs, 500) : defaultDur;
      spans.push({
        cpu,
        pid: ev.pid ?? 0,
        tid: ev.tid ?? 1,
        priority: ev.priority ?? (ev.vernierTag.startsWith("FAILOVER_") ? 40 : 30),
        state: isFaultTag ? "FAULT" : "RUNNING",
        startUs: ev.timeUs,
        endUs: Number((ev.timeUs + dur).toFixed(2)),
      });
    }
  }

  for (const prev of activeByCpu.values()) {
    const endUs = Math.min(
      Math.max(tMaxUs, prev.startUs + defaultDur),
      prev.startUs + Math.max(defaultDur, 25)
    );
    spans.push({ ...prev, endUs: Number(endUs.toFixed(2)) });
  }

  spans.sort((a, b) => a.startUs - b.startUs);
  const slicedSpans = spans.slice(0, 400);
  const slicedMarkers = markers.slice(0, 250);
  let effectiveMaxUs = tMinUs;
  for (const sp of slicedSpans) {
    if (sp.endUs > effectiveMaxUs) effectiveMaxUs = sp.endUs;
  }
  for (const mk of slicedMarkers) {
    if (mk.timeUs > effectiveMaxUs) effectiveMaxUs = mk.timeUs;
  }

  return {
    cpus,
    tMinUs,
    tMaxUs: Number(effectiveMaxUs.toFixed(2)),
    spans: slicedSpans,
    markers: slicedMarkers,
  };
}

/**
 * Build an IPC message-passing & pulse directed graph from parsed trace events.
 */
export function buildIpcGraph(events) {
  if (!Array.isArray(events) || events.length === 0) {
    return { nodes: [], edges: [] };
  }

  const sorted = [...events].sort((a, b) => a.timeUs - b.timeUs);
  const nodeMap = new Map();

  const ensureNode = (pid, ev = null) => {
    const id = `pid:${pid}`;
    let node = nodeMap.get(id);
    if (!node) {
      node = {
        id,
        pid,
        label: `proc:${pid}`,
        role: "system",
        priority: ev?.priority ?? null,
        events: 0,
      };
      nodeMap.set(id, node);
    }
    node.events += 1;
    if (ev?.priority !== null && ev?.priority !== undefined) {
      node.priority = node.priority === null ? ev.priority : Math.max(node.priority, ev.priority);
    }
    if (ev?.vernierTag) {
      if (ev.vernierTag.startsWith("FAILOVER_")) {
        node.role = "backup";
        node.label = "backup_watchdog";
      } else if (ev.vernierTag.startsWith("COURSE_") || ev.vernierTag === "SENTINEL_BOOT") {
        node.role = "primary";
        node.label = "sentinel_resmgr";
      } else if (ev.vernierTag.startsWith("PHOENIX_")) {
        node.role = "supervisor";
        node.label = "phoenix_supervisor";
      }
    } else if (ev?.eventName === "SND_PULSE" && (ev.priority ?? 0) >= 40 && node.role === "system") {
      node.role = "backup";
      node.label = "backup_watchdog";
    }
    return node;
  };

  // Pre-pass to infer roles & register all PIDs
  for (const ev of sorted) {
    if (ev.pid !== null && ev.pid !== undefined) {
      ensureNode(ev.pid, ev);
    }
  }

  const edgeMap = new Map();
  const getEdge = (from, to) => {
    const key = `${from}->${to}`;
    let edge = edgeMap.get(key);
    if (!edge) {
      edge = { from, to, count: 0, rtts: [], pulses: 0 };
      edgeMap.set(key, edge);
    }
    return edge;
  };

  const pendingSends = [];
  let lastPid = null;

  for (const ev of sorted) {
    if (ev.eventClass !== "COMM" || ev.pid === null || ev.pid === undefined) continue;
    const curId = `pid:${ev.pid}`;

    if (ev.eventName === "SND_MESSAGE") {
      pendingSends.push({ from: curId, pid: ev.pid, timeUs: ev.timeUs });
      if (pendingSends.length > 64) pendingSends.shift();
      lastPid = ev.pid;
    } else if (ev.eventName === "REPLY_MESSAGE") {
      if (pendingSends.length > 0) {
        let matchIdx = pendingSends.findIndex((s) => s.pid !== ev.pid);
        if (matchIdx === -1) matchIdx = 0;
        const [send] = pendingSends.splice(matchIdx, 1);
        const rtt = Number((ev.timeUs - send.timeUs).toFixed(2));
        if (rtt >= 0) {
          const edge = getEdge(send.from, curId);
          edge.count += 1;
          edge.rtts.push(rtt);
        }
      }
      lastPid = ev.pid;
    } else if (ev.eventName === "SND_PULSE" || ev.eventName === "SND_PULSE_EXE") {
      let targetId = null;
      for (const n of nodeMap.values()) {
        if (n.role === "primary" && n.id !== curId) {
          targetId = n.id;
          break;
        }
      }
      if (!targetId && lastPid !== null && lastPid !== ev.pid) {
        targetId = `pid:${lastPid}`;
      }
      if (!targetId) {
        targetId = "kernel:pulse";
        if (!nodeMap.has(targetId)) {
          nodeMap.set(targetId, {
            id: targetId,
            pid: 0,
            label: "QNX Kernel Pulse",
            role: "system",
            priority: 40,
            events: 0,
          });
        }
        nodeMap.get(targetId).events += 1;
      }
      const edge = getEdge(curId, targetId);
      edge.pulses += 1;
    }
  }

  const edges = [...edgeMap.values()].map((e) => {
    const rtts = [...e.rtts].sort((a, b) => a - b);
    const p50Us = rtts.length
      ? Number(rtts[Math.floor(rtts.length * 0.5)].toFixed(2))
      : 0;
    return {
      from: e.from,
      to: e.to,
      count: e.count,
      p50Us,
      pulses: e.pulses,
    };
  });

  return {
    nodes: [...nodeMap.values()],
    edges,
  };
}

// A receiver can run before the sender returns. Both must precede selection.
// Use session strings to avoid losing precision on 64-bit ClockCycles IDs.
function auditIncidents(events, clockHz) {
  const stages = new Set(["FAULT_DETECTED", "PULSE_SENT", "PULSE_FAILED", "ACK_MISSING", "PULSE_RECEIVED",
    "BACKUP_SELECTED", "PRIMARY_HEALTHY", "PRIMARY_SELECTED"]);
  const groups = new Map();
  const result = { completed: 0, incomplete: 0, sendFailures: 0, maxSelectionUs: null, incidents: [] };
  for (const ev of events) {
    const tag = ev.vernierTag;
    if (!stages.has(tag) && !(ev.session && tag?.startsWith("FAILOVER_"))) continue;
    if (!/^[1-9]\d{0,19}$/.test(ev.session) || !Number.isSafeInteger(ev.seq) || ev.seq < 1) {
      result.incomplete++;
      continue;
    }
    const id = ev.session + ":" + ev.seq;
    const group = groups.get(id) ?? { times: {}, invalid: false };
    const name = stages.has(tag) ? tag : "REPORT";
    if (Object.hasOwn(group.times, name) || (ev.usesCycles && !clockHz) ||
        ev.eventClass !== "USREVENT" || !Number.isFinite(ev.timeUs)) group.invalid = true;
    group.times[name] = ev.timeUs;
    if (name === "REPORT") group.reason = tag;
    groups.set(id, group);
  }
  for (const [id, { times, invalid, reason }] of groups) {
    const { FAULT_DETECTED: start, PULSE_SENT: sent, PULSE_RECEIVED: received,
      BACKUP_SELECTED: selected, PRIMARY_HEALTHY: healthy, PRIMARY_SELECTED: restored } = times;
    const failed = times.PULSE_FAILED !== undefined;
    if (failed) result.sendFailures++;
    const complete = !invalid && !failed && times.ACK_MISSING === undefined && start <= sent && start <= received &&
      sent <= times.REPORT && times.REPORT <= selected && received <= selected &&
      start < selected && selected < healthy && healthy <= restored;
    if (complete) {
      result.completed++;
      result.maxSelectionUs = Math.max(result.maxSelectionUs ?? 0, Number((selected - start).toFixed(2)));
    } else result.incomplete++;
    result.incidents.push({ id, reason: reason ?? null, complete, timestampsUs: times });
  }
  return result;
}

/**
 * Audit a full QNX `traceprinter` capture and return independent verification proof.
 */
export function auditQnxTrace(traceText, options = {}) {
  const slaUs = Number.isFinite(options.slaUs) && options.slaUs > 0 ? options.slaUs : SLA_DEADLINE_US;
  const lines = traceText.split(/\r?\n/);
  const events = [];

  let clockCyclesHz = null;
  for (let i = 0; i < Math.min(lines.length, 40); i++) {
    const cycMatch = /TRACE_CYCLES_PER_SEC::\s*(\d+)/.exec(lines[i]);
    if (cycMatch) {
      const hz = Number(cycMatch[1]);
      if (Number.isSafeInteger(hz) && hz > 0) clockCyclesHz = hz;
      break;
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const ev = parseTraceLine(lines[i], i + 1, clockCyclesHz ?? 1000000000);
    if (ev) events.push(ev);
  }
  events.sort((a, b) => a.timeUs - b.timeUs);

  // Identify VERNIER PIDs from USREVENT markers so unrelated OS IPC/pulses aren't miscounted
  const vernierPids = new Set();
  for (const ev of events) {
    if (ev.vernierTag && ev.pid !== null) {
      vernierPids.add(ev.pid);
    }
  }

  const driftPairs = new Map();
  const directIpc = events.some(ev => ev.vernierTag === "IPC_RTT");
  let invalidSamples = 0;
  const ipcLatenciesUs = [];
  const handlerLatenciesUs = [];
  const anomalies = [];
  const pendingSends = new Map();
  const peerPids = new Set(events.filter(ev => ev.pid !== null && ev.vernierTag?.startsWith("FAILOVER_")).map(ev => ev.pid));
  let failoverPulses = 0;
  let watchdogRttBreaches = 0;
  let unmeasuredDeadlineMarkers = 0;
  let priorityBoosts = 0;
  let maxPrioritySeen = 0;

  for (const ev of events) {
    if (ev.priority !== null && ev.priority > maxPrioritySeen) {
      maxPrioritySeen = ev.priority;
    }

    const isVernierPid = vernierPids.size === 0 || ev.pid === null || vernierPids.has(ev.pid);

    if (ev.vernierTag === "DRIFT_ONSET" || ev.vernierTag === "DRIFT_DETECTED") {
      const key = ev.seq + ":" + ev.tx;
      const pair = driftPairs.get(key) ?? {};
      const field = ev.vernierTag === "DRIFT_ONSET" ? "start" : "end";
      if (pair[field] !== undefined || !Number.isSafeInteger(ev.seq) || ev.seq < 0 ||
          !/^[1-9]\d*$/.test(ev.tx) || (ev.usesCycles && !clockCyclesHz)) pair.invalid = true;
      pair[field] = ev.timeUs;
      driftPairs.set(key, pair);
    }

    // New peers time successful requests directly. Never count their COMM events twice.
    if (ev.vernierTag === "IPC_RTT") {
      if (!Number.isFinite(ev.measuredUs)) invalidSamples++;
      else {
        ipcLatenciesUs.push(ev.measuredUs);
        if (ev.measuredUs > slaUs) anomalies.push({
          type: "SLA_DEADLINE_MISS", timeUs: ev.timeUs, cpu: ev.cpu, seq: ev.seq,
          measuredUs: ev.measuredUs, limitUs: slaUs,
          detail: `Watchdog IPC took ${ev.measuredUs}µs (limit ${slaUs}µs)`,
        });
      }
    } else if (!directIpc && ev.eventClass === "COMM" && ev.eventName === "SND_MESSAGE" && isVernierPid) {
      const key = `${ev.pid ?? 0}:${ev.tid ?? 0}`;
      pendingSends.set(key, ev.timeUs);
    } else if (ev.eventClass === "COMM" && ev.eventName === "REPLY_MESSAGE" && isVernierPid) {
      // A server can reply under a different PID. With multiple pending sends,
      // only use a same-thread match and leave ambiguous replies unmatched.
      const exactKey = `${ev.pid ?? 0}:${ev.tid ?? 0}`;
      let matchedKey = pendingSends.has(exactKey) ? exactKey : null;
      if (!matchedKey && pendingSends.size === 1) {
        matchedKey = pendingSends.keys().next().value;
      }
      if (matchedKey !== null) {
        const startUs = pendingSends.get(matchedKey);
        pendingSends.delete(matchedKey);
        const rtt = Number((ev.timeUs - startUs).toFixed(2));
        if (rtt >= 0) {
          ipcLatenciesUs.push(rtt);
          if (rtt > slaUs) {
            anomalies.push({
              type: "SLA_DEADLINE_MISS",
              timeUs: ev.timeUs,
              cpu: ev.cpu,
              measuredUs: rtt,
              limitUs: slaUs,
              detail: `IPC MsgSend->MsgReply took ${rtt.toFixed(2)}µs (SLA limit ${slaUs}µs)`,
            });
          }
        }
      }
    } else if (ev.eventClass === "COMM" && ev.eventName === "SND_PULSE" && peerPids.has(ev.pid)) {
      failoverPulses++;
      anomalies.push({
        type: "WATCHDOG_PULSE",
        timeUs: ev.timeUs,
        cpu: ev.cpu,
        measuredUs: ev.measuredUs ?? 0,
        detail: `Backup watchdog fired native QNX MsgSendPulse on CPU:${ev.cpu}`,
      });
    }

    if (ev.eventClass === "THREAD" && ev.eventName === "THPRIORITY" && isVernierPid) {
      priorityBoosts++;
      anomalies.push({
        type: "PRIORITY_INHERITANCE",
        timeUs: ev.timeUs,
        cpu: ev.cpu,
        priority: ev.priority,
        detail: `Kernel priority boost to prio=${ev.priority ?? "?"} (PTHREAD_PRIO_INHERIT)`,
      });
    }

    if (ev.vernierTag) {
      if (ev.vernierTag === "FAILOVER_DEADLINE_MISS") {
        if (!Number.isFinite(ev.measuredUs) || ev.measuredUs < 0) unmeasuredDeadlineMarkers++;
        else if (ev.measuredUs > slaUs) watchdogRttBreaches++;
      }
      if (ev.measuredUs !== null && ev.vernierTag === "COURSE_OK") {
        handlerLatenciesUs.push(ev.measuredUs);
      }
      if (
        ev.vernierTag.startsWith("FAILOVER_") ||
        ev.vernierTag === "COURSE_DRIFT" ||
        ev.vernierTag === "PRIMARY_KILLED" ||
        ev.vernierTag === "PHOENIX_RESPAWN" ||
        ev.vernierTag === "PHOENIX_RELOCK"
      ) {
        anomalies.push({
          type: ev.vernierTag,
          timeUs: ev.timeUs,
          cpu: ev.cpu,
          seq: ev.seq,
          measuredUs: ev.measuredUs,
          detail: `Kernel user-event marker ${ev.vernierTag}${ev.measuredUs ? ` (${ev.measuredUs.toFixed(2)}µs)` : ""}`,
        });
      }
    }
  }

  const driftDetection = { samples: 0, unmatched: 0, maxUs: null };
  for (const { start, end, invalid } of driftPairs.values()) {
    if (invalid || !(end > start)) driftDetection.unmatched++;
    else {
      driftDetection.samples++;
      driftDetection.maxUs = Math.max(driftDetection.maxUs ?? 0, Number((end - start).toFixed(2)));
    }
  }
  const sorted = ipcLatenciesUs.sort((a, b) => a - b);
  const percentile = (p) => {
    if (!sorted.length) return null;
    const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
    return sorted[idx];
  };

  const maxUs = sorted.length ? sorted[sorted.length - 1] : null;
  const slaBreaches = anomalies.filter((a) => a.type === "SLA_DEADLINE_MISS").length;
  const handoff = auditIncidents(events, clockCyclesHz);
  const ipcTimeouts = events.filter(ev => ev.eventClass === "USREVENT" && ev.vernierTag === "IPC_TIMEOUT").length;
  const ipcSla = ipcTimeouts > 0 || slaBreaches > 0 || watchdogRttBreaches > 0
    ? "FAIL"
    : sorted.length > 0 && !invalidSamples && unmeasuredDeadlineMarkers === 0 ? "PASS" : "INSUFFICIENT_EVIDENCE";
  // Drift detection is distinct from successful pulse delivery or takeover.
  const failoverMarkers = anomalies.filter((a) => a.type.startsWith("FAILOVER_")).length;
  const failover = handoff.incomplete ? "INCOMPLETE_HANDOFF"
    : handoff.completed ? "SOFTWARE_SELECTION_OBSERVED"
    : failoverMarkers > 0 ? "OBSERVED_TIMING_UNVERIFIED" : "NOT_OBSERVED";

  const verdict = ipcSla === "FAIL"
    ? "IPC_SLA_BREACH"
    : handoff.incomplete ? "INCOMPLETE_HANDOFF"
    : driftDetection.unmatched ? "INCOMPLETE_DRIFT_EVIDENCE"
    : ipcSla === "INSUFFICIENT_EVIDENCE"
      ? "INSUFFICIENT_IPC_EVIDENCE"
      : failoverMarkers > 0 ? "FAILOVER_OBSERVED" : "NOMINAL_LOCK";

  const swimlane = buildSwimlane(events);
  const ipcGraph = buildIpcGraph(events);

  return {
    verdict,
    traceSha256: createHash("sha256").update(traceText).digest("hex"),
    clockCyclesHz,
    handoff,
    ipcTimeouts,
    driftDetection,
    invalidSamples,
    ipcSource: directIpc ? "WATCHDOG_RTT" : "COMM_PAIRS",
    eventCount: events.length,
    ipcSamples: sorted.length,
    handlerSamples: handlerLatenciesUs.length,
    p50Us: percentile(50),
    p95Us: percentile(95),
    p99Us: percentile(99),
    maxUs,
    slaLimitUs: slaUs,
    slaBreaches,
    ipcSla,
    watchdogRttBreaches,
    unmeasuredDeadlineMarkers,
    failover,
    failoverMarkers,
    failoverPulses: peerPids.size ? failoverPulses : null,
    priorityBoosts,
    maxPrioritySeen,
    anomalies,
    swimlane,
    ipcGraph,
    events: events.slice(0, 200),
    ...(options.includeIpcLatencies ? { ipcLatenciesUs: sorted } : {}),
  };
}
