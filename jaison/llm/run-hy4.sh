#!/usr/bin/env bash
# Tencent Hy4-flash launcher for llama-swap: AngelSlim Q4_K_M GGUF + mmproj-bf16 across all four cards,
# 63.4 GB Engram n-gram table paged from RAM/NVMe (mmap + lazy rows, same pattern as run-deepseek.sh).
# Mainline llama.cpp 2a335259 (PR #32960 DSA iSWA + PR #33063 HIP indexed FA; pre-#28898 .scale) plus
# hy4/patches/: #33187 (short-row soft_max/sum_rows), #25940 (RDNA4 Q6_K/MMQ), #33194 (hy_v4_flash vision).
# Sampling per the model card: temperature 0.9, top_p 1.0, top_k disabled (top_k 0).
# Measured 2026-11-28 (4x R9700 + mmproj): 24.3 / 21.8 / 17.8 tok/s decode @ 0k/8k/32k (+22% @ 32k),
# 632 tok/s prefill @ 8k, 61.1 tok/s 4-way agg, 28.1-31.7 GB/card VRAM, GPU vision verified.
set -euo pipefail

NAME="${NAME:-hy4}"
PORT="${PORT:-9991}"
IMAGE="${IMAGE:-llama-hy4:2a335259-p3}"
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

# Vision enabled by default (fixed by hy4/patches/03-33194.patch); set NO_MM=1 for text-only.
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
