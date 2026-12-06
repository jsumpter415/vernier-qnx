#!/usr/bin/env bash
set -euo pipefail

# Compile and run VERNIER Linux CFS/EEVDF baseline watchdog inside the existing
# Ubuntu container (vernier-qnx-sdp8) for the live QNX vs. Linux CPU Starvation race.
#
# Usage:
#   bash qnx-target/scripts/run-linux-race.sh                  # build & run streaming to host.docker.internal:48003
#   bash qnx-target/scripts/run-linux-race.sh --build-only     # compile only (no long-running container)
#   TARGET_HOST=127.0.0.1 bash qnx-target/scripts/run-linux-race.sh

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
IMAGE_NAME="${IMAGE_NAME:-vernier-qnx-sdp8}"
TARGET_HOST="${TARGET_HOST:-host.docker.internal}"
TARGET_PORT="${TARGET_PORT:-48003}"
CONTROL_PORT="${CONTROL_PORT:-48004}"
LINUX_CPUS="${LINUX_CPUS:-2}"
BUILD_ONLY=0

for arg in "$@"; do
  case "${arg}" in
    --build-only) BUILD_ONLY=1 ;;
    *) TARGET_HOST="${arg}" ;;
  esac
done

if ! docker image inspect "${IMAGE_NAME}" >/dev/null 2>&1; then
  echo "[VERNIER-LINUX] Image ${IMAGE_NAME} not found; building from Dockerfile.qnx-sdp..."
  docker build --platform linux/amd64 -t "${IMAGE_NAME}" -f "${SCRIPT_DIR}/Dockerfile.qnx-sdp" "${SCRIPT_DIR}"
fi

echo "[VERNIER-LINUX] Compiling linux-baseline/linux_watchdog inside ${IMAGE_NAME}..."
docker run --rm --platform linux/amd64 \
  -v "${REPO_ROOT}:/workspace" \
  -w /workspace/linux-baseline \
  "${IMAGE_NAME}" \
  bash -lc "make clean && make"

if [[ "${BUILD_ONLY}" -eq 1 ]]; then
  echo "[VERNIER-LINUX] Build complete: linux-baseline/build/linux_watchdog"
  exit 0
fi

echo "[VERNIER-LINUX] Launching Linux CFS/EEVDF watchdog (cpus=${LINUX_CPUS}, target=${TARGET_HOST}:${TARGET_PORT}, ctrl=:${CONTROL_PORT})..."
exec docker run --rm --init --platform linux/amd64 \
  --cpus="${LINUX_CPUS}" \
  --add-host=host.docker.internal:host-gateway \
  -p "${CONTROL_PORT}:${CONTROL_PORT}/udp" \
  -v "${REPO_ROOT}:/workspace" \
  -w /workspace/linux-baseline \
  "${IMAGE_NAME}" \
  ./build/linux_watchdog "${TARGET_HOST}" "${TARGET_PORT}"
