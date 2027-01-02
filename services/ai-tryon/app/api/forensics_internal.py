from __future__ import annotations

import asyncio
import base64
import logging
import re
from pathlib import Path
from typing import Any, Literal

from fastapi import APIRouter, Query, Request, Response, status
from fastapi.responses import JSONResponse
from pydantic import AliasChoices, BaseModel, ConfigDict, Field

from app.api.tryon_v1 import (
    TryOnApiError,
    _decode_image_data_url,
    _has_verified_internal_secret,
    build_api_response,
)
from app.config import REPO_ROOT, Settings, get_settings
from app.services.damage_proof_forensics import (
    DEFAULT_MIN_PROTECTED_MARGIN_PCT,
    DEFAULT_TWO_WAY_RETURN_SHIP_VND,
    MAX_DAMAGE_PROOF_BYTES,
    DamageProofElaAdvisoryFlagLiteral,
    DamageProofResolutionOptionCodeLiteral,
    DamageProofSkuMatchVerdictLiteral,
    DamageProofValidationError,
    analyze_damage_proof_image,
)
from app.services.receipt_forensics import (
    MAX_RECEIPT_BYTES,
    ReceiptValidationError,
    analyze_receipt_image,
    analyze_receipt_image_async,
    get_forensics_cpu_semaphore,
)

logger = logging.getLogger("atelier.ai_tryon.forensics_internal")

forensics_router = APIRouter(prefix="/internal/forensics", tags=["internal-forensics"])

RECEIPT_OBJECT_KEY_RE = re.compile(
    r"^chat-receipts/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+\.png$"
)
ORIGINAL_PROOF_OBJECT_KEY_RE = re.compile(
    r"^chat-proofs/original/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+\.(webp|png)$"
)

CPU_FORENSICS_MAX_CONCURRENCY: int = get_settings().forensics_cpu_max_concurrency
_CPU_FORENSICS_SEMAPHORE: asyncio.Semaphore = get_forensics_cpu_semaphore(
    CPU_FORENSICS_MAX_CONCURRENCY
)


def _get_cpu_forensics_semaphore(max_concurrency: int | None = None) -> asyncio.Semaphore:
    """
    Return the event-loop-safe `asyncio.Semaphore` guarding CPU forensics/OCR worker threads,
    bounded by `FORENSICS_CPU_MAX_CONCURRENCY` (default `2`, min `1`, max `8`).
    """
    global _CPU_FORENSICS_SEMAPHORE
    semaphore = get_forensics_cpu_semaphore(max_concurrency)
    _CPU_FORENSICS_SEMAPHORE = semaphore
    return semaphore


class ReceiptSemanticExtractionPayload(BaseModel):
    """PII-safe semantic Vietnamese receipt extraction matching `@atelier/contracts` `ReceiptSemanticExtractionSchema`."""

    model_config = ConfigDict(populate_by_name=True, extra="forbid")

    isFinancialReceipt: bool
    documentClass: Literal[
        "BANK_TRANSFER_RECEIPT",
        "EWALLET_RECEIPT",
        "NON_RECEIPT_IMAGE",
        "AMBIGUOUS_DOCUMENT",
        "DAMAGE_PHOTO",
    ]
    receiptConfidence: float = Field(..., ge=0.0, le=1.0)
    semanticSignals: list[str] = Field(default_factory=list)
    extractedAmountVnd: int | None = Field(default=None, ge=0)
    amountRawText: str | None = Field(default=None, max_length=64)
    currency: Literal["VND", "UNKNOWN"] = "UNKNOWN"
    extractedOrderCode: str | None = Field(default=None, max_length=64)
    transactionRef: str | None = Field(default=None, max_length=64)
    bankOrWalletName: str | None = Field(default=None, max_length=64)
    receiverNameHint: str | None = Field(default=None, max_length=120)
    receiverAccountLast4: str | None = Field(default=None, pattern=r"^\d{4}$")
    transactionTimestampText: str | None = Field(default=None, max_length=64)
    missingRequiredFields: list[
        Literal["FINANCIAL_LAYOUT", "AMOUNT", "TRANSACTION_STATUS", "ORDER_OR_TX_REF"]
    ] = Field(default_factory=list)


