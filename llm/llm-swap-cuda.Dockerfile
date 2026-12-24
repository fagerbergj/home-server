# Media-box llama-swap on the RTX 3090 (CUDA): serves Clef-2 on the 3090 and
# NeMo-Speech.cpp (Nemotron 3.5 ASR 0.6B + Nemotron-3-Diarization) on CPU with
# zero GPU swapping, peering to jaison's llama-swap for everything else (llm-swap-media.yaml).
# Pinned: clef-2 needs llama.cpp >= b13304 (PR #34533); using official Ubuntu CUDA 12.8 release tarball.
FROM nvidia/cuda:12.8.1-runtime-ubuntu24.04

ARG TARGETARCH=amd64
ARG LLAMA_VER=b13681
ARG LLAMA_SHA256=1ba2852245ae961174b8ba04551446062ed22659da6a158b509431746ff86c0c
ARG LS_VER=286
ARG LS_SHA256=7e6e3f4df571252a02d02fbf00401a2ec2841160f8d0ad348afd70b1b5bdf623
ARG NEMO_SPEECH_VER=0.3.1
ARG NEMO_SPEECH_SHA256=3613e32436ed8a760b6faafdb70121c53fe2a39341df33182fd946685d712e68
ARG NEMO_ITN_SHA256=880c9365d1d52c17450bd930950b0e58eca294421b7be62eb71666fb21b8997f

RUN apt-get update \
 && apt-get install -y --no-install-recommends bzip2 ca-certificates curl libgomp1 \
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

# NeMo-Speech.cpp (CPU build) in its own prefix so its bundled ggml/llama shared
# libs never collide with llama.cpp in /app, plus Sparrowhawk ITN grammars.
RUN mkdir -p /opt/nemo-speech /opt/nemo-speech/share/itn \
 && curl -fsSL -o /tmp/nemo-speech.tar.gz \
      "https://github.com/NVIDIA/NeMo-Speech.cpp/releases/download/v${NEMO_SPEECH_VER}/nemo-speech-${NEMO_SPEECH_VER}-linux-x86_64-cpu.tar.gz" \
 && echo "${NEMO_SPEECH_SHA256}  /tmp/nemo-speech.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/nemo-speech.tar.gz --strip-components=1 -C /opt/nemo-speech \
 && rm -f /tmp/nemo-speech.tar.gz \
 && curl -fsSL -o /tmp/itn_configs.tar.bz2 \
      "https://github.com/NVIDIA/NeMo-Speech.cpp/releases/download/v${NEMO_SPEECH_VER}/itn_configs.tar.bz2" \
 && echo "${NEMO_ITN_SHA256}  /tmp/itn_configs.tar.bz2" | sha256sum -c - \
 && tar -xjf /tmp/itn_configs.tar.bz2 --strip-components=1 -C /opt/nemo-speech/share/itn \
 && rm -f /tmp/itn_configs.tar.bz2

ENTRYPOINT ["/app/llama-swap", "-config", "/app/config.yaml", "--listen", ":11436"]
