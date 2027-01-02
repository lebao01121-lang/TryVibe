"""
TryVibe Option 2B — 1-Command Serverless Cloud GPU Video VTON Worker on Modal
=============================================================================
Deploys `services/ai-tryon-video-worker` (`:4029` FastAPI contract) onto Modal's
**$30/month Free Starter** tier with **60-second idle auto-sleep to $0.00/hr**!

Includes Anywear-Grade Real-Time Upgrades:
  - Dual-GPU Round-Robin Worker Pool (`cuda:0` + `cuda:1` when `gpu_count >= 2`, graceful 1-GPU on L40S/L4/A100).
  - `mattmdjaga/segformer_b2_clothes` Dynamic Body Tracking + Foreground Hand & Phone Occlusion Guard.
  - 4-Step `latent-consistency/lcm-lora-sdv1-5` (`LCMScheduler`, `cfg=1.3`) + Motion-Adaptive Temporal EMA Anti-Flicker.
  - Rich `GET /health` telemetry (`gpuCount`, `dualGpuActive`, `occlusionMaskReady`, `lcmLoraLoaded`).

Quick Start (3 Commands on Your Laptop):
  1. Authenticate Modal CLI (no GPU needed locally):
       pip install modal
       modal setup

  2. Create a Modal Secret holding your shared Zero-Trust worker token:
       modal secret create tryvibe-video-worker-secret REMOTE_STREAM_VTON_SECRET=<32-byte-hex-secret>

  3. Deploy in 1 command (auto-sleeps to $0 after 60s idle!):
       modal deploy ml/vton-video/modal_deploy.py

  Then 1-Click Copy & Paste the printed `.env` block directly into TryVibe Admin Portal
  (`http://localhost:3001` -> `AI Ops & Health`) WITHOUT restarting `./run` (or save to `.env`):
       TRYON_LIVE_VIDEO_PROVIDER=remote_gpu
       REMOTE_STREAM_VTON_URL=https://<workspace>--tryvibe-live-video-vton-worker-serve.modal.run
       REMOTE_STREAM_VTON_SECRET=<same-secret-as-step-2>
       TRYON_STREAM_MAX_SECONDS=40

Security & Privacy Guarantees:
  - Constant-time `X-TryOn-Worker-Secret` (`hmac.compare_digest`) on all non-health endpoints.
  - Hard 40s (`TRYON_STREAM_MAX_SECONDS = 40`) server-side stream circuit breaker.
  - Zero-PII RAM-only frame processing (`POST /v1/video-vton/stream/{session_id}/frame`,
    `POST /v1/video-vton/stream/offer`, `/hot-swap`, `/motion-clip`) — 0 user frames written to disk.
"""

from __future__ import annotations

import inspect
import json
import os
import sys
from pathlib import Path
from typing import Any

import modal

REPO_ROOT = Path(__file__).resolve().parents[2]
VIDEO_WORKER_APP_DIR = REPO_ROOT / "services" / "ai-tryon-video-worker" / "app"

APP_NAME = "tryvibe-live-video-vton-worker"
VOLUME_NAME = "tryvibe-video-vton-models"
SECRET_NAME = "tryvibe-video-worker-secret"
MODELS_MOUNT_DIR = "/models"

# Default L40S (48 GB FP16 beast, pennies per minute, covered by Modal's $30/mo Free Starter).
# Override via `TRYVIBE_MODAL_GPU=L4`, `TRYVIBE_MODAL_GPU=T4:2`, or `TRYVIBE_MODAL_GPU=A100` if desired.
MODAL_GPU = os.environ.get("TRYVIBE_MODAL_GPU", "L40S")
IDLE_AUTO_SLEEP_SECONDS = 60