class ExtractedPurchaseReferencesPayload(BaseModel):
    """PII-safe purchase reference payload matching `@atelier/contracts` `ExtractedPurchaseReferencesSchema`."""

    model_config = ConfigDict(populate_by_name=True, extra="forbid")

    orderCodes: list[str] = Field(default_factory=list)
    compactOrderCodes: list[str] = Field(default_factory=list)
    receiptNumbers: list[str] = Field(default_factory=list)
    compactReceiptNumbers: list[str] = Field(default_factory=list)
    einvoiceNumbers: list[str] = Field(default_factory=list)
    compactEinvoiceNumbers: list[str] = Field(default_factory=list)
    receiptVerifyTokens: list[str] = Field(default_factory=list)
    verificationShortCodes: list[str] = Field(default_factory=list)
    transferContentSnippet: str | None = Field(default=None, max_length=240)
    extractedAmountVnd: int | None = Field(default=None, ge=0)


class ReceiptForensicsRequestBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    file_base64: str = Field(
        ...,
        validation_alias=AliasChoices("fileBase64", "file_base64"),
        min_length=4,
    )
    file_name: str | None = Field(
        default=None,
        validation_alias=AliasChoices("fileName", "file_name"),
        max_length=255,
    )
    mime_type: str | None = Field(
        default=None,
        validation_alias=AliasChoices("mimeType", "mime_type"),
        max_length=128,
    )
    attachment_type: Literal["AUTO", "BANK_RECEIPT", "DAMAGE_PROOF"] = Field(
        default="AUTO",
        validation_alias=AliasChoices("attachmentType", "attachment_type"),
    )
    store_object_key: str | None = Field(
        default=None,
        validation_alias=AliasChoices("storeObjectKey", "store_object_key"),
        max_length=255,
    )
    store_original_object_key: str | None = Field(
        default=None,
        validation_alias=AliasChoices("storeOriginalObjectKey", "store_original_object_key"),
        max_length=255,
    )


class DamageProofResolutionOptionPayload(BaseModel):
    """HITL resolution option matching `@atelier/contracts` `DamageProofResolutionOptionSchema` (0 cost fields)."""

    model_config = ConfigDict(populate_by_name=True, extra="forbid")

    optionCode: DamageProofResolutionOptionCodeLiteral
    labelVi: str = Field(..., min_length=1, max_length=200)
    rationaleVi: str = Field(..., min_length=1, max_length=600)
    voucherAmountVnd: int | None = Field(default=None, ge=0)
    estimatedTwoWayShippingVnd: int | None = Field(default=None, ge=0)
    quarantineDisposition: bool = False
    isMarginOptimal: bool = False
    hitlApprovalRequired: Literal[True] = True


class DamageProofForensicsReportPayload(BaseModel):
    """
    Damage-proof forensics report matching `@atelier/contracts` `DamageProofForensicsReportSchema` 1:1,
    enforcing `extra='forbid'` so internal Layer-5 `moving_wac_vnd` / `cogs` can NEVER leak into JSON.
    """

    model_config = ConfigDict(populate_by_name=True, extra="forbid")

    whiteBalanceNormalized: bool
    matchedSkuCode: str | None = Field(default=None, max_length=64)
    cielabChromaDeltaE: float | None = Field(default=None, ge=0.0)
    skuMatchVerdict: DamageProofSkuMatchVerdictLiteral
    localizedElaRatio: float = Field(..., ge=0.0)
    elaAdvisoryFlag: DamageProofElaAdvisoryFlagLiteral
    recommendedResolutionOptions: list[DamageProofResolutionOptionPayload] = Field(
        default_factory=list,
        max_length=5,
    )
    hitlOnlyNoAutoReject: Literal[True] = True
    summaryVi: str | None = Field(default=None, max_length=1000)
    processingLatencyMs: float = Field(..., ge=0.0)
    analyzedAt: str = Field(..., min_length=1)
    phashHex: str = Field(..., pattern=r"^[0-9a-f]{16}$")
    marginGuardPassed: bool = True
    exifSuspicious: bool = False
    exifFlags: list[str] = Field(default_factory=list)
    mimeType: str = Field(..., min_length=1, max_length=64)
    byteSize: int = Field(..., ge=0)


