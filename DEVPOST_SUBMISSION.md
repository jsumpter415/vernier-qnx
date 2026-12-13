# VERNIER

I built VERNIER to help QNX developers find a late reply and see what the system actually did about it.

## Inspiration

If I’m looking at a screen and it’s telling me everything is running fine, my first question is, was it running fine the entire time?

That’s what I wanted to get at with VERNIER. Let’s say I make a change to a controller, run the same test again and get the same middle reading. I could easily look at that and move on. What happens if the one reply I needed back within 250 microseconds took 320?

I wanted to be able to go back, find that reply and see what happened from beginning to end. Did the watchdog catch it? Was the backup actually selected? And if I handed the same file to someone else, would they come up with the same answer?

## What it does

VERNIER is a tool for people developing and testing software for QNX 8.0. I can open a trace, follow the messages across CPU lanes, save the report and compare it with another run. I can also run the audit from the command line so a missed deadline can flag a problem during automated testing.

I included two small files so you can try it yourself. The first three replies are identical. I changed the fourth from 110 to 320 microseconds. The reported p50 stays at 100 in both files. One run passes and the other fails.

Here’s the part that matters to me. I know the reply was late because I can measure it. There’s no watchdog alert recorded in that second file. If I told you the backup took over, I’d be telling you something the file never showed me.

## How I built it

On QNX, I used a resource manager to create `/dev/sentinel`. The watchdog times the exchange with `MsgSendvs` and `ClockCycles`. It can report a fault through `MsgSendPulse`. I used `TraceEvent` to leave markers that I could follow later, and a supervisor to restart the primary process if it exits.

You can follow that work in `qnx-target/src/sentinel_resmgr.c`, `backup_watchdog.c` and `phoenix_supervisor.c`. On the host, `server/trace-parser.mjs` reads the decoded QNX trace. The browser and command line use the same report builder in `server/proof-export.mjs`.

## What I worked on during the hackathon

I added checks for late replies, course drift and recovery. I separated the simulated scope from the results of the file you’re reviewing. I also added saved projects, comparisons and downloadable reports, then tested what happens when a file won’t load or a download gets interrupted.

## What I learned

One of the changes I tried made the handler faster in a test. I thought I’d see that improvement in the full round trip. When I repeated the test, I couldn’t show a consistent improvement, so I took that change back out.

That’s probably the best example I can give you of why I wanted to build this. I had a result I liked. I needed to know if it held up.

## How to try it

From the project folder, run `npm start` with Node.js 20 or later and open http://127.0.0.1:4800. Choose **Try Sample Trace**, then follow the README to compare `baseline.trace.txt` and `delayed.trace.txt`. The video uses simulated replay and included training data. For the second file, the browser download and command-line report matched byte for byte.

For the native exercise, I used QNX Neutrino 8.0 in an x86-64 QEMU guest. With the QNX SDP 8.0 environment active, run `make -C qnx-target ARCH=x86_64 qnx` using GNU Make and qcc. The [codelab](https://github.com/jsumpter415/vernier-qnx/blob/main/CODELAB.md) walks through starting the processes, capturing events with tracelogger and decoding them with traceprinter.

## What’s next

I want to repeat the same tests on physical hardware and find out how much time is spent waiting for a process to run, handling the request and getting the reply back. That’s the next question I’d like VERNIER to help me answer.
