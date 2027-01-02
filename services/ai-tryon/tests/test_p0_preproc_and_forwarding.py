from __future__ import annotations

import base64
import io
import json
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import cv2
import httpx
import numpy as np
import pytest
from PIL import Image

from app.api.tryon_v1 import (
    SynthesizeRequestBody,
    TryOnPoseLandmarksModel,
    TryOnPosePointModel,
)
from app.config import Settings
from app.main import create_app
from app.preprocessing import (
    enhance_webcam_portrait_adaptive,
    normalize_user_portrait_3x4,
)
from app.providers import photometric_inpaint_provider as pip_mod
from app.providers.auto_provider import CompositeVtonRouter
from app.providers.base import TryOnGenerationRequest
from app.providers.fashn_provider import DEFAULT_FASHN_MODEL, FashnVtonProvider
from app.providers.local_gpu_provider import (
    WORKER_SECRET_HEADER,
    LocalGpuVtonProvider,
)
from app.providers.mock_provider import get_vton_provider
from app.workers.consumer import TryOnQueuedTask, TryOnWorkerConsumer

from tests.conftest import (
    FakeMinioStorageClient,
    make_image_bytes,
    make_synthetic_garment_rgba_bytes,
    make_synthetic_portrait_bytes,
)


def _make_studio_portrait_rgb(width: int = 384, height: int = 512) -> Image.Image:
    """Create a crisp studio portrait with rich contrast (p5 <= 20, std >= 60)."""
    arr = np.full((height, width, 3), (242, 239, 234), dtype=np.uint8)
    # Deep dark hair & shadow anchor (luma ~ 14)
    cv2.ellipse(arr, (width // 2, int(height * 0.13)), (52, 46), 0, 0, 360, (16, 14, 14), -1)
    # Warm natural face skin
    cv2.ellipse(arr, (width // 2, int(height * 0.19)), (40, 50), 0, 0, 360, (214, 174, 148), -1)
    # Crisp dark tailored outfit (deep espresso/charcoal)
    cv2.rectangle(
        arr,
        (int(width * 0.24), int(height * 0.29)),
        (int(width * 0.76), int(height * 0.96)),
        (24, 22, 26),
        -1,
    )
    # Midtone lapels/highlights for natural texture
    cv2.rectangle(
        arr,
        (int(width * 0.44), int(height * 0.30)),
        (int(width * 0.56), int(height * 0.62)),
        (188, 178, 166),
        -1,
    )
    return Image.fromarray(arr, mode="RGB")


def _make_hazy_backlit_webcam_rgb(width: int = 384, height: int = 512) -> Image.Image:
    """Simulate a milky backlit webcam capture (lifted black floor p5 > 60, low std < 35)."""
    crisp = np.asarray(_make_studio_portrait_rgb(width, height), dtype=np.float32)
    # Veiling glare + lifted shadow floor + slight cool/green webcam cast
    hazy = crisp * 0.42 + np.array([92.0, 98.0, 95.0], dtype=np.float32)
    # Simulate blown-out ceiling light band at top
    hazy[: int(height * 0.10), :, :] = np.clip(hazy[: int(height * 0.10), :, :] + 42.0, 0, 252)
    return Image.fromarray(np.clip(hazy, 0, 255).astype(np.uint8), mode="RGB")


# =============================================================================
# 1. Adaptive Webcam Portrait Dehaze & Neutral (0.5, 0.50) Centering
# =============================================================================


class TestAdaptiveWebcamPortraitEnhancement:
    def test_enhances_hazy_backlit_portrait_contrast_and_black_floor(self) -> None:
        hazy_img = _make_hazy_backlit_webcam_rgb()
        enhanced, metrics = enhance_webcam_portrait_adaptive(hazy_img)

        assert enhanced.size == hazy_img.size
        assert enhanced.mode == "RGB"
        assert metrics["applied"] is True
        assert metrics["p5"] > 28.0
        assert metrics["std"] < 52.0
        # Restores meaningful contrast and lowers milky lifted black floor
        assert metrics["after_std"] > metrics["std"] + 8.0
        assert metrics["after_p5"] < metrics["p5"] - 10.0

    def test_leaves_crisp_studio_portrait_completely_untouched(self) -> None:
        studio_img = _make_studio_portrait_rgb()
        enhanced, metrics = enhance_webcam_portrait_adaptive(studio_img)

        assert metrics["applied"] is False
        assert metrics["reason"] == "studio_crisp_untouched"
        assert metrics["p5"] <= 28.0
        assert metrics["std"] >= 52.0
        assert np.array_equal(np.asarray(enhanced), np.asarray(studio_img))

    def test_normalize_user_portrait_3x4_uses_symmetric_050_centering(self) -> None:
        # Tall 768x1424 image with top 200px pure red, middle 1024px green, bottom 200px pure blue.
        # Exact centering=(0.5, 0.50) crops 200px off top AND 200px off bottom -> 100% green!
        # Old centering=(0.5, 0.35) would include red top margin and slice off bottom!
        arr = np.zeros((1424, 768, 3), dtype=np.uint8)
        arr[:200, :, :] = (220, 30, 30)
        arr[200:1224, :, :] = (40, 180, 70)
        arr[1224:, :, :] = (30, 50, 220)
        buf = io.BytesIO()
        Image.fromarray(arr, mode="RGB").save(buf, format="PNG")

        fitted = normalize_user_portrait_3x4(
            buf.getvalue(),
            target_size=(768, 1024),
            enhance_webcam=False,
        )
        assert fitted.size == (768, 1024)
        out_arr = np.asarray(fitted.convert("RGB"))
        # Top row & bottom row should both come from the green middle band (not red top!)
        assert int(out_arr[2, 384, 1]) > 150
        assert int(out_arr[1021, 384, 1]) > 150
        assert int(out_arr[2, 384, 0]) < 80
        assert int(out_arr[1021, 384, 2]) < 100


# =============================================================================
# 2. Pure #FFFFFF Studio Garment Isolation & Tighter (716, 968) Framing
# =============================================================================


class TestStudioWhiteGarmentIsolation:
    def test_composite_garment_studio_white_pure_ffffff_and_716x968_framing(self) -> None:
        # Build a tall crimson satin evening dress RGBA cutout with generous outer alpha margins
        # so tight-cropping + contain((716, 968)) scales it tightly inside 768x1024!
        arr = np.zeros((1024, 768, 4), dtype=np.uint8)
        # Dress bodice + A-line skirt (aspect narrower than 716/968 so height scales right to ~968)
        arr[220:780, 260:508, :3] = (148, 22, 36)
        arr[220:780, 260:508, 3] = 255
        buf = io.BytesIO()
        Image.fromarray(arr, mode="RGBA").save(buf, format="PNG")

        with patch.object(pip_mod, "_get_rembg_general_session", return_value=None):
            out_png, _clean_collar = pip_mod.composite_garment_studio_white(
                buf.getvalue(),
                cloth_type="overall",
                output_format="PNG",
            )

        with Image.open(io.BytesIO(out_png)) as im:
            assert im.size == (768, 1024)
            assert im.mode == "RGB"
            rgb = np.asarray(im, dtype=np.uint8)

        # 1) All 4 corners and outer 12px border MUST be pure #FFFFFF (255, 255, 255)
        for y, x in ((0, 0), (0, 767), (1023, 0), (1023, 767)):
            assert tuple(int(c) for c in rgb[y, x]) == (255, 255, 255)
        assert np.all(rgb[:12, :, :] == 255)
        assert np.all(rgb[-12:, :, :] == 255)
        assert np.all(rgb[:, :12, :] == 255)
        assert np.all(rgb[:, -12:, :] == 255)

        # 2) Tighter (716, 968) framing: non-white dress height strictly exceeds legacy 880px cap
        non_white = np.any(rgb < 250, axis=2)
        ys, xs = np.where(non_white)
        bbox_h = int(ys.max() - ys.min() + 1)
        bbox_w = int(xs.max() - xs.min() + 1)
        assert 910 <= bbox_h <= 968
        assert bbox_w <= 716

    def test_collar_cleaning_removes_only_the_cavity_inside_the_neck(self) -> None:
        def clean(draw: Any) -> tuple[bytes, bytes]:
            arr = np.array(Image.open(io.BytesIO(make_synthetic_garment_rgba_bytes(width=600, height=800))))
            draw(arr)
            fg = np.argwhere(arr[:, :, 3] > 0)
            (y0, x0), (y1, x1) = fg.min(axis=0), fg.max(axis=0) + 1
            bbox = (int(x0), int(y0), int(x1), int(y1))
            out, _ = pip_mod._clean_inner_collar_cavity(arr, bbox, pip_mod._measure_bodice_stats(arr, bbox), "upper")
            return arr[:, :, 3], out[:, :, 3]

        def cavity(arr: np.ndarray) -> None:
            cv2.ellipse(arr, (300, 80), (60, 45), 0, 0, 180, (20, 20, 22, 255), -1)

        def raglan_and_contrast_collar(arr: np.ndarray) -> None:
            for x in (200, 400):  # dark shoulders on both sides of the neck
                cv2.ellipse(arr, (x, 80), (34, 60), 0, 0, 180, (20, 20, 22, 255), -1)
            cv2.ellipse(arr, (300, 80), (56, 42), 0, 0, 180, (20, 20, 22, 255), 9)

        before, after = clean(cavity)
        assert before[90, 300] == 255 and after[90, 300] == 0
        before, after = clean(raglan_and_contrast_collar)
        assert np.array_equal(before, after)


# =============================================================================
# 3. End-to-End Pose & Category Forwarding (API -> Queue -> Worker -> Local GPU)
# =============================================================================


class TestEndToEndPoseAndCategoryForwarding:
    def test_synthesize_request_and_pose_models_preserve_category_framing_and_joints(self) -> None:
        sparse_landmarks = [
            {"index": 0, "x": 0.50, "y": 0.10, "visibility": 0.99},
            {"index": 11, "x": 0.37, "y": 0.24, "visibility": 0.97},
            {"index": 12, "x": 0.63, "y": 0.24, "visibility": 0.97},
            {"index": 13, "x": 0.30, "y": 0.39, "visibility": 0.93},
            {"index": 14, "x": 0.70, "y": 0.39, "visibility": 0.93},
            {"index": 15, "x": 0.28, "y": 0.53, "visibility": 0.91},
            {"index": 16, "x": 0.72, "y": 0.53, "visibility": 0.91},
            {"index": 23, "x": 0.41, "y": 0.52, "visibility": 0.95},
            {"index": 24, "x": 0.59, "y": 0.52, "visibility": 0.95},
            {"index": 25, "x": 0.42, "y": 0.73, "visibility": 0.92},
            {"index": 26, "x": 0.58, "y": 0.73, "visibility": 0.92},
            {"index": 27, "x": 0.43, "y": 0.92, "visibility": 0.89},
            {"index": 28, "x": 0.57, "y": 0.92, "visibility": 0.89},
        ]
        body = SynthesizeRequestBody.model_validate(
            {
                "personObjectKey": "uploads/p1.webp",
                "privacyConsent": True,
                "garmentCategory": "OVERALL",
                "requiresFullBodyFraming": True,
                "poseLandmarks": sparse_landmarks,
                "garments": [
                    {
                        "productId": "ao-khoac-blazer-nam",
                        "slot": "onePiece",
                        "garmentCategory": "OVERALL",
                        "requiresFullBodyFraming": True,
                    }
                ],
            }
        )
        assert body.garment_category == "OVERALL"
        assert body.requires_full_body_framing is True
        assert body.pose_landmarks == sparse_landmarks
        assert body.garments[0].garment_category == "OVERALL"
        assert body.garments[0].requires_full_body_framing is True

        # TryOnPoseLandmarksModel preserves elbows, wrists, knees, ankles
        pose_model = TryOnPoseLandmarksModel.model_validate(
            {
                "nose": {"x": 0.50, "y": 0.10, "visibility": 0.99},
                "leftShoulder": {"x": 0.37, "y": 0.24, "visibility": 0.97},
                "rightShoulder": {"x": 0.63, "y": 0.24, "visibility": 0.97},
                "leftElbow": {"x": 0.30, "y": 0.39, "visibility": 0.93},
                "rightElbow": {"x": 0.70, "y": 0.39, "visibility": 0.93},
                "leftWrist": {"x": 0.28, "y": 0.53, "visibility": 0.91},
                "rightWrist": {"x": 0.72, "y": 0.53, "visibility": 0.91},
                "leftHip": {"x": 0.41, "y": 0.52, "visibility": 0.95},
                "rightHip": {"x": 0.59, "y": 0.52, "visibility": 0.95},
                "leftKnee": {"x": 0.42, "y": 0.73, "visibility": 0.92},
                "rightKnee": {"x": 0.58, "y": 0.73, "visibility": 0.92},
                "leftAnkle": {"x": 0.43, "y": 0.92, "visibility": 0.89},
                "rightAnkle": {"x": 0.57, "y": 0.92, "visibility": 0.89},
            }
        )
        assert pose_model.left_elbow is not None and pose_model.right_wrist is not None
        assert pose_model.left_knee is not None and pose_model.right_ankle is not None

        # _extract_client_landmarks parses sparse indexed list including knees/ankles
        parsed = pip_mod._extract_client_landmarks(sparse_landmarks, 768, 1024)
        for key in (
            "nose",
            "left_shoulder",
            "right_shoulder",
            "left_elbow",
            "right_elbow",
            "left_wrist",
            "right_wrist",
            "left_hip",
            "right_hip",
            "left_knee",
            "right_knee",
            "left_ankle",
            "right_ankle",
        ):
            assert key in parsed

    async def test_local_gpu_provider_forwards_pose_and_category_in_json_to_synthesize_hd(
        self,
    ) -> None:
        person_b = make_synthetic_portrait_bytes()
        garment_b = make_synthetic_garment_rgba_bytes()
        webp_out = make_image_bytes(width=768, height=1024, fmt="WEBP")

        provider = LocalGpuVtonProvider(
            endpoint_url="http://127.0.0.1:4019",
            worker_secret="tryvibe-local-vton-secret-dev",
        )
        mock_client = AsyncMock()
        ok_resp = MagicMock(
            status_code=200,
            headers={
                "content-type": "image/webp",
                "x-tryon-engine": "SELF_HOSTED_CATVTON_LOCAL",
            },
            content=webp_out,
        )
        mock_client.post = AsyncMock(return_value=ok_resp)
        mock_cm = AsyncMock()
        mock_cm.__aenter__.return_value = mock_client

        # 1) Sparse indexed list pose_landmarks
        sparse_pose = [
            {"index": 11, "x": 0.36, "y": 0.25, "visibility": 0.98},
            {"index": 12, "x": 0.64, "y": 0.25, "visibility": 0.98},
            {"index": 15, "x": 0.26, "y": 0.56, "visibility": 0.91},
            {"index": 27, "x": 0.42, "y": 0.92, "visibility": 0.88},
        ]
        req_list = TryOnGenerationRequest(
            person_bytes=person_b,
            garment_bytes=garment_b,
            cloth_type="overall",
            garment_name="Đầm Dự Tiệc Lụa Satin Cổ Đổ",
            pose_landmarks=sparse_pose,
            garment_category="OVERALL",
            requires_full_body_framing=True,
        )
        with patch("app.providers.local_gpu_provider.httpx.AsyncClient", return_value=mock_cm):
            await provider.synthesize(req_list)

        assert mock_client.post.call_args.args[0] == "http://127.0.0.1:4019/worker/synthesize-hd"
        assert mock_client.post.call_args.kwargs["headers"][WORKER_SECRET_HEADER] == "tryvibe-local-vton-secret-dev"
        sent_json = mock_client.post.call_args.kwargs["json"]
        assert sent_json["cloth_type"] == "overall"
        assert sent_json["pose_landmarks"] == sparse_pose
        assert sent_json["garment_category"] == "OVERALL"
        assert sent_json["requires_full_body_framing"] is True
        # Ensure payload is strictly JSON serializable
        assert json.dumps(sent_json)

        # 2) Pydantic TryOnPoseLandmarksModel serialized cleanly to JSON dict
        model_pose = TryOnPoseLandmarksModel(
            left_shoulder=TryOnPosePointModel(x=0.36, y=0.25, visibility=0.97),
            right_shoulder=TryOnPosePointModel(x=0.64, y=0.25, visibility=0.97),
            left_wrist=TryOnPosePointModel(x=0.27, y=0.55, visibility=0.90),
            left_ankle=TryOnPosePointModel(x=0.43, y=0.91, visibility=0.87),
        )
        req_model = TryOnGenerationRequest(
            person_bytes=person_b,
            garment_bytes=garment_b,
            cloth_type="overall",
            pose_landmarks=model_pose,  # type: ignore[arg-type]
            garment_category="OVERALL",
            requires_full_body_framing=True,
        )
        with patch("app.providers.local_gpu_provider.httpx.AsyncClient", return_value=mock_cm):
            await provider.synthesize(req_model)

        sent_model_json = mock_client.post.call_args.kwargs["json"]
        assert isinstance(sent_model_json["pose_landmarks"], dict)
        assert sent_model_json["pose_landmarks"]["leftShoulder"]["x"] == pytest.approx(0.36)
        assert sent_model_json["pose_landmarks"]["leftWrist"]["y"] == pytest.approx(0.55)
        assert sent_model_json["pose_landmarks"]["leftAnkle"]["y"] == pytest.approx(0.91)
        assert json.dumps(sent_model_json)

    async def test_api_synthesize_to_worker_to_local_gpu_end_to_end_forwarding(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Any,
    ) -> None:
        settings = Settings(
            _env_file=None,
            tryon_enable_background_purge=False,
            tryon_engine_strategy="self_hosted",
            tryon_allow_zerogpu_fallback=False,
            local_vton_endpoint="http://127.0.0.1:4019",
            local_vton_worker_secret="tryvibe-local-vton-secret-dev",
            tryon_tmp_dir=str(tmp_path / "tmp"),
            gradio_temp_dir=str(tmp_path / "gradio-tmp"),
        )
        app = create_app(settings=settings)
        app.state.db = isolated_db
        app.state.minio = fake_minio
        app.state.cache_quota = memory_cache_quota

        local_provider = LocalGpuVtonProvider(
            endpoint_url="http://127.0.0.1:4019",
            worker_secret="tryvibe-local-vton-secret-dev",
        )
        app.state.provider = local_provider
        enqueued_tasks: list[TryOnQueuedTask] = []
        worker = TryOnWorkerConsumer(
            rabbitmq_url="amqp://guest:guest@127.0.0.1:1",
            provider=local_provider,
            cache_quota=memory_cache_quota,
            db=isolated_db,
            minio=fake_minio,  # type: ignore[arg-type]
        )
        worker._emit_realtime_event = AsyncMock()  # type: ignore[method-assign]

        async def _capture_enqueue(item: TryOnQueuedTask) -> None:
            enqueued_tasks.append(item)

        worker.enqueue = _capture_enqueue  # type: ignore[method-assign]
        app.state.worker_consumer = worker

        person_b64 = "data:image/png;base64," + base64.b64encode(
            make_synthetic_portrait_bytes()
        ).decode("ascii")
        garment_b64 = "data:image/png;base64," + base64.b64encode(
            make_synthetic_garment_rgba_bytes()
        ).decode("ascii")
        pose_list = [
            {"index": 0, "x": 0.50, "y": 0.11, "visibility": 0.99},
            {"index": 11, "x": 0.36, "y": 0.25, "visibility": 0.96},
            {"index": 12, "x": 0.64, "y": 0.25, "visibility": 0.96},
            {"index": 25, "x": 0.42, "y": 0.72, "visibility": 0.91},
            {"index": 27, "x": 0.42, "y": 0.92, "visibility": 0.88},
        ]

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            resp = await client.post(
                "/v1/tryon/synthesize",
                json={
                    "personImageDataUrl": person_b64,
                    "privacyConsent": True,
                    "garmentCategory": "OVERALL",
                    "requiresFullBodyFraming": True,
                    "poseLandmarks": pose_list,
                    "garments": [
                        {
                            "productId": "dam-satin-do",
                            "variantId": "var-red-s",
                            "slot": "onePiece",
                            "name": "Đầm Dự Tiệc Lụa Satin Cổ Đổ",
                            "garmentImageUrl": garment_b64,
                        }
                    ],
                },
            )
        assert resp.status_code == 202
        assert len(enqueued_tasks) == 1
        task = enqueued_tasks[0]
        assert task.garment_category == "OVERALL"
        assert task.requires_full_body_framing is True
        assert task.pose_landmarks == pose_list

        # Verify wire round-trip preserves all fields
        restored = TryOnQueuedTask.from_wire_payload(task.to_wire_envelope())
        assert restored == task

        # Execute consumer against mocked :4019 worker and verify JSON body received by worker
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

        assert mock_client.post.await_count == 1
        assert mock_client.post.call_args.args[0] == "http://127.0.0.1:4019/worker/synthesize-hd"
        worker_payload = mock_client.post.call_args.kwargs["json"]
        assert worker_payload["pose_landmarks"] == pose_list
        assert worker_payload["garment_category"] == "OVERALL"
        assert worker_payload["requires_full_body_framing"] is True


# =============================================================================
# 4. Phase P2 Optional Studio Pro Upgrade (`FASHN v1.6`)
# =============================================================================


class TestFashnStudioProV16Upgrade:
    async def test_fashn_defaults_to_tryon_v16_and_supports_override(self) -> None:
        assert DEFAULT_FASHN_MODEL == "tryon-v1.6"
        assert Settings(_env_file=None).fashn_model == "tryon-v1.6"

        fashn_default = FashnVtonProvider(api_key="fashn-studio-pro-key")
        assert fashn_default.model_name == "tryon-v1.6"

        fashn_override = FashnVtonProvider(api_key="fashn-studio-pro-key", model_name="tryon-v1.5")
        assert fashn_override.model_name == "tryon-v1.5"

        # Factory wires tryon-v1.6 cleanly into CompositeVtonRouter (with ZERO 2D paste fallback!)
        router = get_vton_provider("fashn", fashn_api_key="fashn-studio-pro-key")
        assert isinstance(router, CompositeVtonRouter)
        assert router.allow_photometric_fallback is False
        assert router.fashn_provider is not None
        assert router.fashn_provider.model_name == "tryon-v1.6"
        snap = router.status_snapshot()
        assert snap["tiers"]["tier1_fashn"]["model"] == "tryon-v1.6"

        # Verify actual HTTP POST body to api.fashn.ai/v1/run uses model_name="tryon-v1.6"
        webp_out = make_image_bytes(width=768, height=1024, fmt="WEBP")
        req = TryOnGenerationRequest(
            person_bytes=make_synthetic_portrait_bytes(),
            garment_bytes=make_synthetic_garment_rgba_bytes(),
            cloth_type="overall",
            garment_name="Đầm Dự Tiệc Lụa Satin",
        )
        f_client = AsyncMock()
        f_post = MagicMock(status_code=200)
        f_post.json.return_value = {"id": "pred-v16"}
        f_st = MagicMock(status_code=200)
        f_st.json.return_value = {"status": "completed", "output": ["https://cdn.fashn.ai/v16.webp"]}

        async def _iter_webp():
            yield webp_out

        f_stream_resp = MagicMock(status_code=200, headers={"content-length": str(len(webp_out))})
        f_stream_resp.raise_for_status = MagicMock()
        f_stream_resp.aiter_bytes = _iter_webp
        f_stream_cm = AsyncMock()
        f_stream_cm.__aenter__.return_value = f_stream_resp
        f_client.post = AsyncMock(return_value=f_post)
        f_client.get = AsyncMock(return_value=f_st)
        f_client.stream = MagicMock(return_value=f_stream_cm)
        f_cm = AsyncMock()
        f_cm.__aenter__.return_value = f_client

        fake_public_dns = [(2, 1, 6, "", ("93.184.216.34", 443))]
        with (
            patch("app.providers.fashn_provider.httpx.AsyncClient", return_value=f_cm),
            patch("app.security.vton_security_shield.socket.getaddrinfo", return_value=fake_public_dns),
        ):
            res = await fashn_default.synthesize(req)

        assert res.provider_type == "FASHN_VTON"
        assert "tryon-v1.6" in res.notes
        sent_fashn_body = f_client.post.call_args.kwargs["json"]
        assert sent_fashn_body["model_name"] == "tryon-v1.6"
        assert sent_fashn_body["inputs"]["category"] == "one-pieces"

        # Self-hosted isolation remains 100% intact even if FASHN_API_KEY is supplied
        isolated = get_vton_provider(
            "auto",
            engine_strategy="self_hosted",
            fashn_api_key="must-not-wire",
            local_vton_endpoint="http://127.0.0.1:4019",
        )
        assert isinstance(isolated, CompositeVtonRouter)
        assert isolated.fashn_provider is None
        assert isolated.allow_photometric_fallback is False


# =============================================================================
# 5. Catalog Slot/Category Reconciliation & OUTFIT Lower Vision-Hint Isolation
# =============================================================================


class TestCatalogReconciliationAndOutfitVisionHints:
    async def test_reconcile_catalog_garment_slot_overrides_client_and_stays_fail_soft(
        self,
        memory_cache_quota: Any,
    ) -> None:
        worker = TryOnWorkerConsumer(
            rabbitmq_url="amqp://guest:guest@127.0.0.1:1",
            provider=MagicMock(),
            cache_quota=memory_cache_quota,
            catalog_url="http://127.0.0.1:4002",
        )

        # 1) Offline catalog stays fail-soft for unknown and custom product IDs
        offline_client = AsyncMock()
        offline_client.get = AsyncMock(side_effect=httpx.ConnectError("Connection refused"))
        offline_cm = AsyncMock()
        offline_cm.__aenter__.return_value = offline_client
        with patch("app.workers.consumer.httpx.AsyncClient", return_value=offline_cm):
            assert await worker.reconcile_catalog_garment_slot(
                "custom-garment-999", "lower", "LOWER"
            ) == ("lower", "LOWER")
            assert await worker.reconcile_catalog_garment_slot(
                "garment-lower", "lower", "LOWER"
            ) == ("lower", "LOWER")
            assert await worker.reconcile_catalog_garment_slot(
                "unknown-sku-offline", "lower", "LOWER"
            ) == ("lower", "LOWER")
        # Custom/garment prefixes must never trigger HTTP catalog refresh
        assert offline_client.get.await_count == 2  # only unknown-sku-offline hit the 2 endpoints

        # 2) Catalog refresh extracts tryonGarmentCategory & outfitSlot for id + slug
        catalog_resp = MagicMock(status_code=200)
        catalog_resp.json.return_value = {
            "data": {
                "items": [
                    {
                        "id": "27ada540-b4cf-490f-8ff1-4c0d6e324b75",
                        "slug": "ao-so-mi-tay-ngan-kaki-xam",
                        "tryonGarmentCategory": "UPPER",
                        "outfitSlot": "TOP",
                    },
                    {
                        "id": "jacket-jean-id",
                        "slug": "ao-khoac-jean-trucker",
                        "tryon_garment_category": "UPPER",
                        "outfit_slot": "OUTERWEAR",
                    },
                    {
                        "id": "trouser-non-branded-id",
                        "slug": "quan-tay-non-branded-030",
                        "tryonGarmentCategory": "LOWER",
                        "outfitSlot": "BOTTOM",
                    },
                    {
                        "id": "suit-overall-id",
                        "slug": "set-suit-nam",
                        "tryonGarmentCategory": "OVERALL",
                        "outfitSlot": "ONE_PIECE",
                    },
                    {
                        "id": "cap-acc-id",
                        "slug": "non-luoi-trai",
                        "tryonGarmentCategory": "NONE",
                        "outfitSlot": "HEADWEAR",
                    },
                ]
            }
        }
        ok_client = AsyncMock()
        ok_client.get = AsyncMock(return_value=catalog_resp)
        ok_cm = AsyncMock()
        ok_cm.__aenter__.return_value = ok_client
        with patch("app.workers.consumer.httpx.AsyncClient", return_value=ok_cm):
            assert await worker.reconcile_catalog_garment_slot(
                "27ada540-b4cf-490f-8ff1-4c0d6e324b75", "lower", "LOWER"
            ) == ("upper", "UPPER")
            # Cached hit by slug (no extra HTTP call within 90s TTL)
            assert await worker.reconcile_catalog_garment_slot(
                "ao-so-mi-tay-ngan-kaki-xam", "lower", "LOWER"
            ) == ("upper", "UPPER")
            assert await worker.reconcile_catalog_garment_slot(
                "jacket-jean-id", "lower", "LOWER"
            ) == ("outerwear", "UPPER")
            assert await worker.reconcile_catalog_garment_slot(
                "quan-tay-non-branded-030", "upper", "UPPER"
            ) == ("lower", "LOWER")
            assert await worker.reconcile_catalog_garment_slot(
                "suit-overall-id", "upper", "UPPER"
            ) == ("onePiece", "OVERALL")
            assert await worker.reconcile_catalog_garment_slot(
                "cap-acc-id", "upper", "UPPER"
            ) == ("upper", "NONE")
            # Unknown & custom remain fail-soft even when catalog cache is populated
            assert await worker.reconcile_catalog_garment_slot(
                "custom-garment-abc", "lower", "LOWER"
            ) == ("lower", "LOWER")
            assert await worker.reconcile_catalog_garment_slot(
                "not-in-catalog", "lower", "LOWER"
            ) == ("lower", "LOWER")
        assert ok_client.get.await_count == 2  # single _refresh_catalog_cache pass

    async def test_api_synthesize_and_live_rig_reconcile_catalog_slot_and_reject_none(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
        tmp_path: Any,
    ) -> None:
        from sqlalchemy import select
        from app.db.models import TryOnJob, TryOnSession

        settings = Settings(
            _env_file=None,
            tryon_enable_background_purge=False,
            tryon_engine_strategy="self_hosted",
            tryon_allow_zerogpu_fallback=False,
            local_vton_endpoint="http://127.0.0.1:4019",
            local_vton_worker_secret="tryvibe-local-vton-secret-dev",
            tryon_tmp_dir=str(tmp_path / "tmp"),
            gradio_temp_dir=str(tmp_path / "gradio-tmp"),
        )
        app = create_app(settings=settings)
        app.state.db = isolated_db
        app.state.minio = fake_minio
        app.state.cache_quota = memory_cache_quota
        local_provider = LocalGpuVtonProvider(
            endpoint_url="http://127.0.0.1:4019",
            worker_secret="tryvibe-local-vton-secret-dev",
        )
        app.state.provider = local_provider

        enqueued_tasks: list[TryOnQueuedTask] = []
        worker = TryOnWorkerConsumer(
            rabbitmq_url="amqp://guest:guest@127.0.0.1:1",
            provider=local_provider,
            cache_quota=memory_cache_quota,
            db=isolated_db,
            minio=fake_minio,  # type: ignore[arg-type]
        )
        worker._catalog_meta_cache = {
            "27ada540-b4cf-490f-8ff1-4c0d6e324b75": ("UPPER", "TOP"),
            "catalog-acc-none-id": ("NONE", "ACCESSORY"),
        }
        worker._emit_realtime_event = AsyncMock()  # type: ignore[method-assign]

        async def _capture_enqueue(item: TryOnQueuedTask) -> None:
            enqueued_tasks.append(item)

        worker.enqueue = _capture_enqueue  # type: ignore[method-assign]
        app.state.worker_consumer = worker

        person_b64 = "data:image/png;base64," + base64.b64encode(
            make_synthetic_portrait_bytes()
        ).decode("ascii")
        garment_b64 = "data:image/png;base64," + base64.b64encode(
            make_synthetic_garment_rgba_bytes()
        ).decode("ascii")

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            # 1) Client mistakenly sends slot="lower" + garmentCategory="LOWER" for khaki shirt
            resp = await client.post(
                "/v1/tryon/synthesize",
                json={
                    "personImageDataUrl": person_b64,
                    "privacyConsent": True,
                    "garmentCategory": "LOWER",
                    "garments": [
                        {
                            "productId": "27ada540-b4cf-490f-8ff1-4c0d6e324b75",
                            "variantId": "var-kaki-m",
                            "slot": "lower",
                            "garmentCategory": "LOWER",
                            "name": "Áo Sơ Mi Tay Ngắn Vải Kaki",
                            "garmentImageUrl": garment_b64,
                        }
                    ],
                },
            )
            assert resp.status_code == 202
            job_id = resp.json()["jobId"]

            # 2) Catalog NONE SKU fails fast with 422 even when client sends slot="upper"
            resp_none = await client.post(
                "/v1/tryon/synthesize",
                json={
                    "personImageDataUrl": person_b64,
                    "privacyConsent": True,
                    "garments": [
                        {
                            "productId": "catalog-acc-none-id",
                            "slot": "upper",
                            "garmentCategory": "UPPER",
                            "name": "Phụ Kiện Thời Trang",
                            "garmentImageUrl": garment_b64,
                        }
                    ],
                },
            )
            assert resp_none.status_code == 422
            assert resp_none.json()["code"] == "TRYON_GARMENT_NOT_SUPPORTED"

            # 3) Live 3D Mirror rig reconciles erroneous slot="lower" -> "upper" (zOrder=3)
            resp_rig = await client.post(
                "/v1/tryon/live-garment-rig",
                json={
                    "garments": [
                        {
                            "productId": "27ada540-b4cf-490f-8ff1-4c0d6e324b75",
                            "variantId": "var-kaki-m",
                            "slot": "lower",
                            "name": "Áo Sơ Mi Tay Ngắn Vải Kaki",
                            "garmentRgbaDataUrl": garment_b64,
                        }
                    ]
                },
            )
            assert resp_rig.status_code == 200
            rig_layer = resp_rig.json()["layers"][0]
            assert rig_layer["slot"] == "upper"
            assert rig_layer["zOrder"] == 3

        assert len(enqueued_tasks) == 1
        task = enqueued_tasks[0]
        assert task.upper_product_id == "27ada540-b4cf-490f-8ff1-4c0d6e324b75"
        assert task.lower_product_id is None
        assert task.garment_category == "UPPER"
        assert task.garments[0]["slot"] == "upper"
        assert task.garments[0]["garmentCategory"] == "UPPER"

        async with isolated_db.session() as db_sess:
            sess_row = await db_sess.get(TryOnSession, job_id)
            assert sess_row is not None
            assert sess_row.upper_product_id == "27ada540-b4cf-490f-8ff1-4c0d6e324b75"
            assert sess_row.lower_product_id is None
            job_row = (
                await db_sess.execute(select(TryOnJob).where(TryOnJob.session_id == job_id))
            ).scalar_one()
            assert job_row.garment_category == "UPPER"

    async def test_outfit_pipeline_strips_sleeve_style_hint_only_on_lower_step(
        self,
        isolated_db: Any,
        memory_cache_quota: Any,
        fake_minio: FakeMinioStorageClient,
    ) -> None:
        local_provider = LocalGpuVtonProvider(
            endpoint_url="http://127.0.0.1:4019",
            worker_secret="tryvibe-local-vton-secret-dev",
        )
        worker = TryOnWorkerConsumer(
            rabbitmq_url="amqp://guest:guest@127.0.0.1:1",
            provider=local_provider,
            cache_quota=memory_cache_quota,
            db=isolated_db,
            minio=fake_minio,  # type: ignore[arg-type]
        )
        worker._catalog_meta_cache = {
            "shirt-short-sleeve-id": ("UPPER", "TOP"),
            "trouser-long-id": ("LOWER", "BOTTOM"),
        }
        worker._emit_realtime_event = AsyncMock()  # type: ignore[method-assign]

        person_key = "uploads/outfit-person.webp"
        await fake_minio.put_object_bytes(
            key=person_key,
            data=make_synthetic_portrait_bytes(),
            content_type="image/png",
        )
        garment_b64 = "data:image/png;base64," + base64.b64encode(
            make_synthetic_garment_rgba_bytes()
        ).decode("ascii")

        original_hints = {
            "sleeveStyleHint": "short_sleeve",
            "severeBacklitDetected": True,
        }
        task = TryOnQueuedTask(
            session_id="sess-outfit-sleeve-isolation",
            temp_image_id="tmp-outfit-1",
            object_key=person_key,
            cache_hash="hash-outfit-1",
            mode="OUTFIT",
            upper_product_id="shirt-short-sleeve-id",
            upper_variant_id="var-u1",
            lower_product_id="trouser-long-id",
            lower_variant_id="var-l1",
            one_piece_product_id=None,
            one_piece_variant_id=None,
            user_id="user-1",
            guest_session_id=None,
            ip_address="127.0.0.1",
            loyalty_tier=None,
            correlation_id="corr-outfit-1",
            vision_hints=original_hints,
            is_stage2=True,
            cache_key="tryon:v2:outfit-test",
            person_frame_sha256="sha-outfit-1",
            garments=(
                {
                    "productId": "shirt-short-sleeve-id",
                    "variantId": "var-u1",
                    "slot": "upper",
                    "garmentCategory": "UPPER",
                    "name": "Áo Sơ Mi Tay Ngắn",
                    "garmentImageUrl": garment_b64,
                },
                {
                    "productId": "trouser-long-id",
                    "variantId": "var-l1",
                    "slot": "lower",
                    "garmentCategory": "LOWER",
                    "name": "Quần Tây Dài Công Sở",
                    "garmentImageUrl": garment_b64,
                },
            ),
        )

        webp_out = make_image_bytes(width=768, height=1024, fmt="WEBP")
        sent_payloads: list[dict[str, Any]] = []

        async def _capture_post(url: str, *args: Any, **kwargs: Any) -> MagicMock:
            if url.endswith("/worker/synthesize-hd"):
                sent_payloads.append(kwargs["json"])
            return MagicMock(
                status_code=200,
                headers={"content-type": "image/webp", "x-tryon-engine": "SELF_HOSTED_CATVTON_LOCAL"},
                content=webp_out,
            )

        mock_client = AsyncMock()
        mock_client.post = AsyncMock(side_effect=_capture_post)
        mock_client.get = AsyncMock(return_value=MagicMock(status_code=404))
        mock_cm = AsyncMock()
        mock_cm.__aenter__.return_value = mock_client

        with patch("app.providers.local_gpu_provider.httpx.AsyncClient", return_value=mock_cm):
            await worker.execute_session(task)

        assert len(sent_payloads) == 2
        step1_payload, step2_payload = sent_payloads
        assert step1_payload["cloth_type"] == "upper"
        assert step1_payload["visionHints"] == {
            "sleeveStyleHint": "short_sleeve",
            "severeBacklitDetected": True,
        }
        assert step2_payload["cloth_type"] == "lower"
        assert "sleeveStyleHint" not in step2_payload["visionHints"]
        assert "sleeve_style_hint" not in step2_payload["visionHints"]
        assert step2_payload["visionHints"] == {"severeBacklitDetected": True}
        # Original task hints must not be mutated
        assert task.vision_hints == {
            "sleeveStyleHint": "short_sleeve",
            "severeBacklitDetected": True,
        }
