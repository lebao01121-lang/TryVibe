from __future__ import annotations

import base64
import io
import logging
import threading
import time
from pathlib import Path
from typing import Any, Literal

import cv2
import numpy as np
from PIL import Image, ImageOps

from app.cache_quota.quota import normalize_garment_slot
from app.providers.photometric_inpaint_provider import (
    _bleed_rgb_into_transparent,
    _is_onnxruntime_available,
    _run_segformer_b0_class_map,
    _run_segformer_class_map,
    _strip_studio_white_border_floodfill,
    create_ort_session_with_fallback,
    resolve_onnx_providers,
)

logger = logging.getLogger("atelier.ai_tryon.depth_and_rig")

RIG_CANVAS_W = 768
RIG_CANVAS_H = 1024
RIG_MARGIN_RATIO = 0.06
RIG_MESH_COLS = 10
RIG_MESH_ROWS = 14

DEPTH_OUT_W = 384
DEPTH_OUT_H = 512
DEPTH_VIT_IN_HW = (518, 518)

GarmentSlot = Literal["upper", "lower", "onePiece", "outerwear"]
SleeveStyle = Literal["sleeveless", "short_sleeve", "long_sleeve"]
DepthBackend = Literal["depth_anything_v2_onnx", "segformer_silhouette_2_5d"]

Z_ORDER_BY_SLOT: dict[GarmentSlot, int] = {
    "lower": 1,
    "onePiece": 2,
    "upper": 3,
    "outerwear": 4,
}

_IMAGENET_MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32)
_IMAGENET_STD = np.array([0.229, 0.224, 0.225], dtype=np.float32)

# ATR-18 (segformer_b2_clothes.onnx) semantic classes:
# 0: BG, 1: Hat, 2: Hair, 3: Sunglasses, 4: Upper, 5: Skirt, 6: Pants, 7: Dress, 8: Belt,
# 9: L-shoe, 10: R-shoe, 11: Face, 12: L-leg, 13: R-leg, 14: L-arm, 15: R-arm, 16: Bag, 17: Scarf
_ATR_FACE_HAIR_HEAD_IDS: tuple[int, ...] = (1, 2, 3, 11)
_ATR_ARM_HAND_IDS: tuple[int, ...] = (14, 15)
_ATR_CLOTH_BY_TYPE: dict[str, tuple[int, ...]] = {
    "upper": (4, 7, 17),
    "outerwear": (4, 7, 17),
    "lower": (5, 6, 8),
    "overall": (4, 5, 6, 7, 8, 17),
    "ao_dai": (4, 5, 6, 7, 8, 17),
}
_ATR_ANY_CLOTH_IDS: tuple[int, ...] = (4, 5, 6, 7, 8, 17)

# TryVibe-8 (segformer_b0_clothes.onnx) semantic classes:
# 0: BACKGROUND, 1: FACE, 2: ARMS, 3: UPPER, 4: LOWER, 5: OVERALL, 6: OUTERWEAR, 7: AO_DAI
_TV8_LOCK_IDS: tuple[int, ...] = (1, 2)
_TV8_GARMENT_IDS: tuple[int, ...] = (3, 4, 5, 6, 7)

_DEPTH_LOCK = threading.Lock()
_DEPTH_SESSION: Any | None = None
_DEPTH_INPUT_NAME: str = ""
_DEPTH_INPUT_HW: tuple[int, int] = DEPTH_VIT_IN_HW
_DEPTH_INPUT_DTYPE: Any = np.float32
_DEPTH_PROVIDER_USED: str = "CPUExecutionProvider"
_DEPTH_FAILED: bool = False


def _get_depth_anything_session() -> tuple[Any, str, tuple[int, int], Any] | None:
    """Lazy-load Depth-Anything-V2-Small ONNX (94 MB) on CoreML (fallback CPU)."""
    global _DEPTH_SESSION, _DEPTH_INPUT_NAME, _DEPTH_INPUT_HW, _DEPTH_INPUT_DTYPE, _DEPTH_PROVIDER_USED, _DEPTH_FAILED
    with _DEPTH_LOCK:
        if _DEPTH_SESSION is not None:
            return _DEPTH_SESSION, _DEPTH_INPUT_NAME, _DEPTH_INPUT_HW, _DEPTH_INPUT_DTYPE
        if _DEPTH_FAILED:
            return None
        if not _is_onnxruntime_available():
            _DEPTH_FAILED = True
            return None
        try:
            from app.config import DEFAULT_DEPTH_ANYTHING_ONNX_PATH, get_settings

            settings = get_settings()
            cfg_path = getattr(settings, "resolved_depth_anything_onnx_path", None)
            onnx_path = Path(cfg_path) if cfg_path else DEFAULT_DEPTH_ANYTHING_ONNX_PATH
            if not onnx_path.is_file():
                alt = DEFAULT_DEPTH_ANYTHING_ONNX_PATH
                onnx_path = alt if alt.is_file() else onnx_path
            if not onnx_path.is_file():
                return None

            t0 = time.perf_counter()
            sess, active_providers = create_ort_session_with_fallback(
                onnx_path,
                use_coreml=bool(getattr(settings, "tryon_onnx_use_coreml", True)),
            )
            inputs = sess.get_inputs()
            if not inputs:
                _DEPTH_FAILED = True
                return None
            inp = inputs[0]
            in_dtype = (
                np.float16
                if "float16" in str(getattr(inp, "type", "")).lower()
                else np.float32
            )
            hw = DEPTH_VIT_IN_HW
            shape = inp.shape
            if isinstance(shape, (list, tuple)) and len(shape) == 4:
                h_d = int(shape[2]) if isinstance(shape[2], int) and shape[2] > 0 else 518
                w_d = int(shape[3]) if isinstance(shape[3], int) and shape[3] > 0 else 518
                hw = (h_d, w_d)
            _DEPTH_SESSION = sess
            _DEPTH_INPUT_NAME = str(inp.name)
            _DEPTH_INPUT_HW = hw
            _DEPTH_INPUT_DTYPE = in_dtype
            _DEPTH_PROVIDER_USED = (
                active_providers[0] if active_providers else "CPUExecutionProvider"
            )
            logger.info(
                "Loaded Depth-Anything-V2 ONNX from %s (provider=%s, input=%s) in %.2fs",
                onnx_path.name,
                _DEPTH_PROVIDER_USED,
                hw,
                time.perf_counter() - t0,
            )
            return _DEPTH_SESSION, _DEPTH_INPUT_NAME, _DEPTH_INPUT_HW, _DEPTH_INPUT_DTYPE
        except Exception as exc:
            logger.warning(
                "Depth-Anything-V2 ONNX unavailable (%s); falling back to SegFormer 2.5D depth",
                exc,
            )
            _DEPTH_FAILED = True
            return None


