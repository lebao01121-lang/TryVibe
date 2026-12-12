from __future__ import annotations

import base64
import importlib
import importlib.util
import io
import sys
from pathlib import Path
from types import ModuleType, SimpleNamespace
from typing import Any

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

VIDEO_WORKER_ROOT = Path(__file__).resolve().parents[1]


def _load_isolated_video_worker_pkg() -> ModuleType:
    pkg_name = "tryvibe_video_worker_app"
    if pkg_name in sys.modules:
        return sys.modules[pkg_name]

    app_dir = VIDEO_WORKER_ROOT / "app"
    spec = importlib.util.spec_from_file_location(
        pkg_name,
        app_dir / "__init__.py",
        submodule_search_locations=[str(app_dir)],
    )
    assert spec is not None and spec.loader is not None
    pkg = importlib.util.module_from_spec(spec)
    sys.modules[pkg_name] = pkg
    spec.loader.exec_module(pkg)
    return pkg


_load_isolated_video_worker_pkg()
_cfg_mod = importlib.import_module("tryvibe_video_worker_app.config")
_gpu_mod = importlib.import_module("tryvibe_video_worker_app.gpu_probe")
_sec_mod = importlib.import_module("tryvibe_video_worker_app.security")
_neural_mod = importlib.import_module("tryvibe_video_worker_app.neural_frame_engine")
_motion_mod = importlib.import_module("tryvibe_video_worker_app.motion_clip_engine")
_main_mod = importlib.import_module("tryvibe_video_worker_app.main")

VideoWorkerSettings = _cfg_mod.VideoWorkerSettings
GpuHardwareInfo = _gpu_mod.GpuHardwareInfo
WORKER_SECRET_HEADER = _sec_mod.WORKER_SECRET_HEADER
StillToVideoI2VEngine = _motion_mod.StillToVideoI2VEngine
StillToVideoPipelineProtocol = _motion_mod.StillToVideoPipelineProtocol
create_video_worker_app = _main_mod.create_video_worker_app
_fuse_tryvibe_lora_into_unet = _neural_mod._fuse_tryvibe_lora_into_unet


def _make_portrait_b64(
    color: tuple[int, int, int] = (182, 140, 108),
    size: tuple[int, int] = (96, 128),
) -> str:
    img = Image.new("RGB", size, color)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


def _build_settings(tmp_path: Path, **overrides: Any) -> Any:
    models_dir = tmp_path / "models"
    models_dir.mkdir(parents=True, exist_ok=True)
    scratch_tmp = tmp_path / "tmp"
    scratch_tmp.mkdir(parents=True, exist_ok=True)
    defaults: dict[str, Any] = {
        "port": 4029,
        "worker_secret": "stage2b-cloud-i2v-secret-2026",
        "max_stream_seconds": 40,
        "min_vram_gb": 15.0,
        "live_engine_mode": "catvton_taesd",
        "local_models_dir": str(models_dir),
        "tmp_dir": str(scratch_tmp),
    }
    defaults.update(overrides)
    return VideoWorkerSettings(**defaults)


def _gpu_4gb() -> Any:
    return GpuHardwareInfo(
        gpu_name="NVIDIA GeForce RTX 3050 Ti Laptop GPU",
        vram_total_mb=4096,
        vram_free_mb=3100,
        cuda_available=True,
        torch_available=True,
        aiortc_available=True,
        av_available=True,
        diffusers_available=True,
    )


def _gpu_t4_ecc() -> Any:
    return GpuHardwareInfo(
        gpu_name="Tesla T4",
        vram_total_mb=15109,
        vram_free_mb=14500,
        cuda_available=True,
        torch_available=True,
        aiortc_available=True,
        av_available=True,
        diffusers_available=True,
    )


def _gpu_kaggle_2x_t4() -> Any:
    return GpuHardwareInfo(
        gpu_name="2x Tesla T4",
        vram_total_mb=30218,
        vram_free_mb=29100,
        cuda_available=True,
        torch_available=True,
        aiortc_available=True,
        av_available=True,
        diffusers_available=True,
    )


class _MockStillToVideoPipeline:
    def __init__(
        self,
        engine_name: str = "CLOUD_NEURAL_I2V_SVD_XT",
        vram_peak_mb: int = 11840,
    ) -> None:
        self.engine_name = engine_name
        self.vram_peak_mb = vram_peak_mb
        self.calls: list[dict[str, Any]] = []

    def animate_still_image(
        self,
        *,
        image_rgb: np.ndarray,
        cloth_type: str,
        motion_prompt: str,
        num_frames: int,
        fps: int,
    ) -> tuple[list[np.ndarray], int]:
        self.calls.append(
            {
                "shape": image_rgb.shape,
                "cloth_type": cloth_type,
                "motion_prompt": motion_prompt,
                "num_frames": num_frames,
                "fps": fps,
            }
        )
        frames: list[np.ndarray] = []
        h, w = image_rgb.shape[:2]
        for idx in range(num_frames):
            frame = image_rgb.copy()
            # Visually distinct moving studio highlight bar so lossy WebP keeps all frames
            band_y = (idx * 5) % max(1, h - 8)
            frame[band_y : band_y + 8, :, 0] = np.uint8((60 + idx * 9) % 255)
            frame[band_y : band_y + 8, :, 2] = np.uint8((220 - idx * 8) % 255)
            frames.append(frame)
        return frames, self.vram_peak_mb


