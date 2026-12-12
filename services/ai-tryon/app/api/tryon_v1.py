from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import io
import ipaddress
import json
import re
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Literal
from urllib.parse import quote, urlparse
from uuid import uuid4

import cv2
import httpx
import numpy as np
from fastapi import APIRouter, Query, Request, status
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
from app.config import REPO_ROOT, Settings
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
    ALLOWED_UPLOAD_CONTENT_TYPES,
    normalize_user_portrait_3x4,
    validate_magic_bytes,
)
from app.providers.base import (
    CACHE_HIT_BADGE,
    VTONProvider,
    get_provider_display_badge,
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
from app.services.demand_signal import (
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
from app.storage.minio_client import MinioStorageClient
from app.tasks.auto_purge import TryOnAutoPurgeTask
from app.workers.consumer import TryOnQueuedTask, TryOnWorkerConsumer

MAX_UPLOAD_BYTES = 10 * 1024 * 1024
MAX_GARMENT_SCAN_BYTES = 12 * 1024 * 1024
DEFAULT_LOCAL_WORKER_ORIGIN = "http://127.0.0.1:4019"

v1_router = APIRouter(prefix="/v1/tryon", tags=["ai-tryon-v1"])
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


_LOCAL_WORKER_HEALTH_CACHE_TTL_SECONDS = 6.0
_LOCAL_WORKER_HEALTH_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
_REMOTE_VIDEO_HEALTH_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}


def clear_local_worker_health_cache() -> None:
    """Clear in-memory `:4019/health` & `:4029/health` probe caches (used in tests and manual resets)."""
    _LOCAL_WORKER_HEALTH_CACHE.clear()
    _REMOTE_VIDEO_HEALTH_CACHE.clear()


def clear_remote_video_worker_health_cache() -> None:
    """Clear in-memory `:4029/health` remote video worker probe cache."""
    _REMOTE_VIDEO_HEALTH_CACHE.clear()


def _empty_remote_video_health(*, configured: bool, endpoint: str = "") -> dict[str, Any]:
    return {
        "configured": configured,
        "online": False,
        "cloudI2vReady": False,
        "tryvibeLoraLoaded": False,
        "endpoint": endpoint,
    }


async def probe_remote_video_worker_health(
    settings: Settings,
    *,
    remote_client: RemoteVideoWorkerClient | None = None,
    force_refresh: bool = False,
) -> dict[str, Any]:
    """
    Probe `GET {REMOTE_STREAM_VTON_URL}/health` (SSRF-hardened, 1.5s timeout, 6s cache)
    to report truthful `cloudI2vReady` & `tryvibeLoraLoaded` capabilities.
    Returns immediately with ZERO network calls when `REMOTE_STREAM_VTON_URL` is unset or disabled.
    """
    raw_url = (getattr(settings, "remote_stream_vton_url", "") or "").strip()
    raw_pref = (
        getattr(settings, "tryon_live_video_provider", "auto") or "auto"
    ).strip().lower().replace("-", "_")
    if remote_client is None and (
        not raw_url or raw_pref in ("disabled", "none", "off", "false")
    ):
        return _empty_remote_video_health(configured=False, endpoint="")

    if remote_client is not None:
        health_url = f"{remote_client.base_url}/health"
        if not force_refresh:
            cached = _REMOTE_VIDEO_HEALTH_CACHE.get(health_url)
            if cached is not None and (time.monotonic() - cached[0]) < _LOCAL_WORKER_HEALTH_CACHE_TTL_SECONDS:
                return dict(cached[1])
        snapshot = _empty_remote_video_health(configured=True, endpoint=health_url)
        try:
            res = await remote_client.probe_health()
            raw_dict = res.raw if isinstance(res.raw, dict) else {}
            snapshot = {
                "configured": True,
                "online": bool(res.ok),
                "cloudI2vReady": bool(raw_dict.get("cloudI2vReady", False)) if res.ok else False,
                "tryvibeLoraLoaded": bool(raw_dict.get("tryvibeLoraLoaded", False)) if res.ok else False,
                "endpoint": health_url,
            }
        except Exception:
            snapshot = _empty_remote_video_health(configured=True, endpoint=health_url)
        _REMOTE_VIDEO_HEALTH_CACHE[health_url] = (time.monotonic(), dict(snapshot))
        return snapshot

    try:
        origin = validate_remote_video_worker_url(
            raw_url,
            configured_remote_url=raw_url,
        )
    except Exception:
        return _empty_remote_video_health(configured=True, endpoint="")

    health_url = f"{origin}/health"
    now_mono = time.monotonic()
    if not force_refresh:
        cached = _REMOTE_VIDEO_HEALTH_CACHE.get(health_url)
        if cached is not None and (now_mono - cached[0]) < _LOCAL_WORKER_HEALTH_CACHE_TTL_SECONDS:
            return dict(cached[1])

    snapshot = _empty_remote_video_health(configured=True, endpoint=health_url)
    headers: dict[str, str] = {"Accept": "application/json"}
    secret = (getattr(settings, "remote_stream_vton_secret", "") or "").strip()
    if secret:
        headers["X-TryOn-Worker-Secret"] = secret

    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(1.5, connect=1.0)) as client:
            resp = await client.get(health_url, headers=headers, follow_redirects=False)
        if resp.status_code == 200:
            data = resp.json() if resp.content else {}
            if not isinstance(data, dict):
                data = {}
            is_ok = bool(data.get("ok", True))
            snapshot = {
                "configured": True,
                "online": is_ok,
                "cloudI2vReady": bool(data.get("cloudI2vReady", False)) if is_ok else False,
                "tryvibeLoraLoaded": bool(data.get("tryvibeLoraLoaded", False)) if is_ok else False,
                "endpoint": health_url,
            }
    except Exception:
        snapshot = _empty_remote_video_health(configured=True, endpoint=health_url)

    _REMOTE_VIDEO_HEALTH_CACHE[health_url] = (time.monotonic(), dict(snapshot))
    return snapshot


def _resolve_local_worker_health_url(endpoint: str) -> str:
    cleaned = (endpoint or "").strip().rstrip("/")
    if not cleaned:
        return ""
    parsed = urlparse(cleaned)
    if parsed.scheme and parsed.netloc:
        return f"{parsed.scheme}://{parsed.netloc}/health"
    return f"{cleaned}/health"


def _empty_local_worker_health(*, configured: bool, endpoint: str = "") -> dict[str, Any]:
    return {
        "configured": configured,
        "online": False,
        "weightsReady": False,
        "motionReelReady": False,
        "loraLoaded": False,
        "vramFreeMb": 0,
        "gpuName": "",
        "endpoint": endpoint,
    }


async def probe_local_vton_worker_health(
    settings: Settings,
    *,
    provider: Any = None,
    force_refresh: bool = False,
) -> dict[str, Any]:
    """
    Actively probe `GET {LOCAL_VTON_ENDPOINT}/health` with 1.5s timeout and 6s in-memory cache.
    Automatically triggers `circuit_breaker.reset_if_healthy("local_gpu")` when `:4019/health`
    returns `200 OK` so the self-hosted GPU worker self-heals immediately on restart.
    """
    raw_endpoint = (settings.local_vton_endpoint or "").strip()
    if not raw_endpoint:
        return _empty_local_worker_health(configured=False, endpoint="")

    health_url = _resolve_local_worker_health_url(raw_endpoint)
    cb = getattr(provider, "circuit_breaker", None)
    cb_open = bool(cb is not None and hasattr(cb, "is_open") and cb.is_open("local_gpu"))

    now_mono = time.monotonic()
    if not force_refresh and not cb_open:
        cached = _LOCAL_WORKER_HEALTH_CACHE.get(health_url)
        if cached is not None and (now_mono - cached[0]) < _LOCAL_WORKER_HEALTH_CACHE_TTL_SECONDS:
            return dict(cached[1])

    snapshot = _empty_local_worker_health(configured=True, endpoint=health_url)
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(1.5, connect=1.0)) as client:
            resp = await client.get(health_url)
        if resp.status_code == 200:
            data = resp.json() if resp.content else {}
            if not isinstance(data, dict):
                data = {}
            is_ok = bool(data.get("ok", True))
            raw_motion_ready = (
                data.get("motionReelReady")
                if "motionReelReady" in data
                else data.get("motion_reel_ready")
            )
            weights_ready_val = bool(data.get("weightsReady", False)) if is_ok else False
            motion_reel_ready_val = (
                bool(raw_motion_ready) if raw_motion_ready is not None else weights_ready_val
            ) if is_ok else False
            snapshot = {
                "configured": True,
                "online": is_ok,
                "weightsReady": weights_ready_val,
                "motionReelReady": motion_reel_ready_val,
                "loraLoaded": bool(data.get("loraLoaded", False)) if is_ok else False,
                "vramFreeMb": max(0, int(data.get("vramFreeMb", 0) or 0)) if is_ok else 0,
                "gpuName": str(data.get("gpuName", "") or "") if is_ok else "",
                "endpoint": health_url,
            }
            if is_ok and cb is not None and hasattr(cb, "reset_if_healthy"):
                cb.reset_if_healthy("local_gpu")
    except Exception:
        snapshot = _empty_local_worker_health(configured=True, endpoint=health_url)

    _LOCAL_WORKER_HEALTH_CACHE[health_url] = (time.monotonic(), dict(snapshot))
    return snapshot


DECART_CLIENT_TOKENS_URL = "https://api.decart.ai/v1/client/tokens"
DECART_FREE_SETUP_URL = "https://platform.decart.ai"
DECART_DEFAULT_VTON_MODEL = "lucy-vton-latest"
FAL_REALTIME_TOKENS_URL = "https://rest.alpha.fal.ai/tokens/"
FAL_BILLING_SETUP_URL = "https://fal.ai/dashboard/billing"
FAL_DEFAULT_REALTIME_VTON_MODEL = "decart/lucy2-vton/realtime"


def _resolve_live_video_provider(
    settings: Settings,
) -> Literal["decart_lucy", "fal_lucy", "remote_gpu", "none"]:
    """
    Resolve active Live Video Mirror provider honoring `TRYON_LIVE_VIDEO_PROVIDER`:
      - `disabled`: always `"none"`
      - `decart_lucy`: `"decart_lucy"` when `DECART_API_KEY` non-empty, else `"none"`
      - `fal_lucy`: `"fal_lucy"` ONLY when explicitly opted-in (`TRYON_LIVE_VIDEO_PROVIDER=fal_lucy`)
        AND `FAL_KEY` is non-empty (preserves strict `self_hosted` isolation under `auto`!)
      - `remote_gpu`: `"remote_gpu"` when `REMOTE_STREAM_VTON_URL` non-empty, else `"none"`
      - `auto`: `"decart_lucy"` when `DECART_API_KEY` non-empty, else `"remote_gpu"` when
        `REMOTE_STREAM_VTON_URL` configured, else `"none"`.
    """
    has_decart = bool((getattr(settings, "decart_api_key", "") or "").strip())
    has_fal = bool((getattr(settings, "fal_key", "") or "").strip())
    has_remote = bool((getattr(settings, "remote_stream_vton_url", "") or "").strip())
    raw_pref = (
        getattr(settings, "tryon_live_video_provider", "auto") or "auto"
    ).strip().lower().replace("-", "_")

    if raw_pref in ("disabled", "none", "off", "false"):
        return "none"
    if raw_pref == "decart_lucy":
        return "decart_lucy" if has_decart else "none"
    if raw_pref in ("fal_lucy", "fal_realtime", "fal"):
        return "fal_lucy" if has_fal else "none"
    if raw_pref == "remote_gpu":
        return "remote_gpu" if has_remote else "none"
    if has_decart:
        return "decart_lucy"
    if has_remote:
        return "remote_gpu"
    return "none"


