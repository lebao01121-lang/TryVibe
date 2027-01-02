from __future__ import annotations

from typing import Any, Literal

from fastapi import APIRouter, Query, Request, status
from fastapi.responses import JSONResponse
from pydantic import AliasChoices, BaseModel, ConfigDict, Field, ValidationError

from app.api.tryon_v1 import (
    TryOnApiError,
    _has_verified_internal_secret,
    assert_privileged_tryon_admin_route,
    build_stage2_response,
    is_privileged_tryon_caller,
    verify_internal_service_secret,
)
from app.config import Settings, get_settings
from app.services.demand_signal import (
    MODEL_STYLING_EVENT_TYPES,
    MODEL_STYLING_SOURCE_CHANNEL,
    SCARCITY_MAX_AGE_HOURS_DEFAULT,
    SCARCITY_MIN_AGE_MINUTES_DEFAULT,
    DemandSignalService,
    ZeroPiiViolationError,
    assert_zero_pii_payload,
)
from app.services.vton_priority_scheduler import (
    ADMIN_PREBAKE_MAX_COMBOS_LIMIT,
    ModelComboUpstreamError,
    ModelComboValidationError,
    VtonPriorityScheduler,
)

HTTP_422_UNPROCESSABLE = getattr(status, "HTTP_422_UNPROCESSABLE_CONTENT", 422)

model_styling_router = APIRouter(
    prefix="/v1/model-styling",
    tags=["model-styling-tier2"],
)

tryon_demand_signals_router = APIRouter(
    prefix="/v1/tryon/demand-signals",
    tags=["model-styling-demand-telemetry"],
)


# =============================================================================
# Request Schemas (100% parity with packages/contracts/src/model-styling.ts)
# =============================================================================


class OutfitSlotAssignmentBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    top_product_id: str | None = Field(
        default=None,
        validation_alias=AliasChoices("topProductId", "top_product_id"),
    )
    bottom_product_id: str | None = Field(
        default=None,
        validation_alias=AliasChoices("bottomProductId", "bottom_product_id"),
    )
    one_piece_product_id: str | None = Field(
        default=None,
        validation_alias=AliasChoices("onePieceProductId", "one_piece_product_id"),
    )
    outerwear_product_id: str | None = Field(
        default=None,
        validation_alias=AliasChoices("outerwearProductId", "outerwear_product_id"),
    )
    accessory_product_id: str | None = Field(
        default=None,
        validation_alias=AliasChoices("accessoryProductId", "accessory_product_id"),
    )


class RenderModelComboRequestBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    studio_model_id: str = Field(
        min_length=1,
        validation_alias=AliasChoices("studioModelId", "studio_model_id"),
    )
    slots: OutfitSlotAssignmentBody | None = None
    top_product_id: str | None = Field(
        default=None,
        validation_alias=AliasChoices("topProductId", "top_product_id"),
    )
    bottom_product_id: str | None = Field(
        default=None,
        validation_alias=AliasChoices("bottomProductId", "bottom_product_id"),
    )
    one_piece_product_id: str | None = Field(
        default=None,
        validation_alias=AliasChoices("onePieceProductId", "one_piece_product_id"),
    )
    outerwear_product_id: str | None = Field(
        default=None,
        validation_alias=AliasChoices("outerwearProductId", "outerwear_product_id"),
    )
    accessory_product_id: str | None = Field(
        default=None,
        validation_alias=AliasChoices("accessoryProductId", "accessory_product_id"),
    )
    gender_switch_mode: Literal["AUTO", "PINNED"] | None = Field(
        default=None,
        validation_alias=AliasChoices("genderSwitchMode", "gender_switch_mode"),
    )
    quality_mode: Literal["fast", "hd"] = Field(
        default="fast",
        validation_alias=AliasChoices("qualityMode", "quality_mode"),
    )
    force_rerender: bool = Field(
        default=False,
        validation_alias=AliasChoices("forceRerender", "force_rerender"),
    )
    requested_by_user_id: str | None = Field(
        default=None,
        validation_alias=AliasChoices("requestedByUserId", "requested_by_user_id", "userId", "user_id"),
    )
    priority_class: str | None = Field(
        default=None,
        validation_alias=AliasChoices("priorityClass", "priority_class"),
    )


class AdminPrebakeMatrixRequestBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    preset_id: str | None = Field(
        default=None,
        validation_alias=AliasChoices("presetId", "preset_id"),
    )
    studio_model_id: str = Field(
        min_length=1,
        validation_alias=AliasChoices("studioModelId", "studio_model_id"),
    )
    base_slots: OutfitSlotAssignmentBody | None = Field(
        default=None,
        validation_alias=AliasChoices("baseSlots", "base_slots"),
    )
    candidate_top_ids: list[str] | None = Field(
        default=None,
        max_length=ADMIN_PREBAKE_MAX_COMBOS_LIMIT,
        validation_alias=AliasChoices("candidateTopIds", "candidate_top_ids"),
    )
    candidate_bottom_ids: list[str] | None = Field(
        default=None,
        max_length=ADMIN_PREBAKE_MAX_COMBOS_LIMIT,
        validation_alias=AliasChoices("candidateBottomIds", "candidate_bottom_ids"),
    )
    candidate_one_piece_ids: list[str] | None = Field(
        default=None,
        max_length=ADMIN_PREBAKE_MAX_COMBOS_LIMIT,
        validation_alias=AliasChoices("candidateOnePieceIds", "candidate_one_piece_ids"),
    )
    candidate_outerwear_ids: list[str] | None = Field(
        default=None,
        max_length=ADMIN_PREBAKE_MAX_COMBOS_LIMIT,
        validation_alias=AliasChoices("candidateOuterwearIds", "candidate_outerwear_ids"),
    )
    max_combos: int = Field(
        default=ADMIN_PREBAKE_MAX_COMBOS_LIMIT,
        ge=1,
        le=ADMIN_PREBAKE_MAX_COMBOS_LIMIT,
        validation_alias=AliasChoices("maxCombos", "max_combos"),
    )
    quality_mode: Literal["fast", "hd"] = Field(
        default="hd",
        validation_alias=AliasChoices("qualityMode", "quality_mode"),
    )
    created_by: str | None = Field(
        default=None,
        validation_alias=AliasChoices("createdBy", "created_by"),
    )


class ModelStylingDemandRequestBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    user_id: str | None = Field(
        default=None,
        validation_alias=AliasChoices("userId", "user_id"),
    )
    event_type: str = Field(
        min_length=1,
        validation_alias=AliasChoices("eventType", "event_type", "signalType", "signal_type"),
    )
    source_channel: str | None = Field(
        default=MODEL_STYLING_SOURCE_CHANNEL,
        validation_alias=AliasChoices("sourceChannel", "source_channel"),
    )
    product_ids: list[str] = Field(
        default_factory=list,
        max_length=100,
        validation_alias=AliasChoices("productIds", "product_ids"),
    )
    sku_ids: list[str | None] | None = Field(
        default=None,
        max_length=100,
        validation_alias=AliasChoices("skuIds", "sku_ids"),
    )
    sku_codes: list[str | None] | None = Field(
        default=None,
        max_length=100,
        validation_alias=AliasChoices("skuCodes", "sku_codes"),
    )
    size_codes: list[str | None] | None = Field(
        default=None,
        max_length=100,
        validation_alias=AliasChoices("sizeCodes", "size_codes"),
    )
    studio_model_id: str | None = Field(
        default=None,
        validation_alias=AliasChoices("studioModelId", "studio_model_id"),
    )
    combo_hash: str | None = Field(
        default=None,
        validation_alias=AliasChoices("comboHash", "combo_hash"),
    )


# =============================================================================
# Helpers
# =============================================================================


def _verify_internal_secret_if_provided(request: Request, settings: Settings) -> None:
    verify_internal_service_secret(request, settings, error_status=status.HTTP_401_UNAUTHORIZED)


