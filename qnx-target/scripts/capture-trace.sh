#!/usr/bin/env bash
set -euo pipefail

# Capture a live QNX 8.0 kernel trace (.kev) over SSH from the QEMU target,
# convert it with QNX `traceprinter` inside the SDP container, and POST it
# to the local VERNIER Flight Recorder server for microsecond SLA auditing.

QNX_HOST_SSH="${QNX_HOST_SSH:-root@127.0.0.1}"
QNX_PORT_SSH="${QNX_PORT_SSH:-2222}"
VERNIER_URL="${VERNIER_URL:-http://127.0.0.1:4800}"
OUT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/captures"
mkdir -p "${OUT_DIR}"

STAMP="$(date +%Y%m%d-%H%M%S)"
KEV_LOCAL="${OUT_DIR}/vernier-${STAMP}.kev"
TXT_LOCAL="${OUT_DIR}/vernier-${STAMP}.trace.txt"

echo "[VERNIER] Recording 2-second wide-mode kernel trace on QNX 8.0 target..."
ssh -p "${QNX_PORT_SSH}" -o StrictHostKeyChecking=no "${QNX_HOST_SSH}" \
  "tracelogger -w -s 2 -f /tmp/vernier.kev"

echo "[VERNIER] Pulling /tmp/vernier.kev -> ${KEV_LOCAL}..."
scp -P "${QNX_PORT_SSH}" -o StrictHostKeyChecking=no \
  "${QNX_HOST_SSH}:/tmp/vernier.kev" "${KEV_LOCAL}"

if [[ -d "$HOME/qnx/qnx800/host/linux/x86_64" ]]; then
  QNX_SDP_DIR="${QNX_SDP_DIR:-$HOME/qnx/qnx800}"
else
  QNX_SDP_DIR="${QNX_SDP_DIR:-$HOME/qnx800}"
fi

echo "[VERNIER] Decoding .kev via QNX traceprinter..."
docker run --rm --platform linux/amd64 \
  --hostname vernier-qnx-host \
  --mac-address 02:42:ac:11:00:80 \
  -v "$HOME/.qnx:/root/.qnx" \
  -v "${QNX_SDP_DIR}:/root/qnx800:ro" \
  -v "${OUT_DIR}:/captures" \
  vernier-qnx-sdp8 \
  bash -lc "source /root/qnx800/qnxsdp-env.sh && traceprinter -f /captures/vernier-${STAMP}.kev > /captures/vernier-${STAMP}.trace.txt"

echo "[VERNIER] Uploading trace to VERNIER Flight Recorder (${VERNIER_URL}/api/trace/ingest)..."
curl -sS -X POST "${VERNIER_URL}/api/trace/ingest" \
  -H "Content-Type: text/plain" \
  --data-binary "@${TXT_LOCAL}" | python3 -m json.tool
