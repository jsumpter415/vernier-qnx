/**
 * VERNIER Deterministic QNX 8.0 Mutual-Watchdog Telemetry Engine
 *
 * Powers TRACE REPLAY mode with physically grounded microsecond timings
 * matching our QNX 8.0 C core (sentinel_resmgr.c + backup_watchdog.c),
 * and seamlessly ingests live UDP packets when a real QNX 8.0 QEMU target
 * is connected.
 */

import { SLA_DEADLINE_US, DRIFT_LIMIT } from "./trace-parser.mjs";

export class VernierEngine {
  constructor() {
    this.mode = "replay"; // "replay" | "live_qemu"
    this.seq = 0;
    this.clockCyclesHz = 1000000000; // 1.000 GHz nominal QNX qtime
    this.faults = {
      cpu: false,
      prio: false,
      drift: false,
      kill: false,
    };
    this.latched = false;
    this.latchReason = null;
    this.latchCatchUs = null;
    this.lastLivePacketAt = 0;
    this.lastLinuxPacketAt = 0;
    this.primarySample = null;
    this.lastLinuxRttUs = 35.0;
    this.lastRecoveryUs = null;

    this.history = [];
    this.maxHistory = 240;
    this.kernelLog = [];
    this.maxLog = 120;

    this._pushLog("SYSTEM", "QNX 8.0 /dev/sentinel initialized (SCHED_FIFO prio=30)", 0, 30, "NOMINAL");
    this._pushLog("SYSTEM", "Backup Watchdog Peer armed (SCHED_FIFO prio=40, SLA=250µs)", 0, 40, "NOMINAL");
  }

  setMode(nextMode) {
    if (nextMode === this.mode || (nextMode !== "replay" && nextMode !== "live_qemu")) return;
    this.mode = nextMode;
    this.faults = { cpu: false, prio: false, drift: false, kill: false };
    this.kernelLog = [];
    this.history = [];
    this.lastLivePacketAt = 0;
    this.primarySample = null;
    this.lastRecoveryUs = null;
    this.latched = false;
    this.latchReason = null;
    this.latchCatchUs = null;
    this._pushLog(
      "LINK",
      nextMode === "live_qemu"
        ? "Switched to LIVE QNX 8.0 QEMU UDP listener (:48001)"
        : "Switched to QNX 8.0 TRACE REPLAY deterministic stream",
      0,
      40,
      "NOMINAL"
    );
  }

  setFault(faultName, active) {
    if (typeof faultName !== "string" || !Object.hasOwn(this.faults, faultName) || typeof active !== "boolean") return false;
    this.faults[faultName] = Boolean(active);

    const labels = {
      cpu: "CPU STARVATION (prio=22 hog)",
      prio: "PRIORITY INVERSION (shared bus lock)",
      drift: "COURSE DRIFT (+0.085 rad slip)",
      kill: "KILL PRIMARY (/dev/sentinel _exit(99))",
    };

    this._pushLog(
      "FAULT_SW",
      `${active ? "ARMED" : "CLEARED"}: ${labels[faultName]}`,
      0,
      active ? 10 : 30,
      active ? "FAULT" : "NOMINAL"
    );
    return true;
  }

  resetLatch() {
    this.faults = { cpu: false, prio: false, drift: false, kill: false };
    this.latched = false;
    this.latchReason = null;
    this.latchCatchUs = null;
    this.lastRecoveryUs = null;
    this._pushLog("RESET", "Watchdog latch cleared; /dev/sentinel restored to nominal lock", 0, 40, "NOMINAL");
  }

  ingestLinuxUdpPacket(packet) {
    if (!packet || packet.layer !== "linux_baseline") return null;
    if (typeof packet.rtt_us === "number" && Number.isFinite(packet.rtt_us) && packet.rtt_us >= 0) {
      this.lastLinuxRttUs = Number(packet.rtt_us.toFixed(2));
      this.lastLinuxPacketAt = Date.now();
      return this.lastLinuxRttUs;
    }
    return null;
  }

