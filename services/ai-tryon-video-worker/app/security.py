"""
Zero-Trust Security Primitives for TryVibe 24GB+ GPU Video VTON Worker
======================================================================
- Constant-time `X-TryOn-Worker-Secret` verification (`hmac.compare_digest`), fail-closed.
- Strict Magic Bytes validation for garment/frame images (JPEG/PNG/WebP + Pillow verify)
  and motion-clip videos (MP4 ISO BMFF `ftyp` / WebM EBML `\x1a\x45\xdf\xa3`).
- SSRF guard for optional `garmentImageUrl` downloads (blocks metadata/private/loopback IPs).
- Explicit in-memory zeroization (`zeroize_buffer`) so user frames NEVER touch disk and are
  wiped from RAM on disconnect or request completion.
"""

from __future__ import annotations

import base64
import hmac
import io
import ipaddress
import re
import socket
from typing import Any, Callable
from urllib.parse import urlparse

from fastapi import Request, status
from PIL import Image

WORKER_SECRET_HEADER = "X-TryOn-Worker-Secret"
MAX_IMAGE_BYTES = 10 * 1024 * 1024        # 10 MB per image/frame
MAX_IMAGE_WIDTH = 4096
MAX_IMAGE_HEIGHT = 4096
MAX_IMAGE_PIXELS = 16_777_216             # 4096 x 4096 pixel-count OOM cap (SEC-COM-05)
MAX_VIDEO_CLIP_BYTES = 25 * 1024 * 1024   # 25 MB per 5s clip
SESSION_ID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$")

_BLOCKED_IP_NETWORKS = (
    ipaddress.ip_network("127.0.0.0/8"),
    ipaddress.ip_network("10.0.0.0/8"),
    ipaddress.ip_network("172.16.0.0/12"),
    ipaddress.ip_network("192.168.0.0/16"),
    ipaddress.ip_network("169.254.0.0/16"),
    ipaddress.ip_network("0.0.0.0/8"),
    ipaddress.ip_network("100.64.0.0/10"),
    ipaddress.ip_network("224.0.0.0/4"),
    ipaddress.ip_network("240.0.0.0/4"),
    ipaddress.ip_network("::1/128"),
    ipaddress.ip_network("::/128"),
    ipaddress.ip_network("fc00::/7"),
    ipaddress.ip_network("fe80::/10"),
    ipaddress.ip_network("ff00::/8"),
)


