from __future__ import annotations

import json
import logging
import math
import re
import time
from collections import deque
from datetime import datetime, timedelta, timezone
from typing import Any, Literal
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
) -> tuple[float, int, DemandPriority]:
    """Compute `(demandRatio, recommendedQty, priority)` for NHAP_AI replenishment HITL proposals.

    Live Video Snapshots (`LIVE_VIDEO_SNAPSHOT`) carry extra high-intent commercial weight (+1)
    on top of total try-on trials (including `LIVE_VIDEO_HOTSWAP`), boosting NHAP_AI priority.
    """
    safe_tryon = max(0, int(tryon_count))
    safe_stock = max(0, int(stock_qty))
    safe_hotswaps = max(0, int(live_video_hotswaps))
    safe_snapshots = max(0, int(live_video_snapshots))
    # Weighted commercial demand: every saved Live Video look adds +1 intent weight
    effective_demand = safe_tryon + safe_snapshots
    demand_ratio = round(float(effective_demand) / float(max(1, safe_stock)), 2)

    if demand_ratio >= 5.0 or (effective_demand >= 15 and safe_stock <= 3):
        priority: DemandPriority = "CRITICAL"
    elif (
        demand_ratio >= 2.5
        or (effective_demand >= 10 and safe_stock <= 6)
        or (safe_snapshots >= 3 and safe_stock <= 5)
    ):
        priority = "HIGH"
    elif demand_ratio >= 1.2 or safe_stock <= 5 or safe_hotswaps >= 5:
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
) -> float:
    """Compute bounded Try-On & unmet-demand velocity multiplier in [1.0, 1.8].

    Strictly Zero-PII: consumes only aggregate SKU-level event counts and conversion rates.
    """
    safe_tryon_7d = max(0, int(tryon_count_7d))
    safe_atc_pct = max(0.0, min(100.0, float(tryon_to_cart_rate_pct)))
    safe_order_pct = max(0.0, min(100.0, float(tryon_to_order_rate_pct)))
    safe_snapshots = max(0, int(live_video_snapshots))
    safe_unmet = max(0, int(unmet_demand_count))

    # 1. Try-on volume intensity boost (saturates cleanly with log1p; up to +0.35).
    #    High-tryon / low-conversion SKUs are dampened so fit/UX issues do not over-order.
    raw_volume_boost = min(0.35, 0.085 * math.log1p(safe_tryon_7d + safe_snapshots))
    if safe_atc_pct >= 10.0 or safe_order_pct > 0.0 or safe_snapshots >= 2:
        volume_boost = raw_volume_boost
    elif safe_tryon_7d > 0:
        volume_boost = raw_volume_boost * 0.35
    else:
        volume_boost = 0.0

    # 2. Funnel conversion quality boost: Try-On -> Cart & Try-On -> Order (up to +0.30).
    conversion_boost = 0.0
    if safe_tryon_7d > 0 or safe_snapshots > 0:
        conversion_boost = min(
            0.30,
            (safe_atc_pct / 100.0) * 0.22 + (safe_order_pct / 100.0) * 0.35,
        )

    # 3. Unmet demand boost from Chatbot OOS queries & back_in_stock_subscriptions (up to +0.25).
    unmet_boost = min(0.25, 0.065 * math.log1p(safe_unmet))

    raw_multiplier = 1.0 + volume_boost + conversion_boost + unmet_boost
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
        ring_capacity: int = 500,
    ) -> None:
        self.db = db
        self.cache_quota = cache_quota
        self.catalog_url = catalog_url.rstrip("/")
        self.inventory_url = inventory_url.rstrip("/")
        self._ring: deque[dict[str, Any]] = deque(maxlen=max(50, int(ring_capacity)))
        self._meta_cache_ts: float = 0.0
        self._meta_cache: tuple[dict[str, dict[str, Any]], dict[str, dict[str, Any]], bool] | None = None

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
    ) -> dict[str, Any]:
        """Record a strictly Zero-PII try-on demand event in the ring buffer (and Redis if online)."""
        # Hard Zero-PII Invariant: never persist userId/sessionId into ring buffer or Redis!
        del session_id, user_id
        ev = {
            "id": event_id or str(uuid4()),
            "productId": spu_id.strip(),
            "skuId": sku_id.strip() if sku_id else None,
            "skuCode": sku_code.strip() if sku_code else None,
            "colorName": color_name.strip() if color_name else None,
            "sizeCode": (size or "M").strip().upper(),
            "signalType": signal_type.strip().upper(),
            "createdAt": utcnow().isoformat(),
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
            async with httpx.AsyncClient(timeout=httpx.Timeout(1.2, connect=0.6)) as client:
                inv_resp = await client.get(
                    f"{self.inventory_url}/v1/inventory/low-stock",
                    params={"threshold": 100},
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

        eligible_signals = {
            "TRYON_COMPLETED",
            "THU_THANH_CONG",
            "MO_PHONG_THU",
            "OPEN_MODAL",
            "SIZE_ADVISED",
            "ADD_TO_CART_AFTER_TRYON",
            "THEM_GIO_SAU_THU",
            "PURCHASE_AFTER_TRYON",
            "MUA_SAU_THU",
            "LIVE_VIDEO_HOTSWAP",
            "LIVE_VIDEO_SNAPSHOT",
            "CHATBOT_OOS_QUERY",
            "BACK_IN_STOCK_SUBSCRIPTION",
        }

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
            )
            demand_ratio, recommended_qty, priority = compute_demand_recommendation(
                tryon_count=tryon_count,
                stock_qty=stock_qty,
                live_video_hotswaps=live_hotswaps,
                live_video_snapshots=live_snapshots,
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