def _decode_rgb_and_alpha_no_exif(raw_bytes: bytes) -> tuple[np.ndarray, np.ndarray | None]:
    """Decode image bytes strictly in RAM, applying EXIF transpose and returning pure pixels."""
    with Image.open(io.BytesIO(raw_bytes)) as src:
        im = ImageOps.exif_transpose(src)
        has_alpha = im.mode in ("RGBA", "LA", "PA") or (
            im.mode == "P" and "transparency" in im.info
        )
        if has_alpha:
            rgba = np.asarray(im.convert("RGBA"), dtype=np.uint8).copy()
            alpha_ch = rgba[:, :, 3]
            meaningful_alpha = float(np.mean(alpha_ch < 24)) >= 0.02 and float(
                np.mean(alpha_ch >= 48)
            ) >= 0.015
            return rgba[:, :, :3], (alpha_ch if meaningful_alpha else None)
        rgb = np.asarray(im.convert("RGB"), dtype=np.uint8).copy()
        return rgb, None


def _encode_pure_png_data_url(pil_img: Image.Image) -> str:
    """Copy raw pixels into brand-new PIL Image (0% EXIF metadata) and encode PNG data URL."""
    pure = Image.new(pil_img.mode, pil_img.size)
    pure.frombytes(pil_img.tobytes())
    buf = io.BytesIO()
    pure.save(buf, format="PNG", optimize=False)
    return f"data:image/png;base64,{base64.b64encode(buf.getvalue()).decode('ascii')}"


def _compute_skin_mask_rgb(rgb: np.ndarray) -> np.ndarray:
    ycrcb = cv2.cvtColor(rgb, cv2.COLOR_RGB2YCrCb)
    return (
        (ycrcb[:, :, 0] > 55)
        & (ycrcb[:, :, 1] >= 133)
        & (ycrcb[:, :, 1] <= 174)
        & (ycrcb[:, :, 2] >= 77)
        & (ycrcb[:, :, 2] <= 128)
    )


def _isolate_garment_rgba_for_rig(
    rgb: np.ndarray,
    existing_alpha: np.ndarray | None,
) -> tuple[np.ndarray, np.ndarray]:
    """
    Isolate clean garment foreground mask & RGBA array in RAM:
      1. Preserve existing clean transparency when provided (e.g. studio flat-lay RGBA).
      2. Otherwise try ultra-fast `segformer_b0_clothes.onnx` (14 MB) -> strip studio white borders.
      3. Fallback to CIE-LAB border color subtraction + largest connected component.
    """
    h, w = rgb.shape[:2]
    total_px = float(max(1, h * w))

    # 1. Existing transparent cutout
    if existing_alpha is not None:
        rgba = np.dstack([rgb, existing_alpha])
        rgba = _strip_studio_white_border_floodfill(rgba)
        fg = rgba[:, :, 3] >= 28
        if int(np.count_nonzero(fg)) >= int(total_px * 0.012):
            return rgba, fg

    # 2. Fast SegFormer-B0 ONNX garment cutout (excludes background, face, arms)
    seg_b0 = _run_segformer_b0_class_map(Image.fromarray(rgb, mode="RGB"))
    if seg_b0 is not None:
        pred_map, num_cls = seg_b0
        if num_cls >= 8:
            garment_mask = np.isin(pred_map, _TV8_GARMENT_IDS)
        else:
            garment_mask = pred_map > 0
        cov = float(np.count_nonzero(garment_mask)) / total_px
        if 0.018 <= cov <= 0.94:
            alpha_u8 = cv2.GaussianBlur(garment_mask.astype(np.uint8) * 255, (3, 3), sigmaX=0.8)
            rgba = np.dstack([rgb, alpha_u8])
            rgba = _strip_studio_white_border_floodfill(rgba)
            fg = rgba[:, :, 3] >= 28
            if int(np.count_nonzero(fg)) >= int(total_px * 0.015):
                return rgba, fg

    # 3. CIE-LAB border subtraction + studio white floodfill fallback (great for flat-lay studio photos)
    rgba_init = np.dstack([rgb, np.full((h, w), 255, dtype=np.uint8)])
    rgba_stripped = _strip_studio_white_border_floodfill(rgba_init)
    fg_strip = rgba_stripped[:, :, 3] >= 28
    cov_strip = float(np.count_nonzero(fg_strip)) / total_px
    if 0.018 <= cov_strip <= 0.92:
        return rgba_stripped, fg_strip

    bw = max(2, int(round(w * 0.06)))
    bh = max(2, int(round(h * 0.06)))
    lab = cv2.cvtColor(rgb, cv2.COLOR_RGB2LAB).astype(np.float32)
    border_lab = np.concatenate(
        [
            lab[:bh, :, :].reshape(-1, 3),
            lab[-bh:, :, :].reshape(-1, 3),
            lab[bh:-bh, :bw, :].reshape(-1, 3),
            lab[bh:-bh, -bw:, :].reshape(-1, 3),
        ],
        axis=0,
    )
    bg_med = np.median(border_lab, axis=0)
    dist = np.linalg.norm(lab - bg_med[None, None, :], axis=2)
    fg = dist > 14.0

    fg_u8 = fg.astype(np.uint8) * 255
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
    fg_u8 = cv2.morphologyEx(fg_u8, cv2.MORPH_CLOSE, kernel, iterations=2)
    fg_u8 = cv2.morphologyEx(fg_u8, cv2.MORPH_OPEN, kernel, iterations=1)
    num_lbl, labels, stats, _ = cv2.connectedComponentsWithStats(fg_u8, connectivity=8)
    if num_lbl > 1:
        largest_idx = 1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA]))
        fg = labels == largest_idx
    else:
        fg = fg_u8 > 0

    if int(np.count_nonzero(fg)) < int(total_px * 0.012):
        # Last-resort centered bounding ellipse so rig never crashes on very faint images
        fg = np.ones((h, w), dtype=bool)

    alpha_soft = cv2.GaussianBlur(fg.astype(np.uint8) * 255, (3, 3), sigmaX=0.9)
    alpha_soft[~fg] = np.minimum(alpha_soft[~fg], 96)
    return np.dstack([rgb, alpha_soft]), fg


