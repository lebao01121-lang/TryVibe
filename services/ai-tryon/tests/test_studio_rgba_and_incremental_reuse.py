from __future__ import annotations

import base64
import io
import json
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs

import httpx
import numpy as np
import pytest
from PIL import Image, ImageDraw

from app.config import REPO_ROOT, Settings
from app.main import create_app
from app.preprocessing.normalizer import inspect_image_bytes
from app.providers.base import (
    GENERATIVE_VTON_BADGE,
    BaseVtonProvider,
    TryOnGenerationRequest,
    TryOnGenerationResult,
    VTONRequest,
    VTONResult,
)
from app.security.vton_security_shield import ForbiddenMinioBucketError, SsrfUrlBlockedError
from app.services.vton_priority_scheduler import (
    MODEL_ASSETS_BUCKET,
    STUDIO_NEUTRAL_BG_RGB,
    ModelComboValidationError,
    VtonPriorityScheduler,
    _composite_rgba_onto_studio_neutral,
    _extract_clean_studio_person_rgba_webp,
    compute_model_combo_hash,
)
from tests.conftest import FakeMinioStorageClient, make_synthetic_garment_rgba_bytes

_RealAsyncClient = httpx.AsyncClient

MALE_MODEL_ID = "22222222-2222-4222-8222-222222222222"
PROD_TOP_SHIRT = "dddd1111-1111-4111-8111-111111111111"
PROD_TOP_TEE = "dddd2222-2222-4222-8222-222222222222"
PROD_BOTTOM_TROUSER = "eeee1111-1111-4111-8111-111111111111"
PROD_BOTTOM_CHINO = "eeee2222-2222-4222-8222-222222222222"
PROD_OUTER_JACKET = "ffff1111-1111-4111-8111-111111111111"
PROD_ONE_PIECE_AODAI = "cccc3333-3333-4333-8333-333333333333"


def _make_studio_person_rgba_bytes(
    width: int = 384,
    height: int = 512,
    *,
    bg_rgba: tuple[int, int, int, int] = (0, 0, 0, 0),
    fmt: str = "WEBP",
) -> bytes:
    """Create a realistic full-body studio silhouette (transparent or solid bg) with hair, shirt, pants & shoes."""
    mode = "RGBA" if bg_rgba[3] < 255 or fmt == "PNG_RGBA" else "RGB"
    img = Image.new("RGBA", (width, height), bg_rgba)
    draw = ImageDraw.Draw(img)

    cx = width // 2
    # Hair + head (y: 0.05..0.17)
    draw.ellipse(
        (cx - int(width * 0.08), int(height * 0.05), cx + int(width * 0.08), int(height * 0.16)),
        fill=(38, 30, 26, 255),
    )
    draw.ellipse(
        (cx - int(width * 0.065), int(height * 0.075), cx + int(width * 0.065), int(height * 0.165)),
        fill=(218, 178, 152, 255),
    )
    # Neck
    draw.rectangle(
        (cx - int(width * 0.03), int(height * 0.155), cx + int(width * 0.03), int(height * 0.195)),
        fill=(212, 170, 145, 255),
    )
    # Shirt torso + sleeves (y: 0.19..0.52)
    draw.polygon(
        [
            (cx - int(width * 0.19), int(height * 0.21)),
            (cx + int(width * 0.19), int(height * 0.21)),
            (cx + int(width * 0.24), int(height * 0.42)),
            (cx + int(width * 0.15), int(height * 0.52)),
            (cx - int(width * 0.15), int(height * 0.52)),
            (cx - int(width * 0.24), int(height * 0.42)),
        ],
        fill=(62, 88, 128, 255),
    )
    # White shirt buttons inside torso (verifies pinhole closure keeps buttons opaque!)
    for by_frac in (0.28, 0.35, 0.42):
        by = int(height * by_frac)
        draw.ellipse((cx - 3, by - 3, cx + 3, by + 3), fill=(250, 250, 248, 255))
    # Trousers (y: 0.52..0.89)
    draw.rectangle(
        (cx - int(width * 0.14), int(height * 0.52), cx - int(width * 0.015), int(height * 0.89)),
        fill=(44, 46, 54, 255),
    )
    draw.rectangle(
        (cx + int(width * 0.015), int(height * 0.52), cx + int(width * 0.14), int(height * 0.89)),
        fill=(44, 46, 54, 255),
    )
    # Shoes (y: 0.89..0.95)
    draw.ellipse(
        (cx - int(width * 0.16), int(height * 0.885), cx - int(width * 0.01), int(height * 0.95)),
        fill=(28, 24, 22, 255),
    )
    draw.ellipse(
        (cx + int(width * 0.01), int(height * 0.885), cx + int(width * 0.16), int(height * 0.95)),
        fill=(28, 24, 22, 255),
    )

    out_img = img if mode == "RGBA" else img.convert("RGB")
    buf = io.BytesIO()
    actual_fmt = "PNG" if fmt == "PNG_RGBA" else fmt
    save_kw: dict[str, Any] = {"quality": 92} if actual_fmt == "WEBP" else {}
    out_img.save(buf, format=actual_fmt, **save_kw)
    return buf.getvalue()


class StudioSilhouetteFakeProvider(BaseVtonProvider):
    """Fake VTON provider returning a studio person on either neutral light or dark backdrop."""

    name = "studio_silhouette_fake"
    provider_type = "SELF_HOSTED_CATVTON_LOCAL"

    def __init__(self, *, output_bg_rgba: tuple[int, int, int, int] = (246, 244, 240, 255)) -> None:
        self.calls: list[TryOnGenerationRequest] = []
        self.output_bg_rgba = output_bg_rgba

    async def synthesize(self, request: TryOnGenerationRequest) -> TryOnGenerationResult:
        self.calls.append(request)
        with Image.open(io.BytesIO(request.person_bytes)) as p_im:
            w, h = p_im.size
        rendered = _make_studio_person_rgba_bytes(
            w,
            h,
            bg_rgba=self.output_bg_rgba,
            fmt="WEBP",
        )
        return TryOnGenerationResult(
            result_bytes=rendered,
            content_type="image/webp",
            provider_used="SELF_HOSTED_CATVTON_LOCAL",
            provider_type="SELF_HOSTED_CATVTON_LOCAL",
            provider_badge=GENERATIVE_VTON_BADGE,
            latency_ms=12,
            clean_collar_applied=True,
            external_job_id=f"studio_{request.job_id}",
            estimated_cost_usd=0.0,
            width=w,
            height=h,
        )

    async def _generate_legacy_preview(self, request: VTONRequest) -> VTONResult:
        raise NotImplementedError


