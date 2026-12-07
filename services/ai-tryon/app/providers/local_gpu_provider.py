from __future__ import annotations

import asyncio
import base64
import dataclasses
import hashlib
import io
import json
import time
from datetime import datetime, timedelta, timezone
from typing import Any
from urllib.parse import urlparse

import httpx

from app.preprocessing.normalizer import normalize_user_portrait_3x4
from app.providers.base import (
    GENERATIVE_VTON_BADGE,
    BaseVtonProvider,
    LocalVtonWorkerOfflineError,
    ProviderCapabilities,
    TryOnGenerationRequest,
    TryOnGenerationResult,
    VTONProviderType,
    VTONRequest,
    VTONResult,
)
from app.providers.photometric_inpaint_provider import (
    CANVAS_H,
    CANVAS_W,
    composite_garment_studio_white,
    normalize_output_768x1024,
    resolve_bytes_or_url,
)
from app.security.vton_security_shield import (
    MagicBytesAndPillowSanitizer,
    OutboundUrlAndSsrfGuard,
    VerifiedEndpointAllowlist,
)

SELF_HOSTED_PROVIDER_ID = "SELF_HOSTED_CATVTON_LOCAL"
DEFAULT_WORKER_SYNTHESIZE_PATH = "/worker/synthesize-hd"
DEFAULT_WORKER_ANIMATE_STILL_PATH = "/v1/tryon/animate-still"
WORKER_SECRET_HEADER = "X-TryOn-Worker-Secret"


def _serialize_pose_landmarks(raw: Any) -> list[Any] | dict[str, Any] | None:
    """Cleanly convert list/dict/Pydantic-model/dataclass/JSON pose landmarks into JSON-safe data."""
    if raw is None:
        return None
    if isinstance(raw, str):
        stripped = raw.strip()
        if not stripped:
            return None
        try:
            parsed = json.loads(stripped)
        except Exception:
            return None
        return _serialize_pose_landmarks(parsed)
    if hasattr(raw, "model_dump") and callable(raw.model_dump):
        dumped = raw.model_dump(by_alias=True, exclude_none=True)
        return dumped if dumped else None
    if hasattr(raw, "dict") and callable(raw.dict):
        dumped = raw.dict(by_alias=True, exclude_none=True)
        return dumped if dumped else None
    if dataclasses.is_dataclass(raw) and not isinstance(raw, type):
        dumped = dataclasses.asdict(raw)
        return dumped if dumped else None
    if isinstance(raw, (list, tuple)):
        out_list: list[Any] = []
        for item in raw:
            if item is None:
                continue
            if hasattr(item, "model_dump") and callable(item.model_dump):
                out_list.append(item.model_dump(by_alias=True, exclude_none=True))
            elif hasattr(item, "dict") and callable(item.dict):
                out_list.append(item.dict(by_alias=True, exclude_none=True))
            elif dataclasses.is_dataclass(item) and not isinstance(item, type):
                out_list.append(dataclasses.asdict(item))
            elif isinstance(item, dict):
                out_list.append(dict(item))
            else:
                out_list.append(item)
        return out_list if out_list else None
    if isinstance(raw, dict):
        out_dict: dict[str, Any] = {}
        for k, v in raw.items():
            if v is None:
                continue
            if hasattr(v, "model_dump") and callable(v.model_dump):
                out_dict[str(k)] = v.model_dump(by_alias=True, exclude_none=True)
            elif hasattr(v, "dict") and callable(v.dict):
                out_dict[str(k)] = v.dict(by_alias=True, exclude_none=True)
            elif dataclasses.is_dataclass(v) and not isinstance(v, type):
                out_dict[str(k)] = dataclasses.asdict(v)
            else:
                out_dict[str(k)] = v
        return out_dict if out_dict else None
    return None


_VALID_SLEEVE_HINTS: frozenset[str] = frozenset({"sleeveless", "short_sleeve", "long_sleeve"})


