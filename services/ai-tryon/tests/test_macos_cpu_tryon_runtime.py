from __future__ import annotations

import asyncio
import base64
import io
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, patch

import httpx
import numpy as np
from PIL import Image

from app.api.tryon_v1 import clear_local_worker_health_cache
from app.config import REPO_ROOT, Settings
from app.main import create_app
from app.workers.consumer import TryOnWorkerConsumer
from tests.conftest import (
    FakeMinioStorageClient,
    make_synthetic_garment_rgba_bytes,
    make_synthetic_portrait_bytes,
)


def _build_macos_cpu_app(
    *,
    tmp_path: Path,
    isolated_db: Any,
    memory_cache_quota: Any,
    fake_minio: FakeMinioStorageClient,
) -> Any:
    clear_local_worker_health_cache()
    settings = Settings(
        _env_file=None,
        tryon_enable_background_purge=False,
        tryon_engine_strategy="self_hosted",
        tryon_macos_cpu_engine="enabled",
        tryon_allow_zerogpu_fallback=False,
        local_vton_endpoint="http://127.0.0.1:4019",
        local_vton_worker_secret="secret-macos-test",
        tryon_tmp_dir=str(tmp_path / "tmp"),
        gradio_temp_dir=str(tmp_path / "gradio-tmp"),
    )
    app = create_app(settings=settings)
    app.state.db = isolated_db
    app.state.minio = fake_minio
    app.state.cache_quota = memory_cache_quota
    # Wire TryOnWorkerConsumer to use the real app.state.provider (CompositeVtonRouter with in_process_cpu_engine=True)
    app.state.worker_consumer = TryOnWorkerConsumer(
        rabbitmq_url="amqp://guest:guest@127.0.0.1:1",
        provider=app.state.provider,
        cache_quota=memory_cache_quota,
        db=isolated_db,
        minio=fake_minio,  # type: ignore[arg-type]
    )
    app.state.worker_consumer._emit_realtime_event = AsyncMock()  # type: ignore[method-assign]
    return app


def _decode_data_url_image(data_url: str) -> Image.Image:
    assert data_url.startswith("data:image/"), f"Expected data:image/... URL, got {data_url[:40]}"
    _, _, b64 = data_url.partition(",")
    raw = base64.b64decode(b64)
    return Image.open(io.BytesIO(raw))


