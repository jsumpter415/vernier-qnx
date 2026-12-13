#!/usr/bin/env bash
set -euo pipefail

# Cross-compile VERNIER Layer 1 (QNX 8.0 C core) from macOS using the QNX SDP 8.0 Docker wrapper.
# Prerequisites:
#   1. QNX Everywhere account + QNX Software Center installed
#   2. QNX SDP 8.0 + Linux Host Tools installed into ~/qnx800
#   3. Docker Desktop running (linux/amd64 / Rosetta enabled)

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
if [[ -d "$HOME/qnx/qnx800/host/linux/x86_64" ]]; then
  QNX_SDP_DIR="${QNX_SDP_DIR:-$HOME/qnx/qnx800}"
else
  QNX_SDP_DIR="${QNX_SDP_DIR:-$HOME/qnx800}"
fi
ARCH="${ARCH:-aarch64le}" # or x86_64
IMAGE_NAME="vernier-qnx-sdp8"

if [[ ! -d "${QNX_SDP_DIR}/host/linux/x86_64" ]]; then
  echo "ERROR: QNX SDP 8.0 Linux Host Tools not found at ${QNX_SDP_DIR}/host/linux/x86_64" >&2
  echo "Install QNX SDP 8.0 + Linux Host Tools via QNX Software Center, or set QNX_SDP_DIR." >&2
  exit 1
fi

echo "[VERNIER] Building QNX SDP 8.0 cross-compile container (${IMAGE_NAME})..."
docker build --platform linux/amd64 -t "${IMAGE_NAME}" -f "${SCRIPT_DIR}/Dockerfile.qnx-sdp" "${SCRIPT_DIR}"

echo "[VERNIER] Cross-compiling qnx-target for QNX 8.0 (${ARCH})..."
docker run --rm --platform linux/amd64 \
  --hostname vernier-qnx-host \
  --mac-address 02:42:ac:11:00:80 \
  -v "$HOME/.qnx:/root/.qnx" \
  -v "${QNX_SDP_DIR}:/root/qnx800:ro" \
  --mount "type=bind,source=${REPO_ROOT},target=/workspace" \
  -w /workspace/qnx-target \
  "${IMAGE_NAME}" \
  bash -lc 'if [[ ! -f Makefile ]]; then
    echo "ERROR: Docker cannot see the VERNIER checkout. Share its parent folder with Docker and retry." >&2
    exit 1
  fi
  source /root/qnx800/qnxsdp-env.sh && make "ARCH=$1" qnx' vernier-build "${ARCH}"

echo "[VERNIER] Build complete. QNX 8.0 binaries are in qnx-target/build/${ARCH}/"
