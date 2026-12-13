# VERNIER · Find the late reply in a QNX 8 trace

A controller can usually reply quickly and still miss a deadline. VERNIER reads QNX kernel events, checks message round trips against a time limit and exports the evidence behind its verdict.

[MIT license](LICENSE) · [Seven-step codelab](CODELAB.md) · [QNX build and run instructions](CODELAB.md#2-build-four-programs-and-inspect-the-target)

| Reviewer setup | What to use |
|---|---|
| Category | Developer Tooling & Host Tools |
| Host | Node.js 20+ and a desktop browser. Run `npm start` in the project root. |
| Native target | QNX Neutrino 8.0 in a two-CPU x86-64 QEMU guest |
| Toolchain | QNX SDP 8.0, qcc with `-Vgcc_ntox86_64`, GNU Make |
| Native build | With the SDP environment active, run `make -C qnx-target ARCH=x86_64 qnx`. |
| Native run | [Transfer the four programs, launch the supervisor and watchdog, and check the device](CODELAB.md#2-build-four-programs-and-inspect-the-target). |
| QNX integration | [Resource manager](qnx-target/src/sentinel_resmgr.c), [watchdog](qnx-target/src/backup_watchdog.c), [trace analysis](server/trace-parser.mjs) |

During the hackathon I added watchdog timing and recovery checks, separated simulated telemetry from file evidence, and built a saved-run comparison with reproducible exports. The repository includes all three training inputs. The SDK and guest image are supplied separately by QNX.

**Try it in two minutes.** Use Node.js 20 or later and a desktop browser. The local exercise needs no account, package installation, Docker or target hardware. From this folder run

```sh
npm start
```

Open [the local recorder](http://127.0.0.1:4800). On macOS you can also run **Start VERNIER.command**. Stop the recorder with Control-C.

1. Leave **Replay (simulated)** selected. Choose **Try Sample Trace** and look at **Log**. The scope simulates current activity. Log analyzes a separate file. The sample deliberately fails because one of four round trips took 274.4 µs against a 250 µs limit.
2. Choose **Swimlane** to inspect the CPU lanes. In Log, choose **Select Trace File** and load [baseline.trace.txt](server/fixtures/baseline.trace.txt). Open **Runs**, enter **Bench 01**, and save.
3. Return to Log. Load [delayed.trace.txt](server/fixtures/delayed.trace.txt). Save it under the same project. Compare the reports, then choose **Download Audit (.JSON)** in Log.

| Training input | Round trips in µs | Reported p50 | p99 | Above 250 µs |
|---|---|---:|---:|---:|
| Baseline | 80, 90, 100, 110 | 100 | 110 | 0 |
| Delayed | 80, 90, 100, 320 | 100 | 320 | 1 |

The last reply exceeds the limit by 70 µs. The change between runs is **+210 µs**. The parser selects the value at zero-based index floor(p × sample count), capped at the last index. For four values, p50 is the upper middle value and p99 is the maximum. These tiny training files teach the calculation. They cannot estimate hardware performance.

![Training file displayed in the QNX event swimlane and message graph](docs/swimlane.jpg)

[View the saved comparison showing a 210 µs increase](docs/comparison.jpg)

## Reproduce the browser verdict

```sh
npm test
node bin/vernier-audit.mjs server/fixtures/baseline.trace.txt --proof-out baseline.json
node bin/vernier-audit.mjs server/fixtures/delayed.trace.txt --proof-out delayed.json
```

Expect exit 0 then exit 1. The second command writes its report before signaling the deadline breach. Compare the top-level sha256 value in delayed.json with the downloaded JSON. It identifies the canonical report payload. The nested traceSha256 identifies the input text. Neither is a signature. The shortcut `npm run audit` checks the separate 20-event teaching sample and should exit 1.

## Build for QNX 8.0

Follow [the seven-step lab](CODELAB.md) for an x86-64 QEMU guest, capture instructions and troubleshooting. With a licensed QNX SDP 8.0 environment active on a Linux build host, use

```sh
make -C qnx-target ARCH=x86_64 qnx
# For an ARM64 target use ARCH=aarch64le instead.
```

The [Makefile](qnx-target/Makefile) selects qcc targets gcc_ntox86_64 or gcc_ntoaarch64le. The repository supplies source. Bring your own SDP, QNX image and approved recordings.

| Follow the evidence | Implementation |
|---|---|
| Register /dev/sentinel, handle requests and write trace markers | [Resource manager](qnx-target/src/sentinel_resmgr.c) |
| Time MsgSendvs with ClockCycles, signal a fault with MsgSendPulse | [Watchdog](qnx-target/src/backup_watchdog.c) |
| Restart the primary after an exit | [Supervisor](qnx-target/src/phoenix_supervisor.c) |
| Pair events and distinguish late replies from missing evidence | [Trace parser](server/trace-parser.mjs) |
| Produce the same report in the browser and CLI | [Report builder](server/proof-export.mjs) |

## How to read a result

Use direct IPC_RTT events when available. Older traces fall back to inferred COMM pairs. A deadline marker may refer to the same event as a measured miss. Never add the counts. Detection, pulse receipt, software selection and restoration are separate events. A pulse alone cannot establish takeover time. No report establishes physical actuation, a worst-case timing guarantee or safety certification.

The swimlane is a preview of up to 400 spans and 250 markers. The audit processes the full accepted input. Insufficient timing evidence, incomplete handoffs, unmatched drift evidence and invalid input can all produce exit 1. Inspect the report or error before interpreting it.

## Local operation and privacy

Use a trusted development workstation and an isolated guest. Keep the recorder local. Tabs share the active audit and controls. Live controls affect the connected guest. Use one import at a time and files up to 32 MB. Text imports need only Node. Raw .kev decoding requires configured QNX tools and Docker. Keep originals separately because the recorder reuses local capture paths.

Runs saves reports in this browser profile at this address. Download reports before clearing site data. The default sample is excluded from comparisons. The two teaching files can be compared deliberately. Use separate project names for hardware tests, and match workload, configuration and source before comparing p99.

Run `npm run soak -- 90` for a short isolated replay check. It exercises the local APIs without operating a QNX target. Use bounded concurrency and reuse connections in bulk clients.

[MIT license](LICENSE) covers the project source. Obtain third-party tools and target images separately.
