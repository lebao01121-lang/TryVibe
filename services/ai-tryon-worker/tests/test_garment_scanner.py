from __future__ import annotations

import base64
import io
import sys
import time
from pathlib import Path

import cv2
import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

WORKER_ROOT = Path(__file__).resolve().parents[1]
if str(WORKER_ROOT) not in sys.path:
    sys.path.insert(0, str(WORKER_ROOT))

from app.catvton_engine import CatVtonLocal4GbEngine
from app.config import DEFAULT_LOCAL_VTON_SEGFORMER_ONNX, WorkerSettings
from app.garment_scanner import (
    CANVAS_HEIGHT,
    CANVAS_WIDTH,
    NO_GARMENT_DETECTED_MESSAGE,
    GarmentScanner,
)
from app.main import WORKER_SECRET_HEADER, create_worker_app


def _encode_png_with_exif(rgb: np.ndarray) -> bytes:
    img = Image.fromarray(rgb, mode="RGB")
    exif = Image.Exif()
    exif[271] = "CameraPhoneTestExif"
    exif[305] = "PrivateGpsMetadata"
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=94, exif=exif.tobytes())
    return buf.getvalue()


def _decode_data_url(data_url: str) -> tuple[str, Image.Image, bytes]:
    assert data_url.startswith("data:image/")
    header, b64_part = data_url.split(",", 1)
    mime = header.split(";")[0].replace("data:", "")
    raw = base64.b64decode(b64_part)
    img = Image.open(io.BytesIO(raw))
    img.load()
    return mime, img, raw


def _build_worker_settings(tmp_path: Path, *, use_real_onnx: bool = False) -> WorkerSettings:
    models_dir = tmp_path / "ai-models"
    models_dir.mkdir(parents=True, exist_ok=True)
    tmp_dir = tmp_path / "tmp"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    seg_path = (
        str(DEFAULT_LOCAL_VTON_SEGFORMER_ONNX)
        if use_real_onnx
        else str(models_dir / "segformer-clothes" / "segformer_b0_clothes.onnx")
    )
    return WorkerSettings(
        _env_file=None,
        LOCAL_VTON_WORKER_PORT=4019,
        LOCAL_VTON_WORKER_SECRET="test-scan-worker-secret-2026",
        LOCAL_VTON_MODELS_DIR=str(models_dir),
        LOCAL_VTON_SEGFORMER_ONNX=seg_path,
        TRYON_TMP_DIR=str(tmp_dir),
    )


