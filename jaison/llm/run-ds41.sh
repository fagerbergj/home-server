#!/usr/bin/env bash
# DeepSeek-V4.1-Flash-1214 IQ2_XXS + BF16 Vision + DSpark (k=5) launcher for llama-swap via
# stilldeadcode/radiance:2.13.0 (TP=4 expert-tiered across 4x R9700 + 60 GiB RAM + NVMe Engram).
# Model: AustinM731/deepseek-v4.1-flash-1214-iq2xxs-vision-dspark (259.46 GiB .rad).
# Engram table (103 GiB iq4_nl) streams from local ext4 NVMe via io_uring (ngram-placement=disk).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NAME="${NAME:-ds41}"
PORT="${PORT:-9986}"
IMAGE="${IMAGE:-docker.io/stilldeadcode/radiance:2.13.0}"
MODELS_DIR="${MODELS_DIR:-/mnt/cache/radiance}"
VIDEO_GID="${VIDEO_GID:-44}"
RENDER_GID="${RENDER_GID:-991}"

cleanup() {
  docker logs "$NAME" > /tmp/ds41-last.log 2>&1 || true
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
  -e RADIANCE_DS41_CHAIN=1 \
  -v "${MODELS_DIR}:/models:ro" \
  -v "${SCRIPT_DIR}/ds41/radiance.yaml:/etc/radiance.yaml:ro" \
  -v "${SCRIPT_DIR}/ds41/chat_template.jinja:/etc/ds41-chat-template.jinja:ro" \
  -p "127.0.0.1:${PORT}:${PORT}" \
  "$IMAGE" \
  --config /etc/radiance.yaml &
PID=$!
wait "$PID" || true
