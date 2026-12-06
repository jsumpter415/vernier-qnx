# VERNIER Codelab: Microsecond Mutual-Watchdog Engineering on QNX 8.0

**Time to complete:** ~25 minutes  
**Target:** QNX Neutrino RTOS 8.0 (QNX Everywhere — QEMU `aarch64le` / `x86_64` or Raspberry Pi 4)  
**Host:** macOS (Apple Silicon / Intel), Linux, or Windows

In this codelab, you will build, run, stress-test, and forensically audit a **tri-layer mutual-watchdog system** on QNX 8.0 using native QNX Resource Managers, synchronous Message Passing (`MsgSend`/`MsgReply`), non-blocking Pulses (`MsgSendPulse`), `SCHED_FIFO` real-time priorities, and `tracelogger` kernel traces.

---

## Step 0: Set Up Your QNX Everywhere Environment on macOS

1. Activate your free non-commercial license at [qnx.com/products/everywhere](https://www.qnx.com/products/everywhere).
2. In **QNX Software Center (QSC)**, install:
   - `QNX Software Development Platform 8.0` (`~/qnx800`)
   - `QNX SDP 8.0 Linux Host Tools` (under *Manage Installation -> Available*)
   - `QNX 8.0 Quick Start Target Image for QEMU`
3. Install Homebrew QEMU on macOS:
   ```bash
   brew install qemu
   ```
4. Cross-compile VERNIER’s QNX 8.0 C binaries from macOS using our Ubuntu `linux/amd64` Docker wrapper:
   ```bash
   npm run qnx:build
   ```
   This produces `sentinel_resmgr`, `backup_watchdog`, and `vernier-fault` in `qnx-target/build/aarch64le/`.

---

## Step 1: Verify the 500µs Nominal Lock

Start the host Flight Recorder:
```bash
npm start
```
Open `http://127.0.0.1:4800` (defaults to **Trace Replay** mode so you can inspect the instrument immediately, or switch to **QNX QEMU** once your target is booted).

On your QNX 8.0 target, launch Layer 1:
```sh
./sentinel_resmgr 10.0.2.2 &
./backup_watchdog 10.0.2.2 &
```
**What is happening inside the QNX microkernel:**
- `sentinel_resmgr` registers `/dev/sentinel` via `resmgr_attach()` at `SCHED_FIFO` priority **30**.
- `backup_watchdog` runs at `SCHED_FIFO` priority **40** and sends a `VERNIER_MSG_COURSE_CHECK` message every `500µs` via `MsgSendvs()`.
- Both processes timestamp every exchange with `ClockCycles()` and stamp markers into QNX’s kernel trace buffer via `TraceEvent(_NTO_TRACE_INSERTUSRSTREVENT, ...)`.

**Verify on the oscilloscope:** CH1 (Primary) and CH2 (Backup RTT) stay comfortably below the `250µs` amber SLA ceiling. Click **Audit .kev Trace** to run the independent `traceprinter` auditor.

---

## Step 2: Survive CPU Starvation (`SCHED_FIFO` Determinism)

Throw the **CPU STARVATION** switch on the Left Control Bay (or run `vernier-fault cpu on` on QNX).

A medium-priority thread (`SCHED_FIFO` priority **22**) begins burning CPU cycles continuously. On a general-purpose OS, this introduces multi-millisecond scheduling jitter. On QNX 8.0, strict preemptive priority scheduling guarantees that `/dev/sentinel` (prio 30) and `backup_watchdog` (prio 40) preempt the burner instantaneously.

**Expected result:** Zero missed deadlines; the Annunciator stays **NOMINAL LOCK**.

---

## Step 3: Catch Priority Inversion in Microseconds

Throw the **PRIORITY INVERSION** switch (or run `vernier-fault prio on`).

A low-priority thread (prio **10**) acquires `g_shared_bus_lock` while `/dev/sentinel` (prio **30**) waits on it. Because the mutex is initialized with `PTHREAD_PRIO_INHERIT`, the QNX microkernel temporarily boosts the holder to priority 30 (`THREAD:THPRIORITY` in `tracelogger`). When worst-case lock hold time pushes RTT past `250µs`, `backup_watchdog` (prio **40**) immediately fires a non-blocking `MsgSendPulse(VERNIER_PULSE_DEADLINE)` and latches **FAILOVER_DEADLINE_MISS**.

**Verify with the Vernier Cursor:** Click **Freeze Sweep**, click the amber spike on the graticule (or press `←` / `→`), and read the exact `Δt` in microseconds along the lower bezel.

---

## Step 4: Trap Silent Course Drift

Click **Reset Watchdog Latch**, then throw **COURSE DRIFT** (or run `vernier-fault drift on`).

Primary continues replying fast (`<30µs`), but its trajectory slips `+0.085 rad` past the `0.015 rad` ceiling. Because the mutual-watchdog verifies both **timing** and **course state**, `backup_watchdog` catches the slip on the very next cycle (~27–40µs) and latches **FAILOVER_COURSE_DRIFT**.

---

## Step 5: Instant Failover on Primary Death

Click **Reset Watchdog Latch**, then throw **KILL PRIMARY** (or run `vernier-fault kill on`).

`sentinel_resmgr` executes `_exit(99)` without cleanup. Instead of waiting for a multi-second TCP or software heartbeat timeout, QNX’s synchronous IPC immediately unblocks `backup_watchdog`’s `MsgSendvs()` with an error status in ~20µs. `backup_watchdog` fires `VERNIER_PULSE_FAILOVER` and assumes **AUTHORITY** before a single control frame is lost.

---

## Step 6: Capture & Audit a Real QNX 8.0 `.kev` Kernel Trace

Run the automated capture script from your Mac host:
```bash
npm run qnx:trace
```
This runs `tracelogger -w -s 2` on the QNX 8.0 target, decodes the `.kev` file with `traceprinter`, and POSTs it to `/api/trace/ingest` so Layer 2 independently verifies every microsecond claim made by Layer 1.
