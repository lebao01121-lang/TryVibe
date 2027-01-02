from __future__ import annotations

import base64
import io
import logging
import math
import struct
import time
import zlib
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from typing import Any, Callable, Literal

import cv2
import numpy as np
from PIL import Image, ImageOps, WebPImagePlugin  # noqa: F401

from .catvton_engine import LocalVtonWorkerError
from .mask_generator import OfflineAgnosticMaskGenerator, SleeveStyle

logger = logging.getLogger("atelier.ai_tryon_worker.garment_scanner")

GarmentSlot = Literal["upper", "lower", "onePiece", "outerwear"]

CANVAS_WIDTH = 768
CANVAS_HEIGHT = 1024
STUDIO_MARGIN_RATIO = 0.06
MIN_SCAN_COVERAGE_RATIO = 0.025
MIN_SET_AUTO_COVERAGE_RATIO = 0.015
MIN_FITTED_COVERAGE_RATIO = 0.005
MAX_SCANNER_IMAGE_BYTES = 12 * 1024 * 1024
MAX_SCANNER_IMAGE_WIDTH = 4096
MAX_SCANNER_IMAGE_HEIGHT = 4096
MAX_SCANNER_IMAGE_PIXELS = 16_777_216  # 4096 x 4096 pre-decode OOM cap

NO_GARMENT_DETECTED_MESSAGE = (
    "Chưa nhận diện rõ trang phục trong khung ngắm — hãy giơ phẳng áo/quần gần camera hơn."
)

# ATR-18 (mattmdjaga/segformer_b2_clothes) semantic label indices:
# 0: Background, 1: Hat, 2: Hair, 3: Sunglasses, 4: Upper-clothes, 5: Skirt, 6: Pants,
# 7: Dress, 8: Belt, 9: Left-shoe, 10: Right-shoe, 11: Face, 12: Left-leg, 13: Right-leg,
# 14: Left-arm, 15: Right-arm, 16: Bag, 17: Scarf
_ATR_EXCLUDED_BODY_AND_BG: tuple[int, ...] = (0, 1, 2, 3, 11, 12, 13, 14, 15)
_ATR_EXCLUDED_BODY_ONLY: tuple[int, ...] = (1, 2, 3, 11, 12, 13, 14, 15)

# TryVibe-8 semantic label indices:
# 0: BACKGROUND, 1: FACE, 2: ARMS, 3: UPPER, 4: LOWER, 5: OVERALL, 6: OUTERWEAR, 7: AO_DAI
_TV8_EXCLUDED_BODY_ONLY: tuple[int, ...] = (1, 2)

_VALID_SLOTS: frozenset[str] = frozenset({"upper", "lower", "onePiece", "outerwear"})


class NoGarmentDetectedError(LocalVtonWorkerError):
    """Raised with HTTP 422 when garment coverage falls below the minimum framing threshold."""

    def __init__(
        self,
        message: str = NO_GARMENT_DETECTED_MESSAGE,
        *,
        coverage_ratio: float = 0.0,
    ) -> None:
        super().__init__(
            code="NO_GARMENT_DETECTED",
            message=message,
            status_code=422,
            details={"coverageRatio": round(float(coverage_ratio), 4)},
        )


class GarmentScannerValidationError(LocalVtonWorkerError):
    """Raised with HTTP 400 on malformed base64, invalid magic bytes, or unsupported slot."""

    def __init__(
        self,
        message: str,
        *,
        code: str = "INVALID_IMAGE_MAGIC_BYTES",
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(
            code=code,
            message=message,
            status_code=400,
            details=details,
        )


def normalize_scanner_slot(
    raw_slot: Any,
    *,
    allow_none: bool = True,
) -> GarmentSlot | None:
    """Normalize slot hints/targets into `'upper' | 'lower' | 'onePiece' | 'outerwear'`."""
    if raw_slot is None:
        if allow_none:
            return None
        raise GarmentScannerValidationError(
            "Missing required garment 'slot' ('upper' | 'lower' | 'onePiece' | 'outerwear').",
            code="INVALID_GARMENT_SLOT",
            details={"field": "slot"},
        )
    if not isinstance(raw_slot, str):
        raise GarmentScannerValidationError(
            "Garment slot must be a string ('upper' | 'lower' | 'onePiece' | 'outerwear').",
            code="INVALID_GARMENT_SLOT",
            details={"field": "slot"},
        )
    cleaned = raw_slot.strip()
    if not cleaned:
        if allow_none:
            return None
        raise GarmentScannerValidationError(
            "Garment slot cannot be empty.",
            code="INVALID_GARMENT_SLOT",
            details={"field": "slot"},
        )

    lowered = cleaned.lower().replace("-", "_")
    if lowered in ("upper", "top", "tops", "shirt", "blouse"):
        return "upper"
    if lowered in ("lower", "bottom", "bottoms", "pants", "trousers", "skirt"):
        return "lower"
    if lowered in ("onepiece", "one_piece", "overall", "dress", "ao_dai", "full"):
        return "onePiece"
    if lowered in ("outerwear", "jacket", "coat", "blazer", "cardigan"):
        return "outerwear"

    raise GarmentScannerValidationError(
        f"Unsupported garment slot '{cleaned}'. Expected 'upper', 'lower', 'onePiece', or 'outerwear'.",
        code="INVALID_GARMENT_SLOT",
        details={"field": "slot", "value": cleaned},
    )


def decode_ram_image_strip_exif(
    raw_bytes: bytes,
    *,
    label: str = "image_b64",
    max_bytes: int = MAX_SCANNER_IMAGE_BYTES,
) -> tuple[np.ndarray, np.ndarray | None]:
    """
    Strictly validate JPEG/PNG/WebP Magic Bytes in RAM, apply EXIF orientation transpose,
    and extract pure `(rgb_u8, optional_alpha_u8)` NumPy pixel arrays (0% EXIF retained, 0 disk I/O).
    """
    from app.image_guard import verify_image_header_and_magic

    mime, _, _, _ = verify_image_header_and_magic(
        raw_bytes,
        label=label,
        max_bytes=max_bytes,
        max_width=MAX_SCANNER_IMAGE_WIDTH,
        max_height=MAX_SCANNER_IMAGE_HEIGHT,
        max_pixels=MAX_SCANNER_IMAGE_PIXELS,
        error_cls=GarmentScannerValidationError,
        size_error_code="FILE_TOO_LARGE",
        verify_structure=False,
    )
    is_jpeg = mime == "image/jpeg"

    try:
        with Image.open(io.BytesIO(raw_bytes)) as hdr_img:
            needs_pil_transpose = (
                is_jpeg
                and b"Exif\x00\x00" in raw_bytes[:65536]
                and int(hdr_img.getexif().get(274, 1) or 1) != 1
            )

        if needs_pil_transpose:
            with Image.open(io.BytesIO(raw_bytes)) as src_img:
                transposed = ImageOps.exif_transpose(src_img)
                if transposed.mode in ("RGBA", "LA", "PA") or (
                    transposed.mode == "P" and "transparency" in transposed.info
                ):
                    rgba = np.asarray(transposed.convert("RGBA"), dtype=np.uint8).copy()
                    rgb = rgba[:, :, :3]
                    alpha_ch = rgba[:, :, 3]
                    alpha = alpha_ch if float(np.mean(alpha_ch < 20)) >= 0.02 else None
                else:
                    rgb = np.asarray(transposed.convert("RGB"), dtype=np.uint8).copy()
                    alpha = None
        else:
            buf_arr = np.frombuffer(raw_bytes, dtype=np.uint8)
            decoded = cv2.imdecode(buf_arr, cv2.IMREAD_UNCHANGED)
            if decoded is None or decoded.size == 0:
                raise ValueError("cv2.imdecode returned empty buffer")
            if decoded.ndim == 2:
                rgb = cv2.cvtColor(decoded, cv2.COLOR_GRAY2RGB)
                alpha = None
            elif decoded.ndim == 3 and decoded.shape[2] == 4:
                rgb = cv2.cvtColor(decoded[:, :, :3], cv2.COLOR_BGR2RGB)
                alpha_ch = decoded[:, :, 3]
                alpha = alpha_ch if float(np.mean(alpha_ch < 20)) >= 0.02 else None
            else:
                rgb = cv2.cvtColor(decoded[:, :, :3], cv2.COLOR_BGR2RGB)
                alpha = None

        h, w = rgb.shape[:2]
        if w <= 0 or h <= 0:
            raise GarmentScannerValidationError(
                f"{label} has non-positive dimensions.",
                details={"field": label},
            )
    except GarmentScannerValidationError:
        raise
    except Exception as exc:
        raise GarmentScannerValidationError(
            f"{label} failed image structure verification ({exc.__class__.__name__}).",
            details={"field": label},
        ) from exc

    return rgb, alpha


def compute_laplacian_sharpness_score(
    rgb: np.ndarray,
    garment_mask_u8: np.ndarray | None = None,
) -> float:
    """Compute a normalized `0..100` Laplacian sharpness score in `< 1.5 ms`."""
    h, w = rgb.shape[:2]
    scale = min(1.0, 384.0 / float(max(1, max(h, w))))
    if scale < 1.0:
        sw = max(16, int(round(w * scale)))
        sh = max(16, int(round(h * scale)))
        small_rgb = cv2.resize(rgb, (sw, sh), interpolation=cv2.INTER_AREA)
        small_mask = (
            cv2.resize(garment_mask_u8, (sw, sh), interpolation=cv2.INTER_NEAREST)
            if garment_mask_u8 is not None
            else None
        )
    else:
        small_rgb = rgb
        small_mask = garment_mask_u8

    gray = cv2.cvtColor(small_rgb, cv2.COLOR_RGB2GRAY)
    lap = cv2.Laplacian(gray, cv2.CV_64F)
    if small_mask is not None and int(np.count_nonzero(small_mask > 0)) >= 64:
        vals = lap[small_mask > 0]
        lap_var = float(np.var(vals)) if vals.size > 0 else float(lap.var())
    else:
        lap_var = float(lap.var())

    score = 100.0 * (1.0 - math.exp(-max(0.0, lap_var) / 220.0))
    return round(min(100.0, max(0.0, score)), 1)


_ENCODE_POOL = ThreadPoolExecutor(max_workers=2, thread_name_prefix="garment-enc")


def _png_chunk(chunk_type: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(chunk_type)
    crc = zlib.crc32(data, crc) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + chunk_type + data + struct.pack(">I", crc)


def _encode_rgba_png_data_url(rgba: np.ndarray) -> str:
    """
    Encode an EXIF-free `RGBA` uint8 array into RFC-2083 `data:image/png;base64,...` strictly in RAM
    using direct filter-0 `zlib.compress(..., level=0)` (~12 ms for 768x1024 RGBA, ~4.0 MB base64).
    """
    h, w = rgba.shape[:2]
    scanlines = np.empty((h, w * 4 + 1), dtype=np.uint8)
    scanlines[:, 0] = 0
    scanlines[:, 1:] = np.ascontiguousarray(rgba).reshape(h, w * 4)
    compressed = zlib.compress(memoryview(scanlines), level=0)
    ihdr = struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0)
    raw_png = (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", ihdr)
        + _png_chunk(b"IDAT", compressed)
        + _png_chunk(b"IEND", b"")
    )
    return f"data:image/png;base64,{base64.b64encode(raw_png).decode('ascii')}"


def _encode_rgb_webp_data_url(rgb: np.ndarray, *, quality: int = 80) -> str:
    """Encode an EXIF-free `RGB` uint8 array into `data:image/webp;base64,...` strictly in RAM (`method=0`, ~18 ms)."""
    mem = io.BytesIO()
    Image.fromarray(rgb, mode="RGB").save(mem, format="WEBP", quality=int(quality), method=0)
    return f"data:image/webp;base64,{base64.b64encode(mem.getvalue()).decode('ascii')}"


def _compute_normalized_bounds(alpha_u8: np.ndarray) -> dict[str, float]:
    h, w = alpha_u8.shape[:2]
    ys, xs = np.where(alpha_u8 >= 16)
    if len(ys) == 0 or len(xs) == 0:
        return {"x0": 0.0, "y0": 0.0, "x1": 1.0, "y1": 1.0}
    return {
        "x0": round(float(np.clip(float(xs.min()) / float(max(1, w)), 0.0, 1.0)), 4),
        "y0": round(float(np.clip(float(ys.min()) / float(max(1, h)), 0.0, 1.0)), 4),
        "x1": round(float(np.clip(float(xs.max() + 1) / float(max(1, w)), 0.0, 1.0)), 4),
        "y1": round(float(np.clip(float(ys.max() + 1) / float(max(1, h)), 0.0, 1.0)), 4),
    }


def _fill_small_interior_holes(
    mask_u8: np.ndarray,
    excluded_u8: np.ndarray,
    *,
    max_hole_fraction: float = 0.025,
) -> np.ndarray:
    """
    Close small interior buttonholes, bow gaps, and specular holes strictly enclosed
    inside the garment silhouette without ever restoring excluded face/arm/hand/leg regions.
    """
    garment_area = int(np.count_nonzero(mask_u8 > 0))
    if garment_area < 64:
        return mask_u8

    h, w = mask_u8.shape[:2]
    closed = cv2.morphologyEx(
        mask_u8,
        cv2.MORPH_CLOSE,
        cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5)),
        iterations=1,
    )
    inv = (closed == 0).astype(np.uint8)
    n_labels, labels, stats, _ = cv2.connectedComponentsWithStats(inv, connectivity=8)
    max_hole_area = max(24, int(round(float(garment_area) * max_hole_fraction)))

    out = closed.copy()
    for idx in range(1, n_labels):
        area = int(stats[idx, cv2.CC_STAT_AREA])
        if area > max_hole_area:
            continue
        x0 = int(stats[idx, cv2.CC_STAT_LEFT])
        y0 = int(stats[idx, cv2.CC_STAT_TOP])
        cw = int(stats[idx, cv2.CC_STAT_WIDTH])
        ch = int(stats[idx, cv2.CC_STAT_HEIGHT])
        # Never fill background regions touching outer frame borders
        if x0 <= 0 or y0 <= 0 or (x0 + cw) >= w or (y0 + ch) >= h:
            continue
        comp = labels == idx
        if np.any(excluded_u8[comp] > 0):
            continue
        out[comp] = 255

    out[excluded_u8 > 0] = 0
    return out


