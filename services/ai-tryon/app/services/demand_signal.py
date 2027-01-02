from __future__ import annotations

import json
import logging
import math
import re
import time
from collections import OrderedDict, deque
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, Literal, Sequence
from uuid import uuid4

import httpx
from sqlalchemy import select

from app.cache_quota.quota import TryOnCacheQuota
from app.db.database import TryOnDatabase
from app.db.models import TryOnDemandEvent, utcnow

logger = logging.getLogger("atelier.ai_tryon.demand_signal")

DemandPriority = Literal["CRITICAL", "HIGH", "MEDIUM", "LOW"]
DRAFT_PREFIX = "NHAP_AI"
MODEL_VERSION_V2 = "NHAP_AI_V2"
MIN_TRYON_VELOCITY_MULTIPLIER = 1.0
MAX_TRYON_VELOCITY_MULTIPLIER = 1.8
DEMAND_RING_REDIS_KEY = "tryon:demand:ring:v1"

MODEL_STYLING_SOURCE_CHANNEL = "MODEL_STYLING"
PRIVATE_TRYON_SOURCE_CHANNEL = "PRIVATE_TRYON"
MODEL_STYLING_DEDUPE_WINDOW_SECONDS = 600  # 10 minutes anti-spam dedupe window

TRYON_SCARCITY_CAMPAIGN_CODE = "TRYON_SCARCITY_2H"
SCARCITY_MIN_AGE_MINUTES_DEFAULT = 120
SCARCITY_MAX_AGE_HOURS_DEFAULT = 72
SCARCITY_MIN_AVAILABLE_QTY = 1
SCARCITY_MAX_AVAILABLE_QTY = 3
MARKETING_WEEKLY_CAP_DEFAULT = 2
MARKETING_QUIET_HOURS_START = 22
MARKETING_QUIET_HOURS_END = 8

MODEL_STYLING_EVENT_TYPES: frozenset[str] = frozenset(
    {
        "MODEL_COMBO_RENDERED",
        "MODEL_STYLING_SAVED",
        "MODEL_STYLING_PERSONAL_TRYON",
    }
)

PRIVATE_TRYON_SCARCITY_EVENT_TYPES: frozenset[str] = frozenset(
    {
        "TRYON_COMPLETED",
        "THU_THANH_CONG",
        "MO_PHONG_THU",
        "LIVE_VIDEO_HOTSWAP",
        "LIVE_VIDEO_SNAPSHOT",
    }
)

ALLOWED_EVENT_TYPES: frozenset[str] = frozenset(
    {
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
        "CHATBOT_OOS_QUERY",
        "BACK_IN_STOCK_SUBSCRIPTION",
        "MODEL_COMBO_RENDERED",
        "MODEL_STYLING_SAVED",
        "MODEL_STYLING_PERSONAL_TRYON",
    }
)

_FORBIDDEN_PERSONAL_IMAGE_KEYS: frozenset[str] = frozenset(
    {
        "userimage",
        "userimageurl",
        "userimagedataurl",
        "userphoto",
        "userphotourl",
        "personimage",
        "personimageurl",
        "personimagedataurl",
        "portrait",
        "portraiturl",
        "portraitdataurl",
        "portraitimage",
        "portraitimageurl",
        "selfie",
        "selfieurl",
        "selfiedataurl",
        "faceimage",
        "faceimageurl",
        "personalimage",
        "personalimageurl",
        "personalimagedataurl",
        "personalphoto",
        "personalphotourl",
        "privateimage",
        "privateimageurl",
        "tempimageid",
        "tempimageurl",
        "rawimage",
        "imagebase64",
        "imagedataurl",
        "photo",
        "photourl",
        "photobase64",
        "minioobjectkey",
        "objectkey",
        "resultobjectkey",
        "privatebucket",
    }
)

_FORBIDDEN_VALUE_PATTERNS = re.compile(
    r"data:image/|;base64,|private[-_]?tryon|temp[-_]?user[-_]?image",
    re.IGNORECASE,
)


class ZeroPiiViolationError(ValueError):
    """Raised when a telemetry payload attempts to pass personal image data or private paths."""

    def __init__(self, message: str, *, field: str | None = None) -> None:
        super().__init__(message)
        self.code = "ZERO_PII_PERSONAL_IMAGE_FORBIDDEN"
        self.message = message
        self.field = field


def _normalize_key_token(raw_key: str) -> str:
    return re.sub(r"[^a-z0-9]", "", (raw_key or "").lower())


def assert_zero_pii_payload(payload: Any, *, _path: str = "") -> None:
    """Strictly reject any personal image field or base64/private-bucket value (Zero-PII)."""
    if isinstance(payload, dict):
        for raw_key, value in payload.items():
            key_str = str(raw_key)
            key_path = f"{_path}.{key_str}" if _path else key_str
            norm_key = _normalize_key_token(key_str)
            if norm_key in _FORBIDDEN_PERSONAL_IMAGE_KEYS:
                raise ZeroPiiViolationError(
                    f"Cấm truyền trường ảnh cá nhân '{key_path}' vào kênh tín hiệu nhu cầu Zero-PII.",
                    field=key_path,
                )
            assert_zero_pii_payload(value, _path=key_path)
    elif isinstance(payload, (list, tuple)):
        for idx, item in enumerate(payload):
            assert_zero_pii_payload(item, _path=f"{_path}[{idx}]")
    elif isinstance(payload, str):
        if _FORBIDDEN_VALUE_PATTERNS.search(payload):
            raise ZeroPiiViolationError(
                f"Cấm truyền dữ liệu ảnh cá nhân/private storage trong trường '{_path or 'payload'}' (Zero-PII).",
                field=_path or None,
            )


def resolve_source_channel(
    signal_type: str,
    *,
    session_id: str | None = None,
    explicit_source_channel: str | None = None,
) -> str:
    """Resolve canonical telemetry source channel (`MODEL_STYLING` vs `PRIVATE_TRYON`)."""
    explicit = (explicit_source_channel or "").strip().upper()
    if explicit == MODEL_STYLING_SOURCE_CHANNEL:
        return MODEL_STYLING_SOURCE_CHANNEL
    if (signal_type or "").strip().upper() in MODEL_STYLING_EVENT_TYPES:
        return MODEL_STYLING_SOURCE_CHANNEL
    if (session_id or "").strip().upper().startswith(MODEL_STYLING_SOURCE_CHANNEL):
        return MODEL_STYLING_SOURCE_CHANNEL
    return PRIVATE_TRYON_SOURCE_CHANNEL


@dataclass(frozen=True)
class MarketingPolicyDecision:
    """Pure evaluation result for `TRYON_SCARCITY_2H` remarketing eligibility."""

    allowed: bool
    reasons: tuple[str, ...]
    opt_in_ok: bool
    weekly_cap_ok: bool
    quiet_hours_ok: bool
    stock_scarce_ok: bool
    purchase_ok: bool = True
    campaign_code: str = TRYON_SCARCITY_CAMPAIGN_CODE

    def as_dict(self) -> dict[str, Any]:
        return {
            "allowed": self.allowed,
            "reasons": list(self.reasons),
            "campaignCode": self.campaign_code,
            "checks": {
                "optInOk": self.opt_in_ok,
                "weeklyCapOk": self.weekly_cap_ok,
                "quietHoursOk": self.quiet_hours_ok,
                "stockScarceOk": self.stock_scarce_ok,
                "purchaseOk": self.purchase_ok,
            },
        }


