from __future__ import annotations

import io
import logging
import math
import re
import time
from datetime import datetime, timezone
from typing import Any, Literal, Sequence

import cv2
import numpy as np
from PIL import (  # noqa: F401
    Image,
    ImageOps,
    JpegImagePlugin,
    PngImagePlugin,
    WebPImagePlugin,
)

from app.services.receipt_forensics import (
    MAX_RECEIPT_BYTES,
    MAX_RECEIPT_PIXELS,
    ReceiptValidationError,
    compute_phash_64bit,
    inspect_exif_tampering,
    normalize_vn_ocr_text,
)

Image.preinit()
Image.init()

logger = logging.getLogger("atelier.ai_tryon.damage_proof_forensics")

MAX_DAMAGE_PROOF_BYTES = MAX_RECEIPT_BYTES  # 5 MB hard cap
MAX_DAMAGE_PROOF_PIXELS = MAX_RECEIPT_PIXELS  # 25 MP anti-decompression-bomb cap
MAX_COLOR_WORK_DIMENSION = 768  # Deterministic < 250 ms CPU color constancy working size
MAX_ELA_WORK_DIMENSION = 1024  # Preserves native 8x8/16x16 JPEG grid up to 1024 px

SHADES_OF_GRAY_POWER = 6
SKU_CHROMA_DELTA_E_MATCH_THRESHOLD = 26.0
SKU_CHROMA_DELTA_E_DIRECT_THRESHOLD = 13.5
ILLUMINANT_CAST_NOTICEABLE_THRESHOLD = 0.09

ELA_BLOCK_SIZE = 16
ELA_REENCODE_JPEG_QUALITY = 90
ELA_ANOMALY_MIN_RATIO = 2.05
ELA_ANOMALY_MIN_P85_SPIKE = 4.20
ELA_ANOMALY_MAX_HOT_SPAN_FRACTION = 0.30

DEFAULT_TWO_WAY_RETURN_SHIP_VND = 60_000
DEFAULT_MIN_PROTECTED_MARGIN_PCT = 15.0
RETAIL_VOUCHER_TIERS_VND: tuple[int, ...] = (
    30_000,
    50_000,
    60_000,
    80_000,
    100_000,
    120_000,
    150_000,
    200_000,
)

DamageProofSkuMatchVerdictLiteral = Literal[
    "MATCHED_PURCHASED_SKU",
    "ILLUMINATION_SHIFT_TOLERATED",
    "COLOR_OR_GARMENT_MISMATCH",
    "REFERENCE_IMAGE_UNAVAILABLE",
]
DamageProofElaAdvisoryFlagLiteral = Literal[
    "CLEAN_CONSISTENT_COMPRESSION",
    "SOCIAL_RECOMPRESSION_TOLERATED",
    "LOCALIZED_SEAM_ANOMALY_HITL_REVIEW",
]
DamageProofResolutionOptionCodeLiteral = Literal[
    "KEEP_ITEM_VOUCHER",
    "EXCHANGE_1_TO_1_QUARANTINE",
    "MANUAL_INSPECTION_REQUIRED",
]


class DamageProofValidationError(ReceiptValidationError):
    """Structured validation error for DAMAGE_PROOF images (magic bytes / size / dimensions)."""


# Ordered longest-phrase-first so compound Vietnamese fashion shades ('trang nga', 'do ruou',
# 'xanh navy', 'xam dam') match before single-word base colors ('trang', 'do', 'xanh', 'xam').
_FASHION_COLOR_PATTERNS: tuple[tuple[re.Pattern[str], tuple[int, int, int]], ...] = tuple(
    (re.compile(rf"(?<![a-z0-9]){pattern}(?![a-z0-9])", re.IGNORECASE), rgb)
    for pattern, rgb in (
        # Cream / Ivory / Off-White
        (
            r"(?:trang\s+nga|kem(?:\s+ngoc\s+trai)?|cream|ivory|off[\s-]*white|ecru|vanilla|sua)",
            (240, 232, 212),
        ),
        # Pure White
        (r"(?:trang|white|snow)", (246, 246, 246)),
        # Beige / Sand / Oatmeal / Nude / Khaki / Champagne
        (
            r"(?:yen\s+mach|oatmeal|champagne|beige|nude|khaki|kaki|sand|cat|be)",
            (216, 198, 172),
        ),
        # Camel / Tan / Caramel
        (r"(?:da\s+bo|camel|caramel|tan)", (193, 154, 107)),
        # Brown / Espresso / Chocolate / Coffee / Mocha
        (
            r"(?:ca\s+phe|socola|chocolate|espresso|coffee|mocha|brown|nau)",
            (98, 66, 46),
        ),
        # Burgundy / Wine / Maroon / Bordeaux
        (
            r"(?:do\s+ruou(?:\s+vang)?|do\s+do|man\s+chin|burgundy|bordeaux|maroon|wine)",
            (118, 26, 38),
        ),
        # Crimson / Red / Scarlet
        (r"(?:crimson|scarlet|vermilion|red|do)", (192, 34, 42)),
        # Pink / Blush / Rose
        (r"(?:pastel\s+pink|hong(?:\s+phan)?|blush|rose|pink)", (232, 178, 188)),
        # Navy / Midnight Blue
        (
            r"(?:xanh\s+navy|xanh\s+than|xanh\s+den|midnight(?:\s+blue)?|navy)",
            (28, 42, 78),
        ),
        # Sky / Baby / Pastel Blue / Chambray
        (
            r"(?:xanh\s+da\s+troi|xanh\s+nhat|baby\s+blue|sky\s+blue|pastel\s+blue|chambray)",
            (168, 198, 224),
        ),
        # Olive / Sage / Moss / Matcha
        (r"(?:xanh\s+reu|olive|matcha|sage|moss|reu)", (122, 134, 98)),
        # Emerald / Forest / Green
        (
            r"(?:ngoc\s+luc\s+bao|xanh\s+la|xanh\s+luc|emerald|forest|green)",
            (38, 118, 74),
        ),
        # Royal / Cobalt / Denim Blue
        (r"(?:xanh\s+duong|xanh\s+lam|cobalt|denim|royal\s+blue|blue|xanh)", (46, 88, 168)),
        # Charcoal / Dark Gray
        (r"(?:xam\s+dam|ghi\s+dam|xam\s+chi|charcoal|than)", (72, 74, 78)),
        # Neutral Gray / Silver
        (r"(?:xam|ghi|gray|grey|silver|bac)", (156, 158, 162)),
        # Jet Black / Onyx
        (r"(?:den(?:\s+tuyen)?|black|onyx)", (28, 28, 30)),
        # Yellow / Mustard / Gold
        (r"(?:vang\s+bo|mustard|yellow|gold|vang)", (228, 188, 68)),
        # Orange / Terracotta / Coral / Rust
        (r"(?:dat\s+nung|san\s+ho|terracotta|coral|rust|orange|cam)", (208, 102, 62)),
        # Purple / Lavender / Lilac / Violet
        (r"(?:lavender|lilac|violet|purple|tim)", (152, 124, 178)),
    )
)

