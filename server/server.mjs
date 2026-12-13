/**
 * VERNIER Host Flight Recorder Server (Zero external dependencies)
 *
 * - Serves the VERNIER Phosphor Oscilloscope UI (web/)
 * - Streams live microsecond frames over Server-Sent Events (/api/stream)
 * - Listens on UDP :48001 for real QNX 8.0 target telemetry packets
 * - Audits uploaded QNX `traceprinter` captures (/api/trace/ingest)
 */

import { execFile } from "node:child_process";
import dgram from "node:dgram";
import fs from "node:fs";
import http from "node:http";
import { Worker } from "node:worker_threads";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { auditQnxTrace } from "./trace-parser.mjs";
import { VernierEngine } from "./simulator.mjs";
import { buildVerificationProof, formatProofMarkdown } from "./proof-export.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(__dirname, "../web");
const SAMPLE_TRACE_PATH = path.resolve(__dirname, "./fixtures/sample_qnx8_trace.txt");
const DEFAULT_TRACE_PATH = SAMPLE_TRACE_PATH;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
};

const MAX_UPLOAD_BYTES = 32 * 1024 * 1024; // 32 MB safety cap

function analyzeUpload(text) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./audit-worker.mjs", import.meta.url), {
      workerData: text, resourceLimits: { maxOldGenerationSizeMb: 512 },
    });
    const timeout = setTimeout(() => worker.terminate(), 45000);
    const failure = () => reject(Object.assign(
      new Error("Could not process this recording. Try a shorter trace."), { statusCode: 422 }
    ));
    worker.once("message", resolve);
    worker.once("error", failure);
    worker.once("exit", code => {
      clearTimeout(timeout);
      if (code) failure();
    });
  });
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    function onData(c) {
      total += c.length;
      if (total > MAX_UPLOAD_BYTES) {
        const err = new Error("Payload exceeds 32 MB limit");
        err.statusCode = 413;
        chunks.length = 0;
        req.off("data", onData);
        req.resume();
        reject(err);
        return;
      }
      chunks.push(c);
    }
    req.on("data", onData);
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function readBody(req) {
  return readRawBody(req).then((buf) => buf.toString("utf8"));
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function findQnxSdpDir() {
  const home = os.homedir();
  const candidates = [
    process.env.QNX_SDP_DIR,
    path.join(home, "qnx", "qnx800"),
    path.join(home, "qnx800"),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "qnxsdp-env.sh")) || fs.existsSync(path.join(dir, "host/linux/x86_64"))) {
      return dir;
    }
  }
  return null;
}

function decodeKevWithDocker(capDir, qnxSdpDir) {
  const home = os.homedir();
  const txtPath = path.join(capDir, "vernier_live.trace.txt");
  const args = [
    "run",
    "--rm",
    "--platform",
    "linux/amd64",
    "--hostname",
    "vernier-qnx-host",
    "--mac-address",
    "02:42:ac:11:00:80",
    "-v",
    `${path.join(home, ".qnx")}:/root/.qnx`,
    "-v",
    `${qnxSdpDir}:/root/qnx800:ro`,
    "-i",
    "vernier-qnx-sdp8",
    "bash",
    "-lc",
    "cat >/tmp/input.kev && source /root/qnx800/qnxsdp-env.sh >&2 && traceprinter -f /tmp/input.kev",
  ];
  return new Promise((resolve, reject) => {
    // Stream the capture so Docker need not share the user's checkout directory.
    const raw = fs.readFileSync(path.join(capDir, "vernier_live.kev"));
    const child = execFile("docker", args, { timeout: 60000, maxBuffer: 128 * 1024 * 1024 }, (err, text) => {
      if (err || !text) return reject(new Error("Could not decode the recording. Check Docker and the QNX tools, or import traceprinter text."));
      fs.writeFile(txtPath, text, error => error ? reject(error) : resolve(text));
    });
    child.stdin.on("error", () => reject(new Error("Could not send the recording to Docker. Check that Docker is running.")));
    child.stdin.end(raw);
  });
}

