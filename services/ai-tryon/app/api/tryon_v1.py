from __future__ import annotations

import asyncio
import base64
from contextlib import asynccontextmanager
import hashlib
import hmac
import io
import ipaddress
import json
import logging
import os
import re
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Literal
from urllib.parse import quote, unquote, urlparse
from uuid import uuid4

import cv2
import httpx
import numpy as np
from fastapi import APIRouter, Depends, Query, Request, Response, status
from fastapi.responses import JSONResponse
from PIL import Image, ImageOps
from pydantic import AliasChoices, BaseModel, ConfigDict, Field
from sqlalchemy import desc, func, select

from app.cache_quota.quota import (
    TryOnCacheQuota,
    compute_session_cache_hash,
    compute_v2_cache_key,
    normalize_garment_slot,
    sort_garments_physically,
)
from app.config import REPO_ROOT, Settings, get_settings
from app.db.database import TryOnDatabase
from app.db.models import (
    SavedTryOnLook,
    TempUserImage,
    TryOnDemandEvent,
    TryOnJob,
    TryOnResult,
    TryOnSession,
    utcnow,
)
from app.preprocessing.multilayer_parser import (
    OfflineMultilayerGarmentParser,
    resolve_local_storefront_asset_bytes,
)
from app.preprocessing.normalizer import (
    normalize_user_portrait_3x4,
    validate_magic_bytes,
)
from app.providers.base import (
    CACHE_HIT_BADGE,
    PoseTooCloseError,
    VTONProvider,
    get_provider_display_badge,
    resolve_quality_mode_steps,
)
from app.providers.local_gpu_provider import (
    _serialize_pose_landmarks,
    _serialize_vision_hints,
)
from app.providers.remote_video_worker_client import (
    MAX_MOTION_CLIP_FRAMES,
    RemoteVideoWorkerClient,
    RemoteVideoWorkerError,
    build_remote_video_worker_client_from_settings,
    validate_remote_video_worker_url,
)
from app.security.vton_security_shield import (
    ACTIVE_SECURITY_SHIELDS,
    MagicBytesAndPillowSanitizer,
    OutboundUrlAndSsrfGuard,
    PrivacyConsentAndRoomAuthGuard,
    RoomAuthorizationError,
    SsrfUrlBlockedError,
    VerifiedEndpointAllowlist,
    _is_ip_restricted,
    _normalize_origin,
)
from app.services.cpu_tryon_tools import (
    CpuNoGarmentDetectedError,
    animate_still_in_ram,
    extract_fitted_layer_in_ram,
    scan_garment_in_ram,
    synthesize_live_frame_in_ram,
)
from app.services.depth_and_rig_engine import (
    estimate_depth_and_cloth_masks_in_ram,
    extract_live_garment_rig_in_ram,
)
from app.services.demand_signal import (
    MODEL_STYLING_EVENT_TYPES,
    MODEL_VERSION_V2,
    DemandSignalService,
    compute_tryon_velocity_multiplier,
)
from app.services.lookbook_studio import (
    VIRTUAL_STUDIO_MODELS_BY_CODE,
    LookbookStudioService,
)
from app.services.ollama_vision_inspector import (
    OllamaVisionInspector,
    _compute_local_cv_metrics,
)
from app.storage.minio_client import MinioStorageClient, result_image_url
from app.tasks.auto_purge import TryOnAutoPurgeTask
from app.workers.consumer import TryOnQueuedTask, TryOnWorkerConsumer

MAX_UPLOAD_BYTES = 10 * 1024 * 1024
MAX_GARMENT_SCAN_BYTES = 12 * 1024 * 1024
MAX_MULTIPART_ENVELOPE_OVERHEAD_BYTES = 1024 * 1024
MAX_MOTION_CLIP_TOTAL_FRAME_BYTES = 40 * 1024 * 1024
MAX_MOTION_CLIP_TOTAL_PIXELS = 128_000_000
MAX_MOTION_CLIP_VIDEO_BYTES = 25 * 1024 * 1024
STREAM_READ_CHUNK_BYTES = 65536
DEFAULT_LOCAL_WORKER_ORIGIN = "http://127.0.0.1:4019"

logger = logging.getLogger("atelier.ai_tryon.api")

def verify_internal_service_secret(
    request: Request,
    settings: Settings | None = None,
    *,
    error_status: int = status.HTTP_403_FORBIDDEN,
    require_when_configured: bool = False,
) -> None:
    """
    SEC-COM-07: Constant-time verify `x-internal-secret` / `x-internal-service-secret`
    whenever provided (or unconditionally when `require_when_configured=True` / production).
    """
    cfg = settings or getattr(request.app.state, "settings", None) or get_settings()
    expected = (cfg.internal_service_secret or "").strip()
    provided = (
        request.headers.get("x-internal-secret")
        or request.headers.get("x-internal-service-secret")
        or ""
    ).strip()

    if provided:
        if not expected or not hmac.compare_digest(
            provided.encode("utf-8"),
            expected.encode("utf-8"),
        ):
            raise TryOnApiError(
                status_code=error_status,
                code="INVALID_INTERNAL_SECRET",
                message="Invalid x-internal-secret header.",
            )
        return

    if require_when_configured and expected:
        raise TryOnApiError(
            status_code=error_status,
            code="INTERNAL_SECRET_REQUIRED",
            message="Missing x-internal-secret header.",
        )

    is_production = (
        (cfg.app_env or "").strip().lower() == "production"
        or (os.environ.get("APP_ENV") or "").strip().lower() == "production"
        or (os.environ.get("NODE_ENV") or "").strip().lower() == "production"
    )
    if is_production:
        raise TryOnApiError(
            status_code=error_status,
            code="INTERNAL_SECRET_REQUIRED",
            message="Missing x-internal-secret header in production mode.",
        )


def _verify_v1_internal_secret(request: Request) -> None:
    verify_internal_service_secret(request, error_status=status.HTTP_403_FORBIDDEN)


v1_router = APIRouter(
    prefix="/v1/tryon",
    tags=["ai-tryon-v1"],
    dependencies=[Depends(_verify_v1_internal_secret)],
)
internal_router = APIRouter(prefix="/internal/tryon", tags=["ai-tryon-internal"])
v1_internal_router = APIRouter(prefix="/v1/internal", tags=["ai-tryon-v1-internal"])


class TryOnApiError(Exception):
    """Structured domain error serialized into standard Atelier ApiResponse envelope."""

    def __init__(
        self,
        *,
        status_code: int,
        code: str,
        message: str,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message
        self.details = details


def build_api_response(
    data: Any,
    *,
    request: Request,
    status_code: int = 200,
) -> JSONResponse:
    correlation_id = getattr(request.state, "correlation_id", "")
    return JSONResponse(
        status_code=status_code,
        content={
            "success": True,
            "data": data,
            "error": None,
            "meta": {
                "correlationId": correlation_id,
                "timestamp": utcnow().isoformat(),
                "service": "ai-tryon",
            },
        },
    )


def build_stage2_response(
    payload: dict[str, Any],
    *,
    request: Request,
    status_code: int = 200,
) -> JSONResponse:
    """Return flat Stage 2 JSON fields AND standard `data` envelope for dual compatibility."""
    correlation_id = getattr(request.state, "correlation_id", "")
    return JSONResponse(
        status_code=status_code,
        content={
            "success": True,
            **payload,
            "data": payload,
            "error": None,
            "meta": {
                "correlationId": correlation_id,
                "timestamp": utcnow().isoformat(),
                "service": "ai-tryon",
            },
        },
    )


def build_api_error_response(
    *,
    status_code: int,
    code: str,
    message: str,
    request: Request,
    details: dict[str, Any] | None = None,
) -> JSONResponse:
    correlation_id = getattr(request.state, "correlation_id", "")
    err: dict[str, Any] = {"code": code, "message": message}
    if details:
        err["details"] = details
    return JSONResponse(
        status_code=status_code,
        content={
            "success": False,
            "code": code,
            "errorCode": code,
            "message": message,
            "data": None,
            "error": err,
            "meta": {
                "correlationId": correlation_id,
                "timestamp": utcnow().isoformat(),
                "service": "ai-tryon",
            },
        },
    )


def _assert_content_length_within(request: Request, max_bytes: int, *, limit_mb_label: int | None = None) -> None:
    raw_cl = (request.headers.get("content-length") or "").strip()
    if raw_cl.isdigit() and int(raw_cl) > max_bytes:
        mb = limit_mb_label or max(1, max_bytes // (1024 * 1024))
        raise TryOnApiError(
            status_code=413,
            code="FILE_TOO_LARGE",
            message=f"Kích thước tải lên vượt quá giới hạn tối đa {mb} MB.",
        )


async def _read_upload_file_capped(uploaded_file: Any, *, max_bytes: int | None = None) -> bytes:
    """Read multipart `UploadFile` in bounded 64KB chunks, aborting immediately with 413 if `> max_bytes`."""
    limit = MAX_UPLOAD_BYTES if max_bytes is None else max_bytes
    buf = bytearray()
    while True:
        chunk = await uploaded_file.read(STREAM_READ_CHUNK_BYTES)
        if not chunk:
            break
        if len(buf) + len(chunk) > limit:
            buf.clear()
            raise TryOnApiError(
                status_code=413,
                code="FILE_TOO_LARGE",
                message=f"Kích thước ảnh vượt quá giới hạn tối đa {max(1, limit // (1024 * 1024))} MB.",
            )
        buf.extend(chunk)
    return bytes(buf)


async def _read_request_body_capped(request: Request, *, max_bytes: int | None = None) -> bytes:
    """Stream raw HTTP body in bounded chunks, aborting immediately with 413 before oversized RAM allocation."""
    limit = MAX_UPLOAD_BYTES if max_bytes is None else max_bytes
    _assert_content_length_within(request, limit)
    buf = bytearray()
    async for chunk in request.stream():
        if not chunk:
            continue
        if len(buf) + len(chunk) > limit:
            buf.clear()
            raise TryOnApiError(
                status_code=413,
                code="FILE_TOO_LARGE",
                message=f"Kích thước ảnh vượt quá giới hạn tối đa {max(1, limit // (1024 * 1024))} MB.",
            )
        buf.extend(chunk)
    return bytes(buf)


def _decode_image_data_url(
    raw_value: str,
    *,
    max_bytes: int = MAX_UPLOAD_BYTES,
) -> bytes:
    """Strictly decode base64 image data URL (rejecting oversized or corrupted payloads)."""
    cleaned = (raw_value or "").strip()
    if not cleaned:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="INVALID_IMAGE_MAGIC_BYTES",
            message="Dữ liệu ảnh trống hoặc không hợp lệ.",
        )
    if cleaned.lower().startswith("data:"):
        if "," not in cleaned:
            raise TryOnApiError(
                status_code=status.HTTP_400_BAD_REQUEST,
                code="INVALID_IMAGE_MAGIC_BYTES",
                message="Định dạng data URL ảnh không hợp lệ.",
            )
        cleaned = cleaned.split(",", 1)[1].strip()
    cleaned = re.sub(r"\s+", "", cleaned)
    max_b64_chars = max(14_500_000, int(max_bytes * 1.44))
    if len(cleaned) > max_b64_chars:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="FILE_TOO_LARGE",
            message=f"Kích thước ảnh vượt quá giới hạn tối đa {max_bytes // (1024 * 1024)} MB.",
        )
    pad = (-len(cleaned)) % 4
    if pad:
        cleaned += "=" * pad
    try:
        decoded = base64.b64decode(cleaned, validate=True)
    except Exception as exc:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="INVALID_IMAGE_MAGIC_BYTES",
            message="Không thể giải mã tệp ảnh (Magic Bytes hoặc Base64 không hợp lệ).",
        ) from exc
    if not decoded:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="INVALID_IMAGE_MAGIC_BYTES",
            message="Tệp ảnh rỗng.",
        )
    if len(decoded) > max_bytes:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="FILE_TOO_LARGE",
            message=f"Kích thước ảnh vượt quá giới hạn tối đa {max_bytes // (1024 * 1024)} MB.",
        )
    return decoded


def _normalize_portrait_768x1024_bytes(
    raw_bytes: bytes,
    detected_mime: str | None = None,
    extension: str | None = None,
) -> tuple[bytes, str, str]:
    """
    Shield 3 portrait sanitizer: validate Magic Bytes, strip 100% of EXIF/GPS/ICC metadata
    via Pillow pixel copy, and normalize to crisp 768x1024 clean WebP bytes.
    """
    del detected_mime, extension
    clean_webp = MagicBytesAndPillowSanitizer.sanitize_and_reencode_image(
        raw_bytes,
        max_dim=(1024, 1365),
    )
    fitted_rgba = normalize_user_portrait_3x4(clean_webp, target_size=(768, 1024))
    bg = Image.new("RGB", (768, 1024), (245, 242, 236))
    bg.paste(fitted_rgba, mask=fitted_rgba.split()[3])
    # Pure pixel copy into brand-new Image guarantees 0% EXIF/GPS metadata
    pure = Image.new("RGB", bg.size)
    pure.frombytes(bg.tobytes())
    buf = io.BytesIO()
    pure.save(buf, format="WEBP", quality=90, method=4)
    return buf.getvalue(), "image/webp", "webp"



from app.api.schemas_tryon import (
    SIGNAL_TYPES,
    CreateBookmarkRequestBody,
    CreateSessionRequestBody,
    CreateSignalRequestBody,
    LiveFrameRequestBody,
    LiveGarmentRigItemBody,
    LiveGarmentRigRequestBody,
    LiveVideoTunnelHotReloadBody,
    LookbookGenerateRequestBody,
    MotionClipRequestBody,
    PurgeNowRequestBody,
    SeasonRestyleRequestBody,
    SeasonRestyleSelectionBody,
    StreamHotSwapRequestBody,
    StreamOfferRequestBody,
    StreamTokenRequestBody,
    SynthesizeGarmentBody,
    SynthesizeRequestBody,
    TestExpireSessionBody,
    TryOnFaceBoxModel,
    TryOnMultiLayerScanPayload,
    TryOnPoseLandmarksModel,
    TryOnPosePointModel,
    TryOnVisionInspectPayload,
)
from app.services.capability_probe import (
    DECART_CLIENT_TOKENS_URL,
    DECART_DEFAULT_VTON_MODEL,
    DECART_FREE_SETUP_URL,
    FAL_BILLING_SETUP_URL,
    FAL_DEFAULT_REALTIME_VTON_MODEL,
    FAL_REALTIME_TOKENS_URL,
    _infer_worker_device_backend,
    _resolve_live_video_provider,
    build_tryon_capabilities,
    clear_local_worker_health_cache,
    clear_remote_video_worker_health_cache,
    probe_local_vton_worker_health,
    probe_remote_video_worker_health,
)
from app.services.seasonal_restyle_service import (
    _apply_photometric_slot_recolor,
    _decode_alpha_mask_bytes,
    _decode_bgr_bytes,
    _fetch_catalog_season_metadata,
    _load_season_asset_bytes,
    _render_season_restyle_sync,
    _resolve_lookbook_asset_path,
    _resolve_season_restyle_inputs,
    _resolve_seasons_lookbook_dir,
)

_NON_WEARABLE_VTON_RE = re.compile(
    r"(?:^|[^a-z0-9])(nuoc\s*hoa|perfume|edp|eau\s*de\s*parfum|boxer|quan\s*lot|quan\s*sip|"
    r"tat\s*nam|combo\s*tat|socks?|vi\s*da|rfid|wallet|that\s*lung|belt|balo|backpack|"
    r"tui\s*deo|crossbody|giay\s*sneaker|giay\s*loafer|dep\s*nam|footwear)(?:[^a-z0-9]|$)",
    re.IGNORECASE,
)


def _assert_vton_wearable_garment(garment_category: str | None, garment_name: str | None) -> None:
    cat_upper = (garment_category or "").strip().upper()
    folded_name = (
        (garment_name or "")
        .lower()
        .replace("đ", "d")
        .replace("-", " ")
        .replace("_", " ")
    )
    import unicodedata as _ud

    folded_name = "".join(
        ch for ch in _ud.normalize("NFD", folded_name) if _ud.category(ch) != "Mn"
    )
    if cat_upper in ("NONE", "FOOTWEAR", "ACCESSORY") or _NON_WEARABLE_VTON_RE.search(folded_name):
        raise TryOnApiError(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            code="TRYON_GARMENT_NOT_SUPPORTED",
            message=(
                "Sản phẩm này (giày dép, nước hoa hoặc phụ kiện nam) thuộc nhóm "
                "TryOnGarmentCategory.NONE nên không hỗ trợ thử đồ ảo AI VTON."
            ),
        )



def _compute_expires_in_seconds(expires_at_val: datetime | str | None, default_ttl: int = 900) -> int:
    if expires_at_val is None:
        return default_ttl
    try:
        if isinstance(expires_at_val, str):
            raw = expires_at_val.strip()
            if raw.endswith("Z"):
                raw = raw[:-1] + "+00:00"
            dt = datetime.fromisoformat(raw)
        else:
            dt = expires_at_val
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return max(0, int((dt - utcnow()).total_seconds()))
    except Exception:
        return default_ttl


def extract_caller_context(request: Request) -> tuple[str | None, str | None, str, str | None, str]:
    """Extract (user_id, guest_session_id, client_ip, loyalty_tier, owner_key) from headers."""
    settings: Settings = getattr(request.app.state, "settings", None) or get_settings()
    direct_ip = (request.client.host if request.client and request.client.host else "") or "127.0.0.1"
    if not _has_verified_internal_secret(request, settings):
        return None, None, direct_ip, "STANDARD", f"ip:{direct_ip}"

    headers = request.headers
    raw_user = (headers.get("x-user-id") or "").strip()
    user_id = raw_user or None

    raw_guest = (headers.get("x-guest-session-id") or "").strip()
    guest_session_id = raw_guest or None

    raw_tier = (headers.get("x-loyalty-tier") or "").strip().upper()
    loyalty_tier = raw_tier or None

    raw_ip = (headers.get("x-client-ip") or "").strip()
    if not raw_ip:
        xff = (headers.get("x-forwarded-for") or "").strip()
        if xff:
            raw_ip = xff.split(",")[0].strip()
    client_ip = raw_ip or direct_ip

    if user_id:
        owner_key = f"user:{user_id}"
    elif guest_session_id:
        owner_key = f"guest:{guest_session_id}"
    else:
        owner_key = f"ip:{client_ip}"

    return user_id, guest_session_id, client_ip, loyalty_tier, owner_key


ADMIN_TRYON_ROLES = frozenset({"SUPER_ADMIN", "CATALOG_AI_OPERATOR"})


def _has_verified_internal_secret(request: Request, settings: Settings) -> bool:
    """Verify `X-Internal-Service-Secret` (or legacy `x-internal-secret`) via constant-time compare."""
    expected_secret = (settings.internal_service_secret or "").strip()
    if not expected_secret:
        return False
    expected_bytes = expected_secret.encode("utf-8")
    for header_name in ("x-internal-service-secret", "x-internal-secret"):
        provided_secret = (request.headers.get(header_name) or "").strip()
        if provided_secret and hmac.compare_digest(
            provided_secret.encode("utf-8"),
            expected_bytes,
        ):
            return True
    return False


def is_privileged_tryon_caller(request: Request, settings: Settings) -> bool:
    """
    Allow trusted internal service calls or SUPER_ADMIN / CATALOG_AI_OPERATOR roles ONLY
    after verifying `X-Internal-Service-Secret` (constant-time `hmac.compare_digest`).
    """
    if not _has_verified_internal_secret(request, settings):
        return False

    raw_roles = (request.headers.get("x-actor-roles") or "").strip()
    if raw_roles:
        roles = {r.strip().upper() for r in raw_roles.split(",") if r.strip()}
        return bool(roles & ADMIN_TRYON_ROLES)

    # Pure service-to-service internal call with verified secret and no end-user actor identity
    has_end_user_identity = bool(
        (request.headers.get("x-user-id") or "").strip()
        or (request.headers.get("x-guest-session-id") or "").strip()
    )
    return not has_end_user_identity


