from __future__ import annotations

import io
import struct
from dataclasses import dataclass, field
from typing import Any, Literal, Sequence

import cv2
import numpy as np
from PIL import Image, ImageOps

AspectRatioPreset = Literal["2:3", "3:4"]

ASPECT_RATIO_SPECS: dict[AspectRatioPreset, dict[str, float | int]] = {
    "2:3": {
        "ratio": 2.0 / 3.0,
        "target_width": 720,
        "target_height": 1080,
        "min_width": 480,
        "min_height": 720,
    },
    "3:4": {
        "ratio": 3.0 / 4.0,
        "target_width": 768,
        "target_height": 1024,
        "min_width": 480,
        "min_height": 640,
    },
}

ALLOWED_UPLOAD_CONTENT_TYPES: dict[str, str] = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
}


@dataclass(frozen=True)
class ImageHeaderInfo:
    """Lightweight image header inspection result (PNG, JPEG & WebP)."""

    format: Literal["PNG", "WEBP", "JPEG", "UNKNOWN"]
    width: int
    height: int
    has_alpha: bool


@dataclass(frozen=True)
class MagicBytesCheckResult:
    valid: bool
    detected_mime: str | None
    extension: str | None
    width: int = 0
    height: int = 0
    error: str | None = None


@dataclass(frozen=True)
class GarmentValidationResult:
    """Result of garment aspect-ratio and alpha-channel checks."""

    valid: bool
    width: int
    height: int
    actual_ratio: float
    matched_preset: AspectRatioPreset | None
    has_alpha: bool
    errors: list[str] = field(default_factory=list)


@dataclass(frozen=True)
class NormalizationPlan:
    """Target canvas geometry and safe-margin anchor plan for VTON preprocessing."""

    preset: AspectRatioPreset
    target_width: int
    target_height: int
    safe_margin_ratio: float
    hanger_anchor_x: float
    hanger_anchor_y: float
    preserve_alpha: bool


def validate_magic_bytes(payload: bytes) -> MagicBytesCheckResult:
    """Strictly validate JPEG, PNG, or WebP magic bytes + Pillow structural integrity."""
    if not payload or len(payload) < 12:
        return MagicBytesCheckResult(
            valid=False,
            detected_mime=None,
            extension=None,
            error="Uploaded payload is empty or too short to be a valid image.",
        )

    detected_mime: str | None = None
    extension: str | None = None

    if payload[:3] == b"\xff\xd8\xff":
        detected_mime = "image/jpeg"
        extension = "jpg"
    elif payload[:8] == b"\x89PNG\r\n\x1a\n":
        detected_mime = "image/png"
        extension = "png"
    elif payload[:4] == b"RIFF" and payload[8:12] == b"WEBP":
        detected_mime = "image/webp"
        extension = "webp"
    else:
        return MagicBytesCheckResult(
            valid=False,
            detected_mime=None,
            extension=None,
            error=(
                "Invalid image Magic Bytes: only authentic JPEG (FF D8 FF), "
                "PNG (89 50 4E 47 0D 0A 1A 0A), and WebP (RIFF....WEBP) files are accepted."
            ),
        )

    try:
        with Image.open(io.BytesIO(payload)) as img:
            img.verify()
        with Image.open(io.BytesIO(payload)) as img:
            width, height = img.size
            if width <= 0 or height <= 0:
                return MagicBytesCheckResult(
                    valid=False,
                    detected_mime=None,
                    extension=None,
                    error="Image dimensions must be positive.",
                )
            return MagicBytesCheckResult(
                valid=True,
                detected_mime=detected_mime,
                extension=extension,
                width=width,
                height=height,
            )
    except Exception as exc:
        return MagicBytesCheckResult(
            valid=False,
            detected_mime=None,
            extension=None,
            error=f"Corrupted or spoofed image payload ({exc.__class__.__name__}).",
        )


