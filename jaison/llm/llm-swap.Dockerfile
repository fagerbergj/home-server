# jaison's router: llama-swap alone, driving the per-model runtimes as sibling containers over the Docker socket (llama.cpp Vulkan/ROCm, the MTP fork, vLLM). One instance owns both cards, so groups can swap the 27B against Flash-Next.
FROM docker:cli

ARG TARGETARCH=amd64
ARG LS_VER=279
ARG LS_SHA256=b2e8afcd2be009553df4b152d44ea0bde40685ad83ca1693e3065f08f9d37f22

RUN apk add --no-cache bash curl python3

WORKDIR /app
RUN curl -fsSL \
    "https://github.com/mostlygeek/llama-swap/releases/download/v${LS_VER}/llama-swap_${LS_VER}_linux_${TARGETARCH}.tar.gz" \
    | tar -xz -C /app \
 && if [ "${TARGETARCH}" = "amd64" ]; then echo "${LS_SHA256}  /app/llama-swap" | sha256sum -c -; fi

# Router restarts orphan the fixed-name runtime containers; sweep them first.
COPY entrypoint.sh /app/entrypoint.sh
ENTRYPOINT ["/app/entrypoint.sh"]
