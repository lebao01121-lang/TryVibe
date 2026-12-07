from __future__ import annotations

import asyncio
import gc
import importlib.util
import inspect
import io
import json
import logging
import struct
import threading
import time
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

import cv2
import numpy as np
from PIL import Image, ImageFilter, ImageOps

from .config import WorkerSettings, get_worker_settings
from .mask_generator import (
    MaskGenerationResult,
    OfflineAgnosticMaskGenerator,
    normalize_cloth_type,
)

logger = logging.getLogger("atelier.ai_tryon_worker.catvton_engine")

ENGINE_NAME = "SELF_HOSTED_CATVTON_LOCAL"
LOW_VRAM_THRESHOLD_MB = 4608  # <= 4.5 GB VRAM (e.g. RTX 3050 Ti Laptop GPU 4 GB)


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
        resolved_msg = message or (
            "Self-hosted CatVTON local weights or CUDA runtime are not installed yet. "
            "Run scripts/setup-local-vton-worker.ps1 to install local weights on D: drive."
        )
        super().__init__(
            code="LOCAL_VTON_WEIGHTS_NOT_INSTALLED",
            message=resolved_msg,
            status_code=503,
            details={"missingArtifacts": list(missing_artifacts)},
        )
        self.missing_artifacts = list(missing_artifacts)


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

    def to_health_dict(self) -> dict[str, Any]:
        return {
            "ok": self.ok,
            "mode": self.mode,
            "gpuName": self.gpu_name,
            "vramTotalMb": self.vram_total_mb,
            "vramFreeMb": self.vram_free_mb,
            "cudaAvailable": self.cuda_available,
            "weightsReady": self.weights_ready,
            "pipelineLoaded": self.pipeline_loaded,
            "loraLoaded": self.lora_loaded,
            "segformerOnnxReady": self.segformer_onnx_ready,
            "inferResolution": self.infer_resolution,
            "idleUnloadSeconds": self.idle_unload_seconds,
            "missingArtifacts": list(self.missing_artifacts),
            "motionReelReady": self.motion_reel_ready,
            "upscalerBackend": self.upscaler_backend,
            "depthBackend": self.depth_backend,
        }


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
            # Safety fallback for bright white garments on cream/off-white studio backgrounds
            if fg_ratio < 0.08:
                outer_bg = _flood_outer_bg(10.0)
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
            session = ort.InferenceSession(
                str(resolved),
                sess_options=opts,
                providers=["CPUExecutionProvider"],
            )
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
                "Loaded optional CPU 2x ONNX upscaler from %s (input=%s, dtype=%s).",
                resolved,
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


