from __future__ import annotations

import asyncio
import base64
import io
import json
import re
import threading
import time
from pathlib import Path
from typing import Any

import cv2
import httpx
import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.api import forensics_internal
from app.config import Settings
from app.main import create_app
from app.services import damage_proof_forensics as dpf
from app.services.damage_proof_forensics import (
    MAX_DAMAGE_PROOF_BYTES,
    DamageProofValidationError,
    analyze_damage_proof_image,
    apply_shades_of_gray_white_balance,
    calculate_margin_guarded_hitl_resolutions,
    evaluate_localized_high_pass_seam_ela,
    resolve_reference_color_rgb,
)

# Exact enum sets from `packages/contracts/src/omnichannel-cskh.ts`
CONTRACT_SKU_MATCH_VERDICTS = {
    "MATCHED_PURCHASED_SKU",
    "ILLUMINATION_SHIFT_TOLERATED",
    "COLOR_OR_GARMENT_MISMATCH",
    "REFERENCE_IMAGE_UNAVAILABLE",
}
CONTRACT_ELA_ADVISORY_FLAGS = {
    "CLEAN_CONSISTENT_COMPRESSION",
    "SOCIAL_RECOMPRESSION_TOLERATED",
    "LOCALIZED_SEAM_ANOMALY_HITL_REVIEW",
}
CONTRACT_RESOLUTION_OPTION_CODES = {
    "KEEP_ITEM_VOUCHER",
    "EXCHANGE_1_TO_1_QUARANTINE",
    "MANUAL_INSPECTION_REQUIRED",
}


def _rgb_to_png_bytes(rgb: np.ndarray) -> bytes:
    buf = io.BytesIO()
    Image.fromarray(rgb).save(buf, format="PNG")
    return buf.getvalue()


def _rgb_to_jpeg_bytes(
    rgb: np.ndarray,
    *,
    quality: int = 90,
    exif_bytes: bytes | None = None,
) -> bytes:
    buf = io.BytesIO()
    save_kwargs: dict[str, Any] = {"format": "JPEG", "quality": int(quality)}
    if exif_bytes is not None:
        save_kwargs["exif"] = exif_bytes
    Image.fromarray(rgb).save(buf, **save_kwargs)
    return buf.getvalue()


