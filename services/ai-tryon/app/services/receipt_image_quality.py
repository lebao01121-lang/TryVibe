from __future__ import annotations

import io
import logging
import re
import threading
from datetime import datetime
from pathlib import Path
from typing import Any, Literal, Sequence

import cv2
import numpy as np
from PIL import Image

from app.services.receipt_vn_patterns import (
    EDITING_SOFTWARE_SIGNATURES,
    EXIF_TAG_ARTIST,
    EXIF_TAG_DATETIME,
    EXIF_TAG_DATETIME_ORIGINAL,
    EXIF_TAG_EXIF_OFFSET,
    EXIF_TAG_IMAGE_DESCRIPTION,
    EXIF_TAG_PROCESSING_SOFTWARE,
    EXIF_TAG_SOFTWARE,
    MAX_RECEIPT_BYTES,
    MAX_RECEIPT_DIMENSION,
    MAX_RECEIPT_PIXELS,
    QUALITY_BLANK_STD_THRESHOLD,
    QUALITY_BLURRY_LAPLACIAN_THRESHOLD,
    QUALITY_ISSUE_MESSAGES_VI,
    QUALITY_LAPLACIAN_MAX_SHORT_SIDE,
    QUALITY_SOLID_DARK_STD_THRESHOLD,
    QUALITY_TOO_DARK_MEAN_THRESHOLD,
    QualityIssue,
    ReceiptValidationError,
    _TRYVIBE_CUST_SECTION_HDR_RE,
    _TRYVIBE_FUZZY_BRAND_RE,
    _TRYVIBE_ITEMS_SECTION_HDR_RE,
    _TRYVIBE_RECEIPT_TITLE_RE,
)

logger = logging.getLogger("atelier.ai_tryon.receipt_forensics")

_YUNET_LOCK = threading.Lock()
_YUNET_FACE_DETECTOR: Any | None = None
_YUNET_MODEL_PATH = (
    Path(__file__).resolve().parent.parent
    / "preprocessing"
    / "models"
    / "face_detection_yunet_2023mar.onnx"
)


def validate_receipt_magic_bytes(raw_bytes: bytes) -> tuple[str, str]:
    """
    Validate receipt image bytes strictly by size (<= 5MB), Magic Bytes (JPEG/PNG/WebP),
    and Pillow structural integrity. Returns `(mime_type, extension)`.
    """
    if not raw_bytes or len(raw_bytes) < 12:
        raise ReceiptValidationError(
            "INVALID_IMAGE_MAGIC_BYTES",
            "Tệp ảnh biên lai trống hoặc không đúng định dạng JPEG/PNG/WebP.",
        )
    if len(raw_bytes) > MAX_RECEIPT_BYTES:
        raise ReceiptValidationError(
            "FILE_TOO_LARGE",
            f"Kích thước ảnh biên lai vượt quá giới hạn tối đa {MAX_RECEIPT_BYTES // (1024 * 1024)} MB.",
        )

    if raw_bytes[:3] == b"\xff\xd8\xff":
        detected_mime, ext = "image/jpeg", "jpg"
    elif raw_bytes[:8] == b"\x89PNG\r\n\x1a\n":
        detected_mime, ext = "image/png", "png"
    elif raw_bytes[:4] == b"RIFF" and raw_bytes[8:12] == b"WEBP":
        detected_mime, ext = "image/webp", "webp"
    else:
        raise ReceiptValidationError(
            "INVALID_IMAGE_MAGIC_BYTES",
            "Magic Bytes không hợp lệ: chỉ chấp nhận ảnh JPEG, PNG hoặc WebP thực tế.",
        )

    try:
        with Image.open(io.BytesIO(raw_bytes)) as img:
            width, height = img.size
            if width <= 0 or height <= 0:
                raise ReceiptValidationError(
                    "INVALID_IMAGE_MAGIC_BYTES",
                    "Ảnh biên lai có kích thước không hợp lệ.",
                )
            if (
                width > MAX_RECEIPT_DIMENSION
                or height > MAX_RECEIPT_DIMENSION
                or width * height > MAX_RECEIPT_PIXELS
            ):
                raise ReceiptValidationError(
                    "FILE_TOO_LARGE",
                    "Độ phân giải ảnh biên lai vượt quá giới hạn an toàn cho phép.",
                )
            img.verify()
    except ReceiptValidationError:
        raise
    except Image.DecompressionBombError as exc:
        raise ReceiptValidationError(
            "FILE_TOO_LARGE",
            "Độ phân giải ảnh biên lai vượt quá giới hạn an toàn cho phép.",
        ) from exc
    except Exception as exc:
        raise ReceiptValidationError(
            "INVALID_IMAGE_MAGIC_BYTES",
            "Không thể giải mã cấu trúc ảnh biên lai (tệp có thể bị hỏng hoặc giả mạo định dạng).",
        ) from exc

    return detected_mime, ext


