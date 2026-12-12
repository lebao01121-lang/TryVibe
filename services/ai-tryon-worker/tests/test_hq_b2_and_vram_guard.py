from __future__ import annotations

import io
import json
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock, patch

import cv2
import numpy as np
from PIL import Image

WORKER_ROOT = Path(__file__).resolve().parents[1]
if str(WORKER_ROOT) not in sys.path:
    sys.path.insert(0, str(WORKER_ROOT))

from app.catvton_engine import (
    CatVtonLocal4GbEngine,
    WorkerReadinessSnapshot,
    _harmonize_seam_luminance_lab,
    restore_face_and_upscale_clean_webp,
)
from app.config import DEFAULT_LOCAL_VTON_SEGFORMER_ONNX, WorkerSettings
from app.mask_generator import MaskGenerationResult, OfflineAgnosticMaskGenerator


class _FakeOrtInput:
    def __init__(self, name: str, shape: list[int]) -> None:
        self.name = name
        self.shape = shape


class _FakeOrtSession:
    def __init__(self, logits: np.ndarray, input_hw: tuple[int, int] = (64, 48)) -> None:
        self._logits = logits
        self._input_hw = input_hw
        self.run_count = 0

    def get_inputs(self) -> list[_FakeOrtInput]:
        return [_FakeOrtInput("pixel_values", [1, 3, self._input_hw[0], self._input_hw[1]])]

    def run(self, _outputs: Any, _feeds: dict[str, Any]) -> list[np.ndarray]:
        self.run_count += 1
        return [self._logits]


class _MockHttpResponse:
    def __init__(self, payload: dict[str, Any]) -> None:
        self._raw = json.dumps(payload).encode("utf-8")

    def read(self) -> bytes:
        return self._raw

    def __enter__(self) -> _MockHttpResponse:
        return self

    def __exit__(self, *_args: Any) -> None:
        return None


def _build_b2_atr18_logits(h: int = 128, w: int = 96) -> np.ndarray:
    """Create confident 18-class ATR logits with clear Hair(2), Face(11), Upper(4), Pants(6), Arms(14,15)."""
    pred = np.zeros((h, w), dtype=np.uint8)
    pred[8:20, 34:62] = 2       # Hair
    pred[18:34, 38:58] = 11     # Face
    pred[38:76, 28:68] = 4      # Upper-clothes
    pred[76:120, 32:64] = 6     # Pants
    pred[42:94, 14:26] = 14     # Left-arm
    pred[42:94, 70:82] = 15     # Right-arm

    logits = np.full((1, 18, h, w), -4.0, dtype=np.float32)
    for cls_id in np.unique(pred):
        logits[0, int(cls_id)][pred == cls_id] = 6.0
    return logits


def _build_b0_tryvibe8_logits(
    h: int = 128,
    w: int = 96,
    *,
    ao_dai_box: tuple[int, int, int, int] | None = None,
    outerwear_box: tuple[int, int, int, int] | None = None,
    bleed_over_b2_protected: bool = True,
) -> np.ndarray:
    """Create confident 8-class TryVibe-B0 logits (6=OUTERWEAR, 7=AO_DAI per label_map.json)."""
    pred = np.zeros((h, w), dtype=np.uint8)
    if ao_dai_box is not None:
        y0, y1, x0, x1 = ao_dai_box
        pred[y0:y1, x0:x1] = 7  # AO_DAI
        if bleed_over_b2_protected:
            # Deliberately bleed onto B2 Hair/Face/Left-arm to prove B2 boundary lock protects them!
            pred[8:34, 34:62] = 7
            pred[42:94, 14:26] = 7
    if outerwear_box is not None:
        y0, y1, x0, x1 = outerwear_box
        pred[y0:y1, x0:x1] = 6  # OUTERWEAR
        if bleed_over_b2_protected:
            pred[8:34, 34:62] = 6
            pred[42:94, 14:26] = 6

    logits = np.full((1, 8, h, w), -4.0, dtype=np.float32)
    for cls_id in np.unique(pred):
        logits[0, int(cls_id)][pred == cls_id] = 6.0
    return logits


