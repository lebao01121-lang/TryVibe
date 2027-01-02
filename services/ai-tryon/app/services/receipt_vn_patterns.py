from __future__ import annotations

import asyncio
import re
import threading
import unicodedata
from typing import Any, Literal, Sequence

from app.config import get_settings

MAX_RECEIPT_BYTES = 5 * 1024 * 1024  # 5 MB hard cap
MAX_RECEIPT_DIMENSION = 8192  # Pre-decode header axis cap against strip/decompression bombs
MAX_RECEIPT_PIXELS = 25_000_000  # Anti decompression-bomb cap
MAX_OCR_DIMENSION = 1400  # Smart CPU downscale before RapidOCR; bboxes rescale 1:1 to original
MIN_OCR_UPSCALE_WIDTH = 1100  # Upscale small/zoomed-out receipt screenshots (<1100px wide) before RapidOCR
TARGET_OCR_UPSCALE_MAX_DIM = 1280  # Crisp CPU-fast upscale target for small screenshots
MAX_OCR_UPSCALE_FACTOR = 4.0  # Cap Lanczos upscale factor for compact thumbnails
MAX_QR_SCAN_DIMENSION = 1100  # Grayscale QR scan cap for <150ms CPU speed on dense invoices
QR_FULL_ROTATION_MAX_DIMENSION = 900  # Always probe 90°/270° on small images; gate large frames by finder squares

QUALITY_BLANK_STD_THRESHOLD = 6.0
QUALITY_SOLID_DARK_STD_THRESHOLD = 1.0
QUALITY_TOO_DARK_MEAN_THRESHOLD = 22.0
QUALITY_BLURRY_LAPLACIAN_THRESHOLD = 18.0
QUALITY_LAPLACIAN_MAX_SHORT_SIDE = 600

AttachmentType = Literal["AUTO", "BANK_RECEIPT", "DAMAGE_PROOF"]
OcrMode = Literal["SKIPPED", "RAPIDOCR_ONNX_CPU", "FALLBACK_OFFLINE"]
QualityIssue = Literal["BLURRY", "TOO_DARK", "BLANK"]
ImageCategory = Literal[
    "SENSITIVE_ID_CARD",
    "PAYMENT_OR_RECEIPT_PROOF",
    "GARMENT_PHOTO",
    "INVALID_OR_UNREADABLE",
]
DetectedRotationDeg = Literal[0, 90, 180, 270]
ForensicsVerdict = Literal[
    "CLEAN",
    "EXIF_SUSPICIOUS",
    "IMAGE_QUALITY_POOR",
    "UNVERIFIED_OFFLINE",
    "NON_RECEIPT_IMAGE",
    "AMBIGUOUS_RECEIPT",
    "SENSITIVE_ID_REDACTED",
]
ReceiptDocumentClass = Literal[
    "BANK_TRANSFER_RECEIPT",
    "EWALLET_RECEIPT",
    "NON_RECEIPT_IMAGE",
    "AMBIGUOUS_DOCUMENT",
    "DAMAGE_PHOTO",
]
ReceiptCurrency = Literal["VND", "UNKNOWN"]
ReceiptMissingRequiredField = Literal[
    "FINANCIAL_LAYOUT",
    "AMOUNT",
    "TRANSACTION_STATUS",
    "ORDER_OR_TX_REF",
]

SENSITIVE_ID_REDACTED_MESSAGE_VI = (
    "SENSITIVE_ID_REDACTED: Hệ thống phát hiện ảnh chứa giấy tờ định danh nhạy cảm "
    "(CCCD/CMND/Hộ chiếu/Thẻ ngân hàng) và đã tự động làm mờ toàn bộ dữ liệu cá nhân."
)
SEMANTIC_NON_RECEIPT_MESSAGE_VI = (
    "SEMANTIC_NON_RECEIPT: Ảnh tải lên không có cấu trúc biên lai chuyển khoản ngân hàng "
    "hoặc ví điện tử hợp lệ, vui lòng gửi ảnh chụp màn hình giao dịch thành công."
)
SEMANTIC_AMBIGUOUS_RECEIPT_MESSAGE_VI = (
    "SEMANTIC_AMBIGUOUS_RECEIPT: Ảnh biên lai thiếu thông tin đối soát bắt buộc "
    "(số tiền chuyển khoản hoặc trạng thái/mã giao dịch), vui lòng chụp đầy đủ biên lai."
)

QUALITY_ISSUE_MESSAGES_VI: dict[QualityIssue, str] = {
    "BLANK": (
        "QUALITY_BLANK: Ảnh trống hoặc không hiển thị nội dung rõ ràng, "
        "vui lòng gửi lại ảnh chụp rõ nét."
    ),
    "TOO_DARK": (
        "QUALITY_TOO_DARK: Ảnh quá tối/thiếu sáng, "
        "vui lòng chụp lại ở nơi đủ ánh sáng."
    ),
    "BLURRY": (
        "QUALITY_BLURRY: Ảnh bị mờ/nhòe, "
        "vui lòng chụp lại rõ nét hơn để hệ thống đối soát."
    ),
}

EDITING_SOFTWARE_SIGNATURES: tuple[str, ...] = (
    "photoshop",
    "canva",
    "gimp",
    "picsart",
    "snapseed",
    "lightroom",
    "illustrator",
    "meitu",
    "pixelmator",
    "affinity",
    "figma",
    "capcut",
)

EXIF_TAG_PROCESSING_SOFTWARE = 11
EXIF_TAG_IMAGE_DESCRIPTION = 270
EXIF_TAG_SOFTWARE = 305
EXIF_TAG_DATETIME = 306
EXIF_TAG_ARTIST = 315
EXIF_TAG_EXIF_OFFSET = 34665
EXIF_TAG_DATETIME_ORIGINAL = 36867

_EWALLET_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("MoMo", re.compile(r"\b(?:momo|vi\s+momo)\b")),
    ("ZaloPay", re.compile(r"\b(?:zalopay|zalo\s+pay)\b")),
    ("VNPay", re.compile(r"\b(?:vnpay|vn\s+pay|vnpay\s*-\s*qr)\b")),
    ("ShopeePay", re.compile(r"\b(?:shopeepay|shopee\s+pay)\b")),
)

_BANK_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("Vietcombank", re.compile(r"\b(?:vietcombank|vcb\s+digibank|vcb|ngan\s+hang\s+ngoai\s+thuong)\b")),
    ("Techcombank", re.compile(r"\b(?:techcombank|tcb|ky\s+thuong)\b")),
    ("MB Bank", re.compile(r"\b(?:mb\s*bank|mbbank|ngan\s+hang\s+quan\s+doi)\b")),
    ("VietinBank", re.compile(r"\b(?:vietin\s*bank|vietinbank|ipay|cong\s+thuong)\b")),
    ("BIDV", re.compile(r"\b(?:bidv|smart\s*banking|dau\s+tu\s+va\s+phat\s+trien)\b")),
    ("Agribank", re.compile(r"\b(?:agribank|nong\s+nghiep)\b")),
    ("ACB", re.compile(r"\b(?:acb|ngan\s+hang\s+a\s+chau)\b")),
    ("VPBank", re.compile(r"\b(?:vp\s*bank|vpbank|viet\s+nam\s+thinh\s+vuong)\b")),
    ("TPBank", re.compile(r"\b(?:tp\s*bank|tpbank|tien\s+phong)\b")),
    ("Sacombank", re.compile(r"\b(?:sacombank|sai\s+gon\s+thuong\s+tin)\b")),
    ("VIB", re.compile(r"\b(?:vib|ngan\s+hang\s+quoc\s+te)\b")),
    ("HDBank", re.compile(r"\b(?:hd\s*bank|hdbank)\b")),
    ("MSB", re.compile(r"\b(?:msb|hang\s+hai)\b")),
    ("OCB", re.compile(r"\b(?:ocb|phuong\s+dong)\b")),
    ("SHB", re.compile(r"\bshb\b")),
    ("LPBank", re.compile(r"\b(?:lp\s*bank|lpbank|lien\s+viet\s+post\s+bank)\b")),
    ("SeABank", re.compile(r"\b(?:sea\s*bank|seabank)\b")),
    ("Eximbank", re.compile(r"\b(?:exim\s*bank|eximbank)\b")),
    ("Cake", re.compile(r"\bcake\b")),
    ("Timo", re.compile(r"\btimo\b")),
    ("VietQR", re.compile(r"\b(?:viet\s*qr|vietqr)\b")),
    ("NAPAS", re.compile(r"\bnapas(?:\s*247)?\b")),
    ("SePay", re.compile(r"\bsepay\b")),
    ("PayOS", re.compile(r"\bpayos\b")),
)