def _parse_exif_datetime(raw_value: Any) -> datetime | None:
    if raw_value is None:
        return None
    text = (
        raw_value.decode("utf-8", errors="ignore")
        if isinstance(raw_value, (bytes, bytearray))
        else str(raw_value)
    ).strip().strip("\x00")
    if not text:
        return None
    for fmt in ("%Y:%m:%d %H:%M:%S", "%Y-%m-%d %H:%M:%S", "%Y:%m:%d %H:%M"):
        try:
            return datetime.strptime(text[:19], fmt)
        except ValueError:
            continue
    return None


def inspect_exif_tampering(raw_bytes: bytes) -> tuple[bool, list[str]]:
    """
    Inspect EXIF, PNG text/info chunks, and XMP metadata directly from RAW bytes
    (BEFORE any Pillow re-encode) for editing-software signatures and timestamp anomalies.
    """
    flags: list[str] = []
    seen_flags: set[str] = set()

    def _add_flag(flag: str) -> None:
        if flag not in seen_flags:
            seen_flags.add(flag)
            flags.append(flag)

    metadata_blobs: list[str] = []
    dt_modified_raw: Any = None
    dt_original_raw: Any = None

    try:
        with Image.open(io.BytesIO(raw_bytes)) as img:
            exif = img.getexif()
            if exif:
                for tag_id in (
                    EXIF_TAG_SOFTWARE,
                    EXIF_TAG_PROCESSING_SOFTWARE,
                    EXIF_TAG_IMAGE_DESCRIPTION,
                    EXIF_TAG_ARTIST,
                ):
                    val = exif.get(tag_id)
                    if val is not None:
                        metadata_blobs.append(str(val))

                dt_modified_raw = exif.get(EXIF_TAG_DATETIME)
                dt_original_raw = exif.get(EXIF_TAG_DATETIME_ORIGINAL)

                try:
                    exif_ifd = exif.get_ifd(EXIF_TAG_EXIF_OFFSET)
                except Exception:
                    exif_ifd = None
                if isinstance(exif_ifd, dict):
                    if dt_original_raw is None:
                        dt_original_raw = exif_ifd.get(EXIF_TAG_DATETIME_ORIGINAL)
                    for sub_val in exif_ifd.values():
                        if isinstance(sub_val, (str, bytes)):
                            metadata_blobs.append(
                                sub_val.decode("utf-8", errors="ignore")
                                if isinstance(sub_val, bytes)
                                else sub_val
                            )

            # Inspect PNG tEXt/iTXt/zTXt info dict & JPEG comment / xmp entries
            for key, val in (img.info or {}).items():
                key_lower = str(key).lower()
                if key_lower in ("icc_profile", "exif", "dpi", "jfif", "jfif_version", "jfif_unit", "jfif_density"):
                    continue
                if isinstance(val, (bytes, bytearray)):
                    metadata_blobs.append(val[:65536].decode("utf-8", errors="ignore"))
                elif isinstance(val, str):
                    metadata_blobs.append(val[:65536])
                elif isinstance(val, (tuple, list)):
                    metadata_blobs.append(" ".join(str(x) for x in val[:16]))
    except Exception as exc:
        logger.debug("EXIF/info inspection encountered parse error: %s", exc)

    # Scan raw XMP/metadata packet chunks directly (covers XMP embedded in JPEG/PNG/WebP)
    head_chunk = raw_bytes[:262_144]
    tail_chunk = raw_bytes[-65_536:] if len(raw_bytes) > 262_144 else b""
    raw_scan_text = (head_chunk + tail_chunk).decode("latin-1", errors="ignore")
    xmp_matches = re.findall(
        r"<x:xmpmeta[\s\S]{0,65536}?</x:xmpmeta>",
        raw_scan_text,
        re.IGNORECASE,
    )
    metadata_blobs.extend(xmp_matches)
    # Also scan explicit XMP CreatorTool / Software tags if truncated
    for tag_match in re.findall(
        r"(?:xmp:CreatorTool|tiff:Software|stEvt:softwareAgent|photoshop:[A-Za-z]+)[^>]{0,200}",
        raw_scan_text,
        re.IGNORECASE,
    ):
        metadata_blobs.append(tag_match)

    combined_lower = "\n".join(metadata_blobs).lower()
    for sig in EDITING_SOFTWARE_SIGNATURES:
        if sig in combined_lower:
            _add_flag(f"EDITING_SOFTWARE:{sig.upper()}")

    dt_modified = _parse_exif_datetime(dt_modified_raw)
    dt_original = _parse_exif_datetime(dt_original_raw)
    if dt_original is not None and dt_modified is not None and dt_original > dt_modified:
        _add_flag("EXIF_DATETIME_ORIGINAL_AFTER_MODIFIED")

    return len(flags) > 0, flags