def _verify_internal_secret_required(request: Request, settings: Settings) -> None:
    verify_internal_service_secret(
        request,
        settings,
        error_status=status.HTTP_401_UNAUTHORIZED,
        require_when_configured=True,
    )


def _get_demand_signal_service(request: Request) -> tuple[DemandSignalService, Settings]:
    state = request.app.state
    settings: Settings = getattr(state, "settings", None) or get_settings()
    db = getattr(state, "db", None)
    cache_quota = getattr(state, "cache_quota", None)
    demand_svc: DemandSignalService | None = getattr(state, "demand_signal_service", None)
    if db is None:
        raise TryOnApiError(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            code="TRYON_DB_NOT_INITIALIZED",
            message="TryOnDatabase chưa được khởi tạo.",
        )
    if demand_svc is None or demand_svc.db is not db:
        demand_svc = DemandSignalService(
            db=db,
            cache_quota=cache_quota,
            catalog_url=settings.catalog_service_url,
            inventory_url=settings.inventory_service_url,
            internal_secret=settings.internal_service_secret,
        )
        state.demand_signal_service = demand_svc
    return demand_svc, settings


def _get_scheduler_and_settings(request: Request) -> tuple[VtonPriorityScheduler, Settings]:
    state = request.app.state
    settings: Settings = getattr(state, "settings", None) or get_settings()
    scheduler: VtonPriorityScheduler | None = getattr(state, "vton_priority_scheduler", None)
    if scheduler is None:
        raise TryOnApiError(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            code="VTON_SCHEDULER_NOT_INITIALIZED",
            message="VtonPriorityScheduler chưa được khởi tạo.",
        )
    return scheduler, settings


def _resolve_request_user_id(request: Request, body_user_id: str | None) -> str | None:
    settings: Settings = getattr(request.app.state, "settings", None) or get_settings()
    if not _has_verified_internal_secret(request, settings):
        return None
    for header_name in ("x-user-id", "x-actor-id", "x-guest-session-id"):
        raw = (request.headers.get(header_name) or "").strip()
        if raw:
            return raw
    if body_user_id and body_user_id.strip():
        return body_user_id.strip()
    return None


def _resolve_combo_render_priority_class(
    request: Request,
    body_priority_class: str | None,
) -> Literal["P2_MODEL_COMBO_ONDEMAND", "P3_ADMIN_PREBAKE_BATCH"]:
    settings: Settings = getattr(request.app.state, "settings", None) or get_settings()
    header_raw = (request.headers.get("x-vton-priority-class") or "").strip().upper()
    if header_raw == "P3_ADMIN_PREBAKE_BATCH" and is_privileged_tryon_caller(request, settings):
        return "P3_ADMIN_PREBAKE_BATCH"
    if (
        not header_raw
        and body_priority_class is not None
        and body_priority_class.strip().upper() == "P3_ADMIN_PREBAKE_BATCH"
        and is_privileged_tryon_caller(request, settings)
    ):
        return "P3_ADMIN_PREBAKE_BATCH"
    return "P2_MODEL_COMBO_ONDEMAND"


def _clean_slot_id(primary: str | None, fallback: str | None) -> str | None:
    val = primary if primary is not None else fallback
    if val is None:
        return None
    cleaned = val.strip()
    return cleaned or None


# =============================================================================
# Endpoints
# =============================================================================


