# Media-box llama-swap on the RTX 3090 (CUDA): serves Clef locally and peers to
# jaison's llama-swap for everything else (llm-swap-media.yaml).
# Pinned: clef needs build >= 11371 (#29831), and server-cuda floats.
# Bumped b12808 -> b12973 + llama-swap v252 -> v279.
FROM ghcr.io/ggml-org/llama.cpp:server-cuda-b12973@sha256:aeea46f3c9140f5d63c15a17a3386499980b60ad993b683a562a48417b037085

ARG TARGETARCH=amd64
ARG LS_VER=279
ARG LS_SHA256=b2e8afcd2be009553df4b152d44ea0bde40685ad83ca1693e3065f08f9d37f22

WORKDIR /app

RUN curl -fsSL \
    "https://github.com/mostlygeek/llama-swap/releases/download/v${LS_VER}/llama-swap_${LS_VER}_linux_${TARGETARCH}.tar.gz" \
    | tar -xz -C /app \
 && if [ "${TARGETARCH}" = "amd64" ]; then echo "${LS_SHA256}  /app/llama-swap" | sha256sum -c -; fi

ENTRYPOINT ["/app/llama-swap", "-config", "/app/config.yaml", "--listen", ":11436"]
