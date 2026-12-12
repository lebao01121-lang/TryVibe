from __future__ import annotations

import base64
import importlib
import importlib.util
import io
import socket
import sys
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import numpy as np
import pytest
from PIL import Image

SERVICE_ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = Path(__file__).resolve().parents[3]
if str(SERVICE_ROOT) not in sys.path:
    sys.path.insert(0, str(SERVICE_ROOT))

from app.providers.remote_video_worker_client import (
    TRYON_STREAM_MAX_SECONDS,
    WORKER_SECRET_HEADER,
    RemoteVideoWorkerClient,
    RemoteVideoWorkerError,
    build_remote_video_worker_client_from_settings,
    validate_remote_video_worker_url,
)
from app.security.vton_security_shield import SsrfUrlBlockedError


def _load_video_worker_pkg() -> Any:
    pkg_name = "tryvibe_video_worker_app"
    if pkg_name not in sys.modules:
        app_dir = REPO_ROOT / "services" / "ai-tryon-video-worker" / "app"
        spec = importlib.util.spec_from_file_location(
            pkg_name,
            app_dir / "__init__.py",
            submodule_search_locations=[str(app_dir)],
        )
        assert spec is not None and spec.loader is not None
        pkg = importlib.util.module_from_spec(spec)
        sys.modules[pkg_name] = pkg
        spec.loader.exec_module(pkg)
    return (
        importlib.import_module(f"{pkg_name}.config"),
        importlib.import_module(f"{pkg_name}.gpu_probe"),
        importlib.import_module(f"{pkg_name}.webrtc_session"),
        importlib.import_module(f"{pkg_name}.motion_clip_engine"),
        importlib.import_module(f"{pkg_name}.main"),
    )


def _make_png_b64(color: tuple[int, int, int] = (170, 42, 54)) -> str:
    img = Image.new("RGB", (64, 80), color)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


def _fake_public_resolver(host: str, port: int, **_kwargs: Any) -> list[Any]:
    del host
    return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port))]


def _fake_metadata_rebind_resolver(host: str, port: int, **_kwargs: Any) -> list[Any]:
    del host
    return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("169.254.169.254", port))]


def _fake_private_rebind_resolver(host: str, port: int, **_kwargs: Any) -> list[Any]:
    del host
    return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("10.24.0.8", port))]


class _StubPeerBackend:
    engine_name = "stream_vton_trt_e2e"

    async def negotiate_offer(
        self, *, session: Any, sdp: str, sdp_type: str, ice_servers: list[dict[str, Any]]
    ) -> tuple[str, str, dict[str, Any]]:
        del sdp, sdp_type, ice_servers
        return (
            "v=0\r\no=- 12345 2 IN IP4 127.0.0.1\r\ns=Answer\r\nt=0 0\r\n",
            "answer",
            {"session": session.session_id, "closed": False},
        )

    async def on_hot_swap(self, session: Any) -> None:
        del session

    async def close_peer(self, peer_handle: Any) -> None:
        if isinstance(peer_handle, dict):
            peer_handle["closed"] = True


class _StubMotionPipeline:
    def __init__(self, name: str) -> None:
        self.engine_name = name

    def synthesize_frames(
        self,
        *,
        frames_rgb: list[np.ndarray],
        garment_rgb: np.ndarray,
        cloth_type: str,
        fps: int,
    ) -> tuple[list[np.ndarray], int]:
        del garment_rgb, cloth_type, fps
        return [f.copy() for f in frames_rgb], 16400


class TestRemoteVideoWorkerSsrfGuard:
    @pytest.mark.parametrize(
        "allowed_loopback",
        [
            "http://127.0.0.1:4029",
            "http://localhost:4029",
            "https://127.0.0.1:4029",
            "http://[::1]:4029",
        ],
    )
    def test_allows_explicit_loopback_origins(self, allowed_loopback: str) -> None:
        normalized = validate_remote_video_worker_url(allowed_loopback)
        assert normalized.startswith(("http://", "https://"))

    def test_allows_https_public_gpu_node_origin(self) -> None:
        normalized = validate_remote_video_worker_url(
            "https://rtx4090-node.tryvibe.example:4029/",
            resolver=_fake_public_resolver,
        )
        assert normalized == "https://rtx4090-node.tryvibe.example:4029"

    @pytest.mark.parametrize(
        "blocked_url",
        [
            "",
            "http://169.254.169.254/latest/meta-data/",
            "https://169.254.169.254:4029",
            "http://10.0.0.15:4029",
            "https://10.0.0.15:4029",
            "http://172.16.4.20:4029",
            "https://172.16.4.20:4029",
            "http://192.168.1.50:4029",
            "https://192.168.1.50:4029",
            "https://[fc00::1]:4029",
            "https://[fe80::1]:4029",
            "http://0.0.0.0:4029",
            "http://public-gpu.example.com:4029",  # Non-HTTPS remote blocked!
            "https://user:pass@public-gpu.example.com:4029",
            "https://public-gpu.example.com:4029?redirect=1",
            "file:///etc/passwd",
            "ftp://127.0.0.1:4029",
        ],
    )
    def test_blocks_metadata_private_subnets_non_https_and_malformed_urls(
        self, blocked_url: str
    ) -> None:
        with pytest.raises(SsrfUrlBlockedError):
            validate_remote_video_worker_url(blocked_url, resolver=_fake_public_resolver)

    def test_blocks_dns_rebinding_to_metadata_and_private_subnets(self) -> None:
        with pytest.raises(SsrfUrlBlockedError):
            validate_remote_video_worker_url(
                "https://rebind-meta.evil.example:4029",
                resolver=_fake_metadata_rebind_resolver,
            )
        with pytest.raises(SsrfUrlBlockedError):
            validate_remote_video_worker_url(
                "https://rebind-rfc1918.evil.example:4029",
                resolver=_fake_private_rebind_resolver,
            )

    @pytest.mark.asyncio
    async def test_blocks_http_redirect_ssrf_from_remote_worker(self) -> None:
        def _redirect_handler(_request: httpx.Request) -> httpx.Response:
            return httpx.Response(
                302,
                headers={"Location": "http://169.254.169.254/latest/meta-data/"},
            )

        async with httpx.AsyncClient(transport=httpx.MockTransport(_redirect_handler)) as mock_http:
            client = RemoteVideoWorkerClient(
                base_url="http://127.0.0.1:4029",
                worker_secret="top-secret-token",
                http_client=mock_http,
            )
            with pytest.raises(SsrfUrlBlockedError):
                await client.probe_health()


