from __future__ import annotations

import base64
import io
import logging
import math
import time
from typing import Any, Literal

import cv2
import numpy as np
from PIL import Image, ImageOps

from app.providers.base import (
    TryOnGenerationRequest,
    normalize_cloth_type,
    normalize_lighting_preset,
)
from app.providers.photometric_inpaint_provider import (
    PhotometricInpaintWarpProvider,
    _run_segformer_class_map,
)
from app.services.depth_and_rig_engine import (
    estimate_depth_and_cloth_masks_bundle_in_ram,
)

logger = logging.getLogger("atelier.ai_tryon.cpu_tryon_tools")

CANVAS_W = 768
CANVAS_H = 1024
STUDIO_MARGIN_RATIO = 0.06
MIN_SCAN_COVERAGE_RATIO = 0.015

GarmentSlot = Literal["upper", "lower", "onePiece", "outerwear"]
SleeveStyle = Literal["sleeveless", "short_sleeve", "long_sleeve"]
MotionPreset = Literal["editorial_sway", "runway_zoom", "gentle_breeze", "depth_orbit"]

# ATR-18 labels (mattmdjaga/segformer_b2_clothes):
# 0: BG, 1: Hat, 2: Hair, 3: Sunglasses, 4: Upper, 5: Skirt, 6: Pants,
# 7: Dress, 8: Belt, 9: L-shoe, 10: R-shoe, 11: Face, 12: L-leg, 13: R-leg,
# 14: L-arm, 15: R-arm, 16: Bag, 17: Scarf
_ATR_BODY_AND_BG_IDS: tuple[int, ...] = (0, 1, 2, 3, 11, 12, 13, 14, 15)
_ATR_GARMENT_UPPER_IDS: tuple[int, ...] = (4, 17)
_ATR_GARMENT_LOWER_IDS: tuple[int, ...] = (5, 6)
_ATR_GARMENT_DRESS_IDS: tuple[int, ...] = (7,)


class CpuNoGarmentDetectedError(RuntimeError):
    """Raised when no clear garment silhouette is visible in a scanned frame."""

    def __init__(
        self,
        message: str = (
            "Chưa nhận diện rõ trang phục trong khung ngắm — hãy giơ phẳng áo/quần gần camera hơn."
        ),
        *,
        coverage_ratio: float = 0.0,
    ) -> None:
        super().__init__(message)
        self.code = "NO_GARMENT_DETECTED"
        self.status_code = 422
        self.coverage_ratio = round(float(coverage_ratio), 4)


def _decode_rgb_and_alpha_strip_exif(raw_bytes: bytes) -> tuple[np.ndarray, np.ndarray | None]:
    with Image.open(io.BytesIO(raw_bytes)) as src:
        im = ImageOps.exif_transpose(src)
        has_alpha = im.mode in ("RGBA", "LA", "PA") or (
            im.mode == "P" and "transparency" in im.info
        )
        if has_alpha:
            rgba = np.asarray(im.convert("RGBA"), dtype=np.uint8).copy()
            alpha_ch = rgba[:, :, 3]
            alpha = alpha_ch if float(np.mean(alpha_ch < 20)) >= 0.02 else None
            return rgba[:, :, :3], alpha
        rgb = np.asarray(im.convert("RGB"), dtype=np.uint8).copy()
        return rgb, None


def _compute_laplacian_sharpness(rgb: np.ndarray, mask: np.ndarray | None = None) -> float:
    h, w = rgb.shape[:2]
    scale = min(1.0, 384.0 / float(max(1, max(h, w))))
    if scale < 1.0:
        sw = max(16, int(round(w * scale)))
        sh = max(16, int(round(h * scale)))
        small = cv2.resize(rgb, (sw, sh), interpolation=cv2.INTER_AREA)
        small_mask = (
            cv2.resize(mask.astype(np.uint8), (sw, sh), interpolation=cv2.INTER_NEAREST) > 0
            if mask is not None
            else None
        )
    else:
        small = rgb
        small_mask = mask

    gray = cv2.cvtColor(small, cv2.COLOR_RGB2GRAY)
    lap = cv2.Laplacian(gray, cv2.CV_64F)
    if small_mask is not None and int(np.count_nonzero(small_mask)) >= 64:
        lap_var = float(np.var(lap[small_mask]))
    else:
        lap_var = float(lap.var())
    score = 100.0 * (1.0 - math.exp(-max(0.0, lap_var) / 220.0))
    return round(min(100.0, max(0.0, score)), 1)


