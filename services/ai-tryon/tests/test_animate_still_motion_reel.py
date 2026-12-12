from __future__ import annotations

import base64
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import httpx

from app.api.tryon_v1 import clear_local_worker_health_cache
from app.config import Settings
from app.main import create_app
from app.workers.consumer import TryOnWorkerConsumer
from tests.conftest import (
    FakeMinioStorageClient,
    StubSuccessVtonProvider,
    make_synthetic_portrait_bytes,
)


def _build_test_tryon_app(
    *,
    tmp_path: Path,
    isolated_db: Any,
    memory_cache_quota: Any,
    fake_minio: FakeMinioStorageClient,
    local_vton_endpoint: str = "http://127.0.0.1:4019",
    worker_secret: str = "secret-motion-worker-test",
) -> Any:
    clear_local_worker_health_cache()
    settings = Settings(
        _env_file=None,
        tryon_enable_background_purge=False,
        tryon_engine_strategy="self_hosted",
        tryon_allow_zerogpu_fallback=False,
        local_vton_endpoint=local_vton_endpoint,
        local_vton_worker_secret=worker_secret,
        tryon_tmp_dir=str(tmp_path / "tmp"),
        gradio_temp_dir=str(tmp_path / "gradio-tmp"),
    )
    app = create_app(settings=settings)
    app.state.db = isolated_db
    app.state.minio = fake_minio
    app.state.cache_quota = memory_cache_quota
    stub_provider = StubSuccessVtonProvider()
    app.state.provider = stub_provider
    app.state.worker_consumer = TryOnWorkerConsumer(
        rabbitmq_url="amqp://guest:guest@127.0.0.1:1",
        provider=stub_provider,
        cache_quota=memory_cache_quota,
        db=isolated_db,
        minio=fake_minio,  # type: ignore[arg-type]
    )
    return app


