"""
Local Ollama Multimodal Vision Inspector (`qwen3.5:4b`) with 100% Zero-Torch & Zero-PII Guarantees.
==================================================================================================
- Strictly loopback-only (`127.0.0.1`, `localhost`, `::1`, `host.docker.internal`): never sends
  customer images to any external/internet host.
- 100% in-RAM processing via `MagicBytesAndPillowSanitizer` + `io.BytesIO` (0 disk / 0 MinIO writes).
- Smart 4 GB VRAM handoff for RTX 3050 Ti:
  * `PORTRAIT_PREFLIGHT` & `GARMENT_ANALYZE`: `keep_alive = 0` (`vramReleased = True`) so Ollama
    immediately unloads ~3.3 GB VRAM before CatVTON synthesis starts.
  * `RESULT_STYLIST`: `keep_alive = "30s"` (`vramReleased = False`) for snappy follow-up reviews.
- Fast deterministic OpenCV heuristic fallback (`< 15 ms`, `aiProvider = "heuristic_fallback"`)
  whenever Ollama is offline, non-loopback blocked, times out, or returns malformed JSON.
- Matches 100% of `@atelier/contracts` `TryOnVisionInspectResponseSchema`.
"""

from __future__ import annotations

import asyncio
import base64
import io
import json
import logging
import re
import time
from typing import Any, Literal
from urllib.parse import urlparse

import cv2
import httpx
import numpy as np
from PIL import Image

from app.config import Settings, get_settings
from app.security.vton_security_shield import MagicBytesAndPillowSanitizer

logger = logging.getLogger("atelier.ai_tryon.ollama_vision_inspector")

TryOnVisionTask = Literal["PORTRAIT_PREFLIGHT", "GARMENT_ANALYZE", "RESULT_STYLIST"]
TryOnVisionQualityStatus = Literal["OPTIMAL", "ADJUST_RECOMMENDED", "WARNING"]
TryOnGarmentCategory = Literal["UPPER", "LOWER", "OVERALL", "NONE"]
TryOnGarmentSlot = Literal["upper", "lower", "onePiece", "outerwear"]
TryOnSleeveStyle = Literal["sleeveless", "short_sleeve", "long_sleeve"]

ALLOWED_LOCAL_OLLAMA_HOSTS: frozenset[str] = frozenset(
    {"127.0.0.1", "localhost", "::1", "host.docker.internal"}
)
HEURISTIC_FALLBACK_MODEL = "tryvibe-vision-heuristic-v1"

_THINK_TAG_RE = re.compile(r"<think>.*?</think>", re.IGNORECASE | re.DOTALL)
_CODE_FENCE_RE = re.compile(r"^```(?:json)?\s*|\s*```$", re.IGNORECASE)

_VALID_QUALITY_STATUSES: frozenset[str] = frozenset(
    {"OPTIMAL", "ADJUST_RECOMMENDED", "WARNING"}
)
_VALID_SLOTS: frozenset[str] = frozenset({"upper", "lower", "onePiece", "outerwear"})
_VALID_CATEGORIES: frozenset[str] = frozenset({"UPPER", "LOWER", "OVERALL", "NONE"})
_VALID_SLEEVE_STYLES: frozenset[str] = frozenset(
    {"sleeveless", "short_sleeve", "long_sleeve"}
)

_SLOT_TO_CATEGORY: dict[TryOnGarmentSlot, TryOnGarmentCategory] = {
    "upper": "UPPER",
    "outerwear": "UPPER",
    "lower": "LOWER",
    "onePiece": "OVERALL",
}

_SLOT_DEFAULT_LABEL_VI: dict[TryOnGarmentSlot, str] = {
    "upper": "Áo nam thân trên",
    "outerwear": "Áo khoác nam",
    "lower": "Quần nam",
    "onePiece": "Bộ trang phục nam",
}


def _normalize_vision_slot(raw_val: Any) -> TryOnGarmentSlot | None:
    if not isinstance(raw_val, str):
        return None
    cleaned = raw_val.strip()
    if cleaned in _VALID_SLOTS:
        return cleaned  # type: ignore[return-value]
    low = cleaned.lower().replace("-", "_").replace(" ", "_")
    if low in ("upper", "top", "tops", "shirt", "blouse", "inner", "tee", "tshirt"):
        return "upper"
    if low in ("lower", "bottom", "bottoms", "pants", "trousers", "skirt", "jeans", "culottes"):
        return "lower"
    if low in ("onepiece", "one_piece", "overall", "dress", "ao_dai", "jumpsuit", "full"):
        return "onePiece"
    if low in ("outerwear", "jacket", "coat", "blazer", "cardigan", "trench", "vest"):
        return "outerwear"
    return None


def validate_local_ollama_base_url(raw_url: str) -> str | None:
    """
    Validate that `raw_url` strictly targets an allowed local/loopback Ollama host.
    Returns normalized origin+base path without trailing slash, or `None` if disallowed.
    """
    cleaned = (raw_url or "").strip().rstrip("/")
    if not cleaned:
        return None
    try:
        parsed = urlparse(cleaned)
    except Exception:
        return None
    scheme = (parsed.scheme or "").lower()
    if scheme not in ("http", "https"):
        return None
    if parsed.username is not None or parsed.password is not None:
        return None
    host = (parsed.hostname or "").strip().lower().rstrip(".")
    if host not in ALLOWED_LOCAL_OLLAMA_HOSTS:
        return None
    try:
        _ = parsed.port
    except ValueError:
        return None
    return cleaned


def strip_think_and_parse_json(raw_text: str) -> dict[str, Any] | None:
    """Strip `<think>...</think>` blocks and markdown fences, then parse a JSON object."""
    cleaned = _THINK_TAG_RE.sub("", raw_text or "").strip()
    if not cleaned:
        return None
    cleaned = _CODE_FENCE_RE.sub("", cleaned).strip()
    try:
        parsed = json.loads(cleaned)
        if isinstance(parsed, dict):
            return parsed
    except json.JSONDecodeError:
        pass

    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start != -1 and end > start:
        try:
            parsed = json.loads(cleaned[start : end + 1])
            if isinstance(parsed, dict):
                return parsed
        except json.JSONDecodeError:
            return None
    return None


def _clamp_score(value: Any, default: float = 75.0) -> int:
    try:
        num = float(value)
    except (TypeError, ValueError):
        num = default
    if not np.isfinite(num):
        num = default
    return int(round(max(0.0, min(100.0, num))))


def _clean_text_vi(value: Any, fallback: str, max_len: int = 240) -> str:
    if isinstance(value, str):
        cleaned = re.sub(r"\s+", " ", value).strip()
        if cleaned:
            return cleaned[:max_len]
    return fallback


def _clean_text_list_vi(
    value: Any,
    *,
    fallback: list[str],
    max_items: int,
    max_item_len: int = 160,
) -> list[str]:
    out: list[str] = []
    if isinstance(value, list):
        for item in value:
            if isinstance(item, str):
                cleaned = re.sub(r"\s+", " ", item).strip()
                if cleaned and cleaned not in out:
                    out.append(cleaned[:max_item_len])
                    if len(out) >= max_items:
                        break
    if not out:
        return [s[:max_item_len] for s in fallback[:max_items]]
    return out[:max_items]