def _to_grayscale(bgr_img: np.ndarray) -> np.ndarray:
    if bgr_img.ndim != 3:
        return bgr_img
    if bgr_img.shape[2] == 4:
        return cv2.cvtColor(bgr_img, cv2.COLOR_BGRA2GRAY)
    if bgr_img.shape[2] == 1:
        return bgr_img[:, :, 0]
    return cv2.cvtColor(bgr_img, cv2.COLOR_BGR2GRAY)


def evaluate_image_quality(bgr_img: np.ndarray) -> dict[str, Any]:
    """
    Lightweight pure-OpenCV/NumPy CPU image quality inspector (0 MB GPU VRAM):
      - Grayscale standard deviation: detects near-solid blank/white/black images (`std < 6.0` -> `BLANK`).
        Dim camera photos with non-flat dark pixels (`mean < 22.0` and `std >= 1.0`) classify as `TOO_DARK`.
      - Mean brightness: detects underexposed/dark uploads (`mean < 22.0` -> `TOO_DARK`).
      - Laplacian sharpness variance on resolution-normalized grayscale (downscaled so `min(h, w) == 600`
        when `min(h, w) > 600`, preserving native crispness on smaller inputs): `lap_var < 18.0` -> `BLURRY`.
    """
    if bgr_img is None or bgr_img.size == 0 or bgr_img.ndim < 2:
        return {
            "quality_issue": "BLANK",
            "quality_score": 0.0,
            "quality_flags": [QUALITY_ISSUE_MESSAGES_VI["BLANK"]],
            "brightness_mean": 0.0,
            "contrast_std": 0.0,
            "sharpness_laplacian_var": 0.0,
        }

    gray = _to_grayscale(bgr_img)

    mean_val = float(gray.mean())
    std_val = float(gray.std())

    height, width = gray.shape[:2]
    min_dim = min(height, width)
    if min_dim > QUALITY_LAPLACIAN_MAX_SHORT_SIDE:
        scale = QUALITY_LAPLACIAN_MAX_SHORT_SIDE / float(min_dim)
        resized_w = max(1, int(round(width * scale)))
        resized_h = max(1, int(round(height * scale)))
        sharpness_gray = cv2.resize(gray, (resized_w, resized_h), interpolation=cv2.INTER_AREA)
    else:
        sharpness_gray = gray

    lap_var = float(cv2.Laplacian(sharpness_gray, cv2.CV_64F).var())

    quality_issue: QualityIssue | None
    if std_val < QUALITY_BLANK_STD_THRESHOLD and (
        mean_val >= QUALITY_TOO_DARK_MEAN_THRESHOLD
        or std_val < QUALITY_SOLID_DARK_STD_THRESHOLD
    ):
        quality_issue = "BLANK"
    elif mean_val < QUALITY_TOO_DARK_MEAN_THRESHOLD:
        quality_issue = "TOO_DARK"
    elif lap_var < QUALITY_BLURRY_LAPLACIAN_THRESHOLD:
        quality_issue = "BLURRY"
    else:
        quality_issue = None

    contrast_part = min(1.0, max(0.0, std_val / 45.0))
    if mean_val < QUALITY_TOO_DARK_MEAN_THRESHOLD:
        brightness_part = max(0.0, mean_val / QUALITY_TOO_DARK_MEAN_THRESHOLD) * 0.35
    elif mean_val < 45.0:
        brightness_part = 0.35 + ((mean_val - QUALITY_TOO_DARK_MEAN_THRESHOLD) / 23.0) * 0.65
    elif mean_val <= 245.0:
        brightness_part = 1.0
    else:
        brightness_part = max(0.3, 1.0 - (mean_val - 245.0) / 15.0)

    if lap_var < QUALITY_BLURRY_LAPLACIAN_THRESHOLD:
        sharpness_part = max(0.0, lap_var / QUALITY_BLURRY_LAPLACIAN_THRESHOLD) * 0.35
    else:
        sharpness_part = min(
            1.0,
            0.35 + ((lap_var - QUALITY_BLURRY_LAPLACIAN_THRESHOLD) / 102.0) * 0.65,
        )

    raw_score = 100.0 * (0.25 * contrast_part + 0.25 * brightness_part + 0.50 * sharpness_part)
    if quality_issue == "BLANK":
        quality_score = min(15.0, raw_score) if std_val > 0.0 else 0.0
    elif quality_issue == "TOO_DARK":
        quality_score = min(30.0, raw_score * 0.6)
    elif quality_issue == "BLURRY":
        quality_score = min(
            35.0,
            raw_score * 0.5 + (lap_var / QUALITY_BLURRY_LAPLACIAN_THRESHOLD) * 15.0,
        )
    else:
        quality_score = min(100.0, max(0.0, raw_score))

    quality_flags = [QUALITY_ISSUE_MESSAGES_VI[quality_issue]] if quality_issue is not None else []

    return {
        "quality_issue": quality_issue,
        "quality_score": round(float(quality_score), 2),
        "quality_flags": quality_flags,
        "brightness_mean": round(mean_val, 2),
        "contrast_std": round(std_val, 2),
        "sharpness_laplacian_var": round(lap_var, 2),
    }