def _infer_sleeve_style(mask_bool: np.ndarray, slot: GarmentSlot) -> SleeveStyle:
    if slot == "lower":
        return "short_sleeve"
    ys, xs = np.where(mask_bool)
    if len(ys) < 64:
        return "short_sleeve"
    y0, y1 = int(ys.min()), int(ys.max())
    x0, x1 = int(xs.min()), int(xs.max())
    bh = max(1, y1 - y0 + 1)
    bw = max(1, x1 - x0 + 1)
    aspect = bw / float(bh)
    # Inspect side-arm bands at mid-lower height for sleeves
    lower_y0 = y0 + int(bh * 0.45)
    lower_y1 = y0 + int(bh * 0.85)
    left_band = mask_bool[lower_y0:lower_y1, x0 : x0 + max(2, int(bw * 0.22))]
    right_band = mask_bool[lower_y0:lower_y1, max(x0, x1 - max(2, int(bw * 0.22))) : x1 + 1]
    side_lower_fill = 0.5 * (
        (float(np.mean(left_band)) if left_band.size else 0.0)
        + (float(np.mean(right_band)) if right_band.size else 0.0)
    )
    if slot == "outerwear" or (aspect >= 0.92 and side_lower_fill >= 0.22):
        return "long_sleeve"
    if aspect < 0.62 and side_lower_fill < 0.09:
        return "sleeveless"
    return "short_sleeve"


def _compute_skin_mask(rgb: np.ndarray) -> np.ndarray:
    ycrcb = cv2.cvtColor(rgb, cv2.COLOR_RGB2YCrCb)
    return (
        (ycrcb[:, :, 0] > 55)
        & (ycrcb[:, :, 1] >= 133)
        & (ycrcb[:, :, 1] <= 174)
        & (ycrcb[:, :, 2] >= 77)
        & (ycrcb[:, :, 2] <= 128)
    )


def _segment_garment_mask_and_slot(
    rgb: np.ndarray,
    existing_alpha: np.ndarray | None,
    hint_slot: GarmentSlot | None,
) -> tuple[np.ndarray, GarmentSlot]:
    """
    Segment garment pixels cleanly in RAM using SegFormer-B2 ONNX (removing hands, face,
    arms, background), falling back to alpha-transparency or CIE-LAB border subtraction.
    """
    h, w = rgb.shape[:2]
    total_px = float(max(1, h * w))

    # 1. If input already has a clean transparent background cutout, preserve it!
    if existing_alpha is not None:
        alpha_fg = existing_alpha >= 24
        if int(np.count_nonzero(alpha_fg)) >= int(total_px * MIN_SCAN_COVERAGE_RATIO):
            ys, xs = np.where(alpha_fg)
            bh = int(ys.max()) - int(ys.min()) + 1
            bw = int(xs.max()) - int(xs.min()) + 1
            inferred: GarmentSlot = hint_slot or (
                "onePiece" if (bh / float(max(1, bw))) > 1.55 else "upper"
            )
            return alpha_fg, inferred

    # 2. Zero-Torch SegFormer-B2 ONNX semantic segmentation
    pil_rgb = Image.fromarray(rgb, mode="RGB")
    seg_out = _run_segformer_class_map(pil_rgb)
    if seg_out is not None:
        pred_map, num_cls = seg_out
        if num_cls >= 18:
            upper_m = np.isin(pred_map, _ATR_GARMENT_UPPER_IDS)
            lower_m = np.isin(pred_map, _ATR_GARMENT_LOWER_IDS)
            dress_m = np.isin(pred_map, _ATR_GARMENT_DRESS_IDS)
            garment_union = (~np.isin(pred_map, _ATR_BODY_AND_BG_IDS)) & (pred_map > 0)
            counts: dict[GarmentSlot, int] = {
                "upper": int(np.count_nonzero(upper_m)),
                "lower": int(np.count_nonzero(lower_m)),
                "onePiece": int(np.count_nonzero(dress_m)),
                "outerwear": int(np.count_nonzero(upper_m)),
            }
            if hint_slot == "lower" and counts["lower"] >= int(total_px * MIN_SCAN_COVERAGE_RATIO):
                return lower_m, "lower"
            if hint_slot == "onePiece" and counts["onePiece"] >= int(total_px * MIN_SCAN_COVERAGE_RATIO):
                return dress_m, "onePiece"
            if hint_slot in ("upper", "outerwear") and counts["upper"] >= int(total_px * MIN_SCAN_COVERAGE_RATIO):
                return upper_m, hint_slot

            best_slot: GarmentSlot = "upper"
            best_mask = upper_m
            if counts["onePiece"] >= max(counts["upper"], counts["lower"]) and counts["onePiece"] >= int(total_px * MIN_SCAN_COVERAGE_RATIO):
                best_slot, best_mask = "onePiece", dress_m
            elif counts["lower"] > counts["upper"] and counts["lower"] >= int(total_px * MIN_SCAN_COVERAGE_RATIO):
                best_slot, best_mask = "lower", lower_m
            elif counts["upper"] >= int(total_px * MIN_SCAN_COVERAGE_RATIO):
                best_slot, best_mask = hint_slot or "upper", upper_m
            elif int(np.count_nonzero(garment_union)) >= int(total_px * MIN_SCAN_COVERAGE_RATIO):
                best_slot, best_mask = hint_slot or "upper", garment_union
            else:
                best_mask = np.zeros((h, w), dtype=bool)

            if int(np.count_nonzero(best_mask)) >= int(total_px * MIN_SCAN_COVERAGE_RATIO):
                return best_mask, best_slot

    # 3. CIE-LAB border color subtraction + skin exclusion fallback (for flat-lay / held garments)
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
    fg = dist > 15.0

    # Remove skin (hands/face holding garment) unless garment itself is warm-beige
    skin = _compute_skin_mask(rgb)
    non_skin_fg = fg & (~skin)
    if int(np.count_nonzero(non_skin_fg)) >= int(total_px * MIN_SCAN_COVERAGE_RATIO):
        fg = non_skin_fg

    # Morphological cleanup + keep largest connected component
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

    return fg, hint_slot or "upper"


