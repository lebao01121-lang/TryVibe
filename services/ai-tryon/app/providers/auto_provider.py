from __future__ import annotations

import asyncio
import dataclasses
import logging
import time
from typing import Any

from app.providers.base import (
    BaseVtonProvider,
    LocalVtonWorkerOfflineError,
    PoseTooCloseError,
    ProviderCapabilities,
    TryOnGenerationRequest,
    TryOnGenerationResult,
    VTONProviderType,
    VTONRequest,
    VTONResult,
    VtonUpstreamBusyError,
)
from app.providers.circuit_breaker import ProviderCircuitBreaker, is_quota_or_fatal_error
from app.providers.fal_provider import FalCatVtonProvider
from app.providers.fashn_provider import FashnVtonProvider
from app.providers.hf_gradio_provider import HuggingFaceZeroGpuVtonProvider
from app.providers.local_gpu_provider import LocalGpuVtonProvider
from app.providers.photometric_inpaint_provider import (
    PhotometricInpaintWarpProvider,
    resolve_bytes_or_url,
)

logger = logging.getLogger("atelier.ai_tryon.auto_provider")


def normalize_engine_strategy(raw: str | None) -> str:
    val = (raw or "auto").strip().lower().replace("-", "_")
    if val in ("self_hosted", "local", "local_only", "selfhosted"):
        return "self_hosted"
    if val in ("cloud_only", "cloud", "tier2", "tier2_cloud_hd_image"):
        return "cloud_only"
    return "auto"