class VideoWorkerError(Exception):
    """Structured domain exception serialized into JSON error envelope."""

    def __init__(
        self,
        *,
        code: str,
        message: str,
        status_code: int = 500,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(f"[{code}] {message}")
        self.code = code
        self.message = message
        self.status_code = status_code
        self.details = details or {}


class WorkerUnauthorizedError(VideoWorkerError):
    """HTTP 401 when `X-TryOn-Worker-Secret` is missing, blank, or mismatched."""

    def __init__(
        self,
        message: str = "Unauthorized: invalid or missing X-TryOn-Worker-Secret.",
    ) -> None:
        super().__init__(
            code="INVALID_WORKER_SECRET",
            message=message,
            status_code=status.HTTP_401_UNAUTHORIZED,
        )


class WorkerValidationError(VideoWorkerError):
    """HTTP 400/413 on invalid inputs, oversized streams, spoofed magic bytes, or disallowed URLs."""

    def __init__(
        self,
        message: str,
        *,
        code: str = "INVALID_IMAGE_MAGIC_BYTES",
        status_code: int = status.HTTP_400_BAD_REQUEST,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(
            code=code,
            message=message,
            status_code=status_code,
            details=details,
        )


class RemoteGpuInsufficientVramError(VideoWorkerError):
    """HTTP 503 when host GPU VRAM is below `min_vram_gb` (default 20 GB)."""

    def __init__(
        self,
        *,
        gpu_name: str,
        vram_total_mb: int,
        vram_free_mb: int,
        min_vram_gb: float,
        stream_max_seconds: int = 40,
        message: str | None = None,
    ) -> None:
        vram_gb = round(vram_total_mb / 1024.0, 2)
        resolved_msg = message or (
            f"GPU '{gpu_name}' ({vram_gb:.2f} GB VRAM) does not meet the minimum "
            f"{min_vram_gb:.1f} GB VRAM requirement for real-time Video VTON. "
            "Deploy services/ai-tryon-video-worker on an RTX 4090 / A100 / L4 (24 GB+ VRAM) node "
            "and configure REMOTE_STREAM_VTON_URL — ZERO fake 2D overlay fallback is permitted."
        )
        super().__init__(
            code="REMOTE_GPU_INSUFFICIENT_VRAM",
            message=resolved_msg,
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            details={
                "gpuName": gpu_name,
                "vramTotalMb": vram_total_mb,
                "vramFreeMb": vram_free_mb,
                "vramTotalGb": vram_gb,
                "minVramGb": min_vram_gb,
                "streamMaxSeconds": stream_max_seconds,
                "fallbackMode": "SELF_HOSTED_OFFLINE_HD",
            },
        )


class VideoWeightsNotInstalledError(VideoWorkerError):
    """HTTP 503 when neural video model weights are absent (ZERO fake 2D paste!)."""

    def __init__(
        self,
        *,
        backend: str,
        missing_weights: list[str],
        download_guide: dict[str, Any],
        message: str | None = None,
    ) -> None:
        resolved_msg = message or (
            f"Video VTON weights for '{backend}' are not installed on this GPU node. "
            "Follow `downloadGuide` to download official model checkpoints before inference — "
            "ZERO fake 2D overlay fallback is permitted."
        )
        super().__init__(
            code="VIDEO_WEIGHTS_NOT_INSTALLED",
            message=resolved_msg,
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            details={
                "backend": backend,
                "missingWeights": list(missing_weights),
                "downloadGuide": download_guide,
                "fallbackMode": "SELF_HOSTED_OFFLINE_HD",
            },
        )
        self.missing_weights = list(missing_weights)
        self.download_guide = dict(download_guide)


def verify_worker_secret(request: Request, expected_secret: str) -> None:
    """Fail-closed constant-time `hmac.compare_digest` check for `X-TryOn-Worker-Secret`."""
    expected = (expected_secret or "").strip()
    provided = (request.headers.get(WORKER_SECRET_HEADER) or "").strip()
    if not expected or not provided or not hmac.compare_digest(provided, expected):
        raise WorkerUnauthorizedError()


def validate_session_id(session_id: str) -> str:
    cleaned = (session_id or "").strip()
    if not cleaned or not SESSION_ID_PATTERN.match(cleaned) or ".." in cleaned:
        raise WorkerValidationError(
            "Invalid session identifier format.",
            code="INVALID_SESSION_ID",
            details={"sessionId": cleaned[:64]},
        )
    return cleaned


def zeroize_buffer(buf: bytearray | memoryview | None) -> None:
    """Overwrite mutable in-memory frame/garment bytes with zeros immediately."""
    if buf is None:
        return
    try:
        if isinstance(buf, bytearray):
            for idx in range(len(buf)):
                buf[idx] = 0
            buf.clear()
        elif isinstance(buf, memoryview) and not buf.readonly:
            buf[:] = bytes(len(buf))
    except Exception:
        pass


def decode_base64_to_bytearray(
    raw_value: Any,
    *,
    max_bytes: int,
    label: str,
    error_code: str = "INVALID_IMAGE_MAGIC_BYTES",
) -> bytearray:
    """Decode base64 (or data URI) strictly into a mutable `bytearray` for in-memory zeroization."""
    if not isinstance(raw_value, str) or not raw_value.strip():
        raise WorkerValidationError(
            f"Missing base64 payload for {label}.",
            code=error_code,
            details={"field": label},
        )
    cleaned = raw_value.strip()
    if cleaned.lower().startswith("data:"):
        if "," not in cleaned:
            raise WorkerValidationError(
                f"Malformed data URI for {label}.",
                code=error_code,
                details={"field": label},
            )
        cleaned = cleaned.split(",", 1)[1].strip()
    cleaned = re.sub(r"\s+", "", cleaned)
    max_b64_len = int(max_bytes * 1.45) + 16
    if len(cleaned) > max_b64_len:
        raise WorkerValidationError(
            f"{label} base64 payload exceeds maximum allowed size ({max_bytes} bytes).",
            code=error_code,
            details={"field": label, "maxBytes": max_bytes},
        )
    pad = (-len(cleaned)) % 4
    if pad:
        cleaned += "=" * pad
    try:
        decoded = base64.b64decode(cleaned, validate=True)
    except Exception as exc:
        raise WorkerValidationError(
            f"Invalid base64 encoding for {label}.",
            code=error_code,
            details={"field": label},
        ) from exc
    if not decoded:
        raise WorkerValidationError(
            f"{label} decoded payload is empty.",
            code=error_code,
            details={"field": label},
        )
    if len(decoded) > max_bytes:
        raise WorkerValidationError(
            f"{label} exceeds maximum allowed size ({max_bytes} bytes).",
            code=error_code,
            details={"field": label, "sizeBytes": len(decoded), "maxBytes": max_bytes},
        )
    return bytearray(decoded)


def validate_image_magic_bytes(
    raw_bytes: bytes | bytearray | memoryview,
    *,
    label: str = "image",
    max_bytes: int = MAX_IMAGE_BYTES,
) -> tuple[str, str]:
    """
    Validate authentic JPEG, PNG, or WebP magic bytes + Pillow structural integrity.
    Rejects spoofed HTML/text/corrupted payloads with HTTP 400 `INVALID_IMAGE_MAGIC_BYTES`.
    """
    data = bytes(raw_bytes)
    if len(data) < 12:
        raise WorkerValidationError(
            f"{label} payload is empty or shorter than 12 bytes.",
            code="INVALID_IMAGE_MAGIC_BYTES",
            details={"field": label},
        )
    if len(data) > max_bytes:
        raise WorkerValidationError(
            f"{label} exceeds maximum {max_bytes} bytes limit.",
            code="INVALID_IMAGE_MAGIC_BYTES",
            details={"field": label, "sizeBytes": len(data), "maxBytes": max_bytes},
        )

    if data[:3] == b"\xff\xd8\xff":
        detected_mime, ext = "image/jpeg", "jpg"
    elif data[:8] == b"\x89PNG\r\n\x1a\n":
        detected_mime, ext = "image/png", "png"
    elif data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        detected_mime, ext = "image/webp", "webp"
    else:
        raise WorkerValidationError(
            f"{label} has invalid image magic bytes; only authentic JPEG, PNG, and WebP are allowed.",
            code="INVALID_IMAGE_MAGIC_BYTES",
            details={"field": label, "headerHex": data[:12].hex()},
        )

    try:
        # SEC-COM-05: Header-only dimension & pixel-count OOM cap BEFORE pixel decode / verify
        with Image.open(io.BytesIO(data)) as img:
            w, h = img.size
            if w <= 0 or h <= 0:
                raise WorkerValidationError(
                    f"{label} has non-positive dimensions.",
                    code="INVALID_IMAGE_MAGIC_BYTES",
                    details={"field": label},
                )
            if w > MAX_IMAGE_WIDTH or h > MAX_IMAGE_HEIGHT or (w * h) > MAX_IMAGE_PIXELS:
                raise WorkerValidationError(
                    f"{label} dimensions ({w}x{h}, {w * h} px) exceed maximum allowed limit "
                    f"({MAX_IMAGE_WIDTH}x{MAX_IMAGE_HEIGHT}, {MAX_IMAGE_PIXELS} px).",
                    code="INVALID_IMAGE_MAGIC_BYTES",
                    details={
                        "field": label,
                        "width": w,
                        "height": h,
                        "pixels": w * h,
                        "maxWidth": MAX_IMAGE_WIDTH,
                        "maxHeight": MAX_IMAGE_HEIGHT,
                        "maxPixels": MAX_IMAGE_PIXELS,
                    },
                )
            img.verify()
    except WorkerValidationError:
        raise
    except Exception as exc:
        raise WorkerValidationError(
            f"{label} failed Pillow verification ({exc.__class__.__name__}).",
            code="INVALID_IMAGE_MAGIC_BYTES",
            details={"field": label},
        ) from exc

    return detected_mime, ext


def validate_video_magic_bytes(
    raw_bytes: bytes | bytearray | memoryview,
    *,
    label: str = "video_clip",
    max_bytes: int = MAX_VIDEO_CLIP_BYTES,
) -> tuple[str, str]:
    """
    Validate authentic MP4 (ISO BMFF `ftyp` box) or WebM/Matroska (EBML `1A 45 DF A3`) magic bytes.
    Rejects spoofed files with HTTP 400 `INVALID_VIDEO_MAGIC_BYTES`.
    """
    data = bytes(raw_bytes)
    if len(data) < 12:
        raise WorkerValidationError(
            f"{label} payload is empty or shorter than 12 bytes.",
            code="INVALID_VIDEO_MAGIC_BYTES",
            details={"field": label},
        )
    if len(data) > max_bytes:
        raise WorkerValidationError(
            f"{label} exceeds maximum {max_bytes} bytes limit.",
            code="INVALID_VIDEO_MAGIC_BYTES",
            details={"field": label, "sizeBytes": len(data), "maxBytes": max_bytes},
        )

    # ISO BMFF MP4/MOV: bytes 4..8 == b"ftyp" and major brand is 4 printable ASCII bytes
    box_size = int.from_bytes(data[:4], "big")
    if data[4:8] == b"ftyp" and box_size >= 16:
        brand = data[8:12]
        if all(32 <= b <= 126 for b in brand):
            return "video/mp4", "mp4"

    # WebM / Matroska EBML header: 0x1A 0x45 0xDF 0xA3
    if data[:4] == b"\x1a\x45\xdf\xa3":
        return "video/webm", "webm"

    raise WorkerValidationError(
        f"{label} has invalid video magic bytes; only authentic MP4 (ftyp) and WebM (EBML) clips are accepted.",
        code="INVALID_VIDEO_MAGIC_BYTES",
        details={"field": label, "headerHex": data[:12].hex()},
    )


def _is_ip_restricted(ip_obj: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    if isinstance(ip_obj, ipaddress.IPv6Address) and ip_obj.ipv4_mapped is not None:
        if _is_ip_restricted(ip_obj.ipv4_mapped):
            return True
    if (
        ip_obj.is_loopback
        or ip_obj.is_private
        or ip_obj.is_link_local
        or ip_obj.is_multicast
        or ip_obj.is_reserved
        or ip_obj.is_unspecified
    ):
        return True
    for net in _BLOCKED_IP_NETWORKS:
        if ip_obj.version == net.version and ip_obj in net:
            return True
    return False


def validate_safe_garment_url(
    raw_url: str,
    *,
    resolver: Callable[..., list[Any]] | None = None,
) -> str:
    """Anti-SSRF guard for optional `garmentImageUrl` fetches (strictly public HTTPS only)."""
    cleaned = (raw_url or "").strip()
    if not cleaned:
        raise WorkerValidationError("Garment URL cannot be empty.", code="SSRF_URL_BLOCKED")
    parsed = urlparse(cleaned)
    scheme = (parsed.scheme or "").lower()
    if scheme != "https" or parsed.username is not None or parsed.password is not None:
        raise WorkerValidationError(
            "garmentImageUrl must be a credential-free HTTPS URL.",
            code="SSRF_URL_BLOCKED",
            details={"url": cleaned},
        )
    host = (parsed.hostname or "").strip().lower().rstrip(".")
    if not host or host in ("localhost", "localhost.localdomain") or host.endswith(".localhost"):
        raise WorkerValidationError(
            "garmentImageUrl targeting localhost is blocked.",
            code="SSRF_URL_BLOCKED",
            details={"url": cleaned},
        )
    try:
        literal_ip = ipaddress.ip_address(host.split("%", 1)[0])
    except ValueError:
        literal_ip = None

    if literal_ip is not None:
        if _is_ip_restricted(literal_ip):
            raise WorkerValidationError(
                f"Blocked SSRF target IP '{literal_ip}' in garmentImageUrl.",
                code="SSRF_URL_BLOCKED",
                details={"ip": str(literal_ip)},
            )
        return cleaned

    resolve_fn = resolver or socket.getaddrinfo
    try:
        addr_infos = resolve_fn(host, parsed.port or 443, type=socket.SOCK_STREAM)
    except OSError as exc:
        raise WorkerValidationError(
            f"DNS resolution failed for garmentImageUrl host '{host}'.",
            code="SSRF_URL_BLOCKED",
            details={"host": host},
        ) from exc

    for info in addr_infos:
        sockaddr = info[4]
        if not sockaddr:
            continue
        ip_raw = str(sockaddr[0]).split("%", 1)[0]
        ip_obj = ipaddress.ip_address(ip_raw)
        if _is_ip_restricted(ip_obj):
            raise WorkerValidationError(
                f"Blocked SSRF: garmentImageUrl host '{host}' resolved to restricted IP '{ip_obj}'.",
                code="SSRF_URL_BLOCKED",
                details={"host": host, "ip": str(ip_obj)},
            )
    return cleaned