class TestSegFormerB2DefaultAndPathResolution:
    def test_defaults_to_segformer_b2_and_falls_back_to_b0_when_b2_missing(self, tmp_path: Path) -> None:
        assert DEFAULT_LOCAL_VTON_SEGFORMER_ONNX.name == "segformer_b2_clothes.onnx"

        default_settings = WorkerSettings(
            _env_file=None,
            local_vton_models_dir=str(tmp_path / "models"),
            local_vton_tmp_dir=str(tmp_path / "tmp"),
        )
        assert Path(default_settings.local_vton_segformer_onnx).name == "segformer_b2_clothes.onnx"

        seg_dir = tmp_path / "segformer-clothes"
        seg_dir.mkdir(parents=True, exist_ok=True)
        b2_file = seg_dir / "segformer_b2_clothes.onnx"
        b0_file = seg_dir / "segformer_b0_clothes.onnx"

        # 1) Only B0 present -> automatic fallback to B0 even when configured for B2
        b0_file.write_bytes(b"mock-b0")
        gen_b2_cfg = OfflineAgnosticMaskGenerator(segformer_onnx_path=b2_file)
        assert gen_b2_cfg._resolve_active_onnx_path() == b0_file.resolve()

        cfg_fallback = WorkerSettings(
            _env_file=None,
            local_vton_models_dir=str(tmp_path / "models"),
            local_vton_tmp_dir=str(tmp_path / "tmp"),
            local_vton_segformer_onnx=str(b2_file),
        )
        assert cfg_fallback.resolved_segformer_onnx_path == b0_file.resolve()

        # 2) Both B2 and B0 present -> B2 takes priority even when configured with legacy B0 name
        b2_file.write_bytes(b"mock-b2")
        gen_b0_cfg = OfflineAgnosticMaskGenerator(segformer_onnx_path=b0_file)
        assert gen_b0_cfg._resolve_active_onnx_path() == b2_file.resolve()
        assert gen_b2_cfg._resolve_active_onnx_path() == b2_file.resolve()

        # 3) Custom pytest mock path MUST NOT be hijacked by sibling segformer_b2_clothes.onnx
        custom_mock = seg_dir / "custom_pytest_model.onnx"
        custom_mock.write_bytes(b"mock-custom")
        gen_custom = OfflineAgnosticMaskGenerator(segformer_onnx_path=custom_mock)
        assert gen_custom._resolve_active_onnx_path() == custom_mock.resolve()

        missing_custom = seg_dir / "nonexistent_custom.onnx"
        gen_missing_custom = OfflineAgnosticMaskGenerator(segformer_onnx_path=missing_custom)
        assert gen_missing_custom._resolve_active_onnx_path() is None