def _serialize_vision_hints(raw: Any) -> dict[str, Any] | None:
    """Normalize optional `visionHints` into canonical JSON-safe `{bareSkinTorsoDetected?, severeBacklitDetected?, sleeveStyleHint?}`."""
    if raw is None:
        return None
    source: dict[str, Any] | None = None
    if hasattr(raw, "model_dump") and callable(raw.model_dump):
        dumped = raw.model_dump(by_alias=True, exclude_none=True)
        if isinstance(dumped, dict):
            source = dumped
    elif hasattr(raw, "dict") and callable(raw.dict):
        dumped = raw.dict(by_alias=True, exclude_none=True)
        if isinstance(dumped, dict):
            source = dumped
    elif isinstance(raw, dict):
        source = raw
    if not source:
        return None

    out: dict[str, Any] = {}
    bare_val = source.get(
        "bareSkinTorsoDetected",
        source.get("bare_skin_torso_detected"),
    )
    if isinstance(bare_val, bool):
        out["bareSkinTorsoDetected"] = bare_val

    backlit_val = source.get(
        "severeBacklitDetected",
        source.get("severe_backlit_detected"),
    )
    if isinstance(backlit_val, bool):
        out["severeBacklitDetected"] = backlit_val

    sleeve_val = source.get(
        "sleeveStyleHint",
        source.get("sleeve_style_hint"),
    )
    if isinstance(sleeve_val, str):
        cleaned_sl = sleeve_val.strip().lower()
        if cleaned_sl in _VALID_SLEEVE_HINTS:
            out["sleeveStyleHint"] = cleaned_sl

    return out if out else None


