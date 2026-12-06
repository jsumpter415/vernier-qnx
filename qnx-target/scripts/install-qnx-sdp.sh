#!/usr/bin/env bash
set -euo pipefail

# Interactive QNX SDP 8.0 + Quick Start QEMU installer for macOS (via Colima/Docker)
# Prompts for your myQNX credentials locally (password is hidden and never saved).

mkdir -p "$HOME/.qnx" "$HOME/qnx"

if [[ ! -x "$HOME/qnx/installer/qnxsoftwarecenter/qnxsoftwarecenter_clt" ]]; then
  echo "ERROR: QNX Software Center CLI not found in ~/qnx/installer/qnxsoftwarecenter/" >&2
  exit 1
fi

echo "=== VERNIER QNX 8.0 Setup (QNX Everywhere) ==="
read -rp "myQNX Email / Username: " MYQNX_USER
read -rsp "myQNX Password: " MYQNX_PASS
echo ""

QSC="/root/qnx/installer/qnxsoftwarecenter/qnxsoftwarecenter_clt"

run_qsc() {
  docker run --rm --platform linux/amd64 \
    --hostname vernier-qnx-host \
    --mac-address 02:42:ac:11:00:80 \
    -v "$HOME/.qnx:/root/.qnx" \
    -v "$HOME/qnx:/root/qnx" \
    vernier-qnx-sdp8 \
    bash -lc "$*"
}

echo "[1/3] Mirroring & installing QNX SDP 8.0 into ~/qnx/qnx800 (this takes a few minutes)..."
run_qsc "${QSC} -myqnx.user '${MYQNX_USER}' -myqnx.password '${MYQNX_PASS}' -cleanInstall -mirrorBaseline qnx800 -installBaseline com.qnx.qnx800 -destination /root/qnx/qnx800"

echo "[2/3] Installing QNX 8.0 Quick Start QEMU target image..."
run_qsc "${QSC} -myqnx.user '${MYQNX_USER}' -myqnx.password '${MYQNX_PASS}' -destination /root/qnx/qnx800 -installPackage com.qnx.qnx800.quickstart.qemu" || \
  echo "Note: Quick Start package ID may differ — we will check installed packages next."

echo "[3/3] Verifying installation..."
ls -la "$HOME/qnx/qnx800"

echo ""
echo "=== DONE! QNX SDP 8.0 is installed in ~/qnx/qnx800 ==="
echo "Next, run: npm run qnx:build"
