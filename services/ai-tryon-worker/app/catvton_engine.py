from __future__ import annotations

import asyncio
import gc
import importlib.util
import inspect
import io
import json
import logging
import struct
import sys
import threading
import time
import urllib.request
import uuid
from collections import OrderedDict
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Callable

import cv2
import numpy as np
from PIL import Image, ImageFilter, ImageOps

from .config import WorkerSettings, get_worker_settings
from .garment_guide import build_garment_guide
from .mask_generator import (
    MaskGenerationResult,
    OfflineAgnosticMaskGenerator,
    normalize_cloth_type,
)

logger = logging.getLogger("atelier.ai_tryon_worker.catvton_engine")

ENGINE_NAME = "SELF_HOSTED_CATVTON_LOCAL"
LOW_VRAM_THRESHOLD_MB = 4608  # <= 4.5 GB VRAM (e.g. RTX 3050 Ti Laptop GPU 4 GB)
MPS_STAGING_VRAM_CAP_MB = 4096  # Safe unified memory staging cap on Apple Silicon (16 GB RAM)
MPS_DEFAULT_FAST_STEPS = 8
MPS_DEFAULT_HD_STEPS = 16
# Noise levels of a fast render that starts from a garment guide instead of pure noise
GUIDED_FAST_TIMESTEPS = (680, 510, 340, 170)
JOB_REGISTRY_MAX_ENTRIES = 64
JOB_REGISTRY_TTL_SECONDS = 600.0
OLLAMA_PS_TIMEOUT_SECONDS = 1.5
OLLAMA_EVICT_TIMEOUT_SECONDS = 4.0
OLLAMA_WAIT_TIMEOUT_SECONDS = 4.0
OLLAMA_POLL_INTERVAL_SECONDS = 0.25
OLLAMA_VRAM_MIN_FREE_MB = 2800
OLLAMA_VRAM_TARGET_FREE_MB = 2700


