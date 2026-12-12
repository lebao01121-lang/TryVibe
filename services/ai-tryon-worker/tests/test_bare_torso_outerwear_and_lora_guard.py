from __future__ import annotations

import json
import logging
import struct
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import cv2
import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

WORKER_ROOT = Path(__file__).resolve().parents[1]
if str(WORKER_ROOT) not in sys.path:
    sys.path.insert(0, str(WORKER_ROOT))

from app.catvton_engine import (
    CatVtonLocal4GbEngine,
    GARMENT_STARVED_LORA_MAX_EFFECTIVE_MULTIPLIER,
    LOW_RANK_SMOKE_LORA_SCALE_CAP,
    WorkerReadinessSnapshot,
    inspect_safetensors_lora_header,
    resolve_effective_lora_scale,
)
from app.config import (
    DEFAULT_LOCAL_VTON_LORA_PATH,
    DEFAULT_LOCAL_VTON_SEGFORMER_ONNX,
    WorkerSettings,
)
from app.main import create_worker_app
from app.mask_generator import OfflineAgnosticMaskGenerator

REAL_5D60_PATH = Path(
    r"D:\github\TryVibe\.local-minio\atelier-private-tryon\uploads\5d60e8f3-a240-48d6-bdc4-e5b8d08d8e58.webp"
)


def _make_backlit_shirtless_portrait_rgb(width: int = 768, height: int = 1024) -> np.ndarray:
    """
    Synthesize a realistic backlit webcam shirtless portrait matching forensic artifact `5d60e8f3`
    (blown-out wall `~227`, face `~122`, warm bare torso `[140, 127, 113]`, bare upper/lower arms).
    """
    arr = np.full((height, width, 3), (228, 227, 224), dtype=np.uint8)
    cx = width // 2

    # Hair crown
    cv2.ellipse(
        arr,
        (cx, int(height * 0.13)),
        (int(width * 0.085), int(height * 0.055)),
        0,
        180,
        360,
        (36, 31, 29),
        -1,
    )
    # Face (head height ~ 0.11*H, y ~ 0.12..0.23*H)
    cv2.ellipse(
        arr,
        (cx, int(height * 0.175)),
        (int(width * 0.078), int(height * 0.058)),
        0,
        0,
        360,
        (134, 118, 106),
        -1,
    )
    # Neck (y ~ 0.22..0.27*H)
    nw = int(width * 0.048)
    cv2.rectangle(arr, (cx - nw, int(height * 0.22)), (cx + nw, int(height * 0.28)), (136, 121, 108), -1)

    # Bare shirtless chest, ribs & belly down to y ~ 0.90*H (half-body webcam framing)
    torso_poly = np.array(
        [
            [cx - nw, int(height * 0.27)],
            [cx + nw, int(height * 0.27)],
            [int(width * 0.72), int(height * 0.31)],
            [int(width * 0.69), int(height * 0.62)],
            [int(width * 0.67), int(height * 0.90)],
            [int(width * 0.33), int(height * 0.90)],
            [int(width * 0.31), int(height * 0.62)],
            [int(width * 0.28), int(height * 0.31)],
        ],
        dtype=np.int32,
    )
    cv2.fillPoly(arr, [torso_poly], (140, 127, 113))

    # Bare left & right arms
    left_arm = np.array(
        [
            [int(width * 0.28), int(height * 0.31)],
            [int(width * 0.20), int(height * 0.34)],
            [int(width * 0.15), int(height * 0.76)],
            [int(width * 0.23), int(height * 0.76)],
            [int(width * 0.29), int(height * 0.46)],
        ],
        dtype=np.int32,
    )
    right_arm = np.array(
        [
            [int(width * 0.72), int(height * 0.31)],
            [int(width * 0.80), int(height * 0.34)],
            [int(width * 0.85), int(height * 0.76)],
            [int(width * 0.77), int(height * 0.76)],
            [int(width * 0.71), int(height * 0.46)],
        ],
        dtype=np.int32,
    )
    cv2.fillPoly(arr, [left_arm, right_arm], (136, 123, 109))
    # Dark waistband at very bottom
    cv2.rectangle(arr, (int(width * 0.32), int(height * 0.90)), (int(width * 0.68), height - 1), (42, 44, 50), -1)
    return arr


