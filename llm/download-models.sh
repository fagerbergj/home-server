#!/usr/bin/env bash
# Pre-download model GGUFs into the HF cache so the first llm-swap load is instant.
# Uses `hf download` (the official huggingface_hub CLI) so files land in the
# standard HF cache layout that llama.cpp's -hf flag reads directly.
#
#   ./download-models.sh                       # download the default llm-swap set
#   ./download-models.sh <repo> <file> ...     # download specific repo/file pairs
set -euo pipefail

HF_CACHE="${HF_CACHE:-/mnt/media/models/huggingface}"

# repo/file pairs for active GGUF models (media box + jaison working set).
DEFAULTS=(
  ggml-org/Clef-GGUF Clef-Q4_K_M.gguf
  ggml-org/Clef-GGUF mmproj-Clef-Q8_0.gguf
  ggml-org/Clef-2-GGUF Clef-2-Q4_K_M.gguf
  ggml-org/Clef-2-GGUF mmproj-Clef-2-Q8_0.gguf
  ggml-org/Clef-Flash-GGUF Clef-Flash-Q4_K_M.gguf
  Qwen/Qwen3-Embedding-4B-GGUF Qwen3-Embedding-4B-Q8_0.gguf
  unsloth/Qwen3.8-Flash-Next-GGUF mmproj-BF16.gguf
)

# NeMo-Speech.cpp audio stack (downloaded flat into $HF_CACHE/nemo-speech).
NEMO_SPEECH_DEFAULTS=(
  nvidia/nemotron-3.5-asr-streaming-0.6b nemotron-3.5-asr-streaming-0.6b.q8_0.gguf
  nvidia/Nemotron-3-Diarization Nemotron-3-Diarization.q8_0.gguf
)

args=("$@")
run_nemo=0
if [ "${#args[@]}" -eq 0 ]; then
  args=("${DEFAULTS[@]}")
  run_nemo=1
fi
[ $(( ${#args[@]} % 2 )) -eq 0 ] || { echo "expected pairs of <repo> <file>" >&2; exit 1; }

docker run --rm \
  -e HUGGING_FACE_HUB_TOKEN="${HF_TOKEN:-}" \
  -v "$HF_CACHE:/root/.cache/huggingface" \
  python:3.12-slim \
  bash -c '
    pip install -q -U "huggingface_hub[cli]"
    while [ "$#" -gt 0 ]; do
      echo "── $1 : $2"
      hf download "$1" "$2" || echo "  (failed: $1 $2)"
      shift 2
    done
  ' _ "${args[@]}"

if [ "$run_nemo" -eq 1 ]; then
  docker run --rm \
    -e HUGGING_FACE_HUB_TOKEN="${HF_TOKEN:-}" \
    -v "$HF_CACHE:/root/.cache/huggingface" \
    python:3.12-slim \
    bash -c '
      pip install -q -U "huggingface_hub[cli]"
      mkdir -p /root/.cache/huggingface/nemo-speech
      while [ "$#" -gt 0 ]; do
        echo "── nemo-speech: $1 : $2"
        hf download "$1" "$2" --local-dir /root/.cache/huggingface/nemo-speech || echo "  (failed: $1 $2)"
        shift 2
      done
    ' _ "${NEMO_SPEECH_DEFAULTS[@]}"
fi
echo "All done."
