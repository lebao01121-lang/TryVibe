from __future__ import annotations

import asyncio
import base64
import io
import logging
import os
import re
import threading
import time
from pathlib import Path
from typing import Any, Callable, Literal, Sequence

import cv2
import numpy as np
from PIL import Image, ImageOps

from app.config import get_settings
from app.services import receipt_vn_patterns as _vn_pat
from app.services.receipt_image_quality import (
    _apply_gaussian_blur_privacy_box,
    _detect_faces_yunet_cpu,
    _detect_tryvibe_soft_receipt_geometric_fallback,
    _encode_clean_original_no_exif,
    _encode_clean_png_no_exif,
    _parse_exif_datetime,
    _to_grayscale,
    compute_phash_64bit,
    evaluate_image_quality,
    hamming_distance_64bit,
    inspect_exif_tampering,
    validate_receipt_magic_bytes,
)

globals().update({k: v for k, v in vars(_vn_pat).items() if not k.startswith("__")})

logger = logging.getLogger("atelier.ai_tryon.receipt_forensics")

_OCR_LOCK = threading.Lock()
_CACHED_OCR_ENGINE: dict[str, Any] = {}
_PREWARMED_OCR_DIRS: set[str] = set()


def _normalize_bbox_xyxy(bbox: Any) -> tuple[int, int, int, int] | None:
    """Accept either RapidOCR 4-point polygon `[[x,y],...]` or flat `[x1,y1,x2,y2]`."""
    if bbox is None:
        return None
    if (
        isinstance(bbox, (list, tuple))
        and len(bbox) == 4
        and all(isinstance(v, (int, float, np.number)) for v in bbox)
    ):
        x1, y1, x2, y2 = (int(round(float(v))) for v in bbox)
        return (min(x1, x2), min(y1, y2), max(x1, x2), max(y1, y2))
    if isinstance(bbox, (list, tuple, np.ndarray)) and len(bbox) >= 3:
        xs: list[float] = []
        ys: list[float] = []
        for pt in bbox:
            if isinstance(pt, (list, tuple, np.ndarray)) and len(pt) >= 2:
                xs.append(float(pt[0]))
                ys.append(float(pt[1]))
        if xs and ys:
            return (
                int(round(min(xs))),
                int(round(min(ys))),
                int(round(max(xs))),
                int(round(max(ys))),
            )
    return None


def _parse_vnd_amount(raw_number: str) -> int | None:
    cleaned = raw_number.strip()
    # Handle trailing fractional decimals like 1,850,000.00 or 1.850.000,00 or 4 500 000.00
    if re.search(r"[.,]\d{2}$", cleaned):
        head = cleaned[:-3]
        if re.search(r"(?:[.,]|\s)\d{3}$", head):
            cleaned = head
    digits = re.sub(r"\D", "", cleaned)
    if not digits:
        return None
    value = int(digits)
    if 1_000 <= value <= 5_000_000_000:
        return value
    return None


def _parse_ocr_entries(ocr_items: Sequence[Any]) -> list[dict[str, Any]]:
    """
    Normalize OCR items into structured entries preserving BOTH original text and
    accent-stripped lowercase Vietnamese text. Accepts RapidOCR `(bbox, text, score)`
    tuples as well as plain string lines (for unit testing or boxless OCR streams).
    """
    entries: list[dict[str, Any]] = []
    for raw_item in ocr_items or []:
        xyxy: tuple[int, int, int, int] | None = None
        text = ""
        score = 1.0
        if isinstance(raw_item, str):
            text = raw_item.strip()
        elif isinstance(raw_item, dict):
            xyxy = _normalize_bbox_xyxy(raw_item.get("bbox") or raw_item.get("xyxy"))
            text = str(raw_item.get("text") or "").strip()
            raw_score = raw_item.get("score")
            score = float(raw_score) if raw_score is not None else 1.0
        elif isinstance(raw_item, (list, tuple)) and len(raw_item) >= 2:
            xyxy = _normalize_bbox_xyxy(raw_item[0])
            text = str(raw_item[1] or "").strip()
            score = float(raw_item[2]) if len(raw_item) >= 3 and raw_item[2] is not None else 1.0
        else:
            continue

        text = text.replace("\u00a0", " ").replace("\u200b", "").replace("\ufeff", "").strip()
        if not text:
            continue
        entries.append(
            {
                "xyxy": xyxy,
                "text": text,
                "folded": normalize_vn_ocr_text(text),
                "score": score,
            }
        )
    return entries


def _find_same_row_neighbors(
    idx: int,
    entries: list[dict[str, Any]],
) -> list[int]:
    """Find OCR boxes aligned horizontally to the right of `entries[idx]` on the same row."""
    src = entries[idx]
    if src["xyxy"] is None:
        return []
    sx1, sy1, sx2, sy2 = src["xyxy"]
    s_cy = (sy1 + sy2) * 0.5
    s_h = max(1, sy2 - sy1)
    candidates: list[tuple[int, int]] = []

    for j, other in enumerate(entries):
        if j == idx or other["xyxy"] is None:
            continue
        ox1, oy1, ox2, oy2 = other["xyxy"]
        o_cy = (oy1 + oy2) * 0.5
        o_h = max(1, oy2 - oy1)
        row_tol = max(s_h, o_h) * 0.65
        if abs(s_cy - o_cy) <= row_tol and ox1 >= sx1 - 10 and ox2 > sx2:
            candidates.append((ox1 - sx2, j))

    candidates.sort(key=lambda pair: pair[0])
    return [j for _, j in candidates]


def _find_stacked_below_neighbors(
    idx: int,
    entries: list[dict[str, Any]],
) -> list[int]:
    """Find closely stacked OCR value boxes positioned directly beneath a label box."""
    src = entries[idx]
    if src["xyxy"] is None:
        return []
    sx1, sy1, sx2, sy2 = src["xyxy"]
    s_h = max(1, sy2 - sy1)
    candidates: list[tuple[int, int]] = []

    for j, other in enumerate(entries):
        if j == idx or other["xyxy"] is None:
            continue
        ox1, oy1, ox2, oy2 = other["xyxy"]
        o_h = max(1, oy2 - oy1)
        dy = oy1 - sy2
        max_gap = max(s_h, o_h) * 1.4
        horizontal_overlap = min(sx2, ox2) >= max(sx1, ox1) - 24
        if -4 <= dy <= max_gap and horizontal_overlap:
            candidates.append((dy, j))

    candidates.sort(key=lambda pair: pair[0])
    return [j for _, j in candidates[:1]]


def _iter_account_digit_runs(text: str):
    """Yield `(match, digits)` for 8-19 digit runs that are not calendar dates or timestamps."""
    for match in _DIGIT_GROUP_RE.finditer(text):
        raw = match.group(1).strip()
        if _ISO_OR_CAL_DATE_RE.match(raw):
            continue
        digits = re.sub(r"\D", "", raw)
        if 8 <= len(digits) <= 19 and not _is_timestamp_digits(digits):
            yield match, digits


def _extract_account_digits_from_text(text: str) -> list[str]:
    """Extract candidate 8-19 digit account/card numbers excluding dates, currency amounts, refs, and tx refs."""
    # VND amounts go first so "1.850.000 VND" isn't treated as STK
    return [digits for _, digits in _iter_account_digit_runs(_strip_all(text, _ACCOUNT_DIGIT_NOISE_RES))]


def _char_visual_weight(ch: str) -> float:
    """Approximate proportional font advance width for horizontal sub-box slicing."""
    if ch in " .,:;|!`'\"()[]":
        return 0.55
    if ch in "ilIjtfr":
        return 0.65
    return 1.0


def _compute_account_prefix_subbox(
    xyxy: tuple[int, int, int, int] | None,
    text: str,
) -> tuple[int, int, int, int] | None:
    """
    Compute the horizontal prefix sub-box of an OCR bank account / card box so ONLY
    the leading digits are visually redacted while the last 4 digits remain crisp and
    untouched. Operates in the straightened (upright) OCR coordinate frame.
    """
    if xyxy is None or not text:
        return xyxy

    x1, y1, x2, y2 = xyxy
    box_w = x2 - x1
    if box_w <= 8 or y2 <= y1:
        return xyxy

    # Find the account/card digit run inside the original text
    best_match: re.Match[str] | None = None
    best_digits_len = 0
    for match, digits in _iter_account_digit_runs(text):
        if len(digits) > best_digits_len:
            best_digits_len = len(digits)
            best_match = match

    if best_match is None or best_digits_len <= 4:
        return xyxy

    # Locate the exact character index where the last 4 digits begin
    span_start = best_match.start(1)
    span_end = best_match.end(1)
    seen_digits = 0
    last4_start_idx = span_start
    for i in range(span_end - 1, span_start - 1, -1):
        if text[i].isdigit():
            seen_digits += 1
            if seen_digits == 4:
                last4_start_idx = i
                break

    if last4_start_idx <= span_start:
        return xyxy

    # Compute visual-width cumulative offsets across the string
    weights = [_char_visual_weight(ch) for ch in text]
    total_w = sum(weights)
    if total_w <= 0.0:
        return xyxy

    # If the box contains ONLY the account number (or minimal leading space), start at x1
    if span_start <= 1:
        start_ratio = 0.0
    else:
        raw_start_ratio = sum(weights[:span_start]) / total_w
        start_ratio = max(0.0, raw_start_ratio - 0.015)

    end_ratio = sum(weights[:last4_start_idx]) / total_w
    if end_ratio <= start_ratio + 0.05:
        return xyxy

    prefix_x1 = x1 + int(round(box_w * start_ratio))
    prefix_x2 = x1 + int(round(box_w * end_ratio))
    prefix_x1 = max(x1, min(x2 - 2, prefix_x1))
    prefix_x2 = max(prefix_x1 + 2, min(x2 - 2, prefix_x2))
    return (prefix_x1, y1, prefix_x2, y2)


def _compute_street_address_subbox(
    xyxy: tuple[int, int, int, int] | None,
    text: str,
    folded: str,
) -> tuple[int, int, int, int] | None:
    """
    Compute horizontal street/house-number sub-box for an address OCR line on a receipt:
    when the line contains both a street/house segment AND a `, Phường/Quận/Tỉnh/TP...`
    administrative suffix, redact ONLY the street/house segment while keeping Ward/District/City
    visible for `ORDER_STAFF`. Falls back to the full address value box when no comma split exists.
    """
    if xyxy is None or not text:
        return xyxy

    x1, y1, x2, y2 = xyxy
    box_w = x2 - x1
    if box_w <= 12 or y2 <= y1:
        return xyxy

    weights = [_char_visual_weight(ch) for ch in text]
    total_w = sum(weights)
    if total_w <= 0.0:
        return xyxy

    # Locate optional "Địa chỉ:" / "Địa chỉ (Address):" prefix in original text
    start_char_idx = 0
    if ":" in text:
        colon_pos = text.find(":")
        left_folded = normalize_vn_ocr_text(text[:colon_pos])
        if re.search(r"\b(?:dia\s*chi|so\s*nha|noi\s*nhan)\b", left_folded):
            start_char_idx = colon_pos + 1
            while start_char_idx < len(text) and text[start_char_idx].isspace():
                start_char_idx += 1

    # Locate Ward/District/City boundary after a comma in original text
    end_char_idx = len(text)
    comma_positions = [i for i, ch in enumerate(text) if ch == "," and i > start_char_idx + 2]
    for c_pos in comma_positions:
        tail_folded = normalize_vn_ocr_text(text[c_pos:])
        if _WARD_OR_DISTRICT_SPLIT_RE.match(tail_folded):
            end_char_idx = c_pos
            break

    if start_char_idx == 0 and end_char_idx >= len(text):
        return xyxy
    if end_char_idx <= start_char_idx + 1:
        return xyxy

    start_ratio = 0.0 if start_char_idx <= 1 else max(0.0, sum(weights[:start_char_idx]) / total_w - 0.01)
    end_ratio = 1.0 if end_char_idx >= len(text) else min(1.0, sum(weights[:end_char_idx]) / total_w + 0.005)
    if end_ratio <= start_ratio + 0.05:
        return xyxy

    sub_x1 = max(x1, min(x2 - 2, x1 + int(round(box_w * start_ratio))))
    sub_x2 = max(sub_x1 + 2, min(x2, x1 + int(round(box_w * end_ratio))))
    return (sub_x1, y1, sub_x2, y2)


def _entry_has_protected_receipt_anchor(text: str, folded: str, *, is_balance: bool) -> bool:
    """Identify OCR entries whose pixels MUST NEVER be clipped by adjacent PII redaction padding."""
    if _any_match(
        (*_PURCHASE_REF_RES, _REF_EINVOICE_SYMBOL_ONLY_RE, _DIRECT_TX_REF_RE, _RECEIPT_VERIFY_QR_RE), text
    ):
        return True
    if not is_balance and (
        _VND_AMOUNT_RE.search(text)
        or _GRAND_TOTAL_AMOUNT_LABEL_RE.search(folded)
        or _AMOUNT_LABEL_RE.search(folded)
        or _LINE_ITEM_AMOUNT_LABEL_RE.search(folded)
    ):
        return True
    if _REF_TRANSFER_MEMO_LABEL_RE.search(text) or _PAYMENT_CONTEXT_RE.search(folded):
        return True
    if _PRODUCT_OR_SKU_PROTECTED_RE.search(folded):
        return True
    return False


def _clip_redaction_box_away_from_protected(
    cand_box: tuple[int, int, int, int],
    protected_boxes: Sequence[tuple[int, int, int, int]],
    *,
    safe_margin: int = 2,
    img_w: int,
    img_h: int,
) -> tuple[int, int, int, int] | None:
    """
    Trim a padded redaction rectangle so it NEVER overlaps or clips any protected
    bounding box (`ORD-...`, `BL-...`, `TV-HMAC-...`, `1C26TTR...`, product names,
    transfer content, QR verify codes, or transaction amounts).
    """
    rx1, ry1, rx2, ry2 = cand_box
    for px1_raw, py1_raw, px2_raw, py2_raw in protected_boxes:
        px1 = max(0, px1_raw - safe_margin)
        py1 = max(0, py1_raw - safe_margin)
        px2 = min(img_w - 1, px2_raw + safe_margin)
        py2 = min(img_h - 1, py2_raw + safe_margin)

        if rx2 < px1 or rx1 > px2 or ry2 < py1 or ry1 > py2:
            continue

        # Overlap exists: trim along the axis with the clean center separation
        r_cx = (rx1 + rx2) * 0.5
        r_cy = (ry1 + ry2) * 0.5
        p_cx = (px1 + px2) * 0.5
        p_cy = (py1 + py2) * 0.5

        overlap_x = min(rx2, px2) - max(rx1, px1)
        overlap_y = min(ry2, py2) - max(ry1, py1)

        if overlap_y <= overlap_x:
            if r_cy < p_cy and ry1 < py1:
                ry2 = min(ry2, py1 - 1)
            elif r_cy >= p_cy and ry2 > py2:
                ry1 = max(ry1, py2 + 1)
        else:
            if r_cx < p_cx and rx1 < px1:
                rx2 = min(rx2, px1 - 1)
            elif r_cx >= p_cx and rx2 > px2:
                rx1 = max(rx1, px2 + 1)

        if rx2 <= rx1 or ry2 <= ry1:
            return None

    return (rx1, ry1, rx2, ry2)


def _is_pii_shaped_token(
    token: str,
    known_account_digits: set[str] | None = None,
) -> bool:
    """Strictly reject VN phones (`0\\d{9}`, `+84...`), 12-digit CCCDs, cards, and known STKs."""
    cleaned = (token or "").strip()
    if not cleaned:
        return True
    if re.fullmatch(r"\+?84[\s.-]?[35789]\d{8}", cleaned):
        return True
    digits_only = re.sub(r"\D", "", cleaned)
    has_letters = any(ch.isalpha() for ch in cleaned)
    if not has_letters:
        if re.fullmatch(r"0\d{9}", digits_only):
            return True
        if re.fullmatch(r"\d{12}", digits_only):
            return True
        if re.fullmatch(r"84[35789]\d{8}", digits_only):
            return True
        if 13 <= len(digits_only) <= 19 and (
            _NAPAS_CARD_RE.match(digits_only) or _passes_luhn(digits_only)
        ):
            return True
        if known_account_digits and digits_only in known_account_digits:
            return True
    return False


def _extract_order_code(text: str) -> str | None:
    """Detect order codes like `ORD-2026-8821`, tolerating minor OCR spaces around hyphens."""
    for pattern in (_ORDER_CODE_ORD_PRIORITY_RE, _ORDER_CODE_RE):
        for match in pattern.finditer(text):
            normalized = re.sub(r"\s+", "", match.group(1)).upper()
            if any(ch.isdigit() for ch in normalized) and len(normalized) >= 6:
                return normalized[:64]
    return None


