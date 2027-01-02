from __future__ import annotations

import base64
import io
import os
import sys
from pathlib import Path
from types import SimpleNamespace
from typing import Any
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
    ENGINE_NAME,
    MPS_DEFAULT_FAST_STEPS,
    MPS_DEFAULT_HD_STEPS,
    CatVtonLocal4GbEngine,
    SynthesisOutput,
    WorkerReadinessSnapshot,
    _resolve_upscaler_ort_providers,
)
from app.config import WorkerSettings, configure_safe_cuda_alloc_conf
from app.main import WORKER_SECRET_HEADER, create_worker_app, resolve_quality_steps
from app.mask_generator import OfflineAgnosticMaskGenerator
from app.motion_reel_engine import (
    MAX_MOTION_FPS,
    MAX_MOTION_FRAMES,
    VALID_MOTION_PRESETS,
    MotionReelEngine,
    _resolve_depth_ort_providers,
    normalize_motion_preset,
)


def _make_portrait_rgb(width: int = 384, height: int = 512) -> np.ndarray:
    arr = np.full((height, width, 3), (236, 231, 222), dtype=np.uint8)
    cx = width // 2
    cv2.ellipse(arr, (cx, int(height * 0.11)), (int(width * 0.085), int(height * 0.055)), 0, 180, 360, (38, 30, 26), -1)
    cv2.ellipse(arr, (cx, int(height * 0.16)), (int(width * 0.078), int(height * 0.072)), 0, 0, 360, (218, 176, 148), -1)
    cv2.rectangle(arr, (cx - 18, int(height * 0.22)), (cx + 18, int(height * 0.27)), (212, 170, 144), -1)
    cv2.rectangle(arr, (int(width * 0.27), int(height * 0.27)), (int(width * 0.73), int(height * 0.63)), (158, 48, 66), -1)
    cv2.rectangle(arr, (int(width * 0.31), int(height * 0.63)), (int(width * 0.69), int(height * 0.96)), (54, 58, 66), -1)
    return arr


def _encode_png(arr: np.ndarray) -> bytes:
    buf = io.BytesIO()
    Image.fromarray(arr, mode="RGB").save(buf, format="PNG")
    return buf.getvalue()


def _make_settings(tmp_path: Path, **overrides: Any) -> WorkerSettings:
    models_dir = tmp_path / "ai-models"
    models_dir.mkdir(parents=True, exist_ok=True)
    tmp_dir = tmp_path / "tmp"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    params: dict[str, Any] = {
        "_env_file": None,
        "local_vton_worker_secret": "test-mps-secret-2026",
        "local_vton_models_dir": str(models_dir),
        "local_vton_tmp_dir": str(tmp_dir),
        "local_vton_segformer_onnx": str(models_dir / "segformer-clothes" / "segformer_b2_clothes.onnx"),
        "local_vton_prewarm_on_startup": False,
    }
    params.update(overrides)
    return WorkerSettings(**params)


def _create_mock_weights(models_dir: Path) -> None:
    sd15 = models_dir / "sd15-inpainting"
    (sd15 / "unet").mkdir(parents=True, exist_ok=True)
    (sd15 / "vae").mkdir(parents=True, exist_ok=True)
    (sd15 / "model_index.json").write_text("{}", encoding="utf-8")
    cat_dir = models_dir / "catvton-attn"
    cat_dir.mkdir(parents=True, exist_ok=True)
    (cat_dir / "model.safetensors").write_bytes(b"placeholder")


def _mps_ready_snapshot(vram_total_mb: int = 4096) -> WorkerReadinessSnapshot:
    return WorkerReadinessSnapshot(
        ok=True,
        mode="SELF_HOSTED_OFFLINE",
        gpu_name="Apple Silicon MPS (arm64 Unified Memory)",
        vram_total_mb=vram_total_mb,
        vram_free_mb=vram_total_mb,
        cuda_available=False,
        mps_available=True,
        device_backend="mps",
        weights_ready=True,
        pipeline_loaded=False,
        lora_loaded=False,
        segformer_onnx_ready=False,
        infer_resolution="512x680 -> 768x1024",
        idle_unload_seconds=90,
    )