def assert_privileged_tryon_admin_route(request: Request, settings: Settings) -> None:
    verify_internal_service_secret(request, settings, error_status=status.HTTP_403_FORBIDDEN)
    is_prod = (settings.app_env or "").strip().lower() == "production"
    if is_prod or _has_verified_internal_secret(request, settings):
        if not is_privileged_tryon_caller(request, settings):
            raise TryOnApiError(
                status_code=status.HTTP_403_FORBIDDEN,
                code="FORBIDDEN",
                message="Chỉ quản trị viên được phép thực thi tác vụ quản trị AI này.",
            )
        return
    raw_roles = (request.headers.get("x-actor-roles") or "").strip()
    if raw_roles:
        roles = {r.strip().upper() for r in raw_roles.split(",") if r.strip()}
        if not (roles & ADMIN_TRYON_ROLES):
            raise TryOnApiError(
                status_code=status.HTTP_403_FORBIDDEN,
                code="FORBIDDEN",
                message="Chỉ quản trị viên được phép thực thi tác vụ quản trị AI này.",
            )
    if (request.headers.get("x-guest-session-id") or "").strip():
        raise TryOnApiError(
            status_code=status.HTTP_403_FORBIDDEN,
            code="FORBIDDEN",
            message="Khách vãng lai không có quyền gọi endpoint quản trị AI.",
        )


def _get_services(
    request: Request,
) -> tuple[
    Settings,
    TryOnDatabase,
    MinioStorageClient,
    TryOnCacheQuota,
    VTONProvider,
    TryOnWorkerConsumer,
    TryOnAutoPurgeTask,
]:
    state = request.app.state
    worker = state.worker_consumer
    scheduler = getattr(state, "vton_priority_scheduler", None)
    if scheduler is not None and getattr(worker, "priority_scheduler", None) is None:
        worker.priority_scheduler = scheduler
    return (
        state.settings,
        state.db,
        state.minio,
        state.cache_quota,
        state.provider,
        worker,
        state.auto_purge,
    )


@asynccontextmanager
async def _acquire_p1_gpu_slot(request: Request, *, job_id: str | None = None) -> Any:
    """Reserve GPU slot under highest priority (`P1_PRIVATE_USER_TRYON`) when scheduler is active."""
    scheduler = getattr(request.app.state, "vton_priority_scheduler", None)
    if scheduler is not None and hasattr(scheduler, "acquire_gpu_slot"):
        async with scheduler.acquire_gpu_slot("P1_PRIVATE_USER_TRYON", job_id=job_id):
            yield
    else:
        yield



# =============================================================================
# 1. Privacy Gate, Dual Quota & Portrait Upload
# =============================================================================


@v1_router.get("/capabilities")
async def get_v1_tryon_capabilities(request: Request) -> JSONResponse:
    """
    Return canonical `TryOnCapabilitiesDTO` for Zero-Trust Generative VTON (ZERO OFFLINE_LOCAL_3D).
    Actively probes `GET {LOCAL_VTON_ENDPOINT}/health` (1.5s timeout, 6s cache) so `hdImageVtonAvailable`,
    `localWorkerOnline`, `weightsReady`, `loraLoaded`, `vramFreeMb`, and `gpuName` are 100% truthful.
    """
    settings, _, _, _, provider, _, _ = _get_services(request)
    worker_health = await probe_local_vton_worker_health(settings, provider=provider)
    injected_remote = getattr(request.app.state, "remote_video_worker_client", None)
    remote_video_health = await probe_remote_video_worker_health(
        settings,
        remote_client=injected_remote,
    )
    capabilities = build_tryon_capabilities(
        settings,
        worker_health=worker_health,
        remote_video_health=remote_video_health,
    )
    return build_stage2_response(
        capabilities,
        request=request,
        status_code=status.HTTP_200_OK,
    )


@v1_router.get("/health")
async def get_v1_tryon_health(request: Request) -> JSONResponse:
    """Fast (< 5ms) health & broker/database diagnostics endpoint."""
    t0 = time.perf_counter()
    settings, db, _, _, provider, worker, _ = _get_services(request)
    latency_ms = max(0, int(round((time.perf_counter() - t0) * 1000)))
    return JSONResponse(
        status_code=status.HTTP_200_OK,
        content={
            "status": "UP",
            "service": settings.service_name,
            "version": settings.service_version,
            "port": settings.ai_tryon_port,
            "latencyMs": latency_ms,
            "provider": settings.vton_provider,
            "providerType": provider.provider_type,
            "database": db.db_name,
            "databaseDialect": db.database_dialect,
            "dbMode": db.db_mode,
            "workerTransport": worker.worker_transport,
            "rabbitmqConnected": worker.rabbitmq_connected,
            "retryTopology": worker.topology.as_dict(),
            "correlationId": getattr(request.state, "correlation_id", ""),
            "traceparent": getattr(request.state, "traceparent", ""),
            "timestamp": utcnow().isoformat(),
        },
    )


@v1_router.get("/quota")
async def get_quota(request: Request) -> JSONResponse:
    _, _, _, cache_quota, _, _, _ = _get_services(request)
    user_id, _, client_ip, loyalty_tier, _ = extract_caller_context(request)
    snap = await cache_quota.get_dual_quota(
        user_id=user_id,
        ip_address=client_ip,
        loyalty_tier=loyalty_tier,
    )
    return build_api_response(
        {
            "remainingQuota": snap.remaining_quota,
            "dailyLimit": snap.daily_limit,
            "usedToday": snap.used_today,
            "ipRemaining": snap.ip_remaining,
            "ipLimit": snap.ip_limit,
            "backend": snap.backend,
        },
        request=request,
    )


@v1_router.post("/upload")
async def direct_upload_portrait(request: Request) -> JSONResponse:
    """
    Stage 2 direct portrait upload supporting BOTH multipart/form-data and JSON base64.
    Strictly enforces privacyConsent=true, <= 10MB, and real JPEG/PNG/WebP Magic Bytes.
    """
    settings, db, minio, cache_quota, _, _, _ = _get_services(request)
    user_id, guest_session_id, client_ip, loyalty_tier, _ = extract_caller_context(request)

    content_type_hdr = (request.headers.get("content-type") or "").lower()
    raw_bytes: bytes = b""
    consent_ok = False
    source_val = "STATIC_UPLOAD"

    if "multipart/form-data" in content_type_hdr:
        _assert_content_length_within(
            request,
            MAX_UPLOAD_BYTES + MAX_MULTIPART_ENVELOPE_OVERHEAD_BYTES,
            limit_mb_label=MAX_UPLOAD_BYTES // (1024 * 1024),
        )
        form = await request.form()
        try:
            raw_consent = form.get("privacyConsent")
            consent_ok = PrivacyConsentAndRoomAuthGuard.parse_multipart_consent(raw_consent)
            source_val = str(form.get("source") or "STATIC_UPLOAD").strip() or "STATIC_UPLOAD"
            uploaded_file = form.get("file")
            if uploaded_file is None or not hasattr(uploaded_file, "read"):
                raise TryOnApiError(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    code="INVALID_IMAGE_MAGIC_BYTES",
                    message="Thiếu tệp ảnh tải lên (multipart field 'file').",
                )
            raw_bytes = await _read_upload_file_capped(uploaded_file, max_bytes=MAX_UPLOAD_BYTES)
        finally:
            await form.close()
    elif content_type_hdr.startswith("image/") or "application/octet-stream" in content_type_hdr:
        raw_consent = (
            request.query_params.get("privacyConsent")
            or request.headers.get("x-privacy-consent")
            or ""
        )
        consent_ok = PrivacyConsentAndRoomAuthGuard.parse_multipart_consent(raw_consent)
        raw_bytes = await _read_request_body_capped(request, max_bytes=MAX_UPLOAD_BYTES)
    else:
        try:
            payload = await request.json()
        except Exception as exc:
            raise TryOnApiError(
                status_code=status.HTTP_400_BAD_REQUEST,
                code="VALIDATION_ERROR",
                message="Invalid JSON payload for /v1/tryon/upload.",
            ) from exc
        if not isinstance(payload, dict):
            raise TryOnApiError(
                status_code=status.HTTP_400_BAD_REQUEST,
                code="VALIDATION_ERROR",
                message="JSON body must be an object.",
            )
        consent_ok = payload.get("privacyConsent") is True
        source_val = str(payload.get("source") or "STATIC_UPLOAD").strip() or "STATIC_UPLOAD"
        raw_b64 = (
            payload.get("personImageDataUrl")
            or payload.get("imageDataUrl")
            or payload.get("fileBase64")
            or ""
        )
        raw_bytes = _decode_image_data_url(str(raw_b64))

    # Shield 4: Require explicit privacyConsent=true
    PrivacyConsentAndRoomAuthGuard.require_privacy_consent(consent_ok)

    # Shield 3: Strict Magic Bytes + 10MB cap + Pillow structural check
    detected_mime, detected_ext = MagicBytesAndPillowSanitizer.validate_magic_bytes_strict(
        raw_bytes,
        max_bytes=MAX_UPLOAD_BYTES,
    )

    person_sha256 = hashlib.sha256(raw_bytes).hexdigest()
    norm_bytes, norm_mime, norm_ext = await asyncio.to_thread(
        _normalize_portrait_768x1024_bytes,
        raw_bytes,
        detected_mime,
        detected_ext,
    )

    now = utcnow()
    temp_image_id = str(uuid4())
    object_key = f"uploads/{temp_image_id}.{norm_ext}"
    purge_at = now + timedelta(minutes=settings.tryon_purge_ttl_minutes)

    await minio.ensure_buckets()
    await minio.put_object_bytes(
        key=object_key,
        data=norm_bytes,
        content_type=norm_mime,
    )

    async with db.session() as db_sess:
        db_sess.add(
            TempUserImage(
                id=temp_image_id,
                user_id=user_id,
                guest_session_id=guest_session_id,
                ip_address=client_ip,
                source=source_val[:32],
                minio_object_key=object_key,
                sha256_hash=person_sha256,
                pose_score=1.0,
                privacy_consent=True,
                expires_at=purge_at,
                is_purged=False,
                purged_at=None,
                created_at=now,
            )
        )
        await db_sess.commit()

    quota_snap = await cache_quota.get_dual_quota(
        user_id=user_id,
        ip_address=client_ip,
        loyalty_tier=loyalty_tier,
    )

    return build_stage2_response(
        {
            "tempImageId": temp_image_id,
            "objectKey": object_key,
            "personObjectKey": object_key,
            "personFrameHash": person_sha256,
            "sha256Hash": person_sha256,
            "contentType": norm_mime,
            "width": 768,
            "height": 1024,
            "expiresAt": purge_at.isoformat(),
            "expiresInSeconds": settings.tryon_presign_get_ttl_seconds,
            "quotaRemaining": quota_snap.remaining_quota,
            "remainingQuota": quota_snap.remaining_quota,
        },
        request=request,
        status_code=status.HTTP_200_OK,
    )


# =============================================================================
# 1B. Stage 2 Async Synthesis Endpoints (/synthesize, /jobs, /jobs/{id}, /cancel)
# =============================================================================


async def _load_and_verify_private_portrait_bytes(
    minio: MinioStorageClient,
    *,
    object_key: str,
    missing_message: str,
    purge_temp_id: str | None = None,
    db: TryOnDatabase | None = None,
) -> tuple[bytes, str, str, str]:
    raw_bytes = await minio.get_object_bytes(key=object_key)
    if not raw_bytes:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="INVALID_IMAGE_MAGIC_BYTES",
            message=missing_message,
        )
    try:
        detected_mime, detected_ext = MagicBytesAndPillowSanitizer.validate_magic_bytes_strict(
            raw_bytes,
            max_bytes=MAX_UPLOAD_BYTES,
        )
    except Exception:
        await minio.delete_object(key=object_key)
        if purge_temp_id and db is not None:
            now = utcnow()
            async with db.session() as db_sess:
                row = await db_sess.get(TempUserImage, purge_temp_id)
                if row is not None:
                    row.is_purged = True
                    row.purged_at = now
                    await db_sess.commit()
        raise
    return raw_bytes, detected_mime, detected_ext, hashlib.sha256(raw_bytes).hexdigest()


def _validate_and_normalize_garment_items(
    garments: list[Any],
    *,
    settings: Settings,
    minio: MinioStorageClient,
    fallback_category: str | None = None,
    fallback_full_body: bool | None = None,
    normalize_slot: bool = True,
) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    for g in garments:
        g_url = g.garment_image_url.strip()
        if g_url:
            OutboundUrlAndSsrfGuard.validate_garment_source_url(
                g_url,
                minio_endpoint_url=settings.minio_endpoint_url,
                allowed_minio_buckets=(minio.garments_bucket, minio.public_bucket),
                private_bucket=minio.private_bucket,
            )
        g_cat = (g.garment_category or "").strip() or fallback_category
        g_name = (g.name or "").strip()
        _assert_vton_wearable_garment(g_cat, g_name or g.product_id)
        raw_slot = g.slot
        if normalize_slot and "slot" not in g.model_fields_set and g_cat:
            raw_slot = g_cat
        g_full_body = (
            g.requires_full_body_framing
            if g.requires_full_body_framing is not None
            else fallback_full_body
        )
        items.append(
            {
                "productId": g.product_id.strip() if normalize_slot else g.product_id,
                "variantId": g.variant_id.strip() if normalize_slot else g.variant_id,
                "slot": normalize_garment_slot(raw_slot) if normalize_slot else g.slot,
                "name": g_name if normalize_slot else (g.name or g.product_id),
                "garmentImageUrl": g_url,
                "colorHex": (g.color_hex.strip() if g.color_hex else None) if normalize_slot else g.color_hex,
                "colorName": (g.color_name.strip() if g.color_name else None) if normalize_slot else g.color_name,
                "garmentCategory": g_cat if normalize_slot else g.garment_category,
                "requiresFullBodyFraming": g_full_body if normalize_slot else g.requires_full_body_framing,
            }
        )
    return items


async def _lookup_cached_tryon_hit(
    cache_quota: TryOnCacheQuota,
    minio: MinioStorageClient,
    *,
    cache_key: str,
) -> tuple[dict[str, Any], str] | None:
    cached = await cache_quota.get_cached(cache_key)
    cached_object_key = (
        str(cached.get("resultObjectKey"))
        if isinstance(cached, dict) and cached.get("resultObjectKey")
        else None
    )
    if not cached_object_key or not await minio.head_object(key=cached_object_key):
        return None
    return cached, cached_object_key


async def _reserve_dual_tryon_quota(
    cache_quota: TryOnCacheQuota,
    *,
    user_id: str | None,
    client_ip: str,
    loyalty_tier: str | None,
    message: str,
) -> Any:
    quota_snap = await cache_quota.deduct_dual_quota(
        user_id=user_id,
        ip_address=client_ip,
        loyalty_tier=loyalty_tier,
    )
    if not quota_snap.allowed:
        raise TryOnApiError(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            code="QUOTA_EXCEEDED",
            message=message,
            details={
                "reason": quota_snap.reason,
                "quotaRemaining": quota_snap.remaining_quota,
                "remainingQuota": quota_snap.remaining_quota,
                "dailyLimit": quota_snap.daily_limit,
                "ipRemaining": quota_snap.ip_remaining,
            },
        )
    return quota_snap


def _slot_to_job_category(raw_slot: str) -> str:
    low = (raw_slot or "upper").strip().lower()
    if low == "lower":
        return "LOWER"
    if low in ("onepiece", "one_piece", "overall"):
        return "OVERALL"
    return "UPPER"


async def _load_owned_session_status_bundle(
    db: TryOnDatabase,
    *,
    session_id: str,
    user_id: str | None,
    guest_session_id: str | None,
    is_privileged: bool,
    live_state: dict[str, Any] | None = None,
    not_found_label: str = "session",
) -> tuple[TryOnSession | None, TempUserImage | None, TryOnResult | None]:
    async with db.session() as db_sess:
        sess_row = await db_sess.get(TryOnSession, session_id)
        if sess_row is None and live_state is None:
            raise TryOnApiError(
                status_code=status.HTTP_404_NOT_FOUND,
                code="NOT_FOUND",
                message=f"Try-on {not_found_label} '{session_id}' not found.",
            )
        if sess_row is not None:
            PrivacyConsentAndRoomAuthGuard.assert_job_owner(
                job_user_id=sess_row.user_id,
                job_guest_session_id=sess_row.guest_session_id,
                caller_user_id=user_id,
                caller_guest_session_id=guest_session_id,
                is_privileged=is_privileged,
            )
            temp_img = await db_sess.get(TempUserImage, sess_row.temp_image_id)
            result_row = (
                await db_sess.execute(
                    select(TryOnResult).where(TryOnResult.session_id == session_id)
                )
            ).scalar_one_or_none()
            return sess_row, temp_img, result_row

        if isinstance(live_state, dict):
            PrivacyConsentAndRoomAuthGuard.assert_job_owner(
                job_user_id=str(live_state["userId"]) if live_state.get("userId") else None,
                job_guest_session_id=str(live_state["guestSessionId"]) if live_state.get("guestSessionId") else None,
                caller_user_id=user_id,
                caller_guest_session_id=guest_session_id,
                is_privileged=is_privileged,
            )
        return None, None, None


