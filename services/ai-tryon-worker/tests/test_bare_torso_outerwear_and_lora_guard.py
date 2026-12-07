from __future__ import annotations

import json
import struct
import sys
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

WORKER_ROOT = Path(__file__).resolve().parents[1]
if str(WORKER_ROOT) not in sys.path:
    sys.path.insert(0, str(WORKER_ROOT))

from app.catvton_engine import (
    LOW_RANK_SMOKE_LORA_SCALE_CAP,
    inspect_safetensors_lora_header,
    resolve_effective_lora_scale,
)
from app.config import (
    DEFAULT_LOCAL_VTON_LORA_PATH,
    DEFAULT_LOCAL_VTON_SEGFORMER_ONNX,
    WorkerSettings,
)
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
    ) -> None:
        default_cfg = WorkerSettings(_env_file=None)
        assert default_cfg.local_vton_idle_unload_seconds == 300

        # 1) Smoke r=4 safetensors checkpoint -> auto-capped <= 0.20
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

        # 2) Production r=16 safetensors checkpoint -> preserves configured 0.85 scale
        r16_file = tmp_path / "prod_r16.safetensors"
        _write_synthetic_safetensors(
            r16_file,
            metadata={"lora_rank": "16", "lora_alpha": "32", "resolution": "512x680"},
            rank=16,
        )
        eff_r16, rank_r16, _ = resolve_effective_lora_scale(r16_file, 0.85)
        assert rank_r16 == 16
        assert eff_r16 == 0.85

        # 3) Header without `__metadata__` still infers rank=4 from lora_A tensor shape!
        no_meta_r4 = tmp_path / "shape_only_r4.safetensors"
        _write_synthetic_safetensors(no_meta_r4, metadata=None, rank=4)
        eff_shape, rank_shape, _ = resolve_effective_lora_scale(no_meta_r4, 0.85)
        assert rank_shape == 4
        assert eff_shape == 0.20

        # 4) Verify real on-disk LoRA if installed
        if DEFAULT_LOCAL_VTON_LORA_PATH.is_file():
            disk_rank, _ = inspect_safetensors_lora_header(DEFAULT_LOCAL_VTON_LORA_PATH)
            disk_scale, _, _ = resolve_effective_lora_scale(DEFAULT_LOCAL_VTON_LORA_PATH, 0.85)
            if disk_rank is not None and disk_rank <= 4:
                assert disk_scale <= 0.20
