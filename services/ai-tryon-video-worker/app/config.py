from __future__ import annotations

import json
import os
import tempfile
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal

from pydantic import AliasChoices, Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

HARD_MAX_STREAM_SECONDS = 40
DEFAULT_DEV_VIDEO_WORKER_SECRETS = frozenset({
    "tryvibe-vton-worker-secret-dev",
    "tryvibe-local-vton-secret-dev",
    "Atelier_Internal_Svc_2026!",
})
LiveEngineMode = Literal[
    "stream_vton_trt",
    "catvton_taesd",
    "catv2ton_clip",
    "magic_tryon_clip",
]

_SERVICE_ROOT = Path(__file__).resolve().parents[1]
_REPO_ROOT = Path(__file__).resolve().parents[3]


def _default_tmp_dir() -> Path:
    if os.name == "nt" and (_REPO_ROOT / ".project-data").exists():
        return _REPO_ROOT / ".project-data" / "tmp"
    if Path("/models").exists():
        return Path("/tmp/tryvibe-video-worker")
    return _REPO_ROOT / ".project-data" / "tmp"


def _default_models_dir() -> Path:
    if Path("/models").exists():
        return Path("/models")
    return _REPO_ROOT / ".project-data" / "ai-models" / "video-vton"


def bootstrap_video_worker_env(
    *,
    models_dir: str | Path | None = None,
    tmp_dir: str | Path | None = None,
) -> tuple[Path, Path]:
    """
    Isolate temporary scratch paths and HF/Torch model caches cleanly.
    On Windows development hosts, forces 100% storage onto `D:\\...\\.project-data\\`
    so ZERO bytes spill onto `C:`.
    """
    resolved_tmp = Path(
        tmp_dir or os.environ.get("VIDEO_VTON_TMP_DIR") or os.environ.get("TRYON_TMP_DIR") or _default_tmp_dir()
    ).resolve()
    resolved_models = Path(
        models_dir
        or os.environ.get("VIDEO_VTON_MODELS_DIR")
        or os.environ.get("LOCAL_MODELS_DIR")
        or _default_models_dir()
    ).resolve()

    hf_dir = resolved_models / "huggingface"
    torch_dir = resolved_models / "torch"

    for directory in (resolved_tmp, resolved_models, hf_dir, torch_dir):
        try:
            directory.mkdir(parents=True, exist_ok=True)
        except OSError:
            # Read-only mounted `/models` inside hardened Docker container is expected
            pass

    tmp_str = str(resolved_tmp)
    os.environ["TMP"] = tmp_str
    os.environ["TEMP"] = tmp_str
    os.environ["TMPDIR"] = tmp_str
    os.environ.setdefault("HF_HOME", str(hf_dir))
    os.environ.setdefault("HUGGINGFACE_HUB_CACHE", str(hf_dir / "hub"))
    os.environ.setdefault("TORCH_HOME", str(torch_dir))
    os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")
    tempfile.tempdir = tmp_str
    return resolved_tmp, resolved_models


bootstrap_video_worker_env()


