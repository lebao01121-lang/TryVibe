from __future__ import annotations

import ctypes
import logging
import os
import sys
import tempfile
from functools import lru_cache
from pathlib import Path

from pydantic import AliasChoices, Field
from pydantic_settings import BaseSettings, SettingsConfigDict

logger = logging.getLogger("atelier.ai_tryon_worker.config")

DEFAULT_DEV_WORKER_SECRET = "tryvibe-local-vton-secret-dev"

REPO_ROOT = Path(__file__).resolve().parents[3]
ROOT_ENV_PATH = REPO_ROOT / ".env"

DEFAULT_WORKER_TMP_DIR = REPO_ROOT / ".project-data" / "tmp"
DEFAULT_LOCAL_VTON_MODELS_DIR = REPO_ROOT / ".project-data" / "ai-models"
DEFAULT_LOCAL_VTON_LORA_PATH = (
    DEFAULT_LOCAL_VTON_MODELS_DIR
    / "tryvibe-vton-lora"
    / "tryvibe_catvton_lora.safetensors"
)
DEFAULT_LOCAL_VTON_SEGFORMER_ONNX = (
    DEFAULT_LOCAL_VTON_MODELS_DIR
    / "segformer-clothes"
    / "segformer_b2_clothes.onnx"
)
DEFAULT_LOCAL_VTON_UPSCALER_ONNX = (
    DEFAULT_LOCAL_VTON_MODELS_DIR / "upscaler" / "span_2x.onnx"
)
DEFAULT_LOCAL_VTON_DEPTH_ONNX = (
    DEFAULT_LOCAL_VTON_MODELS_DIR
    / "depth-anything-v2"
    / "depth_anything_v2_vits.onnx"
)


def _disable_windows_ecoqos_throttling() -> None:
    """
    Disable Windows 11 EcoQoS (Efficiency Mode) power throttling on hybrid Intel CPUs
    so local worker threads stay on full-speed P-cores instead of E-core demotion.
    """
    if sys.platform != "win32":
        return
    try:
        class _PowerThrottlingState(ctypes.Structure):
            _fields_ = [
                ("Version", ctypes.c_ulong),
                ("ControlMask", ctypes.c_ulong),
                ("StateMask", ctypes.c_ulong),
            ]

        k32 = ctypes.windll.kernel32
        handle = k32.GetCurrentProcess()
        state = _PowerThrottlingState(1, 1, 0)
        # ProcessPowerThrottling = 4; ControlMask=1 (EXECUTION_SPEED), StateMask=0 (disable throttling)
        k32.SetProcessInformation(handle, 4, ctypes.byref(state), ctypes.sizeof(state))
        prio = int(k32.GetPriorityClass(handle))
        if prio in (0x00004000, 0x00000040):  # BELOW_NORMAL_PRIORITY_CLASS | IDLE_PRIORITY_CLASS
            k32.SetPriorityClass(handle, 0x00000020)  # NORMAL_PRIORITY_CLASS
    except Exception:
        pass


def configure_safe_cuda_alloc_conf(*, platform: str | None = None) -> str | None:
    """
    Configure `PYTORCH_CUDA_ALLOC_CONF` safely BEFORE `torch` is imported.

    On Windows (`win32`), `expandable_segments:True` is unsupported and
    `max_split_size_mb:64` forces PyTorch's caching allocator to call `cudaMalloc(+256 MB)`
    on EVERY CatVTON denoising step (~9.76 GB reserved / 6.35 GB WDDM Shared Memory spill
    on 4 GB RTX 3050 Ti). Always strip those unsafe tokens on Windows (leaving the env var
    unset when empty). On non-Windows Linux/CUDA, apply a safe default when unset.
    """
    resolved_platform = platform if platform is not None else sys.platform
    raw_conf = os.environ.get("PYTORCH_CUDA_ALLOC_CONF")

    if resolved_platform == "darwin":
        os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")
        return (raw_conf.strip() or None) if raw_conf is not None else None

    if resolved_platform == "win32":
        if raw_conf is None:
            return None
        tokens = [tok.strip() for tok in raw_conf.split(",") if tok.strip()]
        kept_tokens: list[str] = []
        removed_tokens: list[str] = []
        for tok in tokens:
            key = tok.split(":", 1)[0].strip().lower()
            if key in ("expandable_segments", "max_split_size_mb"):
                removed_tokens.append(tok)
            else:
                kept_tokens.append(tok)
        if removed_tokens:
            if kept_tokens:
                cleaned = ",".join(kept_tokens)
                os.environ["PYTORCH_CUDA_ALLOC_CONF"] = cleaned
                logger.info(
                    "Sanitized PYTORCH_CUDA_ALLOC_CONF on win32 (removed %s; kept '%s') "
                    "to prevent +256 MB/step WDDM CUDA allocator leak.",
                    removed_tokens,
                    cleaned,
                )
                return cleaned
            os.environ.pop("PYTORCH_CUDA_ALLOC_CONF", None)
            logger.info(
                "Removed unsafe PYTORCH_CUDA_ALLOC_CONF tokens %s on win32 (leaving unset) "
                "to prevent +256 MB/step WDDM CUDA allocator leak.",
                removed_tokens,
            )
            return None
        return raw_conf.strip() or None

    if not raw_conf or not raw_conf.strip():
        safe_linux_conf = "expandable_segments:True"
        os.environ["PYTORCH_CUDA_ALLOC_CONF"] = safe_linux_conf
        return safe_linux_conf
    return raw_conf


