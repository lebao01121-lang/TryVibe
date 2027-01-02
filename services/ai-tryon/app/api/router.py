from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, Request

from app.api.model_styling_v1 import model_styling_router, tryon_demand_signals_router
from app.api.tryon_v1 import _verify_v1_internal_secret
from app.cache_quota.quota import TryOnCacheQuota
from app.config import Settings, get_settings
from app.preprocessing.normalizer import GarmentNormalizer
from app.providers.base import VTONProvider
from app.providers.mock_provider import get_vton_provider, list_registered_providers

router = APIRouter(prefix="/api/v1/tryon", tags=["ai-tryon"])


def _get_runtime(request: Request) -> tuple[Settings, VTONProvider, GarmentNormalizer, TryOnCacheQuota]:
    state = request.app.state
    settings: Settings = getattr(state, "settings", None) or get_settings()
    provider: VTONProvider = getattr(state, "provider", None) or get_vton_provider(
        settings.vton_provider,
        private_bucket=settings.minio_bucket_private_tryon,
        purge_ttl_minutes=settings.tryon_purge_ttl_minutes,
        fal_key=settings.fal_key,
        fal_catvton_url=settings.fal_catvton_url,
        fal_timeout_seconds=settings.fal_timeout_seconds,
        hf_token=settings.hf_token,
        hf_vton_timeout_seconds=settings.hf_vton_timeout_seconds,
        hf_vton_enabled=settings.hf_vton_enabled,
    )
    normalizer: GarmentNormalizer = getattr(state, "normalizer", None) or GarmentNormalizer()
    cache_quota: TryOnCacheQuota = getattr(state, "cache_quota", None) or TryOnCacheQuota(
        redis_url=settings.redis_url,
        daily_limit=settings.tryon_daily_quota_per_user,
        cache_ttl_seconds=settings.tryon_cache_ttl_seconds,
    )
    return settings, provider, normalizer, cache_quota


@router.get("/providers", dependencies=[Depends(_verify_v1_internal_secret)])
async def get_providers(request: Request) -> dict[str, Any]:
    """List registered VTON providers and privacy/preprocessing policy."""
    settings, provider, _, _ = _get_runtime(request)
    correlation_id = getattr(request.state, "correlation_id", "")
    return {
        "activeProvider": provider.name,
        "configuredProvider": settings.vton_provider,
        "providers": list_registered_providers(active_provider=provider.name),
        "policy": {
            "allowedAspectRatios": ["2:3", "3:4"],
            "requireAlphaChannel": True,
            "privateBucket": settings.minio_bucket_private_tryon,
            "autoPurgeTtlMinutes": settings.tryon_purge_ttl_minutes,
            "dailyQuotaPerUser": settings.tryon_daily_quota_per_user,
        },
        "correlationId": correlation_id,
    }