async def _handle_stage2_synthesize(
    request: Request,
    body: SynthesizeRequestBody,
) -> JSONResponse:
    settings, db, minio, cache_quota, _provider, worker, _ = _get_services(request)
    user_id, guest_session_id, client_ip, loyalty_tier, owner_key = extract_caller_context(request)
    is_privileged = is_privileged_tryon_caller(request, settings)
    correlation_id = getattr(request.state, "correlation_id", "")

    PrivacyConsentAndRoomAuthGuard.require_privacy_consent(body.privacy_consent)

    raw_bytes: bytes | None = None
    existing_object_key: str | None = None
    existing_temp_image_id: str | None = body.temp_image_id

    if body.person_image_data_url:
        raw_bytes = _decode_image_data_url(body.person_image_data_url)
        detected_mime, detected_ext = MagicBytesAndPillowSanitizer.validate_magic_bytes_strict(
            raw_bytes,
            max_bytes=MAX_UPLOAD_BYTES,
        )
        person_frame_sha256 = hashlib.sha256(raw_bytes).hexdigest()
    elif body.person_object_key:
        existing_object_key = body.person_object_key.strip()
        if (
            not existing_object_key
            or existing_object_key.startswith("/")
            or ".." in existing_object_key
            or "\\" in existing_object_key
            or "\x00" in existing_object_key
        ):
            raise RoomAuthorizationError(
                "Access denied: malformed or unsafe personObjectKey."
            )

        async with db.session() as db_sess:
            if body.temp_image_id:
                by_id = await db_sess.get(TempUserImage, body.temp_image_id)
                if by_id is not None:
                    PrivacyConsentAndRoomAuthGuard.assert_job_owner(
                        job_user_id=by_id.user_id,
                        job_guest_session_id=by_id.guest_session_id,
                        caller_user_id=user_id,
                        caller_guest_session_id=guest_session_id,
                        is_privileged=is_privileged,
                    )
                    if by_id.minio_object_key != existing_object_key:
                        raise RoomAuthorizationError(
                            "Access denied: personObjectKey does not match owned tempImageId."
                        )

            temp_rows = (
                await db_sess.execute(
                    select(TempUserImage).where(
                        TempUserImage.minio_object_key == existing_object_key
                    )
                )
            ).scalars().all()
            if temp_rows:
                matched_temp = next(
                    (tr for tr in temp_rows if body.temp_image_id and tr.id == body.temp_image_id),
                    temp_rows[0],
                )
                PrivacyConsentAndRoomAuthGuard.assert_job_owner(
                    job_user_id=matched_temp.user_id,
                    job_guest_session_id=matched_temp.guest_session_id,
                    caller_user_id=user_id,
                    caller_guest_session_id=guest_session_id,
                    is_privileged=is_privileged,
                )
                existing_temp_image_id = matched_temp.id
            else:
                result_sess = (
                    await db_sess.execute(
                        select(TryOnSession)
                        .join(TryOnResult, TryOnResult.session_id == TryOnSession.id)
                        .where(TryOnResult.result_object_key == existing_object_key)
                    )
                ).scalars().first()
                if result_sess is not None:
                    PrivacyConsentAndRoomAuthGuard.assert_job_owner(
                        job_user_id=result_sess.user_id,
                        job_guest_session_id=result_sess.guest_session_id,
                        caller_user_id=user_id,
                        caller_guest_session_id=guest_session_id,
                        is_privileged=is_privileged,
                    )
                elif not is_privileged:
                    allowed_owner_prefixes = (
                        (f"uploads/user-{user_id}/", f"uploads/{user_id}/", f"users/{user_id}/")
                        if user_id
                        else (
                            (f"uploads/guest-{guest_session_id}/", f"guests/{guest_session_id}/")
                            if guest_session_id
                            else ()
                        )
                    )
                    if not any(existing_object_key.startswith(pfx) for pfx in allowed_owner_prefixes):
                        raise RoomAuthorizationError(
                            "Access denied: personObjectKey is not owned by the caller."
                        )

        raw_bytes, detected_mime, detected_ext, person_frame_sha256 = (
            await _load_and_verify_private_portrait_bytes(
                minio,
                object_key=existing_object_key,
                missing_message="Không tìm thấy ảnh chân dung hợp lệ trong atelier-private-tryon.",
            )
        )
    else:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message="Cần cung cấp personImageDataUrl hoặc personObjectKey để thử đồ AI.",
        )

    req_garment_category = (body.garment_category or "").strip() or None
    req_requires_full_body = body.requires_full_body_framing
    garment_dicts = _validate_and_normalize_garment_items(
        body.garments,
        settings=settings,
        minio=minio,
        fallback_category=req_garment_category,
        fallback_full_body=req_requires_full_body,
        normalize_slot=True,
    )
    if hasattr(worker, "reconcile_catalog_garment_slot"):
        for g in garment_dicts:
            rec_slot, rec_cat = await worker.reconcile_catalog_garment_slot(
                g.get("productId"),
                g.get("slot"),
                g.get("garmentCategory"),
            )
            g["slot"] = rec_slot
            g["garmentCategory"] = rec_cat
            if (rec_cat or "").strip().upper() == "NONE":
                _assert_vton_wearable_garment("NONE", g.get("name") or g.get("productId"))
    ordered_garments = sort_garments_physically(garment_dicts)[:3]
    step_total = len(ordered_garments)
    raw_mode = (body.mode or "SINGLE").strip().upper()
    effective_mode = "OUTFIT" if (raw_mode in ("OUTFIT", "MIX_MATCH_OUTFIT") or step_total >= 2) else "SINGLE"

    cache_key = compute_v2_cache_key(
        person_frame_sha256=person_frame_sha256,
        garments=ordered_garments,
        lighting_preset=body.lighting_preset,
        owner_key=owner_key,
        quality_mode=body.quality_mode,
    )
    quality_payload: dict[str, Any] = (
        {
            "qualityMode": body.quality_mode,
            "qualitySteps": resolve_quality_mode_steps(body.quality_mode),
        }
        if body.quality_mode is not None
        else {}
    )
    cache_digest = cache_key.split(":")[-1]
    now = utcnow()

    if not body.simulate_failure:
        hit = await _lookup_cached_tryon_hit(
            cache_quota,
            minio,
            cache_key=cache_key,
        )
        if hit is not None:
            cached, _ = hit
            quota_snap = await cache_quota.get_dual_quota(
                user_id=user_id,
                ip_address=client_ip,
                loyalty_tier=loyalty_tier,
            )
            cached_job_id = str(cached.get("jobId") or cached.get("sessionId") or str(uuid4()))
            result_url = result_image_url(cached_job_id)
            expires_at_iso = str(
                cached.get("expiresAt")
                or (now + timedelta(minutes=settings.tryon_purge_ttl_minutes)).isoformat()
            )
            expires_in_seconds = _compute_expires_in_seconds(
                expires_at_iso,
                default_ttl=settings.tryon_presign_get_ttl_seconds,
            ) or settings.tryon_presign_get_ttl_seconds
            return build_stage2_response(
                {
                    "jobId": cached_job_id,
                    "sessionId": cached_job_id,
                    "status": "COMPLETED",
                    "cacheHit": True,
                    "cacheKey": cache_key,
                    "progressPct": 100,
                    "stageLabel": "Tức thì từ bộ nhớ đệm",
                    "stepCurrent": step_total,
                    "stepTotal": step_total,
                    "resultUrl": result_url,
                    "resultImageUrl": result_url,
                    "sanitizedMinioPresignedUrl": result_url,
                    "providerUsed": str(cached.get("providerUsed") or "CACHE_HIT"),
                    "providerBadge": CACHE_HIT_BADGE,
                    "providerDisplayBadge": CACHE_HIT_BADGE,
                    "expiresAt": expires_at_iso,
                    "expiresInSeconds": expires_in_seconds,
                    "quotaRemaining": quota_snap.remaining_quota,
                    "remainingQuota": quota_snap.remaining_quota,
                    **quality_payload,
                },
                request=request,
                status_code=status.HTTP_200_OK,
            )

    quota_snap = await _reserve_dual_tryon_quota(
        cache_quota,
        user_id=user_id,
        client_ip=client_ip,
        loyalty_tier=loyalty_tier,
        message="Bạn đã dùng hết lượt thử đồ AI hôm nay. Vui lòng thử lại vào ngày mai hoặc xem lại các bộ đã lưu!",
    )

    await minio.ensure_buckets()
    expires_at = now + timedelta(minutes=settings.tryon_purge_ttl_minutes)
    expires_at_iso = expires_at.isoformat()

    if existing_object_key:
        object_key = existing_object_key
        temp_image_id = existing_temp_image_id or str(uuid4())
    else:
        norm_bytes, norm_mime, norm_ext = await asyncio.to_thread(
            _normalize_portrait_768x1024_bytes,
            raw_bytes,
            detected_mime,
            detected_ext,
        )
        temp_image_id = str(uuid4())
        object_key = f"uploads/{temp_image_id}.{norm_ext}"
        await minio.put_object_bytes(key=object_key, data=norm_bytes, content_type=norm_mime)

    upper_pid = upper_vid = lower_pid = lower_vid = one_piece_pid = one_piece_vid = None
    for g in ordered_garments:
        sl, pid, vid = g["slot"], g["productId"] or None, g["variantId"] or None
        if sl in ("upper", "outerwear") and not upper_pid:
            upper_pid, upper_vid = pid, vid
        elif sl == "lower" and not lower_pid:
            lower_pid, lower_vid = pid, vid
        elif sl == "onePiece" and not one_piece_pid:
            one_piece_pid, one_piece_vid = pid, vid

    job_id = str(uuid4())
    recorded_demand_events: list[tuple[str, str, str | None]] = []
    async with db.session() as db_sess:
        if await db_sess.get(TempUserImage, temp_image_id) is None:
            db_sess.add(
                TempUserImage(
                    id=temp_image_id,
                    user_id=user_id,
                    guest_session_id=guest_session_id,
                    ip_address=client_ip,
                    source="STATIC_UPLOAD",
                    minio_object_key=object_key,
                    sha256_hash=person_frame_sha256,
                    pose_score=1.0,
                    privacy_consent=True,
                    expires_at=expires_at,
                    is_purged=False,
                    purged_at=None,
                    created_at=now,
                )
            )
            await db_sess.flush()

        db_sess.add(
            TryOnSession(
                id=job_id,
                user_id=user_id,
                guest_session_id=guest_session_id,
                temp_image_id=temp_image_id,
                mode=effective_mode,
                upper_product_id=upper_pid,
                lower_product_id=lower_pid,
                one_piece_product_id=one_piece_pid,
                provider_used="QUEUED",
                provider_display_badge=None,
                status="QUEUED",
                progress_pct=5,
                step_order=1,
                total_steps=step_total,
                step_message="Đang xếp hàng xử lý phòng thử đồ AI...",
                cache_key=cache_key,
                lighting_preset=body.lighting_preset,
                expires_at=expires_at,
                is_purged=False,
                created_at=now,
            )
        )
        await db_sess.flush()

        seen_pids: set[str] = set()
        for step_idx, g in enumerate(ordered_garments, start=1):
            sl = g["slot"]
            db_sess.add(
                TryOnJob(
                    id=str(uuid4()),
                    session_id=job_id,
                    step_order=step_idx,
                    product_id=g["productId"] or f"garment-{sl}",
                    garment_category=_slot_to_job_category(sl),
                    cache_hash=cache_digest,
                    status="QUEUED",
                    estimated_cost_usd=0.0,
                    created_at=now,
                )
            )
            pid = g["productId"]
            if pid and pid not in seen_pids:
                seen_pids.add(pid)
                ev_id = str(uuid4())
                recorded_demand_events.append((ev_id, pid, g["variantId"] or None))
                db_sess.add(
                    TryOnDemandEvent(
                        id=ev_id,
                        product_id=pid,
                        sku_id=g["variantId"] or None,
                        session_id=job_id,
                        user_id=user_id,
                        signal_type="MO_PHONG_THU",
                        created_at=now,
                    )
                )
        await db_sess.commit()

    demand_svc: DemandSignalService | None = getattr(
        request.app.state, "demand_signal_service", None
    )
    if demand_svc is not None:
        for ev_id, pid, vid in recorded_demand_events:
            await demand_svc.record_event(
                event_id=ev_id,
                spu_id=pid,
                sku_id=vid,
                signal_type="MO_PHONG_THU",
                session_id=job_id,
                user_id=user_id,
            )

    queued_payload: dict[str, Any] = {
        "jobId": job_id,
        "sessionId": job_id,
        "userId": user_id,
        "guestSessionId": guest_session_id,
        "status": "QUEUED",
        "cacheHit": False,
        "cacheKey": cache_key,
        "progressPct": 5,
        "stageLabel": "Đang xếp hàng xử lý phòng thử đồ AI...",
        "stepCurrent": 1,
        "stepTotal": step_total,
        "resultUrl": None,
        "resultImageUrl": None,
        "sanitizedMinioPresignedUrl": None,
        "providerUsed": None,
        "providerBadge": None,
        "expiresAt": expires_at_iso,
        "expiresInSeconds": settings.tryon_presign_get_ttl_seconds,
        "quotaRemaining": quota_snap.remaining_quota,
        "remainingQuota": quota_snap.remaining_quota,
        **quality_payload,
    }
    await cache_quota.set_job_state(
        job_id,
        {**queued_payload, "errorCode": None, "errorMessage": None},
        ttl_seconds=settings.tryon_presign_get_ttl_seconds,
    )

    storefront_url = getattr(settings, "storefront_url", None) or "http://127.0.0.1:3000"
    effective_garment_category = next(
        (str(g.get("garmentCategory")).strip() for g in ordered_garments if g.get("garmentCategory")),
        None,
    ) or req_garment_category
    await worker.enqueue(
        TryOnQueuedTask(
            session_id=job_id,
            temp_image_id=temp_image_id,
            object_key=object_key,
            cache_hash=cache_digest,
            mode=effective_mode,
            upper_product_id=upper_pid,
            upper_variant_id=upper_vid,
            lower_product_id=lower_pid,
            lower_variant_id=lower_vid,
            one_piece_product_id=one_piece_pid,
            one_piece_variant_id=one_piece_vid,
            user_id=user_id,
            guest_session_id=guest_session_id,
            ip_address=client_ip,
            loyalty_tier=loyalty_tier,
            correlation_id=correlation_id,
            traceparent=getattr(request.state, "traceparent", ""),
            simulate_failure=bool(body.simulate_failure),
            pose_landmarks=_serialize_pose_landmarks(body.pose_landmarks),
            garment_category=effective_garment_category,
            requires_full_body_framing=(
                bool(req_requires_full_body)
                if req_requires_full_body is not None
                else any(bool(g.get("requiresFullBodyFraming")) for g in ordered_garments)
            ),
            vision_hints=_serialize_vision_hints(body.vision_hints),
            is_stage2=True,
            cache_key=cache_key,
            person_frame_sha256=person_frame_sha256,
            lighting_preset=body.lighting_preset,
            garments=tuple(ordered_garments),
            storefront_url=storefront_url,
            quality_mode=body.quality_mode,
        )
    )

    return build_stage2_response(
        queued_payload,
        request=request,
        status_code=status.HTTP_202_ACCEPTED,
    )


@v1_router.post("/synthesize")
async def synthesize_tryon_v2(
    request: Request,
    body: SynthesizeRequestBody,
) -> JSONResponse:
    """Stage 2 Async VTON Synthesis endpoint (200 OK on Redis cache HIT, 202 Accepted on MISS)."""
    return await _handle_stage2_synthesize(request, body)


@v1_router.post("/jobs")
async def create_tryon_job_alias(
    request: Request,
    body: SynthesizeRequestBody,
) -> JSONResponse:
    """Alias for `POST /v1/tryon/synthesize`."""
    return await _handle_stage2_synthesize(request, body)


@v1_router.get("/jobs/{job_id}")
async def get_tryon_job_status(
    job_id: str,
    request: Request,
) -> JSONResponse:
    """Stage 2 live job polling fallback endpoint (called every ~1.2s alongside Socket.io)."""
    settings, db, _, cache_quota, _, _, _ = _get_services(request)
    user_id, guest_session_id, client_ip, loyalty_tier, _ = extract_caller_context(request)
    is_privileged = is_privileged_tryon_caller(request, settings)

    live_state = await cache_quota.get_job_state(job_id)
    sess_row, temp_img, result_row = await _load_owned_session_status_bundle(
        db,
        session_id=job_id,
        user_id=user_id,
        guest_session_id=guest_session_id,
        is_privileged=is_privileged,
        live_state=live_state,
        not_found_label="job",
    )

    is_purged = bool(
        (sess_row is not None and sess_row.is_purged)
        or (result_row is not None and result_row.is_purged)
        or (temp_img is not None and temp_img.is_purged)
    )
    quota_snap = await cache_quota.get_dual_quota(
        user_id=user_id or (sess_row.user_id if sess_row else None),
        ip_address=client_ip,
        loyalty_tier=loyalty_tier,
    )

    raw_status = (
        sess_row.status
        if sess_row is not None
        else str(live_state.get("status") if live_state else "QUEUED")
    )
    normalized_status = (
        "PROCESSING"
        if raw_status in ("PROCESSING_STEP_1", "PROCESSING_STEP_2")
        else raw_status
    )

    progress_pct = (
        int(sess_row.progress_pct)
        if sess_row is not None
        else int(live_state.get("progressPct", 0) if live_state else 0)
    )
    if (
        normalized_status == "PROCESSING"
        and isinstance(live_state, dict)
        and str(live_state.get("status") or "").upper() == "PROCESSING"
    ):
        progress_pct = max(progress_pct, int(live_state.get("progressPct", 0) or 0))

    live_stage_label = (
        str(live_state.get("stageLabel"))
        if isinstance(live_state, dict) and live_state.get("stageLabel")
        else ""
    )
    use_live_label = bool(
        normalized_status == "PROCESSING"
        and live_stage_label
        and isinstance(live_state, dict)
        and int(live_state.get("progressPct", 0) or 0) >= (int(sess_row.progress_pct) if sess_row is not None else 0)
    )
    stage_label = (
        "Ảnh đã được tự động xóa khỏi hệ thống sau 15 phút bảo mật."
        if is_purged
        else (
            live_stage_label
            if use_live_label
            else ((sess_row.step_message if sess_row and sess_row.step_message else None) or live_stage_label)
        )
    )
    step_current = max(
        1,
        int(sess_row.step_order)
        if sess_row is not None and sess_row.step_order > 0
        else int(live_state.get("stepCurrent", 1) if live_state else 1),
    )
    step_total = max(
        1,
        int(sess_row.total_steps)
        if sess_row is not None and sess_row.total_steps > 0
        else int(live_state.get("stepTotal", 1) if live_state else 1),
    )

    expires_at_dt = (
        (result_row.expires_at if result_row is not None else None)
        or (sess_row.expires_at if sess_row is not None else None)
        or (temp_img.expires_at if temp_img is not None else None)
    )
    expires_at_iso = (
        expires_at_dt.isoformat()
        if expires_at_dt is not None
        else (str(live_state.get("expiresAt")) if live_state and live_state.get("expiresAt") else None)
    )
    expires_in_seconds = (
        0
        if is_purged
        else _compute_expires_in_seconds(
            expires_at_dt or expires_at_iso,
            default_ttl=settings.tryon_presign_get_ttl_seconds,
        )
    )

    result_url: str | None = None
    if normalized_status == "COMPLETED" and not is_purged:
        if result_row is not None and result_row.result_object_key:
            result_url = result_image_url(job_id)
        elif live_state and live_state.get("resultUrl"):
            result_url = str(live_state["resultUrl"])

    provider_used = (
        (sess_row.provider_used if sess_row and sess_row.provider_used not in ("", "QUEUED") else None)
        or (str(live_state.get("providerUsed")) if live_state and live_state.get("providerUsed") else None)
    )
    provider_badge = (
        (sess_row.provider_display_badge if sess_row and sess_row.provider_display_badge else None)
        or (str(live_state.get("providerBadge")) if live_state and live_state.get("providerBadge") else None)
        or (get_provider_display_badge(provider_used) if provider_used else None)
    )
    cache_hit = bool(
        (sess_row is not None and sess_row.provider_used == "CACHE_HIT")
        or (live_state is not None and live_state.get("cacheHit"))
    )
    owner_user_id = (
        sess_row.user_id
        if sess_row is not None
        else (str(live_state["userId"]) if isinstance(live_state, dict) and live_state.get("userId") else None)
    )
    owner_guest_session_id = (
        sess_row.guest_session_id
        if sess_row is not None
        else (str(live_state["guestSessionId"]) if isinstance(live_state, dict) and live_state.get("guestSessionId") else None)
    )

    return build_stage2_response(
        {
            "jobId": job_id,
            "sessionId": job_id,
            "userId": owner_user_id,
            "guestSessionId": owner_guest_session_id,
            "status": normalized_status,
            "progressPct": progress_pct,
            "stageLabel": stage_label,
            "stepCurrent": step_current,
            "stepTotal": step_total,
            "resultUrl": result_url,
            "resultImageUrl": result_url,
            "sanitizedMinioPresignedUrl": result_url,
            "providerUsed": provider_used,
            "providerBadge": provider_badge,
            "providerDisplayBadge": provider_badge,
            "cacheHit": cache_hit,
            "cacheKey": (sess_row.cache_key if sess_row else None) or (live_state.get("cacheKey") if live_state else None),
            "errorCode": (sess_row.error_code if sess_row else None) or (live_state.get("errorCode") if live_state else None),
            "errorMessage": (sess_row.error_message if sess_row else None) or (live_state.get("errorMessage") if live_state else None),
            **(
                {"errorDetails": live_state["errorDetails"]}
                if isinstance(live_state, dict)
                and isinstance(live_state.get("errorDetails"), dict)
                and live_state.get("errorDetails")
                else {}
            ),
            "expiresAt": expires_at_iso,
            "expiresInSeconds": expires_in_seconds,
            "quotaRemaining": quota_snap.remaining_quota,
            "remainingQuota": quota_snap.remaining_quota,
            "isPurged": is_purged,
        },
        request=request,
        status_code=status.HTTP_200_OK,
    )


@v1_router.get("/jobs/{job_id}/image")
async def get_tryon_result_image(job_id: str, request: Request) -> Response:
    """Result picture, decrypted for its owner only (also serves `/sessions` and bookmarks: same id)."""
    _, db, minio, _, _, _, _ = _get_services(request)
    user_id, guest_session_id, _, _, _ = extract_caller_context(request)
    _, _, result_row = await _load_owned_session_status_bundle(
        db,
        session_id=job_id,
        user_id=user_id,
        guest_session_id=guest_session_id,
        is_privileged=False,  # not even an admin or internal call opens a customer photo
        not_found_label="job",
    )
    image = (
        await minio.get_object_bytes(key=result_row.result_object_key)
        if result_row is not None and not result_row.is_purged
        else None
    )
    if image is None:
        raise TryOnApiError(
            status_code=status.HTTP_404_NOT_FOUND,
            code="NOT_FOUND",
            message="Ảnh đã được tự động xóa khỏi hệ thống sau 15 phút bảo mật.",
        )
    return Response(
        content=image,
        media_type="image/webp",
        headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"},
    )


async def _cancel_local_worker_job_best_effort(settings: Settings, job_id: str) -> bool:
    """Best-effort `POST {LOCAL_VTON_ENDPOINT}/worker/cancel/{job_id}` (timeout 2.0s)."""
    raw_endpoint = (settings.local_vton_endpoint or "").strip().rstrip("/")
    cleaned_id = (job_id or "").strip()
    if not raw_endpoint or not cleaned_id:
        return False
    parsed = urlparse(raw_endpoint)
    origin = f"{parsed.scheme}://{parsed.netloc}" if (parsed.scheme and parsed.netloc) else raw_endpoint
    target_url = f"{origin}/worker/cancel/{quote(cleaned_id, safe='')}"
    try:
        VerifiedEndpointAllowlist.validate_provider_endpoint(
            target_url,
            local_vton_endpoint=raw_endpoint,
        )
        headers: dict[str, str] = {"Accept": "application/json"}
        worker_secret = (settings.local_vton_worker_secret or "").strip()
        if worker_secret:
            headers["X-TryOn-Worker-Secret"] = worker_secret
        async with httpx.AsyncClient(timeout=httpx.Timeout(2.0, connect=1.0)) as client:
            resp = await client.post(target_url, headers=headers)
        return resp.status_code < 400
    except Exception:
        return False