class LocalVtonWorkerError(Exception):
    """Base error raised by the 100% offline self-hosted 4GB GPU VTON engine."""

    def __init__(
        self,
        *,
        code: str,
        message: str,
        status_code: int = 500,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(f"[{code}] {message}")
        self.code = code
        self.message = message
        self.status_code = status_code
        self.details = details or {}


class LocalVtonWeightsNotInstalledError(LocalVtonWorkerError):
    """
    Raised with HTTP 503 when CUDA runtime or local CatVTON/SD1.5 weights are not yet
    installed on D: drive. NEVER falls back to fake 2D/3D garment overlays!
    """

    def __init__(
        self,
        missing_artifacts: list[str],
        *,
        message: str | None = None,
    ) -> None:
        setup_hint = (
            "./scripts/setup-macos-vton-worker.sh"
            if sys.platform == "darwin"
            else "scripts/setup-local-vton-worker.ps1"
        )
        resolved_msg = message or (
            "Self-hosted CatVTON local weights or GPU runtime (CUDA/MPS) are not installed yet. "
            f"Run {setup_hint} to install local weights and runtime."
        )
        super().__init__(
            code="LOCAL_VTON_WEIGHTS_NOT_INSTALLED",
            message=resolved_msg,
            status_code=503,
            details={"missingArtifacts": list(missing_artifacts)},
        )
        self.missing_artifacts = list(missing_artifacts)


class LocalVtonWorkerBusyError(LocalVtonWorkerError):
    """Raised with HTTP 503 when the single-GPU lock wait budget is exceeded."""

    def __init__(
        self,
        *,
        queue_wait_seconds: float,
        job_id: str | None = None,
        message: str | None = None,
    ) -> None:
        resolved_msg = message or (
            f"Local 4GB GPU VTON worker is busy processing another job "
            f"(waited {queue_wait_seconds:.1f}s)."
        )
        details: dict[str, Any] = {"queueWaitSeconds": float(queue_wait_seconds)}
        if job_id:
            details["jobId"] = job_id
        super().__init__(
            code="LOCAL_VTON_WORKER_BUSY",
            message=resolved_msg,
            status_code=503,
            details=details,
        )


class TryOnJobCancelledError(LocalVtonWorkerError):
    """Raised with HTTP 499 when a synthesis job is cooperatively cancelled."""

    def __init__(
        self,
        *,
        job_id: str | None = None,
        stage: str | None = None,
        message: str | None = None,
    ) -> None:
        resolved_msg = message or "Try-on synthesis job was cancelled."
        details: dict[str, Any] = {}
        if job_id:
            details["jobId"] = job_id
        if stage:
            details["stage"] = stage
        super().__init__(
            code="LOCAL_VTON_CANCELLED",
            message=resolved_msg,
            status_code=499,
            details=details,
        )


@dataclass(frozen=True)
class WorkerReadinessSnapshot:
    ok: bool
    mode: str
    gpu_name: str
    vram_total_mb: int
    vram_free_mb: int
    cuda_available: bool
    weights_ready: bool
    pipeline_loaded: bool
    lora_loaded: bool
    segformer_onnx_ready: bool
    infer_resolution: str
    idle_unload_seconds: int
    missing_artifacts: list[str] = field(default_factory=list)
    motion_reel_ready: bool = True
    upscaler_backend: str = "lanczos"
    depth_backend: str = "segformer_silhouette_2_5d"
    lora_enabled: bool = False
    lora_mode: str = "disabled_base_catvton"
    mps_available: bool = False
    device_backend: str = "cpu"

    def __post_init__(self) -> None:
        if self.device_backend == "cpu":
            if self.cuda_available:
                object.__setattr__(self, "device_backend", "cuda")
            elif self.mps_available:
                object.__setattr__(self, "device_backend", "mps")

    def to_health_dict(self) -> dict[str, Any]:
        return {
            "ok": self.ok,
            "mode": self.mode,
            "gpuName": self.gpu_name,
            "vramTotalMb": self.vram_total_mb,
            "vramFreeMb": self.vram_free_mb,
            "cudaAvailable": self.cuda_available,
            "mpsAvailable": self.mps_available,
            "deviceBackend": self.device_backend,
            "weightsReady": self.weights_ready,
            "pipelineLoaded": self.pipeline_loaded,
            "loraLoaded": self.lora_loaded,
            "loraEnabled": self.lora_enabled,
            "loraMode": self.lora_mode,
            "segformerOnnxReady": self.segformer_onnx_ready,
            "inferResolution": self.infer_resolution,
            "idleUnloadSeconds": self.idle_unload_seconds,
            "missingArtifacts": list(self.missing_artifacts),
            "motionReelReady": self.motion_reel_ready,
            "upscalerBackend": self.upscaler_backend,
            "depthBackend": self.depth_backend,
        }

    def to_dict(self) -> dict[str, Any]:
        return self.to_health_dict()


@dataclass(frozen=True)
class SynthesisOutput:
    webp_bytes: bytes
    width: int
    height: int
    latency_ms: int
    vram_peak_mb: int
    engine: str
    lora_loaded: bool
    mask_backend: str
    cloth_type: str
    pose_too_close: bool = False
    pose_warning: str | None = None
    vram_reserved_peak_mb: int = 0
    steps_used: int = 0


def _configure_cuda_math_flags(torch_mod: Any) -> dict[str, bool]:
    """
    Enable TF32 on Ampere+ Tensor Cores (`allow_tf32=True`) while keeping
    `cudnn.benchmark=False` so step-1 never stalls for +1.3s autotuning.
    """
    applied = {
        "cuda_available": False,
        "matmul_allow_tf32": False,
        "cudnn_allow_tf32": False,
        "cudnn_benchmark": False,
    }
    try:
        if not torch_mod.cuda.is_available():
            return applied
        applied["cuda_available"] = True
        backends = getattr(torch_mod, "backends", None)
        cuda_backend = getattr(backends, "cuda", None) if backends is not None else None
        matmul_backend = getattr(cuda_backend, "matmul", None) if cuda_backend is not None else None
        if matmul_backend is not None and hasattr(matmul_backend, "allow_tf32"):
            matmul_backend.allow_tf32 = True
            applied["matmul_allow_tf32"] = True
        cudnn_backend = getattr(backends, "cudnn", None) if backends is not None else None
        if cudnn_backend is not None:
            if hasattr(cudnn_backend, "allow_tf32"):
                cudnn_backend.allow_tf32 = True
                applied["cudnn_allow_tf32"] = True
            if hasattr(cudnn_backend, "benchmark"):
                cudnn_backend.benchmark = False
                applied["cudnn_benchmark"] = False
    except Exception as exc:
        logger.debug("Could not apply CUDA TF32/cuDNN flags: %s", exc)
    return applied


def _snap_multiple_of_8(val: int) -> int:
    return max(64, (int(val) // 8) * 8)


def _fit_rgb_preserve_aspect(raw_bytes: bytes, target_size: tuple[int, int]) -> Image.Image:
    """Decode bytes, apply EXIF orientation transpose, and center-fit to exact target RGB size."""
    with Image.open(io.BytesIO(raw_bytes)) as src:
        transposed = ImageOps.exif_transpose(src)
        if transposed.mode in ("RGBA", "LA", "PA") or (
            transposed.mode == "P" and "transparency" in transposed.info
        ):
            rgba = transposed.convert("RGBA")
            canvas = Image.new("RGB", rgba.size, (246, 244, 240))
            canvas.paste(rgba, mask=rgba.split()[3])
            rgb = canvas
        else:
            rgb = transposed.convert("RGB")
        return ImageOps.fit(
            rgb,
            target_size,
            method=Image.Resampling.LANCZOS,
            centering=(0.5, 0.50),
        )


def _isolate_garment_white_and_tight_crop(
    rgb: Image.Image,
    *,
    alpha: np.ndarray | None = None,
    bg_color: tuple[int, int, int] = (255, 255, 255),
) -> Image.Image:
    """
    Detect uniform studio/cream/off-white backgrounds (#E9DFCB, #F6F1E7, #FAFAFA via 4-corner
    LAB distance < 18), flood-fill outer background to pure #FFFFFF (255, 255, 255), and
    tight-crop the garment foreground with 4% padding so narrow gowns occupy maximum latent width.
    """
    arr = np.asarray(rgb.convert("RGB"), dtype=np.uint8)
    h, w = arr.shape[:2]
    if h < 16 or w < 16:
        return rgb.convert("RGB")

    fg_mask: np.ndarray | None = None
    clean_arr = arr.copy()

    if alpha is not None and alpha.shape[:2] == (h, w) and float(np.mean(alpha < 20)) >= 0.04:
        fg_mask = (alpha >= 20).astype(np.uint8) * 255
        # Alpha-composite cleanly onto pure #FFFFFF
        a_f = (alpha.astype(np.float32) / 255.0)[:, :, None]
        bg_arr = np.full_like(arr, bg_color, dtype=np.float32)
        clean_arr = np.clip(arr.astype(np.float32) * a_f + bg_arr * (1.0 - a_f), 0.0, 255.0).astype(
            np.uint8
        )
    else:
        # Pre-composited 768x1024 neutral digital studio cards from `ai-tryon` (#FFFFFF or pearl-white
        # `(240,240,242)` for white shirts, and `(460,560)` natural scaling for shorts): preserve 100%
        # of white/light-grey fabrics and intentional shorts proportion without re-floodfilling!
        b_rgb = max(4, min(h, w) // 24)
        rgb_corners = np.stack(
            [
                np.median(arr[:b_rgb, :b_rgb].reshape(-1, 3), axis=0),
                np.median(arr[:b_rgb, -b_rgb:].reshape(-1, 3), axis=0),
                np.median(arr[-b_rgb:, :b_rgb].reshape(-1, 3), axis=0),
                np.median(arr[-b_rgb:, -b_rgb:].reshape(-1, 3), axis=0),
            ],
            axis=0,
        )
        c_rgb_med = np.median(rgb_corners, axis=0)
        c_rgb_spread = float(np.max(np.abs(rgb_corners - c_rgb_med[None, :])))
        c_rgb_chroma = float(np.max(c_rgb_med) - np.min(c_rgb_med))
        if (w, h) == (768, 1024) and c_rgb_spread <= 2.0 and c_rgb_chroma <= 6.0 and float(np.min(c_rgb_med)) >= 228.0:
            return Image.fromarray(arr, mode="RGB")

        lab = cv2.cvtColor(arr, cv2.COLOR_RGB2LAB).astype(np.float32)
        b = max(4, min(h, w) // 24)
        c_tl = np.median(lab[:b, :b].reshape(-1, 3), axis=0)
        c_tr = np.median(lab[:b, -b:].reshape(-1, 3), axis=0)
        c_bl = np.median(lab[-b:, :b].reshape(-1, 3), axis=0)
        c_br = np.median(lab[-b:, -b:].reshape(-1, 3), axis=0)
        corner_meds = np.stack([c_tl, c_tr, c_bl, c_br], axis=0)
        bg_med = np.median(corner_meds, axis=0)
        corner_spread = float(np.max(np.linalg.norm(corner_meds - bg_med[None, :], axis=1)))

        # Uniform light/cream/off-white studio backdrop check (4-corner LAB spread < 18, light L >= 175)
        is_uniform_light_studio = (
            corner_spread < 18.0
            and float(bg_med[0]) >= 175.0
            and abs(float(bg_med[1]) - 128.0) <= 18.0
            and abs(float(bg_med[2]) - 128.0) <= 28.0
        )

        if is_uniform_light_studio:
            dist = np.linalg.norm(lab - bg_med[None, None, :], axis=2)

            def _flood_outer_bg(threshold: float) -> np.ndarray:
                cand = (dist < threshold).astype(np.uint8)
                ff = cand.copy()
                ff_mask = np.zeros((h + 2, w + 2), dtype=np.uint8)
                step_x = max(1, w // 32)
                step_y = max(1, h // 32)
                for sx in range(0, w, step_x):
                    for sy in (0, h - 1):
                        if ff[sy, sx] == 1:
                            cv2.floodFill(ff, ff_mask, (sx, sy), 2)
                for sy in range(0, h, step_y):
                    for sx in (0, w - 1):
                        if ff[sy, sx] == 1:
                            cv2.floodFill(ff, ff_mask, (sx, sy), 2)
                return (ff == 2).astype(np.uint8)

            outer_bg = _flood_outer_bg(18.0)
            fg_ratio = 1.0 - float(np.mean(outer_bg > 0))
            # Safety fallback when bright white or light-grey fabric gets eaten down to collar tag / zipper (<22%)
            if fg_ratio < 0.22:
                outer_bg = _flood_outer_bg(5.0)
                fg_ratio = 1.0 - float(np.mean(outer_bg > 0))

            if 0.05 <= fg_ratio <= 0.995:
                fg_mask = (outer_bg == 0).astype(np.uint8) * 255
                # Smooth 1px anti-aliased edge onto pure #FFFFFF (255, 255, 255)
                bg_soft = cv2.GaussianBlur(outer_bg.astype(np.float32), (3, 3), sigmaX=0.75)
                bg_soft = np.where(outer_bg > 0, np.maximum(bg_soft, 0.85), bg_soft * 0.25)
                bg_soft = np.clip(bg_soft, 0.0, 1.0)[:, :, None]
                white_canvas = np.full_like(arr, bg_color, dtype=np.float32)
                clean_arr = np.clip(
                    arr.astype(np.float32) * (1.0 - bg_soft) + white_canvas * bg_soft,
                    0.0,
                    255.0,
                ).astype(np.uint8)

    if fg_mask is not None:
        # Remove isolated border speckle noise before computing tight garment bbox
        clean_fg = cv2.morphologyEx(
            fg_mask,
            cv2.MORPH_OPEN,
            cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3)),
        )
        ys, xs = np.where(clean_fg > 0)
        if len(ys) >= max(64, int(h * w * 0.02)):
            y0, y1 = int(ys.min()), int(ys.max())
            x0, x1 = int(xs.min()), int(xs.max())
            crop_rgb = clean_arr[y0 : y1 + 1, x0 : x1 + 1]
            ch, cw = crop_rgb.shape[:2]
            pad_x = max(2, int(round(cw * 0.04)))
            pad_y = max(2, int(round(ch * 0.04)))
            padded_arr = np.full((ch + 2 * pad_y, cw + 2 * pad_x, 3), bg_color, dtype=np.uint8)
            padded_arr[pad_y : pad_y + ch, pad_x : pad_x + cw] = crop_rgb
            return Image.fromarray(padded_arr, mode="RGB")

    return Image.fromarray(clean_arr, mode="RGB")


def _pad_rgb_preserve_aspect(
    raw_bytes: bytes,
    target_size: tuple[int, int],
    *,
    bg_color: tuple[int, int, int] = (255, 255, 255),
) -> Image.Image:
    """
    CatVTON garment studio normalization: isolates uniform studio/cream/off-white backdrops
    onto pure `#FFFFFF` `(255, 255, 255)`, tight-crops the garment foreground with 4% padding,
    and centers aspect-preserving on `(255, 255, 255)` so narrow gowns maximize latent width.
    """
    with Image.open(io.BytesIO(raw_bytes)) as src:
        transposed = ImageOps.exif_transpose(src)
        alpha_arr: np.ndarray | None = None
        if transposed.mode in ("RGBA", "LA", "PA") or (
            transposed.mode == "P" and "transparency" in transposed.info
        ):
            rgba = transposed.convert("RGBA")
            alpha_arr = np.asarray(rgba.split()[3], dtype=np.uint8)
            rgb = rgba.convert("RGB")
        else:
            rgb = transposed.convert("RGB")

        isolated = _isolate_garment_white_and_tight_crop(rgb, alpha=alpha_arr, bg_color=bg_color)
        target_w, target_h = target_size
        w, h = isolated.size
        if w <= 0 or h <= 0:
            return Image.new("RGB", target_size, bg_color)
        if w / h < target_w / target_h:
            new_h = target_h
            new_w = max(1, int(round(w * target_h / h)))
        else:
            new_w = target_w
            new_h = max(1, int(round(h * target_w / w)))
        resized = isolated.resize((new_w, new_h), Image.Resampling.LANCZOS)
        padded = Image.new("RGB", target_size, bg_color)
        padded.paste(resized, ((target_w - new_w) // 2, (target_h - new_h) // 2))
        return padded


def _encode_clean_webp_strip_metadata(image_rgb: Image.Image, *, quality: int = 90) -> bytes:
    """Copy pure pixel buffer into a fresh Image and encode WebP with 0% EXIF/GPS metadata."""
    rgb = image_rgb.convert("RGB")
    clean = Image.new("RGB", rgb.size)
    clean.frombytes(rgb.tobytes())
    buf = io.BytesIO()
    clean.save(buf, format="WEBP", quality=quality, method=4)
    return buf.getvalue()


def _harmonize_seam_luminance_lab(
    synth_hd_np: np.ndarray,
    hd_orig_np: np.ndarray,
    alpha_2d: np.ndarray,
) -> np.ndarray:
    """
    Smoothly harmonize ONLY the LAB `L` luminance channel along the narrow garment seam band
    (`0.08 < alpha_hd < 0.85`) with a safe clamp of `[-6.0, +6.0]`, leaving LAB `A` and `B`
    channels 100% untouched so garment color fidelity never shifts at collars or wrists.
    """
    seam_band = (alpha_2d > 0.08) & (alpha_2d < 0.85)
    # Require real unmasked context (`alpha <= 0.08`) so uniform constant-alpha tests stay linear
    if not (bool(np.any(seam_band)) and bool(np.any(alpha_2d <= 0.08))):
        return synth_hd_np

    synth_u8 = np.clip(np.round(synth_hd_np), 0.0, 255.0).astype(np.uint8)
    orig_u8 = np.clip(np.round(hd_orig_np), 0.0, 255.0).astype(np.uint8)
    synth_lab = cv2.cvtColor(synth_u8, cv2.COLOR_RGB2LAB).astype(np.float32)
    orig_lab = cv2.cvtColor(orig_u8, cv2.COLOR_RGB2LAB).astype(np.float32)

    orig_l_smooth = cv2.GaussianBlur(orig_lab[:, :, 0], (0, 0), sigmaX=5.0, sigmaY=5.0)
    synth_l_smooth = cv2.GaussianBlur(synth_lab[:, :, 0], (0, 0), sigmaX=5.0, sigmaY=5.0)
    l_delta = np.clip(orig_l_smooth - synth_l_smooth, -6.0, 6.0)

    t_low = np.clip((alpha_2d - 0.08) / 0.17, 0.0, 1.0)
    t_high = np.clip((0.85 - alpha_2d) / 0.30, 0.0, 1.0)
    seam_weight = np.where(seam_band, t_low * t_high, 0.0).astype(np.float32)

    # Adjust ONLY L channel; preserve A and B 100% to lock garment chroma/hue!
    synth_lab[:, :, 0] = np.clip(synth_lab[:, :, 0] + l_delta * seam_weight, 0.0, 255.0)
    harmonized_rgb = cv2.cvtColor(
        np.clip(np.round(synth_lab), 0.0, 255.0).astype(np.uint8),
        cv2.COLOR_LAB2RGB,
    ).astype(np.float32)
    return np.where(seam_band[:, :, None], harmonized_rgb, synth_hd_np)


def _refine_alpha_guided_by_hd_portrait(
    alpha_hd_2d: np.ndarray,
    guide_hd_rgb: np.ndarray,
    radius: int = 4,
    eps: float = 1e-3,
) -> np.ndarray:
    """
    Edge-aware Guided Filter refinement of an upscaled HD soft alpha mask using the HD
    portrait luminance channel as guidance (pure CPU OpenCV, 0 MB GPU VRAM):
      - Aligns transition edges (`0.02 < alpha < 0.98`) cleanly with sharp HD portrait borders.
      - Hard-locks `0.0` on protected face/background (`alpha <= 0.02`) and `1.0` on garment
        core (`alpha >= 0.98`).
    """
    p = np.clip(np.asarray(alpha_hd_2d, dtype=np.float32), 0.0, 1.0)
    if p.ndim == 3:
        p = p[:, :, 0]

    guide_raw = np.asarray(guide_hd_rgb)
    guide = guide_raw.astype(np.float32)
    if guide.ndim == 3 and guide.shape[2] >= 3:
        guide_luma = (
            0.299 * guide[:, :, 0]
            + 0.587 * guide[:, :, 1]
            + 0.114 * guide[:, :, 2]
        )
    else:
        guide_luma = guide

    if guide_luma.size > 0 and (
        np.issubdtype(guide_raw.dtype, np.integer) or float(np.max(guide_luma)) > 1.0
    ):
        guide_i = np.clip(guide_luma / 255.0, 0.0, 1.0).astype(np.float32)
    else:
        guide_i = np.clip(guide_luma, 0.0, 1.0).astype(np.float32)

    r = max(1, int(radius))
    ksize = (2 * r + 1, 2 * r + 1)
    eps_f = max(1e-8, float(eps))

    mean_i = cv2.blur(guide_i, ksize)
    mean_p = cv2.blur(p, ksize)
    corr_i = cv2.blur(guide_i * guide_i, ksize)
    corr_ip = cv2.blur(guide_i * p, ksize)

    var_i = np.maximum(0.0, corr_i - mean_i * mean_i)
    cov_ip = corr_ip - mean_i * mean_p

    a = cov_ip / (var_i + eps_f)
    b = mean_p - a * mean_i

    mean_a = cv2.blur(a, ksize)
    mean_b = cv2.blur(b, ksize)
    q = np.clip(mean_a * guide_i + mean_b, 0.0, 1.0)

    refined = np.where(p >= 0.98, 1.0, 0.0).astype(np.float32)
    transition = (p > 0.02) & (p < 0.98)
    return np.where(transition, q, refined).astype(np.float32)


def _harmonize_vae_boundary_luminance(
    synth_hd_np: np.ndarray,
    hd_orig_np: np.ndarray,
    alpha_hd_2d: np.ndarray,
) -> np.ndarray:
    """
    Compensate subtle VAE luminance drift strictly along the soft boundary transition band
    in OpenCV CIE-LAB space (0..255 L units), clamped safely to `[-6.0, +6.0]` with smooth
    quadratic falloff `4 * alpha * (1 - alpha)` so garment core (`alpha == 1.0`) and chroma
    (`A`/`B` channels) remain 100% untouched (0 MB GPU VRAM).
    """
    synth_f = np.asarray(synth_hd_np, dtype=np.float32)
    orig_f = np.asarray(hd_orig_np, dtype=np.float32)
    alpha_f = np.clip(np.asarray(alpha_hd_2d, dtype=np.float32), 0.0, 1.0)
    if alpha_f.ndim == 3:
        alpha_f = alpha_f[:, :, 0]

    ring = (alpha_f >= 0.08) & (alpha_f <= 0.35)
    if int(np.count_nonzero(ring)) < 32:
        return synth_f

    synth_u8 = np.clip(np.rint(synth_f), 0.0, 255.0).astype(np.uint8)
    orig_u8 = np.clip(np.rint(orig_f), 0.0, 255.0).astype(np.uint8)

    synth_lab = cv2.cvtColor(synth_u8, cv2.COLOR_RGB2LAB).astype(np.float32)
    orig_lab = cv2.cvtColor(orig_u8, cv2.COLOR_RGB2LAB).astype(np.float32)

    orig_l = orig_lab[:, :, 0]
    synth_l = synth_lab[:, :, 0]
    delta_l = float(np.median(orig_l[ring] - synth_l[ring]))
    delta_l = float(np.clip(delta_l, -6.0, 6.0))
    if abs(delta_l) < 1e-4:
        return synth_f

    boundary_weight = np.clip(4.0 * alpha_f * (1.0 - alpha_f), 0.0, 1.0).astype(np.float32)
    out_lab = synth_lab.copy()
    out_lab[:, :, 0] = np.clip(synth_l + delta_l * boundary_weight, 0.0, 255.0)
    out_lab_u8 = np.clip(np.rint(out_lab), 0.0, 255.0).astype(np.uint8)
    harmonized_rgb = cv2.cvtColor(out_lab_u8, cv2.COLOR_LAB2RGB).astype(np.float32)

    active = (boundary_weight > 1e-6)[:, :, None]
    return np.where(active, harmonized_rgb, synth_f).astype(np.float32)


def _calibrate_garment_chroma_lab(
    synth_hd_np: np.ndarray,
    garment_ref_rgb: Image.Image | np.ndarray | None,
    alpha_hd_2d: np.ndarray,
    strength: float = 0.30,
) -> np.ndarray:
    """
    Zero-VRAM CPU CIE-LAB chroma drift guard for synthesized garments:
      - Extracts robust median LAB `(A, B)` of the non-white garment foreground (excluding `#FFFFFF`
        studio padding pixels `L > 246`, `|A-128| < 5`, `|B-128| < 5`) and skips/dampens safely
        when the garment itself is predominantly white or ivory.
      - Computes soft chroma drift `delta_ab = clip((ref_ab - synth_ab) * strength, -8.0, +8.0)`
        against synthesized garment core (`alpha_hd_2d >= 0.85`).
      - Applies correction weighted smoothly by `clip((alpha_hd_2d - 0.35) / 0.50, 0, 1)` strictly
        to LAB `A` and `B` channels, leaving LAB `L` luminance (folds, shading) and unmasked
        face/hair/background (`alpha <= 0.35`) 100% untouched.
    """
    synth_f = np.asarray(synth_hd_np, dtype=np.float32)
    eff_strength = float(np.clip(strength, 0.0, 0.6))
    if garment_ref_rgb is None or eff_strength <= 1e-4:
        return synth_f

    alpha_f = np.clip(np.asarray(alpha_hd_2d, dtype=np.float32), 0.0, 1.0)
    if alpha_f.ndim == 3:
        alpha_f = alpha_f[:, :, 0]
    if synth_f.ndim != 3 or synth_f.shape[2] < 3 or alpha_f.shape[:2] != synth_f.shape[:2]:
        return synth_f

    core_mask = alpha_f >= 0.85
    if int(np.count_nonzero(core_mask)) < 64:
        return synth_f

    ref_alpha: np.ndarray | None = None
    if isinstance(garment_ref_rgb, Image.Image):
        if garment_ref_rgb.mode in ("RGBA", "LA", "PA"):
            rgba_ref = np.asarray(garment_ref_rgb.convert("RGBA"), dtype=np.uint8)
            ref_u8 = rgba_ref[:, :, :3]
            ref_alpha = rgba_ref[:, :, 3]
        else:
            ref_u8 = np.asarray(garment_ref_rgb.convert("RGB"), dtype=np.uint8)
    else:
        raw_ref = np.asarray(garment_ref_rgb)
        if raw_ref.ndim != 3 or raw_ref.shape[2] < 3:
            return synth_f
        if raw_ref.shape[2] >= 4:
            ref_alpha = np.clip(np.rint(raw_ref[:, :, 3]), 0.0, 255.0).astype(np.uint8)
        ref_u8 = np.clip(np.rint(raw_ref[:, :, :3]), 0.0, 255.0).astype(np.uint8)

    if ref_u8.size == 0:
        return synth_f

    ref_lab = cv2.cvtColor(ref_u8, cv2.COLOR_RGB2LAB).astype(np.float32)
    ref_l = ref_lab[:, :, 0]
    ref_a = ref_lab[:, :, 1]
    ref_b = ref_lab[:, :, 2]

    # Exclude #FFFFFF studio padding pixels
    is_white_pad = (
        (ref_l > 246.0)
        & (np.abs(ref_a - 128.0) < 5.0)
        & (np.abs(ref_b - 128.0) < 5.0)
    )
    ref_fg = ~is_white_pad
    if ref_alpha is not None and ref_alpha.shape == ref_fg.shape:
        ref_fg = ref_fg & (ref_alpha >= 20)

    min_fg_pixels = max(64, int(ref_l.size * 0.02))
    if int(np.count_nonzero(ref_fg)) < min_fg_pixels:
        return synth_f

    ref_l_med = float(np.median(ref_l[ref_fg]))
    ref_a_med = float(np.median(ref_a[ref_fg]))
    ref_b_med = float(np.median(ref_b[ref_fg]))
    ref_chroma = float(np.hypot(ref_a_med - 128.0, ref_b_med - 128.0))

    # White / ivory garment protection: skip or smoothly dampen near-neutral bright garments
    if ref_l_med >= 220.0 and ref_chroma < 6.0:
        return synth_f
    if ref_l_med >= 210.0 and ref_chroma < 10.0:
        eff_strength *= float(np.clip((ref_chroma - 6.0) / 4.0, 0.0, 1.0))
        if eff_strength <= 1e-4:
            return synth_f

    synth_u8 = np.clip(np.rint(synth_f[:, :, :3]), 0.0, 255.0).astype(np.uint8)
    synth_lab = cv2.cvtColor(synth_u8, cv2.COLOR_RGB2LAB).astype(np.float32)

    synth_a_med = float(np.median(synth_lab[:, :, 1][core_mask]))
    synth_b_med = float(np.median(synth_lab[:, :, 2][core_mask]))

    delta_a = float(np.clip((ref_a_med - synth_a_med) * eff_strength, -8.0, 8.0))
    delta_b = float(np.clip((ref_b_med - synth_b_med) * eff_strength, -8.0, 8.0))
    if abs(delta_a) < 1e-4 and abs(delta_b) < 1e-4:
        return synth_f

    weight = np.clip((alpha_f - 0.35) / 0.50, 0.0, 1.0).astype(np.float32)
    out_lab = synth_lab.copy()
    # Adjust ONLY A and B channels — LAB L luminance (folds, lighting, shadows) stays 100% untouched!
    out_lab[:, :, 1] = np.clip(synth_lab[:, :, 1] + delta_a * weight, 0.0, 255.0)
    out_lab[:, :, 2] = np.clip(synth_lab[:, :, 2] + delta_b * weight, 0.0, 255.0)
    out_lab_u8 = np.clip(np.rint(out_lab), 0.0, 255.0).astype(np.uint8)
    calibrated_rgb = cv2.cvtColor(out_lab_u8, cv2.COLOR_LAB2RGB).astype(np.float32)

    active = (weight > 1e-6)[:, :, None]
    return np.where(active, calibrated_rgb, synth_f).astype(np.float32)


_UPSCALER_ORT_LOCK = threading.Lock()
_UPSCALER_ORT_SESSION: Any = None
_UPSCALER_ORT_PATH: Path | None = None
_UPSCALER_ORT_INPUT_NAME: str = ""
_UPSCALER_ORT_INPUT_DTYPE: Any = np.float32


def unload_upscaler_onnx_session() -> bool:
    """Release cached CPU ONNX upscaler session from RAM cleanly."""
    global _UPSCALER_ORT_SESSION, _UPSCALER_ORT_PATH, _UPSCALER_ORT_INPUT_NAME, _UPSCALER_ORT_INPUT_DTYPE
    with _UPSCALER_ORT_LOCK:
        was_loaded = _UPSCALER_ORT_SESSION is not None
        _UPSCALER_ORT_SESSION = None
        _UPSCALER_ORT_PATH = None
        _UPSCALER_ORT_INPUT_NAME = ""
        _UPSCALER_ORT_INPUT_DTYPE = np.float32
    return was_loaded


def _resolve_upscaler_ort_providers(ort_mod: Any) -> list[str]:
    """Prefer CoreML + CPU on macOS Apple Silicon when available, else CPU."""
    if sys.platform == "darwin":
        try:
            avail = list(ort_mod.get_available_providers())
            if "CoreMLExecutionProvider" in avail:
                return ["CoreMLExecutionProvider", "CPUExecutionProvider"]
        except Exception:
            pass
    return ["CPUExecutionProvider"]


def _get_upscaler_ort_session(onnx_path: Path) -> tuple[Any, str] | None:
    global _UPSCALER_ORT_SESSION, _UPSCALER_ORT_PATH, _UPSCALER_ORT_INPUT_NAME, _UPSCALER_ORT_INPUT_DTYPE
    if importlib.util.find_spec("onnxruntime") is None:
        return None
    resolved = onnx_path.resolve()
    if not resolved.is_file():
        return None
    with _UPSCALER_ORT_LOCK:
        if _UPSCALER_ORT_SESSION is not None and _UPSCALER_ORT_PATH == resolved:
            return _UPSCALER_ORT_SESSION, _UPSCALER_ORT_INPUT_NAME
        try:
            import os as _os
            import onnxruntime as ort  # type: ignore[import-not-found]

            opts = ort.SessionOptions()
            opts.intra_op_num_threads = min(6, max(2, _os.cpu_count() or 4))
            opts.inter_op_num_threads = 1
            opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
            providers = _resolve_upscaler_ort_providers(ort)
            try:
                session = ort.InferenceSession(
                    str(resolved),
                    sess_options=opts,
                    providers=providers,
                )
            except Exception as coreml_exc:
                if "CoreMLExecutionProvider" in providers:
                    logger.warning(
                        "CoreML ONNX upscaler session init failed (%s); falling back to CPUExecutionProvider.",
                        coreml_exc,
                    )
                    session = ort.InferenceSession(
                        str(resolved),
                        sess_options=opts,
                        providers=["CPUExecutionProvider"],
                    )
                else:
                    raise
            inputs = session.get_inputs()
            if not inputs:
                return None
            _UPSCALER_ORT_SESSION = session
            _UPSCALER_ORT_PATH = resolved
            _UPSCALER_ORT_INPUT_NAME = str(inputs[0].name)
            _UPSCALER_ORT_INPUT_DTYPE = (
                np.float16 if "float16" in str(getattr(inputs[0], "type", "")).lower() else np.float32
            )
            logger.info(
                "Loaded optional 2x ONNX upscaler from %s (providers=%s, input=%s, dtype=%s).",
                resolved,
                session.get_providers() if hasattr(session, "get_providers") else providers,
                _UPSCALER_ORT_INPUT_NAME,
                np.dtype(_UPSCALER_ORT_INPUT_DTYPE).name,
            )
            return _UPSCALER_ORT_SESSION, _UPSCALER_ORT_INPUT_NAME
        except Exception as exc:
            logger.warning("Optional ONNX upscaler load failed (%s); falling back to LANCZOS.", exc)
            return None


def _upscale_with_optional_onnx(
    img_rgb: Image.Image,
    output_size: tuple[int, int],
    onnx_path: str | Path | None = None,
    *,
    tile_size: int = 256,
    tile_overlap: int = 16,
) -> Image.Image:
    """
    Optional CPU-only tiled 2x ONNX super-resolution (e.g. SPAN 2x ONNX, 0 MB GPU VRAM risk)
    followed by clean LANCZOS downscaling to `output_size`. Falls back transparently to
    `Image.Resampling.LANCZOS` whenever `onnx_path` is absent or ONNX inference is unavailable.
    """
    rgb = img_rgb.convert("RGB")
    if onnx_path is None or not str(onnx_path).strip():
        return rgb if rgb.size == output_size else rgb.resize(output_size, Image.Resampling.LANCZOS)

    cand = Path(onnx_path)
    loaded = _get_upscaler_ort_session(cand)
    if loaded is None:
        return rgb if rgb.size == output_size else rgb.resize(output_size, Image.Resampling.LANCZOS)

    session, input_name = loaded
    in_dtype: Any = _UPSCALER_ORT_INPUT_DTYPE if session is _UPSCALER_ORT_SESSION else np.float32
    if session is not _UPSCALER_ORT_SESSION and hasattr(session, "get_inputs"):
        try:
            sess_inputs = session.get_inputs()
            if sess_inputs and "float16" in str(getattr(sess_inputs[0], "type", "")).lower():
                in_dtype = np.float16
        except Exception:
            pass
    try:
        arr = np.asarray(rgb, dtype=np.float32) / 255.0
        h, w = arr.shape[:2]
        t_sz = max(64, int(tile_size))
        pad = max(4, min(int(tile_overlap), t_sz // 4))
        scale: int | None = None
        out_canvas: np.ndarray | None = None

        for y0 in range(0, h, t_sz):
            y1 = min(h, y0 + t_sz)
            py0 = max(0, y0 - pad)
            py1 = min(h, y1 + pad)
            for x0 in range(0, w, t_sz):
                x1 = min(w, x0 + t_sz)
                px0 = max(0, x0 - pad)
                px1 = min(w, x1 + pad)

                tile = arr[py0:py1, px0:px1, :]
                th, tw = tile.shape[:2]
                inp = np.transpose(tile, (2, 0, 1))[None, :, :, :].astype(in_dtype, copy=False)
                raw_out = np.asarray(session.run(None, {input_name: inp})[0], dtype=np.float32)
                if raw_out.ndim != 4 or raw_out.shape[1] < 3:
                    raise ValueError(f"Unexpected ONNX upscaler output shape: {raw_out.shape}")
                if not bool(np.isfinite(raw_out).all()):
                    raise ValueError("ONNX upscaler emitted non-finite pixel values")

                oh, ow = int(raw_out.shape[2]), int(raw_out.shape[3])
                if scale is None:
                    scale = max(1, int(round(oh / float(max(1, th)))))
                    out_canvas = np.zeros((h * scale, w * scale, 3), dtype=np.float32)
                assert out_canvas is not None

                tile_out = np.transpose(raw_out[0, :3], (1, 2, 0))
                if float(tile_out.max()) > 2.0:
                    tile_out = tile_out / 255.0
                tile_out = np.clip(tile_out, 0.0, 1.0)

                cy0 = (y0 - py0) * scale
                cy1 = cy0 + (y1 - y0) * scale
                cx0 = (x0 - px0) * scale
                cx1 = cx0 + (x1 - x0) * scale
                out_canvas[y0 * scale : y1 * scale, x0 * scale : x1 * scale] = tile_out[
                    cy0:cy1, cx0:cx1
                ]

        if out_canvas is None:
            return rgb if rgb.size == output_size else rgb.resize(output_size, Image.Resampling.LANCZOS)

        sr_u8 = np.clip(np.rint(out_canvas * 255.0), 0.0, 255.0).astype(np.uint8)
        sr_img = Image.fromarray(sr_u8, mode="RGB")
        return sr_img if sr_img.size == output_size else sr_img.resize(output_size, Image.Resampling.LANCZOS)
    except Exception as exc:
        logger.warning("CPU ONNX 2x upscaler inference failed (%s); falling back to LANCZOS.", exc)
        return rgb if rgb.size == output_size else rgb.resize(output_size, Image.Resampling.LANCZOS)


def restore_face_and_upscale_clean_webp(
    *,
    orig_person_infer_rgb: Image.Image | None = None,
    orig_person_hd_rgb: Image.Image,
    synthesized_infer_rgb: Image.Image,
    mask_result: MaskGenerationResult,
    output_size: tuple[int, int] = (768, 1024),
    webp_quality: int = 90,
    garment_ref_rgb: Image.Image | np.ndarray | None = None,
    chroma_guard_strength: float = 0.30,
    upscaler_fn: Callable[[Image.Image, tuple[int, int]], Image.Image] | None = None,
) -> bytes:
    """
    Single-pass HD post-processing for CatVTON diffusion output (ZERO double-alpha `alpha²`,
    0 MB additional GPU VRAM):
      1. Upscale `synthesized_infer_rgb` directly to `output_size` (`768x1024`, optional CPU
         2x ONNX supersampling via `upscaler_fn` or Lanczos).
      2. Upscale `soft_mask` to `output_size` and refine transition edges via HD portrait
         Guided Filter (`_refine_alpha_guided_by_hd_portrait`) while hard-locking face/background
         (`<= 0.02 -> 0.0`) and garment core (`>= 0.98 -> 1.0`).
      3. Recover crisp fabric weave inside garment core (`alpha_hd > 0.55`) using anti-halo
         clamped (`±14.0`) and highlight-protected (`LAB L > 242`) `UnsharpMask(radius=1.15,
         percent=52, threshold=2)`.
      4. Harmonize subtle VAE boundary luminance drift in LAB (`_harmonize_vae_boundary_luminance`,
         clamped `[-6.0, +6.0]`, LAB `A`/`B` untouched, vanishes at core `alpha == 1.0`) and
         optionally guard garment LAB chroma (`_calibrate_garment_chroma_lab`, L untouched) when
         `garment_ref_rgb` is provided.
      5. Blend EXACTLY ONCE at `output_size` against `orig_person_hd_rgb` using `alpha_hd`
         (linear `alpha`, restoring 100% razor-sharp face, hair, hands, and room background).
      6. Strip 100% metadata via pure pixel copy and encode clean WebP bytes.
    """
    _ = orig_person_infer_rgb  # Kept in signature for backward compatibility; no infer-res blend!

    # 1. Upscale synthesized garment image (optional CPU 2x ONNX or Lanczos) & HD original portrait
    synth_rgb = synthesized_infer_rgb.convert("RGB")
    if upscaler_fn is not None:
        upscaled_synth = upscaler_fn(synth_rgb, output_size).convert("RGB")
        if upscaled_synth.size != output_size:
            upscaled_synth = upscaled_synth.resize(output_size, Image.Resampling.LANCZOS)
    else:
        upscaled_synth = (
            synth_rgb
            if synth_rgb.size == output_size
            else synth_rgb.resize(output_size, Image.Resampling.LANCZOS)
        )
    hd_orig = (
        orig_person_hd_rgb.convert("RGB")
        if orig_person_hd_rgb.size == output_size
        else orig_person_hd_rgb.convert("RGB").resize(output_size, Image.Resampling.LANCZOS)
    )
    hd_orig_np = np.asarray(hd_orig, dtype=np.float32)

    # 2. Upscale soft alpha mask cleanly to HD output_size & refine transition band via Guided Filter
    soft_hd_pil = Image.fromarray(
        np.clip(mask_result.soft_mask * 255.0, 0.0, 255.0).astype(np.uint8),
        mode="L",
    ).resize(output_size, Image.Resampling.BILINEAR)
    raw_alpha_hd_2d = np.asarray(soft_hd_pil, dtype=np.float32) / 255.0
    alpha_hd_2d = _refine_alpha_guided_by_hd_portrait(raw_alpha_hd_2d, hd_orig_np)
    alpha_hd = alpha_hd_2d[:, :, None]

    # 3. Anti-halo clamped & highlight-protected fabric weave sharpening inside garment core (alpha_hd > 0.55)
    up_u8 = np.asarray(upscaled_synth, dtype=np.uint8)
    up_np = up_u8.astype(np.float32)
    up_lab_l = cv2.cvtColor(up_u8, cv2.COLOR_RGB2LAB)[:, :, 0].astype(np.float32)
    sharpened_synth = upscaled_synth.filter(
        ImageFilter.UnsharpMask(radius=1.15, percent=52, threshold=2)
    )
    sharp_np = np.asarray(sharpened_synth, dtype=np.float32)
    clamped_sharp = np.clip(sharp_np, up_np - 14.0, up_np + 14.0)
    highlight_guard = np.clip((242.0 - up_lab_l) / 8.0, 0.0, 1.0)[:, :, None]
    protected_sharp = up_np + (clamped_sharp - up_np) * highlight_guard
    synth_hd_np = np.where(alpha_hd > 0.55, protected_sharp, up_np)

    # 4. Subtle VAE boundary luminance harmonization in LAB L-only (vanishes on core alpha == 1.0)
    synth_hd_np = _harmonize_vae_boundary_luminance(synth_hd_np, hd_orig_np, alpha_hd_2d)

    # 4b. Soft LAB A/B chroma drift guard against normalized garment reference (L luminance untouched!)
    if garment_ref_rgb is not None and chroma_guard_strength > 0.0:
        synth_hd_np = _calibrate_garment_chroma_lab(
            synth_hd_np,
            garment_ref_rgb,
            alpha_hd_2d,
            strength=chroma_guard_strength,
        )

    # 5. Single-alpha HD blend against original 768x1024 portrait (eliminates alpha^2 haze!)
    final_np = np.clip(
        synth_hd_np * alpha_hd + hd_orig_np * (1.0 - alpha_hd),
        0.0,
        255.0,
    ).astype(np.uint8)
    final_pil = Image.fromarray(final_np, mode="RGB")
    return _encode_clean_webp_strip_metadata(final_pil, quality=webp_quality)


LOW_RANK_SMOKE_LORA_MAX_RANK = 4
LOW_RANK_SMOKE_LORA_SCALE_CAP = 0.20
DEFAULT_LORA_MAX_EFFECTIVE_MULTIPLIER = 1.0
GARMENT_STARVED_LOSS_WEIGHT_THRESHOLD = 0.25
GARMENT_STARVED_LORA_MAX_EFFECTIVE_MULTIPLIER = 0.60


def _parse_lora_adapter_metadata(meta: dict[str, str]) -> dict[str, Any]:
    raw_adapter_meta = meta.get("lora_adapter_metadata")
    if not raw_adapter_meta:
        return {}
    try:
        parsed = json.loads(raw_adapter_meta)
        return parsed if isinstance(parsed, dict) else {}
    except Exception:
        return {}


def _extract_lora_alpha_and_peft_scaling(
    lora_rank: int | None,
    meta: dict[str, str],
) -> tuple[float | None, float]:
    """
    Extract `lora_alpha` from `lora_adapter_metadata["unet.lora_alpha"]` or
    `metadata["lora_alpha"]` (fallback `lora_rank` -> `peft_scaling = 1.0`) and compute
    `peft_scaling = lora_alpha / lora_rank` when both `r > 0` and `alpha > 0`, else `1.0`.
    """
    adapter_meta = _parse_lora_adapter_metadata(meta)
    lora_alpha: float | None = None
    for cand in (
        adapter_meta.get("unet.lora_alpha"),
        adapter_meta.get("lora_alpha"),
        meta.get("lora_alpha"),
        meta.get("alpha"),
        meta.get("ss_network_alpha"),
    ):
        if cand is not None:
            try:
                val = float(str(cand).strip())
                if val > 0.0:
                    lora_alpha = val
                    break
            except (TypeError, ValueError):
                pass

    if lora_alpha is None and lora_rank is not None and lora_rank > 0:
        lora_alpha = float(lora_rank)

    if lora_rank is not None and lora_rank > 0 and lora_alpha is not None and lora_alpha > 0.0:
        peft_scaling = float(lora_alpha) / float(lora_rank)
    else:
        peft_scaling = 1.0
    return lora_alpha, peft_scaling


def inspect_safetensors_lora_header(lora_path: str | Path) -> tuple[int | None, dict[str, str]]:
    """
    Read ONLY the JSON header of a `.safetensors` LoRA checkpoint (< 0.2 ms, zero tensor RAM)
    to extract `(lora_rank, metadata)`. Parses both top-level `__metadata__` and nested
    `lora_adapter_metadata` JSON (e.g. `unet.r`, `unet.lora_alpha`), computes `peft_scaling`
    (`alpha / r` fallback `1.0`), and falls back to inspecting `lora_A`/`lora_down` tensor
    shapes in the header if `lora_rank` is absent from metadata.
    """
    p = Path(lora_path)
    if not p.is_file() or p.suffix.lower() != ".safetensors":
        return None, {}
    try:
        with p.open("rb") as fh:
            len_bytes = fh.read(8)
            if len(len_bytes) < 8:
                return None, {}
            header_len = int(struct.unpack("<Q", len_bytes)[0])
            if header_len <= 0 or header_len > 16 * 1024 * 1024:
                return None, {}
            raw_hdr = fh.read(header_len)
            if len(raw_hdr) < header_len:
                return None, {}
        header = json.loads(raw_hdr.decode("utf-8"))
        if not isinstance(header, dict):
            return None, {}
        raw_meta = header.get("__metadata__")
        meta: dict[str, str] = (
            {str(k): str(v) for k, v in raw_meta.items()}
            if isinstance(raw_meta, dict)
            else {}
        )
        adapter_meta = _parse_lora_adapter_metadata(meta)

        lora_rank: int | None = None
        for cand_rank in (
            adapter_meta.get("unet.r"),
            adapter_meta.get("r"),
            adapter_meta.get("lora_rank"),
            meta.get("lora_rank"),
            meta.get("rank"),
            meta.get("r"),
            meta.get("ss_network_dim"),
        ):
            if cand_rank is not None:
                try:
                    r_val = int(float(str(cand_rank).strip()))
                    if r_val > 0:
                        lora_rank = r_val
                        break
                except (TypeError, ValueError):
                    pass

        if lora_rank is None:
            # Fallback: inspect smallest dimension of first LoRA down/A projection tensor
            for tensor_name, tensor_info in header.items():
                if tensor_name == "__metadata__" or not isinstance(tensor_info, dict):
                    continue
                low_name = str(tensor_name).lower()
                if any(tok in low_name for tok in ("lora_a", "lora_down", "lora.down")):
                    shape = tensor_info.get("shape")
                    if isinstance(shape, list) and len(shape) >= 2:
                        dims = [int(d) for d in shape if isinstance(d, int) and d > 0]
                        if dims:
                            lora_rank = min(dims)
                            break

        lora_alpha, peft_scaling = _extract_lora_alpha_and_peft_scaling(lora_rank, meta)
        if lora_alpha is not None and "lora_alpha" not in meta:
            meta["lora_alpha"] = f"{lora_alpha:g}"
        meta["peft_scaling"] = f"{peft_scaling:.6g}"
        return lora_rank, meta
    except Exception as exc:
        logger.debug("Could not inspect safetensors header for %s: %s", p.name, exc)
        return None, {}


def resolve_effective_lora_scale(
    lora_path: str | Path,
    configured_scale: float,
    *,
    max_effective_multiplier: float = DEFAULT_LORA_MAX_EFFECTIVE_MULTIPLIER,
) -> tuple[float, int | None, dict[str, str]]:
    """
    Resolve a safe effective `lora_scale` for diffusers `fuse_lora(lora_scale=...)`:
      1. Extracts `lora_rank` and `lora_alpha` from `lora_adapter_metadata["unet.lora_alpha"]`
         or `metadata["lora_alpha"]` (fallback `lora_rank` -> `peft_scaling = 1.0`).
      2. Enforces `eff_scale <= max_effective_multiplier / peft_scaling` so total effective
         multiplier `eff_scale * peft_scaling` NEVER exceeds `max_effective_multiplier`
         (e.g. `alpha=32, r=16` -> `peft_scaling=2.0` -> `eff_scale <= 0.50` at 1.0x cap).
      3. Preserves the low-rank smoke LoRA guard (`r <= 4` -> `eff_scale <= 0.20`).
      4. Enforces the Garment-Loss-Starvation Guard: if `mask_weighted_loss == "true"` AND
         `garment_loss_weight < 0.25`, logs a clear warning and caps effective multiplier
         `<= 0.60` (`eff_scale <= 0.60 / peft_scaling`, i.e. `<= 0.30` for `alpha/r=2.0`).
    """
    eff_scale = max(0.0, float(configured_scale))
    max_mult = max(0.0, float(max_effective_multiplier))
    lora_rank, meta = inspect_safetensors_lora_header(lora_path)
    lora_alpha, peft_scaling = _extract_lora_alpha_and_peft_scaling(lora_rank, meta)

    # 1) Total effective multiplier cap: eff_scale * peft_scaling <= max_effective_multiplier
    if peft_scaling > 0.0:
        eff_scale = min(eff_scale, max_mult / peft_scaling)

    # 2) Low-rank smoke LoRA guard (r <= 4 -> cap <= 0.20)
    if lora_rank is not None and lora_rank <= LOW_RANK_SMOKE_LORA_MAX_RANK:
        eff_scale = min(eff_scale, LOW_RANK_SMOKE_LORA_SCALE_CAP)

    # 3) Garment-Loss-Starvation Guard (mask_weighted_loss=true AND garment_loss_weight < 0.25)
    mask_weighted = meta.get("mask_weighted_loss", "").strip().lower() == "true"
    garment_loss_weight = 1.0
    raw_glw = meta.get("garment_loss_weight")
    if raw_glw is not None and str(raw_glw).strip() != "":
        try:
            garment_loss_weight = float(str(raw_glw).strip())
        except (TypeError, ValueError):
            garment_loss_weight = 1.0

    if mask_weighted and garment_loss_weight < GARMENT_STARVED_LOSS_WEIGHT_THRESHOLD:
        starved_scale_cap = GARMENT_STARVED_LORA_MAX_EFFECTIVE_MULTIPLIER / max(peft_scaling, 1e-6)
        capped_scale = min(eff_scale, starved_scale_cap)
        logger.warning(
            "Garment-Loss-Starvation Guard triggered for %s "
            "(mask_weighted_loss=true, garment_loss_weight=%.3f < %.2f, rank=%s, alpha=%s, peft_scaling=%.2f): "
            "capping effective multiplier <= %.2fx (lora_scale %.2f -> %.2f).",
            Path(lora_path).name,
            garment_loss_weight,
            GARMENT_STARVED_LOSS_WEIGHT_THRESHOLD,
            lora_rank if lora_rank is not None else "unknown",
            f"{lora_alpha:g}" if lora_alpha is not None else "unknown",
            peft_scaling,
            GARMENT_STARVED_LORA_MAX_EFFECTIVE_MULTIPLIER,
            eff_scale,
            capped_scale,
        )
        eff_scale = capped_scale

    return eff_scale, lora_rank, meta


def _step_diffusion_scheduler(
    scheduler: Any,
    noise_pred: Any,
    timestep: Any,
    latents: Any,
    *,
    generator: Any = None,
) -> Any:
    """
    Step either `DPMSolverMultistepScheduler` (which does NOT accept `eta`) or deterministic
    `DDIMScheduler` (strictly `eta=0.0`, NEVER noisy `eta=1.0`!) by inspecting `scheduler.step`.
    """
    params = inspect.signature(scheduler.step).parameters
    kwargs: dict[str, Any] = {}
    if "eta" in params:
        kwargs["eta"] = 0.0
    if "generator" in params and generator is not None:
        kwargs["generator"] = generator
    if "return_dict" in params:
        kwargs["return_dict"] = False
    out = scheduler.step(noise_pred, timestep, latents, **kwargs)
    return out[0] if isinstance(out, tuple) else getattr(out, "prev_sample", out)


class CatVtonLocal4GbEngine:
    """
    100% Self-Hosted Offline 4 GB VRAM CatVTON + TryVibe LoRA Inference Engine.
    Engineered specifically for NVIDIA RTX 3050 Ti Laptop GPU (4 GB VRAM):
      - `local_files_only=True` (ZERO external network or 3rd-party API calls)
      - `torch.float16`
      - `pipe.enable_attention_slicing("max")`
      - `pipe.enable_vae_slicing()`
      - `pipe.enable_vae_tiling()`
      - `pipe.enable_sequential_cpu_offload()` when VRAM <= 4.5 GB (or `enable_model_cpu_offload()`)
      - `torch.inference_mode()`
      - `512x680` inference -> feathered face/background restore -> Lanczos upscale `768x1024`
      - 60s Idle Auto-Unload Watchdog freeing GPU VRAM + System RAM automatically
      - ZERO fake 2D/3D overlay fallback when weights/CUDA are missing!
    """

    def __init__(
        self,
        settings: WorkerSettings | None = None,
        *,
        mask_generator: OfflineAgnosticMaskGenerator | None = None,
    ) -> None:
        self.settings = settings or get_worker_settings()
        self.mask_generator = mask_generator or OfflineAgnosticMaskGenerator(
            segformer_onnx_path=self.settings.resolved_segformer_onnx_path,
            dilation_px=self.settings.local_vton_mask_dilation_px,
        )
        self._state_lock = threading.Lock()
        self._gpu_lock = asyncio.Lock()
        self._jobs_lock = threading.Lock()
        self._job_progress: OrderedDict[str, dict[str, Any]] = OrderedDict()
        self._cancel_events: OrderedDict[str, tuple[threading.Event, float]] = OrderedDict()
        self._pipe: Any = None
        self._lora_loaded: bool = False
        self._last_used_at: float = 0.0
        self._watchdog_task: asyncio.Task[None] | None = None
        self._watchdog_stop_event: asyncio.Event | None = None

    def _prune_jobs_locked(self, now: float) -> None:
        """Evict stale completed/cancelled/failed entries and enforce bounded 64-job cap."""
        stale_ids = [
            jid
            for jid, entry in self._job_progress.items()
            if entry.get("status") not in ("queued", "running")
            and (now - float(entry.get("_updated_at", 0.0))) > JOB_REGISTRY_TTL_SECONDS
        ]
        for jid in stale_ids:
            self._job_progress.pop(jid, None)
            self._cancel_events.pop(jid, None)

        stale_cancel_ids = [
            jid
            for jid, (_ev, ts) in self._cancel_events.items()
            if jid not in self._job_progress and (now - ts) > JOB_REGISTRY_TTL_SECONDS
        ]
        for jid in stale_cancel_ids:
            self._cancel_events.pop(jid, None)

        while len(self._job_progress) > JOB_REGISTRY_MAX_ENTRIES:
            evict_id = next(
                (
                    jid
                    for jid, entry in self._job_progress.items()
                    if entry.get("status") not in ("queued", "running")
                ),
                None,
            )
            if evict_id is None:
                evict_id = next(iter(self._job_progress))
            self._job_progress.pop(evict_id, None)
            self._cancel_events.pop(evict_id, None)

        while len(self._cancel_events) > JOB_REGISTRY_MAX_ENTRIES:
            evict_cid = next(
                (cid for cid in self._cancel_events if cid not in self._job_progress),
                next(iter(self._cancel_events)),
            )
            self._cancel_events.pop(evict_cid, None)

    def _register_job(self, job_id: str, *, total_steps: int) -> threading.Event:
        now = time.monotonic()
        with self._jobs_lock:
            self._prune_jobs_locked(now)
            existing_pair = self._cancel_events.get(job_id)
            if existing_pair is not None:
                cancel_ev = existing_pair[0]
                self._cancel_events[job_id] = (cancel_ev, now)
                self._cancel_events.move_to_end(job_id)
            else:
                cancel_ev = threading.Event()
                self._cancel_events[job_id] = (cancel_ev, now)

            if cancel_ev.is_set():
                status_val = "cancelled"
                stage_val = "cancelled"
                msg_val = "Phiên thử đồ AI đã được hủy."
            else:
                status_val = "queued"
                stage_val = "queued"
                msg_val = "Đang chờ GPU sẵn sàng..."

            self._job_progress[job_id] = {
                "jobId": job_id,
                "status": status_val,
                "stage": stage_val,
                "progressPct": 45 if not cancel_ev.is_set() else 0,
                "step": 0,
                "totalSteps": max(1, int(total_steps)),
                "message": msg_val,
                "_updated_at": now,
            }
            self._job_progress.move_to_end(job_id)
            return cancel_ev

    def _update_job_progress(
        self,
        job_id: str | None,
        *,
        status: str,
        stage: str,
        progress_pct: int,
        step: int,
        total_steps: int,
        message: str,
    ) -> None:
        if not job_id:
            return
        now = time.monotonic()
        with self._jobs_lock:
            self._job_progress[job_id] = {
                "jobId": job_id,
                "status": status,
                "stage": stage,
                "progressPct": max(0, min(100, int(progress_pct))),
                "step": max(0, int(step)),
                "totalSteps": max(1, int(total_steps)),
                "message": str(message),
                "_updated_at": now,
            }
            self._job_progress.move_to_end(job_id)
            self._prune_jobs_locked(now)

    def get_job_progress(self, job_id: str) -> dict[str, Any] | None:
        """Return live public progress snapshot for `job_id`, or `None` if unknown."""
        cleaned = (job_id or "").strip()
        if not cleaned:
            return None
        now = time.monotonic()
        with self._jobs_lock:
            self._prune_jobs_locked(now)
            entry = self._job_progress.get(cleaned)
            if entry is None:
                return None
            return {
                "jobId": str(entry["jobId"]),
                "status": str(entry["status"]),
                "stage": str(entry["stage"]),
                "progressPct": int(entry["progressPct"]),
                "step": int(entry["step"]),
                "totalSteps": int(entry["totalSteps"]),
                "message": str(entry["message"]),
            }

    def cancel_job(self, job_id: str) -> dict[str, Any]:
        """Cooperatively cancel an in-flight or queued synthesis job by `job_id`."""
        cleaned = (job_id or "").strip()
        now = time.monotonic()
        with self._jobs_lock:
            existing_pair = self._cancel_events.get(cleaned)
            if existing_pair is not None:
                cancel_ev = existing_pair[0]
            else:
                cancel_ev = threading.Event()
            cancel_ev.set()
            if cleaned:
                self._cancel_events[cleaned] = (cancel_ev, now)
                self._cancel_events.move_to_end(cleaned)
                entry = self._job_progress.get(cleaned)
                if entry is not None and entry.get("status") not in ("completed", "failed"):
                    entry["status"] = "cancelled"
                    entry["stage"] = "cancelled"
                    entry["message"] = "Phiên thử đồ AI đã được hủy."
                    entry["_updated_at"] = now
                    self._job_progress.move_to_end(cleaned)
            self._prune_jobs_locked(now)
        logger.info("Cooperative cancellation requested for job_id=%s.", cleaned or "<empty>")
        return {"jobId": cleaned, "cancelled": True}

    def _check_cancelled(
        self,
        job_id: str | None,
        cancel_event: threading.Event | None,
        *,
        stage: str,
    ) -> None:
        if cancel_event is not None and cancel_event.is_set():
            raise TryOnJobCancelledError(job_id=job_id, stage=stage)

    def prewarm_cpu_onnx_sessions(self) -> dict[str, Any]:
        """
        Warm SegFormer ONNX and SPAN-2x ONNX sessions strictly on CPU (0 MB GPU VRAM)
        so cold mask generation and HD upscaling drop to warm latency immediately.
        """
        started = time.perf_counter()
        segformer_warmed = False
        upscaler_warmed = False

        try:
            sess = self.mask_generator._ensure_ort_session()
            segformer_warmed = sess is not None
        except Exception as exc:
            logger.warning("Startup SegFormer ONNX prewarm skipped: %s", exc)

        try:
            upscaler_backend, upscaler_onnx_path = self.resolve_upscaler_backend()
            if upscaler_backend == "span2x_onnx" and upscaler_onnx_path is not None:
                loaded = _get_upscaler_ort_session(upscaler_onnx_path)
                upscaler_warmed = loaded is not None
        except Exception as exc:
            logger.warning("Startup SPAN-2x ONNX prewarm skipped: %s", exc)

        latency_ms = max(1, int(round((time.perf_counter() - started) * 1000)))
        logger.info(
            "Startup CPU ONNX prewarm finished in %d ms (segformer=%s, upscaler=%s, 0 MB GPU VRAM).",
            latency_ms,
            segformer_warmed,
            upscaler_warmed,
        )
        return {
            "segformerWarmed": segformer_warmed,
            "upscalerWarmed": upscaler_warmed,
            "latencyMs": latency_ms,
        }

    @property
    def pipeline_loaded(self) -> bool:
        return self._pipe is not None

    @property
    def lora_loaded(self) -> bool:
        return self._lora_loaded

    @property
    def last_used_at(self) -> float:
        return self._last_used_at

    @staticmethod
    def _has_sd15_inpaint_weights(sd15_dir: Path) -> bool:
        if not sd15_dir.is_dir():
            return False
        has_index = (sd15_dir / "model_index.json").is_file()
        has_unet = (sd15_dir / "unet").is_dir()
        has_vae = (sd15_dir / "vae").is_dir()
        return has_index and has_unet and has_vae

    @staticmethod
    def _find_catvton_checkpoint(catvton_dir: Path) -> Path | None:
        if catvton_dir.is_file() and catvton_dir.suffix.lower() in (".safetensors", ".bin", ".pt"):
            return catvton_dir
        if not catvton_dir.is_dir():
            return None
        for pattern in ("*.safetensors", "*attention*.bin", "*.bin", "*.pt"):
            matches = sorted(catvton_dir.rglob(pattern))
            if matches:
                return matches[0]
        return None

    @staticmethod
    def _probe_cuda_device() -> tuple[bool, str, int, int]:
        """Return `(cuda_available, gpu_name, vram_total_mb, vram_free_mb)` safely without requiring torch."""
        if importlib.util.find_spec("torch") is None:
            return False, "CPU (PyTorch CUDA not installed in this venv)", 0, 0
        try:
            import torch  # type: ignore[import-not-found]

            if not torch.cuda.is_available():
                return False, "CPU (CUDA device unavailable)", 0, 0
            idx = torch.cuda.current_device()
            props = torch.cuda.get_device_properties(idx)
            gpu_name = str(getattr(props, "name", "NVIDIA CUDA GPU"))
            total_mb = int(props.total_memory // (1024 * 1024))
            try:
                free_bytes, total_bytes = torch.cuda.mem_get_info(idx)
                free_mb = int(free_bytes // (1024 * 1024))
                total_mb = int(total_bytes // (1024 * 1024))
            except Exception:
                free_mb = max(0, total_mb - int(torch.cuda.memory_allocated(idx) // (1024 * 1024)))
            return True, gpu_name, total_mb, free_mb
        except Exception as exc:
            return False, f"CUDA probe error ({exc.__class__.__name__})", 0, 0

    @staticmethod
    def _probe_mps_device() -> tuple[bool, str, int, int]:
        """Return `(mps_available, gpu_name, vram_total_mb, vram_free_mb)` for Apple Silicon Metal (MPS)."""
        if sys.platform != "darwin":
            return False, "CPU (Apple Silicon MPS is macOS only)", 0, 0
        if importlib.util.find_spec("torch") is None:
            return False, "CPU (PyTorch MPS not installed in this venv)", 0, 0
        try:
            import torch  # type: ignore[import-not-found]

            mps_backend = getattr(getattr(torch, "backends", None), "mps", None)
            if mps_backend is None or not (
                bool(mps_backend.is_available()) and bool(mps_backend.is_built())
            ):
                return False, "CPU (Apple Silicon MPS unavailable)", 0, 0

            gpu_name = "Apple Silicon MPS (arm64 Unified Memory)"
            rec_mb = MPS_STAGING_VRAM_CAP_MB
            mps_mod = getattr(torch, "mps", None)
            if mps_mod is not None and hasattr(mps_mod, "recommended_max_memory"):
                try:
                    rec_bytes = int(mps_mod.recommended_max_memory())
                    if rec_bytes > 0:
                        rec_mb = max(1024, int(rec_bytes // (1024 * 1024)))
                except Exception:
                    rec_mb = MPS_STAGING_VRAM_CAP_MB

            # Cap reported staging budget at 4096 MB so explicit Stage A/B/C staging stays active on 16 GB RAM
            safe_total_mb = min(rec_mb, MPS_STAGING_VRAM_CAP_MB)
            allocated_mb = 0
            if mps_mod is not None and hasattr(mps_mod, "current_allocated_memory"):
                try:
                    allocated_mb = int(mps_mod.current_allocated_memory() // (1024 * 1024))
                except Exception:
                    allocated_mb = 0
            safe_free_mb = max(0, safe_total_mb - allocated_mb)
            return True, gpu_name, safe_total_mb, safe_free_mb
        except Exception as exc:
            return False, f"MPS probe error ({exc.__class__.__name__})", 0, 0

    @classmethod
    def _probe_accelerator_device(
        cls,
        preferred_device: str = "auto",
    ) -> tuple[bool, bool, str, str, int, int]:
        """
        Probe GPU accelerators in priority order: NVIDIA `cuda` -> Apple Silicon `mps` -> `cpu`.
        Respects `LOCAL_VTON_DEVICE` (`auto|cuda|mps|cpu`) and delegates CUDA checks to
        `_probe_cuda_device()` so existing unit test mocks stay 100% compatible.
        Returns `(cuda_ok, mps_ok, device_backend, gpu_name, vram_total_mb, vram_free_mb)`.
        """
        pref = (preferred_device or "auto").strip().lower()
        if pref not in ("auto", "cuda", "mps", "cpu"):
            pref = "auto"

        if pref == "cpu":
            return False, False, "cpu", "CPU (forced via LOCAL_VTON_DEVICE=cpu)", 0, 0

        if pref in ("auto", "cuda"):
            cuda_ok, cuda_name, cuda_total_mb, cuda_free_mb = cls._probe_cuda_device()
            if cuda_ok:
                return True, False, "cuda", cuda_name, cuda_total_mb, cuda_free_mb
            if pref == "cuda":
                return False, False, "cpu", cuda_name, cuda_total_mb, cuda_free_mb

        if pref in ("auto", "mps"):
            mps_ok, mps_name, mps_total_mb, mps_free_mb = cls._probe_mps_device()
            if mps_ok:
                return False, True, "mps", mps_name, mps_total_mb, mps_free_mb
            if pref == "mps":
                return False, False, "cpu", mps_name, 0, 0

        if importlib.util.find_spec("torch") is None:
            return False, False, "cpu", "CPU (PyTorch not installed in this venv)", 0, 0
        return False, False, "cpu", "CPU (CUDA/MPS device unavailable)", 0, 0

    def _resolve_torch_device(
        self,
        torch_mod: Any,
        readiness: WorkerReadinessSnapshot | None = None,
    ) -> Any:
        """Resolve runtime `torch.device` respecting `local_vton_device` and readiness snapshot."""
        pref = (self.settings.local_vton_device or "auto").strip().lower()
        if pref == "cpu":
            return torch_mod.device("cpu")

        mps_backend = getattr(getattr(torch_mod, "backends", None), "mps", None)
        mps_ready = bool(
            sys.platform == "darwin"
            and mps_backend is not None
            and mps_backend.is_available()
            and mps_backend.is_built()
        )
        cuda_ready = bool(torch_mod.cuda.is_available())

        if pref == "cuda":
            return torch_mod.device("cuda" if cuda_ready else "cpu")
        if pref == "mps":
            return torch_mod.device("mps" if mps_ready else "cpu")

        # Auto mode: honor explicit readiness backend first (preserves mocked CUDA tests on macOS)
        if readiness is not None:
            if readiness.cuda_available and not readiness.mps_available:
                return torch_mod.device("cuda" if cuda_ready else "cpu")
            if readiness.mps_available and not readiness.cuda_available:
                return torch_mod.device("mps" if mps_ready else "cpu")

        if cuda_ready:
            return torch_mod.device("cuda")
        if mps_ready:
            return torch_mod.device("mps")
        return torch_mod.device("cpu")

    def _resolve_effective_steps(
        self,
        *,
        device_type: str,
        steps: int | None = None,
        quality_mode: str | None = None,
    ) -> int:
        """
        Resolve effective denoising steps:
          - Explicit `steps` always wins.
          - On Apple Silicon `mps`: `fast` -> 8 steps, `hd`/default -> 16 steps.
          - On NVIDIA `cuda` / `cpu`: `fast` -> 8 steps, `hd`/default -> 20 steps.
        """
        if steps is not None and int(steps) > 0:
            return int(steps)
        qm = (quality_mode or "").strip().lower()
        if device_type == "mps":
            return MPS_DEFAULT_FAST_STEPS if qm == "fast" else MPS_DEFAULT_HD_STEPS
        if qm == "fast":
            return int(self.settings.local_vton_fast_steps)
        if qm == "hd":
            return int(self.settings.local_vton_hd_steps)
        return int(self.settings.local_vton_steps)

    @staticmethod
    def _build_fast_guide(
        *,
        person: Image.Image,
        garment: Image.Image,
        mask_result: MaskGenerationResult,
        pose_landmarks: list[dict[str, Any]] | dict[str, Any] | None,
        scheduler: Any,
    ) -> tuple[Image.Image, MaskGenerationResult] | None:
        """Flat photo laid on the customer's pose, with the mask that goes with it, or None when in doubt."""
        if (
            not pose_landmarks
            or mask_result.parse_map is None
            or "timesteps" not in inspect.signature(scheduler.set_timesteps).parameters
        ):
            return None
        try:
            guide = build_garment_guide(
                person=np.asarray(person),
                garment=np.asarray(garment),
                mask=mask_result.binary_mask,
                parse=mask_result.parse_map,
                pose=OfflineAgnosticMaskGenerator._parse_pose_landmarks_px(
                    pose_landmarks, person.width, person.height
                ),
                cloth_type=mask_result.cloth_type,
            )
        except Exception as exc:
            logger.warning("Garment guide failed (%s: %s); rendering without it.", exc.__class__.__name__, exc)
            return None
        if guide is None:
            return None
        picture, area = guide
        edge = cv2.GaussianBlur(area.astype(np.float32) / 255.0, (0, 0), sigmaX=2.5)
        mask_result = replace(
            mask_result,
            binary_mask=area,
            soft_mask=np.minimum(mask_result.soft_mask, edge),
            mask_pil=Image.fromarray(area, mode="L"),
        )
        return Image.fromarray(picture), mask_result

    @staticmethod
    def _empty_accelerator_cache(torch_mod: Any, device_type: str) -> None:
        try:
            if device_type == "cuda" and torch_mod.cuda.is_available():
                torch_mod.cuda.empty_cache()
            elif device_type == "mps":
                mps_mod = getattr(torch_mod, "mps", None)
                if mps_mod is not None and hasattr(mps_mod, "empty_cache"):
                    mps_mod.empty_cache()
        except Exception:
            pass

    @staticmethod
    def _sample_mps_memory_mb(torch_mod: Any) -> tuple[int, int]:
        """Return `(current_allocated_mb, driver_allocated_mb)` on Apple Silicon MPS safely."""
        alloc_mb = 0
        driver_mb = 0
        mps_mod = getattr(torch_mod, "mps", None)
        if mps_mod is None:
            return 0, 0
        try:
            if hasattr(mps_mod, "current_allocated_memory"):
                alloc_mb = int(mps_mod.current_allocated_memory() // (1024 * 1024))
        except Exception:
            alloc_mb = 0
        try:
            if hasattr(mps_mod, "driver_allocated_memory"):
                driver_mb = int(mps_mod.driver_allocated_memory() // (1024 * 1024))
        except Exception:
            driver_mb = 0
        return alloc_mb, driver_mb

    def inspect_readiness(self) -> WorkerReadinessSnapshot:
        """Inspect CUDA/MPS availability, memory budget, and local offline weights."""
        (
            cuda_ok,
            mps_ok,
            device_backend,
            gpu_name,
            vram_total_mb,
            vram_free_mb,
        ) = self._probe_accelerator_device(self.settings.local_vton_device)
        missing: list[str] = []

        if importlib.util.find_spec("torch") is None:
            missing.append("python-package:torch (install in .project-data/vton-worker-venv)")
        elif not (cuda_ok or mps_ok):
            if sys.platform == "darwin":
                missing.append("gpu-runtime:mps (Apple Silicon MPS unavailable)")
            else:
                missing.append("gpu-runtime:cuda (NVIDIA CUDA GPU unavailable)")

        if importlib.util.find_spec("diffusers") is None:
            missing.append("python-package:diffusers>=0.30.0")

        sd15_dir = self.settings.resolved_sd15_inpaint_dir
        sd15_ok = self._has_sd15_inpaint_weights(sd15_dir)
        if not sd15_ok:
            missing.append(f"sd15-inpainting:{sd15_dir}")

        catvton_dir = self.settings.resolved_catvton_dir
        catvton_ckpt = self._find_catvton_checkpoint(catvton_dir)
        catvton_ok = catvton_ckpt is not None
        if not catvton_ok:
            missing.append(f"catvton-attn:{catvton_dir}")

        lora_path = self.settings.resolved_lora_path
        lora_enabled = bool(self.settings.local_vton_enable_lora)
        if not lora_enabled or float(self.settings.local_vton_lora_scale) <= 0.0:
            lora_mode = "disabled_base_catvton"
        elif self._lora_loaded:
            lora_mode = "active_fused"
        elif lora_path.is_file():
            lora_mode = "configured_pending_load"
        else:
            lora_mode = "not_found_base_catvton"

        if lora_enabled and not lora_path.is_file():
            missing.append(f"tryvibe-lora(optional):{lora_path}")

        segformer_ready = self.mask_generator.segformer_onnx_ready
        if not self.mask_generator.segformer_onnx_file_exists:
            missing.append(f"segformer-onnx(optional):{self.settings.resolved_segformer_onnx_path}")

        diffusers_ok = importlib.util.find_spec("diffusers") is not None
        weights_ready = bool((cuda_ok or mps_ok) and diffusers_ok and sd15_ok and catvton_ok)
        upscaler_backend, _ = self.resolve_upscaler_backend()
        depth_backend = self.resolve_depth_backend()

        return WorkerReadinessSnapshot(
            ok=True,
            mode="SELF_HOSTED_OFFLINE",
            gpu_name=gpu_name,
            vram_total_mb=vram_total_mb,
            vram_free_mb=vram_free_mb,
            cuda_available=cuda_ok,
            mps_available=mps_ok,
            device_backend=device_backend,
            weights_ready=weights_ready,
            pipeline_loaded=self.pipeline_loaded,
            lora_loaded=self._lora_loaded,
            segformer_onnx_ready=segformer_ready,
            infer_resolution=self.settings.infer_resolution_label,
            idle_unload_seconds=int(self.settings.local_vton_idle_unload_seconds),
            missing_artifacts=missing,
            motion_reel_ready=True,
            upscaler_backend=upscaler_backend,
            depth_backend=depth_backend,
            lora_enabled=lora_enabled,
            lora_mode=lora_mode,
        )

    def resolve_upscaler_backend(self) -> tuple[str, Path | None]:
        """Resolve active HD upscaler backend (`'span2x_onnx'` vs `'lanczos'`) without GPU VRAM risk."""
        mode = (self.settings.local_vton_upscaler or "auto").strip().lower()
        if mode == "lanczos":
            return "lanczos", None
        onnx_path = self.settings.resolved_upscaler_onnx_path
        if (
            mode in ("auto", "span2x_onnx")
            and onnx_path.is_file()
            and importlib.util.find_spec("onnxruntime") is not None
        ):
            return "span2x_onnx", onnx_path
        return "lanczos", None

    def resolve_depth_backend(self) -> str:
        """Resolve active 2.5D motion reel depth backend (`'depth_anything_v2_onnx'` vs `'segformer_silhouette_2_5d'`)."""
        depth_path = self.settings.resolved_depth_onnx_path
        if depth_path.is_file() and importlib.util.find_spec("onnxruntime") is not None:
            return "depth_anything_v2_onnx"
        return "segformer_silhouette_2_5d"

    def _ensure_pipeline_loaded(self) -> Any:
        """
        Lazy-load SD 1.5 Inpainting + CatVTON self-attention weights + TryVibe LoRA
        strictly from local D: drive (`local_files_only=True`) with mandatory 4 GB VRAM optimizations.
        """
        with self._state_lock:
            if self._pipe is not None:
                self._last_used_at = time.monotonic()
                return self._pipe

            readiness = self.inspect_readiness()
            if not readiness.weights_ready:
                raise LocalVtonWeightsNotInstalledError(readiness.missing_artifacts)

            import torch  # type: ignore[import-not-found]
            from diffusers import (  # type: ignore[import-not-found]
                AutoencoderKL,
                DDIMScheduler,
                DPMSolverMultistepScheduler,
                StableDiffusionInpaintPipeline,
            )

            _configure_cuda_math_flags(torch)
            device = self._resolve_torch_device(torch, readiness)
            unet_dtype = torch.float16 if device.type in ("cuda", "mps") else torch.float32
            vae_dtype = (
                torch.float32
                if (device.type == "mps" and self.settings.local_vton_mps_vae_fp32)
                else unet_dtype
            )

            sd15_dir = self.settings.resolved_sd15_inpaint_dir
            vae_mse_dir = sd15_dir.parent / "sd-vae-ft-mse"
            catvton_ckpt = self._find_catvton_checkpoint(self.settings.resolved_catvton_dir)
            lora_path = self.settings.resolved_lora_path

            logger.info(
                "Lazy-loading 100%% offline CatVTON pipeline from %s (backend=%s, GPU=%s, mem=%d MB, unet=%s, vae=%s).",
                sd15_dir,
                device.type,
                readiness.gpu_name,
                readiness.vram_total_mb,
                unet_dtype,
                vae_dtype,
            )

            # Skip unused 234.7 MB CLIP text_encoder/tokenizer/feature_extractor (CatVTON bypasses attn2)
            pipe_kwargs: dict[str, Any] = {
                "torch_dtype": unet_dtype,
                "text_encoder": None,
                "tokenizer": None,
                "feature_extractor": None,
                "safety_checker": None,
                "requires_safety_checker": False,
                "local_files_only": True,
            }
            loaded_external_vae = False
            if (vae_mse_dir / "config.json").is_file() and (
                (vae_mse_dir / "diffusion_pytorch_model.safetensors").is_file()
                or (vae_mse_dir / "diffusion_pytorch_model.bin").is_file()
            ):
                pipe_kwargs["vae"] = AutoencoderKL.from_pretrained(
                    str(vae_mse_dir),
                    torch_dtype=vae_dtype,
                    local_files_only=True,
                )
                loaded_external_vae = True
                logger.info(
                    "Loaded local official CatVTON VAE (sd-vae-ft-mse, dtype=%s) from %s.",
                    vae_dtype,
                    vae_mse_dir,
                )

            pipe = StableDiffusionInpaintPipeline.from_pretrained(
                str(sd15_dir),
                **pipe_kwargs,
            )
            if not loaded_external_vae and vae_dtype != unet_dtype and hasattr(pipe, "vae") and pipe.vae is not None:
                pipe.vae.to(dtype=vae_dtype)
            sched_mode = (self.settings.local_vton_scheduler or "dpmpp_karras").strip().lower()
            if sched_mode == "dpmpp_karras":
                if device.type == "mps":
                    # On Apple Silicon Metal (`mps` fp16 UNet), 1st-order `dpmsolver++` (`solver_order=1`,
                    # `use_karras_sigmas=False`) eliminates 2nd-order finite-difference black honeycomb dots
                    # on shorts while keeping `dpmsolver++` data-prediction stability on bright white shirts!
                    pipe.scheduler = DPMSolverMultistepScheduler.from_config(
                        pipe.scheduler.config,
                        algorithm_type="dpmsolver++",
                        solver_order=1,
                        use_karras_sigmas=False,
                    )
                    logger.info("Configured 1st-order DPMSolverMultistepScheduler (dpmsolver++, solver_order=1) for MPS.")
                else:
                    pipe.scheduler = DPMSolverMultistepScheduler.from_config(
                        pipe.scheduler.config,
                        algorithm_type="dpmsolver++",
                        use_karras_sigmas=True,
                    )
                    logger.info("Configured DPMSolverMultistepScheduler (dpmsolver++ + Karras sigmas).")
            else:
                pipe.scheduler = DDIMScheduler.from_config(pipe.scheduler.config)
                logger.info("Configured deterministic DDIMScheduler (eta=0.0).")

            # Mandatory 4 GB VRAM optimizations BEFORE overriding attn2 with SkipAttnProcessor
            if hasattr(pipe, "enable_attention_slicing"):
                pipe.enable_attention_slicing("max")
            if hasattr(pipe, "enable_vae_slicing"):
                pipe.enable_vae_slicing()
            elif hasattr(pipe, "vae") and hasattr(pipe.vae, "enable_slicing"):
                pipe.vae.enable_slicing()
            if hasattr(pipe, "enable_vae_tiling"):
                pipe.enable_vae_tiling()
            elif hasattr(pipe, "vae") and hasattr(pipe.vae, "enable_tiling"):
                pipe.vae.enable_tiling()

            # Inject local CatVTON self-attention weights into UNet (official 16 attn1 blocks + SkipAttnProcessor on attn2)
            if catvton_ckpt is not None:
                if catvton_ckpt.suffix.lower() == ".safetensors":
                    from safetensors.torch import load_file as load_safetensors  # type: ignore[import-not-found]

                    attn_state = load_safetensors(str(catvton_ckpt), device="cpu")
                else:
                    attn_state = torch.load(str(catvton_ckpt), map_location="cpu", weights_only=True)

                if isinstance(attn_state, dict):
                    state_dict = attn_state.get("state_dict", attn_state)
                    first_key = next(iter(state_dict.keys()), "")
                    if first_key and first_key.split(".", 1)[0].isdigit():
                        # Official zhengchong/CatVTON format: numeric prefixes [0, 8, ..., 120]
                        # matching the 16 BasicTransformerBlock.attn1 modules in UNet module order.
                        prefixes = sorted({int(k.split(".", 1)[0]) for k in state_dict.keys()})
                        attn1_modules = [
                            (name, mod)
                            for name, mod in pipe.unet.named_modules()
                            if name.endswith(".attn1") and hasattr(mod, "to_q")
                        ]
                        loaded_tensors = 0
                        if len(prefixes) == len(attn1_modules):
                            for prefix, (mod_name, mod) in zip(prefixes, attn1_modules):
                                sub_sd = {
                                    k.split(".", 1)[1]: v
                                    for k, v in state_dict.items()
                                    if k.startswith(f"{prefix}.")
                                }
                                if (
                                    "to_q.weight" in sub_sd
                                    and tuple(sub_sd["to_q.weight"].shape) != tuple(mod.to_q.weight.shape)
                                ):
                                    raise RuntimeError(
                                        f"CatVTON attention shape mismatch at {mod_name}: "
                                        f"{tuple(sub_sd['to_q.weight'].shape)} vs {tuple(mod.to_q.weight.shape)}"
                                    )
                                mod.load_state_dict(sub_sd, strict=True)
                                loaded_tensors += len(sub_sd)

                            # Official CatVTON: bypass cross-attention (attn2) so spatial garment concat dominates cleanly
                            class _CatVtonSkipAttnProcessor:
                                def __call__(
                                    self,
                                    attn: Any,
                                    hidden_states: Any,
                                    encoder_hidden_states: Any = None,
                                    attention_mask: Any = None,
                                    temb: Any = None,
                                    *args: Any,
                                    **kwargs: Any,
                                ) -> Any:
                                    return hidden_states

                            from diffusers.models.attention_processor import AttnProcessor2_0  # type: ignore[import-not-found]

                            attn_procs = dict(pipe.unet.attn_processors)
                            for proc_name in list(attn_procs.keys()):
                                if proc_name.endswith("attn2.processor"):
                                    attn_procs[proc_name] = _CatVtonSkipAttnProcessor()
                                elif proc_name.endswith("attn1.processor"):
                                    attn_procs[proc_name] = AttnProcessor2_0()
                            pipe.unet.set_attn_processor(attn_procs)
                            logger.info(
                                "Loaded %d/%d CatVTON self-attention tensors across %d attn1 blocks (%s).",
                                loaded_tensors,
                                len(state_dict),
                                len(attn1_modules),
                                catvton_ckpt.name,
                            )
                        else:
                            pipe.unet.load_state_dict(state_dict, strict=False)
                            logger.warning(
                                "CatVTON block count mismatch (%d vs %d); fell back to non-strict UNet load.",
                                len(prefixes),
                                len(attn1_modules),
                            )
                    else:
                        pipe.unet.load_state_dict(state_dict, strict=False)
                        logger.info("Loaded local CatVTON checkpoint: %s", catvton_ckpt.name)

            # Inject self-trained TryVibe LoRA (`tryvibe_catvton_lora.safetensors`) ONLY when explicitly enabled
            lora_loaded = False
            if not self.settings.local_vton_enable_lora:
                logger.info(
                    "LOCAL_VTON_ENABLE_LORA=false -> running pure official Base CatVTON (zhengchong/CatVTON)."
                )
            elif lora_path.is_file():
                try:
                    configured_scale = float(self.settings.local_vton_lora_scale)
                    max_eff_mult = float(self.settings.local_vton_lora_max_effective_multiplier)
                    eff_lora_scale, detected_rank, lora_meta = resolve_effective_lora_scale(
                        lora_path,
                        configured_scale,
                        max_effective_multiplier=max_eff_mult,
                    )
                    if eff_lora_scale <= 0.0:
                        logger.info(
                            "Effective TryVibe LoRA scale is %.2f (<= 0.0) for %s -> skipping LoRA and running pure official Base CatVTON.",
                            eff_lora_scale,
                            lora_path.name,
                        )
                    else:
                        if (
                            detected_rank is not None
                            and detected_rank <= LOW_RANK_SMOKE_LORA_MAX_RANK
                            and eff_lora_scale < configured_scale
                        ):
                            logger.info(
                                "Detected low-rank smoke LoRA (rank=%d, res=%s, step=%s in %s); "
                                "auto-capping effective lora_scale %.2f -> %.2f to preserve 576x768 CatVTON crispness.",
                                detected_rank,
                                lora_meta.get("resolution", "unknown"),
                                lora_meta.get("step", "unknown"),
                                lora_path.name,
                                configured_scale,
                                eff_lora_scale,
                            )
                        elif eff_lora_scale < configured_scale:
                            logger.info(
                                "Capped TryVibe LoRA effective scale %.2f -> %.2f "
                                "(rank=%s, peft_scaling=%s, max_effective_multiplier=%.2f) for %s.",
                                configured_scale,
                                eff_lora_scale,
                                detected_rank if detected_rank is not None else "unknown",
                                lora_meta.get("peft_scaling", "1.0"),
                                max_eff_mult,
                                lora_path.name,
                            )
                        pipe.load_lora_weights(
                            str(lora_path.parent),
                            weight_name=lora_path.name,
                            local_files_only=True,
                        )
                        if hasattr(pipe, "fuse_lora"):
                            pipe.fuse_lora(lora_scale=eff_lora_scale)
                        lora_loaded = True
                        logger.info(
                            "Loaded TryVibe CatVTON LoRA (%s, rank=%s, peft_scaling=%s, effective_scale=%.2f).",
                            lora_path.name,
                            detected_rank if detected_rank is not None else "unknown",
                            lora_meta.get("peft_scaling", "1.0"),
                            eff_lora_scale,
                        )
                except Exception as exc:
                    logger.warning("Failed to attach optional TryVibe LoRA (%s); continuing with base CatVTON.", exc)
            else:
                logger.info(
                    "LOCAL_VTON_ENABLE_LORA=true but LoRA checkpoint not found at %s -> running pure official Base CatVTON.",
                    lora_path,
                )

            # Keep pipeline lightweight on CPU between encode / denoise / decode stages
            # Always use explicit Stage A/B/C CPU staging on Apple Silicon MPS or <= 4.5 GB VRAM GPUs
            if device.type == "mps" or readiness.vram_total_mb <= LOW_VRAM_THRESHOLD_MB:
                # Stage VAE -> UNet -> VAE explicitly on CUDA/MPS during _synthesize_sync so peak memory
                # stays ~2.3 GB WITHOUT slow per-layer swapping or unified memory spikes!
                pipe.vae.to("cpu")
                pipe.unet.to("cpu")
                if hasattr(pipe, "text_encoder") and pipe.text_encoder is not None:
                    pipe.text_encoder.to("cpu")
            elif hasattr(pipe, "enable_model_cpu_offload"):
                pipe.enable_model_cpu_offload()
            elif hasattr(pipe, "enable_sequential_cpu_offload"):
                pipe.enable_sequential_cpu_offload()
            else:
                pipe = pipe.to(device)

            self._pipe = pipe
            self._lora_loaded = lora_loaded
            self._last_used_at = time.monotonic()
            return self._pipe

    def unload(self, *, reason: str = "manual") -> dict[str, Any]:
        """
        Immediately release diffusion pipeline & ONNX mask session from GPU VRAM and RAM,
        calling `gc.collect()` and `torch.cuda.empty_cache()`.
        """
        with self._state_lock:
            was_loaded = self._pipe is not None
            self._pipe = None
            self._lora_loaded = False
            self._last_used_at = 0.0

        onnx_unloaded = self.mask_generator.unload()
        upscaler_unloaded = unload_upscaler_onnx_session()
        gc.collect()

        if importlib.util.find_spec("torch") is not None:
            try:
                import torch  # type: ignore[import-not-found]

                if torch.cuda.is_available():
                    torch.cuda.empty_cache()
                    if hasattr(torch.cuda, "ipc_collect"):
                        torch.cuda.ipc_collect()
                mps_mod = getattr(torch, "mps", None)
                mps_backend = getattr(getattr(torch, "backends", None), "mps", None)
                if (
                    mps_mod is not None
                    and mps_backend is not None
                    and mps_backend.is_available()
                    and hasattr(mps_mod, "empty_cache")
                ):
                    mps_mod.empty_cache()
            except Exception as exc:
                logger.warning("GPU empty_cache() warning during unload: %s", exc)

        if was_loaded or onnx_unloaded or upscaler_unloaded:
            logger.info(
                "Released local GPU VTON VRAM/RAM (reason=%s, pipe=%s, onnx=%s, upscaler=%s).",
                reason,
                was_loaded,
                onnx_unloaded,
                upscaler_unloaded,
            )

        _, _, _, _, _, vram_free_mb = self._probe_accelerator_device(self.settings.local_vton_device)
        return {
            "unloaded": True,
            "wasLoaded": was_loaded or onnx_unloaded or upscaler_unloaded,
            "reason": reason,
            "vramFreeMb": vram_free_mb,
        }

    def maybe_unload_if_idle(self) -> bool:
        """Unload pipeline & ONNX session if idle duration >= `LOCAL_VTON_IDLE_UNLOAD_SECONDS`."""
        idle_limit = float(self.settings.local_vton_idle_unload_seconds)
        self.mask_generator.maybe_unload_if_idle(idle_limit)

        if not self.pipeline_loaded or self._last_used_at <= 0:
            return False

        idle_elapsed = time.monotonic() - self._last_used_at
        if idle_elapsed >= idle_limit:
            self.unload(reason=f"idle_{int(idle_elapsed)}s")
            return True
        return False

    async def _watchdog_loop(self) -> None:
        stop_evt = self._watchdog_stop_event
        while stop_evt is not None and not stop_evt.is_set():
            try:
                await asyncio.wait_for(stop_evt.wait(), timeout=5.0)
                break
            except asyncio.TimeoutError:
                pass
            try:
                if not self._gpu_lock.locked():
                    await asyncio.to_thread(self.maybe_unload_if_idle)
            except Exception as exc:
                logger.warning("Idle VRAM watchdog tick failed: %s", exc)

    def start_watchdog(self) -> None:
        if self._watchdog_task is not None and not self._watchdog_task.done():
            return
        self._watchdog_stop_event = asyncio.Event()
        self._watchdog_task = asyncio.create_task(
            self._watchdog_loop(),
            name="catvton-idle-vram-watchdog",
        )

    async def stop_watchdog(self) -> None:
        if self._watchdog_stop_event is not None:
            self._watchdog_stop_event.set()
        if self._watchdog_task is not None:
            self._watchdog_task.cancel()
            try:
                await self._watchdog_task
            except asyncio.CancelledError:
                pass
            self._watchdog_task = None
        await asyncio.to_thread(self.unload, reason="shutdown")

    @staticmethod
    def _query_ollama_running_models(
        ollama_base_url: str,
        *,
        timeout: float = OLLAMA_PS_TIMEOUT_SECONDS,
    ) -> list[str] | None:
        """
        Query `GET {ollama_base_url}/api/ps` and return deduplicated resident model names,
        or `None` when Ollama is unreachable/errored.
        """
        base = (ollama_base_url or "http://127.0.0.1:11434").strip().rstrip("/")
        ps_url = f"{base}/api/ps"
        try:
            ps_req = urllib.request.Request(ps_url, method="GET")
            with urllib.request.urlopen(ps_req, timeout=timeout) as resp:
                raw_body = resp.read().decode("utf-8", errors="ignore")
            payload = json.loads(raw_body) if raw_body.strip() else {}
        except Exception as exc:
            logger.debug("Local Ollama /api/ps unavailable (%s); skipping VRAM handoff.", exc)
            return None

        raw_models = payload.get("models") if isinstance(payload, dict) else None
        if not isinstance(raw_models, list) or not raw_models:
            return []

        seen: set[str] = set()
        names: list[str] = []
        for entry in raw_models:
            if not isinstance(entry, dict):
                continue
            model_name = str(entry.get("name") or entry.get("model") or "").strip()
            if model_name and model_name not in seen:
                seen.add(model_name)
                names.append(model_name)
        return names

    @staticmethod
    def _probe_live_cuda_free_mb() -> int | None:
        """Read fresh live CUDA free VRAM via `torch.cuda.mem_get_info()` (None if unavailable)."""
        if importlib.util.find_spec("torch") is None:
            return None
        try:
            import torch  # type: ignore[import-not-found]

            if not torch.cuda.is_available():
                return None
            free_bytes, _total_bytes = torch.cuda.mem_get_info(torch.cuda.current_device())
            return int(free_bytes // (1024 * 1024))
        except Exception:
            return None

    @staticmethod
    def _evict_ollama_model(
        ollama_base_url: str,
        model_name: str,
        *,
        timeout: float = OLLAMA_EVICT_TIMEOUT_SECONDS,
    ) -> bool:
        base = (ollama_base_url or "http://127.0.0.1:11434").strip().rstrip("/")
        gen_url = f"{base}/api/generate"
        try:
            body_bytes = json.dumps(
                {"model": model_name, "prompt": "", "keep_alive": 0}
            ).encode("utf-8")
            gen_req = urllib.request.Request(
                gen_url,
                data=body_bytes,
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(gen_req, timeout=timeout) as uresp:
                uresp.read()
            logger.info(
                "Released local Ollama model '%s' (keep_alive=0) to reclaim 4GB VRAM for CatVTON.",
                model_name,
            )
            return True
        except Exception as exc:
            logger.debug("Local Ollama unload skipped for '%s' (%s).", model_name, exc)
            return False

    @classmethod
    def _release_ollama_vram_if_needed(
        cls,
        min_free_mb: int = OLLAMA_VRAM_MIN_FREE_MB,
        current_free_mb: int | None = None,
        *,
        ollama_base_url: str = "http://127.0.0.1:11434",
        target_free_mb: int = OLLAMA_VRAM_TARGET_FREE_MB,
        ps_timeout: float = OLLAMA_PS_TIMEOUT_SECONDS,
        evict_timeout: float = OLLAMA_EVICT_TIMEOUT_SECONDS,
        wait_timeout: float = OLLAMA_WAIT_TIMEOUT_SECONDS,
        poll_interval: float = OLLAMA_POLL_INTERVAL_SECONDS,
    ) -> list[str]:
        """
        Unconditional cooperative Ollama -> CatVTON 4 GB VRAM handoff:
          1. ALWAYS queries `GET {ollama_base_url}/api/ps` (short 1.5s timeout; graceful no-op
             if Ollama is unreachable) instead of trusting a stale pre-mask `vram_free_mb`.
          2. If ANY model is resident in `/api/ps` (or live `torch.cuda.mem_get_info()` free < 2800 MB),
             evicts every resident model via `POST /api/generate {"model": name, "prompt": "", "keep_alive": 0}`
             (4.0s timeout).
          3. Polls `/api/ps` + live `mem_get_info()` up to 4.0s (250ms ticks) until resident models
             clear and free VRAM >= 2700 MB, then runs `gc.collect()` + `torch.cuda.empty_cache()`.
        """
        _ = current_free_mb  # Never gate eviction on stale readiness snapshots!
        base = (ollama_base_url or "http://127.0.0.1:11434").strip().rstrip("/")
        unloaded_models: list[str] = []

        loaded_models = cls._query_ollama_running_models(base, timeout=ps_timeout)
        if loaded_models is None:
            return unloaded_models

        live_free_mb = cls._probe_live_cuda_free_mb()
        if not loaded_models:
            if live_free_mb is None or live_free_mb >= int(min_free_mb):
                return unloaded_models
            # Live VRAM is tight (< min_free_mb) despite empty initial /api/ps:
            # clear PyTorch cache and re-check once after 1 tick in case Ollama was mid-load.
            gc.collect()
            try:
                import torch as _torch_free  # type: ignore[import-not-found]

                if _torch_free.cuda.is_available():
                    _torch_free.cuda.empty_cache()
            except Exception:
                pass
            refreshed_free = cls._probe_live_cuda_free_mb()
            if refreshed_free is not None and refreshed_free >= int(target_free_mb):
                return unloaded_models
            time.sleep(min(poll_interval, max(0.0, wait_timeout)))
            loaded_models = cls._query_ollama_running_models(base, timeout=ps_timeout) or []
            if not loaded_models:
                return unloaded_models

        evicted_set: set[str] = set()
        for model_name in loaded_models:
            if cls._evict_ollama_model(base, model_name, timeout=evict_timeout):
                unloaded_models.append(model_name)
                evicted_set.add(model_name)

        # Poll /api/ps + live mem_get_info() up to wait_timeout (4.0s) in 250ms ticks
        deadline = time.monotonic() + max(0.0, float(wait_timeout))
        while True:
            remaining = cls._query_ollama_running_models(base, timeout=ps_timeout)
            if remaining:
                for model_name in remaining:
                    if model_name not in evicted_set:
                        if cls._evict_ollama_model(base, model_name, timeout=evict_timeout):
                            unloaded_models.append(model_name)
                            evicted_set.add(model_name)
            models_cleared = not remaining
            live_free_mb = cls._probe_live_cuda_free_mb()
            vram_ready = live_free_mb is None or live_free_mb >= int(target_free_mb)

            if models_cleared and vram_ready:
                break
            now = time.monotonic()
            if now >= deadline:
                logger.warning(
                    "Ollama VRAM handoff wait timed out after %.1fs (remaining=%s, live_free_mb=%s).",
                    wait_timeout,
                    remaining,
                    live_free_mb,
                )
                break
            time.sleep(min(float(poll_interval), max(0.0, deadline - now)))

        gc.collect()
        if importlib.util.find_spec("torch") is not None:
            try:
                import torch as _torch_handoff  # type: ignore[import-not-found]

                if _torch_handoff.cuda.is_available():
                    _torch_handoff.cuda.empty_cache()
                mps_mod = getattr(_torch_handoff, "mps", None)
                mps_backend = getattr(getattr(_torch_handoff, "backends", None), "mps", None)
                if (
                    mps_mod is not None
                    and mps_backend is not None
                    and mps_backend.is_available()
                    and hasattr(mps_mod, "empty_cache")
                ):
                    mps_mod.empty_cache()
            except Exception:
                pass

        return unloaded_models

    def _resolve_infer_dimensions(self, readiness: WorkerReadinessSnapshot) -> tuple[int, int]:
        """
        Resolve effective diffusion inference resolution:
          - Uses `576x768` (`72x96` latent, +27% detail) when `local_vton_high_detail_latent` is
            enabled AND GPU total VRAM >= 3600 MB (e.g. RTX 3050 Ti 4 GB Laptop GPU).
          - Falls back cleanly to configured `LOCAL_VTON_INFER_WIDTH x LOCAL_VTON_INFER_HEIGHT`
            (`512x680`) otherwise.
        """
        base_w = _snap_multiple_of_8(self.settings.local_vton_infer_width)
        base_h = _snap_multiple_of_8(self.settings.local_vton_infer_height)
        if (
            self.settings.local_vton_high_detail_latent
            and readiness.vram_total_mb >= 3600
            and base_w <= 512
            and base_h <= 680
        ):
            return 576, 768
        return base_w, base_h

    def _synthesize_sync(
        self,
        *,
        person_bytes: bytes,
        garment_bytes: bytes,
        cloth_type: str = "upper",
        steps: int | None = None,
        quality_mode: str | None = None,
        guidance_scale: float | None = None,
        seed: int | None = None,
        pose_landmarks: list[dict[str, Any]] | dict[str, Any] | None = None,
        preserve_inner_top: bool = False,
        vision_hints: dict[str, Any] | None = None,
        segformer_mask_url: str | None = None,
        garment_slot: str | None = None,
        is_short_bottom: bool | None = None,
        max_lower_y: int | float | None = None,
        job_id: str | None = None,
        cancel_event: threading.Event | None = None,
    ) -> SynthesisOutput:
        started = time.perf_counter()
        if segformer_mask_url or garment_slot:
            logger.debug(
                "Studio anchor hints received job=%s garment_slot=%s segformer_mask_url=%s",
                job_id,
                garment_slot,
                segformer_mask_url,
            )
        ct = normalize_cloth_type(cloth_type)
        num_steps = int(steps or self.settings.local_vton_steps)
        cfg_scale = float(
            guidance_scale if guidance_scale is not None else self.settings.local_vton_guidance_scale
        )

        if cancel_event is None and job_id:
            with self._jobs_lock:
                pair = self._cancel_events.get(job_id)
                if pair is not None:
                    cancel_event = pair[0]

        try:
            # Fail honestly BEFORE touching image buffers if weights/GPU runtime aren't installed
            readiness = self.inspect_readiness()
            if not readiness.weights_ready:
                raise LocalVtonWeightsNotInstalledError(readiness.missing_artifacts)

            num_steps = self._resolve_effective_steps(
                device_type=readiness.device_backend,
                steps=steps,
                quality_mode=quality_mode,
            )
            infer_w, infer_h = self._resolve_infer_dimensions(readiness)
            out_w = int(self.settings.local_vton_output_width)
            out_h = int(self.settings.local_vton_output_height)

            self._check_cancelled(job_id, cancel_event, stage="mask")
            self._update_job_progress(
                job_id,
                status="running",
                stage="mask",
                progress_pct=46,
                step=0,
                total_steps=num_steps,
                message="Đang phân tách vùng trang phục...",
            )

            # 1. Normalize person (center-fit 0.5, 0.50) & garment (#FFFFFF isolation + 4% tight crop)
            orig_person_hd = _fit_rgb_preserve_aspect(person_bytes, (out_w, out_h))
            person_infer = orig_person_hd.resize((infer_w, infer_h), Image.Resampling.LANCZOS)
            garment_infer = _pad_rgb_preserve_aspect(garment_bytes, (infer_w, infer_h))

            # 2. Generate 100% offline sleeve-aware clothing agnostic mask (chin-cut, bare-torso hull, outerwear V-lapel, hand guard)
            mask_gen_kwargs: dict[str, Any] = {
                "cloth_type": ct,
                "garment_image": garment_infer,
                "pose_landmarks": pose_landmarks,
                "preserve_inner_top": preserve_inner_top,
            }
            if vision_hints:
                mask_gen_kwargs["vision_hints"] = vision_hints
            if is_short_bottom is not None:
                mask_gen_kwargs["is_short_bottom"] = is_short_bottom
            if max_lower_y is not None:
                mask_gen_kwargs["max_lower_y"] = max_lower_y
            mask_result = self.mask_generator.generate(
                person_infer,
                **mask_gen_kwargs,
            )

            # Bright/cream/white lower-garment conditioning stabilization (both long trousers & shorts!):
            # CatVTON's lower-body self-attention collapses on pale fabrics (`luma >= 196`, e.g. white jeans,
            # cream flat-lay khaki shorts `59b9ff07`, oatmeal French-terry shorts `c5d9189a`) into dark rust
            # honeycomb/rivet patterns. Conditioning in neutral silver-pearl (`~164`) with dark specks inpainted
            # synthesizes clean 3D folds, restored to exact reference tint & luminance right after VAE decode.
            garment_cond = garment_infer
            white_lower_target_rgb: np.ndarray | None = None
            if ct == "lower":
                g_arr_u8 = np.asarray(garment_infer.convert("RGB"), dtype=np.uint8)
                g_fg = np.any(g_arr_u8 < 252, axis=2)
                if int(np.count_nonzero(g_fg)) >= int(0.06 * g_fg.size):
                    g_f32 = g_arr_u8.astype(np.float32)
                    g_luma = 0.299 * g_f32[:, :, 0] + 0.587 * g_f32[:, :, 1] + 0.114 * g_f32[:, :, 2]
                    fg_med_l = float(np.median(g_luma[g_fg]))
                    fg_chroma = float(np.median(np.max(g_f32[g_fg], axis=1) - np.min(g_f32[g_fg], axis=1)))
                    if fg_med_l >= 196.0 and fg_chroma <= 28.0:
                        rivets = (g_fg & (g_luma < fg_med_l - 24.0)).astype(np.uint8) * 255
                        if int(np.count_nonzero(rivets)) > 0:
                            rivets = cv2.dilate(rivets, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9)))
                            inp_f = cv2.inpaint(g_arr_u8, rivets, 5, cv2.INPAINT_TELEA).astype(np.float32)
                        else:
                            inp_f = g_f32.copy()
                        fg_med_rgb = np.median(inp_f[g_fg], axis=0)
                        toned_g = inp_f.copy()
                        toned_g[g_fg] = np.clip(164.0 + (inp_f[g_fg] - fg_med_rgb[None, :]) * 1.45, 122.0, 204.0)
                        garment_cond = Image.fromarray(np.clip(np.rint(toned_g), 0, 255).astype(np.uint8), mode="RGB")
                        capped_l = float(np.clip(fg_med_l, 196.0, 225.0))
                        white_lower_target_rgb = (fg_med_rgb * (capped_l / max(1.0, fg_med_l))).astype(np.float32)

            # 3. Unconditional Ollama -> CatVTON memory handoff RIGHT BEFORE CUDA / Apple Silicon MPS staging
            self._check_cancelled(job_id, cancel_event, stage="vram_handoff")
            if readiness.cuda_available or readiness.mps_available:
                self._update_job_progress(
                    job_id,
                    status="running",
                    stage="vram_handoff",
                    progress_pct=48,
                    step=0,
                    total_steps=num_steps,
                    message=(
                        "Đang chuẩn bị bộ nhớ Apple Silicon MPS..."
                        if readiness.mps_available
                        else "Đang chuẩn bị bộ nhớ GPU 4GB..."
                    ),
                )
                self._release_ollama_vram_if_needed(
                    ollama_base_url=self.settings.ollama_base_url,
                )

            self._check_cancelled(job_id, cancel_event, stage="cuda_staging")

            # 4. Run Official CatVTON Diffusion Loop (concat_dim = -2 vertical stacking + Garment CFG)
            # Explicit Stage A (VAE) -> CPU -> Stage B (UNet) -> CPU -> Stage C (VAE) -> CPU
            # CUDA: fp16 UNet + fp16 VAE + channels_last + TF32
            # Apple Silicon MPS: fp16 UNet + fp32 VAE (prevents Metal NaN/black output!) + contiguous NCHW
            pipe = self._ensure_pipeline_loaded()
            import torch  # type: ignore[import-not-found]
            import torch.nn.functional as F  # type: ignore[import-not-found]

            _configure_cuda_math_flags(torch)

            device = self._resolve_torch_device(torch, readiness)
            if guidance_scale is None and device.type == "mps" and ct == "lower":
                cfg_scale = min(cfg_scale, 2.25)
            unet_dtype = torch.float16 if device.type in ("cuda", "mps") else torch.float32
            vae_dtype = (
                torch.float32
                if (device.type == "mps" and self.settings.local_vton_mps_vae_fp32)
                else unet_dtype
            )
            use_channels_last = device.type == "cuda"

            # shortcut: Apple Silicon only, the CUDA scheduler (Karras sigmas) takes no custom timesteps;
            # extend it once a CUDA card is available to check the pictures on
            guide_img: Image.Image | None = None
            if (
                (quality_mode or "").strip().lower() == "fast"
                and device.type == "mps"
                and num_steps == MPS_DEFAULT_FAST_STEPS
                and white_lower_target_rgb is None
                and not preserve_inner_top
            ):
                guide = self._build_fast_guide(
                    person=person_infer,
                    garment=garment_infer,
                    mask_result=mask_result,
                    pose_landmarks=pose_landmarks,
                    scheduler=pipe.scheduler,
                )
                if guide is not None:
                    guide_img, mask_result = guide
                    num_steps = len(GUIDED_FAST_TIMESTEPS)

            if device.type == "cuda":
                torch.cuda.reset_peak_memory_stats()

            generator = torch.Generator(device="cpu").manual_seed(int(seed if seed is not None else 42))

            def _pil_to_norm_tensor(img_rgb: Image.Image) -> Any:
                arr = np.asarray(img_rgb.convert("RGB"), dtype=np.float32) / 127.5 - 1.0
                return torch.from_numpy(arr.transpose(2, 0, 1)).unsqueeze(0)

            vram_peak_mb = 0
            vram_reserved_peak_mb = 0
            mps_peak_alloc_mb = 0
            mps_peak_driver_mb = 0

            def _record_mps_peak() -> None:
                nonlocal mps_peak_alloc_mb, mps_peak_driver_mb
                if device.type == "mps":
                    alloc_mb, drv_mb = self._sample_mps_memory_mb(torch)
                    mps_peak_alloc_mb = max(mps_peak_alloc_mb, alloc_mb)
                    mps_peak_driver_mb = max(mps_peak_driver_mb, drv_mb)

            try:
                with torch.inference_mode():
                    self._check_cancelled(job_id, cancel_event, stage="vae_encode")
                    self._update_job_progress(
                        job_id,
                        status="running",
                        stage="vae_encode",
                        progress_pct=50,
                        step=0,
                        total_steps=num_steps,
                        message="Đang mã hóa đặc trưng hình ảnh...",
                    )

                    person_t = _pil_to_norm_tensor(person_infer).to(device=device, dtype=vae_dtype)
                    garment_t = _pil_to_norm_tensor(garment_cond).to(device=device, dtype=vae_dtype)
                    mask_np = (mask_result.binary_mask.astype(np.float32) / 255.0)[None, None, :, :]
                    mask_t_vae = torch.from_numpy(mask_np).to(device=device, dtype=vae_dtype)
                    masked_person_t = person_t * (mask_t_vae < 0.5).to(dtype=vae_dtype)

                    # Stage A: VAE Encode on GPU/MPS (fp32 on MPS to avoid Metal NaNs), then move VAE back to CPU
                    pipe.unet.to("cpu")
                    pipe.vae.to(device=device, dtype=vae_dtype)
                    scaling = float(getattr(pipe.vae.config, "scaling_factor", 0.18215))
                    masked_latent = (
                        pipe.vae.encode(masked_person_t).latent_dist.mode() * scaling
                    ).to(device=device, dtype=unet_dtype)
                    condition_latent = (
                        pipe.vae.encode(garment_t).latent_dist.mode() * scaling
                    ).to(device=device, dtype=unet_dtype)
                    guide_latent = None
                    if guide_img is not None:
                        guide_t = _pil_to_norm_tensor(guide_img).to(device=device, dtype=vae_dtype)
                        guide_latent = (
                            pipe.vae.encode(guide_t).latent_dist.mode() * scaling
                        ).to(device=device, dtype=unet_dtype)
                    mask_t = mask_t_vae.to(device=device, dtype=unet_dtype)
                    _record_mps_peak()
                    pipe.vae.to("cpu")
                    self._empty_accelerator_cache(torch, device.type)

                    # Official CatVTON vertical concatenation along concat_dim = -2 (Height axis)
                    concat_dim = -2
                    mask_latent = F.interpolate(mask_t, size=masked_latent.shape[-2:], mode="nearest")
                    masked_latent_concat = torch.cat([masked_latent, condition_latent], dim=concat_dim)
                    uncond_masked_concat = torch.cat(
                        [masked_latent, torch.zeros_like(condition_latent)], dim=concat_dim
                    )
                    mask_latent_concat = torch.cat(
                        [mask_latent, torch.zeros_like(mask_latent)], dim=concat_dim
                    )

                    # Prepare scheduler (DPM++ Karras or deterministic DDIM eta=0.0) & initial noise latents
                    scheduler = pipe.scheduler
                    if guide_latent is not None:
                        scheduler.set_timesteps(timesteps=list(GUIDED_FAST_TIMESTEPS), device=device)
                    else:
                        scheduler.set_timesteps(num_steps, device=device)
                    latents = torch.randn(
                        masked_latent_concat.shape,
                        generator=generator,
                        dtype=torch.float32,
                    ).to(device=device, dtype=unet_dtype)
                    if guide_latent is not None:
                        latents = scheduler.add_noise(
                            torch.cat([guide_latent, condition_latent], dim=concat_dim),
                            latents,
                            scheduler.timesteps[:1],
                        )
                    else:
                        latents = latents * float(scheduler.init_noise_sigma)

                    self._check_cancelled(job_id, cancel_event, stage="diffusion")

                    # Stage B: UNet Denoising on GPU/MPS (channels_last + TF32 on CUDA; contiguous NCHW fp16 on MPS)
                    if use_channels_last:
                        pipe.unet.to(device=device, dtype=unet_dtype, memory_format=torch.channels_last)
                    else:
                        pipe.unet.to(device=device, dtype=unet_dtype)
                    _record_mps_peak()

                    do_cfg = cfg_scale > 1.0
                    timesteps = list(scheduler.timesteps)
                    total_t = max(1, len(timesteps))

                    for step_idx, t in enumerate(timesteps, start=1):
                        self._check_cancelled(job_id, cancel_event, stage=f"diffusion_step_{step_idx}")
                        step_pct = (
                            52 + int(round(((step_idx - 1) / float(total_t - 1)) * 26.0))
                            if total_t > 1
                            else 78
                        )
                        self._update_job_progress(
                            job_id,
                            status="running",
                            stage="diffusion",
                            progress_pct=step_pct,
                            step=step_idx,
                            total_steps=total_t,
                            message=f"Đang dệt phom vải AI (bước {step_idx}/{total_t})...",
                        )

                        latent_in = scheduler.scale_model_input(latents, t)
                        if do_cfg:
                            uncond_in = torch.cat(
                                [latent_in, mask_latent_concat, uncond_masked_concat], dim=1
                            )
                            if use_channels_last:
                                uncond_in = uncond_in.to(memory_format=torch.channels_last)
                            noise_uncond = pipe.unet(
                                uncond_in, t, encoder_hidden_states=None, return_dict=False
                            )[0]
                            cond_in = torch.cat(
                                [latent_in, mask_latent_concat, masked_latent_concat], dim=1
                            )
                            if use_channels_last:
                                cond_in = cond_in.to(memory_format=torch.channels_last)
                            noise_cond = pipe.unet(
                                cond_in, t, encoder_hidden_states=None, return_dict=False
                            )[0]
                            noise_pred = noise_uncond + cfg_scale * (noise_cond - noise_uncond)
                        else:
                            cond_in = torch.cat(
                                [latent_in, mask_latent_concat, masked_latent_concat], dim=1
                            )
                            if use_channels_last:
                                cond_in = cond_in.to(memory_format=torch.channels_last)
                            noise_pred = pipe.unet(
                                cond_in, t, encoder_hidden_states=None, return_dict=False
                            )[0]
                        if use_channels_last and hasattr(noise_pred, "contiguous"):
                            noise_pred = noise_pred.contiguous()

                        latents = _step_diffusion_scheduler(
                            scheduler,
                            noise_pred,
                            t,
                            latents,
                            generator=generator,
                        )
                        if step_idx == 1 or step_idx == total_t:
                            _record_mps_peak()

                    pipe.unet.to("cpu")
                    self._empty_accelerator_cache(torch, device.type)

                    self._check_cancelled(job_id, cancel_event, stage="vae_decode")
                    self._update_job_progress(
                        job_id,
                        status="running",
                        stage="vae_decode",
                        progress_pct=80,
                        step=total_t,
                        total_steps=total_t,
                        message="Đang tái tạo chi tiết ảnh thử đồ...",
                    )

                    # Stage C: Slice synthesized top person half along concat_dim=-2 & VAE Decode (fp32 on MPS!)
                    person_latents = latents.split(latents.shape[concat_dim] // 2, dim=concat_dim)[0]
                    decode_input = (person_latents / scaling).to(device=device, dtype=vae_dtype)
                    pipe.vae.to(device=device, dtype=vae_dtype)
                    decoded = pipe.vae.decode(decode_input, return_dict=False)[0]
                    _record_mps_peak()
                    pipe.vae.to("cpu")

                    # Metal/fp16 NaN/Inf safety guard: retry VAE decode cleanly in float32 on CPU only if non-finite
                    if not bool(torch.isfinite(decoded).all()):
                        logger.warning(
                            "Non-finite VAE decode output detected on device=%s (vae_dtype=%s); "
                            "retrying VAE decode in float32 on CPU.",
                            device.type,
                            vae_dtype,
                        )
                        self._empty_accelerator_cache(torch, device.type)
                        pipe.vae.to(device="cpu", dtype=torch.float32)
                        cpu_decode_input = (person_latents / scaling).to(device="cpu", dtype=torch.float32)
                        decoded = pipe.vae.decode(cpu_decode_input, return_dict=False)[0]

                    decoded_np = (
                        (decoded[0].float().clamp(-1.0, 1.0) + 1.0) * 127.5
                    ).permute(1, 2, 0).cpu().numpy().astype(np.uint8)
                    if white_lower_target_rgb is not None:
                        s_f = decoded_np.astype(np.float32)
                        s_l = 0.299 * s_f[:, :, 0] + 0.587 * s_f[:, :, 1] + 0.114 * s_f[:, :, 2]
                        sm = np.clip(mask_result.soft_mask.astype(np.float32), 0.0, 1.0)
                        # On shorts, exclude warm reddish bare-knee skin (`R - B >= 32`) inside bottom of mask
                        not_skin = ~((s_f[:, :, 0] - s_f[:, :, 2] >= 32.0) & (s_f[:, :, 0] - s_f[:, :, 1] >= 16.0)) if bool(is_short_bottom) else np.ones_like(s_l, dtype=bool)
                        core_tr = (sm > 0.70) & (s_l > 80.0) & (s_l < 228.0) & not_skin
                        if int(np.count_nonzero(core_tr)) >= 64:
                            cur_med = float(np.median(s_l[core_tr]))
                            skin_gate = not_skin.astype(np.float32)
                            if bool(is_short_bottom):
                                skin_gate = cv2.GaussianBlur(skin_gate, (5, 5), sigmaX=1.2)
                            fab_w = (
                                np.clip((s_l - 72.0) / 24.0, 0.0, 1.0)
                                * np.clip((236.0 - s_l) / 16.0, 0.0, 1.0)
                                * sm
                                * skin_gate
                            )[:, :, None]
                            fold_delta = (s_l - cur_med)[:, :, None] * 0.82
                            restored_rgb = np.clip(white_lower_target_rgb[None, None, :] + fold_delta, 128.0, 233.0)
                            decoded_np = np.clip(np.rint(s_f * (1.0 - fab_w) + restored_rgb * fab_w), 0, 255).astype(np.uint8)
                    synth_person_infer = Image.fromarray(decoded_np, mode="RGB")
            except TryOnJobCancelledError:
                raise
            except LocalVtonWorkerError:
                raise
            except Exception as exc:
                raise LocalVtonWorkerError(
                    code="LOCAL_VTON_INFERENCE_FAILED",
                    message=f"Local CatVTON inference failed: {exc.__class__.__name__}: {exc}",
                    status_code=500,
                ) from exc
            finally:
                if device.type == "cuda" and torch.cuda.is_available():
                    try:
                        vram_peak_mb = int(torch.cuda.max_memory_allocated() // (1024 * 1024))
                        if hasattr(torch.cuda, "max_memory_reserved"):
                            vram_reserved_peak_mb = int(
                                torch.cuda.max_memory_reserved() // (1024 * 1024)
                            )
                    except Exception:
                        pass
                elif device.type == "mps":
                    _record_mps_peak()
                    vram_peak_mb = mps_peak_alloc_mb
                    vram_reserved_peak_mb = mps_peak_driver_mb
                try:
                    if hasattr(pipe, "unet") and pipe.unet is not None:
                        pipe.unet.to("cpu")
                except Exception:
                    pass
                try:
                    if hasattr(pipe, "vae") and pipe.vae is not None:
                        pipe.vae.to("cpu")
                except Exception:
                    pass
                self._empty_accelerator_cache(torch, device.type)
                self._last_used_at = time.monotonic()

            self._check_cancelled(job_id, cancel_event, stage="postprocess")
            self._update_job_progress(
                job_id,
                status="running",
                stage="postprocess",
                progress_pct=82,
                step=total_t,
                total_steps=total_t,
                message="Đang nâng nét HD & cân chỉnh màu vải...",
            )

            # 5. Restore unmasked face/background crispness, optional CPU 2x ONNX / Lanczos upscale,
            #    LAB chroma drift guard, strip metadata -> WebP
            upscaler_backend, upscaler_onnx_path = self.resolve_upscaler_backend()
            upscaler_fn = (
                (lambda img, sz, _p=upscaler_onnx_path: _upscale_with_optional_onnx(img, sz, _p))
                if upscaler_backend == "span2x_onnx" and upscaler_onnx_path is not None
                else None
            )
            clean_webp = restore_face_and_upscale_clean_webp(
                orig_person_infer_rgb=person_infer,
                orig_person_hd_rgb=orig_person_hd,
                synthesized_infer_rgb=synth_person_infer,
                mask_result=mask_result,
                output_size=(out_w, out_h),
                garment_ref_rgb=garment_infer,
                chroma_guard_strength=float(self.settings.local_vton_chroma_guard_strength),
                upscaler_fn=upscaler_fn,
            )
            self._update_job_progress(
                job_id,
                status="running",
                stage="encoding",
                progress_pct=84,
                step=total_t,
                total_steps=total_t,
                message="Đang hoàn thiện ảnh thử đồ HD...",
            )
            latency_ms = max(1, int(round((time.perf_counter() - started) * 1000)))

            self._update_job_progress(
                job_id,
                status="completed",
                stage="completed",
                progress_pct=100,
                step=total_t,
                total_steps=total_t,
                message="Hoàn tất tạo sinh thử đồ AI.",
            )

            return SynthesisOutput(
                webp_bytes=clean_webp,
                width=out_w,
                height=out_h,
                latency_ms=latency_ms,
                vram_peak_mb=vram_peak_mb,
                vram_reserved_peak_mb=vram_reserved_peak_mb,
                engine=ENGINE_NAME,
                lora_loaded=self._lora_loaded,
                mask_backend=mask_result.backend,
                cloth_type=ct,
                pose_too_close=mask_result.pose_too_close,
                pose_warning=mask_result.pose_warning,
                steps_used=total_t,
            )
        except TryOnJobCancelledError:
            self._update_job_progress(
                job_id,
                status="cancelled",
                stage="cancelled",
                progress_pct=0,
                step=0,
                total_steps=num_steps,
                message="Phiên thử đồ AI đã được hủy.",
            )
            raise
        except Exception as exc:
            self._update_job_progress(
                job_id,
                status="failed",
                stage="failed",
                progress_pct=0,
                step=0,
                total_steps=num_steps,
                message=str(exc)[:240],
            )
            raise

    async def synthesize(
        self,
        *,
        person_bytes: bytes,
        garment_bytes: bytes,
        cloth_type: str = "upper",
        steps: int | None = None,
        quality_mode: str | None = None,
        guidance_scale: float | None = None,
        seed: int | None = None,
        pose_landmarks: list[dict[str, Any]] | dict[str, Any] | None = None,
        preserve_inner_top: bool = False,
        vision_hints: dict[str, Any] | None = None,
        segformer_mask_url: str | None = None,
        garment_slot: str | None = None,
        is_short_bottom: bool | None = None,
        max_lower_y: int | float | None = None,
        job_id: str | None = None,
    ) -> SynthesisOutput:
        """Async GPU-serialized synthesis entry point (1 concurrent job on CUDA / Apple Silicon MPS)."""
        resolved_job_id = (job_id or "").strip() or str(uuid.uuid4())
        planned_steps = int(steps or self.settings.local_vton_steps)
        cancel_event = self._register_job(resolved_job_id, total_steps=planned_steps)

        if cancel_event.is_set():
            self._update_job_progress(
                resolved_job_id,
                status="cancelled",
                stage="cancelled",
                progress_pct=0,
                step=0,
                total_steps=planned_steps,
                message="Phiên thử đồ AI đã được hủy.",
            )
            raise TryOnJobCancelledError(job_id=resolved_job_id, stage="queued")

        queue_wait = float(self.settings.local_vton_queue_wait_seconds)
        acquired = False
        try:
            await asyncio.wait_for(self._gpu_lock.acquire(), timeout=queue_wait)
            acquired = True
        except asyncio.TimeoutError as exc:
            self._update_job_progress(
                resolved_job_id,
                status="failed",
                stage="busy",
                progress_pct=0,
                step=0,
                total_steps=planned_steps,
                message="Phòng thử đồ AI đang bận xử lý phiên khác.",
            )
            raise LocalVtonWorkerBusyError(
                queue_wait_seconds=queue_wait,
                job_id=resolved_job_id,
            ) from exc

        try:
            if cancel_event.is_set():
                self._update_job_progress(
                    resolved_job_id,
                    status="cancelled",
                    stage="cancelled",
                    progress_pct=0,
                    step=0,
                    total_steps=planned_steps,
                    message="Phiên thử đồ AI đã được hủy.",
                )
                raise TryOnJobCancelledError(job_id=resolved_job_id, stage="queued")

            return await asyncio.to_thread(
                self._synthesize_sync,
                person_bytes=person_bytes,
                garment_bytes=garment_bytes,
                cloth_type=cloth_type,
                steps=steps,
                quality_mode=quality_mode,
                guidance_scale=guidance_scale,
                seed=seed,
                pose_landmarks=pose_landmarks,
                preserve_inner_top=preserve_inner_top,
                vision_hints=vision_hints,
                segformer_mask_url=segformer_mask_url,
                garment_slot=garment_slot,
                is_short_bottom=is_short_bottom,
                max_lower_y=max_lower_y,
                job_id=resolved_job_id,
                cancel_event=cancel_event,
            )
        finally:
            if acquired:
                self._gpu_lock.release()