class LocalGpuVtonProvider(BaseVtonProvider):
    """
    100% Self-Hosted Local/LAN GPU VTON Provider ($0, 100% private offline RTX 3050 Ti 4GB worker).
    Calls `POST {LOCAL_VTON_ENDPOINT}/worker/synthesize-hd` with `X-TryOn-Worker-Secret`,
    enforces Shield 1 (`VerifiedEndpointAllowlist`) on the endpoint, verifies returned bytes via
    Shield 3 (`MagicBytesAndPillowSanitizer`), and reports provider `"SELF_HOSTED_CATVTON_LOCAL"`.
    NEVER falls back to fake 2D/3D overlays when the worker is offline or missing weights.
    """

    name: str = "local_gpu"
    provider_type: VTONProviderType = "LOCAL_GPU_VTON"
    capabilities: ProviderCapabilities = ProviderCapabilities(
        name="local_gpu",
        display_name="TryVibe Self-Hosted Offline CatVTON 4GB GPU Worker ($0 · 100% Private)",
        mode="local-gpu",
        supported_categories=("TOP", "BOTTOM", "ONE_PIECE", "OUTERWEAR"),
        supported_aspect_ratios=("3:4", "2:3"),
        supports_alpha_cutout=True,
        status="active",
    )

    def __init__(
        self,
        *,
        endpoint_url: str,
        worker_secret: str = "",
        timeout_seconds: float = 90.0,
        private_bucket: str = "atelier-private-tryon",
        purge_ttl_minutes: int = 15,
        allowed_local_endpoint: str | None = None,
    ) -> None:
        self.endpoint_url = (endpoint_url or "").strip().rstrip("/")
        self.worker_secret = (worker_secret or "").strip()
        self.timeout_seconds = max(5.0, float(timeout_seconds))
        self.private_bucket = private_bucket
        self.purge_ttl_minutes = purge_ttl_minutes
        self.allowed_local_endpoint = (
            allowed_local_endpoint.strip().rstrip("/")
            if allowed_local_endpoint is not None
            else self.endpoint_url
        )

    @property
    def resolved_synthesize_url(self) -> str:
        """
        Append `/worker/synthesize-hd` when `LOCAL_VTON_ENDPOINT` is a base origin
        (e.g. `http://127.0.0.1:4019`), while preserving explicit custom paths.
        """
        if not self.endpoint_url:
            return ""
        parsed = urlparse(self.endpoint_url)
        if not parsed.path or parsed.path == "/":
            return f"{self.endpoint_url}{DEFAULT_WORKER_SYNTHESIZE_PATH}"
        return self.endpoint_url

    @property
    def resolved_animate_still_url(self) -> str:
        """Resolve `{origin}/v1/tryon/animate-still` from configured `LOCAL_VTON_ENDPOINT`."""
        if not self.endpoint_url:
            return ""
        parsed = urlparse(self.endpoint_url)
        if parsed.scheme and parsed.netloc:
            return f"{parsed.scheme}://{parsed.netloc}{DEFAULT_WORKER_ANIMATE_STILL_PATH}"
        return f"{self.endpoint_url}{DEFAULT_WORKER_ANIMATE_STILL_PATH}"

    @staticmethod
    def _normalize_person_png(person_bytes: bytes) -> bytes:
        canvas = normalize_user_portrait_3x4(person_bytes, target_size=(CANVAS_W, CANVAS_H))
        out = io.BytesIO()
        canvas.convert("RGB").save(out, format="PNG")
        return out.getvalue()

    @staticmethod
    def _sanitize_and_fit_output(raw_img_bytes: bytes) -> bytes:
        """
        Shield 3 enforcement on worker response:
        Verify Magic Bytes, strip 100% metadata via Pillow pixel copy, and ensure exact 768x1024 WebP.
        """
        clean_webp = MagicBytesAndPillowSanitizer.sanitize_and_reencode_image(
            raw_img_bytes,
            max_dim=(1024, 1365),
        )
        return normalize_output_768x1024(clean_webp, fmt="WEBP")

    async def synthesize(self, request: TryOnGenerationRequest) -> TryOnGenerationResult:
        if not self.endpoint_url:
            raise LocalVtonWorkerOfflineError(
                "LOCAL_VTON_ENDPOINT chưa được cấu hình cho chế độ AI Try-On Self-Hosted.",
                code="LOCAL_VTON_WORKER_OFFLINE",
            )

        target_url = self.resolved_synthesize_url
        # Shield 1: Verify target endpoint matches owner-configured LOCAL_VTON_ENDPOINT (or allowlist)
        VerifiedEndpointAllowlist.validate_provider_endpoint(
            target_url,
            local_vton_endpoint=self.allowed_local_endpoint,
        )

        started = time.perf_counter()
        budget = min(self.timeout_seconds, float(request.timeout_seconds or self.timeout_seconds))

        person_bytes = await resolve_bytes_or_url(request.person_bytes, request.human_image_url)
        garment_bytes = await resolve_bytes_or_url(request.garment_bytes, request.garment_image_url)
        cloth_type = request.normalized_cloth_type

        person_png = await asyncio.to_thread(self._normalize_person_png, person_bytes)
        garment_png, clean_collar = await asyncio.to_thread(
            composite_garment_studio_white,
            garment_bytes,
            cloth_type=cloth_type,
            color_hex=request.color_hex,
            output_format="PNG",
            garment_name=request.garment_name,
            garment_prompt=request.english_prompt,
            garment_category=request.garment_category,
        )

        combined_desc = f"{request.garment_name or ''} {request.english_prompt or ''}".lower()
        is_open_front_outerwear = cloth_type == "outerwear" and any(
            kw in combined_desc
            for kw in ("open front", "open-front", "khoác mở", "không cài", "layer")
        )
        preserve_inner_top = bool(
            cloth_type == "outerwear"
            and (request.preserve_inner_top or request.step_order >= 2 or is_open_front_outerwear)
        )

        payload: dict[str, Any] = {
            "human_image_b64": base64.b64encode(person_png).decode("ascii"),
            "garment_image_b64": base64.b64encode(garment_png).decode("ascii"),
            "cloth_type": cloth_type,
            "category": cloth_type,
            "description": request.english_prompt,
            "lighting_preset": request.normalized_lighting_preset,
            "width": CANVAS_W,
            "height": CANVAS_H,
        }
        if preserve_inner_top:
            payload["preserve_inner_top"] = True
        serialized_pose = _serialize_pose_landmarks(request.pose_landmarks)
        if serialized_pose is not None:
            payload["pose_landmarks"] = serialized_pose
        if request.garment_category and str(request.garment_category).strip():
            payload["garment_category"] = str(request.garment_category).strip()
        if request.requires_full_body_framing:
            payload["requires_full_body_framing"] = True
        serialized_hints = _serialize_vision_hints(request.vision_hints)
        if serialized_hints is not None:
            payload["visionHints"] = serialized_hints
        headers: dict[str, str] = {
            "Accept": "image/webp, application/json",
        }
        if self.worker_secret:
            headers[WORKER_SECRET_HEADER] = self.worker_secret

        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(budget, connect=5.0)) as client:
                resp = await client.post(target_url, json=payload, headers=headers)
                if resp.status_code >= 400:
                    err_code = "LOCAL_VTON_WORKER_OFFLINE"
                    err_details: dict[str, Any] = {"statusCode": resp.status_code}
                    try:
                        err_json = resp.json()
                        if isinstance(err_json, dict):
                            upstream_code = str(
                                err_json.get("code")
                                or err_json.get("errorCode")
                                or (err_json.get("error") or {}).get("code")
                                or ""
                            ).strip()
                            if upstream_code:
                                err_code = upstream_code
                            if "missingArtifacts" in err_json:
                                err_details["missingArtifacts"] = err_json["missingArtifacts"]
                    except Exception:
                        pass
                    raise LocalVtonWorkerOfflineError(
                        f"Local self-hosted VTON worker HTTP {resp.status_code}: {resp.text[:240]}",
                        code=err_code,
                        status_code=503 if resp.status_code >= 500 else resp.status_code,
                        details=err_details,
                    )

                ct_header = (resp.headers.get("content-type") or "").lower()
                raw_img_bytes: bytes | None = None
                external_job_id = ""
                reported_engine = (resp.headers.get("x-tryon-engine") or "").strip()

                if ct_header.startswith("image/"):
                    raw_img_bytes = resp.content
                else:
                    data = resp.json()
                    external_job_id = str(data.get("job_id") or data.get("request_id") or "")
                    if not reported_engine and isinstance(data.get("engine"), str):
                        reported_engine = data["engine"].strip()
                    b64_val = (
                        data.get("image_base64")
                        or data.get("result_base64")
                        or data.get("image_b64")
                    )
                    if isinstance(b64_val, str) and b64_val.strip():
                        cleaned = b64_val.strip()
                        if "," in cleaned and cleaned.startswith("data:"):
                            cleaned = cleaned.split(",", 1)[1]
                        raw_img_bytes = base64.b64decode(cleaned)
                    else:
                        img_url = (
                            (data.get("image") or {}).get("url")
                            if isinstance(data.get("image"), dict)
                            else data.get("image_url") or data.get("result_url")
                        )
                        if isinstance(img_url, str) and img_url.strip():
                            safe_url = OutboundUrlAndSsrfGuard.validate_url(
                                img_url.strip(),
                                allow_configured_minio=True,
                            )
                            img_resp = await client.get(safe_url)
                            img_resp.raise_for_status()
                            raw_img_bytes = img_resp.content

                if not raw_img_bytes or len(raw_img_bytes) < 64:
                    raise LocalVtonWorkerOfflineError(
                        "Local self-hosted GPU VTON worker returned an empty image payload.",
                        code="LOCAL_VTON_WORKER_OFFLINE",
                    )
        except LocalVtonWorkerOfflineError:
            raise
        except (
            httpx.ConnectError,
            httpx.ConnectTimeout,
            httpx.ReadTimeout,
            httpx.WriteTimeout,
            httpx.NetworkError,
            httpx.RemoteProtocolError,
        ) as exc:
            raise LocalVtonWorkerOfflineError(
                f"Không thể kết nối tới Local Self-Hosted GPU Worker ({target_url}): "
                f"{exc.__class__.__name__}",
                code="LOCAL_VTON_WORKER_OFFLINE",
                details={"endpoint": target_url},
            ) from exc

        # Shield 3: Strictly verify Magic Bytes & re-encode clean EXIF-free 768x1024 WebP
        normalized_bytes = await asyncio.to_thread(self._sanitize_and_fit_output, raw_img_bytes)
        latency_ms = max(1, int((time.perf_counter() - started) * 1000))
        digest = hashlib.sha256(normalized_bytes[:4096]).hexdigest()[:12]
        provider_label = reported_engine or SELF_HOSTED_PROVIDER_ID

        return TryOnGenerationResult(
            result_bytes=normalized_bytes,
            content_type="image/webp",
            provider_used=provider_label,
            provider_type="LOCAL_GPU_VTON",
            provider_badge=GENERATIVE_VTON_BADGE,
            latency_ms=latency_ms,
            clean_collar_applied=clean_collar,
            external_job_id=external_job_id or f"localgpu_{digest}",
            estimated_cost_usd=0.0,
            width=CANVAS_W,
            height=CANVAS_H,
            notes=f"Generated via 100% self-hosted offline GPU VTON ({target_url}).",
        )

    async def animate_still(
        self,
        *,
        image_base64: str,
        cloth_type: str = "upper",
        motion_preset: str = "editorial_sway",
        duration_seconds: float = 3.0,
        fps: int = 16,
        timeout_seconds: float = 60.0,
    ) -> dict[str, Any]:
        """
        Stage 2A 100% Offline 0-VND 2.5D Lookbook Motion Reel proxy (`:4009` -> `:4019`).
        Posts directly in RAM to `{endpoint}/v1/tryon/animate-still` with `X-TryOn-Worker-Secret`
        and a 60s timeout. ZERO disk writes, ZERO MinIO persistence.
        """
        if not self.endpoint_url:
            raise LocalVtonWorkerOfflineError(
                "LOCAL_VTON_ENDPOINT chưa được cấu hình cho chế độ Tạo Ảnh Động 2.5D Offline.",
                code="LOCAL_VTON_WORKER_OFFLINE",
                status_code=503,
            )

        target_url = self.resolved_animate_still_url
        VerifiedEndpointAllowlist.validate_provider_endpoint(
            target_url,
            local_vton_endpoint=self.allowed_local_endpoint,
        )

        started = time.perf_counter()
        budget = max(5.0, float(timeout_seconds))
        payload: dict[str, Any] = {
            "imageBase64": image_base64,
            "clothType": cloth_type,
            "motionPreset": motion_preset,
            "durationSeconds": float(duration_seconds),
            "fps": int(fps),
        }
        headers: dict[str, str] = {"Accept": "application/json"}
        if self.worker_secret:
            headers[WORKER_SECRET_HEADER] = self.worker_secret

        try:
            async with httpx.AsyncClient(
                timeout=httpx.Timeout(budget, connect=5.0)
            ) as client:
                resp = await client.post(target_url, json=payload, headers=headers)
        except (
            httpx.ConnectError,
            httpx.ConnectTimeout,
            httpx.ReadTimeout,
            httpx.WriteTimeout,
            httpx.NetworkError,
            httpx.RemoteProtocolError,
            httpx.HTTPError,
        ) as exc:
            raise LocalVtonWorkerOfflineError(
                f"Không thể kết nối tới Local Self-Hosted GPU Worker ({target_url}): "
                f"{exc.__class__.__name__}",
                code="LOCAL_VTON_WORKER_OFFLINE",
                status_code=503,
                details={"endpoint": target_url, "reason": exc.__class__.__name__},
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
            err_obj = (
                parsed_json.get("error")
                if isinstance(parsed_json.get("error"), dict)
                else {}
            )
            err_code = str(
                parsed_json.get("code")
                or parsed_json.get("errorCode")
                or err_obj.get("code")
                or (
                    "LOCAL_VTON_WORKER_OFFLINE"
                    if resp.status_code >= 500
                    else "ANIMATE_STILL_FAILED"
                )
            ).strip()
            err_msg = str(
                parsed_json.get("message")
                or err_obj.get("message")
                or parsed_json.get("detail")
                or f"Local self-hosted motion worker HTTP {resp.status_code}: {resp.text[:240]}"
            ).strip()
            err_details: dict[str, Any] = {"statusCode": resp.status_code}
            if isinstance(err_obj.get("details"), dict):
                err_details.update(err_obj["details"])
            raise LocalVtonWorkerOfflineError(
                err_msg,
                code=err_code,
                status_code=503 if resp.status_code >= 500 else resp.status_code,
                details=err_details,
            )

        raw_animated = str(
            parsed_json.get("animatedBase64")
            or parsed_json.get("animated_base64")
            or ""
        ).strip()
        if "," in raw_animated and raw_animated.lower().startswith("data:"):
            raw_animated = raw_animated.split(",", 1)[1].strip()

        if not raw_animated or parsed_json.get("ok") is False:
            raise LocalVtonWorkerOfflineError(
                "Local self-hosted GPU worker returned an empty 2.5D motion reel payload.",
                code="LOCAL_VTON_WORKER_OFFLINE",
                status_code=503,
            )

        mime_type = (
            str(
                parsed_json.get("mimeType")
                or parsed_json.get("mime_type")
                or "image/webp"
            ).strip()
            or "image/webp"
        )
        resolved_fps = int(parsed_json.get("fps") or fps)
        resolved_duration = float(
            parsed_json.get("durationSeconds")
            or parsed_json.get("duration_seconds")
            or duration_seconds
        )
        resolved_frames = int(
            parsed_json.get("frameCount")
            or parsed_json.get("frame_count")
            or max(1, round(resolved_duration * resolved_fps))
        )
        latency_ms = int(
            parsed_json.get("latencyMs")
            or parsed_json.get("latency_ms")
            or max(1, int((time.perf_counter() - started) * 1000))
        )
        return {
            "ok": True,
            "animatedBase64": raw_animated,
            "mimeType": mime_type,
            "width": int(parsed_json.get("width") or 576),
            "height": int(parsed_json.get("height") or 768),
            "frameCount": resolved_frames,
            "fps": resolved_fps,
            "durationSeconds": resolved_duration,
            "latencyMs": max(1, latency_ms),
            "engine": str(parsed_json.get("engine") or "OFFLINE_2_5D_LOOKBOOK_REEL"),
            "depthBackend": str(
                parsed_json.get("depthBackend")
                or parsed_json.get("depth_backend")
                or "segformer_foreground_depth"
            ),
            "faceLocked": bool(
                parsed_json.get("faceLocked", parsed_json.get("face_locked", True))
            ),
        }

    async def _generate_legacy_preview(self, request: VTONRequest) -> VTONResult:
        now = datetime.now(timezone.utc)
        expires_at = now + timedelta(minutes=self.purge_ttl_minutes)
        return VTONResult(
            job_id=f"localgpu_preview_{request.garment_sku_id}",
            provider=SELF_HOSTED_PROVIDER_ID,
            status="COMPLETED",
            result_bucket=self.private_bucket,
            result_object_key=f"previews/{request.user_id}/localgpu_preview.webp",
            preview_url=f"minio://{self.private_bucket}/previews/{request.user_id}/localgpu_preview.webp",
            aspect_ratio=request.aspect_ratio,
            latency_ms=0,
            created_at=now,
            expires_at=expires_at,
            notes="LocalGpuVtonProvider active (SELF_HOSTED_CATVTON_LOCAL).",
        )

    async def health_check(self) -> bool:
        return bool(self.endpoint_url)


# Canonical alias referenced by self-hosted VTON strategy routing
LocalOrRemoteGpuProvider = LocalGpuVtonProvider
