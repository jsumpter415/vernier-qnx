/**
 * Interactive 5-Step QNX Everywhere Codelab
 * Synced directly to the Left Control Bay fault switches and Center Graticule.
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
    id: "step-cpu",
    stepNum: 2,
    title: "Survive CPU Starvation (SCHED_FIFO)",
    targetFault: "cpu",
    summary:
      "Throw the CPU STARVATION switch. A medium-priority (prio=22) burner saturates the core, yet QNX 8.0 preemptive SCHED_FIFO keeps /dev/sentinel (prio=30) and Backup Peer (prio=40) inside budget.",
    command: "vernier-fault cpu on",
    expected: "Zero missed deadlines; CH2 rises slightly but stays locked under 250µs.",
  },
  {
    id: "step-prio",
    stepNum: 3,
    title: "Catch Priority Inversion in µs",
    targetFault: "prio",
    summary:
      "Arm PRIORITY INVERSION. A prio=10 thread holds the shared bus mutex. Even with PTHREAD_PRIO_INHERIT, worst-case contention crosses the 250µs SLA—watch Backup Peer fire MsgSendPulse to catch it.",
    command: "vernier-fault prio on",
    expected: "CH2 pierces the 250µs hairline; Annunciator trips FAILOVER_DEADLINE_MISS.",
  },
  {
    id: "step-drift",
    stepNum: 4,
    title: "Trap Silent Course Drift",
    targetFault: "drift",
    summary:
      "Reset the latch, then arm COURSE DRIFT. Primary slips +0.085 rad past the 0.015 rad tolerance while still replying fast. Primary validates the request checksum and reports measured_drift; Backup Peer trips failover on the very next cycle.",
    command: "vernier-fault drift on",
    expected: "Sub-40µs catch with FAILOVER_COURSE_DRIFT stamped into the kernel log.",
  },
  {
    id: "step-kill",
    stepNum: 5,
    title: "Instant Failover on Primary Death",
    targetFault: "kill",
    summary:
      "Reset the latch, then arm KILL PRIMARY (_exit(99)). QNX's microkernel immediately unblocks MsgSendvs with ESRCH/EBADF so Backup Peer takes authority in ~20µs—zero silent hangs.",
    command: "vernier-fault kill on",
    expected: "CH1 drops to 0µs; CH2 spikes amber and latches AUTHORITY immediately.",
  },
];
