from __future__ import annotations

import asyncio
import base64
import gc
import io
import logging
import math
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

import cv2
import httpx
import numpy as np
from PIL import Image

from app.config import (
    DEFAULT_SEGFORMER_ONNX_PATH,
    DEFAULT_TRYON_MODELS_DIR,
    REPO_ROOT,
)
from app.security.vton_security_shield import MagicBytesAndPillowSanitizer

logger = logging.getLogger("atelier.ai_tryon.multilayer_parser")

GarmentLayerCategory = Literal["UPPER", "LOWER", "OVERALL", "OUTERWEAR", "AO_DAI"]
ParserBackend = Literal["segformer_onnx", "opencv_grabcut"]

LAYER_LABELS_VI: dict[GarmentLayerCategory, str] = {
    "UPPER": "Áo thân trên",
    "LOWER": "Quần nam",
    "OVERALL": "Nguyên bộ nam",
    "OUTERWEAR": "Áo khoác ngoài",
    "AO_DAI": "Áo Dáng Dài Nam",
}

_LAYER_DISPLAY_ORDER: dict[GarmentLayerCategory, int] = {
    "OUTERWEAR": 1,
    "UPPER": 2,
    "AO_DAI": 3,
    "OVERALL": 4,
    "LOWER": 5,
}

# Standard 18-class ATR SegFormer-B2 clothes indices:
# 4: Upper-clothes, 5: Skirt, 6: Pants, 7: Dress, 8: Belt, 17: Scarf
_ATR_18_UPPER_IDS = (4, 17)
_ATR_18_LOWER_IDS = (5, 6)
_ATR_18_OVERALL_IDS = (7,)

# TryVibe 8-class fine-tuned SegFormer-B0 indices:
# 0: BACKGROUND, 1: FACE, 2: ARMS, 3: UPPER, 4: LOWER, 5: OVERALL, 6: OUTERWEAR, 7: AO_DAI
_TRYVIBE_8_CATEGORY_MAP: dict[int, GarmentLayerCategory] = {
    3: "UPPER",
    4: "LOWER",
    5: "OVERALL",
    6: "OUTERWEAR",
    7: "AO_DAI",
}

_IMAGENET_MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32)
_IMAGENET_STD = np.array([0.229, 0.224, 0.225], dtype=np.float32)


def _hex_to_lab(hex_color: str) -> np.ndarray:
    cleaned = (hex_color or "#808080").strip().lstrip("#")
    if len(cleaned) == 3:
        cleaned = "".join(ch * 2 for ch in cleaned)
    if len(cleaned) != 6:
        r, g, b = 128, 128, 128
    else:
        try:
            r = int(cleaned[0:2], 16)
            g = int(cleaned[2:4], 16)
            b = int(cleaned[4:6], 16)
        except ValueError:
            r, g, b = 128, 128, 128
    bgr = np.uint8([[[b, g, r]]])
    return cv2.cvtColor(bgr, cv2.COLOR_BGR2LAB)[0, 0].astype(np.float32)


def _rgb_to_hex(rgb: tuple[int, int, int]) -> str:
    r = max(0, min(255, int(rgb[0])))
    g = max(0, min(255, int(rgb[1])))
    b = max(0, min(255, int(rgb[2])))
    return f"#{r:02X}{g:02X}{b:02X}"


