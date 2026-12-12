"""
TryVibe Stage 2B — SSRF-Hardened Remote 24GB+ GPU Video VTON Worker Client
===========================================================================
Async HTTP client used by `services/ai-tryon` orchestrator (`tryon_v1.py`) to
communicate with a self-hosted 24 GB+ VRAM GPU Video VTON node configured via
`REMOTE_STREAM_VTON_URL` (RunPod / Vast.ai / LAN RTX 4090 / Colab L4 tunnel).

Zero-Trust Security Guarantees:
  1. Strict `REMOTE_STREAM_VTON_URL` validation combining Shield 1
     (`VerifiedEndpointAllowlist`) and Shield 2 (`OutboundUrlAndSsrfGuard`):
     - Allows explicit loopback (`127.0.0.1`, `localhost`, `::1`) for local dev /
       SSH tunnels, OR an explicit `https://` GPU node origin resolving strictly
       to public/global IPs.
     - Blocks cloud metadata IPs (`169.254.169.254`), link-local ranges, raw
       private RFC1918/ULA subnets (`10.0.0.0/8`, `172.16.0.0/12`,
       `192.168.0.0/16`, `fc00::/7`), `0.0.0.0/8`, credentials in URL, non-HTTPS
       remote origins, and HTTP redirects (`follow_redirects=False`).
  2. Constant-time authenticated transport via `X-TryOn-Worker-Secret` header;
     secrets are ALWAYS scrubbed from exceptions and telemetry.
  3. Hard `TRYON_STREAM_MAX_SECONDS = 40` server-side cap enforced on every
     WebRTC stream offer.
  4. Strict session ID sanitization (blocks path traversal in URLs).
"""

from __future__ import annotations

import base64
import ipaddress
import re
from dataclasses import dataclass, field
from typing import Any, Callable, Literal
from urllib.parse import urlparse

import httpx

from app.config import get_settings
from app.security.vton_security_shield import (
    OutboundUrlAndSsrfGuard,
    SsrfUrlBlockedError,
    VerifiedEndpointAllowlist,
    _normalize_origin,
)

WORKER_SECRET_HEADER = "X-TryOn-Worker-Secret"
TRYON_STREAM_MAX_SECONDS = 40
MAX_MOTION_CLIP_FRAMES = 120
SESSION_ID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$")

SUPPORTED_MOTION_CLIP_ENGINES: frozenset[str] = frozenset({"catv2ton", "magic_tryon"})

_LOOPBACK_HOSTS: frozenset[str] = frozenset({"127.0.0.1", "localhost", "::1"})


def _scrub_secret(text: str, secret: str) -> str:
    if not text or not secret:
        return text
    return text.replace(secret, "[REDACTED]")


def _sanitize_session_id(session_id: str) -> str:
    cleaned = (session_id or "").strip()
    if not cleaned or not SESSION_ID_PATTERN.match(cleaned) or ".." in cleaned:
        raise RemoteVideoWorkerError(
            code="INVALID_SESSION_ID",
            message="Invalid WebRTC session identifier.",
            status_code=400,
            details={"sessionId": cleaned[:64]},
        )
    return cleaned


def _normalize_motion_engine(engine: str) -> Literal["catv2ton", "magic_tryon"]:
    cleaned = (engine or "catv2ton").strip().lower().replace("-", "_")
    aliases = {
        "catv2ton": "catv2ton",
        "catv2ton_clip": "catv2ton",
        "magic_tryon": "magic_tryon",
        "magic_tryon_clip": "magic_tryon",
        "magictryon": "magic_tryon",
        "magictryon_1_3b_turbo": "magic_tryon",
    }
    normalized = aliases.get(cleaned)
    if normalized is None:
        raise RemoteVideoWorkerError(
            code="UNSUPPORTED_VIDEO_ENGINE",
            message=(
                f"Unsupported motion-clip engine '{engine}'. "
                "Supported engines: 'catv2ton', 'magic_tryon'."
            ),
            status_code=400,
            details={"engine": engine, "supported": sorted(SUPPORTED_MOTION_CLIP_ENGINES)},
        )
    return normalized  # type: ignore[return-value]


