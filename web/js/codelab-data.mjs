/**
 * Interactive 7-Step QNX Everywhere Masterclass
 * Synced directly to the Left Control Bay fault switches, Compare Linux bezel,
 * Swimlane forensic analyzer, and Center Graticule.
 */

export const CODELAB_STEPS = [
  {
    id: "step-baseline",
    stepNum: 1,
    title: "Read your first trace",
    targetFault: null,
    summary:
      "Replay simulates the waveform. Choose Try Sample Trace for a QNX training example, then open Log to see the result.",
    command: "tracelogger -w -s 2 -f /tmp/vernier.kev && traceprinter -f /tmp/vernier.kev",
    expected: "The sample exceeds the 250 µs limit. The green replay waveform and this training trace are separate.",
  },
  {
    id: "step-posix",
    stepNum: 2,
    title: "POSIX /dev/sentinel (cat / echo / devctl)",
    targetFault: null,
    summary:
      "Because /dev/sentinel is a multi-threaded QNX Resource Manager (thread_pool_create, io_read, io_write, io_devctl, iofunc_notify, procmgr_ability), inspect it with standard POSIX tools or typed devctl() stats.",
    command: 'cat /dev/sentinel\n./vernier-fault stats\necho "drift on" > /dev/sentinel && echo "reset" > /dev/sentinel',
    expected: "cat prints live telemetry; ./vernier-fault stats queries DCMD_VERNIER_GET_STATS via devctl().",
  },
  {
    id: "step-cpu-linux",
    stepNum: 3,
    title: "QNX vs. Linux CPU Starvation Showdown",
    targetFault: "cpu",
    summary:
      "Choose Compare Linux, then enable CPU Starvation. Replay illustrates load. Live results depend on the connected systems.",
    command: "./vernier-fault cpu on   # alongside ./qnx-target/scripts/run-linux-race.sh",
    expected: "Compare CH2 and CH4 against the limit. An offline channel has no current measurement.",
  },
  {
    id: "step-prio",
    stepNum: 4,
    title: "Catch Priority Inversion in µs",
    targetFault: "prio",
    summary:
      "Arm PRIORITY INVERSION. A prio=10 thread holds the shared bus mutex. Watch for a deadline miss if contention pushes a round trip over the limit.",
    command: "./vernier-fault prio on",
    expected: "Replay illustrates a deadline miss. Check actual timings on a live guest.",
  },
  {
    id: "step-drift",
    stepNum: 5,
    title: "Trap Silent Course Drift",
    targetFault: "drift",
    summary:
      "Reset the latch, then arm COURSE DRIFT. Primary slips +0.085 rad past the 0.015 rad tolerance while still replying fast. Primary validates the request checksum and reports measured_drift; Backup Peer trips failover on the next cycle.",
    command: 'echo "drift on" > /dev/sentinel',
    expected: "The replay shows FAILOVER_COURSE_DRIFT. On live QNX, its watchdog marker identifies the reported fault.",
  },
  {
    id: "step-kill-phoenix",
    stepNum: 6,
    title: "Phoenix Self-Healing on KILL PRIMARY",
    targetFault: "kill",
    summary:
      "Use a disposable QNX guest with Phoenix running. Reset the latch and choose Kill Primary. Check the trace for notification, backup selection and return to the primary.",
    command: "./phoenix_supervisor 10.0.2.2 &   # then: echo \"kill on\" > /dev/sentinel",
    expected: "Look for PHOENIX_RESPAWN and PHOENIX_RELOCK. Use the audit to check which software selection cycles completed.",
  },
  {
    id: "step-swimlane",
    stepNum: 7,
    title: "Review and download the audit",
    targetFault: null,
    summary:
      "Choose Swimlane to preview the events. In Log, choose Download Audit. JSON includes individual incident timestamps and the trace digest.",
    command: "npm run qnx:trace",
    expected: "Check the IPC result separately from software selection. The digest identifies the content and does not certify safety.",
  },
];
