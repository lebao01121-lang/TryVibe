from __future__ import annotations

import io
from unittest.mock import AsyncMock, MagicMock, patch

import cv2
import numpy as np
import pytest
from PIL import Image

from app.api.tryon_v1 import TryOnPoseLandmarksModel
from app.preprocessing.normalizer import enhance_webcam_portrait_adaptive
from app.providers import photometric_inpaint_provider as pip_mod
from app.providers.base import TryOnGenerationRequest
from app.providers.local_gpu_provider import LocalGpuVtonProvider
from tests.conftest import (
    make_image_bytes,
    make_synthetic_garment_rgba_bytes,
    make_synthetic_portrait_bytes,
)


def _make_sky_blue_blouse_rgba_bytes() -> bytes:
    arr = np.zeros((512, 384, 4), dtype=np.uint8)
    # Sky-blue satin/organza blouse with crisp bright specular bow highlights
    arr[90:430, 80:304, :3] = (145, 188, 226)
    arr[90:430, 80:304, 3] = 255
    arr[110:175, 155:229, :3] = (232, 244, 252)  # Sheer bow highlight
    buf = io.BytesIO()
    Image.fromarray(arr, mode="RGBA").save(buf, format="PNG")
    return buf.getvalue()


def _make_5d60_style_backlit_webcam_rgb(width: int = 384, height: int = 512) -> Image.Image:
    """
    Simulate forensic `5d60e8f3` backlit webcam frame:
      - Blown-out bright background wall (`luma ~ 228 > 205`)
      - Darker hazy backlit center person (`fg_mean ~ 122`, lifted shadows `fg_p5 ~ 95`, low `fg_std ~ 16`)
      - Note: bimodal wall-vs-person split yields global `std >= 52`, which previously bypassed recovery!
    """
    arr = np.full((height, width, 3), (229, 228, 225), dtype=np.uint8)
    cx = width // 2
    # Hazy backlit head & shirtless torso (veiled shadow floor ~ 92..142)
    cv2.ellipse(arr, (cx, int(height * 0.19)), (34, 42), 0, 0, 360, (116, 106, 98), -1)
    cv2.ellipse(arr, (cx, int(height * 0.13)), (36, 22), 0, 180, 360, (86, 82, 80), -1)
    torso = np.array(
        [
            [cx - 20, int(height * 0.26)],
            [cx + 20, int(height * 0.26)],
            [int(width * 0.76), int(height * 0.33)],
            [int(width * 0.72), int(height * 0.92)],
            [int(width * 0.28), int(height * 0.92)],
            [int(width * 0.24), int(height * 0.33)],
        ],
        dtype=np.int32,
    )
    cv2.fillPoly(arr, [torso], (136, 124, 112))
    # Subtle rib/chest shadow detail veiled by haze
    cv2.rectangle(arr, (cx - 42, int(height * 0.42)), (cx + 42, int(height * 0.68)), (118, 108, 98), -1)
    return Image.fromarray(arr, mode="RGB")


