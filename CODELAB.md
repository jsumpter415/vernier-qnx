# VERNIER Masterclass: 7-Step Microsecond Mutual-Watchdog Engineering on QNX 8.0

**Time to complete:** ~35 minutes  
**Target:** QNX Neutrino RTOS 8.0 (QNX Everywhere — QEMU `aarch64le` / `x86_64` or Raspberry Pi 4)  
**Host:** macOS (Apple Silicon / Intel), Linux, or Windows

In this 7-step QNX Everywhere Masterclass, you will build, run, stress-test, race against Linux CFS/EEVDF, self-heal, and forensically audit a **tri-layer mutual-watchdog system** on QNX 8.0 using native QNX Resource Managers (`io_read`, `io_write`, `procmgr_ability`), synchronous Message Passing (`MsgSend`/`MsgReply`), non-blocking Pulses (`MsgSendPulse`), `SCHED_FIFO` real-time priorities, a Phoenix process supervisor, and multi-core `tracelogger` `.kev` swimlane forensics.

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
   This produces `sentinel_resmgr`, `backup_watchdog`, `phoenix_supervisor`, and `vernier-fault` in `qnx-target/build/aarch64le/` (or `x86_64/`).

---

## Step 1: Verify the 500µs Nominal Lock & Zero-Copy `/vernier_ring` SHM

Start the host Flight Recorder:
```bash
npm start
```
Open `http://127.0.0.1:4800` (defaults to **Trace Replay** mode so you can inspect the instrument immediately, or switch to **QNX QEMU** once your target is booted).

On your QNX 8.0 target, launch Layer 1 under the Phoenix supervisor:
```sh
./phoenix_supervisor 10.0.2.2 &
./backup_watchdog 10.0.2.2 &
```
**What is happening inside the QNX microkernel:**
- `sentinel_resmgr` registers `/dev/sentinel` via `resmgr_attach()` with a multi-core `thread_pool_create()` (`lo_water=2`, `hi_water=4`, `maximum=6`), maps a cache-line-aligned lock-free SPSC shared memory ring (`/vernier_ring`) via `shm_open()`/`mmap()`, and locks down privileges via `procmgr_ability()`.
- `backup_watchdog` runs at `SCHED_FIFO` priority **40**, sends a `VERNIER_MSG_COURSE_CHECK` message every `500µs` via `MsgSendvs()`, and simultaneously drains `/vernier_ring` with `memory_order_acquire` to measure zero-copy SHM latency (`shm_rtt_us`) against synchronous `MsgSend` RTT.
- Both processes timestamp every exchange with `ClockCycles()` and stamp markers into QNX’s kernel trace buffer via `TraceEvent(_NTO_TRACE_INSERTUSRSTREVENT, ...)`.

**Verify on the oscilloscope:** CH1 (Primary) and CH2 (Backup RTT) stay comfortably below the `250µs` amber SLA ceiling, while the **Zero-Copy SHM** lower-bezel readout shows `~1.8–4.5µs` (~10× faster than synchronous IPC). Click **Audit .kev Trace** to run the independent `traceprinter` auditor.

---

## Step 2: Inspect POSIX `/dev/sentinel` (`cat`, `echo`, and `devctl`)

Because `/dev/sentinel` is a true QNX Resource Manager implementing `io_read`, `io_write`, `io_devctl`, and `iofunc_notify`, both standard POSIX shell tools and typed `devctl()` clients can inspect telemetry or inject faults:

```sh
cat /dev/sentinel
vernier-fault stats
echo "drift on" > /dev/sentinel
cat /dev/sentinel
echo "reset" > /dev/sentinel
```

**What to observe:**
- `cat /dev/sentinel` returns live telemetry (`seq`, `handler_us`, `drift`, `priority`, `fault_mask`, `reset_epoch`).
- `vernier-fault stats` invokes `devctl(fd, DCMD_VERNIER_GET_STATS, &stats, sizeof(stats), NULL)` to read typed kernel-level counters directly from the resource manager.
- `echo "<fault> on|off" > /dev/sentinel` (`drift`, `cpu`, `prio`, `kill`, `reset`) toggles faults and triggers `iofunc_notify_trigger()` notifications.
- After creating `/vernier_ring` and attaching `/dev/sentinel`, `sentinel_resmgr` calls `procmgr_ability()` to lock down its process capabilities while retaining only `PROCMGR_AID_PRIORITY` and `PROCMGR_AID_TRACE`.

---

## Step 3: QNX vs. Linux CPU Starvation Showdown

Click **Compare Linux** in the lower oscilloscope bezel to enable **CH4 · Linux CFS Baseline (µs)**, then throw the **CPU STARVATION** switch on the Left Control Bay (or run `vernier-fault cpu on` on QNX alongside `./qnx-target/scripts/run-linux-race.sh` on the host).

