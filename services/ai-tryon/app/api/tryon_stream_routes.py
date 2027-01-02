from __future__ import annotations

import base64
import hmac
import logging
import re
from datetime import timedelta
from typing import Any, Literal
from uuid import uuid4

import httpx
from fastapi import APIRouter, Request, status
from fastapi.responses import JSONResponse

from app.api import tryon_v1 as _tv1
from app.api.schemas_tryon import (
    MotionClipRequestBody,
    StreamHotSwapRequestBody,
    StreamOfferRequestBody,
    StreamTokenRequestBody,
)
from app.config import Settings
from app.db.models import TryOnDemandEvent, TryOnSession, utcnow
from app.preprocessing.multilayer_parser import resolve_local_storefront_asset_bytes
from app.providers.remote_video_worker_client import (
    MAX_MOTION_CLIP_FRAMES,
    RemoteVideoWorkerClient,
    RemoteVideoWorkerError,
    build_remote_video_worker_client_from_settings,
)
from app.security.vton_security_shield import (
    MagicBytesAndPillowSanitizer,
    OutboundUrlAndSsrfGuard,
    PrivacyConsentAndRoomAuthGuard,
    RoomAuthorizationError,
    VerifiedEndpointAllowlist,
)
from app.services.capability_probe import (
    DECART_CLIENT_TOKENS_URL,
    DECART_DEFAULT_VTON_MODEL,
    DECART_FREE_SETUP_URL,
    FAL_BILLING_SETUP_URL,
    FAL_DEFAULT_REALTIME_VTON_MODEL,
    FAL_REALTIME_TOKENS_URL,
    _resolve_live_video_provider,
)
from app.services.demand_signal import DemandSignalService

logger = logging.getLogger("atelier.ai_tryon.api.stream")


def _get_services(request: Request) -> Any:
    return _tv1._get_services(request)


def extract_caller_context(request: Request) -> Any:
    return _tv1.extract_caller_context(request)


def is_privileged_tryon_caller(request: Request, settings: Settings) -> bool:
    return _tv1.is_privileged_tryon_caller(request, settings)


def _decode_image_data_url(raw_value: str, *, max_bytes: int | None = None) -> bytes:
    return _tv1._decode_image_data_url(
        raw_value,
        max_bytes=_tv1.MAX_UPLOAD_BYTES if max_bytes is None else max_bytes,
    )


def _assert_vton_wearable_garment(garment_category: str | None, garment_name: str | None) -> None:
    _tv1._assert_vton_wearable_garment(garment_category, garment_name)


def build_stage2_response(payload: dict[str, Any], *, request: Request, status_code: int = 200) -> JSONResponse:
    return _tv1.build_stage2_response(payload, request=request, status_code=status_code)