def _central_run_span_px(
    row_bool: np.ndarray,
    center_col: int,
    min_gap: int = 4,
) -> tuple[int, int] | None:
    xs = np.where(row_bool)[0]
    if len(xs) < 2:
        return None
    gaps = np.where(np.diff(xs) > min_gap)[0]
    if len(gaps) == 0:
        return int(xs[0]), int(xs[-1]) + 1
    starts = np.r_[0, gaps + 1]
    ends = np.r_[gaps, len(xs) - 1]
    best_span: tuple[int, int] | None = None
    best_dist = 10**9
    for s_i, e_i in zip(starts, ends):
        c0, c1 = int(xs[s_i]), int(xs[e_i]) + 1
        if c1 - c0 < 4:
            continue
        dist = (
            0
            if c0 <= center_col <= c1
            else min(abs(center_col - c0), abs(center_col - c1))
        )
        if dist < best_dist:
            best_dist = dist
            best_span = (c0, c1)
    return best_span or (int(xs[0]), int(xs[-1]) + 1)


def _band_row_span_norm(
    mask_bool: np.ndarray,
    y_start: int,
    y_end: int,
    fallback_x0: float,
    fallback_x1: float,
    width: int,
    *,
    central_only: bool = False,
    center_col: int | None = None,
) -> tuple[float, float, float | None]:
    """Measure row-wise opaque horizontal span `[x0, x1]` (normalized `[0..1]`) + mean row Y."""
    h = mask_bool.shape[0]
    r0 = max(0, min(h - 1, y_start))
    r1 = max(r0 + 1, min(h, y_end))
    c_col = width // 2 if center_col is None else center_col
    lefts: list[int] = []
    rights: list[int] = []
    row_ys: list[int] = []
    for r in range(r0, r1):
        row = mask_bool[r]
        if central_only:
            span = _central_run_span_px(row, c_col)
            if span is None:
                continue
            c0, c1 = span
        else:
            xs = np.where(row)[0]
            if len(xs) < 2:
                continue
            c0, c1 = int(xs[0]), int(xs[-1]) + 1
        lefts.append(c0)
        rights.append(c1)
        row_ys.append(r)
    if not lefts:
        return fallback_x0, fallback_x1, None
    left = float(np.median(lefts)) / float(width)
    right = float(np.median(rights)) / float(width)
    mean_y = (float(np.mean(row_ys)) + 0.5) / float(h)
    return (
        float(np.clip(left, 0.0, 1.0)),
        float(np.clip(right, 0.0, 1.0)),
        float(np.clip(mean_y, 0.0, 1.0)),
    )


def _infer_rig_sleeve_style(mask_bool: np.ndarray, slot: GarmentSlot) -> SleeveStyle:
    if slot == "lower":
        return "short_sleeve"
    ys, xs = np.where(mask_bool)
    if len(ys) < 64:
        return "short_sleeve"
    y0, y1 = int(ys.min()), int(ys.max())
    x0, x1 = int(xs.min()), int(xs.max())
    bh = max(1, y1 - y0 + 1)
    bw = max(1, x1 - x0 + 1)

    if slot == "onePiece":
        # Inspect sleeve protrusion strictly in the upper 10%..42% of opaque garment height so a flared lower skirt never skews sleeve style.
        ub_y0 = y0 + int(round(bh * 0.10))
        ub_y1 = min(mask_bool.shape[0], y0 + max(int(round(bh * 0.10)) + 4, int(round(bh * 0.42))))
        ub_band = mask_bool[ub_y0:ub_y1, :]
        ub_ys, ub_xs = np.where(ub_band)
        if len(ub_xs) < 16:
            return "sleeveless"
        ux0, ux1 = int(ub_xs.min()), int(ub_xs.max())
        ub_w = max(1, ux1 - ux0 + 1)
        upper_ref_h = max(1.0, bh * 0.42)
        upper_aspect = ub_w / upper_ref_h
        center_col = (ux0 + ux1) // 2

        w_mask = mask_bool.shape[1]
        sh_l, sh_r, _ = _band_row_span_norm(
            mask_bool,
            y0 + int(round(bh * 0.10)),
            y0 + int(round(bh * 0.24)),
            ux0 / float(w_mask),
            (ux1 + 1) / float(w_mask),
            w_mask,
        )
        core_l, core_r, _ = _band_row_span_norm(
            mask_bool,
            y0 + int(round(bh * 0.26)),
            ub_y1,
            sh_l,
            sh_r,
            w_mask,
            central_only=True,
            center_col=center_col,
        )
        sh_w = max(0.02, sh_r - sh_l)
        core_w = max(0.02, core_r - core_l)
        protrusion = sh_w / core_w

        arm_low_y0 = y0 + int(round(bh * 0.26))
        wing_px = max(2, int(round(ub_w * 0.18)))
        left_arm_band = mask_bool[arm_low_y0:ub_y1, ux0 : ux0 + wing_px]
        right_arm_band = mask_bool[arm_low_y0:ub_y1, max(ux0, ux1 - wing_px + 1) : ux1 + 1]
        lower_arm_wing_fill = 0.5 * (
            (float(np.mean(left_arm_band)) if left_arm_band.size else 0.0)
            + (float(np.mean(right_arm_band)) if right_arm_band.size else 0.0)
        )
        multi_run_rows = 0
        checked_rows = max(1, ub_y1 - arm_low_y0)
        for r in range(arm_low_y0, ub_y1):
            r_xs = np.where(mask_bool[r])[0]
            if len(r_xs) >= 6 and int(np.count_nonzero(np.diff(r_xs) > 4)) >= 1:
                multi_run_rows += 1
        multi_run_ratio = multi_run_rows / float(checked_rows)

        if multi_run_ratio >= 0.22 or (upper_aspect >= 0.92 and lower_arm_wing_fill >= 0.22):
            return "long_sleeve"
        if upper_aspect < 0.78 and protrusion < 1.20:
            return "sleeveless"
        return "short_sleeve"

    aspect = bw / float(bh)
    lower_y0 = y0 + int(bh * 0.45)
    lower_y1 = y0 + int(bh * 0.85)
    left_band = mask_bool[lower_y0:lower_y1, x0 : x0 + max(2, int(bw * 0.22))]
    right_band = mask_bool[
        lower_y0:lower_y1, max(x0, x1 - max(2, int(bw * 0.22))) : x1 + 1
    ]
    side_lower_fill = 0.5 * (
        (float(np.mean(left_band)) if left_band.size else 0.0)
        + (float(np.mean(right_band)) if right_band.size else 0.0)
    )
    if slot == "outerwear" or (aspect >= 0.92 and side_lower_fill >= 0.22):
        return "long_sleeve"
    if aspect < 0.62 and side_lower_fill < 0.09:
        return "sleeveless"
    return "short_sleeve"