def _is_explicit_loopback_host(host: str) -> bool:
    cleaned = (host or "").strip().lower().rstrip(".")
    if cleaned in _LOOPBACK_HOSTS:
        return True
    try:
        ip_obj = ipaddress.ip_address(cleaned.split("%", 1)[0])
    except ValueError:
        return False
    if isinstance(ip_obj, ipaddress.IPv6Address) and ip_obj.ipv4_mapped is not None:
        return ip_obj.ipv4_mapped.is_loopback
    return ip_obj.is_loopback


def validate_remote_video_worker_url(
    raw_url: str,
    *,
    configured_remote_url: str | None = None,
    resolver: Callable[..., list[Any]] | None = None,
) -> str:
    """
    Validate a `REMOTE_STREAM_VTON_URL` base URL under Zero-Trust SSRF rules:
      - Rejects empty strings, credentials/userinfo, non-HTTP(S) schemes, paths
        with query/fragment injection, metadata IPs (`169.254.169.254`), and
        raw private RFC1918/ULA subnets (`10/8`, `172.16/12`, `192.168/16`, `fc00::/7`).
      - Allows explicit loopback (`127.0.0.1`, `localhost`, `::1`) over HTTP/HTTPS
        for local GPU worker or SSH tunnel testing.
      - Requires `https://` and delegates full literal-IP + DNS-resolution checks
        to `OutboundUrlAndSsrfGuard.validate_url(..., allow_configured_minio=False)`.
      - When `configured_remote_url` is provided, also enforces origin pinning via
        `VerifiedEndpointAllowlist.validate_provider_endpoint(...)`.

    Returns the normalized origin string (e.g. `https://gpu-node.example.com:4029`
    or `http://127.0.0.1:4029`) with trailing slash stripped.
    """
    cleaned = (raw_url or "").strip()
    if not cleaned:
        raise SsrfUrlBlockedError("REMOTE_STREAM_VTON_URL cannot be empty.")

    try:
        origin, scheme, host, port = _normalize_origin(cleaned)
    except ValueError as exc:
        raise SsrfUrlBlockedError(
            f"Blocked invalid REMOTE_STREAM_VTON_URL '{cleaned}': {exc}",
            details={"url": cleaned},
        ) from exc

    parsed = urlparse(cleaned)
    if parsed.query or parsed.fragment:
        raise SsrfUrlBlockedError(
            "REMOTE_STREAM_VTON_URL must not contain query parameters or URL fragments.",
            details={"url": cleaned},
        )

    # Check if host is explicitly loopback (127.0.0.1 / localhost / ::1)
    if _is_explicit_loopback_host(host):
        if scheme not in ("http", "https"):
            raise SsrfUrlBlockedError(
                f"Unsupported scheme '{scheme}' for loopback worker URL.",
                details={"url": cleaned, "scheme": scheme},
            )
    else:
        # All non-loopback targets MUST pass strict HTTPS + public IP + DNS anti-SSRF guard.
        # This unconditionally blocks:
        #   - http:// remote URLs
        #   - 169.254.169.254 (cloud metadata) & 169.254.0.0/16 (link-local)
        #   - 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, fc00::/7 (raw private subnets)
        #   - 0.0.0.0/8, 100.64.0.0/10, multicast, reserved, and DNS rebinding to any of the above
        OutboundUrlAndSsrfGuard.validate_url(
            origin,
            allow_configured_minio=False,
            resolver=resolver,
        )

    # Shield 1 origin pinning against owner-configured REMOTE_STREAM_VTON_URL
    allowlist_target = configured_remote_url if configured_remote_url is not None else origin
    VerifiedEndpointAllowlist.validate_provider_endpoint(
        origin,
        remote_stream_url=allowlist_target,
        local_vton_endpoint="",
    )

    return origin.rstrip("/")