def build_tryon_capabilities(
    settings: Settings,
    *,
    worker_health: dict[str, Any] | None = None,
    remote_video_health: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """
    Compute canonical `TryOnCapabilitiesDTO` matching `@atelier/contracts` (ZERO `OFFLINE_LOCAL_3D`).
    Strictly honors `TRYON_ENGINE_STRATEGY` (`self_hosted | auto | cloud_only`),
    `TRYON_ALLOW_ZEROGPU_FALLBACK`, `TRYON_LIVE_VIDEO_PROVIDER`, and REAL `:4019/health` readiness.
    In `self_hosted` mode, image VTON remains 100% offline/isolated (ZERO Fal/Fashn/ZeroGPU) and
    `hdImageVtonAvailable` is TRUTHFULLY `False` whenever `:4019` is offline or weights are not ready!
    """
    has_local_vton = bool((settings.local_vton_endpoint or "").strip())
    has_fashn = bool((settings.fashn_api_key or "").strip())
    has_fal = bool((settings.fal_key or "").strip())
    has_zerogpu = bool(settings.tryon_allow_zerogpu_fallback and settings.hf_vton_enabled)

    live_video_provider = _resolve_live_video_provider(settings)
    stream_vton_available = live_video_provider != "none"
    if live_video_provider == "fal_lucy":
        live_video_model = (
            (getattr(settings, "fal_realtime_vton_model", "") or FAL_DEFAULT_REALTIME_VTON_MODEL).strip()
            or FAL_DEFAULT_REALTIME_VTON_MODEL
        )
        live_video_setup_url = FAL_BILLING_SETUP_URL
    else:
        live_video_model = (
            (getattr(settings, "decart_vton_model", "") or DECART_DEFAULT_VTON_MODEL).strip()
            or DECART_DEFAULT_VTON_MODEL
        )
        live_video_setup_url = DECART_FREE_SETUP_URL

    local_worker_online = (
        bool(worker_health.get("online", False))
        if isinstance(worker_health, dict) and has_local_vton
        else False
    )
    weights_ready = (
        bool(worker_health.get("weightsReady", False))
        if isinstance(worker_health, dict) and local_worker_online
        else False
    )
    lora_loaded = (
        bool(worker_health.get("loraLoaded", False))
        if isinstance(worker_health, dict) and local_worker_online
        else False
    )
    vram_free_mb = (
        max(0, int(worker_health.get("vramFreeMb", 0) or 0))
        if isinstance(worker_health, dict) and local_worker_online
        else 0
    )
    gpu_name = (
        str(worker_health.get("gpuName", "") or "")
        if isinstance(worker_health, dict) and local_worker_online
        else ""
    )
    local_vton_ready = has_local_vton and local_worker_online and weights_ready
    if isinstance(worker_health, dict) and has_local_vton and local_worker_online:
        raw_motion_ready = worker_health.get("motionReelReady")
        offline_motion_reel_ready = (
            bool(raw_motion_ready)
            if raw_motion_ready is not None
            else bool(weights_ready)
        )
    else:
        offline_motion_reel_ready = False

    cloud_i2v_ready = (
        bool(remote_video_health.get("cloudI2vReady", False))
        if isinstance(remote_video_health, dict) and bool(remote_video_health.get("online", True))
        else False
    )

    stream_max_seconds = int(settings.tryon_stream_max_seconds)
    strategy = (settings.tryon_engine_strategy or "auto").strip().lower().replace("-", "_")
    active_tier: Literal[
        "TIER3_REALTIME_VIDEO_WEBRTC",
        "TIER2_CLOUD_HD_IMAGE",
        "TIER1_ZEROGPU_FREE",
        "UNCONFIGURED",
    ]

    if strategy in ("self_hosted", "selfhosted", "local", "local_only"):
        # 100% Self-Hosted Isolation for HD Image VTON: ZERO HF / FASHN / FAL image providers!
        # Live Video Mirror uses Decart Lucy VTON ONLY when DECART_API_KEY is explicitly configured
        # and TRYON_LIVE_VIDEO_PROVIDER != disabled, or self-hosted REMOTE_STREAM_VTON_URL.
        realtime_video_available = stream_vton_available
        hd_image_vton_available = local_vton_ready
        active_providers: list[str] = []
        if local_vton_ready:
            active_providers.append("SELF_HOSTED_CATVTON_LOCAL")
        if live_video_provider == "decart_lucy":
            active_providers.append("decart_lucy")
        elif live_video_provider == "fal_lucy":
            active_providers.append("fal_lucy")
        elif live_video_provider == "remote_gpu":
            active_providers.append("remote_stream_vton")

        if stream_vton_available:
            active_tier = "TIER3_REALTIME_VIDEO_WEBRTC"
        elif local_vton_ready:
            active_tier = "TIER2_CLOUD_HD_IMAGE"
        else:
            active_tier = "UNCONFIGURED"

        return {
            "activeTier": active_tier,
            "engineStrategy": "self_hosted",
            "selfHostedOnly": True,
            "realtimeVideoAvailable": realtime_video_available,
            "hdImageVtonAvailable": hd_image_vton_available,
            "activeProviders": active_providers,
            "maxStreamSeconds": stream_max_seconds,
            "streamMaxSeconds": stream_max_seconds,
            "streamVtonAvailable": stream_vton_available,
            "liveVideoProvider": live_video_provider,
            "liveVideoModel": live_video_model,
            "liveVideoFreeSetupUrl": live_video_setup_url,
            "localWorkerOnline": local_worker_online,
            "weightsReady": weights_ready,
            "offlineMotionReelReady": offline_motion_reel_ready,
            "cloudI2vReady": cloud_i2v_ready,
            "loraLoaded": lora_loaded,
            "vramFreeMb": vram_free_mb,
            "gpuName": gpu_name,
            "retentionSeconds": int(settings.tryon_retention_seconds),
            "requiresPrivacyConsent": True,
            "securityShieldsActive": list(ACTIVE_SECURITY_SHIELDS),
        }

    if strategy in ("cloud_only", "cloud", "tier2", "tier2_cloud_hd_image"):
        realtime_video_available = stream_vton_available
        hd_image_vton_available = has_fashn or has_fal or has_zerogpu
        active_providers = []
        if live_video_provider == "decart_lucy":
            active_providers.append("decart_lucy")
        elif live_video_provider == "remote_gpu":
            active_providers.append("remote_stream_vton")
        if has_fashn:
            active_providers.append("fashn_vton")
        if has_fal:
            active_providers.append("fal_catvton")
        if has_zerogpu:
            active_providers.append("hf_zerogpu")

        if stream_vton_available:
            active_tier = "TIER3_REALTIME_VIDEO_WEBRTC"
        elif has_fashn or has_fal:
            active_tier = "TIER2_CLOUD_HD_IMAGE"
        elif has_zerogpu:
            active_tier = "TIER1_ZEROGPU_FREE"
        else:
            active_tier = "UNCONFIGURED"

        return {
            "activeTier": active_tier,
            "engineStrategy": "cloud_only",
            "selfHostedOnly": False,
            "realtimeVideoAvailable": realtime_video_available,
            "hdImageVtonAvailable": hd_image_vton_available,
            "activeProviders": active_providers,
            "maxStreamSeconds": stream_max_seconds,
            "streamMaxSeconds": stream_max_seconds,
            "streamVtonAvailable": stream_vton_available,
            "liveVideoProvider": live_video_provider,
            "liveVideoModel": live_video_model,
            "liveVideoFreeSetupUrl": DECART_FREE_SETUP_URL,
            "localWorkerOnline": False,
            "weightsReady": False,
            "offlineMotionReelReady": False,
            "cloudI2vReady": cloud_i2v_ready,
            "loraLoaded": False,
            "vramFreeMb": 0,
            "gpuName": "",
            "retentionSeconds": int(settings.tryon_retention_seconds),
            "requiresPrivacyConsent": True,
            "securityShieldsActive": list(ACTIVE_SECURITY_SHIELDS),
        }

    realtime_video_available = stream_vton_available
    hd_image_vton_available = local_vton_ready or has_fashn or has_fal or has_zerogpu

    active_providers = []
    if local_vton_ready:
        active_providers.append("SELF_HOSTED_CATVTON_LOCAL")
    if live_video_provider == "decart_lucy":
        active_providers.append("decart_lucy")
    elif live_video_provider == "remote_gpu":
        active_providers.append("remote_stream_vton")
    if has_fashn:
        active_providers.append("fashn_vton")
    if has_fal:
        active_providers.append("fal_catvton")
    if has_zerogpu:
        active_providers.append("hf_zerogpu")

    if strategy in ("realtime", "tier3", "tier3_realtime_video_webrtc"):
        if realtime_video_available:
            active_tier = "TIER3_REALTIME_VIDEO_WEBRTC"
        elif local_vton_ready or has_fashn or has_fal:
            active_tier = "TIER2_CLOUD_HD_IMAGE"
        elif has_zerogpu:
            active_tier = "TIER1_ZEROGPU_FREE"
        else:
            active_tier = "UNCONFIGURED"
    elif strategy in ("zerogpu", "tier1", "tier1_zerogpu_free"):
        active_tier = "TIER1_ZEROGPU_FREE" if has_zerogpu else "UNCONFIGURED"
    else:
        if realtime_video_available:
            active_tier = "TIER3_REALTIME_VIDEO_WEBRTC"
        elif local_vton_ready or has_fashn or has_fal:
            active_tier = "TIER2_CLOUD_HD_IMAGE"
        elif has_zerogpu:
            active_tier = "TIER1_ZEROGPU_FREE"
        else:
            active_tier = "UNCONFIGURED"

    return {
        "activeTier": active_tier,
        "engineStrategy": strategy or "auto",
        "selfHostedOnly": False,
        "realtimeVideoAvailable": realtime_video_available,
        "hdImageVtonAvailable": hd_image_vton_available,
        "activeProviders": active_providers,
        "maxStreamSeconds": stream_max_seconds,
        "streamMaxSeconds": stream_max_seconds,
        "streamVtonAvailable": stream_vton_available,
        "liveVideoProvider": live_video_provider,
        "liveVideoModel": live_video_model,
        "liveVideoFreeSetupUrl": DECART_FREE_SETUP_URL,
        "localWorkerOnline": local_worker_online,
        "weightsReady": weights_ready,
        "offlineMotionReelReady": offline_motion_reel_ready,
        "cloudI2vReady": cloud_i2v_ready,
        "loraLoaded": lora_loaded,
        "vramFreeMb": vram_free_mb,
        "gpuName": gpu_name,
        "retentionSeconds": int(settings.tryon_retention_seconds),
        "requiresPrivacyConsent": True,
        "securityShieldsActive": list(ACTIVE_SECURITY_SHIELDS),
    }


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
    if not raw_ip and request.client and request.client.host:
        raw_ip = request.client.host
    client_ip = raw_ip or "127.0.0.1"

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
    return (
        state.settings,
        state.db,
        state.minio,
        state.cache_quota,
        state.provider,
        state.worker_consumer,
        state.auto_purge,
    )


# =============================================================================
# Request Models (matching packages/contracts/src/tryon.ts 1:1)
# =============================================================================


class UploadUrlRequestBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    content_type: str = Field(alias="contentType")
    file_size_bytes: int = Field(alias="fileSizeBytes")
    sha256_hash: str = Field(alias="sha256Hash", min_length=16, max_length=128)
    source: Literal["CAMERA_MEDIAPIPE", "STATIC_UPLOAD"] = "STATIC_UPLOAD"
    pose_score: float = Field(default=1.0, alias="poseScore", ge=0.0, le=1.0)
    privacy_consent: Any = Field(default=False, alias="privacyConsent")
    file_header_base64: str | None = Field(
        default=None,
        validation_alias=AliasChoices(
            "fileHeaderBase64",
            "imageDataUrl",
            "personImageDataUrl",
            "fileBase64",
        ),
    )


class SynthesizeGarmentBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    product_id: str = Field(default="", alias="productId")
    variant_id: str = Field(default="", alias="variantId")
    slot: str = Field(default="upper")
    name: str = Field(default="")
    garment_image_url: str = Field(
        default="",
        validation_alias=AliasChoices(
            "garmentImageUrl",
            "cleanGarmentUrl768x1024",
            "garment_image_url",
        ),
    )
    color_hex: str | None = Field(default=None, alias="colorHex")
    color_name: str | None = Field(default=None, alias="colorName")
    garment_category: str | None = Field(
        default=None,
        validation_alias=AliasChoices("garmentCategory", "garment_category"),
    )
    requires_full_body_framing: bool | None = Field(
        default=None,
        validation_alias=AliasChoices(
            "requiresFullBodyFraming",
            "requires_full_body_framing",
        ),
    )


class SynthesizeRequestBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    person_image_data_url: str | None = Field(
        default=None,
        validation_alias=AliasChoices(
            "personImageDataUrl",
            "personImageBase64",
            "imageDataUrl",
            "person_image_data_url",
        ),
    )
    person_object_key: str | None = Field(
        default=None,
        validation_alias=AliasChoices(
            "personObjectKey",
            "objectKey",
            "person_object_key",
        ),
    )
    temp_image_id: str | None = Field(default=None, alias="tempImageId")
    person_frame_hash: str | None = Field(
        default=None,
        validation_alias=AliasChoices(
            "personFrameHash",
            "sha256Hash",
            "person_frame_hash",
        ),
    )
    mode: str = Field(default="SINGLE")
    lighting_preset: Literal["morning", "atelier", "evening"] = Field(
        default="atelier",
        alias="lightingPreset",
    )
    privacy_consent: Any = Field(default=False, alias="privacyConsent")
    garment_category: str | None = Field(
        default=None,
        validation_alias=AliasChoices("garmentCategory", "garment_category"),
    )
    requires_full_body_framing: bool | None = Field(
        default=None,
        validation_alias=AliasChoices(
            "requiresFullBodyFraming",
            "requires_full_body_framing",
        ),
    )
    pose_landmarks: Any = Field(
        default=None,
        validation_alias=AliasChoices("poseLandmarks", "pose_landmarks"),
    )
    vision_hints: Any = Field(
        default=None,
        validation_alias=AliasChoices("visionHints", "vision_hints"),
    )
    garments: list[SynthesizeGarmentBody] = Field(min_length=1)
    simulate_failure: bool = Field(default=False, alias="simulateFailure")


class PurgeNowRequestBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    force_before_iso: str | None = Field(
        default=None,
        validation_alias=AliasChoices("force_before_iso", "forceBeforeIso"),
    )
    session_id: str | None = Field(
        default=None,
        validation_alias=AliasChoices("session_id", "sessionId", "jobId", "job_id"),
    )


class TryOnPosePointModel(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    x: float = Field(ge=0.0, le=1.0)
    y: float = Field(ge=0.0, le=1.0)
    visibility: float | None = Field(default=None, ge=0.0, le=1.0)


class TryOnFaceBoxModel(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    x: float = Field(ge=0.0, le=1.0)
    y: float = Field(ge=0.0, le=1.0)
    w: float = Field(ge=0.0, le=1.0)
    h: float = Field(ge=0.0, le=1.0)


class TryOnPoseLandmarksModel(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    nose: TryOnPosePointModel | None = None
    left_ear: TryOnPosePointModel | None = Field(default=None, alias="leftEar")
    right_ear: TryOnPosePointModel | None = Field(default=None, alias="rightEar")
    mouth_left: TryOnPosePointModel | None = Field(default=None, alias="mouthLeft")
    mouth_right: TryOnPosePointModel | None = Field(default=None, alias="mouthRight")
    left_shoulder: TryOnPosePointModel | None = Field(default=None, alias="leftShoulder")
    right_shoulder: TryOnPosePointModel | None = Field(default=None, alias="rightShoulder")
    left_elbow: TryOnPosePointModel | None = Field(default=None, alias="leftElbow")
    right_elbow: TryOnPosePointModel | None = Field(default=None, alias="rightElbow")
    left_wrist: TryOnPosePointModel | None = Field(default=None, alias="leftWrist")
    right_wrist: TryOnPosePointModel | None = Field(default=None, alias="rightWrist")
    left_pinky: TryOnPosePointModel | None = Field(default=None, alias="leftPinky")
    right_pinky: TryOnPosePointModel | None = Field(default=None, alias="rightPinky")
    left_index: TryOnPosePointModel | None = Field(default=None, alias="leftIndex")
    right_index: TryOnPosePointModel | None = Field(default=None, alias="rightIndex")
    left_thumb: TryOnPosePointModel | None = Field(default=None, alias="leftThumb")
    right_thumb: TryOnPosePointModel | None = Field(default=None, alias="rightThumb")
    left_hip: TryOnPosePointModel | None = Field(default=None, alias="leftHip")
    right_hip: TryOnPosePointModel | None = Field(default=None, alias="rightHip")
    left_knee: TryOnPosePointModel | None = Field(default=None, alias="leftKnee")
    right_knee: TryOnPosePointModel | None = Field(default=None, alias="rightKnee")
    left_ankle: TryOnPosePointModel | None = Field(default=None, alias="leftAnkle")
    right_ankle: TryOnPosePointModel | None = Field(default=None, alias="rightAnkle")
    chin_y: float | None = Field(default=None, alias="chinY", ge=0.0, le=1.0)
    face_box: TryOnFaceBoxModel | None = Field(default=None, alias="faceBox")
    landmarks: list[dict[str, Any]] | None = None


class CreateSessionRequestBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    temp_image_id: str = Field(alias="tempImageId", min_length=1)
    object_key: str = Field(alias="objectKey", min_length=1)
    sha256_hash: str = Field(alias="sha256Hash", min_length=16, max_length=128)
    mode: Literal["SINGLE", "MIX_MATCH_OUTFIT"] = "SINGLE"
    upper_product_id: str | None = Field(default=None, alias="upperProductId")
    upper_variant_id: str | None = Field(default=None, alias="upperVariantId")
    lower_product_id: str | None = Field(default=None, alias="lowerProductId")
    lower_variant_id: str | None = Field(default=None, alias="lowerVariantId")
    one_piece_product_id: str | None = Field(default=None, alias="onePieceProductId")
    one_piece_variant_id: str | None = Field(default=None, alias="onePieceVariantId")
    outerwear_product_id: str | None = Field(default=None, alias="outerwearProductId")
    outerwear_variant_id: str | None = Field(default=None, alias="outerwearVariantId")
    garments: list[SynthesizeGarmentBody] | None = None
    pose_landmarks: TryOnPoseLandmarksModel | list[dict[str, Any]] | None = Field(
        default=None,
        validation_alias=AliasChoices("poseLandmarks", "pose_landmarks"),
    )
    garment_category: str | None = Field(
        default=None,
        validation_alias=AliasChoices("garmentCategory", "garment_category"),
    )
    requires_full_body_framing: bool | None = Field(
        default=None,
        validation_alias=AliasChoices(
            "requiresFullBodyFraming",
            "requires_full_body_framing",
        ),
    )
    vision_hints: Any = Field(
        default=None,
        validation_alias=AliasChoices("visionHints", "vision_hints"),
    )
    privacy_consent: Any = Field(default=False, alias="privacyConsent")
    simulate_failure: bool = Field(default=False, alias="simulateFailure")


class CreateBookmarkRequestBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    session_id: str = Field(alias="sessionId", min_length=1)
    upper_sku_id: str | None = Field(default=None, alias="upperSkuId")
    lower_sku_id: str | None = Field(default=None, alias="lowerSkuId")
    one_piece_sku_id: str | None = Field(default=None, alias="onePieceSkuId")
    label: str | None = Field(default=None, max_length=120)


SIGNAL_TYPES = Literal[
    "OPEN_MODAL",
    "TRYON_COMPLETED",
    "SIZE_ADVISED",
    "ADD_TO_CART_AFTER_TRYON",
    "PURCHASE_AFTER_TRYON",
    "LIVE_VIDEO_HOTSWAP",
    "LIVE_VIDEO_SNAPSHOT",
    "MO_PHONG_THU",
    "THU_THANH_CONG",
    "THEM_GIO_SAU_THU",
    "MUA_SAU_THU",
]


class CreateSignalRequestBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    product_id: str = Field(alias="productId", min_length=1)
    sku_id: str | None = Field(
        default=None,
        validation_alias=AliasChoices("skuId", "variantId", "sku_id", "variant_id"),
    )
    sku_code: str | None = Field(default=None, alias="skuCode")
    size_code: str | None = Field(default=None, alias="sizeCode")
    session_id: str | None = Field(default=None, alias="sessionId")
    signal_type: SIGNAL_TYPES | None = Field(default=None, alias="signalType")
    event_type: SIGNAL_TYPES | None = Field(default=None, alias="eventType")


class LookbookGenerateRequestBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    product_id: str | None = Field(
        default=None,
        validation_alias=AliasChoices("productId", "garmentProductId", "spuId", "product_id"),
    )
    variant_id: str | None = Field(default=None, alias="variantId")
    garment_image_url: str | None = Field(default=None, alias="garmentImageUrl")
    garment_image_data_url: str | None = Field(default=None, alias="garmentImageDataUrl")
    model_image_url: str | None = Field(default=None, alias="modelImageUrl")
    model_image_data_url: str | None = Field(default=None, alias="modelImageDataUrl")
    virtual_model_code: str | None = Field(default=None, alias="virtualModelCode")
    season_slug: str | None = Field(default=None, alias="seasonSlug")
    season_name: str | None = Field(default=None, alias="seasonName")
    garment_category: str | None = Field(default=None, alias="garmentCategory")
    lighting_preset: Literal["morning", "atelier", "evening"] | None = Field(
        default=None,
        alias="lightingPreset",
    )
    scene_prompt: str | None = Field(
        default=None,
        validation_alias=AliasChoices("scenePrompt", "promptNotes", "scene_prompt"),
        max_length=500,
    )
    product_name: str | None = Field(
        default=None,
        validation_alias=AliasChoices("productName", "garmentTitle", "product_name"),
    )


class StreamOfferRequestBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    session_id: str | None = Field(default=None, alias="sessionId")
    sdp: str = Field(min_length=1)
    type: Literal["offer"] = "offer"
    privacy_consent: Any = Field(default=False, alias="privacyConsent")
    garment_product_id: str | None = Field(
        default=None,
        validation_alias=AliasChoices("garmentProductId", "garmentId", "productId"),
    )
    garment_variant_id: str | None = Field(default=None, alias="garmentVariantId")
    garment_category: str | None = Field(default=None, alias="garmentCategory")
    garment_name: str | None = Field(
        default=None,
        validation_alias=AliasChoices("garmentName", "garment_name", "title"),
    )
    garment_image_url: str | None = Field(default=None, alias="garmentImageUrl")
    garment_image_b64: str | None = Field(
        default=None,
        validation_alias=AliasChoices("garmentImageB64", "garment_image_b64", "garmentImageDataUrl"),
    )
    ice_candidates: list[dict[str, Any]] | None = Field(default=None, alias="iceCandidates")
    max_duration_seconds: int | None = Field(
        default=None,
        validation_alias=AliasChoices("maxDurationSeconds", "maxSeconds"),
    )


class StreamHotSwapRequestBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    privacy_consent: Any = Field(default=False, alias="privacyConsent")
    garment_image_b64: str | None = Field(
        default=None,
        validation_alias=AliasChoices("garmentImageB64", "garment_image_b64", "garmentImageDataUrl"),
    )
    garment_image_url: str | None = Field(
        default=None,
        validation_alias=AliasChoices("garmentImageUrl", "garment_image_url"),
    )
    garment_name: str | None = Field(
        default=None,
        validation_alias=AliasChoices("garmentName", "garment_name", "title"),
    )
    cloth_type: str | None = Field(
        default=None,
        validation_alias=AliasChoices("clothType", "cloth_type", "garmentCategory"),
    )


class MotionClipRequestBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    session_id: str | None = Field(default=None, alias="sessionId")
    privacy_consent: Any = Field(default=False, alias="privacyConsent")
    frames_b64: list[str] | None = Field(
        default=None,
        validation_alias=AliasChoices("framesB64", "frames_b64"),
    )
    video_b64: str | None = Field(
        default=None,
        validation_alias=AliasChoices("videoB64", "video_b64"),
    )
    garment_image_b64: str | None = Field(
        default=None,
        validation_alias=AliasChoices("garmentImageB64", "garment_image_b64", "garmentImageDataUrl"),
    )
    garment_image_url: str | None = Field(
        default=None,
        validation_alias=AliasChoices("garmentImageUrl", "garment_image_url"),
    )
    cloth_type: str | None = Field(
        default=None,
        validation_alias=AliasChoices("clothType", "cloth_type"),
    )
    garment_category: str | None = Field(
        default=None,
        validation_alias=AliasChoices("garmentCategory", "garment_category"),
    )
    engine: str = Field(default="catv2ton")
    duration_seconds: float | None = Field(
        default=None,
        validation_alias=AliasChoices("durationSeconds", "duration_seconds"),
    )
    fps: int = Field(default=16, ge=4, le=30)


class StreamTokenRequestBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    session_id: str | None = Field(default=None, alias="sessionId")
    privacy_consent: Any = Field(default=False, alias="privacyConsent")
    cloth_type: str | None = Field(default=None, alias="clothType")


class TestExpireSessionBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    session_id: str | None = Field(default=None, alias="sessionId")
    temp_image_id: str | None = Field(default=None, alias="tempImageId")


class SeasonRestyleSelectionBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    slot_key: Literal["TOP", "BOTTOM", "ONE_PIECE", "OUTERWEAR", "ACCESSORY"] = Field(
        alias="slotKey"
    )
    product_id: str = Field(alias="productId", min_length=1)
    variant_id: str = Field(alias="variantId", min_length=1)
    color_hex: str = Field(alias="colorHex", min_length=4, max_length=16)
    color_key: str | None = Field(default=None, alias="colorKey")
    sheen: Literal["silk", "linen", "tweed", "leather"] | None = None


class SeasonRestyleRequestBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    selections: list[SeasonRestyleSelectionBody] = Field(min_length=1)
    combo_key: str | None = Field(default=None, alias="comboKey")
    hash: str | None = Field(default=None, alias="hash")


_SAFE_SEASON_SLUG_RE = re.compile(r"^[a-z0-9-]+$")
_SHA256_HEX_RE = re.compile(r"^[a-f0-9]{64}$")
_SEASON_LOOKBOOK_W = 960
_SEASON_LOOKBOOK_H = 1200

_DEFAULT_OPTICAL_PROFILES: dict[str, dict[str, Any]] = {
    "silk": {"sheen": "silk", "specularIntensity": 0.45, "shadowDepth": 0.34},
    "linen": {"sheen": "linen", "specularIntensity": 0.16, "shadowDepth": 0.28},
    "tweed": {"sheen": "tweed", "specularIntensity": 0.18, "shadowDepth": 0.38},
    "leather": {"sheen": "leather", "specularIntensity": 0.50, "shadowDepth": 0.35},
}

_SLOT_DEFAULT_SHEEN: dict[str, str] = {
    "TOP": "silk",
    "BOTTOM": "silk",
    "ONE_PIECE": "silk",
    "OUTERWEAR": "tweed",
    "ACCESSORY": "leather",
}

_SEASON_MANIFEST_CACHE: dict[str, Any] = {
    "path": None,
    "mtime": -1.0,
    "by_slug": {},
}


def _resolve_seasons_lookbook_dir() -> Path:
    return REPO_ROOT / "apps" / "storefront" / "public" / "seasons-lookbook"


def _resolve_lookbook_asset_path(lookbook_dir: Path, raw_asset_url: str) -> Path | None:
    """Safely resolve a relative seasonal lookbook asset URL inside storefront public or lookbook_dir."""
    cleaned = raw_asset_url.strip().split("?", 1)[0].lstrip("/")
    if not cleaned:
        return None

    public_dir = (REPO_ROOT / "apps" / "storefront" / "public").resolve()
    resolved_lookbook_dir = lookbook_dir.resolve()

    # 1. Try direct resolution relative to apps/storefront/public (e.g. /images/...)
    try:
        public_candidate = (public_dir / cleaned).resolve()
        public_candidate.relative_to(public_dir)
        if public_candidate.is_file():
            return public_candidate
    except ValueError:
        pass

    # 2. Strip known URL prefixes and resolve inside lookbook_dir
    rel = cleaned
    for prefix in ("seasons-lookbook/",):
        if rel.startswith(prefix):
            rel = rel[len(prefix) :]
            break
    try:
        local_candidate = (resolved_lookbook_dir / rel).resolve()
        local_candidate.relative_to(resolved_lookbook_dir)
        if local_candidate.is_file():
            return local_candidate
    except ValueError:
        pass

    return None


def _load_seasons_manifest_map() -> dict[str, dict[str, Any]]:
    base_dir = _resolve_seasons_lookbook_dir()
    manifest_path = base_dir / "manifest.json"
    if not manifest_path.is_file():
        return _SEASON_MANIFEST_CACHE["by_slug"]
    try:
        mtime = manifest_path.stat().st_mtime
    except OSError:
        return _SEASON_MANIFEST_CACHE["by_slug"]

    if (
        _SEASON_MANIFEST_CACHE["path"] == str(manifest_path)
        and _SEASON_MANIFEST_CACHE["mtime"] == mtime
    ):
        return _SEASON_MANIFEST_CACHE["by_slug"]

    try:
        raw = json.loads(manifest_path.read_text(encoding="utf-8"))
        entries: list[dict[str, Any]] = []
        if isinstance(raw, list):
            entries = [e for e in raw if isinstance(e, dict)]
        elif isinstance(raw, dict):
            if isinstance(raw.get("seasons"), list):
                entries = [e for e in raw["seasons"] if isinstance(e, dict)]
            elif isinstance(raw.get("items"), list):
                entries = [e for e in raw["items"] if isinstance(e, dict)]
            else:
                for k, v in raw.items():
                    if isinstance(v, dict):
                        entries.append({"seasonSlug": v.get("seasonSlug") or v.get("slug") or k, **v})
        by_slug: dict[str, dict[str, Any]] = {}
        for item in entries:
            slug = str(item.get("seasonSlug") or item.get("slug") or "").strip().lower()
            if slug:
                by_slug[slug] = item
        _SEASON_MANIFEST_CACHE["path"] = str(manifest_path)
        _SEASON_MANIFEST_CACHE["mtime"] = mtime
        _SEASON_MANIFEST_CACHE["by_slug"] = by_slug
        return by_slug
    except Exception:
        return _SEASON_MANIFEST_CACHE["by_slug"]


def _parse_hex_rgb(hex_color: str) -> tuple[int, int, int]:
    cleaned = hex_color.strip().lstrip("#")
    if len(cleaned) == 3:
        cleaned = "".join(ch * 2 for ch in cleaned)
    if len(cleaned) != 6:
        return (23, 22, 21)
    try:
        return (
            int(cleaned[0:2], 16),
            int(cleaned[2:4], 16),
            int(cleaned[4:6], 16),
        )
    except ValueError:
        return (23, 22, 21)


def _resolve_slot_mask_and_profile(
    *,
    lookbook_dir: Path,
    season_slug: str,
    slot_key: str,
    explicit_sheen: str | None,
    manifest_season: dict[str, Any] | None,
) -> tuple[Path | None, dict[str, Any]]:
    slot_lower = slot_key.lower()
    default_sheen = explicit_sheen or _SLOT_DEFAULT_SHEEN.get(slot_key, "silk")
    profile = dict(_DEFAULT_OPTICAL_PROFILES.get(default_sheen, _DEFAULT_OPTICAL_PROFILES["silk"]))
    mask_path: Path | None = None

    if manifest_season and isinstance(manifest_season.get("wearableSlots"), list):
        for slot in manifest_season["wearableSlots"]:
            if not isinstance(slot, dict):
                continue
            if str(slot.get("slotKey") or "").upper() != slot_key:
                continue
            raw_profile = slot.get("materialOpticalProfile")
            if isinstance(raw_profile, dict):
                if not explicit_sheen and raw_profile.get("sheen") in _DEFAULT_OPTICAL_PROFILES:
                    profile["sheen"] = str(raw_profile["sheen"])
                if isinstance(raw_profile.get("specularIntensity"), (int, float)):
                    profile["specularIntensity"] = float(raw_profile["specularIntensity"])
                if isinstance(raw_profile.get("shadowDepth"), (int, float)):
                    profile["shadowDepth"] = float(raw_profile["shadowDepth"])
            raw_mask = str(slot.get("garmentRegionMask") or "").strip()
            if raw_mask:
                resolved_mask = _resolve_lookbook_asset_path(lookbook_dir, raw_mask)
                if resolved_mask is not None:
                    mask_path = resolved_mask
            break

    if mask_path is None:
        slot_dash = slot_lower.replace("_", "-")
        for candidate in (
            lookbook_dir / "masks" / f"{season_slug}-mask-{slot_lower}.png",
            lookbook_dir / "masks" / f"{season_slug}-mask-{slot_dash}.png",
            lookbook_dir / "masks" / f"{season_slug}-mask-{slot_lower}.webp",
            lookbook_dir / season_slug / f"mask-{slot_lower}.png",
            lookbook_dir / season_slug / f"mask-{slot_dash}.png",
            lookbook_dir / season_slug / f"mask-{slot_lower}.webp",
        ):
            if candidate.is_file():
                mask_path = candidate
                break

    return mask_path, profile


def _apply_photometric_slot_recolor(
    working_bgr: np.ndarray,
    orig_lab: np.ndarray,
    mask_alpha: np.ndarray,
    *,
    color_hex: str,
    profile: dict[str, Any],
) -> np.ndarray:
    """Photometric CIE-LAB luminance + specular sheen + ambient context relighting."""
    active = mask_alpha > 0.04
    if not np.any(active):
        return working_bgr

    core = mask_alpha > 0.5
    if int(np.count_nonzero(core)) < 32:
        core = active

    tr, tg, tb = _parse_hex_rgb(color_hex)
    target_lab = cv2.cvtColor(np.uint8([[[tb, tg, tr]]]), cv2.COLOR_BGR2LAB)[0, 0].astype(
        np.float32
    )
    t_l, t_a, t_b = float(target_lab[0]), float(target_lab[1]), float(target_lab[2])

    sheen = str(profile.get("sheen") or "silk")
    specular = float(np.clip(profile.get("specularIntensity", 0.4), 0.0, 1.0))
    shadow_depth = float(np.clip(profile.get("shadowDepth", 0.34), 0.0, 1.0))

    l_orig = orig_lab[:, :, 0]
    a_orig = orig_lab[:, :, 1]
    b_orig = orig_lab[:, :, 2]

    # 1. Intrinsic shading & fold map relative to fabric median luminance
    l_p10, l_med, l_p92 = np.percentile(l_orig[core], [10, 50, 92])
    l_span = max(18.0, float(l_p92 - l_p10))
    rel = np.clip((l_orig - float(l_med)) / l_span, -1.65, 1.65)

    # 2. Material optical luminance + specular sheen response
    if t_l < 95.0:
        dark_factor = max(0.0, (95.0 - t_l) / 95.0)
        fold_amp = 24.0 + 18.0 * (1.0 - dark_factor) + 12.0 * shadow_depth
        ridge = np.power(np.clip((rel - 0.14) / 0.86, 0.0, 1.0), 1.6)
        sheen_gain = 46.0 if sheen == "silk" else (54.0 if sheen == "leather" else 18.0)
        sheen_lift = ridge * specular * sheen_gain
        chroma_atten = 1.0 - 0.34 * ridge * specular
    else:
        fold_amp = 38.0 + 16.0 * shadow_depth
        ridge = np.power(np.clip((rel - 0.22) / 0.78, 0.0, 1.0), 1.75)
        sheen_gain = 24.0 if sheen == "silk" else (28.0 if sheen == "leather" else 10.0)
        sheen_lift = ridge * specular * sheen_gain
        chroma_atten = 1.0 - 0.18 * ridge * specular

    # Preserve weave micro-texture for tweed & linen
    micro_detail = np.zeros_like(l_orig)
    if sheen in ("tweed", "linen"):
        blurred_l = cv2.GaussianBlur(l_orig, (7, 7), 0)
        micro_weight = 0.52 if sheen == "tweed" else 0.32
        micro_detail = (l_orig - blurred_l) * micro_weight

    l_new = np.clip(t_l + rel * fold_amp + sheen_lift + micro_detail, 4.0, 252.0)

    # 3. Context ambient relighting (7% chromatic bleed from surrounding scene light)
    mask_u8 = (mask_alpha > 0.12).astype(np.uint8)
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (19, 19))
    ring = (cv2.dilate(mask_u8, kernel, iterations=1) > 0) & (mask_u8 == 0)
    if int(np.count_nonzero(ring)) >= 32:
        amb_a = float(np.median(a_orig[ring]))
        amb_b = float(np.median(b_orig[ring]))
    else:
        amb_a = 128.0
        amb_b = 131.0

    ambient_weight = 0.07
    a_new = np.clip(
        128.0 + (t_a - 128.0) * chroma_atten * (1.0 - ambient_weight) + (amb_a - 128.0) * ambient_weight,
        1.0,
        254.0,
    )
    b_new = np.clip(
        128.0 + (t_b - 128.0) * chroma_atten * (1.0 - ambient_weight) + (amb_b - 128.0) * ambient_weight,
        1.0,
        254.0,
    )

    # 4. Soft contact edge ambient occlusion (subtle 3% shadow along feathered boundary)
    edge_band = np.clip(1.0 - np.abs(mask_alpha - 0.5) * 2.0, 0.0, 1.0)
    l_new = np.clip(l_new * (1.0 - 0.03 * edge_band), 4.0, 252.0)

    recolored_lab = np.stack([l_new, a_new, b_new], axis=-1).astype(np.uint8)
    recolored_bgr = cv2.cvtColor(recolored_lab, cv2.COLOR_LAB2BGR).astype(np.float32)

    alpha_3 = mask_alpha[:, :, None]
    return working_bgr * (1.0 - alpha_3) + recolored_bgr * alpha_3


def _render_season_restyle_sync(
    *,
    season_slug: str,
    selections: list[SeasonRestyleSelectionBody],
) -> bytes:
    lookbook_dir = _resolve_seasons_lookbook_dir()
    manifest_map = _load_seasons_manifest_map()
    manifest_season = manifest_map.get(season_slug)

    base_path: Path | None = None
    if manifest_season and isinstance(manifest_season.get("baseEditorialImageUrl"), str):
        base_path = _resolve_lookbook_asset_path(
            lookbook_dir,
            str(manifest_season["baseEditorialImageUrl"]),
        )

    if base_path is None:
        for candidate in (
            lookbook_dir / "lookbooks" / f"{season_slug}-base.webp",
            lookbook_dir / season_slug / "base.webp",
        ):
            if candidate.is_file():
                base_path = candidate
                break

    if base_path is None or not base_path.is_file():
        raise FileNotFoundError(f"Base editorial image not found for season '{season_slug}'")

    base_raw = cv2.imread(str(base_path), cv2.IMREAD_COLOR)
    if base_raw is None or base_raw.size == 0:
        raise ValueError(f"Failed to decode base editorial image '{base_path}'")

    if base_raw.shape[1] != _SEASON_LOOKBOOK_W or base_raw.shape[0] != _SEASON_LOOKBOOK_H:
        base_bgr = cv2.resize(
            base_raw,
            (_SEASON_LOOKBOOK_W, _SEASON_LOOKBOOK_H),
            interpolation=cv2.INTER_LANCZOS4,
        )
    else:
        base_bgr = base_raw

    orig_lab = cv2.cvtColor(base_bgr, cv2.COLOR_BGR2LAB).astype(np.float32)
    working_bgr = base_bgr.astype(np.float32)

    for sel in selections:
        mask_path, profile = _resolve_slot_mask_and_profile(
            lookbook_dir=lookbook_dir,
            season_slug=season_slug,
            slot_key=sel.slot_key,
            explicit_sheen=sel.sheen,
            manifest_season=manifest_season,
        )
        if mask_path is None:
            continue

        mask_img = cv2.imread(str(mask_path), cv2.IMREAD_UNCHANGED)
        if mask_img is None or mask_img.size == 0:
            continue

        if mask_img.ndim == 3 and mask_img.shape[2] == 4:
            alpha = mask_img[:, :, 3].astype(np.float32) / 255.0
        elif mask_img.ndim == 3:
            alpha = cv2.cvtColor(mask_img, cv2.COLOR_BGR2GRAY).astype(np.float32) / 255.0
        else:
            alpha = mask_img.astype(np.float32) / 255.0

        if alpha.shape[1] != _SEASON_LOOKBOOK_W or alpha.shape[0] != _SEASON_LOOKBOOK_H:
            alpha = cv2.resize(
                alpha,
                (_SEASON_LOOKBOOK_W, _SEASON_LOOKBOOK_H),
                interpolation=cv2.INTER_LINEAR,
            )

        alpha = np.clip(alpha, 0.0, 1.0)
        working_bgr = _apply_photometric_slot_recolor(
            working_bgr,
            orig_lab,
            alpha,
            color_hex=sel.color_hex,
            profile=profile,
        )

    out_u8 = np.clip(working_bgr, 0, 255).astype(np.uint8)
    ok, encoded = cv2.imencode(
        ".webp",
        out_u8,
        [int(cv2.IMWRITE_WEBP_QUALITY), 88],
    )
    if not ok:
        raise RuntimeError("Failed to encode seasonal restyle WebP output")
    return encoded.tobytes()


# =============================================================================
# 1. Privacy Gate, Dual Quota & Presigned PUT Upload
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


@v1_router.post("/upload-url")
async def create_upload_url(
    request: Request,
    body: UploadUrlRequestBody,
) -> JSONResponse:
    settings, db, minio, cache_quota, _, _, _ = _get_services(request)
    user_id, guest_session_id, client_ip, loyalty_tier, _ = extract_caller_context(request)

    # Shield 4: Explicit privacyConsent=true is mandatory
    PrivacyConsentAndRoomAuthGuard.require_privacy_consent(body.privacy_consent)

    ext = ALLOWED_UPLOAD_CONTENT_TYPES.get(body.content_type.strip().lower())
    if not ext:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message="Unsupported contentType. Allowed values: image/jpeg, image/png, image/webp.",
        )

    if body.file_size_bytes <= 0 or body.file_size_bytes > MAX_UPLOAD_BYTES:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message=f"fileSizeBytes must be between 1 and {MAX_UPLOAD_BYTES} bytes (10 MB).",
        )

    if body.file_header_base64:
        sample_bytes = _decode_image_data_url(body.file_header_base64)
        # Shield 3: Strict Magic Bytes check
        MagicBytesAndPillowSanitizer.validate_magic_bytes_strict(sample_bytes)

    quota_snap = await cache_quota.get_dual_quota(
        user_id=user_id,
        ip_address=client_ip,
        loyalty_tier=loyalty_tier,
    )
    if not quota_snap.allowed:
        raise TryOnApiError(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            code="QUOTA_EXCEEDED",
            message="Daily AI Try-On quota exhausted.",
            details={
                "reason": quota_snap.reason,
                "remainingQuota": quota_snap.remaining_quota,
                "dailyLimit": quota_snap.daily_limit,
                "ipRemaining": quota_snap.ip_remaining,
            },
        )

    now = utcnow()
    temp_image_id = str(uuid4())
    object_key = f"uploads/{temp_image_id}.{ext}"
    put_expires_at = now + timedelta(seconds=settings.tryon_presign_put_ttl_seconds)
    purge_at = now + timedelta(minutes=settings.tryon_purge_ttl_minutes)

    upload_url = await minio.generate_presigned_put_url(
        key=object_key,
        content_type=body.content_type.strip().lower(),
        expires_in=settings.tryon_presign_put_ttl_seconds,
    )

    async with db.session() as db_sess:
        db_sess.add(
            TempUserImage(
                id=temp_image_id,
                user_id=user_id,
                guest_session_id=guest_session_id,
                ip_address=client_ip,
                source=body.source,
                minio_object_key=object_key,
                sha256_hash=body.sha256_hash.strip().lower(),
                pose_score=float(body.pose_score),
                privacy_consent=True,
                expires_at=purge_at,
                is_purged=False,
                purged_at=None,
                created_at=now,
            )
        )
        await db_sess.commit()

    return build_api_response(
        {
            "uploadUrl": upload_url,
            "objectKey": object_key,
            "tempImageId": temp_image_id,
            "expiresAt": put_expires_at.isoformat(),
            "purgeAt": purge_at.isoformat(),
            "remainingQuota": quota_snap.remaining_quota,
            "dailyLimit": quota_snap.daily_limit,
        },
        request=request,
        status_code=status.HTTP_200_OK,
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
        form = await request.form()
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
        raw_bytes = await uploaded_file.read()  # type: ignore[union-attr]
    elif content_type_hdr.startswith("image/") or "application/octet-stream" in content_type_hdr:
        raw_consent = (
            request.query_params.get("privacyConsent")
            or request.headers.get("x-privacy-consent")
            or ""
        )
        consent_ok = PrivacyConsentAndRoomAuthGuard.parse_multipart_consent(raw_consent)
        raw_bytes = await request.body()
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


async def _handle_stage2_synthesize(
    request: Request,
    body: SynthesizeRequestBody,
) -> JSONResponse:
    settings, db, minio, cache_quota, _provider, worker, _ = _get_services(request)
    user_id, guest_session_id, client_ip, loyalty_tier, owner_key = extract_caller_context(request)
    is_privileged = is_privileged_tryon_caller(request, settings)
    correlation_id = getattr(request.state, "correlation_id", "")

    # Shield 4: Require explicit privacyConsent=true before any try-on processing
    PrivacyConsentAndRoomAuthGuard.require_privacy_consent(body.privacy_consent)

    raw_bytes: bytes | None = None
    existing_object_key: str | None = None
    existing_temp_image_id: str | None = body.temp_image_id

    if body.person_image_data_url:
        raw_bytes = _decode_image_data_url(body.person_image_data_url)
        # Shield 3: Strict Magic Bytes check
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

        # Shield 4: Enforce strict ownership of personObjectKey BEFORE reading or deleting from MinIO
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
                matched_temp: TempUserImage | None = None
                if body.temp_image_id:
                    for tr in temp_rows:
                        if tr.id == body.temp_image_id:
                            matched_temp = tr
                            break
                if matched_temp is None:
                    matched_temp = temp_rows[0]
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
                    allowed_owner_prefixes: list[str] = []
                    if user_id:
                        allowed_owner_prefixes.extend(
                            (
                                f"uploads/user-{user_id}/",
                                f"uploads/{user_id}/",
                                f"users/{user_id}/",
                            )
                        )
                    elif guest_session_id:
                        allowed_owner_prefixes.extend(
                            (
                                f"uploads/guest-{guest_session_id}/",
                                f"guests/{guest_session_id}/",
                            )
                        )
                    if not any(
                        existing_object_key.startswith(pfx)
                        for pfx in allowed_owner_prefixes
                    ):
                        raise RoomAuthorizationError(
                            "Access denied: personObjectKey is not owned by the caller."
                        )

        raw_bytes = await minio.get_object_bytes(key=existing_object_key)
        if not raw_bytes:
            raise TryOnApiError(
                status_code=status.HTTP_400_BAD_REQUEST,
                code="INVALID_IMAGE_MAGIC_BYTES",
                message="Không tìm thấy ảnh chân dung hợp lệ trong atelier-private-tryon.",
            )
        try:
            detected_mime, detected_ext = MagicBytesAndPillowSanitizer.validate_magic_bytes_strict(
                raw_bytes,
                max_bytes=MAX_UPLOAD_BYTES,
            )
        except Exception:
            await minio.delete_object(key=existing_object_key)
            raise
        person_frame_sha256 = hashlib.sha256(raw_bytes).hexdigest()
    else:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message="Cần cung cấp personImageDataUrl hoặc personObjectKey để thử đồ AI.",
        )

    # Shield 2: Validate every garmentImageUrl (Anti-SSRF + MinIO public/garment bucket lock) BEFORE enqueuing
    req_garment_category = (body.garment_category or "").strip() or None
    req_requires_full_body = body.requires_full_body_framing
    garment_dicts: list[dict[str, Any]] = []
    for g in body.garments:
        g_url = g.garment_image_url.strip()
        if g_url:
            OutboundUrlAndSsrfGuard.validate_garment_source_url(
                g_url,
                minio_endpoint_url=settings.minio_endpoint_url,
                allowed_minio_buckets=(minio.garments_bucket, minio.public_bucket),
                private_bucket=minio.private_bucket,
            )
        g_category = (g.garment_category or "").strip() or req_garment_category
        raw_slot = g.slot
        if "slot" not in g.model_fields_set and g_category:
            raw_slot = g_category
        g_full_body = (
            g.requires_full_body_framing
            if g.requires_full_body_framing is not None
            else req_requires_full_body
        )
        garment_dicts.append(
            {
                "productId": g.product_id.strip(),
                "variantId": g.variant_id.strip(),
                "slot": normalize_garment_slot(raw_slot),
                "name": g.name.strip(),
                "garmentImageUrl": g_url,
                "colorHex": g.color_hex.strip() if g.color_hex else None,
                "colorName": g.color_name.strip() if g.color_name else None,
                "garmentCategory": g_category,
                "requiresFullBodyFraming": g_full_body,
            }
        )
    ordered_garments = sort_garments_physically(garment_dicts)[:3]
    step_total = len(ordered_garments)
    raw_mode = (body.mode or "SINGLE").strip().upper()
    effective_mode = "OUTFIT" if (raw_mode in ("OUTFIT", "MIX_MATCH_OUTFIT") or step_total >= 2) else "SINGLE"

    cache_key = compute_v2_cache_key(
        person_frame_sha256=person_frame_sha256,
        garments=ordered_garments,
        lighting_preset=body.lighting_preset,
        owner_key=owner_key,
    )
    cache_digest = cache_key.split(":")[-1]
    now = utcnow()

    # 1. Check Redis `tryon:v2:` Content-Hash Cache BEFORE quota deduction (< 300ms, ZERO quota deduction!)
    if not body.simulate_failure:
        cached = await cache_quota.get_cached(cache_key)
        cached_object_key = (
            str(cached.get("resultObjectKey"))
            if isinstance(cached, dict) and cached.get("resultObjectKey")
            else None
        )
        if cached_object_key and await minio.head_object(key=cached_object_key):
            quota_snap = await cache_quota.get_dual_quota(
                user_id=user_id,
                ip_address=client_ip,
                loyalty_tier=loyalty_tier,
            )
            cached_job_id = str(
                cached.get("jobId") or cached.get("sessionId") or str(uuid4())
            )
            expires_at_iso = str(
                cached.get("expiresAt")
                or (now + timedelta(minutes=settings.tryon_purge_ttl_minutes)).isoformat()
            )
            expires_in_seconds = _compute_expires_in_seconds(
                expires_at_iso,
                default_ttl=settings.tryon_presign_get_ttl_seconds,
            )
            if expires_in_seconds <= 0:
                expires_in_seconds = settings.tryon_presign_get_ttl_seconds
            result_url = await minio.generate_presigned_get_url(
                key=cached_object_key,
                expires_in=settings.tryon_presign_get_ttl_seconds,
            )
            cached_provider = str(cached.get("providerUsed") or "CACHE_HIT")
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
                    "providerUsed": cached_provider,
                    "providerBadge": CACHE_HIT_BADGE,
                    "providerDisplayBadge": CACHE_HIT_BADGE,
                    "expiresAt": expires_at_iso,
                    "expiresInSeconds": expires_in_seconds,
                    "quotaRemaining": quota_snap.remaining_quota,
                    "remainingQuota": quota_snap.remaining_quota,
                },
                request=request,
                status_code=status.HTTP_200_OK,
            )

    # 2. Cache MISS -> Check & atomically reserve Daily/Weekly Quota (429 if exceeded)
    quota_snap = await cache_quota.deduct_dual_quota(
        user_id=user_id,
        ip_address=client_ip,
        loyalty_tier=loyalty_tier,
    )
    if not quota_snap.allowed:
        raise TryOnApiError(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            code="QUOTA_EXCEEDED",
            message="Bạn đã dùng hết lượt thử đồ AI hôm nay. Vui lòng thử lại vào ngày mai hoặc xem lại các bộ đã lưu!",
            details={
                "reason": quota_snap.reason,
                "quotaRemaining": quota_snap.remaining_quota,
                "remainingQuota": quota_snap.remaining_quota,
                "dailyLimit": quota_snap.daily_limit,
                "ipRemaining": quota_snap.ip_remaining,
            },
        )

    # 3. Store normalized 768x1024 original portrait in locked-private MinIO bucket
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
        await minio.put_object_bytes(
            key=object_key,
            data=norm_bytes,
            content_type=norm_mime,
        )

    # Extract slot-specific product/variant IDs for relational DB compatibility
    upper_pid = upper_vid = lower_pid = lower_vid = one_piece_pid = one_piece_vid = None
    for g in ordered_garments:
        sl = g["slot"]
        pid = g["productId"] or None
        vid = g["variantId"] or None
        if sl in ("upper", "outerwear") and not upper_pid:
            upper_pid, upper_vid = pid, vid
        elif sl == "lower" and not lower_pid:
            lower_pid, lower_vid = pid, vid
        elif sl == "onePiece" and not one_piece_pid:
            one_piece_pid, one_piece_vid = pid, vid

    job_id = str(uuid4())
    async with db.session() as db_sess:
        existing_temp_row = await db_sess.get(TempUserImage, temp_image_id)
        if existing_temp_row is None:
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
                total_duration_ms=None,
                error_code=None,
                error_message=None,
                cache_key=cache_key,
                lighting_preset=body.lighting_preset,
                expires_at=expires_at,
                is_purged=False,
                purged_at=None,
                created_at=now,
                completed_at=None,
            )
        )
        await db_sess.flush()

        for step_idx, g in enumerate(ordered_garments, start=1):
            sl = g["slot"]
            cat = "LOWER" if sl == "lower" else ("OVERALL" if sl == "onePiece" else "UPPER")
            db_sess.add(
                TryOnJob(
                    id=str(uuid4()),
                    session_id=job_id,
                    step_order=step_idx,
                    product_id=g["productId"] or f"garment-{sl}",
                    garment_category=cat,
                    cache_hash=cache_digest,
                    status="QUEUED",
                    estimated_cost_usd=0.0,
                    created_at=now,
                )
            )

        # Record anonymous MO_PHONG_THU demand signal (ZERO personal image!)
        seen_pids: set[str] = set()
        recorded_demand_events: list[tuple[str, str, str | None]] = []
        for g in ordered_garments:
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
    }
    await cache_quota.set_job_state(
        job_id,
        {
            **queued_payload,
            "errorCode": None,
            "errorMessage": None,
        },
        ttl_seconds=settings.tryon_presign_get_ttl_seconds,
    )

    storefront_url = (
        getattr(settings, "storefront_url", None) or "http://127.0.0.1:3000"
    )
    effective_garment_category = req_garment_category or next(
        (
            str(g.get("garmentCategory")).strip()
            for g in ordered_garments
            if g.get("garmentCategory")
        ),
        None,
    )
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
    settings, db, minio, cache_quota, _, _, _ = _get_services(request)
    user_id, guest_session_id, client_ip, loyalty_tier, _ = extract_caller_context(request)
    is_privileged = is_privileged_tryon_caller(request, settings)

    live_state = await cache_quota.get_job_state(job_id)

    async with db.session() as db_sess:
        sess_row = await db_sess.get(TryOnSession, job_id)
        if sess_row is None and live_state is None:
            raise TryOnApiError(
                status_code=status.HTTP_404_NOT_FOUND,
                code="NOT_FOUND",
                message=f"Try-on job '{job_id}' not found.",
            )

        if sess_row is not None:
            # Shield 4: Strict owner identity check on job status endpoint
            PrivacyConsentAndRoomAuthGuard.assert_job_owner(
                job_user_id=sess_row.user_id,
                job_guest_session_id=sess_row.guest_session_id,
                caller_user_id=user_id,
                caller_guest_session_id=guest_session_id,
                is_privileged=is_privileged,
            )
        elif isinstance(live_state, dict):
            PrivacyConsentAndRoomAuthGuard.assert_job_owner(
                job_user_id=(
                    str(live_state.get("userId"))
                    if live_state.get("userId")
                    else None
                ),
                job_guest_session_id=(
                    str(live_state.get("guestSessionId"))
                    if live_state.get("guestSessionId")
                    else None
                ),
                caller_user_id=user_id,
                caller_guest_session_id=guest_session_id,
                is_privileged=is_privileged,
            )

        temp_img = (
            await db_sess.get(TempUserImage, sess_row.temp_image_id)
            if sess_row is not None
            else None
        )
        result_row = (
            (
                await db_sess.execute(
                    select(TryOnResult).where(TryOnResult.session_id == job_id)
                )
            ).scalar_one_or_none()
            if sess_row is not None
            else None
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

    # Derive canonical status & fields merging DB authority + Redis live progress
    raw_status = (
        sess_row.status
        if sess_row is not None
        else str(live_state.get("status") if live_state else "QUEUED")
    )
    if raw_status in ("PROCESSING_STEP_1", "PROCESSING_STEP_2"):
        normalized_status = "PROCESSING"
    else:
        normalized_status = raw_status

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
        live_pct = int(live_state.get("progressPct", 0) or 0)
        if live_pct > progress_pct:
            progress_pct = live_pct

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
            else (
                (sess_row.step_message if sess_row and sess_row.step_message else None)
                or live_stage_label
            )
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
            result_url = await minio.generate_presigned_get_url(
                key=result_row.result_object_key,
                expires_in=settings.tryon_presign_get_ttl_seconds,
            )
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
        else (
            str(live_state.get("userId"))
            if isinstance(live_state, dict) and live_state.get("userId")
            else None
        )
    )
    owner_guest_session_id = (
        sess_row.guest_session_id
        if sess_row is not None
        else (
            str(live_state.get("guestSessionId"))
            if isinstance(live_state, dict) and live_state.get("guestSessionId")
            else None
        )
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
            "cacheKey": (
                (sess_row.cache_key if sess_row else None)
                or (live_state.get("cacheKey") if live_state else None)
            ),
            "errorCode": (
                (sess_row.error_code if sess_row else None)
                or (live_state.get("errorCode") if live_state else None)
            ),
            "errorMessage": (
                (sess_row.error_message if sess_row else None)
                or (live_state.get("errorMessage") if live_state else None)
            ),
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

    # Shield 4: Require explicit privacyConsent=true
    PrivacyConsentAndRoomAuthGuard.require_privacy_consent(body.privacy_consent)

    async with db.session() as db_sess:
        temp_img = await db_sess.get(TempUserImage, body.temp_image_id)
        if temp_img is None or temp_img.is_purged:
            raise TryOnApiError(
                status_code=status.HTTP_404_NOT_FOUND,
                code="NOT_FOUND",
                message="Temporary portrait image not found or already purged.",
            )
        # Shield 4: Enforce strict TempUserImage owner check BEFORE reading MinIO object
        PrivacyConsentAndRoomAuthGuard.assert_job_owner(
            job_user_id=temp_img.user_id,
            job_guest_session_id=temp_img.guest_session_id,
            caller_user_id=user_id,
            caller_guest_session_id=guest_session_id,
            is_privileged=is_privileged,
        )
        object_key = temp_img.minio_object_key

    # Download uploaded bytes from atelier-private-tryon and enforce Shield 3 Magic Bytes
    raw_bytes = await minio.get_object_bytes(key=object_key)
    if not raw_bytes:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="INVALID_IMAGE_MAGIC_BYTES",
            message="Uploaded portrait object is missing or empty in atelier-private-tryon.",
        )

    try:
        MagicBytesAndPillowSanitizer.validate_magic_bytes_strict(
            raw_bytes,
            max_bytes=MAX_UPLOAD_BYTES,
        )
    except Exception:
        await minio.delete_object(key=object_key)
        now = utcnow()
        async with db.session() as db_sess:
            row = await db_sess.get(TempUserImage, body.temp_image_id)
            if row is not None:
                row.is_purged = True
                row.purged_at = now
                await db_sess.commit()
        raise

    # Server-derived portrait SHA-256 + caller owner_key (NEVER trust client-supplied sha256_hash alone!)
    server_person_sha256 = hashlib.sha256(raw_bytes).hexdigest()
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
        for g_item in body.garments:
            g_url = g_item.garment_image_url.strip()
            if g_url:
                OutboundUrlAndSsrfGuard.validate_garment_source_url(
                    g_url,
                    minio_endpoint_url=settings.minio_endpoint_url,
                    allowed_minio_buckets=(minio.garments_bucket, minio.public_bucket),
                    private_bucket=minio.private_bucket,
                )
            session_garments_list.append(
                {
                    "productId": g_item.product_id,
                    "variantId": g_item.variant_id,
                    "slot": g_item.slot,
                    "name": g_item.name or g_item.product_id,
                    "garmentImageUrl": g_url,
                    "colorHex": g_item.color_hex,
                    "colorName": g_item.color_name,
                    "garmentCategory": g_item.garment_category,
                    "requiresFullBodyFraming": g_item.requires_full_body_framing,
                }
            )
    elif body.outerwear_product_id:
        if body.one_piece_product_id:
            session_garments_list.append(
                {
                    "productId": body.one_piece_product_id,
                    "variantId": body.one_piece_variant_id,
                    "slot": "onePiece",
                }
            )
        else:
            if body.upper_product_id:
                session_garments_list.append(
                    {
                        "productId": body.upper_product_id,
                        "variantId": body.upper_variant_id,
                        "slot": "upper",
                    }
                )
            if body.lower_product_id:
                session_garments_list.append(
                    {
                        "productId": body.lower_product_id,
                        "variantId": body.lower_variant_id,
                        "slot": "lower",
                    }
                )
        session_garments_list.append(
            {
                "productId": body.outerwear_product_id,
                "variantId": body.outerwear_variant_id,
                "slot": "outerwear",
            }
        )

    use_stage2_for_session = bool(body.outerwear_product_id or body.garments)
    total_steps = (
        max(1, len(session_garments_list))
        if use_stage2_for_session
        else (2 if body.mode == "MIX_MATCH_OUTFIT" else 1)
    )
    now = utcnow()

    # Check Redis SHA-256 Content-Hash Cache (< 1s, 0đ, ZERO quota deduction!)
    if not body.simulate_failure:
        cached = await cache_quota.get_cached(cache_hash)
        cached_object_key = (
            str(cached.get("resultObjectKey"))
            if isinstance(cached, dict) and cached.get("resultObjectKey")
            else None
        )
        if cached_object_key and await minio.head_object(key=cached_object_key):
            quota_snap = await cache_quota.get_dual_quota(
                user_id=user_id,
                ip_address=client_ip,
                loyalty_tier=loyalty_tier,
            )
            session_id = str(uuid4())
            expires_at = now + timedelta(minutes=settings.tryon_purge_ttl_minutes)
            result_url = await minio.generate_presigned_get_url(
                key=cached_object_key,
                expires_in=settings.tryon_presign_get_ttl_seconds,
            )
            elapsed_ms = max(1, int((time.perf_counter() - started) * 1000))

            cached_badge = (
                str(cached.get("providerDisplayBadge"))
                if isinstance(cached, dict) and cached.get("providerDisplayBadge")
                else get_provider_display_badge(
                    str(cached.get("providerUsed"))
                    if isinstance(cached, dict) and cached.get("providerUsed")
                    else "CACHE_HIT"
                )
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
                        error_code=None,
                        error_message=None,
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
                        satisfaction_rating=None,
                        expires_at=expires_at,
                        created_at=now,
                    )
                )
                for pid in dict.fromkeys(
                    p
                    for p in (
                        body.upper_product_id,
                        body.lower_product_id,
                        body.one_piece_product_id,
                    )
                    if p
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
                    "resultUrl": result_url,
                    "expiresAt": expires_at.isoformat(),
                    "remainingQuota": quota_snap.remaining_quota,
                    "durationMs": elapsed_ms,
                },
                request=request,
                status_code=status.HTTP_200_OK,
            )

    # Cache Miss -> Atomically deduct 1 quota unit on Redis (user + IP)
    quota_snap = await cache_quota.deduct_dual_quota(
        user_id=user_id,
        ip_address=client_ip,
        loyalty_tier=loyalty_tier,
    )
    if not quota_snap.allowed:
        raise TryOnApiError(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            code="QUOTA_EXCEEDED",
            message="Daily AI Try-On quota exhausted.",
            details={
                "reason": quota_snap.reason,
                "remainingQuota": quota_snap.remaining_quota,
                "dailyLimit": quota_snap.daily_limit,
                "ipRemaining": quota_snap.ip_remaining,
            },
        )

    session_id = str(uuid4())
    session_expires_at = now + timedelta(minutes=settings.tryon_purge_ttl_minutes)
    initial_badge = get_provider_display_badge(provider.provider_type)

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
                total_duration_ms=None,
                error_code=None,
                error_message=None,
                created_at=now,
                completed_at=None,
            )
        )
        await db_sess.flush()

        if use_stage2_for_session and session_garments_list:
            for s_idx, g_dict in enumerate(session_garments_list, start=1):
                raw_slot = str(g_dict.get("slot") or "upper").strip().lower()
                j_cat = (
                    "LOWER"
                    if raw_slot == "lower"
                    else ("OVERALL" if raw_slot in ("onepiece", "one_piece", "overall") else "UPPER")
                )
                db_sess.add(
                    TryOnJob(
                        id=str(uuid4()),
                        session_id=session_id,
                        step_order=s_idx,
                        product_id=str(g_dict.get("productId") or f"garment-{s_idx}"),
                        garment_category=j_cat,
                        cache_hash=cache_hash,
                        status="QUEUED",
                        estimated_cost_usd=0.0,
                        created_at=now,
                    )
                )
        elif body.mode == "MIX_MATCH_OUTFIT":
            db_sess.add(
                TryOnJob(
                    id=str(uuid4()),
                    session_id=session_id,
                    step_order=1,
                    product_id=body.upper_product_id
                    or body.one_piece_product_id
                    or "garment-upper",
                    garment_category="UPPER",
                    cache_hash=cache_hash,
                    status="QUEUED",
                    estimated_cost_usd=0.0,
                    created_at=now,
                )
            )
            db_sess.add(
                TryOnJob(
                    id=str(uuid4()),
                    session_id=session_id,
                    step_order=2,
                    product_id=body.lower_product_id or "garment-lower",
                    garment_category="LOWER",
                    cache_hash=cache_hash,
                    status="QUEUED",
                    estimated_cost_usd=0.0,
                    created_at=now,
                )
            )
        else:
            if body.one_piece_product_id:
                single_cat = "OVERALL"
                single_pid = body.one_piece_product_id
            elif body.lower_product_id and not body.upper_product_id:
                single_cat = "LOWER"
                single_pid = body.lower_product_id
            else:
                single_cat = "UPPER"
                single_pid = body.upper_product_id or body.outerwear_product_id or "garment-upper"
            db_sess.add(
                TryOnJob(
                    id=str(uuid4()),
                    session_id=session_id,
                    step_order=1,
                    product_id=single_pid,
                    garment_category=single_cat,
                    cache_hash=cache_hash,
                    status="QUEUED",
                    estimated_cost_usd=0.0,
                    created_at=now,
                )
            )
        await db_sess.commit()

    pose_landmarks_payload = _serialize_pose_landmarks(body.pose_landmarks)
    session_garment_category = (body.garment_category or "").strip() or None
    session_requires_full_body = (
        bool(body.requires_full_body_framing)
        if body.requires_full_body_framing is not None
        else bool(
            body.one_piece_product_id
            or (body.lower_product_id and not body.upper_product_id)
        )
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
            pose_landmarks=pose_landmarks_payload,
            garment_category=session_garment_category,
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
    settings, db, minio, cache_quota, _, _, _ = _get_services(request)
    user_id, guest_session_id, client_ip, loyalty_tier, _ = extract_caller_context(request)
    is_privileged = is_privileged_tryon_caller(request, settings)

    async with db.session() as db_sess:
        sess_row = await db_sess.get(TryOnSession, session_id)
        if sess_row is None:
            raise TryOnApiError(
                status_code=status.HTTP_404_NOT_FOUND,
                code="NOT_FOUND",
                message=f"Try-on session '{session_id}' not found.",
            )

        # Shield 4: Strict owner match unless internal/admin caller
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

    is_purged = bool(
        (result_row is not None and result_row.is_purged)
        or (temp_img is not None and temp_img.is_purged)
    )

    result_url: str | None = None
    expires_at_iso: str | None = None
    purge_at_iso: str | None = None

    if result_row is not None:
        expires_at_iso = result_row.expires_at.isoformat()
        purge_at_iso = result_row.expires_at.isoformat()
        if sess_row.status == "COMPLETED" and not result_row.is_purged:
            result_url = await minio.generate_presigned_get_url(
                key=result_row.result_object_key,
                expires_in=settings.tryon_presign_get_ttl_seconds,
            )
    elif temp_img is not None:
        expires_at_iso = temp_img.expires_at.isoformat()
        purge_at_iso = temp_img.expires_at.isoformat()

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
            "purgeAt": purge_at_iso,
            "totalDurationMs": sess_row.total_duration_ms,
            "remainingQuota": quota_snap.remaining_quota,
            "isPurged": is_purged,
            "is_purged": is_purged,
            "createdAt": sess_row.created_at.isoformat(),
            "completedAt": (
                sess_row.completed_at.isoformat() if sess_row.completed_at else None
            ),
        },
        request=request,
    )