_TX_SUCCESS_PHRASE_RE = re.compile(
    r"(?:"
    r"chuyen\s*tien\s*thanh\s*cong|"
    r"giao\s*dich\s*thanh\s*cong|"
    r"thanh\s*toan\s*thanh\s*cong|"
    r"da\s*chuyen\s*tien|"
    r"da\s*thu\s*tien|"
    r"da\s*hoan\s*tien|"
    r"chuyen\s*khoan\s*thanh\s*cong|"
    r"transfer\s*successful(?:ly)?|"
    r"transaction\s*successful(?:ly)?|"
    r"payment\s*successful(?:ly)?"
    r")",
    re.IGNORECASE,
)

_TX_HEADER_PHRASE_RE = re.compile(
    r"(?:"
    r"bien\s*lai\s*(?:ban\s*hang|chuyen\s*tien|chuyen\s*khoan|giao\s*dich|thanh\s*toan)|"
    r"chung\s*tu\s*thanh\s*toan|"
    r"phieu\s*hoan\s*tien(?:\s*dien\s*tu)?|"
    r"tryvibe\s*(?:fashion\s*store|atelier)|"
    r"uy\s*nhiem\s*chi|"
    r"chi\s*tiet\s*giao\s*dich|"
    r"lich\s*su\s*(?:giao\s*dich|chuyen\s*(?:tien|khoan))|"
    r"hoa\s*do'?n\s*(?:gia\s*tri\s*gia\s*tang|dien\s*tu|gtgt|thanh\s*toan|ban\s*hang|ban\s*le)|"
    r"phieu\s*(?:thu|thanh\s*toan|ban\s*hang)|"
    r"chuyen\s*khoan\s*nhanh|"
    r"napas\s*247|"
    r"lenh\s*chuyen\s*tien"
    r")",
    re.IGNORECASE,
)

# Vietnamese retail / sales / VAT invoice (Hóa đơn bán hàng / Hóa đơn GTGT) patterns
_INVOICE_TITLE_RE = re.compile(
    r"(?:"
    r"\bhoa\s*do'?n(?:\s*(?:gia\s*tri\s*gia\s*tang|gtgt|ban\s*hang|dien\s*tu|ban\s*le|thanh\s*toan))?\b|"
    r"\bbien\s*lai\b|"
    r"\bphieu\s*(?:thu|thanh\s*toan|ban\s*hang|tinh\s*tien)\b|"
    r"\bchi\s*tiet\s*don\s*hang\b|"
    r"\b(?:vat\s*invoice|tax\s*invoice|sales\s*invoice|e-?invoice)\b"
    r")",
    re.IGNORECASE,
)
_INVOICE_FIELD_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("TAX_ID", re.compile(r"(?:\bma\s*so\s*thue\b|\bmst\b)", re.IGNORECASE)),
    ("UNIT_PRICE", re.compile(r"\bdon\s*gia\b", re.IGNORECASE)),
    ("LINE_TOTAL", re.compile(r"\bthanh\s*tien\b", re.IGNORECASE)),
    (
        "GRAND_TOTAL",
        re.compile(
            r"(?:\btong\s*cong(?:\s*tien\s*thanh\s*toan)?\b|\bcong\s*tien\s*hang\b|"
            r"\btong\s*tien\s*thanh\s*toan\b|\btong\s*thanh\s*toan\b)",
            re.IGNORECASE,
        ),
    ),
    (
        "VAT_TAX",
        re.compile(
            r"(?:\bthue\s*gtgt\b|\bthue\s*suat\b|\bgia\s*tri\s*gia\s*tang\b|\bvat\b)",
            re.IGNORECASE,
        ),
    ),
    ("QUANTITY", re.compile(r"\bso\s*luong\b", re.IGNORECASE)),
    (
        "PARTY",
        re.compile(
            r"(?:\bnguoi\s*mua\b|\bdon\s*vi\s*ban\s*hang\b|\bchi\s*tiet\s*don\s*hang\b)",
            re.IGNORECASE,
        ),
    ),
    ("SERIAL", re.compile(r"(?:\bky\s*hieu\b|\bmau\s*so\b)", re.IGNORECASE)),
)
_TAX_ID_LABEL_RE = re.compile(r"(?:\bma\s*so\s*thue\b|\bmst\b)", re.IGNORECASE)
_GRAND_TOTAL_AMOUNT_LABEL_RE = re.compile(
    r"\b(?:tong\s*cong(?:\s*tien\s*thanh\s*toan)?|tong\s*tien\s*thanh\s*toan|"
    r"tong\s*thanh\s*toan|tong\s*so\s*tien(?:\s*thanh\s*toan)?)\b",
    re.IGNORECASE,
)
_LINE_ITEM_AMOUNT_LABEL_RE = re.compile(
    r"\b(?:thanh\s*tien|cong\s*tien\s*hang)\b",
    re.IGNORECASE,
)

_ORDER_CODE_RE = re.compile(
    r"(?<![A-Z0-9])((?:ORD|TX|AT)(?:\s*-\s*[A-Z0-9]{2,}(?:\s*-\s*[A-Z0-9]{2,})*|20\d{2}[A-Z0-9]{3,14}|EX[A-Z0-9]{4,10}))(?![A-Z0-9])",
    re.IGNORECASE,
)
_ORDER_CODE_ORD_PRIORITY_RE = re.compile(
    r"(?<![A-Z0-9])(ORD(?:\s*-\s*[A-Z0-9]{2,}(?:\s*-\s*[A-Z0-9]{2,})*|20\d{2}[A-Z0-9]{3,14}|EX[A-Z0-9]{4,10}))(?![A-Z0-9])",
    re.IGNORECASE,
)
_DIRECT_TX_REF_RE = re.compile(
    r"\b(MBVCB\.\d{6,}(?:\.\d+)*|FT\d{6,}[A-Z0-9]*|GD\d{6,}[A-Z0-9]*)\b",
    re.IGNORECASE,
)
_TX_REF_LABEL_RE = re.compile(
    r"\b(?:ma\s+gd|ma\s+giao\s+dich|so\s+but\s+toan|ma\s+tham\s+chieu|"
    r"so\s+giao\s+dich|so\s+trace|ma\s+trace|ma\s+lenh|so\s+lenh|"
    r"transaction\s*(?:id|ref|code)|tx\s*ref|trace\s*(?:no\.?|number|code)?|ref(?:erence)?)\b",
    re.IGNORECASE,
)
_TX_REF_VALUE_RE = re.compile(r"\b([A-Z0-9][A-Z0-9._-]{5,31})\b", re.IGNORECASE)

_BALANCE_LABEL_RE = re.compile(
    r"(?:\bso\s+du\b|\bsd\s+(?:hien\s+tai|kha\s+dung|tk|tai\s+khoan|cuoi(?:\s+ky)?|sau(?:\s+gd|\s+giao\s+dich)?|con(?:\s+lai)?)\b"
    r"|\b(?:available|current|account|ending|closing|remaining|ledger|wallet)\s+balance\b"
    r"|\bavail\.?\s*bal(?:ance)?\b"
    r"|\bbalance\b)",
    re.IGNORECASE,
)

_FEE_LABEL_RE = re.compile(
    r"(?:\bphi\s+(?:giao\s+dich|chuyen(?:\s+(?:tien|khoan))?|dich\s+vu|thanh\s+toan|ngan\s+hang|gd|ck)\b"
    r"|\b(?:tien|muc|so)\s+phi\b"
    r"|\bmien\s+phi\b"
    r"|(?:^|\s)phi(?:\s*[:\-(\d]|\s*$)"
    r"|\b(?:transaction|transfer|service|bank)\s+fee\b"
    r"|\bfee\b)",
    re.IGNORECASE,
)