@model_styling_router.post("/render-combo")
async def render_model_combo(
    request: Request,
    body: RenderModelComboRequestBody,
) -> JSONResponse:
    scheduler, settings = _get_scheduler_and_settings(request)
    _verify_internal_secret_if_provided(request, settings)

    slots = body.slots
    top_id = _clean_slot_id(body.top_product_id, slots.top_product_id if slots else None)
    bottom_id = _clean_slot_id(body.bottom_product_id, slots.bottom_product_id if slots else None)
    one_piece_id = _clean_slot_id(
        body.one_piece_product_id,
        slots.one_piece_product_id if slots else None,
    )
    outerwear_id = _clean_slot_id(
        body.outerwear_product_id,
        slots.outerwear_product_id if slots else None,
    )
    accessory_id = _clean_slot_id(
        body.accessory_product_id,
        slots.accessory_product_id if slots else None,
    )
    user_id = _resolve_request_user_id(request, body.requested_by_user_id)
    priority_class = _resolve_combo_render_priority_class(request, body.priority_class)
    correlation_id = getattr(request.state, "correlation_id", "")

    try:
        job_dto, http_status = await scheduler.request_combo_render(
            studio_model_id=body.studio_model_id,
            top_product_id=top_id,
            bottom_product_id=bottom_id,
            one_piece_product_id=one_piece_id,
            outerwear_product_id=outerwear_id,
            accessory_product_id=accessory_id,
            quality_mode=body.quality_mode,
            force_rerender=body.force_rerender,
            priority_class=priority_class,
            requested_by_user_id=user_id,
            correlation_id=correlation_id,
        )
    except ModelComboValidationError as exc:
        raise TryOnApiError(
            status_code=exc.status_code,
            code=exc.code,
            message=exc.message,
            details=exc.details,
        ) from exc
    except ModelComboUpstreamError as exc:
        raise TryOnApiError(
            status_code=exc.status_code,
            code=exc.code,
            message=exc.message,
            details=exc.details,
        ) from exc

    return build_stage2_response(
        job_dto,
        request=request,
        status_code=http_status,
    )


@model_styling_router.get("/render-jobs/{job_id}")
async def get_model_combo_render_job(
    job_id: str,
    request: Request,
) -> JSONResponse:
    scheduler, settings = _get_scheduler_and_settings(request)
    _verify_internal_secret_if_provided(request, settings)

    job_dto = await scheduler.get_render_job(job_id)
    if job_dto is None:
        raise TryOnApiError(
            status_code=status.HTTP_404_NOT_FOUND,
            code="MODEL_COMBO_JOB_NOT_FOUND",
            message=f"Không tìm thấy tác vụ kết xuất tổ hợp '{job_id}'.",
        )
    return build_stage2_response(
        job_dto,
        request=request,
        status_code=status.HTTP_200_OK,
    )


@model_styling_router.post("/prebake-batches")
async def create_prebake_batch(
    request: Request,
    body: AdminPrebakeMatrixRequestBody,
) -> JSONResponse:
    scheduler, settings = _get_scheduler_and_settings(request)
    assert_privileged_tryon_admin_route(request, settings)

    created_by = _resolve_request_user_id(request, body.created_by)
    correlation_id = getattr(request.state, "correlation_id", "")

    base_slots_dict: dict[str, Any] | None = None
    if body.base_slots is not None:
        base_slots_dict = {
            "topProductId": _clean_slot_id(body.base_slots.top_product_id, None),
            "bottomProductId": _clean_slot_id(body.base_slots.bottom_product_id, None),
            "onePieceProductId": _clean_slot_id(body.base_slots.one_piece_product_id, None),
            "outerwearProductId": _clean_slot_id(body.base_slots.outerwear_product_id, None),
            "accessoryProductId": _clean_slot_id(body.base_slots.accessory_product_id, None),
        }

    try:
        batch_dto = await scheduler.create_prebake_batch(
            studio_model_id=body.studio_model_id,
            preset_id=body.preset_id,
            base_slots=base_slots_dict,
            candidate_top_ids=body.candidate_top_ids,
            candidate_bottom_ids=body.candidate_bottom_ids,
            candidate_one_piece_ids=body.candidate_one_piece_ids,
            candidate_outerwear_ids=body.candidate_outerwear_ids,
            max_combos=body.max_combos,
            quality_mode=body.quality_mode,
            created_by=created_by,
            correlation_id=correlation_id,
        )
    except ModelComboValidationError as exc:
        raise TryOnApiError(
            status_code=exc.status_code,
            code=exc.code,
            message=exc.message,
            details=exc.details,
        ) from exc
    except ModelComboUpstreamError as exc:
        raise TryOnApiError(
            status_code=exc.status_code,
            code=exc.code,
            message=exc.message,
            details=exc.details,
        ) from exc

    return build_stage2_response(
        batch_dto,
        request=request,
        status_code=status.HTTP_202_ACCEPTED,
    )