class MarketingPolicyGuard:
    """
    Pure Zero-PII remarketing policy guard for `TRYON_SCARCITY_2H`:
      - `optInRequired`: customer MUST have explicit marketing opt-in
      - `weeklyCap <= 2`: strictly enforces max 2 remarketing messages/week
      - `quietHours 22:00-08:00`: blocks delivery during quiet hours (ICT UTC+7 by default)
      - `1 <= available_qty <= 3`: verifies low-stock scarcity band when stock qty is supplied.
    """

    def __init__(
        self,
        *,
        opt_in_required: bool = True,
        weekly_cap: int = MARKETING_WEEKLY_CAP_DEFAULT,
        quiet_start_hour: int = MARKETING_QUIET_HOURS_START,
        quiet_end_hour: int = MARKETING_QUIET_HOURS_END,
        timezone_offset_hours: int = 7,
        min_scarcity_qty: int = SCARCITY_MIN_AVAILABLE_QTY,
        max_scarcity_qty: int = SCARCITY_MAX_AVAILABLE_QTY,
    ) -> None:
        self.opt_in_required = bool(opt_in_required)
        self.weekly_cap = max(1, min(MARKETING_WEEKLY_CAP_DEFAULT, int(weekly_cap)))
        self.quiet_start_hour = int(quiet_start_hour) % 24
        self.quiet_end_hour = int(quiet_end_hour) % 24
        self.timezone_offset_hours = int(timezone_offset_hours)
        self.min_scarcity_qty = max(1, int(min_scarcity_qty))
        self.max_scarcity_qty = max(self.min_scarcity_qty, int(max_scarcity_qty))

    def is_quiet_hours(self, at_time: datetime) -> bool:
        """Return True if `at_time` falls within `[quiet_start_hour, quiet_end_hour)` local time."""
        if at_time.tzinfo is None:
            local_hour = at_time.hour
        else:
            local_tz = timezone(timedelta(hours=self.timezone_offset_hours))
            local_hour = at_time.astimezone(local_tz).hour
        if self.quiet_start_hour > self.quiet_end_hour:
            return local_hour >= self.quiet_start_hour or local_hour < self.quiet_end_hour
        if self.quiet_start_hour < self.quiet_end_hour:
            return self.quiet_start_hour <= local_hour < self.quiet_end_hour
        return False

    def is_stock_scarce(self, available_qty: int | None) -> bool:
        """Return True when `1 <= available_qty <= 3` (configurable scarcity band)."""
        if available_qty is None:
            return False
        qty = int(available_qty)
        return self.min_scarcity_qty <= qty <= self.max_scarcity_qty

    def evaluate(
        self,
        *,
        opted_in: bool,
        weekly_sent_count: int,
        at_time: datetime,
        available_qty: int | None = None,
        already_purchased: bool = False,
    ) -> MarketingPolicyDecision:
        opt_in_ok = (not self.opt_in_required) or bool(opted_in)
        weekly_cap_ok = max(0, int(weekly_sent_count)) < self.weekly_cap
        quiet_hours_ok = not self.is_quiet_hours(at_time)
        stock_scarce_ok = (
            True if available_qty is None else self.is_stock_scarce(available_qty)
        )
        purchase_ok = not bool(already_purchased)

        reasons: list[str] = []
        if not opt_in_ok:
            reasons.append("OPT_IN_REQUIRED")
        if not weekly_cap_ok:
            reasons.append("WEEKLY_CAP_EXCEEDED")
        if not quiet_hours_ok:
            reasons.append("QUIET_HOURS_ACTIVE")
        if not stock_scarce_ok:
            reasons.append("STOCK_NOT_IN_SCARCITY_BAND")
        if not purchase_ok:
            reasons.append("ALREADY_PURCHASED")

        return MarketingPolicyDecision(
            allowed=len(reasons) == 0,
            reasons=tuple(reasons),
            opt_in_ok=opt_in_ok,
            weekly_cap_ok=weekly_cap_ok,
            quiet_hours_ok=quiet_hours_ok,
            stock_scarce_ok=stock_scarce_ok,
            purchase_ok=purchase_ok,
        )


def evaluate_tryon_scarcity_policy(
    *,
    opted_in: bool,
    weekly_sent_count: int,
    at_time: datetime,
    available_qty: int | None = None,
    already_purchased: bool = False,
    guard: MarketingPolicyGuard | None = None,
) -> MarketingPolicyDecision:
    """Pure function evaluating `TRYON_SCARCITY_2H` policy guard."""
    active_guard = guard or MarketingPolicyGuard()
    return active_guard.evaluate(
        opted_in=opted_in,
        weekly_sent_count=weekly_sent_count,
        at_time=at_time,
        available_qty=available_qty,
        already_purchased=already_purchased,
    )

_PRIORITY_RANK: dict[DemandPriority, int] = {
    "CRITICAL": 4,
    "HIGH": 3,
    "MEDIUM": 2,
    "LOW": 1,
}


def _safe_draft_token(raw: str, max_len: int = 18) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9]+", "", (raw or "").upper())
    return (cleaned[:max_len] or "SPU")


def compute_demand_recommendation(
    *,
    tryon_count: int,
    stock_qty: int,
    live_video_hotswaps: int = 0,
    live_video_snapshots: int = 0,
    model_styling_demand_count: int = 0,
) -> tuple[float, int, DemandPriority]:
    """Compute `(demandRatio, recommendedQty, priority)` for NHAP_AI replenishment HITL proposals.

    Live Video Snapshots (`LIVE_VIDEO_SNAPSHOT`) carry extra high-intent commercial weight (+1)
    on top of total try-on trials (including `LIVE_VIDEO_HOTSWAP`), and Model Styling Studio
    demand (`MODEL_COMBO_RENDERED` / `MODEL_STYLING_SAVED` / `MODEL_STYLING_PERSONAL_TRYON`)
    further signals high outfit-curation demand.
    """
    safe_tryon = max(0, int(tryon_count))
    safe_stock = max(0, int(stock_qty))
    safe_hotswaps = max(0, int(live_video_hotswaps))
    safe_snapshots = max(0, int(live_video_snapshots))
    safe_model_styling = max(0, int(model_styling_demand_count))
    # Weighted commercial demand: every saved Live Video look adds +1 intent weight
    effective_demand = safe_tryon + safe_snapshots
    demand_ratio = round(float(effective_demand) / float(max(1, safe_stock)), 2)

    if demand_ratio >= 5.0 or (effective_demand >= 15 and safe_stock <= 3):
        priority: DemandPriority = "CRITICAL"
    elif (
        demand_ratio >= 2.5
        or (effective_demand >= 10 and safe_stock <= 6)
        or (safe_snapshots >= 3 and safe_stock <= 5)
        or (safe_model_styling >= 5 and safe_stock <= 5)
    ):
        priority = "HIGH"
    elif demand_ratio >= 1.2 or safe_stock <= 5 or safe_hotswaps >= 5 or safe_model_styling >= 3:
        priority = "MEDIUM"
    else:
        priority = "LOW"

    if priority in ("CRITICAL", "HIGH"):
        target_stock = max(safe_stock + 10, int(math.ceil(effective_demand * 1.5)))
        recommended_qty = max(10, target_stock - safe_stock)
    elif priority == "MEDIUM":
        target_stock = int(math.ceil(effective_demand * 1.1))
        recommended_qty = max(5, target_stock - safe_stock) if target_stock > safe_stock else 5
    else:
        recommended_qty = 0

    return demand_ratio, recommended_qty, priority


