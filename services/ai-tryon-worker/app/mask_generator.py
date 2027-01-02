from __future__ import annotations

import gc
import inspect
import json
import logging
import os
import re
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

import cv2
import numpy as np
from PIL import Image

logger = logging.getLogger("atelier.ai_tryon_worker.mask")

ClothType = Literal["upper", "lower", "overall", "outerwear"]
MaskBackend = Literal["segformer_onnx", "opencv_anatomical_skin_guard"]
SleeveStyle = Literal["sleeveless", "short_sleeve", "long_sleeve"]

POSE_TOO_CLOSE_WARNING = "Step back · Lùi lại 1 bước để gương thấy rõ vai & thân áo"
POSE_FACE_HEIGHT_MAX_RATIO = 0.34
HAND_PROTECT_BOTTOM_FRACTION = 0.14

_POSE_CHIN_SYNTHETIC_INDEX = 99

_NAMED_POSE_LANDMARK_INDEX: dict[str, int] = {
    "nose": 0,
    "left_eye_inner": 1,
    "left_eye": 2,
    "left_eye_outer": 3,
    "right_eye_inner": 4,
    "right_eye": 5,
    "right_eye_outer": 6,
    "left_ear": 7,
    "right_ear": 8,
    "mouth_left": 9,
    "mouth_right": 10,
    "left_shoulder": 11,
    "right_shoulder": 12,
    "left_elbow": 13,
    "right_elbow": 14,
    "left_wrist": 15,
    "right_wrist": 16,
    "left_pinky": 17,
    "right_pinky": 18,
    "left_index": 19,
    "right_index": 20,
    "left_thumb": 21,
    "right_thumb": 22,
    "left_hip": 23,
    "right_hip": 24,
    "left_knee": 25,
    "right_knee": 26,
    "left_ankle": 27,
    "right_ankle": 28,
    "left_heel": 29,
    "right_heel": 30,
    "left_foot_index": 31,
    "right_foot_index": 32,
    # Compact lowercase aliases for pre-lowercased camelCase payloads
    "lefteye": 2,
    "righteye": 5,
    "leftear": 7,
    "rightear": 8,
    "mouthleft": 9,
    "mouthright": 10,
    "leftshoulder": 11,
    "rightshoulder": 12,
    "leftelbow": 13,
    "rightelbow": 14,
    "leftwrist": 15,
    "rightwrist": 16,
    "leftpinky": 17,
    "rightpinky": 18,
    "leftindex": 19,
    "rightindex": 20,
    "leftthumb": 21,
    "rightthumb": 22,
    "lefthip": 23,
    "righthip": 24,
    "leftknee": 25,
    "rightknee": 26,
    "leftankle": 27,
    "rightankle": 28,
}


def _canonical_pose_key(raw_key: str) -> str:
    """Normalize camelCase / kebab-case / spaced landmark names into snake_case."""
    s = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", str(raw_key).strip())
    return re.sub(r"[\s\-]+", "_", s).lower().strip("_")

# TryVibe 8-class fine-tuned SegFormer-B0 label indices (matches ml/vton-train/train_segformer_local_4gb.py 1:1)
# 0: BACKGROUND, 1: FACE, 2: ARMS, 3: UPPER, 4: LOWER, 5: OVERALL, 6: OUTERWEAR, 7: AO_DAI
# Upper / outerwear / overall INCLUDE class 2 (ARMS) so bare arms & short sleeves are inpainted
# cleanly without "4 arms" or sleeve bleed (bottom ~18% wrist/hand region stays protected).
_TRYVIBE_8_CLOTH_MAP: dict[str, tuple[int, ...]] = {
    "upper": (2, 3, 6, 7),
    "outerwear": (2, 3, 6, 7),
    "lower": (4,),
    "overall": (2, 3, 4, 5, 6, 7),
}
_TRYVIBE_8_BASE_CLOTH_MAP: dict[str, tuple[int, ...]] = {
    "upper": (3, 6, 7),
    "outerwear": (3, 6, 7),
    "lower": (4,),
    "overall": (3, 4, 5, 6, 7),
}
_TRYVIBE_8_ARM_CLASSES: tuple[int, ...] = (2,)
_TRYVIBE_8_FACE_CLASSES: tuple[int, ...] = (1,)
_TRYVIBE_8_PROTECT_CLASSES: tuple[int, ...] = (1,)
# Canonical TryVibe-8 classes (label_map.json / train_segformer_local_4gb.py):
# 5: OVERALL, 6: OUTERWEAR, 7: AO_DAI (NEVER class 4 which is LOWER!)
_TRYVIBE_8_AUX_FUSION_CLASSES: dict[str, tuple[int, ...]] = {
    "overall": (7, 5),
    "outerwear": (6,),
}
_CANONICAL_SEGFORMER_NAMES: tuple[str, str] = (
    "segformer_b2_clothes.onnx",
    "segformer_b0_clothes.onnx",
)

# Standard 18-class ATR/SegFormer clothes label indices
# 1: Hat, 2: Hair, 3: Sunglasses, 4: Upper-clothes, 5: Skirt, 6: Pants, 7: Dress,
# 8: Belt, 11: Face, 14: Left-arm, 15: Right-arm, 17: Scarf
# Upper / outerwear / overall INCLUDE 14 (Left-arm) & 15 (Right-arm) so short-sleeve cuffs
# and bare upper arms are erased cleanly without "4 arms" artifacts (bottom ~18% hands stay protected).
_ATR_18_CLOTH_MAP: dict[str, tuple[int, ...]] = {
    "upper": (4, 7, 14, 15, 17),
    "outerwear": (4, 7, 14, 15, 17),
    "lower": (5, 6, 8),
    "overall": (4, 5, 6, 7, 8, 14, 15, 17),
}
_ATR_18_BASE_CLOTH_MAP: dict[str, tuple[int, ...]] = {
    "upper": (4, 7, 17),
    "outerwear": (4, 7, 17),
    "lower": (5, 6, 8),
    "overall": (4, 5, 6, 7, 8, 17),
}
_ATR_18_ARM_CLASSES: tuple[int, ...] = (14, 15)
_ATR_18_FACE_CLASSES: tuple[int, ...] = (11,)
_ATR_18_PROTECT_CLASSES: tuple[int, ...] = (1, 2, 3, 11)

_IMAGENET_MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32)
_IMAGENET_STD = np.array([0.229, 0.224, 0.225], dtype=np.float32)


def normalize_cloth_type(raw: str | None) -> ClothType:
    val = (raw or "upper").strip().lower().replace("-", "_").replace(" ", "_")
    if val in ("lower", "bottom", "bottoms", "pants", "trousers", "skirt"):
        return "lower"
    if val in ("overall", "one_piece", "onepiece", "dress", "dresses", "full", "full_body", "ao_dai"):
        return "overall"
    if val in ("outerwear", "jacket", "coat", "blazer", "cardigan", "trench"):
        return "outerwear"
    return "upper"


def normalize_sleeve_style_hint(raw: Any) -> SleeveStyle | None:
    """Normalize optional vision `sleeveStyleHint` into `'sleeveless' | 'short_sleeve' | 'long_sleeve'`."""
    if not isinstance(raw, str):
        return None
    cleaned = raw.strip().lower().replace("-", "_").replace(" ", "_")
    if cleaned in ("sleeveless", "no_sleeve", "tank", "strapless"):
        return "sleeveless"
    if cleaned in ("short_sleeve", "short", "half_sleeve", "cap_sleeve"):
        return "short_sleeve"
    if cleaned in ("long_sleeve", "long", "full_sleeve"):
        return "long_sleeve"
    return None


def normalize_vision_hints(
    vision_hints: dict[str, Any] | None,
) -> tuple[bool, bool, SleeveStyle | None]:
    """
    Parse optional `visionHints` dict into `(bare_skin_torso_detected, severe_backlit_detected, sleeve_style_hint)`.
    Supports both camelCase and snake_case field names.
    """
    if not isinstance(vision_hints, dict) or not vision_hints:
        return False, False, None

    def _as_bool(val: Any) -> bool:
        if isinstance(val, bool):
            return val
        if isinstance(val, (int, float)):
            return bool(val)
        if isinstance(val, str):
            return val.strip().lower() in ("1", "true", "yes", "on")
        return False

    bare_raw = vision_hints.get(
        "bareSkinTorsoDetected",
        vision_hints.get("bare_skin_torso_detected", False),
    )
    backlit_raw = vision_hints.get(
        "severeBacklitDetected",
        vision_hints.get("severe_backlit_detected", False),
    )
    sleeve_raw = vision_hints.get(
        "sleeveStyleHint",
        vision_hints.get("sleeve_style_hint"),
    )
    return _as_bool(bare_raw), _as_bool(backlit_raw), normalize_sleeve_style_hint(sleeve_raw)


def _extract_short_bottom_hints(
    vision_hints: dict[str, Any] | None,
    *,
    is_short_bottom: bool | None = None,
    max_lower_y: int | float | None = None,
) -> tuple[bool | None, float | None]:
    """Parse optional `isShortBottom` / `maxLowerY` flags from explicit args or `vision_hints`."""
    resolved_short: bool | None = is_short_bottom
    resolved_max_y: float | None = float(max_lower_y) if isinstance(max_lower_y, (int, float)) else None
    if isinstance(vision_hints, dict) and vision_hints:
        if resolved_short is None:
            raw_sb = vision_hints.get("isShortBottom", vision_hints.get("is_short_bottom"))
            if isinstance(raw_sb, bool):
                resolved_short = raw_sb
            elif isinstance(raw_sb, str) and raw_sb.strip():
                resolved_short = raw_sb.strip().lower() in ("1", "true", "yes", "on")
        if resolved_max_y is None:
            raw_my = vision_hints.get("maxLowerY", vision_hints.get("max_lower_y"))
            if isinstance(raw_my, (int, float)):
                resolved_max_y = float(raw_my)
    return resolved_short, resolved_max_y


@dataclass(frozen=True)
class MaskGenerationResult:
    """Structured output of the 100% offline garment/body agnostic mask generator."""

    binary_mask: np.ndarray        # uint8 (H, W) in {0, 255}
    soft_mask: np.ndarray          # float32 (H, W) in [0.0, 1.0]
    face_protect_mask: np.ndarray  # uint8 (H, W) in {0, 255}
    mask_pil: Image.Image          # PIL 'L' image (W, H)
    backend: MaskBackend
    cloth_type: ClothType
    masked_ratio: float
    face_protected_pixels: int
    pose_too_close: bool = False
    pose_warning: str | None = None
    sleeve_style: SleeveStyle | None = None
    parse_map: np.ndarray | None = None  # uint8 (H, W) SegFormer ATR-18 labels of the person


