from __future__ import annotations

import asyncio
import base64
import io
import json
import threading
import time
from pathlib import Path
from typing import Any

import cv2
import httpx
import numpy as np
import pytest
from PIL import Image
from pydantic import ValidationError

from app.config import Settings, get_settings
from app.main import create_app
from app.services import receipt_forensics as rf
from app.services.receipt_forensics import (
    analyze_receipt_image,
    analyze_receipt_image_async,
    reset_forensics_cpu_semaphore,
)


def _bgr_to_png_bytes(bgr: np.ndarray) -> bytes:
    rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
    buf = io.BytesIO()
    Image.fromarray(rgb, mode="RGB").save(buf, format="PNG")
    return buf.getvalue()


def _make_oriented_canvas(width: int = 480, height: int = 640) -> np.ndarray:
    """
    Create a crisp high-contrast synthetic canvas with a distinct red marker patch in the
    top-left corner (`[12:44, 12:44]`) so an orientation-aware mock OCR runner can detect
    exactly which rotation (`0°`, `90°`, `180°`, `270°`) is being evaluated.
    """
    canvas = np.full((height, width, 3), (244, 242, 238), dtype=np.uint8)
    # High-contrast structural bars so evaluate_image_quality passes cleanly
    cv2.rectangle(canvas, (0, 64), (width, 108), (34, 104, 52), -1)
    cv2.rectangle(canvas, (32, 150), (width - 32, 210), (220, 226, 232), -1)
    cv2.rectangle(canvas, (32, 240), (width - 32, 310), (232, 228, 220), -1)
    cv2.rectangle(canvas, (32, 340), (width - 32, 420), (224, 230, 224), -1)
    cv2.rectangle(canvas, (32, 450), (width - 32, 540), (218, 222, 230), -1)
    for y in range(160, 520, 40):
        cv2.line(canvas, (48, y), (width - 48, y), (40, 44, 48), 2)
    # Unique BGR red top-left orientation beacon (B=10, G=15, R=240)
    canvas[12:44, 12:44] = (10, 15, 240)
    return canvas


def _detect_marker_corner_angle(frame: np.ndarray) -> int:
    """
    Identify how many degrees clockwise `_make_oriented_canvas` has been rotated
    by checking which corner holds the BGR `(10, 15, 240)` beacon.
    """
    h, w = frame.shape[:2]
    corners = {
        0: frame[18:36, 18:36],
        90: frame[18:36, w - 36 : w - 18],
        180: frame[h - 36 : h - 18, w - 36 : w - 18],
        270: frame[h - 36 : h - 18, 18:36],
    }
    best_angle = 0
    best_score = -1e9
    for angle, patch in corners.items():
        mean_bgr = patch.reshape(-1, 3).mean(axis=0)
        # Redness score: R - B - G
        score = float(mean_bgr[2] - mean_bgr[0] - mean_bgr[1])
        if score > best_score:
            best_score = score
            best_angle = angle
    return best_angle


def _build_qr_bgr(payload: str, size: int = 220, pad: int = 16) -> np.ndarray:
    encoder = cv2.QRCodeEncoder.create()
    raw_qr = encoder.encode(payload)
    qr_resized = cv2.resize(raw_qr, (size, size), interpolation=cv2.INTER_NEAREST)
    qr_padded = cv2.copyMakeBorder(
        qr_resized, pad, pad, pad, pad, cv2.BORDER_CONSTANT, value=255
    )
    return cv2.cvtColor(qr_padded, cv2.COLOR_GRAY2BGR)


