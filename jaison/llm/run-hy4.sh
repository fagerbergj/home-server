#!/usr/bin/env bash
# Tencent Hy4-flash launcher for llama-swap: AngelSlim Q4_K_M GGUF across all four cards,
# 63.4 GB Engram n-gram table paged from RAM/NVMe (mmap + lazy rows, same pattern as run-deepseek.sh).
# Mainline llama.cpp commit 2a335259 (includes merged PR #32960 DSA iSWA cache + PR #33063 HIP Flash
# Attention with indexed bias; pinned before PR #28898 which requires f8_e4m3 .scale tensors absent in
# the Nov 20 AngelSlim GGUF). Re-tag once AngelSlim re-exports with .scale or rdna-boosts rebases.
# Sampling per the model card: temperature 0.9, top_p 1.0, top_k disabled (top_k 0).
# Measured 2026-11-28 (4x R9700): 24.0-24.3 tok/s single-stream, 66.0 tok/s 4-way agg, 618-676 tok/s
# prefill, 28.0-30.9 GB/card VRAM. (LLAMA_SPLIT_MODE_TENSOR not yet implemented for hy_v4_flash.)
set -euo pipefail

NAME="${NAME:-hy4}"
PORT="${PORT:-9991}"
IMAGE="${IMAGE:-llama-hy4:2a335259}"
HF="${HF:-/mnt/cache/huggingface}"
CTX="${CTX:-524288}"
PARALLEL="${PARALLEL:-4}"
THREADS="${THREADS:-16}"
UB="${UB:-1024}"
KV="${KV:-q8_0}"
TENSOR_SPLIT="${TENSOR_SPLIT:-1,1,1,1}"
# SPEC=ngram-cache (or ngram-simple/ngram-map-k) enables weight-free n-gram speculative
# decoding: no drafter GGUF needed. Measured 2025-11: ~23% acceptance on synthetic text,
# net -8..-13% decode at 8k/34k context (verification tax beats the gain) — keep off.
SPEC="${SPEC:-}"

R="$HF"/hub/models--AngelSlim--Hy4-flash-GGUF/snapshots
S=$(ls -d "$R"/*/ | head -1)
S="${S%/}"
# -m needs the container-side path (/root/.cache/huggingface = $HF mounted ro)
M_HOST=("$S"/*-00001-of-*)
M="/root/.cache/huggingface${M_HOST[0]#"$HF"}"

# NO_MM=1 runs text-only: this PR build does not recognize AngelSlim's mmproj
# projector type (hy_v4_flash), so vision serving is broken until that is resolved.
ARGS=()
if [ "${NO_MM:-0}" != "1" ]; then
  MM_HOST=("$S"/mmproj-*)
  MM="/root/.cache/huggingface${MM_HOST[0]#"$HF"}"
  ARGS+=(--mmproj "$MM")
fi
[ -n "$TENSOR_SPLIT" ] && ARGS+=(--tensor-split "$TENSOR_SPLIT")
[ -n "$SPEC" ] && ARGS+=(--spec-type "$SPEC")
# Splitting $EXTRA into separate CLI flags is intentional.
# shellcheck disable=SC2206
[ -n "${EXTRA:-}" ] && ARGS+=($EXTRA)

docker rm -f "$NAME" >/dev/null 2>&1 || true
# keep the crashed container's logs before cleanup: a premature exit is otherwise undiagnosable
trap 'docker logs "$NAME" > /tmp/hy4-last.log 2>&1; docker rm -f "$NAME" >/dev/null 2>&1 || true' EXIT INT TERM

# no exec/--rm: the EXIT trap must fire on crash so /tmp/hy4-last.log gets the container's logs
docker run --init --name "$NAME" --no-healthcheck \
  --device /dev/kfd --device /dev/dri --group-add video --group-add 991 \
  --ipc=host --shm-size 8g --ulimit memlock=-1:-1 \
  -e HF_HUB_OFFLINE=1 \
  -v "$HF":/root/.cache/huggingface:ro -p "127.0.0.1:${PORT}:${PORT}" \
  "$IMAGE" \
  -m "$M" --load-mode mmap --lazy-mode on --no-host \
  --jinja --reasoning-format deepseek --temp 0.9 --top-p 1.0 --top-k 0 \
  -fa on -ngl 999 --split-mode layer "${ARGS[@]}" \
  --cache-type-k "$KV" --cache-type-v "$KV" --metrics --host 0.0.0.0 \
  -c "$CTX" --parallel "$PARALLEL" -t "$THREADS" -ub "$UB" -b 2048 --port "$PORT"
