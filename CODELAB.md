# Follow a late reply from a QNX 8 process to a regression test

**Goal** — distinguish a late message from a watchdog notification, then check what happened next. The host exercise uses only Node.js 20+ and a browser. The native exercise requires a licensed QNX SDP 8.0 environment, an isolated instrumented QNX 8 x86-64 guest, its shell and an approved way to transfer files. Use a disposable development guest. Do not run fault tests on a deployed system.

## 1. Read a trace before touching the target

Run `npm start` at the project root and open [VERNIER](http://127.0.0.1:4800). Leave Replay selected. Choose **Try Sample Trace**, then **Swimlane**. The scope simulates telemetry. Log analyzes a separate training file.

Open [the sample](server/fixtures/sample_qnx8_trace.txt). Find the send at 2500.00 µs and the reply at 2774.40 µs. Subtract the timestamps. The 274.40 µs round trip exceeds the limit by 24.40 µs. The following pulse and deadline marker describe that same fault. Counting both the measurement and the marker as independent misses would double the result.

**Host-only checkpoint** — Follow [the paired-file exercise](README.md) to reproduce the change in p99, and go to step 7 for the command-line check. Continue below to generate your own target recording.

## 2. Build four programs and inspect the target

On a Linux host with the SDP environment sourced, run from the repository root

```sh
make -C qnx-target ARCH=x86_64 qnx
```

Alternatively on macOS with Docker, a licensed Linux-host SDP at ~/qnx/qnx800 or ~/qnx800, and the checkout shared with Docker, run `ARCH=x86_64 npm run qnx:build`. The wrapper creates the vernier-qnx-sdp8 image used by the optional decoder. For another SDP location set QNX_SDP_DIR. A filename ending in .kev alone does not supply a decoder.

Boot your QNX 8 instrumented QEMU guest with two CPUs, networking and a writable /tmp. The optional x86 launcher expects a compatible disk and separate ifs.bin, QEMU installed and ports 2222 and 48002 free. On an isolated host with that image layout, run

```sh
QEMU_ARCH=x86_64 QNX_IMG="$HOME/qnx/vernier-vm/output/disk-qemu" QNX_IFS="$HOME/qnx/vernier-vm/output/ifs.bin" npm run qnx:qemu
```

Use your guest's own boot instructions for other image layouts. A prebuilt disk alone may lack the required instrumented kernel. Transfer the four executables from qnx-target/build/x86_64 into an empty /tmp/vernier directory on the guest. For example, after verifying the guest SSH host key and enabling approved SSH access, run on the host

```sh
ssh -p 2222 root@127.0.0.1 'mkdir -p /tmp/vernier'
scp -P 2222 qnx-target/build/x86_64/* root@127.0.0.1:/tmp/vernier/
```

In the guest shell with the necessary scheduling and device permissions, run

```sh
cd /tmp/vernier
./phoenix_supervisor 10.0.2.2 /tmp/vernier/sentinel_resmgr &
sleep 1
./backup_watchdog 10.0.2.2 250 &
sleep 1
./vernier-fault stats
```

The address assumes QEMU user networking. Use your host's reachable address for other isolated networks. Verify that /dev/sentinel exists and that seq advances across two stats requests. If it does not, check the target architecture, executable permissions and process startup before proceeding. Switch to **QNX QEMU** only after telemetry is available. A waiting or stale indicator means live measurements are unavailable.

## 3. Establish the baseline

On the guest run `tracelogger -w -s 3 -f /tmp/baseline.kev`. Preserve the recording. Inspect handler time separately from the watchdog's elapsed time around MsgSendvs. The latter includes waiting for the peer. The 500 µs pause between checks is separate from the 250 µs reply limit.

## 4. Observe contention

In Replay, turn on **Priority Inversion**, freeze the sweep and inspect the alert. Reset the latch before continuing. To study actual contention on an isolated guest, run `./vernier-fault prio on`, record another trace and run `./vernier-fault reset`. Compare thread priority transitions and round trips. Scheduling policy alone cannot establish a bound. If no miss occurred, retain that result.

## 5. Check a fast but incorrect reply

In the disposable guest, record one controlled drift interval

```sh
( sleep 1; ./vernier-fault drift on; sleep 1; ./vernier-fault drift off ) &
tracelogger -w -s 3 -f /tmp/drift.kev
./vernier-fault reset
```

Look for DRIFT_ONSET and DRIFT_DETECTED with the same sequence and transmit cycle. The interval measures detection. A deadline miss can take precedence over the drift alert. Inspect unmatched evidence before quoting a duration.

## 6. Check restoration separately

Optional, only in a disposable guest with Phoenix running. This deliberately terminates the test primary. Save prior work first.

```sh
( sleep 1; ./vernier-fault kill ) &
tracelogger -w -s 4 -f /tmp/restart.kev
./vernier-fault stats
```

Look for PHOENIX_RESPAWN and PHOENIX_RELOCK. A supervisor restart and a successful round trip answer different questions. In the JSON inspect auditSummary.handoff for software selections and incomplete incidents. Missing evidence remains unknown. Stop the disposable guest after transferring your files.

## 7. Decode, inspect and reproduce

Transfer your recording to the host. On a host with QNX traceprinter available, run

```sh
scp -P 2222 root@127.0.0.1:/tmp/drift.kev ./drift.kev
traceprinter -f drift.kev > drift.trace.txt
node bin/vernier-audit.mjs drift.trace.txt --sla 250 --proof-out drift.json
```

In **Log**, select the same decoded file and download JSON. For the macOS Docker setup, you can instead import the .kev file directly. The optional `npm run qnx:trace` records a new two-second trace over trusted SSH. It requires the Docker image, local SDP, trace tools in the guest, and a running recorder.

Without a target, use `node bin/vernier-audit.mjs server/fixtures/delayed.trace.txt --proof-out delayed.json`. The expected exit is 1. Confirm one measured violation, no watchdog marker, and p99 of 320 µs. Compare sha256 with the browser export of that same file. A match establishes that the two paths produced the same report. It does not establish that every target event was recorded.

Save copies before importing another recording. If the decoder is unavailable, transfer decoded text instead. If evidence is incomplete, extend the capture window and repeat the same workload. Preserve the original result.