class TestReceiptForensicsEarlyExitAtZeroDeg:
    def test_upright_clear_receipt_early_exits_at_zero_deg_and_skips_other_rotations(
        self,
    ) -> None:
        canvas = _make_oriented_canvas(width=480, height=640)
        raw_png = _bgr_to_png_bytes(canvas)
        seen_angles: list[int] = []

        def tracking_receipt_ocr(frame: np.ndarray) -> list[tuple[Any, str, float]]:
            seen_angles.append(_detect_marker_corner_angle(frame))
            return [
                ([40, 120, 320, 152], "Vietcombank Digibank", 0.98),
                ([40, 170, 380, 202], "Chuyển tiền thành công", 0.99),
                ([40, 230, 340, 264], "Số tiền: 1.850.000 VND", 0.99),
                ([40, 300, 420, 334], "Nội dung: Thanh toan ORD-2026-8821", 0.98),
                ([40, 360, 400, 392], "Mã giao dịch: FT263519991122", 0.99),
            ]

        res = analyze_receipt_image(
            raw_png,
            attachment_type="AUTO",
            ocr_runner=tracking_receipt_ocr,
        )

        assert res["rotations_evaluated"] == 1
        assert res["early_exited_at_zero_deg"] is True
        assert res["rotationsEvaluated"] == 1
        assert res["earlyExitedAtZeroDeg"] is True
        assert seen_angles == [0]
        assert res["detectedRotationDeg"] == 0
        assert res["imageCategory"] == "PAYMENT_OR_RECEIPT_PROOF"
        assert res["forensicsVerdict"] == "CLEAN"
        assert res["extractedAmountVnd"] == 1_850_000
        assert res["extractedOrderCode"] == "ORD-2026-8821"
        assert res["extractedTxRef"] == "FT263519991122"

    def test_upright_authoritative_receipt_verify_qr_early_exits_at_zero_deg(
        self,
    ) -> None:
        verify_url = "https://tryvibe.vn/bien-lai/tok_phase0b_fastpath_998877"
        qr_bgr = _build_qr_bgr(verify_url, size=220, pad=16)

        canvas = _make_oriented_canvas(width=560, height=640)
        qh, qw = qr_bgr.shape[:2]
        canvas[180 : 180 + qh, 150 : 150 + qw] = qr_bgr
        raw_png = _bgr_to_png_bytes(canvas)

        seen_angles: list[int] = []

        def tracking_empty_ocr(frame: np.ndarray) -> list[Any]:
            seen_angles.append(_detect_marker_corner_angle(frame))
            return []

        res = analyze_receipt_image(
            raw_png,
            attachment_type="AUTO",
            ocr_runner=tracking_empty_ocr,
        )

        assert res["rotations_evaluated"] == 1
        assert res["early_exited_at_zero_deg"] is True
        assert seen_angles == [0]
        assert res["detectedRotationDeg"] == 0
        assert res["imageCategory"] == "PAYMENT_OR_RECEIPT_PROOF"
        assert res["forensicsVerdict"] == "CLEAN"
        assert res["extractedReferences"]["receiptVerifyTokens"] == [
            "tok_phase0b_fastpath_998877"
        ]
        assert "/bien-lai/tok_phase0b_fastpath_998877" in res["detectedQrPayloads"]

    def test_upright_sensitive_id_card_qr_and_high_conf_ocr_early_exit_at_zero_deg(
        self,
    ) -> None:
        # (a) Upright 0° authoritative CCCD QR match (`_CCCD_QR_RE`)
        cccd_qr_payload = "079095001234|025123456|NGUYEN VAN A|01011995|Nam|TP HCM|01012021"
        qr_bgr = _build_qr_bgr(cccd_qr_payload, size=220, pad=16)
        card = _make_oriented_canvas(width=820, height=520)
        qh, qw = qr_bgr.shape[:2]
        card[40 : 40 + qh, 520 : 520 + qw] = qr_bgr

        qr_seen_angles: list[int] = []

        def qr_card_ocr(frame: np.ndarray) -> list[Any]:
            qr_seen_angles.append(_detect_marker_corner_angle(frame))
            return []

        res_qr = analyze_receipt_image(
            _bgr_to_png_bytes(card),
            attachment_type="AUTO",
            ocr_runner=qr_card_ocr,
        )
        assert res_qr["rotations_evaluated"] == 1
        assert res_qr["early_exited_at_zero_deg"] is True
        assert qr_seen_angles == [0]
        assert res_qr["imageCategory"] == "SENSITIVE_ID_CARD"
        assert res_qr["forensicsVerdict"] == "SENSITIVE_ID_REDACTED"
        assert res_qr["piiRedacted"] is True
        assert "VIETNAM_CCCD_QR_REDACTED" in res_qr["detectedQrPayloads"]
        assert "079095001234" not in json.dumps(
            {k: v for k, v in res_qr.items() if k != "maskedImageBase64"},
            ensure_ascii=False,
        )

        # (b) Upright 0° text-only CCCD (no QR) with high confidence (>= 0.78)
        text_card = _make_oriented_canvas(width=820, height=520)
        text_seen_angles: list[int] = []

        def upright_cccd_ocr(frame: np.ndarray) -> list[tuple[Any, str, float]]:
            text_seen_angles.append(_detect_marker_corner_angle(frame))
            return [
                ([40, 40, 620, 74], "CONG HOA XA HOI CHU NGHIA VIET NAM", 0.97),
                ([240, 100, 560, 134], "CAN CUOC CONG DAN", 0.98),
                ([240, 170, 520, 204], "So: 079095001234", 0.99),
                ([240, 230, 560, 264], "Ho va ten: NGUYEN VAN A", 0.96),
            ]

        res_text = analyze_receipt_image(
            _bgr_to_png_bytes(text_card),
            attachment_type="AUTO",
            ocr_runner=upright_cccd_ocr,
        )
        assert res_text["rotations_evaluated"] == 1
        assert res_text["early_exited_at_zero_deg"] is True
        assert text_seen_angles == [0]
        assert res_text["imageCategory"] == "SENSITIVE_ID_CARD"
        assert res_text["forensicsVerdict"] == "SENSITIVE_ID_REDACTED"
        assert res_text["piiRedacted"] is True
        assert {"CARD_SURFACE", "ID_NUMBER", "FULL_NAME"} <= set(res_text["redactedRegions"])

    def test_ambiguous_or_low_conf_zero_deg_continues_scanning_and_recovers_sideways_receipt(
        self,
    ) -> None:
        # 1. Low-confidence 0° pass (< 0.78) must NOT early-exit
        canvas = _make_oriented_canvas(width=480, height=640)
        raw_png = _bgr_to_png_bytes(canvas)
        low_conf_angles: list[int] = []

        def low_conf_ocr(frame: np.ndarray) -> list[tuple[Any, str, float]]:
            low_conf_angles.append(_detect_marker_corner_angle(frame))
            return [
                ([40, 120, 320, 152], "Vietcombank", 0.52),
                ([40, 180, 340, 212], "Số tiền: 1.250.000 VND", 0.54),
                ([40, 240, 380, 272], "Thanh toan ORD-2026-112233", 0.55),
            ]

        low_res = analyze_receipt_image(raw_png, attachment_type="AUTO", ocr_runner=low_conf_ocr)
        assert low_res["early_exited_at_zero_deg"] is False
        assert low_res["rotations_evaluated"] > 1
        assert len(low_conf_angles) > 1

        # 2. Sideways 90°-rotated receipt (input rotated 90° CW -> upright when straightened by 270° CW)
        sideways_bgr = cv2.rotate(canvas, cv2.ROTATE_90_CLOCKWISE)
        sideways_png = _bgr_to_png_bytes(sideways_bgr)
        sideways_seen: list[int] = []

        def orientation_sensitive_receipt_ocr(
            frame: np.ndarray,
        ) -> list[tuple[Any, str, float]]:
            marker_angle = _detect_marker_corner_angle(frame)
            sideways_seen.append(marker_angle)
            if marker_angle == 0:
                return [
                    ([40, 120, 320, 152], "Techcombank", 0.99),
                    ([40, 180, 380, 212], "Chuyển tiền thành công", 0.99),
                    ([40, 240, 340, 272], "Số tiền: 1.990.000 VND", 0.99),
                    ([40, 300, 420, 332], "Nội dung: ORD-2026-445566", 0.98),
                ]
            return [([10, 10, 80, 28], "x?z", 0.28)]

        sideways_res = analyze_receipt_image(
            sideways_png,
            attachment_type="AUTO",
            ocr_runner=orientation_sensitive_receipt_ocr,
        )
        assert sideways_res["early_exited_at_zero_deg"] is False
        assert sideways_res["rotations_evaluated"] == 4
        assert sideways_res["detectedRotationDeg"] == 90
        assert sideways_res["imageCategory"] == "PAYMENT_OR_RECEIPT_PROOF"
        assert sideways_res["forensicsVerdict"] == "CLEAN"
        assert sideways_res["extractedAmountVnd"] == 1_990_000
        assert sideways_res["extractedOrderCode"] == "ORD-2026-445566"
        assert 0 in sideways_seen

    def test_upside_down_180_cccd_evaluates_additional_rotations_and_full_blur_redacts(
        self,
    ) -> None:
        # (a) Text-only upside-down 180° CCCD (no QR) — 0° returns unreadable gibberish, 180° catches CCCD
        upright_card = _make_oriented_canvas(width=840, height=520)
        # Paint crisp dark strokes inside the ID card body so pre-blur Laplacian variance is high
        cv2.rectangle(upright_card, (24, 24), (816, 496), (40, 80, 50), 3)
        cv2.rectangle(upright_card, (44, 150), (220, 420), (70, 90, 120), -1)
        for idx, line in enumerate(
            (
                "CONG HOA XA HOI CHU NGHIA VIET NAM",
                "CAN CUOC CONG DAN",
                "So: 079095001234",
                "Ho va ten: NGUYEN VAN A",
                "Ngay sinh: 01/01/1995",
            )
        ):
            cv2.putText(
                upright_card,
                line,
                (240, 110 + idx * 64),
                cv2.FONT_HERSHEY_SIMPLEX,
                0.72,
                (15, 18, 22),
                2,
                cv2.LINE_AA,
            )

        upside_down_card = cv2.rotate(upright_card, cv2.ROTATE_180)
        pre_blur_lap_var = float(
            cv2.Laplacian(cv2.cvtColor(upside_down_card, cv2.COLOR_BGR2GRAY), cv2.CV_64F).var()
        )
        assert pre_blur_lap_var > 100.0

        seen_marker_angles: list[int] = []

        def orientation_aware_cccd_ocr(frame: np.ndarray) -> list[tuple[Any, str, float]]:
            marker_angle = _detect_marker_corner_angle(frame)
            seen_marker_angles.append(marker_angle)
            if marker_angle == 0:
                return [
                    ([240, 80, 760, 118], "CONG HOA XA HOI CHU NGHIA VIET NAM", 0.98),
                    ([240, 144, 560, 182], "CAN CUOC CONG DAN", 0.99),
                    ([240, 208, 520, 246], "So: 079095001234", 0.99),
                    ([240, 272, 600, 310], "Ho va ten: NGUYEN VAN A", 0.98),
                    ([240, 336, 560, 374], "Ngay sinh: 01/01/1995", 0.97),
                ]
            # Upside-down 0° frame produces garbled low-confidence fragments
            return [([120, 100, 220, 130], "vnu 1q", 0.31)]

        res_text_180 = analyze_receipt_image(
            _bgr_to_png_bytes(upside_down_card),
            attachment_type="AUTO",
            ocr_runner=orientation_aware_cccd_ocr,
        )

        assert res_text_180["early_exited_at_zero_deg"] is False
        assert res_text_180["rotations_evaluated"] == 2
        assert seen_marker_angles == [180, 0]
        assert res_text_180["detectedRotationDeg"] == 180
        assert res_text_180["imageCategory"] == "SENSITIVE_ID_CARD"
        assert res_text_180["forensicsVerdict"] == "SENSITIVE_ID_REDACTED"
        assert res_text_180["piiRedacted"] is True
        assert {"CARD_SURFACE", "PORTRAIT_FACE", "ID_NUMBER", "FULL_NAME", "DOB"} <= set(
            res_text_180["redactedRegions"]
        )
        assert res_text_180["redactedBoxCount"] >= 4

        serialized_text_180 = json.dumps(
            {k: v for k, v in res_text_180.items() if k != "maskedImageBase64"},
            ensure_ascii=False,
        )
        assert "079095001234" not in serialized_text_180
        assert "NGUYEN VAN A" not in serialized_text_180

        # Verify full-card Gaussian blur dramatically destroyed high-frequency detail
        out_bytes = base64.b64decode(res_text_180["maskedImageBase64"])
        with Image.open(io.BytesIO(out_bytes)) as out_pil:
            out_bgr = cv2.cvtColor(np.asarray(out_pil.convert("RGB")), cv2.COLOR_RGB2BGR)
        # Measure interior unshielded strip (around top/bottom border) to verify full-surface Gaussian blur
        border_strip_in = cv2.cvtColor(upside_down_card[0:60, :], cv2.COLOR_BGR2GRAY)
        border_strip_out = cv2.cvtColor(out_bgr[0:60, :], cv2.COLOR_BGR2GRAY)
        assert float(cv2.Laplacian(border_strip_out, cv2.CV_64F).var()) < (
            float(cv2.Laplacian(border_strip_in, cv2.CV_64F).var()) * 0.1
        )

        # (b) Real ISO QR upside-down 180° CCCD specimen
        cccd_qr_payload = "079095001234|025123456|NGUYEN VAN A|01011995|Nam|TP HCM|01012021"
        qr_bgr = _build_qr_bgr(cccd_qr_payload, size=220, pad=16)
        qr_card = upright_card.copy()
        qh, qw = qr_bgr.shape[:2]
        qr_card[32 : 32 + qh, 560 : 560 + qw] = qr_bgr
        upside_down_qr_card = cv2.rotate(qr_card, cv2.ROTATE_180)

        res_qr_180 = analyze_receipt_image(
            _bgr_to_png_bytes(upside_down_qr_card),
            attachment_type="AUTO",
            ocr_runner=orientation_aware_cccd_ocr,
        )
        assert res_qr_180["early_exited_at_zero_deg"] is False
        assert res_qr_180["rotations_evaluated"] == 2
        assert res_qr_180["detectedRotationDeg"] == 180
        assert res_qr_180["imageCategory"] == "SENSITIVE_ID_CARD"
        assert res_qr_180["forensicsVerdict"] == "SENSITIVE_ID_REDACTED"
        assert res_qr_180["piiRedacted"] is True
        assert {"CARD_SURFACE", "QR_ID", "PORTRAIT_FACE"} <= set(res_qr_180["redactedRegions"])

        # Output PNG QR must be 100% unrecoverable across all 4 rotations
        qr_out_bytes = base64.b64decode(res_qr_180["maskedImageBase64"])
        with Image.open(io.BytesIO(qr_out_bytes)) as qr_out_pil:
            qr_out_bgr = cv2.cvtColor(np.asarray(qr_out_pil.convert("RGB")), cv2.COLOR_RGB2BGR)
        detector = cv2.QRCodeDetector()
        for deg in (0, 90, 180, 270):
            dec, _, _ = detector.detectAndDecode(rf._rotate_bgr_clockwise(qr_out_bgr, deg))
            assert dec == ""


