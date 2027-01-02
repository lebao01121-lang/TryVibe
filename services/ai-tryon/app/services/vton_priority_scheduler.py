from __future__ import annotations

import asyncio
import base64
import hashlib
import heapq
import io
import logging
import re
import time
import unicodedata
from collections import OrderedDict
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, AsyncIterator, Callable, Literal, Sequence
from uuid import uuid4

import cv2
import httpx
import numpy as np
from PIL import Image, ImageOps
from scipy import ndimage
from sqlalchemy import select, update

from app.config import REPO_ROOT
from app.db.database import TryOnDatabase
from app.db.models import (
    AdminPrebakeBatch,
    ModelComboRenderJob,
    TryOnDemandEvent,
    utcnow,
)
from app.preprocessing import normalize_user_portrait_3x4
from app.providers.base import (
    TryOnGenerationRequest,
    VTONProvider,
    normalize_quality_mode,
    resolve_quality_mode_steps,
)
from app.providers.photometric_inpaint_provider import (
    _bleed_rgb_into_transparent,
    _decontaminate_edge_halos,
    _run_segformer_b0_class_map,
    _run_segformer_class_map,
    _strip_studio_white_border_floodfill,
    prepare_clean_garment_rgba,
)
from app.security.vton_security_shield import (
    MAX_IMAGE_BYTES,
    ForbiddenMinioBucketError,
    InvalidImageMagicBytesError,
    OutboundUrlAndSsrfGuard,
    SsrfUrlBlockedError,
    _normalize_origin,
)
from app.services.demand_signal import (
    MODEL_STYLING_SOURCE_CHANNEL,
    DemandSignalService,
    record_model_styling_demand_events,
)
from app.storage.minio_client import MinioStorageClient

logger = logging.getLogger("atelier.ai_tryon.model_styling_scheduler")

# =============================================================================
# Canonical Contract Constants (100% Parity with packages/contracts/src/model-styling.ts)
# =============================================================================

VtonQueuePriority = Literal[
    "P1_PRIVATE_USER_TRYON",
    "P2_MODEL_COMBO_ONDEMAND",
    "P3_ADMIN_PREBAKE_BATCH",
]
ModelRenderTier = Literal[
    "TIER1_PREBAKED_CACHE",
    "TIER2_ONDEMAND_AI",
    "TIER3_ACCESSORY_COMPOSITE",
]
ModelComboRenderStatus = Literal[
    "CACHE_HIT",
    "QUEUED",
    "RENDERING",
    "SUCCEEDED",
    "FAILED",
    "CANCELLED_SUPERSEDED",
]
AdminPrebakeBatchStatus = Literal[
    "QUEUED",
    "RUNNING",
    "COMPLETED",
    "PARTIAL_FAILED",
    "FAILED",
    "CANCELLED",
]

VTON_QUEUE_PRIORITY_WEIGHT: dict[str, int] = {
    "P1_PRIVATE_USER_TRYON": 1,
    "P2_MODEL_COMBO_ONDEMAND": 2,
    "P3_ADMIN_PREBAKE_BATCH": 3,
}

ADMIN_PREBAKE_MAX_COMBOS_LIMIT = 60
MODEL_ASSETS_BUCKET = "atelier-assets"
PRIVATE_TRYON_BUCKET = "atelier-private-tryon"
MODEL_STYLING_COMBO_UPDATED_EVENT = "model-styling:combo-updated"
MAX_COMBO_ENQUEUE_LOCKS = 512

STOREFRONT_PUBLIC_DIR = (REPO_ROOT / "apps" / "storefront" / "public").resolve()
STOREFRONT_IMAGES_DIR = (STOREFRONT_PUBLIC_DIR / "images").resolve()
STOREFRONT_STUDIO_LOOKS_DIR = (STOREFRONT_PUBLIC_DIR / "studio-looks").resolve()
STOREFRONT_PRODUCTS_DIR = (STOREFRONT_PUBLIC_DIR / "products").resolve()
STOREFRONT_CAMPAIGNS_DIR = (STOREFRONT_PUBLIC_DIR / "campaigns").resolve()
_ALLOWED_STATIC_ASSET_DIRS: tuple[Path, ...] = (
    STOREFRONT_IMAGES_DIR,
    STOREFRONT_STUDIO_LOOKS_DIR,
    STOREFRONT_PRODUCTS_DIR,
    STOREFRONT_CAMPAIGNS_DIR,
)
_STUDIO_LOOK_SEED_ALIASES: dict[str, tuple[str, ...]] = {
    "/studio-looks/base-model-male-front.jpg": (
        "/studio-looks/model-male-base.webp",
    ),
    "/studio-looks/base-model-male-back.jpg": (
        "/studio-looks/model-male-back.webp",
        "/studio-looks/model-male-base.webp",
    ),
}

_UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
    re.IGNORECASE,
)

_OUTFIT_SLOT_LABELS_VI: dict[str, str] = {
    "TOP": "Áo nam",
    "BOTTOM": "Quần nam",
    "ONE_PIECE": "Nguyên bộ",
    "OUTERWEAR": "Áo khoác nam",
    "FOOTWEAR": "Giày & Dép nam",
    "ACCESSORY": "Phụ kiện nam",
}

_SLOT_TO_CLOTH_TYPE: dict[str, str] = {
    "TOP": "upper",
    "BOTTOM": "lower",
    "ONE_PIECE": "overall",
    "OUTERWEAR": "outerwear",
}

_FEMININE_ONLY_GPU_GUARD_KEYWORDS: tuple[str, ...] = (
    "dam",
    "chan vay",
    "vay lien",
    "vay dam",
    "vay",
    "ao hai day",
    "ao 2 day",
    "camisole",
    "dress",
    "gown",
    "skirt",
    "miniskirt",
    "midi skirt",
    "maxi skirt",
    "skort",
    "sundress",
    "slip dress",
    "maxi dress",
    "midi dress",
    "mini dress",
)

_MALE_ALLOWED_ONE_PIECE_KEYWORDS: tuple[str, ...] = ("ao dai nam",)


# =============================================================================
# Pure Contract Helpers: Canonical Hash & Pre-GPU Safety Gate
# =============================================================================


_VIETNAMESE_DARK_SHADE_UNICODE_RE = re.compile(r"(?<!\w)đậm(?!\w)", re.IGNORECASE)
_VIETNAMESE_DARK_COLOR_ASCII_RE = re.compile(
    r"\b(xanh|xam|cam|nau|do|tim|vang|den|reu|be|ghi|jean|duong|la|hong|mau|indigo|navy|olive|than)\s+dam\b"
)


def _normalize_vietnamese_text(raw: str | None) -> str:
    if not raw:
        return ""
    nfc = _VIETNAMESE_DARK_SHADE_UNICODE_RE.sub("dark", unicodedata.normalize("NFC", raw))
    decomposed = unicodedata.normalize("NFD", nfc)
    stripped = "".join(ch for ch in decomposed if unicodedata.category(ch) != "Mn")
    replaced = stripped.replace("đ", "d").replace("Đ", "d").lower()
    replaced = re.sub(r"[_-]+", " ", replaced)
    replaced = re.sub(r"[^a-z0-9'\s]", " ", replaced)
    collapsed = re.sub(r"\s+", " ", replaced).strip()
    return _VIETNAMESE_DARK_COLOR_ASCII_RE.sub(r"\1 dark", collapsed)


def _matches_any_keyword(normalized: str, keywords: Sequence[str]) -> bool:
    if not normalized:
        return False
    for kw in keywords:
        if re.search(rf"(?:^|\s){re.escape(kw)}(?:\s|$)", normalized):
            return True
    return False


def _normalize_combo_id(raw_id: str) -> str:
    trimmed = raw_id.strip()
    return trimmed.lower() if _UUID_RE.match(trimmed) else trimmed


def _normalize_optional_combo_id(raw_id: str | None) -> str:
    if not raw_id:
        return "none"
    trimmed = raw_id.strip()
    if not trimmed:
        return "none"
    return _normalize_combo_id(trimmed)


def build_model_combo_canonical_string(
    *,
    studio_model_id: str,
    top_product_id: str | None = None,
    bottom_product_id: str | None = None,
    one_piece_product_id: str | None = None,
    outerwear_product_id: str | None = None,
) -> str:
    """
    Canonical studio-model outfit key matching `packages/contracts/src/model-styling.ts`.
    Strictly excludes `ACCESSORY`.
    """
    model_id = (studio_model_id or "").strip()
    if not model_id:
        raise ValueError("studio_model_id is required to compute model combo hash.")
    m = _normalize_combo_id(model_id)
    op = _normalize_optional_combo_id(one_piece_product_id)
    t = _normalize_optional_combo_id(top_product_id)
    b = _normalize_optional_combo_id(bottom_product_id)
    ow = _normalize_optional_combo_id(outerwear_product_id)
    return f"model={m}|one_piece={op}|top={t}|bottom={b}|outerwear={ow}"