def _extract_after_label_original(
    original_text: str,
    folded_text: str,
    label_re: re.Pattern[str],
) -> str:
    """Extract the value portion following a matched Vietnamese label while preserving original case."""
    if ":" in original_text:
        left, right = original_text.split(":", 1)
        if label_re.search(normalize_vn_ocr_text(left)):
            return right.strip()

    match = label_re.search(folded_text)
    if not match:
        return ""
    prefix_tokens = folded_text[: match.end()].split()
    orig_tokens = original_text.split()
    if len(orig_tokens) > len(prefix_tokens):
        return " ".join(orig_tokens[len(prefix_tokens) :]).strip()
    return ""


def _scrub_receiver_name_hint(raw_value: str) -> str | None:
    """Scrub any embedded phone/CCCD/account digit runs (>= 8 digits) and cap at 120 chars."""
    if not raw_value:
        return None
    cleaned = _strip_all(raw_value, (_VN_PHONE_RE, _PII_DIGIT_RUN_RE, _MASKED_LAST4_RE, _VND_AMOUNT_RE))
    cleaned = re.sub(r"\s+", " ", cleaned).strip(" :-|,./()[]{}")
    if len(re.findall(r"[A-Za-zÀ-ỹ]", cleaned)) < 2:
        return None
    return cleaned[:120]


def _extract_timestamp_from_text(text: str) -> tuple[str | None, bool]:
    """Return `(timestamp_text, has_time)` from an OCR line."""
    dt_match = _TX_DATETIME_RE.search(text)
    if dt_match:
        return re.sub(r"\s+", " ", dt_match.group(0)).strip()[:64], True
    date_match = _TX_DATE_ONLY_RE.search(text)
    if date_match:
        return date_match.group(1).strip()[:64], False
    return None, False


def _is_other_field_label(folded: str) -> bool:
    return _any_match(
        (_BALANCE_LABEL_RE, _FEE_LABEL_RE, _AMOUNT_LABEL_RE, _TX_REF_LABEL_RE, _ACCOUNT_LABEL_RE), folded
    )


