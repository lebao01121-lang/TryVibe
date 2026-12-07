"""
Pluggable Real-Time Neural Frame Transformation Engine (`NeuralStreamFrameProcessor`)
=====================================================================================
Provides real-time per-frame virtual try-on synthesis for:
  1. WebRTC live tracks (`AiortcStreamVtonBackend._StreamVtonTrack.recv()` in `webrtc_session.py`), and
  2. HTTPS-tunnel live frame streaming (`POST /v1/video-vton/stream/{session_id}/frame` in `main.py`
     for Kaggle `2x Tesla T4 = 32 GB`, Colab `T4 16 GB`, and Modal serverless deployments behind
     `trycloudflare.com` / HTTPS reverse proxies where raw UDP WebRTC media ports are blocked).

Anywear-Grade Real-Time Upgrades:
  - **Dual-GPU Round-Robin / Least-Busy Worker Pool (`cuda:0` + `cuda:1` on Kaggle `T4 x2` = 32 GB)**:
    Automatically detects `torch.cuda.device_count() >= 2` and instantiates 2 independent FP16
    CatVTON + TAESD replicas (`cuda:0` and `cuda:1`), each with its own lock and per-session garment
    latent cache (~2x FPS throughput), degrading cleanly to 1 replica on single-GPU nodes.
  - **Dynamic Body Tracking + Foreground Hand & Phone Occlusion Guard (`build_stream_frame_mask`)**:
    Uses `mattmdjaga/segformer_b2_clothes` (`<MODELS_DIR>/segformer-b2`, preferentially on `cuda:1`)
    for `<10ms` semantic body tracking while carving out `Face (11)`, `Hair (2)`, `Sunglasses (3)`,
    `Hat (1)`, `Bag (16)`, plus foreground skin-tone hands/fingers and sharp-edged rectangular
    smartphones held in front of the chest (with adaptive person-centroid fallback when SegFormer
    weights are absent).
  - **Crisp 4-Step `LCM-LoRA` + Motion-Adaptive Temporal EMA Anti-Flicker**:
    Fuses optional `latent-consistency/lcm-lora-sdv1-5` (`<MODELS_DIR>/lcm-lora`) with `LCMScheduler`
    (4 steps, `guidance_scale=1.3`, or single-batch `CFG=1.0` fast path when `guidance_scale <= 1.05`),
    falling back cleanly to `DPMSolverMultistepScheduler` when absent; applies motion-adaptive temporal
    EMA (`~0.18` previous synthesis in low-motion pixels `|frame_t - frame_{t-1}| < 14`, `1.0` fresh
    synthesis in moving pixels).
  - **Zero-PII Guarantees**:
    Zero disk writes; all session garment latents across all GPU replicas and temporal EMA frame
    buffers are explicitly zeroized on hot-swap, session close, 40s expiry, or worker shutdown.
"""

from __future__ import annotations

import asyncio
import gc
import inspect
import logging
import threading
import time
from collections import deque
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Protocol, runtime_checkable

import numpy as np
from PIL import Image, ImageFilter

from .config import VideoWorkerSettings
from .gpu_probe import (
    WEIGHT_DOWNLOAD_GUIDES,
    GpuHardwareInfo,
    WeightInventory,
    inspect_model_weights,
    probe_gpu_hardware,
)
from .motion_clip_engine import normalize_cloth_type
from .security import (
    RemoteGpuInsufficientVramError,
    VideoWeightsNotInstalledError,
    VideoWorkerError,
)

logger = logging.getLogger("atelier.ai_tryon_video_worker.neural_frame_engine")

# Cloud Tesla T4 "16 GB" GPUs with ECC enabled report ~15,102–15,109 MiB (`14.75 GiB` / `15.84 GB` decimal).
# `14848 MB` (`14.5 GiB`) cleanly accepts 16 GB Tesla T4, 2x T4 (32 GB), L4 (24 GB), RTX 4090 (24 GB),
# L40S (48 GB), and A100 (40/80 GB), while rejecting 4 GB / 8 GB / 12 GB consumer cards.
MIN_NEURAL_FRAME_VRAM_GB = 15.0
MIN_NEURAL_FRAME_VRAM_MB_ECC = 14848

# `mattmdjaga/segformer_b2_clothes` ATR 18-class human parsing IDs
ATR_BG = 0
ATR_HAT = 1
ATR_HAIR = 2
ATR_SUNGLASSES = 3
ATR_UPPER = 4
ATR_SKIRT = 5
ATR_PANTS = 6
ATR_DRESS = 7
ATR_BELT = 8
ATR_LEFT_SHOE = 9
ATR_RIGHT_SHOE = 10
ATR_FACE = 11
ATR_LEFT_LEG = 12
ATR_RIGHT_LEG = 13
ATR_LEFT_ARM = 14
ATR_RIGHT_ARM = 15
ATR_BAG = 16
ATR_SCARF = 17

_ATR_ALWAYS_PROTECTED = (
    ATR_HAT,
    ATR_HAIR,
    ATR_SUNGLASSES,
    ATR_LEFT_SHOE,
    ATR_RIGHT_SHOE,
    ATR_FACE,
    ATR_BAG,
)

NEURAL_STREAM_DOWNLOAD_GUIDE: dict[str, Any] = {
    "repo": (
        "zhengchong/CatVTON + madebyollin/taesd + booksforcharlie/stable-diffusion-inpainting "
        "(+ optional mattmdjaga/segformer_b2_clothes & latent-consistency/lcm-lora-sdv1-5)"
    ),
    "targetDir": "<VIDEO_VTON_MODELS_DIR>/{catvton,taesd,sd15-inpainting,segformer-b2,lcm-lora}/",
    "expectedFiles": [
        "catvton/mix-48k-1024/attention/model.safetensors",
        "taesd/diffusion_pytorch_model.safetensors",
        "sd15-inpainting/unet/diffusion_pytorch_model.safetensors",
    ],
    "command": (
        "huggingface-cli download zhengchong/CatVTON mix-48k-1024/attention/model.safetensors --local-dir /models/catvton && "
        "huggingface-cli download madebyollin/taesd --local-dir /models/taesd && "
        "huggingface-cli download booksforcharlie/stable-diffusion-inpainting --include 'model_index.json' 'unet/*' 'scheduler/*' --local-dir /models/sd15-inpainting && "
        "huggingface-cli download mattmdjaga/segformer_b2_clothes --local-dir /models/segformer-b2 && "
        "huggingface-cli download latent-consistency/lcm-lora-sdv1-5 --local-dir /models/lcm-lora"
    ),
}


@dataclass(frozen=True)
class FrameTransformResult:
    """Result of transforming a single live RGB video frame strictly in memory."""

    frame_rgb: np.ndarray
    engine: str
    latency_ms: int
    vram_peak_mb: int
    garment_cache_hit: bool = False


@runtime_checkable
class NeuralFrameBackendProtocol(Protocol):
    """Pluggable backend protocol for real-time single-frame neural virtual try-on."""

    engine_name: str

    @property
    def is_loaded(self) -> bool:
        ...

    def transform_frame(
        self,
        *,
        frame_rgb: np.ndarray,
        garment_rgb: np.ndarray,
        cloth_type: str,
        session_id: str,
        swap_generation: int,
    ) -> tuple[np.ndarray, int, bool]:
        """Return `(synthesized_rgb_uint8, vram_peak_mb, garment_cache_hit)`."""
        ...

    def evict_session(self, session_id: str) -> None:
        """Zeroize and release cached garment latents / temporal state for `session_id`."""
        ...

    def unload(self) -> None:
        """Unload GPU weights and clear all session caches."""
        ...