_AMOUNT_LABEL_RE = re.compile(
    r"\b(?:so\s+tien(?:\s+(?:chuyen|giao\s+dich|thanh\s+toan))?|"
    r"tien\s+chuyen|tong\s+(?:so\s+)?tien(?:\s+thanh\s+toan)?|"
    r"tong\s+(?:cong\s+tien\s+thanh\s+toan|thanh\s+toan|cong)|"
    r"thanh\s+tien|transfer\s+amount|total\s+amount|amount|total)\b",
    re.IGNORECASE,
)

_PAYMENT_CONTEXT_RE = re.compile(
    r"\b(?:thanh\s+toan|chuyen\s+khoan|chuyen\s+tien|noi\s+dung(?:\s+(?:ck|chuyen\s+(?:tien|khoan)|gd))?)\b",
    re.IGNORECASE,
)

_ACCOUNT_LABEL_RE = re.compile(
    r"\b(?:so\s+tai\s+khoan|tai\s+khoan(?:\s+(?:nguon|dich|nhan|thu\s+huong|ngan\s+hang))?|"
    r"tu\s+tk|tk\s+(?:nguon|dich|nhan|thu\s+huong)|so\s+tk|stk(?:\s+(?:nhan|nguon|dich|thu\s+huong))?|"
    r"den\s+(?:tai\s+khoan|tk|stk)|chuyen\s+den|nguoi\s+(?:nhan|thu\s+huong)|"
    r"(?:from|to|source|bank|beneficiary|receiver)\s+account|beneficiary|account\s*(?:no\.?|number|#)|"
    r"so\s+the|card\s*(?:no\.?|number|#))\b",
    re.IGNORECASE,
)

_RECEIVER_ACCOUNT_ANCHOR_RE = re.compile(
    r"\b(?:nguoi\s+(?:nhan|thu\s+huong)|tai\s+khoan\s+(?:thu\s+huong|nhan|dich)|"
    r"so\s+tai\s+khoan\s+(?:thu\s+huong|nhan|dich)|"
    r"tk\s+(?:thu\s+huong|nhan|dich)|so\s+tk\s+(?:thu\s+huong|nhan|dich)|"
    r"stk\s+(?:nhan|thu\s+huong|dich)|chuyen\s+den|den\s+(?:tai\s+khoan|tk|stk)|"
    r"beneficiary(?:\s+account)?|receiver\s+account|to\s+account)\b",
    re.IGNORECASE,
)

_RECEIVER_NAME_ANCHOR_RE = re.compile(
    r"\b(?:ten\s+nguoi\s+(?:nhan|thu\s+huong)|nguoi\s+thu\s+huong|"
    r"ten\s+(?:tai\s+khoan|tk)\s+(?:nhan|thu\s+huong)|"
    r"ten\s+thu\s+huong|chuyen\s+den|beneficiary\s+name|receiver\s+name)\b",
    re.IGNORECASE,
)

_TRANSFER_LAYOUT_LABEL_RE = re.compile(
    r"\b(?:so\s+tai\s+khoan|tai\s+khoan\s+(?:nguon|dich|nhan|thu\s+huong)|"
    r"tk\s+(?:nguon|dich|nhan|thu\s+huong)|stk(?:\s+(?:nhan|nguon|thu\s+huong))?|"
    r"nguoi\s+(?:nhan|thu\s+huong)|ten\s+nguoi\s+nhan|chuyen\s+den|den\s+tai\s+khoan|"
    r"noi\s+dung\s+(?:chuyen\s+(?:tien|khoan)|ck|giao\s+dich)|"
    r"so\s+du(?:\s+(?:kha\s+dung|hien\s+tai))?|sd\s+(?:hien\s+tai|kha\s+dung)|"
    r"beneficiary|so\s+but\s+toan|ma\s+giao\s+dich|ma\s+tham\s+chieu)\b",
    re.IGNORECASE,
)

_CCCD_LABEL_RE = re.compile(
    r"\b(?:cccd|cmnd|cmtnd|can\s+cuoc|chung\s+minh|so\s+dinh\s+danh)\b",
    re.IGNORECASE,
)
_PHONE_LABEL_RE = re.compile(
    r"\b(?:sdt|so\s+dien\s+thoai|dien\s+thoai|hotline|phone|mobile|tel)\b",
    re.IGNORECASE,
)

_VND_AMOUNT_RE = re.compile(
    r"(?<![A-Za-z0-9/])(?:[+-]\s*)?("
    r"\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{2})?"
    r"|\d{1,3}(?: \d{3})+"
    r"|\d{4,10}"
    r")\s*(₫|vnđ|vnd|đồng|dong|đ(?![a-zA-ZÀ-ỹ0-9])|d(?![a-zA-ZÀ-ỹ0-9]))",
    re.IGNORECASE,
)
_OCR_AMOUNT_O_TYPO_RE = re.compile(
    r"(?<![A-Za-z0-9/])(\d{1,3}(?:[.,][0-9oO]{3})+(?:[.,][0-9oO]{2})?)"
    r"(?=$|[\s,;:)\]]|₫|vnđ|vnd|đồng|dong|đ(?![a-zA-ZÀ-ỹ0-9])|d(?![a-zA-ZÀ-ỹ0-9]))",
    re.IGNORECASE,
)


def _repair_ocr_amount_typos(text: str) -> str:
    """Fix common PP-OCRv4 `0` -> `o`/`O` typos inside formatted VND amounts (e.g. `2.450.00o VND`)."""
    if not text or ("o" not in text and "O" not in text):
        return text

    def _fix(match: re.Match[str]) -> str:
        chunk = match.group(1)
        if ("o" in chunk or "O" in chunk) and sum(ch.isdigit() for ch in chunk) >= 4:
            return chunk.replace("o", "0").replace("O", "0")
        return chunk

    return _OCR_AMOUNT_O_TYPO_RE.sub(_fix, text)
