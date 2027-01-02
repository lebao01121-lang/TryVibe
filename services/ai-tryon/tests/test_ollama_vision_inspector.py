from __future__ import annotations

import ast
import base64
import io
import json
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import cv2
import httpx
import numpy as np
from PIL import Image

from app.config import DEFAULT_SEGFORMER_ONNX_PATH, Settings
from app.main import create_app
from app.preprocessing.multilayer_parser import OfflineMultilayerGarmentParser
from app.providers.local_gpu_provider import LocalGpuVtonProvider
from app.services.ollama_vision_inspector import (
    HEURISTIC_FALLBACK_MODEL,
    OllamaVisionInspector,
    strip_think_and_parse_json,
    validate_local_ollama_base_url,
)
from app.workers.consumer import TryOnQueuedTask, TryOnWorkerConsumer
from tests.conftest import (
    FakeMinioStorageClient,
    StubSuccessVtonProvider,
    make_image_bytes,
    make_synthetic_garment_rgba_bytes,
    make_synthetic_portrait_bytes,
)


def _make_settings(
    *,
    tmp_path: Path,
    ollama_base_url: str = "http://127.0.0.1:11434",
    ollama_vision_model: str = "qwen3.5:4b",
    ollama_vision_timeout_seconds: float = 18.0,
) -> Settings:
    return Settings(
        _env_file=None,
        tryon_enable_background_purge=False,
        tryon_engine_strategy="self_hosted",
        tryon_allow_zerogpu_fallback=False,
        local_vton_endpoint="http://127.0.0.1:4019",
        ollama_base_url=ollama_base_url,
        ollama_vision_model=ollama_vision_model,
        ollama_vision_timeout_seconds=ollama_vision_timeout_seconds,
        tryon_tmp_dir=str(tmp_path / "tmp"),
        gradio_temp_dir=str(tmp_path / "gradio-tmp"),
    )


def _mock_httpx_cm(post_handler: Any) -> MagicMock:
    mock_client = AsyncMock()
    mock_client.post = AsyncMock(side_effect=post_handler)
    mock_cm = AsyncMock()
    mock_cm.__aenter__.return_value = mock_client
    return mock_cm


def _make_ollama_response(content_obj: dict[str, Any], *, wrap_think: bool = False) -> MagicMock:
    payload_str = json.dumps(content_obj, ensure_ascii=False)
    if wrap_think:
        payload_str = f"<think>internal reasoning about fabric and lighting</think>\n{payload_str}"
    resp = MagicMock()
    resp.status_code = 200
    resp.content = b"{}"
    resp.json.return_value = {"message": {"role": "assistant", "content": payload_str}}
    return resp


def _build_test_tryon_app(
    *,
    tmp_path: Path,
    isolated_db: Any,
    memory_cache_quota: Any,
    fake_minio: FakeMinioStorageClient,
    ollama_base_url: str = "http://127.0.0.1:11434",
) -> Any:
    settings = _make_settings(tmp_path=tmp_path, ollama_base_url=ollama_base_url)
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


class TestSegformerDefaultAndLocalUrlGuard:
    def test_segformer_defaults_to_b2_with_bidirectional_b0_fallback(self, tmp_path: Path) -> None:
        assert DEFAULT_SEGFORMER_ONNX_PATH.name == "segformer_b2_clothes.onnx"

        seg_dir = tmp_path / "segformer-clothes"
        seg_dir.mkdir(parents=True, exist_ok=True)
        b0 = seg_dir / "segformer_b0_clothes.onnx"
        b0.write_bytes(b"fake-b0")

        parser_b0_only = OfflineMultilayerGarmentParser(segformer_onnx_path=seg_dir / "segformer_b2_clothes.onnx")
        assert parser_b0_only.resolve_primary_onnx_path() == b0.resolve()

        b2 = seg_dir / "segformer_b2_clothes.onnx"
        b2.write_bytes(b"fake-b2")
        parser_both = OfflineMultilayerGarmentParser(segformer_onnx_path=b0)
        assert parser_both.resolve_primary_onnx_path() == b2.resolve()

    def test_local_ollama_url_allowlist_blocks_external_hosts(self) -> None:
        assert validate_local_ollama_base_url("http://127.0.0.1:11434") == "http://127.0.0.1:11434"
        assert validate_local_ollama_base_url("http://localhost:11434/") == "http://localhost:11434"
        assert validate_local_ollama_base_url("http://[::1]:11434") == "http://[::1]:11434"
        assert validate_local_ollama_base_url("http://host.docker.internal:11434") == "http://host.docker.internal:11434"

        assert validate_local_ollama_base_url("https://api.openai.com/v1") is None
        assert validate_local_ollama_base_url("http://192.168.1.50:11434") is None
        assert validate_local_ollama_base_url("http://169.254.169.254/latest") is None
        assert validate_local_ollama_base_url("http://user:pass@127.0.0.1:11434") is None
        assert validate_local_ollama_base_url("file:///etc/passwd") is None

    def test_strip_think_and_parse_json(self) -> None:
        raw = '<think>step 1\nstep 2</think>```json\n{"harmonyScore": 91}\n```'
        assert strip_think_and_parse_json(raw) == {"harmonyScore": 91}


