from __future__ import annotations

import asyncio
import base64
import io
import json
import os
import sys
import threading
import urllib.error
import urllib.request
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import MagicMock, patch

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

WORKER_ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = WORKER_ROOT.parents[1]
if str(WORKER_ROOT) not in sys.path:
    sys.path.insert(0, str(WORKER_ROOT))

from app.catvton_engine import (
    ENGINE_NAME,
    CatVtonLocal4GbEngine,
    LocalVtonWorkerBusyError,
    SynthesisOutput,
    TryOnJobCancelledError,
    WorkerReadinessSnapshot,
    _configure_cuda_math_flags,
)
from app.config import WorkerSettings, configure_safe_cuda_alloc_conf
from app.main import TRYON_JOB_ID_HEADER, WORKER_SECRET_HEADER, create_worker_app
from app.mask_generator import MaskGenerationResult


def _make_sample_png(width: int = 256, height: int = 340, color: tuple[int, int, int] = (186, 152, 134)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (width, height), color).save(buf, format="PNG")
    return buf.getvalue()


def _make_settings(tmp_path: Path, **overrides: Any) -> WorkerSettings:
    models_dir = tmp_path / "ai-models"
    models_dir.mkdir(parents=True, exist_ok=True)
    tmp_dir = tmp_path / "tmp"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    params: dict[str, Any] = {
        "_env_file": None,
        "local_vton_worker_secret": "test-speedfix-secret-2026",
        "local_vton_models_dir": str(models_dir),
        "local_vton_tmp_dir": str(tmp_dir),
        "local_vton_segformer_onnx": str(models_dir / "segformer-clothes" / "segformer_b2_clothes.onnx"),
        "local_vton_prewarm_on_startup": False,
    }
    params.update(overrides)
    return WorkerSettings(**params)


def _ready_snapshot(vram_free_mb: int = 3500) -> WorkerReadinessSnapshot:
    return WorkerReadinessSnapshot(
        ok=True,
        mode="SELF_HOSTED_OFFLINE",
        gpu_name="NVIDIA GeForce RTX 3050 Ti Laptop GPU",
        vram_total_mb=4096,
        vram_free_mb=vram_free_mb,
        cuda_available=True,
        weights_ready=True,
        pipeline_loaded=True,
        lora_loaded=True,
        segformer_onnx_ready=True,
        infer_resolution="512x680 -> 768x1024",
        idle_unload_seconds=300,
    )


class _MockHttpResp:
    def __init__(self, payload: dict[str, Any]) -> None:
        self._raw = json.dumps(payload).encode("utf-8")

    def read(self) -> bytes:
        return self._raw

    def __enter__(self) -> _MockHttpResp:
        return self

    def __exit__(self, *_args: Any) -> bool:
        return False


