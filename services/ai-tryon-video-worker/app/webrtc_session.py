"""
WebRTC Live Video VTON Session Manager (24 GB+ GPU Real-Time Streaming)
=======================================================================
Manages live WebRTC peer sessions for TryVibe's Anywear-grade Live Video Mirror:
  - Enforces hard `40s` (`TRYON_STREAM_MAX_SECONDS = 40`) server-side circuit
    breaker timer that auto-closes the peer connection, drops video tracks, and
    zeroizes all in-memory user/garment buffers upon expiry.
  - Supports garment Hot-Swap (`POST /v1/video-vton/stream/{session_id}/hot-swap`)
    WITHOUT dropping the active WebRTC peer connection, emitting a 180ms optical
    transition token and incrementing `hotSwapCount` telemetry.
  - Never falls back to fake 2D paste: returns honest `503 REMOTE_GPU_INSUFFICIENT_VRAM`
    when launched on `< min_vram_gb` (default 20 GB) VRAM or `503 VIDEO_WEIGHTS_NOT_INSTALLED`
    when neural StreamVTON TensorRT weights are absent.
  - Zero disk retention: all incoming frames and garment buffers live exclusively
    in RAM and are zeroized in-place on swap, teardown, or 40s expiry.
"""

from __future__ import annotations

import asyncio
import io
import logging
import secrets
import time
from collections import OrderedDict
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Protocol, runtime_checkable

import httpx
import numpy as np
from PIL import Image

from .config import HARD_MAX_STREAM_SECONDS, VideoWorkerSettings
from .gpu_probe import (
    WEIGHT_DOWNLOAD_GUIDES,
    GpuHardwareInfo,
    inspect_model_weights,
    probe_gpu_hardware,
)
from .neural_frame_engine import NeuralStreamFrameProcessor
from .security import (
    MAX_IMAGE_BYTES,
    RemoteGpuInsufficientVramError,
    VideoWeightsNotInstalledError,
    VideoWorkerError,
    WorkerValidationError,
    decode_base64_to_bytearray,
    validate_image_magic_bytes,
    validate_safe_garment_url,
    validate_session_id,
    zeroize_buffer,
)

logger = logging.getLogger("atelier.ai_tryon_video_worker.webrtc")


MAX_CLOSED_SESSION_REASONS = 1024


@runtime_checkable
class LiveVideoPeerBackend(Protocol):
    """Pluggable WebRTC signaling + neural frame-synthesis backend."""

    engine_name: str

    async def negotiate_offer(
        self,
        *,
        session: "ActiveWebRTCSession",
        sdp: str,
        sdp_type: str,
        ice_servers: list[dict[str, Any]],
    ) -> tuple[str, str, Any]:
        """Return `(answer_sdp, answer_type, peer_handle)`."""
        ...

    async def on_hot_swap(self, session: "ActiveWebRTCSession") -> None:
        """Update active garment reference inside the live video track without dropping the peer."""
        ...

    async def close_peer(self, peer_handle: Any) -> None:
        """Close the underlying WebRTC peer connection and release GPU/track resources."""
        ...


@dataclass
class ActiveWebRTCSession:
    """In-memory state for one active WebRTC Live Video VTON session (ZERO disk writes)."""

    session_id: str
    peer_connection_id: str
    engine: str
    target_fps: int
    resolution: int
    max_stream_seconds: int
    created_monotonic: float
    expires_at: datetime
    cloth_type: str = "upper"
    garment_name: str = ""
    garment_buffer: bytearray | None = None
    last_frame_buffer: bytearray | None = None
    hot_swap_count: int = 0
    last_transition_token: str = ""
    transition_started_monotonic: float = 0.0
    peer_handle: Any = None
    timer_task: asyncio.Task[None] | None = None
    closed: bool = False
    close_reason: str = ""
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)

    @property
    def remaining_seconds(self) -> float:
        elapsed = time.monotonic() - self.created_monotonic
        return round(max(0.0, float(self.max_stream_seconds) - elapsed), 3)

    def zeroize_memory(self) -> None:
        """Overwrite all in-memory garment and video frame buffers with zeros."""
        zeroize_buffer(self.garment_buffer)
        self.garment_buffer = None
        zeroize_buffer(self.last_frame_buffer)
        self.last_frame_buffer = None