class CompositeVtonRouter(BaseVtonProvider):
    """
    Zero-Trust Generative VTON Orchestrator supporting 3 strict engine strategies:
      - `self_hosted`: 100% Self-Hosted Local/LAN GPU ONLY (`LocalOrRemoteGpuProvider`).
          * NEVER sends customer photos to any 3rd-party Hugging Face / FASHN / fal API!
          * NEVER falls back to fake 2D/3D garment overlays (`photometric_inpaint_provider` /
            `smart_pose_warp_provider`)! When local GPU worker is offline or missing weights,
            raises clean retryable `LocalVtonWorkerOfflineError` so quota rolls back cleanly!
      - `cloud_only`: Commercial Cloud (`FalCatVtonProvider` -> `FashnVtonProvider`) + optional
        ZeroGPU (`tryon_allow_zerogpu_fallback=True`). NEVER falls back to fake 2D/3D overlays;
        raises `VtonUpstreamBusyError` (`VTON_UPSTREAM_TEMPORARILY_BUSY`) for clean quota rollback.
      - `auto`: Prioritizes Self-Hosted Local GPU first (when `LOCAL_VTON_ENDPOINT` configured),
        then Fal -> Fashn -> optional HF ZeroGPU. Disables fake overlay fallback whenever
        `allow_photometric_fallback=False`.

    Every external tier & Space is protected by `ProviderCircuitBreaker` (180s cooldown)
    and gated by Step 0 `POSE_TOO_CLOSE` BEFORE any remote call.
    """

    name: str = "auto"
    provider_type: VTONProviderType = "SELF_HOSTED_CATVTON_LOCAL"
    capabilities: ProviderCapabilities = ProviderCapabilities(
        name="auto",
        display_name="Atelier Self-Hosted & Hybrid Generative VTON Router",
        mode="hybrid-auto",
        supported_categories=("TOP", "BOTTOM", "ONE_PIECE", "OUTERWEAR"),
        supported_aspect_ratios=("3:4", "2:3"),
        supports_alpha_cutout=True,
        status="active",
    )

    def __init__(
        self,
        *,
        fal_provider: FalCatVtonProvider | None = None,
        fashn_provider: FashnVtonProvider | None = None,
        local_gpu_provider: LocalGpuVtonProvider | None = None,
        hf_provider: HuggingFaceZeroGpuVtonProvider | None = None,
        photometric_provider: PhotometricInpaintWarpProvider | None = None,
        pose_warp_provider: Any | None = None,  # Backwards-compat alias
        circuit_breaker: ProviderCircuitBreaker | None = None,
        total_timeout_seconds: float = 130.0,
        circuit_breaker_seconds: int = 180,
        local_vton_circuit_breaker_seconds: float = 20.0,
        private_bucket: str = "atelier-private-tryon",
        purge_ttl_minutes: int = 15,
        engine_strategy: str = "auto",
        allow_zerogpu_fallback: bool = True,
        allow_photometric_fallback: bool | None = None,
    ) -> None:
        self.engine_strategy = normalize_engine_strategy(engine_strategy)
        self.allow_zerogpu_fallback = bool(allow_zerogpu_fallback)
        self.local_vton_circuit_breaker_seconds = max(
            5.0, float(local_vton_circuit_breaker_seconds)
        )
        # Stage 1 Permanent 2D Paste Purge: NEVER route to PhotometricInpaintWarpProvider
        # 2D sticker pasting in ANY strategy (`self_hosted`, `cloud_only`, OR `auto`)!
        del allow_photometric_fallback
        self.allow_photometric_fallback = False

        self.circuit_breaker = circuit_breaker or ProviderCircuitBreaker(
            cooldown_seconds=float(circuit_breaker_seconds),
            local_gpu_cooldown_seconds=self.local_vton_circuit_breaker_seconds,
            failure_threshold=2,
        )
        self.fal_provider = fal_provider
        self.fashn_provider = fashn_provider
        self.local_gpu_provider = local_gpu_provider
        self.hf_provider = hf_provider
        if self.hf_provider is not None:
            # Share the same circuit breaker instance so /ready shows unified Space + Tier telemetry
            self.hf_provider.circuit_breaker = self.circuit_breaker

        resolved_tier4 = photometric_provider or (
            pose_warp_provider
            if isinstance(pose_warp_provider, PhotometricInpaintWarpProvider)
            else None
        ) or PhotometricInpaintWarpProvider(
            private_bucket=private_bucket,
            purge_ttl_minutes=purge_ttl_minutes,
        )
        # Retained ONLY for Step 0 `validate_pose` close-up guard; NEVER invoked for 2D pasting!
        self.photometric_provider: PhotometricInpaintWarpProvider = resolved_tier4
        self.pose_warp_provider = resolved_tier4  # Backwards-compat alias
        self.total_timeout_seconds = max(10.0, float(total_timeout_seconds))
        self.private_bucket = private_bucket
        self.purge_ttl_minutes = purge_ttl_minutes

        if self.engine_strategy == "self_hosted":
            self.provider_type = "SELF_HOSTED_CATVTON_LOCAL"
        elif self.local_gpu_provider and self.local_gpu_provider.endpoint_url:
            self.provider_type = "LOCAL_GPU_VTON"
        elif self.fal_provider and self.fal_provider.fal_key:
            self.provider_type = "FAL_CATVTON"
        elif self.fashn_provider and self.fashn_provider.api_key:
            self.provider_type = "FASHN_VTON"
        elif self.allow_zerogpu_fallback and self.hf_provider and self.hf_provider.enabled:
            self.provider_type = "HF_GRADIO_VTON"
        else:
            self.provider_type = "SELF_HOSTED_CATVTON_LOCAL"

    async def _try_external_tier(
        self,
        *,
        cb_key: str,
        provider: BaseVtonProvider,
        request: TryOnGenerationRequest,
        deadline: float,
        reserve_fallback_seconds: float = 5.0,
    ) -> TryOnGenerationResult | None:
        if not self.circuit_breaker.allow_request(cb_key):
            logger.debug(
                "Skipping %s (circuit OPEN, %.1fs remaining)",
                cb_key,
                self.circuit_breaker.remaining_cooldown_seconds(cb_key),
            )
            return None

        remaining = deadline - time.monotonic() - reserve_fallback_seconds
        if remaining <= 3.0:
            logger.warning(
                "Skipping %s: remaining budget %.1fs too low (reserving %.1fs for fallback)",
                cb_key,
                remaining,
                reserve_fallback_seconds,
            )
            return None

        tier_req = dataclasses.replace(
            request,
            timeout_seconds=min(float(request.timeout_seconds or remaining), remaining),
        )
        try:
            res = await asyncio.wait_for(provider.synthesize(tier_req), timeout=remaining + 0.5)
            self.circuit_breaker.record_success(cb_key)
            return res
        except PoseTooCloseError:
            raise
        except asyncio.TimeoutError:
            msg = f"{cb_key} timed out after {remaining:.1f}s"
            if cb_key == "local_gpu":
                req_job_id = (getattr(request, "job_id", "") or "").strip()
                if req_job_id and hasattr(provider, "cancel_job"):
                    try:
                        await provider.cancel_job(req_job_id)  # type: ignore[attr-defined]
                    except Exception:
                        pass
                logger.warning("Local GPU VTON timeout (%s); recording smart CB failure.", msg)
                self.circuit_breaker.record_failure(
                    cb_key,
                    msg,
                    trip_immediately=False,
                    cooldown_override=self.local_vton_circuit_breaker_seconds,
                )
            else:
                logger.warning("VTON tier timeout (%s); tripping circuit.", msg)
                self.circuit_breaker.record_failure(cb_key, msg, trip_immediately=True)
            return None
        except Exception as exc:
            msg = f"{exc.__class__.__name__}: {str(exc)[:220]}"
            logger.warning("VTON tier %s failed (%s).", cb_key, msg)
            if cb_key == "local_gpu":
                self.circuit_breaker.record_failure(
                    cb_key,
                    msg,
                    trip_immediately=False,
                    cooldown_override=self.local_vton_circuit_breaker_seconds,
                )
            else:
                self.circuit_breaker.record_failure(
                    cb_key,
                    msg,
                    trip_immediately=is_quota_or_fatal_error(exc, key=cb_key)
                    or cb_key == "hf_gradio",
                )
            return None

    async def _synthesize_self_hosted_only(
        self,
        *,
        hydrated_req: TryOnGenerationRequest,
        deadline: float,
    ) -> TryOnGenerationResult:
        """
        100% Self-Hosted isolated execution path:
        Routes EXCLUSIVELY to `LocalOrRemoteGpuProvider` — ZERO 3rd-party API calls and
        ZERO fake 2D/3D overlay fallback!
        """
        if self.local_gpu_provider is None or not self.local_gpu_provider.endpoint_url:
            raise LocalVtonWorkerOfflineError(
                "Chế độ 100% Self-Hosted đang bật nhưng chưa cấu hình LOCAL_VTON_ENDPOINT. "
                "Đã hoàn trả lại +1 lượt thử đồ AI.",
                code="LOCAL_VTON_WORKER_OFFLINE",
            )

        if not self.circuit_breaker.allow_request("local_gpu"):
            cooldown = round(self.circuit_breaker.remaining_cooldown_seconds("local_gpu"), 1)
            raise LocalVtonWorkerOfflineError(
                f"GPU Worker thử đồ nội bộ đang tạm ngưng phục hồi sau sự cố (thử lại sau {cooldown}s). "
                "Đã hoàn trả lại +1 lượt thử đồ AI.",
                code="LOCAL_VTON_CIRCUIT_OPEN",
                status_code=503,
                details={"cooldownSeconds": cooldown},
            )

        remaining = max(5.0, deadline - time.monotonic())
        req_job_id = (getattr(hydrated_req, "job_id", "") or "").strip()
        tier_req = dataclasses.replace(
            hydrated_req,
            timeout_seconds=min(float(hydrated_req.timeout_seconds or remaining), remaining),
        )
        try:
            res = await asyncio.wait_for(
                self.local_gpu_provider.synthesize(tier_req),
                timeout=remaining + 0.5,
            )
            self.circuit_breaker.record_success("local_gpu")
            return res
        except PoseTooCloseError:
            raise
        except asyncio.CancelledError:
            raise
        except LocalVtonWorkerOfflineError as exc:
            if exc.code not in ("LOCAL_VTON_CANCELLED", "LOCAL_VTON_WORKER_BUSY"):
                self.circuit_breaker.record_failure(
                    "local_gpu",
                    f"{exc.code}: {exc.message[:200]}",
                    trip_immediately=False,
                    cooldown_override=self.local_vton_circuit_breaker_seconds,
                )
            raise
        except asyncio.TimeoutError as exc:
            msg = f"Local self-hosted GPU worker timed out after {remaining:.1f}s."
            if req_job_id and hasattr(self.local_gpu_provider, "cancel_job"):
                try:
                    await self.local_gpu_provider.cancel_job(req_job_id)
                except Exception:
                    pass
            self.circuit_breaker.record_failure(
                "local_gpu",
                msg,
                trip_immediately=False,
                cooldown_override=self.local_vton_circuit_breaker_seconds,
            )
            timeout_details: dict[str, Any] = {"timeoutSeconds": round(remaining, 1)}
            if req_job_id:
                timeout_details["jobId"] = req_job_id
            raise LocalVtonWorkerOfflineError(
                "GPU Worker thử đồ nội bộ xử lý quá thời gian chờ — Đã hoàn trả lại +1 lượt thử đồ AI.",
                code="LOCAL_VTON_TIMEOUT",
                status_code=504,
                details=timeout_details,
            ) from exc
        except Exception as exc:
            msg = f"{exc.__class__.__name__}: {str(exc)[:220]}"
            self.circuit_breaker.record_failure(
                "local_gpu",
                msg,
                trip_immediately=False,
                cooldown_override=self.local_vton_circuit_breaker_seconds,
            )
            preserved_code = str(getattr(exc, "code", "") or "").strip()
            resolved_code = (
                preserved_code
                if preserved_code.startswith("LOCAL_VTON_")
                else "LOCAL_VTON_INFERENCE_FAILED"
            )
            resolved_status = int(getattr(exc, "status_code", 500) or 500)
            raise LocalVtonWorkerOfflineError(
                f"GPU Worker thử đồ nội bộ gặp lỗi ({exc.__class__.__name__}) — Đã hoàn trả lại +1 lượt thử đồ AI.",
                code=resolved_code,
                status_code=resolved_status,
                details={"reason": str(exc)[:200]},
            ) from exc

    async def synthesize(self, request: TryOnGenerationRequest) -> TryOnGenerationResult:
        budget = min(
            self.total_timeout_seconds,
            float(request.timeout_seconds or self.total_timeout_seconds),
        )
        deadline = time.monotonic() + budget

        # Resolve person & garment bytes once so retries/tiers avoid duplicate network fetches
        person_bytes = await resolve_bytes_or_url(request.person_bytes, request.human_image_url)
        garment_bytes = await resolve_bytes_or_url(request.garment_bytes, request.garment_image_url)
        hydrated_req = dataclasses.replace(
            request,
            person_bytes=person_bytes,
            garment_bytes=garment_bytes,
        )

        # STEP 0 — Mandatory POSE_TOO_CLOSE gate BEFORE GPU or remote tiers!
        await self.photometric_provider.validate_pose(
            person_bytes,
            pose_landmarks=hydrated_req.pose_landmarks,
        )

        # STRATEGY 1: 100% SELF-HOSTED (ZERO 3rd-party calls, ZERO fake overlay fallback!)
        if self.engine_strategy == "self_hosted":
            return await self._synthesize_self_hosted_only(
                hydrated_req=hydrated_req,
                deadline=deadline,
            )

        reserve_s = 0.0

        # STRATEGY 2: AUTO — prioritize Self-Hosted Local GPU first ($0, 100% private)
        if (
            self.engine_strategy == "auto"
            and self.local_gpu_provider is not None
            and self.local_gpu_provider.endpoint_url
        ):
            res = await self._try_external_tier(
                cb_key="local_gpu",
                provider=self.local_gpu_provider,
                request=hydrated_req,
                deadline=deadline,
                reserve_fallback_seconds=reserve_s,
            )
            if res is not None:
                return res

        # CLOUD TIER A — fal.ai Cloud VTON (when FAL_KEY non-empty)
        if self.fal_provider is not None and self.fal_provider.fal_key:
            res = await self._try_external_tier(
                cb_key="fal",
                provider=self.fal_provider,
                request=hydrated_req,
                deadline=deadline,
                reserve_fallback_seconds=reserve_s,
            )
            if res is not None:
                return res

        # CLOUD TIER B — FASHN.ai Cloud VTON (when FASHN_API_KEY non-empty)
        if self.fashn_provider is not None and self.fashn_provider.api_key:
            res = await self._try_external_tier(
                cb_key="fashn",
                provider=self.fashn_provider,
                request=hydrated_req,
                deadline=deadline,
                reserve_fallback_seconds=reserve_s,
            )
            if res is not None:
                return res

        # CLOUD TIER C — HuggingFace ZeroGPU Spaces (ONLY if TRYON_ALLOW_ZEROGPU_FALLBACK=true)
        if (
            self.allow_zerogpu_fallback
            and self.hf_provider is not None
            and self.hf_provider.enabled
        ):
            res = await self._try_external_tier(
                cb_key="hf_gradio",
                provider=self.hf_provider,
                request=hydrated_req,
                deadline=deadline,
                reserve_fallback_seconds=reserve_s,
            )
            if res is not None:
                return res

        # STAGE 1 PERMANENT PURGE: NEVER fall back to 2D sticker/paste PhotometricInpaintWarpProvider!
        # Always raise honest retryable domain error so user's +1 quota rolls back cleanly.
        raise VtonUpstreamBusyError(
            "Tất cả máy chủ AI VTON tạo sinh đang tạm bận hoặc ngoại tuyến — Đã hoàn trả lại +1 lượt thử đồ AI.",
            code="VTON_UPSTREAM_TEMPORARILY_BUSY",
        )

    def status_snapshot(self) -> dict[str, Any]:
        """Expose configured strategy, tier chain & circuit breaker states for `/ready`."""
        self_hosted_only = self.engine_strategy == "self_hosted"
        return {
            "router": "CompositeVtonRouter",
            "engineStrategy": self.engine_strategy,
            "selfHostedOnly": self_hosted_only,
            "allowZeroGpuFallback": self.allow_zerogpu_fallback and not self_hosted_only,
            "allowPhotometricFallback": self.allow_photometric_fallback,
            "activeDefaultProviderType": self.provider_type,
            "totalTimeoutSeconds": self.total_timeout_seconds,
            "localVtonCircuitBreakerSeconds": self.local_vton_circuit_breaker_seconds,
            "tiers": {
                "tier3_local_gpu": {
                    "configured": bool(
                        self.local_gpu_provider and self.local_gpu_provider.endpoint_url
                    ),
                    "providerId": "SELF_HOSTED_CATVTON_LOCAL",
                    "priority": 1 if self.engine_strategy in ("self_hosted", "auto") else None,
                    "circuit": self.circuit_breaker.state("local_gpu"),
                },
                "tier1_fal": {
                    "configured": bool(
                        not self_hosted_only and self.fal_provider and self.fal_provider.fal_key
                    ),
                    "model": (
                        getattr(self.fal_provider, "fal_vton_model", None)
                        if self.fal_provider
                        else None
                    ),
                    "circuit": self.circuit_breaker.state("fal"),
                },
                "tier1_fashn": {
                    "configured": bool(
                        not self_hosted_only
                        and self.fashn_provider
                        and self.fashn_provider.api_key
                    ),
                    "model": (
                        getattr(self.fashn_provider, "model_name", None)
                        if self.fashn_provider
                        else None
                    ),
                    "circuit": self.circuit_breaker.state("fashn"),
                },
                "tier2_hf_zerogpu": {
                    "enabled": bool(
                        not self_hosted_only
                        and self.allow_zerogpu_fallback
                        and self.hf_provider
                        and self.hf_provider.enabled
                    ),
                    "spaces": list(self.hf_provider.spaces) if self.hf_provider else [],
                    "circuit": self.circuit_breaker.state("hf_gradio"),
                },
                "tier4_photometric_inpaint": {
                    "enabled": self.allow_photometric_fallback,
                    "immortal": self.allow_photometric_fallback,
                    "circuit": "CLOSED" if self.allow_photometric_fallback else "DISABLED",
                },
            },
            "circuitBreaker": self.circuit_breaker.status_snapshot(),
        }

    async def _generate_legacy_preview(self, request: VTONRequest) -> VTONResult:
        if self.engine_strategy == "self_hosted" and self.local_gpu_provider is not None:
            return await self.local_gpu_provider._generate_legacy_preview(request)
        return await self.photometric_provider._generate_legacy_preview(request)

    async def health_check(self) -> bool:
        if self.engine_strategy == "self_hosted":
            return bool(self.local_gpu_provider and await self.local_gpu_provider.health_check())
        return await self.photometric_provider.health_check()


# Backwards-compatible alias
AutoVTONProvider = CompositeVtonRouter
