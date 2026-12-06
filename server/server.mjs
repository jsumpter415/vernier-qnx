/**
 * VERNIER Host Flight Recorder Server (Zero external dependencies)
 *
 * - Serves the VERNIER Phosphor Oscilloscope UI (web/)
 * - Streams live microsecond frames over Server-Sent Events (/api/stream)
 * - Listens on UDP :48001 for real QNX 8.0 target telemetry packets
 * - Audits uploaded QNX `traceprinter` captures (/api/trace/ingest)
 */

import dgram from "node:dgram";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { auditQnxTrace } from "./trace-parser.mjs";
import { VernierEngine } from "./simulator.mjs";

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

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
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

export function createVernierServer({ port = 4800, udpPort = 48001, enableUdp = true } = {}) {
  const engine = new VernierEngine();
  const sseClients = new Set();

  let lastAudit = auditQnxTrace(fs.readFileSync(DEFAULT_TRACE_PATH, "utf8"));
  let pendingLiveFrame = null;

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
        // Forward fault command over UDP :48002 to live QNX 8.0 QEMU target when in live_qemu mode
        if (udpSock && engine.mode === "live_qemu") {
          const cmd = body.action === "reset"
            ? "reset"
            : `${body.fault} ${body.active ? "on" : "off"}`;
          udpSock.send(Buffer.from(cmd, "utf8"), 48002, "127.0.0.1");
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

    if (req.method === "POST" && url.pathname === "/api/trace/kev") {
      const raw = await readRawBody(req);
      if (!raw.length) {
        return sendJson(res, 400, { error: "Empty .kev payload" });
      }
      const capDir = path.resolve(__dirname, "../captures");
      fs.mkdirSync(capDir, { recursive: true });
      const outPath = path.join(capDir, "vernier_live.kev");
      fs.writeFileSync(outPath, raw);
      return sendJson(res, 200, { saved: outPath, bytes: raw.length });
    }

    if (req.method === "POST" && url.pathname === "/api/trace/ingest") {
      const traceText = await readBody(req);
      if (!traceText.trim()) {
        return sendJson(res, 400, { error: "Empty trace payload" });
      }
      lastAudit = auditQnxTrace(traceText);
      broadcast("audit", lastAudit);
      return sendJson(res, 200, lastAudit);
    }

    if (req.method === "GET" && url.pathname === "/api/trace/sample") {
      const text = fs.readFileSync(DEFAULT_TRACE_PATH, "utf8");
      lastAudit = auditQnxTrace(text);
      broadcast("audit", lastAudit);
      return sendJson(res, 200, lastAudit);
    }

    // Static web instrument assets
    const reqPath = url.pathname === "/" ? "/index.html" : url.pathname;
    const safePath = path.normalize(reqPath).replace(/^(\.\.[/\\])+/, "");
    const filePath = path.join(WEB_DIR, safePath);

    if (!filePath.startsWith(WEB_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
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
    return new Promise((resolve) => server.close(resolve));
  };

  return {
    server,
    engine,
    close,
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
  });
}