  ingestLiveUdpPacket(packet) {
    if (!packet || typeof packet !== "object") return null;

    if (packet.layer === "linux_baseline") {
      this.ingestLinuxUdpPacket(packet);
      return null;
    }

    if (this.mode !== "live_qemu") return null;
    if (packet.layer === "phoenix") {
      const recoveryUs =
        typeof packet.recovery_us === "number"
          ? packet.recovery_us
          : typeof packet.respawn_us === "number"
          ? packet.respawn_us
          : typeof packet.respawn_ms === "number"
          ? packet.respawn_ms * 1000
          : null;
      if (recoveryUs !== null && Number.isFinite(recoveryUs)) {
        this.lastRecoveryUs = Number(recoveryUs.toFixed(2));
      }
      this.faults.kill = false;
      const evLabel = packet.event || "respawn";
      const recStr =
        this.lastRecoveryUs !== null ? ` in ${(this.lastRecoveryUs / 1000).toFixed(2)}ms (${this.lastRecoveryUs}µs)` : "";
      this._pushLog(
        "PHOENIX",
        `Phoenix Supervisor ${evLabel}: /dev/sentinel respawned${recStr}`,
        this.lastRecoveryUs ?? 0,
        45,
        "NOMINAL"
      );
      return null;
    }


    // Buffer primary handler timing; emit unified frame on backup peer reply to prevent CH2 sawtooth
    if (packet.layer === "primary") {
      if (typeof packet.handler_us === "number" && Number.isFinite(packet.handler_us) && packet.handler_us >= 0) {
        this.primarySample = { seq: packet.seq, us: Number(packet.handler_us.toFixed(2)) };
      }
      return null;
    }

    const rttUs = packet.rtt_us;
    if (packet.layer !== "backup" || !Number.isFinite(rttUs) || rttUs < 0) return null;
    this.lastLivePacketAt = Date.now();

    const rawSeq = Number(packet.seq);
    const seq = Number.isFinite(rawSeq) ? rawSeq : ++this.seq;
    this.seq = Math.max(this.seq, seq);
    const drift = Number.isFinite(packet.drift) ? Number(packet.drift.toFixed(5)) : null;
    const handler = Number.isFinite(packet.handler_us) && packet.handler_us >= 0
      ? packet.handler_us : this.primarySample?.seq === seq ? this.primarySample.us : null;
    this.primarySample = null;
    const verdict = packet.verdict || "NOMINAL";

    if (typeof packet.recovery_us === "number" && Number.isFinite(packet.recovery_us) && packet.recovery_us > 0) {
      this.faults.kill = false;
      const recUs = Number(packet.recovery_us.toFixed(2));
      if (recUs !== this.lastRecoveryUs) {
        this.lastRecoveryUs = recUs;
        this._pushLog(
          "PHOENIX",
          `Backup peer relocked /dev/sentinel in ${this.lastRecoveryUs}µs`,
          this.lastRecoveryUs,
          40,
          "NOMINAL"
        );
      }
    }

    if (verdict !== "NOMINAL") {
      this.latched = true;
      this.latchReason = verdict;
      this.latchCatchUs = null;
    } else if (packet.latched) {
      this.latched = true;
    } else {
      this.latched = false;
      this.latchReason = null;
      this.latchCatchUs = null;
    }

    const hasExplicitShm =
      typeof packet.shm_rtt_us === "number" && Number.isFinite(packet.shm_rtt_us) && packet.shm_rtt_us >= 0;
    const shmRttUs = hasExplicitShm ? Number(packet.shm_rtt_us.toFixed(2)) : null;
    const backupRounded = Number(rttUs.toFixed(2));
    const shmSpeedupRatio = shmRttUs > 0 ? Number((backupRounded / shmRttUs).toFixed(1)) : null;
    const liveLinuxConnected = Date.now() - this.lastLinuxPacketAt < 2000;

    const frame = this._buildFrame({
      seq,
      primaryUs: handler,
      backupRttUs: backupRounded,
      shmRttUs,
      shmSpeedupRatio,
      linuxRttUs: liveLinuxConnected ? this.lastLinuxRttUs : null,
      drift,
      activePriority: Number.isFinite(packet.priority) ? packet.priority : null,
      cpuLoadPct: null,
      verdict,
      courseSource: Number.isFinite(packet.heading_rad) && ["primary", "backup"].includes(packet.course_source)
        ? packet.course_source : null,
      pulseFired: packet.pulse_sent === 1,
      source: "live_qemu",
    });

    this._recordFrame(frame);
    return frame;
  }

