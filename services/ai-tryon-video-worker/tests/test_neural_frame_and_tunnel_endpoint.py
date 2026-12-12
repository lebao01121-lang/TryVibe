from __future__ import annotations

import asyncio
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
_webrtc_mod = importlib.import_module("tryvibe_video_worker_app.webrtc_session")
_main_mod = importlib.import_module("tryvibe_video_worker_app.main")

VideoWorkerSettings = _cfg_mod.VideoWorkerSettings
GpuHardwareInfo = _gpu_mod.GpuHardwareInfo
WORKER_SECRET_HEADER = _sec_mod.WORKER_SECRET_HEADER
NeuralStreamFrameProcessor = _neural_mod.NeuralStreamFrameProcessor
AiortcStreamVtonBackend = _webrtc_mod.AiortcStreamVtonBackend
WebRTCLiveVideoManager = _webrtc_mod.WebRTCLiveVideoManager
create_video_worker_app = _main_mod.create_video_worker_app


def _make_image_bytes(
    color: tuple[int, int, int] = (210, 185, 170),
    size: tuple[int, int] = (96, 128),
    fmt: str = "PNG",
) -> bytes:
    img = Image.new("RGB", size, color)
    buf = io.BytesIO()
    img.save(buf, format=fmt)
    return buf.getvalue()


def _make_png_b64(
    color: tuple[int, int, int] = (210, 185, 170),
    size: tuple[int, int] = (96, 128),
) -> str:
    return base64.b64encode(_make_image_bytes(color=color, size=size, fmt="PNG")).decode("ascii")


def _build_settings(tmp_path: Path, **overrides: Any) -> Any:
    models_dir = tmp_path / "models"
    models_dir.mkdir(parents=True, exist_ok=True)
    scratch_tmp = tmp_path / "tmp"
    scratch_tmp.mkdir(parents=True, exist_ok=True)
    defaults: dict[str, Any] = {
        "port": 4029,
        "worker_secret": "test-kaggle-tunnel-secret-2026",
        "max_stream_seconds": 40,
        "min_vram_gb": 15.0,
        "live_engine_mode": "catvton_taesd",
        "target_fps": 20,
        "resolution": 720,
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
        tensorrt_available=False,
    )


def _gpu_colab_t4_ecc() -> Any:
    # Real Colab/Kaggle single Tesla T4 reports ~15,109 MiB with ECC enabled
    return GpuHardwareInfo(
        gpu_name="Tesla T4",
        vram_total_mb=15109,
        vram_free_mb=14800,
        cuda_available=True,
        torch_available=True,
        aiortc_available=True,
        av_available=True,
        diffusers_available=True,
        tensorrt_available=False,
    )


def _gpu_kaggle_2x_t4() -> Any:
    return GpuHardwareInfo(
        gpu_name="2x Tesla T4",
        vram_total_mb=30218,
        vram_free_mb=29600,
        cuda_available=True,
        torch_available=True,
        aiortc_available=True,
        av_available=True,
        diffusers_available=True,
        tensorrt_available=False,
    )


class _MockNeuralFrameBackend:
    """Deterministic in-memory mock neural backend simulating CatVTON + TAESD + garment cache."""

    engine_name = "catvton_taesd_mock"

    def __init__(self) -> None:
        self._loaded = False
        self._cache: dict[str, tuple[int, str, tuple[float, float, float]]] = {}
        self.evicted_sessions: list[str] = []
        self.unloaded_count = 0
        self.calls: list[dict[str, Any]] = []

    @property
    def is_loaded(self) -> bool:
        return self._loaded

    def transform_frame(
        self,
        *,
        frame_rgb: np.ndarray,
        garment_rgb: np.ndarray,
        cloth_type: str,
        session_id: str,
        swap_generation: int,
    ) -> tuple[np.ndarray, int, bool]:
        self._loaded = True
        cached = self._cache.get(session_id)
        if cached is not None and cached[0] == swap_generation and cached[1] == cloth_type:
            garment_mean = cached[2]
            cache_hit = True
        else:
            mean_rgb = garment_rgb.mean(axis=(0, 1))
            garment_mean = (float(mean_rgb[0]), float(mean_rgb[1]), float(mean_rgb[2]))
            self._cache[session_id] = (swap_generation, cloth_type, garment_mean)
            cache_hit = False

        self.calls.append(
            {
                "session_id": session_id,
                "swap_generation": swap_generation,
                "cloth_type": cloth_type,
                "cache_hit": cache_hit,
                "frame_shape": frame_rgb.shape,
            }
        )

        # Apply deterministic garment color signature onto torso band while preserving top head band
        out = frame_rgb.copy()
        h = out.shape[0]
        y0, y1 = int(h * 0.25), int(h * 0.75)
        out[y0:y1, :, 0] = int(round(garment_mean[0]))
        out[y0:y1, :, 1] = int(round(garment_mean[1]))
        out[y0:y1, :, 2] = int(round(garment_mean[2]))
        return out, 3450, cache_hit

    def evict_session(self, session_id: str) -> None:
        self._cache.pop(session_id, None)
        self.evicted_sessions.append(session_id)

    def unload(self) -> None:
        self._cache.clear()
        self._loaded = False
        self.unloaded_count += 1