class TestStage2BConfigAndHealth:
    def test_config_defaults_and_lora_i2v_env_fields(self, tmp_path: Path) -> None:
        lora_file = tmp_path / "tryvibe_catvton_lora.safetensors"
        lora_file.write_bytes(b"FAKE_SAFETENSORS")
        custom_i2v = tmp_path / "custom-wan21-i2v"
        custom_i2v.mkdir()

        cfg_default = _build_settings(tmp_path)
        assert cfg_default.video_vton_lora_path == ""
        assert cfg_default.resolved_lora_path is None
        assert cfg_default.video_vton_i2v_min_vram_gb == 14.0
        assert cfg_default.resolved_i2v_model_dir == (tmp_path / "models" / "svd-xt").resolve()

        cfg_custom = _build_settings(
            tmp_path,
            video_vton_lora_path=str(lora_file),
            video_vton_i2v_model_dir=str(custom_i2v),
            video_vton_i2v_min_vram_gb=14.5,
        )
        assert cfg_custom.resolved_lora_path == lora_file.resolve()
        assert cfg_custom.resolved_i2v_model_dir == custom_i2v.resolve()
        assert cfg_custom.video_vton_i2v_min_vram_gb == 14.5

    def test_health_reports_cloud_i2v_ready_and_tryvibe_lora_loaded_honestly(
        self, tmp_path: Path
    ) -> None:
        settings = _build_settings(tmp_path)

        # 1) 4 GB laptop GPU + no weights -> both False
        app_4gb = create_video_worker_app(settings=settings, gpu_probe=_gpu_4gb)
        with TestClient(app_4gb) as client:
            h = client.get("/health").json()
            assert h["cloudI2vReady"] is False
            assert h["tryvibeLoraLoaded"] is False

        # 2) Tesla T4 (15 GB ECC) + missing I2V weights & no LoRA -> both False
        app_t4_empty = create_video_worker_app(settings=settings, gpu_probe=_gpu_t4_ecc)
        with TestClient(app_t4_empty) as client:
            h = client.get("/health").json()
            assert h["cloudI2vReady"] is False
            assert h["tryvibeLoraLoaded"] is False

        # 3) Install SVD-XT weights + TryVibe LoRA file -> both True on T4 (15 GB) and 2x T4 (30 GB)
        settings.i2v_svd_xt_dir.mkdir(parents=True, exist_ok=True)
        (settings.i2v_svd_xt_dir / "model_index.json").write_text("{}", encoding="utf-8")
        lora_file = tmp_path / "tryvibe_catvton_lora.safetensors"
        lora_file.write_bytes(b"SAFETENSORS_STUB")
        settings_with_lora = _build_settings(
            tmp_path,
            video_vton_lora_path=str(lora_file),
        )
        app_kaggle = create_video_worker_app(
            settings=settings_with_lora,
            gpu_probe=_gpu_kaggle_2x_t4,
        )
        with TestClient(app_kaggle) as client:
            h = client.get("/health").json()
            assert h["cloudI2vReady"] is True
            assert h["tryvibeLoraLoaded"] is True

        # 4) Still False on 4 GB GPU even if files exist on disk (honest VRAM gate!)
        app_4gb_with_files = create_video_worker_app(
            settings=settings_with_lora,
            gpu_probe=_gpu_4gb,
        )
        with TestClient(app_4gb_with_files) as client:
            h = client.get("/health").json()
            assert h["cloudI2vReady"] is False
            assert h["tryvibeLoraLoaded"] is False

    def test_tryvibe_lora_fuser_safe_fallback_on_missing_or_incompatible_file(
        self, tmp_path: Path
    ) -> None:
        # Missing file -> returns False cleanly
        assert _fuse_tryvibe_lora_into_unet(object(), tmp_path / "does_not_exist.safetensors") is False
        assert _fuse_tryvibe_lora_into_unet(object(), None) is False

        # Corrupted / non-safetensors payload -> caught safely and returns False without raising
        bad_lora = tmp_path / "tryvibe_catvton_lora.safetensors"
        bad_lora.write_bytes(b"not-valid-safetensors-header")
        assert _fuse_tryvibe_lora_into_unet(object(), bad_lora) is False