def compute_phash_64bit(bgr_image: np.ndarray) -> str:
    """
    Compute a 64-bit DCT perceptual hash (pHash) using OpenCV only (0 extra packages):
    resize 32x32 grayscale float32 -> 2D DCT -> top-left 8x8 low-frequency block ->
    compare against median of the 63 AC terms (excluding DC [0, 0]) -> 16-char lowercase hex.
    """
    gray = _to_grayscale(bgr_image)

    resized = cv2.resize(gray, (32, 32), interpolation=cv2.INTER_AREA).astype(np.float32)
    dct_block = cv2.dct(resized)
    dct_low = dct_block[:8, :8].flatten()
    ac_median = float(np.median(dct_low[1:]))

    hash_int = 0
    for val in dct_low:
        hash_int = (hash_int << 1) | (1 if float(val) > ac_median else 0)
    return f"{hash_int:016x}"


def hamming_distance_64bit(hex_a: str, hex_b: str) -> int:
    """Return Hamming distance (0..64) between two 16-char hexadecimal 64-bit pHash strings."""
    clean_a = (hex_a or "").strip().lower()
    clean_b = (hex_b or "").strip().lower()
    if len(clean_a) != 16 or len(clean_b) != 16:
        raise ValueError("64-bit pHash hex strings must be exactly 16 hex characters.")
    return (int(clean_a, 16) ^ int(clean_b, 16)).bit_count()