@v1_router.post("/jobs/{job_id}/cancel")
async def cancel_tryon_job(
    job_id: str,
    request: Request,
) -> JSONResponse:
    """Cancel an in-flight Stage 2 try-on job, signal local GPU worker cancel, and refund +1 quota."""
    settings, db, _, cache_quota, _, worker, _ = _get_services(request)
    user_id, guest_session_id, client_ip, loyalty_tier, _ = extract_caller_context(request)
    is_privileged = is_privileged_tryon_caller(request, settings)

    quota_refunded = False
    final_status = "CANCELLED"
    owner_user_id = user_id
    owner_guest_session_id = guest_session_id
    should_signal_worker_cancel = False

    async with db.session() as db_sess:
        sess_row = await db_sess.get(TryOnSession, job_id)
        if sess_row is None:
            raise TryOnApiError(
                status_code=status.HTTP_404_NOT_FOUND,
                code="NOT_FOUND",
                message=f"Try-on job '{job_id}' not found.",
            )
        # Shield 4: Verify requester owns this job before cancelling
        PrivacyConsentAndRoomAuthGuard.assert_job_owner(
            job_user_id=sess_row.user_id,
            job_guest_session_id=sess_row.guest_session_id,
            caller_user_id=user_id,
            caller_guest_session_id=guest_session_id,
            is_privileged=is_privileged,
        )
        await cache_quota.mark_job_cancelled(job_id)
        owner_user_id = sess_row.user_id or user_id
        owner_guest_session_id = sess_row.guest_session_id or guest_session_id
        if sess_row.status not in ("COMPLETED", "FAILED", "CANCELLED"):
            should_signal_worker_cancel = True
            sess_row.status = "CANCELLED"
            sess_row.error_code = "JOB_CANCELLED"
            sess_row.error_message = "Tác vụ thử đồ đã được hủy bởi người dùng."
            sess_row.step_message = "Đã hủy tác vụ thử đồ — Đã hoàn trả +1 lượt thử AI"
            sess_row.completed_at = utcnow()
            jobs_res = await db_sess.execute(
                select(TryOnJob).where(TryOnJob.session_id == job_id)
            )
            for j in jobs_res.scalars().all():
                if j.status in ("QUEUED", "PROCESSING"):
                    j.status = "CANCELLED"
            await db_sess.commit()
            quota_refunded = True
        else:
            final_status = sess_row.status

    if should_signal_worker_cancel:
        worker_cancel_attempted = False
        if worker is not None and hasattr(worker, "cancel_inflight_job"):
            try:
                cancel_info = await worker.cancel_inflight_job(job_id)
                worker_cancel_attempted = bool(cancel_info.get("workerCancelAttempted", False))
            except Exception:
                worker_cancel_attempted = False
        if not worker_cancel_attempted and (settings.local_vton_endpoint or "").strip():
            await _cancel_local_worker_job_best_effort(settings, job_id)

    if quota_refunded:
        quota_snap = await cache_quota.refund_quota(
            owner_user_id,
            client_ip,
            loyalty_tier=loyalty_tier,
            job_id=job_id,
        )
        await cache_quota.set_job_state(
            job_id,
            {
                "jobId": job_id,
                "sessionId": job_id,
                "userId": owner_user_id,
                "guestSessionId": owner_guest_session_id,
                "status": "CANCELLED",
                "progressPct": 0,
                "stageLabel": "Đã hủy tác vụ thử đồ",
                "stepCurrent": 0,
                "stepTotal": 1,
                "resultUrl": None,
                "providerUsed": None,
                "providerBadge": None,
                "cacheHit": False,
                "errorCode": "JOB_CANCELLED",
                "errorMessage": "Tác vụ thử đồ đã được hủy bởi người dùng.",
                "expiresInSeconds": 0,
                "quotaRemaining": quota_snap.remaining_quota,
            },
            ttl_seconds=300,
        )
    else:
        quota_snap = await cache_quota.get_dual_quota(
            user_id=owner_user_id,
            ip_address=client_ip,
            loyalty_tier=loyalty_tier,
        )

    return build_stage2_response(
        {
            "jobId": job_id,
            "sessionId": job_id,
            "status": final_status,
            "quotaRefunded": quota_refunded,
            "quotaRemaining": quota_snap.remaining_quota,
            "remainingQuota": quota_snap.remaining_quota,
        },
        request=request,
        status_code=status.HTTP_200_OK,
    )


# =============================================================================
# 2. Session Creation, Magic Bytes Verification, SHA-256 Cache Hit & Async Queue
# =============================================================================


@v1_router.post("/sessions")
async def create_session(
    request: Request,
    body: CreateSessionRequestBody,
) -> JSONResponse:
    started = time.perf_counter()
    settings, db, minio, cache_quota, provider, worker, _ = _get_services(request)
    user_id, guest_session_id, client_ip, loyalty_tier, owner_key = extract_caller_context(request)
    is_privileged = is_privileged_tryon_caller(request, settings)
    correlation_id = getattr(request.state, "correlation_id", "")

    PrivacyConsentAndRoomAuthGuard.require_privacy_consent(body.privacy_consent)

    async with db.session() as db_sess:
        temp_img = await db_sess.get(TempUserImage, body.temp_image_id)
        if temp_img is None or temp_img.is_purged:
            raise TryOnApiError(
                status_code=status.HTTP_404_NOT_FOUND,
                code="NOT_FOUND",
                message="Temporary portrait image not found or already purged.",
            )
        PrivacyConsentAndRoomAuthGuard.assert_job_owner(
            job_user_id=temp_img.user_id,
            job_guest_session_id=temp_img.guest_session_id,
            caller_user_id=user_id,
            caller_guest_session_id=guest_session_id,
            is_privileged=is_privileged,
        )
        object_key = temp_img.minio_object_key

    _, _, _, server_person_sha256 = await _load_and_verify_private_portrait_bytes(
        minio,
        object_key=object_key,
        missing_message="Uploaded portrait object is missing or empty in atelier-private-tryon.",
        purge_temp_id=body.temp_image_id,
        db=db,
    )
    cache_hash = compute_session_cache_hash(
        sha256_hash=server_person_sha256,
        mode=body.mode,
        upper_product_id=body.upper_product_id,
        upper_variant_id=body.upper_variant_id,
        lower_product_id=body.lower_product_id,
        lower_variant_id=body.lower_variant_id,
        one_piece_product_id=body.one_piece_product_id,
        one_piece_variant_id=body.one_piece_variant_id,
        outerwear_product_id=body.outerwear_product_id,
        outerwear_variant_id=body.outerwear_variant_id,
        owner_key=owner_key,
    )

    session_garments_list: list[dict[str, Any]] = []
    if body.garments:
        session_garments_list = _validate_and_normalize_garment_items(
            body.garments,
            settings=settings,
            minio=minio,
            fallback_category=body.garment_category,
            normalize_slot=False,
        )
    elif body.outerwear_product_id:
        if body.one_piece_product_id:
            session_garments_list.append({"productId": body.one_piece_product_id, "variantId": body.one_piece_variant_id, "slot": "onePiece"})
        else:
            if body.upper_product_id:
                session_garments_list.append({"productId": body.upper_product_id, "variantId": body.upper_variant_id, "slot": "upper"})
            if body.lower_product_id:
                session_garments_list.append({"productId": body.lower_product_id, "variantId": body.lower_variant_id, "slot": "lower"})
        session_garments_list.append({"productId": body.outerwear_product_id, "variantId": body.outerwear_variant_id, "slot": "outerwear"})

    use_stage2_for_session = bool(body.outerwear_product_id or body.garments)
    total_steps = (
        max(1, len(session_garments_list))
        if use_stage2_for_session
        else (2 if body.mode == "MIX_MATCH_OUTFIT" else 1)
    )
    now = utcnow()

    if not body.simulate_failure:
        hit = await _lookup_cached_tryon_hit(
            cache_quota,
            minio,
            cache_key=cache_hash,
        )
        if hit is not None:
            cached, cached_object_key = hit
            quota_snap = await cache_quota.get_dual_quota(
                user_id=user_id,
                ip_address=client_ip,
                loyalty_tier=loyalty_tier,
            )
            session_id = str(uuid4())
            expires_at = now + timedelta(minutes=settings.tryon_purge_ttl_minutes)
            elapsed_ms = max(1, int((time.perf_counter() - started) * 1000))
            cached_badge = (
                str(cached["providerDisplayBadge"])
                if cached.get("providerDisplayBadge")
                else get_provider_display_badge(str(cached.get("providerUsed") or "CACHE_HIT"))
            )
            async with db.session() as db_sess:
                db_sess.add(
                    TryOnSession(
                        id=session_id,
                        user_id=user_id,
                        guest_session_id=guest_session_id,
                        temp_image_id=body.temp_image_id,
                        mode=body.mode,
                        upper_product_id=body.upper_product_id,
                        lower_product_id=body.lower_product_id,
                        one_piece_product_id=body.one_piece_product_id,
                        provider_used="CACHE_HIT",
                        provider_display_badge=cached_badge,
                        status="COMPLETED",
                        progress_pct=100,
                        step_order=total_steps,
                        total_steps=total_steps,
                        step_message="Kết quả tức thì từ bộ nhớ đệm SHA-256 (không trừ lượt)",
                        total_duration_ms=elapsed_ms,
                        created_at=now,
                        completed_at=now,
                    )
                )
                await db_sess.flush()
                db_sess.add(
                    TryOnResult(
                        id=str(uuid4()),
                        session_id=session_id,
                        result_object_key=cached_object_key,
                        is_purged=False,
                        expires_at=expires_at,
                        created_at=now,
                    )
                )
                for pid in dict.fromkeys(
                    p for p in (body.upper_product_id, body.lower_product_id, body.one_piece_product_id) if p
                ):
                    db_sess.add(
                        TryOnDemandEvent(
                            id=str(uuid4()),
                            product_id=pid,
                            sku_id=None,
                            session_id=session_id,
                            user_id=user_id,
                            signal_type="TRYON_COMPLETED",
                            created_at=now,
                        )
                    )
                await db_sess.commit()

            return build_api_response(
                {
                    "sessionId": session_id,
                    "status": "COMPLETED",
                    "providerUsed": "CACHE_HIT",
                    "providerDisplayBadge": cached_badge,
                    "errorCode": None,
                    "totalSteps": total_steps,
                    "cacheHit": True,
                    "resultUrl": result_image_url(session_id),
                    "expiresAt": expires_at.isoformat(),
                    "remainingQuota": quota_snap.remaining_quota,
                    "durationMs": elapsed_ms,
                },
                request=request,
                status_code=status.HTTP_200_OK,
            )

    quota_snap = await _reserve_dual_tryon_quota(
        cache_quota,
        user_id=user_id,
        client_ip=client_ip,
        loyalty_tier=loyalty_tier,
        message="Daily AI Try-On quota exhausted.",
    )

    session_id = str(uuid4())
    session_expires_at = now + timedelta(minutes=settings.tryon_purge_ttl_minutes)
    initial_badge = get_provider_display_badge(provider.provider_type)

    if use_stage2_for_session and session_garments_list:
        job_specs = [
            (str(g.get("productId") or f"garment-{idx}"), _slot_to_job_category(str(g.get("slot") or "upper")))
            for idx, g in enumerate(session_garments_list, start=1)
        ]
    elif body.mode == "MIX_MATCH_OUTFIT":
        job_specs = [
            (body.upper_product_id or body.one_piece_product_id or "garment-upper", "UPPER"),
            (body.lower_product_id or "garment-lower", "LOWER"),
        ]
    elif body.one_piece_product_id:
        job_specs = [(body.one_piece_product_id, "OVERALL")]
    elif body.lower_product_id and not body.upper_product_id:
        job_specs = [(body.lower_product_id, "LOWER")]
    else:
        job_specs = [(body.upper_product_id or body.outerwear_product_id or "garment-upper", "UPPER")]

    async with db.session() as db_sess:
        db_sess.add(
            TryOnSession(
                id=session_id,
                user_id=user_id,
                guest_session_id=guest_session_id,
                temp_image_id=body.temp_image_id,
                mode=body.mode,
                upper_product_id=body.upper_product_id,
                lower_product_id=body.lower_product_id,
                one_piece_product_id=body.one_piece_product_id,
                provider_used=provider.provider_type,
                provider_display_badge=initial_badge,
                status="QUEUED",
                progress_pct=0,
                step_order=0,
                total_steps=total_steps,
                step_message="Đang xếp hàng xử lý phòng thử AI...",
                created_at=now,
            )
        )
        await db_sess.flush()
        for step_idx, (j_pid, j_cat) in enumerate(job_specs, start=1):
            db_sess.add(
                TryOnJob(
                    id=str(uuid4()),
                    session_id=session_id,
                    step_order=step_idx,
                    product_id=j_pid,
                    garment_category=j_cat,
                    cache_hash=cache_hash,
                    status="QUEUED",
                    estimated_cost_usd=0.0,
                    created_at=now,
                )
            )
        await db_sess.commit()

    session_requires_full_body = (
        bool(body.requires_full_body_framing)
        if body.requires_full_body_framing is not None
        else bool(body.one_piece_product_id or (body.lower_product_id and not body.upper_product_id))
    )
    await worker.enqueue(
        TryOnQueuedTask(
            session_id=session_id,
            temp_image_id=body.temp_image_id,
            object_key=object_key,
            cache_hash=cache_hash,
            mode=body.mode,
            upper_product_id=body.upper_product_id or body.outerwear_product_id,
            upper_variant_id=body.upper_variant_id or body.outerwear_variant_id,
            lower_product_id=body.lower_product_id,
            lower_variant_id=body.lower_variant_id,
            one_piece_product_id=body.one_piece_product_id,
            one_piece_variant_id=body.one_piece_variant_id,
            user_id=user_id,
            guest_session_id=guest_session_id,
            ip_address=client_ip,
            loyalty_tier=loyalty_tier,
            correlation_id=correlation_id,
            traceparent=getattr(request.state, "traceparent", ""),
            simulate_failure=bool(body.simulate_failure),
            pose_landmarks=_serialize_pose_landmarks(body.pose_landmarks),
            garment_category=(body.garment_category or "").strip() or None,
            requires_full_body_framing=session_requires_full_body,
            vision_hints=_serialize_vision_hints(body.vision_hints),
            is_stage2=use_stage2_for_session,
            cache_key=cache_hash if use_stage2_for_session else "",
            person_frame_sha256=server_person_sha256 if use_stage2_for_session else "",
            garments=tuple(session_garments_list),
        )
    )

    return build_api_response(
        {
            "sessionId": session_id,
            "status": "QUEUED",
            "providerUsed": provider.provider_type,
            "providerDisplayBadge": initial_badge,
            "errorCode": None,
            "totalSteps": total_steps,
            "cacheHit": False,
            "resultUrl": None,
            "expiresAt": session_expires_at.isoformat(),
            "remainingQuota": quota_snap.remaining_quota,
        },
        request=request,
        status_code=status.HTTP_202_ACCEPTED,
    )


# =============================================================================
# 3. HTTP Polling Fallback (`GET /v1/tryon/sessions/{session_id}`)
# =============================================================================


@v1_router.get("/sessions/{session_id}")
async def get_session_status(
    session_id: str,
    request: Request,
) -> JSONResponse:
    settings, db, _, cache_quota, _, _, _ = _get_services(request)
    user_id, guest_session_id, client_ip, loyalty_tier, _ = extract_caller_context(request)
    is_privileged = is_privileged_tryon_caller(request, settings)

    sess_row, temp_img, result_row = await _load_owned_session_status_bundle(
        db,
        session_id=session_id,
        user_id=user_id,
        guest_session_id=guest_session_id,
        is_privileged=is_privileged,
        not_found_label="session",
    )
    assert sess_row is not None

    is_purged = bool(
        (result_row is not None and result_row.is_purged)
        or (temp_img is not None and temp_img.is_purged)
    )
    result_url: str | None = None
    expires_at_iso: str | None = None
    if result_row is not None:
        expires_at_iso = result_row.expires_at.isoformat()
        if sess_row.status == "COMPLETED" and not result_row.is_purged:
            result_url = result_image_url(session_id)
    elif temp_img is not None:
        expires_at_iso = temp_img.expires_at.isoformat()

    quota_snap = await cache_quota.get_dual_quota(
        user_id=user_id or sess_row.user_id,
        ip_address=client_ip,
        loyalty_tier=loyalty_tier,
    )

    return build_api_response(
        {
            "sessionId": sess_row.id,
            "userId": sess_row.user_id,
            "guestSessionId": sess_row.guest_session_id,
            "status": sess_row.status,
            "mode": sess_row.mode,
            "providerUsed": sess_row.provider_used,
            "providerDisplayBadge": (
                sess_row.provider_display_badge
                or get_provider_display_badge(sess_row.provider_used)
            ),
            "progressPct": sess_row.progress_pct,
            "stepOrder": sess_row.step_order,
            "totalSteps": sess_row.total_steps,
            "stepMessage": (
                "Ảnh đã được tự động xóa khỏi hệ thống sau 15 phút bảo mật."
                if is_purged
                else sess_row.step_message
            ),
            "resultUrl": result_url,
            "sanitizedMinioPresignedUrl": result_url,
            "errorCode": sess_row.error_code,
            "errorMessage": sess_row.error_message,
            "expiresAt": expires_at_iso,
            "purgeAt": expires_at_iso,
            "totalDurationMs": sess_row.total_duration_ms,
            "remainingQuota": quota_snap.remaining_quota,
            "isPurged": is_purged,
            "is_purged": is_purged,
            "createdAt": sess_row.created_at.isoformat(),
            "completedAt": sess_row.completed_at.isoformat() if sess_row.completed_at else None,
        },
        request=request,
    )


# =============================================================================
# 4. Bookmarks (Saved Try-On Looks, MAX 3 active per owner_key)
# =============================================================================


@v1_router.get("/bookmarks")
async def list_bookmarks(request: Request) -> JSONResponse:
    _, db, _, _, _, _, _ = _get_services(request)
    user_id, guest_session_id, _, _, owner_key = extract_caller_context(request)

    async with db.session() as db_sess:
        rows = (
            await db_sess.execute(
                select(SavedTryOnLook, TryOnResult)
                .outerjoin(TryOnResult, TryOnResult.session_id == SavedTryOnLook.session_id)
                .where(SavedTryOnLook.owner_key == owner_key)
                .order_by(desc(SavedTryOnLook.created_at))
            )
        ).all()

    items: list[dict[str, Any]] = []
    for look, result_row in rows:
        if result_row is not None and result_row.is_purged:
            continue
        items.append(
            {
                "id": look.id,
                "sessionId": look.session_id,
                "userId": user_id,
                "guestSessionId": guest_session_id,
                "upperSkuId": look.upper_sku_id,
                "lowerSkuId": look.lower_sku_id,
                "onePieceSkuId": look.one_piece_sku_id,
                "label": look.label,
                "resultUrl": result_image_url(look.session_id),
                "expiresAt": (
                    result_row.expires_at.isoformat() if result_row is not None else None
                ),
                "createdAt": look.created_at.isoformat(),
            }
        )

    return build_api_response(items, request=request)


