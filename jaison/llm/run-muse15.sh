#!/usr/bin/env bash
# Meta Muse-Glimmer-1.5-30B IQ8R + IQ8R/U2 DFlash2 + Vision launcher for llama-swap via
# stilldeadcode/radiance:2.12.0 (TP=4 all-VRAM across 4x R9700).
# Model: Danielkgr/Muse-Glimmer-1.5-30B-IQ8R-Radiance (muse-glimmer-1.5-30b-iq8r-u2df2.rad, 34.04 GiB:
# IQ8R trunk + int8 head + IQ8R DFlash2 + U2 draft head + BF16 vision tower, 97.67% top-1 vs BF16).
# Capacity: 8.47 GiB/card weights, 21.14 GiB/card bf16 KV (12.6 full 262k sessions, ~3.30M unified tok),
# num-speculative-tokens=15 (adaptive + depth0), embedding-placement=vram, vision-tower-placement=ram,
# mm-max-patches=16384, prefix-resume=nearest, default reasoning_effort=xhigh.
# Measured 2026-12-22: 12.1s boot, 0.76s vision, 275.6 tok/s @ B=1, 440.3 @ B=2, 719.0 @ B=4, 958.4 @ B=8.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NAME="${NAME:-muse15}"
PORT="${PORT:-9989}"
IMAGE="${IMAGE:-docker.io/stilldeadcode/radiance:2.12.0}"
MODELS_DIR="${MODELS_DIR:-/mnt/cache/radiance}"
VIDEO_GID="${VIDEO_GID:-44}"
RENDER_GID="${RENDER_GID:-991}"

cleanup() {
  docker logs "$NAME" > /tmp/muse15-last.log 2>&1 || true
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
  -v "${SCRIPT_DIR}/muse15/radiance.yaml:/etc/radiance.yaml:ro" \
  -v "${SCRIPT_DIR}/muse15/chat_template.jinja:/etc/muse15-chat-template.jinja:ro" \
  -p "127.0.0.1:${PORT}:${PORT}" \
  "$IMAGE" \
  --config /etc/radiance.yaml &
PID=$!
wait "$PID" || true