class StudioPhase1Ecosystem:
    """In-memory catalog (:4002), media (:4003), MinIO (:9000 `atelier-assets`), and BFF (:4000)."""

    def __init__(self, fake_minio: FakeMinioStorageClient) -> None:
        self.minio = fake_minio
        self.base_male_rgba = _make_studio_person_rgba_bytes(384, 512, bg_rgba=(0, 0, 0, 0), fmt="WEBP")
        self.garment_rgba = make_synthetic_garment_rgba_bytes()
        self.assets_by_key: dict[str, bytes] = {}
        self.combos_cache: dict[str, dict[str, Any]] = {}
        self.media_uploads: list[bytes] = []

        self.model = {
            "id": MALE_MODEL_ID,
            "code": "ATELIER_MALE_01",
            "gender": "MALE",
            "displayNameVi": "Minh Quân Studio",
            "statsLabelVi": "1m79 · 68kg",
            "baseFrontImageUrl": "/studio-looks/model-male-base.webp",
            "baseBackImageUrl": None,
            "segformerMaskUrl": None,
            "poseKeypoints": {"leftShoulder": {"xPct": 36, "yPct": 24}},
        }
        self.products: dict[str, dict[str, Any]] = {
            PROD_TOP_SHIRT: {
                "slot": "TOP",
                "productId": PROD_TOP_SHIRT,
                "title": "Áo Sơ Mi Nam Poplin Trắng",
                "garmentCategory": "Áo sơ mi nam",
                "genderAffinity": "MALE",
                "flatLayImageUrl": "http://127.0.0.1:4003/assets/garments/shirt.png",
                "imageUrl": "http://127.0.0.1:4003/assets/garments/shirt.png",
            },
            PROD_TOP_TEE: {
                "slot": "TOP",
                "productId": PROD_TOP_TEE,
                "title": "Áo Thun Nam Pima Đen",
                "garmentCategory": "Áo thun nam",
                "genderAffinity": "MALE",
                "flatLayImageUrl": "http://127.0.0.1:4003/assets/garments/tee.png",
                "imageUrl": "http://127.0.0.1:4003/assets/garments/tee.png",
            },
            PROD_BOTTOM_TROUSER: {
                "slot": "BOTTOM",
                "productId": PROD_BOTTOM_TROUSER,
                "title": "Quần Tây Nam Xám Than",
                "garmentCategory": "Quần tây nam",
                "genderAffinity": "MALE",
                "flatLayImageUrl": "http://127.0.0.1:4003/assets/garments/trouser.png",
                "imageUrl": "http://127.0.0.1:4003/assets/garments/trouser.png",
            },
            PROD_BOTTOM_CHINO: {
                "slot": "BOTTOM",
                "productId": PROD_BOTTOM_CHINO,
                "title": "Quần Chino Nam Kem",
                "garmentCategory": "Quần dài nam",
                "genderAffinity": "MALE",
                "flatLayImageUrl": "http://127.0.0.1:4003/assets/garments/chino.png",
                "imageUrl": "http://127.0.0.1:4003/assets/garments/chino.png",
            },
            PROD_OUTER_JACKET: {
                "slot": "OUTERWEAR",
                "productId": PROD_OUTER_JACKET,
                "title": "Áo Khoác Nam Techwear",
                "garmentCategory": "Áo khoác nam",
                "genderAffinity": "MALE",
                "flatLayImageUrl": "http://127.0.0.1:4003/assets/garments/jacket.png",
                "imageUrl": "http://127.0.0.1:4003/assets/garments/jacket.png",
            },
            PROD_ONE_PIECE_AODAI: {
                "slot": "ONE_PIECE",
                "productId": PROD_ONE_PIECE_AODAI,
                "title": "Áo Dài Nam Gấm",
                "garmentCategory": "ao dai nam",
                "genderAffinity": "MALE",
                "flatLayImageUrl": "http://127.0.0.1:4003/assets/garments/aodai.png",
                "imageUrl": "http://127.0.0.1:4003/assets/garments/aodai.png",
            },
        }

    def seed_parent_combo(
        self,
        *,
        image_bytes: bytes,
        top_product_id: str | None = None,
        bottom_product_id: str | None = None,
        one_piece_product_id: str | None = None,
        outerwear_product_id: str | None = None,
        front_image_url: str | None = None,
        is_verified: bool = True,
    ) -> str:
        ch = compute_model_combo_hash(
            studio_model_id=MALE_MODEL_ID,
            top_product_id=top_product_id,
            bottom_product_id=bottom_product_id,
            one_piece_product_id=one_piece_product_id,
            outerwear_product_id=outerwear_product_id,
        )
        obj_key = f"model-combos/ATELIER_MALE_01/{ch}.webp"
        self.assets_by_key[obj_key] = image_bytes
        self.minio.seed_object(obj_key, image_bytes, bucket=MODEL_ASSETS_BUCKET, content_type="image/webp")
        url = front_image_url or f"http://127.0.0.1:4003/v1/media/public/{MODEL_ASSETS_BUCKET}/{obj_key}"
        self.combos_cache[ch] = {
            "id": f"combo-{ch[:8]}",
            "comboHash": ch,
            "studioModelId": MALE_MODEL_ID,
            "topProductId": top_product_id,
            "bottomProductId": bottom_product_id,
            "onePieceProductId": one_piece_product_id,
            "outerwearProductId": outerwear_product_id,
            "frontImageUrl": url,
            "renderSource": "ADMIN_PREBAKE",
            "isVerified": is_verified,
        }
        return ch

    def make_client_factory(self) -> Any:
        def _handler(request: httpx.Request) -> httpx.Response:
            port = request.url.port
            path = request.url.path

            if port == 4002:
                if path == "/internal/model-styling/render-context":
                    qs = parse_qs(request.url.query.decode("utf-8"))
                    top_id = (qs.get("topProductId") or [None])[0]
                    bot_id = (qs.get("bottomProductId") or [None])[0]
                    op_id = (qs.get("onePieceProductId") or [None])[0]
                    ow_id = (qs.get("outerwearProductId") or [None])[0]
                    garments = [
                        dict(self.products[pid])
                        for pid in (top_id, bot_id, op_id, ow_id)
                        if pid and pid in self.products
                    ]
                    ch = compute_model_combo_hash(
                        studio_model_id=MALE_MODEL_ID,
                        top_product_id=top_id,
                        bottom_product_id=bot_id,
                        one_piece_product_id=op_id,
                        outerwear_product_id=ow_id,
                    )
                    return httpx.Response(
                        200,
                        json={
                            "success": True,
                            "data": {
                                "studioModel": dict(self.model),
                                "comboHash": ch,
                                "existingCombo": self.combos_cache.get(ch),
                                "garments": garments,
                                "accessoryOverlay": None,
                            },
                        },
                    )
                if path.startswith("/v1/model-styling/combos/"):
                    ch = path.rsplit("/", 1)[-1]
                    combo = self.combos_cache.get(ch)
                    if combo is None:
                        return httpx.Response(404, json={"success": False})
                    return httpx.Response(200, json={"success": True, "data": {"combo": combo}})
                if path == "/internal/model-styling/combos/upsert-rendered":
                    body = json.loads(request.content.decode("utf-8"))
                    ch = body["comboHash"]
                    rec = {**body, "id": f"combo-{ch[:8]}", "hitCount": 1}
                    self.combos_cache[ch] = rec
                    return httpx.Response(201, json={"success": True, "data": {"combo": rec}})

            if port == 4003:
                if path == "/internal/media/model-combos":
                    body = json.loads(request.content.decode("utf-8"))
                    raw = base64.b64decode(body["imageBase64"])
                    self.media_uploads.append(raw)
                    obj_key = f"model-combos/{body['studioModelCode']}/{body['comboHash']}.webp"
                    self.assets_by_key[obj_key] = raw
                    self.minio.seed_object(obj_key, raw, bucket=MODEL_ASSETS_BUCKET, content_type="image/webp")
                    url = f"http://127.0.0.1:4003/v1/media/public/{MODEL_ASSETS_BUCKET}/{obj_key}"
                    return httpx.Response(
                        201,
                        json={
                            "success": True,
                            "data": {
                                "bucket": MODEL_ASSETS_BUCKET,
                                "objectKey": obj_key,
                                "url": url,
                                "contentType": "image/webp",
                            },
                        },
                    )
                pub_prefix = f"/v1/media/public/{MODEL_ASSETS_BUCKET}/"
                if path.startswith(pub_prefix):
                    key = path[len(pub_prefix) :]
                    if key in self.assets_by_key:
                        return httpx.Response(200, content=self.assets_by_key[key], headers={"content-type": "image/webp"})
                if path.startswith("/assets/garments/"):
                    return httpx.Response(200, content=self.garment_rgba, headers={"content-type": "image/png"})

            if port == 9000 and path.startswith(f"/{MODEL_ASSETS_BUCKET}/"):
                key = path[len(f"/{MODEL_ASSETS_BUCKET}/") :]
                if key in self.assets_by_key:
                    return httpx.Response(200, content=self.assets_by_key[key], headers={"content-type": "image/webp"})

            if port == 4000:
                return httpx.Response(200, json={"ok": True})

            return httpx.Response(404, json={"error": f"Unhandled {request.url}"})

        transport = httpx.MockTransport(_handler)
        return lambda timeout_seconds: _RealAsyncClient(transport=transport, timeout=timeout_seconds)


