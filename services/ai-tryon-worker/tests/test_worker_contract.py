from __future__ import annotations

import base64
import io
import json
import sys
import time
from pathlib import Path
from unittest.mock import AsyncMock

import cv2
import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

WORKER_ROOT = Path(__file__).resolve().parents[1]
if str(WORKER_ROOT) not in sys.path:
    sys.path.insert(0, str(WORKER_ROOT))

from app.catvton_engine import (
    ENGINE_NAME,
    CatVtonLocal4GbEngine,
    SynthesisOutput,
    WorkerReadinessSnapshot,
    _fit_rgb_preserve_aspect,
    _pad_rgb_preserve_aspect,
    _step_diffusion_scheduler,
    restore_face_and_upscale_clean_webp,
)
from app.config import WorkerSettings
from app.mask_generator import (
    POSE_TOO_CLOSE_WARNING,
    MaskGenerationResult,
    OfflineAgnosticMaskGenerator,
)
from app.main import WORKER_SECRET_HEADER, create_worker_app


def _make_portrait_rgb(width: int = 512, height: int = 680) -> np.ndarray:
    """Create a synthetic standing portrait with clear skin head/neck/arms and dark torso."""
    arr = np.full((height, width, 3), (242, 239, 233), dtype=np.uint8)
    # Head (warm skin tone)
    cv2.ellipse(arr, (width // 2, int(height * 0.15)), (40, 50), 0, 0, 360, (218, 178, 152), -1)
    # Hair crown
    cv2.ellipse(arr, (width // 2, int(height * 0.10)), (44, 28), 0, 180, 360, (42, 34, 30), -1)
    # Neck
    cv2.rectangle(
        arr,
        (width // 2 - 18, int(height * 0.21)),
        (width // 2 + 18, int(height * 0.28)),
        (214, 174, 148),
        -1,
    )
    # Upper shirt (navy)
    cv2.rectangle(
        arr,
        (int(width * 0.28), int(height * 0.29)),
        (int(width * 0.72), int(height * 0.62)),
        (38, 48, 68),
        -1,
    )
    # Forearms / hands (skin)
    cv2.rectangle(
        arr,
        (int(width * 0.19), int(height * 0.48)),
        (int(width * 0.27), int(height * 0.72)),
        (214, 174, 148),
        -1,
    )
    cv2.rectangle(
        arr,
        (int(width * 0.73), int(height * 0.48)),
        (int(width * 0.81), int(height * 0.72)),
        (214, 174, 148),
        -1,
    )
    # Lower trousers (charcoal)
    cv2.rectangle(
        arr,
        (int(width * 0.32), int(height * 0.62)),
        (int(width * 0.68), int(height * 0.96)),
        (58, 62, 70),
        -1,
    )
    return arr


def _encode_png(arr: np.ndarray) -> bytes:
    buf = io.BytesIO()
    Image.fromarray(arr, mode="RGB").save(buf, format="PNG")
    return buf.getvalue()


def _make_garment_png(width: int = 512, height: int = 680) -> bytes:
    arr = np.full((height, width, 3), (248, 248, 248), dtype=np.uint8)
    arr[80:580, 120:392] = (182, 46, 62)  # Burgundy silk top
    return _encode_png(arr)


def _build_isolated_settings(tmp_path: Path) -> WorkerSettings:
    models_dir = tmp_path / "ai-models"
    models_dir.mkdir(parents=True, exist_ok=True)
    tmp_dir = tmp_path / "tmp"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    return WorkerSettings(
        _env_file=None,
        local_vton_worker_port=4019,
        local_vton_worker_secret="test-local-vton-secret-2026",
        local_vton_models_dir=str(models_dir),
        local_vton_lora_path=str(models_dir / "tryvibe-vton-lora" / "tryvibe_catvton_lora.safetensors"),
        local_vton_segformer_onnx=str(models_dir / "segformer-clothes" / "segformer_b0_clothes.onnx"),
        local_vton_tmp_dir=str(tmp_dir),
        local_vton_idle_unload_seconds=60,
        local_vton_infer_width=512,
        local_vton_infer_height=680,
        local_vton_steps=24,
        local_vton_guidance_scale=2.5,
    )


class TestLocalWorkerContract:
    def test_health_contract_reports_offline_mode_and_missing_artifacts(self, tmp_path: Path) -> None:
        settings = _build_isolated_settings(tmp_path)
        app = create_worker_app(settings=settings)

        with TestClient(app) as client:
            resp = client.get("/health")
            assert resp.status_code == 200
            data = resp.json()

            assert data["ok"] is True
            assert data["mode"] == "SELF_HOSTED_OFFLINE"
            assert isinstance(data["gpuName"], str)
            assert isinstance(data["vramTotalMb"], int)
            assert isinstance(data["vramFreeMb"], int)
            assert isinstance(data["cudaAvailable"], bool)
            assert data["weightsReady"] is False
            assert data["loraLoaded"] is False
            assert data["segformerOnnxReady"] is False
            assert data["inferResolution"] == "512x680 -> 768x1024"
            assert data["idleUnloadSeconds"] == 60
            assert isinstance(data["missingArtifacts"], list)
            assert any("sd15-inpainting" in item for item in data["missingArtifacts"])
            assert any("catvton-attn" in item for item in data["missingArtifacts"])

    def test_rejects_missing_or_invalid_worker_secret_with_401(self, tmp_path: Path) -> None:
        settings = _build_isolated_settings(tmp_path)
        app = create_worker_app(settings=settings)
        portrait_b64 = base64.b64encode(_encode_png(_make_portrait_rgb())).decode("ascii")
        garment_b64 = base64.b64encode(_make_garment_png()).decode("ascii")
        body = {
            "human_image_b64": portrait_b64,
            "garment_image_b64": garment_b64,
            "cloth_type": "upper",
        }

        with TestClient(app) as client:
            # Missing secret on /worker/synthesize-hd -> 401
            r_missing = client.post("/worker/synthesize-hd", json=body)
            assert r_missing.status_code == 401
            assert r_missing.json()["code"] == "INVALID_WORKER_SECRET"

            # Wrong secret on /worker/synthesize-hd -> 401
            r_wrong = client.post(
                "/worker/synthesize-hd",
                json=body,
                headers={WORKER_SECRET_HEADER: "wrong-secret"},
            )
            assert r_wrong.status_code == 401
            assert r_wrong.json()["code"] == "INVALID_WORKER_SECRET"

            # Wrong secret on /worker/unload -> 401
            r_unload_bad = client.post(
                "/worker/unload",
                headers={WORKER_SECRET_HEADER: "bad"},
            )
            assert r_unload_bad.status_code == 401

    def test_rejects_invalid_magic_bytes_with_400(self, tmp_path: Path) -> None:
        settings = _build_isolated_settings(tmp_path)
        app = create_worker_app(settings=settings)
        headers = {WORKER_SECRET_HEADER: settings.local_vton_worker_secret}
        valid_b64 = base64.b64encode(_make_garment_png()).decode("ascii")
        spoofed_txt_b64 = base64.b64encode(b"this is plain text masquerading as jpg!").decode("ascii")
        spoofed_jpg_hdr_b64 = base64.b64encode(b"\xff\xd8\xff\xe0\x00\x10JFIF" + b"\x00" * 40).decode("ascii")

        with TestClient(app) as client:
            # Spoofed person bytes (JSON)
            r1 = client.post(
                "/worker/synthesize-hd",
                headers=headers,
                json={
                    "human_image_b64": spoofed_txt_b64,
                    "garment_image_b64": valid_b64,
                    "cloth_type": "upper",
                },
            )
            assert r1.status_code == 400
            assert r1.json()["code"] == "INVALID_IMAGE_MAGIC_BYTES"

            # Spoofed garment bytes with fake JPEG header (JSON)
            r2 = client.post(
                "/worker/synthesize-hd",
                headers=headers,
                json={
                    "human_image_b64": valid_b64,
                    "garment_image_b64": spoofed_jpg_hdr_b64,
                    "cloth_type": "upper",
                },
            )
            assert r2.status_code == 400
            assert r2.json()["code"] == "INVALID_IMAGE_MAGIC_BYTES"

            # Spoofed multipart upload -> 400
            r3 = client.post(
                "/worker/synthesize-hd",
                headers=headers,
                files={
                    "person_image": ("fake.jpg", b"<html><script>alert(1)</script></html>", "image/jpeg"),
                    "garment_image": ("garment.png", _make_garment_png(), "image/png"),
                },
                data={"cloth_type": "upper"},
            )
            assert r3.status_code == 400
            assert r3.json()["code"] == "INVALID_IMAGE_MAGIC_BYTES"

    def test_returns_503_weights_not_installed_with_zero_fake_overlay(self, tmp_path: Path) -> None:
        settings = _build_isolated_settings(tmp_path)
        app = create_worker_app(settings=settings)
        headers = {WORKER_SECRET_HEADER: settings.local_vton_worker_secret}
        portrait_b64 = base64.b64encode(_encode_png(_make_portrait_rgb())).decode("ascii")
        garment_b64 = base64.b64encode(_make_garment_png()).decode("ascii")

        with TestClient(app) as client:
            resp = client.post(
                "/worker/synthesize-hd",
                headers=headers,
                json={
                    "human_image_b64": portrait_b64,
                    "garment_image_b64": garment_b64,
                    "cloth_type": "upper",
                },
            )
            assert resp.status_code == 503
            body = resp.json()
            assert body["ok"] is False
            assert body["code"] == "LOCAL_VTON_WEIGHTS_NOT_INSTALLED"
            assert isinstance(body["missingArtifacts"], list)
            assert len(body["missingArtifacts"]) >= 2

    def test_offline_mask_generator_shape_dilation_and_strict_face_protection(self) -> None:
        portrait_rgb = _make_portrait_rgb(width=512, height=680)
        generator = OfflineAgnosticMaskGenerator(segformer_onnx_path=None, dilation_px=16)
        assert generator.segformer_onnx_ready is False

        for cloth_type in ("upper", "lower", "overall", "outerwear"):
            res = generator.generate(portrait_rgb, cloth_type=cloth_type)
            assert res.backend == "opencv_anatomical_skin_guard"
            assert res.binary_mask.shape == (680, 512)
            assert res.soft_mask.shape == (680, 512)
            assert res.mask_pil.size == (512, 680)
            assert res.masked_ratio > 0.05
            assert res.face_protected_pixels > 1000

            # CRITICAL: Zero overlap between generated clothing mask and protected face/neck region!
            overlap = int(np.count_nonzero((res.binary_mask > 0) & (res.face_protect_mask > 0)))
            assert overlap == 0
            # Soft mask is strictly 0.0 inside protected face core
            assert float(res.soft_mask[res.face_protect_mask > 0].max()) == 0.0

        # Post-processing face restore + Lanczos upscale 512x680 -> 768x1024 strips EXIF -> clean WebP
        upper_mask = generator.generate(portrait_rgb, cloth_type="upper")
        orig_512 = Image.fromarray(portrait_rgb, mode="RGB")
        orig_hd = orig_512.resize((768, 1024), Image.Resampling.LANCZOS)
        synth_512 = Image.new("RGB", (512, 680), (180, 42, 60))

        webp_bytes = restore_face_and_upscale_clean_webp(
            orig_person_infer_rgb=orig_512,
            orig_person_hd_rgb=orig_hd,
            synthesized_infer_rgb=synth_512,
            mask_result=upper_mask,
            output_size=(768, 1024),
        )
        assert webp_bytes[:4] == b"RIFF" and webp_bytes[8:12] == b"WEBP"
        with Image.open(io.BytesIO(webp_bytes)) as out_img:
            assert out_img.format == "WEBP"
            assert out_img.size == (768, 1024)
            assert len(out_img.getexif()) == 0
            # Face center pixel matches original warm skin tone, NOT burgundy synthesized cloth!
            face_px = out_img.getpixel((768 // 2, int(1024 * 0.15)))
            assert abs(face_px[0] - 218) < 12 and abs(face_px[1] - 178) < 12

    def test_synthesize_hd_success_telemetry_headers_and_idle_unload(self, tmp_path: Path) -> None:
        settings = _build_isolated_settings(tmp_path)
        engine = CatVtonLocal4GbEngine(settings=settings)

        # Build valid 768x1024 clean WebP bytes for mocked ready engine synthesis
        buf = io.BytesIO()
        Image.new("RGB", (768, 1024), (210, 198, 186)).save(buf, format="WEBP", quality=90)
        sample_webp = buf.getvalue()

        engine.synthesize = AsyncMock(  # type: ignore[method-assign]
            return_value=SynthesisOutput(
                webp_bytes=sample_webp,
                width=768,
                height=1024,
                latency_ms=14250,
                vram_peak_mb=3180,
                engine=ENGINE_NAME,
                lora_loaded=True,
                mask_backend="segformer_onnx",
                cloth_type="upper",
            )
        )

        app = create_worker_app(settings=settings, engine=engine)
        headers = {WORKER_SECRET_HEADER: settings.local_vton_worker_secret}
        portrait_b64 = base64.b64encode(_encode_png(_make_portrait_rgb())).decode("ascii")
        garment_b64 = base64.b64encode(_make_garment_png()).decode("ascii")

        with TestClient(app) as client:
            # 1) Raw WebP response + telemetry headers
            r_webp = client.post(
                "/worker/synthesize-hd",
                headers=headers,
                json={
                    "human_image_b64": portrait_b64,
                    "garment_image_b64": garment_b64,
                    "cloth_type": "upper",
                },
            )
            assert r_webp.status_code == 200
            assert r_webp.headers["content-type"].startswith("image/webp")
            assert r_webp.headers["x-tryon-engine"] == "SELF_HOSTED_CATVTON_LOCAL"
            assert r_webp.headers["x-tryon-latency-ms"] == "14250"
            assert r_webp.headers["x-tryon-vram-peak-mb"] == "3180"
            assert r_webp.content[:4] == b"RIFF" and r_webp.content[8:12] == b"WEBP"

            # 2) JSON response mode + telemetry headers
            r_json = client.post(
                "/worker/synthesize-hd",
                headers=headers,
                json={
                    "human_image_b64": portrait_b64,
                    "garment_image_b64": garment_b64,
                    "cloth_type": "upper",
                    "response_format": "json",
                },
            )
            assert r_json.status_code == 200
            jdata = r_json.json()
            assert jdata["ok"] is True
            assert jdata["engine"] == "SELF_HOSTED_CATVTON_LOCAL"
            assert jdata["vram_peak_mb"] == 3180
            assert base64.b64decode(jdata["image_base64"])[:4] == b"RIFF"

            # 3) Idle auto-unload watchdog releases simulated loaded pipeline after 60s
            engine._pipe = object()
            engine._lora_loaded = True
            engine._last_used_at = time.monotonic() - 120.0
            assert engine.maybe_unload_if_idle() is True
            assert engine.pipeline_loaded is False
            assert engine.lora_loaded is False

            # 4) Manual POST /worker/unload endpoint works with valid secret
            engine._pipe = object()
            r_unload = client.post("/worker/unload", headers=headers)
            assert r_unload.status_code == 200
            assert r_unload.json()["ok"] is True
            assert r_unload.json()["wasLoaded"] is True
            assert engine.pipeline_loaded is False

    def test_webrtc_stream_offer_enforces_secret_40s_cap_and_honest_503_on_4gb_laptop(
        self, tmp_path: Path
    ) -> None:
        settings = _build_isolated_settings(tmp_path)
        app = create_worker_app(settings=settings)
        headers = {WORKER_SECRET_HEADER: settings.local_vton_worker_secret}

        with TestClient(app) as client:
            # 1) Missing secret -> 401
            r_unauth = client.post(
                "/v1/vton/stream/offer",
                json={"sdp": "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n", "type": "offer"},
            )
            assert r_unauth.status_code == 401
            assert r_unauth.json()["code"] == "INVALID_WORKER_SECRET"

            # 2) Missing SDP -> 400
            r_bad = client.post(
                "/v1/vton/stream/offer",
                headers=headers,
                json={"sdp": "", "type": "offer"},
            )
            assert r_bad.status_code == 400
            assert r_bad.json()["code"] == "INVALID_STREAM_OFFER"

            # 3) Valid SDP offer on 4 GB VRAM laptop without REMOTE_STREAM_VTON_URL -> honest 503
            r_503 = client.post(
                "/v1/vton/stream/offer",
                headers=headers,
                json={
                    "sessionId": "stream-sess-4gb-test",
                    "sdp": "v=0\r\no=- 4611731400430051336 2 IN IP4 127.0.0.1\r\n",
                    "type": "offer",
                    "maxSeconds": 999,
                },
            )
            assert r_503.status_code == 503
            body = r_503.json()
            assert body["ok"] is False
            assert body["code"] == "REMOTE_STREAM_GPU_REQUIRED"
            assert body["fallbackMode"] == "SELF_HOSTED_OFFLINE_HD"
            assert body["streamMaxSeconds"] == 40  # Clamped strictly to TRYON_STREAM_MAX_SECONDS=40

    def test_upper_and_overall_segformer_masks_include_upper_arms_protect_face_hair_hands_and_closeup_guard(
        self,
    ) -> None:
        """
        Regression test for Stage 1 '4 Arms' & 'Red Polo Sleeve Bleed' bug:
        - ATR-18 upper / outerwear / overall masks MUST include upper/mid arms (14, 15) and close
          shoulder-to-armpit gaps while strictly protecting Face (11), Hair (2), and bottom ~18% hands.
        - TryVibe-8 upper / overall masks MUST include upper/mid ARMS (2) while protecting FACE (1) & hands.
        - Close-up pose guard MUST trigger Vietnamese guidance when Face height > 34% or shoulders clip edges.
        """
        h, w = 680, 512
        portrait_rgb = _make_portrait_rgb(width=w, height=h)
        generator = OfflineAgnosticMaskGenerator(segformer_onnx_path=None, dilation_px=12)

        # Build synthetic ATR-18 semantic map: seated user in short-sleeve red polo with bare arms spread
        atr_pred = np.zeros((h, w), dtype=np.uint8)
        atr_pred[40:100, 210:302] = 2     # Hair
        atr_pred[95:175, 220:292] = 11    # Face (80px / 680px = 11.8% <= 34%)
        atr_pred[195:420, 155:357] = 4    # Upper-clothes (short-sleeve polo torso)
        atr_pred[420:650, 175:337] = 6    # Pants
        # Bare Left-arm (14) & Right-arm (15) extending from shoulders/short-sleeves down to hands (y=230..480, bh=250)
        # Bottom 18% of bh=250 -> last 45px (y=435..480) = hands/wrists MUST stay protected!
        atr_pred[230:480, 95:145] = 14    # Left-arm (separated by a 10px armpit gap from torso x=155!)
        atr_pred[230:480, 367:417] = 15   # Right-arm (separated by a 10px armpit gap from torso x=357!)

        for ct in ("upper", "outerwear", "overall"):
            built = generator._build_segformer_masks_from_pred(atr_pred, 18, ct)
            assert built is not None

            generator._run_segformer_onnx = lambda _rgb, cloth_type, _pred=atr_pred: (  # type: ignore[method-assign]
                generator._build_segformer_masks_from_pred(_pred, 18, cloth_type)
            )
            res = generator.generate(portrait_rgb, cloth_type=ct)
            assert res.backend == "segformer_onnx"
            assert res.pose_too_close is False
            assert res.pose_warning is None

            # 1) Upper/mid arms (14 & 15, e.g. y=270..380) MUST be masked (no 4-arms artifact!)
            left_upper_arm_cov = float(np.mean(res.binary_mask[270:380, 105:135] > 0))
            right_upper_arm_cov = float(np.mean(res.binary_mask[270:380, 377:407] > 0))
            assert left_upper_arm_cov > 0.95, f"{ct}: left upper arm not masked ({left_upper_arm_cov})"
            assert right_upper_arm_cov > 0.95, f"{ct}: right upper arm not masked ({right_upper_arm_cov})"

            # 2) Armpit/short-sleeve gap (x=146..154, y=240..300) closed cleanly by elliptical envelope!
            armpit_gap_cov = float(np.mean(res.binary_mask[240:300, 146:154] > 0))
            assert armpit_gap_cov > 0.90, f"{ct}: shoulder-armpit gap not closed ({armpit_gap_cov})"

            # 3) Face (11) & Hair (2) strictly protected (ZERO masked pixels!)
            face_hair = (atr_pred == 11) | (atr_pred == 2)
            assert int(np.count_nonzero((res.binary_mask > 0) & face_hair)) == 0
            assert float(res.soft_mask[face_hair].max()) == 0.0

            # 4) Bottom ~18% hands/wrists (y=445..479 on left & right arms) strictly protected!
            hands_core = np.zeros((h, w), dtype=bool)
            hands_core[445:479, 95:145] = True
            hands_core[445:479, 367:417] = True
            assert int(np.count_nonzero((res.binary_mask > 0) & hands_core)) == 0
            assert float(res.soft_mask[hands_core].max()) == 0.0
            assert int(np.count_nonzero((res.face_protect_mask > 0) & hands_core)) > 1000

        # ATR-18 'lower' MUST NOT mask upper bare arms (14, 15)
        res_lower = generator.generate(portrait_rgb, cloth_type="lower")
        assert float(np.mean(res_lower.binary_mask[240:340, 100:140] > 0)) == 0.0

        # TryVibe-8 semantic map: class 1=FACE, 2=ARMS, 3=UPPER, 4=LOWER
        tv8_pred = np.zeros((h, w), dtype=np.uint8)
        tv8_pred[80:170, 215:297] = 1     # FACE
        tv8_pred[195:420, 155:357] = 3    # UPPER
        tv8_pred[420:650, 175:337] = 4    # LOWER
        tv8_pred[230:480, 95:145] = 2     # Left ARM
        tv8_pred[230:480, 367:417] = 2    # Right ARM
        generator._run_segformer_onnx = lambda _rgb, cloth_type, _pred=tv8_pred: (  # type: ignore[method-assign]
            generator._build_segformer_masks_from_pred(_pred, 8, cloth_type)
        )
        res_tv8 = generator.generate(portrait_rgb, cloth_type="upper")
        assert float(np.mean(res_tv8.binary_mask[270:380, 105:135] > 0)) > 0.95
        assert int(np.count_nonzero((res_tv8.binary_mask > 0) & (tv8_pred == 1))) == 0
        assert int(np.count_nonzero((res_tv8.binary_mask > 0) & (res_tv8.face_protect_mask > 0))) == 0
        assert int(np.count_nonzero(res_tv8.binary_mask[445:479, 95:145] > 0)) == 0

        # Close-up Pose Guard #1: Face height > 34% of frame height (e.g. 260 / 680 = 38.2%)
        closeup_face_pred = atr_pred.copy()
        closeup_face_pred[40:300, 170:342] = 11
        generator._run_segformer_onnx = lambda _rgb, cloth_type, _pred=closeup_face_pred: (  # type: ignore[method-assign]
            generator._build_segformer_masks_from_pred(_pred, 18, cloth_type)
        )
        res_closeup_face = generator.generate(portrait_rgb, cloth_type="upper")
        assert res_closeup_face.pose_too_close is True
        assert res_closeup_face.pose_warning == POSE_TOO_CLOSE_WARNING

        # Close-up Pose Guard #2: Shoulders clipped tightly against BOTH left & right frame edges
        clipped_pred = np.zeros((h, w), dtype=np.uint8)
        clipped_pred[60:170, 210:302] = 11   # Normal face height (16%)
        clipped_pred[200:520, 0:w] = 4       # Shoulders span full width touching x=0 and x=w-1
        generator._run_segformer_onnx = lambda _rgb, cloth_type, _pred=clipped_pred: (  # type: ignore[method-assign]
            generator._build_segformer_masks_from_pred(_pred, 18, cloth_type)
        )
        res_clipped = generator.generate(portrait_rgb, cloth_type="upper")
        assert res_clipped.pose_too_close is True
        assert res_clipped.pose_warning == POSE_TOO_CLOSE_WARNING

    def test_sleeve_aware_masking_distinguishes_sleeveless_gown_vs_long_sleeve_garment(self) -> None:
        """
        Regression test for P0 Sleeve-Aware Masking:
        - Sleeveless red satin gown (narrow torso + shoulder straps on cream studio backdrop) MUST be
          classified as `"sleeveless"` and MUST leave bare forearms exposed (unmasked) while erasing
          only the upper shoulder/short-sleeve band.
        - Long-sleeve blazer / cardigan MUST be classified as `"long_sleeve"` and mask full upper/mid
          arms down to organic wrists.
        """
        h, w = 680, 512
        portrait_rgb = _make_portrait_rgb(width=w, height=h)
        generator = OfflineAgnosticMaskGenerator(segformer_onnx_path=None, dilation_px=12)

        # 1) Synthetic sleeveless evening gown on cream studio backdrop (#E9DFCB)
        sleeveless_gown = np.full((680, 512, 3), (233, 223, 203), dtype=np.uint8)
        # Thin straps at top
        sleeveless_gown[60:120, 205:225] = (140, 24, 34)
        sleeveless_gown[60:120, 287:307] = (140, 24, 34)
        # Narrow column bodice + draped skirt (aspect ~ 180 / 560 = 0.32)
        sleeveless_gown[115:620, 170:342] = (156, 26, 38)
        assert generator._detect_garment_sleeve_style(sleeveless_gown) == "sleeveless"

        # 2) Synthetic long-sleeve cardigan with clearly separated sleeves
        long_sleeve_cardigan = np.full((680, 512, 3), (255, 255, 255), dtype=np.uint8)
        long_sleeve_cardigan[100:540, 175:337] = (72, 68, 64)   # Torso
        long_sleeve_cardigan[100:180, 80:432] = (72, 68, 64)    # Shoulders
        long_sleeve_cardigan[140:500, 75:135] = (72, 68, 64)    # Left long sleeve
        long_sleeve_cardigan[140:500, 377:437] = (72, 68, 64)   # Right long sleeve
        assert generator._detect_garment_sleeve_style(long_sleeve_cardigan) == "long_sleeve"

        # 3) Synthetic short-sleeve T-shape top
        short_sleeve_top = np.full((680, 512, 3), (255, 255, 255), dtype=np.uint8)
        short_sleeve_top[110:520, 170:342] = (46, 56, 78)       # Narrower torso
        short_sleeve_top[110:245, 75:437] = (46, 56, 78)        # Short-sleeve horizontal wings
        assert generator._detect_garment_sleeve_style(short_sleeve_top) == "short_sleeve"

        # Build ATR-18 segmentation map with short-sleeve torso (4), pants (6), and bare arms (14, 15)
        atr_pred = np.zeros((h, w), dtype=np.uint8)
        atr_pred[40:100, 210:302] = 2
        atr_pred[95:175, 220:292] = 11
        atr_pred[195:415, 160:352] = 4     # torso_h = 220 -> shoulder_y + 0.25*220 = 250
        atr_pred[415:655, 175:337] = 6
        atr_pred[215:485, 95:145] = 14     # Left bare arm (upper shoulder 215..250, bare forearm 280..440)
        atr_pred[215:485, 367:417] = 15    # Right bare arm

        def _fake_seg(
            _rgb: np.ndarray,
            cloth_type: str,
            *,
            sleeve_style: str = "long_sleeve",
            pose_landmarks: object = None,
            dilation_px: int | None = None,
        ):
            return generator._build_segformer_masks_from_pred(
                atr_pred,
                18,
                cloth_type,  # type: ignore[arg-type]
                sleeve_style=sleeve_style,  # type: ignore[arg-type]
                pose_landmarks=pose_landmarks,  # type: ignore[arg-type]
                dilation_px=dilation_px,
            )

        generator._run_segformer_onnx = _fake_seg  # type: ignore[method-assign]

        # Sleeveless gown MUST leave bare forearms (y=295..420) exposed (NOT masked!)
        res_sleeveless = generator.generate(
            portrait_rgb,
            cloth_type="overall",
            garment_image=sleeveless_gown,
        )
        assert res_sleeveless.sleeve_style == "sleeveless"
        left_forearm_masked = float(np.mean(res_sleeveless.binary_mask[295:420, 100:140] > 0))
        right_forearm_masked = float(np.mean(res_sleeveless.binary_mask[295:420, 372:412] > 0))
        assert left_forearm_masked == 0.0, f"Sleeveless dress masked left bare forearm ({left_forearm_masked})"
        assert right_forearm_masked == 0.0, f"Sleeveless dress masked right bare forearm ({right_forearm_masked})"
        # Upper shoulder cap (y=215..245) IS still erased cleanly
        assert float(np.mean(res_sleeveless.binary_mask[215:245, 105:135] > 0)) > 0.85

        # Long-sleeve cardigan MUST mask mid/forearms (y=295..420) down to organic wrists
        res_long = generator.generate(
            portrait_rgb,
            cloth_type="upper",
            garment_image=long_sleeve_cardigan,
        )
        assert res_long.sleeve_style == "long_sleeve"
        assert float(np.mean(res_long.binary_mask[295:410, 105:135] > 0)) > 0.95
        assert float(np.mean(res_long.binary_mask[295:410, 377:407] > 0)) > 0.95

    def test_chin_cut_erases_polo_collar_no_shoulder_hand_false_positive_and_constrained_shoulder_envelope(
        self,
    ) -> None:
        """
        Regression test for P0 Collar Bleed + Pale Shoulder Triangles + Upper-Shoulder Arm Bug:
        1. When SegFormer predicts `Face (11)` bleeding downward into the neck/polo collar (`y=48..198`
           overlapping `Upper-clothes (4)` at `y=165..420`), chin-line trim MUST erase the collar
           (`y=172..198`) while keeping face above chin + hair + sunglasses 100% protected.
        2. A small `Right-arm (15)` fragment sitting on the upper shoulder (`y=165..195 < 0.45*H`)
           MUST NEVER be flagged as `hands_protect` / `face_protect_mask`.
        3. `_apply_shoulder_armpit_closing_envelope` MUST NOT inflate upward by more than 5px into
           the wall background above sloping outer shoulders.
        """
        h, w = 680, 512
        portrait_rgb = _make_portrait_rgb(width=w, height=h)
        generator = OfflineAgnosticMaskGenerator(segformer_onnx_path=None, dilation_px=14)

        atr_pred = np.zeros((h, w), dtype=np.uint8)
        atr_pred[28:78, 206:306] = 2      # Hair
        atr_pred[88:106, 224:288] = 3     # Sunglasses
        # Face (11) bleeding 33px downward into neck & red polo collar (y=48..198, face_h=150 -> y_chin~165)
        atr_pred[48:198, 218:294] = 11
        # Sloping shoulders on Upper-clothes (4): center collar starts at y=165, outer shoulders slope down to y=218
        for x in range(145, 368):
            dx = abs(x - 256)
            sh_y = 165 + int(round((dx / 112.0) * 53.0))
            atr_pred[sh_y:420, x] = 4
        # Restore Face (11) overlap on collar region just like real SegFormer-B2!
        atr_pred[48:198, 224:288] = 11
        # Upper-shoulder stray arm fragment (y=170..196, well above 0.45*H=306!)
        atr_pred[170:196, 345:372] = 15

        # First verify _split_arms_upper_vs_hands produces ZERO hand_protect pixels on shoulder fragment
        upper_arms, hands_prot = generator._split_arms_upper_vs_hands(atr_pred, (14, 15))
        assert int(np.count_nonzero(hands_prot)) == 0
        assert int(np.count_nonzero(upper_arms[170:196, 345:372])) == (26 * 27)

        # Verify _apply_shoulder_armpit_closing_envelope respects <= 5px upward cap on sloping wall above shoulders
        base_cloth = (atr_pred == 4).astype(np.uint8) * 255
        closed = generator._apply_shoulder_armpit_closing_envelope(base_cloth, base_cloth, "upper")
        # At outer shoulder x=165 (dx=91 -> sh_y=208), wall pixels at y=170..198 (> 10px above shoulder!)
        # MUST remain 0 (no pale shoulder triangle bulging into wall!)
        assert int(np.count_nonzero(closed[170:198, 155:180])) == 0
        assert int(np.count_nonzero(closed[170:198, 332:357])) == 0

        # Run full generate() with pose nose/mouth/shoulder landmarks
        pose_lms = [
            {"index": 0, "x": 0.50, "y": 116 / h, "visibility": 0.99},   # nose
            {"index": 9, "x": 0.48, "y": 136 / h, "visibility": 0.98},   # mouth_left
            {"index": 10, "x": 0.52, "y": 136 / h, "visibility": 0.98},  # mouth_right
            {"index": 11, "x": 0.34, "y": 205 / h, "visibility": 0.95},  # left_shoulder
            {"index": 12, "x": 0.66, "y": 205 / h, "visibility": 0.95},  # right_shoulder
        ]
        generator._run_segformer_onnx = lambda _rgb, ct, **kw: (  # type: ignore[method-assign]
            generator._build_segformer_masks_from_pred(atr_pred, 18, ct, **kw)
        )
        res = generator.generate(portrait_rgb, cloth_type="upper", pose_landmarks=pose_lms)

        # Polo collar overlap zone (y=174..197, x=230..282) MUST be cleanly erased!
        collar_erased_cov = float(np.mean(res.binary_mask[174:197, 230:282] > 0))
        assert collar_erased_cov > 0.90, f"Old polo collar was NOT erased ({collar_erased_cov})"

        # Face upper/mid region (y=60..140), hair, and sunglasses MUST remain 100% protected!
        assert int(np.count_nonzero(res.binary_mask[60:140, 224:288])) == 0
        assert float(res.soft_mask[60:140, 224:288].max()) == 0.0
        assert int(np.count_nonzero((res.binary_mask > 0) & (atr_pred == 2))) == 0
        assert int(np.count_nonzero((res.binary_mask > 0) & (atr_pred == 3))) == 0

        # Upper-shoulder arm fragment MUST NOT be locked in face_protect_mask!
        assert int(np.count_nonzero(res.face_protect_mask[170:196, 345:372])) == 0

    def test_organic_wrist_protection_has_no_flat_guillotine_cut_and_aline_skirt_bridges_leg_gap_plus_bag(
        self,
    ) -> None:
        """
        Regression test for P0 Organic Wrist Mask + Hip Bag Absorption + A-Line Skirt Expansion:
        1. Lower arm (`y_max > 0.55*H`) hand protection MUST form an organic curved wrist contour
           (non-flat top boundary across columns, NOT a flat horizontal guillotine cut!).
        2. ATR class `16: Bag` contiguous with hip/skirt in `overall` MUST be absorbed (no square hole).
        3. `cloth_type == "overall"` MUST build an A-line convex-hull skirt filling the gap between
           separated left & right trouser legs down toward the hem.
        """
        h, w = 680, 512
        portrait_rgb = _make_portrait_rgb(width=w, height=h)
        generator = OfflineAgnosticMaskGenerator(segformer_onnx_path=None, dilation_px=12)

        atr_pred = np.zeros((h, w), dtype=np.uint8)
        atr_pred[40:100, 210:302] = 2
        atr_pred[95:168, 220:292] = 11
        atr_pred[195:395, 165:347] = 4     # Torso
        # Two SEPARATED trouser legs (6) with a 54px empty background gap between x=230..284!
        atr_pred[395:645, 170:230] = 6     # Left trouser leg
        atr_pred[395:645, 284:344] = 6     # Right trouser leg
        # Clutch / Bag (16) held right against right hip (contiguous with torso/pants)
        atr_pred[370:440, 325:365] = 16
        # Full hanging arm extending well below waist (y=220..500, y_max=499 > 0.55*680=374)
        atr_pred[220:500, 95:145] = 14

        # 1) Verify organic curved wrist cap (NOT a constant horizontal guillotine row!)
        _upper, hands_prot = generator._split_arms_upper_vs_hands(atr_pred, (14,))
        hand_cols = np.where(np.any(hands_prot > 0, axis=0))[0]
        assert len(hand_cols) >= 20
        top_ys = [int(np.where(hands_prot[:, x] > 0)[0][0]) for x in hand_cols]
        # Organic ellipse arches smoothly upward in the center vs outer edges (>= 4px curvature!)
        assert (max(top_ys) - min(top_ys)) >= 4, f"Expected curved organic wrist cap, got flat cut {set(top_ys)}"

        # 2) Verify pose_landmarks wrist (15) shifts the organic hand protection cleanly
        wrist_lms = [{"index": 15, "x": 120 / w, "y": 445 / h, "visibility": 0.95}]
        _upper_lm, hands_prot_lm = generator._split_arms_upper_vs_hands(
            atr_pred, (14,), pose_landmarks=wrist_lms
        )
        assert int(np.count_nonzero(hands_prot_lm[450:498, 100:140])) > 1000
        # The forearm stays paintable right down to the wrist joint, or long sleeves come out rolled up
        assert int(np.count_nonzero(hands_prot_lm[:445])) == 0
        # Fingers all count as hand; left over as arm they grow into a repainted blob around the fingertips
        assert int(np.count_nonzero(_upper_lm[470:])) == 0

        # 3) Verify overall A-line skirt fills the inter-leg gap & absorbs contiguous hip Bag (16)
        generator._run_segformer_onnx = lambda _rgb, ct, **kw: (  # type: ignore[method-assign]
            generator._build_segformer_masks_from_pred(atr_pred, 18, ct, **kw)
        )
        res_overall = generator.generate(portrait_rgb, cloth_type="overall")
        # Inter-leg gap (x=236..278, y=450..635) MUST be bridged by A-line convex hull!
        leg_gap_cov = float(np.mean(res_overall.binary_mask[450:635, 236:278] > 0))
        assert leg_gap_cov > 0.95, f"A-line skirt failed to bridge trouser leg gap ({leg_gap_cov})"
        # Contiguous hip Bag (16) MUST be absorbed (zero hip hole!)
        bag_cov = float(np.mean(res_overall.binary_mask[380:430, 330:360] > 0))
        assert bag_cov > 0.95, f"Contiguous hip Bag (16) left a hole in overall mask ({bag_cov})"

        # Upper cloth_type MUST NOT expand into the inter-leg gap
        res_upper = generator.generate(portrait_rgb, cloth_type="upper")
        assert float(np.mean(res_upper.binary_mask[500:630, 236:278] > 0)) == 0.0

    def test_single_alpha_hd_compositing_pure_white_garment_crop_and_scheduler_signatures(
        self, tmp_path: Path
    ) -> None:
        """
        Regression tests for P0 Engine & HTTP Contract fixes:
        1. `restore_face_and_upscale_clean_webp` performs SINGLE-ALPHA HD compositing (no `alpha²` bug!):
           at `soft_mask == 0.5`, output blends 50/50 (~100), NOT `0.25 * 200 = 50`.
        2. `_pad_rgb_preserve_aspect` isolates cream `#E9DFCB` studio backgrounds to pure `#FFFFFF`
           `(255, 255, 255)` and tight-crops narrow gowns with ~4% padding.
        3. `_step_diffusion_scheduler` handles `DPMSolverMultistepScheduler` (no `eta`/`generator`)
           cleanly and enforces deterministic `eta=0.0` (NEVER `eta=1.0`!) on `DDIMScheduler`.
        4. `_resolve_infer_dimensions` upgrades to `576x768` on >= 3600 MB VRAM GPUs when enabled.
        5. `POST /v1/vton/synthesize` (multipart `pose_landmarks` JSON string) & `/worker/synthesize-hd`
           (JSON `pose_landmarks`) both forward `pose_landmarks` into `engine.synthesize(...)`.
        """
        # 1) Single-alpha compositing check (zero alpha^2!)
        soft = np.zeros((680, 512), dtype=np.float32)
        soft[200:480, 140:372] = 0.50
        binary = np.where(soft > 0.25, 255, 0).astype(np.uint8)
        face_prot = np.zeros((680, 512), dtype=np.uint8)
        mask_res = MaskGenerationResult(
            binary_mask=binary,
            soft_mask=soft,
            face_protect_mask=face_prot,
            mask_pil=Image.fromarray(binary, mode="L"),
            backend="segformer_onnx",
            cloth_type="overall",
            masked_ratio=0.25,
            face_protected_pixels=0,
        )
        orig_hd = Image.new("RGB", (768, 1024), (0, 0, 0))
        orig_infer = Image.new("RGB", (512, 680), (0, 0, 0))
        synth_infer = Image.new("RGB", (512, 680), (200, 200, 200))
        webp = restore_face_and_upscale_clean_webp(
            orig_person_infer_rgb=orig_infer,
            orig_person_hd_rgb=orig_hd,
            synthesized_infer_rgb=synth_infer,
            mask_result=mask_res,
            output_size=(768, 1024),
            webp_quality=98,
        )
        with Image.open(io.BytesIO(webp)) as blended_img:
            center_px = blended_img.getpixel((768 // 2, 1024 // 2))
            # Single-alpha: 0.5 * 200 = 100 (double-alpha alpha^2 bug would produce ~50!)
            assert 88 <= center_px[0] <= 112, f"Double-alpha bug detected! center_px={center_px}"
            # Unmasked corner remains original black (0, 0, 0)
            corner_px = blended_img.getpixel((10, 10))
            assert corner_px[0] <= 4

        # 2) Pure-white #FFFFFF garment isolation & 4% tight crop from cream #E9DFCB studio canvas
        cream_dress = np.full((800, 600, 3), (233, 223, 203), dtype=np.uint8)
        cream_dress[140:660, 225:375] = (146, 22, 34)  # Narrow red dress with wide cream margins
        padded_garment = _pad_rgb_preserve_aspect(_encode_png(cream_dress), (576, 768))
        p_arr = np.asarray(padded_garment)
        # Borders must be pure white #FFFFFF (255, 255, 255)
        assert tuple(int(v) for v in p_arr[4, 4]) == (255, 255, 255)
        assert tuple(int(v) for v in p_arr[-5, -5]) == (255, 255, 255)
        # Tight 4% crop means the red dress spans >= 86% of target height (768px)
        red_ys = np.where((p_arr[:, :, 0] > 100) & (p_arr[:, :, 1] < 60))[0]
        assert (int(red_ys.max()) - int(red_ys.min()) + 1) >= int(768 * 0.86)

        # 3) Diffusion scheduler step signature verification
        class _StrictDpmPlusPlusStub:
            def __init__(self) -> None:
                self.called_kwargs: dict[str, object] = {}

            def step(self, model_output: object, timestep: object, sample: object, return_dict: bool = True):
                self.called_kwargs = {"return_dict": return_dict}
                return (sample,)

        class _StrictDdimStub:
            def __init__(self) -> None:
                self.called_kwargs: dict[str, object] = {}

            def step(
                self,
                model_output: object,
                timestep: object,
                sample: object,
                eta: float = 0.0,
                generator: object = None,
                return_dict: bool = True,
            ):
                self.called_kwargs = {"eta": eta, "generator": generator, "return_dict": return_dict}
                return (sample,)

        dpm_stub = _StrictDpmPlusPlusStub()
        out_dpm = _step_diffusion_scheduler(dpm_stub, "eps", 500, "latents", generator="gen")
        assert out_dpm == "latents"
        assert dpm_stub.called_kwargs == {"return_dict": False}

        ddim_stub = _StrictDdimStub()
        out_ddim = _step_diffusion_scheduler(ddim_stub, "eps", 500, "latents", generator="gen")
        assert out_ddim == "latents"
        assert ddim_stub.called_kwargs["eta"] == 0.0  # STRICTLY deterministic (never eta=1.0!)
        assert ddim_stub.called_kwargs["generator"] == "gen"
        assert ddim_stub.called_kwargs["return_dict"] is False

        # 4) High-detail 576x768 resolution selection on >= 3600 MB VRAM GPUs
        settings = _build_isolated_settings(tmp_path)
        engine = CatVtonLocal4GbEngine(settings=settings)
        snap_4gb = WorkerReadinessSnapshot(
            ok=True,
            mode="SELF_HOSTED_OFFLINE",
            gpu_name="RTX 3050 Ti",
            vram_total_mb=4096,
            vram_free_mb=3800,
            cuda_available=True,
            weights_ready=True,
            pipeline_loaded=False,
            lora_loaded=False,
            segformer_onnx_ready=True,
            infer_resolution="512x680 -> 768x1024",
            idle_unload_seconds=60,
        )
        assert engine._resolve_infer_dimensions(snap_4gb) == (576, 768)
        snap_2gb = WorkerReadinessSnapshot(**{**snap_4gb.__dict__, "vram_total_mb": 2048})
        assert engine._resolve_infer_dimensions(snap_2gb) == (512, 680)

        # 5) /v1/vton/synthesize multipart & /worker/synthesize-hd JSON pose_landmarks forwarding
        buf = io.BytesIO()
        Image.new("RGB", (768, 1024), (210, 198, 186)).save(buf, format="WEBP", quality=90)
        sample_webp = buf.getvalue()
        synth_mock = AsyncMock(
            return_value=SynthesisOutput(
                webp_bytes=sample_webp,
                width=768,
                height=1024,
                latency_ms=12000,
                vram_peak_mb=2950,
                engine=ENGINE_NAME,
                lora_loaded=False,
                mask_backend="segformer_onnx",
                cloth_type="overall",
            )
        )
        engine.synthesize = synth_mock  # type: ignore[method-assign]
        app = create_worker_app(settings=settings, engine=engine)
        headers = {WORKER_SECRET_HEADER: settings.local_vton_worker_secret}
        sample_pose = [
            {"index": 15, "x": 0.25, "y": 0.72, "visibility": 0.95},
            {"index": 16, "x": 0.75, "y": 0.72, "visibility": 0.94},
        ]

        with TestClient(app) as client:
            r_multi = client.post(
                "/v1/vton/synthesize",
                headers=headers,
                files={
                    "person_image": ("p.png", _encode_png(_make_portrait_rgb()), "image/png"),
                    "garment_image": ("g.png", _make_garment_png(), "image/png"),
                },
                data={
                    "cloth_type": "overall",
                    "pose_landmarks": json.dumps(sample_pose),
                },
            )
            assert r_multi.status_code == 200
            assert synth_mock.await_args is not None
            assert synth_mock.await_args.kwargs["pose_landmarks"] == sample_pose

            r_json_pose = client.post(
                "/worker/synthesize-hd",
                headers=headers,
                json={
                    "human_image_b64": base64.b64encode(_encode_png(_make_portrait_rgb())).decode("ascii"),
                    "garment_image_b64": base64.b64encode(_make_garment_png()).decode("ascii"),
                    "cloth_type": "overall",
                    "pose_landmarks": sample_pose,
                },
            )
            assert r_json_pose.status_code == 200
            assert synth_mock.await_args.kwargs["pose_landmarks"] == sample_pose

    def test_sleeve_aware_masking_sleeveless_vs_short_vs_long_sleeve(self) -> None:
        """
        Regression test for P0 Sleeve-Aware Masking:
        - Sleeveless evening gown (narrow straps & column body on cream studio backdrop) MUST be
          classified as `"sleeveless"` and leave bare lower forearms UNMASKED while still erasing
          torso + upper shoulder/short-sleeve band (`y <= shoulder_y + 0.25 * torso_h`).
        - Long-sleeve sweater/blazer MUST be classified as `"long_sleeve"` and mask upper+lower arms
          down to organic wrists.
        - Short-sleeve T-shirt MUST be classified as `"short_sleeve"` and leave bare lower forearms unmasked.
        """
        h, w = 680, 512
        portrait_rgb = _make_portrait_rgb(width=w, height=h)
        generator = OfflineAgnosticMaskGenerator(segformer_onnx_path=None, dilation_px=12)

        # Synthetic ATR-18 standing person wearing short-sleeve polo + pants + bare forearms
        atr_pred = np.zeros((h, w), dtype=np.uint8)
        atr_pred[40:100, 210:302] = 2     # Hair
        atr_pred[95:170, 220:292] = 11    # Face
        atr_pred[195:395, 160:352] = 4    # Upper-clothes (torso_h = 200 -> 0.25*torso_h = 50 -> cut ~245)
        atr_pred[395:645, 175:337] = 6    # Pants
        atr_pred[210:490, 95:145] = 14    # Left arm extending below waist (y_max=489 > 0.55*680=374)
        atr_pred[210:490, 367:417] = 15   # Right arm extending below waist

        # 1) Sleeveless red satin evening gown on cream studio backdrop (#E9DFCB)
        gown_arr = np.full((640, 480, 3), (233, 223, 203), dtype=np.uint8)
        # Narrow shoulder straps
        gown_arr[50:110, 195:212] = (165, 22, 34)
        gown_arr[50:110, 268:285] = (165, 22, 34)
        # Draped narrow column bodice + full-length skirt (width=150, height=540 -> aspect=0.28)
        gown_arr[105:590, 165:315] = (165, 22, 34)
        assert generator._detect_garment_sleeve_style(gown_arr) == "sleeveless"

        # 2) Long-sleeve tailored blazer (broad shoulders + sleeves extending down to hem)
        blazer_arr = np.full((640, 480, 3), (246, 241, 231), dtype=np.uint8)
        blazer_arr[80:520, 140:340] = (55, 60, 68)   # Torso
        blazer_arr[95:505, 68:125] = (55, 60, 68)    # Left long sleeve (separated by narrow gap)
        blazer_arr[95:505, 355:412] = (55, 60, 68)   # Right long sleeve
        blazer_arr[85:165, 110:370] = (55, 60, 68)   # Shoulders bridge
        assert generator._detect_garment_sleeve_style(blazer_arr) == "long_sleeve"

        # 3) Short-sleeve T-shirt (wide top sleeve wings, narrow torso below)
        tee_arr = np.full((640, 480, 3), (255, 255, 255), dtype=np.uint8)
        tee_arr[90:240, 60:420] = (34, 64, 112)      # Wide short sleeves + shoulders
        tee_arr[240:510, 145:335] = (34, 64, 112)    # Narrower torso below sleeves
        assert generator._detect_garment_sleeve_style(tee_arr) == "short_sleeve"

        generator._run_segformer_onnx = (  # type: ignore[method-assign]
            lambda _rgb, cloth_type, *, sleeve_style="long_sleeve", pose_landmarks=None, dilation_px=None, _pred=atr_pred: (
                generator._build_segformer_masks_from_pred(
                    _pred,
                    18,
                    cloth_type,
                    sleeve_style=sleeve_style,
                    pose_landmarks=pose_landmarks,
                    dilation_px=dilation_px,
                )
            )
        )

        # Sleeveless gown -> bare forearms (y=300..440) MUST remain unmasked; upper shoulder band masked!
        res_sleeveless = generator.generate(portrait_rgb, cloth_type="overall", garment_image=gown_arr)
        assert res_sleeveless.sleeve_style == "sleeveless"
        assert float(np.mean(res_sleeveless.binary_mask[300:440, 100:140] > 0)) == 0.0
        assert float(np.mean(res_sleeveless.binary_mask[300:440, 372:412] > 0)) == 0.0
        assert float(np.mean(res_sleeveless.binary_mask[215:238, 105:138] > 0)) > 0.85

        # Long-sleeve blazer -> forearms (y=270..410) MUST be masked cleanly down to organic wrists!
        res_long = generator.generate(portrait_rgb, cloth_type="upper", garment_image=blazer_arr)
        assert res_long.sleeve_style == "long_sleeve"
        assert float(np.mean(res_long.binary_mask[270:410, 105:135] > 0)) > 0.95
        assert float(np.mean(res_long.binary_mask[270:410, 377:407] > 0)) > 0.95

        # Short-sleeve tee -> upper sleeves (y=230..275) masked, lower forearms (y=340..440) unmasked!
        res_short = generator.generate(portrait_rgb, cloth_type="upper", garment_image=tee_arr)
        assert res_short.sleeve_style == "short_sleeve"
        assert float(np.mean(res_short.binary_mask[230:275, 105:135] > 0)) > 0.90
        assert float(np.mean(res_short.binary_mask[340:440, 105:135] > 0)) == 0.0

    def test_chin_cut_collar_erasure_and_constrained_shoulder_envelope(self) -> None:
        """
        Regression test for P0 Polo Collar Bleed & Pale Shoulder Triangles:
        - When SegFormer Face (11) bleeds downward into neck/polo collar (`y=48..196` overlapping
          `Upper-clothes (4)` at `y=165..420`), `face_protect` MUST trim at chin line (`y_chin`)
          so polo collar pixels (`y=170..196`) are 100% erased while face above chin, Sunglasses (3),
          and Hair (2) stay strictly protected!
        - `_apply_shoulder_armpit_closing_envelope` MUST NEVER expand > 5px upward above actual
          sloping shoulder contours (eliminating pale wall triangles above shoulders!).
        """
        h, w = 680, 512
        portrait_rgb = _make_portrait_rgb(width=w, height=h)
        generator = OfflineAgnosticMaskGenerator(segformer_onnx_path=None, dilation_px=14)

        atr_pred = np.zeros((h, w), dtype=np.uint8)
        atr_pred[20:72, 205:307] = 2     # Hair
        atr_pred[48:196, 215:297] = 11   # Face bleeding deep down over neck & polo collar (31px overlap!)
        atr_pred[88:112, 222:290] = 3    # Sunglasses
        # Sloping shirt shoulders: center collar at y=165, outer shoulders drop down to y=215!
        shirt_poly = np.array(
            [
                [215, 165],
                [297, 165],
                [365, 215],
                [355, 420],
                [157, 420],
                [147, 215],
            ],
            dtype=np.int32,
        )
        cv2.fillPoly(atr_pred, [shirt_poly], 4)
        # Re-paint Face (11) on top to simulate SegFormer-B2 collar overlap
        atr_pred[48:196, 228:284] = 11
        atr_pred[88:112, 222:290] = 3

        pose_lms = [
            {"index": 0, "x": 0.50, "y": 115 / h, "visibility": 0.99},   # nose
            {"index": 9, "x": 0.48, "y": 136 / h, "visibility": 0.95},   # mouth_left
            {"index": 10, "x": 0.52, "y": 136 / h, "visibility": 0.95},  # mouth_right
            {"index": 11, "x": 0.34, "y": 212 / h, "visibility": 0.98},  # left_shoulder
            {"index": 12, "x": 0.66, "y": 212 / h, "visibility": 0.98},  # right_shoulder
        ]

        generator._run_segformer_onnx = (  # type: ignore[method-assign]
            lambda _rgb, cloth_type, *, sleeve_style="long_sleeve", pose_landmarks=None, dilation_px=None, _pred=atr_pred: (
                generator._build_segformer_masks_from_pred(
                    _pred,
                    18,
                    cloth_type,
                    sleeve_style=sleeve_style,
                    pose_landmarks=pose_landmarks,
                    dilation_px=dilation_px,
                )
            )
        )
        res = generator.generate(portrait_rgb, cloth_type="upper", pose_landmarks=pose_lms)

        # 1) Old polo collar pixels (y=172..196, x=232..280) MUST be erased (> 95% masked)!
        collar_cov = float(np.mean(res.binary_mask[172:196, 232:280] > 0))
        assert collar_cov > 0.95, f"Old polo collar was not erased cleanly (cov={collar_cov:.3f})"

        # 2) Face above chin (y=60..140), Sunglasses (3), and Hair (2) MUST remain 100% protected!
        upper_face_hair = (atr_pred == 2) | (atr_pred == 3)
        upper_face_hair[55:142, 228:284] = True
        assert int(np.count_nonzero((res.binary_mask > 0) & upper_face_hair)) == 0
        assert float(res.soft_mask[upper_face_hair].max()) == 0.0

        # 3) Constrained shoulder envelope MUST NOT inflate > 5px above the sloping shoulder contour!
        raw_shirt = (atr_pred == 4).astype(np.uint8) * 255
        closed_env = generator._apply_shoulder_armpit_closing_envelope(raw_shirt, raw_shirt, "upper")
        # Check empty wall triangle zone above left/right sloping shoulders (x=155..190, y=165..186)
        # Actual shoulder at x=170 is y~198 -> 5px cap means y <= 186 MUST have ZERO pixels!
        assert int(np.count_nonzero(closed_env[165:186, 155:185])) == 0
        assert int(np.count_nonzero(closed_env[165:186, 327:357])) == 0

    def test_no_shoulder_hand_protect_false_positive_organic_wrist_and_bag_absorption(self) -> None:
        """
        Regression test for P0 Shoulder Arm Fragment Lock, Translucent Square Wrist Patch & Hip Bag Hole:
        - Tiny upper-shoulder arm fragments (`y < 0.45 * H`) MUST NEVER trigger `hands_protect`!
        - Lower-arm (`y_max > 0.55 * H`) hand protection MUST be an organic curved ellipse/oval
          (topmost protected y at center is strictly higher than at outer edges -> NO flat guillotine cut!).
        - ATR class `16: Bag` contiguous with hip/skirt in `overall` MUST be absorbed into cloth mask.
        """
        h, w = 680, 512
        generator = OfflineAgnosticMaskGenerator(segformer_onnx_path=None, dilation_px=12)

        atr_pred = np.zeros((h, w), dtype=np.uint8)
        atr_pred[40:100, 210:302] = 2     # Hair
        atr_pred[95:165, 220:292] = 11    # Face
        atr_pred[190:410, 155:357] = 4    # Upper-clothes
        atr_pred[410:640, 175:337] = 6    # Pants
        # Bug-repro: small Right-arm (15) fragment sitting on upper shoulder (y=170..195 < 0.45*680=306)
        atr_pred[170:196, 330:355] = 15
        # True full Left-arm (14) extending below waist (y=220..490, y_max=489 > 0.55*680=374)
        atr_pred[220:490, 95:145] = 14
        # ATR class 16 (Bag / phone held against right hip, contiguous with pants/torso at x=337..368)
        atr_pred[420:495, 332:366] = 16

        upper_arms, hands_protect = generator._split_arms_upper_vs_hands(atr_pred, (14, 15))

        # 1) ZERO pixels of upper-shoulder fragment (y=170..196, x=330..355) in hands_protect!
        assert int(np.count_nonzero(hands_protect[170:196, 330:355])) == 0
        assert float(np.mean(upper_arms[170:196, 330:355] > 0)) == 1.0

        # 2) Organic rounded wrist contour on left hand (x=95..145): center arch rises higher than outer corners!
        left_hand = hands_protect[:, 95:145] > 0
        center_top_y = int(np.where(left_hand[:, 25])[0].min())
        left_edge_top_y = int(np.where(left_hand[:, 2])[0].min())
        right_edge_top_y = int(np.where(left_hand[:, 47])[0].min())
        assert center_top_y < left_edge_top_y and center_top_y < right_edge_top_y, (
            f"Hand mask top edge must curve organically (center={center_top_y}, "
            f"left={left_edge_top_y}, right={right_edge_top_y})"
        )

        # 3) Pose wrist landmark (index 15) anchors organic hand mask cleanly
        wrist_lms = [{"index": 15, "x": 120 / w, "y": 455 / h, "visibility": 0.95}]
        _ua_lm, hands_lm = generator._split_arms_upper_vs_hands(
            atr_pred, (14, 15), pose_landmarks=wrist_lms
        )
        assert int(np.count_nonzero(hands_lm[455:490, 100:140])) > 800
        assert int(np.count_nonzero(hands_lm[170:196, 330:355])) == 0

        # 4) Contiguous ATR class 16 (Bag) absorbed inside `overall` cloth mask (no hip square hole!)
        built = generator._build_segformer_masks_from_pred(atr_pred, 18, "overall")
        assert built is not None
        cloth_mask, _head_p, _hand_p, _face_p = built
        assert float(np.mean(cloth_mask[425:490, 335:364] > 0)) > 0.95

    def test_overall_aline_skirt_expansion_bridges_trouser_leg_gap(self) -> None:
        """
        Regression test for P0 A-Line Skirt Expansion (`cloth_type == "overall"`):
        - When person wears separated trouser legs (`x=175..230` & `x=282..337`, 52px empty gap between
          thighs/calves), `cloth_type == "overall"` MUST bridge 100% of the inter-leg gap and flare
          smoothly down toward ankles/hem so CatVTON generates a continuous flowing evening gown.
        """
        h, w = 680, 512
        portrait_rgb = _make_portrait_rgb(width=w, height=h)
        generator = OfflineAgnosticMaskGenerator(segformer_onnx_path=None, dilation_px=12)

        atr_pred = np.zeros((h, w), dtype=np.uint8)
        atr_pred[40:100, 210:302] = 2     # Hair
        atr_pred[95:165, 220:292] = 11    # Face
        atr_pred[190:380, 165:347] = 4    # Upper shirt
        atr_pred[380:430, 175:337] = 6    # Hip waistband
        atr_pred[430:635, 175:230] = 6    # Left trouser leg
        atr_pred[430:635, 282:337] = 6    # Right trouser leg (52px empty gap at x=231..281!)

        generator._run_segformer_onnx = (  # type: ignore[method-assign]
            lambda _rgb, cloth_type, *, sleeve_style="long_sleeve", pose_landmarks=None, dilation_px=None, _pred=atr_pred: (
                generator._build_segformer_masks_from_pred(
                    _pred,
                    18,
                    cloth_type,
                    sleeve_style=sleeve_style,
                    pose_landmarks=pose_landmarks,
                    dilation_px=dilation_px,
                )
            )
        )

        res_overall = generator.generate(portrait_rgb, cloth_type="overall")
        # Inter-leg gap (x=236..276, y=440..625) MUST be completely bridged!
        leg_gap_cov = float(np.mean(res_overall.binary_mask[440:625, 236:276] > 0))
        assert leg_gap_cov == 1.0, f"Overall dress mask left trouser leg gap (cov={leg_gap_cov:.3f})"
        # Skirt extends smoothly toward bottom of frame (y=640..675) to avoid thigh-cut grey pants
        assert float(np.mean(res_overall.binary_mask[645:675, 190:322] > 0)) > 0.90

    def test_single_alpha_hd_compositing_pure_white_garment_isolation_and_scheduler_step(
        self,
        tmp_path: Path,
    ) -> None:
        """
        Regression test for P0 Compositing, Garment Isolation, Portrait Centering & Diffusion Sampler:
        1. `restore_face_and_upscale_clean_webp` blends EXACTLY ONCE at HD (`alpha`, NOT `alpha^2`!).
           At `alpha = 0.50`, blending orig=100 and synth=200 MUST yield ~150 (NOT 125!).
        2. `_pad_rgb_preserve_aspect` isolates cream `#E9DFCB` studio backgrounds onto pure `#FFFFFF`
           `(255, 255, 255)` and tight-crops with ~4% padding so narrow gowns maximize latent height.
        3. `_fit_rgb_preserve_aspect` centers portraits at `(0.5, 0.50)` preserving lower legs/ankles.
        4. `_step_diffusion_scheduler` works cleanly on BOTH `DPMSolverMultistepScheduler` (no `eta`)
           AND `DDIMScheduler` (strictly deterministic `eta=0.0`, NEVER `eta=1.0`!).
        5. `_resolve_infer_dimensions` steps up to `576x768` on >= 3600 MB VRAM when high-detail enabled.
        """
        # 1) Single-alpha linearity check (eliminates double-alpha alpha^2 bug!)
        h_in, w_in = 256, 192
        orig_hd = Image.new("RGB", (384, 512), (100, 100, 100))
        orig_infer = Image.new("RGB", (w_in, h_in), (100, 100, 100))
        synth_infer = Image.new("RGB", (w_in, h_in), (200, 200, 200))
        soft = np.full((h_in, w_in), 0.5, dtype=np.float32)
        binary = np.full((h_in, w_in), 255, dtype=np.uint8)
        face_p = np.zeros((h_in, w_in), dtype=np.uint8)
        mask_res = MaskGenerationResult(
            binary_mask=binary,
            soft_mask=soft,
            face_protect_mask=face_p,
            mask_pil=Image.fromarray(binary, mode="L"),
            backend="segformer_onnx",
            cloth_type="overall",
            masked_ratio=1.0,
            face_protected_pixels=0,
        )
        webp_bytes = restore_face_and_upscale_clean_webp(
            orig_person_infer_rgb=orig_infer,
            orig_person_hd_rgb=orig_hd,
            synthesized_infer_rgb=synth_infer,
            mask_result=mask_res,
            output_size=(384, 512),
            webp_quality=100,
        )
        with Image.open(io.BytesIO(webp_bytes)) as blended_img:
            center_px = blended_img.getpixel((192, 256))
            # Linear single-alpha: 0.5*200 + 0.5*100 = 150 (double-alpha alpha^2 would produce 125!)
            assert abs(center_px[0] - 150) <= 4, f"Double-alpha detected! Expected ~150, got {center_px}"

        # 2) Pure-white #FFFFFF garment isolation & 4% tight crop from cream studio #E9DFCB backdrop
        cream_dress = np.full((600, 450, 3), (233, 223, 203), dtype=np.uint8)
        cream_dress[120:480, 175:275] = (165, 22, 34)  # Narrow red dress with big cream top/bottom margins
        padded = _pad_rgb_preserve_aspect(_encode_png(cream_dress), (576, 768))
        padded_np = np.asarray(padded, dtype=np.uint8)
        # All 4 corners MUST be pure #FFFFFF (255, 255, 255), NOT cream (233, 223, 203)!
        for cx, cy in ((2, 2), (573, 2), (2, 765), (573, 765)):
            assert tuple(int(v) for v in padded_np[cy, cx]) == (255, 255, 255)
        # Tight 4% vertical padding -> red dress fills >= 88% of 768px target height!
        red_rows = np.where((padded_np[:, :, 0] > 120) & (padded_np[:, :, 1] < 60))[0]
        red_height_ratio = float(int(red_rows.max()) - int(red_rows.min()) + 1) / 768.0
        assert red_height_ratio >= 0.88, f"Garment not tightly cropped (height_ratio={red_height_ratio:.3f})"

        # 3) Portrait centering=(0.5, 0.50) crops top & bottom symmetrically (preserves ankles!)
        tall = np.zeros((1200, 600, 3), dtype=np.uint8)
        tall[:200, :] = (255, 0, 0)     # Top 200px red
        tall[200:1000, :] = (0, 255, 0) # Middle 800px green (exact 3:4 centered window)
        tall[1000:, :] = (0, 0, 255)    # Bottom 200px blue
        fitted = _fit_rgb_preserve_aspect(_encode_png(tall), (300, 400))
        fitted_np = np.asarray(fitted, dtype=np.uint8)
        # With centering=(0.5, 0.50), the exact middle 800px green band fills top-to-bottom!
        assert fitted_np[10, 150, 1] > 200 and fitted_np[390, 150, 1] > 200

        # 4) Diffusion scheduler step signature safety (DPMSolver++ without eta vs DDIM eta=0.0!)
        class _StrictDpmStub:
            def __init__(self) -> None:
                self.calls: list[dict[str, object]] = []

            def step(self, model_output: object, timestep: int, sample: object, return_dict: bool = True):
                self.calls.append({"timestep": timestep, "return_dict": return_dict})
                return ("dpm_next_latents",)

        class _DdimStub:
            def __init__(self) -> None:
                self.calls: list[dict[str, object]] = []

            def step(
                self,
                model_output: object,
                timestep: int,
                sample: object,
                eta: float = 0.0,
                generator: object = None,
                return_dict: bool = True,
            ):
                self.calls.append({"eta": eta, "generator": generator, "return_dict": return_dict})
                return ("ddim_next_latents",)

        dpm_stub = _StrictDpmStub()
        assert _step_diffusion_scheduler(dpm_stub, "eps", 500, "lat", generator="gen") == "dpm_next_latents"
        assert dpm_stub.calls == [{"timestep": 500, "return_dict": False}]

        ddim_stub = _DdimStub()
        assert _step_diffusion_scheduler(ddim_stub, "eps", 500, "lat", generator="gen") == "ddim_next_latents"
        assert ddim_stub.calls[0]["eta"] == 0.0  # Strictly deterministic eta=0.0, NEVER eta=1.0!
        assert ddim_stub.calls[0]["return_dict"] is False

        # 5) High-detail 576x768 resolution selection on RTX 3050 Ti 4 GB (>= 3600 MB)
        settings = _build_isolated_settings(tmp_path)
        engine = CatVtonLocal4GbEngine(settings=settings)
        snap_4gb = WorkerReadinessSnapshot(
            ok=True,
            mode="SELF_HOSTED_OFFLINE",
            gpu_name="NVIDIA GeForce RTX 3050 Ti Laptop GPU",
            vram_total_mb=4096,
            vram_free_mb=3800,
            cuda_available=True,
            weights_ready=True,
            pipeline_loaded=False,
            lora_loaded=False,
            segformer_onnx_ready=True,
            infer_resolution="512x680 -> 768x1024",
            idle_unload_seconds=60,
        )
        assert engine._resolve_infer_dimensions(snap_4gb) == (576, 768)
        snap_low = WorkerReadinessSnapshot(**{**snap_4gb.__dict__, "vram_total_mb": 2048})
        assert engine._resolve_infer_dimensions(snap_low) == (512, 680)

    def test_pose_landmarks_forwarded_via_json_and_multipart_on_both_endpoints(
        self,
        tmp_path: Path,
    ) -> None:
        """
        Verify `/worker/synthesize-hd` (JSON) AND `/v1/vton/synthesize` (multipart form JSON string)
        both parse and forward optional `pose_landmarks` cleanly into `engine.synthesize(...)`.
        """
        settings = _build_isolated_settings(tmp_path)
        engine = CatVtonLocal4GbEngine(settings=settings)
        buf = io.BytesIO()
        Image.new("RGB", (768, 1024), (200, 190, 180)).save(buf, format="WEBP", quality=90)
        sample_webp = buf.getvalue()

        mock_synth = AsyncMock(
            return_value=SynthesisOutput(
                webp_bytes=sample_webp,
                width=768,
                height=1024,
                latency_ms=100,
                vram_peak_mb=2900,
                engine=ENGINE_NAME,
                lora_loaded=False,
                mask_backend="segformer_onnx",
                cloth_type="overall",
            )
        )
        engine.synthesize = mock_synth  # type: ignore[method-assign]
        app = create_worker_app(settings=settings, engine=engine)
        headers = {WORKER_SECRET_HEADER: settings.local_vton_worker_secret}
        portrait_png = _encode_png(_make_portrait_rgb())
        garment_png = _make_garment_png()
        sample_lms = [
            {"index": 0, "x": 0.5, "y": 0.14, "visibility": 0.99},
            {"index": 15, "x": 0.24, "y": 0.68, "visibility": 0.92},
            {"index": 16, "x": 0.76, "y": 0.68, "visibility": 0.91},
        ]

        with TestClient(app) as client:
            # 1) JSON payload on /worker/synthesize-hd
            r_json = client.post(
                "/worker/synthesize-hd",
                headers=headers,
                json={
                    "human_image_b64": base64.b64encode(portrait_png).decode("ascii"),
                    "garment_image_b64": base64.b64encode(garment_png).decode("ascii"),
                    "cloth_type": "overall",
                    "pose_landmarks": sample_lms,
                },
            )
            assert r_json.status_code == 200
            assert mock_synth.await_args.kwargs["pose_landmarks"] == sample_lms

            # 2) Multipart form field `pose_landmarks` JSON string on /v1/vton/synthesize
            r_multi = client.post(
                "/v1/vton/synthesize",
                headers=headers,
                files={
                    "person_image": ("person.png", portrait_png, "image/png"),
                    "garment_image": ("garment.png", garment_png, "image/png"),
                },
                data={
                    "cloth_type": "overall",
                    "pose_landmarks": json.dumps(sample_lms),
                },
            )
            assert r_multi.status_code == 200
            assert mock_synth.await_args.kwargs["pose_landmarks"] == sample_lms

    def test_sleeveless_transition_erases_100_percent_short_sleeve_upper4_pixels(self) -> None:
        """
        Regression test for short-sleeve -> sleeveless bicep cuff puffs (QA #123):
        - When `Upper-clothes (4)` has flared short sleeves ending around `y=258..282` directly
          above `Left-arm (14)` / `Right-arm (15)` (`y=258..490`, 0 arm pixels above `arm_cut_y`),
          `exposed_forearms_protect` MUST NOT unmask ANY pixel of `Upper-clothes (4)` (strictly 0
          unmasked `pred == 4` pixels!) and MUST clear the immediate cuff junction below both
          short-sleeve hems while keeping lower forearms & hands (`y=340..470`) 100% protected/bare!
        """
        h, w = 768, 576
        portrait_rgb = _make_portrait_rgb(width=w, height=h)
        generator = OfflineAgnosticMaskGenerator(segformer_onnx_path=None, dilation_px=16)

        atr_pred = np.zeros((h, w), dtype=np.uint8)
        atr_pred[40:105, 240:336] = 2      # Hair
        atr_pred[80:152, 248:328] = 11     # Face
        # Tucked short-sleeve blouse (y=162..317, torso_h=156) with flared short sleeves ending at y=258 & y=282
        atr_pred[162:318, 220:356] = 4     # Torso
        atr_pred[172:258, 172:225] = 4     # Left flared short sleeve ending at y=258
        atr_pred[172:282, 351:404] = 4     # Right flared short sleeve ending at y=282
        atr_pred[318:750, 200:376] = 6     # Trousers
        # Bare arms begin directly beneath the short-sleeve cuffs (0 pixels above arm_cut_y=201!)
        atr_pred[258:490, 178:214] = 14    # Left bare arm touching left short-sleeve cuff at y=258
        atr_pred[282:490, 362:398] = 15    # Right bare arm touching right short-sleeve cuff at y=282

        # Sleeveless red satin gown
        gown_arr = np.full((640, 480, 3), (233, 223, 203), dtype=np.uint8)
        gown_arr[50:110, 195:212] = (165, 22, 34)
        gown_arr[50:110, 268:285] = (165, 22, 34)
        gown_arr[105:590, 165:315] = (165, 22, 34)

        generator._run_segformer_onnx = (  # type: ignore[method-assign]
            lambda _rgb, cloth_type, *, sleeve_style="long_sleeve", pose_landmarks=None, dilation_px=None, _pred=atr_pred: (
                generator._build_segformer_masks_from_pred(
                    _pred,
                    18,
                    cloth_type,
                    sleeve_style=sleeve_style,
                    pose_landmarks=pose_landmarks,
                    dilation_px=dilation_px,
                )
            )
        )

        res = generator.generate(portrait_rgb, cloth_type="overall", garment_image=gown_arr)
        assert res.sleeve_style == "sleeveless"

        # 1) STRICTLY ZERO unmasked `Upper-clothes (4)` pixels (zero stranded short-sleeve cuffs!)
        unmasked_upper4 = int(np.count_nonzero((atr_pred == 4) & (res.binary_mask == 0)))
        assert unmasked_upper4 == 0, f"Found {unmasked_upper4} unmasked Upper(4) short-sleeve pixels!"

        # 2) Cuff-transition zone immediately below both short-sleeve hems is cleanly erased
        assert float(np.mean(res.binary_mask[258:276, 182:210] > 0)) > 0.95
        assert float(np.mean(res.binary_mask[282:298, 366:394] > 0)) > 0.95

        # 3) Lower bare forearms & hands (y=350..470) remain 100% unmasked & protected!
        assert float(np.mean(res.binary_mask[350:470, 182:210] > 0)) == 0.0
        assert float(np.mean(res.binary_mask[350:470, 366:394] > 0)) == 0.0
        assert int(np.count_nonzero(res.face_protect_mask[350:470, 182:210] > 0)) > 2000
        assert int(np.count_nonzero(res.face_protect_mask[350:470, 366:394] > 0)) > 2000
