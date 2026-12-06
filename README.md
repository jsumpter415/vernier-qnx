# VERNIER — QNX 8.0 Microsecond Mutual-Watchdog & Kernel Flight Recorder

**VERNIER** is a tri-layer mutual-verification system built for the **QNX Global Hackathon (QNX 8.0 / QNX Everywhere)**. Each layer independently checks the others on a microsecond cadence so no real-time process can drift off course, miss a deadline, or silently stall without being caught and proven in the microkernel event trace.

## Tri-Layer Architecture

1. **Layer 1 — QNX 8.0 Mutual-Watchdog Core (`qnx-target/`)**
   - `sentinel_resmgr.c`: Native QNX Resource Manager mounted at `/dev/sentinel` (`resmgr_attach`, `dispatch_create`, `dispatch_handler`), running at `SCHED_FIFO` priority 30 with `ClockCycles()` / `SYSPAGE_ENTRY(qtime)->cycles_per_sec` sub-microsecond timing and `PTHREAD_PRIO_INHERIT` mutexes.
   - `backup_watchdog.c`: Paired redundant peer running at `SCHED_FIFO` priority 40 that cross-checks `/dev/sentinel` every `500µs` via synchronous `MsgSendvs` / `MsgReply`. On deadline miss (`>250µs`), course drift (`>0.015 rad`), or abrupt primary death, it fires a non-blocking `MsgSendPulse` failover and stamps `TraceEvent(_NTO_TRACE_INSERTUSRSTREVENT, ...)` directly into QNX’s `tracelogger` buffer.
   - `fault_injector.c`: QNX CLI (`vernier-fault <cpu|prio|drift|kill|reset>`) sending live fault-injection IPC messages to `/dev/sentinel`.

2. **Layer 2 — Independent Kernel Flight Recorder & Auditor (`server/`)**
   - `trace-parser.mjs`: Parses real QNX 8.0 `traceprinter` output (produced from `tracelogger -w`) and independently audits `MsgSend` -> `MsgReply` latency, SLA ceiling breaches, `THPRIORITY` boosts, and `SND_PULSE` failovers.
   - `server.mjs`: Zero-dependency Node.js server streaming live telemetry via Server-Sent Events (`:4800`), listening for real QNX 8.0 UDP telemetry (`:48001`), and exposing `/api/trace/ingest` for live `.kev` audits.

3. **Layer 3 — Phosphor Oscilloscope Workbench & Codelab (`web/` + `CODELAB.md`)**
   - An avionics flight-test rack & phosphor oscilloscope interface with guarded fault-injection switches, a 3-channel 10×8 graticule with draggable Vernier `Δt` cursor, a live microkernel event ledger, and an embedded 5-step **QNX Everywhere Codelab**.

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