# =============================================================================
# 4. Bookmarks (Saved Try-On Looks, MAX 3 active per owner_key)
# =============================================================================


@v1_router.get("/bookmarks")
async def list_bookmarks(request: Request) -> JSONResponse:
    settings, db, minio, _, _, _, _ = _get_services(request)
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
        signed_url = await minio.generate_presigned_get_url(
            key=look.result_object_key,
            expires_in=settings.tryon_presign_get_ttl_seconds,
        )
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
                "resultUrl": signed_url,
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
    settings, db, minio, _, _, _, _ = _get_services(request)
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
        # Shield 4: Enforce session ownership BEFORE creating bookmark or signing resultUrl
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

    signed_url = await minio.generate_presigned_get_url(
        key=look.result_object_key,
        expires_in=settings.tryon_presign_get_ttl_seconds,
    )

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
            "resultUrl": signed_url,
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
    """
    Stage 2 Offline Multilayer Garment Parser:
    Accepts JSON `{ imageDataUrl?, imageUrl?, maxSuggestions?: 3 }` OR `multipart/form-data`.
    Enforces Zero-Trust Shields (Shield 2 Anti-SSRF for `imageUrl`, Shield 3 Magic Bytes & EXIF strip).
    Uses lazy-loaded `segformer_b2_clothes.onnx` + `segformer_b0_clothes.onnx` (CPU ONNX, ZERO torch,
    120s idle auto-unload) with OpenCV GrabCut fallback, and matches TryVibe catalog products.
    """
    settings, _, _, _, _, _, _ = _get_services(request)
    content_type_hdr = (request.headers.get("content-type") or "").lower()
    raw_bytes: bytes | None = None
    max_suggestions = 3

    if "multipart/form-data" in content_type_hdr:
        form = await request.form()
        raw_max = form.get("maxSuggestions") or form.get("max_suggestions")
        if raw_max is not None and str(raw_max).strip():
            try:
                max_suggestions = max(1, min(6, int(str(raw_max).strip())))
            except ValueError:
                max_suggestions = 3
        uploaded = form.get("file") or form.get("image")
        if uploaded is not None and hasattr(uploaded, "read"):
            raw_bytes = await uploaded.read()  # type: ignore[union-attr]
        else:
            raw_b64 = str(form.get("imageDataUrl") or "").strip()
            raw_url = str(form.get("imageUrl") or "").strip()
            if raw_b64:
                raw_bytes = _decode_image_data_url(raw_b64)
            elif raw_url:
                local_bytes = resolve_local_storefront_asset_bytes(raw_url)
                if local_bytes is not None:
                    raw_bytes = local_bytes
                else:
                    raw_bytes = await OutboundUrlAndSsrfGuard.safe_fetch_bytes(
                        raw_url,
                        allow_configured_minio=True,
                        minio_endpoint_url=settings.minio_endpoint_url,
                        max_bytes=MAX_UPLOAD_BYTES,
                    )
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
            local_bytes = resolve_local_storefront_asset_bytes(image_url)
            if local_bytes is not None:
                raw_bytes = local_bytes
            else:
                # Shield 2: Strict Anti-SSRF validation & capped download
                try:
                    raw_bytes = await OutboundUrlAndSsrfGuard.safe_fetch_bytes(
                        image_url,
                        allow_configured_minio=True,
                        minio_endpoint_url=settings.minio_endpoint_url,
                        max_bytes=MAX_UPLOAD_BYTES,
                    )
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


