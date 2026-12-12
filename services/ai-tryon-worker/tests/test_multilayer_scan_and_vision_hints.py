from __future__ import annotations

import base64
import io
import sys
from pathlib import Path
from typing import Any
from unittest.mock import patch

import cv2
import numpy as np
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
)
from app.config import WorkerSettings
from app.garment_scanner import CANVAS_HEIGHT, CANVAS_WIDTH, GarmentScanner
from app.main import WORKER_SECRET_HEADER, create_worker_app
from app.mask_generator import OfflineAgnosticMaskGenerator


def _encode_jpeg_with_exif(rgb: np.ndarray) -> bytes:
    img = Image.fromarray(rgb, mode="RGB")
    exif = Image.Exif()
    exif[271] = "EditorialCameraExif"
    exif[305] = "LocationPrivateTag"
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=95, exif=exif.tobytes())
    return buf.getvalue()


def _encode_png(rgb: np.ndarray) -> bytes:
    buf = io.BytesIO()
    Image.fromarray(rgb, mode="RGB").save(buf, format="PNG")
    return buf.getvalue()


def _decode_data_url(data_url: str) -> tuple[str, Image.Image]:
    assert data_url.startswith("data:image/")
    header, b64_part = data_url.split(",", 1)
    mime = header.split(";")[0].replace("data:", "")
    raw = base64.b64decode(b64_part)
    img = Image.open(io.BytesIO(raw))
    img.load()
    return mime, img


def _build_settings(tmp_path: Path) -> WorkerSettings:
    models_dir = tmp_path / "ai-models"
    models_dir.mkdir(parents=True, exist_ok=True)
    tmp_dir = tmp_path / "tmp"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    return WorkerSettings(
        _env_file=None,
        LOCAL_VTON_WORKER_PORT=4019,
        LOCAL_VTON_WORKER_SECRET="test-multilayer-worker-secret-2026",
        LOCAL_VTON_MODELS_DIR=str(models_dir),
        LOCAL_VTON_SEGFORMER_ONNX=str(models_dir / "segformer-clothes" / "segformer_b2_clothes.onnx"),
        TRYON_TMP_DIR=str(tmp_dir),
    )