def _compute_anchor_rig_from_canvas_alpha(
    alpha_u8: np.ndarray,
    slot: GarmentSlot,
) -> dict[str, Any]:
    """
    Compute normalized `[0..1]` anatomical garment anchor rig points on a `768x1024` canvas
    using tight row-wise opaque horizontal spans (`alpha >= 48`):
      `shoulderLeft`, `shoulderRight`, `hipLeft`, `hipRight`, `neckCenter`,
      `sleeveLeftTip`, `sleeveRightTip`, and `garmentBounds: { x0, y0, x1, y1 }`.
    """
    h, w = alpha_u8.shape[:2]
    mask = alpha_u8 >= 48
    ys, xs = np.where(mask)
    if len(xs) < 16:
        x0_px, y0_px, x1_px, y1_px = (
            int(w * 0.15),
            int(h * 0.10),
            int(w * 0.85) - 1,
            int(h * 0.90) - 1,
        )
    else:
        x0_px, x1_px = int(xs.min()), int(xs.max())
        y0_px, y1_px = int(ys.min()), int(ys.max())

    bh = max(1, y1_px - y0_px + 1)
    x0 = round(float(np.clip(x0_px / float(w), 0.0, 1.0)), 4)
    y0 = round(float(np.clip(y0_px / float(h), 0.0, 1.0)), 4)
    x1 = round(float(np.clip((x1_px + 1) / float(w), 0.0, 1.0)), 4)
    y1 = round(float(np.clip((y1_px + 1) / float(h), 0.0, 1.0)), 4)
    cx = 0.5 * (x0 + x1)

    def _pt(px: float, py: float) -> dict[str, float]:
        return {
            "x": round(float(np.clip(px, 0.0, 1.0)), 4),
            "y": round(float(np.clip(py, 0.0, 1.0)), 4),
        }

    if slot == "lower":
        waist_y_px = y0_px + int(round(bh * 0.05))
        wl, wr, _ = _band_row_span_norm(
            mask,
            y0_px,
            y0_px + max(4, int(round(bh * 0.12))),
            x0 + 0.12 * (x1 - x0),
            x1 - 0.12 * (x1 - x0),
            w,
        )
        hl, hr, _ = _band_row_span_norm(
            mask,
            y0_px + int(round(bh * 0.18)),
            y0_px + int(round(bh * 0.34)),
            x0 + 0.06 * (x1 - x0),
            x1 - 0.06 * (x1 - x0),
            w,
        )
        hem_l, hem_r, _ = _band_row_span_norm(
            mask,
            y1_px - max(4, int(round(bh * 0.10))),
            y1_px + 1,
            x0,
            x1,
            w,
        )
        waist_y = waist_y_px / float(h)
        hip_y = (y0_px + bh * 0.25) / float(h)
        hem_y = (y1_px - bh * 0.04) / float(h)
        return {
            "shoulderLeft": _pt(wl, waist_y),
            "shoulderRight": _pt(wr, waist_y),
            "hipLeft": _pt(hl, hip_y),
            "hipRight": _pt(hr, hip_y),
            "neckCenter": _pt(0.5 * (wl + wr), waist_y),
            "sleeveLeftTip": _pt(hem_l, hem_y),
            "sleeveRightTip": _pt(hem_r, hem_y),
            "garmentBounds": {"x0": x0, "y0": y0, "x1": x1, "y1": y1},
        }

    # 1. Collar band (~2%..6% down opaque height, fallback 0%..8%)
    collar_l, collar_r, collar_mean_y = _band_row_span_norm(
        mask,
        y0_px + int(round(bh * 0.02)),
        y0_px + max(int(round(bh * 0.02)) + 2, int(round(bh * 0.06))),
        cx - 0.06 * (x1 - x0),
        cx + 0.06 * (x1 - x0),
        w,
    )
    if collar_mean_y is None:
        collar_l, collar_r, collar_mean_y = _band_row_span_norm(
            mask,
            y0_px,
            y0_px + max(4, int(round(bh * 0.08))),
            cx - 0.06 * (x1 - x0),
            cx + 0.06 * (x1 - x0),
            w,
        )
    neck_cx = 0.5 * (collar_l + collar_r)
    neck_y = float(
        np.clip(
            collar_mean_y if collar_mean_y is not None else (y0_px + bh * 0.04) / float(h),
            y0,
            y1,
        )
    )
    neck_cx_px = int(round(neck_cx * w))

    # 2. Shoulder band (~10%..18% down opaque height) + upper-torso core (excluding wide flared lower skirt & hanging sleeves)
    sh_outer_l, sh_outer_r, sh_mean_y = _band_row_span_norm(
        mask,
        y0_px + int(round(bh * 0.10)),
        y0_px + max(int(round(bh * 0.10)) + 4, int(round(bh * 0.18))),
        x0 + 0.12 * (x1 - x0),
        x1 - 0.12 * (x1 - x0),
        w,
    )
    core_y0 = y0_px + int(round(bh * (0.20 if slot == "onePiece" else 0.32)))
    core_y1 = y0_px + max(
        int(round(bh * (0.20 if slot == "onePiece" else 0.32))) + 4,
        int(round(bh * (0.36 if slot == "onePiece" else 0.58))),
    )
    core_l, core_r, _ = _band_row_span_norm(
        mask,
        core_y0,
        core_y1,
        sh_outer_l,
        sh_outer_r,
        w,
        central_only=True,
        center_col=neck_cx_px,
    )
    sh_outer_span = max(0.03, sh_outer_r - sh_outer_l)
    core_span = max(0.03, core_r - core_l)
    if sh_outer_span > core_span * 1.24:
        sh_cx = 0.5 * (sh_outer_l + sh_outer_r)
        sh_half = min(0.5 * sh_outer_span, 0.5 * core_span * 1.12)
        sh_l = max(x0, sh_cx - sh_half)
        sh_r = min(x1, sh_cx + sh_half)
    else:
        sh_l, sh_r = sh_outer_l, sh_outer_r
    if sh_l >= sh_r - 0.02:
        sh_l = max(x0, neck_cx - 0.12)
        sh_r = min(x1, neck_cx + 0.12)
    sh_y = float(
        np.clip(
            sh_mean_y if sh_mean_y is not None else (y0_px + bh * 0.14) / float(h),
            y0,
            y1,
        )
    )

    # 3. Hip / hem band (~55%..85% down opaque height for onePiece, or bottom torso band 75%..92% for upper/outerwear)
    if slot == "onePiece":
        hip_l, hip_r, hip_mean_y = _band_row_span_norm(
            mask,
            y0_px + int(round(bh * 0.55)),
            y0_px + max(int(round(bh * 0.55)) + 4, int(round(bh * 0.85))),
            core_l,
            core_r,
            w,
        )
        hip_y_default = (y0_px + bh * 0.70) / float(h)
    else:
        hip_l, hip_r, hip_mean_y = _band_row_span_norm(
            mask,
            y0_px + int(round(bh * 0.75)),
            y0_px + max(int(round(bh * 0.75)) + 4, int(round(bh * 0.92))),
            core_l,
            core_r,
            w,
            central_only=True,
            center_col=neck_cx_px,
        )
        hip_y_default = (y0_px + bh * 0.84) / float(h)
    if hip_l >= hip_r - 0.02:
        hip_l, hip_r = sh_l, sh_r
    hip_y = float(
        np.clip(
            hip_mean_y if hip_mean_y is not None else hip_y_default,
            y0,
            y1,
        )
    )

    # 4. Sleeve tips: measure within upper sleeve zone (8%..44% for onePiece so flared skirts never pose as sleeves, 8%..78% for upper/outerwear)
    sleeve_y0 = y0_px + int(round(bh * 0.08))
    sleeve_y1 = min(
        h,
        y0_px + max(int(round(bh * 0.08)) + 4, int(round(bh * (0.44 if slot == "onePiece" else 0.78)))),
    )
    sl_ys_rel, sl_xs = np.where(mask[sleeve_y0:sleeve_y1, :])
    if len(sl_xs) >= 8:
        sl_min_x = int(sl_xs.min())
        sl_max_x = int(sl_xs.max())
        wing_tol = max(3, int(round((sl_max_x - sl_min_x + 1) * 0.08)))
        left_tip_ys = sleeve_y0 + sl_ys_rel[sl_xs <= sl_min_x + wing_tol]
        right_tip_ys = sleeve_y0 + sl_ys_rel[sl_xs >= sl_max_x - wing_tol]
        sl_l_x = min(sh_l, sl_min_x / float(w))
        sl_r_x = max(sh_r, (sl_max_x + 1) / float(w))
        sl_l_y = (
            float(np.percentile(left_tip_ys, 75)) / float(h)
            if len(left_tip_ys) >= 2
            else float(np.clip(sh_y + 0.14 * (y1 - y0), y0, y1))
        )
        sl_r_y = (
            float(np.percentile(right_tip_ys, 75)) / float(h)
            if len(right_tip_ys) >= 2
            else float(np.clip(sh_y + 0.14 * (y1 - y0), y0, y1))
        )
    else:
        sl_l_x, sl_r_x = sh_l, sh_r
        sl_l_y = sl_r_y = float(np.clip(sh_y + 0.14 * (y1 - y0), y0, y1))

    return {
        "shoulderLeft": _pt(sh_l, sh_y),
        "shoulderRight": _pt(sh_r, sh_y),
        "hipLeft": _pt(hip_l, hip_y),
        "hipRight": _pt(hip_r, hip_y),
        "neckCenter": _pt(neck_cx, neck_y),
        "sleeveLeftTip": _pt(sl_l_x, sl_l_y),
        "sleeveRightTip": _pt(sl_r_x, sl_r_y),
        "garmentBounds": {"x0": x0, "y0": y0, "x1": x1, "y1": y1},
    }