class TestRemoteVideoWorkerClientIntegration:
    @pytest.mark.asyncio
    async def test_full_end_to_end_contract_against_real_video_worker_asgi(
        self, tmp_path: Path
    ) -> None:
        cfg_mod, gpu_mod, webrtc_mod, motion_mod, main_mod = _load_video_worker_pkg()
        worker_secret = "tryvibe-stage2b-e2e-secret-999"
        settings = cfg_mod.VideoWorkerSettings(
            port=4029,
            worker_secret=worker_secret,
            max_stream_seconds=40,
            min_vram_gb=20.0,
            local_models_dir=str(tmp_path / "models"),
            tmp_dir=str(tmp_path / "tmp"),
        )
        gpu_24gb = lambda: gpu_mod.GpuHardwareInfo(  # noqa: E731
            gpu_name="NVIDIA GeForce RTX 4090",
            vram_total_mb=24576,
            vram_free_mb=21800,
            cuda_available=True,
            torch_available=True,
            aiortc_available=True,
            av_available=True,
            diffusers_available=True,
            tensorrt_available=True,
        )
        manager = webrtc_mod.WebRTCLiveVideoManager(
            settings=settings,
            gpu_probe=gpu_24gb,
            peer_backend=_StubPeerBackend(),
        )
        motion = motion_mod.MotionClipEngine(
            settings=settings,
            gpu_probe=gpu_24gb,
            pipelines={
                "catv2ton": _StubMotionPipeline("catv2ton_dit_clip"),
                "magic_tryon": _StubMotionPipeline("magic_tryon_1_3b_turbo"),
            },
        )
        video_app = main_mod.create_video_worker_app(
            settings=settings,
            gpu_probe=gpu_24gb,
            webrtc_manager=manager,
            motion_clip_engine=motion,
        )

        garment_1 = _make_png_b64((180, 34, 44))
        garment_2 = _make_png_b64((34, 52, 90))
        frames = [_make_png_b64((210, 190, 175)) for _ in range(6)]

        transport = httpx.ASGITransport(app=video_app)
        async with httpx.AsyncClient(transport=transport) as asgi_http:
            client = RemoteVideoWorkerClient(
                base_url="http://127.0.0.1:4029",
                worker_secret=worker_secret,
                timeout_seconds=15.0,
                http_client=asgi_http,
            )

            # 1) probe_health()
            health = await client.probe_health()
            assert health.ok is True
            assert health.gpu_name == "NVIDIA GeForce RTX 4090"
            assert health.vram_total_mb == 24576
            assert health.webrtc_ready is True
            assert health.motion_clip_ready is True
            assert health.max_stream_seconds == TRYON_STREAM_MAX_SECONDS
            assert health.to_dict()["maxStreamSeconds"] == 40

            # 2) forward_stream_offer() clamps >40s strictly to 40s
            offer = await client.forward_stream_offer(
                sdp="v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n",
                sdp_type="offer",
                session_id="e2e-live-01",
                garment_image_b64=garment_1,
                garment_name="Red Satin Dress",
                cloth_type="overall",
                max_stream_seconds=180,
            )
            assert offer.ok is True
            assert offer.session_id == "e2e-live-01"
            assert offer.sdp_type == "answer"
            assert offer.stream_max_seconds == 40
            assert offer.to_dict()["streamMaxSeconds"] == 40

            # 3) forward_hot_swap() increments count & emits 180ms transition token
            swap = await client.forward_hot_swap(
                session_id="e2e-live-01",
                garment_image_b64=garment_2,
                garment_name="Cashmere Blazer",
                cloth_type="outerwear",
            )
            assert swap.ok is True
            assert swap.hot_swap_count == 1
            assert swap.transition_ms == 180
            assert swap.transition_token.startswith("hs_")

            # Path traversal in session_id blocked client-side
            with pytest.raises(RemoteVideoWorkerError) as bad_sid:
                await client.forward_hot_swap("../etc/passwd", garment_2)
            assert bad_sid.value.code == "INVALID_SESSION_ID"

            # 4) close_stream_session() cleans up session
            closed = await client.close_stream_session("e2e-live-01")
            assert closed["closed"] is True
            assert manager.active_session_count == 0

            # 5) forward_motion_clip() with CatV2TON (JSON MP4) & MagicTryOn (binary WebM)
            clip_mp4 = await client.forward_motion_clip(
                frames_b64_or_video_b64=frames,
                garment_image_b64=garment_1,
                cloth_type="overall",
                engine="catv2ton",
            )
            assert clip_mp4.ok is True
            assert clip_mp4.engine == "catv2ton_dit_clip"
            assert clip_mp4.content_type == "video/mp4"
            assert clip_mp4.video_bytes[4:8] == b"ftyp"
            assert clip_mp4.frame_count == 6
            assert clip_mp4.vram_peak_mb == 16400

            clip_webm = await client.forward_motion_clip(
                frames_b64_or_video_b64=frames[:4],
                garment_image_b64=garment_2,
                cloth_type="upper",
                engine="magic_tryon",
                output_format="webm",
                response_format="binary",
            )
            assert clip_webm.ok is True
            assert clip_webm.engine == "magic_tryon_1_3b_turbo"
            assert clip_webm.content_type == "video/webm"
            assert clip_webm.video_bytes[:4] == b"\x1a\x45\xdf\xa3"

            # Client-side validation rejects > 120 frames before calling worker
            with pytest.raises(RemoteVideoWorkerError) as over_frames:
                await client.forward_motion_clip([frames[0]] * 121, garment_1)
            assert over_frames.value.code == "CLIP_FRAME_LIMIT_EXCEEDED"

    @pytest.mark.asyncio
    async def test_propagates_401_and_503_errors_without_leaking_worker_secret(
        self, tmp_path: Path
    ) -> None:
        cfg_mod, gpu_mod, _, _, main_mod = _load_video_worker_pkg()
        real_secret = "ultra-sensitive-worker-secret-xyz"
        settings = cfg_mod.VideoWorkerSettings(
            port=4029,
            worker_secret=real_secret,
            local_models_dir=str(tmp_path / "models"),
            tmp_dir=str(tmp_path / "tmp"),
        )
        gpu_4gb = lambda: gpu_mod.GpuHardwareInfo(  # noqa: E731
            gpu_name="RTX 3050 Ti",
            vram_total_mb=4096,
            vram_free_mb=3000,
            cuda_available=True,
        )
        video_app = main_mod.create_video_worker_app(settings=settings, gpu_probe=gpu_4gb)

        transport = httpx.ASGITransport(app=video_app)
        async with httpx.AsyncClient(transport=transport) as asgi_http:
            # 1) Wrong secret -> 401 INVALID_WORKER_SECRET (secret never leaked)
            wrong_secret = "bad-secret-value-never-leak"
            bad_client = RemoteVideoWorkerClient(
                base_url="http://127.0.0.1:4029",
                worker_secret=wrong_secret,
                http_client=asgi_http,
            )
            with pytest.raises(RemoteVideoWorkerError) as err_401:
                await bad_client.forward_stream_offer("v=0\r\n")
            assert err_401.value.status_code == 401
            assert err_401.value.code == "INVALID_WORKER_SECRET"
            assert wrong_secret not in err_401.value.message
            assert real_secret not in err_401.value.message

            # 2) Valid secret on 4 GB GPU -> honest 503 REMOTE_GPU_INSUFFICIENT_VRAM
            good_client = RemoteVideoWorkerClient(
                base_url="http://127.0.0.1:4029",
                worker_secret=real_secret,
                http_client=asgi_http,
            )
            with pytest.raises(RemoteVideoWorkerError) as err_503:
                await good_client.forward_stream_offer("v=0\r\n")
            assert err_503.value.status_code == 503
            assert err_503.value.code == "REMOTE_GPU_INSUFFICIENT_VRAM"
            assert err_503.value.details.get("fallbackMode") == "SELF_HOSTED_OFFLINE_HD"

    def test_factory_helper_returns_none_when_unset_and_client_when_configured(self) -> None:
        empty_cfg = SimpleNamespace(
            remote_stream_vton_url="",
            remote_stream_vton_secret="",
            tryon_stream_max_seconds=40,
        )
        assert build_remote_video_worker_client_from_settings(empty_cfg) is None

        configured_cfg = SimpleNamespace(
            remote_stream_vton_url="http://127.0.0.1:4029",
            remote_stream_vton_secret="loopback-secret",
            tryon_stream_max_seconds=90,
        )
        client = build_remote_video_worker_client_from_settings(configured_cfg)
        assert client is not None
        assert client.base_url == "http://127.0.0.1:4029"
        assert client.max_stream_seconds == 40
        assert WORKER_SECRET_HEADER == "X-TryOn-Worker-Secret"
