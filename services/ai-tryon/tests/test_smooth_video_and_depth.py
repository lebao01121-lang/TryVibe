from __future__ import annotations

import base64
import io
import platform
import struct
import sys
import zlib
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import numpy as np
import pytest
from PIL import Image, ImageDraw

from app.api.tryon_v1 import clear_local_worker_health_cache
from app.config import (
    DEFAULT_DEPTH_ANYTHING_ONNX_PATH,
    DEFAULT_SEGFORMER_B0_ONNX_PATH,
    REPO_ROOT,
    Settings,
)
from app.main import create_app
from app.providers.auto_provider import CompositeVtonRouter
from app.providers.base import (
    GENERATIVE_VTON_BADGE,
    LocalVtonWorkerOfflineError,
    TryOnGenerationRequest,
    TryOnGenerationResult,
)
from app.providers.photometric_inpaint_provider import (
    _run_segformer_b0_class_map,
    create_ort_session_with_fallback,
    resolve_onnx_providers,
)
from app.workers.consumer import TryOnWorkerConsumer
from tests.conftest import (
    FakeMinioStorageClient,
    make_synthetic_garment_rgba_bytes,
    make_synthetic_portrait_bytes,
)


def _decode_data_url_image(data_url: str) -> Image.Image:
    assert data_url.startswith("data:image/"), f"Expected data:image/..., got {data_url[:48]}"
    _, _, b64 = data_url.partition(",")
    return Image.open(io.BytesIO(base64.b64decode(b64)))