def bootstrap_worker_d_drive_env(
    *,
    models_dir: str | Path | None = None,
    tmp_dir: str | Path | None = None,
    offline_only: bool = True,
) -> tuple[Path, Path]:
    """
    Strictly isolate ALL worker temp files and HuggingFace/PyTorch/ONNX caches
    inside `<repo>/.project-data/` on D: drive. NEVER spill onto C: drive.
    Enforces offline-only mode (`HF_HUB_OFFLINE=1`, `TRANSFORMERS_OFFLINE=1`)
    so the self-hosted GPU worker NEVER dials any external 3rd-party endpoint.
    """
    resolved_tmp = Path(
        tmp_dir or os.environ.get("TRYON_TMP_DIR") or DEFAULT_WORKER_TMP_DIR
    ).resolve()
    resolved_models = Path(
        models_dir
        or os.environ.get("LOCAL_VTON_MODELS_DIR")
        or DEFAULT_LOCAL_VTON_MODELS_DIR
    ).resolve()

    hf_dir = resolved_models / "huggingface"
    torch_dir = resolved_models / "torch"
    cache_dir = resolved_models / "cache"

    for directory in (resolved_tmp, resolved_models, hf_dir, torch_dir, cache_dir):
        directory.mkdir(parents=True, exist_ok=True)

    tmp_str = str(resolved_tmp)
    os.environ["TMP"] = tmp_str
    os.environ["TEMP"] = tmp_str
    os.environ["TMPDIR"] = tmp_str
    os.environ["HF_HOME"] = str(hf_dir)
    os.environ["HUGGINGFACE_HUB_CACHE"] = str(hf_dir / "hub")
    os.environ["TORCH_HOME"] = str(torch_dir)
    os.environ["XDG_CACHE_HOME"] = str(cache_dir)
    configure_safe_cuda_alloc_conf()
    if offline_only:
        os.environ["HF_HUB_OFFLINE"] = "1"
        os.environ["TRANSFORMERS_OFFLINE"] = "1"
        os.environ["DIFFUSERS_OFFLINE"] = "1"

    tempfile.tempdir = tmp_str
    _disable_windows_ecoqos_throttling()
    return resolved_tmp, resolved_models


# Immediately isolate temp/cache env vars on D: drive at module import time
bootstrap_worker_d_drive_env()