def _decontaminate_border_and_feather(
    rgb: np.ndarray,
    binary_mask_u8: np.ndarray,
    excluded_u8: np.ndarray,
    *,
    feather_sigma: float = 1.25,
) -> tuple[np.ndarray, np.ndarray]:
    """
    Apply subtle color decontamination on the 2px garment border (propagating interior fabric
    RGB across semi-transparent border pixels to eliminate wall/skin fringe) and build a crisp
    anti-aliased alpha channel strictly inside the active ROI (< 3 ms) while keeping excluded
    body regions strictly `alpha == 0`.
    """
    h, w = binary_mask_u8.shape[:2]
    ys, xs = np.where((binary_mask_u8 > 127) & (excluded_u8 == 0))
    if len(ys) == 0:
        return rgb.copy(), np.zeros((h, w), dtype=np.uint8)

    pad = 8
    ry0 = max(0, int(ys.min()) - pad)
    ry1 = min(h, int(ys.max()) + 1 + pad)
    rx0 = max(0, int(xs.min()) - pad)
    rx1 = min(w, int(xs.max()) + 1 + pad)

    roi_rgb = rgb[ry0:ry1, rx0:rx1]
    roi_excl = excluded_u8[ry0:ry1, rx0:rx1]
    clean_bin = np.where(
        (binary_mask_u8[ry0:ry1, rx0:rx1] > 127) & (roi_excl == 0),
        255,
        0,
    ).astype(np.uint8)

    k5 = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
    core_u8 = cv2.erode(clean_bin, k5, iterations=1)
    if int(np.count_nonzero(core_u8)) < 32:
        core_u8 = clean_bin

    inv_core_u8 = cv2.bitwise_not(core_u8)
    bg_zero = cv2.bitwise_and(roi_rgb, roi_rgb, mask=core_u8)
    inv_rgb = cv2.merge([inv_core_u8, inv_core_u8, inv_core_u8])
    bg_max = cv2.bitwise_or(bg_zero, inv_rgb)
    dil_rgb = cv2.dilate(bg_zero, k5, iterations=1)
    ero_rgb = cv2.erode(bg_max, k5, iterations=1)
    propagated_rgb = cv2.addWeighted(dil_rgb, 0.5, ero_rgb, 0.5, 0.0)

    k_blur = 5 if feather_sigma <= 1.5 else 9
    roi_alpha = cv2.GaussianBlur(
        clean_bin,
        (k_blur, k_blur),
        sigmaX=feather_sigma,
        sigmaY=feather_sigma,
    )
    inner_lock = cv2.erode(clean_bin, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3)), iterations=1)
    roi_alpha[inner_lock > 0] = 255
    roi_alpha[roi_excl > 0] = 0
    roi_alpha[roi_alpha < 5] = 0

    decontam_rgb = rgb.copy()
    border_ring = cv2.bitwise_and(inv_core_u8, roi_alpha)
    if int(np.count_nonzero(border_ring)) > 0:
        blended_ring = cv2.addWeighted(propagated_rgb, 0.72, roi_rgb, 0.28, 0.0)
        roi_out = decontam_rgb[ry0:ry1, rx0:rx1]
        cv2.copyTo(blended_ring, border_ring, roi_out)

    alpha_u8 = np.zeros((h, w), dtype=np.uint8)
    alpha_u8[ry0:ry1, rx0:rx1] = roi_alpha
    return decontam_rgb, alpha_u8


def _absorb_contiguous_accessories(
    primary_mask: np.ndarray,
    accessory_mask: np.ndarray,
) -> np.ndarray:
    """Include belt/scarf components ONLY when directly contiguous with primary clothing."""
    if int(np.count_nonzero(primary_mask)) == 0 or int(np.count_nonzero(accessory_mask)) == 0:
        return primary_mask

    touch_zone = cv2.dilate(
        primary_mask.astype(np.uint8) * 255,
        cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5)),
        iterations=1,
    )
    n_cc, cc_labels, _, _ = cv2.connectedComponentsWithStats(
        accessory_mask.astype(np.uint8),
        connectivity=8,
    )
    merged = primary_mask.copy()
    for idx in range(1, n_cc):
        comp = cc_labels == idx
        if np.any(touch_zone[comp] > 0):
            merged[comp] = True
    return merged


def _filter_significant_garment_components(
    mask_u8: np.ndarray,
    *,
    min_area_ratio: float = 0.08,
) -> np.ndarray:
    """Drop disconnected wrist/cuff islands and speckle artifacts (< min_area_ratio of main garment)."""
    h, w = mask_u8.shape[:2]
    if max(h, w) > 320:
        sub = mask_u8[::2, ::2]
        n_cc, labels, stats, _ = cv2.connectedComponentsWithStats(sub, connectivity=8)
        if n_cc <= 2:
            return mask_u8
        areas = [int(stats[i, cv2.CC_STAT_AREA]) for i in range(1, n_cc)]
        max_area = max(areas) if areas else 0
        if max_area <= 0:
            return mask_u8
        min_keep = max(8, int(round(float(max_area) * float(min_area_ratio))))
        keep_sub = np.zeros_like(sub)
        for idx in range(1, n_cc):
            if int(stats[idx, cv2.CC_STAT_AREA]) >= min_keep:
                keep_sub[labels == idx] = 255
        keep_up = (
            cv2.resize(
                cv2.dilate(keep_sub, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5)), iterations=1),
                (w, h),
                interpolation=cv2.INTER_LINEAR,
            )
            >= 64
        )
        out_cc = mask_u8.copy()
        out_cc[~keep_up] = 0
        return out_cc

    n_cc, labels, stats, _ = cv2.connectedComponentsWithStats(mask_u8, connectivity=8)
    if n_cc <= 2:
        return mask_u8
    areas = [int(stats[i, cv2.CC_STAT_AREA]) for i in range(1, n_cc)]
    max_area = max(areas) if areas else 0
    if max_area <= 0:
        return mask_u8
    min_keep = max(16, int(round(float(max_area) * float(min_area_ratio))))
    cleaned = np.zeros_like(mask_u8)
    for idx in range(1, n_cc):
        if int(stats[idx, cv2.CC_STAT_AREA]) >= min_keep:
            cleaned[labels == idx] = 255
    return cleaned


def _upscale_garment_from_logits(
    logits_chw: np.ndarray,
    garment_small: np.ndarray,
    target_slot: GarmentSlot,
    target_hw: tuple[int, int],
    *,
    pred_small: np.ndarray | None = None,
) -> np.ndarray:
    """
    Smooth sub-pixel logit-margin upscaler (< 1.2 ms):
    Computes continuous `max(cloth_logits) - max(non_cloth_logits)` on the SegFormer feature grid
    (with slight boundary bias on Face/Arms/Cross-slot classes to prevent skin/denim bleed),
    upscales bilinearly to `target_hw`, smooths patch grid transitions with a Gaussian spline
    filter so V-neck collars & armholes have ZERO Lego staircase blocks, and gates to the
    resolved contiguous garment region.
    """
    th, tw = target_hw
    num_c = int(logits_chw.shape[0])
    if int(np.count_nonzero(garment_small)) == 0:
        return np.zeros((th, tw), dtype=np.uint8)

    is_pure_flatlay = (
        pred_small is not None
        and num_c > 10
        and float(np.isin(pred_small, _ATR_EXCLUDED_BODY_ONLY).mean()) < 0.010
    )

    biased = logits_chw.copy()
    if num_c <= 10:
        if target_slot in ("upper", "outerwear"):
            cloth_ids = [3, 6]
            bias_ids = [1, 2, 4]
        elif target_slot == "lower":
            cloth_ids = [4]
            bias_ids = [1, 2, 3, 6]
        else:
            cloth_ids = [3, 4, 5, 6, 7]
            bias_ids = [1, 2]
    elif is_pure_flatlay:
        # Pure flat-lay (`human_pct < 1.0%`): never strip cross-slot false-positives (e.g. Class 4 on flat-lay shorts)
        cloth_ids = [4, 5, 6, 7]
        if np.any(garment_small & (np.argmax(logits_chw, axis=0) == 8)):
            cloth_ids.append(8)
        if np.any(garment_small & (np.argmax(logits_chw, axis=0) == 17)):
            cloth_ids.append(17)
        bias_ids = [11, 12, 13, 14, 15]
    else:
        if target_slot in ("upper", "outerwear"):
            cloth_ids = [4, 7]
            if np.any(garment_small & (np.argmax(logits_chw, axis=0) == 17)):
                cloth_ids.append(17)
            if np.any(garment_small & (np.argmax(logits_chw, axis=0) == 8)):
                cloth_ids.append(8)
            bias_ids = [11, 14, 15, 5, 6]
        elif target_slot == "lower":
            cloth_ids = [5, 6]
            if np.any(garment_small & (np.argmax(logits_chw, axis=0) == 8)):
                cloth_ids.append(8)
            bias_ids = [11, 12, 13, 14, 15, 4]
        else:
            cloth_ids = [4, 5, 6, 7]
            if np.any(garment_small & (np.argmax(logits_chw, axis=0) == 8)):
                cloth_ids.append(8)
            if np.any(garment_small & (np.argmax(logits_chw, axis=0) == 17)):
                cloth_ids.append(17)
            bias_ids = [11, 12, 13, 14, 15]

    cloth_ids = [c for c in cloth_ids if c < num_c]
    cloth_set = set(cloth_ids)
    other_ids = [c for c in range(num_c) if c not in cloth_set]
    if not cloth_ids or not other_ids:
        up_fb = cv2.resize(garment_small.astype(np.float32) * 255.0, (tw, th), interpolation=cv2.INTER_LINEAR)
        return np.where(up_fb >= 127.5, 255, 0).astype(np.uint8)

    for bid in bias_ids:
        if bid < num_c and bid not in cloth_set:
            biased[bid] = biased[bid] + 0.55

    margin_small = (np.max(biased[cloth_ids], axis=0) - np.max(biased[other_ids], axis=0)).astype(np.float32)
    margin_small = cv2.GaussianBlur(margin_small, (3, 3), sigmaX=0.6, sigmaY=0.6)
    margin_up = cv2.resize(margin_small, (tw, th), interpolation=cv2.INTER_CUBIC)

    # Gate by slightly dilated `garment_small` envelope so non-contiguous accessories stay excluded
    gate_small = cv2.dilate(
        garment_small.astype(np.uint8) * 255,
        cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3)),
        iterations=1,
    )
    gate_up = cv2.resize(gate_small, (tw, th), interpolation=cv2.INTER_LINEAR) >= 64
    return np.where((margin_up > 0.0) & gate_up, 255, 0).astype(np.uint8)


