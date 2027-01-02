from __future__ import annotations

import base64
import io
import struct
import zlib
from pathlib import Path

import pytest
from PIL import Image

from app.config import VideoWorkerSettings
from app.motion_clip_engine import MAX_CLIP_TOTAL_PIXELS, MotionClipEngine
from app.security import WorkerValidationError, validate_image_magic_bytes


def _make_png_header_bomb(width: int = 9000, height: int = 9000) -> bytes:
    sig = b"\x89PNG\r\n\x1a\n"

    def _chunk(ctype: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(ctype + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + ctype + data + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    idat = zlib.compress(b"\x00" * 16)
    return sig + _chunk(b"IHDR", ihdr) + _chunk(b"IDAT", idat) + _chunk(b"IEND", b"")


def _make_png_b64(width: int, height: int) -> str:
    buf = io.BytesIO()
    Image.new("RGB", (width, height), (120, 130, 140)).save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


def test_sec_com_05_video_worker_rejects_9000x9000_png_header_before_decode() -> None:
    bomb = _make_png_header_bomb(9000, 9000)
    assert len(bomb) < 256
    with pytest.raises(WorkerValidationError) as exc_info:
        validate_image_magic_bytes(bomb, label="garmentImageB64")
    assert exc_info.value.status_code == 400
    assert exc_info.value.code == "INVALID_IMAGE_MAGIC_BYTES"
    assert exc_info.value.details["width"] == 9000


@pytest.mark.asyncio
async def test_sec_com_05_video_worker_enforces_cumulative_frame_pixel_budget(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Lower budget slightly via monkeypatch for fast deterministic test without allocating huge RAM
    import app.motion_clip_engine as mce

    monkeypatch.setattr(mce, "MAX_CLIP_TOTAL_PIXELS", 200_000)

    settings = VideoWorkerSettings(
        _env_file=None,
        models_dir=str(tmp_path / "models"),
        tmp_dir=str(tmp_path / "tmp"),
    )
    engine = MotionClipEngine(settings=settings)
    garment_b64 = _make_png_b64(64, 64)
    # 4 frames x (300x300 = 90,000 px) = 360,000 px > 200,000 px budget -> fails on frame #2 BEFORE decode
    frames_b64 = [_make_png_b64(300, 300) for _ in range(4)]

    with pytest.raises(WorkerValidationError) as exc_info:
        await engine.synthesize_motion_clip(
            garment_image_b64=garment_b64,
            frames_b64=frames_b64,
            fps=12,
        )
    assert exc_info.value.code == "CLIP_PIXEL_BUDGET_EXCEEDED"
    assert exc_info.value.status_code == 400
    assert MAX_CLIP_TOTAL_PIXELS == 128_000_000


@pytest.mark.asyncio
async def test_phase2c_video_worker_stream_caps_and_closed_reasons_eviction(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import httpx
    from fastapi.testclient import TestClient

    import app.main as vw_main
    import app.webrtc_session as wr_mod
    from app.main import create_video_worker_app
    from app.webrtc_session import WebRTCLiveVideoManager

    monkeypatch.setattr(vw_main, "MAX_IMAGE_BYTES", 2048)
    monkeypatch.setattr(wr_mod, "MAX_IMAGE_BYTES", 2048)
    monkeypatch.setattr(wr_mod, "MAX_CLOSED_SESSION_REASONS", 5)

    settings = VideoWorkerSettings(
        _env_file=None,
        worker_secret="video-worker-phase2c-secret-2026",
        models_dir=str(tmp_path / "models"),
        tmp_dir=str(tmp_path / "tmp"),
    )
    app = create_video_worker_app(settings=settings)
    hdrs = {"X-TryOn-Worker-Secret": settings.worker_secret}

    # 1) Oversized binary frame body on /v1/video-vton/stream/{id}/frame -> 413 FILE_TOO_LARGE
    with TestClient(app) as client:
        r_bin = client.post(
            "/v1/video-vton/stream/sess-cap-1/frame",
            headers={**hdrs, "Content-Type": "image/jpeg"},
            content=b"\xff\xd8\xff\xe0" + (b"Z" * 3000),
        )
        assert r_bin.status_code == 413
        assert r_bin.json()["code"] == "FILE_TOO_LARGE"

        # 2) Oversized JSON body on /v1/video-vton/animate-still -> 413 FILE_TOO_LARGE
        r_i2v = client.post(
            "/v1/video-vton/animate-still",
            headers={**hdrs, "Content-Type": "application/json"},
            content=b'{"imageBase64":"' + (b"A" * 300_000) + b'"}',
        )
        assert r_i2v.status_code == 413
        assert r_i2v.json()["code"] == "FILE_TOO_LARGE"

    # 3) _resolve_garment_buffer streaming download cap -> 413 FILE_TOO_LARGE
    mgr = WebRTCLiveVideoManager(settings=settings)
    monkeypatch.setattr(wr_mod, "validate_safe_garment_url", lambda u: u)

    class _HugeStreamTransport(httpx.AsyncBaseTransport):
        async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
            return httpx.Response(200, content=b"\xff\xd8\xff\xe0" + (b"Q" * 4000), request=request)

    orig_async_client = httpx.AsyncClient
    monkeypatch.setattr(
        wr_mod.httpx,
        "AsyncClient",
        lambda **kw: orig_async_client(transport=_HugeStreamTransport()),
    )
    with pytest.raises(WorkerValidationError) as g_exc:
        await mgr._resolve_garment_buffer(
            garment_image_b64=None,
            garment_image_url="https://cdn.example.com/huge.jpg",
        )
    assert g_exc.value.status_code == 413
    assert g_exc.value.code == "FILE_TOO_LARGE"

    # 4) _closed_reasons bounded eviction <= 5
    class _StubBackend:
        engine_name = "stub"

        async def negotiate_offer(self, **_kw):
            return "v=0", "answer", object()

        async def on_hot_swap(self, _s):
            return None

        async def close_peer(self, _h):
            return None

    from datetime import datetime, timezone

    mgr_evict = WebRTCLiveVideoManager(settings=settings, peer_backend=_StubBackend())
    for idx in range(12):
        sid = f"evict-sess-{idx}"
        mgr_evict._sessions[sid] = wr_mod.ActiveWebRTCSession(
            session_id=sid,
            peer_connection_id=f"pc-{idx}",
            engine="stub",
            target_fps=20,
            resolution=720,
            max_stream_seconds=40,
            created_monotonic=0.0,
            expires_at=datetime(2099, 1, 1, tzinfo=timezone.utc),
        )
        await mgr_evict.close_session(sid, reason="done")
    assert len(mgr_evict._closed_reasons) == 5
    assert mgr_evict.get_close_reason("evict-sess-0") is None
    assert mgr_evict.get_close_reason("evict-sess-11") == "done"


def test_v24_video_worker_settings_fail_closed_in_production(tmp_path: Path) -> None:
    base = dict(
        _env_file=None,
        app_env="production",
        local_models_dir=str(tmp_path / "models"),
        tmp_dir=str(tmp_path / "tmp"),
    )
    for bad_secret in ("", "short", "tryvibe-vton-worker-secret-dev", "Atelier_Internal_Svc_2026!"):
        with pytest.raises(ValueError, match="REMOTE_STREAM_VTON_SECRET"):
            VideoWorkerSettings(**base, worker_secret=bad_secret)

    ok = VideoWorkerSettings(
        **base,
        worker_secret="prod-strong-video-worker-secret-2026-xyz",
    )
    assert ok.worker_secret == "prod-strong-video-worker-secret-2026-xyz"
