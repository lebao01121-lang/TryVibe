import {
  AbuseRestrictionLevel,
  ChatAttachmentType,
  ChatImageProofCategory,
  ChatSessionStatus,
  CustomerLegitimacyVerdict,
  DEFAULT_MAX_RECEIPT_CLARIFICATION_TURNS,
  ErpReceiptCrossCheckMatchStatus,
  OrderReturnEligibilityReason,
  ReceiptForensicsVerdict,
  ReceiptMissingRequiredField,
  ReceiptOcrMode,
  type ChatCompensationResult,
  type ChatReceiptAttachment,
  type ChatSessionDto,
  type CustomerOrderProfile,
  type CustomerOrderSnapshotItem,
  type ErpReceiptCrossCheck,
  type ReceiptOcrExtracted,
  type ReceiptSemanticExtraction,
  type VerifiedOrderProofContext,
} from '@atelier/contracts';

export type AttachmentVerdictTone =
  | 'emerald'
  | 'amber'
  | 'orange'
  | 'rose'
  | 'neutral';

export interface ResolveAttachmentVerdictUiInput {
  attachmentType?: ChatAttachmentType | null;
  imageCategory?: ChatImageProofCategory | null;
  verdict: ReceiptForensicsVerdict;
  piiRedacted?: boolean | null;
  redactedBoxCount?: number | null;
  redactedRegions?: readonly string[] | null;
  isIncompleteOrCropped?: boolean | null;
  reconciliationDiffVnd?: number | null;
  ocrAmountVnd?: number | null;
  matchedOrderCode?: string | null;
  extractedOrderRefs?: readonly string[] | null;
  badgeLabelVi?: string | null;
  receiptExtraction?: ReceiptSemanticExtraction | null;
  erpReceiptCrossCheck?: ErpReceiptCrossCheck | null;
  verifiedOrderContext?: VerifiedOrderProofContext | null;
  sessionStatus?: ChatSessionStatus | null;
  orderCode?: string | null;
  ocrExtracted?: ReceiptOcrExtracted | null;
}

export interface AttachmentVerdictUi {
  primaryPill: string;
  secondaryPill: string | null;
  guidanceText: string | null;
  piiRedactedBadge: string | null;
  imageCategory: ChatImageProofCategory | null;
  tone: AttachmentVerdictTone;
  allowRetake: boolean;
  amountDisplay: string | null;
  bankLabel: string | null;
  orderCodeDisplay: string | null;
  openRmaHref: string | null;
  isDamageProof: boolean;
}

export interface ResolveStorefrontAbuseBannerUiInput {
  restrictionLevel?: AbuseRestrictionLevel | null;
  cooldownUntil?: string | null;
  strikeCount?: number | null;
  sessionStatus?: ChatSessionStatus | null;
  nowMs?: number;
  timeZone?: string;
}

export type StorefrontAbuseBannerTestId =
  | 'chat-abuse-warn-banner'
  | 'chat-abuse-cooldown-banner'
  | 'chat-abuse-locked-banner';

export interface StorefrontAbuseBannerUi {
  visible: boolean;
  effectiveLevel: AbuseRestrictionLevel;
  testId: StorefrontAbuseBannerTestId | null;
  title: string | null;
  description: string | null;
  unlockTimeLabel: string | null;
  remainingMinutes: number | null;
  strikeCount: number;
  tone: 'amber' | 'rose' | 'neutral';
  disableUpload: boolean;
  disableComposer: boolean;
  disableHandover: boolean;
}

export interface ClarificationProgressUi {
  visible: boolean;
  turnsUsed: number;
  maxTurns: number;
  stepLabel: string | null;
  percent: number;
  hintText: string | null;
  ctaLabel: string;
}

const DEFAULT_VN_TIMEZONE = 'Asia/Ho_Chi_Minh';

const FRAUD_VERDICTS: ReadonlySet<ReceiptForensicsVerdict> = new Set([
  ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT,
  ReceiptForensicsVerdict.EXIF_SUSPICIOUS,
  ReceiptForensicsVerdict.DUPLICATE_RECEIPT,
]);

const INVALID_MATCH_STATUSES: ReadonlySet<ErpReceiptCrossCheckMatchStatus> =
  new Set([
    ErpReceiptCrossCheckMatchStatus.WRONG_RECEIVER,
    ErpReceiptCrossCheckMatchStatus.RECEIVER_MISMATCH,
    ErpReceiptCrossCheckMatchStatus.DUPLICATE_TX_REF,
  ]);

function normalizeOrderCodeDisplay(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/^#+/, '').trim().toUpperCase();
  return cleaned.length > 0 ? cleaned : null;
}

export function formatReceiptAmountVnd(
  amountVnd: number | null | undefined,
): string | null {
  if (
    typeof amountVnd !== 'number' ||
    !Number.isFinite(amountVnd) ||
    amountVnd <= 0
  ) {
    return null;
  }
  const rounded = Math.round(amountVnd);
  try {
    return `${new Intl.NumberFormat('vi-VN').format(rounded)}₫`;
  } catch {
    return `${rounded.toLocaleString('en-US').replace(/,/g, '.')}₫`;
  }
}

