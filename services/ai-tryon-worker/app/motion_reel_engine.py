from __future__ import annotations

import base64
import importlib.util
import io
import logging
import math
import os
import sys
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

import cv2
import numpy as np
from PIL import Image, ImageOps

from .catvton_engine import LocalVtonWorkerError
from .mask_generator import ClothType, OfflineAgnosticMaskGenerator, normalize_cloth_type

logger = logging.getLogger("atelier.ai_tryon_worker.motion_reel")

MotionPreset = Literal["editorial_sway", "runway_zoom", "gentle_breeze", "depth_orbit"]
DepthBackend = Literal["depth_anything_v2_onnx", "segformer_silhouette_2_5d"]

VALID_MOTION_PRESETS: tuple[MotionPreset, ...] = (
    "editorial_sway",
    "runway_zoom",
    "gentle_breeze",
    "depth_orbit",
)

MAX_MOTION_IMAGE_BYTES = 10 * 1024 * 1024
MIN_MOTION_FPS = 10
MAX_MOTION_FPS = 30
MIN_MOTION_DURATION_SEC = 1.5
MAX_MOTION_DURATION_SEC = 5.0
MIN_MOTION_FRAMES = 16
MAX_MOTION_FRAMES = 96

_IMAGENET_MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32)
_IMAGENET_STD = np.array([0.229, 0.224, 0.225], dtype=np.float32)

# ATR-18 semantic class groupings:
# 0: BG, 1: Hat, 2: Hair, 3: Sunglasses, 4: Upper, 5: Skirt, 6: Pants, 7: Dress, 8: Belt,
# 9/10: Shoes, 11: Face, 12/13: Legs, 14/15: Left/Right-arm, 16: Bag, 17: Scarf
_ATR_HEAD_LOCK_CLASSES: tuple[int, ...] = (1, 2, 3, 11)
_ATR_HAND_ARM_LOCK_CLASSES: tuple[int, ...] = (14, 15)
_ATR_GARMENT_CLASSES: dict[ClothType, tuple[int, ...]] = {
    "upper": (4, 7, 17),
    "outerwear": (4, 7, 17),
    "lower": (5, 6, 8),
    "overall": (4, 5, 6, 7, 8, 17),
}
_ATR_ANY_GARMENT_CLASSES: tuple[int, ...] = (4, 5, 6, 7, 8, 17)

# TryVibe-8 semantic class groupings:
# 0: BG, 1: FACE, 2: ARMS, 3: UPPER, 4: LOWER, 5: OVERALL, 6: OUTERWEAR, 7: AO_DAI
_TV8_LOCK_CLASSES: tuple[int, ...] = (1, 2)
_TV8_GARMENT_CLASSES: dict[ClothType, tuple[int, ...]] = {
    "upper": (3, 6, 7),
    "outerwear": (6, 3, 7),
    "lower": (4,),
    "overall": (3, 4, 5, 6, 7),
}
_TV8_ANY_GARMENT_CLASSES: tuple[int, ...] = (3, 4, 5, 6, 7)