@v1_router.post("/bookmarks")
async def create_bookmark(
    request: Request,
    body: CreateBookmarkRequestBody,
) -> JSONResponse:
    settings, db, _, _, _, _, _ = _get_services(request)
    user_id, guest_session_id, _, _, owner_key = extract_caller_context(request)
    is_privileged = is_privileged_tryon_caller(request, settings)

    async with db.session() as db_sess:
        sess_row = await db_sess.get(TryOnSession, body.session_id)
        if sess_row is None:
            raise TryOnApiError(
                status_code=status.HTTP_404_NOT_FOUND,
                code="NOT_FOUND",
                message=f"Try-on session '{body.session_id}' not found.",
            )
        # Shield 4: Enforce session ownership BEFORE creating bookmark or returning resultUrl
        PrivacyConsentAndRoomAuthGuard.assert_job_owner(
            job_user_id=sess_row.user_id,
            job_guest_session_id=sess_row.guest_session_id,
            caller_user_id=user_id,
            caller_guest_session_id=guest_session_id,
            is_privileged=is_privileged,
        )
        result_row = (
            await db_sess.execute(
                select(TryOnResult).where(TryOnResult.session_id == body.session_id)
            )
        ).scalar_one_or_none()
        if result_row is None or result_row.is_purged:
            raise TryOnApiError(
                status_code=status.HTTP_400_BAD_REQUEST,
                code="VALIDATION_ERROR",
                message="Try-on session has no active non-purged result to bookmark.",
            )

        active_count = (
            await db_sess.execute(
                select(func.count(SavedTryOnLook.id))
                .outerjoin(TryOnResult, TryOnResult.session_id == SavedTryOnLook.session_id)
                .where(
                    SavedTryOnLook.owner_key == owner_key,
                    (TryOnResult.is_purged.is_(False)) | (TryOnResult.id.is_(None)),
                )
            )
        ).scalar_one()

        if int(active_count) >= settings.tryon_max_bookmarks:
            raise TryOnApiError(
                status_code=status.HTTP_409_CONFLICT,
                code="BOOKMARK_LIMIT_EXCEEDED",
                message=(
                    f"Maximum of {settings.tryon_max_bookmarks} active saved try-on looks "
                    "reached. Delete an existing bookmark before saving a new one."
                ),
                details={
                    "maxBookmarks": settings.tryon_max_bookmarks,
                    "activeCount": int(active_count),
                },
            )

        now = utcnow()
        look = SavedTryOnLook(
            id=str(uuid4()),
            owner_key=owner_key,
            session_id=body.session_id,
            upper_sku_id=body.upper_sku_id,
            lower_sku_id=body.lower_sku_id,
            one_piece_sku_id=body.one_piece_sku_id,
            result_object_key=result_row.result_object_key,
            label=body.label.strip() if body.label else None,
            created_at=now,
        )
        db_sess.add(look)
        await db_sess.commit()

    return build_api_response(
        {
            "id": look.id,
            "sessionId": look.session_id,
            "userId": user_id,
            "guestSessionId": guest_session_id,
            "upperSkuId": look.upper_sku_id,
            "lowerSkuId": look.lower_sku_id,
            "onePieceSkuId": look.one_piece_sku_id,
            "label": look.label,
            "resultUrl": result_image_url(look.session_id),
            "expiresAt": result_row.expires_at.isoformat(),
            "createdAt": look.created_at.isoformat(),
        },
        request=request,
        status_code=status.HTTP_201_CREATED,
    )


@v1_router.delete("/bookmarks/{bookmark_id}")
async def delete_bookmark(
    bookmark_id: str,
    request: Request,
) -> JSONResponse:
    _, db, _, _, _, _, _ = _get_services(request)
    _, _, _, _, owner_key = extract_caller_context(request)

    async with db.session() as db_sess:
        look = await db_sess.get(SavedTryOnLook, bookmark_id)
        if look is None or look.owner_key != owner_key:
            raise TryOnApiError(
                status_code=status.HTTP_404_NOT_FOUND,
                code="NOT_FOUND",
                message=f"Saved try-on bookmark '{bookmark_id}' not found.",
            )
        await db_sess.delete(look)
        await db_sess.commit()

    return build_api_response(
        {"deleted": True, "id": bookmark_id},
        request=request,
    )


# =============================================================================
# 4B. Stage 2 Offline Multilayer Garment Parser & Stage 4 WebRTC Stream Offer
# =============================================================================


@v1_router.post("/garment/parse-multilayer")
async def parse_multilayer_garment(request: Request) -> JSONResponse:
    settings, _, _, _, _, _, _ = _get_services(request)
    cpu_sem = await _acquire_cpu_vision_slot(request, settings, "garment/parse-multilayer")
    try:
        return await _execute_parse_multilayer_garment(request)
    finally:
        cpu_sem.release()


async def _execute_parse_multilayer_garment(request: Request) -> JSONResponse:
    """
    Stage 2 Offline Multilayer Garment Parser:
    Accepts JSON `{ imageDataUrl?, imageUrl?, maxSuggestions?: 3 }` OR `multipart/form-data`.
    Enforces Zero-Trust Shields (Shield 2 Anti-SSRF for `imageUrl`, Shield 3 Magic Bytes & EXIF strip).
    Uses lazy-loaded `segformer_b2_clothes.onnx` + `segformer_b0_clothes.onnx` (CPU ONNX, ZERO torch,
    120s idle auto-unload) with OpenCV GrabCut fallback, and matches TryVibe catalog products.
    """
    settings, _, minio, _, _, _, _ = _get_services(request)
    content_type_hdr = (request.headers.get("content-type") or "").lower()
    raw_bytes: bytes | None = None
    max_suggestions = 3

    async def _fetch_validated_multilayer_url(candidate_url: str) -> bytes:
        local_bytes = resolve_local_storefront_asset_bytes(candidate_url)
        if local_bytes is not None:
            return local_bytes
        allowed_buckets = (settings.minio_bucket_garments, settings.minio_bucket_public)
        private_bucket = settings.minio_bucket_private_tryon
        if candidate_url.startswith("/storage/"):
            bucket, key = OutboundUrlAndSsrfGuard.validate_storage_proxy_garment_path(
                candidate_url,
                allowed_buckets=allowed_buckets,
                private_bucket=private_bucket,
            )
            if minio is not None:
                try:
                    data = await minio.get_object_bytes(bucket=bucket, key=key)
                    if data:
                        return data
                except Exception:
                    pass
            local_root = (REPO_ROOT / ".local-minio" / bucket).resolve()
            candidate_local = (local_root / key).resolve()
            if (
                candidate_local.is_relative_to(local_root)
                and candidate_local.is_file()
                and candidate_local.stat().st_size <= MAX_UPLOAD_BYTES
            ):
                return await asyncio.to_thread(candidate_local.read_bytes)
            raise TryOnApiError(
                status_code=status.HTTP_400_BAD_REQUEST,
                code="GARMENT_IMAGE_FETCH_FAILED",
                message="Không tìm thấy ảnh trang phục trong kho lưu trữ công khai.",
            )
        # SEC-COM-15: Validate garment URL & MinIO bucket allowlist BEFORE fetch, and disable unsafe redirects
        validated_url = OutboundUrlAndSsrfGuard.validate_garment_source_url(
            candidate_url,
            minio_endpoint_url=settings.minio_endpoint_url,
            allowed_minio_buckets=allowed_buckets,
            private_bucket=private_bucket,
        )
        return await OutboundUrlAndSsrfGuard.safe_fetch_bytes(
            validated_url,
            allow_configured_minio=True,
            minio_endpoint_url=settings.minio_endpoint_url,
            allowed_minio_buckets=allowed_buckets,
            private_bucket=private_bucket,
            max_bytes=MAX_UPLOAD_BYTES,
            max_redirects=0,
        )

    if "multipart/form-data" in content_type_hdr:
        _assert_content_length_within(
            request,
            MAX_UPLOAD_BYTES + MAX_MULTIPART_ENVELOPE_OVERHEAD_BYTES,
            limit_mb_label=MAX_UPLOAD_BYTES // (1024 * 1024),
        )
        form = await request.form()
        raw_b64 = ""
        raw_url = ""
        try:
            raw_max = form.get("maxSuggestions") or form.get("max_suggestions")
            if raw_max is not None and str(raw_max).strip():
                try:
                    max_suggestions = max(1, min(6, int(str(raw_max).strip())))
                except ValueError:
                    max_suggestions = 3
            uploaded = form.get("file") or form.get("image")
            if uploaded is not None and hasattr(uploaded, "read"):
                raw_bytes = await _read_upload_file_capped(uploaded, max_bytes=MAX_UPLOAD_BYTES)
            else:
                raw_b64 = str(form.get("imageDataUrl") or "").strip()
                raw_url = str(form.get("imageUrl") or "").strip()
        finally:
            await form.close()
        if raw_bytes is None:
            if raw_b64:
                raw_bytes = _decode_image_data_url(raw_b64)
            elif raw_url:
                try:
                    raw_bytes = await _fetch_validated_multilayer_url(raw_url)
                except httpx.HTTPError as exc:
                    raise TryOnApiError(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        code="GARMENT_IMAGE_FETCH_FAILED",
                        message=f"Không thể tải ảnh trang phục từ imageUrl ({exc.__class__.__name__}).",
                    ) from exc
    else:
        try:
            payload = await request.json()
        except Exception as exc:
            raise TryOnApiError(
                status_code=status.HTTP_400_BAD_REQUEST,
                code="VALIDATION_ERROR",
                message="Request body must be valid JSON or multipart/form-data.",
            ) from exc
        if not isinstance(payload, dict):
            raise TryOnApiError(
                status_code=status.HTTP_400_BAD_REQUEST,
                code="VALIDATION_ERROR",
                message="JSON body must be an object.",
            )
        raw_max = payload.get("maxSuggestions", payload.get("max_suggestions", 3))
        try:
            max_suggestions = max(1, min(6, int(raw_max)))
        except (TypeError, ValueError):
            max_suggestions = 3

        image_data_url = str(
            payload.get("imageDataUrl") or payload.get("image_data_url") or ""
        ).strip()
        image_url = str(
            payload.get("imageUrl") or payload.get("image_url") or ""
        ).strip()

        if image_data_url:
            raw_bytes = _decode_image_data_url(image_data_url)
        elif image_url:
            try:
                raw_bytes = await _fetch_validated_multilayer_url(image_url)
            except httpx.HTTPError as exc:
                raise TryOnApiError(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    code="GARMENT_IMAGE_FETCH_FAILED",
                    message=f"Không thể tải ảnh trang phục từ imageUrl ({exc.__class__.__name__}).",
                ) from exc

    if not raw_bytes:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message="Cần cung cấp imageDataUrl, imageUrl hoặc tệp ảnh multipart để tách lớp trang phục.",
        )

    # Shield 3: Strict Magic Bytes + 10 MB cap + Pillow structural integrity check
    MagicBytesAndPillowSanitizer.validate_magic_bytes_strict(
        raw_bytes,
        max_bytes=MAX_UPLOAD_BYTES,
    )

    parser: OfflineMultilayerGarmentParser | None = getattr(
        request.app.state, "multilayer_parser", None
    )
    if parser is None:
        parser = OfflineMultilayerGarmentParser(
            models_dir=settings.tryon_models_dir,
            catalog_url=settings.catalog_service_url,
            idle_unload_seconds=120.0,
        )
        request.app.state.multilayer_parser = parser

    result = await parser.parse_multilayer(
        raw_bytes,
        max_suggestions=max_suggestions,
    )
    return build_stage2_response(
        result.as_dict(),
        request=request,
        status_code=status.HTTP_200_OK,
    )


def _resolve_local_worker_garment_url(settings: Settings, worker_path: str) -> str:
    raw_endpoint = (settings.local_vton_endpoint or "").strip().rstrip("/")
    base_candidate = raw_endpoint or DEFAULT_LOCAL_WORKER_ORIGIN
    parsed = urlparse(base_candidate)
    if parsed.scheme and parsed.netloc:
        origin = f"{parsed.scheme}://{parsed.netloc}"
    else:
        origin = base_candidate
    target_url = f"{origin}{worker_path}"
    VerifiedEndpointAllowlist.validate_provider_endpoint(
        target_url,
        local_vton_endpoint=base_candidate,
    )
    return target_url


def _normalize_garment_route_slot(
    raw_slot: Any,
    *,
    required: bool,
) -> Literal["upper", "lower", "onePiece", "outerwear"] | None:
    if raw_slot is None:
        if not required:
            return None
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message="Thiếu trường 'slot' ('upper' | 'lower' | 'onePiece' | 'outerwear').",
        )
    if not isinstance(raw_slot, str):
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message="Trường 'slot' phải là chuỗi hợp lệ ('upper' | 'lower' | 'onePiece' | 'outerwear').",
        )
    cleaned = raw_slot.strip()
    if not cleaned:
        if not required:
            return None
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message="Trường 'slot' không được để trống.",
        )
    low = cleaned.lower().replace("-", "_")
    if low in ("upper", "top", "tops", "shirt", "blouse"):
        return "upper"
    if low in ("lower", "bottom", "bottoms", "pants", "trousers", "skirt"):
        return "lower"
    if low in ("onepiece", "one_piece", "overall", "dress", "ao_dai", "full"):
        return "onePiece"
    if low in ("outerwear", "jacket", "coat", "blazer", "cardigan"):
        return "outerwear"
    raise TryOnApiError(
        status_code=status.HTTP_400_BAD_REQUEST,
        code="VALIDATION_ERROR",
        message=f"Giá trị slot '{cleaned}' không hợp lệ ('upper' | 'lower' | 'onePiece' | 'outerwear').",
    )


async def _forward_worker_garment_json(
    *,
    settings: Settings,
    worker_path: str,
    worker_payload: dict[str, Any],
    timeout_seconds: float = 12.0,
) -> dict[str, Any]:
    target_url = _resolve_local_worker_garment_url(settings, worker_path)
    headers: dict[str, str] = {"Accept": "application/json"}
    worker_secret = (settings.local_vton_worker_secret or "").strip()
    if worker_secret:
        headers["X-TryOn-Worker-Secret"] = worker_secret

    try:
        async with httpx.AsyncClient(
            timeout=httpx.Timeout(timeout_seconds, connect=3.0)
        ) as client:
            resp = await client.post(target_url, json=worker_payload, headers=headers)
    except httpx.HTTPError as exc:
        raise TryOnApiError(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            code="LOCAL_VTON_WORKER_OFFLINE",
            message=(
                "Worker tách nền trang phục AI cục bộ (:4019) tạm thời chưa phản hồi. "
                "Vui lòng kiểm tra ai-tryon-worker đang chạy."
            ),
            details={"workerPath": worker_path, "reason": exc.__class__.__name__},
        ) from exc

    parsed_json: dict[str, Any] = {}
    if resp.content:
        try:
            candidate = resp.json()
            if isinstance(candidate, dict):
                parsed_json = candidate
        except Exception:
            parsed_json = {}

    if resp.status_code >= 400:
        err_obj = parsed_json.get("error") if isinstance(parsed_json.get("error"), dict) else {}
        err_code = str(
            parsed_json.get("code")
            or parsed_json.get("errorCode")
            or err_obj.get("code")
            or ("NO_GARMENT_DETECTED" if resp.status_code == 422 else "GARMENT_SCAN_FAILED")
        ).strip()
        err_msg = str(
            parsed_json.get("message")
            or err_obj.get("message")
            or f"Worker garment endpoint returned HTTP {resp.status_code}."
        ).strip()
        err_details = err_obj.get("details") if isinstance(err_obj.get("details"), dict) else None
        raise TryOnApiError(
            status_code=resp.status_code,
            code=err_code,
            message=err_msg,
            details=err_details,
        )

    return parsed_json


def _sanitize_garment_bounds(raw_bounds: Any) -> dict[str, float]:
    if not isinstance(raw_bounds, dict):
        return {"x0": 0.0, "y0": 0.0, "x1": 1.0, "y1": 1.0}
    try:
        x0 = float(np.clip(float(raw_bounds.get("x0", 0.0)), 0.0, 1.0))
        y0 = float(np.clip(float(raw_bounds.get("y0", 0.0)), 0.0, 1.0))
        x1 = float(np.clip(float(raw_bounds.get("x1", 1.0)), 0.0, 1.0))
        y1 = float(np.clip(float(raw_bounds.get("y1", 1.0)), 0.0, 1.0))
        return {
            "x0": round(x0, 4),
            "y0": round(y0, 4),
            "x1": round(x1, 4),
            "y1": round(y1, 4),
        }
    except (TypeError, ValueError):
        return {"x0": 0.0, "y0": 0.0, "x1": 1.0, "y1": 1.0}


async def _parse_json_validated_image_request(
    request: Request,
    *,
    max_bytes: int,
    missing_message: str,
) -> tuple[dict[str, Any], str, bytes]:
    try:
        payload = await request.json()
    except Exception as exc:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message="Request body must be valid JSON.",
        ) from exc
    if not isinstance(payload, dict):
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message="JSON body must be an object.",
        )
    raw_image_str = str(
        payload.get("imageBase64")
        or payload.get("image_b64")
        or payload.get("imageDataUrl")
        or payload.get("image_base64")
        or ""
    ).strip()
    if not raw_image_str:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message=missing_message,
        )
    raw_bytes = _decode_image_data_url(raw_image_str, max_bytes=max_bytes)
    MagicBytesAndPillowSanitizer.validate_magic_bytes_strict(raw_bytes, max_bytes=max_bytes)
    return payload, raw_image_str, raw_bytes


@v1_router.post("/garment/scan")
async def scan_garment_v1(request: Request) -> JSONResponse:
    settings, _, _, _, _, _, _ = _get_services(request)
    cpu_sem = await _acquire_cpu_vision_slot(request, settings, "garment/scan")
    try:
        return await _execute_scan_garment_v1(request, settings)
    finally:
        cpu_sem.release()


async def _execute_scan_garment_v1(request: Request, settings: Settings) -> JSONResponse:
    """Zero-PII RAM-only Camera Garment Scan-to-Wear proxy (`:4009` -> `:4019/worker/scan-garment`)."""
    payload, raw_image_str, raw_bytes = await _parse_json_validated_image_request(
        request,
        max_bytes=MAX_GARMENT_SCAN_BYTES,
        missing_message="Cần cung cấp trường ảnh 'imageBase64' (hoặc 'image_b64').",
    )
    raw_hint = payload.get("hintSlot") if "hintSlot" in payload else payload.get("hint_slot")
    hint_slot = _normalize_garment_route_slot(raw_hint, required=False)

    try:
        upstream_json = await _forward_worker_garment_json(
            settings=settings,
            worker_path="/worker/scan-garment",
            worker_payload={"image_b64": raw_image_str, "hint_slot": hint_slot},
        )
    except TryOnApiError as exc:
        if (
            exc.status_code == status.HTTP_503_SERVICE_UNAVAILABLE
            and getattr(settings, "in_process_cpu_engine_active", False)
        ):
            try:
                cpu_res = await asyncio.to_thread(scan_garment_in_ram, raw_bytes, hint_slot=hint_slot)
            except CpuNoGarmentDetectedError as no_garment_exc:
                raise TryOnApiError(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    code=no_garment_exc.code,
                    message=str(no_garment_exc),
                    details={"coverageRatio": no_garment_exc.coverage_ratio},
                ) from no_garment_exc
            return build_stage2_response(cpu_res, request=request, status_code=status.HTTP_200_OK)
        raise

    return build_stage2_response(
        {
            "garmentRgbaDataUrl": str(upstream_json.get("garment_rgba_data_url") or upstream_json.get("garmentRgbaDataUrl") or ""),
            "garmentStudioDataUrl": str(upstream_json.get("garment_studio_data_url") or upstream_json.get("garmentStudioDataUrl") or ""),
            "detectedSlot": str(upstream_json.get("detected_slot") or upstream_json.get("detectedSlot") or (hint_slot or "upper")),
            "sleeveStyle": str(upstream_json.get("sleeve_style") or upstream_json.get("sleeveStyle") or "short_sleeve"),
            "sharpnessScore": float(upstream_json.get("sharpness_score", upstream_json.get("sharpnessScore", 0.0))),
            "coverageRatio": float(upstream_json.get("coverage_ratio", upstream_json.get("coverageRatio", 0.0))),
            "garmentBounds": _sanitize_garment_bounds(upstream_json.get("garment_bounds") or upstream_json.get("garmentBounds")),
        },
        request=request,
        status_code=status.HTTP_200_OK,
    )


@v1_router.post("/garment/extract-fitted-layer")
async def extract_fitted_layer_v1(request: Request) -> JSONResponse:
    settings, _, _, _, _, _, _ = _get_services(request)
    cpu_sem = await _acquire_cpu_vision_slot(request, settings, "garment/extract-fitted-layer")
    try:
        return await _execute_extract_fitted_layer_v1(request, settings)
    finally:
        cpu_sem.release()


async def _execute_extract_fitted_layer_v1(request: Request, settings: Settings) -> JSONResponse:
    """Zero-PII RAM-only CatVTON Fitted RGBA Layer extractor proxy (`:4009` -> `:4019/worker/extract-fitted-layer`)."""
    payload, raw_image_str, raw_bytes = await _parse_json_validated_image_request(
        request,
        max_bytes=MAX_GARMENT_SCAN_BYTES,
        missing_message="Cần cung cấp trường ảnh 'imageBase64' (hoặc 'image_b64').",
    )
    target_slot = _normalize_garment_route_slot(payload.get("slot"), required=True)
    assert target_slot is not None

    try:
        upstream_json = await _forward_worker_garment_json(
            settings=settings,
            worker_path="/worker/extract-fitted-layer",
            worker_payload={"image_b64": raw_image_str, "slot": target_slot},
        )
    except TryOnApiError as exc:
        if (
            exc.status_code == status.HTTP_503_SERVICE_UNAVAILABLE
            and getattr(settings, "in_process_cpu_engine_active", False)
        ):
            cpu_res = await asyncio.to_thread(extract_fitted_layer_in_ram, raw_bytes, slot=target_slot)
            return build_stage2_response(cpu_res, request=request, status_code=status.HTTP_200_OK)
        raise

    return build_stage2_response(
        {
            "fittedRgbaDataUrl": str(upstream_json.get("fitted_rgba_data_url") or upstream_json.get("fittedRgbaDataUrl") or ""),
            "detectedSlot": str(upstream_json.get("detected_slot") or upstream_json.get("detectedSlot") or target_slot),
            "sleeveStyle": str(upstream_json.get("sleeve_style") or upstream_json.get("sleeveStyle") or "short_sleeve"),
            "coverageRatio": float(upstream_json.get("coverage_ratio", upstream_json.get("coverageRatio", 0.0))),
            "garmentBounds": _sanitize_garment_bounds(upstream_json.get("garment_bounds") or upstream_json.get("garmentBounds")),
        },
        request=request,
        status_code=status.HTTP_200_OK,
    )


