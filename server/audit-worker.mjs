import { parentPort, workerData } from "node:worker_threads";
import { auditQnxTrace } from "./trace-parser.mjs";

const audit = auditQnxTrace(workerData);
// Retain complete counts and bounded previews for the browser.
audit.anomalyCount = audit.anomalies.length;
audit.anomalies = audit.anomalies.slice(0, 500);
parentPort.postMessage(audit);