class DamageProofForensicsRequestBody(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")

    file_base64: str = Field(
        ...,
        validation_alias=AliasChoices(
            "fileBase64",
            "file_base64",
            "imageDataUrl",
            "image_base64",
        ),
        min_length=4,
    )
    file_name: str | None = Field(
        default=None,
        validation_alias=AliasChoices("fileName", "file_name"),
        max_length=255,
    )
    mime_type: str | None = Field(
        default=None,
        validation_alias=AliasChoices("mimeType", "mime_type"),
        max_length=128,
    )
    order_code: str | None = Field(
        default=None,
        validation_alias=AliasChoices("orderCode", "order_code"),
        max_length=64,
    )
    sku_code: str | None = Field(
        default=None,
        validation_alias=AliasChoices(
            "skuCode",
            "sku_code",
            "matchedSkuCode",
            "matched_sku_code",
        ),
        max_length=64,
    )
    reference_color_name: str | None = Field(
        default=None,
        validation_alias=AliasChoices(
            "referenceColorName",
            "reference_color_name",
            "colorName",
            "color_name",
        ),
        max_length=120,
    )
    reference_color_rgb: list[int] | None = Field(
        default=None,
        validation_alias=AliasChoices(
            "referenceColorRgb",
            "reference_color_rgb",
            "colorRgb",
            "color_rgb",
        ),
        min_length=3,
        max_length=3,
    )
    reference_color_hex: str | None = Field(
        default=None,
        validation_alias=AliasChoices(
            "referenceColorHex",
            "reference_color_hex",
            "colorHex",
            "color_hex",
        ),
        max_length=16,
    )
    reference_sku_image_base64: str | None = Field(
        default=None,
        validation_alias=AliasChoices(
            "referenceSkuImageBase64",
            "reference_sku_image_base64",
            "referenceImageBase64",
            "reference_image_base64",
        ),
    )
    unit_price_vnd: int | None = Field(
        default=None,
        validation_alias=AliasChoices(
            "unitPriceVnd",
            "unit_price_vnd",
            "priceVnd",
            "price_vnd",
        ),
        ge=0,
    )
    moving_wac_vnd: int | None = Field(
        default=None,
        validation_alias=AliasChoices(
            "movingWacVnd",
            "moving_wac_vnd",
            "wacVnd",
            "wac_vnd",
            "cogsVnd",
            "cogs_vnd",
        ),
        ge=0,
    )
    two_way_return_ship_vnd: int = Field(
        default=DEFAULT_TWO_WAY_RETURN_SHIP_VND,
        validation_alias=AliasChoices(
            "twoWayReturnShipVnd",
            "two_way_return_ship_vnd",
            "estimatedTwoWayShippingVnd",
        ),
        ge=0,
    )
    min_protected_margin_pct: float = Field(
        default=DEFAULT_MIN_PROTECTED_MARGIN_PCT,
        validation_alias=AliasChoices(
            "minProtectedMarginPct",
            "min_protected_margin_pct",
        ),
        ge=0.0,
        le=95.0,
    )


def _assert_valid_receipt_object_key(raw_key: str) -> str:
    cleaned = (raw_key or "").strip()
    if (
        not cleaned
        or ".." in cleaned
        or "\\" in cleaned
        or not RECEIPT_OBJECT_KEY_RE.fullmatch(cleaned)
    ):
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message=(
                "Invalid receipt object key: must match "
                "'^chat-receipts/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+\\.png$' without path traversal."
            ),
        )
    return cleaned


