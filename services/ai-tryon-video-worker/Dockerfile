# syntax=docker/dockerfile:1.7
# =============================================================================
# TryVibe Stage 2B — 100% Self-Hosted 24GB+ GPU Real-Time Video VTON Worker
# Target Hardware: NVIDIA RTX 4090 (24GB) / A100 / L4 (RunPod, Vast.ai, LAN)
# Runtime: CUDA 12.4 + PyTorch + aiortc + diffusers + PyAV + uvicorn (Port 4029)
# =============================================================================
FROM nvidia/cuda:12.4.1-cudnn-runtime-ubuntu22.04

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    HF_HOME=/models/huggingface \
    TORCH_HOME=/models/torch \
    VIDEO_VTON_MODELS_DIR=/models \
    VIDEO_VTON_TMP_DIR=/tmp/tryvibe-video-worker \
    VIDEO_VTON_WORKER_HOST=0.0.0.0 \
    VIDEO_VTON_WORKER_PORT=4029 \
    TRYON_STREAM_MAX_SECONDS=40 \
    VIDEO_VTON_MIN_VRAM_GB=20.0 \
    VIDEO_VTON_LIVE_ENGINE_MODE=stream_vton_trt \
    VIDEO_VTON_TARGET_FPS=20 \
    VIDEO_VTON_RESOLUTION=720 \
    PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True

# Install Python 3.11 + FFmpeg/libav & WebRTC media system libraries
RUN apt-get update && apt-get install -y --no-install-recommends \
        software-properties-common \
        ca-certificates \
        curl \
        pkg-config \
        ffmpeg \
        libavformat-dev \
        libavcodec-dev \
        libavdevice-dev \
        libavutil-dev \
        libswscale-dev \
        libswresample-dev \
        libavfilter-dev \
        libopus-dev \
        libvpx-dev \
        libsrtp2-dev \
        libglib2.0-0 \
        libgl1 \
    && add-apt-repository -y ppa:deadsnakes/ppa \
    && apt-get update \
    && apt-get install -y --no-install-recommends \
        python3.11 \
        python3.11-venv \
        python3.11-dev \
    && rm -rf /var/lib/apt/lists/*

# Create isolated virtualenv for CUDA 12.4 + PyTorch + WebRTC + Diffusers
RUN python3.11 -m venv /opt/venv
ENV PATH="/opt/venv/bin:${PATH}"

WORKDIR /app
COPY pyproject.toml ./

# Install PyTorch CUDA 12.4 wheels first, then service + [cuda] runtime dependencies
RUN pip install --upgrade pip setuptools wheel \
    && pip install --index-url https://download.pytorch.org/whl/cu124 \
        "torch>=2.4.0" "torchvision>=0.19.0" \
    && pip install ".[cuda]"

COPY app ./app

# Create non-root user & isolated directories (zero user frames written to disk)
RUN groupadd --gid 10001 tryvibe \
    && useradd --uid 10001 --gid tryvibe --shell /usr/sbin/nologin --create-home tryvibe \
    && mkdir -p /models /tmp/tryvibe-video-worker \
    && chown -R tryvibe:tryvibe /app /models /tmp/tryvibe-video-worker

USER tryvibe

EXPOSE 4029/tcp

HEALTHCHECK --interval=15s --timeout=5s --start-period=25s --retries=4 \
    CMD curl -fsS http://127.0.0.1:4029/health || exit 1

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "4029", "--workers", "1", "--no-access-log"]
