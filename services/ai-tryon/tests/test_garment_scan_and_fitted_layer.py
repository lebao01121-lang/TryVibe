from __future__ import annotations

import base64
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import httpx

from app.config import Settings
from app.main import create_app
from app.workers.consumer import TryOnWorkerConsumer
from tests.conftest import (
    FakeMinioStorageClient,
    StubSuccessVtonProvider,
    make_synthetic_garment_rgba_bytes,
    make_synthetic_portrait_bytes,
)


def _build_test_tryon_app(
    *,
    tmp_path: Path,
    isolated_db: Any,
    memory_cache_quota: Any,
    fake_minio: FakeMinioStorageClient,
) -> Any:
    settings = Settings(
        _env_file=None,
        tryon_enable_background_purge=False,
        tryon_engine_strategy="self_hosted",
        tryon_allow_zerogpu_fallback=False,
        local_vton_endpoint="http://127.0.0.1:4019",
        local_vton_worker_secret="secret-worker-token-test",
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


class TestAiTryOnGarmentScanAndFittedLayerProxy:
    async def test_garment_scan_proxy_forwards_secret_maps_camelcase_and_propagates_422(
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
        garment_b64 = base64.b64encode(make_synthetic_garment_rgba_bytes()).decode("ascii")
        data_url = f"data:image/png;base64,{garment_b64}"

        captured_calls: list[dict[str, Any]] = []

        async def _mock_post(url: str, *, json: dict[str, Any], headers: dict[str, str]) -> Any:
            captured_calls.append({"url": url, "json": json, "headers": headers})
            resp = MagicMock()
            resp.status_code = 200
            resp.content = b"{}"
            resp.json.return_value = {
                "ok": True,
                "garment_rgba_data_url": "data:image/png;base64,iVBORw0KGgo=",
                "garment_studio_data_url": "data:image/webp;base64,UklGRg==",
                "detected_slot": "upper",
                "sleeve_style": "short_sleeve",
                "sharpness_score": 84.5,
                "coverage_ratio": 0.312,
                "garment_bounds": {"x0": 0.08, "y0": 0.06, "x1": 0.92, "y1": 0.94},
            }
            return resp

        mock_client = AsyncMock()
        mock_client.post = AsyncMock(side_effect=_mock_post)
        mock_cm = AsyncMock()
        mock_cm.__aenter__.return_value = mock_client

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            with patch("app.api.tryon_v1.httpx.AsyncClient", return_value=mock_cm):
                res = await client.post(
                    "/v1/tryon/garment/scan",
                    json={"imageBase64": data_url, "hintSlot": "upper"},
                )

            assert res.status_code == 200
            body = res.json()
            assert body["success"] is True
            assert body["garmentRgbaDataUrl"] == "data:image/png;base64,iVBORw0KGgo="
            assert body["garmentStudioDataUrl"] == "data:image/webp;base64,UklGRg=="
            assert body["detectedSlot"] == "upper"
            assert body["sleeveStyle"] == "short_sleeve"
            assert body["sharpnessScore"] == 84.5
            assert body["coverageRatio"] == 0.312
            assert body["garmentBounds"] == {"x0": 0.08, "y0": 0.06, "x1": 0.92, "y1": 0.94}
            assert body["data"]["garmentRgbaDataUrl"] == "data:image/png;base64,iVBORw0KGgo="

            # Zero-PII check: 0 objects written to MinIO
            assert len(fake_minio.objects) == 0

            # Verify worker URL, secret header, and snake_case payload forwarding
            assert len(captured_calls) == 1
            assert captured_calls[0]["url"] == "http://127.0.0.1:4019/worker/scan-garment"
            assert (
                captured_calls[0]["headers"]["X-TryOn-Worker-Secret"]
                == "secret-worker-token-test"
            )
            assert captured_calls[0]["json"]["hint_slot"] == "upper"

            # Verify 422 NO_GARMENT_DETECTED propagation on empty wall
            resp_422 = MagicMock()
            resp_422.status_code = 422
            resp_422.content = b"{}"
            resp_422.json.return_value = {
                "ok": False,
                "code": "NO_GARMENT_DETECTED",
                "message": "Chưa nhận diện rõ trang phục trong khung ngắm — hãy giơ phẳng áo/quần gần camera hơn.",
            }
            mock_client.post = AsyncMock(return_value=resp_422)
            with patch("app.api.tryon_v1.httpx.AsyncClient", return_value=mock_cm):
                r422 = await client.post(
                    "/v1/tryon/garment/scan",
                    json={"imageBase64": data_url},
                )
            assert r422.status_code == 422
            b422 = r422.json()
            assert b422["code"] == "NO_GARMENT_DETECTED"
            assert "Chưa nhận diện rõ trang phục" in b422["message"]

            # Spoofed magic bytes rejected in RAM before reaching worker
            r_spoof = await client.post(
                "/v1/tryon/garment/scan",
                json={"imageBase64": base64.b64encode(b"<html>fake</html>").decode("ascii")},
            )
            assert r_spoof.status_code == 400
            assert r_spoof.json()["code"] == "INVALID_IMAGE_MAGIC_BYTES"

    async def test_extract_fitted_layer_proxy_maps_camelcase_and_validates_slot(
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

        resp_ok = MagicMock()
        resp_ok.status_code = 200
        resp_ok.content = b"{}"
        resp_ok.json.return_value = {
            "ok": True,
            "fitted_rgba_data_url": "data:image/png;base64,iVBORw0KGgo=",
            "detected_slot": "onePiece",
            "sleeve_style": "sleeveless",
            "coverage_ratio": 0.285,
            "garment_bounds": {"x0": 0.18, "y0": 0.24, "x1": 0.72, "y1": 0.91},
        }
        mock_client = AsyncMock()
        mock_client.post = AsyncMock(return_value=resp_ok)
        mock_cm = AsyncMock()
        mock_cm.__aenter__.return_value = mock_client

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            # Missing slot -> 400 VALIDATION_ERROR
            r_missing_slot = await client.post(
                "/v1/tryon/garment/extract-fitted-layer",
                json={"imageBase64": portrait_b64},
            )
            assert r_missing_slot.status_code == 400
            assert r_missing_slot.json()["code"] == "VALIDATION_ERROR"

            # Valid request -> 200 with 1:1 un-shifted bounds & camelCase fields
            with patch("app.api.tryon_v1.httpx.AsyncClient", return_value=mock_cm):
                r_ok = await client.post(
                    "/v1/tryon/garment/extract-fitted-layer",
                    json={"imageBase64": portrait_b64, "slot": "onePiece"},
                )
            assert r_ok.status_code == 200
            data = r_ok.json()["data"]
            assert data["fittedRgbaDataUrl"] == "data:image/png;base64,iVBORw0KGgo="
            assert data["detectedSlot"] == "onePiece"
            assert data["sleeveStyle"] == "sleeveless"
            assert data["coverageRatio"] == 0.285
            assert data["garmentBounds"] == {"x0": 0.18, "y0": 0.24, "x1": 0.72, "y1": 0.91}
            assert len(fake_minio.objects) == 0