def _build_modal_image() -> modal.Image:
    base_img = (
        modal.Image.debian_slim(python_version="3.11")
        .apt_install(
            "ffmpeg",
            "pkg-config",
            "libavformat-dev",
            "libavcodec-dev",
            "libavdevice-dev",
            "libavutil-dev",
            "libswscale-dev",
            "libswresample-dev",
            "libavfilter-dev",
            "libopus-dev",
            "libvpx-dev",
            "libsrtp2-dev",
            "libglib2.0-0",
            "libgl1",
        )
        .pip_install(
            "torch>=2.4.0",
            "torchvision>=0.19.0",
            "fastapi[standard]>=0.115.0",
            "uvicorn[standard]>=0.32.0",
            "pydantic-settings>=2.6.0",
            "diffusers>=0.31.0",
            "transformers>=4.46.0",
            "accelerate>=0.34.0",
            "peft>=0.13.0",
            "safetensors>=0.4.5",
            "huggingface_hub>=0.26.0",
            "aiortc>=1.9.0",
            "av>=13.0.0",
            "pillow>=10.4.0",
            "numpy>=1.26.0",
            "opencv-python-headless>=4.10.0",
            "httpx>=0.27.0",
        )
        .env(
            {
                "PYTHONUNBUFFERED": "1",
                "PYTHONDONTWRITEBYTECODE": "1",
                "VIDEO_VTON_MODELS_DIR": MODELS_MOUNT_DIR,
                "VIDEO_VTON_TMP_DIR": "/tmp/tryvibe-video-worker",
                "VIDEO_VTON_MIN_VRAM_GB": "15.0",
                "VIDEO_VTON_LIVE_ENGINE_MODE": "catvton_taesd",
                "TRYON_STREAM_MAX_SECONDS": "40",
                "PYTORCH_CUDA_ALLOC_CONF": "expandable_segments:True",
            }
        )
    )
    if hasattr(base_img, "add_local_dir"):
        return base_img.add_local_dir(
            str(VIDEO_WORKER_APP_DIR),
            remote_path="/root/video_worker/app",
        )
    return base_img


app = modal.App(APP_NAME)
image = _build_modal_image()
models_volume = modal.Volume.from_name(VOLUME_NAME, create_if_missing=True)


def _ensure_open_source_weights_cached(models_root: Path) -> dict[str, str]:
    """
    Download open-source `zhengchong/CatVTON` + `madebyollin/taesd` TinyVAE +
    `booksforcharlie/stable-diffusion-inpainting` UNet/scheduler +
    `mattmdjaga/segformer_b2_clothes` Dynamic Body/Occlusion Parser +
    `latent-consistency/lcm-lora-sdv1-5` 4-Step LCM-LoRA into the persistent
    Modal Volume once; subsequent warm/cold starts reuse `/models` instantaneously!
    """
    from huggingface_hub import snapshot_download

    catvton_dir = models_root / "catvton"
    taesd_dir = models_root / "taesd"
    sd15_dir = models_root / "sd15-inpainting"
    segformer_dir = models_root / "segformer-b2"
    lcm_lora_dir = models_root / "lcm-lora"
    trt_dir = models_root / "stream-vton-trt"

    if not any(catvton_dir.rglob("*.safetensors")):
        snapshot_download(
            repo_id="zhengchong/CatVTON",
            allow_patterns=["mix-48k-1024/attention/*"],
            local_dir=str(catvton_dir),
        )

    if not (taesd_dir / "diffusion_pytorch_model.safetensors").is_file():
        snapshot_download(
            repo_id="madebyollin/taesd",
            allow_patterns=["config.json", "*.safetensors"],
            local_dir=str(taesd_dir),
        )

    if not (sd15_dir / "unet" / "config.json").is_file():
        snapshot_download(
            repo_id="booksforcharlie/stable-diffusion-inpainting",
            allow_patterns=["model_index.json", "unet/*", "scheduler/*"],
            local_dir=str(sd15_dir),
        )

    if not any(segformer_dir.rglob("*.safetensors")) and not (segformer_dir / "pytorch_model.bin").is_file():
        snapshot_download(
            repo_id="mattmdjaga/segformer_b2_clothes",
            allow_patterns=["config.json", "preprocessor_config.json", "*.safetensors", "pytorch_model.bin"],
            local_dir=str(segformer_dir),
        )

    if not any(lcm_lora_dir.rglob("*.safetensors")):
        snapshot_download(
            repo_id="latent-consistency/lcm-lora-sdv1-5",
            allow_patterns=["pytorch_lora_weights.safetensors", "*.safetensors"],
            local_dir=str(lcm_lora_dir),
        )

    trt_dir.mkdir(parents=True, exist_ok=True)
    cfg_path = trt_dir / "stream_vton_config.json"
    cfg_path.write_text(
        json.dumps(
            {
                "backend": "catvton_taesd_fp16",
                "catvtonDir": str(catvton_dir),
                "taesdDir": str(taesd_dir),
                "sd15InpaintDir": str(sd15_dir),
                "segformerB2Dir": str(segformer_dir),
                "lcmLoraDir": str(lcm_lora_dir),
                "maxStreamSeconds": 40,
            },
            indent=2,
        ),
        encoding="utf-8",
    )

    return {
        "catvton": str(catvton_dir),
        "taesd": str(taesd_dir),
        "sd15_inpainting": str(sd15_dir),
        "segformer_b2": str(segformer_dir),
        "lcm_lora": str(lcm_lora_dir),
    }


