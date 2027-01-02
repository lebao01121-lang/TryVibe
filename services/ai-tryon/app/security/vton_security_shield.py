"""
TryVibe Zero-Trust AI Virtual Try-On Security Shield (5 Defense-in-Depth Layers)
================================================================================
1. VerifiedEndpointAllowlist      — Immutable allowlist of official HF Spaces & VTON API origins
2. OutboundUrlAndSsrfGuard        — Anti-SSRF DNS + IP range guard (blocks Loopback/Private/Metadata)
3. MagicBytesAndPillowSanitizer   — Strict Magic Bytes + 10MB cap + Pillow EXIF/GPS strip -> clean WebP
4. PrivacyConsentAndRoomAuthGuard — Explicit privacyConsent=True + owner-scoped job/room access check
5. StrictAutoPurge15Min           — Immediate Gradio temp cleanup on D: + 900s MinIO object auto-purge
"""

from __future__ import annotations

import asyncio
import hmac
import inspect
import io
import ipaddress
import logging
import os
import shutil
import socket
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Iterable, Literal
from urllib.parse import unquote, urljoin, urlparse, urlsplit, urlunsplit

import httpx
from PIL import Image, ImageOps

from app.config import get_settings

logger = logging.getLogger("atelier.ai_tryon.security")

ACTIVE_SECURITY_SHIELDS: tuple[str, ...] = (
    "VerifiedEndpointAllowlist",
    "OutboundUrlAndSsrfGuard",
    "MagicBytesAndPillowSanitizer",
    "PrivacyConsentAndRoomAuthGuard",
    "StrictAutoPurge15Min",
)

# =============================================================================
# Typed Zero-Trust Security Exceptions
# =============================================================================