class TestMacosNonCudaTryOnRuntime:
    async def test_capabilities_and_ready_report_online_on_macos_without_cuda_worker(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        app = _build_macos_cpu_app(
            tmp_path=tmp_path,
            isolated_db=isolated_db,
            memory_cache_quota=memory_cache_quota,
            fake_minio=fake_minio,
        )
        offline_client = AsyncMock()
        offline_client.get = AsyncMock(side_effect=httpx.ConnectError("Connection refused"))
        offline_cm = AsyncMock()
        offline_cm.__aenter__.return_value = offline_client

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            with patch("app.api.tryon_v1.httpx.AsyncClient", return_value=offline_cm):
                r_caps = await client.get("/v1/tryon/capabilities")

            assert r_caps.status_code == 200
            caps = r_caps.json()
            assert caps["activeTier"] == "TIER2_CLOUD_HD_IMAGE"
            assert caps["hdImageVtonAvailable"] is True
            assert caps["localWorkerOnline"] is True
            assert caps["weightsReady"] is True
            assert caps["offlineMotionReelReady"] is True
            assert caps["inProcessCpuEngine"] is True
            assert caps["selfHostedOnly"] is True
            assert caps["activeProviders"] == ["SELF_HOSTED_ONNX_CPU"]
            assert caps["requiresPrivacyConsent"] is True
            assert caps["retentionSeconds"] == 900

            with patch("app.providers.local_gpu_provider.httpx.AsyncClient", return_value=offline_cm):
                r_ready = await client.get("/ready")
            assert r_ready.status_code == 200
            ready = r_ready.json()
            assert ready["ready"] is True
            assert ready["checks"]["vtonProvider"] == "ok"

    async def test_hd_single_and_outfit_synthesis_with_storage_proxy_garment_url_and_zero_trust_guards(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        app = _build_macos_cpu_app(
            tmp_path=tmp_path,
            isolated_db=isolated_db,
            memory_cache_quota=memory_cache_quota,
            fake_minio=fake_minio,
        )
        # Seed garment under `atelier-garments` (using real seeded Bao Loc silk shirt if present on disk)
        seed_shirt = (
            REPO_ROOT
            / ".local-minio"
            / "atelier-garments"
            / "seed"
            / "ao-so-mi-lua-to-tam-bao-loc-flat-3x4.webp"
        )
        garment_bytes = (
            seed_shirt.read_bytes()
            if seed_shirt.is_file()
            else make_synthetic_garment_rgba_bytes()
        )
        fake_minio.seed_object(
            "seed/ao-so-mi-lua-to-tam-bao-loc-flat-3x4.webp",
            garment_bytes,
            bucket="atelier-garments",
            content_type="image/webp",
        )
        fake_minio.seed_object(
            "seed/quan-tay-ong-suong.png",
            make_synthetic_garment_rgba_bytes(),
            bucket="atelier-garments",
            content_type="image/png",
        )

        portrait_bytes = make_synthetic_portrait_bytes()
        portrait_data_url = (
            "data:image/png;base64," + base64.b64encode(portrait_bytes).decode("ascii")
        )

        # Simulate `:4019` offline via LocalGpuVtonProvider ConnectError
        offline_client = AsyncMock()
        offline_client.post = AsyncMock(side_effect=httpx.ConnectError("Connection refused"))
        offline_client.get = AsyncMock(side_effect=httpx.ConnectError("Connection refused"))
        offline_cm = AsyncMock()
        offline_cm.__aenter__.return_value = offline_client

        await app.state.worker_consumer.start()
        try:
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(
                transport=transport,
                base_url="http://testserver",
                headers={"x-internal-secret": app.state.settings.internal_service_secret},
            ) as client:
                # 1. Privacy consent=False MUST still be blocked with 400 PRIVACY_CONSENT_REQUIRED
                r_no_consent = await client.post(
                    "/v1/tryon/synthesize",
                    headers={"x-user-id": "user-macos-1"},
                    json={
                        "personImageDataUrl": portrait_data_url,
                        "privacyConsent": False,
                        "garments": [
                            {
                                "productId": "ao-so-mi-bao-loc",
                                "slot": "upper",
                                "garmentImageUrl": "/storage/atelier-garments/seed/ao-so-mi-lua-to-tam-bao-loc-flat-3x4.webp",
                            }
                        ],
                    },
                )
                assert r_no_consent.status_code == 400
                assert r_no_consent.json()["error"]["code"] == "PRIVACY_CONSENT_REQUIRED"

                # 2. Private bucket `/storage/atelier-private-tryon/...` MUST be blocked with 403
                r_priv_storage = await client.post(
                    "/v1/tryon/synthesize",
                    headers={"x-user-id": "user-macos-1"},
                    json={
                        "personImageDataUrl": portrait_data_url,
                        "privacyConsent": True,
                        "garments": [
                            {
                                "productId": "evil",
                                "slot": "upper",
                                "garmentImageUrl": "/storage/atelier-private-tryon/uploads/victim.webp",
                            }
                        ],
                    },
                )
                assert r_priv_storage.status_code == 403
                assert r_priv_storage.json()["error"]["code"] == "FORBIDDEN_MINIO_BUCKET"

                # 3. Path traversal `/storage/atelier-garments/../../.env` MUST be blocked with 400
                r_trav = await client.post(
                    "/v1/tryon/synthesize",
                    headers={"x-user-id": "user-macos-1"},
                    json={
                        "personImageDataUrl": portrait_data_url,
                        "privacyConsent": True,
                        "garments": [
                            {
                                "productId": "evil",
                                "slot": "upper",
                                "garmentImageUrl": "/storage/atelier-garments/../../.env",
                            }
                        ],
                    },
                )
                assert r_trav.status_code == 400
                assert r_trav.json()["error"]["code"] == "SSRF_URL_BLOCKED"

                # 4. Real HD Try-On synthesis using Storefront's `/storage/atelier-garments/...` URL!
                with patch(
                    "app.providers.local_gpu_provider.httpx.AsyncClient",
                    return_value=offline_cm,
                ):
                    r_synth = await client.post(
                        "/v1/tryon/synthesize",
                        headers={"x-user-id": "user-macos-1"},
                        json={
                            "personImageDataUrl": portrait_data_url,
                            "privacyConsent": True,
                            "mode": "SINGLE",
                            "lightingPreset": "atelier",
                            "garments": [
                                {
                                    "productId": "ao-so-mi-bao-loc",
                                    "variantId": "var-nga-sua",
                                    "slot": "upper",
                                    "name": "Áo Sơ Mi Lụa Tơ Tằm Bảo Lộc",
                                    "colorName": "Ngà Sữa",
                                    "colorHex": "#F3EDE2",
                                    "garmentImageUrl": "/storage/atelier-garments/seed/ao-so-mi-lua-to-tam-bao-loc-flat-3x4.webp",
                                }
                            ],
                        },
                    )
                    assert r_synth.status_code == 202
                    job_id = r_synth.json()["jobId"]

                    # Poll until worker finishes real synthesis on CPU/ONNX
                    final_job: dict[str, Any] | None = None
                    for _ in range(80):
                        r_poll = await client.get(
                            f"/v1/tryon/jobs/{job_id}",
                            headers={"x-user-id": "user-macos-1"},
                        )
                        assert r_poll.status_code == 200
                        body = r_poll.json()
                        if body["status"] in ("COMPLETED", "FAILED"):
                            final_job = body
                            break
                        await asyncio.sleep(0.1)

                assert final_job is not None
                assert final_job["status"] == "COMPLETED", f"Job failed: {final_job}"
                assert final_job["resultUrl"]
                assert final_job["expiresInSeconds"] > 0

                # Inspect real generated image bytes stored in private MinIO bucket
                result_keys = [
                    k
                    for k in fake_minio.objects.keys()
                    if k[0] == "atelier-private-tryon" and k[1].startswith("results/")
                ]
                assert len(result_keys) == 1
                result_entry = fake_minio.objects[result_keys[0]]
                result_bytes = result_entry["data"]
                result_ct = result_entry["content_type"]
                assert result_ct == "image/webp"
                assert result_bytes[:4] == b"RIFF" and result_bytes[8:12] == b"WEBP"
                with Image.open(io.BytesIO(result_bytes)) as out_im:
                    assert out_im.size == (768, 1024)
                    assert len(out_im.getexif()) == 0
                    arr = np.asarray(out_im.convert("RGB"), dtype=np.float32)
                    assert float(arr.std()) > 10.0  # Real rendered pixels, not blank

                # 5. Identical repeat request hits SHA-256 cache immediately (HTTP 200)
                r_hit = await client.post(
                    "/v1/tryon/synthesize",
                    headers={"x-user-id": "user-macos-1"},
                    json={
                        "personImageDataUrl": portrait_data_url,
                        "privacyConsent": True,
                        "mode": "SINGLE",
                        "lightingPreset": "atelier",
                        "garments": [
                            {
                                "productId": "ao-so-mi-bao-loc",
                                "variantId": "var-nga-sua",
                                "slot": "upper",
                                "name": "Áo Sơ Mi Lụa Tơ Tằm Bảo Lộc",
                                "colorName": "Ngà Sữa",
                                "colorHex": "#F3EDE2",
                                "garmentImageUrl": "/storage/atelier-garments/seed/ao-so-mi-lua-to-tam-bao-loc-flat-3x4.webp",
                            }
                        ],
                    },
                )
                assert r_hit.status_code == 200
                assert r_hit.json()["cacheHit"] is True

                # 6. Multi-garment OUTFIT synthesis (upper + lower) completes cleanly
                with patch(
                    "app.providers.local_gpu_provider.httpx.AsyncClient",
                    return_value=offline_cm,
                ):
                    r_outfit = await client.post(
                        "/v1/tryon/synthesize",
                        headers={"x-user-id": "user-macos-1"},
                        json={
                            "personImageDataUrl": portrait_data_url,
                            "privacyConsent": True,
                            "mode": "OUTFIT",
                            "garments": [
                                {
                                    "productId": "ao-so-mi-bao-loc",
                                    "variantId": "var-nga-sua",
                                    "slot": "upper",
                                    "name": "Áo Sơ Mi Lụa",
                                    "garmentImageUrl": "/storage/atelier-garments/seed/ao-so-mi-lua-to-tam-bao-loc-flat-3x4.webp",
                                },
                                {
                                    "productId": "quan-tay-ong-suong",
                                    "variantId": "var-espresso",
                                    "slot": "lower",
                                    "name": "Quần Tây Ống Suông",
                                    "garmentImageUrl": "/storage/atelier-garments/seed/quan-tay-ong-suong.png",
                                },
                            ],
                        },
                    )
                    assert r_outfit.status_code == 202
                    outfit_job_id = r_outfit.json()["jobId"]
                    outfit_done: dict[str, Any] | None = None
                    for _ in range(100):
                        r_poll = await client.get(
                            f"/v1/tryon/jobs/{outfit_job_id}",
                            headers={"x-user-id": "user-macos-1"},
                        )
                        body = r_poll.json()
                        if body["status"] in ("COMPLETED", "FAILED"):
                            outfit_done = body
                            break
                        await asyncio.sleep(0.1)
                assert outfit_done is not None
                assert outfit_done["status"] == "COMPLETED", f"Outfit failed: {outfit_done}"
                assert outfit_done["stepTotal"] == 2
        finally:
            await app.state.worker_consumer.stop()

    async def test_garment_scan_fitted_layer_animate_still_and_live_frame_work_on_macos_without_4019(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        app = _build_macos_cpu_app(
            tmp_path=tmp_path,
            isolated_db=isolated_db,
            memory_cache_quota=memory_cache_quota,
            fake_minio=fake_minio,
        )
        garment_bytes = make_synthetic_garment_rgba_bytes()
        garment_data_url = (
            "data:image/png;base64," + base64.b64encode(garment_bytes).decode("ascii")
        )
        portrait_bytes = make_synthetic_portrait_bytes()
        portrait_data_url = (
            "data:image/png;base64," + base64.b64encode(portrait_bytes).decode("ascii")
        )
        fake_minio.seed_object(
            "seed/live-shirt.png",
            garment_bytes,
            bucket="atelier-garments",
            content_type="image/png",
        )

        offline_client = AsyncMock()
        offline_client.post = AsyncMock(side_effect=httpx.ConnectError("Connection refused"))
        offline_cm = AsyncMock()
        offline_cm.__aenter__.return_value = offline_client

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            # 1. Camera Garment Scan falls back cleanly in RAM on macOS when :4019 offline
            with patch("app.api.tryon_v1.httpx.AsyncClient", return_value=offline_cm):
                r_scan = await client.post(
                    "/v1/tryon/garment/scan",
                    json={"imageBase64": garment_data_url, "hintSlot": "upper"},
                )
            assert r_scan.status_code == 200
            scan_data = r_scan.json()["data"]
            assert scan_data["detectedSlot"] == "upper"
            with _decode_data_url_image(scan_data["garmentRgbaDataUrl"]) as rgba_im:
                assert rgba_im.mode == "RGBA"
                assert rgba_im.size == (768, 1024)
            with _decode_data_url_image(scan_data["garmentStudioDataUrl"]) as studio_im:
                assert studio_im.size == (768, 1024)

            # 1b. Blank wall image -> 422 NO_GARMENT_DETECTED
            blank_buf = io.BytesIO()
            Image.new("RGB", (320, 420), (240, 240, 240)).save(blank_buf, format="PNG")
            blank_url = "data:image/png;base64," + base64.b64encode(blank_buf.getvalue()).decode("ascii")
            with patch("app.api.tryon_v1.httpx.AsyncClient", return_value=offline_cm):
                r_blank = await client.post(
                    "/v1/tryon/garment/scan",
                    json={"imageBase64": blank_url},
                )
            assert r_blank.status_code == 422
            assert r_blank.json()["code"] == "NO_GARMENT_DETECTED"

            # 2. Extract Fitted Layer falls back cleanly in RAM preserving 768x1024 coordinates
            with patch("app.api.tryon_v1.httpx.AsyncClient", return_value=offline_cm):
                r_fit = await client.post(
                    "/v1/tryon/garment/extract-fitted-layer",
                    json={"imageBase64": portrait_data_url, "slot": "upper"},
                )
            assert r_fit.status_code == 200
            with _decode_data_url_image(r_fit.json()["data"]["fittedRgbaDataUrl"]) as fit_im:
                assert fit_im.mode == "RGBA"
                assert fit_im.size == (768, 1024)

            # 3. Animate Still 2.5D Motion Reel produces real animated WebP in RAM when :4019 offline
            with patch("app.api.tryon_v1.httpx.AsyncClient", return_value=offline_cm):
                r_anim = await client.post(
                    "/v1/tryon/animate-still",
                    json={
                        "imageBase64": portrait_data_url,
                        "clothType": "upper",
                        "preset": "editorial_sway",
                        "durationSeconds": 2.0,
                        "fps": 12,
                        "outputFormat": "webp",
                    },
                )
            assert r_anim.status_code == 200
            anim_data = r_anim.json()["data"]
            assert anim_data["zeroPiiRamOnly"] is True
            assert anim_data["frameCount"] >= 16
            with _decode_data_url_image(anim_data["motionDataUrl"]) as anim_im:
                assert getattr(anim_im, "n_frames", 1) >= 16

            # 4. Live Mirror Frame enforces privacyConsent=True and returns real synthesized WebP in RAM
            r_live_no_consent = await client.post(
                "/v1/tryon/live-frame",
                json={
                    "personImageDataUrl": portrait_data_url,
                    "privacyConsent": False,
                    "garments": [
                        {
                            "productId": "live-shirt",
                            "slot": "upper",
                            "garmentImageUrl": "/storage/atelier-garments/seed/live-shirt.png",
                        }
                    ],
                },
            )
            assert r_live_no_consent.status_code == 400
            assert r_live_no_consent.json()["error"]["code"] == "PRIVACY_CONSENT_REQUIRED"

            r_live = await client.post(
                "/v1/tryon/live-frame",
                json={
                    "personImageDataUrl": portrait_data_url,
                    "privacyConsent": True,
                    "lightingPreset": "atelier",
                    "garments": [
                        {
                            "productId": "live-shirt",
                            "slot": "upper",
                            "name": "Áo Sơ Mi Lụa",
                            "garmentImageUrl": "/storage/atelier-garments/seed/live-shirt.png",
                        }
                    ],
                },
            )
            assert r_live.status_code == 200
            live_data = r_live.json()["data"]
            assert live_data["ok"] is True
            assert live_data["zeroPiiRamOnly"] is True
            assert live_data["engine"] == "SELF_HOSTED_ONNX_CPU_LIVE"
            with _decode_data_url_image(live_data["frameDataUrl"]) as live_im:
                assert live_im.size == (576, 768)
                assert len(live_im.getexif()) == 0

            # Zero-PII RAM-only check: NONE of scan / extract / animate / live-frame wrote to private MinIO bucket
            private_keys = [
                k for k in fake_minio.objects.keys() if k[0] == "atelier-private-tryon"
            ]
            assert private_keys == []