class TestStage2BCloudI2VEndpoint:
    def test_animate_still_requires_constant_time_secret_and_validates_inputs(
        self, tmp_path: Path
    ) -> None:
        settings = _build_settings(tmp_path)
        mock_pipe = _MockStillToVideoPipeline()
        app = create_video_worker_app(
            settings=settings,
            gpu_probe=_gpu_kaggle_2x_t4,
            still_to_video_pipeline=mock_pipe,
        )
        valid_b64 = _make_portrait_b64()
        headers = {WORKER_SECRET_HEADER: settings.worker_secret}

        with TestClient(app) as client:
            # Missing secret -> 401
            r_no_auth = client.post(
                "/v1/video-vton/animate-still",
                json={"imageBase64": valid_b64},
            )
            assert r_no_auth.status_code == 401
            assert r_no_auth.json()["code"] == "INVALID_WORKER_SECRET"

            # Wrong secret -> 401
            r_bad_auth = client.post(
                "/v1/video-vton/animate-still",
                headers={WORKER_SECRET_HEADER: "wrong-secret"},
                json={"imageBase64": valid_b64},
            )
            assert r_bad_auth.status_code == 401

            # Invalid magic bytes -> 400 INVALID_IMAGE_MAGIC_BYTES
            spoofed_b64 = base64.b64encode(b"<html><script>alert(1)</script></html>").decode("ascii")
            r_spoof = client.post(
                "/v1/video-vton/animate-still",
                headers=headers,
                json={"imageBase64": spoofed_b64, "outputFormat": "mp4"},
            )
            assert r_spoof.status_code == 400
            assert r_spoof.json()["code"] == "INVALID_IMAGE_MAGIC_BYTES"

            # Invalid outputFormat -> 400 INVALID_OUTPUT_FORMAT
            r_fmt = client.post(
                "/v1/video-vton/animate-still",
                headers=headers,
                json={"imageBase64": valid_b64, "outputFormat": "avi"},
            )
            assert r_fmt.status_code == 400
            assert r_fmt.json()["code"] == "INVALID_OUTPUT_FORMAT"

            # Invalid duration -> 400 INVALID_CLIP_DURATION
            r_dur = client.post(
                "/v1/video-vton/animate-still",
                headers=headers,
                json={"imageBase64": valid_b64, "durationSeconds": 12.0},
            )
            assert r_dur.status_code == 400
            assert r_dur.json()["code"] == "INVALID_CLIP_DURATION"

    def test_animate_still_honest_503_when_vram_insufficient_or_weights_missing(
        self, tmp_path: Path
    ) -> None:
        settings = _build_settings(tmp_path)
        headers = {WORKER_SECRET_HEADER: settings.worker_secret}
        valid_b64 = _make_portrait_b64()

        # 1) 4 GB GPU -> honest 503 REMOTE_GPU_INSUFFICIENT_VRAM (ZERO fake 2D paste)
        app_4gb = create_video_worker_app(settings=settings, gpu_probe=_gpu_4gb)
        with TestClient(app_4gb) as client:
            r_vram = client.post(
                "/v1/video-vton/animate-still",
                headers=headers,
                json={"imageBase64": valid_b64, "outputFormat": "mp4"},
            )
            assert r_vram.status_code == 503
            body_vram = r_vram.json()
            assert body_vram["ok"] is False
            assert body_vram["code"] == "REMOTE_GPU_INSUFFICIENT_VRAM"
            assert body_vram["minVramGb"] == 14.0

        # 2) Tesla T4 15 GB GPU without SVD-XT / Wan2.1 weights -> honest 503 VIDEO_WEIGHTS_NOT_INSTALLED
        app_t4 = create_video_worker_app(settings=settings, gpu_probe=_gpu_t4_ecc)
        with TestClient(app_t4) as client:
            r_weights = client.post(
                "/v1/video-vton/animate-still",
                headers=headers,
                json={"imageBase64": valid_b64, "outputFormat": "mp4"},
            )
            assert r_weights.status_code == 503
            body_w = r_weights.json()
            assert body_w["ok"] is False
            assert body_w["code"] == "VIDEO_WEIGHTS_NOT_INSTALLED"
            assert "downloadGuide" in body_w
            assert "missingWeights" in body_w

    def test_animate_still_mp4_and_webp_ram_only_zero_disk_writes(
        self, tmp_path: Path
    ) -> None:
        settings = _build_settings(tmp_path)
        headers = {WORKER_SECRET_HEADER: settings.worker_secret}
        valid_b64 = f"data:image/png;base64,{_make_portrait_b64()}"

        # 1) MP4 with SVD-XT mock pipeline
        svd_pipe = _MockStillToVideoPipeline("CLOUD_NEURAL_I2V_SVD_XT", vram_peak_mb=11420)
        assert isinstance(svd_pipe, StillToVideoPipelineProtocol)
        app_svd = create_video_worker_app(
            settings=settings,
            gpu_probe=_gpu_kaggle_2x_t4,
            still_to_video_pipeline=svd_pipe,
        )
        with TestClient(app_svd) as client:
            r_mp4 = client.post(
                "/v1/video-vton/animate-still",
                headers=headers,
                json={
                    "imageBase64": valid_b64,
                    "clothType": "ao_dai",
                    "motionPrompt": "graceful runway turn with flowing silk hem",
                    "durationSeconds": 3.0,
                    "fps": 12,
                    "outputFormat": "mp4",
                },
            )
            assert r_mp4.status_code == 200
            body_mp4 = r_mp4.json()
            assert body_mp4["ok"] is True
            assert body_mp4["contentType"] == "video/mp4"
            assert body_mp4["format"] == "mp4"
            assert body_mp4["motionDataUrl"].startswith("data:video/mp4;base64,")
            assert body_mp4["width"] == 96
            assert body_mp4["height"] == 128
            assert body_mp4["frameCount"] == 36
            assert body_mp4["fps"] == 12
            assert body_mp4["durationSeconds"] == 3.0
            assert body_mp4["engine"] == "CLOUD_NEURAL_I2V_SVD_XT"
            assert body_mp4["vramPeakMb"] == 11420
            assert body_mp4["zeroPiiRamOnly"] is True
            assert body_mp4["latencyMs"] >= 1

            raw_mp4 = base64.b64decode(body_mp4["motionDataUrl"].split(",", 1)[1])
            assert raw_mp4[4:8] == b"ftyp"

            # 2) Animated WebP with same endpoint
            r_webp = client.post(
                "/v1/video-vton/animate-still",
                headers=headers,
                json={
                    "imageBase64": valid_b64,
                    "clothType": "upper",
                    "durationSeconds": 2.0,
                    "fps": 10,
                    "outputFormat": "webp",
                },
            )
            assert r_webp.status_code == 200
            body_webp = r_webp.json()
            assert body_webp["contentType"] == "image/webp"
            assert body_webp["format"] == "webp"
            assert body_webp["motionDataUrl"].startswith("data:image/webp;base64,")
            assert body_webp["frameCount"] == 20
            raw_webp = base64.b64decode(body_webp["motionDataUrl"].split(",", 1)[1])
            assert raw_webp[:4] == b"RIFF" and raw_webp[8:12] == b"WEBP"
            with Image.open(io.BytesIO(raw_webp)) as webp_img:
                assert getattr(webp_img, "n_frames", 1) == 20

        # 3) Wan2.1 engine contract
        wan_pipe = _MockStillToVideoPipeline("CLOUD_NEURAL_I2V_WAN21", vram_peak_mb=13900)
        app_wan = create_video_worker_app(
            settings=settings,
            gpu_probe=_gpu_kaggle_2x_t4,
            still_to_video_pipeline=wan_pipe,
        )
        with TestClient(app_wan) as client:
            r_wan = client.post(
                "/v1/video-vton/animate-still",
                headers=headers,
                json={"imageBase64": valid_b64, "outputFormat": "mp4"},
            )
            assert r_wan.status_code == 200
            assert r_wan.json()["engine"] == "CLOUD_NEURAL_I2V_WAN21"

        # Zero-PII RAM-only check: ZERO files created inside tmp_dir
        assert list(Path(settings.tmp_dir).rglob("*")) == []

    def test_kaggle_notebook_stage2b_i2v_lora_autodiscovery_and_ast(self) -> None:
        import ast
        import json

        nb_path = VIDEO_WORKER_ROOT.parents[1] / "ml" / "vton-video" / "TryVibe_Live_Video_Worker_Kaggle_T4.ipynb"
        nb = json.loads(nb_path.read_text(encoding="utf-8"))
        assert "kaggle" not in nb.get("metadata", {})
        code_cells = [c for c in nb["cells"] if c.get("cell_type") == "code"]
        assert len(code_cells) == 4
        for cell in code_cells:
            assert "kaggle" not in cell.get("metadata", {})
            ast.parse("".join(cell["source"]))

        joined = "\n".join("".join(c["source"]) for c in code_cells)
        assert "tryvibe_catvton_lora.safetensors" in joined
        assert "VIDEO_VTON_LORA_PATH" in joined
        assert "ENABLE_CLOUD_I2V_CATWALK = True" in joined
        assert "stabilityai/stable-video-diffusion-img2vid-xt-1-1" in joined
        assert "/v1/video-vton/animate-still" in joined
        assert "cloudI2vReady" in joined
        assert "tryvibeLoraLoaded" in joined

