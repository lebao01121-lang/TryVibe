from __future__ import annotations

import asyncio
import base64
import json
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs

import httpx
import pytest
from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy import create_engine, inspect, select

from app.config import Settings
from app.db.database import TryOnDatabase
from app.db.models import AdminPrebakeBatch, ModelComboRenderJob, TryOnDemandEvent
from app.main import create_app
from app.providers.base import (
    GENERATIVE_VTON_BADGE,
    BaseVtonProvider,
    TryOnGenerationRequest,
    TryOnGenerationResult,
    VTONRequest,
    VTONResult,
    build_english_garment_prompt,
)
from app.services.vton_priority_scheduler import (
    VtonPriorityScheduler,
    build_model_combo_canonical_string,
    compute_model_combo_hash,
    validate_model_combo_for_gpu_render,
)
from tests.conftest import (
    make_image_bytes,
    make_synthetic_garment_rgba_bytes,
    make_synthetic_portrait_bytes,
)

_RealAsyncClient = httpx.AsyncClient

FEMALE_MODEL_ID = "11111111-1111-4111-8111-111111111111"
MALE_MODEL_ID = "22222222-2222-4222-8222-222222222222"

PROD_FEMALE_TOP_1 = "aaaa1111-1111-4111-8111-111111111111"
PROD_FEMALE_TOP_2 = "aaaa2222-2222-4222-8222-222222222222"
PROD_FEMALE_BOTTOM_1 = "bbbb1111-1111-4111-8111-111111111111"
PROD_FEMALE_BOTTOM_2 = "bbbb2222-2222-4222-8222-222222222222"
PROD_FEMALE_DRESS_1 = "cccc1111-1111-4111-8111-111111111111"
PROD_MALE_TOP_1 = "dddd1111-1111-4111-8111-111111111111"
PROD_MALE_BOTTOM_1 = "eeee1111-1111-4111-8111-111111111111"
PROD_UNISEX_OUTER_1 = "ffff1111-1111-4111-8111-111111111111"
PROD_ACCESSORY_1 = "99991111-1111-4111-8111-111111111111"
PROD_ACCESSORY_2 = "99992222-2222-4222-8222-222222222222"


