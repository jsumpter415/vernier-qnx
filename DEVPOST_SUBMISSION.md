# VERNIER — Devpost Submission & 2-Minute Demo Script

## Project Title
**VERNIER**

## Tagline (max 120 chars)
Tri-layer QNX 8.0 microsecond mutual-watchdog, kernel trace flight recorder, and interactive fault-injection codelab.

## Target Category & Bonus Prizes
- **Primary Category:** Best of Developer Tooling & Host Tools
- **Bonus 1:** Best use of QNX-specific Technologies
- **Bonus 2:** Best Codelab / Tutorial (`CODELAB.md` + embedded interactive `LAB` folio)

---

## Inspiration
QNX Neutrino 8.0 powers systems where a missed microsecond deadline is a physical failure—robotics, medical devices, and 275M+ vehicles. Yet verifying that real-time processes stay on course without silently slipping usually means juggling raw `tracelogger` captures inside legacy Eclipse-based tooling, with no easy way to actively *attack* your own QNX target and prove your fail-safes actually catch faults in microseconds.

## What It Does
**VERNIER** is a three-layer mutual-verification system where each layer checks the others so nothing can slip off course undetected:
1. **Layer 1 — QNX 8.0 Multi-Core Mutual-Watchdog, Zero-Copy SHM & Phoenix Core (`qnx-target/`):** A multi-core QNX Resource Manager (`/dev/sentinel`, `thread_pool_create`, POSIX `cat`/`echo` `io_read`/`io_write`, typed `io_devctl` + `vernier-fault stats`, `iofunc_notify` async events, `_Alignas(64)` lock-free `/vernier_ring` shared memory, `procmgr_ability()` sandboxing) supervised by `phoenix_supervisor` (`SCHED_FIFO` prio 45, automatic `posix_spawn` respawn in ~18ms) and cross-checked every `500µs` by `backup_watchdog` (`SCHED_FIFO` prio 40, `MsgSendvs` + zero-copy SHM RTT, rising-edge `MsgSendPulse`, `ClockCycles()`, `TraceEvent`). Paired with a portable Ubuntu **Linux CFS Baseline** (`linux-baseline/`) for a live QNX vs. Linux CPU Starvation showdown.
2. **Layer 2 — Independent Kernel Flight Recorder, `.kev` Auto-Decoder, Swimlane & SHA-256 CI Proof (`server/`):** A zero-dependency host server receiving live QNX (`:48001`) and Linux CFS (`:48003`) UDP telemetry, auto-decoding uploaded `.kev` binaries via Docker `traceprinter`, building multi-core `CPU0`/`CPU1` thread swimlanes + IPC graphs, and exporting deterministic **SHA-256 CI Verification Certificates** (`GET /api/proof/export?format=md|json`).
3. **Layer 3 — Phosphor Oscilloscope, Multi-Core Swimlane & 7-Step Masterclass (`web/` + `CODELAB.md`):** An avionics flight-test rack UI with guarded fault switches, a 4-channel oscilloscope (`CH1–CH3` + **CH4 Compare Linux CFS**), live **Zero-Copy SHM** speedup readout, a `SCOPE`/`SWIMLANE` toggle with IPC graph, a `.kev / .trace.txt` drag-and-drop well, **Export Proof (.MD / .JSON)** plungers, and a **7-step QNX Everywhere Masterclass Codelab**.