def _estimate_backlit_person_weight_and_stats(
    arr: np.ndarray,
    luma: np.ndarray,
) -> tuple[np.ndarray, float, float, float, float, float, bool]:
    """
    Estimate border/upper-corner background luminance and a smooth `[0.0, 1.0]` foreground
    person weight map for backlit webcam portraits (`border/upper-corner luma > 205` with a
    darker/hazy center person).
    Returns `(fg_weight, border_luma, fg_mean, fg_p2, fg_p5, fg_std, is_backlit_person_haze)`.
    """
    h, w = luma.shape[:2]
    bh = max(6, int(round(h * 0.08)))
    bw = max(6, int(round(w * 0.08)))
    upper_h = max(bh + 4, int(round(h * 0.65)))

    lab_f = cv2.cvtColor(arr, cv2.COLOR_RGB2LAB).astype(np.float32)
    border_luma_samples = np.concatenate(
        [
            luma[:bh, :].reshape(-1),
            luma[:upper_h, :bw].reshape(-1),
            luma[:upper_h, -bw:].reshape(-1),
        ],
        axis=0,
    )
    border_lab_samples = np.concatenate(
        [
            lab_f[:bh, :, :].reshape(-1, 3),
            lab_f[:upper_h, :bw, :].reshape(-1, 3),
            lab_f[:upper_h, -bw:, :].reshape(-1, 3),
        ],
        axis=0,
    )
    border_luma = float(np.median(border_luma_samples))
    bg_lab_med = np.median(border_lab_samples, axis=0)

    lab_dist = np.linalg.norm(lab_f - bg_lab_med[None, None, :], axis=2)
    luma_drop = np.maximum(0.0, border_luma - luma)

    # Foreground candidate: distinct in LAB from bright border wall OR significantly darker than wall
    fg_raw = ((lab_dist > 15.0) | (luma_drop > 24.0)).astype(np.uint8) * 255
    # Explicitly exclude blown-out border-matching wall pixels
    wall_like = (luma >= max(200.0, border_luma - 14.0)) & (lab_dist < 18.0)
    fg_raw[wall_like] = 0

    k_close = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (11, 11))
    k_open = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
    fg_clean = cv2.morphologyEx(fg_raw, cv2.MORPH_CLOSE, k_close)
    fg_clean = cv2.morphologyEx(fg_clean, cv2.MORPH_OPEN, k_open)

    # Fallback spatial portrait core if person shirt closely matches wall hue
    if int(np.count_nonzero(fg_clean)) < int(h * w * 0.08):
        spatial = np.zeros((h, w), dtype=np.uint8)
        cv2.ellipse(
            spatial,
            (w // 2, int(h * 0.56)),
            (max(16, int(w * 0.30)), max(24, int(h * 0.40))),
            0,
            0,
            360,
            255,
            -1,
        )
        spatial[wall_like] = 0
        fg_clean = cv2.bitwise_or(fg_clean, spatial)

    sigma = max(4.0, float(min(h, w)) * 0.018)
    fg_weight = cv2.GaussianBlur(fg_clean.astype(np.float32) / 255.0, (0, 0), sigmaX=sigma, sigmaY=sigma)
    fg_weight[wall_like] *= 0.08
    fg_weight = np.clip(fg_weight, 0.0, 1.0).astype(np.float32)

    fg_bool = fg_clean > 0
    if int(np.count_nonzero(fg_bool)) >= 64:
        fg_pixels = luma[fg_bool]
        fg_mean = float(fg_pixels.mean())
        fg_p2, fg_p5 = (float(v) for v in np.percentile(fg_pixels, [2.0, 5.0]))
        fg_std = float(fg_pixels.std())
    else:
        center = luma[int(h * 0.16) : int(h * 0.88), int(w * 0.24) : int(w * 0.76)]
        fg_mean = float(center.mean())
        fg_p2, fg_p5 = (float(v) for v in np.percentile(center, [2.0, 5.0]))
        fg_std = float(center.std())

    # Trigger backlit person recovery ONLY when background is bright (> 205), center person is
    # darker than the wall, AND the foreground person suffers lifted hazy shadows or low contrast
    # (crisp studio portraits on white backdrops have fg_p5 <= 28 and fg_std >= 44 -> untouched!).
    is_backlit_person_haze = bool(
        border_luma > 205.0
        and fg_mean < (border_luma - 30.0)
        and (fg_p5 > 32.0 or fg_std < 42.0)
    )
    return fg_weight, border_luma, fg_mean, fg_p2, fg_p5, fg_std, is_backlit_person_haze


def enhance_webcam_portrait_adaptive(
    rgb_img: Image.Image,
) -> tuple[Image.Image, dict[str, Any]]:
    """
    Adaptively restore contrast and remove milky backlit webcam haze before SegFormer & CatVTON.

    Includes **Person-Segmented Backlit Shadow & Dehaze Recovery**:
      - Detects blown-out background (`border/upper-corner luma > 205`) with a darker/hazy
        foreground person (even when bimodal wall-vs-person contrast inflates global `std >= 52`),
        applying black-point dehaze + shadow gamma/contrast lift selectively weighted to the
        foreground person without clipping or blotching the bright wall.
      - Crisp studio portraits (`p5 <= 28.0`, `std >= 52.0`, crisp foreground blacks) are
        returned 100% untouched.
    """
    rgb = rgb_img if rgb_img.mode == "RGB" else rgb_img.convert("RGB")
    arr = np.asarray(rgb, dtype=np.uint8)
    luma = cv2.cvtColor(arr, cv2.COLOR_RGB2GRAY).astype(np.float32)

    p2, p5, p95 = (float(v) for v in np.percentile(luma, [2.0, 5.0, 95.0]))
    std = float(luma.std())

    if std < 1.5 or (p95 - p2) < 4.0:
        return rgb.copy(), {
            "applied": False,
            "reason": "uniform_flat_image",
            "p2": round(p2, 2),
            "p5": round(p5, 2),
            "p95": round(p95, 2),
            "std": round(std, 2),
            "after_p2": round(p2, 2),
            "after_p5": round(p5, 2),
            "after_p95": round(p95, 2),
            "after_std": round(std, 2),
        }

    (
        fg_weight,
        border_luma,
        fg_mean,
        fg_p2,
        fg_p5,
        fg_std,
        is_backlit_person_haze,
    ) = _estimate_backlit_person_weight_and_stats(arr, luma)

    if not (p5 > 28.0 or std < 52.0 or is_backlit_person_haze):
        return rgb.copy(), {
            "applied": False,
            "reason": "studio_crisp_untouched",
            "p2": round(p2, 2),
            "p5": round(p5, 2),
            "p95": round(p95, 2),
            "std": round(std, 2),
            "after_p2": round(p2, 2),
            "after_p5": round(p5, 2),
            "after_p95": round(p95, 2),
            "after_std": round(std, 2),
        }

    orig_f = arr.astype(np.float32)

    if is_backlit_person_haze:
        # Person-Segmented Backlit Shadow & Dehaze Recovery:
        # 1) Subtract veiling glare black-floor lift (`fg_p5`) AND expand compressed foreground dynamic range
        fg_bool = fg_weight >= 0.35
        fg_vals = luma[fg_bool] if int(np.count_nonzero(fg_bool)) >= 64 else luma.reshape(-1)
        fg_p50, fg_p92 = (float(v) for v in np.percentile(fg_vals, [50.0, 92.0]))

        rec_f = orig_f.copy()
        dehaze_strength = float(
            np.clip(
                max((fg_p5 - 24.0) / 55.0, (44.0 - fg_std) / 32.0),
                0.48,
                0.82,
            )
        )
        black_anchor = fg_p5
        desired_black = (
            black_anchor + dehaze_strength * (18.0 - black_anchor)
            if black_anchor > 18.0
            else black_anchor
        )
        target_fg_hi = float(np.clip(max(fg_p92, 184.0), fg_p92, 206.0))
        desired_hi = fg_p92 + dehaze_strength * (target_fg_hi - fg_p92)

        if (fg_p92 - black_anchor) >= 4.0 and desired_hi > desired_black + 8.0:
            toe_s = desired_black / max(black_anchor, 1.0)
            hi_s = (255.0 - desired_hi) / max(255.0 - fg_p92, 1.0)
            gamma = (
                float(np.clip(0.82 + 0.12 * ((fg_p50 - 70.0) / 75.0), 0.80, 0.94))
                if fg_p50 < 145.0
                else 1.0
            )

            low_m = rec_f <= black_anchor
            hi_m = rec_f >= fg_p92
            mid_m = ~(low_m | hi_m)
            mapped = np.empty_like(rec_f)
            mapped[low_m] = rec_f[low_m] * toe_s
            u_mid = np.clip((rec_f[mid_m] - black_anchor) / max(fg_p92 - black_anchor, 1.0), 0.0, 1.0)
            if gamma < 0.999:
                u_mid = np.power(u_mid, gamma)
            mapped[mid_m] = desired_black + u_mid * (desired_hi - desired_black)
            mapped[hi_m] = desired_hi + (rec_f[hi_m] - fg_p92) * hi_s
            rec_f = np.clip(mapped, 0.0, 255.0)

        # 3) Local LAB L-channel CLAHE + foreground-sampled white balance
        rec_u8 = np.clip(rec_f, 0.0, 255.0).astype(np.uint8)
        lab_fg = cv2.cvtColor(rec_u8, cv2.COLOR_RGB2LAB)
        l_ch, a_ch, b_ch = cv2.split(lab_fg)
        clahe_fg = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8))
        l_eq = clahe_fg.apply(l_ch)
        rec_clahe = cv2.cvtColor(cv2.merge((l_eq, a_ch, b_ch)), cv2.COLOR_LAB2RGB).astype(np.float32)

        fg_sample_mask = (fg_weight >= 0.35) & (np.max(rec_clahe, axis=2) < 242.0)
        wb_sample = (
            rec_clahe[fg_sample_mask]
            if int(np.count_nonzero(fg_sample_mask)) >= 64
            else rec_clahe.reshape(-1, 3)
        )
        ch_means = wb_sample.mean(axis=0)
        gray_target = float(ch_means.mean())
        if gray_target > 1.0:
            gains = np.clip(gray_target / np.maximum(ch_means, 1.0), 0.82, 1.22).astype(np.float32)
            wb_fg = np.clip(rec_clahe * gains[None, None, :], 0.0, 255.0)
            rec_clahe = 0.72 * rec_clahe + 0.28 * wb_fg

        # 4) Selective foreground weighting: preserve blown-out wall without clipping!
        w3 = fg_weight[:, :, None]
        blended_f = orig_f * (1.0 - w3) + rec_clahe * w3
        # Strictly prevent bright background pixels from being pushed into hard 255 clipping
        bg_zone = fg_weight < 0.20
        if np.any(bg_zone):
            blended_f[bg_zone] = np.minimum(blended_f[bg_zone], np.maximum(orig_f[bg_zone], 248.0))
        final_u8 = np.clip(np.round(blended_f), 0.0, 255.0).astype(np.uint8)
    else:
        # Standard full-frame gentle black-level restoration + CLAHE + soft Gray-World WB
        arr_f = orig_f.copy()
        if p2 > 6.0 and (p95 - p2) >= 8.0:
            target_black = 6.0
            target_white = float(np.clip(max(p95, 232.0), p95, 246.0))
            haze_excess = float(np.clip((p5 - 28.0) / 40.0, 0.0, 1.0))
            low_contrast = float(np.clip((52.0 - std) / 28.0, 0.0, 1.0))
            blend = float(np.clip(0.50 + 0.25 * max(haze_excess, low_contrast), 0.50, 0.75))

            desired_p2 = p2 + blend * (target_black - p2)
            desired_p95 = p95 + blend * (target_white - p95)
            toe_scale = desired_p2 / max(p2, 1.0)
            mid_scale = (desired_p95 - desired_p2) / max(p95 - p2, 1.0)
            hi_scale = (255.0 - desired_p95) / max(255.0 - p95, 1.0)

            mapped = np.empty_like(arr_f)
            low_mask = arr_f <= p2
            hi_mask = arr_f >= p95
            mid_mask = ~(low_mask | hi_mask)
            mapped[low_mask] = arr_f[low_mask] * toe_scale
            mapped[mid_mask] = desired_p2 + (arr_f[mid_mask] - p2) * mid_scale
            mapped[hi_mask] = desired_p95 + (arr_f[hi_mask] - p95) * hi_scale
            arr_f = np.clip(mapped, 0.0, 255.0)
        elif p95 < 220.0 and (p95 - p2) >= 8.0:
            target_white = float(min(238.0, p95 + 0.50 * (228.0 - p95)))
            scale = (target_white - p2) / max(p95 - p2, 1.0)
            stretched = np.clip((arr_f - p2) * scale + p2, 0.0, 255.0)
            arr_f = np.clip(0.55 * arr_f + 0.45 * stretched, 0.0, 255.0)

        step_a_u8 = np.clip(arr_f, 0.0, 255.0).astype(np.uint8)
        lab = cv2.cvtColor(step_a_u8, cv2.COLOR_RGB2LAB)
        l_ch, a_ch, b_ch = cv2.split(lab)
        clahe = cv2.createCLAHE(clipLimit=1.6, tileGridSize=(8, 8))
        l_eq = clahe.apply(l_ch)
        step_b_rgb = cv2.cvtColor(cv2.merge((l_eq, a_ch, b_ch)), cv2.COLOR_LAB2RGB).astype(np.float32)

        non_clipped = np.max(step_b_rgb, axis=2) < 250.0
        sample = step_b_rgb[non_clipped] if int(non_clipped.sum()) >= 64 else step_b_rgb.reshape(-1, 3)
        ch_means = sample.mean(axis=0)
        gray_target = float(ch_means.mean())
        if gray_target > 1.0:
            gains = np.clip(gray_target / np.maximum(ch_means, 1.0), 0.80, 1.25).astype(np.float32)
            wb_rgb = np.clip(step_b_rgb * gains[None, None, :], 0.0, 255.0)
            final_u8 = np.clip(0.75 * step_b_rgb + 0.25 * wb_rgb, 0.0, 255.0).astype(np.uint8)
        else:
            final_u8 = np.clip(step_b_rgb, 0.0, 255.0).astype(np.uint8)

    after_luma = cv2.cvtColor(final_u8, cv2.COLOR_RGB2GRAY).astype(np.float32)
    after_p2, after_p5, after_p95 = (
        float(v) for v in np.percentile(after_luma, [2.0, 5.0, 95.0])
    )
    after_std = float(after_luma.std())

    fg_after_bool = fg_weight >= 0.35
    if int(np.count_nonzero(fg_after_bool)) >= 64:
        fg_after_px = after_luma[fg_after_bool]
        fg_after_p5 = float(np.percentile(fg_after_px, 5.0))
        fg_after_std = float(fg_after_px.std())
    else:
        fg_after_p5 = after_p5
        fg_after_std = after_std

    triggers: list[str] = []
    if is_backlit_person_haze:
        triggers.append("backlit_person_dehaze")
    if p5 > 28.0:
        triggers.append("lifted_black_floor")
    if std < 52.0:
        triggers.append("low_contrast")

    return Image.fromarray(final_u8, mode="RGB"), {
        "applied": True,
        "reason": "+".join(triggers) or "adaptive_dehaze",
        "backlit_person_recovery": is_backlit_person_haze,
        "border_luma": round(border_luma, 2),
        "fg_mean": round(fg_mean, 2),
        "fg_p5": round(fg_p5, 2),
        "fg_std": round(fg_std, 2),
        "fg_after_p5": round(fg_after_p5, 2),
        "fg_after_std": round(fg_after_std, 2),
        "p2": round(p2, 2),
        "p5": round(p5, 2),
        "p95": round(p95, 2),
        "std": round(std, 2),
        "after_p2": round(after_p2, 2),
        "after_p5": round(after_p5, 2),
        "after_p95": round(after_p95, 2),
        "after_std": round(after_std, 2),
    }


