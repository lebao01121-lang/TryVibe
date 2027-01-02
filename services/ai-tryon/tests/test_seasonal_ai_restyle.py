from __future__ import annotations

import base64
import io
import json
from pathlib import Path
from typing import Any
from unittest.mock import patch

import cv2
import httpx
import numpy as np
import pytest
from PIL import Image

from app.api import tryon_v1
from app.config import REPO_ROOT, Settings
from app.main import create_app
from tests.conftest import FakeMinioStorageClient, StubSuccessVtonProvider

CANONICAL_6_SEASON_SLUGS: tuple[str, ...] = (
    "xuan-tam-xuan",
    "ha-pho-co",
    "resort-ban-mai",
    "thu-hoang-hon",
    "dong-cashmere",
    "atelier-di-san",
)


def _make_editorial_webp_bytes(
    *,
    width: int = 480,
    height: int = 600,
    bg_rgb: tuple[int, int, int] = (242, 236, 224),
    garment_rgb: tuple[int, int, int] = (46, 98, 148),
) -> bytes:
    """Create a realistic patterned editorial WebP with luminance fold variation."""
    arr = np.full((height, width, 3), bg_rgb, dtype=np.uint8)
    y0, y1 = int(height * 0.22), int(height * 0.85)
    x0, x1 = int(width * 0.28), int(width * 0.72)
    xs = np.linspace(-1.0, 1.0, x1 - x0, dtype=np.float32)[None, :]
    fold = 0.86 + 0.18 * np.sin(xs * 9.0)
    patch_rgb = np.zeros((y1 - y0, x1 - x0, 3), dtype=np.float32)
    for ch in range(3):
        patch_rgb[:, :, ch] = np.clip(garment_rgb[ch] * fold, 8, 248)
    arr[y0:y1, x0:x1] = patch_rgb.astype(np.uint8)

    buf = io.BytesIO()
    Image.fromarray(arr, mode="RGB").save(buf, format="WEBP", quality=90)
    return buf.getvalue()


