from __future__ import annotations

import asyncio
import base64
import importlib.util
import io
import sys
from pathlib import Path
from types import ModuleType
from typing import Any

import numpy as np
import pytest
import yaml
from fastapi.testclient import TestClient
from PIL import Image

REPO_ROOT = Path(__file__).resolve().parents[3]
VIDEO_WORKER_ROOT = Path(__file__).resolve().parents[1]
COMPOSE_GPU_PATH = REPO_ROOT / "infra" / "docker" / "docker-compose.video-gpu.yml"


def _load_isolated_video_worker_pkg() -> ModuleType:
    """
    Load `services/ai-tryon-video-worker/app` under a dedicated package namespace so
    co-executing pytest with `services/ai-tryon/tests/*` NEVER collides on `sys.modules["app"]`.
    """
    pkg_name = "tryvibe_video_worker_app"
    if pkg_name in sys.modules:
        return sys.modules[pkg_name]

    app_dir = VIDEO_WORKER_ROOT / "app"
    init_file = app_dir / "__init__.py"
    spec = importlib.util.spec_from_file_location(
        pkg_name,
        init_file,
        submodule_search_locations=[str(app_dir)],
    )
    assert spec is not None and spec.loader is not None
    pkg = importlib.util.module_from_spec(spec)
    sys.modules[pkg_name] = pkg
    spec.loader.exec_module(pkg)
    return pkg


_pkg = _load_isolated_video_worker_pkg()
_cfg_mod = importlib.import_module("tryvibe_video_worker_app.config")
_gpu_mod = importlib.import_module("tryvibe_video_worker_app.gpu_probe")
_sec_mod = importlib.import_module("tryvibe_video_worker_app.security")
_webrtc_mod = importlib.import_module("tryvibe_video_worker_app.webrtc_session")
_motion_mod = importlib.import_module("tryvibe_video_worker_app.motion_clip_engine")
_main_mod = importlib.import_module("tryvibe_video_worker_app.main")

VideoWorkerSettings = _cfg_mod.VideoWorkerSettings
GpuHardwareInfo = _gpu_mod.GpuHardwareInfo
WORKER_SECRET_HEADER = _sec_mod.WORKER_SECRET_HEADER
WebRTCLiveVideoManager = _webrtc_mod.WebRTCLiveVideoManager
MotionClipEngine = _motion_mod.MotionClipEngine
create_video_worker_app = _main_mod.create_video_worker_app


def _make_png_b64(color: tuple[int, int, int] = (176, 36, 48), size: tuple[int, int] = (64, 80)) -> str:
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
        "worker_secret": "test-video-vton-secret-2026",
        "max_stream_seconds": 40,
        "min_vram_gb": 20.0,
        "live_engine_mode": "stream_vton_trt",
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
        vram_free_mb=3200,
        cuda_available=True,
        torch_available=True,
        aiortc_available=True,
        av_available=True,
        diffusers_available=True,
        tensorrt_available=False,
    )


def _gpu_24gb(*, aiortc_available: bool = True) -> Any:
    return GpuHardwareInfo(
        gpu_name="NVIDIA GeForce RTX 4090",
        vram_total_mb=24576,
        vram_free_mb=22400,
        cuda_available=True,
        torch_available=True,
        aiortc_available=aiortc_available,
        av_available=True,
        diffusers_available=True,
        tensorrt_available=True,
    )


class _MockPeerHandle:
    def __init__(self, session_id: str) -> None:
        self.session_id = session_id
        self.closed = False
        self.track_stopped = False


class _MockLivePeerBackend:
    engine_name = "stream_vton_trt_mock"

    def __init__(self) -> None:
        self.negotiated_sessions: list[str] = []
        self.hot_swaps: list[tuple[str, int, str]] = []
        self.closed_peers: list[_MockPeerHandle] = []

    async def negotiate_offer(
        self,
        *,
        session: Any,
        sdp: str,
        sdp_type: str,
        ice_servers: list[dict[str, Any]],
    ) -> tuple[str, str, _MockPeerHandle]:
        del sdp, sdp_type, ice_servers
        self.negotiated_sessions.append(session.session_id)
        handle = _MockPeerHandle(session.session_id)
        answer_sdp = (
            "v=0\r\n"
            "o=- 987654321 2 IN IP4 127.0.0.1\r\n"
            "s=TryVibe-StreamVTON-Answer\r\n"
            "t=0 0\r\n"
        )
        return answer_sdp, "answer", handle

    async def on_hot_swap(self, session: Any) -> None:
        self.hot_swaps.append((session.session_id, session.hot_swap_count, session.garment_name))

    async def close_peer(self, peer_handle: Any) -> None:
        if isinstance(peer_handle, _MockPeerHandle):
            peer_handle.track_stopped = True
            peer_handle.closed = True
            self.closed_peers.append(peer_handle)