def _build_scheduler(
    tmp_path: Path,
    ecosystem: StudioPhase1Ecosystem,
    provider: StudioSilhouetteFakeProvider,
) -> tuple[Any, VtonPriorityScheduler]:
    settings = Settings(
        _env_file=None,
        app_env="test",
        tryon_database_url="sqlite:///tryon_db",
        tryon_sqlite_path=str(tmp_path / "phase1_rgba.sqlite"),
        catalog_service_url="http://127.0.0.1:4002",
        media_service_url="http://127.0.0.1:4003",
        bff_url="http://127.0.0.1:4000",
        minio_endpoint_url="http://127.0.0.1:9000",
        internal_service_secret="test-internal-secret",
        redis_url="redis://127.0.0.1:1/0",
        tryon_enable_background_purge=False,
        vton_provider="mock",
    )
    app = create_app(settings=settings)
    app.state.minio = ecosystem.minio
    app.state.provider = provider
    scheduler = VtonPriorityScheduler(
        db=app.state.db,
        provider=provider,
        catalog_url="http://127.0.0.1:4002",
        media_url="http://127.0.0.1:4003",
        bff_url="http://127.0.0.1:4000",
        internal_secret="test-internal-secret",
        demand_signal_service=app.state.demand_signal_service,
        minio=ecosystem.minio,  # type: ignore[arg-type]
        http_client_factory=ecosystem.make_client_factory(),
    )
    app.state.vton_priority_scheduler = scheduler
    return app, scheduler


# =============================================================================
# (a) RGBA -> Neutral Studio RGB(246, 244, 240) Pre-CatVTON Compositing
# =============================================================================


class TestRgbaNeutralStudioPreComposite:
    def test_opaque_rgb_returns_exact_bytes_while_rgba_composites_onto_studio_neutral(self) -> None:
        # 1. Opaque RGB input -> 0 byte change (100% backward compatibility)
        opaque_rgb = _make_studio_person_rgba_bytes(256, 384, bg_rgba=(210, 205, 198, 255), fmt="WEBP")
        assert _composite_rgba_onto_studio_neutral(opaque_rgb) == opaque_rgb

        # 2. Real `model-male-base.webp` RGBA (transparent `(0,0,0,0)` corners) -> neutral `~(246,244,240)` corners!
        real_base_path = REPO_ROOT / "apps" / "storefront" / "public" / "studio-looks" / "model-male-base.webp"
        raw_base = real_base_path.read_bytes()
        composited = _composite_rgba_onto_studio_neutral(raw_base)
        with Image.open(io.BytesIO(composited)) as im:
            assert im.mode == "RGB"
            arr = np.asarray(im, dtype=np.int16)
            for cy, cx in ((0, 0), (0, im.width - 1), (im.height - 1, 0), (im.height - 1, im.width - 1)):
                corner_rgb = tuple(int(v) for v in arr[cy, cx])
                assert corner_rgb != (0, 0, 0)
                assert all(abs(corner_rgb[c] - STUDIO_NEUTRAL_BG_RGB[c]) <= 2 for c in range(3))


# =============================================================================
# (b) Post-CatVTON Clean Studio RGBA WebP Extraction & `atelier-assets` Loader
# =============================================================================