def inspect_safetensors_lora_header(lora_path: str | Path) -> tuple[int | None, dict[str, str]]:
    """
    Read ONLY the JSON header of a `.safetensors` LoRA checkpoint (< 0.2 ms, zero tensor RAM)
    to extract `(lora_rank, metadata)`. Falls back to inspecting `lora_A`/`lora_down` tensor
    shapes in the header if `lora_rank` is absent from `__metadata__`.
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
        for rank_key in ("lora_rank", "rank", "r", "ss_network_dim"):
            if rank_key in meta:
                try:
                    r_val = int(float(meta[rank_key].strip()))
                    if r_val > 0:
                        return r_val, meta
                except (TypeError, ValueError):
                    pass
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
                        return min(dims), meta
        return None, meta
    except Exception as exc:
        logger.debug("Could not inspect safetensors header for %s: %s", p.name, exc)
        return None, {}


def resolve_effective_lora_scale(
    lora_path: str | Path,
    configured_scale: float,
) -> tuple[float, int | None, dict[str, str]]:
    """
    Auto-cap effective `lora_scale <= 0.20` when loading a low-rank (`r <= 4`) smoke-test
    checkpoint (e.g. `120-step` `384x512` `0.78 MB` LoRA) so `576x768` base `zhengchong/CatVTON`
    fabric crispness is preserved until a full `r >= 8` (`r=16`) LoRA is installed.
    """
    base_scale = max(0.0, float(configured_scale))
    lora_rank, meta = inspect_safetensors_lora_header(lora_path)
    if lora_rank is not None and lora_rank <= LOW_RANK_SMOKE_LORA_MAX_RANK:
        return min(base_scale, LOW_RANK_SMOKE_LORA_SCALE_CAP), lora_rank, meta
    return base_scale, lora_rank, meta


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
        self._pipe: Any = None
        self._lora_loaded: bool = False
        self._last_used_at: float = 0.0
        self._watchdog_task: asyncio.Task[None] | None = None
        self._watchdog_stop_event: asyncio.Event | None = None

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

    def inspect_readiness(self) -> WorkerReadinessSnapshot:
        """Inspect CUDA availability, VRAM budget, and local offline weights on D: drive."""
        cuda_ok, gpu_name, vram_total_mb, vram_free_mb = self._probe_cuda_device()
        missing: list[str] = []

        if importlib.util.find_spec("torch") is None:
            missing.append("python-package:torch+cuda (install in .project-data/vton-worker-venv)")
        elif not cuda_ok:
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
        if not lora_path.is_file():
            missing.append(f"tryvibe-lora(optional):{lora_path}")

        segformer_ready = self.mask_generator.segformer_onnx_ready
        if not self.mask_generator.segformer_onnx_file_exists:
            missing.append(f"segformer-onnx(optional):{self.settings.resolved_segformer_onnx_path}")

        diffusers_ok = importlib.util.find_spec("diffusers") is not None
        weights_ready = bool(cuda_ok and diffusers_ok and sd15_ok and catvton_ok)
        upscaler_backend, _ = self.resolve_upscaler_backend()
        depth_backend = self.resolve_depth_backend()

        return WorkerReadinessSnapshot(
            ok=True,
            mode="SELF_HOSTED_OFFLINE",
            gpu_name=gpu_name,
            vram_total_mb=vram_total_mb,
            vram_free_mb=vram_free_mb,
            cuda_available=cuda_ok,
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

            sd15_dir = self.settings.resolved_sd15_inpaint_dir
            vae_mse_dir = sd15_dir.parent / "sd-vae-ft-mse"
            catvton_ckpt = self._find_catvton_checkpoint(self.settings.resolved_catvton_dir)
            lora_path = self.settings.resolved_lora_path

            logger.info(
                "Lazy-loading 100%% offline CatVTON 4GB pipeline from %s (GPU=%s, VRAM=%d MB).",
                sd15_dir,
                readiness.gpu_name,
                readiness.vram_total_mb,
            )

            pipe_kwargs: dict[str, Any] = {
                "torch_dtype": torch.float16,
                "safety_checker": None,
                "requires_safety_checker": False,
                "local_files_only": True,
            }
            if (vae_mse_dir / "config.json").is_file() and (
                (vae_mse_dir / "diffusion_pytorch_model.safetensors").is_file()
                or (vae_mse_dir / "diffusion_pytorch_model.bin").is_file()
            ):
                pipe_kwargs["vae"] = AutoencoderKL.from_pretrained(
                    str(vae_mse_dir),
                    torch_dtype=torch.float16,
                    local_files_only=True,
                )
                logger.info("Loaded local official CatVTON VAE (sd-vae-ft-mse) from %s.", vae_mse_dir)

            pipe = StableDiffusionInpaintPipeline.from_pretrained(
                str(sd15_dir),
                **pipe_kwargs,
            )
            sched_mode = (self.settings.local_vton_scheduler or "dpmpp_karras").strip().lower()
            if sched_mode == "dpmpp_karras":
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

            # Inject self-trained TryVibe LoRA (`tryvibe_catvton_lora.safetensors`) if present
            lora_loaded = False
            if lora_path.is_file():
                try:
                    eff_lora_scale, detected_rank, lora_meta = resolve_effective_lora_scale(
                        lora_path,
                        float(self.settings.local_vton_lora_scale),
                    )
                    if (
                        detected_rank is not None
                        and detected_rank <= LOW_RANK_SMOKE_LORA_MAX_RANK
                        and eff_lora_scale < float(self.settings.local_vton_lora_scale)
                    ):
                        logger.info(
                            "Detected low-rank smoke LoRA (rank=%d, res=%s, step=%s in %s); "
                            "auto-capping effective lora_scale %.2f -> %.2f to preserve 576x768 CatVTON crispness.",
                            detected_rank,
                            lora_meta.get("resolution", "unknown"),
                            lora_meta.get("step", "unknown"),
                            lora_path.name,
                            self.settings.local_vton_lora_scale,
                            eff_lora_scale,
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
                        "Loaded TryVibe CatVTON LoRA (%s, rank=%s, effective_scale=%.2f).",
                        lora_path.name,
                        detected_rank if detected_rank is not None else "unknown",
                        eff_lora_scale,
                    )
                except Exception as exc:
                    logger.warning("Failed to attach optional TryVibe LoRA (%s); continuing with base CatVTON.", exc)

            # Keep pipeline lightweight on CPU between encode / denoise / decode stages
            # (or enable_model_cpu_offload / enable_sequential_cpu_offload if invoked via diffusers)
            if readiness.vram_total_mb <= LOW_VRAM_THRESHOLD_MB:
                # Stage VAE -> UNet -> VAE explicitly on CUDA during _synthesize_sync so peak VRAM
                # stays ~2.3 GB (< 4 GB) WITHOUT slow per-layer PCIe swapping!
                pipe.vae.to("cpu")
                pipe.unet.to("cpu")
                if hasattr(pipe, "text_encoder") and pipe.text_encoder is not None:
                    pipe.text_encoder.to("cpu")
            elif hasattr(pipe, "enable_model_cpu_offload"):
                pipe.enable_model_cpu_offload()
            elif hasattr(pipe, "enable_sequential_cpu_offload"):
                pipe.enable_sequential_cpu_offload()
            else:
                pipe = pipe.to("cuda")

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
            except Exception as exc:
                logger.warning("torch.cuda.empty_cache() warning during unload: %s", exc)

        if was_loaded or onnx_unloaded or upscaler_unloaded:
            logger.info(
                "Released local GPU VTON VRAM/RAM (reason=%s, pipe=%s, onnx=%s, upscaler=%s).",
                reason,
                was_loaded,
                onnx_unloaded,
                upscaler_unloaded,
            )

        _, _, _, vram_free_mb = self._probe_cuda_device()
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
    def _release_ollama_vram_if_needed(
        min_free_mb: int = 3100,
        current_free_mb: int | None = None,
    ) -> list[str]:
        """
        Cooperatively request local Ollama (`http://127.0.0.1:11434`) to evict resident models
        (`keep_alive: 0`, e.g. `qwen3.5:4b`) so CatVTON gets full 4 GB VRAM headroom on RTX 3050 Ti.
        Uses only stdlib `urllib.request` with tight timeouts and silently ignores network errors.
        """
        if current_free_mb is not None and int(current_free_mb) >= int(min_free_mb):
            return []
        unloaded_models: list[str] = []
        ps_url = "http://127.0.0.1:11434/api/ps"
        gen_url = "http://127.0.0.1:11434/api/generate"

        try:
            ps_req = urllib.request.Request(ps_url, method="GET")
            with urllib.request.urlopen(ps_req, timeout=0.6) as resp:
                raw_body = resp.read().decode("utf-8", errors="ignore")
            payload = json.loads(raw_body) if raw_body.strip() else {}
        except Exception as exc:
            logger.debug("Local Ollama /api/ps unavailable (%s); skipping VRAM handoff.", exc)
            return unloaded_models

        raw_models = payload.get("models") if isinstance(payload, dict) else None
        if not isinstance(raw_models, list) or not raw_models:
            return unloaded_models

        seen: set[str] = set()
        for entry in raw_models:
            if not isinstance(entry, dict):
                continue
            model_name = str(entry.get("name") or entry.get("model") or "").strip()
            if not model_name or model_name in seen:
                continue
            seen.add(model_name)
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
                with urllib.request.urlopen(gen_req, timeout=1.2) as uresp:
                    uresp.read()
                unloaded_models.append(model_name)
                logger.info(
                    "Released local Ollama model '%s' (keep_alive=0) to reclaim 4GB VRAM for CatVTON.",
                    model_name,
                )
            except Exception as exc:
                logger.debug("Local Ollama unload skipped for '%s' (%s).", model_name, exc)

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
        guidance_scale: float | None = None,
        seed: int | None = None,
        pose_landmarks: list[dict[str, Any]] | dict[str, Any] | None = None,
        preserve_inner_top: bool = False,
        vision_hints: dict[str, Any] | None = None,
    ) -> SynthesisOutput:
        started = time.perf_counter()
        ct = normalize_cloth_type(cloth_type)

        # Fail honestly BEFORE touching image buffers if weights/CUDA aren't installed
        readiness = self.inspect_readiness()
        if not readiness.weights_ready:
            raise LocalVtonWeightsNotInstalledError(readiness.missing_artifacts)

        infer_w, infer_h = self._resolve_infer_dimensions(readiness)
        out_w = int(self.settings.local_vton_output_width)
        out_h = int(self.settings.local_vton_output_height)
        num_steps = int(steps or self.settings.local_vton_steps)
        cfg_scale = float(
            guidance_scale if guidance_scale is not None else self.settings.local_vton_guidance_scale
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
        mask_result = self.mask_generator.generate(
            person_infer,
            **mask_gen_kwargs,
        )

        # 3. Cooperative 4 GB VRAM handoff with local Ollama before CUDA execution
        if readiness.cuda_available and readiness.vram_free_mb < 3100:
            released_models = self._release_ollama_vram_if_needed(
                min_free_mb=3100,
                current_free_mb=readiness.vram_free_mb,
            )
            if released_models:
                gc.collect()
            try:
                import torch as _torch_handoff  # type: ignore[import-not-found]

                if _torch_handoff.cuda.is_available():
                    _torch_handoff.cuda.empty_cache()
            except Exception:
                pass

        # 4. Run Official CatVTON Diffusion Loop (concat_dim = -2 vertical stacking + Garment CFG)
        # Optimized for RTX 3050 Ti 4 GB VRAM: stage VAE -> UNet -> VAE on CUDA with sequential
        # batch=1 CFG passes (~2.6-3.2 GB peak VRAM at 576x768, 30 steps DPM++ Karras!).
        pipe = self._ensure_pipeline_loaded()
        import torch  # type: ignore[import-not-found]
        import torch.nn.functional as F  # type: ignore[import-not-found]

        device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
        dtype = torch.float16 if device.type == "cuda" else torch.float32

        if device.type == "cuda":
            torch.cuda.reset_peak_memory_stats()

        generator = torch.Generator(device="cpu").manual_seed(int(seed if seed is not None else 42))

        def _pil_to_norm_tensor(img_rgb: Image.Image) -> Any:
            arr = np.asarray(img_rgb.convert("RGB"), dtype=np.float32) / 127.5 - 1.0
            return torch.from_numpy(arr.transpose(2, 0, 1)).unsqueeze(0)

        try:
            with torch.inference_mode():
                person_t = _pil_to_norm_tensor(person_infer).to(device=device, dtype=dtype)
                garment_t = _pil_to_norm_tensor(garment_infer).to(device=device, dtype=dtype)
                mask_np = (mask_result.binary_mask.astype(np.float32) / 255.0)[None, None, :, :]
                mask_t = torch.from_numpy(mask_np).to(device=device, dtype=dtype)
                masked_person_t = person_t * (mask_t < 0.5).to(dtype=dtype)

                # Stage A: VAE Encode on GPU, then move VAE back to CPU
                pipe.unet.to("cpu")
                pipe.vae.to(device=device, dtype=dtype)
                scaling = float(getattr(pipe.vae.config, "scaling_factor", 0.18215))
                masked_latent = pipe.vae.encode(masked_person_t).latent_dist.mode() * scaling
                condition_latent = pipe.vae.encode(garment_t).latent_dist.mode() * scaling
                pipe.vae.to("cpu")
                if device.type == "cuda":
                    torch.cuda.empty_cache()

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
                scheduler.set_timesteps(num_steps, device=device)
                latents = torch.randn(
                    masked_latent_concat.shape,
                    generator=generator,
                    dtype=torch.float32,
                ).to(device=device, dtype=dtype)
                latents = latents * float(scheduler.init_noise_sigma)

                # Stage B: UNet Denoising on GPU (encoder_hidden_states=None, sequential bs=1 CFG)
                pipe.unet.to(device=device, dtype=dtype)
                do_cfg = cfg_scale > 1.0
                for t in scheduler.timesteps:
                    latent_in = scheduler.scale_model_input(latents, t)
                    if do_cfg:
                        uncond_in = torch.cat([latent_in, mask_latent_concat, uncond_masked_concat], dim=1)
                        noise_uncond = pipe.unet(
                            uncond_in, t, encoder_hidden_states=None, return_dict=False
                        )[0]
                        cond_in = torch.cat([latent_in, mask_latent_concat, masked_latent_concat], dim=1)
                        noise_cond = pipe.unet(
                            cond_in, t, encoder_hidden_states=None, return_dict=False
                        )[0]
                        noise_pred = noise_uncond + cfg_scale * (noise_cond - noise_uncond)
                    else:
                        cond_in = torch.cat([latent_in, mask_latent_concat, masked_latent_concat], dim=1)
                        noise_pred = pipe.unet(
                            cond_in, t, encoder_hidden_states=None, return_dict=False
                        )[0]
                    latents = _step_diffusion_scheduler(
                        scheduler,
                        noise_pred,
                        t,
                        latents,
                        generator=generator,
                    )

                pipe.unet.to("cpu")
                if device.type == "cuda":
                    torch.cuda.empty_cache()

                # Stage C: Slice synthesized top person half along concat_dim=-2 & VAE Decode on GPU
                person_latents = latents.split(latents.shape[concat_dim] // 2, dim=concat_dim)[0]
                pipe.vae.to(device=device, dtype=dtype)
                decoded = pipe.vae.decode(person_latents / scaling, return_dict=False)[0]
                pipe.vae.to("cpu")

                decoded_np = (
                    (decoded[0].float().clamp(-1.0, 1.0) + 1.0) * 127.5
                ).permute(1, 2, 0).cpu().numpy().astype(np.uint8)
                synth_person_infer = Image.fromarray(decoded_np, mode="RGB")
        except Exception as exc:
            raise LocalVtonWorkerError(
                code="LOCAL_VTON_INFERENCE_FAILED",
                message=f"Local 4GB CatVTON inference failed: {exc.__class__.__name__}: {exc}",
                status_code=500,
            ) from exc
        finally:
            self._last_used_at = time.monotonic()

        vram_peak_mb = 0
        if torch.cuda.is_available():
            vram_peak_mb = int(torch.cuda.max_memory_allocated() // (1024 * 1024))
            torch.cuda.empty_cache()

        # 4. Restore unmasked face/background crispness, optional CPU 2x ONNX / Lanczos upscale,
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
        latency_ms = max(1, int(round((time.perf_counter() - started) * 1000)))

        return SynthesisOutput(
            webp_bytes=clean_webp,
            width=out_w,
            height=out_h,
            latency_ms=latency_ms,
            vram_peak_mb=vram_peak_mb,
            engine=ENGINE_NAME,
            lora_loaded=self._lora_loaded,
            mask_backend=mask_result.backend,
            cloth_type=ct,
            pose_too_close=mask_result.pose_too_close,
            pose_warning=mask_result.pose_warning,
        )

    async def synthesize(
        self,
        *,
        person_bytes: bytes,
        garment_bytes: bytes,
        cloth_type: str = "upper",
        steps: int | None = None,
        guidance_scale: float | None = None,
        seed: int | None = None,
        pose_landmarks: list[dict[str, Any]] | dict[str, Any] | None = None,
        preserve_inner_top: bool = False,
        vision_hints: dict[str, Any] | None = None,
    ) -> SynthesisOutput:
        """Async GPU-serialized synthesis entry point (1 concurrent job on 4 GB VRAM)."""
        async with self._gpu_lock:
            return await asyncio.to_thread(
                self._synthesize_sync,
                person_bytes=person_bytes,
                garment_bytes=garment_bytes,
                cloth_type=cloth_type,
                steps=steps,
                guidance_scale=guidance_scale,
                seed=seed,
                pose_landmarks=pose_landmarks,
                preserve_inner_top=preserve_inner_top,
                vision_hints=vision_hints,
            )
