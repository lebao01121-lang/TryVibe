from __future__ import annotations

import json
import math
from datetime import timedelta
from pathlib import Path
from typing import Any

import httpx
import pytest

from app.config import Settings
from app.db.models import TryOnDemandEvent, utcnow
from app.db.seed_demand import (
    GROUP_A_M_SIZE_CODE,
    GROUP_A_M_SKU_CODE,
    GROUP_A_M_SKU_ID,
    GROUP_A_PRODUCT_ID,
    seed_baseline_demand_signals,
)
from app.main import create_app
from app.services.demand_signal import (
    MAX_TRYON_VELOCITY_MULTIPLIER,
    MIN_TRYON_VELOCITY_MULTIPLIER,
    MODEL_VERSION_V2,
    DemandSignalService,
    compute_demand_recommendation,
    compute_demand_recommendation_v2,
    compute_tryon_velocity_multiplier,
)


class TestComputeDemandRecommendationV2:
    def test_v1_backward_compatibility_intact(self) -> None:
        ratio, qty, priority = compute_demand_recommendation(
            tryon_count=24,
            stock_qty=3,
            live_video_hotswaps=4,
            live_video_snapshots=2,
        )
        assert ratio == round(26 / 3, 2)
        assert priority == "CRITICAL"
        assert qty >= 10

    def test_tryon_velocity_multiplier_bounds_and_monotonicity(self) -> None:
        baseline = compute_tryon_velocity_multiplier(
            tryon_count_7d=0,
            tryon_to_cart_rate_pct=0.0,
            tryon_to_order_rate_pct=0.0,
            unmet_demand_count=0,
        )
        assert baseline == MIN_TRYON_VELOCITY_MULTIPLIER == 1.0

        low_conv = compute_tryon_velocity_multiplier(
            tryon_count_7d=25,
            tryon_to_cart_rate_pct=4.0,
            tryon_to_order_rate_pct=0.0,
            unmet_demand_count=0,
        )
        high_conv = compute_tryon_velocity_multiplier(
            tryon_count_7d=25,
            tryon_to_cart_rate_pct=55.0,
            tryon_to_order_rate_pct=18.0,
            unmet_demand_count=0,
        )
        with_unmet = compute_tryon_velocity_multiplier(
            tryon_count_7d=25,
            tryon_to_cart_rate_pct=55.0,
            tryon_to_order_rate_pct=18.0,
            unmet_demand_count=12,
        )
        extreme = compute_tryon_velocity_multiplier(
            tryon_count_7d=5000,
            tryon_to_cart_rate_pct=95.0,
            tryon_to_order_rate_pct=60.0,
            live_video_snapshots=200,
            unmet_demand_count=500,
        )

        assert 1.0 < low_conv < high_conv < with_unmet <= MAX_TRYON_VELOCITY_MULTIPLIER
        assert extreme == MAX_TRYON_VELOCITY_MULTIPLIER == 1.8

    def test_quantitative_rop_velocity_unmet_and_moq(self) -> None:
        # Steady velocity: 14 units/7d, 28 units/14d, 60 units/30d -> weighted daily = 2.0
        res = compute_demand_recommendation_v2(
            available_qty=4,
            sales_7d=14,
            sales_14d=28,
            sales_30d=60,
            sigma_daily_demand=0.8,
            lead_time_days=7,
            target_cover_days=21,
            z_score=1.65,
            in_transit_qty=2,
            open_po_qty=0,
            tryon_count_7d=30,
            add_to_cart_count_7d=18,
            order_after_tryon_count_7d=6,
            chatbot_oos_queries=5,
            back_in_stock_subscriptions=7,
            moq=25,
            gmroi=3.4,
            str_pct=78.5,
        )

        expected_rop = round(2.0 * 7 + 1.65 * 0.8 * math.sqrt(7))
        assert res["modelVersion"] == MODEL_VERSION_V2 == "NHAP_AI_V2"
        assert res["weightedDailySales"] == 2.0
        assert res["ropUnits"] == expected_rop
        assert res["doiDays"] == 2.0
        assert res["belowRop"] is True
        assert res["unmetDemandCount"] == 12
        assert res["tryonToCartRatePct"] == 60.0
        assert res["tryonToOrderRatePct"] == 20.0
        assert 1.0 < res["tryonVelocityMultiplier"] <= 1.8
        assert res["capitalPriority"] is True
        assert res["priority"] == "CRITICAL"
        assert res["recommendedQty"] >= 25
        # Verify multiplier strictly amplified base_need above unadjusted base_need
        assert res["recommendedQty"] > res["baseNeed"]

    def test_moq_floor_and_overstocked_zero_order(self) -> None:
        # Small positive need must respect MOQ floor
        moq_res = compute_demand_recommendation_v2(
            available_qty=10,
            sales_7d=7,
            sales_14d=14,
            sales_30d=30,
            sigma_daily_demand=0.3,
            lead_time_days=5,
            target_cover_days=14,
            moq=30,
        )
        assert moq_res["recommendedQty"] >= 30

        # Well-stocked SKU with abundant on-hand + in-transit -> zero replenishment
        overstocked = compute_demand_recommendation_v2(
            available_qty=120,
            in_transit_qty=40,
            open_po_qty=20,
            sales_7d=7,
            sales_14d=14,
            sales_30d=30,
            sigma_daily_demand=0.3,
            lead_time_days=5,
            target_cover_days=14,
            moq=20,
            gmroi=1.2,
            str_pct=22.0,
        )
        assert overstocked["belowRop"] is False
        assert overstocked["capitalPriority"] is False
        assert overstocked["recommendedQty"] == 0
        assert overstocked["priority"] == "LOW"


