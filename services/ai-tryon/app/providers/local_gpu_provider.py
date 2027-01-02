from __future__ import annotations

import asyncio
import base64
import dataclasses
import hashlib
import json
import logging
import os
import time
from typing import Any
from urllib.parse import quote, urlparse

import httpx

from app.providers.base import (
    GENERATIVE_VTON_BADGE,
    BaseVtonProvider,
    LocalVtonWorkerOfflineError,
    ProviderCapabilities,
    TryOnGenerationRequest,
    TryOnGenerationResult,
    VTONProviderType,
    normalize_person_png,
    normalize_quality_mode,
    resolve_quality_mode_steps,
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
DEFAULT_WORKER_PROGRESS_PATH = "/worker/progress"
DEFAULT_WORKER_CANCEL_PATH = "/worker/cancel"
WORKER_SECRET_HEADER = "X-TryOn-Worker-Secret"
WORKER_JOB_ID_HEADER = "X-TryOn-Job-Id"

logger = logging.getLogger("atelier.ai_tryon.local_gpu")

# GPU VRAM Handoff (CatVTON <-> local Ollama chatbot on a shared 4 GB GPU)
DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434"
VRAM_HANDOFF_MIN_FREE_MB = 2600
VRAM_HANDOFF_PROBE_TIMEOUT_SECONDS = 1.0
VRAM_HANDOFF_EVICT_TIMEOUT_SECONDS = 1.5
_ALLOWED_LOOPBACK_OLLAMA_HOSTS: frozenset[str] = frozenset(
    {"127.0.0.1", "localhost", "host.docker.internal", "::1"}
)


def validate_loopback_ollama_url(raw_url: str | None) -> str | None:
    """Return the normalized Ollama base URL only if it targets a loopback/docker-host origin."""
    cleaned = (raw_url or "").strip().rstrip("/")
    if not cleaned:
        return None
    try:
        parsed = urlparse(cleaned)
        if (parsed.scheme or "").lower() not in ("http", "https"):
            return None
        if parsed.username is not None or parsed.password is not None:
            return None
        host = (parsed.hostname or "").strip().lower().rstrip(".")
        if host not in _ALLOWED_LOOPBACK_OLLAMA_HOSTS:
            return None
        _ = parsed.port
    except (ValueError, TypeError):
        return None
    return cleaned


def _coerce_non_negative_int(raw: Any) -> int | None:
    if isinstance(raw, bool):
        return None
    try:
        val = int(float(raw))
    except (TypeError, ValueError):
        return None
    return val if val >= 0 else None

_WORKER_CODE_STATUS_MAP: dict[str, int] = {
    "LOCAL_VTON_TIMEOUT": 504,
    "LOCAL_VTON_WORKER_BUSY": 503,
    "LOCAL_VTON_CIRCUIT_OPEN": 503,
    "LOCAL_VTON_WEIGHTS_NOT_INSTALLED": 503,
    "LOCAL_VTON_WORKER_OFFLINE": 503,
    "LOCAL_VTON_INFERENCE_FAILED": 500,
    "LOCAL_VTON_CANCELLED": 409,
}


def _dump_json_item(obj: Any) -> Any:
    if hasattr(obj, "model_dump") and callable(obj.model_dump):
        return obj.model_dump(by_alias=True, exclude_none=True)
    if hasattr(obj, "dict") and callable(obj.dict):
        return obj.dict(by_alias=True, exclude_none=True)
    if dataclasses.is_dataclass(obj) and not isinstance(obj, type):
        return dataclasses.asdict(obj)
    return dict(obj) if isinstance(obj, dict) else obj


def _serialize_pose_landmarks(raw: Any) -> list[Any] | dict[str, Any] | None:
    """Cleanly convert list/dict/Pydantic-model/dataclass/JSON pose landmarks into JSON-safe data."""
    if raw is None:
        return None
    if isinstance(raw, str):
        stripped = raw.strip()
        if not stripped:
            return None
        try:
            return _serialize_pose_landmarks(json.loads(stripped))
        except Exception:
            return None
    if isinstance(raw, (list, tuple)):
        out_list = [_dump_json_item(item) for item in raw if item is not None]
        return out_list or None
    if isinstance(raw, dict):
        out_dict = {str(k): _dump_json_item(v) for k, v in raw.items() if v is not None}
        return out_dict or None
    dumped = _dump_json_item(raw)
    return dumped if isinstance(dumped, (list, dict)) and dumped else None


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
    legacy_preview_prefix: str = "localgpu"
    legacy_preview_provider: str = SELF_HOSTED_PROVIDER_ID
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
        timeout_seconds: float = 120.0,
        private_bucket: str = "atelier-private-tryon",
        purge_ttl_minutes: int = 15,
        allowed_local_endpoint: str | None = None,
        ollama_base_url: str | None = DEFAULT_OLLAMA_BASE_URL,
        gpu_handoff_enabled: bool | None = None,
        gpu_handoff_min_free_mb: int = VRAM_HANDOFF_MIN_FREE_MB,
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
        self.ollama_base_url = (ollama_base_url or "").strip().rstrip("/")
        # None = auto (enabled at runtime, disabled under pytest unless explicitly forced on)
        self.gpu_handoff_enabled = gpu_handoff_enabled
        self.gpu_handoff_min_free_mb = max(0, int(gpu_handoff_min_free_mb))

    @property
    def gpu_handoff_active(self) -> bool:
        if self.gpu_handoff_enabled is not None:
            return bool(self.gpu_handoff_enabled)
        return not os.environ.get("PYTEST_CURRENT_TEST")

    @property
    def resolved_health_url(self) -> str:
        origin = self.resolved_origin
        return f"{origin}/health" if origin else ""

    async def _probe_worker_vram_free_mb(self) -> tuple[bool, int | None]:
        """
        `GET {worker_origin}/health` (timeout 1.0s). Returns `(cuda_maybe_available, vram_free_mb)`.
        Never raises: unknown health -> `(True, None)` so the caller stays conservative.
        """
        health_url = self.resolved_health_url
        if not health_url:
            return True, None
        try:
            VerifiedEndpointAllowlist.validate_provider_endpoint(
                health_url,
                local_vton_endpoint=self.allowed_local_endpoint,
            )
            async with httpx.AsyncClient(
                timeout=httpx.Timeout(
                    VRAM_HANDOFF_PROBE_TIMEOUT_SECONDS,
                    connect=VRAM_HANDOFF_PROBE_TIMEOUT_SECONDS,
                )
            ) as client:
                resp = await client.get(health_url, headers={"Accept": "application/json"})
            if resp.status_code != 200:
                return True, None
            data = resp.json()
            if not isinstance(data, dict):
                return True, None
            cuda_flag = data.get("cudaAvailable")
            cuda_maybe = not (isinstance(cuda_flag, bool) and cuda_flag is False)
            return cuda_maybe, _coerce_non_negative_int(data.get("vramFreeMb"))
        except Exception:
            return True, None

    async def release_ollama_gpu_vram_best_effort(self) -> dict[str, Any]:
        """
        GPU VRAM Handoff (fail-safe, zero-crash): `GET {ollama}/api/ps` (timeout 1.0s, loopback only)
        and evict every model with `size_vram > 0` via `POST {ollama}/api/generate`
        `{"model": name, "keep_alive": 0}` (timeout 1.5s). CPU-only models (`size_vram == 0`, e.g.
        `nomic-embed-text`) are left untouched. Never raises, even if Ollama is offline.
        """
        report: dict[str, Any] = {"evictedModels": [], "releasedMb": 0, "ollamaReachable": False}
        safe_base = validate_loopback_ollama_url(self.ollama_base_url)
        if safe_base is None:
            report["skipped"] = "ollama_url_not_loopback"
            return report
        try:
            async with httpx.AsyncClient(
                timeout=httpx.Timeout(
                    VRAM_HANDOFF_PROBE_TIMEOUT_SECONDS,
                    connect=VRAM_HANDOFF_PROBE_TIMEOUT_SECONDS,
                )
            ) as client:
                ps_resp = await client.get(f"{safe_base}/api/ps")
                if ps_resp.status_code != 200:
                    return report
                report["ollamaReachable"] = True
                ps_data = ps_resp.json()
                raw_models = ps_data.get("models") if isinstance(ps_data, dict) else None
                if not isinstance(raw_models, list):
                    return report
                released_bytes = 0
                for entry in raw_models:
                    if not isinstance(entry, dict):
                        continue
                    name = str(entry.get("name") or entry.get("model") or "").strip()
                    size_vram = _coerce_non_negative_int(entry.get("size_vram")) or 0
                    if not name or size_vram <= 0:
                        continue
                    try:
                        evict_resp = await client.post(
                            f"{safe_base}/api/generate",
                            json={"model": name, "keep_alive": 0},
                            timeout=httpx.Timeout(
                                VRAM_HANDOFF_EVICT_TIMEOUT_SECONDS,
                                connect=VRAM_HANDOFF_EVICT_TIMEOUT_SECONDS,
                            ),
                        )
                    except Exception:
                        continue
                    if evict_resp.status_code < 400:
                        report["evictedModels"].append(name)
                        released_bytes += size_vram
                report["releasedMb"] = int(released_bytes // (1024 * 1024))
        except Exception:
            return report
        return report

    async def handoff_gpu_vram_if_needed(self) -> dict[str, Any]:
        """
        Before CatVTON inference: if worker `/health` reports `vramFreeMb < 2600` (or unknown),
        ask local Ollama to release GPU-resident models. 100% fail-soft; never blocks try-on.
        """
        result: dict[str, Any] = {"attempted": False, "evictedModels": [], "releasedMb": 0}
        try:
            if not self.gpu_handoff_active:
                result["skipped"] = "disabled"
                return result
            cuda_maybe, free_mb = await self._probe_worker_vram_free_mb()
            result["vramFreeMb"] = free_mb
            if not cuda_maybe:
                result["skipped"] = "worker_cpu_only"
                return result
            if free_mb is not None and free_mb >= self.gpu_handoff_min_free_mb:
                result["skipped"] = "enough_free_vram"
                return result
            result["attempted"] = True
            report = await self.release_ollama_gpu_vram_best_effort()
            result.update(report)
            if report.get("evictedModels"):
                logger.info(
                    "GPU VRAM handoff: evicted Ollama models %s (~%d MB VRAM released; worker free=%s MB).",
                    report["evictedModels"],
                    int(report.get("releasedMb") or 0),
                    free_mb if free_mb is not None else "unknown",
                )
        except Exception:
            logger.debug("GPU VRAM handoff skipped due to unexpected error.", exc_info=True)
        return result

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
    def resolved_origin(self) -> str:
        """Extract `{scheme}://{netloc}` base origin from configured `LOCAL_VTON_ENDPOINT`."""
        if not self.endpoint_url:
            return ""
        parsed = urlparse(self.endpoint_url)
        if parsed.scheme and parsed.netloc:
            return f"{parsed.scheme}://{parsed.netloc}"
        return self.endpoint_url

    @property
    def resolved_animate_still_url(self) -> str:
        """Resolve `{origin}/v1/tryon/animate-still` from configured `LOCAL_VTON_ENDPOINT`."""
        origin = self.resolved_origin
        if not origin:
            return ""
        return f"{origin}{DEFAULT_WORKER_ANIMATE_STILL_PATH}"

    def resolved_progress_url(self, job_id: str) -> str:
        """Resolve `{origin}/worker/progress/{job_id}` for live denoising step progress polling."""
        origin = self.resolved_origin
        cleaned_id = (job_id or "").strip()
        if not origin or not cleaned_id:
            return ""
        return f"{origin}{DEFAULT_WORKER_PROGRESS_PATH}/{quote(cleaned_id, safe='')}"

    def resolved_cancel_url(self, job_id: str) -> str:
        """Resolve `{origin}/worker/cancel/{job_id}` for cooperative GPU job cancellation."""
        origin = self.resolved_origin
        cleaned_id = (job_id or "").strip()
        if not origin or not cleaned_id:
            return ""
        return f"{origin}{DEFAULT_WORKER_CANCEL_PATH}/{quote(cleaned_id, safe='')}"

    async def fetch_job_progress(self, job_id: str) -> dict[str, Any] | None:
        """
        Poll `GET {worker_origin}/worker/progress/{job_id}` (timeout 1.2s).
        Returns parsed progress dict (`jobId`, `status`, `stage`, `progressPct`, `step`,
        `totalSteps`, `message`) or `None` silently on 404 / error.
        """
        target_url = self.resolved_progress_url(job_id)
        if not target_url:
            return None
        try:
            VerifiedEndpointAllowlist.validate_provider_endpoint(
                target_url,
                local_vton_endpoint=self.allowed_local_endpoint,
            )
            headers: dict[str, str] = {"Accept": "application/json"}
            if self.worker_secret:
                headers[WORKER_SECRET_HEADER] = self.worker_secret
            async with httpx.AsyncClient(timeout=httpx.Timeout(1.2, connect=0.8)) as client:
                resp = await client.get(target_url, headers=headers)
            if resp.status_code != 200 or not resp.content:
                return None
            data = resp.json()
            return data if isinstance(data, dict) else None
        except Exception:
            return None

    async def cancel_job(self, job_id: str) -> bool:
        """
        Best-effort `POST {worker_origin}/worker/cancel/{job_id}` (timeout 2.0s) so the GPU worker
        stops denoising immediately on timeout or user cancellation. Never raises.
        """
        target_url = self.resolved_cancel_url(job_id)
        if not target_url:
            return False
        try:
            VerifiedEndpointAllowlist.validate_provider_endpoint(
                target_url,
                local_vton_endpoint=self.allowed_local_endpoint,
            )
            headers: dict[str, str] = {"Accept": "application/json"}
            if self.worker_secret:
                headers[WORKER_SECRET_HEADER] = self.worker_secret
            async with httpx.AsyncClient(timeout=httpx.Timeout(2.0, connect=1.0)) as client:
                resp = await client.post(target_url, headers=headers)
            return resp.status_code < 400
        except Exception:
            return False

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

        person_png = await asyncio.to_thread(
            normalize_person_png, person_bytes, enhance=not request.skip_person_enhance
        )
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
        segformer_mask_url = (getattr(request, "segformer_mask_url", None) or "").strip()
        if segformer_mask_url:
            payload["segformerMaskUrl"] = segformer_mask_url
            payload["segformer_mask_url"] = segformer_mask_url
        garment_slot = (getattr(request, "garment_slot", None) or "").strip()
        if garment_slot:
            payload["garmentSlot"] = garment_slot
            payload["garment_slot"] = garment_slot
        if request.requires_full_body_framing:
            payload["requires_full_body_framing"] = True
        serialized_hints = _serialize_vision_hints(request.vision_hints)
        if serialized_hints is not None:
            payload["visionHints"] = serialized_hints
        job_id = (getattr(request, "job_id", "") or "").strip()
        if job_id:
            payload["job_id"] = job_id
        quality_mode = normalize_quality_mode(getattr(request, "quality_mode", None))
        explicit_steps = getattr(request, "steps", None)
        resolved_steps = (
            int(explicit_steps)
            if isinstance(explicit_steps, int) and explicit_steps > 0
            else resolve_quality_mode_steps(quality_mode)
        )
        if quality_mode is not None:
            payload["qualityMode"] = quality_mode
        if resolved_steps is not None:
            payload["steps"] = resolved_steps
        headers: dict[str, str] = {
            "Accept": "image/webp, application/json",
        }
        if job_id:
            headers[WORKER_JOB_ID_HEADER] = job_id
        if self.worker_secret:
            headers[WORKER_SECRET_HEADER] = self.worker_secret

        # GPU VRAM Handoff: release Ollama GPU models if the 4 GB card is too full (fail-soft)
        await self.handoff_gpu_vram_if_needed()

        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(budget, connect=5.0)) as client:
                resp = await client.post(target_url, json=payload, headers=headers)
                if resp.status_code >= 400:
                    upstream_code = ""
                    upstream_msg = ""
                    err_details: dict[str, Any] = {"statusCode": resp.status_code}
                    try:
                        err_json = resp.json()
                        if isinstance(err_json, dict):
                            detail_raw = err_json.get("detail")
                            detail_obj = detail_raw if isinstance(detail_raw, dict) else {}
                            err_obj = (
                                err_json.get("error")
                                if isinstance(err_json.get("error"), dict)
                                else {}
                            )
                            upstream_code = str(
                                err_json.get("code")
                                or err_json.get("errorCode")
                                or detail_obj.get("code")
                                or detail_obj.get("errorCode")
                                or err_obj.get("code")
                                or err_obj.get("errorCode")
                                or ""
                            ).strip()
                            upstream_msg = str(
                                err_json.get("message")
                                or detail_obj.get("message")
                                or err_obj.get("message")
                                or (detail_raw if isinstance(detail_raw, str) else "")
                                or ""
                            ).strip()
                            missing_artifacts = (
                                err_json.get("missingArtifacts")
                                or detail_obj.get("missingArtifacts")
                                or err_obj.get("missingArtifacts")
                            )
                            if missing_artifacts is not None:
                                err_details["missingArtifacts"] = missing_artifacts
                    except Exception:
                        pass

                    if upstream_code:
                        err_code = upstream_code
                        mapped_status = _WORKER_CODE_STATUS_MAP.get(
                            upstream_code,
                            resp.status_code,
                        )
                    elif resp.status_code in (409, 499):
                        err_code = "LOCAL_VTON_CANCELLED"
                        mapped_status = 409
                    elif resp.status_code == 504:
                        err_code = "LOCAL_VTON_TIMEOUT"
                        mapped_status = 504
                    elif resp.status_code == 500:
                        err_code = "LOCAL_VTON_INFERENCE_FAILED"
                        mapped_status = 500
                    elif resp.status_code == 503:
                        err_code = "LOCAL_VTON_WORKER_OFFLINE"
                        mapped_status = 503
                    else:
                        err_code = (
                            "LOCAL_VTON_INFERENCE_FAILED"
                            if resp.status_code >= 500
                            else "LOCAL_VTON_WORKER_OFFLINE"
                        )
                        mapped_status = resp.status_code

                    raise LocalVtonWorkerOfflineError(
                        upstream_msg
                        or f"Local self-hosted VTON worker HTTP {resp.status_code}: {resp.text[:240]}",
                        code=err_code,
                        status_code=mapped_status,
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
                        code="LOCAL_VTON_INFERENCE_FAILED",
                        status_code=500,
                    )
        except LocalVtonWorkerOfflineError:
            raise
        except (httpx.ReadTimeout, httpx.WriteTimeout, httpx.PoolTimeout) as exc:
            if job_id:
                await self.cancel_job(job_id)
            timeout_details: dict[str, Any] = {
                "endpoint": target_url,
                "timeoutSeconds": round(budget, 1),
                "reason": exc.__class__.__name__,
            }
            if job_id:
                timeout_details["jobId"] = job_id
            raise LocalVtonWorkerOfflineError(
                "GPU Worker thử đồ nội bộ xử lý quá thời gian chờ — Đã hoàn trả lại +1 lượt thử đồ AI.",
                code="LOCAL_VTON_TIMEOUT",
                status_code=504,
                details=timeout_details,
            ) from exc
        except (
            httpx.ConnectError,
            httpx.ConnectTimeout,
            httpx.NetworkError,
            httpx.RemoteProtocolError,
        ) as exc:
            raise LocalVtonWorkerOfflineError(
                f"Không thể kết nối tới Local Self-Hosted GPU Worker ({target_url}): "
                f"{exc.__class__.__name__}",
                code="LOCAL_VTON_WORKER_OFFLINE",
                status_code=503,
                details={"endpoint": target_url, "reason": exc.__class__.__name__},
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

    async def health_check(self) -> bool:
        return bool(self.endpoint_url)


# Canonical alias referenced by self-hosted VTON strategy routing
LocalOrRemoteGpuProvider = LocalGpuVtonProvider