def _make_forensic_5d60_atr18_pred(width: int = 768, height: int = 1024) -> np.ndarray:
    """
    Exact ATR-18 semantic failure map observed in forensic audit #366 on `5d60e8f3`:
      - `class 11 (Face)` leaks continuously from head (`y=0.12*H`) across neck, chest, nipples,
        and bare belly down to `y=0.88*H` (~20% of entire frame!).
      - `class 4 (Upper-clothes)` is nearly empty (~1.0% stray fragment near lower waist).
      - `class 14/15 (Left/Right-arm)` cover isolated left & right arms.
    """
    pred = np.zeros((height, width), dtype=np.uint8)
    cx = width // 2

    # Hair (2)
    cv2.ellipse(
        pred,
        (cx, int(height * 0.125)),
        (int(width * 0.085), int(height * 0.048)),
        0,
        180,
        360,
        2,
        -1,
    )
    # True head Face (11)
    cv2.ellipse(
        pred,
        (cx, int(height * 0.175)),
        (int(width * 0.078), int(height * 0.056)),
        0,
        0,
        360,
        11,
        -1,
    )
    # Neck + catastrophic bare-chest & belly `Face (11)` leak down to y=0.88*H!
    nw = int(width * 0.048)
    cv2.rectangle(pred, (cx - nw, int(height * 0.21)), (cx + nw, int(height * 0.285)), 11, -1)
    leak_poly = np.array(
        [
            [cx - nw, int(height * 0.275)],
            [cx + nw, int(height * 0.275)],
            [int(width * 0.68), int(height * 0.315)],
            [int(width * 0.66), int(height * 0.88)],
            [int(width * 0.34), int(height * 0.88)],
            [int(width * 0.32), int(height * 0.315)],
        ],
        dtype=np.int32,
    )
    cv2.fillPoly(pred, [leak_poly], 11)

    # Tiny 1.04% class 4 fragment near bottom waist
    cv2.rectangle(
        pred,
        (int(width * 0.42), int(height * 0.85)),
        (int(width * 0.58), int(height * 0.89)),
        4,
        -1,
    )
    # Left-arm (14) & Right-arm (15)
    cv2.fillPoly(
        pred,
        [
            np.array(
                [
                    [int(width * 0.30), int(height * 0.305)],
                    [int(width * 0.21), int(height * 0.335)],
                    [int(width * 0.16), int(height * 0.76)],
                    [int(width * 0.23), int(height * 0.76)],
                    [int(width * 0.31), int(height * 0.45)],
                ],
                dtype=np.int32,
            )
        ],
        14,
    )
    cv2.fillPoly(
        pred,
        [
            np.array(
                [
                    [int(width * 0.70), int(height * 0.305)],
                    [int(width * 0.79), int(height * 0.335)],
                    [int(width * 0.84), int(height * 0.76)],
                    [int(width * 0.77), int(height * 0.76)],
                    [int(width * 0.69), int(height * 0.45)],
                ],
                dtype=np.int32,
            )
        ],
        15,
    )
    # Pants waistband at bottom (6)
    cv2.rectangle(pred, (int(width * 0.33), int(height * 0.89)), (int(width * 0.67), height - 1), 6, -1)
    return pred


def _write_synthetic_safetensors(
    path: Path,
    *,
    metadata: dict[str, str] | None,
    rank: int = 4,
) -> None:
    tensor_bytes = np.zeros((rank, 32), dtype=np.float16).tobytes()
    header: dict[str, object] = {
        "unet.down_blocks.0.attentions.0.lora_A.weight": {
            "dtype": "F16",
            "shape": [rank, 32],
            "data_offsets": [0, len(tensor_bytes)],
        }
    }
    if metadata is not None:
        header["__metadata__"] = metadata
    hdr_bytes = json.dumps(header).encode("utf-8")
    path.write_bytes(struct.pack("<Q", len(hdr_bytes)) + hdr_bytes + tensor_bytes)