## How We Built It & Evidence of QNX 8.0 Use
- **Cross-compiled on macOS for QNX 8.0 (`x86_64` & `aarch64le`)** using QNX SDP 8.0 Linux Host Tools (`qcc -Vgcc_ntox86_64` / `-Vgcc_ntoaarch64le`) inside a repeatable `linux/amd64` Docker container (`qnx-target/scripts/build-qnx.sh`).
- **Built & booted a live 582 MB QNX 8.0.0 QEMU image** (`mkqnximage`) running `procnto-smp-instr`, with `/dev/sentinel` (`sentinel_resmgr`), `backup_watchdog`, and `vernier-fault` baked in.
- **Verified with a real QNX 8.0 `tracelogger -w` capture:** Recorded a 4.16 MB live `.kev` trace (`109,310` kernel events, `2,967` IPC samples, `p50 = 182µs`) from QNX 8.0.0 (`procnto-smp-instr`), auto-decoded via Docker `traceprinter`, proving nominal `VERNIER:COURSE_OK` (`6–15µs` `/dev/sentinel` handler time), `VERNIER:PRIMARY_KILLED` (`seq=839`), `VERNIER:FAILOVER_PRIMARY_DEAD` (`seq=840`), `phoenix_supervisor` respawn in `18.17 ms`, and `VERNIER:PHOENIX_RELOCK` (`seq=849`, `24.31 ms`). An authentic slice is committed in `server/fixtures/real_qnx8_trace.txt` (`165` parsed kernel events, `p50 = 164µs`, `FAULT_CAUGHT_WITHIN_BUDGET`) and powers the **Audit .kev Trace** button in the UI.
- **Public Repository:** https://github.com/jsumpter415/vernier-qnx
- **Zero-dependency Node.js + vanilla HTML/CSS/Canvas:** No framework bloat—runs immediately with `npm test && npm start`.

## Challenges We Ran Into
- **macOS QNX 8.0 host workflow:** QNX SDP 8.0 host tools target Linux/Windows, so we scripted a reproducible Colima/Docker `linux/amd64` pipeline with pinned hostname/MAC for license persistence and compact `mkqnximage` builds.
- **Real `.kev` trace validation caught a real IPC bug:** Decoding our live QNX 8.0 `tracelogger` capture immediately exposed a `resmgr_msgread` offset mismatch (`0` vs `sizeof(io_msg_t)`), proving the value of pairing real kernel traces with host verification.

## Built With
`qnx`, `qnx-8.0`, `c`, `posix`, `qemu`, `docker`, `nodejs`, `html5-canvas`, `css`

---

## 2-Minute Demo Video Shot List
- **0:00–0:20 (The Hook):** Show live QNX 8.0 running in QEMU alongside **VERNIER** (`http://127.0.0.1:4800`). Explain the problem: proving hard real-time processes stay on course without silent slips.
- **0:20–0:45 (Nominal Lock, Zero-Copy SHM & Masterclass):** Point out the 4-channel phosphor oscilloscope (`CH1 /dev/sentinel`, `CH2 Backup Peer RTT`, `CH3 QNX Priority Rail 10–40`, `CH4 Compare Linux CFS`), the `Zero-Copy SHM` speedup readout, and the `250µs` amber SLA hairline. Toggle the `LAB` notched tab to show the embedded 7-step QNX Everywhere Masterclass Codelab.
- **0:45–1:25 (Live Fault Injection):**
  1. Flip **CPU Starvation** (`prio=22` hog) → show QNX `SCHED_FIFO` keeps `prio=30/40` locked below SLA.
  2. Flip **Course Drift** → watch the Annunciator instantly trip amber (`FAILOVER_COURSE_DRIFT`), `BACKUP PEER` assume `AUTHORITY`, and `CH3` step to `PRIO 40`.
  3. Click **Freeze Sweep** and scrub the **Vernier `Δt` Cursor** onto the amber pulse to read the exact microsecond catch time.
  4. Click **Reset Watchdog Latch**, then flip **Kill Primary** (`_exit(99)`) → instant `FAILOVER_PRIMARY_DEAD` catch.
- **1:25–1:55 (Real QNX 8.0 `.kev` Proof & Multi-Core Swimlane):** Click **Audit .kev Trace** (or drop a `.kev`/`.trace.txt` file in the `LOG` well), flip the top bezel to **SWIMLANE**, and inspect the real QNX 8.0 `CPU 0`/`CPU 1` thread bands and IPC graph from `server/fixtures/real_qnx8_trace.txt` (`165`-event committed slice from our `109,310`-event live QNX 8.0 Phoenix capture, `6–15µs` `/dev/sentinel` handler time, `PHOENIX_RELOCK` at `24.31 ms`).
- **1:55–2:05 (Wrap):** Show `npm test` passing and the GitHub repo URL.