def _sample_ambient_tint_in_ram(ambient_sample_bytes: bytes) -> dict[str, float] | None:
    """Samples room ambient RGB & canonical sRGB luminanceMean strictly on the `0..255` scale."""
    try:
        rgb, _ = _decode_rgb_and_alpha_no_exif(ambient_sample_bytes)
        small = cv2.resize(rgb, (64, 64), interpolation=cv2.INTER_AREA).astype(np.float32)
        mean_r = float(np.clip(np.mean(small[:, :, 0]), 0.0, 255.0))
        mean_g = float(np.clip(np.mean(small[:, :, 1]), 0.0, 255.0))
        mean_b = float(np.clip(np.mean(small[:, :, 2]), 0.0, 255.0))
        luma = float(np.clip(0.299 * mean_r + 0.587 * mean_g + 0.114 * mean_b, 0.0, 255.0))
        return {
            "r": round(mean_r, 2),
            "g": round(mean_g, 2),
            "b": round(mean_b, 2),
            "luminanceMean": round(luma, 2),
        }
    except Exception:
        return None


def extract_live_garment_rig_in_ram(
    *,
    garments: list[dict[str, Any]],
    ambient_sample_bytes: bytes | None = None,
) -> dict[str, Any]:
    """
    Zero-PII RAM-only Live 60 FPS Garment Anchor Rig extractor.
    Isolates up to 3 garments onto clean `768x1024` EXIF-free RGBA PNGs, computes normalized
    anatomical anchor coordinates, sorts layers strictly by Z-order
    (`lower: 1 -> onePiece: 2 -> upper: 3 -> outerwear: 4`), and optionally samples room
    ambient lighting tint. Performs 0 disk writes and 0 MinIO writes.
    """
    started = time.perf_counter()
    layers: list[dict[str, Any]] = []

    for g in garments[:3]:
        raw_bytes = g.get("garment_bytes")
        if not isinstance(raw_bytes, (bytes, bytearray)) or len(raw_bytes) < 12:
            continue

        slot_raw = str(g.get("slot") or "upper")
        slot: GarmentSlot = normalize_garment_slot(slot_raw)  # type: ignore[assignment]
        z_order = Z_ORDER_BY_SLOT.get(slot, 3)

        rgb, existing_alpha = _decode_rgb_and_alpha_no_exif(bytes(raw_bytes))
        isolated_rgba, fg_mask = _isolate_garment_rgba_for_rig(rgb, existing_alpha)
        bled_rgba = _bleed_rgb_into_transparent(isolated_rgba)

        ys, xs = np.where(fg_mask)
        if len(ys) >= 16:
            y0, y1 = int(ys.min()), int(ys.max()) + 1
            x0, x1 = int(xs.min()), int(xs.max()) + 1
            crop_rgba = bled_rgba[y0:y1, x0:x1]
        else:
            crop_rgba = bled_rgba

        margin_x = int(round(RIG_CANVAS_W * RIG_MARGIN_RATIO))
        margin_y = int(round(RIG_CANVAS_H * RIG_MARGIN_RATIO))
        max_w = RIG_CANVAS_W - 2 * margin_x
        max_h = RIG_CANVAS_H - 2 * margin_y

        crop_pil = Image.fromarray(crop_rgba, mode="RGBA")
        fitted = ImageOps.contain(crop_pil, (max_w, max_h), method=Image.Resampling.LANCZOS)
        paste_x = (RIG_CANVAS_W - fitted.width) // 2
        paste_y = (RIG_CANVAS_H - fitted.height) // 2

        rgba_canvas = Image.new("RGBA", (RIG_CANVAS_W, RIG_CANVAS_H), (0, 0, 0, 0))
        rgba_canvas.paste(fitted, (paste_x, paste_y), fitted)
        canvas_np = np.asarray(rgba_canvas, dtype=np.uint8)
        canvas_alpha = canvas_np[:, :, 3]
        canvas_fg = canvas_alpha >= 48

        anchor_rig = _compute_anchor_rig_from_canvas_alpha(canvas_alpha, slot)
        sleeve_style = _infer_rig_sleeve_style(canvas_fg, slot)

        # Canonical garment luminanceMean strictly documented on the `0..255` sRGB luma scale
        if int(np.count_nonzero(canvas_fg)) >= 16:
            fg_rgb = canvas_np[:, :, :3][canvas_fg].astype(np.float32)
            luma_mean = float(
                np.clip(
                    np.mean(0.299 * fg_rgb[:, 0] + 0.587 * fg_rgb[:, 1] + 0.114 * fg_rgb[:, 2]),
                    0.0,
                    255.0,
                )
            )
        else:
            luma_mean = 180.0

        garment_rgba_data_url = _encode_pure_png_data_url(rgba_canvas)

        layer_entry: dict[str, Any] = {
            "slot": slot,
            "zOrder": z_order,
            "sleeveStyle": sleeve_style,
            "garmentRgbaDataUrl": garment_rgba_data_url,
            "anchorRig": anchor_rig,
            "meshGrid": {"cols": RIG_MESH_COLS, "rows": RIG_MESH_ROWS},
            "luminanceMean": round(luma_mean, 2),
        }
        product_id = str(g.get("productId") or g.get("product_id") or "").strip()
        variant_id = str(g.get("variantId") or g.get("variant_id") or "").strip()
        name = str(g.get("name") or "").strip()
        if product_id:
            layer_entry["productId"] = product_id
        if variant_id:
            layer_entry["variantId"] = variant_id
        if name:
            layer_entry["name"] = name
        layers.append(layer_entry)

    # Strictly sort by Z-order ascending (`lower: 1 -> onePiece: 2 -> upper: 3 -> outerwear: 4`)
    layers.sort(key=lambda item: int(item["zOrder"]))

    from app.providers import photometric_inpaint_provider as _pip

    coreml_active = (
        getattr(_pip, "_SEGFORMER_B0_PROVIDER_USED", "") == "CoreMLExecutionProvider"
        or "CoreMLExecutionProvider" in resolve_onnx_providers()
    )
    engine_name = "SELF_HOSTED_COREML_RIG" if coreml_active else "SELF_HOSTED_CPU_RIG"
    latency_ms = max(1, int(round((time.perf_counter() - started) * 1000)))

    payload: dict[str, Any] = {
        "ok": True,
        "layers": layers,
        "primaryRig": layers[0] if layers else None,
        "latencyMs": latency_ms,
        "engine": engine_name,
        "zeroPiiRamOnly": True,
    }
    if ambient_sample_bytes:
        ambient_tint = _sample_ambient_tint_in_ram(ambient_sample_bytes)
        if ambient_tint is not None:
            payload["ambientTint"] = ambient_tint
    return payload


