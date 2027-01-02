# syntax=docker/dockerfile:1.7
# =============================================================================
# TryVibe — 100% Self-Hosted Offline GPU Virtual Try-On Worker (:4019)
# Build context: repository root (.)
# Engine: CatVTON + TryVibe LoRA + SegFormer ONNX + Depth-Anything-v2 2.5D Reel
# Runtime: PyTorch 2.5.1 + CUDA 12.4 + cuDNN 9 + FastAPI + Uvicorn (1 worker)
# =============================================================================

FROM pytorch/pytorch:2.5.1-cuda12.4-cudnn9-runtime AS runner

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    HF_HUB_OFFLINE=1 \
    TRANSFORMERS_OFFLINE=1 \
    DIFFUSERS_OFFLINE=1 \
    LOCAL_VTON_OFFLINE_ONLY=true \
    LOCAL_VTON_WORKER_HOST=0.0.0.0 \
    LOCAL_VTON_WORKER_PORT=4019 \
    LOCAL_VTON_MODELS_DIR=/app/.project-data/ai-models \
    TRYON_TMP_DIR=/app/.project-data/tmp \
    HF_HOME=/app/.project-data/ai-models/huggingface \
    HUGGINGFACE_HUB_CACHE=/app/.project-data/ai-models/huggingface/hub \
    TORCH_HOME=/app/.project-data/ai-models/torch \
    XDG_CACHE_HOME=/app/.project-data/ai-models/cache \
    PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True

# Install minimal runtime libraries required by OpenCV headless, Pillow WebP, and healthchecks
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      libgl1 \
      libglib2.0-0 \
      libgomp1 \
      libsm6 \
      libxext6 \
      libxrender1 \
    && rm -rf /var/lib/apt/lists/*

# Keep repo-relative nesting `/app/services/ai-tryon-worker` so
# `Path(__file__).resolve().parents[3]` in `app/config.py` resolves cleanly to `/app`
# and default model/tmp dirs map to `/app/.project-data/{ai-models,tmp}`.
WORKDIR /app/services/ai-tryon-worker

COPY services/ai-tryon-worker/pyproject.toml ./pyproject.toml
COPY services/ai-tryon-worker/app ./app

# Preserve preinstalled PyTorch CUDA 12.4 wheels while installing service + [cuda] deps
RUN pip install --no-cache-dir --extra-index-url https://download.pytorch.org/whl/cu124 ".[cuda]"

# Create non-root `atelier` user and pre-create isolated model/temp directories
RUN groupadd -g 1001 -r atelier \
    && useradd -r -u 1001 -g atelier -d /app -s /sbin/nologin atelier \
    && mkdir -p \
      /app/.project-data/tmp \
      /app/.project-data/ai-models/huggingface/hub \
      /app/.project-data/ai-models/torch \
      /app/.project-data/ai-models/cache \
    && chown -R atelier:atelier /app

USER atelier

EXPOSE 4019

HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=4 \
  CMD curl -fsS http://127.0.0.1:4019/health || exit 1

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "4019", "--workers", "1"]