class TestDualSemanticFusionAndLifecycle:
    def test_b2_plus_aux_b0_fuses_ao_dai_and_outerwear_while_locking_b2_boundaries(
        self, tmp_path: Path
    ) -> None:
        seg_dir = tmp_path / "segformer-clothes"
        seg_dir.mkdir(parents=True, exist_ok=True)
        b2_path = seg_dir / "segformer_b2_clothes.onnx"
        b0_path = seg_dir / "segformer_b0_clothes.onnx"
        b2_path.write_bytes(b"b2")
        b0_path.write_bytes(b"b0")
        (seg_dir / "label_map.json").write_text(
            json.dumps(
                {
                    "label2id": {
                        "BACKGROUND": 0,
                        "FACE": 1,
                        "ARMS": 2,
                        "UPPER": 3,
                        "LOWER": 4,
                        "OVERALL": 5,
                        "OUTERWEAR": 6,
                        "AO_DAI": 7,
                    }
                }
            ),
            encoding="utf-8",
        )

        h, w = 256, 192
        rgb = np.full((h, w, 3), (235, 232, 226), dtype=np.uint8)

        b2_logits = _build_b2_atr18_logits(128, 96)
        # B0 detects extended flowing Ao Dai side panel (x=18..28, y=96..118) outside B2 pants/arms
        b0_aodai_logits = _build_b0_tryvibe8_logits(
            128, 96, ao_dai_box=(96, 118, 18, 32), bleed_over_b2_protected=True
        )
        # B0 detects extended outerwear coat hem below waist (x=34..62, y=78..108) where B2 only saw Pants (6)
        b0_outer_logits = _build_b0_tryvibe8_logits(
            128, 96, outerwear_box=(78, 108, 34, 62), bleed_over_b2_protected=True
        )

        # --- Case 1: overall fuses AO_DAI (class 7) while keeping B2 Hair/Face/Arms 100% locked ---
        gen = OfflineAgnosticMaskGenerator(segformer_onnx_path=b2_path, dilation_px=4)
        b2_sess = _FakeOrtSession(b2_logits, (128, 96))
        b0_sess = _FakeOrtSession(b0_aodai_logits, (128, 96))
        gen._ort_session = b2_sess
        gen._ort_active_path = b2_path.resolve()
        gen._ort_input_name = "pixel_values"
        gen._ort_input_hw = (128, 96)

        with patch.object(gen, "_ensure_aux_b0_ort_session", return_value=b0_sess):
            gen._ort_aux_b0_input_name = "pixel_values"
            gen._ort_aux_b0_input_hw = (128, 96)
            gen._ort_aux_b0_label_map = gen._load_aux_b0_fusion_classes(b0_path)

            res_overall = gen.generate(rgb, cloth_type="overall")
            assert res_overall.backend == "segformer_onnx"
            assert b0_sess.run_count == 1
            # Flowing Ao Dai side panel (scaled 2x -> y=194..234, x=38..62) was fused into mask!
            assert float(np.mean(res_overall.binary_mask[196:232, 40:60] > 0)) > 0.90
            # B2 Hair (y=16..40, x=68..124) & Face above chin (y=36..58, x=76..116) stay 100% protected (0 mask)!
            assert int(np.count_nonzero(res_overall.binary_mask[16:58, 76:116])) == 0
            assert float(res_overall.soft_mask[16:58, 76:116].max()) == 0.0
            # B2 Left-arm wrist/hand (y=172..186, x=28..52) stays 100% locked despite B0 bleed over Left-arm!
            assert int(np.count_nonzero(res_overall.binary_mask[172:186, 28:52])) == 0

            # upper MUST NOT invoke aux B0 session!
            prev_runs = b0_sess.run_count
            gen.generate(rgb, cloth_type="upper")
            assert b0_sess.run_count == prev_runs

        # --- Case 2: outerwear fuses OUTERWEAR (class 6) while keeping B2 Hair/Face/Arms locked ---
        b0_outer_sess = _FakeOrtSession(b0_outer_logits, (128, 96))
        with patch.object(gen, "_ensure_aux_b0_ort_session", return_value=b0_outer_sess):
            gen._ort_aux_b0_input_name = "pixel_values"
            gen._ort_aux_b0_input_hw = (128, 96)
            res_outer = gen.generate(rgb, cloth_type="outerwear")
            assert b0_outer_sess.run_count == 1
            # Extended outerwear hem below waist (scaled 2x -> y=160..212, x=72..120) was fused from B0!
            assert float(np.mean(res_outer.binary_mask[160:212, 72:120] > 0)) > 0.90
            # B2 Hair/Face above chin & Left-arm wrist stay 100% protected despite B0 bleed!
            assert int(np.count_nonzero(res_outer.binary_mask[16:58, 76:116])) == 0
            assert int(np.count_nonzero(res_outer.binary_mask[172:186, 28:52])) == 0

        # --- Case 3: unload() & maybe_unload_if_idle() release BOTH primary and aux B0 sessions ---
        gen._ort_aux_b0_session = b0_outer_sess
        gen._last_used_at = time.monotonic() - 400.0
        assert gen.session_loaded is True
        assert gen.maybe_unload_if_idle(idle_seconds=60.0) is True
        assert gen._ort_session is None
        assert gen._ort_aux_b0_session is None
        assert gen.session_loaded is False

        # Even if ONLY aux session were loaded, unload() must release it cleanly
        gen._ort_aux_b0_session = b0_outer_sess
        assert gen.session_loaded is True
        assert gen.unload() is True
        assert gen._ort_aux_b0_session is None
        assert gen.session_loaded is False


