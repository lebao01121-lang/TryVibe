from __future__ import annotations

import base64
import io
import time
from datetime import timedelta
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest
from PIL import Image

from app.api.tryon_v1 import (
    build_tryon_capabilities,
    clear_local_worker_health_cache,
)
from app.config import DEFAULT_TRYON_MODELS_DIR, Settings
from app.db.models import TryOnDemandEvent, utcnow
from app.db.seed_demand import (
    GROUP_A_M_SIZE_CODE,
    GROUP_A_M_SKU_CODE,
    GROUP_A_M_SKU_ID,
    GROUP_A_PRODUCT_ID,
    seed_baseline_demand_signals,
)
from app.main import create_app
from app.preprocessing.multilayer_parser import OfflineMultilayerGarmentParser
from app.providers.auto_provider import CompositeVtonRouter
from app.providers.base import (
    GENERATIVE_VTON_BADGE,
    LocalVtonWorkerOfflineError,
    TryOnGenerationRequest,
    TryOnGenerationResult,
)
from app.providers.circuit_breaker import ProviderCircuitBreaker, is_quota_or_fatal_error
from app.providers.local_gpu_provider import LocalGpuVtonProvider
from app.workers.consumer import TryOnWorkerConsumer

from tests.conftest import (
    FakeMinioStorageClient,
    StubSuccessVtonProvider,
    make_image_bytes,
    make_synthetic_garment_rgba_bytes,
    make_synthetic_portrait_bytes,
)


def _make_jpeg_with_exif(width: int = 512, height: int = 680) -> bytes:
    img = Image.fromarray(
        __import__("numpy").asarray(
            Image.open(io.BytesIO(make_synthetic_portrait_bytes(width, height))).convert("RGB")
        )
    )
    exif = Image.Exif()
    exif[271] = "SecretMakerExif"
    exif[305] = "GPS-Leak-Tag"
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=90, exif=exif.tobytes())
    return buf.getvalue()


class _SelfHostedStubProvider(StubSuccessVtonProvider):
    name = "local_gpu"
    provider_type = "LOCAL_GPU_VTON"

    def __init__(self) -> None:
        super().__init__()
        self.circuit_breaker = ProviderCircuitBreaker(
            cooldown_seconds=180.0,
            local_gpu_cooldown_seconds=20.0,
            failure_threshold=2,
        )

    async def synthesize(
        self,
        request: TryOnGenerationRequest,
        *,
        precomputed_pose: Any = None,
    ) -> TryOnGenerationResult:
        del precomputed_pose
        self.calls.append(request)
        return TryOnGenerationResult(
            result_bytes=self._webp_bytes,
            content_type="image/webp",
            provider_used="SELF_HOSTED_CATVTON_LOCAL",
            provider_type="LOCAL_GPU_VTON",
            provider_badge=GENERATIVE_VTON_BADGE,
            latency_ms=850,
            clean_collar_applied=True,
            external_job_id="local_catvton_lookbook_1",
            estimated_cost_usd=0.0,
            width=768,
            height=1024,
        )


# =============================================================================
# Stage 1 P0-1 / RC-4 & P0-2 — Smart Circuit Breaker, 4GB Timeouts & Live Health Probe
# =============================================================================