def _encode_clean_png_no_exif(bgr_image: np.ndarray) -> bytes:
    """Re-encode BGR image into clean RGB PNG bytes with 0 EXIF/GPS/XMP/Software chunks."""
    ok, encoded = cv2.imencode(".png", bgr_image, [cv2.IMWRITE_PNG_COMPRESSION, 1])
    if ok:
        return encoded.tobytes()
    rgb = cv2.cvtColor(bgr_image, cv2.COLOR_BGR2RGB)
    pil_img = Image.fromarray(rgb, mode="RGB")
    buf = io.BytesIO()
    pil_img.save(buf, format="PNG", compress_level=1)
    return buf.getvalue()


def _encode_clean_original_no_exif(
    bgr_image: np.ndarray,
    fmt: Literal["webp", "png"] = "webp",
) -> tuple[bytes, str]:
    """
    Encode the UNREDACTED pixel buffer into crisp WebP (q=92) or PNG with 0 EXIF/GPS/XMP/tEXt
    chunks for `SUPER_ADMIN`-only private storage in `atelier-documents`.
    """
    if fmt == "png":
        return _encode_clean_png_no_exif(bgr_image), "image/png"
    ok, encoded = cv2.imencode(".webp", bgr_image, [cv2.IMWRITE_WEBP_QUALITY, 90])
    if ok:
        return encoded.tobytes(), "image/webp"
    rgb = cv2.cvtColor(bgr_image, cv2.COLOR_BGR2RGB)
    pil_img = Image.fromarray(rgb, mode="RGB")
    buf = io.BytesIO()
    pil_img.save(buf, format="WEBP", quality=92, method=1)
    return buf.getvalue(), "image/webp"



def _detect_faces_yunet_cpu(bgr_upright: np.ndarray) -> list[tuple[int, int, int, int]]:
    """
    Detect portrait face bounding boxes on CPU via OpenCV `cv2.FaceDetectorYN` +
    existing `app/preprocessing/models/face_detection_yunet_2023mar.onnx` (0 MB GPU VRAM).
    """
    global _YUNET_FACE_DETECTOR
    if not hasattr(cv2, "FaceDetectorYN") or not _YUNET_MODEL_PATH.is_file():
        return []

    h, w = bgr_upright.shape[:2]
    if h < 20 or w < 20:
        return []

    max_dim = max(w, h)
    if max_dim > 1280:
        scale = 1280.0 / float(max_dim)
        work_w = max(20, int(round(w * scale)))
        work_h = max(20, int(round(h * scale)))
        work_img = cv2.resize(bgr_upright, (work_w, work_h), interpolation=cv2.INTER_AREA)
    else:
        work_img = bgr_upright
        work_w, work_h = w, h

    inv_x = float(w) / float(work_w)
    inv_y = float(h) / float(work_h)

    faces_out: list[tuple[int, int, int, int]] = []
    with _YUNET_LOCK:
        try:
            if _YUNET_FACE_DETECTOR is None:
                _YUNET_FACE_DETECTOR = cv2.FaceDetectorYN.create(
                    str(_YUNET_MODEL_PATH),
                    "",
                    (work_w, work_h),
                    0.45,
                    0.3,
                    5000,
                )
            _YUNET_FACE_DETECTOR.setInputSize((work_w, work_h))
            _, raw_faces = _YUNET_FACE_DETECTOR.detect(work_img)
        except Exception as exc:
            logger.debug("YuNet CPU face detection skipped (%s)", exc)
            return []

    if raw_faces is None or len(raw_faces) == 0:
        return []

    for row in raw_faces:
        fx, fy, fw, fh = (float(row[0]), float(row[1]), float(row[2]), float(row[3]))
        if fw <= 2.0 or fh <= 2.0:
            continue
        pad_x = fw * 0.20
        pad_y = fh * 0.22
        x1 = max(0, min(w - 1, int(round((fx - pad_x) * inv_x))))
        y1 = max(0, min(h - 1, int(round((fy - pad_y) * inv_y))))
        x2 = max(0, min(w - 1, int(round((fx + fw + pad_x) * inv_x))))
        y2 = max(0, min(h - 1, int(round((fy + fh + pad_y) * inv_y))))
        if x2 > x1 and y2 > y1:
            faces_out.append((x1, y1, x2, y2))
    return faces_out