def _classify_dominant_color_vi(rgb_tuple: tuple[float, float, float]) -> str:
    """Map dominant RGB values to a refined Vietnamese fashion color descriptor."""
    r, g, b = rgb_tuple
    arr = np.uint8([[[int(np.clip(b, 0, 255)), int(np.clip(g, 0, 255)), int(np.clip(r, 0, 255))]]])
    hsv = cv2.cvtColor(arr, cv2.COLOR_BGR2HSV)[0, 0]
    h = int(hsv[0])  # 0..179
    s = int(hsv[1])  # 0..255
    v = int(hsv[2])  # 0..255

    if v < 46:
        return "Đen huyền"
    if s < 26:
        if v >= 228:
            return "Trắng tinh khôi"
        if v >= 190:
            return "Kem ngà"
        if v >= 115:
            return "Xám khói"
        return "Xám than"

    if h <= 8 or h >= 170:
        if v < 120:
            return "Đỏ rượu vang"
        if s < 110 and v > 185:
            return "Hồng phấn"
        return "Đỏ trầm"
    if 9 <= h <= 22:
        if v < 125:
            return "Nâu cacao"
        if s < 95 and v >= 185:
            return "Be ấm"
        return "Cam đất"
    if 23 <= h <= 34:
        if s < 85 and v >= 180:
            return "Champagne kem"
        return "Vàng đồng"
    if 35 <= h <= 82:
        if v < 115:
            return "Xanh rêu trầm"
        return "Xanh ô liu dịu"
    if 83 <= h <= 130:
        if v < 110:
            return "Xanh navy"
        return "Xanh dương dịu"
    if 131 <= h <= 169:
        if v > 175 and s < 100:
            return "Tím khói nhẹ"
        return "Tím mận trầm"
    return "Trung tính thanh lịch"