class AiortcStreamVtonBackend:
    """
    Production `aiortc` + TensorRT FP16 / CatVTON+TAESD WebRTC backend for CUDA GPUs.
    Imports `aiortc` and `av` lazily so unit tests run cleanly without heavy GPU deps.
    """

    engine_name: str = "stream_vton_trt"

    def __init__(
        self,
        settings: VideoWorkerSettings,
        *,
        frame_processor: NeuralStreamFrameProcessor | None = None,
    ) -> None:
        self.settings = settings
        self.frame_processor = frame_processor

    async def negotiate_offer(
        self,
        *,
        session: ActiveWebRTCSession,
        sdp: str,
        sdp_type: str,
        ice_servers: list[dict[str, Any]],
    ) -> tuple[str, str, Any]:
        try:
            from aiortc import (  # type: ignore[import-not-found]
                MediaStreamTrack,
                RTCConfiguration,
                RTCIceServer,
                RTCPeerConnection,
                RTCSessionDescription,
            )
            from av import VideoFrame  # type: ignore[import-not-found]
        except ImportError as exc:
            raise VideoWorkerError(
                code="WEBRTC_RUNTIME_NOT_INSTALLED",
                message=(
                    "aiortc / PyAV runtime is not installed in this environment. "
                    "Deploy via services/ai-tryon-video-worker/Dockerfile on a 24GB+ CUDA GPU node."
                ),
                status_code=503,
            ) from exc

        rtc_ice = [
            RTCIceServer(
                urls=item.get("urls", []),
                username=item.get("username"),
                credential=item.get("credential"),
            )
            for item in ice_servers
            if item.get("urls")
        ]
        pc = RTCPeerConnection(
            configuration=RTCConfiguration(iceServers=rtc_ice) if rtc_ice else None
        )
        processor = self.frame_processor

        class _StreamVtonTrack(MediaStreamTrack):
            kind = "video"

            def __init__(self, source_track: Any, active_session: ActiveWebRTCSession) -> None:
                super().__init__()
                self._source = source_track
                self._session = active_session
                self._cached_garment_rgb: np.ndarray | None = None
                self._cached_swap_gen: int = -1

            def _refresh_garment_if_swapped(self) -> None:
                if self._session.hot_swap_count == self._cached_swap_gen:
                    return
                buf = self._session.garment_buffer
                if buf:
                    with Image.open(io.BytesIO(bytes(buf))) as g_img:
                        self._cached_garment_rgb = np.asarray(g_img.convert("RGB"), dtype=np.uint8)
                else:
                    if self._cached_garment_rgb is not None and self._cached_garment_rgb.flags.writeable:
                        self._cached_garment_rgb.fill(0)
                    self._cached_garment_rgb = None
                self._cached_swap_gen = self._session.hot_swap_count

            async def recv(self) -> Any:
                if self._session.closed:
                    self.stop()
                    raise asyncio.CancelledError("WebRTC session closed by server circuit breaker.")
                frame = await self._source.recv()
                self._refresh_garment_if_swapped()
                # Keep frame strictly in RAM for zero-retention neural TRT / CatVTON+TAESD pass
                rgb = frame.to_ndarray(format="rgb24")
                out_rgb = rgb
                if (
                    processor is not None
                    and self._cached_garment_rgb is not None
                    and processor.can_process_live_frame()
                ):
                    transformed = await processor.process_frame_async(
                        frame_rgb=rgb,
                        garment_rgb=self._cached_garment_rgb,
                        cloth_type=self._session.cloth_type,
                        session_id=self._session.session_id,
                        swap_generation=self._cached_swap_gen,
                    )
                    out_rgb = transformed.frame_rgb

                raw_buf = bytearray(out_rgb.tobytes())
                zeroize_buffer(self._session.last_frame_buffer)
                self._session.last_frame_buffer = raw_buf
                out_frame = VideoFrame.from_ndarray(out_rgb, format="rgb24")
                out_frame.pts = frame.pts
                out_frame.time_base = frame.time_base
                return out_frame

        @pc.on("track")
        def _on_track(track: Any) -> None:
            if track.kind == "video":
                pc.addTrack(_StreamVtonTrack(track, session))

        @pc.on("connectionstatechange")
        async def _on_state_change() -> None:
            if pc.connectionState in ("failed", "closed", "disconnected"):
                session.zeroize_memory()

        offer = RTCSessionDescription(sdp=sdp, type=sdp_type)
        await pc.setRemoteDescription(offer)
        answer = await pc.createAnswer()
        await pc.setLocalDescription(answer)

        return pc.localDescription.sdp, pc.localDescription.type, pc

    async def on_hot_swap(self, session: ActiveWebRTCSession) -> None:
        # Active _StreamVtonTrack picks up the new `garment_buffer` on its next frame tick
        # via `session.hot_swap_count` without touching the underlying RTCPeerConnection.
        return None

    async def close_peer(self, peer_handle: Any) -> None:
        if peer_handle is None:
            return
        try:
            for transceiver in getattr(peer_handle, "getTransceivers", lambda: [])():
                sender = getattr(transceiver, "sender", None)
                track = getattr(sender, "track", None) if sender else None
                if track is not None and hasattr(track, "stop"):
                    track.stop()
            if hasattr(peer_handle, "close"):
                res = peer_handle.close()
                if asyncio.iscoroutine(res):
                    await res
        except Exception as exc:
            logger.warning("Error closing WebRTC peer connection: %s", exc.__class__.__name__)


