#!/usr/bin/env bash
# Tencent Hy4.1-Flash KTQ-v1 m480 + DFly2.1 + SigLIP2 Vision launcher for llama-swap via
# stilldeadcode/radiance:2.14.0 + radiance-ktq r0.7.18 (TP=4 all-VRAM across 4x R9700, 262k i8 KV).
# Model: keptn/hy4.1-flash-ktq (hy41-flash-ktq-v1-m480.rad, 172.52 GiB disk / 91.37 GiB VRAM;
# 81.15 GiB lossless ktq_eblock Engram streamed from NVMe via engram-placement=disk).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NAME="${NAME:-hy41}"
PORT="${PORT:-9987}"
IMAGE="${IMAGE:-docker.io/stilldeadcode/radiance:2.14.0}"
MODELS_DIR="${MODELS_DIR:-/mnt/cache/radiance}"
PLUGINS_DIR="${PLUGINS_DIR:-/mnt/cache/radiance/plugins-r0.7.18/radiance-ktq-2.14.0-r0.7.18-linux-x86_64-gfx1201}"
VIDEO_GID="${VIDEO_GID:-44}"
RENDER_GID="${RENDER_GID:-991}"

cleanup() {
  docker logs "$NAME" > /tmp/hy41-last.log 2>&1 || true
  docker stop -t 60 "$NAME" >/dev/null 2>&1 || true
  docker rm -f "$NAME" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run --init --name "$NAME" --no-healthcheck \
  --device /dev/kfd --device /dev/dri \
  --group-add "$VIDEO_GID" --group-add "$RENDER_GID" \
  --ipc=host --ulimit memlock=-1:-1 \
  --security-opt seccomp=unconfined \
  -e RADIANCE_HOME=/plugins:/opt/radiance/share/radiance \
  -v "${MODELS_DIR}:/models:ro" \
  -v "${PLUGINS_DIR}:/plugins:ro" \
  -v "${SCRIPT_DIR}/hy41/radiance.yaml:/etc/radiance.yaml:ro" \
  -p "127.0.0.1:${PORT}:${PORT}" \
  "$IMAGE" \
  --config /etc/radiance.yaml &
PID=$!
wait "$PID" || true
