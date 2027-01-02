"""
TryVibe Stage 2B — Standalone 24GB+ GPU Self-Hosted Video VTON Worker HTTP Service
==================================================================================
Port `4029` FastAPI application exposing:
  - `GET    /health`
  - `POST   /v1/video-vton/stream/offer`
  - `POST   /v1/video-vton/stream/{session_id}/frame`
  - `POST   /v1/video-vton/stream/{session_id}/hot-swap`
  - `DELETE /v1/video-vton/stream/{session_id}`
  - `POST   /v1/video-vton/motion-clip`
  - `POST   /v1/video-vton/animate-still`

Zero-Trust Enforcements:
  - Constant-time `X-TryOn-Worker-Secret` (`hmac.compare_digest`) on ALL non-health routes.
  - Hard `40s` (`TRYON_STREAM_MAX_SECONDS = 40`) server-side WebRTC circuit breaker.
  - Strict magic-bytes validation on images/frames/video clips & ZERO disk retention.
"""

from __future__ import annotations

import base64
from contextlib import asynccontextmanager
from typing import Any, AsyncIterator, Callable

from fastapi import FastAPI, Request, Response, status
from fastapi.responses import JSONResponse

from .config import VideoWorkerSettings, get_video_worker_settings
from .gpu_probe import (
    GpuHardwareInfo,
    inspect_model_weights,
    probe_gpu_hardware,
)
from .motion_clip_engine import (
    DEFAULT_I2V_MOTION_PROMPT,
    MotionClipEngine,
    MotionClipPipelineProtocol,
    StillToVideoI2VEngine,
    StillToVideoPipelineProtocol,
)
from .neural_frame_engine import NeuralStreamFrameProcessor
from .security import (
    MAX_IMAGE_BYTES,
    WORKER_SECRET_HEADER,
    VideoWeightsNotInstalledError,
    VideoWorkerError,
    WorkerValidationError,
    decode_base64_to_bytearray,
    verify_worker_secret,
    zeroize_buffer,
)
from .webrtc_session import LiveVideoPeerBackend, WebRTCLiveVideoManager


async def _read_request_stream_capped(
    request: Request,
    *,
    max_bytes: int,
    field: str = "body",
) -> bytearray:
    """Stream HTTP request body in bounded chunks, aborting immediately with 413 if `> max_bytes`."""
    raw_cl = (request.headers.get("content-length") or "").strip()
    if raw_cl.isdigit() and int(raw_cl) > max_bytes:
        raise WorkerValidationError(
            f"Request {field} exceeds maximum allowed size ({max_bytes} bytes).",
            code="FILE_TOO_LARGE",
            status_code=413,
            details={"field": field, "sizeBytes": int(raw_cl), "maxBytes": max_bytes},
        )
    buf = bytearray()
    async for chunk in request.stream():
        if not chunk:
            continue
        if len(buf) + len(chunk) > max_bytes:
            zeroize_buffer(buf)
            raise WorkerValidationError(
                f"Request {field} exceeds maximum allowed size ({max_bytes} bytes).",
                code="FILE_TOO_LARGE",
                status_code=413,
                details={"field": field, "maxBytes": max_bytes},
            )
        buf.extend(chunk)
    return buf


@asynccontextmanager
async def _lifespan(application: FastAPI) -> AsyncIterator[None]:
    try:
        yield
    finally:
        manager: WebRTCLiveVideoManager = application.state.webrtc_manager
        await manager.close_all(reason="worker_shutdown")