def compute_tryon_velocity_multiplier(
    *,
    tryon_count_7d: int,
    tryon_to_cart_rate_pct: float = 0.0,
    tryon_to_order_rate_pct: float = 0.0,
    live_video_snapshots: int = 0,
    unmet_demand_count: int = 0,
    model_styling_demand_count: int = 0,
) -> float:
    """Compute bounded Try-On & unmet-demand velocity multiplier in [1.0, 1.8].

    Strictly Zero-PII: consumes only aggregate SKU-level event counts and conversion rates.
    """
    safe_tryon_7d = max(0, int(tryon_count_7d))
    safe_atc_pct = max(0.0, min(100.0, float(tryon_to_cart_rate_pct)))
    safe_order_pct = max(0.0, min(100.0, float(tryon_to_order_rate_pct)))
    safe_snapshots = max(0, int(live_video_snapshots))
    safe_unmet = max(0, int(unmet_demand_count))
    safe_model_styling = max(0, int(model_styling_demand_count))

    # 1. Try-on volume intensity boost (saturates cleanly with log1p; up to +0.35).
    #    High-tryon / low-conversion SKUs are dampened so fit/UX issues do not over-order.
    raw_volume_boost = min(0.35, 0.085 * math.log1p(safe_tryon_7d + safe_snapshots))
    if (
        safe_atc_pct >= 10.0
        or safe_order_pct > 0.0
        or safe_snapshots >= 2
        or safe_model_styling >= 2
    ):
        volume_boost = raw_volume_boost
    elif safe_tryon_7d > 0:
        volume_boost = raw_volume_boost * 0.35
    else:
        volume_boost = 0.0

    # 2. Funnel conversion quality boost: Try-On -> Cart & Try-On -> Order (up to +0.30).
    conversion_boost = 0.0
    if safe_tryon_7d > 0 or safe_snapshots > 0 or safe_model_styling > 0:
        conversion_boost = min(
            0.30,
            (safe_atc_pct / 100.0) * 0.22 + (safe_order_pct / 100.0) * 0.35,
        )

    # 3. Model Styling curated outfit intent boost (up to +0.15 when model_styling_demand_count > 0).
    model_styling_boost = (
        min(0.15, 0.045 * math.log1p(safe_model_styling))
        if safe_model_styling > 0
        else 0.0
    )

    # 4. Unmet demand boost from Chatbot OOS queries & back_in_stock_subscriptions (up to +0.25).
    unmet_boost = min(0.25, 0.065 * math.log1p(safe_unmet))

    raw_multiplier = 1.0 + volume_boost + conversion_boost + model_styling_boost + unmet_boost
    bounded = max(
        MIN_TRYON_VELOCITY_MULTIPLIER,
        min(MAX_TRYON_VELOCITY_MULTIPLIER, raw_multiplier),
    )
    return round(bounded, 3)


def compute_demand_recommendation_v2(
    *,
    available_qty: int,
    sales_7d: int = 0,
    sales_14d: int = 0,
    sales_30d: int = 0,
    sigma_daily_demand: float | None = None,
    lead_time_days: int = 7,
    target_cover_days: int = 21,
    z_score: float = 1.65,
    in_transit_qty: int = 0,
    open_po_qty: int = 0,
    tryon_count_7d: int = 0,
    add_to_cart_count_7d: int = 0,
    order_after_tryon_count_7d: int = 0,
    live_video_hotswaps: int = 0,
    live_video_snapshots: int = 0,
    chatbot_oos_queries: int = 0,
    back_in_stock_subscriptions: int = 0,
    moq: int = 1,
    gmroi: float | None = None,
    str_pct: float | None = None,
) -> dict[str, Any]:
    """Compute Stage 9B NHAP_AI_V2 quantitative replenishment intelligence (Zero-PII).

    Combines:
      1. Recency-weighted 7 / 14 / 30-day net sales velocity & daily demand sigma.
      2. Reorder Point (ROP = avg_daily * lead_time + z * sigma * sqrt(lead_time))
         and Days of Inventory (DOI).
      3. Try-On funnel intensity & conversion multiplier (`tryonVelocityMultiplier` in [1.0, 1.8]).
      4. Unmet demand from Chatbot OOS queries & `back_in_stock_subscriptions` (`unmetDemandCount`).
      5. MOQ floor and capital-priority flag (`gmroi >= 2.5` & `str_pct > 70`).
    """
    safe_avail = max(0, int(available_qty))
    safe_in_transit = max(0, int(in_transit_qty))
    safe_open_po = max(0, int(open_po_qty))
    safe_lead = max(1, int(lead_time_days))
    safe_cover_days = max(1, int(target_cover_days))
    safe_moq = max(1, int(moq))
    safe_z = max(0.0, float(z_score))

    v7 = max(0, int(sales_7d)) / 7.0
    v14 = max(0, int(sales_14d)) / 14.0
    v30 = max(0, int(sales_30d)) / 30.0
    weighted_daily_sales = 0.50 * v7 + 0.30 * v14 + 0.20 * v30

    if sigma_daily_demand is not None:
        sigma = max(0.0, float(sigma_daily_demand))
    else:
        mean_v = (v7 + v14 + v30) / 3.0
        variance = ((v7 - mean_v) ** 2 + (v14 - mean_v) ** 2 + (v30 - mean_v) ** 2) / 3.0
        sigma = max(math.sqrt(variance), weighted_daily_sales * 0.25)

    safe_tryon_7d = max(0, int(tryon_count_7d)) + max(0, int(live_video_hotswaps))
    safe_atc_7d = max(0, int(add_to_cart_count_7d))
    safe_order_7d = max(0, int(order_after_tryon_count_7d))
    safe_snapshots = max(0, int(live_video_snapshots))

    tryon_to_cart_rate_pct = (
        round(min(100.0, (safe_atc_7d / safe_tryon_7d) * 100.0), 2)
        if safe_tryon_7d > 0
        else 0.0
    )
    tryon_to_order_rate_pct = (
        round(min(100.0, (safe_order_7d / safe_tryon_7d) * 100.0), 2)
        if safe_tryon_7d > 0
        else 0.0
    )
    unmet_demand_count = max(0, int(chatbot_oos_queries)) + max(
        0, int(back_in_stock_subscriptions)
    )

    tryon_velocity_multiplier = compute_tryon_velocity_multiplier(
        tryon_count_7d=safe_tryon_7d,
        tryon_to_cart_rate_pct=tryon_to_cart_rate_pct,
        tryon_to_order_rate_pct=tryon_to_order_rate_pct,
        live_video_snapshots=safe_snapshots,
        unmet_demand_count=unmet_demand_count,
    )

    safety_stock = max(0.0, safe_z * sigma * math.sqrt(float(safe_lead)))
    rop_units = int(round(weighted_daily_sales * float(safe_lead) + safety_stock))
    target_cover_demand = weighted_daily_sales * float(safe_cover_days)
    net_supply = safe_avail + safe_in_transit + safe_open_po
    base_need = (float(rop_units) + target_cover_demand) - float(net_supply)

    if base_need > 0.0:
        adjusted_need = base_need * tryon_velocity_multiplier + math.ceil(
            unmet_demand_count * 0.5
        )
    elif unmet_demand_count > 0 and safe_avail <= rop_units:
        adjusted_need = float(math.ceil(unmet_demand_count * tryon_velocity_multiplier))
    elif weighted_daily_sales <= 0.0 and safe_tryon_7d >= 5 and safe_avail <= 5:
        adjusted_need = max(
            0.0,
            math.ceil((safe_tryon_7d + safe_snapshots) * 0.6 * tryon_velocity_multiplier)
            - float(net_supply),
        )
    else:
        adjusted_need = 0.0

    recommended_qty = (
        max(safe_moq, int(math.ceil(adjusted_need))) if adjusted_need > 0.0 else 0
    )
    doi_days = (
        round(float(safe_avail) / weighted_daily_sales, 1)
        if weighted_daily_sales > 0.0
        else None
    )
    below_rop = safe_avail <= rop_units
    capital_priority = bool(
        gmroi is not None
        and float(gmroi) >= 2.5
        and (str_pct is None or float(str_pct) > 70.0)
    )

    if (
        (below_rop and doi_days is not None and doi_days <= float(safe_lead))
        or (safe_avail <= 3 and (safe_tryon_7d >= 10 or unmet_demand_count >= 5))
        or (below_rop and capital_priority)
    ):
        priority: DemandPriority = "CRITICAL"
    elif below_rop or (
        recommended_qty > 0
        and (
            tryon_velocity_multiplier >= 1.35
            or unmet_demand_count >= 3
            or capital_priority
        )
    ):
        priority = "HIGH"
    elif recommended_qty > 0:
        priority = "MEDIUM"
    else:
        priority = "LOW"

    return {
        "modelVersion": MODEL_VERSION_V2,
        "velocityDaily7d": round(v7, 3),
        "velocityDaily14d": round(v14, 3),
        "velocityDaily30d": round(v30, 3),
        "weightedDailySales": round(weighted_daily_sales, 3),
        "sigmaDailyDemand": round(sigma, 3),
        "safetyStockUnits": int(round(safety_stock)),
        "ropUnits": rop_units,
        "doiDays": doi_days,
        "leadTimeDays": safe_lead,
        "targetCoverDemand": round(target_cover_demand, 2),
        "baseNeed": round(base_need, 2),
        "tryonCount7d": safe_tryon_7d,
        "tryonToCartRatePct": tryon_to_cart_rate_pct,
        "tryonToOrderRatePct": tryon_to_order_rate_pct,
        "unmetDemandCount": unmet_demand_count,
        "tryonVelocityMultiplier": tryon_velocity_multiplier,
        "belowRop": below_rop,
        "capitalPriority": capital_priority,
        "recommendedQty": recommended_qty,
        "priority": priority,
    }