class FakeEcosystemServices:
    """
    100% offline in-memory simulator for:
      - catalog-lookbook (:4002): render-context, combo lookup, upsert-rendered
      - media-pipeline (:4003): model-combos upload (bucket `atelier-assets`) + static asset bytes
      - bff (:4000): realtime webhook `/internal/realtime/model-styling/combo-updated`
    """

    def __init__(self) -> None:
        self.base_female_png = make_synthetic_portrait_bytes()
        self.base_male_png = make_synthetic_portrait_bytes()
        self.garment_png = make_synthetic_garment_rgba_bytes()

        self.models: dict[str, dict[str, Any]] = {
            FEMALE_MODEL_ID: {
                "id": FEMALE_MODEL_ID,
                "code": "LEGACY_STUDIO_01",
                "gender": "FEMALE",
                "displayNameVi": "Linh Chi Studio",
                "statsLabelVi": "1m68 · 49kg",
                "baseFrontImageUrl": "http://127.0.0.1:4003/assets/models/female_01.png",
                "baseBackImageUrl": None,
                "segformerMaskUrl": "http://127.0.0.1:4003/assets/models/female_01_mask.png",
                "poseKeypoints": {"leftShoulder": {"xPct": 38, "yPct": 25}},
                "foregroundHandMaskUrl": "http://127.0.0.1:4003/assets/models/female_01_hand.png",
                "accessoryAnchors": {"pxPerCm": 5.2, "handGrip": {"xPct": 68, "yPct": 55}},
            },
            MALE_MODEL_ID: {
                "id": MALE_MODEL_ID,
                "code": "ATELIER_MALE_01",
                "gender": "MALE",
                "displayNameVi": "Minh Quân Studio",
                "statsLabelVi": "1m79 · 68kg",
                "baseFrontImageUrl": "http://127.0.0.1:4003/assets/models/male_01.png",
                "baseBackImageUrl": None,
                "segformerMaskUrl": "http://127.0.0.1:4003/assets/models/male_01_mask.png",
                "poseKeypoints": {"leftShoulder": {"xPct": 36, "yPct": 24}},
                "foregroundHandMaskUrl": None,
                "accessoryAnchors": {"pxPerCm": 5.2},
            },
        }
        self.products: dict[str, dict[str, Any]] = {
            PROD_FEMALE_TOP_1: {
                "slot": "TOP",
                "productId": PROD_FEMALE_TOP_1,
                "title": "Áo Sơ Mi Lụa Kem",
                "garmentCategory": "Áo sơ mi nữ",
                "genderAffinity": "FEMALE",
                "flatLayImageUrl": "http://127.0.0.1:4003/assets/garments/top_1.png",
                "imageUrl": "http://127.0.0.1:4003/assets/garments/top_1.png",
            },
            PROD_FEMALE_TOP_2: {
                "slot": "TOP",
                "productId": PROD_FEMALE_TOP_2,
                "title": "Áo Kiểu Cashmere Nâu",
                "garmentCategory": "Áo kiểu nữ",
                "genderAffinity": "FEMALE",
                "flatLayImageUrl": "http://127.0.0.1:4003/assets/garments/top_2.png",
                "imageUrl": "http://127.0.0.1:4003/assets/garments/top_2.png",
            },
            PROD_FEMALE_BOTTOM_1: {
                "slot": "BOTTOM",
                "productId": PROD_FEMALE_BOTTOM_1,
                "title": "Quần Tây Ống Suông Ngà",
                "garmentCategory": "Quần tây nữ",
                "genderAffinity": "FEMALE",
                "flatLayImageUrl": "http://127.0.0.1:4003/assets/garments/bottom_1.png",
                "imageUrl": "http://127.0.0.1:4003/assets/garments/bottom_1.png",
            },
            PROD_FEMALE_BOTTOM_2: {
                "slot": "BOTTOM",
                "productId": PROD_FEMALE_BOTTOM_2,
                "title": "Quần Suông Xếp Ly",
                "garmentCategory": "Quần dài",
                "genderAffinity": "FEMALE",
                "flatLayImageUrl": "http://127.0.0.1:4003/assets/garments/bottom_2.png",
                "imageUrl": "http://127.0.0.1:4003/assets/garments/bottom_2.png",
            },
            PROD_FEMALE_DRESS_1: {
                "slot": "ONE_PIECE",
                "productId": PROD_FEMALE_DRESS_1,
                "title": "Đầm Lụa Dự Tiệc Champagne",
                "garmentCategory": "Đầm liền",
                "genderAffinity": "FEMALE",
                "flatLayImageUrl": "http://127.0.0.1:4003/assets/garments/dress_1.png",
                "imageUrl": "http://127.0.0.1:4003/assets/garments/dress_1.png",
            },
            PROD_MALE_TOP_1: {
                "slot": "TOP",
                "productId": PROD_MALE_TOP_1,
                "title": "Áo Sơ Mi Nam Poplin Trắng",
                "garmentCategory": "Áo sơ mi nam",
                "genderAffinity": "MALE",
                "flatLayImageUrl": "http://127.0.0.1:4003/assets/garments/male_top_1.png",
                "imageUrl": "http://127.0.0.1:4003/assets/garments/male_top_1.png",
            },
            PROD_MALE_BOTTOM_1: {
                "slot": "BOTTOM",
                "productId": PROD_MALE_BOTTOM_1,
                "title": "Quần Tây Nam Xám Than",
                "garmentCategory": "Quần tây nam",
                "genderAffinity": "MALE",
                "flatLayImageUrl": "http://127.0.0.1:4003/assets/garments/male_bottom_1.png",
                "imageUrl": "http://127.0.0.1:4003/assets/garments/male_bottom_1.png",
            },
            PROD_UNISEX_OUTER_1: {
                "slot": "OUTERWEAR",
                "productId": PROD_UNISEX_OUTER_1,
                "title": "Áo Khoác Trench Coat Unisex",
                "garmentCategory": "Áo khoác",
                "genderAffinity": "UNISEX",
                "flatLayImageUrl": "http://127.0.0.1:4003/assets/garments/outer_1.png",
                "imageUrl": "http://127.0.0.1:4003/assets/garments/outer_1.png",
            },
            PROD_ACCESSORY_1: {
                "slot": "ACCESSORY",
                "productId": PROD_ACCESSORY_1,
                "title": "Ví Cầm Tay Da Bò",
                "garmentCategory": "Phụ kiện",
                "genderAffinity": "UNISEX",
                "flatLayImageUrl": "http://127.0.0.1:4003/assets/garments/acc_1.png",
                "imageUrl": "http://127.0.0.1:4003/assets/garments/acc_1.png",
                "accessoryCutoutUrl": "http://127.0.0.1:4003/assets/garments/acc_1_cutout.png",
                "physicalWidthCm": 24,
            },
            PROD_ACCESSORY_2: {
                "slot": "ACCESSORY",
                "productId": PROD_ACCESSORY_2,
                "title": "Túi Đeo Vai Da Nâu",
                "garmentCategory": "Phụ kiện",
                "genderAffinity": "UNISEX",
                "flatLayImageUrl": "http://127.0.0.1:4003/assets/garments/acc_2.png",
                "imageUrl": "http://127.0.0.1:4003/assets/garments/acc_2.png",
                "accessoryCutoutUrl": "http://127.0.0.1:4003/assets/garments/acc_2_cutout.png",
                "physicalWidthCm": 28,
            },
        }
        self.combos_cache: dict[str, dict[str, Any]] = {}
        self.media_uploads: list[dict[str, Any]] = []
        self.catalog_upserts: list[dict[str, Any]] = []
        self.bff_callbacks: list[dict[str, Any]] = []

    def seed_cached_combo(
        self,
        *,
        studio_model_id: str,
        top_product_id: str | None = None,
        bottom_product_id: str | None = None,
        one_piece_product_id: str | None = None,
        outerwear_product_id: str | None = None,
        render_source: str = "ADMIN_PREBAKE",
    ) -> str:
        combo_hash = compute_model_combo_hash(
            studio_model_id=studio_model_id,
            top_product_id=top_product_id,
            bottom_product_id=bottom_product_id,
            one_piece_product_id=one_piece_product_id,
            outerwear_product_id=outerwear_product_id,
        )
        model_code = self.models[studio_model_id]["code"]
        self.combos_cache[combo_hash] = {
            "id": f"combo-{combo_hash[:8]}",
            "comboHash": combo_hash,
            "studioModelId": studio_model_id,
            "topProductId": top_product_id,
            "bottomProductId": bottom_product_id,
            "onePieceProductId": one_piece_product_id,
            "outerwearProductId": outerwear_product_id,
            "frontImageUrl": f"http://127.0.0.1:9000/atelier-assets/model-combos/{model_code}/{combo_hash}.webp",
            "backImageUrl": None,
            "hotspots": [],
            "renderSource": render_source,
            "hitCount": 1,
            "isVerified": True,
        }
        return combo_hash

    def make_client_factory(self) -> Any:
        def _handler(request: httpx.Request) -> httpx.Response:
            port = request.url.port
            path = request.url.path

            # 1. catalog-lookbook (:4002)
            if port == 4002:
                if path == "/internal/model-styling/render-context":
                    qs = parse_qs(request.url.query.decode("utf-8"))
                    model_id = (qs.get("studioModelId") or [""])[0]
                    model = self.models.get(model_id)
                    if model is None:
                        return httpx.Response(404, json={"success": False, "code": "NOT_FOUND"})
                    top_id = (qs.get("topProductId") or [None])[0]
                    bottom_id = (qs.get("bottomProductId") or [None])[0]
                    one_piece_id = (qs.get("onePieceProductId") or [None])[0]
                    outerwear_id = (qs.get("outerwearProductId") or [None])[0]
                    acc_id = (qs.get("accessoryProductId") or [None])[0]

                    garments: list[dict[str, Any]] = []
                    for pid in (top_id, bottom_id, one_piece_id, outerwear_id, acc_id):
                        if pid and pid in self.products:
                            garments.append(dict(self.products[pid]))

                    combo_hash = compute_model_combo_hash(
                        studio_model_id=model_id,
                        top_product_id=top_id,
                        bottom_product_id=bottom_id,
                        one_piece_product_id=one_piece_id,
                        outerwear_product_id=outerwear_id,
                    )
                    existing = self.combos_cache.get(combo_hash)
                    overlay = None
                    if acc_id and acc_id in self.products:
                        overlay = {
                            "productId": acc_id,
                            "accessoryCutoutUrl": self.products[acc_id].get("accessoryCutoutUrl"),
                            "anchorZone": "HAND_GRIP",
                            "anchorXPct": 68,
                            "anchorYPct": 55,
                            "renderedWidthPct": 16.25,
                            "renderedHeightPct": 10.0,
                            "rotationDeg": -6,
                            "dropShadowCss": "drop-shadow(0 10px 14px rgba(28,20,16,0.22))",
                            "foregroundHandMaskUrl": model.get("foregroundHandMaskUrl"),
                            "handOcclusionEnabled": bool(model.get("foregroundHandMaskUrl")),
                            "physicalWidthCm": self.products[acc_id].get("physicalWidthCm", 24),
                        }
                    return httpx.Response(
                        200,
                        json={
                            "success": True,
                            "data": {
                                "studioModel": model,
                                "comboHash": combo_hash,
                                "existingCombo": existing,
                                "garments": garments,
                                "accessoryOverlay": overlay,
                            },
                        },
                    )

                if path.startswith("/v1/model-styling/combos/"):
                    ch = path.rsplit("/", 1)[-1]
                    combo = self.combos_cache.get(ch)
                    if combo is None:
                        return httpx.Response(404, json={"success": False, "code": "NOT_FOUND"})
                    return httpx.Response(200, json={"success": True, "data": {"combo": combo}})

                if path == "/internal/model-styling/combos/upsert-rendered":
                    body = json.loads(request.content.decode("utf-8"))
                    self.catalog_upserts.append(body)
                    ch = compute_model_combo_hash(
                        studio_model_id=body["studioModelId"],
                        top_product_id=body.get("topProductId"),
                        bottom_product_id=body.get("bottomProductId"),
                        one_piece_product_id=body.get("onePieceProductId"),
                        outerwear_product_id=body.get("outerwearProductId"),
                    )
                    combo_rec = {
                        "id": f"combo-{ch[:8]}",
                        "comboHash": ch,
                        "studioModelId": body["studioModelId"],
                        "topProductId": body.get("topProductId"),
                        "bottomProductId": body.get("bottomProductId"),
                        "onePieceProductId": body.get("onePieceProductId"),
                        "outerwearProductId": body.get("outerwearProductId"),
                        "frontImageUrl": body["frontImageUrl"],
                        "backImageUrl": body.get("backImageUrl"),
                        "hotspots": body.get("hotspots") or [],
                        "renderSource": body.get("renderSource", "USER_ONDEMAND_CACHE"),
                        "hitCount": 1,
                        "isVerified": bool(body.get("isVerified", False)),
                    }
                    self.combos_cache[ch] = combo_rec
                    return httpx.Response(201, json={"success": True, "data": {"combo": combo_rec}})

            # 2. media-pipeline (:4003)
            if port == 4003:
                if path == "/internal/media/model-combos":
                    body = json.loads(request.content.decode("utf-8"))
                    raw_img = base64.b64decode(body["imageBase64"])
                    assert raw_img[:4] == b"RIFF" and raw_img[8:12] == b"WEBP"
                    model_code = body["studioModelCode"]
                    combo_hash = body["comboHash"]
                    ext = body.get("format", "webp")
                    obj_key = f"model-combos/{model_code}/{combo_hash}.{ext}"
                    url = f"http://127.0.0.1:9000/atelier-assets/{obj_key}"
                    rec = {
                        "bucket": "atelier-assets",
                        "objectKey": obj_key,
                        "url": url,
                        "width": 768,
                        "height": 1024,
                        "byteSize": len(raw_img),
                        "contentType": "image/webp",
                    }
                    self.media_uploads.append({"request": body, "response": rec})
                    return httpx.Response(201, json={"success": True, "data": rec})

                if path.startswith("/assets/models/"):
                    data = self.base_female_png if "female" in path else self.base_male_png
                    return httpx.Response(200, content=data, headers={"content-type": "image/png"})
                if path.startswith("/assets/garments/"):
                    return httpx.Response(
                        200,
                        content=self.garment_png,
                        headers={"content-type": "image/png"},
                    )

            # 3. BFF realtime webhook (:4000)
            if port == 4000 and path == "/internal/realtime/model-styling/combo-updated":
                body = json.loads(request.content.decode("utf-8"))
                self.bff_callbacks.append(body)
                return httpx.Response(200, json={"ok": True})

            return httpx.Response(404, json={"error": f"Unhandled mock route {request.url}"})

        transport = httpx.MockTransport(_handler)

        def _factory(timeout_seconds: float) -> httpx.AsyncClient:
            return _RealAsyncClient(transport=transport, timeout=timeout_seconds)

        return _factory