def _apply_gaussian_blur_privacy_box(
    image: np.ndarray,
    box: tuple[int, int, int, int],
    *,
    sigma: float,
    pad_x_left: int = 4,
    pad_x_right: int = 4,
    pad_y: int = 4,
    overlay_color: tuple[int, int, int] = (0, 0, 0),
) -> tuple[int, int, int, int] | None:
    """
    Apply true high-intensity OpenCV `cv2.GaussianBlur` (`sigma >= 28.0`) STRICTLY inside
    the target ROI and paint an opaque privacy shield overlay over the redacted slice so
    0% of sensitive pixels are recoverable and zero blur bleeds into adjacent whitelisted text.
    """
    h, w = image.shape[:2]
    x1, y1, x2, y2 = box
    rx1 = max(0, min(w - 1, int(x1) - pad_x_left))
    ry1 = max(0, min(h - 1, int(y1) - pad_y))
    rx2 = max(0, min(w - 1, int(x2) + pad_x_right))
    ry2 = max(0, min(h - 1, int(y2) + pad_y))
    if rx2 <= rx1 or ry2 <= ry1:
        return None

    roi = image[ry1 : ry2 + 1, rx1 : rx2 + 1]
    if roi.size > 0:
        eff_sigma = max(28.0, float(sigma))
        blurred_roi = cv2.GaussianBlur(roi, (0, 0), sigmaX=eff_sigma, sigmaY=eff_sigma)
        image[ry1 : ry2 + 1, rx1 : rx2 + 1] = blurred_roi
    cv2.rectangle(image, (rx1, ry1), (rx2, ry2), overlay_color, thickness=-1)
    return (rx1, ry1, rx2, ry2)


