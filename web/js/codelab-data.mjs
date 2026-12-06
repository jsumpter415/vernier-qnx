/**
 * Interactive 7-Step QNX Everywhere Masterclass
 * Synced directly to the Left Control Bay fault switches, Compare Linux bezel,
 * Swimlane forensic analyzer, and Center Graticule.
 */

export const CODELAB_STEPS = [
  {
    id: "step-baseline",
    stepNum: 1,
    title: "500µs Nominal Lock & Zero-Copy SHM",
    targetFault: null,
    summary:
      "Observe CH1 (/dev/sentinel) and CH2 (Backup Peer) running synchronous QNX MsgSend/MsgReply under 50µs alongside the lock-free /vernier_ring Zero-Copy SHM readout (~2µs, ~10× faster). Click 'Audit .kev Trace' to verify.",
    command: "tracelogger -w -s 2 -f /tmp/vernier.kev && traceprinter -f /tmp/vernier.kev",
    expected: "CH1/CH2 stay well below the 250µs SLA hairline; Zero-Copy SHM reads ~1.8–4.5µs.",
  },
  {
    id: "step-posix",
    stepNum: 2,
    title: "POSIX /dev/sentinel (cat / echo / devctl)",
    targetFault: null,
    summary:
      "Because /dev/sentinel is a multi-threaded QNX Resource Manager (thread_pool_create, io_read, io_write, io_devctl, iofunc_notify, procmgr_ability), inspect it with standard POSIX tools or typed devctl() stats.",
    command: 'cat /dev/sentinel\nvernier-fault stats\necho "drift on" > /dev/sentinel && echo "reset" > /dev/sentinel',
    expected: "cat prints live JSON telemetry; vernier-fault stats queries DCMD_VERNIER_GET_STATS via devctl().",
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
    title: "Multi-Core Swimlane & SHA-256 Proof Export",
    targetFault: null,
    summary:
      "Toggle the top graticule bezel to SWIMLANE to inspect thread_pool_create() CPU0/CPU1 execution spans, IPC edges, and pulse markers. Then click 'Export Proof (.MD)' or '(.JSON)' in the LOG folio for a SHA-256 signed certificate.",
    command: "npm run qnx:trace   # or Export Proof (.MD / .JSON) in LOG folio",
    expected: "CPU0/CPU1 swimlane + IPC graph render immediately; Proof Certificate downloads with X-Vernier-SHA256.",
  },
];