def _make_slot_mask_png_bytes(*, width: int = 480, height: int = 600) -> bytes:
    """Create an RGBA garment region mask PNG centered on the upper torso."""
    rgba = np.zeros((height, width, 4), dtype=np.uint8)
    cv2.ellipse(
        rgba,
        (width // 2, int(height * 0.42)),
        (int(width * 0.18), int(height * 0.16)),
        0,
        0,
        360,
        (255, 255, 255, 255),
        -1,
    )
    buf = io.BytesIO()
    Image.fromarray(rgba, mode="RGBA").save(buf, format="PNG")
    return buf.getvalue()


def _decode_webp_dimensions(raw_bytes: bytes) -> tuple[int, int]:
    with Image.open(io.BytesIO(raw_bytes)) as img:
        assert img.format == "WEBP"
        return img.size


def _build_test_app(
    *,
    isolated_db: Any,
    memory_cache_quota: Any,
    fake_minio: FakeMinioStorageClient,
    tmp_path: Path,
    catalog_url: str = "http://127.0.0.1:4002",
    http_client: httpx.AsyncClient | None = None,
) -> Any:
    settings = Settings(
        app_env="test",
        infra_mode="TEST",
        vton_provider="mock",
        tryon_sqlite_path=str(tmp_path / "tryon_seasonal_test.sqlite"),
        catalog_service_url=catalog_url,
        minio_endpoint="127.0.0.1",
        minio_port=9000,
        minio_public_url="http://127.0.0.1:9000",
        tryon_enable_background_purge=False,
    )
    app = create_app(settings=settings)
    app.state.db = isolated_db
    app.state.cache_quota = memory_cache_quota
    app.state.minio = fake_minio
    app.state.provider = StubSuccessVtonProvider()
    if http_client is not None:
        app.state.season_catalog_http_client = http_client
    return app


def _sample_selections(color_hex: str = "#7A1C2A", color_key: str = "ruby-wine") -> list[dict[str, Any]]:
    return [
        {
            "slotKey": "TOP",
            "productId": "prod-silk-shirt-01",
            "variantId": "var-silk-ruby-01",
            "colorHex": color_hex,
            "colorKey": color_key,
            "sheen": "silk",
        },
        {
            "slotKey": "BOTTOM",
            "productId": "prod-pleated-skirt-01",
            "variantId": "var-skirt-ivory-01",
            "colorHex": "#EFE6D5",
            "colorKey": "kem-sua",
            "sheen": "linen",
        },
    ]


class TestSeasonalAiRestyleP18:
    async def test_all_6_canonical_seasons_return_200_without_manifest_and_offline_catalog(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        # Confirm the root-cause precondition: legacy static manifest.json does NOT exist on disk
        manifest_path = REPO_ROOT / "apps" / "storefront" / "public" / "seasons-lookbook" / "manifest.json"
        assert not manifest_path.exists()

        def _offline_handler(req: httpx.Request) -> httpx.Response:
            raise httpx.ConnectError("catalog-lookbook offline in test", request=req)

        async with httpx.AsyncClient(transport=httpx.MockTransport(_offline_handler)) as catalog_cli:
            app = _build_test_app(
                isolated_db=isolated_db,
                memory_cache_quota=memory_cache_quota,
                fake_minio=fake_minio,
                tmp_path=tmp_path,
                http_client=catalog_cli,
            )
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
                for slug in CANONICAL_6_SEASON_SLUGS:
                    resp = await client.post(
                        f"/v1/tryon/seasons/{slug}/restyle",
                        json={"selections": _sample_selections()},
                    )
                    assert resp.status_code == 200, f"Expected 200 for {slug}, got {resp.status_code}: {resp.text}"
                    assert resp.headers.get("x-cache") == "MISS"

                    payload = resp.json()
                    assert payload["success"] is True
                    data = payload["data"]
                    assert data["status"] == "COMPLETED"
                    assert data["seasonSlug"] == slug
                    assert data["cacheHit"] is False
                    assert data["cached"] is False
                    assert data["resolvedSource"] == "canonical-fallback"
                    assert isinstance(data["comboKey"], str) and len(data["comboKey"]) > 0
                    assert isinstance(data["latencyMs"], int) and data["latencyMs"] >= 1
                    assert data["sceneImageUrl"].startswith(
                        "http://127.0.0.1:9000/atelier-public/season-restyle/"
                    )
                    assert data["sceneImageUrl"].endswith(".webp")

                    # Verify rendered WebP was uploaded to MinIO atelier-public with valid 960x1200 geometry
                    obj_key = data["sceneImageUrl"].split("/atelier-public/", 1)[1]
                    stored_bytes = await fake_minio.get_object_bytes(
                        bucket="atelier-public",
                        key=obj_key,
                    )
                    assert stored_bytes is not None and len(stored_bytes) > 512
                    assert _decode_webp_dimensions(stored_bytes) == (960, 1200)

    async def test_all_6_canonical_seasons_synthesize_canvas_when_storefront_assets_absent(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        # Simulate container without apps/storefront/public mounted at all
        monkeypatch.setattr(tryon_v1, "_resolve_lookbook_asset_path", lambda _dir, _url: None)

        def _offline_handler(req: httpx.Request) -> httpx.Response:
            raise httpx.ConnectError("catalog offline", request=req)

        async with httpx.AsyncClient(transport=httpx.MockTransport(_offline_handler)) as catalog_cli:
            app = _build_test_app(
                isolated_db=isolated_db,
                memory_cache_quota=memory_cache_quota,
                fake_minio=fake_minio,
                tmp_path=tmp_path,
                http_client=catalog_cli,
            )
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
                for slug in CANONICAL_6_SEASON_SLUGS:
                    resp = await client.post(
                        f"/v1/tryon/seasons/{slug}/restyle",
                        json={"selections": _sample_selections(color_hex="#1E4D3B", color_key="emerald")},
                    )
                    assert resp.status_code == 200
                    data = resp.json()["data"]
                    assert data["status"] == "COMPLETED"
                    assert data["resolvedSource"] == "canonical-fallback"
                    obj_key = data["sceneImageUrl"].split("/atelier-public/", 1)[1]
                    stored_bytes = await fake_minio.get_object_bytes(bucket="atelier-public", key=obj_key)
                    assert stored_bytes is not None
                    assert _decode_webp_dimensions(stored_bytes) == (960, 1200)

    async def test_dynamic_catalog_lookbook_metadata_and_minio_image_resolution(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        catalog_xuan_webp = _make_editorial_webp_bytes(
            bg_rgb=(250, 244, 232),
            garment_rgb=(35, 85, 165),
        )
        catalog_mask_png = _make_slot_mask_png_bytes()
        catalog_custom_product_webp = _make_editorial_webp_bytes(
            bg_rgb=(238, 228, 212),
            garment_rgb=(155, 42, 62),
        )
        # Seed one product lookbook directly into FakeMinIO to verify SDK-first lookup
        fake_minio.seed_object(
            "seed/products/ao-dai-tet-doan-vien.webp",
            catalog_custom_product_webp,
            bucket="atelier-public",
            content_type="image/webp",
        )

        request_counts: dict[str, int] = {}

        def _catalog_handler(req: httpx.Request) -> httpx.Response:
            path = req.url.path
            request_counts[path] = request_counts.get(path, 0) + 1

            if path == "/v1/catalog/seasons":
                return httpx.Response(
                    200,
                    json={
                        "success": True,
                        "data": [
                            {
                                "id": "season-uuid-xuan",
                                "slug": "xuan-tam-xuan",
                                "name": "Gu Đơn Giản — Essential Men",
                                "paletteHex": "#EFE6D5",
                                "coverAssetUrl": "http://127.0.0.1:9000/atelier-public/seed/seasons/xuan-tam-xuan.webp",
                                "interactiveLookbook": {
                                    "baseEditorialImageUrl": "http://127.0.0.1:9000/atelier-public/seed/seasons/xuan-tam-xuan.webp",
                                    "wearableSlots": [
                                        {
                                            "slotKey": "TOP",
                                            "productId": "prod-silk-shirt-01",
                                            "garmentRegionMask": "http://127.0.0.1:9000/atelier-public/seed/masks/xuan-top-mask.png",
                                            "materialOpticalProfile": {
                                                "sheen": "silk",
                                                "specularIntensity": 0.48,
                                                "shadowDepth": 0.32,
                                            },
                                        }
                                    ],
                                },
                                "heroProducts": [],
                            },
                            {
                                "id": "season-uuid-tet-custom",
                                "slug": "tet-doan-vien-2026",
                                "name": "Tết Đoàn Viên 2026",
                                "paletteHex": "#8B1E2B",
                                "coverAssetUrl": None,
                                "heroProducts": [
                                    {
                                        "id": "prod-ao-dai-tet",
                                        "slug": "ao-dai-tet-doan-vien",
                                        "variants": [
                                            {
                                                "id": "var-ao-dai-do",
                                                "lookbookMainUrl": "http://127.0.0.1:9000/atelier-public/seed/products/ao-dai-tet-doan-vien.webp",
                                            }
                                        ],
                                    }
                                ],
                            },
                        ],
                    },
                )

            if path == "/atelier-public/seed/seasons/xuan-tam-xuan.webp":
                return httpx.Response(200, content=catalog_xuan_webp, headers={"content-type": "image/webp"})
            if path == "/atelier-public/seed/masks/xuan-top-mask.png":
                return httpx.Response(200, content=catalog_mask_png, headers={"content-type": "image/png"})
            return httpx.Response(404, json={"success": False, "error": {"code": "NOT_FOUND"}})

        async with httpx.AsyncClient(transport=httpx.MockTransport(_catalog_handler)) as catalog_cli:
            app = _build_test_app(
                isolated_db=isolated_db,
                memory_cache_quota=memory_cache_quota,
                fake_minio=fake_minio,
                tmp_path=tmp_path,
                catalog_url="http://127.0.0.1:4002",
                http_client=catalog_cli,
            )
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
                # 1. Dynamic catalog lookbook + remote MinIO image & slot mask fetch via mocked httpx
                resp_xuan = await client.post(
                    "/v1/tryon/seasons/xuan-tam-xuan/restyle",
                    json={"selections": _sample_selections(color_hex="#8A2432", color_key="burgundy")},
                )
                assert resp_xuan.status_code == 200
                data_xuan = resp_xuan.json()["data"]
                assert data_xuan["status"] == "COMPLETED"
                assert data_xuan["resolvedSource"] == "catalog-lookbook"
                assert data_xuan["cacheHit"] is False
                assert request_counts.get("/v1/catalog/seasons") == 1
                assert request_counts.get("/atelier-public/seed/seasons/xuan-tam-xuan.webp") == 1
                assert request_counts.get("/atelier-public/seed/masks/xuan-top-mask.png") == 1

                # 2. Switch to custom DB season (resolved from heroProducts MinIO SDK, catalog list cached!)
                resp_custom = await client.post(
                    "/v1/tryon/seasons/tet-doan-vien-2026/restyle",
                    json={
                        "selections": [
                            {
                                "slotKey": "ONE_PIECE",
                                "productId": "prod-ao-dai-tet",
                                "variantId": "var-ao-dai-do",
                                "colorHex": "#B08A4A",
                                "colorKey": "gold-brocade",
                            }
                        ]
                    },
                )
                assert resp_custom.status_code == 200
                data_custom = resp_custom.json()["data"]
                assert data_custom["status"] == "COMPLETED"
                assert data_custom["seasonSlug"] == "tet-doan-vien-2026"
                assert data_custom["resolvedSource"] == "catalog-lookbook"
                # Catalog seasons list was cached in memory + Redis -> still only 1 call!
                assert request_counts.get("/v1/catalog/seasons") == 1

    async def test_second_request_returns_cache_hit_and_skips_recomputation(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        def _offline_handler(req: httpx.Request) -> httpx.Response:
            raise httpx.ConnectError("catalog offline", request=req)

        render_calls = 0
        original_render = tryon_v1._render_season_restyle_sync

        def _counting_render(*args: Any, **kwargs: Any) -> bytes:
            nonlocal render_calls
            render_calls += 1
            return original_render(*args, **kwargs)

        minio_put_calls = 0
        original_put = fake_minio.put_object_bytes

        async def _counting_put(*args: Any, **kwargs: Any) -> None:
            nonlocal minio_put_calls
            minio_put_calls += 1
            await original_put(*args, **kwargs)

        fake_minio.put_object_bytes = _counting_put  # type: ignore[method-assign]

        async with httpx.AsyncClient(transport=httpx.MockTransport(_offline_handler)) as catalog_cli:
            app = _build_test_app(
                isolated_db=isolated_db,
                memory_cache_quota=memory_cache_quota,
                fake_minio=fake_minio,
                tmp_path=tmp_path,
                http_client=catalog_cli,
            )
            transport = httpx.ASGITransport(app=app)
            with patch.object(tryon_v1, "_render_season_restyle_sync", side_effect=_counting_render):
                async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
                    selections = _sample_selections(color_hex="#6B2D38", color_key="cocoa-rose")

                    # 1st call -> MISS, performs render & MinIO upload
                    r1 = await client.post(
                        "/v1/tryon/seasons/dong-cashmere/restyle",
                        json={"selections": selections},
                    )
                    assert r1.status_code == 200
                    assert r1.headers.get("x-cache") == "MISS"
                    d1 = r1.json()["data"]
                    assert d1["cacheHit"] is False
                    assert d1["cached"] is False
                    assert render_calls == 1
                    assert minio_put_calls == 1

                    # 2nd call (reversed selection order -> identical canonical comboKey) -> HIT, 0 recomputation!
                    r2 = await client.post(
                        "/v1/tryon/seasons/dong-cashmere/restyle",
                        json={"selections": list(reversed(selections))},
                    )
                    assert r2.status_code == 200
                    assert r2.headers.get("x-cache") == "HIT"
                    d2 = r2.json()["data"]
                    assert d2["status"] == "COMPLETED"
                    assert d2["seasonSlug"] == "dong-cashmere"
                    assert d2["cacheHit"] is True
                    assert d2["cached"] is True
                    assert d2["sceneImageUrl"] == d1["sceneImageUrl"]
                    assert d2["comboKey"] == d1["comboKey"]
                    assert render_calls == 1
                    assert minio_put_calls == 1

                    # 3rd call with a different color -> MISS, recomputes new scene URL
                    r3 = await client.post(
                        "/v1/tryon/seasons/dong-cashmere/restyle",
                        json={"selections": _sample_selections(color_hex="#23362B", color_key="forest-pine")},
                    )
                    assert r3.status_code == 200
                    assert r3.headers.get("x-cache") == "MISS"
                    d3 = r3.json()["data"]
                    assert d3["cacheHit"] is False
                    assert d3["sceneImageUrl"] != d1["sceneImageUrl"]
                    assert render_calls == 2
                    assert minio_put_calls == 2

    async def test_unknown_and_invalid_season_slugs_return_clean_404_and_400_without_500(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        def _not_found_catalog_handler(_req: httpx.Request) -> httpx.Response:
            return httpx.Response(404, json={"success": False, "error": {"code": "NOT_FOUND"}})

        async with httpx.AsyncClient(transport=httpx.MockTransport(_not_found_catalog_handler)) as catalog_cli:
            app = _build_test_app(
                isolated_db=isolated_db,
                memory_cache_quota=memory_cache_quota,
                fake_minio=fake_minio,
                tmp_path=tmp_path,
                http_client=catalog_cli,
            )
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
                # 1. Truly unknown slug -> clean 404 NOT_FOUND (not 500)
                r_unknown = await client.post(
                    "/v1/tryon/seasons/not-a-real-season-xyz/restyle",
                    json={"selections": _sample_selections()},
                )
                assert r_unknown.status_code == 404
                body_unknown = r_unknown.json()
                assert body_unknown["success"] is False
                assert body_unknown["code"] == "NOT_FOUND"

                # 2. Invalid syntax slug -> clean 400 VALIDATION_ERROR (not 500)
                r_invalid = await client.post(
                    "/v1/tryon/seasons/invalid_slug!@$/restyle",
                    json={"selections": _sample_selections()},
                )
                assert r_invalid.status_code == 400
                body_invalid = r_invalid.json()
                assert body_invalid["success"] is False
                assert body_invalid["code"] == "VALIDATION_ERROR"

                # 3. Empty selections -> clean 400/422 validation failure (not 500)
                r_empty = await client.post(
                    "/v1/tryon/seasons/xuan-tam-xuan/restyle",
                    json={"selections": []},
                )
                assert r_empty.status_code in (400, 422)

    async def test_local_manifest_json_override_takes_priority_1_when_present(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        lookbook_dir = tmp_path / "seasons-lookbook"
        (lookbook_dir / "lookbooks").mkdir(parents=True, exist_ok=True)
        base_file = lookbook_dir / "lookbooks" / "xuan-tam-xuan-base.webp"
        base_file.write_bytes(_make_editorial_webp_bytes(garment_rgb=(210, 170, 120)))
        (lookbook_dir / "manifest.json").write_text(
            json.dumps(
                {
                    "seasons": [
                        {
                            "seasonSlug": "xuan-tam-xuan",
                            "baseEditorialImageUrl": "/seasons-lookbook/lookbooks/xuan-tam-xuan-base.webp",
                        }
                    ]
                }
            ),
            encoding="utf-8",
        )
        monkeypatch.setattr(tryon_v1, "_resolve_seasons_lookbook_dir", lambda: lookbook_dir)

        catalog_called = False

        def _should_not_call(req: httpx.Request) -> httpx.Response:
            nonlocal catalog_called
            catalog_called = True
            return httpx.Response(500)

        async with httpx.AsyncClient(transport=httpx.MockTransport(_should_not_call)) as catalog_cli:
            app = _build_test_app(
                isolated_db=isolated_db,
                memory_cache_quota=memory_cache_quota,
                fake_minio=fake_minio,
                tmp_path=tmp_path,
                http_client=catalog_cli,
            )
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
                resp = await client.post(
                    "/v1/tryon/seasons/xuan-tam-xuan/restyle",
                    json={"selections": _sample_selections()},
                )
                assert resp.status_code == 200
                data = resp.json()["data"]
                assert data["resolvedSource"] == "local-manifest"
                assert catalog_called is False

    async def test_ssrf_and_private_minio_urls_from_catalog_are_blocked_and_gracefully_degraded(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        fake_minio.seed_object(
            "secret-portrait.webp",
            _make_editorial_webp_bytes(),
            bucket="atelier-private-tryon",
        )
        ssrf_attempted = False

        def _catalog_with_malicious_urls(req: httpx.Request) -> httpx.Response:
            nonlocal ssrf_attempted
            if req.url.host == "169.254.169.254":
                ssrf_attempted = True
                return httpx.Response(200, content=b"secret-metadata")
            if req.url.path == "/v1/catalog/seasons":
                return httpx.Response(
                    200,
                    json={
                        "success": True,
                        "data": [
                            {
                                "slug": "atelier-di-san",
                                "name": "Dạ Tiệc Cuối Năm",
                                "coverAssetUrl": "http://169.254.169.254/latest/meta-data/iam",
                                "heroImageUrl": "minio://atelier-private-tryon/secret-portrait.webp",
                                "ogImageUrl": "http://127.0.0.1:9000/atelier-private-tryon/secret-portrait.webp",
                                "heroProducts": [],
                            }
                        ],
                    },
                )
            return httpx.Response(404)

        async with httpx.AsyncClient(transport=httpx.MockTransport(_catalog_with_malicious_urls)) as catalog_cli:
            app = _build_test_app(
                isolated_db=isolated_db,
                memory_cache_quota=memory_cache_quota,
                fake_minio=fake_minio,
                tmp_path=tmp_path,
                http_client=catalog_cli,
            )
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
                resp = await client.post(
                    "/v1/tryon/seasons/atelier-di-san/restyle",
                    json={"selections": _sample_selections()},
                )
                assert resp.status_code == 200
                data = resp.json()["data"]
                assert data["status"] == "COMPLETED"
                assert data["resolvedSource"] == "catalog-editorial-fallback"
                assert ssrf_attempted is False

    async def test_minio_upload_failure_degrades_gracefully_to_valid_data_url(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        async def _broken_put(*_args: Any, **_kwargs: Any) -> None:
            raise RuntimeError("MinIO connection refused")

        fake_minio.put_object_bytes = _broken_put  # type: ignore[method-assign]

        def _offline_handler(req: httpx.Request) -> httpx.Response:
            raise httpx.ConnectError("catalog offline", request=req)

        async with httpx.AsyncClient(transport=httpx.MockTransport(_offline_handler)) as catalog_cli:
            app = _build_test_app(
                isolated_db=isolated_db,
                memory_cache_quota=memory_cache_quota,
                fake_minio=fake_minio,
                tmp_path=tmp_path,
                http_client=catalog_cli,
            )
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
                resp = await client.post(
                    "/v1/tryon/seasons/resort-ban-mai/restyle",
                    json={"selections": _sample_selections()},
                )
                assert resp.status_code == 200
                data = resp.json()["data"]
                assert data["status"] == "COMPLETED"
                assert data["sceneImageUrl"].startswith("data:image/webp;base64,")
                raw_webp = base64.b64decode(data["sceneImageUrl"].split(",", 1)[1])
                assert _decode_webp_dimensions(raw_webp) == (960, 1200)