@model_styling_router.get("/prebake-batches/{batch_id}")
async def get_prebake_batch(
    batch_id: str,
    request: Request,
) -> JSONResponse:
    scheduler, settings = _get_scheduler_and_settings(request)
    _verify_internal_secret_if_provided(request, settings)

    batch_dto = await scheduler.get_prebake_batch(batch_id)
    if batch_dto is None:
        raise TryOnApiError(
            status_code=status.HTTP_404_NOT_FOUND,
            code="PREBAKE_BATCH_NOT_FOUND",
            message=f"Không tìm thấy lô pre-bake '{batch_id}'.",
        )
    return build_stage2_response(
        batch_dto,
        request=request,
        status_code=status.HTTP_200_OK,
    )


@model_styling_router.get("/queue-stats")
async def get_model_styling_queue_stats(request: Request) -> JSONResponse:
    scheduler, settings = _get_scheduler_and_settings(request)
    _verify_internal_secret_if_provided(request, settings)

    stats = scheduler.get_queue_stats()
    return build_stage2_response(
        stats,
        request=request,
        status_code=status.HTTP_200_OK,
    )


async def _handle_record_model_styling_demand(request: Request) -> JSONResponse:
    demand_svc, settings = _get_demand_signal_service(request)
    _verify_internal_secret_required(request, settings)

    try:
        raw_payload = await request.json()
    except Exception as exc:
        raise TryOnApiError(
            status_code=HTTP_422_UNPROCESSABLE,
            code="VALIDATION_ERROR",
            message="Payload JSON không hợp lệ.",
        ) from exc

    if not isinstance(raw_payload, dict):
        raise TryOnApiError(
            status_code=HTTP_422_UNPROCESSABLE,
            code="VALIDATION_ERROR",
            message="Payload phải là đối tượng JSON.",
        )

    # Hard Zero-PII Gate: reject ANY personal image field or base64/private storage reference
    try:
        assert_zero_pii_payload(raw_payload)
    except ZeroPiiViolationError as exc:
        raise TryOnApiError(
            status_code=HTTP_422_UNPROCESSABLE,
            code=exc.code,
            message=exc.message,
            details={"field": exc.field} if exc.field else None,
        ) from exc

    try:
        body = ModelStylingDemandRequestBody.model_validate(raw_payload)
    except ValidationError as exc:
        raise TryOnApiError(
            status_code=HTTP_422_UNPROCESSABLE,
            code="VALIDATION_ERROR",
            message="Dữ liệu tín hiệu Phối đồ Người mẫu không hợp lệ.",
            details={"issues": exc.errors()},
        ) from exc

    norm_event_type = (body.event_type or "").strip().upper()
    if norm_event_type not in MODEL_STYLING_EVENT_TYPES:
        raise TryOnApiError(
            status_code=HTTP_422_UNPROCESSABLE,
            code="INVALID_MODEL_STYLING_EVENT_TYPE",
            message=(
                f"eventType '{body.event_type}' không hợp lệ. Chỉ chấp nhận: "
                f"{', '.join(sorted(MODEL_STYLING_EVENT_TYPES))}."
            ),
        )

    clean_product_ids = [str(pid).strip() for pid in body.product_ids if str(pid or "").strip()]
    if not clean_product_ids:
        raise TryOnApiError(
            status_code=HTTP_422_UNPROCESSABLE,
            code="EMPTY_PRODUCT_IDS",
            message="productIds cần ít nhất 1 mã sản phẩm hợp lệ.",
        )

    resolved_user_id = _resolve_request_user_id(request, body.user_id)
    result = await demand_svc.record_model_styling_demand_events(
        user_id=resolved_user_id,
        event_type=norm_event_type,
        product_ids=clean_product_ids,
        sku_ids=body.sku_ids,
        sku_codes=body.sku_codes,
        size_codes=body.size_codes,
        source_channel=body.source_channel or MODEL_STYLING_SOURCE_CHANNEL,
        studio_model_id=body.studio_model_id,
        combo_hash=body.combo_hash,
    )
    return build_stage2_response(
        result,
        request=request,
        status_code=status.HTTP_200_OK,
    )