_ZERO_VND_AMOUNT_RE = re.compile(
    r"(?<![A-Za-z0-9/])(?:[+-]\s*)?0(?:[.,]00)?\s*(?:₫|vnđ|vnd|đồng|dong|đ(?![a-zA-ZÀ-ỹ0-9])|d(?![a-zA-ZÀ-ỹ0-9]))",
    re.IGNORECASE,
)
_PLAIN_FORMATTED_AMOUNT_RE = re.compile(
    r"(?<![A-Za-z0-9/])(?:[+-]\s*)?(\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{2})?|\d{1,3}(?: \d{3})+|\d{5,10})(?!\d)"
)
_DIGIT_GROUP_RE = re.compile(r"(?<![A-Za-z0-9_/-])(\d(?:[\s-]?\d){7,18})(?![A-Za-z0-9_/-])")
_STANDALONE_CCCD_RE = re.compile(r"(?<![A-Za-z0-9_/-])(0\d{11})(?![A-Za-z0-9_/-])")
_VN_PHONE_RE = re.compile(
    r"(?<![A-Za-z0-9_/-])(?:\+84[\s.-]?[35789]\d{1,2}[\s.-]?\d{3}[\s.-]?\d{3,4}|"
    r"0[35789]\d{2}[\s.-]?\d{3}[\s.-]?\d{3}|0[35789]\d{8})(?![A-Za-z0-9_/-])"
)
# General 10-11 digit phone numbers starting with 0 (e.g. placeholder 0000000000, landlines 024.../028...)
_GENERAL_ZERO_PHONE_RE = re.compile(
    r"(?<![A-Za-z0-9_/-])(?:0\d{9,10}|0\d{2,3}[\s.-]\d{3}[\s.-]\d{3,4})(?![A-Za-z0-9_/-])"
)
_STANDARD_EMAIL_RE = re.compile(
    r"(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{2,64}\.[A-Za-z]{2,10}(?![A-Za-z0-9.-])",
    re.IGNORECASE,
)
# Tolerates RapidOCR dropping/misreading `@` or `i`/`l` on low-res screenshots (e.g. `leboo011728ga1l.com`)
_OCR_NOISY_EMAIL_RE = re.compile(
    r"(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{2,}(?:@|[a0-9g8])?(?:g?ma[i1l]{1,2}|ga[i1l]{1,2}|yah[o0]{2}|[o0]utl[o0]{2}k|h[o0]tma[i1l]{1,2}|icl[o0]ud|pr[o0]t[o0]nmail)\.[a-z0-9]{2,4}(?![A-Za-z0-9.-])",
    re.IGNORECASE,
)
_CUSTOMER_PHONE_LABEL_RE = re.compile(
    r"(?:"
    r"\b(?:sdt|so\s*dien\s*thoai|dien\s*thoai|phone|mobile|tel)\b|"
    r"\b[s89]6\s*d[i1l]?[ei]?n\s*th[o0a][a-z]*|"
    r"\(\s*(?:phone|ptcoe|phcoe|thons|fhcos)\s*\)"
    r")",
    re.IGNORECASE,
)
_CUSTOMER_ADDRESS_LABEL_RE = re.compile(
    r"(?:"
    r"\b(?:dia\s*chi|dja\s*chi|address|so\s*nha|noi\s*nhan|dia\s*chi\s*giao\s*hang)\b|"
    r"\bd[ji1l]a\s*ch[i1l]\b|"
    r"\(\s*(?:address|asd|asdnu|addr)\s*\)"
    r")",
    re.IGNORECASE,
)
_CUSTOMER_EMAIL_LABEL_RE = re.compile(
    r"(?:"
    r"\bemail(?:\s*(?:nhan\s*chung\s*tu|nhan\s*hoa\s*don|khach\s*hang|nguoi\s*mua|lien\s*he))?\b|"
    r"ema[i1l]{1,2}\s*[a-z]{0,5}\s*(?:nhan|nhn|mhan|nhgn|ehan)|"
    r"ch[auio]ng\s*t[i1lu]r?\s*\(\s*e[mn][a-z]{1,4}\s*\)|"
    r"ilthten\s*ching\s*tir"
    r")",
    re.IGNORECASE,
)
# Seller legal letterhead & public store footer (MUST NOT be falsely redacted as customer PII!)
_SELLER_HEADER_OR_FOOTER_RE = re.compile(
    r"(?:"
    r"\btru\s*so\b|"
    r"\btrang\s*tien\b|"
    r"\bhoan\s*kiem\b|"
    r"\bthao\s*dien\b|"
    r"\bhotline\b|"
    r"\b1900\s*6868\b|"
    r"\bcham\s*soc\s*khach\s*hang\b|"
    r"\bwebsite\s*:|"
    r"\bwww\.tryvibe|"
    r"\b(?:billing|support)@tryvibe|"
    r"@tryvibefashion\.vn|"
    r"tryvibefashion\.vn"
    r")",
    re.IGNORECASE,
)
_TRYVIBE_CUST_SECTION_HDR_RE = re.compile(
    r"(?:thong\s*tin\s*khach\s*hang|thon[go]\s*tin\s*khach\s*han[go]|customer\s*information)",
    re.IGNORECASE,
)
_TRYVIBE_ITEMS_SECTION_HDR_RE = re.compile(
    r"(?:chi\s*tiet\s*(?:don|on)\s*han[go]|item\s*details)",
    re.IGNORECASE,
)
_TRYVIBE_RECEIPT_TITLE_RE = re.compile(
    r"(?:bien\s*lai\s*ban\s*hang|chung\s*tu\s*thanh\s*toan|sales\s*receipt|payment\s*voucher)",
    re.IGNORECASE,
)
_TRYVIBE_FUZZY_BRAND_RE = re.compile(
    r"(?:tryv[i1l][bh][e3]|tryv[i1l]h[e3]|tryv[i1l]{2}[e3]|tryvibe)",
    re.IGNORECASE,
)
_ISO_OR_CAL_DATE_RE = re.compile(
    r"^(?:(?:19|20)\d{2}[-/]\d{2}[-/]\d{2}|\d{2}[-/]\d{2}[-/](?:19|20)\d{2})$"
)
_DATE_DMY_PART = r"(?:0?[1-9]|[12]\d|3[01])[/-](?:0?[1-9]|1[0-2])[/-](?:19|20)\d{2}"
_TIME_HMS_PART = r"(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?"
_TX_DATETIME_RE = re.compile(
    rf"(?<!\d)(?:"
    rf"{_TIME_HMS_PART}\s*(?:[-,|]\s*)?{_DATE_DMY_PART}"
    rf"|{_DATE_DMY_PART}\s*(?:[-,|]\s*)?{_TIME_HMS_PART}"
    rf")(?!\d)"
)
_TX_DATE_ONLY_RE = re.compile(rf"(?<!\d)({_DATE_DMY_PART})(?!\d)")
_MASKED_LAST4_RE = re.compile(r"[*xX]{2,}(\d{4})(?!\d)")
_PII_DIGIT_RUN_RE = re.compile(r"(?<!\d)(?:\+84[\s.-]?)?\d(?:[\s.-]?\d){7,18}(?!\d)")
_NAPAS_CARD_RE = re.compile(r"^9704\d{12}(?:\d{3})?$")


# Visual PII Redaction Gaussian Blur intensities (strictly >= 28.0)
ID_CARD_BLUR_SIGMA = 32.0
RECEIPT_PII_BLUR_SIGMA = 30.0

# 0° Early-Exit & CPU Forensics Concurrency Bounds (TryVibe v10.0 Phase 0B)
EARLY_EXIT_CONFIDENCE_THRESHOLD = 0.78
FORENSICS_CPU_MIN_CONCURRENCY = 1
FORENSICS_CPU_MAX_CONCURRENCY_CAP = 8

_FORENSICS_SEMAPHORE_LOCK = threading.Lock()
_FORENSICS_CPU_SEMAPHORE: asyncio.Semaphore | None = None
_FORENSICS_CPU_SEMAPHORE_LIMIT: int = 0
_FORENSICS_CPU_SEMAPHORE_LOOP: asyncio.AbstractEventLoop | None = None


def _resolve_forensics_cpu_concurrency(max_concurrency: int | None = None) -> int:
    raw = (
        max_concurrency
        if max_concurrency is not None
        else get_settings().forensics_cpu_max_concurrency
    )
    return max(
        FORENSICS_CPU_MIN_CONCURRENCY,
        min(FORENSICS_CPU_MAX_CONCURRENCY_CAP, int(raw)),
    )


def get_forensics_cpu_semaphore(max_concurrency: int | None = None) -> asyncio.Semaphore:
    """
    Return an event-loop-safe `asyncio.Semaphore` bounded by `FORENSICS_CPU_MAX_CONCURRENCY`
    (default `2`, clamped `1..8`). Reuses the same semaphore while both the active event loop
    and configured concurrency limit match; cleanly recreates across separate loops (e.g. pytest)
    or when the configured concurrency limit changes.
    """
    global _FORENSICS_CPU_SEMAPHORE, _FORENSICS_CPU_SEMAPHORE_LIMIT, _FORENSICS_CPU_SEMAPHORE_LOOP

    effective_limit = _resolve_forensics_cpu_concurrency(max_concurrency)
    try:
        running_loop: asyncio.AbstractEventLoop | None = asyncio.get_running_loop()
    except RuntimeError:
        running_loop = None

    with _FORENSICS_SEMAPHORE_LOCK:
        if _FORENSICS_CPU_SEMAPHORE is None or _FORENSICS_CPU_SEMAPHORE_LIMIT != effective_limit:
            _FORENSICS_CPU_SEMAPHORE = asyncio.Semaphore(effective_limit)
            _FORENSICS_CPU_SEMAPHORE_LIMIT = effective_limit
            _FORENSICS_CPU_SEMAPHORE_LOOP = running_loop
            return _FORENSICS_CPU_SEMAPHORE

        if running_loop is not None:
            bound_loop = getattr(_FORENSICS_CPU_SEMAPHORE, "_loop", None) or _FORENSICS_CPU_SEMAPHORE_LOOP
            if bound_loop is not None and bound_loop is not running_loop:
                _FORENSICS_CPU_SEMAPHORE = asyncio.Semaphore(effective_limit)
                _FORENSICS_CPU_SEMAPHORE_LIMIT = effective_limit
            _FORENSICS_CPU_SEMAPHORE_LOOP = running_loop

        return _FORENSICS_CPU_SEMAPHORE


