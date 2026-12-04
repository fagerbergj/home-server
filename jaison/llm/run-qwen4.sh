#!/usr/bin/env bash
# Qwen4-35B-A3B FP8 launcher for llama-swap via vLLM (vllm-qwen4:gfx1201, 2x TP=2 Data-Parallel).
# Runs two independent 2-GPU FP8 replicas (GPU 0,1 on :9997 + GPU 2,3 on :9998) behind the
# prefix-sticky, least-in-flight reverse proxy on :${PORT} (default 9992).
# Both replicas share a single 20 GiB tmpfs-backed FP8 PLE table (/dev/shm/qwen4-ple -> /ple-shared)
# via 01-shared-ple-mmap.patch so all 4 GPUs fit in ~97 GiB RAM (25 GiB free) with isolated per-container
# /dev/shm (preventing RCCL SHM PID collisions).
# Capacity: 1.06M FP8 KV tokens (532k/replica, 262k/session), MTP=3, native Qwen4 tokenizer/tool/reasoning
# parsers + GPU Vision. Measured 2026-12-04: 101.8 tok/s solo, 332 tok/s @ B=8, 499 @ B=16, 649 @ B=24,
# 881.3 tok/s @ B=32 (29.5/stream), 8,566 tok/s 2x12k prefill.
# See run-qwen4-llamacpp.sh for the 8s-boot llama.cpp Q8_0 fallback.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NAME="${NAME:-qwen4}"
PORT="${PORT:-9992}"
IMAGE="${IMAGE:-vllm-qwen4:gfx1201}"
MODEL_DIR="${MODEL_DIR:-/mnt/cache/vllm/Qwen4-35B-A3B-FP8}"
CACHE_DIR="${CACHE_DIR:-/mnt/cache/vllm/cache-qwen4}"
PLE_SHM_DIR="${PLE_SHM_DIR:-/dev/shm/qwen4-ple}"
MAXLEN="${MAXLEN:-262144}"
MTP_TOKENS="${MTP_TOKENS:-3}"
DP_PORT0="${DP_PORT0:-9997}"
DP_PORT1="${DP_PORT1:-9998}"

launch_one() {
  local cname="$1" cport="$2" cgpus="$3"
  docker rm -f "$cname" >/dev/null 2>&1 || true
  docker run --init --name "$cname" --no-healthcheck \
    --device /dev/kfd --device /dev/dri --group-add video --group-add 991 \
    --shm-size 8g --ulimit memlock=-1:-1 \
    --cap-add SYS_PTRACE --security-opt seccomp=unconfined \
    -e "HIP_VISIBLE_DEVICES=${cgpus}" \
    -e NCCL_P2P_DISABLE=1 \
    -e NCCL_CUMEM_ENABLE=0 \
    -e VLLM_QWEN4_SHARED_PLE_DIR=/ple-shared \
    -e VLLM_CACHE_ROOT=/cache/vllm \
    -e TORCHINDUCTOR_CACHE_DIR=/cache/inductor \
    -e TRITON_CACHE_DIR=/cache/triton \
    -v "${PLE_SHM_DIR}:/ple-shared:rw" \
    -v "${MODEL_DIR}:/model:ro" \
    -v "${CACHE_DIR}:/cache:rw" \
    -p "127.0.0.1:${cport}:${cport}" \
    "$IMAGE" \
    /model \
    --served-model-name qwen4-35b \
    --trust-remote-code \
    --enable-prefix-caching \
    --tensor-parallel-size 2 \
    --disable-custom-all-reduce \
    --max-model-len "$MAXLEN" \
    --kv-cache-dtype fp8 \
    --attention-config.indexer_kv_dtype fp8 \
    --enable-auto-tool-choice \
    --tool-call-parser qwen4 \
    --reasoning-parser qwen4 \
    --speculative-config "{\"method\":\"mtp\",\"num_speculative_tokens\":${MTP_TOKENS}}" \
    --port "$cport" --host 0.0.0.0
}

C0="${NAME}-0"
C1="${NAME}-1"
cleanup() {
  docker logs "$C0" > /tmp/qwen4-0-last.log 2>&1 || true
  docker logs "$C1" > /tmp/qwen4-1-last.log 2>&1 || true
  # Let TP vLLM drain cleanly before SIGKILL to avoid wedging gfx1201 MES/SDMA queues.
  docker stop -t 120 "$C0" "$C1" >/dev/null 2>&1 || true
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