ANIMATE_STILL_ALLOWED_PRESETS: frozenset[str] = frozenset(
    {"editorial_sway", "runway_zoom", "gentle_breeze", "depth_orbit"}
)
ANIMATE_STILL_TIMEOUT_SECONDS = 45.0
ANIMATE_STILL_CLOUD_I2V_TIMEOUT_SECONDS = 90.0
ANIMATE_STILL_ALLOWED_MODES: frozenset[str] = frozenset(
    {"offline_2_5d", "cloud_i2v", "auto"}
)
ANIMATE_STILL_DEFAULT_MOTION_PROMPT = "subtle runway turn and natural fabric sway"
ANIMATE_STILL_MAX_MOTION_PROMPT_CHARS = 240


def _normalize_animate_still_mode(
    raw: Any,
) -> Literal["offline_2_5d", "cloud_i2v", "auto"]:
    if raw is None:
        return "offline_2_5d"
    if not isinstance(raw, str):
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message="Trường 'mode' phải là chuỗi hợp lệ ('offline_2_5d' | 'cloud_i2v' | 'auto').",
        )
    cleaned = raw.strip().lower().replace("-", "_")
    if not cleaned:
        return "offline_2_5d"
    if cleaned not in ANIMATE_STILL_ALLOWED_MODES:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message=(
                f"Chế độ mode '{raw}' không hợp lệ "
                "('offline_2_5d' | 'cloud_i2v' | 'auto')."
            ),
        )
    return cleaned  # type: ignore[return-value]


def _normalize_animate_still_motion_prompt(raw: Any) -> str:
    if raw is None:
        return ANIMATE_STILL_DEFAULT_MOTION_PROMPT
    if not isinstance(raw, str):
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message="Trường 'motionPrompt' phải là chuỗi văn bản hợp lệ.",
        )
    cleaned = raw.strip()
    if not cleaned:
        return ANIMATE_STILL_DEFAULT_MOTION_PROMPT
    if len(cleaned) > ANIMATE_STILL_MAX_MOTION_PROMPT_CHARS:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message=f"Trường 'motionPrompt' tối đa {ANIMATE_STILL_MAX_MOTION_PROMPT_CHARS} ký tự.",
        )
    return cleaned


def _resolve_remote_cloud_i2v_animate_url(settings: Settings) -> str:
    raw_url = (getattr(settings, "remote_stream_vton_url", "") or "").strip()
    if not raw_url:
        raise TryOnApiError(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            code="REMOTE_STREAM_GPU_REQUIRED",
            message=(
                "Chưa cấu hình REMOTE_STREAM_VTON_URL cho tính năng Video AI Thật (Cloud 0đ). "
                "Bạn có thể sử dụng chế độ 2.5D Offline (0đ) ngay bên cạnh."
            ),
            details={"fallbackMode": "OFFLINE_2_5D_LOOKBOOK_REEL"},
        )
    try:
        origin = validate_remote_video_worker_url(
            raw_url,
            configured_remote_url=raw_url,
        )
    except SsrfUrlBlockedError as exc:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="SSRF_URL_BLOCKED",
            message=str(exc),
        ) from exc
    return f"{origin}/v1/video-vton/animate-still"


async def _forward_animate_still_to_cloud_i2v(
    *,
    settings: Settings,
    raw_image_str: str,
    cloth_type: str,
    preset: str,
    motion_prompt: str,
    duration_seconds: float,
    fps: int,
    output_format: str,
) -> dict[str, Any]:
    target_url = _resolve_remote_cloud_i2v_animate_url(settings)
    headers: dict[str, str] = {"Accept": "application/json"}
    remote_secret = (getattr(settings, "remote_stream_vton_secret", "") or "").strip()
    if remote_secret:
        headers["X-TryOn-Worker-Secret"] = remote_secret

    cloud_payload = {
        "imageBase64": raw_image_str,
        "clothType": cloth_type,
        "motionPrompt": motion_prompt,
        "durationSeconds": round(duration_seconds, 2),
        "fps": fps,
        "outputFormat": output_format,
    }

    try:
        async with httpx.AsyncClient(
            timeout=httpx.Timeout(ANIMATE_STILL_CLOUD_I2V_TIMEOUT_SECONDS, connect=5.0)
        ) as client:
            resp = await client.post(
                target_url,
                json=cloud_payload,
                headers=headers,
                follow_redirects=False,
            )
    except httpx.TimeoutException as exc:
        raise TryOnApiError(
            status_code=status.HTTP_504_GATEWAY_TIMEOUT,
            code="REMOTE_VIDEO_WORKER_TIMEOUT",
            message="Máy chủ Cloud GPU I2V (:4029) phản hồi quá thời gian chờ 90 giây.",
            details={"fallbackMode": "OFFLINE_2_5D_LOOKBOOK_REEL"},
        ) from exc
    except httpx.HTTPError as exc:
        raise TryOnApiError(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            code="REMOTE_STREAM_GPU_REQUIRED",
            message=(
                "Không thể kết nối máy chủ Cloud GPU Video I2V (:4029). "
                "Bạn có thể sử dụng chế độ 2.5D Offline (0đ) ngay bên cạnh."
            ),
            details={
                "reason": exc.__class__.__name__,
                "fallbackMode": "OFFLINE_2_5D_LOOKBOOK_REEL",
            },
        ) from exc

    if resp.status_code in (301, 302, 303, 307, 308):
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="SSRF_URL_BLOCKED",
            message="Blocked unexpected HTTP redirect from remote Cloud I2V worker endpoint.",
        )

    parsed_json: dict[str, Any] = {}
    if resp.content:
        try:
            candidate = resp.json()
            if isinstance(candidate, dict):
                parsed_json = candidate
        except Exception:
            parsed_json = {}

    if resp.status_code >= 400:
        err_obj = parsed_json.get("error") if isinstance(parsed_json.get("error"), dict) else {}
        err_code = str(
            parsed_json.get("code")
            or parsed_json.get("errorCode")
            or err_obj.get("code")
            or (
                "REMOTE_STREAM_GPU_REQUIRED"
                if resp.status_code == status.HTTP_503_SERVICE_UNAVAILABLE
                else "CLOUD_I2V_FAILED"
            )
        ).strip()
        raw_err_msg = str(
            parsed_json.get("message")
            or parsed_json.get("detail")
            or err_obj.get("message")
            or f"Cloud I2V worker returned HTTP {resp.status_code}."
        ).strip()
        safe_msg = raw_err_msg.replace(remote_secret, "[REDACTED]") if remote_secret else raw_err_msg
        err_details = dict(err_obj.get("details")) if isinstance(err_obj.get("details"), dict) else {}
        for extra_k in ("missingWeights", "downloadGuide", "gpuName", "vramTotalMb", "minVramGb"):
            if extra_k in parsed_json and extra_k not in err_details:
                err_details[extra_k] = parsed_json[extra_k]
        err_details.setdefault("fallbackMode", "OFFLINE_2_5D_LOOKBOOK_REEL")
        raise TryOnApiError(
            status_code=resp.status_code,
            code=err_code,
            message=safe_msg,
            details=err_details or None,
        )

    motion_data_url = str(
        parsed_json.get("motionDataUrl")
        or parsed_json.get("motion_data_url")
        or ""
    ).strip()
    if not (motion_data_url.startswith("data:video/") or motion_data_url.startswith("data:image/")):
        raise TryOnApiError(
            status_code=status.HTTP_502_BAD_GATEWAY,
            code="ANIMATE_STILL_INVALID_OUTPUT",
            message="Máy chủ Cloud GPU I2V trả về dữ liệu video không hợp lệ.",
        )

    content_type = str(
        parsed_json.get("contentType")
        or ("video/mp4" if motion_data_url.startswith("data:video/") else "image/webp")
    )
    resolved_fmt = str(
        parsed_json.get("format")
        or ("mp4" if content_type.startswith("video/") else "webp")
    )
    engine_name = str(parsed_json.get("engine") or "CLOUD_NEURAL_I2V_SVD_XT")
    return {
        "ok": True,
        "motionDataUrl": motion_data_url,
        "contentType": content_type,
        "format": resolved_fmt,
        "width": int(parsed_json.get("width") or 0),
        "height": int(parsed_json.get("height") or 0),
        "frameCount": int(parsed_json.get("frameCount") or 0),
        "fps": int(parsed_json.get("fps") or fps),
        "durationSeconds": float(parsed_json.get("durationSeconds") or duration_seconds),
        "preset": preset,
        "engine": engine_name,
        "depthBackend": engine_name,
        "mode": "cloud_i2v",
        "latencyMs": int(parsed_json.get("latencyMs") or 0),
        "vramPeakMb": int(parsed_json.get("vramPeakMb") or 0),
        "zeroPiiRamOnly": True,
    }


def _normalize_animate_still_cloth_type(
    raw: Any,
) -> Literal["upper", "lower", "overall", "outerwear", "ao_dai"]:
    if raw is None:
        return "upper"
    if not isinstance(raw, str):
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message="Trường 'clothType' phải là chuỗi hợp lệ ('upper' | 'lower' | 'overall' | 'outerwear' | 'ao_dai').",
        )
    cleaned = raw.strip()
    if not cleaned:
        return "upper"
    low = cleaned.lower().replace("-", "_")
    if low in ("upper", "top", "tops", "shirt", "blouse"):
        return "upper"
    if low in ("lower", "bottom", "bottoms", "pants", "trousers", "skirt"):
        return "lower"
    if low in ("overall", "onepiece", "one_piece", "dress", "full"):
        return "overall"
    if low in ("outerwear", "jacket", "coat", "blazer", "cardigan"):
        return "outerwear"
    if low in ("ao_dai", "aodai"):
        return "ao_dai"
    raise TryOnApiError(
        status_code=status.HTTP_400_BAD_REQUEST,
        code="VALIDATION_ERROR",
        message=(
            f"Giá trị clothType '{cleaned}' không hợp lệ "
            "('upper' | 'lower' | 'overall' | 'outerwear' | 'ao_dai')."
        ),
    )


def _normalize_animate_still_preset(
    raw: Any,
) -> Literal["editorial_sway", "runway_zoom", "gentle_breeze", "depth_orbit"]:
    if raw is None:
        return "editorial_sway"
    if not isinstance(raw, str):
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message=(
                "Trường 'preset' phải là chuỗi hợp lệ "
                "('editorial_sway' | 'runway_zoom' | 'gentle_breeze' | 'depth_orbit')."
            ),
        )
    cleaned = raw.strip().lower().replace("-", "_")
    if not cleaned:
        return "editorial_sway"
    if cleaned not in ANIMATE_STILL_ALLOWED_PRESETS:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message=(
                f"Preset '{raw}' không nằm trong danh sách cho phép "
                "('editorial_sway' | 'runway_zoom' | 'gentle_breeze' | 'depth_orbit')."
            ),
        )
    return cleaned  # type: ignore[return-value]


def _resolve_local_worker_animate_url(settings: Settings) -> str:
    raw_endpoint = (settings.local_vton_endpoint or "").strip().rstrip("/")
    if not raw_endpoint:
        raise TryOnApiError(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            code="LOCAL_VTON_UNAVAILABLE",
            message="Chưa cấu hình LOCAL_VTON_ENDPOINT cho tính năng Ảnh Động 2.5D Offline.",
        )
    parsed = urlparse(raw_endpoint)
    if parsed.scheme and parsed.netloc:
        origin = f"{parsed.scheme}://{parsed.netloc}"
    else:
        origin = raw_endpoint
    target_url = f"{origin}/v1/tryon/animate-still"
    VerifiedEndpointAllowlist.validate_provider_endpoint(
        target_url,
        local_vton_endpoint=raw_endpoint,
    )
    return target_url


_CPU_VISION_MAX_CONCURRENCY = 4
_CPU_VISION_SEMAPHORE = asyncio.Semaphore(_CPU_VISION_MAX_CONCURRENCY)


def _get_cpu_vision_semaphore(request: Request) -> asyncio.Semaphore:
    sem = getattr(request.app.state, "cpu_vision_semaphore", None)
    if sem is None:
        sem = asyncio.Semaphore(_CPU_VISION_MAX_CONCURRENCY)
        request.app.state.cpu_vision_semaphore = sem
    return sem


async def _acquire_cpu_vision_slot(
    request: Request,
    _settings: Settings,
    endpoint_label: str,
) -> asyncio.Semaphore:
    sem = _get_cpu_vision_semaphore(request)
    try:
        await asyncio.wait_for(sem.acquire(), timeout=0.05)
    except (asyncio.TimeoutError, TimeoutError) as exc:
        raise TryOnApiError(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            code="RATE_LIMITED",
            message=(
                f"Hệ thống xử lý thị giác AI đang bận ({endpoint_label}). "
                "Vui lòng thử lại sau vài giây."
            ),
            details={"endpoint": endpoint_label, "retryAfterSeconds": 2},
        ) from exc
    return sem


def _get_heavy_endpoint_semaphore(request: Request, settings: Settings) -> asyncio.Semaphore:
    sem = getattr(request.app.state, "heavy_endpoint_semaphore", None)
    if sem is None:
        limit = max(1, int(getattr(settings, "tryon_heavy_endpoint_max_concurrency", 2)))
        sem = asyncio.Semaphore(limit)
        request.app.state.heavy_endpoint_semaphore = sem
    return sem


async def _acquire_heavy_endpoint_slot(
    request: Request,
    settings: Settings,
    endpoint_label: str,
) -> asyncio.Semaphore:
    sem = _get_heavy_endpoint_semaphore(request, settings)
    try:
        await asyncio.wait_for(sem.acquire(), timeout=0.05)
    except (asyncio.TimeoutError, TimeoutError) as exc:
        raise TryOnApiError(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            code="RATE_LIMITED",
            message=(
                f"Hệ thống xử lý AI đang bận ({endpoint_label}). "
                "Vui lòng thử lại sau vài giây."
            ),
            details={"endpoint": endpoint_label, "retryAfterSeconds": 3},
        ) from exc
    return sem


@v1_router.post("/animate-still")
async def animate_still_v1(request: Request) -> JSONResponse:
    """
    Stage 2A + 2B Hybrid Zero-PII RAM-only Motion Reel & Cloud Neural I2V Proxy:
      - `mode="offline_2_5d"` (default — 100% backward-compatible with Stage 2A callers):
        proxies strictly in RAM to local worker `:4019/v1/tryon/animate-still` (45s timeout).
      - `mode="cloud_i2v"`: proxies strictly in RAM to SSRF-verified remote Cloud GPU worker
        `{REMOTE_STREAM_VTON_URL}/v1/video-vton/animate-still` with `X-TryOn-Worker-Secret`
        (90s timeout, honest 503 if VRAM/weights missing — ZERO fake 2D overlay!).
      - `mode="auto"`: attempts remote Cloud GPU I2V when configured & healthy (`cloudI2vReady`),
        otherwise seamlessly falls back to local Offline 2A (`OFFLINE_2_5D_LOOKBOOK_REEL`).
    """
    settings, _, _, _, _, _, _ = _get_services(request)
    heavy_sem = await _acquire_heavy_endpoint_slot(request, settings, "animate-still")
    try:
        return await _execute_animate_still_v1(request, settings)
    finally:
        heavy_sem.release()