def _normalize_depth_cloth_type(raw: str | None) -> str:
    cleaned = (raw or "upper").strip().lower().replace("-", "_")
    if cleaned in ("lower", "bottom", "bottoms", "pants", "trousers", "skirt"):
        return "lower"
    if cleaned in ("overall", "onepiece", "one_piece", "dress", "full"):
        return "overall"
    if cleaned in ("ao_dai", "aodai"):
        return "ao_dai"
    if cleaned in ("outerwear", "jacket", "coat", "blazer", "cardigan"):
        return "outerwear"
    return "upper"


def _build_cloth_and_person_masks_384x512(
    rgb_384: np.ndarray,
    *,
    cloth_type: str,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """
    Build `(cloth_mask_soft_u8, person_mask_soft_u8, face_hair_hand_lock_u8)` at `384x512`
    using `segformer_b2_clothes.onnx` (ATR-18), strictly excluding face/hair/hat/sunglasses/arms
    from `cloth_mask_soft_u8` so facial identity stays razor sharp during cloth breeze!
    """
    h, w = rgb_384.shape[:2]
    pil_img = Image.fromarray(rgb_384, mode="RGB")
    seg_out = _run_segformer_class_map(pil_img)

    if seg_out is not None:
        pred_map, num_cls = seg_out
        if num_cls >= 18:
            person_bin = (pred_map > 0).astype(np.uint8) * 255
            head_lock = np.isin(pred_map, _ATR_FACE_HAIR_HEAD_IDS).astype(np.uint8) * 255
            arm_lock = np.isin(pred_map, _ATR_ARM_HAND_IDS).astype(np.uint8) * 255
            lock_u8 = cv2.bitwise_or(head_lock, arm_lock)
            target_ids = _ATR_CLOTH_BY_TYPE.get(cloth_type, _ATR_CLOTH_BY_TYPE["upper"])
            cloth_bin = np.isin(pred_map, target_ids).astype(np.uint8) * 255
            if int(np.count_nonzero(cloth_bin)) < int(h * w * 0.01):
                cloth_bin = np.isin(pred_map, _ATR_ANY_CLOTH_IDS).astype(np.uint8) * 255
        else:
            person_bin = (pred_map > 0).astype(np.uint8) * 255
            lock_u8 = np.isin(pred_map, _TV8_LOCK_IDS).astype(np.uint8) * 255
            cloth_bin = np.isin(pred_map, _TV8_GARMENT_IDS).astype(np.uint8) * 255
    else:
        # Pure OpenCV anatomical + skin-lock fallback when SegFormer ONNX is missing
        skin_mask = _compute_skin_mask_rgb(rgb_384)
        head_band = np.zeros((h, w), dtype=bool)
        head_band[: int(h * 0.28), int(w * 0.25) : int(w * 0.75)] = True
        lock_u8 = (skin_mask | head_band).astype(np.uint8) * 255

        yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
        nx = (xx - w * 0.5) / max(1.0, w * 0.34)
        ny = (yy - h * 0.54) / max(1.0, h * 0.46)
        person_bin = ((nx * nx + ny * ny) <= 1.0).astype(np.uint8) * 255

        cloth_bin = np.zeros((h, w), dtype=np.uint8)
        if cloth_type == "lower":
            cloth_bin[int(h * 0.50) : int(h * 0.94), int(w * 0.22) : int(w * 0.78)] = 255
        elif cloth_type in ("overall", "ao_dai"):
            cloth_bin[int(h * 0.26) : int(h * 0.92), int(w * 0.20) : int(w * 0.80)] = 255
        else:
            cloth_bin[int(h * 0.26) : int(h * 0.62), int(w * 0.18) : int(w * 0.82)] = 255

    # Dilate face/hair/hand lock slightly to prevent ANY breeze bleed near facial contours or fingers
    lock_k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7))
    lock_dilated = cv2.dilate(lock_u8, lock_k, iterations=1)

    close_k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
    cloth_clean = cv2.bitwise_and(cloth_bin, cv2.bitwise_not(lock_dilated))
    cloth_clean = cv2.morphologyEx(cloth_clean, cv2.MORPH_CLOSE, close_k)
    cloth_clean = cv2.bitwise_and(cloth_clean, cv2.bitwise_not(lock_dilated))

    # Feather garment mask softly while keeping face/hair/hand pixels strictly 0
    cloth_soft = cv2.GaussianBlur(cloth_clean, (9, 9), sigmaX=2.4, sigmaY=2.4)
    cloth_soft[lock_dilated > 0] = 0
    cloth_soft[lock_u8 > 0] = 0

    # Smooth foreground subject mask for ghost-free 3D parallax
    person_clean = cv2.morphologyEx(person_bin, cv2.MORPH_CLOSE, close_k)
    if int(np.count_nonzero(person_clean)) < int(h * w * 0.02):
        yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
        nx = (xx - w * 0.5) / max(1.0, w * 0.36)
        ny = (yy - h * 0.54) / max(1.0, h * 0.48)
        person_soft = np.clip(
            np.round((1.0 - np.sqrt(nx * nx + ny * ny) * 0.85) * 255.0),
            0,
            255,
        ).astype(np.uint8)
    else:
        person_soft = cv2.GaussianBlur(person_clean, (9, 9), sigmaX=2.2, sigmaY=2.2)

    return cloth_soft, person_soft, lock_dilated