class TestCleanStudioRgbaExtractionAndAssetsBucket:
    @pytest.mark.parametrize(
        "provider_bg",
        [
            (246, 244, 240, 255),  # Neutral light studio output
            (255, 255, 255, 255),  # Pure white studio output
            (0, 0, 0, 255),        # Legacy dark/black backdrop output
        ],
    )
    def test_extract_clean_studio_person_rgba_webp_strips_light_and_dark_backgrounds(
        self,
        provider_bg: tuple[int, int, int, int],
    ) -> None:
        base_rgba = _make_studio_person_rgba_bytes(384, 512, bg_rgba=(0, 0, 0, 0), fmt="WEBP")
        rendered = _make_studio_person_rgba_bytes(384, 512, bg_rgba=provider_bg, fmt="WEBP")

        out_webp = _extract_clean_studio_person_rgba_webp(rendered, base_rgba)
        hdr = inspect_image_bytes(out_webp)
        assert hdr.format == "WEBP"
        assert hdr.has_alpha is True

        with Image.open(io.BytesIO(out_webp)) as out_im:
            assert out_im.mode == "RGBA"
            rgba = np.asarray(out_im, dtype=np.uint8)
            h, w = rgba.shape[:2]
            # All 4 corners strictly transparent (alpha == 0)
            assert int(rgba[0, 0, 3]) == 0
            assert int(rgba[0, w - 1, 3]) == 0
            assert int(rgba[h - 1, 0, 3]) == 0
            assert int(rgba[h - 1, w - 1, 3]) == 0
            # Center torso (including white shirt button area) strictly opaque (alpha == 255)
            assert int(rgba[int(h * 0.35), w // 2, 3]) == 255

    def test_real_studio_male_base_and_ivory_shirt_preserve_chest_shoes_and_arm_waist_gaps(
        self,
    ) -> None:
        from app.providers.photometric_inpaint_provider import _run_segformer_class_map

        real_base_path = REPO_ROOT / "apps" / "storefront" / "public" / "studio-looks" / "model-male-base.webp"
        base_bytes = real_base_path.read_bytes()
        with Image.open(io.BytesIO(base_bytes)) as bim:
            gt_alpha = np.asarray(bim.convert("RGBA"), dtype=np.uint8)[:, :, 3]
            h, w = gt_alpha.shape

        composited_bytes = _composite_rgba_onto_studio_neutral(base_bytes)
        with Image.open(io.BytesIO(composited_bytes)) as cim:
            comp_rgb = np.asarray(cim.convert("RGB"), dtype=np.uint8)

        variants: list[tuple[str, bytes]] = [("real_cream_tee", composited_bytes)]
        seg_res = _run_segformer_class_map(Image.fromarray(comp_rgb, mode="RGB"))
        if seg_res is not None:
            pred_map, _ = seg_res
            ivory_rgb = comp_rgb.copy()
            ivory_rgb[pred_map == 4] = (245, 243, 239)
            buf = io.BytesIO()
            Image.fromarray(ivory_rgb, mode="RGB").save(buf, format="PNG")
            variants.append(("ivory_shirt_245_243_239", buf.getvalue()))

        gt_fg = gt_alpha > 127
        for variant_name, rendered_input in variants:
            out_webp = _extract_clean_studio_person_rgba_webp(rendered_input, base_bytes)
            hdr = inspect_image_bytes(out_webp)
            assert hdr.format == "WEBP", variant_name
            assert hdr.has_alpha is True, variant_name
            with Image.open(io.BytesIO(out_webp)) as out_im:
                assert out_im.mode == "RGBA", variant_name
                out_alpha = np.asarray(out_im, dtype=np.uint8)[:, :, 3]

            # 4 corners strictly transparent
            assert int(out_alpha[0, 0]) == 0, variant_name
            assert int(out_alpha[0, w - 1]) == 0, variant_name
            assert int(out_alpha[h - 1, 0]) == 0, variant_name
            assert int(out_alpha[h - 1, w - 1]) == 0, variant_name
            # Center chest stays 100% opaque (never punched out by neutral backdrop flood-fill)
            assert int(out_alpha[int(0.35 * h), w // 2]) == 255, variant_name
            # Enclosed arm-to-waist gaps remain transparent (never filled solid)
            assert int(out_alpha[495, 500]) == 0, variant_name
            assert int(out_alpha[495, 300]) == 0, variant_name
            # Real shoe soles at y=1020 (~0.85*H) remain crisp and opaque (WebP alpha_quality=95 +-1 tolerance)
            assert int(out_alpha[1020, 301]) >= 250, variant_name
            assert int(out_alpha[1020, 497]) >= 250, variant_name

            if seg_res is not None:
                pred_fg = out_alpha > 127
                iou = float((gt_fg & pred_fg).sum()) / float((gt_fg | pred_fg).sum())
                assert iou >= 0.95, f"{variant_name} IoU={iou:.4f} < 0.95"

    async def test_end_to_end_anchor_render_feeds_neutral_rgb_and_uploads_rgba_webp(
        self,
        tmp_path: Path,
    ) -> None:
        fake_minio = FakeMinioStorageClient()
        ecosystem = StudioPhase1Ecosystem(fake_minio)
        provider = StudioSilhouetteFakeProvider(output_bg_rgba=(246, 244, 240, 255))
        app, scheduler = _build_scheduler(tmp_path, ecosystem, provider)

        await app.state.db.initialize()
        await scheduler.start()
        try:
            dto, code = await scheduler.request_combo_render(
                studio_model_id=MALE_MODEL_ID,
                top_product_id=PROD_TOP_SHIRT,
                quality_mode="fast",
            )
            assert code == 202
            await scheduler.wait_for_job(dto["jobId"])

            assert len(provider.calls) == 1
            # Input fed to CatVTON from `/studio-looks/model-male-base.webp` RGBA has neutral corners (ZERO black!)
            with Image.open(io.BytesIO(provider.calls[0].person_bytes)) as catvton_in:
                assert catvton_in.mode == "RGB"
                in_arr = np.asarray(catvton_in, dtype=np.uint8)
                for cy, cx in ((0, 0), (0, catvton_in.width - 1), (catvton_in.height - 1, 0), (catvton_in.height - 1, catvton_in.width - 1)):
                    assert tuple(int(v) for v in in_arr[cy, cx]) == STUDIO_NEUTRAL_BG_RGB

            # Uploaded WebP in `atelier-assets` is genuine RGBA with alpha==0 corners & alpha==255 center
            assert len(ecosystem.media_uploads) == 1
            uploaded = ecosystem.media_uploads[0]
            assert inspect_image_bytes(uploaded).has_alpha is True
            with Image.open(io.BytesIO(uploaded)) as up_im:
                assert up_im.mode == "RGBA"
                up_arr = np.asarray(up_im, dtype=np.uint8)
                uh, uw = up_arr.shape[:2]
                assert int(up_arr[0, 0, 3]) == 0
                assert int(up_arr[0, uw - 1, 3]) == 0
                assert int(up_arr[uh - 1, 0, 3]) == 0
                assert int(up_arr[uh - 1, uw - 1, 3]) == 0
                assert int(up_arr[int(uh * 0.35), uw // 2, 3]) == 255
        finally:
            await scheduler.stop()
            await app.state.db.close()

    async def test_load_public_asset_bytes_allows_atelier_assets_and_blocks_private_buckets(
        self,
        tmp_path: Path,
    ) -> None:
        fake_minio = FakeMinioStorageClient()
        ecosystem = StudioPhase1Ecosystem(fake_minio)
        provider = StudioSilhouetteFakeProvider()
        app, scheduler = _build_scheduler(tmp_path, ecosystem, provider)

        await app.state.db.initialize()
        try:
            sample = _make_studio_person_rgba_bytes(128, 192, bg_rgba=(0, 0, 0, 0), fmt="WEBP")
            key = "model-combos/ATELIER_MALE_01/sample.webp"
            ecosystem.assets_by_key[key] = sample
            fake_minio.seed_object(key, sample, bucket=MODEL_ASSETS_BUCKET, content_type="image/webp")

            for valid_uri in (
                f"minio://{MODEL_ASSETS_BUCKET}/{key}",
                f"/storage/{MODEL_ASSETS_BUCKET}/{key}",
                f"/{MODEL_ASSETS_BUCKET}/{key}",
                f"http://127.0.0.1:4003/v1/media/public/{MODEL_ASSETS_BUCKET}/{key}",
                f"http://localhost:4003/v1/media/public/{MODEL_ASSETS_BUCKET}/{key}",
                f"http://127.0.0.1:9000/{MODEL_ASSETS_BUCKET}/{key}",
            ):
                loaded = await scheduler._load_public_asset_bytes(valid_uri)
                assert loaded == sample

            # Security locks remain 100% enforced
            with pytest.raises(ModelComboValidationError) as priv_err:
                await scheduler._load_public_asset_bytes("minio://atelier-private-tryon/u1/p.webp")
            assert priv_err.value.code == "ZERO_PII_PRIVATE_BUCKET_FORBIDDEN"

            with pytest.raises(ForbiddenMinioBucketError):
                await scheduler._load_public_asset_bytes("minio://atelier-documents/doc.png")
            with pytest.raises(ValueError):
                await scheduler._load_public_asset_bytes(f"/{MODEL_ASSETS_BUCKET}/../../.env")
            with pytest.raises(SsrfUrlBlockedError):
                await scheduler._load_public_asset_bytes("http://169.254.169.254/latest/meta-data/")
        finally:
            await app.state.db.close()


# =============================================================================
# (c) & (d) Single-Slot Incremental Reuse & Safety Guards
# =============================================================================


class TestSingleSlotIncrementalReuseAndGuards:
    async def test_incremental_single_step_reuse_for_top_bottom_and_outerwear(
        self,
        tmp_path: Path,
    ) -> None:
        fake_minio = FakeMinioStorageClient()
        ecosystem = StudioPhase1Ecosystem(fake_minio)
        provider = StudioSilhouetteFakeProvider()
        app, scheduler = _build_scheduler(tmp_path, ecosystem, provider)

        await app.state.db.initialize()
        await scheduler.start()
        try:
            clean_parent = _make_studio_person_rgba_bytes(384, 512, bg_rgba=(0, 0, 0, 0), fmt="WEBP")

            # 1) Cached standalone BOTTOM -> TOP + BOTTOM runs ONLY 1 GPU step (`TOP`)!
            ecosystem.seed_parent_combo(
                image_bytes=clean_parent,
                bottom_product_id=PROD_BOTTOM_TROUSER,
            )
            dto_tb, status_tb = await scheduler.request_combo_render(
                studio_model_id=MALE_MODEL_ID,
                top_product_id=PROD_TOP_SHIRT,
                bottom_product_id=PROD_BOTTOM_TROUSER,
            )
            assert status_tb == 202
            await scheduler.wait_for_job(dto_tb["jobId"])
            assert len(provider.calls) == 1
            assert provider.calls[0].garment_slot == "TOP"
            assert provider.calls[0].total_steps == 1

            # 2) Cached standalone TOP -> TOP + NEW BOTTOM runs ONLY 1 GPU step (`BOTTOM`)!
            provider.calls.clear()
            ecosystem.seed_parent_combo(
                image_bytes=clean_parent,
                top_product_id=PROD_TOP_TEE,
            )
            dto_bt, status_bt = await scheduler.request_combo_render(
                studio_model_id=MALE_MODEL_ID,
                top_product_id=PROD_TOP_TEE,
                bottom_product_id=PROD_BOTTOM_CHINO,
            )
            assert status_bt == 202
            await scheduler.wait_for_job(dto_bt["jobId"])
            assert len(provider.calls) == 1
            assert provider.calls[0].garment_slot == "BOTTOM"
            assert provider.calls[0].total_steps == 1

            # 3) Cached TOP + BOTTOM (just rendered in #1!) -> TOP + BOTTOM + OUTERWEAR runs ONLY 1 step (`OUTERWEAR`)!
            provider.calls.clear()
            dto_ow, status_ow = await scheduler.request_combo_render(
                studio_model_id=MALE_MODEL_ID,
                top_product_id=PROD_TOP_SHIRT,
                bottom_product_id=PROD_BOTTOM_TROUSER,
                outerwear_product_id=PROD_OUTER_JACKET,
            )
            assert status_ow == 202
            await scheduler.wait_for_job(dto_ow["jobId"])
            assert len(provider.calls) == 1
            assert provider.calls[0].garment_slot == "OUTERWEAR"
            assert provider.calls[0].preserve_inner_top is True
            assert provider.calls[0].total_steps == 1

            # 4) Cached ONE_PIECE -> ONE_PIECE + OUTERWEAR runs ONLY 1 step (`OUTERWEAR`)!
            provider.calls.clear()
            ecosystem.seed_parent_combo(
                image_bytes=clean_parent,
                one_piece_product_id=PROD_ONE_PIECE_AODAI,
            )
            dto_op_ow, status_op_ow = await scheduler.request_combo_render(
                studio_model_id=MALE_MODEL_ID,
                one_piece_product_id=PROD_ONE_PIECE_AODAI,
                outerwear_product_id=PROD_OUTER_JACKET,
            )
            assert status_op_ow == 202
            await scheduler.wait_for_job(dto_op_ow["jobId"])
            assert len(provider.calls) == 1
            assert provider.calls[0].garment_slot == "OUTERWEAR"
            assert provider.calls[0].preserve_inner_top is True
        finally:
            await scheduler.stop()
            await app.state.db.close()

    async def test_safety_guards_skip_force_rerender_static_presets_and_opaque_black_box_parents(
        self,
        tmp_path: Path,
    ) -> None:
        fake_minio = FakeMinioStorageClient()
        ecosystem = StudioPhase1Ecosystem(fake_minio)
        provider = StudioSilhouetteFakeProvider()
        app, scheduler = _build_scheduler(tmp_path, ecosystem, provider)

        await app.state.db.initialize()
        await scheduler.start()
        try:
            clean_parent = _make_studio_person_rgba_bytes(384, 512, bg_rgba=(0, 0, 0, 0), fmt="WEBP")
            opaque_black_parent = _make_studio_person_rgba_bytes(384, 512, bg_rgba=(0, 0, 0, 255), fmt="WEBP")

            # Guard 1: `force_rerender=True` bypasses parent cache and executes full 2-step anchor synthesis
            ecosystem.seed_parent_combo(
                image_bytes=clean_parent,
                bottom_product_id=PROD_BOTTOM_TROUSER,
            )
            dto_force, _ = await scheduler.request_combo_render(
                studio_model_id=MALE_MODEL_ID,
                top_product_id=PROD_TOP_SHIRT,
                bottom_product_id=PROD_BOTTOM_TROUSER,
                force_rerender=True,
            )
            await scheduler.wait_for_job(dto_force["jobId"])
            assert [c.garment_slot for c in provider.calls] == ["TOP", "BOTTOM"]

            # Guard 2: Parent cache pointing to `/studio-looks/preset-...` static photo is rejected (runs full 2 steps)
            provider.calls.clear()
            ecosystem.combos_cache.clear()
            ecosystem.seed_parent_combo(
                image_bytes=clean_parent,
                bottom_product_id=PROD_BOTTOM_CHINO,
                front_image_url="/studio-looks/preset-cong-so-ceo.webp",
            )
            dto_preset, _ = await scheduler.request_combo_render(
                studio_model_id=MALE_MODEL_ID,
                top_product_id=PROD_TOP_TEE,
                bottom_product_id=PROD_BOTTOM_CHINO,
            )
            await scheduler.wait_for_job(dto_preset["jobId"])
            assert [c.garment_slot for c in provider.calls] == ["TOP", "BOTTOM"]

            # Guard 3: Legacy corrupt opaque black-corner parent image is rejected (runs full 2 steps)
            provider.calls.clear()
            ecosystem.combos_cache.clear()
            ecosystem.seed_parent_combo(
                image_bytes=opaque_black_parent,
                top_product_id=PROD_TOP_TEE,
            )
            dto_black, _ = await scheduler.request_combo_render(
                studio_model_id=MALE_MODEL_ID,
                top_product_id=PROD_TOP_TEE,
                bottom_product_id=PROD_BOTTOM_TROUSER,
            )
            await scheduler.wait_for_job(dto_black["jobId"])
            assert [c.garment_slot for c in provider.calls] == ["TOP", "BOTTOM"]
        finally:
            await scheduler.stop()
            await app.state.db.close()

    def test_vietnamese_dark_color_dam_disambiguated_from_womens_dress_on_male_model(
        self,
    ) -> None:
        from app.services.vton_priority_scheduler import validate_model_combo_for_gpu_render

        for dark_title in (
            "Áo Sơ Mi Nam Xanh Dương Đậm",
            "Áo Sơ Mi Tay Ngắn Xám Đậm",
            "Áo Thun Ba Lỗ Cam Đậm",
            "Ao So Mi Nam Xanh Duong Dam",
        ):
            ok = validate_model_combo_for_gpu_render(
                studio_model_gender="MALE",
                slots_with_meta=[
                    {
                        "slot": "TOP",
                        "productId": PROD_TOP_SHIRT,
                        "genderAffinity": "MALE",
                        "title": dark_title,
                        "garmentCategory": "Áo sơ mi nam",
                    }
                ],
            )
            assert ok.valid is True, dark_title

        for dress_title in ("Đầm Lụa Dự Tiệc", "Váy Đầm Công Sở", "dam lua du tiec"):
            blocked = validate_model_combo_for_gpu_render(
                studio_model_gender="MALE",
                slots_with_meta=[
                    {
                        "slot": "ONE_PIECE",
                        "productId": "aaaa9999-9999-4999-8999-999999999999",
                        "genderAffinity": "UNISEX",
                        "title": dress_title,
                        "garmentCategory": "Thời trang",
                    }
                ],
            )
            assert blocked.valid is False, dress_title
            assert blocked.code == "MODEL_GARMENT_GENDER_MISMATCH"


class TestGarmentOnlyIsolatorAndBareLegShorts:
    def test_short_bottom_bare_leg_anchor_and_dark_stage_white_pastel_3quarter_raglan_clean(
        self,
    ) -> None:
        import cv2
        from PIL import ImageOps
        from scipy import ndimage as _ndi
        from app.providers.photometric_inpaint_provider import _run_segformer_class_map
        from app.services.vton_priority_scheduler import (
            GpuRenderSlotMeta,
            _decode_true_rgba_alpha,
            _harmonize_shorts_bare_knees,
            _is_short_bottom_garment,
            _prepare_person_bare_legs_for_shorts,
        )

        short_meta = GpuRenderSlotMeta(
            slot="BOTTOM",
            product_id=PROD_BOTTOM_CHINO,
            title="Quần Short Nam Kaki Co Giãn",
            garment_category="Quần short nam",
            gender_affinity="MALE",
            image_url="http://127.0.0.1:4003/assets/garments/short.png",
            flat_lay_image_url=None,
        )
        dummy_garment = make_synthetic_garment_rgba_bytes()
        assert _is_short_bottom_garment(short_meta, dummy_garment) is True

        real_base_path = REPO_ROOT / "apps" / "storefront" / "public" / "studio-looks" / "model-male-base.webp"
        base_bytes = real_base_path.read_bytes()
        neutral_bytes = _composite_rgba_onto_studio_neutral(base_bytes)
        bare_bytes = _prepare_person_bare_legs_for_shorts(neutral_bytes, base_bytes)

        with Image.open(io.BytesIO(bare_bytes)) as bl_im:
            seg_res = _run_segformer_class_map(bl_im.convert("RGB"))
            assert seg_res is not None
            pm_bl, _ = seg_res
            ph = pm_bl.shape[0]
            assert float(np.isin(pm_bl[int(0.72 * ph) :, :], (5, 6)).mean()) <= 0.002

        base_a_768 = _decode_true_rgba_alpha(base_bytes, (768, 1024))
        assert base_a_768 is not None and base_a_768.shape == (1024, 768)
        with Image.open(io.BytesIO(neutral_bytes)) as n_im:
            clean_fit = np.asarray(
                ImageOps.fit(n_im.convert("RGB"), (768, 1024), method=Image.Resampling.LANCZOS, centering=(0.5, 0.5)),
                dtype=np.uint8,
            )
        base_dil8 = (
            cv2.dilate(
                (base_a_768 > 96).astype(np.uint8) * 255,
                cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (17, 17)),
            )
            > 0
        )
        core_sh = (
            cv2.erode(
                (base_a_768 > 200).astype(np.uint8) * 255,
                cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (29, 29)),
            )
            > 0
        )

        # Case 1 (#570/#577): Long-sleeve white shirt + white jeans + `+16px` VAE wall cloud -> 0 halo & 0 <1400px holes!
        fit_np = clean_fit.copy()
        cloud_ring = (
            cv2.dilate(
                (base_a_768 > 120).astype(np.uint8) * 255,
                cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (33, 33)),
            )
            > 0
        ) & ~(base_a_768 > 120)
        fit_np[int(0.08 * 1024) : int(0.34 * 1024), :][cloud_ring[int(0.08 * 1024) : int(0.34 * 1024), :]] = (
            232,
            230,
            226,
        )
        arm_band = base_a_768[int(0.24 * 1024) : int(0.47 * 1024), :] > 160
        fit_np[int(0.24 * 1024) : int(0.47 * 1024), :][arm_band] = (245, 244, 241)
        pants_band = base_a_768[int(0.48 * 1024) : int(0.86 * 1024), int(0.32 * 768) : int(0.68 * 768)] > 160
        fit_np[int(0.48 * 1024) : int(0.86 * 1024), int(0.32 * 768) : int(0.68 * 768)][pants_band] = (236, 236, 234)
        fit_np[int(0.62 * 1024) : int(0.80 * 1024), int(0.488 * 768) : int(0.512 * 768)] = STUDIO_NEUTRAL_BG_RGB
        buf_768 = io.BytesIO()
        Image.fromarray(fit_np, mode="RGB").save(buf_768, format="PNG")
        w768 = _extract_clean_studio_person_rgba_webp(buf_768.getvalue(), base_bytes)
        with Image.open(io.BytesIO(w768)) as im768:
            rgba768 = np.asarray(im768.convert("RGBA"), dtype=np.uint8)
        a768 = rgba768[:, :, 3]
        a_f = a768[:, :, None].astype(np.float32) / 255.0
        dark_comp = rgba768[:, :, :3].astype(np.float32) * a_f + np.array([20.0, 18.0, 16.0], dtype=np.float32)[None, None, :] * (1.0 - a_f)
        d_luma = 0.299 * dark_comp[:, :, 0] + 0.587 * dark_comp[:, :, 1] + 0.114 * dark_comp[:, :, 2]
        d_chroma = np.max(dark_comp, axis=2) - np.min(dark_comp, axis=2)
        assert int(((~base_dil8[: int(0.34 * 1024), :]) & (d_luma[: int(0.34 * 1024), :] > 202.0) & (d_chroma[: int(0.34 * 1024), :] <= 18.0)).sum()) == 0
        c_lbl, c_n = _ndi.label(a768[int(0.26 * 1024) : int(0.49 * 1024), int(0.31 * 768) : int(0.69 * 768)] < 128)
        if c_n > 0:
            assert [int(c) for c in np.bincount(c_lbl.ravel())[1:] if 0 < int(c) < 1400] == []

        # Case 2 (#577/#580): Narrower dark/raglan short-sleeve top -> 0 white shoulder/arm strips on `#141210`!
        raglan_np = clean_fit.copy()
        erode_narrow = (
            cv2.erode(
                (base_a_768 > 120).astype(np.uint8) * 255,
                cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (19, 19)),
            )
            > 0
        )
        exposed_wall_in_base = (base_a_768 > 120) & (~erode_narrow)
        raglan_np[int(0.11 * 1024) : int(0.48 * 1024), :][exposed_wall_in_base[int(0.11 * 1024) : int(0.48 * 1024), :]] = STUDIO_NEUTRAL_BG_RGB
        yy_g, xx_g = np.mgrid[0:1024, 0:768]
        raglan_np[erode_narrow & (yy_g >= int(0.15 * 1024)) & (yy_g <= int(0.42 * 1024)) & (xx_g >= int(0.39 * 768)) & (xx_g <= int(0.61 * 768))] = (236, 235, 232)
        raglan_np[erode_narrow & (yy_g >= int(0.14 * 1024)) & (yy_g <= int(0.29 * 1024)) & ((xx_g < int(0.39 * 768)) | (xx_g > int(0.61 * 768)))] = (32, 32, 34)
        buf_rag = io.BytesIO()
        Image.fromarray(raglan_np, mode="RGB").save(buf_rag, format="PNG")
        rag_rgba = np.asarray(Image.open(io.BytesIO(_extract_clean_studio_person_rgba_webp(buf_rag.getvalue(), base_bytes))).convert("RGBA"), dtype=np.uint8)
        rag_af = rag_rgba[:, :, 3:4].astype(np.float32) / 255.0
        rag_dark = rag_rgba[:, :, :3].astype(np.float32) * rag_af + np.array([20.0, 18.0, 16.0], dtype=np.float32)[None, None, :] * (1.0 - rag_af)
        rl = 0.299 * rag_dark[:, :, 0] + 0.587 * rag_dark[:, :, 1] + 0.114 * rag_dark[:, :, 2]
        rc = np.max(rag_dark, axis=2) - np.min(rag_dark, axis=2)
        outer_sh_arm_wall = exposed_wall_in_base & ((xx_g < int(0.37 * 768)) | (xx_g > int(0.63 * 768)))
        assert int((outer_sh_arm_wall[int(0.13 * 1024) : int(0.47 * 1024), :] & (rl[int(0.13 * 1024) : int(0.47 * 1024), :] > 202.0) & (rc[int(0.13 * 1024) : int(0.47 * 1024), :] <= 18.0)).sum()) == 0

        # Case 3 (#580 Bug A): Shaded cream tee, mint pastel shirt (`chroma~23`), AND 3/4 rolled cream jacket (`y_cuff=0.38*H`)
        # must NEVER get shoulder/chest gouged (`cov >= 0.92 >> 0.86`) or elbow severed (`0` empty arm rows)!
        q3_np = clean_fit.copy()
        q3_sleeve = (base_a_768 > 140) & (yy_g >= int(0.14 * 1024)) & (yy_g <= int(0.38 * 1024))
        q3_np[q3_sleeve] = (232, 228, 218)  # 3/4 rolled cream jacket ending at y=0.38*H above bare lower forearm!
        buf_q3 = io.BytesIO()
        Image.fromarray(q3_np, mode="RGB").save(buf_q3, format="PNG")
        q3_a = np.asarray(Image.open(io.BytesIO(_extract_clean_studio_person_rgba_webp(buf_q3.getvalue(), base_bytes))).convert("RGBA"), dtype=np.uint8)[:, :, 3]
        for x0_s, x1_s in ((210, 330), (438, 558)):
            ref_s = core_sh[145:250, x0_s:x1_s]
            assert float(((q3_a[145:250, x0_s:x1_s] > 120) & ref_s).sum()) / float(max(1, ref_s.sum())) >= 0.94
        for x0_f, x1_f in ((0.28, 0.39), (0.61, 0.72)):
            arm_rows = (q3_a[int(0.28 * 1024) : int(0.515 * 1024), int(x0_f * 768) : int(x1_f * 768)] > 80).sum(axis=1)
            assert int((arm_rows < 4).sum()) == 0

        # Case 4 (#585): Cream shorts (`4fe3d91be71c` `RGB ~242,240,235`), outer hand cuff blobs (`0e8eee62740c`),
        # and pearl-white blazer wrist guard (`c96d42ee7614` `s_pm == 4` never overwritten by `_restore_outerwear_exposed_wrists`)!
        from app.services.vton_priority_scheduler import _restore_outerwear_exposed_wrists

        cream_shorts_np = np.asarray(
            ImageOps.fit(Image.open(io.BytesIO(bare_bytes)).convert("RGB"), (768, 1024), method=Image.Resampling.LANCZOS, centering=(0.5, 0.5)),
            dtype=np.uint8,
        ).copy()
        sh_thigh = (
            (base_a_768 > 140)
            & (yy_g >= int(0.43 * 1024))
            & (yy_g <= int(0.575 * 1024))
            & (xx_g >= int(0.38 * 768))
            & (xx_g <= int(0.62 * 768))
            & (np.abs(xx_g - 384) >= 12)
        )
        cream_shorts_np[sh_thigh] = (242, 240, 235)
        # Add simulated pale cuff blob `(211, 189, 172)` outside both hands (`y=0.49..0.55*H`)
        hand_blob = (base_a_768 < 16) & (yy_g >= int(0.49 * 1024)) & (yy_g <= int(0.55 * 1024)) & ((xx_g < int(0.37 * 768)) | (xx_g > int(0.63 * 768)))
        cream_shorts_np[hand_blob] = (211, 189, 172)
        buf_cs = io.BytesIO()
        Image.fromarray(cream_shorts_np, mode="RGB").save(buf_cs, format="PNG")
        cs_a = np.asarray(Image.open(io.BytesIO(_extract_clean_studio_person_rgba_webp(buf_cs.getvalue(), base_bytes))).convert("RGBA"), dtype=np.uint8)[:, :, 3]
        # Cream shorts right & left thighs stay solid (`>= 0.95`, 0 thigh gouge!) while outer hand blobs are stripped (`0` blob, `<= 4` AA subpixels / 33564)!
        assert float((cs_a[sh_thigh] > 180).mean()) >= 0.95
        assert int((cs_a[hand_blob] > 80).sum()) <= 4

        # Pearl-white blazer sleeve (`RGB 232,231,228` classified as `Upper-clothes 4`) is NEVER stamped with brown wrist skin!
        pearl_jacket = clean_fit.copy()
        pearl_sleeve = (base_a_768 > 140) & (yy_g >= int(0.15 * 1024)) & (yy_g <= int(0.48 * 1024))
        pearl_jacket[pearl_sleeve] = (232, 231, 228)
        buf_pj = io.BytesIO()
        Image.fromarray(pearl_jacket, mode="RGB").save(buf_pj, format="PNG")
        healed_pj = _restore_outerwear_exposed_wrists(buf_pj.getvalue(), base_bytes)
        pj_out = np.asarray(Image.open(io.BytesIO(healed_pj)).convert("RGB"), dtype=np.float32)
        forearm_probe = (base_a_768 > 180) & (yy_g >= int(0.37 * 1024)) & (yy_g <= int(0.45 * 1024)) & (xx_g > int(0.62 * 768))
        assert float(np.median(pj_out[forearm_probe][:, 0] - pj_out[forearm_probe][:, 2])) <= 10.0

        # Case 5 (#592): Wide overhanging striped short-sleeve (`f0a371a9f442` `+20px` beyond `base_alpha` -> 0 detached islands!)
        # AND pearl-grey blazer (`ch_med~216`) over narrower grey trousers (`hip_wall_strip -> 0 px`!).
        wide_stripe = clean_fit.copy()
        wide_slv = (
            cv2.dilate(
                ((base_a_768 > 140) & (yy_g >= int(0.14 * 1024)) & (yy_g <= int(0.285 * 1024))).astype(np.uint8) * 255,
                cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (39, 39)),
            )
            > 0
        )
        wide_stripe[wide_slv] = np.where(((xx_g // 6) % 2 == 0)[:, :, None], np.array([242, 241, 238], dtype=np.uint8), np.array([152, 168, 186], dtype=np.uint8))[wide_slv]
        buf_ws = io.BytesIO()
        Image.fromarray(wide_stripe, mode="RGB").save(buf_ws, format="PNG")
        ws_a = np.asarray(Image.open(io.BytesIO(_extract_clean_studio_person_rgba_webp(buf_ws.getvalue(), base_bytes))).convert("RGBA"), dtype=np.uint8)[:, :, 3]
        ws_lbl, ws_n = _ndi.label(ws_a > 24)
        assert ws_n == 1  # Zero detached stripe crumbs/islands!
        overhang_core = cv2.erode(wide_slv.astype(np.uint8) * 255, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (11, 11))) > 0
        assert float((ws_a[overhang_core] > 140).mean()) >= 0.92

        grey_suit = clean_fit.copy()
        grey_suit[(base_a_768 > 140) & (yy_g >= int(0.14 * 1024)) & (yy_g <= int(0.46 * 1024))] = (216, 216, 218)
        narrow_pants = (base_a_768 > 140) & (yy_g >= int(0.44 * 1024)) & (yy_g <= int(0.86 * 1024)) & (xx_g >= int(0.402 * 768)) & (xx_g <= int(0.598 * 768))
        grey_suit[narrow_pants] = (128, 132, 140)
        hip_wall_exposed = (base_a_768 > 140) & (yy_g >= int(0.49 * 1024)) & (yy_g <= int(0.575 * 1024)) & (((xx_g >= int(0.375 * 768)) & (xx_g < int(0.402 * 768))) | ((xx_g > int(0.598 * 768)) & (xx_g <= int(0.625 * 768))))
        grey_suit[hip_wall_exposed] = STUDIO_NEUTRAL_BG_RGB
        buf_gs = io.BytesIO()
        Image.fromarray(grey_suit, mode="RGB").save(buf_gs, format="PNG")
        gs_rgba = np.asarray(Image.open(io.BytesIO(_extract_clean_studio_person_rgba_webp(buf_gs.getvalue(), base_bytes))).convert("RGBA"), dtype=np.uint8)
        assert int((gs_rgba[:, :, 3][hip_wall_exposed] > 80).sum()) == 0

        # Case 6 (#596): Pearl/light-grey blazer (`ch_med~217`) with sunlit blown-out right shoulder/arm (`RGB 243,242,239`
        # where SegFormer-B2 drops out) MUST recover round shoulder crowns (`covL, covR >= 0.90` in `y=138..195`) & right sleeve!
        from app.services.vton_priority_scheduler import _build_tailored_sleeve_base_mask

        sunlit_blazer = grey_suit.copy()
        tailored_768 = _build_tailored_sleeve_base_mask(base_a_768)
        eroded_t13 = cv2.erode(tailored_768.astype(np.uint8) * 255, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (13, 13))) > 0
        sunlit_right = tailored_768 & (yy_g >= int(0.13 * 1024)) & (yy_g <= int(0.455 * 1024)) & (xx_g > int(0.58 * 768))
        sunlit_blazer[sunlit_right] = (243, 242, 239)
        buf_sb = io.BytesIO()
        Image.fromarray(sunlit_blazer, mode="RGB").save(buf_sb, format="PNG")
        sb_a = np.asarray(Image.open(io.BytesIO(_extract_clean_studio_person_rgba_webp(buf_sb.getvalue(), base_bytes))).convert("RGBA"), dtype=np.uint8)[:, :, 3]
        for sh_cond in ((xx_g < 384), (xx_g > 384)):
            sh_ref = eroded_t13 & (yy_g >= 138) & (yy_g <= 195) & sh_cond
            assert float((sb_a[sh_ref] > 140).mean()) >= 0.90
        r_arm_ref = eroded_t13 & (yy_g >= int(0.22 * 1024)) & (yy_g <= int(0.44 * 1024)) & (xx_g > int(0.60 * 768))
        assert float((sb_a[r_arm_ref] > 140).mean()) >= 0.90