def _strip_adjacent_arm_and_waistband_bleed(
    rgb: np.ndarray,
    mask_u8: np.ndarray,
    *,
    logits_chw: np.ndarray | None,
    pred_small: np.ndarray,
    num_classes: int,
    target_slot: GarmentSlot,
) -> np.ndarray:
    """
    Sparse CIE-LAB boundary guard (< 2.5 ms):
    Strips residual bare-arm / shoulder-deltoid skin pixels (`ATR 14/15`) and cross-slot
    denim/trouser waistband pixels (`ATR 5/6/8`) along the outer garment perimeter whenever
    those border pixels match the person's detected arm-skin or trouser CIE-LAB distribution
    closer than the eroded interior garment fabric core.
    """
    if num_classes <= 10 or int(np.count_nonzero(mask_u8 > 0)) < 256:
        return mask_u8

    h, w = mask_u8.shape[:2]
    ph, pw = pred_small.shape[:2]
    core_k = max(19, (int(round(min(h, w) * 0.05)) | 1))
    core_u8 = cv2.erode(
        mask_u8,
        cv2.getStructuringElement(cv2.MORPH_RECT, (core_k, core_k)),
        iterations=1,
    )
    if int(np.count_nonzero(core_u8 > 0)) < 128:
        return mask_u8

    out = mask_u8.copy()
    core_pts = rgb[core_u8 > 0][::16]
    if core_pts.shape[0] < 8:
        return out
    cloth_lab = cv2.cvtColor(core_pts.reshape(-1, 1, 3), cv2.COLOR_RGB2LAB).reshape(-1, 3).astype(np.float32)
    cloth_med = np.median(cloth_lab, axis=0)
    # Lighting-invariant CIE-LAB metric: down-weight L* (0.25) so sunlit deltoid skin matches sunlit neck
    # and shadowed forearm skin without being fooled by highlight brightness!
    chroma_w = np.array([0.25, 1.0, 1.0], dtype=np.float32)

    # 1) Lateral bare-arm, deltoid shoulder-cap & V-neck skin bleed removal (dilated on small grid: < 0.2 ms!)
    pure_arm_small = np.isin(pred_small, (14, 15)).astype(np.uint8)
    pure_neck_small = (pred_small == 11).astype(np.uint8)
    if int(np.count_nonzero(pure_arm_small)) >= 4 or int(np.count_nonzero(pure_neck_small)) >= 4:
        if logits_chw is not None and logits_chw.shape[0] >= 16:
            skin_soft_s = np.max(logits_chw[[11, 14, 15]], axis=0) - np.max(logits_chw[[0, 4, 7]], axis=0)
            skin_seed_s = np.where(skin_soft_s > -1.0, 255, 0).astype(np.uint8)
        else:
            skin_seed_s = ((pure_arm_small | pure_neck_small) * 255).astype(np.uint8)

        # Dilate on small grid (`kw` ~ 14% width, `kh` ~ 16% height to reach deltoid shoulder caps & V-neck)
        kw_s = max(5, int(round(pw * 0.14)) | 1)
        kh_s = max(5, int(round(ph * 0.16)) | 1)
        skin_dil_s = cv2.dilate(
            skin_seed_s,
            cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (kw_s, kh_s)),
            iterations=1,
        )
        arm_zone = (
            cv2.resize(skin_dil_s, (w, h), interpolation=cv2.INTER_LINEAR) >= 64
        ) & (out > 0) & (core_u8 == 0)

        pure_arm_up = (
            cv2.resize(pure_arm_small, (w, h), interpolation=cv2.INTER_NEAREST) > 0
        ) & (out == 0)
        pure_neck_up = (
            cv2.resize(pure_neck_small, (w, h), interpolation=cv2.INTER_NEAREST) > 0
        ) & (out == 0)

        if np.any(arm_zone) and int(np.count_nonzero(pure_arm_up)) >= 48:
            cand_lab = (
                cv2.cvtColor(rgb[arm_zone].reshape(-1, 1, 3), cv2.COLOR_RGB2LAB)
                .reshape(-1, 3)
                .astype(np.float32)
            )
            dist_cloth = np.linalg.norm((cand_lab - cloth_med) * chroma_w, axis=1)

            skin_dists: list[np.ndarray] = []
            arm_pts = rgb[pure_arm_up][::8]
            if arm_pts.shape[0] >= 8:
                arm_med = np.median(
                    cv2.cvtColor(arm_pts.reshape(-1, 1, 3), cv2.COLOR_RGB2LAB).reshape(-1, 3).astype(np.float32),
                    axis=0,
                )
                skin_dists.append(np.linalg.norm((cand_lab - arm_med) * chroma_w, axis=1))
            if int(np.count_nonzero(pure_neck_up)) >= 32:
                neck_pts = rgb[pure_neck_up][::8]
                if neck_pts.shape[0] >= 8:
                    neck_med = np.median(
                        cv2.cvtColor(neck_pts.reshape(-1, 1, 3), cv2.COLOR_RGB2LAB)
                        .reshape(-1, 3)
                        .astype(np.float32),
                        axis=0,
                    )
                    skin_dists.append(np.linalg.norm((cand_lab - neck_med) * chroma_w, axis=1))

            if skin_dists:
                best_skin_dist = skin_dists[0] if len(skin_dists) == 1 else np.minimum(skin_dists[0], skin_dists[1])
                drop_arm = (best_skin_dist + 2.8) < dist_cloth
                zy, zx = np.where(arm_zone)
                out[zy[drop_arm], zx[drop_arm]] = 0

    # 2) Cross-slot waistband bleed removal (ONLY when a human model is present `human_pct >= 1.0%`)
    has_human_model = float(np.isin(pred_small, _ATR_EXCLUDED_BODY_ONLY).mean()) >= 0.010
    if not has_human_model:
        adj_small = None
    elif target_slot in ("upper", "outerwear"):
        adj_small = np.isin(pred_small, (5, 6, 8)).astype(np.uint8) * 255
    elif target_slot == "lower":
        adj_small = (pred_small == 4).astype(np.uint8) * 255
    else:
        adj_small = None

    if adj_small is not None and int(np.count_nonzero(adj_small)) > 0:
        ka_s = max(3, int(round(pw * 0.06)) | 1)
        adj_dil_s = cv2.dilate(
            adj_small,
            cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (ka_s, ka_s)),
            iterations=1,
        )
        adj_u8 = cv2.resize(adj_small, (w, h), interpolation=cv2.INTER_NEAREST)
        pure_adj = (adj_u8 > 0) & (out == 0)
        adj_zone = (
            cv2.resize(adj_dil_s, (w, h), interpolation=cv2.INTER_LINEAR) >= 64
        ) & (out > 0) & (core_u8 == 0)
        if int(np.count_nonzero(pure_adj)) >= 48 and np.any(adj_zone):
            adj_pts = rgb[pure_adj][::8]
            if adj_pts.shape[0] >= 8:
                adj_med = np.median(
                    cv2.cvtColor(adj_pts.reshape(-1, 1, 3), cv2.COLOR_RGB2LAB).reshape(-1, 3).astype(np.float32),
                    axis=0,
                )
                cand_lab = (
                    cv2.cvtColor(rgb[adj_zone].reshape(-1, 1, 3), cv2.COLOR_RGB2LAB)
                    .reshape(-1, 3)
                    .astype(np.float32)
                )
                drop_adj = (
                    np.linalg.norm((cand_lab - adj_med) * chroma_w, axis=1) + 2.5
                ) < np.linalg.norm((cand_lab - cloth_med) * chroma_w, axis=1)
                zy, zx = np.where(adj_zone)
                out[zy[drop_adj], zx[drop_adj]] = 0

    if logits_chw is not None:
        out = cv2.morphologyEx(
            out,
            cv2.MORPH_OPEN,
            cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5)),
            iterations=1,
        )
    return out


def _classify_scanned_sleeve_style(
    rgba_out: np.ndarray,
    garment_u8: np.ndarray,
    pred_small: np.ndarray,
    num_classes: int,
    detected_slot: GarmentSlot,
    *,
    src_rgb: np.ndarray | None = None,
) -> SleeveStyle:
    """
    Hybrid Semantic + Lateral-Skin + Silhouette Sleeve Classifier:
    1) On worn person photos (`ATR-18`), measures BOTH `ATR 14/15` arm predictions AND bare skin
       immediately flanking the cleaned garment's left & right edges at upper-bicep height
       (`y in [gy0 + 0.08*gh .. gy0 + 0.48*gh]`) vs forearm height (`> gy0 + 0.48*gh`):
       - Bare upper-bicep skin flanking the torso + no wide T-sleeve wings -> `'sleeveless'`
       - Covered upper-bicep (or protruding T-wings) + bare forearm below -> `'short_sleeve'`
       - Covered arms down to wrists -> `'long_sleeve'`
    2) On flat-lay / hanger / hand-held garments without worn arms, delegates to
       `OfflineAgnosticMaskGenerator._detect_garment_sleeve_style` plus compact sleeveless waist-top
       armhole concavity detection.
    """
    if detected_slot == "lower":
        return "sleeveless"

    sil_small = rgba_out[::4, ::4]
    sil_style = OfflineAgnosticMaskGenerator._detect_garment_sleeve_style(sil_small)

    alpha_s = sil_small[:, :, 3] >= 20
    ay_s, ax_s = np.where(alpha_s)
    wing_ratio = 1.0
    hem_wing_ratio = 1.0
    aspect_a = 0.75
    compact_sleeveless_flatlay = False
    if len(ay_s) >= 48:
        cy0, cy1 = int(ay_s.min()), int(ay_s.max()) + 1
        cx0, cx1 = int(ax_s.min()), int(ax_s.max()) + 1
        crop_a = alpha_s[cy0:cy1, cx0:cx1]
        ch_a, cw_a = crop_a.shape
        if ch_a >= 12 and cw_a >= 8:
            def _med_span(r0: float, r1: float) -> float:
                s_rows = crop_a[int(ch_a * r0) : max(int(ch_a * r0) + 1, int(ch_a * r1)), :]
                vals = [
                    float(np.where(r)[0][-1] - np.where(r)[0][0] + 1) / float(cw_a)
                    for r in s_rows
                    if np.count_nonzero(r) >= 2
                ]
                return float(np.median(vals)) if vals else 0.0

            u_sp = _med_span(0.12, 0.34)
            armhole_sp = _med_span(0.24, 0.44)
            m_sp = _med_span(0.40, 0.60)
            l_sp = _med_span(0.62, 0.86)
            wing_ratio = u_sp / max(0.05, m_sp)
            hem_wing_ratio = u_sp / max(0.05, l_sp)
            aspect_a = float(cw_a) / float(max(1, ch_a))
            if (
                sil_style == "long_sleeve"
                and aspect_a < 0.86
                and u_sp <= max(m_sp, l_sp) * 1.06
                and armhole_sp < max(u_sp, l_sp) * 0.94
            ):
                compact_sleeveless_flatlay = True

    if num_classes > 10:
        h, w = garment_u8.shape[:2]
        ph, pw = pred_small.shape[:2]
        gys, gxs = np.where(garment_u8 > 0)
        if len(gys) >= 64:
            gy0, gy1 = int(gys.min()), int(gys.max())
            gx0, gx1 = int(gxs.min()), int(gxs.max())
            gh = max(16.0, float(gy1 - gy0 + 1))
            gw = max(16.0, float(gx1 - gx0 + 1))
            gx_mid = 0.5 * float(gx0 + gx1)

            scale_y = float(h) / float(max(1, ph))
            scale_x = float(w) / float(max(1, pw))
            g_small_equiv = float(len(gys)) / max(1.0, scale_y * scale_x)

            # Combine SegFormer ATR 14/15 arms + HSV/YCrCb lateral bare-bicep skin outside `garment_u8`
            arm_ys_s, arm_xs_s = np.where(np.isin(pred_small, (14, 15)))
            has_worn_arms = False
            if len(arm_ys_s) >= max(6, int(g_small_equiv * 0.05)):
                arm_y_px = (arm_ys_s.astype(np.float32) + 0.5) * scale_y
                valid_arm = (arm_y_px >= (gy0 - 0.08 * gh)) & (arm_y_px <= (gy1 + 0.70 * gh))
                arm_y_px = arm_y_px[valid_arm]
                if len(arm_y_px) >= max(6, int(g_small_equiv * 0.05)) and float(
                    np.percentile(arm_y_px, 90)
                ) >= (gy0 + 0.50 * gh):
                    has_worn_arms = True

            if has_worn_arms and src_rgb is not None and src_rgb.shape[:2] == (h, w):
                # Inspect upper-bicep band `[gy0 + 0.10*gh .. gy0 + 0.48*gh]` strictly outside `garment_u8`
                by0 = max(0, min(h - 1, int(round(gy0 + 0.10 * gh))))
                by1 = max(by0 + 1, min(h, int(round(gy0 + 0.48 * gh))))
                bx0 = max(0, int(round(gx0 - 0.16 * gw)))
                bx1 = min(w, int(round(gx1 + 0.16 * gw)))
                roi_rgb = src_rgb[by0:by1, bx0:bx1]
                roi_out_garment = garment_u8[by0:by1, bx0:bx1] == 0
                if roi_rgb.size > 0 and np.any(roi_out_garment):
                    hsv_r = cv2.cvtColor(roi_rgb, cv2.COLOR_RGB2HSV)
                    ycc_r = cv2.cvtColor(roi_rgb, cv2.COLOR_RGB2YCrCb)
                    skin_r = (
                        (
                            cv2.inRange(hsv_r, np.array([0, 22, 45], np.uint8), np.array([26, 230, 255], np.uint8))
                            | cv2.inRange(hsv_r, np.array([160, 22, 45], np.uint8), np.array([180, 230, 255], np.uint8))
                        )
                        & cv2.inRange(ycc_r, np.array([38, 132, 72], np.uint8), np.array([255, 180, 134], np.uint8))
                    ) > 0
                    # Also include ATR 14/15 upscaled into ROI
                    arm_roi = (
                        cv2.resize(
                            np.isin(pred_small, (14, 15)).astype(np.uint8),
                            (w, h),
                            interpolation=cv2.INTER_NEAREST,
                        )[by0:by1, bx0:bx1]
                        > 0
                    )
                    bicep_bare = (skin_r | arm_roi) & roi_out_garment
                    mid_rel_x = int(round(gx_mid - bx0))
                    left_bicep_rows = int(np.count_nonzero(np.any(bicep_bare[:, : max(1, mid_rel_x)], axis=1)))
                    right_bicep_rows = int(np.count_nonzero(np.any(bicep_bare[:, max(0, mid_rel_x) :], axis=1)))
                    band_h = max(1, by1 - by0)
                    bicep_bare_frac = max(left_bicep_rows, right_bicep_rows) / float(band_h)

                    # Sleeveless: continuous bare upper-bicep skin (`>= 65%` of upper-arm rows) AND
                    # garment has no wide protruding short-sleeve T-wings (`hem_wing_ratio <= 1.18` & `aspect < 0.92`)
                    if bicep_bare_frac >= 0.65 and hem_wing_ratio <= 1.18 and aspect_a < 0.92:
                        return "sleeveless"
                    # Short-sleeve: protruding upper sleeve wings (`wing_ratio > 1.14` or `hem_wing_ratio > 1.14`)
                    # OR partial bare lower bicep/elbow with bare forearms extending below
                    return "short_sleeve"

            if has_worn_arms:
                arm_x_px = (arm_xs_s.astype(np.float32) + 0.5) * scale_x
                arm_y_all = (arm_ys_s.astype(np.float32) + 0.5) * scale_y
                valid_a = (arm_y_all >= (gy0 - 0.08 * gh)) & (arm_y_all <= (gy1 + 0.70 * gh))
                arm_x_px = arm_x_px[valid_a]
                arm_y_all = arm_y_all[valid_a]
                side_tops: list[float] = []
                for side_m in (arm_x_px < gx_mid, arm_x_px >= gx_mid):
                    sy = arm_y_all[side_m]
                    if len(sy) >= max(4, int(g_small_equiv * 0.02)):
                        side_tops.append((float(np.percentile(sy, 8)) - float(gy0)) / gh)
                if side_tops:
                    if min(side_tops) <= 0.30 and hem_wing_ratio <= 1.18 and aspect_a < 0.92:
                        return "sleeveless"
                    if min(side_tops) <= 0.65:
                        return "short_sleeve"
                    return "long_sleeve"

            # Person head visible above garment with < 5% bare arm skin -> full long sleeves
            head_ys_s, _ = np.where(np.isin(pred_small, (2, 11)))
            if len(head_ys_s) >= max(6, int(g_small_equiv * 0.04)):
                head_y_px = (head_ys_s.astype(np.float32) + 0.5) * scale_y
                if int(np.count_nonzero(head_y_px < (gy0 + 0.15 * gh))) >= max(4, int(g_small_equiv * 0.03)):
                    if len(arm_ys_s) < max(6, int(g_small_equiv * 0.05)):
                        return "short_sleeve" if wing_ratio > 1.20 else "long_sleeve"

    if compact_sleeveless_flatlay:
        return "sleeveless"
    return sil_style