def _detect_tryvibe_soft_receipt_geometric_fallback(
    upright_bgr: np.ndarray,
    entries: list[dict[str, Any]],
    existing_targets: Sequence[dict[str, Any]],
    qr_verify_tokens: Sequence[str],
) -> tuple[bool, list[dict[str, Any]]]:
    """
    Structured TryVibe Soft-Receipt Geometric Fallback (100% CPU OpenCV, 0 MB GPU VRAM).
    Detects TryVibe soft receipts (`BIÊN LAI BÁN HÀNG & CHỨNG TỪ THANH TOÁN` /
    `THÔNG TIN KHÁCH HÀNG` ... `CHI TIẾT ĐƠN HÀNG`) via OCR anchors and/or visual
    warm-cream paper + beige table header bands, and returns exact geometric PII
    redaction boxes for any Customer Info rows (`PHONE`, `ADDRESS`, `EMAIL`) missed
    by OCR (e.g. zoomed-out low-res screenshots like 286x395 where text is 3-4px tall).
    Preserves Order No, Receipt No, Payment Method/PAID, Item Details, Totals, QR & Red Stamp.
    """
    if upright_bgr is None or upright_bgr.size == 0 or upright_bgr.ndim < 3:
        return False, []

    h, w = upright_bgr.shape[:2]
    if h < 120 or w < 120:
        return False, []

    # 1. Check OCR / QR anchors
    cust_hdr_box: tuple[int, int, int, int] | None = None
    items_hdr_box: tuple[int, int, int, int] | None = None
    has_strong_tryvibe_ocr = bool(qr_verify_tokens)
    has_fuzzy_tryvibe_brand = False
    fuzzy_brand_y: int | None = None

    for entry in entries:
        folded = entry["folded"]
        xyxy = entry["xyxy"]
        if _TRYVIBE_CUST_SECTION_HDR_RE.search(folded):
            has_strong_tryvibe_ocr = True
            if xyxy is not None and cust_hdr_box is None:
                cust_hdr_box = xyxy
        if _TRYVIBE_ITEMS_SECTION_HDR_RE.search(folded):
            has_strong_tryvibe_ocr = True
            if xyxy is not None and items_hdr_box is None:
                items_hdr_box = xyxy
        if _TRYVIBE_RECEIPT_TITLE_RE.search(folded) or "tryvibe fashion" in folded:
            has_strong_tryvibe_ocr = True
        if _TRYVIBE_FUZZY_BRAND_RE.search(folded):
            has_fuzzy_tryvibe_brand = True
            if xyxy is not None and (fuzzy_brand_y is None or xyxy[1] < fuzzy_brand_y):
                fuzzy_brand_y = xyxy[1]

    # 2. Detect visual TryVibe warm-cream paper & beige table header bands (THÔNG TIN KHÁCH HÀNG & CHI TIẾT ĐƠN HÀNG)
    visual_cust_band: tuple[int, int] | None = None
    visual_items_band: tuple[int, int] | None = None
    visual_table_x: tuple[int, int] | None = None
    paper_box: tuple[int, int, int, int] | None = None

    b_ch, g_ch, r_ch = cv2.split(upright_bgr)
    warm_cream = ((r_ch.astype(np.int16) - b_ch.astype(np.int16)) >= 8) & (r_ch > 195) & (g_ch > 185) & (b_ch > 155)
    if float(warm_cream.mean()) >= 0.15:
        k = max(3, int(round(min(w, h) * 0.02)) | 1)
        closed = cv2.morphologyEx(
            warm_cream.astype(np.uint8) * 255,
            cv2.MORPH_CLOSE,
            np.ones((k, k), dtype=np.uint8),
        )
        num_labels, _, stats, _ = cv2.connectedComponentsWithStats(closed)
        best_paper: tuple[int, int, int, int, int] | None = None
        for lbl in range(1, num_labels):
            px, py, pw, ph, area = (int(v) for v in stats[lbl])
            if pw >= w * 0.45 and ph >= h * 0.55 and ph > pw * 0.85:
                if best_paper is None or area > best_paper[0]:
                    best_paper = (area, px, py, pw, ph)

        if best_paper is not None:
            _, px, py, pw, ph = best_paper
            paper_box = (px, py, px + pw, py + ph)
            sub = upright_bgr[py : py + ph, px : px + pw]
            sb, _, sr = cv2.split(sub)
            ix1, ix2 = int(pw * 0.14), int(pw * 0.86)
            if ix2 > ix1 + 10:
                core_diff = sr[:, ix1:ix2].astype(np.int16) - sb[:, ix1:ix2].astype(np.int16)
                hdr_mask = (core_diff >= 13) & (sr[:, ix1:ix2] >= 200) & (sb[:, ix1:ix2] <= 232)
                row_score = hdr_mask.mean(axis=1)
                min_band_h = max(3, int(ph * 0.012))

                def _find_runs(scores: np.ndarray, start: int, end: int, min_len: int) -> list[tuple[int, int]]:
                    runs: list[tuple[int, int]] = []
                    run_start: int | None = None
                    for pos in range(start, end):
                        if scores[pos] >= 0.45 and run_start is None:
                            run_start = pos
                        elif scores[pos] < 0.45 and run_start is not None:
                            if pos - run_start >= min_len:
                                runs.append((run_start, pos))
                            run_start = None
                    if run_start is not None and end - run_start >= min_len:
                        runs.append((run_start, end))
                    return runs

                bands = _find_runs(row_score, 0, ph, min_band_h)

                cust_rel = next(((a, b_) for a, b_ in bands if 0.22 <= a / ph <= 0.36), None)
                items_rel = next(
                    (
                        (a, b_)
                        for a, b_ in bands
                        if cust_rel is not None
                        and a > cust_rel[1] + ph * 0.08
                        and 0.38 <= a / ph <= 0.56
                    ),
                    None,
                )
                if cust_rel is not None and items_rel is not None:
                    visual_cust_band = (py + cust_rel[0], py + cust_rel[1])
                    visual_items_band = (py + items_rel[0], py + items_rel[1])
                    ba, bb = cust_rel
                    band_diff = (sr[ba:bb, :].astype(np.int16) - sb[ba:bb, :].astype(np.int16)) >= 13
                    col_runs = _find_runs(band_diff.mean(axis=0), int(pw * 0.09), int(pw * 0.91), 1)
                    best_run = max(col_runs, key=lambda r: r[1] - r[0], default=None)
                    if best_run is not None and (best_run[1] - best_run[0]) >= pw * 0.60:
                        visual_table_x = (px + best_run[0], px + best_run[1])
                    else:
                        visual_table_x = (px + int(round(pw * 0.115)), px + int(round(pw * 0.885)))

    has_visual_tryvibe_tables = (
        visual_cust_band is not None
        and visual_items_band is not None
        and visual_table_x is not None
    )
    has_ocr_tryvibe_tables = (
        cust_hdr_box is not None
        and items_hdr_box is not None
        and items_hdr_box[1] > cust_hdr_box[3] + 16
    )

    # Confirm TryVibe soft-receipt identity strictly (prevents any false positives on garment photos!)
    fuzzy_brand_in_upper_paper = bool(
        has_fuzzy_tryvibe_brand
        and paper_box is not None
        and fuzzy_brand_y is not None
        and paper_box[1] <= fuzzy_brand_y <= paper_box[1] + int((paper_box[3] - paper_box[1]) * 0.35)
    )
    is_tryvibe_soft_receipt = bool(
        (has_strong_tryvibe_ocr and (has_visual_tryvibe_tables or has_ocr_tryvibe_tables))
        or (fuzzy_brand_in_upper_paper and has_visual_tryvibe_tables)
    )
    if not is_tryvibe_soft_receipt:
        return False, []

    # 3. Resolve Customer Info data table coordinates (prefer exact visual beige bands; fall back to OCR header boxes)
    if has_visual_tryvibe_tables and visual_cust_band and visual_items_band and visual_table_x:
        cust_data_top = visual_cust_band[1]
        items_top = visual_items_band[0]
        tx1, tx2 = visual_table_x
    elif has_ocr_tryvibe_tables and cust_hdr_box and items_hdr_box:
        cust_data_top = cust_hdr_box[3] + 2
        items_top = items_hdr_box[1] - 2
        valid_x2s = [e["xyxy"][2] for e in entries if e["xyxy"] is not None]
        tx1 = max(0, cust_hdr_box[0] - 4)
        tx2 = min(w - 1, max(valid_x2s) + 4) if valid_x2s else min(w - 1, int(round(w * 0.92)))
    else:
        return True, []

    span = items_top - cust_data_top
    tw = tx2 - tx1
    if span < 20 or tw < 80:
        return True, []

    # Check which of PHONE / ADDRESS / EMAIL are already covered inside the Customer Info table
    covered_in_table: set[str] = set()
    for target in existing_targets:
        region = str(target.get("region") or "")
        box = target.get("box")
        if region in ("PHONE", "ADDRESS", "EMAIL") and box is not None:
            _, by1, _, by2 = box
            b_cy = (by1 + by2) * 0.5
            if cust_data_top - 6 <= b_cy <= items_top + 4:
                covered_in_table.add(region)

    # Exact TryVibe Customer Information 4-row table geometry (Row 4 Payment Method / PAID stays untouched!):
    #   Row 1 (0.01..0.21): Khách hàng (left) | Số điện thoại (right half -> redact right 34% value zone)
    #   Row 2 (0.21..0.42): Địa chỉ (left 20%) | Address value (right 78%)
    #   Row 3 (0.42..0.63): Email nhận chứng từ (left 24%) | Email value (right 75%)
    geometric_rows: tuple[tuple[str, float, float, float], ...] = (
        ("PHONE", 0.66, 0.01, 0.21),
        ("ADDRESS", 0.22, 0.21, 0.42),
        ("EMAIL", 0.25, 0.42, 0.63),
    )

    fallback_targets: list[dict[str, Any]] = []
    for region, x_start_frac, y_start_frac, y_end_frac in geometric_rows:
        if region in covered_in_table:
            continue
        rx1 = max(0, min(w - 2, int(round(tx1 + tw * x_start_frac))))
        rx2 = max(rx1 + 4, min(w - 1, tx2 - 1))
        ry1 = max(0, min(h - 2, int(round(cust_data_top + span * y_start_frac))))
        ry2 = max(ry1 + 3, min(h - 1, int(round(cust_data_top + span * y_end_frac))))
        fallback_targets.append(
            {
                "box": (rx1, ry1, rx2, ry2),
                "region": region,
                "partial_prefix": False,
                "entry_idx": None,
                "exact_bounds": True,
            }
        )

    return True, fallback_targets