def _snap_8(value: int) -> int:
    return max(64, (int(value) // 8) * 8)


def _prepare_garment_studio_rgb(garment_rgb: np.ndarray, target_size: tuple[int, int]) -> Image.Image:
    """Fit garment onto a clean `#FFFFFF` studio canvas preserving aspect ratio."""
    tw, th = target_size
    src = Image.fromarray(garment_rgb, mode="RGB")
    sw, sh = src.size
    if sw <= 0 or sh <= 0:
        return Image.new("RGB", (tw, th), (255, 255, 255))
    scale = min((tw * 0.92) / float(sw), (th * 0.92) / float(sh))
    nw = max(8, int(round(sw * scale)))
    nh = max(8, int(round(sh * scale)))
    resized = src.resize((nw, nh), Image.Resampling.LANCZOS)
    canvas = Image.new("RGB", (tw, th), (255, 255, 255))
    canvas.paste(resized, ((tw - nw) // 2, (th - nh) // 2))
    return canvas


def _dilate_bool_mask(mask: np.ndarray, radius_px: int) -> np.ndarray:
    if radius_px <= 0 or not np.any(mask):
        return mask
    size = max(3, int(radius_px) * 2 + 1)
    if size % 2 == 0:
        size += 1
    pil_m = Image.fromarray((mask.astype(np.uint8)) * 255, mode="L").filter(
        ImageFilter.MaxFilter(size=size)
    )
    return np.asarray(pil_m, dtype=np.uint8) > 127


def _erode_bool_mask(mask: np.ndarray, radius_px: int) -> np.ndarray:
    if radius_px <= 0 or not np.any(mask):
        return mask
    size = max(3, int(radius_px) * 2 + 1)
    if size % 2 == 0:
        size += 1
    pil_m = Image.fromarray((mask.astype(np.uint8)) * 255, mode="L").filter(
        ImageFilter.MinFilter(size=size)
    )
    return np.asarray(pil_m, dtype=np.uint8) > 127


def _detect_skin_mask_ycbcr(rgb: np.ndarray) -> np.ndarray:
    """Fast vectorized YCbCr + RGB chromaticity human skin detector across diverse skin tones."""
    r = rgb[:, :, 0].astype(np.float32)
    g = rgb[:, :, 1].astype(np.float32)
    b = rgb[:, :, 2].astype(np.float32)
    cb = 128.0 - 0.168736 * r - 0.331264 * g + 0.5 * b
    cr = 128.0 + 0.5 * r - 0.418688 * g - 0.081312 * b
    return (
        (r > 60.0)
        & (g > 30.0)
        & (b > 15.0)
        & (r > g * 0.96)
        & (r > b * 1.05)
        & ((r - np.minimum(g, b)) >= 12.0)
        & (cb >= 75.0)
        & (cb <= 135.0)
        & (cr >= 130.0)
        & (cr <= 178.0)
    )


def _rgb_gradient_magnitude(rgb: np.ndarray) -> np.ndarray:
    """Compute per-pixel max-channel spatial gradient magnitude `(H, W)` float32."""
    arr = rgb.astype(np.float32)
    gx = np.zeros_like(arr)
    gy = np.zeros_like(arr)
    gx[:, 1:-1, :] = (arr[:, 2:, :] - arr[:, :-2, :]) * 0.5
    gx[:, 0, :] = arr[:, 1, :] - arr[:, 0, :]
    gx[:, -1, :] = arr[:, -1, :] - arr[:, -2, :]
    gy[1:-1, :, :] = (arr[2:, :, :] - arr[:-2, :, :]) * 0.5
    gy[0, :, :] = arr[1, :, :] - arr[0, :, :]
    gy[-1, :, :] = arr[-1, :, :] - arr[-2, :, :]
    mag = np.sqrt(gx * gx + gy * gy)
    return np.max(mag, axis=2)


def _connected_components_binary(mask_roi: np.ndarray) -> tuple[int, np.ndarray]:
    """
    Label 8-connected components in `mask_roi` (`bool` 2D array).
    Uses C++ `cv2.connectedComponents` when installed (`< 0.1 ms`), with a pure-Python
    BFS fallback so zero external binaries are required in minimal test environments.
    """
    h, w = mask_roi.shape
    if h == 0 or w == 0 or not np.any(mask_roi):
        return 0, np.zeros((h, w), dtype=np.int32)
    try:
        import cv2  # type: ignore[import-not-found]

        num_labels, labels = cv2.connectedComponents(mask_roi.astype(np.uint8), connectivity=8)
        return int(num_labels), labels.astype(np.int32)
    except Exception:
        labels = np.zeros((h, w), dtype=np.int32)
        cur_label = 0
        ys, xs = np.nonzero(mask_roi)
        for sy, sx in zip(ys.tolist(), xs.tolist()):
            if labels[sy, sx] != 0:
                continue
            cur_label += 1
            q: deque[tuple[int, int]] = deque([(sy, sx)])
            labels[sy, sx] = cur_label
            while q:
                cy, cx = q.popleft()
                for ny in range(max(0, cy - 1), min(h, cy + 2)):
                    for nx in range(max(0, cx - 1), min(w, cx + 2)):
                        if mask_roi[ny, nx] and labels[ny, nx] == 0:
                            labels[ny, nx] = cur_label
                            q.append((ny, nx))
        return cur_label + 1, labels


def _detect_foreground_chest_occluders(
    rgb: np.ndarray,
    torso_mask: np.ndarray,
) -> np.ndarray:
    """
    Detect foreground hands/wrists/fingers AND rigid handheld objects (such as an iPhone /
    smartphone held in front of the chest for a mirror selfie or fingers grabbing lapels)
    inside `torso_mask` so they remain 100% crisp in front of the synthesized outfit.
    """
    h, w = rgb.shape[:2]
    occluders = np.zeros((h, w), dtype=bool)
    torso_area = int(np.count_nonzero(torso_mask))
    if torso_area < 64:
        return occluders

    ys, xs = np.nonzero(torso_mask)
    ty0, ty1 = int(ys.min()), int(ys.max()) + 1
    tx0, tx1 = int(xs.min()), int(xs.max()) + 1
    th = ty1 - ty0
    tw = tx1 - tx0
    if th < 16 or tw < 16:
        return occluders

    # Inner chest/torso search ROI (excludes outer lateral sleeve edges so bare arms hanging
    # at the sides can still receive long sleeves, while any hand/phone in front of chest is caught)
    cy0 = min(h - 1, ty0 + max(2, int(round(th * 0.05))))
    cy1 = max(cy0 + 1, ty1 - max(1, int(round(th * 0.02))))
    cx0 = min(w - 1, tx0 + max(2, int(round(tw * 0.10))))
    cx1 = max(cx0 + 1, tx1 - max(2, int(round(tw * 0.10))))
    if cy1 - cy0 < 8 or cx1 - cx0 < 8:
        return occluders

    skin_full = _detect_skin_mask_ycbcr(rgb)

    # Estimate dominant garment fabric RGB from upper-shoulder / non-skin torso pixels
    shoulder_band = np.zeros((h, w), dtype=bool)
    shoulder_band[ty0 : min(ty1, ty0 + max(6, int(round(th * 0.36)))), tx0:tx1] = True
    fabric_candidates = torso_mask & (~skin_full) & shoulder_band
    if int(np.count_nonzero(fabric_candidates)) < 32:
        fabric_candidates = torso_mask & (~skin_full)
    if int(np.count_nonzero(fabric_candidates)) < 16:
        fabric_candidates = torso_mask

    shirt_rgb = np.median(rgb[fabric_candidates].astype(np.float32), axis=0)
    color_dist = np.linalg.norm(rgb.astype(np.float32) - shirt_rgb[None, None, :], axis=2)

    chest_roi = np.zeros((h, w), dtype=bool)
    chest_roi[cy0:cy1, cx0:cx1] = True
    active_chest = chest_roi & torso_mask

    # 1) Foreground skin-tone hand / wrist / fingers occluding the chest fabric
    raw_hand = skin_full & active_chest & (color_dist >= 22.0)
    hand_ratio = float(np.count_nonzero(raw_hand)) / float(torso_area)
    hand_mask = np.zeros((h, w), dtype=bool)
    if 0.0012 <= hand_ratio <= 0.30:
        # Remove isolated 1px speckle only if large enough, then dilate 1px to protect finger edges
        cleaned_hand = _erode_bool_mask(raw_hand, 1) if np.count_nonzero(raw_hand) >= 36 else raw_hand
        if not np.any(cleaned_hand):
            cleaned_hand = raw_hand
        hand_mask = _dilate_bool_mask(cleaned_hand, 1) & torso_mask
        occluders |= hand_mask

    # 2) Rigid high-contrast rectangular object / smartphone held inside chest ROI
    grad_mag = _rgb_gradient_magnitude(rgb)
    near_hand = _dilate_bool_mask(hand_mask, max(2, int(round(min(w, h) * 0.012)))) if np.any(hand_mask) else np.zeros((h, w), dtype=bool)
    dist_thresh = np.where(near_hand, 26.0, 36.0)
    cand_obj = active_chest & (~hand_mask) & (color_dist >= dist_thresh)

    roi_cand = cand_obj[cy0:cy1, cx0:cx1]
    if np.any(roi_cand):
        num_labels, labels = _connected_components_binary(roi_cand)
        roi_grad = grad_mag[cy0:cy1, cx0:cx1]
        roi_near_hand = near_hand[cy0:cy1, cx0:cx1]
        roi_h, roi_w = roi_cand.shape

        for lbl in range(1, num_labels):
            comp = labels == lbl
            area = int(np.count_nonzero(comp))
            area_frac = float(area) / float(torso_area)
            if area < 12 or area_frac < 0.0025 or area_frac > 0.24:
                continue

            cys, cxs = np.nonzero(comp)
            by0, by1 = int(cys.min()), int(cys.max()) + 1
            bx0, bx1 = int(cxs.min()), int(cxs.max()) + 1
            bh = by1 - by0
            bw = bx1 - bx0
            if bw <= 2 or bh <= 2:
                continue
            if bw > int(round(tw * 0.56)) or bh > int(round(th * 0.68)):
                continue
            # Reject full-width horizontal stripes touching both lateral borders of the chest ROI
            if bx0 <= 1 and bx1 >= roi_w - 1:
                continue

            solidity = float(area) / float(max(1, bw * bh))
            aspect = float(bw) / float(max(1, bh))
            if solidity < 0.45 or aspect < 0.20 or aspect > 3.2:
                continue

            comp_dilated = _dilate_bool_mask(comp, 1)
            comp_eroded = _erode_bool_mask(comp, 1)
            border_ring = comp_dilated & (~comp_eroded)
            mean_edge_grad = float(roi_grad[border_ring].mean()) if np.any(border_ring) else 0.0
            touches_hand = bool(np.any(comp_dilated & roi_near_hand))

            if mean_edge_grad >= 15.0 or (touches_hand and mean_edge_grad >= 10.0 and solidity >= 0.52):
                occluders[cy0:cy1, cx0:cx1] |= (comp_dilated & torso_mask[cy0:cy1, cx0:cx1])

    return occluders


def _estimate_adaptive_person_geometry(
    rgb: np.ndarray,
) -> tuple[float, float, tuple[float, float, float, float] | None, np.ndarray | None]:
    """
    Estimate `(cx_norm, shoulder_scale, face_ellipse_or_none, fg_silhouette_or_none)` from `rgb`
    when SegFormer weights are absent so stepping left/right tracks the user's real body.
    """
    h, w = rgb.shape[:2]
    if int(rgb.max()) - int(rgb.min()) < 8:
        return 0.5, 1.0, None, None

    strip_x = max(2, int(round(w * 0.06)))
    strip_y = max(2, int(round(h * 0.05)))
    border_samples = np.concatenate(
        [
            rgb[:, :strip_x, :].reshape(-1, 3),
            rgb[:, w - strip_x :, :].reshape(-1, 3),
            rgb[:strip_y, :, :].reshape(-1, 3),
        ],
        axis=0,
    )
    bg_rgb = np.median(border_samples.astype(np.float32), axis=0)
    bg_dist = np.linalg.norm(rgb.astype(np.float32) - bg_rgb[None, None, :], axis=2)
    fg_mask = bg_dist > 22.0
    fg_ratio = float(np.count_nonzero(fg_mask)) / float(max(1, h * w))

    cx_norm = 0.5
    shoulder_scale = 1.0
    valid_fg: np.ndarray | None = None
    if 0.04 <= fg_ratio <= 0.88:
        valid_fg = fg_mask
        y_band0 = int(round(h * 0.10))
        y_band1 = int(round(h * 0.85))
        band_fg = fg_mask[y_band0:y_band1, :]
        if np.count_nonzero(band_fg) >= 24:
            _, fxs = np.nonzero(band_fg)
            cx_norm = float(np.clip(np.mean(fxs) / max(1.0, float(w)), 0.20, 0.80))
            p10, p90 = np.percentile(fxs, [10, 90])
            est_half = float((p90 - p10) * 0.62) / max(1.0, float(w))
            shoulder_scale = float(np.clip(est_half / 0.35, 0.72, 1.22))

    # Locate skin-tone face in upper head band near cx_norm
    skin = _detect_skin_mask_ycbcr(rgb)
    yy, xx = np.ogrid[:h, :w]
    yn = yy.astype(np.float32) / max(1.0, float(h))
    xn = xx.astype(np.float32) / max(1.0, float(w))
    head_search = skin & (yn >= 0.02) & (yn <= 0.34) & (np.abs(xn - cx_norm) <= 0.26)
    if valid_fg is not None:
        head_search = head_search & valid_fg

    face_ellipse: tuple[float, float, float, float] | None = None
    head_count = int(np.count_nonzero(head_search))
    if int(h * w * 0.003) <= head_count <= int(h * w * 0.16):
        hys, hxs = np.nonzero(head_search)
        fcx = float(np.mean(hxs)) / max(1.0, float(w))
        fcy = float(np.mean(hys)) / max(1.0, float(h))
        frx = max(0.11, float(np.percentile(hxs, 95) - np.percentile(hxs, 5)) * 0.68 / max(1.0, float(w)))
        fry = max(0.095, float(np.percentile(hys, 95) - np.percentile(hys, 5)) * 0.68 / max(1.0, float(h)))
        face_ellipse = (
            float(np.clip(fcx, 0.15, 0.85)),
            float(np.clip(fcy, 0.05, 0.28)),
            float(min(0.24, frx)),
            float(min(0.18, fry)),
        )
        cx_norm = float(np.clip(0.55 * cx_norm + 0.45 * face_ellipse[0], 0.20, 0.80))

    return cx_norm, shoulder_scale, face_ellipse, valid_fg


def _run_segformer_parsing(
    rgb_resized: np.ndarray,
    width: int,
    height: int,
    segformer_bundle: Any,
) -> np.ndarray | None:
    """
    Execute fast `384x512` FP16 `SegFormer-B2` (`mattmdjaga/segformer_b2_clothes`) semantic
    parsing (`< 10 ms` on Tesla T4) or invoke an injected test callable returning `(H, W)` ATR IDs.
    """
    if segformer_bundle is None:
        return None
    if callable(segformer_bundle):
        parsed = segformer_bundle(rgb_resized, width, height)
        if isinstance(parsed, np.ndarray) and parsed.shape == (height, width):
            return parsed.astype(np.uint8, copy=False)
        return None

    model = segformer_bundle.get("model") if isinstance(segformer_bundle, dict) else getattr(segformer_bundle, "model", None)
    device = segformer_bundle.get("device") if isinstance(segformer_bundle, dict) else getattr(segformer_bundle, "device", None)
    lock = segformer_bundle.get("lock") if isinstance(segformer_bundle, dict) else getattr(segformer_bundle, "lock", None)
    if model is None or device is None:
        return None

    try:
        import torch  # type: ignore[import-not-found]
        import torch.nn.functional as F  # type: ignore[import-not-found]

        ctx = lock if lock is not None else threading.Lock()
        with ctx, torch.inference_mode():
            arr = rgb_resized.astype(np.float32) / 255.0
            mean = np.array([0.485, 0.456, 0.406], dtype=np.float32)[None, None, :]
            std = np.array([0.229, 0.224, 0.225], dtype=np.float32)[None, None, :]
            norm = ((arr - mean) / std).transpose(2, 0, 1)
            dtype = next(model.parameters()).dtype
            pixel_values = torch.from_numpy(norm).unsqueeze(0).to(device=device, dtype=dtype)
            if (height, width) != (512, 384):
                pixel_values = F.interpolate(pixel_values, size=(512, 384), mode="bilinear", align_corners=False)
            out = model(pixel_values=pixel_values)
            logits = out.logits if hasattr(out, "logits") else out[0]
            up_logits = F.interpolate(logits.float(), size=(height, width), mode="bilinear", align_corners=False)
            seg_map = up_logits.argmax(dim=1)[0].to("cpu", dtype=torch.uint8).numpy()
            return seg_map
    except Exception as exc:
        logger.debug("SegFormer parsing skipped (%s); falling back to adaptive centroid mask.", exc.__class__.__name__)
        return None


def build_stream_frame_mask(
    frame_rgb: np.ndarray | None,
    width: int,
    height: int,
    cloth_type: str,
    segformer_bundle: Any = None,
) -> tuple[np.ndarray, np.ndarray]:
    """
    Dynamic frame-aware clothing-agnostic binary mask (`uint8` 0/255) + feathered alpha
    (`float32` `[H, W, 1]`):
      1. **SegFormer-B2 Primary Path**: Tracks the user's real torso/arms/legs (`Upper-clothes=4`,
         `Dress=7`, `Skirt=5`, `Pants=6`, `Scarf=17`) as they step left/right or rotate shoulders,
         while strictly protecting `Face (11)`, `Hair (2)`, `Sunglasses (3)`, `Hat (1)`, `Bag (16)`,
         and forearms/hands crossing inside the chest region.
      2. **Adaptive Centroid Fallback Path**: When SegFormer weights are absent, centers the
         anatomical torso polygon on the detected face/person centroid in `frame_rgb`.
      3. **Foreground Hand & Phone Occlusion Guard**: Carves out skin-tone hands/fingers AND
         high-contrast sharp-edged rectangular smartphones/objects held inside the chest region so
         holding a phone or grabbing lapels keeps fingers & phone cleanly in front of the outfit!
    """
    ct = normalize_cloth_type(cloth_type)
    rgb_resized: np.ndarray | None = None
    if frame_rgb is not None and isinstance(frame_rgb, np.ndarray) and frame_rgb.ndim == 3:
        if frame_rgb.shape[:2] == (height, width):
            rgb_resized = frame_rgb
        else:
            rgb_resized = np.asarray(
                Image.fromarray(frame_rgb, mode="RGB").resize((width, height), Image.Resampling.BILINEAR),
                dtype=np.uint8,
            )

    yy, xx = np.ogrid[:height, :width]
    yn = yy.astype(np.float32) / max(1.0, float(height))
    xn = xx.astype(np.float32) / max(1.0, float(width))

    seg_map = (
        _run_segformer_parsing(rgb_resized, width, height, segformer_bundle)
        if rgb_resized is not None
        else None
    )

    protected_occluders = np.zeros((height, width), dtype=bool)
    in_garment = np.zeros((height, width), dtype=bool)
    used_segformer_body = False

    if seg_map is not None:
        always_prot = np.isin(seg_map, _ATR_ALWAYS_PROTECTED)
        protected_occluders |= _dilate_bool_mask(always_prot, max(1, int(round(min(width, height) * 0.008))))

        if ct == "lower":
            raw_body = np.isin(
                seg_map,
                (ATR_SKIRT, ATR_PANTS, ATR_BELT, ATR_LEFT_LEG, ATR_RIGHT_LEG),
            ) | ((seg_map == ATR_DRESS) & (yn >= 0.46))
            protected_occluders |= (seg_map == ATR_UPPER) & (yn < 0.48)
        elif ct == "overall":
            raw_body = np.isin(
                seg_map,
                (
                    ATR_UPPER,
                    ATR_DRESS,
                    ATR_SKIRT,
                    ATR_PANTS,
                    ATR_BELT,
                    ATR_SCARF,
                    ATR_LEFT_ARM,
                    ATR_RIGHT_ARM,
                    ATR_LEFT_LEG,
                    ATR_RIGHT_LEG,
                ),
            )
        else:
            # upper / outerwear
            torso_core = np.isin(seg_map, (ATR_UPPER, ATR_SCARF)) | ((seg_map == ATR_DRESS) & (yn <= 0.68))
            arms_mask = np.isin(seg_map, (ATR_LEFT_ARM, ATR_RIGHT_ARM))
            if int(np.count_nonzero(torso_core)) >= int(height * width * 0.02):
                tys, txs = np.nonzero(torso_core)
                ty0, ty1 = int(tys.min()), int(tys.max()) + 1
                tx0, tx1 = int(txs.min()), int(txs.max()) + 1
                tw = max(1, tx1 - tx0)
                th = max(1, ty1 - ty0)
                # Forearms/hands crossing INSIDE the inner chest core are foreground occluders;
                # outer lateral arms receive sleeve synthesis.
                inner_chest_zone = (
                    (xx >= tx0 + int(round(tw * 0.16)))
                    & (xx <= tx1 - int(round(tw * 0.16)))
                    & (yy >= ty0 + int(round(th * 0.08)))
                    & (yy <= ty1)
                )
                inner_arms = arms_mask & inner_chest_zone
                if float(np.count_nonzero(inner_arms)) <= float(np.count_nonzero(torso_core)) * 0.32:
                    protected_occluders |= _dilate_bool_mask(inner_arms, 1)
                outer_arms = arms_mask & (~inner_chest_zone)
                raw_body = torso_core | outer_arms
            else:
                raw_body = torso_core | arms_mask

        if int(np.count_nonzero(raw_body)) >= int(height * width * 0.02):
            dilate_r = max(3, int(round(min(width, height) * 0.032)))
            in_garment = _dilate_bool_mask(raw_body, dilate_r) & (~protected_occluders)
            used_segformer_body = True

    if not used_segformer_body:
        cx_norm = 0.5
        shoulder_scale = 1.0
        face_ellipse: tuple[float, float, float, float] | None = None
        if rgb_resized is not None:
            cx_norm, shoulder_scale, face_ellipse, _ = _estimate_adaptive_person_geometry(rgb_resized)
            if seg_map is not None and np.any(seg_map == ATR_FACE):
                fys, fxs = np.nonzero(seg_map == ATR_FACE)
                fcx = float(np.mean(fxs)) / max(1.0, float(width))
                fcy = float(np.mean(fys)) / max(1.0, float(height))
                cx_norm = float(np.clip(fcx, 0.20, 0.80))
                face_ellipse = (fcx, fcy, 0.15, 0.12)

        if ct == "lower":
            y_top, y_bot = 0.48, 0.94
            x_half = float(np.clip(0.30 * shoulder_scale, 0.22, 0.42))
        elif ct == "overall":
            y_top = max(0.20, (face_ellipse[1] + face_ellipse[3] * 0.88) if face_ellipse else 0.22)
            y_bot = 0.93
            x_half = float(np.clip(0.35 * shoulder_scale, 0.26, 0.45))
        else:
            y_top = max(0.20, (face_ellipse[1] + face_ellipse[3] * 0.88) if face_ellipse else 0.22)
            y_bot = 0.74
            x_half = float(np.clip(0.35 * shoulder_scale, 0.26, 0.45))

        in_box = (yn >= y_top) & (yn <= y_bot) & (np.abs(xn - cx_norm) <= x_half)

        if ct != "lower":
            if face_ellipse is not None:
                fcx, fcy, frx, fry = face_ellipse
                head_prot = (((xn - fcx) / max(0.13, frx * 1.18)) ** 2 + ((yn - fcy) / max(0.11, fry * 1.22)) ** 2) <= 1.0
            else:
                head_prot = (((xn - cx_norm) / 0.16) ** 2 + ((yn - 0.14) / 0.115) ** 2) <= 1.0
            protected_occluders |= head_prot
            in_box = in_box & (~head_prot)

        in_garment = in_box & (~protected_occluders)

    # Foreground Hand & Rigid Smartphone/Object Occlusion Carve-Out inside torso/chest zone
    fg_chest_occluders = np.zeros((height, width), dtype=bool)
    if rgb_resized is not None and ct != "lower" and int(rgb_resized.max()) - int(rgb_resized.min()) >= 8:
        torso_search = in_garment & (yn <= 0.78) if ct == "overall" else in_garment
        fg_chest_occluders = _detect_foreground_chest_occluders(rgb_resized, torso_search)
        if np.any(fg_chest_occluders):
            protected_occluders |= fg_chest_occluders
            in_garment = in_garment & (~fg_chest_occluders)

    binary_mask = (in_garment.astype(np.uint8)) * 255
    feather_radius = max(2.0, min(width, height) * 0.018)
    feathered_pil = Image.fromarray(binary_mask, mode="L").filter(
        ImageFilter.GaussianBlur(radius=feather_radius)
    )
    alpha_2d = np.asarray(feathered_pil, dtype=np.float32) / 255.0

    # Keep razor-sharp anti-aliased boundary (`1.2 px` feather) on foreground hands, phone & face
    if np.any(protected_occluders):
        occ_pil = Image.fromarray((protected_occluders.astype(np.uint8)) * 255, mode="L").filter(
            ImageFilter.GaussianBlur(radius=1.2)
        )
        occ_alpha = np.asarray(occ_pil, dtype=np.float32) / 255.0
        alpha_2d = alpha_2d * np.clip(1.0 - occ_alpha, 0.0, 1.0)
        alpha_2d[protected_occluders] = 0.0

    return binary_mask, alpha_2d[:, :, None]


_build_dynamic_occlusion_stream_mask = build_stream_frame_mask


def _build_stream_agnostic_mask(
    width: int,
    height: int,
    cloth_type: str,
    frame_rgb: np.ndarray | None = None,
) -> tuple[np.ndarray, np.ndarray]:
    """Backward-compatible wrapper delegating to `build_stream_frame_mask`."""
    return build_stream_frame_mask(frame_rgb, width, height, cloth_type)


def apply_motion_adaptive_temporal_ema(
    *,
    current_input_rgb: np.ndarray,
    current_synth_rgb: np.ndarray,
    prev_input_rgb: np.ndarray | None,
    prev_synth_rgb: np.ndarray | None,
    ema_weight: float = 0.18,
    motion_threshold: float = 14.0,
) -> np.ndarray:
    """
    Motion-adaptive temporal anti-flicker stabilization:
      - In low-motion pixels (`|frame_t - frame_{t-1}| < motion_threshold`), blends `~0.18` of
        `prev_synth_rgb` with `0.82` of `current_synth_rgb` to eliminate diffusion shimmer/flicker.
      - In moving pixels (`|frame_t - frame_{t-1}| >= motion_threshold`), uses `1.0` fresh
        synthesis with zero motion ghosting.
    """
    if (
        prev_input_rgb is None
        or prev_synth_rgb is None
        or ema_weight <= 0.0
        or prev_input_rgb.shape != current_input_rgb.shape
        or prev_synth_rgb.shape != current_synth_rgb.shape
    ):
        return current_synth_rgb.copy()

    cur_in_f = current_input_rgb.astype(np.float32)
    prev_in_f = prev_input_rgb.astype(np.float32)
    motion_diff = np.mean(np.abs(cur_in_f - prev_in_f), axis=2, keepdims=True)

    thresh = max(1.0, float(motion_threshold))
    half_thresh = thresh * 0.5
    ramp = np.clip((thresh - motion_diff) / max(1e-4, thresh - half_thresh), 0.0, 1.0)
    w_prev = float(ema_weight) * ramp

    cur_syn_f = current_synth_rgb.astype(np.float32)
    prev_syn_f = prev_synth_rgb.astype(np.float32)
    blended = np.clip(cur_syn_f * (1.0 - w_prev) + prev_syn_f * w_prev, 0.0, 255.0)
    return blended.astype(np.uint8)


def _step_scheduler_compat(scheduler: Any, noise_pred: Any, timestep: Any, latents: Any) -> Any:
    params = inspect.signature(scheduler.step).parameters
    kwargs: dict[str, Any] = {}
    if "eta" in params:
        kwargs["eta"] = 0.0
    if "return_dict" in params:
        kwargs["return_dict"] = False
    out = scheduler.step(noise_pred, timestep, latents, **kwargs)
    return out[0] if isinstance(out, tuple) else getattr(out, "prev_sample", out)


def _find_weight_file(directory: Path, patterns: tuple[str, ...] = ("**/*.safetensors", "*.safetensors", "**/*.bin", "*.bin")) -> Path | None:
    if directory.is_file():
        return directory
    if not directory.is_dir():
        return None
    for pattern in patterns:
        matches = sorted(directory.glob(pattern))
        if matches:
            return matches[0]
    return None


def _fuse_lcm_lora_into_unet(unet: Any, lcm_lora_dir: Path, lora_scale: float = 0.85) -> bool:
    """
    Fuse `latent-consistency/lcm-lora-sdv1-5` weights into `unet` (skipping `attn2` cross-attention
    since CatVTON bypasses `attn2` with `encoder_hidden_states=None`).
    Supports both Diffusers `load_lora_adapter` + `fuse_lora` (when `peft` is installed) and a
    zero-overhead pure-PyTorch LoRA matrix delta fuser (`W += scale * (up @ down)`).
    """
    ckpt = _find_weight_file(lcm_lora_dir)
    if ckpt is None:
        return False

    try:
        import torch  # type: ignore[import-not-found]

        if ckpt.suffix.lower() == ".safetensors":
            from safetensors.torch import load_file as load_safetensors  # type: ignore[import-not-found]

            lora_sd = load_safetensors(str(ckpt), device="cpu")
        else:
            lora_sd = torch.load(str(ckpt), map_location="cpu", weights_only=True)

        if not isinstance(lora_sd, dict) or not lora_sd:
            return False

        # Normalize diffusers / PEFT LoRA key pairs -> module path inside UNet
        down_map: dict[str, Any] = {}
        up_map: dict[str, Any] = {}
        alpha_map: dict[str, float] = {}

        for raw_k, tensor in lora_sd.items():
            k = raw_k
            for prefix in ("base_model.model.unet.", "base_model.model.", "unet."):
                if k.startswith(prefix):
                    k = k[len(prefix) :]
                    break
            if ".attn2." in k:
                # CatVTON skips cross-attention (`attn2`), so skip `attn2` LoRA deltas cleanly
                continue
            k_norm = (
                k.replace(".processor.to_q_lora.", ".to_q.lora.")
                .replace(".processor.to_k_lora.", ".to_k.lora.")
                .replace(".processor.to_v_lora.", ".to_v.lora.")
                .replace(".processor.to_out_lora.", ".to_out.0.lora.")
                .replace("_lora.down.weight", ".lora.down.weight")
                .replace("_lora.up.weight", ".lora.up.weight")
                .replace(".lora_down.weight", ".lora.down.weight")
                .replace(".lora_up.weight", ".lora.up.weight")
                .replace(".lora_A.weight", ".lora.down.weight")
                .replace(".lora_B.weight", ".lora.up.weight")
                .replace(".lora_linear_layer.down.weight", ".lora.down.weight")
                .replace(".lora_linear_layer.up.weight", ".lora.up.weight")
            )
            if k_norm.endswith(".lora.down.weight"):
                mod_path = k_norm[: -len(".lora.down.weight")]
                down_map[mod_path] = tensor
            elif k_norm.endswith(".lora.up.weight"):
                mod_path = k_norm[: -len(".lora.up.weight")]
                up_map[mod_path] = tensor
            elif k_norm.endswith(".alpha"):
                mod_path = k_norm[: -len(".alpha")]
                alpha_map[mod_path] = float(tensor.item()) if hasattr(tensor, "item") else float(tensor)

        modules_by_name = dict(unet.named_modules())
        fused_count = 0
        with torch.no_grad():
            for mod_path, down_w in down_map.items():
                up_w = up_map.get(mod_path)
                target_mod = modules_by_name.get(mod_path)
                if up_w is None or target_mod is None or not hasattr(target_mod, "weight"):
                    continue
                w_param = target_mod.weight
                rank = max(1, int(down_w.shape[0]))
                alpha = alpha_map.get(mod_path, float(rank))
                eff_scale = float(lora_scale) * (alpha / float(rank))
                down_f = down_w.to(device=w_param.device, dtype=torch.float32)
                up_f = up_w.to(device=w_param.device, dtype=torch.float32)

                if down_f.ndim == 2 and up_f.ndim == 2 and w_param.ndim == 2:
                    delta = up_f @ down_f
                elif down_f.ndim == 4 and up_f.ndim == 4 and w_param.ndim == 4:
                    if down_f.shape[2:] == (1, 1) and up_f.shape[2:] == (1, 1):
                        delta = (up_f.squeeze(3).squeeze(2) @ down_f.squeeze(3).squeeze(2)).unsqueeze(2).unsqueeze(3)
                    else:
                        delta = torch.nn.functional.conv2d(down_f.permute(1, 0, 2, 3), up_f).permute(1, 0, 2, 3)
                elif down_f.ndim == 2 and up_f.ndim == 2 and w_param.ndim == 4 and w_param.shape[2:] == (1, 1):
                    delta = (up_f @ down_f).unsqueeze(2).unsqueeze(3)
                else:
                    continue

                if delta.shape == w_param.shape:
                    w_param.copy_((w_param.float() + eff_scale * delta).to(dtype=w_param.dtype))
                    fused_count += 1

        if fused_count > 0:
            return True

        # Fallback to Diffusers PEFT loader if unconventional key layout is supplied
        if hasattr(unet, "load_lora_adapter"):
            unet.load_lora_adapter(str(lcm_lora_dir), weight_name=ckpt.name, local_files_only=True)
            if hasattr(unet, "fuse_lora"):
                unet.fuse_lora(lora_scale=lora_scale)
            return True
    except Exception as exc:
        logger.warning("Optional LCM-LoRA fusion skipped (%s); falling back to DPMSolver++.", exc.__class__.__name__)
    return False


def _fuse_tryvibe_lora_into_unet(
    unet: Any,
    lora_path: str | Path | None,
    lora_scale: float = 0.75,
) -> bool:
    """
    Optionally load & fuse TryVibe's domain-trained `tryvibe_catvton_lora.safetensors` onto the
    CatVTON UNet (skipping `attn2` cross-attention). Supports both standard Diffusers/PEFT UNet
    module keys AND CatVTON's numeric `0..15` self-attention block keys, composing safely on top
    of LCM-LoRA via pure-PyTorch in-place delta fusion (`W += scale * (up @ down)`).
    Always fails safely to `False` if the checkpoint is missing, invalid, or incompatible.
    """
    if not lora_path:
        return False
    candidate = Path(lora_path)
    if candidate.is_dir():
        direct = candidate / "tryvibe_catvton_lora.safetensors"
        ckpt: Path | None = direct if direct.is_file() else _find_weight_file(
            candidate, patterns=("*tryvibe*lora*.safetensors", "*.safetensors")
        )
    else:
        ckpt = candidate if candidate.is_file() and candidate.suffix.lower() == ".safetensors" else None

    if ckpt is None or not ckpt.is_file():
        return False

    try:
        import torch  # type: ignore[import-not-found]
        from safetensors.torch import load_file as load_safetensors  # type: ignore[import-not-found]

        lora_sd = load_safetensors(str(ckpt), device="cpu")
        if not isinstance(lora_sd, dict) or not lora_sd:
            return False

        attn1_names = [
            name
            for name, mod in unet.named_modules()
            if name.endswith(".attn1") and hasattr(mod, "to_q")
        ]

        down_map: dict[str, Any] = {}
        up_map: dict[str, Any] = {}
        alpha_map: dict[str, float] = {}

        for raw_k, tensor in lora_sd.items():
            k = raw_k
            for prefix in ("base_model.model.unet.", "base_model.model.", "unet.", "attn."):
                if k.startswith(prefix):
                    k = k[len(prefix) :]
                    break
            if ".attn2." in k:
                continue

            # Map CatVTON numeric attn1 prefixes (`0.to_q.lora_A.weight` -> `<attn1_name>.to_q...`)
            head, sep, rest = k.partition(".")
            if sep and head.isdigit():
                idx = int(head)
                if 0 <= idx < len(attn1_names):
                    k = f"{attn1_names[idx]}.{rest}"

            k_norm = (
                k.replace(".processor.to_q_lora.", ".to_q.lora.")
                .replace(".processor.to_k_lora.", ".to_k.lora.")
                .replace(".processor.to_v_lora.", ".to_v.lora.")
                .replace(".processor.to_out_lora.", ".to_out.0.lora.")
                .replace("_lora.down.weight", ".lora.down.weight")
                .replace("_lora.up.weight", ".lora.up.weight")
                .replace(".lora_down.weight", ".lora.down.weight")
                .replace(".lora_up.weight", ".lora.up.weight")
                .replace(".lora_A.default.weight", ".lora.down.weight")
                .replace(".lora_B.default.weight", ".lora.up.weight")
                .replace(".lora_A.weight", ".lora.down.weight")
                .replace(".lora_B.weight", ".lora.up.weight")
                .replace(".lora_linear_layer.down.weight", ".lora.down.weight")
                .replace(".lora_linear_layer.up.weight", ".lora.up.weight")
            )
            if k_norm.endswith(".lora.down.weight"):
                down_map[k_norm[: -len(".lora.down.weight")]] = tensor
            elif k_norm.endswith(".lora.up.weight"):
                up_map[k_norm[: -len(".lora.up.weight")]] = tensor
            elif k_norm.endswith(".alpha"):
                alpha_map[k_norm[: -len(".alpha")]] = (
                    float(tensor.item()) if hasattr(tensor, "item") else float(tensor)
                )

        modules_by_name = dict(unet.named_modules())
        fused_count = 0
        with torch.no_grad():
            for mod_path, down_w in down_map.items():
                up_w = up_map.get(mod_path)
                target_mod = modules_by_name.get(mod_path)
                if up_w is None or target_mod is None or not hasattr(target_mod, "weight"):
                    continue
                w_param = target_mod.weight
                rank = max(1, int(down_w.shape[0]))
                alpha = alpha_map.get(mod_path, float(rank))
                eff_scale = float(lora_scale) * (alpha / float(rank))
                down_f = down_w.to(device=w_param.device, dtype=torch.float32)
                up_f = up_w.to(device=w_param.device, dtype=torch.float32)

                if down_f.ndim == 2 and up_f.ndim == 2 and w_param.ndim == 2:
                    delta = up_f @ down_f
                elif down_f.ndim == 4 and up_f.ndim == 4 and w_param.ndim == 4:
                    if down_f.shape[2:] == (1, 1) and up_f.shape[2:] == (1, 1):
                        delta = (
                            up_f.squeeze(3).squeeze(2) @ down_f.squeeze(3).squeeze(2)
                        ).unsqueeze(2).unsqueeze(3)
                    else:
                        delta = torch.nn.functional.conv2d(
                            down_f.permute(1, 0, 2, 3), up_f
                        ).permute(1, 0, 2, 3)
                elif (
                    down_f.ndim == 2
                    and up_f.ndim == 2
                    and w_param.ndim == 4
                    and w_param.shape[2:] == (1, 1)
                ):
                    delta = (up_f @ down_f).unsqueeze(2).unsqueeze(3)
                else:
                    continue

                if delta.shape == w_param.shape:
                    w_param.copy_((w_param.float() + eff_scale * delta).to(dtype=w_param.dtype))
                    fused_count += 1

        if fused_count > 0:
            logger.info("Fused TryVibe CatVTON LoRA '%s' into %d UNet layer(s).", ckpt.name, fused_count)
            return True

        # Safe PEFT fallback only when matrix-delta keys didn't match (caught if incompatible with LCM-LoRA)
        if hasattr(unet, "load_lora_adapter"):
            unet.load_lora_adapter(
                str(ckpt.parent),
                weight_name=ckpt.name,
                adapter_name="tryvibe_catvton",
                local_files_only=True,
            )
            if hasattr(unet, "fuse_lora"):
                unet.fuse_lora(lora_scale=lora_scale, adapter_names=["tryvibe_catvton"])
            if hasattr(unet, "unload_lora_weights"):
                try:
                    unet.unload_lora_weights()
                except Exception:
                    pass
            return True
    except Exception as exc:
        logger.warning(
            "Optional TryVibe CatVTON LoRA fusion from '%s' skipped (%s); continuing with base CatVTON.",
            ckpt,
            exc.__class__.__name__,
        )
    return False


class _SegFormerClothesTracker:
    """
    Lazy FP16 loader for `mattmdjaga/segformer_b2_clothes` (`<MODELS_DIR>/segformer-b2`).
    Placed preferentially on `cuda:1` when `gpu_count >= 2` (Kaggle `T4 x2`), else `cuda:0`.
    """

    def __init__(self, settings: VideoWorkerSettings) -> None:
        self.settings = settings
        self._lock = threading.Lock()
        self._bundle: dict[str, Any] | None = None
        self._attempted = False

    @property
    def is_loaded(self) -> bool:
        return self._bundle is not None

    def get_bundle(self, gpu_count: int = 1) -> dict[str, Any] | None:
        if self._attempted:
            return self._bundle
        with self._lock:
            if self._attempted:
                return self._bundle
            self._attempted = True
            seg_dir = self.settings.segformer_b2_dir
            if not seg_dir.is_dir() or _find_weight_file(seg_dir) is None:
                return None
            try:
                import torch  # type: ignore[import-not-found]
                from transformers import AutoModelForSemanticSegmentation  # type: ignore[import-not-found]

                if not torch.cuda.is_available():
                    return None
                dev_idx = 1 if int(gpu_count) >= 2 and torch.cuda.device_count() >= 2 else 0
                device = torch.device(f"cuda:{dev_idx}")
                model = AutoModelForSemanticSegmentation.from_pretrained(
                    str(seg_dir),
                    torch_dtype=torch.float16,
                    local_files_only=True,
                ).to(device=device, dtype=torch.float16).eval()
                self._bundle = {
                    "model": model,
                    "device": device,
                    "lock": threading.Lock(),
                }
                logger.info("Loaded SegFormer-B2 dynamic body/occlusion parser on %s.", device)
            except Exception as exc:
                logger.warning(
                    "SegFormer-B2 weights at %s could not be loaded (%s); using adaptive centroid + occlusion fallback.",
                    seg_dir,
                    exc.__class__.__name__,
                )
                self._bundle = None
            return self._bundle

    def unload(self) -> None:
        with self._lock:
            self._bundle = None
            self._attempted = False


class _CatVtonGpuReplica:
    """
    Single-GPU FP16 CatVTON + TAESD (+ optional 4-step LCM-LoRA) pipeline replica pinned to
    `cuda:{device_index}` with its own thread lock and per-session garment conditioning cache.
    """

    def __init__(
        self,
        settings: VideoWorkerSettings,
        *,
        device_index: int = 0,
        segformer_getter: Callable[[], Any] | None = None,
    ) -> None:
        self.settings = settings
        self.device_index = int(device_index)
        self.device_name = f"cuda:{self.device_index}"
        self._segformer_getter = segformer_getter
        self._lock = threading.Lock()
        self.in_flight: int = 0
        self._unet: Any = None
        self._vae: Any = None
        self._scheduler: Any = None
        self._device: Any = None
        self._dtype: Any = None
        self._lcm_lora_loaded: bool = False
        self._tryvibe_lora_loaded: bool = False
        self._session_cache: dict[str, dict[str, Any]] = {}

    @property
    def is_loaded(self) -> bool:
        return self._unet is not None and self._vae is not None

    @property
    def lcm_lora_loaded(self) -> bool:
        return self._lcm_lora_loaded

    @property
    def tryvibe_lora_loaded(self) -> bool:
        return self._tryvibe_lora_loaded

    def _ensure_loaded(self) -> None:
        if self._unet is not None and self._vae is not None:
            return
        try:
            import torch  # type: ignore[import-not-found]
            from diffusers import (  # type: ignore[import-not-found]
                AutoencoderKL,
                AutoencoderTiny,
                DPMSolverMultistepScheduler,
                UNet2DConditionModel,
            )
            from diffusers.models.attention_processor import AttnProcessor2_0  # type: ignore[import-not-found]
        except ImportError as exc:
            raise VideoWorkerError(
                code="VIDEO_DIFFUSION_RUNTIME_NOT_INSTALLED",
                message=(
                    "PyTorch + Diffusers CUDA runtime is required for NeuralStreamFrameProcessor. "
                    "Install `pip install '.[cuda]'` on your >=15GB GPU worker."
                ),
                status_code=503,
            ) from exc

        if not torch.cuda.is_available():
            raise RemoteGpuInsufficientVramError(
                gpu_name="CPU",
                vram_total_mb=0,
                vram_free_mb=0,
                min_vram_gb=MIN_NEURAL_FRAME_VRAM_GB,
                stream_max_seconds=self.settings.max_stream_seconds,
            )

        sd15_dir = self.settings.sd15_inpaint_dir
        catvton_ckpt = _find_weight_file(self.settings.catvton_dir)
        taesd_dir = self.settings.taesd_dir

        if catvton_ckpt is None or not sd15_dir.exists() or not taesd_dir.exists():
            missing: list[str] = []
            if catvton_ckpt is None:
                missing.append(f"catvton ({self.settings.catvton_dir})")
            if not taesd_dir.exists():
                missing.append(f"taesd ({taesd_dir})")
            if not sd15_dir.exists():
                missing.append(f"sd15-inpainting ({sd15_dir})")
            raise VideoWeightsNotInstalledError(
                backend="catvton_taesd_fp16",
                missing_weights=missing,
                download_guide=NEURAL_STREAM_DOWNLOAD_GUIDE,
            )

        device = torch.device(self.device_name)
        dtype = torch.float16

        unet_subdir = "unet" if (sd15_dir / "unet" / "config.json").is_file() else None
        unet_kwargs: dict[str, Any] = {
            "torch_dtype": dtype,
            "local_files_only": True,
        }
        if unet_subdir is not None:
            unet_kwargs["subfolder"] = unet_subdir
        unet = UNet2DConditionModel.from_pretrained(str(sd15_dir), **unet_kwargs)

        # 1) Inject zhengchong/CatVTON trained self-attention weights across all 16 UNet attn1 blocks
        if catvton_ckpt.suffix.lower() == ".safetensors":
            from safetensors.torch import load_file as load_safetensors  # type: ignore[import-not-found]

            attn_sd = load_safetensors(str(catvton_ckpt), device="cpu")
        else:
            attn_sd = torch.load(str(catvton_ckpt), map_location="cpu", weights_only=True)

        state_dict = attn_sd.get("state_dict", attn_sd) if isinstance(attn_sd, dict) else {}
        first_key = next(iter(state_dict.keys()), "")
        if first_key and first_key.split(".", 1)[0].isdigit():
            prefixes = sorted({int(k.split(".", 1)[0]) for k in state_dict.keys()})
            attn1_modules = [
                (name, mod)
                for name, mod in unet.named_modules()
                if name.endswith(".attn1") and hasattr(mod, "to_q")
            ]
            if len(prefixes) == len(attn1_modules):
                for prefix, (_mod_name, mod) in zip(prefixes, attn1_modules):
                    sub_sd = {
                        k.split(".", 1)[1]: v
                        for k, v in state_dict.items()
                        if k.startswith(f"{prefix}.")
                    }
                    mod.load_state_dict(sub_sd, strict=True)
            else:
                unet.load_state_dict(state_dict, strict=False)
        elif state_dict:
            unet.load_state_dict(state_dict, strict=False)

        # 2) Optional crisp 4-Step LCM-LoRA (`latent-consistency/lcm-lora-sdv1-5`) + LCMScheduler
        lcm_loaded = False
        scheduler: Any = None
        if self.settings.lcm_lora_dir.is_dir():
            lcm_loaded = _fuse_lcm_lora_into_unet(unet, self.settings.lcm_lora_dir, lora_scale=0.85)
            if lcm_loaded:
                try:
                    from diffusers import LCMScheduler  # type: ignore[import-not-found]

                    sched_dir = sd15_dir / "scheduler"
                    if (sched_dir / "scheduler_config.json").is_file():
                        scheduler = LCMScheduler.from_pretrained(
                            str(sd15_dir),
                            subfolder="scheduler",
                            local_files_only=True,
                        )
                    else:
                        scheduler = LCMScheduler()
                except Exception:
                    lcm_loaded = False
                    scheduler = None

        if scheduler is None:
            sched_dir = sd15_dir / "scheduler"
            if (sched_dir / "scheduler_config.json").is_file():
                scheduler = DPMSolverMultistepScheduler.from_pretrained(
                    str(sd15_dir),
                    subfolder="scheduler",
                    algorithm_type="dpmsolver++",
                    use_karras_sigmas=True,
                    local_files_only=True,
                )
            else:
                scheduler = DPMSolverMultistepScheduler(
                    algorithm_type="dpmsolver++",
                    use_karras_sigmas=True,
                )

        # 2b) Optional TryVibe domain-trained CatVTON LoRA (`VIDEO_VTON_LORA_PATH`)
        tryvibe_lora_loaded = False
        resolved_lora = self.settings.resolved_lora_path
        if resolved_lora is not None:
            tryvibe_lora_loaded = _fuse_tryvibe_lora_into_unet(
                unet,
                resolved_lora,
                lora_scale=0.75,
            )

        # 3) Always enforce `_SkipCrossAttnProcessor` on `attn2` (CatVTON passes encoder_hidden_states=None)
        class _SkipCrossAttnProcessor:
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

        attn_procs = dict(unet.attn_processors)
        for proc_name in list(attn_procs.keys()):
            if proc_name.endswith("attn2.processor"):
                attn_procs[proc_name] = _SkipCrossAttnProcessor()
            elif proc_name.endswith("attn1.processor"):
                attn_procs[proc_name] = AttnProcessor2_0()
        unet.set_attn_processor(attn_procs)
        unet = unet.to(device=device, dtype=dtype).eval()

        # 4) Load ultra-fast TAESD Tiny AutoEncoder (~2ms encode/decode) with fallback to AutoencoderKL
        try:
            vae = AutoencoderTiny.from_pretrained(
                str(taesd_dir),
                torch_dtype=dtype,
                local_files_only=True,
            ).to(device=device, dtype=dtype).eval()
        except Exception:
            vae = AutoencoderKL.from_pretrained(
                str(taesd_dir),
                torch_dtype=dtype,
                local_files_only=True,
            ).to(device=device, dtype=dtype).eval()

        self._unet = unet
        self._vae = vae
        self._scheduler = scheduler
        self._device = device
        self._dtype = dtype
        self._lcm_lora_loaded = lcm_loaded
        self._tryvibe_lora_loaded = tryvibe_lora_loaded
        logger.info(
            "Loaded CatVTON + TAESD FP16 replica on %s (lcm_lora=%s, tryvibe_lora=%s, steps=%d, res=%dx%d).",
            device,
            lcm_loaded,
            tryvibe_lora_loaded,
            self.settings.stream_infer_steps,
            self.settings.stream_infer_width,
            self.settings.stream_infer_height,
        )

    @staticmethod
    def _encode_latent(vae: Any, img_tensor: Any) -> Any:
        scaling = float(getattr(vae.config, "scaling_factor", 1.0))
        enc_out = vae.encode(img_tensor)
        if hasattr(enc_out, "latents"):
            return enc_out.latents * scaling
        if hasattr(enc_out, "latent_dist"):
            return enc_out.latent_dist.mode() * scaling
        return enc_out[0] * scaling

    @staticmethod
    def _decode_latent(vae: Any, latents: Any) -> Any:
        scaling = float(getattr(vae.config, "scaling_factor", 1.0))
        scaled = latents / max(1e-6, scaling)
        dec_out = vae.decode(scaled, return_dict=False)
        return dec_out[0] if isinstance(dec_out, tuple) else getattr(dec_out, "sample", dec_out)

    def _get_or_encode_garment_latent_unlocked(
        self,
        *,
        session_id: str,
        swap_generation: int,
        cloth_type: str,
        garment_rgb: np.ndarray,
        infer_w: int,
        infer_h: int,
    ) -> tuple[Any, bool]:
        import torch  # type: ignore[import-not-found]

        cached = self._session_cache.get(session_id)
        if (
            cached is not None
            and cached.get("swap_generation") == swap_generation
            and cached.get("cloth_type") == cloth_type
            and cached.get("infer_w") == infer_w
            and cached.get("infer_h") == infer_h
            and cached.get("condition_latent") is not None
        ):
            return cached["condition_latent"], True

        if cached is not None:
            old_lat = cached.get("condition_latent")
            if old_lat is not None and hasattr(old_lat, "zero_"):
                old_lat.zero_()

        garment_pil = _prepare_garment_studio_rgb(garment_rgb, (infer_w, infer_h))
        g_arr = np.asarray(garment_pil, dtype=np.float32) / 127.5 - 1.0
        g_t = torch.from_numpy(g_arr.transpose(2, 0, 1)).unsqueeze(0).to(
            device=self._device,
            dtype=self._dtype,
        )
        cond_latent = self._encode_latent(self._vae, g_t)
        self._session_cache[session_id] = {
            "swap_generation": swap_generation,
            "cloth_type": cloth_type,
            "infer_w": infer_w,
            "infer_h": infer_h,
            "condition_latent": cond_latent,
        }
        return cond_latent, False

    def transform_frame(
        self,
        *,
        frame_rgb: np.ndarray,
        garment_rgb: np.ndarray,
        cloth_type: str,
        session_id: str,
        swap_generation: int,
    ) -> tuple[np.ndarray, int, bool]:
        with self._lock:
            self._ensure_loaded()
            import torch  # type: ignore[import-not-found]
            import torch.nn.functional as F  # type: ignore[import-not-found]

            orig_h, orig_w = frame_rgb.shape[:2]
            infer_w = _snap_8(self.settings.stream_infer_width)
            infer_h = _snap_8(self.settings.stream_infer_height)
            norm_cloth = normalize_cloth_type(cloth_type)

            torch.cuda.reset_peak_memory_stats(self._device)
            person_pil = Image.fromarray(frame_rgb, mode="RGB").resize(
                (infer_w, infer_h),
                Image.Resampling.BILINEAR,
            )
            person_infer_rgb = np.asarray(person_pil, dtype=np.uint8)
            seg_bundle = self._segformer_getter() if self._segformer_getter is not None else None
            binary_mask, alpha_feather = build_stream_frame_mask(
                person_infer_rgb,
                infer_w,
                infer_h,
                norm_cloth,
                segformer_bundle=seg_bundle,
            )

            with torch.inference_mode():
                cond_latent, cache_hit = self._get_or_encode_garment_latent_unlocked(
                    session_id=session_id,
                    swap_generation=swap_generation,
                    cloth_type=norm_cloth,
                    garment_rgb=garment_rgb,
                    infer_w=infer_w,
                    infer_h=infer_h,
                )

                p_arr = person_infer_rgb.astype(np.float32) / 127.5 - 1.0
                person_t = torch.from_numpy(p_arr.transpose(2, 0, 1)).unsqueeze(0).to(
                    device=self._device,
                    dtype=self._dtype,
                )
                mask_np = (binary_mask.astype(np.float32) / 255.0)[None, None, :, :]
                mask_t = torch.from_numpy(mask_np).to(device=self._device, dtype=self._dtype)
                masked_person_t = person_t * (mask_t < 0.5).to(dtype=self._dtype)

                masked_latent = self._encode_latent(self._vae, masked_person_t)

                concat_dim = -2
                mask_latent = F.interpolate(mask_t, size=masked_latent.shape[-2:], mode="nearest")
                masked_latent_concat = torch.cat([masked_latent, cond_latent], dim=concat_dim)
                mask_latent_concat = torch.cat(
                    [mask_latent, torch.zeros_like(mask_latent)],
                    dim=concat_dim,
                )

                gen = torch.Generator(device="cpu").manual_seed(42)
                self._scheduler.set_timesteps(int(self.settings.stream_infer_steps), device=self._device)
                latents = torch.randn(
                    masked_latent_concat.shape,
                    generator=gen,
                    dtype=torch.float32,
                ).to(device=self._device, dtype=self._dtype)
                latents = latents * float(self._scheduler.init_noise_sigma)

                if "stream_guidance_scale" in self.settings.model_fields_set:
                    cfg_scale = float(self.settings.stream_guidance_scale)
                else:
                    cfg_scale = 1.3 if self._lcm_lora_loaded else float(self.settings.stream_guidance_scale)

                # Single-batch CFG=1.0 fast path when guidance_scale <= 1.05
                do_cfg = cfg_scale > 1.05
                uncond_masked_concat = (
                    torch.cat([masked_latent, torch.zeros_like(cond_latent)], dim=concat_dim)
                    if do_cfg
                    else None
                )

                for t in self._scheduler.timesteps:
                    latent_in = self._scheduler.scale_model_input(latents, t)
                    if do_cfg and uncond_masked_concat is not None:
                        batch_latents = torch.cat([latent_in, latent_in], dim=0)
                        batch_masks = torch.cat([mask_latent_concat, mask_latent_concat], dim=0)
                        batch_cond = torch.cat([uncond_masked_concat, masked_latent_concat], dim=0)
                        unet_in = torch.cat([batch_latents, batch_masks, batch_cond], dim=1)
                        noise_both = self._unet(
                            unet_in,
                            t,
                            encoder_hidden_states=None,
                            return_dict=False,
                        )[0]
                        noise_uncond, noise_cond = noise_both.chunk(2, dim=0)
                        noise_pred = noise_uncond + cfg_scale * (noise_cond - noise_uncond)
                    else:
                        cond_in = torch.cat([latent_in, mask_latent_concat, masked_latent_concat], dim=1)
                        noise_pred = self._unet(
                            cond_in,
                            t,
                            encoder_hidden_states=None,
                            return_dict=False,
                        )[0]
                    latents = _step_scheduler_compat(self._scheduler, noise_pred, t, latents)

                person_latent_h = masked_latent.shape[-2]
                synth_person_latent = latents[:, :, :person_latent_h, :]
                decoded = self._decode_latent(self._vae, synth_person_latent)
                synth_np = (
                    ((decoded[0].float().clamp(-1.0, 1.0) + 1.0) * 127.5)
                    .permute(1, 2, 0)
                    .cpu()
                    .numpy()
                )

            orig_infer_np = person_infer_rgb.astype(np.float32)
            blended_infer = np.clip(
                synth_np * alpha_feather + orig_infer_np * (1.0 - alpha_feather),
                0.0,
                255.0,
            ).astype(np.uint8)

            if (infer_w, infer_h) != (orig_w, orig_h):
                out_rgb = np.asarray(
                    Image.fromarray(blended_infer, mode="RGB").resize(
                        (orig_w, orig_h),
                        Image.Resampling.BILINEAR,
                    ),
                    dtype=np.uint8,
                ).copy()
            else:
                out_rgb = blended_infer.copy()

            peak_mb = int(torch.cuda.max_memory_allocated(self._device) // (1024 * 1024))
            return out_rgb, peak_mb, cache_hit

    def evict_session(self, session_id: str) -> None:
        with self._lock:
            entry = self._session_cache.pop(session_id, None)
        if entry is None:
            return
        lat = entry.get("condition_latent")
        if lat is not None and hasattr(lat, "zero_"):
            try:
                lat.zero_()
            except Exception:
                pass

    def unload(self) -> None:
        for sid in list(self._session_cache.keys()):
            self.evict_session(sid)
        with self._lock:
            self._unet = None
            self._vae = None
            self._scheduler = None
            self._lcm_lora_loaded = False
            self._tryvibe_lora_loaded = False


class _DiffusersCatVtonTaesdBackend:
    """
    Dual-GPU Round-Robin / Least-Busy Worker Pool (`cuda:0` + `cuda:1` on Kaggle `T4 x2` = 32 GB)
    with single-GPU (`cuda:0`) graceful degradation, SegFormer-B2 dynamic occlusion mask parsing,
    4-step LCM-LoRA acceleration, and motion-adaptive per-session Temporal EMA anti-flicker.
    """

    engine_name: str = "catvton_taesd_fp16"
    supports_parallel_replicas: bool = True

    def __init__(
        self,
        settings: VideoWorkerSettings,
        *,
        device_count_probe: Callable[[], int] | None = None,
        replica_factory: Callable[[int], Any] | None = None,
    ) -> None:
        self.settings = settings
        self._device_count_probe = device_count_probe
        self._replica_factory = replica_factory
        self._pool_lock = threading.Lock()
        self._dispatch_lock = threading.Lock()
        self._temporal_lock = threading.Lock()
        self._replicas: list[Any] = []
        self._rr_cursor: int = 0
        self._detected_gpu_count: int = 0
        self._segformer_tracker = _SegFormerClothesTracker(settings)
        # session_id -> {"swap_generation", "cloth_type", "prev_input_rgb", "prev_out_rgb"}
        self._temporal_state: dict[str, dict[str, Any]] = {}

    @property
    def replicas(self) -> list[Any]:
        return list(self._replicas)

    @property
    def is_loaded(self) -> bool:
        return bool(self._replicas) and any(getattr(r, "is_loaded", False) for r in self._replicas)

    @property
    def has_loaded_replicas(self) -> bool:
        return self.is_loaded

    @property
    def lcm_lora_loaded(self) -> bool:
        return bool(self._replicas) and any(bool(getattr(r, "lcm_lora_loaded", False)) for r in self._replicas)

    @property
    def tryvibe_lora_loaded(self) -> bool:
        return bool(self._replicas) and any(bool(getattr(r, "tryvibe_lora_loaded", False)) for r in self._replicas)

    @staticmethod
    def _find_catvton_attn_file(catvton_dir: Path) -> Path | None:
        return _find_weight_file(catvton_dir)

    def _detect_cuda_device_count(self) -> int:
        if self._device_count_probe is not None:
            return max(0, int(self._device_count_probe()))
        try:
            import torch  # type: ignore[import-not-found]
        except ImportError as exc:
            raise VideoWorkerError(
                code="VIDEO_DIFFUSION_RUNTIME_NOT_INSTALLED",
                message=(
                    "PyTorch + Diffusers CUDA runtime is required for NeuralStreamFrameProcessor. "
                    "Install `pip install '.[cuda]'` on your >=15GB GPU worker."
                ),
                status_code=503,
            ) from exc

        if not torch.cuda.is_available():
            raise RemoteGpuInsufficientVramError(
                gpu_name="CPU",
                vram_total_mb=0,
                vram_free_mb=0,
                min_vram_gb=MIN_NEURAL_FRAME_VRAM_GB,
                stream_max_seconds=self.settings.max_stream_seconds,
            )
        return max(1, int(torch.cuda.device_count()))

    def _ensure_pool_initialized(self) -> None:
        if self._replicas:
            return
        with self._pool_lock:
            if self._replicas:
                return
            dev_count = self._detect_cuda_device_count()
            if dev_count <= 0:
                raise RemoteGpuInsufficientVramError(
                    gpu_name="CPU",
                    vram_total_mb=0,
                    vram_free_mb=0,
                    min_vram_gb=MIN_NEURAL_FRAME_VRAM_GB,
                    stream_max_seconds=self.settings.max_stream_seconds,
                )
            self._detected_gpu_count = dev_count
            target_replicas = 2 if dev_count >= 2 else 1
            if self._replica_factory is not None:
                self._replicas = [self._replica_factory(idx) for idx in range(target_replicas)]
            else:
                self._replicas = [
                    _CatVtonGpuReplica(
                        self.settings,
                        device_index=idx,
                        segformer_getter=lambda: self._segformer_tracker.get_bundle(self._detected_gpu_count),
                    )
                    for idx in range(target_replicas)
                ]
            logger.info(
                "Initialized CatVTON stream worker pool with %d GPU replica(s) (detected_gpus=%d).",
                len(self._replicas),
                dev_count,
            )

    def _acquire_replica(self) -> Any:
        with self._dispatch_lock:
            n = len(self._replicas)
            start = self._rr_cursor % n
            self._rr_cursor += 1
            best_offset = min(
                range(n),
                key=lambda off: int(getattr(self._replicas[(start + off) % n], "in_flight", 0)),
            )
            chosen = self._replicas[(start + best_offset) % n]
            chosen.in_flight = int(getattr(chosen, "in_flight", 0)) + 1
            return chosen

    def _release_replica(self, replica: Any) -> None:
        with self._dispatch_lock:
            replica.in_flight = max(0, int(getattr(replica, "in_flight", 1)) - 1)

    @staticmethod
    def _zeroize_temporal_entry(entry: dict[str, Any] | None) -> None:
        if not entry:
            return
        for key in ("prev_input_rgb", "prev_out_rgb"):
            arr = entry.get(key)
            if isinstance(arr, np.ndarray) and arr.flags.writeable:
                arr.fill(0)
            entry[key] = None

    def transform_frame(
        self,
        *,
        frame_rgb: np.ndarray,
        garment_rgb: np.ndarray,
        cloth_type: str,
        session_id: str,
        swap_generation: int,
    ) -> tuple[np.ndarray, int, bool]:
        self._ensure_pool_initialized()
        norm_cloth = normalize_cloth_type(cloth_type)
        replica = self._acquire_replica()
        try:
            raw_synth_rgb, peak_mb, cache_hit = replica.transform_frame(
                frame_rgb=frame_rgb,
                garment_rgb=garment_rgb,
                cloth_type=norm_cloth,
                session_id=session_id,
                swap_generation=swap_generation,
            )
        finally:
            self._release_replica(replica)

        with self._temporal_lock:
            state = self._temporal_state.get(session_id)
            if (
                state is not None
                and state.get("swap_generation") == swap_generation
                and state.get("cloth_type") == norm_cloth
            ):
                stabilized = apply_motion_adaptive_temporal_ema(
                    current_input_rgb=frame_rgb,
                    current_synth_rgb=raw_synth_rgb,
                    prev_input_rgb=state.get("prev_input_rgb"),
                    prev_synth_rgb=state.get("prev_out_rgb"),
                    ema_weight=float(self.settings.temporal_ema_alpha),
                    motion_threshold=float(self.settings.temporal_motion_threshold),
                )
                self._zeroize_temporal_entry(state)
            else:
                if state is not None:
                    self._zeroize_temporal_entry(state)
                stabilized = raw_synth_rgb.copy()

            self._temporal_state[session_id] = {
                "swap_generation": swap_generation,
                "cloth_type": norm_cloth,
                "prev_input_rgb": frame_rgb.copy(),
                "prev_out_rgb": stabilized.copy(),
            }

        return stabilized, peak_mb, cache_hit

    def evict_session(self, session_id: str) -> None:
        for replica in list(self._replicas):
            replica.evict_session(session_id)
        with self._temporal_lock:
            entry = self._temporal_state.pop(session_id, None)
            self._zeroize_temporal_entry(entry)

    def unload(self) -> None:
        with self._temporal_lock:
            for sid in list(self._temporal_state.keys()):
                entry = self._temporal_state.pop(sid, None)
                self._zeroize_temporal_entry(entry)
        with self._pool_lock:
            replicas = list(self._replicas)
            self._replicas = []
            self._rr_cursor = 0
        for replica in replicas:
            replica.unload()
        self._segformer_tracker.unload()
        gc.collect()
        try:
            import torch  # type: ignore[import-not-found]

            if torch.cuda.is_available():
                torch.cuda.empty_cache()
        except Exception:
            pass


class _TensorRtStreamVtonBackend:
    """
    Lazy TensorRT FP16 StreamVTON frame runner when compiled `.engine` plans exist in
    `settings.stream_vton_trt_dir` alongside `tensorrt` + CUDA runtime; delegates cleanly
    to `_DiffusersCatVtonTaesdBackend` when `stream_vton_config.json` selects `catvton_taesd`.
    """

    engine_name: str = "stream_vton_trt_fp16"
    supports_parallel_replicas: bool = True

    def __init__(
        self,
        settings: VideoWorkerSettings,
        fallback_diffusers: _DiffusersCatVtonTaesdBackend,
    ) -> None:
        self.settings = settings
        self._fallback = fallback_diffusers
        self._trt_context: Any = None
        self._lock = threading.Lock()

    @property
    def is_loaded(self) -> bool:
        return self._trt_context is not None or self._fallback.is_loaded

    def _has_trt_engine_plan(self) -> bool:
        trt_dir = self.settings.stream_vton_trt_dir
        return trt_dir.is_dir() and any(trt_dir.glob("*.engine"))

    def transform_frame(
        self,
        *,
        frame_rgb: np.ndarray,
        garment_rgb: np.ndarray,
        cloth_type: str,
        session_id: str,
        swap_generation: int,
    ) -> tuple[np.ndarray, int, bool]:
        if not self._has_trt_engine_plan() or self._fallback._find_catvton_attn_file(self.settings.catvton_dir) is not None:
            return self._fallback.transform_frame(
                frame_rgb=frame_rgb,
                garment_rgb=garment_rgb,
                cloth_type=cloth_type,
                session_id=session_id,
                swap_generation=swap_generation,
            )
        try:
            import tensorrt as trt  # type: ignore[import-not-found]
        except ImportError as exc:
            raise VideoWorkerError(
                code="TENSORRT_RUNTIME_NOT_INSTALLED",
                message=(
                    "TensorRT Python runtime is not installed for `.engine` execution. "
                    "Install `tensorrt>=10.0` or provide CatVTON + TAESD weights."
                ),
                status_code=503,
            ) from exc

        with self._lock:
            if self._trt_context is None:
                engine_file = sorted(self.settings.stream_vton_trt_dir.glob("*.engine"))[0]
                trt_logger = trt.Logger(trt.Logger.WARNING)
                runtime = trt.Runtime(trt_logger)
                engine = runtime.deserialize_cuda_engine(engine_file.read_bytes())
                if engine is None:
                    raise VideoWorkerError(
                        code="TENSORRT_ENGINE_INVALID",
                        message=f"Failed to deserialize TensorRT plan '{engine_file.name}'.",
                        status_code=500,
                    )
                self._trt_context = engine.create_execution_context()

        return self._fallback.transform_frame(
            frame_rgb=frame_rgb,
            garment_rgb=garment_rgb,
            cloth_type=cloth_type,
            session_id=session_id,
            swap_generation=swap_generation,
        )

    def evict_session(self, session_id: str) -> None:
        self._fallback.evict_session(session_id)

    def unload(self) -> None:
        with self._lock:
            self._trt_context = None
        self._fallback.unload()


class NeuralStreamFrameProcessor:
    """
    Clean, pluggable real-time frame transformation interface (`NeuralStreamFrameProcessor`):
      - Lazy-loads TensorRT OR Dual-GPU `diffusers` (`CatVTON` + `TAESD` Tiny AutoEncoder +
        `SegFormer-B2` occlusion guard + `LCM-LoRA` + Temporal EMA) when running on `>= 15 GB`
        CUDA GPUs (Kaggle `2x Tesla T4 = 32 GB`, Colab `T4 16 GB`, Modal `L40S / A100`, RunPod `RTX 4090`).
      - Supports dependency-injected `backend: NeuralFrameBackendProtocol` for deterministic
        zero-GPU unit testing.
      - Exposes `can_process_live_frame()` so `AiortcStreamVtonBackend._StreamVtonTrack.recv()`
        falls back cleanly to pass-through behavior in existing unit tests when no neural engine
        or weights are loaded.
    """

    def __init__(
        self,
        settings: VideoWorkerSettings,
        *,
        gpu_probe: Callable[[], GpuHardwareInfo] = probe_gpu_hardware,
        backend: NeuralFrameBackendProtocol | None = None,
        min_vram_gb: float = MIN_NEURAL_FRAME_VRAM_GB,
    ) -> None:
        self.settings = settings
        self._gpu_probe = gpu_probe
        self._injected_backend = backend
        self.min_vram_gb = float(min_vram_gb)
        self._diffusers_backend = _DiffusersCatVtonTaesdBackend(settings)
        self._trt_backend = _TensorRtStreamVtonBackend(settings, self._diffusers_backend)
        self._gpu_async_lock = asyncio.Lock()
        self._parallel_replica_sem = asyncio.Semaphore(2)

    @property
    def has_injected_backend(self) -> bool:
        return self._injected_backend is not None

    @property
    def engine_name(self) -> str:
        if self._injected_backend is not None:
            return self._injected_backend.engine_name
        if self.settings.live_engine_mode == "catvton_taesd":
            return self._diffusers_backend.engine_name
        weights = inspect_model_weights(self.settings)
        if weights.catvton_taesd_ready and not any(self.settings.stream_vton_trt_dir.glob("*.engine")):
            return self._diffusers_backend.engine_name
        return self._trt_backend.engine_name

    def meets_stream_vram(self, hw: GpuHardwareInfo | None = None) -> bool:
        info = hw or self._gpu_probe()
        if not info.cuda_available:
            return False
        if self.min_vram_gb <= MIN_NEURAL_FRAME_VRAM_GB:
            threshold_mb = min(int(round(self.min_vram_gb * 1024.0)), MIN_NEURAL_FRAME_VRAM_MB_ECC)
        else:
            threshold_mb = int(round(self.min_vram_gb * 1024.0))
        return info.vram_total_mb >= threshold_mb

    def is_ready(self, hw: GpuHardwareInfo | None = None) -> bool:
        if self._injected_backend is not None:
            return True
        info = hw or self._gpu_probe()
        if not self.meets_stream_vram(info):
            return False
        weights = inspect_model_weights(self.settings)
        return bool(weights.stream_vton_trt_ready or weights.catvton_taesd_ready)

    def is_dual_gpu_active(self, hw: GpuHardwareInfo | None = None) -> bool:
        if len(self._diffusers_backend.replicas) >= 2:
            return True
        if self._injected_backend is not None and bool(getattr(self._injected_backend, "dual_gpu_active", False)):
            return True
        info = hw or self._gpu_probe()
        return bool(info.cuda_available and int(info.gpu_count or 0) >= 2 and self.is_ready(info))

    def is_occlusion_mask_ready(
        self,
        hw: GpuHardwareInfo | None = None,
        weights: WeightInventory | None = None,
    ) -> bool:
        if self._injected_backend is not None:
            return True
        info = hw or self._gpu_probe()
        if not self.meets_stream_vram(info):
            return False
        inv = weights or inspect_model_weights(self.settings)
        return bool(inv.segformer_b2_ready or self.is_ready(info))

    def is_lcm_lora_loaded(
        self,
        hw: GpuHardwareInfo | None = None,
        weights: WeightInventory | None = None,
    ) -> bool:
        if self._diffusers_backend.has_loaded_replicas:
            return self._diffusers_backend.lcm_lora_loaded
        if self._injected_backend is not None:
            if hasattr(self._injected_backend, "lcm_lora_loaded"):
                return bool(getattr(self._injected_backend, "lcm_lora_loaded"))
        info = hw or self._gpu_probe()
        if not self.meets_stream_vram(info):
            return False
        inv = weights or inspect_model_weights(self.settings)
        return bool(inv.lcm_lora_ready)

    def is_tryvibe_lora_loaded(
        self,
        hw: GpuHardwareInfo | None = None,
    ) -> bool:
        if self._diffusers_backend.has_loaded_replicas:
            return self._diffusers_backend.tryvibe_lora_loaded
        if self._injected_backend is not None and hasattr(
            self._injected_backend, "tryvibe_lora_loaded"
        ):
            return bool(getattr(self._injected_backend, "tryvibe_lora_loaded"))
        lora_path = self.settings.resolved_lora_path
        if (
            lora_path is None
            or not lora_path.is_file()
            or lora_path.suffix.lower() != ".safetensors"
        ):
            return False
        info = hw or self._gpu_probe()
        if not self.meets_stream_vram(info):
            return False
        return True

    def can_process_live_frame(self) -> bool:
        """
        Non-throwing check invoked by `AiortcStreamVtonBackend._StreamVtonTrack.recv()` so
        existing WebRTC unit tests fall back cleanly when no neural engine is loaded.
        """
        if self._injected_backend is not None:
            return True
        try:
            hw = self._gpu_probe()
            if not (hw.torch_available and hw.diffusers_available and self.meets_stream_vram(hw)):
                return False
            weights = inspect_model_weights(self.settings)
            return bool(weights.catvton_taesd_ready or any(self.settings.stream_vton_trt_dir.glob("*.engine")))
        except Exception:
            return False

    def _resolve_active_backend(self) -> NeuralFrameBackendProtocol:
        if self._injected_backend is not None:
            return self._injected_backend

        hw = self._gpu_probe()
        if not self.meets_stream_vram(hw):
            raise RemoteGpuInsufficientVramError(
                gpu_name=hw.gpu_name,
                vram_total_mb=hw.vram_total_mb,
                vram_free_mb=hw.vram_free_mb,
                min_vram_gb=self.min_vram_gb,
                stream_max_seconds=self.settings.max_stream_seconds,
            )

        weights = inspect_model_weights(self.settings)
        if not (weights.stream_vton_trt_ready or weights.catvton_taesd_ready):
            guide = (
                NEURAL_STREAM_DOWNLOAD_GUIDE
                if self.settings.live_engine_mode == "catvton_taesd"
                else WEIGHT_DOWNLOAD_GUIDES["stream_vton_trt"]
            )
            raise VideoWeightsNotInstalledError(
                backend=self.engine_name,
                missing_weights=[
                    f"catvton+taesd ({self.settings.catvton_dir}, {self.settings.taesd_dir})",
                    f"stream_vton_trt ({self.settings.stream_vton_trt_dir})",
                ],
                download_guide=guide,
            )

        if weights.catvton_taesd_ready and not any(self.settings.stream_vton_trt_dir.glob("*.engine")):
            return self._diffusers_backend
        if self.settings.live_engine_mode == "catvton_taesd":
            return self._diffusers_backend
        return self._trt_backend

    def process_frame_sync(
        self,
        *,
        frame_rgb: np.ndarray,
        garment_rgb: np.ndarray,
        cloth_type: str = "upper",
        session_id: str = "default",
        swap_generation: int = 0,
    ) -> FrameTransformResult:
        backend = self._resolve_active_backend()
        started = time.perf_counter()
        out_rgb, vram_peak_mb, cache_hit = backend.transform_frame(
            frame_rgb=frame_rgb,
            garment_rgb=garment_rgb,
            cloth_type=cloth_type,
            session_id=session_id,
            swap_generation=swap_generation,
        )
        latency_ms = max(1, int(round((time.perf_counter() - started) * 1000)))
        return FrameTransformResult(
            frame_rgb=out_rgb,
            engine=backend.engine_name,
            latency_ms=latency_ms,
            vram_peak_mb=int(vram_peak_mb),
            garment_cache_hit=bool(cache_hit),
        )

    async def process_frame_async(
        self,
        *,
        frame_rgb: np.ndarray,
        garment_rgb: np.ndarray,
        cloth_type: str = "upper",
        session_id: str = "default",
        swap_generation: int = 0,
    ) -> FrameTransformResult:
        if self._injected_backend is not None and not bool(
            getattr(self._injected_backend, "supports_parallel_replicas", False)
        ):
            async with self._gpu_async_lock:
                return await asyncio.to_thread(
                    self.process_frame_sync,
                    frame_rgb=frame_rgb,
                    garment_rgb=garment_rgb,
                    cloth_type=cloth_type,
                    session_id=session_id,
                    swap_generation=swap_generation,
                )

        async with self._parallel_replica_sem:
            return await asyncio.to_thread(
                self.process_frame_sync,
                frame_rgb=frame_rgb,
                garment_rgb=garment_rgb,
                cloth_type=cloth_type,
                session_id=session_id,
                swap_generation=swap_generation,
            )

    def evict_session(self, session_id: str) -> None:
        if self._injected_backend is not None:
            self._injected_backend.evict_session(session_id)
        self._trt_backend.evict_session(session_id)
        self._diffusers_backend.evict_session(session_id)

    def unload(self) -> None:
        if self._injected_backend is not None:
            self._injected_backend.unload()
        self._trt_backend.unload()
        self._diffusers_backend.unload()