A medium-priority burner saturates the CPU on both operating systems simultaneously:
- **QNX 8.0 (`SCHED_FIFO`):** Strict preemptive priority scheduling guarantees that `/dev/sentinel` (prio 30) and `backup_watchdog` (prio 40) preempt the prio-22 burner instantaneously. CH1/CH2 remain locked well below `250µs`.
- **Linux (`CFS/EEVDF`):** General-purpose fair scheduling introduces `800–4500µs` jitter spikes. Watch the dashed **CH4** trace smash straight through the `250µs` amber SLA hairline.

**Expected result:** QNX maintains **NOMINAL LOCK** with zero missed deadlines while Linux breaches the SLA ceiling by an order of magnitude.

---

## Step 4: Catch Priority Inversion in Microseconds

Throw the **PRIORITY INVERSION** switch (or run `echo "prio on" > /dev/sentinel`).

A low-priority thread (prio **10**) acquires `g_shared_bus_lock` while `/dev/sentinel` (prio **30**) waits on it. Because the mutex is initialized with `PTHREAD_PRIO_INHERIT`, the QNX microkernel temporarily boosts the holder to priority 30 (`THREAD:THPRIORITY` in `tracelogger`). When worst-case lock hold time pushes RTT past `250µs`, `backup_watchdog` (prio **40**) immediately fires a non-blocking `MsgSendPulse(VERNIER_PULSE_DEADLINE)` and latches **FAILOVER_DEADLINE_MISS**.

**Verify with the Vernier Cursor:** Click **Freeze Sweep**, click the amber spike on the graticule (or press `←` / `→`), and read the exact `Δt` in microseconds along the lower bezel.

---

## Step 5: Trap Silent Course Drift

Click **Reset Watchdog Latch**, then throw **COURSE DRIFT** (or run `echo "drift on" > /dev/sentinel`).

Primary continues replying fast (`<30µs`), but its trajectory slips `+0.085 rad` past the `0.015 rad` ceiling. Because the mutual-watchdog verifies both **timing** and **course state**, `backup_watchdog` catches the slip on the very next cycle (~27–40µs) and latches **FAILOVER_COURSE_DRIFT**.

---

## Step 6: Phoenix Self-Healing on `KILL PRIMARY`

Click **Reset Watchdog Latch**, then throw **KILL PRIMARY** (or run `echo "kill on" > /dev/sentinel`).

`sentinel_resmgr` executes `_exit(99)` without cleanup:
1. **Instant Failover (~20µs):** QNX’s synchronous IPC immediately unblocks `backup_watchdog`’s `MsgSendvs()` with an error status. `backup_watchdog` fires `VERNIER_PULSE_FAILOVER` and assumes **AUTHORITY** before a single control frame is lost.
2. **Phoenix Self-Healing:** `phoenix_supervisor` (`SCHED_FIFO` prio **45**) detects the abnormal exit via `waitpid()`, stamps `VERNIER:PHOENIX_RESPAWN` into the kernel trace, and respawns `sentinel_resmgr` via `posix_spawn()`.
3. **Automatic Re-Lock:** `backup_watchdog` reconnects to `/dev/sentinel`, measures `recovery_us`, stamps `VERNIER:PHOENIX_RELOCK`, and reports the recovery time into the Microkernel Event Ledger.

---

## Step 7: Multi-Core `.kev` Swimlane Forensics & SHA-256 Proof Certificate Export

Capture a real QNX 8.0 kernel trace from your Mac host:
```bash
npm run qnx:trace
```
Or open the **LOG** folio on the right margin and **drag-and-drop** any `.kev` or `traceprinter` `.trace.txt` file directly into the recessed **DROP .KEV OR .TRACE.TXT CAPTURE** well (uploads `.kev` to `POST /api/trace/kev` for automatic Docker `traceprinter` decoding, and `.txt` to `POST /api/trace/ingest`).

Switch the top Center Graticule bezel toggle from **SCOPE** to **SWIMLANE**:
- Inspect **CPU 0 / CPU 1** multi-core `thread_pool_create()` execution spans color-coded by QNX priority and state.
- Scrub the hairline cursor across VERNIER user-event markers (`COURSE_OK`, `SND_PULSE`, `THPRIORITY`, `FAILOVER_*`, `PHOENIX_RESPAWN`).
- Verify the **IPC Message-Passing & Pulse Graph** along the lower strip showing exact IPC counts, `p50` latencies, and failover pulses between Primary, Backup, and Supervisor PIDs.

Finally, click **Export Proof (.MD)** or **Export Proof (.JSON)** inside the **LOG** folio audit strip to download a deterministic **SHA-256 Verification Proof Certificate** (`GET /api/proof/export?format=md|json`, stamped with `X-Vernier-SHA256`) summarizing IPC percentiles, zero-copy SHM speedup, Linux CFS jitter comparison, Phoenix recovery time, and trace audit markers.
