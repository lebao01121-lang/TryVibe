from __future__ import annotations

import base64
import io
import sys
from pathlib import Path
from unittest.mock import AsyncMock

import numpy as np
from fastapi.testclient import TestClient
from PIL import Image

WORKER_ROOT = Path(__file__).resolve().parents[1]
if str(WORKER_ROOT) not in sys.path:
    sys.path.insert(0, str(WORKER_ROOT))

from app.catvton_engine import ENGINE_NAME, CatVtonLocal4GbEngine, SynthesisOutput
from app.config import WorkerSettings
from app.main import (
    WORKER_SECRET_HEADER,
    create_worker_app,
    normalize_quality_mode,
    resolve_quality_steps,
)


def _png_bytes(color: tuple[int, int, int], size: tuple[int, int] = (384, 512)) -> bytes:
    buf = io.BytesIO()
    Image.fromarray(np.full((size[1], size[0], 3), color, dtype=np.uint8), mode="RGB").save(
        buf, format="PNG"
    )
    return buf.getvalue()


def _settings(tmp_path: Path, **overrides: object) -> WorkerSettings:
    models_dir = tmp_path / "ai-models"
    models_dir.mkdir(parents=True, exist_ok=True)
    tmp_dir = tmp_path / "tmp"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    return WorkerSettings(
        _env_file=None,
        local_vton_worker_secret="qm-secret",
        local_vton_models_dir=str(models_dir),
        local_vton_tmp_dir=str(tmp_dir),
        **overrides,  # type: ignore[arg-type]
    )


def _engine_with_mock(settings: WorkerSettings) -> tuple[CatVtonLocal4GbEngine, AsyncMock]:
    engine = CatVtonLocal4GbEngine(settings=settings)
    buf = io.BytesIO()
    Image.new("RGB", (768, 1024), (200, 190, 180)).save(buf, format="WEBP", quality=90)
    mock = AsyncMock(
        return_value=SynthesisOutput(
            webp_bytes=buf.getvalue(),
            width=768,
            height=1024,
            latency_ms=4200,
            vram_peak_mb=2900,
            engine=ENGINE_NAME,
            lora_loaded=False,
            mask_backend="segformer_onnx",
            cloth_type="upper",
        )
    )
    engine.synthesize = mock  # type: ignore[method-assign]
    return engine, mock


class TestQualityModeDefaults:
    def test_idle_unload_90s_and_fast_hd_step_defaults(self, tmp_path: Path) -> None:
        cfg = WorkerSettings(_env_file=None)
        assert cfg.local_vton_idle_unload_seconds == 90
        assert cfg.local_vton_fast_steps == 8
        assert cfg.local_vton_hd_steps == 20
        assert cfg.local_vton_steps == 20

        assert normalize_quality_mode("FAST ") == "fast"
        assert normalize_quality_mode("hd") == "hd"
        assert normalize_quality_mode("ultra") is None
        assert normalize_quality_mode(None) is None

        s = _settings(tmp_path)
        assert resolve_quality_steps(s, quality_mode="fast", explicit_steps=None) == (8, 8)
        assert resolve_quality_steps(s, quality_mode="hd", explicit_steps=None) == (20, 20)
        # Backward compatible: no qualityMode -> engine default (None passed, 20 reported)
        assert resolve_quality_steps(s, quality_mode=None, explicit_steps=None) == (None, 20)
        # Explicit steps always win over qualityMode
        assert resolve_quality_steps(s, quality_mode="fast", explicit_steps=7) == (7, 7)


class TestQualityModeEndpoint:
    def test_json_and_multipart_quality_mode_resolve_engine_steps(self, tmp_path: Path) -> None:
        settings = _settings(tmp_path)
        engine, synth_mock = _engine_with_mock(settings)
        app = create_worker_app(settings=settings, engine=engine)
        headers = {WORKER_SECRET_HEADER: "qm-secret"}
        person_png = _png_bytes((120, 110, 100))
        garment_png = _png_bytes((180, 40, 60))
        base_body = {
            "human_image_b64": base64.b64encode(person_png).decode("ascii"),
            "garment_image_b64": base64.b64encode(garment_png).decode("ascii"),
            "cloth_type": "upper",
            "response_format": "json",
        }

        with TestClient(app) as client:
            # 1) qualityMode=fast -> 8 steps
            r_fast = client.post(
                "/worker/synthesize-hd", headers=headers, json={**base_body, "qualityMode": "fast"}
            )
            assert r_fast.status_code == 200
            assert synth_mock.await_args.kwargs["steps"] == 8
            assert r_fast.json()["qualityMode"] == "fast"
            assert r_fast.json()["stepsUsed"] == 8
            assert r_fast.headers["x-tryon-quality-mode"] == "fast"
            assert r_fast.headers["x-tryon-steps-used"] == "8"

            # 2) snake_case quality_mode=hd -> 20 steps
            r_hd = client.post(
                "/worker/synthesize-hd", headers=headers, json={**base_body, "quality_mode": "hd"}
            )
            assert r_hd.status_code == 200
            assert synth_mock.await_args.kwargs["steps"] == 20
            assert r_hd.json()["stepsUsed"] == 20

            # 3) Legacy caller (no qualityMode) -> steps=None (engine default LOCAL_VTON_STEPS)
            r_legacy = client.post("/worker/synthesize-hd", headers=headers, json=base_body)
            assert r_legacy.status_code == 200
            assert synth_mock.await_args.kwargs["steps"] is None
            assert r_legacy.json()["qualityMode"] is None
            assert r_legacy.json()["stepsUsed"] == 20
            assert "x-tryon-quality-mode" not in r_legacy.headers

            # 4) Explicit steps override qualityMode
            r_explicit = client.post(
                "/worker/synthesize-hd",
                headers=headers,
                json={**base_body, "qualityMode": "fast", "steps": 9},
            )
            assert r_explicit.status_code == 200
            assert synth_mock.await_args.kwargs["steps"] == 9

            # 5) Multipart qualityMode=fast -> 8 steps (raw WebP response)
            r_multi = client.post(
                "/worker/synthesize-hd",
                headers=headers,
                files={
                    "person_image": ("p.png", person_png, "image/png"),
                    "garment_image": ("g.png", garment_png, "image/png"),
                },
                data={"cloth_type": "upper", "qualityMode": "fast"},
            )
            assert r_multi.status_code == 200
            assert r_multi.headers["content-type"].startswith("image/webp")
            assert synth_mock.await_args.kwargs["steps"] == 8
            assert r_multi.headers["x-tryon-steps-used"] == "8"