class ControlledFakeVtonProvider(BaseVtonProvider):
    """
    Deterministic fake VTON provider with optional `asyncio.Event` gates so tests
    can freeze/release GPU execution with 0 flakiness and measure exact concurrency!
    """

    name = "controlled_fake_gpu"
    provider_type = "SELF_HOSTED_CATVTON_LOCAL"

    def __init__(self) -> None:
        self.calls: list[TryOnGenerationRequest] = []
        self.execution_order: list[str] = []
        self.current_concurrent = 0
        self.max_concurrent_observed = 0
        self._gate: asyncio.Event | None = None
        self._entered_event: asyncio.Event | None = None
        self._webp_step1 = make_image_bytes(width=768, height=1024, color=(200, 185, 170), fmt="WEBP")
        self._webp_step2 = make_image_bytes(width=768, height=1024, color=(180, 165, 150), fmt="WEBP")

    def arm_gate(self) -> tuple[asyncio.Event, asyncio.Event]:
        """Pause the NEXT synthesize call until release_event.set(); returns (entered_event, release_event)."""
        entered = asyncio.Event()
        release = asyncio.Event()
        self._entered_event = entered
        self._gate = release
        return entered, release

    async def synthesize(self, request: TryOnGenerationRequest) -> TryOnGenerationResult:
        self.current_concurrent += 1
        self.max_concurrent_observed = max(self.max_concurrent_observed, self.current_concurrent)
        try:
            self.calls.append(request)
            self.execution_order.append(request.job_id or request.garment_name)
            gate = self._gate
            entered = self._entered_event
            if gate is not None:
                self._gate = None
                self._entered_event = None
                if entered is not None:
                    entered.set()
                await gate.wait()
            else:
                await asyncio.sleep(0.005)
            out_bytes = self._webp_step1 if request.step_order == 1 else self._webp_step2
            return TryOnGenerationResult(
                result_bytes=out_bytes,
                content_type="image/webp",
                provider_used="SELF_HOSTED_CATVTON_LOCAL",
                provider_type="SELF_HOSTED_CATVTON_LOCAL",
                provider_badge=GENERATIVE_VTON_BADGE,
                latency_ms=15,
                clean_collar_applied=True,
                external_job_id=f"fake_{request.job_id}",
                estimated_cost_usd=0.0,
                width=768,
                height=1024,
            )
        finally:
            self.current_concurrent -= 1

    async def _generate_legacy_preview(self, request: VTONRequest) -> VTONResult:
        raise NotImplementedError


def _make_test_app_and_scheduler(
    tmp_path: Path,
    ecosystem: FakeEcosystemServices,
    provider: ControlledFakeVtonProvider,
) -> tuple[Any, VtonPriorityScheduler]:
    settings = Settings(
        _env_file=None,
        app_env="test",
        tryon_database_url="sqlite:///tryon_db",
        tryon_sqlite_path=str(tmp_path / "tryon_tier2.sqlite"),
        catalog_service_url="http://127.0.0.1:4002",
        media_service_url="http://127.0.0.1:4003",
        bff_url="http://127.0.0.1:4000",
        internal_service_secret="test-internal-secret",
        redis_url="redis://127.0.0.1:1/0",
        tryon_enable_background_purge=False,
        vton_provider="mock",
    )
    app = create_app(settings=settings)
    app.state.provider = provider
    scheduler = VtonPriorityScheduler(
        db=app.state.db,
        provider=provider,
        catalog_url="http://127.0.0.1:4002",
        media_url="http://127.0.0.1:4003",
        bff_url="http://127.0.0.1:4000",
        internal_secret="test-internal-secret",
        demand_signal_service=app.state.demand_signal_service,
        minio=app.state.minio,
        http_client_factory=ecosystem.make_client_factory(),
    )
    app.state.vton_priority_scheduler = scheduler
    app.state.worker_consumer.priority_scheduler = scheduler
    return app, scheduler


# =============================================================================
# 1. Pure Contract Parity Tests (Hash & Pre-GPU Safety Gate)
# =============================================================================