class TestEdgeAwareAlphaRefinement:
    def test_refine_edge_aware_soft_alpha_reduces_halo_fast_and_preserves_hard_locks(self) -> None:
        h, w = 256, 256
        # Left half: dark hair (24, 20, 18); Right half: bright cream garment (234, 228, 220)
        rgb = np.zeros((h, w, 3), dtype=np.uint8)
        rgb[:, :128] = (24, 20, 18)
        rgb[:, 128:] = (234, 228, 220)

        binary = np.zeros((h, w), dtype=np.uint8)
        binary[:, 128:] = 255
        raw_feather = cv2.GaussianBlur(binary.astype(np.float32) / 255.0, (0, 0), sigmaX=2.5, sigmaY=2.5)

        # Warm up OpenCV thread pool once before measuring steady-state latency
        OfflineAgnosticMaskGenerator._refine_edge_aware_soft_alpha(rgb, raw_feather)
        t0 = time.perf_counter()
        refined = OfflineAgnosticMaskGenerator._refine_edge_aware_soft_alpha(rgb, raw_feather)
        elapsed_ms = (time.perf_counter() - t0) * 1000.0

        assert refined.dtype == np.float32
        assert refined.shape == (h, w)
        assert float(refined.min()) >= 0.0 and float(refined.max()) <= 1.0
        assert elapsed_ms < 25.0, f"Edge-aware alpha refinement too slow: {elapsed_ms:.2f}ms"

        # Pixels immediately on dark hair side (x=125..127) must shed bleed halo (lower alpha than raw)
        hair_bleed_raw = float(raw_feather[:, 125:128].mean())
        hair_bleed_ref = float(refined[:, 125:128].mean())
        assert hair_bleed_ref < hair_bleed_raw * 0.65, (
            f"Expected edge-aware bilateral filter to reduce hair halo: raw={hair_bleed_raw:.3f}, ref={hair_bleed_ref:.3f}"
        )

        # Pixels immediately inside bright garment (x=128..130) must snap tighter toward 1.0
        garment_edge_raw = float(raw_feather[:, 128:131].mean())
        garment_edge_ref = float(refined[:, 128:131].mean())
        assert garment_edge_ref > garment_edge_raw + 0.08

        # Exterior (feather <= 0.02) & interior (feather >= 0.98) remain untouched (clipped to [0, 1])
        clipped_raw = np.clip(raw_feather, 0.0, 1.0)
        assert np.array_equal(refined[:, :100], clipped_raw[:, :100])
        assert np.array_equal(refined[:, 160:], clipped_raw[:, 160:])