class WebRTCLiveVideoManager:
    """
    Production WebRTC Live Video VTON session manager with:
      - Hard 40s (`TRYON_STREAM_MAX_SECONDS = 40`) server-side circuit breaker timer
      - Garment hot-swap without dropping the active WebRTC peer connection
      - Honest `503 REMOTE_GPU_INSUFFICIENT_VRAM` / `503 VIDEO_WEIGHTS_NOT_INSTALLED`
      - Instant RAM zeroization on garment swap, client teardown, or 40s timeout
    """

    def __init__(
        self,
        settings: VideoWorkerSettings,
        *,
        gpu_probe: Callable[[], GpuHardwareInfo] = probe_gpu_hardware,
        peer_backend: LiveVideoPeerBackend | None = None,
        frame_processor: NeuralStreamFrameProcessor | None = None,
        timer_seconds_override: float | None = None,
    ) -> None:
        self.settings = settings
        self._gpu_probe = gpu_probe
        self._injected_backend = peer_backend
        self.frame_processor = frame_processor or NeuralStreamFrameProcessor(
            settings=settings,
            gpu_probe=gpu_probe,
        )
        self._production_backend = AiortcStreamVtonBackend(
            settings,
            frame_processor=self.frame_processor,
        )
        # Optional test-only override to fire the real asyncio circuit-breaker task rapidly
        self._timer_seconds_override = timer_seconds_override
        self._sessions: dict[str, ActiveWebRTCSession] = {}
        self._closed_reasons: OrderedDict[str, str] = OrderedDict()
        self._manager_lock = asyncio.Lock()

    @property
    def active_session_count(self) -> int:
        return sum(1 for sess in self._sessions.values() if not sess.closed)

    def get_session(self, session_id: str) -> ActiveWebRTCSession | None:
        return self._sessions.get(session_id)

    def get_close_reason(self, session_id: str) -> str | None:
        return self._closed_reasons.get(session_id)

    def is_webrtc_ready(
        self,
        hw: GpuHardwareInfo | None = None,
    ) -> bool:
        if self._injected_backend is not None:
            return True
        info = hw or self._gpu_probe()
        weights = inspect_model_weights(self.settings)
        return (
            info.meets_min_vram(self.settings.min_vram_gb)
            and info.aiortc_available
            and weights.stream_vton_trt_ready
        )

    async def _resolve_garment_buffer(
        self,
        *,
        garment_image_b64: str | None,
        garment_image_url: str | None,
    ) -> bytearray | None:
        if garment_image_b64 and garment_image_b64.strip():
            buf = decode_base64_to_bytearray(
                garment_image_b64,
                max_bytes=MAX_IMAGE_BYTES,
                label="garmentImageB64",
                error_code="INVALID_IMAGE_MAGIC_BYTES",
            )
            try:
                validate_image_magic_bytes(buf, label="garmentImageB64")
            except Exception:
                zeroize_buffer(buf)
                raise
            return buf

        if garment_image_url and garment_image_url.strip():
            safe_url = validate_safe_garment_url(garment_image_url)
            buf = bytearray()
            try:
                async with httpx.AsyncClient(timeout=httpx.Timeout(10.0, connect=3.0)) as client:
                    async with client.stream("GET", safe_url, follow_redirects=False) as resp:
                        if resp.status_code in (301, 302, 303, 307, 308):
                            raise WorkerValidationError(
                                "Blocked HTTP redirect while fetching garmentImageUrl.",
                                code="SSRF_URL_BLOCKED",
                            )
                        resp.raise_for_status()
                        raw_cl = (resp.headers.get("content-length") or "").strip()
                        if raw_cl.isdigit() and int(raw_cl) > MAX_IMAGE_BYTES:
                            raise WorkerValidationError(
                                f"garmentImageUrl exceeds maximum allowed size ({MAX_IMAGE_BYTES} bytes).",
                                code="FILE_TOO_LARGE",
                                status_code=413,
                                details={"sizeBytes": int(raw_cl), "maxBytes": MAX_IMAGE_BYTES},
                            )
                        async for chunk in resp.aiter_bytes(65536):
                            if not chunk:
                                continue
                            if len(buf) + len(chunk) > MAX_IMAGE_BYTES:
                                zeroize_buffer(buf)
                                raise WorkerValidationError(
                                    f"garmentImageUrl exceeds maximum allowed size ({MAX_IMAGE_BYTES} bytes).",
                                    code="FILE_TOO_LARGE",
                                    status_code=413,
                                    details={"maxBytes": MAX_IMAGE_BYTES},
                                )
                            buf.extend(chunk)
            except WorkerValidationError:
                zeroize_buffer(buf)
                raise
            except Exception as exc:
                zeroize_buffer(buf)
                raise WorkerValidationError(
                    f"Failed to download garmentImageUrl ({exc.__class__.__name__}).",
                    code="GARMENT_DOWNLOAD_FAILED",
                ) from exc
            try:
                validate_image_magic_bytes(buf, label="garmentImageUrl")
            except Exception:
                zeroize_buffer(buf)
                raise
            return buf

        return None

    async def _arm_circuit_breaker(
        self,
        session: ActiveWebRTCSession,
        effective_max_seconds: int,
    ) -> None:
        sleep_seconds = (
            float(self._timer_seconds_override)
            if self._timer_seconds_override is not None
            else float(effective_max_seconds)
        )
        try:
            await asyncio.sleep(max(0.01, sleep_seconds))
            await self.close_session(
                session.session_id,
                reason="circuit_breaker_40s_expired",
                from_timer=True,
            )
        except asyncio.CancelledError:
            return

    async def handle_offer(
        self,
        *,
        sdp: str,
        sdp_type: str = "offer",
        session_id: str | None = None,
        garment_image_b64: str | None = None,
        garment_image_url: str | None = None,
        garment_name: str = "",
        cloth_type: str = "upper",
        max_stream_seconds: int | None = None,
    ) -> dict[str, Any]:
        """
        Validate offer & hardware readiness, enforce hard 40s server-side circuit breaker,
        negotiate WebRTC SDP answer, and register the active in-memory session.
        """
        clean_sdp = (sdp or "").strip()
        if not clean_sdp:
            raise WorkerValidationError(
                "Missing required WebRTC SDP offer ('sdp').",
                code="INVALID_STREAM_OFFER",
                details={"field": "sdp"},
            )

        clean_type = (sdp_type or "offer").strip().lower()
        if clean_type not in ("offer",):
            raise WorkerValidationError(
                f"Unsupported WebRTC SDP type '{clean_type}'; expected 'offer'.",
                code="INVALID_STREAM_OFFER",
                details={"field": "type"},
            )

        resolved_session_id = (
            validate_session_id(session_id)
            if session_id and session_id.strip()
            else f"vton_live_{secrets.token_hex(8)}"
        )

        # Unbreakable 40s server-side circuit breaker cap
        hard_cap = min(int(self.settings.max_stream_seconds), HARD_MAX_STREAM_SECONDS)
        effective_max = hard_cap
        if max_stream_seconds is not None:
            try:
                req_val = int(max_stream_seconds)
                if req_val > 0:
                    effective_max = max(5, min(req_val, hard_cap))
            except (TypeError, ValueError):
                pass

        # Validate & load optional garment reference strictly in RAM before touching GPU/WebRTC
        garment_buf = await self._resolve_garment_buffer(
            garment_image_b64=garment_image_b64,
            garment_image_url=garment_image_url,
        )

        try:
            backend: LiveVideoPeerBackend
            if self._injected_backend is not None:
                backend = self._injected_backend
            else:
                hw = self._gpu_probe()
                if not hw.meets_min_vram(self.settings.min_vram_gb):
                    raise RemoteGpuInsufficientVramError(
                        gpu_name=hw.gpu_name,
                        vram_total_mb=hw.vram_total_mb,
                        vram_free_mb=hw.vram_free_mb,
                        min_vram_gb=self.settings.min_vram_gb,
                        stream_max_seconds=effective_max,
                    )
                weights = inspect_model_weights(self.settings)
                if not weights.stream_vton_trt_ready:
                    raise VideoWeightsNotInstalledError(
                        backend="stream_vton_trt",
                        missing_weights=[f"stream_vton_trt ({self.settings.stream_vton_trt_dir})"],
                        download_guide=WEIGHT_DOWNLOAD_GUIDES["stream_vton_trt"],
                    )
                if not hw.aiortc_available:
                    raise VideoWorkerError(
                        code="WEBRTC_RUNTIME_NOT_INSTALLED",
                        message=(
                            "aiortc WebRTC runtime is not installed on this GPU host. "
                            "Install `pip install '.[cuda]'` or run via Docker GPU image."
                        ),
                        status_code=503,
                    )
                backend = self._production_backend

            async with self._manager_lock:
                if (
                    resolved_session_id not in self._sessions
                    and self.active_session_count >= self.settings.max_concurrent_sessions
                ):
                    raise VideoWorkerError(
                        code="MAX_STREAM_SESSIONS_REACHED",
                        message=(
                            f"GPU video worker reached max concurrent sessions "
                            f"({self.settings.max_concurrent_sessions}). Try again shortly."
                        ),
                        status_code=503,
                        details={"maxConcurrentSessions": self.settings.max_concurrent_sessions},
                    )
                # Replace any pre-existing session with same ID cleanly
                if resolved_session_id in self._sessions:
                    await self._teardown_session_unlocked(
                        resolved_session_id,
                        reason="replaced_by_new_offer",
                        from_timer=False,
                    )

                now_utc = datetime.now(timezone.utc)
                expires_at = now_utc + timedelta(seconds=effective_max)
                session = ActiveWebRTCSession(
                    session_id=resolved_session_id,
                    peer_connection_id=f"pc_{secrets.token_hex(6)}",
                    engine=backend.engine_name,
                    target_fps=self.settings.target_fps,
                    resolution=self.settings.resolution,
                    max_stream_seconds=effective_max,
                    created_monotonic=time.monotonic(),
                    expires_at=expires_at,
                    cloth_type=(cloth_type or "upper").strip().lower(),
                    garment_name=(garment_name or "").strip(),
                    garment_buffer=garment_buf,
                )

                answer_sdp, answer_type, peer_handle = await backend.negotiate_offer(
                    session=session,
                    sdp=clean_sdp,
                    sdp_type=clean_type,
                    ice_servers=self.settings.parsed_ice_servers,
                )
                session.peer_handle = peer_handle
                session.timer_task = asyncio.create_task(
                    self._arm_circuit_breaker(session, effective_max),
                    name=f"vton-webrtc-cb-{resolved_session_id}",
                )
                self._sessions[resolved_session_id] = session
                self._closed_reasons.pop(resolved_session_id, None)
                garment_buf = None  # Ownership transferred to ActiveWebRTCSession

            return {
                "ok": True,
                "sessionId": session.session_id,
                "peerConnectionId": session.peer_connection_id,
                "sdp": answer_sdp,
                "type": answer_type,
                "engine": session.engine,
                "targetFps": session.target_fps,
                "resolution": session.resolution,
                "streamMaxSeconds": session.max_stream_seconds,
                "expiresAt": session.expires_at.isoformat(),
                "iceServers": self.settings.parsed_ice_servers,
                "hotSwapCount": session.hot_swap_count,
                "garmentName": session.garment_name,
                "clothType": session.cloth_type,
            }
        except Exception:
            zeroize_buffer(garment_buf)
            raise

    async def hot_swap_garment(
        self,
        *,
        session_id: str,
        garment_image_b64: str | None = None,
        garment_image_url: str | None = None,
        garment_name: str = "",
        cloth_type: str = "upper",
    ) -> dict[str, Any]:
        """
        Hot-swap the active garment reference inside the live WebRTC track WITHOUT
        dropping the peer connection, emitting a 180ms optical transition token.
        """
        safe_session_id = validate_session_id(session_id)
        if not (garment_image_b64 or "").strip() and not (garment_image_url or "").strip():
            raise WorkerValidationError(
                "Hot-swap requires either 'garmentImageB64' or 'garmentImageUrl'.",
                code="MISSING_GARMENT_IMAGE",
            )

        new_garment_buf = await self._resolve_garment_buffer(
            garment_image_b64=garment_image_b64,
            garment_image_url=garment_image_url,
        )
        assert new_garment_buf is not None

        try:
            session = self._sessions.get(safe_session_id)
            if session is None or session.closed:
                reason = self._closed_reasons.get(safe_session_id)
                if reason == "circuit_breaker_40s_expired":
                    raise VideoWorkerError(
                        code="STREAM_SESSION_EXPIRED",
                        message="WebRTC live stream session has expired (40s server circuit breaker).",
                        status_code=410,
                        details={"sessionId": safe_session_id, "closeReason": reason},
                    )
                raise VideoWorkerError(
                    code="STREAM_SESSION_NOT_FOUND",
                    message=f"Active WebRTC session '{safe_session_id}' not found.",
                    status_code=404,
                    details={"sessionId": safe_session_id},
                )

            backend = self._injected_backend or self._production_backend
            async with session.lock:
                if session.closed:
                    raise VideoWorkerError(
                        code="STREAM_SESSION_EXPIRED",
                        message="WebRTC live stream session already closed.",
                        status_code=410,
                        details={"sessionId": safe_session_id},
                    )
                old_buf = session.garment_buffer
                session.garment_buffer = new_garment_buf
                new_garment_buf = None  # Ownership transferred
                zeroize_buffer(old_buf)

                session.hot_swap_count += 1
                session.garment_name = (garment_name or "").strip()
                session.cloth_type = (cloth_type or "upper").strip().lower()
                session.last_transition_token = f"hs_{secrets.token_hex(8)}"
                session.transition_started_monotonic = time.monotonic()

                await backend.on_hot_swap(session)

            return {
                "ok": True,
                "sessionId": session.session_id,
                "peerConnectionId": session.peer_connection_id,
                "peerConnectionPreserved": True,
                "hotSwapCount": session.hot_swap_count,
                "transitionToken": session.last_transition_token,
                "transitionMs": self.settings.transition_ms,
                "garmentName": session.garment_name,
                "clothType": session.cloth_type,
                "remainingSeconds": session.remaining_seconds,
            }
        except Exception:
            zeroize_buffer(new_garment_buf)
            raise

    async def _teardown_session_unlocked(
        self,
        session_id: str,
        *,
        reason: str,
        from_timer: bool,
    ) -> dict[str, Any] | None:
        session = self._sessions.pop(session_id, None)
        if session is None:
            return None
        session.closed = True
        session.close_reason = reason
        self._closed_reasons[session_id] = reason
        self._closed_reasons.move_to_end(session_id)
        while len(self._closed_reasons) > MAX_CLOSED_SESSION_REASONS:
            self._closed_reasons.popitem(last=False)

        if session.timer_task is not None and not from_timer:
            if not session.timer_task.done():
                session.timer_task.cancel()
        session.timer_task = None

        backend = self._injected_backend or self._production_backend
        peer_handle = session.peer_handle
        session.peer_handle = None
        await backend.close_peer(peer_handle)
        self.frame_processor.evict_session(session_id)
        session.zeroize_memory()

        return {
            "ok": True,
            "sessionId": session_id,
            "peerConnectionId": session.peer_connection_id,
            "closed": True,
            "reason": reason,
            "hotSwapCount": session.hot_swap_count,
            "memoryZeroized": True,
        }

    async def close_session(
        self,
        session_id: str,
        *,
        reason: str = "client_teardown",
        from_timer: bool = False,
    ) -> dict[str, Any]:
        """Immediately tear down a WebRTC session and zeroize all in-memory frames/garments."""
        safe_session_id = validate_session_id(session_id)
        async with self._manager_lock:
            result = await self._teardown_session_unlocked(
                safe_session_id,
                reason=reason,
                from_timer=from_timer,
            )
        if result is None:
            return {
                "ok": True,
                "sessionId": safe_session_id,
                "closed": True,
                "alreadyClosed": True,
                "reason": self._closed_reasons.get(safe_session_id, "not_found"),
                "memoryZeroized": True,
            }
        return result

    async def process_stream_frame(
        self,
        *,
        session_id: str,
        frame_buf: bytearray,
        garment_image_b64: str | None = None,
        garment_image_url: str | None = None,
        garment_name: str = "",
        cloth_type: str | None = None,
        output_format: str = "jpeg",
        quality: int = 85,
    ) -> dict[str, Any]:
        """
        Tunnel-friendly HTTPS per-frame live VTON synthesis (`POST /v1/video-vton/stream/{session_id}/frame`).
        Works seamlessly over HTTPS-only proxies (`trycloudflare.com` on Kaggle/Colab, Modal serverless)
        where raw UDP WebRTC media ports are blocked:
          - Validates magic bytes strictly in RAM (JPEG / PNG / WebP) and zeroizes `frame_buf` on exit.
          - Uses an existing active session's cached garment OR auto-creates a 40s circuit-breaker
            tunnel session when `garmentImageB64` / `garmentImageUrl` is supplied on first frame.
          - Enforces honest `503 REMOTE_GPU_INSUFFICIENT_VRAM` (`< 15 GB`) & `503 VIDEO_WEIGHTS_NOT_INSTALLED`.
          - Zero disk writes and 100% RAM zeroization of input/garment/output frame arrays.
        """
        safe_session_id = validate_session_id(session_id)
        fmt = (output_format or "jpeg").strip().lower()
        if fmt == "jpg":
            fmt = "jpeg"
        if fmt not in ("jpeg", "webp", "png"):
            zeroize_buffer(frame_buf)
            raise WorkerValidationError(
                f"Unsupported frame outputFormat '{output_format}'; expected 'jpeg', 'webp', or 'png'.",
                code="INVALID_OUTPUT_FORMAT",
            )

        inline_garment_buf: bytearray | None = None
        frame_rgb: np.ndarray | None = None
        garment_rgb: np.ndarray | None = None
        out_rgb: np.ndarray | None = None

        try:
            validate_image_magic_bytes(frame_buf, label="frame")
            with Image.open(io.BytesIO(bytes(frame_buf))) as f_img:
                frame_rgb = np.array(f_img.convert("RGB"), dtype=np.uint8, copy=True)

            if (garment_image_b64 or "").strip() or (garment_image_url or "").strip():
                inline_garment_buf = await self._resolve_garment_buffer(
                    garment_image_b64=garment_image_b64,
                    garment_image_url=garment_image_url,
                )

            session = self._sessions.get(safe_session_id)
            if session is None or session.closed:
                reason = self._closed_reasons.get(safe_session_id)
                if reason == "circuit_breaker_40s_expired" and inline_garment_buf is None:
                    raise VideoWorkerError(
                        code="STREAM_SESSION_EXPIRED",
                        message="Live stream session has expired (40s server circuit breaker).",
                        status_code=410,
                        details={"sessionId": safe_session_id, "closeReason": reason},
                    )
                if inline_garment_buf is None:
                    raise VideoWorkerError(
                        code="STREAM_SESSION_NOT_FOUND",
                        message=(
                            f"Active stream session '{safe_session_id}' not found. "
                            "Negotiate /v1/video-vton/stream/offer first or provide 'garmentImageB64' "
                            "to initialize a 40s HTTPS tunnel session."
                        ),
                        status_code=404,
                        details={"sessionId": safe_session_id},
                    )

                # Verify neural frame processor hardware & weights BEFORE registering tunnel session
                self.frame_processor._resolve_active_backend()

                hard_cap = min(int(self.settings.max_stream_seconds), HARD_MAX_STREAM_SECONDS)
                async with self._manager_lock:
                    if (
                        safe_session_id not in self._sessions
                        and self.active_session_count >= self.settings.max_concurrent_sessions
                    ):
                        raise VideoWorkerError(
                            code="MAX_STREAM_SESSIONS_REACHED",
                            message=(
                                f"GPU video worker reached max concurrent sessions "
                                f"({self.settings.max_concurrent_sessions}). Try again shortly."
                            ),
                            status_code=503,
                            details={"maxConcurrentSessions": self.settings.max_concurrent_sessions},
                        )
                    if safe_session_id in self._sessions:
                        await self._teardown_session_unlocked(
                            safe_session_id,
                            reason="replaced_by_tunnel_session",
                            from_timer=False,
                        )
                    now_utc = datetime.now(timezone.utc)
                    session = ActiveWebRTCSession(
                        session_id=safe_session_id,
                        peer_connection_id=f"https_tunnel_{secrets.token_hex(6)}",
                        engine=self.frame_processor.engine_name,
                        target_fps=self.settings.target_fps,
                        resolution=self.settings.resolution,
                        max_stream_seconds=hard_cap,
                        created_monotonic=time.monotonic(),
                        expires_at=now_utc + timedelta(seconds=hard_cap),
                        cloth_type=(cloth_type or "upper").strip().lower(),
                        garment_name=(garment_name or "").strip(),
                        garment_buffer=inline_garment_buf,
                    )
                    session.timer_task = asyncio.create_task(
                        self._arm_circuit_breaker(session, hard_cap),
                        name=f"vton-tunnel-cb-{safe_session_id}",
                    )
                    self._sessions[safe_session_id] = session
                    self._closed_reasons.pop(safe_session_id, None)
                    inline_garment_buf = None  # Ownership transferred to ActiveWebRTCSession
            elif inline_garment_buf is not None:
                async with session.lock:
                    if session.closed:
                        raise VideoWorkerError(
                            code="STREAM_SESSION_EXPIRED",
                            message="Live stream session already closed.",
                            status_code=410,
                            details={"sessionId": safe_session_id},
                        )
                    old_buf = session.garment_buffer
                    session.garment_buffer = inline_garment_buf
                    inline_garment_buf = None
                    zeroize_buffer(old_buf)
                    session.hot_swap_count += 1
                    if garment_name.strip():
                        session.garment_name = garment_name.strip()
                    if cloth_type and cloth_type.strip():
                        session.cloth_type = cloth_type.strip().lower()

            async with session.lock:
                if session.closed:
                    raise VideoWorkerError(
                        code="STREAM_SESSION_EXPIRED",
                        message="Live stream session already closed.",
                        status_code=410,
                        details={"sessionId": safe_session_id},
                    )
                if not session.garment_buffer:
                    raise WorkerValidationError(
                        "Stream session has no active garment reference; pass 'garmentImageB64' or call /hot-swap.",
                        code="MISSING_GARMENT_IMAGE",
                    )
                with Image.open(io.BytesIO(bytes(session.garment_buffer))) as g_img:
                    garment_rgb = np.array(g_img.convert("RGB"), dtype=np.uint8, copy=True)
                swap_gen = session.hot_swap_count
                eff_cloth = (cloth_type or session.cloth_type or "upper").strip().lower()
                remaining_sec = session.remaining_seconds

            transform_res = await self.frame_processor.process_frame_async(
                frame_rgb=frame_rgb,
                garment_rgb=garment_rgb,
                cloth_type=eff_cloth,
                session_id=safe_session_id,
                swap_generation=swap_gen,
            )
            out_rgb = transform_res.frame_rgb
            out_h, out_w = out_rgb.shape[:2]

            clamped_q = max(40, min(int(quality), 98))
            enc_buf = io.BytesIO()
            try:
                out_pil = Image.fromarray(out_rgb, mode="RGB")
                if fmt == "jpeg":
                    out_pil.save(enc_buf, format="JPEG", quality=clamped_q)
                    content_type = "image/jpeg"
                elif fmt == "webp":
                    out_pil.save(enc_buf, format="WEBP", quality=clamped_q)
                    content_type = "image/webp"
                else:
                    out_pil.save(enc_buf, format="PNG")
                    content_type = "image/png"
                encoded_frame_bytes = enc_buf.getvalue()
            finally:
                enc_buf.close()

            return {
                "frame_bytes": encoded_frame_bytes,
                "content_type": content_type,
                "session_id": safe_session_id,
                "engine": transform_res.engine,
                "latency_ms": transform_res.latency_ms,
                "vram_peak_mb": transform_res.vram_peak_mb,
                "garment_cache_hit": transform_res.garment_cache_hit,
                "width": int(out_w),
                "height": int(out_h),
                "hot_swap_count": swap_gen,
                "cloth_type": eff_cloth,
                "remaining_seconds": remaining_sec,
            }
        finally:
            zeroize_buffer(frame_buf)
            zeroize_buffer(inline_garment_buf)
            if frame_rgb is not None and frame_rgb.flags.writeable:
                frame_rgb.fill(0)
            if garment_rgb is not None and garment_rgb.flags.writeable:
                garment_rgb.fill(0)
            if out_rgb is not None and out_rgb.flags.writeable:
                out_rgb.fill(0)

    async def close_all(self, *, reason: str = "worker_shutdown") -> int:
        """Close and zeroize every active session (invoked on FastAPI lifespan shutdown)."""
        async with self._manager_lock:
            session_ids = list(self._sessions.keys())
            for sid in session_ids:
                await self._teardown_session_unlocked(sid, reason=reason, from_timer=False)
        if reason == "worker_shutdown":
            self.frame_processor.unload()
        return len(session_ids)