class TestBareTorsoChinCutOuterwearAndLoraGuard:
    def test_parse_pose_landmarks_supports_nested_landmarks_camelcase_and_pixel_coords(self) -> None:
        w, h = 768, 1024
        camel_nested_payload = {
            "nose": {"x": 0.50, "y": 0.17, "visibility": 0.99},
            "mouthLeft": {"x": 0.47, "y": 0.20, "visibility": 0.98},
            "mouthRight": {"x": 0.53, "y": 0.20, "visibility": 0.98},
            "leftShoulder": {"x": 0.31, "y": 0.30, "visibility": 0.97},
            "rightShoulder": {"x": 0.69, "y": 0.30, "visibility": 0.97},
            "leftHip": {"x": 0.36, "y": 0.64, "visibility": 0.95},
            "rightHip": {"x": 0.64, "y": 0.64, "visibility": 0.95},
            "leftWrist": {"x": 0.48, "y": 0.42, "visibility": 0.93},
            "rightWrist": {"x": 0.79, "y": 0.68, "visibility": 0.91},
            "leftIndex": {"x": 0.50, "y": 0.39, "visibility": 0.92},
            "rightIndex": {"x": 0.80, "y": 0.71, "visibility": 0.90},
            "chinY": 0.228,
            "landmarks": [
                {"index": 7, "x": 0.43, "y": 0.17, "visibility": 0.94},   # left_ear
                {"index": 8, "x": 0.57, "y": 0.17, "visibility": 0.94},   # right_ear
                {"index": 13, "x": 210.0, "y": 460.0, "visibility": 0.96},  # pixel coords!
            ],
        }
        pts = OfflineAgnosticMaskGenerator._parse_pose_landmarks_px(camel_nested_payload, w, h)
        assert 0 in pts and abs(pts[0][0] - 0.50 * w) < 1.0
        assert 7 in pts and 8 in pts
        assert 9 in pts and 10 in pts  # mouthLeft / mouthRight
        assert 11 in pts and 12 in pts  # leftShoulder / rightShoulder
        assert 13 in pts and abs(pts[13][0] - 210.0) < 1.0 and abs(pts[13][1] - 460.0) < 1.0
        assert 15 in pts and 16 in pts  # leftWrist / rightWrist
        assert 19 in pts and 20 in pts  # leftIndex / rightIndex
        assert 23 in pts and 24 in pts  # leftHip / rightHip

    def test_shirtless_5d60_forensic_and_real_onnx_masks_full_chest_above_95_percent(self) -> None:
        w, h = 768, 1024
        rgb = _make_backlit_shirtless_portrait_rgb(width=w, height=h)
        forensic_pred = _make_forensic_5d60_atr18_pred(width=w, height=h)

        # Short-sleeve blouse garment reference (matches organza blouse short-sleeve silhouette)
        short_blouse = np.full((640, 480, 3), (255, 255, 255), dtype=np.uint8)
        short_blouse[90:245, 65:415] = (218, 188, 182)
        short_blouse[245:515, 145:335] = (218, 188, 182)

        camel_pose = {
            "nose": {"x": 0.50, "y": 0.175, "visibility": 0.99},
            "mouthLeft": {"x": 0.47, "y": 0.202, "visibility": 0.98},
            "mouthRight": {"x": 0.53, "y": 0.202, "visibility": 0.98},
            "leftShoulder": {"x": 0.30, "y": 0.305, "visibility": 0.97},
            "rightShoulder": {"x": 0.70, "y": 0.305, "visibility": 0.97},
            "leftElbow": {"x": 0.22, "y": 0.50, "visibility": 0.95},
            "rightElbow": {"x": 0.78, "y": 0.50, "visibility": 0.95},
            "leftWrist": {"x": 0.19, "y": 0.73, "visibility": 0.92},
            "rightWrist": {"x": 0.81, "y": 0.73, "visibility": 0.92},
            "leftHip": {"x": 0.35, "y": 0.86, "visibility": 0.90},
            "rightHip": {"x": 0.65, "y": 0.86, "visibility": 0.90},
            "chinY": 0.229,
        }

        collarbone_y = int(h * 0.295)  # ~302px on 768x1024

        for mode_name, lms in (("pose_none", None), ("pose_camelcase", camel_pose)):
            gen = OfflineAgnosticMaskGenerator(segformer_onnx_path=None, dilation_px=16)
            gen._run_segformer_onnx = (  # type: ignore[method-assign]
                lambda _rgb, ct, *, sleeve_style="long_sleeve", pose_landmarks=None, dilation_px=None: (
                    gen._build_segformer_masks_from_pred(
                        forensic_pred,
                        18,
                        ct,
                        sleeve_style=sleeve_style,
                        pose_landmarks=pose_landmarks,
                        dilation_px=dilation_px,
                        rgb=_rgb,
                    )
                )
            )
            res = gen.generate(
                rgb,
                cloth_type="upper",
                garment_image=short_blouse,
                pose_landmarks=lms,
            )
            assert res.backend == "segformer_onnx"
            assert res.pose_too_close is False, f"{mode_name}: false close-up triggered on bare torso!"

            # 1) Center chest y=300..650, x=270..498 MUST have >= 95% binary & soft mask coverage!
            chest_bin_cov = float(np.mean(res.binary_mask[300:650, 270:498] > 0))
            chest_soft_cov = float(np.mean(res.soft_mask[300:650, 270:498] >= 0.90))
            assert chest_bin_cov >= 0.95, f"{mode_name}: chest binary cov={chest_bin_cov:.4f} < 0.95"
            assert chest_soft_cov >= 0.95, f"{mode_name}: chest soft cov={chest_soft_cov:.4f} < 0.95"

            # 2) Head protection in central column band MUST stop strictly above collarbones!
            head_center_ys = np.where(res.face_protect_mask[:500, 280:488] > 0)[0]
            assert len(head_center_ys) > 0
            assert int(head_center_ys.max()) < collarbone_y, (
                f"{mode_name}: head_protect leaked to y={int(head_center_ys.max())} >= collarbone {collarbone_y}"
            )

            # 3) Seamless shoulder-to-bicep bridge (no detached arm bands!)
            left_armpit_cov = float(np.mean(res.binary_mask[330:430, 215:285] > 0))
            right_armpit_cov = float(np.mean(res.binary_mask[330:430, 483:553] > 0))
            assert left_armpit_cov >= 0.95, f"{mode_name}: left armpit gap ({left_armpit_cov:.3f})"
            assert right_armpit_cov >= 0.95, f"{mode_name}: right armpit gap ({right_armpit_cov:.3f})"

        # Also run real ONNX inference if local SegFormer weights are installed on D: drive
        real_gen = OfflineAgnosticMaskGenerator(
            segformer_onnx_path=DEFAULT_LOCAL_VTON_SEGFORMER_ONNX,
            dilation_px=16,
        )
        if real_gen.segformer_onnx_ready:
            target_img: Image.Image | np.ndarray = (
                Image.open(REAL_5D60_PATH).convert("RGB") if REAL_5D60_PATH.is_file() else rgb
            )
            for lms in (None, camel_pose):
                real_res = real_gen.generate(
                    target_img,
                    cloth_type="upper",
                    garment_image=short_blouse,
                    pose_landmarks=lms,
                )
                rh, rw = real_res.binary_mask.shape
                cy0, cy1 = int(rh * (300.0 / 1024.0)), int(rh * (650.0 / 1024.0))
                cx0, cx1 = int(rw * 0.36), int(rw * 0.64)
                assert float(np.mean(real_res.binary_mask[cy0:cy1, cx0:cx1] > 0)) >= 0.95
                assert float(np.mean(real_res.soft_mask[cy0:cy1, cx0:cx1] >= 0.90)) >= 0.95
            real_gen.unload()

    def test_outerwear_multilayer_preserves_feathered_inner_top_v_strip_vs_solo_full_mask(self) -> None:
        h, w = 768, 576
        rgb = np.full((h, w, 3), (240, 238, 234), dtype=np.uint8)
        gen = OfflineAgnosticMaskGenerator(segformer_onnx_path=None, dilation_px=14)

        # Clothed Step 1 user wearing an inner knit top (`base_cloth_mask` ~ 16% > 6%)
        clothed_pred = np.zeros((h, w), dtype=np.uint8)
        clothed_pred[45:105, 240:336] = 2     # Hair
        clothed_pred[95:175, 248:328] = 11    # Face
        clothed_pred[200:500, 175:401] = 4    # Inner top (> 6% of frame)
        clothed_pred[500:745, 195:381] = 6    # Trousers
        clothed_pred[220:540, 115:170] = 14   # Left arm
        clothed_pred[220:540, 406:461] = 15   # Right arm

        gen._run_segformer_onnx = (  # type: ignore[method-assign]
            lambda _rgb, ct, *, sleeve_style="long_sleeve", pose_landmarks=None, dilation_px=None: (
                gen._build_segformer_masks_from_pred(
                    clothed_pred,
                    18,
                    ct,
                    sleeve_style=sleeve_style,
                    pose_landmarks=pose_landmarks,
                    dilation_px=dilation_px,
                    rgb=_rgb,
                )
            )
        )

        # 1) Multi-layer Step 2 outerwear (`preserve_inner_top=True`): preserves center V-lapel strip
        layered = gen.generate(rgb, category="outerwear", preserve_inner_top=True)
        assert layered.cloth_type == "outerwear"
        # Center sternum strip (x=278..298, y=240..360) is preserved (0 in binary & 0.0 in soft core)
        assert float(np.mean(layered.binary_mask[240:360, 280:296] == 0)) >= 0.95
        assert float(layered.soft_mask[255:340, 285:291].max()) == 0.0
        # Feathered lapel transition exists between preserved center and masked jacket front
        lapel_transition = layered.soft_mask[250:350, 245:331]
        assert np.any((lapel_transition > 0.05) & (lapel_transition < 0.95))
        # Outer shoulders, side torso & sleeves remain fully masked!
        assert float(np.mean(layered.binary_mask[240:440, 185:225] > 0)) >= 0.95
        assert float(np.mean(layered.binary_mask[240:440, 351:391] > 0)) >= 0.95
        assert float(np.mean(layered.binary_mask[260:440, 125:160] > 0)) >= 0.95

        # 2) Solo outerwear (`preserve_inner_top=False`): masks 100% of center chest + sleeves
        solo = gen.generate(rgb, category="outerwear", preserve_inner_top=False)
        assert float(np.mean(solo.binary_mask[240:360, 270:306] > 0)) == 1.0

        # 3) Outerwear on bare torso EVEN with `preserve_inner_top=True`: masks full chest (never exposes bare chest!)
        bare_pred = _make_forensic_5d60_atr18_pred(width=w, height=h)
        gen._run_segformer_onnx = (  # type: ignore[method-assign]
            lambda _rgb, ct, *, sleeve_style="long_sleeve", pose_landmarks=None, dilation_px=None: (
                gen._build_segformer_masks_from_pred(
                    bare_pred,
                    18,
                    ct,
                    sleeve_style=sleeve_style,
                    pose_landmarks=pose_landmarks,
                    dilation_px=dilation_px,
                    rgb=_rgb,
                )
            )
        )
        bare_outer = gen.generate(rgb, category="outerwear", preserve_inner_top=True)
        assert float(np.mean(bare_outer.binary_mask[260:520, 240:336] > 0)) >= 0.95

    def test_foreground_hand_guard_protects_chest_hand_without_affecting_side_arms(self) -> None:
        h, w = 768, 576
        rgb = np.full((h, w, 3), (240, 238, 234), dtype=np.uint8)
        gen = OfflineAgnosticMaskGenerator(segformer_onnx_path=None, dilation_px=12)

        clothed_pred = np.zeros((h, w), dtype=np.uint8)
        clothed_pred[45:105, 240:336] = 2
        clothed_pred[95:175, 248:328] = 11
        clothed_pred[205:500, 175:401] = 4
        clothed_pred[500:745, 195:381] = 6

        gen._run_segformer_onnx = (  # type: ignore[method-assign]
            lambda _rgb, ct, *, sleeve_style="long_sleeve", pose_landmarks=None, dilation_px=None: (
                gen._build_segformer_masks_from_pred(
                    clothed_pred,
                    18,
                    ct,
                    sleeve_style=sleeve_style,
                    pose_landmarks=pose_landmarks,
                    dilation_px=dilation_px,
                    rgb=_rgb,
                )
            )
        )

        # Case A: Hand holding phone in front of chest (strictly inside chest polygon)
        chest_hand_lms = {
            "leftShoulder": {"x": 0.31, "y": 0.28, "visibility": 0.98},
            "rightShoulder": {"x": 0.69, "y": 0.28, "visibility": 0.98},
            "leftElbow": {"x": 0.33, "y": 0.48, "visibility": 0.95},
            "leftWrist": {"x": 0.48, "y": 0.42, "visibility": 0.96},
            "leftIndex": {"x": 0.51, "y": 0.38, "visibility": 0.94},
            "leftThumb": {"x": 0.46, "y": 0.39, "visibility": 0.93},
            "leftHip": {"x": 0.36, "y": 0.65, "visibility": 0.95},
            "rightHip": {"x": 0.64, "y": 0.65, "visibility": 0.95},
        }
        res_chest_hand = gen.generate(rgb, cloth_type="upper", pose_landmarks=chest_hand_lms)
        px_palm = int(round(0.49 * w))
        py_palm = int(round(0.40 * h))
        assert res_chest_hand.binary_mask[py_palm, px_palm] == 0
        assert res_chest_hand.soft_mask[py_palm, px_palm] == 0.0
        # Surrounding chest away from the hand remains masked
        assert res_chest_hand.binary_mask[int(0.36 * h), int(0.62 * w)] == 255

        # Case B: Arms hanging naturally by sides -> ZERO chest hole!
        hanging_lms = {
            "leftShoulder": {"x": 0.31, "y": 0.28, "visibility": 0.98},
            "rightShoulder": {"x": 0.69, "y": 0.28, "visibility": 0.98},
            "leftWrist": {"x": 0.22, "y": 0.66, "visibility": 0.96},
            "rightWrist": {"x": 0.78, "y": 0.66, "visibility": 0.96},
            "leftHip": {"x": 0.36, "y": 0.65, "visibility": 0.95},
            "rightHip": {"x": 0.64, "y": 0.65, "visibility": 0.95},
        }
        res_hanging = gen.generate(rgb, cloth_type="upper", pose_landmarks=hanging_lms)
        assert float(np.mean(res_hanging.binary_mask[230:470, 200:376] > 0)) == 1.0

    def test_idle_unload_300s_default_and_safetensors_low_rank_lora_scale_cap(
        self,
        tmp_path: Path,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        default_cfg = WorkerSettings(_env_file=None)
        assert default_cfg.local_vton_idle_unload_seconds == 300
        assert default_cfg.local_vton_enable_lora is False
        assert default_cfg.local_vton_lora_scale == pytest.approx(0.50)
        assert default_cfg.local_vton_lora_max_effective_multiplier == pytest.approx(1.0)

        # 1) Smoke r=4 safetensors checkpoint -> auto-capped <= 0.20 (backward-compatible 2-arg call)
        r4_file = tmp_path / "smoke_r4.safetensors"
        _write_synthetic_safetensors(
            r4_file,
            metadata={"preset": "local-4gb", "step": "120", "resolution": "384x512", "lora_rank": "4"},
            rank=4,
        )
        eff_r4, rank_r4, meta_r4 = resolve_effective_lora_scale(r4_file, 0.85)
        assert rank_r4 == 4
        assert meta_r4["resolution"] == "384x512"
        assert eff_r4 == LOW_RANK_SMOKE_LORA_SCALE_CAP == 0.20

        # 2) Production r=16, alpha=32 (peft_scaling=2.0) -> max_effective_multiplier=1.0 caps eff_scale <= 0.50
        #    (prevents 0.85 * 2.0 = 1.70x blowup!)
        r16_alpha32 = tmp_path / "prod_r16_a32.safetensors"
        _write_synthetic_safetensors(
            r16_alpha32,
            metadata={"lora_rank": "16", "lora_alpha": "32", "resolution": "512x680"},
            rank=16,
        )
        eff_r16_a32, rank_r16_a32, meta_r16_a32 = resolve_effective_lora_scale(r16_alpha32, 0.85)
        assert rank_r16_a32 == 16
        assert eff_r16_a32 == pytest.approx(0.50)
        assert eff_r16_a32 * float(meta_r16_a32["peft_scaling"]) <= 1.0 + 1e-6

        # Custom max_effective_multiplier=0.80 caps alpha=32, r=16 to 0.40
        eff_r16_custom, _, _ = resolve_effective_lora_scale(
            r16_alpha32,
            0.85,
            max_effective_multiplier=0.80,
        )
        assert eff_r16_custom == pytest.approx(0.40)

        # 2b) Nested lora_adapter_metadata["unet.lora_alpha"]=32, "unet.r"=16 (even without top-level lora_alpha)
        r16_adapter_meta = tmp_path / "adapter_meta_r16_a32.safetensors"
        _write_synthetic_safetensors(
            r16_adapter_meta,
            metadata={
                "lora_adapter_metadata": json.dumps({"unet.lora_alpha": 32, "unet.r": 16}),
            },
            rank=16,
        )
        eff_adapter, rank_adapter, meta_adapter = resolve_effective_lora_scale(r16_adapter_meta, 0.85)
        assert rank_adapter == 16
        assert meta_adapter["lora_alpha"] == "32"
        assert float(meta_adapter["peft_scaling"]) == pytest.approx(2.0)
        assert eff_adapter == pytest.approx(0.50)

        # 2c) Production r=16 with alpha=16 (or omitted alpha -> fallback peft_scaling=1.0) preserves 0.85 <= 1.0
        r16_alpha16 = tmp_path / "prod_r16_a16.safetensors"
        _write_synthetic_safetensors(
            r16_alpha16,
            metadata={"lora_rank": "16", "resolution": "576x768"},
            rank=16,
        )
        eff_r16_a16, rank_r16_a16, meta_r16_a16 = resolve_effective_lora_scale(r16_alpha16, 0.85)
        assert rank_r16_a16 == 16
        assert float(meta_r16_a16["peft_scaling"]) == pytest.approx(1.0)
        assert eff_r16_a16 == pytest.approx(0.85)

        # 3) Garment-Loss-Starvation Guard: mask_weighted_loss=true AND garment_loss_weight=0.05 (< 0.25)
        #    caps effective multiplier <= 0.60 -> eff_scale <= 0.30 for alpha=32, r=16 (peft_scaling=2.0)!
        starved_v2 = tmp_path / "starved_v2_r16_a32.safetensors"
        _write_synthetic_safetensors(
            starved_v2,
            metadata={
                "lora_rank": "16",
                "lora_alpha": "32",
                "lora_adapter_metadata": json.dumps({"unet.lora_alpha": 32, "unet.r": 16}),
                "mask_weighted_loss": "true",
                "garment_loss_weight": "0.05",
                "resolution": "576x768",
            },
            rank=16,
        )
        with caplog.at_level(logging.WARNING, logger="atelier.ai_tryon_worker.catvton_engine"):
            eff_starved, rank_starved, _ = resolve_effective_lora_scale(starved_v2, 0.85)
        assert rank_starved == 16
        assert eff_starved == pytest.approx(GARMENT_STARVED_LORA_MAX_EFFECTIVE_MULTIPLIER / 2.0)
        assert eff_starved <= 0.30 + 1e-9
        assert any("Garment-Loss-Starvation Guard" in rec.message for rec in caplog.records)

        # Starvation guard with peft_scaling=1.0 caps eff_scale <= 0.60
        starved_unit = tmp_path / "starved_unit_r16_a16.safetensors"
        _write_synthetic_safetensors(
            starved_unit,
            metadata={
                "lora_rank": "16",
                "lora_alpha": "16",
                "mask_weighted_loss": "true",
                "garment_loss_weight": "0.10",
            },
            rank=16,
        )
        eff_starved_unit, _, _ = resolve_effective_lora_scale(starved_unit, 0.85)
        assert eff_starved_unit == pytest.approx(0.60)

        # Healthy mask-weighted checkpoint (garment_loss_weight=0.50 >= 0.25) is NOT starvation-capped
        healthy_mw = tmp_path / "healthy_mw_r16_a32.safetensors"
        _write_synthetic_safetensors(
            healthy_mw,
            metadata={
                "lora_rank": "16",
                "lora_alpha": "32",
                "mask_weighted_loss": "true",
                "garment_loss_weight": "0.50",
            },
            rank=16,
        )
        eff_healthy, _, _ = resolve_effective_lora_scale(healthy_mw, 0.85)
        assert eff_healthy == pytest.approx(0.50)

        # 4) Header without `__metadata__` still infers rank=4 from lora_A tensor shape!
        no_meta_r4 = tmp_path / "shape_only_r4.safetensors"
        _write_synthetic_safetensors(no_meta_r4, metadata=None, rank=4)
        eff_shape, rank_shape, _ = resolve_effective_lora_scale(no_meta_r4, 0.85)
        assert rank_shape == 4
        assert eff_shape == 0.20

        # 5) Verify real on-disk LoRA if installed
        if DEFAULT_LOCAL_VTON_LORA_PATH.is_file():
            disk_rank, disk_meta = inspect_safetensors_lora_header(DEFAULT_LOCAL_VTON_LORA_PATH)
            disk_scale, _, _ = resolve_effective_lora_scale(DEFAULT_LOCAL_VTON_LORA_PATH, 0.85)
            disk_peft = float(disk_meta.get("peft_scaling", "1.0"))
            assert disk_scale * disk_peft <= 1.0 + 1e-6
            if disk_rank is not None and disk_rank <= 4:
                assert disk_scale <= 0.20

    def test_lora_enable_flag_skips_lora_and_health_reports_lora_modes(
        self,
        tmp_path: Path,
        caplog: pytest.LogCaptureFixture,
    ) -> None:
        models_dir = tmp_path / "ai-models"
        sd15 = models_dir / "sd15-inpainting"
        (sd15 / "unet").mkdir(parents=True, exist_ok=True)
        (sd15 / "vae").mkdir(parents=True, exist_ok=True)
        (sd15 / "model_index.json").write_text("{}", encoding="utf-8")
        cat_dir = models_dir / "catvton-attn"
        cat_dir.mkdir(parents=True, exist_ok=True)
        (cat_dir / "attention.bin").write_bytes(b"placeholder")
        tmp_dir = tmp_path / "tmp"
        tmp_dir.mkdir(parents=True, exist_ok=True)

        lora_file = models_dir / "tryvibe-vton-lora" / "tryvibe_catvton_lora.safetensors"
        lora_file.parent.mkdir(parents=True, exist_ok=True)
        _write_synthetic_safetensors(
            lora_file,
            metadata={
                "lora_rank": "16",
                "lora_alpha": "32",
                "lora_adapter_metadata": json.dumps({"unet.lora_alpha": 32, "unet.r": 16}),
            },
            rank=16,
        )

        def _make_fake_pipe() -> tuple[SimpleNamespace, MagicMock, MagicMock]:
            load_lora_mock = MagicMock()
            fuse_lora_mock = MagicMock()
            pipe = SimpleNamespace(
                scheduler=SimpleNamespace(config={}),
                unet=SimpleNamespace(
                    named_modules=lambda: [],
                    load_state_dict=lambda *_a, **_kw: None,
                    to=lambda *_a, **_kw: None,
                ),
                vae=SimpleNamespace(
                    to=lambda *_a, **_kw: None,
                    enable_slicing=lambda: None,
                    enable_tiling=lambda: None,
                ),
                text_encoder=None,
                enable_attention_slicing=lambda *_a: None,
                enable_vae_slicing=lambda: None,
                enable_vae_tiling=lambda: None,
                load_lora_weights=load_lora_mock,
                fuse_lora=fuse_lora_mock,
            )
            return pipe, load_lora_mock, fuse_lora_mock

        ready_snap = WorkerReadinessSnapshot(
            ok=True,
            mode="SELF_HOSTED_OFFLINE",
            gpu_name="NVIDIA GeForce RTX 3050 Ti Laptop GPU",
            vram_total_mb=4096,
            vram_free_mb=3500,
            cuda_available=True,
            weights_ready=True,
            pipeline_loaded=False,
            lora_loaded=False,
            segformer_onnx_ready=False,
            infer_resolution="512x680 -> 768x1024",
            idle_unload_seconds=300,
        )

        # 1) LOCAL_VTON_ENABLE_LORA=false (default): skips LoRA even if .safetensors exists on disk
        cfg_disabled = WorkerSettings(
            _env_file=None,
            local_vton_models_dir=str(models_dir),
            local_vton_lora_path=str(lora_file),
            local_vton_tmp_dir=str(tmp_dir),
            local_vton_enable_lora=False,
            local_vton_lora_scale=0.50,
            local_vton_prewarm_on_startup=False,
        )
        eng_disabled = CatVtonLocal4GbEngine(settings=cfg_disabled)
        app_disabled = create_worker_app(settings=cfg_disabled, engine=eng_disabled)
        with TestClient(app_disabled) as client:
            h_disabled = client.get("/health").json()
        assert h_disabled["loraEnabled"] is False
        assert h_disabled["loraMode"] == "disabled_base_catvton"
        assert h_disabled["loraLoaded"] is False

        pipe_dis, load_dis, fuse_dis = _make_fake_pipe()
        caplog.clear()
        with (
            caplog.at_level(logging.INFO, logger="atelier.ai_tryon_worker.catvton_engine"),
            patch.object(eng_disabled, "inspect_readiness", return_value=ready_snap),
            patch("diffusers.StableDiffusionInpaintPipeline.from_pretrained", return_value=pipe_dis),
            patch("diffusers.DPMSolverMultistepScheduler.from_config", return_value=SimpleNamespace(config={})),
            patch("torch.load", return_value={}),
        ):
            eng_disabled._ensure_pipeline_loaded()

        load_dis.assert_not_called()
        fuse_dis.assert_not_called()
        assert eng_disabled.lora_loaded is False
        assert any(
            "LOCAL_VTON_ENABLE_LORA=false -> running pure official Base CatVTON (zhengchong/CatVTON)."
            in rec.message
            for rec in caplog.records
        )

        # 2) LOCAL_VTON_ENABLE_LORA=true + file exists: configured_pending_load -> active_fused with capped 0.50 scale
        cfg_enabled = WorkerSettings(
            _env_file=None,
            local_vton_models_dir=str(models_dir),
            local_vton_lora_path=str(lora_file),
            local_vton_tmp_dir=str(tmp_dir),
            local_vton_enable_lora=True,
            local_vton_lora_scale=0.85,
            local_vton_lora_max_effective_multiplier=1.0,
            local_vton_prewarm_on_startup=False,
        )
        eng_enabled = CatVtonLocal4GbEngine(settings=cfg_enabled)
        snap_before = eng_enabled.inspect_readiness().to_health_dict()
        assert snap_before["loraEnabled"] is True
        assert snap_before["loraMode"] == "configured_pending_load"
        assert snap_before["loraLoaded"] is False

        pipe_en, load_en, fuse_en = _make_fake_pipe()
        with (
            patch.object(eng_enabled, "inspect_readiness", return_value=ready_snap),
            patch("diffusers.StableDiffusionInpaintPipeline.from_pretrained", return_value=pipe_en),
            patch("diffusers.DPMSolverMultistepScheduler.from_config", return_value=SimpleNamespace(config={})),
            patch("torch.load", return_value={}),
        ):
            eng_enabled._ensure_pipeline_loaded()

        load_en.assert_called_once_with(
            str(lora_file.parent),
            weight_name=lora_file.name,
            local_files_only=True,
        )
        fuse_en.assert_called_once()
        assert fuse_en.call_args.kwargs["lora_scale"] == pytest.approx(0.50)
        assert eng_enabled.lora_loaded is True

        snap_after = eng_enabled.inspect_readiness().to_health_dict()
        assert snap_after["loraEnabled"] is True
        assert snap_after["loraMode"] == "active_fused"
        assert snap_after["loraLoaded"] is True

        # 3) LOCAL_VTON_ENABLE_LORA=true + lora_scale=0.0 -> skips LoRA cleanly
        cfg_zero = WorkerSettings(
            _env_file=None,
            local_vton_models_dir=str(models_dir),
            local_vton_lora_path=str(lora_file),
            local_vton_tmp_dir=str(tmp_dir),
            local_vton_enable_lora=True,
            local_vton_lora_scale=0.0,
            local_vton_prewarm_on_startup=False,
        )
        eng_zero = CatVtonLocal4GbEngine(settings=cfg_zero)
        assert eng_zero.inspect_readiness().to_health_dict()["loraMode"] == "disabled_base_catvton"
        pipe_z, load_z, fuse_z = _make_fake_pipe()
        with (
            patch.object(eng_zero, "inspect_readiness", return_value=ready_snap),
            patch("diffusers.StableDiffusionInpaintPipeline.from_pretrained", return_value=pipe_z),
            patch("diffusers.DPMSolverMultistepScheduler.from_config", return_value=SimpleNamespace(config={})),
            patch("torch.load", return_value={}),
        ):
            eng_zero._ensure_pipeline_loaded()
        load_z.assert_not_called()
        fuse_z.assert_not_called()
        assert eng_zero.lora_loaded is False

        # 4) LOCAL_VTON_ENABLE_LORA=true + missing LoRA file -> not_found_base_catvton
        missing_lora = models_dir / "tryvibe-vton-lora" / "does_not_exist.safetensors"
        cfg_missing = WorkerSettings(
            _env_file=None,
            local_vton_models_dir=str(models_dir),
            local_vton_lora_path=str(missing_lora),
            local_vton_tmp_dir=str(tmp_dir),
            local_vton_enable_lora=True,
            local_vton_lora_scale=0.50,
            local_vton_prewarm_on_startup=False,
        )
        eng_missing = CatVtonLocal4GbEngine(settings=cfg_missing)
        snap_missing = eng_missing.inspect_readiness().to_health_dict()
        assert snap_missing["loraEnabled"] is True
        assert snap_missing["loraMode"] == "not_found_base_catvton"
        assert snap_missing["loraLoaded"] is False