def _is_within_cutoff(raw_ts: Any, cutoff: datetime) -> bool:
    if raw_ts is None:
        return True
    if isinstance(raw_ts, datetime):
        ts = raw_ts if raw_ts.tzinfo is not None else raw_ts.replace(tzinfo=timezone.utc)
        return ts >= cutoff
    if isinstance(raw_ts, str):
        try:
            parsed = datetime.fromisoformat(raw_ts.replace("Z", "+00:00"))
            ts = parsed if parsed.tzinfo is not None else parsed.replace(tzinfo=timezone.utc)
            return ts >= cutoff
        except ValueError:
            return True
    return True


class DemandSignalService:
    """
    Stage 4 Try-On Demand Signal Aggregator (`TryOnDemandEvent -> Admin MCP Copilot NHAP_AI`):
      - Records real-time try-on demand events into an in-memory ring buffer + optional Redis ring
        (alongside PostgreSQL/SQLite `tryon_demand_events`).
      - Cross-checks live product titles/colors (`catalog-lookbook:4002`) & available stock
        (`inventory:4004`), falling back strictly to real event metadata and honest 0 stock
        when upstream services are empty or offline.
      - Emits canonical `NHAP_AI` replenishment proposals for Admin HITL approval.
    """

    def __init__(
        self,
        *,
        db: TryOnDatabase,
        cache_quota: TryOnCacheQuota | None = None,
        catalog_url: str = "http://127.0.0.1:4002",
        inventory_url: str = "http://127.0.0.1:4004",
        internal_secret: str | None = None,
        ring_capacity: int = 500,
    ) -> None:
        self.db = db
        self.cache_quota = cache_quota
        self.catalog_url = catalog_url.rstrip("/")
        self.inventory_url = inventory_url.rstrip("/")
        if internal_secret is None:
            from app.config import get_settings

            resolved_secret = (get_settings().internal_service_secret or "").strip()
        else:
            resolved_secret = (internal_secret or "").strip()
        self.internal_secret = resolved_secret
        self._ring: deque[dict[str, Any]] = deque(maxlen=max(50, int(ring_capacity)))
        self._meta_cache_ts: float = 0.0
        self._meta_cache: tuple[dict[str, dict[str, Any]], dict[str, dict[str, Any]], bool] | None = None
        self._max_dedupe_entries: int = 2048
        self._model_styling_dedupe_ts: OrderedDict[tuple[str, str, str], datetime] = OrderedDict()

    async def record_event(
        self,
        *,
        spu_id: str,
        sku_id: str | None = None,
        sku_code: str | None = None,
        color_name: str | None = None,
        size: str | None = None,
        signal_type: str = "TRYON_COMPLETED",
        session_id: str | None = None,
        user_id: str | None = None,
        event_id: str | None = None,
        source_channel: str | None = None,
        metadata: dict[str, Any] | None = None,
        created_at: datetime | None = None,
    ) -> dict[str, Any]:
        """Record a strictly Zero-PII try-on demand event in the ring buffer (and Redis if online)."""
        # Hard Zero-PII Invariant: never persist userId/sessionId into ring buffer or Redis!
        resolved_channel = resolve_source_channel(
            signal_type,
            session_id=session_id,
            explicit_source_channel=source_channel,
        )
        del session_id, user_id
        safe_meta: dict[str, Any] = {"source_channel": resolved_channel}
        if isinstance(metadata, dict):
            assert_zero_pii_payload(metadata)
            for mk, mv in metadata.items():
                if mk in ("studioModelId", "comboHash", "source_channel") and mv is not None:
                    safe_meta[mk] = str(mv).strip()
        ts = created_at or utcnow()
        if ts.tzinfo is None:
            ts = ts.replace(tzinfo=timezone.utc)
        ev: dict[str, Any] = {
            "id": event_id or str(uuid4()),
            "productId": spu_id.strip(),
            "skuId": sku_id.strip() if sku_id else None,
            "skuCode": sku_code.strip() if sku_code else None,
            "colorName": color_name.strip() if color_name else None,
            "sizeCode": (size or "M").strip().upper(),
            "signalType": signal_type.strip().upper(),
            "sourceChannel": resolved_channel,
            "metadata": safe_meta,
            "createdAt": ts.isoformat(),
        }
        self._ring.append(ev)

        if self.cache_quota is not None:
            try:
                redis_client = await self.cache_quota._get_redis()
                if redis_client is not None:
                    await redis_client.lpush(DEMAND_RING_REDIS_KEY, json.dumps(ev))
                    await redis_client.ltrim(DEMAND_RING_REDIS_KEY, 0, 499)
                    await redis_client.expire(DEMAND_RING_REDIS_KEY, 86400 * 14)
            except Exception:
                pass
        return ev

    async def record_model_styling_demand_events(
        self,
        *,
        user_id: str | None,
        event_type: str,
        product_ids: Sequence[str],
        sku_ids: Sequence[str | None] | None = None,
        sku_codes: Sequence[str | None] | None = None,
        size_codes: Sequence[str | None] | None = None,
        source_channel: str = MODEL_STYLING_SOURCE_CHANNEL,
        studio_model_id: str | None = None,
        combo_hash: str | None = None,
        session_id: str | None = None,
        dedupe_window_seconds: int = MODEL_STYLING_DEDUPE_WINDOW_SECONDS,
        now: datetime | None = None,
    ) -> dict[str, Any]:
        """
        Persist strictly Zero-PII Model Styling Studio demand events with 10-minute anti-spam
        deduplication per `(user_id, product_id, event_type)` and `source_channel = 'MODEL_STYLING'`.
        """
        norm_event = (event_type or "").strip().upper()
        if norm_event not in MODEL_STYLING_EVENT_TYPES:
            raise ValueError(
                f"Unsupported model styling demand eventType: {event_type!r}. "
                f"Allowed: {sorted(MODEL_STYLING_EVENT_TYPES)}"
            )

        assert_zero_pii_payload(
            {
                "eventType": norm_event,
                "sourceChannel": source_channel,
                "productIds": list(product_ids or ()),
                "skuIds": list(sku_ids or ()),
                "skuCodes": list(sku_codes or ()),
                "sizeCodes": list(size_codes or ()),
                "studioModelId": studio_model_id,
                "comboHash": combo_hash,
            }
        )

        norm_user = (user_id or "").strip() or None
        clean_model_id = (studio_model_id or "").strip() or None
        clean_combo_hash = (combo_hash or "").strip() or None
        resolved_channel = MODEL_STYLING_SOURCE_CHANNEL
        dedupe_secs = max(0, int(dedupe_window_seconds))
        current_now = now or utcnow()
        if current_now.tzinfo is None:
            current_now = current_now.replace(tzinfo=timezone.utc)

        if session_id and session_id.strip():
            resolved_session_id = session_id.strip()[:64]
        elif clean_combo_hash:
            resolved_session_id = f"{MODEL_STYLING_SOURCE_CHANNEL}:{clean_combo_hash[:48]}"
        elif clean_model_id:
            resolved_session_id = f"{MODEL_STYLING_SOURCE_CHANNEL}:{clean_model_id[:48]}"
        else:
            resolved_session_id = MODEL_STYLING_SOURCE_CHANNEL

        entries: list[tuple[str, str | None, str | None, str | None]] = []
        for idx, raw_pid in enumerate(product_ids or ()):
            pid = str(raw_pid or "").strip()
            if not pid:
                continue
            sid = (
                str(sku_ids[idx]).strip()
                if sku_ids is not None and idx < len(sku_ids) and sku_ids[idx]
                else None
            )
            scode = (
                str(sku_codes[idx]).strip().upper()
                if sku_codes is not None and idx < len(sku_codes) and sku_codes[idx]
                else None
            )
            sz = (
                str(size_codes[idx]).strip().upper()
                if size_codes is not None and idx < len(size_codes) and size_codes[idx]
                else None
            )
            entries.append((pid, sid, scode, sz))

        if not entries:
            return {
                "recorded": 0,
                "skippedDuplicates": 0,
                "sourceChannel": resolved_channel,
                "eventType": norm_event,
                "dedupeWindowSeconds": dedupe_secs,
                "eventIds": [],
                "metadata": {"source_channel": resolved_channel},
            }

        unique_pids = sorted({e[0] for e in entries})
        dedupe_cutoff = current_now - timedelta(seconds=dedupe_secs)
        recent_pids_in_db: set[str] = set()

        if dedupe_secs > 0 and norm_user:
            try:
                async with self.db.session() as db_sess:
                    recent_rows = (
                        await db_sess.execute(
                            select(TryOnDemandEvent.product_id).where(
                                TryOnDemandEvent.user_id == norm_user,
                                TryOnDemandEvent.signal_type == norm_event,
                                TryOnDemandEvent.product_id.in_(unique_pids),
                                TryOnDemandEvent.created_at >= dedupe_cutoff,
                                TryOnDemandEvent.created_at <= current_now + timedelta(seconds=5),
                            )
                        )
                    ).scalars().all()
                recent_pids_in_db = {str(p).strip() for p in recent_rows if p}
            except Exception as exc:
                logger.warning(
                    "Failed querying model-styling dedupe window for user=%s: %s",
                    norm_user,
                    exc,
                )

        rows_to_insert: list[TryOnDemandEvent] = []
        skipped_duplicates = 0
        seen_in_batch: set[str] = set()

        for pid, sid, scode, sz in entries:
            if pid in seen_in_batch:
                skipped_duplicates += 1
                continue
            seen_in_batch.add(pid)

            if dedupe_secs > 0 and norm_user:
                expired_keys = [
                    k
                    for k, ts_val in self._model_styling_dedupe_ts.items()
                    if (current_now - ts_val).total_seconds() >= dedupe_secs
                ]
                for exp_k in expired_keys:
                    self._model_styling_dedupe_ts.pop(exp_k, None)

                dedupe_key = (norm_user, pid, norm_event)
                last_mem_ts = self._model_styling_dedupe_ts.get(dedupe_key)
                in_mem_dup = (
                    last_mem_ts is not None
                    and last_mem_ts <= current_now + timedelta(seconds=5)
                    and (current_now - last_mem_ts).total_seconds() < dedupe_secs
                )
                if pid in recent_pids_in_db or in_mem_dup:
                    skipped_duplicates += 1
                    continue
                self._model_styling_dedupe_ts[dedupe_key] = current_now
                self._model_styling_dedupe_ts.move_to_end(dedupe_key)
                while len(self._model_styling_dedupe_ts) > self._max_dedupe_entries:
                    self._model_styling_dedupe_ts.popitem(last=False)

            rows_to_insert.append(
                TryOnDemandEvent(
                    id=str(uuid4()),
                    product_id=pid,
                    sku_id=sid,
                    sku_code=scode,
                    size_code=sz,
                    session_id=resolved_session_id,
                    user_id=norm_user,
                    signal_type=norm_event,
                    created_at=current_now,
                )
            )

        if rows_to_insert:
            async with self.db.session() as db_sess:
                db_sess.add_all(rows_to_insert)
                await db_sess.commit()

        event_meta: dict[str, Any] = {"source_channel": resolved_channel}
        if clean_model_id:
            event_meta["studioModelId"] = clean_model_id
        if clean_combo_hash:
            event_meta["comboHash"] = clean_combo_hash

        for row in rows_to_insert:
            try:
                await self.record_event(
                    event_id=row.id,
                    spu_id=row.product_id,
                    sku_id=row.sku_id,
                    sku_code=row.sku_code,
                    size=row.size_code,
                    signal_type=row.signal_type,
                    source_channel=resolved_channel,
                    metadata=event_meta,
                    created_at=current_now,
                )
            except Exception:
                pass

        return {
            "recorded": len(rows_to_insert),
            "skippedDuplicates": skipped_duplicates,
            "sourceChannel": resolved_channel,
            "eventType": norm_event,
            "dedupeWindowSeconds": dedupe_secs,
            "eventIds": [r.id for r in rows_to_insert],
            "metadata": event_meta,
        }

    async def get_scarcity_candidates(
        self,
        *,
        min_age_minutes: int = SCARCITY_MIN_AGE_MINUTES_DEFAULT,
        max_age_hours: int = SCARCITY_MAX_AGE_HOURS_DEFAULT,
        limit: int = 100,
        source_channels: Sequence[str] | None = None,
        now: datetime | None = None,
    ) -> dict[str, Any]:
        """
        Return strictly Zero-PII `TRYON_SCARCITY_2H` remarketing candidates for `notify-review`:
        users who engaged via `MODEL_STYLING` or `PRIVATE_TRYON` at least `min_age_minutes` ago
        (default 120m = 2h), have not yet purchased that product, with ZERO personal image data.
        """
        current_now = now or utcnow()
        if current_now.tzinfo is None:
            current_now = current_now.replace(tzinfo=timezone.utc)
        safe_min_age = max(0, int(min_age_minutes))
        safe_max_hours = max(1, int(max_age_hours))
        safe_limit = max(1, min(500, int(limit)))

        upper_cutoff = current_now - timedelta(minutes=safe_min_age)
        lower_cutoff = current_now - timedelta(hours=safe_max_hours)

        allowed_channels = (
            {str(ch).strip().upper() for ch in source_channels if str(ch).strip()}
            if source_channels
            else {MODEL_STYLING_SOURCE_CHANNEL, PRIVATE_TRYON_SOURCE_CHANNEL}
        )
        candidate_signal_types = list(
            MODEL_STYLING_EVENT_TYPES | PRIVATE_TRYON_SCARCITY_EVENT_TYPES
        )

        purchased_latest: dict[tuple[str, str], datetime] = {}
        rows: list[TryOnDemandEvent] = []
        try:
            async with self.db.session() as db_sess:
                rows = list(
                    (
                        await db_sess.execute(
                            select(TryOnDemandEvent)
                            .where(
                                TryOnDemandEvent.user_id.is_not(None),
                                TryOnDemandEvent.user_id != "",
                                TryOnDemandEvent.created_at >= lower_cutoff,
                                TryOnDemandEvent.created_at <= upper_cutoff,
                                TryOnDemandEvent.signal_type.in_(candidate_signal_types),
                            )
                            .order_by(TryOnDemandEvent.created_at.desc())
                        )
                    )
                    .scalars()
                    .all()
                )
                purchase_rows = (
                    await db_sess.execute(
                        select(TryOnDemandEvent).where(
                            TryOnDemandEvent.user_id.is_not(None),
                            TryOnDemandEvent.user_id != "",
                            TryOnDemandEvent.created_at >= lower_cutoff,
                            TryOnDemandEvent.signal_type.in_(
                                ["PURCHASE_AFTER_TRYON", "MUA_SAU_THU"]
                            ),
                        )
                    )
                ).scalars().all()
            for pr in purchase_rows:
                if not pr.user_id or not pr.product_id:
                    continue
                pts = (
                    pr.created_at
                    if pr.created_at.tzinfo is not None
                    else pr.created_at.replace(tzinfo=timezone.utc)
                )
                pkey = (pr.user_id.strip(), pr.product_id.strip())
                prev = purchased_latest.get(pkey)
                if prev is None or pts > prev:
                    purchased_latest[pkey] = pts
        except Exception as exc:
            logger.warning("Failed reading TRYON_SCARCITY_2H candidates from DB: %s", exc)

        seen_pairs: set[tuple[str, str]] = set()
        candidates: list[dict[str, Any]] = []
        for row in rows:
            uid = (row.user_id or "").strip()
            pid = (row.product_id or "").strip()
            if not uid or not pid:
                continue
            channel = resolve_source_channel(
                row.signal_type,
                session_id=row.session_id,
            )
            if channel not in allowed_channels:
                continue
            pair = (uid, pid)
            if pair in seen_pairs:
                continue
            ev_ts = (
                row.created_at
                if row.created_at.tzinfo is not None
                else row.created_at.replace(tzinfo=timezone.utc)
            )
            purchased_at = purchased_latest.get(pair)
            if purchased_at is not None and purchased_at >= ev_ts:
                continue

            seen_pairs.add(pair)
            candidate: dict[str, Any] = {
                "userId": uid,
                "productId": pid,
                "sourceChannel": channel,
                "eventType": row.signal_type,
                "lastEventAt": ev_ts.isoformat(),
            }
            if row.sku_id and row.sku_id.strip():
                candidate["skuId"] = row.sku_id.strip()
            candidates.append(candidate)
            if len(candidates) >= safe_limit:
                break

        return {
            "ok": True,
            "campaignCode": TRYON_SCARCITY_CAMPAIGN_CODE,
            "minAgeMinutes": safe_min_age,
            "generatedAt": current_now.isoformat(),
            "policy": {
                "optInRequired": True,
                "weeklyCap": MARKETING_WEEKLY_CAP_DEFAULT,
                "quietHours": {
                    "start": f"{MARKETING_QUIET_HOURS_START:02d}:00",
                    "end": f"{MARKETING_QUIET_HOURS_END:02d}:00",
                },
                "scarcityStockRange": {
                    "minAvailableQty": SCARCITY_MIN_AVAILABLE_QTY,
                    "maxAvailableQty": SCARCITY_MAX_AVAILABLE_QTY,
                },
            },
            "total": len(candidates),
            "candidates": candidates,
        }

    async def _fetch_catalog_and_stock_maps(
        self,
    ) -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, Any]], bool]:
        """
        Return `(by_product_id, by_sku_code, live_catalog_reachable)`.
        Cached for 20s so Admin Copilot polling stays sub-50ms.
        """
        now = time.monotonic()
        if self._meta_cache is not None and (now - self._meta_cache_ts) < 20.0:
            return self._meta_cache

        by_product: dict[str, dict[str, Any]] = {}
        by_sku: dict[str, dict[str, Any]] = {}
        live_catalog = False

        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(1.5, connect=0.8)) as client:
                cat_resp = await client.get(
                    f"{self.catalog_url}/v1/catalog/products",
                    params={"pageSize": 80},
                )
            if cat_resp.status_code == 200:
                live_catalog = True
                payload = cat_resp.json()
                data = payload.get("data") if isinstance(payload, dict) else None
                items = (
                    data.get("items", [])
                    if isinstance(data, dict)
                    else (data if isinstance(data, list) else [])
                )
                for prod in items:
                    if not isinstance(prod, dict):
                        continue
                    pid = str(prod.get("id") or prod.get("spuId") or "").strip()
                    title = str(prod.get("title") or prod.get("name") or "").strip()
                    if not pid:
                        continue
                    variants = prod.get("variants") if isinstance(prod.get("variants"), list) else []
                    first_color = ""
                    if variants and isinstance(variants[0], dict):
                        first_color = str(variants[0].get("colorName") or "").strip()
                    by_product[pid] = {
                        "title": title or pid,
                        "colorName": first_color,
                        "defaultStock": 0,
                    }
                    for var in variants:
                        if not isinstance(var, dict):
                            continue
                        var_color = str(var.get("colorName") or first_color).strip()
                        skus = var.get("skus") if isinstance(var.get("skus"), list) else []
                        for sku in skus:
                            if not isinstance(sku, dict):
                                continue
                            sc = str(sku.get("skuCode") or sku.get("code") or "").strip().upper()
                            if not sc:
                                continue
                            stock_val = sku.get("availableQty", sku.get("stockQty"))
                            by_sku[sc] = {
                                "skuId": str(sku.get("id") or ""),
                                "title": title or pid,
                                "colorName": var_color,
                                "size": str(sku.get("sizeCode") or sku.get("size") or "M").strip().upper(),
                                "stockQty": (
                                    max(0, int(stock_val))
                                    if stock_val is not None
                                    else 0
                                ),
                            }
        except Exception:
            pass

        # Best-effort live inventory stock check from inventory (:4004)
        try:
            inv_headers: dict[str, str] = {}
            if self.internal_secret:
                inv_headers["x-internal-secret"] = self.internal_secret
            async with httpx.AsyncClient(timeout=httpx.Timeout(1.2, connect=0.6)) as client:
                inv_resp = await client.get(
                    f"{self.inventory_url}/v1/inventory/low-stock",
                    params={"threshold": 100},
                    headers=inv_headers,
                )
            if inv_resp.status_code == 200:
                inv_payload = inv_resp.json()
                inv_data = inv_payload.get("data") if isinstance(inv_payload, dict) else None
                inv_items = (
                    inv_data.get("items", [])
                    if isinstance(inv_data, dict)
                    else (inv_data if isinstance(inv_data, list) else [])
                )
                for row in inv_items:
                    if not isinstance(row, dict):
                        continue
                    sc = str(row.get("skuCode") or row.get("sku_code") or "").strip().upper()
                    if not sc:
                        continue
                    qty = row.get("availableQty", row.get("available_qty", row.get("stockQty")))
                    if qty is not None:
                        existing = by_sku.get(sc, {})
                        existing["stockQty"] = max(0, int(qty))
                        if row.get("sizeCode") or row.get("size"):
                            existing["size"] = str(row.get("sizeCode") or row.get("size")).upper()
                        by_sku[sc] = existing
        except Exception:
            pass

        self._meta_cache = (by_product, by_sku, live_catalog)
        self._meta_cache_ts = time.monotonic()
        return by_product, by_sku, live_catalog

    async def get_demand_signals(
        self,
        *,
        period_days: int = 14,
        limit: int = 20,
        min_tryon_count: int = 1,
    ) -> dict[str, Any]:
        """Aggregate TryOnDemandEvent + ring buffer + catalog stock -> NHAP_AI signals."""
        now = utcnow()
        cutoff = now - timedelta(days=max(1, int(period_days)))
        cutoff_7d = now - timedelta(days=7)
        today_stamp = now.strftime("%Y%m%d")

        eligible_signals = set(ALLOWED_EVENT_TYPES)

        seen_ids: set[str] = set()
        raw_events: list[dict[str, Any]] = []

        # 1. Load persistent TryOnDemandEvent rows from isolated tryon_db (strictly Zero-PII)
        try:
            async with self.db.session() as db_sess:
                rows = (
                    await db_sess.execute(
                        select(TryOnDemandEvent).where(
                            TryOnDemandEvent.created_at >= cutoff,
                            TryOnDemandEvent.signal_type.in_(list(eligible_signals)),
                        )
                    )
                ).scalars().all()
            for r in rows:
                seen_ids.add(r.id)
                raw_events.append(
                    {
                        "id": r.id,
                        "productId": r.product_id,
                        "skuId": r.sku_id,
                        "skuCode": r.sku_code,
                        "colorName": None,
                        "sizeCode": r.size_code,
                        "signalType": r.signal_type,
                        "createdAt": r.created_at,
                    }
                )
        except Exception as exc:
            logger.warning("Failed reading tryon_demand_events from DB: %s", exc)

        # 2. Merge in-memory ring buffer events (deduplicated by id, strictly Zero-PII)
        for ev in list(self._ring):
            ev_id = str(ev.get("id") or "")
            if ev_id and ev_id in seen_ids:
                continue
            if str(ev.get("signalType") or "").upper() not in eligible_signals:
                continue
            if not _is_within_cutoff(ev.get("createdAt"), cutoff):
                continue
            if ev_id:
                seen_ids.add(ev_id)
            raw_events.append(
                {
                    "id": ev_id,
                    "productId": ev.get("productId"),
                    "skuId": ev.get("skuId"),
                    "skuCode": ev.get("skuCode"),
                    "colorName": ev.get("colorName"),
                    "sizeCode": ev.get("sizeCode"),
                    "signalType": ev.get("signalType"),
                    "createdAt": ev.get("createdAt"),
                }
            )

        by_product, by_sku, live_catalog = await self._fetch_catalog_and_stock_maps()

        total_live_hotswaps = 0
        total_live_snapshots = 0
        grouped: dict[tuple[str, str, str], dict[str, Any]] = {}
        for ev in raw_events:
            spu_id = str(ev.get("productId") or "").strip()
            if not spu_id:
                continue
            size = str(ev.get("sizeCode") or "M").strip().upper() or "M"
            raw_sku = str(ev.get("skuCode") or "").strip().upper()
            if not raw_sku:
                raw_sku = f"AT-{_safe_draft_token(spu_id, 6)}-{size}"

            key = (spu_id, raw_sku, size)
            bucket = grouped.get(key)
            if bucket is None:
                sku_meta = by_sku.get(raw_sku, {})
                prod_meta = by_product.get(spu_id, {})
                title = str(
                    sku_meta.get("title")
                    or prod_meta.get("title")
                    or f"SKU {raw_sku}"
                )
                color_name = str(
                    ev.get("colorName")
                    or sku_meta.get("colorName")
                    or prod_meta.get("colorName")
                    or "Không xác định"
                )
                raw_stock = sku_meta.get("stockQty")
                if raw_stock is None:
                    raw_stock = prod_meta.get("defaultStock")
                stock_qty = max(0, int(raw_stock)) if raw_stock is not None else 0
                bucket = {
                    "spuId": spu_id,
                    "title": title,
                    "skuCode": raw_sku,
                    "colorName": color_name,
                    "size": size,
                    "tryonCount": 0,
                    "tryonCount7d": 0,
                    "modelStylingDemandCount": 0,
                    "addToCartCount": 0,
                    "orderCount": 0,
                    "unmetDemandCount": 0,
                    "liveVideoHotSwaps": 0,
                    "liveVideoSnapshots": 0,
                    "stockQty": max(0, stock_qty),
                }
                grouped[key] = bucket

            sig = str(ev.get("signalType") or "").upper()
            within_7d = _is_within_cutoff(ev.get("createdAt"), cutoff_7d)
            # Count actual try-on sessions/completions and Live Video PiP / Modal engagement
            if sig == "LIVE_VIDEO_HOTSWAP":
                bucket["tryonCount"] += 1
                if within_7d:
                    bucket["tryonCount7d"] += 1
                bucket["liveVideoHotSwaps"] += 1
                total_live_hotswaps += 1
            elif sig == "LIVE_VIDEO_SNAPSHOT":
                bucket["tryonCount"] += 1
                if within_7d:
                    bucket["tryonCount7d"] += 1
                bucket["liveVideoSnapshots"] += 1
                total_live_snapshots += 1
            elif sig in MODEL_STYLING_EVENT_TYPES:
                bucket["tryonCount"] += 1
                if within_7d:
                    bucket["tryonCount7d"] += 1
                bucket["modelStylingDemandCount"] += 1
            elif sig in (
                "TRYON_COMPLETED",
                "THU_THANH_CONG",
                "MO_PHONG_THU",
                "OPEN_MODAL",
                "SIZE_ADVISED",
            ):
                bucket["tryonCount"] += 1
                if within_7d:
                    bucket["tryonCount7d"] += 1
            elif sig in ("ADD_TO_CART_AFTER_TRYON", "THEM_GIO_SAU_THU"):
                bucket["addToCartCount"] += 1
                if bucket["tryonCount"] == 0:
                    bucket["tryonCount"] += 1
                    if within_7d:
                        bucket["tryonCount7d"] += 1
            elif sig in ("PURCHASE_AFTER_TRYON", "MUA_SAU_THU"):
                bucket["orderCount"] += 1
                if bucket["tryonCount"] == 0:
                    bucket["tryonCount"] += 1
                    if within_7d:
                        bucket["tryonCount7d"] += 1
            elif sig in ("CHATBOT_OOS_QUERY", "BACK_IN_STOCK_SUBSCRIPTION"):
                bucket["unmetDemandCount"] += 1
            elif bucket["tryonCount"] == 0:
                bucket["tryonCount"] += 1
                if within_7d:
                    bucket["tryonCount7d"] += 1

        signals: list[dict[str, Any]] = []
        for entry in grouped.values():
            tryon_count = int(entry["tryonCount"])
            unmet_count = int(entry["unmetDemandCount"])
            if tryon_count < max(0, int(min_tryon_count)) and unmet_count == 0:
                continue
            stock_qty = int(entry["stockQty"])
            live_hotswaps = int(entry["liveVideoHotSwaps"])
            live_snapshots = int(entry["liveVideoSnapshots"])
            model_styling_count = int(entry["modelStylingDemandCount"])
            tryon_count_7d = int(entry["tryonCount7d"])
            atc_count = int(entry["addToCartCount"])
            order_count = int(entry["orderCount"])
            denom = max(1, tryon_count) if tryon_count > 0 else 0
            tryon_to_cart_rate_pct = (
                round(min(100.0, (atc_count / denom) * 100.0), 2) if denom > 0 else 0.0
            )
            tryon_to_order_rate_pct = (
                round(min(100.0, (order_count / denom) * 100.0), 2) if denom > 0 else 0.0
            )
            velocity_multiplier = compute_tryon_velocity_multiplier(
                tryon_count_7d=tryon_count_7d,
                tryon_to_cart_rate_pct=tryon_to_cart_rate_pct,
                tryon_to_order_rate_pct=tryon_to_order_rate_pct,
                live_video_snapshots=live_snapshots,
                unmet_demand_count=unmet_count,
                model_styling_demand_count=model_styling_count,
            )
            demand_ratio, recommended_qty, priority = compute_demand_recommendation(
                tryon_count=tryon_count,
                stock_qty=stock_qty,
                live_video_hotswaps=live_hotswaps,
                live_video_snapshots=live_snapshots,
                model_styling_demand_count=model_styling_count,
            )
            draft_code = (
                f"{DRAFT_PREFIX}-{_safe_draft_token(entry['skuCode'], 16)}"
                f"-{_safe_draft_token(entry['size'], 4)}-{today_stamp}"
            )
            signals.append(
                {
                    "spuId": entry["spuId"],
                    "title": entry["title"],
                    "skuCode": entry["skuCode"],
                    "colorName": entry["colorName"],
                    "size": entry["size"],
                    "tryonCount": tryon_count,
                    "tryonCount7d": tryon_count_7d,
                    "modelStylingDemandCount": model_styling_count,
                    "tryonToCartRatePct": tryon_to_cart_rate_pct,
                    "tryonToOrderRatePct": tryon_to_order_rate_pct,
                    "unmetDemandCount": unmet_count,
                    "tryonVelocityMultiplier": velocity_multiplier,
                    "modelVersion": MODEL_VERSION_V2,
                    "liveVideoHotSwaps": live_hotswaps,
                    "liveVideoSnapshots": live_snapshots,
                    "stockQty": stock_qty,
                    "demandRatio": demand_ratio,
                    "recommendedQty": recommended_qty,
                    "priority": priority,
                    "draftCode": draft_code,
                }
            )

        signals.sort(
            key=lambda s: (
                _PRIORITY_RANK.get(s["priority"], 0),
                float(s["demandRatio"]),
                float(s["tryonVelocityMultiplier"]),
                int(s["tryonCount"]),
            ),
            reverse=True,
        )
        capped = signals[: max(1, min(100, int(limit)))]
        snapshot_rate_pct = (
            round((total_live_snapshots / total_live_hotswaps) * 100.0, 2)
            if total_live_hotswaps > 0
            else (100.0 if total_live_snapshots > 0 else 0.0)
        )
        total_tryon_7d = sum(int(s["tryonCount7d"]) for s in capped)
        total_tryon_all = sum(int(s["tryonCount"]) for s in capped)
        total_model_styling = sum(int(s["modelStylingDemandCount"]) for s in capped)
        total_unmet = sum(int(s["unmetDemandCount"]) for s in capped)
        avg_multiplier = (
            round(
                sum(float(s["tryonVelocityMultiplier"]) for s in capped) / len(capped),
                3,
            )
            if capped
            else MIN_TRYON_VELOCITY_MULTIPLIER
        )
        weighted_atc_pct = (
            round(
                sum(float(s["tryonToCartRatePct"]) * int(s["tryonCount"]) for s in capped)
                / total_tryon_all,
                2,
            )
            if total_tryon_all > 0
            else 0.0
        )
        weighted_order_pct = (
            round(
                sum(float(s["tryonToOrderRatePct"]) * int(s["tryonCount"]) for s in capped)
                / total_tryon_all,
                2,
            )
            if total_tryon_all > 0
            else 0.0
        )

        return {
            "ok": True,
            "generatedAt": now.isoformat(),
            "draftPrefix": DRAFT_PREFIX,
            "modelVersion": MODEL_VERSION_V2,
            "source": "tryon_db+catalog" if live_catalog else "tryon_db_only",
            "tryonCount7d": total_tryon_7d,
            "modelStylingDemandCount": total_model_styling,
            "tryonToCartRatePct": weighted_atc_pct,
            "tryonToOrderRatePct": weighted_order_pct,
            "unmetDemandCount": total_unmet,
            "tryonVelocityMultiplier": avg_multiplier,
            "liveVideoTelemetry": {
                "liveVideoHotSwaps": total_live_hotswaps,
                "liveVideoSnapshots": total_live_snapshots,
                "snapshotRatePct": snapshot_rate_pct,
            },
            "signals": capped,
        }


