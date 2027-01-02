from __future__ import annotations

import struct
import zlib
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.config import DEFAULT_DEV_WORKER_SECRET, WorkerSettings
from app.main import (
    MAX_IMAGE_HEIGHT,
    MAX_IMAGE_PIXELS,
    MAX_IMAGE_WIDTH,
    WorkerValidationError,
    create_worker_app,
    validate_image_magic_bytes,
)


def _make_png_header_bomb(width: int = 9000, height: int = 9000) -> bytes:
    sig = b"\x89PNG\r\n\x1a\n"

    def _chunk(ctype: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(ctype + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + ctype + data + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    idat = zlib.compress(b"\x00" * 16)
    return sig + _chunk(b"IHDR", ihdr) + _chunk(b"IDAT", idat) + _chunk(b"IEND", b"")


def test_sec_com_05_worker_rejects_9000x9000_png_header_before_decode() -> None:
    bomb = _make_png_header_bomb(9000, 9000)
    assert len(bomb) < 256
    with pytest.raises(WorkerValidationError) as exc_info:
        validate_image_magic_bytes(bomb, label="person_image")
    assert exc_info.value.status_code == 400
    assert exc_info.value.details["width"] == 9000
    assert exc_info.value.details["maxWidth"] == MAX_IMAGE_WIDTH
    assert exc_info.value.details["maxHeight"] == MAX_IMAGE_HEIGHT
    assert exc_info.value.details["maxPixels"] == MAX_IMAGE_PIXELS


def test_sec_com_07_worker_progress_requires_secret_unconditionally(tmp_path: Path) -> None:
    cfg = WorkerSettings(
        _env_file=None,
        local_vton_worker_secret="strong-test-secret-2026-abcd",
        local_vton_models_dir=str(tmp_path / "models"),
        local_vton_tmp_dir=str(tmp_path / "tmp"),
        local_vton_prewarm_on_startup=False,
    )
    app = create_worker_app(settings=cfg)
    with TestClient(app) as client:
        # Missing X-TryOn-Worker-Secret MUST fail with 401 (no longer fails open!)
        r_no_hdr = client.get("/worker/progress/job-123")
        assert r_no_hdr.status_code == 401
        assert r_no_hdr.json()["code"] == "INVALID_WORKER_SECRET"

        # Wrong secret fails with 401
        r_bad = client.get(
            "/worker/progress/job-123",
            headers={"X-TryOn-Worker-Secret": "wrong-secret"},
        )
        assert r_bad.status_code == 401

        # Valid secret reaches handler (404 unknown job)
        r_ok = client.get(
            "/worker/progress/job-123",
            headers={"X-TryOn-Worker-Secret": "strong-test-secret-2026-abcd"},
        )
        assert r_ok.status_code == 404


def test_sec_com_07_worker_config_fails_closed_on_default_secret_in_production(
    tmp_path: Path,
) -> None:
    with pytest.raises(ValueError, match="LOCAL_VTON_WORKER_SECRET"):
        WorkerSettings(
            _env_file=None,
            app_env="production",
            local_vton_worker_secret=DEFAULT_DEV_WORKER_SECRET,
            local_vton_models_dir=str(tmp_path / "models"),
            local_vton_tmp_dir=str(tmp_path / "tmp"),
        )


def test_fix3_scanner_and_endpoints_reject_oversized_png_before_decode(
    tmp_path: Path,
) -> None:
    import base64
    from unittest.mock import patch

    import cv2

    from app.garment_scanner import (
        GarmentScannerValidationError,
        decode_ram_image_strip_exif,
    )
    from app.motion_reel_engine import (
        MotionReelValidationError,
        validate_and_decode_still_image,
    )

    bomb = _make_png_header_bomb(9000, 9000)
    bomb_b64 = base64.b64encode(bomb).decode("ascii")

    # 1) Direct scanner decoder rejects BEFORE cv2.imdecode
    with patch.object(
        cv2,
        "imdecode",
        side_effect=AssertionError("cv2.imdecode must NOT be called on oversized header"),
    ):
        with pytest.raises(GarmentScannerValidationError) as exc_info:
            decode_ram_image_strip_exif(bomb, label="image_b64")
    assert exc_info.value.status_code == 400
    assert exc_info.value.details["width"] == 9000

    # 2) Direct motion reel decoder rejects BEFORE decode
    with pytest.raises(MotionReelValidationError) as m_exc:
        validate_and_decode_still_image(bomb, label="imageBase64")
    assert m_exc.value.status_code == 400
    assert m_exc.value.details["width"] == 9000

    # 3) HTTP /worker/scan-garment & /worker/extract-fitted-layer reject BEFORE scanner thread
    secret = "strong-test-secret-2026-abcd"
    cfg = WorkerSettings(
        _env_file=None,
        local_vton_worker_secret=secret,
        local_vton_models_dir=str(tmp_path / "models"),
        local_vton_tmp_dir=str(tmp_path / "tmp"),
        local_vton_prewarm_on_startup=False,
    )
    app = create_worker_app(settings=cfg)
    with TestClient(app) as client:
        for path, payload in (
            ("/worker/scan-garment", {"image_b64": bomb_b64}),
            ("/worker/extract-fitted-layer", {"image_b64": bomb_b64, "slot": "upper"}),
        ):
            resp = client.post(
                path,
                headers={"X-TryOn-Worker-Secret": secret},
                json=payload,
            )
            assert resp.status_code == 400
            assert resp.json()["code"] == "INVALID_IMAGE_MAGIC_BYTES"


def test_phase2c_worker_multipart_stream_cap_aborts_with_413(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import app.main as worker_main

    monkeypatch.setattr(worker_main, "MAX_IMAGE_BYTES", 2048)

    secret = "strong-test-secret-2026-abcd"
    cfg = WorkerSettings(
        _env_file=None,
        local_vton_worker_secret=secret,
        local_vton_models_dir=str(tmp_path / "models"),
        local_vton_tmp_dir=str(tmp_path / "tmp"),
        local_vton_prewarm_on_startup=False,
    )
    app = create_worker_app(settings=cfg)
    oversized = b"\xff\xd8\xff\xe0" + (b"A" * 3000)
    small = b"\xff\xd8\xff\xe0" + (b"B" * 128)
    with TestClient(app) as client:
        resp = client.post(
            "/v1/local-vton/synthesize",
            headers={"X-TryOn-Worker-Secret": secret},
            files={
                "person_image": ("person.jpg", oversized, "image/jpeg"),
                "garment_image": ("garment.jpg", small, "image/jpeg"),
            },
        )
        assert resp.status_code == 413
        assert resp.json()["code"] == "FILE_TOO_LARGE"