class TestPureContractParity:
    def test_canonical_combo_hash_excludes_accessory_and_normalizes_uuids(self) -> None:
        c1 = build_model_combo_canonical_string(
            studio_model_id=FEMALE_MODEL_ID.upper(),
            top_product_id=PROD_FEMALE_TOP_1.upper(),
            bottom_product_id=PROD_FEMALE_BOTTOM_1,
        )
        assert c1 == (
            f"model={FEMALE_MODEL_ID}|one_piece=none|"
            f"top={PROD_FEMALE_TOP_1}|bottom={PROD_FEMALE_BOTTOM_1}|outerwear=none"
        )
        h1 = compute_model_combo_hash(
            studio_model_id=FEMALE_MODEL_ID,
            top_product_id=PROD_FEMALE_TOP_1,
            bottom_product_id=PROD_FEMALE_BOTTOM_1,
        )
        assert len(h1) == 64
        assert h1 == compute_model_combo_hash(
            studio_model_id=FEMALE_MODEL_ID.upper(),
            top_product_id=PROD_FEMALE_TOP_1.upper(),
            bottom_product_id=PROD_FEMALE_BOTTOM_1,
        )

    def test_validate_model_combo_for_gpu_render_guards(self) -> None:
        # 1. Accessory blocked
        res_acc = validate_model_combo_for_gpu_render(
            studio_model_gender="FEMALE",
            slots_with_meta=[
                {"slot": "ACCESSORY", "productId": PROD_ACCESSORY_1, "genderAffinity": "UNISEX"}
            ],
        )
        assert not res_acc.valid and res_acc.code == "ACCESSORY_NOT_ALLOWED_ON_GPU"

        # 2. Empty blocked
        res_empty = validate_model_combo_for_gpu_render(
            studio_model_gender="FEMALE",
            slots_with_meta=[],
        )
        assert not res_empty.valid and res_empty.code == "EMPTY_MAIN_GARMENTS"

        # 3. Conflicting ONE_PIECE + TOP blocked
        res_conflict = validate_model_combo_for_gpu_render(
            studio_model_gender="FEMALE",
            slots_with_meta=[
                {"slot": "ONE_PIECE", "productId": PROD_FEMALE_DRESS_1, "genderAffinity": "FEMALE"},
                {"slot": "TOP", "productId": PROD_FEMALE_TOP_1, "genderAffinity": "FEMALE"},
            ],
        )
        assert not res_conflict.valid and res_conflict.code == "CONFLICTING_ONE_PIECE_AND_SEPARATES"

        # 4. Female ONE_PIECE on MALE model blocked
        res_gender = validate_model_combo_for_gpu_render(
            studio_model_gender="MALE",
            slots_with_meta=[
                {
                    "slot": "ONE_PIECE",
                    "productId": PROD_FEMALE_DRESS_1,
                    "genderAffinity": "FEMALE",
                    "title": "Đầm Lụa Dự Tiệc",
                }
            ],
        )
        assert not res_gender.valid and res_gender.code == "MODEL_GARMENT_GENDER_MISMATCH"

        # 5. UNISEX outerwear valid on both MALE and FEMALE
        res_unisex_m = validate_model_combo_for_gpu_render(
            studio_model_gender="MALE",
            slots_with_meta=[
                {"slot": "TOP", "productId": PROD_MALE_TOP_1, "genderAffinity": "MALE"},
                {"slot": "OUTERWEAR", "productId": PROD_UNISEX_OUTER_1, "genderAffinity": "UNISEX"},
            ],
        )
        assert res_unisex_m.valid and len(res_unisex_m.main_garment_slots) == 2


# =============================================================================
# 2. Write-Through Shared Cache, Zero-PII Isolation & HTTP Endpoints (DoD 2)
# =============================================================================


