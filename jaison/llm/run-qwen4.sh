#!/usr/bin/env bash
# Qwen4-35B-A3B IQ8R + DFlash2 launcher for llama-swap via stilldeadcode/radiance:2.5.0 (2x TP=2 DP).
# Runs two independent 2-GPU replicas (GPU 0,1 on :9997 + GPU 2,3 on :9998) behind the
# prefix-sticky, least-in-flight reverse proxy on :${PORT} (default 9992).
# Model: StillDeadcode/qwen4-35b-a3b-iq8r-rtn (qwen4-35b-a3b-iq8r-df2.rad, BF16 -> Hadamard-rotated INT8
# + RadixArk DFlash2 block-diffusion drafter + bf16 Vision tower) on native RDNA4 AQL kernels (libr4d).
# Capacity: 2.37M lossless bf16 KV tokens (1.186M/replica, 262k/session), 48 linear-state checkpoint slots/replica,
# prefix-resume: nearest (97.3% warm cache hit), default reasoning_effort=high (clients override per request).
# Measured 2026-12-05: 17.4s cold boot (both), 221-233 tok/s solo (high) / 385 tok/s (none),
# 1,008.6 agg tok/s @ B=8 (126/stream), 1,368.2 agg tok/s @ B=16 (85.5/stream);
# prod evals: 4/4 sleeper (19.5s p50, 2.28x vs vLLM), 8/8 contracts (171.6 tok/s, 2.48x p50),
# 16/18 reviewer-v3 xhigh (0.9275, 0 FB, 89.5 tok/s, 2.14x p50, 96.94% cache).
# Fallbacks: run-qwen4-vllm.sh (vLLM FP8 2x TP=2), run-qwen4-llamacpp.sh (llama.cpp Q8_0).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NAME="${NAME:-qwen4}"
PORT="${PORT:-9992}"
IMAGE="${IMAGE:-docker.io/stilldeadcode/radiance:2.5.0}"
MODELS_DIR="${MODELS_DIR:-/mnt/cache/radiance}"
DP_PORT0="${DP_PORT0:-9997}"
DP_PORT1="${DP_PORT1:-9998}"
# Numeric GIDs for video (44) and render (991) since radiance:2.5.0 is minimal without /etc/group names.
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
  docker logs "$C0" > /tmp/qwen4-0-last.log 2>&1 || true
  docker logs "$C1" > /tmp/qwen4-1-last.log 2>&1 || true
  docker stop -t 60 "$C0" "$C1" >/dev/null 2>&1 || true
  docker rm -f "$C0" "$C1" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

launch_one "$C0" "$DP_PORT0" "${SCRIPT_DIR}/qwen4/radiance-0.yaml" >/tmp/qwen4-0.out 2>&1 &
PID0=$!
launch_one "$C1" "$DP_PORT1" "${SCRIPT_DIR}/qwen4/radiance-1.yaml" >/tmp/qwen4-1.out 2>&1 &
PID1=$!

# Start the prefix-sticky load-balancing proxy in foreground; llama-swap polls :${PORT}/health
# which returns 200 only once both replicas are healthy.
PROXY_HOST=127.0.0.1 PROXY_PORT="$PORT" PROXY_BACKENDS="127.0.0.1:${DP_PORT0},127.0.0.1:${DP_PORT1}" \
  python3 "$SCRIPT_DIR/qwen4-dp-proxy.py" &
PPID_PROXY=$!

wait -n "$PID0" "$PID1" "$PPID_PROXY" || true
kill "$PPID_PROXY" 2>/dev/null || true
wait "$PPID_PROXY" 2>/dev/null || true
