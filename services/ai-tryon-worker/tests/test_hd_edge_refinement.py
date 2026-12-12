from __future__ import annotations

import io
import json
import sys
import urllib.error
import urllib.request
from pathlib import Path
from unittest.mock import patch

import cv2
import numpy as np
from PIL import Image

WORKER_ROOT = Path(__file__).resolve().parents[1]
if str(WORKER_ROOT) not in sys.path:
    sys.path.insert(0, str(WORKER_ROOT))

from app.catvton_engine import (
    CatVtonLocal4GbEngine,
    _harmonize_vae_boundary_luminance,
    _refine_alpha_guided_by_hd_portrait,
    restore_face_and_upscale_clean_webp,
)
from app.config import DEFAULT_LOCAL_VTON_SEGFORMER_ONNX, WorkerSettings
from app.mask_generator import MaskGenerationResult, OfflineAgnosticMaskGenerator


class TestSegformerB2B0BidirectionalFallback:
    def test_default_segformer_constant_targets_b2(self) -> None:
        assert DEFAULT_LOCAL_VTON_SEGFORMER_ONNX.name == "segformer_b2_clothes.onnx"

    def test_prefers_b2_when_both_b2_and_b0_exist(self, tmp_path: Path) -> None:
        seg_dir = tmp_path / "ai-models" / "segformer-clothes"
        seg_dir.mkdir(parents=True, exist_ok=True)
        b0 = seg_dir / "segformer_b0_clothes.onnx"
        b2 = seg_dir / "segformer_b2_clothes.onnx"
        b0.write_bytes(b"mock-b0")
        b2.write_bytes(b"mock-b2")

        # WorkerSettings configured with b0 still resolves to preferred b2
        cfg_from_b0 = WorkerSettings(
            _env_file=None,
            local_vton_models_dir=str(tmp_path / "ai-models"),
            local_vton_segformer_onnx=str(b0),
            local_vton_tmp_dir=str(tmp_path / "tmp"),
        )
        assert cfg_from_b0.resolved_segformer_onnx_path == b2.resolve()

        # WorkerSettings configured with b2 resolves to b2
        cfg_from_b2 = WorkerSettings(
            _env_file=None,
            local_vton_models_dir=str(tmp_path / "ai-models"),
            local_vton_segformer_onnx=str(b2),
            local_vton_tmp_dir=str(tmp_path / "tmp"),
        )
        assert cfg_from_b2.resolved_segformer_onnx_path == b2.resolve()

        # OfflineAgnosticMaskGenerator prefers b2 regardless of b0/b2 input
        gen_b0 = OfflineAgnosticMaskGenerator(segformer_onnx_path=b0)
        gen_b2 = OfflineAgnosticMaskGenerator(segformer_onnx_path=b2)
        assert gen_b0._resolve_active_onnx_path() == b2.resolve()
        assert gen_b2._resolve_active_onnx_path() == b2.resolve()
        assert gen_b0.segformer_onnx_file_exists is True

    def test_falls_back_to_b0_when_only_b0_exists(self, tmp_path: Path) -> None:
        seg_dir = tmp_path / "ai-models" / "segformer-clothes"
        seg_dir.mkdir(parents=True, exist_ok=True)
        b0 = seg_dir / "segformer_b0_clothes.onnx"
        b2 = seg_dir / "segformer_b2_clothes.onnx"
        b0.write_bytes(b"mock-b0-only")

        # WorkerSettings configured with missing b2 automatically falls back to sibling b0
        cfg_b2_target = WorkerSettings(
            _env_file=None,
            local_vton_models_dir=str(tmp_path / "ai-models"),
            local_vton_segformer_onnx=str(b2),
            local_vton_tmp_dir=str(tmp_path / "tmp"),
        )
        assert cfg_b2_target.resolved_segformer_onnx_path == b0.resolve()

        # WorkerSettings with empty env value also discovers sibling b0
        cfg_empty = WorkerSettings(
            _env_file=None,
            local_vton_models_dir=str(tmp_path / "ai-models"),
            local_vton_segformer_onnx="",
            local_vton_tmp_dir=str(tmp_path / "tmp"),
        )
        assert cfg_empty.resolved_segformer_onnx_path == b0.resolve()

        # OfflineAgnosticMaskGenerator given missing b2 falls back cleanly to sibling b0
        gen = OfflineAgnosticMaskGenerator(segformer_onnx_path=b2)
        assert gen._resolve_active_onnx_path() == b0.resolve()
        assert gen.segformer_onnx_file_exists is True

    def test_custom_mock_onnx_path_is_respected_without_b2_override(self, tmp_path: Path) -> None:
        seg_dir = tmp_path / "ai-models" / "segformer-clothes"
        seg_dir.mkdir(parents=True, exist_ok=True)
        b2 = seg_dir / "segformer_b2_clothes.onnx"
        custom = seg_dir / "custom_test_parser.onnx"
        b2.write_bytes(b"mock-b2")
        custom.write_bytes(b"mock-custom")

        cfg = WorkerSettings(
            _env_file=None,
            local_vton_models_dir=str(tmp_path / "ai-models"),
            local_vton_segformer_onnx=str(custom),
            local_vton_tmp_dir=str(tmp_path / "tmp"),
        )
        assert cfg.resolved_segformer_onnx_path == custom.resolve()

        gen = OfflineAgnosticMaskGenerator(segformer_onnx_path=custom)
        assert gen._resolve_active_onnx_path() == custom.resolve()

        # Missing custom file returns None
        missing_gen = OfflineAgnosticMaskGenerator(
            segformer_onnx_path=seg_dir / "does_not_exist.onnx"
        )
        assert missing_gen._resolve_active_onnx_path() is None
        assert missing_gen.segformer_onnx_file_exists is False