def _assert_valid_original_proof_object_key(raw_key: str) -> str:
    cleaned = (raw_key or "").strip()
    if (
        not cleaned
        or ".." in cleaned
        or "\\" in cleaned
        or not ORIGINAL_PROOF_OBJECT_KEY_RE.fullmatch(cleaned)
    ):
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message=(
                "Invalid original proof object key: must match "
                "'^chat-proofs/original/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+\\.(webp|png)$' without path traversal."
            ),
        )
    return cleaned


def _resolve_local_fallback_path(request: Request, private_bucket: str, key: str) -> Path:
    base_root = getattr(request.app.state, "local_minio_dir", None)
    root_path = Path(base_root).resolve() if base_root else (REPO_ROOT / ".local-minio").resolve()
    bucket_dir = (root_path / private_bucket).resolve()
    target = (bucket_dir / key).resolve()
    if not target.is_relative_to(bucket_dir):
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code="VALIDATION_ERROR",
            message="Path traversal rejected for receipt object key.",
        )
    return target


async def _store_private_receipt_object(
    request: Request,
    *,
    key: str,
    data: bytes,
    private_bucket: str,
    content_type: str = "image/png",
) -> None:
    minio: Any = getattr(request.app.state, "minio", None)
    stored_minio = False
    if minio is not None:
        try:
            await minio.put_object_bytes(
                key=key,
                data=data,
                content_type=content_type,
                bucket=private_bucket,
            )
            stored_minio = True
        except Exception as exc:
            logger.warning(
                "MinIO put_object_bytes unavailable for %s/%s (%s); using local fallback.",
                private_bucket,
                key,
                exc.__class__.__name__,
            )

    if not stored_minio:
        fallback_path = _resolve_local_fallback_path(request, private_bucket, key)
        fallback_path.parent.mkdir(parents=True, exist_ok=True)
        await asyncio.to_thread(fallback_path.write_bytes, data)


async def _read_private_receipt_object(
    request: Request,
    *,
    key: str,
    private_bucket: str,
) -> bytes | None:
    minio: Any = getattr(request.app.state, "minio", None)
    if minio is not None:
        try:
            data = await minio.get_object_bytes(key=key, bucket=private_bucket)
            if data is not None:
                return data
        except Exception as exc:
            logger.warning(
                "MinIO get_object_bytes failed for %s/%s (%s); checking local fallback.",
                private_bucket,
                key,
                exc.__class__.__name__,
            )

    fallback_path = _resolve_local_fallback_path(request, private_bucket, key)
    if fallback_path.is_file():
        return await asyncio.to_thread(fallback_path.read_bytes)
    return None


async def _delete_private_receipt_object(
    request: Request,
    *,
    key: str,
    private_bucket: str,
) -> bool:
    deleted = False
    minio: Any = getattr(request.app.state, "minio", None)
    if minio is not None:
        try:
            if await minio.delete_object(key=key, bucket=private_bucket):
                deleted = True
        except Exception as exc:
            logger.warning(
                "MinIO delete_object failed for %s/%s (%s).",
                private_bucket,
                key,
                exc.__class__.__name__,
            )

    fallback_path = _resolve_local_fallback_path(request, private_bucket, key)
    if fallback_path.is_file():
        try:
            await asyncio.to_thread(fallback_path.unlink, missing_ok=True)
            deleted = True
        except Exception as exc:
            logger.warning("Local fallback receipt delete failed for %s: %s", fallback_path, exc)

    return deleted


