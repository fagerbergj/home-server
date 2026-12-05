# Builds vllm-qwen4:gfx1201 on top of the official day-0 MI355X ROCm image:
# 1. Recompiles vLLM's C++ extensions (_C, _C_stable_libtorch, _moe_C_stable_libtorch, _rocm_C)
#    from the image's public base commit (5aea30579) targeting RDNA4 gfx1201 (Radeon AI PRO R9700).
# 2. Applies 01-shared-ple-mmap.patch so co-located 2x TP=2 DP replicas share a single 20 GiB
#    tmpfs-backed FP8 PLE table via MAP_SHARED + hipHostRegister instead of duplicating 80 GiB RAM.
# 3. Adds an R9700-tuned E=256,N=256 fp8_w8a8 fused-MoE Triton config (block_shape=[128,128]).
ARG BASE_IMAGE=vllm/vllm-openai-rocm:qwen4
ARG VLLM_BASE_COMMIT=5aea30579ad672c3c35be43112b7a1f7b293a09e
ARG MAX_JOBS=32

FROM ${BASE_IMAGE} AS builder
ARG VLLM_BASE_COMMIT
ARG MAX_JOBS
ENV PYTORCH_ROCM_ARCH=gfx1201 \
    GPU_ARCHS=gfx1201 \
    VLLM_TARGET_DEVICE=rocm \
    MAX_JOBS=${MAX_JOBS}
RUN set -eu \
    && mkdir -p /tmp/vllm-src \
    && git -C /tmp/vllm-src init -q \
    && git -C /tmp/vllm-src remote add origin https://github.com/vllm-project/vllm.git \
    && git -C /tmp/vllm-src fetch --depth 1 origin "${VLLM_BASE_COMMIT}" \
    && git -C /tmp/vllm-src checkout -q FETCH_HEAD \
    && export ROCM_HOME=/usr/local/lib/python3.14/dist-packages/_rocm_sdk_devel \
    && export HIP_PATH="$ROCM_HOME" \
    && export PATH="$ROCM_HOME/bin:$PATH" \
    && cd /tmp/vllm-src \
    && python3 setup.py build_ext --inplace \
    && mkdir -p /out \
    && cp -v vllm/_C.abi3.so vllm/_C_stable_libtorch.abi3.so vllm/_moe_C_stable_libtorch.abi3.so vllm/_rocm_C.abi3.so /out/

FROM ${BASE_IMAGE}
COPY --from=builder /out/*.so /usr/local/lib/python3.14/dist-packages/vllm/
COPY qwen4/vllm-patches/01-shared-ple-mmap.patch /tmp/01-shared-ple-mmap.patch
RUN set -eu \
    && cd /usr/local/lib/python3.14/dist-packages/vllm/models/qwen4_exp/common \
    && patch -p0 --no-backup-if-mismatch -i /tmp/01-shared-ple-mmap.patch ngram_embedding.py \
    && python3 -m py_compile ngram_embedding.py \
    && rm -f /tmp/01-shared-ple-mmap.patch
COPY qwen4/moe-configs/ /usr/local/lib/python3.14/dist-packages/vllm/model_executor/layers/fused_moe/configs/
