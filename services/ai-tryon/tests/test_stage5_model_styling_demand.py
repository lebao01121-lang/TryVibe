from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import httpx
import pytest
from sqlalchemy import select

from app.config import Settings
from app.db.models import TryOnDemandEvent, utcnow
from app.main import create_app
from app.services.demand_signal import (
    ALLOWED_EVENT_TYPES,
    MODEL_STYLING_DEDUPE_WINDOW_SECONDS,
    MODEL_STYLING_EVENT_TYPES,
    MODEL_STYLING_SOURCE_CHANNEL,
    PRIVATE_TRYON_SOURCE_CHANNEL,
    TRYON_SCARCITY_CAMPAIGN_CODE,
    DemandSignalService,
    MarketingPolicyGuard,
    evaluate_tryon_scarcity_policy,
)
from app.services.vton_priority_scheduler import GpuRenderSlotMeta, VtonPriorityScheduler


def _build_test_app(
    *,
    isolated_db: Any,
    memory_cache_quota: Any,
    fake_minio: Any,
    tmp_path: Path,
    internal_secret: str = "stage5-internal-secret",
) -> Any:
    settings = Settings(
        _env_file=None,
        tryon_enable_background_purge=False,
        internal_service_secret=internal_secret,
        catalog_service_url="http://127.0.0.1:1",
        inventory_service_url="http://127.0.0.1:1",
        tryon_tmp_dir=str(tmp_path / "tmp"),
        gradio_temp_dir=str(tmp_path / "gradio-tmp"),
    )
    app = create_app(settings=settings)
    app.state.db = isolated_db
    app.state.minio = fake_minio
    app.state.cache_quota = memory_cache_quota
    app.state.demand_signal_service = DemandSignalService(
        db=isolated_db,
        cache_quota=memory_cache_quota,
        catalog_url="http://127.0.0.1:1",
        inventory_url="http://127.0.0.1:1",
    )
    return app