TryOnApiError = _tv1.TryOnApiError
v1_router = APIRouter()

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
        raw_garment = _decode_image_data_url(body.garment_image_b64, max_bytes=_tv1.MAX_UPLOAD_BYTES)
        MagicBytesAndPillowSanitizer.validate_magic_bytes_strict(
            raw_garment,
            max_bytes=_tv1.MAX_UPLOAD_BYTES,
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
        raw_garment = _decode_image_data_url(body.garment_image_b64, max_bytes=_tv1.MAX_UPLOAD_BYTES)
        MagicBytesAndPillowSanitizer.validate_magic_bytes_strict(
            raw_garment,
            max_bytes=_tv1.MAX_UPLOAD_BYTES,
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

    # Shield 3: Validate garment, EVERY frame in frames_b64 (cumulative byte + pixel budget), and video_b64
    resolved_garment_b64 = (body.garment_image_b64 or "").strip()
    if resolved_garment_b64:
        raw_garment = _decode_image_data_url(resolved_garment_b64, max_bytes=_tv1.MAX_UPLOAD_BYTES)
        MagicBytesAndPillowSanitizer.validate_magic_bytes_strict(
            raw_garment,
            max_bytes=_tv1.MAX_UPLOAD_BYTES,
        )
    if body.frames_b64:
        max_total_b64_chars = int(_tv1.MAX_MOTION_CLIP_TOTAL_FRAME_BYTES * 1.44) + (len(body.frames_b64) * 128)
        cumulative_b64_chars = 0
        cumulative_frame_bytes = 0
        cumulative_pixels = 0
        for raw_frame in body.frames_b64:
            cleaned_frame = (raw_frame or "").strip()
            cumulative_b64_chars += len(cleaned_frame)
            if cumulative_b64_chars > max_total_b64_chars:
                raise TryOnApiError(
                    status_code=413,
                    code="FILE_TOO_LARGE",
                    message=(
                        f"Tổng dung lượng khung hình Motion Clip vượt quá giới hạn "
                        f"{_tv1.MAX_MOTION_CLIP_TOTAL_FRAME_BYTES // (1024 * 1024)} MB."
                    ),
                )
            frame_bytes = _decode_image_data_url(cleaned_frame, max_bytes=_tv1.MAX_UPLOAD_BYTES)
            cumulative_frame_bytes += len(frame_bytes)
            if cumulative_frame_bytes > _tv1.MAX_MOTION_CLIP_TOTAL_FRAME_BYTES:
                raise TryOnApiError(
                    status_code=413,
                    code="FILE_TOO_LARGE",
                    message=(
                        f"Tổng dung lượng khung hình Motion Clip vượt quá giới hạn "
                        f"{_tv1.MAX_MOTION_CLIP_TOTAL_FRAME_BYTES // (1024 * 1024)} MB."
                    ),
                )
            MagicBytesAndPillowSanitizer.validate_magic_bytes_strict(
                frame_bytes,
                max_bytes=_tv1.MAX_UPLOAD_BYTES,
            )
            w, h = MagicBytesAndPillowSanitizer.check_header_dimensions(frame_bytes)
            cumulative_pixels += int(w) * int(h)
            if cumulative_pixels > _tv1.MAX_MOTION_CLIP_TOTAL_PIXELS:
                raise TryOnApiError(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    code="CLIP_PIXEL_BUDGET_EXCEEDED",
                    message="Tổng số điểm ảnh của các khung hình Motion Clip vượt quá ngân sách cho phép.",
                )
    if has_video and body.video_b64:
        cleaned_vid = body.video_b64.strip()
        if cleaned_vid.lower().startswith("data:"):
            if "," not in cleaned_vid:
                raise TryOnApiError(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    code="INVALID_VIDEO_MAGIC_BYTES",
                    message="Định dạng data URL video không hợp lệ.",
                )
            cleaned_vid = cleaned_vid.split(",", 1)[1].strip()
        cleaned_vid = re.sub(r"\s+", "", cleaned_vid)
        max_vid_b64_chars = int(_tv1.MAX_MOTION_CLIP_VIDEO_BYTES * 1.44)
        if len(cleaned_vid) > max_vid_b64_chars:
            raise TryOnApiError(
                status_code=413,
                code="FILE_TOO_LARGE",
                message=(
                    f"Kích thước video clip vượt quá giới hạn tối đa "
                    f"{_tv1.MAX_MOTION_CLIP_VIDEO_BYTES // (1024 * 1024)} MB."
                ),
            )
        pad = (-len(cleaned_vid)) % 4
        if pad:
            cleaned_vid += "=" * pad
        try:
            vid_bytes = base64.b64decode(cleaned_vid, validate=True)
        except Exception as exc:
            raise TryOnApiError(
                status_code=status.HTTP_400_BAD_REQUEST,
                code="INVALID_VIDEO_MAGIC_BYTES",
                message="Không thể giải mã dữ liệu Base64 của video clip.",
            ) from exc
        if len(vid_bytes) > _tv1.MAX_MOTION_CLIP_VIDEO_BYTES:
            raise TryOnApiError(
                status_code=413,
                code="FILE_TOO_LARGE",
                message=(
                    f"Kích thước video clip vượt quá giới hạn tối đa "
                    f"{_tv1.MAX_MOTION_CLIP_VIDEO_BYTES // (1024 * 1024)} MB."
                ),
            )
        is_mp4 = len(vid_bytes) >= 12 and vid_bytes[4:8] == b"ftyp"
        is_webm = len(vid_bytes) >= 4 and vid_bytes[:4] == b"\x1a\x45\xdf\xa3"
        if not (is_mp4 or is_webm):
            raise TryOnApiError(
                status_code=status.HTTP_400_BAD_REQUEST,
                code="INVALID_VIDEO_MAGIC_BYTES",
                message="Tệp video clip không hợp lệ (chỉ chấp nhận MP4 ftyp hoặc WebM EBML).",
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
            allowed_buckets = (minio.garments_bucket, minio.public_bucket)
            validated_url = OutboundUrlAndSsrfGuard.validate_garment_source_url(
                raw_url,
                minio_endpoint_url=settings.minio_endpoint_url,
                allowed_minio_buckets=allowed_buckets,
                private_bucket=minio.private_bucket,
            )
            try:
                garment_bytes = await OutboundUrlAndSsrfGuard.safe_fetch_bytes(
                    validated_url,
                    allow_configured_minio=True,
                    minio_endpoint_url=settings.minio_endpoint_url,
                    allowed_minio_buckets=allowed_buckets,
                    private_bucket=minio.private_bucket,
                    max_bytes=_tv1.MAX_UPLOAD_BYTES,
                )
            except httpx.HTTPError as exc:
                raise TryOnApiError(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    code="GARMENT_IMAGE_FETCH_FAILED",
                    message=f"Không thể tải ảnh trang phục từ garmentImageUrl ({exc.__class__.__name__}).",
                ) from exc
        MagicBytesAndPillowSanitizer.validate_magic_bytes_strict(
            garment_bytes,
            max_bytes=_tv1.MAX_UPLOAD_BYTES,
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




def register_stream_routes(target_v1_router: APIRouter) -> None:
    target_v1_router.include_router(v1_router)