@v1_router.post("/garment/scan")
async def scan_garment_v1(request: Request) -> JSONResponse:
    """
    Zero-PII RAM-only Camera Garment Scan-to-Wear proxy (`:4009` -> `:4019/worker/scan-garment`).
    Validates Magic Bytes strictly in RAM (0 disk / 0 MinIO writes), forwards `X-TryOn-Worker-Secret`,
    and normalizes snake_case worker fields into canonical camelCase Storefront contract.
    """
    settings, _, _, _, _, _, _ = _get_services(request)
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
            message="Cần cung cấp trường ảnh 'imageBase64' (hoặc 'image_b64').",
        )

    raw_bytes = _decode_image_data_url(raw_image_str, max_bytes=MAX_GARMENT_SCAN_BYTES)
    MagicBytesAndPillowSanitizer.validate_magic_bytes_strict(
        raw_bytes,
        max_bytes=MAX_GARMENT_SCAN_BYTES,
    )

    raw_hint = payload.get("hintSlot") if "hintSlot" in payload else payload.get("hint_slot")
    hint_slot = _normalize_garment_route_slot(raw_hint, required=False)

    upstream_json = await _forward_worker_garment_json(
        settings=settings,
        worker_path="/worker/scan-garment",
        worker_payload={
            "image_b64": raw_image_str,
            "hint_slot": hint_slot,
        },
    )

    mapped = {
        "garmentRgbaDataUrl": str(
            upstream_json.get("garment_rgba_data_url")
            or upstream_json.get("garmentRgbaDataUrl")
            or ""
        ),
        "garmentStudioDataUrl": str(
            upstream_json.get("garment_studio_data_url")
            or upstream_json.get("garmentStudioDataUrl")
            or ""
        ),
        "detectedSlot": str(
            upstream_json.get("detected_slot")
            or upstream_json.get("detectedSlot")
            or (hint_slot or "upper")
        ),
        "sleeveStyle": str(
            upstream_json.get("sleeve_style")
            or upstream_json.get("sleeveStyle")
            or "short_sleeve"
        ),
        "sharpnessScore": float(
            upstream_json.get("sharpness_score", upstream_json.get("sharpnessScore", 0.0))
        ),
        "coverageRatio": float(
            upstream_json.get("coverage_ratio", upstream_json.get("coverageRatio", 0.0))
        ),
        "garmentBounds": _sanitize_garment_bounds(
            upstream_json.get("garment_bounds") or upstream_json.get("garmentBounds")
        ),
    }
    return build_stage2_response(
        mapped,
        request=request,
        status_code=status.HTTP_200_OK,
    )


