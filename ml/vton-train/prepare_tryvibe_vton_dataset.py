#!/usr/bin/env python3
"""
TryVibe Fashion Atelier — Zero-PII Self-Hosted VTON Dataset Builder.

Builds a clean, standardized Virtual Try-On dataset ready for:
  - Local 4 GB VRAM SegFormer-B0 clothing parser fine-tuning (`train_segformer_local_4gb.py`)
  - Colab/Kaggle T4 (0đ) or RTX 4090 CatVTON Self-Attention LoRA (`train_catvton_lora.py`)

Standard Output Layout:
  <output_dir>/
    train/
      person/
      garment/
      agnostic_mask/
      person_agnostic/
    val/
      person/
      garment/
      agnostic_mask/
      person_agnostic/
    metadata.jsonl
    dataset-manifest.json

CRITICAL INVARIANTS:
  - ZERO-PII GATE: Never reads, references, or exports `atelier-private-tryon`,
    `temp_user_images`, or any customer try-on upload. Aborts non-zero (exit 2)
    if any forbidden bucket, path, or PII pattern is encountered.
  - SOFT-EDGE LETTERBOX: Normalizes all images to `768x1024` (or `--width 512 --height 680`
    for 4 GB worker alignment) WITHOUT distorting aspect ratio.
  - 100% EXIF STRIP: Strips all EXIF/XMP/ICC metadata via Pillow pixel reconstruction.
  - D: DRIVE HYGIENE: Defaults to `<repo>/.project-data/vton-train/` (never writes to `C:`).
  - ZERO-TORCH DRY-RUN: `--dry-run` verifies real TryVibe assets on disk and writes a real
    verified mini-dataset & manifest using ONLY stdlib + Pillow + OpenCV + NumPy.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import importlib.util
import json
import os
import random
import re
import shutil
import sys
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import cv2
import numpy as np
from PIL import Image, ImageOps

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from zero_pii_guard import (  # noqa: E402
    ALLOWED_PUBLIC_SOURCES,
    DEFAULT_VTON_TRAIN_ROOT,
    REPO_ROOT,
    ZeroPIIViolationError,
    assert_path_zero_pii,
    assert_record_zero_pii,
    ensure_d_drive_safe_output,
    run_self_test as run_zero_pii_self_test,
    scan_directory_zero_pii,
)

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")

IMAGE_EXTENSIONS: frozenset[str] = frozenset({".webp", ".png", ".jpg", ".jpeg"})

DEFAULT_SEASONS_VITRINE_DIR = (
    REPO_ROOT / "apps" / "storefront" / "public" / "images" / "seasons-vitrine"
)
DEFAULT_TRYON_MODELS_DIR = (
    REPO_ROOT / "apps" / "storefront" / "public" / "images" / "tryon-models"
)
DEFAULT_SEEDS_CANDIDATES: tuple[Path, ...] = (
    REPO_ROOT / "infra" / "seeds" / "assets" / "processed",
    REPO_ROOT / "infra" / "seeds" / "real-assets-cache" / "processed",
)
DEFAULT_MINIO_ROOT = REPO_ROOT / ".local-minio"
DEFAULT_CUSTOM_PAIRS_DIR = DEFAULT_VTON_TRAIN_ROOT / "custom-pairs"
DEFAULT_OUTPUT_DIR = DEFAULT_VTON_TRAIN_ROOT / "dataset"
DEFAULT_DRY_RUN_OUTPUT_DIR = DEFAULT_VTON_TRAIN_ROOT / "dry-run-dataset"

# Unified TryVibe garment category taxonomy (matches SegFormer-B0 & CatVTON conditioning)
VALID_CATEGORIES: tuple[str, ...] = ("UPPER", "LOWER", "OVERALL", "OUTERWEAR", "AO_DAI")

SLOT_TO_CATEGORY: dict[str, str] = {
    "TOP": "UPPER",
    "UPPER": "UPPER",
    "UPPER_BODY": "UPPER",
    "BOTTOM": "LOWER",
    "LOWER": "LOWER",
    "LOWER_BODY": "LOWER",
    "ONE_PIECE": "OVERALL",
    "DRESS": "OVERALL",
    "DRESSES": "OVERALL",
    "OVERALL": "OVERALL",
    "OUTERWEAR": "OUTERWEAR",
    "COAT": "OUTERWEAR",
    "JACKET": "OUTERWEAR",
    "AO_DAI": "AO_DAI",
}


@dataclass(frozen=True)
class CandidateSample:
    sample_key: str
    source: str
    category: str
    product_slug: str
    person_path: Path
    garment_path: Path
    mask_path: Path | None = None
    agnostic_image_path: Path | None = None
    parse_agnostic_path: Path | None = None
    parse_v3_path: Path | None = None
    color_key: str = "default"
    fabric_note: str = ""
    is_public_benchmark: bool = False
    is_variant: bool = False


def infer_category_from_slug(slug: str, slot_hint: str | None = None) -> str | None:
    """Map TryVibe product slug / slot key to canonical VTON garment category."""
    low = slug.lower()
    if "ao-dai" in low or "aodai" in low:
        return "AO_DAI"
    if slot_hint:
        upper_slot = slot_hint.upper().strip()
        if upper_slot == "ACCESSORY":
            return None
        if upper_slot in SLOT_TO_CATEGORY:
            return SLOT_TO_CATEGORY[upper_slot]
    if any(
        k in low
        for k in (
            "khan-",
            "tui-",
            "hop-",
            "packaging",
            "belt",
            "scarf",
            "vi-cam-tay",
            "clutch",
            "that-lung",
        )
    ):
        return None
    if any(k in low for k in ("blazer", "trench", "ao-khoac", "cardigan", "coat", "jacket")):
        return "OUTERWEAR"
    if any(k in low for k in ("dam-", "dress", "jumpsuit", "overall")):
        return "OVERALL"
    if any(k in low for k in ("quan-", "chan-vay", "skirt", "pant", "trouser", "culotte")):
        return "LOWER"
    if any(k in low for k in ("ao-", "shirt", "blouse", "polo", "sweater", "top", "knit")):
        return "UPPER"
    return "UPPER"


def load_rgb_strip_exif(path: Path) -> np.ndarray:
    """Load an image via Pillow, apply EXIF orientation, and return clean RGB uint8 array (EXIF stripped)."""
    assert_path_zero_pii(path, context="load_rgb_strip_exif")
    with Image.open(path) as img:
        oriented = ImageOps.exif_transpose(img)
        if oriented.mode in ("RGBA", "LA") or (oriented.mode == "P" and "transparency" in oriented.info):
            rgba = oriented.convert("RGBA")
            # Composite alpha onto pure studio white (#FFFFFF) to match CatVTON inference conditioning
            bg = Image.new("RGBA", rgba.size, (255, 255, 255, 255))
            rgb = Image.alpha_composite(bg, rgba).convert("RGB")
        else:
            rgb = oriented.convert("RGB")
        arr = np.asarray(rgb, dtype=np.uint8).copy()
    return arr


def load_mask_strip_exif(path: Path) -> np.ndarray:
    """Load a grayscale mask via Pillow, orient cleanly, and return uint8 0..255 array."""
    assert_path_zero_pii(path, context="load_mask_strip_exif")
    with Image.open(path) as img:
        oriented = ImageOps.exif_transpose(img)
        if oriented.mode == "RGBA":
            # Prefer alpha channel if RGB is flat, otherwise luminance
            rgba = np.asarray(oriented, dtype=np.uint8)
            rgb_std = float(rgba[:, :, :3].std())
            alpha_std = float(rgba[:, :, 3].std())
            gray = rgba[:, :, 3] if (alpha_std > 1.0 and rgb_std < 1.0) else np.asarray(oriented.convert("L"), dtype=np.uint8)
        else:
            gray = np.asarray(oriented.convert("L"), dtype=np.uint8)
    return gray.copy()


def save_clean_image_no_exif(arr: np.ndarray, dest: Path, mode: str = "RGB") -> bytes:
    """
    Save an image reconstructed from raw pixel array so ZERO EXIF/XMP/ICC metadata can survive.
    Returns exact written bytes for deterministic SHA-256 hashing.
    """
    dest.parent.mkdir(parents=True, exist_ok=True)
    clean_img = Image.fromarray(arr, mode=mode)
    # Explicit empty metadata save
    ext = dest.suffix.lower()
    if ext == ".png":
        clean_img.save(dest, format="PNG", optimize=True)
    elif ext == ".webp":
        clean_img.save(dest, format="WEBP", quality=94, method=4)
    else:
        clean_img.save(dest, format="JPEG", quality=95, subsampling=0)
    return dest.read_bytes()


def soft_edge_letterbox_rgb(
    image_rgb: np.ndarray,
    target_width: int,
    target_height: int,
) -> tuple[np.ndarray, dict[str, int]]:
    """
    Resize RGB image to fit inside (target_width, target_height) preserving aspect ratio 100%,
    and pad with soft edge-replicated + Gaussian-blurred margins (zero aspect distortion,
    zero harsh black bars).
    """
    src_h, src_w = image_rgb.shape[:2]
    scale = min(target_width / float(src_w), target_height / float(src_h))
    new_w = max(1, int(round(src_w * scale)))
    new_h = max(1, int(round(src_h * scale)))

    interp = cv2.INTER_AREA if scale < 1.0 else cv2.INTER_LANCZOS4
    resized = cv2.resize(image_rgb, (new_w, new_h), interpolation=interp)

    pad_left = (target_width - new_w) // 2
    pad_right = target_width - new_w - pad_left
    pad_top = (target_height - new_h) // 2
    pad_bottom = target_height - new_h - pad_top

    if pad_left == 0 and pad_right == 0 and pad_top == 0 and pad_bottom == 0:
        meta = {
            "src_w": src_w,
            "src_h": src_h,
            "resized_w": new_w,
            "resized_h": new_h,
            "pad_left": 0,
            "pad_top": 0,
        }
        return resized, meta

    replicated = cv2.copyMakeBorder(
        resized,
        pad_top,
        pad_bottom,
        pad_left,
        pad_right,
        borderType=cv2.BORDER_REPLICATE,
    )
    # Softly blur the replicated canvas and smoothly composite the crisp center image back
    blur_k = max(15, (min(target_width, target_height) // 24) | 1)
    soft_bg = cv2.GaussianBlur(replicated, (blur_k, blur_k), sigmaX=0)

    # Blend slightly with average edge color so background stays clean studio-like
    border_pixels = np.concatenate(
        [
            resized[0, :, :],
            resized[-1, :, :],
            resized[:, 0, :],
            resized[:, -1, :],
        ],
        axis=0,
    )
    mean_edge = np.median(border_pixels, axis=0).astype(np.float32)
    soft_bg = np.clip(soft_bg.astype(np.float32) * 0.65 + mean_edge * 0.35, 0, 255).astype(np.uint8)

    # Place sharp resized image in center with 4px soft feather along padded seams
    canvas = soft_bg.copy()
    canvas[pad_top : pad_top + new_h, pad_left : pad_left + new_w] = resized

    seam_px = 4
    if pad_left >= seam_px:
        for i in range(seam_px):
            alpha = (i + 1) / float(seam_px + 1)
            col = pad_left + i
            canvas[pad_top : pad_top + new_h, col] = (
                alpha * resized[:, i] + (1.0 - alpha) * soft_bg[pad_top : pad_top + new_h, col]
            ).astype(np.uint8)
    if pad_right >= seam_px:
        for i in range(seam_px):
            alpha = (i + 1) / float(seam_px + 1)
            col = pad_left + new_w - 1 - i
            canvas[pad_top : pad_top + new_h, col] = (
                alpha * resized[:, new_w - 1 - i]
                + (1.0 - alpha) * soft_bg[pad_top : pad_top + new_h, col]
            ).astype(np.uint8)

    meta = {
        "src_w": src_w,
        "src_h": src_h,
        "resized_w": new_w,
        "resized_h": new_h,
        "pad_left": pad_left,
        "pad_top": pad_top,
    }
    return canvas, meta


def letterbox_mask(
    mask_gray: np.ndarray,
    target_width: int,
    target_height: int,
) -> np.ndarray:
    """Aspect-preserving zero-padded letterbox for masks (pixel-aligned with soft_edge_letterbox_rgb)."""
    src_h, src_w = mask_gray.shape[:2]
    scale = min(target_width / float(src_w), target_height / float(src_h))
    new_w = max(1, int(round(src_w * scale)))
    new_h = max(1, int(round(src_h * scale)))

    resized = cv2.resize(mask_gray, (new_w, new_h), interpolation=cv2.INTER_LINEAR)
    pad_left = (target_width - new_w) // 2
    pad_right = target_width - new_w - pad_left
    pad_top = (target_height - new_h) // 2
    pad_bottom = target_height - new_h - pad_top

    padded = cv2.copyMakeBorder(
        resized,
        pad_top,
        pad_bottom,
        pad_left,
        pad_right,
        borderType=cv2.BORDER_CONSTANT,
        value=0,
    )
    binary = (padded >= 127).astype(np.uint8) * 255
    return binary


def detect_skin_and_face_protect_mask(
    person_rgb: np.ndarray,
    category: str | None = None,
) -> np.ndarray:
    """
    Lightweight HSV+YCrCb skin & upper-head protector so automatic GrabCut fallback
    never masks out the model's face/head/chin when generating initial agnostic masks.
    Tightens chin/jaw safety zone specifically for AO_DAI and OVERALL silhouettes.
    """
    h, w = person_rgb.shape[:2]
    ycrcb = cv2.cvtColor(person_rgb, cv2.COLOR_RGB2YCrCb)
    skin = cv2.inRange(ycrcb, np.array([40, 133, 77], dtype=np.uint8), np.array([255, 175, 132], dtype=np.uint8))

    tight_collar_cat = (category or "").upper() in ("AO_DAI", "OVERALL")
    head_bottom_frac = 0.21 if tight_collar_cat else 0.19
    face_neck_bottom_frac = 0.29 if tight_collar_cat else 0.25

    # Protect top head band (central 56% width)
    head_zone = np.zeros((h, w), dtype=np.uint8)
    head_zone[0 : int(h * head_bottom_frac), int(w * 0.22) : int(w * 0.78)] = 255

    # Keep skin in upper face/chin/neck band
    face_neck_band = np.zeros((h, w), dtype=np.uint8)
    face_neck_band[0 : int(h * face_neck_bottom_frac), int(w * 0.24) : int(w * 0.76)] = 255
    face_skin = cv2.bitwise_and(skin, face_neck_band)

    if tight_collar_cat:
        # Extend a safe chin/jaw margin strictly below detected face skin so high AO_DAI collars
        # or mask dilation never eat upward into the model's chin/mouth/face.
        ys, xs = np.where(face_skin > 0)
        if len(ys) > 0:
            fy1, fy2 = int(ys.min()), int(ys.max())
            fx1, fx2 = int(xs.min()), int(xs.max())
            face_h = max(1, fy2 - fy1 + 1)
            face_w = max(1, fx2 - fx1 + 1)
            chin_margin = max(8, int(round(face_h * 0.22)))
            jaw_pad_x = max(4, int(round(face_w * 0.10)))
            cv2.rectangle(
                face_skin,
                (max(0, fx1 - jaw_pad_x), fy1),
                (min(w - 1, fx2 + jaw_pad_x), min(h - 1, fy2 + chin_margin)),
                255,
                thickness=-1,
            )

    protect = cv2.bitwise_or(head_zone, face_skin)
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (11, 11) if tight_collar_cat else (9, 9))
    protect = cv2.morphologyEx(protect, cv2.MORPH_CLOSE, kernel)
    if tight_collar_cat:
        protect = cv2.dilate(protect, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7)), iterations=1)
    return protect


_SEGFORMER_SESSION_CACHE: dict[str, Any] = {}


def _get_segformer_session(onnx_path: Path) -> Any:
    key = str(onnx_path.resolve())
    sess = _SEGFORMER_SESSION_CACHE.get(key)
    if sess is None:
        import onnxruntime as ort  # type: ignore[import-not-found]

        sess = ort.InferenceSession(key, providers=["CPUExecutionProvider"])
        _SEGFORMER_SESSION_CACHE[key] = sess
    return sess


def predict_segformer_labels(
    person_rgb: np.ndarray,
    onnx_path: Path | None,
) -> tuple[np.ndarray, int] | None:
    """Run SegFormer ONNX (18-class ATR B2 or 8-class TryVibe B0) and return `(pred_full_u8, num_classes)`."""
    if onnx_path is None or not onnx_path.exists() or importlib.util.find_spec("onnxruntime") is None:
        return None

    h, w = person_rgb.shape[:2]
    sess = _get_segformer_session(onnx_path)
    inp_meta = sess.get_inputs()[0]
    input_name = inp_meta.name
    inp_shape = inp_meta.shape
    # Detect model input HxW (384x512 for B0, 512x512 for B2 ATR)
    target_h = int(inp_shape[2]) if len(inp_shape) >= 4 and isinstance(inp_shape[2], int) else 512
    target_w = int(inp_shape[3]) if len(inp_shape) >= 4 and isinstance(inp_shape[3], int) else 384

    inp = cv2.resize(person_rgb, (target_w, target_h), interpolation=cv2.INTER_LINEAR).astype(np.float32) / 255.0
    mean = np.array([0.485, 0.456, 0.406], dtype=np.float32)
    std = np.array([0.229, 0.224, 0.225], dtype=np.float32)
    inp = ((inp - mean) / std).transpose(2, 0, 1)[None, ...]

    logits = sess.run(None, {input_name: inp})[0]  # [1, C, H', W']
    num_classes = int(logits.shape[1])
    pred = np.argmax(logits[0], axis=0).astype(np.uint8)
    pred_full = cv2.resize(pred, (w, h), interpolation=cv2.INTER_NEAREST)
    return pred_full, num_classes


def build_face_chin_protection_mask(
    pred_full: np.ndarray,
    *,
    num_classes: int,
    category: str,
) -> np.ndarray:
    """
    Build a strict head/face/hair/hat/sunglasses protection mask from SegFormer class predictions.
    For `AO_DAI` and `OVERALL` (high collars / necklines close to the jawline), adds an explicit
    chin/jaw safety margin below the Face bounding box so morphological closing and training
    dilation NEVER eat into the model's chin, mouth, or face.
    """
    h, w = pred_full.shape[:2]
    cat_upper = (category or "").upper()
    tight_collar_cat = cat_upper in ("AO_DAI", "OVERALL")

    if num_classes >= 18:
        # 18-class ATR: 1=Hat, 2=Hair, 3=Sunglasses, 11=Face
        face_only = (pred_full == 11).astype(np.uint8) * 255
        protect = np.isin(pred_full, [1, 2, 3, 11]).astype(np.uint8) * 255
    else:
        # 8-class TryVibe B0: 1=FACE
        face_only = (pred_full == 1).astype(np.uint8) * 255
        protect = face_only.copy()

    # Always dilate protected head/face/hair pixels gently so mask edges never bleed onto skin/hair
    dil_k = (9, 9) if tight_collar_cat else (5, 5)
    protect = cv2.dilate(protect, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, dil_k), iterations=1)

    ys, xs = np.where(face_only > 0)
    if len(ys) > 0:
        fy1, fy2 = int(ys.min()), int(ys.max())
        fx1, fx2 = int(xs.min()), int(xs.max())
        face_h = max(1, fy2 - fy1 + 1)
        face_w = max(1, fx2 - fx1 + 1)
        if tight_collar_cat:
            # Explicit chin/jaw guard below Face bbox to prevent AO_DAI high-collar / OVERALL mask bleed
            chin_margin = max(8, int(round(face_h * 0.22)))
            jaw_pad_x = max(4, int(round(face_w * 0.12)))
            cv2.rectangle(
                protect,
                (max(0, fx1 - jaw_pad_x), fy1),
                (min(w - 1, fx2 + jaw_pad_x), min(h - 1, fy2 + chin_margin)),
                255,
                thickness=-1,
            )
        else:
            # Mild chin safety buffer for UPPER/OUTERWEAR
            chin_margin = max(4, int(round(face_h * 0.08)))
            jaw_pad_x = max(2, int(round(face_w * 0.05)))
            cv2.rectangle(
                protect,
                (max(0, fx1 - jaw_pad_x), max(0, fy2 - 2)),
                (min(w - 1, fx2 + jaw_pad_x), min(h - 1, fy2 + chin_margin)),
                255,
                thickness=-1,
            )

    return (protect >= 127).astype(np.uint8) * 255


def apply_segformer_category_mask(
    pred_full: np.ndarray,
    *,
    num_classes: int,
    category: str,
) -> np.ndarray | None:
    """Convert SegFormer label map into a clean binary garment agnostic mask with strict face/chin protection."""
    h, w = pred_full.shape[:2]
    if num_classes >= 18:
        # mattmdjaga/segformer_b2_clothes (18-class ATR):
        # 1=Hat, 2=Hair, 3=Sunglasses, 4=Upper-clothes, 5=Skirt, 6=Pants, 7=Dress,
        # 8=Belt, 11=Face, 12=L-leg, 13=R-leg, 14=L-arm, 15=R-arm
        cat_to_ids_18: dict[str, set[int]] = {
            "UPPER": {4},
            "LOWER": {5, 6},
            "OVERALL": {4, 5, 6, 7},
            "OUTERWEAR": {4, 7},
            "AO_DAI": {4, 5, 6, 7},
        }
        target_ids = cat_to_ids_18.get(category, {4})
        mask = np.isin(pred_full, list(target_ids)).astype(np.uint8) * 255
    else:
        # Label IDs matching train_segformer_local_4gb.py:
        # 0=BACKGROUND, 1=FACE, 2=ARMS, 3=UPPER, 4=LOWER, 5=OVERALL, 6=OUTERWEAR, 7=AO_DAI
        cat_to_ids_8: dict[str, set[int]] = {
            "UPPER": {3},
            "LOWER": {4},
            "OVERALL": {3, 4, 5},
            "OUTERWEAR": {3, 6},
            "AO_DAI": {3, 4, 5, 7},
        }
        target_ids = cat_to_ids_8.get(category, {3})
        mask = np.isin(pred_full, list(target_ids)).astype(np.uint8) * 255

    face_protect = build_face_chin_protection_mask(pred_full, num_classes=num_classes, category=category)
    mask = cv2.bitwise_and(mask, cv2.bitwise_not(face_protect))

    # Reject severely under-segmented masks so caller can fall back cleanly
    if float(np.count_nonzero(mask >= 127)) / float(h * w) < 0.035:
        return None
    k_close = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, k_close)
    # Re-apply strict face/chin protection AFTER morphological closing so face/chin pixels stay strictly 0
    mask = cv2.bitwise_and(mask, cv2.bitwise_not(face_protect))
    if float(np.count_nonzero(mask >= 127)) / float(h * w) < 0.030:
        return None
    return (mask >= 127).astype(np.uint8) * 255


def generate_mask_segformer_onnx(
    person_rgb: np.ndarray,
    category: str,
    onnx_path: Path,
    *,
    precomputed_pred: tuple[np.ndarray, int] | None = None,
) -> np.ndarray | None:
    """Optional SegFormer ONNX inference (supports both 8-class TryVibe B0 and 18-class ATR B2)."""
    pred_pack = precomputed_pred if precomputed_pred is not None else predict_segformer_labels(person_rgb, onnx_path)
    if pred_pack is None:
        return None
    pred_full, num_classes = pred_pack
    return apply_segformer_category_mask(pred_full, num_classes=num_classes, category=category)


def validate_human_person_sample(
    person_rgb: np.ndarray,
    *,
    onnx_path: Path | None = None,
    category: str | None = None,
    precomputed_pred: tuple[np.ndarray, int] | None = None,
    mask_u8: np.ndarray | None = None,
    min_human_ratio: float = 0.010,
    min_cloth_ratio: float = 0.035,
    max_cloth_ratio: float = 0.74,
) -> tuple[bool, dict[str, Any]]:
    """
    Human-Only Quality Gate: rejects hanger / flat-lay / ghost-mannequin / blank shots that
    have no real human model (no Face=11, Hair=2, Arms=14/15, Legs=12/13) or invalid clothing
    area ratio outside `[min_cloth_ratio, max_cloth_ratio]` (default `[0.035, 0.74]`) from
    entering train/ or val/ `person/` slots.

    Uses SegFormer-B2 (18-class ATR) or SegFormer-B0 (8-class) ONNX when available, and falls back
    to a fast YCrCb+HSV upper-head/limb skin + foreground clothing + portrait aspect heuristic
    when ONNX is absent.
    """
    if person_rgb.ndim != 3 or person_rgb.shape[2] != 3:
        return False, {
            "passed": False,
            "method": "geometry_check",
            "reason": "invalid_image_channels",
            "metrics": {},
        }

    h, w = person_rgb.shape[:2]
    if h < 64 or w < 64:
        return False, {
            "passed": False,
            "method": "geometry_check",
            "reason": "image_too_small",
            "metrics": {"width": w, "height": h},
        }

    pixel_std = float(person_rgb.std())
    if pixel_std < 6.0:
        return False, {
            "passed": False,
            "method": "geometry_check",
            "reason": "blank_or_low_variance_image",
            "metrics": {"pixel_std": round(pixel_std, 4), "width": w, "height": h},
        }

    total_px = float(max(1, h * w))
    mask_cov: float | None = None
    if mask_u8 is not None:
        m_aligned = (
            cv2.resize(mask_u8, (w, h), interpolation=cv2.INTER_NEAREST)
            if mask_u8.shape[:2] != (h, w)
            else mask_u8
        )
        mask_cov = float(np.count_nonzero(m_aligned >= 127)) / total_px

    pred_pack = precomputed_pred if precomputed_pred is not None else predict_segformer_labels(person_rgb, onnx_path)
    if pred_pack is not None:
        pred_full, num_classes = pred_pack
        seg_total_px = float(max(1, pred_full.size))
        if num_classes >= 18:
            # 18-class ATR: 2=Hair, 4=Upper, 5=Skirt, 6=Pants, 7=Dress, 11=Face, 12/13=Legs, 14/15=Arms
            face_ratio = float(np.count_nonzero(pred_full == 11)) / seg_total_px
            hair_ratio = float(np.count_nonzero(pred_full == 2)) / seg_total_px
            arms_ratio = float(np.count_nonzero(np.isin(pred_full, [14, 15]))) / seg_total_px
            legs_ratio = float(np.count_nonzero(np.isin(pred_full, [12, 13]))) / seg_total_px
            cloth_ratio = float(np.count_nonzero(np.isin(pred_full, [4, 5, 6, 7]))) / seg_total_px
            head_ratio = face_ratio + hair_ratio
            limbs_ratio = arms_ratio + legs_ratio
            human_ratio = head_ratio + limbs_ratio

            has_human = (human_ratio >= min_human_ratio) and (
                head_ratio >= 0.005
                or limbs_ratio >= 0.008
                or (face_ratio >= 0.004 and limbs_ratio >= 0.004)
            )
            cloth_ok = min_cloth_ratio <= cloth_ratio <= max_cloth_ratio
            mask_ok = mask_cov is None or (min_cloth_ratio <= mask_cov <= max_cloth_ratio)
            passed = has_human and cloth_ok and mask_ok
            if not has_human:
                reason = "segformer_no_human_face_hair_or_limbs"
            elif not cloth_ok:
                reason = (
                    "segformer_clothing_area_too_small"
                    if cloth_ratio < min_cloth_ratio
                    else "segformer_clothing_area_too_large_flatlay"
                )
            elif not mask_ok:
                reason = "mask_coverage_out_of_range"
            else:
                reason = "ok"
            return passed, {
                "passed": passed,
                "method": "segformer_b2_onnx",
                "reason": reason,
                "metrics": {
                    "face_ratio": round(face_ratio, 5),
                    "hair_ratio": round(hair_ratio, 5),
                    "arms_ratio": round(arms_ratio, 5),
                    "legs_ratio": round(legs_ratio, 5),
                    "human_ratio": round(human_ratio, 5),
                    "cloth_ratio": round(cloth_ratio, 5),
                    "mask_coverage": round(mask_cov, 5) if mask_cov is not None else None,
                    "category": category or "",
                },
            }

        # 8-class TryVibe B0: 1=FACE, 2=ARMS, 3..7=clothing
        face_ratio = float(np.count_nonzero(pred_full == 1)) / seg_total_px
        arms_ratio = float(np.count_nonzero(pred_full == 2)) / seg_total_px
        cloth_ratio = float(np.count_nonzero(np.isin(pred_full, [3, 4, 5, 6, 7]))) / seg_total_px
        human_ratio = face_ratio + arms_ratio
        has_human = (human_ratio >= min_human_ratio) and (face_ratio >= 0.004 or arms_ratio >= 0.008)
        cloth_ok = min_cloth_ratio <= cloth_ratio <= max_cloth_ratio
        mask_ok = mask_cov is None or (min_cloth_ratio <= mask_cov <= max_cloth_ratio)
        passed = has_human and cloth_ok and mask_ok
        if not has_human:
            reason = "segformer_b0_no_human_face_or_arms"
        elif not cloth_ok:
            reason = "segformer_b0_clothing_area_out_of_range"
        elif not mask_ok:
            reason = "mask_coverage_out_of_range"
        else:
            reason = "ok"
        return passed, {
            "passed": passed,
            "method": "segformer_b0_onnx",
            "reason": reason,
            "metrics": {
                "face_ratio": round(face_ratio, 5),
                "arms_ratio": round(arms_ratio, 5),
                "human_ratio": round(human_ratio, 5),
                "cloth_ratio": round(cloth_ratio, 5),
                "mask_coverage": round(mask_cov, 5) if mask_cov is not None else None,
                "category": category or "",
            },
        }

    # Heuristic fallback when ONNX is unavailable: portrait aspect + YCrCb/HSV skin cluster + torso foreground
    aspect_h_over_w = float(h) / float(max(1, w))
    if aspect_h_over_w < 0.72:
        return False, {
            "passed": False,
            "method": "heuristic_skin_portrait",
            "reason": "non_portrait_aspect_ratio",
            "metrics": {"aspect_h_over_w": round(aspect_h_over_w, 4), "width": w, "height": h},
        }

    ycrcb = cv2.cvtColor(person_rgb, cv2.COLOR_RGB2YCrCb)
    hsv = cv2.cvtColor(person_rgb, cv2.COLOR_RGB2HSV)
    skin_ycrcb = cv2.inRange(
        ycrcb,
        np.array([45, 133, 77], dtype=np.uint8),
        np.array([255, 175, 128], dtype=np.uint8),
    )
    skin_hsv_low = cv2.inRange(
        hsv,
        np.array([0, 22, 50], dtype=np.uint8),
        np.array([28, 195, 255], dtype=np.uint8),
    )
    skin_hsv_high = cv2.inRange(
        hsv,
        np.array([165, 22, 50], dtype=np.uint8),
        np.array([180, 195, 255], dtype=np.uint8),
    )
    skin_mask = cv2.bitwise_and(skin_ycrcb, cv2.bitwise_or(skin_hsv_low, skin_hsv_high))

    hy1, hy2 = int(h * 0.02), int(h * 0.34)
    hx1, hx2 = int(w * 0.22), int(w * 0.78)
    head_box = skin_mask[hy1:hy2, hx1:hx2]
    head_skin_px = int(np.count_nonzero(head_box))
    upper_head_skin_ratio = float(head_skin_px) / total_px
    head_box_skin_fill = float(head_skin_px) / float(max(1, head_box.size))

    # Limb zones (left/right arm flanks + lower legs)
    limb_zone = np.zeros((h, w), dtype=np.uint8)
    limb_zone[int(h * 0.28) : int(h * 0.72), int(w * 0.05) : int(w * 0.28)] = 255
    limb_zone[int(h * 0.28) : int(h * 0.72), int(w * 0.72) : int(w * 0.95)] = 255
    limb_zone[int(h * 0.68) : int(h * 0.96), int(w * 0.22) : int(w * 0.78)] = 255
    limb_skin_ratio = float(np.count_nonzero(cv2.bitwise_and(skin_mask, limb_zone))) / total_px
    total_skin_ratio = float(np.count_nonzero(skin_mask)) / total_px

    # Estimate torso clothing occupancy relative to studio border backdrop (or explicit mask)
    border_px = np.concatenate(
        [person_rgb[0, :, :], person_rgb[-1, :, :], person_rgb[:, 0, :], person_rgb[:, -1, :]],
        axis=0,
    )
    bg_color = np.median(border_px, axis=0).astype(np.int16)
    fg_dist = np.max(np.abs(person_rgb.astype(np.int16) - bg_color[None, None, :]), axis=2)
    body_fg = (fg_dist[int(h * 0.18) : int(h * 0.92), :] >= 18)
    body_cloth_ratio = float(np.count_nonzero(body_fg)) / total_px
    effective_cloth_ratio = mask_cov if mask_cov is not None else body_cloth_ratio

    haar_faces = 0
    try:
        cascade_path = Path(cv2.data.haarcascades) / "haarcascade_frontalface_default.xml"
        if cascade_path.is_file():
            gray = cv2.cvtColor(person_rgb, cv2.COLOR_RGB2GRAY)
            clf = cv2.CascadeClassifier(str(cascade_path))
            faces = clf.detectMultiScale(gray, scaleFactor=1.15, minNeighbors=4, minSize=(24, 24))
            haar_faces = int(len(faces))
    except Exception:
        haar_faces = 0

    has_head_skin = (upper_head_skin_ratio >= 0.006) and (0.032 <= head_box_skin_fill <= 0.85)
    has_limb_skin = (limb_skin_ratio >= 0.018) and (total_skin_ratio <= 0.60)
    has_human = (haar_faces >= 1) or has_head_skin or has_limb_skin
    cloth_ok = min_cloth_ratio <= effective_cloth_ratio <= max_cloth_ratio
    passed = has_human and cloth_ok
    if not has_human:
        reason = "heuristic_no_human_face_or_limbs"
    elif not cloth_ok:
        reason = "heuristic_clothing_area_out_of_range"
    else:
        reason = "ok"
    return passed, {
        "passed": passed,
        "method": "heuristic_skin_portrait",
        "reason": reason,
        "metrics": {
            "aspect_h_over_w": round(aspect_h_over_w, 4),
            "pixel_std": round(pixel_std, 4),
            "upper_head_skin_ratio": round(upper_head_skin_ratio, 5),
            "head_box_skin_fill": round(head_box_skin_fill, 5),
            "limb_skin_ratio": round(limb_skin_ratio, 5),
            "total_skin_ratio": round(total_skin_ratio, 5),
            "cloth_ratio": round(effective_cloth_ratio, 5),
            "mask_coverage": round(mask_cov, 5) if mask_cov is not None else None,
            "haar_faces": haar_faces,
            "category": category or "",
        },
    }


def generate_mask_grabcut_fallback(
    person_rgb: np.ndarray,
    category: str,
) -> np.ndarray:
    """
    Clean OpenCV GrabCut + anatomical category region mask fallback when no ground-truth
    mask or SegFormer ONNX model is available yet.
    """
    h, w = person_rgb.shape[:2]

    # Category-specific anatomical ROI fractions (x1, y1, x2, y2)
    roi_map: dict[str, tuple[float, float, float, float]] = {
        "UPPER": (0.20, 0.19, 0.80, 0.57),
        "OUTERWEAR": (0.17, 0.18, 0.83, 0.68),
        "LOWER": (0.23, 0.46, 0.77, 0.93),
        "OVERALL": (0.19, 0.21, 0.81, 0.88),
        "AO_DAI": (0.18, 0.21, 0.82, 0.92),
    }
    x1f, y1f, x2f, y2f = roi_map.get(category, roi_map["UPPER"])
    x1, y1 = int(w * x1f), int(h * y1f)
    x2, y2 = int(w * x2f), int(h * y2f)

    # Run fast GrabCut on downscaled 192x256 image for clean foreground isolation
    small_w, small_h = 192, 256
    small_bgr = cv2.cvtColor(cv2.resize(person_rgb, (small_w, small_h), interpolation=cv2.INTER_AREA), cv2.COLOR_RGB2BGR)
    gc_mask = np.zeros((small_h, small_w), dtype=np.uint8)
    rect = (
        max(2, int(small_w * 0.14)),
        max(2, int(small_h * 0.04)),
        max(16, int(small_w * 0.72)),
        max(16, int(small_h * 0.92)),
    )
    fg_small = np.zeros((small_h, small_w), dtype=np.uint8)
    try:
        bgd_model = np.zeros((1, 65), np.float64)
        fgd_model = np.zeros((1, 65), np.float64)
        cv2.grabCut(small_bgr, gc_mask, rect, bgd_model, fgd_model, 3, cv2.GC_INIT_WITH_RECT)
        fg_small = np.where((gc_mask == cv2.GC_FGD) | (gc_mask == cv2.GC_PR_FGD), 255, 0).astype(np.uint8)
    except cv2.error:
        fg_small[rect[1] : rect[1] + rect[3], rect[0] : rect[0] + rect[2]] = 255

    fg_full = cv2.resize(fg_small, (w, h), interpolation=cv2.INTER_NEAREST)

    # Intersect foreground person silhouette with category anatomical zone
    cat_zone = np.zeros((h, w), dtype=np.uint8)
    cv2.rectangle(cat_zone, (x1, y1), (x2, y2), 255, thickness=-1)
    mask = cv2.bitwise_and(fg_full, cat_zone)

    # Fallback to soft anatomical ellipse if GrabCut yielded tiny mask (< 3% of image)
    if float(np.count_nonzero(mask)) / float(h * w) < 0.03:
        mask = np.zeros((h, w), dtype=np.uint8)
        center = ((x1 + x2) // 2, (y1 + y2) // 2)
        axes = (max(8, (x2 - x1) // 2), max(8, (y2 - y1) // 2))
        cv2.ellipse(mask, center, axes, 0, 0, 360, 255, -1)

    # Strictly protect face, chin & upper head (extra tight for AO_DAI / OVERALL)
    protect = detect_skin_and_face_protect_mask(person_rgb, category=category)
    mask = cv2.bitwise_and(mask, cv2.bitwise_not(protect))

    # Smooth contours & dilate slightly to eliminate old garment boundary ghosting
    k_close = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (11, 11))
    k_dilate = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (13, 13))
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, k_close)
    mask = cv2.dilate(mask, k_dilate, iterations=1)
    mask = cv2.bitwise_and(mask, cv2.bitwise_not(protect))
    return (mask >= 127).astype(np.uint8) * 255


def build_person_agnostic(person_rgb: np.ndarray, mask_u8: np.ndarray) -> np.ndarray:
    """Create CatVTON person_agnostic input by neutralizing masked garment region to flat gray (128)."""
    agnostic = person_rgb.copy()
    mask_bool = mask_u8 >= 127
    agnostic[mask_bool] = np.array([128, 128, 128], dtype=np.uint8)
    return agnostic


def _apply_affine_framing(
    person_rgb: np.ndarray,
    mask_u8: np.ndarray,
    *,
    scale: float = 1.0,
    shift_x_frac: float = 0.0,
    shift_y_frac: float = 0.0,
    angle_deg: float = 0.0,
) -> tuple[np.ndarray, np.ndarray]:
    """Apply identical subtle natural-pose affine crop/framing shift to both person RGB and mask."""
    h, w = person_rgb.shape[:2]
    center = (w * 0.5, h * 0.5)
    mat = cv2.getRotationMatrix2D(center, angle_deg, scale)
    mat[0, 2] += shift_x_frac * w
    mat[1, 2] += shift_y_frac * h

    warped_person = cv2.warpAffine(
        person_rgb,
        mat,
        (w, h),
        flags=cv2.INTER_LINEAR,
        borderMode=cv2.BORDER_REPLICATE,
    )
    warped_mask = cv2.warpAffine(
        mask_u8,
        mat,
        (w, h),
        flags=cv2.INTER_NEAREST,
        borderMode=cv2.BORDER_CONSTANT,
        borderValue=0,
    )
    return warped_person, (warped_mask >= 127).astype(np.uint8) * 255


def _apply_mild_room_lighting(
    person_rgb: np.ndarray,
    *,
    rgb_gain: tuple[float, float, float] = (1.0, 1.0, 1.0),
    contrast: float = 1.0,
    brightness: float = 0.0,
    gamma: float = 1.0,
) -> np.ndarray:
    """
    Mild indoor room-lighting / color-temp / contrast variation on person image only
    (garment studio cutout remains color-true so diffusion learns lighting invariance without hue drift).
    """
    arr = person_rgb.astype(np.float32) / 255.0
    if abs(gamma - 1.0) > 1e-4:
        arr = np.power(np.clip(arr, 0.0, 1.0), gamma)
    arr = (arr - 0.5) * contrast + 0.5 + (brightness / 255.0)
    gains = np.array(rgb_gain, dtype=np.float32)[None, None, :]
    arr = arr * gains
    return np.clip(arr * 255.0, 0.0, 255.0).astype(np.uint8)


def generate_natural_pose_and_lighting_variants(
    person_rgb: np.ndarray,
    garment_rgb: np.ndarray,
    mask_u8: np.ndarray,
    *,
    pair_sha256: str,
    seed: int = 42,
) -> list[tuple[str, np.ndarray, np.ndarray, np.ndarray]]:
    """
    Generate 3 deterministic natural-pose & room-lighting augmentation variants strictly for `train` split:
      1. `room_warm_shift_l`: Mild warm indoor tungsten color-temp + gentle left framing shift (1.04x)
      2. `room_cool_shift_r`: Mild cool window-daylight color-temp + gentle right framing shift (1.05x)
         (zero-mean balanced against warm variant so aggregate dataset preserves true garment hue!)
      3. `natural_pose_crop`: Subtle camera tilt (±1.6 deg) + gentle closer portrait crop (1.06x) + soft contrast
    Garment reference stays crisp & color-true in all variants.
    """
    h_int = int(hashlib.sha256(f"{pair_sha256}:{seed}".encode("utf-8")).hexdigest()[:8], 16)
    tilt_sign = 1.0 if (h_int % 2 == 0) else -1.0
    gamma_val = 0.96 if ((h_int >> 1) % 2 == 0) else 1.04

    variants: list[tuple[str, np.ndarray, np.ndarray, np.ndarray]] = []

    # 1. Warm indoor boutique/room lighting + gentle left framing shift
    p1, m1 = _apply_affine_framing(
        person_rgb,
        mask_u8,
        scale=1.04,
        shift_x_frac=-0.032,
        shift_y_frac=0.012,
        angle_deg=0.0,
    )
    p1 = _apply_mild_room_lighting(
        p1,
        rgb_gain=(1.032, 1.004, 0.964),
        contrast=1.03,
        brightness=2.5,
        gamma=0.97,
    )
    variants.append(("room_warm_shift_l", p1, garment_rgb, m1))

    # 2. Cool natural window daylight + gentle right framing shift (zero-mean color balanced)
    p2, m2 = _apply_affine_framing(
        person_rgb,
        mask_u8,
        scale=1.05,
        shift_x_frac=0.032,
        shift_y_frac=-0.010,
        angle_deg=0.0,
    )
    p2 = _apply_mild_room_lighting(
        p2,
        rgb_gain=(0.968, 1.000, 1.036),
        contrast=0.97,
        brightness=-2.5,
        gamma=1.03,
    )
    variants.append(("room_cool_shift_r", p2, garment_rgb, m2))

    # 3. Natural handheld webcam tilt + mild closer crop + gentle contrast variation
    p3, m3 = _apply_affine_framing(
        person_rgb,
        mask_u8,
        scale=1.06,
        shift_x_frac=0.012 * tilt_sign,
        shift_y_frac=0.018,
        angle_deg=1.6 * tilt_sign,
    )
    p3 = _apply_mild_room_lighting(
        p3,
        rgb_gain=(1.0, 1.0, 1.0),
        contrast=0.95,
        brightness=1.5,
        gamma=gamma_val,
    )
    variants.append(("natural_pose_crop", p3, garment_rgb, m3))

    return variants


def discover_seasons_vitrine_samples(vitrine_dir: Path) -> list[CandidateSample]:
    """Scan TryVibe 6-season editorial vitrine lookbooks, ground-truth masks, and variant cutouts."""
    assert_path_zero_pii(vitrine_dir, context="seasons_vitrine_dir")
    manifest_path = vitrine_dir / "manifest.json"
    if not manifest_path.exists():
        return []

    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    assert_record_zero_pii(manifest, context="seasons_vitrine_manifest")
    url_prefix = str(manifest.get("urlPrefix", "/images/seasons-vitrine")).rstrip("/")

    def _resolve_url(url: str) -> Path:
        rel = url
        if url_prefix and rel.startswith(url_prefix):
            rel = rel[len(url_prefix) :].lstrip("/")
        else:
            rel = rel.lstrip("/")
        candidate = vitrine_dir / rel
        assert_path_zero_pii(candidate, context="seasons_vitrine_asset")
        return candidate

    samples: list[CandidateSample] = []
    for season in manifest.get("seasons", []):
        season_slug = str(season.get("seasonSlug", "season"))
        base_url = season.get("baseEditorialImageUrl")
        if not base_url:
            continue
        person_path = _resolve_url(str(base_url))
        if not person_path.exists():
            continue

        for slot in season.get("wearableSlots", []):
            slot_key = str(slot.get("slotKey", ""))
            product_slug = str(slot.get("productSlug", f"{season_slug}-{slot_key.lower()}"))
            category = infer_category_from_slug(product_slug, slot_hint=slot_key)
            if category is None:
                continue

            mask_url = slot.get("garmentRegionMask")
            mask_path = _resolve_url(str(mask_url)) if mask_url else None
            if mask_path is not None and not mask_path.exists():
                mask_path = None

            variants = slot.get("variants", [])
            default_color = str(slot.get("defaultColorKey", ""))
            # Prefer default matching color first (true paired ground-truth), plus other studio variants
            ordered_variants = sorted(
                variants,
                key=lambda v: (0 if str(v.get("colorKey", "")) == default_color else 1, str(v.get("colorKey", ""))),
            )
            for idx, variant in enumerate(ordered_variants):
                cutout_url = variant.get("studioCutoutUrl")
                if not cutout_url:
                    continue
                garment_path = _resolve_url(str(cutout_url))
                if not garment_path.exists():
                    continue
                color_key = str(variant.get("colorKey", f"v{idx}"))
                # Only pair true lookbook ground-truth color for supervised paired training;
                # non-default variants are included only when distinct cutout exists.
                if idx > 0 and color_key != default_color:
                    continue
                samples.append(
                    CandidateSample(
                        sample_key=f"vitrine__{season_slug}__{product_slug}__{color_key}",
                        source="seasons-vitrine",
                        category=category,
                        product_slug=product_slug,
                        person_path=person_path,
                        garment_path=garment_path,
                        mask_path=mask_path,
                        color_key=color_key,
                        fabric_note=str(variant.get("fabricSpecText", "")),
                        is_public_benchmark=False,
                    )
                )
    return samples


def discover_seeds_catalog_samples(
    seeds_dirs: list[Path],
    *,
    include_variants: bool = False,
) -> list[CandidateSample]:
    """Scan TryVibe processed seed catalog products (lookbookMain + tryonFlat real photography pairs)."""
    samples: list[CandidateSample] = []
    seen_slugs: set[str] = set()

    for seeds_dir in seeds_dirs:
        assert_path_zero_pii(seeds_dir, context="seeds_dir")
        if not seeds_dir.exists():
            continue

        manifest_path = seeds_dir / "manifest.json"
        if manifest_path.exists():
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            assert_record_zero_pii(manifest, context="seeds_manifest")
            products = manifest.get("products", {})
            for slug, pdata in products.items():
                if slug in seen_slugs or not isinstance(pdata, dict):
                    continue
                category = infer_category_from_slug(slug)
                if category is None:
                    continue
                lookbook_rel = pdata.get("lookbookMain")
                flat_rel = pdata.get("tryonFlat") or pdata.get("rackFront")
                if not lookbook_rel or not flat_rel:
                    continue
                person_path = seeds_dir / str(lookbook_rel)
                garment_path = seeds_dir / str(flat_rel)
                assert_path_zero_pii(person_path, context="seed_person")
                assert_path_zero_pii(garment_path, context="seed_garment")
                if not (person_path.exists() and garment_path.exists()):
                    continue

                seen_slugs.add(slug)
                samples.append(
                    CandidateSample(
                        sample_key=f"catalog__{slug}__main",
                        source="seeds-catalog",
                        category=category,
                        product_slug=slug,
                        person_path=person_path,
                        garment_path=garment_path,
                        mask_path=None,
                        color_key="default",
                        fabric_note=f"TryVibe catalog product {slug}",
                        is_public_benchmark=False,
                        is_variant=False,
                    )
                )

                if include_variants:
                    seen_variant_pairs: set[tuple[str, str]] = {(str(lookbook_rel), str(flat_rel))}
                    for v_idx, variant in enumerate(pdata.get("variants", [])[1:], start=1):
                        if not isinstance(variant, dict):
                            continue
                        v_lb = variant.get("lookbookMain")
                        v_fl = variant.get("tryonFlat") or variant.get("rackFront")
                        if not v_lb or not v_fl or (str(v_lb), str(v_fl)) in seen_variant_pairs:
                            continue
                        v_person = seeds_dir / str(v_lb)
                        v_garment = seeds_dir / str(v_fl)
                        assert_path_zero_pii(v_person, context="seed_variant_person")
                        assert_path_zero_pii(v_garment, context="seed_variant_garment")
                        if not (v_person.exists() and v_garment.exists()):
                            continue
                        seen_variant_pairs.add((str(v_lb), str(v_fl)))
                        samples.append(
                            CandidateSample(
                                sample_key=f"catalog__{slug}__v{v_idx}",
                                source="seeds-catalog",
                                category=category,
                                product_slug=slug,
                                person_path=v_person,
                                garment_path=v_garment,
                                mask_path=None,
                                color_key=f"v{v_idx}",
                                fabric_note=f"TryVibe catalog product {slug} variant v{v_idx}",
                                is_public_benchmark=False,
                                is_variant=True,
                            )
                        )
        else:
            # Directory-based fallback if manifest.json is absent
            products_dir = seeds_dir / "products"
            if products_dir.exists():
                for prod_folder in sorted(products_dir.iterdir()):
                    if not prod_folder.is_dir():
                        continue
                    slug = prod_folder.name
                    if slug in seen_slugs:
                        continue
                    category = infer_category_from_slug(slug)
                    if category is None:
                        continue
                    lookbooks = sorted(p for p in prod_folder.iterdir() if "lookbook" in p.name.lower() and p.suffix.lower() in IMAGE_EXTENSIONS)
                    flats = sorted(p for p in prod_folder.iterdir() if ("flat" in p.name.lower() or "rack" in p.name.lower()) and p.suffix.lower() in IMAGE_EXTENSIONS)
                    if lookbooks and flats:
                        assert_path_zero_pii(lookbooks[0], context="seed_fallback_person")
                        assert_path_zero_pii(flats[0], context="seed_fallback_garment")
                        seen_slugs.add(slug)
                        samples.append(
                            CandidateSample(
                                sample_key=f"catalog__{slug}__auto",
                                source="seeds-catalog",
                                category=category,
                                product_slug=slug,
                                person_path=lookbooks[0],
                                garment_path=flats[0],
                                mask_path=None,
                                color_key="default",
                                fabric_note=f"TryVibe catalog product {slug}",
                                is_public_benchmark=False,
                                is_variant=False,
                            )
                        )
    return samples


_MINIO_LOOKBOOK_RE = re.compile(r"^(?P<slug>.+?)(?:-v(?P<vnum>\d+))?-lookbook$", re.IGNORECASE)


def discover_minio_catalog_samples(
    minio_root: Path | None = None,
    *,
    include_variants: bool = False,
) -> list[CandidateSample]:
    """
    Scan TryVibe local MinIO public catalog buckets (`atelier-public/seed/` + `atelier-garments/seed/`)
    for verified demo product lookbook + studio flat-lay garment pairs.

    ZERO-PII INVARIANT: Strictly inspects ONLY `atelier-public/seed` and `atelier-garments/seed`,
    never touching or enumerating sibling private buckets (`atelier-private-tryon`, `temp_user_images`).
    """
    root = minio_root if minio_root is not None else DEFAULT_MINIO_ROOT
    assert_path_zero_pii(root, context="minio_root")

    public_seed_dir = root / "atelier-public" / "seed"
    garments_seed_dir = root / "atelier-garments" / "seed"
    assert_path_zero_pii(public_seed_dir, context="minio_atelier_public_seed")
    assert_path_zero_pii(garments_seed_dir, context="minio_atelier_garments_seed")

    if not public_seed_dir.is_dir():
        return []

    garment_by_stem = _index_images_by_stem(garments_seed_dir) if garments_seed_dir.is_dir() else {}
    public_by_stem = _index_images_by_stem(public_seed_dir)

    samples: list[CandidateSample] = []
    seen_keys: set[str] = set()
    base_hashes: dict[str, tuple[str, str]] = {}

    def _file_sha256(p: Path) -> str:
        return hashlib.sha256(p.read_bytes()).hexdigest()

    # Pass 1: discover base (non-variant) pairs first so mispaired color variants can be filtered
    entries = sorted(public_seed_dir.iterdir())
    ordered_entries = sorted(
        entries,
        key=lambda p: (
            1 if (_MINIO_LOOKBOOK_RE.match(p.stem) and _MINIO_LOOKBOOK_RE.match(p.stem).group("vnum") is not None) else 0,  # type: ignore[union-attr]
            p.name,
        ),
    )

    for person_path in ordered_entries:
        if not person_path.is_file() or person_path.suffix.lower() not in IMAGE_EXTENSIONS:
            continue
        assert_path_zero_pii(person_path, context="minio_seed_person")

        match = _MINIO_LOOKBOOK_RE.match(person_path.stem)
        if not match:
            continue

        slug = match.group("slug")
        vnum = match.group("vnum")
        is_variant = vnum is not None
        if is_variant and not include_variants:
            continue

        category = infer_category_from_slug(slug)
        if category is None:
            continue

        prefix = f"{slug}-v{vnum}" if is_variant else slug
        garment_path: Path | None = (
            garment_by_stem.get(f"{prefix}-flat-3x4")
            or garment_by_stem.get(f"{prefix}-flat")
            or garment_by_stem.get(prefix)
            or public_by_stem.get(f"{prefix}-flat-preview")
            or public_by_stem.get(f"{prefix}-rack-2x3")
            or (public_by_stem.get(f"occasion-cutout-{slug}") if not is_variant else None)
        )
        if garment_path is None or not garment_path.is_file():
            continue

        assert_path_zero_pii(garment_path, context="minio_seed_garment")

        p_sha = _file_sha256(person_path)
        g_sha = _file_sha256(garment_path)
        if not is_variant:
            base_hashes[slug] = (p_sha, g_sha)
        else:
            # Guard against mispaired color variants where `-v1-lookbook` reuses base lookbook
            # bytes (wearing Color A) paired with a different-color flatlay (Color B).
            base_pair = base_hashes.get(slug)
            if base_pair is not None and p_sha == base_pair[0] and g_sha != base_pair[1]:
                continue

        sample_key = f"minio__{slug}__{'v' + vnum if is_variant else 'main'}"
        if sample_key in seen_keys:
            continue
        seen_keys.add(sample_key)

        samples.append(
            CandidateSample(
                sample_key=sample_key,
                source="atelier-public",
                category=category,
                product_slug=slug,
                person_path=person_path,
                garment_path=garment_path,
                mask_path=None,
                color_key=f"v{vnum}" if is_variant else "default",
                fabric_note=f"TryVibe MinIO catalog {prefix}",
                is_public_benchmark=False,
                is_variant=is_variant,
            )
        )

    return samples


def discover_custom_curated_samples(custom_dir: Path) -> list[CandidateSample]:
    """
    Scan a Zero-PII user-curated drop-in directory (`<custom_dir>/<CATEGORY>/` + optional `pairs.csv`):
      - Category folders: `UPPER`, `LOWER`, `OVERALL`, `OUTERWEAR`, `AO_DAI`
      - Filename pairing: `<stem>_person.(jpg|jpeg|png|webp)` + `<stem>_garment.(jpg|jpeg|png|webp)`
        (+ optional `<stem>_mask.(png|jpg|jpeg|webp)`)
      - Optional `<custom_dir>/pairs.csv` with columns `person,garment,category,mask,note`
    Uses allowed public source tag `"custom-curated"` (allowlisted in `ALLOWED_PUBLIC_SOURCES`).
    """
    assert_path_zero_pii(custom_dir, context="custom_pairs_dir")
    if not custom_dir.is_dir():
        return []

    samples: list[CandidateSample] = []
    seen_pairs: set[tuple[Path, Path, str]] = set()

    def _normalize_cat(raw_cat: str, fallback_slug: str = "") -> str | None:
        cleaned = raw_cat.strip().upper().replace("-", "_").replace(" ", "_")
        if cleaned in VALID_CATEGORIES:
            return cleaned
        if cleaned in SLOT_TO_CATEGORY:
            return SLOT_TO_CATEGORY[cleaned]
        if fallback_slug:
            return infer_category_from_slug(fallback_slug)
        return None

    # 1. Scan `<custom_dir>/<CATEGORY>/` folders for `<stem>_person` + `<stem>_garment` (+ optional `<stem>_mask`)
    for cat_entry in sorted(custom_dir.iterdir()):
        if not cat_entry.is_dir():
            continue
        assert_path_zero_pii(cat_entry, context="custom_pairs_category_dir")
        category = _normalize_cat(cat_entry.name)
        if category is None:
            continue

        person_map: dict[str, Path] = {}
        garment_map: dict[str, Path] = {}
        mask_map: dict[str, Path] = {}

        for fpath in sorted(cat_entry.iterdir()):
            if not fpath.is_file() or fpath.suffix.lower() not in IMAGE_EXTENSIONS:
                continue
            assert_path_zero_pii(fpath, context="custom_pairs_asset")
            stem_low = fpath.stem.lower()
            if stem_low.endswith("_person"):
                key = fpath.stem[: -len("_person")]
                person_map.setdefault(key.lower(), fpath)
            elif stem_low.endswith("_garment"):
                key = fpath.stem[: -len("_garment")]
                garment_map.setdefault(key.lower(), fpath)
            elif stem_low.endswith("_mask"):
                key = fpath.stem[: -len("_mask")]
                # Prefer PNG masks when multiple extensions exist
                if key.lower() not in mask_map or fpath.suffix.lower() == ".png":
                    mask_map[key.lower()] = fpath

        for stem_key in sorted(person_map.keys()):
            if stem_key not in garment_map:
                continue
            person_path = person_map[stem_key]
            garment_path = garment_map[stem_key]
            mask_path = mask_map.get(stem_key)
            dedup_key = (person_path.resolve(), garment_path.resolve(), category)
            if dedup_key in seen_pairs:
                continue
            seen_pairs.add(dedup_key)

            safe_slug = re.sub(r"[^a-z0-9_-]+", "-", stem_key.lower()).strip("-") or "pair"
            samples.append(
                CandidateSample(
                    sample_key=f"custom__{category.lower()}__{safe_slug}",
                    source="custom-curated",
                    category=category,
                    product_slug=f"custom-{category.lower()}-{safe_slug}",
                    person_path=person_path,
                    garment_path=garment_path,
                    mask_path=mask_path,
                    color_key="default",
                    fabric_note=f"Curated TryVibe drop-in pair ({category})",
                    is_public_benchmark=False,
                    is_variant=False,
                )
            )

    # 2. Optional `pairs.csv` (`person,garment,category,mask,note`)
    csv_path = custom_dir / "pairs.csv"
    if csv_path.is_file():
        assert_path_zero_pii(csv_path, context="custom_pairs_csv")
        with csv_path.open("r", encoding="utf-8-sig", newline="") as fh:
            reader = csv.DictReader(fh)
            for row_idx, raw_row in enumerate(reader, start=1):
                if not raw_row:
                    continue
                row = {str(k).strip().lower(): (str(v).strip() if v is not None else "") for k, v in raw_row.items() if k is not None}
                person_val = row.get("person", "")
                garment_val = row.get("garment", "")
                if not person_val or person_val.startswith("#") or not garment_val:
                    continue

                assert_record_zero_pii(row, context=f"custom_pairs_csv:row{row_idx}")
                assert_path_zero_pii(person_val, context=f"custom_pairs_csv_person:row{row_idx}")
                assert_path_zero_pii(garment_val, context=f"custom_pairs_csv_garment:row{row_idx}")

                person_path = Path(person_val) if Path(person_val).is_absolute() else (custom_dir / person_val)
                garment_path = Path(garment_val) if Path(garment_val).is_absolute() else (custom_dir / garment_val)
                assert_path_zero_pii(person_path, context=f"custom_pairs_csv_person_resolved:row{row_idx}")
                assert_path_zero_pii(garment_path, context=f"custom_pairs_csv_garment_resolved:row{row_idx}")

                mask_val = row.get("mask", "")
                mask_path: Path | None = None
                if mask_val:
                    assert_path_zero_pii(mask_val, context=f"custom_pairs_csv_mask:row{row_idx}")
                    cand_mask = Path(mask_val) if Path(mask_val).is_absolute() else (custom_dir / mask_val)
                    assert_path_zero_pii(cand_mask, context=f"custom_pairs_csv_mask_resolved:row{row_idx}")
                    if cand_mask.is_file():
                        mask_path = cand_mask

                if not (person_path.is_file() and garment_path.is_file()):
                    continue

                category = _normalize_cat(row.get("category", ""), fallback_slug=person_path.stem)
                if category is None:
                    continue

                dedup_key = (person_path.resolve(), garment_path.resolve(), category)
                if dedup_key in seen_pairs:
                    continue
                seen_pairs.add(dedup_key)

                stem_slug = re.sub(r"[^a-z0-9_-]+", "-", person_path.stem.lower()).strip("-") or f"csv-{row_idx}"
                samples.append(
                    CandidateSample(
                        sample_key=f"custom_csv__{category.lower()}__{stem_slug}_{row_idx}",
                        source="custom-curated",
                        category=category,
                        product_slug=f"custom-{category.lower()}-{stem_slug}",
                        person_path=person_path,
                        garment_path=garment_path,
                        mask_path=mask_path,
                        color_key="default",
                        fabric_note=row.get("note", "") or f"Curated TryVibe CSV pair ({category})",
                        is_public_benchmark=False,
                        is_variant=False,
                    )
                )

    return samples


def derive_mask_from_viton_hd_agnostic(
    person_rgb: np.ndarray,
    agnostic_rgb: np.ndarray,
) -> np.ndarray | None:
    """
    Auto-derive a crisp binary agnostic mask by diffing `image` against VITON-HD `agnostic-v3.2`.
    In Zalando / Kaggle VITON-HD, the masked clothing & arms region is painted solid neutral gray
    ~(128, 128, 128) while unmasked head/pants/background match `image` closely.
    Falls back cleanly to pure pixel diff if a dataset uses another flat agnostic fill color.
    """
    h, w = person_rgb.shape[:2]
    if agnostic_rgb.shape[:2] != (h, w):
        agnostic_rgb = cv2.resize(agnostic_rgb, (w, h), interpolation=cv2.INTER_LINEAR)

    diff = np.abs(person_rgb.astype(np.int16) - agnostic_rgb.astype(np.int16))
    max_diff = np.max(diff, axis=2)

    # Neutral gray (128, 128, 128) fill detector (tolerates minor JPEG compression variance)
    ag_i16 = agnostic_rgb.astype(np.int16)
    near_gray = (np.max(np.abs(ag_i16 - 128), axis=2) <= 14) & (
        (np.max(ag_i16, axis=2) - np.min(ag_i16, axis=2)) <= 12
    )

    primary = ((max_diff >= 12) & near_gray).astype(np.uint8) * 255
    if float(np.count_nonzero(primary)) / float(h * w) >= 0.015:
        raw_mask = primary
    else:
        # Fallback for custom/synthetic agnostic-v3.2 fills (e.g. non-128 solid neutral mask)
        raw_mask = (max_diff >= 15).astype(np.uint8) * 255

    # Remove isolated JPEG speckles & bridge interior pixels that happened to match neutral gray
    k_open = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
    k_close = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (11, 11))
    cleaned = cv2.morphologyEx(raw_mask, cv2.MORPH_OPEN, k_open)
    cleaned = cv2.morphologyEx(cleaned, cv2.MORPH_CLOSE, k_close)

    # Fill interior holes strictly inside significant garment contours
    contours, _ = cv2.findContours(cleaned, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    min_area = max(32.0, float(h * w) * 0.002)
    filled = np.zeros((h, w), dtype=np.uint8)
    for cnt in contours:
        if cv2.contourArea(cnt) >= min_area:
            cv2.drawContours(filled, [cnt], -1, 255, thickness=-1)

    coverage = float(np.count_nonzero(filled)) / float(h * w)
    if 0.015 <= coverage <= 0.88:
        return (filled >= 127).astype(np.uint8) * 255
    return None


def derive_mask_from_viton_hd_parse(
    parse_agnostic_path: Path,
    parse_v3_path: Path | None,
    target_hw: tuple[int, int],
) -> np.ndarray | None:
    """
    Auto-derive binary agnostic mask from VITON-HD `image-parse-agnostic-v3.2`
    (optionally paired with `image-parse-v3` to capture exact erased garment + arm labels).
    """
    h, w = target_hw
    assert_path_zero_pii(parse_agnostic_path, context="viton_hd_parse_agnostic")

    if parse_v3_path is not None and parse_v3_path.exists():
        assert_path_zero_pii(parse_v3_path, context="viton_hd_parse_v3")
        p_ag = load_rgb_strip_exif(parse_agnostic_path)
        p_v3 = load_rgb_strip_exif(parse_v3_path)
        if p_ag.shape[:2] != (h, w):
            p_ag = cv2.resize(p_ag, (w, h), interpolation=cv2.INTER_NEAREST)
        if p_v3.shape[:2] != (h, w):
            p_v3 = cv2.resize(p_v3, (w, h), interpolation=cv2.INTER_NEAREST)
        # Pixels that held non-background labels in parse-v3 and changed in parse-agnostic
        v3_fg = np.max(p_v3, axis=2) > 0
        changed = np.max(np.abs(p_v3.astype(np.int16) - p_ag.astype(np.int16)), axis=2) >= 2
        raw_mask = (v3_fg & changed).astype(np.uint8) * 255
    else:
        p_ag = load_rgb_strip_exif(parse_agnostic_path)
        if p_ag.shape[:2] != (h, w):
            p_ag = cv2.resize(p_ag, (w, h), interpolation=cv2.INTER_NEAREST)
        ag_i16 = p_ag.astype(np.int16)
        # Some VITON-HD mirrors paint the agnostic parse region solid gray (128,128,128)
        raw_mask = (
            (np.max(np.abs(ag_i16 - 128), axis=2) <= 8)
            & ((np.max(ag_i16, axis=2) - np.min(ag_i16, axis=2)) <= 6)
        ).astype(np.uint8) * 255

    k_open = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
    k_close = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))
    cleaned = cv2.morphologyEx(raw_mask, cv2.MORPH_OPEN, k_open)
    cleaned = cv2.morphologyEx(cleaned, cv2.MORPH_CLOSE, k_close)

    coverage = float(np.count_nonzero(cleaned)) / float(h * w)
    if 0.015 <= coverage <= 0.88:
        return (cleaned >= 127).astype(np.uint8) * 255
    return None


def _index_images_by_stem(directory: Path) -> dict[str, Path]:
    """Build a fast `stem -> Path` lookup dictionary for an image folder (zero image decoding)."""
    if not directory.is_dir():
        return {}
    by_stem: dict[str, Path] = {}
    for entry in sorted(directory.iterdir()):
        if entry.is_file() and entry.suffix.lower() in IMAGE_EXTENSIONS:
            by_stem.setdefault(entry.stem, entry)
    return by_stem


def _find_viton_hd_roots(viton_hd_dir: Path, max_depth: int = 3) -> list[Path]:
    """
    Discover candidate VITON-HD split roots up to `max_depth` containing both `image/` and `cloth/`.
    Supports Kaggle `high-resolution-viton-zalando-dataset`, `zalando-hd-resized`, nested
    `VITON-HD/train`, and flat root layouts, prioritizing `train` splits before `test`.
    """
    found: list[tuple[int, str, Path]] = []
    seen_resolved: set[Path] = set()

    def _walk(cur: Path, depth: int) -> None:
        if depth > max_depth:
            return
        try:
            resolved = cur.resolve()
        except OSError:
            return
        if resolved in seen_resolved:
            return
        assert_path_zero_pii(cur, context="viton_hd_scan_dir")

        img_dir = cur / "image"
        cloth_dir = cur / "cloth"
        if img_dir.is_dir() and cloth_dir.is_dir():
            seen_resolved.add(resolved)
            name_low = cur.name.lower()
            priority = 0 if name_low == "train" else (1 if name_low != "test" else 2)
            found.append((priority, str(resolved), cur))
            return

        if depth == max_depth:
            return
        try:
            children = sorted(p for p in cur.iterdir() if p.is_dir() and not p.name.startswith("."))
        except OSError:
            return
        for child in children:
            _walk(child, depth + 1)

    _walk(viton_hd_dir, 0)
    found.sort(key=lambda item: (item[0], item[1]))
    return [item[2] for item in found]


def discover_viton_hd_samples(viton_hd_dir: Path) -> list[CandidateSample]:
    """
    Scan standard & Kaggle VITON-HD layouts (root or nested `zalando-hd-resized/train/`):
      - `image/` + `cloth/` (matched by exact name or stem across PNG/JPG/WebP)
      - Optional mask sources in priority order:
          1. `agnostic-mask/`
          2. `agnostic-v3.2/` (auto-diffed against `image/` to extract binary agnostic mask)
          3. `image-parse-agnostic-v3.2/` (+ optional `image-parse-v3/`)
          4. SegFormer ONNX / GrabCut fallback
    """
    assert_path_zero_pii(viton_hd_dir, context="viton_hd_dir")
    if not viton_hd_dir.exists():
        raise FileNotFoundError(f"--viton-hd-dir does not exist: {viton_hd_dir}")

    candidate_roots = _find_viton_hd_roots(viton_hd_dir, max_depth=3)
    samples: list[CandidateSample] = []
    seen: set[str] = set()

    for root in candidate_roots:
        img_dir = root / "image"
        cloth_dir = root / "cloth"
        mask_dir = root / "agnostic-mask"
        agnostic_img_dir = root / "agnostic-v3.2"
        parse_ag_dir = root / "image-parse-agnostic-v3.2"
        parse_v3_dir = root / "image-parse-v3"

        cloth_by_stem = _index_images_by_stem(cloth_dir)
        mask_by_stem = _index_images_by_stem(mask_dir)
        agnostic_by_stem = _index_images_by_stem(agnostic_img_dir)
        parse_ag_by_stem = _index_images_by_stem(parse_ag_dir)
        parse_v3_by_stem = _index_images_by_stem(parse_v3_dir)

        for person_file in sorted(img_dir.iterdir()):
            if not person_file.is_file() or person_file.suffix.lower() not in IMAGE_EXTENSIONS:
                continue
            assert_path_zero_pii(person_file, context="viton_hd_person")
            stem = person_file.stem
            if stem in seen:
                continue

            cloth_file = cloth_dir / person_file.name
            if not cloth_file.is_file():
                cloth_file = cloth_by_stem.get(stem)  # type: ignore[assignment]
            if cloth_file is None or not cloth_file.is_file():
                continue

            seen.add(stem)

            # 1. Direct binary agnostic-mask (e.g. `{stem}_mask.png`, `{stem}.png`, exact name)
            mask_file: Path | None = None
            if mask_by_stem:
                for key in (f"{stem}_mask", stem):
                    if key in mask_by_stem:
                        mask_file = mask_by_stem[key]
                        break
                if mask_file is None and (mask_dir / person_file.name).is_file():
                    mask_file = mask_dir / person_file.name

            # 2. Pre-rendered agnostic-v3.2 image (standard in Kaggle high-resolution-viton-zalando-dataset)
            agnostic_img_file: Path | None = None
            if agnostic_by_stem:
                agnostic_img_file = (
                    (agnostic_img_dir / person_file.name)
                    if (agnostic_img_dir / person_file.name).is_file()
                    else agnostic_by_stem.get(stem)
                )

            # 3. Parse maps (`image-parse-agnostic-v3.2` + `image-parse-v3`)
            parse_ag_file: Path | None = parse_ag_by_stem.get(stem) if parse_ag_by_stem else None
            parse_v3_file: Path | None = parse_v3_by_stem.get(stem) if parse_v3_by_stem else None

            samples.append(
                CandidateSample(
                    sample_key=f"vitonhd__{stem}",
                    source="viton-hd",
                    category="UPPER",
                    product_slug=f"vitonhd-{stem}",
                    person_path=person_file,
                    garment_path=cloth_file,
                    mask_path=mask_file,
                    agnostic_image_path=agnostic_img_file,
                    parse_agnostic_path=parse_ag_file,
                    parse_v3_path=parse_v3_file,
                    is_public_benchmark=True,
                )
            )
    return samples


def _find_dresscode_root(dresscode_dir: Path, max_depth: int = 2) -> Path:
    """Resolve DressCode root containing `{upper_body,lower_body,dresses}/images/` up to `max_depth`."""
    cat_names = ("upper_body", "lower_body", "dresses")

    def _has_cats(p: Path) -> bool:
        return any((p / c / "images").is_dir() for c in cat_names)

    if _has_cats(dresscode_dir):
        return dresscode_dir

    queue: list[tuple[Path, int]] = [(dresscode_dir, 0)]
    while queue:
        cur, depth = queue.pop(0)
        if depth >= max_depth:
            continue
        try:
            children = sorted(c for c in cur.iterdir() if c.is_dir() and not c.name.startswith("."))
        except OSError:
            continue
        for child in children:
            assert_path_zero_pii(child, context="dresscode_scan_dir")
            if _has_cats(child):
                return child
            queue.append((child, depth + 1))
    return dresscode_dir


def discover_dresscode_samples(dresscode_dir: Path) -> list[CandidateSample]:
    """Scan standard & nested Kaggle DressCode layouts: `{upper_body,lower_body,dresses}/images/`."""
    assert_path_zero_pii(dresscode_dir, context="dresscode_dir")
    if not dresscode_dir.exists():
        raise FileNotFoundError(f"--dresscode-dir does not exist: {dresscode_dir}")

    resolved_root = _find_dresscode_root(dresscode_dir, max_depth=2)
    cat_folders = {
        "upper_body": "UPPER",
        "lower_body": "LOWER",
        "dresses": "OVERALL",
    }
    samples: list[CandidateSample] = []
    for folder_name, category in cat_folders.items():
        sub = resolved_root / folder_name
        images_dir = sub / "images"
        if not images_dir.exists():
            continue
        # DressCode convention: `000001_0.jpg` (person) + `000001_1.jpg` (garment)
        for person_file in sorted(images_dir.glob("*_0.*")):
            if person_file.suffix.lower() not in IMAGE_EXTENSIONS:
                continue
            assert_path_zero_pii(person_file, context="dresscode_person")
            prefix = person_file.stem[:-2]
            garment_file = None
            for ext in IMAGE_EXTENSIONS:
                cand = images_dir / f"{prefix}_1{ext}"
                if cand.exists():
                    garment_file = cand
                    break
            if garment_file is None:
                continue
            mask_file = None
            label_maps_dir = sub / "label_maps"
            if label_maps_dir.exists():
                cand_mask = label_maps_dir / f"{prefix}_4.png"
                if cand_mask.exists():
                    mask_file = cand_mask
            samples.append(
                CandidateSample(
                    sample_key=f"dresscode__{folder_name}__{prefix}",
                    source="dresscode",
                    category=category,
                    product_slug=f"dresscode-{folder_name}-{prefix}",
                    person_path=person_file,
                    garment_path=garment_file,
                    mask_path=mask_file,
                    is_public_benchmark=True,
                )
            )
    return samples


def compute_domain_sampling_weights(
    tryvibe_train_count: int,
    public_train_count: int,
    public_mix_ratio: float,
) -> tuple[float, float, float]:
    """
    Compute normalized `(tryvibe_weight, public_weight, effective_public_ratio)` so `train_catvton_lora.py`
    draws exact `public_mix_ratio` (default 70% public / 30% TryVibe) without duplicating PNG files on disk.
    """
    if tryvibe_train_count <= 0 or public_train_count <= 0:
        eff = 1.0 if public_train_count > 0 else 0.0
        return 1.0, 1.0, eff

    clamped_ratio = min(max(public_mix_ratio, 0.1), 0.9)
    tryvibe_ratio = 1.0 - clamped_ratio
    ratio_tv_to_pub = (tryvibe_ratio / clamped_ratio) * (float(public_train_count) / float(tryvibe_train_count))
    if ratio_tv_to_pub >= 1.0:
        w_pub = 1.0
        w_tv = round(ratio_tv_to_pub, 4)
    else:
        w_tv = 1.0
        w_pub = round(1.0 / max(ratio_tv_to_pub, 1e-6), 4)
    total_mass = (public_train_count * w_pub) + (tryvibe_train_count * w_tv)
    eff_pub = round((public_train_count * w_pub) / max(total_mass, 1e-9), 4)
    return w_tv, w_pub, eff_pub


def _stratified_take_by_category(
    samples: list[CandidateSample],
    quota: int,
    rng: random.Random,
) -> list[CandidateSample]:
    """Deterministically draw up to `quota` samples balanced across categories (redistributing surplus)."""
    if quota <= 0 or not samples:
        return []
    if len(samples) <= quota:
        out = list(samples)
        rng.shuffle(out)
        return out

    by_cat: dict[str, list[CandidateSample]] = {}
    for s in samples:
        by_cat.setdefault(s.category, []).append(s)
    for cat_list in by_cat.values():
        rng.shuffle(cat_list)

    # Allocate evenly across present categories and redistribute any surplus cleanly
    active_cats = sorted(by_cat.keys())
    selected: list[CandidateSample] = []
    remaining = quota
    while remaining > 0 and active_cats:
        share = max(1, remaining // len(active_cats))
        next_active: list[str] = []
        for cat in active_cats:
            if remaining <= 0:
                break
            bucket = by_cat[cat]
            take = min(share, len(bucket), remaining)
            if take > 0:
                selected.extend(bucket[:take])
                by_cat[cat] = bucket[take:]
                remaining -= take
            if by_cat[cat]:
                next_active.append(cat)
        active_cats = next_active

    rng.shuffle(selected)
    return selected


def select_balanced_public_samples(
    public_samples: list[CandidateSample],
    max_total: int,
    seed: int,
) -> tuple[list[CandidateSample], dict[str, int]]:
    """
    Proportionally cap multi-source public benchmarks (e.g., BOTH VITON-HD and DressCode passed together)
    up to `max_total`, allocating balanced quotas per source and stratified across categories within
    each source so DressCode LOWER/OVERALL samples are never drowned out by VITON-HD UPPER volume.
    """
    if max_total <= 0 or not public_samples:
        return [], {}

    rng = random.Random(seed)
    by_source: dict[str, list[CandidateSample]] = {}
    for s in public_samples:
        by_source.setdefault(s.source, []).append(s)

    if len(public_samples) <= max_total:
        selected = list(public_samples)
        rng.shuffle(selected)
        return selected, {src: len(items) for src, items in sorted(by_source.items())}

    # Iteratively assign equal per-source quotas, redistributing surplus from smaller sources
    quotas: dict[str, int] = {src: 0 for src in by_source}
    remaining = max_total
    open_sources = sorted(by_source.keys())
    while remaining > 0 and open_sources:
        base_share = remaining // len(open_sources)
        extra = remaining % len(open_sources)
        next_open: list[str] = []
        progressed = False
        for idx, src in enumerate(open_sources):
            cap_left = len(by_source[src]) - quotas[src]
            want = base_share + (1 if idx < extra else 0)
            if want <= 0 and remaining > 0:
                want = 1
            add = min(want, cap_left, remaining)
            if add > 0:
                quotas[src] += add
                remaining -= add
                progressed = True
            if quotas[src] < len(by_source[src]):
                next_open.append(src)
        if not progressed:
            break
        open_sources = next_open

    selected_all: list[CandidateSample] = []
    selected_by_source: dict[str, int] = {}
    for src in sorted(by_source.keys()):
        q = quotas.get(src, 0)
        picked = _stratified_take_by_category(by_source[src], q, rng)
        selected_all.extend(picked)
        selected_by_source[src] = len(picked)

    rng.shuffle(selected_all)
    return selected_all, selected_by_source


def compute_combined_sampling_weights(
    records: list[dict[str, Any]],
    public_mix_ratio: float,
    *,
    category_balance_alpha: float = 0.75,
    max_category_boost: float = 8.0,
) -> dict[str, Any]:
    """
    Compute per-record `sampling_weight` combining BOTH:
      1. Domain anti-forgetting mix (`public_mix_ratio`, default 70% public / 30% TryVibe when both exist)
      2. Category inverse-frequency boost (`(1 / count_in_domain) ** alpha`, capped by `max_category_boost`)
         so under-represented categories (`AO_DAI`, `LOWER`, `OVERALL`, `OUTERWEAR`) receive stronger
         representation in `train_catvton_lora.py`'s `WeightedRandomSampler`.

    Mutates `sampling_weight` in-place on `records` (`val` records always stay `1.0`) and returns a summary dict.
    """
    alpha = min(max(float(category_balance_alpha), 0.0), 1.0)
    max_boost = max(1.0, float(max_category_boost))

    train_records: list[dict[str, Any]] = []
    for rec in records:
        if rec.get("split") == "val":
            rec["sampling_weight"] = 1.0
            rec["sample_weight"] = 1.0
            rec["category_weight"] = 1.0
        else:
            train_records.append(rec)

    if not train_records:
        return {
            "category_balance_alpha": alpha,
            "max_category_boost": max_boost,
            "effective_public_ratio": 0.0,
            "tryvibe_mean_weight": 1.0,
            "public_mean_weight": 1.0,
            "by_category_mean_weight": {},
            "effective_category_share": {},
        }

    tv_recs = [r for r in train_records if r.get("domain") != "public_benchmark"]
    pub_recs = [r for r in train_records if r.get("domain") == "public_benchmark"]
    total_train = float(len(train_records))

    def _domain_cat_raw_weights(domain_recs: list[dict[str, Any]]) -> dict[str, float]:
        if not domain_recs:
            return {}
        counts: dict[str, int] = {}
        for r in domain_recs:
            cat = str(r.get("category", "UPPER"))
            counts[cat] = counts.get(cat, 0) + 1
        if alpha <= 1e-9 or len(counts) <= 1:
            return {cat: 1.0 for cat in counts}
        raw = {cat: (1.0 / float(max(1, cnt))) ** alpha for cat, cnt in counts.items()}
        min_raw = min(raw.values())
        return {cat: min(val / max(min_raw, 1e-12), max_boost) for cat, val in raw.items()}

    tv_cat_raw = _domain_cat_raw_weights(tv_recs)
    pub_cat_raw = _domain_cat_raw_weights(pub_recs)

    if tv_recs and pub_recs:
        clamped_pub = min(max(float(public_mix_ratio), 0.1), 0.9)
        target_pub_mass = clamped_pub * total_train
        target_tv_mass = (1.0 - clamped_pub) * total_train
    elif pub_recs:
        target_pub_mass = total_train
        target_tv_mass = 0.0
    else:
        target_pub_mass = 0.0
        target_tv_mass = total_train

    if tv_recs:
        raw_sum_tv = sum(tv_cat_raw[str(r.get("category", "UPPER"))] for r in tv_recs)
        scale_tv = target_tv_mass / max(raw_sum_tv, 1e-12)
        for r in tv_recs:
            cat = str(r.get("category", "UPPER"))
            w = round(max(1e-4, tv_cat_raw[cat] * scale_tv), 4)
            r["sampling_weight"] = w
            r["sample_weight"] = w
            r["category_weight"] = round(tv_cat_raw[cat], 4)

    if pub_recs:
        raw_sum_pub = sum(pub_cat_raw[str(r.get("category", "UPPER"))] for r in pub_recs)
        scale_pub = target_pub_mass / max(raw_sum_pub, 1e-12)
        for r in pub_recs:
            cat = str(r.get("category", "UPPER"))
            w = round(max(1e-4, pub_cat_raw[cat] * scale_pub), 4)
            r["sampling_weight"] = w
            r["sample_weight"] = w
            r["category_weight"] = round(pub_cat_raw[cat], 4)

    tv_mass = sum(float(r["sampling_weight"]) for r in tv_recs)
    pub_mass = sum(float(r["sampling_weight"]) for r in pub_recs)
    tot_mass = max(tv_mass + pub_mass, 1e-12)

    cat_weight_sums: dict[str, float] = {}
    cat_counts_all: dict[str, int] = {}
    for r in train_records:
        cat = str(r.get("category", "UPPER"))
        cat_weight_sums[cat] = cat_weight_sums.get(cat, 0.0) + float(r["sampling_weight"])
        cat_counts_all[cat] = cat_counts_all.get(cat, 0) + 1

    return {
        "category_balance_alpha": alpha,
        "max_category_boost": max_boost,
        "effective_public_ratio": round(pub_mass / tot_mass, 4),
        "effective_tryvibe_ratio": round(tv_mass / tot_mass, 4),
        "tryvibe_mean_weight": round(tv_mass / len(tv_recs), 4) if tv_recs else 0.0,
        "public_mean_weight": round(pub_mass / len(pub_recs), 4) if pub_recs else 0.0,
        "by_category_mean_weight": {
            cat: round(cat_weight_sums[cat] / max(1, cat_counts_all[cat]), 4)
            for cat in sorted(cat_weight_sums.keys())
        },
        "effective_category_share": {
            cat: round(cat_weight_sums[cat] / tot_mass, 4)
            for cat in sorted(cat_weight_sums.keys())
        },
    }


def load_existing_tryvibe_dataset(
    existing_dir: Path,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], dict[str, Any]]:
    """
    Load and Zero-PII-verify an already materialized TryVibe dataset directory (`128 train / 8 val`)
    for cloud Kaggle/Colab mixing when the full TryVibe monorepo is not present.
    """
    assert_path_zero_pii(existing_dir, context="existing_tryvibe_dir")
    if not existing_dir.is_dir():
        raise FileNotFoundError(f"--existing-tryvibe-dir does not exist: {existing_dir}")

    metadata_path = existing_dir / "metadata.jsonl"
    if not metadata_path.is_file():
        raise FileNotFoundError(f"Missing metadata.jsonl inside --existing-tryvibe-dir: {existing_dir}")

    source_manifest: dict[str, Any] = {}
    manifest_path = existing_dir / "dataset-manifest.json"
    if manifest_path.is_file():
        source_manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        assert_record_zero_pii(source_manifest, context="existing_tryvibe_manifest")
        if not source_manifest.get("zero_pii_verified", False):
            raise ZeroPIIViolationError(
                f"Existing dataset manifest {manifest_path} is missing `zero_pii_verified: true`!"
            )

    scan_directory_zero_pii(existing_dir)

    train_records: list[dict[str, Any]] = []
    val_records: list[dict[str, Any]] = []
    for line_no, raw_line in enumerate(metadata_path.read_text(encoding="utf-8").splitlines(), start=1):
        stripped = raw_line.strip()
        if not stripped:
            continue
        rec = json.loads(stripped)
        assert_record_zero_pii(rec, context=f"existing_tryvibe_metadata:L{line_no}")
        for field in ("person", "garment", "agnostic_mask", "person_agnostic"):
            rel = rec.get(field)
            if not rel:
                raise RuntimeError(f"Existing record line {line_no} missing required field {field!r}.")
            fpath = existing_dir / str(rel)
            assert_path_zero_pii(fpath, context=f"existing_tryvibe_{field}")
            if not fpath.is_file():
                raise FileNotFoundError(f"Missing image referenced by --existing-tryvibe-dir: {fpath}")
        if rec.get("split") == "val":
            val_records.append(rec)
        else:
            train_records.append(rec)

    if not train_records and not val_records:
        raise RuntimeError(f"No valid records found in {metadata_path}.")
    return train_records, val_records, source_manifest


def materialize_existing_tryvibe_record(
    rec: dict[str, Any],
    *,
    src_dir: Path,
    dst_dir: Path,
    target_width: int,
    target_height: int,
    sampling_weight: float,
) -> dict[str, Any]:
    """
    Copy (when resolution already matches) or re-normalize (when target width/height differs)
    a verified TryVibe record into `dst_dir`, preserving exact split, filename, and Zero-PII fields.
    """
    split = "val" if rec.get("split") == "val" else "train"
    out_rec = dict(rec)
    out_rec["split"] = split
    out_rec["domain"] = "tryvibe"
    out_rec["sampling_weight"] = float(sampling_weight)
    out_rec["zero_pii_source"] = True

    src_person = src_dir / str(rec["person"])
    src_garment = src_dir / str(rec["garment"])
    src_mask = src_dir / str(rec["agnostic_mask"])
    src_agnostic = src_dir / str(rec["person_agnostic"])

    with Image.open(src_person) as im:
        cur_w, cur_h = im.size

    if cur_w == target_width and cur_h == target_height:
        for field, src_p in (
            ("person", src_person),
            ("garment", src_garment),
            ("agnostic_mask", src_mask),
            ("person_agnostic", src_agnostic),
        ):
            dst_p = dst_dir / str(rec[field])
            dst_p.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src_p, dst_p)
        out_rec["width"] = target_width
        out_rec["height"] = target_height
        return out_rec

    # Re-normalize cleanly when cloud target resolution differs (e.g. 512x680 -> 768x1024)
    person_rgb = load_rgb_strip_exif(src_person)
    garment_rgb = load_rgb_strip_exif(src_garment)
    raw_mask = load_mask_strip_exif(src_mask)

    person_norm, person_box = soft_edge_letterbox_rgb(person_rgb, target_width, target_height)
    garment_norm, garment_box = soft_edge_letterbox_rgb(garment_rgb, target_width, target_height)
    mask_u8 = letterbox_mask(raw_mask, target_width, target_height)
    agnostic_rgb = build_person_agnostic(person_norm, mask_u8)

    save_clean_image_no_exif(person_norm, dst_dir / str(rec["person"]), mode="RGB")
    save_clean_image_no_exif(garment_norm, dst_dir / str(rec["garment"]), mode="RGB")
    save_clean_image_no_exif(mask_u8, dst_dir / str(rec["agnostic_mask"]), mode="L")
    save_clean_image_no_exif(agnostic_rgb, dst_dir / str(rec["person_agnostic"]), mode="RGB")

    out_rec["width"] = target_width
    out_rec["height"] = target_height
    out_rec["person_letterbox"] = person_box
    out_rec["garment_letterbox"] = garment_box
    out_rec["mask_coverage"] = round(float(np.count_nonzero(mask_u8 >= 127)) / float(target_width * target_height), 4)
    out_rec["exif_stripped"] = True
    out_rec["letterbox_aspect_preserved"] = True
    return out_rec


def apply_anti_forgetting_mix(
    tryvibe_samples: list[CandidateSample],
    public_samples: list[CandidateSample],
    public_mix_ratio: float,
    seed: int,
    *,
    max_public_samples: int | None = None,
) -> tuple[list[CandidateSample], dict[str, Any]]:
    """
    Apply 70/30 anti-forgetting mix (default 70% VITON-HD/DressCode + 30% TryVibe Lookbook/Catalog)
    when public benchmarks are supplied. Keeps 100% TryVibe when no public dir is supplied.
    Supports deterministic `--max-public-samples` capping for fast 1-session Kaggle/Colab runs.
    """
    rng = random.Random(seed)
    if not public_samples:
        return list(tryvibe_samples), {
            "mixing_active": False,
            "target_public_ratio": public_mix_ratio,
            "tryvibe_count": len(tryvibe_samples),
            "public_count": 0,
            "max_public_samples": max_public_samples,
            "note": "No --viton-hd-dir or --dresscode-dir provided; using 100% verified TryVibe public assets.",
        }

    selected_public = list(public_samples)
    rng.shuffle(selected_public)

    if not tryvibe_samples:
        desired_public = max(0, int(max_public_samples)) if max_public_samples is not None else len(public_samples)
        selected_public, pub_by_source = select_balanced_public_samples(public_samples, desired_public, seed)
        return selected_public, {
            "mixing_active": False,
            "target_public_ratio": 1.0,
            "tryvibe_count": 0,
            "public_available_count": len(public_samples),
            "public_selected_count": len(selected_public),
            "public_by_source": pub_by_source,
            "max_public_samples": max_public_samples,
        }

    clamped_ratio = min(max(public_mix_ratio, 0.1), 0.9)
    tryvibe_ratio = 1.0 - clamped_ratio

    # Respect explicit --max-public-samples when provided; else cap gently at ~4x TryVibe ratio
    if max_public_samples is not None:
        desired_public = max(0, int(max_public_samples))
    else:
        desired_public = int(round((len(tryvibe_samples) * 4) * (clamped_ratio / tryvibe_ratio)))

    selected_public, pub_by_source = select_balanced_public_samples(public_samples, desired_public, seed)

    w_tv, w_pub, eff_pub_ratio = compute_domain_sampling_weights(
        tryvibe_train_count=len(tryvibe_samples),
        public_train_count=len(selected_public),
        public_mix_ratio=clamped_ratio,
    )

    combined = list(tryvibe_samples) + selected_public
    rng.shuffle(combined)
    return combined, {
        "mixing_active": True,
        "target_public_ratio": clamped_ratio,
        "target_tryvibe_ratio": round(tryvibe_ratio, 4),
        "effective_public_ratio": eff_pub_ratio,
        "tryvibe_unique_count": len(tryvibe_samples),
        "public_available_count": len(public_samples),
        "public_selected_count": len(selected_public),
        "public_by_source": pub_by_source,
        "max_public_samples": max_public_samples,
        "tryvibe_sampling_weight": w_tv,
        "public_sampling_weight": w_pub,
        "recommended_tryvibe_sampling_weight": round(
            (tryvibe_ratio / max(len(tryvibe_samples), 1))
            / (clamped_ratio / max(len(selected_public), 1)),
            3,
        ),
    }


def deterministic_split(product_slug: str, val_ratio: float, index: int, total: int) -> str:
    """Group-aware deterministic train/val split so identical products never leak across splits."""
    if total <= 1:
        return "train"
    # Guarantee at least 1 validation sample for tiny dry-run sets
    if total <= 10 and index == total - 1:
        return "val"
    digest = hashlib.sha256(product_slug.encode("utf-8")).hexdigest()
    bucket = int(digest[:8], 16) / float(0xFFFFFFFF)
    return "val" if bucket < val_ratio else "train"


def verify_existing_dataset(dataset_dir: Path) -> dict[str, Any]:
    """Run Zero-PII Gate + structural integrity check on an already prepared dataset directory."""
    assert_path_zero_pii(dataset_dir, context="verify_dataset_dir")
    pii_report = scan_directory_zero_pii(dataset_dir)

    manifest_path = dataset_dir / "dataset-manifest.json"
    metadata_path = dataset_dir / "metadata.jsonl"
    if not manifest_path.exists() or not metadata_path.exists():
        raise FileNotFoundError(
            f"Prepared dataset incomplete in {dataset_dir}: missing dataset-manifest.json or metadata.jsonl"
        )

    for split in ("train", "val"):
        for sub in ("person", "garment", "agnostic_mask", "person_agnostic"):
            sub_dir = dataset_dir / split / sub
            if not sub_dir.exists():
                raise FileNotFoundError(f"Missing required split directory: {sub_dir}")

    records = [
        json.loads(line)
        for line in metadata_path.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    missing_files = 0
    for rec in records:
        for field in ("person", "garment", "agnostic_mask", "person_agnostic"):
            if not (dataset_dir / rec[field]).exists():
                missing_files += 1

    if missing_files > 0:
        raise RuntimeError(f"Dataset integrity check failed: {missing_files} referenced image files missing.")

    return {
        "status": "PASS",
        "dataset_dir": str(dataset_dir),
        "total_records": len(records),
        "zero_pii_scan": pii_report,
    }


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Build Zero-PII TryVibe Virtual Try-On dataset (soft-edge letterbox, EXIF strip, agnostic masks, SHA-256 dedup)."
    )
    parser.add_argument(
        "--output-dir",
        type=Path,
        default=None,
        help="Output dataset directory (default: .project-data/vton-train/dataset, or dry-run-dataset under --dry-run).",
    )
    parser.add_argument(
        "--seasons-vitrine-dir",
        type=Path,
        default=DEFAULT_SEASONS_VITRINE_DIR,
        help="Path to TryVibe public seasons-vitrine directory.",
    )
    parser.add_argument(
        "--seeds-dir",
        type=Path,
        default=None,
        help="Optional explicit path to TryVibe public processed seeds directory.",
    )
    parser.add_argument(
        "--minio-root",
        type=Path,
        default=None,
        help="Path to local MinIO root containing `atelier-public/seed` & `atelier-garments/seed` (default: <repo>/.local-minio).",
    )
    parser.add_argument(
        "--custom-pairs-dir",
        type=Path,
        default=None,
        help="Optional curated drop-in pairs directory (`<dir>/{UPPER,LOWER,OVERALL,OUTERWEAR,AO_DAI}/` + optional `pairs.csv`). Auto-checks `.project-data/vton-train/custom-pairs` when omitted.",
    )
    parser.add_argument(
        "--skip-human-gate",
        "--disable-human-gate",
        dest="skip_human_gate",
        action="store_true",
        help="Skip Human-Only Quality Gate (ONLY for synthetic dry-run test fixtures; default: gate is ON, rejecting non-human hanger/flat-lay shots from train/ and val/).",
    )
    parser.add_argument(
        "--rebuild",
        action="store_true",
        help="Clean stale output PNGs before rebuilding the dataset cleanly from discovered public/MinIO/custom sources.",
    )
    parser.add_argument(
        "--category-balance-alpha",
        type=float,
        default=0.75,
        help="Inverse-frequency exponent (0.0=off, 0.75=default, 1.0=equal category mass) for combined domain+category sampling_weight.",
    )
    parser.add_argument(
        "--existing-tryvibe-dir",
        type=Path,
        default=None,
        help="Optional path to an already prepared Zero-PII TryVibe dataset directory (e.g. 128 train / 8 val uploaded to Kaggle/Colab). Preserves all TryVibe train & independent val pairs and mixes --viton-hd-dir/--dresscode-dir strictly into train/.",
    )
    parser.add_argument(
        "--viton-hd-dir",
        type=Path,
        default=None,
        help="Optional path to public VITON-HD dataset directory for 70/30 anti-forgetting mix (supports standard & Kaggle Zalando HD layouts).",
    )
    parser.add_argument(
        "--dresscode-dir",
        type=Path,
        default=None,
        help="Optional path to public DressCode dataset directory for 70/30 anti-forgetting mix.",
    )
    parser.add_argument(
        "--segformer-onnx",
        type=Path,
        default=None,
        help="Optional local SegFormer ONNX model for mask generation (auto-detects segformer_b2_clothes.onnx / segformer_b0_clothes.onnx; falls back to GT masks / GrabCut).",
    )
    parser.add_argument("--width", type=int, default=768, help="Target image width (768 for T4/4090, 512 for 4GB worker alignment).")
    parser.add_argument("--height", type=int, default=1024, help="Target image height (1024 for T4/4090, 680 for 4GB worker alignment).")
    parser.add_argument("--val-ratio", type=float, default=0.15, help="Deterministic validation split ratio (default: 0.15).")
    parser.add_argument(
        "--public-mix-ratio",
        type=float,
        default=0.70,
        help="Target ratio of public benchmarks (VITON-HD/DressCode) in 70/30 anti-forgetting mix.",
    )
    parser.add_argument(
        "--max-public-samples",
        type=int,
        default=None,
        help="Optional deterministic cap on public benchmark pairs (VITON-HD/DressCode) mixed into train/ (e.g. 1200 for 1-session Kaggle/Colab T4 training).",
    )
    parser.add_argument(
        "--include-augmentations",
        action="store_true",
        help="Expand Zero-PII train split with real catalog color variants + deterministic natural-pose & room-lighting augmentations (never touches val split).",
    )
    parser.add_argument(
        "--augment-natural-poses",
        action=argparse.BooleanOptionalAction,
        default=None,
        help="Generate deterministic natural-pose & room-lighting train variants (default: enabled when --include-augmentations is passed, disabled on --dry-run).",
    )
    parser.add_argument(
        "--preserve-val-split",
        action="store_true",
        help="Preserve existing held-out val/ split files & metadata untouched when rebuilding train/ for apples-to-apples benchmarking.",
    )
    parser.add_argument("--seed", type=int, default=42, help="Random seed for deterministic mixing.")
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Verify real TryVibe assets on disk & build small verified dataset into .project-data/vton-train/dry-run-dataset/ without needing torch.",
    )
    parser.add_argument(
        "--dry-run-max-samples",
        type=int,
        default=8,
        help="Maximum real TryVibe pairs to materialize during --dry-run (default: 8).",
    )
    parser.add_argument(
        "--verify-only",
        action="store_true",
        help="Only run Zero-PII Gate and structural integrity verification on --output-dir.",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)

    try:
        # 1. Immediate Zero-PII Self-Test & Input Path Audit
        pii_self_test = run_zero_pii_self_test()
        output_dir = args.output_dir or (DEFAULT_DRY_RUN_OUTPUT_DIR if args.dry_run else DEFAULT_OUTPUT_DIR)
        assert_path_zero_pii(output_dir, context="output_dir")
        ensure_d_drive_safe_output(output_dir)

        if args.verify_only:
            result = verify_existing_dataset(output_dir)
            print(json.dumps(result, indent=2, ensure_ascii=False))
            return 0

        if args.width < 128 or args.height < 128 or args.width % 8 != 0 or args.height % 8 != 0:
            raise ValueError(
                f"Target dimensions ({args.width}x{args.height}) must be >= 128 and divisible by 8 for SD1.5 VAE."
            )
        if args.max_public_samples is not None and args.max_public_samples < 0:
            raise ValueError("--max-public-samples must be >= 0.")

        assert_path_zero_pii(args.seasons_vitrine_dir, context="seasons_vitrine_dir")
        if args.seeds_dir is not None:
            assert_path_zero_pii(args.seeds_dir, context="seeds_dir")
        if args.minio_root is not None:
            assert_path_zero_pii(args.minio_root, context="minio_root")
        if args.custom_pairs_dir is not None:
            assert_path_zero_pii(args.custom_pairs_dir, context="custom_pairs_dir")
            if not args.custom_pairs_dir.exists():
                raise FileNotFoundError(f"--custom-pairs-dir does not exist: {args.custom_pairs_dir}")
        if args.existing_tryvibe_dir is not None:
            assert_path_zero_pii(args.existing_tryvibe_dir, context="existing_tryvibe_dir")
            if args.existing_tryvibe_dir.resolve() == output_dir.resolve():
                raise ValueError(
                    "--output-dir must be distinct from --existing-tryvibe-dir to prevent overwriting source dataset."
                )
        if args.viton_hd_dir is not None:
            assert_path_zero_pii(args.viton_hd_dir, context="viton_hd_dir")
        if args.dresscode_dir is not None:
            assert_path_zero_pii(args.dresscode_dir, context="dresscode_dir")

        # Resolve SegFormer ONNX path (prefer 18-class ATR B2 if present, else B0)
        resolved_segformer_onnx: Path | None = args.segformer_onnx
        if resolved_segformer_onnx is None:
            seg_dir = REPO_ROOT / ".project-data" / "ai-models" / "segformer-clothes"
            cand_b2 = seg_dir / "segformer_b2_clothes.onnx"
            cand_b0 = seg_dir / "segformer_b0_clothes.onnx"
            if cand_b2.exists():
                resolved_segformer_onnx = cand_b2
            elif cand_b0.exists():
                resolved_segformer_onnx = cand_b0
        if resolved_segformer_onnx is not None:
            assert_path_zero_pii(resolved_segformer_onnx, context="segformer_onnx")

        include_catalog_variants = bool(args.include_augmentations and not args.dry_run)
        enable_natural_pose_aug = (
            bool(args.augment_natural_poses)
            if args.augment_natural_poses is not None
            else bool(args.include_augmentations and not args.dry_run)
        )
        human_gate_enabled = not bool(args.skip_human_gate)

        # 2. Discover TryVibe assets (either --existing-tryvibe-dir for Kaggle/Colab, or monorepo + MinIO + custom drop-in)
        existing_tv_train_records: list[dict[str, Any]] = []
        existing_tv_val_records: list[dict[str, Any]] = []
        existing_tv_manifest: dict[str, Any] = {}
        vitrine_samples: list[CandidateSample] = []
        catalog_samples: list[CandidateSample] = []
        minio_samples: list[CandidateSample] = []
        custom_samples: list[CandidateSample] = []
        tryvibe_samples: list[CandidateSample] = []
        tryon_models_count = 0

        if args.existing_tryvibe_dir is not None:
            existing_tv_train_records, existing_tv_val_records, existing_tv_manifest = load_existing_tryvibe_dataset(
                args.existing_tryvibe_dir
            )
            if args.custom_pairs_dir is not None:
                custom_samples = discover_custom_curated_samples(args.custom_pairs_dir)
            # In cloud mixer mode, TryVibe train pairs are already materialized & augmented; do not duplicate
            # natural-pose variants onto public VITON-HD/DressCode samples unless explicitly requested.
            if args.augment_natural_poses is None:
                enable_natural_pose_aug = False
        else:
            seeds_dirs = [args.seeds_dir] if args.seeds_dir is not None else list(DEFAULT_SEEDS_CANDIDATES)
            vitrine_samples = discover_seasons_vitrine_samples(args.seasons_vitrine_dir)
            catalog_samples = discover_seeds_catalog_samples(
                seeds_dirs,
                include_variants=include_catalog_variants,
            )
            effective_minio_root = args.minio_root if args.minio_root is not None else DEFAULT_MINIO_ROOT
            if effective_minio_root.is_dir():
                seen_catalog_keys = {(s.product_slug, s.color_key) for s in catalog_samples}
                raw_minio_samples = discover_minio_catalog_samples(
                    effective_minio_root,
                    include_variants=include_catalog_variants,
                )
                minio_samples = [
                    s for s in raw_minio_samples if (s.product_slug, s.color_key) not in seen_catalog_keys
                ]
            effective_custom_dir = (
                args.custom_pairs_dir
                if args.custom_pairs_dir is not None
                else (DEFAULT_CUSTOM_PAIRS_DIR if DEFAULT_CUSTOM_PAIRS_DIR.is_dir() else None)
            )
            if effective_custom_dir is not None:
                custom_samples = discover_custom_curated_samples(effective_custom_dir)

            tryvibe_samples = vitrine_samples + catalog_samples + minio_samples + custom_samples
            tryon_models_count = (
                len([p for p in DEFAULT_TRYON_MODELS_DIR.iterdir() if p.suffix.lower() in IMAGE_EXTENSIONS])
                if DEFAULT_TRYON_MODELS_DIR.exists()
                else 0
            )

        # 3. Discover optional public benchmarks (VITON-HD & DressCode — both supported together cleanly)
        viton_hd_samples: list[CandidateSample] = []
        dresscode_samples: list[CandidateSample] = []
        if args.viton_hd_dir is not None:
            viton_hd_samples = discover_viton_hd_samples(args.viton_hd_dir)
        if args.dresscode_dir is not None:
            dresscode_samples = discover_dresscode_samples(args.dresscode_dir)
        public_samples: list[CandidateSample] = viton_hd_samples + dresscode_samples

        if (
            not existing_tv_train_records
            and not existing_tv_val_records
            and not tryvibe_samples
            and not custom_samples
            and not public_samples
        ):
            raise RuntimeError(
                "No public TryVibe lookbook/catalog assets, MinIO seed pairs, custom pairs, or benchmark datasets found. "
                f"Checked {args.seasons_vitrine_dir}, {[str(d) for d in DEFAULT_SEEDS_CANDIDATES]}, "
                f"{args.minio_root or DEFAULT_MINIO_ROOT}, and {args.custom_pairs_dir or DEFAULT_CUSTOM_PAIRS_DIR}."
            )

        # 4. Prepare standard output directory layout
        for split in ("train", "val"):
            for sub in ("person", "garment", "agnostic_mask", "person_agnostic"):
                (output_dir / split / sub).mkdir(parents=True, exist_ok=True)

        # Clean stale PNGs in cloud mixer mode, --rebuild, or --dry-run so re-runs never leave orphan files
        clean_train_stale = bool(
            (args.existing_tryvibe_dir is not None and not args.dry_run) or args.rebuild or args.dry_run
        )
        clean_val_stale = bool(
            (args.existing_tryvibe_dir is not None and not args.dry_run)
            or (args.rebuild and not args.preserve_val_split)
            or args.dry_run
        )
        if clean_train_stale:
            for sub in ("person", "garment", "agnostic_mask", "person_agnostic"):
                for old_file in (output_dir / "train" / sub).glob("*.png"):
                    old_file.unlink()
        if clean_val_stale:
            for sub in ("person", "garment", "agnostic_mask", "person_agnostic"):
                for old_file in (output_dir / "val" / sub).glob("*.png"):
                    old_file.unlink()

        seen_hashes: set[str] = set()
        dedup_skipped = 0
        quality_gate_rejected: list[dict[str, Any]] = []
        records: list[dict[str, Any]] = []
        split_counts: dict[str, int] = {"train": 0, "val": 0}
        domain_train_counts: dict[str, int] = {"tryvibe": 0, "public_benchmark": 0}
        category_counts: dict[str, int] = {cat: 0 for cat in VALID_CATEGORIES}
        mask_source_counts: dict[str, int] = {
            "ground_truth": 0,
            "viton_hd_agnostic_diff": 0,
            "viton_hd_parse_diff": 0,
            "segformer_onnx": 0,
            "grabcut_fallback": 0,
        }
        augmented_train_count = 0
        catalog_variant_train_count = 0
        augmentation_type_counts: dict[str, int] = {}
        dry_run_materialized_cap: int | None = max(2, args.dry_run_max_samples) if args.dry_run else None

        # 5A. Compute anti-forgetting mix & sampling weights
        if args.existing_tryvibe_dir is not None:
            clamped_ratio = min(max(args.public_mix_ratio, 0.1), 0.9)
            tryvibe_ratio = 1.0 - clamped_ratio
            tv_train_slice = list(existing_tv_train_records)
            tv_val_slice = list(existing_tv_val_records)

            if args.dry_run:
                max_n = max(2, args.dry_run_max_samples)
                tv_val_slice = tv_val_slice[: min(len(tv_val_slice), max(1, max_n // 4))]
                tv_train_slice = tv_train_slice[: min(len(tv_train_slice), max(1, max_n // 2))]
                rem = max(0, max_n - len(tv_train_slice))
                pub_cap = min(rem, args.max_public_samples) if args.max_public_samples is not None else rem
                selected_public, pub_by_source = select_balanced_public_samples(public_samples, pub_cap, args.seed)
            else:
                if args.max_public_samples is not None:
                    desired_public = max(0, int(args.max_public_samples))
                else:
                    desired_public = int(round((len(tv_train_slice) * 4) * (clamped_ratio / tryvibe_ratio)))
                selected_public, pub_by_source = select_balanced_public_samples(public_samples, desired_public, args.seed)

            w_tv, w_pub, eff_pub_ratio = compute_domain_sampling_weights(
                tryvibe_train_count=len(tv_train_slice) + len(custom_samples),
                public_train_count=len(selected_public),
                public_mix_ratio=clamped_ratio,
            )

            mix_summary: dict[str, Any] = {
                "mixing_active": bool((tv_train_slice or custom_samples) and selected_public),
                "mode": "existing_tryvibe_plus_public_train_mix",
                "existing_tryvibe_dir": str(args.existing_tryvibe_dir),
                "target_public_ratio": clamped_ratio if selected_public else 0.0,
                "target_tryvibe_ratio": round(tryvibe_ratio, 4) if selected_public else 1.0,
                "effective_public_ratio": eff_pub_ratio,
                "tryvibe_train_count": len(tv_train_slice),
                "tryvibe_val_count": len(tv_val_slice),
                "public_available_count": len(public_samples),
                "public_selected_count": len(selected_public),
                "public_by_source": pub_by_source,
                "max_public_samples": args.max_public_samples,
                "tryvibe_sampling_weight": w_tv,
                "public_sampling_weight": w_pub,
            }

            # Materialize ALL TryVibe val pairs 100% untouched & independent
            for rec in tv_val_slice:
                out_rec = materialize_existing_tryvibe_record(
                    rec,
                    src_dir=args.existing_tryvibe_dir,
                    dst_dir=output_dir,
                    target_width=args.width,
                    target_height=args.height,
                    sampling_weight=1.0,
                )
                assert_record_zero_pii(out_rec, context=f"existing_val_{out_rec.get('id', 'sample')}")
                if out_rec.get("pair_sha256"):
                    seen_hashes.add(str(out_rec["pair_sha256"]))
                records.append(out_rec)
                split_counts["val"] += 1
                cat = str(out_rec.get("category", "UPPER"))
                category_counts[cat] = category_counts.get(cat, 0) + 1
                msrc = str(out_rec.get("mask_source", "grabcut_fallback"))
                mask_source_counts[msrc] = mask_source_counts.get(msrc, 0) + 1

            # Materialize ALL existing TryVibe train pairs
            for rec in tv_train_slice:
                out_rec = materialize_existing_tryvibe_record(
                    rec,
                    src_dir=args.existing_tryvibe_dir,
                    dst_dir=output_dir,
                    target_width=args.width,
                    target_height=args.height,
                    sampling_weight=w_tv,
                )
                assert_record_zero_pii(out_rec, context=f"existing_train_{out_rec.get('id', 'sample')}")
                if out_rec.get("pair_sha256"):
                    seen_hashes.add(str(out_rec["pair_sha256"]))
                records.append(out_rec)
                split_counts["train"] += 1
                domain_train_counts["tryvibe"] += 1
                cat = str(out_rec.get("category", "UPPER"))
                category_counts[cat] = category_counts.get(cat, 0) + 1
                msrc = str(out_rec.get("mask_source", "grabcut_fallback"))
                mask_source_counts[msrc] = mask_source_counts.get(msrc, 0) + 1
                if out_rec.get("is_augmented"):
                    augmented_train_count += 1
                    aug_t = str(out_rec.get("augmentation", "unknown"))
                    augmentation_type_counts[aug_t] = augmentation_type_counts.get(aug_t, 0) + 1
                if out_rec.get("is_catalog_variant"):
                    catalog_variant_train_count += 1

            selected_samples = list(custom_samples) + selected_public
            preserved_val_records = list(tv_val_slice)
            preserved_val_slugs = {str(r["product_slug"]) for r in tv_val_slice if r.get("product_slug")}
            force_public_to_train = bool(tv_val_slice)
            sample_weight_tryvibe = w_tv
            sample_weight_public = w_pub
        else:
            mixed_samples, mix_summary = apply_anti_forgetting_mix(
                tryvibe_samples=tryvibe_samples,
                public_samples=public_samples,
                public_mix_ratio=args.public_mix_ratio,
                seed=args.seed,
                max_public_samples=args.max_public_samples,
            )
            sample_weight_tryvibe = float(mix_summary.get("tryvibe_sampling_weight", 1.0))
            sample_weight_public = float(mix_summary.get("public_sampling_weight", 1.0))

            # In --dry-run, interleave candidates round-robin across VALID_CATEGORIES so every category
            # is sampled even if some non-human flat-lays are rejected by the Human-Only Quality Gate.
            if args.dry_run:
                by_cat: dict[str, list[CandidateSample]] = {}
                for s in mixed_samples:
                    by_cat.setdefault(s.category, []).append(s)
                interleaved: list[CandidateSample] = []
                while any(by_cat.values()):
                    for cat in VALID_CATEGORIES:
                        bucket = by_cat.get(cat)
                        if bucket:
                            interleaved.append(bucket.pop(0))
                    for cat in sorted(by_cat.keys()):
                        if cat not in VALID_CATEGORIES and by_cat[cat]:
                            interleaved.append(by_cat[cat].pop(0))
                selected_samples = interleaved
            else:
                selected_samples = mixed_samples

            preserved_val_records = []
            preserved_val_slugs = set()
            force_public_to_train = False
            if args.preserve_val_split and not args.dry_run:
                existing_meta_path = output_dir / "metadata.jsonl"
                if existing_meta_path.exists():
                    for raw_line in existing_meta_path.read_text(encoding="utf-8").splitlines():
                        if not raw_line.strip():
                            continue
                        rec = json.loads(raw_line)
                        if rec.get("split") != "val":
                            continue
                        assert_record_zero_pii(rec, context="preserved_val_record")
                        if not all((output_dir / rec[f]).exists() for f in ("person", "garment", "agnostic_mask", "person_agnostic")):
                            continue
                        # Enforce Human-Only Quality Gate on preserved val records too so non-human
                        # hanger/flat-lay shots (e.g. seeds-catalog_0f9458d27503) are evicted cleanly!
                        if human_gate_enabled:
                            val_person_rgb = load_rgb_strip_exif(output_dir / rec["person"])
                            val_ok, val_gate = validate_human_person_sample(
                                val_person_rgb,
                                onnx_path=resolved_segformer_onnx,
                                category=str(rec.get("category", "")),
                            )
                            if not val_ok:
                                quality_gate_rejected.append(
                                    {
                                        "sample_key": str(rec.get("id", "preserved_val")),
                                        "source": str(rec.get("source", "unknown")),
                                        "category": str(rec.get("category", "")),
                                        "product_slug": str(rec.get("product_slug", "")),
                                        "split_attempted": "val",
                                        "reason": val_gate["reason"],
                                        "method": val_gate["method"],
                                        "metrics": val_gate["metrics"],
                                    }
                                )
                                for f in ("person", "garment", "agnostic_mask", "person_agnostic"):
                                    stale_p = output_dir / rec[f]
                                    if stale_p.exists():
                                        stale_p.unlink()
                                continue
                        preserved_val_records.append(rec)
                        if rec.get("product_slug"):
                            preserved_val_slugs.add(str(rec["product_slug"]))

                # Clean stale train/* artifacts so rebuilt train split has zero orphaned images
                for sub in ("person", "garment", "agnostic_mask", "person_agnostic"):
                    for old_file in (output_dir / "train" / sub).glob("*.png"):
                        old_file.unlink()

            if preserved_val_records:
                force_public_to_train = True
                for rec in preserved_val_records:
                    if rec.get("pair_sha256"):
                        seen_hashes.add(str(rec["pair_sha256"]))
                    records.append(rec)
                    split_counts["val"] += 1
                    cat = str(rec.get("category", "UPPER"))
                    category_counts[cat] = category_counts.get(cat, 0) + 1
                    msrc = str(rec.get("mask_source", "grabcut_fallback"))
                    mask_source_counts[msrc] = mask_source_counts.get(msrc, 0) + 1

        # 5B. Process candidate pairs: EXIF strip -> letterbox -> Human-Only Gate -> mask/agnostic -> SHA-256 dedup
        total_candidates = len(selected_samples)
        for idx, sample in enumerate(selected_samples):
            if dry_run_materialized_cap is not None and len(records) >= dry_run_materialized_cap:
                break

            if force_public_to_train and sample.is_public_benchmark:
                split = "train"
            else:
                effective_total = (
                    min(total_candidates, dry_run_materialized_cap)
                    if dry_run_materialized_cap is not None
                    else total_candidates
                )
                split = deterministic_split(sample.product_slug, args.val_ratio, len(records), effective_total)
                if preserved_val_records and (split == "val" or sample.product_slug in preserved_val_slugs):
                    # Keep held-out validation split 100% untouched & zero-leakage
                    continue
                if sample.is_variant and split == "val":
                    # Never add extra catalog variants into held-out validation split
                    continue

            person_rgb = load_rgb_strip_exif(sample.person_path)
            garment_rgb = load_rgb_strip_exif(sample.garment_path)

            person_norm, person_box = soft_edge_letterbox_rgb(person_rgb, args.width, args.height)
            garment_norm, garment_box = soft_edge_letterbox_rgb(garment_rgb, args.width, args.height)

            # Reuse a single SegFormer ONNX inference across Human-Only Quality Gate and mask generation
            precomputed_seg_pred: tuple[np.ndarray, int] | None = None
            if human_gate_enabled and not sample.is_public_benchmark:
                if resolved_segformer_onnx is not None and resolved_segformer_onnx.exists():
                    precomputed_seg_pred = predict_segformer_labels(person_norm, resolved_segformer_onnx)
                gate_ok, gate_info = validate_human_person_sample(
                    person_norm,
                    onnx_path=resolved_segformer_onnx,
                    category=sample.category,
                    precomputed_pred=precomputed_seg_pred,
                )
                if not gate_ok:
                    quality_gate_rejected.append(
                        {
                            "sample_key": sample.sample_key,
                            "source": sample.source,
                            "category": sample.category,
                            "product_slug": sample.product_slug,
                            "split_attempted": split,
                            "reason": gate_info["reason"],
                            "method": gate_info["method"],
                            "metrics": gate_info["metrics"],
                        }
                    )
                    continue

            # Mask priority:
            #   1. Direct ground-truth mask (`agnostic-mask` / `seasons-vitrine` / custom `_mask.png`)
            #   2. VITON-HD `agnostic-v3.2` diff against `image` (pixel-aligned pre-letterbox)
            #   3. VITON-HD `image-parse-agnostic-v3.2` (+ optional `image-parse-v3`)
            #   4. Local SegFormer ONNX (with strict AO_DAI / OVERALL chin-jaw protection)
            #   5. OpenCV GrabCut anatomical fallback (with strict AO_DAI / OVERALL chin-jaw protection)
            mask_source = "grabcut_fallback"
            mask_u8: np.ndarray | None = None
            if sample.mask_path is not None and sample.mask_path.exists():
                raw_mask = load_mask_strip_exif(sample.mask_path)
                mask_u8 = letterbox_mask(raw_mask, args.width, args.height)
                mask_source = "ground_truth"
            if mask_u8 is None and sample.agnostic_image_path is not None and sample.agnostic_image_path.exists():
                agnostic_src_rgb = load_rgb_strip_exif(sample.agnostic_image_path)
                raw_diff_mask = derive_mask_from_viton_hd_agnostic(person_rgb, agnostic_src_rgb)
                if raw_diff_mask is not None:
                    mask_u8 = letterbox_mask(raw_diff_mask, args.width, args.height)
                    mask_source = "viton_hd_agnostic_diff"
            if mask_u8 is None and sample.parse_agnostic_path is not None and sample.parse_agnostic_path.exists():
                raw_parse_mask = derive_mask_from_viton_hd_parse(
                    sample.parse_agnostic_path,
                    sample.parse_v3_path,
                    target_hw=(person_rgb.shape[0], person_rgb.shape[1]),
                )
                if raw_parse_mask is not None:
                    mask_u8 = letterbox_mask(raw_parse_mask, args.width, args.height)
                    mask_source = "viton_hd_parse_diff"
            if mask_u8 is None and resolved_segformer_onnx is not None and resolved_segformer_onnx.exists():
                mask_u8 = generate_mask_segformer_onnx(
                    person_norm,
                    sample.category,
                    resolved_segformer_onnx,
                    precomputed_pred=precomputed_seg_pred,
                )
                if mask_u8 is not None:
                    mask_source = "segformer_onnx"
            if mask_u8 is None:
                mask_u8 = generate_mask_grabcut_fallback(person_norm, sample.category)
                mask_source = "grabcut_fallback"

            mask_coverage = round(float(np.count_nonzero(mask_u8 >= 127)) / float(args.width * args.height), 4)
            if human_gate_enabled and not sample.is_public_benchmark and not (0.035 <= mask_coverage <= 0.74):
                quality_gate_rejected.append(
                    {
                        "sample_key": sample.sample_key,
                        "source": sample.source,
                        "category": sample.category,
                        "product_slug": sample.product_slug,
                        "split_attempted": split,
                        "reason": "mask_coverage_out_of_range",
                        "method": f"mask_area_gate:{mask_source}",
                        "metrics": {"mask_coverage": mask_coverage},
                    }
                )
                continue

            agnostic_rgb = build_person_agnostic(person_norm, mask_u8)

            # Deterministic SHA-256 deduplication across normalized pair pixels + category
            hasher = hashlib.sha256()
            hasher.update(person_norm.tobytes())
            hasher.update(garment_norm.tobytes())
            hasher.update(sample.category.encode("utf-8"))
            pair_sha256 = hasher.hexdigest()

            if pair_sha256 in seen_hashes:
                dedup_skipped += 1
                continue
            seen_hashes.add(pair_sha256)

            sample_id = f"{sample.source}_{pair_sha256[:12]}"

            person_rel = f"{split}/person/{sample_id}.png"
            garment_rel = f"{split}/garment/{sample_id}.png"
            mask_rel = f"{split}/agnostic_mask/{sample_id}.png"
            agnostic_rel = f"{split}/person_agnostic/{sample_id}.png"

            save_clean_image_no_exif(person_norm, output_dir / person_rel, mode="RGB")
            save_clean_image_no_exif(garment_norm, output_dir / garment_rel, mode="RGB")
            save_clean_image_no_exif(mask_u8, output_dir / mask_rel, mode="L")
            save_clean_image_no_exif(agnostic_rgb, output_dir / agnostic_rel, mode="RGB")

            sample_domain = "public_benchmark" if sample.is_public_benchmark else "tryvibe"
            sample_weight = (
                1.0
                if split == "val"
                else (sample_weight_public if sample.is_public_benchmark else sample_weight_tryvibe)
            )
            record = {
                "id": sample_id,
                "split": split,
                "source": sample.source,
                "domain": sample_domain,
                "sampling_weight": float(sample_weight),
                "sample_weight": float(sample_weight),
                "category": sample.category,
                "product_slug": sample.product_slug,
                "color_key": sample.color_key,
                "width": args.width,
                "height": args.height,
                "person": person_rel,
                "garment": garment_rel,
                "agnostic_mask": mask_rel,
                "person_agnostic": agnostic_rel,
                "mask_source": mask_source,
                "mask_coverage": mask_coverage,
                "pair_sha256": pair_sha256,
                "exif_stripped": True,
                "letterbox_aspect_preserved": True,
                "person_letterbox": person_box,
                "garment_letterbox": garment_box,
                "augmentation": "none",
                "is_augmented": False,
                "is_catalog_variant": sample.is_variant,
                "zero_pii_source": True,
            }
            assert_record_zero_pii(record, context=f"sample_{sample_id}")
            records.append(record)
            split_counts[split] += 1
            if split == "train":
                domain_train_counts[sample_domain] = domain_train_counts.get(sample_domain, 0) + 1
            category_counts[sample.category] = category_counts.get(sample.category, 0) + 1
            mask_source_counts[mask_source] = mask_source_counts.get(mask_source, 0) + 1
            if sample.is_variant and split == "train":
                catalog_variant_train_count += 1

            if total_candidates >= 100 and ((idx + 1) % 100 == 0 or (idx + 1) == total_candidates):
                print(
                    f"[prepare_vton] processed {idx + 1}/{total_candidates} candidate pairs "
                    f"(train={split_counts['train']}, val={split_counts['val']}, "
                    f"dedup_skipped={dedup_skipped}, gate_rejected={len(quality_gate_rejected)})",
                    file=sys.stderr,
                    flush=True,
                )

            # Deterministic natural-pose & room-lighting augmentation strictly on `train` split (TryVibe assets)
            if enable_natural_pose_aug and split == "train" and not sample.is_public_benchmark:
                aug_variants = generate_natural_pose_and_lighting_variants(
                    person_norm,
                    garment_norm,
                    mask_u8,
                    pair_sha256=pair_sha256,
                    seed=args.seed,
                )
                for aug_name, aug_person, aug_garment, aug_mask in aug_variants:
                    aug_agnostic = build_person_agnostic(aug_person, aug_mask)
                    aug_hasher = hashlib.sha256()
                    aug_hasher.update(aug_person.tobytes())
                    aug_hasher.update(aug_garment.tobytes())
                    aug_hasher.update(sample.category.encode("utf-8"))
                    aug_hasher.update(aug_name.encode("utf-8"))
                    aug_sha256 = aug_hasher.hexdigest()

                    if aug_sha256 in seen_hashes:
                        dedup_skipped += 1
                        continue
                    seen_hashes.add(aug_sha256)

                    aug_id = f"{sample.source}_{aug_sha256[:12]}_{aug_name}"
                    aug_person_rel = f"train/person/{aug_id}.png"
                    aug_garment_rel = f"train/garment/{aug_id}.png"
                    aug_mask_rel = f"train/agnostic_mask/{aug_id}.png"
                    aug_agnostic_rel = f"train/person_agnostic/{aug_id}.png"

                    save_clean_image_no_exif(aug_person, output_dir / aug_person_rel, mode="RGB")
                    save_clean_image_no_exif(aug_garment, output_dir / aug_garment_rel, mode="RGB")
                    save_clean_image_no_exif(aug_mask, output_dir / aug_mask_rel, mode="L")
                    save_clean_image_no_exif(aug_agnostic, output_dir / aug_agnostic_rel, mode="RGB")

                    aug_cov = round(float(np.count_nonzero(aug_mask >= 127)) / float(args.width * args.height), 4)
                    aug_record = {
                        "id": aug_id,
                        "split": "train",
                        "source": sample.source,
                        "domain": "tryvibe",
                        "sampling_weight": float(sample_weight_tryvibe),
                        "sample_weight": float(sample_weight_tryvibe),
                        "category": sample.category,
                        "product_slug": sample.product_slug,
                        "color_key": sample.color_key,
                        "width": args.width,
                        "height": args.height,
                        "person": aug_person_rel,
                        "garment": aug_garment_rel,
                        "agnostic_mask": aug_mask_rel,
                        "person_agnostic": aug_agnostic_rel,
                        "mask_source": mask_source,
                        "mask_coverage": aug_cov,
                        "pair_sha256": aug_sha256,
                        "exif_stripped": True,
                        "letterbox_aspect_preserved": True,
                        "person_letterbox": person_box,
                        "garment_letterbox": garment_box,
                        "augmentation": aug_name,
                        "parent_sample_id": sample_id,
                        "is_augmented": True,
                        "is_catalog_variant": sample.is_variant,
                        "zero_pii_source": True,
                    }
                    assert_record_zero_pii(aug_record, context=f"sample_{aug_id}")
                    records.append(aug_record)
                    split_counts["train"] += 1
                    domain_train_counts["tryvibe"] += 1
                    category_counts[sample.category] = category_counts.get(sample.category, 0) + 1
                    mask_source_counts[mask_source] = mask_source_counts.get(mask_source, 0) + 1
                    augmented_train_count += 1
                    augmentation_type_counts[aug_name] = augmentation_type_counts.get(aug_name, 0) + 1

        # Guarantee non-empty val split if dataset has >= 2 samples (before computing final train weights)
        if split_counts["val"] == 0 and len(records) >= 2:
            # Prefer moving a non-augmented base record into val
            move_idx = len(records) - 1
            for i in range(len(records) - 1, -1, -1):
                if not records[i].get("is_augmented", False):
                    move_idx = i
                    break
            last = records[move_idx]
            for field in ("person", "garment", "agnostic_mask", "person_agnostic"):
                src_p = output_dir / last[field]
                new_rel = last[field].replace("train/", "val/", 1)
                dst_p = output_dir / new_rel
                dst_p.parent.mkdir(parents=True, exist_ok=True)
                os.replace(src_p, dst_p)
                last[field] = new_rel
            moved_domain = str(last.get("domain", "tryvibe"))
            last["split"] = "val"
            last["sampling_weight"] = 1.0
            last["sample_weight"] = 1.0
            split_counts["train"] -= 1
            split_counts["val"] += 1
            domain_train_counts[moved_domain] = max(0, domain_train_counts.get(moved_domain, 0) - 1)

        # Recompute final combined domain + category-balanced sampling_weight against ACTUAL train records
        category_balance_summary = compute_combined_sampling_weights(
            records,
            public_mix_ratio=args.public_mix_ratio,
            category_balance_alpha=args.category_balance_alpha,
        )
        if domain_train_counts["tryvibe"] > 0 and domain_train_counts["public_benchmark"] > 0:
            mix_summary["tryvibe_sampling_weight"] = category_balance_summary["tryvibe_mean_weight"]
            mix_summary["public_sampling_weight"] = category_balance_summary["public_mean_weight"]
            mix_summary["effective_public_ratio"] = category_balance_summary["effective_public_ratio"]
            mix_summary["materialized_train_tryvibe"] = domain_train_counts["tryvibe"]
            mix_summary["materialized_train_public"] = domain_train_counts["public_benchmark"]

        # 6. Write metadata.jsonl & dataset-manifest.json
        metadata_path = output_dir / "metadata.jsonl"
        with metadata_path.open("w", encoding="utf-8") as fh:
            for rec in records:
                fh.write(json.dumps(rec, ensure_ascii=False) + "\n")

        manifest = {
            "schema_version": "2.0.0",
            "generated_at": datetime.now(timezone.utc).isoformat(),
            "mode": "dry_run" if args.dry_run else "full",
            "zero_pii_verified": True,
            "zero_pii_self_test": pii_self_test,
            "allowed_public_sources": list(ALLOWED_PUBLIC_SOURCES),
            "resolution": {"width": args.width, "height": args.height},
            "rejected_non_human_samples": len(quality_gate_rejected),
            "normalization": {
                "method": "soft_edge_letterbox",
                "aspect_ratio_preserved": True,
                "exif_stripped": True,
                "deduplication": "sha256_pixel_pair",
                "val_split_preserved": bool(preserved_val_records),
                "existing_tryvibe_dir_used": str(args.existing_tryvibe_dir) if args.existing_tryvibe_dir else None,
            },
            "quality_gate": {
                "human_only_enabled": human_gate_enabled,
                "segformer_onnx_used": str(resolved_segformer_onnx.name) if resolved_segformer_onnx else None,
                "ao_dai_chin_guard_enabled": True,
                "rejected_non_human_samples": len(quality_gate_rejected),
                "rejected_count": len(quality_gate_rejected),
            },
            "quality_gate_rejected": quality_gate_rejected,
            "augmentations": {
                "include_augmentations": bool(args.include_augmentations),
                "augment_natural_poses": enable_natural_pose_aug,
                "catalog_color_variants_in_train": catalog_variant_train_count,
                "natural_pose_lighting_variants_in_train": augmented_train_count,
                "by_type": augmentation_type_counts,
                "val_split_augmented": False,
            },
            "discovered_inventory": {
                "seasons_vitrine_pairs": len(vitrine_samples),
                "seeds_catalog_pairs": len(catalog_samples),
                "minio_catalog_pairs": len(minio_samples),
                "custom_curated_pairs": len(custom_samples),
                "existing_tryvibe_train_pairs": len(existing_tv_train_records),
                "existing_tryvibe_val_pairs": len(existing_tv_val_records),
                "public_tryon_models_available": tryon_models_count,
                "external_public_benchmark_pairs": len(public_samples),
                "external_viton_hd_pairs": len(viton_hd_samples),
                "external_dresscode_pairs": len(dresscode_samples),
                "source_manifest_schema": existing_tv_manifest.get("schema_version") if existing_tv_manifest else None,
            },
            "anti_forgetting_mix": mix_summary,
            "category_balance": category_balance_summary,
            "counts": {
                "materialized_total": len(records),
                "train": split_counts["train"],
                "val": split_counts["val"],
                "train_tryvibe": domain_train_counts["tryvibe"],
                "train_public_benchmark": domain_train_counts["public_benchmark"],
                "train_base_real": split_counts["train"] - augmented_train_count,
                "train_augmented": augmented_train_count,
                "dedup_skipped": dedup_skipped,
                "rejected_non_human_samples": len(quality_gate_rejected),
                "quality_gate_rejected": len(quality_gate_rejected),
                "by_category": category_counts,
                "by_mask_source": mask_source_counts,
            },
            "layout": {
                "train_dirs": [
                    "train/person",
                    "train/garment",
                    "train/agnostic_mask",
                    "train/person_agnostic",
                ],
                "val_dirs": [
                    "val/person",
                    "val/garment",
                    "val/agnostic_mask",
                    "val/person_agnostic",
                ],
                "metadata_jsonl": "metadata.jsonl",
            },
        }
        assert_record_zero_pii(manifest, context="dataset_manifest")
        manifest_path = output_dir / "dataset-manifest.json"
        manifest_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

        # 7. Final post-write Zero-PII audit across entire output directory
        final_scan = scan_directory_zero_pii(output_dir)

        discovered_tv_total = (
            len(existing_tv_train_records) + len(existing_tv_val_records) + len(custom_samples)
            if args.existing_tryvibe_dir is not None
            else len(tryvibe_samples)
        )
        summary = {
            "status": "PASS",
            "mode": manifest["mode"],
            "output_dir": str(output_dir),
            "resolution": f"{args.width}x{args.height}",
            "discovered_tryvibe_pairs": discovered_tv_total,
            "discovered_minio_catalog_pairs": len(minio_samples),
            "discovered_custom_curated_pairs": len(custom_samples),
            "discovered_public_benchmark_pairs": len(public_samples),
            "materialized_pairs": len(records),
            "rejected_non_human_samples": len(quality_gate_rejected),
            "splits": split_counts,
            "train_by_domain": domain_train_counts,
            "anti_forgetting_mix": mix_summary,
            "category_balance": category_balance_summary,
            "quality_gate": manifest["quality_gate"],
            "augmentations": manifest["augmentations"],
            "by_category": category_counts,
            "by_mask_source": mask_source_counts,
            "dedup_skipped": dedup_skipped,
            "zero_pii_post_scan": final_scan,
        }
        print(json.dumps(summary, indent=2, ensure_ascii=False))
        return 0

    except ZeroPIIViolationError as exc:
        print(f"[ZERO-PII GATE ABORT] {exc}", file=sys.stderr)
        return 2
    except Exception as exc:
        print(f"[ERROR] {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
