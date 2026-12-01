#!/usr/bin/env bash
# Tencent Hy4-flash 220B/A11B launcher for llama-swap via Strata (strata-hy4 0.1.67 rx9070 HIP + DFly2 + GPU Vision).
# 4x Radeon AI PRO R9700 (gfx1201) expert-parallel (p2p=3/3, bounce=0): 100% of SQ-128 experts (105.76 GB) +
# trunk (7.45 GB) + Slot-0 FP16 KV in VRAM (~28-31 GB/card), 67.6 GB Engram on NVMe behind a 32 GiB RAM LRU cache.
# Patched with multi-slot continuous batching (--batch 4, hy4/patches/05-strata-hy4-batch.patch):
# Slot 0 stays 100% in VRAM for solo DFly2 K=7 (~70-95 tok/s); Slots 1..3 keep 30 SWA rings in VRAM (265 MB)
# and 12 sparse KV + IndexPool layers in mapped pinned host RAM (15.2 GiB) for 4x 262k = 1.05M live KV tokens.
set -euo pipefail

NAME="${NAME:-hy4}"
PORT="${PORT:-9991}"
IMAGE="${IMAGE:-strata-server:0.2.23}"
STRATA_DIR="${STRATA_DIR:-/mnt/cache/strata}"
MAX_CTX="${MAX_CTX:-262144}"
BATCH_SLOTS="${BATCH_SLOTS:-4}"
ADMIT_SHORT_FIRST="${ADMIT_SHORT_FIRST:-4096}"
ENGRAM_CACHE_MIB="${ENGRAM_CACHE_MIB:-32768}"
# 48 GiB tmpfs holds ~20+ long conversations; min 2048 tokens stops one-shot judge calls from
# churning long sessions. Patched strata-hy4 (hy4/patches/04-strata-convcache-fix.patch +
# 05-strata-hy4-batch.patch) fixes stale-index lookup, cross-slot live KV swaps, and interleaved prefill.
CONV_CACHE_GIB="${CONV_CACHE_GIB:-48}"
CONV_CACHE_MIN_TOK="${CONV_CACHE_MIN_TOK:-2048}"
GPUS="${GPUS:-0,1,2,3}"
PACK="${PACK:-Hy4-Flash-SQ-128.strata}"
ENGRAM="${ENGRAM:-Hy4-Flash-Engram-Q8.strata}"
VISION="${VISION:-Hy4-Flash-Vision.strata}"

docker rm -f "$NAME" >/dev/null 2>&1 || true
trap 'docker logs "$NAME" > /tmp/hy4-strata-last.log 2>&1 || true; docker rm -f "$NAME" >/dev/null 2>&1 || true' EXIT INT TERM

# --ulimit memlock=-1:-1 lets strata-hy4 pin host bounce/embed buffers cleanly.
# Private 52 GiB tmpfs backs /convcache in RAM so parked conversations restore in ms and free on stop.
docker run --init --name "$NAME" --no-healthcheck \
  --device /dev/kfd --device /dev/dri \
  --group-add video --group-add 991 \
  --ipc=host --shm-size 8g \
  --ulimit memlock=-1:-1 \
  --mount type=tmpfs,destination=/convcache,tmpfs-size=52G \
  -v "$STRATA_DIR":/strata:ro \
  -p "127.0.0.1:${PORT}:${PORT}" \
  -e PYTHONPATH=/strata/repo/terminal \
  -e STRATA_ADMIT_SHORT_FIRST="${ADMIT_SHORT_FIRST}" \
  -e STRATA_ALLOWED_HOSTS="localhost,127.0.0.1,jaison,llm-swap,192.168.50.202,100.64.0.1" \
  "$IMAGE" bash -c "
cat > /tmp/strata-hy4.json <<EOF
{
  \"arch\": \"hy4flash\",
  \"model\": \"hy4-flash\",
  \"backend\": \"hip\",
  \"exe\": \"/strata/hy4-engine/strata-hy4\",
  \"tokenizer\": \"/strata/hy4-tok\",
  \"cwd\": \"/strata/hy4-engine\",
  \"log\": \"/tmp/strata-hy4-engine.log\",
  \"drafting\": \"dfly2\",
  \"env\": {
    \"LD_LIBRARY_PATH\": \"/strata/hy4-engine\"
  },
  \"args\": [
    \"--native\", \"/strata/hy4-models/${PACK}\",
    \"--engram\", \"/strata/hy4-models/${ENGRAM}\",
    \"--vision\", \"/strata/hy4-models/${VISION}\",
    \"--max-context\", \"${MAX_CTX}\",
    \"--batch\", \"${BATCH_SLOTS}\",
    \"--engram-cache-mib\", \"${ENGRAM_CACHE_MIB}\",
    \"--session-reuse\", \"1\",
    \"--conversation-cache-dir\", \"/convcache\",
    \"--conversation-cache-gib\", \"${CONV_CACHE_GIB}\",
    \"--conversation-cache-min-tokens\", \"${CONV_CACHE_MIN_TOK}\",
    \"--gpus\", \"${GPUS}\"
  ]
}
EOF
exec python3 /strata/repo/terminal/serve/server.py \
  --engine strata --config /tmp/strata-hy4.json \
  --host 0.0.0.0 --port ${PORT}
"