class _MockMotionPipeline:
    def __init__(self, engine_name: str, vram_peak_mb: int = 14800) -> None:
        self.engine_name = engine_name
        self.vram_peak_mb = vram_peak_mb
        self.calls: list[dict[str, Any]] = []

    def synthesize_frames(
        self,
        *,
        frames_rgb: list[np.ndarray],
        garment_rgb: np.ndarray,
        cloth_type: str,
        fps: int,
    ) -> tuple[list[np.ndarray], int]:
        self.calls.append(
            {
                "frame_count": len(frames_rgb),
                "garment_shape": garment_rgb.shape,
                "cloth_type": cloth_type,
                "fps": fps,
            }
        )
        # Produce deterministic clean output frames (tinted slightly toward garment mean)
        out = [frame.copy() for frame in frames_rgb]
        return out, self.vram_peak_mb


class TestVideoWorkerContract:
    def test_health_telemetry_reflects_vram_weights_and_hard_40s_cap(self, tmp_path: Path) -> None:
        # 1) 4 GB laptop GPU + missing weights -> webrtcReady=False, motionClipReady=False, maxStreamSeconds=40
        settings = _build_settings(tmp_path, max_stream_seconds=999)
        assert settings.max_stream_seconds == 40  # Hard clamped by validator!

        app_4gb = create_video_worker_app(settings=settings, gpu_probe=_gpu_4gb)
        with TestClient(app_4gb) as client:
            resp = client.get("/health")
            assert resp.status_code == 200
            data = resp.json()
            assert data["ok"] is True
            assert data["gpuName"] == "NVIDIA GeForce RTX 3050 Ti Laptop GPU"
            assert data["vramTotalMb"] == 4096
            assert data["vramFreeMb"] == 3200
            assert data["vramTotalGb"] == 4.0
            assert data["minVramGb"] == 20.0
            assert data["webrtcReady"] is False
            assert data["motionClipReady"] is False
            assert data["supportedBackends"] == [
                "stream_vton_trt",
                "catv2ton_clip",
                "magic_tryon_clip",
            ]
            assert data["activeSessions"] == 0
            assert data["maxStreamSeconds"] == 40
            assert data["targetFps"] == 20
            assert data["resolution"] == 720
            assert len(data["missingWeights"]) == 3

        # 2) 24 GB RTX 4090 + installed checkpoints -> webrtcReady=True, motionClipReady=True
        settings.stream_vton_trt_dir.mkdir(parents=True, exist_ok=True)
        (settings.stream_vton_trt_dir / "unet_fp16.engine").write_bytes(b"TRT")
        settings.catv2ton_dir.mkdir(parents=True, exist_ok=True)
        (settings.catv2ton_dir / "model_index.json").write_text("{}", encoding="utf-8")

        app_24gb = create_video_worker_app(settings=settings, gpu_probe=_gpu_24gb)
        with TestClient(app_24gb) as client:
            data = client.get("/health").json()
            assert data["gpuName"] == "NVIDIA GeForce RTX 4090"
            assert data["vramTotalMb"] == 24576
            assert data["webrtcReady"] is True
            assert data["motionClipReady"] is True
            assert data["maxStreamSeconds"] == 40

    def test_constant_time_secret_enforced_on_all_non_health_endpoints(self, tmp_path: Path) -> None:
        settings = _build_settings(tmp_path)
        app = create_video_worker_app(settings=settings, gpu_probe=_gpu_24gb)
        offer_body = {"sdp": "v=0\r\n", "type": "offer"}
        swap_body = {"garmentImageB64": _make_png_b64()}
        clip_body = {"framesB64": [_make_png_b64()], "garmentImageB64": _make_png_b64()}

        with TestClient(app) as client:
            # Missing secret on every non-health endpoint -> 401 INVALID_WORKER_SECRET
            for method, path, payload in (
                ("POST", "/v1/video-vton/stream/offer", offer_body),
                ("POST", "/v1/video-vton/stream/sess-1/frame", {"frameB64": _make_png_b64()}),
                ("POST", "/v1/video-vton/stream/sess-1/hot-swap", swap_body),
                ("DELETE", "/v1/video-vton/stream/sess-1", None),
                ("POST", "/v1/video-vton/motion-clip", clip_body),
            ):
                r_missing = client.request(method, path, json=payload)
                assert r_missing.status_code == 401
                assert r_missing.json()["code"] == "INVALID_WORKER_SECRET"

                r_bad = client.request(
                    method,
                    path,
                    json=payload,
                    headers={WORKER_SECRET_HEADER: "wrong-secret"},
                )
                assert r_bad.status_code == 401
                assert r_bad.json()["code"] == "INVALID_WORKER_SECRET"

        # Fail-closed when worker_secret is empty
        empty_secret_settings = _build_settings(tmp_path, worker_secret="")
        app_closed = create_video_worker_app(settings=empty_secret_settings, gpu_probe=_gpu_24gb)
        with TestClient(app_closed) as client:
            r_fc = client.post(
                "/v1/video-vton/stream/offer",
                json=offer_body,
                headers={WORKER_SECRET_HEADER: ""},
            )
            assert r_fc.status_code == 401
            assert r_fc.json()["code"] == "INVALID_WORKER_SECRET"

    def test_honest_503_on_insufficient_vram_and_missing_weights_zero_fake_overlay(
        self, tmp_path: Path
    ) -> None:
        settings = _build_settings(tmp_path)
        headers = {WORKER_SECRET_HEADER: settings.worker_secret}
        garment_b64 = _make_png_b64()
        frame_b64 = _make_png_b64((220, 195, 175))

        # 1) < 20 GB VRAM -> 503 REMOTE_GPU_INSUFFICIENT_VRAM on BOTH offer & motion-clip
        app_4gb = create_video_worker_app(settings=settings, gpu_probe=_gpu_4gb)
        with TestClient(app_4gb) as client:
            r_offer = client.post(
                "/v1/video-vton/stream/offer",
                headers=headers,
                json={"sdp": "v=0\r\n", "garmentImageB64": garment_b64, "maxStreamSeconds": 200},
            )
            assert r_offer.status_code == 503
            body = r_offer.json()
            assert body["ok"] is False
            assert body["code"] == "REMOTE_GPU_INSUFFICIENT_VRAM"
            assert body["streamMaxSeconds"] == 40
            assert body["minVramGb"] == 20.0
            assert body["fallbackMode"] == "SELF_HOSTED_OFFLINE_HD"

            r_clip = client.post(
                "/v1/video-vton/motion-clip",
                headers=headers,
                json={"framesB64": [frame_b64, frame_b64], "garmentImageB64": garment_b64},
            )
            assert r_clip.status_code == 503
            assert r_clip.json()["code"] == "REMOTE_GPU_INSUFFICIENT_VRAM"

        # 2) 24 GB VRAM WITHOUT installed checkpoints -> 503 VIDEO_WEIGHTS_NOT_INSTALLED + downloadGuide
        app_24gb_no_weights = create_video_worker_app(settings=settings, gpu_probe=_gpu_24gb)
        with TestClient(app_24gb_no_weights) as client:
            r_offer_w = client.post(
                "/v1/video-vton/stream/offer",
                headers=headers,
                json={"sdp": "v=0\r\n", "garmentImageB64": garment_b64},
            )
            assert r_offer_w.status_code == 503
            offer_w_json = r_offer_w.json()
            assert offer_w_json["code"] == "VIDEO_WEIGHTS_NOT_INSTALLED"
            assert offer_w_json["missingWeights"]
            assert "command" in offer_w_json["downloadGuide"]

            for eng_name, expected_repo in (
                ("catv2ton", "zhengchong/CatV2TON"),
                ("magic_tryon", "vivoCameraResearch/Magic-TryOn"),
            ):
                r_clip_w = client.post(
                    "/v1/video-vton/motion-clip",
                    headers=headers,
                    json={
                        "framesB64": [frame_b64, frame_b64],
                        "garmentImageB64": garment_b64,
                        "engine": eng_name,
                    },
                )
                assert r_clip_w.status_code == 503
                clip_w_json = r_clip_w.json()
                assert clip_w_json["code"] == "VIDEO_WEIGHTS_NOT_INSTALLED"
                assert clip_w_json["downloadGuide"]["repo"] == expected_repo

    def test_webrtc_offer_hotswap_and_teardown_lifecycle_with_zero_disk_retention(
        self, tmp_path: Path
    ) -> None:
        settings = _build_settings(tmp_path)
        headers = {WORKER_SECRET_HEADER: settings.worker_secret}
        mock_backend = _MockLivePeerBackend()
        manager = WebRTCLiveVideoManager(
            settings=settings,
            gpu_probe=_gpu_24gb,
            peer_backend=mock_backend,
        )
        app = create_video_worker_app(
            settings=settings,
            gpu_probe=_gpu_24gb,
            webrtc_manager=manager,
        )

        garment_1 = _make_png_b64((180, 32, 42))
        garment_2 = _make_png_b64((28, 46, 84))
        garment_3 = _make_png_b64((214, 198, 174))

        with TestClient(app) as client:
            # 1) Offer with oversized requested duration -> clamped strictly to 40s
            r_offer = client.post(
                "/v1/video-vton/stream/offer",
                headers=headers,
                json={
                    "sessionId": "live-sess-001",
                    "sdp": "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n",
                    "type": "offer",
                    "garmentImageB64": garment_1,
                    "garmentName": "Crimson Satin Gown",
                    "clothType": "overall",
                    "maxStreamSeconds": 3600,
                },
            )
            assert r_offer.status_code == 200
            assert r_offer.headers["x-tryon-stream-max-seconds"] == "40"
            offer_data = r_offer.json()
            assert offer_data["ok"] is True
            assert offer_data["sessionId"] == "live-sess-001"
            assert offer_data["type"] == "answer"
            assert offer_data["streamMaxSeconds"] == 40
            assert offer_data["hotSwapCount"] == 0
            original_pc_id = offer_data["peerConnectionId"]

            # Health reports activeSessions == 1
            assert client.get("/health").json()["activeSessions"] == 1

            # Capture reference to original garment buffer so we verify zeroization on hot-swap!
            active_session = manager.get_session("live-sess-001")
            assert active_session is not None
            first_garment_buf = active_session.garment_buffer
            assert first_garment_buf is not None and len(first_garment_buf) > 0

            # 2) Hot-swap #1 preserves peer connection, emits 180ms token, zeroizes old garment!
            r_swap1 = client.post(
                "/v1/video-vton/stream/live-sess-001/hot-swap",
                headers=headers,
                json={
                    "garmentImageB64": garment_2,
                    "garmentName": "Navy Cashmere Coat",
                    "clothType": "outerwear",
                },
            )
            assert r_swap1.status_code == 200
            assert r_swap1.headers["x-tryon-hot-swap-count"] == "1"
            assert r_swap1.headers["x-tryon-transition-ms"] == "180"
            swap1 = r_swap1.json()
            assert swap1["peerConnectionId"] == original_pc_id
            assert swap1["peerConnectionPreserved"] is True
            assert swap1["hotSwapCount"] == 1
            assert swap1["transitionMs"] == 180
            assert swap1["transitionToken"].startswith("hs_")
            assert len(first_garment_buf) == 0  # Zeroized & cleared!
            assert len(mock_backend.closed_peers) == 0  # Peer connection NEVER dropped!

            # 3) Hot-swap #2 increments counter cleanly
            r_swap2 = client.post(
                "/v1/video-vton/stream/live-sess-001/hot-swap",
                headers=headers,
                json={
                    "garmentImageB64": garment_3,
                    "garmentName": "Ivory Silk Blouse",
                    "clothType": "upper",
                },
            )
            assert r_swap2.status_code == 200
            assert r_swap2.json()["hotSwapCount"] == 2
            assert r_swap2.json()["peerConnectionId"] == original_pc_id
            assert r_swap2.json()["transitionToken"] != swap1["transitionToken"]

            # 4) Reject spoofed magic bytes & SSRF garmentImageUrl during hot-swap
            r_bad_magic = client.post(
                "/v1/video-vton/stream/live-sess-001/hot-swap",
                headers=headers,
                json={"garmentImageB64": base64.b64encode(b"<html>evil</html>").decode("ascii")},
            )
            assert r_bad_magic.status_code == 400
            assert r_bad_magic.json()["code"] == "INVALID_IMAGE_MAGIC_BYTES"

            r_ssrf = client.post(
                "/v1/video-vton/stream/live-sess-001/hot-swap",
                headers=headers,
                json={"garmentImageUrl": "http://169.254.169.254/latest/meta-data/"},
            )
            assert r_ssrf.status_code == 400
            assert r_ssrf.json()["code"] == "SSRF_URL_BLOCKED"

            # 5) Immediate DELETE teardown closes peer & zeroizes memory
            last_buf = active_session.garment_buffer
            r_del = client.delete("/v1/video-vton/stream/live-sess-001", headers=headers)
            assert r_del.status_code == 200
            del_data = r_del.json()
            assert del_data["closed"] is True
            assert del_data["memoryZeroized"] is True
            assert len(mock_backend.closed_peers) == 1
            assert mock_backend.closed_peers[0].closed is True
            assert mock_backend.closed_peers[0].track_stopped is True
            assert last_buf is not None and len(last_buf) == 0
            assert client.get("/health").json()["activeSessions"] == 0

        # Confirm ZERO user/garment files written to scratch tmp directory
        assert list((tmp_path / "tmp").iterdir()) == []

    @pytest.mark.asyncio
    async def test_server_side_circuit_breaker_auto_closes_peer_and_zeroizes_ram(
        self, tmp_path: Path
    ) -> None:
        settings = _build_settings(tmp_path)
        mock_backend = _MockLivePeerBackend()
        manager = WebRTCLiveVideoManager(
            settings=settings,
            gpu_probe=_gpu_24gb,
            peer_backend=mock_backend,
            timer_seconds_override=0.06,  # Fast deterministic firing of real asyncio breaker
        )

        res = await manager.handle_offer(
            sdp="v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n",
            session_id="cb-sess-40s",
            garment_image_b64=_make_png_b64(),
            max_stream_seconds=999,
        )
        assert res["streamMaxSeconds"] == 40
        assert manager.active_session_count == 1
        sess = manager.get_session("cb-sess-40s")
        assert sess is not None
        garment_buf = sess.garment_buffer
        assert garment_buf is not None and len(garment_buf) > 0

        # Wait slightly past the timer override -> breaker MUST auto-close peer & wipe RAM
        await asyncio.sleep(0.18)

        assert manager.active_session_count == 0
        assert manager.get_close_reason("cb-sess-40s") == "circuit_breaker_40s_expired"
        assert len(mock_backend.closed_peers) == 1
        assert mock_backend.closed_peers[0].closed is True
        assert mock_backend.closed_peers[0].track_stopped is True
        assert len(garment_buf) == 0

        # Hot-swap after expiry returns 410 STREAM_SESSION_EXPIRED
        with pytest.raises(_sec_mod.VideoWorkerError) as exc_info:
            await manager.hot_swap_garment(
                session_id="cb-sess-40s",
                garment_image_b64=_make_png_b64(),
            )
        assert exc_info.value.status_code == 410
        assert exc_info.value.code == "STREAM_SESSION_EXPIRED"

    def test_motion_clip_validation_magic_bytes_and_success_telemetry_headers(
        self, tmp_path: Path
    ) -> None:
        settings = _build_settings(tmp_path)
        headers = {WORKER_SECRET_HEADER: settings.worker_secret}
        cat_pipe = _MockMotionPipeline("catv2ton_dit_clip", vram_peak_mb=15200)
        magic_pipe = _MockMotionPipeline("magic_tryon_1_3b_turbo", vram_peak_mb=18900)
        motion_engine = MotionClipEngine(
            settings=settings,
            gpu_probe=_gpu_24gb,
            pipelines={"catv2ton": cat_pipe, "magic_tryon": magic_pipe},
        )
        app = create_video_worker_app(
            settings=settings,
            gpu_probe=_gpu_24gb,
            motion_clip_engine=motion_engine,
        )

        garment_b64 = _make_png_b64((150, 28, 38))
        frames = [_make_png_b64((200 + i * 2, 185, 170)) for i in range(8)]

        with TestClient(app) as client:
            # 1) > 120 frames -> 400 CLIP_FRAME_LIMIT_EXCEEDED
            r_too_many = client.post(
                "/v1/video-vton/motion-clip",
                headers=headers,
                json={"framesB64": [frames[0]] * 121, "garmentImageB64": garment_b64, "fps": 24},
            )
            assert r_too_many.status_code == 400
            assert r_too_many.json()["code"] == "CLIP_FRAME_LIMIT_EXCEEDED"

            # 2) > 5.0s duration -> 400 INVALID_CLIP_DURATION
            r_too_long = client.post(
                "/v1/video-vton/motion-clip",
                headers=headers,
                json={
                    "framesB64": frames,
                    "garmentImageB64": garment_b64,
                    "durationSeconds": 6.5,
                },
            )
            assert r_too_long.status_code == 400
            assert r_too_long.json()["code"] == "INVALID_CLIP_DURATION"

            # 3) Spoofed frame magic bytes -> 400 INVALID_IMAGE_MAGIC_BYTES
            r_bad_frame = client.post(
                "/v1/video-vton/motion-clip",
                headers=headers,
                json={
                    "framesB64": [base64.b64encode(b"NOT_A_PNG_AT_ALL_12345").decode("ascii")],
                    "garmentImageB64": garment_b64,
                },
            )
            assert r_bad_frame.status_code == 400
            assert r_bad_frame.json()["code"] == "INVALID_IMAGE_MAGIC_BYTES"

            # 4) Spoofed video clip magic bytes -> 400 INVALID_VIDEO_MAGIC_BYTES
            r_bad_vid = client.post(
                "/v1/video-vton/motion-clip",
                headers=headers,
                json={
                    "videoB64": base64.b64encode(b"<html>fake mp4 payload</html>").decode("ascii"),
                    "garmentImageB64": garment_b64,
                },
            )
            assert r_bad_vid.status_code == 400
            assert r_bad_vid.json()["code"] == "INVALID_VIDEO_MAGIC_BYTES"

            # 5) CatV2TON JSON MP4 success + telemetry headers + authentic MP4 ftyp magic bytes
            r_cat = client.post(
                "/v1/video-vton/motion-clip",
                headers=headers,
                json={
                    "framesB64": frames,
                    "garmentImageB64": garment_b64,
                    "clothType": "overall",
                    "engine": "catv2ton",
                    "fps": 16,
                    "outputFormat": "mp4",
                    "responseFormat": "json",
                },
            )
            assert r_cat.status_code == 200
            assert r_cat.headers["x-tryon-video-engine"] == "catv2ton_dit_clip"
            assert r_cat.headers["x-tryon-vram-peak-mb"] == "15200"
            assert r_cat.headers["x-tryon-frame-count"] == "8"
            assert r_cat.headers["x-tryon-video-fps"] == "16.00"
            assert int(r_cat.headers["x-tryon-latency-ms"]) >= 1
            cat_json = r_cat.json()
            assert cat_json["ok"] is True
            assert cat_json["contentType"] == "video/mp4"
            mp4_bytes = base64.b64decode(cat_json["videoB64"])
            assert mp4_bytes[4:8] == b"ftyp"

            # 6) MagicTryOn binary WebM success + authentic EBML header
            r_magic = client.post(
                "/v1/video-vton/motion-clip",
                headers=headers,
                json={
                    "framesB64": frames[:4],
                    "garmentImageB64": garment_b64,
                    "clothType": "upper",
                    "engine": "magic_tryon",
                    "fps": 16,
                    "outputFormat": "webm",
                    "responseFormat": "binary",
                },
            )
            assert r_magic.status_code == 200
            assert r_magic.headers["content-type"].startswith("video/webm")
            assert r_magic.headers["x-tryon-video-engine"] == "magic_tryon_1_3b_turbo"
            assert r_magic.headers["x-tryon-vram-peak-mb"] == "18900"
            assert r_magic.content[:4] == b"\x1a\x45\xdf\xa3"

        # Confirm ZERO user frame/video files written to disk
        assert list((tmp_path / "tmp").iterdir()) == []

    def test_docker_compose_video_gpu_enforces_nvidia_runtime_port_4029_and_no_hardcoded_secret(
        self,
    ) -> None:
        assert COMPOSE_GPU_PATH.is_file()
        raw_text = COMPOSE_GPU_PATH.read_text(encoding="utf-8")
        doc = yaml.safe_load(raw_text)
        svc = doc["services"]["ai-tryon-video-worker"]

        # Port 4029 exposed
        assert any("4029" in str(p) for p in svc["ports"])
        # NVIDIA GPU device reservation configured
        devices = svc["deploy"]["resources"]["reservations"]["devices"]
        assert any(
            d.get("driver") == "nvidia" and "gpu" in (d.get("capabilities") or [])
            for d in devices
        )
        # Healthcheck present targeting /health
        assert "/health" in " ".join(svc["healthcheck"]["test"])
        # Zero hardcoded secret (must require env substitution with :? error check)
        secret_expr = str(svc["environment"]["REMOTE_STREAM_VTON_SECRET"])
        assert secret_expr.startswith("${REMOTE_STREAM_VTON_SECRET:?")
        assert "tryvibe-vton-worker-secret-dev" not in raw_text