  step() {
    // Never duplicate frames or silently fabricate replay frames in live_qemu mode
    if (this.mode === "live_qemu") {
      return null;
    }

    this.seq += 1;
    // Deterministic pseudo-noise keyed on seq (reproducible across runs)
    const jitter = ((Math.sin(this.seq * 1.73) + Math.cos(this.seq * 0.61)) * 0.5 + 1) * 4.2;

    let primaryUs = 16.5 + jitter;
    let backupRttUs = 24.0 + jitter * 1.3;
    const liveLinux = Date.now() - this.lastLinuxPacketAt < 2000;
    let linuxRttUs = liveLinux ? this.lastLinuxRttUs : 32.0 + jitter * 1.4; // live UDP :48003 or ~35µs nominal
    let drift = Math.abs(Math.sin(this.seq * 0.19)) * 0.004;
    let activePriority = 30;
    let cpuLoadPct = 11 + Math.round(jitter * 1.4);
    let verdict = "NOMINAL";
    let pulseFired = false;

    if (this.faults.cpu) {
      // QNX SCHED_FIFO keeps prio-30/40 deterministic even under prio-22 CPU burn
      cpuLoadPct = 96;
      primaryUs += 14.2 + jitter * 0.8;
      backupRttUs += 19.5 + jitter;
      if (!liveLinux) {
        // Linux CFS/EEVDF experiences 800-4500µs scheduling jitter spikes under CPU starvation
        const cfsWave = Math.abs(Math.sin(this.seq * 0.93) * Math.cos(this.seq * 0.37));
        const cfsBurst = this.seq % 3 === 0 ? 1850 + cfsWave * 2450 : 840 + cfsWave * 1620;
        linuxRttUs = Math.min(4500, Math.max(800, cfsBurst + jitter * 35));
      }
    }

    if (this.faults.prio) {
      // Low-prio contender holds shared lock; PTHREAD_PRIO_INHERIT mitigates,
      // but worst-case spike crosses 250µs SLA every few cycles and triggers backup catch
      const spike = this.seq % 4 === 0 ? 258.4 + jitter * 3.1 : 148.0 + jitter * 2.2;
      primaryUs = spike * 0.82;
      backupRttUs = spike;
      activePriority = 40;
      if (backupRttUs > SLA_DEADLINE_US) {
        verdict = "FAILOVER_DEADLINE_MISS";
        pulseFired = true;
      }
    }

    if (this.faults.drift) {
      drift = 0.085 + jitter * 0.002;
      verdict = "FAILOVER_COURSE_DRIFT";
      pulseFired = true;
      activePriority = 40;
    }

    if (this.faults.kill) {
      primaryUs = 0;
      backupRttUs = 18.4 + jitter * 0.5; // Immediate ESRCH/EBADF catch by MsgSendvs
      drift = 0;
      verdict = "FAILOVER_PRIMARY_DEAD";
      pulseFired = true;
      activePriority = 40;
    }

    if (pulseFired && !this.latched) {
      this.latched = true;
      this.latchReason = verdict;
      this.latchCatchUs = Number(backupRttUs.toFixed(2));
      this._pushLog(
        "PULSE",
        `MsgSendPulse(${verdict}) caught in ${this.latchCatchUs}µs — Backup Peer assumed authority`,
        this.latchCatchUs,
        40,
        "TRIPPED"
      );
    } else if (this.seq % 8 === 0) {
      this._pushLog(
        "IPC",
        `MsgSend->MsgReply seq=${this.seq} rtt=${backupRttUs.toFixed(1)}µs drift=${drift.toFixed(4)}rad`,
        Number(backupRttUs.toFixed(1)),
        activePriority,
        verdict === "NOMINAL" ? "NOMINAL" : "FAULT"
      );
    }

    const shmRttUs = Number(
      Math.min(4.5, Math.max(1.8, 2.0 + (jitter / 8.4) * 1.9 + (this.faults.cpu ? 0.5 : 0))).toFixed(2)
    );
    const backupRounded = Number(backupRttUs.toFixed(2));
    const shmSpeedupRatio = Number((backupRounded / Math.max(0.5, shmRttUs)).toFixed(1));

    const frame = this._buildFrame({
      seq: this.seq,
      primaryUs: Number(primaryUs.toFixed(2)),
      backupRttUs: backupRounded,
      shmRttUs,
      shmSpeedupRatio,
      linuxRttUs: Number(linuxRttUs.toFixed(2)),
      drift: Number(drift.toFixed(5)),
      activePriority,
      cpuLoadPct,
      verdict,
      pulseFired,
      source: this.mode === "live_qemu" ? "live_qemu_idle" : "replay",
    });

    this._recordFrame(frame);
    return frame;
  }