@v1_router.post("/garment/extract-fitted-layer")
async def extract_fitted_layer_v1(request: Request) -> JSONResponse:
    """
    Zero-PII RAM-only CatVTON Fitted RGBA Layer extractor proxy
    (`:4009` -> `:4019/worker/extract-fitted-layer`) preserving 1:1 `768x1024` portrait coordinates.
    """
    settings, _, _, _, _, _, _ = _get_services(request)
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
            message="Cần cung cấp trường ảnh 'imageBase64' (hoặc 'image_b64').",
        )

    target_slot = _normalize_garment_route_slot(payload.get("slot"), required=True)
    assert target_slot is not None

    raw_bytes = _decode_image_data_url(raw_image_str, max_bytes=MAX_GARMENT_SCAN_BYTES)
    MagicBytesAndPillowSanitizer.validate_magic_bytes_strict(
        raw_bytes,
        max_bytes=MAX_GARMENT_SCAN_BYTES,
    )

    upstream_json = await _forward_worker_garment_json(
        settings=settings,
        worker_path="/worker/extract-fitted-layer",
        worker_payload={
            "image_b64": raw_image_str,
            "slot": target_slot,
        },
    )

    mapped = {
        "fittedRgbaDataUrl": str(
            upstream_json.get("fitted_rgba_data_url")
            or upstream_json.get("fittedRgbaDataUrl")
            or ""
        ),
        "detectedSlot": str(
            upstream_json.get("detected_slot")
            or upstream_json.get("detectedSlot")
            or target_slot
        ),
        "sleeveStyle": str(
            upstream_json.get("sleeve_style")
            or upstream_json.get("sleeveStyle")
            or "short_sleeve"
        ),
        "coverageRatio": float(
            upstream_json.get("coverage_ratio", upstream_json.get("coverageRatio", 0.0))
        ),
        "garmentBounds": _sanitize_garment_bounds(
            upstream_json.get("garment_bounds") or upstream_json.get("garmentBounds")
        ),
    }
    return build_stage2_response(
        mapped,
        request=request,
        status_code=status.HTTP_200_OK,
    )


ANIMATE_STILL_ALLOWED_PRESETS: frozenset[str] = frozenset(
    {"editorial_sway", "runway_zoom", "gentle_breeze"}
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
) -> Literal["editorial_sway", "runway_zoom", "gentle_breeze"]:
    if raw is None:
        return "editorial_sway"
    if not isinstance(raw, str):
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message="Trường 'preset' phải là chuỗi hợp lệ ('editorial_sway' | 'runway_zoom' | 'gentle_breeze').",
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
                "('editorial_sway' | 'runway_zoom' | 'gentle_breeze')."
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
        or payload.get("imageDataUrl")
        or payload.get("image_base64")
        or payload.get("image_b64")
        or ""
    ).strip()
    if not raw_image_str:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message="Cần cung cấp trường ảnh 'imageBase64' hợp lệ để tạo Ảnh Động 2.5D.",
        )

    raw_bytes = _decode_image_data_url(raw_image_str, max_bytes=MAX_UPLOAD_BYTES)
    MagicBytesAndPillowSanitizer.validate_magic_bytes_strict(
        raw_bytes,
        max_bytes=MAX_UPLOAD_BYTES,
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
    min_fps = 6 if mode in ("cloud_i2v", "auto") else 10
    try:
        fps = int(raw_fps) if raw_fps is not None else default_fps
    except (TypeError, ValueError) as exc:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message=f"Trường 'fps' phải là số nguyên trong khoảng {min_fps}..24.",
        ) from exc
    if not (min_fps <= fps <= 24):
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message=f"Trường 'fps' phải nằm trong khoảng {min_fps}..24.",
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

    # 3) Local Offline 2.5D Lookbook Reel (`:4019/v1/tryon/animate-still`)
    offline_fps = max(10, min(24, fps if raw_fps is not None else 18))
    target_url = _resolve_local_worker_animate_url(settings)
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
        async with httpx.AsyncClient(
            timeout=httpx.Timeout(ANIMATE_STILL_TIMEOUT_SECONDS, connect=4.0)
        ) as client:
            resp = await client.post(target_url, json=worker_payload, headers=headers)
    except httpx.HTTPError as exc:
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
    if fallback_from_cloud:
        mapped["fallbackFrom"] = "cloud_i2v"
    return build_stage2_response(
        mapped,
        request=request,
        status_code=status.HTTP_200_OK,
    )