def normalize_user_portrait_3x4(
    payload: bytes,
    *,
    target_size: tuple[int, int] = (768, 1024),
    enhance_webcam: bool = True,
) -> Image.Image:
    """Decode, EXIF-orient, center-fit `(0.5, 0.50)`, and adaptively dehaze hazy webcam portraits."""
    with Image.open(io.BytesIO(payload)) as raw_img:
        transposed = ImageOps.exif_transpose(raw_img)
        rgba = transposed.convert("RGBA")
        fitted = ImageOps.fit(
            rgba,
            target_size,
            method=Image.Resampling.LANCZOS,
            centering=(0.5, 0.50),
        )
        if not enhance_webcam:
            return fitted
        enhanced_rgb, _metrics = enhance_webcam_portrait_adaptive(fitted.convert("RGB"))
        enhanced_rgba = enhanced_rgb.convert("RGBA")
        enhanced_rgba.putalpha(fitted.split()[3])
        return enhanced_rgba


def inspect_image_bytes(payload: bytes) -> ImageHeaderInfo:
    """Parse PNG, WebP, or JPEG headers to extract dimensions & alpha flag."""
    if len(payload) >= 26 and payload[:8] == b"\x89PNG\r\n\x1a\n":
        if payload[12:16] == b"IHDR":
            width, height = struct.unpack(">II", payload[16:24])
            color_type = payload[25]
            has_alpha = color_type in (4, 6) or (b"tRNS" in payload[:4096])
            return ImageHeaderInfo(
                format="PNG",
                width=width,
                height=height,
                has_alpha=has_alpha,
            )

    if len(payload) >= 30 and payload[:4] == b"RIFF" and payload[8:12] == b"WEBP":
        chunk_type = payload[12:16]
        if chunk_type == b"VP8X":
            flags = payload[20]
            has_alpha = bool(flags & 0x10)
            width = 1 + int.from_bytes(payload[24:27], "little")
            height = 1 + int.from_bytes(payload[27:30], "little")
            return ImageHeaderInfo(
                format="WEBP",
                width=width,
                height=height,
                has_alpha=has_alpha,
            )
        if chunk_type == b"VP8L" and len(payload) >= 25:
            bits = struct.unpack("<I", payload[21:25])[0]
            width = (bits & 0x3FFF) + 1
            height = ((bits >> 14) & 0x3FFF) + 1
            has_alpha = bool((bits >> 28) & 0x1)
            return ImageHeaderInfo(
                format="WEBP",
                width=width,
                height=height,
                has_alpha=has_alpha,
            )
        if chunk_type == b"VP8 " and len(payload) >= 30:
            raw_w, raw_h = struct.unpack("<HH", payload[26:30])
            return ImageHeaderInfo(
                format="WEBP",
                width=raw_w & 0x3FFF,
                height=raw_h & 0x3FFF,
                has_alpha=False,
            )

    if len(payload) >= 3 and payload[:3] == b"\xff\xd8\xff":
        try:
            with Image.open(io.BytesIO(payload)) as img:
                return ImageHeaderInfo(
                    format="JPEG",
                    width=img.width,
                    height=img.height,
                    has_alpha=False,
                )
        except Exception:
            pass

    return ImageHeaderInfo(format="UNKNOWN", width=0, height=0, has_alpha=False)