def _compute_local_cv_metrics(rgb: np.ndarray) -> dict[str, Any]:
    """
    Fast deterministic OpenCV image diagnostics (`< 15 ms` on CPU, 0 torch).
    Shared as both prompt anchors for `qwen3.5:4b` and deterministic `heuristic_fallback`.
    """
    h, w = rgb.shape[:2]
    aspect_ratio = round(float(h) / float(max(1, w)), 3)

    # Downsample to <= 256px longest edge for sub-10ms statistics
    scale = min(1.0, 256.0 / float(max(h, w, 1)))
    sw = max(32, int(round(w * scale)))
    sh = max(32, int(round(h * scale)))
    small = cv2.resize(rgb, (sw, sh), interpolation=cv2.INTER_AREA)

    gray = cv2.cvtColor(small, cv2.COLOR_RGB2GRAY).astype(np.float32)
    mean_luma = float(np.mean(gray))
    std_luma = float(np.std(gray))
    highlight_clip_ratio = float(np.mean(gray >= 245.0))
    dark_shadow_ratio = float(np.mean(gray <= 35.0))
    sharpness_var = float(cv2.Laplacian(gray.astype(np.uint8), cv2.CV_64F).var())

    # Outer 8% border uniformity (studio/clean background vs busy room)
    bw = max(2, int(round(sw * 0.08)))
    bh = max(2, int(round(sh * 0.08)))
    border_pixels = np.concatenate(
        [
            small[:bh, :, :].reshape(-1, 3),
            small[-bh:, :, :].reshape(-1, 3),
            small[bh:-bh, :bw, :].reshape(-1, 3),
            small[bh:-bh, -bw:, :].reshape(-1, 3),
        ],
        axis=0,
    ).astype(np.float32)
    border_std = float(np.mean(np.std(border_pixels, axis=0)))
    border_uniformity = float(np.clip(1.0 - (border_std / 65.0), 0.0, 1.0))
    border_mean_luma = float(
        np.mean(
            0.299 * border_pixels[:, 0]
            + 0.587 * border_pixels[:, 1]
            + 0.114 * border_pixels[:, 2]
        )
    )
    center_gray = gray[int(sh * 0.20) : int(sh * 0.75), int(sw * 0.25) : int(sw * 0.75)]
    center_mean_luma = float(np.mean(center_gray)) if center_gray.size else mean_luma

    # Foreground mask relative to border median in LAB space
    small_lab = cv2.cvtColor(small, cv2.COLOR_RGB2LAB).astype(np.float32)
    border_lab = np.concatenate(
        [
            small_lab[:bh, :, :].reshape(-1, 3),
            small_lab[-bh:, :, :].reshape(-1, 3),
            small_lab[bh:-bh, :bw, :].reshape(-1, 3),
            small_lab[bh:-bh, -bw:, :].reshape(-1, 3),
        ],
        axis=0,
    )
    bg_ref_lab = np.median(border_lab, axis=0)
    fg_dist = np.linalg.norm(small_lab - bg_ref_lab[None, None, :], axis=2)
    fg_mask = fg_dist > 14.0

    # Upper skin ratio (YCrCb skin range in upper-mid region y: 12%..58%, x: 18%..82%)
    ycrcb = cv2.cvtColor(small, cv2.COLOR_RGB2YCrCb)
    y_u0, y_u1 = int(sh * 0.12), int(sh * 0.58)
    x_u0, x_u1 = int(sw * 0.18), int(sw * 0.82)
    upper_roi = ycrcb[y_u0:y_u1, x_u0:x_u1]
    skin_mask = (
        (upper_roi[:, :, 0] > 60)
        & (upper_roi[:, :, 1] >= 133)
        & (upper_roi[:, :, 1] <= 173)
        & (upper_roi[:, :, 2] >= 77)
        & (upper_roi[:, :, 2] <= 127)
    )
    upper_skin_ratio = float(np.mean(skin_mask)) if skin_mask.size else 0.0

    # Dedicated torso skin ratio (y: 28%..62%, x: 24%..76%) & head skin ratio (y: 4%..24%, x: 28%..72%)
    torso_skin_roi = ycrcb[int(sh * 0.28) : int(sh * 0.62), int(sw * 0.24) : int(sw * 0.76)]
    torso_skin_mask = (
        (torso_skin_roi[:, :, 0] > 60)
        & (torso_skin_roi[:, :, 1] >= 133)
        & (torso_skin_roi[:, :, 1] <= 173)
        & (torso_skin_roi[:, :, 2] >= 77)
        & (torso_skin_roi[:, :, 2] <= 127)
    )
    torso_skin_ratio = float(np.mean(torso_skin_mask)) if torso_skin_mask.size else 0.0

    head_skin_roi = ycrcb[int(sh * 0.04) : int(sh * 0.24), int(sw * 0.28) : int(sw * 0.72)]
    head_skin_mask = (
        (head_skin_roi[:, :, 0] > 60)
        & (head_skin_roi[:, :, 1] >= 133)
        & (head_skin_roi[:, :, 1] <= 173)
        & (head_skin_roi[:, :, 2] >= 77)
        & (head_skin_roi[:, :, 2] <= 127)
    )
    head_skin_ratio = float(np.mean(head_skin_mask)) if head_skin_mask.size else 0.0

    # Lower body foreground ratio (y: 78%..98%, x: 20%..80%)
    lower_roi = fg_mask[int(sh * 0.78) : int(sh * 0.98), int(sw * 0.20) : int(sw * 0.80)]
    lower_body_fg_ratio = float(np.mean(lower_roi)) if lower_roi.size else 0.0

    # Foreground bounding box & torso coverage metrics
    ys, xs = np.where(fg_mask)
    if ys.size >= 24:
        fg_y0 = float(ys.min()) / float(sh)
        fg_y1 = float(ys.max()) / float(sh)
        fg_x0 = float(xs.min()) / float(sw)
        fg_x1 = float(xs.max()) / float(sw)
        fg_height_ratio = max(0.0, fg_y1 - fg_y0)
        fg_width_ratio = max(0.0, fg_x1 - fg_x0)
        fg_pixels = small[fg_mask]
    else:
        fg_y0, fg_y1 = 0.15, 0.85
        fg_x0, fg_x1 = 0.20, 0.80
        fg_height_ratio = 0.70
        fg_width_ratio = 0.60
        fg_pixels = small[int(sh * 0.25) : int(sh * 0.75), int(sw * 0.25) : int(sw * 0.75)].reshape(-1, 3)

    # Upper vs lower sleeve/limb spread (helps infer sleeveless / short_sleeve / long_sleeve)
    torso_band = fg_mask[int(sh * 0.28) : int(sh * 0.62), :]
    side_arm_band = np.concatenate(
        [
            fg_mask[int(sh * 0.30) : int(sh * 0.62), int(sw * 0.06) : int(sw * 0.26)],
            fg_mask[int(sh * 0.30) : int(sh * 0.62), int(sw * 0.74) : int(sw * 0.94)],
        ],
        axis=1,
    )
    lower_arm_band = np.concatenate(
        [
            fg_mask[int(sh * 0.48) : int(sh * 0.70), int(sw * 0.06) : int(sw * 0.26)],
            fg_mask[int(sh * 0.48) : int(sh * 0.70), int(sw * 0.74) : int(sw * 0.94)],
        ],
        axis=1,
    )
    torso_fg_ratio = float(np.mean(torso_band)) if torso_band.size else 0.0
    side_arm_fg_ratio = float(np.mean(side_arm_band)) if side_arm_band.size else 0.0
    lower_arm_fg_ratio = float(np.mean(lower_arm_band)) if lower_arm_band.size else 0.0

    # Dominant foreground color
    dom_med = np.median(fg_pixels, axis=0) if fg_pixels.size else np.array([180.0, 170.0, 158.0])
    dominant_rgb = (float(dom_med[0]), float(dom_med[1]), float(dom_med[2]))
    dominant_color_vi = _classify_dominant_color_vi(dominant_rgb)

    # Dark/bulky upper torso indicator (possible heavy outerwear)
    torso_luma = gray[int(sh * 0.30) : int(sh * 0.62), int(sw * 0.22) : int(sw * 0.78)]
    torso_dark_ratio = float(np.mean(torso_luma < 65.0)) if torso_luma.size else 0.0

    # Upper vs lower garment region foreground & LAB color contrast (multi-layer outfit cue)
    upper_band_y0, upper_band_y1 = int(sh * 0.18), int(sh * 0.54)
    lower_band_y0, lower_band_y1 = int(sh * 0.54), int(sh * 0.92)
    band_x0, band_x1 = int(sw * 0.18), int(sw * 0.82)
    upper_g_mask = fg_mask[upper_band_y0:upper_band_y1, band_x0:band_x1]
    lower_g_mask = fg_mask[lower_band_y0:lower_band_y1, band_x0:band_x1]
    upper_garment_fg_ratio = float(np.mean(upper_g_mask)) if upper_g_mask.size else 0.0
    lower_garment_fg_ratio = float(np.mean(lower_g_mask)) if lower_g_mask.size else 0.0

    upper_crop_rgb = small[upper_band_y0:upper_band_y1, band_x0:band_x1]
    lower_crop_rgb = small[lower_band_y0:lower_band_y1, band_x0:band_x1]
    upper_crop_lab = small_lab[upper_band_y0:upper_band_y1, band_x0:band_x1]
    lower_crop_lab = small_lab[lower_band_y0:lower_band_y1, band_x0:band_x1]

    if int(np.count_nonzero(upper_g_mask)) >= 16:
        u_med_rgb = np.median(upper_crop_rgb[upper_g_mask], axis=0)
        u_med_lab = np.median(upper_crop_lab[upper_g_mask], axis=0)
        upper_color_vi = _classify_dominant_color_vi(
            (float(u_med_rgb[0]), float(u_med_rgb[1]), float(u_med_rgb[2]))
        )
    else:
        u_med_lab = None
        upper_color_vi = dominant_color_vi

    if int(np.count_nonzero(lower_g_mask)) >= 16:
        l_med_rgb = np.median(lower_crop_rgb[lower_g_mask], axis=0)
        l_med_lab = np.median(lower_crop_lab[lower_g_mask], axis=0)
        lower_color_vi = _classify_dominant_color_vi(
            (float(l_med_rgb[0]), float(l_med_rgb[1]), float(l_med_rgb[2]))
        )
    else:
        l_med_lab = None
        lower_color_vi = dominant_color_vi

    upper_lower_lab_dist = (
        float(np.linalg.norm(u_med_lab - l_med_lab))
        if (u_med_lab is not None and l_med_lab is not None)
        else 0.0
    )

    return {
        "width": int(w),
        "height": int(h),
        "aspect_ratio": aspect_ratio,
        "mean_luma": round(mean_luma, 1),
        "std_luma": round(std_luma, 1),
        "border_mean_luma": round(border_mean_luma, 1),
        "center_mean_luma": round(center_mean_luma, 1),
        "highlight_clip_ratio": round(highlight_clip_ratio, 4),
        "dark_shadow_ratio": round(dark_shadow_ratio, 4),
        "sharpness_var": round(sharpness_var, 1),
        "border_uniformity": round(border_uniformity, 3),
        "upper_skin_ratio": round(upper_skin_ratio, 4),
        "torso_skin_ratio": round(torso_skin_ratio, 4),
        "head_skin_ratio": round(head_skin_ratio, 4),
        "lower_body_fg_ratio": round(lower_body_fg_ratio, 4),
        "fg_height_ratio": round(fg_height_ratio, 3),
        "fg_width_ratio": round(fg_width_ratio, 3),
        "torso_fg_ratio": round(torso_fg_ratio, 3),
        "side_arm_fg_ratio": round(side_arm_fg_ratio, 3),
        "lower_arm_fg_ratio": round(lower_arm_fg_ratio, 3),
        "torso_dark_ratio": round(torso_dark_ratio, 3),
        "upper_garment_fg_ratio": round(upper_garment_fg_ratio, 4),
        "lower_garment_fg_ratio": round(lower_garment_fg_ratio, 4),
        "upper_lower_lab_dist": round(upper_lower_lab_dist, 2),
        "dominant_color_vi": dominant_color_vi,
        "upper_color_vi": upper_color_vi,
        "lower_color_vi": lower_color_vi,
    }


def _prepare_image_in_ram(raw_bytes: bytes) -> tuple[str, dict[str, Any]]:
    """
    Validate Magic Bytes & strip 100% EXIF via Shield 3 in RAM, compute OpenCV metrics,
    and produce raw JPEG base64 (`<= 512px`, `quality=82`) with NO `data:image/...` prefix.
    """
    clean_webp = MagicBytesAndPillowSanitizer.sanitize_and_reencode_image(
        raw_bytes,
        max_dim=(1024, 1365),
    )
    with Image.open(io.BytesIO(clean_webp)) as img:
        if img.mode in ("RGBA", "LA", "PA"):
            rgba = img.convert("RGBA")
            canvas = Image.new("RGB", rgba.size, (245, 242, 236))
            canvas.paste(rgba, mask=rgba.split()[3])
            rgb_img = canvas
        else:
            rgb_img = img.convert("RGB")
        rgb_np = np.asarray(rgb_img, dtype=np.uint8)

        resized = rgb_img.copy()
        if resized.width > 512 or resized.height > 512:
            resized.thumbnail((512, 512), Image.Resampling.LANCZOS)

        buf = io.BytesIO()
        resized.save(buf, format="JPEG", quality=82, optimize=True)
        raw_b64 = base64.b64encode(buf.getvalue()).decode("ascii")

    metrics = _compute_local_cv_metrics(rgb_np)
    return raw_b64, metrics


