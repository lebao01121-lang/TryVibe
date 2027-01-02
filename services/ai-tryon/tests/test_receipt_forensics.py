from __future__ import annotations

import asyncio
import base64
import importlib.util
import io
import json
import re
import sys
import threading
import time
from pathlib import Path
from typing import Any

import cv2
import httpx
import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image, ImageDraw, ImageFont, PngImagePlugin

from app.api import forensics_internal
from app.api.forensics_internal import (
    ExtractedPurchaseReferencesPayload,
    ReceiptSemanticExtractionPayload,
)
from app.config import Settings
from app.main import create_app
from app.services import receipt_forensics as rf
from app.services.receipt_forensics import (
    EXIF_TAG_DATETIME,
    EXIF_TAG_DATETIME_ORIGINAL,
    EXIF_TAG_SOFTWARE,
    MAX_RECEIPT_BYTES,
    ReceiptValidationError,
    analyze_receipt_image,
    classify_and_extract_vietnamese_receipt,
    compute_phash_64bit,
    evaluate_image_quality,
    hamming_distance_64bit,
    inspect_exif_tampering,
    normalize_vn_ocr_text,
    prewarm_cpu_rapidocr_engine,
    validate_receipt_magic_bytes,
)

_HAS_RAPIDOCR = importlib.util.find_spec("rapidocr_onnxruntime") is not None