def compute_model_combo_hash(
    *,
    studio_model_id: str,
    top_product_id: str | None = None,
    bottom_product_id: str | None = None,
    one_piece_product_id: str | None = None,
    outerwear_product_id: str | None = None,
) -> str:
    canonical = build_model_combo_canonical_string(
        studio_model_id=studio_model_id,
        top_product_id=top_product_id,
        bottom_product_id=bottom_product_id,
        one_piece_product_id=one_piece_product_id,
        outerwear_product_id=outerwear_product_id,
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


@dataclass(frozen=True)
class GpuRenderSlotMeta:
    slot: str
    product_id: str
    gender_affinity: str
    title: str | None = None
    garment_category: str | None = None
    flat_lay_image_url: str | None = None
    image_url: str | None = None


@dataclass(frozen=True)
class GpuValidationResult:
    valid: bool
    main_garment_slots: tuple[GpuRenderSlotMeta, ...] = ()
    code: str | None = None
    message_vi: str | None = None
    offending_slot: str | None = None
    offending_product_id: str | None = None


def _is_feminine_garment_blocked_on_male_model(item: GpuRenderSlotMeta) -> bool:
    affinity = (item.gender_affinity or "").strip().upper()
    if affinity == "FEMALE":
        return True

    normalized = _normalize_vietnamese_text(
        " ".join(p for p in (item.garment_category or "", item.title or "") if p)
    )
    sanitized = re.sub(
        r"(?:^|\s)dress (?:shirts?|pants?|trousers?|shoes?)(?:\s|$)",
        " ",
        normalized,
    )
    sanitized = re.sub(r"\s+", " ", sanitized).strip()

    if sanitized and _matches_any_keyword(sanitized, _FEMININE_ONLY_GPU_GUARD_KEYWORDS):
        return True

    if (item.slot or "").strip().upper() == "ONE_PIECE":
        if affinity == "MALE" or _matches_any_keyword(
            normalized, _MALE_ALLOWED_ONE_PIECE_KEYWORDS
        ):
            return False
        return True

    return False


def validate_model_combo_for_gpu_render(
    *,
    studio_model_gender: str,
    slots_with_meta: Sequence[GpuRenderSlotMeta | dict[str, Any]],
) -> GpuValidationResult:
    """
    Pre-GPU safety gate 100% aligned with `validateModelComboForGpuRender` in
    `packages/contracts/src/model-styling.ts`.
    Hard-blocks:
      - ACCESSORY_NOT_ALLOWED_ON_GPU
      - EMPTY_MAIN_GARMENTS
      - CONFLICTING_ONE_PIECE_AND_SEPARATES
      - MODEL_GARMENT_GENDER_MISMATCH
    """
    normalized_gender = (studio_model_gender or "").strip().upper()
    items: list[GpuRenderSlotMeta] = []
    for raw in slots_with_meta:
        if isinstance(raw, GpuRenderSlotMeta):
            items.append(
                GpuRenderSlotMeta(
                    slot=raw.slot.strip().upper(),
                    product_id=raw.product_id.strip(),
                    gender_affinity=(raw.gender_affinity or "UNISEX").strip().upper(),
                    title=raw.title,
                    garment_category=raw.garment_category,
                    flat_lay_image_url=raw.flat_lay_image_url,
                    image_url=raw.image_url,
                )
            )
        elif isinstance(raw, dict):
            slot_val = str(raw.get("slot") or "").strip().upper()
            pid_val = str(raw.get("productId") or raw.get("product_id") or "").strip()
            aff_val = str(
                raw.get("genderAffinity") or raw.get("gender_affinity") or "UNISEX"
            ).strip().upper()
            items.append(
                GpuRenderSlotMeta(
                    slot=slot_val,
                    product_id=pid_val,
                    gender_affinity=aff_val,
                    title=raw.get("title"),
                    garment_category=raw.get("garmentCategory") or raw.get("garment_category"),
                    flat_lay_image_url=raw.get("flatLayImageUrl") or raw.get("flat_lay_image_url"),
                    image_url=raw.get("imageUrl") or raw.get("image_url"),
                )
            )

    # 1. Hard-block ACCESSORY / FOOTWEAR / TryOnGarmentCategory.NONE on GPU pipeline
    for entry in items:
        if entry.slot in ("ACCESSORY", "FOOTWEAR") or (entry.garment_category or "").strip().upper() == "NONE":
            return GpuValidationResult(
                valid=False,
                code="ACCESSORY_NOT_ALLOWED_ON_GPU",
                message_vi=(
                    "Giày dép, nước hoa và phụ kiện (ACCESSORY / FOOTWEAR / NONE) không được phép đẩy sang GPU VTON; "
                    "hãy kết xuất qua tầng Composite 2D."
                ),
                offending_slot=entry.slot or "ACCESSORY",
                offending_product_id=entry.product_id or None,
            )

    main_entries = [
        entry
        for entry in items
        if entry.slot in ("TOP", "BOTTOM", "ONE_PIECE", "OUTERWEAR") and entry.product_id
    ]

    # 2. Reject empty main garments
    if not main_entries:
        return GpuValidationResult(
            valid=False,
            code="EMPTY_MAIN_GARMENTS",
            message_vi=(
                "Cần ít nhất một trang phục chính (TOP, BOTTOM, ONE_PIECE hoặc OUTERWEAR) "
                "trước khi gửi lên GPU."
            ),
        )

    # 3. Reject conflicting ONE_PIECE with TOP or BOTTOM
    has_one_piece = any(entry.slot == "ONE_PIECE" for entry in main_entries)
    conflicting_sep = next(
        (entry for entry in main_entries if entry.slot in ("TOP", "BOTTOM")),
        None,
    )
    if has_one_piece and conflicting_sep is not None:
        return GpuValidationResult(
            valid=False,
            code="CONFLICTING_ONE_PIECE_AND_SEPARATES",
            message_vi=(
                "Không thể kết xuất đồng thời Nguyên bộ (ONE_PIECE) cùng Áo (TOP) "
                "hoặc Quần (BOTTOM) trên GPU."
            ),
            offending_slot=conflicting_sep.slot,
            offending_product_id=conflicting_sep.product_id,
        )

    # 4. Hard-block gender mismatch (UNISEX allowed on both FEMALE & MALE unless feminine-only on MALE)
    for entry in main_entries:
        if normalized_gender == "MALE":
            if _is_feminine_garment_blocked_on_male_model(entry):
                label = (
                    (entry.title or "").strip()
                    or (entry.garment_category or "").strip()
                    or _OUTFIT_SLOT_LABELS_VI.get(entry.slot, entry.slot)
                )
                return GpuValidationResult(
                    valid=False,
                    code="MODEL_GARMENT_GENDER_MISMATCH",
                    message_vi=(
                        f"Chặn kết xuất GPU: {label} không phù hợp với Người mẫu Nam "
                        "(MODEL_GARMENT_GENDER_MISMATCH)."
                    ),
                    offending_slot=entry.slot,
                    offending_product_id=entry.product_id,
                )
        elif normalized_gender == "FEMALE":
            if entry.gender_affinity == "MALE":
                label = (
                    (entry.title or "").strip()
                    or (entry.garment_category or "").strip()
                    or _OUTFIT_SLOT_LABELS_VI.get(entry.slot, entry.slot)
                )
                return GpuValidationResult(
                    valid=False,
                    code="MODEL_GARMENT_GENDER_MISMATCH",
                    message_vi=(
                        f"Chặn kết xuất GPU: {label} thuộc dòng Nam, không phù hợp với "
                        "Người mẫu Nữ (MODEL_GARMENT_GENDER_MISMATCH)."
                    ),
                    offending_slot=entry.slot,
                    offending_product_id=entry.product_id,
                )

    return GpuValidationResult(valid=True, main_garment_slots=tuple(main_entries))


class ModelComboValidationError(Exception):
    """Domain validation error (HTTP 422) raised before queueing or touching GPU."""

    def __init__(
        self,
        *,
        code: str,
        message: str,
        status_code: int = 422,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code
        self.details = details or {}


class ModelComboUpstreamError(Exception):
    """Error raised when catalog-lookbook (:4002) or media-pipeline (:4003) fails."""

    def __init__(
        self,
        *,
        code: str,
        message: str,
        status_code: int = 502,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code
        self.details = details or {}


class _GpuSlotSupersededError(Exception):
    """Internal control-flow signal when a queued P2 job is superseded before GPU execution."""


# =============================================================================
# In-Process Single-GPU Strict Priority Arbiter (P1 > P2 > P3, concurrency = 1)
# =============================================================================


@dataclass
class _WaiterState:
    priority_class: str
    priority_weight: int
    job_id: str | None
    event: asyncio.Event = field(default_factory=asyncio.Event)
    granted: bool = False
    cancelled: bool = False
    current_entry: _HeapEntry | None = None


@dataclass(order=True)
class _HeapEntry:
    priority_weight: int
    seq: int
    state: _WaiterState = field(compare=False)
    obsolete: bool = field(default=False, compare=False)


class _GpuSlotArbiter:
    """
    Strict single-concurrency (`max_concurrent_gpu_jobs = 1`) priority arbiter
    enforcing `P1_PRIVATE_USER_TRYON (1) < P2_MODEL_COMBO_ONDEMAND (2) < P3_ADMIN_PREBAKE_BATCH (3)`
    with FIFO ordering within each priority tier, zero-copy promotion (`P3 -> P2`),
    and safe cooperative cancellation (`Per-User Supersede`).
    """

    def __init__(self, *, max_concurrent_gpu_jobs: int = 1) -> None:
        self._max_concurrent_gpu_jobs = max(1, int(max_concurrent_gpu_jobs))
        self._active_gpu_jobs = 0
        self._seq = 0
        self._lock = asyncio.Lock()
        self._heap: list[_HeapEntry] = []
        self._waiters_by_job_id: dict[str, _WaiterState] = {}

    @property
    def max_concurrent_gpu_jobs(self) -> int:
        return self._max_concurrent_gpu_jobs

    @property
    def active_gpu_jobs(self) -> int:
        return self._active_gpu_jobs

    def _next_seq(self) -> int:
        self._seq += 1
        return self._seq

    def _live_entries_sorted(self) -> list[_HeapEntry]:
        live = [
            e
            for e in self._heap
            if not e.obsolete and not e.state.cancelled and not e.state.granted
        ]
        live.sort(key=lambda e: (e.priority_weight, e.seq))
        return live

    def _dispatch_next_locked(self) -> None:
        while self._active_gpu_jobs < self._max_concurrent_gpu_jobs and self._heap:
            entry = heapq.heappop(self._heap)
            st = entry.state
            if entry.obsolete or st.cancelled or st.granted:
                continue
            st.granted = True
            self._active_gpu_jobs += 1
            if st.job_id and self._waiters_by_job_id.get(st.job_id) is st:
                self._waiters_by_job_id.pop(st.job_id, None)
            st.event.set()

    def _prune_dead_heap_entries_locked(self) -> None:
        if len(self._heap) > 64:
            self._heap = [
                e
                for e in self._heap
                if not e.obsolete and not e.state.cancelled and not e.state.granted
            ]
            heapq.heapify(self._heap)

    @asynccontextmanager
    async def acquire(
        self,
        priority_class: str,
        *,
        job_id: str | None = None,
    ) -> AsyncIterator[None]:
        weight = VTON_QUEUE_PRIORITY_WEIGHT.get(priority_class)
        if weight is None:
            raise ValueError(f"Unsupported VTON queue priority class: {priority_class!r}")

        state: _WaiterState | None = None
        async with self._lock:
            live_waiters = self._live_entries_sorted()
            if self._active_gpu_jobs < self._max_concurrent_gpu_jobs and not live_waiters:
                self._active_gpu_jobs += 1
            else:
                state = _WaiterState(
                    priority_class=priority_class,
                    priority_weight=weight,
                    job_id=job_id,
                )
                entry = _HeapEntry(
                    priority_weight=weight,
                    seq=self._next_seq(),
                    state=state,
                )
                state.current_entry = entry
                heapq.heappush(self._heap, entry)
                if job_id:
                    self._waiters_by_job_id[job_id] = state

        if state is not None:
            try:
                await state.event.wait()
            except BaseException:
                async with self._lock:
                    state.cancelled = True
                    if job_id and self._waiters_by_job_id.get(job_id) is state:
                        self._waiters_by_job_id.pop(job_id, None)
                    if state.granted:
                        state.granted = False
                        self._active_gpu_jobs = max(0, self._active_gpu_jobs - 1)
                        self._dispatch_next_locked()
                    self._prune_dead_heap_entries_locked()
                raise

            if state.cancelled and not state.granted:
                raise _GpuSlotSupersededError()

        try:
            yield
        finally:
            async with self._lock:
                self._active_gpu_jobs = max(0, self._active_gpu_jobs - 1)
                self._dispatch_next_locked()
                self._prune_dead_heap_entries_locked()

    async def promote(self, job_id: str, new_priority_class: str) -> bool:
        new_weight = VTON_QUEUE_PRIORITY_WEIGHT.get(new_priority_class)
        if new_weight is None or not job_id:
            return False
        async with self._lock:
            state = self._waiters_by_job_id.get(job_id)
            if state is None or state.granted or state.cancelled:
                return False
            if new_weight >= state.priority_weight:
                return False
            if state.current_entry is not None:
                state.current_entry.obsolete = True
            state.priority_class = new_priority_class
            state.priority_weight = new_weight
            new_entry = _HeapEntry(
                priority_weight=new_weight,
                seq=self._next_seq(),
                state=state,
            )
            state.current_entry = new_entry
            heapq.heappush(self._heap, new_entry)
            return True

    async def cancel(self, job_id: str) -> bool:
        if not job_id:
            return False
        async with self._lock:
            state = self._waiters_by_job_id.pop(job_id, None)
            if state is None or state.granted:
                return False
            state.cancelled = True
            if state.current_entry is not None:
                state.current_entry.obsolete = True
            state.event.set()
            self._prune_dead_heap_entries_locked()
            return True

    def queue_stats(self) -> dict[str, int]:
        live = self._live_entries_sorted()
        q_p1 = sum(1 for e in live if e.state.priority_class == "P1_PRIVATE_USER_TRYON")
        q_p2 = sum(1 for e in live if e.state.priority_class == "P2_MODEL_COMBO_ONDEMAND")
        q_p3 = sum(1 for e in live if e.state.priority_class == "P3_ADMIN_PREBAKE_BATCH")
        return {
            "activeGpuJobs": self._active_gpu_jobs,
            "maxConcurrentGpuJobs": self._max_concurrent_gpu_jobs,
            "queuedP1": q_p1,
            "queuedP2": q_p2,
            "queuedP3": q_p3,
        }

    def queue_position(self, job_id: str) -> int | None:
        if not job_id:
            return None
        live = self._live_entries_sorted()
        for idx, entry in enumerate(live, start=1):
            if entry.state.job_id == job_id:
                return idx
        return None


# =============================================================================
# In-Flight Job State Tracking & Main Scheduler Service
# =============================================================================


@dataclass
class _InflightComboJob:
    job_id: str
    combo_hash: str
    studio_model_id: str
    priority_class: str
    requested_by_user_id: str | None
    batch_id: str | None
    slots_dict: dict[str, Any]
    quality_mode: str
    force_rerender: bool
    studio_model: dict[str, Any]
    main_garments: tuple[GpuRenderSlotMeta, ...]
    accessory_overlay: dict[str, Any] | None
    batch_ids: list[str] = field(default_factory=list)
    subscriber_user_ids: list[str] = field(default_factory=list)
    status: str = "QUEUED"
    cancelled_superseded: bool = False
    task: asyncio.Task[None] | None = None


def _iso_or_none(dt: datetime | None) -> str | None:
    if dt is None:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.isoformat()


def _unwrap_api_envelope(payload: Any) -> dict[str, Any]:
    if isinstance(payload, dict):
        inner = payload.get("data")
        if isinstance(inner, dict):
            return inner
        return payload
    return {}


STUDIO_NEUTRAL_BG_RGB: tuple[int, int, int] = (246, 244, 240)


def _composite_rgba_onto_studio_neutral(
    raw_bytes: bytes,
    bg_rgb: tuple[int, int, int] = STUDIO_NEUTRAL_BG_RGB,
) -> bytes:
    """
    Composite any transparent/semi-transparent input image onto neutral studio RGB(246, 244, 240)
    before feeding CatVTON so `(0,0,0,0)` pixels never collapse into opaque black `(0,0,0)`.
    Opaque RGB/L images return `raw_bytes` untouched (0 byte change).
    """
    with Image.open(io.BytesIO(raw_bytes)) as img:
        has_alpha = img.mode in ("RGBA", "LA", "PA") or (
            img.mode == "P" and "transparency" in img.info
        )
        if not has_alpha:
            return raw_bytes
        transposed = ImageOps.exif_transpose(img).convert("RGBA")
        alpha_arr = np.asarray(transposed.getchannel("A"), dtype=np.uint8)
        if int(alpha_arr.min()) >= 255:
            return raw_bytes
        bg = Image.new("RGBA", transposed.size, (*bg_rgb, 255))
        composited = Image.alpha_composite(bg, transposed).convert("RGB")
        buf = io.BytesIO()
        composited.save(buf, format="PNG")
        return buf.getvalue()


def _is_corrupt_opaque_black_corner_image(raw_bytes: bytes) -> bool:
    """Detect legacy cached images whose 4 corners are opaque (`alpha >= 220`) and dark (`luma < 25`)."""
    try:
        with Image.open(io.BytesIO(raw_bytes)) as img:
            rgba = np.asarray(ImageOps.exif_transpose(img).convert("RGBA"), dtype=np.float32)
    except Exception:
        return True
    h, w = rgba.shape[:2]
    if h < 4 or w < 4:
        return True
    pad = min(4, h // 4, w // 4)
    patches = np.concatenate(
        (
            rgba[:pad, :pad].reshape(-1, 4),
            rgba[:pad, w - pad :].reshape(-1, 4),
            rgba[h - pad :, :pad].reshape(-1, 4),
            rgba[h - pad :, w - pad :].reshape(-1, 4),
        ),
        axis=0,
    )
    mean_alpha = float(patches[:, 3].mean())
    luma = 0.299 * patches[:, 0] + 0.587 * patches[:, 1] + 0.114 * patches[:, 2]
    return mean_alpha >= 220.0 and float(luma.mean()) < 25.0


def _decode_true_rgba_base(
    raw_bytes: bytes | None,
    target_wh: tuple[int, int],
) -> tuple[np.ndarray, np.ndarray] | None:
    """Extract aligned `(rgb_u8, alpha_u8)` from `base_person_bytes` via `ImageOps.fit(..., centering=(0.5, 0.5))`."""
    if not raw_bytes:
        return None
    try:
        with Image.open(io.BytesIO(raw_bytes)) as img:
            has_alpha = img.mode in ("RGBA", "LA", "PA") or (
                img.mode == "P" and "transparency" in img.info
            )
            if not has_alpha:
                return None
            transposed = ImageOps.exif_transpose(img).convert("RGBA")
            bw, bh = transposed.size
            tw, th = target_wh
            if bw <= 0 or bh <= 0 or abs((bw / bh) - (tw / th)) > 0.12:
                return None
            if (bw, bh) != (tw, th):
                transposed = ImageOps.fit(
                    transposed,
                    (tw, th),
                    method=Image.Resampling.BILINEAR,
                    centering=(0.5, 0.5),
                )
            rgba_arr = np.asarray(transposed, dtype=np.uint8)
            a_arr = rgba_arr[:, :, 3]
            if int(a_arr.min()) >= 245 or float((a_arr > 24).mean()) < 0.04:
                return None
            return rgba_arr[:, :, :3], a_arr
    except Exception:
        return None


def _decode_true_rgba_alpha(
    raw_bytes: bytes | None,
    target_wh: tuple[int, int],
) -> np.ndarray | None:
    """Extract normalized alpha mask from `base_person_bytes` only when it has real transparency & matching aspect."""
    decoded = _decode_true_rgba_base(raw_bytes, target_wh)
    return decoded[1] if decoded is not None else None


def _floodfill_uniform_border_bg_mask(rgb_f: np.ndarray, alpha_u8: np.ndarray) -> np.ndarray | None:
    """Flood-fill border-connected uniform studio backdrop (neutral light, white, or dark box) from all 4 corners."""
    h, w = rgb_f.shape[:2]
    if h < 8 or w < 8:
        return None
    corners = [(2, 2), (w - 3, 2), (2, h - 3), (w - 3, h - 3)]
    samples = np.array([rgb_f[cy, cx] for cx, cy in corners if alpha_u8[cy, cx] > 180], dtype=np.float32)
    if len(samples) < 3:
        return None
    med_rgb = np.median(samples, axis=0)
    if float(np.max(np.abs(samples - med_rgb))) > 42.0:
        return None
    chroma_corners = float(np.max(med_rgb) - np.min(med_rgb))
    if chroma_corners > 48.0:
        return None

    dist = (
        np.abs(rgb_f[:, :, 0] - med_rgb[0]) * 0.34
        + np.abs(rgb_f[:, :, 1] - med_rgb[1]) * 0.40
        + np.abs(rgb_f[:, :, 2] - med_rgb[2]) * 0.26
    )
    chroma_map = np.max(rgb_f, axis=2) - np.min(rgb_f, axis=2)
    cand = (dist < 32.0) & (chroma_map < 52.0) & (alpha_u8 > 10)

    border = np.zeros((h, w), dtype=bool)
    border[0, :] = cand[0, :]
    border[-1, :] = cand[-1, :]
    border[:, 0] = cand[:, 0]
    border[:, -1] = cand[:, -1]
    if not np.any(border):
        return None

    labeled, _ = ndimage.label(cand)
    seeds = np.unique(labeled[border])
    seeds = seeds[seeds > 0]
    if len(seeds) == 0:
        return None
    bg_mask = np.isin(labeled, seeds)
    fg_cov = 1.0 - float(bg_mask.mean())
    # Guard against wiping solid-color synthetic unit-test frames (`0.05 <= cov <= 0.95`).
    return bg_mask if (0.05 <= fg_cov <= 0.95) else None


def _build_tailored_sleeve_base_mask(base_alpha: np.ndarray) -> np.ndarray:
    """
    Shave off `model-male-base.webp`'s short-sleeve tee bicep flare (`y = 0.17..0.31*H`) by connecting
    the true shoulder cap (`0.168*H`) smoothly to the bare upper-forearm (`0.325*H`) for tailored long sleeves.
    """
    h, w = base_alpha.shape
    mask = (base_alpha > 120).copy()
    y_sh, y_fa = int(0.168 * h), int(0.325 * h)
    if y_fa <= y_sh or y_fa >= h:
        return mask
    xs_sh = np.where(mask[y_sh, :])[0]
    xs_fa = np.where(mask[y_fa, :])[0]
    if len(xs_sh) >= 20 and len(xs_fa) >= 20:
        l_sh, r_sh = float(xs_sh.min()), float(xs_sh.max())
        l_fa, r_fa = float(xs_fa.min()), float(xs_fa.max())
        for y in range(y_sh, y_fa + 1):
            t = (y - y_sh) / float(max(1, y_fa - y_sh))
            lx = int(round(l_sh + (l_fa - l_sh) * t)) - 1
            rx = int(round(r_sh + (r_fa - r_sh) * t)) + 1
            if lx > 0:
                mask[y, :lx] = False
            if rx < w - 1:
                mask[y, rx + 1 :] = False
    return mask


def _extract_clean_studio_person_rgba_webp(
    rendered_bytes: bytes,
    base_person_bytes: bytes | None = None,
) -> bytes:
    """
    Post-CatVTON Studio RGBA background extractor & dark-stage (`#141210`) halo decontaminator:
      1. Runs SegFormer-B2 directly on un-poisoned RGB when `base_alpha` is present (0 artificial
         slate ring around `base_alpha` -> 0 white shoulder wings on grey/pastel blazers & 0 gouges
         on cream tees, mint shirts, 3/4 rolled sleeves, or cream khaki shorts `4fe3d91be71c`!).
      2. Clamps outer VAE white-wall clouds, seals `< 1400px` underarm crease ovals + Telea poplin
         RGB blend on long white shirts, heals pale cuff-glove ghosts & clamps anatomical hand boxes
         (`y = 0.452..0.595*H`), opens armpit-to-waist & thumb-to-shorts clefts, and clears inter-leg slots.
      3. Smooth anti-staircase garment contour + dark-stage premultiplied interior-RGB defringe (`#141210`
         zero-chalk-rim), `alpha == 0` at all 4 corners, encoded as `WebP RGBA` (`q=92`, `alpha_q=95`).
    """
    with Image.open(io.BytesIO(rendered_bytes)) as src_img:
        transposed = ImageOps.exif_transpose(src_img).convert("RGBA")
        rgba = np.asarray(transposed, dtype=np.uint8).copy()

    h, w = rgba.shape[:2]
    rgb_u8 = rgba[:, :, :3]
    rgb_f = rgb_u8.astype(np.float32)
    orig_alpha = rgba[:, :, 3].copy()
    luma_map = 0.299 * rgb_f[:, :, 0] + 0.587 * rgb_f[:, :, 1] + 0.114 * rgb_f[:, :, 2]
    chroma_map = np.max(rgb_f, axis=2) - np.min(rgb_f, axis=2)

    yy = np.arange(h, dtype=np.float32)[:, None]
    xx = np.arange(w, dtype=np.float32)[None, :]
    y_frac = yy / float(max(1, h - 1))
    x_frac = xx / float(max(1, w - 1))

    # 1. Sample 4-corner median backdrop & run border-connected flood-fill fallback
    med_bg: np.ndarray | None = None
    if h >= 8 and w >= 8:
        corner_coords = ((2, 2), (w - 3, 2), (2, h - 3), (w - 3, h - 3))
        samples = np.array(
            [rgb_f[cy, cx] for cx, cy in corner_coords if orig_alpha[cy, cx] > 180],
            dtype=np.float32,
        )
        if len(samples) >= 3:
            cand_med = np.median(samples, axis=0)
            if (
                float(np.max(np.abs(samples - cand_med))) <= 42.0
                and float(np.max(cand_med) - np.min(cand_med)) <= 48.0
            ):
                med_bg = cand_med

    stripped = _strip_studio_white_border_floodfill(rgba)
    flood_bg = _floodfill_uniform_border_bg_mask(rgb_f, orig_alpha)
    border_alpha = stripped[:, :, 3].copy()
    if float((border_alpha > 24).mean()) < 0.05:
        border_alpha = orig_alpha.copy()
    if flood_bg is not None:
        border_alpha[flood_bg] = 0

    # 2. Decode base RGBA (`rgb` + `alpha`) and run SegFormer-B2 (un-poisoned when `base_alpha` exists!)
    base_decoded = _decode_true_rgba_base(base_person_bytes, (w, h))
    base_rgb = base_decoded[0] if base_decoded is not None else None
    base_alpha = base_decoded[1] if base_decoded is not None else None
    is_light_studio_bg = med_bg is not None and float(med_bg.mean()) > 205.0
    bg_diff_full = (
        np.max(np.abs(rgb_f - med_bg[None, None, :]), axis=2)
        if med_bg is not None
        else np.full((h, w), 255.0, dtype=np.float32)
    )
    is_skin_px = ((rgb_f[:, :, 0] - rgb_f[:, :, 1]) > 12.0) & ((rgb_f[:, :, 0] - rgb_f[:, :, 2]) > 26.0)

    tailored_base: np.ndarray | None = None
    dist_base: np.ndarray | None = None
    dist_tailored: np.ndarray | None = None
    eroded_tailored_3: np.ndarray | None = None
    deep_sh: np.ndarray | None = None
    deep_fa: np.ndarray | None = None
    hand_base_1: np.ndarray | None = None
    if base_alpha is not None:
        base_solid = base_alpha > 120
        dist_base = ndimage.distance_transform_edt(~base_solid)
        tailored_base = _build_tailored_sleeve_base_mask(base_alpha)
        dist_tailored = ndimage.distance_transform_edt(~tailored_base)
        eroded_tailored_3 = (
            cv2.erode(
                tailored_base.astype(np.uint8) * 255,
                cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7)),
                iterations=1,
            )
            > 0
        )
        r_sh = max(2, int(round(w * 0.013)))
        r_fa = max(2, int(round(w * 0.010)))
        deep_sh = (
            cv2.erode(
                (base_alpha > 200).astype(np.uint8) * 255,
                cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * r_sh + 1, 2 * r_sh + 1)),
            )
            > 0
        )
        deep_fa = (
            cv2.erode(
                (base_alpha > 200).astype(np.uint8) * 255,
                cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * r_fa + 1, 2 * r_fa + 1)),
            )
            > 0
        )
        hand_base_1 = base_alpha >= 40

    wall_bg = np.zeros((h, w), dtype=bool)
    probe_u8 = rgb_u8
    if is_light_studio_bg and base_alpha is None:
        # Only use border-connected slate probe when `base_alpha is None` (opaque RGB base model fallback)
        gx = cv2.Sobel(luma_map, cv2.CV_32F, 1, 0, ksize=3)
        gy = cv2.Sobel(luma_map, cv2.CV_32F, 0, 1, ksize=3)
        seam_b = cv2.hypot(gx, gy) > 10.5
        ch_box = (y_frac >= 0.20) & (y_frac <= 0.38) & (x_frac >= 0.41) & (x_frac <= 0.59)
        ch_white = (
            int(np.count_nonzero(ch_box)) >= 20
            and float(np.percentile(luma_map[ch_box], 75)) >= 198.0
            and float(np.median(chroma_map[ch_box])) <= 22.0
        )
        core_fb = (
            (y_frac >= 0.14)
            & (y_frac <= 0.86)
            & (x_frac >= 0.27)
            & (x_frac <= 0.73)
            & (~((x_frac >= 0.487) & (x_frac <= 0.513) & (y_frac >= 0.56)))
            & (luma_map >= 196.0)
            if ch_white
            else np.zeros((h, w), dtype=bool)
        )
        wcand = (~core_fb) & (~seam_b) & (bg_diff_full <= 18.0) & (chroma_map <= 16.0) & (luma_map >= 210.0)
        tb = np.zeros((h, w), dtype=bool)
        tb[0, :], tb[-1, :], tb[:, 0], tb[:, -1] = wcand[0, :], wcand[-1, :], wcand[:, 0], wcand[:, -1]
        if np.any(tb):
            lbl_t, _ = ndimage.label(wcand)
            st = np.unique(lbl_t[tb])
            st = st[st > 0]
            if len(st) > 0:
                cwb = np.isin(lbl_t, st)
                if 0.05 <= (1.0 - float(cwb.mean())) <= 0.95:
                    wall_bg = cwb
                    probe_u8 = rgb_u8.copy()
                    probe_u8[wall_bg] = (118, 126, 138)

    rgb_pil = Image.fromarray(probe_u8, mode="RGB")
    seg_res = _run_segformer_class_map(rgb_pil) or _run_segformer_b0_class_map(rgb_pil)
    seg_fg: np.ndarray | None = None
    pred_map: np.ndarray | None = None
    is_long_white_top = False
    is_any_white_top = False
    is_light_shoulder_top = False
    is_light_long_sleeve_top = False
    hip_wall_strip = np.zeros((h, w), dtype=bool)
    light_torso_crown = np.zeros((h, w), dtype=bool)
    if seg_res is not None:
        pred_map, _ = seg_res
        cand_fg = (pred_map > 0) & (~wall_bg)
        if np.any(pred_map == 4):
            upper_closed = (
                cv2.morphologyEx(
                    (pred_map == 4).astype(np.uint8) * 255,
                    cv2.MORPH_CLOSE,
                    cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5)),
                )
                > 0
            )
            cand_fg = (cand_fg | upper_closed) & (~wall_bg)

        if is_light_studio_bg and deep_sh is not None and deep_fa is not None:
            min_z = max(16, int(0.00005 * h * w))

            def _is_light_zone(
                zm: np.ndarray,
                min_med: float = 188.0,
                max_chr: float = 24.0,
                check_skin_frac: bool = True,
            ) -> bool:
                if int(np.count_nonzero(zm)) < min_z:
                    return False
                rg = float(np.median(rgb_f[:, :, 0][zm] - rgb_f[:, :, 1][zm]))
                rb = float(np.median(rgb_f[:, :, 0][zm] - rgb_f[:, :, 2][zm]))
                z_luma = luma_map[zm]
                med_zl = float(np.median(z_luma))
                if med_zl < 185.0 and (rg > 12.0) and (rb > 26.0):
                    return False
                if check_skin_frac and med_zl < 185.0 and float(np.count_nonzero(is_skin_px[zm])) / float(np.count_nonzero(zm)) >= 0.28:
                    return False
                return (med_zl >= min_med or float(np.percentile(z_luma, 75)) >= 208.0) and float(np.median(chroma_map[zm])) <= max_chr

            ch_zone = (y_frac >= 0.20) & (y_frac <= 0.38) & (x_frac >= 0.40) & (x_frac <= 0.60) & deep_sh
            ch_med_luma = float(np.median(luma_map[ch_zone])) if int(np.count_nonzero(ch_zone)) >= min_z else 0.0
            sh_cap_l = (y_frac >= 0.145) & (y_frac <= 0.235) & (x_frac < 0.365) & deep_sh
            sh_cap_r = (y_frac >= 0.145) & (y_frac <= 0.235) & (x_frac > 0.635) & deep_sh
            sh_l_zone = (y_frac >= 0.16) & (y_frac <= 0.28) & (x_frac < 0.355) & deep_sh
            sh_r_zone = (y_frac >= 0.16) & (y_frac <= 0.28) & (x_frac > 0.645) & deep_sh
            fa_l_zone = (y_frac >= 0.365) & (y_frac <= 0.455) & (x_frac < 0.355) & deep_fa
            fa_r_zone = (y_frac >= 0.365) & (y_frac <= 0.455) & (x_frac > 0.645) & deep_fa

            is_light_shoulder_top = (
                ch_med_luma >= 208.0
                and _is_light_zone(ch_zone, 208.0, 24.0)
                and _is_light_zone(sh_cap_l, 145.0, 36.0)
                and _is_light_zone(sh_cap_r, 145.0, 36.0)
                and (_is_light_zone(sh_cap_l, 190.0, 26.0) or _is_light_zone(sh_cap_r, 190.0, 26.0))
            )
            has_any_light_forearm = _is_light_zone(fa_l_zone, 188.0, 22.0) or _is_light_zone(fa_r_zone, 188.0, 22.0)
            is_light_long_sleeve_top = is_light_shoulder_top and has_any_light_forearm

            ch_w = ch_med_luma >= 222.0 and _is_light_zone(ch_zone, 188.0, 21.0, False)
            sh_w = ch_w and _is_light_zone(sh_l_zone, 188.0, 21.0, False) and _is_light_zone(sh_r_zone, 188.0, 21.0, False)
            is_any_white_top = sh_w
            is_long_white_top = sh_w and (
                _is_light_zone((y_frac >= 0.34) & (y_frac <= 0.46) & ((x_frac < 0.355) | (x_frac > 0.645)) & deep_fa, 188.0, 21.0)
                or has_any_light_forearm
            )
        elif is_light_studio_bg and np.any(pred_map == 4):
            ch_med_luma = float(np.median(luma_map[pred_map == 4]))
            lat_fa = (y_frac >= 0.33) & (y_frac <= 0.46) & ((x_frac < 0.37) | (x_frac > 0.63))
            is_light_shoulder_top = ch_med_luma >= 208.0 and float(np.median(chroma_map[pred_map == 4])) <= 24.0
            is_light_long_sleeve_top = is_light_shoulder_top and int(np.count_nonzero((pred_map == 4) & lat_fa)) >= max(60, int(0.0009 * h * w))
            is_any_white_top = ch_med_luma >= 222.0 and float(np.median(chroma_map[pred_map == 4])) <= 20.0
            is_long_white_top = is_any_white_top and is_light_long_sleeve_top
        else:
            ch_med_luma = 0.0

        # 2a. Outer VAE white-wall cloud clamp (`dist_base` on long white shirt; border-connected `15x15` open wall field on others!)
        if is_light_studio_bg and base_alpha is not None and not np.any(pred_map[: int(0.16 * h), :] == 1):
            collar_bump = 4.5 * np.exp(-(((x_frac - 0.50) / 0.085) ** 2 + ((y_frac - 0.145) / 0.048) ** 2))
            if is_long_white_top and dist_base is not None:
                allow_w = np.interp(y_frac, [0.06, 0.14, 0.22, 0.30, 0.42, 0.52], [1.0, 1.5, 2.5, 3.5, 4.8, 8.0]) + collar_bump
                cand_fg[(y_frac >= 0.05) & (y_frac < 0.52) & (luma_map >= 202.0) & (chroma_map <= 18.0) & (dist_base > allow_w)] = False
            elif dist_base is not None:
                pure_wf = (~is_skin_px) & (luma_map >= 232.0) & (chroma_map <= 9.5) & (bg_diff_full <= 9.5)
                open_wf = (
                    cv2.morphologyEx(
                        pure_wf.astype(np.uint8) * 255,
                        cv2.MORPH_OPEN,
                        cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (13, 13)),
                    )
                    > 0
                )
                wf_lbl, wf_n = ndimage.label(open_wf)
                if wf_n > 0:
                    b_ids = np.unique(
                        np.concatenate([wf_lbl[0, :], wf_lbl[-1, :], wf_lbl[:, 0], wf_lbl[:, -1]])
                    )
                    b_ids = b_ids[b_ids > 0]
                    if len(b_ids) > 0:
                        cand_fg[(y_frac >= 0.05) & (y_frac < 0.52) & np.isin(wf_lbl, b_ids) & (dist_base > (1.0 + collar_bump))] = False

        # 2b. Light shoulder crown, torso core & long-sleeve recovery (`eroded_tailored_3` + `L <-> R` mirror symmetry)
        if is_light_shoulder_top and not is_long_white_top and eroded_tailored_3 is not None and base_alpha is not None:
            light_torso_crown = (
                (y_frac >= 0.102)
                & ((y_frac <= 0.228) | ((y_frac <= 0.425) & (x_frac >= 0.375) & (x_frac <= 0.625)))
                & eroded_tailored_3
                & (~(is_skin_px & (luma_map < 185.0)))
                & (luma_map >= 195.0)
                & (chroma_map <= 34.0)
            )
            cand_fg |= light_torso_crown
        if (is_long_white_top or is_light_long_sleeve_top) and eroded_tailored_3 is not None and dist_tailored is not None and base_alpha is not None:
            y_slv_max = 0.485 if is_long_white_top else 0.465
            min_slv_l = 198.0 if is_long_white_top else 192.0
            cand_fg |= (
                (y_frac >= 0.125)
                & (y_frac <= y_slv_max)
                & eroded_tailored_3
                & (~is_skin_px)
                & (luma_map >= min_slv_l)
                & (chroma_map <= 24.0)
            )
            fa0, fa1 = int(0.14 * h), int(0.49 * h)
            bx = np.where(base_alpha[int(0.20 * h) : int(0.50 * h), :] > 128)[1]
            cx_s = int(round(float(np.median(bx)))) if len(bx) >= 32 else (w // 2)
            xs_m = np.clip(2 * cx_s - np.arange(w), 0, w - 1)
            allow_pts = [1.5, 2.0, 3.0, 3.8, 5.5] if is_long_white_top else [1.6, 2.0, 2.3, 2.5, 2.8]
            arm_allow = np.interp(y_frac[fa0:fa1, :], [0.14, 0.24, 0.34, 0.43, 0.49], allow_pts)
            arm_env = (
                (dist_tailored[fa0:fa1, :] <= arm_allow)
                & (~is_skin_px[fa0:fa1, :])
                & (luma_map[fa0:fa1, :] >= (202.0 if is_long_white_top else 194.0))
                & (chroma_map[fa0:fa1, :] <= 24.0)
            )
            cand_fg[fa0:fa1, :] |= cand_fg[fa0:fa1, :][:, xs_m] & arm_env

            if is_long_white_top:
                uy0, uy1 = int(0.25 * h), int(0.50 * h)
                ux0, ux1 = int(0.30 * w), int(0.70 * w)
                roi_fg = cand_fg[uy0:uy1, ux0:ux1]
                bridged = (
                    cv2.morphologyEx(
                        roi_fg.astype(np.uint8) * 255,
                        cv2.MORPH_CLOSE,
                        cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9)),
                    )
                    > 0
                )
                cand_holes = (ndimage.binary_fill_holes(bridged) & (~roi_fg)) | (bridged & (~roi_fg))
                if np.any(cand_holes):
                    hl, hn = ndimage.label(cand_holes)
                    if hn > 0:
                        hc = np.bincount(hl.ravel())
                        max_white_crease_hole = max(350, int(0.0018 * h * w))
                        keep_h = np.flatnonzero((hc > 0) & (hc < max_white_crease_hole))
                        keep_h = keep_h[keep_h > 0]
                        if len(keep_h) > 0:
                            fill_local = np.isin(hl, keep_h)
                            cand_fg[uy0:uy1, ux0:ux1][fill_local] = True
                            inp_mask = np.zeros((h, w), dtype=np.uint8)
                            inp_mask[uy0:uy1, ux0:ux1][fill_local] = 255
                            inp_mask = cv2.dilate(inp_mask, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5)), iterations=1)
                            inp_mask[(luma_map < 185.0) | (chroma_map > 22.0)] = 0
                            if np.any(inp_mask > 0):
                                rgba[:, :, :3] = cv2.inpaint(rgb_u8, inp_mask, 5, cv2.INPAINT_TELEA)
                                rgb_u8 = rgba[:, :, :3]
                                rgb_f = rgb_u8.astype(np.float32)
                                luma_map = 0.299 * rgb_f[:, :, 0] + 0.587 * rgb_f[:, :, 1] + 0.114 * rgb_f[:, :, 2]
                                chroma_map = np.max(rgb_f, axis=2) - np.min(rgb_f, axis=2)
                                if med_bg is not None:
                                    bg_diff_full = np.max(np.abs(rgb_f - med_bg[None, None, :]), axis=2)

        # 2b-ii. Heal SegFormer sunlit outer-thigh dropout on cream/white shorts & white trousers (`4fe3d91be71c`, `f6b5d2a24b88`)
        if is_light_studio_bg and base_alpha is not None and int(np.count_nonzero(pred_map == 6)) >= max(400, int(0.006 * h * w)):
            p6_mask = pred_map == 6
            if float(np.median(luma_map[p6_mask])) >= 204.0 and float(np.median(chroma_map[p6_mask])) <= 24.0:
                med_p6_rgb = np.median(rgb_f[p6_mask], axis=0)
                eroded_thigh_5 = (
                    cv2.erode(
                        (base_alpha > 180).astype(np.uint8) * 255,
                        cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (11, 11)),
                    )
                    > 0
                )
                row_has_p6 = (np.sum(p6_mask, axis=1) >= max(16, int(0.06 * w)))[:, None]
                cand_fg |= (
                    (y_frac >= 0.43)
                    & (y_frac <= 0.85)
                    & (((x_frac >= 0.382) & (x_frac <= 0.480)) | ((x_frac >= 0.520) & (x_frac <= 0.618)))
                    & eroded_thigh_5
                    & row_has_p6
                    & (~is_skin_px)
                    & (luma_map >= 195.0)
                    & (chroma_map <= 24.0)
                    & (np.max(np.abs(rgb_f - med_p6_rgb[None, None, :]), axis=2) <= 28.0)
                )

        # 2c. Armpit/thumb cleft opening FIRST, then bare-wrist hand skin restoration & anatomical hand-box clamp!
        if is_light_studio_bg and base_alpha is not None and hand_base_1 is not None:
            has_bare_wrist_side = np.zeros((h, w), dtype=bool)
            if not is_long_white_top:
                dx_out = max(3, int(round(0.016 * w)))
                dx_med = max(4, int(round(0.024 * w)))
                x_out1 = np.where(
                    x_frac < 0.50,
                    np.maximum(0, np.arange(w)[None, :] - dx_out),
                    np.minimum(w - 1, np.arange(w)[None, :] + dx_out),
                )
                x_out2 = np.where(
                    x_frac < 0.50,
                    np.maximum(0, np.arange(w)[None, :] - 2 * dx_out),
                    np.minimum(w - 1, np.arange(w)[None, :] + 2 * dx_out),
                )
                dx_out3 = int(round(2.8 * dx_out))
                x_out3 = np.where(
                    x_frac < 0.50,
                    np.maximum(0, np.arange(w)[None, :] - dx_out3),
                    np.minimum(w - 1, np.arange(w)[None, :] + dx_out3),
                )
                x_med = np.where(
                    x_frac < 0.50,
                    np.minimum(w - 1, np.arange(w)[None, :] + dx_med),
                    np.maximum(0, np.arange(w)[None, :] - dx_med),
                )
                x_med2 = np.where(
                    x_frac < 0.50,
                    np.minimum(w - 1, np.arange(w)[None, :] + 2 * dx_med),
                    np.maximum(0, np.arange(w)[None, :] - 2 * dx_med),
                )
                skin_out_near = is_skin_px[np.arange(h)[:, None], x_out1] | is_skin_px[np.arange(h)[:, None], x_out2]
                skin_out_far = skin_out_near | is_skin_px[np.arange(h)[:, None], x_out3]
                med_luma_in = luma_map[np.arange(h)[:, None], x_med]
                med_luma_in2 = luma_map[np.arange(h)[:, None], x_med2]
                med_chr_in = chroma_map[np.arange(h)[:, None], x_med]
                med_gap_in = base_alpha[np.arange(h)[:, None], x_med] < 64
                cleft_win = (
                    (y_frac >= 0.24)
                    & (y_frac <= 0.575)
                    & (((x_frac >= 0.315) & (x_frac <= 0.408)) | ((x_frac >= 0.592) & (x_frac <= 0.685)))
                )
                cleft_wall = (
                    cleft_win
                    & (~is_skin_px)
                    & (luma_map >= 202.0)
                    & ((chroma_map <= 18.0) | ((base_alpha < 32) & (chroma_map <= 24.0) & (luma_map >= 218.0)))
                    & (bg_diff_full <= 26.0)
                    & (
                        (skin_out_far & ((base_alpha < 64) | (luma_map - med_luma_in >= 32.0)))
                        | (
                            skin_out_near
                            & (y_frac < 0.452)
                            & (~np.isin(pred_map, (5, 6, 7)))
                            & (med_gap_in | (luma_map - med_luma_in >= 10.0) | (med_chr_in - chroma_map >= 4.5))
                        )
                    )
                )
                if is_light_shoulder_top and eroded_tailored_3 is not None:
                    cleft_wall &= ~(eroded_tailored_3 & (y_frac < 0.445) & (x_frac >= 0.375) & (x_frac <= 0.625))
                if is_light_long_sleeve_top and eroded_tailored_3 is not None:
                    cleft_wall &= ~(eroded_tailored_3 & (y_frac < 0.465))
                cand_fg[cleft_wall] = False
                inner_thumb_puff = (
                    (y_frac >= 0.445)
                    & (y_frac <= 0.585)
                    & (((x_frac >= 0.368) & (x_frac <= 0.405)) | ((x_frac >= 0.592) & (x_frac <= 0.628)))
                    & skin_out_far
                    & (~is_skin_px)
                    & (luma_map >= 188.0)
                    & (chroma_map <= 26.0)
                    & (np.minimum(med_luma_in, med_luma_in2) <= 192.0)
                    & (luma_map - np.minimum(med_luma_in, med_luma_in2) >= 24.0)
                )
                cand_fg[inner_thumb_puff] = False

            if base_rgb is not None and not is_long_white_top:
                b_rf = base_rgb.astype(np.float32)
                base_luma = 0.299 * b_rf[:, :, 0] + 0.587 * b_rf[:, :, 1] + 0.114 * b_rf[:, :, 2]
                base_is_skin = ((b_rf[:, :, 0] - b_rf[:, :, 1]) > 14.0) & ((b_rf[:, :, 0] - b_rf[:, :, 2]) > 28.0)
                for x_cond, hand_lat in (((x_frac < 0.395), (x_frac < 0.372)), ((x_frac > 0.605), (x_frac > 0.628))):
                    wrist_probe = (y_frac >= 0.405) & (y_frac <= 0.452) & x_cond & (base_alpha > 140)
                    wp_cnt = int(np.count_nonzero(wrist_probe))
                    if wp_cnt >= 20 and int(np.count_nonzero(wrist_probe & is_skin_px)) >= max(16, int(0.26 * wp_cnt)):
                        has_bare_wrist_side |= x_cond
                        hand_box = cand_fg & (y_frac >= 0.448) & (y_frac <= 0.575) & hand_lat & (base_alpha > 80) & base_is_skin
                        pale_glove = hand_box & ((luma_map > base_luma + 16.0) | ((~is_skin_px) & (luma_map >= 155.0)))
                        if np.any(pale_glove):
                            g_m = cv2.GaussianBlur(pale_glove.astype(np.float32), (5, 5), sigmaX=1.1)[:, :, None]
                            rgba[:, :, :3] = np.clip(
                                np.rint(rgb_f * (1.0 - g_m) + base_rgb.astype(np.float32) * g_m),
                                0,
                                255,
                            ).astype(np.uint8)
                            rgb_u8 = rgba[:, :, :3]
                            rgb_f = rgb_u8.astype(np.float32)
                            luma_map = 0.299 * rgb_f[:, :, 0] + 0.587 * rgb_f[:, :, 1] + 0.114 * rgb_f[:, :, 2]
                            chroma_map = np.max(rgb_f, axis=2) - np.min(rgb_f, axis=2)
                            is_skin_px = ((rgb_f[:, :, 0] - rgb_f[:, :, 1]) > 12.0) & (
                                (rgb_f[:, :, 0] - rgb_f[:, :, 2]) > 26.0
                            )
                            if med_bg is not None:
                                bg_diff_full = np.max(np.abs(rgb_f - med_bg[None, None, :]), axis=2)

            lat_hand = ((x_frac < 0.392) | (x_frac > 0.608)) & (
                (~np.isin(pred_map, (5, 6, 7)))
                | (has_bare_wrist_side & (base_alpha < 32) & ((x_frac < 0.378) | (x_frac > 0.622)))
            )
            cand_fg[(y_frac >= 0.488) & (y_frac <= 0.595) & lat_hand & (~hand_base_1)] = False
            cand_fg[
                (y_frac >= 0.488)
                & (y_frac <= 0.595)
                & lat_hand
                & (base_alpha < 110)
                & (~is_skin_px)
                & (luma_map >= 195.0)
                & (chroma_map <= 22.0)
            ] = False
            if not is_long_white_top:
                upper_hand = (y_frac >= 0.448) & (y_frac < 0.488) & lat_hand
                cand_fg[
                    upper_hand
                    & (~hand_base_1)
                    & (has_bare_wrist_side | (pred_map != 4) | ((luma_map >= 165.0) & (chroma_map <= 36.0)))
                ] = False
                cand_fg[
                    upper_hand & (base_alpha < 80) & (~is_skin_px) & (luma_map >= 198.0) & (chroma_map <= 20.0)
                ] = False

            # Peel exterior-connected pure studio-wall shoulder/forearm wings outside `tailored_base + 2.5px` on pearl/light-grey
            # tops (`ch_med < 222.5`) so real sunlit blazer shoulders/sleeves (`dist_tailored <= 2.5`) are NEVER bitten!
            if not is_long_white_top and 180.0 <= ch_med_luma < 222.5 and dist_tailored is not None:
                pure_wall_px = (
                    cand_fg
                    & (dist_tailored > 2.5)
                    & (y_frac >= 0.11)
                    & (y_frac <= 0.46)
                    & ((x_frac < 0.385) | (x_frac > 0.615))
                    & (~is_skin_px)
                    & (bg_diff_full <= 10.5)
                    & (chroma_map <= 11.0)
                    & (luma_map >= max(233.0, ch_med_luma + 14.0))
                )
                if np.any(pure_wall_px):
                    k3_ext = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
                    ext_touch = cv2.dilate((~cand_fg).astype(np.uint8) * 255, k3_ext, iterations=1) > 0
                    wl_lbl, wl_n = ndimage.label(pure_wall_px)
                    if wl_n > 0:
                        touch_ids = np.unique(wl_lbl[pure_wall_px & ext_touch])
                        touch_ids = touch_ids[touch_ids > 0]
                        if len(touch_ids) > 0:
                            cand_fg[np.isin(wl_lbl, touch_ids)] = False
                            sm_roi = cand_fg[: int(0.48 * h), :]
                            cand_fg[: int(0.48 * h), :] = (
                                cv2.morphologyEx(
                                    sm_roi.astype(np.uint8) * 255,
                                    cv2.MORPH_OPEN,
                                    cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5)),
                                )
                                > 0
                            )

            # Clear vertical studio-wall strips clinging to narrower dark/grey trousers beside the hands (`y=0.48..0.59*H`)
            dx_h1 = max(4, int(round(0.024 * w)))
            dx_h2 = max(8, int(round(0.046 * w)))
            dx_h3 = max(12, int(round(0.066 * w)))
            l_cap, r_cap = int(0.472 * w), int(0.528 * w)
            col_idx = np.arange(w)[None, :]
            xh1 = np.where(x_frac < 0.50, np.minimum(l_cap, col_idx + dx_h1), np.maximum(r_cap, col_idx - dx_h1))
            xh2 = np.where(x_frac < 0.50, np.minimum(l_cap, col_idx + dx_h2), np.maximum(r_cap, col_idx - dx_h2))
            xh3 = np.where(x_frac < 0.50, np.minimum(l_cap, col_idx + dx_h3), np.maximum(r_cap, col_idx - dx_h3))
            row_idx = np.arange(h)[:, None]
            min_hip_luma = np.minimum(
                luma_map[row_idx, xh1],
                np.minimum(luma_map[row_idx, xh2], luma_map[row_idx, xh3]),
            )
            hip_wall_strip = (
                (y_frac >= 0.480)
                & (y_frac <= 0.592)
                & (((x_frac >= 0.340) & (x_frac <= 0.418)) | ((x_frac >= 0.582) & (x_frac <= 0.660)))
                & (pred_map != 4)
                & (~is_skin_px)
                & (luma_map >= 202.0)
                & (chroma_map <= 18.0)
                & (bg_diff_full <= 26.0)
                & (min_hip_luma <= 174.0)
            )
            cand_fg[hip_wall_strip] = False

            # Trim outer white studio-wall rims (`<= 17px`, 360-deg) clinging to bare skin or dark/colored fabric,
            # while morphologically reconstructing (`17px -> 18px`) every real white/cream/pastel/striped/shorts boundary.
            core_17 = (
                cv2.erode(
                    cand_fg.astype(np.uint8) * 255,
                    cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (35, 35)),
                )
                > 0
            )
            outer_rim_17 = cand_fg & (~core_17)
            core_light = core_17 & (~is_skin_px) & (luma_map >= 195.0)
            protected_light_garment = (
                cv2.dilate(
                    core_light.astype(np.uint8) * 255,
                    cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (35, 35)),
                )
                > 0
            ) | light_torso_crown
            core_5 = (
                cv2.erode(
                    cand_fg.astype(np.uint8) * 255,
                    cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9)),
                )
                > 0
            )
            core_contrast = (core_5 & is_skin_px) | (core_17 & ((luma_map <= 190.0) | (chroma_map >= 22.0)))
            near_contrast = (
                cv2.dilate(
                    core_contrast.astype(np.uint8) * 255,
                    cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (39, 39)),
                )
                > 0
            )
            cand_fg[
                outer_rim_17
                & (y_frac < 0.75)
                & (~protected_light_garment)
                & near_contrast
                & (~is_skin_px)
                & (luma_map >= 206.0)
                & (chroma_map <= 16.0)
                & (bg_diff_full <= 24.0)
            ] = False

        seg_cov = float(cand_fg.mean())
        if 0.05 <= seg_cov <= 0.95:
            seg_fg = cand_fg

    has_real_input_alpha = int(orig_alpha.min()) < 245 and 0.05 <= float((orig_alpha > 24).mean()) <= 0.95
    has_border_cut = float((border_alpha < 32).mean()) >= 0.05
    border_bg_connected = wall_bg | (flood_bg if flood_bg is not None else (border_alpha == 0))

    if seg_fg is not None:
        seg_u8 = (seg_fg.astype(np.uint8)) * 255
        r_core = max(4, int(round(max(h, w) / 130.0)))
        k_core = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * r_core + 1, 2 * r_core + 1))
        core_fg = cv2.erode(seg_u8, k_core, iterations=1) > 0
        rim = seg_fg & (~core_fg)
        if med_bg is not None:
            if float(med_bg.mean()) > 220.0:
                outside_b = (~(base_alpha > 120)) if base_alpha is not None else True
                rim_is_bg = border_bg_connected & outside_b & (bg_diff_full <= 6.5) & (luma_map > 220.0)
                if not is_any_white_top and (pred_map is None or not np.any(np.isin(pred_map[int(0.45 * h) :, :], (5, 6)))):
                    rim_is_bg |= border_bg_connected & (bg_diff_full <= 16.0) & (chroma_map <= 14.0) & (luma_map >= 215.0)
            else:
                rim_is_bg = border_bg_connected & (bg_diff_full <= 8.0)
            fg_mask = core_fg | (rim & (~rim_is_bg))
        elif has_border_cut:
            fg_mask = core_fg | (rim & (border_alpha > 0))
        else:
            fg_mask = seg_fg
        alpha = (fg_mask.astype(np.uint8)) * 255
    elif has_border_cut or has_real_input_alpha:
        alpha = border_alpha
    else:
        alpha = orig_alpha

    # 3. Blend crisp hair/head (`x = 0.38..0.62, y <= 0.13*H`) and shoe soles relative to base RGBA bbox
    if base_alpha is not None:
        if float((alpha < 32).mean()) < 0.05:
            if 0.05 <= float((base_alpha > 24).mean()) <= 0.95:
                alpha = base_alpha.copy()
        else:
            fg_rows = np.flatnonzero(np.any(base_alpha > 24, axis=1))
            if len(fg_rows) >= 2:
                y_top = float(fg_rows[0]) / float(max(1, h - 1))
                y_bot = float(fg_rows[-1]) / float(max(1, h - 1))
            else:
                y_top, y_bot = 0.03, 0.95
            span = max(0.25, y_bot - y_top)
            not_collar = ((pred_map != 4) if pred_map is not None else np.ones((h, w), dtype=bool)) & (~light_torso_crown)
            head_box = ((x_frac >= 0.38) & (x_frac <= 0.62) & (y_frac <= 0.115) & not_collar).astype(np.float32)
            head_w = np.clip(((y_top + 0.135 * span) - y_frac) / 0.022, 0.0, 1.0) * head_box
            shoe_ramp = np.clip((y_frac - (y_bot - 0.06 * span)) / 0.025, 0.0, 1.0)
            shoe_w = np.where(y_frac <= (y_bot + 0.01), shoe_ramp, 0.0).astype(np.float32)
            anchor_w = np.maximum(head_w, shoe_w)
            base_alpha_clean = (
                np.where(
                    (bg_diff_full <= 20.0) & (chroma_map <= 16.0) & (luma_map >= 205.0),
                    np.uint8(0),
                    base_alpha,
                )
                if is_light_studio_bg
                else base_alpha
            )
            blended = alpha.astype(np.float32) * (1.0 - anchor_w) + base_alpha_clean.astype(np.float32) * anchor_w
            alpha = np.clip(np.round(blended), 0, 255).astype(np.uint8)

    # 3b. Post-rim white/light long-sleeve shoulder-to-cuff symmetry lock (restores sunlit arm dropout on `c96d42ee7614`!)
    if (is_long_white_top or is_light_long_sleeve_top) and pred_map is not None and np.any(pred_map == 4):
        fa0, fa1 = int(0.14 * h), (int(0.495 * h) if is_long_white_top else int(0.47 * h))
        if base_alpha is not None and dist_tailored is not None:
            bx_sym = np.where(base_alpha[int(0.20 * h) : int(0.50 * h), :] > 128)[1]
            cx_s = int(round(float(np.median(bx_sym)))) if len(bx_sym) >= 32 else (w // 2)
            sym_pts = [2.4, 3.2, 3.8, 4.5, 5.8] if is_long_white_top else [1.8, 2.2, 2.4, 2.5, 2.6]
            arm_allow_sym = np.interp(y_frac[fa0:fa1, :], [0.14, 0.24, 0.34, 0.43, 0.495], sym_pts)
            wide_arm_band = dist_tailored[fa0:fa1, :] <= arm_allow_sym
        else:
            tx0, tx1 = int(0.28 * w), int(0.72 * w)
            t_xs = np.where(pred_map[int(0.20 * h) : int(0.45 * h), tx0:tx1] == 4)[1]
            cx_s = (tx0 + int(round(float(np.median(t_xs))))) if len(t_xs) >= 32 else (w // 2)
            wide_arm_band = ((x_frac >= 0.24) & (x_frac <= 0.76)) & (~wall_bg[fa0:fa1, :])
        xs_m = np.clip(2 * cx_s - np.arange(w), 0, w - 1)
        bright_sleeve = (~is_skin_px[fa0:fa1, :]) & (luma_map[fa0:fa1, :] >= (202.0 if is_long_white_top else 194.0)) & (chroma_map[fa0:fa1, :] <= 24.0)
        mir_a = np.where(wide_arm_band & bright_sleeve, alpha[fa0:fa1, :][:, xs_m], np.uint8(0))
        alpha[fa0:fa1, :] = np.maximum(alpha[fa0:fa1, :], mir_a)

    # 4. Close tiny interior pinholes (buttons/collar <= max_pinhole_area) while keeping arm-waist gaps open
    k3 = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
    solid_bin = alpha >= 110
    closed_u8 = cv2.morphologyEx(solid_bin.astype(np.uint8) * 255, cv2.MORPH_CLOSE, k3, iterations=2)
    closed_mask = (closed_u8 > 0) & (~hip_wall_strip)
    if base_alpha is not None and not is_long_white_top:
        lat_cleft_gap = (y_frac >= 0.24) & (y_frac <= 0.60) & ((x_frac < 0.408) | (x_frac > 0.592)) & (base_alpha < 24)
        closed_mask &= ~lat_cleft_gap
    alpha = np.where(closed_mask & (~solid_bin), np.maximum(alpha, np.uint8(255)), alpha)
    holes = ndimage.binary_fill_holes(closed_mask) & (~closed_mask) & (~hip_wall_strip)
    if base_alpha is not None and not is_long_white_top:
        holes &= ~((y_frac >= 0.24) & (y_frac <= 0.60) & (base_alpha < 24))
    if np.any(holes):
        hole_labels, num_holes = ndimage.label(holes)
        if num_holes > 0:
            max_pinhole_area = max(64, int(h * w * 0.00028))
            counts = np.bincount(hole_labels.ravel())
            keep_ids = np.flatnonzero((counts > 0) & (counts <= max_pinhole_area))
            keep_ids = keep_ids[keep_ids > 0]
            if len(keep_ids) > 0:
                alpha = np.where(np.isin(hole_labels, keep_ids), np.uint8(255), alpha)

    # Prune tiny disconnected exterior fragments (`< 180 px`, e.g., stray stripe/fringe crumbs)
    fg_lbl, fg_n = ndimage.label(alpha > 24)
    if fg_n > 1:
        fg_counts = np.bincount(fg_lbl.ravel())
        drop_fg = np.flatnonzero((fg_counts > 0) & (fg_counts < max(90, int(h * w * 0.00023))))
        drop_fg = drop_fg[drop_fg > 0]
        if len(drop_fg) > 0:
            alpha = np.where(np.isin(fg_lbl, drop_fg), np.uint8(0), alpha)

    # Clear enclosed neutral studio background veil trapped between the two trouser legs (`x=0.44..0.56, y=0.53..0.88`)
    if med_bg is not None and float(med_bg.mean()) > 220.0:
        is_skirt_or_dress = (
            pred_map is not None
            and float(np.isin(pred_map[int(0.54 * h) : int(0.84 * h), :], (5, 7)).mean()) >= 0.035
        )
        if not is_skirt_or_dress:
            ly0, ly1 = int(0.53 * h), int(0.88 * h)
            lx0, lx1 = int(0.44 * w), int(0.56 * w)
            leg_chroma = chroma_map[ly0:ly1, lx0:lx1]
            bg_diff = bg_diff_full[ly0:ly1, lx0:lx1]
            sl_x0 = max(0, int(0.487 * w) - lx0)
            sl_x1 = min(lx1 - lx0, int(0.513 * w) - lx0)
            narrow_slot = np.zeros((ly1 - ly0, lx1 - lx0), dtype=bool)
            narrow_slot[:, sl_x0:sl_x1] = True
            non_garment_roi = (pred_map[ly0:ly1, lx0:lx1] == 0) if pred_map is not None else narrow_slot
            trapped_veil = non_garment_roi & (bg_diff <= 15.0) & (leg_chroma <= 10.5)
            row_ys = np.arange(ly0, ly1)[:, None]
            below_crotch = (row_ys >= int(0.56 * h)) | (
                (base_alpha[ly0:ly1, lx0:lx1] < 32) if base_alpha is not None else False
            )
            trapped_veil |= narrow_slot & below_crotch & (bg_diff <= 76.0) & (leg_chroma <= 12.0)
            if base_alpha is not None:
                base_gap = base_alpha[ly0:ly1, lx0:lx1] < 32
                cx_rel_0 = max(0, int(0.485 * w) - lx0)
                cx_rel_1 = min(lx1 - lx0, int(0.515 * w) - lx0)
                center_slot = np.zeros_like(trapped_veil)
                center_slot[:, cx_rel_0:cx_rel_1] = True
                trapped_veil |= center_slot & base_gap & (bg_diff <= 38.0) & (leg_chroma <= 13.5)
                trapped_veil &= ~((row_ys >= int(0.83 * h)) & (base_alpha[ly0:ly1, lx0:lx1] > 180))
            if np.any(trapped_veil):
                alpha[ly0:ly1, lx0:lx1][trapped_veil] = 0

    # 5. Anti-staircase contour smoothing on garment silhouette (`y = 0.08..0.82*H`) while keeping fine hair/hands/shoe soles crisp
    if seg_fg is not None and h >= 256 and w >= 192:
        k5 = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
        gar_a = cv2.morphologyEx(alpha, cv2.MORPH_CLOSE, k5, iterations=1)
        gar_a = cv2.morphologyEx(gar_a, cv2.MORPH_OPEN, k5, iterations=1)
        blur_gar = cv2.GaussianBlur(gar_a.astype(np.float32), (7, 7), sigmaX=1.5)
        smooth_gar = np.clip(np.round((blur_gar - 122.0) / (242.0 - 122.0) * 255.0), 0, 255).astype(np.uint8)
        hand_zone = (y_frac >= 0.448) & (y_frac <= 0.595) & ((x_frac <= 0.405) | (x_frac >= 0.595))
        use_smooth = (y_frac >= 0.08) & (y_frac <= 0.82) & (~hand_zone)
        soft_fine = cv2.GaussianBlur(alpha, (3, 3), sigmaX=0.75)
        edge_band = ((alpha > 0) & (alpha < 255)) | (closed_mask ^ (cv2.erode(closed_u8, k3, iterations=1) > 0))
        fine_a = np.where(edge_band, soft_fine, alpha)
        alpha = np.where(use_smooth, smooth_gar, fine_a)
    else:
        soft = cv2.GaussianBlur(alpha, (3, 3), sigmaX=0.75)
        edge_band = ((alpha > 0) & (alpha < 255)) | (closed_mask ^ (cv2.erode(closed_u8, k3, iterations=1) > 0))
        alpha = np.where(edge_band, soft, alpha)
    alpha[alpha < 14] = 0

    # Guarantee 4-corner transparency (also ensures Pillow WebP encoder writes VP8X alpha chunk!)
    for cy in (0, h - 1):
        for cx in (0, w - 1):
            alpha[cy, cx] = 0

    out_rgba = rgba.copy()
    out_rgba[:, :, 3] = alpha
    # 6. Dark-Stage (`#141210`) Premultiplied Defringe: pull uncontaminated interior RGB into the 5px outer rim
    if is_light_studio_bg and float((alpha < 245).mean()) >= 0.02:
        inner_core = (
            cv2.erode(
                (alpha >= 242).astype(np.uint8) * 255,
                cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (11, 11)),
                iterations=1,
            )
            > 0
        )
        if np.any(inner_core):
            _, nearest_in = ndimage.distance_transform_edt(~inner_core, return_indices=True)
            in_rgb = rgb_f[nearest_in[0], nearest_in[1]]
            in_luma = 0.299 * in_rgb[:, :, 0] + 0.587 * in_rgb[:, :, 1] + 0.114 * in_rgb[:, :, 2]
            rim_zone = (out_rgba[:, :, 3] > 0) & (~inner_core)
            white_contam = rim_zone & (luma_map > in_luma + 3.0) & (chroma_map <= 28.0)
            out_rgba[:, :, :3][white_contam] = np.clip(np.round(in_rgb[white_contam]), 0, 255).astype(np.uint8)
            wall_fringe = rim_zone & (luma_map > 204.0) & (chroma_map <= 18.0) & (in_luma < 192.0)
            out_rgba[:, :, 3][wall_fringe] = 0

    if float((out_rgba[:, :, 3] < 245).mean()) >= 0.02:
        out_rgba = _decontaminate_edge_halos(out_rgba)
    out_rgba = _bleed_rgb_into_transparent(out_rgba)
    for cy in (0, h - 1):
        for cx in (0, w - 1):
            out_rgba[cy, cx, 3] = 0

    out_pil = Image.fromarray(out_rgba, mode="RGBA")
    buf = io.BytesIO()
    out_pil.save(buf, format="WEBP", quality=92, alpha_quality=95, method=4)
    return buf.getvalue()


_SHORT_BOTTOM_KEYWORDS: tuple[str, ...] = (
    "short",
    "shorts",
    "quan dui",
    "bermuda",
    "lung goi",
)
_LONG_BOTTOM_KEYWORDS: tuple[str, ...] = (
    "quan dai",
    "quan tay",
    "ong suong",
    "ong dung",
    "jogger",
    "trouser",
    "trousers",
    "chinos ong",
    "jeans loose",
    "jeans slim",
)


# Waist and shoe-top height of `model-male-base.webp`, as a fraction of the 768x1024 frame.
_STUDIO_WAIST_FRAC = 0.398
_STUDIO_SHOE_TOP_FRAC = 0.853


def _is_short_bottom_garment(garment: GpuRenderSlotMeta, garment_bytes: bytes) -> bool:
    """Detect shorts/bermuda (`Quần Short / Quần Đùi`) via Vietnamese/ASCII metadata or isolated bbox ratio."""
    if garment.slot != "BOTTOM":
        return False
    meta = _normalize_vietnamese_text(
        f"{garment.title or ''} {garment.garment_category or ''} {garment.flat_lay_image_url or ''} {garment.image_url or ''}"
    )
    if "boxer" in meta or "quan lot" in meta or "underwear" in meta:
        return False
    if any(kw in meta for kw in _SHORT_BOTTOM_KEYWORDS):
        return True
    if any(kw in meta for kw in _LONG_BOTTOM_KEYWORDS):
        return False
    try:
        from app.providers.photometric_inpaint_provider import prepare_clean_garment_rgba

        prep = prepare_clean_garment_rgba(
            garment_bytes,
            cloth_type="lower",
            garment_name=garment.title or "",
            garment_category=garment.garment_category,
        )
        gh, gw = prep.rgba.shape[:2]
        return (float(gh) / float(max(1, gw))) < 1.14
    except Exception:
        return False


def _estimate_backdrop_behind_person(rgb: np.ndarray, person_mask: np.ndarray) -> np.ndarray:
    """Fill the person silhouette from the photo's own background."""
    # shortcut: quarter-size inpaint blurs detailed backdrops, use a generative fill if that shows
    h, w = person_mask.shape[:2]
    small = (max(1, w // 4), max(1, h // 4))
    mask = cv2.dilate(person_mask.astype(np.uint8) * 255, np.ones((17, 17), np.uint8))
    filled = cv2.inpaint(
        cv2.resize(rgb, small, interpolation=cv2.INTER_AREA),
        (cv2.resize(mask, small, interpolation=cv2.INTER_AREA) > 0).astype(np.uint8),
        3,
        cv2.INPAINT_TELEA,
    )
    return cv2.resize(filled, (w, h), interpolation=cv2.INTER_CUBIC)


def _prepare_person_bare_legs_for_shorts(
    person_rgb_bytes: bytes,
    base_person_bytes: bytes | None = None,
    *,
    start_frac: float = 0.36,
) -> bytes:
    """
    Replace long trouser legs below the knee (`y_leg_start .. y_shoe_top`) with neutral studio
    backdrop `(246, 244, 240)` and two anatomically tapered, 3D-shaded bare calves sampled from
    the model's own forearm/neck skin palette so `CatVTON` renders crisp knee-length shorts.
    """
    try:
        with Image.open(io.BytesIO(person_rgb_bytes)) as im:
            rgb_pil = ImageOps.exif_transpose(im).convert("RGB")
    except Exception:
        return person_rgb_bytes

    seg_res = _run_segformer_class_map(rgb_pil) or _run_segformer_b0_class_map(rgb_pil)
    if seg_res is None:
        return person_rgb_bytes
    pm, num_cls = seg_res
    if num_cls < 18:
        return person_rgb_bytes

    p_arr = np.asarray(rgb_pil, dtype=np.uint8).copy()
    ph, pw = pm.shape[:2]
    pants_mask = np.isin(pm, (5, 6))
    if float(pants_mask.mean()) < 0.025:
        return person_rgb_bytes

    pys, pxs = np.where(pants_mask)
    if len(pys) < 120 or int(pys.max()) <= int(0.66 * ph):
        return person_rgb_bytes

    skin_src = np.isin(pm, (14, 15))
    if int(skin_src.sum()) < 180:
        skin_src = np.isin(pm, (11, 14, 15))
    if int(skin_src.sum()) < 120:
        return person_rgb_bytes

    skin_px = p_arr[skin_src].astype(np.float32)
    skin_luma = 0.299 * skin_px[:, 0] + 0.587 * skin_px[:, 1] + 0.114 * skin_px[:, 2]
    valid_sk = skin_px[(skin_luma > 55.0) & (skin_luma < 235.0)]
    if len(valid_sk) < 60:
        valid_sk = skin_px
    sk_lo = np.percentile(valid_sk, 22, axis=0)
    sk_mid = np.percentile(valid_sk, 55, axis=0)
    sk_hi = np.percentile(valid_sk, 82, axis=0)

    shoes_mask = np.isin(pm, (9, 10))
    arms_mask = np.isin(pm, (14, 15))
    sys_s = np.where(shoes_mask)[0]
    y_waist = int(np.percentile(pys, 3))
    y_shoe_top = int(np.percentile(sys_s, 6)) if len(sys_s) >= 40 else int(pys.max())
    leg_span = max(40, y_shoe_top - y_waist)
    y_leg_start = y_waist + int(round(float(np.clip(start_frac, 0.18, 0.48)) * float(leg_span)))

    mid_x = int(round(float(np.median(pxs))))
    ref_knee_y = y_waist + int(round(0.36 * float(leg_span)))
    top_band = pants_mask[max(0, ref_knee_y - 10) : min(ph, ref_knee_y + 14), :]
    tb_xs = np.where(top_band)[1]
    lx_top = float(np.median(tb_xs[tb_xs < mid_x])) if np.any(tb_xs < mid_x) else float(mid_x - 0.065 * pw)
    rx_top = float(np.median(tb_xs[tb_xs >= mid_x])) if np.any(tb_xs >= mid_x) else float(mid_x + 0.065 * pw)

    shoe_band = shoes_mask[max(0, y_shoe_top - 4) : min(ph, y_shoe_top + 28), :]
    sb_xs = np.where(shoe_band)[1]
    lx_bot = float(np.median(sb_xs[sb_xs < mid_x])) if np.any(sb_xs < mid_x) else lx_top
    rx_bot = float(np.median(sb_xs[sb_xs >= mid_x])) if np.any(sb_xs >= mid_x) else rx_top

    y_end = min(ph, y_shoe_top + 8)
    erase_zone = np.zeros((ph, pw), dtype=bool)
    erase_zone[y_leg_start:y_end, :] = True
    hand_band_m = arms_mask[int(0.42 * ph) : int(0.58 * ph), :]
    l_hand_xs = np.where(hand_band_m[:, : int(0.45 * pw)])[1]
    r_hand_xs = np.where(hand_band_m[:, int(0.55 * pw) :])[1] + int(0.55 * pw)
    if len(l_hand_xs) >= 20:
        erase_zone[int(0.40 * ph) : y_end, : int(l_hand_xs.max()) + 3] = True
    if len(r_hand_xs) >= 20:
        erase_zone[int(0.40 * ph) : y_end, int(r_hand_xs.min()) - 2 :] = True
    dil_pants = (
        cv2.dilate(
            pants_mask.astype(np.uint8) * 255,
            cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9)),
        )
        > 0
    )
    erase_mask = erase_zone & (pants_mask | dil_pants) & (~shoes_mask) & (~arms_mask)
    p_arr[erase_mask] = STUDIO_NEUTRAL_BG_RGB

    leg_canvas = p_arr.astype(np.float32)
    leg_alpha = np.zeros((ph, pw), dtype=np.float32)
    leg_rgb = np.zeros((ph, pw, 3), dtype=np.float32)
    xs_grid = np.arange(pw, dtype=np.float32)

    for side, (x_t, x_b) in enumerate(((lx_top, lx_bot), (rx_top, rx_bot))):
        sign = -1.0 if side == 0 else 1.0
        for y in range(y_leg_start, y_end):
            t = (y - y_leg_start) / float(max(1, y_shoe_top - y_leg_start))
            t_clamped = float(np.clip(t, 0.0, 1.05))
            cx = x_t + (x_b - x_t) * (t_clamped**0.92) + sign * np.sin(min(1.0, t_clamped) * np.pi) * (0.004 * pw)
            calf_swell = 0.10 * np.exp(-((t_clamped - 0.34) / 0.22) ** 2)
            ankle_taper = 0.39 * (float(np.clip((t_clamped - 0.42) / 0.58, 0.0, 1.0)) ** 1.25)
            hw = (0.044 * pw) * (1.0 + calf_swell - ankle_taper)
            u = (xs_grid - cx) / max(1.0, hw)
            inside = np.abs(u) <= 1.05
            if not np.any(inside):
                continue
            u_in = u[inside]
            a_edge = np.clip((1.03 - np.abs(u_in)) / 0.09, 0.0, 1.0)
            nz = np.sqrt(np.clip(1.0 - np.clip(u_in, -1.0, 1.0) ** 2, 0.0, 1.0))
            shin_ridge = 0.05 * np.exp(-((u_in + 0.12 * sign) / 0.28) ** 2)
            light = np.clip(
                0.54 * nz + 0.30 * np.maximum(0.0, sign * (-0.20) * u_in + 0.85 * nz) + 0.15 + shin_ridge,
                0.0,
                1.0,
            )
            hem_shadow = 0.97 + 0.03 * float(np.clip(t_clamped / 0.16, 0.0, 1.0))
            shoe_collar_shadow = 1.0 - 0.14 * float(np.clip((t_clamped - 0.92) / 0.10, 0.0, 1.0))
            knee_spec = 0.06 * float(np.exp(-((t_clamped - 0.16) / 0.08) ** 2)) * (nz**2)

            w_hi = np.clip((light - 0.52) / 0.48 + knee_spec, 0.0, 1.0)[:, None]
            w_lo = np.clip((0.52 - light) / 0.52, 0.0, 1.0)[:, None]
            px_col = (
                sk_mid[None, :] * (1.0 - w_hi - w_lo * 0.85)
                + sk_hi[None, :] * w_hi
                + sk_lo[None, :] * (w_lo * 0.85)
            ) * (hem_shadow * shoe_collar_shadow)
            leg_rgb[y, inside] = np.clip(px_col, 0.0, 255.0)
            leg_alpha[y, inside] = np.maximum(leg_alpha[y, inside], a_edge)

    leg_alpha[shoes_mask | arms_mask] = 0.0
    gap_hw = max(8, int(round(0.014 * float(pw))))
    leg_alpha[:, max(0, mid_x - gap_hw) : min(pw, mid_x + gap_hw)] = 0.0
    crotch_clear_y0 = y_waist + int(round(0.26 * float(leg_span)))
    leg_canvas[crotch_clear_y0:y_end, max(0, mid_x - gap_hw) : min(pw, mid_x + gap_hw)][
        ~shoes_mask[crotch_clear_y0:y_end, max(0, mid_x - gap_hw) : min(pw, mid_x + gap_hw)]
    ] = STUDIO_NEUTRAL_BG_RGB
    out_arr = np.clip(
        leg_canvas * (1.0 - leg_alpha[:, :, None]) + leg_rgb * leg_alpha[:, :, None],
        0,
        255,
    ).astype(np.uint8)
    buf = io.BytesIO()
    Image.fromarray(out_arr, mode="RGB").save(buf, format="PNG")
    return buf.getvalue()


def _frame_photo_for_shorts(photo_bytes: bytes, garment_bytes: bytes) -> tuple[bytes, Callable[[bytes], bytes]] | None:
    """
    Move the person in a customer photo into the studio framing and plain backdrop that every
    shorts helper is tuned for.

    Returns the framed PNG and a function pasting the rendered lower body back into the photo,
    or `None` when waist-to-shoes is not visible.
    """
    try:
        photo = normalize_user_portrait_3x4(photo_bytes, enhance_webcam=False).convert("RGB")
    except Exception:
        return None
    seg_res = _run_segformer_class_map(photo) or _run_segformer_b0_class_map(photo)
    if seg_res is None or seg_res[1] < 18:
        return None
    pm = seg_res[0]
    h, w = pm.shape[:2]
    pants_ys, pants_xs = np.where(np.isin(pm, (5, 6)))
    shoe_ys = np.where(np.isin(pm, (9, 10)))[0]
    if len(pants_ys) < 120 or len(shoe_ys) < 40:
        return None
    y_waist, y_shoe_top = np.percentile(pants_ys, 3), np.percentile(shoe_ys, 6)
    if y_shoe_top - y_waist < 0.15 * h:
        return None

    scale = (_STUDIO_SHOE_TOP_FRAC - _STUDIO_WAIST_FRAC) * h / (y_shoe_top - y_waist)
    matrix = np.array(
        [
            [scale, 0.0, 0.5 * w - scale * float(np.median(pants_xs))],
            [0.0, scale, _STUDIO_WAIST_FRAC * h - scale * y_waist],
        ],
        dtype=np.float32,
    )
    photo_arr = np.asarray(photo, dtype=np.uint8)
    on_neutral = np.where((pm != 0)[:, :, None], photo_arr, np.uint8(STUDIO_NEUTRAL_BG_RGB))
    # Old trousers left at the edge of the inpaint area bleed into the new fabric, so dye them to match.
    garment = prepare_clean_garment_rgba(garment_bytes, cloth_type="lower").rgba
    old_pants = np.isin(pm, (5, 6))
    fabric = garment[garment[:, :, 3] > 128][:, :3]
    if len(fabric):
        luma = photo_arr[old_pants].mean(axis=1, keepdims=True)
        on_neutral[old_pants] = np.clip(np.median(fabric, axis=0) + 0.5 * (luma - np.median(luma)), 0, 255)
    framed = cv2.warpAffine(
        on_neutral,
        matrix,
        (w, h),
        flags=cv2.INTER_LINEAR,
        borderMode=cv2.BORDER_CONSTANT,
        borderValue=STUDIO_NEUTRAL_BG_RGB,
    )
    buf = io.BytesIO()
    Image.fromarray(framed, mode="RGB").save(buf, format="PNG")

    def paste_back(rendered_bytes: bytes) -> bytes:
        with Image.open(io.BytesIO(rendered_bytes)) as im:
            rendered = im.convert("RGB").resize((w, h), Image.Resampling.LANCZOS)
        rendered_seg = _run_segformer_class_map(rendered) or _run_segformer_b0_class_map(rendered)
        if rendered_seg is None:
            raise RuntimeError("Cannot separate the rendered shorts from the studio backdrop.")
        # Shrink by a pixel so no neutral backdrop fringe follows the body into the photo.
        body = cv2.erode((rendered_seg[0] != 0).astype(np.uint8) * 255, np.ones((3, 3), np.uint8))
        inverse = {"M": matrix, "dsize": (w, h), "flags": cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP}
        body_alpha = cv2.warpAffine(cv2.GaussianBlur(body, (3, 3), 0), **inverse)[:, :, None] / 255.0
        restored = cv2.warpAffine(np.asarray(rendered, dtype=np.uint8), **inverse)
        restored = _estimate_backdrop_behind_person(photo_arr, pm != 0) * (1.0 - body_alpha) + restored * body_alpha
        grow = max(9, int(round(24.0 / scale))) | 1
        lower_body = cv2.dilate(
            np.isin(pm, (5, 6, 12, 13)).astype(np.uint8) * 255,
            cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * grow + 1, 2 * grow + 1)),
        )
        alpha = cv2.GaussianBlur(lower_body.astype(np.float32) / 255.0, (0, 0), sigmaX=grow / 4.0)[:, :, None]
        merged = photo_arr * (1.0 - alpha) + restored * alpha
        out = io.BytesIO()
        Image.fromarray(np.clip(np.rint(merged), 0, 255).astype(np.uint8), mode="RGB").save(
            out, format="WEBP", quality=94, method=4
        )
        return out.getvalue()

    return buf.getvalue(), paste_back