class TestStage5ModelStylingDemandTelemetry:
    def test_allowed_event_types_and_dedupe_constants(self) -> None:
        assert MODEL_STYLING_DEDUPE_WINDOW_SECONDS == 600
        assert MODEL_STYLING_SOURCE_CHANNEL == "MODEL_STYLING"
        assert PRIVATE_TRYON_SOURCE_CHANNEL == "PRIVATE_TRYON"
        assert {
            "MODEL_COMBO_RENDERED",
            "MODEL_STYLING_SAVED",
            "MODEL_STYLING_PERSONAL_TRYON",
        }.issubset(ALLOWED_EVENT_TYPES)
        assert MODEL_STYLING_EVENT_TYPES == frozenset(
            {
                "MODEL_COMBO_RENDERED",
                "MODEL_STYLING_SAVED",
                "MODEL_STYLING_PERSONAL_TRYON",
            }
        )

    async def test_post_model_styling_demand_auth_dedupe_and_zero_pii(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: Any,
        tmp_path: Path,
    ) -> None:
        secret = "stage5-internal-secret"
        app = _build_test_app(
            isolated_db=isolated_db,
            memory_cache_quota=memory_cache_quota,
            fake_minio=fake_minio,
            tmp_path=tmp_path,
            internal_secret=secret,
        )

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            # 1. Missing or invalid x-internal-secret -> 401
            no_auth = await client.post(
                "/v1/tryon/demand-signals/model-styling",
                json={
                    "userId": "cust-stage5-01",
                    "eventType": "MODEL_STYLING_SAVED",
                    "productIds": ["prod-top-01"],
                },
            )
            assert no_auth.status_code == 401

            bad_auth = await client.post(
                "/v1/model-styling/demand-signals",
                headers={"x-internal-secret": "wrong-secret"},
                json={
                    "userId": "cust-stage5-01",
                    "eventType": "MODEL_STYLING_SAVED",
                    "productIds": ["prod-top-01"],
                },
            )
            assert bad_auth.status_code == 401

            # 2. Zero-PII Gate (DoD 2): Reject any personal image field or base64/private bucket path!
            for forbidden_payload in (
                {
                    "userId": "cust-stage5-01",
                    "eventType": "MODEL_STYLING_PERSONAL_TRYON",
                    "productIds": ["prod-top-01"],
                    "userImageUrl": "https://cdn.example.com/selfie.jpg",
                },
                {
                    "userId": "cust-stage5-01",
                    "eventType": "MODEL_STYLING_SAVED",
                    "productIds": ["prod-top-01"],
                    "portraitDataUrl": "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
                },
                {
                    "userId": "cust-stage5-01",
                    "eventType": "MODEL_STYLING_SAVED",
                    "productIds": ["prod-top-01"],
                    "comboHash": "minio://atelier-private-tryon/user-01/portrait.webp",
                },
            ):
                rej = await client.post(
                    "/v1/tryon/demand-signals/model-styling",
                    headers={"x-internal-secret": secret},
                    json=forbidden_payload,
                )
                assert rej.status_code == 422
                assert rej.json()["code"] == "ZERO_PII_PERSONAL_IMAGE_FORBIDDEN"

            # Verify 0 rows persisted from rejected payloads
            async with isolated_db.session() as db_sess:
                count_after_rej = len(
                    (await db_sess.execute(select(TryOnDemandEvent))).scalars().all()
                )
            assert count_after_rej == 0

            # 3. Valid POST /v1/tryon/demand-signals/model-styling -> recorded=2, skippedDuplicates=0
            ok_resp = await client.post(
                "/v1/tryon/demand-signals/model-styling",
                headers={"x-internal-secret": secret},
                json={
                    "userId": "cust-stage5-01",
                    "eventType": "MODEL_STYLING_SAVED",
                    "sourceChannel": "MODEL_STYLING",
                    "productIds": ["prod-top-01", "prod-bottom-01"],
                    "skuIds": ["sku-top-m", "sku-bottom-m"],
                    "studioModelId": "model-male-02",
                    "comboHash": "hash-abc123456789",
                },
            )
            assert ok_resp.status_code == 200
            ok_body = ok_resp.json()
            assert ok_body["recorded"] == 2
            assert ok_body["skippedDuplicates"] == 0
            assert ok_body["sourceChannel"] == "MODEL_STYLING"
            assert ok_body["metadata"]["source_channel"] == "MODEL_STYLING"

            # 4. Immediate duplicate spam within 10 minutes via alias route -> skippedDuplicates=2, recorded=0!
            dup_resp = await client.post(
                "/v1/model-styling/demand-signals",
                headers={"x-internal-secret": secret},
                json={
                    "userId": "cust-stage5-01",
                    "eventType": "MODEL_STYLING_SAVED",
                    "productIds": ["prod-top-01", "prod-bottom-01"],
                    "skuIds": ["sku-top-m", "sku-bottom-m"],
                    "studioModelId": "model-male-02",
                    "comboHash": "hash-abc123456789",
                },
            )
            assert dup_resp.status_code == 200
            dup_body = dup_resp.json()
            assert dup_body["recorded"] == 0
            assert dup_body["skippedDuplicates"] == 2
            assert dup_body["sourceChannel"] == "MODEL_STYLING"

            # 5. Same user + same product with DIFFERENT eventType (MODEL_STYLING_PERSONAL_TRYON) -> recorded=1
            personal_resp = await client.post(
                "/v1/tryon/demand-signals/model-styling",
                headers={"x-internal-secret": secret},
                json={
                    "userId": "cust-stage5-01",
                    "eventType": "MODEL_STYLING_PERSONAL_TRYON",
                    "productIds": ["prod-top-01"],
                    "skuIds": ["sku-top-m"],
                    "studioModelId": "model-male-02",
                },
            )
            assert personal_resp.status_code == 200
            assert personal_resp.json()["recorded"] == 1
            assert personal_resp.json()["skippedDuplicates"] == 0

            # 6. Different user + same product + MODEL_STYLING_SAVED -> recorded=1
            other_user_resp = await client.post(
                "/v1/tryon/demand-signals/model-styling",
                headers={"x-internal-secret": secret},
                json={
                    "userId": "cust-stage5-02",
                    "eventType": "MODEL_STYLING_SAVED",
                    "productIds": ["prod-top-01"],
                    "skuIds": ["sku-top-m"],
                },
            )
            assert other_user_resp.status_code == 200
            assert other_user_resp.json()["recorded"] == 1

            # 7. Verify DB rows & ring buffer Zero-PII + source_channel='MODEL_STYLING'
            async with isolated_db.session() as db_sess:
                all_rows = (await db_sess.execute(select(TryOnDemandEvent))).scalars().all()
            assert len(all_rows) == 4
            assert all(str(r.session_id or "").startswith("MODEL_STYLING") for r in all_rows)

            ring_items = list(app.state.demand_signal_service._ring)
            assert len(ring_items) == 4
            for ev in ring_items:
                assert ev["sourceChannel"] == "MODEL_STYLING"
                assert ev["metadata"]["source_channel"] == "MODEL_STYLING"
                assert "userId" not in ev
                assert "sessionId" not in ev
                assert "cust-stage5" not in json.dumps(ev)

            # 8. GET /v1/tryon/demand-signals & GET /v1/tryon/demand-summary reflect modelStylingDemandCount
            sig_resp = await client.get("/v1/tryon/demand-signals?periodDays=14&limit=10")
            assert sig_resp.status_code == 200
            sig_body = sig_resp.json()
            assert sig_body["ok"] is True
            assert sig_body["modelStylingDemandCount"] == 4
            top_sig = next(
                (s for s in sig_body["signals"] if s["spuId"] == "prod-top-01"),
                None,
            )
            assert top_sig is not None
            assert top_sig["modelStylingDemandCount"] == 3
            assert top_sig["tryonCount"] == 3
            assert top_sig["tryonCount7d"] == 3
            assert top_sig["tryonVelocityMultiplier"] > 1.0
            # Zero-PII across serialized demand-signals response
            raw_sig_json = json.dumps(sig_body)
            assert "cust-stage5" not in raw_sig_json
            assert "userId" not in raw_sig_json
            assert "sessionId" not in raw_sig_json

            sum_resp = await client.get("/v1/tryon/demand-summary?periodDays=14&limit=10")
            assert sum_resp.status_code == 200
            sum_data = sum_resp.json()["data"]
            assert sum_data["modelStylingDemandCount"] == 4
            sum_top = next(
                (i for i in sum_data["items"] if i["productId"] == "prod-top-01"),
                None,
            )
            assert sum_top is not None
            assert sum_top["modelStylingDemandCount"] == 3

    async def test_dedupe_expires_after_10_minutes_and_scheduler_shares_helper(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
    ) -> None:
        svc = DemandSignalService(
            db=isolated_db,
            cache_quota=memory_cache_quota,
            catalog_url="http://127.0.0.1:1",
            inventory_url="http://127.0.0.1:1",
        )
        t0 = utcnow() - timedelta(minutes=20)
        first = await svc.record_model_styling_demand_events(
            user_id="cust-window-01",
            event_type="MODEL_COMBO_RENDERED",
            product_ids=["prod-blazer-01"],
            studio_model_id="model-male-01",
            combo_hash="hash-win-01",
            now=t0,
        )
        assert first["recorded"] == 1
        assert first["skippedDuplicates"] == 0

        # 5 minutes later (< 10m window) -> deduplicated
        second = await svc.record_model_styling_demand_events(
            user_id="cust-window-01",
            event_type="MODEL_COMBO_RENDERED",
            product_ids=["prod-blazer-01"],
            now=t0 + timedelta(minutes=5),
        )
        assert second["recorded"] == 0
        assert second["skippedDuplicates"] == 1

        # 11 minutes later (> 10m window) -> recorded again!
        third = await svc.record_model_styling_demand_events(
            user_id="cust-window-01",
            event_type="MODEL_COMBO_RENDERED",
            product_ids=["prod-blazer-01"],
            now=t0 + timedelta(minutes=11),
        )
        assert third["recorded"] == 1
        assert third["skippedDuplicates"] == 0

        # VtonPriorityScheduler uses shared record_model_styling_demand_events (preserving session_id=job_id + dedupe)
        scheduler = VtonPriorityScheduler(
            db=isolated_db,
            provider=None,  # type: ignore[arg-type]
            demand_signal_service=svc,
        )
        garments = (
            GpuRenderSlotMeta(slot="TOP", product_id="prod-sched-top", gender_affinity="UNISEX"),
            GpuRenderSlotMeta(slot="BOTTOM", product_id="prod-sched-bot", gender_affinity="UNISEX"),
        )
        await scheduler._record_zero_pii_demand_signals(
            job_id="job-p2-first",
            priority_class="P2_MODEL_COMBO_ONDEMAND",
            requested_by_user_id="cust-sched-01",
            main_garments=garments,
            studio_model_id="model-male-02",
            combo_hash="hash-sched-01",
        )
        # Immediate repeat for same user + same garments -> deduplicated by 10m window!
        await scheduler._record_zero_pii_demand_signals(
            job_id="job-p2-second",
            priority_class="P2_MODEL_COMBO_ONDEMAND",
            requested_by_user_id="cust-sched-01",
            main_garments=garments,
            studio_model_id="model-male-02",
            combo_hash="hash-sched-01",
        )
        async with isolated_db.session() as db_sess:
            first_rows = (
                await db_sess.execute(
                    select(TryOnDemandEvent).where(
                        TryOnDemandEvent.session_id == "job-p2-first"
                    )
                )
            ).scalars().all()
            second_rows = (
                await db_sess.execute(
                    select(TryOnDemandEvent).where(
                        TryOnDemandEvent.session_id == "job-p2-second"
                    )
                )
            ).scalars().all()
        assert {r.product_id for r in first_rows} == {"prod-sched-top", "prod-sched-bot"}
        assert second_rows == []
        sched_ring = [ev for ev in svc._ring if ev["productId"] == "prod-sched-top"]
        assert len(sched_ring) == 1
        assert sched_ring[0]["sourceChannel"] == "MODEL_STYLING"
        assert sched_ring[0]["metadata"]["source_channel"] == "MODEL_STYLING"