def _build_heuristic_portrait_check(
    metrics: dict[str, Any],
    *,
    requires_full_body: bool = False,
) -> dict[str, Any]:
    mean_luma = float(metrics["mean_luma"])
    std_luma = float(metrics["std_luma"])
    clip_ratio = float(metrics["highlight_clip_ratio"])
    dark_ratio = float(metrics["dark_shadow_ratio"])
    border_uni = float(metrics["border_uniformity"])
    aspect_ratio = float(metrics["aspect_ratio"])
    lower_fg = float(metrics["lower_body_fg_ratio"])
    torso_fg = float(metrics["torso_fg_ratio"])
    torso_dark = float(metrics["torso_dark_ratio"])

    border_luma = float(metrics.get("border_mean_luma", mean_luma))
    center_luma = float(metrics.get("center_mean_luma", mean_luma))
    torso_skin = float(metrics.get("torso_skin_ratio", 0.0))

    severe_backlit_detected = bool(
        (border_luma - center_luma >= 65.0 and center_luma < 105.0)
        or (clip_ratio >= 0.22 and (center_luma < 115.0 or dark_ratio >= 0.22))
        or (clip_ratio >= 0.30 and mean_luma < 135.0)
    )
    bare_skin_torso_detected = bool(
        torso_skin >= 0.34 and torso_dark < 0.30
    )

    lighting_ok = (
        not severe_backlit_detected
        and 58.0 <= mean_luma <= 228.0
        and clip_ratio < 0.28
        and dark_ratio < 0.45
        and std_luma >= 14.0
    )
    is_full_body_visible = bool(
        aspect_ratio >= 1.15 and lower_fg >= 0.14
    )
    heavy_outerwear_detected = bool(
        torso_fg >= 0.72 and torso_dark >= 0.58 and float(metrics["upper_skin_ratio"]) < 0.05
    )
    occlusion_detected = bool(
        float(metrics["sharpness_var"]) < 14.0 and border_uni < 0.30
    )

    score = 88.0
    tips: list[str] = []
    if not lighting_ok:
        score -= 24.0
        if severe_backlit_detected or clip_ratio >= 0.28:
            tips.append("Tránh đứng ngược sáng cửa sổ hoặc đèn gắt phía sau lưng.")
        elif mean_luma < 58.0 or dark_ratio >= 0.45:
            tips.append("Bổ sung ánh sáng chính diện dịu nhẹ để rõ nếp vải và màu da.")
        else:
            tips.append("Điều chỉnh ánh sáng đều hơn trên toàn khung hình.")
    if requires_full_body and not is_full_body_visible:
        score -= 22.0
        tips.append("Lùi xa camera thêm 1–2 bước để lấy trọn dáng toàn thân cho đầm/quần.")
    elif not is_full_body_visible:
        score -= 6.0
        tips.append("Nếu thử đầm hoặc quần dài, hãy lấy rộng khung hình xuống quá đầu gối.")
    if heavy_outerwear_detected:
        score -= 14.0
        tips.append("Nên cởi áo khoác dày bên ngoài để AI dựng phom vai và eo chuẩn xác hơn.")
    if occlusion_detected:
        score -= 16.0
        tips.append("Giữ tư thế đứng thẳng, không che tay hay điện thoại trước thân áo.")
    if border_uni < 0.35 and len(tips) < 4:
        score -= 5.0
        tips.append("Chọn phông nền gọn và sáng đều giúp đường biên trang phục mịn hơn.")

    quality_score = _clamp_score(score, default=80.0)
    if quality_score >= 76 and lighting_ok and not occlusion_detected and (not requires_full_body or is_full_body_visible):
        quality_status: TryOnVisionQualityStatus = "OPTIMAL"
        headline_vi = "Ảnh chân dung rõ sáng và cân đối, sẵn sàng thử đồ AI."
    elif quality_score >= 55:
        quality_status = "ADJUST_RECOMMENDED"
        headline_vi = "Ảnh có thể thử ngay, tinh chỉnh nhẹ sẽ giúp đường ghép tự nhiên hơn."
    else:
        quality_status = "WARNING"
        headline_vi = "Khung hình hoặc ánh sáng chưa tối ưu — bạn vẫn có thể thử hoặc chụp lại."

    if not tips:
        tips.append("Giữ tư thế đứng thẳng tự nhiên, hai tay buông thoải mái dọc thân.")

    return {
        "qualityStatus": quality_status,
        "qualityScore": quality_score,
        "isFullBodyVisible": is_full_body_visible,
        "lightingOk": lighting_ok,
        "occlusionDetected": occlusion_detected,
        "heavyOuterwearDetected": heavy_outerwear_detected,
        "bareSkinTorsoDetected": bare_skin_torso_detected,
        "severeBacklitDetected": severe_backlit_detected,
        "headlineVi": headline_vi,
        "tipsVi": tips[:4],
    }