class TestHdEdgeRefinementAndLuminanceHarmonization:
    def test_guided_filter_sharpens_hd_edge_and_strictly_locks_face_and_core(self) -> None:
        h, w = 256, 256
        # Sharp vertical HD portrait edge at x = 128: left bright wall (235), right dark coat (28)
        guide_hd = np.zeros((h, w, 3), dtype=np.float32)
        guide_hd[:, :128] = (235.0, 232.0, 226.0)
        guide_hd[:, 128:] = (28.0, 32.0, 38.0)

        # Blurry upscaled soft alpha (Gaussian sigma=3.5 across the x=128 edge)
        step_mask = np.zeros((h, w), dtype=np.float32)
        step_mask[:, 128:] = 1.0
        alpha_raw = cv2.GaussianBlur(step_mask, (0, 0), sigmaX=3.5, sigmaY=3.5).astype(np.float32)
        # Explicitly include face/background zone (<= 0.02) and garment core (>= 0.98)
        alpha_raw[:, :96] = 0.015
        alpha_raw[:, 160:] = 0.99

        refined = _refine_alpha_guided_by_hd_portrait(alpha_raw, guide_hd, radius=4, eps=1e-3)

        assert refined.shape == (h, w)
        assert refined.dtype == np.float32
        assert float(refined.min()) >= 0.0
        assert float(refined.max()) <= 1.0

        # 1) Hard lock: protected face/background (alpha <= 0.02) MUST be strictly 0.0
        assert float(refined[alpha_raw <= 0.02].max()) == 0.0
        # 2) Hard lock: garment interior core (alpha >= 0.98) MUST be strictly 1.0
        assert float(refined[alpha_raw >= 0.98].min()) == 1.0

        # 3) Edge sharpening across true HD portrait edge x = 128:
        #    Immediate 1px jump across x=127 -> x=128 becomes dramatically crisper, and halo on wall side drops
        raw_jump = float(alpha_raw[64:192, 128].mean() - alpha_raw[64:192, 127].mean())
        refined_jump = float(refined[64:192, 128].mean() - refined[64:192, 127].mean())
        assert refined_jump > raw_jump * 2.5, (
            f"Expected guided filter to sharpen HD edge jump (raw={raw_jump:.3f}, refined={refined_jump:.3f})"
        )
        assert float(refined[64:192, 125:128].mean()) < float(alpha_raw[64:192, 125:128].mean()) - 0.08
        assert float(refined[64:192, 128:131].mean()) > float(alpha_raw[64:192, 128:131].mean()) + 0.08

    def test_harmonize_vae_boundary_luminance_reduces_boundary_mismatch_and_preserves_core(self) -> None:
        h, w = 256, 256
        # Original portrait has bright lighting (185, 175, 165)
        hd_orig = np.full((h, w, 3), (185.0, 175.0, 165.0), dtype=np.float32)
        # Synthesized image is noticeably darker at boundary & has rich burgundy color in garment core
        synth_hd = np.full((h, w, 3), (145.0, 135.0, 125.0), dtype=np.float32)
        synth_hd[140:240, 60:196] = (162.0, 34.0, 52.0)

        # Build alpha map with: background (0.0), near-boundary ring (0.20), mid-boundary (0.50), core (1.0)
        alpha = np.zeros((h, w), dtype=np.float32)
        alpha[40:80, 40:216] = 0.20   # Ring band (40 * 176 = 7040 px >= 32)
        alpha[80:120, 40:216] = 0.50  # Peak boundary harmonization band (weight = 1.0)
        alpha[140:240, 60:196] = 1.0  # Garment interior core (weight = 0.0)

        harmonized = _harmonize_vae_boundary_luminance(synth_hd, hd_orig, alpha)

        assert harmonized.shape == synth_hd.shape
        assert harmonized.dtype == np.float32

        # 1) Measure LAB L difference in boundary band (alpha in [0.2, 0.5]) before vs after
        orig_lab = cv2.cvtColor(hd_orig.astype(np.uint8), cv2.COLOR_RGB2LAB).astype(np.float32)
        before_lab = cv2.cvtColor(synth_hd.astype(np.uint8), cv2.COLOR_RGB2LAB).astype(np.float32)
        after_lab = cv2.cvtColor(
            np.clip(np.rint(harmonized), 0.0, 255.0).astype(np.uint8),
            cv2.COLOR_RGB2LAB,
        ).astype(np.float32)

        band = (alpha >= 0.20) & (alpha <= 0.50)
        err_before = float(np.mean(np.abs(orig_lab[:, :, 0][band] - before_lab[:, :, 0][band])))
        err_after = float(np.mean(np.abs(orig_lab[:, :, 0][band] - after_lab[:, :, 0][band])))
        assert err_after < err_before - 2.0, (
            f"Expected LAB L mismatch to shrink at boundary (before={err_before:.2f}, after={err_after:.2f})"
        )

        # Shift at peak boundary (alpha=0.5) must stay safely clamped within <= 6.5 LAB L units
        peak = alpha == 0.50
        l_shift_peak = float(np.mean(after_lab[:, :, 0][peak] - before_lab[:, :, 0][peak]))
        assert 4.0 <= l_shift_peak <= 6.5, f"Unexpected peak LAB L shift: {l_shift_peak:.2f}"

        # 2) Garment interior core (alpha == 1.0) MUST remain 100% unchanged!
        core = alpha == 1.0
        assert np.array_equal(harmonized[core], synth_hd[core])

        # 3) Tiny ring (< 32 pixels) MUST skip harmonization cleanly
        tiny_alpha = np.zeros((h, w), dtype=np.float32)
        tiny_alpha[10:15, 10:15] = 0.20  # 25 pixels < 32
        tiny_alpha[100:200, 100:200] = 1.0
        skipped = _harmonize_vae_boundary_luminance(synth_hd, hd_orig, tiny_alpha)
        assert np.array_equal(skipped, synth_hd)

    def test_restore_face_and_upscale_clean_webp_outputs_768x1024_zero_exif(self) -> None:
        orig_arr = np.full((1024, 768, 3), (236, 232, 224), dtype=np.uint8)
        # Warm skin face at top-center
        cv2.ellipse(orig_arr, (384, 160), (64, 82), 0, 0, 360, (216, 174, 148), -1)
        # Navy shirt torso
        orig_arr[300:680, 210:558] = (36, 48, 72)

        # Synthesized 576x768 garment with subtle fabric weave pattern
        synth_arr = np.full((768, 576, 3), (232, 228, 220), dtype=np.uint8)
        yy, xx = np.mgrid[225:510, 158:418]
        weave = (((xx * 5 + yy * 7) % 16) - 8).astype(np.int16)
        synth_arr[225:510, 158:418, 0] = np.clip(168 + weave, 0, 255).astype(np.uint8)
        synth_arr[225:510, 158:418, 1] = np.clip(42 + weave // 2, 0, 255).astype(np.uint8)
        synth_arr[225:510, 158:418, 2] = np.clip(58 + weave // 2, 0, 255).astype(np.uint8)

        # Build soft mask with smooth feathered boundary around torso and zero on face
        binary = np.zeros((768, 576), dtype=np.uint8)
        binary[225:510, 158:418] = 255
        soft = cv2.GaussianBlur(binary.astype(np.float32) / 255.0, (15, 15), sigmaX=3.5)
        soft[:200, :] = 0.0  # Face strictly protected
        face_prot = np.zeros((768, 576), dtype=np.uint8)
        face_prot[:200, :] = 255

        mask_res = MaskGenerationResult(
            binary_mask=binary,
            soft_mask=soft,
            face_protect_mask=face_prot,
            mask_pil=Image.fromarray(binary, mode="L"),
            backend="segformer_onnx",
            cloth_type="upper",
            masked_ratio=float(np.mean(binary > 0)),
            face_protected_pixels=int(np.count_nonzero(face_prot)),
        )

        # Inject fake EXIF on input portrait to verify 0% EXIF leakage in WebP output
        orig_hd_pil = Image.fromarray(orig_arr, mode="RGB")
        exif = Image.Exif()
        exif[271] = "TestCameraVendor"
        orig_hd_pil.info["exif"] = exif.tobytes()

        webp_bytes = restore_face_and_upscale_clean_webp(
            orig_person_infer_rgb=orig_hd_pil.resize((576, 768), Image.Resampling.LANCZOS),
            orig_person_hd_rgb=orig_hd_pil,
            synthesized_infer_rgb=Image.fromarray(synth_arr, mode="RGB"),
            mask_result=mask_res,
            output_size=(768, 1024),
            webp_quality=92,
        )

        assert webp_bytes[:4] == b"RIFF" and webp_bytes[8:12] == b"WEBP"
        with Image.open(io.BytesIO(webp_bytes)) as out_img:
            assert out_img.format == "WEBP"
            assert out_img.size == (768, 1024)
            assert len(out_img.getexif()) == 0
            # Face pixel stays intact (warm skin tone, never overwritten by burgundy garment)
            face_px = out_img.getpixel((384, 160))
            assert abs(face_px[0] - 216) <= 8 and abs(face_px[1] - 174) <= 8
            # Torso center shows synthesized burgundy garment
            torso_px = out_img.getpixel((384, 490))
            assert torso_px[0] > 140 and torso_px[1] < 70


class TestOllamaVramHandoff:
    def test_unconditionally_queries_ollama_ps_even_when_initial_vram_free_is_high(self) -> None:
        recorded: list[tuple[str, str, float]] = []

        class _EmptyPsResp:
            def read(self) -> bytes:
                return b'{"models":[]}'

            def __enter__(self) -> _EmptyPsResp:
                return self

            def __exit__(self, *_args: object) -> bool:
                return False

        def _fake_open(req: urllib.request.Request, timeout: float = 0.0) -> _EmptyPsResp:
            recorded.append((req.get_method(), req.full_url, float(timeout)))
            return _EmptyPsResp()

        with (
            patch.object(urllib.request, "urlopen", side_effect=_fake_open),
            patch.object(CatVtonLocal4GbEngine, "_probe_live_cuda_free_mb", return_value=3450),
        ):
            released = CatVtonLocal4GbEngine._release_ollama_vram_if_needed(
                min_free_mb=2800,
                current_free_mb=3450,
            )
        assert released == []
        assert recorded == [("GET", "http://127.0.0.1:11434/api/ps", 1.5)]

    def test_unloads_resident_ollama_models_with_keep_alive_zero_when_low_vram(self) -> None:
        calls: list[tuple[str, str, float, dict[str, object] | None]] = []
        ps_count = {"n": 0}

        class _FakeResponse:
            def __init__(self, payload: bytes) -> None:
                self._payload = payload

            def read(self) -> bytes:
                return self._payload

            def __enter__(self) -> _FakeResponse:
                return self

            def __exit__(self, *_args: object) -> bool:
                return False

        def _fake_urlopen(req: urllib.request.Request, timeout: float = 0.0) -> _FakeResponse:
            body_obj = json.loads(req.data.decode("utf-8")) if req.data else None
            calls.append((req.get_method(), req.full_url, float(timeout), body_obj))
            if req.full_url.endswith("/api/ps"):
                ps_count["n"] += 1
                if ps_count["n"] == 1:
                    return _FakeResponse(
                        json.dumps(
                            {
                                "models": [
                                    {"name": "qwen3.5:4b"},
                                    {"model": "nomic-embed-text"},
                                    {"name": "qwen3.5:4b"},  # duplicate must be deduplicated
                                ]
                            }
                        ).encode("utf-8")
                    )
                return _FakeResponse(b'{"models":[]}')
            return _FakeResponse(b'{"done":true}')

        with (
            patch.object(urllib.request, "urlopen", side_effect=_fake_urlopen),
            patch.object(CatVtonLocal4GbEngine, "_probe_live_cuda_free_mb", side_effect=[1850, 3100]),
        ):
            released = CatVtonLocal4GbEngine._release_ollama_vram_if_needed(
                min_free_mb=2800,
                current_free_mb=1850,
            )

        assert released == ["qwen3.5:4b", "nomic-embed-text"]
        assert len(calls) == 4  # initial /api/ps + 2 evictions + post-eviction /api/ps poll
        assert calls[0][0] == "GET"
        assert calls[0][1] == "http://127.0.0.1:11434/api/ps"
        assert calls[0][2] == 1.5
        assert calls[1] == (
            "POST",
            "http://127.0.0.1:11434/api/generate",
            4.0,
            {"model": "qwen3.5:4b", "prompt": "", "keep_alive": 0},
        )
        assert calls[2] == (
            "POST",
            "http://127.0.0.1:11434/api/generate",
            4.0,
            {"model": "nomic-embed-text", "prompt": "", "keep_alive": 0},
        )
        assert calls[3][0] == "GET"
        assert calls[3][1] == "http://127.0.0.1:11434/api/ps"

    def test_ignores_offline_ollama_gracefully(self) -> None:
        with patch.object(
            urllib.request,
            "urlopen",
            side_effect=urllib.error.URLError("Connection refused"),
        ):
            released = CatVtonLocal4GbEngine._release_ollama_vram_if_needed(
                min_free_mb=3100,
                current_free_mb=1200,
            )
        assert released == []

