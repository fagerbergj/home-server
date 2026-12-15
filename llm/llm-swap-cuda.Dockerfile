# Media-box llama-swap on the RTX 3090 (CUDA): serves Clef/Clef-2 locally and peers to
# jaison's llama-swap for everything else (llm-swap-media.yaml).
# Pinned: clef-2 needs llama.cpp >= b13304 (PR #34533); using official Ubuntu CUDA 12.8 release tarball.
FROM nvidia/cuda:12.8.1-runtime-ubuntu24.04

ARG TARGETARCH=amd64
ARG LLAMA_VER=b13304
ARG LLAMA_SHA256=4608f69e25a100abf69f96a44d44cbf5adb0fc35ff8af2608d1a48ca75211772
ARG LS_VER=279
ARG LS_SHA256=b2e8afcd2be009553df4b152d44ea0bde40685ad83ca1693e3065f08f9d37f22

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl libgomp1 \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV LD_LIBRARY_PATH=/app:/usr/local/cuda/lib64

RUN curl -fsSL -o /tmp/llama.tar.gz \
      "https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_VER}/llama-${LLAMA_VER}-bin-ubuntu-cuda-12.8-x64.tar.gz" \
 && echo "${LLAMA_SHA256}  /tmp/llama.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/llama.tar.gz --strip-components=1 -C /app \
 && rm -f /tmp/llama.tar.gz \
 && curl -fsSL \
      "https://github.com/mostlygeek/llama-swap/releases/download/v${LS_VER}/llama-swap_${LS_VER}_linux_${TARGETARCH}.tar.gz" \
      | tar -xz -C /app \
 && if [ "${TARGETARCH}" = "amd64" ]; then echo "${LS_SHA256}  /app/llama-swap" | sha256sum -c -; fi

ENTRYPOINT ["/app/llama-swap", "-config", "/app/config.yaml", "--listen", ":11436"]