def _build_fake_cuda_pipe(
    torch_mod: Any,
    *,
    num_steps: int = 4,
    on_unet_step: Any = None,
) -> tuple[Any, dict[str, Any]]:
    """
    Build a lightweight, deterministic fake Diffusers pipe operating on CPU tensors while
    recording `.to(...)` memory_format calls and UNet input formats cleanly.
    """
    trace: dict[str, Any] = {
        "unet_to_calls": [],
        "vae_to_calls": [],
        "unet_input_channels_last": [],
        "unet_batch_sizes": [],
        "scheduler_inputs_contiguous": [],
        "unet_call_count": 0,
    }

    class _FakeLatentDist:
        def __init__(self, latent: Any) -> None:
            self._latent = latent

        def mode(self) -> Any:
            return self._latent

    class _FakeVae:
        config = SimpleNamespace(scaling_factor=0.18215)

        def to(self, *args: Any, **kwargs: Any) -> _FakeVae:
            trace["vae_to_calls"].append((args, dict(kwargs)))
            return self

        def encode(self, x: Any) -> Any:
            b, _c, h, w = x.shape
            return SimpleNamespace(
                latent_dist=_FakeLatentDist(
                    torch_mod.zeros((b, 4, max(2, h // 8), max(2, w // 8)), dtype=torch_mod.float32)
                )
            )

        def decode(self, z: Any, return_dict: bool = True) -> tuple[Any]:
            b, _c, h, w = z.shape
            out = torch_mod.zeros((b, 3, h * 8, w * 8), dtype=torch_mod.float32)
            return (out,)

    class _FakeUnet:
        def to(self, *args: Any, **kwargs: Any) -> _FakeUnet:
            trace["unet_to_calls"].append((args, dict(kwargs)))
            return self

        def __call__(
            self,
            sample: Any,
            timestep: Any,
            encoder_hidden_states: Any = None,
            return_dict: bool = True,
        ) -> tuple[Any]:
            trace["unet_call_count"] += 1
            trace["unet_batch_sizes"].append(int(sample.shape[0]))
            is_cl = bool(sample.is_contiguous(memory_format=torch_mod.channels_last))
            trace["unet_input_channels_last"].append(is_cl)
            if on_unet_step is not None:
                on_unet_step(trace["unet_call_count"], timestep)
            # Emit a channels_last 4-channel noise prediction matching UNet output layout
            out = torch_mod.zeros(
                (sample.shape[0], 4, sample.shape[2], sample.shape[3]),
                dtype=sample.dtype,
            ).to(memory_format=torch_mod.channels_last)
            return (out,)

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
            _ = timestep, return_dict
            trace["scheduler_inputs_contiguous"].append(bool(model_output.is_contiguous()))
            return (sample,)

    pipe = SimpleNamespace(
        vae=_FakeVae(),
        unet=_FakeUnet(),
        scheduler=_FakeScheduler(),
        text_encoder=None,
    )
    _ = num_steps
    return pipe, trace


class TestWindowsCudaAllocConfAndSpeedDefaults:
    def test_win32_never_sets_or_retains_unsafe_cuda_alloc_conf(self, monkeypatch: pytest.MonkeyPatch) -> None:
        # 1) Unset on win32 -> stays unset
        monkeypatch.delenv("PYTORCH_CUDA_ALLOC_CONF", raising=False)
        res_unset = configure_safe_cuda_alloc_conf(platform="win32")
        assert res_unset is None
        assert "PYTORCH_CUDA_ALLOC_CONF" not in os.environ

        # 2) Pre-populated with broken tokens on win32 -> stripped and popped cleanly
        monkeypatch.setenv("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True,max_split_size_mb:64")
        res_stripped = configure_safe_cuda_alloc_conf(platform="win32")
        assert res_stripped is None
        assert "PYTORCH_CUDA_ALLOC_CONF" not in os.environ

        # 3) Mixed tokens on win32 -> strips unsafe tokens, preserves safe token
        monkeypatch.setenv(
            "PYTORCH_CUDA_ALLOC_CONF",
            "max_split_size_mb:64,garbage_collection_threshold:0.8,expandable_segments:True",
        )
        res_mixed = configure_safe_cuda_alloc_conf(platform="win32")
        assert res_mixed == "garbage_collection_threshold:0.8"
        assert os.environ["PYTORCH_CUDA_ALLOC_CONF"] == "garbage_collection_threshold:0.8"

        # 4) Linux/CUDA when unset -> sets safe Linux default without max_split_size_mb:64
        monkeypatch.delenv("PYTORCH_CUDA_ALLOC_CONF", raising=False)
        res_linux = configure_safe_cuda_alloc_conf(platform="linux")
        assert res_linux == "expandable_segments:True"
        assert "max_split_size_mb" not in os.environ["PYTORCH_CUDA_ALLOC_CONF"]

    def test_optimal_hd_speed_defaults_and_env_example_alignment(self, tmp_path: Path) -> None:
        cfg = _make_settings(tmp_path)
        assert cfg.local_vton_steps == 20
        assert cfg.local_vton_guidance_scale == pytest.approx(3.0)
        assert cfg.local_vton_high_detail_latent is True
        assert cfg.local_vton_queue_wait_seconds == pytest.approx(15.0)
        assert cfg.ollama_base_url == "http://127.0.0.1:11434"

        cfg_default_prewarm = WorkerSettings(
            _env_file=None,
            local_vton_models_dir=str(tmp_path / "ai-models"),
            local_vton_tmp_dir=str(tmp_path / "tmp"),
        )
        assert cfg_default_prewarm.local_vton_prewarm_on_startup is True

        env_example_text = (REPO_ROOT / ".env.example").read_text(encoding="utf-8")
        assert "LOCAL_VTON_STEPS=20" in env_example_text
        assert "LOCAL_VTON_GUIDANCE_SCALE=3.0" in env_example_text
        assert "LOCAL_VTON_TIMEOUT_SECONDS=120" in env_example_text
        assert "TRYON_TOTAL_TIMEOUT_SECONDS=130" in env_example_text


class TestChannelsLastTf32AndReservedVramTelemetry:
    def test_configure_cuda_math_flags_enables_tf32_and_disables_cudnn_benchmark(self) -> None:
        fake_matmul = SimpleNamespace(allow_tf32=False)
        fake_cudnn = SimpleNamespace(allow_tf32=False, benchmark=True)
        fake_torch = SimpleNamespace(
            cuda=SimpleNamespace(is_available=lambda: True),
            backends=SimpleNamespace(
                cuda=SimpleNamespace(matmul=fake_matmul),
                cudnn=fake_cudnn,
            ),
        )

        applied = _configure_cuda_math_flags(fake_torch)
        assert applied["cuda_available"] is True
        assert fake_matmul.allow_tf32 is True
        assert fake_cudnn.allow_tf32 is True
        assert fake_cudnn.benchmark is False

    def test_synthesis_uses_channels_last_seq_bs1_cfg_and_reports_reserved_vram_header(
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
            local_vton_steps=4,
            local_vton_guidance_scale=3.0,
        )
        engine = CatVtonLocal4GbEngine(settings=settings)
        fake_pipe, trace = _build_fake_cuda_pipe(torch, num_steps=4)
        sample_png = _make_sample_png(256, 256)

        # Simulate CUDA runtime while keeping tensors on CPU so channels_last + contiguous run genuinely
        real_tensor_to = torch.Tensor.to

        def _cpu_safe_to(self_t: Any, *args: Any, **kwargs: Any) -> Any:
            new_kwargs = dict(kwargs)
            if "device" in new_kwargs and str(new_kwargs["device"]).startswith("cuda"):
                new_kwargs["device"] = torch.device("cpu")
            if new_kwargs.get("dtype") == torch.float16:
                new_kwargs["dtype"] = torch.float32
            new_args = tuple(
                torch.device("cpu") if str(a).startswith("cuda") else a
                for a in args
            )
            return real_tensor_to(self_t, *new_args, **new_kwargs)

        with (
            patch.object(engine, "inspect_readiness", return_value=_ready_snapshot(3500)),
            patch.object(engine, "_release_ollama_vram_if_needed", return_value=[]),
            patch.object(engine, "_ensure_pipeline_loaded", return_value=fake_pipe),
            patch("torch.cuda.is_available", return_value=True),
            patch("torch.cuda.reset_peak_memory_stats"),
            patch("torch.cuda.empty_cache"),
            patch("torch.cuda.max_memory_allocated", return_value=1886 * 1024 * 1024),
            patch("torch.cuda.max_memory_reserved", return_value=1994 * 1024 * 1024),
            patch.object(torch.Tensor, "to", _cpu_safe_to),
        ):
            out = engine._synthesize_sync(
                person_bytes=sample_png,
                garment_bytes=sample_png,
                cloth_type="upper",
                steps=4,
                guidance_scale=3.0,
                job_id="job-cl-001",
            )

        # UNet staged with channels_last on CUDA & offloaded to CPU in finally
        assert any(kw.get("memory_format") == torch.channels_last for _args, kw in trace["unet_to_calls"])
        assert trace["unet_to_calls"][-1][0] == ("cpu",)
        # Sequential bs=1 CFG -> 4 steps * 2 passes = 8 UNet calls, all bs=1, all channels_last!
        assert trace["unet_call_count"] == 8
        assert all(bs == 1 for bs in trace["unet_batch_sizes"])
        assert all(trace["unet_input_channels_last"])
        # Noise pred converted back to contiguous NCHW before scheduler.step
        assert len(trace["scheduler_inputs_contiguous"]) == 4
        assert all(trace["scheduler_inputs_contiguous"])
        # Peak allocated AND peak reserved VRAM captured accurately
        assert out.vram_peak_mb == 1886
        assert out.vram_reserved_peak_mb == 1994

        # Verify progress completed cleanly
        prog = engine.get_job_progress("job-cl-001")
        assert prog is not None
        assert prog["status"] == "completed"
        assert prog["progressPct"] == 100
        assert prog["step"] == 4
        assert prog["totalSteps"] == 4

        # Verify HTTP response headers include X-TryOn-Vram-Reserved-Peak-Mb
        app = create_worker_app(settings=settings, engine=engine)
        headers = {
            WORKER_SECRET_HEADER: settings.local_vton_worker_secret,
            TRYON_JOB_ID_HEADER: "job-hdr-reserved-1",
        }
        with (
            patch.object(engine, "synthesize", return_value=out),
            TestClient(app) as client,
        ):
            resp = client.post(
                "/worker/synthesize-hd",
                headers=headers,
                json={
                    "human_image_b64": base64.b64encode(sample_png).decode("ascii"),
                    "garment_image_b64": base64.b64encode(sample_png).decode("ascii"),
                    "cloth_type": "upper",
                },
            )
            assert resp.status_code == 200
            assert resp.headers["x-tryon-vram-peak-mb"] == "1886"
            assert resp.headers["x-tryon-vram-reserved-peak-mb"] == "1994"
            assert resp.headers["x-tryon-job-id"] == "job-hdr-reserved-1"


class TestUnconditionalOllamaVramHandoff:
    def test_evicts_loaded_models_and_polls_until_models_clear_and_vram_reaches_2700mb(self) -> None:
        recorded: list[tuple[str, str, float, dict[str, Any] | None]] = []
        ps_responses = iter(
            [
                {"models": [{"name": "qwen3.5:4b"}]},  # Initial /api/ps check
                {"models": [{"name": "qwen3.5:4b"}]},  # Poll tick 1: still unloading
                {"models": []},                         # Poll tick 2: model cleared!
                {"models": []},                         # Poll tick 3: model cleared & VRAM ready
            ]
        )
        vram_readings = iter([1100, 1400, 2200, 2950])

        def _fake_urlopen(req: urllib.request.Request, timeout: float = 0.0) -> _MockHttpResp:
            body = json.loads(req.data.decode("utf-8")) if req.data else None
            recorded.append((req.get_method(), req.full_url, float(timeout), body))
            if req.full_url.endswith("/api/ps"):
                return _MockHttpResp(next(ps_responses, {"models": []}))
            return _MockHttpResp({"done": True})

        with (
            patch("app.catvton_engine.urllib.request.urlopen", side_effect=_fake_urlopen),
            patch.object(
                CatVtonLocal4GbEngine,
                "_probe_live_cuda_free_mb",
                side_effect=lambda: next(vram_readings, 2950),
            ),
            patch("app.catvton_engine.time.sleep") as mock_sleep,
        ):
            released = CatVtonLocal4GbEngine._release_ollama_vram_if_needed(
                ollama_base_url="http://127.0.0.1:11435",
                current_free_mb=3600,  # Stale high readiness snapshot MUST NOT skip eviction!
            )

        assert released == ["qwen3.5:4b"]
        assert recorded[0] == ("GET", "http://127.0.0.1:11435/api/ps", 1.5, None)
        assert recorded[1] == (
            "POST",
            "http://127.0.0.1:11435/api/generate",
            4.0,
            {"model": "qwen3.5:4b", "prompt": "", "keep_alive": 0},
        )
        # Polled until both models cleared AND live VRAM >= 2700 MB
        assert mock_sleep.call_count >= 2

    def test_synthesize_sync_always_checks_ollama_even_with_high_initial_vram_free(
        self, tmp_path: Path
    ) -> None:
        settings = _make_settings(tmp_path, ollama_base_url="http://127.0.0.1:11439")
        engine = CatVtonLocal4GbEngine(settings=settings)
        sample_png = _make_sample_png()

        call_order: list[str] = []

        def _fake_mask(*args: Any, **kwargs: Any) -> MaskGenerationResult:
            _ = args, kwargs
            call_order.append("mask")
            b = np.zeros((340, 256), dtype=np.uint8)
            b[80:240, 60:196] = 255
            return MaskGenerationResult(
                binary_mask=b,
                soft_mask=b.astype(np.float32) / 255.0,
                face_protect_mask=np.zeros_like(b),
                mask_pil=Image.fromarray(b, mode="L"),
                backend="segformer_onnx",
                cloth_type="upper",
                masked_ratio=0.3,
                face_protected_pixels=0,
            )

        def _fake_release(**kwargs: Any) -> list[str]:
            call_order.append(f"ollama:{kwargs.get('ollama_base_url')}")
            return []

        class _StopAtPipe(RuntimeError):
            pass

        with (
            patch.object(engine, "inspect_readiness", return_value=_ready_snapshot(vram_free_mb=3800)),
            patch.object(engine.mask_generator, "generate", side_effect=_fake_mask),
            patch.object(engine, "_release_ollama_vram_if_needed", side_effect=_fake_release),
            patch.object(engine, "_ensure_pipeline_loaded", side_effect=_StopAtPipe("stop")),
        ):
            with pytest.raises(_StopAtPipe):
                engine._synthesize_sync(person_bytes=sample_png, garment_bytes=sample_png, cloth_type="upper")

        assert call_order == ["mask", "ollama:http://127.0.0.1:11439"]


class TestProgressCancellationAndBoundedGpuLock:
    def test_progress_endpoint_404_live_step_updates_and_cooperative_mid_loop_cancel(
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
            local_vton_steps=6,
            local_vton_guidance_scale=3.0,
        )
        engine = CatVtonLocal4GbEngine(settings=settings)
        app = create_worker_app(settings=settings, engine=engine)
        headers = {WORKER_SECRET_HEADER: settings.local_vton_worker_secret}
        sample_png = _make_sample_png(256, 256)

        with TestClient(app) as client:
            # 1) Unknown job_id -> 404
            r_unknown = client.get("/worker/progress/nonexistent-job", headers=headers)
            assert r_unknown.status_code == 404

            # 2) Cancel endpoint enforces worker secret (401 without secret)
            r_unauth = client.post("/worker/cancel/job-cancel-1")
            assert r_unauth.status_code == 401

            # 3) Cancel mid-diffusion: trigger cancel after step 2 -> aborts BEFORE step 3!
            observed_progress: list[dict[str, Any]] = []

            def _on_unet_call(call_idx: int, _t: Any) -> None:
                snap = engine.get_job_progress("job-cancel-mid")
                if snap is not None:
                    observed_progress.append(snap)
                # 2 CFG calls per step -> call_idx == 4 finishes step 2
                if call_idx == 4:
                    engine.cancel_job("job-cancel-mid")

            fake_pipe, trace = _build_fake_cuda_pipe(torch, num_steps=6, on_unet_step=_on_unet_call)
            with (
                patch.object(engine, "inspect_readiness", return_value=_ready_snapshot(3400)),
                patch.object(engine, "_release_ollama_vram_if_needed", return_value=[]),
                patch.object(engine, "_ensure_pipeline_loaded", return_value=fake_pipe),
                patch("torch.cuda.is_available", return_value=False),
            ):
                r_cancelled = client.post(
                    "/worker/synthesize-hd",
                    headers={**headers, TRYON_JOB_ID_HEADER: "job-cancel-mid"},
                    json={
                        "human_image_b64": base64.b64encode(sample_png).decode("ascii"),
                        "garment_image_b64": base64.b64encode(sample_png).decode("ascii"),
                        "cloth_type": "upper",
                        "steps": 6,
                    },
                )

            assert r_cancelled.status_code == 499
            body = r_cancelled.json()
            assert body["code"] == "LOCAL_VTON_CANCELLED"
            assert body["detail"]["code"] == "LOCAL_VTON_CANCELLED"
            # Aborted immediately after step 2 (4 CFG passes) instead of running all 6 steps (12 passes)!
            assert trace["unet_call_count"] == 4
            # UNet & VAE offloaded to CPU cleanly in finally!
            assert trace["unet_to_calls"][-1][0] == ("cpu",)
            assert trace["vae_to_calls"][-1][0] == ("cpu",)
            # Live step progress recorded Vietnamese step message during step 1 and step 2
            assert any("bước 1/6" in p["message"] and p["progressPct"] == 52 for p in observed_progress)
            assert any("bước 2/6" in p["message"] and p["progressPct"] > 52 for p in observed_progress)

            # GET /worker/progress/{job_id} reflects final cancelled state with exact contract keys
            r_prog = client.get("/worker/progress/job-cancel-mid", headers=headers)
            assert r_prog.status_code == 200
            pdata = r_prog.json()
            assert set(pdata.keys()) == {
                "jobId",
                "status",
                "stage",
                "progressPct",
                "step",
                "totalSteps",
                "message",
            }
            assert pdata["jobId"] == "job-cancel-mid"
            assert pdata["status"] == "cancelled"

            # 4) POST /worker/cancel/{job_id} returns exact contract JSON & aborts pre-cancelled job before CUDA
            r_cancel_api = client.post("/worker/cancel/job-pre-cancelled", headers=headers)
            assert r_cancel_api.status_code == 200
            assert r_cancel_api.json() == {"jobId": "job-pre-cancelled", "cancelled": True}

            ensure_pipe_mock = MagicMock()
            with (
                patch.object(engine, "inspect_readiness", return_value=_ready_snapshot(3400)),
                patch.object(engine, "_ensure_pipeline_loaded", ensure_pipe_mock),
            ):
                r_pre = client.post(
                    "/worker/synthesize-hd",
                    headers={**headers, TRYON_JOB_ID_HEADER: "job-pre-cancelled"},
                    json={
                        "human_image_b64": base64.b64encode(sample_png).decode("ascii"),
                        "garment_image_b64": base64.b64encode(sample_png).decode("ascii"),
                        "cloth_type": "upper",
                    },
                )
            assert r_pre.status_code == 499
            assert r_pre.json()["code"] == "LOCAL_VTON_CANCELLED"
            ensure_pipe_mock.assert_not_called()

    def test_bounded_gpu_lock_returns_503_local_vton_worker_busy(self, tmp_path: Path) -> None:
        settings = _make_settings(tmp_path, local_vton_queue_wait_seconds=0.12)
        engine = CatVtonLocal4GbEngine(settings=settings)
        sample_png = _make_sample_png()

        async def _run_busy_check() -> None:
            await engine._gpu_lock.acquire()
            try:
                with pytest.raises(LocalVtonWorkerBusyError) as exc_info:
                    await engine.synthesize(
                        person_bytes=sample_png,
                        garment_bytes=sample_png,
                        cloth_type="upper",
                        job_id="job-busy-unit",
                    )
                assert exc_info.value.status_code == 503
                assert exc_info.value.code == "LOCAL_VTON_WORKER_BUSY"
            finally:
                engine._gpu_lock.release()

        asyncio.run(_run_busy_check())

        # Also verify HTTP layer maps LocalVtonWorkerBusyError -> 503 + detail.code
        app = create_worker_app(settings=settings, engine=engine)
        headers = {WORKER_SECRET_HEADER: settings.local_vton_worker_secret}
        with (
            patch.object(
                engine,
                "synthesize",
                side_effect=LocalVtonWorkerBusyError(queue_wait_seconds=15.0, job_id="job-busy-http"),
            ),
            TestClient(app) as client,
        ):
            r_busy = client.post(
                "/worker/synthesize-hd",
                headers={**headers, TRYON_JOB_ID_HEADER: "job-busy-http"},
                json={
                    "human_image_b64": base64.b64encode(sample_png).decode("ascii"),
                    "garment_image_b64": base64.b64encode(sample_png).decode("ascii"),
                    "cloth_type": "upper",
                },
            )
            assert r_busy.status_code == 503
            body = r_busy.json()
            assert body["code"] == "LOCAL_VTON_WORKER_BUSY"
            assert body["detail"]["code"] == "LOCAL_VTON_WORKER_BUSY"


class TestTrimmedColdStartLoadAndCpuPrewarm:
    def test_trimmed_pipeline_skips_clip_text_encoder_and_prewarm_runs_cpu_onnx_only(
        self, tmp_path: Path
    ) -> None:
        models_dir = tmp_path / "ai-models"
        sd15 = models_dir / "sd15-inpainting"
        (sd15 / "unet").mkdir(parents=True, exist_ok=True)
        (sd15 / "vae").mkdir(parents=True, exist_ok=True)
        (sd15 / "model_index.json").write_text("{}", encoding="utf-8")
        cat_dir = models_dir / "catvton-attn"
        cat_dir.mkdir(parents=True, exist_ok=True)
        (cat_dir / "attention.bin").write_bytes(b"placeholder")
        up_onnx = models_dir / "upscaler" / "span_2x.onnx"
        up_onnx.parent.mkdir(parents=True, exist_ok=True)
        up_onnx.write_bytes(b"mock-span")

        settings = _make_settings(tmp_path, local_vton_models_dir=str(models_dir))
        engine = CatVtonLocal4GbEngine(settings=settings)

        # 1) Verify prewarm warms SegFormer ONNX + SPAN-2x ONNX on CPU cleanly
        with (
            patch.object(engine.mask_generator, "_ensure_ort_session", return_value=object()) as m_seg,
            patch("app.catvton_engine._get_upscaler_ort_session", return_value=(object(), "input")) as m_up,
        ):
            report = engine.prewarm_cpu_onnx_sessions()
        assert report["segformerWarmed"] is True
        assert report["upscalerWarmed"] is True
        m_seg.assert_called_once()
        m_up.assert_called_once()

        # 2) Verify _ensure_pipeline_loaded passes text_encoder=None, tokenizer=None, feature_extractor=None
        captured_from_pretrained: dict[str, Any] = {}
        fake_pipe = SimpleNamespace(
            scheduler=SimpleNamespace(config={}),
            unet=SimpleNamespace(
                named_modules=lambda: [],
                load_state_dict=lambda *_a, **_kw: None,
                to=lambda *_a, **_kw: None,
            ),
            vae=SimpleNamespace(to=lambda *_a, **_kw: None, enable_slicing=lambda: None, enable_tiling=lambda: None),
            text_encoder=None,
            enable_attention_slicing=lambda *_a: None,
            enable_vae_slicing=lambda: None,
            enable_vae_tiling=lambda: None,
        )

        def _capture_from_pretrained(_path: str, **kwargs: Any) -> Any:
            captured_from_pretrained.update(kwargs)
            return fake_pipe

        with (
            patch.object(engine, "inspect_readiness", return_value=_ready_snapshot(3400)),
            patch("diffusers.StableDiffusionInpaintPipeline.from_pretrained", side_effect=_capture_from_pretrained),
            patch("diffusers.DPMSolverMultistepScheduler.from_config", return_value=SimpleNamespace(config={})),
            patch("torch.load", return_value={}),
        ):
            loaded = engine._ensure_pipeline_loaded()

        assert loaded is fake_pipe
        assert captured_from_pretrained["text_encoder"] is None
        assert captured_from_pretrained["tokenizer"] is None
        assert captured_from_pretrained["feature_extractor"] is None
        assert captured_from_pretrained["safety_checker"] is None
        assert captured_from_pretrained["requires_safety_checker"] is False
        assert captured_from_pretrained["local_files_only"] is True