def _encode_pure_image_data_url(pil_img: Image.Image, fmt: Literal["PNG", "WEBP"]) -> str:
    """Copy pure pixels into fresh Image (0% EXIF) and return data URL."""
    pure = Image.new(pil_img.mode, pil_img.size)
    pure.frombytes(pil_img.tobytes())
    buf = io.BytesIO()
    if fmt == "PNG":
        pure.save(buf, format="PNG")
        mime = "image/png"
    else:
        pure.save(buf, format="WEBP", quality=90, method=4)
        mime = "image/webp"
    return f"data:{mime};base64,{base64.b64encode(buf.getvalue()).decode('ascii')}"


def scan_garment_in_ram(
    raw_bytes: bytes,
    *,
    hint_slot: GarmentSlot | None = None,
) -> dict[str, Any]:
    """
    Zero-PII RAM-only in-process CPU/ONNX replacement for `:4019/worker/scan-garment`.
    Isolates a scanned/uploaded garment onto clean 768x1024 RGBA PNG + #FFFFFF studio WebP.
    """
    rgb, existing_alpha = _decode_rgb_and_alpha_strip_exif(raw_bytes)
    h, w = rgb.shape[:2]
    total_px = float(max(1, h * w))

    fg_mask, detected_slot = _segment_garment_mask_and_slot(rgb, existing_alpha, hint_slot)
    fg_count = int(np.count_nonzero(fg_mask))
    coverage_ratio = fg_count / total_px
    if coverage_ratio < MIN_SCAN_COVERAGE_RATIO or fg_count < 64:
        raise CpuNoGarmentDetectedError(coverage_ratio=coverage_ratio)

    sharpness_score = _compute_laplacian_sharpness(rgb, fg_mask)
    sleeve_style = _infer_sleeve_style(fg_mask, detected_slot)

    # Feather alpha edge softly (1.2px) to remove jagged cutout edges
    alpha_u8 = fg_mask.astype(np.uint8) * 255
    alpha_soft = cv2.GaussianBlur(alpha_u8, (3, 3), sigmaX=0.9)
    alpha_soft[~fg_mask] = np.minimum(alpha_soft[~fg_mask], 110)

    ys, xs = np.where(fg_mask)
    y0, y1 = int(ys.min()), int(ys.max()) + 1
    x0, x1 = int(xs.min()), int(xs.max()) + 1

    crop_rgba = np.zeros((y1 - y0, x1 - x0, 4), dtype=np.uint8)
    crop_rgba[:, :, :3] = rgb[y0:y1, x0:x1]
    crop_rgba[:, :, 3] = alpha_soft[y0:y1, x0:x1]

    margin_x = int(round(CANVAS_W * STUDIO_MARGIN_RATIO))
    margin_y = int(round(CANVAS_H * STUDIO_MARGIN_RATIO))
    max_w = CANVAS_W - 2 * margin_x
    max_h = CANVAS_H - 2 * margin_y

    crop_pil = Image.fromarray(crop_rgba, mode="RGBA")
    fitted = ImageOps.contain(crop_pil, (max_w, max_h), method=Image.Resampling.LANCZOS)
    px = (CANVAS_W - fitted.width) // 2
    py = (CANVAS_H - fitted.height) // 2

    rgba_canvas = Image.new("RGBA", (CANVAS_W, CANVAS_H), (0, 0, 0, 0))
    rgba_canvas.paste(fitted, (px, py), fitted)

    studio_canvas = Image.new("RGB", (CANVAS_W, CANVAS_H), (255, 255, 255))
    studio_canvas.paste(fitted, (px, py), fitted)

    garment_rgba_data_url = _encode_pure_image_data_url(rgba_canvas, "PNG")
    garment_studio_data_url = _encode_pure_image_data_url(studio_canvas, "WEBP")

    bounds = {
        "x0": round(px / float(CANVAS_W), 4),
        "y0": round(py / float(CANVAS_H), 4),
        "x1": round((px + fitted.width) / float(CANVAS_W), 4),
        "y1": round((py + fitted.height) / float(CANVAS_H), 4),
    }

    return {
        "garmentRgbaDataUrl": garment_rgba_data_url,
        "garmentStudioDataUrl": garment_studio_data_url,
        "detectedSlot": detected_slot,
        "sleeveStyle": sleeve_style,
        "sharpnessScore": sharpness_score,
        "coverageRatio": round(float(np.clip(coverage_ratio, 0.0, 1.0)), 4),
        "garmentBounds": bounds,
    }