class TestAnimateStillMotionReelProxy:
    async def test_animate_still_success_proxies_secret_and_returns_locked_contract(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        app = _build_test_tryon_app(
            tmp_path=tmp_path,
            isolated_db=isolated_db,
            memory_cache_quota=memory_cache_quota,
            fake_minio=fake_minio,
        )
        portrait_b64 = base64.b64encode(make_synthetic_portrait_bytes()).decode("ascii")
        portrait_data_url = f"data:image/jpeg;base64,{portrait_b64}"

        captured_calls: list[dict[str, Any]] = []
        captured_timeouts: list[Any] = []

        async def _mock_post(url: str, *, json: dict[str, Any], headers: dict[str, str]) -> Any:
            captured_calls.append({"url": url, "json": json, "headers": headers})
            resp = MagicMock()
            resp.status_code = 200
            resp.content = b"{}"
            resp.json.return_value = {
                "ok": True,
                "motionDataUrl": "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=",
                "contentType": "image/webp",
                "format": "webp",
                "width": 576,
                "height": 768,
                "frameCount": 54,
                "fps": 18,
                "durationSeconds": 3.0,
                "preset": "runway_zoom",
                "depthBackend": "segformer_silhouette_2_5d",
                "latencyMs": 1420,
                "zeroPiiRamOnly": True,
            }
            return resp

        mock_client = AsyncMock()
        mock_client.post = AsyncMock(side_effect=_mock_post)
        mock_cm = AsyncMock()
        mock_cm.__aenter__.return_value = mock_client

        def _client_factory(*args: Any, **kwargs: Any) -> Any:
            captured_timeouts.append(kwargs.get("timeout"))
            return mock_cm

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            with patch("app.api.tryon_v1.httpx.AsyncClient", side_effect=_client_factory):
                res = await client.post(
                    "/v1/tryon/animate-still",
                    json={
                        "imageBase64": portrait_data_url,
                        "clothType": "ao_dai",
                        "preset": "runway_zoom",
                        "durationSeconds": 3.0,
                        "fps": 18,
                        "outputFormat": "webp",
                    },
                )

        assert res.status_code == 200
        body = res.json()
        assert body["success"] is True
        assert body["ok"] is True
        assert body["motionDataUrl"].startswith("data:image/webp;base64,")
        assert body["contentType"] == "image/webp"
        assert body["format"] == "webp"
        assert body["width"] == 576
        assert body["height"] == 768
        assert body["frameCount"] == 54
        assert body["fps"] == 18
        assert body["durationSeconds"] == 3.0
        assert body["preset"] == "runway_zoom"
        assert body["depthBackend"] == "segformer_silhouette_2_5d"
        assert body["latencyMs"] == 1420
        assert body["zeroPiiRamOnly"] is True
        assert body["data"]["motionDataUrl"] == body["motionDataUrl"]

        # Zero-PII RAM-only: 0 objects written to MinIO
        assert len(fake_minio.objects) == 0

        # Verify worker URL, secret header, timeout, and exact camelCase payload
        assert len(captured_calls) == 1
        assert captured_calls[0]["url"] == "http://127.0.0.1:4019/v1/tryon/animate-still"
        assert (
            captured_calls[0]["headers"]["X-TryOn-Worker-Secret"]
            == "secret-motion-worker-test"
        )
        assert captured_calls[0]["json"] == {
            "imageBase64": portrait_data_url,
            "clothType": "ao_dai",
            "preset": "runway_zoom",
            "durationSeconds": 3.0,
            "fps": 18,
            "outputFormat": "webp",
        }
        assert len(captured_timeouts) == 1
        assert captured_timeouts[0].read == 45.0

    async def test_animate_still_rejects_invalid_magic_bytes_and_invalid_fields_400(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        app = _build_test_tryon_app(
            tmp_path=tmp_path,
            isolated_db=isolated_db,
            memory_cache_quota=memory_cache_quota,
            fake_minio=fake_minio,
        )
        valid_b64 = base64.b64encode(make_synthetic_portrait_bytes()).decode("ascii")
        spoofed_b64 = base64.b64encode(b"<html><script>alert(1)</script></html>").decode("ascii")

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            # Invalid magic bytes -> 400 INVALID_IMAGE_MAGIC_BYTES
            r_magic = await client.post(
                "/v1/tryon/animate-still",
                json={"imageBase64": spoofed_b64, "preset": "editorial_sway"},
            )
            assert r_magic.status_code == 400
            assert r_magic.json()["code"] == "INVALID_IMAGE_MAGIC_BYTES"

            # Invalid preset -> 400 VALIDATION_ERROR
            r_preset = await client.post(
                "/v1/tryon/animate-still",
                json={"imageBase64": valid_b64, "preset": "orbit_360_invalid"},
            )
            assert r_preset.status_code == 400
            assert r_preset.json()["code"] == "VALIDATION_ERROR"

            # Invalid outputFormat -> 400 VALIDATION_ERROR
            r_fmt = await client.post(
                "/v1/tryon/animate-still",
                json={"imageBase64": valid_b64, "preset": "gentle_breeze", "outputFormat": "mp4"},
            )
            assert r_fmt.status_code == 400
            assert r_fmt.json()["code"] == "VALIDATION_ERROR"

            # Missing imageBase64 -> 400 VALIDATION_ERROR
            r_missing = await client.post(
                "/v1/tryon/animate-still",
                json={"preset": "editorial_sway"},
            )
            assert r_missing.status_code == 400
            assert r_missing.json()["code"] == "VALIDATION_ERROR"

            # Oversized (> 10 MB) -> 400 FILE_TOO_LARGE
            oversized_b64 = base64.b64encode(b"\xff\xd8\xff\xe0" + (b"A" * (10 * 1024 * 1024 + 64))).decode("ascii")
            r_huge = await client.post(
                "/v1/tryon/animate-still",
                json={"imageBase64": oversized_b64, "preset": "editorial_sway"},
            )
            assert r_huge.status_code == 400
            assert r_huge.json()["code"] == "FILE_TOO_LARGE"

        assert len(fake_minio.objects) == 0

    async def test_animate_still_returns_503_when_worker_offline_and_propagates_400_500(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        app = _build_test_tryon_app(
            tmp_path=tmp_path,
            isolated_db=isolated_db,
            memory_cache_quota=memory_cache_quota,
            fake_minio=fake_minio,
        )
        valid_b64 = base64.b64encode(make_synthetic_portrait_bytes()).decode("ascii")

        mock_client = AsyncMock()
        mock_client.post = AsyncMock(side_effect=httpx.ConnectError("Connection refused"))
        mock_cm = AsyncMock()
        mock_cm.__aenter__.return_value = mock_client

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            with patch("app.api.tryon_v1.httpx.AsyncClient", return_value=mock_cm):
                r_offline = await client.post(
                    "/v1/tryon/animate-still",
                    json={"imageBase64": valid_b64, "preset": "editorial_sway"},
                )
            assert r_offline.status_code == 503
            assert r_offline.json()["code"] == "LOCAL_VTON_UNAVAILABLE"

            # Propagate worker 400 cleanly
            resp_400 = MagicMock()
            resp_400.status_code = 400
            resp_400.content = b"{}"
            resp_400.json.return_value = {
                "ok": False,
                "code": "INVALID_IMAGE_DIMENSIONS",
                "message": "Ảnh đầu vào quá nhỏ để dựng Ảnh Động 2.5D.",
            }
            mock_client.post = AsyncMock(return_value=resp_400)
            with patch("app.api.tryon_v1.httpx.AsyncClient", return_value=mock_cm):
                r_400 = await client.post(
                    "/v1/tryon/animate-still",
                    json={"imageBase64": valid_b64, "preset": "editorial_sway"},
                )
            assert r_400.status_code == 400
            assert r_400.json()["code"] == "INVALID_IMAGE_DIMENSIONS"

            # Propagate worker 500 cleanly
            resp_500 = MagicMock()
            resp_500.status_code = 500
            resp_500.content = b"{}"
            resp_500.json.return_value = {
                "ok": False,
                "code": "MOTION_REEL_ENCODE_ERROR",
                "message": "Không thể mã hóa Animated WebP.",
            }
            mock_client.post = AsyncMock(return_value=resp_500)
            with patch("app.api.tryon_v1.httpx.AsyncClient", return_value=mock_cm):
                r_500 = await client.post(
                    "/v1/tryon/animate-still",
                    json={"imageBase64": valid_b64, "preset": "editorial_sway"},
                )
            assert r_500.status_code == 500
            assert r_500.json()["code"] == "MOTION_REEL_ENCODE_ERROR"

        # Empty local_vton_endpoint -> 503 LOCAL_VTON_UNAVAILABLE
        app_unconfigured = _build_test_tryon_app(
            tmp_path=tmp_path,
            isolated_db=isolated_db,
            memory_cache_quota=memory_cache_quota,
            fake_minio=fake_minio,
            local_vton_endpoint="",
        )
        transport_unconf = httpx.ASGITransport(app=app_unconfigured)
        async with httpx.AsyncClient(transport=transport_unconf, base_url="http://testserver") as client:
            r_unconf = await client.post(
                "/v1/tryon/animate-still",
                json={"imageBase64": valid_b64, "preset": "editorial_sway"},
            )
            assert r_unconf.status_code == 503
            assert r_unconf.json()["code"] == "LOCAL_VTON_UNAVAILABLE"

    async def test_capabilities_reports_offline_motion_reel_ready(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        app = _build_test_tryon_app(
            tmp_path=tmp_path,
            isolated_db=isolated_db,
            memory_cache_quota=memory_cache_quota,
            fake_minio=fake_minio,
        )

        # Case 1: Worker reports explicit motionReelReady=True (even if weightsReady=False)
        health_motion = MagicMock()
        health_motion.status_code = 200
        health_motion.content = b"{}"
        health_motion.json.return_value = {
            "ok": True,
            "weightsReady": False,
            "motionReelReady": True,
            "loraLoaded": False,
            "vramFreeMb": 3200,
            "gpuName": "NVIDIA GeForce RTX 3050 Ti Laptop GPU",
        }
        mock_client = AsyncMock()
        mock_client.get = AsyncMock(return_value=health_motion)
        mock_cm = AsyncMock()
        mock_cm.__aenter__.return_value = mock_client

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            clear_local_worker_health_cache()
            with patch("app.api.tryon_v1.httpx.AsyncClient", return_value=mock_cm):
                r1 = await client.get("/v1/tryon/capabilities")
            assert r1.status_code == 200
            b1 = r1.json()
            assert b1["offlineMotionReelReady"] is True
            assert b1["data"]["offlineMotionReelReady"] is True

            # Case 2: Legacy worker /health with only weightsReady=True -> backward-compatible True
            health_legacy = MagicMock()
            health_legacy.status_code = 200
            health_legacy.content = b"{}"
            health_legacy.json.return_value = {
                "ok": True,
                "weightsReady": True,
                "loraLoaded": True,
                "vramFreeMb": 3100,
                "gpuName": "NVIDIA GeForce RTX 3050 Ti Laptop GPU",
            }
            mock_client.get = AsyncMock(return_value=health_legacy)
            clear_local_worker_health_cache()
            with patch("app.api.tryon_v1.httpx.AsyncClient", return_value=mock_cm):
                r2 = await client.get("/v1/tryon/capabilities")
            assert r2.status_code == 200
            assert r2.json()["offlineMotionReelReady"] is True

            # Case 3: Worker unreachable -> offlineMotionReelReady=False
            mock_client.get = AsyncMock(side_effect=httpx.ConnectError("offline"))
            clear_local_worker_health_cache()
            with patch("app.api.tryon_v1.httpx.AsyncClient", return_value=mock_cm):
                r3 = await client.get("/v1/tryon/capabilities")
            assert r3.status_code == 200
            assert r3.json()["offlineMotionReelReady"] is False