def _estimate_silhouette_depth_384x512(person_soft_u8: np.ndarray) -> np.ndarray:
    """Fallback 2.5D studio silhouette depth (`float32` in `[0, 1]`) when Depth-Anything ONNX missing."""
    h, w = person_soft_u8.shape[:2]
    y_grad = np.linspace(0.0, 1.0, h, dtype=np.float32)[:, None]
    bg_depth = np.broadcast_to(0.08 + 0.26 * np.power(y_grad, 1.35), (h, w)).astype(np.float32)

    sil_bin = (person_soft_u8 > 100).astype(np.uint8)
    if int(np.count_nonzero(sil_bin)) >= max(64, int(h * w * 0.02)):
        dist = cv2.distanceTransform(sil_bin, cv2.DIST_L2, 5).astype(np.float32)
        d_scale = max(1.0, float(np.percentile(dist[sil_bin > 0], 95)))
        cyl = np.sqrt(np.clip(dist / d_scale, 0.0, 1.0))
        fg_depth = (0.76 + 0.22 * cyl).astype(np.float32)
    else:
        yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
        dx = (xx - w * 0.5) / max(1.0, w * 0.32)
        dy = (yy - h * 0.52) / max(1.0, h * 0.44)
        ell = np.exp(-0.5 * (dx * dx + dy * dy)).astype(np.float32)
        fg_depth = (0.76 + 0.22 * ell).astype(np.float32)

    alpha = person_soft_u8.astype(np.float32) / 255.0
    raw = bg_depth * (1.0 - alpha) + fg_depth * alpha
    filtered = cv2.bilateralFilter(raw.astype(np.float32), d=7, sigmaColor=0.08, sigmaSpace=7)
    return np.clip(filtered, 0.0, 1.0).astype(np.float32)