class TryOnVisionInspectPayload(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    task: Literal["PORTRAIT_PREFLIGHT", "GARMENT_ANALYZE", "RESULT_STYLIST"]
    image_data_url: str = Field(
        alias="imageDataUrl",
        min_length=32,
        max_length=14_500_000,
    )
    privacy_consent: bool | None = Field(default=None, alias="privacyConsent")
    garment_summary: str | None = Field(
        default=None,
        alias="garmentSummary",
        max_length=240,
    )
    target_category: Literal["UPPER", "LOWER", "OVERALL", "NONE"] | None = Field(
        default=None,
        alias="targetCategory",
    )
    requires_full_body: bool | None = Field(default=None, alias="requiresFullBody")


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
    inspector = OllamaVisionInspector(settings=settings)
    result = await inspector.inspect(
        task=body.task,
        image_bytes=raw_bytes,
        garment_summary=body.garment_summary,
        target_category=body.target_category,
        requires_full_body=bool(body.requires_full_body),
    )
    return build_stage2_response(
        result,
        request=request,
        status_code=status.HTTP_200_OK,
    )


_MULTILAYER_SLOT_LABEL_VI: dict[str, str] = {
    "upper": "Áo thân trên",
    "outerwear": "Áo khoác ngoài",
    "lower": "Quần / Chân váy",
    "onePiece": "Đầm / Áo liền thân",
}
_VALID_SCAN_SLOTS: tuple[str, ...] = ("upper", "lower", "onePiece", "outerwear")
_VALID_SCAN_SLEEVES: frozenset[str] = frozenset({"sleeveless", "short_sleeve", "long_sleeve"})


class TryOnMultiLayerScanPayload(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    image_data_url: str = Field(
        validation_alias=AliasChoices(
            "imageDataUrl",
            "image_data_url",
            "imageBase64",
            "image_b64",
        ),
        min_length=32,
        max_length=14_500_000,
    )
    target_slots: list[Literal["upper", "lower", "onePiece", "outerwear"]] | None = Field(
        default=None,
        validation_alias=AliasChoices("targetSlots", "target_slots"),
        min_length=1,
        max_length=3,
    )
    garment_summary: str | None = Field(
        default=None,
        validation_alias=AliasChoices("garmentSummary", "garment_summary"),
        max_length=240,
    )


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
    started = time.perf_counter()
    settings, _, _, _, _, _, _ = _get_services(request)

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


def _build_stream_gpu_required_response(
    *,
    request: Request,
    session_id: str,
    stream_max_seconds: int,
    message: str | None = None,
    code: str = "REMOTE_STREAM_GPU_REQUIRED",
    extra_details: dict[str, Any] | None = None,
) -> JSONResponse:
    correlation_id = getattr(request.state, "correlation_id", "")
    resolved_msg = message or (
        "Gương Video Sống WebRTC (20–25 FPS) và Motion Clip (CatV2TON/MagicTryOn) yêu cầu máy chủ GPU rời 24 GB+ VRAM "
        "(REMOTE_STREAM_VTON_URL). Laptop RTX 3050 Ti 4 GB hiện tự động chạy chế độ "
        "HD Offline CatVTON 100% nội bộ."
    )
    details: dict[str, Any] = {
        "fallbackMode": "SELF_HOSTED_OFFLINE_HD",
        "streamMaxSeconds": stream_max_seconds,
    }
    if extra_details:
        details.update(extra_details)
    return JSONResponse(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        content={
            "success": False,
            "ok": False,
            "sessionId": session_id,
            "code": code,
            "errorCode": code,
            "message": resolved_msg,
            "fallbackMode": "SELF_HOSTED_OFFLINE_HD",
            "streamMaxSeconds": stream_max_seconds,
            "data": None,
            "error": {
                "code": code,
                "message": resolved_msg,
                "details": details,
            },
            "meta": {
                "correlationId": correlation_id,
                "timestamp": utcnow().isoformat(),
                "service": "ai-tryon",
            },
        },
    )


def _normalize_video_cloth_type(raw_category: str | None) -> str:
    cleaned = (raw_category or "upper").strip().lower().replace("-", "_")
    if cleaned in ("lower", "bottom", "pants", "skirt"):
        return "lower"
    if cleaned in ("overall", "onepiece", "one_piece", "dress", "ao_dai"):
        return "overall"
    if cleaned in ("outerwear", "jacket", "coat"):
        return "outerwear"
    return "upper"


def _resolve_remote_video_worker_client(
    request: Request,
    settings: Settings,
    *,
    timeout_seconds: float = 15.0,
) -> RemoteVideoWorkerClient | None:
    injected = getattr(request.app.state, "remote_video_worker_client", None)
    if injected is not None:
        return injected
    return build_remote_video_worker_client_from_settings(
        settings,
        timeout_seconds=timeout_seconds,
    )


@v1_router.post("/stream/offer")
async def create_webrtc_stream_offer(
    request: Request,
    body: StreamOfferRequestBody,
) -> JSONResponse:
    """
    Stage 2B / 4 Self-Hosted WebRTC Live Video Signaling Proxy:
      - Enforces Shield 4 (`privacyConsent=true`) & hard `streamMaxSeconds=40` circuit breaker.
      - When `REMOTE_STREAM_VTON_URL` is configured (non-empty), forwards cleanly via
        SSRF-hardened `RemoteVideoWorkerClient` (Shield 1 + Shield 2 + constant-time worker secret).
      - When `REMOTE_STREAM_VTON_URL` is unset (4 GB VRAM laptop), returns honest HTTP 503
        `REMOTE_STREAM_GPU_REQUIRED` with `fallbackMode: "SELF_HOSTED_OFFLINE_HD"`.
    """
    settings, db, minio, cache_quota, _, _, _ = _get_services(request)
    user_id, guest_session_id, _client_ip, _loyalty, owner_key = extract_caller_context(request)
    is_privileged = is_privileged_tryon_caller(request, settings)
    PrivacyConsentAndRoomAuthGuard.require_privacy_consent(body.privacy_consent)

    session_id = (body.session_id or "").strip() or str(uuid4())
    hard_max = int(settings.tryon_stream_max_seconds)
    effective_max = hard_max
    if body.max_duration_seconds is not None and body.max_duration_seconds > 0:
        effective_max = min(int(body.max_duration_seconds), hard_max)

    # Shield 4: If session_id matches an existing DB TryOnSession or active stream binding, verify owner
    async with db.session() as db_sess:
        existing_sess = await db_sess.get(TryOnSession, session_id)
        if existing_sess is not None:
            PrivacyConsentAndRoomAuthGuard.assert_job_owner(
                job_user_id=existing_sess.user_id,
                job_guest_session_id=existing_sess.guest_session_id,
                caller_user_id=user_id,
                caller_guest_session_id=guest_session_id,
                is_privileged=is_privileged,
            )
    existing_stream_owner = await cache_quota.get_job_state(f"stream_owner:{session_id}")
    if isinstance(existing_stream_owner, dict):
        PrivacyConsentAndRoomAuthGuard.assert_job_owner(
            job_user_id=existing_stream_owner.get("userId"),
            job_guest_session_id=existing_stream_owner.get("guestSessionId"),
            caller_user_id=user_id,
            caller_guest_session_id=guest_session_id,
            is_privileged=is_privileged,
        )

    if body.garment_image_url and body.garment_image_url.strip():
        OutboundUrlAndSsrfGuard.validate_garment_source_url(
            body.garment_image_url.strip(),
            minio_endpoint_url=settings.minio_endpoint_url,
            allowed_minio_buckets=(minio.garments_bucket, minio.public_bucket),
            private_bucket=minio.private_bucket,
        )

    if body.garment_image_b64:
        raw_garment = _decode_image_data_url(body.garment_image_b64)
        MagicBytesAndPillowSanitizer.validate_magic_bytes_strict(
            raw_garment,
            max_bytes=MAX_UPLOAD_BYTES,
        )

    remote_client = _resolve_remote_video_worker_client(
        request,
        settings,
        timeout_seconds=15.0,
    )
    if remote_client is None:
        return _build_stream_gpu_required_response(
            request=request,
            session_id=session_id,
            stream_max_seconds=effective_max,
        )

    cloth_type = _normalize_video_cloth_type(body.garment_category)
    try:
        offer_result = await remote_client.forward_stream_offer(
            sdp=body.sdp,
            sdp_type=body.type,
            session_id=session_id,
            garment_image_b64=body.garment_image_b64,
            garment_name=body.garment_name or "",
            cloth_type=cloth_type,
            max_stream_seconds=effective_max,
            garment_image_url=body.garment_image_url,
            ice_candidates=body.ice_candidates or [],
        )
    except RemoteVideoWorkerError as exc:
        safe_msg = _scrub_secret_value(exc.message, settings.remote_stream_vton_secret)
        if exc.status_code == 400:
            raise TryOnApiError(
                status_code=status.HTTP_400_BAD_REQUEST,
                code=exc.code,
                message=safe_msg,
                details=exc.details or None,
            ) from exc
        return _build_stream_gpu_required_response(
            request=request,
            session_id=session_id,
            stream_max_seconds=effective_max,
            message=safe_msg,
            code=(
                exc.code
                if exc.code in ("REMOTE_STREAM_GPU_REQUIRED", "REMOTE_GPU_INSUFFICIENT_VRAM")
                else "REMOTE_STREAM_GPU_REQUIRED"
            ),
            extra_details=exc.details or None,
        )

    resolved_session_id = offer_result.session_id or session_id
    owner_record = {
        "userId": user_id,
        "guestSessionId": guest_session_id,
        "ownerKey": owner_key,
    }
    owner_ttl = max(300, effective_max * 4)
    await cache_quota.set_job_state(
        f"stream_owner:{resolved_session_id}",
        owner_record,
        ttl_seconds=owner_ttl,
    )
    if resolved_session_id != session_id:
        await cache_quota.set_job_state(
            f"stream_owner:{session_id}",
            owner_record,
            ttl_seconds=owner_ttl,
        )

    expires_at = offer_result.expires_at or (utcnow() + timedelta(seconds=effective_max)).isoformat()
    return build_stage2_response(
        {
            "ok": True,
            "sessionId": resolved_session_id,
            "sdp": offer_result.sdp,
            "type": offer_result.sdp_type or "answer",
            "iceServers": list(offer_result.ice_servers),
            "streamMaxSeconds": min(effective_max, int(offer_result.stream_max_seconds or effective_max)),
            "expiresAt": expires_at,
            "engine": offer_result.engine,
            "targetFps": offer_result.target_fps,
            "resolution": offer_result.resolution,
            "hotSwapCount": offer_result.hot_swap_count,
        },
        request=request,
        status_code=status.HTTP_200_OK,
    )


@v1_router.post("/stream/{session_id}/hot-swap")
async def hot_swap_webrtc_stream_garment(
    session_id: str,
    request: Request,
    body: StreamHotSwapRequestBody,
) -> JSONResponse:
    """Forward a zero-drop garment Hot-Swap to the self-hosted 24GB+ GPU video worker."""
    settings, db, minio, cache_quota, _, _, _ = _get_services(request)
    user_id, guest_session_id, _client_ip, _loyalty, _owner_key = extract_caller_context(request)
    is_privileged = is_privileged_tryon_caller(request, settings)
    PrivacyConsentAndRoomAuthGuard.require_privacy_consent(body.privacy_consent)

    # Shield 4: Enforce strict stream session ownership BEFORE forwarding hot-swap
    async with db.session() as db_sess:
        sess_row = await db_sess.get(TryOnSession, session_id)
    stream_owner = await cache_quota.get_job_state(f"stream_owner:{session_id}")

    if sess_row is not None:
        PrivacyConsentAndRoomAuthGuard.assert_job_owner(
            job_user_id=sess_row.user_id,
            job_guest_session_id=sess_row.guest_session_id,
            caller_user_id=user_id,
            caller_guest_session_id=guest_session_id,
            is_privileged=is_privileged,
        )
    if isinstance(stream_owner, dict):
        PrivacyConsentAndRoomAuthGuard.assert_job_owner(
            job_user_id=stream_owner.get("userId"),
            job_guest_session_id=stream_owner.get("guestSessionId"),
            caller_user_id=user_id,
            caller_guest_session_id=guest_session_id,
            is_privileged=is_privileged,
        )
    if sess_row is None and not isinstance(stream_owner, dict) and not is_privileged:
        raise RoomAuthorizationError(
            "Access denied: stream session ownership could not be verified for hot-swap."
        )

    if body.garment_image_url and body.garment_image_url.strip():
        OutboundUrlAndSsrfGuard.validate_garment_source_url(
            body.garment_image_url.strip(),
            minio_endpoint_url=settings.minio_endpoint_url,
            allowed_minio_buckets=(minio.garments_bucket, minio.public_bucket),
            private_bucket=minio.private_bucket,
        )
    if body.garment_image_b64:
        raw_garment = _decode_image_data_url(body.garment_image_b64)
        MagicBytesAndPillowSanitizer.validate_magic_bytes_strict(
            raw_garment,
            max_bytes=MAX_UPLOAD_BYTES,
        )
    elif not body.garment_image_url:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message="Cần cung cấp garmentImageB64 hoặc garmentImageUrl để Hot-Swap.",
        )

    remote_client = _resolve_remote_video_worker_client(request, settings, timeout_seconds=15.0)
    if remote_client is None:
        return _build_stream_gpu_required_response(
            request=request,
            session_id=session_id,
            stream_max_seconds=int(settings.tryon_stream_max_seconds),
        )

    try:
        swap_res = await remote_client.forward_hot_swap(
            session_id=session_id,
            garment_image_b64=body.garment_image_b64 or "",
            garment_name=body.garment_name or "",
            cloth_type=_normalize_video_cloth_type(body.cloth_type),
            garment_image_url=body.garment_image_url,
        )
    except RemoteVideoWorkerError as exc:
        safe_msg = _scrub_secret_value(exc.message, settings.remote_stream_vton_secret)
        if exc.status_code == 400:
            raise TryOnApiError(
                status_code=status.HTTP_400_BAD_REQUEST,
                code=exc.code,
                message=safe_msg,
                details=exc.details or None,
            ) from exc
        return _build_stream_gpu_required_response(
            request=request,
            session_id=session_id,
            stream_max_seconds=int(settings.tryon_stream_max_seconds),
            message=safe_msg,
            code=exc.code if exc.code else "REMOTE_STREAM_GPU_REQUIRED",
            extra_details=exc.details or None,
        )

    return build_stage2_response(
        swap_res.to_dict(),
        request=request,
        status_code=status.HTTP_200_OK,
    )


@v1_router.post("/stream/motion-clip")
async def generate_motion_clip_tryon(
    request: Request,
    body: MotionClipRequestBody,
) -> JSONResponse:
    """
    Stage 2B / 4 Motion Clip Try-On Proxy (`CatV2TON` / `MagicTryOn` 3–5s MP4):
      - Enforces Shield 4 (`privacyConsent=true`), Shield 2 Anti-SSRF on `garmentImageUrl`,
        and Shield 3 Magic Bytes on uploaded garment & sample frames (max 120 frames / 5s).
      - When `REMOTE_STREAM_VTON_URL` is configured, forwards to `RemoteVideoWorkerClient.forward_motion_clip(...)`.
      - When no 24GB+ remote GPU node is configured, returns honest HTTP 503 `REMOTE_STREAM_GPU_REQUIRED`
        with Vietnamese guidance and `fallbackMode: "SELF_HOSTED_OFFLINE_HD"`.
    """
    settings, _, minio, _, _, _, _ = _get_services(request)
    PrivacyConsentAndRoomAuthGuard.require_privacy_consent(body.privacy_consent)

    session_id = (body.session_id or "").strip() or str(uuid4())
    hard_max = int(settings.tryon_stream_max_seconds)

    has_frames = bool(body.frames_b64 and len(body.frames_b64) > 0)
    has_video = bool(body.video_b64 and body.video_b64.strip())
    if not has_frames and not has_video:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message="Cần cung cấp framesB64 (tối đa 120 khung hình) hoặc videoB64 (clip 3–5 giây).",
        )
    if body.frames_b64 and len(body.frames_b64) > MAX_MOTION_CLIP_FRAMES:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="CLIP_FRAME_LIMIT_EXCEEDED",
            message=f"Video Motion Clip không được vượt quá {MAX_MOTION_CLIP_FRAMES} khung hình (5 giây).",
            details={"frameCount": len(body.frames_b64), "maxFrames": MAX_MOTION_CLIP_FRAMES},
        )
    if body.duration_seconds is not None and (body.duration_seconds <= 0 or body.duration_seconds > 5.0):
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="INVALID_CLIP_DURATION",
            message="Thời lượng Motion Clip phải nằm trong khoảng 0.5–5.0 giây.",
        )

    if not (body.garment_image_b64 and body.garment_image_b64.strip()) and not (
        body.garment_image_url and body.garment_image_url.strip()
    ):
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message="Cần cung cấp garmentImageB64 hoặc garmentImageUrl để dựng Motion Clip.",
        )

    # Shield 2: Validate external garmentImageUrl BEFORE checking remote GPU availability
    if body.garment_image_url and body.garment_image_url.strip():
        OutboundUrlAndSsrfGuard.validate_garment_source_url(
            body.garment_image_url.strip(),
            minio_endpoint_url=settings.minio_endpoint_url,
            allowed_minio_buckets=(minio.garments_bucket, minio.public_bucket),
            private_bucket=minio.private_bucket,
        )

    # Shield 3: Validate garment & boundary frame magic bytes
    resolved_garment_b64 = (body.garment_image_b64 or "").strip()
    if resolved_garment_b64:
        raw_garment = _decode_image_data_url(resolved_garment_b64)
        MagicBytesAndPillowSanitizer.validate_magic_bytes_strict(
            raw_garment,
            max_bytes=MAX_UPLOAD_BYTES,
        )
    if body.frames_b64:
        sample_indices = {0, len(body.frames_b64) - 1}
        for idx in sample_indices:
            frame_bytes = _decode_image_data_url(body.frames_b64[idx])
            MagicBytesAndPillowSanitizer.validate_magic_bytes_strict(
                frame_bytes,
                max_bytes=MAX_UPLOAD_BYTES,
            )

    remote_client = _resolve_remote_video_worker_client(
        request,
        settings,
        timeout_seconds=60.0,
    )
    if remote_client is None:
        return _build_stream_gpu_required_response(
            request=request,
            session_id=session_id,
            stream_max_seconds=hard_max,
            message=(
                "Chức năng dựng video thử đồ 3–5 giây (CatV2TON / MagicTryOn MP4) cần máy chủ GPU rời 24 GB+ VRAM "
                "được cấu hình qua REMOTE_STREAM_VTON_URL (RunPod / Vast.ai / LAN RTX 4090). "
                "Trên laptop RTX 3050 Ti 4 GB, bạn hãy dùng chế độ Ảnh HD Offline CatVTON (0đ)."
            ),
        )

    if not resolved_garment_b64 and body.garment_image_url:
        raw_url = body.garment_image_url.strip()
        local_bytes = resolve_local_storefront_asset_bytes(raw_url)
        if local_bytes is not None:
            garment_bytes = local_bytes
        else:
            try:
                garment_bytes = await OutboundUrlAndSsrfGuard.safe_fetch_bytes(
                    raw_url,
                    allow_configured_minio=True,
                    minio_endpoint_url=settings.minio_endpoint_url,
                    max_bytes=MAX_UPLOAD_BYTES,
                )
            except httpx.HTTPError as exc:
                raise TryOnApiError(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    code="GARMENT_IMAGE_FETCH_FAILED",
                    message=f"Không thể tải ảnh trang phục từ garmentImageUrl ({exc.__class__.__name__}).",
                ) from exc
        MagicBytesAndPillowSanitizer.validate_magic_bytes_strict(
            garment_bytes,
            max_bytes=MAX_UPLOAD_BYTES,
        )
        resolved_garment_b64 = base64.b64encode(garment_bytes).decode("ascii")

    cloth_type = _normalize_video_cloth_type(body.cloth_type or body.garment_category)
    frames_or_video: list[str] | str = (
        body.frames_b64 if has_frames and body.frames_b64 is not None else (body.video_b64 or "").strip()
    )

    try:
        clip_result = await remote_client.forward_motion_clip(
            frames_b64_or_video_b64=frames_or_video,
            garment_image_b64=resolved_garment_b64,
            cloth_type=cloth_type,
            engine=body.engine,
            fps=body.fps,
            duration_seconds=body.duration_seconds,
        )
    except RemoteVideoWorkerError as exc:
        safe_msg = _scrub_secret_value(exc.message, settings.remote_stream_vton_secret)
        if exc.status_code == 400:
            raise TryOnApiError(
                status_code=status.HTTP_400_BAD_REQUEST,
                code=exc.code,
                message=safe_msg,
                details=exc.details or None,
            ) from exc
        return _build_stream_gpu_required_response(
            request=request,
            session_id=session_id,
            stream_max_seconds=hard_max,
            message=safe_msg,
            code=exc.code or "REMOTE_STREAM_GPU_REQUIRED",
            extra_details=exc.details or None,
        )

    return build_stage2_response(
        {
            "ok": True,
            "sessionId": session_id,
            "engine": clip_result.engine,
            "mimeType": clip_result.content_type,
            "contentType": clip_result.content_type,
            "clipB64": clip_result.video_b64,
            "videoB64": clip_result.video_b64,
            "durationSeconds": clip_result.duration_seconds,
            "fps": clip_result.fps,
            "frameCount": clip_result.frame_count,
            "width": clip_result.width,
            "height": clip_result.height,
            "latencyMs": clip_result.latency_ms,
            "vramPeakMb": clip_result.vram_peak_mb,
            "clothType": clip_result.cloth_type,
            "sizeBytes": len(clip_result.video_bytes),
        },
        request=request,
        status_code=status.HTTP_200_OK,
    )


def _scrub_secret_value(text: str, secret: str) -> str:
    """Guarantee master API key is NEVER echoed in error messages or telemetry."""
    if not text or not secret:
        return text
    return text.replace(secret, "[REDACTED]")


def _build_decart_stream_error_response(
    *,
    request: Request,
    status_code: int,
    code: str,
    message: str,
    model: str,
    stream_max_seconds: int,
    provider: Literal["decart_lucy", "fal_lucy", "remote_gpu", "none"] = "none",
    daily_remaining: int | None = None,
    daily_limit: int | None = None,
    free_setup_url: str = DECART_FREE_SETUP_URL,
) -> JSONResponse:
    correlation_id = getattr(request.state, "correlation_id", "")
    details: dict[str, Any] = {
        "freeSetupUrl": free_setup_url,
        "fallbackMode": "SELF_HOSTED_OFFLINE_HD",
        "streamMaxSeconds": stream_max_seconds,
    }
    if daily_remaining is not None:
        details["dailyRemaining"] = daily_remaining
    if daily_limit is not None:
        details["dailyLimit"] = daily_limit

    content: dict[str, Any] = {
        "success": False,
        "ok": False,
        "provider": provider,
        "model": model,
        "code": code,
        "errorCode": code,
        "message": message,
        "freeSetupUrl": free_setup_url,
        "fallbackMode": "SELF_HOSTED_OFFLINE_HD",
        "streamMaxSeconds": stream_max_seconds,
        "data": None,
        "error": {
            "code": code,
            "message": message,
            "details": details,
        },
        "meta": {
            "correlationId": correlation_id,
            "timestamp": utcnow().isoformat(),
            "service": "ai-tryon",
        },
    }
    if daily_remaining is not None:
        content["dailyRemaining"] = daily_remaining
    if daily_limit is not None:
        content["dailyLimit"] = daily_limit

    return JSONResponse(status_code=status_code, content=content)