def _modal_function_kwargs() -> dict[str, Any]:
    """Build Modal decorator kwargs supporting `scaledown_window=60` across SDK versions."""
    fn_params = inspect.signature(app.function).parameters
    kwargs: dict[str, Any] = {
        "image": image,
        "gpu": MODAL_GPU,
        "volumes": {MODELS_MOUNT_DIR: models_volume},
        "secrets": [modal.Secret.from_name(SECRET_NAME)],
        "timeout": 600,
    }
    if "scaledown_window" in fn_params:
        kwargs["scaledown_window"] = IDLE_AUTO_SLEEP_SECONDS
    elif "container_idle_timeout" in fn_params:
        kwargs["container_idle_timeout"] = IDLE_AUTO_SLEEP_SECONDS
    return kwargs


@app.function(
    image=image,
    volumes={MODELS_MOUNT_DIR: models_volume},
    timeout=900,
)
def warm_video_vton_weights() -> dict[str, str]:
    """One-off weight pre-warmer into the persistent Modal Volume (CPU-only, $0 GPU cost)."""
    paths = _ensure_open_source_weights_cached(Path(MODELS_MOUNT_DIR))
    models_volume.commit()
    return paths


@app.function(**_modal_function_kwargs())
@modal.asgi_app()
def serve() -> Any:
    """
    Serverless ASGI entrypoint exposing TryVibe Video VTON Worker routes:
      - `GET    /health` (with `gpuCount`, `dualGpuActive`, `occlusionMaskReady`, `lcmLoraLoaded`)
      - `POST   /v1/video-vton/stream/offer`
      - `POST   /v1/video-vton/stream/{session_id}/frame`
      - `POST   /v1/video-vton/stream/{session_id}/hot-swap`
      - `DELETE /v1/video-vton/stream/{session_id}`
      - `POST   /v1/video-vton/motion-clip`
    Auto-sleeps to 0 containers ($0.00/hr) after 60s of inactivity!
    """
    models_path = Path(MODELS_MOUNT_DIR)
    need_commit = (
        not (models_path / "taesd" / "diffusion_pytorch_model.safetensors").is_file()
        or not any((models_path / "lcm-lora").rglob("*.safetensors"))
        or not any((models_path / "segformer-b2").glob("config.json"))
    )
    _ensure_open_source_weights_cached(models_path)
    if need_commit:
        models_volume.commit()

    worker_root = "/root/video_worker"
    if worker_root not in sys.path:
        sys.path.insert(0, worker_root)

    from app.config import get_video_worker_settings  # type: ignore[import-not-found]
    from app.main import create_video_worker_app  # type: ignore[import-not-found]

    os.environ.setdefault("APP_ENV", "production")
    get_video_worker_settings.cache_clear()
    settings = get_video_worker_settings()
    return create_video_worker_app(settings=settings)


@app.local_entrypoint()
def main() -> None:
    """Pre-warm weights on Modal Volume and print exact `.env` configuration lines."""
    print("[1/2] Pre-warming CatVTON + TAESD + SegFormer-B2 + LCM-LoRA weights inside Modal Volume (CPU-only)...")
    cached = warm_video_vton_weights.remote()
    print("      Cached weights:", json.dumps(cached, indent=2))
    print("\n[2/2] Deploy persistent auto-sleeping HTTPS endpoint with:")
    print("      modal deploy ml/vton-video/modal_deploy.py\n")
    print("1-Click Copy & Paste this `.env` block directly into Admin Portal (:3001 -> AI Ops & Health)")
    print("WITHOUT restarting `./run` (or save into your root `.env`):")
    print("  TRYON_LIVE_VIDEO_PROVIDER=remote_gpu")
    print("  REMOTE_STREAM_VTON_URL=https://<your-modal-workspace>--tryvibe-live-video-vton-worker-serve.modal.run")
    print("  REMOTE_STREAM_VTON_SECRET=<your-secret-from-tryvibe-video-worker-secret>")
    print("  TRYON_STREAM_MAX_SECONDS=40")