class TestWriteThroughSharedCacheAndEndpoints:
    async def test_write_through_shared_cache_customer_a_then_customer_b_zero_gpu(
        self,
        tmp_path: Path,
    ) -> None:
        ecosystem = FakeEcosystemServices()
        provider = ControlledFakeVtonProvider()
        app, scheduler = _make_test_app_and_scheduler(tmp_path, ecosystem, provider)

        await app.state.db.initialize()
        await scheduler.start()
        try:
            transport = httpx.ASGITransport(app=app)
            async with _RealAsyncClient(transport=transport, base_url="http://test") as client:
                # Customer A: CACHE MISS on TOP + BOTTOM + ACCESSORY (ACCESSORY must NOT hit GPU)
                resp_a = await client.post(
                    "/v1/model-styling/render-combo",
                    headers={
                        "x-internal-secret": "test-internal-secret",
                        "x-user-id": "customer-a",
                    },
                    json={
                        "studioModelId": FEMALE_MODEL_ID,
                        "topProductId": PROD_FEMALE_TOP_1,
                        "bottomProductId": PROD_FEMALE_BOTTOM_1,
                        "accessoryProductId": PROD_ACCESSORY_1,
                        "qualityMode": "fast",
                    },
                )
                assert resp_a.status_code == 202
                body_a = resp_a.json()
                job_id_a = body_a["jobId"]
                assert body_a["priorityClass"] == "P2_MODEL_COMBO_ONDEMAND"
                assert body_a["renderTier"] == "TIER2_ONDEMAND_AI"
                assert body_a["accessoryOverlay"]["productId"] == PROD_ACCESSORY_1

                await scheduler.wait_for_job(job_id_a)

                # Verify sequential Base Model Anchor execution: TOP -> BOTTOM (2 steps, 0 ACCESSORY!)
                assert len(provider.calls) == 2
                assert provider.calls[0].cloth_type == "upper"
                assert provider.calls[0].garment_slot == "TOP"
                assert provider.calls[0].person_bytes == ecosystem.base_female_png
                assert provider.calls[0].segformer_mask_url == ecosystem.models[FEMALE_MODEL_ID]["segformerMaskUrl"]
                assert provider.calls[1].cloth_type == "lower"
                assert provider.calls[1].garment_slot == "BOTTOM"
                # Step 2 uses output of Step 1 (NOT raw base model!)
                assert provider.calls[1].person_bytes == provider._webp_step1

                # Verify media-pipeline upload strictly to `atelier-assets` (NEVER `atelier-private-tryon`)
                assert len(ecosystem.media_uploads) == 1
                upload_resp = ecosystem.media_uploads[0]["response"]
                assert upload_resp["bucket"] == "atelier-assets"
                assert "atelier-private-tryon" not in upload_resp["url"]
                assert upload_resp["objectKey"].startswith(
                    f"model-combos/LEGACY_STUDIO_01/{body_a['comboHash']}."
                )

                # Verify write-through upsert into catalog-lookbook with USER_ONDEMAND_CACHE & isVerified=True
                assert len(ecosystem.catalog_upserts) == 1
                assert ecosystem.catalog_upserts[0]["renderSource"] == "USER_ONDEMAND_CACHE"
                assert ecosystem.catalog_upserts[0]["isVerified"] is True
                assert ecosystem.catalog_upserts[0]["frontImageUrl"] == upload_resp["url"]

                # Verify BFF realtime webhook emitted SUCCEEDED with authenticated userId
                assert any(
                    cb["event"] == "model-styling:combo-updated"
                    and cb["jobId"] == job_id_a
                    and cb["status"] == "SUCCEEDED"
                    and cb.get("userId") == "customer-a"
                    and "customer-a" in (cb.get("subscriberUserIds") or [])
                    for cb in ecosystem.bff_callbacks
                )

                # Verify Zero-PII demand events persisted in tryon_demand_events
                async with app.state.db.session() as db_sess:
                    demand_rows = (
                        await db_sess.execute(
                            select(TryOnDemandEvent).where(
                                TryOnDemandEvent.session_id == job_id_a
                            )
                        )
                    ).scalars().all()
                assert {r.product_id for r in demand_rows} == {
                    PROD_FEMALE_TOP_1,
                    PROD_FEMALE_BOTTOM_1,
                }
                assert all(r.user_id == "customer-a" for r in demand_rows)

                # Poll GET /render-jobs/{job_id_a}
                poll_resp = await client.get(f"/v1/model-styling/render-jobs/{job_id_a}")
                assert poll_resp.status_code == 200
                poll_data = poll_resp.json()
                assert poll_data["status"] == "SUCCEEDED"
                assert poll_data["resultImageUrl"] == upload_resp["url"]
                assert poll_data["comboRecord"]["renderSource"] == "USER_ONDEMAND_CACHE"
                assert poll_data["comboRecord"]["isVerified"] is True

                # Customer B calls SAME main combo (with DIFFERENT accessory) -> CACHE_HIT (200), 0 GPU!
                gpu_calls_before_b = len(provider.calls)
                resp_b = await client.post(
                    "/v1/model-styling/render-combo",
                    headers={
                        "x-internal-secret": "test-internal-secret",
                        "x-user-id": "customer-b",
                    },
                    json={
                        "studioModelId": FEMALE_MODEL_ID,
                        "topProductId": PROD_FEMALE_TOP_1,
                        "bottomProductId": PROD_FEMALE_BOTTOM_1,
                        "accessoryProductId": PROD_ACCESSORY_2,
                        "qualityMode": "fast",
                    },
                )
                assert resp_b.status_code == 200
                body_b = resp_b.json()
                assert body_b["status"] == "CACHE_HIT"
                assert body_b["renderTier"] == "TIER1_PREBAKED_CACHE"
                assert body_b["resultImageUrl"] == upload_resp["url"]
                assert body_b["accessoryOverlay"]["productId"] == PROD_ACCESSORY_2
                assert len(provider.calls) == gpu_calls_before_b  # ZERO new GPU calls!

                # Unknown job -> 404; bad internal secret -> 401
                assert (await client.get("/v1/model-styling/render-jobs/does-not-exist")).status_code == 404
                bad_sec = await client.post(
                    "/v1/model-styling/render-combo",
                    headers={"x-internal-secret": "wrong-secret"},
                    json={"studioModelId": FEMALE_MODEL_ID, "onePieceProductId": PROD_FEMALE_DRESS_1},
                )
                assert bad_sec.status_code == 401
        finally:
            await scheduler.stop()
            await app.state.db.close()

    async def test_render_combo_endpoint_honors_p3_priority_and_clamps_p1_to_p2(
        self,
        tmp_path: Path,
    ) -> None:
        ecosystem = FakeEcosystemServices()
        provider = ControlledFakeVtonProvider()
        app, scheduler = _make_test_app_and_scheduler(tmp_path, ecosystem, provider)

        await app.state.db.initialize()
        await scheduler.start()
        try:
            transport = httpx.ASGITransport(app=app)
            async with _RealAsyncClient(transport=transport, base_url="http://test") as client:
                # 1. Body priorityClass="P3_ADMIN_PREBAKE_BATCH" -> honored as P3 & upserted as ADMIN_PREBAKE + isVerified=True
                resp_body_p3 = await client.post(
                    "/v1/model-styling/render-combo",
                    headers={"x-internal-secret": "test-internal-secret"},
                    json={
                        "studioModelId": FEMALE_MODEL_ID,
                        "topProductId": PROD_FEMALE_TOP_1,
                        "priorityClass": "P3_ADMIN_PREBAKE_BATCH",
                        "qualityMode": "fast",
                    },
                )
                assert resp_body_p3.status_code == 202
                body_p3 = resp_body_p3.json()
                assert body_p3["priorityClass"] == "P3_ADMIN_PREBAKE_BATCH"
                await scheduler.wait_for_job(body_p3["jobId"])
                assert ecosystem.catalog_upserts[-1]["renderSource"] == "ADMIN_PREBAKE"
                assert ecosystem.catalog_upserts[-1]["isVerified"] is True

                # 2. Header x-vton-priority-class="P3_ADMIN_PREBAKE_BATCH" -> honored as P3
                resp_hdr_p3 = await client.post(
                    "/v1/model-styling/render-combo",
                    headers={
                        "x-internal-secret": "test-internal-secret",
                        "x-vton-priority-class": "P3_ADMIN_PREBAKE_BATCH",
                    },
                    json={
                        "studioModelId": FEMALE_MODEL_ID,
                        "topProductId": PROD_FEMALE_TOP_2,
                        "qualityMode": "fast",
                    },
                )
                assert resp_hdr_p3.status_code == 202
                hdr_p3 = resp_hdr_p3.json()
                assert hdr_p3["priorityClass"] == "P3_ADMIN_PREBAKE_BATCH"
                await scheduler.wait_for_job(hdr_p3["jobId"])
                assert ecosystem.catalog_upserts[-1]["renderSource"] == "ADMIN_PREBAKE"
                assert ecosystem.catalog_upserts[-1]["isVerified"] is True

                # 3. Attempt to escalate to P1_PRIVATE_USER_TRYON in body -> clamped to P2_MODEL_COMBO_ONDEMAND
                resp_body_p1 = await client.post(
                    "/v1/model-styling/render-combo",
                    headers={"x-internal-secret": "test-internal-secret"},
                    json={
                        "studioModelId": FEMALE_MODEL_ID,
                        "onePieceProductId": PROD_FEMALE_DRESS_1,
                        "priorityClass": "P1_PRIVATE_USER_TRYON",
                        "qualityMode": "fast",
                    },
                )
                assert resp_body_p1.status_code == 202
                body_p1 = resp_body_p1.json()
                assert body_p1["priorityClass"] == "P2_MODEL_COMBO_ONDEMAND"
                await scheduler.wait_for_job(body_p1["jobId"])
                assert ecosystem.catalog_upserts[-1]["renderSource"] == "USER_ONDEMAND_CACHE"
                assert ecosystem.catalog_upserts[-1]["isVerified"] is True

                # 4. Attempt to escalate to P1_PRIVATE_USER_TRYON via header -> clamped to P2_MODEL_COMBO_ONDEMAND
                resp_hdr_p1 = await client.post(
                    "/v1/model-styling/render-combo",
                    headers={
                        "x-internal-secret": "test-internal-secret",
                        "x-vton-priority-class": "P1_PRIVATE_USER_TRYON",
                    },
                    json={
                        "studioModelId": MALE_MODEL_ID,
                        "topProductId": PROD_MALE_TOP_1,
                        "qualityMode": "fast",
                    },
                )
                assert resp_hdr_p1.status_code == 202
                hdr_p1 = resp_hdr_p1.json()
                assert hdr_p1["priorityClass"] == "P2_MODEL_COMBO_ONDEMAND"
                await scheduler.wait_for_job(hdr_p1["jobId"])
                assert ecosystem.catalog_upserts[-1]["renderSource"] == "USER_ONDEMAND_CACHE"
                assert ecosystem.catalog_upserts[-1]["isVerified"] is True
        finally:
            await scheduler.stop()
            await app.state.db.close()


# =============================================================================
# 3. Single-Flight Coalescing, Priority Queue P1 > P2 > P3 & Per-User Supersede (DoD 3)
# =============================================================================