def _build_heuristic_garment_analysis(
    metrics: dict[str, Any],
    *,
    garment_summary: str | None = None,
    target_category: TryOnGarmentCategory | None = None,
) -> dict[str, Any]:
    summary_lc = (garment_summary or "").lower()
    fg_h = float(metrics["fg_height_ratio"])
    fg_w = float(metrics["fg_width_ratio"])
    side_arm = float(metrics["side_arm_fg_ratio"])
    lower_arm = float(metrics["lower_arm_fg_ratio"])
    color_vi = str(metrics["dominant_color_vi"])

    recommended_slot: TryOnGarmentSlot = "upper"
    garment_category: TryOnGarmentCategory = "UPPER"

    if any(k in summary_lc for k in ("blazer", "khoác", "khoac", "coat", "jacket", "măng tô", "trench", "cardigan")):
        recommended_slot = "outerwear"
        garment_category = "UPPER"
    elif any(k in summary_lc for k in ("ao dai", "dress", "jumpsuit")) or target_category == "OVERALL":
        recommended_slot = "onePiece"
        garment_category = "OVERALL"
    elif any(k in summary_lc for k in ("quần", "jeans", "short", "trouser", "pants", "skirt", "culottes")) or target_category == "LOWER":
        recommended_slot = "lower"
        garment_category = "LOWER"
    elif fg_h >= 0.78 and fg_w <= 0.68:
        recommended_slot = "onePiece"
        garment_category = "OVERALL"
    else:
        recommended_slot = "upper"
        garment_category = target_category if target_category in ("UPPER", "LOWER", "OVERALL") else "UPPER"

    if lower_arm >= 0.16 or recommended_slot == "outerwear":
        sleeve_style: TryOnSleeveStyle = "long_sleeve"
    elif side_arm >= 0.10:
        sleeve_style = "short_sleeve"
    else:
        sleeve_style = "sleeveless"

    if recommended_slot == "lower":
        neckline_vi = "Cạp cao tôn vòng eo"
        silhouette_vi = "Dáng suông thanh thoát"
    elif recommended_slot == "outerwear":
        neckline_vi = "Cổ ve thanh lịch"
        silhouette_vi = "Phom khoác đứng dáng vừa vặn"
    elif recommended_slot == "onePiece":
        neckline_vi = "Cổ tròn/chữ V mềm mại"
        silhouette_vi = "Dáng liền dài tôn tỉ lệ cơ thể"
    else:
        neckline_vi = "Cổ thanh lịch dễ phối"
        silhouette_vi = "Dáng suông nhẹ tôn vai"

    if any(k in summary_lc for k in ("coolmax", "pique", "oxford", "cotton")):
        fabric_hint_vi = "Cotton Coolmax / Oxford thoáng khí đứng phom"
    elif any(k in summary_lc for k in ("linen", "đũi")):
        fabric_hint_vi = "Linen tự nhiên thoáng nhẹ"
    elif any(k in summary_lc for k in ("denim", "jeans", "ripstop", "kaki")):
        fabric_hint_vi = "Denim / Twill bền chắc đứng ống"
    else:
        fabric_hint_vi = "Vải dệt kỹ thuật mịn mát dễ vận động"

    styling_note_vi = (
        f"Tông {color_vi.lower()} dễ phối cùng quần Jeans/Quần tây tối giản và giày Sneaker hoặc Loafer da bò."
    )

    upper_color_vi = str(metrics.get("upper_color_vi") or color_vi)
    lower_color_vi = str(metrics.get("lower_color_vi") or color_vi)
    upper_g_fg = float(metrics.get("upper_garment_fg_ratio", 0.0))
    lower_g_fg = float(metrics.get("lower_garment_fg_ratio", 0.0))
    ul_lab_dist = float(metrics.get("upper_lower_lab_dist", 0.0))

    has_person_wearing = bool(
        float(metrics.get("head_skin_ratio", 0.0)) >= 0.05
        or float(metrics.get("upper_skin_ratio", 0.0)) >= 0.045
        or any(
            k in summary_lc
            for k in ("người mẫu", "model", "street style", "outfit", "lookbook", "pinterest")
        )
    )

    has_outerwear_kw = any(
        k in summary_lc
        for k in ("blazer", "khoác", "khoac", "coat", "jacket", "măng tô", "trench", "cardigan", "vest")
    )
    has_upper_kw = any(
        k in summary_lc
        for k in ("sơ mi", "so mi", "áo thun", "áo lụa", "áo kiểu", "shirt", "blouse", "top", "inner", "áo trong")
    )
    has_lower_kw = any(
        k in summary_lc
        for k in ("quần", "short", "trouser", "pants", "skirt", "culottes", "jeans")
    )
    has_onepiece_kw = any(
        k in summary_lc for k in ("ao dai", "dress", "jumpsuit")
    )
    has_set_kw = any(
        k in summary_lc for k in ("bộ ", "set ", "outfit", "suit", "nguyên cây", "phối ")
    )

    detected_layers: list[dict[str, Any]] = []
    if not has_onepiece_kw and target_category != "OVERALL" and recommended_slot != "onePiece":
        if has_outerwear_kw and (has_upper_kw or has_lower_kw or "suit" in summary_lc):
            detected_layers.append(
                {
                    "slot": "outerwear",
                    "labelVi": "Áo khoác ngoài",
                    "colorNameVi": upper_color_vi,
                    "sleeveStyle": "long_sleeve",
                }
            )
            if has_upper_kw:
                detected_layers.append(
                    {
                        "slot": "upper",
                        "labelVi": "Áo sơ mi / áo trong",
                        "colorNameVi": upper_color_vi,
                        "sleeveStyle": sleeve_style,
                    }
                )
            if has_lower_kw or "suit" in summary_lc:
                detected_layers.append(
                    {
                        "slot": "lower",
                        "labelVi": "Quần nam",
                        "colorNameVi": lower_color_vi,
                    }
                )
        elif has_upper_kw and has_lower_kw:
            detected_layers.append(
                {
                    "slot": "upper",
                    "labelVi": "Áo thân trên",
                    "colorNameVi": upper_color_vi,
                    "sleeveStyle": sleeve_style,
                }
            )
            detected_layers.append(
                {
                    "slot": "lower",
                    "labelVi": "Quần nam",
                    "colorNameVi": lower_color_vi,
                }
            )
        elif (
            upper_g_fg >= 0.14
            and lower_g_fg >= 0.14
            and (ul_lab_dist >= 20.0 or has_set_kw)
            and target_category is None
        ):
            top_slot: TryOnGarmentSlot = "outerwear" if recommended_slot == "outerwear" else "upper"
            detected_layers.append(
                {
                    "slot": top_slot,
                    "labelVi": _SLOT_DEFAULT_LABEL_VI[top_slot],
                    "colorNameVi": upper_color_vi,
                    "sleeveStyle": sleeve_style,
                }
            )
            detected_layers.append(
                {
                    "slot": "lower",
                    "labelVi": _SLOT_DEFAULT_LABEL_VI["lower"],
                    "colorNameVi": lower_color_vi,
                }
            )

    if not detected_layers:
        primary_layer: dict[str, Any] = {
            "slot": recommended_slot,
            "labelVi": _SLOT_DEFAULT_LABEL_VI[recommended_slot],
            "colorNameVi": color_vi,
        }
        if recommended_slot in ("upper", "outerwear", "onePiece"):
            primary_layer["sleeveStyle"] = sleeve_style
        detected_layers = [primary_layer]

    detected_layers = detected_layers[:3]
    is_multi_layer_set = len(detected_layers) > 1

    return {
        "recommendedSlot": recommended_slot,
        "garmentCategory": garment_category,
        "sleeveStyle": sleeve_style,
        "necklineVi": neckline_vi,
        "silhouetteVi": silhouette_vi,
        "fabricHintVi": fabric_hint_vi,
        "colorNameVi": color_vi,
        "stylingNoteVi": styling_note_vi,
        "isMultiLayerSet": is_multi_layer_set,
        "hasPersonWearing": has_person_wearing,
        "detectedLayers": detected_layers,
    }


def _build_heuristic_stylist_critique(
    metrics: dict[str, Any],
    *,
    garment_summary: str | None = None,
    target_category: TryOnGarmentCategory | None = None,
) -> dict[str, Any]:
    mean_luma = float(metrics["mean_luma"])
    std_luma = float(metrics["std_luma"])
    color_vi = str(metrics["dominant_color_vi"])
    summary_label = (garment_summary or "").strip()

    score = 84.0
    if 70.0 <= mean_luma <= 215.0 and std_luma >= 20.0:
        score += 5.0
    harmony_score = _clamp_score(score, default=85.0)

    headline_vi = (
        f"Tổng thể với {summary_label} hài hòa, tôn nét thanh lịch Quiet Luxury."
        if summary_label
        else "Tổng thể trang phục cân đối, tôn dáng tự nhiên theo phong cách Quiet Luxury."
    )
    fit_comment_vi = (
        "Độ rủ thân trang phục và đường vai cân đối, giữ tỉ lệ khung hình hài hòa tự nhiên."
    )
    color_material_note_vi = (
        f"Sắc {color_vi.lower()} bắt sáng êm dịu, dễ tạo điểm nhấn tinh tế cùng tông da."
    )
    if target_category == "OVERALL":
        pairings = [
            "Giày Loafer da bò hoặc Sneaker tối giản",
            "Thắt lưng da bò khóa kim loại xước mờ",
            "Nước hoa nam EDP hương gỗ Woody Vetiver",
        ]
    elif target_category == "LOWER":
        pairings = [
            "Áo thun Coolmax hoặc áo sơ mi Oxford chống nhăn",
            "Thắt lưng da bò bản 3.4cm",
            "Giày Sneaker trắng tối giản hoặc Loafer da bò",
        ]
    else:
        pairings = [
            "Quần tây Smart-Trouser hoặc Quần Jeans Slim co giãn",
            "Balo Cordura hoặc Ví da RFID tối giản",
            "Giày Sneaker da trắng hoặc Loafer nam",
        ]

    return {
        "harmonyScore": harmony_score,
        "headlineVi": headline_vi[:240],
        "fitCommentVi": fit_comment_vi,
        "colorMaterialNoteVi": color_material_note_vi,
        "pairingSuggestionsVi": pairings[:3],
    }