@forensics_router.post("/receipt")
async def analyze_receipt_internal(
    request: Request,
    body: ReceiptForensicsRequestBody,
) -> JSONResponse:
    """
    CPU-only internal receipt forensics & Solid Black PII masking endpoint (0 MB GPU VRAM).
    Protected by constant-time `x-internal-secret` / `X-Internal-Service-Secret` verification.
    Optionally persists the clean masked PNG to private MinIO bucket (`atelier-private-tryon`)
    with graceful local filesystem fallback when `storeObjectKey` is provided.
    """
    settings: Settings = getattr(request.app.state, "settings", None) or get_settings()
    if not _has_verified_internal_secret(request, settings):
        raise TryOnApiError(
            status_code=status.HTTP_403_FORBIDDEN,
            code="FORBIDDEN",
            message="Invalid or missing x-internal-secret header.",
        )

    validated_store_key: str | None = None
    if body.store_object_key is not None and body.store_object_key.strip():
        validated_store_key = _assert_valid_receipt_object_key(body.store_object_key)

    validated_original_key: str | None = None
    if body.store_original_object_key is not None and body.store_original_object_key.strip():
        validated_original_key = _assert_valid_original_proof_object_key(
            body.store_original_object_key
        )
    original_format: Literal["webp", "png"] = (
        "png"
        if validated_original_key is not None and validated_original_key.lower().endswith(".png")
        else "webp"
    )

    raw_bytes = _decode_image_data_url(
        body.file_base64,
        max_bytes=MAX_RECEIPT_BYTES,
    )

    injected_ocr_runner = getattr(request.app.state, "receipt_ocr_runner", None)

    try:
        result = await analyze_receipt_image_async(
            raw_bytes,
            attachment_type=body.attachment_type,
            models_dir=settings.tryon_models_dir,
            ocr_runner=injected_ocr_runner,
            include_original_clean=validated_original_key is not None,
            original_format=original_format,
            max_concurrency=settings.forensics_cpu_max_concurrency,
        )
    except ReceiptValidationError as exc:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code=exc.code,
            message=exc.message,
        ) from exc

    original_clean_b64 = result.pop("originalCleanBase64", None)
    original_clean_mime = result.pop("originalCleanMimeType", None)
    result.pop("originalCleanByteSize", None)

    validated_extraction = ReceiptSemanticExtractionPayload.model_validate(
        result.get("receiptExtraction") or {}
    )
    extraction_dict = validated_extraction.model_dump(mode="json")
    result["receiptExtraction"] = extraction_dict
    result["extractedAmountVnd"] = extraction_dict["extractedAmountVnd"]
    result["extractedOrderCode"] = extraction_dict["extractedOrderCode"]
    result["extractedTxRef"] = extraction_dict["transactionRef"]

    validated_refs = ExtractedPurchaseReferencesPayload.model_validate(
        result.get("extractedReferences") or {}
    )
    result["extractedReferences"] = validated_refs.model_dump(mode="json")

    minio = getattr(request.app.state, "minio", None)
    if validated_store_key is not None:
        private_bucket = getattr(minio, "private_bucket", None) or settings.minio_bucket_private_tryon
        masked_png_bytes = base64.b64decode(result["maskedImageBase64"])
        await _store_private_receipt_object(
            request,
            key=validated_store_key,
            data=masked_png_bytes,
            private_bucket=private_bucket,
            content_type="image/png",
        )
        result["minioBucket"] = private_bucket
        result["minioObjectKey"] = validated_store_key

    # Dual-Tier Storage Rule:
    #   - PAYMENT_OR_RECEIPT_PROOF + storeOriginalObjectKey -> persist EXIF-clean unredacted original
    #     into private bucket `atelier-documents` (SUPER_ADMIN only).
    #   - SENSITIVE_ID_CARD (or any non-receipt category) -> FORCE `originalPrivateObjectKey = None`
    #     and NEVER write anything to `atelier-documents`!
    result["originalPrivateBucket"] = None
    result["originalPrivateObjectKey"] = None
    if (
        result.get("imageCategory") == "PAYMENT_OR_RECEIPT_PROOF"
        and validated_original_key is not None
        and isinstance(original_clean_b64, str)
        and original_clean_b64
    ):
        documents_bucket = (
            getattr(minio, "documents_bucket", None) or settings.minio_bucket_documents
        )
        original_clean_bytes = base64.b64decode(original_clean_b64)
        await _store_private_receipt_object(
            request,
            key=validated_original_key,
            data=original_clean_bytes,
            private_bucket=documents_bucket,
            content_type=original_clean_mime or (
                "image/png" if original_format == "png" else "image/webp"
            ),
        )
        result["originalPrivateBucket"] = documents_bucket
        result["originalPrivateObjectKey"] = validated_original_key

    return build_api_response(result, request=request)