def extract_fitted_layer_in_ram(
    raw_bytes: bytes,
    *,
    slot: GarmentSlot,
) -> dict[str, Any]:
    """
    Zero-PII RAM-only in-process CPU/ONNX replacement for `:4019/worker/extract-fitted-layer`.
    Preserves exact 1:1 768x1024 portrait coordinates without re-centering!
    """
    rgb, existing_alpha = _decode_rgb_and_alpha_strip_exif(raw_bytes)
    pil_rgb = Image.fromarray(rgb, mode="RGB")
    if pil_rgb.size != (CANVAS_W, CANVAS_H):
        pil_rgb = ImageOps.fit(pil_rgb, (CANVAS_W, CANVAS_H), method=Image.Resampling.LANCZOS)
        rgb = np.asarray(pil_rgb, dtype=np.uint8)
        existing_alpha = None

    fg_mask, detected_slot = _segment_garment_mask_and_slot(rgb, existing_alpha, slot)
    fg_count = int(np.count_nonzero(fg_mask))
    total_px = float(CANVAS_W * CANVAS_H)
    if fg_count < int(total_px * 0.005):
        # Soft anatomical band fallback when semantic segmentation misses faint garments
        fg_mask = np.zeros((CANVAS_H, CANVAS_W), dtype=bool)
        if slot == "lower":
            fg_mask[int(CANVAS_H * 0.48) : int(CANVAS_H * 0.94), int(CANVAS_W * 0.22) : int(CANVAS_W * 0.78)] = True
        elif slot == "onePiece":
            fg_mask[int(CANVAS_H * 0.20) : int(CANVAS_H * 0.92), int(CANVAS_W * 0.20) : int(CANVAS_W * 0.80)] = True
        else:
            fg_mask[int(CANVAS_H * 0.20) : int(CANVAS_H * 0.62), int(CANVAS_W * 0.18) : int(CANVAS_W * 0.82)] = True
        fg_count = int(np.count_nonzero(fg_mask))

    alpha_u8 = cv2.GaussianBlur(fg_mask.astype(np.uint8) * 255, (5, 5), sigmaX=1.2)
    rgba = np.zeros((CANVAS_H, CANVAS_W, 4), dtype=np.uint8)
    rgba[:, :, :3] = rgb
    rgba[:, :, 3] = alpha_u8

    ys, xs = np.where(fg_mask)
    bounds = {
        "x0": round(int(xs.min()) / float(CANVAS_W), 4) if len(xs) else 0.0,
        "y0": round(int(ys.min()) / float(CANVAS_H), 4) if len(ys) else 0.0,
        "x1": round((int(xs.max()) + 1) / float(CANVAS_W), 4) if len(xs) else 1.0,
        "y1": round((int(ys.max()) + 1) / float(CANVAS_H), 4) if len(ys) else 1.0,
    }

    fitted_url = _encode_pure_image_data_url(Image.fromarray(rgba, mode="RGBA"), "PNG")
    return {
        "fittedRgbaDataUrl": fitted_url,
        "detectedSlot": detected_slot or slot,
        "sleeveStyle": _infer_sleeve_style(fg_mask, slot),
        "coverageRatio": round(float(np.clip(fg_count / total_px, 0.0, 1.0)), 4),
        "garmentBounds": bounds,
    }