async def record_model_styling_demand_events(
    *,
    db: TryOnDatabase,
    user_id: str | None,
    event_type: str,
    product_ids: Sequence[str],
    sku_ids: Sequence[str | None] | None = None,
    sku_codes: Sequence[str | None] | None = None,
    size_codes: Sequence[str | None] | None = None,
    source_channel: str = MODEL_STYLING_SOURCE_CHANNEL,
    studio_model_id: str | None = None,
    combo_hash: str | None = None,
    session_id: str | None = None,
    demand_signal_service: DemandSignalService | None = None,
    dedupe_window_seconds: int = MODEL_STYLING_DEDUPE_WINDOW_SECONDS,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Module-level helper recording Zero-PII Model Styling demand events with 10m anti-spam dedupe."""
    svc = (
        demand_signal_service
        if demand_signal_service is not None and demand_signal_service.db is db
        else DemandSignalService(db=db)
    )
    return await svc.record_model_styling_demand_events(
        user_id=user_id,
        event_type=event_type,
        product_ids=product_ids,
        sku_ids=sku_ids,
        sku_codes=sku_codes,
        size_codes=size_codes,
        source_channel=source_channel,
        studio_model_id=studio_model_id,
        combo_hash=combo_hash,
        session_id=session_id,
        dedupe_window_seconds=dedupe_window_seconds,
        now=now,
    )