class TestDemandSignalServiceV2AndZeroPii:
    async def test_service_and_endpoints_emit_v2_fields_and_zero_pii(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: Any,
        tmp_path: Path,
    ) -> None:
        await seed_baseline_demand_signals(isolated_db)
        now = utcnow()
        # Add recent order-after-tryon + chatbot OOS + back-in-stock unmet signals with PII-like user_id
        async with isolated_db.session() as db_sess:
            for idx in range(5):
                db_sess.add(
                    TryOnDemandEvent(
                        id=f"s9b-order-{idx}",
                        product_id=GROUP_A_PRODUCT_ID,
                        sku_id=GROUP_A_M_SKU_ID,
                        sku_code=GROUP_A_M_SKU_CODE,
                        size_code=GROUP_A_M_SIZE_CODE,
                        session_id=f"private-sess-{idx}",
                        user_id="customer-secret-0988777666",
                        signal_type="PURCHASE_AFTER_TRYON",
                        created_at=now - timedelta(hours=idx + 1),
                    )
                )
            for idx in range(4):
                db_sess.add(
                    TryOnDemandEvent(
                        id=f"s9b-oos-{idx}",
                        product_id=GROUP_A_PRODUCT_ID,
                        sku_id=GROUP_A_M_SKU_ID,
                        sku_code=GROUP_A_M_SKU_CODE,
                        size_code=GROUP_A_M_SIZE_CODE,
                        session_id=f"chat-oos-{idx}",
                        user_id="customer-secret-0988777666",
                        signal_type="CHATBOT_OOS_QUERY",
                        created_at=now - timedelta(hours=idx + 2),
                    )
                )
            for idx in range(3):
                db_sess.add(
                    TryOnDemandEvent(
                        id=f"s9b-bis-{idx}",
                        product_id=GROUP_A_PRODUCT_ID,
                        sku_id=GROUP_A_M_SKU_ID,
                        sku_code=GROUP_A_M_SKU_CODE,
                        size_code=GROUP_A_M_SIZE_CODE,
                        session_id=f"bis-{idx}",
                        user_id="customer-secret-0988777666",
                        signal_type="BACK_IN_STOCK_SUBSCRIPTION",
                        created_at=now - timedelta(hours=idx + 3),
                    )
                )
            await db_sess.commit()

        settings = Settings(
            _env_file=None,
            tryon_enable_background_purge=False,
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

        # Also record a ring-buffer event with PII-like user_id to prove Zero-PII both at rest and in transit
        recorded_ev = await app.state.demand_signal_service.record_event(
            spu_id=GROUP_A_PRODUCT_ID,
            sku_id=GROUP_A_M_SKU_ID,
            sku_code=GROUP_A_M_SKU_CODE,
            size=GROUP_A_M_SIZE_CODE,
            signal_type="CHATBOT_OOS_QUERY",
            session_id="ring-secret-sess",
            user_id="ring-secret-user-0912345678",
        )
        assert "userId" not in recorded_ev
        assert "sessionId" not in recorded_ev
        assert "ring-secret" not in json.dumps(recorded_ev)
        assert "ring-secret" not in json.dumps(list(app.state.demand_signal_service._ring))

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            sig_resp = await client.get("/v1/tryon/demand-signals?periodDays=30&limit=10")
            sum_resp = await client.get("/v1/tryon/demand-summary?periodDays=30&limit=10")

        assert sig_resp.status_code == 200
        sig_body = sig_resp.json()
        assert sig_body["ok"] is True
        assert sig_body["modelVersion"] == "NHAP_AI_V2"
        assert sig_body["tryonCount7d"] > 0
        assert sig_body["unmetDemandCount"] >= 8
        assert 1.0 <= sig_body["tryonVelocityMultiplier"] <= 1.8

        grp_a_m = next(
            (s for s in sig_body["signals"] if s["skuCode"] == GROUP_A_M_SKU_CODE),
            None,
        )
        assert grp_a_m is not None
        assert grp_a_m["modelVersion"] == "NHAP_AI_V2"
        assert grp_a_m["tryonCount7d"] > 0
        assert grp_a_m["tryonToCartRatePct"] > 0
        assert grp_a_m["tryonToOrderRatePct"] > 0
        assert grp_a_m["unmetDemandCount"] == 8
        assert 1.2 < grp_a_m["tryonVelocityMultiplier"] <= 1.8

        # Zero-PII check across serialized demand-signals payload
        raw_sig_json = json.dumps(sig_body)
        assert "customer-secret" not in raw_sig_json
        assert "ring-secret" not in raw_sig_json
        assert "userId" not in raw_sig_json
        assert "sessionId" not in raw_sig_json
        assert ("atelier-private-" + "tryon") not in raw_sig_json
        assert ("temp_user_" + "images") not in raw_sig_json
        # Honest offline behavior: NEVER fabricate hardcoded demo titles or fake stock
        assert "Blazer Linen" not in raw_sig_json
        assert "Polo Dệt Kim" not in raw_sig_json
        assert "Đầm Dự Tiệc" not in raw_sig_json
        assert grp_a_m["stockQty"] == 0
        assert sig_body["source"] == "tryon_db_only"

        assert sum_resp.status_code == 200
        sum_data = sum_resp.json()["data"]
        assert sum_data["modelVersion"] == "NHAP_AI_V2"
        sum_item = next(
            (i for i in sum_data["items"] if i["skuCode"] == GROUP_A_M_SKU_CODE),
            None,
        )
        assert sum_item is not None
        assert sum_item["modelVersion"] == "NHAP_AI_V2"
        assert sum_item["tryonCount7d"] > 0
        assert sum_item["tryonToCartRatePct"] > 0
        assert sum_item["tryonToOrderRatePct"] > 0
        assert sum_item["unmetDemandCount"] >= 7
        assert 1.0 < sum_item["tryonVelocityMultiplier"] <= 1.8

    def test_demand_signal_module_has_zero_private_image_references(self) -> None:
        source_path = (
            Path(__file__).resolve().parents[1] / "app" / "services" / "demand_signal.py"
        )
        content = source_path.read_text(encoding="utf-8")
        forbidden_bucket = "atelier-private-" + "tryon"
        forbidden_table = "temp_user_" + "images"
        assert forbidden_bucket not in content
        assert forbidden_table not in content
        assert "TempUserImage" not in content
        assert "_FALLBACK_PRODUCT_METADATA" not in content
        assert "_FALLBACK_SKU_STOCK" not in content
        assert "seed_demand" not in content

    async def test_clean_runtime_has_zero_auto_seeded_signals_and_guards_test_seeder(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        # 1. Clean DB with 0 events returns honest empty signals (ZERO hardcoded demo items)
        svc = DemandSignalService(
            db=isolated_db,
            cache_quota=memory_cache_quota,
            catalog_url="http://127.0.0.1:1",
            inventory_url="http://127.0.0.1:1",
        )
        empty_res = await svc.get_demand_signals(period_days=30, limit=10)
        assert empty_res["ok"] is True
        assert empty_res["signals"] == []
        assert empty_res["source"] == "tryon_db_only"

        # 2. Outside pytest runtime (PYTEST_CURRENT_TEST unset), seed_baseline_demand_signals MUST refuse
        monkeypatch.delenv("PYTEST_CURRENT_TEST", raising=False)
        with pytest.raises(RuntimeError, match="restricted to test"):
            await seed_baseline_demand_signals(isolated_db)

        # 3. Explicit allow_test_seed=True is permitted when deliberately invoked
        seeded = await seed_baseline_demand_signals(isolated_db, allow_test_seed=True)
        assert seeded["seeded"] is True
        assert seeded["inserted"] > 0