class OfflineAgnosticMaskGenerator:
    """
    100% offline garment/body agnostic mask generator:
      - Priority 1: Loads local fine-tuned SegFormer ONNX (`LOCAL_VTON_SEGFORMER_ONNX`)
        via `onnxruntime` (`CPUExecutionProvider`, < 120 MB RAM) if present on disk,
        with automatic idle unloading.
      - Priority 2: Pure offline OpenCV/HSV/YCrCb skin+face preservation + anatomical
        torso/lower/overall zone mask generator with configurable dilation (default 16px)
        so old shirts/collars are completely erased by Diffusion while keeping face/neck/hands
        100% untouched.
    """

    def __init__(
        self,
        *,
        segformer_onnx_path: str | Path | None = None,
        dilation_px: int = 16,
    ) -> None:
        self.segformer_onnx_path = (
            Path(segformer_onnx_path).resolve()
            if segformer_onnx_path is not None and str(segformer_onnx_path).strip()
            else None
        )
        self.dilation_px = max(0, int(dilation_px))
        self._lock = threading.Lock()
        self._ort_session: Any = None
        self._ort_active_path: Path | None = None
        self._ort_input_name: str = ""
        self._ort_input_hw: tuple[int, int] = (512, 384)  # (H, W)
        self._ort_dynamic_hw: bool = True
        self._ort_aux_b0_session: Any = None
        self._ort_aux_b0_input_name: str = ""
        self._ort_aux_b0_input_hw: tuple[int, int] = (512, 384)  # (H, W)
        self._ort_aux_b0_label_map: dict[str, tuple[int, ...]] = dict(_TRYVIBE_8_AUX_FUSION_CLASSES)
        self._last_used_at: float = 0.0
        self._haar_cascade: Any = None
        self._haar_initialized: bool = False
        self._tls = threading.local()

    def _resolve_active_onnx_path(self) -> Path | None:
        if not self.segformer_onnx_path:
            return None
        if self.segformer_onnx_path.name in _CANONICAL_SEGFORMER_NAMES:
            b2_sibling = self.segformer_onnx_path.parent / "segformer_b2_clothes.onnx"
            if b2_sibling.is_file():
                return b2_sibling
            b0_sibling = self.segformer_onnx_path.parent / "segformer_b0_clothes.onnx"
            if b0_sibling.is_file():
                return b0_sibling
            return None
        if self.segformer_onnx_path.is_file():
            return self.segformer_onnx_path
        return None

    def _resolve_aux_b0_onnx_path(self) -> Path | None:
        active = self._ort_active_path or self._resolve_active_onnx_path()
        if active is None or active.name != "segformer_b2_clothes.onnx":
            return None
        b0_sibling = active.parent / "segformer_b0_clothes.onnx"
        return b0_sibling if b0_sibling.is_file() else None

    @staticmethod
    def _load_aux_b0_fusion_classes(b0_path: Path) -> dict[str, tuple[int, ...]]:
        """Read sibling `label_map.json` when available; default to canonical TryVibe-8 taxonomy."""
        mapping = dict(_TRYVIBE_8_AUX_FUSION_CLASSES)
        label_map_file = b0_path.parent / "label_map.json"
        if not label_map_file.is_file():
            return mapping
        try:
            data = json.loads(label_map_file.read_text(encoding="utf-8"))
            label2id = data.get("label2id") if isinstance(data, dict) else None
            if isinstance(label2id, dict):
                norm = {str(k).strip().upper(): int(v) for k, v in label2id.items() if isinstance(v, int)}
                overall_ids = tuple(
                    cid for key in ("AO_DAI", "OVERALL") if (cid := norm.get(key)) is not None
                )
                if overall_ids:
                    mapping["overall"] = overall_ids
                outerwear_id = norm.get("OUTERWEAR")
                if outerwear_id is not None:
                    mapping["outerwear"] = (outerwear_id,)
        except Exception as exc:
            logger.debug("Could not parse %s (%s); using canonical TryVibe-8 ids.", label_map_file, exc)
        return mapping

    @property
    def segformer_onnx_file_exists(self) -> bool:
        return self._resolve_active_onnx_path() is not None

    @property
    def onnxruntime_available(self) -> bool:
        try:
            import importlib.util

            return importlib.util.find_spec("onnxruntime") is not None
        except Exception:
            return False

    @property
    def segformer_onnx_ready(self) -> bool:
        return self.segformer_onnx_file_exists and self.onnxruntime_available

    @property
    def session_loaded(self) -> bool:
        return self._ort_session is not None or self._ort_aux_b0_session is not None

    def unload(self) -> bool:
        """Release ONNX Runtime session(s) (primary + auxiliary B0) from RAM immediately."""
        with self._lock:
            was_loaded = (
                self._ort_session is not None
                or self._ort_aux_b0_session is not None
            )
            self._ort_session = None
            self._ort_active_path = None
            self._ort_input_name = ""
            self._ort_aux_b0_session = None
            self._ort_aux_b0_input_name = ""
            self._last_used_at = 0.0
        if was_loaded:
            gc.collect()
            logger.info("Unloaded offline SegFormer ONNX session(s) from RAM.")
        return was_loaded

    def maybe_unload_if_idle(self, idle_seconds: float) -> bool:
        if not self.session_loaded:
            return False
        if self._last_used_at <= 0:
            return False
        if (time.monotonic() - self._last_used_at) >= max(1.0, float(idle_seconds)):
            return self.unload()
        return False

    def _ensure_ort_session(self) -> Any | None:
        if not self.segformer_onnx_file_exists:
            return None
        with self._lock:
            if self._ort_session is not None:
                self._last_used_at = time.monotonic()
                return self._ort_session
            try:
                import onnxruntime as ort  # type: ignore[import-not-found]
            except ImportError:
                return None

            try:
                opts = ort.SessionOptions()
                opts.intra_op_num_threads = min(8, max(4, os.cpu_count() or 8))
                opts.inter_op_num_threads = 1
                opts.enable_cpu_mem_arena = True
                opts.enable_mem_pattern = True
                opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL

                active_onnx = self._resolve_active_onnx_path()
                if active_onnx is None:
                    return None
                session = ort.InferenceSession(
                    str(active_onnx),
                    sess_options=opts,
                    providers=["CPUExecutionProvider"],
                )
                inputs = session.get_inputs()
                if not inputs:
                    return None
                inp = inputs[0]
                self._ort_input_name = inp.name
                shape = inp.shape
                if isinstance(shape, (list, tuple)) and len(shape) == 4:
                    has_fixed_h = isinstance(shape[2], int) and shape[2] > 0
                    has_fixed_w = isinstance(shape[3], int) and shape[3] > 0
                    h_dim = int(shape[2]) if has_fixed_h else 512
                    w_dim = int(shape[3]) if has_fixed_w else 384
                    self._ort_input_hw = (h_dim, w_dim)
                    self._ort_dynamic_hw = not (has_fixed_h and has_fixed_w)
                self._ort_session = session
                self._ort_active_path = active_onnx
                self._last_used_at = time.monotonic()
                logger.info(
                    "Loaded offline SegFormer ONNX from %s (input=%s, dynamic=%s).",
                    active_onnx,
                    self._ort_input_hw,
                    self._ort_dynamic_hw,
                )
                return self._ort_session
            except Exception as exc:
                logger.warning(
                    "Failed loading SegFormer ONNX (%s); falling back to OpenCV anatomical mask.",
                    exc,
                )
                return None

    def _ensure_aux_b0_ort_session(self) -> Any | None:
        """
        Lazy-load sibling TryVibe 8-class `segformer_b0_clothes.onnx` on CPU strictly when
        canonical `segformer_b2_clothes.onnx` is active, for Ao Dai / Outerwear dual fusion.
        """
        b0_path = self._resolve_aux_b0_onnx_path()
        if b0_path is None:
            return None
        with self._lock:
            if self._ort_aux_b0_session is not None:
                self._last_used_at = time.monotonic()
                return self._ort_aux_b0_session
            try:
                import onnxruntime as ort  # type: ignore[import-not-found]
            except ImportError:
                return None

            try:
                opts = ort.SessionOptions()
                opts.intra_op_num_threads = min(4, max(2, os.cpu_count() or 4))
                opts.inter_op_num_threads = 1
                opts.enable_cpu_mem_arena = False
                opts.enable_mem_pattern = False
                opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_BASIC
                session = ort.InferenceSession(
                    str(b0_path),
                    sess_options=opts,
                    providers=["CPUExecutionProvider"],
                )
                inputs = session.get_inputs()
                if not inputs:
                    return None
                inp = inputs[0]
                self._ort_aux_b0_input_name = inp.name
                shape = inp.shape
                hw = (512, 384)
                if isinstance(shape, (list, tuple)) and len(shape) == 4:
                    h_dim = int(shape[2]) if isinstance(shape[2], int) and shape[2] > 0 else 512
                    w_dim = int(shape[3]) if isinstance(shape[3], int) and shape[3] > 0 else 384
                    hw = (h_dim, w_dim)
                self._ort_aux_b0_input_hw = hw
                self._ort_aux_b0_label_map = self._load_aux_b0_fusion_classes(b0_path)
                self._ort_aux_b0_session = session
                self._last_used_at = time.monotonic()
                logger.info(
                    "Lazy-loaded auxiliary TryVibe-B0 ONNX from %s (input=%s, fusion_map=%s).",
                    b0_path,
                    self._ort_aux_b0_input_hw,
                    self._ort_aux_b0_label_map,
                )
                return self._ort_aux_b0_session
            except Exception as exc:
                logger.debug("Auxiliary TryVibe-B0 ONNX load skipped (%s).", exc)
                return None

    def _get_haar_face_cascade(self) -> Any | None:
        if self._haar_initialized:
            return self._haar_cascade
        self._haar_initialized = True
        try:
            cascade_path = Path(cv2.data.haarcascades) / "haarcascade_frontalface_default.xml"
            if cascade_path.is_file():
                clf = cv2.CascadeClassifier(str(cascade_path))
                if not clf.empty():
                    self._haar_cascade = clf
        except Exception:
            self._haar_cascade = None
        return self._haar_cascade

    @staticmethod
    def apply_backlit_clahe_rgb(rgb: np.ndarray) -> np.ndarray:
        """
        Apply gentle CIE-LAB L-channel CLAHE (`clipLimit=2.2, tileGridSize=(8, 8)`) on a working
        copy of `rgb` strictly for mask parsing so dark/backlit silhouettes get crisp clothing
        and skin boundaries without blowing out skin tones or mutating original portrait pixels.
        """
        work = np.asarray(rgb, dtype=np.uint8).copy()
        if work.ndim != 3 or work.shape[2] < 3 or work.shape[0] < 8 or work.shape[1] < 8:
            return work
        lab = cv2.cvtColor(work[:, :, :3], cv2.COLOR_RGB2LAB)
        clahe = cv2.createCLAHE(clipLimit=2.2, tileGridSize=(8, 8))
        lab[:, :, 0] = clahe.apply(lab[:, :, 0])
        return cv2.cvtColor(lab, cv2.COLOR_LAB2RGB)

    _apply_backlit_clahe_rgb = apply_backlit_clahe_rgb

    def _detect_skin_and_face_protect_mask(
        self,
        rgb: np.ndarray,
        *,
        bare_skin_torso_hint: bool = False,
    ) -> tuple[np.ndarray, int, np.ndarray, int | None]:
        """
        Build a strict uint8 `{0, 255}` protection mask covering:
          1. Head / face / hair / neck (via Haar face detector + HSV/YCrCb skin segmentation
             in upper head band + anatomical head safety oval)
          2. Forearms / hands skin pixels along outer body edges
        Returns `(protect_mask, head_bottom_y, head_only_mask, detected_face_height_px)`.
        """
        h, w = rgb.shape[:2]
        protect = np.zeros((h, w), dtype=np.uint8)

        # 1. Dual color-space skin segmentation (HSV + YCrCb)
        hsv = cv2.cvtColor(rgb, cv2.COLOR_RGB2HSV)
        ycrcb = cv2.cvtColor(rgb, cv2.COLOR_RGB2YCrCb)

        hsv_low1 = cv2.inRange(hsv, np.array([0, 25, 50], dtype=np.uint8), np.array([25, 225, 255], dtype=np.uint8))
        hsv_low2 = cv2.inRange(hsv, np.array([160, 25, 50], dtype=np.uint8), np.array([180, 225, 255], dtype=np.uint8))
        hsv_skin = cv2.bitwise_or(hsv_low1, hsv_low2)
        ycrcb_skin = cv2.inRange(
            ycrcb,
            np.array([40, 133, 73], dtype=np.uint8),
            np.array([255, 178, 132], dtype=np.uint8),
        )
        skin = cv2.bitwise_and(hsv_skin, ycrcb_skin)
        skin_kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
        skin = cv2.morphologyEx(skin, cv2.MORPH_OPEN, skin_kernel)
        skin = cv2.morphologyEx(skin, cv2.MORPH_CLOSE, skin_kernel)

        # 2. Haar frontal face detection (when facial landmarks are visible)
        face_box: tuple[int, int, int, int] | None = None
        cascade = self._get_haar_face_cascade()
        if cascade is not None:
            try:
                gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
                min_face = max(24, int(min(h, w) * 0.08))
                faces = cascade.detectMultiScale(
                    gray,
                    scaleFactor=1.1,
                    minNeighbors=4,
                    minSize=(min_face, min_face),
                )
                if len(faces) > 0:
                    # Prefer upper-half largest face
                    upper_faces = [f for f in faces if f[1] < int(h * 0.48)]
                    candidates = upper_faces if upper_faces else list(faces)
                    best = max(candidates, key=lambda f: int(f[2]) * int(f[3]))
                    face_box = (int(best[0]), int(best[1]), int(best[2]), int(best[3]))
            except Exception:
                face_box = None

        head_bottom_y = int(h * 0.25)
        detected_face_height_px: int | None = None

        if face_box is not None:
            fx, fy, fw, fh = face_box
            detected_face_height_px = fh
            cx = fx + fw // 2
            cy = fy + fh // 2
            # Protect face + hair crown + ears + neck cleanly
            cv2.ellipse(
                protect,
                (cx, max(0, cy - int(fh * 0.14))),
                (max(12, int(fw * 0.72)), max(16, int(fh * 0.88))),
                0,
                0,
                360,
                255,
                -1,
            )
            # Protect upper chin margin only (never lock shirt/polo collar pixels below chin!)
            neck_top = fy + fh - 4
            neck_bot = min(h, fy + (fh + 2 if bare_skin_torso_hint else int(fh * 1.06)))
            neck_half_w = max(8, int(fw * 0.24))
            cv2.rectangle(
                protect,
                (max(0, cx - neck_half_w), max(0, neck_top)),
                (min(w - 1, cx + neck_half_w), neck_bot),
                255,
                -1,
            )
            max_hb_ratio = 0.26 if bare_skin_torso_hint else 0.31
            head_bottom_y = min(int(h * max_hb_ratio), max(int(h * 0.19), neck_bot))
        else:
            # Estimate head/neck region from skin pixels in top head band (capped above shoulders when bare-torso)
            top_band = np.zeros_like(skin)
            top_y1 = int(h * (0.22 if bare_skin_torso_hint else 0.32))
            x0_head = int(w * (0.28 if bare_skin_torso_hint else 0.22))
            x1_head = int(w * (0.72 if bare_skin_torso_hint else 0.78))
            top_band[:top_y1, x0_head:x1_head] = skin[:top_y1, x0_head:x1_head]

            ys, xs = np.where(top_band > 0)
            if len(ys) >= max(40 if bare_skin_torso_hint else 60, int(h * w * 0.0012)):
                y_min, y_max = int(ys.min()), int(ys.max())
                x_min, x_max = int(xs.min()), int(xs.max())
                cx = (x_min + x_max) // 2
                cy = (y_min + y_max) // 2
                rx = max(int(w * 0.08), int((x_max - x_min) * (0.58 if bare_skin_torso_hint else 0.68)))
                ry = max(int(h * 0.065), int((y_max - y_min) * (0.56 if bare_skin_torso_hint else 0.65)))
                # Head + hair crown ellipse
                cv2.ellipse(
                    protect,
                    (cx, max(0, cy - int(ry * 0.18))),
                    (rx, int(ry * (1.02 if bare_skin_torso_hint else 1.15))),
                    0,
                    0,
                    360,
                    255,
                    -1,
                )
                protect[:top_y1, x0_head:x1_head] = cv2.bitwise_or(
                    protect[:top_y1, x0_head:x1_head],
                    top_band[:top_y1, x0_head:x1_head],
                )
                if bare_skin_torso_hint:
                    head_bottom_y = min(int(h * 0.24), max(int(h * 0.19), y_max + 2))
                    protect[head_bottom_y + 1 :, :] = 0
                    detected_face_height_px = max(16, y_max - y_min + 1)
                else:
                    head_bottom_y = min(int(h * 0.31), max(int(h * 0.22), y_max + 4))
                    # Also measure full connected skin blob height at head center for close-up guard
                    center_skin = np.zeros_like(skin)
                    center_skin[: int(h * 0.65), int(w * 0.12) : int(w * 0.88)] = skin[
                        : int(h * 0.65), int(w * 0.12) : int(w * 0.88)
                    ]
                    n_cc, cc_labels, cc_stats, _ = cv2.connectedComponentsWithStats(center_skin, connectivity=8)
                    seed_label = int(cc_labels[min(h - 1, max(0, cy)), min(w - 1, max(0, cx))])
                    if seed_label > 0 and seed_label < n_cc:
                        cc_h = int(cc_stats[seed_label, cv2.CC_STAT_HEIGHT])
                        cc_w = int(cc_stats[seed_label, cv2.CC_STAT_WIDTH])
                        top_head_w = max(16, x_max - x_min + 1)
                        if top_head_w <= int(w * 0.30) and cc_w > int(top_head_w * 1.45):
                            detected_face_height_px = max(16, y_max - y_min + 1)
                        else:
                            detected_face_height_px = cc_h
            else:
                # Fallback anatomical head/crown protection oval (top center)
                cv2.ellipse(
                    protect,
                    (w // 2, int(h * 0.14)),
                    (max(16, int(w * 0.11)), max(18, int(h * (0.085 if bare_skin_torso_hint else 0.11)))),
                    0,
                    0,
                    360,
                    255,
                    -1,
                )
                head_bottom_y = int(h * (0.22 if bare_skin_torso_hint else 0.25))

        close_k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7))
        head_only = cv2.morphologyEx(protect, cv2.MORPH_CLOSE, close_k)

        # 3. Protect hands/lower forearms skin pixels strictly outside central torso
        hands_zone = np.zeros_like(skin)
        y_hand_start = int(h * 0.48)
        hands_zone[y_hand_start:, : int(w * 0.27)] = skin[y_hand_start:, : int(w * 0.27)]
        hands_zone[y_hand_start:, int(w * 0.73) :] = skin[y_hand_start:, int(w * 0.73) :]
        # Keep skin blobs with meaningful area to avoid stray pixel noise
        num_labels, labels, stats, _ = cv2.connectedComponentsWithStats(hands_zone, connectivity=8)
        min_hand_area = max(48, int(h * w * 0.0008))
        for idx in range(1, num_labels):
            if int(stats[idx, cv2.CC_STAT_AREA]) >= min_hand_area:
                protect[labels == idx] = 255

        # Slight morphological closing for clean face/neck protection contour
        protect = cv2.morphologyEx(protect, cv2.MORPH_CLOSE, close_k)
        return protect, head_bottom_y, head_only, detected_face_height_px

    @staticmethod
    def _estimate_foreground_mask(rgb: np.ndarray) -> np.ndarray:
        """
        Estimate coarse person foreground mask by comparing LAB distance against image border
        background color. Always returns a valid uint8 `{0, 255}` mask.
        """
        h, w = rgb.shape[:2]
        lab = cv2.cvtColor(rgb, cv2.COLOR_RGB2LAB).astype(np.float32)
        border = max(6, min(h, w) // 28)
        samples = np.concatenate(
            [
                lab[:border, :, :].reshape(-1, 3),
                lab[:, :border, :].reshape(-1, 3),
                lab[:, -border:, :].reshape(-1, 3),
            ],
            axis=0,
        )
        bg_med = np.median(samples, axis=0)
        dist = np.linalg.norm(lab - bg_med[None, None, :], axis=2)
        fg = (dist > 14.0).astype(np.uint8) * 255

        k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))
        fg = cv2.morphologyEx(fg, cv2.MORPH_CLOSE, k)
        fg = cv2.morphologyEx(fg, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5)))
        return fg

    @staticmethod
    def _parse_pose_landmarks_px(
        pose_landmarks: list[dict[str, Any]] | dict[str, Any] | None,
        width: int,
        height: int,
    ) -> dict[int, tuple[float, float, float]]:
        """
        Parse optional MediaPipe Pose landmarks into `{landmark_idx: (x_px, y_px, visibility)}`.
        Supports:
          - List of dicts with `index`/`id` and `x`, `y` (normalized 0..1 or pixel coords)
          - Positional list of dicts (`[lm0, lm1, ...]`)
          - Dict keyed by integer/string index (`"15"`), snake_case (`"left_wrist"`),
            camelCase (`"leftShoulder"`, `"mouthLeft"`, `"leftIndex"`, `"chinY"`),
            and nested `pose_landmarks["landmarks"]` arrays!
        """
        if not pose_landmarks:
            return {}
        parsed: dict[int, tuple[float, float, float]] = {}

        def _extract_entry(idx: int, item: Any) -> None:
            if not isinstance(item, dict):
                return
            raw_x = item.get("x")
            raw_y = item.get("y")
            if raw_x is None or raw_y is None:
                return
            try:
                x_val = float(raw_x)
                y_val = float(raw_y)
                vis = float(item.get("visibility", item.get("score", 1.0)))
            except (TypeError, ValueError):
                return
            if not (np.isfinite(x_val) and np.isfinite(y_val) and np.isfinite(vis)):
                return
            # Normalized [0..1.5] coordinates -> scale to pixel space
            if -0.25 <= x_val <= 1.5 and -0.25 <= y_val <= 1.5:
                x_px = x_val * float(width)
                y_px = y_val * float(height)
            else:
                x_px = x_val
                y_px = y_val
            parsed[idx] = (
                float(np.clip(x_px, 0.0, max(0.0, float(width - 1)))),
                float(np.clip(y_px, 0.0, max(0.0, float(height - 1)))),
                vis,
            )

        def _extract_sequence(seq: list[Any] | tuple[Any, ...]) -> None:
            for pos, item in enumerate(seq):
                if not isinstance(item, dict):
                    continue
                raw_idx = item.get("index", item.get("id"))
                if raw_idx is None and isinstance(item.get("name"), str):
                    canon_name = _canonical_pose_key(item["name"])
                    raw_idx = _NAMED_POSE_LANDMARK_INDEX.get(canon_name)
                if raw_idx is None:
                    idx = pos
                else:
                    try:
                        idx = int(raw_idx)
                    except (TypeError, ValueError):
                        continue
                _extract_entry(idx, item)

        if isinstance(pose_landmarks, dict):
            # 1) Parse nested `landmarks` / `points` array or dict first so full 33-joint set is loaded
            for nested_key in ("landmarks", "poseLandmarks", "pose_landmarks", "points"):
                nested_val = pose_landmarks.get(nested_key)
                if isinstance(nested_val, (list, tuple)):
                    _extract_sequence(nested_val)
                elif isinstance(nested_val, dict):
                    for nk, nv in nested_val.items():
                        nc = _canonical_pose_key(str(nk))
                        if nc.isdigit():
                            _extract_entry(int(nc), nv)
                        elif nc in _NAMED_POSE_LANDMARK_INDEX:
                            _extract_entry(_NAMED_POSE_LANDMARK_INDEX[nc], nv)

            # 2) Parse top-level named / camelCase / indexed keys (plus scalar `chinY`)
            for k, v in pose_landmarks.items():
                canon_k = _canonical_pose_key(str(k))
                if canon_k in ("landmarks", "pose_landmarks", "points", "face_box", "facebox"):
                    continue
                if canon_k in ("chin_y", "chiny", "chin"):
                    if isinstance(v, (int, float)) and not isinstance(v, bool):
                        cy_val = float(v)
                        if np.isfinite(cy_val):
                            cy_px = cy_val * float(height) if -0.25 <= cy_val <= 1.5 else cy_val
                            parsed[_POSE_CHIN_SYNTHETIC_INDEX] = (
                                float(width) * 0.5,
                                float(np.clip(cy_px, 0.0, max(0.0, float(height - 1)))),
                                1.0,
                            )
                    elif isinstance(v, dict):
                        _extract_entry(_POSE_CHIN_SYNTHETIC_INDEX, v)
                elif canon_k.isdigit():
                    _extract_entry(int(canon_k), v)
                elif canon_k in _NAMED_POSE_LANDMARK_INDEX:
                    _extract_entry(_NAMED_POSE_LANDMARK_INDEX[canon_k], v)
        elif isinstance(pose_landmarks, (list, tuple)):
            _extract_sequence(pose_landmarks)
        return parsed

    @staticmethod
    def _detect_garment_sleeve_style(
        garment_image: Image.Image | np.ndarray | None,
    ) -> SleeveStyle:
        """
        Fast (< 3 ms, pure OpenCV/NumPy) geometric garment sleeve classifier.
        Segments garment foreground against border studio background color, computes its
        tight bounding box, and inspects lateral sleeve zones (`x < 0.22` & `x > 0.78` in
        `y in [0.18, 0.55]`, lower sleeve extension `y in [0.42, 0.68]` outside central torso
        `[0.25..0.75]`), aspect ratio, and separated-arm horizontal runs to classify:
          - `"sleeveless"` (spaghetti-strap / halter / sleeveless satin evening gowns, tanks)
          - `"short_sleeve"` (T-shirts, short-sleeve blouses / shirt-dresses)
          - `"long_sleeve"` (blazers, coats, sweaters, cardigans, long-sleeve tops)
        """
        if garment_image is None:
            return "long_sleeve"

        has_alpha = False
        alpha_arr: np.ndarray | None = None
        if isinstance(garment_image, Image.Image):
            w0, h0 = garment_image.size
            if h0 < 16 or w0 < 16:
                return "long_sleeve"
            src_img = garment_image
            max_side = max(h0, w0)
            if max_side > 192:
                scale = 192.0 / float(max_side)
                src_img = garment_image.resize(
                    (max(16, int(round(w0 * scale))), max(16, int(round(h0 * scale)))),
                    Image.Resampling.BILINEAR,
                )
            if src_img.mode in ("RGBA", "LA", "PA") or (
                src_img.mode == "P" and "transparency" in src_img.info
            ):
                rgba = np.asarray(src_img.convert("RGBA"), dtype=np.uint8)
                rgb = rgba[:, :, :3]
                alpha_arr = rgba[:, :, 3]
                has_alpha = float(np.mean(alpha_arr < 20)) >= 0.05
            else:
                rgb = np.asarray(src_img.convert("RGB"), dtype=np.uint8)
        else:
            arr = np.asarray(garment_image)
            if arr.ndim == 2:
                rgb = cv2.cvtColor(arr.astype(np.uint8), cv2.COLOR_GRAY2RGB)
            elif arr.ndim == 3 and arr.shape[2] == 4:
                rgb = arr[:, :, :3].astype(np.uint8)
                alpha_arr = arr[:, :, 3].astype(np.uint8)
                has_alpha = float(np.mean(alpha_arr < 20)) >= 0.05
            else:
                rgb = arr[:, :, :3].astype(np.uint8)
            h0, w0 = rgb.shape[:2]
            if h0 < 16 or w0 < 16:
                return "long_sleeve"
            max_side = max(h0, w0)
            if max_side > 192:
                scale = 192.0 / float(max_side)
                nw = max(16, int(round(w0 * scale)))
                nh = max(16, int(round(h0 * scale)))
                rgb = cv2.resize(rgb, (nw, nh), interpolation=cv2.INTER_AREA)
                if alpha_arr is not None:
                    alpha_arr = cv2.resize(alpha_arr, (nw, nh), interpolation=cv2.INTER_AREA)

        h, w = rgb.shape[:2]
        if has_alpha and alpha_arr is not None:
            fg = (alpha_arr >= 20).astype(np.uint8)
        else:
            lab = cv2.cvtColor(rgb, cv2.COLOR_RGB2LAB).astype(np.float32)
            b = max(3, min(h, w) // 24)
            corners = np.concatenate(
                [
                    lab[:b, :b].reshape(-1, 3),
                    lab[:b, -b:].reshape(-1, 3),
                    lab[-b:, :b].reshape(-1, 3),
                    lab[-b:, -b:].reshape(-1, 3),
                ],
                axis=0,
            )
            bg_med = np.median(corners, axis=0)
            dist = np.linalg.norm(lab - bg_med[None, None, :], axis=2)
            # Tight threshold on bright studio cards (`L > 228`) so white long-sleeve shirts aren't eaten!
            lab_thresh = 5.5 if float(bg_med[0]) > 228.0 else 18.0
            bg_cand = (dist < lab_thresh).astype(np.uint8)
            ff = bg_cand.copy()
            mask_ff = np.zeros((h + 2, w + 2), dtype=np.uint8)
            step_x = max(1, w // 24)
            step_y = max(1, h // 24)
            for sx in range(0, w, step_x):
                for sy in (0, h - 1):
                    if ff[sy, sx] == 1:
                        cv2.floodFill(ff, mask_ff, (sx, sy), 2)
            for sy in range(0, h, step_y):
                for sx in (0, w - 1):
                    if ff[sy, sx] == 1:
                        cv2.floodFill(ff, mask_ff, (sx, sy), 2)
            fg = (ff != 2).astype(np.uint8)
            fg = cv2.morphologyEx(
                fg,
                cv2.MORPH_OPEN,
                cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3)),
            )

        ys, xs = np.where(fg > 0)
        if len(ys) < max(64, int(h * w * 0.02)):
            return "long_sleeve"

        y0, y1 = int(ys.min()), int(ys.max())
        x0, x1 = int(xs.min()), int(xs.max())
        crop = fg[y0 : y1 + 1, x0 : x1 + 1]
        ch, cw = crop.shape
        if ch < 12 or cw < 8:
            return "long_sleeve"

        aspect = float(cw) / float(max(1, ch))

        def _median_row_span(r0: float, r1: float) -> float:
            i0 = int(ch * r0)
            i1 = max(i0 + 1, int(ch * r1))
            sl = crop[i0:i1, :]
            spans: list[float] = []
            for r in range(sl.shape[0]):
                cxs = np.where(sl[r] > 0)[0]
                if len(cxs) >= 2:
                    spans.append(float(cxs[-1] - cxs[0] + 1) / float(max(1, cw)))
            return float(np.median(spans)) if spans else 0.0

        upper_span = _median_row_span(0.14, 0.34)
        mid_span = _median_row_span(0.38, 0.58)
        low_span = _median_row_span(0.60, 0.85)

        # Lateral sleeve zones inside tight garment bbox
        xl_u = max(1, int(cw * 0.22))
        xr_u = min(cw - 1, int(cw * 0.78))
        lat_u_slice = np.concatenate(
            [
                crop[int(ch * 0.18) : max(int(ch * 0.18) + 1, int(ch * 0.55)), :xl_u],
                crop[int(ch * 0.18) : max(int(ch * 0.18) + 1, int(ch * 0.55)), xr_u:],
            ],
            axis=1,
        )
        lat_upper = float(lat_u_slice.mean()) if lat_u_slice.size else 0.0

        lat_top_slice = np.concatenate(
            [
                crop[int(ch * 0.12) : max(int(ch * 0.12) + 1, int(ch * 0.36)), :xl_u],
                crop[int(ch * 0.12) : max(int(ch * 0.12) + 1, int(ch * 0.36)), xr_u:],
            ],
            axis=1,
        )
        lat_top = float(lat_top_slice.mean()) if lat_top_slice.size else 0.0

        xl_l = max(1, int(cw * 0.25))
        xr_l = min(cw - 1, int(cw * 0.75))
        lat_l_slice = np.concatenate(
            [
                crop[int(ch * 0.42) : max(int(ch * 0.42) + 1, int(ch * 0.68)), :xl_l],
                crop[int(ch * 0.42) : max(int(ch * 0.42) + 1, int(ch * 0.68)), xr_l:],
            ],
            axis=1,
        )
        lat_lower = float(lat_l_slice.mean()) if lat_l_slice.size else 0.0

        # Detect separated sleeves (3+ foreground horizontal runs: left sleeve + torso + right sleeve)
        mid_band = crop[int(ch * 0.30) : max(int(ch * 0.30) + 1, int(ch * 0.68)), :]
        min_run = max(3, cw // 35)
        three_seg_rows = 0
        for r in range(mid_band.shape[0]):
            row = mid_band[r]
            padded = np.concatenate([[0], row, [0]])
            diff = np.diff(padded.astype(np.int8))
            starts = np.where(diff == 1)[0]
            ends = np.where(diff == -1)[0]
            runs = [e - s for s, e in zip(starts, ends) if (e - s) >= min_run]
            if len(runs) >= 3:
                three_seg_rows += 1
        three_seg_frac = float(three_seg_rows) / float(max(1, mid_band.shape[0]))

        # 1. Classic T-shape short-sleeve wings (wider at upper sleeve band than waist/mid, sparse lower outer)
        if upper_span > mid_span * 1.15 and lat_lower < 0.48:
            return "short_sleeve"

        # 2. Explicit 3-part separated sleeves (cardigan / sweater with sleeves angled away from torso;
        #    only possible on wide silhouettes `aspect >= 0.58`, never narrow sleeveless dresses!)
        if aspect >= 0.58 and three_seg_frac >= 0.18:
            return "long_sleeve" if lat_lower >= 0.20 else "short_sleeve"

        # 3. Wide-skirt sleeveless A-line dress or sleeveless garment with empty lateral sleeve zones
        if lat_upper < 0.22 and lat_lower < 0.28:
            return "sleeveless"

        # 4. Narrow column / sheath / draped sleeveless evening gown (e.g. satin cowl dress ar~0.33,
        #    square-neck midi dress ar~0.47) with no protruding sleeves wider than hips/skirt
        if aspect <= 0.52 and upper_span <= max(mid_span, low_span) * 1.05:
            return "sleeveless"

        # 5. Narrow sleeveless tank top / camisole (narrow shoulders & no lateral sleeve protrusion)
        if aspect <= 0.60 and lat_top < 0.40 and upper_span <= mid_span * 1.05:
            return "sleeveless"

        # 6. Short-sleeve top whose sleeves stop above the lower sleeve zone
        if lat_top >= 0.25 and lat_lower < 0.25:
            return "short_sleeve"

        return "long_sleeve"

    @staticmethod
    def _split_arms_upper_vs_hands(
        pred: np.ndarray,
        arm_ids: tuple[int, ...],
        *,
        hand_bottom_fraction: float = HAND_PROTECT_BOTTOM_FRACTION,
        pose_landmarks: list[dict[str, Any]] | dict[str, Any] | None = None,
    ) -> tuple[np.ndarray, np.ndarray]:
        """
        Split detected arm semantic pixels into:
          - `upper_mid_arms`: upper/mid arms eligible for garment inpainting.
          - `hands_protect`: organic rounded elliptical wrist/hand mask extracted ONLY on
            arm components that extend below the waist (`y_max > 0.55 * H`) — NEVER on tiny
            upper-shoulder arm fragments (`y < 0.45 * H`) and NEVER using a hard rectangular
            horizontal guillotine cut!
        """
        h, w = pred.shape[:2]
        upper_mid_arms = np.zeros((h, w), dtype=np.uint8)
        hands_protect = np.zeros((h, w), dtype=np.uint8)
        if not arm_ids:
            return upper_mid_arms, hands_protect

        min_comp_area = max(16, int(h * w * 0.00015))
        frac = float(np.clip(hand_bottom_fraction, 0.08, 0.24))
        waist_y_threshold = int(h * 0.46)
        upper_shoulder_y_limit = int(h * 0.42)

        pose_pts = OfflineAgnosticMaskGenerator._parse_pose_landmarks_px(pose_landmarks, w, h)
        wrist_pts: list[tuple[float, float]] = []
        for lm_idx in (15, 16):
            if lm_idx in pose_pts:
                wx, wy, vis = pose_pts[lm_idx]
                if vis >= 0.35 and wy > float(h) * 0.45:
                    wrist_pts.append((wx, wy))

        round_k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))

        for arm_id in arm_ids:
            arm_cls = (pred == arm_id).astype(np.uint8) * 255
            if int(np.count_nonzero(arm_cls)) == 0:
                continue
            num_labels, labels, stats, _ = cv2.connectedComponentsWithStats(arm_cls, connectivity=8)
            for idx in range(1, num_labels):
                area = int(stats[idx, cv2.CC_STAT_AREA])
                x0 = int(stats[idx, cv2.CC_STAT_LEFT])
                y0 = int(stats[idx, cv2.CC_STAT_TOP])
                bw = int(stats[idx, cv2.CC_STAT_WIDTH])
                bh = int(stats[idx, cv2.CC_STAT_HEIGHT])
                y_max = y0 + bh - 1
                comp = labels == idx

                # STRICT GUARD: Never place hand protection on tiny or upper-shoulder fragments!
                if (
                    area < min_comp_area
                    or bh < 16
                    or y_max <= waist_y_threshold
                    or y_max < upper_shoulder_y_limit
                ):
                    upper_mid_arms[comp] = 255
                    continue

                comp_u8 = comp.astype(np.uint8) * 255
                hand_h = max(14, int(round(bh * frac)))
                tip_y0 = max(y0 + 1, y_max - hand_h + 1)
                tip_ys, tip_xs = np.where(comp[tip_y0 : y_max + 1, :])
                if len(tip_xs) >= 4:
                    cx_tip = int(round(float(np.mean(tip_xs))))
                    tip_w = max(12, int(tip_xs.max()) - int(tip_xs.min()) + 1)
                else:
                    cx_tip = x0 + bw // 2
                    tip_w = max(12, bw)

                # Prefer MediaPipe wrist landmarks (15, 16) when close to this lower arm component
                matched_wrist: tuple[float, float] | None = None
                best_dist = float("inf")
                for wx, wy in wrist_pts:
                    if (x0 - max(40, bw)) <= wx <= (x0 + bw + max(40, bw)) and (
                        y0 + int(bh * 0.35)
                    ) <= wy <= (y_max + 40):
                        dist_w = abs(wx - float(cx_tip)) + abs(wy - float(tip_y0))
                        if dist_w < best_dist:
                            best_dist = dist_w
                            matched_wrist = (wx, wy)

                hand_oval = np.zeros((h, w), dtype=np.uint8)
                if matched_wrist is not None:
                    wx, wy = matched_wrist
                    hand_span_y = max(hand_h, int(round(y_max - wy + 6)))
                    cx_oval = int(round(0.55 * wx + 0.45 * float(cx_tip)))
                    # Starts just below the joint: a strip of bare wrist above it reads as a rolled-up sleeve
                    cy_oval = min(h - 1, int(round(wy + hand_span_y * 0.68)))
                    rx_oval = max(12, int(round(max(tip_w, 22) * 0.72)))
                    ry_oval = max(14, int(round(hand_span_y * 0.58)))
                    cv2.ellipse(
                        hand_oval,
                        (cx_oval, cy_oval),
                        (rx_oval, ry_oval),
                        0,
                        0,
                        360,
                        255,
                        -1,
                    )
                    fingers_y = int(wy + hand_span_y * 0.3)
                else:
                    # Organic rounded wrist-cap ellipse covering the bottom ~14% of the forearm
                    # contour with a smooth arched wrist curve (zero hard horizontal guillotine cut!)
                    cy_oval = min(h - 1, y_max - int(round(hand_h * 0.25)))
                    rx_oval = max(12, int(round(max(tip_w, 20) * 0.74)))
                    ry_oval = max(14, int(round(hand_h * 0.96)))
                    fingers_y = cy_oval
                    cv2.ellipse(
                        hand_oval,
                        (cx_tip, cy_oval),
                        (rx_oval, ry_oval),
                        0,
                        0,
                        360,
                        255,
                        -1,
                    )

                hand_region = cv2.bitwise_and(comp_u8, hand_oval)
                # Ensure organic rounded boundary inside arm contour
                hand_region = cv2.morphologyEx(hand_region, cv2.MORPH_OPEN, round_k)
                hand_region = cv2.bitwise_and(hand_region, comp_u8)
                # Rounding drops stray fingertip pixels; as "arm" they would grow into a repainted blob
                hand_region[fingers_y:, :] = comp_u8[fingers_y:, :]

                hand_bool = hand_region > 0
                hands_protect[hand_bool] = 255
                upper_mid_arms[comp & (~hand_bool)] = 255

        return upper_mid_arms, hands_protect

    @staticmethod
    def _trim_face_protect_at_chin(
        head_protect_mask: np.ndarray,
        face_only_mask: np.ndarray,
        non_face_head_mask: np.ndarray,
        base_cloth_mask: np.ndarray,
        cloth_type: ClothType,
        *,
        dilation_px: int = 16,
        pose_landmarks: list[dict[str, Any]] | dict[str, Any] | None = None,
        arm_mask: np.ndarray | None = None,
    ) -> np.ndarray:
        """
        Trim `Face (11)` protection cleanly at the anatomical chin line whenever SegFormer's face
        prediction bleeds into the neck/collar OR leaks across a bare/shirtless torso (`pred == 11`
        inflating down to `y≈680`).
        - With pose landmarks: computes true anatomical chin from nose/mouth/eyes/ears/`chinY`
          WITHOUT any `0.66 * face_h` lower clamp, and hard-caps `y_chin <= min(shoulders) - margin`
          (strictly above collarbones).
        - Without pose landmarks: detects inflated `face_h` (`face_h > 1.45 * upper_head_width` or
          `face_h > 0.27 * H`), locates the neck-pinch / shoulder-widening / head height
          (`y_face_top + ~1.22 * upper_head_width`, capped `<= 0.28 * H`) instead of `0.78 * face_h`.
        Always preserves 100% of Face above chin, Eyes, Sunglasses (3), Hat (1), and Hair (2).
        """
        if cloth_type not in ("upper", "outerwear", "overall"):
            return head_protect_mask
        h, w = head_protect_mask.shape[:2]
        fys, fxs = np.where(face_only_mask > 0)
        if len(fys) < 32:
            return head_protect_mask

        y_face_top = int(fys.min())
        y_face_bot = int(fys.max())
        face_h = max(1, y_face_bot - y_face_top + 1)

        # Measure upper cranium / cheekbone width in the top head band (immune to bare-chest widening below)
        head_probe_h = max(12, min(face_h, int(round(0.14 * float(h)))))
        probe_y0 = y_face_top + int(round(0.05 * float(head_probe_h)))
        probe_y1 = min(y_face_bot + 1, y_face_top + head_probe_h)
        upper_widths: list[int] = []
        for ry in range(probe_y0, max(probe_y0 + 1, probe_y1)):
            rxs = np.where(face_only_mask[ry] > 0)[0]
            if len(rxs) >= 4:
                upper_widths.append(int(rxs[-1] - rxs[0] + 1))
        upper_head_width = (
            max(16, int(round(float(np.percentile(upper_widths, 85)))))
            if upper_widths
            else max(16, int(fxs.max() - fxs.min() + 1))
        )

        face_h_inflated = (
            face_h > int(round(1.45 * float(upper_head_width)))
            or face_h > int(round(0.27 * float(h)))
        )

        pose_pts = OfflineAgnosticMaskGenerator._parse_pose_landmarks_px(pose_landmarks, w, h)
        shoulder_ys = [
            pose_pts[idx][1]
            for idx in (11, 12)
            if idx in pose_pts and pose_pts[idx][2] >= 0.30
        ]
        shoulder_margin = max(8, int(round(0.022 * float(h))))
        above_lm_shoulders = (
            (not shoulder_ys) or (y_face_bot <= int(round(min(shoulder_ys))) - shoulder_margin)
        )

        cys, _cxs = np.where(base_cloth_mask > 0)
        collar_collision_margin = max(12, int(dilation_px))
        if (
            not face_h_inflated
            and above_lm_shoulders
            and len(cys) >= 32
            and y_face_bot < int(cys.min()) - collar_collision_margin
        ):
            return head_protect_mask

        nose_pt = pose_pts.get(0)
        has_nose = nose_pt is not None and nose_pt[2] >= 0.30
        eye_ys = [
            pose_pts[idx][1]
            for idx in (1, 2, 3, 4, 5, 6)
            if idx in pose_pts and pose_pts[idx][2] >= 0.30
        ]
        ear_ys = [
            pose_pts[idx][1]
            for idx in (7, 8)
            if idx in pose_pts and pose_pts[idx][2] >= 0.30
        ]
        mouth_ys = [
            pose_pts[idx][1]
            for idx in (9, 10)
            if idx in pose_pts and pose_pts[idx][2] >= 0.30
        ]
        chin_pt = pose_pts.get(_POSE_CHIN_SYNTHETIC_INDEX)

        lm_chin: float | None = None
        if has_nose and nose_pt is not None:
            y_nose = nose_pt[1]
            if mouth_ys:
                y_mouth = float(np.mean(mouth_ys))
                if y_mouth > y_nose:
                    lm_chin = y_mouth + 0.85 * max(5.0, y_mouth - y_nose)
            elif eye_ys:
                y_eye = float(np.mean(eye_ys))
                if y_nose > y_eye:
                    lm_chin = y_nose + 1.65 * max(6.0, y_nose - y_eye)
            elif ear_ys:
                y_ref = max(y_nose, float(np.mean(ear_ys)))
                lm_chin = y_ref + max(10.0, 0.38 * float(upper_head_width))
            elif shoulder_ys:
                y_sh_min = float(min(shoulder_ys))
                if y_sh_min > y_nose:
                    lm_chin = y_nose + 0.52 * max(10.0, y_sh_min - y_nose)
        elif mouth_ys and eye_ys:
            y_mouth = float(np.mean(mouth_ys))
            y_eye = float(np.mean(eye_ys))
            if y_mouth > y_eye:
                lm_chin = y_mouth + 0.55 * max(8.0, y_mouth - y_eye)

        if chin_pt is not None and chin_pt[2] >= 0.30:
            lm_chin = chin_pt[1] if lm_chin is None else (0.60 * lm_chin + 0.40 * chin_pt[1])

        if lm_chin is not None:
            # True anatomical landmark chin (NO 0.66*face_h floor!)
            min_face_chin = y_face_top + max(8, int(round(0.25 * float(upper_head_width))))
            if mouth_ys:
                min_face_chin = max(min_face_chin, int(round(max(mouth_ys))) + 3)
            y_chin = max(min_face_chin, int(round(lm_chin)))
        elif face_h_inflated:
            # Bare-torso Face(11) leak without landmarks: estimate cranial head height (~1.22 * head_w)
            # refined by neck-pinch & trapezius/shoulder widening, strictly capped <= 0.28 * H!
            y_chin = y_face_top + int(round(1.22 * float(upper_head_width)))

            scan_y0 = y_face_top + max(12, int(round(0.75 * float(upper_head_width))))
            scan_y1 = min(
                y_face_bot,
                y_face_top + int(round(1.65 * float(upper_head_width))),
                int(round(0.34 * float(h))),
            )
            upper_body = (face_only_mask > 0) | (base_cloth_mask > 0)
            if arm_mask is not None:
                upper_body = upper_body | (arm_mask > 0)

            min_neck_span = upper_head_width
            neck_pinch_y: int | None = None
            shoulder_expand_y: int | None = None
            widen_thresh = max(upper_head_width + 22, int(round(1.45 * float(upper_head_width))))
            wide_streak = 0

            for sy in range(scan_y0, max(scan_y0, scan_y1)):
                ub_xs = np.where(upper_body[sy])[0]
                if len(ub_xs) < 4:
                    continue
                span = int(ub_xs[-1] - ub_xs[0] + 1)
                if span >= widen_thresh:
                    wide_streak += 1
                    if wide_streak >= 2 and shoulder_expand_y is None:
                        shoulder_expand_y = sy - 1
                        break
                else:
                    wide_streak = 0
                    f_xs = np.where(face_only_mask[sy] > 0)[0]
                    f_span = int(f_xs[-1] - f_xs[0] + 1) if len(f_xs) >= 4 else span
                    if f_span <= int(round(0.86 * float(upper_head_width))) and f_span <= min_neck_span:
                        min_neck_span = f_span
                        neck_pinch_y = sy

            if neck_pinch_y is not None:
                y_chin = min(y_chin, neck_pinch_y + 3)
            if shoulder_expand_y is not None:
                y_chin = min(y_chin, shoulder_expand_y - max(8, int(round(0.015 * float(h)))))

            y_chin = min(y_chin, int(round(0.28 * float(h))))
        else:
            y_chin = y_face_top + int(round(0.78 * float(face_h)))

        # Hard-cap strictly above collarbones/shoulders whenever shoulder landmarks are known
        if shoulder_ys:
            sh_cap_y = int(round(min(shoulder_ys))) - shoulder_margin
            y_chin = min(y_chin, sh_cap_y)

        y_chin = min(h - 1, max(y_face_top + 1, y_chin))
        trimmed_face = face_only_mask.copy()
        trimmed_face[y_chin + 1 :, :] = 0
        return cv2.bitwise_or(non_face_head_mask, trimmed_face)

    @staticmethod
    def _apply_shoulder_armpit_closing_envelope(
        cloth_mask: np.ndarray,
        base_cloth_mask: np.ndarray,
        cloth_type: ClothType,
    ) -> np.ndarray:
        """
        Apply an elliptical morphological closing pass plus a targeted shoulder-to-armpit
        gap-closing envelope for `upper` / `outerwear` / `overall` garments while strictly
        constraining upward expansion to `<= 5px` above the actual garment shoulder contour
        so pale triangular wall halos above sloping shoulders can NEVER form.
        """
        if cloth_type not in ("upper", "outerwear", "overall"):
            return cloth_mask
        h, w = cloth_mask.shape[:2]
        if int(np.count_nonzero(cloth_mask)) == 0:
            return cloth_mask

        # Compute actual per-column upper silhouette ceiling (<= 5px upward cap!)
        max_upward_px = 5
        has_col = np.any(cloth_mask > 0, axis=0)
        valid_xs = np.where(has_col)[0]
        if len(valid_xs) < 8:
            return cloth_mask

        col_top_y = np.full(w, h, dtype=np.float32)
        for x in valid_xs:
            ys_col = np.where(cloth_mask[:, x] > 0)[0]
            if len(ys_col) > 0:
                col_top_y[x] = float(ys_col[0])

        # Linearly interpolate shoulder slope ONLY across small horizontal gaps (armpit gaps)
        # between [x_first .. x_last] so armpit seams close while walls above shoulders stay excluded.
        x_first = int(valid_xs[0])
        x_last = int(valid_xs[-1])
        interp_xs = np.arange(x_first, x_last + 1, dtype=np.float32)
        interp_top = np.interp(interp_xs, valid_xs.astype(np.float32), col_top_y[valid_xs])
        ceiling_y = np.full(w, h, dtype=np.int32)
        ceiling_y[x_first : x_last + 1] = np.maximum(
            0, np.floor(interp_top).astype(np.int32) - max_upward_px
        )

        # Build vertical ceiling mask allowing pixels only below actual shoulder contour + 5px
        y_grid = np.arange(h, dtype=np.int32)[:, None]
        allowed_ceiling = (y_grid >= ceiling_y[None, :]).astype(np.uint8) * 255

        close_k_size = max(21, int(round(min(h, w) * 0.065)) | 1)
        close_kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (close_k_size, close_k_size))
        closed_raw = cv2.morphologyEx(cloth_mask, cv2.MORPH_CLOSE, close_kernel)

        ref_mask = base_cloth_mask if int(np.count_nonzero(base_cloth_mask)) >= 32 else cloth_mask
        ys_ref, _xs_ref = np.where(ref_mask > 0)
        if len(ys_ref) < 32:
            return cv2.bitwise_or(cloth_mask, cv2.bitwise_and(closed_raw, allowed_ceiling))

        y_top = int(ys_ref.min())
        y_bot_ref = int(ys_ref.max())
        ref_h = max(1, y_bot_ref - y_top + 1)
        band_ratio = 0.38 if cloth_type == "overall" else 0.62
        band_h = min(int(h * 0.34), max(int(h * 0.10), int(round(ref_h * band_ratio))))
        armpit_y = min(h - 1, y_top + band_h)

        band = closed_raw[y_top : armpit_y + 1, :]
        _band_ys, band_xs = np.where(band > 0)
        if len(band_xs) >= 32:
            sx0 = int(np.percentile(band_xs, 2))
            sx1 = int(np.percentile(band_xs, 98))
            cx = (sx0 + sx1) // 2
            cy = (y_top + armpit_y) // 2
            rx = max(8, (sx1 - sx0) // 2)
            ry = max(8, (armpit_y - y_top) // 2)
            envelope = np.zeros((h, w), dtype=np.uint8)
            cv2.ellipse(envelope, (cx, cy), (rx, ry), 0, 0, 360, 255, -1)
            closed_raw = cv2.bitwise_or(closed_raw, envelope)

        # Strictly clip newly added closing pixels against the <= 5px shoulder ceiling
        constrained = cv2.bitwise_and(closed_raw, allowed_ceiling)
        return cv2.bitwise_or(cloth_mask, constrained)

    @staticmethod
    def _apply_overall_aline_skirt_expansion(
        cloth_mask: np.ndarray,
        base_cloth_mask: np.ndarray,
        pred: np.ndarray,
        num_classes: int,
        *,
        pose_landmarks: list[dict[str, Any]] | dict[str, Any] | None = None,
    ) -> np.ndarray:
        """
        For `cloth_type == "overall"` (dresses / evening gowns / Ao Dai), build a smooth
        A-line convex-hull + flared trapezoid skirt mask connecting outer left/right hip-to-hem
        edges down toward the ankles / bottom of the frame, bridging the gap between trouser legs
        so CatVTON renders a continuous flowing dress skirt instead of a 2-legged bodysuit!
        """
        h, w = cloth_mask.shape[:2]
        ref_mask = base_cloth_mask if int(np.count_nonzero(base_cloth_mask)) >= 64 else cloth_mask
        ys, xs = np.where(ref_mask > 0)
        if len(ys) < 64:
            return cloth_mask

        y_top = int(ys.min())
        y_bot = int(ys.max())
        total_h = max(1, y_bot - y_top + 1)

        pose_pts = OfflineAgnosticMaskGenerator._parse_pose_landmarks_px(pose_landmarks, w, h)
        sh_ys = [pose_pts[i][1] for i in (11, 12) if i in pose_pts and pose_pts[i][2] >= 0.35]
        hip_ys = [pose_pts[i][1] for i in (23, 24) if i in pose_pts and pose_pts[i][2] >= 0.35]
        ankle_ys = [pose_pts[i][1] for i in (27, 28) if i in pose_pts and pose_pts[i][2] >= 0.35]

        # 1. Locate waist_y
        if sh_ys and hip_ys:
            waist_y = int(round(0.32 * float(np.mean(sh_ys)) + 0.68 * float(np.mean(hip_ys))))
        elif num_classes > 10:
            upper_ys = np.where(pred == 4)[0]
            lower_ys = np.where(np.isin(pred, (5, 6)))[0]
            if len(upper_ys) >= 32 and len(lower_ys) >= 32:
                waist_y = int(round(0.75 * float(upper_ys.max()) + 0.25 * float(lower_ys.min())))
            else:
                waist_y = y_top + int(round(0.38 * float(total_h)))
        else:
            waist_y = y_top + int(round(0.38 * float(total_h)))

        waist_y = int(
            np.clip(
                waist_y,
                y_top + int(round(0.22 * float(total_h))),
                min(h - 24, y_top + int(round(0.58 * float(total_h)))),
            )
        )

        # 2. Locate hem_y (extend down toward ankles / bottom of frame; preserve visible shoes)
        hem_y = y_bot
        if ankle_ys:
            hem_y = max(hem_y, int(round(max(ankle_ys))))
        if num_classes > 10:
            leg_ys = np.where(np.isin(pred, (12, 13)))[0]
            if len(leg_ys) >= 32:
                hem_y = max(hem_y, int(leg_ys.max()))
            shoe_ys = np.where(np.isin(pred, (9, 10)))[0]
            if len(shoe_ys) >= 32 and int(shoe_ys.min()) > waist_y + 40:
                hem_y = min(hem_y, int(shoe_ys.min()) + 6)
            elif y_bot >= int(h * 0.86):
                hem_y = h - 1
            elif y_bot >= int(h * 0.76):
                hem_y = min(h - 1, max(hem_y, int(h * 0.96)))
        else:
            if y_bot >= int(h * 0.86):
                hem_y = h - 1
            elif y_bot >= int(h * 0.76):
                hem_y = min(h - 1, max(hem_y, int(h * 0.96)))

        hem_y = min(h - 1, max(waist_y + 16, hem_y))

        # 3. Extract lower garment (Skirt/Pants/Dress — NOT wide outer blazer sleeves!) + optional
        #    bare legs below waist to compute true outer hip-to-hem span cleanly
        skirt_seed = np.zeros((h, w), dtype=np.uint8)
        if num_classes > 10:
            lower_garment = np.isin(pred, (5, 6, 7)).astype(np.uint8) * 255
            legs_below = np.isin(pred, (12, 13)).astype(np.uint8) * 255
            lower_source = (
                lower_garment
                if int(np.count_nonzero(lower_garment[waist_y : hem_y + 1, :])) >= 64
                else ref_mask
            )
            skirt_seed[waist_y : hem_y + 1, :] = cv2.bitwise_or(
                lower_source[waist_y : hem_y + 1, :],
                legs_below[waist_y : hem_y + 1, :],
            )
        else:
            skirt_seed[waist_y : hem_y + 1, :] = ref_mask[waist_y : hem_y + 1, :]

        s_ys, s_xs = np.where(skirt_seed > 0)
        if len(s_ys) < 32:
            return cloth_mask

        # Measure waist/hip outer span & lower leg outer span
        waist_band_end = min(hem_y, waist_y + max(16, int(round((hem_y - waist_y) * 0.22))))
        wb_xs = np.where(skirt_seed[waist_y : waist_band_end + 1, :] > 0)[1]
        if len(wb_xs) >= 16:
            x_left_waist = int(np.percentile(wb_xs, 2))
            x_right_waist = int(np.percentile(wb_xs, 98))
        else:
            x_left_waist = int(np.percentile(s_xs, 2))
            x_right_waist = int(np.percentile(s_xs, 98))

        x_left_low = int(np.percentile(s_xs, 1))
        x_right_low = int(np.percentile(s_xs, 99))
        waist_w = max(24, x_right_waist - x_left_waist)
        flare_px = max(8, int(round(float(waist_w) * 0.10)))

        x_left_hem = max(0, min(x_left_waist, x_left_low) - flare_px)
        x_right_hem = min(w - 1, max(x_right_waist, x_right_low) + flare_px)

        # Build smooth A-line convex-hull / flared trapezoid bridging any trouser-leg gap
        trapezoid = np.zeros((h, w), dtype=np.uint8)
        mid_y = (waist_y + hem_y) // 2
        mid_left = int(round(0.45 * x_left_waist + 0.55 * x_left_hem))
        mid_right = int(round(0.45 * x_right_waist + 0.55 * x_right_hem))
        poly = np.array(
            [
                [x_left_waist, waist_y],
                [x_right_waist, waist_y],
                [mid_right, mid_y],
                [x_right_hem, hem_y],
                [x_left_hem, hem_y],
                [mid_left, mid_y],
            ],
            dtype=np.int32,
        )
        cv2.fillPoly(trapezoid, [poly], 255)

        combined_lower = cv2.bitwise_or(skirt_seed, trapezoid)
        pts = np.column_stack(np.where(combined_lower > 0))[:, ::-1].astype(np.int32)
        if len(pts) >= 3:
            hull = cv2.convexHull(pts)
            aline_mask = np.zeros((h, w), dtype=np.uint8)
            cv2.fillConvexPoly(aline_mask, hull, 255)
            return cv2.bitwise_or(cloth_mask, aline_mask)

        return cv2.bitwise_or(cloth_mask, trapezoid)

    @staticmethod
    def _build_anatomical_torso_hull(
        *,
        frame_hw: tuple[int, int],
        base_cloth_mask: np.ndarray,
        face_only_mask: np.ndarray,
        head_protect_mask: np.ndarray,
        arm_mask: np.ndarray,
        lower_cloth_mask: np.ndarray,
        pose_pts: dict[int, tuple[float, float, float]],
        fg_mask: np.ndarray | None = None,
    ) -> np.ndarray:
        """
        Construct a solid, smooth anatomical torso hull for shirtless / bare-chest / tank-top users
        covering collarbones, chest, nipples, ribs, and belly down to hips/pants (`23, 24` or top
        of `Lower-clothes`), absorbing any `pred == 11` bare-torso skin leak below `y_chin` and
        meeting upper-arm shoulders seamlessly (works 100% BOTH with landmarks AND `pose_landmarks=None`).
        """
        h, w = frame_hw
        hull_mask = np.zeros((h, w), dtype=np.uint8)

        trimmed_face = cv2.bitwise_and(face_only_mask, head_protect_mask)
        tf_ys, tf_xs = np.where(trimmed_face > 0)
        if len(tf_ys) >= 16:
            y_chin_bot = int(tf_ys.max())
            cx_face = int(round(float(np.mean(tf_xs))))
        else:
            hp_ys, hp_xs = np.where(head_protect_mask[:, int(w * 0.28) : int(w * 0.72)] > 0)
            if len(hp_ys) >= 16:
                y_chin_bot = min(int(round(0.28 * float(h))), int(hp_ys.max()))
                cx_face = int(w * 0.28) + int(round(float(np.mean(hp_xs))))
            else:
                y_chin_bot = int(round(0.22 * float(h)))
                cx_face = w // 2

        below_chin_skin = cv2.bitwise_and(face_only_mask, cv2.bitwise_not(head_protect_mask))
        y_neck_top = min(h - 24, max(4, y_chin_bot + 3))

        # 1. Shoulder outer anchors (from pose 11,12 OR upper-arm / torso silhouette)
        has_sh_lm = (
            11 in pose_pts
            and 12 in pose_pts
            and pose_pts[11][2] >= 0.30
            and pose_pts[12][2] >= 0.30
        )
        if has_sh_lm:
            sh_sorted = sorted(
                [(pose_pts[11][0], pose_pts[11][1]), (pose_pts[12][0], pose_pts[12][1])],
                key=lambda p: p[0],
            )
            lx, ly = sh_sorted[0]
            rx, ry = sh_sorted[1]
            sh_span = max(float(w) * 0.22, rx - lx)
            deltoid_pad = 0.14 * sh_span
            x_sh_l = max(0, int(round(lx - deltoid_pad)))
            x_sh_r = min(w - 1, int(round(rx + deltoid_pad)))
            y_sh_l = max(y_neck_top + 4, int(round(ly - 0.015 * float(h))))
            y_sh_r = max(y_neck_top + 4, int(round(ry - 0.015 * float(h))))
        else:
            upper_band_y1 = min(h, y_neck_top + max(32, int(round(0.32 * float(h)))))
            arm_band = arm_mask[y_neck_top:upper_band_y1, :]
            a_ys, a_xs = np.where(arm_band > 0)
            if len(a_xs) >= 32:
                left_arm_xs = a_xs[a_xs < cx_face]
                right_arm_xs = a_xs[a_xs >= cx_face]
                x_sh_l = (
                    int(np.percentile(left_arm_xs, 25))
                    if len(left_arm_xs) >= 12
                    else max(int(w * 0.16), cx_face - int(w * 0.26))
                )
                x_sh_r = (
                    int(np.percentile(right_arm_xs, 75))
                    if len(right_arm_xs) >= 12
                    else min(int(w * 0.84), cx_face + int(w * 0.26))
                )
                y_arm_top = y_neck_top + int(np.percentile(a_ys, 8))
                y_sh_l = max(y_neck_top + 6, min(y_arm_top + 8, y_neck_top + int(0.08 * h)))
                y_sh_r = y_sh_l
            else:
                sil_src = below_chin_skin.copy()
                if fg_mask is not None:
                    sil_src = cv2.bitwise_or(sil_src, fg_mask)
                sil_band = sil_src[y_neck_top:upper_band_y1, :]
                _sys, sxs = np.where(sil_band > 0)
                if len(sxs) >= 48:
                    x_sh_l = int(np.clip(np.percentile(sxs, 5), int(w * 0.14), int(w * 0.36)))
                    x_sh_r = int(np.clip(np.percentile(sxs, 95), int(w * 0.64), int(w * 0.86)))
                else:
                    x_sh_l = int(round(w * 0.22))
                    x_sh_r = int(round(w * 0.78))
                y_sh_l = min(h - 20, y_neck_top + max(8, int(round(0.045 * float(h)))))
                y_sh_r = y_sh_l

        if x_sh_r - x_sh_l < int(w * 0.26):
            mid_sh = (x_sh_l + x_sh_r) // 2
            x_sh_l = max(0, mid_sh - int(w * 0.20))
            x_sh_r = min(w - 1, mid_sh + int(w * 0.20))

        # Expand shoulder outer x slightly into upper-arm inner contours so zero armpit gap remains
        arm_sh_y1 = min(h, max(y_sh_l, y_sh_r) + max(24, int(round(0.18 * float(h)))))
        arm_sh_xs = np.where(arm_mask[y_neck_top:arm_sh_y1, :] > 0)[1]
        if len(arm_sh_xs) >= 24:
            cx_mid = (x_sh_l + x_sh_r) // 2
            l_inner = arm_sh_xs[arm_sh_xs < cx_mid]
            r_inner = arm_sh_xs[arm_sh_xs >= cx_mid]
            if len(l_inner) >= 8:
                x_sh_l = min(x_sh_l, max(0, int(np.percentile(l_inner, 45)) - 6))
            if len(r_inner) >= 8:
                x_sh_r = max(x_sh_r, min(w - 1, int(np.percentile(r_inner, 55)) + 6))

        cx_torso = (x_sh_l + x_sh_r) // 2
        sh_w = max(32, x_sh_r - x_sh_l)
        neck_half_w = max(int(w * 0.08), int(round(0.22 * float(sh_w))))
        cx_neck = int(round(0.55 * float(cx_face) + 0.45 * float(cx_torso)))
        x_neck_l = max(x_sh_l, cx_neck - neck_half_w)
        x_neck_r = min(x_sh_r, cx_neck + neck_half_w)

        # 2. Hip / Hem bottom & lateral waist/hip anchors
        has_lower = int(np.count_nonzero(lower_cloth_mask)) >= max(64, int(h * w * 0.008))
        y_waistband: int | None = None
        if has_lower:
            l_ys, l_xs = np.where(lower_cloth_mask > 0)
            y_waistband = int(np.percentile(l_ys, 5))
            y_hem = min(h - 1, y_waistband + max(14, int(round(0.035 * float(h)))))
        else:
            l_xs = np.array([], dtype=np.int64)
            y_hem = int(round(0.68 * float(h)))

        hip_pts = [
            (pose_pts[i][0], pose_pts[i][1])
            for i in (23, 24)
            if i in pose_pts and pose_pts[i][2] >= 0.30
        ]
        if hip_pts:
            y_hip_lm = min(h - 1, int(round(float(np.mean([p[1] for p in hip_pts])) + 0.035 * float(h))))
            if y_waistband is not None:
                y_hem = min(max(y_hem, y_hip_lm), min(h - 1, y_waistband + int(0.08 * h)))
            else:
                y_hem = max(y_hem, y_hip_lm)

        # Absorb full vertical extent of below-chin bare torso skin leak (e.g. half-body webcam 5d60e8f3)
        skin_ys, skin_xs = np.where(below_chin_skin > 0)
        if len(skin_ys) >= 64:
            y_skin_bot = int(np.percentile(skin_ys, 98))
            if y_waistband is not None:
                y_hem = max(y_hem, min(h - 1, min(y_waistband + int(0.06 * h), y_skin_bot)))
            else:
                y_hem = max(y_hem, min(h - 1, y_skin_bot + 8))

        min_torso_span_y = max(y_sh_l, y_sh_r) + max(48, int(round(0.24 * float(h))))
        y_hem = min(h - 1, max(min_torso_span_y, y_hem))

        x_hem_l = max(0, cx_torso - int(round(0.40 * float(sh_w))))
        x_hem_r = min(w - 1, cx_torso + int(round(0.40 * float(sh_w))))
        if len(hip_pts) == 2:
            hx_l = min(hip_pts[0][0], hip_pts[1][0])
            hx_r = max(hip_pts[0][0], hip_pts[1][0])
            hip_pad = max(14.0, 0.16 * float(sh_w))
            x_hem_l = min(x_hem_l, max(0, int(round(hx_l - hip_pad))))
            x_hem_r = max(x_hem_r, min(w - 1, int(round(hx_r + hip_pad))))
        if has_lower and len(l_xs) >= 32:
            wb_band = lower_cloth_mask[
                max(0, (y_waistband or y_hem) - 6) : min(h, (y_waistband or y_hem) + 32), :
            ]
            wb_xs = np.where(wb_band > 0)[1]
            src_xs = wb_xs if len(wb_xs) >= 16 else l_xs
            x_hem_l = min(x_hem_l, max(0, int(np.percentile(src_xs, 3)) - 4))
            x_hem_r = max(x_hem_r, min(w - 1, int(np.percentile(src_xs, 97)) + 4))
        if len(skin_xs) >= 64:
            x_skin_l = max(max(0, x_sh_l - 12), int(np.percentile(skin_xs, 3)))
            x_skin_r = min(min(w - 1, x_sh_r + 12), int(np.percentile(skin_xs, 97)))
            x_hem_l = min(x_hem_l, x_skin_l)
            x_hem_r = max(x_hem_r, x_skin_r)

        y_mid_l = int(round(0.45 * float(y_sh_l) + 0.55 * float(y_hem)))
        y_mid_r = int(round(0.45 * float(y_sh_r) + 0.55 * float(y_hem)))
        x_mid_l = max(0, int(round(0.58 * float(x_sh_l) + 0.42 * float(x_hem_l))))
        x_mid_r = min(w - 1, int(round(0.58 * float(x_sh_r) + 0.42 * float(x_hem_r))))

        torso_poly = np.array(
            [
                [x_neck_l, y_neck_top],
                [x_neck_r, y_neck_top],
                [x_sh_r, y_sh_r],
                [x_mid_r, y_mid_r],
                [x_hem_r, y_hem],
                [x_hem_l, y_hem],
                [x_mid_l, y_mid_l],
                [x_sh_l, y_sh_l],
            ],
            dtype=np.int32,
        )
        cv2.fillPoly(hull_mask, [torso_poly], 255)

        # Include all below-chin Face(11) skin leak bounded laterally within outer shoulder corridor
        if len(skin_ys) > 0:
            bounded_skin = np.zeros_like(below_chin_skin)
            sx0 = max(0, min(x_sh_l, x_hem_l) - 10)
            sx1 = min(w, max(x_sh_r, x_hem_r) + 11)
            bounded_skin[y_neck_top : y_hem + 1, sx0:sx1] = below_chin_skin[
                y_neck_top : y_hem + 1, sx0:sx1
            ]
            hull_mask = cv2.bitwise_or(hull_mask, bounded_skin)

        if int(np.count_nonzero(base_cloth_mask)) > 0:
            hull_mask = cv2.bitwise_or(hull_mask, base_cloth_mask)

        smooth_k = max(15, int(round(min(h, w) * 0.04)) | 1)
        hull_mask = cv2.morphologyEx(
            hull_mask,
            cv2.MORPH_CLOSE,
            cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (smooth_k, smooth_k)),
        )
        # Never extend above y_neck_top
        hull_mask[:y_neck_top, :] = 0
        return hull_mask

    @staticmethod
    def _build_foreground_hand_guard(
        *,
        frame_hw: tuple[int, int],
        pose_pts: dict[int, tuple[float, float, float]],
        torso_mask: np.ndarray,
    ) -> np.ndarray:
        """
        Protect a compact hand/palm region ONLY when wrist/finger landmarks (`15..22`) are
        confidently (`vis >= 0.50`) strictly inside the interior chest polygon (e.g. holding
        a phone or hand in front of sternum — NEVER when arms hang naturally by the sides).
        """
        h, w = frame_hw
        guard = np.zeros((h, w), dtype=np.uint8)
        if not pose_pts or int(np.count_nonzero(torso_mask)) < 64:
            return guard

        has_sh = (
            11 in pose_pts
            and 12 in pose_pts
            and pose_pts[11][2] >= 0.35
            and pose_pts[12][2] >= 0.35
        )
        if has_sh:
            sh_lx = min(pose_pts[11][0], pose_pts[12][0])
            sh_rx = max(pose_pts[11][0], pose_pts[12][0])
            sh_span = max(32.0, sh_rx - sh_lx)
            min_sh_y = min(pose_pts[11][1], pose_pts[12][1])
            hip_ys = [
                pose_pts[i][1]
                for i in (23, 24)
                if i in pose_pts and pose_pts[i][2] >= 0.35
            ]
            waist_y = float(np.mean(hip_ys)) if hip_ys else (min_sh_y + 0.36 * float(h))
            chest_x0 = sh_lx + 0.10 * sh_span
            chest_x1 = sh_rx - 0.10 * sh_span
            chest_y0 = max(0.0, min_sh_y - 0.015 * float(h))
            chest_y1 = max(chest_y0 + 24.0, waist_y - 0.04 * float(h))
        else:
            tys, txs = np.where(torso_mask > 0)
            tx0, tx1 = float(np.percentile(txs, 5)), float(np.percentile(txs, 95))
            ty0, ty1 = float(tys.min()), float(tys.max())
            tw = max(32.0, tx1 - tx0)
            th = max(32.0, ty1 - ty0)
            chest_x0 = tx0 + 0.16 * tw
            chest_x1 = tx1 - 0.16 * tw
            chest_y0 = ty0 + 0.04 * th
            chest_y1 = ty0 + 0.78 * th

        if chest_x1 <= chest_x0 + 8.0 or chest_y1 <= chest_y0 + 8.0:
            return guard

        r_palm = max(12, int(round(0.036 * float(min(h, w)))))
        hand_groups = (
            (15, (17, 19, 21), 13),  # Left wrist, fingers, elbow
            (16, (18, 20, 22), 14),  # Right wrist, fingers, elbow
        )

        for wrist_idx, finger_idxs, elbow_idx in hand_groups:
            inside_pts: list[tuple[float, float]] = []
            for idx in (wrist_idx, *finger_idxs):
                pt = pose_pts.get(idx)
                if pt is None or pt[2] < 0.50:
                    continue
                px, py = pt[0], pt[1]
                ix = int(np.clip(round(px), 0, w - 1))
                iy = int(np.clip(round(py), 0, h - 1))
                if (
                    chest_x0 <= px <= chest_x1
                    and chest_y0 <= py <= chest_y1
                    and torso_mask[iy, ix] > 0
                ):
                    inside_pts.append((px, py))

            if not inside_pts:
                continue

            wrist_pt = pose_pts.get(wrist_idx)
            has_valid_wrist = wrist_pt is not None and wrist_pt[2] >= 0.45
            # If only a finger passed, require wrist not to be far outside torso
            if has_valid_wrist and wrist_pt is not None:
                wx, wy = wrist_pt[0], wrist_pt[1]
                if wx < chest_x0 - 0.12 * float(w) or wx > chest_x1 + 0.12 * float(w) or wy > chest_y1 + 0.10 * float(h):
                    continue

            hand_patch = np.zeros((h, w), dtype=np.uint8)
            if len(inside_pts) >= 2:
                anchor_x, anchor_y = inside_pts[0]
                for fx, fy in inside_pts[1:]:
                    cv2.line(
                        hand_patch,
                        (int(round(anchor_x)), int(round(anchor_y))),
                        (int(round(fx)), int(round(fy))),
                        255,
                        thickness=r_palm * 2,
                    )
                cx = int(round(float(np.mean([p[0] for p in inside_pts]))))
                cy = int(round(float(np.mean([p[1] for p in inside_pts]))))
                cv2.ellipse(
                    hand_patch,
                    (cx, cy),
                    (int(round(r_palm * 1.15)), int(round(r_palm * 1.25))),
                    0,
                    0,
                    360,
                    255,
                    -1,
                )
            else:
                px, py = inside_pts[0]
                elbow_pt = pose_pts.get(elbow_idx)
                if elbow_pt is not None and elbow_pt[2] >= 0.35:
                    dx = px - elbow_pt[0]
                    dy = py - elbow_pt[1]
                    norm = float(np.hypot(dx, dy))
                    if norm > 4.0:
                        step = min(float(r_palm), 0.25 * norm)
                        px = float(np.clip(px + (dx / norm) * step, chest_x0, chest_x1))
                        py = float(np.clip(py + (dy / norm) * step, chest_y0, chest_y1))
                cv2.ellipse(
                    hand_patch,
                    (int(round(px)), int(round(py))),
                    (int(round(r_palm * 1.20)), int(round(r_palm * 1.32))),
                    0,
                    0,
                    360,
                    255,
                    -1,
                )

            hand_patch = cv2.bitwise_and(hand_patch, torso_mask)
            guard = cv2.bitwise_or(guard, hand_patch)

        return guard

    @staticmethod
    def _build_outerwear_inner_top_v_strip(
        *,
        frame_hw: tuple[int, int],
        inner_top_mask: np.ndarray,
        pose_pts: dict[int, tuple[float, float, float]],
        garment_image: Image.Image | np.ndarray | None = None,
    ) -> np.ndarray:
        """
        Build a center V-lapel / sternum preservation strip for multi-layer `outerwear`
        (`preserve_inner_top=True` when `inner_top_mask > 6%`). When `garment_image` is provided,
        disables the V-wedge on closed/zipped outerwear (hoodies, bombers, sweaters, buttoned jackets)
        and caps open-front outerwear strictly to a compact upper collar notch (`<= 0.18 * torso_h`).
        """
        h, w = frame_hw
        v_strip = np.zeros((h, w), dtype=np.uint8)
        ys, xs = np.where(inner_top_mask > 0)
        if len(ys) < int(h * w * 0.06):
            return v_strip

        compact_collar_only = False
        if garment_image is not None:
            g_rgb = (
                np.asarray(garment_image.convert("RGB"), dtype=np.uint8)
                if isinstance(garment_image, Image.Image)
                else np.asarray(garment_image, dtype=np.uint8)[:, :, :3]
            )
            gh_o, gw_o = g_rgb.shape[:2]
            if gh_o >= 32 and gw_o >= 32:
                c_band = g_rgb[int(0.24 * gh_o) : int(0.62 * gh_o), int(0.45 * gw_o) : int(0.55 * gw_o)]
                l_band = g_rgb[int(0.24 * gh_o) : int(0.62 * gh_o), int(0.26 * gw_o) : int(0.40 * gw_o)]
                r_band = g_rgb[int(0.24 * gh_o) : int(0.62 * gh_o), int(0.60 * gw_o) : int(0.74 * gw_o)]
                # Closed/zipped center chest if center matches lateral jacket panels instead of #FFFFFF gap
                c_white_gap = float(np.mean(np.min(c_band, axis=2) >= 246))
                side_med = 0.5 * (
                    np.median(l_band.reshape(-1, 3).astype(np.float32), axis=0)
                    + np.median(r_band.reshape(-1, 3).astype(np.float32), axis=0)
                )
                c_med = np.median(c_band.reshape(-1, 3).astype(np.float32), axis=0)
                if c_white_gap < 0.32 and float(np.linalg.norm(c_med - side_med)) < 42.0:
                    return v_strip
                compact_collar_only = True

        y_top = int(np.percentile(ys, 3))
        y_bot = int(np.percentile(ys, 95))
        torso_h = max(32, y_bot - y_top + 1)

        mid_band = inner_top_mask[
            y_top + int(0.12 * torso_h) : max(y_top + int(0.12 * torso_h) + 8, y_top + int(0.55 * torso_h)),
            :,
        ]
        m_xs = np.where(mid_band > 0)[1]
        src_xs = m_xs if len(m_xs) >= 24 else xs
        x_l = int(np.percentile(src_xs, 8))
        x_r = int(np.percentile(src_xs, 92))
        torso_w = max(36, x_r - x_l)
        cx = (x_l + x_r) // 2

        if 11 in pose_pts and 12 in pose_pts and pose_pts[11][2] >= 0.35 and pose_pts[12][2] >= 0.35:
            cx = int(round(0.5 * (pose_pts[11][0] + pose_pts[12][0])))

        v_y0 = y_top + max(3, int(round(0.02 * float(torso_h))))
        max_v_frac = 0.17 if compact_collar_only else 0.68
        v_y1 = min(y_bot - 6, y_top + int(round(max_v_frac * float(torso_h))))
        if v_y1 <= v_y0 + (8 if compact_collar_only else 16):
            return v_strip

        half_w_top = max(10, int(round(0.145 * float(torso_w))))
        half_w_mid = max(8, int(round(0.105 * float(torso_w))))
        half_w_bot = max(6, int(round(0.065 * float(torso_w))))
        v_ym = (v_y0 + v_y1) // 2

        poly = np.array(
            [
                [cx - half_w_top, v_y0],
                [cx + half_w_top, v_y0],
                [cx + half_w_mid, v_ym],
                [cx + half_w_bot, v_y1],
                [cx - half_w_bot, v_y1],
                [cx - half_w_mid, v_ym],
            ],
            dtype=np.int32,
        )
        cv2.fillPoly(v_strip, [poly], 255)

        # Constrain strictly inside interior of Step 1's inner top so shoulders/sides stay 100% masked
        erode_r = max(5, int(round(0.08 * float(torso_w))))
        erode_k = erode_r * 2 + 1
        safe_interior = cv2.erode(
            inner_top_mask,
            cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (erode_k, erode_k)),
            iterations=1,
        )
        return cv2.bitwise_and(v_strip, safe_interior)

    def _build_segformer_masks_from_pred(
        self,
        pred: np.ndarray,
        num_classes: int,
        cloth_type: ClothType,
        *,
        sleeve_style: SleeveStyle = "long_sleeve",
        pose_landmarks: list[dict[str, Any]] | dict[str, Any] | None = None,
        dilation_px: int | None = None,
        rgb: np.ndarray | None = None,
        bare_skin_torso_detected: bool = False,
    ) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray] | None:
        """
        Convert a semantic segmentation class map (`ATR-18` or `TryVibe-8`) into:
          `(cloth_mask, head_protect_mask, hand_protect_mask, face_only_mask)`.
        - Sleeve-aware arm masking:
            * `sleeveless`: masks ONLY torso + upper shoulder/short-sleeve band
              (`y <= shoulder_y + 0.25 * torso_h`), leaving bare forearms exposed!
            * `short_sleeve`: masks torso + upper arms down to elbows, leaving lower forearms exposed.
            * `long_sleeve`: masks torso + full arms down to organic rounded wrists.
        - Bare-torso / shirtless Anatomical Torso Polygon Hull when `base_cloth_mask < 3.5%` or
          center chest `< 35%`, bridging seamlessly to upper arms (zero raw chest bleed or bicep bands).
        - Includes ATR class `16: Bag` inside `overall` cloth mask when contiguous with torso/skirt.
        - Trims `Face (11)` at anatomical chin line (strictly above collarbones).
        - Constrains shoulder closing envelope `<= 5px` upward (zero pale shoulder triangles).
        - Expands `overall` dresses into a smooth A-line skirt bridging the trouser-leg gap.
        """
        h, w = pred.shape[:2]
        eff_dilate = self.dilation_px if dilation_px is None else max(0, int(dilation_px))

        if num_classes <= 10:
            base_ids = _TRYVIBE_8_BASE_CLOTH_MAP[cloth_type]
            arm_ids = _TRYVIBE_8_ARM_CLASSES if cloth_type in ("upper", "outerwear", "overall") else ()
            lower_ids: tuple[int, ...] = (4,)
            protect_ids = _TRYVIBE_8_PROTECT_CLASSES
            face_ids = _TRYVIBE_8_FACE_CLASSES
            non_face_protect_ids: tuple[int, ...] = ()
        else:
            base_ids = _ATR_18_BASE_CLOTH_MAP[cloth_type]
            arm_ids = _ATR_18_ARM_CLASSES if cloth_type in ("upper", "outerwear", "overall") else ()
            lower_ids = (5, 6, 8)
            protect_ids = _ATR_18_PROTECT_CLASSES
            face_ids = _ATR_18_FACE_CLASSES
            non_face_protect_ids = (1, 2, 3)

        base_cloth_mask = np.isin(pred, base_ids).astype(np.uint8) * 255
        raw_arm_mask = np.isin(pred, arm_ids).astype(np.uint8) * 255 if arm_ids else np.zeros((h, w), dtype=np.uint8)
        lower_cloth_mask = np.isin(pred, lower_ids).astype(np.uint8) * 255

        # Include ATR class 16 (Bag) inside `overall` cloth mask when contiguous with torso/skirt
        # so hip accessories (clutch/phone) don't punch a square hole in the dress.
        if num_classes > 10 and cloth_type == "overall":
            bag_mask = (pred == 16).astype(np.uint8) * 255
            if int(np.count_nonzero(bag_mask)) > 0 and int(np.count_nonzero(base_cloth_mask)) > 0:
                touch_zone = cv2.dilate(
                    base_cloth_mask,
                    cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9)),
                    iterations=1,
                )
                n_bag, bag_labels, bag_stats, _ = cv2.connectedComponentsWithStats(bag_mask, connectivity=8)
                for b_idx in range(1, n_bag):
                    by0 = int(bag_stats[b_idx, cv2.CC_STAT_TOP])
                    b_comp = bag_labels == b_idx
                    if by0 > int(h * 0.28) and np.any(touch_zone[b_comp] > 0):
                        base_cloth_mask[b_comp] = 255

        pose_pts = self._parse_pose_landmarks_px(pose_landmarks, w, h)

        # 1. Trim Face(11) at true anatomical chin FIRST so bare-torso Face(11) leaks are isolated
        raw_head_protect = np.isin(pred, protect_ids).astype(np.uint8) * 255
        face_only_mask = np.isin(pred, face_ids).astype(np.uint8) * 255
        non_face_head_mask = (
            np.isin(pred, non_face_protect_ids).astype(np.uint8) * 255
            if non_face_protect_ids
            else np.zeros((h, w), dtype=np.uint8)
        )
        head_protect_mask = self._trim_face_protect_at_chin(
            raw_head_protect,
            face_only_mask,
            non_face_head_mask,
            base_cloth_mask,
            cloth_type,
            dilation_px=eff_dilate,
            pose_landmarks=pose_landmarks,
            arm_mask=raw_arm_mask,
        )

        # 2. Detect bare/shirtless/tank-top torso and construct Anatomical Torso Polygon Hull
        base_ratio = float(np.count_nonzero(base_cloth_mask)) / float(max(1, h * w))
        needs_torso_hull = False
        effective_base_cloth = base_cloth_mask

        if cloth_type in ("upper", "outerwear", "overall"):
            trimmed_face_only = cv2.bitwise_and(face_only_mask, head_protect_mask)
            tf_ys = np.where(trimmed_face_only > 0)[0]
            y_chin_est = int(tf_ys.max()) if len(tf_ys) >= 16 else int(h * 0.22)

            sh_lm_ys_pre = [pose_pts[i][1] for i in (11, 12) if i in pose_pts and pose_pts[i][2] >= 0.30]
            hip_lm_ys_pre = [pose_pts[i][1] for i in (23, 24) if i in pose_pts and pose_pts[i][2] >= 0.30]

            sh_y_est = (
                int(round(float(np.mean(sh_lm_ys_pre))))
                if sh_lm_ys_pre
                else min(h - 32, y_chin_est + max(8, int(0.04 * h)))
            )
            if hip_lm_ys_pre:
                waist_y_est = int(round(float(np.mean(hip_lm_ys_pre))))
            elif int(np.count_nonzero(lower_cloth_mask)) >= 64:
                waist_y_est = int(np.percentile(np.where(lower_cloth_mask > 0)[0], 5))
            else:
                waist_y_est = min(h - 8, sh_y_est + int(0.34 * h))

            cc_y0 = min(h - 8, max(0, sh_y_est + int(0.03 * h)))
            cc_y1 = max(cc_y0 + 8, min(h, int(round(0.65 * waist_y_est + 0.35 * sh_y_est))))
            cc_x0 = int(w * 0.36)
            cc_x1 = max(cc_x0 + 8, int(w * 0.64))
            if 11 in pose_pts and 12 in pose_pts and pose_pts[11][2] >= 0.30 and pose_pts[12][2] >= 0.30:
                lx_p = min(pose_pts[11][0], pose_pts[12][0])
                rx_p = max(pose_pts[11][0], pose_pts[12][0])
                sp_p = max(24.0, rx_p - lx_p)
                cc_x0 = max(0, int(round(lx_p + 0.20 * sp_p)))
                cc_x1 = min(w, max(cc_x0 + 8, int(round(rx_p - 0.20 * sp_p))))

            # On `overall`, measure upper-torso base coverage (excluding trousers `5,6` / `4`)
            if num_classes > 10:
                upper_only_base = np.isin(pred, (4, 7, 17)).astype(np.uint8) * 255
            else:
                upper_only_base = np.isin(pred, (3, 5, 6, 7)).astype(np.uint8) * 255
            upper_base_ratio = float(np.count_nonzero(upper_only_base)) / float(max(1, h * w))
            center_chest_cov = float(np.mean(upper_only_base[cc_y0:cc_y1, cc_x0:cc_x1] > 0))

            needs_torso_hull = (
                bool(bare_skin_torso_detected)
                or (upper_base_ratio < 0.035)
                or (center_chest_cov < 0.35)
            )
            if needs_torso_hull:
                fg_est = self._estimate_foreground_mask(rgb) if rgb is not None else None
                torso_hull = self._build_anatomical_torso_hull(
                    frame_hw=(h, w),
                    base_cloth_mask=upper_only_base,
                    face_only_mask=face_only_mask,
                    head_protect_mask=head_protect_mask,
                    arm_mask=raw_arm_mask,
                    lower_cloth_mask=lower_cloth_mask,
                    pose_pts=pose_pts,
                    fg_mask=fg_est,
                )
                effective_base_cloth = cv2.bitwise_or(base_cloth_mask, torso_hull)

        self._tls.last_base_cloth_ratio = base_ratio
        self._tls.last_bare_torso = needs_torso_hull
        self._tls.last_base_cloth_mask = base_cloth_mask

        upper_mid_arms, hand_protect_mask = self._split_arms_upper_vs_hands(
            pred,
            arm_ids,
            pose_landmarks=pose_landmarks,
        )

        # 3. Sleeve-aware arm filtering for sleeveless / short-sleeve garments!
        exposed_forearms_protect = np.zeros((h, w), dtype=np.uint8)
        if arm_ids and sleeve_style in ("sleeveless", "short_sleeve") and int(np.count_nonzero(upper_mid_arms)) > 0:
            # Estimate true torso shoulder_y and torso_h (using effective_base_cloth when shirtless!)
            if needs_torso_hull:
                torso_ref = effective_base_cloth
            else:
                if num_classes > 10:
                    torso_ref = np.isin(pred, (4, 17)).astype(np.uint8) * 255
                else:
                    torso_ref = np.isin(pred, (3, 6, 7)).astype(np.uint8) * 255
                if int(np.count_nonzero(torso_ref)) < 64:
                    torso_ref = effective_base_cloth

            t_ys = np.where(torso_ref > 0)[0]
            sh_lm_ys = [pose_pts[i][1] for i in (11, 12) if i in pose_pts and pose_pts[i][2] >= 0.35]
            hip_lm_ys = [pose_pts[i][1] for i in (23, 24) if i in pose_pts and pose_pts[i][2] >= 0.35]
            elbow_lm_ys = [pose_pts[i][1] for i in (13, 14) if i in pose_pts and pose_pts[i][2] >= 0.35]

            if len(t_ys) >= 32:
                shoulder_y = int(t_ys.min())
                if sh_lm_ys:
                    shoulder_y = min(shoulder_y, int(round(float(np.mean(sh_lm_ys)))))
                if hip_lm_ys and float(np.mean(hip_lm_ys)) > float(shoulder_y) + 20.0:
                    torso_h = max(32, int(round(float(np.mean(hip_lm_ys)) - float(shoulder_y))))
                elif cloth_type == "overall" and torso_ref is base_cloth_mask:
                    torso_h = max(32, int(round(float(int(t_ys.max()) - shoulder_y + 1) * 0.45)))
                else:
                    torso_h = max(32, int(t_ys.max()) - shoulder_y + 1)
            else:
                shoulder_y = int(h * 0.24)
                torso_h = int(h * 0.32)

            if sleeve_style == "sleeveless":
                arm_cut_y = min(h - 1, shoulder_y + int(round(0.25 * float(torso_h))))
            else:
                arm_cut_y = min(h - 1, shoulder_y + int(round(0.45 * float(torso_h))))
                if elbow_lm_ys:
                    arm_cut_y = min(h - 1, max(shoulder_y + 16, int(round(float(np.mean(elbow_lm_ys))))))

            kept_upper_arms = np.zeros_like(upper_mid_arms)
            kept_upper_arms[: arm_cut_y + 1, :] = upper_mid_arms[: arm_cut_y + 1, :]
            exposed_forearms_protect[arm_cut_y + 1 :, :] = upper_mid_arms[arm_cut_y + 1 :, :]

            # Never allow `exposed_forearms_protect` to overlap torso cloth / bare-torso hull
            if int(np.count_nonzero(effective_base_cloth)) >= 32:
                base_guard = cv2.dilate(
                    effective_base_cloth,
                    cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9)),
                    iterations=1,
                )
                exposed_forearms_protect = cv2.bitwise_and(
                    exposed_forearms_protect,
                    cv2.bitwise_not(base_guard),
                )

            if sleeve_style == "sleeveless" and int(np.count_nonzero(torso_ref)) >= 32:
                cuff_band_bot = min(h, shoulder_y + int(round(0.92 * float(torso_h))))
                if elbow_lm_ys:
                    cuff_band_bot = min(
                        cuff_band_bot,
                        max(shoulder_y + 24, int(round(float(np.mean(elbow_lm_ys))))),
                    )
                seam_touch = cv2.dilate(
                    torso_ref,
                    cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (11, 11)),
                    iterations=1,
                )
                cuff_contact = np.zeros((h, w), dtype=np.uint8)
                cuff_contact[:cuff_band_bot, :] = cv2.bitwise_and(
                    upper_mid_arms[:cuff_band_bot, :],
                    seam_touch[:cuff_band_bot, :],
                )
                if int(np.count_nonzero(cuff_contact)) > 0:
                    clear_r = max(eff_dilate + 8, 22)
                    clear_k = clear_r * 2 + 1
                    cuff_clear_zone = cv2.dilate(
                        cuff_contact,
                        cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (clear_k, clear_k)),
                        iterations=1,
                    )
                    seam_push = cv2.dilate(
                        cuff_contact,
                        cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (21, 21)),
                        iterations=1,
                    )
                    push_arm = np.zeros((h, w), dtype=np.uint8)
                    push_arm[:cuff_band_bot, :] = cv2.bitwise_and(
                        upper_mid_arms[:cuff_band_bot, :],
                        seam_push[:cuff_band_bot, :],
                    )
                    kept_upper_arms = cv2.bitwise_or(kept_upper_arms, push_arm)
                    exposed_forearms_protect[:cuff_band_bot, :] = cv2.bitwise_and(
                        exposed_forearms_protect[:cuff_band_bot, :],
                        cv2.bitwise_not(cuff_clear_zone[:cuff_band_bot, :]),
                    )
            upper_mid_arms = kept_upper_arms

        cloth_mask = cv2.bitwise_or(effective_base_cloth, upper_mid_arms)

        # Seamlessly bridge bare-torso hull to upper arms across armpits (eliminating detached bicep tubes!)
        if needs_torso_hull and int(np.count_nonzero(upper_mid_arms)) > 0:
            ua_ys, ua_xs = np.where(upper_mid_arms > 0)
            eb_ys, eb_xs = np.where(effective_base_cloth > 0)
            if len(ua_ys) >= 16 and len(eb_ys) >= 32:
                bridge_y0 = max(int(eb_ys.min()), min(int(ua_ys.min()), int(eb_ys.min()) + int(0.04 * h)))
                bridge_y1 = min(
                    h,
                    max(
                        bridge_y0 + 24,
                        min(int(ua_ys.max()) + 1, int(eb_ys.min()) + int(round(0.55 * float(int(eb_ys.max()) - int(eb_ys.min()) + 1)))),
                    ),
                )
                cx_mid_b = int(round(float(np.mean(eb_xs))))
                for side_slice in (slice(0, cx_mid_b + 8), slice(max(0, cx_mid_b - 8), w)):
                    sub_arm = upper_mid_arms[bridge_y0:bridge_y1, side_slice]
                    sub_tor = effective_base_cloth[bridge_y0:bridge_y1, side_slice]
                    if int(np.count_nonzero(sub_arm)) >= 12 and int(np.count_nonzero(sub_tor)) >= 12:
                        joint_pts = np.column_stack(np.where((sub_arm > 0) | (sub_tor > 0)))[:, ::-1].astype(np.int32)
                        if len(joint_pts) >= 3:
                            jhull = cv2.convexHull(joint_pts)
                            jpatch = np.zeros_like(sub_tor)
                            cv2.fillConvexPoly(jpatch, jhull, 255)
                            cloth_mask[bridge_y0:bridge_y1, side_slice] = cv2.bitwise_or(
                                cloth_mask[bridge_y0:bridge_y1, side_slice],
                                jpatch,
                            )

        cloth_mask = self._apply_shoulder_armpit_closing_envelope(
            cloth_mask,
            effective_base_cloth,
            cloth_type,
        )

        # A-line skirt expansion for dresses / evening gowns / Ao Dai (`cloth_type == "overall"`)
        if cloth_type == "overall":
            cloth_mask = self._apply_overall_aline_skirt_expansion(
                cloth_mask,
                effective_base_cloth,
                pred,
                num_classes,
                pose_landmarks=pose_landmarks,
            )

        # Any below-chin Face(11) neck/collar/chest pixels trimmed off by `_trim_face_protect_at_chin`
        # sit directly below `y_chin` — include them in `cloth_mask` so collar notches & bare chest
        # skin leaks are 100% erased!
        if cloth_type in ("upper", "outerwear", "overall"):
            trimmed_neck_collar = cv2.bitwise_and(face_only_mask, cv2.bitwise_not(head_protect_mask))
            if int(np.count_nonzero(trimmed_neck_collar)) > 0:
                cloth_mask = cv2.bitwise_or(cloth_mask, trimmed_neck_collar)

        # Merge exposed bare forearms (for sleeveless / short-sleeve garments) with organic hand protection
        # plus Side-Hand Skin Lock when rendering `lower` trousers/shorts so hanging hands at [0.42..0.64H]
        # never get overwritten by 16px hip/pocket dilation!
        combined_arm_hand_protect = cv2.bitwise_or(hand_protect_mask, exposed_forearms_protect)
        if cloth_type == "lower":
            side_arm_ids = _TRYVIBE_8_ARM_CLASSES if num_classes <= 10 else _ATR_18_ARM_CLASSES
            # Pure semantic forearm/hand lock strictly outside `base_cloth_mask`
            side_arms = (np.isin(pred, side_arm_ids) & (base_cloth_mask == 0)).astype(np.uint8) * 255
            hand_band = np.zeros((h, w), dtype=np.uint8)
            hy0, hy1 = int(h * 0.28), min(h, int(h * 0.65))
            hand_band[hy0:hy1, :] = side_arms[hy0:hy1, :]
            if int(np.count_nonzero(hand_band)) > 0:
                hand_band = cv2.dilate(
                    hand_band,
                    cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3)),
                    iterations=1,
                )
                hand_band = cv2.bitwise_and(hand_band, cv2.bitwise_not(base_cloth_mask))
                combined_arm_hand_protect = cv2.bitwise_or(combined_arm_hand_protect, hand_band)

        if int(np.count_nonzero(combined_arm_hand_protect)) > 0:
            cloth_mask = cv2.bitwise_and(cloth_mask, cv2.bitwise_not(combined_arm_hand_protect))

        # Use trimmed face metric ONLY when `face_only_mask` leaked into torso (avoiding false-positive
        # `pose_too_close` on shirtless users while keeping true wide close-up head detection intact!)
        face_metric_out = face_only_mask
        f_ys_m, f_xs_m = np.where(face_only_mask > 0)
        if len(f_ys_m) >= 32:
            fh_m = int(f_ys_m.max() - f_ys_m.min() + 1)
            probe_m = max(12, min(fh_m, int(round(0.14 * float(h)))))
            uw_list = [
                int(np.where(face_only_mask[ry] > 0)[0][-1] - np.where(face_only_mask[ry] > 0)[0][0] + 1)
                for ry in range(int(f_ys_m.min()), min(int(f_ys_m.max()) + 1, int(f_ys_m.min()) + probe_m))
                if len(np.where(face_only_mask[ry] > 0)[0]) >= 4
            ]
            uw_m = max(16, int(round(float(np.percentile(uw_list, 85))))) if uw_list else max(16, int(f_xs_m.max() - f_xs_m.min() + 1))
            if fh_m > int(round(1.75 * float(uw_m))) or (uw_m <= int(round(0.28 * float(w))) and fh_m > int(round(0.32 * float(h)))):
                trimmed_f = cv2.bitwise_and(face_only_mask, head_protect_mask)
                if int(np.count_nonzero(trimmed_f)) >= 32:
                    face_metric_out = trimmed_f

        if np.count_nonzero(cloth_mask) < int(h * w * 0.015):
            return None
        return cloth_mask, head_protect_mask, combined_arm_hand_protect, face_metric_out

    def predict_clothes_logits(
        self,
        rgb: np.ndarray,
        *,
        target_hw: tuple[int, int] | None = None,
    ) -> tuple[np.ndarray | None, np.ndarray, int] | None:
        """
        Run the shared `segformer_b2_clothes.onnx` (`ATR-18`) or `TryVibe-8` ONNX session
        and return `(logits_chw_or_none, pred_small, num_classes)` without allocating any
        duplicate ONNX Runtime session in RAM/VRAM.
        """
        session = self._ensure_ort_session()
        if session is None:
            return None

        if target_hw is not None and self._ort_dynamic_hw:
            in_h = max(64, (int(target_hw[0]) // 32) * 32)
            in_w = max(64, (int(target_hw[1]) // 32) * 32)
        else:
            in_h, in_w = self._ort_input_hw

        interp = cv2.INTER_AREA if (rgb.shape[0] > in_h or rgb.shape[1] > in_w) else cv2.INTER_LINEAR
        resized = cv2.resize(rgb, (in_w, in_h), interpolation=interp)
        tensor = (resized.astype(np.float32) / 255.0 - _IMAGENET_MEAN) / _IMAGENET_STD
        tensor = np.transpose(tensor, (2, 0, 1))[None, :, :, :]  # (1, 3, H, W)

        try:
            outputs = session.run(None, {self._ort_input_name: tensor})
            self._last_used_at = time.monotonic()
            logits = np.asarray(outputs[0])
            if logits.ndim == 4:
                num_classes = int(logits.shape[1])
                logits_chw = logits[0].astype(np.float32, copy=False)
                pred_small = np.argmax(logits_chw, axis=0).astype(np.uint8)
                return logits_chw, pred_small, num_classes
            if logits.ndim == 3:
                num_classes = int(logits.max()) + 1
                pred_small = logits[0].astype(np.uint8)
                return None, pred_small, num_classes
            return None
        except Exception as exc:
            logger.warning("SegFormer ONNX clothes logits failed (%s).", exc)
            return None

    def predict_clothes_class_map(
        self,
        rgb: np.ndarray,
        *,
        target_hw: tuple[int, int] | None = None,
    ) -> tuple[np.ndarray, int] | None:
        """
        Run the shared `segformer_b2_clothes.onnx` (`ATR-18`) or `TryVibe-8` ONNX session
        and return `(pred_small, num_classes)` at native logit spatial resolution without
        allocating any duplicate ONNX Runtime session in RAM/VRAM.
        """
        out = self.predict_clothes_logits(rgb, target_hw=target_hw)
        if out is None:
            return None
        _, pred_small, num_classes = out
        return pred_small, num_classes

    def _run_segformer_onnx(
        self,
        rgb: np.ndarray,
        cloth_type: ClothType,
        *,
        sleeve_style: SleeveStyle = "long_sleeve",
        pose_landmarks: list[dict[str, Any]] | dict[str, Any] | None = None,
        dilation_px: int | None = None,
        bare_skin_torso_detected: bool = False,
    ) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray] | None:
        session = self._ensure_ort_session()
        if session is None:
            return None

        h, w = rgb.shape[:2]
        in_h, in_w = self._ort_input_hw
        resized = cv2.resize(rgb, (in_w, in_h), interpolation=cv2.INTER_LINEAR)
        tensor = (resized.astype(np.float32) / 255.0 - _IMAGENET_MEAN) / _IMAGENET_STD
        tensor = np.transpose(tensor, (2, 0, 1))[None, :, :, :]  # (1, 3, H, W)

        try:
            outputs = session.run(None, {self._ort_input_name: tensor})
            self._last_used_at = time.monotonic()
            logits = np.asarray(outputs[0])
            if logits.ndim == 4:
                num_classes = int(logits.shape[1])
                logits_hwc = np.transpose(logits[0].astype(np.float32, copy=False), (1, 2, 0))
                up_hwc = (
                    cv2.resize(logits_hwc, (w, h), interpolation=cv2.INTER_LINEAR)
                    if (logits_hwc.shape[0] != h or logits_hwc.shape[1] != w)
                    else logits_hwc
                )
                if up_hwc.ndim == 2:
                    up_hwc = up_hwc[:, :, None]
                up_hwc = cv2.GaussianBlur(up_hwc, (3, 3), sigmaX=0.6)
                pred = np.argmax(up_hwc, axis=2).astype(np.uint8)
            elif logits.ndim == 3:
                num_classes = int(logits.max()) + 1
                pred_small = logits[0].astype(np.uint8)
                pred = cv2.resize(pred_small, (w, h), interpolation=cv2.INTER_NEAREST)
            else:
                return None
            self._tls.last_seg_pred = pred
            self._tls.last_seg_num_classes = num_classes
            built = self._build_segformer_masks_from_pred(
                pred,
                num_classes,
                cloth_type,
                sleeve_style=sleeve_style,
                pose_landmarks=pose_landmarks,
                dilation_px=dilation_px,
                rgb=rgb,
                bare_skin_torso_detected=bare_skin_torso_detected,
            )
            if built is None:
                return None
            cloth_mask, head_protect, hand_protect, face_metric = built

            # Dual-semantic fusion: SegFormer-B2 (ATR-18) + sibling TryVibe-B0 (AO_DAI / OUTERWEAR)
            # Strictly preserves 100% of SegFormer-B2 Hair (2), Face (11), Hat (1), Sunglasses (3),
            # Left/Right-arm (14, 15), head_protect, and hand/forearm protection boundaries!
            if num_classes >= 18 and cloth_type in ("overall", "outerwear"):
                aux_mask = self._run_aux_b0_fusion_mask(
                    rgb=rgb,
                    cloth_type=cloth_type,
                    b2_pred=pred,
                    head_protect=head_protect,
                    hand_protect=hand_protect,
                )
                if aux_mask is not None and int(np.count_nonzero(aux_mask)) > 0:
                    cloth_mask = cv2.bitwise_or(cloth_mask, aux_mask)

            return cloth_mask, head_protect, hand_protect, face_metric
        except Exception as exc:
            logger.warning("SegFormer ONNX inference failed (%s); falling back to OpenCV mask.", exc)
            return None

    def _run_aux_b0_fusion_mask(
        self,
        *,
        rgb: np.ndarray,
        cloth_type: ClothType,
        b2_pred: np.ndarray,
        head_protect: np.ndarray,
        hand_protect: np.ndarray,
    ) -> np.ndarray | None:
        """
        Run auxiliary CPU TryVibe-B0 session to fuse `AO_DAI`/`OVERALL` (`overall`) or
        `OUTERWEAR` (`outerwear`) garment panels while strictly preserving 100% of
        SegFormer-B2 Hair (2), Face (11), and Left/Right-arm (14, 15) boundaries.
        """
        if cloth_type not in ("overall", "outerwear"):
            return None
        aux_session = self._ensure_aux_b0_ort_session()
        if aux_session is None:
            return None

        h, w = rgb.shape[:2]
        in_h, in_w = self._ort_aux_b0_input_hw
        resized = cv2.resize(rgb, (in_w, in_h), interpolation=cv2.INTER_LINEAR)
        tensor = (resized.astype(np.float32) / 255.0 - _IMAGENET_MEAN) / _IMAGENET_STD
        tensor = np.transpose(tensor, (2, 0, 1))[None, :, :, :]

        try:
            outputs = aux_session.run(None, {self._ort_aux_b0_input_name: tensor})
            self._last_used_at = time.monotonic()
            logits = np.asarray(outputs[0])
            target_ids = self._ort_aux_b0_label_map.get(
                cloth_type,
                _TRYVIBE_8_AUX_FUSION_CLASSES[cloth_type],
            )
            min_conf = 0.45 if cloth_type == "overall" else 0.40

            if logits.ndim == 4:
                aux_classes = int(logits.shape[1])
                if aux_classes > 10:
                    return None
                logits_chw = logits[0].astype(np.float32, copy=False)
                shifted = logits_chw - np.max(logits_chw, axis=0, keepdims=True)
                exp_l = np.exp(shifted)
                probs = exp_l / np.maximum(np.sum(exp_l, axis=0, keepdims=True), 1e-6)
                pred_small = np.argmax(probs, axis=0).astype(np.uint8)
                conf_small = np.max(probs, axis=0).astype(np.float32)
                valid_ids = tuple(cid for cid in target_ids if 0 <= cid < aux_classes)
                if not valid_ids:
                    return None
                raw_target = np.isin(pred_small, valid_ids) & (conf_small >= min_conf)
                cov = float(np.count_nonzero(raw_target)) / float(max(1, pred_small.size))
                if cov < 0.015 or float(np.mean(conf_small[raw_target])) < min_conf:
                    return None
                aux_small_u8 = raw_target.astype(np.uint8) * 255
            elif logits.ndim == 3:
                pred_small = logits[0].astype(np.uint8)
                raw_target = np.isin(pred_small, target_ids)
                cov = float(np.count_nonzero(raw_target)) / float(max(1, pred_small.size))
                if cov < 0.015:
                    return None
                aux_small_u8 = raw_target.astype(np.uint8) * 255
            else:
                return None

            aux_full = cv2.resize(aux_small_u8, (w, h), interpolation=cv2.INTER_NEAREST)
            # Keep 100% of SegFormer-B2 Hair (2), Face (11), Hat (1), Sunglasses (3), Left/Right-arm (14, 15)
            # plus head_protect and hand/exposed-forearm protection strictly untouched!
            b2_boundary_lock = (
                np.isin(b2_pred, (1, 2, 3, 11, 14, 15))
                | (head_protect > 0)
                | (hand_protect > 0)
            )
            aux_full[b2_boundary_lock] = 0
            return aux_full
        except Exception as exc:
            logger.debug("Auxiliary TryVibe-B0 fusion skipped (%s).", exc)
            return None

    @staticmethod
    def _refine_edge_aware_soft_alpha(
        rgb: np.ndarray,
        feather: np.ndarray,
    ) -> np.ndarray:
        """
        Fast (< 3 ms, pure OpenCV/NumPy) edge-aware Fast Guided Filter (He & Sun 2015)
        restricted strictly to the narrow alpha transition band (`0.02 < feather < 0.98`).
        Guided jointly by luminance (`Y`) and skin-chroma (`Cr`) from the original RGB image so
        soft alpha boundaries snap tightly onto hair, neck, collar, and skin edges (slashing
        feather halos) while keeping exterior (`<= 0.02`) and interior (`>= 0.98`) untouched.
        """
        alpha = np.clip(feather.astype(np.float32, copy=False), 0.0, 1.0)
        h, w = alpha.shape[:2]
        if h < 4 or w < 4 or rgb.shape[:2] != (h, w):
            return alpha

        edge_band = (alpha > 0.02) & (alpha < 0.98)
        if not bool(np.any(edge_band)):
            return alpha.copy()

        ycrcb = cv2.cvtColor(rgb, cv2.COLOR_RGB2YCrCb)
        y_full = ycrcb[:, :, 0].astype(np.float32) * np.float32(1.0 / 255.0)
        cr_full = ycrcb[:, :, 1].astype(np.float32) * np.float32(1.0 / 255.0)
        eps = np.float32(1e-3)

        def _guided_single(guide_full: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
            if h >= 128 and w >= 128:
                sh, sw = h // 2, w // 2
                g_s = cv2.resize(guide_full, (sw, sh), interpolation=cv2.INTER_AREA)
                p_s = cv2.resize(alpha, (sw, sh), interpolation=cv2.INTER_AREA)
                k = (7, 7)
                m_g = cv2.boxFilter(g_s, cv2.CV_32F, k)
                m_p = cv2.boxFilter(p_s, cv2.CV_32F, k)
                m_gg = cv2.boxFilter(g_s * g_s, cv2.CV_32F, k)
                m_gp = cv2.boxFilter(g_s * p_s, cv2.CV_32F, k)
                var_g = np.maximum(m_gg - m_g * m_g, np.float32(0.0))
                a_s = (m_gp - m_g * m_p) / (var_g + eps)
                b_s = m_p - a_s * m_g
                ma = cv2.resize(cv2.boxFilter(a_s, cv2.CV_32F, k), (w, h), interpolation=cv2.INTER_LINEAR)
                mb = cv2.resize(cv2.boxFilter(b_s, cv2.CV_32F, k), (w, h), interpolation=cv2.INTER_LINEAR)
                var_full = cv2.resize(var_g, (w, h), interpolation=cv2.INTER_LINEAR)
            else:
                k = (9, 9)
                m_g = cv2.boxFilter(guide_full, cv2.CV_32F, k)
                m_p = cv2.boxFilter(alpha, cv2.CV_32F, k)
                m_gg = cv2.boxFilter(guide_full * guide_full, cv2.CV_32F, k)
                m_gp = cv2.boxFilter(guide_full * alpha, cv2.CV_32F, k)
                var_full = np.maximum(m_gg - m_g * m_g, np.float32(0.0))
                a = (m_gp - m_g * m_p) / (var_full + eps)
                b = m_p - a * m_g
                ma = cv2.boxFilter(a, cv2.CV_32F, k)
                mb = cv2.boxFilter(b, cv2.CV_32F, k)
            q = np.clip(ma * guide_full + mb, 0.0, 1.0)
            return q, var_full

        q_y, var_y = _guided_single(y_full)
        q_cr, var_cr = _guided_single(cr_full)
        # Weight by local signal energy so luminance edges (hair/collar) and chromatic skin edges both sharpen cleanly
        w_y = var_y + np.float32(1e-5)
        w_cr = var_cr * np.float32(2.0)
        q_joint = np.clip((q_y * w_y + q_cr * w_cr) / (w_y + w_cr), 0.0, 1.0)
        return np.where(edge_band, q_joint, alpha).astype(np.float32)

    @staticmethod
    def _evaluate_closeup_pose_guard(
        *,
        face_metric_mask: np.ndarray,
        raw_cloth_mask: np.ndarray,
        cloth_type: ClothType,
        frame_hw: tuple[int, int],
        detected_face_height_px: int | None = None,
    ) -> tuple[bool, str | None]:
        """
        Detect extreme close-up portraits where face height exceeds 34% of frame height OR
        shoulders are clipped tightly against both left & right frame edges.
        Returns `(pose_too_close, pose_warning)`.
        """
        h, w = frame_hw
        face_h_ratio = 0.0
        if detected_face_height_px is not None and detected_face_height_px > 0:
            face_h_ratio = float(detected_face_height_px) / float(max(1, h))
        elif int(np.count_nonzero(face_metric_mask)) >= 32:
            fys = np.where(face_metric_mask > 0)[0]
            face_h_ratio = float(int(fys.max()) - int(fys.min()) + 1) / float(max(1, h))

        shoulders_clipped = False
        if cloth_type in ("upper", "outerwear", "overall") and int(np.count_nonzero(raw_cloth_mask)) >= 64:
            cys, _cxs = np.where(raw_cloth_mask > 0)
            cy_min, cy_max = int(cys.min()), int(cys.max())
            sh_h = max(12, int(round((cy_max - cy_min + 1) * 0.45)))
            sh_bot = min(h, cy_min + sh_h)
            sh_band = raw_cloth_mask[cy_min:sh_bot, :]
            edge_px = max(2, int(round(w * 0.015)))
            left_touch_rows = int(np.count_nonzero(np.any(sh_band[:, :edge_px] > 0, axis=1)))
            right_touch_rows = int(np.count_nonzero(np.any(sh_band[:, -edge_px:] > 0, axis=1)))
            min_touch = max(6, int(round((sh_bot - cy_min) * 0.25)))
            if left_touch_rows >= min_touch and right_touch_rows >= min_touch:
                shoulders_clipped = True

        if face_h_ratio > POSE_FACE_HEIGHT_MAX_RATIO or shoulders_clipped:
            return True, POSE_TOO_CLOSE_WARNING
        return False, None

    def _build_opencv_anatomical_mask(
        self,
        rgb: np.ndarray,
        cloth_type: ClothType,
        head_bottom_y: int,
        *,
        pose_landmarks: list[dict[str, Any]] | dict[str, Any] | None = None,
        bare_skin_torso_detected: bool = False,
        sleeve_style: SleeveStyle = "long_sleeve",
        head_only_mask: np.ndarray | None = None,
    ) -> np.ndarray:
        """Build anatomical torso / lower / overall clothing mask refined by foreground silhouette & pose."""
        h, w = rgb.shape[:2]
        zone = np.zeros((h, w), dtype=np.uint8)
        pose_pts = self._parse_pose_landmarks_px(pose_landmarks, w, h)

        if bare_skin_torso_detected and cloth_type in ("upper", "outerwear", "overall"):
            fg = self._estimate_foreground_mask(rgb)
            hsv = cv2.cvtColor(rgb, cv2.COLOR_RGB2HSV)
            ycrcb = cv2.cvtColor(rgb, cv2.COLOR_RGB2YCrCb)
            hsv_skin = cv2.bitwise_or(
                cv2.inRange(hsv, np.array([0, 22, 45], np.uint8), np.array([26, 230, 255], np.uint8)),
                cv2.inRange(hsv, np.array([160, 22, 45], np.uint8), np.array([180, 230, 255], np.uint8)),
            )
            ycrcb_skin = cv2.inRange(
                ycrcb,
                np.array([38, 132, 72], np.uint8),
                np.array([255, 180, 134], np.uint8),
            )
            skin_u8 = cv2.bitwise_and(hsv_skin, ycrcb_skin)
            head_prot = (
                head_only_mask
                if head_only_mask is not None
                else np.zeros((h, w), dtype=np.uint8)
            )
            if int(np.count_nonzero(head_prot)) == 0:
                head_prot[: max(8, head_bottom_y), int(w * 0.28) : int(w * 0.72)] = 255

            # Detect non-skin lower trousers/skirt below mid-torso so bare-torso hull stops cleanly at hip/waist
            lower_cloth_cv = np.zeros((h, w), dtype=np.uint8)
            lower_band_y0 = int(h * 0.52)
            lower_cloth_cv[lower_band_y0:, :] = np.where(
                (fg[lower_band_y0:, :] > 0) & (skin_u8[lower_band_y0:, :] == 0),
                255,
                0,
            ).astype(np.uint8)

            # Lateral bare-skin arms above wrist band
            arm_cv = np.zeros((h, w), dtype=np.uint8)
            arm_y0 = max(0, head_bottom_y + 2)
            arm_y1 = int(h * (0.36 if sleeve_style == "sleeveless" else (0.48 if sleeve_style == "short_sleeve" else 0.62)))
            if arm_y1 > arm_y0 + 8:
                arm_cv[arm_y0:arm_y1, : int(w * 0.34)] = skin_u8[arm_y0:arm_y1, : int(w * 0.34)]
                arm_cv[arm_y0:arm_y1, int(w * 0.66) :] = skin_u8[arm_y0:arm_y1, int(w * 0.66) :]

            hull = self._build_anatomical_torso_hull(
                frame_hw=(h, w),
                base_cloth_mask=np.zeros((h, w), dtype=np.uint8),
                face_only_mask=skin_u8,
                head_protect_mask=head_prot,
                arm_mask=arm_cv,
                lower_cloth_mask=lower_cloth_cv,
                pose_pts=pose_pts,
                fg_mask=fg,
            )
            hull = cv2.bitwise_or(hull, arm_cv)
            if cloth_type == "overall":
                hull = self._apply_overall_aline_skirt_expansion(
                    hull,
                    cv2.bitwise_or(hull, lower_cloth_cv),
                    np.zeros((h, w), dtype=np.uint8),
                    8,
                    pose_landmarks=pose_landmarks,
                )
            return hull

        shoulder_y = min(int(h * 0.34), max(int(h * 0.24), head_bottom_y + 2))
        waist_y = int(h * 0.68)
        lower_start_y = int(h * 0.54)
        ankle_y = int(h * 0.96)
        sh_x0, sh_x1 = int(w * 0.20), int(w * 0.80)

        if 11 in pose_pts and 12 in pose_pts and pose_pts[11][2] >= 0.30 and pose_pts[12][2] >= 0.30:
            lx = min(pose_pts[11][0], pose_pts[12][0])
            rx = max(pose_pts[11][0], pose_pts[12][0])
            span = max(float(w) * 0.24, rx - lx)
            sh_x0 = max(0, int(round(lx - 0.16 * span)))
            sh_x1 = min(w - 1, int(round(rx + 0.16 * span)))
            shoulder_y = max(head_bottom_y + 2, int(round(min(pose_pts[11][1], pose_pts[12][1]) - 0.015 * float(h))))
        if 23 in pose_pts or 24 in pose_pts:
            hys = [pose_pts[i][1] for i in (23, 24) if i in pose_pts and pose_pts[i][2] >= 0.30]
            if hys:
                waist_y = min(h - 1, max(shoulder_y + int(h * 0.22), int(round(float(np.mean(hys)) + 0.04 * float(h)))))

        if cloth_type in ("upper", "outerwear"):
            poly = np.array(
                [
                    [sh_x0, shoulder_y],
                    [sh_x1, shoulder_y],
                    [min(w - 1, sh_x1 + int(w * 0.04)), int((shoulder_y + waist_y) * 0.54)],
                    [int(round(0.75 * sh_x1 + 0.25 * sh_x0)), waist_y],
                    [int(round(0.75 * sh_x0 + 0.25 * sh_x1)), waist_y],
                    [max(0, sh_x0 - int(w * 0.04)), int((shoulder_y + waist_y) * 0.54)],
                ],
                dtype=np.int32,
            )
            cv2.fillPoly(zone, [poly], 255)
        elif cloth_type == "lower":
            poly = np.array(
                [
                    [int(w * 0.25), lower_start_y],
                    [int(w * 0.75), lower_start_y],
                    [int(w * 0.78), ankle_y],
                    [int(w * 0.22), ankle_y],
                ],
                dtype=np.int32,
            )
            cv2.fillPoly(zone, [poly], 255)
        else:  # overall / dress / ao dai
            poly = np.array(
                [
                    [sh_x0, shoulder_y],
                    [sh_x1, shoulder_y],
                    [min(w - 1, sh_x1 + int(w * 0.02)), ankle_y],
                    [max(0, sh_x0 - int(w * 0.02)), ankle_y],
                ],
                dtype=np.int32,
            )
            cv2.fillPoly(zone, [poly], 255)

        # Refine with foreground silhouette when foreground covers a reasonable portion of the zone
        fg = self._estimate_foreground_mask(rgb)
        fg_in_zone = cv2.bitwise_and(zone, fg)
        zone_area = max(1, int(np.count_nonzero(zone)))
        fg_area = int(np.count_nonzero(fg_in_zone))
        if 0.20 * zone_area <= fg_area <= 0.98 * zone_area:
            # Blend foreground with core inner torso so uniform-color shirts / bare chests never get dropped
            core = np.zeros((h, w), dtype=np.uint8)
            if cloth_type in ("upper", "outerwear"):
                cv2.rectangle(core, (int(w * 0.30), shoulder_y), (int(w * 0.70), waist_y), 255, -1)
            elif cloth_type == "lower":
                cv2.rectangle(core, (int(w * 0.32), lower_start_y), (int(w * 0.68), ankle_y), 255, -1)
            else:
                cv2.rectangle(core, (int(w * 0.30), shoulder_y), (int(w * 0.70), ankle_y), 255, -1)
            return cv2.bitwise_or(fg_in_zone, core)

        return zone

    @staticmethod
    def _detect_short_bottom_garment(garment_image: Image.Image | np.ndarray) -> bool:
        """Fallback aspect check (`bbox_h / bbox_w < 1.14`) on isolated lower garment image."""
        if isinstance(garment_image, Image.Image):
            has_a = "A" in garment_image.getbands()
            arr = np.asarray(garment_image.convert("RGBA" if has_a else "RGB"), dtype=np.uint8)
        else:
            arr = np.asarray(garment_image, dtype=np.uint8)
        if arr.ndim < 2 or arr.shape[0] < 16 or arr.shape[1] < 16:
            return False
        if arr.ndim == 3 and arr.shape[2] == 4 and float(np.mean(arr[:, :, 3] < 20)) >= 0.05:
            fg = arr[:, :, 3] >= 24
        else:
            rgb_g = arr[:, :, :3] if arr.ndim == 3 else np.repeat(arr[:, :, None], 3, axis=2)
            b = max(2, min(rgb_g.shape[0], rgb_g.shape[1]) // 24)
            corners = np.concatenate(
                (
                    rgb_g[:b, :b].reshape(-1, 3),
                    rgb_g[:b, -b:].reshape(-1, 3),
                    rgb_g[-b:, :b].reshape(-1, 3),
                    rgb_g[-b:, -b:].reshape(-1, 3),
                ),
                axis=0,
            ).astype(np.float32)
            bg_med = np.median(corners, axis=0)
            fg = np.max(np.abs(rgb_g.astype(np.float32) - bg_med[None, None, :]), axis=2) > 14.0
        ys, xs = np.where(fg)
        if len(ys) < 64:
            return False
        bh = int(ys.max()) - int(ys.min()) + 1
        bw = max(1, int(xs.max()) - int(xs.min()) + 1)
        return (float(bh) / float(bw)) < 1.14

    def generate(
        self,
        person_image: Image.Image | np.ndarray,
        cloth_type: str = "upper",
        *,
        category: str | None = None,
        dilation_px: int | None = None,
        garment_image: Image.Image | np.ndarray | None = None,
        pose_landmarks: list[dict[str, Any]] | dict[str, Any] | None = None,
        preserve_inner_top: bool = False,
        vision_hints: dict[str, Any] | None = None,
        bare_skin_torso_detected: bool = False,
        severe_backlit_detected: bool = False,
        sleeve_style_hint: str | None = None,
        is_short_bottom: bool | None = None,
        max_lower_y: int | float | None = None,
    ) -> MaskGenerationResult:
        """
        Generate an agnostic inpainting mask (`binary_mask`, `soft_mask`, `face_protect_mask`)
        with sleeve-aware arm masking, chin-cut collar erasure, bare-torso Anatomical Torso Polygon
        Hull, Vision preflight hints (`bareSkinTorsoDetected`, `severeBacklitDetected` LAB L-CLAHE,
        `sleeveStyleHint`), multi-layer `outerwear` center V-lapel preservation (`preserve_inner_top=True`),
        Foreground Hand Guard (`15..22` strictly inside chest), constrained shoulder closing
        (`<= 5px` upward cap), organic wrist/hand protection, and A-line skirt expansion for
        `overall` dresses.
        """
        ct = normalize_cloth_type(category if category is not None else cloth_type)
        if isinstance(person_image, Image.Image):
            rgb = np.asarray(person_image.convert("RGB"), dtype=np.uint8)
        else:
            arr = np.asarray(person_image)
            if arr.ndim == 2:
                rgb = cv2.cvtColor(arr.astype(np.uint8), cv2.COLOR_GRAY2RGB)
            elif arr.shape[2] == 4:
                rgb = arr[:, :, :3].astype(np.uint8)
            else:
                rgb = arr.astype(np.uint8)

        h, w = rgb.shape[:2]
        dilate = self.dilation_px if dilation_px is None else max(0, int(dilation_px))

        hint_bare, hint_backlit, hint_sleeve = normalize_vision_hints(vision_hints)
        hint_short_bottom, hint_max_lower_y = _extract_short_bottom_hints(
            vision_hints,
            is_short_bottom=is_short_bottom,
            max_lower_y=max_lower_y,
        )
        eff_bare_skin = bool(hint_bare or bare_skin_torso_detected)
        eff_backlit = bool(hint_backlit or severe_backlit_detected)
        eff_sleeve_hint = normalize_sleeve_style_hint(sleeve_style_hint) or hint_sleeve
        eff_short_bottom = False
        if ct == "lower":
            if hint_short_bottom is not None:
                eff_short_bottom = hint_short_bottom
            elif hint_max_lower_y is not None:
                eff_short_bottom = True
            elif eff_sleeve_hint is not None:
                eff_short_bottom = eff_sleeve_hint in ("short_sleeve", "sleeveless")
            elif garment_image is not None:
                eff_short_bottom = self._detect_short_bottom_garment(garment_image)

        # Apply gentle LAB L-channel CLAHE (clipLimit=2.2, tileGridSize=(8,8)) on a working copy
        # when severeBacklitDetected=True so dark/backlit silhouettes get crisp clothing boundaries
        # without mutating original portrait RGB pixels!
        parse_rgb = self.apply_backlit_clahe_rgb(rgb) if eff_backlit else rgb

        if eff_sleeve_hint is not None:
            sleeve_style: SleeveStyle = eff_sleeve_hint
        elif garment_image is not None:
            sleeve_style = self._detect_garment_sleeve_style(garment_image)
        else:
            sleeve_style = "long_sleeve"
        pose_pts = self._parse_pose_landmarks_px(pose_landmarks, w, h)

        (
            skin_face_protect,
            head_bottom_y,
            skin_head_only,
            detected_face_h_px,
        ) = self._detect_skin_and_face_protect_mask(
            parse_rgb,
            bare_skin_torso_hint=(eff_bare_skin and ct in ("upper", "outerwear", "overall")),
        )

        self._tls.last_base_cloth_ratio = 0.0
        self._tls.last_bare_torso = eff_bare_skin and ct in ("upper", "outerwear", "overall")
        self._tls.last_base_cloth_mask = None
        self._tls.last_seg_pred = None
        self._tls.last_seg_num_classes = 0
        self._tls.last_clahe_applied = eff_backlit

        backend: MaskBackend = "opencv_anatomical_skin_guard"
        # Forward optional kwargs cleanly while staying compatible with 2-arg test stubs
        seg_kwargs: dict[str, Any] = {}
        try:
            sig_params = inspect.signature(self._run_segformer_onnx).parameters
            if "sleeve_style" in sig_params:
                seg_kwargs["sleeve_style"] = sleeve_style
            if "pose_landmarks" in sig_params:
                seg_kwargs["pose_landmarks"] = pose_landmarks
            if "dilation_px" in sig_params:
                seg_kwargs["dilation_px"] = dilate
            if "bare_skin_torso_detected" in sig_params:
                seg_kwargs["bare_skin_torso_detected"] = eff_bare_skin
        except (TypeError, ValueError):
            seg_kwargs = {}

        seg_out = self._run_segformer_onnx(parse_rgb, ct, **seg_kwargs)
        face_metric_mask = skin_head_only
        face_h_override = detected_face_h_px

        if seg_out is not None:
            raw_cloth_mask, seg_head_protect, seg_hand_protect, seg_face_only = seg_out
            if int(np.count_nonzero(seg_head_protect)) >= 64:
                head_protect = seg_head_protect
            else:
                head_protect = cv2.bitwise_or(skin_head_only, seg_head_protect)
            face_protect = cv2.bitwise_or(head_protect, seg_hand_protect)
            face_metric_mask = (
                seg_face_only if int(np.count_nonzero(seg_face_only)) >= 32 else head_protect
            )
            face_h_override = None
            backend = "segformer_onnx"
        else:
            raw_cloth_mask = self._build_opencv_anatomical_mask(
                parse_rgb,
                ct,
                head_bottom_y,
                pose_landmarks=pose_landmarks,
                bare_skin_torso_detected=eff_bare_skin,
                sleeve_style=sleeve_style,
                head_only_mask=skin_head_only,
            )
            face_protect = skin_face_protect
            if eff_bare_skin and ct in ("upper", "outerwear", "overall") and sleeve_style == "sleeveless":
                # Keep only head + lower wrist/hand protection so sleeveless torso hull stays clean
                outer_hands_low = np.zeros_like(skin_face_protect)
                outer_hands_low[int(h * 0.56) :, :] = cv2.bitwise_and(
                    skin_face_protect[int(h * 0.56) :, :],
                    cv2.bitwise_not(skin_head_only[int(h * 0.56) :, :]),
                )
                face_protect = cv2.bitwise_or(skin_head_only, outer_hands_low)
            elif eff_bare_skin and ct in ("upper", "outerwear", "overall"):
                outer_hands_low = np.zeros_like(skin_face_protect)
                wrist_cut_cv = int(h * (0.50 if sleeve_style == "short_sleeve" else 0.62))
                outer_hands_low[wrist_cut_cv:, :] = cv2.bitwise_and(
                    skin_face_protect[wrist_cut_cv:, :],
                    cv2.bitwise_not(skin_head_only[wrist_cut_cv:, :]),
                )
                face_protect = cv2.bitwise_or(skin_head_only, outer_hands_low)
            # If landmark shoulders exist in OpenCV mode, hard-cap head protection above collarbones too
            sh_ys_cv = [pose_pts[i][1] for i in (11, 12) if i in pose_pts and pose_pts[i][2] >= 0.30]
            if sh_ys_cv and ct in ("upper", "outerwear", "overall"):
                sh_cap_cv = max(16, int(round(min(sh_ys_cv))) - max(8, int(round(0.022 * float(h)))))
                head_cap = skin_head_only.copy()
                head_cap[sh_cap_cv + 1 :, :] = 0
                outer_hands_only = cv2.bitwise_and(face_protect, cv2.bitwise_not(skin_head_only))
                face_protect = cv2.bitwise_or(head_cap, outer_hands_only)

        pose_too_close, pose_warning = self._evaluate_closeup_pose_guard(
            face_metric_mask=face_metric_mask,
            raw_cloth_mask=raw_cloth_mask,
            cloth_type=ct,
            frame_hw=(h, w),
            detected_face_height_px=face_h_override,
        )

        # Foreground Hand Guard: protect wrist/fingers (15..22) ONLY when strictly inside chest polygon
        fg_hand_guard = np.zeros((h, w), dtype=np.uint8)
        if ct in ("upper", "outerwear", "overall") and pose_pts:
            fg_hand_guard = self._build_foreground_hand_guard(
                frame_hw=(h, w),
                pose_pts=pose_pts,
                torso_mask=raw_cloth_mask,
            )
            if int(np.count_nonzero(fg_hand_guard)) > 0:
                face_protect = cv2.bitwise_or(face_protect, fg_hand_guard)

        # Dilate garment mask by dilation_px (default 16px) so old clothes/collars are completely replaced
        if dilate > 0:
            k_size = dilate * 2 + 1
            dilate_kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k_size, k_size))
            dilated_cloth = cv2.dilate(raw_cloth_mask, dilate_kernel, iterations=1)
        else:
            dilated_cloth = raw_cloth_mask.copy()

        # Short-Pants Knee Mask Cap (`is_short_bottom`): restrict `lower` inpaint strictly above the knee!
        knee_cap_y: int | None = None
        if ct == "lower" and (eff_short_bottom or hint_max_lower_y is not None):
            if hint_max_lower_y is not None:
                knee_cap_y = (
                    int(round(hint_max_lower_y * float(h)))
                    if 0.0 < hint_max_lower_y <= 1.0
                    else int(round(hint_max_lower_y))
                )
            else:
                l_ys, l_xs = np.where(raw_cloth_mask > 0)
                y_waist_s = int(np.percentile(l_ys, 4)) if len(l_ys) >= 32 else int(h * 0.40)
                y_ankle_s = int(h * 0.82)
                last_pred = getattr(self._tls, "last_seg_pred", None)
                last_ncls = int(getattr(self._tls, "last_seg_num_classes", 0))
                if isinstance(last_pred, np.ndarray) and last_ncls >= 18:
                    sh_ys_s = np.where(np.isin(last_pred, (9, 10)))[0]
                    if len(sh_ys_s) >= 24:
                        y_ankle_s = int(np.percentile(sh_ys_s, 6))
                leg_span_s = max(40, y_ankle_s - y_waist_s)
                knee_cap_y = min(int(round(0.60 * float(h))), y_waist_s + int(round(0.49 * float(leg_span_s))))

            knee_cap_y = int(np.clip(knee_cap_y, int(h * 0.46), int(h * 0.65)))
            # Straight vertical outer thigh corridor strictly inside inner hand edges:
            # eliminates C-shaped wrist indents AND rabbit-ear lateral bulges below fingertips!
            u_ys, u_xs = np.where(raw_cloth_mask[: knee_cap_y + 1, :] > 0)
            if len(u_xs) >= 24:
                hip_x0 = max(0, int(np.percentile(u_xs, 2)) - 2)
                hip_x1 = min(w - 1, int(np.percentile(u_xs, 98)) + 2)
                hand_probe = face_protect[int(0.42 * h) : int(0.57 * h), :]
                l_hxs = np.where(hand_probe[:, : int(0.45 * w)] > 0)[1]
                r_hxs = np.where(hand_probe[:, int(0.55 * w) :] > 0)[1] + int(0.55 * w)
                x_left_cap = max(hip_x0, int(l_hxs.max()) + 2) if len(l_hxs) >= 16 else hip_x0
                x_right_cap = min(hip_x1, int(r_hxs.min()) - 2) if len(r_hxs) >= 16 else hip_x1
                if x_right_cap > x_left_cap + 24:
                    sy0 = int(u_ys.min())
                    shorts_box = np.zeros((h, w), dtype=np.uint8)
                    cv2.rectangle(shorts_box, (x_left_cap, sy0), (x_right_cap, knee_cap_y), 255, -1)
                    dilated_cloth = cv2.bitwise_or(dilated_cloth, shorts_box)
                    # Carve >=3-latent-cell wide inverted-V/trapezoid crotch split (`~24px` wide at 576x768)
                    # so 8x nearest latent downsampling ALWAYS preserves two separated shorts legs (`Pants 6`)!
                    crotch_cx = (x_left_cap + x_right_cap) // 2
                    split_h = max(24, int(round(0.24 * float(max(24, knee_cap_y - sy0)))))
                    split_hw = max(12, int(round(0.085 * float(x_right_cap - x_left_cap))))
                    top_hw = max(5, split_hw // 2)
                    apex_y = max(sy0 + 16, knee_cap_y - split_h)
                    crotch_poly = np.array(
                        [
                            [crotch_cx - top_hw, apex_y],
                            [crotch_cx + top_hw, apex_y],
                            [crotch_cx + split_hw, knee_cap_y + 1],
                            [crotch_cx - split_hw, knee_cap_y + 1],
                        ],
                        dtype=np.int32,
                    )
                    cv2.fillPoly(dilated_cloth, [crotch_poly], 0)
                    dilated_cloth[:, :x_left_cap] = 0
                    dilated_cloth[:, x_right_cap + 1 :] = 0
            dilated_cloth[knee_cap_y + 1 :, :] = 0
        elif ct == "lower":
            # Full-length trousers: also absorb any bare-leg pixels (`ATR 12, 13`) above ankles so
            # knee skin holes or prior shorts legs are 100% covered by long pants!
            last_pred_l = getattr(self._tls, "last_seg_pred", None)
            last_ncls_l = int(getattr(self._tls, "last_seg_num_classes", 0))
            if isinstance(last_pred_l, np.ndarray) and last_ncls_l >= 18:
                bare_l = np.isin(last_pred_l, (12, 13)).astype(np.uint8) * 255
                if int(np.count_nonzero(bare_l)) > 0:
                    bare_dil = cv2.dilate(bare_l, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (15, 15)), iterations=1)
                    dilated_cloth = cv2.bitwise_or(dilated_cloth, bare_dil)

        # Multi-layer `outerwear` mode: preserve feathered center V-lapel / sternum strip of Step 1's
        # inner top when `preserve_inner_top=True` and wearer has a real inner top (`> 6%`, NOT bare torso)
        inner_v_strip = np.zeros((h, w), dtype=np.uint8)
        if ct == "outerwear" and preserve_inner_top:
            is_bare_torso = bool(getattr(self._tls, "last_bare_torso", False))
            seg_base_mask = getattr(self._tls, "last_base_cloth_mask", None)
            inner_candidate = (
                seg_base_mask
                if isinstance(seg_base_mask, np.ndarray)
                else None
            )
            if (
                not is_bare_torso
                and inner_candidate is not None
                and float(np.count_nonzero(inner_candidate)) / float(max(1, h * w)) > 0.06
            ):
                inner_v_strip = self._build_outerwear_inner_top_v_strip(
                    frame_hw=(h, w),
                    inner_top_mask=inner_candidate,
                    pose_pts=pose_pts,
                    garment_image=garment_image,
                )

        # Strictly subtract protected face/hands AFTER dilation using a tight 3x3 ellipse
        # on SegFormer masks so collars are cleanly erased while preserving full face/eyes/hair/hands!
        safety_k = 3 if backend == "segformer_onnx" else 5
        protect_safety = cv2.dilate(
            face_protect,
            cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (safety_k, safety_k)),
            iterations=1,
        )
        binary_mask = cv2.bitwise_and(dilated_cloth, cv2.bitwise_not(protect_safety))
        if int(np.count_nonzero(inner_v_strip)) > 0:
            binary_mask = cv2.bitwise_and(binary_mask, cv2.bitwise_not(inner_v_strip))
        binary_mask = np.where(binary_mask > 127, 255, 0).astype(np.uint8)

        # Build crisp soft feathered alpha mask (sigma=2.5 -> zero wide muddy halo!)
        feather = cv2.GaussianBlur(
            binary_mask.astype(np.float32) / 255.0,
            (0, 0),
            sigmaX=2.5,
            sigmaY=2.5,
        )
        # Apply wider sartorial V-lapel feathering along preserved inner-top center strip
        v_core: np.ndarray | None = None
        if int(np.count_nonzero(inner_v_strip)) > 0:
            v_core = cv2.erode(
                inner_v_strip,
                cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7)),
                iterations=1,
            )
            v_soft = cv2.GaussianBlur(
                (inner_v_strip == 0).astype(np.float32),
                (0, 0),
                sigmaX=4.5,
                sigmaY=4.5,
            )
            feather = np.minimum(feather, v_soft)

        # Edge-aware joint RGB bilateral refinement on narrow transition band (0.02 < feather < 0.98)
        feather = self._refine_edge_aware_soft_alpha(parse_rgb, feather)

        # Re-enforce strict hard-zero locks AFTER edge-aware refinement
        if v_core is not None:
            feather[v_core > 0] = 0.0
        if knee_cap_y is not None:
            binary_mask[knee_cap_y + 1 :, :] = 0
            taper_y0 = max(0, knee_cap_y - 6)
            taper_y1 = min(h, knee_cap_y + 6)
            if taper_y1 > taper_y0:
                taper = np.linspace(1.0, 0.0, taper_y1 - taper_y0, dtype=np.float32)[:, None]
                feather[taper_y0:taper_y1, :] = np.minimum(feather[taper_y0:taper_y1, :], taper)
            feather[taper_y1:, :] = 0.0

        # Feather foreground hand guard rim smoothly while locking palm/finger core to 0.0
        if int(np.count_nonzero(fg_hand_guard)) > 0:
            hand_core = cv2.erode(
                fg_hand_guard,
                cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5)),
                iterations=1,
            )
            other_protect = cv2.bitwise_and(face_protect, cv2.bitwise_not(fg_hand_guard))
            feather[other_protect > 0] = 0.0
            feather[hand_core > 0] = 0.0
        else:
            # Hard-zero inside core face/hand/exposed-arm protection mask so facial details & hands stay 100% original
            feather[face_protect > 0] = 0.0

        soft_mask = np.clip(feather, 0.0, 1.0).astype(np.float32)

        masked_ratio = float(np.count_nonzero(binary_mask)) / float(max(1, h * w))
        face_protected_pixels = int(np.count_nonzero(face_protect))

        return MaskGenerationResult(
            binary_mask=binary_mask,
            soft_mask=soft_mask,
            face_protect_mask=face_protect,
            mask_pil=Image.fromarray(binary_mask, mode="L"),
            backend=backend,
            cloth_type=ct,
            masked_ratio=round(masked_ratio, 4),
            face_protected_pixels=face_protected_pixels,
            pose_too_close=pose_too_close,
            pose_warning=pose_warning,
            sleeve_style=sleeve_style,
            parse_map=(
                self._tls.last_seg_pred
                if int(getattr(self._tls, "last_seg_num_classes", 0)) >= 18
                else None
            ),
        )
