# VERNIER — QNX 8.0 Microsecond Mutual-Watchdog & Kernel Flight Recorder

**VERNIER** is a tri-layer mutual-verification system built for the **QNX Global Hackathon (QNX 8.0 / QNX Everywhere)**. Each layer independently checks the others on a microsecond cadence so no real-time process can drift off course, miss a deadline, or silently stall without being caught and proven in the microkernel event trace.

## Tri-Layer Architecture

1. **Layer 1 — QNX 8.0 Multi-Core Mutual-Watchdog, Zero-Copy SHM & Phoenix Core (`qnx-target/`)**
   - `sentinel_resmgr.c`: Multi-core QNX Resource Manager (`/dev/sentinel`) using `thread_pool_create()` / `thread_pool_start()`, `io_read` (`cat /dev/sentinel`), `io_write` (`echo "drift on" > /dev/sentinel`), `io_devctl` (`DCMD_VERNIER_GET_STATS`, `DCMD_VERNIER_SET_FAULT`, `DCMD_VERNIER_RESET`), `iofunc_notify` async wakeups, cache-line-aligned (`_Alignas(64)`) lock-free `/vernier_ring` shared memory (`shm_open` + `mmap`), `PTHREAD_PRIO_INHERIT`, and `procmgr_ability()` least-privilege sandboxing.
   - `backup_watchdog.c`: Paired `SCHED_FIFO` priority 40 peer cross-checking `/dev/sentinel` every `500µs` via `MsgSendvs`, draining `/vernier_ring` with `memory_order_acquire` to measure live `shm_rtt_us`, firing rising-edge `MsgSendPulse` failovers (drained by a prio-40 `MsgReceivePulse` thread), and recording `recovery_us` (`VERNIER:PHOENIX_RELOCK`) on respawn.
   - `phoenix_supervisor.c`: `SCHED_FIFO` priority 45 supervisor (`posix_spawn` + `waitpid`) that respawns `/dev/sentinel` in ~18ms on `_exit(99)` and stamps `VERNIER:PHOENIX_RESPAWN`.
   - `fault_injector.c`: QNX CLI (`vernier-fault <cpu|prio|drift|kill|reset|stats>`) supporting both `_IO_MSG` fault injection and typed `devctl(DCMD_VERNIER_GET_STATS)`.
   - **Linux CFS Baseline (`linux-baseline/`):** Portable POSIX C peer (`linux_watchdog.c` + `qnx-target/scripts/run-linux-race.sh`) streaming Ubuntu Linux CFS/EEVDF jitter over UDP `:48003` (controlled via `:48004`) for a live side-by-side QNX 8.0 vs. Linux CPU Starvation showdown.

2. **Layer 2 — Independent Kernel Flight Recorder, `.kev` Auto-Decoder, Swimlane & SHA-256 CI Proof (`server/`)**
   - `trace-parser.mjs`: Parses real QNX 8.0 `traceprinter` output (`TRACE_CYCLES_PER_SEC`, `COMM`, `THREAD`, `USREVENT`), audits `p50`/`p99` IPC latency and SLA breaches, and generates `buildSwimlane()` (multi-core CPU0/CPU1 thread bands) + `buildIpcGraph()`.
   - `proof-export.mjs` & `server.mjs`: Zero-dependency Node.js server streaming live telemetry via SSE (`:4800`), listening for QNX 8.0 (`:48001`) and Linux CFS (`:48003`) UDP telemetry, auto-decoding uploaded `.kev` files via Docker `traceprinter` (`POST /api/trace/kev`), and exporting deterministic **SHA-256 CI Verification Certificates** (`GET /api/proof/export?format=md|json`).

3. **Layer 3 — Phosphor Oscilloscope, Multi-Core Swimlane & 7-Step Masterclass (`web/` + `CODELAB.md`)**
   - An avionics flight-test rack interface with guarded fault switches, a 4-channel oscilloscope (`CH1 Primary`, `CH2 Backup RTT`, `CH3 QNX Priority`, `CH4 Compare Linux CFS`), live **Zero-Copy SHM** (`shm_rtt_us` + speedup factor) readout, `SCOPE`/`SWIMLANE` multi-core kernel analyzer, `.kev / .trace.txt` drag-and-drop well, **Export Proof (.MD / .JSON)** plungers, and a **7-step QNX Everywhere Masterclass Codelab**.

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
5. Copy `qnx-target/build/<ARCH>/*` (matching your QEMU target architecture: `x86_64` or `aarch64le`) to the target, start `phoenix_supervisor` and `backup_watchdog`, and switch **VERNIER** to **QNX QEMU** mode.
6. Capture and audit a live kernel trace:
   ```bash
   npm run qnx:trace
   ```

See [CODELAB.md](./CODELAB.md) for the full step-by-step hands-on tutorial.