class TestPriorityQueueCoalescingAndSupersede:
    async def test_single_flight_coalescing_runs_gpu_exactly_once(
        self,
        tmp_path: Path,
    ) -> None:
        ecosystem = FakeEcosystemServices()
        provider = ControlledFakeVtonProvider()
        app, scheduler = _make_test_app_and_scheduler(tmp_path, ecosystem, provider)

        await app.state.db.initialize()
        await scheduler.start()
        try:
            entered, release = provider.arm_gate()
            transport = httpx.ASGITransport(app=app)
            async with _RealAsyncClient(transport=transport, base_url="http://test") as client:
                payload = {
                    "studioModelId": FEMALE_MODEL_ID,
                    "onePieceProductId": PROD_FEMALE_DRESS_1,
                    "qualityMode": "fast",
                }
                # Fire 2 concurrent requests for the EXACT same uncached combo_hash
                r1, r2 = await asyncio.gather(
                    client.post(
                        "/v1/model-styling/render-combo",
                        headers={
                            "x-internal-secret": "test-internal-secret",
                            "x-user-id": "user-1",
                        },
                        json=payload,
                    ),
                    client.post(
                        "/v1/model-styling/render-combo",
                        headers={
                            "x-internal-secret": "test-internal-secret",
                            "x-user-id": "user-2",
                        },
                        json=payload,
                    ),
                )
                assert r1.status_code == 202
                assert r2.status_code == 202
                assert r1.json()["jobId"] == r2.json()["jobId"]

                await asyncio.wait_for(entered.wait(), timeout=5.0)
                release.set()
                await scheduler.wait_for_job(r1.json()["jobId"])

                # CatVTON ran EXACTLY ONCE for the single-flight coalesced combo!
                assert len(provider.calls) == 1
                assert provider.max_concurrent_observed == 1
                # Both coalesced users are notified in BFF Socket.io callback
                assert any(
                    cb["status"] == "SUCCEEDED"
                    and set(cb.get("subscriberUserIds") or []) == {"user-1", "user-2"}
                    for cb in ecosystem.bff_callbacks
                )
        finally:
            await scheduler.stop()
            await app.state.db.close()

    async def test_priority_order_p1_gt_p2_gt_p3_and_max_concurrency_1(
        self,
        tmp_path: Path,
    ) -> None:
        ecosystem = FakeEcosystemServices()
        provider = ControlledFakeVtonProvider()
        app, scheduler = _make_test_app_and_scheduler(tmp_path, ecosystem, provider)

        await app.state.db.initialize()
        await scheduler.start()
        try:
            execution_trace: list[str] = []
            concurrent_now = 0
            peak_concurrent = 0

            # Hold GPU slot busy with an initial blocker job
            blocker_entered = asyncio.Event()
            blocker_release = asyncio.Event()

            async def _run_blocker() -> None:
                nonlocal concurrent_now, peak_concurrent
                async with scheduler.acquire_gpu_slot("P3_ADMIN_PREBAKE_BATCH", job_id="blocker"):
                    concurrent_now += 1
                    peak_concurrent = max(peak_concurrent, concurrent_now)
                    execution_trace.append("BLOCKER")
                    blocker_entered.set()
                    await blocker_release.wait()
                    concurrent_now -= 1

            blocker_task = asyncio.create_task(_run_blocker())
            await asyncio.wait_for(blocker_entered.wait(), timeout=5.0)

            # Instrument provider.synthesize to record P2 and P3 arrivals in execution_trace
            orig_synthesize = provider.synthesize

            async def _tracked_synthesize(req: TryOnGenerationRequest) -> TryOnGenerationResult:
                nonlocal concurrent_now, peak_concurrent
                concurrent_now += 1
                peak_concurrent = max(peak_concurrent, concurrent_now)
                try:
                    # Identify P2 vs P3 by garment product name
                    if req.garment_name == ecosystem.products[PROD_FEMALE_DRESS_1]["title"]:
                        execution_trace.append("P3")
                    else:
                        execution_trace.append("P2")
                    return await orig_synthesize(req)
                finally:
                    concurrent_now -= 1

            provider.synthesize = _tracked_synthesize  # type: ignore[method-assign]

            # 1. Enqueue P3 first (admin pre-bake)
            p3_dto, p3_status = await scheduler.request_combo_render(
                studio_model_id=FEMALE_MODEL_ID,
                one_piece_product_id=PROD_FEMALE_DRESS_1,
                priority_class="P3_ADMIN_PREBAKE_BATCH",
                quality_mode="fast",
            )
            assert p3_status == 202

            # 2. Enqueue P2 second (shopper on-demand)
            p2_dto, p2_status = await scheduler.request_combo_render(
                studio_model_id=FEMALE_MODEL_ID,
                top_product_id=PROD_FEMALE_TOP_1,
                priority_class="P2_MODEL_COMBO_ONDEMAND",
                requested_by_user_id="shopper-p2",
                quality_mode="fast",
            )
            assert p2_status == 202

            # 3. Enqueue P1 third (private customer try-on via acquire_gpu_slot)
            async def _run_p1_private() -> None:
                nonlocal concurrent_now, peak_concurrent
                async with scheduler.acquire_gpu_slot("P1_PRIVATE_USER_TRYON", job_id="p1-priv"):
                    concurrent_now += 1
                    peak_concurrent = max(peak_concurrent, concurrent_now)
                    execution_trace.append("P1")
                    await asyncio.sleep(0.01)
                    concurrent_now -= 1

            p1_task = asyncio.create_task(_run_p1_private())
            # Give tasks a beat to enqueue on the priority heap
            for _ in range(5):
                await asyncio.sleep(0.005)

            # Verify live queue stats while blocker still holds GPU!
            stats = scheduler.get_queue_stats()
            assert stats == {
                "activeGpuJobs": 1,
                "maxConcurrentGpuJobs": 1,
                "queuedP1": 1,
                "queuedP2": 1,
                "queuedP3": 1,
            }

            # The Ollama guard (OllamaModelClient) reads the same number from /health
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url="http://test"
            ) as client:
                assert (await client.get("/health")).json()["activeGpuJobs"] == 1

            # Release blocker -> strictly P1 -> P2 -> P3 with peak concurrency == 1!
            blocker_release.set()
            await asyncio.gather(blocker_task, p1_task)
            await scheduler.wait_all()

            assert execution_trace == ["BLOCKER", "P1", "P2", "P3"]
            assert peak_concurrent == 1
            assert provider.max_concurrent_observed == 1
            assert scheduler.get_queue_stats()["activeGpuJobs"] == 0
        finally:
            await scheduler.stop()
            await app.state.db.close()

    async def test_start_fails_jobs_and_batches_orphaned_by_previous_process(
        self,
        tmp_path: Path,
    ) -> None:
        app, scheduler = _make_test_app_and_scheduler(
            tmp_path, FakeEcosystemServices(), ControlledFakeVtonProvider()
        )
        db = app.state.db
        await db.initialize()
        try:
            async with db.session() as sess:
                for status in ("RENDERING", "QUEUED", "SUCCEEDED"):
                    sess.add(
                        ModelComboRenderJob(
                            id=f"job-{status}",
                            combo_hash=status,
                            studio_model_id=FEMALE_MODEL_ID,
                            priority_class="P3_ADMIN_PREBAKE_BATCH",
                            status=status,
                        )
                    )
                sess.add(
                    AdminPrebakeBatch(
                        id="batch-1",
                        studio_model_id=FEMALE_MODEL_ID,
                        total_combos=3,
                        completed_combos=1,
                        status="RUNNING",
                    )
                )
                await sess.commit()

            await scheduler.start()

            for job_id in ("job-RENDERING", "job-QUEUED"):
                job = await scheduler.get_render_job(job_id)
                assert job is not None and job["status"] == "FAILED"
            done = await scheduler.get_render_job("job-SUCCEEDED")
            assert done is not None and done["status"] == "SUCCEEDED"
            async with db.session() as sess:
                batch = await sess.get(AdminPrebakeBatch, "batch-1")
                assert (batch.status, batch.failed_combos) == ("PARTIAL_FAILED", 2)
        finally:
            await scheduler.stop()
            await db.close()

    async def test_per_user_supersede_cancels_queued_p2_and_runs_only_latest(
        self,
        tmp_path: Path,
    ) -> None:
        ecosystem = FakeEcosystemServices()
        provider = ControlledFakeVtonProvider()
        app, scheduler = _make_test_app_and_scheduler(tmp_path, ecosystem, provider)

        await app.state.db.initialize()
        await scheduler.start()
        try:
            # Hold GPU busy so user's P2 job #1 remains QUEUED
            blocker_entered = asyncio.Event()
            blocker_release = asyncio.Event()

            async def _blocker() -> None:
                async with scheduler.acquire_gpu_slot("P1_PRIVATE_USER_TRYON", job_id="hold"):
                    blocker_entered.set()
                    await blocker_release.wait()

            blocker_task = asyncio.create_task(_blocker())
            await asyncio.wait_for(blocker_entered.wait(), timeout=5.0)

            transport = httpx.ASGITransport(app=app)
            async with _RealAsyncClient(transport=transport, base_url="http://test") as client:
                # User U1 sends P2 job #1 (Top 1) -> stays QUEUED
                r1 = await client.post(
                    "/v1/model-styling/render-combo",
                    headers={
                        "x-internal-secret": "test-internal-secret",
                        "x-user-id": "user-u1",
                    },
                    json={
                        "studioModelId": FEMALE_MODEL_ID,
                        "topProductId": PROD_FEMALE_TOP_1,
                        "qualityMode": "fast",
                    },
                )
                assert r1.status_code == 202
                job1_id = r1.json()["jobId"]
                assert r1.json()["status"] == "QUEUED"

                # User U1 changes mind and sends P2 job #2 (Top 2) while job #1 is still QUEUED
                r2 = await client.post(
                    "/v1/model-styling/render-combo",
                    headers={
                        "x-internal-secret": "test-internal-secret",
                        "x-user-id": "user-u1",
                    },
                    json={
                        "studioModelId": FEMALE_MODEL_ID,
                        "topProductId": PROD_FEMALE_TOP_2,
                        "qualityMode": "fast",
                    },
                )
                assert r2.status_code == 202
                job2_id = r2.json()["jobId"]
                assert job2_id != job1_id

                # Immediately job #1 is CANCELLED_SUPERSEDED in DB!
                j1_status = await client.get(f"/v1/model-styling/render-jobs/{job1_id}")
                assert j1_status.status_code == 200
                assert j1_status.json()["status"] == "CANCELLED_SUPERSEDED"

                # Release blocker -> ONLY job #2 executes on GPU!
                blocker_release.set()
                await blocker_task
                await scheduler.wait_all()

                j2_status = await client.get(f"/v1/model-styling/render-jobs/{job2_id}")
                assert j2_status.status_code == 200
                assert j2_status.json()["status"] == "SUCCEEDED"

                # Confirm job #1 NEVER touched GPU (only 1 call total, for Top 2)
                assert len(provider.calls) == 1
                assert provider.calls[0].garment_name == ecosystem.products[PROD_FEMALE_TOP_2]["title"]
        finally:
            await scheduler.stop()
            await app.state.db.close()

    async def test_single_flight_promotes_queued_p3_to_p2_when_shopper_requests(
        self,
        tmp_path: Path,
    ) -> None:
        ecosystem = FakeEcosystemServices()
        provider = ControlledFakeVtonProvider()
        app, scheduler = _make_test_app_and_scheduler(tmp_path, ecosystem, provider)

        await app.state.db.initialize()
        await scheduler.start()
        try:
            blocker_entered = asyncio.Event()
            blocker_release = asyncio.Event()

            async def _blocker() -> None:
                async with scheduler.acquire_gpu_slot("P1_PRIVATE_USER_TRYON", job_id="hold-promo"):
                    blocker_entered.set()
                    await blocker_release.wait()

            blocker_task = asyncio.create_task(_blocker())
            await asyncio.wait_for(blocker_entered.wait(), timeout=5.0)

            # Enqueue P3 job A (dress) then P3 job B (top1)
            p3_a, _ = await scheduler.request_combo_render(
                studio_model_id=FEMALE_MODEL_ID,
                one_piece_product_id=PROD_FEMALE_DRESS_1,
                priority_class="P3_ADMIN_PREBAKE_BATCH",
            )
            p3_b, _ = await scheduler.request_combo_render(
                studio_model_id=FEMALE_MODEL_ID,
                top_product_id=PROD_FEMALE_TOP_1,
                priority_class="P3_ADMIN_PREBAKE_BATCH",
            )

            # Shopper requests P2 for job B's exact combo -> coalesces + upgrades P3 -> P2!
            p2_b, status_code = await scheduler.request_combo_render(
                studio_model_id=FEMALE_MODEL_ID,
                top_product_id=PROD_FEMALE_TOP_1,
                priority_class="P2_MODEL_COMBO_ONDEMAND",
                requested_by_user_id="vip-shopper",
            )
            assert status_code == 202
            assert p2_b["jobId"] == p3_b["jobId"]
            assert p2_b["priorityClass"] == "P2_MODEL_COMBO_ONDEMAND"

            # Release blocker -> promoted job B runs BEFORE older P3 job A!
            blocker_release.set()
            await blocker_task
            await scheduler.wait_all()

            assert len(provider.calls) == 2
            assert provider.calls[0].job_id.startswith(p3_b["jobId"])
            assert provider.calls[1].job_id.startswith(p3_a["jobId"])
        finally:
            await scheduler.stop()
            await app.state.db.close()