def _harmonize_shorts_bare_knees(
    synth_bytes: bytes,
    prepared_bare_leg_bytes: bytes,
) -> bytes:
    """
    Eliminate CatVTON's dark/sunburned 35px hallucinated knee band right below the shorts hem
    and any horizontal two-tone calf seam (`y=0.69*H`) by seamlessly blending continuous bare-leg
    skin from `2px` below the synthesized shorts hem down to `y_shoe_top` (`~0.88*H`).
    """
    try:
        with Image.open(io.BytesIO(synth_bytes)) as s_im, Image.open(io.BytesIO(prepared_bare_leg_bytes)) as b_im:
            s_rgb = ImageOps.exif_transpose(s_im).convert("RGB")
            b_rgb = ImageOps.exif_transpose(b_im).convert("RGB")
            if b_rgb.size != s_rgb.size:
                b_rgb = b_rgb.resize(s_rgb.size, Image.Resampling.LANCZOS)
    except Exception:
        return synth_bytes

    seg_res = _run_segformer_class_map(s_rgb) or _run_segformer_b0_class_map(s_rgb)
    if seg_res is None:
        return synth_bytes
    pm, ncls = seg_res
    if ncls < 18:
        return synth_bytes

    seg_b = _run_segformer_class_map(b_rgb) or _run_segformer_b0_class_map(b_rgb)
    pm_b = seg_b[0] if (seg_b is not None and seg_b[0].shape == pm.shape) else pm

    s_arr = np.asarray(s_rgb, dtype=np.float32)
    b_arr = np.asarray(b_rgb, dtype=np.float32)
    h, w = pm.shape[:2]

    s_luma = 0.299 * s_arr[:, :, 0] + 0.587 * s_arr[:, :, 1] + 0.114 * s_arr[:, :, 2]
    shorts_fabric = np.isin(pm, (4, 5, 6, 7, 8))
    shoe_actual = (np.isin(pm, (9, 10)) | np.isin(pm_b, (9, 10))) & (s_luma < 110.0)
    protect = shoe_actual | np.isin(pm, (14, 15)) | np.isin(pm_b, (14, 15))
    core_sh = shorts_fabric[int(0.41 * h) : int(0.53 * h), :]
    if int(np.count_nonzero(core_sh)) >= 60:
        med_sh = np.median(s_arr[int(0.41 * h) : int(0.53 * h), :][core_sh], axis=0)
        rg_diff = s_arr[:, :, 0] - s_arr[:, :, 1]
        rb_diff = s_arr[:, :, 0] - s_arr[:, :, 2]
        sh_dist = np.max(np.abs(s_arr - med_sh[None, None, :]), axis=2)
        sunburn_skin = (rg_diff >= 22.0) & (rb_diff >= 40.0) & (sh_dist >= 24.0)
        sunburn_skin[: int(0.51 * h), :] = False
        shorts_fabric = shorts_fabric & (~sunburn_skin)

    thigh_band = shorts_fabric[int(0.45 * h) : int(0.52 * h), :]
    if int(np.count_nonzero(thigh_band)) >= 80:
        thigh_row_w = float(np.median(np.sum(thigh_band, axis=1)))
        if thigh_row_w >= 40.0:
            for ry in range(int(0.525 * h), int(0.68 * h)):
                if float(np.sum(shorts_fabric[ry, :])) < 0.84 * thigh_row_w:
                    shorts_fabric[ry : int(0.69 * h), :] = False
                    break

    y_ankle_end = min(h, int(0.89 * h))
    blend_w = np.zeros((h, w), dtype=np.float32)
    y_scan_0, y_scan_1 = int(0.38 * h), int(0.68 * h)

    for cx in range(w):
        sh_ys = np.where(shorts_fabric[y_scan_0:y_scan_1, cx])[0]
        if len(sh_ys) >= 6:
            y_hem = y_scan_0 + int(sh_ys[-1])
            y_start = min(h, y_hem + 2)
            if y_ankle_end > y_start:
                ramp = np.clip((np.arange(y_start, y_ankle_end, dtype=np.float32) - float(y_hem)) / 7.0, 0.0, 1.0)
                blend_w[y_start:y_ankle_end, cx] = ramp
        elif int(0.44 * w) <= cx <= int(0.56 * w):
            crotch_y0 = int(0.49 * h)
            if y_ankle_end > crotch_y0:
                non_sh = ~shorts_fabric[crotch_y0:y_ankle_end, cx]
                blend_w[crotch_y0:y_ankle_end, cx][non_sh] = 1.0

    blend_w[shorts_fabric | protect] = 0.0
    blend_w = cv2.GaussianBlur(blend_w, (5, 5), sigmaX=1.2)
    blend_w[shorts_fabric | protect] = 0.0
    out_u8 = np.clip(np.rint(s_arr * (1.0 - blend_w[:, :, None]) + b_arr * blend_w[:, :, None]), 0, 255).astype(
        np.uint8
    )
    buf = io.BytesIO()
    Image.fromarray(out_u8, mode="RGB").save(buf, format="WEBP", quality=94, method=4)
    return buf.getvalue()