def _make_png_pixel_bomb(width: int = 9000, height: int = 9000) -> bytes:
    """Tiny valid PNG header advertising 81M pixels to verify SEC-COM-05 header-only OOM guard."""
    sig = b"\x89PNG\r\n\x1a\n"

    def _chunk(ctype: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(ctype + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + ctype + data + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    idat = zlib.compress(b"\x00" * 16)
    return sig + _chunk(b"IHDR", ihdr) + _chunk(b"IDAT", idat) + _chunk(b"IEND", b"")


def _make_realistic_portrait_bytes() -> bytes:
    """Create a rich studio portrait with clear foreground/background depth cues & garment region."""
    w, h = 576, 768
    img = Image.new("RGB", (w, h), (234, 228, 218))
    draw = ImageDraw.Draw(img)
    # Studio gradient backdrop + soft architectural floor horizon
    for y in range(h):
        shade = int(238 - 32 * (y / float(h)))
        draw.line([(0, y), (w, y)], fill=(shade, shade - 4, shade - 10))
    draw.rectangle([0, int(h * 0.78), w, h], fill=(176, 165, 152))

    # Hair & head
    draw.ellipse([214, 52, 362, 224], fill=(42, 30, 24))
    draw.ellipse([228, 76, 348, 218], fill=(224, 184, 158))
    draw.rectangle([266, 206, 310, 258], fill=(214, 174, 148))

    # Shoulders & rich burgundy silk blouse (upper garment)
    draw.polygon(
        [(168, 254), (408, 254), (446, 510), (130, 510)],
        fill=(118, 28, 42),
    )
    # Vertical fabric shading folds for realistic 3D depth cues
    for offset, tone in ((-60, 96), (-20, 134), (25, 142), (65, 92)):
        draw.rectangle(
            [288 + offset, 268, 306 + offset, 505],
            fill=(tone, 24, 38),
        )
    # Arms
    draw.rectangle([126, 268, 170, 535], fill=(216, 176, 150))
    draw.rectangle([406, 268, 450, 535], fill=(216, 176, 150))
    # Tailored charcoal trousers (lower garment)
    draw.polygon([(176, 510), (400, 510), (416, 756), (160, 756)], fill=(44, 48, 56))
    draw.line([(288, 550), (288, 756)], fill=(28, 30, 36), width=4)

    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _build_app(
    *,
    tmp_path: Path,
    isolated_db: Any,
    memory_cache_quota: Any,
    fake_minio: FakeMinioStorageClient,
    macos_cpu_engine: str = "enabled",
    local_vton_endpoint: str = "http://127.0.0.1:4019",
) -> Any:
    clear_local_worker_health_cache()
    settings = Settings(
        _env_file=None,
        tryon_enable_background_purge=False,
        tryon_engine_strategy="self_hosted",
        tryon_macos_cpu_engine=macos_cpu_engine,
        tryon_allow_zerogpu_fallback=False,
        local_vton_endpoint=local_vton_endpoint,
        local_vton_worker_secret="secret-smooth-depth-test",
        tryon_tmp_dir=str(tmp_path / "tmp"),
        gradio_temp_dir=str(tmp_path / "gradio-tmp"),
    )
    app = create_app(settings=settings)
    app.state.db = isolated_db
    app.state.minio = fake_minio
    app.state.cache_quota = memory_cache_quota
    app.state.worker_consumer = TryOnWorkerConsumer(
        rabbitmq_url="amqp://guest:guest@127.0.0.1:1",
        provider=app.state.provider,
        cache_quota=memory_cache_quota,
        db=isolated_db,
        minio=fake_minio,  # type: ignore[arg-type]
    )
    return app


class TestCoreMlOnnxAndMpsConfig:
    def test_config_paths_coreml_flag_and_mps_timeout_floor(self, tmp_path: Path) -> None:
        assert DEFAULT_SEGFORMER_B0_ONNX_PATH.name == "segformer_b0_clothes.onnx"
        assert DEFAULT_DEPTH_ANYTHING_ONNX_PATH.name == "depth_anything_v2_vits.onnx"

        cfg = Settings(
            _env_file=None,
            local_vton_endpoint="http://127.0.0.1:4019",
            local_vton_timeout_seconds=120.0,
            tryon_total_timeout_seconds=130.0,
            tryon_tmp_dir=str(tmp_path / "tmp"),
            gradio_temp_dir=str(tmp_path / "gradio-tmp"),
        )
        assert cfg.tryon_onnx_use_coreml is True
        assert cfg.resolved_segformer_b0_onnx_path.name == "segformer_b0_clothes.onnx"
        assert cfg.resolved_depth_anything_onnx_path.name == "depth_anything_v2_vits.onnx"
        # Floor enforces >= 150s for MPS/CUDA CatVTON diffusion worker
        assert cfg.local_vton_timeout_seconds >= 150.0
        assert cfg.tryon_total_timeout_seconds >= 165.0

    def test_resolve_onnx_providers_and_fallback_plus_segformer_b0(self) -> None:
        assert resolve_onnx_providers(use_coreml=False) == ["CPUExecutionProvider"]
        providers = resolve_onnx_providers(use_coreml=True)
        if sys.platform == "darwin" and platform.machine().lower() in ("arm64", "aarch64"):
            assert providers == ["CoreMLExecutionProvider", "CPUExecutionProvider"]
        else:
            assert providers == ["CPUExecutionProvider"]

        # Verify fallback to CPUExecutionProvider if CoreML InferenceSession throws
        fake_sess = MagicMock()
        fake_sess.get_providers.return_value = ["CPUExecutionProvider"]
        calls: list[list[str]] = []

        def _fake_session(_path: str, *, sess_options: Any = None, providers: list[str] | None = None) -> Any:
            del sess_options
            calls.append(list(providers or []))
            if providers and providers[0] == "CoreMLExecutionProvider":
                raise RuntimeError("Simulated CoreML graph init failure")
            return fake_sess

        with (
            patch("app.providers.photometric_inpaint_provider.resolve_onnx_providers", return_value=["CoreMLExecutionProvider", "CPUExecutionProvider"]),
            patch("onnxruntime.InferenceSession", side_effect=_fake_session),
        ):
            sess, active = create_ort_session_with_fallback(DEFAULT_SEGFORMER_B0_ONNX_PATH, use_coreml=True)
        assert sess is fake_sess
        assert active == ["CPUExecutionProvider"]
        assert calls == [
            ["CoreMLExecutionProvider", "CPUExecutionProvider"],
            ["CPUExecutionProvider"],
        ]

        # Real SegFormer-B0 ONNX inference check (14 MB model on disk)
        assert DEFAULT_SEGFORMER_B0_ONNX_PATH.is_file(), "Expected segformer_b0_clothes.onnx on disk"
        pil_img = Image.open(io.BytesIO(_make_realistic_portrait_bytes())).convert("RGB")
        seg_out = _run_segformer_b0_class_map(pil_img)
        assert seg_out is not None
        cls_map, num_classes = seg_out
        assert num_classes == 8
        assert cls_map.shape == (pil_img.height, pil_img.width)

    async def test_composite_router_prioritizes_catvton_mps_4019_with_generous_timeout(
        self,
    ) -> None:
        """
        Verify CatVTON MPS Priority:
        When :4019 is online & ready, CompositeVtonRouter routes HD jobs directly to :4019
        with timeout >= 150s and NEVER invokes in-process CPU fallback; falls back cleanly
        ONLY when :4019 is unreachable or weightsReady=False.
        """
        received_timeouts: list[float] = []
        fake_webp = io.BytesIO()
        Image.new("RGB", (768, 1024), (120, 90, 80)).save(fake_webp, format="WEBP")
        fake_webp_bytes = fake_webp.getvalue()

        local_gpu_mock = MagicMock()
        local_gpu_mock.endpoint_url = "http://127.0.0.1:4019"

        async def _mps_synthesize(req: TryOnGenerationRequest) -> TryOnGenerationResult:
            received_timeouts.append(float(req.timeout_seconds or 0.0))
            return TryOnGenerationResult(
                result_bytes=fake_webp_bytes,
                content_type="image/webp",
                provider_used="SELF_HOSTED_CATVTON_LOCAL",
                provider_type="LOCAL_GPU_VTON",
                provider_badge=GENERATIVE_VTON_BADGE,
                latency_ms=4200,
                width=768,
                height=1024,
            )

        local_gpu_mock.synthesize = AsyncMock(side_effect=_mps_synthesize)
        router = CompositeVtonRouter(
            local_gpu_provider=local_gpu_mock,
            engine_strategy="self_hosted",
            allow_in_process_cpu_engine=True,
            total_timeout_seconds=165.0,
        )
        router._synthesize_in_process_cpu_engine = AsyncMock(  # type: ignore[method-assign]
            side_effect=AssertionError("CPU fallback MUST NOT run when :4019 CatVTON MPS succeeds!")
        )

        req = TryOnGenerationRequest(
            person_bytes=make_synthetic_portrait_bytes(),
            garment_bytes=make_synthetic_garment_rgba_bytes(),
            cloth_type="upper",
        )
        res = await router.synthesize(req)
        assert res.provider_used == "SELF_HOSTED_CATVTON_LOCAL"
        assert res.provider_type == "LOCAL_GPU_VTON"
        assert len(received_timeouts) == 1
        assert received_timeouts[0] >= 150.0

        # Now simulate :4019 weightsReady=False -> falls back to :4009 in-process ONNX CPU!
        local_gpu_mock.synthesize = AsyncMock(
            side_effect=LocalVtonWorkerOfflineError(
                "Weights missing",
                code="LOCAL_VTON_WEIGHTS_NOT_INSTALLED",
                status_code=503,
            )
        )
        cpu_fallback_result = TryOnGenerationResult(
            result_bytes=fake_webp_bytes,
            content_type="image/webp",
            provider_used="PHOTOMETRIC_INPAINT",
            provider_type="PHOTOMETRIC_INPAINT",
            provider_badge="✦ Thử Ảnh Chuẩn HD",
            latency_ms=350,
            width=768,
            height=1024,
        )
        router._synthesize_in_process_cpu_engine = AsyncMock(return_value=cpu_fallback_result)  # type: ignore[method-assign]
        res_fallback = await router.synthesize(req)
        assert res_fallback.provider_used == "PHOTOMETRIC_INPAINT"
        assert router._synthesize_in_process_cpu_engine.await_count == 1


class TestSmoothVideoDepthAndRigEndpoints:
    async def test_capabilities_exposes_smooth_mirror_depth3d_and_mps_device_backend(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        app = _build_app(
            tmp_path=tmp_path,
            isolated_db=isolated_db,
            memory_cache_quota=memory_cache_quota,
            fake_minio=fake_minio,
        )

        mps_health = MagicMock()
        mps_health.status_code = 200
        mps_health.content = b"{}"
        mps_health.json.return_value = {
            "ok": True,
            "weightsReady": True,
            "motionReelReady": True,
            "loraLoaded": False,
            "mpsAvailable": True,
            "cudaAvailable": False,
            "deviceBackend": "mps",
            "vramFreeMb": 4096,
            "gpuName": "Apple Silicon MPS (arm64 Unified Memory)",
        }
        mock_client = AsyncMock()
        mock_client.get = AsyncMock(return_value=mps_health)
        mock_cm = AsyncMock()
        mock_cm.__aenter__.return_value = mock_client

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            clear_local_worker_health_cache()
            with patch("app.api.tryon_v1.httpx.AsyncClient", return_value=mock_cm):
                r_mps = await client.get("/v1/tryon/capabilities")
            assert r_mps.status_code == 200
            caps_mps = r_mps.json()
            assert caps_mps["smoothLiveMirror60Fps"] is True
            assert caps_mps["depth3dVideoReady"] is True
            assert caps_mps["deviceBackend"] == "mps"
            assert caps_mps["gpuName"] == "Apple Silicon MPS (arm64 Unified Memory)"
            assert caps_mps["activeProviders"] == ["SELF_HOSTED_CATVTON_LOCAL"]
            assert caps_mps["inProcessCpuEngine"] is False

            # Offline :4019 -> falls back to cpu backend while keeping 60 FPS & Depth 3D ready
            mock_client.get = AsyncMock(side_effect=httpx.ConnectError("offline"))
            clear_local_worker_health_cache()
            with patch("app.api.tryon_v1.httpx.AsyncClient", return_value=mock_cm):
                r_cpu = await client.get("/v1/tryon/capabilities")
            assert r_cpu.status_code == 200
            caps_cpu = r_cpu.json()
            assert caps_cpu["smoothLiveMirror60Fps"] is True
            assert caps_cpu["depth3dVideoReady"] is True
            assert caps_cpu["deviceBackend"] == "cpu"
            assert caps_cpu["inProcessCpuEngine"] is True

    async def test_live_garment_rig_single_multilayer_zorder_and_security_guards(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        app = _build_app(
            tmp_path=tmp_path,
            isolated_db=isolated_db,
            memory_cache_quota=memory_cache_quota,
            fake_minio=fake_minio,
        )

        seed_shirt = (
            REPO_ROOT
            / ".local-minio"
            / "atelier-garments"
            / "seed"
            / "ao-so-mi-lua-to-tam-bao-loc-flat-3x4.webp"
        )
        shirt_bytes = (
            seed_shirt.read_bytes()
            if seed_shirt.is_file()
            else make_synthetic_garment_rgba_bytes()
        )
        fake_minio.seed_object(
            "seed/ao-so-mi-bao-loc.webp",
            shirt_bytes,
            bucket="atelier-garments",
            content_type="image/webp",
        )
        garment_png_b64 = (
            "data:image/png;base64,"
            + base64.b64encode(make_synthetic_garment_rgba_bytes()).decode("ascii")
        )
        ambient_b64 = (
            "data:image/png;base64,"
            + base64.b64encode(make_synthetic_portrait_bytes()).decode("ascii")
        )
        bomb_b64 = (
            "data:image/png;base64,"
            + base64.b64encode(_make_png_pixel_bomb(9000, 9000)).decode("ascii")
        )
        initial_minio_count = len(fake_minio.objects)

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            # 1. Single garment via /storage/atelier-garments/...
            r_single = await client.post(
                "/v1/tryon/live-garment-rig",
                json={
                    "garments": [
                        {
                            "productId": "prod-shirt",
                            "variantId": "var-ivory",
                            "name": "Áo Sơ Mi Nam Oxford",
                            "slot": "upper",
                            "garmentImageUrl": "/storage/atelier-garments/seed/ao-so-mi-bao-loc.webp",
                        }
                    ]
                },
            )
            assert r_single.status_code == 200
            single = r_single.json()
            assert single["ok"] is True
            assert single["zeroPiiRamOnly"] is True
            assert single["engine"] in ("SELF_HOSTED_COREML_RIG", "SELF_HOSTED_CPU_RIG")
            assert single["latencyMs"] >= 1
            assert len(single["layers"]) == 1
            layer = single["layers"][0]
            assert single["primaryRig"] == layer
            assert layer["productId"] == "prod-shirt"
            assert layer["variantId"] == "var-ivory"
            assert layer["slot"] == "upper"
            assert layer["zOrder"] == 3
            assert layer["meshGrid"] == {"cols": 10, "rows": 14}
            assert layer["sleeveStyle"] in ("sleeveless", "short_sleeve", "long_sleeve")
            assert 0.0 <= layer["luminanceMean"] <= 255.0

            rig = layer["anchorRig"]
            for key in (
                "shoulderLeft",
                "shoulderRight",
                "hipLeft",
                "hipRight",
                "neckCenter",
                "sleeveLeftTip",
                "sleeveRightTip",
            ):
                assert 0.0 <= rig[key]["x"] <= 1.0
                assert 0.0 <= rig[key]["y"] <= 1.0
            assert rig["shoulderLeft"]["x"] < rig["shoulderRight"]["x"]
            assert rig["garmentBounds"]["x0"] < rig["garmentBounds"]["x1"]
            assert rig["garmentBounds"]["y0"] < rig["garmentBounds"]["y1"]

            with _decode_data_url_image(layer["garmentRgbaDataUrl"]) as cutout_im:
                assert cutout_im.mode == "RGBA"
                assert cutout_im.size == (768, 1024)
                assert len(cutout_im.getexif()) == 0

            # 2. Multi-layer out-of-order -> strictly Z-sorted (lower: 1 -> upper: 3 -> outerwear: 4)
            r_multi = await client.post(
                "/v1/tryon/live-garment-rig",
                json={
                    "ambientFrameBase64": ambient_b64,
                    "privacyConsent": True,
                    "garments": [
                        {
                            "productId": "prod-coat",
                            "slot": "outerwear",
                            "name": "Áo Khoác Tweed",
                            "garmentRgbaDataUrl": garment_png_b64,
                        },
                        {
                            "productId": "prod-shirt",
                            "slot": "upper",
                            "name": "Áo Sơ Mi Lụa",
                            "garmentImageUrl": "/storage/atelier-garments/seed/ao-so-mi-bao-loc.webp",
                        },
                        {
                            "productId": "prod-pants",
                            "slot": "lower",
                            "name": "Quần Tây Ống Suông",
                            "garmentBase64": garment_png_b64,
                        },
                    ],
                },
            )
            assert r_multi.status_code == 200
            multi = r_multi.json()
            assert [l["slot"] for l in multi["layers"]] == ["lower", "upper", "outerwear"]
            assert [l["zOrder"] for l in multi["layers"]] == [1, 3, 4]
            assert multi["primaryRig"]["slot"] == "lower"
            assert "ambientTint" in multi
            assert 0.0 <= multi["ambientTint"]["luminanceMean"] <= 255.0

            # 3. SSRF metadata IP -> 400 SSRF_URL_BLOCKED
            r_ssrf = await client.post(
                "/v1/tryon/live-garment-rig",
                json={
                    "garments": [
                        {
                            "productId": "evil",
                            "slot": "upper",
                            "garmentImageUrl": "http://169.254.169.254/latest/meta-data/",
                        }
                    ]
                },
            )
            assert r_ssrf.status_code == 400
            assert r_ssrf.json()["error"]["code"] == "SSRF_URL_BLOCKED"

            # 4. Private MinIO bucket -> 403 FORBIDDEN_MINIO_BUCKET
            r_priv = await client.post(
                "/v1/tryon/live-garment-rig",
                json={
                    "garments": [
                        {
                            "productId": "evil-priv",
                            "slot": "upper",
                            "garmentImageUrl": "/storage/atelier-private-tryon/uploads/victim.webp",
                        }
                    ]
                },
            )
            assert r_priv.status_code == 403
            assert r_priv.json()["error"]["code"] == "FORBIDDEN_MINIO_BUCKET"

            # 5. SEC-COM-05 9000x9000 PNG pixel bomb -> 400 INVALID_IMAGE_MAGIC_BYTES
            r_bomb = await client.post(
                "/v1/tryon/live-garment-rig",
                json={
                    "garments": [
                        {
                            "productId": "bomb",
                            "slot": "upper",
                            "garmentBase64": bomb_b64,
                        }
                    ]
                },
            )
            assert r_bomb.status_code == 400
            assert r_bomb.json()["error"]["code"] == "INVALID_IMAGE_MAGIC_BYTES"

        # Zero-PII RAM-only: 0 objects written to MinIO
        assert len(fake_minio.objects) == initial_minio_count

    async def test_live_garment_rig_url_in_rgba_field_and_tall_narrow_dress_bodice_anchors(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        """
        Regression tests for Bug #1, #2 & #3:
          (a) `live-garment-rig` succeeds (200 OK) when `garmentRgbaDataUrl` contains a
              `/storage/atelier-public/...` URL instead of `data:image/...` (and still blocks SSRF).
          (b) A tall narrow dress RGBA (`384x825` centered on `768x1024`, with narrower `192` px
              upper bodice and wider `384` px flared lower skirt) produces tight `garmentBounds`,
              `shoulderLeft/Right` matching the actual opaque bodice shoulders, and `sleeveless` style.
        """
        from app.services.depth_and_rig_engine import (
            _compute_anchor_rig_from_canvas_alpha,
            _infer_rig_sleeve_style,
        )

        # Build synthetic 768x1024 RGBA tall narrow cowl-neck dress (384x825 centered: x in [192, 576), y in [100, 925))
        canvas_w, canvas_h = 768, 1024
        dress_rgba = np.zeros((canvas_h, canvas_w, 4), dtype=np.uint8)
        y_top, dress_h = 100, 825
        for dy in range(dress_h):
            y = y_top + dy
            frac = dy / float(dress_h - 1)
            if frac <= 0.36:
                # Fitted upper bodice: 192 px wide centered -> x in [288, 480) => [0.375, 0.625]
                half_w = 96
            else:
                # Smoothly flares from 192 px waist out to 384 px A-line skirt hem -> x in [192, 576) => [0.25, 0.75]
                t = min(1.0, (frac - 0.36) / 0.44)
                half_w = int(round(96 + t * (192 - 96)))
            cx = canvas_w // 2
            dress_rgba[y, cx - half_w : cx + half_w] = (148, 26, 44, 255)
            # Cowl/V neckline dip in center top 10% (straps remain opaque at [288..332] and [436..480])
            if frac < 0.10:
                dip_half = int(round(44 * (1.0 - frac / 0.10)))
                if dip_half > 0:
                    dress_rgba[y, cx - dip_half : cx + dip_half, 3] = 0

        alpha_ch = dress_rgba[:, :, 3]
        direct_rig = _compute_anchor_rig_from_canvas_alpha(alpha_ch, "onePiece")
        bounds = direct_rig["garmentBounds"]
        assert bounds["x0"] == pytest.approx(192 / 768.0, abs=0.005)
        assert bounds["x1"] == pytest.approx(576 / 768.0, abs=0.005)
        assert bounds["y0"] == pytest.approx(100 / 1024.0, abs=0.005)
        assert bounds["y1"] == pytest.approx(925 / 1024.0, abs=0.005)

        # Shoulders match actual 192px bodice [0.375, 0.625], NOT 384px skirt [0.25, 0.75] or full canvas!
        assert direct_rig["shoulderLeft"]["x"] == pytest.approx(0.375, abs=0.015)
        assert direct_rig["shoulderRight"]["x"] == pytest.approx(0.625, abs=0.015)
        assert direct_rig["shoulderLeft"]["y"] == pytest.approx(
            (100 + 0.14 * 825) / 1024.0,
            abs=0.02,
        )
        # Collar anchor stays at top collar (~2..6% down opaque height), NOT dropping into V-neck dip
        assert direct_rig["neckCenter"]["x"] == pytest.approx(0.5, abs=0.015)
        assert direct_rig["neckCenter"]["y"] < 0.15
        # Hip/hem band (55..85% down opaque height) captures wider flared skirt
        assert direct_rig["hipLeft"]["x"] <= 0.29
        assert direct_rig["hipRight"]["x"] >= 0.71
        assert _infer_rig_sleeve_style(alpha_ch >= 48, "onePiece") == "sleeveless"

        # Verify long-sleeve tall dress (with hanging sleeves in upper 10..42% separated by armpit gaps) -> long_sleeve
        ls_mask = (alpha_ch >= 48).copy()
        ls_mask[y_top + int(825 * 0.11) : y_top + int(825 * 0.41), 220:268] = True
        ls_mask[y_top + int(825 * 0.11) : y_top + int(825 * 0.41), 500:548] = True
        assert _infer_rig_sleeve_style(ls_mask, "onePiece") == "long_sleeve"

        # End-to-end HTTP test: pass `/storage/atelier-public/...` inside `garmentRgbaDataUrl` (Bug #1)
        dress_buf = io.BytesIO()
        Image.fromarray(dress_rgba, mode="RGBA").save(dress_buf, format="WEBP")
        app = _build_app(
            tmp_path=tmp_path,
            isolated_db=isolated_db,
            memory_cache_quota=memory_cache_quota,
            fake_minio=fake_minio,
        )
        fake_minio.seed_object(
            "seed/ao-blazer-linen-dang-suong-flat-preview.webp",
            dress_buf.getvalue(),
            bucket="atelier-public",
            content_type="image/webp",
        )

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            r_dress = await client.post(
                "/v1/tryon/live-garment-rig",
                json={
                    "garments": [
                        {
                            "productId": "prod-satin-dress",
                            "variantId": "var-ruby",
                            "name": "Đầm Dự Tiệc Lụa Satin Cổ Đổ",
                            "slot": "onePiece",
                            "garmentRgbaDataUrl": "/storage/atelier-public/seed/ao-blazer-linen-dang-suong-flat-preview.webp",
                        }
                    ]
                },
            )
            assert r_dress.status_code == 200
            dress_payload = r_dress.json()
            assert dress_payload["ok"] is True
            layer = dress_payload["layers"][0]
            assert layer["slot"] == "onePiece"
            assert layer["sleeveStyle"] == "sleeveless"
            rig = layer["anchorRig"]
            sh_span = rig["shoulderRight"]["x"] - rig["shoulderLeft"]["x"]
            hip_span = rig["hipRight"]["x"] - rig["hipLeft"]["x"]
            gb_span = rig["garmentBounds"]["x1"] - rig["garmentBounds"]["x0"]
            assert 0.22 <= sh_span <= 0.31
            assert sh_span < hip_span * 0.65
            assert gb_span < 0.62

            # SSRF URL placed in garmentRgbaDataUrl is still strictly blocked with 400 SSRF_URL_BLOCKED
            r_ssrf_inline = await client.post(
                "/v1/tryon/live-garment-rig",
                json={
                    "garments": [
                        {
                            "productId": "evil-inline",
                            "slot": "onePiece",
                            "garmentRgbaDataUrl": "http://169.254.169.254/latest/meta-data/",
                        }
                    ]
                },
            )
            assert r_ssrf_inline.status_code == 400
            assert r_ssrf_inline.json()["error"]["code"] == "SSRF_URL_BLOCKED"

    async def test_depth_map_real_depth_anything_v2_and_worker_forwarding_and_pixel_cap(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        assert DEFAULT_DEPTH_ANYTHING_ONNX_PATH.is_file(), (
            "Expected depth_anything_v2_vits.onnx on disk"
        )
        app = _build_app(
            tmp_path=tmp_path,
            isolated_db=isolated_db,
            memory_cache_quota=memory_cache_quota,
            fake_minio=fake_minio,
        )
        portrait_b64 = (
            "data:image/png;base64,"
            + base64.b64encode(_make_realistic_portrait_bytes()).decode("ascii")
        )
        bomb_b64 = (
            "data:image/png;base64,"
            + base64.b64encode(_make_png_pixel_bomb(9000, 9000)).decode("ascii")
        )

        offline_client = AsyncMock()
        offline_client.get = AsyncMock(side_effect=httpx.ConnectError("offline"))
        offline_cm = AsyncMock()
        offline_cm.__aenter__.return_value = offline_client

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            # 1. Direct :4009 real Depth-Anything-V2 ONNX + SegFormer-B2 cloth/person mask
            clear_local_worker_health_cache()
            with patch("app.api.tryon_v1.httpx.AsyncClient", return_value=offline_cm):
                r_depth = await client.post(
                    "/v1/tryon/depth-map",
                    json={"imageBase64": portrait_b64, "clothType": "upper"},
                )
            assert r_depth.status_code == 200
            dm = r_depth.json()
            assert dm["ok"] is True
            assert dm["width"] == 384
            assert dm["height"] == 512
            assert dm["depthBackend"] == "depth_anything_v2_onnx"
            assert dm["zeroPiiRamOnly"] is True
            assert dm["latencyMs"] >= 1

            with _decode_data_url_image(dm["depthMapDataUrl"]) as depth_im:
                assert depth_im.size == (384, 512)
                assert depth_im.mode == "L"
                assert len(depth_im.getexif()) == 0
                depth_arr = np.asarray(depth_im, dtype=np.float32)
                assert float(depth_arr.std()) > 10.0

            with _decode_data_url_image(dm["clothMaskDataUrl"]) as cloth_im:
                assert cloth_im.size == (384, 512)
                assert cloth_im.mode == "L"
                assert len(cloth_im.getexif()) == 0
                cloth_arr = np.asarray(cloth_im, dtype=np.uint8)
                assert int(cloth_arr.max()) > 0
                # Top-head/face center stays locked at 0 so facial contours never warp
                assert int(cloth_arr[85:115, 175:210].max()) == 0

            with _decode_data_url_image(dm["personMaskDataUrl"]) as person_im:
                assert person_im.size == (384, 512)
                assert person_im.mode == "L"
                assert len(person_im.getexif()) == 0
                assert int(np.asarray(person_im, dtype=np.uint8).max()) > 128

            # 2. Forward to :4019/v1/tryon/depth-map when :4019 is online
            forwarded: list[dict[str, Any]] = []

            async def _mock_get(url: str, **kwargs: Any) -> Any:
                del url, kwargs
                resp = MagicMock(status_code=200, content=b"{}")
                resp.json.return_value = {"ok": True, "weightsReady": True, "deviceBackend": "mps"}
                return resp

            async def _mock_post(url: str, *, json: dict[str, Any], headers: dict[str, str]) -> Any:
                forwarded.append({"url": url, "json": json, "headers": headers})
                resp = MagicMock(status_code=200, content=b"{}")
                resp.json.return_value = {
                    "ok": True,
                    "depthMapDataUrl": dm["depthMapDataUrl"],
                    "clothMaskDataUrl": dm["clothMaskDataUrl"],
                    "personMaskDataUrl": dm["personMaskDataUrl"],
                    "width": 384,
                    "height": 512,
                    "depthBackend": "depth_anything_v2_onnx",
                    "latencyMs": 180,
                    "zeroPiiRamOnly": True,
                }
                return resp

            online_client = AsyncMock()
            online_client.get = AsyncMock(side_effect=_mock_get)
            online_client.post = AsyncMock(side_effect=_mock_post)
            online_cm = AsyncMock()
            online_cm.__aenter__.return_value = online_client

            clear_local_worker_health_cache()
            with patch("app.api.tryon_v1.httpx.AsyncClient", return_value=online_cm):
                r_fwd = await client.post(
                    "/v1/tryon/depth-map",
                    json={"imageDataUrl": portrait_b64, "clothType": "upper"},
                )
            assert r_fwd.status_code == 200
            assert len(forwarded) == 1
            assert forwarded[0]["url"] == "http://127.0.0.1:4019/v1/tryon/depth-map"
            assert forwarded[0]["headers"]["X-TryOn-Worker-Secret"] == "secret-smooth-depth-test"

            # 3. SEC-COM-05 pixel bomb -> 400 INVALID_IMAGE_MAGIC_BYTES
            r_bomb = await client.post(
                "/v1/tryon/depth-map",
                json={"imageBase64": bomb_b64},
            )
            assert r_bomb.status_code == 400
            assert r_bomb.json()["error"]["code"] == "INVALID_IMAGE_MAGIC_BYTES"

        assert len(fake_minio.objects) == 0

    async def test_animate_still_depth_orbit_30fps_uses_real_depth_and_returns_masks(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Path,
    ) -> None:
        app = _build_app(
            tmp_path=tmp_path,
            isolated_db=isolated_db,
            memory_cache_quota=memory_cache_quota,
            fake_minio=fake_minio,
        )
        portrait_b64 = (
            "data:image/png;base64,"
            + base64.b64encode(_make_realistic_portrait_bytes()).decode("ascii")
        )

        offline_client = AsyncMock()
        offline_client.post = AsyncMock(side_effect=httpx.ConnectError("offline"))
        offline_cm = AsyncMock()
        offline_cm.__aenter__.return_value = offline_client

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            with patch("app.api.tryon_v1.httpx.AsyncClient", return_value=offline_cm):
                r_orbit = await client.post(
                    "/v1/tryon/animate-still",
                    json={
                        "imageBase64": portrait_b64,
                        "clothType": "upper",
                        "preset": "depth_orbit",
                        "durationSeconds": 2.0,
                        "fps": 30,
                        "outputFormat": "webp",
                    },
                )
            assert r_orbit.status_code == 200
            body = r_orbit.json()
            assert body["ok"] is True
            assert body["preset"] == "depth_orbit"
            assert body["fps"] == 30
            assert body["frameCount"] == 60
            assert body["depthBackend"] == "depth_anything_v2_onnx"
            assert body["zeroPiiRamOnly"] is True
            assert body["depthMapDataUrl"].startswith("data:image/png;base64,")
            assert body["clothMaskDataUrl"].startswith("data:image/png;base64,")
            with _decode_data_url_image(body["motionDataUrl"]) as anim_im:
                assert getattr(anim_im, "n_frames", 1) == 60
                assert anim_im.size == (576, 768)

            # Out-of-range fps (> 30 or < 6) rejected cleanly
            r_hi = await client.post(
                "/v1/tryon/animate-still",
                json={"imageBase64": portrait_b64, "preset": "depth_orbit", "fps": 31},
            )
            assert r_hi.status_code == 400
            assert r_hi.json()["code"] == "VALIDATION_ERROR"

            r_lo = await client.post(
                "/v1/tryon/animate-still",
                json={"imageBase64": portrait_b64, "preset": "depth_orbit", "fps": 5},
            )
            assert r_lo.status_code == 400
            assert r_lo.json()["code"] == "VALIDATION_ERROR"

        assert len(fake_minio.objects) == 0
