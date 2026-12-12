from __future__ import annotations

import base64
import io
import sys
from pathlib import Path
from unittest.mock import patch

import cv2
import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

WORKER_ROOT = Path(__file__).resolve().parents[1]
if str(WORKER_ROOT) not in sys.path:
    sys.path.insert(0, str(WORKER_ROOT))

from app.catvton_engine import (
    _calibrate_garment_chroma_lab,
    _upscale_with_optional_onnx,
    restore_face_and_upscale_clean_webp,
    unload_upscaler_onnx_session,
)
from app.config import WorkerSettings
from app.main import WORKER_SECRET_HEADER, create_worker_app
from app.mask_generator import MaskGenerationResult, OfflineAgnosticMaskGenerator
from app.motion_reel_engine import (
    MotionReelEngine,
    MotionReelValidationError,
    normalize_motion_preset,
)


def _make_portrait_rgb(width: int = 576, height: int = 768) -> np.ndarray:
    """Create a synthetic studio standing portrait with distinct face, hair, hands, and patterned garment."""
    arr = np.full((height, width, 3), (236, 231, 222), dtype=np.uint8)
    # Floor shadow gradient at bottom
    for y in range(int(height * 0.72), height):
        t = (y - int(height * 0.72)) / max(1, height - int(height * 0.72))
        arr[y, :] = np.clip(np.array([236, 231, 222]) - t * 28, 0, 255).astype(np.uint8)

    # Hair crown
    cv2.ellipse(
        arr,
        (width // 2, int(height * 0.11)),
        (int(width * 0.085), int(height * 0.055)),
        0,
        180,
        360,
        (38, 30, 26),
        -1,
    )
    # Face (warm skin with crisp facial markers to verify zero distortion)
    cx = width // 2
    cy_face = int(height * 0.16)
    cv2.ellipse(
        arr,
        (cx, cy_face),
        (int(width * 0.078), int(height * 0.072)),
        0,
        0,
        360,
        (218, 176, 148),
        -1,
    )
    # Eyes & mouth crisp markers
    cv2.circle(arr, (cx - 16, cy_face - 6), 4, (45, 34, 30), -1)
    cv2.circle(arr, (cx + 16, cy_face - 6), 4, (45, 34, 30), -1)
    cv2.ellipse(arr, (cx, cy_face + 20), (12, 5), 0, 0, 180, (172, 92, 96), 2)

    # Neck
    cv2.rectangle(
        arr,
        (cx - 18, int(height * 0.22)),
        (cx + 18, int(height * 0.27)),
        (212, 170, 144),
        -1,
    )

    # Upper garment (textured burgundy silk blouse so sway displacement is clearly measurable)
    gx0, gx1 = int(width * 0.27), int(width * 0.73)
    gy0, gy1 = int(height * 0.27), int(height * 0.63)
    yy, xx = np.mgrid[gy0:gy1, gx0:gx1]
    stripe = (np.sin(xx * 0.18) * 26.0 + np.cos(yy * 0.14) * 18.0)
    arr[gy0:gy1, gx0:gx1, 0] = np.clip(164 + stripe, 0, 255).astype(np.uint8)
    arr[gy0:gy1, gx0:gx1, 1] = np.clip(46 + stripe * 0.4, 0, 255).astype(np.uint8)
    arr[gy0:gy1, gx0:gx1, 2] = np.clip(64 + stripe * 0.5, 0, 255).astype(np.uint8)

    # Forearms / hands on sides
    cv2.rectangle(
        arr,
        (int(width * 0.18), int(height * 0.50)),
        (int(width * 0.26), int(height * 0.72)),
        (214, 172, 146),
        -1,
    )
    cv2.rectangle(
        arr,
        (int(width * 0.74), int(height * 0.50)),
        (int(width * 0.82), int(height * 0.72)),
        (214, 172, 146),
        -1,
    )

    # Lower trousers (charcoal)
    cv2.rectangle(
        arr,
        (int(width * 0.31), int(height * 0.63)),
        (int(width * 0.69), int(height * 0.96)),
        (54, 58, 66),
        -1,
    )
    return arr


def _encode_image_bytes(arr: np.ndarray, fmt: str = "PNG") -> bytes:
    buf = io.BytesIO()
    Image.fromarray(arr, mode="RGB").save(buf, format=fmt)
    return buf.getvalue()


def _build_isolated_settings(tmp_path: Path) -> WorkerSettings:
    models_dir = tmp_path / "ai-models"
    models_dir.mkdir(parents=True, exist_ok=True)
    tmp_dir = tmp_path / "tmp"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    return WorkerSettings(
        _env_file=None,
        local_vton_worker_port=4019,
        local_vton_worker_secret="test-motion-reel-secret-2026",
        local_vton_models_dir=str(models_dir),
        local_vton_lora_path=str(models_dir / "tryvibe-vton-lora" / "tryvibe_catvton_lora.safetensors"),
        local_vton_segformer_onnx=str(models_dir / "segformer-clothes" / "segformer_b2_clothes.onnx"),
        local_vton_tmp_dir=str(tmp_dir),
        local_vton_idle_unload_seconds=60,
    )


def _build_synthetic_atr_pred(h: int, w: int) -> np.ndarray:
    """Deterministic ATR-18 semantic map matching `_make_portrait_rgb` layout."""
    pred = np.zeros((h, w), dtype=np.uint8)
    cx = w // 2
    cv2.ellipse(pred, (cx, int(h * 0.11)), (int(w * 0.085), int(h * 0.055)), 0, 180, 360, 2, -1)  # Hair
    cv2.ellipse(pred, (cx, int(h * 0.16)), (int(w * 0.078), int(h * 0.072)), 0, 0, 360, 11, -1)   # Face
    pred[int(h * 0.27) : int(h * 0.63), int(w * 0.27) : int(w * 0.73)] = 4  # Upper-clothes
    pred[int(h * 0.50) : int(h * 0.72), int(w * 0.18) : int(w * 0.26)] = 14  # Left-arm/hand
    pred[int(h * 0.50) : int(h * 0.72), int(w * 0.74) : int(w * 0.82)] = 15  # Right-arm/hand
    pred[int(h * 0.63) : int(h * 0.96), int(w * 0.31) : int(w * 0.69)] = 6   # Pants
    return pred


class TestStage1CConfigChromaGuardAndUpscaler:
    def test_stage1c_and_motion_settings_defaults_and_resolved_paths(self, tmp_path: Path) -> None:
        cfg = _build_isolated_settings(tmp_path)
        assert cfg.local_vton_chroma_guard_strength == pytest.approx(0.30)
        assert cfg.local_vton_upscaler == "auto"
        assert cfg.local_vton_motion_reel_fps == 18
        assert cfg.local_vton_motion_reel_duration_sec == pytest.approx(3.0)
        assert cfg.resolved_upscaler_onnx_path == (
            tmp_path / "ai-models" / "upscaler" / "span_2x.onnx"
        ).resolve()
        assert cfg.resolved_depth_onnx_path == (
            tmp_path / "ai-models" / "depth-anything-v2" / "depth_anything_v2_vits.onnx"
        ).resolve()

        custom_up = tmp_path / "custom_span.onnx"
        custom_depth = tmp_path / "custom_depth.onnx"
        cfg_custom = WorkerSettings(
            _env_file=None,
            local_vton_models_dir=str(tmp_path / "ai-models"),
            local_vton_tmp_dir=str(tmp_path / "tmp"),
            local_vton_upscaler_onnx=str(custom_up),
            local_vton_depth_onnx=str(custom_depth),
            local_vton_chroma_guard_strength=0.45,
            local_vton_upscaler="span2x_onnx",
            local_vton_motion_reel_fps=20,
            local_vton_motion_reel_duration_sec=2.5,
        )
        assert cfg_custom.resolved_upscaler_onnx_path == custom_up.resolve()
        assert cfg_custom.resolved_depth_onnx_path == custom_depth.resolve()
        assert cfg_custom.local_vton_chroma_guard_strength == pytest.approx(0.45)
        assert cfg_custom.local_vton_motion_reel_fps == 20
        assert cfg_custom.local_vton_motion_reel_duration_sec == pytest.approx(2.5)

    def test_calibrate_garment_chroma_lab_reduces_delta_e_preserves_l_and_unmasked_regions(self) -> None:
        h, w = 256, 256
        # Garment reference: rich emerald-teal silk on pure #FFFFFF studio padding
        garment_ref = np.full((256, 256, 3), (255, 255, 255), dtype=np.uint8)
        garment_ref[40:216, 64:192] = (32, 138, 122)

        # Synthesized HD portrait: warm skin face (top), cream wall (outer), drifted faded olive-teal garment (core)
        synth_hd = np.full((h, w, 3), (235, 230, 222), dtype=np.float32)
        synth_hd[16:72, 92:164] = (218, 176, 148)  # Unmasked face region

        # Add realistic fabric fold shading gradient inside garment core (y=96..224, x=56..200)
        yy, xx = np.mgrid[96:224, 56:200]
        fold_shade = (np.sin(xx * 0.14) * 18.0).astype(np.float32)
        # Drifted toward warmer/yellower desaturated tone vs reference (32, 138, 122)
        synth_hd[96:224, 56:200, 0] = np.clip(74.0 + fold_shade, 0, 255)
        synth_hd[96:224, 56:200, 1] = np.clip(126.0 + fold_shade, 0, 255)
        synth_hd[96:224, 56:200, 2] = np.clip(102.0 + fold_shade, 0, 255)

        alpha = np.zeros((h, w), dtype=np.float32)
        alpha[96:224, 56:200] = 1.0
        alpha[84:96, 56:200] = 0.25  # Below 0.35 threshold -> untouched

        calibrated = _calibrate_garment_chroma_lab(
            synth_hd,
            garment_ref,
            alpha,
            strength=0.35,
        )

        # 1) Unmasked face, background, and low-alpha ring (alpha <= 0.35) MUST be 100% bit-exact untouched!
        unmasked = alpha <= 0.35
        assert np.array_equal(calibrated[unmasked], synth_hd[unmasked])

        # 2) Compare CIE-LAB chroma delta-E (A, B) before vs after inside garment core
        ref_lab = cv2.cvtColor(garment_ref[40:216, 64:192], cv2.COLOR_RGB2LAB).astype(np.float32)
        ref_ab = np.array([np.median(ref_lab[:, :, 1]), np.median(ref_lab[:, :, 2])], dtype=np.float32)

        before_lab = cv2.cvtColor(synth_hd.astype(np.uint8), cv2.COLOR_RGB2LAB).astype(np.float32)
        after_lab = cv2.cvtColor(
            np.clip(np.rint(calibrated), 0, 255).astype(np.uint8),
            cv2.COLOR_RGB2LAB,
        ).astype(np.float32)

        core = alpha >= 0.85
        before_ab = np.array([np.median(before_lab[:, :, 1][core]), np.median(before_lab[:, :, 2][core])])
        after_ab = np.array([np.median(after_lab[:, :, 1][core]), np.median(after_lab[:, :, 2][core])])

        de_before = float(np.linalg.norm(ref_ab - before_ab))
        de_after = float(np.linalg.norm(ref_ab - after_ab))
        assert de_after < de_before - 2.5, (
            f"Expected chroma guard to shrink LAB AB drift (before={de_before:.2f}, after={de_after:.2f})"
        )

        # 3) LAB L luminance (fabric folds & shadows) MUST stay untouched (<= 1.0 LAB unit quantization noise)
        l_diff = float(np.mean(np.abs(after_lab[:, :, 0][core] - before_lab[:, :, 0][core])))
        assert l_diff <= 1.0, f"Expected LAB L luminance preserved, got mean |dL|={l_diff:.2f}"

        # 4) Extreme hue mismatch MUST stay strictly clamped to <= 8.5 LAB units per channel
        extreme_ref = np.full((128, 128, 3), (255, 255, 255), dtype=np.uint8)
        extreme_ref[20:108, 20:108] = (230, 18, 42)  # Saturated crimson
        clamped_out = _calibrate_garment_chroma_lab(synth_hd, extreme_ref, alpha, strength=0.60)
        clamped_lab = cv2.cvtColor(
            np.clip(np.rint(clamped_out), 0, 255).astype(np.uint8),
            cv2.COLOR_RGB2LAB,
        ).astype(np.float32)
        shift_a = abs(float(np.median(clamped_lab[:, :, 1][core]) - before_ab[0]))
        shift_b = abs(float(np.median(clamped_lab[:, :, 2][core]) - before_ab[1]))
        assert shift_a <= 8.5 and shift_b <= 8.5

    def test_calibrate_garment_chroma_lab_skips_safely_on_white_and_ivory_garments(self) -> None:
        h, w = 200, 200
        synth_hd = np.full((h, w, 3), (232, 229, 224), dtype=np.float32)
        alpha = np.zeros((h, w), dtype=np.float32)
        alpha[40:160, 40:160] = 1.0

        # 1) Pure #FFFFFF white shirt on #FFFFFF padding -> skipped cleanly
        pure_white_ref = np.full((200, 200, 3), (255, 255, 255), dtype=np.uint8)
        pure_white_ref[30:170, 50:150] = (250, 250, 250)
        out_white = _calibrate_garment_chroma_lab(synth_hd, pure_white_ref, alpha, strength=0.30)
        assert np.array_equal(out_white, synth_hd)

        # 2) Warm ivory shirt on #FFFFFF padding (high L, low chroma < 6) -> skipped cleanly
        ivory_ref = np.full((200, 200, 3), (255, 255, 255), dtype=np.uint8)
        ivory_ref[30:170, 50:150] = (244, 241, 236)
        out_ivory = _calibrate_garment_chroma_lab(synth_hd, ivory_ref, alpha, strength=0.30)
        assert np.array_equal(out_ivory, synth_hd)

    def test_optional_onnx_upscaler_falls_back_to_lanczos_and_supports_tiled_cpu_onnx(
        self, tmp_path: Path
    ) -> None:
        src_img = Image.fromarray(_make_portrait_rgb(160, 200), mode="RGB")

        # 1) Missing ONNX path -> transparent LANCZOS fallback to exact output_size
        out_lanczos = _upscale_with_optional_onnx(
            src_img,
            (320, 400),
            tmp_path / "missing_span_2x.onnx",
        )
        assert out_lanczos.size == (320, 400)

        # 2) Mock tiled CPU 2x ONNX session -> runs 2x tiled inference & downscales cleanly to output_size
        fake_onnx = tmp_path / "span_2x.onnx"
        fake_onnx.write_bytes(b"mock-span-onnx")
        tile_calls: list[tuple[int, ...]] = []

        class _FakeSpan2xSession:
            def run(self, _outputs: object, feed: dict[str, np.ndarray]) -> list[np.ndarray]:
                inp = next(iter(feed.values()))
                tile_calls.append(tuple(inp.shape))
                # Deterministic 2x nearest-repeat upsample on NCHW float32 tensor
                up = np.repeat(np.repeat(inp, 2, axis=2), 2, axis=3)
                return [up]

        try:
            with patch(
                "app.catvton_engine._get_upscaler_ort_session",
                return_value=(_FakeSpan2xSession(), "input"),
            ):
                out_sr = _upscale_with_optional_onnx(
                    src_img,
                    (240, 300),
                    fake_onnx,
                    tile_size=96,
                    tile_overlap=8,
                )
            assert out_sr.size == (240, 300)
            assert len(tile_calls) >= 4  # 160x200 split into >= 2x3 overlapping tiles at tile_size=96
        finally:
            unload_upscaler_onnx_session()

        # 3) Verify restore_face_and_upscale_clean_webp wires both upscaler_fn & chroma_guard_strength
        mask_bin = np.zeros((200, 160), dtype=np.uint8)
        mask_bin[60:140, 40:120] = 255
        mask_res = MaskGenerationResult(
            binary_mask=mask_bin,
            soft_mask=mask_bin.astype(np.float32) / 255.0,
            face_protect_mask=np.zeros((200, 160), dtype=np.uint8),
            mask_pil=Image.fromarray(mask_bin, mode="L"),
            backend="segformer_onnx",
            cloth_type="upper",
            masked_ratio=0.25,
            face_protected_pixels=0,
        )
        upscaler_invoked = {"called": False}

        def _custom_up(img: Image.Image, sz: tuple[int, int]) -> Image.Image:
            upscaler_invoked["called"] = True
            return img.resize(sz, Image.Resampling.LANCZOS)

        garment_ref = Image.new("RGB", (160, 200), (180, 40, 62))
        webp_out = restore_face_and_upscale_clean_webp(
            orig_person_hd_rgb=src_img.resize((320, 400), Image.Resampling.LANCZOS),
            synthesized_infer_rgb=src_img,
            mask_result=mask_res,
            output_size=(320, 400),
            garment_ref_rgb=garment_ref,
            chroma_guard_strength=0.30,
            upscaler_fn=_custom_up,
        )
        assert upscaler_invoked["called"] is True
        assert webp_out[:4] == b"RIFF" and webp_out[8:12] == b"WEBP"


class TestStage2AMotionReelEngineAndEndpoint:
    def test_motion_reel_animated_webp_frame_count_seamless_loop_and_zero_face_distortion(
        self, tmp_path: Path
    ) -> None:
        portrait_rgb = _make_portrait_rgb(width=384, height=512)
        portrait_png = _encode_image_bytes(portrait_rgb, "PNG")
        atr_pred = _build_synthetic_atr_pred(512, 384)

        mask_gen = OfflineAgnosticMaskGenerator(segformer_onnx_path=None)
        mask_gen.predict_clothes_logits = lambda _rgb, target_hw=None: (  # type: ignore[method-assign]
            None,
            cv2.resize(atr_pred, (192, 224), interpolation=cv2.INTER_NEAREST),
            18,
        )
        engine = MotionReelEngine(mask_generator=mask_gen, depth_onnx_path=None)
        assert engine.depth_backend_name == "segformer_silhouette_2_5d"

        # 1) Verify strict zero sway weight on face, hair, and hands!
        sil, g_mask, face_lock, sway_w = engine.extract_motion_masks(portrait_rgb, "upper")
        assert int(np.count_nonzero(sil)) > 1000
        assert int(np.count_nonzero(g_mask)) > 1000
        assert float(sway_w[atr_pred == 11].max()) == 0.0, "Face MUST have 0.0 cloth sway weight!"
        assert float(sway_w[atr_pred == 2].max()) == 0.0, "Hair MUST have 0.0 cloth sway weight!"
        assert float(sway_w[atr_pred == 14].max()) == 0.0, "Left hand/arm MUST have 0.0 cloth sway weight!"
        assert float(sway_w[atr_pred == 15].max()) == 0.0, "Right hand/arm MUST have 0.0 cloth sway weight!"
        assert float(sway_w[g_mask > 0].max()) > 0.5, "Garment body MUST receive active cloth sway weight!"

        # 2) Under `gentle_breeze` (anchored camera + garment sway), face pixels are 100% bit-exact preserved
        #    while garment torso pixels visibly animate, AND loop N-1 -> 0 is seamless!
        depth_map, depth_backend = engine.estimate_depth_map(portrait_rgb, sil, face_lock)
        assert depth_backend == "segformer_silhouette_2_5d"
        assert depth_map.shape == (512, 384)
        assert float(depth_map.min()) >= 0.0 and float(depth_map.max()) <= 1.0

        breeze_frames = engine.synthesize_frames(
            portrait_rgb,
            depth_map,
            sway_w,
            g_mask,
            preset="gentle_breeze",
            frame_count=20,
        )
        assert len(breeze_frames) == 20
        face_mask = atr_pred == 11
        garment_diff_max = 0.0
        for frame in breeze_frames:
            # Strict ZERO face distortion under cloth sway (bit-exact pixel match!)
            assert np.array_equal(frame[face_mask], portrait_rgb[face_mask]), (
                "Face pixels were mutated during gentle_breeze cloth sway!"
            )
            diff_garment = float(
                np.mean(
                    np.abs(
                        frame[g_mask > 0].astype(np.float32)
                        - portrait_rgb[g_mask > 0].astype(np.float32)
                    )
                )
            )
            garment_diff_max = max(garment_diff_max, diff_garment)
        assert garment_diff_max > 0.4, f"Expected visible garment sway motion, got max diff={garment_diff_max:.3f}"

        # Seamless loop check: |frame[N-1] - frame[0]| must match adjacent step |frame[1] - frame[0]|
        step_0_1 = float(np.mean(np.abs(breeze_frames[1].astype(np.float32) - breeze_frames[0].astype(np.float32))))
        step_last_0 = float(np.mean(np.abs(breeze_frames[-1].astype(np.float32) - breeze_frames[0].astype(np.float32))))
        assert step_last_0 <= max(step_0_1 * 1.35, 0.5), (
            f"Loop seam jump detected! step(0->1)={step_0_1:.3f}, step(N-1->0)={step_last_0:.3f}"
        )

        # 3) Full end-to-end RAM-only Animated WebP generation across all 3 presets
        before_files = list(tmp_path.rglob("*"))
        for preset in ("editorial_sway", "runway_zoom", "gentle_breeze"):
            out = engine.generate_motion_reel(
                portrait_png,
                cloth_type="upper",
                preset=preset,
                duration_seconds=1.5,
                fps=12,
                output_format="webp",
            )
            assert out.preset == preset
            assert out.fps == 12
            assert out.frame_count == 18  # round(12 * 1.5) == 18
            assert out.duration_seconds == pytest.approx(1.5)
            assert out.depth_backend == "segformer_silhouette_2_5d"
            assert out.zero_pii_ram_only is True
            assert out.width == 384 and out.height == 512

            # Animated WebP header verification: RIFF....WEBPVP8X + ANIM
            raw = out.webp_bytes
            assert raw[:4] == b"RIFF"
            assert raw[8:16] == b"WEBPVP8X"
            assert b"ANIM" in raw[:256]

            # Decode via Pillow and assert exact animated frame count & zero black borders
            with Image.open(io.BytesIO(raw)) as anim:
                assert anim.format == "WEBP"
                assert getattr(anim, "is_animated", False) is True
                assert getattr(anim, "n_frames", 0) == 18
                anim.seek(9)
                mid_arr = np.asarray(anim.convert("RGB"), dtype=np.uint8)
                # Border pixels must remain warm studio tones (NEVER pure black borders!)
                assert float(mid_arr[0, :, :].mean()) > 120.0
                assert float(mid_arr[:, 0, :].mean()) > 120.0
                assert float(mid_arr[:, -1, :].mean()) > 120.0

        # Zero temp/PII files written to disk
        assert list(tmp_path.rglob("*")) == before_files

    def test_motion_reel_rejects_invalid_magic_bytes_and_invalid_presets(self) -> None:
        mask_gen = OfflineAgnosticMaskGenerator(segformer_onnx_path=None)
        engine = MotionReelEngine(mask_generator=mask_gen)

        with pytest.raises(MotionReelValidationError) as exc_info:
            engine.generate_motion_reel(b"<html>not an image</html>")
        assert exc_info.value.status_code == 400
        assert exc_info.value.code == "INVALID_IMAGE_MAGIC_BYTES"

        with pytest.raises(MotionReelValidationError) as exc_preset:
            normalize_motion_preset("turbo_spin_360")
        assert exc_preset.value.status_code == 400
        assert exc_preset.value.code == "INVALID_MOTION_PRESET"

    def test_motion_reel_uses_depth_anything_v2_onnx_when_available(self, tmp_path: Path) -> None:
        fake_depth = tmp_path / "depth_anything_v2_vits.onnx"
        fake_depth.write_bytes(b"mock-depth-onnx")
        portrait_rgb = _make_portrait_rgb(width=256, height=320)

        mask_gen = OfflineAgnosticMaskGenerator(segformer_onnx_path=None)
        engine = MotionReelEngine(mask_generator=mask_gen, depth_onnx_path=fake_depth)
        assert engine.depth_backend_name == "depth_anything_v2_onnx"

        class _FakeDepthSession:
            def run(self, _outputs: object, feed: dict[str, np.ndarray]) -> list[np.ndarray]:
                inp = next(iter(feed.values()))
                _, _, ih, iw = inp.shape
                grad = np.linspace(0.1, 0.95, ih, dtype=np.float32)[:, None]
                return [np.broadcast_to(grad, (1, ih, iw)).copy()]

        with patch.object(engine, "_ensure_depth_ort_session", return_value=_FakeDepthSession()):
            engine._depth_input_name = "pixel_values"
            engine._depth_input_hw = (112, 112)
            sil, _, face_lock, _ = engine.extract_motion_masks(portrait_rgb, "upper")
            dmap, backend = engine.estimate_depth_map(portrait_rgb, sil, face_lock)

        assert backend == "depth_anything_v2_onnx"
        assert dmap.shape == (320, 256)
        assert float(dmap.min()) >= 0.0 and float(dmap.max()) <= 1.0

    def test_http_animate_still_endpoint_auth_401_validation_400_and_locked_contract_200(
        self, tmp_path: Path
    ) -> None:
        settings = _build_isolated_settings(tmp_path)
        app = create_worker_app(settings=settings)
        headers = {WORKER_SECRET_HEADER: settings.local_vton_worker_secret}

        still_b64 = base64.b64encode(_encode_image_bytes(_make_portrait_rgb(384, 512), "PNG")).decode("ascii")
        still_data_url = f"data:image/png;base64,{still_b64}"

        with TestClient(app) as client:
            # 1) GET /health exposes Stage 1C + Stage 2A capabilities without breaking legacy fields
            r_health = client.get("/health")
            assert r_health.status_code == 200
            hdata = r_health.json()
            assert hdata["ok"] is True
            assert hdata["mode"] == "SELF_HOSTED_OFFLINE"
            assert hdata["motionReelReady"] is True
            assert hdata["upscalerBackend"] == "lanczos"
            assert hdata["depthBackend"] == "segformer_silhouette_2_5d"

            # 2) Missing or invalid secret -> 401 INVALID_WORKER_SECRET
            r_no_auth = client.post(
                "/v1/tryon/animate-still",
                json={"imageBase64": still_data_url},
            )
            assert r_no_auth.status_code == 401
            assert r_no_auth.json()["code"] == "INVALID_WORKER_SECRET"

            r_bad_auth = client.post(
                "/v1/tryon/animate-still",
                headers={WORKER_SECRET_HEADER: "wrong-secret"},
                json={"imageBase64": still_data_url},
            )
            assert r_bad_auth.status_code == 401
            assert r_bad_auth.json()["code"] == "INVALID_WORKER_SECRET"

            # 3) Spoofed magic bytes -> 400 INVALID_IMAGE_MAGIC_BYTES
            spoofed_b64 = base64.b64encode(b"this is NOT a valid image header!!").decode("ascii")
            r_bad_magic = client.post(
                "/v1/tryon/animate-still",
                headers=headers,
                json={"imageBase64": spoofed_b64, "clothType": "upper"},
            )
            assert r_bad_magic.status_code == 400
            assert r_bad_magic.json()["code"] == "INVALID_IMAGE_MAGIC_BYTES"

            # 4) Unsupported outputFormat -> 400
            r_bad_fmt = client.post(
                "/v1/tryon/animate-still",
                headers=headers,
                json={"imageBase64": still_data_url, "outputFormat": "mp4"},
            )
            assert r_bad_fmt.status_code == 400
            assert r_bad_fmt.json()["code"] == "UNSUPPORTED_MOTION_FORMAT"

            # 5) Valid request -> 200 with EXACT locked JSON contract
            r_ok = client.post(
                "/v1/tryon/animate-still",
                headers=headers,
                json={
                    "imageBase64": still_data_url,
                    "clothType": "upper",
                    "preset": "editorial_sway",
                    "durationSeconds": 1.5,
                    "fps": 12,
                    "outputFormat": "webp",
                },
            )
            assert r_ok.status_code == 200
            body = r_ok.json()
            assert body["ok"] is True
            assert isinstance(body["motionDataUrl"], str)
            assert body["motionDataUrl"].startswith("data:image/webp;base64,")
            assert body["contentType"] == "image/webp"
            assert body["format"] == "webp"
            assert body["width"] == 384
            assert body["height"] == 512
            assert body["frameCount"] == 18
            assert body["fps"] == 12
            assert body["durationSeconds"] == pytest.approx(1.5)
            assert body["preset"] == "editorial_sway"
            assert body["depthBackend"] == "segformer_silhouette_2_5d"
            assert isinstance(body["latencyMs"], int) and body["latencyMs"] >= 1
            assert body["zeroPiiRamOnly"] is True

            # Verify base64 payload decodes to authentic Animated WebP (RIFF...WEBPVP8X + ANIM)
            decoded_webp = base64.b64decode(body["motionDataUrl"].split(",", 1)[1])
            assert decoded_webp[:4] == b"RIFF"
            assert decoded_webp[8:16] == b"WEBPVP8X"
            assert b"ANIM" in decoded_webp[:256]
            with Image.open(io.BytesIO(decoded_webp)) as anim_img:
                assert anim_img.format == "WEBP"
                assert anim_img.n_frames == 18

    def test_depth_dynamic_multiple_of_14_and_fp16_casting_plus_upscaler_nan_fallback(
        self, tmp_path: Path
    ) -> None:
        # 1) Dynamic Depth-Anything-V2 aspect-preserving multiple-of-14 sizing
        h_dyn, w_dyn = MotionReelEngine._resolve_dynamic_depth_hw(768, 576, max_side=518, multiple_of=14)
        assert (h_dyn, w_dyn) == (518, 392)
        assert h_dyn % 14 == 0 and w_dyn % 14 == 0

        # 2) FP16 dynamic Depth session dispatches float16 tensor and returns valid normalized map
        fake_depth = tmp_path / "depth_fp16.onnx"
        fake_depth.write_bytes(b"mock-depth-fp16")
        portrait_rgb = _make_portrait_rgb(width=288, height=384)
        seen_dtypes: list[np.dtype] = []
        seen_shapes: list[tuple[int, ...]] = []

        class _FakeFp16DepthSession:
            def run(self, _outputs: object, feed: dict[str, np.ndarray]) -> list[np.ndarray]:
                inp = next(iter(feed.values()))
                seen_dtypes.append(inp.dtype)
                seen_shapes.append(tuple(inp.shape))
                _, _, ih, iw = inp.shape
                grad = np.linspace(0.2, 4.2, ih, dtype=np.float32)[:, None]
                return [np.broadcast_to(grad, (1, ih, iw)).astype(np.float16)]

        mask_gen = OfflineAgnosticMaskGenerator(segformer_onnx_path=None)
        engine = MotionReelEngine(mask_generator=mask_gen, depth_onnx_path=fake_depth)
        with patch.object(engine, "_ensure_depth_ort_session", return_value=_FakeFp16DepthSession()):
            engine._depth_input_name = "pixel_values"
            engine._depth_input_hw = (518, 518)
            engine._depth_input_dynamic = True
            engine._depth_input_dtype = np.float16
            sil, _, face_lock, _ = engine.extract_motion_masks(portrait_rgb, "upper")
            dmap, backend = engine.estimate_depth_map(portrait_rgb, sil, face_lock)

        assert backend == "depth_anything_v2_onnx"
        assert seen_dtypes == [np.dtype(np.float16)]
        assert seen_shapes == [(1, 3, 518, 392)]
        assert dmap.shape == (384, 288)
        assert bool(np.isfinite(dmap).all())

        # 3) Upscaler guards against non-finite ONNX outputs by falling back cleanly to LANCZOS
        src_img = Image.fromarray(_make_portrait_rgb(128, 160), mode="RGB")
        fake_up = tmp_path / "nan_span.onnx"
        fake_up.write_bytes(b"mock-nan-span")

        class _FakeNanUpscaler:
            def run(self, _outputs: object, feed: dict[str, np.ndarray]) -> list[np.ndarray]:
                inp = next(iter(feed.values()))
                out = np.full((1, 3, inp.shape[2] * 2, inp.shape[3] * 2), np.nan, dtype=np.float32)
                return [out]

        with patch(
            "app.catvton_engine._get_upscaler_ort_session",
            return_value=(_FakeNanUpscaler(), "image"),
        ):
            recovered = _upscale_with_optional_onnx(src_img, (256, 320), fake_up, tile_size=128)
        assert recovered.size == (256, 320)
        assert np.asarray(recovered, dtype=np.uint8).mean() > 50.0