@v1_router.post("/stream/token")
async def mint_decart_stream_client_token(
    request: Request,
    body: StreamTokenRequestBody,
) -> JSONResponse:
    """
    Stage 2A Decart `Lucy VTON` Ephemeral Client Token Minting Endpoint:
      - Enforces Shield 4 (`privacyConsent=true`) & Free-Credit Saver daily limit (`TRYON_STREAM_DAILY_LIMIT=12`).
      - Validates `https://api.decart.ai/v1/client/tokens` against Shield 1 live-video token allowlist.
      - NEVER exposes or leaks master `DECART_API_KEY` to any client response or error!
      - Returns honest HTTP 503 `DECART_API_KEY_NOT_CONFIGURED` with free setup URL when unset.
    """
    settings, _, _, cache_quota, _, _, _ = _get_services(request)
    PrivacyConsentAndRoomAuthGuard.require_privacy_consent(body.privacy_consent)

    decart_key = (settings.decart_api_key or "").strip()
    fal_key = (settings.fal_key or "").strip()
    decart_model = (
        (getattr(settings, "decart_vton_model", "") or DECART_DEFAULT_VTON_MODEL).strip()
        or DECART_DEFAULT_VTON_MODEL
    )
    fal_realtime_model = (
        (getattr(settings, "fal_realtime_vton_model", "") or FAL_DEFAULT_REALTIME_VTON_MODEL).strip()
        or FAL_DEFAULT_REALTIME_VTON_MODEL
    )
    stream_max_seconds = int(settings.tryon_stream_max_seconds)
    daily_limit = int(getattr(settings, "tryon_stream_daily_limit", 12))
    live_pref = (
        getattr(settings, "tryon_live_video_provider", "auto") or "auto"
    ).strip().lower().replace("-", "_")

    use_fal_lucy = live_pref in ("fal_lucy", "fal_realtime", "fal") and bool(fal_key)
    use_decart = (not use_fal_lucy) and bool(decart_key) and live_pref not in ("disabled", "none", "off", "false", "remote_gpu", "fal_lucy", "fal_realtime", "fal")

    if not use_fal_lucy and not use_decart:
        return _build_decart_stream_error_response(
            request=request,
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            code="DECART_API_KEY_NOT_CONFIGURED",
            message=(
                "Chưa cấu hình DECART_API_KEY (hoặc FAL_KEY với TRYON_LIVE_VIDEO_PROVIDER=fal_lucy). "
                "Đăng ký tại https://platform.decart.ai hoặc https://fal.ai/dashboard/keys và dán vào .env để bật Gương Video Động 25-30 FPS."
            ),
            model=fal_realtime_model if live_pref in ("fal_lucy", "fal_realtime", "fal") else decart_model,
            stream_max_seconds=stream_max_seconds,
            provider="none",
        )

    active_provider: Literal["decart_lucy", "fal_lucy"] = "fal_lucy" if use_fal_lucy else "decart_lucy"
    active_model = fal_realtime_model if use_fal_lucy else decart_model
    active_setup_url = FAL_BILLING_SETUP_URL if use_fal_lucy else DECART_FREE_SETUP_URL

    _user_id, _guest_id, _client_ip, _loyalty, owner_key = extract_caller_context(request)
    allowed, _used_today, daily_remaining = await cache_quota.consume_stream_daily_quota(
        owner_key=owner_key,
        daily_limit=daily_limit,
    )
    if not allowed:
        return _build_decart_stream_error_response(
            request=request,
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            code="STREAM_DAILY_LIMIT_EXCEEDED",
            message=(
                f"Bạn đã đạt giới hạn {daily_limit} phiên Gương Video Động hôm nay để bảo vệ Free Credit. "
                "Hãy dùng Ảnh HD Offline RTX 3050 Ti (0đ) hoặc quay lại vào ngày mai."
            ),
            model=active_model,
            stream_max_seconds=stream_max_seconds,
            provider=active_provider,
            daily_remaining=0,
            daily_limit=daily_limit,
            free_setup_url=active_setup_url,
        )

    if use_fal_lucy:
        token_url = VerifiedEndpointAllowlist.validate_live_video_token_endpoint(
            FAL_REALTIME_TOKENS_URL
        )
        VerifiedEndpointAllowlist.validate_provider_endpoint(token_url)
        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(10.0, connect=4.0)) as client:
                resp = await client.post(
                    token_url,
                    headers={
                        "Authorization": f"Key {fal_key}",
                        "Content-Type": "application/json",
                        "Accept": "application/json",
                    },
                    json={
                        "allowed_apps": [fal_realtime_model],
                        "token_expiration": 60,
                    },
                )
            if resp.status_code in (200, 201):
                raw_text = (resp.text or "").strip().strip('"').strip()
                if raw_text and not hmac.compare_digest(raw_text, fal_key) and fal_key not in raw_text:
                    expires_at = (utcnow() + timedelta(seconds=60)).isoformat()
                    return build_stage2_response(
                        {
                            "ok": True,
                            "provider": "fal_lucy",
                            "model": fal_realtime_model,
                            "apiKey": raw_text,
                            "expiresAt": expires_at,
                            "streamMaxSeconds": stream_max_seconds,
                            "dailyRemaining": daily_remaining,
                            "dailyLimit": daily_limit,
                        },
                        request=request,
                        status_code=status.HTTP_200_OK,
                    )

            await cache_quota.refund_stream_daily_quota(owner_key=owner_key)
            resp_lower = (resp.text or "").lower()
            is_exhausted = resp.status_code == 403 and ("exhausted" in resp_lower or "balance" in resp_lower or "locked" in resp_lower)
            return _build_decart_stream_error_response(
                request=request,
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                code="FAL_BALANCE_EXHAUSTED" if is_exhausted else "FAL_TOKEN_MINT_FAILED",
                message=(
                    "Tài khoản fal.ai hiện đang hết số dư ($0.00). Hãy nạp tối thiểu vài USD tại "
                    "https://fal.ai/dashboard/billing để bật Gương Video Động 25-30 FPS, hoặc bấm dùng ngay Ảnh HD Offline RTX 3050 Ti (0đ)."
                    if is_exhausted
                    else f"Không thể cấp phiên Video AI tạm thời từ fal.ai (HTTP {resp.status_code}). Vui lòng kiểm tra FAL_KEY hoặc dùng Ảnh HD Offline RTX 3050 Ti (0đ)."
                ),
                model=fal_realtime_model,
                stream_max_seconds=stream_max_seconds,
                provider="fal_lucy",
                free_setup_url=FAL_BILLING_SETUP_URL,
            )
        except Exception as exc:
            await cache_quota.refund_stream_daily_quota(owner_key=owner_key)
            safe_reason = _scrub_secret_value(exc.__class__.__name__, fal_key)
            return _build_decart_stream_error_response(
                request=request,
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                code="FAL_TOKEN_MINT_FAILED",
                message=(
                    f"Kết nối cấp phiên Video AI fal.ai tạm thời gián đoạn ({safe_reason}). "
                    "Bạn có thể chuyển sang Ảnh HD Offline RTX 3050 Ti (0đ)."
                ),
                model=fal_realtime_model,
                stream_max_seconds=stream_max_seconds,
                provider="fal_lucy",
                free_setup_url=FAL_BILLING_SETUP_URL,
            )

    # Shield 1: Verify Decart ephemeral token URL against immutable live-video token allowlist
    token_url = VerifiedEndpointAllowlist.validate_live_video_token_endpoint(
        DECART_CLIENT_TOKENS_URL
    )
    VerifiedEndpointAllowlist.validate_provider_endpoint(token_url)

    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(10.0, connect=4.0)) as client:
            resp = await client.post(
                token_url,
                headers={
                    "X-API-KEY": decart_key,
                    "Content-Type": "application/json",
                    "Accept": "application/json",
                },
                json={
                    "expires_in": 60,
                    "allowed_models": [decart_model],
                },
            )

        if resp.status_code in (200, 201):
            data = resp.json() if resp.content else {}
            if not isinstance(data, dict):
                data = {}
            ephemeral_key = str(
                data.get("api_key") or data.get("apiKey") or data.get("token") or ""
            ).strip()
            expires_at = str(
                data.get("expires_at")
                or data.get("expiresAt")
                or (utcnow() + timedelta(seconds=60)).isoformat()
            )
            # Defensive guard: NEVER echo master DECART_API_KEY back to client!
            if ephemeral_key and not hmac.compare_digest(ephemeral_key, decart_key):
                return build_stage2_response(
                    {
                        "ok": True,
                        "provider": "decart_lucy",
                        "model": decart_model,
                        "apiKey": ephemeral_key,
                        "expiresAt": expires_at,
                        "streamMaxSeconds": stream_max_seconds,
                        "dailyRemaining": daily_remaining,
                        "dailyLimit": daily_limit,
                    },
                    request=request,
                    status_code=status.HTTP_200_OK,
                )

        await cache_quota.refund_stream_daily_quota(owner_key=owner_key)
        return _build_decart_stream_error_response(
            request=request,
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            code="DECART_TOKEN_MINT_FAILED",
            message=(
                f"Không thể cấp phiên Video AI tạm thời từ Decart (HTTP {resp.status_code}). "
                "Vui lòng kiểm tra DECART_API_KEY / Free Credit hoặc dùng Ảnh HD Offline RTX 3050 Ti."
            ),
            model=decart_model,
            stream_max_seconds=stream_max_seconds,
            provider="none",
        )
    except Exception as exc:
        await cache_quota.refund_stream_daily_quota(owner_key=owner_key)
        safe_reason = _scrub_secret_value(exc.__class__.__name__, decart_key)
        return _build_decart_stream_error_response(
            request=request,
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            code="DECART_TOKEN_MINT_FAILED",
            message=(
                f"Không thể kết nối máy chủ cấp phiên Decart ({safe_reason}). "
                "Hãy dùng chế độ Ảnh HD Offline RTX 3050 Ti (0đ)."
            ),
            model=decart_model,
            stream_max_seconds=stream_max_seconds,
            provider="none",
        )


# =============================================================================
# 5. Try-On Demand & Conversion Signals + Phase 5 Demand Summary & Lookbook Studio
# =============================================================================


@v1_router.get("/virtual-models")
async def list_virtual_models(request: Request) -> JSONResponse:
    """List the 5 curated editorial virtual studio models for AI Lookbook Studio."""
    models = LookbookStudioService.list_virtual_models()
    return build_api_response(
        {
            "total": len(models),
            "models": models,
            "seasons": LookbookStudioService.list_season_presets(),
        },
        request=request,
    )


async def _handle_lookbook_generate(
    request: Request,
    body: LookbookGenerateRequestBody,
) -> JSONResponse:
    code = body.virtual_model_code.strip() if body.virtual_model_code else None
    if code and code not in VIRTUAL_STUDIO_MODELS_BY_CODE:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message=(
                f"Invalid virtualModelCode '{code}'. Allowed values: "
                f"{', '.join(VIRTUAL_STUDIO_MODELS_BY_CODE.keys())}."
            ),
            details={"allowedModels": list(VIRTUAL_STUDIO_MODELS_BY_CODE.keys())},
        )

    settings, _, minio, _, provider, _, _ = _get_services(request)
    studio: LookbookStudioService | None = getattr(request.app.state, "lookbook_studio", None)
    if studio is None:
        studio = LookbookStudioService(
            minio=minio,
            catalog_url=settings.catalog_service_url,
            vton_provider=settings.vton_provider,
            provider=provider,
            local_vton_endpoint=settings.local_vton_endpoint,
            local_vton_worker_secret=settings.local_vton_worker_secret,
            local_vton_lora_path=settings.local_vton_lora_path,
            local_vton_timeout_seconds=settings.local_vton_timeout_seconds,
            engine_strategy=settings.tryon_engine_strategy,
        )
        request.app.state.lookbook_studio = studio

    product_id = (body.product_id or "").strip() or (
        f"season-{body.season_slug.strip().lower()}" if body.season_slug else "lookbook-garment"
    )
    result = await studio.generate_lookbook(
        product_id=product_id,
        variant_id=body.variant_id.strip() if body.variant_id else None,
        garment_image_url=body.garment_image_url,
        garment_image_data_url=body.garment_image_data_url,
        model_image_url=body.model_image_url,
        model_image_data_url=body.model_image_data_url,
        virtual_model_code=code,
        scene_prompt=body.scene_prompt.strip() if body.scene_prompt else None,
        product_name=body.product_name,
        season_slug=body.season_slug,
        garment_category=body.garment_category,
        lighting_preset=body.lighting_preset,
    )
    return build_stage2_response(
        result.as_dict(),
        request=request,
        status_code=status.HTTP_201_CREATED,
    )


@v1_router.post("/lookbook-generate")
async def generate_lookbook(
    request: Request,
    body: LookbookGenerateRequestBody,
) -> JSONResponse:
    """Legacy alias: Generate a 768x1024 editorial Lookbook WebP on a curated virtual model."""
    return await _handle_lookbook_generate(request, body)


@v1_router.post("/lookbook/generate")
async def generate_lookbook_v2(
    request: Request,
    body: LookbookGenerateRequestBody,
) -> JSONResponse:
    """
    Stage 4 AI Lookbook Studio endpoint: calls self-hosted `LocalGpuVtonProvider` (`:4019`,
    automatically using `tryvibe_catvton_lora.safetensors` when loaded) to synthesize consistent
    6-season Lookbook imagery uploaded to `atelier-public` under HITL `NHAP_AI` lock.
    """
    return await _handle_lookbook_generate(request, body)


@v1_router.post("/seasons/{season_slug}/restyle")
async def restyle_season_lookbook(
    season_slug: str,
    request: Request,
    body: SeasonRestyleRequestBody,
) -> JSONResponse:
    """Photometric CIE-LAB + specular sheen recoloring of a seasonal lookbook scene (< 400ms, 0₫)."""
    started = time.perf_counter()
    settings, _, minio, _, _, _, _ = _get_services(request)
    normalized_slug = season_slug.strip().lower()

    if not normalized_slug or not _SAFE_SEASON_SLUG_RE.match(normalized_slug):
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message=f"Invalid season_slug '{season_slug}'.",
        )

    sorted_selections = sorted(
        body.selections,
        key=lambda sel: (sel.slot_key, sel.product_id),
    )

    if body.combo_key and body.combo_key.strip():
        combo_key = body.combo_key.strip()
    else:
        combo_key = "|".join(
            f"{sel.slot_key}:{(sel.color_key.strip().lower() if sel.color_key and sel.color_key.strip() else f'{sel.variant_id.strip()}:{sel.color_hex.strip().lstrip(chr(35)).lower()}')}"
            for sel in sorted_selections
        )

    if body.hash and _SHA256_HEX_RE.match(body.hash.strip().lower()):
        restyle_hash = body.hash.strip().lower()
    else:
        restyle_hash = hashlib.sha256(
            f"{normalized_slug}|{combo_key}".encode("utf-8")
        ).hexdigest()

    try:
        webp_bytes = await asyncio.to_thread(
            _render_season_restyle_sync,
            season_slug=normalized_slug,
            selections=sorted_selections,
        )
    except FileNotFoundError as exc:
        raise TryOnApiError(
            status_code=status.HTTP_404_NOT_FOUND,
            code="NOT_FOUND",
            message=str(exc),
        ) from exc
    except Exception as exc:
        raise TryOnApiError(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            code="INTERNAL_ERROR",
            message=f"Seasonal photometric restyle failed: {exc}",
        ) from exc

    object_key = f"season-restyle/{restyle_hash}.webp"
    public_bucket = minio.public_bucket
    await minio.ensure_buckets()
    await minio.put_object_bytes(
        bucket=public_bucket,
        key=object_key,
        data=webp_bytes,
        content_type="image/webp",
    )

    public_base = (settings.minio_public_url or minio.endpoint_url).rstrip("/")
    scene_image_url = f"{public_base}/{public_bucket}/{object_key}"
    latency_ms = max(1, int((time.perf_counter() - started) * 1000))

    return build_api_response(
        {
            "status": "COMPLETED",
            "seasonSlug": normalized_slug,
            "comboKey": combo_key,
            "sceneImageUrl": scene_image_url,
            "latencyMs": latency_ms,
        },
        request=request,
        status_code=status.HTTP_200_OK,
    )


@v1_router.post("/signals")
async def create_demand_signal(
    request: Request,
    body: CreateSignalRequestBody,
) -> JSONResponse:
    _, db, _, _, _, _, _ = _get_services(request)
    user_id, _, _, _, _ = extract_caller_context(request)
    resolved_signal = body.signal_type or body.event_type
    if not resolved_signal:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message="signalType (or eventType) is required.",
        )

    now = utcnow()
    event_row = TryOnDemandEvent(
        id=str(uuid4()),
        product_id=body.product_id,
        sku_id=body.sku_id,
        sku_code=body.sku_code,
        size_code=body.size_code,
        session_id=body.session_id,
        user_id=user_id,
        signal_type=resolved_signal,
        created_at=now,
    )
    async with db.session() as db_sess:
        db_sess.add(event_row)
        await db_sess.commit()

    demand_svc: DemandSignalService | None = getattr(
        request.app.state, "demand_signal_service", None
    )
    if demand_svc is not None:
        await demand_svc.record_event(
            event_id=event_row.id,
            spu_id=event_row.product_id,
            sku_id=event_row.sku_id,
            sku_code=event_row.sku_code,
            size=event_row.size_code,
            signal_type=event_row.signal_type,
            session_id=event_row.session_id,
            user_id=event_row.user_id,
        )

    return build_api_response(
        {
            "id": event_row.id,
            "productId": event_row.product_id,
            "skuId": event_row.sku_id,
            "skuCode": event_row.sku_code,
            "sizeCode": event_row.size_code,
            "sessionId": event_row.session_id,
            "userId": event_row.user_id,
            "signalType": event_row.signal_type,
            "eventType": event_row.signal_type,
            "createdAt": event_row.created_at.isoformat(),
        },
        request=request,
        status_code=status.HTTP_201_CREATED,
    )


@v1_router.get("/signals")
async def list_demand_signals(
    request: Request,
    product_id: str | None = Query(default=None, alias="productId"),
    signal_type: str | None = Query(default=None, alias="signalType"),
    limit: int = Query(default=100, ge=1, le=500),
) -> JSONResponse:
    _, db, _, _, _, _, _ = _get_services(request)
    stmt = select(TryOnDemandEvent).order_by(desc(TryOnDemandEvent.created_at)).limit(limit)
    if product_id:
        stmt = stmt.where(TryOnDemandEvent.product_id == product_id)
    if signal_type:
        stmt = stmt.where(TryOnDemandEvent.signal_type == signal_type)

    async with db.session() as db_sess:
        rows = (await db_sess.execute(stmt)).scalars().all()

    items = [
        {
            "id": r.id,
            "productId": r.product_id,
            "skuId": r.sku_id,
            "skuCode": r.sku_code,
            "sizeCode": r.size_code,
            "sessionId": r.session_id,
            "userId": r.user_id,
            "signalType": r.signal_type,
            "eventType": r.signal_type,
            "createdAt": r.created_at.isoformat(),
        }
        for r in rows
    ]
    return build_api_response(
        {"items": items, "total": len(items)},
        request=request,
    )


@v1_router.get("/demand-summary")
async def get_demand_summary(
    request: Request,
    period_days: int = Query(default=14, alias="periodDays", ge=1, le=365),
    limit: int = Query(default=10, ge=1, le=100),
) -> JSONResponse:
    """Aggregate tryon_demand_events over `periodDays` per (productId, skuId, skuCode, size)."""
    _, db, _, _, _, _, _ = _get_services(request)
    now = utcnow()
    cutoff = now - timedelta(days=period_days)
    cutoff_7d = now - timedelta(days=7)

    async with db.session() as db_sess:
        rows = (
            await db_sess.execute(
                select(TryOnDemandEvent).where(
                    TryOnDemandEvent.created_at >= cutoff,
                    TryOnDemandEvent.signal_type.in_(
                        [
                            "TRYON_COMPLETED",
                            "THU_THANH_CONG",
                            "ADD_TO_CART_AFTER_TRYON",
                            "THEM_GIO_SAU_THU",
                            "PURCHASE_AFTER_TRYON",
                            "MUA_SAU_THU",
                            "LIVE_VIDEO_HOTSWAP",
                            "LIVE_VIDEO_SNAPSHOT",
                            "CHATBOT_OOS_QUERY",
                            "BACK_IN_STOCK_SUBSCRIPTION",
                        ]
                    ),
                )
            )
        ).scalars().all()

    total_live_hotswaps = 0
    total_live_snapshots = 0
    grouped: dict[tuple[str, str | None, str | None, str | None], dict[str, Any]] = {}
    for row in rows:
        key = (row.product_id, row.sku_id, row.sku_code, row.size_code)
        entry = grouped.get(key)
        if entry is None:
            entry = {
                "productId": row.product_id,
                "skuId": row.sku_id,
                "skuCode": row.sku_code,
                "size": row.size_code,
                "tryOnSessions": 0,
                "tryonCount7d": 0,
                "liveVideoHotSwaps": 0,
                "liveVideoSnapshots": 0,
                "addToCartCount": 0,
                "purchaseCount": 0,
                "unmetDemandCount": 0,
            }
            grouped[key] = entry

        created_at = row.created_at
        if created_at.tzinfo is None:
            created_at = created_at.replace(tzinfo=timezone.utc)
        within_7d = created_at >= cutoff_7d

        if row.signal_type in ("TRYON_COMPLETED", "THU_THANH_CONG"):
            entry["tryOnSessions"] += 1
            if within_7d:
                entry["tryonCount7d"] += 1
        elif row.signal_type == "LIVE_VIDEO_HOTSWAP":
            entry["tryOnSessions"] += 1
            if within_7d:
                entry["tryonCount7d"] += 1
            entry["liveVideoHotSwaps"] += 1
            total_live_hotswaps += 1
        elif row.signal_type == "LIVE_VIDEO_SNAPSHOT":
            entry["liveVideoSnapshots"] += 1
            total_live_snapshots += 1
        elif row.signal_type in ("ADD_TO_CART_AFTER_TRYON", "THEM_GIO_SAU_THU"):
            entry["addToCartCount"] += 1
        elif row.signal_type in ("PURCHASE_AFTER_TRYON", "MUA_SAU_THU"):
            entry["purchaseCount"] += 1
        elif row.signal_type in ("CHATBOT_OOS_QUERY", "BACK_IN_STOCK_SUBSCRIPTION"):
            entry["unmetDemandCount"] += 1

    summary_items: list[dict[str, Any]] = []
    for entry in grouped.values():
        sessions = int(entry["tryOnSessions"])
        atc = int(entry["addToCartCount"])
        purchases = int(entry["purchaseCount"])
        rate_pct = round(min(100.0, (atc / sessions) * 100.0), 2) if sessions > 0 else 0.0
        order_rate_pct = (
            round(min(100.0, (purchases / sessions) * 100.0), 2) if sessions > 0 else 0.0
        )
        multiplier = compute_tryon_velocity_multiplier(
            tryon_count_7d=int(entry["tryonCount7d"]),
            tryon_to_cart_rate_pct=rate_pct,
            tryon_to_order_rate_pct=order_rate_pct,
            live_video_snapshots=int(entry["liveVideoSnapshots"]),
            unmet_demand_count=int(entry["unmetDemandCount"]),
        )
        summary_items.append(
            {
                **entry,
                "tryOnToCartRatePct": rate_pct,
                "tryonToCartRatePct": rate_pct,
                "tryonToOrderRatePct": order_rate_pct,
                "tryonVelocityMultiplier": multiplier,
                "modelVersion": MODEL_VERSION_V2,
            }
        )

    summary_items.sort(
        key=lambda item: (item["tryOnSessions"], item["liveVideoSnapshots"], item["addToCartCount"]),
        reverse=True,
    )
    top_items = summary_items[:limit]
    snapshot_rate_pct = (
        round((total_live_snapshots / total_live_hotswaps) * 100.0, 2)
        if total_live_hotswaps > 0
        else (100.0 if total_live_snapshots > 0 else 0.0)
    )

    return build_api_response(
        {
            "periodDays": period_days,
            "modelVersion": MODEL_VERSION_V2,
            "totalGroups": len(summary_items),
            "items": top_items,
            "liveVideoTelemetry": {
                "liveVideoHotSwaps": total_live_hotswaps,
                "liveVideoSnapshots": total_live_snapshots,
                "snapshotRatePct": snapshot_rate_pct,
            },
        },
        request=request,
    )