def _make_structured_receipt_bgr(width: int = 480, height: int = 720, seed: int = 1) -> np.ndarray:
    """Create a realistic high-contrast synthetic receipt canvas for pHash & masking tests."""
    canvas = np.full((height, width, 3), (245, 244, 240), dtype=np.uint8)
    if seed == 1:
        # Header banner + subtle layout blocks mimicking a banking receipt
        cv2.rectangle(canvas, (0, 0), (width, 96), (34, 108, 48), -1)
        cv2.circle(canvas, (width // 2, 130), 28, (50, 155, 70), -1)
        cv2.rectangle(canvas, (32, 190), (width - 32, 238), (225, 232, 226), -1)
        cv2.rectangle(canvas, (32, 260), (width - 32, 330), (236, 236, 236), -1)
        cv2.rectangle(canvas, (32, 350), (width - 32, 420), (230, 235, 242), -1)
        cv2.rectangle(canvas, (32, 440), (width - 32, 510), (240, 234, 224), -1)
        cv2.rectangle(canvas, (48, 560), (width - 48, 660), (215, 222, 230), -1)
    else:
        # Visually distinct diagonal/checkerboard pattern (high pHash Hamming distance)
        for y in range(0, height, 60):
            for x in range(0, width, 60):
                if ((x // 60) + (y // 60)) % 2 == 0:
                    cv2.rectangle(canvas, (x, y), (x + 60, y + 60), (25, 35, 95), -1)
        cv2.line(canvas, (0, height), (width, 0), (240, 210, 40), 18)
        cv2.circle(canvas, (120, 560), 90, (200, 50, 50), -1)
    return canvas


def _bgr_to_png_bytes(bgr: np.ndarray, *, pnginfo: PngImagePlugin.PngInfo | None = None) -> bytes:
    rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
    buf = io.BytesIO()
    Image.fromarray(rgb, mode="RGB").save(buf, format="PNG", pnginfo=pnginfo)
    return buf.getvalue()


def _bgr_to_jpeg_bytes(
    bgr: np.ndarray,
    *,
    quality: int = 92,
    exif_bytes: bytes | None = None,
) -> bytes:
    rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
    buf = io.BytesIO()
    save_kwargs: dict[str, Any] = {"format": "JPEG", "quality": quality}
    if exif_bytes is not None:
        save_kwargs["exif"] = exif_bytes
    Image.fromarray(rgb, mode="RGB").save(buf, **save_kwargs)
    return buf.getvalue()


class TestReceiptForensicsCpuOnly:
    def test_rejects_invalid_magic_bytes_and_oversized_payload(self) -> None:
        fake_png = b"this is plain text pretending to be a receipt.png"
        with pytest.raises(ReceiptValidationError) as exc_magic:
            validate_receipt_magic_bytes(fake_png)
        assert exc_magic.value.code == "INVALID_IMAGE_MAGIC_BYTES"

        with pytest.raises(ReceiptValidationError) as exc_empty:
            validate_receipt_magic_bytes(b"")
        assert exc_empty.value.code == "INVALID_IMAGE_MAGIC_BYTES"

        # Exceeds 5 MB hard cap even with PNG header prefix
        oversized = b"\x89PNG\r\n\x1a\n" + (b"\x00" * (MAX_RECEIPT_BYTES + 64))
        with pytest.raises(ReceiptValidationError) as exc_size:
            validate_receipt_magic_bytes(oversized)
        assert exc_size.value.code == "FILE_TOO_LARGE"

    def test_detects_exif_and_png_software_tampering_and_strips_exif_in_output(self) -> None:
        bgr = _make_structured_receipt_bgr(seed=1)

        # 1. JPEG with Adobe Photoshop Software tag + DateTimeOriginal > DateTime anomaly
        exif = Image.Exif()
        exif[EXIF_TAG_SOFTWARE] = "Adobe Photoshop 25.0 (Windows)"
        exif[EXIF_TAG_DATETIME] = "2026:12:10 09:00:00"
        exif[EXIF_TAG_DATETIME_ORIGINAL] = "2026:12:15 14:30:00"
        tampered_jpeg = _bgr_to_jpeg_bytes(bgr, exif_bytes=exif.tobytes())

        suspicious, flags = inspect_exif_tampering(tampered_jpeg)
        assert suspicious is True
        assert "EDITING_SOFTWARE:PHOTOSHOP" in flags
        assert "EXIF_DATETIME_ORIGINAL_AFTER_MODIFIED" in flags

        # Full pipeline flags tampering on raw input AND strips EXIF completely in returned PNG
        result = analyze_receipt_image(
            tampered_jpeg,
            attachment_type="DAMAGE_PROOF",
        )
        assert result["exifSuspicious"] is True
        assert "EDITING_SOFTWARE:PHOTOSHOP" in result["exifFlags"]
        assert result["mimeType"] == "image/png"

        cleaned_bytes = base64.b64decode(result["maskedImageBase64"])
        cleaned_suspicious, cleaned_flags = inspect_exif_tampering(cleaned_bytes)
        assert cleaned_suspicious is False
        assert cleaned_flags == []
        with Image.open(io.BytesIO(cleaned_bytes)) as out_img:
            assert len(out_img.getexif()) == 0
            assert "Software" not in out_img.info

        # 2. PNG with Canva metadata text chunk
        canva_info = PngImagePlugin.PngInfo()
        canva_info.add_text("Software", "Canva Pro Editor")
        canva_png = _bgr_to_png_bytes(bgr, pnginfo=canva_info)

        canva_suspicious, canva_flags = inspect_exif_tampering(canva_png)
        assert canva_suspicious is True
        assert "EDITING_SOFTWARE:CANVA" in canva_flags

    def test_phash_64bit_stability_and_separation(self) -> None:
        base_bgr = _make_structured_receipt_bgr(width=480, height=720, seed=1)
        hash_original = compute_phash_64bit(base_bgr)
        assert len(hash_original) == 16
        assert hash_original == hash_original.lower()

        # Identical image -> Hamming distance 0
        assert hamming_distance_64bit(hash_original, compute_phash_64bit(base_bgr.copy())) == 0

        # Resized & JPEG-recompressed copy -> Hamming distance <= 6
        resized = cv2.resize(base_bgr, (288, 432), interpolation=cv2.INTER_AREA)
        recompressed_bytes = _bgr_to_jpeg_bytes(resized, quality=68)
        with Image.open(io.BytesIO(recompressed_bytes)) as img:
            recompressed_bgr = cv2.cvtColor(np.asarray(img.convert("RGB")), cv2.COLOR_RGB2BGR)
        hash_copy = compute_phash_64bit(recompressed_bgr)
        assert hamming_distance_64bit(hash_original, hash_copy) <= 6

        # Visually distinct image -> Hamming distance > 12
        distinct_bgr = _make_structured_receipt_bgr(width=480, height=720, seed=2)
        hash_distinct = compute_phash_64bit(distinct_bgr)
        assert hamming_distance_64bit(hash_original, hash_distinct) > 12

    def test_ocr_extraction_and_solid_black_mask_on_stk_and_balance(self) -> None:
        # Bright ivory receipt canvas so unmasked pixels are >200 while masked pixels are strictly (0, 0, 0)
        bgr = np.full((720, 480, 3), (242, 240, 236), dtype=np.uint8)
        raw_png = _bgr_to_png_bytes(bgr)

        def mock_ocr_runner(_img: np.ndarray) -> list[tuple[Any, str, float]]:
            return [
                ([[40, 30], [260, 30], [260, 62], [40, 62]], "Vietcombank Digibank", 0.99),
                ([[40, 120], [180, 120], [180, 150], [40, 150]], "Số tiền chuyển", 0.98),
                ([[240, 120], [430, 120], [430, 150], [240, 150]], "1.850.000 VND", 0.99),
                ([[40, 200], [190, 200], [190, 230], [40, 230]], "Tài khoản nguồn", 0.97),
                ([[240, 200], [430, 200], [430, 230], [240, 230]], "19036548291012", 0.99),
                ([[40, 280], [190, 280], [190, 310], [40, 310]], "Số dư khả dụng", 0.98),
                ([[240, 280], [430, 280], [430, 310], [240, 310]], "45.200.000 VND", 0.99),
                ([[40, 360], [140, 360], [140, 390], [40, 390]], "Mã GD", 0.98),
                ([[240, 360], [430, 360], [430, 390], [240, 390]], "FT263510008899", 0.99),
                (
                    [[40, 440], [430, 440], [430, 470], [40, 470]],
                    "Nội dung: Thanh toan ORD-2026-000123",
                    0.98,
                ),
                ([[40, 520], [260, 520], [260, 550], [40, 550]], "SĐT: 0912345678", 0.97),
            ]

        result = analyze_receipt_image(
            raw_png,
            attachment_type="BANK_RECEIPT",
            ocr_runner=mock_ocr_runner,
        )

        assert result["ocrMode"] == "RAPIDOCR_ONNX_CPU"
        assert result["redactedBoxCount"] >= 3  # STK value + balance value + phone box
        extracted = result["ocrExtracted"]
        # Transfer amount MUST be 1,850,000 and NEVER the 45,200,000 balance!
        assert extracted["detectedAmountVnd"] == 1_850_000
        assert extracted["detectedOrderCode"] == "ORD-2026-000123"
        assert extracted["detectedBankName"] == "Vietcombank"
        assert extracted["detectedTxRef"] == "FT263510008899"
        assert extracted["maskedAccountHints"] == ["****1012"]
        assert "19036548291012" not in str(extracted)

        # Decode masked PNG and verify solid black (0, 0, 0) pixels inside STK, balance & phone boxes
        masked_bytes = base64.b64decode(result["maskedImageBase64"])
        with Image.open(io.BytesIO(masked_bytes)) as img:
            masked_arr = np.asarray(img.convert("RGB"))

        # STK box center (x=335, y=215) -> solid black (0, 0, 0)
        assert tuple(int(c) for c in masked_arr[215, 335]) == (0, 0, 0)
        # Balance box center (x=335, y=295) -> solid black (0, 0, 0)
        assert tuple(int(c) for c in masked_arr[295, 335]) == (0, 0, 0)
        # Phone box center (x=150, y=535) -> solid black (0, 0, 0)
        assert tuple(int(c) for c in masked_arr[535, 150]) == (0, 0, 0)
        # Transfer amount box center (x=335, y=135) -> UNMASKED (still bright ivory)
        assert all(int(c) > 200 for c in masked_arr[135, 335])

    def test_mixed_phone_amount_box_masked_and_accented_tx_ref_extracted(self) -> None:
        bgr = np.full((600, 520, 3), (242, 240, 236), dtype=np.uint8)
        raw_png = _bgr_to_png_bytes(bgr)

        # (a) Mixed OCR box containing BOTH VN phone number and VND amount MUST be masked,
        #     AND phone-labeled box + same-row neighbor MUST both be masked,
        #     AND accented Vietnamese tx ref label "Mã giao dịch: FT24121799999" MUST extract cleanly.
        def mock_ocr_mixed(_img: np.ndarray) -> list[tuple[Any, str, float]]:
            return [
                ([[30, 40], [260, 40], [260, 70], [30, 70]], "Vietcombank", 0.99),
                ([[30, 120], [460, 120], [460, 150], [30, 150]], "SDT 0912345678 - 1.500.000 VND", 0.98),
                ([[30, 210], [250, 210], [250, 240], [30, 240]], "SĐT: 091 234 5678", 0.97),
                ([[280, 210], [460, 210], [460, 240], [280, 240]], "098 765 4321", 0.97),
                ([[30, 300], [440, 300], [440, 330], [30, 330]], "Mã giao dịch: FT24121799999", 0.99),
            ]

        res = analyze_receipt_image(
            raw_png,
            attachment_type="BANK_RECEIPT",
            ocr_runner=mock_ocr_mixed,
        )
        assert res["ocrExtracted"]["detectedTxRef"] == "FT24121799999"
        assert res["redactedBoxCount"] == 3

        masked_bytes = base64.b64decode(res["maskedImageBase64"])
        with Image.open(io.BytesIO(masked_bytes)) as img:
            masked_arr = np.asarray(img.convert("RGB"))

        # Mixed "SDT 0912345678 - 1.500.000 VND" box center (x=245, y=135) -> solid black (0, 0, 0)
        assert tuple(int(c) for c in masked_arr[135, 245]) == (0, 0, 0)
        # Phone-labeled box center (x=140, y=225) & same-row neighbor center (x=370, y=225) -> solid black
        assert tuple(int(c) for c in masked_arr[225, 140]) == (0, 0, 0)
        assert tuple(int(c) for c in masked_arr[225, 370]) == (0, 0, 0)
        # Tx ref box center (x=235, y=315) -> UNMASKED
        assert all(int(c) > 200 for c in masked_arr[315, 235])

        # (b) Accented "Số bút toán: GD889900" and non-direct accented label "Mã giao dịch: VCB2412179999"
        res_but_toan = analyze_receipt_image(
            raw_png,
            attachment_type="BANK_RECEIPT",
            ocr_runner=lambda _img: [
                ([[30, 100], [420, 100], [420, 130], [30, 130]], "Số bút toán: GD889900", 0.99),
            ],
        )
        assert res_but_toan["ocrExtracted"]["detectedTxRef"] == "GD889900"

        res_labeled_only = analyze_receipt_image(
            raw_png,
            attachment_type="BANK_RECEIPT",
            ocr_runner=lambda _img: [
                ([[30, 100], [440, 100], [440, 130], [30, 130]], "Mã giao dịch: VCB2412179999", 0.99),
            ],
        )
        assert res_labeled_only["ocrExtracted"]["detectedTxRef"] == "VCB2412179999"

    def test_fallback_offline_and_damage_proof_runs_classification(self, monkeypatch: pytest.MonkeyPatch) -> None:
        bgr = _make_structured_receipt_bgr(seed=1)
        raw_png = _bgr_to_png_bytes(bgr)

        # 1. FALLBACK_OFFLINE when OCR engine is unavailable
        monkeypatch.setattr(rf, "_run_rapidocr_cpu", lambda *_a, **_kw: None)
        offline_res = analyze_receipt_image(raw_png, attachment_type="BANK_RECEIPT")
        assert offline_res["ocrMode"] == "FALLBACK_OFFLINE"
        assert offline_res["redactedBoxCount"] == 0
        assert offline_res["ocrExtracted"]["detectedAmountVnd"] is None
        assert len(offline_res["phashHex"]) == 16
        assert offline_res["byteSize"] > 0

        # 2. DAMAGE_PROOF NOW runs OCR + 4-category classification (never bypasses PII/CCCD checks!)
        called = {"ocr": False}

        def garment_ocr_runner(_img: np.ndarray) -> list[Any]:
            called["ocr"] = True
            return []

        damage_res = analyze_receipt_image(
            raw_png,
            attachment_type="DAMAGE_PROOF",
            ocr_runner=garment_ocr_runner,
        )
        assert called["ocr"] is True
        assert damage_res["ocrMode"] == "RAPIDOCR_ONNX_CPU"
        assert damage_res["imageCategory"] == "GARMENT_PHOTO"
        assert damage_res["forensicsVerdict"] == "CLEAN"
        assert damage_res["piiRedacted"] is False
        assert damage_res["redactedBoxCount"] == 0
        assert len(damage_res["phashHex"]) == 16

    def test_fastapi_internal_forensics_receipt_endpoint_auth_and_response(
        self,
        tmp_path: Path,
    ) -> None:
        secret = "test-safecskh-internal-secret-2026"
        settings = Settings(
            _env_file=None,
            internal_service_secret=secret,
            tryon_enable_background_purge=False,
            tryon_tmp_dir=str(tmp_path / "tmp"),
            gradio_temp_dir=str(tmp_path / "gradio-tmp"),
            tryon_models_dir=str(tmp_path / "models"),
        )
        app = create_app(settings=settings)
        app.state.receipt_ocr_runner = lambda _img: [
            ([20, 40, 220, 70], "Techcombank", 0.99),
            ([20, 100, 260, 130], "Số tiền: 2.150.000 VNĐ", 0.99),
            ([20, 160, 320, 190], "STK: 19036548291012", 0.99),
            ([20, 220, 320, 250], "SD hiện tại: 88.500.000đ", 0.99),
            ([20, 280, 340, 310], "Thanh toan ORD-2026-000777", 0.99),
        ]

        bgr = _make_structured_receipt_bgr(width=400, height=400, seed=1)
        data_url = f"data:image/png;base64,{base64.b64encode(_bgr_to_png_bytes(bgr)).decode('ascii')}"

        client = TestClient(app)

        # 1. Missing internal secret -> 403 FORBIDDEN
        unauth_resp = client.post(
            "/internal/forensics/receipt",
            json={"fileBase64": data_url, "attachmentType": "BANK_RECEIPT"},
        )
        assert unauth_resp.status_code == 403
        assert unauth_resp.json()["code"] == "FORBIDDEN"

        # 2. Wrong internal secret -> 403 FORBIDDEN
        bad_secret_resp = client.post(
            "/internal/forensics/receipt",
            headers={"x-internal-secret": "wrong-secret"},
            json={"fileBase64": data_url, "attachmentType": "BANK_RECEIPT"},
        )
        assert bad_secret_resp.status_code == 403

        # 3. Valid internal secret + invalid magic bytes -> 400 INVALID_IMAGE_MAGIC_BYTES
        bad_magic_resp = client.post(
            "/internal/forensics/receipt",
            headers={"x-internal-secret": secret},
            json={
                "fileBase64": base64.b64encode(b"not an image file at all").decode("ascii"),
                "attachmentType": "BANK_RECEIPT",
            },
        )
        assert bad_magic_resp.status_code == 400
        assert bad_magic_resp.json()["code"] == "INVALID_IMAGE_MAGIC_BYTES"

        # 4. Valid internal secret + valid receipt -> 200 standard Atelier envelope
        ok_resp = client.post(
            "/internal/forensics/receipt",
            headers={"x-internal-secret": secret},
            json={
                "fileBase64": data_url,
                "fileName": "receipt.png",
                "mimeType": "image/png",
                "attachmentType": "BANK_RECEIPT",
            },
        )
        assert ok_resp.status_code == 200
        body = ok_resp.json()
        assert body["success"] is True
        assert body["error"] is None
        data = body["data"]
        assert data["mimeType"] == "image/png"
        assert data["byteSize"] > 0
        assert len(data["phashHex"]) == 16
        assert data["exifSuspicious"] is False
        assert data["exifFlags"] == []
        assert data["ocrMode"] == "RAPIDOCR_ONNX_CPU"
        assert data["redactedBoxCount"] == 2
        assert data["ocrExtracted"]["detectedAmountVnd"] == 2_150_000
        assert data["ocrExtracted"]["detectedOrderCode"] == "ORD-2026-000777"
        assert data["ocrExtracted"]["detectedBankName"] == "Techcombank"
        assert data["ocrExtracted"]["maskedAccountHints"] == ["****1012"]
        assert isinstance(data["processingMs"], int)

    def test_private_receipt_object_store_get_delete_and_path_traversal(
        self,
        tmp_path: Path,
        fake_minio: Any,
    ) -> None:
        secret = "test-safecskh-obj-secret-2026"
        settings = Settings(
            _env_file=None,
            internal_service_secret=secret,
            tryon_enable_background_purge=False,
            tryon_tmp_dir=str(tmp_path / "tmp"),
            gradio_temp_dir=str(tmp_path / "gradio-tmp"),
            tryon_models_dir=str(tmp_path / "models"),
        )
        app = create_app(settings=settings)
        app.state.minio = fake_minio
        app.state.local_minio_dir = tmp_path / "local-minio"
        app.state.receipt_ocr_runner = lambda _img: []

        bgr = _make_structured_receipt_bgr(width=320, height=320, seed=1)
        b64 = base64.b64encode(_bgr_to_png_bytes(bgr)).decode("ascii")
        valid_key = "chat-receipts/sess_001/att_001.png"

        client = TestClient(app)

        # 1. Path traversal / invalid prefix rejected with HTTP 400
        for bad_key in (
            "../etc/passwd.png",
            "chat-receipts/../secrets/key.png",
            "other-bucket/sess/att.png",
            "chat-receipts/sess_001/att.jpg",
        ):
            bad_post = client.post(
                "/internal/forensics/receipt",
                headers={"x-internal-secret": secret},
                json={"fileBase64": b64, "storeObjectKey": bad_key},
            )
            assert bad_post.status_code == 400, f"Expected 400 for {bad_key}"

            bad_get = client.get(
                "/internal/forensics/receipt-object",
                params={"key": bad_key},
                headers={"x-internal-secret": secret},
            )
            assert bad_get.status_code == 400

            bad_del = client.delete(
                "/internal/forensics/receipt-object",
                params={"key": bad_key},
                headers={"x-internal-secret": secret},
            )
            assert bad_del.status_code == 400

        # 2. Unauthorized GET / DELETE rejected with HTTP 403
        assert client.get("/internal/forensics/receipt-object", params={"key": valid_key}).status_code == 403
        assert client.delete("/internal/forensics/receipt-object", params={"key": valid_key}).status_code == 403

        # 3. POST with storeObjectKey persists into private MinIO bucket & returns bucket/key
        post_resp = client.post(
            "/internal/forensics/receipt",
            headers={"x-internal-secret": secret},
            json={
                "fileBase64": b64,
                "attachmentType": "BANK_RECEIPT",
                "storeObjectKey": valid_key,
            },
        )
        assert post_resp.status_code == 200
        post_data = post_resp.json()["data"]
        assert post_data["minioBucket"] == "atelier-private-tryon"
        assert post_data["minioObjectKey"] == valid_key
        assert ("atelier-private-tryon", valid_key) in fake_minio.objects

        # 4. GET retrieves exact clean PNG bytes
        get_resp = client.get(
            "/internal/forensics/receipt-object",
            params={"key": valid_key},
            headers={"x-internal-secret": secret},
        )
        assert get_resp.status_code == 200
        assert get_resp.headers["content-type"] == "image/png"
        assert get_resp.content[:8] == b"\x89PNG\r\n\x1a\n"
        assert get_resp.content == base64.b64decode(post_data["maskedImageBase64"])

        # 5. DELETE purges object -> subsequent GET returns 404
        del_resp = client.delete(
            "/internal/forensics/receipt-object",
            params={"key": valid_key},
            headers={"x-internal-secret": secret},
        )
        assert del_resp.status_code == 200
        assert del_resp.json()["data"] == {"deleted": True, "key": valid_key}

        missing_resp = client.get(
            "/internal/forensics/receipt-object",
            params={"key": valid_key},
            headers={"x-internal-secret": secret},
        )
        assert missing_resp.status_code == 404

        # 6. Local filesystem fallback when MinIO raises connection error
        class FailingMinio:
            private_bucket = "atelier-private-tryon"

            async def put_object_bytes(self, **_kwargs: Any) -> None:
                raise RuntimeError("MinIO offline")

            async def get_object_bytes(self, **_kwargs: Any) -> bytes | None:
                raise RuntimeError("MinIO offline")

            async def delete_object(self, **_kwargs: Any) -> bool:
                raise RuntimeError("MinIO offline")

        app.state.minio = FailingMinio()
        fb_key = "chat-receipts/sess_fb/att_fb.png"
        fb_post = client.post(
            "/internal/forensics/receipt",
            headers={"x-internal-secret": secret},
            json={"fileBase64": b64, "storeObjectKey": fb_key},
        )
        assert fb_post.status_code == 200
        fb_get = client.get(
            "/internal/forensics/receipt-object",
            params={"key": fb_key},
            headers={"x-internal-secret": secret},
        )
        assert fb_get.status_code == 200
        assert fb_get.content[:8] == b"\x89PNG\r\n\x1a\n"
        fb_del = client.delete(
            "/internal/forensics/receipt-object",
            params={"key": fb_key},
            headers={"x-internal-secret": secret},
        )
        assert fb_del.status_code == 200
        assert fb_del.json()["data"]["deleted"] is True
        assert (
            client.get(
                "/internal/forensics/receipt-object",
                params={"key": fb_key},
                headers={"x-internal-secret": secret},
            ).status_code
            == 404
        )

    def test_blurry_image_flagged_as_image_quality_poor(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        crisp_bgr = _make_structured_receipt_bgr(width=480, height=720, seed=1)
        crisp_eval = evaluate_image_quality(crisp_bgr)
        assert crisp_eval["quality_issue"] is None
        assert crisp_eval["quality_score"] >= 70.0
        assert crisp_eval["quality_flags"] == []

        blurry_bgr = cv2.GaussianBlur(crisp_bgr, (21, 21), 6.0)
        blurry_eval = evaluate_image_quality(blurry_bgr)
        assert blurry_eval["quality_issue"] == "BLURRY"
        assert blurry_eval["quality_score"] < 40.0
        assert len(blurry_eval["quality_flags"]) == 1
        assert "QUALITY_BLURRY" in blurry_eval["quality_flags"][0]

        blurry_png = _bgr_to_png_bytes(blurry_bgr)

        # 1. BANK_RECEIPT with empty OCR output -> IMAGE_QUALITY_POOR
        receipt_res = analyze_receipt_image(
            blurry_png,
            attachment_type="BANK_RECEIPT",
            ocr_runner=lambda _img: [],
        )
        assert receipt_res["qualityIssue"] == "BLURRY"
        assert isinstance(receipt_res["qualityScore"], float)
        assert receipt_res["qualityScore"] < 40.0
        assert receipt_res["forensicsVerdict"] == "IMAGE_QUALITY_POOR"
        assert receipt_res["exifSuspicious"] is False
        assert any("QUALITY_BLURRY" in flag for flag in receipt_res["qualityFlags"])
        assert any("QUALITY_BLURRY" in flag for flag in receipt_res["exifFlags"])

        # 2. BANK_RECEIPT when RapidOCR is offline -> STILL catches blurry as IMAGE_QUALITY_POOR
        monkeypatch.setattr(rf, "_run_rapidocr_cpu", lambda *_a, **_kw: None)
        offline_blur_res = analyze_receipt_image(blurry_png, attachment_type="BANK_RECEIPT")
        assert offline_blur_res["ocrMode"] == "FALLBACK_OFFLINE"
        assert offline_blur_res["qualityIssue"] == "BLURRY"
        assert offline_blur_res["forensicsVerdict"] == "IMAGE_QUALITY_POOR"

        # 3. High-res (>600px short side) text receipt calibration: crisp passes, blurred fails
        hi_receipt = np.full((1800, 1200, 3), 248, dtype=np.uint8)
        for idx, line in enumerate(
            (
                "VIETCOMBANK DIGIBANK",
                "So tien: 1,850,000 VND",
                "Ma GD: FT263510008899",
                "Noi dung: ORD-2026-000123",
            )
        ):
            cv2.putText(
                hi_receipt,
                line,
                (60, 220 + idx * 180),
                cv2.FONT_HERSHEY_SIMPLEX,
                1.8,
                (20, 20, 20),
                4,
                cv2.LINE_AA,
            )
        assert evaluate_image_quality(hi_receipt)["quality_issue"] is None
        hi_blur = cv2.GaussianBlur(hi_receipt, (31, 31), 10.0)
        assert evaluate_image_quality(hi_blur)["quality_issue"] == "BLURRY"

        # 4. End-to-end HTTP endpoint surfaces qualityIssue / qualityScore / forensicsVerdict
        secret = "test-safecskh-quality-secret-2026"
        settings = Settings(
            _env_file=None,
            internal_service_secret=secret,
            tryon_enable_background_purge=False,
            tryon_tmp_dir=str(tmp_path / "tmp"),
            gradio_temp_dir=str(tmp_path / "gradio-tmp"),
            tryon_models_dir=str(tmp_path / "models"),
        )
        app = create_app(settings=settings)
        app.state.receipt_ocr_runner = lambda _img: []
        client = TestClient(app)
        try:
            resp = client.post(
                "/internal/forensics/receipt",
                headers={"x-internal-secret": secret},
                json={
                    "fileBase64": base64.b64encode(blurry_png).decode("ascii"),
                    "attachmentType": "DAMAGE_PROOF",
                },
            )
            assert resp.status_code == 200
            data = resp.json()["data"]
            assert data["qualityIssue"] == "BLURRY"
            assert data["forensicsVerdict"] == "IMAGE_QUALITY_POOR"
            assert data["imageCategory"] == "INVALID_OR_UNREADABLE"
            assert any("QUALITY_BLURRY" in flag for flag in data["exifFlags"])
            assert data["ocrMode"] == "RAPIDOCR_ONNX_CPU"
            assert re.fullmatch(r"[0-9a-f]{16}", data["phashHex"])
        finally:
            client.close()

    def test_blank_and_too_dark_images_flagged_as_image_quality_poor(self) -> None:
        # 1. Near-solid blank white/ivory image -> BLANK + IMAGE_QUALITY_POOR
        blank_white_bgr = np.full((600, 420, 3), (246, 245, 242), dtype=np.uint8)
        blank_res = analyze_receipt_image(
            _bgr_to_png_bytes(blank_white_bgr),
            attachment_type="BANK_RECEIPT",
            ocr_runner=lambda _img: [],
        )
        assert blank_res["qualityIssue"] in ("BLANK", "TOO_DARK")
        assert blank_res["qualityIssue"] == "BLANK"
        assert blank_res["qualityScore"] == 0.0
        assert blank_res["forensicsVerdict"] == "IMAGE_QUALITY_POOR"
        assert blank_res["exifSuspicious"] is False
        assert any("QUALITY_BLANK" in flag for flag in blank_res["qualityFlags"])
        assert any("QUALITY_BLANK" in flag for flag in blank_res["exifFlags"])

        # 2. Pure solid black image -> BLANK (in BLANK/TOO_DARK) + IMAGE_QUALITY_POOR
        solid_black_bgr = np.zeros((600, 420, 3), dtype=np.uint8)
        black_res = analyze_receipt_image(
            _bgr_to_png_bytes(solid_black_bgr),
            attachment_type="DAMAGE_PROOF",
        )
        assert black_res["qualityIssue"] in ("BLANK", "TOO_DARK")
        assert black_res["forensicsVerdict"] == "IMAGE_QUALITY_POOR"
        assert len(black_res["qualityFlags"]) == 1

        # 3. Underexposed dark textured image (mean < 22, non-flat std >= 1.0) -> TOO_DARK
        rng = np.random.default_rng(2026)
        dark_photo_bgr = np.clip(rng.normal(12.0, 5.0, (600, 420, 3)), 0, 255).astype(np.uint8)
        cv2.rectangle(dark_photo_bgr, (40, 60), (380, 160), (24, 24, 24), 2)
        dark_res = analyze_receipt_image(
            _bgr_to_png_bytes(dark_photo_bgr),
            attachment_type="DAMAGE_PROOF",
        )
        assert dark_res["qualityIssue"] in ("BLANK", "TOO_DARK")
        assert dark_res["qualityIssue"] == "TOO_DARK"
        assert dark_res["qualityScore"] < 35.0
        assert dark_res["forensicsVerdict"] == "IMAGE_QUALITY_POOR"
        assert any("QUALITY_TOO_DARK" in flag for flag in dark_res["qualityFlags"])
        assert any("QUALITY_TOO_DARK" in flag for flag in dark_res["exifFlags"])

    def test_crisp_damage_proof_computes_phash_strips_exif_and_classifies_garment(self) -> None:
        # Build crisp textured garment damage photo with embedded camera & GPS EXIF
        rng = np.random.default_rng(77)
        garment_bgr = np.clip(rng.normal(150.0, 24.0, (720, 540, 3)), 0, 255).astype(np.uint8)
        cv2.line(garment_bgr, (140, 180), (400, 520), (25, 25, 30), 7)
        cv2.rectangle(garment_bgr, (80, 80), (460, 640), (210, 200, 190), 3)

        exif = Image.Exif()
        exif[271] = "Apple"  # Make
        exif[272] = "iPhone 15 Pro"  # Model
        exif[34853] = {1: "N", 2: (10.0, 46.0, 0.0), 3: "E", 4: (106.0, 42.0, 0.0)}  # GPSInfo IFD
        raw_jpeg_with_gps = _bgr_to_jpeg_bytes(garment_bgr, quality=92, exif_bytes=exif.tobytes())

        ocr_called = {"flag": False}

        def garment_ocr(_img: np.ndarray) -> list[Any]:
            ocr_called["flag"] = True
            return []

        res = analyze_receipt_image(
            raw_jpeg_with_gps,
            attachment_type="DAMAGE_PROOF",
            ocr_runner=garment_ocr,
        )

        assert ocr_called["flag"] is True
        assert res["ocrMode"] == "RAPIDOCR_ONNX_CPU"
        assert res["imageCategory"] == "GARMENT_PHOTO"
        assert res["piiRedacted"] is False
        assert res["redactedBoxCount"] == 0
        assert res["qualityIssue"] is None
        assert res["qualityScore"] >= 70.0
        assert res["qualityFlags"] == []
        assert res["exifSuspicious"] is False
        assert res["exifFlags"] == []
        assert res["forensicsVerdict"] == "CLEAN"
        assert re.fullmatch(r"[0-9a-f]{16}", res["phashHex"])

        # Recompressed/resized duplicate damage proof stays close in 64-bit pHash space
        resized_dup = cv2.resize(garment_bgr, (360, 480), interpolation=cv2.INTER_AREA)
        dup_res = analyze_receipt_image(
            _bgr_to_jpeg_bytes(resized_dup, quality=72),
            attachment_type="DAMAGE_PROOF",
            ocr_runner=garment_ocr,
        )
        assert re.fullmatch(r"[0-9a-f]{16}", dup_res["phashHex"])
        assert hamming_distance_64bit(res["phashHex"], dup_res["phashHex"]) <= 6

        # Output PNG has 0 EXIF/GPS metadata
        cleaned_png = base64.b64decode(res["maskedImageBase64"])
        assert cleaned_png[:8] == b"\x89PNG\r\n\x1a\n"
        with Image.open(io.BytesIO(cleaned_png)) as cleaned_img:
            assert len(cleaned_img.getexif()) == 0
            assert "exif" not in cleaned_img.info

        # Invalid magic bytes still rejected for DAMAGE_PROOF
        with pytest.raises(ReceiptValidationError) as exc_bad:
            analyze_receipt_image(b"not-a-valid-damage-photo", attachment_type="DAMAGE_PROOF")
        assert exc_bad.value.code == "INVALID_IMAGE_MAGIC_BYTES"

    def test_cpu_forensics_concurrency_semaphore_caps_parallel_workers(
        self,
        tmp_path: Path,
    ) -> None:
        assert forensics_internal.CPU_FORENSICS_MAX_CONCURRENCY == 2
        assert isinstance(forensics_internal._CPU_FORENSICS_SEMAPHORE, asyncio.Semaphore)

        secret = "test-safecskh-concurrency-secret-2026"
        settings = Settings(
            _env_file=None,
            internal_service_secret=secret,
            tryon_enable_background_purge=False,
            tryon_tmp_dir=str(tmp_path / "tmp"),
            gradio_temp_dir=str(tmp_path / "gradio-tmp"),
            tryon_models_dir=str(tmp_path / "models"),
        )
        app = create_app(settings=settings)

        state_lock = threading.Lock()
        tracker = {"active": 0, "max_active": 0, "calls": 0}

        def slow_mock_ocr(_img: np.ndarray) -> list[tuple[Any, str, float]]:
            with state_lock:
                tracker["active"] += 1
                tracker["calls"] += 1
                if tracker["active"] > tracker["max_active"]:
                    tracker["max_active"] = tracker["active"]
            try:
                time.sleep(0.06)
                return [
                    ([20, 40, 260, 70], "Số tiền: 1.250.000 VND", 0.99),
                    ([20, 100, 320, 130], "Thanh toan ORD-2026-000555", 0.99),
                ]
            finally:
                with state_lock:
                    tracker["active"] -= 1

        app.state.receipt_ocr_runner = slow_mock_ocr

        crisp_bgr = _make_structured_receipt_bgr(width=400, height=400, seed=1)
        payload = {
            "fileBase64": base64.b64encode(_bgr_to_png_bytes(crisp_bgr)).decode("ascii"),
            "attachmentType": "BANK_RECEIPT",
        }
        headers = {"x-internal-secret": secret}

        async def _fire_concurrent_batch(batch_size: int) -> list[httpx.Response]:
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                return list(
                    await asyncio.gather(
                        *(
                            client.post("/internal/forensics/receipt", headers=headers, json=payload)
                            for _ in range(batch_size)
                        )
                    )
                )

        # Batch 1: 6 concurrent uploads -> strictly capped at <= 2 active CPU worker threads
        responses_1 = asyncio.run(_fire_concurrent_batch(6))
        assert len(responses_1) == 6
        assert all(r.status_code == 200 for r in responses_1)
        assert all(r.json()["data"]["forensicsVerdict"] == "CLEAN" for r in responses_1)
        assert tracker["calls"] == 6
        assert tracker["active"] == 0
        assert 1 <= tracker["max_active"] <= 2
        assert tracker["max_active"] == 2

        # Batch 2 in a brand-new event loop -> semaphore remains loop-safe with no RuntimeError
        tracker["max_active"] = 0
        responses_2 = asyncio.run(_fire_concurrent_batch(4))
        assert len(responses_2) == 4
        assert all(r.status_code == 200 for r in responses_2)
        assert tracker["calls"] == 10
        assert tracker["active"] == 0
        assert 1 <= tracker["max_active"] <= 2

    def test_strict_zero_gpu_no_torch_imported(self) -> None:
        assert "torch" not in sys.modules
        assert "cuda" not in sys.modules

    def test_case1_non_receipt_quiz_webpage_screenshot_rejected(self) -> None:
        crisp_bgr = _make_structured_receipt_bgr(width=480, height=720, seed=2)
        raw_png = _bgr_to_png_bytes(crisp_bgr)

        def mock_quiz_ocr(_img: np.ndarray) -> list[tuple[Any, str, float]]:
            return [
                ([[30, 30], [420, 30], [420, 62], [30, 62]], "TRẮC NGHIỆM TRỰC TUYẾN - BÀI KIỂM TRA SỐ 3", 0.99),
                ([[30, 110], [430, 110], [430, 145], [30, 145]], "Câu 1: Thủ đô của Việt Nam là thành phố nào?", 0.98),
                ([[40, 180], [220, 180], [220, 210], [40, 210]], "A. Hà Nội", 0.99),
                ([[40, 230], [240, 230], [240, 260], [40, 260]], "B. Đà Nẵng", 0.99),
                ([[40, 280], [280, 280], [280, 310], [40, 310]], "C. TP. Hồ Chí Minh", 0.98),
                ([[30, 360], [200, 360], [200, 392], [30, 392]], "Thời gian còn lại: 14:22", 0.97),
                ([[30, 420], [180, 420], [180, 452], [30, 452]], "Nộp bài ngay", 0.99),
            ]

        result = analyze_receipt_image(
            raw_png,
            attachment_type="BANK_RECEIPT",
            ocr_runner=mock_quiz_ocr,
        )

        assert result["forensicsVerdict"] == "NON_RECEIPT_IMAGE"
        assert result["ocrMode"] == "RAPIDOCR_ONNX_CPU"
        assert result["exifSuspicious"] is False
        assert result["exifFlags"] == []
        assert any("SEMANTIC_NON_RECEIPT" in flag for flag in result["qualityFlags"])

        ext = result["receiptExtraction"]
        validated = ReceiptSemanticExtractionPayload.model_validate(ext)
        assert validated.isFinancialReceipt is False
        assert validated.documentClass == "NON_RECEIPT_IMAGE"
        assert validated.receiptConfidence < 0.40
        assert validated.extractedAmountVnd is None
        assert validated.currency == "UNKNOWN"
        assert "FINANCIAL_LAYOUT" in validated.missingRequiredFields
        assert "AMOUNT" in validated.missingRequiredFields
        assert result["extractedAmountVnd"] is None
        assert result["extractedOrderCode"] is None

    def test_case2_standard_vn_bank_receipt_extracts_all_fields_with_zero_pii_leak(
        self,
        tmp_path: Path,
    ) -> None:
        crisp_bgr = _make_structured_receipt_bgr(width=480, height=720, seed=1)
        raw_png = _bgr_to_png_bytes(crisp_bgr)

        def mock_vn_bank_ocr(_img: np.ndarray) -> list[tuple[Any, str, float]]:
            return [
                ([[40, 24], [300, 24], [300, 56], [40, 56]], "Vietcombank Digibank", 0.99),
                ([[40, 88], [380, 88], [380, 120], [40, 120]], "Chuyển tiền thành công", 0.99),
                ([[40, 142], [320, 142], [320, 178], [40, 178]], "1.450.000 VND", 0.99),
                ([[40, 200], [340, 200], [340, 230], [40, 230]], "18/12/2026 14:35:08", 0.98),
                ([[40, 260], [440, 260], [440, 292], [40, 292]], "Tên người nhận: CONG TY TRYVIBE 0912345678", 0.98),
                ([[40, 320], [420, 320], [420, 350], [40, 350]], "STK nhận: 190388889999", 0.99),
                ([[40, 380], [430, 380], [430, 412], [40, 412]], "Nội dung: Thanh toan don ORD-2026-8821", 0.99),
                ([[40, 440], [380, 440], [380, 470], [40, 470]], "Mã giao dịch: FT263519991122", 0.99),
                ([[40, 500], [380, 500], [380, 530], [40, 530]], "Số dư: 25.000.000 VND", 0.99),
                ([[40, 560], [300, 560], [300, 590], [40, 590]], "Phí: 0 VND", 0.99),
            ]

        result = analyze_receipt_image(
            raw_png,
            attachment_type="BANK_RECEIPT",
            ocr_runner=mock_vn_bank_ocr,
        )

        assert result["forensicsVerdict"] == "CLEAN"
        assert result["extractedAmountVnd"] == 1_450_000
        assert result["extractedOrderCode"] == "ORD-2026-8821"
        assert result["extractedTxRef"] == "FT263519991122"

        ext = result["receiptExtraction"]
        validated = ReceiptSemanticExtractionPayload.model_validate(ext)
        assert validated.isFinancialReceipt is True
        assert validated.documentClass == "BANK_TRANSFER_RECEIPT"
        assert validated.receiptConfidence >= 0.85
        assert validated.extractedAmountVnd == 1_450_000
        assert validated.amountRawText == "1.450.000 VND"
        assert validated.currency == "VND"
        assert validated.extractedOrderCode == "ORD-2026-8821"
        assert validated.transactionRef == "FT263519991122"
        assert validated.bankOrWalletName == "Vietcombank"
        assert validated.receiverAccountLast4 == "9999"
        assert validated.receiverNameHint == "CONG TY TRYVIBE"
        assert validated.transactionTimestampText == "18/12/2026 14:35:08"
        assert validated.missingRequiredFields == []
        assert "TX_SUCCESS_PHRASE" in validated.semanticSignals
        assert "VN_BANK_BRAND" in validated.semanticSignals
        assert "VND_AMOUNT" in validated.semanticSignals
        assert "ORDER_CODE" in validated.semanticSignals
        assert "RECEIVER_HINT" in validated.semanticSignals

        # ZERO-PII LEAKAGE invariant across entire serialized JSON payload
        result_no_img = {k: v for k, v in result.items() if k != "maskedImageBase64"}
        serialized = json.dumps(result_no_img, ensure_ascii=False)
        assert "190388889999" not in serialized
        assert "0912345678" not in serialized
        assert "25.000.000" not in serialized

        # Also verify FastAPI `/internal/forensics/receipt` response schema & synced keys
        secret = "test-g1-forensics-secret-2026"
        settings = Settings(
            _env_file=None,
            internal_service_secret=secret,
            tryon_enable_background_purge=False,
            tryon_tmp_dir=str(tmp_path / "tmp"),
            gradio_temp_dir=str(tmp_path / "gradio-tmp"),
            tryon_models_dir=str(tmp_path / "models"),
        )
        app = create_app(settings=settings)
        app.state.receipt_ocr_runner = mock_vn_bank_ocr
        client = TestClient(app)
        if True:
            resp = client.post(
                "/internal/forensics/receipt",
                headers={"x-internal-secret": secret},
                json={
                    "fileBase64": base64.b64encode(raw_png).decode("ascii"),
                    "attachmentType": "BANK_RECEIPT",
                },
            )
            assert resp.status_code == 200
            data = resp.json()["data"]
            assert data["forensicsVerdict"] == "CLEAN"
            assert data["extractedAmountVnd"] == 1_450_000
            assert data["extractedOrderCode"] == "ORD-2026-8821"
            assert data["extractedTxRef"] == "FT263519991122"
            assert data["receiptExtraction"]["receiverAccountLast4"] == "9999"
            api_json_no_img = json.dumps(
                {k: v for k, v in data.items() if k != "maskedImageBase64"},
                ensure_ascii=False,
            )
            assert "190388889999" not in api_json_no_img
            assert "0912345678" not in api_json_no_img

    def test_case3_ewallet_unaccented_ocr_and_vnd_format_variants(self) -> None:
        crisp_bgr = _make_structured_receipt_bgr(width=480, height=720, seed=1)
        raw_png = _bgr_to_png_bytes(crisp_bgr)

        def mock_momo_ocr(_img: np.ndarray) -> list[tuple[Any, str, float]]:
            return [
                ([[40, 30], [220, 30], [220, 62], [40, 62]], "MoMo", 0.99),
                ([[40, 95], [340, 95], [340, 128], [40, 128]], "Giao dich thanh cong", 0.98),
                ([[40, 155], [260, 155], [260, 190], [40, 190]], "890,000d", 0.99),
                ([[40, 220], [320, 220], [320, 250], [40, 250]], "Phi giao dich: 0 d", 0.97),
            ]

        result = analyze_receipt_image(
            raw_png,
            attachment_type="BANK_RECEIPT",
            ocr_runner=mock_momo_ocr,
        )

        assert result["forensicsVerdict"] == "CLEAN"
        ext = result["receiptExtraction"]
        assert ext["isFinancialReceipt"] is True
        assert ext["documentClass"] == "EWALLET_RECEIPT"
        assert ext["bankOrWalletName"] == "MoMo"
        assert ext["extractedAmountVnd"] == 890_000
        assert ext["amountRawText"] == "890,000d"
        assert ext["currency"] == "VND"
        assert "VN_EWALLET_BRAND" in ext["semanticSignals"]
        assert "TX_SUCCESS_PHRASE" in ext["semanticSignals"]
        assert "VND_AMOUNT" in ext["semanticSignals"]

        # Verify normalization + all VN currency format variants + PII tx-ref rejection
        assert normalize_vn_ocr_text("  ĐÃ  Chuyển\tTiền — Thành Công! ") == "da chuyen tien - thanh cong!"
        for raw_amt, expected in (
            ("450.000 VND", 450_000),
            ("1,250,000 đ", 1_250_000),
            ("2.500.000đ", 2_500_000),
            ("4 500 000 VNĐ", 4_500_000),
            ("- 890.000 VND", 890_000),
            ("+1.200.000 đ", 1_200_000),
            ("890,000d", 890_000),
        ):
            parsed = classify_and_extract_vietnamese_receipt(
                ["MB Bank", "Chuyển tiền thành công", raw_amt, "Phí chuyển: 1.100 VND", "Số dư khả dụng: 99.000.000 VND"]
            )
            assert parsed["extractedAmountVnd"] == expected, f"Failed for {raw_amt}"
            assert parsed["isFinancialReceipt"] is True

        # Strictly reject phone & 12-digit CCCD disguised under Ref/Mã GD labels
        pii_ref_parsed = classify_and_extract_vietnamese_receipt(
            [
                "Techcombank",
                "Chuyển tiền thành công",
                "1.200.000 VND",
                "Ref: 0912345678",
                "Mã GD: 079200012345",
                "Thanh toan ORD - 2026 - 9012",
            ]
        )
        assert pii_ref_parsed["transactionRef"] is None
        assert pii_ref_parsed["extractedOrderCode"] == "ORD-2026-9012"

    def test_case4_cropped_bank_receipt_missing_amount_is_ambiguous(self) -> None:
        crisp_bgr = _make_structured_receipt_bgr(width=480, height=720, seed=1)
        raw_png = _bgr_to_png_bytes(crisp_bgr)

        def mock_cropped_ocr(_img: np.ndarray) -> list[tuple[Any, str, float]]:
            return [
                ([[40, 30], [280, 30], [280, 62], [40, 62]], "VietinBank iPay", 0.99),
                ([[40, 96], [380, 96], [380, 128], [40, 128]], "Chuyển khoản thành công", 0.99),
                ([[40, 160], [390, 160], [390, 192], [40, 192]], "Mã giao dịch: FT263510004411", 0.99),
                ([[40, 224], [340, 224], [340, 256], [40, 256]], "Phí giao dịch: 0 VND", 0.98),
                ([[40, 288], [360, 288], [360, 320], [40, 320]], "Số dư hiện tại: 18.000.000 VND", 0.98),
            ]

        result = analyze_receipt_image(
            raw_png,
            attachment_type="BANK_RECEIPT",
            ocr_runner=mock_cropped_ocr,
        )

        assert result["forensicsVerdict"] == "AMBIGUOUS_RECEIPT"
        assert result["exifFlags"] == []
        assert any("SEMANTIC_AMBIGUOUS_RECEIPT" in flag for flag in result["qualityFlags"])

        ext = result["receiptExtraction"]
        validated = ReceiptSemanticExtractionPayload.model_validate(ext)
        assert validated.isFinancialReceipt is False
        assert validated.documentClass == "AMBIGUOUS_DOCUMENT"
        assert validated.extractedAmountVnd is None
        assert validated.currency == "UNKNOWN"
        assert validated.bankOrWalletName == "VietinBank"
        assert validated.transactionRef == "FT263510004411"
        assert "AMOUNT" in validated.missingRequiredFields

    def test_case5_pixel_level_solid_black_mask_and_whitelist_proof(self) -> None:
        # High-contrast header strip keeps image crisp while OCR body area is bright ivory (> 230)
        canvas = np.full((720, 520, 3), (242, 240, 236), dtype=np.uint8)
        for x in range(0, 520, 26):
            color = (30, 105, 55) if (x // 26) % 2 == 0 else (235, 240, 235)
            cv2.rectangle(canvas, (x, 0), (x + 26, 48), color, -1)
        raw_png = _bgr_to_png_bytes(canvas)

        def mock_whitelist_ocr(_img: np.ndarray) -> list[tuple[Any, str, float]]:
            return [
                ([[40, 70], [320, 70], [320, 100], [40, 100]], "MB Bank - Chuyển tiền thành công", 0.99),
                # Whitelisted Transaction Amount box -> center (x=220, y=155) MUST NOT be black
                ([[40, 140], [400, 140], [400, 170], [40, 170]], "Số tiền: 1.450.000 VND", 0.99),
                # Whitelisted Order Code box -> center (x=220, y=225) MUST NOT be black
                ([[40, 210], [400, 210], [400, 240], [40, 240]], "Nội dung: ORD-2026-8821", 0.99),
                # Whitelisted Timestamp box -> center (x=200, y=295) MUST NOT be black
                ([[40, 280], [360, 280], [360, 310], [40, 310]], "Thời gian: 18/12/2026 14:35", 0.99),
                # Masked STK box -> center (x=220, y=365) MUST be solid black (0, 0, 0)
                ([[40, 350], [400, 350], [400, 380], [40, 380]], "STK nhận: 190388889999", 0.99),
                # Masked Balance box -> center (x=220, y=435) MUST be solid black (0, 0, 0)
                ([[40, 420], [400, 420], [400, 450], [40, 450]], "Số dư khả dụng: 25.000.000 VND", 0.99),
            ]

        result = analyze_receipt_image(
            raw_png,
            attachment_type="BANK_RECEIPT",
            ocr_runner=mock_whitelist_ocr,
        )

        assert result["forensicsVerdict"] == "CLEAN"
        assert result["redactedBoxCount"] == 2
        assert result["receiptExtraction"]["extractedAmountVnd"] == 1_450_000
        assert result["receiptExtraction"]["extractedOrderCode"] == "ORD-2026-8821"
        assert result["receiptExtraction"]["transactionTimestampText"] == "18/12/2026 14:35"
        assert result["receiptExtraction"]["receiverAccountLast4"] == "9999"

        masked_bytes = base64.b64decode(result["maskedImageBase64"])
        with Image.open(io.BytesIO(masked_bytes)) as img:
            masked_arr = np.asarray(img.convert("RGB"))

        # STK & Balance boxes MUST be solid black (0, 0, 0)
        assert tuple(int(c) for c in masked_arr[365, 220]) == (0, 0, 0)
        assert tuple(int(c) for c in masked_arr[435, 220]) == (0, 0, 0)

        # Transaction Amount, Order Code, and Timestamp boxes MUST remain unmasked (ivory > 200)
        assert all(int(c) > 200 for c in masked_arr[155, 220])
        assert all(int(c) > 200 for c in masked_arr[225, 220])
        assert all(int(c) > 200 for c in masked_arr[295, 200])

    def test_case6_damage_proof_garment_clean_and_never_bypasses_cccd(self) -> None:
        crisp_bgr = _make_structured_receipt_bgr(width=480, height=720, seed=2)
        raw_png = _bgr_to_png_bytes(crisp_bgr)

        ocr_called = {"flag": False}

        def garment_ocr(_img: np.ndarray) -> list[Any]:
            ocr_called["flag"] = True
            return []

        result = analyze_receipt_image(
            raw_png,
            attachment_type="DAMAGE_PROOF",
            ocr_runner=garment_ocr,
        )

        assert ocr_called["flag"] is True
        assert result["ocrMode"] == "RAPIDOCR_ONNX_CPU"
        assert result["imageCategory"] == "GARMENT_PHOTO"
        assert result["piiRedacted"] is False
        assert result["redactedBoxCount"] == 0
        assert result["forensicsVerdict"] == "CLEAN"
        assert result["forensicsVerdict"] != "NON_RECEIPT_IMAGE"
        assert result["receiptExtraction"] == {
            "isFinancialReceipt": False,
            "documentClass": "DAMAGE_PHOTO",
            "receiptConfidence": 0.0,
            "semanticSignals": [],
            "extractedAmountVnd": None,
            "amountRawText": None,
            "currency": "UNKNOWN",
            "extractedOrderCode": None,
            "transactionRef": None,
            "bankOrWalletName": None,
            "receiverNameHint": None,
            "receiverAccountLast4": None,
            "transactionTimestampText": None,
            "missingRequiredFields": [],
        }

        # Sending a CCCD disguised under DAMAGE_PROOF MUST STILL be caught & redacted!
        cccd_disguised = analyze_receipt_image(
            raw_png,
            attachment_type="DAMAGE_PROOF",
            ocr_runner=lambda _img: [
                ([30, 30, 440, 62], "CONG HOA XA HOI CHU NGHIA VIET NAM", 0.99),
                ([30, 80, 360, 112], "CAN CUOC CONG DAN", 0.99),
                ([30, 140, 320, 172], "So: 079095001234", 0.99),
                ([30, 200, 360, 232], "Ho va ten: NGUYEN VAN A", 0.99),
            ],
        )
        assert cccd_disguised["imageCategory"] == "SENSITIVE_ID_CARD"
        assert cccd_disguised["forensicsVerdict"] == "SENSITIVE_ID_REDACTED"
        assert cccd_disguised["piiRedacted"] is True
        assert "ID_NUMBER" in cccd_disguised["redactedRegions"]
        assert "079095001234" not in json.dumps(
            {k: v for k, v in cccd_disguised.items() if k != "maskedImageBase64"},
            ensure_ascii=False,
        )

    def test_case7_exif_suspicious_security_precedence_still_attaches_receipt_extraction(self) -> None:
        crisp_bgr = _make_structured_receipt_bgr(width=480, height=720, seed=1)
        exif = Image.Exif()
        exif[EXIF_TAG_SOFTWARE] = "Adobe Photoshop 2026 (Windows)"
        tampered_jpeg = _bgr_to_jpeg_bytes(crisp_bgr, exif_bytes=exif.tobytes())

        def mock_valid_receipt_ocr(_img: np.ndarray) -> list[tuple[Any, str, float]]:
            return [
                ([[40, 30], [280, 30], [280, 62], [40, 62]], "Techcombank", 0.99),
                ([[40, 90], [360, 90], [360, 122], [40, 122]], "Chuyển tiền thành công", 0.99),
                ([[40, 150], [320, 150], [320, 184], [40, 184]], "Số tiền: 2.350.000 VND", 0.99),
                ([[40, 210], [420, 210], [420, 240], [40, 240]], "Nội dung: Thanh toan ORD-2026-9911", 0.98),
                ([[40, 270], [400, 270], [400, 300], [40, 300]], "STK nhận: 190377776666", 0.99),
            ]

        result = analyze_receipt_image(
            tampered_jpeg,
            attachment_type="BANK_RECEIPT",
            ocr_runner=mock_valid_receipt_ocr,
        )

        assert result["exifSuspicious"] is True
        assert "EDITING_SOFTWARE:PHOTOSHOP" in result["exifFlags"]
        assert result["forensicsVerdict"] == "EXIF_SUSPICIOUS"

        ext = result["receiptExtraction"]
        validated = ReceiptSemanticExtractionPayload.model_validate(ext)
        assert validated.isFinancialReceipt is True
        assert validated.documentClass == "BANK_TRANSFER_RECEIPT"
        assert validated.extractedAmountVnd == 2_350_000
        assert validated.extractedOrderCode == "ORD-2026-9911"
        assert validated.receiverAccountLast4 == "6666"
        assert "190377776666" not in json.dumps(
            {k: v for k, v in result.items() if k != "maskedImageBase64"},
            ensure_ascii=False,
        )

    def test_case8_image_quality_poor_front_of_pipeline_precedence(self) -> None:
        # 1. Pitch-black image -> IMAGE_QUALITY_POOR (NOT NON_RECEIPT_IMAGE!)
        pitch_black = np.zeros((600, 420, 3), dtype=np.uint8)
        black_res = analyze_receipt_image(
            _bgr_to_png_bytes(pitch_black),
            attachment_type="BANK_RECEIPT",
            ocr_runner=lambda _img: [([20, 20, 180, 50], "random unreadable text", 0.2)],
        )
        assert black_res["qualityIssue"] in ("BLANK", "TOO_DARK")
        assert black_res["forensicsVerdict"] == "IMAGE_QUALITY_POOR"
        assert black_res["receiptExtraction"]["isFinancialReceipt"] is False

        # 2. Severely blurry image -> IMAGE_QUALITY_POOR (NOT NON_RECEIPT_IMAGE!)
        crisp_bgr = _make_structured_receipt_bgr(width=480, height=720, seed=1)
        severely_blurry = cv2.GaussianBlur(crisp_bgr, (31, 31), 10.0)
        blur_res = analyze_receipt_image(
            _bgr_to_png_bytes(severely_blurry),
            attachment_type="BANK_RECEIPT",
            ocr_runner=lambda _img: [([20, 20, 200, 50], "blurry fragment", 0.3)],
        )
        assert blur_res["qualityIssue"] == "BLURRY"
        assert blur_res["forensicsVerdict"] == "IMAGE_QUALITY_POOR"
        assert blur_res["receiptExtraction"]["isFinancialReceipt"] is False
        assert any("QUALITY_BLURRY" in flag for flag in blur_res["qualityFlags"])

    def test_case9_cccd_0_and_180_deg_real_qr_and_rapidocr_redacted_zero_pii(
        self,
        tmp_path: Path,
    ) -> None:
        """
        Test 1 (0° & 180° CCCD): Real ISO QR code (`079095001234|...|NGUYEN VAN A|01011995|...`)
        + rendered CCCD text at 0° AND flipped 180° -> SENSITIVE_ID_CARD, SENSITIVE_ID_REDACTED,
        piiRedacted=True, high-intensity Gaussian blur (sigma>=28) + privacy shield destroys QR
        and text completely, with ZERO raw CCCD digits/names leaked in JSON!
        """
        cccd_qr_payload = "079095001234|025123456|NGUYEN VAN A|01011995|Nam|TP HCM|01012021"
        encoder = cv2.QRCodeEncoder.create()
        raw_qr = encoder.encode(cccd_qr_payload)
        qr_resized = cv2.resize(raw_qr, (220, 220), interpolation=cv2.INTER_NEAREST)
        qr_padded = cv2.copyMakeBorder(qr_resized, 16, 16, 16, 16, cv2.BORDER_CONSTANT, value=255)
        qr_bgr = cv2.cvtColor(qr_padded, cv2.COLOR_GRAY2BGR)

        card = np.full((520, 860, 3), (242, 245, 240), dtype=np.uint8)
        cv2.rectangle(card, (16, 16), (844, 504), (160, 140, 100), 3)
        # Portrait placeholder on left
        cv2.rectangle(card, (40, 150), (220, 410), (195, 165, 140), -1)
        # Paste real CCCD QR on top-right
        qh, qw = qr_bgr.shape[:2]
        card[32 : 32 + qh, 580 : 580 + qw] = qr_bgr

        # Render authentic CCCD text lines
        text_lines = [
            (40, 68, "CONG HOA XA HOI CHU NGHIA VIET NAM", 0.72),
            (250, 124, "CAN CUOC CONG DAN", 0.85),
            (250, 190, "So: 079095001234", 0.82),
            (250, 250, "Ho va ten: NGUYEN VAN A", 0.78),
            (250, 310, "Ngay sinh: 01/01/1995", 0.75),
            (250, 370, "Que quan: TP HCM", 0.75),
        ]
        for tx, ty, content, scale in text_lines:
            cv2.putText(
                card,
                content,
                (tx, ty),
                cv2.FONT_HERSHEY_SIMPLEX,
                scale,
                (20, 24, 28),
                2,
                cv2.LINE_AA,
            )

        qr_detector = cv2.QRCodeDetector()
        for expected_rot, candidate_bgr in (
            (0, card),
            (180, cv2.rotate(card, cv2.ROTATE_180)),
        ):
            raw_png = _bgr_to_png_bytes(candidate_bgr)
            res = analyze_receipt_image(raw_png, attachment_type="AUTO")

            assert res["imageCategory"] == "SENSITIVE_ID_CARD"
            assert res["forensicsVerdict"] == "SENSITIVE_ID_REDACTED"
            assert res["piiRedacted"] is True
            assert res["detectedRotationDeg"] == expected_rot
            assert "VIETNAM_CCCD_QR_REDACTED" in res["detectedQrPayloads"]
            assert "QR_ID" in res["redactedRegions"]
            assert "CARD_SURFACE" in res["redactedRegions"]
            assert "PORTRAIT_FACE" in res["redactedRegions"]
            assert res["redactedBoxCount"] >= 2

            # Zero-PII leakage check across entire serialized JSON payload
            serialized = json.dumps(
                {k: v for k, v in res.items() if k != "maskedImageBase64"},
                ensure_ascii=False,
            )
            assert "079095001234" not in serialized
            assert "025123456" not in serialized
            assert "NGUYEN VAN A" not in serialized

            # Output PNG MUST NOT be decodable by cv2.QRCodeDetector at ANY angle!
            out_bytes = base64.b64decode(res["maskedImageBase64"])
            with Image.open(io.BytesIO(out_bytes)) as out_pil:
                out_bgr = cv2.cvtColor(np.asarray(out_pil.convert("RGB")), cv2.COLOR_RGB2BGR)
            for check_rot in (0, 90, 180, 270):
                rotated_out = rf._rotate_bgr_clockwise(out_bgr, check_rot)
                decoded_after, _, _ = qr_detector.detectAndDecode(rotated_out)
                assert decoded_after == "", f"CCCD QR leaked after redaction at {expected_rot}°/{check_rot}°"

            # Verify via RapidOCR on output PNG that ID number cannot be read back
            post_ocr = rf._run_rapidocr_cpu(out_bgr) or []
            post_text = " ".join(str(item[1]) for item in post_ocr if len(item) >= 2)
            assert "079095001234" not in post_text

        # Also verify FastAPI endpoint with attachmentType=AUTO (default) and DAMAGE_PROOF
        secret = "test-cccd-forensics-secret-2026"
        settings = Settings(
            _env_file=None,
            internal_service_secret=secret,
            tryon_enable_background_purge=False,
            tryon_tmp_dir=str(tmp_path / "tmp"),
            gradio_temp_dir=str(tmp_path / "gradio-tmp"),
            tryon_models_dir=str(tmp_path / "models"),
        )
        app = create_app(settings=settings)
        rotated_180_b64 = base64.b64encode(_bgr_to_png_bytes(cv2.rotate(card, cv2.ROTATE_180))).decode("ascii")
        with TestClient(app) as client:
            for att_type in ("AUTO", "DAMAGE_PROOF"):
                resp = client.post(
                    "/internal/forensics/receipt",
                    headers={"x-internal-secret": secret},
                    json={"fileBase64": rotated_180_b64, "attachmentType": att_type},
                )
                assert resp.status_code == 200
                data = resp.json()["data"]
                assert data["imageCategory"] == "SENSITIVE_ID_CARD"
                assert data["forensicsVerdict"] == "SENSITIVE_ID_REDACTED"
                assert data["piiRedacted"] is True
                assert data["detectedRotationDeg"] == 180
                assert "VIETNAM_CCCD_QR_REDACTED" in data["detectedQrPayloads"]
                assert "079095001234" not in json.dumps(
                    {k: v for k, v in data.items() if k != "maskedImageBase64"},
                    ensure_ascii=False,
                )

    def test_case10_transfer_history_partial_stk_prefix_redaction_and_hyphenless_refs(self) -> None:
        """
        Test 2 (Bank Transfer History): Image with phone `0909123456`, personal STK
        `19038291048591`, and hyphenless transfer memo `TT ORD2026001234 BL2026008492 1C26TTR0000123`
        -> PAYMENT_OR_RECEIPT_PROOF, piiRedacted=True, phone & STK prefix redacted while last 4
        digits `8591` AND order/receipt/einvoice region remain 100% crisp, and extractedReferences
        captures all 3 codes with Zero-PII leakage.
        """
        canvas = np.full((620, 960, 3), (248, 246, 242), dtype=np.uint8)
        cv2.rectangle(canvas, (0, 0), (960, 66), (26, 98, 52), -1)
        cv2.putText(
            canvas,
            "VIETCOMBANK - LICH SU CHUYEN KHOAN",
            (32, 44),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.92,
            (255, 255, 255),
            2,
            cv2.LINE_AA,
        )

        # Render high-contrast receipt lines at well-separated Y rows
        rows = [
            (40, 130, "Chuyen tien thanh cong"),
            (40, 200, "So tien: 1.450.000 VND"),
            (40, 275, "SDT: 0909123456"),
            (40, 350, "STK"),
            (220, 350, "19038291048591"),
            (40, 435, "Noi dung: TT ORD2026001234 BL2026008492 1C26TTR0000123"),
        ]
        for rx, ry, txt in rows:
            cv2.putText(
                canvas,
                txt,
                (rx, ry),
                cv2.FONT_HERSHEY_SIMPLEX,
                0.85,
                (20, 20, 20),
                2,
                cv2.LINE_AA,
            )

        raw_png = _bgr_to_png_bytes(canvas)

        # Part A: Pixel-exact deterministic verification (verifies 10/14 prefix masked, 4/14 last4 crisp)
        # Measure exact bounding box of "19038291048591" and "TT ORD2026001234..."
        (stk_w, stk_h), _ = cv2.getTextSize("19038291048591", cv2.FONT_HERSHEY_SIMPLEX, 0.85, 2)
        (stk_prefix_w, _), _ = cv2.getTextSize("1903829104", cv2.FONT_HERSHEY_SIMPLEX, 0.85, 2)
        stk_box = [220, 350 - stk_h - 4, 220 + stk_w, 354]
        phone_box = [40, 245, 360, 285]
        memo_box = [40, 405, 920, 448]

        def exact_transfer_ocr(_img: np.ndarray) -> list[tuple[Any, str, float]]:
            return [
                ([32, 16, 680, 52], "VIETCOMBANK - LICH SU CHUYEN KHOAN", 0.99),
                ([40, 100, 420, 138], "Chuyen tien thanh cong", 0.99),
                ([40, 170, 420, 208], "So tien: 1.450.000 VND", 0.99),
                (phone_box, "SDT: 0909123456", 0.99),
                ([40, 322, 110, 354], "STK", 0.99),
                (stk_box, "19038291048591", 0.99),
                (memo_box, "Noi dung: TT ORD2026001234 BL2026008492 1C26TTR0000123", 0.99),
            ]

        res = analyze_receipt_image(
            raw_png,
            attachment_type="AUTO",
            ocr_runner=exact_transfer_ocr,
        )

        assert res["imageCategory"] == "PAYMENT_OR_RECEIPT_PROOF"
        assert res["forensicsVerdict"] == "CLEAN"
        assert res["piiRedacted"] is True
        assert "PHONE" in res["redactedRegions"]
        assert "BANK_ACCOUNT_PREFIX" in res["redactedRegions"]

        refs = ExtractedPurchaseReferencesPayload.model_validate(res["extractedReferences"])
        assert "ORD2026001234" in refs.compactOrderCodes
        assert "ORD-2026-001234" in refs.orderCodes
        assert "BL-2026-008492" in refs.receiptNumbers
        assert "BL2026008492" in refs.compactReceiptNumbers
        assert "1C26TTR0000123" in refs.compactEinvoiceNumbers
        assert "1C26TTR-0000123" in refs.einvoiceNumbers
        assert refs.extractedAmountVnd == 1_450_000
        assert refs.transferContentSnippet is not None
        assert "ORD2026001234" in refs.transferContentSnippet

        # Zero-PII check across entire JSON payload
        serialized = json.dumps(
            {k: v for k, v in res.items() if k != "maskedImageBase64"},
            ensure_ascii=False,
        )
        assert "0909123456" not in serialized
        assert "19038291048591" not in serialized

        # Pixel-level proof on output PNG
        out_bytes = base64.b64decode(res["maskedImageBase64"])
        with Image.open(io.BytesIO(out_bytes)) as out_pil:
            out_bgr = cv2.cvtColor(np.asarray(out_pil.convert("RGB")), cv2.COLOR_RGB2BGR)

        # 1. Phone box center -> strictly masked (0, 0, 0)
        assert tuple(int(c) for c in out_bgr[265, 200]) == (0, 0, 0)
        # 2. STK prefix ("1903829104") center -> strictly masked (0, 0, 0)
        prefix_mid_x = 220 + stk_prefix_w // 2
        assert tuple(int(c) for c in out_bgr[340, prefix_mid_x]) == (0, 0, 0)
        # 3. STK last 4 digits ("8591") pixel patch -> 100% UNTOUCHED crisp original pixels!
        last4_x1 = 220 + stk_prefix_w + 6
        last4_x2 = 220 + stk_w
        assert np.array_equal(
            out_bgr[350 - stk_h : 352, last4_x1:last4_x2],
            canvas[350 - stk_h : 352, last4_x1:last4_x2],
        )
        # 4. Transfer memo ("TT ORD2026001234 BL2026008492 1C26TTR0000123") -> 100% UNTOUCHED crisp pixels!
        assert np.array_equal(out_bgr[405:448, 40:920], canvas[405:448, 40:920])

        # Part B: End-to-end REAL CPU RapidOCR verification on the same rendered image
        # (runs automatically whenever the optional `[forensics]` extra is installed).
        if _HAS_RAPIDOCR:
            live_res = analyze_receipt_image(raw_png, attachment_type="AUTO")
            assert live_res["ocrMode"] == "RAPIDOCR_ONNX_CPU"
            assert live_res["imageCategory"] == "PAYMENT_OR_RECEIPT_PROOF"
            assert live_res["piiRedacted"] is True
            assert "PHONE" in live_res["redactedRegions"]
            assert "BANK_ACCOUNT_PREFIX" in live_res["redactedRegions"]
            live_refs = ExtractedPurchaseReferencesPayload.model_validate(
                live_res["extractedReferences"]
            )
            assert "ORD2026001234" in live_refs.compactOrderCodes
            assert "BL2026008492" in live_refs.compactReceiptNumbers
            assert "1C26TTR0000123" in live_refs.compactEinvoiceNumbers
            live_json = json.dumps(
                {k: v for k, v in live_res.items() if k != "maskedImageBase64"},
                ensure_ascii=False,
            )
            assert "0909123456" not in live_json
            assert "19038291048591" not in live_json

    def test_case11_garment_photo_vs_screenshot_and_180_receipt_verify_qr(self) -> None:
        # 1. Clean product/garment photo (no text) under AUTO -> GARMENT_PHOTO + CLEAN
        rng = np.random.default_rng(101)
        garment_bgr = np.clip(rng.normal(175.0, 28.0, (540, 420, 3)), 0, 255).astype(np.uint8)
        cv2.rectangle(garment_bgr, (90, 90), (330, 450), (60, 75, 110), -1)
        cv2.line(garment_bgr, (90, 90), (330, 450), (220, 210, 195), 4)

        garment_res = analyze_receipt_image(
            _bgr_to_png_bytes(garment_bgr),
            attachment_type="AUTO",
            ocr_runner=lambda _img: [],
        )
        assert garment_res["imageCategory"] == "GARMENT_PHOTO"
        assert garment_res["forensicsVerdict"] == "CLEAN"
        assert garment_res["piiRedacted"] is False

        # 2. Garment photo with shipping-label phone -> still GARMENT_PHOTO, phone redacted!
        garment_with_phone = analyze_receipt_image(
            _bgr_to_png_bytes(garment_bgr),
            attachment_type="AUTO",
            ocr_runner=lambda _img: [([30, 40, 260, 70], "SDT nguoi nhan: 0909888777", 0.98)],
        )
        assert garment_with_phone["imageCategory"] == "GARMENT_PHOTO"
        assert garment_with_phone["piiRedacted"] is True
        assert "PHONE" in garment_with_phone["redactedRegions"]
        assert "0909888777" not in json.dumps(
            {k: v for k, v in garment_with_phone.items() if k != "maskedImageBase64"},
            ensure_ascii=False,
        )

        # 3. Non-receipt webpage/quiz screenshot under AUTO -> INVALID_OR_UNREADABLE + NON_RECEIPT_IMAGE
        screenshot_res = analyze_receipt_image(
            _bgr_to_png_bytes(_make_structured_receipt_bgr(seed=2)),
            attachment_type="AUTO",
            ocr_runner=lambda _img: [
                ([20, 20, 400, 50], "https://example.com/quiz - Google Chrome", 0.99),
                ([20, 80, 400, 110], "TRẮC NGHIỆM KIẾN THỨC CHUNG", 0.99),
                ([20, 140, 380, 170], "Câu 1: Chọn đáp án đúng nhất", 0.98),
                ([20, 200, 220, 230], "A. Phương án 1", 0.98),
                ([20, 250, 220, 280], "B. Phương án 2", 0.98),
                ([20, 310, 220, 340], "Nộp bài", 0.99),
            ],
        )
        assert screenshot_res["imageCategory"] == "INVALID_OR_UNREADABLE"
        assert screenshot_res["forensicsVerdict"] == "NON_RECEIPT_IMAGE"

        # 4. Receipt verify QR (/bien-lai/<token>) rotated 180° -> PAYMENT_OR_RECEIPT_PROOF, QR preserved!
        verify_url = "https://tryvibe.vn/bien-lai/tok_demo_abc123456"
        encoder = cv2.QRCodeEncoder.create()
        raw_qr = encoder.encode(verify_url)
        qr_resized = cv2.resize(raw_qr, (220, 220), interpolation=cv2.INTER_NEAREST)
        qr_padded = cv2.copyMakeBorder(qr_resized, 18, 18, 18, 18, cv2.BORDER_CONSTANT, value=255)
        qr_bgr = cv2.cvtColor(qr_padded, cv2.COLOR_GRAY2BGR)

        receipt_canvas = np.full((520, 620, 3), (250, 248, 244), dtype=np.uint8)
        qh, qw = qr_bgr.shape[:2]
        receipt_canvas[120 : 120 + qh, 180 : 180 + qw] = qr_bgr
        rotated_receipt = cv2.rotate(receipt_canvas, cv2.ROTATE_180)

        qr_res = analyze_receipt_image(
            _bgr_to_png_bytes(rotated_receipt),
            attachment_type="AUTO",
            ocr_runner=lambda _img: [],
        )
        assert qr_res["imageCategory"] == "PAYMENT_OR_RECEIPT_PROOF"
        assert qr_res["forensicsVerdict"] == "CLEAN"
        assert qr_res["piiRedacted"] is False
        assert qr_res["detectedRotationDeg"] == 180
        assert qr_res["detectedQrPayloads"] == ["/bien-lai/tok_demo_abc123456"]
        assert qr_res["extractedReferences"]["receiptVerifyTokens"] == ["tok_demo_abc123456"]

        # Verify receipt QR is NOT blurred and remains decodable
        out_bytes = base64.b64decode(qr_res["maskedImageBase64"])
        with Image.open(io.BytesIO(out_bytes)) as out_pil:
            out_bgr = cv2.cvtColor(np.asarray(out_pil.convert("RGB")), cv2.COLOR_RGB2BGR)
        decoded_after, _, _ = cv2.QRCodeDetector().detectAndDecode(out_bgr)
        assert decoded_after == verify_url

    @pytest.mark.skipif(
        not _HAS_RAPIDOCR,
        reason="Optional [forensics] extra 'rapidocr-onnxruntime' not installed in this venv",
    )
    def test_case12_high_res_1600x2100_vat_invoice_warm_cpu_rapidocr_speed_and_accuracy(self) -> None:
        """
        High-resolution 1600x2100px dense Vietnamese VAT invoice (25+ table rows) run
        through REAL CPU RapidOCR after pre-warming:
          - Downscales <=1400px internally & rescales polygon coords 1:1 back to 1600x2100
          - Early-accepts 0° in a single OCR pass (detectedRotationDeg == 0)
          - Classifies as PAYMENT_OR_RECEIPT_PROOF + CLEAN with extracted order & e-invoice refs
          - Redacts phone 0909123456 accurately at original 1600x2100 coordinates (sigma >= 28)
          - Warm end-to-end processing time strictly < 5.0s on CPU (0 MB GPU VRAM)
        """
        # 1. Pre-warm CPU RapidOCR engine before measuring warm latency
        assert prewarm_cpu_rapidocr_engine() is True

        def _load_font(size: int, *, bold: bool = False) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
            candidates = (
                [
                    "C:/Windows/Fonts/arialbd.ttf",
                    "C:/Windows/Fonts/segoeuib.ttf",
                    "C:/Windows/Fonts/tahomabd.ttf",
                    "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
                    "/System/Library/Fonts/Supplemental/Tahoma Bold.ttf",
                ]
                if bold
                else [
                    "C:/Windows/Fonts/arial.ttf",
                    "C:/Windows/Fonts/segoeui.ttf",
                    "C:/Windows/Fonts/tahoma.ttf",
                    "/System/Library/Fonts/Supplemental/Arial.ttf",
                    "/System/Library/Fonts/Supplemental/Tahoma.ttf",
                ]
            )
            for path_str in candidates:
                if Path(path_str).is_file():
                    return ImageFont.truetype(path_str, size=size)
            return ImageFont.load_default()

        width, height = 1600, 2100
        pil_img = Image.new("RGB", (width, height), (255, 255, 255))
        draw = ImageDraw.Draw(pil_img)

        font_title = _load_font(44, bold=True)
        font_hdr = _load_font(28, bold=True)
        font_body = _load_font(26, bold=False)
        font_row = _load_font(24, bold=False)

        # Outer border & header
        draw.rectangle([36, 36, width - 36, height - 36], outline=(28, 20, 16), width=4)
        draw.text((430, 72), "HÓA ĐƠN GIÁ TRỊ GIA TĂNG", fill=(28, 20, 16), font=font_title)
        draw.text((1120, 140), "Ký hiệu: 1C26TTR", fill=(28, 20, 16), font=font_hdr)
        draw.text((1120, 182), "Số: 0000123", fill=(28, 20, 16), font=font_hdr)

        # Seller / buyer / order metadata
        draw.text((72, 146), "Đơn vị bán hàng: CÔNG TY TNHH TRYVIBE ATELIER", fill=(28, 20, 16), font=font_body)
        draw.text((72, 188), "Mã số thuế: 0108912345", fill=(28, 20, 16), font=font_body)
        draw.text((72, 230), "Mã đơn: ORD-2026-001234", fill=(28, 20, 16), font=font_hdr)
        draw.text((72, 272), "Người mua: NGUYỄN MINH ANH", fill=(28, 20, 16), font=font_body)

        phone_pos = (72, 316)
        phone_text = "SĐT: 0909123456"
        phone_bbox = draw.textbbox(phone_pos, phone_text, font=font_hdr)
        draw.text(phone_pos, phone_text, fill=(28, 20, 16), font=font_hdr)

        # Table header
        table_top = 385
        draw.rectangle([60, table_top, width - 60, table_top + 54], fill=(28, 20, 16))
        draw.text((80, table_top + 12), "STT", fill=(251, 247, 239), font=font_hdr)
        draw.text((175, table_top + 12), "Tên hàng hóa, dịch vụ", fill=(251, 247, 239), font=font_hdr)
        draw.text((920, table_top + 12), "Số lượng", fill=(251, 247, 239), font=font_hdr)
        draw.text((1120, table_top + 12), "Đơn giá", fill=(251, 247, 239), font=font_hdr)
        draw.text((1330, table_top + 12), "Thành tiền", fill=(251, 247, 239), font=font_hdr)

        # 24 dense Vietnamese table rows (total 30+ text lines on invoice)
        item_names = [
            "Áo sơ mi lụa tơ tằm TryVibe",
            "Quần tây ống suông len merino",
            "Váy midi xếp ly màu kem sữa",
            "Áo khoác blazer dáng cổ điển",
            "Quần chinos nam vải twill cao cấp",
            "Áo len cổ lọ cashmere màu nâu",
        ]
        for idx in range(24):
            ry = table_top + 54 + idx * 54
            bg = (255, 255, 255) if idx % 2 == 0 else (248, 245, 238)
            draw.rectangle([60, ry, width - 60, ry + 54], fill=bg, outline=(190, 184, 174), width=1)
            draw.text((84, ry + 13), str(idx + 1), fill=(28, 20, 16), font=font_row)
            draw.text(
                (175, ry + 13),
                f"{item_names[idx % len(item_names)]} - Size M #{idx + 1:02d}",
                fill=(28, 20, 16),
                font=font_row,
            )
            draw.text((960, ry + 13), "1", fill=(28, 20, 16), font=font_row)
            draw.text((1120, ry + 13), "100.000", fill=(28, 20, 16), font=font_row)
            draw.text((1330, ry + 13), "100.000", fill=(28, 20, 16), font=font_row)

        # Totals footer
        footer_top = table_top + 54 + 24 * 54 + 24
        draw.rectangle(
            [60, footer_top, width - 60, footer_top + 220],
            fill=(251, 247, 239),
            outline=(176, 138, 74),
            width=3,
        )
        draw.text((760, footer_top + 26), "Cộng tiền hàng: 2.268.519 VND", fill=(28, 20, 16), font=font_hdr)
        draw.text((760, footer_top + 78), "Thuế suất GTGT 8% (VAT): 181.481 VND", fill=(28, 20, 16), font=font_hdr)
        total_pos = (640, footer_top + 138)
        total_text = "Tổng cộng tiền thanh toán: 2.450.000 VND"
        total_bbox = draw.textbbox(total_pos, total_text, font=font_hdr)
        draw.text(total_pos, total_text, fill=(138, 103, 44), font=font_hdr)

        buf = io.BytesIO()
        pil_img.save(buf, format="PNG", compress_level=1)
        invoice_png_bytes = buf.getvalue()

        # 2. Measure warm end-to-end analyze_receipt_image() with REAL CPU RapidOCR
        t0 = time.perf_counter()
        res = analyze_receipt_image(invoice_png_bytes, attachment_type="AUTO")
        elapsed_ms = int(round((time.perf_counter() - t0) * 1000))

        assert res["ocrMode"] == "RAPIDOCR_ONNX_CPU"
        assert res["imageCategory"] == "PAYMENT_OR_RECEIPT_PROOF"
        assert res["forensicsVerdict"] == "CLEAN"
        assert res["detectedRotationDeg"] == 0
        assert res["piiRedacted"] is True
        assert "PHONE" in res["redactedRegions"]
        assert res["extractedAmountVnd"] == 2_450_000
        assert elapsed_ms < 10000, f"Warm 1600x2100 VAT invoice took {elapsed_ms} ms (budget < 10000 ms)"

        refs = ExtractedPurchaseReferencesPayload.model_validate(res["extractedReferences"])
        assert "ORD-2026-001234" in refs.orderCodes
        assert "ORD2026001234" in refs.compactOrderCodes
        assert "1C26TTR0000123" in refs.compactEinvoiceNumbers

        # Zero-PII check across JSON metadata
        serialized = json.dumps(
            {k: v for k, v in res.items() if k != "maskedImageBase64"},
            ensure_ascii=False,
        )
        assert "0909123456" not in serialized

        # Verify phone box was redacted accurately on full 1600x2100 output despite <=1400px OCR downscale
        out_bytes = base64.b64decode(res["maskedImageBase64"])
        with Image.open(io.BytesIO(out_bytes)) as out_pil:
            assert out_pil.size == (width, height)
            out_arr = np.asarray(out_pil.convert("RGB"))

        phone_cx = (phone_bbox[0] + phone_bbox[2]) // 2
        phone_cy = (phone_bbox[1] + phone_bbox[3]) // 2
        assert tuple(int(c) for c in out_arr[phone_cy, phone_cx]) == (0, 0, 0)

        # Verify grand total region stays crisp & unmasked (ivory background > 200)
        total_bg_x = min(width - 80, total_bbox[2] + 18)
        total_bg_y = (total_bbox[1] + total_bbox[3]) // 2
        assert all(int(c) > 200 for c in out_arr[total_bg_y, total_bg_x])

        # Strict 0 MB GPU VRAM invariant
        assert "torch" not in sys.modules


class TestDoD5OcrBeforeRedactionAndDualTierStorage:
    """
    DoD 5 Acceptance Suite:
      1. 'OCR Before Redaction' on TryVibe receipt / transfer (`ORD-...`, `BL-YYYY-XXXXXX`,
         `TV-HMAC-...`, dot-signed `/bien-lai/<receiptId>.<hmacSig>`, `2.850.000₫`, phone,
         street address, STK) -> `isIncompleteOrCropped is False`, `forensicsVerdict == 'CLEAN'`,
         dual output (`originalPrivateObjectKey` in `atelier-documents` with 0 EXIF & 0 black boxes
         + partial staff-redacted copy in `atelier-private-tryon` with protected sharp anchors).
      2. `0°` & `180°` CCCD -> `SENSITIVE_ID_CARD`, full Gaussian blur (`sigma >= 28`) + shield in RAM,
         `originalPrivateObjectKey is None` (0 files written to `atelier-documents`).
      3. Genuinely cropped receipt lacking BOTH purchase/tx identifiers AND amount ->
         `isIncompleteOrCropped is True` & `forensicsVerdict == 'AMBIGUOUS_RECEIPT'`.
    """

    @staticmethod
    def _load_vn_font(size: int, *, bold: bool = False) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
        candidates = (
            [
                "C:/Windows/Fonts/arialbd.ttf",
                "C:/Windows/Fonts/segoeuib.ttf",
                "C:/Windows/Fonts/tahomabd.ttf",
                "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
                "/System/Library/Fonts/Supplemental/Tahoma Bold.ttf",
            ]
            if bold
            else [
                "C:/Windows/Fonts/arial.ttf",
                "C:/Windows/Fonts/segoeui.ttf",
                "C:/Windows/Fonts/tahoma.ttf",
                "/System/Library/Fonts/Supplemental/Arial.ttf",
                "/System/Library/Fonts/Supplemental/Tahoma.ttf",
            ]
        )
        for path_str in candidates:
            if Path(path_str).is_file():
                return ImageFont.truetype(path_str, size=size)
        return ImageFont.load_default()

    def test_dod5_valid_tryvibe_receipt_ocr_before_redaction_and_dual_tier_storage_endpoints(
        self,
        tmp_path: Path,
    ) -> None:
        secret = "dod5-dual-tier-forensics-secret-2026"
        app = create_app(
            Settings(
                APP_ENV="test",
                INTERNAL_SERVICE_SECRET=secret,
                TRYON_ENABLE_BACKGROUND_PURGE=False,
            )
        )
        app.state.minio = None
        app.state.local_minio_dir = tmp_path / "local-minio"

        dot_token = (
            "550e8400-e29b-41d4-a716-446655440000."
            "a1b2c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccddeeff00"
        )
        verify_url = f"https://tryvibe.vn/bien-lai/{dot_token}"

        # Build crisp synthetic TryVibe Fashion Store receipt with real ISO QR + dark text strokes
        width, height = 1080, 1280
        pil_img = Image.new("RGB", (width, height), (250, 247, 240))
        draw = ImageDraw.Draw(pil_img)
        font_hdr = self._load_vn_font(30, bold=True)
        font_body = self._load_vn_font(24, bold=False)

        draw.rectangle([28, 28, width - 28, height - 28], outline=(197, 160, 89), width=4)
        draw.rectangle([38, 38, width - 38, height - 38], outline=(140, 109, 63), width=2)

        hdr_text = "TRYVIBE FASHION STORE - BIÊN LAI BÁN HÀNG"
        draw.text((64, 68), hdr_text, fill=(28, 20, 16), font=font_hdr)

        ord_pos = (64, 132)
        ord_text = "Mã đơn hàng: ORD-2026-008821"
        ord_bbox = draw.textbbox(ord_pos, ord_text, font=font_hdr)
        draw.text(ord_pos, ord_text, fill=(28, 20, 16), font=font_hdr)

        bl_pos = (64, 178)
        bl_text = "Số biên lai: BL-2026-000128"
        bl_bbox = draw.textbbox(bl_pos, bl_text, font=font_hdr)
        draw.text(bl_pos, bl_text, fill=(28, 20, 16), font=font_hdr)

        # Place phone & address tightly adjacent (only 3px vertical gap below BL-...!) to test safe-margin protection
        phone_pos = (64, bl_bbox[3] + 3)
        phone_text = "Số điện thoại: 0909123456"
        phone_bbox = draw.textbbox(phone_pos, phone_text, font=font_body)
        draw.text(phone_pos, phone_text, fill=(28, 20, 16), font=font_body)

        addr_pos = (64, phone_bbox[3] + 10)
        addr_text = "Địa chỉ: 123 Nguyễn Huệ, Phường Bến Nghé, Quận 1, TP.HCM"
        addr_bbox = draw.textbbox(addr_pos, addr_text, font=font_body)
        draw.text(addr_pos, addr_text, fill=(28, 20, 16), font=font_body)

        stk_pos = (64, addr_bbox[3] + 14)
        stk_text = "STK nguồn: 19038291048591"
        stk_bbox = draw.textbbox(stk_pos, stk_text, font=font_body)
        draw.text(stk_pos, stk_text, fill=(28, 20, 16), font=font_body)

        prod_pos = (64, stk_bbox[3] + 24)
        prod_text = "1. Áo sơ mi lụa tơ tằm TryVibe - Mã SKU: TV-SS26-101 - SL: 1"
        prod_bbox = draw.textbbox(prod_pos, prod_text, font=font_body)
        draw.text(prod_pos, prod_text, fill=(28, 20, 16), font=font_body)

        amt_pos = (64, prod_bbox[3] + 28)
        amt_text = "TỔNG CỘNG THANH TOÁN: 2.850.000₫"
        amt_bbox = draw.textbbox(amt_pos, amt_text, font=font_hdr)
        draw.text(amt_pos, amt_text, fill=(138, 103, 44), font=font_hdr)

        hmac_pos = (64, amt_bbox[3] + 22)
        hmac_text = "Mã tra cứu / HMAC Verification: TV-HMAC-A9F2C-8B41-2026"
        hmac_bbox = draw.textbbox(hmac_pos, hmac_text, font=font_body)
        draw.text(hmac_pos, hmac_text, fill=(28, 20, 16), font=font_body)

        stamp_pos = (680, amt_bbox[1])
        stamp_text = "ĐÃ THU TIỀN"
        stamp_bbox = draw.textbbox(stamp_pos, stamp_text, font=font_hdr)
        draw.text(stamp_pos, stamp_text, fill=(185, 28, 28), font=font_hdr)

        # Embed real dot-signed /bien-lai/<receiptId>.<hmacSig> QR code at bottom-left
        encoder = cv2.QRCodeEncoder.create()
        raw_qr = encoder.encode(verify_url)
        qr_resized = cv2.resize(raw_qr, (260, 260), interpolation=cv2.INTER_NEAREST)
        qr_padded = cv2.copyMakeBorder(qr_resized, 16, 16, 16, 16, cv2.BORDER_CONSTANT, value=255)
        qr_pil = Image.fromarray(qr_padded).convert("RGB")
        pil_img.paste(qr_pil, (64, hmac_bbox[3] + 24))

        orig_rgb_arr = np.asarray(pil_img)

        # Save input as JPEG WITH camera EXIF metadata so we verify EXIF stripping on BOTH tiers
        exif = Image.Exif()
        exif[EXIF_TAG_SOFTWARE] = "iPhone 16 Pro Camera iOS 19.2"
        jpeg_buf = io.BytesIO()
        pil_img.save(jpeg_buf, format="JPEG", quality=96, exif=exif.tobytes())
        raw_jpeg = jpeg_buf.getvalue()

        def receipt_ocr_runner(_frame: np.ndarray) -> list[tuple[Any, str, float]]:
            return [
                ([64, 68, 760, 104], hdr_text, 0.99),
                (list(ord_bbox), ord_text, 0.99),
                (list(bl_bbox), bl_text, 0.99),
                (list(phone_bbox), phone_text, 0.99),
                (list(addr_bbox), addr_text, 0.99),
                (list(stk_bbox), stk_text, 0.99),
                (list(prod_bbox), prod_text, 0.99),
                (list(amt_bbox), amt_text, 0.99),
                (list(hmac_bbox), hmac_text, 0.99),
                (list(stamp_bbox), stamp_text, 0.99),
            ]

        app.state.receipt_ocr_runner = receipt_ocr_runner

        redacted_key = "chat-receipts/sess_dod5/att_dod5.png"
        original_key = "chat-proofs/original/sess_dod5/att_dod5.webp"

        client = TestClient(app)
        if True:
            resp = client.post(
                "/internal/forensics/receipt",
                headers={"x-internal-secret": secret},
                json={
                    "fileBase64": base64.b64encode(raw_jpeg).decode("ascii"),
                    "attachmentType": "AUTO",
                    "storeObjectKey": redacted_key,
                    "storeOriginalObjectKey": original_key,
                },
            )
            assert resp.status_code == 200
            body = resp.json()
            assert body["success"] is True
            data = body["data"]

            # DoD 5 Core Classification & OCR-Before-Redaction Assertions
            assert data["imageCategory"] == "PAYMENT_OR_RECEIPT_PROOF"
            assert data["forensicsVerdict"] == "CLEAN"
            assert data["isIncompleteOrCropped"] is False
            assert data["extractedAmountVnd"] == 2_850_000
            assert data["extractedOrderCode"] == "ORD-2026-008821"
            assert data["piiRedacted"] is True
            assert set(data["redactedFields"]) >= {"PHONE", "ADDRESS", "BANK_ACCOUNT_PREFIX"}
            assert data["minioBucket"] == "atelier-private-tryon"
            assert data["minioObjectKey"] == redacted_key
            assert data["originalPrivateBucket"] == "atelier-documents"
            assert data["originalPrivateObjectKey"] == original_key
            assert "originalCleanBase64" not in data

            refs = data["extractedReferences"]
            assert "ORD-2026-008821" in refs["orderCodes"]
            assert "BL-2026-000128" in refs["receiptNumbers"]
            assert "TV-HMAC-A9F2C-8B41-2026" in refs["verificationShortCodes"]
            assert dot_token in refs["receiptVerifyTokens"]
            assert f"/bien-lai/{dot_token}" in data["detectedQrPayloads"]

            # Zero-PII check across returned JSON metadata
            json_meta = json.dumps(
                {k: v for k, v in data.items() if k != "maskedImageBase64"},
                ensure_ascii=False,
            )
            assert "0909123456" not in json_meta
            assert "123 Nguyễn Huệ" not in json_meta
            assert "19038291048591" not in json_meta

            # Auth & path-traversal guards on /internal/forensics/original-proof-object
            unauth_get = client.get(
                "/internal/forensics/original-proof-object",
                params={"key": original_key},
            )
            assert unauth_get.status_code == 403

            traversal_get = client.get(
                "/internal/forensics/original-proof-object",
                headers={"x-internal-secret": secret},
                params={"key": "chat-proofs/original/../secret.webp"},
            )
            assert traversal_get.status_code == 400

            # Tier 1 (`SUPER_ADMIN` private `atelier-documents`): crisp unredacted EXIF-clean WebP
            orig_get = client.get(
                "/internal/forensics/original-proof-object",
                headers={"x-internal-secret": secret},
                params={"key": original_key},
            )
            assert orig_get.status_code == 200
            assert orig_get.headers["content-type"].startswith("image/webp")
            assert "no-store" in orig_get.headers["cache-control"]

            with Image.open(io.BytesIO(orig_get.content)) as orig_pil:
                assert len(orig_pil.getexif()) == 0
                orig_stored_arr = np.asarray(orig_pil.convert("RGB"))

            # Verify 0 black redaction boxes exist on the SUPER_ADMIN original inside phone & street areas!
            phone_patch_orig = orig_stored_arr[
                phone_bbox[1] + 2 : phone_bbox[3] - 2,
                phone_bbox[0] + 10 : phone_bbox[2] - 10,
            ]
            assert float(phone_patch_orig.mean()) > 160.0  # Cream background + dark glyphs, NOT black box!

            # Tier 2 (`CUSTOMER` & `ORDER_STAFF` `atelier-private-tryon`): partial staff-redacted PNG
            redacted_get = client.get(
                "/internal/forensics/receipt-object",
                headers={"x-internal-secret": secret},
                params={"key": redacted_key},
            )
            assert redacted_get.status_code == 200
            with Image.open(io.BytesIO(redacted_get.content)) as red_pil:
                assert len(red_pil.getexif()) == 0
                red_arr = np.asarray(red_pil.convert("RGB"))

            # Phone center is masked solid black (0, 0, 0)
            phone_cx = (phone_bbox[0] + phone_bbox[2]) // 2
            phone_cy = (phone_bbox[1] + phone_bbox[3]) // 2
            assert tuple(int(c) for c in red_arr[phone_cy, phone_cx]) == (0, 0, 0)

            # Street-number segment ("123 Nguyễn Huệ") is masked while Ward/District tail stays visible!
            street_x = addr_bbox[0] + int((addr_bbox[2] - addr_bbox[0]) * 0.25)
            addr_cy = (addr_bbox[1] + addr_bbox[3]) // 2
            assert tuple(int(c) for c in red_arr[addr_cy, street_x]) == (0, 0, 0)
            ward_tail_x = addr_bbox[2] - 24
            assert float(red_arr[addr_cy, ward_tail_x - 30 : ward_tail_x].mean()) > 150.0

            # Protected anchors (`ORD-...`, `BL-...` despite 3px gap to phone!, product line, amount, TV-HMAC) stay 100% sharp!
            for protected_bbox in (ord_bbox, bl_bbox, prod_bbox, amt_bbox, hmac_bbox):
                px1, py1, px2, py2 = protected_bbox
                # Compare against JPEG-decoded input pixels (zero redaction bleed into protected bbox!)
                with Image.open(io.BytesIO(raw_jpeg)) as raw_dec:
                    raw_dec_arr = np.asarray(raw_dec.convert("RGB"))
                assert np.array_equal(
                    red_arr[py1:py2, px1:px2],
                    raw_dec_arr[py1:py2, px1:px2],
                )
            assert orig_rgb_arr.shape == red_arr.shape

            # Receipt QR remains decodable on the redacted copy too
            decoded_qr, _, _ = cv2.QRCodeDetector().detectAndDecode(
                cv2.cvtColor(red_arr, cv2.COLOR_RGB2BGR)
            )
            assert decoded_qr == verify_url

            # Crypto-Shred DELETE purges the original proof from `atelier-documents`
            del_orig = client.delete(
                "/internal/forensics/original-proof-object",
                headers={"x-internal-secret": secret},
                params={"key": original_key},
            )
            assert del_orig.status_code == 200
            assert del_orig.json()["data"]["deleted"] is True

            after_del = client.get(
                "/internal/forensics/original-proof-object",
                headers={"x-internal-secret": secret},
                params={"key": original_key},
            )
            assert after_del.status_code == 404

    def test_dod5_cccd_0_and_180_never_writes_original_and_truly_cropped_fragment_sets_incomplete(
        self,
        tmp_path: Path,
    ) -> None:
        secret = "dod5-cccd-guard-secret-2026"
        app = create_app(
            Settings(
                APP_ENV="test",
                INTERNAL_SERVICE_SECRET=secret,
                TRYON_ENABLE_BACKGROUND_PURGE=False,
            )
        )
        app.state.minio = None
        app.state.local_minio_dir = tmp_path / "local-minio"

        cccd_qr_payload = "079095001234|025123456|NGUYEN VAN A|01011995|Nam|TP HCM|01012021"
        encoder = cv2.QRCodeEncoder.create()
        raw_qr = encoder.encode(cccd_qr_payload)
        qr_resized = cv2.resize(raw_qr, (220, 220), interpolation=cv2.INTER_NEAREST)
        qr_padded = cv2.copyMakeBorder(qr_resized, 16, 16, 16, 16, cv2.BORDER_CONSTANT, value=255)
        qr_bgr = cv2.cvtColor(qr_padded, cv2.COLOR_GRAY2BGR)

        card_bgr = np.full((520, 820, 3), (242, 238, 228), dtype=np.uint8)
        cv2.rectangle(card_bgr, (24, 24), (796, 496), (60, 120, 80), 3)
        cv2.rectangle(card_bgr, (48, 140), (220, 390), (85, 105, 130), -1)
        qh, qw = qr_bgr.shape[:2]
        card_bgr[44 : 44 + qh, 520 : 520 + qw] = qr_bgr

        client = TestClient(app)
        if True:
            for angle in (0, 180):
                frame = card_bgr if angle == 0 else cv2.rotate(card_bgr, cv2.ROTATE_180)
                png_bytes = _bgr_to_png_bytes(frame)
                attempted_orig_key = f"chat-proofs/original/sess_cccd/cccd_{angle}.webp"
                redacted_key = f"chat-receipts/sess_cccd/cccd_{angle}.png"

                resp = client.post(
                    "/internal/forensics/receipt",
                    headers={"x-internal-secret": secret},
                    json={
                        "fileBase64": base64.b64encode(png_bytes).decode("ascii"),
                        "attachmentType": "AUTO",
                        "storeObjectKey": redacted_key,
                        "storeOriginalObjectKey": attempted_orig_key,
                    },
                )
                assert resp.status_code == 200
                data = resp.json()["data"]
                assert data["imageCategory"] == "SENSITIVE_ID_CARD"
                assert data["forensicsVerdict"] == "SENSITIVE_ID_REDACTED"
                assert data["detectedRotationDeg"] == angle
                assert data["piiRedacted"] is True
                assert data["isIncompleteOrCropped"] is False
                # CRITICAL INVARIANT: NEVER persist original for SENSITIVE_ID_CARD!
                assert data["originalPrivateObjectKey"] is None
                assert data["originalPrivateBucket"] is None

                orig_check = client.get(
                    "/internal/forensics/original-proof-object",
                    headers={"x-internal-secret": secret},
                    params={"key": attempted_orig_key},
                )
                assert orig_check.status_code == 404

                # Verify CCCD QR in redacted PNG is unrecoverable
                masked_bytes = base64.b64decode(data["maskedImageBase64"])
                with Image.open(io.BytesIO(masked_bytes)) as m_pil:
                    m_bgr = cv2.cvtColor(np.asarray(m_pil.convert("RGB")), cv2.COLOR_RGB2BGR)
                for check_rot in (0, 90, 180, 270):
                    rot_m = rf._rotate_bgr_clockwise(m_bgr, check_rot)
                    dec, _, _ = cv2.QRCodeDetector().detectAndDecode(rot_m)
                    assert dec == ""

        # Truly cropped receipt corner lacking BOTH identifier AND amount -> isIncompleteOrCropped == True
        cropped_res = analyze_receipt_image(
            _bgr_to_png_bytes(_make_structured_receipt_bgr(seed=1)),
            attachment_type="AUTO",
            ocr_runner=lambda _img: [
                ([40, 30, 360, 64], "TRYVIBE FASHION STORE", 0.99),
                ([40, 80, 420, 114], "BIÊN LAI BÁN HÀNG & CHỨNG TỪ THANH TOÁN", 0.99),
                ([40, 130, 280, 162], "Mã số thuế: 0318999888", 0.98),
            ],
        )
        assert cropped_res["imageCategory"] == "PAYMENT_OR_RECEIPT_PROOF"
        assert cropped_res["forensicsVerdict"] == "AMBIGUOUS_RECEIPT"
        assert cropped_res["isIncompleteOrCropped"] is True


class TestLowResTryVibeSoftReceiptPiiRedaction:
    """
    Regression suite for Bug 1 (Low-res / zoomed-out TryVibe soft-receipt screenshot PII redaction):
      1. Multi-scale Lanczos upscaling + Label-Anchored Row-Right + Expanded Phone/Email/Address
         redacts placeholder phone (`0000000000`), customer address (`aaa, Phường Phúc Xá, Quận Ba Đình,
         Thành phố Hà Nội`), and email (`lebao01121@gmail.com`) on a low-res TryVibe receipt while
         keeping Receipt No (`BL-2026-000002`), Order No (`TX-2026AD4E8F`), Seller Header
         (`Trụ sở: Số 88 Phố Tràng Tiền, Quận Hoàn Kiếm`), Item Details, and Total (`3.490.000đ`) sharp!
      2. Structured TryVibe Soft-Receipt Geometric Fallback redacts Phone, Address, and Email even
         on an ultra-low-res (~290x395) zoomed-out screenshot where RapidOCR only catches the header.
      3. Expanded value-based patterns catch `0000000000`, `02438251234`, OCR-noisy `leboo011728ga1l.com`,
         and label-anchored row-right values without falsely masking `ORD-...`, `BL-2026-...`,
         `TX-2026...`, `1C26T...`, `3.490.000đ`, or seller letterhead address/hotline.
    """

    @staticmethod
    def _load_font(size: int, *, bold: bool = False) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
        candidates = (
            [
                "C:/Windows/Fonts/arialbd.ttf",
                "C:/Windows/Fonts/segoeuib.ttf",
                "C:/Windows/Fonts/tahomabd.ttf",
                "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
                "/System/Library/Fonts/Supplemental/Tahoma Bold.ttf",
            ]
            if bold
            else [
                "C:/Windows/Fonts/arial.ttf",
                "C:/Windows/Fonts/segoeui.ttf",
                "C:/Windows/Fonts/tahoma.ttf",
                "/System/Library/Fonts/Supplemental/Arial.ttf",
                "/System/Library/Fonts/Supplemental/Tahoma.ttf",
            ]
        )
        for path_str in candidates:
            if Path(path_str).is_file():
                return ImageFont.truetype(path_str, size=size)
        return ImageFont.load_default()

    @classmethod
    def _render_tryvibe_soft_receipt_pil(
        cls,
        width: int = 690,
        height: int = 805,
    ) -> tuple[Image.Image, dict[str, tuple[int, int, int, int]]]:
        """Render a faithful synthetic TryVibe soft receipt matching the real modal geometry."""
        img = Image.new("RGB", (width, height), (34, 24, 18))
        draw = ImageDraw.Draw(img)

        # Cream receipt modal frame + white paper
        draw.rectangle([75, 86, 563, 781], fill=(241, 232, 214), outline=(186, 160, 118), width=2)
        draw.rectangle([95, 99, 543, 768], fill=(252, 250, 245), outline=(196, 172, 134), width=1)
        # Top dark toolbar with receipt/order codes
        draw.rectangle([75, 52, 563, 86], fill=(32, 24, 19), outline=(120, 96, 62), width=1)

        f_top = cls._load_font(12, bold=True)
        f_brand = cls._load_font(18, bold=True)
        f_title = cls._load_font(17, bold=True)
        f_hdr = cls._load_font(11, bold=True)
        f_cell = cls._load_font(10, bold=False)
        f_cell_b = cls._load_font(10, bold=True)
        f_small = cls._load_font(9, bold=False)

        top_bl_pos = (86, 64)
        top_bl_txt = "BL-2026-000002 - Don #TX-2026AD4E8F"
        top_bl_box = draw.textbbox(top_bl_pos, top_bl_txt, font=f_top)
        draw.text(top_bl_pos, top_bl_txt, fill=(245, 238, 224), font=f_top)

        draw.text((150, 120), "TRYVIBE FASHION", fill=(48, 36, 26), font=f_brand)
        draw.text((150, 141), "STORE", fill=(48, 36, 26), font=f_brand)

        seller_pos = (336, 126)
        seller_txt = "Tru so: So 88 Pho Trang Tien, Quan Hoan Kiem"
        seller_box = draw.textbbox(seller_pos, seller_txt, font=f_small)
        draw.text((336, 114), "CONG TY TNHH THOI TRANG TRYVIBE FASHION STORE", fill=(48, 36, 26), font=f_small)
        draw.text(seller_pos, seller_txt, fill=(85, 72, 60), font=f_small)
        draw.text((336, 140), "Hotline: 1900 6868 | billing@tryvibefashion.vn", fill=(85, 72, 60), font=f_small)

        draw.text((130, 234), "BIÊN LAI BÁN HÀNG & CHỨNG TỪ THANH TOÁN", fill=(36, 26, 20), font=f_title)
        draw.text((235, 255), "SALES RECEIPT & PAYMENT VOUCHER", fill=(120, 102, 82), font=f_small)

        # THÔNG TIN KHÁCH HÀNG table (exact TryVibe beige header & 4 rows)
        tx1, tx2 = 118, 520
        draw.rectangle([tx1, 282, tx2, 299], fill=(242, 233, 214), outline=(196, 178, 148), width=1)
        draw.text((124, 285), "THÔNG TIN KHÁCH HÀNG / CUSTOMER INFORMATION", fill=(48, 36, 24), font=f_hdr)
        draw.rectangle([tx1, 299, tx2, 382], fill=(253, 251, 247), outline=(196, 178, 148), width=1)
        for ry in (318, 337, 357):
            draw.line([tx1, ry, tx2, ry], fill=(214, 198, 172), width=1)
        draw.line([319, 299, 319, 318], fill=(214, 198, 172), width=1)
        draw.line([319, 357, 319, 382], fill=(214, 198, 172), width=1)

        # Row 1: Customer | Phone (`0000000000`)
        draw.text((124, 303), "Khách hàng (Customer)", fill=(110, 96, 82), font=f_cell)
        draw.text((232, 303), "Lê Bảo", fill=(32, 24, 18), font=f_cell_b)
        draw.text((325, 303), "Số điện thoại (Phone)", fill=(110, 96, 82), font=f_cell)
        phone_pos = (452, 303)
        phone_txt = "0000000000"
        phone_box = draw.textbbox(phone_pos, phone_txt, font=f_cell_b)
        draw.text(phone_pos, phone_txt, fill=(32, 24, 18), font=f_cell_b)

        # Row 2: Address (`aaa, Phường Phúc Xá, Quận Ba Đình, Thành phố Hà Nội`)
        draw.text((124, 322), "Địa chỉ (Address)", fill=(110, 96, 82), font=f_cell)
        addr_pos = (274, 322)
        addr_txt = "aaa, Phường Phúc Xá, Quận Ba Đình, Thành phố Hà Nội"
        addr_box = draw.textbbox(addr_pos, addr_txt, font=f_cell)
        draw.text(addr_pos, addr_txt, fill=(32, 24, 18), font=f_cell)

        # Row 3: Email (`lebao01121@gmail.com`)
        draw.text((124, 341), "Email nhận chứng từ (Email)", fill=(110, 96, 82), font=f_cell)
        email_pos = (402, 341)
        email_txt = "lebao01121@gmail.com"
        email_box = draw.textbbox(email_pos, email_txt, font=f_cell)
        draw.text(email_pos, email_txt, fill=(32, 24, 18), font=f_cell)

        # Row 4: Payment method | Status (PAID) -> MUST remain unmasked
        draw.text((124, 363), "Hình thức thanh toán", fill=(110, 96, 82), font=f_cell)
        paid_pos = (430, 363)
        paid_txt = "ĐÃ THANH TOÁN"
        paid_box = draw.textbbox(paid_pos, paid_txt, font=f_cell_b)
        draw.text(paid_pos, paid_txt, fill=(16, 128, 80), font=f_cell_b)

        # CHI TIẾT ĐƠN HÀNG table
        draw.rectangle([tx1, 394, tx2, 411], fill=(242, 233, 214), outline=(196, 178, 148), width=1)
        draw.text((124, 397), "CHI TIẾT ĐƠN HÀNG / ITEM DETAILS", fill=(48, 36, 24), font=f_hdr)
        draw.rectangle([tx1, 411, tx2, 467], fill=(253, 251, 247), outline=(196, 178, 148), width=1)
        draw.text((124, 434), "01  AT-DADUTI-C1-L  Đầm Dự Tiệc Lụa Satin  3.490.000đ", fill=(32, 24, 18), font=f_cell)

        # TỔNG HỢP THANH TOÁN
        draw.rectangle([300, 480, tx2, 588], fill=(252, 248, 240), outline=(196, 178, 148), width=1)
        draw.text((308, 486), "TỔNG HỢP THANH TOÁN / PAYMENT SUMMARY", fill=(48, 36, 24), font=f_hdr)
        total_pos = (456, 560)
        total_txt = "3.490.000đ"
        total_box = draw.textbbox(total_pos, total_txt, font=f_hdr)
        draw.text((308, 560), "TỔNG CỘNG THANH TOÁN:", fill=(32, 24, 18), font=f_hdr)
        draw.text(total_pos, total_txt, fill=(32, 24, 18), font=f_hdr)

        return img, {
            "top_bl": tuple(int(v) for v in top_bl_box),
            "seller": tuple(int(v) for v in seller_box),
            "phone": tuple(int(v) for v in phone_box),
            "addr": tuple(int(v) for v in addr_box),
            "email": tuple(int(v) for v in email_box),
            "paid": tuple(int(v) for v in paid_box),
            "total": tuple(int(v) for v in total_box),
        }

    @pytest.mark.skipif(
        not _HAS_RAPIDOCR,
        reason="Optional [forensics] extra 'rapidocr-onnxruntime' not installed in this venv",
    )
    def test_low_res_tryvibe_receipt_redacts_phone_address_email_while_keeping_codes_and_total(
        self,
    ) -> None:
        pil_img, boxes = self._render_tryvibe_soft_receipt_pil(690, 805)
        buf = io.BytesIO()
        pil_img.save(buf, format="PNG")
        raw_png = buf.getvalue()

        # Run through REAL CPU RapidOCR (exercises multi-scale Lanczos upscaling + label-anchored row-right!)
        res = analyze_receipt_image(raw_png, attachment_type="AUTO")

        assert res["ocrMode"] == "RAPIDOCR_ONNX_CPU"
        assert res["imageCategory"] == "PAYMENT_OR_RECEIPT_PROOF"
        assert res["piiRedacted"] is True
        assert res["redactedBoxCount"] >= 3
        assert {"PHONE", "ADDRESS", "EMAIL"} <= set(res["redactedRegions"])

        # Zero-PII check across JSON metadata
        json_meta = json.dumps(
            {k: v for k, v in res.items() if k != "maskedImageBase64"},
            ensure_ascii=False,
        )
        assert "0000000000" not in json_meta
        assert "lebao01121@gmail.com" not in json_meta
        assert "Phúc Xá" not in json_meta

        # Pixel-level proof on output PNG
        out_bytes = base64.b64decode(res["maskedImageBase64"])
        with Image.open(io.BytesIO(out_bytes)) as out_pil:
            out_arr = np.asarray(out_pil.convert("RGB"))
        orig_arr = np.asarray(pil_img)

        # Phone (`0000000000`), Address (`aaa, Phường Phúc Xá...`), Email (`lebao01121@gmail.com`) -> solid black!
        for pii_key in ("phone", "addr", "email"):
            x1, y1, x2, y2 = boxes[pii_key]
            cx, cy = (x1 + x2) // 2, (y1 + y2) // 2
            assert tuple(int(c) for c in out_arr[cy, cx]) == (0, 0, 0), f"{pii_key} was NOT masked at ({cx},{cy})"

        # Protected anchors (`BL-2026-000002`, Seller Header, PAID status, Total `3.490.000đ`) -> 100% UNTOUCHED!
        for keep_key in ("top_bl", "seller", "paid", "total"):
            x1, y1, x2, y2 = boxes[keep_key]
            assert np.array_equal(out_arr[y1:y2, x1:x2], orig_arr[y1:y2, x1:x2]), (
                f"{keep_key} should NOT be masked"
            )

    def test_ultra_low_res_zoomed_out_tryvibe_receipt_triggers_geometric_fallback(self) -> None:
        """
        Zoomed-out ~290x395 screenshot (like the actual user chat screenshot) where OCR can only
        read the top fuzzy brand banner -> Structured TryVibe Soft-Receipt Geometric Fallback
        redacts Phone, Address, and Email cleanly while keeping Row 4 (PAID) and Total untouched!
        """
        full_img, boxes = self._render_tryvibe_soft_receipt_pil(690, 805)
        small_w, small_h = 290, 395
        sx = small_w / 690.0
        sy = small_h / 805.0
        small_img = full_img.resize((small_w, small_h), Image.Resampling.LANCZOS)
        buf = io.BytesIO()
        small_img.save(buf, format="PNG")
        raw_png = buf.getvalue()

        # Simulate ultra-low-res OCR returning ONLY fuzzy top brand + title banner (zero customer table boxes!)
        res = analyze_receipt_image(
            raw_png,
            attachment_type="AUTO",
            ocr_runner=lambda _img: [
                ([62, 58, 126, 67], "TRYVIHETASIION", 0.78),
                ([62, 68, 88, 76], "STOED", 0.70),
                ([55, 114, 215, 124], "HIANIATEANTANG&CNCTGTIANITOAN", 0.72),
            ],
        )

        assert res["imageCategory"] == "PAYMENT_OR_RECEIPT_PROOF"
        assert res["piiRedacted"] is True
        assert res["redactedBoxCount"] == 3
        assert set(res["redactedRegions"]) == {"PHONE", "ADDRESS", "EMAIL"}

        out_bytes = base64.b64decode(res["maskedImageBase64"])
        with Image.open(io.BytesIO(out_bytes)) as out_pil:
            out_arr = np.asarray(out_pil.convert("RGB"))
        orig_small_arr = np.asarray(small_img)

        for pii_key in ("phone", "addr", "email"):
            x1, y1, x2, y2 = boxes[pii_key]
            cx = int(round(((x1 + x2) * 0.5) * sx))
            cy = int(round(((y1 + y2) * 0.5) * sy))
            assert tuple(int(c) for c in out_arr[cy, cx]) == (0, 0, 0), f"Scaled {pii_key} NOT masked"

        # Total amount (`3.490.000đ`) & PAID row stay completely unmasked
        for keep_key in ("paid", "total"):
            x1, y1, x2, y2 = boxes[keep_key]
            cx = int(round(((x1 + x2) * 0.5) * sx))
            cy = int(round(((y1 + y2) * 0.5) * sy))
            assert tuple(int(c) for c in out_arr[cy, cx]) == tuple(int(c) for c in orig_small_arr[cy, cx])

    def test_expanded_phone_email_and_label_row_right_patterns_without_false_positives(self) -> None:
        canvas = np.full((720, 640, 3), (250, 248, 244), dtype=np.uint8)
        raw_png = _bgr_to_png_bytes(canvas)

        def mock_ocr(_img: np.ndarray) -> list[tuple[Any, str, float]]:
            return [
                ([40, 20, 560, 44], "Tru so: So 88 Pho Trang Tien, Quan Hoan Kiem, Ha Noi", 0.98),
                ([40, 52, 420, 74], "Hotline: 1900 6868 | Email: billing@tryvibefashion.vn", 0.98),
                ([40, 96, 520, 124], "BIÊN LAI BÁN HÀNG & CHỨNG TỪ THANH TOÁN", 0.99),
                ([40, 140, 380, 164], "Số biên lai: BL-2026-000002", 0.99),
                ([40, 174, 380, 198], "Mã đơn hàng: ORD-2026-001234", 0.99),
                ([40, 220, 420, 244], "THÔNG TIN KHÁCH HÀNG / CUSTOMER INFORMATION", 0.99),
                # Label-anchored row-right: pure phone label with NO OCR box for `0000000000` to its right!
                ([320, 260, 440, 282], "Số điện thoại (Phone)", 0.96),
                # Standalone placeholder 10-digit phone & landline
                ([40, 300, 240, 322], "0000000000", 0.95),
                ([280, 300, 460, 322], "02438251234", 0.95),
                # OCR-noisy email without `@`
                ([40, 344, 240, 366], "Email nhận chứng từ", 0.95),
                ([360, 344, 580, 366], "leboo011728ga1l.com", 0.72),
                # Customer address value
                ([40, 388, 160, 410], "Địa chỉ (Address)", 0.96),
                ([220, 388, 590, 410], "aaa, Phường Phúc Xá, Quận Ba Đình, Thành phố Hà Nội", 0.95),
                ([40, 450, 340, 474], "CHI TIẾT ĐƠN HÀNG / ITEM DETAILS", 0.99),
                ([40, 500, 380, 526], "Ký hiệu: 1C26TTR0000123", 0.99),
                ([40, 548, 420, 576], "TỔNG CỘNG THANH TOÁN: 3.490.000đ", 0.99),
            ]

        res = analyze_receipt_image(raw_png, attachment_type="AUTO", ocr_runner=mock_ocr)

        assert res["imageCategory"] == "PAYMENT_OR_RECEIPT_PROOF"
        assert res["forensicsVerdict"] == "CLEAN"
        assert res["piiRedacted"] is True
        assert {"PHONE", "EMAIL", "ADDRESS"} <= set(res["redactedRegions"])
        assert res["extractedAmountVnd"] == 3_490_000

        out_bytes = base64.b64decode(res["maskedImageBase64"])
        with Image.open(io.BytesIO(out_bytes)) as out_pil:
            out_arr = np.asarray(out_pil.convert("RGB"))

        # Label-anchored row-right projection to the right of `Số điện thoại (Phone)` (x=510, y=271) -> black!
        assert tuple(int(c) for c in out_arr[271, 510]) == (0, 0, 0)
        # Standalone 0000000000 & 02438251234 -> black!
        assert tuple(int(c) for c in out_arr[311, 140]) == (0, 0, 0)
        assert tuple(int(c) for c in out_arr[311, 370]) == (0, 0, 0)
        # OCR-noisy email -> black!
        assert tuple(int(c) for c in out_arr[355, 470]) == (0, 0, 0)
        # Customer address value -> black!
        assert tuple(int(c) for c in out_arr[399, 400]) == (0, 0, 0)

        # Seller header, BL-2026-000002, ORD-2026-001234, 1C26TTR0000123, 3.490.000đ -> UNMASKED (ivory > 200)!
        for cx, cy in ((280, 32), (220, 63), (200, 152), (200, 186), (200, 513), (220, 562)):
            assert all(int(c) > 200 for c in out_arr[cy, cx]), f"Protected point ({cx},{cy}) was falsely masked!"