def reset_forensics_cpu_semaphore(max_concurrency: int | None = None) -> asyncio.Semaphore:
    """Explicitly recreate the CPU forensics semaphore (useful for tests after env overrides)."""
    global _FORENSICS_CPU_SEMAPHORE, _FORENSICS_CPU_SEMAPHORE_LIMIT, _FORENSICS_CPU_SEMAPHORE_LOOP
    with _FORENSICS_SEMAPHORE_LOCK:
        _FORENSICS_CPU_SEMAPHORE = None
        _FORENSICS_CPU_SEMAPHORE_LIMIT = 0
        _FORENSICS_CPU_SEMAPHORE_LOOP = None
    return get_forensics_cpu_semaphore(max_concurrency)

# QR patterns (Zero-PII safe classification)
_CCCD_QR_RE = re.compile(r"^\s*\d{12}\|")
RECEIPT_VERIFY_QR_RE = re.compile(
    r"(?:\/bien-lai\/|\/receipts\/verify\/)([A-Za-z0-9._-]{8,180})",
    re.IGNORECASE,
)
_RECEIPT_VERIFY_QR_RE = RECEIPT_VERIFY_QR_RE
_VIETQR_EMV_RE = re.compile(r"^000201")

# Sensitive ID / Passport / GPLX / Physical Bank Card detection patterns (accent-stripped lowercase,
# tolerant to PP-OCRv4 dropping inter-word spaces like "CANCUOCCONGDAN")
_ID_STRONG_PHRASE_RE = re.compile(
    r"(?:"
    r"can\s*cuoc\s*cong\s*dan|"
    r"the\s*can\s*cuoc|"
    r"chung\s*minh\s*(?:thu\s*)?nhan\s*dan|"
    r"citizen\s*identity\s*card|"
    r"so\s*dinh\s*danh(?:\s*ca\s*nhan)?|"
    r"giay\s*phep\s*lai\s*xe|"
    r"driver'?s?\s*licen[cs]e|"
    r"\bgplx\b|"
    r"\bho\s*chieu\b|\bpassport\b|"
    r"socialist\s*republic\s*of\s*viet\s*nam|"
    r"\bp<[a-z]{3}[a-z<]{5,}"
    r")",
    re.IGNORECASE,
)
_ID_REPUBLIC_HEADER_RE = re.compile(
    r"cong\s*hoa\s*xa\s*hoi\s*chu\s*nghia\s*viet\s*nam",
    re.IGNORECASE,
)
_ID_FIELD_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("FULL_NAME", re.compile(r"(?:ho\s*va\s*ten|full\s*name|surname|given\s*names?)", re.IGNORECASE)),
    ("DOB", re.compile(r"(?:ngay\s*sinh|date\s*of\s*birth|\bdob\b)", re.IGNORECASE)),
    ("ORIGIN", re.compile(r"(?:que\s*quan|place\s*of\s*origin|nguyen\s*quan)", re.IGNORECASE)),
    ("ADDRESS", re.compile(r"(?:noi\s*thuong\s*tru|place\s*of\s*residence|thuong\s*tru|noi\s*cu\s*tru)", re.IGNORECASE)),
    ("NATIONALITY", re.compile(r"(?:quoc\s*tich|nationality|gioi\s*tinh|\bsex\b)", re.IGNORECASE)),
    ("EXPIRY", re.compile(r"(?:co\s*gia\s*tri\s*den|date\s*of\s*expiry|dac\s*diem\s*nhan\s*dang|personal\s*identification)", re.IGNORECASE)),
)
_PHYSICAL_CARD_BRAND_RE = re.compile(
    r"\b(?:visa|master\s*card|jcb|american\s+express|amex|unionpay|napas)\b",
    re.IGNORECASE,
)
_PHYSICAL_CARD_META_RE = re.compile(
    r"\b(?:valid\s+thru|good\s+thru|valid\s+from|expires?\s+end|cvv|cvc|cardholder|member\s+since|debit\s+card|credit\s+card)\b",
    re.IGNORECASE,
)
_CARD_16_DIGIT_RE = re.compile(r"(?<!\d)(?:\d{4}[\s-]?){3}\d{4}(?!\d)")

# Private address lines on receipts / shipping labels
_PRIVATE_ADDRESS_RE = re.compile(
    r"(?:\bdia\s+chi\b|\bdja\s+chi\b|\bso\s+nha\b|\bnoi\s+thuong\s+tru\b|\bque\s+quan\b|"
    r"(?:\b(?:phuong|phung|xa|thi\s+tran)\b.*\b(?:quan|huyen|tp\.?|thanh\s+pho|tinh)\b)|"
    r"(?:\b(?:quan|huyen)\b.*\b(?:thanh\s+pho|tp\.?|tinh)\b)|"
    r"(?:\b(?:duong|ngo|hem|khu\s+pho|ap|thon)\s+[a-z0-9]))",
    re.IGNORECASE,
)

# Non-receipt UI / quiz / webpage / screenshot / document markers
_NON_RECEIPT_UI_RE = re.compile(
    r"(?:"
    r"\btrac\s+nghiem\b|\bbai\s+kiem\s+tra\b|\bnop\s+bai\b|\bthoi\s+gian\s+con\s+lai\b|"
    r"\bcau\s+\d+\s*:|\bdap\s+an\b|\bcau\s+hoi\b|"
    r"https?://|\bwww\.[a-z0-9-]+\.[a-z]{2,}|"
    r"\b(?:facebook|youtube|tiktok|instagram|wikipedia|stackoverflow|github|google\s+chrome|safari)\b|"
    r"\b(?:dang\s+nhap|sign\s+in|log\s*in|register|settings|cai\s+dat|notifications|thong\s+bao|tim\s+kiem)\b|"
    r"\b(?:localhost|404\s+not\s+found|500\s+internal|syntax\s+error|traceback)\b"
    r")",
    re.IGNORECASE,
)
_QUIZ_OPTION_LINE_RE = re.compile(r"^[a-d]\.\s+\S+", re.IGNORECASE)

# Purchase reference extraction patterns (mirroring @atelier/contracts purchase-reference-extractor.ts)
_REF_HYPHENATED_ORDER_RE = re.compile(
    r"(?<![A-Z0-9])((?:ORD|AT|TX)[-](?:EX[-][A-Z0-9]{4,10}|20\d{2}(?:(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))?[-][A-Z0-9]{2,12}|20\d{2}[A-Z0-9]{4,10}|[A-Z0-9]{2,10}[-][A-Z0-9]{2,12}))(?![A-Z0-9])",
    re.IGNORECASE,
)
_REF_COMPACT_ORDER_RE = re.compile(
    r"(?<![A-Z0-9])((?:ORD|AT|TX)(?:EX[A-Z0-9]{4,10}|20\d{2}(?:(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))?[A-Z0-9]{3,12}))(?![A-Z0-9])",
    re.IGNORECASE,
)
_REF_RECEIPT_NUM_RE = re.compile(
    r"(?<![A-Z0-9])(BL(?:[-\s_]?\d{4}[-\s_]?\d{6}|[-\s_]?20\d{2}[-\s_]?\d{4,8}))(?![A-Z0-9])",
    re.IGNORECASE,
)
_TV_HMAC_CODE_RE = re.compile(
    r"(?<![A-Z0-9])(TV[-\s_]?HMAC[-\s_]?([A-Z0-9]{4,8})[-\s_]?([A-Z0-9]{4})[-\s_]?(\d{4}))(?![A-Z0-9])",
    re.IGNORECASE,
)
_WARD_OR_DISTRICT_SPLIT_RE = re.compile(
    r",\s*(?:phuong|p\.|xa|thi\s*tran|quan|q\.|huyen|thanh\s*pho|tp\.?(?:\s|$)|tinh)\b",
    re.IGNORECASE,
)
_PRODUCT_OR_SKU_PROTECTED_RE = re.compile(
    r"(?:\bma\s*sku\b|\bsku\b|\btv-[a-z0-9]{2,}|\bsize\s+[xsml0-9]|\b(?:ao|quan|vay|dam|blazer|cardigan|tweed|lua|len|cashmere|merino)\b)",
    re.IGNORECASE,
)
_REF_EINVOICE_DIRECT_RE = re.compile(
    r"(?<![A-Z0-9])([1-6][CK]\d{2}[A-Z]{2,3})(?:[-\s/])?(\d{1,8})(?![A-Z0-9])",
    re.IGNORECASE,
)
_REF_EINVOICE_LABELED_RE = re.compile(
    r"(?<![A-Z0-9])([1-6][CK]\d{2}[A-Z]{2,3})(?![A-Z0-9])[\s,;:|]{1,12}(?:s[oóòỏõọôốồổỗộ]|no\.?|#)\s*:?\s*(\d{1,8})(?![A-Z0-9])",
    re.IGNORECASE,
)
_REF_EINVOICE_SYMBOL_ONLY_RE = re.compile(
    r"(?:k[yýỳỷỹỵ]\s*hi[eệềểễệ]u|symbol)\s*:?\s*([1-6][CK]\d{2}[A-Z]{2,3})(?![A-Z0-9])",
    re.IGNORECASE,
)
_REF_EINVOICE_SEQ_ONLY_RE = re.compile(
    r"(?:^|[\n,;:|])\s*(?:s[oóòỏõọôốồổỗộ]|no\.?)\s*:\s*(\d{4,8})(?![A-Z0-9])",
    re.IGNORECASE,
)
_REF_VERIFY_URL_STRIP_RE = re.compile(
    r"(?:https?:\/\/[^\s]*?)?(?:\/bien-lai\/|\/receipts\/verify\/)[A-Za-z0-9_.%-]+(?:\/pdf)?",
    re.IGNORECASE,
)
_REF_TRANSFER_MEMO_LABEL_RE = re.compile(
    r"(?:n[oộ]i\s*dung\s*(?:chuy[eể]n\s*kho[aả]n|giao\s*d[iị]ch|ck|thanh\s*to[aá]n)?|"
    r"di[eễ]n\s*gi[aả]i|l[oờ]i\s*nh[aắ]n|ghi\s*ch[uú]|"
    r"transfer\s*content|remark|description|memo)\s*[:=-]\s*(.+)",
    re.IGNORECASE,
)
_REF_PII_ONLY_LINE_RE = re.compile(
    r"^\s*(?:stk|s[oố]\s*(?:tk|t[aà]i\s*kho[aả]n|d[uư]|cccd|cmnd|đ[iị]nh\s*danh|đt|điện\s*thoại)|"
    r"t[aà]i\s*kho[aả]n\s*(?:ngu[oồ]n|chuy[eể]n|nh[aậ]n)|sđt|cccd|cmnd|"
    r"h[oọ]\s*v[aà]\s*t[eê]n|ng[aà]y\s*sinh|qu[eê]\s*qu[aá]n|n[oơ]i\s*th[uư][oờ]ng\s*tr[uú]|"
    r"đ[iị]a\s*ch[iỉ]|qu[oố]c\s*t[iị]ch|balance|account)\b",
    re.IGNORECASE,
)