class TestSeamLuminanceHarmonizationAndHighlightGuard:
    def test_seam_lab_harmonization_adjusts_only_clamped_L_and_preserves_AB(self) -> None:
        h, w = 128, 128
        # Build realistic alpha mask: unmasked neck (top), seam band (mid), full garment (bottom)
        alpha_2d = np.zeros((h, w), dtype=np.float32)
        alpha_2d[40:64, :] = np.linspace(0.08, 0.85, 24, dtype=np.float32)[:, None]
        alpha_2d[64:, :] = 1.0

        # Vibrant burgundy garment (172, 34, 58) vs darker neck (52, 46, 42) -> huge L gap (> 40)
        synth_hd = np.full((h, w, 3), (172.0, 34.0, 58.0), dtype=np.float32)
        orig_hd = np.full((h, w, 3), (52.0, 46.0, 42.0), dtype=np.float32)

        harmonized = _harmonize_seam_luminance_lab(synth_hd, orig_hd, alpha_2d)

        # Outside seam band (top <= 0.08 & bottom >= 0.85) MUST be bit-exact untouched!
        assert np.array_equal(harmonized[:38, :], synth_hd[:38, :])
        assert np.array_equal(harmonized[66:, :], synth_hd[66:, :])

        # Inside seam band center (alpha ~ 0.45): L shifts downward toward orig, strictly clamped <= 6.0!
        before_lab = cv2.cvtColor(synth_hd.astype(np.uint8), cv2.COLOR_RGB2LAB).astype(np.float32)
        after_lab = cv2.cvtColor(np.clip(harmonized, 0, 255).astype(np.uint8), cv2.COLOR_RGB2LAB).astype(np.float32)
        seam_mid = slice(48, 56)
        delta_l = after_lab[seam_mid, :, 0] - before_lab[seam_mid, :, 0]
        delta_a = np.abs(after_lab[seam_mid, :, 1] - before_lab[seam_mid, :, 1])
        delta_b = np.abs(after_lab[seam_mid, :, 2] - before_lab[seam_mid, :, 2])

        assert float(delta_l.mean()) < -2.5, f"Expected seam L harmonization downward, got {delta_l.mean():.2f}"
        assert float(np.max(np.abs(delta_l))) <= 7.0, f"LAB L shift exceeded [-6, +6] clamp: {np.max(np.abs(delta_l))}"
        # LAB A and B channels preserved (only 8-bit RGB roundtrip tolerance <= 2.0)
        assert float(delta_a.max()) <= 2.0, f"LAB A drifted by {delta_a.max()}"
        assert float(delta_b.max()) <= 2.0, f"LAB B drifted by {delta_b.max()}"

    def test_unsharp_mask_protects_bright_silk_highlights_above_L_242(self) -> None:
        h, w = 256, 256
        # Create bright white/cream silk stripes (L > 242: 245 vs 253) on left, mid-tone fabric stripes on right
        synth_arr = np.full((h, w, 3), (246, 245, 244), dtype=np.uint8)
        synth_arr[:, 40:110:4] = (252, 251, 250)  # Bright white silk highlight pleats (L > 242)
        synth_arr[:, 140:220] = (120, 95, 88)     # Mid-tone fabric base (L ~ 110)
        synth_arr[:, 140:220:4] = (146, 118, 110) # Mid-tone fabric weave contrast

        soft = np.zeros((h, w), dtype=np.float32)
        soft[20:236, 20:236] = 1.0
        binary = np.where(soft > 0.5, 255, 0).astype(np.uint8)
        mask_res = MaskGenerationResult(
            binary_mask=binary,
            soft_mask=soft,
            face_protect_mask=np.zeros((h, w), dtype=np.uint8),
            mask_pil=Image.fromarray(binary, mode="L"),
            backend="segformer_onnx",
            cloth_type="upper",
            masked_ratio=0.71,
            face_protected_pixels=0,
        )

        orig_hd = Image.new("RGB", (w, h), (180, 175, 170))
        synth_img = Image.fromarray(synth_arr, mode="RGB")

        webp_bytes = restore_face_and_upscale_clean_webp(
            orig_person_infer_rgb=synth_img,
            orig_person_hd_rgb=orig_hd,
            synthesized_infer_rgb=synth_img,
            mask_result=mask_res,
            output_size=(w, h),
            webp_quality=100,
        )
        with Image.open(io.BytesIO(webp_bytes)) as out_img:
            out_arr = np.asarray(out_img.convert("RGB"), dtype=np.uint8)

        # Bright silk highlights (L > 242) MUST NOT blow out to pure 255!
        silk_region = out_arr[60:200, 40:110]
        assert int(silk_region.max()) < 255, f"Bright silk highlight clipped to 255! max={silk_region.max()}"

        # Mid-tone fabric stripes inside alpha > 0.52 MUST retain / boost weave contrast
        mid_region_out = out_arr[60:200, 145:215].astype(np.float32)
        mid_region_in = synth_arr[60:200, 145:215].astype(np.float32)
        assert float(mid_region_out[:, :, 0].std()) >= float(mid_region_in[:, :, 0].std()) * 1.05