class RemoteVideoWorkerError(Exception):
    """Structured error raised when communicating with the remote 24GB+ GPU video worker."""

    def __init__(
        self,
        *,
        code: str,
        message: str,
        status_code: int = 503,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(f"[{code}] {message}")
        self.code = code
        self.message = message
        self.status_code = status_code
        self.details = details or {}


@dataclass(frozen=True)
class RemoteVideoHealthResult:
    ok: bool
    gpu_name: str
    vram_total_mb: int
    vram_free_mb: int
    vram_total_gb: float
    webrtc_ready: bool
    motion_clip_ready: bool
    supported_backends: tuple[str, ...]
    active_sessions: int
    max_stream_seconds: int
    live_engine_mode: str = "stream_vton_trt"
    target_fps: int = 20
    resolution: int = 720
    missing_weights: tuple[str, ...] = ()
    raw: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "ok": self.ok,
            "gpuName": self.gpu_name,
            "vramTotalMb": self.vram_total_mb,
            "vramFreeMb": self.vram_free_mb,
            "vramTotalGb": self.vram_total_gb,
            "webrtcReady": self.webrtc_ready,
            "motionClipReady": self.motion_clip_ready,
            "supportedBackends": list(self.supported_backends),
            "activeSessions": self.active_sessions,
            "maxStreamSeconds": self.max_stream_seconds,
            "liveEngineMode": self.live_engine_mode,
            "targetFps": self.target_fps,
            "resolution": self.resolution,
            "missingWeights": list(self.missing_weights),
        }


@dataclass(frozen=True)
class RemoteStreamOfferResult:
    ok: bool
    session_id: str
    sdp: str
    sdp_type: str
    stream_max_seconds: int
    expires_at: str
    engine: str
    target_fps: int
    resolution: int
    ice_servers: tuple[dict[str, Any], ...] = ()
    hot_swap_count: int = 0
    raw: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "ok": self.ok,
            "sessionId": self.session_id,
            "sdp": self.sdp,
            "type": self.sdp_type,
            "streamMaxSeconds": self.stream_max_seconds,
            "expiresAt": self.expires_at,
            "engine": self.engine,
            "targetFps": self.target_fps,
            "resolution": self.resolution,
            "iceServers": list(self.ice_servers),
            "hotSwapCount": self.hot_swap_count,
        }


@dataclass(frozen=True)
class RemoteHotSwapResult:
    ok: bool
    session_id: str
    hot_swap_count: int
    transition_token: str
    transition_ms: int
    garment_name: str
    cloth_type: str
    remaining_seconds: float
    raw: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "ok": self.ok,
            "sessionId": self.session_id,
            "hotSwapCount": self.hot_swap_count,
            "transitionToken": self.transition_token,
            "transitionMs": self.transition_ms,
            "garmentName": self.garment_name,
            "clothType": self.cloth_type,
            "remainingSeconds": self.remaining_seconds,
        }


@dataclass(frozen=True)
class RemoteMotionClipResult:
    ok: bool
    video_bytes: bytes
    video_b64: str
    content_type: str
    engine: str
    latency_ms: int
    vram_peak_mb: int
    fps: float
    frame_count: int
    duration_seconds: float
    width: int
    height: int
    cloth_type: str
    raw: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "ok": self.ok,
            "videoB64": self.video_b64,
            "contentType": self.content_type,
            "engine": self.engine,
            "latencyMs": self.latency_ms,
            "vramPeakMb": self.vram_peak_mb,
            "fps": self.fps,
            "frameCount": self.frame_count,
            "durationSeconds": self.duration_seconds,
            "width": self.width,
            "height": self.height,
            "clothType": self.cloth_type,
            "sizeBytes": len(self.video_bytes),
        }