# Ordered regex groups shared by OCR scrub/scan steps (order matters: overlapping refs/dates/amounts)
_PURCHASE_REF_RES = (_ORDER_CODE_RE, _REF_RECEIPT_NUM_RE, _TV_HMAC_CODE_RE, _REF_EINVOICE_DIRECT_RE)
_ORDER_TX_REF_RES = (_ORDER_CODE_RE, _DIRECT_TX_REF_RE)
_ACCOUNT_DIGIT_NOISE_RES = (
    _VND_AMOUNT_RE, *_PURCHASE_REF_RES, _DIRECT_TX_REF_RE, _TX_DATETIME_RE, _TX_DATE_ONLY_RE
)
_CARD_PHONE_NOISE_RES = (
    _VND_AMOUNT_RE, *_ORDER_TX_REF_RES, _REF_RECEIPT_NUM_RE, _REF_EINVOICE_DIRECT_RE,
    _TV_HMAC_CODE_RE, _TX_DATETIME_RE, _TX_DATE_ONLY_RE,
)


def _strip_all(text: str, patterns: Sequence[re.Pattern[str]]) -> str:
    """Blank every match of each pattern, applied in order."""
    for pattern in patterns:
        text = pattern.sub(" ", text)
    return text


def _any_match(patterns: Sequence[re.Pattern[str]], text: str) -> bool:
    return any(pattern.search(text) for pattern in patterns)


def _first_matching_label(
    patterns: Sequence[tuple[str, re.Pattern[str]]], text: str
) -> str | None:
    return next((label for label, pattern in patterns if pattern.search(text)), None)