# =============================================================================
# 4. Pre-GPU Gender Guard via HTTP Endpoint (DoD 4)
# =============================================================================


class TestPreGpuGenderGuardEndpoint:
    async def test_female_dress_on_male_model_returns_422_and_zero_gpu_calls(
        self,
        tmp_path: Path,
    ) -> None:
        ecosystem = FakeEcosystemServices()
        provider = ControlledFakeVtonProvider()
        app, scheduler = _make_test_app_and_scheduler(tmp_path, ecosystem, provider)

        await app.state.db.initialize()
        await scheduler.start()
        try:
            transport = httpx.ASGITransport(app=app)
            async with _RealAsyncClient(transport=transport, base_url="http://test") as client:
                resp = await client.post(
                    "/v1/model-styling/render-combo",
                    json={
                        "studioModelId": MALE_MODEL_ID,
                        "onePieceProductId": PROD_FEMALE_DRESS_1,
                        "qualityMode": "fast",
                    },
                )
                assert resp.status_code == 422
                data = resp.json()
                assert data["code"] == "MODEL_GARMENT_GENDER_MISMATCH"
                assert data["error"]["code"] == "MODEL_GARMENT_GENDER_MISMATCH"
                assert len(provider.calls) == 0

                # Accessory-only request also blocked with 422 ACCESSORY_NOT_ALLOWED_ON_GPU
                resp_acc = await client.post(
                    "/v1/model-styling/render-combo",
                    json={
                        "studioModelId": FEMALE_MODEL_ID,
                        "accessoryProductId": PROD_ACCESSORY_1,
                    },
                )
                assert resp_acc.status_code == 422
                assert resp_acc.json()["code"] == "ACCESSORY_NOT_ALLOWED_ON_GPU"
                assert len(provider.calls) == 0
        finally:
            await scheduler.stop()
            await app.state.db.close()


# =============================================================================
# 5. Admin Pre-bake Matrix (DoD 5)
# =============================================================================


