#!/usr/bin/env bash
# Thinking Machines Inkling-2-Mini IQ4R-V4 + DFlash2 + Vision launcher for llama-swap via
# stilldeadcode/radiance:2.13.0 (2x TP=2 DP across 4x R9700).
# Runs two independent 2-GPU replicas (GPU 0,1 on :9987 + GPU 2,3 on :9988) behind the
# prefix-sticky, least-in-flight reverse proxy on :${PORT} (default 9990).
# Model: StillDeadcode/inkling-2-mini-iq4r-v4 (inkling-2-mini-iq4r-v4.rad, 14.43 GiB,
# IQR-V4 4-bit trellis experts + rotated int8 attention + incoai DFlash2 + bf16 Vision tower).
# Capacity: 2.85M lossless bf16 KV tokens (1.42M/replica, 200k/session), 6.7 GiB weights/GPU,
# 78 GiB host RAM free, reasoning_efforts none..max + thinking_token_budget.
# Measured 2026-12-05: 9.7s cold boot, 246.7 tok/s solo (high), 1,005 @ B=8 (125.6/stream),
# 1,618.5 @ B=16 (101.2/stream), 85% multi-turn cache hit (0.31s TTFT @ 14.4k).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NAME="${NAME:-inkling}"
PORT="${PORT:-9990}"
IMAGE="${IMAGE:-docker.io/stilldeadcode/radiance:2.13.0}"
MODELS_DIR="${MODELS_DIR:-/mnt/cache/radiance}"
DP_PORT0="${DP_PORT0:-9987}"
DP_PORT1="${DP_PORT1:-9988}"
VIDEO_GID="${VIDEO_GID:-44}"
RENDER_GID="${RENDER_GID:-991}"

launch_one() {
  local cname="$1" cport="$2" cfg="$3"
  docker rm -f "$cname" >/dev/null 2>&1 || true
  docker run --init --name "$cname" --no-healthcheck \
    --device /dev/kfd --device /dev/dri \
    --group-add "$VIDEO_GID" --group-add "$RENDER_GID" \
    --ipc=host --ulimit memlock=-1:-1 \
    --security-opt seccomp=unconfined \
    -v "${MODELS_DIR}:/models:ro" \
    -v "${cfg}:/etc/radiance.yaml:ro" \
    -p "127.0.0.1:${cport}:${cport}" \
    "$IMAGE" \
    --config /etc/radiance.yaml
}

C0="${NAME}-0"
C1="${NAME}-1"
cleanup() {
  docker logs "$C0" > /tmp/inkling-0-last.log 2>&1 || true
  docker logs "$C1" > /tmp/inkling-1-last.log 2>&1 || true
  docker stop -t 60 "$C0" "$C1" >/dev/null 2>&1 || true
  docker rm -f "$C0" "$C1" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

launch_one "$C0" "$DP_PORT0" "${SCRIPT_DIR}/inkling/radiance-0.yaml" >/tmp/inkling-0.out 2>&1 &
PID0=$!
launch_one "$C1" "$DP_PORT1" "${SCRIPT_DIR}/inkling/radiance-1.yaml" >/tmp/inkling-1.out 2>&1 &
PID1=$!

PROXY_HOST=127.0.0.1 PROXY_PORT="$PORT" PROXY_BACKENDS="127.0.0.1:${DP_PORT0},127.0.0.1:${DP_PORT1}" \
  python3 "$SCRIPT_DIR/qwen4-dp-proxy.py" &
PPID_PROXY=$!

wait -n "$PID0" "$PID1" "$PPID_PROXY" || true
kill "$PPID_PROXY" 2>/dev/null || true
wait "$PPID_PROXY" 2>/dev/null || true