class _StubPeerBackend:
    engine_name = "stream_vton_trt_stub"

    async def negotiate_offer(
        self, *, session: Any, sdp: str, sdp_type: str, ice_servers: list[dict[str, Any]]
    ) -> tuple[str, str, dict[str, Any]]:
        del sdp, sdp_type, ice_servers
        return (
            "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=Answer\r\nt=0 0\r\n",
            "answer",
            {"session_id": session.session_id, "closed": False},
        )

    async def on_hot_swap(self, session: Any) -> None:
        del session

    async def close_peer(self, peer_handle: Any) -> None:
        if isinstance(peer_handle, dict):
            peer_handle["closed"] = True


class TestNeuralStreamFrameProcessorAndTunnelEndpoint:
    def test_neural_processor_vram_and_catvton_taesd_readiness_matrix(
        self, tmp_path: Path
    ) -> None:
        settings = _build_settings(tmp_path)

        # 1) 4 GB laptop GPU -> meets_stream_vram=False, is_ready=False, can_process_live_frame=False
        proc_4gb = NeuralStreamFrameProcessor(settings=settings, gpu_probe=_gpu_4gb)
        assert proc_4gb.meets_stream_vram() is False
        assert proc_4gb.is_ready() is False
        assert proc_4gb.can_process_live_frame() is False

        # 2) 15.1 GB ECC Colab T4 + missing weights -> meets_stream_vram=True, is_ready=False
        proc_t4_empty = NeuralStreamFrameProcessor(settings=settings, gpu_probe=_gpu_colab_t4_ecc)
        assert proc_t4_empty.meets_stream_vram() is True
        assert proc_t4_empty.is_ready() is False
        assert proc_t4_empty.can_process_live_frame() is False

        # 3) Populate CatVTON + TAESD + SD1.5 UNet checkpoints -> ready on both Colab T4 (15.1GB) & Kaggle 2x T4 (30.2GB)
        (settings.catvton_dir / "mix-48k-1024" / "attention").mkdir(parents=True, exist_ok=True)
        (settings.catvton_dir / "mix-48k-1024" / "attention" / "model.safetensors").write_bytes(b"CATVTON")
        settings.taesd_dir.mkdir(parents=True, exist_ok=True)
        (settings.taesd_dir / "config.json").write_text("{}", encoding="utf-8")
        (settings.taesd_dir / "diffusion_pytorch_model.safetensors").write_bytes(b"TAESD")
        (settings.sd15_inpaint_dir / "unet").mkdir(parents=True, exist_ok=True)
        (settings.sd15_inpaint_dir / "unet" / "config.json").write_text("{}", encoding="utf-8")

        proc_kaggle = NeuralStreamFrameProcessor(settings=settings, gpu_probe=_gpu_kaggle_2x_t4)
        assert proc_kaggle.meets_stream_vram() is True
        assert proc_kaggle.is_ready() is True
        assert proc_kaggle.can_process_live_frame() is True
        assert proc_kaggle.engine_name == "catvton_taesd_fp16"

    @pytest.mark.asyncio
    async def test_aiortc_stream_vton_track_recv_passthrough_fallback_and_neural_transform(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        """
        Verify `AiortcStreamVtonBackend._StreamVtonTrack.recv()`:
          1. Falls back cleanly to pass-through when no neural engine/weights are loaded.
          2. Runs `NeuralStreamFrameProcessor` when loaded, refreshing garment on hot-swap
             and preserving WebRTC `pts` / `time_base`.
        """
        # Lightweight stub `aiortc` & `av` modules so we execute the exact `AiortcStreamVtonBackend` code path
        fake_aiortc = ModuleType("aiortc")
        fake_av = ModuleType("av")

        class _StubMediaStreamTrack:
            kind = "video"

            def __init__(self) -> None:
                self.stopped = False

            def stop(self) -> None:
                self.stopped = True

        class _StubVideoFrame:
            def __init__(self, arr: np.ndarray, pts: int = 9000, time_base: str = "1/90000") -> None:
                self._arr = arr
                self.pts = pts
                self.time_base = time_base

            def to_ndarray(self, format: str = "rgb24") -> np.ndarray:  # noqa: A002
                assert format == "rgb24"
                return self._arr.copy()

            @classmethod
            def from_ndarray(cls, array: np.ndarray, format: str = "rgb24") -> "_StubVideoFrame":  # noqa: A002
                assert format == "rgb24"
                return cls(array.copy())

        class _StubRTCPeerConnection:
            def __init__(self, configuration: Any = None) -> None:
                self.configuration = configuration
                self.connectionState = "connected"
                self.handlers: dict[str, Any] = {}
                self.added_tracks: list[Any] = []
                self.localDescription: Any = None

            def on(self, event_name: str) -> Any:
                def _decorator(fn: Any) -> Any:
                    self.handlers[event_name] = fn
                    return fn

                return _decorator

            def addTrack(self, track: Any) -> None:
                self.added_tracks.append(track)

            async def setRemoteDescription(self, desc: Any) -> None:
                self.remoteDescription = desc

            async def createAnswer(self) -> Any:
                return SimpleNamespace(sdp="v=0\r\ns=StubAnswer\r\n", type="answer")

            async def setLocalDescription(self, desc: Any) -> None:
                self.localDescription = desc

        fake_aiortc.MediaStreamTrack = _StubMediaStreamTrack  # type: ignore[attr-defined]
        fake_aiortc.RTCConfiguration = lambda iceServers=None: {"iceServers": iceServers}  # type: ignore[attr-defined]
        fake_aiortc.RTCIceServer = lambda **kw: kw  # type: ignore[attr-defined]
        fake_aiortc.RTCPeerConnection = _StubRTCPeerConnection  # type: ignore[attr-defined]
        fake_aiortc.RTCSessionDescription = lambda sdp, type: SimpleNamespace(sdp=sdp, type=type)  # type: ignore[attr-defined]
        fake_av.VideoFrame = _StubVideoFrame  # type: ignore[attr-defined]

        monkeypatch.setitem(sys.modules, "aiortc", fake_aiortc)
        monkeypatch.setitem(sys.modules, "av", fake_av)

        src_rgb = np.full((64, 48, 3), (200, 190, 180), dtype=np.uint8)

        class _SourceTrack:
            kind = "video"

            async def recv(self) -> _StubVideoFrame:
                return _StubVideoFrame(src_rgb, pts=4500, time_base="1/90000")

        settings = _build_settings(tmp_path)
        garment_crimson = bytearray(_make_image_bytes((180, 20, 40), size=(48, 64)))
        garment_emerald = bytearray(_make_image_bytes((20, 150, 75), size=(48, 64)))

        # Case A: No neural weights/backend loaded -> falls back cleanly to exact pass-through
        unloaded_proc = NeuralStreamFrameProcessor(settings=settings, gpu_probe=_gpu_4gb)
        backend_passthrough = AiortcStreamVtonBackend(settings, frame_processor=unloaded_proc)
        sess_a = _webrtc_mod.ActiveWebRTCSession(
            session_id="rtc-pass",
            peer_connection_id="pc_a",
            engine="stream_vton_trt",
            target_fps=20,
            resolution=720,
            max_stream_seconds=40,
            created_monotonic=0.0,
            expires_at=_webrtc_mod.datetime.now(_webrtc_mod.timezone.utc),
            garment_buffer=bytearray(garment_crimson),
        )
        _, _, pc_a = await backend_passthrough.negotiate_offer(
            session=sess_a, sdp="v=0\r\n", sdp_type="offer", ice_servers=[]
        )
        pc_a.handlers["track"](_SourceTrack())
        out_track_a = pc_a.added_tracks[0]
        frame_a = await out_track_a.recv()
        assert np.array_equal(frame_a.to_ndarray("rgb24"), src_rgb)
        assert frame_a.pts == 4500

        # Case B: NeuralStreamFrameProcessor loaded -> transforms live WebRTC frames & tracks hot-swaps!
        mock_neural = _MockNeuralFrameBackend()
        loaded_proc = NeuralStreamFrameProcessor(
            settings=settings,
            gpu_probe=_gpu_kaggle_2x_t4,
            backend=mock_neural,
        )
        backend_neural = AiortcStreamVtonBackend(settings, frame_processor=loaded_proc)
        sess_b = _webrtc_mod.ActiveWebRTCSession(
            session_id="rtc-neural",
            peer_connection_id="pc_b",
            engine="stream_vton_trt",
            target_fps=20,
            resolution=720,
            max_stream_seconds=40,
            created_monotonic=0.0,
            expires_at=_webrtc_mod.datetime.now(_webrtc_mod.timezone.utc),
            garment_buffer=garment_crimson,
        )
        _, _, pc_b = await backend_neural.negotiate_offer(
            session=sess_b, sdp="v=0\r\n", sdp_type="offer", ice_servers=[]
        )
        pc_b.handlers["track"](_SourceTrack())
        out_track_b = pc_b.added_tracks[0]

        f1 = await out_track_b.recv()
        arr1 = f1.to_ndarray("rgb24")
        assert tuple(arr1[32, 24]) == (180, 20, 40)  # Torso transformed to crimson garment!
        assert tuple(arr1[4, 24]) == (200, 190, 180)  # Top head region preserved!
        assert mock_neural.calls[-1]["cache_hit"] is False

        f2 = await out_track_b.recv()
        assert mock_neural.calls[-1]["cache_hit"] is True  # Garment latent cache hit on 2nd frame!
        assert f2.pts == 4500

        # Hot-swap garment -> next recv() re-encodes new emerald garment without dropping peer!
        sess_b.garment_buffer = garment_emerald
        sess_b.hot_swap_count += 1
        f3 = await out_track_b.recv()
        arr3 = f3.to_ndarray("rgb24")
        assert tuple(arr3[32, 24]) == (20, 150, 75)
        assert mock_neural.calls[-1]["swap_generation"] == 1
        assert mock_neural.calls[-1]["cache_hit"] is False

    def test_tunnel_frame_endpoint_json_and_binary_modes_hotswap_and_zero_disk_writes(
        self, tmp_path: Path
    ) -> None:
        settings = _build_settings(tmp_path)
        headers = {WORKER_SECRET_HEADER: settings.worker_secret}
        mock_neural = _MockNeuralFrameBackend()
        processor = NeuralStreamFrameProcessor(
            settings=settings,
            gpu_probe=_gpu_kaggle_2x_t4,
            backend=mock_neural,
        )
        manager = WebRTCLiveVideoManager(
            settings=settings,
            gpu_probe=_gpu_kaggle_2x_t4,
            peer_backend=_StubPeerBackend(),
            frame_processor=processor,
        )
        app = create_video_worker_app(
            settings=settings,
            gpu_probe=_gpu_kaggle_2x_t4,
            webrtc_manager=manager,
        )

        garment_red_b64 = _make_png_b64((190, 30, 45), size=(64, 80))
        garment_navy_b64 = _make_png_b64((25, 45, 95), size=(64, 80))
        person_frame_b64 = _make_png_b64((215, 195, 180), size=(96, 128))
        person_png_bytes = _make_image_bytes((215, 195, 180), size=(96, 128), fmt="PNG")

        with TestClient(app) as client:
            # 1) Unknown session without garment -> 404 STREAM_SESSION_NOT_FOUND
            r_404 = client.post(
                "/v1/video-vton/stream/unknown-sess/frame",
                headers=headers,
                json={"frameB64": person_frame_b64},
            )
            assert r_404.status_code == 404
            assert r_404.json()["code"] == "STREAM_SESSION_NOT_FOUND"

            # 2) Spoofed frame magic bytes -> 400 INVALID_IMAGE_MAGIC_BYTES
            r_bad = client.post(
                "/v1/video-vton/stream/tunnel-01/frame",
                headers=headers,
                json={
                    "frameB64": base64.b64encode(b"<html>not-an-image</html>").decode("ascii"),
                    "garmentImageB64": garment_red_b64,
                },
            )
            assert r_bad.status_code == 400
            assert r_bad.json()["code"] == "INVALID_IMAGE_MAGIC_BYTES"

            # 2b) Invalid non-integer quality -> 400 INVALID_REQUEST_BODY (never unhandled 500)
            r_bad_q = client.post(
                "/v1/video-vton/stream/tunnel-01/frame",
                headers=headers,
                json={
                    "frameB64": person_frame_b64,
                    "garmentImageB64": garment_red_b64,
                    "quality": "not-an-int",
                },
            )
            assert r_bad_q.status_code == 400
            assert r_bad_q.json()["code"] == "INVALID_REQUEST_BODY"

            # 3) First HTTPS tunnel frame with inline `garmentImageB64` auto-registers 40s session!
            r_f1 = client.post(
                "/v1/video-vton/stream/tunnel-01/frame",
                headers=headers,
                json={
                    "frameB64": person_frame_b64,
                    "garmentImageB64": garment_red_b64,
                    "garmentName": "Ruby Organza Blouse",
                    "clothType": "upper",
                    "outputFormat": "png",
                    "responseFormat": "json",
                },
            )
            assert r_f1.status_code == 200
            assert r_f1.headers["x-tryon-video-engine"] == "catvton_taesd_mock"
            assert r_f1.headers["x-tryon-garment-cache-hit"] == "0"
            body1 = r_f1.json()
            assert body1["ok"] is True
            assert body1["sessionId"] == "tunnel-01"
            assert body1["contentType"] == "image/png"
            assert body1["frameDataUrl"].startswith("data:image/png;base64,")
            assert body1["garmentCacheHit"] is False
            assert body1["width"] == 96 and body1["height"] == 128

            # Verify torso pixel matches red garment
            with Image.open(io.BytesIO(base64.b64decode(body1["frameB64"]))) as im1:
                arr1 = np.asarray(im1.convert("RGB"))
                assert tuple(arr1[64, 48]) == (190, 30, 45)

            # 4) Second frame via RAW BINARY upload (`Content-Type: image/png` -> binary JPEG out, cache_hit=1!)
            r_f2_bin = client.post(
                "/v1/video-vton/stream/tunnel-01/frame?outputFormat=jpeg&quality=90",
                headers={**headers, "Content-Type": "image/png", "Accept": "image/jpeg"},
                content=person_png_bytes,
            )
            assert r_f2_bin.status_code == 200
            assert r_f2_bin.headers["content-type"].startswith("image/jpeg")
            assert r_f2_bin.headers["x-tryon-garment-cache-hit"] == "1"
            assert r_f2_bin.content[:3] == b"\xff\xd8\xff"

            # 5) Hot-swap garment on tunnel session via `/hot-swap` -> next binary frame uses navy garment!
            r_swap = client.post(
                "/v1/video-vton/stream/tunnel-01/hot-swap",
                headers=headers,
                json={"garmentImageB64": garment_navy_b64, "clothType": "outerwear"},
            )
            assert r_swap.status_code == 200
            assert r_swap.json()["hotSwapCount"] == 1

            r_f3 = client.post(
                "/v1/video-vton/stream/tunnel-01/frame?outputFormat=png",
                headers={**headers, "Content-Type": "image/png"},
                content=person_png_bytes,
            )
            assert r_f3.status_code == 200
            assert r_f3.headers["x-tryon-hot-swap-count"] == "1"
            assert r_f3.headers["x-tryon-garment-cache-hit"] == "0"
            with Image.open(io.BytesIO(r_f3.content)) as im3:
                arr3 = np.asarray(im3.convert("RGB"))
                assert tuple(arr3[64, 48]) == (25, 45, 95)

            # 6) DELETE teardown evicts session from NeuralStreamFrameProcessor & zeroizes session garment buffer
            sess_obj = manager.get_session("tunnel-01")
            assert sess_obj is not None
            held_garment_buf = sess_obj.garment_buffer
            assert held_garment_buf is not None and len(held_garment_buf) > 0

            r_del = client.delete("/v1/video-vton/stream/tunnel-01", headers=headers)
            assert r_del.status_code == 200
            assert r_del.json()["memoryZeroized"] is True
            assert len(held_garment_buf) == 0
            assert "tunnel-01" in mock_neural.evicted_sessions

        # Confirm ZERO temporary files written to disk
        assert list((tmp_path / "tmp").iterdir()) == []

    @pytest.mark.asyncio
    async def test_tunnel_frame_honest_503_and_40s_circuit_breaker_expiry(
        self, tmp_path: Path
    ) -> None:
        settings = _build_settings(tmp_path)
        headers = {WORKER_SECRET_HEADER: settings.worker_secret}
        frame_b64 = _make_png_b64((210, 190, 175))
        garment_b64 = _make_png_b64((170, 35, 45))

        # 1) 4 GB GPU -> 503 REMOTE_GPU_INSUFFICIENT_VRAM on `/frame`
        app_4gb = create_video_worker_app(settings=settings, gpu_probe=_gpu_4gb)
        with TestClient(app_4gb) as client:
            r_503 = client.post(
                "/v1/video-vton/stream/s-4gb/frame",
                headers=headers,
                json={"frameB64": frame_b64, "garmentImageB64": garment_b64},
            )
            assert r_503.status_code == 503
            assert r_503.json()["code"] == "REMOTE_GPU_INSUFFICIENT_VRAM"

        # 2) 30 GB Kaggle 2x T4 WITHOUT weights -> 503 VIDEO_WEIGHTS_NOT_INSTALLED on `/frame`
        app_no_weights = create_video_worker_app(settings=settings, gpu_probe=_gpu_kaggle_2x_t4)
        with TestClient(app_no_weights) as client:
            r_w = client.post(
                "/v1/video-vton/stream/s-noweights/frame",
                headers=headers,
                json={"frameB64": frame_b64, "garmentImageB64": garment_b64},
            )
            assert r_w.status_code == 503
            assert r_w.json()["code"] == "VIDEO_WEIGHTS_NOT_INSTALLED"

        # 3) 40s server circuit breaker expires tunnel session -> subsequent `/frame` returns 410
        mock_neural = _MockNeuralFrameBackend()
        proc = NeuralStreamFrameProcessor(
            settings=settings,
            gpu_probe=_gpu_kaggle_2x_t4,
            backend=mock_neural,
        )
        fast_cb_manager = WebRTCLiveVideoManager(
            settings=settings,
            gpu_probe=_gpu_kaggle_2x_t4,
            frame_processor=proc,
            timer_seconds_override=0.06,
        )
        res = await fast_cb_manager.process_stream_frame(
            session_id="cb-tunnel-sess",
            frame_buf=bytearray(_make_image_bytes()),
            garment_image_b64=garment_b64,
        )
        assert res["session_id"] == "cb-tunnel-sess"
        await asyncio.sleep(0.18)
        assert fast_cb_manager.active_session_count == 0
        assert "cb-tunnel-sess" in mock_neural.evicted_sessions

        with pytest.raises(_sec_mod.VideoWorkerError) as exc_info:
            await fast_cb_manager.process_stream_frame(
                session_id="cb-tunnel-sess",
                frame_buf=bytearray(_make_image_bytes()),
            )
        assert exc_info.value.status_code == 410
        assert exc_info.value.code == "STREAM_SESSION_EXPIRED"

    def test_multi_gpu_smi_aggregation_and_head_protected_stream_mask(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # 1) Multi-GPU Kaggle 2x Tesla T4 nvidia-smi aggregation -> "2x Tesla T4", 30218 MB
        fake_smi_out = "Tesla T4, 15109, 14850\nTesla T4, 15109, 14820\n"
        monkeypatch.setattr(
            _gpu_mod.subprocess,
            "run",
            lambda *a, **kw: SimpleNamespace(returncode=0, stdout=fake_smi_out),
        )
        smi_res = _gpu_mod._probe_nvidia_smi()
        assert smi_res is not None
        gpu_label, total_mb, free_mb, cuda_ok = smi_res
        assert gpu_label == "2x Tesla T4"
        assert total_mb == 30218
        assert free_mb == 29670
        assert cuda_ok is True

        # 2) Stream agnostic mask strictly protects face/head (top center y=10%) while masking torso (y=50%)
        bmask_upper, alpha_upper = _neural_mod._build_stream_agnostic_mask(384, 512, "upper")
        assert bmask_upper.shape == (512, 384)
        assert alpha_upper.shape == (512, 384, 1)
        assert int(bmask_upper[50, 192]) == 0       # Face/forehead strictly protected!
        assert int(bmask_upper[256, 192]) == 255    # Chest/torso masked for CatVTON synthesis!

        bmask_lower, _ = _neural_mod._build_stream_agnostic_mask(384, 512, "lower")
        assert int(bmask_lower[180, 192]) == 0      # Upper chest untouched on lower garment!
        assert int(bmask_lower[380, 192]) == 255    # Trousers/skirt region masked!

    def test_kaggle_notebook_json_and_modal_deploy_syntax_valid(self) -> None:
        import ast
        import json

        repo_root = VIDEO_WORKER_ROOT.parents[1]
        nb_path = repo_root / "ml" / "vton-video" / "TryVibe_Live_Video_Worker_Kaggle_T4.ipynb"
        modal_path = repo_root / "ml" / "vton-video" / "modal_deploy.py"
        readme_path = repo_root / "ml" / "vton-video" / "README.md"

        assert nb_path.is_file()
        assert modal_path.is_file()
        assert readme_path.is_file()

        with nb_path.open("r", encoding="utf-8") as fh:
            nb = json.load(fh)
        assert nb["nbformat"] == 4
        code_cells = [c for c in nb["cells"] if c.get("cell_type") == "code"]
        assert len(code_cells) == 4
        for cell in code_cells:
            src = "".join(cell["source"])
            ast.parse(src)

        joined_nb = "\n".join("".join(c["source"]) for c in code_cells)
        assert "nvidia-smi" in joined_nb
        assert "zhengchong/CatVTON" in joined_nb
        assert "madebyollin/taesd" in joined_nb
        assert "TRYON_LIVE_VIDEO_PROVIDER=remote_gpu" in joined_nb
        assert "REMOTE_STREAM_VTON_URL=" in joined_nb
        assert '"/v1/video-vton/stream/offer"' in joined_nb
        assert '"/v1/video-vton/stream/{session_id}/hot-swap"' in joined_nb
        assert '"/v1/video-vton/stream/{session_id}/frame"' in joined_nb

        # Also parse the embedded standalone FastAPI worker source inside Cell 4!
        cell4_tree = ast.parse("".join(code_cells[3]["source"]))
        embedded_srcs = [
            node.value
            for node in ast.walk(cell4_tree)
            if isinstance(node, ast.Constant)
            and isinstance(node.value, str)
            and "FastAPI(" in node.value
        ]
        assert len(embedded_srcs) == 1
        ast.parse(embedded_srcs[0], filename="kaggle_cell4_standalone_main.py")

        modal_src = modal_path.read_text(encoding="utf-8")
        ast.parse(modal_src)
        assert "IDLE_AUTO_SLEEP_SECONDS = 60" in modal_src
        assert "mattmdjaga/segformer_b2_clothes" in modal_src
        assert "latent-consistency/lcm-lora-sdv1-5" in modal_src

        # Verify Kaggle Cell 3 downloads all 5 repos into /tmp/tryvibe-models & Cell 4 exposes new telemetry + :3001 instructions
        cell3_src = "".join(code_cells[2]["source"])
        assert "mattmdjaga/segformer_b2_clothes" in cell3_src
        assert "latent-consistency/lcm-lora-sdv1-5" in cell3_src
        assert "/tmp/tryvibe-models" in cell3_src

        cell4_src = "".join(code_cells[3]["source"])
        assert "gpuCount" in cell4_src
        assert "dualGpuActive" in cell4_src
        assert "occlusionMaskReady" in cell4_src
        assert "lcmLoraLoaded" in cell4_src
        assert "3001" in cell4_src and "AI Ops & Health" in cell4_src

    def test_dual_gpu_round_robin_least_busy_temporal_ema_and_evict_zeroization(
        self, tmp_path: Path
    ) -> None:
        settings = _build_settings(tmp_path)

        class _FakeCudaLatent:
            def __init__(self, device_name: str, value: float) -> None:
                self.device_name = device_name
                self.value = value
                self.zeroized = False

            def zero_(self) -> None:
                self.value = 0.0
                self.zeroized = True

        class _FakeReplica:
            def __init__(self, idx: int) -> None:
                self.device_index = idx
                self.device_name = f"cuda:{idx}"
                self.in_flight = 0
                self.is_loaded = True
                self.lcm_lora_loaded = True
                self.calls: list[tuple[str, int]] = []
                self.cache: dict[str, dict[str, Any]] = {}

            def transform_frame(
                self,
                *,
                frame_rgb: np.ndarray,
                garment_rgb: np.ndarray,
                cloth_type: str,
                session_id: str,
                swap_generation: int,
            ) -> tuple[np.ndarray, int, bool]:
                del cloth_type
                self.calls.append((session_id, swap_generation))
                ent = self.cache.get(session_id)
                if ent is not None and ent["swap_generation"] == swap_generation:
                    cache_hit = True
                else:
                    if ent is not None:
                        ent["latent"].zero_()
                    lat = _FakeCudaLatent(self.device_name, float(garment_rgb.mean()))
                    self.cache[session_id] = {"swap_generation": swap_generation, "latent": lat}
                    cache_hit = False

                # Emit a distinctive per-frame synthesis value so Temporal EMA blending is exact & verifiable
                synth_val = 200 if len(self.calls) % 2 == 1 else 100
                if swap_generation > 0:
                    synth_val = 50
                out = np.full_like(frame_rgb, synth_val, dtype=np.uint8)
                return out, 3600 + self.device_index * 100, cache_hit

            def evict_session(self, session_id: str) -> None:
                ent = self.cache.pop(session_id, None)
                if ent is not None:
                    ent["latent"].zero_()

            def unload(self) -> None:
                for sid in list(self.cache.keys()):
                    self.evict_session(sid)
                self.is_loaded = False

        created_replicas: list[_FakeReplica] = []

        def _make_replica(idx: int) -> _FakeReplica:
            rep = _FakeReplica(idx)
            created_replicas.append(rep)
            return rep

        pool = _neural_mod._DiffusersCatVtonTaesdBackend(
            settings,
            device_count_probe=lambda: 2,
            replica_factory=_make_replica,
        )

        garment = np.full((32, 32, 3), 180, dtype=np.uint8)
        f_t0 = np.full((32, 32, 3), 120, dtype=np.uint8)

        # Frame 1 -> cuda:0 (cache miss on cuda:0, synth=200)
        out1, peak1, hit1 = pool.transform_frame(
            frame_rgb=f_t0,
            garment_rgb=garment,
            cloth_type="upper",
            session_id="dual-sess",
            swap_generation=0,
        )
        assert len(created_replicas) == 2
        assert peak1 == 3600
        assert hit1 is False
        assert int(out1[0, 0, 0]) == 200

        # Frame 2 -> cuda:1 via Round-Robin!
        # Left half is static (`|frame_t - frame_{t-1}| == 0 < 14`) -> blends 0.18 * 200 + 0.82 * 200 = 200
        # Let's test Frame 3 (where replica 0 emits synth=100) with static left half vs moving right half!
        out2, peak2, hit2 = pool.transform_frame(
            frame_rgb=f_t0,
            garment_rgb=garment,
            cloth_type="upper",
            session_id="dual-sess",
            swap_generation=0,
        )
        assert peak2 == 3700  # Dispatched to cuda:1!
        assert hit2 is False  # First visit on cuda:1 populates cuda:1's independent latent cache
        assert int(out2[0, 0, 0]) == 200

        # Frame 3 -> cuda:0 (cache HIT on cuda:0; replica emits synth=100, prev_out=200):
        # Left half has 0 motion (`|120 - 120| = 0 < 14`) -> 0.82 * 100 + 0.18 * 200 = 118!
        # Right half has high motion (`|160 - 120| = 40 >= 14`) -> 1.0 * 100 + 0.0 * 200 = 100 (zero ghosting)!
        f_t2 = f_t0.copy()
        f_t2[:, 16:, :] = 160
        out3, peak3, hit3 = pool.transform_frame(
            frame_rgb=f_t2,
            garment_rgb=garment,
            cloth_type="upper",
            session_id="dual-sess",
            swap_generation=0,
        )
        assert peak3 == 3600  # Back to cuda:0!
        assert hit3 is True
        assert int(out3[8, 4, 0]) == 118   # Static pixel smoothed by 0.18 temporal EMA!
        assert int(out3[8, 24, 0]) == 100  # Moving pixel gets 100% fresh synthesis!

        # Frame 4 -> Least-busy routing: mark cuda:1 busy (`in_flight = 1`) when cursor points to cuda:1 -> routes to cuda:0!
        created_replicas[1].in_flight = 1
        try:
            _, peak4, hit4 = pool.transform_frame(
                frame_rgb=f_t2,
                garment_rgb=garment,
                cloth_type="upper",
                session_id="dual-sess",
                swap_generation=0,
            )
            assert peak4 == 3600  # Least-busy cuda:0 selected instead of busy cuda:1!
            assert hit4 is True
        finally:
            created_replicas[1].in_flight = 0

        # Capture references to both GPU replicas' latents and temporal EMA arrays BEFORE eviction
        lat_gpu0 = created_replicas[0].cache["dual-sess"]["latent"]
        lat_gpu1 = created_replicas[1].cache["dual-sess"]["latent"]
        temp_entry = pool._temporal_state["dual-sess"]
        prev_in_ref = temp_entry["prev_input_rgb"]
        prev_out_ref = temp_entry["prev_out_rgb"]
        assert lat_gpu0.zeroized is False and lat_gpu1.zeroized is False
        assert int(prev_in_ref.sum()) > 0 and int(prev_out_ref.sum()) > 0

        # Evict session -> BOTH replicas' latents AND temporal EMA buffers are zeroized!
        pool.evict_session("dual-sess")
        assert lat_gpu0.zeroized is True
        assert lat_gpu1.zeroized is True
        assert "dual-sess" not in created_replicas[0].cache
        assert "dual-sess" not in created_replicas[1].cache
        assert "dual-sess" not in pool._temporal_state
        assert int(prev_in_ref.sum()) == 0
        assert int(prev_out_ref.sum()) == 0

        # Single-GPU degradation check: `device_count_probe=1` creates exactly 1 replica (`cuda:0`)
        single_replicas: list[_FakeReplica] = []
        single_pool = _neural_mod._DiffusersCatVtonTaesdBackend(
            settings,
            device_count_probe=lambda: 1,
            replica_factory=lambda i: (single_replicas.append(_FakeReplica(i)) or single_replicas[-1]),
        )
        single_pool.transform_frame(
            frame_rgb=f_t0,
            garment_rgb=garment,
            cloth_type="upper",
            session_id="single-sess",
            swap_generation=0,
        )
        assert len(single_replicas) == 1
        assert single_replicas[0].device_name == "cuda:0"

    def test_dynamic_body_tracking_and_foreground_hand_phone_occlusion_mask(self) -> None:
        h, w = 512, 384
        # Build synthetic live mirror frame: neutral wall + off-center person (stepped right around x=240)
        # wearing a royal-blue shirt while holding a dark rectangular iPhone + skin-tone fingers in front of chest!
        frame = np.full((h, w, 3), (236, 234, 230), dtype=np.uint8)

        # Face oval around (x=240, y=72)
        yy, xx = np.ogrid[:h, :w]
        face_mask = (((xx - 240) / 28.0) ** 2 + ((yy - 72) / 34.0) ** 2) <= 1.0
        frame[face_mask] = (222, 176, 148)

        # Off-center blue shirt torso [x=155..325, y=118..372]
        frame[118:372, 155:325] = (38, 72, 148)

        # Sharp-edged obsidian iPhone held in front of chest [x=224..266, y=196..278]
        frame[196:278, 224:266] = (16, 18, 24)
        # Skin-tone fingers/hand gripping the left side of the phone [x=202..226, y=222..258]
        frame[222:258, 202:226] = (222, 176, 148)

        # 1) Fallback path (no SegFormer weights): tracks off-center torso AND carves out face + phone + hand!
        bmask_fb, alpha_fb = _neural_mod.build_stream_frame_mask(frame, w, h, "upper", segformer_bundle=None)
        assert bmask_fb.shape == (h, w)
        assert alpha_fb.shape == (h, w, 1)
        assert int(bmask_fb[72, 240]) == 0             # Face protected!
        assert float(alpha_fb[72, 240, 0]) == 0.0
        assert int(bmask_fb[160, 185]) == 255          # Surrounding off-center blue shirt masked for synthesis!
        assert int(bmask_fb[160, 295]) == 255          # Right shoulder tracked!
        assert int(bmask_fb[236, 245]) == 0            # Smartphone center carved out (`mask == 0`)!
        assert float(alpha_fb[236, 245, 0]) == 0.0
        assert int(bmask_fb[240, 212]) == 0            # Fingers/hand gripping phone carved out (`mask == 0`)!
        assert float(alpha_fb[240, 212, 0]) == 0.0

        # 2) SegFormer-B2 ATR-18 path: tracks semantic Upper-clothes (4) + outer arm (15) while carving out
        #    Face (11), Sunglasses (3), Bag/Phone (16), AND forearm (14) crossing inside chest!
        def _fake_segformer(_rgb: np.ndarray, sw: int, sh: int) -> np.ndarray:
            seg = np.zeros((sh, sw), dtype=np.uint8)
            seg[38:106, 212:268] = 11       # Face (11)
            seg[58:74, 218:262] = 3         # Sunglasses (3)
            seg[118:372, 155:325] = 4       # Upper-clothes (4)
            seg[140:320, 325:348] = 15      # Outer Right-arm (15) -> sleeve synthesis allowed
            seg[220:262, 198:226] = 14      # Forearm/hand (14) crossing INSIDE chest core -> protected!
            seg[196:278, 224:266] = 16      # Bag/handheld object (16) -> protected!
            return seg

        bmask_seg, alpha_seg = _neural_mod.build_stream_frame_mask(
            frame, w, h, "upper", segformer_bundle=_fake_segformer
        )
        assert int(bmask_seg[160, 185]) == 255         # Semantic Upper-clothes masked!
        assert int(bmask_seg[200, 336]) == 255         # Outer lateral arm included for sleeve fit!
        assert int(bmask_seg[66, 240]) == 0            # Face + Sunglasses protected!
        assert int(bmask_seg[236, 245]) == 0           # Bag/Phone (16) protected!
        assert int(bmask_seg[240, 212]) == 0           # Inner-chest hand/forearm (14) protected!
        assert float(alpha_seg[236, 245, 0]) == 0.0

    def test_health_exposes_dual_gpu_occlusion_and_lcm_lora_telemetry(
        self, tmp_path: Path
    ) -> None:
        settings = _build_settings(tmp_path)

        # 1) 4 GB single GPU without weights -> gpuCount=1, dualGpuActive=False, occlusionMaskReady=False, lcmLoraLoaded=False
        app_4gb = create_video_worker_app(settings=settings, gpu_probe=_gpu_4gb)
        with TestClient(app_4gb) as client:
            h_4gb = client.get("/health").json()
            assert h_4gb["ok"] is True
            assert h_4gb["gpuCount"] == 1
            assert h_4gb["dualGpuActive"] is False
            assert h_4gb["occlusionMaskReady"] is False
            assert h_4gb["lcmLoraLoaded"] is False

        # 2) Populate base CatVTON + TAESD + SD1.5 weights on 1x Colab T4 -> gpuCount=1, dualGpuActive=False, occlusionMaskReady=True, lcmLoraLoaded=False
        (settings.catvton_dir / "mix-48k-1024" / "attention").mkdir(parents=True, exist_ok=True)
        (settings.catvton_dir / "mix-48k-1024" / "attention" / "model.safetensors").write_bytes(b"CATVTON")
        settings.taesd_dir.mkdir(parents=True, exist_ok=True)
        (settings.taesd_dir / "diffusion_pytorch_model.safetensors").write_bytes(b"TAESD")
        (settings.sd15_inpaint_dir / "unet").mkdir(parents=True, exist_ok=True)
        (settings.sd15_inpaint_dir / "unet" / "config.json").write_text("{}", encoding="utf-8")

        app_1x_t4 = create_video_worker_app(settings=settings, gpu_probe=_gpu_colab_t4_ecc)
        with TestClient(app_1x_t4) as client:
            h_1x = client.get("/health").json()
            assert h_1x["gpuCount"] == 1
            assert h_1x["dualGpuActive"] is False
            assert h_1x["frameTunnelReady"] is True
            assert h_1x["occlusionMaskReady"] is True
            assert h_1x["lcmLoraLoaded"] is False

        # 3) Populate SegFormer-B2 + LCM-LoRA on Kaggle 2x T4 -> gpuCount=2, dualGpuActive=True, occlusionMaskReady=True, lcmLoraLoaded=True
        settings.segformer_b2_dir.mkdir(parents=True, exist_ok=True)
        (settings.segformer_b2_dir / "config.json").write_text("{}", encoding="utf-8")
        (settings.segformer_b2_dir / "model.safetensors").write_bytes(b"SEGFORMER")
        settings.lcm_lora_dir.mkdir(parents=True, exist_ok=True)
        (settings.lcm_lora_dir / "pytorch_lora_weights.safetensors").write_bytes(b"LCMLORA")

        app_2x_t4 = create_video_worker_app(settings=settings, gpu_probe=_gpu_kaggle_2x_t4)
        with TestClient(app_2x_t4) as client:
            h_2x = client.get("/health").json()
            assert h_2x["gpuName"] == "2x Tesla T4"
            assert h_2x["gpuCount"] == 2
            assert h_2x["dualGpuActive"] is True
            assert h_2x["vramTotalMb"] == 30218
            assert h_2x["frameTunnelReady"] is True
            assert h_2x["occlusionMaskReady"] is True
            assert h_2x["lcmLoraLoaded"] is True


