from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import io
import json
import logging
import os
import re
import threading
import uuid
from contextlib import asynccontextmanager
from typing import Any, AsyncIterator

from fastapi import FastAPI, Request, Response, status
from fastapi.responses import JSONResponse
from PIL import Image

from .catvton_engine import (
    CatVtonLocal4GbEngine,
    LocalVtonWeightsNotInstalledError,
    LocalVtonWorkerError,
)
from .config import WorkerSettings, get_worker_settings
from .garment_scanner import GarmentScanner, normalize_scanner_slot
from .mask_generator import normalize_sleeve_style_hint, normalize_vision_hints
from .motion_reel_engine import MotionReelEngine

logger = logging.getLogger("atelier.ai_tryon_worker.http")

MAX_IMAGE_BYTES = 10 * 1024 * 1024
WORKER_SECRET_HEADER = "X-TryOn-Worker-Secret"
TRYON_JOB_ID_HEADER = "X-TryOn-Job-Id"


class WorkerValidationError(LocalVtonWorkerError):
    """Raised on malformed inputs or spoofed image Magic Bytes (HTTP 400)."""

    def __init__(
        self,
        message: str,
        *,
        code: str = "INVALID_IMAGE_MAGIC_BYTES",
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(
            code=code,
            message=message,
            status_code=status.HTTP_400_BAD_REQUEST,
            details=details,
        )


class WorkerUnauthorizedError(LocalVtonWorkerError):
    """Raised when `X-TryOn-Worker-Secret` header is missing or mismatched (HTTP 401)."""

    def __init__(self, message: str = "Unauthorized: invalid or missing X-TryOn-Worker-Secret.") -> None:
        super().__init__(
            code="INVALID_WORKER_SECRET",
            message=message,
            status_code=status.HTTP_401_UNAUTHORIZED,
        )


def verify_worker_secret(request: Request, settings: WorkerSettings) -> None:
    """Validate `X-TryOn-Worker-Secret` using constant-time `hmac.compare_digest`."""
    expected = (settings.local_vton_worker_secret or "").strip()
    provided = (request.headers.get(WORKER_SECRET_HEADER) or "").strip()
    if not expected or not provided or not hmac.compare_digest(provided, expected):
        raise WorkerUnauthorizedError()


def validate_image_magic_bytes(raw_bytes: bytes, *, label: str = "image") -> tuple[str, str]:
    """
    Strictly validate JPEG, PNG, or WebP Magic Bytes + 10 MB size cap + Pillow decode integrity.
    Rejects spoofed text/HTML/binary payloads with HTTP 400 `INVALID_IMAGE_MAGIC_BYTES`.
    """
    if not raw_bytes or len(raw_bytes) < 12:
        raise WorkerValidationError(
            f"{label} payload is empty or shorter than 12 bytes.",
            details={"field": label},
        )
    if len(raw_bytes) > MAX_IMAGE_BYTES:
        raise WorkerValidationError(
            f"{label} exceeds maximum 10 MB size limit ({len(raw_bytes)} bytes).",
            details={"field": label, "sizeBytes": len(raw_bytes), "maxBytes": MAX_IMAGE_BYTES},
        )

    if raw_bytes[:3] == b"\xff\xd8\xff":
        detected_mime, ext = "image/jpeg", "jpg"
    elif raw_bytes[:8] == b"\x89PNG\r\n\x1a\n":
        detected_mime, ext = "image/png", "png"
    elif raw_bytes[:4] == b"RIFF" and raw_bytes[8:12] == b"WEBP":
        detected_mime, ext = "image/webp", "webp"
    else:
        raise WorkerValidationError(
            f"{label} has invalid Magic Bytes: only authentic JPEG, PNG, and WebP are accepted.",
            details={"field": label, "headerHex": raw_bytes[:12].hex()},
        )

    try:
        with Image.open(io.BytesIO(raw_bytes)) as img:
            img.verify()
        with Image.open(io.BytesIO(raw_bytes)) as img:
            w, h = img.size
            if w <= 0 or h <= 0:
                raise WorkerValidationError(f"{label} has non-positive image dimensions.")
    except WorkerValidationError:
        raise
    except Exception as exc:
        raise WorkerValidationError(
            f"{label} failed Pillow image structure verification ({exc.__class__.__name__}).",
            details={"field": label},
        ) from exc

    return detected_mime, ext


def _decode_b64_image(
    raw_value: Any,
    *,
    label: str,
    max_b64_chars: int = 14_500_000,
) -> bytes:
    if not isinstance(raw_value, str) or not raw_value.strip():
        raise WorkerValidationError(
            f"Missing base64 image field for {label}.",
            details={"field": label},
        )
    cleaned = raw_value.strip()
    if cleaned.lower().startswith("data:"):
        if "," not in cleaned:
            raise WorkerValidationError(
                f"Malformed data URI for {label}.",
                details={"field": label},
            )
        cleaned = cleaned.split(",", 1)[1].strip()
    cleaned = re.sub(r"\s+", "", cleaned)
    if len(cleaned) > max_b64_chars:
        raise WorkerValidationError(
            f"{label} base64 payload exceeds size limit.",
            details={"field": label},
        )
    pad = (-len(cleaned)) % 4
    if pad:
        cleaned += "=" * pad
    try:
        return base64.b64decode(cleaned, validate=True)
    except Exception as exc:
        raise WorkerValidationError(
            f"Invalid base64 encoding for {label}.",
            details={"field": label},
        ) from exc


def _parse_optional_pose_landmarks(raw_value: Any) -> list[dict[str, Any]] | dict[str, Any] | None:
    """Safely parse optional `pose_landmarks` from JSON body (list/dict) or multipart JSON string."""
    if raw_value is None:
        return None
    if isinstance(raw_value, (list, dict)):
        return raw_value if len(raw_value) > 0 else None
    if isinstance(raw_value, str):
        cleaned = raw_value.strip()
        if not cleaned:
            return None
        try:
            parsed = json.loads(cleaned)
            if isinstance(parsed, (list, dict)) and len(parsed) > 0:
                return parsed
        except Exception as exc:
            logger.warning("Ignoring malformed pose_landmarks JSON payload (%s).", exc.__class__.__name__)
    return None


def _parse_optional_vision_hints(raw_value: Any) -> dict[str, Any] | None:
    """Safely parse optional `visionHints` from JSON dict or multipart JSON string."""
    if raw_value is None:
        return None
    cand: Any = raw_value
    if isinstance(raw_value, str):
        cleaned = raw_value.strip()
        if not cleaned:
            return None
        try:
            cand = json.loads(cleaned)
        except Exception as exc:
            logger.warning("Ignoring malformed visionHints JSON payload (%s).", exc.__class__.__name__)
            return None
    if not isinstance(cand, dict) or not cand:
        return None

    bare_skin, severe_backlit, sleeve_hint = normalize_vision_hints(cand)
    normalized: dict[str, Any] = {}
    if "bareSkinTorsoDetected" in cand or "bare_skin_torso_detected" in cand:
        normalized["bareSkinTorsoDetected"] = bare_skin
    if "severeBacklitDetected" in cand or "severe_backlit_detected" in cand:
        normalized["severeBacklitDetected"] = severe_backlit
    if sleeve_hint is not None:
        normalized["sleeveStyleHint"] = sleeve_hint
    elif "sleeveStyleHint" in cand or "sleeve_style_hint" in cand:
        raw_sh = cand.get("sleeveStyleHint", cand.get("sleeve_style_hint"))
        parsed_sh = normalize_sleeve_style_hint(raw_sh)
        if parsed_sh is not None:
            normalized["sleeveStyleHint"] = parsed_sh
    return normalized if normalized else None


@asynccontextmanager
async def _lifespan(app: FastAPI) -> AsyncIterator[None]:
    engine: CatVtonLocal4GbEngine = app.state.engine
    settings: WorkerSettings = app.state.settings
    engine.start_watchdog()
    if settings.local_vton_prewarm_on_startup and not os.environ.get("PYTEST_CURRENT_TEST"):
        prewarm_thread = threading.Thread(
            target=engine.prewarm_cpu_onnx_sessions,
            name="catvton-cpu-onnx-prewarm",
            daemon=True,
        )
        prewarm_thread.start()
        app.state.prewarm_thread = prewarm_thread
    try:
        yield
    finally:
        await engine.stop_watchdog()


def create_worker_app(
    settings: WorkerSettings | None = None,
    *,
    engine: CatVtonLocal4GbEngine | None = None,
    garment_scanner: GarmentScanner | None = None,
    motion_reel_engine: MotionReelEngine | None = None,
) -> FastAPI:
    resolved_settings = settings or get_worker_settings()
    resolved_engine = engine or CatVtonLocal4GbEngine(settings=resolved_settings)
    resolved_scanner = garment_scanner or GarmentScanner(
        mask_generator=resolved_engine.mask_generator,
    )
    resolved_motion_engine = motion_reel_engine or MotionReelEngine(
        mask_generator=resolved_engine.mask_generator,
        depth_onnx_path=resolved_settings.resolved_depth_onnx_path,
        default_fps=resolved_settings.local_vton_motion_reel_fps,
        default_duration_sec=resolved_settings.local_vton_motion_reel_duration_sec,
    )

    application = FastAPI(
        title="TryVibe Self-Hosted Offline 4GB VRAM VTON Worker",
        version=resolved_settings.service_version,
        description=(
            "100% offline local CatVTON + TryVibe LoRA + SegFormer ONNX inference worker "
            "engineered for NVIDIA RTX 3050 Ti 4 GB VRAM with 60s VRAM auto-unload."
        ),
        lifespan=_lifespan,
    )
    application.state.settings = resolved_settings
    application.state.engine = resolved_engine
    application.state.garment_scanner = resolved_scanner
    application.state.motion_reel_engine = resolved_motion_engine

    @application.exception_handler(LocalVtonWorkerError)
    async def handle_worker_error(
        _request: Request,
        exc: LocalVtonWorkerError,
    ) -> JSONResponse:
        detail_obj: dict[str, Any] = {
            "code": exc.code,
            "message": exc.message,
            **({"details": exc.details} if exc.details else {}),
        }
        body: dict[str, Any] = {
            "ok": False,
            "code": exc.code,
            "errorCode": exc.code,
            "message": exc.message,
            "detail": detail_obj,
            "error": dict(detail_obj),
        }
        if isinstance(exc, LocalVtonWeightsNotInstalledError):
            body["missingArtifacts"] = list(exc.missing_artifacts)
        return JSONResponse(status_code=exc.status_code, content=body)

    @application.get("/health", tags=["system"])
    async def health(request: Request) -> dict[str, Any]:
        eng: CatVtonLocal4GbEngine = request.app.state.engine
        snapshot = eng.inspect_readiness()
        payload = snapshot.to_health_dict()
        payload["motionReelReady"] = True
        return payload

    @application.post("/worker/unload", tags=["worker"])
    async def unload_vram(request: Request) -> dict[str, Any]:
        cfg: WorkerSettings = request.app.state.settings
        verify_worker_secret(request, cfg)
        eng: CatVtonLocal4GbEngine = request.app.state.engine
        motion_eng: MotionReelEngine | None = getattr(request.app.state, "motion_reel_engine", None)
        report = eng.unload(reason="manual_http_unload")
        if motion_eng is not None and motion_eng.unload():
            report["wasLoaded"] = True
        return {
            "ok": True,
            **report,
        }

    @application.get("/worker/progress/{job_id}", tags=["worker"])
    async def get_job_progress(job_id: str, request: Request) -> JSONResponse:
        cfg: WorkerSettings = request.app.state.settings
        if request.headers.get(WORKER_SECRET_HEADER) is not None:
            verify_worker_secret(request, cfg)
        eng: CatVtonLocal4GbEngine = request.app.state.engine
        progress = eng.get_job_progress(job_id)
        if progress is None:
            return JSONResponse(
                status_code=status.HTTP_404_NOT_FOUND,
                content={
                    "ok": False,
                    "code": "LOCAL_VTON_JOB_NOT_FOUND",
                    "detail": {
                        "code": "LOCAL_VTON_JOB_NOT_FOUND",
                        "message": f"Unknown try-on job_id: {job_id}",
                    },
                },
            )
        return JSONResponse(status_code=status.HTTP_200_OK, content=progress)

    @application.post("/worker/cancel/{job_id}", tags=["worker"])
    async def cancel_job_endpoint(job_id: str, request: Request) -> JSONResponse:
        cfg: WorkerSettings = request.app.state.settings
        verify_worker_secret(request, cfg)
        eng: CatVtonLocal4GbEngine = request.app.state.engine
        report = eng.cancel_job(job_id)
        return JSONResponse(status_code=status.HTTP_200_OK, content=report)

    @application.post("/v1/vton/stream/offer", tags=["stream"])
    async def webrtc_stream_offer(request: Request) -> JSONResponse:
        """
        Stage 4 WebRTC Live Video Try-On SDP offer handler enforcing TRYON_STREAM_MAX_SECONDS=40.
        On 4 GB VRAM laptops without a configured remote streaming GPU (`REMOTE_STREAM_VTON_URL`),
        returns honest HTTP 503 `REMOTE_STREAM_GPU_REQUIRED` (ZERO fake video fallback!).
        """
        cfg: WorkerSettings = request.app.state.settings
        verify_worker_secret(request, cfg)
        eng: CatVtonLocal4GbEngine = request.app.state.engine

        try:
            payload = await request.json()
        except Exception as exc:
            raise WorkerValidationError(
                "WebRTC stream offer payload must be valid JSON.",
                code="INVALID_STREAM_OFFER",
            ) from exc

        if not isinstance(payload, dict):
            raise WorkerValidationError(
                "WebRTC stream offer payload must be a JSON object.",
                code="INVALID_STREAM_OFFER",
            )

        sdp = str(payload.get("sdp") or "").strip()
        if not sdp:
            raise WorkerValidationError(
                "Missing required WebRTC SDP offer string ('sdp').",
                code="INVALID_STREAM_OFFER",
                details={"field": "sdp"},
            )

        hard_max_seconds = int(cfg.tryon_stream_max_seconds)
        raw_req_max = payload.get("maxDurationSeconds", payload.get("maxSeconds"))
        effective_max = hard_max_seconds
        if raw_req_max is not None:
            try:
                req_val = int(raw_req_max)
                if req_val > 0:
                    effective_max = min(req_val, hard_max_seconds)
            except (TypeError, ValueError):
                pass

        snapshot = eng.inspect_readiness()
        remote_configured = bool((cfg.remote_stream_vton_url or "").strip())
        # Live 20-25 FPS WebRTC streaming requires >= 16 GB VRAM remote GPU (not 4 GB laptop GPU)
        if not remote_configured or snapshot.vram_total_mb < 12288:
            return JSONResponse(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                content={
                    "ok": False,
                    "code": "REMOTE_STREAM_GPU_REQUIRED",
                    "errorCode": "REMOTE_STREAM_GPU_REQUIRED",
                    "message": (
                        "Gương Video Sống WebRTC (20–25 FPS) yêu cầu máy chủ GPU rời 16–24 GB VRAM "
                        "(cấu hình REMOTE_STREAM_VTON_URL). GPU 4 GB cục bộ hiện phục vụ chế độ "
                        "HD Offline CatVTON 100% nội bộ."
                    ),
                    "fallbackMode": "SELF_HOSTED_OFFLINE_HD",
                    "streamMaxSeconds": effective_max,
                    "gpuName": snapshot.gpu_name,
                    "vramTotalMb": snapshot.vram_total_mb,
                    "vramFreeMb": snapshot.vram_free_mb,
                },
            )

        return JSONResponse(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            content={
                "ok": False,
                "code": "REMOTE_STREAM_GPU_REQUIRED",
                "errorCode": "REMOTE_STREAM_GPU_REQUIRED",
                "message": "Remote WebRTC streaming peer is configured on external host; route offer via orchestrator.",
                "fallbackMode": "SELF_HOSTED_OFFLINE_HD",
                "streamMaxSeconds": effective_max,
            },
        )

    @application.post("/worker/synthesize-hd", tags=["worker"])
    @application.post("/v1/vton/synthesize", tags=["worker"])
    @application.post("/v1/local-vton/synthesize", tags=["worker"])
    async def synthesize_hd(request: Request) -> Response:
        cfg: WorkerSettings = request.app.state.settings
        verify_worker_secret(request, cfg)
        eng: CatVtonLocal4GbEngine = request.app.state.engine

        content_type = (request.headers.get("content-type") or "").lower()
        cloth_type = "upper"
        response_format = "webp"
        steps: int | None = None
        guidance_scale: float | None = None
        seed: int | None = None
        pose_landmarks: list[dict[str, Any]] | dict[str, Any] | None = None
        preserve_inner_top = False
        vision_hints: dict[str, Any] | None = None
        requested_job_id = (request.headers.get(TRYON_JOB_ID_HEADER) or "").strip()

        if "multipart/form-data" in content_type:
            form = await request.form()
            person_field = form.get("person_image") or form.get("human_image")
            garment_field = form.get("garment_image") or form.get("cloth_image")
            if person_field is None or not hasattr(person_field, "read"):
                raise WorkerValidationError("Missing multipart file field 'person_image'.")
            if garment_field is None or not hasattr(garment_field, "read"):
                raise WorkerValidationError("Missing multipart file field 'garment_image'.")
            person_bytes = await person_field.read()
            garment_bytes = await garment_field.read()
            if not requested_job_id:
                raw_form_job_id = form.get("job_id") or form.get("jobId")
                if raw_form_job_id is not None:
                    requested_job_id = str(raw_form_job_id).strip()
            cloth_type = str(form.get("cloth_type") or form.get("category") or "upper")
            response_format = str(form.get("response_format") or "webp").strip().lower()
            raw_steps = form.get("steps")
            raw_cfg = form.get("guidance_scale")
            raw_seed = form.get("seed")
            raw_pose = form.get("pose_landmarks") or form.get("poseLandmarks")
            raw_preserve = form.get("preserve_inner_top") or form.get("preserveInnerTop")
            raw_vhints = form.get("visionHints") or form.get("vision_hints")
            if raw_steps:
                steps = int(str(raw_steps))
            if raw_cfg:
                guidance_scale = float(str(raw_cfg))
            if raw_seed:
                seed = int(str(raw_seed))
            if raw_pose is not None:
                pose_landmarks = _parse_optional_pose_landmarks(
                    raw_pose if isinstance(raw_pose, str) else str(raw_pose)
                )
            if raw_preserve is not None:
                preserve_inner_top = str(raw_preserve).strip().lower() in ("1", "true", "yes", "on")
            if raw_vhints is not None:
                vision_hints = _parse_optional_vision_hints(
                    raw_vhints if isinstance(raw_vhints, str) else str(raw_vhints)
                )
        else:
            try:
                payload = await request.json()
            except Exception as exc:
                raise WorkerValidationError(
                    "Request body must be valid JSON or multipart/form-data.",
                    code="INVALID_REQUEST_BODY",
                ) from exc
            if not isinstance(payload, dict):
                raise WorkerValidationError(
                    "JSON payload must be an object.",
                    code="INVALID_REQUEST_BODY",
                )

            person_b64 = (
                payload.get("human_image_b64")
                or payload.get("person_image_b64")
                or payload.get("person_image_base64")
            )
            garment_b64 = (
                payload.get("garment_image_b64")
                or payload.get("cloth_image_b64")
                or payload.get("garment_image_base64")
            )
            person_bytes = _decode_b64_image(person_b64, label="person_image")
            garment_bytes = _decode_b64_image(garment_b64, label="garment_image")
            if not requested_job_id:
                raw_json_job_id = payload.get("job_id") or payload.get("jobId")
                if raw_json_job_id is not None:
                    requested_job_id = str(raw_json_job_id).strip()
            cloth_type = str(payload.get("cloth_type") or payload.get("category") or "upper")
            response_format = str(payload.get("response_format") or "webp").strip().lower()
            if payload.get("steps") is not None:
                steps = int(payload["steps"])
            if payload.get("guidance_scale") is not None:
                guidance_scale = float(payload["guidance_scale"])
            if payload.get("seed") is not None:
                seed = int(payload["seed"])
            raw_pose = (
                payload.get("pose_landmarks")
                if payload.get("pose_landmarks") is not None
                else payload.get("poseLandmarks")
            )
            pose_landmarks = _parse_optional_pose_landmarks(raw_pose)
            raw_preserve_j = payload.get("preserve_inner_top", payload.get("preserveInnerTop", False))
            preserve_inner_top = (
                bool(raw_preserve_j)
                if isinstance(raw_preserve_j, bool)
                else str(raw_preserve_j).strip().lower() in ("1", "true", "yes", "on")
            )
            raw_vhints_j = (
                payload.get("visionHints")
                if payload.get("visionHints") is not None
                else payload.get("vision_hints")
            )
            vision_hints = _parse_optional_vision_hints(raw_vhints_j)

        resolved_job_id = requested_job_id or str(uuid.uuid4())

        # Validate Magic Bytes strictly on BOTH person and garment images
        validate_image_magic_bytes(person_bytes, label="person_image")
        validate_image_magic_bytes(garment_bytes, label="garment_image")

        # Run 100% offline 4GB VRAM CatVTON engine (raises 503 if weights missing — ZERO fake overlay!)
        extra_synth_kwargs: dict[str, Any] = {}
        if preserve_inner_top:
            extra_synth_kwargs["preserve_inner_top"] = True
        if vision_hints is not None:
            extra_synth_kwargs["vision_hints"] = vision_hints
        result = await eng.synthesize(
            person_bytes=person_bytes,
            garment_bytes=garment_bytes,
            cloth_type=cloth_type,
            steps=steps,
            guidance_scale=guidance_scale,
            seed=seed,
            pose_landmarks=pose_landmarks,
            job_id=resolved_job_id,
            **extra_synth_kwargs,
        )

        telemetry_headers = {
            "X-TryOn-Engine": result.engine,
            "X-TryOn-Latency-Ms": str(result.latency_ms),
            "X-TryOn-Vram-Peak-Mb": str(result.vram_peak_mb),
            "X-TryOn-Vram-Reserved-Peak-Mb": str(result.vram_reserved_peak_mb),
            "X-TryOn-Job-Id": resolved_job_id,
            "X-TryOn-Lora-Loaded": "true" if result.lora_loaded else "false",
            "X-TryOn-Mask-Backend": result.mask_backend,
            "X-TryOn-Pose-Too-Close": "true" if result.pose_too_close else "false",
        }

        accept_header = (request.headers.get("accept") or "").lower()
        wants_json = response_format == "json" or (
            response_format != "webp" and "application/json" in accept_header and "image/webp" not in accept_header
        )
        if wants_json:
            digest = hashlib.sha256(result.webp_bytes[:4096]).hexdigest()[:12]
            return JSONResponse(
                status_code=status.HTTP_200_OK,
                headers=telemetry_headers,
                content={
                    "ok": True,
                    "engine": result.engine,
                    "job_id": requested_job_id or f"local_catvton_{digest}",
                    "image_base64": base64.b64encode(result.webp_bytes).decode("ascii"),
                    "content_type": "image/webp",
                    "width": result.width,
                    "height": result.height,
                    "latency_ms": result.latency_ms,
                    "vram_peak_mb": result.vram_peak_mb,
                    "vram_reserved_peak_mb": result.vram_reserved_peak_mb,
                    "lora_loaded": result.lora_loaded,
                    "mask_backend": result.mask_backend,
                    "cloth_type": result.cloth_type,
                    "pose_too_close": result.pose_too_close,
                    "pose_warning": result.pose_warning,
                },
            )

        return Response(
            content=result.webp_bytes,
            status_code=status.HTTP_200_OK,
            media_type="image/webp",
            headers=telemetry_headers,
        )

    @application.post("/worker/scan-garment", tags=["worker"])
    @application.post("/v1/local-vton/scan-garment", tags=["worker"])
    async def scan_garment_endpoint(request: Request) -> JSONResponse:
        cfg: WorkerSettings = request.app.state.settings
        verify_worker_secret(request, cfg)
        scanner: GarmentScanner = request.app.state.garment_scanner

        try:
            payload = await request.json()
        except Exception as exc:
            raise WorkerValidationError(
                "Request body must be valid JSON.",
                code="INVALID_REQUEST_BODY",
            ) from exc
        if not isinstance(payload, dict):
            raise WorkerValidationError(
                "JSON payload must be an object.",
                code="INVALID_REQUEST_BODY",
            )

        raw_b64 = (
            payload.get("image_b64")
            or payload.get("imageBase64")
            or payload.get("imageDataUrl")
            or payload.get("image_base64")
        )
        raw_bytes = _decode_b64_image(
            raw_b64,
            label="image_b64",
            max_b64_chars=17_200_000,
        )
        hint_slot = payload.get("hint_slot")
        if hint_slot is None and "hintSlot" in payload:
            hint_slot = payload.get("hintSlot")

        scan_res = await asyncio.to_thread(
            scanner.scan_garment,
            raw_bytes,
            hint_slot=hint_slot,
        )
        return JSONResponse(
            status_code=status.HTTP_200_OK,
            headers={"X-TryOn-Latency-Ms": str(scan_res.latency_ms)},
            content=scan_res.to_dict(),
        )

    @application.post("/v1/local-vton/scan-garment-set", tags=["worker"])
    @application.post("/worker/scan-garment-set", tags=["worker"])
    async def scan_garment_set_endpoint(request: Request) -> JSONResponse:
        cfg: WorkerSettings = request.app.state.settings
        verify_worker_secret(request, cfg)
        scanner: GarmentScanner = request.app.state.garment_scanner

        try:
            payload = await request.json()
        except Exception as exc:
            raise WorkerValidationError(
                "Request body must be valid JSON.",
                code="INVALID_REQUEST_BODY",
            ) from exc
        if not isinstance(payload, dict):
            raise WorkerValidationError(
                "JSON payload must be an object.",
                code="INVALID_REQUEST_BODY",
            )

        raw_b64 = (
            payload.get("image_b64")
            or payload.get("imageBase64")
            or payload.get("imageDataUrl")
            or payload.get("image_base64")
            or payload.get("garment_image_b64")
            or payload.get("image")
        )
        raw_bytes = _decode_b64_image(
            raw_b64,
            label="image_b64",
            max_b64_chars=17_200_000,
        )
        validate_image_magic_bytes(raw_bytes, label="image_b64")

        raw_target_slots = (
            payload.get("target_slots")
            if "target_slots" in payload
            else payload.get("targetSlots")
        )
        parsed_slots: list[Any] | None = None
        if raw_target_slots is not None:
            if not isinstance(raw_target_slots, list):
                raise WorkerValidationError(
                    "target_slots must be an array of slot names.",
                    code="INVALID_GARMENT_SLOT",
                    details={"field": "target_slots"},
                )
            parsed_slots = [
                normalize_scanner_slot(item, allow_none=False)
                for item in raw_target_slots
            ]

        scan_set_res = await asyncio.to_thread(
            scanner.scan_garment_set,
            raw_bytes,
            target_slots=parsed_slots,
        )
        return JSONResponse(
            status_code=status.HTTP_200_OK,
            headers={"X-TryOn-Latency-Ms": str(scan_set_res.get("latencyMs", 1))},
            content=scan_set_res,
        )

    @application.post("/worker/extract-fitted-layer", tags=["worker"])
    @application.post("/v1/local-vton/extract-fitted-layer", tags=["worker"])
    async def extract_fitted_layer_endpoint(request: Request) -> JSONResponse:
        cfg: WorkerSettings = request.app.state.settings
        verify_worker_secret(request, cfg)
        scanner: GarmentScanner = request.app.state.garment_scanner

        try:
            payload = await request.json()
        except Exception as exc:
            raise WorkerValidationError(
                "Request body must be valid JSON.",
                code="INVALID_REQUEST_BODY",
            ) from exc
        if not isinstance(payload, dict):
            raise WorkerValidationError(
                "JSON payload must be an object.",
                code="INVALID_REQUEST_BODY",
            )

        raw_b64 = (
            payload.get("image_b64")
            or payload.get("imageBase64")
            or payload.get("imageDataUrl")
            or payload.get("image_base64")
        )
        raw_bytes = _decode_b64_image(
            raw_b64,
            label="image_b64",
            max_b64_chars=17_200_000,
        )
        slot_val = payload.get("slot")

        extracted = await asyncio.to_thread(
            scanner.extract_fitted_layer,
            raw_bytes,
            slot=slot_val,  # type: ignore[arg-type]
        )
        return JSONResponse(
            status_code=status.HTTP_200_OK,
            headers={"X-TryOn-Latency-Ms": str(extracted.latency_ms)},
            content=extracted.to_dict(),
        )

    @application.post("/v1/tryon/animate-still", tags=["motion"])
    @application.post("/worker/animate-still", tags=["motion"])
    async def animate_still_endpoint(request: Request) -> JSONResponse:
        """
        100% Offline `0₫` Zero-PII RAM-only 2.5D Lookbook Motion Reel endpoint.
        Synthesizes a seamless-loop Animated WebP from a still try-on image strictly in RAM.
        """
        cfg: WorkerSettings = request.app.state.settings
        verify_worker_secret(request, cfg)
        motion_eng: MotionReelEngine = request.app.state.motion_reel_engine

        try:
            payload = await request.json()
        except Exception as exc:
            raise WorkerValidationError(
                "Request body must be valid JSON.",
                code="INVALID_REQUEST_BODY",
            ) from exc
        if not isinstance(payload, dict):
            raise WorkerValidationError(
                "JSON payload must be an object.",
                code="INVALID_REQUEST_BODY",
            )

        raw_b64 = (
            payload.get("imageBase64")
            or payload.get("image_base64")
            or payload.get("image_b64")
            or payload.get("imageDataUrl")
        )
        raw_bytes = _decode_b64_image(raw_b64, label="imageBase64")
        validate_image_magic_bytes(raw_bytes, label="imageBase64")

        cloth_type = str(payload.get("clothType") or payload.get("cloth_type") or "upper")
        preset = payload.get("preset", "editorial_sway")
        duration_seconds = (
            payload.get("durationSeconds")
            if payload.get("durationSeconds") is not None
            else payload.get("duration_seconds")
        )
        fps = payload.get("fps")
        output_format = str(payload.get("outputFormat") or payload.get("output_format") or "webp")

        motion_out = await asyncio.to_thread(
            motion_eng.generate_motion_reel,
            raw_bytes,
            cloth_type=cloth_type,
            preset=preset,
            duration_seconds=duration_seconds,
            fps=fps,
            output_format=output_format,
        )
        return JSONResponse(
            status_code=status.HTTP_200_OK,
            headers={
                "X-TryOn-Latency-Ms": str(motion_out.latency_ms),
                "X-TryOn-Depth-Backend": motion_out.depth_backend,
                "X-TryOn-Motion-Preset": motion_out.preset,
            },
            content=motion_out.to_response_dict(),
        )

    return application


app = create_worker_app()


if __name__ == "__main__":  # pragma: no cover
    import uvicorn

    cfg = get_worker_settings()
    uvicorn.run(
        "app.main:app",
        host=cfg.local_vton_worker_host,
        port=cfg.local_vton_worker_port,
        reload=False,
    )