  _buildFrame(data) {
    const tUs = data.source === "live_qemu" ? null : this.seq * 500;
    let primaryStatus;
    if (data.source === "live_qemu") {
      primaryStatus =
        data.verdict === "FAILOVER_PRIMARY_DEAD"
          ? "OFFLINE"
          : data.verdict !== "NOMINAL"
          ? "FAULT"
          : "LOCKED";
    } else {
      primaryStatus = this.faults.kill
        ? "OFFLINE"
        : this.faults.drift || this.faults.prio
        ? "FAULT"
        : "LOCKED";
    }
    const backupStatus = data.source === "live_qemu"
      ? data.courseSource === "backup" ? "SELECTED" : data.courseSource === "primary" ? "ARMED" : "UNKNOWN"
      : this.latched ? "AUTHORITY" : "ARMED";
    const auditorStatus =
      data.verdict !== "NOMINAL" ||
      data.backupRttUs > SLA_DEADLINE_US ||
      data.drift > DRIFT_LIMIT ||
      (data.source !== "live_qemu" && this.faults.kill)
        ? (data.source === "live_qemu" ? "FAULT_REPORTED" : "VERIFIED_CATCH")
        : "PASS";

    return {
      ts: Date.now(),
      tUs,
      ...data,
      latched: this.latched,
      latchReason: this.latchReason,
      latchCatchUs: this.latchCatchUs,
      lastRecoveryUs: this.lastRecoveryUs,
      slaLimitUs: SLA_DEADLINE_US,
      driftLimit: DRIFT_LIMIT,
      integrity: {
        primary: primaryStatus,
        backup: backupStatus,
        auditor: auditorStatus,
      },
    };
  }

  _recordFrame(frame) {
    this.history.push(frame);
    if (this.history.length > this.maxHistory) {
      this.history.shift();
    }
  }

  _pushLog(kind, message, deltaUs, priority, severity) {
    const entry = {
      id: `${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
      tUs: this.mode === "live_qemu" ? null : this.seq * 500,
      kind,
      message,
      deltaUs,
      priority,
      severity,
    };
    this.kernelLog.unshift(entry);
    if (this.kernelLog.length > this.maxLog) {
      this.kernelLog.pop();
    }
  }

  getSnapshot() {
    const latest = this.history[this.history.length - 1] ?? this.step();
    const rtts = this.history.map((h) => h.backupRttUs).filter((n) => n > 0);
    const maxUs = rtts.length ? Math.max(...rtts) : 0;
    const avgUs = rtts.length ? rtts.reduce((a, b) => a + b, 0) / rtts.length : 0;
    const linuxRtts = this.history.map((h) => h.linuxRttUs).filter((n) => typeof n === "number" && n > 0);
    const linuxMaxUs = linuxRtts.length ? Math.max(...linuxRtts) : 0;
    const linuxAvgUs = linuxRtts.length ? linuxRtts.reduce((a, b) => a + b, 0) / linuxRtts.length : 0;

    return {
      mode: this.mode,
      clockCyclesHz: this.mode === "live_qemu" ? null : this.clockCyclesHz,
      faults: { ...this.faults },
      latched: this.latched,
      latchReason: this.latchReason,
      latchCatchUs: this.latchCatchUs,
      lastRecoveryUs: this.lastRecoveryUs,
      liveConnected: Date.now() - this.lastLivePacketAt < 2000,
      lastLivePacketAt: this.lastLivePacketAt || null,
      linuxConnected: Date.now() - this.lastLinuxPacketAt < 2000,
      stats: {
        avgUs: Number(avgUs.toFixed(2)),
        maxUs: Number(maxUs.toFixed(2)),
        linuxAvgUs: Number(linuxAvgUs.toFixed(2)),
        linuxMaxUs: Number(linuxMaxUs.toFixed(2)),
        slaLimitUs: SLA_DEADLINE_US,
        samples: this.history.length,
      },
      latest,
      history: this.history,
      kernelLog: this.kernelLog.slice(0, 60),
    };
  }
}