_HEX_COLOR_RE = re.compile(r"^#?([0-9a-fA-F]{6}|[0-9a-fA-F]{3})$")


def _downscale_max_side(
    arr: np.ndarray,
    max_side: int,
) -> np.ndarray:
    height, width = arr.shape[:2]
    longest = max(height, width)
    if longest <= max_side:
        return arr
    scale = float(max_side) / float(longest)
    new_w = max(16, int(round(width * scale)))
    new_h = max(16, int(round(height * scale)))
    return cv2.resize(arr, (new_w, new_h), interpolation=cv2.INTER_AREA)


def _detect_magic_mime_and_size(raw_bytes: bytes) -> tuple[str, str]:
    """Strictly verify <= 5 MB size cap and JPEG/PNG/WebP magic bytes."""
    if not raw_bytes or len(raw_bytes) < 12:
        raise DamageProofValidationError(
            "INVALID_IMAGE_MAGIC_BYTES",
            "Tệp ảnh báo hàng lỗi trống hoặc không đúng định dạng JPEG/PNG/WebP.",
        )
    if len(raw_bytes) > MAX_DAMAGE_PROOF_BYTES:
        raise DamageProofValidationError(
            "FILE_TOO_LARGE",
            f"Kích thước ảnh vượt quá giới hạn tối đa {MAX_DAMAGE_PROOF_BYTES // (1024 * 1024)} MB.",
        )
    if raw_bytes[:3] == b"\xff\xd8\xff":
        return "image/jpeg", "jpg"
    if raw_bytes[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png", "png"
    if raw_bytes[:4] == b"RIFF" and raw_bytes[8:12] == b"WEBP":
        return "image/webp", "webp"
    raise DamageProofValidationError(
        "INVALID_IMAGE_MAGIC_BYTES",
        "Magic Bytes không hợp lệ: chỉ chấp nhận ảnh JPEG, PNG hoặc WebP thực tế.",
    )


def validate_and_decode_damage_proof_image(
    raw_bytes: bytes,
    *,
    compute_ela_and_exif: bool = True,
) -> dict[str, Any]:
    """
    Step A — Safety & Decoding (100% CPU, 0 MB VRAM):
      1. Validate magic bytes (`JPEG/PNG/WEBP`), `<= 5 MB`, and `<= 25 MP`.
      2. Inspect raw EXIF/XMP tampering markers before re-encoding.
      3. Apply `ImageOps.exif_transpose` cleanly so rotated phone photos upright without EXIF tags.
      4. Produce `<= 768 px` working RGB array (plus optional alpha mask) and `<= 1024 px` ELA RGB array.
      5. Compute 64-bit `phash_hex` (16 lowercase hex chars).
    """
    detected_mime, ext = _detect_magic_mime_and_size(raw_bytes)

    if compute_ela_and_exif:
        exif_suspicious, exif_flags = inspect_exif_tampering(raw_bytes)
    else:
        exif_suspicious, exif_flags = False, []

    try:
        with Image.open(io.BytesIO(raw_bytes)) as pil_img:
            width, height = pil_img.size
            if width <= 0 or height <= 0:
                raise DamageProofValidationError(
                    "INVALID_IMAGE_MAGIC_BYTES",
                    "Ảnh báo hàng lỗi có kích thước không hợp lệ.",
                )
            if width * height > MAX_DAMAGE_PROOF_PIXELS:
                raise DamageProofValidationError(
                    "FILE_TOO_LARGE",
                    "Độ phân giải ảnh vượt quá giới hạn an toàn cho phép (25 MP).",
                )
            pil_img.load()
            transposed = ImageOps.exif_transpose(pil_img)
            has_alpha = transposed.mode in ("RGBA", "LA") or (
                transposed.mode == "P" and "transparency" in (transposed.info or {})
            )
            if has_alpha:
                rgba = transposed.convert("RGBA")
                alpha_channel = rgba.split()[3]
                studio_bg = Image.new("RGB", rgba.size, (242, 240, 236))
                studio_bg.paste(rgba, mask=alpha_channel)
                rgb_full = np.asarray(studio_bg, dtype=np.uint8)
                alpha_full: np.ndarray | None = np.asarray(alpha_channel, dtype=np.uint8)
            else:
                rgb_full = np.asarray(transposed.convert("RGB"), dtype=np.uint8)
                alpha_full = None
    except DamageProofValidationError:
        raise
    except Exception as exc:
        raise DamageProofValidationError(
            "INVALID_IMAGE_MAGIC_BYTES",
            "Không thể giải mã tệp ảnh báo hàng lỗi (cấu trúc ảnh bị hỏng hoặc không hợp lệ).",
        ) from exc

    rgb_work = _downscale_max_side(rgb_full, MAX_COLOR_WORK_DIMENSION)
    alpha_work = (
        _downscale_max_side(alpha_full, MAX_COLOR_WORK_DIMENSION)
        if alpha_full is not None
        else None
    )
    rgb_ela = (
        _downscale_max_side(rgb_full, MAX_ELA_WORK_DIMENSION)
        if compute_ela_and_exif
        else rgb_work
    )

    phash_hex = (
        compute_phash_64bit(cv2.cvtColor(rgb_work, cv2.COLOR_RGB2BGR))
        if compute_ela_and_exif
        else ""
    )

    return {
        "mime_type": detected_mime,
        "extension": ext,
        "byte_size": len(raw_bytes),
        "exif_suspicious": exif_suspicious,
        "exif_flags": exif_flags,
        "rgb_work": rgb_work,
        "alpha_work": alpha_work,
        "rgb_ela": rgb_ela,
        "phash_hex": phash_hex,
    }


def apply_shades_of_gray_white_balance(
    rgb_uint8: np.ndarray,
    power: int = SHADES_OF_GRAY_POWER,
) -> tuple[np.ndarray, bool, float]:
    """
    Step B.1 — Shades-of-Gray Color Constancy (`Minkowski p=6`, Finlayson & Trezzi):
      - Estimates per-channel scene illuminant via $L_p$ norm on non-black, non-glare pixels.
      - Removes strong warm `2700K` bedroom yellow bulb casts and cool fluorescent casts.
      - Guards against bleaching pure saturated single-hue garment closeups (e.g. Crimson Red
        filling 100% of frame without any neutral highlight reference) via Planckian plausibility check.
      - Returns `(normalized_rgb_uint8, white_balance_normalized, illuminant_cast_strength)`.
    """
    if rgb_uint8 is None or rgb_uint8.ndim != 3 or rgb_uint8.shape[2] != 3 or rgb_uint8.size == 0:
        raise ValueError("apply_shades_of_gray_white_balance expects a non-empty HxWx3 RGB uint8 array.")

    p_float = float(max(1, power))
    # Subsample to <= 256 px max side for Minkowski p=6 illuminant gain estimation (< 5 ms CPU,
    # identical 3-channel illuminant estimate to < 0.1%), then apply exact 256-entry LUT to full frame.
    sample_rgb = _downscale_max_side(rgb_uint8, 256)
    arr = sample_rgb.astype(np.float32)
    total_pixels = int(arr.shape[0] * arr.shape[1])
    min_required = max(32, int(total_pixels * 0.10))

    # Exclude dead-black pixels (max <= 12) and blown-out 3-channel white glare (mean >= 245 or min >= 242).
    # Note: Under a heavy 2700K warm bulb (R*1.25, G*1.02, B*0.62), bright Cream fabric often has
    # R=250..255 while G~228 and B~125 (mean~202 < 245), which carries crucial diffuse illuminant signal!
    ch_max = arr.max(axis=-1)
    ch_min = arr.min(axis=-1)
    ch_mean = arr.mean(axis=-1)
    strict_mask = (ch_min > 12.0) & (ch_max < 245.0)
    non_glare_mask = (ch_max > 12.0) & (ch_mean < 245.0) & (ch_min < 242.0)

    # Prefer non_glare_mask whenever single-channel warm/cool clipping excluded bright diffuse surfaces
    if int(non_glare_mask.sum()) >= min_required:
        valid_mask = non_glare_mask
    elif int(strict_mask.sum()) >= 32:
        valid_mask = strict_mask
    else:
        valid_mask = (ch_max > 6.0) & (ch_min < 252.0)

    valid_count = int(valid_mask.sum())
    if valid_count < 16:
        return rgb_uint8.copy(), False, 0.0

    px_norm = arr[valid_mask] / 255.0
    if power == 6:
        px_sq = px_norm * px_norm
        mean_lp = np.mean(px_sq * px_sq * px_sq, axis=0)
    else:
        mean_lp = np.mean(np.power(px_norm, p_float), axis=0)
    channel_lp = np.power(mean_lp, 1.0 / p_float)
    max_norm = float(channel_lp.max())
    mean_norm = float(channel_lp.mean())
    if max_norm <= 1e-5 or mean_norm <= 1e-5:
        return rgb_uint8.copy(), False, 0.0

    cast_strength = float(np.max(np.abs(channel_lp - mean_norm)) / mean_norm)
    if cast_strength < 0.02:
        # Already studio-neutral white balance; still mark normalized check cleanly without shifting pixels
        return rgb_uint8.copy(), False, round(cast_strength, 4)

    # Planckian physical illuminant guard:
    # Physical room illuminants (2200K tungsten through 8500K cool daylight) keep Green norm well
    # supported relative to max channel (G/max >= 0.48 and min/max >= 0.28). A pure Crimson Red or
    # Cobalt Blue garment filling 100% of frame has G/max ~ 0.14..0.35 and must NOT be grayed out.
    green_to_max = float(channel_lp[1]) / max_norm
    min_to_max = float(channel_lp.min()) / max_norm
    if green_to_max < 0.48 or min_to_max < 0.28:
        return rgb_uint8.copy(), False, round(cast_strength, 4)

    raw_gains = mean_norm / np.maximum(channel_lp, 1e-5)
    clamped_gains = np.clip(raw_gains, 0.65, 1.75)
    levels = np.arange(256, dtype=np.float32)[:, None]
    lut = np.clip(levels * clamped_gains[None, :], 0.0, 255.0).round().astype(np.uint8)
    balanced = np.stack(
        [
            lut[rgb_uint8[:, :, 0], 0],
            lut[rgb_uint8[:, :, 1], 1],
            lut[rgb_uint8[:, :, 2], 2],
        ],
        axis=-1,
    )
    return balanced, True, round(cast_strength, 4)


def extract_garment_foreground_mask(
    rgb_uint8: np.ndarray,
    alpha_mask: np.ndarray | None = None,
) -> np.ndarray:
    """
    Step B.2 — Center-Weighted Garment Foreground Mask:
      - Uses alpha channel directly when a transparent studio SKU cutout is provided.
      - Otherwise samples outer border frame (`10%` top/bottom, `12%` left/right) in `CIELAB`
        and rejects background bedsheet/table/wall pixels inside the central `60% x 70%` garment ROI.
      - Falls back cleanly to central `50% x 56%` core when garment fills the full camera frame.
    """
    height, width = rgb_uint8.shape[:2]
    if alpha_mask is not None and alpha_mask.shape[:2] == (height, width):
        opaque = alpha_mask > 160
        transparent = alpha_mask < 64
        total = height * width
        if int(opaque.sum()) >= max(32, int(total * 0.06)) and int(transparent.sum()) >= int(
            total * 0.05
        ):
            return opaque

    lab_img = cv2.cvtColor(rgb_uint8.astype(np.float32) / 255.0, cv2.COLOR_RGB2Lab)

    border_mask = np.zeros((height, width), dtype=bool)
    by = max(1, int(round(height * 0.10)))
    bx = max(1, int(round(width * 0.12)))
    border_mask[:by, :] = True
    border_mask[height - by :, :] = True
    border_mask[:, :bx] = True
    border_mask[:, width - bx :] = True

    border_median_lab = np.median(lab_img[border_mask], axis=0)

    cy0, cy1 = int(round(height * 0.15)), max(int(round(height * 0.15)) + 1, int(round(height * 0.85)))
    cx0, cx1 = int(round(width * 0.20)), max(int(round(width * 0.20)) + 1, int(round(width * 0.80)))

    roi_lab = lab_img[cy0:cy1, cx0:cx1]
    d_l = 0.5 * (roi_lab[:, :, 0] - float(border_median_lab[0]))
    d_a = roi_lab[:, :, 1] - float(border_median_lab[1])
    d_b = roi_lab[:, :, 2] - float(border_median_lab[2])
    bg_dist = np.sqrt(d_l * d_l + d_a * d_a + d_b * d_b)

    roi_fg = bg_dist >= 8.0
    if int(roi_fg.sum()) >= max(32, int(roi_fg.size * 0.12)):
        full_mask = np.zeros((height, width), dtype=bool)
        full_mask[cy0:cy1, cx0:cx1] = roi_fg
        return full_mask

    # Closeup shot or garment laid over similar-colored backdrop -> use inner central garment core
    iy0, iy1 = int(round(height * 0.22)), max(int(round(height * 0.22)) + 1, int(round(height * 0.78)))
    ix0, ix1 = int(round(width * 0.25)), max(int(round(width * 0.25)) + 1, int(round(width * 0.75)))
    core_mask = np.zeros((height, width), dtype=bool)
    core_mask[iy0:iy1, ix0:ix1] = True
    return core_mask


def compute_foreground_median_cielab(
    rgb_uint8: np.ndarray,
    foreground_mask: np.ndarray | None = None,
) -> np.ndarray:
    """Compute robust median CIELAB `(L*, a*, b*)` (`L* in [0..100]`) over foreground garment pixels."""
    if foreground_mask is not None and int(foreground_mask.sum()) >= 8:
        selected_rgb = rgb_uint8[foreground_mask]
    else:
        selected_rgb = rgb_uint8.reshape(-1, 3)

    median_rgb = np.median(selected_rgb.reshape(-1, 3), axis=0).astype(np.float32) / 255.0
    lab_pixel = cv2.cvtColor(median_rgb.reshape(1, 1, 3), cv2.COLOR_RGB2Lab)[0, 0]
    return lab_pixel.astype(np.float64)


def _parse_hex_color_to_rgb(raw_hex: str) -> tuple[int, int, int] | None:
    match = _HEX_COLOR_RE.fullmatch((raw_hex or "").strip())
    if not match:
        return None
    token = match.group(1)
    if len(token) == 3:
        token = "".join(ch * 2 for ch in token)
    return (int(token[0:2], 16), int(token[2:4], 16), int(token[4:6], 16))


def resolve_reference_color_rgb(
    *,
    reference_color_rgb: Sequence[int] | None = None,
    reference_color_name: str | None = None,
    reference_color_hex: str | None = None,
) -> tuple[int, int, int] | None:
    """
    Resolve an ordered SKU reference color into canonical sRGB `(R, G, B)` from either:
      - explicit `[R, G, B]` tuple/list (`0..255`),
      - `#RRGGBB` / `#RGB` hex string, or
      - Vietnamese / English fashion color name (e.g. `'Kem Ngọc Trai'`, `'Cream'`, `'Trắng ngà'`,
        `'Đen'`, `'Đỏ rượu'`, `'Xanh navy'`, `'Be'`, `'Nâu'`).
    """
    if reference_color_rgb is not None and len(reference_color_rgb) == 3:
        try:
            r, g, b = (int(v) for v in reference_color_rgb)
            if 0 <= r <= 255 and 0 <= g <= 255 and 0 <= b <= 255:
                return (r, g, b)
        except (TypeError, ValueError):
            pass

    if reference_color_hex:
        parsed_hex = _parse_hex_color_to_rgb(reference_color_hex)
        if parsed_hex is not None:
            return parsed_hex

    if reference_color_name:
        cleaned = reference_color_name.strip()
        parsed_inline_hex = _parse_hex_color_to_rgb(cleaned)
        if parsed_inline_hex is not None:
            return parsed_inline_hex

        folded = normalize_vn_ocr_text(cleaned)
        if folded:
            for pattern, rgb in _FASHION_COLOR_PATTERNS:
                if pattern.search(folded):
                    return rgb

    return None


def compute_cielab_chroma_delta_e(lab_sample: np.ndarray, lab_reference: np.ndarray) -> float:
    """
    Step B.3 — Luminance-Damped `CIELAB Chroma Delta-E`:
      $$\\Delta E_{\\text{chroma}} = \\sqrt{(0.25\\,\\Delta L^* + L_{\\text{albedo}})^2 + (\\Delta a^*)^2 + (\\Delta b^*)^2}$$
      - Within normal indoor exposure shifts ($|\\Delta L^*| \\le 40$), $L_{\\text{albedo}} = 0$, reducing
        strictly to $\\sqrt{(0.25\\,\\Delta L^*)^2 + (\\Delta a^*)^2 + (\\Delta b^*)^2}$.
      - Across extreme dark-vs-light albedo reversals ($|\\Delta L^*| > 40$, e.g. Jet Black $L^* \\approx 10$
        vs Cream Blazer $L^* \\approx 90$), $L_{\\text{albedo}} = 0.65\\,(|\\Delta L^*| - 40)$ prevents
        achromatic black garments from matching ivory/cream SKUs.
    """
    delta_l = abs(float(lab_sample[0]) - float(lab_reference[0]))
    delta_a = float(lab_sample[1]) - float(lab_reference[1])
    delta_b = float(lab_sample[2]) - float(lab_reference[2])
    l_term = 0.25 * delta_l + max(0.0, 0.65 * (delta_l - 40.0))
    return round(float(math.sqrt(l_term * l_term + delta_a * delta_a + delta_b * delta_b)), 4)


def _estimate_jpeg_8x8_blockiness(gray_f32: np.ndarray) -> float:
    """Measure ratio of 8x8 DCT block-boundary gradient to interior pixel gradient."""
    height, width = gray_f32.shape[:2]
    if height < 24 or width < 24:
        return 1.0
    h_diffs = np.abs(gray_f32[:, 1:] - gray_f32[:, :-1])
    boundary_cols = np.arange(7, width - 1, 8)
    if boundary_cols.size == 0:
        return 1.0
    interior_mask = np.ones(width - 1, dtype=bool)
    interior_mask[boundary_cols] = False
    if not interior_mask.any():
        return 1.0
    boundary_mean = float(h_diffs[:, boundary_cols].mean())
    interior_mean = float(h_diffs[:, interior_mask].mean())
    return boundary_mean / max(interior_mean, 0.25)


def evaluate_localized_high_pass_seam_ela(
    rgb_uint8: np.ndarray,
    *,
    detected_mime: str = "image/jpeg",
    jpeg_quality: int = ELA_REENCODE_JPEG_QUALITY,
) -> tuple[float, DamageProofElaAdvisoryFlagLiteral]:
    """
    Step C — `CHK-13` (`BN-04`): `Localized High-Pass Seam ELA` (Social-App Recompression Safe, 100% HITL):
      1. Re-encode input RGB image into an in-memory JPEG buffer at `quality=90`.
      2. Compute absolute pixel residual `|orig - q90|` and apply a high-pass edge/seam residual filter
         `|diff - GaussianBlur(diff)|` to suppress smooth lighting gradients and uniform social recompression.
      3. Partition into `16x16` blocks, compute per-block RMS energy, and measure
         `localizedElaRatio = effective_p99_block_energy / max(median_block_energy, 1.0)` plus
         localized spike ratio over the 85th-percentile garment baseline (`p85`) and spatial compactness.
      4. Never auto-rejects customers: outputs strictly advisory HITL flags conforming to `@atelier/contracts`.
    """
    bgr = cv2.cvtColor(rgb_uint8, cv2.COLOR_RGB2BGR)
    ok, encoded_buf = cv2.imencode(
        ".jpg",
        bgr,
        [int(cv2.IMWRITE_JPEG_QUALITY), int(jpeg_quality)],
    )
    if not ok:
        return 1.0, "CLEAN_CONSISTENT_COMPRESSION"

    decoded_bgr = cv2.imdecode(encoded_buf, cv2.IMREAD_COLOR)
    if decoded_bgr is None:
        return 1.0, "CLEAN_CONSISTENT_COMPRESSION"

    reencoded_rgb = cv2.cvtColor(decoded_bgr, cv2.COLOR_BGR2RGB)

    diff = np.abs(rgb_uint8.astype(np.float32) - reencoded_rgb.astype(np.float32))
    low_pass = cv2.GaussianBlur(diff, (5, 5), 1.0)
    high_pass_residual = np.abs(diff - low_pass).mean(axis=2)

    height, width = high_pass_residual.shape
    bh = height // ELA_BLOCK_SIZE
    bw = width // ELA_BLOCK_SIZE
    if bh < 3 or bw < 3:
        mean_val = float(high_pass_residual.mean())
        return round(max(0.0, mean_val), 4), "CLEAN_CONSISTENT_COMPRESSION"

    cropped = high_pass_residual[: bh * ELA_BLOCK_SIZE, : bw * ELA_BLOCK_SIZE]
    blocks = np.sqrt(
        np.mean(
            cropped.reshape(bh, ELA_BLOCK_SIZE, bw, ELA_BLOCK_SIZE) ** 2,
            axis=(1, 3),
        )
    )
    sorted_flat = np.sort(blocks.ravel())

    median_energy = float(np.median(sorted_flat))
    p85_energy = float(np.percentile(sorted_flat, 85))
    p99_energy = float(np.percentile(sorted_flat, 99))
    top4_energy = (
        float(sorted_flat[-4:].mean())
        if sorted_flat.size >= 4
        else float(sorted_flat[-1])
    )

    # Combine p99 with 0.85 * top4 mean so compact spliced tear patches (< 1% of image area)
    # still register reliably while full-garment authentic texture stays flat against p85.
    effective_peak = max(p99_energy, 0.85 * top4_energy)
    localized_ela_ratio = round(effective_peak / max(median_energy, 1.0), 4)
    spike_over_p85 = effective_peak / max(p85_energy, 0.45)

    hot_threshold = max(1.85, p85_energy * 2.8)
    hot_coords = np.argwhere(blocks > hot_threshold)
    is_localized_cluster = False
    if hot_coords.shape[0] >= 2:
        ys = hot_coords[:, 0]
        xs = hot_coords[:, 1]
        bbox_area_fraction = float((ys.max() - ys.min() + 1) * (xs.max() - xs.min() + 1)) / float(
            bh * bw
        )
        hot_count_fraction = float(hot_coords.shape[0]) / float(bh * bw)
        is_localized_cluster = (
            bbox_area_fraction <= ELA_ANOMALY_MAX_HOT_SPAN_FRACTION
            or hot_count_fraction <= 0.12
        )

    if (
        localized_ela_ratio >= ELA_ANOMALY_MIN_RATIO
        and spike_over_p85 >= ELA_ANOMALY_MIN_P85_SPIKE
        and is_localized_cluster
    ):
        return localized_ela_ratio, "LOCALIZED_SEAM_ANOMALY_HITL_REVIEW"

    gray_f32 = cv2.cvtColor(rgb_uint8, cv2.COLOR_RGB2GRAY).astype(np.float32)
    blockiness = _estimate_jpeg_8x8_blockiness(gray_f32)
    is_social_recompressed = (
        detected_mime == "image/jpeg" and p85_energy <= 1.65
    ) or (p85_energy <= 1.15 and blockiness >= 1.12)

    if is_social_recompressed:
        return localized_ela_ratio, "SOCIAL_RECOMPRESSION_TOLERATED"
    return localized_ela_ratio, "CLEAN_CONSISTENT_COMPRESSION"


def _format_vnd_dot(amount_vnd: int) -> str:
    return f"{int(amount_vnd):,}".replace(",", ".") + "₫"


def _snap_to_retail_voucher_tier(max_allowed_vnd: int) -> int:
    eligible = [tier for tier in RETAIL_VOUCHER_TIERS_VND if tier <= max_allowed_vnd]
    if eligible:
        return eligible[-1]
    if max_allowed_vnd >= 10_000:
        return (max_allowed_vnd // 10_000) * 10_000
    return 0


def calculate_margin_guarded_hitl_resolutions(
    *,
    unit_price_vnd: int | None = None,
    moving_wac_vnd: int | None = None,
    two_way_return_ship_vnd: int = DEFAULT_TWO_WAY_RETURN_SHIP_VND,
    min_protected_margin_pct: float = DEFAULT_MIN_PROTECTED_MARGIN_PCT,
    sku_match_verdict: DamageProofSkuMatchVerdictLiteral,
    ela_advisory_flag: DamageProofElaAdvisoryFlagLiteral,
) -> tuple[list[dict[str, Any]], bool]:
    """
    Step D — `CHK-14`: Margin-Aware Two-Option HITL Resolution Calculator (`0%` Cost Leakage):
      - Uses `moving_wac_vnd` STRICTLY in transient local RAM to enforce `Margin Guard >= 15%`.
      - NEVER serializes `moving_wac_vnd`, COGS, or cost numbers in any returned key or rationale string.
      - Produces exact 2-option array conforming to `DamageProofResolutionOptionSchema` in `@atelier/contracts`:
          1. `KEEP_ITEM_VOUCHER`
          2. `EXCHANGE_1_TO_1_QUARANTINE`
    """
    safe_ship_vnd = max(0, int(two_way_return_ship_vnd))
    safe_min_margin_pct = max(0.0, min(95.0, float(min_protected_margin_pct)))

    has_forensic_warning = (
        sku_match_verdict == "COLOR_OR_GARMENT_MISMATCH"
        or ela_advisory_flag == "LOCALIZED_SEAM_ANOMALY_HITL_REVIEW"
    )
    hitl_verify_note_vi = (
        " Lưu ý HITL: Hệ thống phát hiện dấu hiệu cần đối chiếu thêm — CSKH vui lòng đề nghị khách "
        "quay video ngắn trực tiếp sản phẩm kèm tem mác trước khi phê duyệt."
        if has_forensic_warning
        else ""
    )

    if unit_price_vnd is not None and unit_price_vnd > 0:
        desired_voucher_vnd = min(
            200_000,
            max(safe_ship_vnd, int(round((unit_price_vnd * 0.12) / 10_000.0)) * 10_000),
        )
    else:
        desired_voucher_vnd = min(max(30_000, safe_ship_vnd), 50_000)

    margin_guard_passed = True
    voucher_amount_vnd = _snap_to_retail_voucher_tier(desired_voucher_vnd)

    if (
        unit_price_vnd is not None
        and unit_price_vnd > 0
        and moving_wac_vnd is not None
        and moving_wac_vnd >= 0
    ):
        required_margin_vnd = int(math.ceil(unit_price_vnd * (safe_min_margin_pct / 100.0)))
        # Transient RAM-only headroom calculation (never logged or returned!)
        headroom_vnd = int(unit_price_vnd) - int(moving_wac_vnd) - required_margin_vnd
        if headroom_vnd >= RETAIL_VOUCHER_TIERS_VND[0]:
            capped_target = min(desired_voucher_vnd, headroom_vnd)
            voucher_amount_vnd = _snap_to_retail_voucher_tier(capped_target)
            margin_guard_passed = True
        else:
            # Thin-margin SKU (< 15% post-voucher headroom): block price-eroding discount voucher
            voucher_amount_vnd = 0
            margin_guard_passed = False

    keep_voucher_optimal = bool(
        margin_guard_passed and voucher_amount_vnd >= 30_000 and not has_forensic_warning
    )
    exchange_optimal = not keep_voucher_optimal

    if margin_guard_passed and voucher_amount_vnd > 0:
        voucher_label_vi = (
            f"Tặng Voucher {_format_vnd_dot(voucher_amount_vnd)} giữ sản phẩm thiện chí "
            f"(Tiết kiệm phí ship hoàn 2 chiều)"
        )
        voucher_rationale_vi = (
            f"Tiết kiệm chi phí logistics thu hồi 2 chiều ước tính {_format_vnd_dot(safe_ship_vnd)} "
            f"cho lỗi nhẹ có thể khắc phục và đảm bảo chốt chặn bảo vệ biên lãi chuẩn >= {safe_min_margin_pct:.0f}%."
            f"{hitl_verify_note_vi}"
        )
    else:
        voucher_label_vi = (
            "Không khuyến nghị cấp Voucher giảm trực tiếp (Ưu tiên đổi mới 1-1 bảo vệ biên lãi)"
        )
        voucher_rationale_vi = (
            f"Chốt chặn Margin Guard >= {safe_min_margin_pct:.0f}% giới hạn cấp Voucher tiền mặt trên mã SKU này; "
            f"khuyến nghị chuyển sang hỗ trợ đổi mới 1-1 miễn phí vận chuyển."
            f"{hitl_verify_note_vi}"
        )

    exchange_label_vi = "Thu hồi đổi mới 1-1 & nhập kho cách ly hàng lỗi QUARANTINE"
    exchange_rationale_vi = (
        f"Áp dụng khi sản phẩm gặp lỗi kỹ thuật/rách bẩn rõ rệt để giữ trọn trải nghiệm khách hàng; "
        f"đơn vị thu hồi (phí vận chuyển 2 chiều ước tính {_format_vnd_dot(safe_ship_vnd)}) được hạch toán "
        f"cách ly vào sổ kho QUARANTINE để QC kiểm định nhà xưởng."
        f"{hitl_verify_note_vi}"
    )

    options: list[dict[str, Any]] = [
        {
            "optionCode": "KEEP_ITEM_VOUCHER",
            "labelVi": voucher_label_vi[:200],
            "rationaleVi": voucher_rationale_vi[:600],
            "voucherAmountVnd": int(voucher_amount_vnd),
            "estimatedTwoWayShippingVnd": safe_ship_vnd,
            "quarantineDisposition": False,
            "isMarginOptimal": keep_voucher_optimal,
            "hitlApprovalRequired": True,
        },
        {
            "optionCode": "EXCHANGE_1_TO_1_QUARANTINE",
            "labelVi": exchange_label_vi[:200],
            "rationaleVi": exchange_rationale_vi[:600],
            "voucherAmountVnd": None,
            "estimatedTwoWayShippingVnd": safe_ship_vnd,
            "quarantineDisposition": True,
            "isMarginOptimal": exchange_optimal,
            "hitlApprovalRequired": True,
        },
    ]

    return options, margin_guard_passed


def _build_damage_proof_summary_vi(
    *,
    matched_sku_code: str | None,
    sku_match_verdict: DamageProofSkuMatchVerdictLiteral,
    cielab_chroma_delta_e: float | None,
    ela_advisory_flag: DamageProofElaAdvisoryFlagLiteral,
    localized_ela_ratio: float,
    white_balance_normalized: bool,
) -> str:
    sku_label = f"SKU {matched_sku_code}" if matched_sku_code else "SKU đơn hàng"
    wb_note = "đã cân bằng trắng Shades-of-Gray (p=6)" if white_balance_normalized else "ánh sáng trung tính"

    if sku_match_verdict == "MATCHED_PURCHASED_SKU":
        color_part = (
            f"Màu trang phục ({wb_note}) khớp trực tiếp với {sku_label} "
            f"(CIELAB Chroma ΔE = {cielab_chroma_delta_e:.2f})."
        )
    elif sku_match_verdict == "ILLUMINATION_SHIFT_TOLERATED":
        color_part = (
            f"Màu trang phục sau khi khử ám màu nguồn sáng ({wb_note}) tương thích với {sku_label} "
            f"(CIELAB Chroma ΔE = {cielab_chroma_delta_e:.2f} <= {SKU_CHROMA_DELTA_E_MATCH_THRESHOLD:.0f})."
        )
    elif sku_match_verdict == "COLOR_OR_GARMENT_MISMATCH":
        color_part = (
            f"Cảnh báo HITL: Sắc độ trang phục lệch đáng kể so với {sku_label} "
            f"(CIELAB Chroma ΔE = {cielab_chroma_delta_e:.2f} > {SKU_CHROMA_DELTA_E_MATCH_THRESHOLD:.0f}); "
            f"nhân viên CSKH cần đối chiếu lại mẫu/tem mác."
        )
    else:
        color_part = f"Chưa có ảnh hoặc mã màu tham chiếu chuẩn cho {sku_label}."

    if ela_advisory_flag == "LOCALIZED_SEAM_ANOMALY_HITL_REVIEW":
        ela_part = (
            f"Kiểm định ELA cục bộ phát hiện vùng biên tần số cao bất thường "
            f"(tỷ số ELA = {localized_ela_ratio:.2f}) — chỉ gắn cờ tham mưu HITL để CSKH xin thêm video thực tế, "
            f"tuyệt đối không tự động từ chối khách."
        )
    elif ela_advisory_flag == "SOCIAL_RECOMPRESSION_TOLERATED":
        ela_part = (
            f"Cấu trúc nén ảnh đồng nhất qua ứng dụng nhắn tin/sàn TMĐT "
            f"(tỷ số ELA = {localized_ela_ratio:.2f}, không phát hiện cắt dán cục bộ)."
        )
    else:
        ela_part = (
            f"Cấu trúc nén ảnh nguyên bản đồng nhất (tỷ số ELA = {localized_ela_ratio:.2f}, "
            f"không phát hiện bất thường)."
        )

    return f"{color_part} {ela_part}"[:1000]


def analyze_damage_proof_image(
    raw_bytes: bytes,
    *,
    sku_code: str | None = None,
    order_code: str | None = None,
    reference_sku_image_bytes: bytes | None = None,
    reference_color_rgb: Sequence[int] | None = None,
    reference_color_name: str | None = None,
    reference_color_hex: str | None = None,
    unit_price_vnd: int | None = None,
    moving_wac_vnd: int | None = None,
    two_way_return_ship_vnd: int = DEFAULT_TWO_WAY_RETURN_SHIP_VND,
    min_protected_margin_pct: float = DEFAULT_MIN_PROTECTED_MARGIN_PCT,
) -> dict[str, Any]:
    """
    Full 100% CPU Fashion `DAMAGE_PROOF` Visual Forensics Pipeline (`0 MB GPU VRAM`, `< 350 ms`):
      - Step A: Magic-bytes, size/pixel caps, EXIF transpose & strip, 64-bit `phashHex`.
      - Step B (`CHK-12`): Shades-of-Gray (`p=6`) color constancy + foreground garment mask + `CIELAB Chroma Delta-E`.
      - Step C (`CHK-13`): Social-app-safe `Localized High-Pass Seam ELA` (100% HITL advisory).
      - Step D (`CHK-14`): Margin-guarded 2-option HITL resolution engine with 0% Layer-5 cost leakage.
    """
    del order_code  # Reserved for caller tracing; never needed in forensic pixel math
    started_mono = time.perf_counter()

    decoded = validate_and_decode_damage_proof_image(raw_bytes)
    rgb_work: np.ndarray = decoded["rgb_work"]
    alpha_work: np.ndarray | None = decoded["alpha_work"]
    rgb_ela: np.ndarray = decoded["rgb_ela"]

    # Step B: Shades-of-Gray (p=6) + Foreground Garment Mask + CIELAB Chroma Delta-E
    # Use <= 256 px color-sampling copy for foreground mask & median CIELAB (< 8 ms CPU speed)
    rgb_color_sample = _downscale_max_side(rgb_work, 256)
    alpha_color_sample = (
        _downscale_max_side(alpha_work, 256) if alpha_work is not None else None
    )
    wb_rgb, wb_applied, cast_strength = apply_shades_of_gray_white_balance(
        rgb_color_sample,
        power=SHADES_OF_GRAY_POWER,
    )
    fg_mask = extract_garment_foreground_mask(wb_rgb, alpha_mask=alpha_color_sample)
    sample_lab = compute_foreground_median_cielab(wb_rgb, fg_mask)

    reference_lab: np.ndarray | None = None
    if reference_sku_image_bytes:
        try:
            ref_decoded = validate_and_decode_damage_proof_image(
                reference_sku_image_bytes,
                compute_ela_and_exif=False,
            )
            ref_sample_rgb = _downscale_max_side(ref_decoded["rgb_work"], 256)
            ref_sample_alpha = (
                _downscale_max_side(ref_decoded["alpha_work"], 256)
                if ref_decoded["alpha_work"] is not None
                else None
            )
            ref_wb_rgb, _, _ = apply_shades_of_gray_white_balance(
                ref_sample_rgb,
                power=SHADES_OF_GRAY_POWER,
            )
            ref_fg_mask = extract_garment_foreground_mask(
                ref_wb_rgb,
                alpha_mask=ref_sample_alpha,
            )
            reference_lab = compute_foreground_median_cielab(ref_wb_rgb, ref_fg_mask)
        except Exception as exc:
            logger.warning(
                "Optional reference SKU image failed decoding (%s); falling back to color metadata.",
                exc.__class__.__name__,
            )

    if reference_lab is None:
        resolved_rgb = resolve_reference_color_rgb(
            reference_color_rgb=reference_color_rgb,
            reference_color_name=reference_color_name,
            reference_color_hex=reference_color_hex,
        )
        if resolved_rgb is not None:
            ref_pixel = np.array([[resolved_rgb]], dtype=np.uint8)
            reference_lab = compute_foreground_median_cielab(ref_pixel)

    cleaned_sku_code = (sku_code or "").strip()[:64] or None
    cielab_delta_e: float | None
    sku_match_verdict: DamageProofSkuMatchVerdictLiteral

    if reference_lab is None:
        cielab_delta_e = None
        sku_match_verdict = "REFERENCE_IMAGE_UNAVAILABLE"
    else:
        cielab_delta_e = compute_cielab_chroma_delta_e(sample_lab, reference_lab)
        if cielab_delta_e <= SKU_CHROMA_DELTA_E_MATCH_THRESHOLD:
            if (
                wb_applied and cast_strength >= ILLUMINANT_CAST_NOTICEABLE_THRESHOLD
            ) or cielab_delta_e > SKU_CHROMA_DELTA_E_DIRECT_THRESHOLD:
                sku_match_verdict = "ILLUMINATION_SHIFT_TOLERATED"
            else:
                sku_match_verdict = "MATCHED_PURCHASED_SKU"
        else:
            sku_match_verdict = "COLOR_OR_GARMENT_MISMATCH"

    # Step C: Localized High-Pass Seam ELA (Social-App Recompression Safe, 100% HITL)
    localized_ela_ratio, ela_advisory_flag = evaluate_localized_high_pass_seam_ela(
        rgb_ela,
        detected_mime=decoded["mime_type"],
        jpeg_quality=ELA_REENCODE_JPEG_QUALITY,
    )

    # Step D: Margin-Guarded Two-Option HITL Resolution Calculator (0% WAC/COGS leakage)
    resolutions, margin_guard_passed = calculate_margin_guarded_hitl_resolutions(
        unit_price_vnd=unit_price_vnd,
        moving_wac_vnd=moving_wac_vnd,
        two_way_return_ship_vnd=two_way_return_ship_vnd,
        min_protected_margin_pct=min_protected_margin_pct,
        sku_match_verdict=sku_match_verdict,
        ela_advisory_flag=ela_advisory_flag,
    )

    latency_ms = round((time.perf_counter() - started_mono) * 1000.0, 2)
    analyzed_at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    summary_vi = _build_damage_proof_summary_vi(
        matched_sku_code=cleaned_sku_code,
        sku_match_verdict=sku_match_verdict,
        cielab_chroma_delta_e=cielab_delta_e,
        ela_advisory_flag=ela_advisory_flag,
        localized_ela_ratio=localized_ela_ratio,
        white_balance_normalized=wb_applied,
    )

    return {
        "whiteBalanceNormalized": wb_applied,
        "matchedSkuCode": cleaned_sku_code,
        "cielabChromaDeltaE": cielab_delta_e,
        "skuMatchVerdict": sku_match_verdict,
        "localizedElaRatio": localized_ela_ratio,
        "elaAdvisoryFlag": ela_advisory_flag,
        "recommendedResolutionOptions": resolutions,
        "hitlOnlyNoAutoReject": True,
        "summaryVi": summary_vi,
        "processingLatencyMs": latency_ms,
        "analyzedAt": analyzed_at,
        "phashHex": decoded["phash_hex"],
        "marginGuardPassed": margin_guard_passed,
        "exifSuspicious": decoded["exif_suspicious"],
        "exifFlags": decoded["exif_flags"],
        "mimeType": decoded["mime_type"],
        "byteSize": decoded["byte_size"],
    }
