#!/usr/bin/env bash
# Qwen4-35B-A3B launcher for llama-swap via llama.cpp b12973 (ROCm gfx1201 + 2x 2-GPU Data-Parallel).
# Runs two independent 2-GPU Q8_0 replicas (GPU 0,1 on :9997 + GPU 2,3 on :9998) behind a prefix-sticky,
# least-in-flight reverse proxy on :${PORT} (default 9992). Each replica holds 100% of Q8_0 active weights
# (37.6 GB) + 1-layer MTP Q8_0 (2.0 GB) + Vision mmproj-BF16 (0.9 GB) + 262k unified Q8_0 KV pool (10 slots),
# while Linux page cache shares the single 21.8 GB n-gram embedding table across both replicas in RAM.
# Total capacity: 20 concurrent sessions, 524k unified KV (262k/session), ~9s cold boot.
# Set DP=0 to run a single instance on $GPUS (for benchmarking).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NAME="${NAME:-qwen4}"
PORT="${PORT:-9992}"
IMAGE="${IMAGE:-llama-qwen4:b12973}"
HF="${HF:-/mnt/cache/huggingface}"
QUANT="${QUANT:-Q8_0}"
CTX="${CTX:-262144}"
PARALLEL="${PARALLEL:-10}"
THREADS="${THREADS:-12}"
UB="${UB:-512}"
BATCH="${BATCH:-2048}"
KV="${KV:-q8_0}"
SPLIT_MODE="${SPLIT_MODE:-layer}"
TENSOR_SPLIT="${TENSOR_SPLIT:-57,43}"
GPUS="${GPUS:-}"
LAZY_MODE="${LAZY_MODE:-off}"
MTP="${MTP:-1}"
MTP_N_MAX="${MTP_N_MAX:-2}"
DP="${DP:-1}"
DP_PORT0="${DP_PORT0:-9997}"
DP_PORT1="${DP_PORT1:-9998}"

R="$HF"/hub/models--ggml-org--Qwen4-35B-A3B-GGUF/snapshots
S=$(ls -d "$R"/*/ | head -1)
S="${S%/}"
M="/root/.cache/huggingface${S#"$HF"}/Qwen4-35B-A3B-${QUANT}.gguf"
MTP_FILE="/root/.cache/huggingface${S#"$HF"}/mtp-Qwen4-35B-A3B-${QUANT}.gguf"
MM="/root/.cache/huggingface${S#"$HF"}/mmproj-Qwen4-35B-A3B-BF16.gguf"

launch_one() {
  local cname="$1" cport="$2" cgpus="$3"
  local args=()
  [ "${NO_MM:-0}" != "1" ] && args+=(--mmproj "$MM" --image-min-tokens 1024)
  if [ "$MTP" = "1" ]; then
    args+=(--spec-type draft-mtp --spec-draft-model "$MTP_FILE" --spec-draft-n-max "$MTP_N_MAX")
  fi
  [ -n "$TENSOR_SPLIT" ] && args+=(--tensor-split "$TENSOR_SPLIT")
  # shellcheck disable=SC2206
  [ -n "${EXTRA:-}" ] && args+=($EXTRA)

  local gpupin=()
  [ -n "$cgpus" ] && gpupin=(-e "HIP_VISIBLE_DEVICES=$cgpus")

  docker rm -f "$cname" >/dev/null 2>&1 || true
  docker run --init --name "$cname" --no-healthcheck \
    --device /dev/kfd --device /dev/dri --group-add video --group-add 991 \
    --ipc=host --shm-size 8g --ulimit memlock=-1:-1 \
    -e HF_HUB_OFFLINE=1 "${gpupin[@]}" \
    -v "$HF":/root/.cache/huggingface:ro -p "127.0.0.1:${cport}:${cport}" \
    "$IMAGE" \
    -m "$M" --load-mode mmap --lazy-mode "$LAZY_MODE" \
    --jinja --reasoning-format deepseek --temp 1.0 --top-p 0.95 --top-k 20 --min-p 0.0 \
    -fa on -ngl 999 --split-mode "$SPLIT_MODE" --kv-unified "${args[@]}" \
    --cache-type-k "$KV" --cache-type-v "$KV" --metrics --host 0.0.0.0 \
    -c "$CTX" --parallel "$PARALLEL" -t "$THREADS" -ub "$UB" -b "$BATCH" --port "$cport"
}

if [ "$DP" = "0" ]; then
  trap 'docker logs "$NAME" > /tmp/qwen4-last.log 2>&1 || true; docker rm -f "$NAME" >/dev/null 2>&1 || true' EXIT INT TERM
  launch_one "$NAME" "$PORT" "$GPUS"
  exit 0
fi

C0="${NAME}-0"
C1="${NAME}-1"
cleanup() {
  docker logs "$C0" > /tmp/qwen4-0-last.log 2>&1 || true
  docker logs "$C1" > /tmp/qwen4-1-last.log 2>&1 || true
  docker stop -t 30 "$C0" "$C1" >/dev/null 2>&1 || true
  docker rm -f "$C0" "$C1" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

launch_one "$C0" "$DP_PORT0" "0,1" >/tmp/qwen4-0.out 2>&1 &
PID0=$!
launch_one "$C1" "$DP_PORT1" "2,3" >/tmp/qwen4-1.out 2>&1 &
PID1=$!

# Start the prefix-sticky load-balancing proxy in foreground; llama-swap polls :${PORT}/health
# which returns 200 only once both replicas are healthy.
PROXY_HOST=127.0.0.1 PROXY_PORT="$PORT" PROXY_BACKENDS="127.0.0.1:${DP_PORT0},127.0.0.1:${DP_PORT1}" \
  python3 "$SCRIPT_DIR/qwen4-dp-proxy.py" &
PPID_PROXY=$!

wait -n "$PID0" "$PID1" "$PPID_PROXY" || true
kill "$PPID_PROXY" 2>/dev/null || true
wait "$PPID_PROXY" 2>/dev/null || true
