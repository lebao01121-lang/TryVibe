from __future__ import annotations

import base64
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import httpx

from app.api.tryon_v1 import (
    clear_local_worker_health_cache,
    clear_remote_video_worker_health_cache,
)
from app.config import Settings
from app.main import create_app
from app.workers.consumer import TryOnWorkerConsumer
from tests.conftest import (
    FakeMinioStorageClient,
    StubSuccessVtonProvider,
    make_synthetic_portrait_bytes,
)


def _build_stage2b_app(
    *,
    tmp_path: Path,
    isolated_db: Any,
    memory_cache_quota: Any,
    fake_minio: FakeMinioStorageClient,
    local_vton_endpoint: str = "http://127.0.0.1:4019",
    local_worker_secret: str = "local-2a-secret",
    remote_stream_vton_url: str = "http://127.0.0.1:4029",
    remote_stream_vton_secret: str = "cloud-i2v-secret-2026",
    live_video_provider: str = "remote_gpu",
) -> Any:
    clear_local_worker_health_cache()
    clear_remote_video_worker_health_cache()
    settings = Settings(
        _env_file=None,
        tryon_enable_background_purge=False,
        tryon_engine_strategy="self_hosted",
        tryon_allow_zerogpu_fallback=False,
        local_vton_endpoint=local_vton_endpoint,
        local_vton_worker_secret=local_worker_secret,
        remote_stream_vton_url=remote_stream_vton_url,
        remote_stream_vton_secret=remote_stream_vton_secret,
        tryon_live_video_provider=live_video_provider,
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


class TestStage2BCloudI2VRoute:
    async def test_cloud_i2v_mode_forwards_secret_90s_timeout_ram_only(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        app = _build_stage2b_app(
            tmp_path=tmp_path,
            isolated_db=isolated_db,
            memory_cache_quota=memory_cache_quota,
            fake_minio=fake_minio,
        )
        portrait_b64 = base64.b64encode(make_synthetic_portrait_bytes()).decode("ascii")
        portrait_data_url = f"data:image/jpeg;base64,{portrait_b64}"

        captured_calls: list[dict[str, Any]] = []
        captured_timeouts: list[Any] = []

        async def _mock_post(
            url: str,
            *,
            json: dict[str, Any],
            headers: dict[str, str],
            follow_redirects: bool = True,
        ) -> Any:
            captured_calls.append(
                {
                    "url": url,
                    "json": json,
                    "headers": headers,
                    "follow_redirects": follow_redirects,
                }
            )
            resp = MagicMock()
            resp.status_code = 200
            resp.content = b"{}"
            resp.json.return_value = {
                "ok": True,
                "motionDataUrl": "data:video/mp4;base64,AAAAIGZ0eXBpc29tAAACAGlzb21pc28y",
                "contentType": "video/mp4",
                "format": "mp4",
                "width": 576,
                "height": 768,
                "frameCount": 36,
                "fps": 12,
                "durationSeconds": 3.0,
                "engine": "CLOUD_NEURAL_I2V_SVD_XT",
                "latencyMs": 14800,
                "vramPeakMb": 11400,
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
                        "mode": "cloud_i2v",
                        "motionPrompt": "slow haute couture catwalk turn",
                        "durationSeconds": 3.0,
                        "fps": 12,
                        "outputFormat": "mp4",
                    },
                )

        assert res.status_code == 200
        body = res.json()
        assert body["success"] is True
        assert body["ok"] is True
        assert body["motionDataUrl"].startswith("data:video/mp4;base64,")
        assert body["contentType"] == "video/mp4"
        assert body["format"] == "mp4"
        assert body["engine"] == "CLOUD_NEURAL_I2V_SVD_XT"
        assert body["mode"] == "cloud_i2v"
        assert body["vramPeakMb"] == 11400
        assert body["zeroPiiRamOnly"] is True
        assert len(fake_minio.objects) == 0

        assert len(captured_calls) == 1
        assert captured_calls[0]["url"] == "http://127.0.0.1:4029/v1/video-vton/animate-still"
        assert captured_calls[0]["headers"]["X-TryOn-Worker-Secret"] == "cloud-i2v-secret-2026"
        assert captured_calls[0]["follow_redirects"] is False
        assert captured_calls[0]["json"]["motionPrompt"] == "slow haute couture catwalk turn"
        assert captured_calls[0]["json"]["outputFormat"] == "mp4"
        assert captured_timeouts[0].read == 90.0

    async def test_cloud_i2v_blocks_ssrf_and_propagates_honest_503_with_secret_scrubbing(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        valid_b64 = base64.b64encode(make_synthetic_portrait_bytes()).decode("ascii")

        # 1) SSRF metadata IP -> 400 SSRF_URL_BLOCKED
        app_ssrf = _build_stage2b_app(
            tmp_path=tmp_path,
            isolated_db=isolated_db,
            memory_cache_quota=memory_cache_quota,
            fake_minio=fake_minio,
            remote_stream_vton_url="http://169.254.169.254",
        )
        transport_ssrf = httpx.ASGITransport(app=app_ssrf)
        async with httpx.AsyncClient(transport=transport_ssrf, base_url="http://testserver") as client:
            r_ssrf = await client.post(
                "/v1/tryon/animate-still",
                json={"imageBase64": valid_b64, "mode": "cloud_i2v"},
            )
            assert r_ssrf.status_code == 400
            assert r_ssrf.json()["code"] == "SSRF_URL_BLOCKED"

        # 2) Worker returns 503 VIDEO_WEIGHTS_NOT_INSTALLED (secret scrubbed!)
        app = _build_stage2b_app(
            tmp_path=tmp_path,
            isolated_db=isolated_db,
            memory_cache_quota=memory_cache_quota,
            fake_minio=fake_minio,
        )
        resp_503 = MagicMock()
        resp_503.status_code = 503
        resp_503.content = b"{}"
        resp_503.json.return_value = {
            "ok": False,
            "code": "VIDEO_WEIGHTS_NOT_INSTALLED",
            "message": "Missing SVD-XT weights (leaked cloud-i2v-secret-2026)",
        }
        mock_client = AsyncMock()
        mock_client.post = AsyncMock(return_value=resp_503)
        mock_cm = AsyncMock()
        mock_cm.__aenter__.return_value = mock_client

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            with patch("app.api.tryon_v1.httpx.AsyncClient", return_value=mock_cm):
                r_503 = await client.post(
                    "/v1/tryon/animate-still",
                    json={"imageBase64": valid_b64, "mode": "cloud_i2v"},
                )
            assert r_503.status_code == 503
            body = r_503.json()
            assert body["code"] == "VIDEO_WEIGHTS_NOT_INSTALLED"
            assert "cloud-i2v-secret-2026" not in body["message"]
            assert "[REDACTED]" in body["message"]

    async def test_auto_mode_uses_cloud_when_ready_and_falls_back_to_offline_2a_on_503(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        app = _build_stage2b_app(
            tmp_path=tmp_path,
            isolated_db=isolated_db,
            memory_cache_quota=memory_cache_quota,
            fake_minio=fake_minio,
        )
        valid_b64 = base64.b64encode(make_synthetic_portrait_bytes()).decode("ascii")

        # Case A: Remote /health says cloudI2vReady=True, but Cloud I2V POST returns 503 -> smooth fallback to local :4019!
        called_urls: list[str] = []

        async def _mock_get(url: str, **kwargs: Any) -> Any:
            called_urls.append(f"GET {url}")
            resp = MagicMock()
            resp.status_code = 200
            resp.content = b"{}"
            resp.json.return_value = {"ok": True, "cloudI2vReady": True, "tryvibeLoraLoaded": True}
            return resp

        async def _mock_post(url: str, **kwargs: Any) -> Any:
            called_urls.append(f"POST {url}")
            resp = MagicMock()
            resp.content = b"{}"
            if ":4029" in url:
                resp.status_code = 503
                resp.json.return_value = {
                    "ok": False,
                    "code": "VIDEO_WEIGHTS_NOT_INSTALLED",
                    "message": "SVD-XT weights absent",
                }
            else:
                resp.status_code = 200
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
                    "preset": "editorial_sway",
                    "depthBackend": "segformer_silhouette_2_5d",
                    "latencyMs": 910,
                    "zeroPiiRamOnly": True,
                }
            return resp

        mock_client = AsyncMock()
        mock_client.get = AsyncMock(side_effect=_mock_get)
        mock_client.post = AsyncMock(side_effect=_mock_post)
        mock_cm = AsyncMock()
        mock_cm.__aenter__.return_value = mock_client

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            with patch("app.api.tryon_v1.httpx.AsyncClient", return_value=mock_cm):
                res = await client.post(
                    "/v1/tryon/animate-still",
                    json={"imageBase64": valid_b64, "mode": "auto", "outputFormat": "mp4"},
                )

        assert res.status_code == 200
        body = res.json()
        assert body["engine"] == "OFFLINE_2_5D_LOOKBOOK_REEL"
        assert body["mode"] == "offline_2_5d"
        assert body["fallbackFrom"] == "cloud_i2v"
        assert body["format"] == "webp"
        assert "POST http://127.0.0.1:4029/v1/video-vton/animate-still" in called_urls
        assert "POST http://127.0.0.1:4019/v1/tryon/animate-still" in called_urls

    async def test_capabilities_exposes_cloud_i2v_ready_from_remote_worker_health(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        app = _build_stage2b_app(
            tmp_path=tmp_path,
            isolated_db=isolated_db,
            memory_cache_quota=memory_cache_quota,
            fake_minio=fake_minio,
        )

        async def _mock_get(url: str, **kwargs: Any) -> Any:
            resp = MagicMock()
            resp.status_code = 200
            resp.content = b"{}"
            if ":4029" in url:
                resp.json.return_value = {
                    "ok": True,
                    "cloudI2vReady": True,
                    "tryvibeLoraLoaded": True,
                }
            else:
                resp.json.return_value = {
                    "ok": True,
                    "weightsReady": True,
                    "motionReelReady": True,
                }
            return resp

        mock_client = AsyncMock()
        mock_client.get = AsyncMock(side_effect=_mock_get)
        mock_cm = AsyncMock()
        mock_cm.__aenter__.return_value = mock_client

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            with patch("app.api.tryon_v1.httpx.AsyncClient", return_value=mock_cm):
                r_ready = await client.get("/v1/tryon/capabilities")
            assert r_ready.status_code == 200
            b_ready = r_ready.json()
            assert b_ready["cloudI2vReady"] is True
            assert b_ready["data"]["cloudI2vReady"] is True
            assert b_ready["offlineMotionReelReady"] is True

            # Unreachable remote worker -> cloudI2vReady=False honestly
            clear_local_worker_health_cache()
            mock_client.get = AsyncMock(side_effect=httpx.ConnectError("offline"))
            with patch("app.api.tryon_v1.httpx.AsyncClient", return_value=mock_cm):
                r_off = await client.get("/v1/tryon/capabilities")
            assert r_off.status_code == 200
            assert r_off.json()["cloudI2vReady"] is False
