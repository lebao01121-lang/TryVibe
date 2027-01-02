from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import ipaddress
import logging
import re
import time
from datetime import timedelta, timezone
from typing import Any
from urllib.parse import urlparse
from uuid import uuid4

from fastapi import APIRouter, Query, Request, status
from fastapi.responses import JSONResponse
from sqlalchemy import desc, func, select

from app.api import tryon_v1 as _tv1
from app.api.schemas_tryon import (
    CreateSignalRequestBody,
    LiveVideoTunnelHotReloadBody,
    LookbookGenerateRequestBody,
    PurgeNowRequestBody,
    SeasonRestyleRequestBody,
    TestExpireSessionBody,
)
from app.config import Settings
from app.db.models import (
    TempUserImage,
    TryOnDemandEvent,
    TryOnJob,
    TryOnSession,
    utcnow,
)
from app.security.vton_security_shield import _normalize_origin
from app.services.capability_probe import clear_remote_video_worker_health_cache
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
from app.services.seasonal_restyle_service import (
    _SAFE_SEASON_SLUG_RE,
    _SEASON_RESTYLE_CACHE_TTL_SECONDS,
    _SEASON_RESTYLE_DEGRADED_TTL_SECONDS,
    _SHA256_HEX_RE,
)

logger = logging.getLogger("atelier.ai_tryon.api.analytics")
TryOnApiError = _tv1.TryOnApiError
v1_router = APIRouter()
internal_router = APIRouter()
v1_internal_router = APIRouter()


def _get_services(request: Request) -> Any:
    return _tv1._get_services(request)


def extract_caller_context(request: Request) -> Any:
    return _tv1.extract_caller_context(request)


def build_api_response(data: Any, *, request: Request, status_code: int = 200) -> JSONResponse:
    return _tv1.build_api_response(data, request=request, status_code=status_code)


def build_stage2_response(payload: dict[str, Any], *, request: Request, status_code: int = 200) -> JSONResponse:
    return _tv1.build_stage2_response(payload, request=request, status_code=status_code)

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
    _tv1.assert_privileged_tryon_admin_route(request, settings)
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
    """
    Photometric CIE-LAB + specular sheen recoloring of a seasonal lookbook scene (< 400ms, 0₫).
    Resolves lookbook metadata in deterministic priority order:
      1. Local `manifest.json` override (if present)
      2. Live `catalog-lookbook:4002` API (cached in memory + Redis, short TTL)
      3. Built-in canonical 6-season fallback metadata
    Caches rendered restyle output in Redis/memory (`cacheHit: true`, `cached: true`) so repeated
    requests return immediately without recomputation.
    """
    started = time.perf_counter()
    settings, _, minio, cache_quota, _, _, _ = _get_services(request)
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

    restyle_cache_key = f"season:restyle:{normalized_slug}:{restyle_hash}"
    cached_entry = await cache_quota.get_cached(restyle_cache_key)
    if (
        isinstance(cached_entry, dict)
        and isinstance(cached_entry.get("sceneImageUrl"), str)
        and cached_entry["sceneImageUrl"].strip()
    ):
        latency_ms = max(1, int((time.perf_counter() - started) * 1000))
        cached_resp = build_api_response(
            {
                "status": "COMPLETED",
                "seasonSlug": normalized_slug,
                "comboKey": combo_key,
                "cacheHit": True,
                "cached": True,
                "sceneImageUrl": cached_entry["sceneImageUrl"].strip(),
                "resolvedSource": str(cached_entry.get("resolvedSource") or "cache"),
                "latencyMs": latency_ms,
            },
            request=request,
            status_code=status.HTTP_200_OK,
        )
        cached_resp.headers["X-Cache"] = "HIT"
        cached_resp.headers["X-Cache-Key"] = restyle_cache_key
        return cached_resp

    try:
        base_bgr, season_meta, slot_masks, resolved_source = await _tv1._resolve_season_restyle_inputs(
            request=request,
            settings=settings,
            minio=minio,
            cache_quota=cache_quota,
            season_slug=normalized_slug,
            selections=sorted_selections,
        )
        webp_bytes = await asyncio.to_thread(
            _tv1._render_season_restyle_sync,
            season_slug=normalized_slug,
            selections=sorted_selections,
            base_bgr=base_bgr,
            season_meta=season_meta,
            slot_mask_bytes=slot_masks,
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
    cache_ttl = _SEASON_RESTYLE_CACHE_TTL_SECONDS
    try:
        await minio.ensure_buckets()
        await minio.put_object_bytes(
            bucket=public_bucket,
            key=object_key,
            data=webp_bytes,
            content_type="image/webp",
        )
        public_base = (settings.minio_public_url or minio.endpoint_url).rstrip("/")
        scene_image_url = f"{public_base}/{public_bucket}/{object_key}"
    except Exception as exc:
        logger.warning(
            "MinIO upload failed for seasonal restyle '%s' (%s); serving inline WebP data URL.",
            normalized_slug,
            exc.__class__.__name__,
        )
        b64_webp = base64.b64encode(webp_bytes).decode("ascii")
        scene_image_url = f"data:image/webp;base64,{b64_webp}"
        cache_ttl = _SEASON_RESTYLE_DEGRADED_TTL_SECONDS

    await cache_quota.set_cached(
        restyle_cache_key,
        {
            "sceneImageUrl": scene_image_url,
            "resolvedSource": resolved_source,
            "seasonSlug": normalized_slug,
            "comboKey": combo_key,
        },
        ttl_seconds=cache_ttl,
    )

    latency_ms = max(1, int((time.perf_counter() - started) * 1000))
    resp = build_api_response(
        {
            "status": "COMPLETED",
            "seasonSlug": normalized_slug,
            "comboKey": combo_key,
            "cacheHit": False,
            "cached": False,
            "sceneImageUrl": scene_image_url,
            "resolvedSource": resolved_source,
            "latencyMs": latency_ms,
        },
        request=request,
        status_code=status.HTTP_200_OK,
    )
    resp.headers["X-Cache"] = "MISS"
    resp.headers["X-Cache-Key"] = restyle_cache_key
    return resp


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
                            "MODEL_COMBO_RENDERED",
                            "MODEL_STYLING_SAVED",
                            "MODEL_STYLING_PERSONAL_TRYON",
                        ]
                    ),
                )
            )
        ).scalars().all()

    total_live_hotswaps = 0
    total_live_snapshots = 0
    total_model_styling_demand = 0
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
                "modelStylingDemandCount": 0,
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
        elif row.signal_type in MODEL_STYLING_EVENT_TYPES:
            entry["tryOnSessions"] += 1
            if within_7d:
                entry["tryonCount7d"] += 1
            entry["modelStylingDemandCount"] += 1
            total_model_styling_demand += 1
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
            model_styling_demand_count=int(entry["modelStylingDemandCount"]),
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
        key=lambda item: (
            item["tryOnSessions"],
            item["modelStylingDemandCount"],
            item["liveVideoSnapshots"],
            item["addToCartCount"],
        ),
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
            "modelStylingDemandCount": total_model_styling_demand,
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
            internal_secret=settings.internal_service_secret,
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


def register_analytics_and_internal_routes(
    target_v1_router: APIRouter,
    target_internal_router: APIRouter,
    target_v1_internal_router: APIRouter,
) -> None:
    target_v1_router.include_router(v1_router)
    target_internal_router.include_router(internal_router)
    target_v1_internal_router.include_router(v1_internal_router)