def estimate_depth_and_cloth_masks_bundle_in_ram(
    raw_bytes: bytes,
    *,
    cloth_type: str = "upper",
) -> tuple[dict[str, Any], np.ndarray, np.ndarray, np.ndarray]:
    """
    Internal helper returning `(response_dict, depth_f32_384x512, cloth_f32_384x512, person_f32_384x512)`
    so `animate_still_in_ram` can reuse the exact Depth-Anything-V2 depth map + cloth mask
    without running ONNX inference twice!
    """
    started = time.perf_counter()
    ct = _normalize_depth_cloth_type(cloth_type)
    rgb_src, _ = _decode_rgb_and_alpha_no_exif(raw_bytes)
    pil_fit = ImageOps.fit(
        Image.fromarray(rgb_src, mode="RGB"),
        (DEPTH_OUT_W, DEPTH_OUT_H),
        method=Image.Resampling.LANCZOS,
    )
    rgb_384 = np.asarray(pil_fit, dtype=np.uint8)

    # 1. SegFormer-B2 clothes -> clothMask (strictly excluding face/hair/head/hands) & personMask
    cloth_soft_u8, person_soft_u8, _ = _build_cloth_and_person_masks_384x512(
        rgb_384,
        cloth_type=ct,
    )

    # 2. Depth-Anything-V2 ViT-S (518x518 ImageNet-normalized -> 384x512 percentile [2%, 98%] -> bilateralFilter)
    depth_f32: np.ndarray | None = None
    depth_backend: DepthBackend = "segformer_silhouette_2_5d"
    loaded = _get_depth_anything_session()
    if loaded is not None:
        sess, input_name, (in_h, in_w), in_dtype = loaded
        try:
            resized = cv2.resize(rgb_src, (in_w, in_h), interpolation=cv2.INTER_CUBIC)
            tensor = (
                resized.astype(np.float32) / 255.0 - _IMAGENET_MEAN
            ) / _IMAGENET_STD
            tensor = np.transpose(tensor, (2, 0, 1))[None, :, :, :].astype(
                in_dtype,
                copy=False,
            )
            raw_out = np.asarray(sess.run(None, {input_name: tensor})[0], dtype=np.float32)
            disp_2d = np.squeeze(raw_out)
            if disp_2d.ndim == 2 and disp_2d.size > 0 and bool(np.isfinite(disp_2d).all()):
                resized_disp = cv2.resize(
                    disp_2d,
                    (DEPTH_OUT_W, DEPTH_OUT_H),
                    interpolation=cv2.INTER_CUBIC,
                ).astype(np.float32)
                p2 = float(np.percentile(resized_disp, 2))
                p98 = float(np.percentile(resized_disp, 98))
                denom = max(1e-5, p98 - p2)
                norm = np.clip((resized_disp - p2) / denom, 0.0, 1.0).astype(np.float32)
                filtered = cv2.bilateralFilter(norm, d=7, sigmaColor=0.08, sigmaSpace=7)
                depth_f32 = np.clip(filtered, 0.0, 1.0).astype(np.float32)
                depth_backend = "depth_anything_v2_onnx"
        except Exception as exc:
            logger.warning(
                "Depth-Anything-V2 ONNX inference failed (%s); falling back to SegFormer 2.5D depth",
                exc,
            )
            depth_f32 = None

    if depth_f32 is None:
        depth_f32 = _estimate_silhouette_depth_384x512(person_soft_u8)
        depth_backend = "segformer_silhouette_2_5d"

    depth_u8 = np.clip(np.round(depth_f32 * 255.0), 0, 255).astype(np.uint8)
    depth_map_data_url = _encode_pure_png_data_url(Image.fromarray(depth_u8, mode="L"))
    cloth_mask_data_url = _encode_pure_png_data_url(Image.fromarray(cloth_soft_u8, mode="L"))
    person_mask_data_url = _encode_pure_png_data_url(Image.fromarray(person_soft_u8, mode="L"))

    latency_ms = max(1, int(round((time.perf_counter() - started) * 1000)))
    response = {
        "ok": True,
        "depthMapDataUrl": depth_map_data_url,
        "clothMaskDataUrl": cloth_mask_data_url,
        "personMaskDataUrl": person_mask_data_url,
        "width": DEPTH_OUT_W,
        "height": DEPTH_OUT_H,
        "depthBackend": depth_backend,
        "latencyMs": latency_ms,
        "zeroPiiRamOnly": True,
    }
    return (
        response,
        depth_f32,
        cloth_soft_u8.astype(np.float32) / 255.0,
        person_soft_u8.astype(np.float32) / 255.0,
    )


def estimate_depth_and_cloth_masks_in_ram(
    raw_bytes: bytes,
    *,
    cloth_type: str = "upper",
) -> dict[str, Any]:
    """
    Zero-PII RAM-only 3D Depth-Anything-V2 + SegFormer-B2 Cloth/Person Mask estimator.
    Returns `384x512` EXIF-free 8-bit grayscale PNG data URLs strictly in RAM (0 disk writes).
    """
    response, _, _, _ = estimate_depth_and_cloth_masks_bundle_in_ram(
        raw_bytes,
        cloth_type=cloth_type,
    )
    return response
