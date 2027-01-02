from __future__ import annotations

import io
from typing import Any

from PIL import Image


def verify_image_header_and_magic(
    raw_bytes: bytes,
    *,
    label: str,
    max_bytes: int,
    max_width: int = 4096,
    max_height: int = 4096,
    max_pixels: int = 16_777_216,
    error_cls: type[Exception],
    default_error_code: str = "INVALID_IMAGE_MAGIC_BYTES",
    size_error_code: str | None = None,
    verify_structure: bool = True,
) -> tuple[str, str, int, int]:
    """Shared Zero-PII RAM image magic-bytes, byte-size, and header pixel-cap validator."""
    def _raise(msg: str, *, code: str | None = None, details: dict[str, Any] | None = None) -> Any:
        raise error_cls(
            msg,
            code=code or default_error_code,
            details=details or {"field": label},
        )

    if not raw_bytes or len(raw_bytes) < 12:
        _raise(f"{label} payload is empty or shorter than 12 bytes.")
    if len(raw_bytes) > max_bytes:
        _raise(
            f"{label} exceeds maximum {max(1, max_bytes // (1024 * 1024))} MB limit ({len(raw_bytes)} bytes).",
            code=size_error_code,
            details={"field": label, "sizeBytes": len(raw_bytes), "maxBytes": max_bytes},
        )

    if raw_bytes[:3] == b"\xff\xd8\xff":
        mime, ext = "image/jpeg", "jpg"
    elif raw_bytes[:8] == b"\x89PNG\r\n\x1a\n":
        mime, ext = "image/png", "png"
    elif raw_bytes[:4] == b"RIFF" and raw_bytes[8:12] == b"WEBP":
        mime, ext = "image/webp", "webp"
    else:
        _raise(
            f"{label} has invalid Magic Bytes: only authentic JPEG, PNG, and WebP are accepted.",
            details={"field": label, "headerHex": raw_bytes[:12].hex()},
        )

    try:
        with Image.open(io.BytesIO(raw_bytes)) as img:
            w, h = img.size
            if w <= 0 or h <= 0:
                _raise(f"{label} has non-positive image dimensions.")
            if w > max_width or h > max_height or (w * h) > max_pixels:
                _raise(
                    f"{label} dimensions ({w}x{h}, {w * h} px) exceed maximum allowed limit "
                    f"({max_width}x{max_height}, {max_pixels} px).",
                    details={
                        "field": label,
                        "width": w,
                        "height": h,
                        "pixels": w * h,
                        "maxWidth": max_width,
                        "maxHeight": max_height,
                        "maxPixels": max_pixels,
                    },
                )
            if verify_structure:
                img.verify()
    except error_cls:
        raise
    except Exception as exc:
        raise error_cls(
            f"{label} failed Pillow image structure verification ({exc.__class__.__name__}).",
            code=default_error_code,
            details={"field": label},
        ) from exc

    return mime, ext, w, h
