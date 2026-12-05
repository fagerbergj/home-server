.PHONY: up down images strata-image hy4-image mtp-image glm-image inkling-image qwen4-image qwen4-vllm-image

CONTAINERS := qwen38-27b-vllm flash-next glm deepseek hy4 qwen4 qwen4-0 qwen4-1 embed mimo omni muse inkling

up: images
	docker compose up -d --build --force-recreate llm-swap

down:
	docker compose stop llm-swap
	-docker stop -t 120 $(CONTAINERS) 2>/dev/null

images: strata-image
	docker pull ghcr.io/ggml-org/llama.cpp:server-b12973
	docker pull docker.io/stilldeadcode/radiance:2.5.0
	docker pull docker.io/stilldeadcode/vllm-radiance:0.9.3

strata-image:
	docker build -f strata.Dockerfile -t strata-server:0.2.28 .

# llama.cpp + a model's patch series (upstream/patched.Dockerfile); ccache shares ggml-hip between them.
# Opt-in targets for cold-storage / fallback models; dry-run patches before bumping base commits.
MTP_COMMIT ?= cd959bae99ff4bed22bef2604f45241c09bbb8c8
MTP_BASE ?= b12110
# Stock master at the Inkling 2 Mini merge (29b52d39, PR 32694); inkling2 + its mtmd vision.
INKLING_COMMIT ?= 29b52d398b294509746ec0a3f28948a3107c0213
# Mainline after PR #32960 (hy_v4_flash DSA iSWA) + PR #33063 (HIP indexed FA), pre-#28898 (.scale).
HY4_COMMIT ?= 2a335259caa98ff30013907efdf1beba484db119
# Mainline b12973 (after PR #33626 Qwen4 MoE + QSA + MTP).
QWEN4_COMMIT ?= 59b716523f1ba73be12a9f0f51eb4c072b7fa523
QWEN4_BASE ?= b12973
# The llama.patches label records each patch's sha256 prefix, so `docker inspect` shows what an image carries.
patch_sha = $(shell cd $(1) && for p in $$(ls *.patch | head -n $(or $(2),99)); do printf '%s=%s,' "$${p%%-*}" "$$(sha256sum $$p | cut -c1-12)"; done)
qwen4-image:
	docker build -f upstream/patched.Dockerfile --build-arg LLAMA_COMMIT=$(QWEN4_COMMIT) --build-arg LLAMA_VERSION=$(QWEN4_BASE) --build-arg PATCHES=qwen4/patches --build-arg NPATCH=0 --build-arg PATCH_SHA=none -t llama-qwen4:$(QWEN4_BASE) .
qwen4-vllm-image:
	docker build -f qwen4/vllm.Dockerfile -t vllm-qwen4:gfx1201 .
hy4-image:
	docker build -f upstream/patched.Dockerfile --build-arg LLAMA_COMMIT=$(HY4_COMMIT) --build-arg LLAMA_VERSION=2a335259 --build-arg PATCHES=hy4/patches --build-arg NPATCH=99 --build-arg PATCH_SHA=$(call patch_sha,hy4/patches) -t llama-hy4:2a335259-p3 .
mtp-image:
	docker build -f upstream/patched.Dockerfile --build-arg LLAMA_COMMIT=$(MTP_COMMIT) --build-arg LLAMA_VERSION=$(MTP_BASE) --build-arg PATCHES=mtp4/patches --build-arg NPATCH=1 --build-arg PATCH_SHA=$(call patch_sha,mtp4/patches,1) -t llama-mtp4:$(MTP_BASE)-port .

inkling-image:
	docker build -f upstream/patched.Dockerfile --build-arg LLAMA_COMMIT=$(INKLING_COMMIT) --build-arg LLAMA_VERSION=29b52d39 --build-arg PATCHES=inkling/patches --build-arg NPATCH=0 --build-arg PATCH_SHA=none -t llama-inkling:29b52d39 .

glm-image:
	docker build -f upstream/patched.Dockerfile --build-arg LLAMA_VERSION=b11580 --build-arg PATCHES=glm/patches --build-arg PATCH_SHA=$(call patch_sha,glm/patches) -t llama-glm:b11580-p1 .