def animate_still_in_ram(
    raw_bytes: bytes,
    *,
    cloth_type: str = "upper",
    preset: MotionPreset = "editorial_sway",
    duration_seconds: float = 3.0,
    fps: int = 18,
) -> dict[str, Any]:
    """
    Zero-PII RAM-only in-process 3D Depth-Anything-V2 Parallax & Cloth-Only Breeze
    Animated WebP generator (supports `editorial_sway`, `runway_zoom`, `gentle_breeze`,
    and `depth_orbit` up to 30 FPS; also returns `depthMapDataUrl` & `clothMaskDataUrl`).
    """
    started = time.perf_counter()
    rgb, _ = _decode_rgb_and_alpha_strip_exif(raw_bytes)
    out_w, out_h = 576, 768
    pil_base = ImageOps.fit(
        Image.fromarray(rgb, mode="RGB"),
        (out_w, out_h),
        method=Image.Resampling.LANCZOS,
    )
    base_rgb = np.asarray(pil_base, dtype=np.uint8)

    # Real continuous Depth-Anything-V2 depth map + face-safe SegFormer-B2 cloth mask
    depth_meta, depth_384, cloth_384, person_384 = (
        estimate_depth_and_cloth_masks_bundle_in_ram(
            raw_bytes,
            cloth_type=cloth_type,
        )
    )
    depth_backend = str(depth_meta.get("depthBackend") or "segformer_silhouette_2_5d")
    depth_f32 = cv2.resize(depth_384, (out_w, out_h), interpolation=cv2.INTER_LINEAR).astype(
        np.float32
    )
    cloth_f32 = cv2.resize(cloth_384, (out_w, out_h), interpolation=cv2.INTER_LINEAR).astype(
        np.float32
    )
    person_f32 = cv2.resize(person_384, (out_w, out_h), interpolation=cv2.INTER_LINEAR).astype(
        np.float32
    )

    # Anchor cloth ripple at top collar/shoulder seam (0.0) -> fluid drape toward hem (1.0)
    cloth_ys = np.where(cloth_f32 > 0.20)[0]
    yy, xx = np.mgrid[0:out_h, 0:out_w].astype(np.float32)
    if len(cloth_ys) >= 32:
        cy0 = float(cloth_ys.min())
        ch = max(24.0, float(cloth_ys.max()) - cy0)
    else:
        cy0 = float(out_h) * 0.25
        ch = max(24.0, float(out_h) * 0.55)
    v_norm = np.clip((yy - np.float32(cy0)) / np.float32(ch), 0.0, 1.0)
    drape_weight = np.clip((v_norm - np.float32(0.08)) / np.float32(0.35), 0.0, 1.0) * (
        np.float32(0.60) + np.float32(0.40) * v_norm
    )
    cloth_sway_w = np.clip(cloth_f32 * drape_weight, 0.0, 1.0).astype(np.float32)
    has_cloth_sway = bool(np.any(cloth_sway_w > 1e-4))

    spatial_phase = (
        np.float32(2.0 * math.pi)
        * (np.float32(1.25) * v_norm + np.float32(0.35) * (xx / np.float32(out_w)))
    ).astype(np.float32)
    spatial_phase_2 = (spatial_phase * np.float32(0.70)).astype(np.float32)

    # Support smooth 10..30 FPS (seamless loop up to 90 frames)
    eff_fps = max(10, min(30, int(fps)))
    frame_count = max(16, min(90, int(round(duration_seconds * eff_fps))))
    frame_duration_ms = max(33, int(round(1000.0 / float(eff_fps))))

    cx = (float(out_w) - 1.0) * 0.5
    cy = (float(out_h) - 1.0) * 0.5
    dx_c = xx - np.float32(cx)
    dy_c = yy - np.float32(cy)
    # Blend continuous depth with gentle foreground separation so parallax is smooth & artifact-free
    depth_centered = (
        (depth_f32 * np.float32(0.85) + person_f32 * np.float32(0.15)) - np.float32(0.5)
    ).astype(np.float32)

    if preset == "depth_orbit":
        # Smooth 15-degree 3D parallax orbit around subject with safe 4.5% edge margin
        base_zoom = 1.045
        zoom_amp = 0.014
        parallax_x_px = min(float(out_w) * 0.024, 14.0)
        parallax_y_px = min(float(out_h) * 0.009, 7.0)
        sway_amp_x = 1.65
        sway_amp_y = 0.55
    elif preset == "runway_zoom":
        base_zoom = 1.034
        zoom_amp = 0.032
        parallax_x_px = min(float(out_w) * 0.012, 7.0)
        parallax_y_px = min(float(out_h) * 0.0045, 3.5)
        sway_amp_x = 1.20
        sway_amp_y = 0.42
    elif preset == "gentle_breeze":
        base_zoom = 1.0
        zoom_amp = 0.0
        parallax_x_px = 0.0
        parallax_y_px = 0.0
        sway_amp_x = 2.25
        sway_amp_y = 0.85
    else:  # editorial_sway
        base_zoom = 1.032
        zoom_amp = 0.010
        parallax_x_px = min(float(out_w) * 0.017, 10.0)
        parallax_y_px = min(float(out_h) * 0.0045, 3.4)
        sway_amp_x = 1.85
        sway_amp_y = 0.65

    has_camera = (
        abs(base_zoom - 1.0) > 1e-6
        or abs(zoom_amp) > 1e-6
        or abs(parallax_x_px) > 1e-6
        or abs(parallax_y_px) > 1e-6
    )

    frames: list[Image.Image] = []
    two_pi = 2.0 * math.pi

    for i in range(frame_count):
        phase = two_pi * (float(i) / float(frame_count))
        s = math.sin(phase)
        c = math.cos(phase)

        if has_camera:
            zoom = base_zoom + zoom_amp * (0.5 - 0.5 * c)
            inv_z = np.float32(1.0 / zoom)
            map_x = np.float32(cx) + dx_c * inv_z
            map_y = np.float32(cy) + dy_c * inv_z
            if preset == "depth_orbit":
                # 15-degree elliptical 3D orbit (sin horizontal + subtle vertical cos arc)
                px_shift = np.float32(parallax_x_px * s)
                py_shift = np.float32(parallax_y_px * (c - 1.0) * 0.5)
                yaw_shear = np.float32(0.012 * s) * (dy_c / np.float32(max(1.0, float(out_h))))
                map_x = map_x - depth_centered * px_shift + yaw_shear * np.float32(out_w) * depth_centered
                map_y = map_y - depth_centered * py_shift
            else:
                if parallax_x_px > 0.0:
                    map_x = map_x - depth_centered * np.float32(parallax_x_px * s)
                if parallax_y_px > 0.0:
                    map_y = map_y - depth_centered * np.float32(parallax_y_px * math.sin(2.0 * phase))
        else:
            map_x = xx.copy()
            map_y = yy.copy()

        # Cloth-only breeze wave strictly inside cloth_sway_w (face/hair stay 100% locked!)
        if has_cloth_sway:
            ph32 = np.float32(phase)
            wave1 = np.sin(spatial_phase - ph32)
            wave2 = np.cos(spatial_phase_2 + ph32)
            sway_x = (
                np.float32(sway_amp_x) * (np.float32(0.75) * wave1 + np.float32(0.25) * wave2)
            ) * cloth_sway_w
            sway_y = (
                np.float32(sway_amp_y) * np.sin(spatial_phase - ph32 + np.float32(0.8))
            ) * cloth_sway_w
            map_x = map_x - sway_x
            map_y = map_y - sway_y

        warped = cv2.remap(
            base_rgb,
            map_x,
            map_y,
            interpolation=cv2.INTER_LINEAR,
            borderMode=cv2.BORDER_REFLECT_101,
        )
        frames.append(Image.fromarray(warped, mode="RGB"))

    buf = io.BytesIO()
    frames[0].save(
        buf,
        format="WEBP",
        save_all=True,
        append_images=frames[1:],
        duration=frame_duration_ms,
        loop=0,
        quality=78,
        method=2,
    )
    motion_data_url = f"data:image/webp;base64,{base64.b64encode(buf.getvalue()).decode('ascii')}"
    latency_ms = max(1, int(round((time.perf_counter() - started) * 1000)))
    return {
        "ok": True,
        "motionDataUrl": motion_data_url,
        "depthMapDataUrl": depth_meta["depthMapDataUrl"],
        "clothMaskDataUrl": depth_meta["clothMaskDataUrl"],
        "personMaskDataUrl": depth_meta["personMaskDataUrl"],
        "contentType": "image/webp",
        "format": "webp",
        "width": out_w,
        "height": out_h,
        "frameCount": len(frames),
        "fps": eff_fps,
        "durationSeconds": round((len(frames) * frame_duration_ms) / 1000.0, 2),
        "preset": preset,
        "depthBackend": depth_backend,
        "engine": "IN_PROCESS_ONNX_2_5D_CPU",
        "mode": "offline_2_5d",
        "latencyMs": latency_ms,
        "zeroPiiRamOnly": True,
    }