export function createVernierServer({
  port = 4800,
  udpPort = 48001,
  linuxUdpPort = 48003,
  enableUdp = true,
} = {}) {
  const engine = new VernierEngine();
  const sseClients = new Set();

  let lastAudit = auditQnxTrace(fs.readFileSync(DEFAULT_TRACE_PATH, "utf8"));
  const trainingHashes = new Set([lastAudit.traceSha256, ...["baseline", "delayed"].map(name =>
    auditQnxTrace(fs.readFileSync(path.join(__dirname, "fixtures", name + ".trace.txt"), "utf8")).traceSha256)]);
  const labelInput = parsed => ({ ...parsed, trainingSample: trainingHashes.has(parsed.traceSha256) });
  lastAudit.trainingSample = true;
  let pendingLiveFrame = null;
  let exportCache;
  let stateBody;
  // Share serialization only within one event-loop turn, invalidating on any
  // incoming frame, control or audit change so reads never mask a mutation.
  function serveState(res) {
    if (!stateBody) {
      stateBody = Buffer.from(JSON.stringify({ ...engine.getSnapshot(), audit: lastAudit }));
      setImmediate(() => { stateBody = null; });
    }
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(stateBody);
  }
  let captureInFlight = false;

  const broadcast = (eventName, payload) => {
    stateBody = null;
    const msg = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try {
        if (res.writableNeedDrain) {
          if (eventName === "frame") continue;
          sseClients.delete(res);
          res.destroy(); // EventSource will reconnect with a current snapshot.
          continue;
        }
        res.write(msg);
      } catch {
        sseClients.delete(res);
      }
    }
  };

  // 20 Hz UI sweep cadence (throttles 2 kHz live QNX UDP frames cleanly)
  const timer = setInterval(() => {
    const frame = engine.mode === "live_qemu" ? pendingLiveFrame : engine.step();
    pendingLiveFrame = null;
    if (frame) stateBody = null;
    if (frame && sseClients.size > 0) {
      broadcast("frame", {
        frame,
        faults: engine.faults,
        kernelLog: engine.kernelLog.slice(0, 12),
      });
    }
  }, 50);

  let udpSock = null;
  let linuxUdpSock = null;
  if (enableUdp) {
    udpSock = dgram.createSocket("udp4");
    udpSock.on("message", (buf) => {
      try {
        stateBody = null;
        const packet = JSON.parse(buf.toString("utf8").trim());
        const frame = engine.ingestLiveUdpPacket(packet);
        if (frame) {
          pendingLiveFrame = frame;
        }
      } catch {
        // Ignore malformed UDP datagrams
      }
    });
    udpSock.on("error", () => {
      console.warn("[VERNIER] QNX telemetry unavailable. Check the local UDP port.")
    });
    udpSock.bind(udpPort, "127.0.0.1");

    linuxUdpSock = dgram.createSocket("udp4");
    linuxUdpSock.on("message", (buf) => {
      try {
        stateBody = null;
        const packet = JSON.parse(buf.toString("utf8").trim());
        engine.ingestLinuxUdpPacket(packet);
      } catch {
        // Ignore malformed UDP datagrams
      }
    });
    linuxUdpSock.on("error", () => {
      console.warn("[VERNIER] Linux telemetry unavailable. Check the local UDP port.")
    });
    linuxUdpSock.bind(linuxUdpPort, process.env.VERNIER_LINUX_BIND || "127.0.0.1");
  }

  const server = http.createServer(async (req, res) => {
    const host = req.headers.host;
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host) ||
        (req.headers.origin && req.headers.origin !== `http://${host}`)) {
      return sendJson(res, 403, { error: "Open the recorder directly on this computer." });
    }
    let url;
    try { url = new URL(req.url || "/", "http://127.0.0.1"); }
    catch { return sendJson(res, 400, { error: "Invalid address" }); }
    if (req.method === "GET" && url.pathname === "/api/health") {
      return sendJson(res, 200, { mode: engine.mode, busy: captureInFlight,
        streams: sseClients.size, liveConnected: engine.getSnapshot().liveConnected });
    }
    if (req.method === "POST" && url.pathname.startsWith("/api/trace/") && captureInFlight) {
      req.resume();
      return sendJson(res, 409, { error: "Another recording is being processed. Please retry shortly." });
    }

    if (req.method === "GET" && url.pathname === "/api/state") {
      return serveState(res);
    }

    if (req.method === "GET" && url.pathname === "/api/stream") {
      if (sseClients.size >= 24) return sendJson(res, 503, { error: "Close another recorder tab and retry." });
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(`event: init\ndata: ${JSON.stringify({ ...engine.getSnapshot(), audit: lastAudit })}\n\n`);
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/fault") {
      try {
        const body = JSON.parse(await readBody(req));
        if ((body.mode !== undefined || engine.mode === "live_qemu") && body.mode !== engine.mode) {
          return sendJson(res, 409, { error: "The recorder changed mode. Check the target and retry." });
        }
        if (body.action === "reset") {
          engine.resetLatch();
        } else if (body.fault) {
          const ok = engine.setFault(body.fault, body.active);
          if (!ok) return sendJson(res, 400, { error: `Unknown fault: ${body.fault}` });
        } else {
          return sendJson(res, 400, { error: "Missing fault or action" });
        }
        // Forward fault commands over UDP :48002 (QNX QEMU) and :48004 (Linux CFS baseline)
        if (udpSock) {
          const cmd = body.action === "reset"
            ? "reset"
            : `${body.fault} ${body.active ? "on" : "off"}`;
          const buf = Buffer.from(cmd, "utf8");
          if (engine.mode === "live_qemu") {
            udpSock.send(buf, 48002, "127.0.0.1");
          }
          if (engine.mode === "live_qemu" && (body.action === "reset" || body.fault === "cpu")) {
            udpSock.send(buf, 48004, "127.0.0.1");
          }
        }
        const snap = engine.getSnapshot();
        broadcast("state", snap);
        return sendJson(res, 200, snap);
      } catch (err) {
        return sendJson(res, err.statusCode ?? 400, { error: err.statusCode ? err.message : "Invalid JSON payload" });
      }
    }

    if (req.method === "POST" && url.pathname === "/api/mode") {
      try {
        const body = JSON.parse(await readBody(req));
        if (body.mode !== "replay" && body.mode !== "live_qemu") {
          return sendJson(res, 400, { error: "Choose replay or live QNX mode." });
        }
        if (engine.mode !== body.mode) pendingLiveFrame = null;
        engine.setMode(body.mode);
        const snap = engine.getSnapshot();
        broadcast("state", snap);
        return sendJson(res, 200, snap);
      } catch (err) {
        return sendJson(res, err.statusCode ?? 400, { error: err.statusCode ? err.message : "Invalid JSON payload" });
      }
    }

    if (req.method === "POST" && url.pathname === "/api/trace/capture") {
      if (captureInFlight) {
        return sendJson(res, 409, { error: "A live QNX .kev capture is already in progress" });
      }
      const sshHost = (process.env.QNX_HOST_SSH || "root@127.0.0.1").trim();
      const sshPort = String(process.env.QNX_PORT_SSH || "2222").trim();
      const validHost = /^[a-zA-Z0-9._-]+@[a-zA-Z0-9._:-]+$|^[a-zA-Z0-9._:-]+$/.test(sshHost) && !sshHost.startsWith("-");
      const portNum = Number(sshPort);
      if (!validHost || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
        return sendJson(res, 400, { error: "Invalid QNX_HOST_SSH or QNX_PORT_SSH configuration" });
      }

      captureInFlight = true;
      try {
        const capDir = path.resolve(__dirname, "../captures");
        fs.mkdirSync(capDir, { recursive: true });
        const kevPath = path.join(capDir, "vernier_live.kev");

        await new Promise((resolve, reject) => {
          execFile(
            "ssh",
            [
              "-p", String(portNum),
              "-o", "StrictHostKeyChecking=yes",
              "-o", "ConnectTimeout=3",
              "-o", "BatchMode=yes",
              "--",
              sshHost,
              "tracelogger -w -s 1 -f /tmp/vernier_live.kev",
            ],
            { timeout: 15000 },
            (err) => (err ? reject(new Error("Check the target connection and trusted SSH host key, or import a .kev file.")) : resolve())
          );
        });

        await new Promise((resolve, reject) => {
          execFile(
            "scp",
            ["-P", String(portNum), "-o", "StrictHostKeyChecking=yes", "-o", "BatchMode=yes", "--", `${sshHost}:/tmp/vernier_live.kev`, kevPath],
            { timeout: 15000 },
            (err) => (err ? reject(new Error("Failed to copy /tmp/vernier_live.kev from QNX target")) : resolve())
          );
        });

        const qnxSdpDir = findQnxSdpDir();
        if (!qnxSdpDir) {
          return sendJson(res, 200, { saved: kevPath, decoded: false, error: "QNX SDP not found for traceprinter decode" });
        }
        const traceText = await decodeKevWithDocker(capDir, qnxSdpDir);
        const parsed = await analyzeUpload(traceText);
        if (parsed.eventCount === 0) {
          return sendJson(res, 200, {
            saved: kevPath,
            decoded: false,
            error: "No parseable QNX traceprinter events found in decoded .kev",
          });
        }
        lastAudit = labelInput(parsed);
        broadcast("audit", lastAudit);
        return sendJson(res, 200, { saved: kevPath, decoded: true, audit: lastAudit });
      } catch (err) {
        return sendJson(res, 502, { error: err?.message || "Live QNX .kev capture failed" });
      } finally {
        captureInFlight = false;
      }
    }

    if (req.method === "POST" && url.pathname === "/api/trace/kev") {
      if (captureInFlight) {
        return sendJson(res, 409, { error: "A live QNX .kev capture or decode is already in progress" });
      }
      captureInFlight = true;
      try {
        const raw = await readRawBody(req);
        if (!raw.length) {
          return sendJson(res, 400, { error: "Empty .kev payload" });
        }
        const capDir = path.resolve(__dirname, "../captures");
        fs.mkdirSync(capDir, { recursive: true });
        const outPath = path.join(capDir, "vernier_live.kev");
        fs.writeFileSync(outPath, raw);

        const qnxSdpDir = findQnxSdpDir();
        if (qnxSdpDir) {
          try {
            const traceText = await decodeKevWithDocker(capDir, qnxSdpDir);
            const parsed = await analyzeUpload(traceText);
            if (parsed.eventCount === 0) {
              return sendJson(res, 200, {
                saved: outPath,
                bytes: raw.length,
                decoded: false,
                error: "No parseable QNX traceprinter events found in decoded .kev",
              });
            }
            lastAudit = labelInput(parsed);
            broadcast("audit", lastAudit);
            return sendJson(res, 200, {
              saved: outPath,
              bytes: raw.length,
              decoded: true,
              ...lastAudit,
              audit: lastAudit,
            });
          } catch (err) {
            return sendJson(res, 200, {
              saved: outPath,
              bytes: raw.length,
              decoded: false,
              error: err?.message || "Docker traceprinter decode failed",
            });
          }
        }

        return sendJson(res, 200, { saved: outPath, bytes: raw.length, decoded: false });
      } catch (err) {
        return sendJson(res, err?.statusCode || 500, { error: err?.message || "Upload failed" });
      } finally {
        captureInFlight = false;
      }
    }

    if (req.method === "POST" && url.pathname === "/api/trace/ingest") {
      captureInFlight = true;
      try {
        const traceText = await readBody(req);
        if (!traceText.trim()) {
          return sendJson(res, 400, { error: "Empty trace payload" });
        }
        const parsed = await analyzeUpload(traceText);
        if (parsed.eventCount === 0) {
          return sendJson(res, 400, { error: "No parseable QNX traceprinter events found" });
        }
        lastAudit = labelInput(parsed);
        broadcast("audit", lastAudit);
        return sendJson(res, 200, lastAudit);
      } catch (err) {
        return sendJson(res, err?.statusCode || 500, { error: err?.message || "Ingest failed" });
      } finally {
        captureInFlight = false;
      }
    }

    if (req.method === "GET" && url.pathname === "/api/trace/sample") {
      return sendJson(res, 200, labelInput(auditQnxTrace(fs.readFileSync(DEFAULT_TRACE_PATH, "utf8"))));
    }
    if (req.method === "POST" && url.pathname === "/api/trace/sample") {
      try {
        const text = fs.readFileSync(DEFAULT_TRACE_PATH, "utf8");
        lastAudit = { ...auditQnxTrace(text), trainingSample: true };
        broadcast("audit", lastAudit);
        return sendJson(res, 200, lastAudit);
      } catch (err) {
        return sendJson(res, 500, { error: err?.message || "Sample trace unavailable" });
      }
    }

    if (req.method === "GET" && url.pathname === "/api/proof/export") {
      try {
        const fmt = (url.searchParams.get("format") || "md").toLowerCase();
        if (fmt !== "md" && fmt !== "json") {
          return sendJson(res, 400, { error: `Unsupported proof format: ${fmt}` });
        }
        const expected = url.searchParams.get("trace");
        if (expected && expected !== lastAudit.traceSha256) {
          return sendJson(res, 409, { error: "The trace changed. Review the latest results before downloading." });
        }
        if (exportCache?.audit !== lastAudit) {
          exportCache = { audit: lastAudit, proof: buildVerificationProof({}, lastAudit) };
        }
        const { proof } = exportCache;
        if (fmt === "json") {
          res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Content-Disposition": 'attachment; filename="vernier-qnx8-proof.json"',
            "X-Vernier-SHA256": proof.sha256,
            "Cache-Control": "no-store",
          });
          res.end(exportCache.json ??= Buffer.from(JSON.stringify(proof, null, 2)));
          return;
        }
        const md = exportCache.md ??= Buffer.from(formatProofMarkdown(proof));
        res.writeHead(200, {
          "Content-Type": "text/markdown; charset=utf-8",
          "Content-Disposition": 'attachment; filename="vernier-qnx8-proof.md"',
          "X-Vernier-SHA256": proof.sha256,
          "Cache-Control": "no-store",
        });
        res.end(md);
        return;
      } catch (err) {
        return sendJson(res, 500, { error: err?.message || "Proof export failed" });
      }
    }

    // Static web instrument assets
    const reqPath = url.pathname === "/" ? "/index.html" : url.pathname;
    const safePath = path.normalize(reqPath).replace(/^(\.\.[/\\])+/, "");
    const filePath = path.resolve(WEB_DIR, `.${path.sep}${safePath}`);
    const rel = path.relative(WEB_DIR, filePath);

    if (rel.startsWith("..") || path.isAbsolute(rel) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }

    const ext = path.extname(filePath);
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
    fs.createReadStream(filePath).pipe(res);
  });

  const close = () => {
    clearInterval(timer);
    for (const res of sseClients) res.end();
    sseClients.clear();
    if (udpSock) {
      try {
        udpSock.close();
      } catch {
        // ignore
      }
    }
    if (linuxUdpSock) {
      try {
        linuxUdpSock.close();
      } catch {
        // ignore
      }
    }
    return new Promise((resolve) => server.close(resolve));
  };

  return {
    server,
    engine,
    close,
    getUdpAddresses: () => ({
      qnx: udpSock ? udpSock.address() : null,
      linux: linuxUdpSock ? linuxUdpSock.address() : null,
    }),
    listen: () =>
      new Promise((resolve, reject) => {
        const failed = error => {
          close();
          reject(error);
        };
        server.once("error", failed);
        server.listen(port, "127.0.0.1", () => {
          server.off("error", failed);
          const addr = server.address();
          resolve(addr.port);
        });
      }),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 4800);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error("Choose a valid PORT between 0 and 65535.");
    process.exit(1);
  }
  const instance = createVernierServer({ port });
  try {
    const boundPort = await instance.listen();
    const address = `http://127.0.0.1:${boundPort}`;
    console.log(`[VERNIER] Open ${address} · Press Control-C to stop`);
    if (process.argv.includes("--open") && process.platform === "darwin") {
      execFile("open", [address], err => {
        if (err) console.error(`Open ${address} in your browser.`);
      });
    }
    const shutdown = async () => {
      const closing = instance.close();
      instance.server.closeAllConnections();
      await closing;
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  } catch (err) {
    console.error(err.code === "EADDRINUSE"
      ? "Recorder port in use. Close the other recorder or choose another PORT."
      : "Cannot start the local recorder. Check the listening port.");
    process.exitCode = 1;
  }
}