class WorkerSettings(BaseSettings):
    """Runtime configuration for TryVibe Self-Hosted Offline 4GB VRAM GPU Worker."""

    model_config = SettingsConfigDict(
        env_file=str(ROOT_ENV_PATH),
        env_file_encoding="utf-8",
        extra="ignore",
        case_sensitive=False,
    )

    service_name: str = "ai-tryon-worker"
    service_version: str = "1.0.0"
    app_env: str = Field(
        default="development",
        validation_alias=AliasChoices("APP_ENV", "NODE_ENV"),
    )

    local_vton_worker_host: str = Field(
        default="127.0.0.1",
        validation_alias="LOCAL_VTON_WORKER_HOST",
    )
    local_vton_worker_port: int = Field(
        default=4019,
        validation_alias="LOCAL_VTON_WORKER_PORT",
        ge=1,
        le=65535,
    )
    local_vton_worker_secret: str = Field(
        default=DEFAULT_DEV_WORKER_SECRET,
        validation_alias="LOCAL_VTON_WORKER_SECRET",
    )
    local_vton_device: str = Field(
        default="auto",
        validation_alias="LOCAL_VTON_DEVICE",
    )
    local_vton_mps_vae_fp32: bool = Field(
        default=True,
        validation_alias="LOCAL_VTON_MPS_VAE_FP32",
    )

    local_vton_models_dir: str = Field(
        default=str(DEFAULT_LOCAL_VTON_MODELS_DIR),
        validation_alias="LOCAL_VTON_MODELS_DIR",
    )
    local_vton_sd15_inpaint_dir: str = Field(
        default="",
        validation_alias="LOCAL_VTON_SD15_INPAINT_DIR",
    )
    local_vton_catvton_dir: str = Field(
        default="",
        validation_alias="LOCAL_VTON_CATVTON_DIR",
    )
    local_vton_lora_path: str = Field(
        default=str(DEFAULT_LOCAL_VTON_LORA_PATH),
        validation_alias="LOCAL_VTON_LORA_PATH",
    )
    local_vton_segformer_onnx: str = Field(
        default=str(DEFAULT_LOCAL_VTON_SEGFORMER_ONNX),
        validation_alias="LOCAL_VTON_SEGFORMER_ONNX",
    )
    local_vton_tmp_dir: str = Field(
        default=str(DEFAULT_WORKER_TMP_DIR),
        validation_alias="TRYON_TMP_DIR",
    )

    # 90s idle -> auto-unload CatVTON so the 4 GB GPU is handed back to the chatbot LLM (qwen3:4b).
    local_vton_idle_unload_seconds: int = Field(
        default=90,
        validation_alias="LOCAL_VTON_IDLE_UNLOAD_SECONDS",
        ge=5,
        le=3600,
    )
    local_vton_infer_width: int = Field(
        default=512,
        validation_alias="LOCAL_VTON_INFER_WIDTH",
        ge=256,
        le=1024,
    )
    local_vton_infer_height: int = Field(
        default=680,
        validation_alias="LOCAL_VTON_INFER_HEIGHT",
        ge=256,
        le=1365,
    )
    local_vton_output_width: int = Field(
        default=768,
        validation_alias="LOCAL_VTON_OUTPUT_WIDTH",
        ge=256,
        le=1536,
    )
    local_vton_output_height: int = Field(
        default=1024,
        validation_alias="LOCAL_VTON_OUTPUT_HEIGHT",
        ge=256,
        le=2048,
    )
    local_vton_steps: int = Field(
        default=20,
        validation_alias="LOCAL_VTON_STEPS",
        ge=4,
        le=80,
    )
    # Optional per-request quality presets (`qualityMode`): "fast" -> 8 steps, "hd" -> 20 steps.
    local_vton_fast_steps: int = Field(
        default=8,
        validation_alias="LOCAL_VTON_FAST_STEPS",
        ge=4,
        le=40,
    )
    local_vton_hd_steps: int = Field(
        default=20,
        validation_alias="LOCAL_VTON_HD_STEPS",
        ge=8,
        le=80,
    )
    local_vton_guidance_scale: float = Field(
        default=3.0,
        validation_alias="LOCAL_VTON_GUIDANCE_SCALE",
        ge=1.0,
        le=12.0,
    )
    local_vton_scheduler: str = Field(
        default="dpmpp_karras",
        validation_alias="LOCAL_VTON_SCHEDULER",
    )
    local_vton_high_detail_latent: bool = Field(
        default=True,
        validation_alias="LOCAL_VTON_HIGH_DETAIL_LATENT",
    )
    local_vton_prewarm_on_startup: bool = Field(
        default=True,
        validation_alias="LOCAL_VTON_PREWARM_ON_STARTUP",
    )
    local_vton_queue_wait_seconds: float = Field(
        default=15.0,
        validation_alias="LOCAL_VTON_QUEUE_WAIT_SECONDS",
        ge=0.05,
        le=300.0,
    )
    ollama_base_url: str = Field(
        default="http://127.0.0.1:11434",
        validation_alias="OLLAMA_BASE_URL",
    )
    local_vton_enable_lora: bool = Field(
        default=False,
        validation_alias="LOCAL_VTON_ENABLE_LORA",
    )
    local_vton_lora_scale: float = Field(
        default=0.50,
        validation_alias="LOCAL_VTON_LORA_SCALE",
        ge=0.0,
        le=1.5,
    )
    local_vton_lora_max_effective_multiplier: float = Field(
        default=1.0,
        validation_alias="LOCAL_VTON_LORA_MAX_EFFECTIVE_MULTIPLIER",
        ge=0.1,
        le=1.5,
    )
    local_vton_mask_dilation_px: int = Field(
        default=16,
        validation_alias="LOCAL_VTON_MASK_DILATION_PX",
        ge=0,
        le=64,
    )
    local_vton_offline_only: bool = Field(
        default=True,
        validation_alias="LOCAL_VTON_OFFLINE_ONLY",
    )
    local_vton_chroma_guard_strength: float = Field(
        default=0.30,
        validation_alias="LOCAL_VTON_CHROMA_GUARD_STRENGTH",
        ge=0.0,
        le=0.6,
    )
    local_vton_upscaler: str = Field(
        default="auto",
        validation_alias="LOCAL_VTON_UPSCALER",
    )
    local_vton_upscaler_onnx: str = Field(
        default="",
        validation_alias="LOCAL_VTON_UPSCALER_ONNX",
    )
    local_vton_depth_onnx: str = Field(
        default="",
        validation_alias="LOCAL_VTON_DEPTH_ONNX",
    )
    local_vton_motion_reel_fps: int = Field(
        default=18,
        validation_alias="LOCAL_VTON_MOTION_REEL_FPS",
        ge=10,
        le=30,
    )
    local_vton_motion_reel_duration_sec: float = Field(
        default=3.0,
        validation_alias="LOCAL_VTON_MOTION_REEL_DURATION_SEC",
        ge=1.5,
        le=5.0,
    )
    tryon_stream_max_seconds: int = Field(
        default=40,
        validation_alias="TRYON_STREAM_MAX_SECONDS",
        ge=5,
        le=300,
    )
    remote_stream_vton_url: str = Field(
        default="",
        validation_alias="REMOTE_STREAM_VTON_URL",
    )

    def model_post_init(self, __context: object) -> None:
        is_production = (
            (self.app_env or "").strip().lower() == "production"
            or (os.environ.get("APP_ENV") or "").strip().lower() == "production"
            or (os.environ.get("NODE_ENV") or "").strip().lower() == "production"
        )
        secret_clean = (self.local_vton_worker_secret or "").strip()
        if is_production and (
            not secret_clean
            or len(secret_clean) < 16
            or secret_clean == DEFAULT_DEV_WORKER_SECRET
        ):
            raise ValueError(
                "LOCAL_VTON_WORKER_SECRET must be set to a strong secret (>= 16 chars, "
                "not the default dev secret) when APP_ENV/NODE_ENV is production."
            )
        bootstrap_worker_d_drive_env(
            models_dir=self.local_vton_models_dir,
            tmp_dir=self.local_vton_tmp_dir,
            offline_only=self.local_vton_offline_only,
        )

    @property
    def resolved_models_dir(self) -> Path:
        return Path(self.local_vton_models_dir).resolve()

    @property
    def resolved_sd15_inpaint_dir(self) -> Path:
        raw = (self.local_vton_sd15_inpaint_dir or "").strip()
        if raw:
            return Path(raw).resolve()
        return (self.resolved_models_dir / "sd15-inpainting").resolve()

    @property
    def resolved_catvton_dir(self) -> Path:
        raw = (self.local_vton_catvton_dir or "").strip()
        if raw:
            return Path(raw).resolve()
        return (self.resolved_models_dir / "catvton-attn").resolve()

    @property
    def resolved_lora_path(self) -> Path:
        raw = (self.local_vton_lora_path or "").strip()
        if raw:
            return Path(raw).resolve()
        return (
            self.resolved_models_dir
            / "tryvibe-vton-lora"
            / "tryvibe_catvton_lora.safetensors"
        ).resolve()

    @property
    def resolved_segformer_onnx_path(self) -> Path:
        raw = (self.local_vton_segformer_onnx or "").strip()
        if raw:
            candidate = Path(raw).resolve()
            if candidate.name == "segformer_b2_clothes.onnx":
                if candidate.is_file():
                    return candidate
                b0_fallback = (candidate.parent / "segformer_b0_clothes.onnx").resolve()
                if b0_fallback.is_file():
                    return b0_fallback
                return candidate
            if candidate.name == "segformer_b0_clothes.onnx":
                b2_preferred = (candidate.parent / "segformer_b2_clothes.onnx").resolve()
                if b2_preferred.is_file():
                    return b2_preferred
                return candidate
            return candidate
        seg_dir = self.resolved_models_dir / "segformer-clothes"
        b2_path = (seg_dir / "segformer_b2_clothes.onnx").resolve()
        if b2_path.is_file():
            return b2_path
        b0_path = (seg_dir / "segformer_b0_clothes.onnx").resolve()
        if b0_path.is_file():
            return b0_path
        return b2_path

    @property
    def resolved_upscaler_onnx_path(self) -> Path:
        raw = (self.local_vton_upscaler_onnx or "").strip()
        if raw:
            return Path(raw).resolve()
        return (self.resolved_models_dir / "upscaler" / "span_2x.onnx").resolve()

    @property
    def resolved_depth_onnx_path(self) -> Path:
        raw = (self.local_vton_depth_onnx or "").strip()
        if raw:
            return Path(raw).resolve()
        return (
            self.resolved_models_dir
            / "depth-anything-v2"
            / "depth_anything_v2_vits.onnx"
        ).resolve()

    @property
    def infer_resolution_label(self) -> str:
        return (
            f"{self.local_vton_infer_width}x{self.local_vton_infer_height}"
            f" -> {self.local_vton_output_width}x{self.local_vton_output_height}"
        )


@lru_cache(maxsize=1)
def get_worker_settings() -> WorkerSettings:
    return WorkerSettings()