class ReceiptValidationError(ValueError):
    """Structured receipt image validation error (invalid magic bytes / oversized / corrupt)."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def normalize_vn_ocr_text(text: str) -> str:
    """
    Build accent-stripped lowercase Vietnamese text tolerant to RapidOCR whitespace,
    Unicode punctuation/dashes, zero-width chars, and `đ/Đ` folding.
    """
    if not text:
        return ""
    cleaned = (
        text.replace("\u00a0", " ")
        .replace("\u200b", "")
        .replace("\ufeff", "")
        .replace("đ", "d")
        .replace("Đ", "d")
    )
    cleaned = re.sub(r"[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]", "-", cleaned)
    cleaned = re.sub(r"[‘’`´]", "'", cleaned)
    cleaned = re.sub(r"[“”]", '"', cleaned)
    nfd = unicodedata.normalize("NFD", cleaned)
    stripped = "".join(ch for ch in nfd if unicodedata.category(ch) != "Mn")
    return re.sub(r"\s+", " ", stripped).lower().strip()


def _passes_luhn(digits: str) -> bool:
    if not digits.isdigit() or not (13 <= len(digits) <= 19) or set(digits) == {"0"}:
        return False
    total = 0
    double = False
    for ch in reversed(digits):
        d = ord(ch) - 48
        if double:
            d *= 2
            if d > 9:
                d -= 9
        total += d
        double = not double
    return total % 10 == 0


def _is_timestamp_digits(digits: str) -> bool:
    if len(digits) == 13 and digits.startswith(("15", "16", "17", "18", "19")):
        return True
    if len(digits) == 14 and re.match(
        r"^(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{6}$", digits
    ):
        return True
    return False



def _empty_extracted_references() -> dict[str, Any]:
    return {
        "orderCodes": [],
        "compactOrderCodes": [],
        "receiptNumbers": [],
        "compactReceiptNumbers": [],
        "einvoiceNumbers": [],
        "compactEinvoiceNumbers": [],
        "receiptVerifyTokens": [],
        "verificationShortCodes": [],
        "transferContentSnippet": None,
        "extractedAmountVnd": None,
    }


def _add_unique(target: list[str], value: str | None) -> None:
    if value and value not in target:
        target.append(value)


def _has_receipt_doc_ref(refs: dict[str, Any]) -> bool:
    return bool(
        refs["receiptVerifyTokens"]
        or refs["receiptNumbers"]
        or refs["einvoiceNumbers"]
        or refs.get("verificationShortCodes")
    )



def _normalize_compact_reference(raw: str) -> str:
    return re.sub(r"[^A-Z0-9]", "", (raw or "").strip().upper())


def _format_canonical_receipt_number(raw: str) -> str | None:
    trimmed = (raw or "").strip().upper()
    if not trimmed:
        return None
    m_sep = re.fullmatch(r"BL[\s_-]+(\d{4}(?:\d{4})?)[\s_-]+(\d{3,8})", trimmed)
    if m_sep:
        return f"BL-{m_sep.group(1)}-{m_sep.group(2)}"
    compact = _normalize_compact_reference(trimmed)
    m_compact = re.fullmatch(r"BL(20\d{2})(\d{4,8})", compact)
    if m_compact:
        return f"BL-{m_compact.group(1)}-{m_compact.group(2)}"
    return None


def _format_canonical_tv_hmac_code(raw: str) -> str | None:
    trimmed = (raw or "").strip().upper()
    if not trimmed:
        return None
    m = re.fullmatch(
        r"TV[-\s_]?HMAC[-\s_]?([A-Z0-9]{4,8})[-\s_]?([A-Z0-9]{4})[-\s_]?(\d{4})",
        trimmed,
    )
    if not m:
        return None
    return f"TV-HMAC-{m.group(1)}-{m.group(2)}-{m.group(3)}"


def _format_canonical_order_code_candidates(raw: str) -> list[str]:
    cleaned = re.sub(r"[_\s]+", "-", (raw or "").strip().upper())
    cleaned = re.sub(r"-+", "-", cleaned).strip("-")
    compact = _normalize_compact_reference(cleaned)
    if not compact or len(compact) < 6 or not any(ch.isdigit() for ch in compact):
        return []

    candidates: list[str] = []

    m_ex = re.fullmatch(r"ORDEX([A-Z0-9]{4,10})", compact)
    if m_ex:
        if cleaned != compact and re.fullmatch(r"ORD-EX-[A-Z0-9]{4,10}", cleaned):
            _add_unique(candidates, cleaned)
            _add_unique(candidates, compact)
        else:
            _add_unique(candidates, compact)
            _add_unique(candidates, f"ORD-EX-{m_ex.group(1)}")
        return candidates

    m_dated = re.fullmatch(r"(ORD|AT|TX)(20\d{2})([A-Z0-9]{3,14})", compact)
    if m_dated:
        prefix, year, rest = m_dated.group(1), m_dated.group(2), m_dated.group(3)
        has_explicit_hyphen = "-" in cleaned and bool(re.fullmatch(r"[A-Z]+-[A-Z0-9-]+", cleaned))
        _add_unique(candidates, cleaned if has_explicit_hyphen else compact)

        m_mmdd = re.fullmatch(r"(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])([A-Z0-9]{2,10})", rest)
        looks_like_full_date = bool(
            m_mmdd and (any(ch.isalpha() for ch in m_mmdd.group(3)) or len(m_mmdd.group(3)) >= 4)
        )
        if looks_like_full_date and m_mmdd:
            _add_unique(candidates, f"{prefix}-{year}{m_mmdd.group(1)}{m_mmdd.group(2)}-{m_mmdd.group(3)}")
        elif prefix == "TX":
            _add_unique(candidates, f"TX-{year}{rest}")
            _add_unique(candidates, f"TX-{year}-{rest}")
        else:
            _add_unique(candidates, f"{prefix}-{year}-{rest}")

        _add_unique(candidates, compact)
        return candidates

    if re.fullmatch(r"(ORD|AT|TX)-[A-Z0-9]{2,10}-[A-Z0-9]{2,12}", cleaned) and any(
        ch.isdigit() for ch in cleaned
    ):
        _add_unique(candidates, cleaned)
        _add_unique(candidates, compact)
        return candidates

    return []


def _extract_vietqr_purpose_memo(payload: str) -> str | None:
    """Extract EMVCo VietQR Tag 62 -> Subtag 08/05/01 transfer memo without reading bank accounts."""
    trimmed = (payload or "").strip()
    if not trimmed.startswith("000201"):
        return None

    def _read_tlv(src: str) -> dict[str, str]:
        out: dict[str, str] = {}
        idx = 0
        while idx + 4 <= len(src):
            tag = src[idx : idx + 2]
            len_str = src[idx + 2 : idx + 4]
            if not tag.isdigit() or not len_str.isdigit():
                break
            length = int(len_str)
            start = idx + 4
            end = start + length
            if end > len(src):
                break
            out[tag] = src[start:end]
            idx = end
        return out

    root = _read_tlv(trimmed)
    tag62 = root.get("62")
    if not tag62:
        return None
    sub = _read_tlv(tag62)
    purpose = sub.get("08") or sub.get("05") or sub.get("01")
    return purpose.strip() if purpose and purpose.strip() else None


_SNIPPET_PII_REDACTION_RULES: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"\b\d{12}\|[^\r\n]*"), "[CCCD_REDACTED]"),
    (
        re.compile(
            r"(?:cccd|cmnd|s[oố]\s*(?:cccd|cmnd|đ[iị]nh\s*danh|th[eẻ]\s*c[aă]n\s*c[uư][oớ]c))\s*[:#=-]?\s*[\d\s.-]{9,18}",
            re.IGNORECASE,
        ),
        "[ID_REDACTED]",
    ),
    (
        re.compile(
            r"(?:stk|s[oố]\s*(?:tk|t[aà]i\s*kho[aả]n|th[eẻ])|t[aà]i\s*kho[aả]n(?:\s*(?:ngu[oồ]n|đ[ií]ch|nh[aậ]n|chuy[eể]n))?|account(?:\s*no\.?)?)\s*[:#=-]?\s*(?:\d[\d\s.-]{6,22}\d)",
            re.IGNORECASE,
        ),
        "[STK_REDACTED]",
    ),
    (
        re.compile(
            r"(?:s[oố]\s*d[uư]|balance)\s*[:=-]?\s*[\d.,\s]+(?:vn[dđ]|đồng|dong|đ|d)?",
            re.IGNORECASE,
        ),
        "[BALANCE_REDACTED]",
    ),
    (re.compile(r"\b(?:\d{4}[\s-]){3}\d{4}\b"), "[CARD_REDACTED]"),
    (
        re.compile(r"(?<!\d)(?:\+?84|0)(?:[\s.-]?[235789])(?:[\s.-]?\d){7,9}(?!\d)"),
        "[PHONE_REDACTED]",
    ),
    (re.compile(r"(?<!\d)\d{12}(?!\d)"), "[ID_REDACTED]"),
    (re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"), "[EMAIL_REDACTED]"),
)

_GLUED_REF_SPLIT_RULES: tuple[tuple[re.Pattern[str], str], ...] = (
    # 1. Insert space before Vietnam TT78 e-invoice code glued onto preceding digits/letters
    (re.compile(r"(?<=[A-Z0-9])([1-6][CK]\d{2}[A-Z]{2,3}(?:[-\s/])?\d{4,8})", re.IGNORECASE), r" \1"),
    # 2. Insert space before TryVibe receipt code BL-YYYY-NNNNNN / BL20YYNNNNNN or TV-HMAC-...
    (re.compile(r"(?<=[A-Z0-9])(BL(?:-\d{4}-\d{6}|[-\s_]?20\d{2}[-\s_]?\d{4,8}))", re.IGNORECASE), r" \1"),
    (re.compile(r"(?<=[A-Z0-9])(TV[-\s_]?HMAC[-\s_]?[A-Z0-9]{4,8}[-\s_]?[A-Z0-9]{4}[-\s_]?\d{4})", re.IGNORECASE), r" \1"),
    # 3. Insert space before ORD/0RD order code glued after prefix like TT/CK/DON, and fix 0RD->ORD
    (re.compile(r"(?<=[A-Z0-9])(?:ORD|0RD)([-\s_]?(?:EX[-\s_]?[A-Z0-9]{4,10}|20\d{2}[-\s_]?[A-Z0-9]{3,14}))", re.IGNORECASE), r" ORD\1"),
    (re.compile(r"(?<![A-Z0-9])0RD([-\s_]?(?:EX[-\s_]?[A-Z0-9]{4,10}|20\d{2}[-\s_]?[A-Z0-9]{3,14}))", re.IGNORECASE), r"ORD\1"),
)


def _scrub_pii_from_snippet(raw: str, protected_refs: Sequence[str]) -> str | None:
    """Zero-PII sanitizer mirroring `@atelier/contracts` `scrubPiiFromSnippet` (max 240 chars)."""
    if not raw or not raw.strip():
        return None

    text = raw.strip()
    unique_refs = sorted({r for r in protected_refs if len(r) >= 6}, key=len, reverse=True)
    placeholders: list[tuple[str, str]] = []
    for idx, ref in enumerate(unique_refs):
        key = f"__TVREF{idx}__"
        pattern = re.compile(re.escape(ref), re.IGNORECASE)
        if pattern.search(text):
            text = pattern.sub(key, text)
            placeholders.append((key, ref))

    # Strip raw CCCD QR pipe payloads, labeled IDs, STKs, balances, cards, VN phones, 12-digit IDs, emails
    for pattern, repl in _SNIPPET_PII_REDACTION_RULES:
        text = pattern.sub(repl, text)

    def _replace_bare_digits(m: re.Match[str]) -> str:
        digits = m.group(1)
        if re.fullmatch(r"20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])", digits):
            return digits
        return "[STK_REDACTED]"

    text = re.sub(r"(?<!\d)(\d{8,20})(?!\d)", _replace_bare_digits, text)

    for key, ref in placeholders:
        text = text.replace(key, ref)

    normalized = re.sub(r"\s+", " ", text).strip()
    if not normalized:
        return None
    without_tags = re.sub(
        r"\[(?:CCCD|ID|STK|PHONE|CARD|EMAIL|BALANCE)_REDACTED\]", "", normalized
    )
    if not re.sub(r"[\s,.;:/|-]+", "", without_tags):
        return None
    return normalized[:240].strip()


def _split_glued_ocr_purchase_refs(text: str) -> str:
    """
    Separate structured TryVibe purchase codes when PP-OCRv4 drops inter-word spaces
    (e.g. `TT0RD2026001234BL20260084921C26TTR0000123` -> `TT ORD2026001234 BL2026008492 1C26TTR0000123`).
    """
    if not text:
        return ""
    out = text
    for pattern, repl in _GLUED_REF_SPLIT_RULES:
        out = pattern.sub(repl, out)
    return out


def extract_purchase_references_from_ocr(
    ocr_lines: Sequence[str],
    safe_qr_payloads: Sequence[str],
    *,
    receipt_verify_tokens: Sequence[str] = (),
    extracted_amount_vnd: int | None = None,
    is_sensitive_id_card: bool = False,
) -> dict[str, Any]:
    """
    Mirror `@atelier/contracts` `extractPurchaseReferences` in Python (100% Zero-PII).
    Normalizes hyphenless bank transfer memos (`ORD2026001234`, `BL2026008492` -> `BL-2026-008492`,
    `1C26TTR0000123`, `/bien-lai/<token>`), including space-dropped PP-OCRv4 runs.
    """
    if is_sensitive_id_card:
        return _empty_extracted_references()

    safe_lines = [line.strip() for line in (ocr_lines or []) if line and line.strip() and not _CCCD_QR_RE.match(line)]
    safe_qrs = [
        p.strip()
        for p in (safe_qr_payloads or [])
        if p and p.strip() and not _CCCD_QR_RE.match(p) and p.strip() != "VIETNAM_CCCD_QR_REDACTED"
    ]

    vietqr_memos: list[str] = []
    for qr in safe_qrs:
        memo = _extract_vietqr_purpose_memo(qr)
        if memo:
            _add_unique(vietqr_memos, memo)

    tokens: list[str] = []
    for tok in receipt_verify_tokens or []:
        _add_unique(tokens, tok)
    for src in [*safe_lines, *safe_qrs]:
        for m in _RECEIPT_VERIFY_QR_RE.finditer(src):
            tok = re.sub(r"[.,;:!?)]+$", "", m.group(1))
            if 8 <= len(tok) <= 180:
                _add_unique(tokens, tok)

    stripped_ocr = "\n".join(
        _split_glued_ocr_purchase_refs(_REF_VERIFY_URL_STRIP_RE.sub(" ", line))
        for line in safe_lines
    )
    combined_for_codes = "\n".join(
        [
            stripped_ocr,
            *(_split_glued_ocr_purchase_refs(_REF_VERIFY_URL_STRIP_RE.sub(" ", q)) for q in safe_qrs),
            *(_split_glued_ocr_purchase_refs(m) for m in vietqr_memos),
        ]
    )

    order_codes: list[str] = []
    compact_order_codes: list[str] = []
    receipt_numbers: list[str] = []
    compact_receipt_numbers: list[str] = []
    einvoice_numbers: list[str] = []
    compact_einvoice_numbers: list[str] = []
    verification_short_codes: list[str] = []

    def _add_einvoice(symbol: str, seq: str) -> None:
        _add_unique(einvoice_numbers, f"{symbol}{seq}")
        _add_unique(einvoice_numbers, f"{symbol}-{seq}")
        _add_unique(compact_einvoice_numbers, f"{symbol}{seq}")

    for regex in (_REF_HYPHENATED_ORDER_RE, _REF_COMPACT_ORDER_RE):
        for m in regex.finditer(combined_for_codes):
            matched = m.group(1)
            cands = _format_canonical_order_code_candidates(matched)
            if not cands:
                continue
            for cand in cands:
                _add_unique(order_codes, cand)
            _add_unique(compact_order_codes, _normalize_compact_reference(matched))

    for m in _REF_RECEIPT_NUM_RE.finditer(combined_for_codes):
        canonical = _format_canonical_receipt_number(m.group(1))
        if canonical:
            _add_unique(receipt_numbers, canonical)
            _add_unique(compact_receipt_numbers, _normalize_compact_reference(canonical))

    for regex in (_REF_EINVOICE_DIRECT_RE, _REF_EINVOICE_LABELED_RE):
        for m in regex.finditer(combined_for_codes):
            symbol = m.group(1).upper()
            seq = m.group(2)
            if symbol and seq:
                _add_einvoice(symbol, seq)

    # Cross-line e-invoice fallback (handles 2-column VAT headers where `Ký hiệu: 1C26TTR`
    # and `Số: 0000123` are separated by intervening left-column text lines)
    if not einvoice_numbers:
        sym_m = _REF_EINVOICE_SYMBOL_ONLY_RE.search(combined_for_codes)
        seq_m = _REF_EINVOICE_SEQ_ONLY_RE.search(combined_for_codes)
        if sym_m and seq_m:
            _add_einvoice(sym_m.group(1).upper(), seq_m.group(1))

    for m_hmac in _TV_HMAC_CODE_RE.finditer(combined_for_codes):
        canonical_hmac = _format_canonical_tv_hmac_code(m_hmac.group(1))
        if canonical_hmac:
            _add_unique(verification_short_codes, canonical_hmac)

    has_purchase_refs = bool(
        order_codes or receipt_numbers or einvoice_numbers or tokens or verification_short_codes
    )

    # Select transfer memo snippet (explicit memo label > VietQR memo > ref line)
    normalized_snippet_lines = [
        _split_glued_ocr_purchase_refs(_REF_VERIFY_URL_STRIP_RE.sub(" ", line)).strip()
        for line in safe_lines
    ]
    raw_snippet: str | None = None
    for idx, cleaned_line in enumerate(normalized_snippet_lines):
        m_memo = _REF_TRANSFER_MEMO_LABEL_RE.search(cleaned_line)
        if m_memo and m_memo.group(1).strip():
            raw_snippet = m_memo.group(1).strip()
            break
        if (
            re.fullmatch(
                r"(?:n[oộ]i\s*dung\s*(?:chuy[eể]n\s*kho[aả]n|giao\s*d[iị]ch|ck|thanh\s*to[aá]n)?|"
                r"di[eễ]n\s*gi[aả]i|l[oờ]i\s*nh[aắ]n|ghi\s*ch[uú]|"
                r"transfer\s*content|remark|description|memo)\s*[:=-]?",
                cleaned_line,
                flags=re.IGNORECASE,
            )
            and idx + 1 < len(normalized_snippet_lines)
        ):
            raw_snippet = normalized_snippet_lines[idx + 1]
            break

    if raw_snippet is None and vietqr_memos:
        raw_snippet = vietqr_memos[0]

    if raw_snippet is None and has_purchase_refs:
        non_pii_lines = [
            line
            for line in normalized_snippet_lines
            if not _REF_PII_ONLY_LINE_RE.match(line)
        ]
        ref_lines = [
            line
            for line in non_pii_lines
            if re.search(
                r"(?:ORD|AT|TX)[-\s_]?20\d{2}|(?:ORD|AT|TX)-EX-|BL(?:-\d{4}-\d{6}|[-\s_]?20\d{2})|TV[-\s_]?HMAC[-\s_]?[A-Z0-9]{4,8}|[1-6][CK]\d{2}[A-Z]{2,3}",
                line,
                flags=re.IGNORECASE,
            )
        ]
        if ref_lines:
            raw_snippet = " | ".join(ref_lines)

    protected_refs = [
        *order_codes,
        *compact_order_codes,
        *receipt_numbers,
        *compact_receipt_numbers,
        *einvoice_numbers,
        *compact_einvoice_numbers,
        *verification_short_codes,
    ]
    snippet = _scrub_pii_from_snippet(raw_snippet, protected_refs) if raw_snippet else None

    return {
        "orderCodes": order_codes,
        "compactOrderCodes": compact_order_codes,
        "receiptNumbers": receipt_numbers,
        "compactReceiptNumbers": compact_receipt_numbers,
        "einvoiceNumbers": einvoice_numbers,
        "compactEinvoiceNumbers": compact_einvoice_numbers,
        "receiptVerifyTokens": tokens,
        "verificationShortCodes": verification_short_codes,
        "transferContentSnippet": snippet,
        "extractedAmountVnd": extracted_amount_vnd,
    }