def _trim_untucked_inner_shirt_tails_for_outerwear(
    person_rgb_bytes: bytes,
    base_person_bytes: bytes | None = None,
) -> bytes:
    """
    Prepare a clothed parent anchor for `OUTERWEAR` layering:
      1. Erase untucked inner-shirt tails (`ATR class 4`) hanging below the waist beside trousers/shorts.
      2. Restore `base_person_bytes`'s real bare lower-forearms/wrists (`y = 0.36..0.56*H`) over long
         inner-shirt cuffs so cropped/pushed-up jacket sleeves never leave studio-white gaps detaching hands!
    """
    try:
        with Image.open(io.BytesIO(person_rgb_bytes)) as im:
            rgb_pil = ImageOps.exif_transpose(im).convert("RGB")
    except Exception:
        return person_rgb_bytes

    seg_res = _run_segformer_class_map(rgb_pil) or _run_segformer_b0_class_map(rgb_pil)
    if seg_res is None:
        return person_rgb_bytes
    pm, ncls = seg_res
    if ncls < 18:
        return person_rgb_bytes

    p_arr = np.asarray(rgb_pil, dtype=np.uint8).copy()
    ph, pw = pm.shape[:2]
    changed = False

    if base_person_bytes:
        try:
            with Image.open(io.BytesIO(base_person_bytes)) as b_im:
                b_rgba = ImageOps.exif_transpose(b_im).convert("RGBA")
                if b_rgba.size != (pw, ph):
                    b_rgba = ImageOps.fit(
                        b_rgba,
                        (pw, ph),
                        method=Image.Resampling.LANCZOS,
                        centering=(0.5, 0.5),
                    )
            b_arr = np.asarray(b_rgba, dtype=np.uint8)
            b_rgb_pil = Image.fromarray(b_arr[:, :, :3], mode="RGB")
            b_seg = _run_segformer_class_map(b_rgb_pil) or _run_segformer_b0_class_map(b_rgb_pil)
            if b_seg is not None and b_seg[0].shape == pm.shape:
                b_pm = b_seg[0]
                wy0, wy1 = int(0.36 * ph), int(0.58 * ph)
                wrist_skin = np.zeros_like(pm, dtype=bool)
                wrist_skin[wy0:wy1, :] = (
                    np.isin(b_pm[wy0:wy1, :], (14, 15))
                    & (b_arr[wy0:wy1, :, 3] > 120)
                    & (
                        (pm[wy0:wy1, :] == 4)
                        | ((np.arange(wy0, wy1)[:, None] >= int(0.43 * ph)) & (~np.isin(pm[wy0:wy1, :], (5, 6, 7, 8))))
                    )
                )
                if np.any(wrist_skin):
                    p_arr[wrist_skin] = b_arr[:, :, :3][wrist_skin]
                    changed = True
                # Clear ALL wide white inner-shirt cuff overhang outside bare wrist/hand silhouette (`y=0.38..0.58*H`)
                outer_cuff = np.zeros_like(pm, dtype=bool)
                hy0 = int(0.38 * ph)
                outer_cuff[hy0:wy1, :] = (~np.isin(pm[hy0:wy1, :], (5, 6, 7, 8, 9, 10))) & (b_arr[hy0:wy1, :, 3] < 64)
                outer_cuff[:, int(0.385 * pw) : int(0.615 * pw)] = False
                if np.any(outer_cuff):
                    p_arr[outer_cuff] = STUDIO_NEUTRAL_BG_RGB
                    changed = True
        except Exception:
            pass

    lower_ys = np.where(np.isin(pm, (5, 6, 8)))[0]
    y_waist_cut = max(int(0.41 * ph), (int(np.percentile(lower_ys, 5)) + 6) if len(lower_ys) >= 40 else int(0.43 * ph))
    tail_mask = np.zeros_like(pm, dtype=bool)
    tail_mask[y_waist_cut:, :] = pm[y_waist_cut:, :] == 4
    if np.any(tail_mask):
        tail_dil = (
            cv2.dilate(tail_mask.astype(np.uint8) * 255, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7))) > 0
        )
        tail_dil[:y_waist_cut, :] = False
        protect = np.isin(pm, (5, 6, 8, 9, 10, 12, 13, 14, 15))
        p_arr[tail_dil & (~protect)] = STUDIO_NEUTRAL_BG_RGB
        changed = True

    if not changed:
        return person_rgb_bytes
    buf = io.BytesIO()
    Image.fromarray(p_arr, mode="RGB").save(buf, format="PNG")
    return buf.getvalue()