def _analyze_ocr_entries(
    entries: list[dict[str, Any]],
) -> tuple[
    dict[str, Any],
    dict[str, Any],
    list[tuple[int, int, int, int]],
    list[dict[str, Any]],
]:
    """
    Core CPU-only multi-signal Vietnamese receipt classifier, PII-safe field extractor,
    and fine-grained PII redaction box locator (full-box phone/CCCD/balance/address +
    partial-prefix STK leaving last 4 digits crisp).
    Returns `(receipt_extraction, legacy_ocr_extracted, sensitive_boxes, redaction_targets)`.
    """
    masked_account_hints: list[str] = []
    seen_hints: set[str] = set()
    known_account_digits: set[str] = set()
    sensitive_boxes: list[tuple[int, int, int, int]] = []
    seen_boxes: set[tuple[int, int, int, int]] = set()
    redaction_targets: list[dict[str, Any]] = []
    seen_target_keys: set[tuple[tuple[int, int, int, int], str, bool]] = set()
    full_box_entry_indices: set[int] = set()

    def _add_sensitive_target(
        xyxy: tuple[int, int, int, int] | None,
        region: str,
        *,
        partial_prefix: bool = False,
        entry_idx: int | None = None,
        exact_bounds: bool = False,
    ) -> None:
        if xyxy is None:
            return
        if not partial_prefix and entry_idx is not None:
            full_box_entry_indices.add(entry_idx)
        key = (xyxy, region, partial_prefix)
        if key not in seen_target_keys:
            seen_target_keys.add(key)
            redaction_targets.append(
                {
                    "box": xyxy,
                    "region": region,
                    "partial_prefix": partial_prefix,
                    "entry_idx": entry_idx,
                    "exact_bounds": exact_bounds,
                }
            )
        if xyxy not in seen_boxes:
            seen_boxes.add(xyxy)
            sensitive_boxes.append(xyxy)

    def _add_account_hint(digits: str) -> None:
        known_account_digits.add(digits)
        if len(digits) >= 4:
            hint = f"****{digits[-4:]}"
            if hint not in seen_hints:
                seen_hints.add(hint)
                masked_account_hints.append(hint)

    # Pre-scan structured TryVibe soft-receipt section anchors (for seller-header exclusion & customer table detection)
    tryvibe_title_y1: int | None = None
    has_tryvibe_cust_hdr = False
    has_tryvibe_items_hdr = False
    for _e in entries:
        _f = _e["folded"]
        if _TRYVIBE_RECEIPT_TITLE_RE.search(_f) and _e["xyxy"] is not None:
            if tryvibe_title_y1 is None or _e["xyxy"][1] < tryvibe_title_y1:
                tryvibe_title_y1 = _e["xyxy"][1]
        if _TRYVIBE_CUST_SECTION_HDR_RE.search(_f):
            has_tryvibe_cust_hdr = True
        if _TRYVIBE_ITEMS_SECTION_HDR_RE.search(_f):
            has_tryvibe_items_hdr = True
    has_tryvibe_customer_table = has_tryvibe_cust_hdr and has_tryvibe_items_hdr

    # ------------------------------------------------------------------
    # Pass 1: Identify PII boxes & excluded amount lines
    #   - Full-box blur+shield: VN/general phones, emails, CCCD, Bank Balance, Customer Address
    #   - Partial-prefix blur+shield (keeps last 4 digits crisp!): STK / Bank Card
    #   - Label-Anchored Row-Right projection when OCR misses small/placeholder values
    #   - STRICTLY EXCLUDE seller legal header/footer, Balance/Fee lines from amount, and protected refs
    # ------------------------------------------------------------------
    balance_indices: set[int] = set()
    fee_indices: set[int] = set()
    account_indices: set[int] = set()
    pending_row_right_labels: list[dict[str, Any]] = []

    def _add_account_target(i: int, digits_list: Sequence[str]) -> None:
        account_indices.add(i)
        _add_sensitive_target(
            _compute_account_prefix_subbox(entries[i]["xyxy"], entries[i]["text"]),
            "BANK_ACCOUNT_PREFIX",
            partial_prefix=True,
            entry_idx=i,
        )
        for digits in digits_list:
            _add_account_hint(digits)

    def _scan_label_neighbors(
        label_idx: int,
        predicate: Callable[[dict[str, Any]], bool],
        *,
        has_inline: bool,
    ) -> list[int]:
        row_hits = [n for n in _find_same_row_neighbors(label_idx, entries) if predicate(entries[n])]
        if row_hits or has_inline:
            return row_hits
        return [
            b
            for b in _find_stacked_below_neighbors(label_idx, entries)
            if not _is_other_field_label(entries[b]["folded"]) and predicate(entries[b])
        ]

    def _queue_row_right(label_idx: int, region: str) -> None:
        box = entries[label_idx]["xyxy"]
        if box is not None:
            pending_row_right_labels.append({"label_idx": label_idx, "label_box": box, "region": region})

    for idx, entry in enumerate(entries):
        folded = entry["folded"]
        text = entry["text"]

        # 1a. Bank balance detection (full-box mask & exclude from transfer amount)
        if _BALANCE_LABEL_RE.search(folded):
            balance_indices.add(idx)
            has_digits = bool(re.search(r"\d", text))
            if has_digits:
                _add_sensitive_target(entry["xyxy"], "BANK_BALANCE", entry_idx=idx)
            for n_idx in _scan_label_neighbors(idx, lambda e: bool(re.search(r"\d", e["text"])), has_inline=has_digits):
                balance_indices.add(n_idx)
                _add_sensitive_target(entries[n_idx]["xyxy"], "BANK_BALANCE", entry_idx=n_idx)

        # 1a-fee. Transaction fee lines (exclude from transfer amount; NOT PII so do not mask)
        if _FEE_LABEL_RE.search(folded):
            fee_indices.add(idx)
            has_fee_digits = bool(re.search(r"\d", text))
            fee_indices.update(
                _scan_label_neighbors(
                    idx,
                    lambda e: bool(re.search(r"\d", e["text"]) or "mien phi" in e["folded"]),
                    has_inline=has_fee_digits,
                )
            )

        # 1b. Contextual Bank Account / STK / Card detection (partial-prefix keeps last 4 digits crisp!)
        if _ACCOUNT_LABEL_RE.search(folded):
            acct_digits = _extract_account_digits_from_text(text)
            if acct_digits:
                _add_account_target(idx, acct_digits)
            for n_idx in _scan_label_neighbors(
                idx, lambda e: bool(_extract_account_digits_from_text(e["text"])), has_inline=bool(acct_digits)
            ):
                _add_account_target(n_idx, _extract_account_digits_from_text(entries[n_idx]["text"]))

        # 1c. Standalone Luhn-valid / NAPAS 9704 cards or unlabeled 10-19 digit bank accounts
        # (refs/dates/amounts stripped; the same scrubbed text feeds the 1e general-phone scan)
        ref_free_text = _strip_all(text, _CARD_PHONE_NOISE_RES)
        if not _TX_REF_LABEL_RE.search(folded) and not _CCCD_LABEL_RE.search(folded) and not _PHONE_LABEL_RE.search(folded):
            for match in _DIGIT_GROUP_RE.finditer(ref_free_text):
                raw_span = match.group(1).strip()
                if _ISO_OR_CAL_DATE_RE.match(raw_span):
                    continue
                digits = re.sub(r"\D", "", raw_span)
                if _is_timestamp_digits(digits):
                    continue
                is_vn_phone = bool(re.fullmatch(r"0[35789]\d{8}", digits) or re.fullmatch(r"84[35789]\d{8}", digits))
                is_cccd_12 = bool(re.fullmatch(r"0\d{11}", digits))
                if is_vn_phone or is_cccd_12:
                    continue
                is_card = (
                    13 <= len(digits) <= 19
                    and (_NAPAS_CARD_RE.match(digits) or _passes_luhn(digits))
                )
                is_unlabeled_stk = (
                    10 <= len(digits) <= 19
                    and not digits.startswith("0")
                    and not _AMOUNT_LABEL_RE.search(folded)
                    and not _BALANCE_LABEL_RE.search(folded)
                    and not _FEE_LABEL_RE.search(folded)
                )
                if is_card or is_unlabeled_stk:
                    _add_account_target(idx, (digits,))

        # 1d. VN CCCD (standalone 12-digit 0xxxxxxxxxxx or contextual 9-12 digits)
        if _STANDALONE_CCCD_RE.search(text):
            _add_sensitive_target(entry["xyxy"], "ID_NUMBER", entry_idx=idx)
        elif _CCCD_LABEL_RE.search(folded):
            if re.search(r"\d(?:[\s-]?\d){8,11}", text):
                _add_sensitive_target(entry["xyxy"], "ID_NUMBER", entry_idx=idx)
            for neighbor_idx in _find_same_row_neighbors(idx, entries):
                if re.search(r"\d(?:[\s-]?\d){8,11}", entries[neighbor_idx]["text"]):
                    _add_sensitive_target(entries[neighbor_idx]["xyxy"], "ID_NUMBER", entry_idx=neighbor_idx)

        # 1e. VN Phone numbers + general 10-11 digit phone numbers starting with 0 (e.g. 0000000000, 024...)
        # Avoid false-positive masking of 10-digit company Tax IDs (`Mã số thuế: 03...`), seller hotlines,
        # or Order/Receipt/E-Invoice/Amount strings.
        is_seller_entry = bool(_SELLER_HEADER_OR_FOOTER_RE.search(folded))
        if (
            not is_seller_entry
            and entry["xyxy"] is not None
            and tryvibe_title_y1 is not None
            and entry["xyxy"][3] < tryvibe_title_y1 - 4
            and not _PHONE_LABEL_RE.search(folded)
            and not _CUSTOMER_ADDRESS_LABEL_RE.search(folded)
        ):
            # Top seller letterhead block above TryVibe receipt title banner
            is_seller_entry = True
        if (
            not is_seller_entry
            and entry["xyxy"] is not None
            and tryvibe_title_y1 is not None
            and entry["xyxy"][3] < tryvibe_title_y1 - 4
            and re.search(r"(?:website|hotline|email|tru\s*so|trang\s*tien|hoan\s*kiem)", folded)
        ):
            is_seller_entry = True

        is_tax_id_only_line = bool(
            _TAX_ID_LABEL_RE.search(folded) and not _CUSTOMER_PHONE_LABEL_RE.search(folded)
        )
        has_vn_or_general_phone = bool(
            _VN_PHONE_RE.search(text)
            or (
                _GENERAL_ZERO_PHONE_RE.search(ref_free_text)
                and not _STANDALONE_CCCD_RE.search(ref_free_text)
                and not _AMOUNT_LABEL_RE.search(folded)
                and not _BALANCE_LABEL_RE.search(folded)
                and not _FEE_LABEL_RE.search(folded)
                and not _TX_REF_LABEL_RE.search(folded)
            )
        )
        if not is_tax_id_only_line and not is_seller_entry and has_vn_or_general_phone:
            _add_sensitive_target(entry["xyxy"], "PHONE", entry_idx=idx)

        is_customer_phone_label = bool(
            _CUSTOMER_PHONE_LABEL_RE.search(folded)
            and not is_seller_entry
            and "hotline" not in folded
        )
        if is_customer_phone_label:
            entry_no_amount = _VND_AMOUNT_RE.sub(" ", text)
            has_inline_phone_value = bool(
                _VN_PHONE_RE.search(text)
                or _GENERAL_ZERO_PHONE_RE.search(ref_free_text)
                or re.search(r"\d(?:[\s.-]?\d){7,11}", entry_no_amount)
            )
            if has_inline_phone_value:
                _add_sensitive_target(entry["xyxy"], "PHONE", entry_idx=idx)
            row_neighbors = _find_same_row_neighbors(idx, entries)
            matched_phone_neighbor = False
            for neighbor_idx in row_neighbors:
                neighbor_text = entries[neighbor_idx]["text"]
                neighbor_folded = entries[neighbor_idx]["folded"]
                if _is_other_field_label(neighbor_folded):
                    continue
                neighbor_no_amount = _VND_AMOUNT_RE.sub(" ", neighbor_text)
                if (
                    _VN_PHONE_RE.search(neighbor_text)
                    or _GENERAL_ZERO_PHONE_RE.search(neighbor_no_amount)
                    or re.search(r"\d(?:[\s.-]?\d){7,11}", neighbor_no_amount)
                    or (
                        not has_inline_phone_value
                        and not _ORDER_CODE_RE.search(neighbor_text)
                        and not _REF_RECEIPT_NUM_RE.search(neighbor_text)
                        and not _VND_AMOUNT_RE.search(neighbor_text)
                    )
                ):
                    _add_sensitive_target(entries[neighbor_idx]["xyxy"], "PHONE", entry_idx=neighbor_idx)
                    matched_phone_neighbor = True
            if not has_inline_phone_value and not matched_phone_neighbor:
                # Label-Anchored Row-Right projection when OCR missed small/placeholder phone value (e.g. 0000000000)
                _queue_row_right(idx, "PHONE")

        # 1f. Private residential addresses (never mask seller header or pure purchase-reference lines)
        has_purchase_ref_in_line = _any_match(_PURCHASE_REF_RES, text)
        is_addr_label = bool(
            _CUSTOMER_ADDRESS_LABEL_RE.search(folded)
            and not is_seller_entry
            and not has_purchase_ref_in_line
        )
        is_addr_value = bool(
            _PRIVATE_ADDRESS_RE.search(folded)
            and not is_seller_entry
            and not has_purchase_ref_in_line
        )
        if is_addr_label or is_addr_value:
            row_neighbors = [
                n_idx
                for n_idx in _find_same_row_neighbors(idx, entries)
                if not _is_other_field_label(entries[n_idx]["folded"])
                and not _SELLER_HEADER_OR_FOOTER_RE.search(entries[n_idx]["folded"])
                and not _any_match(_PURCHASE_REF_RES, entries[n_idx]["text"])
            ]
            # Check if this entry is a pure label cell (e.g. "Địa chỉ (Address)" / "Dja chi(Asd)")
            after_addr_colon = text.split(":", 1)[1].strip() if ":" in text else ""
            addr_stripped_label = re.sub(
                r"^(?:dia\s*chi|dja\s*chi|d[ji1l]a\s*ch[i1l]|so\s*nha|noi\s*nhan|dia\s*chi\s*giao\s*hang)\s*(?:\([^)]{0,16}\))?\s*[:=-]?\s*",
                "",
                folded,
            ).strip()
            is_pure_addr_label = bool(is_addr_label and len(addr_stripped_label) < 4 and not after_addr_colon)

            if is_pure_addr_label:
                if row_neighbors:
                    for neighbor_idx in row_neighbors:
                        # Full-box redact customer address cell to the right of Địa chỉ label
                        _add_sensitive_target(
                            entries[neighbor_idx]["xyxy"],
                            "ADDRESS",
                            partial_prefix=False,
                            entry_idx=neighbor_idx,
                        )
                else:
                    _queue_row_right(idx, "ADDRESS")
            else:
                # Single-box inline "Địa chỉ: 123 ..., Phường ..." outside TryVibe customer table keeps
                # street-prefix subbox; standalone address value lines redact full box!
                use_street_subbox = bool(
                    not has_tryvibe_customer_table
                    and not row_neighbors
                    and ":" in text
                    and _CUSTOMER_ADDRESS_LABEL_RE.search(normalize_vn_ocr_text(text.split(":", 1)[0]))
                )
                addr_box = (
                    _compute_street_address_subbox(entry["xyxy"], text, folded)
                    if use_street_subbox
                    else entry["xyxy"]
                )
                _add_sensitive_target(
                    addr_box,
                    "ADDRESS",
                    partial_prefix=(addr_box != entry["xyxy"]),
                    entry_idx=idx,
                )
                for neighbor_idx in row_neighbors:
                    _add_sensitive_target(
                        entries[neighbor_idx]["xyxy"],
                        "ADDRESS",
                        partial_prefix=False,
                        entry_idx=neighbor_idx,
                    )

        # 1g. Customer Emails (standard emails + OCR-noisy *gmail.com/*yahoo.* + label-anchored row-right)
        has_email_value = bool(
            not is_seller_entry
            and not has_purchase_ref_in_line
            and (_STANDARD_EMAIL_RE.search(text) or _OCR_NOISY_EMAIL_RE.search(text))
        )
        if has_email_value:
            _add_sensitive_target(entry["xyxy"], "EMAIL", entry_idx=idx)

        is_customer_email_label = bool(
            _CUSTOMER_EMAIL_LABEL_RE.search(folded)
            and not is_seller_entry
            and not has_purchase_ref_in_line
        )
        if is_customer_email_label:
            if has_email_value:
                _add_sensitive_target(entry["xyxy"], "EMAIL", entry_idx=idx)
            email_neighbors = [
                n_idx
                for n_idx in _find_same_row_neighbors(idx, entries)
                if not _is_other_field_label(entries[n_idx]["folded"])
                and not _SELLER_HEADER_OR_FOOTER_RE.search(entries[n_idx]["folded"])
                and not _ORDER_CODE_RE.search(entries[n_idx]["text"])
                and not _REF_RECEIPT_NUM_RE.search(entries[n_idx]["text"])
                and not _VND_AMOUNT_RE.search(entries[n_idx]["text"])
            ]
            if email_neighbors:
                for neighbor_idx in email_neighbors:
                    _add_sensitive_target(
                        entries[neighbor_idx]["xyxy"],
                        "EMAIL",
                        entry_idx=neighbor_idx,
                    )
            elif not has_email_value:
                _queue_row_right(idx, "EMAIL")

    # Resolve Label-Anchored Row-Right synthetic redaction boxes for pure customer PII labels
    # whose value text was missed by OCR (e.g. tiny/placeholder `0000000000`, low-contrast email/address).
    if pending_row_right_labels:
        body_x2s = [
            e["xyxy"][2]
            for e in entries
            if e["xyxy"] is not None
            and (tryvibe_title_y1 is None or e["xyxy"][1] >= tryvibe_title_y1 - 4)
        ]
        valid_x2s = body_x2s or [e["xyxy"][2] for e in entries if e["xyxy"] is not None]
        doc_right_x = max(valid_x2s) if valid_x2s else 0
        for item in pending_row_right_labels:
            lx1, ly1, lx2, ly2 = item["label_box"]
            row_h = max(6, ly2 - ly1)
            gap = max(2, int(round(row_h * 0.25)))
            proj_x1 = lx2 + gap
            # Cap at any non-value box sitting further right on the same row
            proj_x2 = doc_right_x + 3
            l_cy = (ly1 + ly2) * 0.5
            for other_idx, other in enumerate(entries):
                if other_idx == item["label_idx"] or other["xyxy"] is None:
                    continue
                ox1, oy1, ox2, oy2 = other["xyxy"]
                o_cy = (oy1 + oy2) * 0.5
                o_h = max(1, oy2 - oy1)
                if abs(l_cy - o_cy) <= max(row_h, o_h) * 0.65 and ox1 > lx2:
                    proj_x2 = min(proj_x2, ox1 - 3)
            if proj_x2 > proj_x1 + 12:
                _add_sensitive_target(
                    (proj_x1, max(0, ly1 - 1), proj_x2, ly2 + 1),
                    str(item["region"]),
                    partial_prefix=False,
                    entry_idx=None,
                    exact_bounds=True,
                )

    # Deduplicate: if an entry has BOTH a full-box target (e.g. phone/CCCD) and a partial STK target,
    # keep the full-box target so no phone/CCCD pixels ever escape.
    if full_box_entry_indices:
        redaction_targets = [
            t
            for t in redaction_targets
            if not (t["partial_prefix"] and t["entry_idx"] in full_box_entry_indices)
        ]
        sensitive_boxes = []
        seen_boxes = set()
        for t in redaction_targets:
            if t["box"] not in seen_boxes:
                seen_boxes.add(t["box"])
                sensitive_boxes.append(t["box"])

    # ------------------------------------------------------------------
    # Pass 2: Multi-Signal Semantic Classification & Field Extraction (Groups A–D)
    # ------------------------------------------------------------------
    has_tx_success_phrase = False
    has_tx_header_phrase = False
    has_invoice_title = False
    invoice_field_tags: set[str] = set()
    header_anchor_positions: list[tuple[int, float | None]] = []

    detected_ewallet: str | None = None
    detected_bank: str | None = None
    detected_order_code: str | None = None
    detected_tx_ref: str | None = None
    detected_receipt_number: str | None = None
    detected_tv_hmac_code: str | None = None
    detected_einvoice_code: str | None = None
    detected_timestamp: str | None = None
    detected_timestamp_has_time = False
    receiver_account_last4: str | None = None
    receiver_name_hint: str | None = None
    has_transfer_layout_label = False
    has_payment_context = False

    # First mini-scan: Group A, Group B, invoice layout cues, order code, timestamp, receiver hints
    for idx, entry in enumerate(entries):
        text = entry["text"]
        folded = entry["folded"]
        xyxy = entry["xyxy"]
        entry_cy = ((xyxy[1] + xyxy[3]) * 0.5) if xyxy is not None else None

        # Group A: Transaction status / header phrases & retail/VAT invoice cues
        if _TX_SUCCESS_PHRASE_RE.search(folded):
            has_tx_success_phrase = True
            header_anchor_positions.append((idx, entry_cy))
        if _TX_HEADER_PHRASE_RE.search(folded):
            has_tx_header_phrase = True
            header_anchor_positions.append((idx, entry_cy))
        if _INVOICE_TITLE_RE.search(folded):
            has_invoice_title = True
            header_anchor_positions.append((idx, entry_cy))
        invoice_field_tags.update(tag for tag, inv_re in _INVOICE_FIELD_PATTERNS if inv_re.search(folded))

        # Group B: VN E-wallets & Banks / Gateways
        if detected_ewallet is None:
            detected_ewallet = _first_matching_label(_EWALLET_PATTERNS, folded)
        if detected_bank is None:
            detected_bank = _first_matching_label(_BANK_PATTERNS, folded)

        if _TRANSFER_LAYOUT_LABEL_RE.search(folded):
            has_transfer_layout_label = True
        if _PAYMENT_CONTEXT_RE.search(folded):
            has_payment_context = True

        # Group D1: Order code (`ORD-2026-8821`, `ORD2026...`, tolerating OCR spaces around `-`)
        if detected_order_code is None:
            detected_order_code = _extract_order_code(text)

        # First-class TryVibe receipt & tax document anchors (`BL-...`, `BL2026...`, `TV-HMAC-...`, `1C26TTR...`)
        if detected_receipt_number is None:
            m_bl = _REF_RECEIPT_NUM_RE.search(_split_glued_ocr_purchase_refs(text))
            if m_bl:
                detected_receipt_number = _format_canonical_receipt_number(m_bl.group(1))
        if detected_tv_hmac_code is None:
            m_hmac = _TV_HMAC_CODE_RE.search(text)
            if m_hmac:
                detected_tv_hmac_code = (
                    f"TV-HMAC-{m_hmac.group(2).upper()}-{m_hmac.group(3).upper()}-{m_hmac.group(4)}"
                )
        if detected_einvoice_code is None:
            m_einv = _REF_EINVOICE_DIRECT_RE.search(_split_glued_ocr_purchase_refs(text))
            if m_einv:
                detected_einvoice_code = f"{m_einv.group(1).upper()}{m_einv.group(2)}"

        # Group D2: Safe Transaction Ref (strictly rejects VN phones, 12-digit CCCD, cards, STKs)
        if detected_tx_ref is None:
            direct_tx = _DIRECT_TX_REF_RE.search(text)
            if direct_tx:
                cand_ref = direct_tx.group(1).upper()[:64]
                if not _is_pii_shaped_token(cand_ref, known_account_digits):
                    detected_tx_ref = cand_ref
            elif _TX_REF_LABEL_RE.search(folded):
                remainder = _TX_REF_LABEL_RE.sub(" ", folded)
                cand_texts = [remainder] + [
                    entries[n_idx]["text"] for n_idx in _find_same_row_neighbors(idx, entries)
                ]
                for cand_text in cand_texts:
                    # Strip dates & VND amounts so they are never misread as tx refs
                    cand_clean = _strip_all(cand_text, (_TX_DATETIME_RE, _TX_DATE_ONLY_RE, _VND_AMOUNT_RE))
                    for val_m in _TX_REF_VALUE_RE.finditer(cand_clean):
                        token = val_m.group(1).upper()[:64]
                        if _ORDER_CODE_RE.match(token):
                            continue
                        if _is_pii_shaped_token(token, known_account_digits):
                            continue
                        if sum(ch.isdigit() for ch in token) >= 4:
                            detected_tx_ref = token
                            break
                    if detected_tx_ref is not None:
                        break

        # Group D3: Transaction timestamp (`dd/mm/yyyy` / `dd-mm-yyyy` + optional `HH:MM(:SS)`)
        ts_val, ts_has_time = _extract_timestamp_from_text(text)
        if ts_val is not None and (
            detected_timestamp is None or (ts_has_time and not detected_timestamp_has_time)
        ):
            detected_timestamp = ts_val
            detected_timestamp_has_time = ts_has_time

        # Group D4: Receiver Account Last 4 ONLY (strictly anchored by beneficiary/receiver keywords)
        if receiver_account_last4 is None and _RECEIVER_ACCOUNT_ANCHOR_RE.search(folded):
            cand_texts_acct = [text] + [
                entries[n_idx]["text"] for n_idx in _find_same_row_neighbors(idx, entries)
            ]
            if not _extract_account_digits_from_text(text) and not any(
                _extract_account_digits_from_text(entries[n_idx]["text"])
                for n_idx in _find_same_row_neighbors(idx, entries)
            ):
                for below_idx in _find_stacked_below_neighbors(idx, entries):
                    if not _is_other_field_label(entries[below_idx]["folded"]):
                        cand_texts_acct.append(entries[below_idx]["text"])

            for cand_text in cand_texts_acct:
                # Ignore VN phones when line isn't explicitly STK/tai khoan
                scan_text = cand_text
                if not re.search(r"\b(?:stk|tk|tai\s+khoan|account)\b", folded):
                    scan_text = _VN_PHONE_RE.sub(" ", scan_text)
                acct_runs = _extract_account_digits_from_text(scan_text)
                if acct_runs:
                    candidate_last4 = acct_runs[0][-4:]
                    if re.fullmatch(r"\d{4}", candidate_last4):
                        receiver_account_last4 = candidate_last4
                        break
                masked_m = _MASKED_LAST4_RE.search(scan_text)
                if masked_m and re.fullmatch(r"\d{4}", masked_m.group(1)):
                    receiver_account_last4 = masked_m.group(1)
                    break

        # Group D5: Receiver Name Hint (strictly anchored & PII-scrubbed, <= 120 chars)
        if receiver_name_hint is None and _RECEIVER_NAME_ANCHOR_RE.search(folded):
            after_label = _extract_after_label_original(text, folded, _RECEIVER_NAME_ANCHOR_RE)
            candidate_name = _scrub_receiver_name_hint(after_label)
            if candidate_name is None:
                for neighbor_idx in _find_same_row_neighbors(idx, entries):
                    neighbor_entry = entries[neighbor_idx]
                    if _is_other_field_label(neighbor_entry["folded"]):
                        continue
                    candidate_name = _scrub_receiver_name_hint(neighbor_entry["text"])
                    if candidate_name is not None:
                        break
            if candidate_name is not None:
                receiver_name_hint = candidate_name

    # Group C: VND Amount Extraction with strict Balance/Fee/Zero exclusion & priority ranking
    # Tuple format: (tier, distance_rank, entry_idx, amount_vnd, raw_text)
    #   Tier 0: Explicitly labeled amount (`so tien`, `tong tien`, `thanh tien`, `amount`, ...)
    #   Tier 1: Positive VND currency amount located near a Group A success/header phrase
    #   Tier 2: Other positive VND currency amount (excluding balance, fee, account boxes)
    amount_candidates: list[tuple[int, float, int, int, str]] = []
    excluded_amount_indices = balance_indices | fee_indices | account_indices

    def _add_amount(tier: int, dist: float, i: int, match: re.Match[str]) -> bool:
        val = _parse_vnd_amount(match.group(1))
        if val is None:
            return False
        amount_candidates.append((tier, dist, i, val, match.group(0).strip()[:64]))
        return True

    def _is_near_tx_header(idx: int, xyxy: tuple[int, int, int, int] | None) -> tuple[bool, float]:
        if not header_anchor_positions:
            return False, float(idx)
        best_dist = float("inf")
        near = False
        entry_cy = ((xyxy[1] + xyxy[3]) * 0.5) if xyxy is not None else None
        for h_idx, h_cy in header_anchor_positions:
            if entry_cy is not None and h_cy is not None:
                dy = abs(entry_cy - h_cy)
                if dy < best_dist:
                    best_dist = dy
                if dy <= 200.0:
                    near = True
            else:
                di = abs(idx - h_idx)
                if float(di) < best_dist:
                    best_dist = float(di)
                if di <= 2:
                    near = True
        return near, best_dist

    for idx, entry in enumerate(entries):
        if idx in excluded_amount_indices:
            continue

        text = _repair_ocr_amount_typos(entry["text"])
        folded = entry["folded"]
        xyxy = entry["xyxy"]

        if _AMOUNT_LABEL_RE.search(folded):
            if _GRAND_TOTAL_AMOUNT_LABEL_RE.search(folded):
                labeled_tier = 0
            elif _LINE_ITEM_AMOUNT_LABEL_RE.search(folded):
                labeled_tier = 2
            else:
                labeled_tier = 1
            # Clean order codes & direct tx refs before plain-number fallback
            text_clean_plain = _strip_all(text, (*_ORDER_TX_REF_RES, _TX_DATETIME_RE, _TX_DATE_ONLY_RE))
            found_labeled = False
            m_curr = _VND_AMOUNT_RE.search(text)
            if m_curr:
                found_labeled = _add_amount(labeled_tier, float(idx), idx, m_curr)
            elif not _ZERO_VND_AMOUNT_RE.search(text):
                m_plain = _PLAIN_FORMATTED_AMOUNT_RE.search(text_clean_plain)
                if m_plain:
                    found_labeled = _add_amount(labeled_tier, float(idx), idx, m_plain)

            for neighbor_idx in _find_same_row_neighbors(idx, entries):
                if neighbor_idx in excluded_amount_indices:
                    continue
                n_text = _repair_ocr_amount_typos(entries[neighbor_idx]["text"])
                if _ZERO_VND_AMOUNT_RE.search(n_text) and not _VND_AMOUNT_RE.search(n_text):
                    continue
                nm = _VND_AMOUNT_RE.search(n_text) or _PLAIN_FORMATTED_AMOUNT_RE.search(
                    _strip_all(n_text, _ORDER_TX_REF_RES)
                )
                if nm and _add_amount(labeled_tier, float(neighbor_idx), neighbor_idx, nm):
                    found_labeled = True

            if not found_labeled:
                for below_idx in _find_stacked_below_neighbors(idx, entries):
                    if below_idx in excluded_amount_indices:
                        continue
                    b_entry = entries[below_idx]
                    if _is_other_field_label(b_entry["folded"]):
                        continue
                    b_text = _repair_ocr_amount_typos(b_entry["text"])
                    bm = _VND_AMOUNT_RE.search(b_text) or _PLAIN_FORMATTED_AMOUNT_RE.search(
                        _strip_all(b_text, _ORDER_TX_REF_RES)
                    )
                    if bm:
                        _add_amount(labeled_tier, float(below_idx), below_idx, bm)
        else:
            m_curr = _VND_AMOUNT_RE.search(text)
            if m_curr:
                near_header, dist = _is_near_tx_header(idx, xyxy)
                _add_amount(3 if near_header else 4, dist, idx, m_curr)

    # Labeled tiers are 0..2; unlabeled currency amounts are tiers 3..4
    has_labeled_amount = any(cand[0] <= 2 for cand in amount_candidates)

    extracted_amount_vnd: int | None = None
    amount_raw_text: str | None = None
    if amount_candidates:
        amount_candidates.sort(key=lambda item: (item[0], item[1], item[2]))
        _, _, _, extracted_amount_vnd, amount_raw_text = amount_candidates[0]

    currency: ReceiptCurrency = (
        "VND" if extracted_amount_vnd is not None and extracted_amount_vnd > 0 else "UNKNOWN"
    )

    # ------------------------------------------------------------------
    # Pass 3: Multi-Signal Confidence Scoring & Document Classification
    # ------------------------------------------------------------------
    bank_or_wallet_name: str | None = detected_ewallet or detected_bank
    is_ewallet = detected_ewallet is not None

    semantic_signals: list[str] = []
    score = 0.0
    has_valid_amount = extracted_amount_vnd is not None and extracted_amount_vnd > 0

    has_sales_or_vat_invoice = (
        (has_invoice_title and (len(invoice_field_tags) >= 1 or has_valid_amount))
        or (len(invoice_field_tags) >= 3 and has_valid_amount)
    )
    if has_sales_or_vat_invoice:
        has_tx_header_phrase = True
        semantic_signals.append("SALES_OR_VAT_INVOICE")
        score += min(0.32, 0.14 + 0.06 * len(invoice_field_tags))

    if has_tx_success_phrase:
        semantic_signals.append("TX_SUCCESS_PHRASE")
        score += 0.36
    if has_tx_header_phrase:
        semantic_signals.append("TX_HEADER_PHRASE")
        score += 0.04 if has_tx_success_phrase else 0.26

    if detected_ewallet is not None:
        semantic_signals.append("VN_EWALLET_BRAND")
        score += 0.25
    if detected_bank is not None:
        semantic_signals.append("VN_BANK_BRAND")
        if detected_ewallet is None:
            score += 0.25

    if has_valid_amount:
        semantic_signals.append("VND_AMOUNT")
        score += 0.25
        if has_labeled_amount:
            score += 0.10

    for active, signal, pts in (
        (detected_order_code is not None, "ORDER_CODE", 0.15),
        (detected_receipt_number is not None, "RECEIPT_NUMBER", 0.28),
        (detected_tv_hmac_code is not None, "TV_HMAC_CODE", 0.28),
        (detected_einvoice_code is not None, "EINVOICE_NUMBER", 0.28),
        (detected_tx_ref is not None, "TX_REF_CODE", 0.15),
        (detected_timestamp is not None, "TX_TIMESTAMP", 0.05),
        (receiver_account_last4 is not None or receiver_name_hint is not None, "RECEIVER_HINT", 0.08),
    ):
        if active:
            semantic_signals.append(signal)
            score += pts
    if has_transfer_layout_label or (
        has_labeled_amount and has_payment_context and (detected_order_code or detected_tx_ref)
    ):
        score += 0.10

    has_tryvibe_doc_anchor = bool(
        detected_receipt_number or detected_tv_hmac_code or detected_einvoice_code
    )
    has_group_a = has_tx_success_phrase or has_tx_header_phrase or has_tryvibe_doc_anchor
    has_group_b = bank_or_wallet_name is not None
    has_order_or_tx_ref = bool(
        (detected_order_code is not None)
        or (detected_tx_ref is not None)
        or has_tryvibe_doc_anchor
    )
    has_explicit_payment_receipt_anchor = bool(
        (has_labeled_amount and has_valid_amount and has_order_or_tx_ref and has_payment_context)
        or (has_tryvibe_doc_anchor and has_valid_amount)
        or (detected_order_code is not None and has_valid_amount and (has_labeled_amount or has_group_a or has_group_b))
    )
    if has_explicit_payment_receipt_anchor:
        score = max(score, 0.82)

    raw_confidence = min(1.0, max(0.0, round(score, 4)))

    has_financial_signals = (
        has_group_a
        or has_sales_or_vat_invoice
        or has_tryvibe_doc_anchor
        or (has_group_b and (has_valid_amount or has_order_or_tx_ref or has_transfer_layout_label))
        or has_explicit_payment_receipt_anchor
    )

    missing_required_fields: list[ReceiptMissingRequiredField] = []
    document_class: ReceiptDocumentClass
    is_financial_receipt: bool
    receipt_confidence: float

    if has_sales_or_vat_invoice and (has_valid_amount or has_order_or_tx_ref):
        is_financial_receipt = True
        document_class = "EWALLET_RECEIPT" if is_ewallet else "BANK_TRANSFER_RECEIPT"
        receipt_confidence = max(raw_confidence, 0.78)
    elif has_tryvibe_doc_anchor and has_valid_amount:
        is_financial_receipt = True
        document_class = "EWALLET_RECEIPT" if is_ewallet else "BANK_TRANSFER_RECEIPT"
        receipt_confidence = max(raw_confidence, 0.85)
    elif not has_financial_signals or (not has_group_a and raw_confidence < 0.40):
        is_financial_receipt = False
        document_class = "NON_RECEIPT_IMAGE"
        receipt_confidence = min(raw_confidence, 0.39)
        missing_required_fields.append("FINANCIAL_LAYOUT")
        if not has_valid_amount:
            missing_required_fields.append("AMOUNT")
        if not has_group_a:
            missing_required_fields.append("TRANSACTION_STATUS")
        if not has_order_or_tx_ref:
            missing_required_fields.append("ORDER_OR_TX_REF")
    elif not has_valid_amount or (not has_group_a and not has_order_or_tx_ref) or raw_confidence < 0.45:
        is_financial_receipt = False
        document_class = "AMBIGUOUS_DOCUMENT"
        receipt_confidence = round(min(max(raw_confidence, 0.40), 0.75), 4)
        if not has_valid_amount:
            missing_required_fields.append("AMOUNT")
        if not has_group_a and not has_order_or_tx_ref:
            missing_required_fields.append("TRANSACTION_STATUS")
            missing_required_fields.append("ORDER_OR_TX_REF")
        elif raw_confidence < 0.45:
            if not has_group_a:
                missing_required_fields.append("TRANSACTION_STATUS")
            if not has_order_or_tx_ref:
                missing_required_fields.append("ORDER_OR_TX_REF")
    else:
        is_financial_receipt = True
        document_class = "EWALLET_RECEIPT" if is_ewallet else "BANK_TRANSFER_RECEIPT"
        receipt_confidence = raw_confidence

    receipt_extraction: dict[str, Any] = {
        "isFinancialReceipt": is_financial_receipt,
        "documentClass": document_class,
        "receiptConfidence": receipt_confidence,
        "semanticSignals": semantic_signals,
        "extractedAmountVnd": extracted_amount_vnd,
        "amountRawText": amount_raw_text,
        "currency": currency,
        "extractedOrderCode": detected_order_code,
        "transactionRef": detected_tx_ref,
        "bankOrWalletName": bank_or_wallet_name[:64] if bank_or_wallet_name else None,
        "receiverNameHint": receiver_name_hint,
        "receiverAccountLast4": receiver_account_last4,
        "transactionTimestampText": detected_timestamp,
        "missingRequiredFields": missing_required_fields,
    }

    legacy_ocr_extracted: dict[str, Any] = {
        "detectedAmountVnd": extracted_amount_vnd,
        "detectedOrderCode": detected_order_code,
        "detectedBankName": bank_or_wallet_name,
        "detectedTxRef": detected_tx_ref,
        "maskedAccountHints": masked_account_hints,
    }

    return receipt_extraction, legacy_ocr_extracted, sensitive_boxes, redaction_targets