class TestDarwinConfigAndMpsDetection:
    def test_darwin_skips_cuda_alloc_conf_and_sets_mps_fallback(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.delenv("PYTORCH_CUDA_ALLOC_CONF", raising=False)
        monkeypatch.delenv("PYTORCH_ENABLE_MPS_FALLBACK", raising=False)

        res = configure_safe_cuda_alloc_conf(platform="darwin")
        assert res is None
        assert "PYTORCH_CUDA_ALLOC_CONF" not in os.environ
        assert os.environ.get("PYTORCH_ENABLE_MPS_FALLBACK") == "1"

    def test_worker_settings_mps_defaults_and_overrides(self, tmp_path: Path) -> None:
        cfg = _make_settings(tmp_path)
        assert cfg.local_vton_device == "auto"
        assert cfg.local_vton_mps_vae_fp32 is True

        cfg_custom = _make_settings(
            tmp_path,
            local_vton_device="mps",
            local_vton_mps_vae_fp32=False,
            local_vton_motion_reel_fps=30,
        )
        assert cfg_custom.local_vton_device == "mps"
        assert cfg_custom.local_vton_mps_vae_fp32 is False
        assert cfg_custom.local_vton_motion_reel_fps == 30

    def test_probe_accelerator_device_cuda_priority_mps_fallback_and_readiness_dict(
        self, tmp_path: Path
    ) -> None:
        settings = _make_settings(tmp_path)
        _create_mock_weights(Path(settings.local_vton_models_dir))
        engine = CatVtonLocal4GbEngine(settings=settings)

        # 1) CUDA unavailable + MPS available -> deviceBackend="mps", weightsReady=True
        with (
            patch.object(
                CatVtonLocal4GbEngine,
                "_probe_cuda_device",
                return_value=(False, "CPU (CUDA device unavailable)", 0, 0),
            ),
            patch.object(
                CatVtonLocal4GbEngine,
                "_probe_mps_device",
                return_value=(True, "Apple Silicon MPS (arm64 Unified Memory)", 4096, 3800),
            ),
        ):
            snap = engine.inspect_readiness()
            assert snap.cuda_available is False
            assert snap.mps_available is True
            assert snap.device_backend == "mps"
            assert snap.gpu_name == "Apple Silicon MPS (arm64 Unified Memory)"
            assert snap.vram_total_mb == 4096
            assert snap.vram_free_mb == 3800
            assert snap.weights_ready is True

            as_dict = snap.to_dict()
            assert as_dict == snap.to_health_dict()
            assert as_dict["cudaAvailable"] is False
            assert as_dict["mpsAvailable"] is True
            assert as_dict["deviceBackend"] == "mps"
            assert as_dict["vramTotalMb"] == 4096
            assert as_dict["vramFreeMb"] == 3800
            assert as_dict["weightsReady"] is True

        # 2) CUDA available takes priority over MPS when preferred="auto"
        with (
            patch.object(
                CatVtonLocal4GbEngine,
                "_probe_cuda_device",
                return_value=(True, "NVIDIA RTX 3050 Ti", 4096, 3600),
            ),
            patch.object(
                CatVtonLocal4GbEngine,
                "_probe_mps_device",
                return_value=(True, "Apple Silicon MPS (arm64 Unified Memory)", 4096, 4096),
            ),
        ):
            cuda_ok, mps_ok, backend, name, total_mb, _ = CatVtonLocal4GbEngine._probe_accelerator_device("auto")
            assert (cuda_ok, mps_ok, backend, name, total_mb) == (
                True,
                False,
                "cuda",
                "NVIDIA RTX 3050 Ti",
                4096,
            )

        # 3) LOCAL_VTON_DEVICE=cpu forces CPU cleanly
        cuda_ok, mps_ok, backend, _, _, _ = CatVtonLocal4GbEngine._probe_accelerator_device("cpu")
        assert (cuda_ok, mps_ok, backend) == (False, False, "cpu")


class TestMpsFp32VaeFp16UnetStagingOllamaAndSteps:
    def test_mps_synthesis_uses_fp32_vae_fp16_unet_no_channels_last_ollama_eviction_and_nan_retry(
        self, tmp_path: Path
    ) -> None:
        import torch

        settings = _make_settings(
            tmp_path,
            local_vton_infer_width=256,
            local_vton_infer_height=256,
            local_vton_output_width=256,
            local_vton_output_height=256,
            local_vton_high_detail_latent=False,
            local_vton_mps_vae_fp32=True,
            ollama_base_url="http://127.0.0.1:11434",
        )
        engine = CatVtonLocal4GbEngine(settings=settings)
        sample_png = _encode_png(_make_portrait_rgb(256, 256))

        trace: dict[str, Any] = {
            "vae_to": [],
            "unet_to": [],
            "vae_encode_dtypes": [],
            "vae_decode_dtypes": [],
            "unet_dtypes": [],
            "unet_steps": 0,
            "empty_cache_calls": 0,
            "decode_calls": 0,
        }

        class _FakeLatentDist:
            def __init__(self, t: Any) -> None:
                self._t = t

            def mode(self) -> Any:
                return self._t

        class _FakeMpsVae:
            config = SimpleNamespace(scaling_factor=0.18215)

            def to(self, *args: Any, **kwargs: Any) -> _FakeMpsVae:
                trace["vae_to"].append((args, dict(kwargs)))
                return self

            def encode(self, x: Any) -> Any:
                trace["vae_encode_dtypes"].append(x.dtype)
                b, _c, h, w = x.shape
                return SimpleNamespace(
                    latent_dist=_FakeLatentDist(
                        torch.zeros((b, 4, max(2, h // 8), max(2, w // 8)), dtype=x.dtype)
                    )
                )

            def decode(self, z: Any, return_dict: bool = True) -> tuple[Any]:
                _ = return_dict
                trace["decode_calls"] += 1
                trace["vae_decode_dtypes"].append((str(z.device), z.dtype))
                b, _c, h, w = z.shape
                # First decode emits NaN to verify automatic float32 CPU retry guard!
                if trace["decode_calls"] == 1:
                    return (torch.full((b, 3, h * 8, w * 8), float("nan"), dtype=torch.float32),)
                return (torch.full((b, 3, h * 8, w * 8), 0.25, dtype=torch.float32),)

        class _FakeMpsUnet:
            def to(self, *args: Any, **kwargs: Any) -> _FakeMpsUnet:
                trace["unet_to"].append((args, dict(kwargs)))
                return self

            def __call__(
                self,
                sample: Any,
                timestep: Any,
                encoder_hidden_states: Any = None,
                return_dict: bool = True,
            ) -> tuple[Any]:
                _ = timestep, encoder_hidden_states, return_dict
                trace["unet_steps"] += 1
                trace["unet_dtypes"].append(sample.dtype)
                return (
                    torch.zeros(
                        (sample.shape[0], 4, sample.shape[2], sample.shape[3]),
                        dtype=sample.dtype,
                    ),
                )

        class _FakeScheduler:
            init_noise_sigma = 1.0

            def __init__(self) -> None:
                self.timesteps: list[int] = []

            def set_timesteps(self, steps: int, device: Any = None) -> None:
                _ = device
                self.timesteps = list(range(steps, 0, -1))

            def scale_model_input(self, sample: Any, timestep: Any) -> Any:
                _ = timestep
                return sample

            def step(self, model_output: Any, timestep: Any, sample: Any, return_dict: bool = True) -> tuple[Any]:
                _ = model_output, timestep, return_dict
                return (sample,)

        fake_pipe = SimpleNamespace(
            vae=_FakeMpsVae(),
            unet=_FakeMpsUnet(),
            scheduler=_FakeScheduler(),
            text_encoder=None,
        )

        # Redirect `device=mps` onto CPU tensors while keeping exact requested dtypes (fp16 UNet / fp32 VAE)!
        real_tensor_to = torch.Tensor.to

        def _mps_sim_to(self_t: Any, *args: Any, **kwargs: Any) -> Any:
            new_kwargs = dict(kwargs)
            if "device" in new_kwargs and str(new_kwargs["device"]).startswith("mps"):
                new_kwargs["device"] = torch.device("cpu")
            new_args = tuple(
                torch.device("cpu") if str(a).startswith("mps") else a
                for a in args
            )
            return real_tensor_to(self_t, *new_args, **new_kwargs)

        release_ollama_mock = MagicMock(return_value=["qwen3.5:4b"])

        def _count_empty_cache() -> None:
            trace["empty_cache_calls"] += 1

        fake_mps_mod = SimpleNamespace(
            empty_cache=_count_empty_cache,
            current_allocated_memory=lambda: 2150 * 1024 * 1024,
            driver_allocated_memory=lambda: 2480 * 1024 * 1024,
            recommended_max_memory=lambda: 10922 * 1024 * 1024,
        )

        with (
            patch.object(engine, "inspect_readiness", return_value=_mps_ready_snapshot(4096)),
            patch.object(engine, "_resolve_torch_device", return_value=torch.device("mps")),
            patch.object(engine, "_release_ollama_vram_if_needed", release_ollama_mock),
            patch.object(engine, "_ensure_pipeline_loaded", return_value=fake_pipe),
            patch.object(torch, "mps", fake_mps_mod, create=True),
            patch.object(torch.Tensor, "to", _mps_sim_to),
        ):
            out = engine._synthesize_sync(
                person_bytes=sample_png,
                garment_bytes=sample_png,
                cloth_type="upper",
                steps=None,
                quality_mode="fast",  # On MPS -> defaults to 10 steps!
                guidance_scale=3.0,
                job_id="job-mps-unit-01",
            )

        # 1) Cooperative Ollama eviction MUST run on MPS before staging!
        release_ollama_mock.assert_called_once_with(ollama_base_url="http://127.0.0.1:11434")

        # 2) VAE staged strictly in float32 on MPS, UNet staged strictly in float16 WITHOUT channels_last!
        assert any(
            str(kw.get("device")) == "mps" and kw.get("dtype") == torch.float32
            for _a, kw in trace["vae_to"]
        )
        assert all(dt == torch.float32 for dt in trace["vae_encode_dtypes"])
        assert any(
            str(kw.get("device")) == "mps" and kw.get("dtype") == torch.float16
            for _a, kw in trace["unet_to"]
        )
        assert all("memory_format" not in kw for _a, kw in trace["unet_to"])
        assert all(dt == torch.float16 for dt in trace["unet_dtypes"])

        # 3) MPS fast default = 8 steps * 2 CFG passes = 16 UNet calls!
        assert trace["unet_steps"] == MPS_DEFAULT_FAST_STEPS * 2 == 16

        # 4) Explicit CPU offload in finally & torch.mps.empty_cache() called between stages + finally!
        assert trace["unet_to"][-1][0] == ("cpu",)
        assert trace["vae_to"][-1][0] == ("cpu",)
        assert trace["empty_cache_calls"] >= 3

        # 5) Non-finite VAE output triggered CPU float32 retry cleanly (2 total decode calls)
        assert trace["decode_calls"] == 2
        assert trace["vae_decode_dtypes"][1] == ("cpu", torch.float32)

        # 6) Peak MPS memory measured accurately via current_allocated_memory()
        assert out.vram_peak_mb == 2150
        assert out.vram_reserved_peak_mb == 2480
        assert out.webp_bytes[:4] == b"RIFF" and out.webp_bytes[8:12] == b"WEBP"

    def test_mps_step_defaults_and_coreml_ort_provider_selection(self, tmp_path: Path) -> None:
        settings = _make_settings(tmp_path)
        engine = CatVtonLocal4GbEngine(settings=settings)

        # MPS defaults: fast=8, hd=16, unspecified=16; explicit wins
        assert engine._resolve_effective_steps(device_type="mps", steps=None, quality_mode="fast") == 8
        assert engine._resolve_effective_steps(device_type="mps", steps=None, quality_mode="hd") == 16
        assert engine._resolve_effective_steps(device_type="mps", steps=None, quality_mode=None) == 16
        assert engine._resolve_effective_steps(device_type="mps", steps=7, quality_mode="fast") == 7

        # CUDA defaults: fast=8, hd=20, unspecified=20
        assert engine._resolve_effective_steps(device_type="cuda", steps=None, quality_mode="fast") == 8
        assert engine._resolve_effective_steps(device_type="cuda", steps=None, quality_mode="hd") == 20
        assert engine._resolve_effective_steps(device_type="cuda", steps=None, quality_mode=None) == 20

        # HTTP resolve_quality_steps with device_backend="mps" vs None
        assert resolve_quality_steps(settings, quality_mode="fast", explicit_steps=None, device_backend="mps") == (8, 8)
        assert resolve_quality_steps(settings, quality_mode="hd", explicit_steps=None, device_backend="mps") == (16, 16)
        assert resolve_quality_steps(settings, quality_mode=None, explicit_steps=None, device_backend="mps") == (None, 16)
        assert resolve_quality_steps(settings, quality_mode="fast", explicit_steps=None, device_backend="cuda") == (8, 8)
        assert resolve_quality_steps(settings, quality_mode="hd", explicit_steps=None, device_backend="cuda") == (20, 20)

        # CoreML ORT provider preference on darwin when CoreMLExecutionProvider is available
        fake_ort_coreml = SimpleNamespace(
            get_available_providers=lambda: ["CoreMLExecutionProvider", "CPUExecutionProvider"]
        )
        fake_ort_cpu_only = SimpleNamespace(
            get_available_providers=lambda: ["CPUExecutionProvider"]
        )
        with patch("app.catvton_engine.sys.platform", "darwin"):
            assert _resolve_upscaler_ort_providers(fake_ort_coreml) == [
                "CoreMLExecutionProvider",
                "CPUExecutionProvider",
            ]
            assert _resolve_upscaler_ort_providers(fake_ort_cpu_only) == ["CPUExecutionProvider"]
        with patch("app.motion_reel_engine.sys.platform", "darwin"):
            assert _resolve_depth_ort_providers(fake_ort_coreml) == [
                "CoreMLExecutionProvider",
                "CPUExecutionProvider",
            ]
            assert _resolve_depth_ort_providers(fake_ort_cpu_only) == ["CPUExecutionProvider"]


class TestDepthOrbit30FpsAndDepthMapEndpoint:
    def test_depth_orbit_preset_and_30fps_animated_webp(self) -> None:
        assert MAX_MOTION_FPS == 30
        assert MAX_MOTION_FRAMES == 96
        assert "depth_orbit" in VALID_MOTION_PRESETS
        assert normalize_motion_preset("depth_orbit") == "depth_orbit"
        assert normalize_motion_preset("3d-orbit") == "depth_orbit"

        portrait_png = _encode_png(_make_portrait_rgb(256, 340))
        mask_gen = OfflineAgnosticMaskGenerator(segformer_onnx_path=None)
        motion_engine = MotionReelEngine(mask_generator=mask_gen, depth_onnx_path=None)

        out = motion_engine.generate_motion_reel(
            portrait_png,
            cloth_type="upper",
            preset="depth_orbit",
            duration_seconds=3.0,
            fps=30,
            output_format="webp",
        )
        assert out.preset == "depth_orbit"
        assert out.fps == 30
        assert out.frame_count == 90  # 30 FPS * 3.0s = 90 <= MAX_MOTION_FRAMES (96)
        assert out.zero_pii_ram_only is True
        assert out.webp_bytes[:4] == b"RIFF"
        assert out.webp_bytes[8:16] == b"WEBPVP8X"
        assert b"ANIM" in out.webp_bytes[:256]

        with Image.open(io.BytesIO(out.webp_bytes)) as anim:
            assert anim.n_frames == 90
            anim.seek(22)
            frame_arr = np.asarray(anim.convert("RGB"), dtype=np.uint8)
            # Zero black borders on 15-degree 3D orbit
            assert float(frame_arr[0, :, :].mean()) > 120.0
            assert float(frame_arr[:, 0, :].mean()) > 120.0
            assert float(frame_arr[:, -1, :].mean()) > 120.0

    def test_depth_map_http_endpoint_auth_validation_and_contract(self, tmp_path: Path) -> None:
        settings = _make_settings(tmp_path)
        app = create_worker_app(settings=settings)
        headers = {WORKER_SECRET_HEADER: settings.local_vton_worker_secret}
        portrait_png = _encode_png(_make_portrait_rgb(384, 512))
        portrait_data_url = f"data:image/png;base64,{base64.b64encode(portrait_png).decode('ascii')}"

        before_files = list(tmp_path.rglob("*"))
        with TestClient(app) as client:
            # 1) Missing secret -> 401
            r_unauth = client.post("/v1/tryon/depth-map", json={"imageBase64": portrait_data_url})
            assert r_unauth.status_code == 401
            assert r_unauth.json()["code"] == "INVALID_WORKER_SECRET"

            # 2) Invalid magic bytes -> 400
            bad_b64 = base64.b64encode(b"<html>fake image payload</html>").decode("ascii")
            r_bad = client.post(
                "/v1/tryon/depth-map",
                headers=headers,
                json={"imageBase64": bad_b64, "clothType": "upper"},
            )
            assert r_bad.status_code == 400
            assert r_bad.json()["code"] == "INVALID_IMAGE_MAGIC_BYTES"

            # 3) Valid request -> 200 with exact locked contract & valid grayscale PNG masks
            r_ok = client.post(
                "/v1/tryon/depth-map",
                headers=headers,
                json={"imageBase64": portrait_data_url, "clothType": "upper"},
            )
            assert r_ok.status_code == 200
            body = r_ok.json()
            assert body["ok"] is True
            assert body["width"] == 384
            assert body["height"] == 512
            assert body["depthBackend"] in ("depth_anything_v2_onnx", "segformer_silhouette_2_5d")
            assert isinstance(body["latencyMs"], int) and body["latencyMs"] >= 1
            assert body["zeroPiiRamOnly"] is True

            for field_name in ("depthMapDataUrl", "clothMaskDataUrl", "personMaskDataUrl"):
                val = body[field_name]
                assert isinstance(val, str) and val.startswith("data:image/png;base64,")
                png_raw = base64.b64decode(val.split(",", 1)[1])
                assert png_raw[:8] == b"\x89PNG\r\n\x1a\n"
                with Image.open(io.BytesIO(png_raw)) as im:
                    assert im.mode == "L"
                    assert im.size == (384, 512)
                    assert len(im.getexif()) == 0

            # Depth map has real non-flat variance
            depth_png = base64.b64decode(body["depthMapDataUrl"].split(",", 1)[1])
            with Image.open(io.BytesIO(depth_png)) as d_im:
                d_arr = np.asarray(d_im, dtype=np.float32)
                assert float(d_arr.std()) > 10.0

        # Zero PII / temp files written to disk
        assert list(tmp_path.rglob("*")) == before_files
