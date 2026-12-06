# VERNIER — QNX 8.0 Microsecond Mutual-Watchdog & Kernel Flight Recorder

**VERNIER** is a tri-layer mutual-verification system built for the **QNX Global Hackathon (QNX 8.0 / QNX Everywhere)**. Each layer independently checks the others on a microsecond cadence so no real-time process can drift off course, miss a deadline, or silently stall without being caught and proven in the microkernel event trace.

## Tri-Layer Architecture

1. **Layer 1 — QNX 8.0 Mutual-Watchdog & Phoenix Self-Healing Core (`qnx-target/`)**
   - `sentinel_resmgr.c`: Native QNX Resource Manager mounted at `/dev/sentinel` (`resmgr_attach`, `dispatch_create`, `io_read`, `io_write`, `io_msg`), running at `SCHED_FIFO` priority 30 with `ClockCycles()`, `PTHREAD_PRIO_INHERIT` mutexes, and `procmgr_ability()` least-privilege sandboxing. Supports native POSIX shell inspection (`cat /dev/sentinel`) and fault control (`echo "drift on" > /dev/sentinel`).
   - `backup_watchdog.c`: Paired redundant peer running at `SCHED_FIFO` priority 40 that cross-checks `/dev/sentinel` every `500µs` via `MsgSendvs` / `MsgReply`. On deadline miss (`>250µs`), course drift (`>0.015 rad`), or abrupt primary death, it fires a rising-edge `MsgSendPulse` failover (drained by a prio-40 `MsgReceivePulse` thread), measures `recovery_us` on Phoenix relock, and stamps `TraceEvent(_NTO_TRACE_INSERTUSRSTREVENT, ...)` directly into `tracelogger`.
   - `phoenix_supervisor.c`: `SCHED_FIFO` priority 45 supervisor using `posix_spawn` + `waitpid` that detects abrupt primary exit (`_exit(99)`), stamps `VERNIER:PHOENIX_RESPAWN`, respawns `/dev/sentinel` immediately, and streams recovery telemetry over UDP `:48001`.
   - `fault_injector.c`: QNX CLI (`vernier-fault <cpu|prio|drift|kill|reset>`) sending live fault-injection IPC messages to `/dev/sentinel`.
   - **Linux CFS Baseline (`linux-baseline/`):** Portable POSIX C peer (`linux_watchdog.c` + `qnx-target/scripts/run-linux-race.sh`) streaming Ubuntu Linux CFS/EEVDF jitter over UDP `:48003` (controlled via `:48004`) for a live side-by-side QNX 8.0 vs. Linux CPU Starvation showdown.

2. **Layer 2 — Independent Kernel Flight Recorder, `.kev` Auto-Decoder & Swimlane Engine (`server/`)**
   - `trace-parser.mjs`: Parses real QNX 8.0 `traceprinter` output (`TRACE_CYCLES_PER_SEC`, `COMM`, `THREAD`, `USREVENT`), audits `p50`/`p99` IPC latency and SLA breaches, and generates `buildSwimlane()` (multi-core CPU0/CPU1 thread bands) + `buildIpcGraph()`.
   - `server.mjs`: Zero-dependency Node.js server streaming live telemetry via SSE (`:4800`), listening for live QNX 8.0 (`:48001`) and Linux CFS (`:48003`) UDP telemetry, forwarding fault toggles (`:48002`/`:48004`), and auto-decoding uploaded `.kev` files via Docker `traceprinter` (`POST /api/trace/kev`).

3. **Layer 3 — Phosphor Oscilloscope, Multi-Core Swimlane & 7-Step Masterclass (`web/` + `CODELAB.md`)**
   - An avionics flight-test rack interface with guarded fault-injection switches, a 4-channel oscilloscope (`CH1 Primary`, `CH2 Backup RTT`, `CH3 QNX Priority`, `CH4 Compare Linux CFS`), a `SCOPE` / `SWIMLANE` multi-core kernel analyzer with IPC graph, a `.kev / .trace.txt` drag-and-drop well, and a **7-step QNX Everywhere Masterclass Codelab**.

## Evidence of QNX 8.0 Use

| Artifact | QNX 8.0 Primitive / Connection |
| --- | --- |
| `qnx-target/src/sentinel_resmgr.c` | `resmgr_attach("/dev/sentinel")`, `dispatch_create`, `MsgReply`, `ClockCycles()`, `SYSPAGE_ENTRY(qtime)`, `TraceEvent(_NTO_TRACE_INSERTUSRSTREVENT)`, `SCHED_FIFO`, `PTHREAD_PRIO_INHERIT` |
| `qnx-target/src/backup_watchdog.c` | `ChannelCreate(_NTO_CHF_FIXED_PRIORITY)`, `ConnectAttach`, `MsgSendvs`, `MsgSendPulse`, `ClockCycles()`, `TraceEvent` |
| `qnx-target/src/fault_injector.c` | `_IO_MSG` custom QNX IPC subtype dispatch to `/dev/sentinel` |
| `qnx-target/Makefile` & `scripts/` | `qcc -Vgcc_ntoaarch64le` / `-Vgcc_ntox86_64`, Docker Linux Host Tools wrapper for macOS, QEMU `virt-8.2` QNX 8.0 Quick Start launcher, `tracelogger -w` + `traceprinter` capture script |
| `server/trace-parser.mjs` | Parses authentic QNX 8.0 `traceprinter` classes (`COMM:SND_MESSAGE`, `COMM:REPLY_MESSAGE`, `COMM:SND_PULSE`, `THREAD:THPRIORITY`, `USREVENT`) |

## Quick Start (Host Flight Recorder — Runs Immediately)

```bash
npm test
npm start
# Open http://127.0.0.1:4800
```

## Building & Running on Real QNX 8.0 (macOS + QNX Everywhere)

1. Install **QNX SDP 8.0** + **Linux Host Tools** + **Quick Start QEMU Image** via QNX Software Center into `~/qnx800`.
2. Install QEMU on macOS: `brew install qemu`
3. Cross-compile the QNX 8.0 binaries via Docker:
   ```bash
   npm run qnx:build
   ```
4. Boot the QNX 8.0 Quick Start QEMU image:
   ```bash
   QNX_IMG=~/qnx800/quickstart/qnx800-qemu-aarch64.img npm run qnx:qemu
   ```
5. Copy `qnx-target/build/aarch64le/*` to the target, start `sentinel_resmgr` and `backup_watchdog`, and switch **VERNIER** to **QNX QEMU** mode.
6. Capture and audit a live kernel trace:
   ```bash
   npm run qnx:trace
   ```

See [CODELAB.md](./CODELAB.md) for the full step-by-step hands-on tutorial.