def _build_prompts(
    task: TryOnVisionTask,
    metrics: dict[str, Any],
    *,
    garment_summary: str | None = None,
    target_category: TryOnGarmentCategory | None = None,
    requires_full_body: bool = False,
) -> tuple[str, str]:
    system_prompt = (
        "Bạn là chuyên gia thị giác thời trang cao cấp của TryVibe Atelier (phong cách Quiet Luxury). "
        "CHỈ trả về DUY NHẤT một đối tượng JSON hợp lệ khớp đúng schema được yêu cầu, "
        "không giải thích, không markdown, không thẻ <think>. Mọi chuỗi mô tả viết tiếng Việt tự nhiên, tinh tế, ngắn gọn."
    )
    cv_anchor = (
        f"Chỉ số ảnh cục bộ: kích thước {metrics['width']}x{metrics['height']} (tỉ lệ H/W={metrics['aspect_ratio']}), "
        f"độ sáng TB={metrics['mean_luma']}/255, độ tương phản={metrics['std_luma']}, "
        f"cháy sáng={metrics['highlight_clip_ratio']}, nền đồng nhất={metrics['border_uniformity']}, "
        f"phần thân dưới={metrics['lower_body_fg_ratio']}, màu chủ đạo≈{metrics['dominant_color_vi']}."
    )
    context_bits: list[str] = [cv_anchor]
    if garment_summary:
        context_bits.append(f"Mô tả trang phục: {garment_summary.strip()}.")
    if target_category:
        context_bits.append(f"Danh mục mục tiêu: {target_category}.")
    if requires_full_body:
        context_bits.append("Trang phục cần khung hình toàn thân (requiresFullBody=true).")

    if task == "PORTRAIT_PREFLIGHT":
        schema_hint = (
            'Trả JSON đúng các khóa: {"qualityStatus": "OPTIMAL"|"ADJUST_RECOMMENDED"|"WARNING", '
            '"qualityScore": 0..100, "isFullBodyVisible": bool, "lightingOk": bool, '
            '"occlusionDetected": bool, "heavyOuterwearDetected": bool, '
            '"bareSkinTorsoDetected": bool, "severeBacklitDetected": bool, '
            '"headlineVi": "1 câu nhận xét tiếng Việt", "tipsVi": ["tối đa 4 mẹo ngắn tiếng Việt"]}.'
        )
        user_prompt = (
            "Đánh giá tiền kiểm ảnh chân dung khách hàng trước khi thử đồ ảo CatVTON "
            "(ánh sáng/ngược sáng gắt severeBacklitDetected, khung hình toàn thân hay bán thân, "
            "tay/điện thoại che thân, áo khoác dày, hoặc thân trên để trần/áo quây lộ nhiều da bareSkinTorsoDetected). "
            + " ".join(context_bits)
            + " "
            + schema_hint
        )
    elif task == "GARMENT_ANALYZE":
        schema_hint = (
            'Trả JSON đúng các khóa: {"recommendedSlot": "upper"|"lower"|"onePiece"|"outerwear", '
            '"garmentCategory": "UPPER"|"LOWER"|"OVERALL"|"NONE", '
            '"sleeveStyle": "sleeveless"|"short_sleeve"|"long_sleeve", '
            '"necklineVi": "kiểu cổ áo/cạp", "silhouetteVi": "phom dáng", '
            '"fabricHintVi": "gợi ý chất liệu", "colorNameVi": "tên màu tiếng Việt", '
            '"stylingNoteVi": "1 câu gợi ý phối đồ ngắn", '
            '"isMultiLayerSet": bool, "hasPersonWearing": bool, '
            '"detectedLayers": [{"slot": "upper"|"lower"|"onePiece"|"outerwear", '
            '"labelVi": "tên món tiếng Việt", "colorNameVi": "tên màu tiếng Việt", '
            '"sleeveStyle": "sleeveless"|"short_sleeve"|"long_sleeve"}] (tối đa 3 món)}.'
        )
        user_prompt = (
            "Phân tích ảnh trang phục (hoặc ảnh người mẫu Pinterest mặc set nhiều món như blazer + sơ mi + quần tây) "
            "để tự chọn slot thử đồ, kiểu tay áo, có người mặc hay không (hasPersonWearing) và danh sách tối đa 3 lớp "
            "trang phục xuất hiện rõ (detectedLayers, isMultiLayerSet) cho CatVTON. "
            + " ".join(context_bits)
            + " "
            + schema_hint
        )
    else:
        schema_hint = (
            'Trả JSON đúng các khóa: {"harmonyScore": 0..100, '
            '"headlineVi": "1 câu kết luận tổng quan", "fitCommentVi": "nhận xét độ vừa vặn/phom dáng", '
            '"colorMaterialNoteVi": "nhận xét hài hòa màu sắc và chất liệu", '
            '"pairingSuggestionsVi": ["tối đa 3 gợi ý phối phụ kiện/món đi kèm"]}.'
        )
        user_prompt = (
            "Đóng vai AI Stylist nhận xét ảnh kết quả khách hàng vừa thử đồ ảo (độ hài hòa tổng thể, phom dáng, màu sắc, 3 gợi ý phối kèm). "
            + " ".join(context_bits)
            + " "
            + schema_hint
        )
    return system_prompt, user_prompt


def _normalize_portrait_payload(
    raw: dict[str, Any],
    fallback: dict[str, Any],
) -> dict[str, Any]:
    raw_status = str(raw.get("qualityStatus") or "").strip().upper()
    quality_status: TryOnVisionQualityStatus = (
        raw_status  # type: ignore[assignment]
        if raw_status in _VALID_QUALITY_STATUSES
        else fallback["qualityStatus"]
    )
    return {
        "qualityStatus": quality_status,
        "qualityScore": _clamp_score(raw.get("qualityScore"), default=float(fallback["qualityScore"])),
        "isFullBodyVisible": bool(raw["isFullBodyVisible"])
        if isinstance(raw.get("isFullBodyVisible"), bool)
        else bool(fallback["isFullBodyVisible"]),
        "lightingOk": bool(raw["lightingOk"])
        if isinstance(raw.get("lightingOk"), bool)
        else bool(fallback["lightingOk"]),
        "occlusionDetected": bool(raw["occlusionDetected"])
        if isinstance(raw.get("occlusionDetected"), bool)
        else bool(fallback["occlusionDetected"]),
        "heavyOuterwearDetected": bool(raw["heavyOuterwearDetected"])
        if isinstance(raw.get("heavyOuterwearDetected"), bool)
        else bool(fallback["heavyOuterwearDetected"]),
        "bareSkinTorsoDetected": bool(raw["bareSkinTorsoDetected"])
        if isinstance(raw.get("bareSkinTorsoDetected"), bool)
        else bool(fallback.get("bareSkinTorsoDetected", False)),
        "severeBacklitDetected": bool(raw["severeBacklitDetected"])
        if isinstance(raw.get("severeBacklitDetected"), bool)
        else bool(fallback.get("severeBacklitDetected", False)),
        "headlineVi": _clean_text_vi(raw.get("headlineVi"), fallback["headlineVi"], max_len=220),
        "tipsVi": _clean_text_list_vi(raw.get("tipsVi"), fallback=fallback["tipsVi"], max_items=4),
    }