class MotionReelValidationError(LocalVtonWorkerError):
    """Raised with HTTP 400 on malformed still image, invalid magic bytes, or unsupported options."""

    def __init__(
        self,
        message: str,
        *,
        code: str = "INVALID_MOTION_REQUEST",
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(
            code=code,
            message=message,
            status_code=400,
            details=details,
        )


@dataclass(frozen=True)
class MotionReelOutput:
    webp_bytes: bytes
    width: int
    height: int
    frame_count: int
    fps: int
    duration_seconds: float
    preset: MotionPreset
    depth_backend: DepthBackend
    latency_ms: int
    cloth_type: ClothType
    zero_pii_ram_only: bool = True

    def to_response_dict(self) -> dict[str, Any]:
        b64_payload = base64.b64encode(self.webp_bytes).decode("ascii")
        return {
            "ok": True,
            "motionDataUrl": f"data:image/webp;base64,{b64_payload}",
            "contentType": "image/webp",
            "format": "webp",
            "width": int(self.width),
            "height": int(self.height),
            "frameCount": int(self.frame_count),
            "fps": int(self.fps),
            "durationSeconds": float(self.duration_seconds),
            "preset": self.preset,
            "depthBackend": self.depth_backend,
            "latencyMs": int(self.latency_ms),
            "zeroPiiRamOnly": bool(self.zero_pii_ram_only),
        }


@dataclass(frozen=True)
class DepthMapOutput:
    depth_map_png_bytes: bytes
    cloth_mask_png_bytes: bytes
    person_mask_png_bytes: bytes
    width: int
    height: int
    depth_backend: DepthBackend
    latency_ms: int
    zero_pii_ram_only: bool = True

    def to_response_dict(self) -> dict[str, Any]:
        depth_b64 = base64.b64encode(self.depth_map_png_bytes).decode("ascii")
        cloth_b64 = base64.b64encode(self.cloth_mask_png_bytes).decode("ascii")
        person_b64 = base64.b64encode(self.person_mask_png_bytes).decode("ascii")
        return {
            "ok": True,
            "depthMapDataUrl": f"data:image/png;base64,{depth_b64}",
            "clothMaskDataUrl": f"data:image/png;base64,{cloth_b64}",
            "personMaskDataUrl": f"data:image/png;base64,{person_b64}",
            "width": int(self.width),
            "height": int(self.height),
            "depthBackend": self.depth_backend,
            "latencyMs": int(self.latency_ms),
            "zeroPiiRamOnly": bool(self.zero_pii_ram_only),
        }


def _encode_grayscale_png_ram(arr_u8: np.ndarray) -> bytes:
    """Encode 2D uint8 grayscale array into an EXIF-free PNG strictly in RAM."""
    clean = Image.new("L", (int(arr_u8.shape[1]), int(arr_u8.shape[0])))
    clean.frombytes(np.ascontiguousarray(arr_u8, dtype=np.uint8).tobytes())
    buf = io.BytesIO()
    clean.save(buf, format="PNG", optimize=False)
    return buf.getvalue()


def _resolve_depth_ort_providers(ort_mod: Any) -> list[str]:
    """Prefer CoreMLExecutionProvider on macOS Apple Silicon with automatic CPU fallback."""
    if sys.platform == "darwin":
        try:
            avail = list(ort_mod.get_available_providers())
            if "CoreMLExecutionProvider" in avail:
                return ["CoreMLExecutionProvider", "CPUExecutionProvider"]
        except Exception:
            pass
    return ["CPUExecutionProvider"]


def normalize_motion_preset(raw: Any) -> MotionPreset:
    """Normalize motion reel preset into `'editorial_sway' | 'runway_zoom' | 'gentle_breeze' | 'depth_orbit'`."""
    if raw is None:
        return "editorial_sway"
    if not isinstance(raw, str):
        raise MotionReelValidationError(
            "Motion preset must be a string ('editorial_sway' | 'runway_zoom' | 'gentle_breeze' | 'depth_orbit').",
            code="INVALID_MOTION_PRESET",
            details={"field": "preset"},
        )
    cleaned = raw.strip().lower().replace("-", "_").replace(" ", "_")
    if not cleaned:
        return "editorial_sway"
    aliases: dict[str, MotionPreset] = {
        "editorial_sway": "editorial_sway",
        "editorialsway": "editorial_sway",
        "sway": "editorial_sway",
        "runway_zoom": "runway_zoom",
        "runwayzoom": "runway_zoom",
        "zoom": "runway_zoom",
        "gentle_breeze": "gentle_breeze",
        "gentlebreeze": "gentle_breeze",
        "breeze": "gentle_breeze",
        "depth_orbit": "depth_orbit",
        "depthorbit": "depth_orbit",
        "orbit": "depth_orbit",
        "3d_orbit": "depth_orbit",
        "orbit_3d": "depth_orbit",
    }
    resolved = aliases.get(cleaned)
    if resolved is None:
        raise MotionReelValidationError(
            f"Unsupported motion preset '{raw}'. Expected 'editorial_sway', 'runway_zoom', 'gentle_breeze', or 'depth_orbit'.",
            code="INVALID_MOTION_PRESET",
            details={"field": "preset", "value": raw},
        )
    return resolved


def validate_and_decode_still_image(
    raw_bytes: bytes,
    *,
    max_bytes: int = MAX_MOTION_IMAGE_BYTES,
    label: str = "imageBase64",
) -> Image.Image:
    """
    Strictly validate JPEG, PNG, or WebP magic bytes + 10 MB size cap + Pillow structural
    integrity strictly in RAM (0 disk I/O), apply EXIF orientation transpose, and return RGB PIL.
    """
    from app.image_guard import verify_image_header_and_magic

    verify_image_header_and_magic(
        raw_bytes,
        label=label,
        max_bytes=max_bytes,
        error_cls=MotionReelValidationError,
        size_error_code="INVALID_IMAGE_MAGIC_BYTES",
        verify_structure=True,
    )

    try:
        with Image.open(io.BytesIO(raw_bytes)) as src:
            transposed = ImageOps.exif_transpose(src)
            if transposed.mode in ("RGBA", "LA", "PA") or (
                transposed.mode == "P" and "transparency" in transposed.info
            ):
                rgba = transposed.convert("RGBA")
                canvas = Image.new("RGB", rgba.size, (246, 244, 240))
                canvas.paste(rgba, mask=rgba.split()[3])
                return canvas
            return transposed.convert("RGB").copy()
    except MotionReelValidationError:
        raise
    except Exception as exc:
        raise MotionReelValidationError(
            f"{label} failed Pillow image structure verification ({exc.__class__.__name__}).",
            code="INVALID_IMAGE_MAGIC_BYTES",
            details={"field": label},
        ) from exc


def _normalize_working_frame(
    rgb_img: Image.Image,
    *,
    max_width: int = 576,
    max_height: int = 768,
) -> np.ndarray:
    """
    Resize input still image preserving aspect ratio into even dimensions `<= max_width x max_height`
    (`576x768` for standard `768x1024` try-on stills) so 2.5D reel synthesis finishes in `< 2.5-4s` on CPU.
    """
    w, h = rgb_img.size
    scale = min(1.0, float(max_width) / float(max(1, w)), float(max_height) / float(max(1, h)))
    new_w = max(64, int(round(w * scale)) & ~1)
    new_h = max(64, int(round(h * scale)) & ~1)
    arr = np.asarray(rgb_img.convert("RGB"), dtype=np.uint8)
    if (w, h) == (new_w, new_h):
        return arr.copy()
    interp = cv2.INTER_AREA if scale < 1.0 else cv2.INTER_LINEAR
    return cv2.resize(arr, (new_w, new_h), interpolation=interp)


def _fast_guided_smooth_depth(
    depth_f: np.ndarray,
    guide_rgb_u8: np.ndarray,
    *,
    radius: int = 12,
    eps: float = 2e-3,
) -> np.ndarray:
    """Edge-preserving fast guided filter (He & Sun 2015) eliminating silhouette depth tearing seams."""
    h, w = depth_f.shape[:2]
    if h < 16 or w < 16:
        return np.clip(depth_f, 0.0, 1.0).astype(np.float32)

    guide_luma = (
        cv2.cvtColor(guide_rgb_u8, cv2.COLOR_RGB2GRAY).astype(np.float32) * np.float32(1.0 / 255.0)
    )
    sh, sw = max(16, h // 2), max(16, w // 2)
    g_s = cv2.resize(guide_luma, (sw, sh), interpolation=cv2.INTER_AREA)
    p_s = cv2.resize(depth_f.astype(np.float32, copy=False), (sw, sh), interpolation=cv2.INTER_AREA)

    r = max(2, int(radius) // 2)
    k = (2 * r + 1, 2 * r + 1)
    m_g = cv2.boxFilter(g_s, cv2.CV_32F, k)
    m_p = cv2.boxFilter(p_s, cv2.CV_32F, k)
    m_gg = cv2.boxFilter(g_s * g_s, cv2.CV_32F, k)
    m_gp = cv2.boxFilter(g_s * p_s, cv2.CV_32F, k)
    var_g = np.maximum(m_gg - m_g * m_g, np.float32(0.0))
    a_s = (m_gp - m_g * m_p) / (var_g + np.float32(eps))
    b_s = m_p - a_s * m_g
    ma = cv2.resize(cv2.boxFilter(a_s, cv2.CV_32F, k), (w, h), interpolation=cv2.INTER_LINEAR)
    mb = cv2.resize(cv2.boxFilter(b_s, cv2.CV_32F, k), (w, h), interpolation=cv2.INTER_LINEAR)
    return np.clip(ma * guide_luma + mb, 0.0, 1.0).astype(np.float32)


class MotionReelEngine:
    """
    100% Offline, `0₫`, Zero-PII RAM-only 2.5D Lookbook Motion Reel Engine.
    Shares the already-loaded `OfflineAgnosticMaskGenerator` (`segformer_b2_clothes.onnx`),
    uses 0 MB GPU VRAM (pure CPU OpenCV/NumPy/ONNX), and encodes seamless-loop Animated WebP
    strictly inside `io.BytesIO()` without touching disk.
    """

    def __init__(
        self,
        *,
        mask_generator: OfflineAgnosticMaskGenerator,
        depth_onnx_path: str | Path | None = None,
        default_fps: int = 18,
        default_duration_sec: float = 3.0,
    ) -> None:
        self.mask_generator = mask_generator
        self.depth_onnx_path = (
            Path(depth_onnx_path).resolve()
            if depth_onnx_path is not None and str(depth_onnx_path).strip()
            else None
        )
        self.default_fps = int(np.clip(default_fps, MIN_MOTION_FPS, MAX_MOTION_FPS))
        self.default_duration_sec = float(
            np.clip(default_duration_sec, MIN_MOTION_DURATION_SEC, MAX_MOTION_DURATION_SEC)
        )
        self._depth_lock = threading.Lock()
        self._depth_session: Any = None
        self._depth_input_name: str = ""
        self._depth_input_hw: tuple[int, int] = (518, 518)
        self._depth_input_dynamic: bool = False
        self._depth_input_dtype: Any = np.float32

    @property
    def depth_onnx_available(self) -> bool:
        return (
            self.depth_onnx_path is not None
            and self.depth_onnx_path.is_file()
            and importlib.util.find_spec("onnxruntime") is not None
        )

    @property
    def depth_backend_name(self) -> DepthBackend:
        return "depth_anything_v2_onnx" if self.depth_onnx_available else "segformer_silhouette_2_5d"

    def unload(self) -> bool:
        """Release optional Depth-Anything-V2 ONNX session from RAM."""
        with self._depth_lock:
            was_loaded = self._depth_session is not None
            self._depth_session = None
            self._depth_input_name = ""
            self._depth_input_dynamic = False
            self._depth_input_dtype = np.float32
        return was_loaded

    def _ensure_depth_ort_session(self) -> Any | None:
        if not self.depth_onnx_available or self.depth_onnx_path is None:
            return None
        with self._depth_lock:
            if self._depth_session is not None:
                return self._depth_session
            try:
                import onnxruntime as ort  # type: ignore[import-not-found]

                opts = ort.SessionOptions()
                opts.intra_op_num_threads = min(6, max(2, os.cpu_count() or 4))
                opts.inter_op_num_threads = 1
                opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
                providers = _resolve_depth_ort_providers(ort)
                try:
                    session = ort.InferenceSession(
                        str(self.depth_onnx_path),
                        sess_options=opts,
                        providers=providers,
                    )
                except Exception as coreml_exc:
                    if "CoreMLExecutionProvider" in providers:
                        logger.warning(
                            "CoreML Depth-Anything-V2 session init failed (%s); falling back to CPUExecutionProvider.",
                            coreml_exc,
                        )
                        session = ort.InferenceSession(
                            str(self.depth_onnx_path),
                            sess_options=opts,
                            providers=["CPUExecutionProvider"],
                        )
                    else:
                        raise
                inputs = session.get_inputs()
                if not inputs:
                    return None
                inp = inputs[0]
                self._depth_input_name = str(inp.name)
                self._depth_input_dtype = (
                    np.float16 if "float16" in str(getattr(inp, "type", "")).lower() else np.float32
                )
                shape = inp.shape
                if isinstance(shape, (list, tuple)) and len(shape) == 4:
                    h_fixed = isinstance(shape[2], int) and shape[2] > 0
                    w_fixed = isinstance(shape[3], int) and shape[3] > 0
                    self._depth_input_dynamic = not (h_fixed and w_fixed)
                    h_dim = int(shape[2]) if h_fixed else 518
                    w_dim = int(shape[3]) if w_fixed else 518
                    self._depth_input_hw = (h_dim, w_dim)
                else:
                    self._depth_input_dynamic = False
                self._depth_session = session
                logger.info(
                    "Loaded offline Depth-Anything-V2 ONNX from %s (input=%s, dynamic=%s, dtype=%s).",
                    self.depth_onnx_path,
                    self._depth_input_hw,
                    self._depth_input_dynamic,
                    np.dtype(self._depth_input_dtype).name,
                )
                return self._depth_session
            except Exception as exc:
                logger.warning(
                    "Depth-Anything-V2 ONNX load failed (%s); falling back to SegFormer 2.5D studio depth.",
                    exc,
                )
                return None

    def extract_motion_masks(
        self,
        rgb_u8: np.ndarray,
        cloth_type: ClothType,
    ) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
        """
        Extract `(person_silhouette_u8, garment_mask_u8, face_hair_hand_lock_u8, garment_sway_weight_f32)`
        reusing `OfflineAgnosticMaskGenerator` (`segformer_b2_clothes.onnx` when installed, or
        OpenCV anatomical + skin/face guard fallback).
        Strictly guarantees `garment_sway_weight_f32 == 0.0` on Face, Hair, Sunglasses, Hat, and Hands!
        """
        h, w = rgb_u8.shape[:2]
        target_hw = (192, 224) if w > int(h * 1.05) else (224, 192)
        logits_out = self.mask_generator.predict_clothes_logits(rgb_u8, target_hw=target_hw)

        if logits_out is not None:
            _, pred_small, num_classes = logits_out
            pred = cv2.resize(pred_small, (w, h), interpolation=cv2.INTER_NEAREST)

            if num_classes > 10:
                person_sil = (pred != 0).astype(np.uint8) * 255
                head_lock = np.isin(pred, _ATR_HEAD_LOCK_CLASSES).astype(np.uint8) * 255
                hand_arm_lock = np.isin(pred, _ATR_HAND_ARM_LOCK_CLASSES).astype(np.uint8) * 255
                face_hair_hand_lock = cv2.bitwise_or(head_lock, hand_arm_lock)

                g_classes = _ATR_GARMENT_CLASSES.get(cloth_type, _ATR_GARMENT_CLASSES["upper"])
                garment_raw = np.isin(pred, g_classes).astype(np.uint8) * 255
                if int(np.count_nonzero(garment_raw)) < max(64, int(h * w * 0.015)):
                    garment_raw = np.isin(pred, _ATR_ANY_GARMENT_CLASSES).astype(np.uint8) * 255
            else:
                person_sil = (pred != 0).astype(np.uint8) * 255
                face_hair_hand_lock = np.isin(pred, _TV8_LOCK_CLASSES).astype(np.uint8) * 255
                g_classes = _TV8_GARMENT_CLASSES.get(cloth_type, _TV8_GARMENT_CLASSES["upper"])
                garment_raw = np.isin(pred, g_classes).astype(np.uint8) * 255
                if int(np.count_nonzero(garment_raw)) < max(64, int(h * w * 0.015)):
                    garment_raw = np.isin(pred, _TV8_ANY_GARMENT_CLASSES).astype(np.uint8) * 255
        else:
            # Pure CPU OpenCV anatomical + skin/face protection fallback (zero ONNX weights required)
            protect_u8, head_bot_y, head_only_u8, _ = (
                self.mask_generator._detect_skin_and_face_protect_mask(rgb_u8)
            )
            fg_u8 = self.mask_generator._estimate_foreground_mask(rgb_u8)
            anat_cloth = self.mask_generator._build_opencv_anatomical_mask(
                rgb_u8,
                cloth_type,
                head_bot_y,
                head_only_mask=head_only_u8,
            )
            face_hair_hand_lock = cv2.bitwise_or(protect_u8, head_only_u8)
            person_sil = cv2.bitwise_or(fg_u8, cv2.bitwise_or(face_hair_hand_lock, anat_cloth))
            garment_raw = cv2.bitwise_and(anat_cloth, cv2.bitwise_not(face_hair_hand_lock))

        # Safety buffer around face/hair/hands so cloth ripple NEVER leaks into facial contours or fingers
        lock_k = max(5, int(round(min(h, w) * 0.014)) | 1)
        lock_dilated = cv2.dilate(
            face_hair_hand_lock,
            cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (lock_k, lock_k)),
            iterations=1,
        )

        # Clean & smooth garment mask strictly excluding locked face/hair/hands
        garment_clean = cv2.bitwise_and(garment_raw, cv2.bitwise_not(lock_dilated))
        close_k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7))
        garment_clean = cv2.morphologyEx(garment_clean, cv2.MORPH_CLOSE, close_k)
        garment_clean = cv2.bitwise_and(garment_clean, cv2.bitwise_not(lock_dilated))

        # Smooth feathered garment sway weight anchored near shoulders/collar (= 0) and fluid toward hem
        garment_soft = cv2.GaussianBlur(
            garment_clean.astype(np.float32) * np.float32(1.0 / 255.0),
            (0, 0),
            sigmaX=5.0,
            sigmaY=5.0,
        )
        lock_soft = cv2.GaussianBlur(
            lock_dilated.astype(np.float32) * np.float32(1.0 / 255.0),
            (0, 0),
            sigmaX=4.0,
            sigmaY=4.0,
        )
        lock_guard = np.clip(1.0 - lock_soft, 0.0, 1.0)
        lock_guard[lock_dilated > 0] = 0.0

        # Vertical drape envelope: anchored at collar/shoulder top (0.0), relaxed fluid drape toward hem (1.0)
        drape_envelope = np.ones((h, w), dtype=np.float32)
        g_ys = np.where(garment_clean > 0)[0]
        if len(g_ys) >= 32:
            y_top = float(g_ys.min())
            y_bot = float(g_ys.max())
            span = max(16.0, y_bot - y_top)
            yy = np.arange(h, dtype=np.float32)[:, None]
            v_norm = np.clip((yy - y_top) / span, 0.0, 1.0)
            # Collar/shoulder anchor (top 10% -> 0.0), smooth ramp to full fabric fluidity toward hem
            drape_envelope = np.broadcast_to(
                np.clip((v_norm - 0.08) / 0.38, 0.0, 1.0) * (0.65 + 0.35 * v_norm),
                (h, w),
            ).astype(np.float32)

        sway_weight = np.clip(garment_soft * drape_envelope * lock_guard, 0.0, 1.0).astype(np.float32)
        sway_weight[lock_dilated > 0] = 0.0
        sway_weight[face_hair_hand_lock > 0] = 0.0

        # Clean foreground silhouette for smooth 2.5D depth separation
        person_sil = cv2.morphologyEx(person_sil, cv2.MORPH_CLOSE, close_k)
        return person_sil, garment_clean, lock_dilated, sway_weight

    @staticmethod
    def _resolve_dynamic_depth_hw(
        src_h: int,
        src_w: int,
        *,
        max_side: int = 518,
        multiple_of: int = 14,
    ) -> tuple[int, int]:
        """
        Match HuggingFace `DPTImageProcessor` for Depth-Anything-V2 (`keep_aspect_ratio=True`,
        `ensure_multiple_of=14`, longest side capped at `max_side=518`), giving crisp aspect-true
        depth separation and faster CPU inference than squashing portraits to 518x518.
        """
        scale = float(max_side) / float(max(1, src_h, src_w))
        raw_h = max(float(multiple_of), float(src_h) * scale)
        raw_w = max(float(multiple_of), float(src_w) * scale)
        snap_h = max(multiple_of, int(round(raw_h / multiple_of)) * multiple_of)
        snap_w = max(multiple_of, int(round(raw_w / multiple_of)) * multiple_of)
        return min(max_side, snap_h), min(max_side, snap_w)

    def estimate_depth_map(
        self,
        rgb_u8: np.ndarray,
        person_silhouette_u8: np.ndarray,
        face_lock_u8: np.ndarray,
    ) -> tuple[np.ndarray, DepthBackend]:
        """
        Estimate normalized `[0.0, 1.0]` studio depth map (higher = closer to camera):
          - Priority 1: `Depth-Anything-V2-Small` ONNX (`depth_anything_v2_onnx`) on CPU if installed.
          - Priority 2: SegFormer 2.5D Studio Depth (`segformer_silhouette_2_5d`) with smooth
            cylindrical foreground curvature (`0.78..0.98`), floor-to-wall background gradient
            (`0.08..0.34`), and edge-preserving guided smoothing (zero tearing seams!).
        """
        h, w = rgb_u8.shape[:2]
        session = self._ensure_depth_ort_session()
        if session is not None:
            try:
                if self._depth_input_dynamic:
                    max_side = max(self._depth_input_hw)
                    in_h, in_w = self._resolve_dynamic_depth_hw(h, w, max_side=max_side, multiple_of=14)
                else:
                    in_h, in_w = self._depth_input_hw
                interp = cv2.INTER_AREA if (in_h < h or in_w < w) else cv2.INTER_CUBIC
                resized = cv2.resize(rgb_u8, (in_w, in_h), interpolation=interp)
                tensor = (resized.astype(np.float32) / 255.0 - _IMAGENET_MEAN) / _IMAGENET_STD
                tensor = np.transpose(tensor, (2, 0, 1))[None, :, :, :].astype(
                    self._depth_input_dtype, copy=False
                )
                raw = np.asarray(session.run(None, {self._depth_input_name: tensor})[0], dtype=np.float32)
                depth_2d = np.squeeze(raw)
                if depth_2d.ndim == 2 and depth_2d.size > 0 and bool(np.isfinite(depth_2d).all()):
                    p2, p98 = float(np.percentile(depth_2d, 2)), float(np.percentile(depth_2d, 98))
                    denom = max(1e-5, p98 - p2)
                    norm = np.clip((depth_2d - p2) / denom, 0.0, 1.0).astype(np.float32)
                    up = cv2.resize(norm, (w, h), interpolation=cv2.INTER_CUBIC)
                    smooth = _fast_guided_smooth_depth(up, rgb_u8, radius=10, eps=2e-3)
                    smooth = self._stabilize_head_plane_depth(smooth, face_lock_u8)
                    return smooth, "depth_anything_v2_onnx"
            except Exception as exc:
                logger.warning(
                    "Depth-Anything-V2 ONNX inference failed (%s); falling back to SegFormer 2.5D studio depth.",
                    exc,
                )

        # SegFormer 2.5D Studio Depth Map (0 MB VRAM, pure CPU OpenCV/NumPy)
        y_grad = np.linspace(0.0, 1.0, h, dtype=np.float32)[:, None]
        bg_depth = np.broadcast_to(0.08 + 0.26 * np.power(y_grad, 1.35), (h, w)).astype(np.float32)

        sil_bin = (person_silhouette_u8 > 127).astype(np.uint8)
        if int(np.count_nonzero(sil_bin)) >= max(64, int(h * w * 0.02)):
            dist = cv2.distanceTransform(sil_bin, cv2.DIST_L2, 5).astype(np.float32)
            d_scale = max(1.0, float(np.percentile(dist[sil_bin > 0], 95)))
            cyl = np.sqrt(np.clip(dist / d_scale, 0.0, 1.0))
            fg_depth = (0.78 + 0.20 * cyl).astype(np.float32)
        else:
            # Soft studio center portrait prior when foreground segmentation is minimal
            yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
            dx = (xx - w * 0.5) / max(1.0, w * 0.32)
            dy = (yy - h * 0.52) / max(1.0, h * 0.44)
            ell = np.exp(-0.5 * (dx * dx + dy * dy)).astype(np.float32)
            fg_depth = (0.78 + 0.20 * ell).astype(np.float32)
            sil_bin = (ell > 0.35).astype(np.uint8)

        # Soft silhouette feather + guided smoothing eliminates silhouette tearing seams cleanly
        sil_alpha = cv2.GaussianBlur(
            sil_bin.astype(np.float32),
            (0, 0),
            sigmaX=5.5,
            sigmaY=5.5,
        )
        raw_depth = bg_depth * (1.0 - sil_alpha) + fg_depth * sil_alpha
        smooth_depth = _fast_guided_smooth_depth(raw_depth, rgb_u8, radius=14, eps=2.5e-3)
        smooth_depth = self._stabilize_head_plane_depth(smooth_depth, face_lock_u8)
        return np.clip(smooth_depth, 0.0, 1.0).astype(np.float32), "segformer_silhouette_2_5d"

    @staticmethod
    def _stabilize_head_plane_depth(
        depth_map: np.ndarray,
        face_lock_u8: np.ndarray,
    ) -> np.ndarray:
        """
        Smoothly plateau depth inside the protected head/face region toward its median depth so
        2.5D parallax translates/scales the face rigidly with ZERO intra-face differential warp.
        """
        if int(np.count_nonzero(face_lock_u8)) < 32:
            return depth_map
        med_face_depth = float(np.median(depth_map[face_lock_u8 > 0]))
        head_blend = cv2.GaussianBlur(
            (face_lock_u8 > 0).astype(np.float32),
            (0, 0),
            sigmaX=6.0,
            sigmaY=6.0,
        )
        head_blend = np.clip(head_blend, 0.0, 1.0)
        return (depth_map * (1.0 - head_blend) + med_face_depth * head_blend).astype(np.float32)

    @staticmethod
    def synthesize_frames(
        rgb_u8: np.ndarray,
        depth_map: np.ndarray,
        garment_sway_weight: np.ndarray,
        garment_mask_u8: np.ndarray,
        *,
        preset: MotionPreset,
        frame_count: int,
    ) -> list[np.ndarray]:
        """
        Synthesize `frame_count` seamless-loop RGB frames (`theta = 2 * pi * i / N`) with:
          - Preset-tuned 2.5D parallax & micro-zoom (`<= 1.8%` horizontal pan, `>= 2.5%` crop
            margin on parallax presets, `BORDER_REFLECT_101` so ZERO black borders ever appear).
          - Delicate cloth travelling-wave micro-sway (`<= 2.2px` amplitude) strictly weighted by
            `garment_sway_weight` (guaranteed `0.0` on face, hair, sunglasses, hat, and hands).
        """
        h, w = rgb_u8.shape[:2]
        n = max(MIN_MOTION_FRAMES, min(MAX_MOTION_FRAMES, int(frame_count)))
        cx = (float(w) - 1.0) * 0.5
        cy = (float(h) - 1.0) * 0.5

        yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
        dx_from_c = xx - cx
        dy_from_c = yy - cy
        depth_centered = (depth_map - np.float32(0.5)).astype(np.float32)

        # Static spatial wave phase along garment drape
        g_ys = np.where(garment_mask_u8 > 0)[0]
        if len(g_ys) >= 32:
            gy0 = float(g_ys.min())
            gh = max(32.0, float(g_ys.max()) - gy0)
        else:
            gy0 = float(h) * 0.25
            gh = max(32.0, float(h) * 0.55)
        v_norm = np.clip((yy - np.float32(gy0)) / np.float32(gh), 0.0, 1.0)
        spatial_phase = (
            np.float32(2.0 * math.pi)
            * (np.float32(1.25) * v_norm + np.float32(0.35) * (xx / np.float32(max(1, w))))
        ).astype(np.float32)
        spatial_phase_2 = (spatial_phase * np.float32(0.70)).astype(np.float32)

        if preset == "editorial_sway":
            base_zoom = 1.032   # 3.2% inner margin (> 2.5%) guarantees zero edge exposure
            zoom_amp = 0.008
            parallax_x_px = min(float(w) * 0.016, 9.5)  # <= 1.8% horizontal shift
            parallax_y_px = min(float(h) * 0.004, 3.0)
            sway_amp_x = 1.85   # <= 2.2 px
            sway_amp_y = 0.65
        elif preset == "runway_zoom":
            base_zoom = 1.034   # >= 2.5% crop margin at trough, up to 1.066 at dolly peak
            zoom_amp = 0.032
            parallax_x_px = min(float(w) * 0.011, 6.5)
            parallax_y_px = min(float(h) * 0.0045, 3.4)
            sway_amp_x = 1.15
            sway_amp_y = 0.40
        elif preset == "depth_orbit":
            # Gentle 15-degree 3D parallax orbit with safe 4.8% crop margin (zero black edges)
            base_zoom = 1.048
            zoom_amp = 0.012
            parallax_x_px = min(float(w) * 0.026, 15.0)
            parallax_y_px = min(float(h) * 0.008, 6.0)
            sway_amp_x = 1.25
            sway_amp_y = 0.45
        else:  # "gentle_breeze": anchored camera + delicate silk/linen ripple strictly in garment mask
            base_zoom = 1.0
            zoom_amp = 0.0
            parallax_x_px = 0.0
            parallax_y_px = 0.0
            sway_amp_x = 2.10   # <= 2.2 px
            sway_amp_y = 0.85

        sway_w = garment_sway_weight.astype(np.float32, copy=False)
        has_sway = bool(np.any(sway_w > 1e-5))
        has_camera = (
            abs(base_zoom - 1.0) > 1e-6
            or abs(zoom_amp) > 1e-6
            or abs(parallax_x_px) > 1e-6
            or abs(parallax_y_px) > 1e-6
        )

        frames: list[np.ndarray] = []
        two_pi = 2.0 * math.pi
        for i in range(n):
            theta = two_pi * (float(i) / float(n))
            inv_z = np.float32(1.0 / (base_zoom + zoom_amp * (0.5 - 0.5 * math.cos(theta))))

            if has_camera:
                map_x = np.float32(cx) + dx_from_c * inv_z
                map_y = np.float32(cy) + dy_from_c * inv_z
                if parallax_x_px > 0.0:
                    px_shift = np.float32(parallax_x_px * math.sin(theta))
                    map_x = map_x - depth_centered * px_shift
                if parallax_y_px > 0.0:
                    py_phase = (
                        0.5 * (math.cos(theta) - 1.0)
                        if preset == "depth_orbit"
                        else math.sin(2.0 * theta)
                    )
                    py_shift = np.float32(parallax_y_px * py_phase)
                    map_y = map_y - depth_centered * py_shift
            else:
                map_x = xx.copy()
                map_y = yy.copy()

            if has_sway:
                th32 = np.float32(theta)
                wave1 = np.sin(spatial_phase - th32)
                wave2 = np.cos(spatial_phase_2 + th32)
                sway_x = (np.float32(sway_amp_x) * (np.float32(0.75) * wave1 + np.float32(0.25) * wave2)) * sway_w
                sway_y = (np.float32(sway_amp_y) * np.sin(spatial_phase - th32 + np.float32(0.8))) * sway_w
                map_x = map_x - sway_x
                map_y = map_y - sway_y

            warped = cv2.remap(
                rgb_u8,
                map_x,
                map_y,
                interpolation=cv2.INTER_LINEAR,
                borderMode=cv2.BORDER_REFLECT_101,
            )
            frames.append(warped)

        return frames

    @staticmethod
    def encode_animated_webp_ram(
        frames_rgb: list[np.ndarray],
        *,
        fps: int,
        quality: int = 82,
        method: int = 4,
    ) -> bytes:
        """
        Encode synthesized RGB frames into an infinite-loop Animated WebP strictly in RAM
        (`io.BytesIO`, 0 disk I/O, 0 EXIF metadata) and verify `RIFF....WEBPVP8X` + `ANIM`.
        """
        if not frames_rgb:
            raise MotionReelValidationError(
                "Cannot encode animated WebP from empty frame list.",
                code="MOTION_ENCODE_FAILED",
            )
        pil_frames = [Image.fromarray(frame, mode="RGB") for frame in frames_rgb]
        duration_ms = max(20, int(round(1000.0 / float(max(1, fps)))))
        buf = io.BytesIO()
        pil_frames[0].save(
            buf,
            format="WEBP",
            save_all=True,
            append_images=pil_frames[1:],
            duration=duration_ms,
            loop=0,
            quality=int(quality),
            method=int(method),
        )
        raw_webp = buf.getvalue()
        if (
            len(raw_webp) < 32
            or raw_webp[:4] != b"RIFF"
            or raw_webp[8:16] != b"WEBPVP8X"
            or b"ANIM" not in raw_webp[:256]
        ):
            raise LocalVtonWorkerError(
                code="MOTION_ENCODE_FAILED",
                message="Pillow did not emit a valid Animated WebP container (RIFF...WEBPVP8X + ANIM).",
                status_code=500,
            )
        return raw_webp

    def generate_motion_reel(
        self,
        image_bytes: bytes,
        *,
        cloth_type: str = "upper",
        preset: str | None = "editorial_sway",
        duration_seconds: float | None = None,
        fps: int | None = None,
        output_format: str = "webp",
    ) -> MotionReelOutput:
        """
        End-to-end 100% offline RAM-only 2.5D Lookbook Motion Reel synthesis (`0₫`, 0 MB VRAM).
        """
        started = time.perf_counter()

        fmt = (output_format or "webp").strip().lower()
        if fmt != "webp":
            raise MotionReelValidationError(
                f"Unsupported outputFormat '{output_format}'. Only 'webp' is supported offline.",
                code="UNSUPPORTED_MOTION_FORMAT",
                details={"field": "outputFormat", "value": output_format},
            )

        resolved_preset = normalize_motion_preset(preset)
        ct = normalize_cloth_type(cloth_type)

        try:
            eff_fps = int(
                np.clip(
                    int(fps if fps is not None else self.default_fps),
                    MIN_MOTION_FPS,
                    MAX_MOTION_FPS,
                )
            )
        except (TypeError, ValueError) as exc:
            raise MotionReelValidationError(
                "Invalid 'fps' value; expected integer in range 10..30.",
                code="INVALID_MOTION_REQUEST",
                details={"field": "fps"},
            ) from exc

        try:
            eff_dur_req = float(
                np.clip(
                    float(
                        duration_seconds
                        if duration_seconds is not None
                        else self.default_duration_sec
                    ),
                    MIN_MOTION_DURATION_SEC,
                    MAX_MOTION_DURATION_SEC,
                )
            )
        except (TypeError, ValueError) as exc:
            raise MotionReelValidationError(
                "Invalid 'durationSeconds' value; expected float in range 1.5..5.0.",
                code="INVALID_MOTION_REQUEST",
                details={"field": "durationSeconds"},
            ) from exc

        frame_count = max(
            MIN_MOTION_FRAMES,
            min(MAX_MOTION_FRAMES, int(round(float(eff_fps) * eff_dur_req))),
        )
        eff_duration_sec = round(float(frame_count) / float(eff_fps), 2)

        # 1. Decode & validate still try-on image strictly in RAM -> even working frame <= 576x768
        still_pil = validate_and_decode_still_image(image_bytes)
        work_rgb = _normalize_working_frame(still_pil, max_width=576, max_height=768)
        work_h, work_w = work_rgb.shape[:2]

        # 2. Extract semantic person silhouette, cloth mask, and strict face/hair/hand lock (0.0 sway)
        person_sil, garment_mask, face_lock, sway_weight = self.extract_motion_masks(work_rgb, ct)

        # 3. Estimate smooth studio 2.5D depth map (Depth-Anything-V2 ONNX or SegFormer 2.5D)
        depth_map, depth_backend = self.estimate_depth_map(work_rgb, person_sil, face_lock)

        # 4. Synthesize seamless periodic loop frames (`theta = 2*pi*i/N`)
        frames = self.synthesize_frames(
            work_rgb,
            depth_map,
            sway_weight,
            garment_mask,
            preset=resolved_preset,
            frame_count=frame_count,
        )

        # 5. Encode infinite-loop Animated WebP strictly in RAM (io.BytesIO, 0 disk I/O)
        webp_bytes = self.encode_animated_webp_ram(
            frames,
            fps=eff_fps,
            quality=82,
            method=4,
        )
        latency_ms = max(1, int(round((time.perf_counter() - started) * 1000)))

        return MotionReelOutput(
            webp_bytes=webp_bytes,
            width=work_w,
            height=work_h,
            frame_count=frame_count,
            fps=eff_fps,
            duration_seconds=eff_duration_sec,
            preset=resolved_preset,
            depth_backend=depth_backend,
            latency_ms=latency_ms,
            cloth_type=ct,
            zero_pii_ram_only=True,
        )

    def extract_depth_and_masks(
        self,
        image_bytes: bytes,
        *,
        cloth_type: str = "upper",
        max_width: int = 384,
        max_height: int = 512,
    ) -> DepthMapOutput:
        """
        100% Offline, `0₫`, Zero-PII RAM-only 3D depth map + cloth/person mask extraction
        for real-time 60 FPS WebGL2 Displacement + Cloth-Only Breeze player.
        """
        started = time.perf_counter()
        ct = normalize_cloth_type(cloth_type)

        still_pil = validate_and_decode_still_image(image_bytes)
        work_rgb = _normalize_working_frame(still_pil, max_width=max_width, max_height=max_height)
        work_h, work_w = work_rgb.shape[:2]

        person_sil, _garment_mask, face_lock, sway_weight = self.extract_motion_masks(work_rgb, ct)
        depth_map, depth_backend = self.estimate_depth_map(work_rgb, person_sil, face_lock)

        # Edge-preserving bilateral pass on 8-bit depth map for smooth WebGL2 displacement
        depth_u8 = np.clip(np.rint(depth_map * 255.0), 0.0, 255.0).astype(np.uint8)
        depth_u8 = cv2.bilateralFilter(depth_u8, d=5, sigmaColor=24.0, sigmaSpace=24.0)

        # Cloth mask strictly zeroed on face/hair/hands (sway_weight guarantees face_lock == 0.0)
        cloth_u8 = np.clip(np.rint(sway_weight * 255.0), 0.0, 255.0).astype(np.uint8)
        cloth_u8[face_lock > 0] = 0

        # Soft feathered foreground person mask separating subject from background
        person_soft = cv2.GaussianBlur(
            person_sil.astype(np.float32),
            (0, 0),
            sigmaX=2.0,
            sigmaY=2.0,
        )
        person_u8 = np.clip(np.rint(person_soft), 0.0, 255.0).astype(np.uint8)

        depth_png = _encode_grayscale_png_ram(depth_u8)
        cloth_png = _encode_grayscale_png_ram(cloth_u8)
        person_png = _encode_grayscale_png_ram(person_u8)
        latency_ms = max(1, int(round((time.perf_counter() - started) * 1000)))

        return DepthMapOutput(
            depth_map_png_bytes=depth_png,
            cloth_mask_png_bytes=cloth_png,
            person_mask_png_bytes=person_png,
            width=work_w,
            height=work_h,
            depth_backend=depth_backend,
            latency_ms=latency_ms,
            zero_pii_ram_only=True,
        )