@v1_router.get("/demand-signals")
async def get_nhap_ai_demand_signals(
    request: Request,
    period_days: int = Query(default=14, alias="periodDays", ge=1, le=365),
    limit: int = Query(default=20, ge=1, le=100),
    min_tryon_count: int = Query(default=1, alias="minTryonCount", ge=0, le=1000),
) -> JSONResponse:
    """
    Stage 4 NHAP_AI Demand Signals feed for Admin MCP Copilot (`:4010`) HITL approval:
    Aggregates `TryOnDemandEvent` (DB + Redis/in-memory ring) with catalog/inventory stock
    levels and produces `{ ok, generatedAt, draftPrefix: "NHAP_AI", signals: [...] }`.
    """
    settings, db, _, cache_quota, _, _, _ = _get_services(request)
    demand_svc: DemandSignalService | None = getattr(
        request.app.state, "demand_signal_service", None
    )
    if demand_svc is None or demand_svc.db is not db:
        demand_svc = DemandSignalService(
            db=db,
            cache_quota=cache_quota,
            catalog_url=settings.catalog_service_url,
            inventory_url=settings.inventory_service_url,
        )
        request.app.state.demand_signal_service = demand_svc

    payload = await demand_svc.get_demand_signals(
        period_days=period_days,
        limit=limit,
        min_tryon_count=min_tryon_count,
    )
    return build_stage2_response(
        payload,
        request=request,
        status_code=status.HTTP_200_OK,
    )


@v1_router.get("/ops/metrics")
async def get_tryon_ops_metrics(request: Request) -> JSONResponse:
    """Admin AI Ops Funnel telemetry aggregated from isolated `tryon_db`."""
    _, db, _, _, _, _, _ = _get_services(request)

    async with db.session() as db_sess:
        total_sessions = int(
            (await db_sess.execute(select(func.count(TryOnSession.id)))).scalar_one()
        )
        completed_sessions = int(
            (
                await db_sess.execute(
                    select(func.count(TryOnSession.id)).where(
                        TryOnSession.status == "COMPLETED"
                    )
                )
            ).scalar_one()
        )
        failed_sessions = int(
            (
                await db_sess.execute(
                    select(func.count(TryOnSession.id)).where(
                        TryOnSession.status == "FAILED"
                    )
                )
            ).scalar_one()
        )
        mock_count = int(
            (
                await db_sess.execute(
                    select(func.count(TryOnSession.id)).where(
                        TryOnSession.provider_used == "MOCK"
                    )
                )
            ).scalar_one()
        )
        fal_count = int(
            (
                await db_sess.execute(
                    select(func.count(TryOnSession.id)).where(
                        TryOnSession.provider_used.in_(["FAL_CATVTON", "fal", "FASHN_VTON", "fashn"])
                    )
                )
            ).scalar_one()
        )
        hf_gradio_count = int(
            (
                await db_sess.execute(
                    select(func.count(TryOnSession.id)).where(
                        TryOnSession.provider_used.in_(["HF_GRADIO_VTON", "catvton", "hf_gradio"])
                    )
                )
            ).scalar_one()
        )
        smart_pose_warp_count = int(
            (
                await db_sess.execute(
                    select(func.count(TryOnSession.id)).where(
                        TryOnSession.provider_used.in_(
                            ["SMART_POSE_WARP", "PHOTOMETRIC_INPAINT", "photometric_inpaint", "LOCAL_GPU_VTON", "local_gpu"]
                        )
                    )
                )
            ).scalar_one()
        )
        cache_hit_count = int(
            (
                await db_sess.execute(
                    select(func.count(TryOnSession.id)).where(
                        TryOnSession.provider_used == "CACHE_HIT"
                    )
                )
            ).scalar_one()
        )
        estimated_api_cost = float(
            (
                await db_sess.execute(
                    select(func.coalesce(func.sum(TryOnJob.estimated_cost_usd), 0.0))
                )
            ).scalar_one()
            or 0.0
        )
        add_to_cart_after_tryon = int(
            (
                await db_sess.execute(
                    select(func.count(TryOnDemandEvent.id)).where(
                        TryOnDemandEvent.signal_type.in_(
                            ["ADD_TO_CART_AFTER_TRYON", "THEM_GIO_SAU_THU"]
                        )
                    )
                )
            ).scalar_one()
        )
        demand_events_count = int(
            (await db_sess.execute(select(func.count(TryOnDemandEvent.id)))).scalar_one()
        )
        live_video_hotswap_count = int(
            (
                await db_sess.execute(
                    select(func.count(TryOnDemandEvent.id)).where(
                        TryOnDemandEvent.signal_type == "LIVE_VIDEO_HOTSWAP"
                    )
                )
            ).scalar_one()
        )
        live_video_snapshot_count = int(
            (
                await db_sess.execute(
                    select(func.count(TryOnDemandEvent.id)).where(
                        TryOnDemandEvent.signal_type == "LIVE_VIDEO_SNAPSHOT"
                    )
                )
            ).scalar_one()
        )
        active_unpurged_images = int(
            (
                await db_sess.execute(
                    select(func.count(TempUserImage.id)).where(
                        TempUserImage.is_purged.is_(False)
                    )
                )
            ).scalar_one()
        )

    cache_hit_rate_pct = (
        round((cache_hit_count / total_sessions) * 100.0, 2) if total_sessions > 0 else 0.0
    )
    estimated_savings_usd = round(cache_hit_count * 0.03, 4)

    return build_api_response(
        {
            "totalSessions": total_sessions,
            "completedSessions": completed_sessions,
            "failedSessions": failed_sessions,
            "mockCount": mock_count,
            "falCount": fal_count,
            "hfGradioCount": hf_gradio_count,
            "smartPoseWarpCount": smart_pose_warp_count,
            "cacheHitCount": cache_hit_count,
            "cacheHitRatePct": cache_hit_rate_pct,
            "estimatedSavingsUsd": estimated_savings_usd,
            "estimatedApiCostUsd": round(estimated_api_cost, 4),
            "addToCartAfterTryonCount": add_to_cart_after_tryon,
            "demandEventsCount": demand_events_count,
            "liveVideoHotSwapCount": live_video_hotswap_count,
            "liveVideoSnapshotCount": live_video_snapshot_count,
            "activeUnpurgedImagesCount": active_unpurged_images,
        },
        request=request,
    )


# =============================================================================
# 6. Internal Auto-Purge & Dev/Test Expiry Helpers
# =============================================================================


def _assert_internal_secret(request: Request, settings: Settings) -> None:
    provided_secret = (request.headers.get("x-internal-secret") or "").strip()
    expected_secret = (settings.internal_service_secret or "").strip()
    if (
        not provided_secret
        or not expected_secret
        or not hmac.compare_digest(provided_secret, expected_secret)
    ):
        raise TryOnApiError(
            status_code=status.HTTP_403_FORBIDDEN,
            code="FORBIDDEN",
            message="Invalid or missing x-internal-secret header.",
        )


@internal_router.post("/run-purge")
async def run_auto_purge_now(request: Request) -> JSONResponse:
    settings, _, _, _, _, _, auto_purge = _get_services(request)
    _assert_internal_secret(request, settings)
    report = await auto_purge.run_once()
    return build_api_response(report.as_dict(), request=request)


@internal_router.post("/purge-now")
async def purge_now_internal(
    request: Request,
    body: PurgeNowRequestBody | None = None,
) -> JSONResponse:
    """
    Stage 2 internal purge endpoint (requires valid `x-internal-secret`).
    Accepts optional `force_before_iso` / `forceBeforeIso` and `session_id` / `sessionId`.
    Returns `{ purgedSessions, deletedObjects, ... }`.
    """
    settings, _, _, _, _, _, auto_purge = _get_services(request)
    _assert_internal_secret(request, settings)

    force_before_iso = body.force_before_iso if body else None
    session_id = body.session_id if body else None
    if force_before_iso is None:
        force_before_iso = request.query_params.get("force_before_iso") or request.query_params.get(
            "forceBeforeIso"
        )
    if session_id is None:
        session_id = request.query_params.get("session_id") or request.query_params.get(
            "sessionId"
        )

    report = await auto_purge.run_once(
        force_before_iso=force_before_iso,
        session_id=session_id,
    )
    return build_stage2_response(report.as_dict(), request=request)


@internal_router.post("/test-expire-session")
async def test_expire_session(
    request: Request,
    body: TestExpireSessionBody | None = None,
) -> JSONResponse:
    settings, _, _, _, _, _, auto_purge = _get_services(request)
    if settings.app_env.strip().lower() == "production":
        raise TryOnApiError(
            status_code=status.HTTP_403_FORBIDDEN,
            code="FORBIDDEN",
            message="test-expire-session is disabled in production.",
        )
    _assert_internal_secret(request, settings)
    res = await auto_purge.expire_session_for_test(
        session_id=body.session_id if body else None,
        temp_image_id=body.temp_image_id if body else None,
    )
    return build_api_response(res, request=request)


# =============================================================================
# 7. Internal Runtime Live-Video Tunnel Hot-Reload (`/v1/internal/runtime-config/live-video-tunnel`)
# =============================================================================

_VALID_ADMIN_TUNNEL_PROVIDERS: frozenset[str] = frozenset(
    {"remote_gpu", "disabled", "auto", "decart_lucy", "fal_lucy"}
)


class LiveVideoTunnelHotReloadBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    raw_env_block: str | None = Field(
        default=None,
        validation_alias=AliasChoices("rawEnvBlock", "raw_env_block"),
        max_length=4096,
    )
    remote_stream_vton_url: str | None = Field(
        default=None,
        validation_alias=AliasChoices("remoteStreamVtonUrl", "remote_stream_vton_url"),
        max_length=512,
    )
    remote_stream_vton_secret: str | None = Field(
        default=None,
        validation_alias=AliasChoices("remoteStreamVtonSecret", "remote_stream_vton_secret"),
        max_length=512,
    )
    live_video_provider: str | None = Field(
        default=None,
        validation_alias=AliasChoices(
            "liveVideoProvider",
            "live_video_provider",
            "tryonLiveVideoProvider",
            "tryon_live_video_provider",
        ),
        max_length=64,
    )
    persist_to_env: bool | None = Field(
        default=None,
        validation_alias=AliasChoices("persistToEnv", "persist_to_env"),
    )


def _assert_internal_service_secret(request: Request, settings: Settings) -> None:
    """Validate `X-Internal-Service-Secret` with constant-time `hmac.compare_digest` (HTTP 401 on failure)."""
    provided = (request.headers.get("x-internal-service-secret") or "").strip()
    expected = (settings.internal_service_secret or "").strip()
    if (
        not provided
        or not expected
        or not hmac.compare_digest(provided.encode("utf-8"), expected.encode("utf-8"))
    ):
        raise TryOnApiError(
            status_code=status.HTTP_401_UNAUTHORIZED,
            code="UNAUTHORIZED",
            message="Invalid or missing X-Internal-Service-Secret header.",
        )


def _normalize_tunnel_provider_value(raw_provider: str | None) -> str:
    cleaned = (raw_provider or "auto").strip().lower().replace("-", "_")
    if cleaned in ("disabled", "none", "off", "false"):
        return "disabled"
    if cleaned in ("decart_lucy", "decart"):
        return "decart_lucy"
    if cleaned in ("fal_lucy", "fal_realtime", "fal"):
        return "fal_lucy"
    if cleaned == "remote_gpu":
        return "remote_gpu"
    if cleaned == "auto":
        return "auto"
    raise TryOnApiError(
        status_code=status.HTTP_400_BAD_REQUEST,
        code="VALIDATION_ERROR",
        message=(
            f"Unsupported liveVideoProvider '{raw_provider}'. "
            "Allowed values: 'remote_gpu', 'disabled', 'auto', 'decart_lucy', 'fal_lucy'."
        ),
    )


def _mask_tunnel_secret(raw_secret: str | None) -> tuple[bool, str | None]:
    """Return `(secretConfigured, secretMasked)` where `secretMasked` is `'••••' + last4` (NEVER raw secret)."""
    cleaned = (raw_secret or "").strip()
    if not cleaned:
        return False, None
    if len(cleaned) > 4:
        return True, f"••••{cleaned[-4:]}"
    return True, "••••"


def _parse_raw_env_tunnel_block(raw_block: str | None) -> dict[str, str]:
    parsed: dict[str, str] = {}
    if not raw_block:
        return parsed
    for raw_line in raw_block.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.lower().startswith("export "):
            line = line[7:].strip()
        if "=" not in line:
            continue
        key, val = line.split("=", 1)
        clean_key = key.strip().upper()
        clean_val = val.strip()
        if len(clean_val) >= 2 and clean_val[0] == clean_val[-1] and clean_val[0] in ("'", '"'):
            clean_val = clean_val[1:-1].strip()
        if clean_key in (
            "TRYON_LIVE_VIDEO_PROVIDER",
            "REMOTE_STREAM_VTON_URL",
            "REMOTE_STREAM_VTON_SECRET",
        ):
            parsed[clean_key] = clean_val
    return parsed


_ALLOWED_HTTPS_TUNNEL_SUFFIXES: tuple[str, ...] = (
    ".trycloudflare.com",
    ".modal.run",
    ".ngrok-free.app",
    ".ngrok.app",
)
_TUNNEL_SUBDOMAIN_LABEL_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")


def _validate_runtime_tunnel_url(raw_url: str, *, app_env: str = "development") -> str:
    """
    Validate runtime `REMOTE_STREAM_VTON_URL` matching BFF's strict allowlist:
      - `https://` on `*.trycloudflare.com`, `*.modal.run`, `*.ngrok-free.app`, `*.ngrok.app` (port 443, root origin only)
      - OR non-production `http://127.0.0.1:4029` / `http://localhost:4029`
    """
    cleaned = (raw_url or "").strip()
    if not cleaned:
        return ""
    parsed = urlparse(cleaned)
    if parsed.query or parsed.fragment:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="SSRF_BLOCKED_TUNNEL_HOST",
            message="REMOTE_STREAM_VTON_URL must not contain query parameters or fragments.",
        )
    if parsed.path not in ("", "/"):
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="SSRF_BLOCKED_TUNNEL_HOST",
            message="REMOTE_STREAM_VTON_URL only accepts a root origin without subpaths.",
        )
    raw_hostname = (parsed.hostname or "").strip().lower()
    if not raw_hostname or raw_hostname.endswith("."):
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="SSRF_BLOCKED_TUNNEL_HOST",
            message="Invalid hostname in REMOTE_STREAM_VTON_URL.",
        )
    try:
        origin, scheme, host, port = _normalize_origin(cleaned)
    except ValueError as exc:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="SSRF_BLOCKED_TUNNEL_HOST",
            message=f"Invalid REMOTE_STREAM_VTON_URL: {exc}",
        ) from exc

    is_prod = (app_env or "").strip().lower() == "production"
    if scheme == "http":
        if not is_prod and host in ("127.0.0.1", "localhost") and port == 4029:
            return f"http://{host}:4029"
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="SSRF_BLOCKED_TUNNEL_HOST",
            message=(
                "HTTP tunnel URL is only permitted in non-production for "
                "http://127.0.0.1:4029 or http://localhost:4029."
            ),
        )

    if scheme != "https" or port != 443:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="SSRF_BLOCKED_TUNNEL_HOST",
            message="Remote live-video tunnel URL must use HTTPS on standard port 443.",
        )

    if host in ("localhost", "localhost.localdomain") or host.endswith(".localhost"):
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="SSRF_BLOCKED_TUNNEL_HOST",
            message="Blocked localhost hostname in HTTPS REMOTE_STREAM_VTON_URL.",
        )

    try:
        literal_ip = ipaddress.ip_address(host.split("%", 1)[0])
    except ValueError:
        literal_ip = None
    if literal_ip is not None:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="SSRF_BLOCKED_TUNNEL_HOST",
            message=f"Blocked raw IP literal '{literal_ip}' in REMOTE_STREAM_VTON_URL.",
        )

    matched_suffix = next(
        (suffix for suffix in _ALLOWED_HTTPS_TUNNEL_SUFFIXES if host.endswith(suffix)),
        None,
    )
    if matched_suffix is None:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="SSRF_BLOCKED_TUNNEL_HOST",
            message=(
                "SSRF blocked: REMOTE_STREAM_VTON_URL must match *.trycloudflare.com, "
                "*.modal.run, *.ngrok-free.app, or *.ngrok.app."
            ),
        )

    prefix = host[: len(host) - len(matched_suffix)]
    labels = prefix.split(".") if prefix else []
    if not labels or any(not _TUNNEL_SUBDOMAIN_LABEL_RE.match(lbl) for lbl in labels):
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="SSRF_BLOCKED_TUNNEL_HOST",
            message="Invalid tunnel subdomain in REMOTE_STREAM_VTON_URL.",
        )

    return f"https://{host}"


def _build_runtime_tunnel_status_payload(settings: Settings, *, message: str | None = None) -> dict[str, Any]:
    raw_url = (settings.remote_stream_vton_url or "").strip()
    provider_val = _normalize_tunnel_provider_value(settings.tryon_live_video_provider)
    secret_configured, secret_masked = _mask_tunnel_secret(settings.remote_stream_vton_secret)
    configured = bool(raw_url)
    healthy = bool(configured and provider_val != "disabled")
    return {
        "ok": True,
        "configured": configured,
        "liveVideoProvider": provider_val,
        "remoteStreamVtonUrl": raw_url if raw_url else None,
        "secretConfigured": secret_configured,
        "secretMasked": secret_masked,
        "healthy": healthy,
        "checkedAt": utcnow().isoformat(),
        "message": message,
    }


@v1_internal_router.get("/runtime-config/live-video-tunnel")
async def get_runtime_live_video_tunnel_config(request: Request) -> JSONResponse:
    """Inspect current in-memory Live Video Tunnel configuration with masked secret."""
    settings, _, _, _, _, _, _ = _get_services(request)
    _assert_internal_service_secret(request, settings)
    status_payload = _build_runtime_tunnel_status_payload(settings)
    return build_stage2_response(
        status_payload,
        request=request,
        status_code=status.HTTP_200_OK,
    )


@v1_internal_router.put("/runtime-config/live-video-tunnel")
async def update_runtime_live_video_tunnel_config(
    body: LiveVideoTunnelHotReloadBody,
    request: Request,
) -> JSONResponse:
    """
    Hot-reload `remote_stream_vton_url`, `remote_stream_vton_secret`, and
    `tryon_live_video_provider` in-memory immediately (0 process restart required!).
    """
    settings, _, _, _, _, _, _ = _get_services(request)
    _assert_internal_service_secret(request, settings)

    env_parsed = _parse_raw_env_tunnel_block(body.raw_env_block)

    next_url: str | None = None
    if body.remote_stream_vton_url is not None:
        next_url = _validate_runtime_tunnel_url(
            body.remote_stream_vton_url,
            app_env=settings.app_env,
        )
    elif "REMOTE_STREAM_VTON_URL" in env_parsed:
        next_url = _validate_runtime_tunnel_url(
            env_parsed["REMOTE_STREAM_VTON_URL"],
            app_env=settings.app_env,
        )

    next_secret: str | None = None
    if body.remote_stream_vton_secret is not None:
        next_secret = body.remote_stream_vton_secret.strip()
    elif "REMOTE_STREAM_VTON_SECRET" in env_parsed:
        next_secret = env_parsed["REMOTE_STREAM_VTON_SECRET"]

    next_provider: str | None = None
    if body.live_video_provider is not None:
        next_provider = _normalize_tunnel_provider_value(body.live_video_provider)
    elif "TRYON_LIVE_VIDEO_PROVIDER" in env_parsed:
        next_provider = _normalize_tunnel_provider_value(env_parsed["TRYON_LIVE_VIDEO_PROVIDER"])

    if next_url is not None:
        settings.remote_stream_vton_url = next_url
    if next_secret is not None:
        settings.remote_stream_vton_secret = next_secret
    if next_provider is not None:
        settings.tryon_live_video_provider = next_provider
    clear_remote_video_worker_health_cache()

    msg = (
        "Đã cập nhật nóng đường hầm GPU Video trực tiếp trong bộ nhớ ai-tryon (:4009)."
        if (settings.remote_stream_vton_url or "").strip() and settings.tryon_live_video_provider != "disabled"
        else "Đã ngắt đường hầm GPU rời — chuyển về chế độ Ảnh Tĩnh HD Local (0đ)."
    )
    status_payload = _build_runtime_tunnel_status_payload(settings, message=msg)
    return build_stage2_response(
        status_payload,
        request=request,
        status_code=status.HTTP_200_OK,
    )