class TestForensicsCpuMaxConcurrencySemaphore:
    def test_settings_forensics_cpu_max_concurrency_defaults_env_and_bounds(
        self,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        monkeypatch.delenv("FORENSICS_CPU_MAX_CONCURRENCY", raising=False)
        default_settings = Settings(_env_file=None)
        assert default_settings.forensics_cpu_max_concurrency == 2

        for valid_val in (1, 2, 4, 8):
            monkeypatch.setenv("FORENSICS_CPU_MAX_CONCURRENCY", str(valid_val))
            cfg = Settings(_env_file=None)
            assert cfg.forensics_cpu_max_concurrency == valid_val

        for invalid_val in (0, -1, 9, 16):
            monkeypatch.setenv("FORENSICS_CPU_MAX_CONCURRENCY", str(invalid_val))
            with pytest.raises(ValidationError):
                Settings(_env_file=None)

    def test_async_helper_and_http_endpoint_bound_peak_concurrency_by_config(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        canvas = _make_oriented_canvas(width=400, height=500)
        raw_png = _bgr_to_png_bytes(canvas)

        def _make_slow_tracker() -> tuple[dict[str, int], Any]:
            lock = threading.Lock()
            tracker = {"active": 0, "max_active": 0, "calls": 0}

            def slow_ocr(_frame: np.ndarray) -> list[tuple[Any, str, float]]:
                with lock:
                    tracker["active"] += 1
                    tracker["calls"] += 1
                    if tracker["active"] > tracker["max_active"]:
                        tracker["max_active"] = tracker["active"]
                try:
                    time.sleep(0.05)
                    return [
                        ([40, 100, 300, 130], "Số tiền: 1.450.000 VND", 0.99),
                        ([40, 160, 340, 190], "Thanh toan ORD-2026-778899", 0.99),
                    ]
                finally:
                    with lock:
                        tracker["active"] -= 1

            return tracker, slow_ocr

        try:
            # 1. `FORENSICS_CPU_MAX_CONCURRENCY=1` via `analyze_receipt_image_async`
            tracker_1, ocr_1 = _make_slow_tracker()
            monkeypatch.setenv("FORENSICS_CPU_MAX_CONCURRENCY", "1")
            get_settings.cache_clear()
            reset_forensics_cpu_semaphore()

            async def _run_batch_async(n: int, ocr_fn: Any) -> list[dict[str, Any]]:
                return list(
                    await asyncio.gather(
                        *(
                            analyze_receipt_image_async(
                                raw_png,
                                attachment_type="BANK_RECEIPT",
                                ocr_runner=ocr_fn,
                            )
                            for _ in range(n)
                        )
                    )
                )

            results_1 = asyncio.run(_run_batch_async(4, ocr_1))
            assert len(results_1) == 4
            assert all(r["early_exited_at_zero_deg"] is True for r in results_1)
            assert all(r["rotations_evaluated"] == 1 for r in results_1)
            assert tracker_1["calls"] == 4
            assert tracker_1["active"] == 0
            assert tracker_1["max_active"] == 1

            # 2. `FORENSICS_CPU_MAX_CONCURRENCY=3` via FastAPI `/internal/forensics/receipt`
            tracker_3, ocr_3 = _make_slow_tracker()
            secret = "test-phase0b-semaphore-secret-2026"
            settings_3 = Settings(
                _env_file=None,
                internal_service_secret=secret,
                forensics_cpu_max_concurrency=3,
                tryon_enable_background_purge=False,
                tryon_tmp_dir=str(tmp_path / "tmp"),
                gradio_temp_dir=str(tmp_path / "gradio-tmp"),
                tryon_models_dir=str(tmp_path / "models"),
            )
            app = create_app(settings=settings_3)
            app.state.receipt_ocr_runner = ocr_3

            payload = {
                "fileBase64": base64.b64encode(raw_png).decode("ascii"),
                "attachmentType": "BANK_RECEIPT",
            }
            headers = {"x-internal-secret": secret}

            async def _run_http_batch(n: int) -> list[httpx.Response]:
                transport = httpx.ASGITransport(app=app)
                async with httpx.AsyncClient(
                    transport=transport, base_url="http://test"
                ) as client:
                    return list(
                        await asyncio.gather(
                            *(
                                client.post(
                                    "/internal/forensics/receipt",
                                    headers=headers,
                                    json=payload,
                                )
                                for _ in range(n)
                            )
                        )
                    )

            responses = asyncio.run(_run_http_batch(8))
            assert len(responses) == 8
            for resp in responses:
                assert resp.status_code == 200
                data = resp.json()["data"]
                assert data["forensicsVerdict"] == "CLEAN"
                assert data["rotations_evaluated"] == 1
                assert data["early_exited_at_zero_deg"] is True
            assert tracker_3["calls"] == 8
            assert tracker_3["active"] == 0
            assert 1 <= tracker_3["max_active"] <= 3
            assert tracker_3["max_active"] == 3

            # 3. Sync caller continues working seamlessly without any event loop
            sync_res = analyze_receipt_image(
                raw_png,
                attachment_type="BANK_RECEIPT",
                ocr_runner=ocr_3,
            )
            assert sync_res["forensicsVerdict"] == "CLEAN"
            assert sync_res["rotations_evaluated"] == 1
            assert sync_res["early_exited_at_zero_deg"] is True
        finally:
            monkeypatch.delenv("FORENSICS_CPU_MAX_CONCURRENCY", raising=False)
            get_settings.cache_clear()
            reset_forensics_cpu_semaphore(2)