class GarmentNormalizer:
    """Validates garment cutouts against Atelier 2:3 / 3:4 aspect & alpha rules."""

    def __init__(self, ratio_tolerance: float = 0.035) -> None:
        self.ratio_tolerance = ratio_tolerance

    def validate_dimensions(
        self,
        width: int,
        height: int,
        *,
        has_alpha: bool = True,
        require_alpha: bool = True,
        allowed_ratios: Sequence[AspectRatioPreset] = ("2:3", "3:4"),
    ) -> GarmentValidationResult:
        errors: list[str] = []
        if width <= 0 or height <= 0:
            return GarmentValidationResult(
                valid=False,
                width=width,
                height=height,
                actual_ratio=0.0,
                matched_preset=None,
                has_alpha=has_alpha,
                errors=["Image width and height must be positive integers."],
            )

        actual_ratio = round(width / height, 4)
        matched_preset: AspectRatioPreset | None = None
        best_delta = float("inf")

        for preset in allowed_ratios:
            spec = ASPECT_RATIO_SPECS[preset]
            target_ratio = float(spec["ratio"])
            delta = abs(actual_ratio - target_ratio) / target_ratio
            if delta <= self.ratio_tolerance and delta < best_delta:
                best_delta = delta
                matched_preset = preset

        if matched_preset is None:
            allowed_label = " or ".join(allowed_ratios)
            errors.append(
                f"Aspect ratio {width}x{height} ({actual_ratio:.4f}) does not match "
                f"allowed presets ({allowed_label}) within +/-{self.ratio_tolerance * 100:.1f}%."
            )
        else:
            spec = ASPECT_RATIO_SPECS[matched_preset]
            min_w = int(spec["min_width"])
            min_h = int(spec["min_height"])
            if width < min_w or height < min_h:
                errors.append(
                    f"Resolution {width}x{height} is below minimum {min_w}x{min_h} "
                    f"for preset {matched_preset}."
                )

        if require_alpha and not has_alpha:
            errors.append(
                "Garment cutout must include an alpha transparency channel (WebP VP8X / RGBA PNG)."
            )

        return GarmentValidationResult(
            valid=len(errors) == 0,
            width=width,
            height=height,
            actual_ratio=actual_ratio,
            matched_preset=matched_preset,
            has_alpha=has_alpha,
            errors=errors,
        )

    def validate_bytes(
        self,
        payload: bytes,
        *,
        require_alpha: bool = True,
        allowed_ratios: Sequence[AspectRatioPreset] = ("2:3", "3:4"),
    ) -> GarmentValidationResult:
        info = inspect_image_bytes(payload)
        if info.format == "UNKNOWN":
            return GarmentValidationResult(
                valid=False,
                width=0,
                height=0,
                actual_ratio=0.0,
                matched_preset=None,
                has_alpha=False,
                errors=["Unsupported image binary format; expected WebP or PNG."],
            )
        return self.validate_dimensions(
            info.width,
            info.height,
            has_alpha=info.has_alpha,
            require_alpha=require_alpha,
            allowed_ratios=allowed_ratios,
        )

    def build_normalization_plan(
        self,
        validation: GarmentValidationResult,
        *,
        default_preset: AspectRatioPreset = "2:3",
    ) -> NormalizationPlan:
        preset = validation.matched_preset or default_preset
        spec = ASPECT_RATIO_SPECS[preset]
        return NormalizationPlan(
            preset=preset,
            target_width=int(spec["target_width"]),
            target_height=int(spec["target_height"]),
            safe_margin_ratio=0.15,
            hanger_anchor_x=0.5,
            hanger_anchor_y=0.045,
            preserve_alpha=validation.has_alpha,
        )