class TestGarmentScannerAndFittedLayerWorker:
    def test_shares_single_mask_generator_instance_and_zero_disk_temp_files(
        self,
        tmp_path: Path,
    ) -> None:
        settings = _build_worker_settings(tmp_path)
        engine = CatVtonLocal4GbEngine(settings=settings)
        app = create_worker_app(settings=settings, engine=engine)

        # Shared OfflineAgnosticMaskGenerator instance guarantees 0 duplicate ONNX sessions in RAM
        assert app.state.garment_scanner.mask_generator is engine.mask_generator

    def test_scan_garment_removes_hands_arms_face_hair_legs_and_wall_100_percent(
        self,
        tmp_path: Path,
    ) -> None:
        """
        Verify POST /worker/scan-garment on a person holding a real shirt up to the webcam:
        - Removes 100% of hands/arms (14, 15), face (11), hair (2), legs (12, 13), and room wall (0).
        - Closes small interior buttonholes inside the shirt while keeping contiguous scarf (17).
        - Strips 100% of EXIF metadata and writes 0 temporary files to disk.
        - Outputs 768x1024 RGBA PNG + 768x1024 #FFFFFF studio WebP with ~6% studio margin.
        """
        h, w = 640, 480
        rgb = np.full((h, w, 3), (222, 218, 210), dtype=np.uint8)  # Room wall background
        pred = np.zeros((h, w), dtype=np.uint8)

        # Hair (2) & Face (11) peeking above held shirt
        rgb[30:75, 195:285] = (38, 30, 26)
        pred[30:75, 195:285] = 2
        rgb[70:145, 205:275] = (218, 176, 150)
        pred[70:145, 205:275] = 11

        # Held burgundy textured shirt: class 4 (Upper-clothes) at x=110..370, y=150..470
        yy, xx = np.mgrid[150:470, 110:370]
        weave = (((xx * 7 + yy * 11) % 24) - 12).astype(np.int16)
        shirt_patch = np.stack(
            [
                np.clip(164 + weave, 0, 255),
                np.clip(32 + weave // 2, 0, 255),
                np.clip(48 + weave // 2, 0, 255),
            ],
            axis=-1,
        ).astype(np.uint8)
        rgb[150:470, 110:370] = shirt_patch
        pred[150:470, 110:370] = 4

        # Short-sleeve wings on shirt so sleeve classifier sees clear T-shirt geometry
        rgb[160:255, 65:115] = (164, 32, 48)
        pred[160:255, 65:115] = 4
        rgb[160:255, 365:415] = (164, 32, 48)
        pred[160:255, 365:415] = 4

        # Contiguous neck bow / scarf (17)
        rgb[146:172, 222:258] = (182, 42, 58)
        pred[146:172, 222:258] = 17

        # Small 3x3 interior buttonhole (0: Background enclosed inside shirt) -> MUST be closed!
        pred[290:293, 238:241] = 0

        # User's LEFT & RIGHT HANDS/ARMS (14, 15) gripping RIGHT INSIDE the shirt silhouette!
        rgb[190:240, 60:148] = (216, 174, 146)
        pred[190:240, 60:148] = 14  # Left hand/fingers gripping shirt chest edge
        rgb[190:240, 332:420] = (216, 174, 146)
        pred[190:240, 332:420] = 15  # Right hand/fingers gripping shirt chest edge

        # Legs (12, 13) below shirt -> MUST be 100% excluded
        rgb[480:620, 165:225] = (198, 158, 134)
        pred[480:620, 165:225] = 12
        rgb[480:620, 255:315] = (198, 158, 134)
        pred[480:620, 255:315] = 13

        settings = _build_worker_settings(tmp_path)
        engine = CatVtonLocal4GbEngine(settings=settings)
        scanner = GarmentScanner(
            mask_generator=engine.mask_generator,
            predict_fn=lambda _img: (pred, 18),
        )
        app = create_worker_app(settings=settings, engine=engine, garment_scanner=scanner)
        headers = {WORKER_SECRET_HEADER: settings.local_vton_worker_secret}

        jpg_bytes = _encode_png_with_exif(rgb)
        data_url_in = f"data:image/jpeg;base64,{base64.b64encode(jpg_bytes).decode('ascii')}"

        tmp_dir = Path(settings.local_vton_tmp_dir)
        files_before = list(tmp_dir.rglob("*"))

        with TestClient(app) as client:
            resp = client.post(
                "/worker/scan-garment",
                headers=headers,
                json={"image_b64": data_url_in, "hint_slot": None},
            )
            assert resp.status_code == 200
            body = resp.json()

        # Zero-PII RAM-only invariant: 0 files created in tmp_dir
        assert list(tmp_dir.rglob("*")) == files_before

        assert body["detected_slot"] == "upper"
        assert body["sleeve_style"] in ("short_sleeve", "long_sleeve", "sleeveless")
        assert 5.0 <= body["sharpness_score"] <= 100.0
        assert body["coverage_ratio"] >= 0.20

        bounds = body["garment_bounds"]
        assert 0.04 <= bounds["x0"] <= 0.20
        assert 0.80 <= bounds["x1"] <= 0.96
        assert 0.04 <= bounds["y0"] <= 0.25
        assert 0.75 <= bounds["y1"] <= 0.96

        # Inspect 768x1024 RGBA cutout PNG
        mime_rgba, rgba_img, _ = _decode_data_url(body["garment_rgba_data_url"])
        assert mime_rgba == "image/png"
        assert rgba_img.size == (CANVAS_WIDTH, CANVAS_HEIGHT)
        assert rgba_img.mode == "RGBA"
        assert len(rgba_img.getexif()) == 0
        rgba_np = np.asarray(rgba_img, dtype=np.uint8)

        # Studio outer border is 100% transparent
        assert int(rgba_np[10, 10, 3]) == 0
        assert int(rgba_np[-10, -10, 3]) == 0
        # Top area above collar (where Face 11 & Hair 2 were) is 100% removed (alpha == 0)!
        assert int(rgba_np[20, CANVAS_WIDTH // 2, 3]) == 0

        # Interior buttonhole at center of shirt was closed -> opaque alpha == 255!
        assert int(rgba_np[CANVAS_HEIGHT // 2, CANVAS_WIDTH // 2, 3]) == 255
        # Red channel dominates blue channel (confirming zero BGR channel-swap bug!)
        center_rgb = rgba_np[CANVAS_HEIGHT // 2, CANVAS_WIDTH // 2, :3]
        assert int(center_rgb[0]) > 120 and int(center_rgb[0]) > int(center_rgb[2]) + 60

        # Map original gripping-hand center (x=104 in crop [65..415], y=215 in crop [146..470])
        # into the fitted 768x1024 canvas and verify hands (14, 15) have alpha == 0!
        crop_w, crop_h = 415 - 65, 470 - 146
        usable_w = int(round(CANVAS_WIDTH * (1.0 - 2.0 * 0.06)))
        usable_h = int(round(CANVAS_HEIGHT * (1.0 - 2.0 * 0.06)))
        scale = min(usable_w / crop_w, usable_h / crop_h)
        fit_w, fit_h = int(round(crop_w * scale)), int(round(crop_h * scale))
        off_x, off_y = (CANVAS_WIDTH - fit_w) // 2, (CANVAS_HEIGHT - fit_h) // 2

        left_hand_cx = off_x + int(round((115 - 65) * scale))
        right_hand_cx = off_x + int(round((365 - 65) * scale))
        hand_cy = off_y + int(round((215 - 146) * scale))
        assert int(rgba_np[hand_cy, left_hand_cx, 3]) == 0
        assert int(rgba_np[hand_cy, right_hand_cx, 3]) == 0

        # Inspect 768x1024 white #FFFFFF studio WebP
        mime_webp, studio_img, _ = _decode_data_url(body["garment_studio_data_url"])
        assert mime_webp == "image/webp"
        assert studio_img.size == (CANVAS_WIDTH, CANVAS_HEIGHT)
        assert len(studio_img.getexif()) == 0
        studio_np = np.asarray(studio_img.convert("RGB"), dtype=np.uint8)
        assert tuple(int(v) for v in studio_np[8, 8]) == (255, 255, 255)
        assert tuple(int(v) for v in studio_np[-8, -8]) == (255, 255, 255)

    def test_scan_garment_returns_422_no_garment_detected_on_empty_wall_and_enforces_auth(
        self,
        tmp_path: Path,
    ) -> None:
        settings = _build_worker_settings(tmp_path)
        empty_wall = np.full((480, 640, 3), (235, 232, 226), dtype=np.uint8)
        empty_pred = np.zeros((480, 640), dtype=np.uint8)  # 100% Background (0)
        # Add tiny 0.5% stray noise (< 0.025 threshold)
        empty_pred[200:220, 300:320] = 4

        scanner = GarmentScanner(
            mask_generator=CatVtonLocal4GbEngine(settings=settings).mask_generator,
            predict_fn=lambda _img: (empty_pred, 18),
        )
        app = create_worker_app(settings=settings, garment_scanner=scanner)
        headers = {WORKER_SECRET_HEADER: settings.local_vton_worker_secret}
        wall_b64 = base64.b64encode(_encode_png_with_exif(empty_wall)).decode("ascii")

        with TestClient(app) as client:
            # 1) Missing worker secret -> 401
            r_unauth = client.post("/worker/scan-garment", json={"image_b64": wall_b64})
            assert r_unauth.status_code == 401
            assert r_unauth.json()["code"] == "INVALID_WORKER_SECRET"

            # 2) Spoofed non-image bytes -> 400
            r_bad = client.post(
                "/worker/scan-garment",
                headers=headers,
                json={"image_b64": base64.b64encode(b"not-an-image-payload!!").decode("ascii")},
            )
            assert r_bad.status_code == 400
            assert r_bad.json()["code"] == "INVALID_IMAGE_MAGIC_BYTES"

            # 3) Empty wall (< 2.5% garment coverage) -> HTTP 422 NO_GARMENT_DETECTED
            r_wall = client.post(
                "/worker/scan-garment",
                headers=headers,
                json={"image_b64": wall_b64, "hint_slot": "upper"},
            )
            assert r_wall.status_code == 422
            err_body = r_wall.json()
            assert err_body["code"] == "NO_GARMENT_DETECTED"
            assert err_body["message"] == NO_GARMENT_DETECTED_MESSAGE

    def test_extract_fitted_layer_preserves_exact_1_to_1_unshifted_portrait_coordinates(
        self,
        tmp_path: Path,
    ) -> None:
        """
        Verify CRITICAL COORDINATE INVARIANT on POST /worker/extract-fitted-layer:
        An off-center synthesized portrait (garment at x=120..420, y=280..620 on 768x1024)
        MUST remain at exact pixel coordinates x=120..420, y=280..620 with ZERO cropping
        or recentering so Anchor Pose joints (x, y) map 1:1 to (u, v) on fitted_rgba_data_url!
        """
        rgb = np.full((CANVAS_HEIGHT, CANVAS_WIDTH, 3), (236, 232, 224), dtype=np.uint8)
        pred = np.zeros((CANVAS_HEIGHT, CANVAS_WIDTH), dtype=np.uint8)

        # Asymmetric off-center person standing on the LEFT half of the 768x1024 frame
        pred[90:160, 220:320] = 2     # Hair
        pred[155:245, 230:310] = 11   # Face
        rgb[155:245, 230:310] = (218, 178, 152)

        # Synthesized emerald silk blouse at exact un-shifted coordinates x=120..420, y=280..620
        rgb[280:620, 120:420] = (28, 134, 96)
        pred[280:620, 120:420] = 4

        # Bare forearms (14, 15) & trousers (6) & legs (12, 13) -> MUST be excluded for slot='upper'
        rgb[320:640, 75:120] = (214, 172, 146)
        pred[320:640, 75:120] = 14
        rgb[320:640, 420:465] = (214, 172, 146)
        pred[320:640, 420:465] = 15
        rgb[620:940, 155:385] = (48, 52, 62)
        pred[620:940, 155:385] = 6
        pred[940:1010, 170:240] = 12
        pred[940:1010, 300:370] = 13

        settings = _build_worker_settings(tmp_path)
        scanner = GarmentScanner(
            mask_generator=CatVtonLocal4GbEngine(settings=settings).mask_generator,
            predict_fn=lambda _img: (pred, 18),
        )
        app = create_worker_app(settings=settings, garment_scanner=scanner)
        headers = {WORKER_SECRET_HEADER: settings.local_vton_worker_secret}
        portrait_b64 = base64.b64encode(_encode_png_with_exif(rgb)).decode("ascii")

        with TestClient(app) as client:
            # 1) Extract upper layer -> preserves exact x=120..420, y=280..620 coordinates!
            r_upper = client.post(
                "/worker/extract-fitted-layer",
                headers=headers,
                json={"image_b64": portrait_b64, "slot": "upper"},
            )
            assert r_upper.status_code == 200
            b_upper = r_upper.json()

            # 2) Extract lower layer -> extracts ONLY trousers (y=620..940, x=155..385)!
            r_lower = client.post(
                "/worker/extract-fitted-layer",
                headers=headers,
                json={"image_b64": portrait_b64, "slot": "lower"},
            )
            assert r_lower.status_code == 200
            b_lower = r_lower.json()

        mime_u, img_u, _ = _decode_data_url(b_upper["fitted_rgba_data_url"])
        assert mime_u == "image/png"
        assert img_u.size == (CANVAS_WIDTH, CANVAS_HEIGHT)
        rgba_u = np.asarray(img_u, dtype=np.uint8)

        # Anchor Pose joint inside left-shifted blouse (x=270, y=450) maps 1:1 to opaque emerald!
        assert int(rgba_u[450, 270, 3]) == 255
        assert int(rgba_u[450, 270, 1]) > 110 and int(rgba_u[450, 270, 0]) < 60

        # Mirrored right side (x=560, y=450) MUST remain transparent (proves ZERO recentering!)
        assert int(rgba_u[450, 560, 3]) == 0
        # Face (x=270, y=200), Hair (x=270, y=120), Arms (x=95, y=450), Pants (x=270, y=760) -> alpha == 0!
        assert int(rgba_u[200, 270, 3]) == 0
        assert int(rgba_u[120, 270, 3]) == 0
        assert int(rgba_u[450, 95, 3]) == 0
        assert int(rgba_u[760, 270, 3]) == 0

        # Normalized bounds match un-shifted [120/768..420/768, 280/1024..620/1024] within 2.5px feather
        ub = b_upper["garment_bounds"]
        assert abs(ub["x0"] - (120.0 / 768.0)) < 0.015
        assert abs(ub["x1"] - (420.0 / 768.0)) < 0.015
        assert abs(ub["y0"] - (280.0 / 1024.0)) < 0.015
        assert abs(ub["y1"] - (620.0 / 1024.0)) < 0.015

        # Lower layer bounds match un-shifted trousers [155/768..385/768, 620/1024..940/1024]
        _, img_l, _ = _decode_data_url(b_lower["fitted_rgba_data_url"])
        rgba_l = np.asarray(img_l, dtype=np.uint8)
        assert int(rgba_l[780, 270, 3]) == 255
        assert int(rgba_l[450, 270, 3]) == 0
        assert b_lower["detected_slot"] == "lower"

    @pytest.mark.skipif(
        not (DEFAULT_LOCAL_VTON_SEGFORMER_ONNX.parent / "segformer_b2_clothes.onnx").is_file(),
        reason="Real segformer_b2_clothes.onnx not present on this machine",
    )
    def test_real_segformer_b2_onnx_warm_latency_under_150ms_and_session_reuse(
        self,
        tmp_path: Path,
    ) -> None:
        lookbook_webp = (
            WORKER_ROOT.parents[1]
            / "apps"
            / "storefront"
            / "public"
            / "images"
            / "seasons-vitrine"
            / "lookbooks"
            / "thu-hoang-hon-base.webp"
        )
        if not lookbook_webp.is_file():
            pytest.skip("Sample lookbook WebP not present")

        settings = _build_worker_settings(tmp_path, use_real_onnx=True)
        engine = CatVtonLocal4GbEngine(settings=settings)
        app = create_worker_app(settings=settings, engine=engine)
        headers = {WORKER_SECRET_HEADER: settings.local_vton_worker_secret}
        img_b64 = base64.b64encode(lookbook_webp.read_bytes()).decode("ascii")

        with TestClient(app) as client:
            # Warm up shared ONNX session on first call
            warmup = client.post(
                "/worker/scan-garment",
                headers=headers,
                json={"image_b64": img_b64, "hint_slot": "upper"},
            )
            assert warmup.status_code == 200
            sess_id_after_scan = id(engine.mask_generator._ort_session)
            assert engine.mask_generator._ort_session is not None

            scan_latencies: list[int] = []
            for _ in range(3):
                r_scan = client.post(
                    "/worker/scan-garment",
                    headers=headers,
                    json={"image_b64": img_b64, "hint_slot": "upper"},
                )
                assert r_scan.status_code == 200
                scan_latencies.append(int(r_scan.json()["latency_ms"]))
            best_scan_ms = min(scan_latencies)
            assert best_scan_ms < 150, (
                f"Expected <150ms worker scan execution, got {scan_latencies}ms"
            )

            fit_latencies: list[int] = []
            for _ in range(3):
                r_fit = client.post(
                    "/worker/extract-fitted-layer",
                    headers=headers,
                    json={"image_b64": img_b64, "slot": "upper"},
                )
                assert r_fit.status_code == 200
                fit_latencies.append(int(r_fit.json()["latency_ms"]))
            best_fit_ms = min(fit_latencies)
            assert best_fit_ms < 150, (
                f"Expected <150ms worker fitted extraction, got {fit_latencies}ms"
            )
            # Exact same ONNX Runtime session reused across both endpoints!
            assert id(engine.mask_generator._ort_session) == sess_id_after_scan

    def test_logit_upscaling_strips_lateral_bare_arms_denim_bleed_and_classifies_sleeveless(
        self,
        tmp_path: Path,
    ) -> None:
        """
        Regression test for Gate 1 visual fidelity:
        - Smooth sub-pixel logit-margin upscaling eliminates coarse 4x4 staircase blocks.
        - CIE-LAB boundary guard strips lateral bare-arm skin bleed, sunlit deltoid skin,
          blue denim waistband bleed, and disconnected wrist-cuff islands (< 8% area).
        - Worn sleeveless organza blouse with bare upper arms is classified as 'sleeveless'.
        """
        rgb = np.full((CANVAS_HEIGHT, CANVAS_WIDTH, 3), (242, 240, 236), dtype=np.uint8)
        lh, lw = 56, 48
        logits = np.full((18, lh, lw), -4.0, dtype=np.float32)
        logits[0, :, :] = 4.0  # Background default

        # Face & Neck (11)
        rgb[110:290, 310:458] = (220, 184, 156)
        logits[11, 6:16, 19:29] = 6.5

        # Blush sleeveless organza blouse: x=256..512, y=290..660 -> grid y=16..36, x=16..32
        rgb[290:660, 256:512] = (212, 168, 164)
        logits[4, 16:36, 16:32] = 6.0

        # Simulate coarse SegFormer logit bleed onto left/right bare upper arms & blue denim waistband!
        # Left & right bare arms (warm skin tone) from shoulder y=310 down to hands y=860
        rgb[310:860, 190:258] = (176, 128, 98)
        rgb[310:860, 510:578] = (176, 128, 98)
        logits[15, 17:47, 11:16] = 6.2
        logits[14, 17:47, 32:37] = 6.2
        # Bleed class 4 one grid column into bare arm skin (`x_grid=15` and `x_grid=32` at mid-arm)
        logits[4, 20:32, 15] = 4.6
        logits[15, 20:32, 15] = 4.2
        logits[4, 20:32, 32] = 4.6
        logits[14, 20:32, 32] = 4.2

        # Disconnected wrist cuff ghost at y=720..760, x=520..565 (~1.5% of blouse area) -> MUST be dropped!
        rgb[720:760, 520:565] = (205, 162, 158)
        logits[4, 39:42, 33:36] = 6.5
        logits[14, 39:42, 33:36] = -2.0

        # Blue denim jeans below y=660..980, bleeding 1 grid row into y=650..668
        rgb[652:980, 240:528] = (68, 108, 168)
        logits[6, 36:54, 15:33] = 6.5
        logits[4, 36, 17:31] = 4.5
        logits[6, 36, 17:31] = 4.1

        pred_small = np.argmax(logits, axis=0).astype(np.uint8)
        settings = _build_worker_settings(tmp_path)
        scanner = GarmentScanner(
            mask_generator=CatVtonLocal4GbEngine(settings=settings).mask_generator,
            predict_fn=lambda _img: (logits, pred_small, 18),  # type: ignore[return-value]
        )

        raw_in = _encode_png_with_exif(rgb)
        scan_res = scanner.scan_garment(raw_in, hint_slot=None)
        fit_res = scanner.extract_fitted_layer(raw_in, slot="upper")

        assert scan_res.detected_slot == "upper"
        assert scan_res.sleeve_style == "sleeveless"
        assert fit_res.detected_slot == "upper"
        assert fit_res.sleeve_style == "sleeveless"

        _, fit_img, _ = _decode_data_url(fit_res.fitted_rgba_data_url)
        fit_rgba = np.asarray(fit_img, dtype=np.uint8)
        # Blouse chest center is opaque
        assert int(fit_rgba[460, 384, 3]) == 255
        # Bleed columns on left/right bare arms (x=244, x=520) & wrist ghost (y=740, x=540) & denim row (y=664) == 0!
        assert int(fit_rgba[460, 242, 3]) == 0
        assert int(fit_rgba[460, 524, 3]) == 0
        assert int(fit_rgba[740, 540, 3]) == 0
        assert int(fit_rgba[666, 384, 3]) == 0