@dataclass(frozen=True)
class GarmentScanResult:
    garment_rgba_data_url: str
    garment_studio_data_url: str
    detected_slot: GarmentSlot
    sleeve_style: SleeveStyle
    sharpness_score: float
    coverage_ratio: float
    garment_bounds: dict[str, float]
    latency_ms: int

    def to_dict(self) -> dict[str, Any]:
        return {
            "ok": True,
            "garment_rgba_data_url": self.garment_rgba_data_url,
            "garment_studio_data_url": self.garment_studio_data_url,
            "detected_slot": self.detected_slot,
            "sleeve_style": self.sleeve_style,
            "sharpness_score": self.sharpness_score,
            "coverage_ratio": self.coverage_ratio,
            "garment_bounds": dict(self.garment_bounds),
            "latency_ms": self.latency_ms,
        }


@dataclass(frozen=True)
class ExtractedFittedLayerResult:
    fitted_rgba_data_url: str
    detected_slot: GarmentSlot
    sleeve_style: SleeveStyle
    coverage_ratio: float
    garment_bounds: dict[str, float]
    latency_ms: int

    def to_dict(self) -> dict[str, Any]:
        return {
            "ok": True,
            "fitted_rgba_data_url": self.fitted_rgba_data_url,
            "detected_slot": self.detected_slot,
            "sleeve_style": self.sleeve_style,
            "coverage_ratio": self.coverage_ratio,
            "garment_bounds": dict(self.garment_bounds),
            "latency_ms": self.latency_ms,
        }