class TestAdminPrebakeMatrix:
    async def test_prebake_matrix_skips_cached_filters_gender_and_completes_p3_batch(
        self,
        tmp_path: Path,
    ) -> None:
        ecosystem = FakeEcosystemServices()
        # Pre-seed 1 combo already cached in model_outfit_combos
        ecosystem.seed_cached_combo(
            studio_model_id=FEMALE_MODEL_ID,
            top_product_id=PROD_FEMALE_TOP_1,
            bottom_product_id=PROD_FEMALE_BOTTOM_1,
            render_source="STUDIO_PHOTO",
        )
        provider = ControlledFakeVtonProvider()
        app, scheduler = _make_test_app_and_scheduler(tmp_path, ecosystem, provider)

        await app.state.db.initialize()
        await scheduler.start()
        try:
            transport = httpx.ASGITransport(app=app)
            async with _RealAsyncClient(transport=transport, base_url="http://test") as client:
                # 3 candidate tops (2 valid FEMALE + 1 invalid MALE) x 2 FEMALE bottoms
                # Valid gender matrix = 2 x 2 = 4 combos: 1 already cached -> 3 queued at P3!
                resp = await client.post(
                    "/v1/model-styling/prebake-batches",
                    headers={
                        "x-internal-secret": "test-internal-secret",
                        "x-user-id": "admin-stylist-01",
                        "x-actor-roles": "CATALOG_AI_OPERATOR",
                    },
                    json={
                        "presetId": "33333333-3333-4333-8333-333333333333",
                        "studioModelId": FEMALE_MODEL_ID,
                        "candidateTopIds": [PROD_FEMALE_TOP_1, PROD_FEMALE_TOP_2, PROD_MALE_TOP_1],
                        "candidateBottomIds": [PROD_FEMALE_BOTTOM_1, PROD_FEMALE_BOTTOM_2],
                        "qualityMode": "hd",
                    },
                )
                assert resp.status_code == 202
                batch_init = resp.json()
                batch_id = batch_init["batchId"]
                assert batch_init["totalCombos"] == 4
                assert batch_init["cachedSkippedCombos"] == 1
                assert len(batch_init["jobIds"]) == 3
                assert batch_init["createdBy"] == "admin-stylist-01"

                await scheduler.wait_all()

                # Poll batch progress
                poll = await client.get(f"/v1/model-styling/prebake-batches/{batch_id}")
                assert poll.status_code == 200
                done = poll.json()
                assert done["status"] == "COMPLETED"
                assert done["totalCombos"] == 4
                assert done["cachedSkippedCombos"] == 1
                assert done["completedCombos"] == 3
                assert done["failedCombos"] == 0

                # All 3 newly rendered combos were written through with renderSource == ADMIN_PREBAKE & isVerified == True
                assert len(ecosystem.catalog_upserts) == 3
                assert all(u["renderSource"] == "ADMIN_PREBAKE" for u in ecosystem.catalog_upserts)
                assert all(u["isVerified"] is True for u in ecosystem.catalog_upserts)
                # Pure P3 admin pre-bake jobs with 0 live customer subscribers do NOT spam BFF user-room webhook
                assert len(ecosystem.bff_callbacks) == 0

                # Verify queue-stats endpoint returns expected schema
                qs_resp = await client.get("/v1/model-styling/queue-stats")
                assert qs_resp.status_code == 200
                assert qs_resp.json()["maxConcurrentGpuJobs"] == 1
                assert qs_resp.json()["activeGpuJobs"] == 0

                # Unknown batch -> 404
                assert (await client.get("/v1/model-styling/prebake-batches/unknown-id")).status_code == 404
        finally:
            await scheduler.stop()
            await app.state.db.close()

    async def test_load_public_asset_bytes_supports_studio_looks_and_seed_aliases(
        self,
        tmp_path: Path,
    ) -> None:
        ecosystem = FakeEcosystemServices()
        provider = ControlledFakeVtonProvider()
        app, scheduler = _make_test_app_and_scheduler(tmp_path, ecosystem, provider)

        await app.state.db.initialize()
        # Direct real studio-looks Male files on disk (female static assets were pruned)
        try:
            male_front = await scheduler._load_public_asset_bytes(
                "/studio-looks/model-male-base.webp"
            )
            male_back = await scheduler._load_public_asset_bytes(
                "/studio-looks/model-male-back.webp"
            )
            assert len(male_front) > 1000
            assert len(male_back) > 1000

            # Seed aliases emitted by catalog-lookbook model-styling-seed.ts
            male_alias = await scheduler._load_public_asset_bytes(
                "/studio-looks/base-model-male-front.jpg"
            )
            male_back_alias = await scheduler._load_public_asset_bytes(
                "/studio-looks/base-model-male-back.jpg"
            )
            assert len(male_alias) > 1000
            assert len(male_back_alias) > 1000

            # Non-wearable TryOnGarmentCategory.NONE / FOOTWEAR blocked from GPU queue
            none_check = validate_model_combo_for_gpu_render(
                studio_model_gender="MALE",
                slots_with_meta=[
                    {
                        "slot": "TOP",
                        "productId": "nuoc-hoa-nam-edp-no-01",
                        "garmentCategory": "NONE",
                        "genderAffinity": "MALE",
                    }
                ],
            )
            assert not none_check.valid and none_check.code == "ACCESSORY_NOT_ALLOWED_ON_GPU"

            # Men's fashion prompt translates "sơ mi" -> men's button-down dress shirt (never tailored blouse/dress)
            shirt_prompt = build_english_garment_prompt("Áo Sơ Mi Nam Oxford Tay Dài")
            assert "men's button-down dress shirt" in shirt_prompt
            assert "tailored blouse" not in shirt_prompt
            assert "midi dress" not in shirt_prompt

            # Path traversal and unauthorized paths stay strictly blocked
            with pytest.raises(ValueError):
                await scheduler._load_public_asset_bytes("/studio-looks/../../.env")
            with pytest.raises(ValueError):
                await scheduler._load_public_asset_bytes("/unauthorized-root.png")
        finally:
            await app.state.db.close()


# =============================================================================
# 6. Alembic 0005 Idempotent Migration Verification
# =============================================================================


class TestAlembic0005Migration:
    def test_alembic_0005_upgrade_idempotent_and_downgrade(self, tmp_path: Path) -> None:
        import importlib.util

        mig_path = (
            Path(__file__).resolve().parents[1]
            / "alembic"
            / "versions"
            / "0005_model_combo_render_queue.py"
        )
        spec = importlib.util.spec_from_file_location("mig_0005", mig_path)
        assert spec is not None and spec.loader is not None
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        assert mod.revision == "0005_model_combo_render_queue"
        assert mod.down_revision == "0004_sync_tryon_session_phase5_columns"

        engine = create_engine(f"sqlite:///{(tmp_path / 'alembic_0005.sqlite').as_posix()}")
        try:
            with engine.begin() as conn:
                ctx = MigrationContext.configure(conn)
                with Operations.context(ctx):
                    # First upgrade creates both tables + indexes
                    mod.upgrade()
                    # Second upgrade is 100% idempotent via sa.inspect()
                    mod.upgrade()

            insp = inspect(engine)
            assert insp.has_table("model_combo_render_jobs")
            assert insp.has_table("admin_prebake_batches")
            job_cols = {c["name"] for c in insp.get_columns("model_combo_render_jobs")}
            assert {
                "id",
                "combo_hash",
                "studio_model_id",
                "priority_class",
                "requested_by_user_id",
                "batch_id",
                "slots_jsonb",
                "quality_mode",
                "status",
                "result_image_url",
                "combo_record_jsonb",
                "error_code",
                "error_message",
                "render_duration_ms",
                "created_at",
                "started_at",
                "completed_at",
            }.issubset(job_cols)

            with engine.begin() as conn:
                ctx = MigrationContext.configure(conn)
                with Operations.context(ctx):
                    mod.downgrade()
                    # Second downgrade is also idempotent
                    mod.downgrade()

            insp_after = inspect(engine)
            assert not insp_after.has_table("model_combo_render_jobs")
            assert not insp_after.has_table("admin_prebake_batches")
        finally:
            engine.dispose()