def _restore_outerwear_exposed_wrists(
    synth_bytes: bytes,
    base_person_bytes: bytes | None = None,
) -> bytes:
    """
    Post-CatVTON wrist-continuity healer for `OUTERWEAR`: if a cropped/pushed-up jacket sleeve
    leaves studio-neutral pixels `(246, 244, 240)` above the hands where the base studio model
    has bare wrist/forearm skin (`ATR 14, 15`), seamlessly restores bare wrists.
    """
    if not base_person_bytes:
        return synth_bytes
    try:
        with Image.open(io.BytesIO(synth_bytes)) as s_im, Image.open(io.BytesIO(base_person_bytes)) as b_im:
            s_rgb = ImageOps.exif_transpose(s_im).convert("RGB")
            b_rgba = ImageOps.exif_transpose(b_im).convert("RGBA")
            if b_rgba.size != s_rgb.size:
                b_rgba = ImageOps.fit(
                    b_rgba,
                    s_rgb.size,
                    method=Image.Resampling.LANCZOS,
                    centering=(0.5, 0.5),
                )
    except Exception:
        return synth_bytes

    b_arr = np.asarray(b_rgba, dtype=np.uint8)
    b_seg = _run_segformer_class_map(Image.fromarray(b_arr[:, :, :3], mode="RGB"))
    s_seg = _run_segformer_class_map(s_rgb) or _run_segformer_b0_class_map(s_rgb)
    if b_seg is None or s_seg is None or s_seg[0].shape != b_seg[0].shape:
        return synth_bytes
    b_pm = b_seg[0]
    s_pm = s_seg[0]
    s_arr = np.asarray(s_rgb, dtype=np.float32)
    h, w = s_arr.shape[:2]

    # NEVER overwrite real synthesized pearl-white/light jacket sleeves (`s_pm == 4` on `c96d42ee7614`!) —
    # ONLY heal genuine `s_pm == 0` background gaps in the lower wrist band (`y = 0.40..0.52*H`)!
    wy0, wy1 = int(0.40 * h), int(0.52 * h)
    bg_ref = np.array(STUDIO_NEUTRAL_BG_RGB, dtype=np.float32)
    s_chroma = np.max(s_arr[wy0:wy1, :], axis=2) - np.min(s_arr[wy0:wy1, :], axis=2)
    is_neutral_gap = (
        (s_pm[wy0:wy1, :] == 0)
        & (np.max(np.abs(s_arr[wy0:wy1, :] - bg_ref[None, None, :]), axis=2) <= 18.0)
        & (s_chroma <= 11.0)
    )
    is_base_wrist = np.isin(b_pm[wy0:wy1, :], (14, 15)) & (b_arr[wy0:wy1, :, 3] > 150)
    heal_band = is_neutral_gap & is_base_wrist
    if int(np.count_nonzero(heal_band)) < 16:
        return synth_bytes

    heal_full = np.zeros((h, w), dtype=np.float32)
    heal_full[wy0:wy1, :] = heal_band.astype(np.float32)
    heal_soft = cv2.GaussianBlur(heal_full, (5, 5), sigmaX=1.1)[:, :, None]
    blended = np.clip(
        np.rint(s_arr * (1.0 - heal_soft) + b_arr[:, :, :3].astype(np.float32) * heal_soft),
        0,
        255,
    ).astype(np.uint8)
    buf = io.BytesIO()
    Image.fromarray(blended, mode="RGB").save(buf, format="WEBP", quality=94, method=4)
    return buf.getvalue()