class TestOllamaVisionInspectorModes:
    async def test_portrait_preflight_releases_vram_and_sends_raw_base64(self, tmp_path: Path) -> None:
        settings = _make_settings(tmp_path=tmp_path)
        inspector = OllamaVisionInspector(settings=settings)
        portrait_bytes = make_synthetic_portrait_bytes()
        captured: list[dict[str, Any]] = []

        async def _post(url: str, *, json: dict[str, Any]) -> MagicMock:
            captured.append({"url": url, "json": json})
            return _make_ollama_response(
                {
                    "qualityStatus": "OPTIMAL",
                    "qualityScore": 92,
                    "isFullBodyVisible": True,
                    "lightingOk": True,
                    "occlusionDetected": False,
                    "heavyOuterwearDetected": False,
                    "headlineVi": "Ảnh chân dung toàn thân rõ sáng, sẵn sàng thử đồ AI.",
                    "tipsVi": ["Giữ tư thế đứng thẳng tự nhiên."],
                },
                wrap_think=True,
            )

        with patch("app.services.ollama_vision_inspector.httpx.AsyncClient", return_value=_mock_httpx_cm(_post)):
            res = await inspector.inspect(
                task="PORTRAIT_PREFLIGHT",
                image_bytes=portrait_bytes,
                requires_full_body=True,
            )

        assert res["ok"] is True
        assert res["task"] == "PORTRAIT_PREFLIGHT"
        assert res["aiProvider"] == "ollama_vision"
        assert res["model"] == "qwen3.5:4b"
        assert res["vramReleased"] is True
        assert "garmentAnalysis" not in res
        assert "stylistCritique" not in res
        assert res["portraitCheck"]["qualityStatus"] == "OPTIMAL"
        assert res["portraitCheck"]["qualityScore"] == 92

        assert len(captured) == 1
        assert captured[0]["url"] == "http://127.0.0.1:11434/api/chat"
        body = captured[0]["json"]
        assert body["keep_alive"] == 0
        assert body["think"] is False
        assert body["stream"] is False
        assert body["format"] == "json"
        sent_img = body["messages"][1]["images"][0]
        assert not sent_img.startswith("data:image/")
        decoded_jpeg = base64.b64decode(sent_img, validate=True)
        assert decoded_jpeg[:3] == b"\xff\xd8\xff"

    async def test_garment_analyze_releases_vram_and_normalizes_schema(self, tmp_path: Path) -> None:
        settings = _make_settings(tmp_path=tmp_path)
        inspector = OllamaVisionInspector(settings=settings)
        garment_bytes = make_synthetic_garment_rgba_bytes()
        captured: list[dict[str, Any]] = []

        async def _post(url: str, *, json: dict[str, Any]) -> MagicMock:
            captured.append({"url": url, "json": json})
            return _make_ollama_response(
                {
                    "recommendedSlot": "outerwear",
                    "garmentCategory": "UPPER",
                    "sleeveStyle": "long_sleeve",
                    "necklineVi": "Cổ ve chữ V thanh lịch",
                    "silhouetteVi": "Dáng suông nhẹ tôn vai",
                    "fabricHintVi": "Linen pha cao cấp",
                    "colorNameVi": "Kem ngà",
                    "stylingNoteVi": "Phối đẹp cùng áo lụa hai dây và quần tây ống suông.",
                }
            )

        with patch("app.services.ollama_vision_inspector.httpx.AsyncClient", return_value=_mock_httpx_cm(_post)):
            res = await inspector.inspect(
                task="GARMENT_ANALYZE",
                image_bytes=garment_bytes,
                garment_summary="Áo blazer linen màu kem ngà",
            )

        assert res["ok"] is True
        assert res["task"] == "GARMENT_ANALYZE"
        assert res["aiProvider"] == "ollama_vision"
        assert res["vramReleased"] is True
        assert "portraitCheck" not in res
        assert "stylistCritique" not in res
        assert res["garmentAnalysis"]["recommendedSlot"] == "outerwear"
        assert res["garmentAnalysis"]["sleeveStyle"] == "long_sleeve"
        assert captured[0]["json"]["keep_alive"] == 0
        assert captured[0]["json"]["think"] is False

    async def test_result_stylist_keeps_model_warm_30s(self, tmp_path: Path) -> None:
        settings = _make_settings(tmp_path=tmp_path)
        inspector = OllamaVisionInspector(settings=settings)
        portrait_bytes = make_synthetic_portrait_bytes()
        captured: list[dict[str, Any]] = []

        async def _post(url: str, *, json: dict[str, Any]) -> MagicMock:
            captured.append({"url": url, "json": json})
            return _make_ollama_response(
                {
                    "harmonyScore": 94,
                    "headlineVi": "Tổng thể thanh thoát theo tinh thần Quiet Luxury.",
                    "fitCommentVi": "Độ rủ cân đối ở vai và eo.",
                    "colorMaterialNoteVi": "Sắc kem ngà tôn da dịu nhẹ.",
                    "pairingSuggestionsVi": [
                        "Giày loafer da mềm màu nâu cacao",
                        "Túi xách phom cứng tối giản",
                        "Khuyên tai ngọc trai mảnh",
                        "Mục thứ tư bị cắt gọn theo hợp đồng max(3)",
                    ],
                }
            )

        with patch("app.services.ollama_vision_inspector.httpx.AsyncClient", return_value=_mock_httpx_cm(_post)):
            res = await inspector.inspect(
                task="RESULT_STYLIST",
                image_bytes=portrait_bytes,
                garment_summary="Áo sơ mi lụa tơ tằm",
                target_category="UPPER",
            )

        assert res["ok"] is True
        assert res["task"] == "RESULT_STYLIST"
        assert res["aiProvider"] == "ollama_vision"
        assert res["vramReleased"] is False
        assert len(res["stylistCritique"]["pairingSuggestionsVi"]) == 3
        assert captured[0]["json"]["keep_alive"] == "30s"
        assert captured[0]["json"]["think"] is False

    async def test_blocks_non_loopback_host_without_network_call(self, tmp_path: Path) -> None:
        settings = _make_settings(
            tmp_path=tmp_path,
            ollama_base_url="https://evil.example.com:11434",
        )
        inspector = OllamaVisionInspector(settings=settings)
        portrait_bytes = make_synthetic_portrait_bytes()

        with patch("app.services.ollama_vision_inspector.httpx.AsyncClient") as mock_http_cls:
            res = await inspector.inspect(
                task="PORTRAIT_PREFLIGHT",
                image_bytes=portrait_bytes,
            )

        mock_http_cls.assert_not_called()
        assert res["ok"] is True
        assert res["aiProvider"] == "heuristic_fallback"
        assert res["model"] == HEURISTIC_FALLBACK_MODEL
        assert res["vramReleased"] is False
        assert 0 <= res["portraitCheck"]["qualityScore"] <= 100

    async def test_does_not_load_model_while_catvton_renders(self, tmp_path: Path) -> None:
        inspector = OllamaVisionInspector(settings=_make_settings(tmp_path=tmp_path))

        with patch("app.services.ollama_vision_inspector.httpx.AsyncClient") as mock_http_cls:
            res = await inspector.inspect(
                task="PORTRAIT_PREFLIGHT",
                image_bytes=make_synthetic_portrait_bytes(),
                gpu_busy=True,
            )

        mock_http_cls.assert_not_called()
        assert res["aiProvider"] == "heuristic_fallback"

    async def test_returns_heuristic_fallback_when_ollama_offline(self, tmp_path: Path) -> None:
        settings = _make_settings(tmp_path=tmp_path)
        inspector = OllamaVisionInspector(settings=settings)
        garment_bytes = make_synthetic_garment_rgba_bytes()

        async def _raise_connect(*_args: Any, **_kwargs: Any) -> Any:
            raise httpx.ConnectError("Connection refused")

        with patch(
            "app.services.ollama_vision_inspector.httpx.AsyncClient",
            return_value=_mock_httpx_cm(_raise_connect),
        ):
            res = await inspector.inspect(
                task="GARMENT_ANALYZE",
                image_bytes=garment_bytes,
                garment_summary="Đầm lụa satin dự tiệc",
                target_category="OVERALL",
            )

        assert res["ok"] is True
        assert res["aiProvider"] == "heuristic_fallback"
        assert res["model"] == HEURISTIC_FALLBACK_MODEL
        assert res["vramReleased"] is False
        assert res["garmentAnalysis"]["recommendedSlot"] == "onePiece"
        assert res["garmentAnalysis"]["garmentCategory"] == "OVERALL"