async def synthesize_live_frame_in_ram(
    *,
    person_bytes: bytes,
    garments: list[dict[str, Any]],
    lighting_preset: str = "atelier",
    pose_landmarks: Any = None,
) -> dict[str, Any]:
    """
    Zero-PII RAM-only fast live mirror frame synthesis (0 disk writes, 0 MinIO writes)
    for interactive Live Mirror on non-CUDA macOS Apple Silicon hosts.
    """
    started = time.perf_counter()
    provider = PhotometricInpaintWarpProvider()
    current_bytes = person_bytes
    norm_lighting = normalize_lighting_preset(lighting_preset)

    for step_idx, g in enumerate(garments[:3], start=1):
        g_bytes = g.get("garment_bytes")
        g_url = g.get("garment_image_url")
        if not g_bytes and not g_url:
            continue
        req = TryOnGenerationRequest(
            person_bytes=current_bytes,
            garment_bytes=g_bytes,
            garment_image_url=g_url,
            cloth_type=normalize_cloth_type(str(g.get("slot") or "upper")),
            garment_name=str(g.get("name") or ""),
            color_hex=g.get("color_hex"),
            color_name=g.get("color_name"),
            lighting_preset=norm_lighting,
            pose_landmarks=pose_landmarks if step_idx == 1 else None,
            step_order=step_idx,
            total_steps=max(1, len(garments[:3])),
            quality_mode="fast",
        )
        res = await provider.synthesize(req)
        current_bytes = res.result_bytes

    # Downscale output slightly to crisp 576x768 WebP (EXIF-free) for low-latency live transfer
    with Image.open(io.BytesIO(current_bytes)) as img:
        resized = img.convert("RGB").resize((576, 768), Image.Resampling.LANCZOS)
        pure = Image.new("RGB", resized.size)
        pure.frombytes(resized.tobytes())
        out_buf = io.BytesIO()
        pure.save(out_buf, format="WEBP", quality=86, method=3)
        out_bytes = out_buf.getvalue()

    frame_data_url = f"data:image/webp;base64,{base64.b64encode(out_bytes).decode('ascii')}"
    latency_ms = max(1, int(round((time.perf_counter() - started) * 1000)))
    return {
        "ok": True,
        "frameDataUrl": frame_data_url,
        "contentType": "image/webp",
        "width": 576,
        "height": 768,
        "latencyMs": latency_ms,
        "engine": "SELF_HOSTED_ONNX_CPU_LIVE",
        "zeroPiiRamOnly": True,
    }