class TestOllamaVramHandoff:
    def test_release_ollama_vram_unloads_resident_models_and_handles_offline_gracefully(self) -> None:
        recorded_requests: list[tuple[str, str, float, dict[str, Any] | None]] = []
        ps_calls = {"n": 0}

        def _fake_urlopen(req: urllib.request.Request, timeout: float = 0.0) -> _MockHttpResponse:
            url = req.full_url
            method = req.get_method()
            body = json.loads(req.data.decode("utf-8")) if req.data else None
            recorded_requests.append((method, url, timeout, body))
            if url.endswith("/api/ps"):
                ps_calls["n"] += 1
                if ps_calls["n"] == 1:
                    return _MockHttpResponse(
                        {
                            "models": [
                                {"name": "qwen3.5:4b", "size_vram": 3100_000_000},
                                {"name": "nomic-embed-text", "size_vram": 280_000_000},
                            ]
                        }
                    )
                return _MockHttpResponse({"models": []})
            return _MockHttpResponse({"done": True})

        with (
            patch("app.catvton_engine.urllib.request.urlopen", side_effect=_fake_urlopen),
            patch.object(CatVtonLocal4GbEngine, "_probe_live_cuda_free_mb", side_effect=[1500, 3150]),
        ):
            released = CatVtonLocal4GbEngine._release_ollama_vram_if_needed(min_free_mb=2800)

        assert released == ["qwen3.5:4b", "nomic-embed-text"]
        assert recorded_requests[0] == ("GET", "http://127.0.0.1:11434/api/ps", 1.5, None)
        assert recorded_requests[1] == (
            "POST",
            "http://127.0.0.1:11434/api/generate",
            4.0,
            {"model": "qwen3.5:4b", "prompt": "", "keep_alive": 0},
        )
        assert recorded_requests[2] == (
            "POST",
            "http://127.0.0.1:11434/api/generate",
            4.0,
            {"model": "nomic-embed-text", "prompt": "", "keep_alive": 0},
        )
        assert recorded_requests[3] == ("GET", "http://127.0.0.1:11434/api/ps", 1.5, None)

        # Offline / connection refused Ollama MUST be silently ignored (never raise!)
        with patch(
            "app.catvton_engine.urllib.request.urlopen",
            side_effect=urllib.error.URLError("Connection refused"),
        ):
            assert CatVtonLocal4GbEngine._release_ollama_vram_if_needed() == []

    def test_synthesize_sync_unconditionally_triggers_ollama_handoff_before_cuda_staging(
        self, tmp_path: Path
    ) -> None:
        settings = WorkerSettings(
            _env_file=None,
            local_vton_models_dir=str(tmp_path / "models"),
            local_vton_tmp_dir=str(tmp_path / "tmp"),
            local_vton_segformer_onnx=str(tmp_path / "models" / "segformer-clothes" / "segformer_b2_clothes.onnx"),
        )
        engine = CatVtonLocal4GbEngine(settings=settings)

        buf = io.BytesIO()
        Image.new("RGB", (256, 340), (180, 160, 140)).save(buf, format="PNG")
        sample_png = buf.getvalue()

        low_vram_snap = WorkerReadinessSnapshot(
            ok=True,
            mode="SELF_HOSTED_OFFLINE",
            gpu_name="NVIDIA GeForce RTX 3050 Ti Laptop GPU",
            vram_total_mb=4096,
            vram_free_mb=1450,
            cuda_available=True,
            weights_ready=True,
            pipeline_loaded=False,
            lora_loaded=False,
            segformer_onnx_ready=False,
            infer_resolution="512x680 -> 768x1024",
            idle_unload_seconds=300,
        )
        plenty_vram_snap = WorkerReadinessSnapshot(**{**low_vram_snap.__dict__, "vram_free_mb": 3600})

        class _SentinelStop(RuntimeError):
            pass

        # 1) When vram_free_mb < 2800 -> MUST call _release_ollama_vram_if_needed before _ensure_pipeline_loaded!
        release_mock = MagicMock(return_value=["qwen3.5:4b"])
        with (
            patch.object(engine, "inspect_readiness", return_value=low_vram_snap),
            patch.object(engine, "_release_ollama_vram_if_needed", release_mock),
            patch.object(engine, "_ensure_pipeline_loaded", side_effect=_SentinelStop("stop-before-cuda")),
        ):
            try:
                engine._synthesize_sync(person_bytes=sample_png, garment_bytes=sample_png, cloth_type="upper")
            except _SentinelStop:
                pass
        assert release_mock.call_count == 1

        # 2) Even when stale pre-mask vram_free_mb == 3600 -> STILL checks Ollama /api/ps unconditionally!
        release_mock_uncond = MagicMock(return_value=[])
        with (
            patch.object(engine, "inspect_readiness", return_value=plenty_vram_snap),
            patch.object(engine, "_release_ollama_vram_if_needed", release_mock_uncond),
            patch.object(engine, "_ensure_pipeline_loaded", side_effect=_SentinelStop("stop-before-cuda")),
        ):
            try:
                engine._synthesize_sync(person_bytes=sample_png, garment_bytes=sample_png, cloth_type="upper")
            except _SentinelStop:
                pass
        assert release_mock_uncond.call_count == 1
