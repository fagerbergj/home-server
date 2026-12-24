#!/usr/bin/env bash
# Mistral 5 Nano (NemoChonk-Nano-95B-A7B-Preview) IQ8R trunk + int8 head + native MXFP4 experts +
# MTP + Pixtral vision launcher for llama-swap via stilldeadcode/radiance:2.13.0 (TP=4 all-VRAM).
# Model: 1337Hero/nemochonk-nano-native-radiance (nemochonk-nano-iq8r.rad, 55.15 GiB, 2.11.0 build).
# Capacity: 13.21 GiB/card weights, 15.75 GiB/card native FP8 KV (9.9 full 262k sessions, ~2.6M tok),
# num-speculative-tokens=2, embedding-placement=vram, vision-tower-placement=ram, prefix-resume=nearest.
# Measured 2026-12-20: 16s boot, 227.6 tok/s solo (243.8 coding), 392 @ B=2, 626 @ B=4, 1,046 @ B=8, 1,585 @ B=16.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NAME="${NAME:-nemochonk}"
PORT="${PORT:-9988}"
IMAGE="${IMAGE:-docker.io/stilldeadcode/radiance:2.13.0}"
MODELS_DIR="${MODELS_DIR:-/mnt/cache/radiance}"
VIDEO_GID="${VIDEO_GID:-44}"
RENDER_GID="${RENDER_GID:-991}"

cleanup() {
  docker logs "$NAME" > /tmp/nemochonk-last.log 2>&1 || true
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
  -v "${MODELS_DIR}:/models:ro" \
  -v "${SCRIPT_DIR}/nemochonk/radiance.yaml:/etc/radiance.yaml:ro" \
  -p "127.0.0.1:${PORT}:${PORT}" \
  "$IMAGE" \
  --config /etc/radiance.yaml &
PID=$!
wait "$PID" || true