class GarmentScanner:
    """
    Zero-PII RAM-only garment scanner & CatVTON fitted-layer extractor sharing the
    already-loaded `OfflineAgnosticMaskGenerator` (`segformer_b2_clothes.onnx`) session.
    """

    def __init__(
        self,
        *,
        mask_generator: OfflineAgnosticMaskGenerator,
        predict_fn: Callable[[np.ndarray], tuple[np.ndarray, int] | None] | None = None,
    ) -> None:
        self.mask_generator = mask_generator
        self._predict_fn = predict_fn

    def _predict_semantic_map(
        self,
        rgb: np.ndarray,
        *,
        slot_hint: GarmentSlot | None = None,
    ) -> tuple[np.ndarray | None, np.ndarray, int]:
        if self._predict_fn is not None:
            custom_out = self._predict_fn(rgb)
            if custom_out is not None:
                if len(custom_out) == 3:
                    return custom_out  # type: ignore[return-value]
                pred_c, nc_c = custom_out
                return None, pred_c, nc_c

        h, w = rgb.shape[:2]
        # High-precision sub-150ms aspect-aware SegFormer grid (`224x192` portrait / `192x224` landscape)
        target_hw = (192, 224) if w > int(h * 1.05) else (224, 192)
        logits_out = self.mask_generator.predict_clothes_logits(rgb, target_hw=target_hw)
        if logits_out is not None:
            return logits_out

        return None, self._fallback_opencv_atr_map(rgb, slot_hint=slot_hint), 18

    def _fallback_opencv_atr_map(
        self,
        rgb: np.ndarray,
        *,
        slot_hint: GarmentSlot | None = None,
    ) -> np.ndarray:
        """
        Pure-OpenCV fallback used ONLY when ONNX weights are absent (e.g. isolated unit tests
        without model files): segments non-wall foreground via LAB border distance and strictly
        marks face, hair, and skin hands/arms as ATR-18 excluded classes (`11`, `14`).
        """
        h, w = rgb.shape[:2]
        pred = np.zeros((h, w), dtype=np.uint8)

        lab = cv2.cvtColor(rgb, cv2.COLOR_RGB2LAB).astype(np.float32)
        b = max(4, min(h, w) // 24)
        border_samples = np.concatenate(
            [
                lab[:b, :, :].reshape(-1, 3),
                lab[-b:, :, :].reshape(-1, 3),
                lab[:, :b, :].reshape(-1, 3),
                lab[:, -b:, :].reshape(-1, 3),
            ],
            axis=0,
        )
        bg_med = np.median(border_samples, axis=0)
        dist = np.linalg.norm(lab - bg_med[None, None, :], axis=2)
        fg = dist > 15.0

        # Detect skin + face protection (head + hands/arms)
        protect_mask, _, head_only, _ = self.mask_generator._detect_skin_and_face_protect_mask(rgb)
        hsv = cv2.cvtColor(rgb, cv2.COLOR_RGB2HSV)
        ycrcb = cv2.cvtColor(rgb, cv2.COLOR_RGB2YCrCb)
        hsv_skin = cv2.bitwise_or(
            cv2.inRange(hsv, np.array([0, 25, 50], np.uint8), np.array([25, 225, 255], np.uint8)),
            cv2.inRange(hsv, np.array([160, 25, 50], np.uint8), np.array([180, 225, 255], np.uint8)),
        )
        ycrcb_skin = cv2.inRange(
            ycrcb,
            np.array([40, 133, 73], np.uint8),
            np.array([255, 178, 132], np.uint8),
        )
        all_skin = cv2.bitwise_and(hsv_skin, ycrcb_skin) > 0
        cloth_fg = fg & (~all_skin) & (~(protect_mask > 0)) & (~(head_only > 0))

        if slot_hint == "lower":
            waist_y = int(h * 0.56)
            if int(np.count_nonzero(cloth_fg[waist_y:, :])) >= 64 and int(np.count_nonzero(cloth_fg[:waist_y, :])) >= 64:
                pred[:waist_y, :][cloth_fg[:waist_y, :]] = 4
                pred[waist_y:, :][cloth_fg[waist_y:, :]] = 6
            else:
                pred[cloth_fg] = 6
        elif slot_hint == "onePiece":
            pred[cloth_fg] = 7
        else:
            pred[cloth_fg] = 4

        pred[all_skin | (protect_mask > 0)] = 14  # Arms/Hands skin excluded
        pred[head_only > 0] = 11  # Face/Head excluded
        return pred

    @staticmethod
    def _upscale_mask_smooth(mask_bool: np.ndarray, target_hw: tuple[int, int]) -> np.ndarray:
        th, tw = target_hw
        if mask_bool.shape[:2] == (th, tw):
            return mask_bool.astype(np.uint8) * 255
        up = cv2.resize(
            mask_bool.astype(np.float32) * 255.0,
            (tw, th),
            interpolation=cv2.INTER_LINEAR,
        )
        return np.where(up >= 127.5, 255, 0).astype(np.uint8)

    @staticmethod
    def _resolve_scan_slot_and_masks(
        pred: np.ndarray,
        num_classes: int,
        hint_slot: GarmentSlot | None,
    ) -> tuple[GarmentSlot, np.ndarray, np.ndarray]:
        """
        Select `(detected_slot, garment_bool_mask, excluded_body_bool_mask)` from semantic class map.
        Strictly excludes Background (0), Hair (2), Face (11), Legs (12/13), and Arms/Hands (14/15).
        """
        ph, pw = pred.shape[:2]
        if num_classes <= 10:
            excluded_body = np.isin(pred, _TV8_EXCLUDED_BODY_ONLY)
            upper_px = int(np.count_nonzero(pred == 3))
            lower_px = int(np.count_nonzero(pred == 4))
            dress_px = int(np.count_nonzero(np.isin(pred, (5, 7))))
            outer_px = int(np.count_nonzero(pred == 6))
            total_cloth = upper_px + lower_px + dress_px + outer_px
            if total_cloth == 0:
                return hint_slot or "upper", np.zeros((ph, pw), dtype=bool), excluded_body

            if hint_slot == "outerwear" and (outer_px + upper_px) >= int(total_cloth * 0.20):
                return "outerwear", np.isin(pred, (3, 6)), excluded_body
            if hint_slot == "upper" and (upper_px + outer_px) >= int(total_cloth * 0.20):
                return "upper", np.isin(pred, (3, 6)), excluded_body
            if hint_slot == "lower" and lower_px >= int(total_cloth * 0.18):
                return "lower", pred == 4, excluded_body
            if hint_slot == "onePiece" and (dress_px > 0 or (upper_px > 0 and lower_px > 0)):
                return "onePiece", np.isin(pred, (3, 4, 5, 6, 7)), excluded_body

            if outer_px > max(upper_px, lower_px, dress_px):
                return "outerwear", np.isin(pred, (3, 6)), excluded_body
            if dress_px >= max(upper_px, lower_px) * 0.75 and (dress_px + upper_px) >= lower_px:
                return "onePiece", np.isin(pred, (3, 5, 7)), excluded_body
            if (upper_px + outer_px) >= lower_px:
                return "upper", np.isin(pred, (3, 6)), excluded_body
            return "lower", pred == 4, excluded_body

        # ATR-18 semantic clothes segmentation
        excluded_body = np.isin(pred, _ATR_EXCLUDED_BODY_ONLY)
        # Shoes (9, 10) at lower ankle zone (`y >= 0.80 * ph`) are excluded footwear;
        # synthetic torso/waist accessory pixels (`y < 0.80 * ph`) are eligible only if contiguous.
        ankle_cut = int(ph * 0.80)
        ankle_shoes = np.zeros((ph, pw), dtype=bool)
        ankle_shoes[ankle_cut:, :] = np.isin(pred[ankle_cut:, :], (9, 10))
        excluded_body = excluded_body | ankle_shoes

        upper_mask = pred == 4
        lower_mask = np.isin(pred, (5, 6))
        dress_mask = pred == 7

        upper_px = int(np.count_nonzero(upper_mask))
        lower_px = int(np.count_nonzero(lower_mask))
        dress_px = int(np.count_nonzero(dress_mask))
        total_cloth = upper_px + lower_px + dress_px

        if total_cloth == 0:
            return hint_slot or "upper", np.zeros((ph, pw), dtype=bool), excluded_body

        detected_slot: GarmentSlot
        if hint_slot == "outerwear" and (upper_px + dress_px) >= max(1, int(total_cloth * 0.20)):
            detected_slot = "outerwear"
            primary = (upper_mask | dress_mask) if lower_px < int((upper_px + dress_px) * 0.25) else upper_mask
            if int(np.count_nonzero(primary)) == 0:
                primary = dress_mask
        elif hint_slot == "upper" and (upper_px + dress_px) >= max(1, int(total_cloth * 0.20)):
            detected_slot = "upper"
            primary = (
                (upper_mask | dress_mask)
                if lower_px < int((upper_px + dress_px) * 0.25)
                else (upper_mask if upper_px >= max(1, int(dress_px * 0.35)) else (upper_mask | dress_mask))
            )
        elif hint_slot == "lower" and lower_px >= max(1, int(total_cloth * 0.18)):
            detected_slot = "lower"
            primary = lower_mask
        elif hint_slot == "onePiece" and (dress_px > 0 or (upper_px > 0 and lower_px > 0)):
            detected_slot = "onePiece"
            primary = upper_mask | lower_mask | dress_mask
        else:
            if dress_px > 0 and dress_px >= max(upper_px, lower_px) * 0.75 and (dress_px + upper_px) >= lower_px:
                detected_slot = "onePiece"
                primary = upper_mask | dress_mask
            elif (upper_px + dress_px) >= lower_px:
                detected_slot = "upper"
                primary = (
                    (upper_mask | dress_mask)
                    if lower_px < int((upper_px + dress_px) * 0.25)
                    else (upper_mask if upper_px > 0 else dress_mask)
                )
            else:
                detected_slot = "lower"
                primary = lower_mask

        # Pure flat-lay (`human_pct < 1.0%`): unite all garment classes so SegFormer Class-4 false-positives
        # on flat-lay shorts/trousers never chew holes out of the garment!
        if float(excluded_body.mean()) < 0.010:
            primary = upper_mask | lower_mask | dress_mask

        # Contiguous belt/scarf accessories (ATR 8=Belt, 17=Scarf, plus mid-torso 9/10 if above ankles)
        torso_9_10 = np.zeros((ph, pw), dtype=bool)
        torso_9_10[:ankle_cut, :] = np.isin(pred[:ankle_cut, :], (9, 10))
        if detected_slot == "lower":
            acc_candidates = (pred == 8) | torso_9_10
        elif detected_slot in ("upper", "outerwear"):
            acc_candidates = (pred == 17) | ((pred == 8) & (lower_px == 0)) | torso_9_10
        else:
            acc_candidates = np.isin(pred, (8, 17)) | torso_9_10

        merged = _absorb_contiguous_accessories(primary, acc_candidates)
        merged = merged & (~excluded_body)
        return detected_slot, merged, excluded_body

    def scan_garment(
        self,
        raw_bytes: bytes,
        *,
        hint_slot: str | None = None,
    ) -> GarmentScanResult:
        """
        Endpoint A (`/worker/scan-garment`):
        Isolate held/worn/flat garment into a tight ~6% studio-margin `768x1024` RGBA PNG + `#FFFFFF`
        studio WebP strictly in RAM, removing 100% of hands, arms, head, legs, and room background.
        """
        t0 = time.perf_counter()
        normalized_hint = normalize_scanner_slot(hint_slot, allow_none=True)
        rgb, src_alpha = decode_ram_image_strip_exif(raw_bytes, label="image_b64")
        h, w = rgb.shape[:2]
        if max(h, w) > 640:
            work_scale = 640.0 / float(max(h, w))
            nw = max(32, int(round(w * work_scale)))
            nh = max(32, int(round(h * work_scale)))
            rgb = cv2.resize(rgb, (nw, nh), interpolation=cv2.INTER_AREA)
            if src_alpha is not None:
                src_alpha = cv2.resize(src_alpha, (nw, nh), interpolation=cv2.INTER_AREA)
            h, w = rgb.shape[:2]

        logits_chw, pred_small, num_classes = self._predict_semantic_map(rgb, slot_hint=normalized_hint)
        detected_slot, garment_small, excluded_small = self._resolve_scan_slot_and_masks(
            pred_small,
            num_classes,
            normalized_hint,
        )

        if logits_chw is not None and garment_small.shape[:2] != (h, w):
            small_clean = _filter_significant_garment_components(
                garment_small.astype(np.uint8) * 255,
                min_area_ratio=0.08,
            )
            small_clean = _fill_small_interior_holes(small_clean, excluded_small.astype(np.uint8) * 255)
            garment_u8 = _upscale_garment_from_logits(
                logits_chw,
                small_clean > 0,
                detected_slot,
                (h, w),
                pred_small=pred_small,
            )
            excluded_u8 = self._upscale_mask_smooth(excluded_small, (h, w))
            if src_alpha is not None:
                garment_u8[src_alpha < 16] = 0
                excluded_u8[src_alpha < 16] = 255
            garment_u8[excluded_u8 > 0] = 0
            garment_u8 = _strip_adjacent_arm_and_waistband_bleed(
                rgb,
                garment_u8,
                logits_chw=logits_chw,
                pred_small=pred_small,
                num_classes=num_classes,
                target_slot=detected_slot,
            )
            garment_u8 = _filter_significant_garment_components(garment_u8, min_area_ratio=0.08)
        elif garment_small.shape[:2] != (h, w):
            small_u8 = _filter_significant_garment_components(garment_small.astype(np.uint8) * 255)
            small_u8 = _fill_small_interior_holes(small_u8, excluded_small.astype(np.uint8) * 255)
            garment_u8 = self._upscale_mask_smooth(small_u8 > 0, (h, w))
            excluded_u8 = self._upscale_mask_smooth(excluded_small, (h, w))
            if src_alpha is not None:
                garment_u8[src_alpha < 16] = 0
                excluded_u8[src_alpha < 16] = 255
            garment_u8[excluded_u8 > 0] = 0
        else:
            garment_u8 = garment_small.astype(np.uint8) * 255
            excluded_u8 = excluded_small.astype(np.uint8) * 255
            if src_alpha is not None:
                garment_u8[src_alpha < 16] = 0
                excluded_u8[src_alpha < 16] = 255
            garment_u8[excluded_u8 > 0] = 0
            garment_u8 = _filter_significant_garment_components(garment_u8)
            garment_u8 = _fill_small_interior_holes(garment_u8, excluded_u8)

        coverage_ratio = round(float(np.count_nonzero(garment_u8 > 0)) / float(max(1, h * w)), 4)
        if coverage_ratio < MIN_SCAN_COVERAGE_RATIO:
            raise NoGarmentDetectedError(coverage_ratio=coverage_ratio)

        sharpness_score = compute_laplacian_sharpness_score(rgb, garment_u8)

        ys, xs = np.where(garment_u8 > 0)
        y0, y1 = int(ys.min()), int(ys.max()) + 1
        x0, x1 = int(xs.min()), int(xs.max()) + 1
        crop_rgb = rgb[y0:y1, x0:x1]
        crop_mask = garment_u8[y0:y1, x0:x1]
        crop_excl = excluded_u8[y0:y1, x0:x1]
        ch, cw = crop_rgb.shape[:2]

        # Fit tightly onto 768x1024 studio canvas with ~6% studio margin on all sides
        usable_w = max(64, int(round(CANVAS_WIDTH * (1.0 - 2.0 * STUDIO_MARGIN_RATIO))))
        usable_h = max(64, int(round(CANVAS_HEIGHT * (1.0 - 2.0 * STUDIO_MARGIN_RATIO))))
        scale = min(float(usable_w) / float(max(1, cw)), float(usable_h) / float(max(1, ch)))
        fit_w = max(1, min(CANVAS_WIDTH - 8, int(round(cw * scale))))
        fit_h = max(1, min(CANVAS_HEIGHT - 8, int(round(ch * scale))))
        off_x = (CANVAS_WIDTH - fit_w) // 2
        off_y = (CANVAS_HEIGHT - fit_h) // 2

        interp_rgb = cv2.INTER_AREA if scale < 1.0 else cv2.INTER_LINEAR
        resized_rgb = cv2.resize(crop_rgb, (fit_w, fit_h), interpolation=interp_rgb)
        resized_mask = np.where(
            cv2.resize(crop_mask, (fit_w, fit_h), interpolation=cv2.INTER_LINEAR) >= 127,
            255,
            0,
        ).astype(np.uint8)
        resized_excl = np.where(
            cv2.resize(crop_excl, (fit_w, fit_h), interpolation=cv2.INTER_LINEAR) >= 127,
            255,
            0,
        ).astype(np.uint8)

        canvas_rgb = np.full((CANVAS_HEIGHT, CANVAS_WIDTH, 3), 255, dtype=np.uint8)
        canvas_mask = np.zeros((CANVAS_HEIGHT, CANVAS_WIDTH), dtype=np.uint8)
        canvas_excl = np.zeros((CANVAS_HEIGHT, CANVAS_WIDTH), dtype=np.uint8)

        canvas_rgb[off_y : off_y + fit_h, off_x : off_x + fit_w] = resized_rgb
        canvas_mask[off_y : off_y + fit_h, off_x : off_x + fit_w] = resized_mask
        canvas_excl[off_y : off_y + fit_h, off_x : off_x + fit_w] = resized_excl

        decontam_rgb, alpha_u8 = _decontaminate_border_and_feather(
            canvas_rgb,
            canvas_mask,
            canvas_excl,
            feather_sigma=1.15,
        )

        # Build RGBA & white #FFFFFF studio buffers via C++ SIMD cv2.merge (< 1 ms vs 8 ms np.dstack)
        vis_mask = np.where(alpha_u8 > 0, 255, 0).astype(np.uint8)
        masked_rgb = cv2.bitwise_and(decontam_rgb, decontam_rgb, mask=vis_mask)
        rgba_out = cv2.merge([masked_rgb[:, :, 0], masked_rgb[:, :, 1], masked_rgb[:, :, 2], alpha_u8])

        studio_rgb = np.full((CANVAS_HEIGHT, CANVAS_WIDTH, 3), 255, dtype=np.uint8)
        opaque_mask = np.where(alpha_u8 == 255, 255, 0).astype(np.uint8)
        cv2.copyTo(decontam_rgb, opaque_mask, studio_rgb)
        semi = (alpha_u8 > 0) & (alpha_u8 < 255)
        if np.any(semi):
            a_s = alpha_u8[semi].astype(np.uint16)[:, None]
            studio_rgb[semi] = (
                (decontam_rgb[semi].astype(np.uint16) * a_s + 255 * (255 - a_s) + 127) // 255
            ).astype(np.uint8)

        # Dispatch C++ PNG & WebP encoders immediately while main thread computes sleeve_style & bounds!
        fut_png = _ENCODE_POOL.submit(_encode_rgba_png_data_url, rgba_out)
        fut_webp = _ENCODE_POOL.submit(_encode_rgb_webp_data_url, studio_rgb, quality=80)

        sleeve_style: SleeveStyle = _classify_scanned_sleeve_style(
            rgba_out,
            garment_u8,
            pred_small,
            num_classes,
            detected_slot,
            src_rgb=rgb,
        )
        garment_bounds = _compute_normalized_bounds(alpha_u8)

        rgba_data_url = fut_png.result()
        studio_data_url = fut_webp.result()
        latency_ms = max(1, int(round((time.perf_counter() - t0) * 1000)))

        return GarmentScanResult(
            garment_rgba_data_url=rgba_data_url,
            garment_studio_data_url=studio_data_url,
            detected_slot=detected_slot,
            sleeve_style=sleeve_style,
            sharpness_score=sharpness_score,
            coverage_ratio=coverage_ratio,
            garment_bounds=garment_bounds,
            latency_ms=latency_ms,
        )

    def extract_fitted_layer(
        self,
        raw_bytes: bytes,
        *,
        slot: str,
    ) -> ExtractedFittedLayerResult:
        """
        Endpoint B (`/worker/extract-fitted-layer`):
        Extract ONLY the CatVTON-synthesized, body-fitted, room-lit garment RGBA layer while
        preserving 1:1 UN-SHIFTED `768x1024` portrait pixel coordinates (ZERO crop or recentering!).
        """
        t0 = time.perf_counter()
        target_slot = normalize_scanner_slot(slot, allow_none=False)
        assert target_slot is not None

        rgb_src, src_alpha = decode_ram_image_strip_exif(raw_bytes, label="image_b64")

        # CRITICAL COORDINATE INVARIANT: resize directly to 768x1024 if needed — NEVER crop or recenter!
        if rgb_src.shape[:2] != (CANVAS_HEIGHT, CANVAS_WIDTH):
            rgb = cv2.resize(
                rgb_src,
                (CANVAS_WIDTH, CANVAS_HEIGHT),
                interpolation=cv2.INTER_LINEAR,
            )
            alpha_in = (
                cv2.resize(src_alpha, (CANVAS_WIDTH, CANVAS_HEIGHT), interpolation=cv2.INTER_LINEAR)
                if src_alpha is not None
                else None
            )
        else:
            rgb = rgb_src
            alpha_in = src_alpha

        logits_chw, pred_small, num_classes = self._predict_semantic_map(rgb, slot_hint=target_slot)
        ph, pw = pred_small.shape[:2]

        if num_classes <= 10:
            excluded_small = np.isin(pred_small, _TV8_EXCLUDED_BODY_ONLY)
            if target_slot in ("upper", "outerwear"):
                primary_small = np.isin(pred_small, (3, 5, 6, 7))
            elif target_slot == "lower":
                primary_small = pred_small == 4
            else:
                primary_small = np.isin(pred_small, (3, 4, 5, 6, 7))
        else:
            # Strict ATR-18 slot mapping:
            # upper / outerwear -> {4, 7}, lower -> {5, 6}, onePiece -> {4, 5, 6, 7}
            # Strictly exclude Face (11), Hair (2), Arms (14, 15), Legs (12, 13), Shoes (9, 10), Background (0)
            excluded_small = np.isin(pred_small, (1, 2, 3, 9, 10, 11, 12, 13, 14, 15))
            if target_slot in ("upper", "outerwear"):
                base_small = np.isin(pred_small, (4, 7))
                acc_small = pred_small == 17
            elif target_slot == "lower":
                base_small = np.isin(pred_small, (5, 6))
                acc_small = pred_small == 8
            else:
                base_small = np.isin(pred_small, (4, 5, 6, 7))
                acc_small = np.isin(pred_small, (8, 17))
            primary_small = _absorb_contiguous_accessories(base_small, acc_small) & (~excluded_small)

        if logits_chw is not None and primary_small.shape[:2] != (CANVAS_HEIGHT, CANVAS_WIDTH):
            small_clean = _filter_significant_garment_components(
                primary_small.astype(np.uint8) * 255,
                min_area_ratio=0.08,
            )
            small_clean = _fill_small_interior_holes(small_clean, excluded_small.astype(np.uint8) * 255)
            half_hw = (CANVAS_HEIGHT // 2, CANVAS_WIDTH // 2)
            rgb_half = rgb[::2, ::2]
            mask_half = _upscale_garment_from_logits(
                logits_chw,
                small_clean > 0,
                target_slot,
                half_hw,
            )
            mask_half = _strip_adjacent_arm_and_waistband_bleed(
                rgb_half,
                mask_half,
                logits_chw=logits_chw,
                pred_small=pred_small,
                num_classes=num_classes,
                target_slot=target_slot,
            )
            mask_half = _filter_significant_garment_components(mask_half, min_area_ratio=0.08)
            garment_u8 = np.where(
                cv2.resize(mask_half, (CANVAS_WIDTH, CANVAS_HEIGHT), interpolation=cv2.INTER_LINEAR) >= 127,
                255,
                0,
            ).astype(np.uint8)
            excluded_u8 = self._upscale_mask_smooth(excluded_small, (CANVAS_HEIGHT, CANVAS_WIDTH))
            if alpha_in is not None:
                garment_u8[alpha_in < 16] = 0
                excluded_u8[alpha_in < 16] = 255
            garment_u8[excluded_u8 > 0] = 0
        elif primary_small.shape[:2] != (CANVAS_HEIGHT, CANVAS_WIDTH):
            small_u8 = _filter_significant_garment_components(primary_small.astype(np.uint8) * 255)
            small_u8 = _fill_small_interior_holes(small_u8, excluded_small.astype(np.uint8) * 255)
            garment_u8 = self._upscale_mask_smooth(small_u8 > 0, (CANVAS_HEIGHT, CANVAS_WIDTH))
            excluded_u8 = self._upscale_mask_smooth(excluded_small, (CANVAS_HEIGHT, CANVAS_WIDTH))
            if alpha_in is not None:
                garment_u8[alpha_in < 16] = 0
                excluded_u8[alpha_in < 16] = 255
            garment_u8[excluded_u8 > 0] = 0
        else:
            garment_u8 = primary_small.astype(np.uint8) * 255
            excluded_u8 = excluded_small.astype(np.uint8) * 255
            if alpha_in is not None:
                garment_u8[alpha_in < 16] = 0
                excluded_u8[alpha_in < 16] = 255
            garment_u8[excluded_u8 > 0] = 0
            garment_u8 = _filter_significant_garment_components(garment_u8)
            garment_u8 = _fill_small_interior_holes(garment_u8, excluded_u8)

        coverage_ratio = round(
            float(np.count_nonzero(garment_u8 > 0)) / float(CANVAS_WIDTH * CANVAS_HEIGHT),
            4,
        )
        if coverage_ratio < MIN_FITTED_COVERAGE_RATIO:
            raise NoGarmentDetectedError(coverage_ratio=coverage_ratio)

        # Clean 2.5px Gaussian edge feathering on un-shifted 768x1024 silhouette
        decontam_rgb, alpha_u8 = _decontaminate_border_and_feather(
            rgb,
            garment_u8,
            excluded_u8,
            feather_sigma=2.5,
        )

        vis_mask = np.where(alpha_u8 > 0, 255, 0).astype(np.uint8)
        masked_rgb = cv2.bitwise_and(decontam_rgb, decontam_rgb, mask=vis_mask)
        fitted_rgba = cv2.merge([masked_rgb[:, :, 0], masked_rgb[:, :, 1], masked_rgb[:, :, 2], alpha_u8])

        fut_fit_png = _ENCODE_POOL.submit(_encode_rgba_png_data_url, fitted_rgba)
        sleeve_style: SleeveStyle = _classify_scanned_sleeve_style(
            fitted_rgba,
            garment_u8,
            pred_small,
            num_classes,
            target_slot,
            src_rgb=rgb,
        )
        garment_bounds = _compute_normalized_bounds(alpha_u8)
        fitted_data_url = fut_fit_png.result()
        latency_ms = max(1, int(round((time.perf_counter() - t0) * 1000)))

        return ExtractedFittedLayerResult(
            fitted_rgba_data_url=fitted_data_url,
            detected_slot=target_slot,
            sleeve_style=sleeve_style,
            coverage_ratio=coverage_ratio,
            garment_bounds=garment_bounds,
            latency_ms=latency_ms,
        )

    def _fallback_opencv_multilayer_atr_map(
        self,
        rgb: np.ndarray,
        *,
        target_slots: list[GarmentSlot] | None = None,
    ) -> np.ndarray:
        """
        Multi-piece OpenCV CIE-LAB + HSV/YCrCb skin-guarded semantic fallback used ONLY when
        SegFormer ONNX weights are unavailable in isolated environments/tests:
        - Strictly excludes room/studio backdrop (`0`), head/hair/face (`11`), bare arms/hands (`14`),
          and lower ankle footwear (`9`).
        - Detects vertical upper-vs-lower fabric color transitions (and inter-leg trouser separation)
          to split 2-piece outfits cleanly into `Upper-clothes (4)` and `Pants (6)`, or `Dress (7)`
          for continuous monochrome full-length silhouettes.
        """
        h, w = rgb.shape[:2]
        pred = np.zeros((h, w), dtype=np.uint8)

        lab = cv2.cvtColor(rgb, cv2.COLOR_RGB2LAB).astype(np.float32)
        b = max(4, min(h, w) // 24)
        border_samples = np.concatenate(
            [
                lab[:b, :, :].reshape(-1, 3),
                lab[-b:, :, :].reshape(-1, 3),
                lab[:, :b, :].reshape(-1, 3),
                lab[:, -b:, :].reshape(-1, 3),
            ],
            axis=0,
        )
        bg_med = np.median(border_samples, axis=0)
        dist_bg = np.linalg.norm(lab - bg_med[None, None, :], axis=2)
        fg = dist_bg > 15.0

        protect_mask, _, head_only, _ = self.mask_generator._detect_skin_and_face_protect_mask(rgb)
        hsv = cv2.cvtColor(rgb, cv2.COLOR_RGB2HSV)
        ycrcb = cv2.cvtColor(rgb, cv2.COLOR_RGB2YCrCb)
        hsv_skin = cv2.bitwise_or(
            cv2.inRange(hsv, np.array([0, 25, 50], np.uint8), np.array([25, 225, 255], np.uint8)),
            cv2.inRange(hsv, np.array([160, 25, 50], np.uint8), np.array([180, 225, 255], np.uint8)),
        )
        ycrcb_skin = cv2.inRange(
            ycrcb,
            np.array([40, 133, 73], np.uint8),
            np.array([255, 178, 132], np.uint8),
        )
        all_skin = cv2.bitwise_and(hsv_skin, ycrcb_skin) > 0
        cloth_fg = fg & (~all_skin) & (~(protect_mask > 0)) & (~(head_only > 0))

        # Exclude distinct ankle-level footwear below y=0.90*h if color-separated from lower garment
        ankle_y = int(h * 0.90)
        shoe_mask = np.zeros((h, w), dtype=bool)
        if ankle_y < h - 4 and int(np.count_nonzero(cloth_fg[int(h * 0.72) : ankle_y, :])) >= 64:
            leg_pts = lab[int(h * 0.72) : ankle_y, :][cloth_fg[int(h * 0.72) : ankle_y, :]]
            foot_zone = cloth_fg[ankle_y:, :]
            if int(np.count_nonzero(foot_zone)) >= 16 and leg_pts.shape[0] >= 16:
                leg_med = np.median(leg_pts, axis=0)
                foot_dist = np.linalg.norm(lab[ankle_y:, :] - leg_med[None, None, :], axis=2)
                shoe_mask[ankle_y:, :] = foot_zone & (foot_dist > 22.0)
                cloth_fg[shoe_mask] = False

        cys, _cxs = np.where(cloth_fg)
        if len(cys) >= 64:
            cy_min = int(cys.min())
            cy_max = int(cys.max())
            cy_span = max(1, cy_max - cy_min + 1)
            slot_set = set(target_slots or ())

            if slot_set == {"onePiece"}:
                pred[cloth_fg] = 7
            else:
                u_y0 = cy_min + int(round(0.08 * cy_span))
                u_y1 = max(u_y0 + 4, cy_min + int(round(0.38 * cy_span)))
                l_y0 = cy_min + int(round(0.58 * cy_span))
                l_y1 = max(l_y0 + 4, cy_min + int(round(0.90 * cy_span)))

                upper_pts = lab[u_y0:u_y1, :][cloth_fg[u_y0:u_y1, :]]
                lower_pts = lab[l_y0:l_y1, :][cloth_fg[l_y0:l_y1, :]]
                chroma_w = np.array([0.55, 1.0, 1.0], dtype=np.float32)

                color_diff = 0.0
                upper_med: np.ndarray | None = None
                lower_med: np.ndarray | None = None
                if upper_pts.shape[0] >= 24 and lower_pts.shape[0] >= 24:
                    upper_med = np.median(upper_pts, axis=0)
                    lower_med = np.median(lower_pts, axis=0)
                    color_diff = float(np.linalg.norm((upper_med - lower_med) * chroma_w))

                # Detect two separated trouser leg runs in lower half
                leg_band = cloth_fg[l_y0:l_y1, :]
                two_leg_rows = 0
                min_leg_run = max(4, w // 32)
                for r in range(leg_band.shape[0]):
                    padded = np.concatenate([[0], leg_band[r].astype(np.int8), [0]])
                    d = np.diff(padded)
                    runs = [e - s for s, e in zip(np.where(d == 1)[0], np.where(d == -1)[0]) if (e - s) >= min_leg_run]
                    if len(runs) >= 2:
                        two_leg_rows += 1
                has_leg_split = (
                    leg_band.shape[0] >= 8
                    and (float(two_leg_rows) / float(max(1, leg_band.shape[0]))) >= 0.25
                )

                wants_two_piece = "lower" in slot_set and bool(slot_set & {"upper", "outerwear"})
                is_two_piece = (
                    cy_span >= int(h * 0.30)
                    and upper_med is not None
                    and lower_med is not None
                    and (color_diff >= 12.0 or has_leg_split or wants_two_piece)
                )

                if is_two_piece and upper_med is not None and lower_med is not None:
                    # Locate sharpest vertical LAB transition row in waist band [0.28..0.68] of cloth span
                    s_y0 = max(cy_min + 4, cy_min + int(round(0.28 * cy_span)))
                    s_y1 = min(cy_max - 4, cy_min + int(round(0.68 * cy_span)))
                    waist_y = cy_min + int(round(0.47 * cy_span))
                    if color_diff >= 12.0 and s_y1 > s_y0 + 4:
                        best_score = -1.0
                        for wy in range(s_y0, s_y1):
                            above_m = cloth_fg[max(cy_min, wy - 10) : wy, :]
                            below_m = cloth_fg[wy : min(cy_max + 1, wy + 10), :]
                            if int(np.count_nonzero(above_m)) < 16 or int(np.count_nonzero(below_m)) < 16:
                                continue
                            m_a = np.median(lab[max(cy_min, wy - 10) : wy, :][above_m], axis=0)
                            m_b = np.median(lab[wy : min(cy_max + 1, wy + 10), :][below_m], axis=0)
                            jump = float(np.linalg.norm((m_a - m_b) * chroma_w))
                            if jump > best_score:
                                best_score = jump
                                waist_y = wy

                    band_half = max(6, int(round(0.06 * cy_span)))
                    top_zone = np.zeros((h, w), dtype=bool)
                    top_zone[: max(0, waist_y - band_half), :] = True
                    bot_zone = np.zeros((h, w), dtype=bool)
                    bot_zone[min(h, waist_y + band_half) :, :] = True
                    mid_zone = (~top_zone) & (~bot_zone) & cloth_fg

                    pred[cloth_fg & top_zone] = 4
                    pred[cloth_fg & bot_zone] = 6
                    if np.any(mid_zone):
                        if color_diff >= 12.0:
                            mid_pts = lab[mid_zone]
                            d_u = np.linalg.norm((mid_pts - upper_med[None, :]) * chroma_w[None, :], axis=1)
                            d_l = np.linalg.norm((mid_pts - lower_med[None, :]) * chroma_w[None, :], axis=1)
                            my, mx = np.where(mid_zone)
                            pred[my, mx] = np.where(d_u <= d_l, 4, 6).astype(np.uint8)
                        else:
                            pred[:waist_y, :][mid_zone[:waist_y, :]] = 4
                            pred[waist_y:, :][mid_zone[waist_y:, :]] = 6
                elif slot_set == {"lower"} or cy_min >= int(h * 0.50):
                    pred[cloth_fg] = 6
                elif cy_span >= int(h * 0.52) and cy_min <= int(h * 0.36) and cy_max >= int(h * 0.80):
                    pred[cloth_fg] = 7
                else:
                    pred[cloth_fg] = 4

        pred[shoe_mask] = 9
        pred[all_skin | (protect_mask > 0)] = 14
        pred[head_only > 0] = 11
        return pred

    @staticmethod
    def _split_torso_outerwear_vs_inner_top(
        rgb: np.ndarray,
        torso_u8: np.ndarray,
        excluded_u8: np.ndarray,
    ) -> tuple[np.ndarray, np.ndarray] | None:
        """
        Separate an open-front blazer/jacket (`outerwear`) from a visibly distinct inner shirt/top
        (`upper`) inside an `ATR-18 Upper-clothes (4)` silhouette using CIE-LAB chroma/luminance
        clustering between lateral outer jacket panels and the central sternum V-zone.
        Returns `(outerwear_u8, inner_upper_u8)` when two distinct pieces exist, or `None` when
        the torso is a single uniform garment (allowing clean deduplication).
        """
        h, w = rgb.shape[:2]
        ys, xs = np.where((torso_u8 > 0) & (excluded_u8 == 0))
        if len(ys) < 256:
            return None

        uy0, uy1 = int(ys.min()), int(ys.max()) + 1
        ux0, ux1 = int(xs.min()), int(xs.max()) + 1
        uh = uy1 - uy0
        uw = ux1 - ux0
        if uh < 32 or uw < 32:
            return None

        ucx = (ux0 + ux1) // 2
        band_y0 = uy0 + int(round(0.08 * uh))
        band_y1 = uy0 + max(int(round(0.08 * uh)) + 8, int(round(0.72 * uh)))

        left_x0 = ux0 + int(round(0.05 * uw))
        left_x1 = max(left_x0 + 4, ux0 + int(round(0.30 * uw)))
        right_x0 = min(ux1 - 4, ux1 - int(round(0.30 * uw)))
        right_x1 = max(right_x0 + 4, ux1 - int(round(0.05 * uw)))
        center_x0 = max(ux0, ucx - max(6, int(round(0.13 * uw))))
        center_x1 = min(ux1, ucx + max(6, int(round(0.13 * uw))))

        valid_mask = (torso_u8 > 0) & (excluded_u8 == 0)
        left_m = valid_mask[band_y0:band_y1, left_x0:left_x1]
        right_m = valid_mask[band_y0:band_y1, right_x0:right_x1]
        center_m = valid_mask[band_y0:band_y1, center_x0:center_x1]
        if (
            int(np.count_nonzero(left_m)) < 32
            or int(np.count_nonzero(right_m)) < 32
            or int(np.count_nonzero(center_m)) < 32
        ):
            return None

        lab_full = cv2.cvtColor(rgb, cv2.COLOR_RGB2LAB).astype(np.float32)
        med_left = np.median(lab_full[band_y0:band_y1, left_x0:left_x1][left_m], axis=0)
        med_right = np.median(lab_full[band_y0:band_y1, right_x0:right_x1][right_m], axis=0)
        med_center = np.median(lab_full[band_y0:band_y1, center_x0:center_x1][center_m], axis=0)

        chroma_w = np.array([0.50, 1.0, 1.0], dtype=np.float32)
        lr_diff = float(np.linalg.norm((med_left - med_right) * chroma_w))
        med_outer = 0.5 * (med_left + med_right)
        center_outer_diff = float(np.linalg.norm((med_center - med_outer) * chroma_w))

        # Require matching left/right jacket sides and clear contrast against center inner top
        if lr_diff > 24.0 or center_outer_diff < 14.0:
            return None

        corridor_x0 = ux0 + int(round(0.16 * uw))
        corridor_x1 = max(corridor_x0 + 8, ux1 - int(round(0.16 * uw)))
        corridor_y1 = uy0 + max(16, int(round(0.94 * uh)))

        corridor_mask = np.zeros((h, w), dtype=bool)
        corridor_mask[uy0:corridor_y1, corridor_x0:corridor_x1] = valid_mask[
            uy0:corridor_y1, corridor_x0:corridor_x1
        ]
        if not np.any(corridor_mask):
            return None

        pts_lab = lab_full[corridor_mask]
        d_inner = np.linalg.norm((pts_lab - med_center[None, :]) * chroma_w[None, :], axis=1)
        d_outer = np.linalg.norm((pts_lab - med_outer[None, :]) * chroma_w[None, :], axis=1)

        inner_u8 = np.zeros((h, w), dtype=np.uint8)
        cy_idx, cx_idx = np.where(corridor_mask)
        inner_u8[cy_idx[d_inner + 2.5 < d_outer], cx_idx[d_inner + 2.5 < d_outer]] = 255
        inner_u8 = cv2.morphologyEx(
            inner_u8,
            cv2.MORPH_OPEN,
            cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5)),
        )
        inner_u8 = cv2.morphologyEx(
            inner_u8,
            cv2.MORPH_CLOSE,
            cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7)),
        )
        inner_u8[excluded_u8 > 0] = 0

        # Keep only components overlapping the central sternum strip
        n_cc, cc_labels, cc_stats, _ = cv2.connectedComponentsWithStats(inner_u8, connectivity=8)
        clean_inner = np.zeros((h, w), dtype=np.uint8)
        for idx in range(1, n_cc):
            if int(cc_stats[idx, cv2.CC_STAT_AREA]) < 48:
                continue
            comp = cc_labels == idx
            if np.any(comp[band_y0:band_y1, center_x0:center_x1]):
                clean_inner[comp] = 255

        inner_core = cv2.erode(
            clean_inner,
            cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3)),
            iterations=1,
        )
        outer_u8 = np.where((torso_u8 > 0) & (inner_core == 0) & (excluded_u8 == 0), 255, 0).astype(np.uint8)
        outer_u8 = _filter_significant_garment_components(outer_u8, min_area_ratio=0.06)

        total_px = float(max(1, h * w))
        if (
            float(np.count_nonzero(clean_inner > 0)) / total_px < MIN_FITTED_COVERAGE_RATIO
            or float(np.count_nonzero(outer_u8 > 0)) / total_px < MIN_FITTED_COVERAGE_RATIO
        ):
            return None
        return outer_u8, clean_inner

    def _upscale_and_clean_slot_mask(
        self,
        *,
        rgb: np.ndarray,
        src_alpha: np.ndarray | None,
        logits_chw: np.ndarray | None,
        pred_small: np.ndarray,
        num_classes: int,
        slot: GarmentSlot,
        garment_small: np.ndarray,
        excluded_small: np.ndarray,
    ) -> tuple[np.ndarray, np.ndarray]:
        """Upscale and clean a semantic slot mask to `(h, w)` strictly excluding body/background."""
        h, w = rgb.shape[:2]
        if int(np.count_nonzero(garment_small)) == 0:
            return np.zeros((h, w), dtype=np.uint8), self._upscale_mask_smooth(excluded_small, (h, w))

        if logits_chw is not None and garment_small.shape[:2] != (h, w):
            small_clean = _filter_significant_garment_components(
                garment_small.astype(np.uint8) * 255,
                min_area_ratio=0.06,
            )
            small_clean = _fill_small_interior_holes(small_clean, excluded_small.astype(np.uint8) * 255)
            garment_u8 = _upscale_garment_from_logits(
                logits_chw,
                small_clean > 0,
                slot,
                (h, w),
            )
            excluded_u8 = self._upscale_mask_smooth(excluded_small, (h, w))
            if src_alpha is not None:
                garment_u8[src_alpha < 16] = 0
                excluded_u8[src_alpha < 16] = 255
            garment_u8[excluded_u8 > 0] = 0
            garment_u8 = _strip_adjacent_arm_and_waistband_bleed(
                rgb,
                garment_u8,
                logits_chw=logits_chw,
                pred_small=pred_small,
                num_classes=num_classes,
                target_slot=slot,
            )
            garment_u8 = _filter_significant_garment_components(garment_u8, min_area_ratio=0.06)
        elif garment_small.shape[:2] != (h, w):
            small_u8 = _filter_significant_garment_components(
                garment_small.astype(np.uint8) * 255,
                min_area_ratio=0.06,
            )
            small_u8 = _fill_small_interior_holes(small_u8, excluded_small.astype(np.uint8) * 255)
            garment_u8 = self._upscale_mask_smooth(small_u8 > 0, (h, w))
            excluded_u8 = self._upscale_mask_smooth(excluded_small, (h, w))
            if src_alpha is not None:
                garment_u8[src_alpha < 16] = 0
                excluded_u8[src_alpha < 16] = 255
            garment_u8[excluded_u8 > 0] = 0
        else:
            garment_u8 = garment_small.astype(np.uint8) * 255
            excluded_u8 = excluded_small.astype(np.uint8) * 255
            if src_alpha is not None:
                garment_u8[src_alpha < 16] = 0
                excluded_u8[src_alpha < 16] = 255
            garment_u8[excluded_u8 > 0] = 0
            garment_u8 = _filter_significant_garment_components(garment_u8, min_area_ratio=0.06)
            garment_u8 = _fill_small_interior_holes(garment_u8, excluded_u8)

        return garment_u8, excluded_u8

    @staticmethod
    def _render_centered_studio_layer(
        *,
        rgb: np.ndarray,
        garment_u8: np.ndarray,
        excluded_u8: np.ndarray,
        pred_small: np.ndarray,
        num_classes: int,
        slot: GarmentSlot,
        coverage_ratio: float,
    ) -> dict[str, Any]:
        """
        Crop, center with ~6% studio margin on `768x1024` `#FFFFFF`, decontaminate 2px border,
        classify sleeve style, and encode clean EXIF-free WebP data URL in RAM.
        """
        ys, xs = np.where(garment_u8 > 0)
        y0, y1 = int(ys.min()), int(ys.max()) + 1
        x0, x1 = int(xs.min()), int(xs.max()) + 1
        crop_rgb = rgb[y0:y1, x0:x1]
        crop_mask = garment_u8[y0:y1, x0:x1]
        crop_excl = excluded_u8[y0:y1, x0:x1]
        ch, cw = crop_rgb.shape[:2]

        usable_w = max(64, int(round(CANVAS_WIDTH * (1.0 - 2.0 * STUDIO_MARGIN_RATIO))))
        usable_h = max(64, int(round(CANVAS_HEIGHT * (1.0 - 2.0 * STUDIO_MARGIN_RATIO))))
        scale = min(float(usable_w) / float(max(1, cw)), float(usable_h) / float(max(1, ch)))
        fit_w = max(1, min(CANVAS_WIDTH - 8, int(round(cw * scale))))
        fit_h = max(1, min(CANVAS_HEIGHT - 8, int(round(ch * scale))))
        off_x = (CANVAS_WIDTH - fit_w) // 2
        off_y = (CANVAS_HEIGHT - fit_h) // 2

        interp_rgb = cv2.INTER_AREA if scale < 1.0 else cv2.INTER_LINEAR
        resized_rgb = cv2.resize(crop_rgb, (fit_w, fit_h), interpolation=interp_rgb)
        resized_mask = np.where(
            cv2.resize(crop_mask, (fit_w, fit_h), interpolation=cv2.INTER_LINEAR) >= 127,
            255,
            0,
        ).astype(np.uint8)
        resized_excl = np.where(
            cv2.resize(crop_excl, (fit_w, fit_h), interpolation=cv2.INTER_LINEAR) >= 127,
            255,
            0,
        ).astype(np.uint8)

        canvas_rgb = np.full((CANVAS_HEIGHT, CANVAS_WIDTH, 3), 255, dtype=np.uint8)
        canvas_mask = np.zeros((CANVAS_HEIGHT, CANVAS_WIDTH), dtype=np.uint8)
        canvas_excl = np.zeros((CANVAS_HEIGHT, CANVAS_WIDTH), dtype=np.uint8)

        canvas_rgb[off_y : off_y + fit_h, off_x : off_x + fit_w] = resized_rgb
        canvas_mask[off_y : off_y + fit_h, off_x : off_x + fit_w] = resized_mask
        canvas_excl[off_y : off_y + fit_h, off_x : off_x + fit_w] = resized_excl

        decontam_rgb, alpha_u8 = _decontaminate_border_and_feather(
            canvas_rgb,
            canvas_mask,
            canvas_excl,
            feather_sigma=1.15,
        )

        vis_mask = np.where(alpha_u8 > 0, 255, 0).astype(np.uint8)
        masked_rgb = cv2.bitwise_and(decontam_rgb, decontam_rgb, mask=vis_mask)
        rgba_out = cv2.merge([masked_rgb[:, :, 0], masked_rgb[:, :, 1], masked_rgb[:, :, 2], alpha_u8])

        studio_rgb = np.full((CANVAS_HEIGHT, CANVAS_WIDTH, 3), 255, dtype=np.uint8)
        opaque_mask = np.where(alpha_u8 == 255, 255, 0).astype(np.uint8)
        cv2.copyTo(decontam_rgb, opaque_mask, studio_rgb)
        semi = (alpha_u8 > 0) & (alpha_u8 < 255)
        if np.any(semi):
            a_s = alpha_u8[semi].astype(np.uint16)[:, None]
            studio_rgb[semi] = (
                (decontam_rgb[semi].astype(np.uint16) * a_s + 255 * (255 - a_s) + 127) // 255
            ).astype(np.uint8)

        fut_webp = _ENCODE_POOL.submit(_encode_rgb_webp_data_url, studio_rgb, quality=84)
        sleeve_style: SleeveStyle = _classify_scanned_sleeve_style(
            rgba_out,
            garment_u8,
            pred_small,
            num_classes,
            slot,
            src_rgb=rgb,
        )
        sharpness_score = compute_laplacian_sharpness_score(rgb, garment_u8)
        garment_bounds = _compute_normalized_bounds(alpha_u8)
        studio_data_url = fut_webp.result()

        return {
            "slot": slot,
            "cleanGarmentB64": studio_data_url,
            "cleanGarmentDataUrl": studio_data_url,
            "mimeType": "image/webp",
            "coverageRatio": coverage_ratio,
            "sleeveStyle": sleeve_style,
            "sharpnessScore": sharpness_score,
            "garmentBounds": garment_bounds,
        }

    def scan_garment_set(
        self,
        image_bytes: bytes,
        *,
        target_slots: list[GarmentSlot] | None = None,
    ) -> dict[str, Any]:
        """
        Endpoint C (`/v1/local-vton/scan-garment-set`):
        Multi-layer Pinterest / Editorial outfit extractor strictly in RAM (0 disk writes!).
        Segments distinct garment slots (`upper`, `outerwear`, `lower`, `onePiece`) while
        excluding 100% of person skin, face, hair, shoes, and background, returning centered
        `768x1024` `#FFFFFF` studio garments ready for multi-slot sequential/composite VTON.
        """
        t0 = time.perf_counter()
        normalized_slots: list[GarmentSlot] | None = None
        if target_slots is not None:
            if not isinstance(target_slots, (list, tuple)):
                raise GarmentScannerValidationError(
                    "target_slots must be a list of garment slots.",
                    code="INVALID_GARMENT_SLOT",
                    details={"field": "target_slots"},
                )
            dedup: list[GarmentSlot] = []
            for raw_s in target_slots:
                ns = normalize_scanner_slot(raw_s, allow_none=False)
                assert ns is not None
                if ns not in dedup:
                    dedup.append(ns)
            normalized_slots = dedup if dedup else None

        rgb, src_alpha = decode_ram_image_strip_exif(image_bytes, label="image_b64")
        h, w = rgb.shape[:2]
        if max(h, w) > 640:
            work_scale = 640.0 / float(max(h, w))
            nw = max(32, int(round(w * work_scale)))
            nh = max(32, int(round(h * work_scale)))
            rgb = cv2.resize(rgb, (nw, nh), interpolation=cv2.INTER_AREA)
            if src_alpha is not None:
                src_alpha = cv2.resize(src_alpha, (nw, nh), interpolation=cv2.INTER_AREA)
            h, w = rgb.shape[:2]

        # Run shared SegFormer ONNX (or injected test predict_fn), else multi-piece OpenCV fallback
        logits_chw: np.ndarray | None = None
        if self._predict_fn is not None:
            custom_out = self._predict_fn(rgb)
            if custom_out is not None:
                if len(custom_out) == 3:
                    logits_chw, pred_small, num_classes = custom_out  # type: ignore[misc]
                else:
                    pred_small, num_classes = custom_out
            else:
                pred_small = self._fallback_opencv_multilayer_atr_map(rgb, target_slots=normalized_slots)
                num_classes = 18
        else:
            target_hw = (192, 224) if w > int(h * 1.05) else (224, 192)
            logits_out = self.mask_generator.predict_clothes_logits(rgb, target_hw=target_hw)
            if logits_out is not None:
                logits_chw, pred_small, num_classes = logits_out
            else:
                pred_small = self._fallback_opencv_multilayer_atr_map(rgb, target_slots=normalized_slots)
                num_classes = 18

        ph, pw = pred_small.shape[:2]
        small_total = float(max(1, ph * pw))

        if num_classes <= 10:
            excluded_small = np.isin(pred_small, (0, *_TV8_EXCLUDED_BODY_ONLY))
            excluded_body_only = np.isin(pred_small, _TV8_EXCLUDED_BODY_ONLY)
            upper_s = (pred_small == 3) & (~excluded_small)
            outer_s = (pred_small == 6) & (~excluded_small)
            lower_s = (pred_small == 4) & (~excluded_small)
            dress_s = np.isin(pred_small, (5, 7)) & (~excluded_small)
        else:
            # Strict ATR-18 exclusion: Background(0), Hat(1), Hair(2), Sunglasses(3),
            # Shoes(9,10), Face(11), Legs(12,13), Arms(14,15)
            excluded_body_only = np.isin(pred_small, (*_ATR_EXCLUDED_BODY_ONLY, 9, 10))
            excluded_small = np.isin(pred_small, (*_ATR_EXCLUDED_BODY_AND_BG, 9, 10))
            raw_upper = (pred_small == 4) & (~excluded_small)
            raw_lower = np.isin(pred_small, (5, 6)) & (~excluded_small)
            raw_dress = (pred_small == 7) & (~excluded_small)
            scarf_s = (pred_small == 17) & (~excluded_small)
            belt_s = (pred_small == 8) & (~excluded_small)

            upper_s = _absorb_contiguous_accessories(raw_upper, scarf_s) & (~excluded_body_only)
            lower_s = _absorb_contiguous_accessories(raw_lower, belt_s) & (~excluded_body_only)
            dress_s = _absorb_contiguous_accessories(raw_dress, scarf_s | belt_s) & (~excluded_body_only)
            outer_s = np.zeros((ph, pw), dtype=bool)

        upper_cov_s = float(np.count_nonzero(upper_s)) / small_total
        outer_cov_s = float(np.count_nonzero(outer_s)) / small_total
        lower_cov_s = float(np.count_nonzero(lower_s)) / small_total
        dress_cov_s = float(np.count_nonzero(dress_s)) / small_total

        min_cov = MIN_FITTED_COVERAGE_RATIO if normalized_slots is not None else MIN_SET_AUTO_COVERAGE_RATIO
        candidate_masks_small: list[tuple[GarmentSlot, np.ndarray]] = []

        if normalized_slots is not None:
            both_outer_and_upper = ("outerwear" in normalized_slots) and ("upper" in normalized_slots)
            for req_slot in normalized_slots:
                if req_slot == "lower":
                    candidate_masks_small.append(("lower", lower_s))
                elif req_slot == "onePiece":
                    merged_dress = dress_s | upper_s | (lower_s if int(np.count_nonzero(dress_s)) == 0 else np.zeros_like(lower_s))
                    candidate_masks_small.append(("onePiece", merged_dress))
                elif req_slot == "outerwear":
                    if num_classes <= 10 and int(np.count_nonzero(outer_s)) > 0:
                        candidate_masks_small.append(
                            ("outerwear", outer_s if both_outer_and_upper else (outer_s | upper_s))
                        )
                    else:
                        torso_base = upper_s | (dress_s if lower_cov_s < 0.01 else np.zeros_like(dress_s))
                        candidate_masks_small.append(("outerwear", torso_base))
                elif req_slot == "upper":
                    if num_classes <= 10 and both_outer_and_upper and int(np.count_nonzero(outer_s)) > 0:
                        candidate_masks_small.append(("upper", upper_s))
                    else:
                        torso_base = upper_s | (
                            outer_s if num_classes <= 10 else (dress_s if lower_cov_s < 0.01 else np.zeros_like(dress_s))
                        )
                        candidate_masks_small.append(("upper", torso_base))
        else:
            # Auto-discover all distinct worn garment pieces above coverage threshold
            if (
                dress_cov_s >= MIN_SCAN_COVERAGE_RATIO
                and dress_cov_s >= max(upper_cov_s + outer_cov_s, lower_cov_s) * 0.70
                and lower_cov_s < dress_cov_s * 0.55
            ):
                if num_classes <= 10 and outer_cov_s >= MIN_SET_AUTO_COVERAGE_RATIO:
                    candidate_masks_small.append(("outerwear", outer_s))
                candidate_masks_small.append(("onePiece", dress_s | upper_s))
            else:
                if num_classes <= 10 and outer_cov_s >= MIN_SET_AUTO_COVERAGE_RATIO:
                    candidate_masks_small.append(("outerwear", outer_s))
                torso_auto = upper_s | (
                    dress_s if (dress_cov_s >= MIN_SET_AUTO_COVERAGE_RATIO and lower_cov_s >= MIN_SET_AUTO_COVERAGE_RATIO) else np.zeros_like(dress_s)
                )
                if float(np.count_nonzero(torso_auto)) / small_total >= MIN_SET_AUTO_COVERAGE_RATIO:
                    candidate_masks_small.append(("upper", torso_auto))
                if lower_cov_s >= MIN_SET_AUTO_COVERAGE_RATIO:
                    candidate_masks_small.append(("lower", lower_s))
                if not candidate_masks_small and dress_cov_s >= MIN_SET_AUTO_COVERAGE_RATIO:
                    candidate_masks_small.append(("onePiece", dress_s | upper_s))

        # Upscale & resolve full-res masks (including CIE-LAB outerwear-vs-upper split when both requested)
        resolved_full_layers: list[tuple[GarmentSlot, np.ndarray, np.ndarray]] = []
        requested_slots_list = [s for s, _ in candidate_masks_small]
        needs_atr_torso_split = (
            "outerwear" in requested_slots_list
            and "upper" in requested_slots_list
            and not (num_classes <= 10 and int(np.count_nonzero(outer_s)) > 0 and int(np.count_nonzero(upper_s)) > 0)
        )

        split_cache: tuple[np.ndarray, np.ndarray, np.ndarray] | None = None
        torso_emitted = False

        for slot, mask_s in candidate_masks_small:
            if needs_atr_torso_split and slot in ("outerwear", "upper"):
                if split_cache is None:
                    full_torso_u8, excl_u8 = self._upscale_and_clean_slot_mask(
                        rgb=rgb,
                        src_alpha=src_alpha,
                        logits_chw=logits_chw,
                        pred_small=pred_small,
                        num_classes=num_classes,
                        slot="upper",
                        garment_small=mask_s,
                        excluded_small=excluded_body_only,
                    )
                    split_pair = self._split_torso_outerwear_vs_inner_top(rgb, full_torso_u8, excl_u8)
                    if split_pair is not None:
                        split_cache = (split_pair[0], split_pair[1], excl_u8)
                    else:
                        split_cache = (full_torso_u8, np.zeros_like(full_torso_u8), excl_u8)

                outer_u8, inner_u8, excl_u8 = split_cache
                if int(np.count_nonzero(inner_u8)) > 0:
                    chosen_u8 = outer_u8 if slot == "outerwear" else inner_u8
                    resolved_full_layers.append((slot, chosen_u8, excl_u8))
                elif not torso_emitted:
                    # Clean deduplication when outerwear & upper map to the exact same torso coverage
                    torso_emitted = True
                    resolved_full_layers.append((slot, outer_u8, excl_u8))
                continue

            g_u8, excl_u8 = self._upscale_and_clean_slot_mask(
                rgb=rgb,
                src_alpha=src_alpha,
                logits_chw=logits_chw,
                pred_small=pred_small,
                num_classes=num_classes,
                slot=slot,
                garment_small=mask_s,
                excluded_small=excluded_body_only,
            )
            resolved_full_layers.append((slot, g_u8, excl_u8))

        total_frame_px = float(max(1, h * w))
        layers: list[dict[str, Any]] = []
        accepted_masks: list[np.ndarray] = []
        best_cov = 0.0

        for slot, g_u8, excl_u8 in resolved_full_layers:
            cov = round(float(np.count_nonzero(g_u8 > 0)) / total_frame_px, 4)
            best_cov = max(best_cov, cov)
            if cov < min_cov:
                continue
            # Guard against emitting duplicate masks (IoU >= 0.85) across overlapping slot hints
            is_dup = False
            g_bool = g_u8 > 0
            for prev_bool in accepted_masks:
                union_px = int(np.count_nonzero(g_bool | prev_bool))
                if union_px > 0:
                    iou = float(np.count_nonzero(g_bool & prev_bool)) / float(union_px)
                    if iou >= 0.85:
                        is_dup = True
                        break
            if is_dup:
                continue

            accepted_masks.append(g_bool)
            layers.append(
                self._render_centered_studio_layer(
                    rgb=rgb,
                    garment_u8=g_u8,
                    excluded_u8=excl_u8,
                    pred_small=pred_small,
                    num_classes=num_classes,
                    slot=slot,
                    coverage_ratio=cov,
                )
            )

        if not layers:
            raise NoGarmentDetectedError(coverage_ratio=best_cov)

        latency_ms = max(1, int(round((time.perf_counter() - t0) * 1000)))
        return {
            "ok": True,
            "isMultiLayerSet": len(layers) > 1,
            "layers": layers,
            "latencyMs": latency_ms,
            "latency_ms": latency_ms,
        }
