#!/usr/bin/env bash
# Meta Muse-Glimmer-1.5-30B IQ8R + 4-bit FWHT128 DFlash2 launcher for llama-swap via
# stilldeadcode/radiance:2.10.1 (2x TP=2 DP across 4x R9700).
# Runs two independent 2-GPU replicas (GPU 0,1 on :9985 + GPU 2,3 on :9986) behind the
# prefix-sticky, least-in-flight reverse proxy on :${PORT} (default 9989).
# Model: meta-models/Muse-Glimmer-1.5-30B + Muse-Glimmer-1.5-30B-assistant converted to
# muse-glimmer-1.5-30b-iq8r-df2.rad (35.03 GiB: IQ8R trunk + int8 head + 4-bit LUT DFlash2).
# Capacity: 4.47M lossless bf16 KV tokens (2.24M/replica, 262k/session), 15.1 GiB weights/GPU,
# num-speculative-tokens=15 (adaptive + depth0), prefix-resume: nearest, default reasoning_effort=xhigh.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NAME="${NAME:-muse15}"
PORT="${PORT:-9989}"
IMAGE="${IMAGE:-docker.io/stilldeadcode/radiance:2.10.1}"
MODELS_DIR="${MODELS_DIR:-/mnt/cache/radiance}"
DP_PORT0="${DP_PORT0:-9985}"
DP_PORT1="${DP_PORT1:-9986}"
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
    -v "${SCRIPT_DIR}/muse15/chat_template.jinja:/etc/muse15-chat-template.jinja:ro" \
    -p "127.0.0.1:${cport}:${cport}" \
    "$IMAGE" \
    --config /etc/radiance.yaml
}

C0="${NAME}-0"
C1="${NAME}-1"
cleanup() {
  docker logs "$C0" > /tmp/muse15-0-last.log 2>&1 || true
  docker logs "$C1" > /tmp/muse15-1-last.log 2>&1 || true
  docker stop -t 60 "$C0" "$C1" >/dev/null 2>&1 || true
  docker rm -f "$C0" "$C1" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

launch_one "$C0" "$DP_PORT0" "${SCRIPT_DIR}/muse15/radiance-0.yaml" >/tmp/muse15-0.out 2>&1 &
PID0=$!
launch_one "$C1" "$DP_PORT1" "${SCRIPT_DIR}/muse15/radiance-1.yaml" >/tmp/muse15-1.out 2>&1 &
PID1=$!

PROXY_HOST=127.0.0.1 PROXY_PORT="$PORT" PROXY_BACKENDS="127.0.0.1:${DP_PORT0},127.0.0.1:${DP_PORT1}" \
  python3 "$SCRIPT_DIR/qwen4-dp-proxy.py" &
PPID_PROXY=$!

wait -n "$PID0" "$PID1" "$PPID_PROXY" || true
kill "$PPID_PROXY" 2>/dev/null || true
wait "$PPID_PROXY" 2>/dev/null || true
