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
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { auditQnxTrace } from "./trace-parser.mjs";
import { VernierEngine } from "./simulator.mjs";
import { buildVerificationProof, formatProofMarkdown } from "./proof-export.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(__dirname, "../web");
const REAL_TRACE_PATH = path.resolve(__dirname, "./fixtures/real_qnx8_trace.txt");
const SAMPLE_TRACE_PATH = path.resolve(__dirname, "./fixtures/sample_qnx8_trace.txt");
const DEFAULT_TRACE_PATH = fs.existsSync(REAL_TRACE_PATH) ? REAL_TRACE_PATH : SAMPLE_TRACE_PATH;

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

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > MAX_UPLOAD_BYTES) {
        const err = new Error("Payload exceeds 32 MB limit");
        err.statusCode = 413;
        req.destroy(err);
        reject(err);
        return;
      }
      chunks.push(c);
    });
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
    "-v",
    `${capDir}:/captures`,
    "vernier-qnx-sdp8",
    "bash",
    "-lc",
    "source /root/qnx800/qnxsdp-env.sh && traceprinter -f /captures/vernier_live.kev > /captures/vernier_live.trace.txt",
  ];
  return new Promise((resolve, reject) => {
    execFile("docker", args, { timeout: 30000, maxBuffer: 32 * 1024 * 1024 }, (err) => {
      if (err) return reject(err);
      if (!fs.existsSync(txtPath)) {
        return reject(new Error("traceprinter did not produce vernier_live.trace.txt"));
      }
      resolve(fs.readFileSync(txtPath, "utf8"));
    });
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
  let pendingLiveFrame = null;
  let captureInFlight = false;

  const broadcast = (eventName, payload) => {
    const msg = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try {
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
      // Non-fatal if port is unavailable in restricted sandboxes
    });
    udpSock.bind(udpPort, "127.0.0.1");

    linuxUdpSock = dgram.createSocket("udp4");
    linuxUdpSock.on("message", (buf) => {
      try {
        const packet = JSON.parse(buf.toString("utf8").trim());
        engine.ingestLinuxUdpPacket(packet);
      } catch {
        // Ignore malformed UDP datagrams
      }
    });
    linuxUdpSock.on("error", () => {
      // Non-fatal if port is unavailable in restricted sandboxes
    });
    linuxUdpSock.bind(linuxUdpPort);
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);

    if (req.method === "GET" && url.pathname === "/api/state") {
      return sendJson(res, 200, { ...engine.getSnapshot(), audit: lastAudit });
    }

    if (req.method === "GET" && url.pathname === "/api/stream") {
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
          if (body.action === "reset" || body.fault === "cpu") {
            udpSock.send(buf, 48004, "127.0.0.1");
          }
        }
        const snap = engine.getSnapshot();
        broadcast("state", snap);
        return sendJson(res, 200, snap);
      } catch {
        return sendJson(res, 400, { error: "Invalid JSON payload" });
      }
    }

    if (req.method === "POST" && url.pathname === "/api/mode") {
      try {
        const body = JSON.parse(await readBody(req));
        engine.setMode(body.mode);
        const snap = engine.getSnapshot();
        broadcast("state", snap);
        return sendJson(res, 200, snap);
      } catch {
        return sendJson(res, 400, { error: "Invalid JSON payload" });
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
              "-o", "StrictHostKeyChecking=no",
              "-o", "ConnectTimeout=3",
              "-o", "BatchMode=yes",
              "--",
              sshHost,
              "tracelogger -w -s 1 -f /tmp/vernier_live.kev",
            ],
            { timeout: 15000 },
            (err) => (err ? reject(new Error("QNX SSH unreachable (start QEMU target or upload .kev manually)")) : resolve())
          );
        });

        await new Promise((resolve, reject) => {
          execFile(
            "scp",
            ["-P", String(portNum), "-o", "StrictHostKeyChecking=no", "-o", "BatchMode=yes", "--", `${sshHost}:/tmp/vernier_live.kev`, kevPath],
            { timeout: 15000 },
            (err) => (err ? reject(new Error("Failed to copy /tmp/vernier_live.kev from QNX target")) : resolve())
          );
        });

        const qnxSdpDir = findQnxSdpDir();
        if (!qnxSdpDir) {
          return sendJson(res, 200, { saved: kevPath, decoded: false, error: "QNX SDP not found for traceprinter decode" });
        }
        const traceText = await decodeKevWithDocker(capDir, qnxSdpDir);
        const parsed = auditQnxTrace(traceText);
        if (parsed.eventCount === 0) {
          return sendJson(res, 200, {
            saved: kevPath,
            decoded: false,
            error: "No parseable QNX traceprinter events found in decoded .kev",
          });
        }
        lastAudit = parsed;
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
            const parsed = auditQnxTrace(traceText);
            if (parsed.eventCount === 0) {
              return sendJson(res, 200, {
                saved: outPath,
                bytes: raw.length,
                decoded: false,
                error: "No parseable QNX traceprinter events found in decoded .kev",
              });
            }
            lastAudit = parsed;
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
      try {
        const traceText = await readBody(req);
        if (!traceText.trim()) {
          return sendJson(res, 400, { error: "Empty trace payload" });
        }
        const parsed = auditQnxTrace(traceText);
        if (parsed.eventCount === 0) {
          return sendJson(res, 400, { error: "No parseable QNX traceprinter events found" });
        }
        lastAudit = parsed;
        broadcast("audit", lastAudit);
        return sendJson(res, 200, lastAudit);
      } catch (err) {
        return sendJson(res, err?.statusCode || 500, { error: err?.message || "Ingest failed" });
      }
    }

    if (req.method === "GET" && url.pathname === "/api/trace/sample") {
      try {
        const text = fs.readFileSync(DEFAULT_TRACE_PATH, "utf8");
        lastAudit = auditQnxTrace(text);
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
        const snap = engine.getSnapshot();
        const proof = buildVerificationProof(snap, lastAudit);
        if (fmt === "json") {
          res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Content-Disposition": 'attachment; filename="vernier-qnx8-proof.json"',
            "X-Vernier-SHA256": proof.sha256,
            "Cache-Control": "no-store",
          });
          res.end(JSON.stringify(proof, null, 2));
          return;
        }
        const md = formatProofMarkdown(proof);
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
      new Promise((resolve) => {
        server.listen(port, "127.0.0.1", () => {
          const addr = server.address();
          resolve(addr.port);
        });
      }),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 4800);
  const instance = createVernierServer({ port });
  instance.listen().then((boundPort) => {
    console.log(`[VERNIER] Flight Recorder running at http://127.0.0.1:${boundPort}`);
    console.log(`[VERNIER] Listening for live QNX 8.0 UDP telemetry on 127.0.0.1:48001`);
    console.log(`[VERNIER] Listening for Linux CFS baseline UDP telemetry on 0.0.0.0:48003`);
  });
}