class RemoteVideoWorkerClient:
    """
    SSRF-hardened async client for TryVibe Self-Hosted 24GB+ GPU Video VTON Worker
    (`services/ai-tryon-video-worker`, default port `4029`).
    """

    def __init__(
        self,
        base_url: str,
        worker_secret: str = "",
        timeout_seconds: float = 15.0,
        *,
        max_stream_seconds: int = TRYON_STREAM_MAX_SECONDS,
        configured_remote_url: str | None = None,
        resolver: Callable[..., list[Any]] | None = None,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        self._resolver = resolver
        self._configured_remote_url = configured_remote_url
        self.base_url = validate_remote_video_worker_url(
            base_url,
            configured_remote_url=configured_remote_url,
            resolver=resolver,
        )
        self.worker_secret = (worker_secret or "").strip()
        self.timeout_seconds = max(1.0, float(timeout_seconds))
        self.max_stream_seconds = max(5, min(int(max_stream_seconds), TRYON_STREAM_MAX_SECONDS))
        self._injected_http_client = http_client

    def _auth_headers(self, *, json_body: bool = True) -> dict[str, str]:
        headers: dict[str, str] = {}
        if json_body:
            headers["Content-Type"] = "application/json"
        if self.worker_secret:
            headers[WORKER_SECRET_HEADER] = self.worker_secret
        return headers

    def _build_url(self, path: str) -> str:
        clean_path = "/" + path.lstrip("/")
        target = f"{self.base_url}{clean_path}"
        # Re-validate origin against SSRF & allowlist before every outbound call
        validate_remote_video_worker_url(
            self.base_url,
            configured_remote_url=self._configured_remote_url or self.base_url,
            resolver=self._resolver,
        )
        return target

    async def _request(
        self,
        method: str,
        path: str,
        *,
        json_payload: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        timeout_override: float | None = None,
    ) -> httpx.Response:
        target_url = self._build_url(path)
        req_timeout = max(1.0, float(timeout_override or self.timeout_seconds))

        try:
            if self._injected_http_client is not None:
                resp = await self._injected_http_client.request(
                    method,
                    target_url,
                    json=json_payload,
                    headers=headers,
                    follow_redirects=False,
                    timeout=req_timeout,
                )
            else:
                timeout_cfg = httpx.Timeout(req_timeout, connect=min(5.0, req_timeout))
                async with httpx.AsyncClient(timeout=timeout_cfg) as client:
                    resp = await client.request(
                        method,
                        target_url,
                        json=json_payload,
                        headers=headers,
                        follow_redirects=False,
                    )
        except httpx.TimeoutException as exc:
            raise RemoteVideoWorkerError(
                code="REMOTE_VIDEO_WORKER_TIMEOUT",
                message=_scrub_secret(
                    f"Remote GPU video worker timed out after {req_timeout:.1f}s.",
                    self.worker_secret,
                ),
                status_code=504,
                details={"path": path, "timeoutSeconds": req_timeout},
            ) from exc
        except httpx.HTTPError as exc:
            raise RemoteVideoWorkerError(
                code="REMOTE_STREAM_GPU_REQUIRED",
                message=_scrub_secret(
                    f"Cannot reach self-hosted 24GB+ GPU video worker ({exc.__class__.__name__}).",
                    self.worker_secret,
                ),
                status_code=503,
                details={"path": path, "fallbackMode": "SELF_HOSTED_OFFLINE_HD"},
            ) from exc

        # Explicitly reject any 3xx redirect (prevents redirect-based SSRF to metadata/private IPs)
        if resp.status_code in (301, 302, 303, 307, 308):
            raise SsrfUrlBlockedError(
                "Blocked unexpected HTTP redirect from remote video worker endpoint.",
                details={"statusCode": resp.status_code, "path": path},
            )

        return resp

    def _raise_for_worker_error(self, resp: httpx.Response, *, default_code: str) -> None:
        if 200 <= resp.status_code < 300:
            return
        body: dict[str, Any] = {}
        try:
            parsed = resp.json()
            if isinstance(parsed, dict):
                body = parsed
        except Exception:
            body = {}

        nested_err = body.get("error") if isinstance(body.get("error"), dict) else {}
        code = str(
            body.get("code")
            or body.get("errorCode")
            or nested_err.get("code")
            or ("INVALID_WORKER_SECRET" if resp.status_code == 401 else default_code)
        )
        raw_msg = str(
            body.get("message")
            or nested_err.get("message")
            or f"Remote video worker rejected request with HTTP {resp.status_code}."
        )
        details: dict[str, Any] = {}
        if isinstance(nested_err.get("details"), dict):
            details.update(nested_err["details"])
        for key in (
            "missingWeights",
            "downloadGuide",
            "fallbackMode",
            "gpuName",
            "vramTotalMb",
            "minVramGb",
            "streamMaxSeconds",
        ):
            if key in body:
                details[key] = body[key]

        raise RemoteVideoWorkerError(
            code=code,
            message=_scrub_secret(raw_msg, self.worker_secret),
            status_code=resp.status_code,
            details=details,
        )

    async def probe_health(self) -> RemoteVideoHealthResult:
        """Probe `GET /health` on the remote 24GB+ GPU video worker."""
        resp = await self._request(
            "GET",
            "/health",
            headers=self._auth_headers(json_body=False),
            timeout_override=min(self.timeout_seconds, 8.0),
        )
        self._raise_for_worker_error(resp, default_code="REMOTE_VIDEO_HEALTH_FAILED")
        data = resp.json() if resp.content else {}
        if not isinstance(data, dict):
            raise RemoteVideoWorkerError(
                code="INVALID_WORKER_RESPONSE",
                message="Remote video worker /health returned a non-JSON-object payload.",
                status_code=502,
            )

        vram_total_mb = int(data.get("vramTotalMb") or 0)
        vram_free_mb = int(data.get("vramFreeMb") or 0)
        vram_total_gb = float(data.get("vramTotalGb") or round(vram_total_mb / 1024.0, 2))
        supported = data.get("supportedBackends")
        backends = tuple(str(b) for b in supported) if isinstance(supported, list) else ()
        missing = data.get("missingWeights")
        missing_weights = tuple(str(m) for m in missing) if isinstance(missing, list) else ()

        return RemoteVideoHealthResult(
            ok=bool(data.get("ok", True)),
            gpu_name=str(data.get("gpuName") or "Unknown GPU"),
            vram_total_mb=vram_total_mb,
            vram_free_mb=vram_free_mb,
            vram_total_gb=vram_total_gb,
            webrtc_ready=bool(data.get("webrtcReady", False)),
            motion_clip_ready=bool(data.get("motionClipReady", False)),
            supported_backends=backends,
            active_sessions=int(data.get("activeSessions") or 0),
            max_stream_seconds=min(
                int(data.get("maxStreamSeconds") or TRYON_STREAM_MAX_SECONDS),
                TRYON_STREAM_MAX_SECONDS,
            ),
            live_engine_mode=str(data.get("liveEngineMode") or "stream_vton_trt"),
            target_fps=int(data.get("targetFps") or 20),
            resolution=int(data.get("resolution") or 720),
            missing_weights=missing_weights,
            raw=data,
        )

    async def forward_stream_offer(
        self,
        sdp: str,
        sdp_type: str = "offer",
        session_id: str = "",
        garment_image_b64: str | None = None,
        garment_name: str = "",
        cloth_type: str = "upper",
        max_stream_seconds: int = TRYON_STREAM_MAX_SECONDS,
        *,
        garment_image_url: str | None = None,
        ice_candidates: list[dict[str, Any]] | None = None,
    ) -> RemoteStreamOfferResult:
        """
        Forward a WebRTC SDP offer to `POST /v1/video-vton/stream/offer`.
        Strictly clamps `max_stream_seconds` to `<= 40` (`TRYON_STREAM_MAX_SECONDS`).
        """
        clean_sdp = (sdp or "").strip()
        if not clean_sdp:
            raise RemoteVideoWorkerError(
                code="INVALID_STREAM_OFFER",
                message="WebRTC SDP offer ('sdp') cannot be empty.",
                status_code=400,
            )

        effective_max = max(5, min(int(max_stream_seconds), self.max_stream_seconds))
        payload: dict[str, Any] = {
            "sdp": clean_sdp,
            "type": (sdp_type or "offer").strip().lower(),
            "garmentName": (garment_name or "").strip(),
            "clothType": (cloth_type or "upper").strip().lower(),
            "maxStreamSeconds": effective_max,
            "maxDurationSeconds": effective_max,
        }
        if session_id and session_id.strip():
            payload["sessionId"] = _sanitize_session_id(session_id)
        if garment_image_b64:
            payload["garmentImageB64"] = garment_image_b64
        if garment_image_url:
            payload["garmentImageUrl"] = garment_image_url.strip()
        if ice_candidates:
            payload["iceCandidates"] = list(ice_candidates)

        resp = await self._request(
            "POST",
            "/v1/video-vton/stream/offer",
            json_payload=payload,
            headers=self._auth_headers(json_body=True),
        )
        self._raise_for_worker_error(resp, default_code="REMOTE_STREAM_GPU_REQUIRED")

        data = resp.json() if resp.content else {}
        if not isinstance(data, dict) or not str(data.get("sdp") or "").strip():
            raise RemoteVideoWorkerError(
                code="INVALID_STREAM_ANSWER",
                message="Remote video worker did not return a valid WebRTC SDP answer.",
                status_code=502,
            )

        ice_servers_raw = data.get("iceServers")
        ice_servers = (
            tuple(item for item in ice_servers_raw if isinstance(item, dict))
            if isinstance(ice_servers_raw, list)
            else ()
        )
        reported_max = int(data.get("streamMaxSeconds") or effective_max)

        return RemoteStreamOfferResult(
            ok=bool(data.get("ok", True)),
            session_id=str(data.get("sessionId") or session_id),
            sdp=str(data["sdp"]),
            sdp_type=str(data.get("type") or "answer"),
            stream_max_seconds=min(effective_max, reported_max),
            expires_at=str(data.get("expiresAt") or ""),
            engine=str(data.get("engine") or "stream_vton_trt"),
            target_fps=int(data.get("targetFps") or 20),
            resolution=int(data.get("resolution") or 720),
            ice_servers=ice_servers,
            hot_swap_count=int(data.get("hotSwapCount") or 0),
            raw=data,
        )

    async def forward_hot_swap(
        self,
        session_id: str,
        garment_image_b64: str,
        garment_name: str = "",
        cloth_type: str = "upper",
        *,
        garment_image_url: str | None = None,
    ) -> RemoteHotSwapResult:
        """
        Hot-swap the active garment reference inside a live WebRTC track via
        `POST /v1/video-vton/stream/{session_id}/hot-swap` without dropping the peer.
        """
        safe_session = _sanitize_session_id(session_id)
        if not (garment_image_b64 or "").strip() and not (garment_image_url or "").strip():
            raise RemoteVideoWorkerError(
                code="MISSING_GARMENT_IMAGE",
                message="Hot-swap requires 'garment_image_b64' or 'garment_image_url'.",
                status_code=400,
            )

        payload: dict[str, Any] = {
            "garmentName": (garment_name or "").strip(),
            "clothType": (cloth_type or "upper").strip().lower(),
        }
        if garment_image_b64:
            payload["garmentImageB64"] = garment_image_b64
        if garment_image_url:
            payload["garmentImageUrl"] = garment_image_url.strip()

        resp = await self._request(
            "POST",
            f"/v1/video-vton/stream/{safe_session}/hot-swap",
            json_payload=payload,
            headers=self._auth_headers(json_body=True),
        )
        self._raise_for_worker_error(resp, default_code="HOT_SWAP_FAILED")

        data = resp.json() if resp.content else {}
        if not isinstance(data, dict):
            raise RemoteVideoWorkerError(
                code="INVALID_WORKER_RESPONSE",
                message="Remote video worker hot-swap returned a non-JSON-object payload.",
                status_code=502,
            )

        return RemoteHotSwapResult(
            ok=bool(data.get("ok", True)),
            session_id=str(data.get("sessionId") or safe_session),
            hot_swap_count=int(data.get("hotSwapCount") or 1),
            transition_token=str(data.get("transitionToken") or ""),
            transition_ms=int(data.get("transitionMs") or 180),
            garment_name=str(data.get("garmentName") or garment_name),
            cloth_type=str(data.get("clothType") or cloth_type),
            remaining_seconds=float(data.get("remainingSeconds") or 0.0),
            raw=data,
        )

    async def close_stream_session(self, session_id: str) -> dict[str, Any]:
        """Immediately tear down and zeroize a live WebRTC session via `DELETE /v1/video-vton/stream/{session_id}`."""
        safe_session = _sanitize_session_id(session_id)
        resp = await self._request(
            "DELETE",
            f"/v1/video-vton/stream/{safe_session}",
            headers=self._auth_headers(json_body=False),
        )
        self._raise_for_worker_error(resp, default_code="STREAM_TEARDOWN_FAILED")
        data = resp.json() if resp.content else {"ok": True, "sessionId": safe_session}
        return data if isinstance(data, dict) else {"ok": True, "sessionId": safe_session}

    async def forward_motion_clip(
        self,
        frames_b64_or_video_b64: list[str] | str,
        garment_image_b64: str,
        cloth_type: str = "upper",
        engine: str = "catv2ton",
        *,
        fps: int = 16,
        duration_seconds: float | None = None,
        output_format: Literal["mp4", "webm"] = "mp4",
        response_format: Literal["json", "binary"] = "json",
        timeout_seconds: float | None = None,
    ) -> RemoteMotionClipResult:
        """
        Forward a 3–5s Motion Clip Try-On synthesis request to
        `POST /v1/video-vton/motion-clip` (`CatV2TON` or `MagicTryOn-1.3B-Turbo`).
        Accepts either a list of base64 image frames (`<= 120` frames) or a single
        base64 MP4/WebM clip string.
        """
        normalized_engine = _normalize_motion_engine(engine)
        if not (garment_image_b64 or "").strip():
            raise RemoteVideoWorkerError(
                code="MISSING_GARMENT_IMAGE",
                message="Motion clip synthesis requires 'garment_image_b64'.",
                status_code=400,
            )

        payload: dict[str, Any] = {
            "garmentImageB64": garment_image_b64,
            "clothType": (cloth_type or "upper").strip().lower(),
            "engine": normalized_engine,
            "fps": max(8, min(int(fps), 30)),
            "outputFormat": output_format,
            "responseFormat": response_format,
        }
        if duration_seconds is not None:
            if float(duration_seconds) <= 0 or float(duration_seconds) > 5.0:
                raise RemoteVideoWorkerError(
                    code="INVALID_CLIP_DURATION",
                    message="Motion clip duration must be between 0.5s and 5.0s.",
                    status_code=400,
                    details={"durationSeconds": duration_seconds, "maxSeconds": 5.0},
                )
            payload["durationSeconds"] = float(duration_seconds)

        if isinstance(frames_b64_or_video_b64, list):
            if not frames_b64_or_video_b64:
                raise RemoteVideoWorkerError(
                    code="INVALID_MOTION_CLIP_INPUT",
                    message="frames_b64 list cannot be empty.",
                    status_code=400,
                )
            if len(frames_b64_or_video_b64) > MAX_MOTION_CLIP_FRAMES:
                raise RemoteVideoWorkerError(
                    code="CLIP_FRAME_LIMIT_EXCEEDED",
                    message=f"Motion clip cannot exceed {MAX_MOTION_CLIP_FRAMES} frames (5s @ 24fps).",
                    status_code=400,
                    details={
                        "frameCount": len(frames_b64_or_video_b64),
                        "maxFrames": MAX_MOTION_CLIP_FRAMES,
                    },
                )
            payload["framesB64"] = frames_b64_or_video_b64
        elif isinstance(frames_b64_or_video_b64, str) and frames_b64_or_video_b64.strip():
            payload["videoB64"] = frames_b64_or_video_b64.strip()
        else:
            raise RemoteVideoWorkerError(
                code="INVALID_MOTION_CLIP_INPUT",
                message="Expected a non-empty list of base64 frames or a base64 video string.",
                status_code=400,
            )

        effective_timeout = max(self.timeout_seconds, float(timeout_seconds or 60.0))
        resp = await self._request(
            "POST",
            "/v1/video-vton/motion-clip",
            json_payload=payload,
            headers=self._auth_headers(json_body=True),
            timeout_override=effective_timeout,
        )
        self._raise_for_worker_error(resp, default_code="MOTION_CLIP_FAILED")

        content_type = (resp.headers.get("content-type") or "").split(";", 1)[0].strip().lower()
        if content_type.startswith("video/"):
            video_bytes = resp.content
            video_b64 = base64.b64encode(video_bytes).decode("ascii")
            return RemoteMotionClipResult(
                ok=True,
                video_bytes=video_bytes,
                video_b64=video_b64,
                content_type=content_type,
                engine=resp.headers.get("x-tryon-video-engine", normalized_engine),
                latency_ms=int(resp.headers.get("x-tryon-latency-ms", "0") or 0),
                vram_peak_mb=int(resp.headers.get("x-tryon-vram-peak-mb", "0") or 0),
                fps=float(resp.headers.get("x-tryon-video-fps", str(fps)) or fps),
                frame_count=int(resp.headers.get("x-tryon-frame-count", "0") or 0),
                duration_seconds=float(resp.headers.get("x-tryon-duration-seconds", "0") or 0.0),
                width=int(resp.headers.get("x-tryon-video-width", "0") or 0),
                height=int(resp.headers.get("x-tryon-video-height", "0") or 0),
                cloth_type=(cloth_type or "upper").strip().lower(),
                raw={},
            )

        data = resp.json() if resp.content else {}
        if not isinstance(data, dict):
            raise RemoteVideoWorkerError(
                code="INVALID_WORKER_RESPONSE",
                message="Remote video worker motion-clip returned invalid JSON.",
                status_code=502,
            )

        video_b64 = str(data.get("videoB64") or data.get("video_base64") or "").strip()
        if not video_b64:
            raise RemoteVideoWorkerError(
                code="INVALID_WORKER_RESPONSE",
                message="Remote video worker motion-clip response missing videoB64 payload.",
                status_code=502,
            )
        try:
            video_bytes = base64.b64decode(video_b64, validate=True)
        except Exception as exc:
            raise RemoteVideoWorkerError(
                code="INVALID_WORKER_RESPONSE",
                message="Remote video worker returned malformed base64 video payload.",
                status_code=502,
            ) from exc

        return RemoteMotionClipResult(
            ok=bool(data.get("ok", True)),
            video_bytes=video_bytes,
            video_b64=video_b64,
            content_type=str(data.get("contentType") or f"video/{output_format}"),
            engine=str(data.get("engine") or normalized_engine),
            latency_ms=int(data.get("latencyMs") or 0),
            vram_peak_mb=int(data.get("vramPeakMb") or 0),
            fps=float(data.get("fps") or fps),
            frame_count=int(data.get("frameCount") or 0),
            duration_seconds=float(data.get("durationSeconds") or 0.0),
            width=int(data.get("width") or 0),
            height=int(data.get("height") or 0),
            cloth_type=str(data.get("clothType") or cloth_type),
            raw=data,
        )


def build_remote_video_worker_client_from_settings(
    settings: Any | None = None,
    *,
    timeout_seconds: float = 15.0,
) -> RemoteVideoWorkerClient | None:
    """
    Construct a `RemoteVideoWorkerClient` from `services/ai-tryon` settings when
    `REMOTE_STREAM_VTON_URL` is configured (non-empty); returns `None` otherwise.
    """
    cfg = settings if settings is not None else get_settings()
    raw_url = (getattr(cfg, "remote_stream_vton_url", "") or "").strip()
    if not raw_url:
        return None
    secret = (getattr(cfg, "remote_stream_vton_secret", "") or "").strip()
    max_seconds = int(getattr(cfg, "tryon_stream_max_seconds", TRYON_STREAM_MAX_SECONDS) or 40)
    return RemoteVideoWorkerClient(
        base_url=raw_url,
        worker_secret=secret,
        timeout_seconds=timeout_seconds,
        max_stream_seconds=max_seconds,
        configured_remote_url=raw_url,
    )


__all__ = [
    "MAX_MOTION_CLIP_FRAMES",
    "SUPPORTED_MOTION_CLIP_ENGINES",
    "TRYON_STREAM_MAX_SECONDS",
    "WORKER_SECRET_HEADER",
    "RemoteHotSwapResult",
    "RemoteMotionClipResult",
    "RemoteStreamOfferResult",
    "RemoteVideoHealthResult",
    "RemoteVideoWorkerClient",
    "RemoteVideoWorkerError",
    "build_remote_video_worker_client_from_settings",
    "validate_remote_video_worker_url",
]