@tryon_demand_signals_router.post("/model-styling")
async def record_tryon_model_styling_demand_signal(request: Request) -> JSONResponse:
    """Zero-PII Model Styling demand ingestion (`POST /v1/tryon/demand-signals/model-styling`)."""
    return await _handle_record_model_styling_demand(request)


@model_styling_router.post("/demand-signals")
async def record_model_styling_demand_signal_alias(request: Request) -> JSONResponse:
    """Alias route (`POST /v1/model-styling/demand-signals`) for Zero-PII Model Styling telemetry."""
    return await _handle_record_model_styling_demand(request)


async def _handle_get_scarcity_candidates(
    request: Request,
    *,
    min_age_minutes: int,
    max_age_hours: int,
    limit: int,
    source_channel: str | None,
) -> JSONResponse:
    demand_svc, settings = _get_demand_signal_service(request)
    _verify_internal_secret_if_provided(request, settings)

    channels = (
        [c.strip().upper() for c in source_channel.split(",") if c.strip()]
        if source_channel
        else None
    )
    payload = await demand_svc.get_scarcity_candidates(
        min_age_minutes=min_age_minutes,
        max_age_hours=max_age_hours,
        limit=limit,
        source_channels=channels,
    )
    return build_stage2_response(
        payload,
        request=request,
        status_code=status.HTTP_200_OK,
    )


@tryon_demand_signals_router.get("/scarcity-candidates")
async def get_tryon_scarcity_candidates(
    request: Request,
    min_age_minutes: int = Query(
        default=SCARCITY_MIN_AGE_MINUTES_DEFAULT,
        alias="minAgeMinutes",
        ge=0,
        le=10080,
    ),
    max_age_hours: int = Query(
        default=SCARCITY_MAX_AGE_HOURS_DEFAULT,
        alias="maxAgeHours",
        ge=1,
        le=720,
    ),
    limit: int = Query(default=100, ge=1, le=500),
    source_channel: str | None = Query(default=None, alias="sourceChannel"),
) -> JSONResponse:
    """Zero-PII `TRYON_SCARCITY_2H` remarketing candidate feed for `notify-review`."""
    return await _handle_get_scarcity_candidates(
        request,
        min_age_minutes=min_age_minutes,
        max_age_hours=max_age_hours,
        limit=limit,
        source_channel=source_channel,
    )


@model_styling_router.get("/demand-signals/scarcity-candidates")
async def get_model_styling_scarcity_candidates_alias(
    request: Request,
    min_age_minutes: int = Query(
        default=SCARCITY_MIN_AGE_MINUTES_DEFAULT,
        alias="minAgeMinutes",
        ge=0,
        le=10080,
    ),
    max_age_hours: int = Query(
        default=SCARCITY_MAX_AGE_HOURS_DEFAULT,
        alias="maxAgeHours",
        ge=1,
        le=720,
    ),
    limit: int = Query(default=100, ge=1, le=500),
    source_channel: str | None = Query(default=None, alias="sourceChannel"),
) -> JSONResponse:
    """Alias route (`GET /v1/model-styling/demand-signals/scarcity-candidates`)."""
    return await _handle_get_scarcity_candidates(
        request,
        min_age_minutes=min_age_minutes,
        max_age_hours=max_age_hours,
        limit=limit,
        source_channel=source_channel,
    )