def classify_and_extract_vietnamese_receipt(ocr_items: Sequence[Any]) -> dict[str, Any]:
    """
    CPU-only multi-signal Vietnamese banking & e-wallet receipt classifier and
    PII-safe structured field extractor (0 MB GPU VRAM).
    """
    entries = _parse_ocr_entries(ocr_items)
    receipt_extraction, _, _, _ = _analyze_ocr_entries(entries)
    return receipt_extraction


def _get_cpu_rapidocr_engine(
    models_dir: str | Path | None = None,
    *,
    det_limit_side_len: int = 960,
) -> Any | None:
    """
    Lazy CPU-only RapidOCR loader (0 MB GPU VRAM, `*_use_cuda=False`, D: drive model dir).
    Caches per `det_limit_side_len` (960 for standard/large frames; 1280 for upscaled small screenshots).
    Returns `None` when optional `rapidocr-onnxruntime` extra is not installed or unavailable.
    """
    resolved_dir = (
        Path(models_dir).resolve()
        if models_dir
        else Path(get_settings().tryon_models_dir).resolve()
    ) / "rapidocr"
    det_suffix = f"::det{int(det_limit_side_len)}"
    cache_key = f"{resolved_dir}{det_suffix}"

    with _OCR_LOCK:
        if cache_key in _CACHED_OCR_ENGINE:
            return _CACHED_OCR_ENGINE[cache_key]

        # Reuse an already-initialized CPU RapidOCR engine matching the same det_limit_side_len
        for existing_key, existing in _CACHED_OCR_ENGINE.items():
            if existing is not None and existing_key.endswith(det_suffix):
                try:
                    resolved_dir.mkdir(parents=True, exist_ok=True)
                except Exception:
                    pass
                _CACHED_OCR_ENGINE[cache_key] = existing
                return existing

        try:
            from rapidocr_onnxruntime import RapidOCR  # type: ignore[import-not-found]
        except Exception:
            _CACHED_OCR_ENGINE[cache_key] = None
            return None

        try:
            resolved_dir.mkdir(parents=True, exist_ok=True)
            engine = RapidOCR(
                det_use_cuda=False,
                cls_use_cuda=False,
                rec_use_cuda=False,
                use_cls=False,
                rec_batch_num=4,
                det_limit_type="max",
                det_limit_side_len=int(det_limit_side_len),
            )
            # Tune CPU ONNXRuntime sessions to prevent hybrid-CPU spinlock starvation
            # and Windows heap lock contention (5-10x faster CPU OCR, 0 MB GPU VRAM).
            try:
                import onnxruntime as ort  # type: ignore[import-not-found]

                cpu_count = os.cpu_count() or 4
                intra_threads = min(10, max(4, cpu_count // 2))
                sess_opt = ort.SessionOptions()
                sess_opt.log_severity_level = 4
                sess_opt.enable_cpu_mem_arena = True
                sess_opt.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
                sess_opt.intra_op_num_threads = intra_threads
                sess_opt.inter_op_num_threads = 1
                sess_opt.add_session_config_entry("session.intra_op.allow_spinning", "0")

                for sub in (
                    getattr(getattr(engine, "text_det", None), "infer", None),
                    getattr(getattr(engine, "text_rec", None), "session", None),
                ):
                    orig_sess = getattr(sub, "session", None)
                    model_path = getattr(orig_sess, "_model_path", None)
                    if model_path:
                        sub.session = ort.InferenceSession(
                            model_path,
                            sess_options=sess_opt,
                            providers=["CPUExecutionProvider"],
                        )

                text_rec_obj = getattr(engine, "text_rec", None)
                orig_resize_norm = getattr(text_rec_obj, "resize_norm_img", None)
                if callable(orig_resize_norm):
                    def _bounded_resize_norm_img(crop_img: Any, max_wh_ratio: float) -> Any:
                        eff_ratio = (
                            8.5 + (float(max_wh_ratio) - 8.5) * 0.38
                            if float(max_wh_ratio) > 8.5
                            else float(max_wh_ratio)
                        )
                        return orig_resize_norm(crop_img, eff_ratio)

                    text_rec_obj.resize_norm_img = _bounded_resize_norm_img
            except Exception as tune_exc:
                logger.debug("RapidOCR CPU ONNXRuntime session tuning skipped: %s", tune_exc)

            _CACHED_OCR_ENGINE[cache_key] = engine
            return engine
        except Exception as exc:
            logger.warning("RapidOCR CPU initialization failed (falling back offline): %s", exc)
            _CACHED_OCR_ENGINE[cache_key] = None
            return None


def prewarm_cpu_rapidocr_engine(models_dir: str | Path | None = None) -> bool:
    """
    Pre-initialize and warm the CPU-only RapidOCR ONNX Runtime sessions (0 MB GPU VRAM)
    in the background during FastAPI startup to eliminate the 3-4s cold-start delay on
    the first user receipt upload.
    """
    resolved_key = str(
        (
            Path(models_dir).resolve()
            if models_dir
            else Path(get_settings().tryon_models_dir).resolve()
        )
        / "rapidocr"
    )
    engine = _get_cpu_rapidocr_engine(models_dir=models_dir)
    if engine is None:
        return False
    if resolved_key not in _PREWARMED_OCR_DIRS:
        try:
            # Tiny synthetic text frame primes BOTH text_det and text_rec ONNX CPU arenas
            dummy = np.full((64, 240, 3), 255, dtype=np.uint8)
            cv2.putText(
                dummy,
                "ORD-2026 100000",
                (10, 44),
                cv2.FONT_HERSHEY_SIMPLEX,
                0.7,
                (0, 0, 0),
                2,
            )
            engine(dummy)
        except Exception as exc:
            logger.debug("RapidOCR CPU warmup pass skipped: %s", exc)
        _PREWARMED_OCR_DIRS.add(resolved_key)
    return True


def _rescale_ocr_bbox(bbox: Any, inv_scale_x: float, inv_scale_y: float) -> Any:
    """Map OCR 4-point polygon or `[x1,y1,x2,y2]` box back to full-resolution coordinates 1:1."""
    if bbox is None or (inv_scale_x == 1.0 and inv_scale_y == 1.0):
        return bbox
    if (
        isinstance(bbox, (list, tuple))
        and len(bbox) == 4
        and all(isinstance(v, (int, float, np.number)) for v in bbox)
    ):
        return [
            float(bbox[0]) * inv_scale_x,
            float(bbox[1]) * inv_scale_y,
            float(bbox[2]) * inv_scale_x,
            float(bbox[3]) * inv_scale_y,
        ]
    if isinstance(bbox, (list, tuple, np.ndarray)):
        rescaled_pts: list[list[float]] = []
        for pt in bbox:
            if isinstance(pt, (list, tuple, np.ndarray)) and len(pt) >= 2:
                rescaled_pts.append(
                    [float(pt[0]) * inv_scale_x, float(pt[1]) * inv_scale_y]
                )
        if rescaled_pts:
            return rescaled_pts
    return bbox


def _run_rapidocr_cpu(
    bgr_image: np.ndarray,
    *,
    models_dir: str | Path | None = None,
) -> list[Any] | None:
    orig_h, orig_w = bgr_image.shape[:2]
    max_dim = max(orig_h, orig_w)
    min_dim = min(orig_h, orig_w)

    # Multi-scale CPU OCR sizing:
    # - Large frames (>1400px): downscale cleanly to 1400px with det_limit=960 for <3s speed.
    # - Small/zoomed-out screenshots (<1100px wide & max_dim < 1280): upscale cleanly via
    #   Lanczos up to ~1280px (capped at 4x) with det_limit=1280 so small receipt text
    #   (Phone, Address, Email, Order/Receipt No) is detected, then rescale bboxes 1:1 back!
    use_upscale = (
        orig_w < MIN_OCR_UPSCALE_WIDTH
        and max_dim < TARGET_OCR_UPSCALE_MAX_DIM
        and min_dim >= 120
    )
    det_limit = 1280 if use_upscale else 960
    engine = _get_cpu_rapidocr_engine(models_dir=models_dir, det_limit_side_len=det_limit)
    if engine is None:
        return None
    try:
        inv_scale_x = 1.0
        inv_scale_y = 1.0
        work_img = bgr_image

        if max_dim > MAX_OCR_DIMENSION:
            scale = float(MAX_OCR_DIMENSION) / float(max_dim)
            new_w = max(1, int(round(orig_w * scale)))
            new_h = max(1, int(round(orig_h * scale)))
            work_img = cv2.resize(bgr_image, (new_w, new_h), interpolation=cv2.INTER_AREA)
            inv_scale_x = float(orig_w) / float(new_w)
            inv_scale_y = float(orig_h) / float(new_h)
        elif use_upscale:
            up_scale = min(
                MAX_OCR_UPSCALE_FACTOR,
                float(TARGET_OCR_UPSCALE_MAX_DIM) / float(max_dim),
            )
            if up_scale >= 1.15:
                new_w = max(1, int(round(orig_w * up_scale)))
                new_h = max(1, int(round(orig_h * up_scale)))
                work_img = cv2.resize(bgr_image, (new_w, new_h), interpolation=cv2.INTER_LANCZOS4)
                inv_scale_x = float(orig_w) / float(new_w)
                inv_scale_y = float(orig_h) / float(new_h)

        raw_out = engine(work_img)
        if isinstance(raw_out, tuple):
            items = raw_out[0]
        else:
            items = raw_out
        if items is None:
            return []
        if inv_scale_x == 1.0 and inv_scale_y == 1.0:
            return list(items)

        rescaled_items: list[Any] = []
        for item in items:
            if isinstance(item, (list, tuple)) and len(item) >= 2:
                rescaled_box = _rescale_ocr_bbox(item[0], inv_scale_x, inv_scale_y)
                rescaled_items.append([rescaled_box, *item[1:]])
            else:
                rescaled_items.append(item)
        return rescaled_items
    except Exception as exc:
        logger.warning("RapidOCR CPU inference failed (falling back offline): %s", exc)
        return None



def _empty_ocr_extracted() -> dict[str, Any]:
    return {
        "detectedAmountVnd": None,
        "detectedOrderCode": None,
        "detectedBankName": None,
        "detectedTxRef": None,
        "maskedAccountHints": [],
    }


def _blank_receipt_extraction(
    document_class: ReceiptDocumentClass,
    *,
    semantic_signals: Sequence[str] = (),
    missing_required_fields: Sequence[ReceiptMissingRequiredField] = (),
) -> dict[str, Any]:
    return {
        "isFinancialReceipt": False,
        "documentClass": document_class,
        "receiptConfidence": 0.0,
        "semanticSignals": list(semantic_signals),
        "extractedAmountVnd": None,
        "amountRawText": None,
        "currency": "UNKNOWN",
        "extractedOrderCode": None,
        "transactionRef": None,
        "bankOrWalletName": None,
        "receiverNameHint": None,
        "receiverAccountLast4": None,
        "transactionTimestampText": None,
        "missingRequiredFields": list(missing_required_fields),
    }



def _rotate_bgr_clockwise(bgr: np.ndarray, rot_deg: int) -> np.ndarray:
    """Rotate a BGR/gray OpenCV array clockwise by 0, 90, 180, or 270 degrees."""
    deg = rot_deg % 360
    if deg == 90:
        return cv2.rotate(bgr, cv2.ROTATE_90_CLOCKWISE)
    if deg == 180:
        return cv2.rotate(bgr, cv2.ROTATE_180)
    if deg == 270:
        return cv2.rotate(bgr, cv2.ROTATE_90_COUNTERCLOCKWISE)
    return bgr


def _map_point_from_rotated(
    x_prime: float,
    y_prime: float,
    rot_deg: int,
    orig_w: int,
    orig_h: int,
) -> tuple[float, float]:
    """
    Map a pixel coordinate `(x', y')` from an image rotated clockwise by `rot_deg`
    back to the original `(orig_w, orig_h)` coordinate space.
    """
    deg = rot_deg % 360
    if deg == 0:
        return (x_prime, y_prime)
    if deg == 180:
        return (float(orig_w - 1) - x_prime, float(orig_h - 1) - y_prime)
    if deg == 90:
        return (y_prime, float(orig_h - 1) - x_prime)
    if deg == 270:
        return (float(orig_w - 1) - y_prime, x_prime)
    return (x_prime, y_prime)


def _map_box_from_rotated(
    box: tuple[int, int, int, int],
    rot_deg: int,
    orig_w: int,
    orig_h: int,
) -> tuple[int, int, int, int]:
    """Map an axis-aligned `(x1, y1, x2, y2)` box from clockwise-rotated coords back to original."""
    x1, y1, x2, y2 = box
    corners = (
        _map_point_from_rotated(float(x1), float(y1), rot_deg, orig_w, orig_h),
        _map_point_from_rotated(float(x2), float(y1), rot_deg, orig_w, orig_h),
        _map_point_from_rotated(float(x2), float(y2), rot_deg, orig_w, orig_h),
        _map_point_from_rotated(float(x1), float(y2), rot_deg, orig_w, orig_h),
    )
    xs = [pt[0] for pt in corners]
    ys = [pt[1] for pt in corners]
    ox1 = max(0, min(orig_w - 1, int(round(min(xs)))))
    oy1 = max(0, min(orig_h - 1, int(round(min(ys)))))
    ox2 = max(0, min(orig_w - 1, int(round(max(xs)))))
    oy2 = max(0, min(orig_h - 1, int(round(max(ys)))))
    return (min(ox1, ox2), min(oy1, oy2), max(ox1, ox2), max(oy1, oy2))


def _infer_qr_local_rotation(poly: np.ndarray) -> DetectedRotationDeg:
    """Infer QR local orientation from OpenCV polygon corner 0 (top-left) -> corner 1 (top-right)."""
    pts = np.asarray(poly, dtype=np.float32).reshape(-1, 2)
    if pts.shape[0] < 2:
        return 0
    dx = float(pts[1, 0] - pts[0, 0])
    dy = float(pts[1, 1] - pts[0, 1])
    if abs(dx) >= abs(dy):
        return 0 if dx >= 0.0 else 180
    return 90 if dy >= 0.0 else 270


def _decode_qrs_on_frame(
    detector: Any,
    frame: np.ndarray,
) -> list[tuple[str, np.ndarray]]:
    """Decode one or more QR codes from a single grayscale/BGR frame using OpenCV QRCodeDetector."""
    found: list[tuple[str, np.ndarray]] = []
    seen_payloads: set[str] = set()
    multi_found_points = False

    try:
        ok, decoded_infos, points, _ = detector.detectAndDecodeMulti(frame)
        if points is not None and len(points) > 0:
            multi_found_points = True
        if ok and decoded_infos is not None and points is not None:
            pts_arr = np.asarray(points, dtype=np.float32)
            if pts_arr.ndim == 2 and pts_arr.shape[0] == 4:
                pts_arr = pts_arr[None, :, :]
            for idx, info in enumerate(decoded_infos):
                payload = str(info or "").strip()
                if payload and idx < len(pts_arr) and payload not in seen_payloads:
                    seen_payloads.add(payload)
                    found.append((payload, pts_arr[idx]))
    except Exception:
        multi_found_points = True

    if not found and (
        multi_found_points or max(frame.shape[:2]) <= QR_FULL_ROTATION_MAX_DIMENSION
    ):
        try:
            payload, points, _ = detector.detectAndDecode(frame)
            cleaned = str(payload or "").strip()
            if cleaned and points is not None:
                pts_arr = np.asarray(points, dtype=np.float32).reshape(-1, 2)
                if pts_arr.shape[0] >= 4:
                    found.append((cleaned, pts_arr[:4]))
        except Exception:
            pass

    return found


def _has_qr_finder_candidate(gray: np.ndarray) -> bool:
    """
    Fast (<5ms) geometric pre-filter on a <=550px Otsu binary image: checks for >=2
    concentric 3-level nested roughly square contours (signature of QR finder patterns)
    before spending CPU time scanning 90°/270° rotations on large non-QR invoices.
    """
    h, w = gray.shape[:2]
    if h < 40 or w < 40:
        return False
    max_dim = max(h, w)
    if max_dim > 550:
        scale = 550.0 / float(max_dim)
        small = cv2.resize(
            gray,
            (max(20, int(round(w * scale))), max(20, int(round(h * scale)))),
            interpolation=cv2.INTER_AREA,
        )
    else:
        small = gray
    _, thresh = cv2.threshold(small, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    contours, hierarchy = cv2.findContours(thresh, cv2.RETR_TREE, cv2.CHAIN_APPROX_SIMPLE)
    if hierarchy is None or len(contours) == 0:
        return False
    hier = hierarchy[0]
    nested_square_hits = 0
    for idx, node in enumerate(hier):
        child = int(node[2])
        if child < 0:
            continue
        grandchild = int(hier[child][2])
        if grandchild < 0:
            continue
        _, _, cw, ch = cv2.boundingRect(contours[idx])
        if cw >= 8 and ch >= 8 and 0.65 <= (float(cw) / float(ch)) <= 1.55:
            nested_square_hits += 1
            if nested_square_hits >= 2:
                return True
    return False


def _empty_qr_scan_result() -> dict[str, Any]:
    return {
        "found": False,
        "cccd_qr_detected": False,
        "cccd_qr_boxes": [],
        "safe_qr_boxes": [],
        "detected_qr_payloads": [],
        "receipt_verify_tokens": [],
        "safe_qr_payloads_for_refs": [],
        "qr_detected_rotation_deg": 0,
        "has_qr_rotation": False,
        "has_authoritative_qr": False,
    }


def _prepare_qr_scan_context(bgr: np.ndarray) -> dict[str, Any]:
    """Prepare shared grayscale QR scan workspace once per image."""
    orig_h, orig_w = bgr.shape[:2]
    gray_full = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY) if bgr.ndim == 3 else bgr
    max_dim = max(orig_w, orig_h)
    if max_dim > MAX_QR_SCAN_DIMENSION:
        scan_scale = float(MAX_QR_SCAN_DIMENSION) / float(max_dim)
        gray_base = cv2.resize(
            gray_full,
            (max(1, int(round(orig_w * scan_scale))), max(1, int(round(orig_h * scan_scale)))),
            interpolation=cv2.INTER_AREA,
        )
    else:
        gray_base = gray_full

    base_h, base_w = gray_base.shape[:2]
    return {
        "orig_w": orig_w,
        "orig_h": orig_h,
        "max_dim": max_dim,
        "gray_base": gray_base,
        "base_w": base_w,
        "base_h": base_h,
        "scale_x": float(orig_w) / float(base_w),
        "scale_y": float(orig_h) / float(base_h),
        "detector": cv2.QRCodeDetector(),
        "has_finder_candidate": None,
    }


def _qr_context_has_finder_candidate(ctx: dict[str, Any]) -> bool:
    cached = ctx.get("has_finder_candidate")
    if cached is None:
        cached = _has_qr_finder_candidate(ctx["gray_base"])
        ctx["has_finder_candidate"] = cached
    return bool(cached)


def _scan_qr_single_angle(ctx: dict[str, Any], attempt_deg: int) -> dict[str, Any]:
    """
    Scan QR code(s) on a single candidate clockwise rotation angle (`0`, `90`, `180`, `270`).
    Returns decoded Zero-PII payloads, original-coordinate boxes, orientation, and whether
    an authoritative match (`RECEIPT_VERIFY_QR_RE` or `_CCCD_QR_RE`) was found.
    """
    result = _empty_qr_scan_result()
    deg = attempt_deg % 360
    rotated_gray = _rotate_bgr_clockwise(ctx["gray_base"], deg)
    candidates: list[tuple[np.ndarray, float]] = [(rotated_gray, 1.0)]

    # Upscale small/compact images (e.g. tight mobile crops) to aid finder pattern lock
    if min(rotated_gray.shape[:2]) < 600 and deg in (0, 180):
        upscaled = cv2.resize(rotated_gray, None, fx=2.0, fy=2.0, interpolation=cv2.INTER_CUBIC)
        candidates.append((upscaled, 0.5))

    decoded_list: list[tuple[str, np.ndarray]] = []
    used_coord_scale = 1.0
    detector = ctx["detector"]
    for cand_img, coord_scale in candidates:
        decoded_list = _decode_qrs_on_frame(detector, cand_img)
        if decoded_list:
            used_coord_scale = coord_scale
            break

    if not decoded_list:
        return result

    orig_w = int(ctx["orig_w"])
    orig_h = int(ctx["orig_h"])
    base_w = int(ctx["base_w"])
    base_h = int(ctx["base_h"])
    scale_x = float(ctx["scale_x"])
    scale_y = float(ctx["scale_y"])

    cccd_qr_detected = False
    cccd_qr_boxes: list[tuple[int, int, int, int]] = []
    safe_qr_boxes: list[tuple[int, int, int, int]] = []
    detected_qr_payloads: list[str] = []
    receipt_verify_tokens: list[str] = []
    safe_qr_payloads_for_refs: list[str] = []
    qr_detected_rotation_deg: DetectedRotationDeg = 0
    has_qr_rotation = False

    for raw_payload, poly in decoded_list:
        scaled_poly = np.asarray(poly, dtype=np.float32).reshape(-1, 2) * used_coord_scale
        local_rot = _infer_qr_local_rotation(scaled_poly)
        if not has_qr_rotation:
            qr_detected_rotation_deg = (((360 - deg) + local_rot) % 360)  # type: ignore[assignment]
            has_qr_rotation = True

        # Map QR polygon back to original image coordinates
        mapped_pts = [
            _map_point_from_rotated(float(pt[0]), float(pt[1]), deg, base_w, base_h)
            for pt in scaled_poly
        ]
        oxs = [pt[0] * scale_x for pt in mapped_pts]
        oys = [pt[1] * scale_y for pt in mapped_pts]
        raw_x1 = min(oxs)
        raw_y1 = min(oys)
        raw_x2 = max(oxs)
        raw_y2 = max(oys)
        box_pad = max(10, int(round(max(raw_x2 - raw_x1, raw_y2 - raw_y1) * 0.14)))
        qr_box = (
            max(0, min(orig_w - 1, int(round(raw_x1)) - box_pad)),
            max(0, min(orig_h - 1, int(round(raw_y1)) - box_pad)),
            max(0, min(orig_w - 1, int(round(raw_x2)) + box_pad)),
            max(0, min(orig_h - 1, int(round(raw_y2)) + box_pad)),
        )

        tight_qr_box = (
            max(0, min(orig_w - 1, int(round(raw_x1)))),
            max(0, min(orig_h - 1, int(round(raw_y1)))),
            max(0, min(orig_w - 1, int(round(raw_x2)))),
            max(0, min(orig_h - 1, int(round(raw_y2)))),
        )

        if _CCCD_QR_RE.match(raw_payload):
            cccd_qr_detected = True
            cccd_qr_boxes.append(qr_box)
            _add_unique(detected_qr_payloads, "VIETNAM_CCCD_QR_REDACTED")
        else:
            verify_match = _RECEIPT_VERIFY_QR_RE.search(raw_payload)
            if verify_match:
                token = re.sub(r"[.,;:!?)]+$", "", verify_match.group(1))
                if 8 <= len(token) <= 180:
                    _add_unique(receipt_verify_tokens, token)
                    _add_unique(detected_qr_payloads, f"/bien-lai/{token}")
                    _add_unique(safe_qr_payloads_for_refs, raw_payload)
                    safe_qr_boxes.append(tight_qr_box)
            elif _VIETQR_EMV_RE.match(raw_payload):
                _add_unique(detected_qr_payloads, "VIETQR_PAYMENT_QR")
                _add_unique(safe_qr_payloads_for_refs, raw_payload)
                safe_qr_boxes.append(tight_qr_box)
            elif (
                _TV_HMAC_CODE_RE.search(raw_payload)
                or _REF_RECEIPT_NUM_RE.search(raw_payload)
                or _ORDER_CODE_RE.search(raw_payload)
            ):
                _add_unique(detected_qr_payloads, "TRYVIBE_RECEIPT_QR")
                _add_unique(safe_qr_payloads_for_refs, raw_payload)
                safe_qr_boxes.append(tight_qr_box)
            else:
                _add_unique(detected_qr_payloads, "QR_CODE_DETECTED")

    return {
        "found": True,
        "cccd_qr_detected": cccd_qr_detected,
        "cccd_qr_boxes": cccd_qr_boxes,
        "safe_qr_boxes": safe_qr_boxes,
        "detected_qr_payloads": detected_qr_payloads,
        "receipt_verify_tokens": receipt_verify_tokens,
        "safe_qr_payloads_for_refs": safe_qr_payloads_for_refs,
        "qr_detected_rotation_deg": qr_detected_rotation_deg,
        "has_qr_rotation": has_qr_rotation,
        "has_authoritative_qr": bool(cccd_qr_detected or receipt_verify_tokens),
    }


def _score_ocr_orientation(entries: list[dict[str, Any]]) -> tuple[float, bool]:
    """
    Score an OCR pass on a candidate rotation angle.
    Returns `(score, is_confident_upright)` so upright `0°` receipts, sales/VAT invoices,
    and dense Vietnamese documents accept in 1 single RapidOCR pass while upside-down or
    sideways images trigger multi-angle recovery.
    """
    if not entries:
        return 0.0, False

    combined_folded = " ".join(e["folded"] for e in entries)
    combined_raw = " ".join(e["text"] for e in entries)

    keyword_hits = 0
    if _ID_STRONG_PHRASE_RE.search(combined_folded) or _ID_REPUBLIC_HEADER_RE.search(combined_folded):
        keyword_hits += 4
    keyword_hits += 2 * sum(1 for _, field_re in _ID_FIELD_PATTERNS if field_re.search(combined_folded))
    if _PHYSICAL_CARD_META_RE.search(combined_folded):
        keyword_hits += 3

    if _TX_SUCCESS_PHRASE_RE.search(combined_folded) or _TX_HEADER_PHRASE_RE.search(combined_folded):
        keyword_hits += 4
    if _INVOICE_TITLE_RE.search(combined_folded):
        keyword_hits += 4
    keyword_hits += 2 * sum(1 for _, inv_re in _INVOICE_FIELD_PATTERNS if inv_re.search(combined_folded))
    if _first_matching_label(_BANK_PATTERNS, combined_folded) or _first_matching_label(
        _EWALLET_PATTERNS, combined_folded
    ):
        keyword_hits += 3
    if (
        _AMOUNT_LABEL_RE.search(combined_folded)
        or _VND_AMOUNT_RE.search(combined_raw)
        or _ACCOUNT_LABEL_RE.search(combined_folded)
        or _BALANCE_LABEL_RE.search(combined_folded)
        or _TX_REF_LABEL_RE.search(combined_folded)
    ):
        keyword_hits += 2
    if _any_match((*_PURCHASE_REF_RES, _DIRECT_TX_REF_RE), combined_raw):
        keyword_hits += 3
    if _NON_RECEIPT_UI_RE.search(combined_folded):
        keyword_hits += 3

    # Natural Vietnamese/English multi-word signal (distinguishes upright text from upside-down gibberish)
    vn_diacritic_chars = len(
        re.findall(
            r"[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]",
            combined_raw.lower(),
        )
    )
    alnum_chars = sum(len(re.findall(r"[A-Za-z0-9À-ỹ]", e["text"])) for e in entries)
    mean_conf = sum(float(e.get("score", 0.0)) for e in entries) / float(len(entries))

    text_quality_score = sum(
        float(e.get("score", 0.0)) * min(40.0, float(len(re.findall(r"[A-Za-z0-9À-ỹ]", e["text"]))))
        for e in entries
    )
    total_score = (
        keyword_hits * 25.0
        + min(30.0, vn_diacritic_chars * 1.5)
        + text_quality_score
    )

    has_strong_signal = keyword_hits >= 2
    has_clean_readable_document = (
        len(entries) >= 3
        and mean_conf >= 0.80
        and alnum_chars >= 24
        and (keyword_hits >= 1 or vn_diacritic_chars >= 4)
    )
    has_dense_upright_document = len(entries) >= 4 and (
        (keyword_hits >= 2 and mean_conf >= 0.65)
        or (vn_diacritic_chars >= 8 and mean_conf >= 0.68 and alnum_chars >= 24)
    )
    is_confident_upright = (
        (has_strong_signal and mean_conf >= 0.72 and alnum_chars >= 8)
        or has_clean_readable_document
        or has_dense_upright_document
    )
    return total_score, is_confident_upright


def _evaluate_pass_classification(
    entries: list[dict[str, Any]],
    *,
    cccd_qr_detected: bool,
    receipt_verify_tokens: Sequence[str],
    safe_qr_payloads_for_refs: Sequence[str],
) -> dict[str, Any]:
    """
    Evaluate semantic classification and confidence for a single rotation's OCR pass so
    the `0°` Early-Exit gate (and multi-angle fallback) uses the exact same ID card,
    receipt semantic, and purchase-reference rules as downstream forensics.
    """
    receipt_extraction, ocr_extracted, _, redaction_targets_rot = _analyze_ocr_entries(entries)
    is_sensitive_id, id_tagged_boxes_rot, id_card_confidence = _detect_sensitive_id_card_with_confidence(
        entries,
        cccd_qr_detected=cccd_qr_detected,
        is_financial_receipt=bool(receipt_extraction.get("isFinancialReceipt")),
    )
    ocr_text_lines = [e["text"] for e in entries]
    extracted_references = extract_purchase_references_from_ocr(
        ocr_text_lines,
        safe_qr_payloads_for_refs,
        receipt_verify_tokens=receipt_verify_tokens,
        extracted_amount_vnd=receipt_extraction.get("extractedAmountVnd"),
        is_sensitive_id_card=is_sensitive_id,
    )

    if entries:
        scores_sorted = sorted(
            max(0.0, min(1.0, float(e.get("score", 0.0))))
            for e in entries
        )
        # Top-half mean confidence resists dilution by tiny table cells ("1", "STT")
        # while strictly gating genuinely low-confidence / garbled rotated passes.
        top_half = scores_sorted[len(scores_sorted) // 2 :]
        ocr_conf_signal = sum(top_half) / float(len(top_half))
    else:
        ocr_conf_signal = 0.0

    has_receipt_doc_ref = _has_receipt_doc_ref(extracted_references)
    has_extracted_ref = bool(
        has_receipt_doc_ref
        or extracted_references["orderCodes"]
        or receipt_extraction.get("extractedOrderCode")
        or receipt_extraction.get("transactionRef")
    )
    has_extracted_amount = bool((receipt_extraction.get("extractedAmountVnd") or 0) > 0)

    is_receipt_proof_candidate = bool(
        not is_sensitive_id
        and (
            bool(receipt_extraction.get("isFinancialReceipt"))
            or has_receipt_doc_ref
            or (bool(extracted_references["orderCodes"]) and has_extracted_amount)
        )
    )

    base_rc = float(receipt_extraction.get("receiptConfidence") or 0.0)
    promoted_rc = base_rc
    if is_receipt_proof_candidate and (
        bool(extracted_references["receiptVerifyTokens"])
        or (has_extracted_ref and has_extracted_amount)
    ):
        promoted_rc = max(promoted_rc, 0.85 if has_receipt_doc_ref else 0.82)

    effective_receipt_confidence = (
        round(min(promoted_rc, ocr_conf_signal), 4)
        if entries
        else 0.0
    )

    is_high_conf_sensitive_id = bool(
        is_sensitive_id and id_card_confidence >= EARLY_EXIT_CONFIDENCE_THRESHOLD
    )
    is_high_conf_payment_receipt = bool(
        is_receipt_proof_candidate
        and has_extracted_ref
        and has_extracted_amount
        and effective_receipt_confidence >= EARLY_EXIT_CONFIDENCE_THRESHOLD
    )

    return {
        "receipt_extraction": receipt_extraction,
        "ocr_extracted": ocr_extracted,
        "redaction_targets_rot": redaction_targets_rot,
        "is_sensitive_id": is_sensitive_id,
        "id_tagged_boxes_rot": id_tagged_boxes_rot,
        "id_card_confidence": id_card_confidence,
        "extracted_references": extracted_references,
        "ocr_conf_signal": ocr_conf_signal,
        "effective_receipt_confidence": effective_receipt_confidence,
        "is_high_conf_sensitive_id": is_high_conf_sensitive_id,
        "is_high_conf_payment_receipt": is_high_conf_payment_receipt,
    }


def _run_qr_and_ocr_with_early_exit(
    bgr: np.ndarray,
    *,
    quality_issue: QualityIssue | None,
    models_dir: str | Path | None = None,
    ocr_runner: Callable[[np.ndarray], Sequence[Any]] | None = None,
) -> dict[str, Any]:
    """
    Execute QR + CPU OCR scanning with hardened **Early-Exit at `0°` rotation**:
      1. Evaluate `0°` first (QR at `0°` + OCR at `0°`).
         - If `0°` already yields either:
           (a) a valid authoritative QR match (`RECEIPT_VERIFY_QR_RE` or `_CCCD_QR_RE`) at `0°`, OR
           (b) a clear high-confidence classification (`SENSITIVE_ID_CARD` with confidence `>= 0.78`,
               OR `PAYMENT_OR_RECEIPT_PROOF` with extracted order/receipt reference AND
               amount/confidence `>= 0.78`),
           short-circuit immediately (`rotations_evaluated = 1`, `early_exited_at_zero_deg = True`)
           and SKIP the `180°`, `90°`, `270°` passes!
      2. If `0°` QR detects a non-`0°` rotation (e.g. `180°` upside-down CCCD QR), straighten
         directly to that verified angle (`early_exited_at_zero_deg = False`, `rotations_evaluated = 2`).
      3. Otherwise, when `0°` is unreadable, ambiguous, or low-confidence, continue scanning
         `180° -> 90° -> 270°` identically to preserve 100% accuracy on rotated CCCDs and receipts.
    """

    def _exec_single_ocr(frame: np.ndarray) -> list[Any] | None:
        if ocr_runner is not None:
            try:
                return list(ocr_runner(frame))
            except Exception as exc:
                logger.warning("Injected receipt ocr_runner failed: %s", exc)
                return None
        return _run_rapidocr_cpu(frame, models_dir=models_dir)

    qr_ctx = _prepare_qr_scan_context(bgr)
    evaluated_angles: list[int] = []

    def _mark_angle(deg: int) -> None:
        norm = deg % 360
        if norm not in evaluated_angles:
            evaluated_angles.append(norm)

    def _build_result(
        *,
        ocr_mode: OcrMode,
        entries: list[dict[str, Any]],
        chosen_straighten: int,
        qr_scan: dict[str, Any],
        early_exited_zero: bool,
    ) -> dict[str, Any]:
        detected_rot: DetectedRotationDeg = ((360 - chosen_straighten) % 360)  # type: ignore[assignment]
        return {
            "ocr_mode": ocr_mode,
            "entries": entries,
            "detected_rotation_deg": detected_rot,
            "chosen_straighten_deg": chosen_straighten,
            "qr_scan": qr_scan,
            "rotations_evaluated": max(1, min(4, len(evaluated_angles))),
            "early_exited_at_zero_deg": bool(early_exited_zero),
        }

    def _ocr_single_result(
        frame: np.ndarray,
        *,
        chosen_straighten: int,
        qr_scan: dict[str, Any],
        early_exited_zero: bool,
    ) -> dict[str, Any]:
        raw_items = _exec_single_ocr(frame)
        if raw_items is None:
            return _build_result(
                ocr_mode="FALLBACK_OFFLINE",
                entries=[],
                chosen_straighten=chosen_straighten,
                qr_scan=qr_scan,
                early_exited_zero=early_exited_zero,
            )
        return _build_result(
            ocr_mode="RAPIDOCR_ONNX_CPU",
            entries=_parse_ocr_entries(raw_items),
            chosen_straighten=chosen_straighten,
            qr_scan=qr_scan,
            early_exited_zero=early_exited_zero,
        )

    # ------------------------------------------------------------------
    # Phase 1: 0° Fast-Path Pass
    # ------------------------------------------------------------------
    _mark_angle(0)
    qr_0 = _scan_qr_single_angle(qr_ctx, 0)

    # Case 1A: Authoritative QR match (`RECEIPT_VERIFY_QR_RE` or `_CCCD_QR_RE`) upright at 0°
    if (
        qr_0["found"]
        and qr_0["has_authoritative_qr"]
        and int(qr_0["qr_detected_rotation_deg"]) == 0
    ):
        return _ocr_single_result(bgr, chosen_straighten=0, qr_scan=qr_0, early_exited_zero=True)

    # Case 1B: QR decoded at 0° scan revealed a non-0° document orientation (e.g. 180° CCCD QR)
    if qr_0["found"] and int(qr_0["qr_detected_rotation_deg"]) != 0:
        preferred_straighten = (360 - int(qr_0["qr_detected_rotation_deg"])) % 360
        _mark_angle(preferred_straighten)
        return _ocr_single_result(
            _rotate_bgr_clockwise(bgr, preferred_straighten),
            chosen_straighten=preferred_straighten,
            qr_scan=qr_0,
            early_exited_zero=False,
        )

    # Case 1C: Run OCR on 0° (either no QR on 0°, or non-authoritative generic QR at 0°)
    raw_items_0 = _exec_single_ocr(bgr)
    if raw_items_0 is None:
        # OCR engine offline: still check remaining QR angles only when finder candidates exist
        active_qr = qr_0
        if not active_qr["found"] and (
            qr_ctx["max_dim"] <= QR_FULL_ROTATION_MAX_DIMENSION
            or _qr_context_has_finder_candidate(qr_ctx)
        ):
            for extra_deg in (180, 90, 270):
                _mark_angle(extra_deg)
                cand_qr = _scan_qr_single_angle(qr_ctx, extra_deg)
                if cand_qr["found"]:
                    active_qr = cand_qr
                    break
        chosen_straight = (
            (360 - int(active_qr["qr_detected_rotation_deg"])) % 360
            if active_qr["has_qr_rotation"]
            else 0
        )
        return _build_result(
            ocr_mode="FALLBACK_OFFLINE",
            entries=[],
            chosen_straighten=chosen_straight,
            qr_scan=active_qr,
            early_exited_zero=False,
        )

    entries_0 = _parse_ocr_entries(raw_items_0)
    eval_0 = _evaluate_pass_classification(
        entries_0,
        cccd_qr_detected=bool(qr_0["cccd_qr_detected"]),
        receipt_verify_tokens=qr_0["receipt_verify_tokens"],
        safe_qr_payloads_for_refs=qr_0["safe_qr_payloads_for_refs"],
    )

    # Condition (b): Clear high-confidence SENSITIVE_ID_CARD (>= 0.78) OR
    # PAYMENT_OR_RECEIPT_PROOF (extracted order/receipt ref + amount + confidence >= 0.78)
    if eval_0["is_high_conf_sensitive_id"] or eval_0["is_high_conf_payment_receipt"]:
        return _build_result(
            ocr_mode="RAPIDOCR_ONNX_CPU",
            entries=entries_0,
            chosen_straighten=0,
            qr_scan=qr_0,
            early_exited_zero=True,
        )

    # Unreadable blank/dark/blurry non-QR frame: do not burn 3 extra CPU rotations
    if quality_issue is not None and not qr_0["found"]:
        return _build_result(
            ocr_mode="RAPIDOCR_ONNX_CPU",
            entries=entries_0,
            chosen_straighten=0,
            qr_scan=qr_0,
            early_exited_zero=False,
        )

    # ------------------------------------------------------------------
    # Phase 2: Multi-Angle Fallback (`180° -> 90° -> 270°`)
    # ------------------------------------------------------------------
    def _effective_orientation_score(
        pass_entries: list[dict[str, Any]],
        pass_eval: dict[str, Any],
    ) -> tuple[float, bool]:
        base_score, is_conf = _score_ocr_orientation(pass_entries)
        bonus = 0.0
        if pass_eval["is_high_conf_sensitive_id"]:
            bonus += 250.0
        elif pass_eval["is_sensitive_id"]:
            bonus += 120.0
        if pass_eval["is_high_conf_payment_receipt"]:
            bonus += 200.0
        return base_score + bonus, is_conf

    best_score, _ = _effective_orientation_score(entries_0, eval_0)
    best_entries: list[dict[str, Any]] = entries_0
    best_straighten: int = 0
    active_qr: dict[str, Any] = qr_0
    ocr_by_angle: dict[int, list[dict[str, Any]]] = {0: entries_0}

    for straighten_deg in (180, 90, 270):
        _mark_angle(straighten_deg)

        # Scan QR on this angle if no QR has been discovered yet
        if not active_qr["found"]:
            should_scan_qr = (
                straighten_deg == 180
                or qr_ctx["max_dim"] <= QR_FULL_ROTATION_MAX_DIMENSION
                or _qr_context_has_finder_candidate(qr_ctx)
            )
            if should_scan_qr:
                qr_cand = _scan_qr_single_angle(qr_ctx, straighten_deg)
                if qr_cand["found"]:
                    active_qr = qr_cand

        # If an authoritative QR was discovered pointing to a specific straightened angle,
        # run OCR on that exact angle immediately and accept!
        if active_qr["found"] and active_qr["has_authoritative_qr"]:
            qr_straighten = (360 - int(active_qr["qr_detected_rotation_deg"])) % 360
            _mark_angle(qr_straighten)
            if qr_straighten in ocr_by_angle:
                qr_entries = ocr_by_angle[qr_straighten]
            else:
                qr_frame = _rotate_bgr_clockwise(bgr, qr_straighten)
                raw_qr_items = _exec_single_ocr(qr_frame)
                qr_entries = _parse_ocr_entries(raw_qr_items) if raw_qr_items is not None else []
                ocr_by_angle[qr_straighten] = qr_entries
            return _build_result(
                ocr_mode="RAPIDOCR_ONNX_CPU",
                entries=qr_entries,
                chosen_straighten=qr_straighten,
                qr_scan=active_qr,
                early_exited_zero=False,
            )

        frame = _rotate_bgr_clockwise(bgr, straighten_deg)
        raw_items = _exec_single_ocr(frame)
        if raw_items is None:
            continue

        entries = _parse_ocr_entries(raw_items)
        ocr_by_angle[straighten_deg] = entries
        pass_eval = _evaluate_pass_classification(
            entries,
            cccd_qr_detected=bool(active_qr["cccd_qr_detected"]),
            receipt_verify_tokens=active_qr["receipt_verify_tokens"],
            safe_qr_payloads_for_refs=active_qr["safe_qr_payloads_for_refs"],
        )
        eff_score, is_confident = _effective_orientation_score(entries, pass_eval)

        if eff_score > best_score:
            best_score = eff_score
            best_entries = entries
            best_straighten = straighten_deg

        # Accept immediately when a rotated pass discovers a high-confidence ID card or receipt
        if (
            pass_eval["is_high_conf_sensitive_id"]
            or pass_eval["is_high_conf_payment_receipt"]
            or (is_confident and eff_score >= 80.0)
        ):
            break

    if active_qr["found"] and active_qr["has_authoritative_qr"]:
        chosen_straighten = (360 - int(active_qr["qr_detected_rotation_deg"])) % 360
    elif best_score <= 0.0:
        chosen_straighten = (
            (360 - int(active_qr["qr_detected_rotation_deg"])) % 360
            if active_qr["has_qr_rotation"]
            else 0
        )
    else:
        chosen_straighten = best_straighten

    return _build_result(
        ocr_mode="RAPIDOCR_ONNX_CPU",
        entries=best_entries,
        chosen_straighten=chosen_straighten,
        qr_scan=active_qr,
        early_exited_zero=False,
    )



def _detect_sensitive_id_card_with_confidence(
    entries: list[dict[str, Any]],
    *,
    cccd_qr_detected: bool,
    is_financial_receipt: bool,
) -> tuple[bool, list[tuple[tuple[int, int, int, int], str]], float]:
    """
    Detect sensitive identity documents (CCCD / CMND / Passport / physical Visa-Mastercard-NAPAS card),
    classify each OCR bounding box into its PII region tag (`ID_NUMBER`, `FULL_NAME`, `DOB`,
    `ADDRESS`, `PHONE`, `ID_TEXT`), and compute a calibrated `[0.0, 1.0]` classification confidence
    for the `0°` Early-Exit gate.
    """
    combined_folded = " ".join(e["folded"] for e in entries)
    combined_raw = " ".join(e["text"] for e in entries)

    has_strong_id_phrase = bool(_ID_STRONG_PHRASE_RE.search(combined_folded))
    has_republic_header = bool(_ID_REPUBLIC_HEADER_RE.search(combined_folded))

    matched_id_field_tags = {tag for tag, pattern in _ID_FIELD_PATTERNS if pattern.search(combined_folded)}

    has_cccd_12_digits = bool(_STANDALONE_CCCD_RE.search(combined_raw))
    has_id_card_ocr = (
        has_strong_id_phrase
        or (has_republic_header and (len(matched_id_field_tags) >= 1 or has_cccd_12_digits or "doc lap" in combined_folded))
        or (len(matched_id_field_tags) >= 2 and not is_financial_receipt)
    )

    # Physical payment card (front/back): never false-positive on NAPAS 247 bank transfer receipts!
    has_card_brand = bool(_PHYSICAL_CARD_BRAND_RE.search(combined_folded))
    has_card_meta = bool(_PHYSICAL_CARD_META_RE.search(combined_folded))
    has_16_digit_card = bool(_CARD_16_DIGIT_RE.search(combined_raw))
    has_transfer_signals = bool(
        is_financial_receipt
        or _TX_SUCCESS_PHRASE_RE.search(combined_folded)
        or _VND_AMOUNT_RE.search(combined_raw)
    )
    has_physical_bank_card = bool(
        (has_card_brand and has_card_meta)
        or (has_card_brand and has_16_digit_card and not has_transfer_signals)
        or (has_card_meta and has_16_digit_card and not has_transfer_signals)
    )

    is_sensitive_id = cccd_qr_detected or has_id_card_ocr or has_physical_bank_card
    if not is_sensitive_id:
        return False, [], 0.0

    if cccd_qr_detected:
        id_card_confidence = 0.98
    else:
        structural_score = 0.0
        if has_strong_id_phrase:
            structural_score += 0.68
        if has_republic_header:
            structural_score += 0.22
        if has_cccd_12_digits:
            structural_score += 0.28
        if matched_id_field_tags:
            structural_score += 0.18 * min(3, len(matched_id_field_tags))
        if has_physical_bank_card:
            structural_score += 0.62
            if has_16_digit_card:
                structural_score += 0.24
            if has_card_brand and has_card_meta:
                structural_score += 0.20

        if entries:
            ocr_scores = [
                max(0.0, min(1.0, float(e.get("score", 0.0))))
                for e in entries
            ]
            mean_ocr_conf = sum(ocr_scores) / float(len(ocr_scores))
        else:
            mean_ocr_conf = 0.0
        id_card_confidence = round(min(1.0, structural_score) * mean_ocr_conf, 4)

    tagged_boxes: list[tuple[tuple[int, int, int, int], str]] = []
    for entry in entries:
        xyxy = entry.get("xyxy")
        if xyxy is None:
            continue
        text = entry["text"]
        folded = entry["folded"]
        if (
            _STANDALONE_CCCD_RE.search(text)
            or _CARD_16_DIGIT_RE.search(text)
            or _CCCD_LABEL_RE.search(folded)
            or re.search(r"\b\d{9,12}\b", text)
        ):
            tag = "ID_NUMBER"
        elif _VN_PHONE_RE.search(text) or _PHONE_LABEL_RE.search(folded):
            tag = "PHONE"
        elif re.search(r"\b(?:ngay\s+sinh|date\s+of\s+birth|dob)\b", folded) or _TX_DATE_ONLY_RE.search(text):
            tag = "DOB"
        elif re.search(
            r"\b(?:que\s+quan|noi\s+thuong\s+tru|place\s+of\s+origin|place\s+of\s+residence|dia\s+chi|thuong\s+tru|phuong|quan|tinh|tp\s*hcm|ha\s+noi)\b",
            folded,
        ):
            tag = "ADDRESS"
        elif re.search(r"\b(?:ho\s+va\s+ten|full\s+name|surname)\b", folded) or (
            re.fullmatch(r"[A-ZÀ-Ỹ\s]{5,48}", text.strip())
            and not _ID_STRONG_PHRASE_RE.search(folded)
            and not _ID_REPUBLIC_HEADER_RE.search(folded)
        ):
            tag = "FULL_NAME"
        else:
            tag = "ID_TEXT"
        tagged_boxes.append((xyxy, tag))

    return True, tagged_boxes, id_card_confidence


def _count_non_receipt_ui_hits(entries: list[dict[str, Any]]) -> int:
    """Count non-receipt webpage / quiz / UI screenshot markers across OCR lines."""
    hits = 0
    quiz_options = 0
    for entry in entries:
        folded = entry["folded"]
        if _NON_RECEIPT_UI_RE.search(folded):
            hits += 1
        if _QUIZ_OPTION_LINE_RE.match(folded):
            quiz_options += 1
    if quiz_options >= 2:
        hits += 1
    return hits



def analyze_receipt_image(
    raw_bytes: bytes,
    *,
    attachment_type: AttachmentType = "AUTO",
    models_dir: str | Path | None = None,
    ocr_runner: Callable[[np.ndarray], Sequence[Any]] | None = None,
    include_original_clean: bool = False,
    original_format: Literal["webp", "png"] = "webp",
) -> dict[str, Any]:
    """
    Execute 100% CPU-only (0 MB GPU VRAM) multi-angle visual forensics, 4-category image
    classification, purchase reference extraction, and high-intensity Gaussian Blur +
    privacy shield PII redaction on EVERY chat image (`AUTO`, `BANK_RECEIPT`, `DAMAGE_PROOF`):
      1. Magic Bytes + 5MB size check
      2. EXIF / PNG-info / XMP tampering inspection (on RAW bytes BEFORE re-encode)
      3. Pure-OpenCV CPU image quality gate (BLANK / TOO_DARK / BLURRY)
      4. 64-bit OpenCV DCT perceptual hash (pHash)
      5. Multi-angle `0° -> 180° -> 90° -> 270°` QR scan (`cv2.QRCodeDetector`) +
         multi-angle CPU OCR (`RapidOCR` ONNX or injected `ocr_runner`)
      6. 4-category classification (`SENSITIVE_ID_CARD`, `PAYMENT_OR_RECEIPT_PROOF`,
         `GARMENT_PHOTO`, `INVALID_OR_UNREADABLE`) + Zero-PII `extractedReferences`
      7. High-intensity Visual PII Redaction (`sigma >= 28.0` Gaussian Blur + privacy overlay,
         YuNet CPU portrait detection on ID cards, STK prefix-only masking preserving last 4 digits)
      8. Clean PNG re-encode stripping 100% of EXIF/GPS/XMP metadata
    """
    t0 = time.perf_counter()

    # Step 1: Validate magic bytes & structural integrity
    validate_receipt_magic_bytes(raw_bytes)

    # Step 2: Inspect EXIF/XMP/PNG metadata BEFORE any re-encode
    exif_suspicious, exif_flags = inspect_exif_tampering(raw_bytes)

    # Decode into RGB/BGR (applying EXIF orientation safely)
    with Image.open(io.BytesIO(raw_bytes)) as img:
        normalized_rgb = ImageOps.exif_transpose(img).convert("RGB")
        bgr = cv2.cvtColor(np.asarray(normalized_rgb), cv2.COLOR_RGB2BGR)

    orig_h, orig_w = bgr.shape[:2]

    # Step 3: Pure-OpenCV CPU image quality inspection
    quality_eval = evaluate_image_quality(bgr)
    quality_issue: QualityIssue | None = quality_eval["quality_issue"]
    quality_score: float = float(quality_eval["quality_score"])

    # Step 4: 64-bit pHash on decoded visual content
    phash_hex = compute_phash_64bit(bgr)

    # Step 5: 0° Early-Exit + Multi-angle QR & CPU OCR (`0° -> 180° -> 90° -> 270°`)
    # Runs on UNREDACTED buffer FIRST for EVERY attachment_type (`AUTO`, `BANK_RECEIPT`, `DAMAGE_PROOF`).
    scan_result = _run_qr_and_ocr_with_early_exit(
        bgr,
        quality_issue=quality_issue,
        models_dir=models_dir,
        ocr_runner=ocr_runner,
    )
    qr_scan: dict[str, Any] = scan_result["qr_scan"]
    cccd_qr_detected: bool = bool(qr_scan["cccd_qr_detected"])
    cccd_qr_boxes: list[tuple[int, int, int, int]] = list(qr_scan["cccd_qr_boxes"])
    safe_qr_boxes: list[tuple[int, int, int, int]] = list(qr_scan["safe_qr_boxes"])
    detected_qr_payloads: list[str] = list(qr_scan["detected_qr_payloads"])
    qr_receipt_verify_tokens: list[str] = list(qr_scan["receipt_verify_tokens"])
    safe_qr_payloads_for_refs: list[str] = list(qr_scan["safe_qr_payloads_for_refs"])

    ocr_mode: OcrMode = scan_result["ocr_mode"]
    entries: list[dict[str, Any]] = scan_result["entries"]
    detected_rotation_deg: DetectedRotationDeg = scan_result["detected_rotation_deg"]
    chosen_straighten_deg: int = int(scan_result["chosen_straighten_deg"])
    rotations_evaluated: int = int(scan_result["rotations_evaluated"])
    early_exited_at_zero_deg: bool = bool(scan_result["early_exited_at_zero_deg"])

    ocr_extracted = _empty_ocr_extracted()
    receipt_extraction: dict[str, Any]
    redaction_targets_rot: list[dict[str, Any]] = []

    if ocr_mode == "FALLBACK_OFFLINE":
        receipt_extraction = _blank_receipt_extraction(
            "AMBIGUOUS_DOCUMENT",
            missing_required_fields=("FINANCIAL_LAYOUT", "AMOUNT", "TRANSACTION_STATUS", "ORDER_OR_TX_REF"),
        )
    else:
        receipt_extraction, ocr_extracted, _, redaction_targets_rot = _analyze_ocr_entries(entries)

    # Step 6: Sensitive ID Card check & Purchase References Extraction (Zero-PII)
    is_sensitive_id, id_tagged_boxes_rot, _ = _detect_sensitive_id_card_with_confidence(
        entries,
        cccd_qr_detected=cccd_qr_detected,
        is_financial_receipt=bool(receipt_extraction.get("isFinancialReceipt")),
    )

    ocr_text_lines = [e["text"] for e in entries]
    extracted_references = extract_purchase_references_from_ocr(
        ocr_text_lines,
        safe_qr_payloads_for_refs,
        receipt_verify_tokens=qr_receipt_verify_tokens,
        extracted_amount_vnd=receipt_extraction.get("extractedAmountVnd"),
        is_sensitive_id_card=is_sensitive_id,
    )

    # Sync normalized order code when OCR found compact code (e.g. ORD2026001234)
    if (
        not is_sensitive_id
        and receipt_extraction.get("extractedOrderCode") is None
        and extracted_references["orderCodes"]
    ):
        receipt_extraction["extractedOrderCode"] = extracted_references["orderCodes"][0]
        ocr_extracted["detectedOrderCode"] = extracted_references["orderCodes"][0]

    # Step 6a: Structured TryVibe Soft-Receipt Geometric Fallback (recovers Customer Info PII rows
    # on zoomed-out low-res screenshots even when small text in rows 1-3 is missed by OCR)
    upright_for_layout = _rotate_bgr_clockwise(bgr, chosen_straighten_deg)
    is_tryvibe_soft_receipt, tryvibe_geom_targets = (
        _detect_tryvibe_soft_receipt_geometric_fallback(
            upright_for_layout,
            entries,
            redaction_targets_rot,
            qr_receipt_verify_tokens,
        )
        if not is_sensitive_id and ocr_mode != "FALLBACK_OFFLINE"
        else (False, [])
    )
    if tryvibe_geom_targets:
        redaction_targets_rot.extend(tryvibe_geom_targets)

    # Step 6b: Classify into the 4 canonical `imageCategory` groups
    has_receipt_doc_ref = _has_receipt_doc_ref(extracted_references)
    has_extracted_amount = bool((receipt_extraction.get("extractedAmountVnd") or 0) > 0)
    has_any_purchase_or_tx_identifier = bool(
        has_receipt_doc_ref
        or extracted_references["orderCodes"]
        or receipt_extraction.get("extractedOrderCode")
        or receipt_extraction.get("transactionRef")
    )
    has_financial_receipt = bool(receipt_extraction.get("isFinancialReceipt"))
    is_ambiguous_financial = (
        receipt_extraction.get("documentClass") == "AMBIGUOUS_DOCUMENT"
        and float(receipt_extraction.get("receiptConfidence") or 0.0) >= 0.40
    )
    is_payment_or_receipt = (
        not is_sensitive_id
        and (
            has_receipt_doc_ref
            or has_financial_receipt
            or is_ambiguous_financial
            or is_tryvibe_soft_receipt
            or (bool(extracted_references["orderCodes"]) and has_extracted_amount)
        )
    )

    # Promote receiptExtraction cleanly when TryVibe receipt / verify-QR / valid ref + amount proves receipt!
    # NEVER fail a valid TryVibe receipt (`BL-...`, `TV-HMAC-...`, `1C26TTR...`, `/bien-lai/...`, or `ORD-...` + amount)
    # into `AMBIGUOUS_RECEIPT` just because phone/address/account PII is present or about to be masked!
    should_promote_valid_proof = bool(
        is_payment_or_receipt
        and not has_financial_receipt
        and (
            bool(extracted_references["receiptVerifyTokens"])
            or (
                (
                    has_receipt_doc_ref
                    or bool(extracted_references["orderCodes"])
                    or bool(receipt_extraction.get("extractedOrderCode"))
                )
                and has_extracted_amount
            )
            or (
                (
                    bool(extracted_references["receiptNumbers"])
                    or bool(extracted_references.get("verificationShortCodes"))
                    or bool(extracted_references["einvoiceNumbers"])
                )
                and not is_ambiguous_financial
            )
        )
    )
    if should_promote_valid_proof:
        receipt_extraction["isFinancialReceipt"] = True
        if receipt_extraction.get("documentClass") in ("NON_RECEIPT_IMAGE", "AMBIGUOUS_DOCUMENT"):
            receipt_extraction["documentClass"] = "BANK_TRANSFER_RECEIPT"
        receipt_extraction["receiptConfidence"] = max(
            float(receipt_extraction.get("receiptConfidence") or 0.0),
            0.85,
        )
        for ref_key, signal in (
            ("receiptVerifyTokens", "RECEIPT_VERIFY_QR"),
            ("receiptNumbers", "RECEIPT_NUMBER"),
            ("verificationShortCodes", "TV_HMAC_CODE"),
            ("einvoiceNumbers", "EINVOICE_NUMBER"),
            ("orderCodes", "ORDER_CODE"),
        ):
            if extracted_references.get(ref_key):
                _add_unique(receipt_extraction["semanticSignals"], signal)
        receipt_extraction["missingRequiredFields"] = []
        has_financial_receipt = True

    non_receipt_ui_hits = _count_non_receipt_ui_hits(entries)
    total_ocr_chars = sum(len(e["text"]) for e in entries)

    has_valid_financial_extraction = (
        has_financial_receipt
        and (
            (receipt_extraction.get("extractedAmountVnd") or 0) > 0
            or has_receipt_doc_ref
            or "SALES_OR_VAT_INVOICE" in (receipt_extraction.get("semanticSignals") or [])
        )
    )
    is_poor_quality_verdict = (
        quality_issue is not None
        and not is_sensitive_id
        and not has_valid_financial_extraction
    )

    image_category: ImageCategory
    if is_sensitive_id:
        image_category = "SENSITIVE_ID_CARD"
    elif is_payment_or_receipt:
        image_category = "PAYMENT_OR_RECEIPT_PROOF"
    elif is_poor_quality_verdict:
        image_category = "INVALID_OR_UNREADABLE"
    elif ocr_mode == "FALLBACK_OFFLINE":
        image_category = "INVALID_OR_UNREADABLE"
    elif (
        non_receipt_ui_hits == 0
        and len(entries) < 6
        and total_ocr_chars < 160
    ):
        image_category = "GARMENT_PHOTO"
    else:
        image_category = "INVALID_OR_UNREADABLE"

    # Zero-PII scrub of legacy/semantic fields for SENSITIVE_ID_CARD & clean extraction for GARMENT_PHOTO
    if image_category == "SENSITIVE_ID_CARD":
        ocr_extracted = _empty_ocr_extracted()
        receipt_extraction = _blank_receipt_extraction(
            "NON_RECEIPT_IMAGE", semantic_signals=("SENSITIVE_ID_CARD_DETECTED",)
        )
        extracted_references = _empty_extracted_references()
    elif image_category == "GARMENT_PHOTO" and attachment_type in ("AUTO", "DAMAGE_PROOF"):
        receipt_extraction = _blank_receipt_extraction("DAMAGE_PHOTO")

    # Step 7: High-Intensity Visual PII Redaction (Gaussian Blur sigma >= 28.0 + Privacy Overlay)
    output_bgr = bgr.copy()
    redacted_box_count = 0
    redacted_regions: list[str] = []
    seen_clipped_boxes: set[tuple[int, int, int, int]] = set()

    def _blur_box(
        box: tuple[int, int, int, int],
        region_tag: str,
        *,
        sigma: float,
        pad: int,
        overlay_color: tuple[int, int, int],
    ) -> None:
        nonlocal redacted_box_count
        clipped = _apply_gaussian_blur_privacy_box(
            output_bgr,
            box,
            sigma=sigma,
            pad_x_left=pad,
            pad_x_right=pad,
            pad_y=pad,
            overlay_color=overlay_color,
        )
        if clipped is not None:
            _add_unique(redacted_regions, region_tag)
            if clipped not in seen_clipped_boxes:
                seen_clipped_boxes.add(clipped)
                redacted_box_count += 1

    if image_category == "SENSITIVE_ID_CARD":
        # 7a. Run YuNet CPU face detector on straightened card to locate portrait photo
        upright_card = _rotate_bgr_clockwise(bgr, chosen_straighten_deg)
        upright_h, upright_w = upright_card.shape[:2]
        face_boxes_rot = _detect_faces_yunet_cpu(upright_card)
        if not face_boxes_rot:
            # Fallback ID card portrait zone (left side of Vietnam CCCD / passport)
            face_boxes_rot = [
                (
                    int(round(upright_w * 0.03)),
                    int(round(upright_h * 0.24)),
                    int(round(upright_w * 0.32)),
                    int(round(upright_h * 0.88)),
                )
            ]

        # 7b. Full-card high-intensity Gaussian Blur (sigma = 32.0 >= 28.0) so 0% of card leaks
        output_bgr = cv2.GaussianBlur(
            output_bgr,
            (0, 0),
            sigmaX=ID_CARD_BLUR_SIGMA,
            sigmaY=ID_CARD_BLUR_SIGMA,
        )
        _add_unique(redacted_regions, "CARD_SURFACE")

        # 7c. Opaque privacy shield overlays over QR(s), portrait face(s), and every ID text box
        id_shield = (15, 18, 24)
        for qr_box in cccd_qr_boxes:
            _blur_box(qr_box, "QR_ID", sigma=ID_CARD_BLUR_SIGMA, pad=8, overlay_color=id_shield)

        for face_box_rot in face_boxes_rot:
            face_orig = _map_box_from_rotated(face_box_rot, chosen_straighten_deg, orig_w, orig_h)
            _blur_box(face_orig, "PORTRAIT_FACE", sigma=ID_CARD_BLUR_SIGMA, pad=6, overlay_color=id_shield)

        for text_box_rot, region_tag in id_tagged_boxes_rot:
            text_orig = _map_box_from_rotated(text_box_rot, chosen_straighten_deg, orig_w, orig_h)
            _blur_box(text_orig, region_tag, sigma=ID_CARD_BLUR_SIGMA, pad=6, overlay_color=id_shield)

        if redacted_box_count == 0:
            redacted_box_count = 1
    else:
        # Receipt / Garment / Invalid: redact PII boxes mapped back to original coordinates
        # while enforcing protected safe-margin bounding boxes around `ORD-...`, `BL-...`,
        # `TV-HMAC-...`, `1C26TTR...`, product names, transfer content, QR verify codes, and amounts!
        target_entry_indices = {
            int(t["entry_idx"])
            for t in redaction_targets_rot
            if t.get("entry_idx") is not None
        }
        protected_boxes_orig: list[tuple[int, int, int, int]] = list(safe_qr_boxes)
        if image_category == "PAYMENT_OR_RECEIPT_PROOF":
            for e_idx, entry in enumerate(entries):
                if e_idx in target_entry_indices or entry["xyxy"] is None:
                    continue
                is_bal_entry = bool(_BALANCE_LABEL_RE.search(entry["folded"]))
                if _entry_has_protected_receipt_anchor(
                    entry["text"],
                    entry["folded"],
                    is_balance=is_bal_entry,
                ):
                    protected_boxes_orig.append(
                        _map_box_from_rotated(entry["xyxy"], chosen_straighten_deg, orig_w, orig_h)
                    )

        allowed_regions_non_receipt = {"PHONE", "ID_NUMBER", "QR_ID"}
        for target in redaction_targets_rot:
            region_tag = str(target["region"])
            if image_category != "PAYMENT_OR_RECEIPT_PROOF" and region_tag not in allowed_regions_non_receipt:
                continue
            box_rot = target["box"]
            is_partial_prefix = bool(target.get("partial_prefix", False))
            is_exact_bounds = bool(target.get("exact_bounds", False))
            box_orig = _map_box_from_rotated(box_rot, chosen_straighten_deg, orig_w, orig_h)

            if is_exact_bounds:
                pad_l, pad_r, pad_y = 0, 0, 0
            elif is_partial_prefix:
                # Zero padding on boundary toward last 4 digits / Ward-District suffix so it stays 100% crisp!
                if chosen_straighten_deg == 0:
                    pad_l, pad_r, pad_y = 2, 0, 4
                elif chosen_straighten_deg == 180:
                    pad_l, pad_r, pad_y = 0, 2, 4
                else:
                    pad_l, pad_r, pad_y = 0, 0, 0
            else:
                pad_l, pad_r, pad_y = 4, 4, 4

            padded_cand = (
                max(0, min(orig_w - 1, int(box_orig[0]) - pad_l)),
                max(0, min(orig_h - 1, int(box_orig[1]) - pad_y)),
                max(0, min(orig_w - 1, int(box_orig[2]) + pad_r)),
                max(0, min(orig_h - 1, int(box_orig[3]) + pad_y)),
            )
            safe_cand = (
                _clip_redaction_box_away_from_protected(
                    padded_cand,
                    protected_boxes_orig,
                    safe_margin=2,
                    img_w=orig_w,
                    img_h=orig_h,
                )
                if protected_boxes_orig
                else padded_cand
            )
            if safe_cand is None:
                continue

            _blur_box(safe_cand, region_tag, sigma=RECEIPT_PII_BLUR_SIGMA, pad=0, overlay_color=(0, 0, 0))

    pii_redacted = len(redacted_regions) > 0 and redacted_box_count > 0

    quality_flags: list[str] = list(quality_eval["quality_flags"]) if is_poor_quality_verdict else []
    combined_flags = list(exif_flags)
    for flag in quality_flags:
        _add_unique(combined_flags, flag)

    # Deterministic verdict precedence:
    #   Priority 1: SENSITIVE_ID_REDACTED (CCCD / CMND / Passport / physical card — NEVER bypassed!)
    #   Priority 2: IMAGE_QUALITY_POOR (quality gate fails & no valid financial extraction)
    #   Priority 3: EXIF_SUSPICIOUS (editing software / EXIF anomaly; still attaches receiptExtraction)
    #   Priority 4: UNVERIFIED_OFFLINE (RapidOCR unavailable & no QR proof)
    #   Priority 5: PAYMENT_OR_RECEIPT_PROOF / GARMENT_PHOTO / NON_RECEIPT_IMAGE
    forensics_verdict: ForensicsVerdict
    if image_category == "SENSITIVE_ID_CARD":
        forensics_verdict = "SENSITIVE_ID_REDACTED"
        _add_unique(quality_flags, SENSITIVE_ID_REDACTED_MESSAGE_VI)
    elif is_poor_quality_verdict:
        forensics_verdict = "IMAGE_QUALITY_POOR"
    elif exif_suspicious:
        forensics_verdict = "EXIF_SUSPICIOUS"
    elif ocr_mode == "FALLBACK_OFFLINE" and not is_payment_or_receipt:
        forensics_verdict = "UNVERIFIED_OFFLINE"
    elif image_category == "PAYMENT_OR_RECEIPT_PROOF":
        if has_financial_receipt:
            forensics_verdict = "CLEAN"
        else:
            forensics_verdict = "AMBIGUOUS_RECEIPT"
            _add_unique(quality_flags, SEMANTIC_AMBIGUOUS_RECEIPT_MESSAGE_VI)
    elif image_category == "GARMENT_PHOTO":
        if attachment_type == "BANK_RECEIPT":
            forensics_verdict = "NON_RECEIPT_IMAGE"
            _add_unique(quality_flags, SEMANTIC_NON_RECEIPT_MESSAGE_VI)
        else:
            forensics_verdict = "CLEAN"
    else:
        forensics_verdict = "NON_RECEIPT_IMAGE"
        _add_unique(quality_flags, SEMANTIC_NON_RECEIPT_MESSAGE_VI)

    # Compute `isIncompleteOrCropped` strictly on the ORIGINAL unredacted extraction:
    # True ONLY when a payment/receipt proof genuinely lacks BOTH purchase/transaction identifiers
    # (`ORD-...`, `BL-...`, `1C26TTR...`, `TV-HMAC-...`, `/bien-lai/...`, bank tx ref) AND amount!
    is_incomplete_or_cropped = bool(
        image_category == "PAYMENT_OR_RECEIPT_PROOF"
        and not has_any_purchase_or_tx_identifier
        and not has_extracted_amount
    )

    # Step 8: Re-encode clean PNG stripping ALL EXIF/GPS/XMP tags (+ optional Dual-Tier Unredacted Original)
    clean_png_bytes = _encode_clean_png_no_exif(output_bgr)
    masked_b64 = base64.b64encode(clean_png_bytes).decode("ascii")

    original_clean_b64: str | None = None
    original_clean_mime: str | None = None
    original_clean_byte_size: int | None = None
    if include_original_clean and image_category == "PAYMENT_OR_RECEIPT_PROOF":
        orig_clean_bytes, orig_mime = _encode_clean_original_no_exif(bgr, original_format)
        original_clean_b64 = base64.b64encode(orig_clean_bytes).decode("ascii")
        original_clean_mime = orig_mime
        original_clean_byte_size = len(orig_clean_bytes)

    processing_ms = max(0, int(round((time.perf_counter() - t0) * 1000)))

    payload_out: dict[str, Any] = {
        "maskedImageBase64": masked_b64,
        "mimeType": "image/png",
        "byteSize": len(clean_png_bytes),
        "phashHex": phash_hex,
        "exifSuspicious": exif_suspicious,
        "exifFlags": combined_flags,
        "qualityIssue": quality_issue,
        "qualityScore": quality_score,
        "qualityFlags": quality_flags,
        "forensicsVerdict": forensics_verdict,
        "imageCategory": image_category,
        "isIncompleteOrCropped": is_incomplete_or_cropped,
        "piiRedacted": pii_redacted,
        "redactedRegions": redacted_regions,
        "redactedFields": list(redacted_regions),
        "detectedRotationDeg": detected_rotation_deg,
        "detectedQrPayloads": detected_qr_payloads,
        "extractedReferences": extracted_references,
        "ocrMode": ocr_mode,
        "ocrExtracted": ocr_extracted,
        "extractedAmountVnd": receipt_extraction["extractedAmountVnd"],
        "extractedOrderCode": receipt_extraction["extractedOrderCode"],
        "extractedTxRef": receipt_extraction["transactionRef"],
        "receiptExtraction": receipt_extraction,
        "redactedBoxCount": redacted_box_count,
        "processingMs": processing_ms,
        "rotations_evaluated": rotations_evaluated,
        "early_exited_at_zero_deg": early_exited_at_zero_deg,
        "rotationsEvaluated": rotations_evaluated,
        "earlyExitedAtZeroDeg": early_exited_at_zero_deg,
    }
    if include_original_clean:
        payload_out["originalCleanBase64"] = original_clean_b64
        payload_out["originalCleanMimeType"] = original_clean_mime
        payload_out["originalCleanByteSize"] = original_clean_byte_size
    return payload_out


async def analyze_receipt_image_async(
    raw_bytes: bytes,
    *,
    attachment_type: AttachmentType = "AUTO",
    models_dir: str | Path | None = None,
    ocr_runner: Callable[[np.ndarray], Sequence[Any]] | None = None,
    include_original_clean: bool = False,
    original_format: Literal["webp", "png"] = "webp",
    max_concurrency: int | None = None,
) -> dict[str, Any]:
    """
    Async execution boundary for CPU receipt forensics bounded by an `asyncio.Semaphore`
    configured via `FORENSICS_CPU_MAX_CONCURRENCY` (default `2`, min `1`, max `8`).
    Sync callers can continue invoking `analyze_receipt_image(...)` directly.
    """
    semaphore = get_forensics_cpu_semaphore(max_concurrency)
    async with semaphore:
        return await asyncio.to_thread(
            analyze_receipt_image,
            raw_bytes,
            attachment_type=attachment_type,
            models_dir=models_dir,
            ocr_runner=ocr_runner,
            include_original_clean=include_original_clean,
            original_format=original_format,
        )