class TestVisionInspectFastApiRoute:
    async def test_route_requires_privacy_consent_for_portrait_and_stylist_only(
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
        portrait_data_url = f"data:image/png;base64,{portrait_b64}"
        garment_b64 = base64.b64encode(make_synthetic_garment_rgba_bytes()).decode("ascii")
        garment_data_url = f"data:image/png;base64,{garment_b64}"

        async def _post(_url: str, *, json: dict[str, Any]) -> MagicMock:
            del json
            return _make_ollama_response(
                {
                    "qualityStatus": "OPTIMAL",
                    "qualityScore": 89,
                    "isFullBodyVisible": True,
                    "lightingOk": True,
                    "occlusionDetected": False,
                    "heavyOuterwearDetected": False,
                    "headlineVi": "Ảnh đạt chuẩn thử đồ AI.",
                    "tipsVi": ["Giữ ánh sáng đều."],
                }
            )

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            # 1. PORTRAIT_PREFLIGHT without privacyConsent -> 403 PRIVACY_CONSENT_REQUIRED
            r_no_consent = await client.post(
                "/v1/tryon/vision-inspect",
                json={
                    "task": "PORTRAIT_PREFLIGHT",
                    "imageDataUrl": portrait_data_url,
                },
            )
            assert r_no_consent.status_code == 403
            assert r_no_consent.json()["code"] == "PRIVACY_CONSENT_REQUIRED"

            # 2. RESULT_STYLIST with privacyConsent=False -> 403 PRIVACY_CONSENT_REQUIRED
            r_stylist_denied = await client.post(
                "/v1/tryon/vision-inspect",
                json={
                    "task": "RESULT_STYLIST",
                    "imageDataUrl": portrait_data_url,
                    "privacyConsent": False,
                },
            )
            assert r_stylist_denied.status_code == 403
            assert r_stylist_denied.json()["code"] == "PRIVACY_CONSENT_REQUIRED"

            # 3. PORTRAIT_PREFLIGHT with privacyConsent=True -> 200 OK
            with patch(
                "app.services.ollama_vision_inspector.httpx.AsyncClient",
                return_value=_mock_httpx_cm(_post),
            ):
                r_ok = await client.post(
                    "/v1/tryon/vision-inspect",
                    json={
                        "task": "PORTRAIT_PREFLIGHT",
                        "imageDataUrl": portrait_data_url,
                        "privacyConsent": True,
                    },
                )
            assert r_ok.status_code == 200
            body_ok = r_ok.json()
            assert body_ok["ok"] is True
            assert body_ok["aiProvider"] == "ollama_vision"
            assert body_ok["vramReleased"] is True
            assert body_ok["portraitCheck"]["qualityScore"] == 89
            assert body_ok["data"]["portraitCheck"]["qualityScore"] == 89

            # 4. GARMENT_ANALYZE works WITHOUT privacyConsent (fallback if Ollama offline)
            async def _offline(*_args: Any, **_kwargs: Any) -> Any:
                raise httpx.ConnectError("offline")

            with patch(
                "app.services.ollama_vision_inspector.httpx.AsyncClient",
                return_value=_mock_httpx_cm(_offline),
            ):
                r_garment = await client.post(
                    "/v1/tryon/vision-inspect",
                    json={
                        "task": "GARMENT_ANALYZE",
                        "imageDataUrl": garment_data_url,
                    },
                )
            assert r_garment.status_code == 200
            g_body = r_garment.json()
            assert g_body["ok"] is True
            assert g_body["task"] == "GARMENT_ANALYZE"
            assert g_body["aiProvider"] == "heuristic_fallback"
            assert g_body["garmentAnalysis"]["recommendedSlot"] in (
                "upper",
                "lower",
                "onePiece",
                "outerwear",
            )

            # Zero-PII check: 0 objects written to MinIO
            assert len(fake_minio.objects) == 0


def _make_two_piece_outfit_png_bytes() -> bytes:
    """Create a synthetic full-body editorial outfit PNG (head skin + ivory blazer top + dark navy trousers)."""
    arr = np.full((640, 480, 3), (246, 244, 240), dtype=np.uint8)
    # Face/neck skin blob
    cv2.ellipse(arr, (240, 74), (34, 42), 0, 0, 360, (214, 172, 146), -1)
    # Upper garment (warm camel/beige blazer)
    cv2.rectangle(arr, (135, 130), (345, 340), (198, 168, 128), -1)
    # Lower garment (deep navy trousers)
    cv2.rectangle(arr, (160, 342), (320, 585), (26, 36, 68), -1)
    buf = io.BytesIO()
    Image.fromarray(arr, mode="RGB").save(buf, format="PNG")
    return buf.getvalue()


def _make_bare_skin_backlit_portrait_png_bytes(*, backlit: bool, bare_torso: bool) -> bytes:
    bg_val = (252, 252, 252) if backlit else (225, 222, 216)
    arr = np.full((640, 480, 3), bg_val, dtype=np.uint8)
    if backlit:
        # Dark silhouette torso against blown-out window background
        cv2.rectangle(arr, (130, 120), (350, 560), (24, 24, 26), -1)
    elif bare_torso:
        # Large skin-toned upper torso region (YCrCb natural skin range)
        cv2.rectangle(arr, (120, 140), (360, 430), (212, 168, 142), -1)
        cv2.rectangle(arr, (150, 431), (330, 590), (42, 48, 66), -1)
    buf = io.BytesIO()
    Image.fromarray(arr, mode="RGB").save(buf, format="PNG")
    return buf.getvalue()


class TestUpgradedVisionSchemasAndSmartVramHandoff:
    async def test_portrait_preflight_outputs_bare_skin_and_severe_backlit_flags(
        self,
        tmp_path: Path,
    ) -> None:
        settings = _make_settings(tmp_path=tmp_path)
        inspector = OllamaVisionInspector(settings=settings)

        async def _offline(*_args: Any, **_kwargs: Any) -> Any:
            raise httpx.ConnectError("offline")

        backlit_bytes = _make_bare_skin_backlit_portrait_png_bytes(backlit=True, bare_torso=False)
        bare_bytes = _make_bare_skin_backlit_portrait_png_bytes(backlit=False, bare_torso=True)

        with patch(
            "app.services.ollama_vision_inspector.httpx.AsyncClient",
            return_value=_mock_httpx_cm(_offline),
        ):
            res_backlit = await inspector.inspect(
                task="PORTRAIT_PREFLIGHT",
                image_bytes=backlit_bytes,
            )
            res_bare = await inspector.inspect(
                task="PORTRAIT_PREFLIGHT",
                image_bytes=bare_bytes,
            )

        assert res_backlit["portraitCheck"]["severeBacklitDetected"] is True
        assert res_backlit["portraitCheck"]["lightingOk"] is False
        assert isinstance(res_backlit["portraitCheck"]["bareSkinTorsoDetected"], bool)

        assert res_bare["portraitCheck"]["bareSkinTorsoDetected"] is True
        assert res_bare["portraitCheck"]["severeBacklitDetected"] is False

    async def test_garment_analyze_multilayer_schema_and_remote_gpu_vram_handoff(
        self,
        tmp_path: Path,
    ) -> None:
        # When remote_gpu tunnel is active, keep_alive stays warm ("30s", vramReleased=False)
        remote_settings = Settings(
            _env_file=None,
            tryon_enable_background_purge=False,
            tryon_engine_strategy="self_hosted",
            tryon_allow_zerogpu_fallback=False,
            local_vton_endpoint="http://127.0.0.1:4019",
            remote_stream_vton_url="https://kaggle-t4x2.trycloudflare.com",
            tryon_live_video_provider="remote_gpu",
            ollama_base_url="http://127.0.0.1:11434",
            tryon_tmp_dir=str(tmp_path / "tmp"),
            gradio_temp_dir=str(tmp_path / "gradio-tmp"),
        )
        inspector = OllamaVisionInspector(settings=remote_settings)
        outfit_bytes = _make_two_piece_outfit_png_bytes()
        captured: list[dict[str, Any]] = []

        async def _post(url: str, *, json: dict[str, Any]) -> MagicMock:
            captured.append({"url": url, "json": json})
            return _make_ollama_response(
                {
                    "recommendedSlot": "outerwear",
                    "garmentCategory": "UPPER",
                    "sleeveStyle": "long_sleeve",
                    "necklineVi": "Cổ ve suit thanh lịch",
                    "silhouetteVi": "Phom suông chuẩn Quiet Luxury",
                    "fabricHintVi": "Dạ len mịn pha lụa",
                    "colorNameVi": "Be ấm",
                    "stylingNoteVi": "Set đồ 3 lớp hài hòa.",
                    "isMultiLayerSet": True,
                    "hasPersonWearing": True,
                    "detectedLayers": [
                        {
                            "slot": "outerwear",
                            "labelVi": "Áo blazer dạ mảnh",
                            "colorNameVi": "Be ấm",
                            "sleeveStyle": "long_sleeve",
                        },
                        {
                            "slot": "upper",
                            "labelVi": "Áo sơ mi lụa trong",
                            "colorNameVi": "Kem ngà",
                            "sleeveStyle": "long_sleeve",
                        },
                        {
                            "slot": "lower",
                            "labelVi": "Quần tây ống suông",
                            "colorNameVi": "Xanh navy",
                        },
                        {
                            "slot": "onePiece",
                            "labelVi": "Mục thứ 4 vượt quá max(3) phải bị cắt gọn",
                        },
                    ],
                }
            )

        with patch(
            "app.services.ollama_vision_inspector.httpx.AsyncClient",
            return_value=_mock_httpx_cm(_post),
        ):
            res = await inspector.inspect(
                task="GARMENT_ANALYZE",
                image_bytes=outfit_bytes,
                garment_summary="Bộ suit blazer áo sơ mi và quần tây ống suông",
            )

        assert res["ok"] is True
        assert res["vramReleased"] is False
        assert captured[0]["json"]["keep_alive"] == "30s"
        ga = res["garmentAnalysis"]
        assert ga["isMultiLayerSet"] is True
        assert ga["hasPersonWearing"] is True
        assert len(ga["detectedLayers"]) == 3
        assert [item["slot"] for item in ga["detectedLayers"]] == ["outerwear", "upper", "lower"]
        assert ga["detectedLayers"][0]["labelVi"] == "Áo blazer dạ mảnh"
        assert ga["detectedLayers"][2]["colorNameVi"] == "Xanh navy"

        # Heuristic fallback also detects multi-layer outfit cleanly when Ollama is offline
        async def _offline(*_args: Any, **_kwargs: Any) -> Any:
            raise httpx.ConnectError("offline")

        with patch(
            "app.services.ollama_vision_inspector.httpx.AsyncClient",
            return_value=_mock_httpx_cm(_offline),
        ):
            res_fb = await inspector.inspect(
                task="GARMENT_ANALYZE",
                image_bytes=outfit_bytes,
                garment_summary="Người mẫu mặc áo blazer sơ mi và quần tây",
            )
        ga_fb = res_fb["garmentAnalysis"]
        assert ga_fb["isMultiLayerSet"] is True
        assert ga_fb["hasPersonWearing"] is True
        assert 2 <= len(ga_fb["detectedLayers"]) <= 3


class TestMultiLayerGarmentSetScanAndRuntimeTunnel:
    async def test_scan_garment_set_enriches_vision_layers_and_falls_back_cleanly(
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
        app.state.settings.local_vton_worker_secret = "worker-secret-xyz"
        outfit_b64 = base64.b64encode(_make_two_piece_outfit_png_bytes()).decode("ascii")
        outfit_data_url = f"data:image/png;base64,{outfit_b64}"
        clean_png_b64 = base64.b64encode(make_image_bytes(width=768, height=1024, fmt="PNG")).decode("ascii")

        worker_calls: list[dict[str, Any]] = []

        async def _dispatch_post(
            url: str,
            *,
            json: dict[str, Any],
            headers: dict[str, str] | None = None,
        ) -> MagicMock:
            if url.endswith("/api/chat"):
                return _make_ollama_response(
                    {
                        "recommendedSlot": "upper",
                        "garmentCategory": "UPPER",
                        "sleeveStyle": "long_sleeve",
                        "necklineVi": "Cổ ve",
                        "silhouetteVi": "Dáng suông",
                        "fabricHintVi": "Lụa pha",
                        "colorNameVi": "Kem ngà",
                        "stylingNoteVi": "Thanh lịch",
                        "isMultiLayerSet": True,
                        "hasPersonWearing": True,
                        "detectedLayers": [
                            {
                                "slot": "upper",
                                "labelVi": "Áo sơ mi lụa kem",
                                "colorNameVi": "Kem ngà",
                                "sleeveStyle": "long_sleeve",
                            },
                            {
                                "slot": "lower",
                                "labelVi": "Quần tây xanh đêm",
                                "colorNameVi": "Xanh navy",
                            },
                        ],
                    }
                )
            worker_calls.append({"url": url, "json": json, "headers": headers or {}})
            resp = MagicMock()
            resp.status_code = 200
            resp.content = b"{}"
            resp.json.return_value = {
                "ok": True,
                "isMultiLayerSet": True,
                "layers": [
                    {
                        "slot": "upper",
                        "cleanGarmentB64": clean_png_b64,
                        "mimeType": "image/png",
                        "coverageRatio": 0.34,
                        "sleeveStyle": "long_sleeve",
                    },
                    {
                        "slot": "lower",
                        "cleanGarmentB64": clean_png_b64,
                        "mimeType": "image/png",
                        "coverageRatio": 0.29,
                    },
                ],
            }
            return resp

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            # 1) Primary flow: Vision GARMENT_ANALYZE + :4019 /v1/local-vton/scan-garment-set
            with patch(
                "app.api.tryon_v1.httpx.AsyncClient",
                return_value=_mock_httpx_cm(_dispatch_post),
            ):
                r_set = await client.post(
                    "/v1/tryon/scan-garment-set",
                    json={"imageDataUrl": outfit_data_url},
                )

            assert r_set.status_code == 200
            body = r_set.json()
            assert body["ok"] is True
            assert body["isMultiLayerSet"] is True
            assert body["aiProvider"] == "ollama_vision"
            assert len(body["layers"]) == 2
            assert body["layers"][0]["slot"] == "upper"
            assert body["layers"][0]["labelVi"] == "Áo sơ mi lụa kem"
            assert body["layers"][0]["colorNameVi"] == "Kem ngà"
            assert body["layers"][0]["sleeveStyle"] == "long_sleeve"
            assert body["layers"][0]["cleanGarmentDataUrl"].startswith("data:image/png;base64,")
            assert body["layers"][1]["slot"] == "lower"
            assert body["layers"][1]["labelVi"] == "Quần tây xanh đêm"
            assert body["layers"][1]["colorNameVi"] == "Xanh navy"
            assert "sleeveStyle" not in body["layers"][1]
            assert len(worker_calls) == 1
            assert worker_calls[0]["url"] == "http://127.0.0.1:4019/v1/local-vton/scan-garment-set"
            assert worker_calls[0]["headers"]["X-TryOn-Worker-Secret"] == "worker-secret-xyz"
            assert worker_calls[0]["json"]["targetSlots"] == ["upper", "lower"]
            assert len(fake_minio.objects) == 0

            # 2) Offline fallback whenboth Ollama and :4019 are unreachable -> clean 768x1024 #FFFFFF PNG split
            async def _all_offline(*_args: Any, **_kwargs: Any) -> Any:
                raise httpx.ConnectError("offline")

            with patch(
                "app.api.tryon_v1.httpx.AsyncClient",
                return_value=_mock_httpx_cm(_all_offline),
            ):
                r_fb = await client.post(
                    "/v1/tryon/scan-garment-set",
                    json={
                        "imageDataUrl": outfit_data_url,
                        "targetSlots": ["upper", "lower"],
                    },
                )
            assert r_fb.status_code == 200
            fb_body = r_fb.json()
            assert fb_body["ok"] is True
            assert fb_body["isMultiLayerSet"] is True
            assert fb_body["aiProvider"] == "heuristic_fallback"
            assert [it["slot"] for it in fb_body["layers"]] == ["upper", "lower"]
            for layer_it in fb_body["layers"]:
                assert layer_it["cleanGarmentDataUrl"].startswith("data:image/png;base64,")
                raw_png = base64.b64decode(layer_it["cleanGarmentDataUrl"].split(",", 1)[1])
                with Image.open(io.BytesIO(raw_png)) as studio_im:
                    assert studio_im.size == (768, 1024)
                    rgb_px = np.asarray(studio_im.convert("RGB"))
                    assert tuple(int(c) for c in rgb_px[0, 0]) == (255, 255, 255)
            assert len(fake_minio.objects) == 0

            # 3) Spoofed magic bytes rejected with 400
            fake_payload = "data:image/png;base64," + base64.b64encode(
                b"<html>not-an-image-at-all-spoofed-payload</html>"
            ).decode("ascii")
            r_spoof = await client.post(
                "/v1/tryon/scan-garment-set",
                json={"imageDataUrl": fake_payload},
            )
            assert r_spoof.status_code == 400
            assert r_spoof.json()["code"] == "INVALID_IMAGE_MAGIC_BYTES"

    async def test_synthesize_forwards_vision_hints_to_local_worker(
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
        local_provider = LocalGpuVtonProvider(
            endpoint_url="http://127.0.0.1:4019",
            worker_secret="tryvibe-local-vton-secret-dev",
        )
        app.state.provider = local_provider
        enqueued: list[TryOnQueuedTask] = []
        worker = TryOnWorkerConsumer(
            rabbitmq_url="amqp://guest:guest@127.0.0.1:1",
            provider=local_provider,
            cache_quota=memory_cache_quota,
            db=isolated_db,
            minio=fake_minio,  # type: ignore[arg-type]
        )
        worker._emit_realtime_event = AsyncMock()  # type: ignore[method-assign]

        async def _capture(task: TryOnQueuedTask) -> None:
            enqueued.append(task)

        worker.enqueue = _capture  # type: ignore[method-assign]
        app.state.worker_consumer = worker

        person_url = "data:image/png;base64," + base64.b64encode(
            make_synthetic_portrait_bytes()
        ).decode("ascii")
        garment_url = "data:image/png;base64," + base64.b64encode(
            make_synthetic_garment_rgba_bytes()
        ).decode("ascii")

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            r_syn = await client.post(
                "/v1/tryon/synthesize",
                json={
                    "personImageDataUrl": person_url,
                    "privacyConsent": True,
                    "visionHints": {
                        "bareSkinTorsoDetected": True,
                        "severeBacklitDetected": True,
                        "sleeveStyleHint": "sleeveless",
                    },
                    "garments": [
                        {
                            "productId": "ao-lua-2-day",
                            "slot": "upper",
                            "garmentImageUrl": garment_url,
                        }
                    ],
                },
            )
        assert r_syn.status_code == 202
        assert len(enqueued) == 1
        restored = TryOnQueuedTask.from_wire_payload(enqueued[0].to_wire_envelope())
        assert restored.vision_hints == {
            "bareSkinTorsoDetected": True,
            "severeBacklitDetected": True,
            "sleeveStyleHint": "sleeveless",
        }

        webp_out = make_image_bytes(width=768, height=1024, fmt="WEBP")
        mock_client = AsyncMock()
        mock_client.post = AsyncMock(
            return_value=MagicMock(
                status_code=200,
                headers={"content-type": "image/webp", "x-tryon-engine": "SELF_HOSTED_CATVTON_LOCAL"},
                content=webp_out,
            )
        )
        mock_cm = AsyncMock()
        mock_cm.__aenter__.return_value = mock_client
        with patch("app.providers.local_gpu_provider.httpx.AsyncClient", return_value=mock_cm):
            await worker.execute_session(restored)

        sent_worker_payload = mock_client.post.call_args.kwargs["json"]
        assert sent_worker_payload["visionHints"] == {
            "bareSkinTorsoDetected": True,
            "severeBacklitDetected": True,
            "sleeveStyleHint": "sleeveless",
        }

    async def test_internal_live_video_tunnel_hot_reload_auth_masking_and_ssrf_guard(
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
        app.state.settings.internal_service_secret = "internal-svc-secret-2026"
        raw_tunnel_secret = "kaggle_super_secret_token_9876"

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            # 1) Missing or wrong X-Internal-Service-Secret -> 401 UNAUTHORIZED
            r_missing = await client.get("/v1/internal/runtime-config/live-video-tunnel")
            assert r_missing.status_code == 401
            assert r_missing.json()["code"] == "UNAUTHORIZED"

            r_wrong = await client.put(
                "/v1/internal/runtime-config/live-video-tunnel",
                headers={"X-Internal-Service-Secret": "wrong-secret"},
                json={"liveVideoProvider": "remote_gpu"},
            )
            assert r_wrong.status_code == 401

            # 2) SSRF-blocked URLs rejected with 400
            for bad_url in ("http://169.254.169.254/latest", "http://127.0.0.1:5432"):
                r_ssrf = await client.put(
                    "/v1/internal/runtime-config/live-video-tunnel",
                    headers={"X-Internal-Service-Secret": "internal-svc-secret-2026"},
                    json={"remoteStreamVtonUrl": bad_url, "liveVideoProvider": "remote_gpu"},
                )
                assert r_ssrf.status_code == 400
                assert r_ssrf.json()["code"] == "SSRF_BLOCKED_TUNNEL_HOST"

            # 3) Hot-reload via rawEnvBlock -> updates in-memory settings & capabilities immediately, masks secret
            raw_env = (
                "# Kaggle T4 x2 tunnel\n"
                "TRYON_LIVE_VIDEO_PROVIDER=remote_gpu\n"
                "REMOTE_STREAM_VTON_URL=https://atelier-kaggle.trycloudflare.com/\n"
                f"REMOTE_STREAM_VTON_SECRET={raw_tunnel_secret}\n"
            )
            r_put = await client.put(
                "/v1/internal/runtime-config/live-video-tunnel",
                headers={"X-Internal-Service-Secret": "internal-svc-secret-2026"},
                json={"rawEnvBlock": raw_env},
            )
            assert r_put.status_code == 200
            put_text = r_put.text
            assert raw_tunnel_secret not in put_text
            put_body = r_put.json()
            assert put_body["ok"] is True
            assert put_body["configured"] is True
            assert put_body["liveVideoProvider"] == "remote_gpu"
            assert put_body["remoteStreamVtonUrl"] == "https://atelier-kaggle.trycloudflare.com"
            assert put_body["secretConfigured"] is True
            assert put_body["secretMasked"] == "••••9876"
            assert put_body["healthy"] is True

            # Verify GET returns identical masked state without leaking raw secret
            r_get = await client.get(
                "/v1/internal/runtime-config/live-video-tunnel",
                headers={"X-Internal-Service-Secret": "internal-svc-secret-2026"},
            )
            assert r_get.status_code == 200
            assert raw_tunnel_secret not in r_get.text
            assert r_get.json()["secretMasked"] == "••••9876"

            # Verify /v1/tryon/capabilities reflects hot-reloaded remote_gpu immediately (0 restart)
            r_caps = await client.get("/v1/tryon/capabilities")
            assert r_caps.status_code == 200
            caps = r_caps.json()
            assert caps["liveVideoProvider"] == "remote_gpu"
            assert caps["streamVtonAvailable"] is True
            assert caps["realtimeVideoAvailable"] is True

            # 4) Disable tunnel -> immediately reverts to local offline HD
            r_disable = await client.put(
                "/v1/internal/runtime-config/live-video-tunnel",
                headers={"X-Internal-Service-Secret": "internal-svc-secret-2026"},
                json={"liveVideoProvider": "disabled", "remoteStreamVtonUrl": ""},
            )
            assert r_disable.status_code == 200
            dis_body = r_disable.json()
            assert dis_body["configured"] is False
            assert dis_body["remoteStreamVtonUrl"] is None
            assert dis_body["liveVideoProvider"] == "disabled"
            assert dis_body["healthy"] is False

    def test_zero_torch_import_invariant_across_ai_tryon_app(self) -> None:
        app_root = Path(__file__).resolve().parents[1] / "app"
        offending_files: list[str] = []
        for py_file in sorted(app_root.rglob("*.py")):
            tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        if alias.name == "torch" or alias.name.startswith("torch."):
                            offending_files.append(str(py_file.relative_to(app_root)))
                elif isinstance(node, ast.ImportFrom):
                    mod = node.module or ""
                    if mod == "torch" or mod.startswith("torch."):
                        offending_files.append(str(py_file.relative_to(app_root)))
        assert offending_files == []