async def _execute_animate_still_v1(request: Request, settings: Settings) -> JSONResponse:
    payload, raw_image_str, raw_bytes = await _parse_json_validated_image_request(
        request,
        max_bytes=MAX_UPLOAD_BYTES,
        missing_message="Cần cung cấp trường ảnh 'imageBase64' hợp lệ để tạo Ảnh Động 2.5D.",
    )

    mode = _normalize_animate_still_mode(payload.get("mode"))
    motion_prompt = _normalize_animate_still_motion_prompt(
        payload.get("motionPrompt")
        if "motionPrompt" in payload
        else payload.get("motion_prompt")
    )
    cloth_type = _normalize_animate_still_cloth_type(
        payload.get("clothType") if "clothType" in payload else payload.get("cloth_type")
    )
    preset = _normalize_animate_still_preset(payload.get("preset"))

    raw_duration = (
        payload.get("durationSeconds")
        if "durationSeconds" in payload
        else payload.get("duration_seconds")
    )
    try:
        duration_seconds = float(raw_duration) if raw_duration is not None else 3.0
    except (TypeError, ValueError) as exc:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message="Trường 'durationSeconds' phải là số hợp lệ trong khoảng 1.5..5.0 giây.",
        ) from exc
    if not (1.5 <= duration_seconds <= 5.0):
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message="Trường 'durationSeconds' phải nằm trong khoảng 1.5..5.0 giây.",
        )

    raw_fps = payload.get("fps")
    default_fps = 12 if mode == "cloud_i2v" else 18
    min_fps = 6
    max_fps = 30
    try:
        fps = int(raw_fps) if raw_fps is not None else default_fps
    except (TypeError, ValueError) as exc:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message=f"Trường 'fps' phải là số nguyên trong khoảng {min_fps}..{max_fps}.",
        ) from exc
    if not (min_fps <= fps <= max_fps):
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message=f"Trường 'fps' phải nằm trong khoảng {min_fps}..{max_fps}.",
        )

    raw_format = (
        payload.get("outputFormat")
        if "outputFormat" in payload
        else payload.get("output_format")
    )
    default_fmt = "mp4" if mode == "cloud_i2v" else "webp"
    output_format = str(raw_format if raw_format is not None else default_fmt).strip().lower() or default_fmt
    if mode == "offline_2_5d":
        if output_format != "webp":
            raise TryOnApiError(
                status_code=status.HTTP_400_BAD_REQUEST,
                code="VALIDATION_ERROR",
                message="Chỉ hỗ trợ định dạng outputFormat='webp' cho Ảnh Động 2.5D Offline.",
            )
    else:
        if output_format not in ("mp4", "webp"):
            raise TryOnApiError(
                status_code=status.HTTP_400_BAD_REQUEST,
                code="VALIDATION_ERROR",
                message="Chỉ hỗ trợ outputFormat='mp4' hoặc 'webp' cho Cloud Neural I2V.",
            )

    # 1) Explicit Cloud Neural I2V mode (`mode == "cloud_i2v"`)
    if mode == "cloud_i2v":
        cloud_mapped = await _forward_animate_still_to_cloud_i2v(
            settings=settings,
            raw_image_str=raw_image_str,
            cloth_type=cloth_type,
            preset=preset,
            motion_prompt=motion_prompt,
            duration_seconds=duration_seconds,
            fps=fps,
            output_format=output_format,
        )
        return build_stage2_response(
            cloud_mapped,
            request=request,
            status_code=status.HTTP_200_OK,
        )

    # 2) Auto Hybrid mode (`mode == "auto"`): try Cloud I2V if configured & healthy, else fall back to Offline 2A
    fallback_from_cloud = False
    if mode == "auto":
        has_remote = bool((getattr(settings, "remote_stream_vton_url", "") or "").strip())
        if has_remote:
            injected_remote = getattr(request.app.state, "remote_video_worker_client", None)
            remote_health = await probe_remote_video_worker_health(
                settings,
                remote_client=injected_remote,
            )
            if remote_health.get("cloudI2vReady"):
                try:
                    cloud_fps = int(raw_fps) if raw_fps is not None else 12
                    cloud_fmt = (
                        str(raw_format).strip().lower()
                        if raw_format is not None and str(raw_format).strip()
                        else "mp4"
                    )
                    cloud_mapped = await _forward_animate_still_to_cloud_i2v(
                        settings=settings,
                        raw_image_str=raw_image_str,
                        cloth_type=cloth_type,
                        preset=preset,
                        motion_prompt=motion_prompt,
                        duration_seconds=duration_seconds,
                        fps=cloud_fps,
                        output_format=cloud_fmt,
                    )
                    return build_stage2_response(
                        cloud_mapped,
                        request=request,
                        status_code=status.HTTP_200_OK,
                    )
                except TryOnApiError as exc:
                    if exc.status_code not in (
                        status.HTTP_503_SERVICE_UNAVAILABLE,
                        status.HTTP_504_GATEWAY_TIMEOUT,
                    ):
                        raise
                    fallback_from_cloud = True
            else:
                fallback_from_cloud = True
        else:
            fallback_from_cloud = True

    # 3) Local Offline 2.5D/3D Lookbook Reel (`:4019/v1/tryon/animate-still`, with in-process macOS ONNX CPU fallback)
    offline_fps = max(6, min(30, fps if raw_fps is not None else 18))
    cpu_engine_active = bool(getattr(settings, "in_process_cpu_engine_active", False))

    try:
        target_url = _resolve_local_worker_animate_url(settings)
    except TryOnApiError:
        if cpu_engine_active:
            cpu_motion = await asyncio.to_thread(
                animate_still_in_ram,
                raw_bytes,
                cloth_type=cloth_type,
                preset=preset,
                duration_seconds=duration_seconds,
                fps=offline_fps,
            )
            if fallback_from_cloud:
                cpu_motion["fallbackFrom"] = "cloud_i2v"
            return build_stage2_response(
                cpu_motion,
                request=request,
                status_code=status.HTTP_200_OK,
            )
        raise

    headers: dict[str, str] = {"Accept": "application/json"}
    worker_secret = (settings.local_vton_worker_secret or "").strip()
    if worker_secret:
        headers["X-TryOn-Worker-Secret"] = worker_secret

    worker_payload = {
        "imageBase64": raw_image_str,
        "clothType": cloth_type,
        "preset": preset,
        "durationSeconds": round(duration_seconds, 2),
        "fps": offline_fps,
        "outputFormat": "webp",
    }

    try:
        async with _acquire_p1_gpu_slot(request):
            async with httpx.AsyncClient(
                timeout=httpx.Timeout(
                    ANIMATE_STILL_TIMEOUT_SECONDS,
                    connect=0.6 if cpu_engine_active else 4.0,
                )
            ) as client:
                resp = await client.post(target_url, json=worker_payload, headers=headers)
    except httpx.HTTPError as exc:
        if cpu_engine_active:
            cpu_motion = await asyncio.to_thread(
                animate_still_in_ram,
                raw_bytes,
                cloth_type=cloth_type,
                preset=preset,
                duration_seconds=duration_seconds,
                fps=offline_fps,
            )
            if fallback_from_cloud:
                cpu_motion["fallbackFrom"] = "cloud_i2v"
            return build_stage2_response(
                cpu_motion,
                request=request,
                status_code=status.HTTP_200_OK,
            )
        raise TryOnApiError(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            code="LOCAL_VTON_UNAVAILABLE",
            message=(
                "Worker Ảnh Động 2.5D Offline (:4019) hiện chưa phản hồi. "
                "Vui lòng kiểm tra ai-tryon-worker đang hoạt động."
            ),
            details={"reason": exc.__class__.__name__},
        ) from exc

    parsed_json: dict[str, Any] = {}
    if resp.content:
        try:
            candidate = resp.json()
            if isinstance(candidate, dict):
                parsed_json = candidate
        except Exception:
            parsed_json = {}

    if resp.status_code >= 400:
        err_obj = parsed_json.get("error") if isinstance(parsed_json.get("error"), dict) else {}
        err_code = str(
            parsed_json.get("code")
            or parsed_json.get("errorCode")
            or err_obj.get("code")
            or (
                "LOCAL_VTON_UNAVAILABLE"
                if resp.status_code == status.HTTP_503_SERVICE_UNAVAILABLE
                else "ANIMATE_STILL_FAILED"
            )
        ).strip()
        err_msg = str(
            parsed_json.get("message")
            or parsed_json.get("detail")
            or err_obj.get("message")
            or f"Worker animate-still returned HTTP {resp.status_code}."
        ).strip()
        err_details = err_obj.get("details") if isinstance(err_obj.get("details"), dict) else None
        raise TryOnApiError(
            status_code=resp.status_code,
            code=err_code,
            message=err_msg,
            details=err_details,
        )

    motion_data_url = str(
        parsed_json.get("motionDataUrl")
        or parsed_json.get("motion_data_url")
        or ""
    ).strip()
    if not motion_data_url.startswith("data:image/"):
        raise TryOnApiError(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            code="ANIMATE_STILL_INVALID_OUTPUT",
            message="Worker Ảnh Động 2.5D trả về dữ liệu không hợp lệ.",
        )

    mapped: dict[str, Any] = {
        "ok": True,
        "motionDataUrl": motion_data_url,
        "contentType": str(parsed_json.get("contentType") or "image/webp"),
        "format": str(parsed_json.get("format") or "webp"),
        "width": int(parsed_json.get("width") or 0),
        "height": int(parsed_json.get("height") or 0),
        "frameCount": int(parsed_json.get("frameCount") or 0),
        "fps": int(parsed_json.get("fps") or offline_fps),
        "durationSeconds": float(parsed_json.get("durationSeconds") or duration_seconds),
        "preset": str(parsed_json.get("preset") or preset),
        "depthBackend": str(parsed_json.get("depthBackend") or "segformer_silhouette_2_5d"),
        "engine": str(parsed_json.get("engine") or "OFFLINE_2_5D_LOOKBOOK_REEL"),
        "mode": "offline_2_5d",
        "latencyMs": int(parsed_json.get("latencyMs") or 0),
        "zeroPiiRamOnly": True,
    }
    if isinstance(parsed_json.get("depthMapDataUrl"), str) and parsed_json["depthMapDataUrl"].startswith("data:image/"):
        mapped["depthMapDataUrl"] = parsed_json["depthMapDataUrl"]
    if isinstance(parsed_json.get("clothMaskDataUrl"), str) and parsed_json["clothMaskDataUrl"].startswith("data:image/"):
        mapped["clothMaskDataUrl"] = parsed_json["clothMaskDataUrl"]
    if isinstance(parsed_json.get("personMaskDataUrl"), str) and parsed_json["personMaskDataUrl"].startswith("data:image/"):
        mapped["personMaskDataUrl"] = parsed_json["personMaskDataUrl"]
    if fallback_from_cloud:
        mapped["fallbackFrom"] = "cloud_i2v"
    return build_stage2_response(
        mapped,
        request=request,
        status_code=status.HTTP_200_OK,
    )



def _resolve_local_worker_depth_map_url(settings: Settings) -> str:
    raw_endpoint = (settings.local_vton_endpoint or "").strip().rstrip("/")
    if not raw_endpoint:
        return ""
    parsed = urlparse(raw_endpoint)
    origin = f"{parsed.scheme}://{parsed.netloc}" if (parsed.scheme and parsed.netloc) else raw_endpoint
    target_url = f"{origin}/v1/tryon/depth-map"
    VerifiedEndpointAllowlist.validate_provider_endpoint(
        target_url,
        local_vton_endpoint=raw_endpoint,
    )
    return target_url


@v1_router.post("/live-garment-rig")
async def extract_live_garment_rig_v1(
    request: Request,
    body: LiveGarmentRigRequestBody,
) -> JSONResponse:
    settings, _, _, _, _, _, _ = _get_services(request)
    cpu_sem = await _acquire_cpu_vision_slot(request, settings, "live-garment-rig")
    try:
        return await _execute_extract_live_garment_rig_v1(request, body)
    finally:
        cpu_sem.release()


async def _execute_extract_live_garment_rig_v1(
    request: Request,
    body: LiveGarmentRigRequestBody,
) -> JSONResponse:
    """
    Zero-PII RAM-only Live 60 FPS Garment Anchor Rig endpoint (`POST /v1/tryon/live-garment-rig`).
    Accepts 1..3 garments via `garmentImageUrl` (safe `/storage/...`, `/images/...`, `https://`,
    public MinIO) and/or inline `garmentRgbaDataUrl`/`garmentBase64`, plus optional
    `ambientFrameBase64`. Enforces SSRF/bucket guards & SEC-COM-05 pixel cap, writes 0 files
    to disk or MinIO, and returns Z-ordered 768x1024 EXIF-free RGBA cutouts + normalized rigs.
    """
    settings, _, minio, _, _, worker, _ = _get_services(request)

    ambient_bytes: bytes | None = None
    if body.ambient_frame_base64 and body.ambient_frame_base64.strip():
        if body.privacy_consent is False:
            PrivacyConsentAndRoomAuthGuard.require_privacy_consent(body.privacy_consent)
        ambient_bytes = _decode_image_data_url(
            body.ambient_frame_base64,
            max_bytes=MAX_UPLOAD_BYTES,
        )
        MagicBytesAndPillowSanitizer.validate_magic_bytes_strict(
            ambient_bytes,
            max_bytes=MAX_UPLOAD_BYTES,
        )

    storefront_url = (
        getattr(settings, "storefront_url", None) or "http://127.0.0.1:3000"
    )
    resolved_garments: list[dict[str, Any]] = []

    for g in body.garments[:3]:
        g_url = (g.garment_image_url or "").strip()
        g_inline = (g.garment_rgba_data_url or "").strip()
        inline_is_data_uri = g_inline.lower().startswith("data:")

        candidate_urls: list[str] = []
        if g_inline and not inline_is_data_uri:
            candidate_urls.append(g_inline)
        if g_url and g_url not in candidate_urls:
            candidate_urls.append(g_url)

        for cand_url in candidate_urls:
            OutboundUrlAndSsrfGuard.validate_garment_source_url(
                cand_url,
                minio_endpoint_url=settings.minio_endpoint_url,
                allowed_minio_buckets=(minio.garments_bucket, minio.public_bucket),
                private_bucket=minio.private_bucket,
            )

        g_bytes: bytes | None = None
        if inline_is_data_uri:
            g_bytes = _decode_image_data_url(g_inline, max_bytes=MAX_UPLOAD_BYTES)
        for cand_url in candidate_urls:
            if g_bytes:
                break
            g_bytes = await worker._fetch_url_or_minio_bytes(
                cand_url,
                storefront_url=storefront_url,
            )
        if not g_bytes and g.product_id.strip():
            fetched_b, _, _ = await worker._resolve_garment_image(
                g.product_id.strip(),
                g.variant_id.strip() or None,
            )
            g_bytes = fetched_b

        if not g_bytes:
            continue

        # SEC-COM-05: Strict Magic Bytes + 10 MB + Pillow header-only pixel cap BEFORE decode
        MagicBytesAndPillowSanitizer.validate_magic_bytes_strict(
            g_bytes,
            max_bytes=MAX_UPLOAD_BYTES,
        )
        g_pid = g.product_id.strip()
        g_slot = normalize_garment_slot(g.slot)
        if hasattr(worker, "reconcile_catalog_garment_slot"):
            g_slot, _ = await worker.reconcile_catalog_garment_slot(g_pid, g_slot, None)
        resolved_garments.append(
            {
                "productId": g_pid,
                "variantId": g.variant_id.strip(),
                "slot": g_slot,
                "name": g.name.strip() or g_pid,
                "colorHex": g.color_hex.strip() if g.color_hex else None,
                "colorName": g.color_name.strip() if g.color_name else None,
                "garment_bytes": g_bytes,
            }
        )

    if not resolved_garments:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message="Không thể tải dữ liệu ảnh trang phục hợp lệ để dựng Garment Anchor Rig 60 FPS.",
        )

    result = await asyncio.to_thread(
        extract_live_garment_rig_in_ram,
        garments=resolved_garments,
        ambient_sample_bytes=ambient_bytes,
    )
    return build_stage2_response(
        result,
        request=request,
        status_code=status.HTTP_200_OK,
    )


@v1_router.post("/depth-map")
async def estimate_depth_map_v1(request: Request) -> JSONResponse:
    settings, _, _, _, _, _, _ = _get_services(request)
    cpu_sem = await _acquire_cpu_vision_slot(request, settings, "depth-map")
    try:
        return await _execute_estimate_depth_map_v1(request)
    finally:
        cpu_sem.release()


async def _execute_estimate_depth_map_v1(request: Request) -> JSONResponse:
    """
    Zero-PII RAM-only 3D Depth-Anything-V2 + SegFormer-B2 Cloth/Person Mask API
    (`POST /v1/tryon/depth-map`).
    Enforces Magic Bytes + SEC-COM-05 pixel cap, writes 0 files to disk or MinIO, forwards to
    `:4019/v1/tryon/depth-map` when `:4019` is online, or computes directly in `:4009` via
    CoreML/CPU ONNX `depth_anything_v2_vits.onnx` + `segformer_b2_clothes.onnx`.
    """
    settings, _, _, _, provider, _, _ = _get_services(request)
    payload, raw_image_str, raw_bytes = await _parse_json_validated_image_request(
        request,
        max_bytes=MAX_UPLOAD_BYTES,
        missing_message="Cần cung cấp trường ảnh 'imageBase64' hoặc 'imageDataUrl' hợp lệ.",
    )
    cloth_type = _normalize_animate_still_cloth_type(
        payload.get("clothType") if "clothType" in payload else payload.get("cloth_type")
    )

    # Prefer forwarding to `:4019/v1/tryon/depth-map` when `:4019` worker is online
    if (settings.local_vton_endpoint or "").strip():
        worker_health = await probe_local_vton_worker_health(settings, provider=provider)
        if worker_health.get("online"):
            try:
                target_url = _resolve_local_worker_depth_map_url(settings)
                if target_url:
                    headers: dict[str, str] = {"Accept": "application/json"}
                    worker_secret = (settings.local_vton_worker_secret or "").strip()
                    if worker_secret:
                        headers["X-TryOn-Worker-Secret"] = worker_secret
                    async with httpx.AsyncClient(
                        timeout=httpx.Timeout(25.0, connect=2.0)
                    ) as client:
                        resp = await client.post(
                            target_url,
                            json={
                                "imageBase64": raw_image_str,
                                "clothType": cloth_type,
                            },
                            headers=headers,
                        )
                    if resp.status_code == 200 and resp.content:
                        data = resp.json()
                        if (
                            isinstance(data, dict)
                            and isinstance(data.get("depthMapDataUrl"), str)
                            and data["depthMapDataUrl"].startswith("data:image/")
                            and isinstance(data.get("clothMaskDataUrl"), str)
                            and data["clothMaskDataUrl"].startswith("data:image/")
                            and isinstance(data.get("personMaskDataUrl"), str)
                            and data["personMaskDataUrl"].startswith("data:image/")
                        ):
                            mapped = {
                                "ok": True,
                                "depthMapDataUrl": data["depthMapDataUrl"],
                                "clothMaskDataUrl": data["clothMaskDataUrl"],
                                "personMaskDataUrl": data["personMaskDataUrl"],
                                "width": int(data.get("width") or 384),
                                "height": int(data.get("height") or 512),
                                "depthBackend": str(
                                    data.get("depthBackend") or "depth_anything_v2_onnx"
                                ),
                                "latencyMs": int(data.get("latencyMs") or 1),
                                "zeroPiiRamOnly": True,
                            }
                            return build_stage2_response(
                                mapped,
                                request=request,
                                status_code=status.HTTP_200_OK,
                            )
            except Exception as exc:
                logger.debug(
                    "Forwarding /v1/tryon/depth-map to :4019 fell back to in-process ONNX (%s)",
                    exc.__class__.__name__,
                )

    result = await asyncio.to_thread(
        estimate_depth_and_cloth_masks_in_ram,
        raw_bytes,
        cloth_type=cloth_type,
    )
    return build_stage2_response(
        result,
        request=request,
        status_code=status.HTTP_200_OK,
    )



@v1_router.post("/live-frame")
async def synthesize_live_frame_v1(
    request: Request,
    body: LiveFrameRequestBody,
) -> JSONResponse:
    settings, _, _, _, _, _, _ = _get_services(request)
    cpu_sem = await _acquire_cpu_vision_slot(request, settings, "live-frame")
    try:
        return await _execute_synthesize_live_frame_v1(request, body)
    finally:
        cpu_sem.release()


async def _execute_synthesize_live_frame_v1(
    request: Request,
    body: LiveFrameRequestBody,
) -> JSONResponse:
    """
    Zero-PII RAM-only interactive Live Mirror frame synthesis (`POST /v1/tryon/live-frame`).
    Enforces Shield 4 (`privacyConsent === true`), Shield 3 (strict Magic Bytes <= 10MB + EXIF strip),
    and Shield 2 (Anti-SSRF + MinIO public/garment bucket lock). Performs 0 disk writes and 0 MinIO writes,
    returning a crisp 576x768 WebP data URL for non-CUDA macOS Apple Silicon live mirrors.
    """
    settings, _, minio, _, _, worker, _ = _get_services(request)
    PrivacyConsentAndRoomAuthGuard.require_privacy_consent(body.privacy_consent)

    raw_person_bytes = _decode_image_data_url(
        body.person_image_data_url,
        max_bytes=MAX_UPLOAD_BYTES,
    )
    MagicBytesAndPillowSanitizer.validate_magic_bytes_strict(
        raw_person_bytes,
        max_bytes=MAX_UPLOAD_BYTES,
    )

    storefront_url = (
        getattr(settings, "storefront_url", None) or "http://127.0.0.1:3000"
    )
    garment_dicts: list[dict[str, Any]] = []
    for g in body.garments[:3]:
        g_url = g.garment_image_url.strip()
        if g_url:
            OutboundUrlAndSsrfGuard.validate_garment_source_url(
                g_url,
                minio_endpoint_url=settings.minio_endpoint_url,
                allowed_minio_buckets=(minio.garments_bucket, minio.public_bucket),
                private_bucket=minio.private_bucket,
            )
        garment_dicts.append(
            {
                "productId": g.product_id.strip(),
                "variantId": g.variant_id.strip(),
                "slot": normalize_garment_slot(g.slot),
                "name": g.name.strip(),
                "garmentImageUrl": g_url,
                "colorHex": g.color_hex.strip() if g.color_hex else None,
                "colorName": g.color_name.strip() if g.color_name else None,
            }
        )
    ordered_garments = sort_garments_physically(garment_dicts)[:3]

    resolved_garments: list[dict[str, Any]] = []
    for g in ordered_garments:
        g_url = g["garmentImageUrl"]
        g_bytes: bytes | None = None
        if g_url:
            g_bytes = await worker._fetch_url_or_minio_bytes(
                g_url,
                storefront_url=storefront_url,
            )
        if not g_bytes and g["productId"]:
            fetched_b, fetched_url, _ = await worker._resolve_garment_image(
                g["productId"],
                g["variantId"] or None,
            )
            g_bytes = fetched_b
            if fetched_url and not g_url:
                g_url = fetched_url
        if not g_bytes and not g_url:
            continue
        if g_bytes:
            MagicBytesAndPillowSanitizer.validate_magic_bytes_strict(
                g_bytes,
                max_bytes=MAX_UPLOAD_BYTES,
            )
        resolved_garments.append(
            {
                "slot": g["slot"],
                "name": g["name"] or g["productId"],
                "color_hex": g["colorHex"],
                "color_name": g["colorName"],
                "garment_bytes": g_bytes,
                "garment_image_url": g_url or None,
            }
        )

    if not resolved_garments:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message="Không thể tải dữ liệu ảnh trang phục để hiển thị trên Gương Trực Tiếp.",
        )

    try:
        result = await synthesize_live_frame_in_ram(
            person_bytes=raw_person_bytes,
            garments=resolved_garments,
            lighting_preset=body.lighting_preset,
            pose_landmarks=_serialize_pose_landmarks(body.pose_landmarks),
        )
    except PoseTooCloseError as exc:
        raise TryOnApiError(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            code="POSE_TOO_CLOSE",
            message=str(exc),
            details=exc.details,
        ) from exc

    return build_stage2_response(
        result,
        request=request,
        status_code=status.HTTP_200_OK,
    )



def _is_gpu_busy(request: Request) -> bool:
    return request.app.state.vton_priority_scheduler.get_queue_stats()["activeGpuJobs"] > 0


