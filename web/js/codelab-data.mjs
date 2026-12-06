/**
 * Interactive 7-Step QNX Everywhere Masterclass
 * Synced directly to the Left Control Bay fault switches, Compare Linux bezel,
 * Swimlane forensic analyzer, and Center Graticule.
 */

export const CODELAB_STEPS = [
  {
    id: "step-baseline",
    stepNum: 1,
    title: "Verify 500µs Nominal Lock",
    targetFault: null,
    summary:
      "Observe CH1 (/dev/sentinel) and CH2 (Backup Peer) running synchronous QNX MsgSend/MsgReply course checks under 50µs. Click 'Audit .kev Trace' to inspect a real QNX 8.0 traceprinter capture.",
    command: "tracelogger -w -s 2 -f /tmp/vernier.kev && traceprinter -f /tmp/vernier.kev",
    expected: "CH1/CH2 remain well below the 250µs amber SLA hairline at PRIO 30.",
  },
  {
    id: "step-posix",
    stepNum: 2,
    title: "POSIX /dev/sentinel (cat / echo)",
    targetFault: null,
    summary:
      "Because /dev/sentinel is a native QNX Resource Manager with io_read, io_write, and procmgr_ability() least-privilege sandboxing, any POSIX shell can read live telemetry or inject faults without custom clients.",
    command: 'cat /dev/sentinel\necho "drift on" > /dev/sentinel && echo "reset" > /dev/sentinel',
    expected: "cat prints live JSON/KV telemetry (seq, handler_us, drift, prio); echo toggles faults in real time.",
  },
  {
    id: "step-cpu-linux",
    stepNum: 3,
    title: "QNX vs. Linux CPU Starvation Showdown",
    targetFault: "cpu",
    summary:
      "Enable 'Compare Linux' in the lower bezel, then throw CPU STARVATION. A prio=22 burner saturates the core: QNX SCHED_FIFO keeps CH1/CH2 deterministic (<60µs), while Linux CFS/EEVDF (CH4) blows past the 250µs SLA.",
    command: "vernier-fault cpu on   # alongside ./qnx-target/scripts/run-linux-race.sh",
    expected: "QNX CH1/CH2 stay locked under 250µs; CH4 dashed Linux trace spikes 800–4500µs.",
  },
  {
    id: "step-prio",
    stepNum: 4,
    title: "Catch Priority Inversion in µs",
    targetFault: "prio",
    summary:
      "Arm PRIORITY INVERSION. A prio=10 thread holds the shared bus mutex. Even with PTHREAD_PRIO_INHERIT, worst-case contention crosses the 250µs SLA—watch Backup Peer fire MsgSendPulse to catch it.",
    command: "vernier-fault prio on",
    expected: "CH2 pierces the 250µs hairline; Annunciator trips FAILOVER_DEADLINE_MISS.",
  },
  {
    id: "step-drift",
    stepNum: 5,
    title: "Trap Silent Course Drift",
    targetFault: "drift",
    summary:
      "Reset the latch, then arm COURSE DRIFT. Primary slips +0.085 rad past the 0.015 rad tolerance while still replying fast. Primary validates the request checksum and reports measured_drift; Backup Peer trips failover on the next cycle.",
    command: 'echo "drift on" > /dev/sentinel',
    expected: "Sub-40µs catch with FAILOVER_COURSE_DRIFT stamped into the kernel log.",
  },
  {
    id: "step-kill-phoenix",
    stepNum: 6,
    title: "Phoenix Self-Healing on KILL PRIMARY",
    targetFault: "kill",
    summary:
      "Reset the latch, then arm KILL PRIMARY (_exit(99)). QNX immediately unblocks MsgSendvs so Backup Peer takes AUTHORITY in ~20µs, while phoenix_supervisor (SCHED_FIFO prio 45) detects the exit, stamps VERNIER:PHOENIX_RESPAWN, and re-locks Primary.",
    command: "./phoenix_supervisor 10.0.2.2 &   # then: echo \"kill on\" > /dev/sentinel",
    expected: "Instant AUTHORITY failover followed by PHOENIX_RESPAWN & PHOENIX_RELOCK recovery telemetry.",
  },
  {
    id: "step-swimlane",
    stepNum: 7,
    title: "Multi-Core .kev Swimlane Forensics",
    targetFault: null,
    summary:
      "Toggle the top graticule bezel to SWIMLANE and drop a .kev or .trace.txt capture into the LOG folio well. Inspect CPU0/CPU1 thread execution spans, IPC message-passing edges, and failover pulse markers.",
    command: "npm run qnx:trace   # or drop captures/vernier_live.kev into LOG folio",
    expected: "CPU0/CPU1 swimlane bands, VERNIER markers, and IPC p50/pulse topology render immediately.",
  },
];