class TestDelicateGarmentRecolorSkipAndOuterwearForwarding:
    @pytest.mark.parametrize(
        "garment_label",
        [
            "Áo Kiểu Lụa Organza Phối Nơ",
            "Áo Sơ Mi Voan Mỏng",
            "Đầm Dự Tiệc Ren Hoa",
            "Ivory Sheer Lace Chiffon Blouse",
            "Áo Mesh Phối Nơ Cổ",
            "Chân Váy Họa Tiết Kẻ Plaid",
            "Floral Striped Organza Top",
            "Áo Khoác Blazer Tweed",
        ],
    )
    def test_skips_variant_recoloring_for_sheer_delicate_and_patterned_keywords(
        self,
        garment_label: str,
    ) -> None:
        pip_mod._GARMENT_PREP_CACHE.clear()
        src_bytes = _make_sky_blue_blouse_rgba_bytes()
        # Dusty rose-putty target `#DFC5BE` would shift blue -> orange-pink if not skipped!
        with patch.object(pip_mod, "_get_rembg_general_session", return_value=None):
            out_png, _ = pip_mod.composite_garment_studio_white(
                src_bytes,
                cloth_type="upper",
                color_hex="#DFC5BE",
                output_format="PNG",
                garment_name=garment_label,
            )

        rgb = np.asarray(Image.open(io.BytesIO(out_png)).convert("RGB"), dtype=np.uint8)
        non_white = np.any(rgb < 250, axis=2)
        mean_rgb = rgb[non_white].mean(axis=0)
        # Authentic sky-blue (B > R + 40) MUST be preserved!
        assert mean_rgb[2] > mean_rgb[0] + 40.0, (
            f"Delicate garment '{garment_label}' was erroneously recolored to {mean_rgb}!"
        )

    def test_solid_garments_including_trench_and_khoac_still_recolor_normally(self) -> None:
        pip_mod._GARMENT_PREP_CACHE.clear()
        src_bytes = _make_sky_blue_blouse_rgba_bytes()
        # Ensure 'ren' does NOT false-match 'trench' and 'hoa' does NOT false-match 'khoác'!
        for solid_name in ("Áo Khoác Classic Trench Coat", "Áo Len Cổ Lọ Cashmere"):
            assert (
                pip_mod._should_skip_variant_recoloring(
                    garment_name=solid_name,
                    garment_prompt="classic trench coat",
                )
                is False
            )
        with patch.object(pip_mod, "_get_rembg_general_session", return_value=None):
            out_png, _ = pip_mod.composite_garment_studio_white(
                src_bytes,
                cloth_type="outerwear",
                color_hex="#DFC5BE",
                output_format="PNG",
                garment_name="Áo Khoác Classic Trench Coat",
            )
        rgb = np.asarray(Image.open(io.BytesIO(out_png)).convert("RGB"), dtype=np.uint8)
        non_white = np.any(rgb < 250, axis=2)
        mean_rgb = rgb[non_white].mean(axis=0)
        # Recolored toward warm dusty rose `#DFC5BE` (R > B)
        assert mean_rgb[0] > mean_rgb[2] + 8.0

    async def test_local_gpu_provider_preserves_outerwear_category_and_step2_inner_top_flag(self) -> None:
        person_b = make_synthetic_portrait_bytes()
        garment_b = make_synthetic_garment_rgba_bytes()
        webp_out = make_image_bytes(width=768, height=1024, fmt="WEBP")

        provider = LocalGpuVtonProvider(
            endpoint_url="http://127.0.0.1:4019",
            worker_secret="tryvibe-local-vton-secret-dev",
        )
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

        # Step 2 multi-garment outerwear -> cloth_type=="outerwear" AND preserve_inner_top==True
        req_step2 = TryOnGenerationRequest(
            person_bytes=person_b,
            garment_bytes=garment_b,
            cloth_type="outerwear",
            garment_name="Áo Khoác Blazer Tweed",
            step_order=2,
            total_steps=2,
        )
        with patch("app.providers.local_gpu_provider.httpx.AsyncClient", return_value=mock_cm):
            await provider.synthesize(req_step2)

        sent_step2 = mock_client.post.call_args.kwargs["json"]
        assert sent_step2["cloth_type"] == "outerwear"
        assert sent_step2["category"] == "outerwear"
        assert sent_step2["preserve_inner_top"] is True

        # Step 1 solo closed outerwear -> cloth_type=="outerwear", preserve_inner_top omitted/False
        req_solo = TryOnGenerationRequest(
            person_bytes=person_b,
            garment_bytes=garment_b,
            cloth_type="outerwear",
            garment_name="Áo Khoác Blazer Cashmere",
            step_order=1,
            total_steps=1,
        )
        with patch("app.providers.local_gpu_provider.httpx.AsyncClient", return_value=mock_cm):
            await provider.synthesize(req_solo)

        sent_solo = mock_client.post.call_args.kwargs["json"]
        assert sent_solo["cloth_type"] == "outerwear"
        assert not sent_solo.get("preserve_inner_top", False)

    def test_pose_landmarks_model_preserves_mouth_fingers_ears_and_nested_landmarks(self) -> None:
        model = TryOnPoseLandmarksModel.model_validate(
            {
                "nose": {"x": 0.50, "y": 0.16, "visibility": 0.99},
                "mouthLeft": {"x": 0.47, "y": 0.19, "visibility": 0.98},
                "mouthRight": {"x": 0.53, "y": 0.19, "visibility": 0.98},
                "leftShoulder": {"x": 0.32, "y": 0.28, "visibility": 0.97},
                "rightShoulder": {"x": 0.68, "y": 0.28, "visibility": 0.97},
                "leftWrist": {"x": 0.48, "y": 0.41, "visibility": 0.95},
                "leftIndex": {"x": 0.50, "y": 0.38, "visibility": 0.93},
                "chinY": 0.225,
                "landmarks": [{"index": 0, "x": 0.50, "y": 0.16, "visibility": 0.99}],
            }
        )
        dumped = model.model_dump(by_alias=True, exclude_none=True)
        assert "mouthLeft" in dumped and "mouthRight" in dumped
        assert "leftIndex" in dumped
        assert dumped["chinY"] == pytest.approx(0.225)
        assert isinstance(dumped["landmarks"], list) and len(dumped["landmarks"]) == 1


class TestPersonSegmentedBacklitWebcamRecovery:
    def test_recovers_hazy_backlit_foreground_person_without_clipping_bright_wall(self) -> None:
        backlit_img = _make_5d60_style_backlit_webcam_rgb()
        orig_np = np.asarray(backlit_img, dtype=np.float32)

        enhanced_img, metrics = enhance_webcam_portrait_adaptive(backlit_img)
        enh_np = np.asarray(enhanced_img, dtype=np.float32)

        assert metrics["applied"] is True
        assert metrics["backlit_person_recovery"] is True
        assert metrics["border_luma"] > 205.0
        # Foreground person gains local contrast & deeper shadow separation
        assert metrics["fg_after_std"] > metrics["fg_std"] + 6.0
        assert metrics["fg_after_p5"] < metrics["fg_p5"]

        # Bright background wall at top-left/top-right corners is NOT clipped to 255!
        orig_wall_corner = orig_np[:28, :28, :].mean()
        enh_wall_corner = enh_np[:28, :28, :].mean()
        assert abs(float(enh_wall_corner - orig_wall_corner)) < 5.0
        assert float(enh_np[:28, :28, :].max()) <= 248.0
