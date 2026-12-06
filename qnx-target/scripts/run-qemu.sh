#!/usr/bin/env bash
set -euo pipefail

# Boot the QNX 8.0 Quick Start QEMU image on macOS with:
#   - SSH forwarded: host localhost:2222 -> guest :22
#   - Live UDP telemetry forwarded: guest -> host 127.0.0.1:48001
#   - Serial console attached to stdio
#
# Usage:
#   QNX_IMG=/path/to/qnx800-quickstart.img bash qnx-target/scripts/run-qemu.sh

QNX_IMG="${QNX_IMG:-$HOME/qnx/vernier-vm/output/disk-qemu}"
if [[ -z "${QEMU_ARCH:-}" ]]; then
  if [[ "${QNX_IMG}" == *"aarch64"* ]]; then
    QEMU_ARCH="aarch64"
  else
    QEMU_ARCH="x86_64"
  fi
fi

if [[ "${QEMU_ARCH}" == "aarch64" ]]; then
  QEMU_BIN="qemu-system-aarch64"
else
  QEMU_BIN="qemu-system-x86_64"
fi

if ! command -v "${QEMU_BIN}" >/dev/null 2>&1; then
  echo "ERROR: ${QEMU_BIN} not found. Install it with: brew install qemu" >&2
  exit 1
fi

if [[ ! -f "${QNX_IMG}" ]]; then
  echo "ERROR: QNX 8.0 QEMU image not found at: ${QNX_IMG}" >&2
  echo "Download com.qnx.qnx800.quickstart.qemu in QNX Software Center, then pass QNX_IMG=/path/to/image." >&2
  exit 1
fi

echo "[VERNIER] Booting QNX 8.0 (${QEMU_ARCH}) from ${QNX_IMG}..."
if [[ "${QEMU_ARCH}" == "aarch64" ]]; then
  exec "${QEMU_BIN}" \
    -M virt-8.2,gic-version=2 \
    -cpu cortex-a57 \
    -smp 2 \
    -m 1024 \
    -nographic \
    -drive "file=${QNX_IMG},if=none,id=drv0,format=raw" \
    -device virtio-blk-device,drive=drv0 \
    -netdev user,id=net0,hostfwd=tcp::2222-:22,hostfwd=udp::48002-:48002 \
    -device virtio-net-device,netdev=net0
else
  QNX_IFS="${QNX_IFS:-$(dirname "${QNX_IMG}")/ifs.bin}"
  exec "${QEMU_BIN}" \
    -m 1024 \
    -smp 2 \
    -cpu max \
    -nographic \
    -serial mon:stdio \
    -kernel "${QNX_IFS}" \
    -drive "file=${QNX_IMG},format=raw,if=ide,id=drv0" \
    -object rng-random,filename=/dev/urandom,id=rng0 \
    -device virtio-rng-pci,rng=rng0 \
    -netdev user,id=net0,hostfwd=tcp::2222-:22,hostfwd=udp::48002-:48002 \
    -device virtio-net-pci,netdev=net0
fi