class VtonPriorityScheduler:
    """
    In-process Tier-2 GPU Priority Orchestrator (`P1 > P2 > P3`, `concurrency = 1`)
    running inside `services/ai-tryon` FastAPI `lifespan` (0 extra OS processes).

    Provides:
      1. Unified GPU slot arbiter (`acquire_gpu_slot("P1_PRIVATE_USER_TRYON")`) shared
         with P1 private customer try-ons so P1 ALWAYS preempts queued P2/P3 work.
      2. Fast Cache Short-Circuit (before enqueue AND right before GPU worker call).
      3. Single-Flight Coalescing per `combo_hash` (with automatic `P3 -> P2` promotion).
      4. Per-User Supersede for `P2_MODEL_COMBO_ONDEMAND` (max 1 `QUEUED` job per user).
      5. Pre-GPU Gender & Slot Safety Gate (`MODEL_GARMENT_GENDER_MISMATCH`, etc.).
      6. Base Model Anchor sequential CatVTON rendering -> `media-pipeline` (`atelier-assets`)
         -> `catalog-lookbook` write-through upsert -> Zero-PII `tryon_demand_events`
         -> fail-soft BFF Socket.io callback.
    """

    def __init__(
        self,
        *,
        db: TryOnDatabase,
        provider: VTONProvider,
        catalog_url: str = "http://127.0.0.1:4002",
        media_url: str = "http://127.0.0.1:4003",
        bff_url: str = "http://127.0.0.1:4000",
        internal_secret: str = "Atelier_Internal_Svc_2026!",
        demand_signal_service: DemandSignalService | None = None,
        minio: MinioStorageClient | None = None,
        http_client_factory: Callable[[float], httpx.AsyncClient] | None = None,
    ) -> None:
        self.db = db
        self.provider = provider
        self.catalog_url = catalog_url.rstrip("/")
        self.media_url = media_url.rstrip("/")
        self.bff_url = bff_url.rstrip("/")
        self.internal_secret = (internal_secret or "").strip()
        self.demand_signal_service = demand_signal_service
        self.minio = minio
        self._http_client_factory = http_client_factory

        self._arbiter = _GpuSlotArbiter(max_concurrent_gpu_jobs=1)
        self._state_lock = asyncio.Lock()
        self._combo_enqueue_locks: OrderedDict[str, asyncio.Lock] = OrderedDict()
        self._inflight_by_combo_hash: dict[str, _InflightComboJob] = {}
        self._inflight_by_job_id: dict[str, _InflightComboJob] = {}
        self._queued_p2_by_user: dict[str, str] = {}
        self._bg_tasks: set[asyncio.Task[None]] = set()
        self._started = False

    def _open_http_client(self, timeout_seconds: float = 15.0) -> httpx.AsyncClient:
        if self._http_client_factory is not None:
            return self._http_client_factory(timeout_seconds)
        return httpx.AsyncClient(
            timeout=httpx.Timeout(timeout_seconds, connect=min(5.0, timeout_seconds))
        )

    def _internal_headers(self, *, correlation_id: str = "") -> dict[str, str]:
        headers: dict[str, str] = {"Accept": "application/json"}
        if self.internal_secret:
            headers["x-internal-secret"] = self.internal_secret
            headers["x-internal-service-secret"] = self.internal_secret
        if correlation_id:
            headers["X-Correlation-Id"] = correlation_id
        return headers

    def _get_combo_enqueue_lock(self, combo_hash: str) -> asyncio.Lock:
        lock = self._combo_enqueue_locks.get(combo_hash)
        if lock is not None:
            self._combo_enqueue_locks.move_to_end(combo_hash)
            return lock
        if len(self._combo_enqueue_locks) >= MAX_COMBO_ENQUEUE_LOCKS:
            for old_hash in list(self._combo_enqueue_locks.keys()):
                if len(self._combo_enqueue_locks) < MAX_COMBO_ENQUEUE_LOCKS:
                    break
                old_lock = self._combo_enqueue_locks[old_hash]
                if not old_lock.locked() and old_hash not in self._inflight_by_combo_hash:
                    self._combo_enqueue_locks.pop(old_hash, None)
        lock = asyncio.Lock()
        self._combo_enqueue_locks[combo_hash] = lock
        return lock

    async def start(self) -> None:
        await self._fail_orphaned_jobs()
        self._started = True

    async def _fail_orphaned_jobs(self) -> None:
        """The queue lives in RAM, so rows still open at startup belong to a stopped process."""
        # shortcut: assumes one scheduler process per DB, add an owner/lease column before running several
        now = utcnow()
        async with self.db.session() as db_sess:
            result = await db_sess.execute(
                update(ModelComboRenderJob)
                .where(ModelComboRenderJob.status.in_(("QUEUED", "RENDERING")))
                .values(
                    status="FAILED",
                    error_code="SERVICE_RESTARTED",
                    error_message="Dịch vụ khởi động lại khi đang kết xuất. Vui lòng thử lại.",
                    completed_at=now,
                )
            )
            batches = await db_sess.scalars(
                select(AdminPrebakeBatch).where(AdminPrebakeBatch.status.in_(("QUEUED", "RUNNING")))
            )
            for batch in batches:
                done = int(batch.completed_combos) + int(batch.cached_skipped_combos)
                batch.failed_combos = max(0, int(batch.total_combos) - done)
                if batch.failed_combos == 0:
                    batch.status = "COMPLETED"
                else:
                    batch.status = "PARTIAL_FAILED" if done else "FAILED"
                batch.updated_at = now
            await db_sess.commit()
        if result.rowcount:
            logger.warning("Marked %d orphaned combo render jobs as FAILED", result.rowcount)

    async def stop(self) -> None:
        self._started = False
        tasks = list(self._bg_tasks)
        for t in tasks:
            if not t.done():
                t.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self._bg_tasks.clear()
        async with self._state_lock:
            self._inflight_by_combo_hash.clear()
            self._inflight_by_job_id.clear()
            self._queued_p2_by_user.clear()

    @asynccontextmanager
    async def acquire_gpu_slot(
        self,
        priority_class: VtonQueuePriority = "P1_PRIVATE_USER_TRYON",
        *,
        job_id: str | None = None,
    ) -> AsyncIterator[None]:
        """Acquire exclusive GPU execution slot honoring strict `P1 > P2 > P3` priority."""
        async with self._arbiter.acquire(priority_class, job_id=job_id):
            yield

    def get_queue_stats(self) -> dict[str, int]:
        return self._arbiter.queue_stats()

    async def wait_for_job(self, job_id: str, *, timeout: float = 15.0) -> dict[str, Any] | None:
        """Await completion of an in-flight background job (helpful for deterministic tests)."""
        entry = self._inflight_by_job_id.get(job_id)
        if entry is not None and entry.task is not None and not entry.task.done():
            await asyncio.wait_for(asyncio.shield(entry.task), timeout=timeout)
        return await self.get_render_job(job_id)

    async def wait_all(self, *, timeout: float = 20.0) -> None:
        tasks = [t for t in list(self._bg_tasks) if not t.done()]
        if tasks:
            await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), timeout=timeout)

    # -------------------------------------------------------------------------
    # Upstream HTTP Helpers (Zero Direct DB Access to catalog_db / media_db!)
    # -------------------------------------------------------------------------

    async def _fetch_render_context(
        self,
        *,
        studio_model_id: str,
        top_product_id: str | None = None,
        bottom_product_id: str | None = None,
        one_piece_product_id: str | None = None,
        outerwear_product_id: str | None = None,
        accessory_product_id: str | None = None,
        correlation_id: str = "",
    ) -> dict[str, Any]:
        params: dict[str, str] = {"studioModelId": studio_model_id}
        if top_product_id:
            params["topProductId"] = top_product_id
        if bottom_product_id:
            params["bottomProductId"] = bottom_product_id
        if one_piece_product_id:
            params["onePieceProductId"] = one_piece_product_id
        if outerwear_product_id:
            params["outerwearProductId"] = outerwear_product_id
        if accessory_product_id:
            params["accessoryProductId"] = accessory_product_id

        url = f"{self.catalog_url}/internal/model-styling/render-context"
        try:
            async with self._open_http_client(10.0) as client:
                resp = await client.get(
                    url,
                    params=params,
                    headers=self._internal_headers(correlation_id=correlation_id),
                )
        except Exception as exc:
            raise ModelComboUpstreamError(
                code="CATALOG_RENDER_CONTEXT_UNAVAILABLE",
                message=f"Không thể kết nối catalog-lookbook render-context: {exc.__class__.__name__}",
                status_code=502,
            ) from exc

        if resp.status_code == 404:
            raise ModelComboValidationError(
                code="STUDIO_MODEL_OR_GARMENT_NOT_FOUND",
                message="Không tìm thấy người mẫu studio hoặc sản phẩm yêu cầu.",
                status_code=404,
            )
        if resp.status_code >= 400:
            raise ModelComboUpstreamError(
                code="CATALOG_RENDER_CONTEXT_FAILED",
                message=f"catalog-lookbook render-context lỗi HTTP {resp.status_code}",
                status_code=502,
                details={"upstreamStatus": resp.status_code},
            )

        return _unwrap_api_envelope(resp.json())

    async def _lookup_cached_combo(
        self,
        combo_hash: str,
        *,
        correlation_id: str = "",
    ) -> dict[str, Any] | None:
        url = f"{self.catalog_url}/v1/model-styling/combos/{combo_hash}"
        try:
            async with self._open_http_client(6.0) as client:
                resp = await client.get(
                    url,
                    headers=self._internal_headers(correlation_id=correlation_id),
                )
            if resp.status_code == 404:
                return None
            if resp.status_code >= 400:
                return None
            data = _unwrap_api_envelope(resp.json())
            if isinstance(data.get("combo"), dict):
                return data["combo"]
            if data.get("comboHash") and data.get("frontImageUrl"):
                return data
            return None
        except Exception:
            return None

    async def _upload_rendered_combo_to_media(
        self,
        *,
        studio_model_code: str,
        combo_hash: str,
        webp_bytes: bytes,
        correlation_id: str = "",
    ) -> dict[str, Any]:
        url = f"{self.media_url}/internal/media/model-combos"
        payload = {
            "studioModelCode": studio_model_code,
            "comboHash": combo_hash,
            "imageBase64": base64.b64encode(webp_bytes).decode("ascii"),
            "format": "webp",
        }
        try:
            async with self._open_http_client(20.0) as client:
                resp = await client.post(
                    url,
                    json=payload,
                    headers=self._internal_headers(correlation_id=correlation_id),
                )
        except Exception as exc:
            raise ModelComboUpstreamError(
                code="MEDIA_PIPELINE_UPLOAD_UNAVAILABLE",
                message=f"Không thể tải ảnh tổ hợp lên media-pipeline: {exc.__class__.__name__}",
                status_code=502,
            ) from exc

        if resp.status_code >= 400:
            raise ModelComboUpstreamError(
                code="MEDIA_PIPELINE_UPLOAD_FAILED",
                message=f"media-pipeline trả lỗi HTTP {resp.status_code} khi lưu model-combos.",
                status_code=502,
                details={"upstreamStatus": resp.status_code},
            )

        data = _unwrap_api_envelope(resp.json())
        bucket = str(data.get("bucket") or MODEL_ASSETS_BUCKET).strip()
        if bucket == PRIVATE_TRYON_BUCKET:
            raise ModelComboUpstreamError(
                code="ZERO_PII_BUCKET_ISOLATION_VIOLATION",
                message="Cấm lưu ảnh mẫu studio vào bucket riêng tư atelier-private-tryon.",
                status_code=500,
            )
        result_url = str(data.get("url") or "").strip()
        if not result_url:
            raise ModelComboUpstreamError(
                code="MEDIA_PIPELINE_EMPTY_URL",
                message="media-pipeline không trả về URL ảnh tổ hợp hợp lệ.",
                status_code=502,
            )
        return data

    async def _upsert_rendered_combo_in_catalog(
        self,
        *,
        combo_hash: str,
        studio_model_id: str,
        slots_dict: dict[str, Any],
        front_image_url: str,
        render_source: Literal["USER_ONDEMAND_CACHE", "ADMIN_PREBAKE"],
        correlation_id: str = "",
    ) -> dict[str, Any]:
        url = f"{self.catalog_url}/internal/model-styling/combos/upsert-rendered"
        payload = {
            "comboHash": combo_hash,
            "studioModelId": studio_model_id,
            "topProductId": slots_dict.get("topProductId"),
            "bottomProductId": slots_dict.get("bottomProductId"),
            "onePieceProductId": slots_dict.get("onePieceProductId"),
            "outerwearProductId": slots_dict.get("outerwearProductId"),
            "frontImageUrl": front_image_url,
            "renderSource": render_source,
            "isVerified": True,
        }
        try:
            async with self._open_http_client(15.0) as client:
                resp = await client.post(
                    url,
                    json=payload,
                    headers=self._internal_headers(correlation_id=correlation_id),
                )
        except Exception as exc:
            raise ModelComboUpstreamError(
                code="CATALOG_COMBO_UPSERT_UNAVAILABLE",
                message=f"Không thể ghi bộ nhớ đệm combo về catalog-lookbook: {exc.__class__.__name__}",
                status_code=502,
            ) from exc

        if resp.status_code >= 400:
            raise ModelComboUpstreamError(
                code="CATALOG_COMBO_UPSERT_FAILED",
                message=f"catalog-lookbook upsert-rendered lỗi HTTP {resp.status_code}",
                status_code=502,
                details={"upstreamStatus": resp.status_code},
            )

        data = _unwrap_api_envelope(resp.json())
        combo = data.get("combo") if isinstance(data.get("combo"), dict) else data
        return combo

    async def _emit_bff_combo_updated(
        self,
        *,
        job_dto: dict[str, Any],
        batch_id: str | None = None,
        subscriber_user_ids: Sequence[str] = (),
        correlation_id: str = "",
    ) -> None:
        """Fail-soft realtime webhook to BFF Socket.io (`model-styling:combo-updated`)."""
        clean_users = sorted({u.strip() for u in subscriber_user_ids if u and u.strip()})
        if not clean_users:
            return
        url = f"{self.bff_url}/internal/realtime/model-styling/combo-updated"
        payload: dict[str, Any] = {
            "event": MODEL_STYLING_COMBO_UPDATED_EVENT,
            "jobId": job_dto["jobId"],
            "comboHash": job_dto["comboHash"],
            "studioModelId": job_dto["studioModelId"],
            "priorityClass": job_dto["priorityClass"],
            "status": job_dto["status"],
            "renderTier": job_dto["renderTier"],
            "queuePosition": job_dto.get("queuePosition"),
            "resultImageUrl": job_dto.get("resultImageUrl"),
            "comboRecord": job_dto.get("comboRecord"),
            "accessoryOverlay": job_dto.get("accessoryOverlay"),
            "batchId": batch_id,
            "errorCode": job_dto.get("errorCode"),
            "errorMessage": job_dto.get("errorMessage"),
            "renderDurationMs": job_dto.get("renderDurationMs"),
            "updatedAt": utcnow().isoformat(),
        }
        if clean_users:
            payload["userId"] = clean_users[0]
            payload["requestedByUserId"] = clean_users[0]
            payload["subscriberUserIds"] = clean_users
            payload["userIds"] = clean_users
        try:
            async with self._open_http_client(3.0) as client:
                await client.post(
                    url,
                    json=payload,
                    headers=self._internal_headers(correlation_id=correlation_id),
                )
        except Exception as exc:
            logger.debug(
                "Fail-soft BFF realtime callback skipped for job=%s: %s",
                job_dto.get("jobId"),
                exc,
            )

    async def _load_public_asset_bytes(self, source_url: str) -> bytes:
        cleaned = (source_url or "").strip()
        if not cleaned:
            raise ValueError("Empty asset URL for model-combo render.")

        lower = cleaned.lower()
        if lower.startswith("data:") and "," in cleaned:
            return base64.b64decode(cleaned.split(",", 1)[1].strip())

        allowed_public_buckets = {
            (getattr(self.minio, "public_bucket", None) or "atelier-public").strip(),
            (getattr(self.minio, "garments_bucket", None) or "atelier-garments").strip(),
            (getattr(self.minio, "assets_bucket", None) or MODEL_ASSETS_BUCKET).strip(),
        }
        minio_endpoint_url = getattr(self.minio, "endpoint_url", None) if self.minio else None

        async def _read_bucket_or_local_minio(bkt: str, obj_key: str) -> bytes | None:
            if self.minio is not None:
                data = await self.minio.get_object_bytes(bucket=bkt, key=obj_key)
                if data:
                    return data
            local_root = (REPO_ROOT / ".local-minio" / bkt).resolve()
            cand_local = (local_root / obj_key).resolve()
            if (
                cand_local.is_relative_to(local_root)
                and cand_local.is_file()
                and cand_local.stat().st_size <= MAX_IMAGE_BYTES
            ):
                return await asyncio.to_thread(cand_local.read_bytes)
            return None

        if lower.startswith("minio://"):
            rest = cleaned[len("minio://") :].lstrip("/")
            parts = rest.split("/", 1)
            if len(parts) != 2:
                raise ValueError(f"Malformed minio URI: {cleaned}")
            bucket, key = parts[0].strip(), parts[1].strip()
            if bucket == PRIVATE_TRYON_BUCKET:
                raise ModelComboValidationError(
                    code="ZERO_PII_PRIVATE_BUCKET_FORBIDDEN",
                    message="Cấm đọc ảnh từ bucket riêng tư atelier-private-tryon trong luồng mẫu studio.",
                    status_code=422,
                )
            if bucket not in allowed_public_buckets:
                raise ForbiddenMinioBucketError(
                    f"Blocked studio asset read from disallowed MinIO bucket '{bucket}'.",
                    details={"bucket": bucket, "allowedBuckets": sorted(allowed_public_buckets)},
                )
            if not key or ".." in key or "\\" in key or "\x00" in key:
                raise ValueError(f"Unsafe MinIO object key: {cleaned}")
            data = await _read_bucket_or_local_minio(bucket, key)
            if data:
                return data
            raise ValueError(f"MinIO object not found: {cleaned}")

        if cleaned.startswith("/"):
            if ".." in cleaned or "\\" in cleaned or "\x00" in cleaned:
                raise ValueError(f"Unsafe relative asset path: {cleaned}")
            if cleaned.startswith(f"/{PRIVATE_TRYON_BUCKET}/"):
                raise ModelComboValidationError(
                    code="ZERO_PII_PRIVATE_BUCKET_FORBIDDEN",
                    message="Cấm đọc ảnh từ bucket riêng tư atelier-private-tryon trong luồng mẫu studio.",
                    status_code=422,
                )
            assets_bucket_name = (getattr(self.minio, "assets_bucket", None) or MODEL_ASSETS_BUCKET).strip()
            for direct_bkt in {MODEL_ASSETS_BUCKET, assets_bucket_name}:
                bkt_prefix = f"/{direct_bkt}/"
                if cleaned.startswith(bkt_prefix):
                    key_only = cleaned[len(bkt_prefix) :].split("?", 1)[0].split("#", 1)[0].lstrip("/")
                    if not key_only:
                        raise ValueError(f"Malformed studio asset path: {cleaned}")
                    data = await _read_bucket_or_local_minio(direct_bkt, key_only)
                    if data:
                        return data
                    raise ValueError(f"Studio asset not found: {cleaned}")
            if cleaned.startswith("/storage/"):
                bucket, key = OutboundUrlAndSsrfGuard.validate_storage_proxy_garment_path(
                    cleaned,
                    allowed_buckets=allowed_public_buckets,
                    private_bucket=PRIVATE_TRYON_BUCKET,
                )
                data = await _read_bucket_or_local_minio(bucket, key)
                if data:
                    return data
                raise ValueError(f"Storage proxy studio asset not found: {cleaned}")
            candidate_rel_paths = (cleaned,) + _STUDIO_LOOK_SEED_ALIASES.get(
                cleaned.lower(),
                (),
            )
            for rel_path in candidate_rel_paths:
                candidate = (STOREFRONT_PUBLIC_DIR / rel_path.lstrip("/")).resolve()
                if (
                    any(
                        candidate.is_relative_to(allowed_dir)
                        for allowed_dir in _ALLOWED_STATIC_ASSET_DIRS
                    )
                    and candidate.is_file()
                ):
                    return await asyncio.to_thread(candidate.read_bytes)
            raise ValueError(f"Static storefront asset not found: {cleaned}")

        if lower.startswith(("http://", "https://")):
            if f"/{PRIVATE_TRYON_BUCKET}/" in lower:
                raise ModelComboValidationError(
                    code="ZERO_PII_PRIVATE_BUCKET_FORBIDDEN",
                    message="Cấm đọc ảnh từ bucket riêng tư atelier-private-tryon trong luồng mẫu studio.",
                    status_code=422,
                )

            # Allow ONLY exact configured internal media-pipeline origin on safe public asset paths
            # (blocks `/v1/internal/*`, `/atelier-documents/*`, traversal, and all other loopback ports).
            media_origin_ok = False
            media_fetch_url = cleaned
            if (self.media_url or "").strip():
                try:
                    req_origin, req_scheme, req_host, req_port = _normalize_origin(cleaned)
                    med_origin, med_scheme, med_host, med_port = _normalize_origin(self.media_url)
                    same_loopback_media = (
                        req_scheme == med_scheme
                        and req_port == med_port
                        and req_host in ("127.0.0.1", "localhost")
                        and med_host in ("127.0.0.1", "localhost")
                    )
                    if req_origin == med_origin or same_loopback_media:
                        from urllib.parse import unquote, urlparse

                        parsed_med = urlparse(cleaned)
                        norm_path = unquote(parsed_med.path or "")
                        if (
                            ".." not in norm_path
                            and "\\" not in norm_path
                            and "\x00" not in norm_path
                            and (
                                norm_path.startswith("/assets/")
                                or any(
                                    norm_path.startswith(f"/v1/media/public/{b}/")
                                    for b in allowed_public_buckets
                                )
                            )
                        ):
                            media_origin_ok = True
                            media_fetch_url = (
                                f"{med_origin}{parsed_med.path}"
                                if same_loopback_media and req_origin != med_origin
                                else cleaned
                            )
                        else:
                            if "/atelier-documents/" in norm_path.lower():
                                raise ForbiddenMinioBucketError(
                                    "Blocked media-pipeline read from private atelier-documents bucket."
                                )
                            raise SsrfUrlBlockedError(
                                f"Blocked non-public media-pipeline path '{norm_path}'.",
                                details={"url": cleaned, "path": norm_path},
                            )
                except (ForbiddenMinioBucketError, SsrfUrlBlockedError):
                    raise
                except ValueError:
                    pass

            if media_origin_ok:
                async with self._open_http_client(15.0) as client:
                    async with client.stream("GET", media_fetch_url, follow_redirects=False) as resp:
                        if resp.status_code in (301, 302, 303, 307, 308):
                            raise SsrfUrlBlockedError(
                                f"Redirects are forbidden for internal media asset URL '{cleaned}'.",
                                details={"url": cleaned},
                            )
                        resp.raise_for_status()
                        buf = bytearray()
                        async for chunk in resp.aiter_bytes():
                            if not chunk:
                                continue
                            if len(buf) + len(chunk) > MAX_IMAGE_BYTES:
                                raise InvalidImageMagicBytesError(
                                    f"Downloaded studio asset exceeds maximum {MAX_IMAGE_BYTES} bytes."
                                )
                            buf.extend(chunk)
                        return bytes(buf)

            validated_url = OutboundUrlAndSsrfGuard.validate_garment_source_url(
                cleaned,
                minio_endpoint_url=minio_endpoint_url,
                allowed_minio_buckets=allowed_public_buckets,
                private_bucket=PRIVATE_TRYON_BUCKET,
            )
            try:
                if self._http_client_factory is not None:
                    async with self._open_http_client(15.0) as client:
                        return await OutboundUrlAndSsrfGuard.safe_fetch_bytes(
                            validated_url,
                            allow_configured_minio=True,
                            minio_endpoint_url=minio_endpoint_url,
                            allowed_minio_buckets=allowed_public_buckets,
                            private_bucket=PRIVATE_TRYON_BUCKET,
                            max_bytes=MAX_IMAGE_BYTES,
                            timeout_seconds=15.0,
                            max_redirects=0,
                            client=client,
                        )
                return await OutboundUrlAndSsrfGuard.safe_fetch_bytes(
                    validated_url,
                    allow_configured_minio=True,
                    minio_endpoint_url=minio_endpoint_url,
                    allowed_minio_buckets=allowed_public_buckets,
                    private_bucket=PRIVATE_TRYON_BUCKET,
                    max_bytes=MAX_IMAGE_BYTES,
                    timeout_seconds=15.0,
                    max_redirects=0,
                )
            except (ForbiddenMinioBucketError, SsrfUrlBlockedError, InvalidImageMagicBytesError):
                raise
            except Exception:
                from urllib.parse import unquote, urlparse

                parsed_fb = urlparse(validated_url)
                fb_parts = [p for p in unquote(parsed_fb.path or "").lstrip("/").split("/") if p]
                if len(fb_parts) >= 2 and fb_parts[0] in allowed_public_buckets:
                    fb_data = await _read_bucket_or_local_minio(fb_parts[0], "/".join(fb_parts[1:]))
                    if fb_data:
                        return fb_data
                raise

        raise ValueError(f"Unsupported asset source URL: {cleaned}")

    async def _record_zero_pii_demand_signals(
        self,
        *,
        job_id: str,
        priority_class: str,
        requested_by_user_id: str | None,
        main_garments: Sequence[GpuRenderSlotMeta],
        studio_model_id: str | None = None,
        combo_hash: str | None = None,
    ) -> None:
        user_val = (
            requested_by_user_id
            if priority_class == "P2_MODEL_COMBO_ONDEMAND" and requested_by_user_id
            else None
        )
        product_ids = [g.product_id for g in main_garments if g.product_id]
        if not product_ids:
            return
        try:
            await record_model_styling_demand_events(
                db=self.db,
                demand_signal_service=self.demand_signal_service,
                user_id=user_val,
                event_type="MODEL_COMBO_RENDERED",
                product_ids=product_ids,
                source_channel=MODEL_STYLING_SOURCE_CHANNEL,
                studio_model_id=studio_model_id,
                combo_hash=combo_hash,
                session_id=job_id,
            )
        except Exception as exc:
            logger.warning("Failed persisting Zero-PII demand events for job=%s: %s", job_id, exc)

    # -------------------------------------------------------------------------
    # Serialization Helpers (Matching ModelComboRenderJobDto & AdminPrebakeBatchDto)
    # -------------------------------------------------------------------------

    def _serialize_job_row(
        self,
        row: ModelComboRenderJob,
        *,
        accessory_overlay: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        status_val = str(row.status)
        render_tier: ModelRenderTier = (
            "TIER1_PREBAKED_CACHE"
            if status_val == "CACHE_HIT"
            else "TIER2_ONDEMAND_AI"
        )
        if status_val == "QUEUED":
            queue_pos = self._arbiter.queue_position(row.id)
        elif status_val in ("CACHE_HIT", "RENDERING", "SUCCEEDED"):
            queue_pos = 0
        else:
            queue_pos = None

        return {
            "jobId": row.id,
            "comboHash": row.combo_hash,
            "studioModelId": row.studio_model_id,
            "priorityClass": row.priority_class,
            "status": status_val,
            "renderTier": render_tier,
            "queuePosition": queue_pos,
            "resultImageUrl": row.result_image_url,
            "comboRecord": row.combo_record_jsonb,
            "accessoryOverlay": accessory_overlay,
            "errorCode": row.error_code,
            "errorMessage": row.error_message,
            "renderDurationMs": row.render_duration_ms,
            "createdAt": _iso_or_none(row.created_at) or utcnow().isoformat(),
            "startedAt": _iso_or_none(row.started_at),
            "completedAt": _iso_or_none(row.completed_at),
        }

    @staticmethod
    def _serialize_batch_row(row: AdminPrebakeBatch) -> dict[str, Any]:
        job_ids = row.job_ids_jsonb if isinstance(row.job_ids_jsonb, list) else []
        return {
            "batchId": row.id,
            "presetId": row.preset_id,
            "studioModelId": row.studio_model_id,
            "totalCombos": int(row.total_combos),
            "completedCombos": int(row.completed_combos),
            "cachedSkippedCombos": int(row.cached_skipped_combos),
            "failedCombos": int(row.failed_combos),
            "status": str(row.status),
            "jobIds": [str(jid) for jid in job_ids],
            "createdBy": row.created_by,
            "createdAt": _iso_or_none(row.created_at) or utcnow().isoformat(),
            "updatedAt": _iso_or_none(row.updated_at) or utcnow().isoformat(),
        }

    # -------------------------------------------------------------------------
    # Public API Methods: Enqueue / Query / Prebake Matrix
    # -------------------------------------------------------------------------

    async def request_combo_render(
        self,
        *,
        studio_model_id: str,
        top_product_id: str | None = None,
        bottom_product_id: str | None = None,
        one_piece_product_id: str | None = None,
        outerwear_product_id: str | None = None,
        accessory_product_id: str | None = None,
        quality_mode: str = "fast",
        force_rerender: bool = False,
        priority_class: Literal["P2_MODEL_COMBO_ONDEMAND", "P3_ADMIN_PREBAKE_BATCH"] = "P2_MODEL_COMBO_ONDEMAND",
        requested_by_user_id: str | None = None,
        batch_id: str | None = None,
        correlation_id: str = "",
        preloaded_context: dict[str, Any] | None = None,
    ) -> tuple[dict[str, Any], int]:
        """
        Orchestrate a Tier-2 on-demand or Tier-1 admin pre-bake combo render.
        Returns `(ModelComboRenderJobDto_dict, http_status_code)` (`200` if `CACHE_HIT`,
        `202` if `QUEUED`/`RENDERING`). Raises `ModelComboValidationError` (`422`) on
        pre-GPU validation failure (e.g. `MODEL_GARMENT_GENDER_MISMATCH`, `ACCESSORY_NOT_ALLOWED_ON_GPU`).
        """
        norm_model_id = (studio_model_id or "").strip()
        if not norm_model_id:
            raise ModelComboValidationError(
                code="VALIDATION_ERROR",
                message="studioModelId là bắt buộc.",
                status_code=422,
            )

        norm_top = (top_product_id or "").strip() or None
        norm_bottom = (bottom_product_id or "").strip() or None
        norm_one_piece = (one_piece_product_id or "").strip() or None
        norm_outerwear = (outerwear_product_id or "").strip() or None
        norm_accessory = (accessory_product_id or "").strip() or None
        norm_quality = normalize_quality_mode(quality_mode) or "fast"
        norm_user_id = (requested_by_user_id or "").strip() or None

        # Pre-check accessory-only payload BEFORE even hitting render-context
        has_any_main = any((norm_top, norm_bottom, norm_one_piece, norm_outerwear))
        if not has_any_main:
            if norm_accessory:
                raise ModelComboValidationError(
                    code="ACCESSORY_NOT_ALLOWED_ON_GPU",
                    message=(
                        "Phụ kiện (ACCESSORY) không được phép đẩy sang GPU VTON; "
                        "hãy kết xuất qua tầng Composite 2D."
                    ),
                    status_code=422,
                    details={
                        "offendingSlot": "ACCESSORY",
                        "offendingProductId": norm_accessory,
                    },
                )
            raise ModelComboValidationError(
                code="EMPTY_MAIN_GARMENTS",
                message=(
                    "Cần ít nhất một trang phục chính (TOP, BOTTOM, ONE_PIECE hoặc OUTERWEAR) "
                    "trước khi gửi lên GPU."
                ),
                status_code=422,
            )

        combo_hash = compute_model_combo_hash(
            studio_model_id=norm_model_id,
            top_product_id=norm_top,
            bottom_product_id=norm_bottom,
            one_piece_product_id=norm_one_piece,
            outerwear_product_id=norm_outerwear,
        )

        # Serialize concurrent enqueue decisions for the SAME combo_hash -> airtight Single-Flight!
        combo_lock = self._get_combo_enqueue_lock(combo_hash)
        async with combo_lock:
            # 1. Single-Flight Coalescing check BEFORE fetching render-context again
            if not force_rerender:
                existing_dto = await self._try_coalesce_inflight(
                    combo_hash=combo_hash,
                    priority_class=priority_class,
                    requested_by_user_id=norm_user_id,
                    batch_id=batch_id,
                )
                if existing_dto is not None:
                    return existing_dto, 202

            # 2. Fetch Render Context from catalog-lookbook (:4002) over HTTP
            ctx = preloaded_context
            if ctx is None:
                ctx = await self._fetch_render_context(
                    studio_model_id=norm_model_id,
                    top_product_id=norm_top,
                    bottom_product_id=norm_bottom,
                    one_piece_product_id=norm_one_piece,
                    outerwear_product_id=norm_outerwear,
                    accessory_product_id=norm_accessory,
                    correlation_id=correlation_id,
                )

            studio_model = ctx.get("studioModel")
            if not isinstance(studio_model, dict) or not studio_model.get("baseFrontImageUrl"):
                raise ModelComboValidationError(
                    code="STUDIO_MODEL_BASE_IMAGE_MISSING",
                    message="Người mẫu studio thiếu ảnh gốc (baseFrontImageUrl) để kết xuất.",
                    status_code=422,
                )

            raw_garments = ctx.get("garments") if isinstance(ctx.get("garments"), list) else []
            accessory_overlay = (
                ctx.get("accessoryOverlay")
                if isinstance(ctx.get("accessoryOverlay"), dict)
                else None
            )

            # Separate requested main garment slots from optional Tier-3 accessory
            requested_main_ids = {
                pid
                for pid in (norm_top, norm_bottom, norm_one_piece, norm_outerwear)
                if pid
            }
            gpu_candidate_garments: list[dict[str, Any]] = []
            for g in raw_garments:
                if not isinstance(g, dict):
                    continue
                g_slot = str(g.get("slot") or "").strip().upper()
                g_pid = str(g.get("productId") or "").strip()
                # Ignore the separately-passed Tier-3 accessoryProductId UNLESS it was placed into a main slot
                if (
                    g_slot == "ACCESSORY"
                    and norm_accessory
                    and g_pid == norm_accessory
                    and g_pid not in requested_main_ids
                ):
                    continue
                gpu_candidate_garments.append(g)

            # 3. Pre-GPU Safety Gate (Gender Guard, Slot Conflicts, Accessory Block) — 0 GPU call!
            validation = validate_model_combo_for_gpu_render(
                studio_model_gender=str(studio_model.get("gender") or ""),
                slots_with_meta=gpu_candidate_garments,
            )
            if not validation.valid:
                raise ModelComboValidationError(
                    code=validation.code or "GPU_RENDER_VALIDATION_FAILED",
                    message=validation.message_vi or "Tổ hợp trang phục không hợp lệ cho GPU.",
                    status_code=422,
                    details={
                        k: v
                        for k, v in (
                            ("offendingSlot", validation.offending_slot),
                            ("offendingProductId", validation.offending_product_id),
                            ("studioModelGender", studio_model.get("gender")),
                        )
                        if v is not None
                    },
                )

            slots_dict: dict[str, Any] = {
                "topProductId": norm_top,
                "bottomProductId": norm_bottom,
                "onePieceProductId": norm_one_piece,
                "outerwearProductId": norm_outerwear,
                "accessoryProductId": norm_accessory,
            }

            # 4. Fast Cache Short-Circuit #1 (before enqueueing)
            existing_combo = (
                ctx.get("existingCombo")
                if isinstance(ctx.get("existingCombo"), dict)
                else None
            )
            if not force_rerender and existing_combo is None and "existingCombo" not in ctx:
                existing_combo = await self._lookup_cached_combo(
                    combo_hash,
                    correlation_id=correlation_id,
                )

            if not force_rerender and existing_combo is not None and existing_combo.get("frontImageUrl"):
                now = utcnow()
                hit_row = ModelComboRenderJob(
                    id=str(uuid4()),
                    combo_hash=combo_hash,
                    studio_model_id=norm_model_id,
                    priority_class=priority_class,
                    requested_by_user_id=norm_user_id,
                    batch_id=batch_id,
                    slots_jsonb=slots_dict,
                    quality_mode=norm_quality,
                    status="CACHE_HIT",
                    result_image_url=str(existing_combo["frontImageUrl"]),
                    combo_record_jsonb=existing_combo,
                    render_duration_ms=0,
                    created_at=now,
                    started_at=now,
                    completed_at=now,
                )
                async with self.db.session() as db_sess:
                    db_sess.add(hit_row)
                    await db_sess.commit()

                dto = self._serialize_job_row(
                    hit_row,
                    accessory_overlay=accessory_overlay,
                )
                return dto, 200

            # 5. Cache MISS -> Persist QUEUED job, apply Per-User Supersede, launch background task
            job_id = str(uuid4())
            now = utcnow()
            job_row = ModelComboRenderJob(
                id=job_id,
                combo_hash=combo_hash,
                studio_model_id=norm_model_id,
                priority_class=priority_class,
                requested_by_user_id=norm_user_id,
                batch_id=batch_id,
                slots_jsonb=slots_dict,
                quality_mode=norm_quality,
                status="QUEUED",
                created_at=now,
            )
            async with self.db.session() as db_sess:
                db_sess.add(job_row)
                await db_sess.commit()

            entry = _InflightComboJob(
                job_id=job_id,
                combo_hash=combo_hash,
                studio_model_id=norm_model_id,
                priority_class=priority_class,
                requested_by_user_id=norm_user_id,
                batch_id=batch_id,
                slots_dict=slots_dict,
                quality_mode=norm_quality,
                force_rerender=force_rerender,
                studio_model=studio_model,
                main_garments=validation.main_garment_slots,
                accessory_overlay=accessory_overlay,
                batch_ids=[batch_id] if batch_id else [],
                subscriber_user_ids=[norm_user_id] if norm_user_id else [],
                status="QUEUED",
            )

            superseded_old: _InflightComboJob | None = None
            async with self._state_lock:
                # Per-User Supersede: max 1 QUEUED P2 job per user
                if priority_class == "P2_MODEL_COMBO_ONDEMAND" and norm_user_id:
                    old_job_id = self._queued_p2_by_user.get(norm_user_id)
                    if old_job_id and old_job_id != job_id:
                        old_entry = self._inflight_by_job_id.get(old_job_id)
                        if (
                            old_entry is not None
                            and old_entry.status == "QUEUED"
                            and old_entry.combo_hash != combo_hash
                        ):
                            old_entry.cancelled_superseded = True
                            old_entry.status = "CANCELLED_SUPERSEDED"
                            if self._inflight_by_combo_hash.get(old_entry.combo_hash) is old_entry:
                                self._inflight_by_combo_hash.pop(old_entry.combo_hash, None)
                            superseded_old = old_entry
                    self._queued_p2_by_user[norm_user_id] = job_id

                self._inflight_by_combo_hash[combo_hash] = entry
                self._inflight_by_job_id[job_id] = entry

            if superseded_old is not None:
                await self._finalize_superseded_job(superseded_old, correlation_id=correlation_id)

            bg_task = asyncio.create_task(
                self._run_combo_job(entry, correlation_id=correlation_id),
                name=f"model-combo-{job_id[:8]}",
            )
            entry.task = bg_task
            self._bg_tasks.add(bg_task)
            bg_task.add_done_callback(self._bg_tasks.discard)

            # Yield once so the background task registers in the GPU priority heap immediately
            await asyncio.sleep(0)

            dto = self._serialize_job_row(
                job_row,
                accessory_overlay=accessory_overlay,
            )
            # Re-read live status if it already started rendering during the yield
            if entry.status != "QUEUED":
                fresh = await self.get_render_job(job_id, accessory_overlay=accessory_overlay)
                if fresh is not None:
                    dto = fresh
            return dto, 202

    async def _try_coalesce_inflight(
        self,
        *,
        combo_hash: str,
        priority_class: str,
        requested_by_user_id: str | None,
        batch_id: str | None = None,
    ) -> dict[str, Any] | None:
        superseded_old: _InflightComboJob | None = None
        promoted_job_id: str | None = None
        target_job_id: str | None = None
        target_overlay: dict[str, Any] | None = None

        async with self._state_lock:
            entry = self._inflight_by_combo_hash.get(combo_hash)
            if (
                entry is None
                or entry.cancelled_superseded
                or entry.status not in ("QUEUED", "RENDERING")
            ):
                return None

            target_job_id = entry.job_id
            target_overlay = entry.accessory_overlay
            if batch_id and batch_id not in entry.batch_ids:
                entry.batch_ids.append(batch_id)
            if requested_by_user_id and requested_by_user_id not in entry.subscriber_user_ids:
                entry.subscriber_user_ids.append(requested_by_user_id)

            # Upgrade queued P3 pre-bake job to P2 if a live shopper requests the same combo!
            if (
                entry.status == "QUEUED"
                and entry.priority_class == "P3_ADMIN_PREBAKE_BATCH"
                and priority_class == "P2_MODEL_COMBO_ONDEMAND"
            ):
                entry.priority_class = "P2_MODEL_COMBO_ONDEMAND"
                promoted_job_id = entry.job_id

            # If this P2 user had a DIFFERENT older QUEUED job, supersede it
            if priority_class == "P2_MODEL_COMBO_ONDEMAND" and requested_by_user_id:
                old_job_id = self._queued_p2_by_user.get(requested_by_user_id)
                if old_job_id and old_job_id != entry.job_id:
                    old_entry = self._inflight_by_job_id.get(old_job_id)
                    if old_entry is not None and old_entry.status == "QUEUED":
                        old_entry.cancelled_superseded = True
                        old_entry.status = "CANCELLED_SUPERSEDED"
                        if self._inflight_by_combo_hash.get(old_entry.combo_hash) is old_entry:
                            self._inflight_by_combo_hash.pop(old_entry.combo_hash, None)
                        superseded_old = old_entry
                if entry.status == "QUEUED":
                    self._queued_p2_by_user[requested_by_user_id] = entry.job_id

        if promoted_job_id:
            await self._arbiter.promote(promoted_job_id, "P2_MODEL_COMBO_ONDEMAND")
            async with self.db.session() as db_sess:
                row = await db_sess.get(ModelComboRenderJob, promoted_job_id)
                if row is not None and row.status == "QUEUED":
                    row.priority_class = "P2_MODEL_COMBO_ONDEMAND"
                    await db_sess.commit()

        if superseded_old is not None:
            await self._finalize_superseded_job(superseded_old)

        if target_job_id is None:
            return None
        return await self.get_render_job(target_job_id, accessory_overlay=target_overlay)

    async def _finalize_superseded_job(
        self,
        old_entry: _InflightComboJob,
        *,
        correlation_id: str = "",
    ) -> None:
        await self._arbiter.cancel(old_entry.job_id)
        dto: dict[str, Any] | None = None
        async with self.db.session() as db_sess:
            row = await db_sess.get(ModelComboRenderJob, old_entry.job_id)
            if row is not None and row.status == "QUEUED":
                row.status = "CANCELLED_SUPERSEDED"
                row.completed_at = utcnow()
                await db_sess.commit()
                dto = self._serialize_job_row(row, accessory_overlay=old_entry.accessory_overlay)
        if dto is not None:
            await self._emit_bff_combo_updated(
                job_dto=dto,
                batch_id=old_entry.batch_id,
                subscriber_user_ids=old_entry.subscriber_user_ids,
                correlation_id=correlation_id,
            )

    async def _run_combo_job(
        self,
        entry: _InflightComboJob,
        *,
        correlation_id: str = "",
    ) -> None:
        started_mono = time.perf_counter()
        try:
            if entry.cancelled_superseded:
                return

            async with self._arbiter.acquire(entry.priority_class, job_id=entry.job_id):
                # Re-check supersede flag immediately upon entering GPU slot
                async with self._state_lock:
                    if entry.cancelled_superseded:
                        return
                    entry.status = "RENDERING"
                    if (
                        entry.requested_by_user_id
                        and self._queued_p2_by_user.get(entry.requested_by_user_id) == entry.job_id
                    ):
                        self._queued_p2_by_user.pop(entry.requested_by_user_id, None)

                # Fast Cache Short-Circuit #2 (right before invoking GPU worker)
                if not entry.force_rerender:
                    just_cached = await self._lookup_cached_combo(
                        entry.combo_hash,
                        correlation_id=correlation_id,
                    )
                    if just_cached is not None and just_cached.get("frontImageUrl"):
                        now = utcnow()
                        async with self.db.session() as db_sess:
                            row = await db_sess.get(ModelComboRenderJob, entry.job_id)
                            if row is not None:
                                row.status = "CACHE_HIT"
                                row.result_image_url = str(just_cached["frontImageUrl"])
                                row.combo_record_jsonb = just_cached
                                row.render_duration_ms = 0
                                row.started_at = row.started_at or now
                                row.completed_at = now
                                await db_sess.commit()
                                dto = self._serialize_job_row(
                                    row,
                                    accessory_overlay=entry.accessory_overlay,
                                )
                            else:
                                dto = None
                        entry.status = "CACHE_HIT"
                        for bid in list(entry.batch_ids):
                            await self._update_batch_progress(bid, outcome="CACHE_HIT")
                        if dto is not None:
                            await self._emit_bff_combo_updated(
                                job_dto=dto,
                                batch_id=entry.batch_id,
                                subscriber_user_ids=entry.subscriber_user_ids,
                                correlation_id=correlation_id,
                            )
                        return

                # Transition DB row to RENDERING
                render_started_at = utcnow()
                async with self.db.session() as db_sess:
                    row = await db_sess.get(ModelComboRenderJob, entry.job_id)
                    if row is not None:
                        row.status = "RENDERING"
                        row.started_at = render_started_at
                        await db_sess.commit()
                        rendering_dto = self._serialize_job_row(
                            row,
                            accessory_overlay=entry.accessory_overlay,
                        )
                    else:
                        rendering_dto = None

                for bid in list(entry.batch_ids):
                    await self._mark_batch_running(bid)

                if rendering_dto is not None:
                    await self._emit_bff_combo_updated(
                        job_dto=rendering_dto,
                        batch_id=entry.batch_id,
                        subscriber_user_ids=entry.subscriber_user_ids,
                        correlation_id=correlation_id,
                    )

                # Execute sequential CatVTON synthesis on Base Model Anchor
                final_webp_bytes = await self._synthesize_on_base_model_anchor(
                    entry,
                    correlation_id=correlation_id,
                )

                # Upload rendered image via media-pipeline (:4003) -> bucket `atelier-assets` (0% PII)
                model_code = str(entry.studio_model.get("code") or entry.studio_model_id).strip()
                media_meta = await self._upload_rendered_combo_to_media(
                    studio_model_code=model_code,
                    combo_hash=entry.combo_hash,
                    webp_bytes=final_webp_bytes,
                    correlation_id=correlation_id,
                )
                result_image_url = str(media_meta["url"])

                # Write-Through Shared Cache -> catalog-lookbook (:4002)
                render_source: Literal["USER_ONDEMAND_CACHE", "ADMIN_PREBAKE"] = (
                    "USER_ONDEMAND_CACHE"
                    if entry.priority_class == "P2_MODEL_COMBO_ONDEMAND"
                    else "ADMIN_PREBAKE"
                )
                combo_record = await self._upsert_rendered_combo_in_catalog(
                    combo_hash=entry.combo_hash,
                    studio_model_id=entry.studio_model_id,
                    slots_dict=entry.slots_dict,
                    front_image_url=result_image_url,
                    render_source=render_source,
                    correlation_id=correlation_id,
                )

                # Zero-PII Demand Signal (MODEL_COMBO_RENDERED, source_channel='MODEL_STYLING', 10m dedupe)
                await self._record_zero_pii_demand_signals(
                    job_id=entry.job_id,
                    priority_class=entry.priority_class,
                    requested_by_user_id=entry.requested_by_user_id,
                    main_garments=entry.main_garments,
                    studio_model_id=entry.studio_model_id,
                    combo_hash=entry.combo_hash,
                )

                elapsed_ms = max(1, int(round((time.perf_counter() - started_mono) * 1000)))
                completed_at = utcnow()
                async with self.db.session() as db_sess:
                    row = await db_sess.get(ModelComboRenderJob, entry.job_id)
                    if row is not None:
                        row.status = "SUCCEEDED"
                        row.result_image_url = result_image_url
                        row.combo_record_jsonb = combo_record
                        row.render_duration_ms = elapsed_ms
                        row.completed_at = completed_at
                        await db_sess.commit()
                        done_dto = self._serialize_job_row(
                            row,
                            accessory_overlay=entry.accessory_overlay,
                        )
                    else:
                        done_dto = None

                entry.status = "SUCCEEDED"
                for bid in list(entry.batch_ids):
                    await self._update_batch_progress(bid, outcome="SUCCEEDED")

                if done_dto is not None:
                    await self._emit_bff_combo_updated(
                        job_dto=done_dto,
                        batch_id=entry.batch_id,
                        subscriber_user_ids=entry.subscriber_user_ids,
                        correlation_id=correlation_id,
                    )

        except (_GpuSlotSupersededError, asyncio.CancelledError):
            # Already marked CANCELLED_SUPERSEDED or shutting down
            return
        except Exception as exc:
            err_code = str(getattr(exc, "code", "") or "MODEL_COMBO_RENDER_FAILED")[:64]
            err_msg = str(getattr(exc, "message", "") or str(exc) or "Kết xuất tổ hợp thất bại.")
            elapsed_ms = max(1, int(round((time.perf_counter() - started_mono) * 1000)))
            logger.warning(
                "Model combo render failed job=%s combo=%s code=%s: %s",
                entry.job_id,
                entry.combo_hash[:12],
                err_code,
                err_msg,
            )
            entry.status = "FAILED"
            fail_dto: dict[str, Any] | None = None
            try:
                async with self.db.session() as db_sess:
                    row = await db_sess.get(ModelComboRenderJob, entry.job_id)
                    if row is not None:
                        row.status = "FAILED"
                        row.error_code = err_code
                        row.error_message = err_msg
                        row.render_duration_ms = elapsed_ms
                        row.completed_at = utcnow()
                        await db_sess.commit()
                        fail_dto = self._serialize_job_row(
                            row,
                            accessory_overlay=entry.accessory_overlay,
                        )
            except Exception as db_exc:
                logger.warning("Failed persisting FAILED status for job=%s: %s", entry.job_id, db_exc)

            for bid in list(entry.batch_ids):
                await self._update_batch_progress(bid, outcome="FAILED")
            if fail_dto is not None:
                await self._emit_bff_combo_updated(
                    job_dto=fail_dto,
                    batch_id=entry.batch_id,
                    subscriber_user_ids=entry.subscriber_user_ids,
                    correlation_id=correlation_id,
                )
        finally:
            async with self._state_lock:
                if self._inflight_by_combo_hash.get(entry.combo_hash) is entry:
                    self._inflight_by_combo_hash.pop(entry.combo_hash, None)
                if self._inflight_by_job_id.get(entry.job_id) is entry:
                    self._inflight_by_job_id.pop(entry.job_id, None)
                if (
                    entry.requested_by_user_id
                    and self._queued_p2_by_user.get(entry.requested_by_user_id) == entry.job_id
                ):
                    self._queued_p2_by_user.pop(entry.requested_by_user_id, None)

    async def _resolve_incremental_parent_combo(
        self,
        entry: _InflightComboJob,
        by_slot: dict[str, GpuRenderSlotMeta],
        *,
        correlation_id: str = "",
    ) -> tuple[bytes, list[GpuRenderSlotMeta]] | None:
        """
        Single-Slot Incremental Reuse: look up verified cached sub-combos in order of maximum
        GPU step savings, rejecting static `/studio-looks/preset-` photos and legacy black-box caches.
        """
        op = by_slot.get("ONE_PIECE")
        top = by_slot.get("TOP")
        bot = by_slot.get("BOTTOM")
        ow = by_slot.get("OUTERWEAR")

        candidates: list[tuple[dict[str, str | None], list[GpuRenderSlotMeta]]] = []
        if op is not None and ow is not None:
            candidates.append(
                (
                    {"one_piece_product_id": op.product_id},
                    [ow],
                )
            )
        elif top is not None and bot is not None and ow is not None:
            candidates.extend(
                (
                    (
                        {"top_product_id": top.product_id, "bottom_product_id": bot.product_id},
                        [ow],
                    ),
                    (
                        {"bottom_product_id": bot.product_id},
                        [top, ow],
                    ),
                    (
                        {"top_product_id": top.product_id},
                        [bot, ow],
                    ),
                )
            )
        elif top is not None and bot is not None:
            candidates.extend(
                (
                    ({"bottom_product_id": bot.product_id}, [top]),
                    ({"top_product_id": top.product_id}, [bot]),
                )
            )
        elif top is not None and ow is not None:
            candidates.append(({"top_product_id": top.product_id}, [ow]))
        elif bot is not None and ow is not None:
            candidates.append(({"bottom_product_id": bot.product_id}, [ow]))

        for slot_kwargs, remaining_steps in candidates:
            parent_hash = compute_model_combo_hash(
                studio_model_id=entry.studio_model_id,
                **slot_kwargs,
            )
            cached = await self._lookup_cached_combo(parent_hash, correlation_id=correlation_id)
            if not isinstance(cached, dict) or cached.get("isVerified") is False:
                continue
            parent_front_url = str(cached.get("frontImageUrl") or "").strip()
            if not parent_front_url or "/studio-looks/preset-" in parent_front_url.lower():
                continue
            try:
                parent_bytes = await self._load_public_asset_bytes(parent_front_url)
                if not parent_bytes or _is_corrupt_opaque_black_corner_image(parent_bytes):
                    continue
                return parent_bytes, remaining_steps
            except Exception as exc:
                logger.debug(
                    "Incremental parent combo %s skipped (%s); falling back",
                    parent_hash[:12],
                    exc.__class__.__name__,
                )
                continue
        return None

    async def _synthesize_on_base_model_anchor(
        self,
        entry: _InflightComboJob,
        *,
        correlation_id: str = "",
    ) -> bytes:
        """
        Execute CatVTON synthesis anchored strictly to `studioModel.baseFrontImageUrl`
        (with Single-Slot Incremental Reuse when `not entry.force_rerender`), compositing any
        RGBA input onto neutral studio `RGB(246, 244, 240)` before Diffusion and extracting
        clean `WebP RGBA` afterward. NEVER executes `ACCESSORY` on GPU.
        """
        base_front_url = str(entry.studio_model.get("baseFrontImageUrl") or "").strip()
        base_front_bytes = await self._load_public_asset_bytes(base_front_url)
        current_person_bytes = base_front_bytes

        by_slot: dict[str, GpuRenderSlotMeta] = {
            g.slot: g for g in entry.main_garments if g.slot != "ACCESSORY"
        }
        ordered_steps: list[GpuRenderSlotMeta] = []
        if "ONE_PIECE" in by_slot:
            ordered_steps.append(by_slot["ONE_PIECE"])
            if "OUTERWEAR" in by_slot:
                ordered_steps.append(by_slot["OUTERWEAR"])
        else:
            for slot_name in ("TOP", "BOTTOM", "OUTERWEAR"):
                if slot_name in by_slot:
                    ordered_steps.append(by_slot[slot_name])

        if not ordered_steps:
            raise ModelComboValidationError(
                code="EMPTY_MAIN_GARMENTS",
                message="Không có trang phục chính hợp lệ để kết xuất trên GPU.",
                status_code=422,
            )

        reused_parent = False
        if not entry.force_rerender and len(ordered_steps) >= 2:
            parent_hit = await self._resolve_incremental_parent_combo(
                entry,
                by_slot,
                correlation_id=correlation_id,
            )
            if parent_hit is not None:
                current_person_bytes, ordered_steps = parent_hit
                reused_parent = True

        pose_keypoints = entry.studio_model.get("poseKeypoints")
        segformer_mask_url = entry.studio_model.get("segformerMaskUrl")
        total_steps = len(ordered_steps)
        resolved_steps = resolve_quality_mode_steps(entry.quality_mode)

        for idx, garment in enumerate(ordered_steps, start=1):
            garment_url = (garment.flat_lay_image_url or garment.image_url or "").strip()
            garment_bytes = await self._load_public_asset_bytes(garment_url)
            cloth_type = _SLOT_TO_CLOTH_TYPE.get(garment.slot, "upper")
            prepared_person_bytes = await asyncio.to_thread(
                _composite_rgba_onto_studio_neutral,
                current_person_bytes,
            )
            step_vision_hints: dict[str, Any] | None = None
            is_short_bottom = False
            high_bare_leg_bytes: bytes | None = None
            if garment.slot in ("TOP", "OUTERWEAR"):
                folded_top = _normalize_vietnamese_text(
                    f"{garment.title or ''} {garment.garment_category or ''} {garment_url}"
                )
                if any(k in folded_top for k in ("tay ngan", "short sleeve", "polo")):
                    step_vision_hints = {"sleeveStyleHint": "short_sleeve"}
                elif any(k in folded_top for k in ("ba lo", "sat nach", "sleeveless", "tank")):
                    step_vision_hints = {"sleeveStyleHint": "sleeveless"}
                elif any(k in folded_top for k in ("tay dai", "long sleeve", "oxford", "blazer", "khoac")):
                    step_vision_hints = {"sleeveStyleHint": "long_sleeve"}
                if garment.slot == "OUTERWEAR" and (idx > 1 or reused_parent):
                    prepared_person_bytes = await asyncio.to_thread(
                        _trim_untucked_inner_shirt_tails_for_outerwear,
                        prepared_person_bytes,
                        base_front_bytes,
                    )
            elif garment.slot == "BOTTOM":
                is_short_bottom = await asyncio.to_thread(
                    _is_short_bottom_garment,
                    garment,
                    garment_bytes,
                )
                if is_short_bottom:
                    raw_pre_shorts = prepared_person_bytes
                    prepared_person_bytes = await asyncio.to_thread(
                        _prepare_person_bare_legs_for_shorts,
                        raw_pre_shorts,
                        base_front_bytes,
                        start_frac=0.36,
                    )
                    high_bare_leg_bytes = await asyncio.to_thread(
                        _prepare_person_bare_legs_for_shorts,
                        raw_pre_shorts,
                        base_front_bytes,
                        start_frac=0.22,
                    )
                    step_vision_hints = {
                        "isShortBottom": True,
                        "sleeveStyleHint": "short_sleeve",
                    }
                else:
                    step_vision_hints = {
                        "isShortBottom": False,
                        "sleeveStyleHint": "long_sleeve",
                    }

            gen_req = TryOnGenerationRequest(
                person_bytes=prepared_person_bytes,
                garment_bytes=garment_bytes,
                garment_image_url=garment_url,
                cloth_type=cloth_type,
                garment_name=garment.title or garment.product_id,
                garment_category=garment.garment_category or garment.slot,
                lighting_preset="atelier",
                pose_landmarks=pose_keypoints if isinstance(pose_keypoints, (dict, list)) else None,
                vision_hints=step_vision_hints,
                segformer_mask_url=(
                    str(segformer_mask_url).strip()
                    if isinstance(segformer_mask_url, str) and segformer_mask_url.strip()
                    else None
                ),
                garment_slot=garment.slot,
                preserve_inner_top=(garment.slot == "OUTERWEAR" and (idx > 1 or reused_parent)),
                step_order=idx,
                total_steps=total_steps,
                correlation_id=correlation_id,
                job_id=f"{entry.job_id}_step{idx}",
                quality_mode=entry.quality_mode,
                steps=(max(18, resolved_steps or 18) if garment.slot == "BOTTOM" else resolved_steps),
            )
            gen_res = await self.provider.synthesize(gen_req)
            if is_short_bottom:
                current_person_bytes = await asyncio.to_thread(
                    _harmonize_shorts_bare_knees,
                    gen_res.result_bytes,
                    high_bare_leg_bytes or prepared_person_bytes,
                )
            elif garment.slot == "OUTERWEAR":
                current_person_bytes = await asyncio.to_thread(
                    _restore_outerwear_exposed_wrists,
                    gen_res.result_bytes,
                    base_front_bytes,
                )
            else:
                current_person_bytes = gen_res.result_bytes

        return await asyncio.to_thread(
            _extract_clean_studio_person_rgba_webp,
            current_person_bytes,
            base_front_bytes,
        )

    async def get_render_job(
        self,
        job_id: str,
        *,
        accessory_overlay: dict[str, Any] | None = None,
    ) -> dict[str, Any] | None:
        cleaned_id = (job_id or "").strip()
        if not cleaned_id:
            return None
        async with self.db.session() as db_sess:
            row = await db_sess.get(ModelComboRenderJob, cleaned_id)
            if row is None:
                return None
            overlay = accessory_overlay
            if overlay is None:
                inflight = self._inflight_by_job_id.get(cleaned_id)
                if inflight is not None:
                    overlay = inflight.accessory_overlay
            return self._serialize_job_row(row, accessory_overlay=overlay)

    # -------------------------------------------------------------------------
    # Admin Pre-bake Matrix (P3_ADMIN_PREBAKE_BATCH)
    # -------------------------------------------------------------------------

    @staticmethod
    def _build_prebake_candidate_combos(
        *,
        base_slots: dict[str, Any] | None,
        candidate_top_ids: Sequence[str] | None,
        candidate_bottom_ids: Sequence[str] | None,
        candidate_one_piece_ids: Sequence[str] | None,
        candidate_outerwear_ids: Sequence[str] | None,
        max_combos: int,
    ) -> list[dict[str, str | None]]:
        def _dedupe(seq: Sequence[str] | None) -> list[str]:
            seen: set[str] = set()
            out: list[str] = []
            for item in seq or ():
                val = str(item or "").strip()
                if val and val not in seen:
                    seen.add(val)
                    out.append(val)
            return out

        base = base_slots or {}
        base_top = str(base.get("topProductId") or "").strip() or None
        base_bottom = str(base.get("bottomProductId") or "").strip() or None
        base_one_piece = str(base.get("onePieceProductId") or "").strip() or None
        base_outerwear = str(base.get("outerwearProductId") or "").strip() or None

        cand_tops = _dedupe(candidate_top_ids)
        cand_bottoms = _dedupe(candidate_bottom_ids)
        cand_one_pieces = _dedupe(candidate_one_piece_ids)
        cand_outerwears = _dedupe(candidate_outerwear_ids)

        combos: list[dict[str, str | None]] = []

        # 1. One-piece candidates
        for op in cand_one_pieces:
            combos.append(
                {
                    "topProductId": None,
                    "bottomProductId": None,
                    "onePieceProductId": op,
                    "outerwearProductId": base_outerwear if not cand_outerwears else None,
                }
            )
            for ow in cand_outerwears:
                combos.append(
                    {
                        "topProductId": None,
                        "bottomProductId": None,
                        "onePieceProductId": op,
                        "outerwearProductId": ow,
                    }
                )

        # 2. Separates (TOP x BOTTOM) matrix
        effective_tops = cand_tops or ([base_top] if base_top else [])
        effective_bottoms = cand_bottoms or ([base_bottom] if base_bottom else [])

        if effective_tops and effective_bottoms and (cand_tops or cand_bottoms or cand_outerwears or (not cand_one_pieces)):
            for t in effective_tops:
                for b in effective_bottoms:
                    combos.append(
                        {
                            "topProductId": t,
                            "bottomProductId": b,
                            "onePieceProductId": None,
                            "outerwearProductId": base_outerwear if not cand_outerwears else None,
                        }
                    )
                    for ow in cand_outerwears:
                        combos.append(
                            {
                                "topProductId": t,
                                "bottomProductId": b,
                                "onePieceProductId": None,
                                "outerwearProductId": ow,
                            }
                        )
        elif cand_tops:
            for t in cand_tops:
                combos.append(
                    {
                        "topProductId": t,
                        "bottomProductId": None,
                        "onePieceProductId": None,
                        "outerwearProductId": base_outerwear if not cand_outerwears else None,
                    }
                )
                for ow in cand_outerwears:
                    combos.append(
                        {
                            "topProductId": t,
                            "bottomProductId": None,
                            "onePieceProductId": None,
                            "outerwearProductId": ow,
                        }
                    )
        elif cand_bottoms:
            for b in cand_bottoms:
                combos.append(
                    {
                        "topProductId": None,
                        "bottomProductId": b,
                        "onePieceProductId": None,
                        "outerwearProductId": base_outerwear if not cand_outerwears else None,
                    }
                )
                for ow in cand_outerwears:
                    combos.append(
                        {
                            "topProductId": None,
                            "bottomProductId": b,
                            "onePieceProductId": None,
                            "outerwearProductId": ow,
                        }
                    )
        elif cand_outerwears:
            for ow in cand_outerwears:
                combos.append(
                    {
                        "topProductId": None if base_one_piece else base_top,
                        "bottomProductId": None if base_one_piece else base_bottom,
                        "onePieceProductId": base_one_piece,
                        "outerwearProductId": ow,
                    }
                )

        # 3. Fallback to baseSlots alone if no candidate lists were given
        if not combos and any((base_top, base_bottom, base_one_piece, base_outerwear)):
            combos.append(
                {
                    "topProductId": None if base_one_piece else base_top,
                    "bottomProductId": None if base_one_piece else base_bottom,
                    "onePieceProductId": base_one_piece,
                    "outerwearProductId": base_outerwear,
                }
            )

        cap = max(1, min(ADMIN_PREBAKE_MAX_COMBOS_LIMIT, int(max_combos)))
        return combos[:cap]

    async def create_prebake_batch(
        self,
        *,
        studio_model_id: str,
        preset_id: str | None = None,
        base_slots: dict[str, Any] | None = None,
        candidate_top_ids: Sequence[str] | None = None,
        candidate_bottom_ids: Sequence[str] | None = None,
        candidate_one_piece_ids: Sequence[str] | None = None,
        candidate_outerwear_ids: Sequence[str] | None = None,
        max_combos: int = ADMIN_PREBAKE_MAX_COMBOS_LIMIT,
        quality_mode: str = "hd",
        created_by: str | None = None,
        correlation_id: str = "",
    ) -> dict[str, Any]:
        norm_model_id = (studio_model_id or "").strip()
        if not norm_model_id:
            raise ModelComboValidationError(
                code="VALIDATION_ERROR",
                message="studioModelId là bắt buộc cho lô pre-bake.",
                status_code=422,
            )
        norm_quality = normalize_quality_mode(quality_mode) or "hd"
        raw_combos = self._build_prebake_candidate_combos(
            base_slots=base_slots,
            candidate_top_ids=candidate_top_ids,
            candidate_bottom_ids=candidate_bottom_ids,
            candidate_one_piece_ids=candidate_one_piece_ids,
            candidate_outerwear_ids=candidate_outerwear_ids,
            max_combos=max_combos,
        )
        if not raw_combos:
            raise ModelComboValidationError(
                code="EMPTY_MAIN_GARMENTS",
                message="Không có tổ hợp hợp lệ nào được sinh từ ma trận pre-bake.",
                status_code=422,
            )

        # Deduplicate by canonical combo_hash
        seen_hashes: set[str] = set()
        unique_combos: list[tuple[str, dict[str, str | None]]] = []
        for combo in raw_combos:
            ch = compute_model_combo_hash(
                studio_model_id=norm_model_id,
                top_product_id=combo.get("topProductId"),
                bottom_product_id=combo.get("bottomProductId"),
                one_piece_product_id=combo.get("onePieceProductId"),
                outerwear_product_id=combo.get("outerwearProductId"),
            )
            if ch not in seen_hashes:
                seen_hashes.add(ch)
                unique_combos.append((ch, combo))

        batch_id = str(uuid4())
        valid_to_queue: list[tuple[dict[str, str | None], dict[str, Any]]] = []
        cached_skipped = 0
        valid_total = 0

        for combo_hash, combo in unique_combos:
            ctx = await self._fetch_render_context(
                studio_model_id=norm_model_id,
                top_product_id=combo.get("topProductId"),
                bottom_product_id=combo.get("bottomProductId"),
                one_piece_product_id=combo.get("onePieceProductId"),
                outerwear_product_id=combo.get("outerwearProductId"),
                correlation_id=correlation_id,
            )
            studio_model = ctx.get("studioModel")
            if not isinstance(studio_model, dict):
                continue
            garments = ctx.get("garments") if isinstance(ctx.get("garments"), list) else []
            validation = validate_model_combo_for_gpu_render(
                studio_model_gender=str(studio_model.get("gender") or ""),
                slots_with_meta=garments,
            )
            if not validation.valid:
                # Filter out invalid gender/slot combos from pre-bake matrix cleanly
                continue

            valid_total += 1
            existing_combo = (
                ctx.get("existingCombo")
                if isinstance(ctx.get("existingCombo"), dict)
                else None
            )
            if existing_combo is None and "existingCombo" not in ctx:
                existing_combo = await self._lookup_cached_combo(
                    combo_hash,
                    correlation_id=correlation_id,
                )
            if existing_combo is not None and existing_combo.get("frontImageUrl"):
                cached_skipped += 1
                continue

            valid_to_queue.append((combo, ctx))

        now = utcnow()
        initial_status: AdminPrebakeBatchStatus = (
            "COMPLETED" if len(valid_to_queue) == 0 else "QUEUED"
        )
        batch_row = AdminPrebakeBatch(
            id=batch_id,
            preset_id=(preset_id or "").strip() or None,
            studio_model_id=norm_model_id,
            total_combos=valid_total,
            completed_combos=0,
            cached_skipped_combos=cached_skipped,
            failed_combos=0,
            status=initial_status,
            job_ids_jsonb=[],
            created_by=(created_by or "").strip() or None,
            created_at=now,
            updated_at=now,
        )
        async with self.db.session() as db_sess:
            db_sess.add(batch_row)
            await db_sess.commit()

        enqueued_job_ids: list[str] = []
        for combo, ctx in valid_to_queue:
            job_dto, status_code = await self.request_combo_render(
                studio_model_id=norm_model_id,
                top_product_id=combo.get("topProductId"),
                bottom_product_id=combo.get("bottomProductId"),
                one_piece_product_id=combo.get("onePieceProductId"),
                outerwear_product_id=combo.get("outerwearProductId"),
                quality_mode=norm_quality,
                force_rerender=False,
                priority_class="P3_ADMIN_PREBAKE_BATCH",
                requested_by_user_id=None,
                batch_id=batch_id,
                correlation_id=correlation_id,
                preloaded_context=ctx,
            )
            if status_code == 200 or job_dto.get("status") == "CACHE_HIT":
                await self._update_batch_progress(batch_id, outcome="CACHE_HIT")
            else:
                enqueued_job_ids.append(str(job_dto["jobId"]))

        async with self.db.session() as db_sess:
            refreshed = await db_sess.get(AdminPrebakeBatch, batch_id)
            if refreshed is not None:
                refreshed.job_ids_jsonb = enqueued_job_ids
                refreshed.updated_at = utcnow()
                await db_sess.commit()
                return self._serialize_batch_row(refreshed)

        return self._serialize_batch_row(batch_row)

    async def _mark_batch_running(self, batch_id: str) -> None:
        async with self.db.session() as db_sess:
            batch = await db_sess.get(AdminPrebakeBatch, batch_id)
            if batch is not None and batch.status == "QUEUED":
                batch.status = "RUNNING"
                batch.updated_at = utcnow()
                await db_sess.commit()

    async def _update_batch_progress(
        self,
        batch_id: str,
        *,
        outcome: Literal["SUCCEEDED", "CACHE_HIT", "FAILED"],
    ) -> None:
        async with self.db.session() as db_sess:
            batch = await db_sess.get(AdminPrebakeBatch, batch_id)
            if batch is None:
                return
            if outcome == "SUCCEEDED":
                batch.completed_combos = int(batch.completed_combos) + 1
            elif outcome == "CACHE_HIT":
                batch.cached_skipped_combos = int(batch.cached_skipped_combos) + 1
            elif outcome == "FAILED":
                batch.failed_combos = int(batch.failed_combos) + 1

            finished = (
                int(batch.completed_combos)
                + int(batch.cached_skipped_combos)
                + int(batch.failed_combos)
            )
            if finished >= int(batch.total_combos):
                if int(batch.failed_combos) == 0:
                    batch.status = "COMPLETED"
                elif int(batch.completed_combos) + int(batch.cached_skipped_combos) > 0:
                    batch.status = "PARTIAL_FAILED"
                else:
                    batch.status = "FAILED"
            else:
                batch.status = "RUNNING"

            batch.updated_at = utcnow()
            await db_sess.commit()

    async def get_prebake_batch(self, batch_id: str) -> dict[str, Any] | None:
        cleaned = (batch_id or "").strip()
        if not cleaned:
            return None
        async with self.db.session() as db_sess:
            row = await db_sess.get(AdminPrebakeBatch, cleaned)
            if row is None:
                return None
            return self._serialize_batch_row(row)