class TestStage1SmartCircuitBreakerAndCapabilities:
    def test_realistic_4gb_vram_timeout_and_circuit_breaker_defaults(self) -> None:
        cfg = Settings(_env_file=None)
        assert cfg.local_vton_timeout_seconds >= 150.0
        assert cfg.tryon_total_timeout_seconds >= 165.0
        assert cfg.local_vton_circuit_breaker_seconds == 20.0

        local_provider = LocalGpuVtonProvider(
            endpoint_url="http://127.0.0.1:4019",
            timeout_seconds=cfg.local_vton_timeout_seconds,
        )
        assert local_provider.timeout_seconds >= 150.0

        router = CompositeVtonRouter(local_gpu_provider=local_provider, engine_strategy="self_hosted")
        assert router.total_timeout_seconds >= 165.0
        assert router.local_vton_circuit_breaker_seconds == 20.0
        assert router.circuit_breaker.local_gpu_cooldown_seconds == 20.0

    def test_smart_circuit_breaker_local_gpu_respects_threshold_20s_cooldown_and_auto_reset(
        self,
    ) -> None:
        # local_gpu must NOT treat ConnectError / connection refused / timeout as immediate-trip
        assert is_quota_or_fatal_error("httpx.ConnectError: connection refused", key="local_gpu") is False
        assert is_quota_or_fatal_error("ReadTimeout: timed out after 45s", key="local_gpu") is False
        # Cloud keys still immediately trip on timeout / quota errors
        assert is_quota_or_fatal_error("httpx.ConnectError: connection refused", key="fal") is True
        assert is_quota_or_fatal_error("ZeroGPU quota exceeded (429)", key="hf_gradio") is True

        cb = ProviderCircuitBreaker(
            cooldown_seconds=180.0,
            local_gpu_cooldown_seconds=20.0,
            failure_threshold=2,
        )
        # Failure #1: stays CLOSED (does NOT lock user out for 180s!)
        tripped_1 = cb.record_failure(
            "local_gpu",
            "ConnectError: connection refused to 127.0.0.1:4019",
            trip_immediately=False,
        )
        assert tripped_1 is False
        assert cb.state("local_gpu") == "CLOSED"
        assert cb.allow_request("local_gpu") is True

        # Failure #2: opens with dedicated short 20s cooldown (NOT 180s!)
        tripped_2 = cb.record_failure(
            "local_gpu",
            "Timeout: worker timed out",
            trip_immediately=False,
        )
        assert tripped_2 is True
        assert cb.state("local_gpu") == "OPEN"
        rem = cb.remaining_cooldown_seconds("local_gpu")
        assert 5.0 <= rem <= 20.5

        # Smart auto-reset when :4019/health returns 200 OK
        assert cb.reset_if_healthy("local_gpu") is True
        assert cb.state("local_gpu") == "CLOSED"
        assert cb.remaining_cooldown_seconds("local_gpu") == 0.0
        # Idempotent when already healthy
        assert cb.reset_if_healthy("local_gpu") is False

    async def test_capabilities_actively_probes_local_worker_and_auto_resets_cb(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        clear_local_worker_health_cache()
        settings = Settings(
            _env_file=None,
            tryon_enable_background_purge=False,
            tryon_engine_strategy="self_hosted",
            tryon_allow_zerogpu_fallback=False,
            local_vton_endpoint="http://127.0.0.1:4019",
            remote_stream_vton_url="",
            tryon_tmp_dir=str(tmp_path / "tmp"),
            gradio_temp_dir=str(tmp_path / "gradio-tmp"),
        )
        app = create_app(settings=settings)
        app.state.db = isolated_db
        app.state.minio = fake_minio
        app.state.cache_quota = memory_cache_quota
        stub_provider = _SelfHostedStubProvider()
        app.state.provider = stub_provider
        app.state.worker_consumer = TryOnWorkerConsumer(
            rabbitmq_url="amqp://guest:guest@127.0.0.1:1",
            provider=stub_provider,
            cache_quota=memory_cache_quota,
            db=isolated_db,
            minio=fake_minio,  # type: ignore[arg-type]
        )

        # Trip CB open twice to simulate prior transient failures
        stub_provider.circuit_breaker.record_failure("local_gpu", "ConnectError #1")
        stub_provider.circuit_breaker.record_failure("local_gpu", "ConnectError #2")
        assert stub_provider.circuit_breaker.is_open("local_gpu") is True

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            # Case 1: :4019 is OFFLINE -> NEVER reports fake green hdImageVtonAvailable=True!
            offline_client = AsyncMock()
            offline_client.get = AsyncMock(side_effect=httpx.ConnectError("Connection refused"))
            offline_cm = AsyncMock()
            offline_cm.__aenter__.return_value = offline_client

            with patch("app.api.tryon_v1.httpx.AsyncClient", return_value=offline_cm):
                r_off = await client.get("/v1/tryon/capabilities")
            assert r_off.status_code == 200
            d_off = r_off.json()
            assert d_off["localWorkerOnline"] is False
            assert d_off["weightsReady"] is False
            assert d_off["hdImageVtonAvailable"] is False
            assert d_off["activeTier"] == "UNCONFIGURED"
            assert d_off["streamVtonAvailable"] is False
            assert d_off["streamMaxSeconds"] == 40
            assert d_off["activeProviders"] == []

            # Case 2: :4019 comes ONLINE with weightsReady=True -> truthful green + auto-resets CB!
            ok_resp = MagicMock(status_code=200, content=b"{}")
            ok_resp.json.return_value = {
                "ok": True,
                "mode": "SELF_HOSTED_OFFLINE",
                "gpuName": "NVIDIA GeForce RTX 3050 Ti Laptop GPU",
                "vramTotalMb": 4096,
                "vramFreeMb": 3821,
                "cudaAvailable": True,
                "weightsReady": True,
                "loraLoaded": True,
            }
            online_client = AsyncMock()
            online_client.get = AsyncMock(return_value=ok_resp)
            online_cm = AsyncMock()
            online_cm.__aenter__.return_value = online_client

            with patch("app.api.tryon_v1.httpx.AsyncClient", return_value=online_cm):
                # CB is OPEN so cache is bypassed immediately and :4019/health is probed!
                r_on = await client.get("/v1/tryon/capabilities")
                # Second immediate call hits 6s in-memory cache (no second HTTP GET)
                r_cached = await client.get("/v1/tryon/capabilities")

            assert online_client.get.await_count == 1
            assert r_on.status_code == 200
            d_on = r_on.json()
            assert d_on["localWorkerOnline"] is True
            assert d_on["weightsReady"] is True
            assert d_on["loraLoaded"] is True
            assert d_on["vramFreeMb"] == 3821
            assert "RTX 3050 Ti" in d_on["gpuName"]
            assert d_on["hdImageVtonAvailable"] is True
            assert d_on["activeTier"] == "TIER2_CLOUD_HD_IMAGE"
            assert d_on["activeProviders"] == ["SELF_HOSTED_CATVTON_LOCAL"]
            assert d_on["streamVtonAvailable"] is False
            assert d_on["streamMaxSeconds"] == 40
            assert r_cached.json()["vramFreeMb"] == 3821
            # Smart CB auto-reset closed the circuit!
            assert stub_provider.circuit_breaker.state("local_gpu") == "CLOSED"

            # Case 3: :4019 online but weightsReady=False -> still truthful False!
            clear_local_worker_health_cache()
            unready_resp = MagicMock(status_code=200, content=b"{}")
            unready_resp.json.return_value = {
                "ok": True,
                "gpuName": "NVIDIA GeForce RTX 3050 Ti Laptop GPU",
                "vramFreeMb": 3900,
                "weightsReady": False,
                "loraLoaded": False,
            }
            unready_client = AsyncMock()
            unready_client.get = AsyncMock(return_value=unready_resp)
            unready_cm = AsyncMock()
            unready_cm.__aenter__.return_value = unready_client
            with patch("app.api.tryon_v1.httpx.AsyncClient", return_value=unready_cm):
                r_unready = await client.get("/v1/tryon/capabilities")
            d_unready = r_unready.json()
            assert d_unready["localWorkerOnline"] is True
            assert d_unready["weightsReady"] is False
            assert d_unready["hdImageVtonAvailable"] is False
            assert d_unready["activeTier"] == "UNCONFIGURED"


# =============================================================================
# Stage 2 — Offline Multilayer Garment Parser (`SegFormer` ONNX + GrabCut + Shields)
# =============================================================================


class TestStage2MultilayerGarmentParser:
    async def test_grabcut_fallback_and_idle_unload(self, tmp_path: Path) -> None:
        # 1. Empty models_dir forces pure OpenCV GrabCut fallback cleanly (ZERO torch)
        #    When catalog-lookbook is offline/empty, suggestions MUST be honest [] (ZERO demo fallback items)
        parser = OfflineMultilayerGarmentParser(
            models_dir=tmp_path / "empty-models",
            catalog_url="http://127.0.0.1:1",
            idle_unload_seconds=5.0,
        )
        portrait_jpeg_exif = _make_jpeg_with_exif(width=512, height=680)
        res = await parser.parse_multilayer(portrait_jpeg_exif, max_suggestions=3)
        payload = res.as_dict()

        assert payload["ok"] is True
        assert payload["backend"] == "opencv_grabcut"
        assert payload["latencyMs"] >= 1
        assert len(payload["layers"]) >= 1
        for layer in payload["layers"]:
            assert layer["category"] in ("UPPER", "LOWER", "OVERALL", "OUTERWEAR", "AO_DAI")
            assert layer["dominantColorHex"].startswith("#") and len(layer["dominantColorHex"]) == 7
            assert 0.0 < layer["coverageRatio"] <= 1.0
            assert 0.0 < layer["confidence"] <= 1.0
            assert layer["cropDataUrl"].startswith("data:image/webp;base64,")
            # Crop WebP must have ZERO EXIF leaked from source JPEG
            crop_bytes = base64.b64decode(layer["cropDataUrl"].split(",", 1)[1])
            assert b"SecretMakerExif" not in crop_bytes
            assert b"GPS-Leak-Tag" not in crop_bytes
            assert layer["suggestedCatalogProducts"] == []

        # 2. When live catalog-lookbook returns real products, layer color/category matching scores them
        live_cat_resp = MagicMock(status_code=200)
        live_cat_resp.json.return_value = {
            "success": True,
            "data": {
                "items": [
                    {
                        "id": "real-spu-upper-01",
                        "slug": "real-shirt-01",
                        "title": "Real Linen Shirt",
                        "basePriceVnd": 1890000,
                        "primaryImageUrl": "http://127.0.0.1:9000/atelier-public/uploads/real-shirt.webp",
                        "tryonGarmentCategory": "UPPER",
                        "inStock": True,
                        "variants": [{"colorHex": "#EFE7DA", "stockQty": 8}],
                    },
                    {
                        "id": "real-spu-lower-01",
                        "slug": "real-trouser-01",
                        "title": "Real Wool Trouser",
                        "basePriceVnd": 2250000,
                        "primaryImageUrl": "http://127.0.0.1:9000/atelier-public/uploads/real-trouser.webp",
                        "tryonGarmentCategory": "LOWER",
                        "inStock": True,
                        "variants": [{"colorHex": "#363A42", "stockQty": 5}],
                    },
                ]
            },
        }
        mock_cat_client = AsyncMock()
        mock_cat_client.get = AsyncMock(return_value=live_cat_resp)
        mock_cat_cm = AsyncMock()
        mock_cat_cm.__aenter__.return_value = mock_cat_client

        parser._catalog_cache_items = None
        with patch("app.preprocessing.multilayer_parser.httpx.AsyncClient", return_value=mock_cat_cm):
            res_live = await parser.parse_multilayer(portrait_jpeg_exif, max_suggestions=2)
        for layer in res_live.as_dict()["layers"]:
            assert 1 <= len(layer["suggestedCatalogProducts"]) <= 2
            for prod in layer["suggestedCatalogProducts"]:
                assert prod["spuId"] and prod["title"] and prod["slug"]
                assert isinstance(prod["priceVnd"], int) and prod["priceVnd"] > 0
                assert 0.0 <= prod["similarityScore"] <= 1.0

        # Simulate idle ONNX session unload
        parser._b2_session = object()
        parser._last_used_at = time.monotonic() - 150.0
        assert parser.maybe_unload_if_idle() is True
        assert parser.any_session_loaded is False

    async def test_parse_multilayer_endpoint_json_multipart_and_zero_trust_shields(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        settings = Settings(
            _env_file=None,
            tryon_enable_background_purge=False,
            tryon_models_dir=str(tmp_path / "no-onnx"),
            catalog_service_url="http://127.0.0.1:1",
            tryon_tmp_dir=str(tmp_path / "tmp"),
            gradio_temp_dir=str(tmp_path / "gradio-tmp"),
        )
        app = create_app(settings=settings)
        app.state.db = isolated_db
        app.state.minio = fake_minio
        app.state.cache_quota = memory_cache_quota
        app.state.provider = _SelfHostedStubProvider()

        portrait_bytes = make_synthetic_portrait_bytes(width=512, height=680)
        portrait_data_url = "data:image/png;base64," + base64.b64encode(portrait_bytes).decode("ascii")

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            # 1) JSON imageDataUrl -> 200 OK
            r_json = await client.post(
                "/v1/tryon/garment/parse-multilayer",
                json={"imageDataUrl": portrait_data_url, "maxSuggestions": 2},
            )
            assert r_json.status_code == 200
            body = r_json.json()
            assert body["ok"] is True
            assert body["backend"] in ("segformer_onnx", "opencv_grabcut")
            assert len(body["layers"]) >= 1
            assert len(body["layers"][0]["suggestedCatalogProducts"]) <= 2

            # 2) Multipart upload -> 200 OK
            r_mp = await client.post(
                "/v1/tryon/garment/parse-multilayer",
                files={"file": ("outfit.png", portrait_bytes, "image/png")},
                data={"maxSuggestions": "3"},
            )
            assert r_mp.status_code == 200
            assert r_mp.json()["ok"] is True

            # 3) Shield 2 Anti-SSRF blocks metadata/private imageUrl -> 400 SSRF_URL_BLOCKED
            r_ssrf = await client.post(
                "/v1/tryon/garment/parse-multilayer",
                json={"imageUrl": "http://169.254.169.254/latest/meta-data"},
            )
            assert r_ssrf.status_code == 400
            assert r_ssrf.json()["error"]["code"] == "SSRF_URL_BLOCKED"

            # 4) Shield 3 blocks spoofed Magic Bytes -> 400 INVALID_IMAGE_MAGIC_BYTES
            r_bad = await client.post(
                "/v1/tryon/garment/parse-multilayer",
                files={"file": ("spoof.jpg", b"not-a-valid-image-payload!", "image/jpeg")},
            )
            assert r_bad.status_code == 400
            assert r_bad.json()["error"]["code"] == "INVALID_IMAGE_MAGIC_BYTES"

    async def test_real_segformer_onnx_if_installed_on_d_drive(self) -> None:
        b2_path = DEFAULT_TRYON_MODELS_DIR / "segformer-clothes" / "segformer_b2_clothes.onnx"
        if not b2_path.is_file():
            pytest.skip("SegFormer ONNX weights not present on this host")
        parser = OfflineMultilayerGarmentParser(
            models_dir=DEFAULT_TRYON_MODELS_DIR,
            catalog_url="http://127.0.0.1:1",
            idle_unload_seconds=120.0,
        )
        try:
            res = await parser.parse_multilayer(
                make_synthetic_portrait_bytes(width=512, height=680),
                max_suggestions=3,
            )
            assert res.ok is True
            assert res.backend in ("segformer_onnx", "opencv_grabcut")
            assert len(res.layers) >= 1
        finally:
            parser.unload()


# =============================================================================
# Stage 4 — WebRTC Signaling (0:40 Cap), AI Lookbook Studio & NHAP_AI Demand Signals
# =============================================================================


class TestStage4WebRtcLookbookAndDemandSignals:
    async def test_webrtc_stream_offer_honest_503_and_remote_proxy(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        # 1) Laptop 4GB mode (REMOTE_STREAM_VTON_URL unset) -> honest 503 REMOTE_STREAM_GPU_REQUIRED
        settings_4gb = Settings(
            _env_file=None,
            tryon_enable_background_purge=False,
            tryon_engine_strategy="self_hosted",
            local_vton_endpoint="http://127.0.0.1:4019",
            remote_stream_vton_url="",
            tryon_stream_max_seconds=40,
            tryon_tmp_dir=str(tmp_path / "tmp"),
            gradio_temp_dir=str(tmp_path / "gradio-tmp"),
        )
        app_4gb = create_app(settings=settings_4gb)
        app_4gb.state.db = isolated_db
        app_4gb.state.minio = fake_minio
        app_4gb.state.cache_quota = memory_cache_quota

        transport = httpx.ASGITransport(app=app_4gb)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            # Missing privacyConsent=true -> 400 PRIVACY_CONSENT_REQUIRED
            r_no_consent = await client.post(
                "/v1/tryon/stream/offer",
                json={
                    "sessionId": "stream-1",
                    "sdp": "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n",
                    "privacyConsent": False,
                },
            )
            assert r_no_consent.status_code == 400
            assert r_no_consent.json()["error"]["code"] == "PRIVACY_CONSENT_REQUIRED"

            # Unset REMOTE_STREAM_VTON_URL -> immediate honest 503 REMOTE_STREAM_GPU_REQUIRED with 40s cap
            r_503 = await client.post(
                "/v1/tryon/stream/offer",
                json={
                    "sessionId": "stream-4gb-1",
                    "sdp": "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n",
                    "privacyConsent": True,
                    "maxDurationSeconds": 180,
                },
            )
            assert r_503.status_code == 503
            d_503 = r_503.json()
            assert d_503["ok"] is False
            assert d_503["code"] == "REMOTE_STREAM_GPU_REQUIRED"
            assert d_503["fallbackMode"] == "SELF_HOSTED_OFFLINE_HD"
            assert d_503["streamMaxSeconds"] == 40

        # 2) Remote 24GB+ GPU configured -> wired via RemoteVideoWorkerClient (Zero-Trust + 40s cap + secret)
        settings_remote = Settings(
            _env_file=None,
            tryon_enable_background_purge=False,
            tryon_engine_strategy="self_hosted",
            remote_stream_vton_url="http://127.0.0.1:4029",
            remote_stream_vton_secret="top-secret-stream-token",
            tryon_stream_max_seconds=40,
            tryon_tmp_dir=str(tmp_path / "tmp2"),
            gradio_temp_dir=str(tmp_path / "gradio-tmp2"),
        )
        app_remote = create_app(settings=settings_remote)
        app_remote.state.db = isolated_db
        app_remote.state.minio = fake_minio
        app_remote.state.cache_quota = memory_cache_quota

        ok_answer = MagicMock(status_code=200, content=b"{}", headers={"content-type": "application/json"})
        ok_answer.json.return_value = {
            "ok": True,
            "sessionId": "stream-remote-1",
            "sdp": "v=0\r\no=- 99 1 IN IP4 10.0.0.2\r\n",
            "type": "answer",
            "streamMaxSeconds": 40,
            "engine": "stream_vton_trt",
            "targetFps": 20,
            "resolution": 720,
            "iceServers": [],
        }
        r_cli = AsyncMock()
        r_cli.request = AsyncMock(return_value=ok_answer)
        r_cm = AsyncMock()
        r_cm.__aenter__.return_value = r_cli

        transport_r = httpx.ASGITransport(app=app_remote)
        async with httpx.AsyncClient(transport=transport_r, base_url="http://testserver") as client:
            with patch("app.providers.remote_video_worker_client.httpx.AsyncClient", return_value=r_cm):
                r_ok = await client.post(
                    "/v1/tryon/stream/offer",
                    json={
                        "sessionId": "stream-remote-1",
                        "sdp": "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n",
                        "privacyConsent": True,
                        "maxDurationSeconds": 99,
                    },
                )
        assert r_ok.status_code == 200
        d_ok = r_ok.json()
        assert d_ok["ok"] is True
        assert d_ok["type"] == "answer"
        assert d_ok["streamMaxSeconds"] == 40
        assert d_ok["engine"] == "stream_vton_trt"
        assert "top-secret-stream-token" not in r_ok.text
        called_args = r_cli.request.call_args
        assert called_args.args[0] == "POST"
        assert called_args.args[1] == "http://127.0.0.1:4029/v1/video-vton/stream/offer"
        assert called_args.kwargs["headers"]["X-TryOn-Worker-Secret"] == "top-secret-stream-token"
        assert called_args.kwargs["json"]["maxStreamSeconds"] == 40

    async def test_lookbook_generate_v2_uses_self_hosted_provider_and_hitl_nhap_ai(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        settings = Settings(
            _env_file=None,
            tryon_enable_background_purge=False,
            tryon_engine_strategy="self_hosted",
            local_vton_endpoint="http://127.0.0.1:4019",
            tryon_tmp_dir=str(tmp_path / "tmp"),
            gradio_temp_dir=str(tmp_path / "gradio-tmp"),
        )
        app = create_app(settings=settings)
        app.state.db = isolated_db
        app.state.minio = fake_minio
        app.state.cache_quota = memory_cache_quota
        stub_local = _SelfHostedStubProvider()
        app.state.provider = stub_local
        app.state.lookbook_studio.provider = stub_local
        app.state.lookbook_studio.minio = fake_minio

        garment_b64 = "data:image/png;base64," + base64.b64encode(
            make_synthetic_garment_rgba_bytes()
        ).decode("ascii")

        health_resp = MagicMock(status_code=200)
        health_resp.json.return_value = {"ok": True, "loraLoaded": True}
        mock_cli = AsyncMock()
        mock_cli.get = AsyncMock(return_value=health_resp)
        mock_cm = AsyncMock()
        mock_cm.__aenter__.return_value = mock_cli

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            with patch("app.services.lookbook_studio.httpx.AsyncClient", return_value=mock_cm):
                resp = await client.post(
                    "/v1/tryon/lookbook/generate",
                    json={
                        "seasonSlug": "xuan-tam-xuan",
                        "garmentProductId": "ao-so-mi-lua-to-tam-tam-xuan",
                        "garmentTitle": "Áo Sơ Mi Lụa Tơ Tằm Tầm Xuân",
                        "garmentImageDataUrl": garment_b64,
                        "garmentCategory": "UPPER",
                        "lightingPreset": "morning",
                    },
                )
        assert resp.status_code == 201
        body = resp.json()
        assert body["ok"] is True
        assert body["seasonSlug"] == "xuan-tam-xuan"
        assert body["providerUsed"] == "SELF_HOSTED_CATVTON_LOCAL"
        assert body["loraLoaded"] is True
        assert body["status"] == "NHAP_AI"
        assert body["requiresHumanApproval"] is True
        assert body["autoAttach"] is False
        assert body["width"] == 768 and body["height"] == 1024
        assert body["resultUrl"].startswith("http://127.0.0.1:9000/atelier-public/lookbooks/")
        assert body["sanitizedMinioPresignedUrl"] == body["resultUrl"]
        assert body["imageUrl"] == body["resultUrl"]
        assert len(stub_local.calls) == 1

    async def test_demand_signals_nhap_ai_aggregates_db_and_ring_events(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        await seed_baseline_demand_signals(isolated_db)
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

        # Also record a live demand event via ring buffer
        await app.state.demand_signal_service.record_event(
            spu_id=GROUP_A_PRODUCT_ID,
            sku_id=GROUP_A_M_SKU_ID,
            sku_code=GROUP_A_M_SKU_CODE,
            size=GROUP_A_M_SIZE_CODE,
            signal_type="TRYON_COMPLETED",
        )

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            resp = await client.get("/v1/tryon/demand-signals?periodDays=30&limit=10")
        assert resp.status_code == 200
        body = resp.json()
        assert body["ok"] is True
        assert body["draftPrefix"] == "NHAP_AI"
        assert body["generatedAt"]
        signals = body["signals"]
        assert len(signals) >= 4
        # Top priority item should be CRITICAL (high try-on, low stock like XL=2 or M=3)
        top = signals[0]
        assert top["priority"] in ("CRITICAL", "HIGH")
        assert top["draftCode"].startswith("NHAP_AI-")
        assert top["tryonCount"] >= 20
        assert top["stockQty"] >= 0
        assert top["demandRatio"] >= 2.0
        assert top["recommendedQty"] >= 10
        for sig in signals:
            for req_key in (
                "spuId",
                "title",
                "skuCode",
                "colorName",
                "size",
                "tryonCount",
                "stockQty",
                "demandRatio",
                "recommendedQty",
                "priority",
                "draftCode",
            ):
                assert req_key in sig
            assert sig["draftCode"].startswith("NHAP_AI-")


# =============================================================================
# Stage 2A — Decart Lucy VTON Ephemeral Client Token & Live Video Capabilities
# =============================================================================


class TestStage2ADecartLiveVideoTokenAndCapabilities:
    def test_capabilities_live_video_provider_matrix(self) -> None:
        # 1) Default (DECART_API_KEY empty, REMOTE_STREAM_VTON_URL empty) -> none
        cap_none = build_tryon_capabilities(
            Settings(
                _env_file=None,
                tryon_engine_strategy="self_hosted",
                tryon_live_video_provider="auto",
                decart_api_key="",
                remote_stream_vton_url="",
            ),
            worker_health={"online": True, "weightsReady": True},
        )
        assert cap_none["liveVideoProvider"] == "none"
        assert cap_none["streamVtonAvailable"] is False
        assert cap_none["realtimeVideoAvailable"] is False
        assert cap_none["liveVideoModel"] == "lucy-vton-latest"
        assert cap_none["liveVideoFreeSetupUrl"] == "https://platform.decart.ai"
        assert cap_none["streamMaxSeconds"] == 40

        # 2) DECART_API_KEY with self_hosted + auto stays isolated ("none"), explicit decart_lucy or strategy=auto enables decart_lucy
        cap_self_hosted_auto = build_tryon_capabilities(
            Settings(
                _env_file=None,
                tryon_engine_strategy="self_hosted",
                tryon_live_video_provider="auto",
                decart_api_key="dk-live-test",
                decart_vton_model="lucy-vton-latest",
                remote_stream_vton_url="",
            ),
            worker_health={"online": True, "weightsReady": True},
        )
        assert cap_self_hosted_auto["liveVideoProvider"] == "none"
        assert cap_self_hosted_auto["streamVtonAvailable"] is False

        cap_decart = build_tryon_capabilities(
            Settings(
                _env_file=None,
                tryon_engine_strategy="self_hosted",
                tryon_live_video_provider="decart_lucy",
                decart_api_key="dk-live-test",
                decart_vton_model="lucy-vton-latest",
                remote_stream_vton_url="",
            ),
            worker_health={"online": True, "weightsReady": True},
        )
        assert cap_decart["liveVideoProvider"] == "decart_lucy"
        assert cap_decart["streamVtonAvailable"] is True
        assert cap_decart["realtimeVideoAvailable"] is True
        assert cap_decart["liveVideoModel"] == "lucy-vton-latest"
        assert cap_decart["liveVideoFreeSetupUrl"] == "https://platform.decart.ai"
        assert cap_decart["streamMaxSeconds"] == 40

        # 3) DECART_API_KEY configured but provider=disabled -> none
        cap_disabled = build_tryon_capabilities(
            Settings(
                _env_file=None,
                tryon_engine_strategy="self_hosted",
                tryon_live_video_provider="disabled",
                decart_api_key="dk-live-test",
                remote_stream_vton_url="https://gpu-stream.tryvibe.internal",
            )
        )
        assert cap_disabled["liveVideoProvider"] == "none"
        assert cap_disabled["streamVtonAvailable"] is False
        assert cap_disabled["realtimeVideoAvailable"] is False

        # 4) DECART_API_KEY empty + REMOTE_STREAM_VTON_URL configured -> remote_gpu
        cap_remote = build_tryon_capabilities(
            Settings(
                _env_file=None,
                tryon_engine_strategy="self_hosted",
                tryon_live_video_provider="auto",
                decart_api_key="",
                remote_stream_vton_url="https://gpu-stream.tryvibe.internal",
            )
        )
        assert cap_remote["liveVideoProvider"] == "remote_gpu"
        assert cap_remote["streamVtonAvailable"] is True
        assert cap_remote["realtimeVideoAvailable"] is True

    async def test_stream_token_unconfigured_503_and_consent_enforcement(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        settings = Settings(
            _env_file=None,
            tryon_enable_background_purge=False,
            tryon_engine_strategy="self_hosted",
            decart_api_key="",
            decart_vton_model="lucy-vton-latest",
            tryon_live_video_provider="auto",
            tryon_stream_max_seconds=40,
            tryon_stream_daily_limit=12,
            tryon_tmp_dir=str(tmp_path / "tmp"),
            gradio_temp_dir=str(tmp_path / "gradio-tmp"),
        )
        app = create_app(settings=settings)
        app.state.db = isolated_db
        app.state.minio = fake_minio
        app.state.cache_quota = memory_cache_quota

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            # Missing / false privacyConsent -> 400 PRIVACY_CONSENT_REQUIRED
            r_no_consent = await client.post(
                "/v1/tryon/stream/token",
                json={"sessionId": "s-1", "privacyConsent": False},
            )
            assert r_no_consent.status_code == 400
            assert r_no_consent.json()["error"]["code"] == "PRIVACY_CONSENT_REQUIRED"

            # Unset DECART_API_KEY -> honest HTTP 503 DECART_API_KEY_NOT_CONFIGURED
            r_unconf = await client.post(
                "/v1/tryon/stream/token",
                json={"sessionId": "s-2", "privacyConsent": True},
            )
            assert r_unconf.status_code == 503
            d = r_unconf.json()
            assert d["ok"] is False
            assert d["code"] == "DECART_API_KEY_NOT_CONFIGURED"
            assert d["freeSetupUrl"] == "https://platform.decart.ai"
            assert d["fallbackMode"] == "SELF_HOSTED_OFFLINE_HD"
            assert d["streamMaxSeconds"] == 40
            assert "platform.decart.ai" in d["message"]

    async def test_stream_token_mocked_decart_mint_zero_master_leak_and_daily_limit(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        master_secret = "dk_master_SUPER_SECRET_TRYVIBE_NEVER_LEAK_999"
        settings = Settings(
            _env_file=None,
            tryon_enable_background_purge=False,
            tryon_engine_strategy="self_hosted",
            decart_api_key=master_secret,
            decart_vton_model="lucy-vton-latest",
            tryon_live_video_provider="decart_lucy",
            tryon_stream_max_seconds=40,
            tryon_stream_daily_limit=2,
            tryon_tmp_dir=str(tmp_path / "tmp"),
            gradio_temp_dir=str(tmp_path / "gradio-tmp"),
        )
        app = create_app(settings=settings)
        app.state.db = isolated_db
        app.state.minio = fake_minio
        app.state.cache_quota = memory_cache_quota

        resp_snake = MagicMock(status_code=200, content=b"{}")
        resp_snake.json.return_value = {
            "api_key": "ek_ephemeral_client_token_001",
            "expires_at": "2026-12-01T14:01:00Z",
        }
        resp_camel = MagicMock(status_code=201, content=b"{}")
        resp_camel.json.return_value = {
            "apiKey": "ek_ephemeral_client_token_002",
            "expiresAt": "2026-12-01T14:02:00Z",
        }

        mock_cli = AsyncMock()
        mock_cli.post = AsyncMock(side_effect=[resp_snake, resp_camel])
        mock_cm = AsyncMock()
        mock_cm.__aenter__.return_value = mock_cli

        headers = {
            "x-user-id": "user-decart-cap-1",
            "x-internal-secret": settings.internal_service_secret,
        }
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            with patch("app.api.tryon_v1.httpx.AsyncClient", return_value=mock_cm):
                # 1) Mint ephemeral token #1 (snake_case Decart response)
                r1 = await client.post(
                    "/v1/tryon/stream/token",
                    headers=headers,
                    json={"sessionId": "decart-s1", "privacyConsent": True},
                )
                assert r1.status_code == 200
                d1 = r1.json()
                assert d1["ok"] is True
                assert d1["provider"] == "decart_lucy"
                assert d1["model"] == "lucy-vton-latest"
                assert d1["apiKey"] == "ek_ephemeral_client_token_001"
                assert d1["expiresAt"] == "2026-12-01T14:01:00Z"
                assert d1["streamMaxSeconds"] == 40
                assert d1["dailyRemaining"] == 1
                assert d1["dailyLimit"] == 2
                assert master_secret not in r1.text

                # Verify exact outbound Decart endpoint, header, and JSON body
                call_args = mock_cli.post.call_args
                assert call_args.args[0] == "https://api.decart.ai/v1/client/tokens"
                assert call_args.kwargs["headers"]["X-API-KEY"] == master_secret
                assert call_args.kwargs["json"] == {
                    "expires_in": 60,
                    "allowed_models": ["lucy-vton-latest"],
                }

                # 2) Mint ephemeral token #2 (camelCase Decart response -> reaches daily limit 2/2)
                r2 = await client.post(
                    "/v1/tryon/stream/token",
                    headers=headers,
                    json={"sessionId": "decart-s2", "privacyConsent": True},
                )
                assert r2.status_code == 200
                d2 = r2.json()
                assert d2["apiKey"] == "ek_ephemeral_client_token_002"
                assert d2["dailyRemaining"] == 0
                assert master_secret not in r2.text

                # 3) 3rd call blocked by TRYON_STREAM_DAILY_LIMIT=2 (429 Free-Credit Saver)
                r3 = await client.post(
                    "/v1/tryon/stream/token",
                    headers=headers,
                    json={"sessionId": "decart-s3", "privacyConsent": True},
                )
                assert r3.status_code == 429
                d3 = r3.json()
                assert d3["ok"] is False
                assert d3["code"] == "STREAM_DAILY_LIMIT_EXCEEDED"
                assert d3["dailyRemaining"] == 0
                assert d3["fallbackMode"] == "SELF_HOSTED_OFFLINE_HD"
                assert master_secret not in r3.text

            # 4) Upstream failure scrubs master key AND refunds daily quota cleanly!
            err_cli = AsyncMock()
            err_cli.post = AsyncMock(
                side_effect=RuntimeError(f"Decart failure with key {master_secret}")
            )
            err_cm = AsyncMock()
            err_cm.__aenter__.return_value = err_cli
            headers_u2 = {
                "x-user-id": "user-decart-err-2",
                "x-internal-secret": settings.internal_service_secret,
            }
            with patch("app.api.tryon_v1.httpx.AsyncClient", return_value=err_cm):
                r_err = await client.post(
                    "/v1/tryon/stream/token",
                    headers=headers_u2,
                    json={"sessionId": "decart-err", "privacyConsent": True},
                )
            assert r_err.status_code == 503
            assert r_err.json()["code"] == "DECART_TOKEN_MINT_FAILED"
            assert master_secret not in r_err.text
            # Quota was refunded so user-decart-err-2 still has 0 used!
            quota_key = memory_cache_quota.build_stream_quota_key("user:user-decart-err-2")
            assert memory_cache_quota._memory_stream_quota.get(quota_key, 0) == 0


# =============================================================================
# Stage 4 — LIVE_VIDEO_HOTSWAP / LIVE_VIDEO_SNAPSHOT Telemetry & Motion Clip Proxy
# =============================================================================


class TestStage4LiveVideoTelemetryAndMotionClipProxy:
    async def test_live_video_hotswap_and_snapshot_signals_and_nhap_ai_scoring(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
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

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            # 1) Fire 4 LIVE_VIDEO_HOTSWAP + 3 LIVE_VIDEO_SNAPSHOT events for GROUP_A_M_SKU_CODE (honest offline stockQty=0)
            for idx in range(4):
                r_hs = await client.post(
                    "/v1/tryon/signals",
                    json={
                        "productId": GROUP_A_PRODUCT_ID,
                        "skuId": GROUP_A_M_SKU_ID,
                        "skuCode": GROUP_A_M_SKU_CODE,
                        "sizeCode": GROUP_A_M_SIZE_CODE,
                        "sessionId": f"live-sess-{idx}",
                        "signalType": "LIVE_VIDEO_HOTSWAP",
                    },
                )
                assert r_hs.status_code == 201
                assert r_hs.json()["data"]["signalType"] == "LIVE_VIDEO_HOTSWAP"

            for idx in range(3):
                r_sn = await client.post(
                    "/v1/tryon/signals",
                    json={
                        "productId": GROUP_A_PRODUCT_ID,
                        "skuId": GROUP_A_M_SKU_ID,
                        "skuCode": GROUP_A_M_SKU_CODE,
                        "sizeCode": GROUP_A_M_SIZE_CODE,
                        "sessionId": f"live-snap-{idx}",
                        "signalType": "LIVE_VIDEO_SNAPSHOT",
                    },
                )
                assert r_sn.status_code == 201
                assert r_sn.json()["data"]["signalType"] == "LIVE_VIDEO_SNAPSHOT"

            # 2) Verify NHAP_AI demand-signals includes Live Video breakdown & weighted scoring
            r_dem = await client.get("/v1/tryon/demand-signals?periodDays=30&limit=10")
            assert r_dem.status_code == 200
            dem_body = r_dem.json()
            assert dem_body["ok"] is True
            assert dem_body["draftPrefix"] == "NHAP_AI"
            lv_tel = dem_body["liveVideoTelemetry"]
            assert lv_tel["liveVideoHotSwaps"] == 4
            assert lv_tel["liveVideoSnapshots"] == 3
            assert lv_tel["snapshotRatePct"] == 75.0

            matched = next(
                (s for s in dem_body["signals"] if s["skuCode"] == GROUP_A_M_SKU_CODE),
                None,
            )
            assert matched is not None
            assert matched["tryonCount"] == 7
            assert matched["liveVideoHotSwaps"] == 4
            assert matched["liveVideoSnapshots"] == 3
            # Effective demand = 7 + 3 snapshots = 10 over honest offline stockQty=0 -> demandRatio=10.0 -> CRITICAL
            assert matched["demandRatio"] >= 3.0
            assert matched["priority"] in ("CRITICAL", "HIGH")
            assert matched["recommendedQty"] >= 10

            # 3) Verify /v1/tryon/demand-summary & /v1/tryon/ops/metrics surface Live Video counts
            r_sum = await client.get("/v1/tryon/demand-summary?periodDays=30&limit=10")
            assert r_sum.status_code == 200
            sum_data = r_sum.json()["data"]
            assert sum_data["liveVideoTelemetry"]["liveVideoHotSwaps"] == 4
            assert sum_data["liveVideoTelemetry"]["liveVideoSnapshots"] == 3
            sum_row = next(
                (it for it in sum_data["items"] if it["skuCode"] == GROUP_A_M_SKU_CODE),
                None,
            )
            assert sum_row is not None
            assert sum_row["liveVideoHotSwaps"] == 4
            assert sum_row["liveVideoSnapshots"] == 3

            r_ops = await client.get("/v1/tryon/ops/metrics")
            assert r_ops.status_code == 200
            ops_data = r_ops.json()["data"]
            assert ops_data["liveVideoHotSwapCount"] == 4
            assert ops_data["liveVideoSnapshotCount"] == 3

    async def test_motion_clip_honest_503_shields_and_remote_proxy(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        frame_b64 = base64.b64encode(make_image_bytes(width=128, height=160, fmt="JPEG")).decode("ascii")
        garment_b64 = base64.b64encode(make_image_bytes(width=128, height=160, fmt="PNG")).decode("ascii")

        # 1) Laptop 4GB mode (REMOTE_STREAM_VTON_URL unset) -> Shield checks + honest 503 Vietnamese guidance
        settings_4gb = Settings(
            _env_file=None,
            tryon_enable_background_purge=False,
            tryon_engine_strategy="self_hosted",
            remote_stream_vton_url="",
            tryon_tmp_dir=str(tmp_path / "tmp"),
            gradio_temp_dir=str(tmp_path / "gradio-tmp"),
        )
        app_4gb = create_app(settings=settings_4gb)
        app_4gb.state.db = isolated_db
        app_4gb.state.minio = fake_minio
        app_4gb.state.cache_quota = memory_cache_quota

        transport = httpx.ASGITransport(app=app_4gb)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            # Missing consent -> 400 PRIVACY_CONSENT_REQUIRED
            r_no_consent = await client.post(
                "/v1/tryon/stream/motion-clip",
                json={
                    "privacyConsent": False,
                    "framesB64": [frame_b64],
                    "garmentImageB64": garment_b64,
                },
            )
            assert r_no_consent.status_code == 400
            assert r_no_consent.json()["error"]["code"] == "PRIVACY_CONSENT_REQUIRED"

            # Shield 2 Anti-SSRF blocks metadata IP -> 400 SSRF_URL_BLOCKED
            r_ssrf = await client.post(
                "/v1/tryon/stream/motion-clip",
                json={
                    "privacyConsent": True,
                    "framesB64": [frame_b64],
                    "garmentImageUrl": "http://169.254.169.254/latest/meta-data",
                },
            )
            assert r_ssrf.status_code == 400
            assert r_ssrf.json()["error"]["code"] == "SSRF_URL_BLOCKED"

            # Shield 3 Magic Bytes blocks spoofed garment payload -> 400 INVALID_IMAGE_MAGIC_BYTES
            r_magic = await client.post(
                "/v1/tryon/stream/motion-clip",
                json={
                    "privacyConsent": True,
                    "framesB64": [frame_b64],
                    "garmentImageB64": base64.b64encode(b"spoofed-text-not-image").decode("ascii"),
                },
            )
            assert r_magic.status_code == 400
            assert r_magic.json()["error"]["code"] == "INVALID_IMAGE_MAGIC_BYTES"

            # Valid request without 24GB remote node -> honest 503 REMOTE_STREAM_GPU_REQUIRED
            r_503 = await client.post(
                "/v1/tryon/stream/motion-clip",
                json={
                    "sessionId": "clip-4gb-1",
                    "privacyConsent": True,
                    "framesB64": [frame_b64, frame_b64],
                    "garmentImageB64": garment_b64,
                    "engine": "catv2ton",
                    "durationSeconds": 3.0,
                },
            )
            assert r_503.status_code == 503
            d_503 = r_503.json()
            assert d_503["ok"] is False
            assert d_503["code"] == "REMOTE_STREAM_GPU_REQUIRED"
            assert d_503["fallbackMode"] == "SELF_HOSTED_OFFLINE_HD"
            assert "REMOTE_STREAM_VTON_URL" in d_503["message"]

        # 2) Configured 24GB+ remote GPU node -> forwards via RemoteVideoWorkerClient & returns MP4 base64
        settings_remote = Settings(
            _env_file=None,
            tryon_enable_background_purge=False,
            tryon_engine_strategy="self_hosted",
            remote_stream_vton_url="http://127.0.0.1:4029",
            remote_stream_vton_secret="clip-secret-never-leak-99",
            tryon_tmp_dir=str(tmp_path / "tmp_clip"),
            gradio_temp_dir=str(tmp_path / "gradio-tmp_clip"),
        )
        app_remote = create_app(settings=settings_remote)
        app_remote.state.db = isolated_db
        app_remote.state.minio = fake_minio
        app_remote.state.cache_quota = memory_cache_quota

        fake_mp4_b64 = base64.b64encode(b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom").decode("ascii")
        clip_resp = MagicMock(
            status_code=200,
            content=b"{}",
            headers={"content-type": "application/json"},
        )
        clip_resp.json.return_value = {
            "ok": True,
            "videoB64": fake_mp4_b64,
            "contentType": "video/mp4",
            "engine": "catv2ton",
            "latencyMs": 4200,
            "vramPeakMb": 14800,
            "fps": 16,
            "frameCount": 48,
            "durationSeconds": 3.0,
            "width": 512,
            "height": 680,
            "clothType": "upper",
        }
        r_cli = AsyncMock()
        r_cli.request = AsyncMock(return_value=clip_resp)
        r_cm = AsyncMock()
        r_cm.__aenter__.return_value = r_cli

        transport_r = httpx.ASGITransport(app=app_remote)
        async with httpx.AsyncClient(transport=transport_r, base_url="http://testserver") as client:
            with patch("app.providers.remote_video_worker_client.httpx.AsyncClient", return_value=r_cm):
                r_ok = await client.post(
                    "/v1/tryon/stream/motion-clip",
                    json={
                        "sessionId": "clip-remote-1",
                        "privacyConsent": True,
                        "framesB64": [frame_b64, frame_b64],
                        "garmentImageB64": garment_b64,
                        "clothType": "upper",
                        "engine": "catv2ton",
                        "durationSeconds": 3.0,
                    },
                )
        assert r_ok.status_code == 200
        d_ok = r_ok.json()
        assert d_ok["ok"] is True
        assert d_ok["engine"] == "catv2ton"
        assert d_ok["mimeType"] == "video/mp4"
        assert d_ok["clipB64"] == fake_mp4_b64
        assert d_ok["frameCount"] == 48
        assert "clip-secret-never-leak-99" not in r_ok.text
        call = r_cli.request.call_args
        assert call.args[0] == "POST"
        assert call.args[1] == "http://127.0.0.1:4029/v1/video-vton/motion-clip"
        assert call.kwargs["headers"]["X-TryOn-Worker-Secret"] == "clip-secret-never-leak-99"