@forensics_router.get("/receipt-object")
async def get_receipt_object_internal(
    request: Request,
    key: str = Query(..., min_length=1, max_length=255),
) -> Response:
    """Read a private Solid-Masked receipt PNG by validated key (requires internal secret)."""
    settings: Settings = getattr(request.app.state, "settings", None) or get_settings()
    if not _has_verified_internal_secret(request, settings):
        raise TryOnApiError(
            status_code=status.HTTP_403_FORBIDDEN,
            code="FORBIDDEN",
            message="Invalid or missing x-internal-secret header.",
        )

    validated_key = _assert_valid_receipt_object_key(key)
    minio = getattr(request.app.state, "minio", None)
    private_bucket = getattr(minio, "private_bucket", None) or settings.minio_bucket_private_tryon

    data = await _read_private_receipt_object(
        request,
        key=validated_key,
        private_bucket=private_bucket,
    )
    if data is None:
        raise TryOnApiError(
            status_code=status.HTTP_404_NOT_FOUND,
            code="NOT_FOUND",
            message="Receipt object not found.",
        )

    return Response(
        content=data,
        media_type="image/png",
        headers={
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )


@forensics_router.delete("/receipt-object")
async def delete_receipt_object_internal(
    request: Request,
    key: str = Query(..., min_length=1, max_length=255),
) -> JSONResponse:
    """Delete a private Solid-Masked receipt PNG from MinIO + local fallback (crypto-shred purge)."""
    settings: Settings = getattr(request.app.state, "settings", None) or get_settings()
    if not _has_verified_internal_secret(request, settings):
        raise TryOnApiError(
            status_code=status.HTTP_403_FORBIDDEN,
            code="FORBIDDEN",
            message="Invalid or missing x-internal-secret header.",
        )

    validated_key = _assert_valid_receipt_object_key(key)
    minio = getattr(request.app.state, "minio", None)
    private_bucket = getattr(minio, "private_bucket", None) or settings.minio_bucket_private_tryon

    deleted = await _delete_private_receipt_object(
        request,
        key=validated_key,
        private_bucket=private_bucket,
    )
    return build_api_response({"deleted": deleted, "key": validated_key}, request=request)


@forensics_router.get("/original-proof-object")
async def get_original_proof_object_internal(
    request: Request,
    key: str = Query(..., min_length=1, max_length=255),
) -> Response:
    """
    Read a private EXIF-clean unredacted order proof (`.webp` / `.png`) from `atelier-documents`
    (requires internal secret; BFF enforces `Role.SUPER_ADMIN` + `ADMIN_VIEW_UNREDACTED_ORDER_PROOF` audit log).
    """
    settings: Settings = getattr(request.app.state, "settings", None) or get_settings()
    if not _has_verified_internal_secret(request, settings):
        raise TryOnApiError(
            status_code=status.HTTP_403_FORBIDDEN,
            code="FORBIDDEN",
            message="Invalid or missing x-internal-secret header.",
        )

    validated_key = _assert_valid_original_proof_object_key(key)
    minio = getattr(request.app.state, "minio", None)
    documents_bucket = (
        getattr(minio, "documents_bucket", None) or settings.minio_bucket_documents
    )

    data = await _read_private_receipt_object(
        request,
        key=validated_key,
        private_bucket=documents_bucket,
    )
    if data is None:
        raise TryOnApiError(
            status_code=status.HTTP_404_NOT_FOUND,
            code="NOT_FOUND",
            message="Original proof object not found.",
        )

    media_type = "image/png" if validated_key.lower().endswith(".png") else "image/webp"
    return Response(
        content=data,
        media_type=media_type,
        headers={
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )


@forensics_router.delete("/original-proof-object")
async def delete_original_proof_object_internal(
    request: Request,
    key: str = Query(..., min_length=1, max_length=255),
) -> JSONResponse:
    """Delete a private unredacted order proof from `atelier-documents` + local fallback (crypto-shred purge)."""
    settings: Settings = getattr(request.app.state, "settings", None) or get_settings()
    if not _has_verified_internal_secret(request, settings):
        raise TryOnApiError(
            status_code=status.HTTP_403_FORBIDDEN,
            code="FORBIDDEN",
            message="Invalid or missing x-internal-secret header.",
        )

    validated_key = _assert_valid_original_proof_object_key(key)
    minio = getattr(request.app.state, "minio", None)
    documents_bucket = (
        getattr(minio, "documents_bucket", None) or settings.minio_bucket_documents
    )

    deleted = await _delete_private_receipt_object(
        request,
        key=validated_key,
        private_bucket=documents_bucket,
    )
    return build_api_response(
        {"deleted": deleted, "key": validated_key, "bucket": documents_bucket},
        request=request,
    )


@forensics_router.post("/analyze-damage-proof")
async def analyze_damage_proof_internal(
    request: Request,
    body: DamageProofForensicsRequestBody,
) -> JSONResponse:
    """
    100% CPU Fashion `DAMAGE_PROOF` Visual Forensics endpoint (`0 MB GPU VRAM`):
      - Shades-of-Gray (`p=6`) Color Constancy + Foreground Garment Mask + `CIELAB Chroma Delta-E` (`CHK-12`).
      - Social-app-safe `Localized High-Pass Seam ELA` (`CHK-13`, strictly HITL advisory).
      - Margin-Guarded Two-Option HITL Resolution Engine (`CHK-14`, `0%` Layer-5 WAC/COGS leakage).
    Protected by constant-time internal secret verification and `_get_cpu_forensics_semaphore()` (`Semaphore(2)`).
    """
    settings: Settings = getattr(request.app.state, "settings", None) or get_settings()
    if not _has_verified_internal_secret(request, settings):
        raise TryOnApiError(
            status_code=status.HTTP_403_FORBIDDEN,
            code="FORBIDDEN",
            message="Invalid or missing x-internal-secret header.",
        )

    raw_bytes = _decode_image_data_url(
        body.file_base64,
        max_bytes=MAX_DAMAGE_PROOF_BYTES,
    )

    reference_sku_bytes: bytes | None = None
    if body.reference_sku_image_base64 and body.reference_sku_image_base64.strip():
        try:
            reference_sku_bytes = _decode_image_data_url(
                body.reference_sku_image_base64,
                max_bytes=MAX_DAMAGE_PROOF_BYTES,
            )
        except TryOnApiError:
            logger.warning("Ignoring malformed optional reference_sku_image_base64 on damage-proof request.")
            reference_sku_bytes = None

    try:
        async with _get_cpu_forensics_semaphore(settings.forensics_cpu_max_concurrency):
            raw_report = await asyncio.to_thread(
                analyze_damage_proof_image,
                raw_bytes,
                sku_code=body.sku_code,
                order_code=body.order_code,
                reference_sku_image_bytes=reference_sku_bytes,
                reference_color_rgb=body.reference_color_rgb,
                reference_color_name=body.reference_color_name,
                reference_color_hex=body.reference_color_hex,
                unit_price_vnd=body.unit_price_vnd,
                moving_wac_vnd=body.moving_wac_vnd,
                two_way_return_ship_vnd=body.two_way_return_ship_vnd,
                min_protected_margin_pct=body.min_protected_margin_pct,
            )
    except (DamageProofValidationError, ReceiptValidationError) as exc:
        raise TryOnApiError(
            status_code=status.HTTP_400_BAD_REQUEST,
            code=exc.code,
            message=exc.message,
        ) from exc

    validated_payload = DamageProofForensicsReportPayload.model_validate(raw_report)
    return build_api_response(validated_payload.model_dump(mode="json"), request=request)