class TestStage5Scarcity2HAndMarketingPolicyGuard:
    async def test_scarcity_candidates_endpoint_filters_age_purchases_and_zero_pii(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: Any,
        tmp_path: Path,
    ) -> None:
        secret = "stage5-scarcity-secret"
        app = _build_test_app(
            isolated_db=isolated_db,
            memory_cache_quota=memory_cache_quota,
            fake_minio=fake_minio,
            tmp_path=tmp_path,
            internal_secret=secret,
        )
        now = utcnow()

        async with isolated_db.session() as db_sess:
            db_sess.add_all(
                [
                    # 1. Eligible MODEL_STYLING candidate (3 hours ago, >= 2h)
                    TryOnDemandEvent(
                        id="sc-ev-1",
                        product_id="prod-scarce-top",
                        sku_id="sku-scarce-m",
                        sku_code="AT-SCARCE-M",
                        size_code="M",
                        session_id="MODEL_STYLING:combo-01",
                        user_id="cust-scarce-01",
                        signal_type="MODEL_STYLING_SAVED",
                        created_at=now - timedelta(hours=3),
                    ),
                    # 2. Eligible PRIVATE_TRYON candidate (4 hours ago, >= 2h)
                    TryOnDemandEvent(
                        id="sc-ev-2",
                        product_id="prod-scarce-dress",
                        sku_id="sku-dress-s",
                        sku_code="AT-DRESS-S",
                        size_code="S",
                        session_id="sess-private-02",
                        user_id="cust-scarce-02",
                        signal_type="TRYON_COMPLETED",
                        created_at=now - timedelta(hours=4),
                    ),
                    # 3. Too recent (30 minutes ago, < 2h) -> MUST be excluded!
                    TryOnDemandEvent(
                        id="sc-ev-3",
                        product_id="prod-recent-03",
                        sku_id="sku-recent-l",
                        session_id="MODEL_STYLING:combo-03",
                        user_id="cust-recent-03",
                        signal_type="MODEL_STYLING_PERSONAL_TRYON",
                        created_at=now - timedelta(minutes=30),
                    ),
                    # 4. Already purchased after render -> MUST be excluded!
                    TryOnDemandEvent(
                        id="sc-ev-4a",
                        product_id="prod-bought-04",
                        sku_id="sku-bought-m",
                        session_id="MODEL_STYLING:combo-04",
                        user_id="cust-bought-04",
                        signal_type="MODEL_COMBO_RENDERED",
                        created_at=now - timedelta(hours=5),
                    ),
                    TryOnDemandEvent(
                        id="sc-ev-4b",
                        product_id="prod-bought-04",
                        sku_id="sku-bought-m",
                        session_id="order-04",
                        user_id="cust-bought-04",
                        signal_type="PURCHASE_AFTER_TRYON",
                        created_at=now - timedelta(hours=1),
                    ),
                ]
            )
            await db_sess.commit()

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            bad_sec = await client.get(
                "/v1/tryon/demand-signals/scarcity-candidates",
                headers={"x-internal-secret": "invalid"},
            )
            assert bad_sec.status_code == 401

            resp = await client.get(
                "/v1/tryon/demand-signals/scarcity-candidates?minAgeMinutes=120",
                headers={"x-internal-secret": secret},
            )
            assert resp.status_code == 200
            body = resp.json()
            assert body["ok"] is True
            assert body["campaignCode"] == TRYON_SCARCITY_CAMPAIGN_CODE == "TRYON_SCARCITY_2H"
            assert body["minAgeMinutes"] == 120
            assert body["total"] == 2

            by_user = {c["userId"]: c for c in body["candidates"]}
            assert set(by_user.keys()) == {"cust-scarce-01", "cust-scarce-02"}

            c1 = by_user["cust-scarce-01"]
            assert c1["productId"] == "prod-scarce-top"
            assert c1["skuId"] == "sku-scarce-m"
            assert c1["sourceChannel"] == "MODEL_STYLING"
            assert c1["eventType"] == "MODEL_STYLING_SAVED"
            assert "lastEventAt" in c1

            c2 = by_user["cust-scarce-02"]
            assert c2["productId"] == "prod-scarce-dress"
            assert c2["skuId"] == "sku-dress-s"
            assert c2["sourceChannel"] == "PRIVATE_TRYON"
            assert c2["eventType"] == "TRYON_COMPLETED"

            # Zero personal images anywhere in response
            raw_json = json.dumps(body)
            assert "data:image/" not in raw_json
            assert ("atelier-private-" + "tryon") not in raw_json
            assert "userImageUrl" not in raw_json
            assert "portrait" not in raw_json.lower()

            # Channel filter works cleanly
            ms_only = await client.get(
                "/v1/tryon/demand-signals/scarcity-candidates?minAgeMinutes=120&sourceChannel=MODEL_STYLING",
                headers={"x-internal-secret": secret},
            )
            assert ms_only.status_code == 200
            assert [c["userId"] for c in ms_only.json()["candidates"]] == ["cust-scarce-01"]

    def test_marketing_policy_guard_scarcity_band_opt_in_weekly_cap_and_quiet_hours(self) -> None:
        ict = timezone(timedelta(hours=7))
        guard = MarketingPolicyGuard(
            opt_in_required=True,
            weekly_cap=2,
            quiet_start_hour=22,
            quiet_end_hour=8,
            timezone_offset_hours=7,
            min_scarcity_qty=1,
            max_scarcity_qty=3,
        )

        # 1. Valid daytime delivery (10:30 ICT), opted-in, weeklySent=0/1, stock in [1..3] -> ALLOWED
        daytime = datetime(2026, 12, 19, 10, 30, tzinfo=ict)
        for qty in (1, 2, 3):
            for sent in (0, 1):
                decision = evaluate_tryon_scarcity_policy(
                    opted_in=True,
                    weekly_sent_count=sent,
                    at_time=daytime,
                    available_qty=qty,
                    guard=guard,
                )
                assert decision.allowed is True
                assert decision.reasons == ()
                assert decision.as_dict()["campaignCode"] == "TRYON_SCARCITY_2H"

        # 2. Stock outside 1 <= available_qty <= 3 (0 or >= 4) -> BLOCKED
        for non_scarce_qty in (0, 4, 15):
            dec = guard.evaluate(
                opted_in=True,
                weekly_sent_count=0,
                at_time=daytime,
                available_qty=non_scarce_qty,
            )
            assert dec.allowed is False
            assert dec.stock_scarce_ok is False
            assert "STOCK_NOT_IN_SCARCITY_BAND" in dec.reasons

        # 3. Missing opt-in -> BLOCKED
        no_optin = guard.evaluate(
            opted_in=False,
            weekly_sent_count=0,
            at_time=daytime,
            available_qty=2,
        )
        assert no_optin.allowed is False
        assert no_optin.opt_in_ok is False
        assert "OPT_IN_REQUIRED" in no_optin.reasons

        # 4. Weekly cap <= 2 exceeded (already received 2 or 3 this week) -> BLOCKED
        for sent in (2, 3):
            capped = guard.evaluate(
                opted_in=True,
                weekly_sent_count=sent,
                at_time=daytime,
                available_qty=2,
            )
            assert capped.allowed is False
            assert capped.weekly_cap_ok is False
            assert "WEEKLY_CAP_EXCEEDED" in capped.reasons

        # 5. Quiet hours 22:00-08:00 ICT -> BLOCKED; boundaries 08:00 and 21:59 -> ALLOWED
        for quiet_dt in (
            datetime(2026, 12, 19, 22, 0, tzinfo=ict),
            datetime(2026, 12, 19, 23, 45, tzinfo=ict),
            datetime(2026, 12, 20, 2, 15, tzinfo=ict),
            datetime(2026, 12, 20, 7, 59, tzinfo=ict),
            # 16:00 UTC == 23:00 ICT -> also quiet!
            datetime(2026, 12, 19, 16, 0, tzinfo=timezone.utc),
        ):
            q_dec = guard.evaluate(
                opted_in=True,
                weekly_sent_count=0,
                at_time=quiet_dt,
                available_qty=2,
            )
            assert q_dec.allowed is False
            assert q_dec.quiet_hours_ok is False
            assert "QUIET_HOURS_ACTIVE" in q_dec.reasons

        for allowed_dt in (
            datetime(2026, 12, 20, 8, 0, tzinfo=ict),
            datetime(2026, 12, 19, 21, 59, tzinfo=ict),
        ):
            ok_dec = guard.evaluate(
                opted_in=True,
                weekly_sent_count=1,
                at_time=allowed_dt,
                available_qty=1,
            )
            assert ok_dec.allowed is True
            assert ok_dec.quiet_hours_ok is True

        # 6. Already purchased -> BLOCKED
        purchased_dec = guard.evaluate(
            opted_in=True,
            weekly_sent_count=0,
            at_time=daytime,
            available_qty=2,
            already_purchased=True,
        )
        assert purchased_dec.allowed is False
        assert "ALREADY_PURCHASED" in purchased_dec.reasons