@v1_router.post("/vision-inspect")
async def vision_inspect_v1(
    body: TryOnVisionInspectPayload,
    request: Request,
) -> JSONResponse:
    """
    Zero-Torch, Zero-PII local Ollama `qwen3.5:4b` Multimodal Vision inspector
    with smart 4 GB VRAM handoff (`keep_alive: 0` for portrait/garment) and
    deterministic OpenCV heuristic fallback.
    """
    settings, _, _, _, _, _, _ = _get_services(request)
    if (
        body.task in ("PORTRAIT_PREFLIGHT", "RESULT_STYLIST")
        and body.privacy_consent is not True
    ):
        raise TryOnApiError(
            status_code=status.HTTP_403_FORBIDDEN,
            code="PRIVACY_CONSENT_REQUIRED",
            message=(
                "Cần xác nhận đồng ý xử lý ảnh tạm thời (privacyConsent=true) "
                "trước khi phân tích ảnh chân dung hoặc kết quả thử đồ."
            ),
        )

    raw_bytes = _decode_image_data_url(
        body.image_data_url,
        max_bytes=MAX_UPLOAD_BYTES,
    )
    heavy_sem = await _acquire_heavy_endpoint_slot(request, settings, "vision-inspect")
    try:
        inspector = OllamaVisionInspector(settings=settings)
        result = await inspector.inspect(
            task=body.task,
            image_bytes=raw_bytes,
            garment_summary=body.garment_summary,
            target_category=body.target_category,
            requires_full_body=bool(body.requires_full_body),
            gpu_busy=_is_gpu_busy(request),
        )
    finally:
        heavy_sem.release()
    return build_stage2_response(
        result,
        request=request,
        status_code=status.HTTP_200_OK,
    )


_MULTILAYER_SLOT_LABEL_VI: dict[str, str] = {
    "upper": "Áo thân trên",
    "outerwear": "Áo khoác ngoài",
    "lower": "Quần nam",
    "onePiece": "Nguyên bộ nam",
}
_VALID_SCAN_SLOTS: tuple[str, ...] = ("upper", "lower", "onePiece", "outerwear")
_VALID_SCAN_SLEEVES: frozenset[str] = frozenset({"sleeveless", "short_sleeve", "long_sleeve"})



def _format_clean_garment_data_url(layer_dict: dict[str, Any]) -> str:
    """Normalize worker garment image output into canonical `data:<mime>;base64,<b64>`."""
    for url_key in (
        "cleanGarmentDataUrl",
        "clean_garment_data_url",
        "garmentStudioDataUrl",
        "garment_studio_data_url",
        "garmentRgbaDataUrl",
        "garment_rgba_data_url",
    ):
        raw_val = layer_dict.get(url_key)
        if isinstance(raw_val, str) and raw_val.strip():
            cleaned = raw_val.strip()
            if cleaned.lower().startswith("data:image/"):
                return cleaned
            mime = (
                str(layer_dict.get("mimeType") or layer_dict.get("mime_type") or "image/png").strip()
                or "image/png"
            )
            return f"data:{mime};base64,{re.sub(r'\\s+', '', cleaned)}"

    for b64_key in ("cleanGarmentB64", "clean_garment_b64", "image_b64", "imageBase64"):
        raw_b64 = layer_dict.get(b64_key)
        if isinstance(raw_b64, str) and raw_b64.strip():
            cleaned_b64 = raw_b64.strip()
            if cleaned_b64.lower().startswith("data:image/"):
                return cleaned_b64
            mime = (
                str(layer_dict.get("mimeType") or layer_dict.get("mime_type") or "image/png").strip()
                or "image/png"
            )
            return f"data:{mime};base64,{re.sub(r'\\s+', '', cleaned_b64)}"
    return ""


def _build_in_ram_studio_split_layers(
    sanitized_bytes: bytes,
    target_slots: list[str],
    *,
    has_person_wearing: bool = False,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """
    Zero-Torch, Zero-Disk in-RAM Pillow/OpenCV fallback that isolates each requested slot onto
    a clean studio-padded `768x1024` `#FFFFFF` PNG data URL so tests & offline dev never crash.
    """
    with Image.open(io.BytesIO(sanitized_bytes)) as img:
        if img.mode in ("RGBA", "LA", "PA"):
            rgba = img.convert("RGBA")
            bg = Image.new("RGB", rgba.size, (255, 255, 255))
            bg.paste(rgba, mask=rgba.split()[3])
            rgb_img = bg
            alpha_np = np.asarray(rgba.split()[3], dtype=np.uint8)
        else:
            rgb_img = img.convert("RGB")
            alpha_np = None
        rgb = np.asarray(rgb_img, dtype=np.uint8).copy()

    metrics = _compute_local_cv_metrics(rgb)
    h, w = rgb.shape[:2]
    bw = max(2, int(round(w * 0.06)))
    bh = max(2, int(round(h * 0.06)))
    lab = cv2.cvtColor(rgb, cv2.COLOR_RGB2LAB).astype(np.float32)

    if alpha_np is not None and float(np.mean(alpha_np < 20)) >= 0.02:
        fg_full = alpha_np >= 24
    else:
        border_lab = np.concatenate(
            [
                lab[:bh, :, :].reshape(-1, 3),
                lab[-bh:, :, :].reshape(-1, 3),
                lab[bh:-bh, :bw, :].reshape(-1, 3),
                lab[bh:-bh, -bw:, :].reshape(-1, 3),
            ],
            axis=0,
        )
        bg_med = np.median(border_lab, axis=0)
        fg_full = np.linalg.norm(lab - bg_med[None, None, :], axis=2) > 13.5

    if has_person_wearing:
        ycrcb = cv2.cvtColor(rgb, cv2.COLOR_RGB2YCrCb)
        head_y1 = int(round(h * 0.22))
        skin_head = (
            (ycrcb[:head_y1, :, 0] > 60)
            & (ycrcb[:head_y1, :, 1] >= 133)
            & (ycrcb[:head_y1, :, 1] <= 173)
            & (ycrcb[:head_y1, :, 2] >= 77)
            & (ycrcb[:head_y1, :, 2] <= 127)
        )
        fg_full[:head_y1, :][skin_head] = False

    multi = len(target_slots) > 1
    default_sleeve = (
        "long_sleeve"
        if float(metrics.get("lower_arm_fg_ratio", 0.0)) >= 0.16
        else ("short_sleeve" if float(metrics.get("side_arm_fg_ratio", 0.0)) >= 0.10 else "sleeveless")
    )

    out_layers: list[dict[str, Any]] = []
    for slot in target_slots[:3]:
        if multi:
            if slot == "outerwear":
                y0, y1 = int(round(h * 0.12)), int(round(h * 0.60))
            elif slot == "upper":
                y0, y1 = int(round(h * 0.14)), int(round(h * 0.56))
            elif slot == "lower":
                y0, y1 = int(round(h * 0.50)), int(round(h * 0.94))
            else:
                y0, y1 = int(round(h * 0.12)), int(round(h * 0.94))
        else:
            y0, y1 = 0, h

        y1 = max(y0 + 8, min(h, y1))
        band_rgb = rgb[y0:y1, :, :].copy()
        band_fg = fg_full[y0:y1, :]
        fg_count = int(np.count_nonzero(band_fg))

        if fg_count >= 32:
            ys, xs = np.where(band_fg)
            cy0, cy1 = int(ys.min()), int(ys.max()) + 1
            cx0, cx1 = int(xs.min()), int(xs.max()) + 1
            piece_rgb = band_rgb[cy0:cy1, cx0:cx1].copy()
            piece_fg = band_fg[cy0:cy1, cx0:cx1]
            piece_rgb[~piece_fg] = (255, 255, 255)
            cov_ratio = float(fg_count) / float(max(1, h * w))
        else:
            piece_rgb = band_rgb
            cov_ratio = float((y1 - y0) * w) / float(max(1, h * w)) * 0.35

        piece_pil = Image.fromarray(piece_rgb, mode="RGB")
        contained = ImageOps.contain(piece_pil, (676, 900), method=Image.Resampling.LANCZOS)
        studio_canvas = Image.new("RGB", (768, 1024), (255, 255, 255))
        paste_x = (768 - contained.width) // 2
        paste_y = (1024 - contained.height) // 2
        studio_canvas.paste(contained, (paste_x, paste_y))

        png_buf = io.BytesIO()
        studio_canvas.save(png_buf, format="PNG")
        data_url = f"data:image/png;base64,{base64.b64encode(png_buf.getvalue()).decode('ascii')}"

        item: dict[str, Any] = {
            "slot": slot,
            "cleanGarmentDataUrl": data_url,
            "coverageRatio": round(float(np.clip(cov_ratio, 0.01, 1.0)), 4),
        }
        if slot in ("upper", "outerwear", "onePiece"):
            item["sleeveStyle"] = "long_sleeve" if slot == "outerwear" else default_sleeve
        out_layers.append(item)

    return out_layers, metrics


@v1_router.post("/scan-garment-set")
async def scan_garment_set_v1(
    body: TryOnMultiLayerScanPayload,
    request: Request,
) -> JSONResponse:
    """
    Zero-PII, Zero-Torch Multi-Layer Garment Set Scan (`POST /v1/tryon/scan-garment-set`):
      1. Sanitizes `imageDataUrl` strictly in RAM via `MagicBytesAndPillowSanitizer` (0 MinIO / 0 disk writes).
      2. When `targetSlots` is omitted, runs `OllamaVisionInspector.inspect(task="GARMENT_ANALYZE")`
         to detect multi-layer outfit slots (`outerwear`, `upper`, `lower`, `onePiece`) & Vietnamese labels.
      3. Calls `:4019` `POST /v1/local-vton/scan-garment-set` with `X-TryOn-Worker-Secret`, gracefully
         falling back to per-slot `/v1/local-vton/scan-garment` -> `/worker/scan-garment` or in-RAM
         studio-padded `768x1024` `#FFFFFF` PNG extraction when `:4019` returns 404 or is unreachable.
    """
    settings, _, _, _, _, _, _ = _get_services(request)
    heavy_sem = await _acquire_heavy_endpoint_slot(request, settings, "scan-garment-set")
    try:
        return await _execute_scan_garment_set_v1(body, request, settings)
    finally:
        heavy_sem.release()


async def _execute_scan_garment_set_v1(
    body: TryOnMultiLayerScanPayload,
    request: Request,
    settings: Settings,
) -> JSONResponse:
    started = time.perf_counter()

    raw_bytes = _decode_image_data_url(
        body.image_data_url,
        max_bytes=MAX_GARMENT_SCAN_BYTES,
    )
    MagicBytesAndPillowSanitizer.validate_magic_bytes_strict(
        raw_bytes,
        max_bytes=MAX_GARMENT_SCAN_BYTES,
    )
    sanitized_webp_bytes = await asyncio.to_thread(
        MagicBytesAndPillowSanitizer.sanitize_and_reencode_image,
        raw_bytes,
        max_dim=(1024, 1365),
    )
    sanitized_data_url = (
        f"data:image/webp;base64,{base64.b64encode(sanitized_webp_bytes).decode('ascii')}"
    )

    vision_meta_by_slot: dict[str, dict[str, str]] = {}
    ai_provider: Literal["ollama_vision", "heuristic_fallback"] = "heuristic_fallback"
    has_person_wearing = False

    if body.target_slots:
        deduped_slots: list[str] = []
        for s in body.target_slots:
            if s in _VALID_SCAN_SLOTS and s not in deduped_slots:
                deduped_slots.append(s)
        resolved_target_slots = deduped_slots[:3] or ["upper"]
    else:
        inspector = OllamaVisionInspector(settings=settings)
        vision_res = await inspector.inspect(
            task="GARMENT_ANALYZE",
            image_bytes=sanitized_webp_bytes,
            garment_summary=body.garment_summary,
            gpu_busy=_is_gpu_busy(request),
        )
        if vision_res.get("aiProvider") == "ollama_vision":
            ai_provider = "ollama_vision"
        g_analysis = (
            vision_res.get("garmentAnalysis")
            if isinstance(vision_res.get("garmentAnalysis"), dict)
            else {}
        )
        has_person_wearing = bool(g_analysis.get("hasPersonWearing", False))
        detected_layers = (
            g_analysis.get("detectedLayers")
            if isinstance(g_analysis.get("detectedLayers"), list)
            else []
        )
        resolved_target_slots = []
        for d_layer in detected_layers:
            if not isinstance(d_layer, dict):
                continue
            d_slot = str(d_layer.get("slot") or "").strip()
            if d_slot not in _VALID_SCAN_SLOTS or d_slot in resolved_target_slots:
                continue
            resolved_target_slots.append(d_slot)
            meta_entry: dict[str, str] = {}
            if isinstance(d_layer.get("labelVi"), str) and d_layer["labelVi"].strip():
                meta_entry["labelVi"] = d_layer["labelVi"].strip()[:120]
            if isinstance(d_layer.get("colorNameVi"), str) and d_layer["colorNameVi"].strip():
                meta_entry["colorNameVi"] = d_layer["colorNameVi"].strip()[:80]
            elif isinstance(g_analysis.get("colorNameVi"), str) and g_analysis["colorNameVi"].strip():
                meta_entry["colorNameVi"] = g_analysis["colorNameVi"].strip()[:80]
            d_sl = str(d_layer.get("sleeveStyle") or "").strip().lower()
            if d_sl in _VALID_SCAN_SLEEVES:
                meta_entry["sleeveStyle"] = d_sl
            vision_meta_by_slot[d_slot] = meta_entry
            if len(resolved_target_slots) >= 3:
                break

        if not resolved_target_slots:
            rec_slot = str(g_analysis.get("recommendedSlot") or "upper").strip()
            resolved_target_slots = [rec_slot if rec_slot in _VALID_SCAN_SLOTS else "upper"]
            fallback_color = str(g_analysis.get("colorNameVi") or "").strip()
            fallback_sleeve = str(g_analysis.get("sleeveStyle") or "").strip().lower()
            meta_entry = {"labelVi": _MULTILAYER_SLOT_LABEL_VI[resolved_target_slots[0]]}
            if fallback_color:
                meta_entry["colorNameVi"] = fallback_color[:80]
            if fallback_sleeve in _VALID_SCAN_SLEEVES:
                meta_entry["sleeveStyle"] = fallback_sleeve
            vision_meta_by_slot[resolved_target_slots[0]] = meta_entry

    worker_headers: dict[str, str] = {"Accept": "application/json"}
    worker_secret = (settings.local_vton_worker_secret or "").strip()
    if worker_secret:
        worker_headers["X-TryOn-Worker-Secret"] = worker_secret

    raw_worker_layers: list[dict[str, Any]] = []
    set_url = _resolve_local_worker_garment_url(settings, "/v1/local-vton/scan-garment-set")

    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(15.0, connect=3.0)) as client:
            resp_set = await client.post(
                set_url,
                json={
                    "image_b64": sanitized_data_url,
                    "imageDataUrl": sanitized_data_url,
                    "target_slots": resolved_target_slots,
                    "targetSlots": resolved_target_slots,
                },
                headers=worker_headers,
            )
            if resp_set.status_code == 200 and resp_set.content:
                parsed_set = resp_set.json()
                if isinstance(parsed_set, dict) and isinstance(parsed_set.get("layers"), list):
                    raw_worker_layers = [
                        item for item in parsed_set["layers"] if isinstance(item, dict)
                    ]
            elif resp_set.status_code == 422 and resp_set.content:
                err_data = resp_set.json() if resp_set.content else {}
                err_code = str(
                    (err_data.get("code") if isinstance(err_data, dict) else None)
                    or "NO_GARMENT_DETECTED"
                )
                err_msg = str(
                    (err_data.get("message") if isinstance(err_data, dict) else None)
                    or "Chưa nhận diện rõ trang phục trong ảnh tải lên."
                )
                raise TryOnApiError(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    code=err_code,
                    message=err_msg,
                )
            elif resp_set.status_code in (404, 405):
                # Tier B fallback: call single-slot scan per target slot when worker lacks /scan-garment-set
                for slot in resolved_target_slots:
                    single_json: dict[str, Any] | None = None
                    for single_path in ("/v1/local-vton/scan-garment", "/worker/scan-garment"):
                        single_url = _resolve_local_worker_garment_url(settings, single_path)
                        resp_single = await client.post(
                            single_url,
                            json={"image_b64": sanitized_data_url, "hint_slot": slot},
                            headers=worker_headers,
                        )
                        if resp_single.status_code == 200 and resp_single.content:
                            cand = resp_single.json()
                            if isinstance(cand, dict):
                                single_json = cand
                                break
                        if resp_single.status_code not in (404, 405):
                            break
                    if single_json is not None:
                        raw_worker_layers.append(
                            {
                                "slot": slot,
                                "cleanGarmentDataUrl": _format_clean_garment_data_url(single_json),
                                "coverageRatio": single_json.get(
                                    "coverage_ratio",
                                    single_json.get("coverageRatio", 0.25),
                                ),
                                "sleeveStyle": single_json.get(
                                    "sleeve_style",
                                    single_json.get("sleeveStyle"),
                                ),
                            }
                        )
    except TryOnApiError:
        raise
    except Exception:
        raw_worker_layers = []

    cv_fallback_metrics: dict[str, Any] | None = None
    if not raw_worker_layers:
        raw_worker_layers, cv_fallback_metrics = await asyncio.to_thread(
            _build_in_ram_studio_split_layers,
            sanitized_webp_bytes,
            resolved_target_slots,
            has_person_wearing=has_person_wearing,
        )
    elif not vision_meta_by_slot:
        _, cv_fallback_metrics = await asyncio.to_thread(
            _build_in_ram_studio_split_layers,
            sanitized_webp_bytes,
            resolved_target_slots[:1],
            has_person_wearing=has_person_wearing,
        )

    final_layers: list[dict[str, Any]] = []
    seen_out_slots: set[str] = set()
    for raw_item in raw_worker_layers:
        raw_slot_val = raw_item.get("slot") or raw_item.get("detected_slot") or raw_item.get("detectedSlot")
        norm_slot = _normalize_garment_route_slot(raw_slot_val, required=False) or (
            resolved_target_slots[min(len(final_layers), len(resolved_target_slots) - 1)]
        )
        if norm_slot in seen_out_slots:
            continue
        clean_url = _format_clean_garment_data_url(raw_item)
        if len(clean_url) < 32:
            continue
        seen_out_slots.add(norm_slot)

        try:
            cov_num = float(
                raw_item.get("coverageRatio", raw_item.get("coverage_ratio", 0.25))
            )
            if not np.isfinite(cov_num):
                cov_num = 0.25
        except (TypeError, ValueError):
            cov_num = 0.25

        v_meta = vision_meta_by_slot.get(norm_slot, {})
        label_vi = v_meta.get("labelVi") or _MULTILAYER_SLOT_LABEL_VI.get(norm_slot, "Trang phục")
        color_vi = v_meta.get("colorNameVi")
        if not color_vi and isinstance(cv_fallback_metrics, dict):
            if norm_slot == "lower":
                color_vi = str(
                    cv_fallback_metrics.get("lower_color_vi")
                    or cv_fallback_metrics.get("dominant_color_vi")
                    or ""
                ).strip()
            else:
                color_vi = str(
                    cv_fallback_metrics.get("upper_color_vi")
                    or cv_fallback_metrics.get("dominant_color_vi")
                    or ""
                ).strip()

        raw_sl = str(
            raw_item.get("sleeveStyle")
            or raw_item.get("sleeve_style")
            or v_meta.get("sleeveStyle")
            or ""
        ).strip().lower()

        layer_out: dict[str, Any] = {
            "slot": norm_slot,
            "cleanGarmentDataUrl": clean_url,
            "coverageRatio": round(float(np.clip(cov_num, 0.0, 1.0)), 4),
            "labelVi": label_vi,
        }
        if color_vi:
            layer_out["colorNameVi"] = color_vi
        if raw_sl in _VALID_SCAN_SLEEVES:
            layer_out["sleeveStyle"] = raw_sl

        final_layers.append(layer_out)
        if len(final_layers) >= 3:
            break

    is_multi_set = len(final_layers) > 1
    latency_ms = max(1, int(round((time.perf_counter() - started) * 1000)))
    msg_vi = (
        f"Đã bóc tách {len(final_layers)} lớp trang phục studio 768x1024 sẵn sàng phối đồ."
        if is_multi_set
        else "Đã chuẩn hóa trang phục lên nền trắng studio 768x1024."
    )
    return build_stage2_response(
        {
            "ok": True,
            "isMultiLayerSet": is_multi_set,
            "layers": final_layers,
            "aiProvider": ai_provider,
            "latencyMs": latency_ms,
            "message": msg_vi,
        },
        request=request,
        status_code=status.HTTP_200_OK,
    )



from app.api.tryon_analytics_routes import (
    _validate_runtime_tunnel_url,
    register_analytics_and_internal_routes,
)
from app.api.tryon_stream_routes import register_stream_routes

register_stream_routes(v1_router)
register_analytics_and_internal_routes(v1_router, internal_router, v1_internal_router)