def _make_synthetic_two_piece_editorial_rgb(
    width: int = 480,
    height: int = 640,
) -> tuple[np.ndarray, np.ndarray]:
    """
    Create a full-body synthetic editorial photo of a model wearing:
      - Burgundy structured shirt (`Upper-clothes = 4`)
      - Navy tailored trousers with two separated legs (`Pants = 6`)
      - Warm skin head/neck (`11`), hair (`2`), bare forearms (`14, 15`), and tan shoes (`9, 10`)
      on a soft studio backdrop (`236, 234, 228`).
    """
    rgb = np.full((height, width, 3), (236, 234, 228), dtype=np.uint8)
    pred = np.zeros((height, width), dtype=np.uint8)

    # Hair (2) & Face/Neck (11)
    cv2.ellipse(rgb, (width // 2, 54), (36, 24), 0, 180, 360, (36, 28, 24), -1)
    cv2.ellipse(pred, (width // 2, 54), (36, 24), 0, 180, 360, 2, -1)
    cv2.ellipse(rgb, (width // 2, 86), (30, 36), 0, 0, 360, (218, 178, 150), -1)
    cv2.ellipse(pred, (width // 2, 86), (30, 36), 0, 0, 360, 11, -1)
    rgb[118:142, width // 2 - 14 : width // 2 + 14] = (214, 174, 146)
    pred[118:142, width // 2 - 14 : width // 2 + 14] = 11

    # Burgundy upper top (y=142..330, x=145..335 + short sleeves x=108..372)
    rgb[142:330, 145:335] = (168, 34, 52)
    pred[142:330, 145:335] = 4
    rgb[148:225, 108:148] = (168, 34, 52)
    pred[148:225, 108:148] = 4
    rgb[148:225, 332:372] = (168, 34, 52)
    pred[148:225, 332:372] = 4

    # Bare forearms (14, 15)
    rgb[226:380, 104:134] = (214, 174, 146)
    pred[226:380, 104:134] = 14
    rgb[226:380, 346:376] = (214, 174, 146)
    pred[226:380, 346:376] = 15

    # Navy tailored trousers (y=330..576) with waist block + two distinct trouser legs
    rgb[330:388, 156:324] = (28, 46, 92)
    pred[330:388, 156:324] = 6
    rgb[388:576, 158:228] = (28, 46, 92)
    pred[388:576, 158:228] = 6
    rgb[388:576, 252:322] = (28, 46, 92)
    pred[388:576, 252:322] = 6

    # Footwear at bottom (9, 10) -> must be excluded from lower garment!
    rgb[580:618, 156:226] = (128, 86, 52)
    pred[580:618, 156:226] = 9
    rgb[580:618, 254:324] = (128, 86, 52)
    pred[580:618, 254:324] = 10

    return rgb, pred


def _make_bare_skin_synthetic_torso(width: int = 512, height: int = 680) -> np.ndarray:
    """Create a synthetic bare-skin upper-body portrait with zero shirt pixels."""
    arr = np.full((height, width, 3), (238, 235, 229), dtype=np.uint8)
    cx = width // 2
    # Hair + Head + Neck
    cv2.ellipse(arr, (cx, int(height * 0.10)), (42, 26), 0, 180, 360, (38, 30, 26), -1)
    cv2.ellipse(arr, (cx, int(height * 0.15)), (38, 46), 0, 0, 360, (214, 172, 144), -1)
    cv2.rectangle(
        arr,
        (cx - 18, int(height * 0.20)),
        (cx + 18, int(height * 0.26)),
        (212, 170, 142),
        -1,
    )
    # Bare skin chest, ribs, and abdomen down to hip/waist line (y=0.26..0.67*H)
    torso_poly = np.array(
        [
            [cx - 20, int(height * 0.25)],
            [cx + 20, int(height * 0.25)],
            [int(width * 0.74), int(height * 0.29)],
            [int(width * 0.70), int(height * 0.67)],
            [int(width * 0.30), int(height * 0.67)],
            [int(width * 0.26), int(height * 0.29)],
        ],
        dtype=np.int32,
    )
    cv2.fillPoly(arr, [torso_poly], (212, 170, 142))
    # Bare left & right arms
    cv2.rectangle(
        arr,
        (int(width * 0.17), int(height * 0.29)),
        (int(width * 0.26), int(height * 0.72)),
        (208, 166, 138),
        -1,
    )
    cv2.rectangle(
        arr,
        (int(width * 0.74), int(height * 0.29)),
        (int(width * 0.83), int(height * 0.72)),
        (208, 166, 138),
        -1,
    )
    # Dark trousers below waist
    cv2.rectangle(
        arr,
        (int(width * 0.30), int(height * 0.67)),
        (int(width * 0.70), int(height * 0.97)),
        (44, 48, 58),
        -1,
    )
    return arr


class TestMultiLayerGarmentSetScanEndpoint:
    def test_scan_garment_set_auth_401_magic_bytes_400_and_empty_wall_422(
        self,
        tmp_path: Path,
    ) -> None:
        settings = _build_settings(tmp_path)
        empty_wall = np.full((480, 360, 3), (235, 233, 228), dtype=np.uint8)
        empty_pred = np.zeros((480, 360), dtype=np.uint8)

        scanner = GarmentScanner(
            mask_generator=CatVtonLocal4GbEngine(settings=settings).mask_generator,
            predict_fn=lambda _img: (empty_pred, 18),
        )
        app = create_worker_app(settings=settings, garment_scanner=scanner)
        headers = {WORKER_SECRET_HEADER: settings.local_vton_worker_secret}
        valid_wall_b64 = base64.b64encode(_encode_png(empty_wall)).decode("ascii")

        with TestClient(app) as client:
            # 1) Missing or wrong X-TryOn-Worker-Secret -> HTTP 401
            r_missing = client.post(
                "/v1/local-vton/scan-garment-set",
                json={"image_b64": valid_wall_b64},
            )
            assert r_missing.status_code == 401
            assert r_missing.json()["code"] == "INVALID_WORKER_SECRET"

            r_bad_secret = client.post(
                "/v1/local-vton/scan-garment-set",
                headers={WORKER_SECRET_HEADER: "wrong-worker-secret"},
                json={"image_b64": valid_wall_b64},
            )
            assert r_bad_secret.status_code == 401
            assert r_bad_secret.json()["code"] == "INVALID_WORKER_SECRET"

            # 2) Spoofed text / fake JPEG magic bytes -> HTTP 400 INVALID_IMAGE_MAGIC_BYTES
            spoofed_b64 = base64.b64encode(b"<html>spoofed-not-an-image</html>").decode("ascii")
            r_spoof = client.post(
                "/v1/local-vton/scan-garment-set",
                headers=headers,
                json={"image_b64": spoofed_b64},
            )
            assert r_spoof.status_code == 400
            assert r_spoof.json()["code"] == "INVALID_IMAGE_MAGIC_BYTES"

            fake_jpg_b64 = base64.b64encode(b"\xff\xd8\xff\xe0\x00\x10JFIF" + b"\x00" * 48).decode("ascii")
            r_fake_jpg = client.post(
                "/v1/local-vton/scan-garment-set",
                headers=headers,
                json={"imageDataUrl": f"data:image/jpeg;base64,{fake_jpg_b64}"},
            )
            assert r_fake_jpg.status_code == 400
            assert r_fake_jpg.json()["code"] == "INVALID_IMAGE_MAGIC_BYTES"

            # 3) Unsupported targetSlots value -> HTTP 400 INVALID_GARMENT_SLOT
            r_bad_slot = client.post(
                "/v1/local-vton/scan-garment-set",
                headers=headers,
                json={"image_b64": valid_wall_b64, "targetSlots": ["hat"]},
            )
            assert r_bad_slot.status_code == 400
            assert r_bad_slot.json()["code"] == "INVALID_GARMENT_SLOT"

            # 4) Empty wall (0 garment layers above threshold) -> HTTP 422 NO_GARMENT_DETECTED
            r_empty = client.post(
                "/v1/local-vton/scan-garment-set",
                headers=headers,
                json={"image_b64": valid_wall_b64},
            )
            assert r_empty.status_code == 422
            assert r_empty.json()["code"] == "NO_GARMENT_DETECTED"

    def test_scan_garment_set_extracts_upper_and_lower_studio_768x1024_layers_zero_disk_io(
        self,
        tmp_path: Path,
    ) -> None:
        """
        Verify POST /v1/local-vton/scan-garment-set extracts clean centered 768x1024 #FFFFFF
        studio layers for BOTH `upper` and `lower` from a synthetic 2-piece outfit in BOTH
        ATR-18 semantic mode AND pure-OpenCV fallback mode, while keeping existing
        POST /v1/local-vton/scan-garment 100% compatible and writing 0 files to disk.
        """
        settings = _build_settings(tmp_path)
        rgb, atr_pred = _make_synthetic_two_piece_editorial_rgb()
        jpg_bytes = _encode_jpeg_with_exif(rgb)
        data_url = f"data:image/jpeg;base64,{base64.b64encode(jpg_bytes).decode('ascii')}"
        headers = {WORKER_SECRET_HEADER: settings.local_vton_worker_secret}
        tmp_dir = Path(settings.local_vton_tmp_dir)

        for mode, pred_fn in (
            ("atr18_semantic", lambda _img: (atr_pred, 18)),
            ("opencv_fallback", None),
        ):
            engine = CatVtonLocal4GbEngine(settings=settings)
            scanner = GarmentScanner(
                mask_generator=engine.mask_generator,
                predict_fn=pred_fn,
            )
            app = create_worker_app(settings=settings, engine=engine, garment_scanner=scanner)
            before_files = list(tmp_dir.rglob("*"))

            with TestClient(app) as client:
                resp = client.post(
                    "/v1/local-vton/scan-garment-set",
                    headers=headers,
                    json={"imageDataUrl": data_url},
                )
                assert resp.status_code == 200, f"{mode}: unexpected status {resp.status_code}: {resp.text}"
                body = resp.json()

                # Verify existing single-garment endpoint `/v1/local-vton/scan-garment` stays 100% intact
                single_resp = client.post(
                    "/v1/local-vton/scan-garment",
                    headers=headers,
                    json={"image_b64": data_url, "hint_slot": "upper"},
                )
                assert single_resp.status_code == 200
                assert single_resp.json()["detected_slot"] == "upper"

            # Zero disk writes invariant
            assert list(tmp_dir.rglob("*")) == before_files

            assert body["ok"] is True
            assert body["isMultiLayerSet"] is True
            assert isinstance(body["latencyMs"], int) and body["latencyMs"] >= 1

            layers = body["layers"]
            assert len(layers) == 2, f"{mode}: expected 2 layers, got {[l['slot'] for l in layers]}"
            by_slot = {layer["slot"]: layer for layer in layers}
            assert set(by_slot.keys()) == {"upper", "lower"}

            # Inspect extracted upper layer (burgundy top on pure #FFFFFF 768x1024 studio canvas)
            upper_layer = by_slot["upper"]
            assert upper_layer["mimeType"] == "image/webp"
            assert upper_layer["coverageRatio"] >= 0.08
            assert upper_layer["sleeveStyle"] in ("short_sleeve", "long_sleeve", "sleeveless")
            u_mime, u_img = _decode_data_url(upper_layer["cleanGarmentB64"])
            assert u_mime == "image/webp"
            assert u_img.size == (CANVAS_WIDTH, CANVAS_HEIGHT)
            assert len(u_img.getexif()) == 0
            u_np = np.asarray(u_img.convert("RGB"), dtype=np.uint8)
            assert tuple(int(v) for v in u_np[8, 8]) == (255, 255, 255)
            assert tuple(int(v) for v in u_np[-8, -8]) == (255, 255, 255)
            u_center = u_np[CANVAS_HEIGHT // 2, CANVAS_WIDTH // 2]
            assert int(u_center[0]) > 120 and int(u_center[0]) > int(u_center[2]) + 50, (
                f"{mode}: upper center pixel not burgundy: {u_center}"
            )

            # Inspect extracted lower layer (navy trousers on pure #FFFFFF 768x1024 studio canvas)
            lower_layer = by_slot["lower"]
            assert lower_layer["mimeType"] == "image/webp"
            assert lower_layer["coverageRatio"] >= 0.06
            assert lower_layer["sleeveStyle"] == "sleeveless"
            l_mime, l_img = _decode_data_url(lower_layer["cleanGarmentB64"])
            assert l_mime == "image/webp"
            assert l_img.size == (CANVAS_WIDTH, CANVAS_HEIGHT)
            assert len(l_img.getexif()) == 0
            l_np = np.asarray(l_img.convert("RGB"), dtype=np.uint8)
            assert tuple(int(v) for v in l_np[8, 8]) == (255, 255, 255)
            assert tuple(int(v) for v in l_np[-8, -8]) == (255, 255, 255)
            # Sample upper-waist region of centered trousers (above inter-leg gap) -> navy blue dominates red!
            navy_mask = (l_np[:, :, 2].astype(np.int16) - l_np[:, :, 0].astype(np.int16)) > 35
            assert int(np.count_nonzero(navy_mask)) > 25_000, f"{mode}: lower layer missing navy trousers!"

    def test_scan_garment_set_three_layer_open_blazer_split_and_single_top_dedup(
        self,
        tmp_path: Path,
    ) -> None:
        settings = _build_settings(tmp_path)
        rgb, atr_pred = _make_synthetic_two_piece_editorial_rgb()

        # Paint open-front charcoal blazer on outer torso + long sleeves, with crisp ivory shirt in center chest!
        rgb[142:332, 140:340] = (42, 44, 48)      # Charcoal outer blazer panels
        atr_pred[142:332, 140:340] = 4
        rgb[148:340, 106:142] = (42, 44, 48)      # Left blazer sleeve
        atr_pred[148:340, 106:142] = 4
        rgb[148:340, 338:374] = (42, 44, 48)      # Right blazer sleeve
        atr_pred[148:340, 338:374] = 4
        rgb[146:320, 212:268] = (244, 240, 228)   # Ivory inner shirt visible down center sternum!
        atr_pred[146:320, 212:268] = 4

        scanner = GarmentScanner(
            mask_generator=CatVtonLocal4GbEngine(settings=settings).mask_generator,
            predict_fn=lambda _img: (atr_pred, 18),
        )
        res_3 = scanner.scan_garment_set(
            _encode_png(rgb),
            target_slots=["outerwear", "upper", "lower"],
        )
        assert res_3["ok"] is True
        assert res_3["isMultiLayerSet"] is True
        assert [item["slot"] for item in res_3["layers"]] == ["outerwear", "upper", "lower"]

        # Conversely, if the upper torso is a single solid color (no distinct inner shirt),
        # requesting ["outerwear", "upper", "lower"] must cleanly deduplicate torso instead of duplicating!
        solid_rgb, solid_pred = _make_synthetic_two_piece_editorial_rgb()
        scanner_solid = GarmentScanner(
            mask_generator=CatVtonLocal4GbEngine(settings=settings).mask_generator,
            predict_fn=lambda _img: (solid_pred, 18),
        )
        res_dedup = scanner_solid.scan_garment_set(
            _encode_png(solid_rgb),
            target_slots=["outerwear", "upper", "lower"],
        )
        assert res_dedup["ok"] is True
        assert res_dedup["isMultiLayerSet"] is True
        assert [item["slot"] for item in res_dedup["layers"]] == ["outerwear", "lower"]


class TestVisionPreflightHintsMaskAndSynthesize:
    def test_bare_skin_torso_hint_produces_healthy_masked_ratio_above_018_in_both_backends(
        self,
    ) -> None:
        """
        Verify `visionHints.bareSkinTorsoDetected=True` expands anatomical torso inpainting
        cleanly from below chin/neck line to hip/waist line (`masked_ratio >= 0.18`) even when
        SegFormer detects ZERO (`0`) existing `Upper-clothes (4)` pixels (and in OpenCV fallback).
        """
        bare_rgb = _make_bare_skin_synthetic_torso(width=512, height=680)
        h, w = bare_rgb.shape[:2]

        # Case 1: SegFormer ATR-18 predicts Hair(2) + Face(11) on head + Pants(6) at bottom,
        # and ZERO Upper-clothes(4) pixels across the entire bare-skin torso!
        zero_upper_pred = np.zeros((h, w), dtype=np.uint8)
        cv2.ellipse(zero_upper_pred, (w // 2, int(h * 0.10)), (42, 26), 0, 180, 360, 2, -1)
        cv2.ellipse(zero_upper_pred, (w // 2, int(h * 0.15)), (38, 46), 0, 0, 360, 11, -1)
        zero_upper_pred[int(h * 0.67) : int(h * 0.97), int(w * 0.30) : int(w * 0.70)] = 6

        gen_seg = OfflineAgnosticMaskGenerator(segformer_onnx_path=None, dilation_px=16)
        gen_seg._run_segformer_onnx = (  # type: ignore[method-assign]
            lambda _rgb, ct, **kw: gen_seg._build_segformer_masks_from_pred(
                zero_upper_pred,
                18,
                ct,
                **kw,
            )
        )
        res_seg = gen_seg.generate(
            bare_rgb,
            cloth_type="upper",
            vision_hints={"bareSkinTorsoDetected": True},
        )
        assert res_seg.backend == "segformer_onnx"
        assert res_seg.masked_ratio >= 0.18, f"Expected masked_ratio >= 0.18, got {res_seg.masked_ratio}"
        assert res_seg.pose_too_close is False
        # Center bare chest (y=0.30..0.60*H, x=0.36..0.64*W) is solidly masked
        assert float(
            np.mean(res_seg.binary_mask[int(h * 0.30) : int(h * 0.60), int(w * 0.36) : int(w * 0.64)] > 0)
        ) >= 0.95
        # Face above chin has strictly ZERO overlap with binary_mask
        assert int(np.count_nonzero((res_seg.binary_mask > 0) & (res_seg.face_protect_mask > 0))) == 0

        # Case 2: Pure OpenCV anatomical fallback mode (no SegFormer ONNX weights)
        gen_cv = OfflineAgnosticMaskGenerator(segformer_onnx_path=None, dilation_px=16)
        res_cv = gen_cv.generate(
            bare_rgb,
            cloth_type="upper",
            vision_hints={"bareSkinTorsoDetected": True},
        )
        assert res_cv.backend == "opencv_anatomical_skin_guard"
        assert res_cv.masked_ratio >= 0.18, f"Expected OpenCV masked_ratio >= 0.18, got {res_cv.masked_ratio}"
        assert res_cv.pose_too_close is False
        assert float(
            np.mean(res_cv.binary_mask[int(h * 0.28) : int(h * 0.60), int(w * 0.36) : int(w * 0.64)] > 0)
        ) >= 0.95
        assert int(np.count_nonzero((res_cv.binary_mask > 0) & (res_cv.face_protect_mask > 0))) == 0

    def test_severe_backlit_clahe_pre_mask_pass_and_v1_local_vton_synthesize_forwarding(
        self,
        tmp_path: Path,
    ) -> None:
        """
        Verify:
        1. `severeBacklitDetected=True` runs gentle LAB L-channel CLAHE (`clipLimit=2.2, tileGridSize=(8,8)`)
           on a working copy of `person_rgb` for mask parsing (enhancing dark silhouette contrast without
           mutating original `person_rgb` or shifting chroma).
        2. `sleeveStyleHint` overrides sleeve masking cleanly (`sleeveless` leaves bare forearms unmasked).
        3. `POST /v1/local-vton/synthesize` accepts optional `visionHints` and forwards it end-to-end
           into `engine.synthesize -> mask_generator.generate`, while keeping callers without `visionHints`
           100% unchanged.
        """
        # Create a severely backlit portrait: blown-out bright window backdrop (245) + dark crushed silhouette (12..44)
        h, w = 680, 512
        backlit_rgb = np.full((h, w, 3), (245, 244, 240), dtype=np.uint8)
        cv2.ellipse(backlit_rgb, (w // 2, int(h * 0.15)), (38, 46), 0, 0, 360, (44, 34, 28), -1)
        ty0, ty1 = int(h * 0.27), int(h * 0.62)
        tx0, tx1 = int(w * 0.28), int(w * 0.72)
        yy, xx = np.mgrid[ty0:ty1, tx0:tx1]
        # Realistic dark backlit jacket pleats + subtle vertical shadow gradient (12..42)
        pleat = (((xx - tx0) * 5 + (yy - ty0) * 3) % 24).astype(np.int16)
        backlit_rgb[ty0:ty1, tx0:tx1, 0] = np.clip(14 + pleat, 0, 255).astype(np.uint8)
        backlit_rgb[ty0:ty1, tx0:tx1, 1] = np.clip(18 + pleat, 0, 255).astype(np.uint8)
        backlit_rgb[ty0:ty1, tx0:tx1, 2] = np.clip(26 + pleat, 0, 255).astype(np.uint8)
        orig_snapshot = backlit_rgb.copy()

        clahe_rgb = OfflineAgnosticMaskGenerator.apply_backlit_clahe_rgb(backlit_rgb)
        # Original buffer MUST NOT be mutated!
        assert np.array_equal(backlit_rgb, orig_snapshot)
        assert clahe_rgb.shape == backlit_rgb.shape and clahe_rgb.dtype == np.uint8

        # Shadow torso local contrast in L channel increases after CLAHE while A/B chroma stays locked
        orig_lab = cv2.cvtColor(backlit_rgb, cv2.COLOR_RGB2LAB).astype(np.float32)
        clahe_lab = cv2.cvtColor(clahe_rgb, cv2.COLOR_RGB2LAB).astype(np.float32)
        torso_slice = (slice(int(h * 0.28), int(h * 0.60)), slice(int(w * 0.30), int(w * 0.70)))
        assert float(clahe_lab[torso_slice][:, :, 0].std()) > float(orig_lab[torso_slice][:, :, 0].std()) * 1.15
        assert float(np.max(np.abs(clahe_lab[torso_slice][:, :, 1] - orig_lab[torso_slice][:, :, 1]))) <= 2.0
        assert float(np.max(np.abs(clahe_lab[torso_slice][:, :, 2] - orig_lab[torso_slice][:, :, 2]))) <= 2.0

        # Verify generate() passes the CLAHE-enhanced RGB into SegFormer while honoring sleeveStyleHint
        captured_seg_inputs: list[tuple[np.ndarray, str]] = []
        atr_pred = np.zeros((h, w), dtype=np.uint8)
        atr_pred[int(h * 0.10) : int(h * 0.21), int(w * 0.40) : int(w * 0.60)] = 11
        atr_pred[int(h * 0.27) : int(h * 0.62), int(w * 0.28) : int(w * 0.72)] = 4
        atr_pred[int(h * 0.30) : int(h * 0.72), int(w * 0.18) : int(w * 0.27)] = 14
        atr_pred[int(h * 0.30) : int(h * 0.72), int(w * 0.73) : int(w * 0.82)] = 15

        gen = OfflineAgnosticMaskGenerator(segformer_onnx_path=None, dilation_px=12)

        def _spy_seg(
            in_rgb: np.ndarray,
            ct: str,
            *,
            sleeve_style: str = "long_sleeve",
            pose_landmarks: Any = None,
            dilation_px: int | None = None,
            bare_skin_torso_detected: bool = False,
        ):
            captured_seg_inputs.append((in_rgb.copy(), sleeve_style))
            return gen._build_segformer_masks_from_pred(
                atr_pred,
                18,
                ct,  # type: ignore[arg-type]
                sleeve_style=sleeve_style,  # type: ignore[arg-type]
                pose_landmarks=pose_landmarks,
                dilation_px=dilation_px,
                rgb=in_rgb,
                bare_skin_torso_detected=bare_skin_torso_detected,
            )

        gen._run_segformer_onnx = _spy_seg  # type: ignore[method-assign]

        # Pass a long-sleeve looking block garment, but override with sleeveStyleHint="sleeveless"
        wide_garment = np.full((512, 384, 3), (40, 50, 70), dtype=np.uint8)
        mask_res = gen.generate(
            backlit_rgb,
            cloth_type="upper",
            garment_image=wide_garment,
            vision_hints={
                "severeBacklitDetected": True,
                "bareSkinTorsoDetected": False,
                "sleeveStyleHint": "sleeveless",
            },
        )
        assert np.array_equal(backlit_rgb, orig_snapshot)
        assert len(captured_seg_inputs) == 1
        seg_rgb_seen, sleeve_seen = captured_seg_inputs[0]
        assert sleeve_seen == "sleeveless"
        assert mask_res.sleeve_style == "sleeveless"
        assert np.array_equal(seg_rgb_seen, clahe_rgb)
        assert not np.array_equal(seg_rgb_seen, backlit_rgb)
        # Forearms stay unmasked because sleeveStyleHint="sleeveless" overrode wide_garment!
        assert float(np.mean(mask_res.binary_mask[int(h * 0.50) : int(h * 0.68), int(w * 0.19) : int(w * 0.26)] > 0)) == 0.0

        # End-to-end HTTP route verification on POST /v1/local-vton/synthesize -> engine -> mask_generator
        settings = _build_settings(tmp_path)
        engine = CatVtonLocal4GbEngine(settings=settings, mask_generator=gen)
        ready_snap = WorkerReadinessSnapshot(
            ok=True,
            mode="SELF_HOSTED_OFFLINE",
            gpu_name="RTX 3050 Ti",
            vram_total_mb=4096,
            vram_free_mb=3600,
            cuda_available=True,
            weights_ready=True,
            pipeline_loaded=False,
            lora_loaded=False,
            segformer_onnx_ready=True,
            infer_resolution="512x680 -> 768x1024",
            idle_unload_seconds=300,
        )

        class _StopAfterMaskGen(RuntimeError):
            pass

        recorded_gen_calls: list[dict[str, Any]] = []
        orig_gen_fn = gen.generate

        def _recording_generate(person_img: Any, *args: Any, **kwargs: Any):
            recorded_gen_calls.append(dict(kwargs))
            raise _StopAfterMaskGen("verified-mask-gen-kwargs")

        app = create_worker_app(settings=settings, engine=engine)
        headers = {WORKER_SECRET_HEADER: settings.local_vton_worker_secret}
        person_b64 = base64.b64encode(_encode_png(backlit_rgb)).decode("ascii")
        garment_b64 = base64.b64encode(_encode_png(wide_garment)).decode("ascii")

        with (
            patch.object(engine, "inspect_readiness", return_value=ready_snap),
            patch.object(gen, "generate", side_effect=_recording_generate),
            TestClient(app, raise_server_exceptions=False) as client,
        ):
            r_hinted = client.post(
                "/v1/local-vton/synthesize",
                headers=headers,
                json={
                    "human_image_b64": person_b64,
                    "garment_image_b64": garment_b64,
                    "cloth_type": "upper",
                    "visionHints": {
                        "bareSkinTorsoDetected": True,
                        "severeBacklitDetected": True,
                        "sleeveStyleHint": "short_sleeve",
                    },
                },
            )
            assert r_hinted.status_code == 500
            assert len(recorded_gen_calls) == 1
            assert recorded_gen_calls[0]["vision_hints"] == {
                "bareSkinTorsoDetected": True,
                "severeBacklitDetected": True,
                "sleeveStyleHint": "short_sleeve",
            }

            # Omitting visionHints keeps existing callers 100% unchanged
            r_plain = client.post(
                "/v1/local-vton/synthesize",
                headers=headers,
                json={
                    "human_image_b64": person_b64,
                    "garment_image_b64": garment_b64,
                    "cloth_type": "upper",
                },
            )
            assert r_plain.status_code == 500
            assert len(recorded_gen_calls) == 2
            assert "vision_hints" not in recorded_gen_calls[1]
        _ = orig_gen_fn
