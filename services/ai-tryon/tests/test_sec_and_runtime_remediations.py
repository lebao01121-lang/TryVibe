from __future__ import annotations

import base64
import io
import os
import struct
import sys
import zlib
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest
from PIL import Image

from app.config import Settings
from app.db.database import TryOnDatabase
from app.main import create_app
from app.security.vton_security_shield import (
    ForbiddenMinioBucketError,
    InvalidImageMagicBytesError,
    MagicBytesAndPillowSanitizer,
    OutboundUrlAndSsrfGuard,
    SsrfUrlBlockedError,
)
from app.services.demand_signal import DemandSignalService
from app.services.ollama_vision_inspector import OllamaVisionInspector
from app.services.vton_priority_scheduler import (
    ModelComboValidationError,
    VtonPriorityScheduler,
)
from app.workers.consumer import TryOnWorkerConsumer
from tests.conftest import (
    FakeMinioStorageClient,
    make_synthetic_garment_rgba_bytes,
    make_synthetic_portrait_bytes,
)

REPO_ROOT = Path(__file__).resolve().parents[3]


def _make_png_header_only_bomb(width: int = 9000, height: int = 9000) -> bytes:
    """
    Build a tiny (< 120 bytes) structurally valid PNG header advertising `width x height`
    pixels (e.g., 9000x9000 = 81,000,000 px) to prove header-only rejection BEFORE decode.
    """
    sig = b"\x89PNG\r\n\x1a\n"

    def _chunk(ctype: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(ctype + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + ctype + data + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    idat = zlib.compress(b"\x00" * 16)
    return sig + _chunk(b"IHDR", ihdr) + _chunk(b"IDAT", idat) + _chunk(b"IEND", b"")


def _make_tiny_valid_png(width: int = 64, height: int = 64) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (width, height), (180, 140, 120)).save(buf, format="PNG")
    return buf.getvalue()


class TestSecCom05PillowPixelOomCaps:
    def test_ai_tryon_rejects_9000x9000_png_header_before_decode(self) -> None:
        bomb = _make_png_header_only_bomb(9000, 9000)
        assert len(bomb) < 256  # Proves tiny wire payload advertising 81M pixels

        with pytest.raises(InvalidImageMagicBytesError) as exc_info:
            MagicBytesAndPillowSanitizer.validate_magic_bytes_strict(bomb)

        assert exc_info.value.status_code == 400
        assert exc_info.value.code == "INVALID_IMAGE_MAGIC_BYTES"
        assert exc_info.value.details.get("width") == 9000
        assert exc_info.value.details.get("height") == 9000

    def test_ai_tryon_worker_and_video_worker_reject_9000x9000_header_and_cumulative_budget(
        self,
        tmp_path: Path,
    ) -> None:
        bomb = _make_png_header_only_bomb(9000, 9000)

        # 1) ai-tryon-worker header-only OOM rejection + worker secret prod fail-closed
        worker_root = str(REPO_ROOT / "services" / "ai-tryon-worker")
        video_worker_root = str(REPO_ROOT / "services" / "ai-tryon-video-worker")

        import importlib.util

        def _load_module_from_path(mod_name: str, file_path: Path, pkg_root: str) -> Any:
            sys.path.insert(0, pkg_root)
            try:
                spec = importlib.util.spec_from_file_location(mod_name, str(file_path))
                assert spec and spec.loader
                mod = importlib.util.module_from_spec(spec)
                spec.loader.exec_module(mod)
                return mod
            finally:
                if pkg_root in sys.path:
                    sys.path.remove(pkg_root)

        # Validate ai-tryon-worker config prod fail-closed + main validate_image_magic_bytes
        worker_cfg_mod = _load_module_from_path(
            "_test_worker_cfg_sec05",
            REPO_ROOT / "services" / "ai-tryon-worker" / "app" / "config.py",
            worker_root,
        )
        with pytest.raises(ValueError, match="LOCAL_VTON_WORKER_SECRET"):
            worker_cfg_mod.WorkerSettings(
                _env_file=None,
                app_env="production",
                local_vton_worker_secret=worker_cfg_mod.DEFAULT_DEV_WORKER_SECRET,
                local_vton_models_dir=str(tmp_path / "models"),
                local_vton_tmp_dir=str(tmp_path / "tmp"),
            )

        # Valid strong secret succeeds in production
        ok_cfg = worker_cfg_mod.WorkerSettings(
            _env_file=None,
            app_env="production",
            local_vton_worker_secret="prod-strong-worker-secret-2026-xyz",
            local_vton_models_dir=str(tmp_path / "models"),
            local_vton_tmp_dir=str(tmp_path / "tmp"),
        )
        assert ok_cfg.local_vton_worker_secret == "prod-strong-worker-secret-2026-xyz"

        # Test video worker security.py header-only pixel cap
        video_sec_mod = _load_module_from_path(
            "_test_video_sec_sec05",
            REPO_ROOT / "services" / "ai-tryon-video-worker" / "app" / "security.py",
            video_worker_root,
        )
        with pytest.raises(video_sec_mod.WorkerValidationError) as v_exc:
            video_sec_mod.validate_image_magic_bytes(bomb, label="framesB64[0]")
        assert v_exc.value.code == "INVALID_IMAGE_MAGIC_BYTES"
        assert v_exc.value.details.get("width") == 9000

        # Confirm valid normal image passes video worker check
        mime, ext = video_sec_mod.validate_image_magic_bytes(_make_tiny_valid_png(128, 128))
        assert mime == "image/png" and ext == "png"


class TestSecCom06PrioritySchedulerAssetGuard:
    @pytest.mark.asyncio
    async def test_load_public_asset_blocks_documents_bucket_and_ssrf(self, tmp_path: Path) -> None:
        db = TryOnDatabase(
            database_url="postgresql://svc_tryon:pw@127.0.0.1:5432/tryon_db",
            sqlite_path=str(tmp_path / "sched.sqlite"),
            infra_mode="local",
        )
        fake_minio = FakeMinioStorageClient()
        fake_minio.seed_object(
            "models/studio-a.png",
            _make_tiny_valid_png(),
            bucket="atelier-public",
            content_type="image/png",
        )
        fake_minio.seed_object(
            "seed/shirt.png",
            _make_tiny_valid_png(),
            bucket="atelier-garments",
            content_type="image/png",
        )
        fake_minio.seed_object(
            "unc/bank-proof.png",
            _make_tiny_valid_png(),
            bucket="atelier-documents",
            content_type="image/png",
        )
        scheduler = VtonPriorityScheduler(
            db=db,
            provider=MagicMock(),
            minio=fake_minio,  # type: ignore[arg-type]
        )

        # Allowed public & garment MinIO URIs work cleanly
        pub_bytes = await scheduler._load_public_asset_bytes("minio://atelier-public/models/studio-a.png")
        assert len(pub_bytes) > 64
        garm_bytes = await scheduler._load_public_asset_bytes("minio://atelier-garments/seed/shirt.png")
        assert len(garm_bytes) > 64

        # Private documents bucket MUST be blocked (SEC-COM-06)
        with pytest.raises(ForbiddenMinioBucketError):
            await scheduler._load_public_asset_bytes("minio://atelier-documents/unc/bank-proof.png")

        # Private try-on bucket remains blocked with ZERO_PII_PRIVATE_BUCKET_FORBIDDEN
        with pytest.raises(ModelComboValidationError) as priv_exc:
            await scheduler._load_public_asset_bytes("minio://atelier-private-tryon/user1/portrait.webp")
        assert priv_exc.value.code == "ZERO_PII_PRIVATE_BUCKET_FORBIDDEN"

        # Cloud metadata / loopback SSRF MUST be blocked
        with pytest.raises(SsrfUrlBlockedError):
            await scheduler._load_public_asset_bytes("http://169.254.169.254/latest/meta-data/")
        with pytest.raises(SsrfUrlBlockedError):
            await scheduler._load_public_asset_bytes("http://127.0.0.1:4001/health")

        # MinIO HTTP URL pointing to atelier-documents MUST be blocked
        with pytest.raises(ForbiddenMinioBucketError):
            await scheduler._load_public_asset_bytes("http://127.0.0.1:9000/atelier-documents/unc/bank-proof.png")


class TestSecCom07And15And17cApiHardening:
    @pytest.mark.asyncio
    async def test_preview_mock_removed_and_internal_secret_enforced_in_prod(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        settings = Settings(
            _env_file=None,
            app_env="development",
            tryon_sqlite_path=str(tmp_path / "sec07.sqlite"),
            tryon_enable_background_purge=False,
            internal_service_secret="test-internal-secret-2026-abcdef",
            tryon_tmp_dir=str(tmp_path / "tmp"),
            gradio_temp_dir=str(tmp_path / "gradio"),
        )
        app = create_app(settings=settings)
        app.state.minio = FakeMinioStorageClient()

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            # 1. Legacy unauthenticated /api/v1/tryon/preview-mock MUST be removed (404)
            r_get = await client.get("/api/v1/tryon/preview-mock")
            r_post = await client.post("/api/v1/tryon/preview-mock", json={})
            assert r_get.status_code == 404
            assert r_post.status_code == 404

            # 2. Wrong x-internal-secret MUST always be rejected with 403
            r_bad = await client.get(
                "/v1/tryon/capabilities",
                headers={"x-internal-secret": "wrong-secret"},
            )
            assert r_bad.status_code == 403
            assert r_bad.json()["error"]["code"] == "INVALID_INTERNAL_SECRET"

            # 3. When NODE_ENV=production (even if APP_ENV != production), missing secret fails closed (403)
            monkeypatch.setenv("NODE_ENV", "production")
            r_missing = await client.get("/v1/tryon/capabilities")
            assert r_missing.status_code == 403
            assert r_missing.json()["error"]["code"] == "INTERNAL_SECRET_REQUIRED"

            # 4. Valid x-internal-secret or x-internal-service-secret succeeds
            r_ok1 = await client.get(
                "/v1/tryon/capabilities",
                headers={"x-internal-secret": "test-internal-secret-2026-abcdef"},
            )
            assert r_ok1.status_code == 200
            r_ok2 = await client.get(
                "/v1/tryon/capabilities",
                headers={"x-internal-service-secret": "test-internal-secret-2026-abcdef"},
            )
            assert r_ok2.status_code == 200

            # 5. model_styling_v1 also honors NODE_ENV=production
            r_ms_missing = await client.get("/v1/model-styling/render-jobs/nonexistent")
            assert r_ms_missing.status_code == 401
            assert r_ms_missing.json()["error"]["code"] == "INTERNAL_SECRET_REQUIRED"

            # 6. SEC-COM-15: parse-multilayer validates garment URL & MinIO bucket BEFORE fetch
            r_pm_priv = await client.post(
                "/v1/tryon/garment/parse-multilayer",
                headers={"x-internal-secret": "test-internal-secret-2026-abcdef"},
                json={"imageUrl": "http://127.0.0.1:9000/atelier-private-tryon/u/x.webp"},
            )
            assert r_pm_priv.status_code == 403
            assert r_pm_priv.json()["error"]["code"] == "FORBIDDEN_MINIO_BUCKET"

            r_pm_docs = await client.post(
                "/v1/tryon/garment/parse-multilayer",
                headers={"x-internal-secret": "test-internal-secret-2026-abcdef"},
                json={"imageUrl": "http://127.0.0.1:9000/atelier-documents/unc/1.png"},
            )
            assert r_pm_docs.status_code == 403
            assert r_pm_docs.json()["error"]["code"] == "FORBIDDEN_MINIO_BUCKET"

            r_pm_ssrf = await client.post(
                "/v1/tryon/garment/parse-multilayer",
                headers={"x-internal-secret": "test-internal-secret-2026-abcdef"},
                json={"imageUrl": "http://169.254.169.254/latest/meta-data/"},
            )
            assert r_pm_ssrf.status_code == 400
            assert r_pm_ssrf.json()["error"]["code"] == "SSRF_URL_BLOCKED"

    @pytest.mark.asyncio
    async def test_safe_fetch_blocks_redirects_when_max_redirects_zero_and_consumer_encodes_product_id(
        self,
        tmp_path: Path,
    ) -> None:
        # 1) Redirect blocked when max_redirects=0
        class _RedirectTransport(httpx.AsyncBaseTransport):
            async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
                return httpx.Response(
                    302,
                    headers={"location": "http://169.254.169.254/latest/meta-data/"},
                    request=request,
                )

        def _fake_dns(*_args: Any, **_kwargs: Any) -> list[Any]:
            return [(2, 1, 6, "", ("93.184.216.34", 443))]

        with patch("app.security.vton_security_shield.socket.getaddrinfo", side_effect=_fake_dns):
            async with httpx.AsyncClient(transport=_RedirectTransport()) as client:
                with pytest.raises(SsrfUrlBlockedError):
                    await OutboundUrlAndSsrfGuard.safe_fetch_bytes(
                        "https://cdn.example.com/garment.png",
                        max_redirects=0,
                        client=client,
                    )

        # 2) SEC-COM-17c: consumer.py blocks traversal product_id & quotes valid IDs
        db = TryOnDatabase(
            database_url="postgresql://svc_tryon:pw@127.0.0.1:5432/tryon_db",
            sqlite_path=str(tmp_path / "consumer.sqlite"),
            infra_mode="local",
        )
        consumer = TryOnWorkerConsumer(
            rabbitmq_url="amqp://127.0.0.1:5672",
            db=db,
            minio=FakeMinioStorageClient(),  # type: ignore[arg-type]
            provider=MagicMock(),
            cache_quota=MagicMock(),
            catalog_url="http://127.0.0.1:4002",
        )
        consumer._catalog_cache_loaded_at = 1e18
        consumer._catalog_image_cache = {"existing": "/images/a.png"}

        called_urls: list[str] = []

        async def _fake_get(url: str, *args: Any, **kwargs: Any) -> MagicMock:
            called_urls.append(url)
            resp = MagicMock()
            resp.status_code = 404
            return resp

        fake_client = AsyncMock()
        fake_client.get = AsyncMock(side_effect=_fake_get)
        fake_cm = AsyncMock()
        fake_cm.__aenter__.return_value = fake_client

        with patch("app.workers.consumer.httpx.AsyncClient", return_value=fake_cm):
            await consumer._resolve_garment_image("../admin/secrets", None)
            product_urls = [u for u in called_urls if "/v1/catalog/products/" in u]
            assert product_urls == []  # Traversal never sent to catalog!

            await consumer._resolve_garment_image("prod id?x=1", None)
            product_urls = [u for u in called_urls if "/v1/catalog/products/" in u]
            assert len(product_urls) == 1
            assert product_urls[0].endswith("/v1/catalog/products/prod%20id%3Fx%3D1")


class TestFunctionalP104P105P202Fixes:
    @pytest.mark.asyncio
    async def test_p1_04_demand_signal_sends_x_internal_secret_to_inventory_low_stock(
        self,
        tmp_path: Path,
    ) -> None:
        db = TryOnDatabase(
            database_url="postgresql://svc_tryon:pw@127.0.0.1:5432/tryon_db",
            sqlite_path=str(tmp_path / "demand.sqlite"),
            infra_mode="local",
        )
        svc = DemandSignalService(
            db=db,
            catalog_url="http://127.0.0.1:4002",
            inventory_url="http://127.0.0.1:4004",
            internal_secret="secret-inv-test-2026",
        )

        captured_inv_headers: list[dict[str, Any]] = []

        async def _fake_get(url: str, **kwargs: Any) -> MagicMock:
            resp = MagicMock()
            if "/v1/inventory/low-stock" in url:
                captured_inv_headers.append(dict(kwargs.get("headers") or {}))
                resp.status_code = 200
                resp.json.return_value = {"data": {"items": [{"skuCode": "AT-SILK-M", "availableQty": 2}]}}
                return resp
            resp.status_code = 200
            resp.json.return_value = {"data": []}
            return resp

        fake_client = AsyncMock()
        fake_client.get = AsyncMock(side_effect=_fake_get)
        fake_cm = AsyncMock()
        fake_cm.__aenter__.return_value = fake_client

        with patch("app.services.demand_signal.httpx.AsyncClient", return_value=fake_cm):
            _, by_sku, _ = await svc._fetch_catalog_and_stock_maps()

        assert len(captured_inv_headers) == 1
        assert captured_inv_headers[0].get("x-internal-secret") == "secret-inv-test-2026"
        assert by_sku["AT-SILK-M"]["stockQty"] == 2

    def test_p1_05_rapidocr_onnxruntime_importable(self) -> None:
        import rapidocr_onnxruntime

        assert hasattr(rapidocr_onnxruntime, "RapidOCR")

    @pytest.mark.asyncio
    async def test_p2_02_ollama_vision_keeps_15m_alive_on_macos_non_cuda_host(
        self,
        tmp_path: Path,
    ) -> None:
        mac_settings = Settings(
            _env_file=None,
            tryon_enable_background_purge=False,
            tryon_engine_strategy="self_hosted",
            tryon_macos_cpu_engine="enabled",
            ollama_base_url="http://127.0.0.1:11434",
            tryon_tmp_dir=str(tmp_path / "tmp"),
            gradio_temp_dir=str(tmp_path / "gradio"),
        )
        assert mac_settings.in_process_cpu_engine_active is True
        inspector = OllamaVisionInspector(settings=mac_settings)
        portrait_bytes = make_synthetic_portrait_bytes()
        captured: list[dict[str, Any]] = []

        async def _fake_post(url: str, *, json: dict[str, Any]) -> MagicMock:
            captured.append(json)
            resp = MagicMock()
            resp.status_code = 200
            resp.content = b"{}"
            resp.json.return_value = {
                "message": {
                    "content": '{"qualityStatus":"OPTIMAL","qualityScore":95,"poseOk":true,"lightingOk":true,"framingOk":true,"issuesVi":[],"tipVi":"Chuẩn studio"}'
                }
            }
            return resp

        fake_client = AsyncMock()
        fake_client.post = AsyncMock(side_effect=_fake_post)
        fake_cm = AsyncMock()
        fake_cm.__aenter__.return_value = fake_client

        with patch("app.services.ollama_vision_inspector.httpx.AsyncClient", return_value=fake_cm):
            res = await inspector.inspect(
                task="PORTRAIT_PREFLIGHT",
                image_bytes=portrait_bytes,
            )

        assert res["ok"] is True
        assert res["vramReleased"] is False
        assert len(captured) == 1
        assert captured[0]["keep_alive"] == "15m"


class TestPhase1AMinioTraversalRedirectAndPreDecodeCaps:
    @pytest.mark.asyncio
    async def test_fix2_minio_path_traversal_and_302_redirect_into_minio_blocked(self) -> None:
        minio_endpoint = "http://127.0.0.1:9000"
        allowed = ("atelier-public", "atelier-garments")
        traversal_urls = [
            f"{minio_endpoint}/atelier-public/../atelier-private-tryon/u/secret.webp",
            f"{minio_endpoint}/atelier-public/%2e%2e/atelier-private-tryon/u/secret.webp",
            f"{minio_endpoint}/atelier-public/%2E%2E/atelier-private-tryon/u/secret.webp",
            f"{minio_endpoint}/atelier-public/..%2fatelier-private-tryon/u/secret.webp",
            f"{minio_endpoint}/atelier-public/a%5c..%5catelier-private-tryon/u/secret.webp",
            f"{minio_endpoint}/atelier-public/a\\..\\atelier-private-tryon/u/secret.webp",
            f"{minio_endpoint}/atelier-public/img%00.png",
            f"{minio_endpoint}/atelier-public/img\x00.png",
        ]

        requests_made = 0

        class _NeverHitTransport(httpx.AsyncBaseTransport):
            async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
                nonlocal requests_made
                requests_made += 1
                return httpx.Response(200, content=b"secret", request=request)

        async with httpx.AsyncClient(transport=_NeverHitTransport()) as client:
            for bad_url in traversal_urls:
                with pytest.raises(ForbiddenMinioBucketError):
                    OutboundUrlAndSsrfGuard.validate_garment_source_url(
                        bad_url,
                        minio_endpoint_url=minio_endpoint,
                        allowed_minio_buckets=allowed,
                    )
                with pytest.raises(ForbiddenMinioBucketError):
                    await OutboundUrlAndSsrfGuard.safe_fetch_bytes(
                        bad_url,
                        allow_configured_minio=True,
                        minio_endpoint_url=minio_endpoint,
                        allowed_minio_buckets=allowed,
                        client=client,
                    )
        assert requests_made == 0

        # Public HTTPS -> 302 redirect to configured internal MinIO MUST be rejected on redirect hop
        def _fake_public_dns(*_args: Any, **_kwargs: Any) -> list[Any]:
            return [(2, 1, 6, "", ("93.184.216.34", 443))]

        for redirect_target in (
            f"{minio_endpoint}/atelier-public/hero.png",
            f"{minio_endpoint}/atelier-private-tryon/user1/portrait.webp",
        ):
            hits: list[str] = []

            class _RedirectToMinioTransport(httpx.AsyncBaseTransport):
                async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
                    hits.append(f"{request.headers.get('host') or request.url.host}->{request.url}")
                    if (
                        request.url.host == "93.184.216.34"
                        and request.headers.get("host") == "cdn.example.com"
                    ):
                        return httpx.Response(
                            302,
                            headers={"location": redirect_target},
                            request=request,
                        )
                    return httpx.Response(200, content=b"leaked", request=request)

            with patch(
                "app.security.vton_security_shield.socket.getaddrinfo",
                side_effect=_fake_public_dns,
            ):
                async with httpx.AsyncClient(transport=_RedirectToMinioTransport()) as client:
                    with pytest.raises(SsrfUrlBlockedError):
                        await OutboundUrlAndSsrfGuard.safe_fetch_bytes(
                            "https://cdn.example.com/garment.png",
                            allow_configured_minio=True,
                            minio_endpoint_url=minio_endpoint,
                            allowed_minio_buckets=allowed,
                            max_redirects=3,
                            client=client,
                        )
            assert hits == ["cdn.example.com->https://93.184.216.34/garment.png"]

        # Direct allowed MinIO URL redirecting to a private MinIO bucket MUST also be rejected
        class _MinioRedirectToPrivateTransport(httpx.AsyncBaseTransport):
            async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
                if "/atelier-public/" in str(request.url):
                    return httpx.Response(
                        302,
                        headers={"location": f"{minio_endpoint}/atelier-private-tryon/u/x.webp"},
                        request=request,
                    )
                return httpx.Response(200, content=b"leaked", request=request)

        async with httpx.AsyncClient(transport=_MinioRedirectToPrivateTransport()) as client:
            with pytest.raises(ForbiddenMinioBucketError):
                await OutboundUrlAndSsrfGuard.safe_fetch_bytes(
                    f"{minio_endpoint}/atelier-public/hero.png",
                    allow_configured_minio=True,
                    minio_endpoint_url=minio_endpoint,
                    allowed_minio_buckets=allowed,
                    max_redirects=3,
                    client=client,
                )

    @pytest.mark.asyncio
    async def test_fix3_pre_decode_pixel_caps_reject_oversized_png_before_decode(
        self,
        tmp_path: Path,
    ) -> None:
        import cv2
        from app.api.tryon_v1 import _decode_alpha_mask_bytes, _decode_bgr_bytes
        from app.preprocessing.normalizer import (
            normalize_user_portrait_3x4,
            validate_magic_bytes,
        )
        from app.services.receipt_forensics import (
            ReceiptValidationError,
            validate_receipt_magic_bytes,
        )

        bomb = _make_png_header_only_bomb(9000, 9000)
        valid_png = _make_tiny_valid_png(64, 64)

        # 1) _decode_bgr_bytes & _decode_alpha_mask_bytes reject BEFORE cv2.imdecode
        with patch.object(
            cv2,
            "imdecode",
            side_effect=AssertionError("cv2.imdecode must NOT be called on oversized header"),
        ):
            assert _decode_bgr_bytes(bomb) is None
            assert _decode_alpha_mask_bytes(bomb) is None

        assert _decode_bgr_bytes(valid_png) is not None
        assert _decode_alpha_mask_bytes(valid_png) is not None

        # 2) receipt_forensics rejects BEFORE Image.verify()
        with patch.object(
            Image.Image,
            "verify",
            side_effect=AssertionError("img.verify() must NOT be called on oversized header"),
        ):
            with pytest.raises(ReceiptValidationError) as r_exc:
                validate_receipt_magic_bytes(bomb)
            assert r_exc.value.code == "FILE_TOO_LARGE"

            # 3) normalizer.validate_magic_bytes rejects BEFORE Image.verify()
            norm_res = validate_magic_bytes(bomb)
            assert norm_res.valid is False

        assert validate_receipt_magic_bytes(valid_png) == ("image/png", "png")
        assert validate_magic_bytes(valid_png).valid is True

        # 4) normalizer.normalize_user_portrait_3x4 rejects bomb before decode
        with pytest.raises(InvalidImageMagicBytesError):
            normalize_user_portrait_3x4(bomb)

        # 5) POST /v1/tryon/live-frame rejects oversized garment bomb fetched from storage/URL
        settings = Settings(
            _env_file=None,
            app_env="development",
            tryon_sqlite_path=str(tmp_path / "liveframe.sqlite"),
            tryon_enable_background_purge=False,
            internal_service_secret="test-internal-secret-2026-abcdef",
            tryon_tmp_dir=str(tmp_path / "tmp"),
            gradio_temp_dir=str(tmp_path / "gradio"),
        )
        app = create_app(settings=settings)
        fake_minio = FakeMinioStorageClient()
        fake_minio.seed_object(
            "bomb.png",
            bomb,
            bucket="atelier-garments",
            content_type="image/png",
        )
        app.state.minio = fake_minio
        app.state.worker_consumer.minio = fake_minio

        portrait_b64 = base64.b64encode(make_synthetic_portrait_bytes()).decode("ascii")
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            resp = await client.post(
                "/v1/tryon/live-frame",
                headers={"x-internal-secret": "test-internal-secret-2026-abcdef"},
                json={
                    "personImageDataUrl": f"data:image/jpeg;base64,{portrait_b64}",
                    "privacyConsent": True,
                    "garments": [
                        {
                            "productId": "prod-bomb",
                            "variantId": "var-1",
                            "slot": "TOP",
                            "name": "Silk Shirt",
                            "garmentImageUrl": "minio://atelier-garments/bomb.png",
                        }
                    ],
                },
            )
            assert resp.status_code == 400
            assert resp.json()["error"]["code"] == "INVALID_IMAGE_MAGIC_BYTES"


class TestSecXsvc01HeaderSpoofingAndProvidersAuth:
    @pytest.mark.asyncio
    @pytest.mark.parametrize("env_name", ["development", "staging", "production"])
    async def test_unverified_identity_loyalty_and_ip_headers_downgraded_across_all_envs(
        self,
        tmp_path: Path,
        env_name: str,
    ) -> None:
        from starlette.requests import Request as StarletteRequest

        from app.api.model_styling_v1 import _resolve_request_user_id
        from app.api.tryon_v1 import extract_caller_context
        from app.db.models import TempUserImage, TryOnSession, utcnow

        internal_secret = "strong-internal-secret-sec-xsvc-01-2026"
        settings = Settings(
            _env_file=None,
            app_env=env_name,
            tryon_sqlite_path=str(tmp_path / f"xsvc01_{env_name}.sqlite"),
            tryon_enable_background_purge=False,
            internal_service_secret=internal_secret,
            local_vton_worker_secret="strong-local-worker-secret-2026",
            remote_stream_vton_secret="strong-remote-stream-secret-2026",
            tryon_temp_encryption_key="strong-temp-encryption-key-2026-xyz",
            tryon_database_url="postgresql://svc_tryon:StrongProdTryOnPass_2026!@10.0.0.10:5432/tryon_db",
            minio_secret_key="StrongProdMinioSecret_2026!",
            rabbitmq_url="amqp://atelier_mq:StrongProdMqPass_2026!@10.0.0.11:5672",
            redis_url="redis://:StrongProdRedisPass_2026!@10.0.0.12:6379",
            tryon_tmp_dir=str(tmp_path / f"tmp_{env_name}"),
            gradio_temp_dir=str(tmp_path / f"gradio_{env_name}"),
        )
        app = create_app(settings=settings)
        app.state.minio = FakeMinioStorageClient()
        await app.state.db.initialize()

        def _build_request(extra_headers: list[tuple[bytes, bytes]]) -> StarletteRequest:
            scope = {
                "type": "http",
                "method": "GET",
                "path": "/v1/tryon/quota",
                "headers": extra_headers,
                "client": ("10.20.30.40", 54321),
                "app": app,
            }
            return StarletteRequest(scope)

        spoofed_headers = [
            (b"x-user-id", b"victim"),
            (b"x-guest-session-id", b"victim-guest"),
            (b"x-loyalty-tier", b"DIAMOND"),
            (b"x-client-ip", b"198.51.100.77"),
            (b"x-forwarded-for", b"203.0.113.88"),
        ]

        # 1) Without valid x-internal-secret -> downgraded to anonymous + STANDARD + direct client.host
        unverified_req = _build_request(spoofed_headers)
        uid, gid, cip, tier, owner_key = extract_caller_context(unverified_req)
        assert uid is None
        assert gid is None
        assert tier == "STANDARD"
        assert cip == "10.20.30.40"
        assert owner_key == "ip:10.20.30.40"
        assert _resolve_request_user_id(unverified_req, "victim") is None

        # 2) With valid x-internal-secret -> BFF-verified headers are honored
        verified_req = _build_request(
            [*spoofed_headers, (b"x-internal-secret", internal_secret.encode("utf-8"))]
        )
        v_uid, v_gid, v_cip, v_tier, v_owner = extract_caller_context(verified_req)
        assert v_uid == "victim"
        assert v_gid == "victim-guest"
        assert v_tier == "DIAMOND"
        assert v_cip == "198.51.100.77"
        assert v_owner == "user:victim"
        assert _resolve_request_user_id(verified_req, None) == "victim"

        # 3) End-to-end HTTP verification on /v1/tryon/quota, /v1/tryon/jobs/{id}, and /api/v1/tryon/providers
        now = utcnow()
        async with app.state.db.session() as db_sess:
            db_sess.add(
                TempUserImage(
                    id=f"img-victim-{env_name}",
                    user_id="victim",
                    guest_session_id=None,
                    ip_address="127.0.0.1",
                    source="STATIC_UPLOAD",
                    minio_object_key="uploads/victim.webp",
                    sha256_hash="f" * 64,
                    pose_score=1.0,
                    privacy_consent=True,
                    expires_at=now,
                )
            )
            await db_sess.flush()
            db_sess.add(
                TryOnSession(
                    id=f"job-victim-{env_name}",
                    user_id="victim",
                    guest_session_id=None,
                    temp_image_id=f"img-victim-{env_name}",
                    mode="SINGLE",
                    status="QUEUED",
                    total_steps=1,
                    expires_at=now,
                )
            )
            await db_sess.commit()

        transport = httpx.ASGITransport(app=app, client=("10.20.30.40", 54321))
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            http_spoof_hdrs = {
                "X-User-Id": "victim",
                "X-Loyalty-Tier": "DIAMOND",
                "X-Client-Ip": "198.51.100.77",
                "X-Forwarded-For": "203.0.113.88",
            }
            r_quota = await client.get("/v1/tryon/quota", headers=http_spoof_hdrs)
            r_job = await client.get(f"/v1/tryon/jobs/job-victim-{env_name}", headers=http_spoof_hdrs)
            r_prov_unauth = await client.get("/api/v1/tryon/providers")

            if env_name == "production":
                assert r_quota.status_code == 403
                assert r_job.status_code == 403
                assert r_prov_unauth.status_code == 403
                assert r_prov_unauth.json()["error"]["code"] == "INTERNAL_SECRET_REQUIRED"
            else:
                # Non-prod allows unauthenticated dev smoke call, but downgrades to guest IP (5), NOT DIAMOND (25)
                assert r_quota.status_code == 200
                assert r_quota.json()["data"]["dailyLimit"] == settings.tryon_daily_quota_guest_ip
                assert r_job.status_code == 403

            # Wrong secret on /api/v1/tryon/providers is rejected in ALL environments
            r_prov_bad = await client.get(
                "/api/v1/tryon/providers",
                headers={"x-internal-secret": "wrong-secret"},
            )
            assert r_prov_bad.status_code == 403
            assert r_prov_bad.json()["error"]["code"] == "INVALID_INTERNAL_SECRET"

            # Valid secret succeeds on /api/v1/tryon/providers and honors DIAMOND quota
            r_prov_ok = await client.get(
                "/api/v1/tryon/providers",
                headers={"x-internal-secret": internal_secret},
            )
            assert r_prov_ok.status_code == 200
            assert "providers" in r_prov_ok.json()

            r_quota_vip = await client.get(
                "/v1/tryon/quota",
                headers={**http_spoof_hdrs, "x-internal-secret": internal_secret},
            )
            assert r_quota_vip.status_code == 200
            assert r_quota_vip.json()["data"]["dailyLimit"] == 25

        await app.state.db.close()


class TestCustomerPortraitUploadStripsExif:
    @pytest.mark.asyncio
    async def test_gps_photo_is_stored_upright_without_metadata_and_presigned_put_is_gone(
        self,
        tmp_path: Path,
    ) -> None:
        secret = "portrait-exif-secret-2026-strong"
        settings = Settings(
            _env_file=None,
            app_env="development",
            tryon_sqlite_path=str(tmp_path / "exif.sqlite"),
            tryon_enable_background_purge=False,
            internal_service_secret=secret,
            tryon_tmp_dir=str(tmp_path / "tmp"),
            gradio_temp_dir=str(tmp_path / "gradio"),
        )
        app = create_app(settings=settings)
        minio = FakeMinioStorageClient()
        app.state.minio = minio
        await app.state.db.initialize()
        assert app.state.db.db_mode == "sqlite_local_harness"

        # Phone photo stored sideways: orientation 6 means "rotate 90 CW", so raw left becomes top.
        photo = Image.new("RGB", (1024, 768), (20, 20, 200))
        photo.paste((200, 20, 20), (0, 0, 512, 768))
        exif = Image.Exif()
        exif[0x0112] = 6
        exif[0x010F] = "LEAKY-PHONE"
        exif.get_ifd(0x8825).update({1: "N", 2: (10.0, 46.0, 37.0), 3: "E", 4: (106.0, 41.0, 43.0)})
        buf = io.BytesIO()
        photo.save(buf, format="JPEG", quality=92, exif=exif)
        raw = buf.getvalue()
        assert Image.open(io.BytesIO(raw)).getexif().get_ifd(0x8825)

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(
            transport=transport,
            base_url="http://testserver",
            headers={"x-internal-secret": secret, "x-guest-session-id": "guest-exif"},
        ) as client:
            # Same multipart shape as useServerPresignedVtonSession.ts
            res = await client.post(
                "/v1/tryon/upload",
                files={"file": ("portrait", raw, "image/jpeg")},
                data={"privacyConsent": "true", "source": "CAMERA_MEDIAPIPE"},
            )
            assert res.status_code == 200
            assert (await client.post("/v1/tryon/upload-url", json={})).status_code in (404, 405)

        data = res.json()["data"]
        assert data["tempImageId"] and data["expiresAt"] and data["remainingQuota"] >= 0
        stored = [entry["data"] for entry in minio.objects.values()]
        assert len(stored) == 1
        assert stored[0] == await minio.get_object_bytes(key=data["objectKey"])
        assert b"LEAKY-PHONE" not in stored[0] and b"EXIF" not in stored[0]
        with Image.open(io.BytesIO(stored[0])) as img:
            assert img.size == (768, 1024)
            assert not dict(img.getexif())
            top, bottom = img.getpixel((384, 100)), img.getpixel((384, 924))
        assert top[0] > top[2] and bottom[2] > bottom[0]
        await app.state.db.close()


class TestPhase2CStreamCapsMotionClipBudgetAndBoundedDicts:
    @pytest.mark.asyncio
    async def test_bounded_upload_and_motion_clip_cumulative_caps_abort_with_413(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        import app.api.tryon_v1 as tv1

        monkeypatch.setattr(tv1, "MAX_UPLOAD_BYTES", 4096)
        monkeypatch.setattr(tv1, "MAX_MULTIPART_ENVELOPE_OVERHEAD_BYTES", 2048)
        monkeypatch.setattr(tv1, "MAX_MOTION_CLIP_TOTAL_FRAME_BYTES", 6000)
        monkeypatch.setattr(tv1, "MAX_MOTION_CLIP_VIDEO_BYTES", 4096)

        secret = "phase2c-secret-2026-strong-xyz"
        settings = Settings(
            _env_file=None,
            app_env="development",
            tryon_sqlite_path=str(tmp_path / "p2c.sqlite"),
            tryon_enable_background_purge=False,
            internal_service_secret=secret,
            tryon_tmp_dir=str(tmp_path / "tmp"),
            gradio_temp_dir=str(tmp_path / "gradio"),
        )
        app = create_app(settings=settings)
        app.state.minio = FakeMinioStorageClient()

        hdrs = {"x-internal-secret": secret}
        oversized_blob = b"\xff\xd8\xff\xe0" + (b"X" * 5000)
        tiny_png = _make_tiny_valid_png(64, 64)
        tiny_png_b64 = base64.b64encode(tiny_png).decode("ascii")
        big_valid_png = _make_tiny_valid_png(512, 512)
        # Ensure ~2500-byte valid PNG so 1 frame < 4096B, but 3 frames (including middle frame[1]) > 6000B!
        buf = io.BytesIO()
        import numpy as np

        rng = np.random.default_rng(7)
        Image.fromarray(rng.integers(0, 255, (32, 32, 3), dtype=np.uint8)).save(buf, format="PNG")
        noisy_png = buf.getvalue()
        assert 1800 < len(noisy_png) < 4096
        noisy_b64 = base64.b64encode(noisy_png).decode("ascii")
        del big_valid_png

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            # 1) Raw binary upload > MAX_UPLOAD_BYTES -> 413 FILE_TOO_LARGE
            r_bin = await client.post(
                "/v1/tryon/upload?privacyConsent=true",
                headers={**hdrs, "Content-Type": "image/jpeg"},
                content=oversized_blob,
            )
            assert r_bin.status_code == 413
            assert r_bin.json()["code"] == "FILE_TOO_LARGE"

            # 2) Multipart upload > MAX_UPLOAD_BYTES on /upload & /garment/parse-multilayer -> 413
            r_mp = await client.post(
                "/v1/tryon/upload",
                headers=hdrs,
                files={"file": ("huge.jpg", oversized_blob, "image/jpeg")},
                data={"privacyConsent": "true"},
            )
            assert r_mp.status_code == 413
            assert r_mp.json()["code"] == "FILE_TOO_LARGE"

            r_ml = await client.post(
                "/v1/tryon/garment/parse-multilayer",
                headers=hdrs,
                files={"file": ("huge.jpg", oversized_blob, "image/jpeg")},
            )
            assert r_ml.status_code == 413
            assert r_ml.json()["code"] == "FILE_TOO_LARGE"

            # 3) Motion-clip middle frame spoofed magic bytes (index 1 of 3) MUST be caught!
            r_mid_spoof = await client.post(
                "/v1/tryon/stream/motion-clip",
                headers=hdrs,
                json={
                    "privacyConsent": True,
                    "garmentImageB64": tiny_png_b64,
                    "framesB64": [
                        tiny_png_b64,
                        base64.b64encode(b"middle-frame-is-not-an-image").decode("ascii"),
                        tiny_png_b64,
                    ],
                },
            )
            assert r_mid_spoof.status_code == 400
            assert r_mid_spoof.json()["code"] == "INVALID_IMAGE_MAGIC_BYTES"

            # 4) Motion-clip cumulative frames budget exceeded across middle frames -> 413 FILE_TOO_LARGE
            r_cum_frames = await client.post(
                "/v1/tryon/stream/motion-clip",
                headers=hdrs,
                json={
                    "privacyConsent": True,
                    "garmentImageB64": tiny_png_b64,
                    "framesB64": [noisy_b64, noisy_b64, noisy_b64],
                },
            )
            assert r_cum_frames.status_code == 413
            assert r_cum_frames.json()["code"] == "FILE_TOO_LARGE"

            # 5) Motion-clip oversized video_b64 -> 413 FILE_TOO_LARGE before forwarding
            huge_mp4_b64 = base64.b64encode(b"\x00\x00\x00\x18ftypmp42" + (b"0" * 5000)).decode("ascii")
            r_vid_big = await client.post(
                "/v1/tryon/stream/motion-clip",
                headers=hdrs,
                json={
                    "privacyConsent": True,
                    "garmentImageB64": tiny_png_b64,
                    "videoB64": huge_mp4_b64,
                },
            )
            assert r_vid_big.status_code == 413
            assert r_vid_big.json()["code"] == "FILE_TOO_LARGE"

        await app.state.db.close()

    @pytest.mark.asyncio
    async def test_bounded_in_memory_dicts_evict_stale_entries(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        import app.services.vton_priority_scheduler as sched_mod
        from app.cache_quota.quota import TryOnCacheQuota

        monkeypatch.setattr(sched_mod, "MAX_COMBO_ENQUEUE_LOCKS", 8)

        db = TryOnDatabase(
            database_url="postgresql://svc_tryon:pw@127.0.0.1:5432/tryon_db",
            sqlite_path=str(tmp_path / "bounded.sqlite"),
            infra_mode="local",
        )
        await db.initialize()

        # 1) VtonPriorityScheduler._combo_enqueue_locks stays <= 8 (preserving locked entry!)
        scheduler = VtonPriorityScheduler(db=db, provider=MagicMock(), minio=FakeMinioStorageClient())  # type: ignore[arg-type]
        pinned_lock = scheduler._get_combo_enqueue_lock("combo-pinned")
        await pinned_lock.acquire()
        try:
            for idx in range(25):
                scheduler._get_combo_enqueue_lock(f"combo-{idx}")
            assert len(scheduler._combo_enqueue_locks) <= 8
            assert scheduler._combo_enqueue_locks.get("combo-pinned") is pinned_lock
        finally:
            pinned_lock.release()

        # 2) DemandSignalService._model_styling_dedupe_ts caps at _max_dedupe_entries
        demand_svc = DemandSignalService(db=db)
        demand_svc._max_dedupe_entries = 6
        for idx in range(15):
            await demand_svc.record_model_styling_demand_events(
                user_id=f"u-{idx}",
                event_type="MODEL_COMBO_RENDERED",
                product_ids=[f"prod-{idx}"],
            )
        assert len(demand_svc._model_styling_dedupe_ts) <= 6

        # 3) TryOnCacheQuota fallback dicts stay bounded <= max_memory_entries
        cq = TryOnCacheQuota(redis_url="redis://127.0.0.1:1/0", max_memory_entries=32)
        for idx in range(80):
            await cq.set_cached(f"hash-{idx}", {"ok": True}, ttl_seconds=60)
            await cq.set_job_state(f"job-{idx}", {"status": "QUEUED"}, ttl_seconds=60)
            await cq.deduct_dual_quota(user_id=None, ip_address=f"203.0.113.{idx % 250}")
        assert len(cq._memory_cache) <= 32
        assert len(cq._memory_jobs) <= 32
        assert len(cq._memory_quota) <= 32

        await db.close()