export function formatCooldownUntilTimeHHmm(
  cooldownUntil: string | null | undefined,
  timeZone: string = DEFAULT_VN_TIMEZONE,
): string | null {
  if (typeof cooldownUntil !== 'string' || !cooldownUntil.trim()) {
    return null;
  }
  const timestampMs = Date.parse(cooldownUntil);
  if (!Number.isFinite(timestampMs)) {
    return null;
  }
  const date = new Date(timestampMs);
  try {
    const formatted = new Intl.DateTimeFormat('vi-VN', {
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      timeZone,
    }).format(date);
    return formatted.replace(/^24:/, '00:');
  } catch {
    try {
      const fallback = new Intl.DateTimeFormat('vi-VN', {
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).format(date);
      return fallback.replace(/^24:/, '00:');
    } catch {
      return null;
    }
  }
}

export function getAttachmentVerdictToneClasses(
  tone: AttachmentVerdictTone,
  surface: 'dark' | 'light' = 'light',
): { primary: string; secondary: string } {
  const dark = surface === 'dark';
  switch (tone) {
    case 'emerald':
      return {
        primary: dark
          ? 'border-emerald-400/50 bg-emerald-950/75 text-emerald-200'
          : 'border-emerald-600/45 bg-emerald-50 text-emerald-800',
        secondary: dark
          ? 'border-emerald-400/30 bg-emerald-950/45 text-emerald-100/90'
          : 'border-emerald-500/30 bg-emerald-50/70 text-emerald-900',
      };
    case 'amber':
      return {
        primary: dark
          ? 'border-amber-400/55 bg-amber-950/75 text-amber-200'
          : 'border-amber-500/55 bg-amber-50 text-amber-900',
        secondary: dark
          ? 'border-amber-400/35 bg-amber-950/45 text-amber-100/90'
          : 'border-amber-400/40 bg-amber-50/75 text-amber-900',
      };
    case 'orange':
      return {
        primary: dark
          ? 'border-orange-400/55 bg-orange-950/75 text-orange-200'
          : 'border-orange-500/50 bg-orange-50 text-orange-900',
        secondary: dark
          ? 'border-orange-400/35 bg-orange-950/45 text-orange-100/90'
          : 'border-orange-400/40 bg-orange-50/75 text-orange-900',
      };
    case 'rose':
      return {
        primary: dark
          ? 'border-rose-400/55 bg-rose-950/80 text-rose-200'
          : 'border-rose-500/50 bg-rose-50 text-rose-800',
        secondary: dark
          ? 'border-rose-400/35 bg-rose-950/45 text-rose-100/90'
          : 'border-rose-400/40 bg-rose-50/75 text-rose-900',
      };
    case 'neutral':
    default:
      return {
        primary: dark
          ? 'border-white/25 bg-[#27272A] text-[#FFFFFF]'
          : 'border-[#E5E5E3] bg-[#F6F6F5] text-[#111111]',
        secondary: dark
          ? 'border-white/15 bg-[#18181B] text-[#E5E5E3]'
          : 'border-[#E5E5E3] bg-[#FFFFFF] text-[#666660]',
      };
  }
}

export function resolveAttachmentVerdictUi(
  input: ResolveAttachmentVerdictUiInput,
): AttachmentVerdictUi {
  const {
    attachmentType,
    imageCategory,
    verdict,
    piiRedacted,
    redactedBoxCount,
    isIncompleteOrCropped,
    reconciliationDiffVnd,
    ocrAmountVnd,
    matchedOrderCode,
    extractedOrderRefs,
    receiptExtraction,
    erpReceiptCrossCheck,
    verifiedOrderContext,
    sessionStatus,
    orderCode,
    ocrExtracted,
  } = input;

  const orderCodeDisplay =
    normalizeOrderCodeDisplay(orderCode) ??
    normalizeOrderCodeDisplay(matchedOrderCode) ??
    normalizeOrderCodeDisplay(verifiedOrderContext?.orderCode) ??
    normalizeOrderCodeDisplay(erpReceiptCrossCheck?.matchedOrderCode) ??
    normalizeOrderCodeDisplay(receiptExtraction?.extractedOrderCode) ??
    normalizeOrderCodeDisplay(ocrExtracted?.detectedOrderCode) ??
    normalizeOrderCodeDisplay(extractedOrderRefs?.[0]);

  const isPiiRedacted = Boolean(
    piiRedacted === true ||
      (typeof redactedBoxCount === 'number' && redactedBoxCount > 0) ||
      verdict === ReceiptForensicsVerdict.SENSITIVE_ID_REDACTED ||
      imageCategory === ChatImageProofCategory.SENSITIVE_ID_CARD,
  );
  const piiRedactedBadge = isPiiRedacted
    ? '🔒 Đã tự động che thông tin nhạy cảm'
    : null;

  // 1. SENSITIVE_ID_CARD / SENSITIVE_ID_REDACTED (CCCD / ID card) — always highest priority
  if (
    imageCategory === ChatImageProofCategory.SENSITIVE_ID_CARD ||
    verdict === ReceiptForensicsVerdict.SENSITIVE_ID_REDACTED
  ) {
    return {
      primaryPill: '🔒 Đã tự động che thông tin nhạy cảm',
      secondaryPill: '⚠️ Chưa đúng chứng từ mua hàng',
      guidanceText:
        'Vui lòng gửi lại hóa đơn, biên lai (BL-...) hoặc ảnh lịch sử chuyển khoản.',
      piiRedactedBadge: '🔒 Đã tự động che thông tin nhạy cảm',
      imageCategory: ChatImageProofCategory.SENSITIVE_ID_CARD,
      tone: 'amber',
      allowRetake: true,
      amountDisplay: null,
      bankLabel: null,
      orderCodeDisplay: null,
      openRmaHref: null,
      isDamageProof: false,
    };
  }

  // 2. INVALID_OR_UNREADABLE (or non-receipt / poor quality when not explicitly a valid garment photo)
  if (
    imageCategory === ChatImageProofCategory.INVALID_OR_UNREADABLE ||
    (!imageCategory &&
      (verdict === ReceiptForensicsVerdict.NON_RECEIPT_IMAGE ||
        verdict === ReceiptForensicsVerdict.IMAGE_QUALITY_POOR))
  ) {
    if (verdict === ReceiptForensicsVerdict.UNVERIFIED_OFFLINE) {
      return {
        primaryPill: 'Đang tạm bận đọc ảnh',
        secondaryPill: 'Vui lòng chọn đơn bên dưới hoặc nhắn mã đơn ORD-...',
        guidanceText: null,
        piiRedactedBadge,
        imageCategory: ChatImageProofCategory.INVALID_OR_UNREADABLE,
        tone: 'amber',
        allowRetake: true,
        amountDisplay: null,
        bankLabel: null,
        orderCodeDisplay: null,
        openRmaHref: null,
        isDamageProof: false,
      };
    }

    if (verdict === ReceiptForensicsVerdict.IMAGE_QUALITY_POOR) {
      return {
        primaryPill: 'Ảnh bị mờ / chưa đọc được mã',
        secondaryPill: 'Vui lòng gửi lại hóa đơn / lịch sử chuyển khoản',
        guidanceText: null,
        piiRedactedBadge,
        imageCategory: ChatImageProofCategory.INVALID_OR_UNREADABLE,
        tone: 'amber',
        allowRetake: true,
        amountDisplay: null,
        bankLabel: null,
        orderCodeDisplay: null,
        openRmaHref: null,
        isDamageProof: false,
      };
    }

    return {
      primaryPill: '⚠️ Chưa đúng chứng từ mua hàng',
      secondaryPill: 'Vui lòng gửi lại hóa đơn / lịch sử chuyển khoản',
      guidanceText: null,
      piiRedactedBadge,
      imageCategory: ChatImageProofCategory.INVALID_OR_UNREADABLE,
      tone: 'orange',
      allowRetake: true,
      amountDisplay: null,
      bankLabel: null,
      orderCodeDisplay: null,
      openRmaHref: null,
      isDamageProof: false,
    };
  }

  // 3. GARMENT_PHOTO (actual garment photo — dynamic neutral labeling)
  if (
    imageCategory === ChatImageProofCategory.GARMENT_PHOTO ||
    (!imageCategory && attachmentType === ChatAttachmentType.DAMAGE_PROOF)
  ) {
    const openRmaHref = orderCodeDisplay
      ? `/don-hang/${encodeURIComponent(orderCodeDisplay)}?openRma=1`
      : null;

    if (verdict === ReceiptForensicsVerdict.IMAGE_QUALITY_POOR) {
      return {
        primaryPill: 'Ảnh sản phẩm thực tế',
        secondaryPill: 'Ảnh bị mờ / thiếu sáng — Vui lòng chụp lại rõ nét',
        guidanceText: null,
        piiRedactedBadge,
        imageCategory: ChatImageProofCategory.GARMENT_PHOTO,
        tone: 'amber',
        allowRetake: true,
        amountDisplay: null,
        bankLabel: null,
        orderCodeDisplay,
        openRmaHref,
        isDamageProof: true,
      };
    }

    if (FRAUD_VERDICTS.has(verdict)) {
      return {
        primaryPill: 'Ảnh sản phẩm thực tế',
        secondaryPill: 'Cần chuyên viên kiểm tra hình ảnh đính kèm',
        guidanceText: null,
        piiRedactedBadge,
        imageCategory: ChatImageProofCategory.GARMENT_PHOTO,
        tone: 'rose',
        allowRetake: false,
        amountDisplay: null,
        bankLabel: null,
        orderCodeDisplay,
        openRmaHref,
        isDamageProof: true,
      };
    }

    return {
      primaryPill: 'Ảnh sản phẩm thực tế',
      secondaryPill: orderCodeDisplay
        ? `Gắn kèm đơn #${orderCodeDisplay}`
        : 'Hình ảnh sản phẩm thực tế',
      guidanceText: null,
      piiRedactedBadge,
      imageCategory: ChatImageProofCategory.GARMENT_PHOTO,
      tone:
        verdict === ReceiptForensicsVerdict.UNVERIFIED_OFFLINE
          ? 'neutral'
          : 'emerald',
      allowRetake: false,
      amountDisplay: null,
      bankLabel: null,
      orderCodeDisplay,
      openRmaHref,
      isDamageProof: true,
    };
  }

  // 4. PAYMENT_OR_RECEIPT_PROOF & AUTO fallback — dynamic verdict-driven labels
  const matchStatus = erpReceiptCrossCheck?.matchStatus ?? null;
  const reasonCode =
    erpReceiptCrossCheck?.reasonCode?.trim().toUpperCase() ?? null;
  const missingFields = receiptExtraction?.missingRequiredFields ?? [];

  const extractedAmountVnd =
    receiptExtraction?.extractedAmountVnd ??
    erpReceiptCrossCheck?.extractedAmountVnd ??
    ocrExtracted?.detectedAmountVnd ??
    ocrAmountVnd ??
    null;
  const amountDisplay = formatReceiptAmountVnd(extractedAmountVnd);
  const bankLabel =
    receiptExtraction?.bankOrWalletName?.trim() ||
    ocrExtracted?.detectedBankName?.trim() ||
    null;
  const effectiveCategory =
    imageCategory ??
    (attachmentType === ChatAttachmentType.BANK_RECEIPT
      ? ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF
      : null);

  if (
    FRAUD_VERDICTS.has(verdict) ||
    (matchStatus !== null && INVALID_MATCH_STATUSES.has(matchStatus))
  ) {
    return {
      primaryPill: 'Chứng từ không hợp lệ',
      secondaryPill: 'Phát hiện trùng lặp / sai thông tin thụ hưởng',
      guidanceText: null,
      piiRedactedBadge,
      imageCategory: effectiveCategory,
      tone: 'rose',
      allowRetake: false,
      amountDisplay: null,
      bankLabel: null,
      orderCodeDisplay,
      openRmaHref: null,
      isDamageProof: false,
    };
  }

  if (verdict === ReceiptForensicsVerdict.UNVERIFIED_OFFLINE) {
    return {
      primaryPill: 'Đang tạm bận đọc ảnh',
      secondaryPill: 'Vui lòng chọn đơn bên dưới hoặc nhắn mã đơn ORD-...',
      guidanceText: null,
      piiRedactedBadge,
      imageCategory: effectiveCategory,
      tone: 'amber',
      allowRetake: true,
      amountDisplay: null,
      bankLabel: null,
      orderCodeDisplay: null,
      openRmaHref: null,
      isDamageProof: false,
    };
  }

  if (verdict === ReceiptForensicsVerdict.NON_RECEIPT_IMAGE) {
    return {
      primaryPill: '⚠️ Chưa đúng chứng từ mua hàng',
      secondaryPill: 'Vui lòng gửi lại hóa đơn / lịch sử chuyển khoản',
      guidanceText: null,
      piiRedactedBadge,
      imageCategory: ChatImageProofCategory.INVALID_OR_UNREADABLE,
      tone: 'orange',
      allowRetake: true,
      amountDisplay: null,
      bankLabel: null,
      orderCodeDisplay: null,
      openRmaHref: null,
      isDamageProof: false,
    };
  }

  if (verdict === ReceiptForensicsVerdict.IMAGE_QUALITY_POOR) {
    return {
      primaryPill: 'Ảnh bị mờ / chưa đọc được mã',
      secondaryPill: 'Vui lòng gửi lại hóa đơn / lịch sử chuyển khoản',
      guidanceText: null,
      piiRedactedBadge,
      imageCategory: ChatImageProofCategory.INVALID_OR_UNREADABLE,
      tone: 'amber',
      allowRetake: true,
      amountDisplay: null,
      bankLabel: null,
      orderCodeDisplay: null,
      openRmaHref: null,
      isDamageProof: false,
    };
  }

  if (matchStatus === ErpReceiptCrossCheckMatchStatus.ALREADY_PAID_IN_ERP) {
    return {
      primaryPill: '✓ Đơn đã thanh toán',
      secondaryPill: 'Đang xử lý giao hàng — Không cần chờ đối soát',
      guidanceText: null,
      piiRedactedBadge,
      imageCategory: ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
      tone: 'emerald',
      allowRetake: false,
      amountDisplay,
      bankLabel,
      orderCodeDisplay,
      openRmaHref: null,
      isDamageProof: false,
    };
  }

  if (
    verdict === ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH ||
    matchStatus === ErpReceiptCrossCheckMatchStatus.EXACT_MATCH ||
    matchStatus === ErpReceiptCrossCheckMatchStatus.MATCHED ||
    verifiedOrderContext?.matched === true ||
    (imageCategory === ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF &&
      isIncompleteOrCropped === false &&
      reconciliationDiffVnd === 0)
  ) {
    const isWithAgent =
      sessionStatus === ChatSessionStatus.ESCALATED_TO_HUMAN ||
      sessionStatus === ChatSessionStatus.AGENT_HANDLING;
    const secondaryPill = verifiedOrderContext?.matched
      ? verifiedOrderContext.returnPolicy.eligible
        ? 'Khớp thông tin đơn hàng · Đủ điều kiện đổi trả'
        : 'Khớp thông tin đơn hàng · Quá hạn đổi trả'
      : isWithAgent
        ? 'Khớp số tiền đơn hàng · Đã chuyển chuyên viên'
        : 'Khớp thông tin đơn hàng trên hệ thống';

    return {
      primaryPill: '✓ Chứng từ mua hàng / Chuyển khoản',
      secondaryPill,
      guidanceText: null,
      piiRedactedBadge,
      imageCategory: ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
      tone: 'emerald',
      allowRetake: false,
      amountDisplay,
      bankLabel,
      orderCodeDisplay,
      openRmaHref:
        verifiedOrderContext?.matched &&
        verifiedOrderContext.returnPolicy.eligible &&
        orderCodeDisplay
          ? `/don-hang/${encodeURIComponent(orderCodeDisplay)}?openRma=1`
          : null,
      isDamageProof: false,
    };
  }

  if (
    verdict === ReceiptForensicsVerdict.AMOUNT_MISMATCH ||
    matchStatus === ErpReceiptCrossCheckMatchStatus.AMOUNT_DISCREPANCY ||
    matchStatus === ErpReceiptCrossCheckMatchStatus.AMOUNT_MISMATCH ||
    (typeof reconciliationDiffVnd === 'number' &&
      Number.isFinite(reconciliationDiffVnd) &&
      reconciliationDiffVnd !== 0)
  ) {
    const isWithAgent =
      sessionStatus === ChatSessionStatus.ESCALATED_TO_HUMAN ||
      sessionStatus === ChatSessionStatus.AGENT_HANDLING;
    return {
      primaryPill: '⚠ Lệch số tiền chuyển khoản',
      secondaryPill: isWithAgent
        ? 'Chờ chuyên viên kiểm tra chênh lệch'
        : 'Cần xác nhận chênh lệch',
      guidanceText: null,
      piiRedactedBadge,
      imageCategory: ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
      tone: 'amber',
      allowRetake: false,
      amountDisplay,
      bankLabel,
      orderCodeDisplay,
      openRmaHref: null,
      isDamageProof: false,
    };
  }

  // OCR-before-redaction guarantee: a valid PAYMENT_OR_RECEIPT_PROOF with
  // isIncompleteOrCropped === false must NEVER show a false "Thiếu thông tin / cắt góc" badge!
  if (
    imageCategory === ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF &&
    isIncompleteOrCropped === false &&
    missingFields.length === 0 &&
    reasonCode !== 'GUEST_OTP_REQUIRED_FOR_ORDER' &&
    reasonCode !== 'UNVERIFIED_ORDER_OWNERSHIP' &&
    matchStatus !== ErpReceiptCrossCheckMatchStatus.UNVERIFIED_ORDER_OWNERSHIP &&
    matchStatus !== ErpReceiptCrossCheckMatchStatus.ORDER_NOT_FOUND &&
    matchStatus !== ErpReceiptCrossCheckMatchStatus.ORDER_NOT_FOUND_OR_MISSING
  ) {
    return {
      primaryPill: '✓ Chứng từ mua hàng / Chuyển khoản',
      secondaryPill: orderCodeDisplay
        ? `Đã kiểm tra an toàn · Đơn #${orderCodeDisplay}`
        : 'Đã kiểm tra an toàn',
      guidanceText: null,
      piiRedactedBadge,
      imageCategory: ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
      tone: 'emerald',
      allowRetake: false,
      amountDisplay,
      bankLabel,
      orderCodeDisplay,
      openRmaHref: null,
      isDamageProof: false,
    };
  }

  if (verdict === ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT) {
    let secondaryPill = 'Chưa đủ thông tin giao dịch để đối soát';
    if (missingFields.includes(ReceiptMissingRequiredField.AMOUNT)) {
      secondaryPill = 'Thiếu số tiền giao dịch';
    } else if (
      reasonCode === 'GUEST_OTP_REQUIRED_FOR_ORDER' ||
      reasonCode === 'UNVERIFIED_ORDER_OWNERSHIP' ||
      matchStatus === ErpReceiptCrossCheckMatchStatus.UNVERIFIED_ORDER_OWNERSHIP
    ) {
      secondaryPill = 'Cần xác thực OTP đơn hàng';
    } else if (
      matchStatus ===
        ErpReceiptCrossCheckMatchStatus.ORDER_NOT_FOUND_OR_MISSING ||
      matchStatus === ErpReceiptCrossCheckMatchStatus.ORDER_NOT_FOUND ||
      reasonCode === 'ORDER_NOT_FOUND_OR_MISSING' ||
      reasonCode === 'ORDER_CODE_MISSING' ||
      missingFields.includes(ReceiptMissingRequiredField.ORDER_OR_TX_REF)
    ) {
      secondaryPill = 'Chưa rõ mã đơn #ORD-...';
    } else if (
      missingFields.includes(ReceiptMissingRequiredField.TRANSACTION_STATUS)
    ) {
      secondaryPill = 'Thiếu trạng thái giao dịch thành công';
    } else if (
      missingFields.includes(ReceiptMissingRequiredField.FINANCIAL_LAYOUT)
    ) {
      secondaryPill = 'Thiếu khung biên lai ngân hàng/ví';
    } else if (
      matchStatus === ErpReceiptCrossCheckMatchStatus.ERP_UNAVAILABLE
    ) {
      secondaryPill = 'Hệ thống đối soát tạm bận · Vui lòng thử lại';
    }

    return {
      primaryPill: 'Chứng từ thiếu thông tin',
      secondaryPill,
      guidanceText: null,
      piiRedactedBadge,
      imageCategory: ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
      tone: 'amber',
      allowRetake: true,
      amountDisplay,
      bankLabel,
      orderCodeDisplay,
      openRmaHref: null,
      isDamageProof: false,
    };
  }

  if (
    verdict === ReceiptForensicsVerdict.CLEAN ||
    imageCategory === ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF
  ) {
    return {
      primaryPill: '✓ Chứng từ mua hàng / Chuyển khoản',
      secondaryPill: orderCodeDisplay
        ? `Đã kiểm tra an toàn · Đơn #${orderCodeDisplay}`
        : 'Đã kiểm tra an toàn',
      guidanceText: null,
      piiRedactedBadge,
      imageCategory: ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
      tone: 'emerald',
      allowRetake: false,
      amountDisplay,
      bankLabel,
      orderCodeDisplay,
      openRmaHref: null,
      isDamageProof: false,
    };
  }

  return {
    primaryPill: 'Ảnh đính kèm đang kiểm tra',
    secondaryPill: 'Hệ thống đang kiểm tra chứng từ tự động',
    guidanceText: null,
    piiRedactedBadge,
    imageCategory: effectiveCategory,
    tone: 'neutral',
    allowRetake: false,
    amountDisplay,
    bankLabel,
    orderCodeDisplay,
    openRmaHref: null,
    isDamageProof: false,
  };
}

export function resolveStorefrontAbuseBannerUi(
  input: ResolveStorefrontAbuseBannerUiInput,
): StorefrontAbuseBannerUi {
  const nowMs =
    typeof input.nowMs === 'number' && Number.isFinite(input.nowMs)
      ? input.nowMs
      : Date.now();
  const strikeCount = Math.max(0, Math.round(input.strikeCount ?? 0));
  const isFlaggedAbuseSession =
    input.sessionStatus === ChatSessionStatus.FLAGGED_ABUSE;
  const rawLevel = input.restrictionLevel ?? AbuseRestrictionLevel.NONE;

  const cooldownMs =
    typeof input.cooldownUntil === 'string' && input.cooldownUntil.trim()
      ? Date.parse(input.cooldownUntil)
      : Number.NaN;
  const hasValidCooldown = Number.isFinite(cooldownMs);
  const isCooldownExpired = hasValidCooldown && cooldownMs <= nowMs;
  const remainingMinutes =
    hasValidCooldown && cooldownMs > nowMs
      ? Math.max(1, Math.ceil((cooldownMs - nowMs) / 60_000))
      : null;
  const unlockTimeLabel =
    hasValidCooldown && cooldownMs > nowMs
      ? formatCooldownUntilTimeHHmm(input.cooldownUntil, input.timeZone)
      : null;

  if (
    isFlaggedAbuseSession ||
    (rawLevel === AbuseRestrictionLevel.SESSION_LOCKED && !isCooldownExpired)
  ) {
    const title = unlockTimeLabel
      ? `Phiên hỗ trợ tạm khóa đến ${unlockTimeLabel}`
      : 'Phiên hỗ trợ đang tạm khóa theo chính sách bảo mật';
    const description = unlockTimeLabel
      ? `Phát hiện nhiều lần gửi tệp không hợp lệ liên tiếp${remainingMinutes ? ` (còn khoảng ${remainingMinutes} phút)` : ''}. Vui lòng thử lại sau ${unlockTimeLabel}.`
      : 'Phiên trò chuyện tạm thời bị khóa do gửi nhiều tệp không hợp lệ liên tiếp. Vui lòng thử lại sau khi hết thời gian khóa.';
    return {
      visible: true,
      effectiveLevel: AbuseRestrictionLevel.SESSION_LOCKED,
      testId: 'chat-abuse-locked-banner',
      title,
      description,
      unlockTimeLabel,
      remainingMinutes,
      strikeCount,
      tone: 'rose',
      disableUpload: true,
      disableComposer: true,
      disableHandover: true,
    };
  }

  if (
    rawLevel === AbuseRestrictionLevel.UPLOAD_COOLDOWN &&
    !isCooldownExpired
  ) {
    const title = unlockTimeLabel
      ? `Tạm khóa gửi tệp đến ${unlockTimeLabel}`
      : 'Tạm khóa gửi tệp trong ít phút';
    const description = unlockTimeLabel
      ? `Tính năng tải ảnh & kết nối chuyên viên tạm nghỉ${remainingMinutes ? ` (còn khoảng ${remainingMinutes} phút)` : ''}. Quý khách vẫn có thể đọc lịch sử và nhắn mã đơn #ORD-...`
      : 'Tính năng tải ảnh & kết nối chuyên viên đang tạm nghỉ do gửi ảnh không hợp lệ liên tiếp. Quý khách vẫn có thể đọc lịch sử và nhắn mã đơn #ORD-...';
    return {
      visible: true,
      effectiveLevel: AbuseRestrictionLevel.UPLOAD_COOLDOWN,
      testId: 'chat-abuse-cooldown-banner',
      title,
      description,
      unlockTimeLabel,
      remainingMinutes,
      strikeCount,
      tone: 'amber',
      disableUpload: true,
      disableComposer: false,
      disableHandover: true,
    };
  }

  if (rawLevel === AbuseRestrictionLevel.WARN) {
    return {
      visible: true,
      effectiveLevel: AbuseRestrictionLevel.WARN,
      testId: 'chat-abuse-warn-banner',
      title: 'Lưu ý: Vui lòng kiểm tra kỹ ảnh biên lai trước khi gửi',
      description:
        'Hệ thống chỉ tiếp nhận ảnh giao dịch thật từ ngân hàng/ví điện tử. Tải sai loại ảnh nhiều lần liên tiếp sẽ tạm khóa gửi tệp.',
      unlockTimeLabel: null,
      remainingMinutes: null,
      strikeCount,
      tone: 'amber',
      disableUpload: false,
      disableComposer: false,
      disableHandover: false,
    };
  }

  return {
    visible: false,
    effectiveLevel: AbuseRestrictionLevel.NONE,
    testId: null,
    title: null,
    description: null,
    unlockTimeLabel: null,
    remainingMinutes: null,
    strikeCount,
    tone: 'neutral',
    disableUpload: false,
    disableComposer: false,
    disableHandover: false,
  };
}

export function canCustomerResumeAiInSession(
  session:
    | (Pick<ChatSessionDto, 'status'> &
        Partial<Pick<ChatSessionDto, 'aiMuted' | 'customerCanResumeAi'>>)
    | null
    | undefined,
): boolean {
  if (!session) return false;
  if (session.status !== ChatSessionStatus.ESCALATED_TO_HUMAN) return false;
  return session.aiMuted === false || session.customerCanResumeAi !== false;
}

export function shouldShowOneWayHandoverBanner(
  session:
    | (Pick<ChatSessionDto, 'status'> &
        Partial<
          Pick<
            ChatSessionDto,
            | 'aiMuted'
            | 'customerCanResumeAi'
            | 'handoverLockedOneWay'
            | 'abuseRestrictionLevel'
            | 'abuseStrikeSnapshot'
          >
        >)
    | null
    | undefined,
): boolean {
  if (!session) return false;
  if (session.handoverLockedOneWay !== true) return false;

  const abuseLevel =
    session.abuseRestrictionLevel ??
    session.abuseStrikeSnapshot?.restrictionLevel ??
    AbuseRestrictionLevel.NONE;
  if (abuseLevel === AbuseRestrictionLevel.SESSION_LOCKED) {
    return false;
  }

  if (session.status === ChatSessionStatus.AGENT_HANDLING) {
    return true;
  }

  if (session.status === ChatSessionStatus.ESCALATED_TO_HUMAN) {
    return !canCustomerResumeAiInSession(session);
  }

  return false;
}

export function resolveClarificationProgressUi(
  session:
    | Pick<
        ChatSessionDto,
        'status' | 'evidenceClarificationTurns' | 'receiptVerificationSummary'
      >
    | null
    | undefined,
  latestAttachment?: Pick<
    ChatReceiptAttachment,
    'forensicsVerdict' | 'receiptExtraction' | 'erpReceiptCrossCheck'
  > | null,
): ClarificationProgressUi {
  const defaultHidden: ClarificationProgressUi = {
    visible: false,
    turnsUsed: 0,
    maxTurns: DEFAULT_MAX_RECEIPT_CLARIFICATION_TURNS,
    stepLabel: null,
    percent: 0,
    hintText: null,
    ctaLabel: 'Tải lại ảnh biên lai đủ thông tin',
  };

  if (!session || session.status !== ChatSessionStatus.WAITING_EVIDENCE) {
    return defaultHidden;
  }

  const turnsUsed = Math.max(
    0,
    Math.round(
      session.receiptVerificationSummary?.clarificationTurnsUsed ??
        session.evidenceClarificationTurns ??
        0,
    ),
  );
  const maxTurns = Math.max(
    1,
    Math.round(
      session.receiptVerificationSummary?.maxClarificationTurns ??
        DEFAULT_MAX_RECEIPT_CLARIFICATION_TURNS,
    ),
  );

  if (turnsUsed <= 0 || turnsUsed >= maxTurns) {
    return defaultHidden;
  }

  const matchStatus =
    latestAttachment?.erpReceiptCrossCheck?.matchStatus ??
    session.receiptVerificationSummary?.matchStatus ??
    null;
  const missingFields =
    latestAttachment?.receiptExtraction?.missingRequiredFields ?? [];
  const needsOrderCode =
    matchStatus ===
      ErpReceiptCrossCheckMatchStatus.ORDER_NOT_FOUND_OR_MISSING ||
    matchStatus === ErpReceiptCrossCheckMatchStatus.ORDER_NOT_FOUND ||
    missingFields.includes(ReceiptMissingRequiredField.ORDER_OR_TX_REF);

  const hintText = needsOrderCode
    ? 'Nhắn mã đơn #ORD-... trực tiếp vào ô chat hoặc bấm “Tải lại ảnh biên lai đủ thông tin” để đối soát ngay.'
    : 'Quý khách có thể nhắn bổ sung mã đơn #ORD-... hoặc bấm “Tải lại ảnh biên lai đủ thông tin” rõ nét hơn.';

  return {
    visible: true,
    turnsUsed,
    maxTurns,
    stepLabel: `Lượt xác minh ${turnsUsed}/${maxTurns}`,
    percent: Math.min(100, Math.round((turnsUsed / maxTurns) * 100)),
    hintText,
    ctaLabel: 'Tải lại ảnh biên lai đủ thông tin',
  };
}

export type SystemMessageToken =
  | { kind: 'text'; value: string }
  | { kind: 'link'; href: string; label: string };

const DUPLICATE_COMPENSATION_PREFIX_RE = /^[✓✔]?\s*đã giải quyết\s*[•·-]/i;
const DUPLICATE_COMPENSATION_KEYWORDS_RE =
  /(?:voucher|đền bù|khôi phục đơn|hoàn tiền)/i;

const WHITELISTED_SYSTEM_LINK_PATH_RE =
  /^\/(?:don-hang|tai-khoan|ho-so)(?:\/[A-Za-z0-9_-]+)*(?:\?[A-Za-z0-9_=&%-]+)?$/;
const SYSTEM_LINK_TOKEN_RE =
  /(^|[\s([{“"'`])(?:\((\/(?:don-hang|tai-khoan|ho-so)(?:\/[A-Za-z0-9_-]+)*(?:\?[A-Za-z0-9_=&%-]+)?)\)|(\/(?:don-hang|tai-khoan|ho-so)(?:\/[A-Za-z0-9_-]+)*(?:\?[A-Za-z0-9_=&%-]+)?))(?=$|[\s.,;:!?…)\]}”"'`])/g;
const SYSTEM_LINK_ORDER_CODE_RE =
  /^\/don-hang\/(ORD-[A-Za-z0-9-]{2,32})(?:\/|\?|$)/i;

function isWhitelistedStorefrontInternalHref(href: string): boolean {
  if (!href || href.includes('..') || href.includes('//') || href.includes('\\')) {
    return false;
  }
  return WHITELISTED_SYSTEM_LINK_PATH_RE.test(href);
}

function resolveSystemInternalLinkLabel(href: string): string {
  const orderMatch = SYSTEM_LINK_ORDER_CODE_RE.exec(href);
  if (orderMatch?.[1]) {
    return `Mở đơn #${orderMatch[1].toUpperCase()} →`;
  }
  if (
    href === '/don-hang' ||
    href.startsWith('/don-hang/') ||
    href.startsWith('/don-hang?')
  ) {
    return 'Mở mục Đơn hàng →';
  }
  if (
    href === '/tai-khoan' ||
    href.startsWith('/tai-khoan/') ||
    href.startsWith('/tai-khoan?')
  ) {
    return 'Mở Tài khoản →';
  }
  if (
    href === '/ho-so' ||
    href.startsWith('/ho-so/') ||
    href.startsWith('/ho-so?')
  ) {
    return 'Mở Hồ sơ →';
  }
  return 'Xem chi tiết →';
}

export function isDuplicateCompensationSystemMessage(
  content: string,
  compensationResult: ChatCompensationResult | null | undefined,
): boolean {
  if (!compensationResult || typeof content !== 'string') {
    return false;
  }
  const normalized = content.normalize('NFC').trim();
  if (!normalized) {
    return false;
  }

  const voucherCode =
    typeof compensationResult.voucherCode === 'string'
      ? compensationResult.voucherCode.trim()
      : '';
  if (
    voucherCode.length > 0 &&
    normalized.toLowerCase().includes(voucherCode.toLowerCase())
  ) {
    return true;
  }

  if (
    DUPLICATE_COMPENSATION_PREFIX_RE.test(normalized) &&
    DUPLICATE_COMPENSATION_KEYWORDS_RE.test(normalized)
  ) {
    return true;
  }

  return false;
}

export function tokenizeSystemMessageWithInternalLinks(
  content: string,
): SystemMessageToken[] {
  if (typeof content !== 'string' || content.length === 0) {
    return [];
  }

  const tokens: SystemMessageToken[] = [];
  let cursor = 0;

  for (const match of content.matchAll(SYSTEM_LINK_TOKEN_RE)) {
    const matchIndex = match.index ?? 0;
    const prefix = match[1] ?? '';
    const href = match[2] ?? match[3] ?? '';
    const fullMatch = match[0];

    if (!isWhitelistedStorefrontInternalHref(href)) {
      continue;
    }

    const beforeText = content.slice(cursor, matchIndex) + prefix;
    if (beforeText.length > 0) {
      tokens.push({ kind: 'text', value: beforeText });
    }

    tokens.push({
      kind: 'link',
      href,
      label: resolveSystemInternalLinkLabel(href),
    });

    cursor = matchIndex + fullMatch.length;
  }

  if (cursor < content.length) {
    tokens.push({ kind: 'text', value: content.slice(cursor) });
  }

  if (tokens.length === 0) {
    return [{ kind: 'text', value: content }];
  }

  return tokens;
}

export const ZERO_ORDER_ACCOUNT_HINT_VI =
  'Tài khoản hiện tại chưa ghi nhận đơn hàng — bạn có thể đổi đúng tài khoản đã mua hoặc nhập mã đơn để xác thực';

export interface QuickOrderPickerItem {
  orderCode: string;
  statusLabel: string;
  chipLabel: string;
  primaryItemName: string | null;
  returnEligible: boolean;
  promptMessage: string;
}

export interface ResolveQuickOrderPickerUiInput {
  customerOrderProfile?: CustomerOrderProfile | null;
  legitimacyVerdict?: CustomerLegitimacyVerdict | null;
  verifiedOrderContext?: VerifiedOrderProofContext | null;
  latestAttachment?: Pick<
    ChatReceiptAttachment,
    'ocrMode' | 'forensicsVerdict'
  > & { createdAt?: string | null } | null;
  sessionStatus?: ChatSessionStatus | null;
  isClosed?: boolean;
}

export interface QuickOrderPickerUi {
  visible: boolean;
  items: QuickOrderPickerItem[];
  title: string;
  showZeroOrderHint: boolean;
  zeroOrderHintText: string | null;
}

export function formatQuickOrderStatusLabelVi(
  order: Pick<
    CustomerOrderSnapshotItem,
    'orderStatus' | 'paymentStatus' | 'returnEligible' | 'returnReasonCode'
  >,
): string {
  if (order.returnEligible) {
    return 'Đủ điều kiện đổi trả';
  }
  const orderStatusUpper = (order.orderStatus ?? '').trim().toUpperCase();
  const paymentStatusUpper = (order.paymentStatus ?? '').trim().toUpperCase();

  if (
    orderStatusUpper === 'CANCELLED' ||
    order.returnReasonCode === OrderReturnEligibilityReason.ORDER_CANCELLED
  ) {
    return 'Đã hủy';
  }
  if (orderStatusUpper === 'RETURNED' || orderStatusUpper === 'REFUNDED') {
    return 'Đã hoàn trả';
  }
  if (
    orderStatusUpper === 'PENDING_PAYMENT' ||
    orderStatusUpper === 'PENDING' ||
    paymentStatusUpper === 'PENDING' ||
    paymentStatusUpper === 'UNPAID' ||
    paymentStatusUpper === 'AWAITING_PAYMENT'
  ) {
    return 'Chờ thanh toán';
  }
  if (orderStatusUpper === 'DELIVERED' || orderStatusUpper === 'COMPLETED') {
    return 'Đã giao';
  }
  if (
    orderStatusUpper === 'SHIPPING' ||
    orderStatusUpper === 'IN_TRANSIT' ||
    orderStatusUpper === 'SHIPPED'
  ) {
    return 'Đang giao';
  }
  if (
    orderStatusUpper === 'PROCESSING' ||
    orderStatusUpper === 'CONFIRMED' ||
    orderStatusUpper === 'PACKING'
  ) {
    return 'Đang xử lý';
  }
  return 'Đang cập nhật';
}

export function resolveQuickOrderPickerUi(
  input: ResolveQuickOrderPickerUiInput,
): QuickOrderPickerUi {
  const closed =
    input.isClosed === true ||
    input.sessionStatus === ChatSessionStatus.RESOLVED ||
    input.sessionStatus === ChatSessionStatus.AUTO_RESOLVED ||
    input.sessionStatus === ChatSessionStatus.FLAGGED_ABUSE ||
    input.sessionStatus === ChatSessionStatus.ARCHIVED;

  if (closed) {
    return {
      visible: false,
      items: [],
      title: 'Đơn hàng gần đây của bạn',
      showZeroOrderHint: false,
      zeroOrderHintText: null,
    };
  }

  const effectiveVerdict =
    input.legitimacyVerdict ??
    input.customerOrderProfile?.legitimacyVerdict ??
    null;

  const isFallbackOcr =
    input.latestAttachment?.ocrMode === ReceiptOcrMode.FALLBACK_OFFLINE ||
    input.latestAttachment?.forensicsVerdict ===
      ReceiptForensicsVerdict.UNVERIFIED_OFFLINE;

  const isVerifiedMatched = input.verifiedOrderContext?.matched === true;

  let isFallbackAfterVerified = false;
  if (isFallbackOcr) {
    if (!isVerifiedMatched) {
      isFallbackAfterVerified = true;
    } else {
      const attMs = input.latestAttachment?.createdAt
        ? Date.parse(input.latestAttachment.createdAt)
        : Number.NaN;
      const verifiedMs = input.verifiedOrderContext?.checkedAt
        ? Date.parse(input.verifiedOrderContext.checkedAt)
        : Number.NaN;
      isFallbackAfterVerified =
        Number.isFinite(attMs) && Number.isFinite(verifiedMs)
          ? attMs > verifiedMs
          : true;
    }
  }

  const recentOrders = input.customerOrderProfile?.recentOrders ?? [];
  const shouldShowOrders =
    recentOrders.length > 0 && (!isVerifiedMatched || isFallbackAfterVerified);

  const items: QuickOrderPickerItem[] = [];
  if (shouldShowOrders) {
    const seen = new Set<string>();
    for (const order of recentOrders) {
      const normalizedCode = normalizeOrderCodeDisplay(order.orderCode);
      if (!normalizedCode || seen.has(normalizedCode)) continue;
      seen.add(normalizedCode);
      const statusLabel = formatQuickOrderStatusLabelVi(order);
      items.push({
        orderCode: normalizedCode,
        statusLabel,
        chipLabel: `#${normalizedCode} · ${statusLabel}`,
        primaryItemName: order.primaryItemName?.trim() || null,
        returnEligible: order.returnEligible,
        promptMessage: `Kiểm tra giúp tôi đơn hàng #${normalizedCode}`,
      });
      if (items.length >= 3) break;
    }
  }

  const showZeroOrderHint =
    items.length === 0 &&
    !isVerifiedMatched &&
    effectiveVerdict === CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM;

  return {
    visible: items.length > 0,
    items,
    title: isFallbackOcr
      ? 'Chọn nhanh đơn hàng của bạn để xác minh ngay'
      : 'Chọn nhanh đơn hàng gần đây của bạn',
    showZeroOrderHint,
    zeroOrderHintText: showZeroOrderHint ? ZERO_ORDER_ACCOUNT_HINT_VI : null,
  };
}