def create_video_worker_app(
    settings: VideoWorkerSettings | None = None,
    *,
    gpu_probe: Callable[[], GpuHardwareInfo] = probe_gpu_hardware,
    peer_backend: LiveVideoPeerBackend | None = None,
    frame_processor: NeuralStreamFrameProcessor | None = None,
    motion_pipelines: dict[str, MotionClipPipelineProtocol] | None = None,
    webrtc_manager: WebRTCLiveVideoManager | None = None,
    motion_clip_engine: MotionClipEngine | None = None,
    still_to_video_pipeline: StillToVideoPipelineProtocol | None = None,
    still_to_video_engine: StillToVideoI2VEngine | None = None,
) -> FastAPI:
    resolved_settings = settings or get_video_worker_settings()
    resolved_webrtc = webrtc_manager or WebRTCLiveVideoManager(
        settings=resolved_settings,
        gpu_probe=gpu_probe,
        peer_backend=peer_backend,
        frame_processor=frame_processor,
    )
    resolved_motion = motion_clip_engine or MotionClipEngine(
        settings=resolved_settings,
        gpu_probe=gpu_probe,
        pipelines=motion_pipelines,
    )
    resolved_i2v = still_to_video_engine or StillToVideoI2VEngine(
        settings=resolved_settings,
        gpu_probe=gpu_probe,
        pipeline=still_to_video_pipeline,
    )

    is_prod = (resolved_settings.app_env or "").strip().lower() == "production"
    application = FastAPI(
        title="TryVibe Self-Hosted 24GB+ GPU Real-Time Video VTON Worker",
        version=resolved_settings.service_version,
        description=(
            "100% self-hosted 24GB+ VRAM GPU Video VTON worker supporting real-time WebRTC "
            "StreamVTON TensorRT (with 40s circuit breaker & garment hot-swap) and "
            "3–5s Motion Clip Try-On (CatV2TON / MagicTryOn-1.3B-Turbo)."
        ),
        lifespan=_lifespan,
        docs_url=None if is_prod else "/docs",
        redoc_url=None if is_prod else "/redoc",
        openapi_url=None if is_prod else "/openapi.json",
    )
    application.state.settings = resolved_settings
    application.state.gpu_probe = gpu_probe
    application.state.webrtc_manager = resolved_webrtc
    application.state.motion_clip_engine = resolved_motion
    application.state.still_to_video_engine = resolved_i2v

    @application.exception_handler(VideoWorkerError)
    async def handle_video_worker_error(
        _request: Request,
        exc: VideoWorkerError,
    ) -> JSONResponse:
        body: dict[str, Any] = {
            "ok": False,
            "code": exc.code,
            "errorCode": exc.code,
            "message": exc.message,
            "error": {
                "code": exc.code,
                "message": exc.message,
                **({"details": exc.details} if exc.details else {}),
            },
        }
        for key in (
            "gpuName",
            "vramTotalMb",
            "vramFreeMb",
            "vramTotalGb",
            "minVramGb",
            "streamMaxSeconds",
            "fallbackMode",
            "missingWeights",
            "downloadGuide",
        ):
            if key in exc.details:
                body[key] = exc.details[key]
        if isinstance(exc, VideoWeightsNotInstalledError):
            body["missingWeights"] = list(exc.missing_weights)
            body["downloadGuide"] = dict(exc.download_guide)
        return JSONResponse(status_code=exc.status_code, content=body)

    @application.get("/health", tags=["system"])
    async def health(request: Request) -> dict[str, Any]:
        cfg: VideoWorkerSettings = request.app.state.settings
        probe_fn: Callable[[], GpuHardwareInfo] = request.app.state.gpu_probe
        webrtc: WebRTCLiveVideoManager = request.app.state.webrtc_manager
        motion: MotionClipEngine = request.app.state.motion_clip_engine
        i2v: StillToVideoI2VEngine = request.app.state.still_to_video_engine

        hw = probe_fn()
        weights = inspect_model_weights(cfg)

        return {
            "ok": True,
            "service": cfg.service_name,
            "version": cfg.service_version,
            "gpuName": hw.gpu_name,
            "gpuCount": int(hw.gpu_count or 0),
            "dualGpuActive": webrtc.frame_processor.is_dual_gpu_active(hw),
            "vramTotalMb": hw.vram_total_mb,
            "vramFreeMb": hw.vram_free_mb,
            "vramTotalGb": hw.vram_total_gb,
            "minVramGb": cfg.min_vram_gb,
            "cudaAvailable": hw.cuda_available,
            "aiortcAvailable": hw.aiortc_available,
            "avAvailable": hw.av_available,
            "webrtcReady": webrtc.is_webrtc_ready(hw),
            "frameTunnelReady": webrtc.frame_processor.is_ready(hw),
            "occlusionMaskReady": webrtc.frame_processor.is_occlusion_mask_ready(hw, weights),
            "lcmLoraLoaded": webrtc.frame_processor.is_lcm_lora_loaded(hw, weights),
            "tryvibeLoraLoaded": webrtc.frame_processor.is_tryvibe_lora_loaded(hw),
            "neuralFrameEngine": webrtc.frame_processor.engine_name,
            "motionClipReady": motion.is_motion_clip_ready(hw),
            "cloudI2vReady": i2v.is_cloud_i2v_ready(hw),
            "supportedBackends": weights.supported_backends,
            "activeSessions": webrtc.active_session_count,
            "maxStreamSeconds": cfg.max_stream_seconds,
            "liveEngineMode": cfg.live_engine_mode,
            "targetFps": cfg.target_fps,
            "resolution": cfg.resolution,
            "missingWeights": list(weights.missing_weights),
        }

    @application.post("/v1/video-vton/stream/offer", tags=["webrtc-live"])
    async def stream_offer(request: Request) -> JSONResponse:
        cfg: VideoWorkerSettings = request.app.state.settings
        verify_worker_secret(request, cfg.worker_secret)
        webrtc: WebRTCLiveVideoManager = request.app.state.webrtc_manager

        try:
            payload = await request.json()
        except Exception as exc:
            raise WorkerValidationError(
                "WebRTC offer request body must be valid JSON.",
                code="INVALID_STREAM_OFFER",
            ) from exc
        if not isinstance(payload, dict):
            raise WorkerValidationError(
                "WebRTC offer payload must be a JSON object.",
                code="INVALID_STREAM_OFFER",
            )

        raw_max = payload.get(
            "maxStreamSeconds",
            payload.get("maxDurationSeconds", payload.get("maxSeconds")),
        )
        result = await webrtc.handle_offer(
            sdp=str(payload.get("sdp") or ""),
            sdp_type=str(payload.get("type") or payload.get("sdpType") or "offer"),
            session_id=payload.get("sessionId") or payload.get("session_id"),
            garment_image_b64=payload.get("garmentImageB64") or payload.get("garment_image_b64"),
            garment_image_url=payload.get("garmentImageUrl") or payload.get("garment_image_url"),
            garment_name=str(payload.get("garmentName") or payload.get("garment_name") or ""),
            cloth_type=str(payload.get("clothType") or payload.get("cloth_type") or "upper"),
            max_stream_seconds=int(raw_max) if raw_max is not None else None,
        )
        return JSONResponse(
            status_code=status.HTTP_200_OK,
            content=result,
            headers={
                "X-TryOn-Video-Engine": str(result["engine"]),
                "X-TryOn-Stream-Max-Seconds": str(result["streamMaxSeconds"]),
            },
        )

    @application.post("/v1/video-vton/stream/{session_id}/hot-swap", tags=["webrtc-live"])
    async def stream_hot_swap(session_id: str, request: Request) -> JSONResponse:
        cfg: VideoWorkerSettings = request.app.state.settings
        verify_worker_secret(request, cfg.worker_secret)
        webrtc: WebRTCLiveVideoManager = request.app.state.webrtc_manager

        try:
            payload = await request.json()
        except Exception as exc:
            raise WorkerValidationError(
                "Hot-swap request body must be valid JSON.",
                code="INVALID_REQUEST_BODY",
            ) from exc
        if not isinstance(payload, dict):
            raise WorkerValidationError(
                "Hot-swap payload must be a JSON object.",
                code="INVALID_REQUEST_BODY",
            )

        result = await webrtc.hot_swap_garment(
            session_id=session_id,
            garment_image_b64=payload.get("garmentImageB64") or payload.get("garment_image_b64"),
            garment_image_url=payload.get("garmentImageUrl") or payload.get("garment_image_url"),
            garment_name=str(payload.get("garmentName") or payload.get("garment_name") or ""),
            cloth_type=str(payload.get("clothType") or payload.get("cloth_type") or "upper"),
        )
        return JSONResponse(
            status_code=status.HTTP_200_OK,
            content=result,
            headers={
                "X-TryOn-Hot-Swap-Count": str(result["hotSwapCount"]),
                "X-TryOn-Transition-Ms": str(result["transitionMs"]),
            },
        )

    @application.delete("/v1/video-vton/stream/{session_id}", tags=["webrtc-live"])
    async def stream_teardown(session_id: str, request: Request) -> JSONResponse:
        cfg: VideoWorkerSettings = request.app.state.settings
        verify_worker_secret(request, cfg.worker_secret)
        webrtc: WebRTCLiveVideoManager = request.app.state.webrtc_manager

        result = await webrtc.close_session(session_id, reason="client_teardown")
        return JSONResponse(status_code=status.HTTP_200_OK, content=result)

    @application.post("/v1/video-vton/stream/{session_id}/frame", tags=["webrtc-live"])
    async def stream_frame(session_id: str, request: Request) -> Response:
        cfg: VideoWorkerSettings = request.app.state.settings
        verify_worker_secret(request, cfg.worker_secret)
        webrtc: WebRTCLiveVideoManager = request.app.state.webrtc_manager

        def _parse_quality(raw_val: Any) -> int:
            if raw_val is None or raw_val == "":
                return 85
            try:
                return int(raw_val)
            except (TypeError, ValueError) as exc:
                raise WorkerValidationError(
                    "Frame 'quality' must be an integer between 40 and 98.",
                    code="INVALID_REQUEST_BODY",
                    details={"field": "quality"},
                ) from exc

        content_type_hdr = (request.headers.get("content-type") or "").split(";", 1)[0].strip().lower()
        query = request.query_params

        frame_buf: bytearray | None = None
        is_binary_upload = content_type_hdr in (
            "image/jpeg",
            "image/png",
            "image/webp",
            "application/octet-stream",
        )

        try:
            if is_binary_upload:
                frame_buf = await _read_request_stream_capped(
                    request,
                    max_bytes=MAX_IMAGE_BYTES,
                    field="frame",
                )
                if not frame_buf:
                    raise WorkerValidationError(
                        "Empty binary frame body.",
                        code="INVALID_IMAGE_MAGIC_BYTES",
                        details={"field": "frame"},
                    )
                garment_b64 = (
                    request.headers.get("x-tryon-garment-b64")
                    or query.get("garmentImageB64")
                    or query.get("garment_image_b64")
                )
                garment_url = query.get("garmentImageUrl") or query.get("garment_image_url")
                garment_name = str(query.get("garmentName") or query.get("garment_name") or "")
                cloth_type = query.get("clothType") or query.get("cloth_type")
                output_format = str(query.get("outputFormat") or query.get("output_format") or "jpeg")
                response_format = str(
                    query.get("responseFormat") or query.get("response_format") or "binary"
                ).strip().lower()
                quality = _parse_quality(query.get("quality"))
            else:
                raw_json_buf = await _read_request_stream_capped(
                    request,
                    max_bytes=(MAX_IMAGE_BYTES * 3) + (256 * 1024),
                    field="jsonBody",
                )
                try:
                    import json as _json

                    payload = _json.loads(raw_json_buf)
                except Exception as exc:
                    raise WorkerValidationError(
                        "Stream frame request body must be valid JSON or binary image/*",
                        code="INVALID_REQUEST_BODY",
                    ) from exc
                finally:
                    zeroize_buffer(raw_json_buf)
                if not isinstance(payload, dict):
                    raise WorkerValidationError(
                        "Stream frame JSON payload must be an object.",
                        code="INVALID_REQUEST_BODY",
                    )
                raw_frame_b64 = (
                    payload.get("frameB64")
                    or payload.get("frame_b64")
                    or payload.get("imageB64")
                    or payload.get("image_b64")
                )
                frame_buf = decode_base64_to_bytearray(
                    raw_frame_b64,
                    max_bytes=MAX_IMAGE_BYTES,
                    label="frameB64",
                    error_code="INVALID_IMAGE_MAGIC_BYTES",
                )
                garment_b64 = payload.get("garmentImageB64") or payload.get("garment_image_b64")
                garment_url = payload.get("garmentImageUrl") or payload.get("garment_image_url")
                garment_name = str(payload.get("garmentName") or payload.get("garment_name") or "")
                cloth_type = payload.get("clothType") or payload.get("cloth_type")
                output_format = str(
                    payload.get("outputFormat") or payload.get("output_format") or "jpeg"
                )
                response_format = str(
                    payload.get("responseFormat") or payload.get("response_format") or "json"
                ).strip().lower()
                quality = _parse_quality(payload.get("quality"))

            res = await webrtc.process_stream_frame(
                session_id=session_id,
                frame_buf=frame_buf,
                garment_image_b64=garment_b64,
                garment_image_url=garment_url,
                garment_name=garment_name,
                cloth_type=str(cloth_type) if cloth_type is not None else None,
                output_format=output_format,
                quality=quality,
            )
            frame_buf = None  # Zeroized inside process_stream_frame
        except Exception:
            zeroize_buffer(frame_buf)
            raise

        telemetry_headers = {
            "X-TryOn-Video-Engine": str(res["engine"]),
            "X-TryOn-Latency-Ms": str(res["latency_ms"]),
            "X-TryOn-Vram-Peak-Mb": str(res["vram_peak_mb"]),
            "X-TryOn-Garment-Cache-Hit": "1" if res["garment_cache_hit"] else "0",
            "X-TryOn-Hot-Swap-Count": str(res["hot_swap_count"]),
            "X-TryOn-Stream-Remaining-Seconds": f"{res['remaining_seconds']:.3f}",
        }

        accept_hdr = (request.headers.get("accept") or "").lower()
        wants_binary = response_format == "binary" or (
            response_format != "json"
            and any(m in accept_hdr for m in ("image/jpeg", "image/webp", "image/png"))
        )
        if wants_binary:
            return Response(
                content=res["frame_bytes"],
                status_code=status.HTTP_200_OK,
                media_type=res["content_type"],
                headers=telemetry_headers,
            )

        encoded_b64 = base64.b64encode(res["frame_bytes"]).decode("ascii")
        return JSONResponse(
            status_code=status.HTTP_200_OK,
            headers=telemetry_headers,
            content={
                "ok": True,
                "sessionId": res["session_id"],
                "engine": res["engine"],
                "contentType": res["content_type"],
                "frameB64": encoded_b64,
                "frameDataUrl": f"data:{res['content_type']};base64,{encoded_b64}",
                "width": res["width"],
                "height": res["height"],
                "latencyMs": res["latency_ms"],
                "vramPeakMb": res["vram_peak_mb"],
                "garmentCacheHit": res["garment_cache_hit"],
                "hotSwapCount": res["hot_swap_count"],
                "clothType": res["cloth_type"],
                "remainingSeconds": res["remaining_seconds"],
                "sizeBytes": len(res["frame_bytes"]),
            },
        )

    @application.post("/v1/video-vton/motion-clip", tags=["motion-clip"])
    async def motion_clip(request: Request) -> Response:
        cfg: VideoWorkerSettings = request.app.state.settings
        verify_worker_secret(request, cfg.worker_secret)
        motion: MotionClipEngine = request.app.state.motion_clip_engine

        try:
            payload = await request.json()
        except Exception as exc:
            raise WorkerValidationError(
                "Motion clip request body must be valid JSON.",
                code="INVALID_REQUEST_BODY",
            ) from exc
        if not isinstance(payload, dict):
            raise WorkerValidationError(
                "Motion clip payload must be a JSON object.",
                code="INVALID_REQUEST_BODY",
            )

        garment_b64 = payload.get("garmentImageB64") or payload.get("garment_image_b64") or ""
        frames_b64 = payload.get("framesB64") if "framesB64" in payload else payload.get("frames_b64")
        video_b64 = payload.get("videoB64") if "videoB64" in payload else payload.get("video_b64")
        cloth_type = str(payload.get("clothType") or payload.get("cloth_type") or "upper")
        engine = str(payload.get("engine") or "catv2ton")
        fps = int(payload.get("fps") or 16)
        raw_dur = payload.get("durationSeconds", payload.get("duration_seconds"))
        duration_seconds = float(raw_dur) if raw_dur is not None else None
        output_format = str(
            payload.get("outputFormat") or payload.get("output_format") or "mp4"
        ).strip().lower()
        response_format = str(
            payload.get("responseFormat") or payload.get("response_format") or "json"
        ).strip().lower()

        result = await motion.synthesize_motion_clip(
            garment_image_b64=str(garment_b64),
            frames_b64=frames_b64,
            video_b64=video_b64,
            cloth_type=cloth_type,
            engine=engine,
            fps=fps,
            duration_seconds=duration_seconds,
            output_format=output_format,  # type: ignore[arg-type]
        )

        telemetry_headers = {
            "X-TryOn-Video-Engine": result.engine,
            "X-TryOn-Latency-Ms": str(result.latency_ms),
            "X-TryOn-Vram-Peak-Mb": str(result.vram_peak_mb),
            "X-TryOn-Video-Fps": f"{result.fps:.2f}",
            "X-TryOn-Frame-Count": str(result.frame_count),
            "X-TryOn-Duration-Seconds": f"{result.duration_seconds:.3f}",
            "X-TryOn-Video-Width": str(result.width),
            "X-TryOn-Video-Height": str(result.height),
        }

        accept_hdr = (request.headers.get("accept") or "").lower()
        wants_binary = response_format == "binary" or (
            response_format != "json" and ("video/mp4" in accept_hdr or "video/webm" in accept_hdr)
        )
        if wants_binary:
            return Response(
                content=result.video_bytes,
                status_code=status.HTTP_200_OK,
                media_type=result.content_type,
                headers=telemetry_headers,
            )

        return JSONResponse(
            status_code=status.HTTP_200_OK,
            headers=telemetry_headers,
            content={
                "ok": True,
                "engine": result.engine,
                "contentType": result.content_type,
                "videoB64": base64.b64encode(result.video_bytes).decode("ascii"),
                "latencyMs": result.latency_ms,
                "vramPeakMb": result.vram_peak_mb,
                "fps": result.fps,
                "frameCount": result.frame_count,
                "durationSeconds": result.duration_seconds,
                "width": result.width,
                "height": result.height,
                "clothType": result.cloth_type,
                "sizeBytes": len(result.video_bytes),
            },
        )

    @application.post("/v1/video-vton/animate-still", tags=["cloud-i2v"])
    async def animate_still_i2v(request: Request) -> JSONResponse:
        cfg: VideoWorkerSettings = request.app.state.settings
        verify_worker_secret(request, cfg.worker_secret)
        i2v: StillToVideoI2VEngine = request.app.state.still_to_video_engine

        raw_i2v_buf = await _read_request_stream_capped(
            request,
            max_bytes=(MAX_IMAGE_BYTES * 2) + (256 * 1024),
            field="jsonBody",
        )
        try:
            import json as _json

            payload = _json.loads(raw_i2v_buf)
        except Exception as exc:
            raise WorkerValidationError(
                "Cloud I2V animate-still request body must be valid JSON.",
                code="INVALID_REQUEST_BODY",
            ) from exc
        finally:
            zeroize_buffer(raw_i2v_buf)
        if not isinstance(payload, dict):
            raise WorkerValidationError(
                "Cloud I2V animate-still payload must be a JSON object.",
                code="INVALID_REQUEST_BODY",
            )

        image_b64 = (
            payload.get("imageBase64")
            or payload.get("image_base64")
            or payload.get("imageDataUrl")
            or payload.get("image_b64")
            or ""
        )
        cloth_type = str(payload.get("clothType") or payload.get("cloth_type") or "upper")
        motion_prompt = str(
            payload.get("motionPrompt")
            or payload.get("motion_prompt")
            or DEFAULT_I2V_MOTION_PROMPT
        )

        raw_dur = (
            payload.get("durationSeconds")
            if "durationSeconds" in payload
            else payload.get("duration_seconds")
        )
        try:
            duration_seconds = float(raw_dur) if raw_dur is not None else 3.0
        except (TypeError, ValueError) as exc:
            raise WorkerValidationError(
                "durationSeconds must be a valid number between 1.5 and 5.0.",
                code="INVALID_CLIP_DURATION",
                details={"field": "durationSeconds"},
            ) from exc

        raw_fps = payload.get("fps")
        try:
            fps = int(raw_fps) if raw_fps is not None else 12
        except (TypeError, ValueError) as exc:
            raise WorkerValidationError(
                "fps must be an integer between 6 and 24.",
                code="VALIDATION_ERROR",
                details={"field": "fps"},
            ) from exc

        output_format = str(
            payload.get("outputFormat")
            or payload.get("output_format")
            or "mp4"
        ).strip().lower()

        result = await i2v.animate_still(
            image_base64=str(image_b64),
            cloth_type=cloth_type,
            motion_prompt=motion_prompt,
            duration_seconds=duration_seconds,
            fps=fps,
            output_format=output_format,
        )

        encoded_b64 = base64.b64encode(result.media_bytes).decode("ascii")
        motion_data_url = f"data:{result.content_type};base64,{encoded_b64}"
        telemetry_headers = {
            "X-TryOn-Video-Engine": result.engine,
            "X-TryOn-Latency-Ms": str(result.latency_ms),
            "X-TryOn-Vram-Peak-Mb": str(result.vram_peak_mb),
            "X-TryOn-Video-Fps": str(result.fps),
            "X-TryOn-Frame-Count": str(result.frame_count),
            "X-TryOn-Duration-Seconds": f"{result.duration_seconds:.3f}",
        }
        return JSONResponse(
            status_code=status.HTTP_200_OK,
            headers=telemetry_headers,
            content={
                "ok": True,
                "motionDataUrl": motion_data_url,
                "contentType": result.content_type,
                "format": result.format,
                "width": result.width,
                "height": result.height,
                "frameCount": result.frame_count,
                "fps": result.fps,
                "durationSeconds": result.duration_seconds,
                "engine": result.engine,
                "latencyMs": result.latency_ms,
                "vramPeakMb": result.vram_peak_mb,
                "zeroPiiRamOnly": result.zero_pii_ram_only,
            },
        )

    return application


app = create_video_worker_app()


if __name__ == "__main__":  # pragma: no cover
    import uvicorn

    cfg = get_video_worker_settings()
    uvicorn.run(
        "app.main:app",
        host=cfg.host,
        port=cfg.port,
        reload=False,
    )