def _normalize_detected_layers(
    raw_layers: Any,
    *,
    recommended_slot: TryOnGarmentSlot,
    color_name_vi: str,
    sleeve_style: TryOnSleeveStyle,
    fallback_layers: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    normalized: list[dict[str, Any]] = []
    seen_slots: set[str] = set()
    if isinstance(raw_layers, list):
        for item in raw_layers:
            if not isinstance(item, dict):
                continue
            slot = _normalize_vision_slot(item.get("slot"))
            if slot is None or slot in seen_slots:
                continue
            seen_slots.add(slot)
            label_vi = _clean_text_vi(
                item.get("labelVi"),
                _SLOT_DEFAULT_LABEL_VI[slot],
                max_len=120,
            )
            layer_obj: dict[str, Any] = {
                "slot": slot,
                "labelVi": label_vi,
            }
            raw_color = item.get("colorNameVi")
            if isinstance(raw_color, str) and raw_color.strip():
                layer_obj["colorNameVi"] = _clean_text_vi(raw_color, color_name_vi, max_len=80)
            elif color_name_vi:
                layer_obj["colorNameVi"] = color_name_vi

            raw_sl = str(item.get("sleeveStyle") or "").strip().lower()
            if raw_sl in _VALID_SLEEVE_STYLES:
                layer_obj["sleeveStyle"] = raw_sl
            elif slot in ("upper", "outerwear", "onePiece"):
                layer_obj["sleeveStyle"] = sleeve_style

            normalized.append(layer_obj)
            if len(normalized) >= 3:
                break

    if normalized:
        return normalized[:3]

    if fallback_layers:
        return [dict(item) for item in fallback_layers[:3]]

    default_item: dict[str, Any] = {
        "slot": recommended_slot,
        "labelVi": _SLOT_DEFAULT_LABEL_VI[recommended_slot],
        "colorNameVi": color_name_vi,
    }
    if recommended_slot in ("upper", "outerwear", "onePiece"):
        default_item["sleeveStyle"] = sleeve_style
    return [default_item]


def _normalize_garment_payload(
    raw: dict[str, Any],
    fallback: dict[str, Any],
) -> dict[str, Any]:
    raw_slot = str(raw.get("recommendedSlot") or "").strip()
    recommended_slot: TryOnGarmentSlot = (
        raw_slot  # type: ignore[assignment]
        if raw_slot in _VALID_SLOTS
        else fallback["recommendedSlot"]
    )
    raw_cat = str(raw.get("garmentCategory") or "").strip().upper()
    if raw_cat == "OUTERWEAR":
        garment_category: TryOnGarmentCategory = "UPPER"
    elif raw_cat == "AO_DAI":
        garment_category = "OVERALL"
    elif raw_cat in _VALID_CATEGORIES:
        garment_category = raw_cat  # type: ignore[assignment]
    else:
        garment_category = _SLOT_TO_CATEGORY.get(recommended_slot, fallback["garmentCategory"])

    raw_sleeve = str(raw.get("sleeveStyle") or "").strip().lower()
    sleeve_style: TryOnSleeveStyle = (
        raw_sleeve  # type: ignore[assignment]
        if raw_sleeve in _VALID_SLEEVE_STYLES
        else fallback["sleeveStyle"]
    )
    color_name_vi = _clean_text_vi(raw.get("colorNameVi"), fallback["colorNameVi"], max_len=80)
    fallback_layers = (
        fallback["detectedLayers"]
        if isinstance(fallback.get("detectedLayers"), list)
        else []
    )
    detected_layers = _normalize_detected_layers(
        raw.get("detectedLayers"),
        recommended_slot=recommended_slot,
        color_name_vi=color_name_vi,
        sleeve_style=sleeve_style,
        fallback_layers=fallback_layers,
    )
    if len(detected_layers) > 1:
        is_multi_layer_set = True
    elif isinstance(raw.get("isMultiLayerSet"), bool):
        is_multi_layer_set = bool(raw["isMultiLayerSet"])
    else:
        is_multi_layer_set = bool(fallback.get("isMultiLayerSet", False))

    has_person_wearing = (
        bool(raw["hasPersonWearing"])
        if isinstance(raw.get("hasPersonWearing"), bool)
        else bool(fallback.get("hasPersonWearing", False))
    )

    return {
        "recommendedSlot": recommended_slot,
        "garmentCategory": garment_category,
        "sleeveStyle": sleeve_style,
        "necklineVi": _clean_text_vi(raw.get("necklineVi"), fallback["necklineVi"], max_len=120),
        "silhouetteVi": _clean_text_vi(raw.get("silhouetteVi"), fallback["silhouetteVi"], max_len=140),
        "fabricHintVi": _clean_text_vi(raw.get("fabricHintVi"), fallback["fabricHintVi"], max_len=140),
        "colorNameVi": color_name_vi,
        "stylingNoteVi": _clean_text_vi(raw.get("stylingNoteVi"), fallback["stylingNoteVi"], max_len=220),
        "isMultiLayerSet": is_multi_layer_set,
        "hasPersonWearing": has_person_wearing,
        "detectedLayers": detected_layers,
    }


def _normalize_stylist_payload(
    raw: dict[str, Any],
    fallback: dict[str, Any],
) -> dict[str, Any]:
    return {
        "harmonyScore": _clamp_score(raw.get("harmonyScore"), default=float(fallback["harmonyScore"])),
        "headlineVi": _clean_text_vi(raw.get("headlineVi"), fallback["headlineVi"], max_len=220),
        "fitCommentVi": _clean_text_vi(raw.get("fitCommentVi"), fallback["fitCommentVi"], max_len=240),
        "colorMaterialNoteVi": _clean_text_vi(
            raw.get("colorMaterialNoteVi"),
            fallback["colorMaterialNoteVi"],
            max_len=240,
        ),
        "pairingSuggestionsVi": _clean_text_list_vi(
            raw.get("pairingSuggestionsVi"),
            fallback=fallback["pairingSuggestionsVi"],
            max_items=3,
        ),
    }


class OllamaVisionInspector:
    """
    Zero-Torch, Zero-PII, loopback-only local Ollama Multimodal Vision inspector (`qwen3.5:4b`).
    """

    def __init__(self, *, settings: Settings | None = None) -> None:
        cfg = settings or get_settings()
        self._settings = cfg
        self.raw_base_url = (cfg.ollama_base_url or "http://127.0.0.1:11434").strip()
        self.model = (cfg.ollama_vision_model or "qwen3.5:4b").strip() or "qwen3.5:4b"
        self.timeout_seconds = max(2.0, float(cfg.ollama_vision_timeout_seconds or 18.0))

    async def _evict_model_vram_best_effort(self, safe_base_url: str) -> bool:
        """
        Best-effort `POST {ollama_base_url}/api/generate` with `keep_alive: 0` (timeout 2.0s)
        to immediately evict the vision model from 4 GB VRAM after timeout or cancellation
        so it never collides with CatVTON.
        """
        try:
            async with httpx.AsyncClient(timeout=2.0) as client:
                resp = await client.post(
                    f"{safe_base_url}/api/generate",
                    json={"model": self.model, "prompt": "", "keep_alive": 0},
                )
            return resp.status_code < 400
        except Exception:
            return False

    async def inspect(
        self,
        *,
        task: TryOnVisionTask,
        image_bytes: bytes,
        garment_summary: str | None = None,
        target_category: TryOnGarmentCategory | None = None,
        requires_full_body: bool = False,
        gpu_busy: bool = False,
    ) -> dict[str, Any]:
        started = time.perf_counter()

        # 1. Strictly sanitize in RAM (Magic Bytes + 100% EXIF strip) & extract CV anchor metrics
        raw_b64, metrics = await asyncio.to_thread(_prepare_image_in_ram, image_bytes)

        # Precompute deterministic CV fallback report (also used as safe defaults during normalization)
        if task == "PORTRAIT_PREFLIGHT":
            fallback_section_key = "portraitCheck"
            fallback_section = _build_heuristic_portrait_check(
                metrics,
                requires_full_body=requires_full_body,
            )
        elif task == "GARMENT_ANALYZE":
            fallback_section_key = "garmentAnalysis"
            fallback_section = _build_heuristic_garment_analysis(
                metrics,
                garment_summary=garment_summary,
                target_category=target_category,
            )
        else:
            fallback_section_key = "stylistCritique"
            fallback_section = _build_heuristic_stylist_critique(
                metrics,
                garment_summary=garment_summary,
                target_category=target_category,
            )

        # 2. Enforce strict loopback-only host policy (ZERO PII exfiltration / SSRF lock)
        safe_base_url = validate_local_ollama_base_url(self.raw_base_url)
        if safe_base_url is None:
            logger.warning(
                "Blocked non-loopback OLLAMA_BASE_URL '%s'; returning deterministic heuristic_fallback.",
                self.raw_base_url,
            )
        # CatVTON and qwen3.5:4b do not fit in memory together, so never load the model mid-render.
        if safe_base_url is None or gpu_busy:
            return {
                "ok": True,
                "task": task,
                "aiProvider": "heuristic_fallback",
                "model": HEURISTIC_FALLBACK_MODEL,
                "latencyMs": max(1, int(round((time.perf_counter() - started) * 1000))),
                "vramReleased": False,
                fallback_section_key: fallback_section,
            }

        # 3. Smart VRAM handoff:
        #    - On macOS / non-CUDA unified-memory hosts (`in_process_cpu_engine_active=True`,
        #      no low-VRAM <= 6 GB CUDA worker active), keep Ollama warm (`"15m"`, `vramReleased=False`)
        #      so `qwen3.5:4b` is NOT needlessly evicted on every try-on preflight (P2-02).
        #    - When a low-VRAM CUDA CatVTON worker (<= 6 GB RTX 3050 Ti) is active locally,
        #      release ~3.3 GB VRAM (`keep_alive = 0`) for PORTRAIT_PREFLIGHT & GARMENT_ANALYZE.
        #    - Keep warm (`"30s"`) for RESULT_STYLIST or when offloaded to remote 32 GB GPU.
        in_process_cpu_host = bool(
            getattr(self._settings, "in_process_cpu_engine_active", False)
        )
        remote_url = (getattr(self._settings, "remote_stream_vton_url", "") or "").strip()
        live_provider = (
            getattr(self._settings, "tryon_live_video_provider", "auto") or "auto"
        ).strip().lower().replace("-", "_")
        local_4gb_catvton_active = (
            (not in_process_cpu_host)
            and ((not remote_url) or (live_provider != "remote_gpu"))
        )
        release_vram = (
            task in ("PORTRAIT_PREFLIGHT", "GARMENT_ANALYZE")
            and local_4gb_catvton_active
        )
        if in_process_cpu_host:
            keep_alive_value: int | str = "15m"
        else:
            keep_alive_value = 0 if release_vram else "30s"

        system_prompt, user_prompt = _build_prompts(
            task,
            metrics,
            garment_summary=garment_summary,
            target_category=target_category,
            requires_full_body=requires_full_body,
        )

        ollama_payload: dict[str, Any] = {
            "model": self.model,
            "stream": False,
            "think": False,
            "format": "json",
            "keep_alive": keep_alive_value,
            "options": {
                "temperature": 0.1,
                "num_predict": 380,
                "num_ctx": 2048,
            },
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt, "images": [raw_b64]},
            ],
        }

        parsed_json: dict[str, Any] | None = None
        vram_evicted_on_timeout = False
        try:
            async with httpx.AsyncClient(timeout=self.timeout_seconds) as client:
                resp = await client.post(
                    f"{safe_base_url}/api/chat",
                    json=ollama_payload,
                )
            if resp.status_code == 200:
                body = resp.json() if resp.content else {}
                if isinstance(body, dict):
                    msg = body.get("message")
                    raw_content = (
                        msg.get("content", "")
                        if isinstance(msg, dict)
                        else str(body.get("response", ""))
                    )
                    parsed_json = strip_think_and_parse_json(str(raw_content or ""))
            else:
                logger.warning(
                    "Local Ollama vision returned HTTP %s for task=%s; falling back to heuristic_fallback.",
                    resp.status_code,
                    task,
                )
        except asyncio.CancelledError:
            await self._evict_model_vram_best_effort(safe_base_url)
            raise
        except httpx.TimeoutException as exc:
            logger.warning(
                "Local Ollama vision timed out for task=%s (%s); evicting '%s' from VRAM and returning heuristic_fallback.",
                task,
                exc.__class__.__name__,
                self.model,
            )
            vram_evicted_on_timeout = await self._evict_model_vram_best_effort(safe_base_url)
        except Exception as exc:
            logger.warning(
                "Local Ollama vision unavailable for task=%s (%s); returning heuristic_fallback.",
                task,
                exc.__class__.__name__,
            )

        latency_ms = max(1, int(round((time.perf_counter() - started) * 1000)))

        if parsed_json is None:
            return {
                "ok": True,
                "task": task,
                "aiProvider": "heuristic_fallback",
                "model": HEURISTIC_FALLBACK_MODEL,
                "latencyMs": latency_ms,
                "vramReleased": bool(vram_evicted_on_timeout),
                fallback_section_key: fallback_section,
            }

        if task == "PORTRAIT_PREFLIGHT":
            normalized_section = _normalize_portrait_payload(parsed_json, fallback_section)
        elif task == "GARMENT_ANALYZE":
            normalized_section = _normalize_garment_payload(parsed_json, fallback_section)
        else:
            normalized_section = _normalize_stylist_payload(parsed_json, fallback_section)

        return {
            "ok": True,
            "task": task,
            "aiProvider": "ollama_vision",
            "model": self.model,
            "latencyMs": latency_ms,
            "vramReleased": bool(release_vram),
            fallback_section_key: normalized_section,
        }