class VideoWorkerSettings(BaseSettings):
    """Runtime configuration for TryVibe 24GB+ Self-Hosted Video VTON Worker."""

    model_config = SettingsConfigDict(
        env_file=None,
        env_file_encoding="utf-8",
        extra="ignore",
        case_sensitive=False,
        populate_by_name=True,
    )

    service_name: str = "ai-tryon-video-worker"
    service_version: str = "1.0.0"
    app_env: str = Field(
        default="development",
        validation_alias=AliasChoices("APP_ENV", "NODE_ENV"),
    )

    host: str = Field(
        default="0.0.0.0",
        validation_alias=AliasChoices("VIDEO_VTON_WORKER_HOST", "HOST"),
    )
    port: int = Field(
        default=4029,
        validation_alias=AliasChoices("VIDEO_VTON_WORKER_PORT", "PORT"),
        ge=1,
        le=65535,
    )
    worker_secret: str = Field(
        default="",
        validation_alias=AliasChoices(
            "REMOTE_STREAM_VTON_SECRET",
            "VIDEO_VTON_WORKER_SECRET",
        ),
    )

    max_stream_seconds: int = Field(
        default=HARD_MAX_STREAM_SECONDS,
        validation_alias=AliasChoices(
            "TRYON_STREAM_MAX_SECONDS",
            "VIDEO_VTON_MAX_STREAM_SECONDS",
        ),
    )
    min_vram_gb: float = Field(
        default=20.0,
        validation_alias="VIDEO_VTON_MIN_VRAM_GB",
        ge=1.0,
        le=192.0,
    )
    live_engine_mode: LiveEngineMode = Field(
        default="stream_vton_trt",
        validation_alias="VIDEO_VTON_LIVE_ENGINE_MODE",
    )
    target_fps: int = Field(
        default=20,
        validation_alias="VIDEO_VTON_TARGET_FPS",
        ge=8,
        le=30,
    )
    resolution: int = Field(
        default=720,
        validation_alias="VIDEO_VTON_RESOLUTION",
        ge=360,
        le=1080,
    )
    local_models_dir: str = Field(
        default_factory=lambda: str(_default_models_dir()),
        validation_alias=AliasChoices("VIDEO_VTON_MODELS_DIR", "LOCAL_MODELS_DIR"),
    )
    tmp_dir: str = Field(
        default_factory=lambda: str(_default_tmp_dir()),
        validation_alias=AliasChoices("VIDEO_VTON_TMP_DIR", "TRYON_TMP_DIR"),
    )
    max_concurrent_sessions: int = Field(
        default=4,
        validation_alias="VIDEO_VTON_MAX_CONCURRENT_SESSIONS",
        ge=1,
        le=32,
    )
    transition_ms: int = Field(
        default=180,
        validation_alias="VIDEO_VTON_HOT_SWAP_TRANSITION_MS",
        ge=50,
        le=1000,
    )
    ice_servers_json: str = Field(
        default="",
        validation_alias="VIDEO_VTON_ICE_SERVERS_JSON",
    )
    stream_infer_steps: int = Field(
        default=4,
        validation_alias="VIDEO_VTON_STREAM_STEPS",
        ge=1,
        le=25,
    )
    stream_guidance_scale: float = Field(
        default=1.8,
        validation_alias="VIDEO_VTON_STREAM_CFG",
        ge=1.0,
        le=7.5,
    )
    stream_infer_width: int = Field(
        default=384,
        validation_alias="VIDEO_VTON_STREAM_WIDTH",
        ge=256,
        le=768,
    )
    stream_infer_height: int = Field(
        default=512,
        validation_alias="VIDEO_VTON_STREAM_HEIGHT",
        ge=320,
        le=1024,
    )
    temporal_ema_alpha: float = Field(
        default=0.18,
        validation_alias="VIDEO_VTON_TEMPORAL_EMA_ALPHA",
        ge=0.0,
        le=0.6,
    )
    temporal_motion_threshold: float = Field(
        default=14.0,
        validation_alias="VIDEO_VTON_TEMPORAL_MOTION_THRESHOLD",
        ge=1.0,
        le=64.0,
    )
    video_vton_lora_path: str = Field(
        default="",
        validation_alias=AliasChoices(
            "VIDEO_VTON_LORA_PATH",
            "TRYVIBE_VIDEO_VTON_LORA_PATH",
        ),
    )
    video_vton_i2v_model_dir: str = Field(
        default="",
        validation_alias=AliasChoices(
            "VIDEO_VTON_I2V_MODEL_DIR",
            "VIDEO_I2V_MODEL_DIR",
        ),
    )
    video_vton_i2v_min_vram_gb: float = Field(
        default=14.0,
        validation_alias="VIDEO_VTON_I2V_MIN_VRAM_GB",
        ge=1.0,
        le=192.0,
    )

    @field_validator("max_stream_seconds", mode="after")
    @classmethod
    def _enforce_hard_40s_circuit_breaker(cls, value: int) -> int:
        # Unbreakable server-side 40s WebRTC cap (TRYON_STREAM_MAX_SECONDS = 40)
        return max(5, min(int(value), HARD_MAX_STREAM_SECONDS))

    def model_post_init(self, __context: object) -> None:
        is_prod = (
            (self.app_env or "").strip().lower() == "production"
            or (os.environ.get("APP_ENV") or "").strip().lower() == "production"
            or (os.environ.get("NODE_ENV") or "").strip().lower() == "production"
        )
        secret_clean = (self.worker_secret or "").strip()
        if is_prod and (
            not secret_clean
            or len(secret_clean) < 16
            or secret_clean in DEFAULT_DEV_VIDEO_WORKER_SECRETS
        ):
            raise ValueError(
                "REMOTE_STREAM_VTON_SECRET / VIDEO_VTON_WORKER_SECRET must be set to a "
                "strong secret (>= 16 chars, not a dev default) in production."
            )
        bootstrap_video_worker_env(
            models_dir=self.local_models_dir,
            tmp_dir=self.tmp_dir,
        )

    @property
    def resolved_models_dir(self) -> Path:
        return Path(self.local_models_dir).resolve()

    @property
    def stream_vton_trt_dir(self) -> Path:
        return (self.resolved_models_dir / "stream-vton-trt").resolve()

    @property
    def catvton_dir(self) -> Path:
        return (self.resolved_models_dir / "catvton").resolve()

    @property
    def taesd_dir(self) -> Path:
        return (self.resolved_models_dir / "taesd").resolve()

    @property
    def sd15_inpaint_dir(self) -> Path:
        return (self.resolved_models_dir / "sd15-inpainting").resolve()

    @property
    def segformer_b2_dir(self) -> Path:
        return (self.resolved_models_dir / "segformer-b2").resolve()

    @property
    def lcm_lora_dir(self) -> Path:
        return (self.resolved_models_dir / "lcm-lora").resolve()

    @property
    def catv2ton_dir(self) -> Path:
        return (self.resolved_models_dir / "catv2ton").resolve()

    @property
    def magic_tryon_dir(self) -> Path:
        return (self.resolved_models_dir / "magic-tryon-1.3b-turbo").resolve()

    @property
    def i2v_svd_xt_dir(self) -> Path:
        return (self.resolved_models_dir / "svd-xt").resolve()

    @property
    def i2v_wan21_dir(self) -> Path:
        return (self.resolved_models_dir / "wan21-i2v").resolve()

    @property
    def resolved_i2v_model_dir(self) -> Path:
        raw = (self.video_vton_i2v_model_dir or "").strip()
        if raw:
            return Path(raw).resolve()
        if self.i2v_svd_xt_dir.is_dir():
            return self.i2v_svd_xt_dir
        if self.i2v_wan21_dir.is_dir():
            return self.i2v_wan21_dir
        return self.i2v_svd_xt_dir

    @property
    def resolved_lora_path(self) -> Path | None:
        raw = (self.video_vton_lora_path or "").strip()
        if not raw:
            return None
        return Path(raw).resolve()

    @property
    def i2v_min_vram_mb(self) -> int:
        return int(round(self.video_vton_i2v_min_vram_gb * 1024.0))

    @property
    def min_vram_mb(self) -> int:
        return int(round(self.min_vram_gb * 1024.0))

    @property
    def parsed_ice_servers(self) -> list[dict[str, Any]]:
        raw = (self.ice_servers_json or "").strip()
        if not raw:
            return []
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, list):
                return [item for item in parsed if isinstance(item, dict)]
        except Exception:
            return []
        return []


@lru_cache(maxsize=1)
def get_video_worker_settings() -> VideoWorkerSettings:
    return VideoWorkerSettings()
