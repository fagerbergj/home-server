#!/bin/sh
CONTAINERS="qwen38-27b-vllm flash-next glm deepseek hy4 qwen4 qwen4-0 qwen4-1 embed mimo omni muse inkling"
# Intentional word splitting over space-separated container names.
# shellcheck disable=SC2086
docker stop -t 120 $CONTAINERS >/dev/null 2>&1
# Intentional word splitting over space-separated container names.
# shellcheck disable=SC2086
docker rm -f $CONTAINERS >/dev/null 2>&1
exec /app/llama-swap -config /app/config.yaml --listen :11436
