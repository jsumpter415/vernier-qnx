/**
 * VERNIER Layer 2 — Independent QNX 8.0 `traceprinter` & Kernel Event Auditor
 *
 * Parses standard QNX Neutrino `traceprinter` output (generated from `tracelogger -w`)
 * and audits microsecond SLA compliance, IPC MsgSend/MsgReply round-trips,
 * thread priority inversions, and mutual-watchdog MsgSendPulse failovers.
 */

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

  const [, rawTime, unit, cpuStr, eventClass, eventName, detailStr] = m;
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
    measuredUs: fields.us ? Number(fields.us) : fields.rtt ? Number(fields.rtt.replace("us", "")) : null,
    vernierTag,
    raw: line,
  };
}

/**
 * Audit a full QNX `traceprinter` capture and return independent verification proof.
 */
export function auditQnxTrace(traceText, options = {}) {
  const slaUs = options.slaUs ?? SLA_DEADLINE_US;
  const lines = traceText.split(/\r?\n/);
  const events = [];

  let cyclesPerSec = 1000000000;
  for (let i = 0; i < Math.min(lines.length, 40); i++) {
    const cycMatch = /TRACE_CYCLES_PER_SEC::\s*(\d+)/.exec(lines[i]);
    if (cycMatch) {
      cyclesPerSec = Number(cycMatch[1]) || 1000000000;
      break;
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const ev = parseTraceLine(lines[i], i + 1, cyclesPerSec);
    if (ev) events.push(ev);
  }

  // Identify VERNIER PIDs from USREVENT markers so unrelated OS IPC/pulses aren't miscounted
  const vernierPids = new Set();
  for (const ev of events) {
    if (ev.vernierTag && ev.pid !== null) {
      vernierPids.add(ev.pid);
    }
  }

  const ipcLatenciesUs = [];
  const handlerLatenciesUs = [];
  const anomalies = [];
  const pendingSends = new Map();
  let failoverPulses = 0;
  let priorityBoosts = 0;
  let maxPrioritySeen = 0;

  for (const ev of events) {
    if (ev.priority !== null && ev.priority > maxPrioritySeen) {
      maxPrioritySeen = ev.priority;
    }

    const isVernierPid = vernierPids.size === 0 || ev.pid === null || vernierPids.has(ev.pid);

    if (ev.eventClass === "COMM" && ev.eventName === "SND_MESSAGE" && isVernierPid) {
      const key = `${ev.pid ?? 0}:${ev.tid ?? 0}`;
      pendingSends.set(key, ev.timeUs);
    } else if (ev.eventClass === "COMM" && ev.eventName === "REPLY_MESSAGE" && isVernierPid) {
      // Prefer exact PID match; fallback to oldest pending VERNIER send when server PID replies to client PID
      const exactKey = `${ev.pid ?? 0}:${ev.tid ?? 0}`;
      let matchedKey = pendingSends.has(exactKey) ? exactKey : null;
      if (!matchedKey && pendingSends.size > 0) {
        matchedKey = pendingSends.keys().next().value;
      }
      if (matchedKey !== null) {
        const startUs = pendingSends.get(matchedKey);
        pendingSends.delete(matchedKey);
        const rtt = Number((ev.timeUs - startUs).toFixed(2));
        if (rtt >= 0 && rtt < 50000) {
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
    } else if (ev.eventClass === "COMM" && ev.eventName === "SND_PULSE" && isVernierPid) {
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
      if (ev.measuredUs !== null && ev.vernierTag === "COURSE_OK") {
        handlerLatenciesUs.push(ev.measuredUs);
      }
      if (ev.vernierTag.startsWith("FAILOVER_") || ev.vernierTag === "COURSE_DRIFT" || ev.vernierTag === "PRIMARY_KILLED") {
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

  const samples = ipcLatenciesUs.length ? ipcLatenciesUs : handlerLatenciesUs;
  const sorted = [...samples].sort((a, b) => a - b);
  const percentile = (p) => {
    if (!sorted.length) return 0;
    const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
    return Number(sorted[idx].toFixed(2));
  };

  const maxUs = sorted.length ? sorted[sorted.length - 1] : 0;
  const slaBreaches = anomalies.filter((a) => a.type === "SLA_DEADLINE_MISS").length;
  const hasCatch = failoverPulses > 0 || anomalies.some((a) => a.type.startsWith("FAILOVER_"));

  let verdict = "NOMINAL_LOCK";
  if (slaBreaches > 0 && hasCatch) verdict = "FAULT_CAUGHT_WITHIN_BUDGET";
  else if (hasCatch) verdict = "FAILOVER_VERIFIED";
  else if (slaBreaches > 0) verdict = "UNCAUGHT_SLA_BREACH";

  return {
    verdict,
    eventCount: events.length,
    ipcSamples: sorted.length,
    handlerSamples: handlerLatenciesUs.length,
    p50Us: percentile(50),
    p95Us: percentile(95),
    p99Us: percentile(99),
    maxUs,
    slaLimitUs: slaUs,
    slaBreaches,
    failoverPulses,
    priorityBoosts,
    maxPrioritySeen,
    anomalies,
    events: events.slice(0, 200),
  };
}