def _make_textured_garment_rgb(
    *,
    garment_rgb: tuple[int, int, int] = (238, 228, 208),
    backdrop_rgb: tuple[int, int, int] = (244, 242, 238),
    width: int = 512,
    height: int = 640,
    seed: int = 2026,
    with_natural_fold: bool = True,
) -> np.ndarray:
    """Build a realistic textured garment flat-lay RGB image on a contrasting or studio backdrop."""
    rng = np.random.default_rng(seed)
    backdrop_noise = rng.normal(0.0, 3.5, (height, width, 3))
    canvas = np.clip(
        np.array(backdrop_rgb, dtype=np.float32) + backdrop_noise,
        0.0,
        255.0,
    ).astype(np.uint8)

    y0, y1 = int(height * 0.14), int(height * 0.86)
    x0, x1 = int(width * 0.18), int(width * 0.82)
    fabric_weave = rng.normal(0.0, 6.5, (y1 - y0, x1 - x0, 3))
    shading = np.linspace(-7.0, 7.0, y1 - y0, dtype=np.float32)[:, None, None]
    garment = np.clip(
        np.array(garment_rgb, dtype=np.float32) + fabric_weave + shading,
        0.0,
        255.0,
    ).astype(np.uint8)
    canvas[y0:y1, x0:x1] = garment

    # Subtle buttons & natural fabric fold line
    for btn_y in (int(height * 0.36), int(height * 0.50), int(height * 0.64)):
        cv2.circle(
            canvas,
            (width // 2, btn_y),
            6,
            tuple(max(10, c - 45) for c in garment_rgb),
            -1,
        )
    if with_natural_fold:
        fold_color = tuple(max(12, c - 28) for c in garment_rgb)
        cv2.line(
            canvas,
            (int(width * 0.30), int(height * 0.28)),
            (int(width * 0.66), int(height * 0.72)),
            fold_color,
            3,
        )
    return canvas


def _assert_conforms_to_contract_schema(report: dict[str, Any]) -> None:
    """Assert 100% field & enum parity with `@atelier/contracts` `DamageProofForensicsReportSchema`."""
    assert isinstance(report["whiteBalanceNormalized"], bool)
    assert report["matchedSkuCode"] is None or (
        isinstance(report["matchedSkuCode"], str) and len(report["matchedSkuCode"]) <= 64
    )
    if report["cielabChromaDeltaE"] is not None:
        assert isinstance(report["cielabChromaDeltaE"], (int, float))
        assert report["cielabChromaDeltaE"] >= 0.0
    assert report["skuMatchVerdict"] in CONTRACT_SKU_MATCH_VERDICTS
    assert isinstance(report["localizedElaRatio"], (int, float))
    assert report["localizedElaRatio"] >= 0.0
    assert report["elaAdvisoryFlag"] in CONTRACT_ELA_ADVISORY_FLAGS
    assert report["hitlOnlyNoAutoReject"] is True
    assert isinstance(report["summaryVi"], str) and 1 <= len(report["summaryVi"]) <= 1000
    assert isinstance(report["processingLatencyMs"], (int, float))
    assert report["processingLatencyMs"] >= 0.0
    assert isinstance(report["analyzedAt"], str) and len(report["analyzedAt"]) >= 10
    assert re.fullmatch(r"[0-9a-f]{16}", report["phashHex"])

    options = report["recommendedResolutionOptions"]
    assert isinstance(options, list) and 1 <= len(options) <= 5
    for opt in options:
        assert opt["optionCode"] in CONTRACT_RESOLUTION_OPTION_CODES
        assert isinstance(opt["labelVi"], str) and 1 <= len(opt["labelVi"]) <= 200
        assert isinstance(opt["rationaleVi"], str) and 1 <= len(opt["rationaleVi"]) <= 600
        if opt["voucherAmountVnd"] is not None:
            assert isinstance(opt["voucherAmountVnd"], int) and opt["voucherAmountVnd"] >= 0
        if opt["estimatedTwoWayShippingVnd"] is not None:
            assert (
                isinstance(opt["estimatedTwoWayShippingVnd"], int)
                and opt["estimatedTwoWayShippingVnd"] >= 0
            )
        assert isinstance(opt["quarantineDisposition"], bool)
        assert isinstance(opt["isMarginOptimal"], bool)
        assert opt["hitlApprovalRequired"] is True


class TestDamageProofForensicsCpuOnly:
    def test_warm_2700k_yellow_bulb_immunity_and_studio_cream_match_chk12(self) -> None:
        """
        CHK-12 / BN-04: A Cream garment photographed under a heavy 2700K warm yellow bedroom bulb
        (R*1.25, G*1.02, B*0.62) must be normalized via Shades-of-Gray (p=6) and match the
        purchased Cream SKU without false mismatch alarms.
        """
        studio_cream_rgb = _make_textured_garment_rgb(
            garment_rgb=(238, 228, 208),
            backdrop_rgb=(245, 243, 239),
            seed=101,
        )
        warm_2700k_cream_rgb = np.clip(
            studio_cream_rgb.astype(np.float32) * np.array([1.25, 1.02, 0.62], dtype=np.float32),
            0.0,
            255.0,
        ).round().astype(np.uint8)

        studio_ref_png = _rgb_to_png_bytes(studio_cream_rgb)
        warm_claim_jpeg = _rgb_to_jpeg_bytes(warm_2700k_cream_rgb, quality=88)

        # Warm up CPU codecs once so steady-state < 350 ms SLA is deterministic under parallel CI load
        analyze_damage_proof_image(studio_ref_png, reference_color_name="Kem")

        # 1. Compare warm 2700K customer photo against studio SKU reference image
        report_vs_ref_img = analyze_damage_proof_image(
            warm_claim_jpeg,
            sku_code="TV-BLZ-CRM-M",
            reference_sku_image_bytes=studio_ref_png,
            unit_price_vnd=1_490_000,
        )
        _assert_conforms_to_contract_schema(report_vs_ref_img)
        assert report_vs_ref_img["whiteBalanceNormalized"] is True
        assert report_vs_ref_img["matchedSkuCode"] == "TV-BLZ-CRM-M"
        assert report_vs_ref_img["cielabChromaDeltaE"] is not None
        assert report_vs_ref_img["cielabChromaDeltaE"] <= 26.0
        assert report_vs_ref_img["skuMatchVerdict"] in (
            "MATCHED_PURCHASED_SKU",
            "ILLUMINATION_SHIFT_TOLERATED",
        )
        assert report_vs_ref_img["skuMatchVerdict"] == "ILLUMINATION_SHIFT_TOLERATED"
        assert report_vs_ref_img["processingLatencyMs"] < 350.0

        # 2. Compare warm 2700K customer photo over dark wooden table against Vietnamese color name 'Kem Ngọc Trai'
        warm_wood_cream_rgb = np.clip(
            _make_textured_garment_rgb(
                garment_rgb=(238, 228, 208),
                backdrop_rgb=(148, 118, 92),
                seed=102,
            ).astype(np.float32)
            * np.array([1.25, 1.02, 0.62], dtype=np.float32),
            0.0,
            255.0,
        ).round().astype(np.uint8)
        report_vs_vi_color = analyze_damage_proof_image(
            _rgb_to_jpeg_bytes(warm_wood_cream_rgb, quality=84),
            sku_code="TV-SLK-CRM-S",
            reference_color_name="Kem Ngọc Trai",
        )
        _assert_conforms_to_contract_schema(report_vs_vi_color)
        assert report_vs_vi_color["whiteBalanceNormalized"] is True
        assert report_vs_vi_color["cielabChromaDeltaE"] is not None
        assert report_vs_vi_color["cielabChromaDeltaE"] <= 26.0
        assert report_vs_vi_color["skuMatchVerdict"] in (
            "MATCHED_PURCHASED_SKU",
            "ILLUMINATION_SHIFT_TOLERATED",
        )

        # 3. Direct neutral studio Cream vs studio Cream -> MATCHED_PURCHASED_SKU
        direct_report = analyze_damage_proof_image(
            studio_ref_png,
            sku_code="TV-BLZ-CRM-M",
            reference_sku_image_bytes=studio_ref_png,
        )
        assert direct_report["skuMatchVerdict"] == "MATCHED_PURCHASED_SKU"
        assert direct_report["cielabChromaDeltaE"] is not None
        assert direct_report["cielabChromaDeltaE"] < 3.0

        # 4. Missing reference -> REFERENCE_IMAGE_UNAVAILABLE & cielabChromaDeltaE is None
        no_ref_report = analyze_damage_proof_image(
            warm_claim_jpeg,
            sku_code="TV-BLZ-CRM-M",
        )
        assert no_ref_report["skuMatchVerdict"] == "REFERENCE_IMAGE_UNAVAILABLE"
        assert no_ref_report["cielabChromaDeltaE"] is None

    def test_wrong_sku_color_detection_black_and_crimson_against_cream_chk12(self) -> None:
        """
        CHK-12: Submitting a Jet Black or Crimson Red garment photo (even placed on a bright ivory
        bedsheet or shot closeup) against a Cream Blazer SKU must flag COLOR_OR_GARMENT_MISMATCH.
        """
        studio_cream_ref_png = _rgb_to_png_bytes(
            _make_textured_garment_rgb(
                garment_rgb=(238, 228, 208),
                backdrop_rgb=(246, 245, 241),
                seed=201,
            )
        )

        # 1. Jet Black blazer laid on a bright ivory bedsheet (tests foreground border rejection!)
        black_on_ivory_rgb = _make_textured_garment_rgb(
            garment_rgb=(26, 26, 30),
            backdrop_rgb=(238, 234, 224),
            seed=202,
        )
        black_report = analyze_damage_proof_image(
            _rgb_to_jpeg_bytes(black_on_ivory_rgb, quality=88),
            sku_code="TV-BLZ-CRM-M",
            reference_sku_image_bytes=studio_cream_ref_png,
            reference_color_name="Kem",
        )
        _assert_conforms_to_contract_schema(black_report)
        assert black_report["skuMatchVerdict"] == "COLOR_OR_GARMENT_MISMATCH"
        assert black_report["cielabChromaDeltaE"] is not None
        assert black_report["cielabChromaDeltaE"] > 26.0
        assert any(
            "video" in opt["rationaleVi"].lower() or "tem mác" in opt["rationaleVi"].lower()
            for opt in black_report["recommendedResolutionOptions"]
        )

        # 2. Crimson Red garment closeup (tests Planckian guard preventing red from bleaching to gray!)
        crimson_closeup_rgb = _make_textured_garment_rgb(
            garment_rgb=(188, 30, 40),
            backdrop_rgb=(176, 28, 36),
            seed=203,
        )
        crimson_report = analyze_damage_proof_image(
            _rgb_to_jpeg_bytes(crimson_closeup_rgb, quality=86),
            sku_code="TV-BLZ-CRM-M",
            reference_color_name="Trắng ngà",
        )
        _assert_conforms_to_contract_schema(crimson_report)
        assert crimson_report["skuMatchVerdict"] == "COLOR_OR_GARMENT_MISMATCH"
        assert crimson_report["cielabChromaDeltaE"] is not None
        assert crimson_report["cielabChromaDeltaE"] > 26.0

        # 3. Vietnamese & English fashion color resolver dictionary checks
        assert resolve_reference_color_rgb(reference_color_name="Kem") == (240, 232, 212)
        assert resolve_reference_color_rgb(reference_color_name="Trắng ngà") == (240, 232, 212)
        assert resolve_reference_color_rgb(reference_color_name="Đỏ rượu vang") == (118, 26, 38)
        assert resolve_reference_color_rgb(reference_color_name="Xanh navy") == (28, 42, 78)
        assert resolve_reference_color_rgb(reference_color_name="Đen tuyền") == (28, 28, 30)
        assert resolve_reference_color_rgb(reference_color_hex="#F0E8D4") == (240, 232, 212)

    def test_zalo_messenger_jpeg_q75_immunity_vs_localized_paste_ela_chk13(self) -> None:
        """
        CHK-13 / BN-04:
          - Authentic textured garment photo recompressed at JPEG Q=75 (Zalo/Messenger/Shopee)
            yields 0% false-positive paste alarm (SOCIAL_RECOMPRESSION_TOLERATED / CLEAN).
          - Same Q=75 base photo with a sharp uncompressed/raw high-frequency tear patch pasted
            into the center yields LOCALIZED_SEAM_ANOMALY_HITL_REVIEW (strictly HITL advisory).
        """
        base_garment_rgb = _make_textured_garment_rgb(
            garment_rgb=(228, 216, 196),
            backdrop_rgb=(236, 233, 226),
            width=544,
            height=672,
            seed=301,
        )
        # Include an authentic fabric defect photographed BEFORE social-app Q=75 compression
        authentic_defect_rgb = base_garment_rgb.copy()
        cv2.line(authentic_defect_rgb, (230, 290), (305, 355), (42, 34, 30), 4)

        zalo_q75_bytes = _rgb_to_jpeg_bytes(authentic_defect_rgb, quality=75)
        clean_q75_report = analyze_damage_proof_image(
            zalo_q75_bytes,
            sku_code="TV-SLK-BEI-M",
            reference_color_name="Be",
        )
        _assert_conforms_to_contract_schema(clean_q75_report)
        assert clean_q75_report["elaAdvisoryFlag"] in (
            "CLEAN_CONSISTENT_COMPRESSION",
            "SOCIAL_RECOMPRESSION_TOLERATED",
        )
        assert clean_q75_report["elaAdvisoryFlag"] == "SOCIAL_RECOMPRESSION_TOLERATED"
        assert clean_q75_report["hitlOnlyNoAutoReject"] is True

        # Decode the Q=75 social-compressed image and splice a raw high-frequency tear patch into the center
        with Image.open(io.BytesIO(zalo_q75_bytes)) as q75_pil:
            spliced_rgb = np.asarray(q75_pil.convert("RGB"), dtype=np.uint8).copy()

        rng = np.random.default_rng(909)
        patch_h, patch_w = 76, 76
        foreign_patch = np.clip(
            np.array([206, 192, 174], dtype=np.float32)
            + rng.normal(0.0, 27.0, (patch_h, patch_w, 3)),
            0.0,
            255.0,
        ).astype(np.uint8)
        cv2.line(foreign_patch, (8, 10), (68, 66), (16, 14, 14), 3)
        cv2.line(foreign_patch, (12, 66), (65, 14), (24, 18, 18), 2)

        cy, cx = spliced_rgb.shape[0] // 2, spliced_rgb.shape[1] // 2
        spliced_rgb[
            cy - patch_h // 2 : cy + patch_h // 2,
            cx - patch_w // 2 : cx + patch_w // 2,
        ] = foreign_patch

        pasted_report = analyze_damage_proof_image(
            _rgb_to_png_bytes(spliced_rgb),
            sku_code="TV-SLK-BEI-M",
            reference_color_name="Be",
        )
        _assert_conforms_to_contract_schema(pasted_report)
        assert pasted_report["elaAdvisoryFlag"] == "LOCALIZED_SEAM_ANOMALY_HITL_REVIEW"
        assert pasted_report["localizedElaRatio"] > clean_q75_report["localizedElaRatio"]
        assert pasted_report["hitlOnlyNoAutoReject"] is True
        assert "không tự động từ chối" in (pasted_report["summaryVi"] or "").lower()

    def test_margin_guarded_two_option_hitl_and_zero_cost_leakage_chk14(self) -> None:
        """
        CHK-14:
          - High-margin SKU produces KEEP_ITEM_VOUCHER (isMarginOptimal=True, post-voucher margin >= 15%)
            and EXCHANGE_1_TO_1_QUARANTINE (quarantineDisposition=True).
          - Thin-margin SKU (< 15% headroom) caps KEEP_ITEM_VOUCHER at 0 VND (marginGuardPassed=False)
            and marks EXCHANGE_1_TO_1_QUARANTINE as isMarginOptimal=True.
          - Serialized JSON contains ZERO occurrences of secret `moving_wac_vnd` numbers or `wac`/`cogs` keys.
        """
        garment_jpeg = _rgb_to_jpeg_bytes(
            _make_textured_garment_rgb(garment_rgb=(238, 228, 208), seed=401),
            quality=85,
        )

        # 1. High-margin SKU: unit_price = 1,250,000 VND, secret WAC = 437,891 VND
        secret_high_margin_wac = 437_891
        high_margin_report = analyze_damage_proof_image(
            garment_jpeg,
            sku_code="TV-DRESS-CRM-M",
            reference_color_name="Kem",
            unit_price_vnd=1_250_000,
            moving_wac_vnd=secret_high_margin_wac,
            two_way_return_ship_vnd=60_000,
            min_protected_margin_pct=15.0,
        )
        _assert_conforms_to_contract_schema(high_margin_report)
        assert high_margin_report["marginGuardPassed"] is True
        opts_high = {
            opt["optionCode"]: opt for opt in high_margin_report["recommendedResolutionOptions"]
        }
        assert set(opts_high.keys()) == {"KEEP_ITEM_VOUCHER", "EXCHANGE_1_TO_1_QUARANTINE"}

        keep_opt = opts_high["KEEP_ITEM_VOUCHER"]
        exch_opt = opts_high["EXCHANGE_1_TO_1_QUARANTINE"]
        assert keep_opt["isMarginOptimal"] is True
        assert keep_opt["voucherAmountVnd"] is not None and keep_opt["voucherAmountVnd"] >= 60_000
        # Verify post-voucher gross margin strictly >= 15%
        post_voucher_margin_pct = (
            (1_250_000 - keep_opt["voucherAmountVnd"] - secret_high_margin_wac) / 1_250_000
        ) * 100.0
        assert post_voucher_margin_pct >= 15.0
        assert exch_opt["quarantineDisposition"] is True
        assert exch_opt["isMarginOptimal"] is False

        # 2. Thin-margin SKU: unit_price = 500,000 VND, secret WAC = 418,763 VND (16.25% base margin)
        secret_thin_margin_wac = 418_763
        thin_margin_report = analyze_damage_proof_image(
            garment_jpeg,
            sku_code="TV-TEE-CRM-S",
            reference_color_name="Kem",
            unit_price_vnd=500_000,
            moving_wac_vnd=secret_thin_margin_wac,
            two_way_return_ship_vnd=60_000,
            min_protected_margin_pct=15.0,
        )
        _assert_conforms_to_contract_schema(thin_margin_report)
        assert thin_margin_report["marginGuardPassed"] is False
        opts_thin = {
            opt["optionCode"]: opt for opt in thin_margin_report["recommendedResolutionOptions"]
        }
        assert opts_thin["KEEP_ITEM_VOUCHER"]["voucherAmountVnd"] == 0
        assert opts_thin["KEEP_ITEM_VOUCHER"]["isMarginOptimal"] is False
        assert opts_thin["EXCHANGE_1_TO_1_QUARANTINE"]["isMarginOptimal"] is True
        assert opts_thin["EXCHANGE_1_TO_1_QUARANTINE"]["quarantineDisposition"] is True

        # 3. Strict Layer-5 Zero-Cost-Leakage Audit across serialized JSON
        for secret_val, report_obj in (
            (secret_high_margin_wac, high_margin_report),
            (secret_thin_margin_wac, thin_margin_report),
        ):
            serialized = json.dumps(report_obj, ensure_ascii=False)
            serialized_lower = serialized.lower()
            assert str(secret_val) not in serialized
            assert f"{secret_val:,}" not in serialized
            assert f"{secret_val:,}".replace(",", ".") not in serialized
            for forbidden_token in (
                "wac",
                "cogs",
                "costprice",
                "cost_price",
                "unitcost",
                "unit_cost",
                "giá vốn",
                "gia von",
            ):
                assert forbidden_token not in serialized_lower

    def test_fastapi_endpoint_auth_validation_zero_cost_leak_and_semaphore_concurrency_bn03(
        self,
        tmp_path: Path,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        """
        BN-03 & CHK-12..14 HTTP Integration:
          - Rejects missing / wrong internal secret with 403 FORBIDDEN.
          - Rejects invalid magic bytes / >5MB payload with 400.
          - Succeeds 200 OK across 4 concurrent requests strictly capped at <= 2 active CPU threads
            by `_get_cpu_forensics_semaphore()` (`CPU_FORENSICS_MAX_CONCURRENCY == 2`).
          - Strips 100% of `moving_wac_vnd` from HTTP JSON output (`extra='forbid'`).
        """
        assert forensics_internal.CPU_FORENSICS_MAX_CONCURRENCY == 2

        secret = "test-stage-u3-damage-proof-secret-2026"
        settings = Settings(
            _env_file=None,
            internal_service_secret=secret,
            tryon_enable_background_purge=False,
            tryon_tmp_dir=str(tmp_path / "tmp"),
            gradio_temp_dir=str(tmp_path / "gradio-tmp"),
            tryon_models_dir=str(tmp_path / "models"),
        )
        app = create_app(settings=settings)

        studio_cream_rgb = _make_textured_garment_rgb(
            garment_rgb=(238, 228, 208),
            backdrop_rgb=(245, 243, 239),
            seed=501,
        )
        warm_claim_rgb = np.clip(
            studio_cream_rgb.astype(np.float32) * np.array([1.25, 1.02, 0.62], dtype=np.float32),
            0.0,
            255.0,
        ).round().astype(np.uint8)
        claim_b64 = base64.b64encode(_rgb_to_jpeg_bytes(warm_claim_rgb, quality=84)).decode("ascii")
        ref_b64 = base64.b64encode(_rgb_to_png_bytes(studio_cream_rgb)).decode("ascii")

        with TestClient(app) as client:
            # 1. Missing secret -> 403
            unauth = client.post(
                "/internal/forensics/analyze-damage-proof",
                json={"file_base64": claim_b64},
            )
            assert unauth.status_code == 403
            assert unauth.json()["code"] == "FORBIDDEN"

            # 2. Wrong secret -> 403
            wrong_sec = client.post(
                "/internal/forensics/analyze-damage-proof",
                headers={"x-internal-secret": "invalid-secret"},
                json={"file_base64": claim_b64},
            )
            assert wrong_sec.status_code == 403

            # 3. Invalid magic bytes -> 400
            bad_magic = client.post(
                "/internal/forensics/analyze-damage-proof",
                headers={"x-internal-secret": secret},
                json={
                    "file_base64": base64.b64encode(b"not-an-image-payload").decode("ascii"),
                },
            )
            assert bad_magic.status_code == 400
            assert bad_magic.json()["code"] == "INVALID_IMAGE_MAGIC_BYTES"

        # 4. 4 concurrent HTTP requests under Semaphore(2) with secret WAC passed in request body
        lock = threading.Lock()
        tracker = {"active": 0, "max_active": 0, "calls": 0}
        real_analyze = dpf.analyze_damage_proof_image

        def instrumented_analyze(*args: Any, **kwargs: Any) -> dict[str, Any]:
            with lock:
                tracker["active"] += 1
                tracker["calls"] += 1
                if tracker["active"] > tracker["max_active"]:
                    tracker["max_active"] = tracker["active"]
            try:
                time.sleep(0.05)
                return real_analyze(*args, **kwargs)
            finally:
                with lock:
                    tracker["active"] -= 1

        monkeypatch.setattr(forensics_internal, "analyze_damage_proof_image", instrumented_analyze)

        secret_wac_input = 512_947
        bff_payload = {
            "file_base64": f"data:image/jpeg;base64,{claim_b64}",
            "file_name": "tiktok-damage-01.jpg",
            "mime_type": "image/jpeg",
            "order_code": "TTS-577890123456789012",
            "sku_code": "TV-BLZ-CRM-M",
            "reference_color_name": "Kem Ngọc Trai",
            "reference_sku_image_base64": ref_b64,
            "unit_price_vnd": 1_390_000,
            "moving_wac_vnd": secret_wac_input,
        }

        async def _run_4_concurrent() -> list[httpx.Response]:
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as async_client:
                return list(
                    await asyncio.gather(
                        *(
                            async_client.post(
                                "/internal/forensics/analyze-damage-proof",
                                headers={"X-Internal-Service-Secret": secret},
                                json=bff_payload,
                            )
                            for _ in range(4)
                        )
                    )
                )

        responses = asyncio.run(_run_4_concurrent())
        assert len(responses) == 4
        assert tracker["calls"] == 4
        assert 1 <= tracker["max_active"] <= forensics_internal.CPU_FORENSICS_MAX_CONCURRENCY

        for resp in responses:
            assert resp.status_code == 200
            raw_text = resp.text
            assert str(secret_wac_input) not in raw_text
            assert "wac" not in raw_text.lower()
            assert "cogs" not in raw_text.lower()

            envelope = resp.json()
            assert envelope["success"] is True
            assert envelope["error"] is None
            data = envelope["data"]
            _assert_conforms_to_contract_schema(data)
            assert data["whiteBalanceNormalized"] is True
            assert data["matchedSkuCode"] == "TV-BLZ-CRM-M"
            assert data["skuMatchVerdict"] in (
                "MATCHED_PURCHASED_SKU",
                "ILLUMINATION_SHIFT_TOLERATED",
            )
            assert data["elaAdvisoryFlag"] in (
                "CLEAN_CONSISTENT_COMPRESSION",
                "SOCIAL_RECOMPRESSION_TOLERATED",
            )

    def test_safety_limits_and_exif_orientation_transpose(self) -> None:
        """Step A: Rejects >5 MB payloads and cleanly uprights EXIF-rotated phone photos."""
        oversized = b"\x89PNG\r\n\x1a\n" + (b"\x00" * (MAX_DAMAGE_PROOF_BYTES + 32))
        with pytest.raises(DamageProofValidationError) as exc_big:
            analyze_damage_proof_image(oversized)
        assert exc_big.value.code == "FILE_TOO_LARGE"

        # EXIF Orientation = 6 (90 deg CW camera rotation)
        garment_rgb = _make_textured_garment_rgb(
            garment_rgb=(28, 42, 78),
            backdrop_rgb=(240, 240, 240),
            width=400,
            height=560,
            seed=601,
        )
        exif = Image.Exif()
        exif[274] = 6  # Orientation tag
        rotated_jpeg = _rgb_to_jpeg_bytes(garment_rgb, quality=88, exif_bytes=exif.tobytes())

        navy_report = analyze_damage_proof_image(
            rotated_jpeg,
            sku_code="TV-COAT-NVY-L",
            reference_color_name="Xanh navy",
        )
        _assert_conforms_to_contract_schema(navy_report)
        assert navy_report["skuMatchVerdict"] in (
            "MATCHED_PURCHASED_SKU",
            "ILLUMINATION_SHIFT_TOLERATED",
        )
        assert navy_report["cielabChromaDeltaE"] is not None
        assert navy_report["cielabChromaDeltaE"] <= 26.0

        # Ensure helper direct functions also work cleanly
        wb_out, _, _ = apply_shades_of_gray_white_balance(garment_rgb, power=6)
        assert wb_out.shape == garment_rgb.shape
        ela_ratio, ela_flag = evaluate_localized_high_pass_seam_ela(garment_rgb, detected_mime="image/png")
        assert ela_ratio >= 0.0
        assert ela_flag == "CLEAN_CONSISTENT_COMPRESSION"
        opts, guard_ok = calculate_margin_guarded_hitl_resolutions(
            unit_price_vnd=None,
            moving_wac_vnd=None,
            sku_match_verdict="REFERENCE_IMAGE_UNAVAILABLE",
            ela_advisory_flag="CLEAN_CONSISTENT_COMPRESSION",
        )
        assert guard_ok is True
        assert len(opts) == 2