class VtonSecurityError(Exception):
    """Base Zero-Trust security error carrying HTTP status and contract error code."""

    def __init__(
        self,
        *,
        code: str,
        message: str,
        status_code: int = 400,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(f"[{code}] {message}")
        self.code = code
        self.message = message
        self.status_code = status_code
        self.details = details or {}


class UntrustedAiProviderError(VtonSecurityError):
    """Raised by Shield 1 when an HF Space or external AI API endpoint is outside the allowlist."""

    def __init__(
        self,
        message: str,
        *,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(
            code="UNTRUSTED_AI_PROVIDER_BLOCKED",
            message=message,
            status_code=403,
            details=details,
        )


class SsrfUrlBlockedError(VtonSecurityError):
    """Raised by Shield 2 when an outbound URL violates HTTPS/MinIO or resolves to a restricted IP."""

    def __init__(
        self,
        message: str,
        *,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(
            code="SSRF_URL_BLOCKED",
            message=message,
            status_code=400,
            details=details,
        )


class InvalidImageMagicBytesError(VtonSecurityError):
    """Raised by Shield 3 when uploaded or downloaded image bytes fail Magic Bytes / size / Pillow checks."""

    def __init__(
        self,
        message: str,
        *,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(
            code="INVALID_IMAGE_MAGIC_BYTES",
            message=message,
            status_code=400,
            details=details,
        )


class PrivacyConsentRequiredError(VtonSecurityError):
    """Raised by Shield 4 when explicit `privacyConsent=true` is missing or false."""

    def __init__(
        self,
        message: str = (
            "Explicit privacyConsent=true is mandatory before uploading or synthesizing "
            "portrait try-on images (15-minute auto-purge policy)."
        ),
        *,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(
            code="PRIVACY_CONSENT_REQUIRED",
            message=message,
            status_code=400,
            details=details,
        )


class RoomAuthorizationError(VtonSecurityError):
    """Raised by Shield 4 when a caller attempts to access another user/guest's try-on job or room."""

    def __init__(
        self,
        message: str = "Access denied: requester identity does not match try-on job owner.",
        *,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(
            code="FORBIDDEN",
            message=message,
            status_code=403,
            details=details,
        )


class ForbiddenMinioBucketError(VtonSecurityError):
    """Raised when a garment/public media URI targets a private or disallowed MinIO bucket."""

    def __init__(
        self,
        message: str = "Access denied: MinIO garment/media URI is restricted to public/garment buckets only.",
        *,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(
            code="FORBIDDEN_MINIO_BUCKET",
            message=message,
            status_code=403,
            details=details,
        )


# =============================================================================
# Shield 1 — VerifiedEndpointAllowlist
# =============================================================================

ALLOWED_HF_SPACES: frozenset[str] = frozenset(
    {
        "yisol/IDM-VTON",
        "zhengchong/CatVTON",
        "fashn-ai/fashn-vton-1-5",
        "levihsu/OOTDiffusion",
    }
)
_ALLOWED_HF_SPACES_CANONICAL: dict[str, str] = {
    space.lower(): space for space in ALLOWED_HF_SPACES
}

ALLOWED_API_ORIGINS: frozenset[str] = frozenset(
    {
        "https://fal.run",
        "https://queue.fal.run",
        "https://rest.alpha.fal.ai",
        "https://api.fashn.ai",
        "https://api.decart.ai",
    }
)

# Dedicated Stage 2A Live Video ephemeral token allowlist (keeps self_hosted image VTON isolated!)
ALLOWED_LIVE_VIDEO_TOKEN_ORIGINS: frozenset[str] = frozenset(
    {
        "https://api.decart.ai",
        "https://rest.alpha.fal.ai",
    }
)


def _normalize_origin(raw_url: str) -> tuple[str, str, str, int]:
    """Return `(origin, scheme, host_lower, effective_port)` or raise ValueError."""
    cleaned = (raw_url or "").strip()
    if not cleaned:
        raise ValueError("Empty URL")
    parsed = urlparse(cleaned)
    scheme = (parsed.scheme or "").lower()
    if scheme not in ("http", "https"):
        raise ValueError(f"Unsupported scheme '{scheme}'")
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("URL credentials/userinfo are forbidden")
    host = (parsed.hostname or "").strip().lower().rstrip(".")
    if not host:
        raise ValueError("Missing hostname")
    try:
        port = parsed.port or (443 if scheme == "https" else 80)
    except ValueError as exc:
        raise ValueError("Invalid port") from exc
    is_default_port = (scheme == "https" and port == 443) or (
        scheme == "http" and port == 80
    )
    host_fmt = f"[{host}]" if ":" in host else host
    origin = f"{scheme}://{host_fmt}" if is_default_port else f"{scheme}://{host_fmt}:{port}"
    return origin, scheme, host, port


class VerifiedEndpointAllowlist:
    """
    Shield 1: Hardcoded immutable allowlist for official Hugging Face VTON Spaces and
    commercial AI API origins, plus owner-configured `REMOTE_STREAM_VTON_URL` from `.env`
    (NEVER accepted from untrusted client payloads).
    """

    ALLOWED_HF_SPACES: frozenset[str] = ALLOWED_HF_SPACES
    ALLOWED_API_ORIGINS: frozenset[str] = ALLOWED_API_ORIGINS
    ALLOWED_LIVE_VIDEO_TOKEN_ORIGINS: frozenset[str] = ALLOWED_LIVE_VIDEO_TOKEN_ORIGINS

    @classmethod
    def validate_live_video_token_endpoint(cls, url: str) -> str:
        """
        Validate that a live-video ephemeral client token mint request strictly targets
        an immutable verified HTTPS token origin (`https://api.decart.ai`).
        """
        cleaned = (url or "").strip()
        try:
            origin, scheme, _host, _port = _normalize_origin(cleaned)
        except ValueError as exc:
            raise UntrustedAiProviderError(
                f"Malformed or disallowed live-video token endpoint '{url}': {exc}",
                details={"url": url},
            ) from exc

        if scheme == "https" and origin in cls.ALLOWED_LIVE_VIDEO_TOKEN_ORIGINS:
            return cleaned

        raise UntrustedAiProviderError(
            f"Outbound live-video token origin '{origin}' is NOT in the verified Decart allowlist.",
            details={
                "url": cleaned,
                "origin": origin,
                "allowedOrigins": sorted(cls.ALLOWED_LIVE_VIDEO_TOKEN_ORIGINS),
            },
        )

    @classmethod
    def validate_hf_space(cls, space_id: str) -> str:
        cleaned = (space_id or "").strip()
        if (
            not cleaned
            or "://" in cleaned
            or ".." in cleaned
            or "?" in cleaned
            or "#" in cleaned
            or any(ch.isspace() for ch in cleaned)
        ):
            raise UntrustedAiProviderError(
                f"Blocked untrusted Hugging Face Space identifier: '{space_id}'.",
                details={"spaceId": space_id, "allowedSpaces": sorted(cls.ALLOWED_HF_SPACES)},
            )
        canonical = _ALLOWED_HF_SPACES_CANONICAL.get(cleaned.lower())
        if canonical is None:
            raise UntrustedAiProviderError(
                f"Hugging Face Space '{cleaned}' is NOT in the verified TryVibe VTON allowlist.",
                details={"spaceId": cleaned, "allowedSpaces": sorted(cls.ALLOWED_HF_SPACES)},
            )
        return canonical

    @classmethod
    def validate_provider_endpoint(
        cls,
        url: str,
        *,
        remote_stream_url: str | None = None,
        local_vton_endpoint: str | None = None,
    ) -> str:
        cleaned = (url or "").strip()
        try:
            origin, scheme, _host, _port = _normalize_origin(cleaned)
        except ValueError as exc:
            raise UntrustedAiProviderError(
                f"Malformed or disallowed AI provider endpoint '{url}': {exc}",
                details={"url": url},
            ) from exc

        # 1. Immutable official HTTPS AI API origins
        if scheme == "https" and origin in cls.ALLOWED_API_ORIGINS:
            return cleaned

        # 2. Owner-configured LOCAL_VTON_ENDPOINT from server `.env` (never from request payload)
        configured_local = (
            local_vton_endpoint
            if local_vton_endpoint is not None
            else (get_settings().local_vton_endpoint or "")
        ).strip()
        if configured_local:
            try:
                allowed_local_origin, _, _, _ = _normalize_origin(configured_local)
                if origin == allowed_local_origin:
                    return cleaned
            except ValueError:
                pass

        # 3. Owner-configured REMOTE_STREAM_VTON_URL from server `.env` (never from request payload)
        configured_remote = (
            remote_stream_url
            if remote_stream_url is not None
            else (get_settings().remote_stream_vton_url or "")
        ).strip()
        if configured_remote:
            try:
                allowed_remote_origin, _, _, _ = _normalize_origin(configured_remote)
                if origin == allowed_remote_origin:
                    return cleaned
            except ValueError:
                pass

        raise UntrustedAiProviderError(
            f"Outbound AI provider origin '{origin}' is NOT in the verified allowlist.",
            details={
                "url": cleaned,
                "origin": origin,
                "allowedOrigins": sorted(cls.ALLOWED_API_ORIGINS),
            },
        )


def validate_hf_space(space_id: str) -> str:
    return VerifiedEndpointAllowlist.validate_hf_space(space_id)


def validate_provider_endpoint(
    url: str,
    *,
    remote_stream_url: str | None = None,
    local_vton_endpoint: str | None = None,
) -> str:
    return VerifiedEndpointAllowlist.validate_provider_endpoint(
        url,
        remote_stream_url=remote_stream_url,
        local_vton_endpoint=local_vton_endpoint,
    )


def validate_live_video_token_endpoint(url: str) -> str:
    return VerifiedEndpointAllowlist.validate_live_video_token_endpoint(url)


# =============================================================================
# Shield 2 — OutboundUrlAndSsrfGuard
# =============================================================================

_BLOCKED_IP_NETWORKS: tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...] = (
    ipaddress.ip_network("127.0.0.0/8"),      # IPv4 Loopback
    ipaddress.ip_network("10.0.0.0/8"),       # RFC 1918 Private A
    ipaddress.ip_network("172.16.0.0/12"),    # RFC 1918 Private B
    ipaddress.ip_network("192.168.0.0/16"),   # RFC 1918 Private C
    ipaddress.ip_network("169.254.0.0/16"),   # Link-Local & Cloud Metadata (AWS/GCP/Azure)
    ipaddress.ip_network("0.0.0.0/8"),        # Unspecified / "this" network
    ipaddress.ip_network("100.64.0.0/10"),    # CGNAT / Carrier-Grade Shared
    ipaddress.ip_network("224.0.0.0/4"),      # IPv4 Multicast
    ipaddress.ip_network("240.0.0.0/4"),      # IPv4 Reserved
    ipaddress.ip_network("::1/128"),          # IPv6 Loopback
    ipaddress.ip_network("::/128"),           # IPv6 Unspecified
    ipaddress.ip_network("fc00::/7"),         # IPv6 Unique Local (Private)
    ipaddress.ip_network("fe80::/10"),        # IPv6 Link-Local
    ipaddress.ip_network("ff00::/8"),         # IPv6 Multicast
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


def _configured_minio_origins(minio_endpoint_url: str | None = None) -> set[tuple[str, str, int]]:
    """Return exact allowed `(scheme, host, port)` tuples for the project's configured MinIO endpoint."""
    origins: set[tuple[str, str, int]] = set()
    candidates: list[str] = []
    if minio_endpoint_url is not None:
        if minio_endpoint_url.strip():
            candidates.append(minio_endpoint_url.strip())
    else:
        cfg = get_settings()
        candidates.append(cfg.minio_endpoint_url)
        if cfg.minio_public_url:
            candidates.append(cfg.minio_public_url)

    for raw in candidates:
        try:
            _, scheme, host, port = _normalize_origin(raw)
            origins.add((scheme, host, port))
            if host in ("127.0.0.1", "localhost"):
                origins.add((scheme, "127.0.0.1", port))
                origins.add((scheme, "localhost", port))
        except ValueError:
            continue
    return origins


ALLOWED_PUBLIC_GARMENT_MINIO_BUCKETS: frozenset[str] = frozenset(
    {
        "atelier-garments",
        "atelier-public",
    }
)

SAFE_STOREFRONT_STATIC_PREFIXES: tuple[str, ...] = (
    "/products/",
    "/campaigns/",
    "/images/",
    "/media/",
    "/studio-looks/",
)


def _resolve_allowed_public_garment_buckets(
    *,
    allowed_buckets: tuple[str, ...] | frozenset[str] | set[str] | None = None,
    private_bucket: str | None = None,
) -> frozenset[str]:
    cfg = get_settings()
    blocked_private = {
        "atelier-private-tryon",
        (private_bucket or cfg.minio_bucket_private_tryon or "").strip().lower(),
    }
    if allowed_buckets is not None:
        base = {str(b).strip().lower() for b in allowed_buckets if str(b).strip()}
    else:
        base = {
            "atelier-garments",
            "atelier-public",
            (cfg.minio_bucket_garments or "").strip().lower(),
            (cfg.minio_bucket_public or "").strip().lower(),
        }
    return frozenset(b for b in base if b and b not in blocked_private)


def _has_unsafe_minio_path(raw_path: str) -> bool:
    """Reject dot-segments, backslashes, null bytes, or encoded traversal tokens before bucket split."""
    lower = raw_path.lower()
    decoded = unquote(raw_path)
    return (
        ".." in raw_path
        or ".." in decoded
        or "\\" in raw_path
        or "\\" in decoded
        or "\x00" in raw_path
        or "\x00" in decoded
        or "%2e" in lower
        or "%2f" in lower
        or "%5c" in lower
        or "%00" in lower
    )


def _assert_safe_minio_http_url(
    url: str,
    *,
    allowed_minio_buckets: Iterable[str] | None = None,
    private_bucket: str | None = None,
) -> None:
    parsed = urlparse(url)
    raw_path = parsed.path or ""
    if _has_unsafe_minio_path(raw_path):
        raise ForbiddenMinioBucketError(
            f"Rejected unsafe MinIO URL path with traversal or encoded separator: '{url}'.",
            details={"url": url, "path": raw_path},
        )
    parts = [p for p in unquote(raw_path).lstrip("/").split("/") if p]
    bucket = parts[0].lower() if parts else ""
    permitted = _resolve_allowed_public_garment_buckets(
        allowed_buckets=tuple(allowed_minio_buckets) if allowed_minio_buckets is not None else None,
        private_bucket=private_bucket,
    )
    if not bucket or bucket not in permitted:
        raise ForbiddenMinioBucketError(
            f"Access denied: MinIO URL targets disallowed bucket '{bucket or '<empty>'}'.",
            details={"url": url, "bucket": bucket, "allowedBuckets": sorted(permitted)},
        )


class OutboundUrlAndSsrfGuard:
    """
    Shield 2: Strict Anti-SSRF validator for outbound image/result downloads.
    Allows ONLY:
      - `https:` URLs whose literal IP and EVERY DNS-resolved IP are public/global (NEVER loopback,
        private RFC1918, link-local, cloud metadata `169.254.169.254`, unspecified, or multicast), OR
      - The exact project local MinIO endpoint `(scheme, host, port)` configured in `config.py`
        when `allow_configured_minio=True`.
    """

    BLOCKED_NETWORKS = _BLOCKED_IP_NETWORKS
    ALLOWED_PUBLIC_GARMENT_MINIO_BUCKETS = ALLOWED_PUBLIC_GARMENT_MINIO_BUCKETS
    SAFE_STOREFRONT_STATIC_PREFIXES = SAFE_STOREFRONT_STATIC_PREFIXES

    @classmethod
    def validate_minio_garment_uri(
        cls,
        uri: str,
        *,
        allowed_buckets: tuple[str, ...] | frozenset[str] | set[str] | None = None,
        private_bucket: str | None = None,
    ) -> tuple[str, str]:
        """
        Strictly validate a `minio://bucket/key` garment/public media URI.
        ONLY public/garment buckets (`atelier-garments`, `atelier-public`) are permitted;
        `atelier-private-tryon` or any other bucket is explicitly rejected with HTTP 403.
        """
        cleaned = (uri or "").strip()
        parsed = urlparse(cleaned)
        if (parsed.scheme or "").lower() != "minio":
            raise SsrfUrlBlockedError(
                f"Invalid minio:// URI '{cleaned}'.",
                details={"uri": cleaned},
            )
        bucket = (parsed.netloc or "").strip().lower()
        raw_path = parsed.path or ""
        raw_key = raw_path.lstrip("/")
        if not bucket or not raw_key or _has_unsafe_minio_path(raw_path):
            raise ForbiddenMinioBucketError(
                f"Rejected malformed or unsafe MinIO garment URI '{cleaned}'.",
                details={"uri": cleaned, "bucket": bucket},
            )
        permitted = _resolve_allowed_public_garment_buckets(
            allowed_buckets=allowed_buckets,
            private_bucket=private_bucket,
        )
        if bucket not in permitted:
            raise ForbiddenMinioBucketError(
                f"Access denied: bucket '{bucket}' is not permitted for garment/public media reads.",
                details={
                    "bucket": bucket,
                    "allowedBuckets": sorted(permitted),
                },
            )
        return bucket, raw_key

    @classmethod
    def validate_safe_relative_static_path(
        cls,
        raw_path: str,
        *,
        allowed_prefixes: tuple[str, ...] = SAFE_STOREFRONT_STATIC_PREFIXES,
    ) -> str:
        """
        Validate a relative storefront static asset path (e.g. `/images/...`, `/media/...`),
        rejecting path traversal (`..`), backslashes, protocol-relative
        paths (`//`), and internal API/BFF prefixes (`/api/`, `/bff/`).
        """
        cleaned = (raw_path or "").strip()
        path_only = cleaned.split("?", 1)[0].split("#", 1)[0]
        decoded = unquote(path_only)
        lower_path = path_only.lower()
        lower_decoded = decoded.lower()
        if (
            not path_only.startswith("/")
            or path_only.startswith("//")
            or "\\" in cleaned
            or "\\" in decoded
            or "\x00" in cleaned
            or "\x00" in decoded
            or ".." in path_only
            or ".." in decoded
            or lower_path.startswith(("/api/", "/bff/"))
            or lower_decoded.startswith(("/api/", "/bff/"))
        ):
            raise SsrfUrlBlockedError(
                f"Blocked unsafe relative storefront path '{cleaned}'.",
                details={"path": cleaned},
            )
        norm_prefixes = tuple(p.lower() for p in allowed_prefixes)
        if not lower_path.startswith(norm_prefixes) or not lower_decoded.startswith(norm_prefixes):
            raise SsrfUrlBlockedError(
                f"Blocked relative storefront path '{cleaned}' outside allowed static prefixes.",
                details={
                    "path": cleaned,
                    "allowedPrefixes": list(allowed_prefixes),
                },
            )
        return path_only

    @classmethod
    def validate_storage_proxy_garment_path(
        cls,
        raw_path: str,
        *,
        allowed_buckets: tuple[str, ...] | frozenset[str] | set[str] | None = None,
        private_bucket: str | None = None,
    ) -> tuple[str, str]:
        """
        Strictly validate a Storefront same-origin `/storage/<bucket>/<key>` MinIO proxy path.
        ONLY public/garment buckets (`atelier-garments`, `atelier-public`) are permitted;
        `atelier-private-tryon` or any disallowed bucket is explicitly rejected with HTTP 403.
        """
        cleaned = (raw_path or "").strip()
        path_only = cleaned.split("?", 1)[0].split("#", 1)[0]
        decoded = unquote(path_only)
        if (
            not path_only.startswith("/storage/")
            or path_only.startswith("//")
            or _has_unsafe_minio_path(path_only)
        ):
            raise SsrfUrlBlockedError(
                f"Blocked unsafe storage proxy garment path '{cleaned}'.",
                details={"path": cleaned},
            )
        rel = path_only[len("/storage/") :].lstrip("/")
        parts = [p for p in rel.split("/") if p]
        if len(parts) < 2:
            raise SsrfUrlBlockedError(
                f"Blocked malformed storage proxy garment path '{cleaned}'.",
                details={"path": cleaned},
            )
        bucket = parts[0].strip().lower()
        key = "/".join(parts[1:])
        decoded_key = unquote(key)
        if not bucket or not key or ".." in decoded_key or "\\" in decoded_key or "\x00" in decoded_key:
            raise ForbiddenMinioBucketError(
                f"Rejected malformed or unsafe storage proxy garment path '{cleaned}'.",
                details={"path": cleaned, "bucket": bucket},
            )
        permitted = _resolve_allowed_public_garment_buckets(
            allowed_buckets=allowed_buckets,
            private_bucket=private_bucket,
        )
        if bucket not in permitted:
            raise ForbiddenMinioBucketError(
                f"Access denied: storage proxy path targets disallowed bucket '{bucket}'.",
                details={
                    "path": cleaned,
                    "bucket": bucket,
                    "allowedBuckets": sorted(permitted),
                },
            )
        return bucket, decoded_key

    @classmethod
    def validate_garment_source_url(
        cls,
        raw_url: str,
        *,
        minio_endpoint_url: str | None = None,
        allowed_minio_buckets: tuple[str, ...] | frozenset[str] | set[str] | None = None,
        private_bucket: str | None = None,
        allowed_relative_prefixes: tuple[str, ...] = SAFE_STOREFRONT_STATIC_PREFIXES,
        resolver: Callable[..., list[Any]] | None = None,
    ) -> str:
        """
        Validate any untrusted garment/reference image URL across all supported schemes:
          - `data:` inline base64
          - Safe relative static paths (`/images/`, `/media/`, `/studio-looks/`)
          - Safe Storefront same-origin MinIO proxy paths (`/storage/<public_or_garment_bucket>/<key>`)
          - `minio://` locked strictly to public/garment buckets (403 on private bucket)
          - `https://` public URLs or configured MinIO public/garment bucket URLs only
        Blocks arbitrary local filesystem paths, SSRF hosts, and private MinIO bucket reads.
        """
        cleaned = (raw_url or "").strip()
        if not cleaned:
            return ""
        lower = cleaned.lower()
        if lower.startswith("data:"):
            return cleaned
        if lower.startswith("minio://"):
            cls.validate_minio_garment_uri(
                cleaned,
                allowed_buckets=allowed_minio_buckets,
                private_bucket=private_bucket,
            )
            return cleaned
        if cleaned.startswith("/storage/"):
            cls.validate_storage_proxy_garment_path(
                cleaned,
                allowed_buckets=allowed_minio_buckets,
                private_bucket=private_bucket,
            )
            return cleaned
        if cleaned.startswith("/"):
            cls.validate_safe_relative_static_path(
                cleaned,
                allowed_prefixes=allowed_relative_prefixes,
            )
            return cleaned
        if lower.startswith(("http://", "https://")):
            validated = cls.validate_url(
                cleaned,
                allow_configured_minio=True,
                minio_endpoint_url=minio_endpoint_url,
                resolver=resolver,
            )
            _origin, scheme, host, port = _normalize_origin(validated)
            if (scheme, host, port) in _configured_minio_origins(minio_endpoint_url):
                _assert_safe_minio_http_url(
                    validated,
                    allowed_minio_buckets=allowed_minio_buckets,
                    private_bucket=private_bucket,
                )
            return validated
        raise SsrfUrlBlockedError(
            f"Blocked unsupported or local filesystem garment URL '{cleaned}'.",
            details={"url": cleaned},
        )

    @classmethod
    def is_blocked_ip(cls, ip_str: str) -> bool:
        cleaned = (ip_str or "").strip()
        # Strip IPv6 zone identifier if present (e.g. fe80::1%eth0)
        if "%" in cleaned:
            cleaned = cleaned.split("%", 1)[0]
        ip_obj = ipaddress.ip_address(cleaned)
        return _is_ip_restricted(ip_obj)

    @classmethod
    def _validate_url_with_pinned_ip(
        cls,
        url: str,
        *,
        allow_configured_minio: bool = True,
        minio_endpoint_url: str | None = None,
        resolver: Callable[..., list[Any]] | None = None,
    ) -> tuple[str, str | None, str | None, int | None]:
        cleaned = (url or "").strip()
        if not cleaned:
            raise SsrfUrlBlockedError("Outbound URL cannot be empty.")

        try:
            _origin, scheme, host, port = _normalize_origin(cleaned)
        except ValueError as exc:
            raise SsrfUrlBlockedError(
                f"Blocked invalid or unsupported outbound URL '{cleaned}': {exc}",
                details={"url": cleaned},
            ) from exc

        # Fast path: exact match for configured project MinIO host & port only
        if allow_configured_minio:
            allowed_minio = _configured_minio_origins(minio_endpoint_url)
            if (scheme, host, port) in allowed_minio:
                return cleaned, None, None, None

        # All other outbound URLs MUST use HTTPS (blocks http://127.0.0.1:4000, http://169.254.169.254, etc.)
        if scheme != "https":
            raise SsrfUrlBlockedError(
                f"Blocked non-HTTPS outbound URL '{cleaned}' (only HTTPS or configured MinIO endpoint allowed).",
                details={"url": cleaned, "scheme": scheme, "host": host, "port": port},
            )

        # Explicitly reject localhost hostnames even over https://
        if host in ("localhost", "localhost.localdomain") or host.endswith(".localhost"):
            raise SsrfUrlBlockedError(
                f"Blocked localhost outbound URL '{cleaned}'.",
                details={"url": cleaned, "host": host},
            )

        # Check literal IP address first
        try:
            literal_ip = ipaddress.ip_address(host.split("%", 1)[0])
        except ValueError:
            literal_ip = None

        if literal_ip is not None:
            if _is_ip_restricted(literal_ip):
                raise SsrfUrlBlockedError(
                    f"Blocked SSRF target IP '{literal_ip}' in URL '{cleaned}'.",
                    details={"url": cleaned, "ip": str(literal_ip)},
                )
            return cleaned, str(literal_ip), host, port

        # Resolve DNS and inspect EVERY returned address (IPv4 & IPv6)
        resolve_fn = resolver or socket.getaddrinfo
        try:
            addr_infos = resolve_fn(host, port, type=socket.SOCK_STREAM)
        except OSError as exc:
            raise SsrfUrlBlockedError(
                f"Blocked outbound URL '{cleaned}': DNS resolution failed ({exc}).",
                details={"url": cleaned, "host": host},
            ) from exc

        if not addr_infos:
            raise SsrfUrlBlockedError(
                f"Blocked outbound URL '{cleaned}': DNS returned no IP addresses.",
                details={"url": cleaned, "host": host},
            )

        pinned_ip: str | None = None
        for info in addr_infos:
            sockaddr = info[4]
            if not sockaddr:
                continue
            resolved_ip_raw = str(sockaddr[0]).split("%", 1)[0]
            try:
                resolved_ip = ipaddress.ip_address(resolved_ip_raw)
            except ValueError as exc:
                raise SsrfUrlBlockedError(
                    f"Blocked outbound URL '{cleaned}': unparseable resolved IP '{resolved_ip_raw}'.",
                    details={"url": cleaned, "ip": resolved_ip_raw},
                ) from exc
            if _is_ip_restricted(resolved_ip):
                raise SsrfUrlBlockedError(
                    f"Blocked SSRF: hostname '{host}' resolved to restricted IP '{resolved_ip}'.",
                    details={"url": cleaned, "host": host, "ip": str(resolved_ip)},
                )
            if pinned_ip is None:
                pinned_ip = str(resolved_ip)

        if pinned_ip is None:
            raise SsrfUrlBlockedError(
                f"Blocked outbound URL '{cleaned}': DNS returned no usable IP addresses.",
                details={"url": cleaned, "host": host},
            )

        return cleaned, pinned_ip, host, port

    @classmethod
    def validate_url(
        cls,
        url: str,
        *,
        allow_configured_minio: bool = True,
        minio_endpoint_url: str | None = None,
        resolver: Callable[..., list[Any]] | None = None,
    ) -> str:
        validated_url, _, _, _ = cls._validate_url_with_pinned_ip(
            url,
            allow_configured_minio=allow_configured_minio,
            minio_endpoint_url=minio_endpoint_url,
            resolver=resolver,
        )
        return validated_url

    @staticmethod
    def _build_pinned_stream_kwargs(
        target_url: str,
        pinned_ip: str | None,
        orig_host: str | None,
        orig_port: int | None,
    ) -> tuple[str, dict[str, Any]]:
        """Rewrite outbound URL to the validated pinned IP with Host + TLS SNI (blocks DNS rebinding TOCTOU)."""
        if not pinned_ip or not orig_host or pinned_ip == orig_host:
            return target_url, {}
        parsed = urlsplit(target_url)
        ip_host = f"[{pinned_ip}]" if ":" in pinned_ip else pinned_ip
        default_port = 443 if parsed.scheme == "https" else 80
        explicit_port = parsed.port if parsed.port is not None else orig_port
        netloc = f"{ip_host}:{explicit_port}" if explicit_port and explicit_port != default_port else ip_host
        pinned_url = urlunsplit((parsed.scheme, netloc, parsed.path, parsed.query, ""))
        host_header = (
            f"{orig_host}:{explicit_port}"
            if explicit_port and explicit_port != default_port
            else orig_host
        )
        kwargs: dict[str, Any] = {"headers": {"Host": host_header}}
        if parsed.scheme == "https":
            # httpcore expects `sni_hostname` as `str` (encodes IDNA internally on TLS handshake)
            kwargs["extensions"] = {"sni_hostname": orig_host}
        return pinned_url, kwargs

    @classmethod
    async def safe_fetch_bytes(
        cls,
        url: str,
        *,
        allow_configured_minio: bool = True,
        minio_endpoint_url: str | None = None,
        allowed_minio_buckets: Iterable[str] | None = None,
        private_bucket: str | None = None,
        max_bytes: int = 10 * 1024 * 1024,
        timeout_seconds: float = 10.0,
        max_redirects: int = 3,
        client: httpx.AsyncClient | None = None,
        resolver: Callable[..., list[Any]] | None = None,
    ) -> bytes:
        """Validate URL and every redirect hop with Anti-SSRF IP-pinning guard while enforcing a hard byte cap."""
        minio_origins = _configured_minio_origins(minio_endpoint_url)

        def _is_minio_origin(candidate_url: str) -> bool:
            try:
                _o, scheme, host, port = _normalize_origin(candidate_url)
            except ValueError:
                return False
            return (scheme, host, port) in minio_origins

        initial_is_minio = allow_configured_minio and _is_minio_origin(url)

        def _validate_hop(
            candidate_url: str,
            *,
            is_redirect: bool,
        ) -> tuple[str, str | None, str | None, int | None]:
            # Never permit a non-MinIO external URL to redirect into internal MinIO
            hop_allow_minio = allow_configured_minio and (initial_is_minio or not is_redirect)
            validated, pinned_ip, orig_host, orig_port = cls._validate_url_with_pinned_ip(
                candidate_url,
                allow_configured_minio=hop_allow_minio,
                minio_endpoint_url=minio_endpoint_url,
                resolver=resolver,
            )
            if _is_minio_origin(validated):
                if is_redirect and not initial_is_minio:
                    raise SsrfUrlBlockedError(
                        f"Blocked redirect from external URL to internal MinIO endpoint '{validated}'.",
                        details={"url": url, "redirectTarget": validated},
                    )
                _assert_safe_minio_http_url(
                    validated,
                    allowed_minio_buckets=allowed_minio_buckets,
                    private_bucket=private_bucket,
                )
            return validated, pinned_ip, orig_host, orig_port

        current_hop = _validate_hop(url, is_redirect=False)

        async def _do_fetch(http_client: httpx.AsyncClient) -> bytes:
            target, pinned_ip, orig_host, orig_port = current_hop
            for attempt in range(max_redirects + 1):
                fetch_url, stream_kwargs = cls._build_pinned_stream_kwargs(
                    target, pinned_ip, orig_host, orig_port
                )
                async with http_client.stream(
                    "GET",
                    fetch_url,
                    follow_redirects=False,
                    **stream_kwargs,
                ) as resp:
                    if resp.status_code in (301, 302, 303, 307, 308):
                        if attempt >= max_redirects:
                            raise SsrfUrlBlockedError(
                                f"Too many redirects while fetching outbound URL '{url}'.",
                                details={"url": url, "maxRedirects": max_redirects},
                            )
                        location = resp.headers.get("location")
                        if not location:
                            raise SsrfUrlBlockedError(
                                f"Redirect response missing Location header for outbound URL '{url}'.",
                                details={"url": url},
                            )
                        next_url = urljoin(target, location.strip())
                        target, pinned_ip, orig_host, orig_port = _validate_hop(
                            next_url, is_redirect=True
                        )
                        continue
                    resp.raise_for_status()
                    raw_cl = (resp.headers.get("content-length") or "").strip()
                    if raw_cl:
                        try:
                            declared_len = int(raw_cl)
                        except ValueError:
                            declared_len = 0
                        if declared_len > max_bytes:
                            raise InvalidImageMagicBytesError(
                                f"Downloaded image exceeds maximum allowed size of {max_bytes} bytes.",
                                details={"sizeBytes": declared_len, "maxBytes": max_bytes},
                            )
                    buf = bytearray()
                    async for chunk in resp.aiter_bytes():
                        if not chunk:
                            continue
                        if len(buf) + len(chunk) > max_bytes:
                            raise InvalidImageMagicBytesError(
                                f"Downloaded image exceeds maximum allowed size of {max_bytes} bytes.",
                                details={"sizeBytes": len(buf) + len(chunk), "maxBytes": max_bytes},
                            )
                        buf.extend(chunk)
                    return bytes(buf)
            raise SsrfUrlBlockedError(
                f"Too many redirects while fetching outbound URL '{url}'.",
                details={"url": url, "maxRedirects": max_redirects},
            )

        if client is not None:
            return await _do_fetch(client)
        async with httpx.AsyncClient(timeout=timeout_seconds) as own_client:
            return await _do_fetch(own_client)

    @classmethod
    async def resolve_public_or_garment_asset_bytes(
        cls,
        raw_source: str,
        *,
        minio: Any = None,
        minio_endpoint_url: str | None = None,
        allowed_minio_buckets: tuple[str, ...] | frozenset[str] | set[str] | None = None,
        private_bucket: str | None = None,
        allowed_relative_prefixes: tuple[str, ...] = SAFE_STOREFRONT_STATIC_PREFIXES,
        storefront_url: str | None = None,
        max_bytes: int = 10 * 1024 * 1024,
        min_bytes: int = 1,
        timeout_seconds: float = 6.0,
        allow_local_minio_fallback: bool = True,
    ) -> bytes | None:
        """
        Unified Zero-Trust loader for garment/public media bytes across `data:`, `/storage/<bucket>/<key>`,
        jailed `apps/storefront/public` relative paths, `minio://`, and Anti-SSRF validated HTTP(S) URLs.
        Propagates `VtonSecurityError` (`SsrfUrlBlockedError`, `ForbiddenMinioBucketError`, `InvalidImageMagicBytesError`).
        """
        import base64

        from app.config import REPO_ROOT, get_settings

        cleaned = (raw_source or "").strip()
        if not cleaned:
            return None
        lower = cleaned.lower()

        if lower.startswith("data:") and "," in cleaned:
            try:
                raw = base64.b64decode(cleaned.split(",", 1)[1].strip())
            except Exception:
                return None
            if len(raw) > max_bytes:
                raise InvalidImageMagicBytesError(
                    f"Inline data URL exceeds maximum allowed size of {max_bytes} bytes."
                )
            return raw if len(raw) >= min_bytes else None

        cfg = get_settings()
        resolved_endpoint = (
            minio_endpoint_url
            or (getattr(minio, "endpoint_url", None) if minio is not None else None)
            or cfg.minio_endpoint_url
        )
        permitted = _resolve_allowed_public_garment_buckets(
            allowed_buckets=allowed_minio_buckets,
            private_bucket=private_bucket,
        )

        def _read_local_minio(bkt: str, obj_key: str) -> bytes | None:
            if not allow_local_minio_fallback or bkt not in permitted:
                return None
            local_root = (REPO_ROOT / ".local-minio" / bkt).resolve()
            cand = (local_root / obj_key).resolve()
            if cand.is_relative_to(local_root) and cand.is_file() and cand.stat().st_size <= max_bytes:
                data = cand.read_bytes()
                return data if len(data) >= min_bytes else None
            return None

        if lower.startswith(("http://", "https://")):
            parsed_self = urlsplit(cleaned)
            if parsed_self.path.startswith("/storage/") and not parsed_self.username and not parsed_self.password:
                cand_origin = f"{parsed_self.scheme}://{parsed_self.netloc}".lower()
                trusted_self_origins: set[str] = set()
                for raw_self in (
                    storefront_url,
                    os.environ.get("PUBLIC_STOREFRONT_URL"),
                    os.environ.get("NEXT_PUBLIC_STOREFRONT_URL"),
                ):
                    if not raw_self:
                        continue
                    ps = urlsplit(raw_self.strip())
                    if ps.scheme in ("http", "https") and ps.netloc:
                        base_o = f"{ps.scheme}://{ps.netloc}".lower()
                        trusted_self_origins.add(base_o)
                        host_only = ps.hostname or ""
                        if host_only and not host_only.startswith("www.") and "." in host_only:
                            port_sfx = f":{ps.port}" if ps.port else ""
                            trusted_self_origins.add(f"{ps.scheme}://www.{host_only}{port_sfx}".lower())
                if cand_origin in trusted_self_origins:
                    cleaned = parsed_self.path
                    lower = cleaned.lower()

        if cleaned.startswith("/storage/"):
            bkt, obj_key = cls.validate_storage_proxy_garment_path(
                cleaned,
                allowed_buckets=permitted,
                private_bucket=private_bucket,
            )
            if minio is not None:
                try:
                    data = await minio.get_object_bytes(bucket=bkt, key=obj_key)
                    if data and len(data) >= min_bytes:
                        return data
                except Exception:
                    pass
            if resolved_endpoint:
                minio_http_url = f"{resolved_endpoint.rstrip('/')}/{bkt}/{obj_key}"
                try:
                    data = await cls.safe_fetch_bytes(
                        minio_http_url,
                        allow_configured_minio=True,
                        minio_endpoint_url=resolved_endpoint,
                        allowed_minio_buckets=permitted,
                        private_bucket=private_bucket,
                        max_bytes=max_bytes,
                        timeout_seconds=timeout_seconds,
                        max_redirects=0,
                    )
                    if data and len(data) >= min_bytes:
                        return data
                except VtonSecurityError:
                    raise
                except Exception:
                    pass
            return _read_local_minio(bkt, obj_key)

        if cleaned.startswith("/"):
            safe_rel = cls.validate_safe_relative_static_path(
                cleaned,
                allowed_prefixes=allowed_relative_prefixes,
            )
            public_dir = (REPO_ROOT / "apps" / "storefront" / "public").resolve()
            rel_path = safe_rel.lstrip("/")
            top_dir = (public_dir / rel_path.split("/", 1)[0]).resolve()
            candidate = (public_dir / rel_path).resolve()
            if not candidate.is_relative_to(public_dir) or not candidate.is_relative_to(top_dir):
                raise SsrfUrlBlockedError(
                    f"Blocked path traversal outside allowed static directory: '{cleaned}'.",
                    details={"path": cleaned},
                )
            if candidate.is_file() and candidate.stat().st_size <= max_bytes:
                data = await asyncio.to_thread(candidate.read_bytes)
                if data and len(data) >= min_bytes:
                    return data
            if storefront_url:
                sf_base = storefront_url.rstrip("/").replace("http://localhost:", "http://127.0.0.1:")
                try:
                    async with httpx.AsyncClient(timeout=timeout_seconds, follow_redirects=False) as hc:
                        async with hc.stream("GET", f"{sf_base}{safe_rel}", follow_redirects=False) as r:
                            if r.status_code == 200:
                                buf = bytearray()
                                async for chunk in r.aiter_bytes():
                                    if not chunk:
                                        continue
                                    if len(buf) + len(chunk) > max_bytes:
                                        raise InvalidImageMagicBytesError(
                                            f"Downloaded storefront asset exceeds {max_bytes} bytes."
                                        )
                                    buf.extend(chunk)
                                if len(buf) >= min_bytes:
                                    return bytes(buf)
                except VtonSecurityError:
                    raise
                except Exception:
                    pass
            return None

        if lower.startswith("minio://"):
            bkt, obj_key = cls.validate_minio_garment_uri(
                cleaned,
                allowed_buckets=permitted,
                private_bucket=private_bucket,
            )
            if minio is not None:
                try:
                    return await minio.get_object_bytes(bucket=bkt, key=obj_key)
                except Exception:
                    return None
            raise RuntimeError("Direct minio:// URI must be resolved via MinIO storage client.")

        if not lower.startswith(("http://", "https://")):
            raise SsrfUrlBlockedError(
                f"Blocked untrusted local filesystem path or unsupported URL '{cleaned}'.",
                details={"url": cleaned},
            )

        validated_url = cls.validate_garment_source_url(
            cleaned,
            minio_endpoint_url=resolved_endpoint,
            allowed_minio_buckets=permitted,
            private_bucket=private_bucket,
        )
        try:
            data = await cls.safe_fetch_bytes(
                validated_url,
                allow_configured_minio=True,
                minio_endpoint_url=resolved_endpoint,
                allowed_minio_buckets=permitted,
                private_bucket=private_bucket,
                max_bytes=max_bytes,
                timeout_seconds=timeout_seconds,
                max_redirects=0,
            )
            if data and len(data) >= min_bytes:
                return data
        except VtonSecurityError:
            raise
        except Exception:
            pass

        parsed = urlparse(validated_url)
        parts = [p for p in parsed.path.lstrip("/").split("/") if p]
        if len(parts) >= 2 and parts[0] in permitted:
            bkt, obj_key = parts[0], "/".join(parts[1:])
            if minio is not None:
                try:
                    data = await minio.get_object_bytes(bucket=bkt, key=obj_key)
                    if data and len(data) >= min_bytes:
                        return data
                except Exception:
                    pass
            return _read_local_minio(bkt, obj_key)
        return None


def validate_outbound_url(
    url: str,
    *,
    allow_configured_minio: bool = True,
    minio_endpoint_url: str | None = None,
    resolver: Callable[..., list[Any]] | None = None,
) -> str:
    return OutboundUrlAndSsrfGuard.validate_url(
        url,
        allow_configured_minio=allow_configured_minio,
        minio_endpoint_url=minio_endpoint_url,
        resolver=resolver,
    )


# =============================================================================
# Shield 3 — MagicBytesAndPillowSanitizer
# =============================================================================

MAX_IMAGE_BYTES = 10 * 1024 * 1024  # 10 MB hard cap
MAX_IMAGE_WIDTH = 4096
MAX_IMAGE_HEIGHT = 4096
MAX_IMAGE_PIXELS = 16_777_216  # 4096 x 4096 pixel-count OOM cap (SEC-COM-05)
DEFAULT_MAX_IMAGE_DIM: tuple[int, int] = (1024, 1365)


class MagicBytesAndPillowSanitizer:
    """
    Shield 3: Strict Magic Bytes validator (JPEG / PNG / WebP) + 10 MB size cap +
    header-only pixel-count OOM cap (<= 4096x4096 / 16,777,216 px BEFORE pixel decode) +
    Pillow pixel-buffer re-encoder that strips 100% of EXIF, GPS, ICC, XMP, comments,
    and polyglot trailing chunks, outputting clean WebP bytes.
    """

    MAX_BYTES: int = MAX_IMAGE_BYTES
    MAX_WIDTH: int = MAX_IMAGE_WIDTH
    MAX_HEIGHT: int = MAX_IMAGE_HEIGHT
    MAX_PIXELS: int = MAX_IMAGE_PIXELS
    DEFAULT_MAX_DIM: tuple[int, int] = DEFAULT_MAX_IMAGE_DIM

    @classmethod
    def check_header_dimensions(
        cls,
        raw_bytes: bytes,
        *,
        max_width: int = MAX_IMAGE_WIDTH,
        max_height: int = MAX_IMAGE_HEIGHT,
        max_pixels: int = MAX_IMAGE_PIXELS,
    ) -> tuple[int, int]:
        """Header-only dimension & pixel-count OOM cap BEFORE verify()/load()/cv2.imdecode()."""
        try:
            with Image.open(io.BytesIO(raw_bytes)) as img:
                w, h = img.size
        except Image.DecompressionBombError as exc:
            raise InvalidImageMagicBytesError(
                f"Image header exceeds decompression bomb limit ({max_width}x{max_height}, {max_pixels} px).",
                details={"maxWidth": max_width, "maxHeight": max_height, "maxPixels": max_pixels},
            ) from exc
        if w <= 0 or h <= 0:
            raise InvalidImageMagicBytesError("Image dimensions must be positive.")
        if w > max_width or h > max_height or (w * h) > max_pixels:
            raise InvalidImageMagicBytesError(
                f"Image dimensions ({w}x{h}, {w * h} px) exceed maximum allowed limit "
                f"({max_width}x{max_height}, {max_pixels} px).",
                details={
                    "width": w,
                    "height": h,
                    "pixels": w * h,
                    "maxWidth": max_width,
                    "maxHeight": max_height,
                    "maxPixels": max_pixels,
                },
            )
        return w, h

    @classmethod
    def validate_magic_bytes_strict(
        cls,
        raw_bytes: bytes,
        *,
        max_bytes: int = MAX_IMAGE_BYTES,
        max_width: int = MAX_IMAGE_WIDTH,
        max_height: int = MAX_IMAGE_HEIGHT,
        max_pixels: int = MAX_IMAGE_PIXELS,
    ) -> tuple[str, str]:
        if not raw_bytes or len(raw_bytes) < 12:
            raise InvalidImageMagicBytesError(
                "Uploaded or downloaded image is empty or shorter than 12 bytes."
            )
        if len(raw_bytes) > max_bytes:
            raise InvalidImageMagicBytesError(
                f"Image payload ({len(raw_bytes)} bytes) exceeds strict 10 MB limit ({max_bytes} bytes).",
                details={"sizeBytes": len(raw_bytes), "maxBytes": max_bytes},
            )

        if raw_bytes[:3] == b"\xff\xd8\xff":
            detected_mime, ext = "image/jpeg", "jpg"
        elif raw_bytes[:8] == b"\x89PNG\r\n\x1a\n":
            detected_mime, ext = "image/png", "png"
        elif raw_bytes[:4] == b"RIFF" and raw_bytes[8:12] == b"WEBP":
            detected_mime, ext = "image/webp", "webp"
        else:
            raise InvalidImageMagicBytesError(
                "Spoofed or unsupported image Magic Bytes: only authentic JPEG, PNG, and WebP files are accepted.",
                details={"headerHex": raw_bytes[:12].hex()},
            )

        try:
            # SEC-COM-05: Header-only dimension & pixel-count OOM cap BEFORE any pixel decode / verify
            cls.check_header_dimensions(
                raw_bytes,
                max_width=max_width,
                max_height=max_height,
                max_pixels=max_pixels,
            )
            with Image.open(io.BytesIO(raw_bytes)) as img:
                img.verify()
        except InvalidImageMagicBytesError:
            raise
        except Exception as exc:
            raise InvalidImageMagicBytesError(
                f"Corrupted or spoofed image structure rejected by Pillow ({exc.__class__.__name__}).",
                details={"error": str(exc)[:200]},
            ) from exc

        return detected_mime, ext

    @classmethod
    def sanitize_and_reencode_image(
        cls,
        raw_bytes: bytes,
        max_dim: tuple[int, int] = DEFAULT_MAX_IMAGE_DIM,
        *,
        quality: int = 90,
        max_bytes: int = MAX_IMAGE_BYTES,
    ) -> bytes:
        """
        Verify Magic Bytes, apply EXIF orientation transpose, clamp within `max_dim`
        preserving aspect ratio, copy ONLY pure pixel bytes into a brand-new Image
        (100% EXIF/GPS/ICC/comment strip), and encode as clean WebP (`quality=90`).
        """
        cls.validate_magic_bytes_strict(raw_bytes, max_bytes=max_bytes)

        max_w, max_h = int(max_dim[0]), int(max_dim[1])
        if max_w <= 0 or max_h <= 0:
            raise ValueError("max_dim width and height must be positive integers.")

        with Image.open(io.BytesIO(raw_bytes)) as src:
            transposed = ImageOps.exif_transpose(src)
            has_alpha = transposed.mode in ("RGBA", "LA", "PA") or (
                transposed.mode == "P" and "transparency" in transposed.info
            )
            target_mode: Literal["RGB", "RGBA"] = "RGBA" if has_alpha else "RGB"
            converted = transposed.convert(target_mode)

            if converted.width > max_w or converted.height > max_h:
                converted.thumbnail((max_w, max_h), Image.Resampling.LANCZOS)

            # Copy pure pixel buffer into a brand-new Image to guarantee 0% metadata retention
            pixel_bytes = converted.tobytes()
            clean_img = Image.new(target_mode, converted.size)
            clean_img.frombytes(pixel_bytes)

            out = io.BytesIO()
            clean_img.save(
                out,
                format="WEBP",
                quality=quality,
                method=4,
            )
            return out.getvalue()


def sanitize_and_reencode_image(
    raw_bytes: bytes,
    max_dim: tuple[int, int] = DEFAULT_MAX_IMAGE_DIM,
) -> bytes:
    """Module-level Shield 3 entry point: validate Magic Bytes, strip 100% EXIF/GPS, return clean WebP."""
    return MagicBytesAndPillowSanitizer.sanitize_and_reencode_image(
        raw_bytes,
        max_dim=max_dim,
    )


# =============================================================================
# Shield 4 — PrivacyConsentAndRoomAuthGuard
# =============================================================================


class PrivacyConsentAndRoomAuthGuard:
    """
    Shield 4: Enforces explicit `privacyConsent=True` on biometric try-on uploads/synthesis
    and strict owner-identity matching (`user_id` or `guest_session_id`) on job/session/room access.
    """

    @classmethod
    def parse_multipart_consent(cls, raw_value: Any) -> bool:
        if raw_value is True:
            return True
        if isinstance(raw_value, str):
            return raw_value.strip().lower() == "true"
        return False

    @classmethod
    def require_privacy_consent(cls, privacy_consent: Any) -> Literal[True]:
        if privacy_consent is not True:
            raise PrivacyConsentRequiredError()
        return True

    @classmethod
    def assert_job_owner(
        cls,
        *,
        job_user_id: str | None,
        job_guest_session_id: str | None,
        caller_user_id: str | None,
        caller_guest_session_id: str | None,
        is_privileged: bool = False,
    ) -> None:
        if is_privileged:
            return

        owner_user = (job_user_id or "").strip()
        owner_guest = (job_guest_session_id or "").strip()
        req_user = (caller_user_id or "").strip()
        req_guest = (caller_guest_session_id or "").strip()

        if owner_user:
            if not req_user or not hmac.compare_digest(req_user, owner_user):
                raise RoomAuthorizationError(
                    "Access denied: authenticated user does not own this try-on job/session."
                )
            return

        if owner_guest:
            if not req_guest or not hmac.compare_digest(req_guest, owner_guest):
                raise RoomAuthorizationError(
                    "Access denied: guest session ID mismatch for this try-on job/session."
                )
            return

        # Fail-closed when neither user_id nor guest_session_id was recorded on the resource
        raise RoomAuthorizationError(
            "Access denied: try-on job/session has no verifiable owner identity."
        )


# =============================================================================
# Shield 5 — StrictAutoPurge15Min
# =============================================================================

DEFAULT_RETENTION_SECONDS = 900  # 15 minutes hard TTL

PROTECTED_CSKH_EVIDENCE_PREFIXES: tuple[str, ...] = ("chat-proofs/", "chat-receipts/")


def _is_protected_cskh_evidence_key(key: str) -> bool:
    normalized = key.strip().lstrip("/")
    return any(normalized.startswith(prefix) for prefix in PROTECTED_CSKH_EVIDENCE_PREFIXES)


def _ensure_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


class StrictAutoPurge15Min:
    """
    Shield 5: Enforces 15-minute (900s) biometric data retention across:
      1. Immediate deletion of `gradio_client` temp files on D: drive (`GRADIO_TEMP_DIR`).
      2. Permanent deletion of private-tryon MinIO objects older than `retention_seconds` (900s).
    """

    RETENTION_SECONDS: int = DEFAULT_RETENTION_SECONDS
    PROTECTED_CSKH_EVIDENCE_PREFIXES: tuple[str, ...] = PROTECTED_CSKH_EVIDENCE_PREFIXES

    @classmethod
    def cleanup_gradio_temp_dir(
        cls,
        gradio_temp_dir: str | Path,
        *,
        max_age_seconds: float | None = None,
    ) -> list[str]:
        """
        Delete temporary files and subdirectories inside `gradio_temp_dir` on D: drive.
        - `max_age_seconds=None` (default): immediately delete ALL entries inside `gradio_temp_dir`.
        - `max_age_seconds=N`: delete only entries whose mtime is older than `N` seconds.
        Preserves the root `gradio_temp_dir` directory itself.
        """
        target_dir = Path(gradio_temp_dir).resolve()
        # Safety guard: refuse deleting drive roots or parent-less paths
        if len(target_dir.parts) <= 2:
            raise ValueError(f"Refusing to purge unsafe root directory: '{target_dir}'")
        if not target_dir.exists() or not target_dir.is_dir():
            return []

        now_ts = time.time()
        deleted: list[str] = []

        for entry in list(target_dir.iterdir()):
            try:
                if max_age_seconds is not None:
                    age = now_ts - entry.stat().st_mtime
                    if age < max_age_seconds:
                        continue
                if entry.is_dir() and not entry.is_symlink():
                    # Count and unlink nested files first for clean Windows removal
                    for root, _, files in os.walk(entry, topdown=False):
                        for fname in files:
                            fpath = Path(root) / fname
                            try:
                                fpath.unlink(missing_ok=True)
                                deleted.append(str(fpath))
                            except OSError:
                                pass
                    shutil.rmtree(entry, ignore_errors=True)
                    if not entry.exists():
                        deleted.append(str(entry))
                else:
                    entry.unlink(missing_ok=True)
                    deleted.append(str(entry))
            except OSError as exc:
                logger.warning("Failed to delete Gradio temp entry '%s': %s", entry, exc)

        return deleted

    @classmethod
    async def purge_expired_private_tryon_objects(
        cls,
        minio_client: Any,
        bucket: str,
        retention_seconds: int = DEFAULT_RETENTION_SECONDS,
        now: datetime | None = None,
    ) -> list[str]:
        """
        Permanently delete objects in private-tryon MinIO bucket older than `retention_seconds` (default 900s).
        Supports TryVibe async `MinioStorageClient`, official `minio.Minio`, and `boto3` S3 clients.
        """
        if minio_client is None or not bucket:
            return []

        current_utc = _ensure_utc(now or datetime.now(timezone.utc))
        cutoff_utc = current_utc - timedelta(seconds=max(1, int(retention_seconds)))
        deleted_keys: list[str] = []

        # Path A: TryVibe async MinioStorageClient (or FakeMinioStorageClient)
        list_fn = getattr(minio_client, "list_objects", None)
        delete_fn = getattr(minio_client, "delete_object", None)
        if list_fn is not None and inspect.iscoroutinefunction(list_fn) and delete_fn is not None:
            objects = await list_fn(bucket=bucket)
            for obj in objects:
                if not isinstance(obj, dict):
                    continue
                key = str(obj.get("key") or obj.get("Key") or "")
                last_mod = obj.get("last_modified") or obj.get("LastModified")
                if not key or not isinstance(last_mod, datetime) or _is_protected_cskh_evidence_key(key):
                    continue
                if _ensure_utc(last_mod) <= cutoff_utc:
                    ok = await delete_fn(bucket=bucket, key=key)
                    if ok is not False:
                        deleted_keys.append(key)
            return deleted_keys

        # Path B: Official `minio.Minio` sync SDK (`list_objects` + `remove_object`)
        remove_fn = getattr(minio_client, "remove_object", None)
        if list_fn is not None and remove_fn is not None:
            def _purge_minio_sdk_sync() -> list[str]:
                removed: list[str] = []
                for obj in list_fn(bucket, recursive=True):
                    key = str(getattr(obj, "object_name", "") or "")
                    last_mod = getattr(obj, "last_modified", None)
                    if not key or not isinstance(last_mod, datetime) or _is_protected_cskh_evidence_key(key):
                        continue
                    if _ensure_utc(last_mod) <= cutoff_utc:
                        remove_fn(bucket, key)
                        removed.append(key)
                return removed

            return await asyncio.to_thread(_purge_minio_sdk_sync)

        # Path C: Raw `boto3` S3 client (`list_objects_v2` + `delete_object`)
        list_v2 = getattr(minio_client, "list_objects_v2", None)
        if list_v2 is not None and delete_fn is not None:
            def _purge_boto3_sync() -> list[str]:
                removed: list[str] = []
                token: str | None = None
                while True:
                    kwargs: dict[str, Any] = {"Bucket": bucket}
                    if token:
                        kwargs["ContinuationToken"] = token
                    page = list_v2(**kwargs)
                    for obj in page.get("Contents", []):
                        key = str(obj.get("Key") or "")
                        last_mod = obj.get("LastModified")
                        if not key or not isinstance(last_mod, datetime) or _is_protected_cskh_evidence_key(key):
                            continue
                        if _ensure_utc(last_mod) <= cutoff_utc:
                            delete_fn(Bucket=bucket, Key=key)
                            removed.append(key)
                    if not page.get("IsTruncated"):
                        break
                    token = page.get("NextContinuationToken")
                return removed

            return await asyncio.to_thread(_purge_boto3_sync)

        raise TypeError(
            "Unsupported minio_client: expected MinioStorageClient, minio.Minio, or boto3 S3 client."
        )


def cleanup_gradio_temp_dir(
    gradio_temp_dir: str | Path,
    *,
    max_age_seconds: float | None = None,
) -> list[str]:
    return StrictAutoPurge15Min.cleanup_gradio_temp_dir(
        gradio_temp_dir,
        max_age_seconds=max_age_seconds,
    )


async def purge_expired_private_tryon_objects(
    minio_client: Any,
    bucket: str,
    retention_seconds: int = DEFAULT_RETENTION_SECONDS,
    now: datetime | None = None,
) -> list[str]:
    return await StrictAutoPurge15Min.purge_expired_private_tryon_objects(
        minio_client=minio_client,
        bucket=bucket,
        retention_seconds=retention_seconds,
        now=now,
    )