def _extract_dominant_color_hex(rgb: np.ndarray, mask_bool: np.ndarray) -> str:
    """Compute dominant fabric color `#RRGGBB` from masked pixels (robust to highlights/noise)."""
    pixels = rgb[mask_bool]
    if pixels.size == 0:
        return "#8C7D70"

    if len(pixels) > 2048:
        step = max(1, len(pixels) // 2048)
        pixels = pixels[::step]

    # Filter out pure white studio bleed if there are enough non-white pixels
    sat_mask = ~((pixels[:, 0] > 246) & (pixels[:, 1] > 246) & (pixels[:, 2] > 246))
    if int(np.count_nonzero(sat_mask)) >= max(32, int(len(pixels) * 0.15)):
        pixels = pixels[sat_mask]

    if len(pixels) >= 24:
        try:
            data = pixels.astype(np.float32)
            k = min(3, max(1, len(pixels) // 24))
            criteria = (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, 12, 1.0)
            _compactness, labels, centers = cv2.kmeans(
                data,
                k,
                None,
                criteria,
                2,
                cv2.KMEANS_PP_CENTERS,
            )
            counts = np.bincount(labels.flatten())
            best_idx = int(np.argmax(counts))
            dom = centers[best_idx]
            return _rgb_to_hex((int(round(dom[0])), int(round(dom[1])), int(round(dom[2]))))
        except Exception:
            pass

    med = np.median(pixels, axis=0)
    return _rgb_to_hex((int(round(med[0])), int(round(med[1])), int(round(med[2]))))


def _encode_layer_crop_data_url(
    rgb: np.ndarray,
    mask_bool: np.ndarray,
    *,
    max_side: int = 384,
) -> str:
    """Produce a clean EXIF-free WebP data URL tightly cropped around the garment layer."""
    h, w = rgb.shape[:2]
    ys, xs = np.where(mask_bool)
    if len(ys) == 0 or len(xs) == 0:
        y0, y1, x0, x1 = 0, h, 0, w
    else:
        y_min, y_max = int(ys.min()), int(ys.max())
        x_min, x_max = int(xs.min()), int(xs.max())
        pad_y = max(8, int((y_max - y_min) * 0.08))
        pad_x = max(8, int((x_max - x_min) * 0.08))
        y0 = max(0, y_min - pad_y)
        y1 = min(h, y_max + pad_y + 1)
        x0 = max(0, x_min - pad_x)
        x1 = min(w, x_max + pad_x + 1)

    crop_rgb = rgb[y0:y1, x0:x1].copy()
    crop_mask = mask_bool[y0:y1, x0:x1]

    # Soft feather onto warm ivory studio canvas so layer chip previews look crisp
    alpha_u8 = crop_mask.astype(np.uint8) * 255
    alpha_soft = cv2.GaussianBlur(alpha_u8, (5, 5), 0).astype(np.float32) / 255.0
    bg = np.full_like(crop_rgb, (248, 245, 240), dtype=np.float32)
    blended = (
        crop_rgb.astype(np.float32) * alpha_soft[:, :, None]
        + bg * (1.0 - alpha_soft[:, :, None])
    )
    blended_u8 = np.clip(blended, 0, 255).astype(np.uint8)

    pil_img = Image.fromarray(blended_u8, mode="RGB")
    if pil_img.width > max_side or pil_img.height > max_side:
        pil_img.thumbnail((max_side, max_side), Image.Resampling.LANCZOS)

    # Pure pixel copy guarantees zero residual metadata
    pure = Image.new("RGB", pil_img.size)
    pure.frombytes(pil_img.tobytes())
    buf = io.BytesIO()
    pure.save(buf, format="WEBP", quality=84, method=4)
    b64 = base64.b64encode(buf.getvalue()).decode("ascii")
    return f"data:image/webp;base64,{b64}"


def _infer_catalog_item_category(raw_item: dict[str, Any]) -> GarmentLayerCategory:
    """Normalize a catalog-lookbook product item into one of the 5 multilayer categories."""
    explicit = str(
        raw_item.get("garmentCategory")
        or raw_item.get("tryonCategory")
        or raw_item.get("category")
        or ""
    ).strip().upper()
    title = str(raw_item.get("title") or raw_item.get("name") or "").lower()
    slug = str(raw_item.get("slug") or "").lower()
    combined = f"{title} {slug}"

    if explicit == "AO_DAI" or "ao-dai" in combined or "ao dai" in combined:
        return "AO_DAI"
    if explicit == "OUTERWEAR" or any(
        tok in combined for tok in ("blazer", "khoác", "khoac", "coat", "jacket", "măng tô", "mang-to", "trench", "cardigan")
    ):
        return "OUTERWEAR"
    if explicit in ("UPPER", "TOP", "TOPS"):
        return "UPPER"
    if explicit in ("LOWER", "BOTTOM", "BOTTOMS") or any(
        tok in combined for tok in ("quần", "quan-", "chan-vay", "trouser", "pants", "skirt", "culottes", "jeans", "short")
    ):
        return "LOWER"
    if explicit in ("OVERALL", "ONE_PIECE", "DRESS") or any(
        tok in combined for tok in ("đầm", "dam-", "váy liền", "vay-lien", "dress", "jumpsuit")
    ):
        return "OVERALL"
    return "UPPER"


def _category_compatibility_bonus(
    layer_cat: GarmentLayerCategory,
    product_cat: GarmentLayerCategory,
) -> float:
    if layer_cat == product_cat:
        return 1.0
    compatible_pairs = {
        ("UPPER", "OUTERWEAR"),
        ("OUTERWEAR", "UPPER"),
        ("AO_DAI", "OVERALL"),
        ("OVERALL", "AO_DAI"),
    }
    if (layer_cat, product_cat) in compatible_pairs:
        return 0.65
    return 0.15


def _score_product_match(
    *,
    layer_category: GarmentLayerCategory,
    layer_lab: np.ndarray,
    product: dict[str, Any],
) -> float:
    prod_cat = _infer_catalog_item_category(product)
    cat_factor = _category_compatibility_bonus(layer_category, prod_cat)
    prod_lab = _hex_to_lab(str(product.get("dominantColorHex") or "#D8C9B4"))
    delta_e = float(np.linalg.norm(layer_lab - prod_lab))
    color_sim = max(0.05, min(1.0, 1.0 - (delta_e / 115.0)))
    stock_bonus = 0.06 if product.get("inStock", True) else -0.15
    score = (0.62 * cat_factor) + (0.38 * color_sim) + stock_bonus
    return round(max(0.05, min(0.99, score)), 3)


@dataclass
class _ExtractedLayerRaw:
    category: GarmentLayerCategory
    mask: np.ndarray  # bool (H, W)
    coverage_ratio: float
    confidence: float


@dataclass
class MultilayerParseResult:
    ok: bool
    backend: ParserBackend
    latency_ms: int
    layers: list[dict[str, Any]] = field(default_factory=list)

    def as_dict(self) -> dict[str, Any]:
        return {
            "ok": self.ok,
            "backend": self.backend,
            "latencyMs": self.latency_ms,
            "layers": self.layers,
        }


class OfflineMultilayerGarmentParser:
    """
    100% Offline Multilayer Garment Parser (ZERO `torch`!).
    - Priority 1: Lazy-loads `segformer_b2_clothes.onnx` (18-class ATR) + `segformer_b0_clothes.onnx`
      (8-class TryVibe including `OUTERWEAR` & `AO_DAI`) via `onnxruntime` (`CPUExecutionProvider`,
      `< 120 MB RAM`, automatic idle unload after `120s`).
    - Priority 2: Pure OpenCV GrabCut foreground & upper/lower/overall zone split fallback when
      ONNX Runtime or model weights are unavailable.
    - Matches each detected layer to TryVibe catalog products (`catalog-lookbook:4002` with clean
      offline fallback snapshot) ranked by category compatibility & CIE-Lab color similarity.
    """

    def __init__(
        self,
        *,
        models_dir: str | Path | None = None,
        segformer_onnx_path: str | Path | None = None,
        catalog_url: str = "http://127.0.0.1:4002",
        idle_unload_seconds: float = 120.0,
        catalog_cache_ttl_seconds: float = 30.0,
    ) -> None:
        resolved_models = Path(models_dir or DEFAULT_TRYON_MODELS_DIR).resolve()
        self._explicit_onnx_path: Path | None = None
        if segformer_onnx_path is not None and str(segformer_onnx_path).strip():
            cand = Path(segformer_onnx_path).resolve()
            if cand.name in ("segformer_b2_clothes.onnx", "segformer_b0_clothes.onnx"):
                self.segformer_dir = cand.parent
            else:
                self.segformer_dir = cand.parent
                self._explicit_onnx_path = cand
        else:
            self.segformer_dir = resolved_models / "segformer-clothes"
        self.b2_onnx_path = self.segformer_dir / "segformer_b2_clothes.onnx"
        self.b0_onnx_path = self.segformer_dir / "segformer_b0_clothes.onnx"
        self.catalog_url = catalog_url.rstrip("/")
        self.idle_unload_seconds = max(5.0, float(idle_unload_seconds))
        self.catalog_cache_ttl_seconds = max(5.0, float(catalog_cache_ttl_seconds))

        self._lock = threading.Lock()
        self._b2_session: Any = None
        self._b2_input_name: str = ""
        self._b2_input_hw: tuple[int, int] = (512, 512)
        self._b0_session: Any = None
        self._b0_input_name: str = ""
        self._b0_input_hw: tuple[int, int] = (512, 384)
        self._last_used_at: float = 0.0
        self._idle_timer: threading.Timer | None = None

        self._catalog_cache_ts: float = 0.0
        self._catalog_cache_items: list[dict[str, Any]] | None = None

    @property
    def b2_session_loaded(self) -> bool:
        return self._b2_session is not None

    @property
    def b0_session_loaded(self) -> bool:
        return self._b0_session is not None

    @property
    def any_session_loaded(self) -> bool:
        return self._b2_session is not None or self._b0_session is not None

    def _schedule_idle_unload_locked(self) -> None:
        if self._idle_timer is not None:
            self._idle_timer.cancel()
        timer = threading.Timer(self.idle_unload_seconds, self.maybe_unload_if_idle)
        timer.daemon = True
        timer.start()
        self._idle_timer = timer

    def unload(self) -> bool:
        """Immediately unload ONNX sessions from RAM and run `gc.collect()`."""
        with self._lock:
            if self._idle_timer is not None:
                self._idle_timer.cancel()
                self._idle_timer = None
            was_loaded = self._b2_session is not None or self._b0_session is not None
            self._b2_session = None
            self._b2_input_name = ""
            self._b0_session = None
            self._b0_input_name = ""
            self._last_used_at = 0.0
        if was_loaded:
            gc.collect()
            logger.info("Unloaded offline multilayer SegFormer ONNX sessions from RAM.")
        return was_loaded

    def maybe_unload_if_idle(self) -> bool:
        with self._lock:
            loaded = self._b2_session is not None or self._b0_session is not None
            last_used = self._last_used_at
        if not loaded or last_used <= 0.0:
            return False
        if (time.monotonic() - last_used) >= self.idle_unload_seconds:
            return self.unload()
        return False

    @staticmethod
    def _create_cpu_ort_session(onnx_path: Path, default_hw: tuple[int, int]) -> tuple[Any, str, tuple[int, int]] | None:
        if not onnx_path.is_file():
            return None
        try:
            import onnxruntime as ort  # type: ignore[import-not-found]
        except ImportError:
            return None

        try:
            opts = ort.SessionOptions()
            opts.intra_op_num_threads = 4
            opts.inter_op_num_threads = 1
            opts.enable_cpu_mem_arena = False
            opts.enable_mem_pattern = False
            opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_BASIC
            session = ort.InferenceSession(
                str(onnx_path),
                sess_options=opts,
                providers=["CPUExecutionProvider"],
            )
            inputs = session.get_inputs()
            if not inputs:
                return None
            inp = inputs[0]
            shape = inp.shape
            hw = default_hw
            if isinstance(shape, (list, tuple)) and len(shape) == 4:
                h_dim = int(shape[2]) if isinstance(shape[2], int) and shape[2] > 0 else default_hw[0]
                w_dim = int(shape[3]) if isinstance(shape[3], int) and shape[3] > 0 else default_hw[1]
                hw = (h_dim, w_dim)
            return session, inp.name, hw
        except Exception as exc:
            logger.warning("Failed to load ONNX model %s: %s", onnx_path, exc)
            return None

    def resolve_primary_onnx_path(self) -> Path | None:
        """Default to `segformer_b2_clothes.onnx` with automatic fallback to `segformer_b0_clothes.onnx`."""
        if self._explicit_onnx_path is not None:
            return self._explicit_onnx_path if self._explicit_onnx_path.is_file() else None
        if self.b2_onnx_path.is_file():
            return self.b2_onnx_path
        if self.b0_onnx_path.is_file():
            return self.b0_onnx_path
        return None

    def _ensure_sessions(self) -> tuple[Any | None, Any | None]:
        with self._lock:
            primary_b2_target = (
                self._explicit_onnx_path
                if self._explicit_onnx_path is not None
                else self.b2_onnx_path
            )
            if self._b2_session is None and primary_b2_target.is_file():
                loaded_b2 = self._create_cpu_ort_session(primary_b2_target, (512, 512))
                if loaded_b2 is not None:
                    self._b2_session, self._b2_input_name, self._b2_input_hw = loaded_b2
                    logger.info(
                        "Lazy-loaded SegFormer-B2 ONNX from %s (input=%s).",
                        primary_b2_target,
                        self._b2_input_hw,
                    )
            if self._b0_session is None and self._explicit_onnx_path is None and self.b0_onnx_path.is_file():
                loaded_b0 = self._create_cpu_ort_session(self.b0_onnx_path, (512, 384))
                if loaded_b0 is not None:
                    self._b0_session, self._b0_input_name, self._b0_input_hw = loaded_b0
                    logger.info(
                        "Lazy-loaded SegFormer-B0 ONNX from %s (input=%s).",
                        self.b0_onnx_path,
                        self._b0_input_hw,
                    )
            if self._b2_session is not None or self._b0_session is not None:
                self._last_used_at = time.monotonic()
                self._schedule_idle_unload_locked()
            return self._b2_session, self._b0_session

    @staticmethod
    def _run_ort_logits(
        session: Any,
        input_name: str,
        input_hw: tuple[int, int],
        rgb: np.ndarray,
    ) -> tuple[np.ndarray, np.ndarray, int] | None:
        h, w = rgb.shape[:2]
        in_h, in_w = input_hw
        resized = cv2.resize(rgb, (in_w, in_h), interpolation=cv2.INTER_LINEAR)
        tensor = (resized.astype(np.float32) / 255.0 - _IMAGENET_MEAN) / _IMAGENET_STD
        tensor = np.transpose(tensor, (2, 0, 1))[None, :, :, :]

        outputs = session.run(None, {input_name: tensor})
        logits = np.asarray(outputs[0], dtype=np.float32)
        if logits.ndim != 4:
            return None
        num_classes = int(logits.shape[1])
        # Softmax confidence + argmax class map at native logit resolution
        shifted = logits[0] - np.max(logits[0], axis=0, keepdims=True)
        exp_l = np.exp(shifted)
        probs = exp_l / np.maximum(np.sum(exp_l, axis=0, keepdims=True), 1e-6)
        pred_small = np.argmax(probs, axis=0).astype(np.uint8)
        conf_small = np.max(probs, axis=0).astype(np.float32)

        pred = cv2.resize(pred_small, (w, h), interpolation=cv2.INTER_NEAREST)
        conf = cv2.resize(conf_small, (w, h), interpolation=cv2.INTER_LINEAR)
        return pred, conf, num_classes

    def _parse_with_segformer_onnx(self, rgb: np.ndarray) -> list[_ExtractedLayerRaw] | None:
        b2_sess, b0_sess = self._ensure_sessions()
        if b2_sess is None and b0_sess is None:
            return None

        h, w = rgb.shape[:2]
        total_px = float(max(1, h * w))
        min_cov = 0.025
        found: dict[GarmentLayerCategory, _ExtractedLayerRaw] = {}

        # 1) Primary high-accuracy 18-class ATR SegFormer-B2 segmentation
        if b2_sess is not None:
            try:
                res_b2 = self._run_ort_logits(b2_sess, self._b2_input_name, self._b2_input_hw, rgb)
                if res_b2 is not None:
                    pred_b2, conf_b2, n_cls = res_b2
                    if n_cls >= 12:
                        mapping_b2: tuple[tuple[GarmentLayerCategory, tuple[int, ...]], ...] = (
                            ("UPPER", _ATR_18_UPPER_IDS),
                            ("LOWER", _ATR_18_LOWER_IDS),
                            ("OVERALL", _ATR_18_OVERALL_IDS),
                        )
                        for cat, ids in mapping_b2:
                            mask = np.isin(pred_b2, ids)
                            cov = float(np.count_nonzero(mask)) / total_px
                            if cov >= min_cov:
                                mean_conf = float(np.mean(conf_b2[mask]))
                                found[cat] = _ExtractedLayerRaw(
                                    category=cat,
                                    mask=mask,
                                    coverage_ratio=round(cov, 4),
                                    confidence=round(max(0.35, min(0.99, mean_conf)), 4),
                                )
                    else:
                        for cls_id, cat in _TRYVIBE_8_CATEGORY_MAP.items():
                            mask = pred_b2 == cls_id
                            cov = float(np.count_nonzero(mask)) / total_px
                            if cov >= min_cov:
                                mean_conf = float(np.mean(conf_b2[mask]))
                                found[cat] = _ExtractedLayerRaw(
                                    category=cat,
                                    mask=mask,
                                    coverage_ratio=round(cov, 4),
                                    confidence=round(max(0.35, min(0.99, mean_conf)), 4),
                                )
            except Exception as exc:
                logger.warning("SegFormer-B2 ONNX inference failed (%s).", exc)

        # 2) Secondary TryVibe 8-class SegFormer-B0 for `AO_DAI` & `OUTERWEAR` (or primary if B2 absent)
        if b0_sess is not None:
            try:
                res_b0 = self._run_ort_logits(b0_sess, self._b0_input_name, self._b0_input_hw, rgb)
                if res_b0 is not None:
                    pred_b0, conf_b0, n_cls = res_b0
                    if n_cls <= 10:
                        for cls_id, cat in _TRYVIBE_8_CATEGORY_MAP.items():
                            mask = pred_b0 == cls_id
                            cov = float(np.count_nonzero(mask)) / total_px
                            if cov < min_cov:
                                continue
                            mean_conf = float(np.mean(conf_b0[mask]))
                            if cat == "AO_DAI":
                                if cov >= 0.04 and mean_conf >= 0.45:
                                    found["AO_DAI"] = _ExtractedLayerRaw(
                                        category="AO_DAI",
                                        mask=mask,
                                        coverage_ratio=round(cov, 4),
                                        confidence=round(max(0.45, min(0.99, mean_conf)), 4),
                                    )
                                    # If AO_DAI dominates an OVERALL mask, avoid duplicate overlapping layer
                                    if "OVERALL" in found and cov >= found["OVERALL"].coverage_ratio * 0.7:
                                        found.pop("OVERALL", None)
                                continue
                            if cat == "OUTERWEAR":
                                if cov >= 0.035 and mean_conf >= 0.40:
                                    found["OUTERWEAR"] = _ExtractedLayerRaw(
                                        category="OUTERWEAR",
                                        mask=mask,
                                        coverage_ratio=round(cov, 4),
                                        confidence=round(max(0.40, min(0.99, mean_conf)), 4),
                                    )
                                continue
                            if cat not in found:
                                found[cat] = _ExtractedLayerRaw(
                                    category=cat,
                                    mask=mask,
                                    coverage_ratio=round(cov, 4),
                                    confidence=round(max(0.35, min(0.99, mean_conf)), 4),
                                )
            except Exception as exc:
                logger.warning("SegFormer-B0 ONNX inference failed (%s).", exc)

        with self._lock:
            self._last_used_at = time.monotonic()
            self._schedule_idle_unload_locked()

        if not found:
            return None

        ordered = sorted(
            found.values(),
            key=lambda item: (_LAYER_DISPLAY_ORDER.get(item.category, 99), -item.coverage_ratio),
        )
        return ordered

    @staticmethod
    def _parse_with_opencv_grabcut(rgb: np.ndarray) -> list[_ExtractedLayerRaw]:
        """Fast pure-OpenCV GrabCut fallback (< 200ms, ZERO torch) splitting upper/lower/overall."""
        h, w = rgb.shape[:2]
        scale = min(1.0, 280.0 / float(max(h, w)))
        sw = max(48, int(round(w * scale)))
        sh = max(64, int(round(h * scale)))
        small = cv2.resize(rgb, (sw, sh), interpolation=cv2.INTER_AREA)

        gc_mask = np.zeros((sh, sw), np.uint8)
        bgd_model = np.zeros((1, 65), np.float64)
        fgd_model = np.zeros((1, 65), np.float64)
        rect = (
            max(1, int(sw * 0.08)),
            max(1, int(sh * 0.06)),
            max(8, int(sw * 0.84)),
            max(8, int(sh * 0.88)),
        )
        try:
            cv2.grabCut(small, gc_mask, rect, bgd_model, fgd_model, 3, cv2.GC_INIT_WITH_RECT)
            fg_small = np.where((gc_mask == 2) | (gc_mask == 0), 0, 255).astype(np.uint8)
        except Exception:
            fg_small = np.zeros((sh, sw), dtype=np.uint8)
            cv2.rectangle(
                fg_small,
                (int(sw * 0.18), int(sh * 0.14)),
                (int(sw * 0.82), int(sh * 0.90)),
                255,
                -1,
            )

        if np.count_nonzero(fg_small) < int(sw * sh * 0.04):
            # Fallback to border-contrast foreground mask so flat-lay garments always succeed
            lab = cv2.cvtColor(small, cv2.COLOR_RGB2LAB).astype(np.float32)
            bg_ref = np.median(lab[: max(4, sh // 16), :, :].reshape(-1, 3), axis=0)
            dist = np.linalg.norm(lab - bg_ref[None, None, :], axis=2)
            fg_small = (dist > 12.0).astype(np.uint8) * 255
            if np.count_nonzero(fg_small) < int(sw * sh * 0.04):
                fg_small[int(sh * 0.18) : int(sh * 0.86), int(sw * 0.20) : int(sw * 0.80)] = 255

        fg_full = cv2.resize(fg_small, (w, h), interpolation=cv2.INTER_NEAREST) > 127
        total_px = float(max(1, h * w))

        # Split foreground vertically into upper torso and lower garment bands
        ys, _xs = np.where(fg_full)
        y_top = int(ys.min()) if len(ys) else int(h * 0.18)
        y_bot = int(ys.max()) if len(ys) else int(h * 0.90)
        span_h = max(1, y_bot - y_top)
        split_y = y_top + int(span_h * 0.52)

        upper_mask = fg_full.copy()
        upper_mask[split_y:, :] = False
        lower_mask = fg_full.copy()
        lower_mask[:split_y, :] = False

        upper_cov = float(np.count_nonzero(upper_mask)) / total_px
        lower_cov = float(np.count_nonzero(lower_mask)) / total_px

        layers: list[_ExtractedLayerRaw] = []
        if upper_cov >= 0.03 and lower_cov >= 0.03:
            # Check if upper & lower share nearly identical fabric color -> single OVERALL dress/set
            upper_lab = _hex_to_lab(_extract_dominant_color_hex(rgb, upper_mask))
            lower_lab = _hex_to_lab(_extract_dominant_color_hex(rgb, lower_mask))
            color_delta = float(np.linalg.norm(upper_lab - lower_lab))
            if color_delta < 11.0 and (y_bot - y_top) >= int(h * 0.55):
                layers.append(
                    _ExtractedLayerRaw(
                        category="OVERALL",
                        mask=fg_full,
                        coverage_ratio=round(float(np.count_nonzero(fg_full)) / total_px, 4),
                        confidence=0.68,
                    )
                )
            else:
                layers.append(
                    _ExtractedLayerRaw(
                        category="UPPER",
                        mask=upper_mask,
                        coverage_ratio=round(upper_cov, 4),
                        confidence=0.72,
                    )
                )
                layers.append(
                    _ExtractedLayerRaw(
                        category="LOWER",
                        mask=lower_mask,
                        coverage_ratio=round(lower_cov, 4),
                        confidence=0.70,
                    )
                )
        else:
            layers.append(
                _ExtractedLayerRaw(
                    category="UPPER",
                    mask=fg_full,
                    coverage_ratio=round(max(0.01, float(np.count_nonzero(fg_full)) / total_px), 4),
                    confidence=0.66,
                )
            )
        return layers

    async def _load_catalog_products(self) -> list[dict[str, Any]]:
        now = time.monotonic()
        if (
            self._catalog_cache_items is not None
            and (now - self._catalog_cache_ts) < self.catalog_cache_ttl_seconds
        ):
            return self._catalog_cache_items

        fetched_items: list[dict[str, Any]] = []
        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(1.8, connect=1.0)) as client:
                resp = await client.get(
                    f"{self.catalog_url}/v1/catalog/products",
                    params={"pageSize": 60},
                )
            if resp.status_code == 200:
                payload = resp.json()
                data = payload.get("data") if isinstance(payload, dict) else None
                raw_items = (
                    data.get("items", [])
                    if isinstance(data, dict)
                    else (data if isinstance(data, list) else [])
                )
                for prod in raw_items:
                    if not isinstance(prod, dict):
                        continue
                    spu_id = str(prod.get("id") or prod.get("spuId") or "").strip()
                    slug = str(prod.get("slug") or "").strip()
                    title = str(prod.get("title") or prod.get("name") or slug).strip()
                    if not spu_id or not title:
                        continue
                    variants = prod.get("variants") if isinstance(prod.get("variants"), list) else []
                    first_var = variants[0] if variants and isinstance(variants[0], dict) else {}
                    color_hex = str(
                        first_var.get("colorHex")
                        or prod.get("dominantColorHex")
                        or prod.get("colorHex")
                        or "#D8C9B4"
                    ).strip()
                    img_url = str(
                        prod.get("primaryImageUrl")
                        or prod.get("tryonFlatAssetUrl")
                        or first_var.get("lookbookMainUrl")
                        or first_var.get("rackFrontUrl")
                        or ""
                    ).strip()
                    raw_price = (
                        prod.get("basePriceVnd")
                        or prod.get("priceVnd")
                        or prod.get("salePriceVnd")
                        or first_var.get("priceVnd")
                        or 2500000
                    )
                    try:
                        price_vnd = max(0, int(round(float(raw_price))))
                    except (TypeError, ValueError):
                        price_vnd = 2500000
                    in_stock = bool(prod.get("inStock", True))
                    if variants and "inStock" not in prod:
                        in_stock = any(
                            bool(v.get("inStock", True)) and int(v.get("stockQty", 5) or 0) > 0
                            for v in variants
                            if isinstance(v, dict)
                        )
                    fetched_items.append(
                        {
                            "spuId": spu_id,
                            "title": title,
                            "slug": slug or spu_id,
                            "priceVnd": price_vnd,
                            "imageUrl": img_url,
                            "category": _infer_catalog_item_category(prod),
                            "dominantColorHex": color_hex if color_hex.startswith("#") else f"#{color_hex}",
                            "inStock": in_stock,
                        }
                    )
        except Exception:
            fetched_items = []

        resolved = fetched_items
        self._catalog_cache_items = resolved
        self._catalog_cache_ts = time.monotonic()
        return resolved

    def _parse_image_sync(
        self,
        raw_bytes: bytes,
    ) -> tuple[ParserBackend, list[dict[str, Any]]]:
        """Sanitize via Shield 3 (EXIF strip), decode RGB, and segment garment layers."""
        clean_webp = MagicBytesAndPillowSanitizer.sanitize_and_reencode_image(
            raw_bytes,
            max_dim=(1024, 1365),
        )
        with Image.open(io.BytesIO(clean_webp)) as img:
            rgb = np.asarray(img.convert("RGB"), dtype=np.uint8)

        backend: ParserBackend = "segformer_onnx"
        extracted = self._parse_with_segformer_onnx(rgb)
        if not extracted:
            backend = "opencv_grabcut"
            extracted = self._parse_with_opencv_grabcut(rgb)

        layers_out: list[dict[str, Any]] = []
        for idx, item in enumerate(extracted, start=1):
            dom_hex = _extract_dominant_color_hex(rgb, item.mask)
            crop_data_url = _encode_layer_crop_data_url(rgb, item.mask)
            layers_out.append(
                {
                    "layerId": f"layer-{idx}-{item.category.lower()}",
                    "category": item.category,
                    "label": LAYER_LABELS_VI.get(item.category, item.category),
                    "dominantColorHex": dom_hex,
                    "coverageRatio": item.coverage_ratio,
                    "confidence": item.confidence,
                    "cropDataUrl": crop_data_url,
                    "suggestedCatalogProducts": [],
                }
            )
        return backend, layers_out

    async def parse_multilayer(
        self,
        raw_bytes: bytes,
        *,
        max_suggestions: int = 3,
    ) -> MultilayerParseResult:
        started = time.perf_counter()
        capped_suggestions = max(1, min(6, int(max_suggestions)))

        backend, layers = await asyncio.to_thread(self._parse_image_sync, raw_bytes)
        catalog_items = await self._load_catalog_products()

        for layer in layers:
            layer_cat: GarmentLayerCategory = layer["category"]
            layer_lab = _hex_to_lab(layer["dominantColorHex"])
            scored: list[tuple[float, dict[str, Any]]] = []
            for prod in catalog_items:
                sim = _score_product_match(
                    layer_category=layer_cat,
                    layer_lab=layer_lab,
                    product=prod,
                )
                scored.append((sim, prod))

            scored.sort(
                key=lambda pair: (
                    1 if pair[1].get("inStock", True) else 0,
                    pair[0],
                ),
                reverse=True,
            )
            layer["suggestedCatalogProducts"] = [
                {
                    "spuId": str(prod["spuId"]),
                    "title": str(prod["title"]),
                    "slug": str(prod["slug"]),
                    "priceVnd": int(prod["priceVnd"]),
                    "imageUrl": str(prod["imageUrl"]),
                    "category": str(prod["category"]),
                    "dominantColorHex": str(prod["dominantColorHex"]),
                    "similarityScore": sim,
                    "inStock": bool(prod.get("inStock", True)),
                }
                for sim, prod in scored[:capped_suggestions]
            ]

        latency_ms = max(1, int(round((time.perf_counter() - started) * 1000)))
        return MultilayerParseResult(
            ok=True,
            backend=backend,
            latency_ms=latency_ms,
            layers=layers,
        )


def resolve_local_storefront_asset_bytes(relative_url: str) -> bytes | None:
    """Safely load a `/images/...` or `/media/...` storefront public asset without traversal."""
    from app.security.vton_security_shield import (
        MAX_IMAGE_BYTES,
        SAFE_STOREFRONT_STATIC_PREFIXES,
        OutboundUrlAndSsrfGuard,
        SsrfUrlBlockedError,
    )

    cleaned = (relative_url or "").strip()
    if not cleaned.startswith("/"):
        return None
    try:
        safe_rel = OutboundUrlAndSsrfGuard.validate_safe_relative_static_path(
            cleaned,
            allowed_prefixes=SAFE_STOREFRONT_STATIC_PREFIXES,
        )
    except SsrfUrlBlockedError:
        return None
    public_dir = (REPO_ROOT / "apps" / "storefront" / "public").resolve()
    rel_path = safe_rel.lstrip("/")
    top_dir = (public_dir / rel_path.split("/", 1)[0]).resolve()
    candidate = (public_dir / rel_path).resolve()
    if not candidate.is_relative_to(public_dir) or not candidate.is_relative_to(top_dir):
        return None
    if candidate.is_file() and candidate.stat().st_size <= MAX_IMAGE_BYTES:
        return candidate.read_bytes()
    return None
