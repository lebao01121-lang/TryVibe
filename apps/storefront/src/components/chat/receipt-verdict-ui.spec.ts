import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  AbuseRestrictionLevel,
  ChatAttachmentType,
  ChatCompensationActionType,
  ChatImageProofCategory,
  ChatSessionStatus,
  CustomerLegitimacyVerdict,
  CustomerOrderProfileIdentityState,
  CustomerOrderProfileRecommendedAction,
  ErpReceiptCrossCheckMatchStatus,
  OrderReturnEligibilityReason,
  OrderStatus,
  PaymentMethod,
  ReceiptDocumentClass,
  ReceiptForensicsVerdict,
  ReceiptMissingRequiredField,
  ReceiptOcrMode,
  ReceiptType,
  ReceiptVerificationOutcome,
  SmartHandoverTrigger,
  VerifiedOrderProofMatchedBy,
  type ChatCompensationResult,
  type CustomerOrderProfile,
  type ErpReceiptCrossCheck,
  type ReceiptSemanticExtraction,
  type VerifiedOrderProofContext,
} from '@atelier/contracts';
import {
  ZERO_ORDER_ACCOUNT_HINT_VI,
  canCustomerResumeAiInSession,
  formatQuickOrderStatusLabelVi,
  isDuplicateCompensationSystemMessage,
  resolveAttachmentVerdictUi,
  resolveClarificationProgressUi,
  resolveQuickOrderPickerUi,
  resolveStorefrontAbuseBannerUi,
  shouldShowOneWayHandoverBanner,
  tokenizeSystemMessageWithInternalLinks,
} from './receipt-verdict-ui';
import {
  FRIENDLY_ATTACHMENT_TIMEOUT_MESSAGE_VI,
  extractChatAbuseError,
  extractSendMessageResult,
  extractSessionDetail,
  extractSingleSession,
  extractUploadAttachmentResult,
  getAttachmentTypeLabel,
  normalizeCustomerOrderProfile,
  normalizeHandoverSummaryCard,
  normalizeReceiptAttachment,
  normalizeStorefrontChatErrorMessage,
} from './storefront-chat-api';

import {
  buildTryVibeReceiptViewModelFromDto,
  buildTryVibeReceiptViewModelFromPublicVerify,
  computeReceiptModalFitScale,
  computeTryVibeReceiptTotals,
  deriveReceiptVerificationShortCode,
  encodeIsoQrMatrix,
  formatVietnameseDongWordsWithPeriod,
  orderHasIssuedSoftReceipt,
  shouldShowCorporateBuyerRows,
} from '../../features/orders/TryVibeReceiptDocumentView';

function makeExtraction(
  overrides?: Partial<ReceiptSemanticExtraction>,
): ReceiptSemanticExtraction {
  return {
    isFinancialReceipt: true,
    documentClass: ReceiptDocumentClass.BANK_TRANSFER_RECEIPT,
    receiptConfidence: 0.94,
    semanticSignals: ['BANK_HEADER', 'SUCCESS_BADGE', 'VND_AMOUNT'],
    extractedAmountVnd: 1_850_000,
    amountRawText: '1.850.000 VND',
    currency: 'VND',
    extractedOrderCode: 'ORD-2026-009876',
    transactionRef: 'FT26123456789',
    bankOrWalletName: 'Vietcombank',
    receiverNameHint: 'CONG TY TRYVIBE FASHION STORE',
    receiverAccountLast4: '8899',
    transactionTimestampText: '18/12/2026 14:20',
    missingRequiredFields: [],
    ...overrides,
  };
}

function makeCrossCheck(
  overrides?: Partial<ErpReceiptCrossCheck>,
): ErpReceiptCrossCheck {
  return {
    matchedOrderCode: 'ORD-2026-009876',
    expectedOrderTotalVnd: 1_850_000,
    extractedAmountVnd: 1_850_000,
    amountDeltaVnd: 0,
    orderStatus: 'CANCELLED',
    receiverVerified: true,
    matchStatus: ErpReceiptCrossCheckMatchStatus.EXACT_MATCH,
    reasonCode: null,
    checkedAt: '2026-12-18T07:20:00.000Z',
    ...overrides,
  };
}

describe('1. SafeCSKH 4-category dynamic attachment labels (never static damage/receipt pills)', () => {
  it('maps SENSITIVE_ID_CARD (and SENSITIVE_ID_REDACTED even with DAMAGE_PROOF type) to soft amber privacy badge', () => {
    const ui = resolveAttachmentVerdictUi({
      attachmentType: ChatAttachmentType.DAMAGE_PROOF,
      imageCategory: ChatImageProofCategory.SENSITIVE_ID_CARD,
      verdict: ReceiptForensicsVerdict.SENSITIVE_ID_REDACTED,
      piiRedacted: true,
      redactedRegions: ['QR', 'CCCD_NUMBER', 'PORTRAIT'],
      sessionStatus: ChatSessionStatus.ACTIVE,
    });

    assert.equal(ui.primaryPill, '🔒 Đã tự động che thông tin nhạy cảm');
    assert.equal(ui.secondaryPill, '⚠️ Chưa đúng chứng từ mua hàng');
    assert.equal(ui.tone, 'amber');
    assert.equal(ui.allowRetake, true);
    assert.equal(ui.isDamageProof, false);
    assert.equal(ui.primaryPill.includes('Ảnh sản phẩm lỗi'), false);
    assert.equal(ui.primaryPill.includes('PII'), false);
    assert.ok(ui.guidanceText?.includes('BL-...'));
  });

  it('maps INVALID_OR_UNREADABLE / NON_RECEIPT_IMAGE without static receipt or review wording', () => {
    const ui = resolveAttachmentVerdictUi({
      attachmentType: ChatAttachmentType.AUTO,
      imageCategory: ChatImageProofCategory.INVALID_OR_UNREADABLE,
      verdict: ReceiptForensicsVerdict.NON_RECEIPT_IMAGE,
      receiptExtraction: makeExtraction({
        isFinancialReceipt: false,
        documentClass: ReceiptDocumentClass.NON_RECEIPT_IMAGE,
        extractedAmountVnd: null,
        bankOrWalletName: null,
      }),
      erpReceiptCrossCheck: null,
      sessionStatus: ChatSessionStatus.ACTIVE,
      orderCode: 'ORD-2026-009876',
    });

    assert.equal(ui.primaryPill, '⚠️ Chưa đúng chứng từ mua hàng');
    assert.notEqual(ui.primaryPill, 'Biên lai chuyển khoản');
    assert.equal(
      ui.secondaryPill,
      'Vui lòng gửi lại hóa đơn / lịch sử chuyển khoản',
    );
    assert.equal(ui.primaryPill.includes('Chờ chuyên viên đối soát'), false);
    assert.equal(
      (ui.secondaryPill ?? '').includes('Chờ chuyên viên đối soát'),
      false,
    );
    assert.equal(ui.allowRetake, true);
    assert.equal(ui.tone, 'orange');
    assert.equal(ui.amountDisplay, null);
    assert.equal(ui.bankLabel, null);
  });

  it('maps UNVERIFIED_OFFLINE (even with INVALID_OR_UNREADABLE during OCR fallback) to a gentle neutral/amber busy label instead of wrong-receipt warning', () => {
    const fallbackUi = resolveAttachmentVerdictUi({
      attachmentType: ChatAttachmentType.AUTO,
      imageCategory: ChatImageProofCategory.INVALID_OR_UNREADABLE,
      verdict: ReceiptForensicsVerdict.UNVERIFIED_OFFLINE,
      sessionStatus: ChatSessionStatus.ACTIVE,
      orderCode: 'ORD-2026-009876',
    });

    assert.equal(fallbackUi.primaryPill, 'Đang tạm bận đọc ảnh');
    assert.notEqual(fallbackUi.primaryPill, '⚠️ Chưa đúng chứng từ mua hàng');
    assert.equal(
      fallbackUi.secondaryPill,
      'Vui lòng chọn đơn bên dưới hoặc nhắn mã đơn ORD-...',
    );
    assert.equal(fallbackUi.tone, 'amber');
    assert.equal(fallbackUi.allowRetake, true);
    assert.equal(fallbackUi.isDamageProof, false);
    assert.equal(fallbackUi.orderCodeDisplay, null);

    const genericOfflineUi = resolveAttachmentVerdictUi({
      attachmentType: ChatAttachmentType.AUTO,
      imageCategory: null,
      verdict: ReceiptForensicsVerdict.UNVERIFIED_OFFLINE,
      sessionStatus: ChatSessionStatus.ACTIVE,
    });
    assert.equal(genericOfflineUi.primaryPill, 'Đang tạm bận đọc ảnh');
    assert.notEqual(
      genericOfflineUi.primaryPill,
      '⚠️ Chưa đúng chứng từ mua hàng',
    );
    assert.equal(
      genericOfflineUi.secondaryPill,
      'Vui lòng chọn đơn bên dưới hoặc nhắn mã đơn ORD-...',
    );
    assert.equal(genericOfflineUi.tone, 'amber');
  });

  it('maps PAYMENT_OR_RECEIPT_PROOF with piiRedacted=true and verifiedOrderContext cleanly', () => {
    const verifiedOrderContext: VerifiedOrderProofContext = {
      matched: true,
      matchedBy: VerifiedOrderProofMatchedBy.RECEIPT_NUMBER,
      matchedReference: 'BL-2026-008492',
      orderCode: 'ORD-2026-009876',
      orderStatus: 'DELIVERED',
      paymentStatus: 'PAID',
      grandTotalVnd: 2_450_000,
      paidAt: '2026-12-10T08:00:00.000Z',
      deliveredAt: '2026-12-15T08:00:00.000Z',
      loyaltyTier: 'SILVER',
      returnPolicy: {
        windowDays: 7,
        daysSinceDelivery: 3,
        eligible: true,
        reasonCode: OrderReturnEligibilityReason.ELIGIBLE,
        eligibleItemCount: 1,
        totalRemainingReturnableQty: 1,
        summaryVi: 'Đơn hàng đủ điều kiện đổi trả trong 7 ngày.',
      },
      items: [
        {
          orderItemId: 'oi-1',
          productId: 'prod-1',
          productName: 'Áo sơ mi lụa TryVibe',
          skuCode: 'TV-SM-M',
          variantLabel: 'Kem / M',
          size: 'M',
          color: 'Kem',
          qty: 1,
          cancelledQty: 0,
          existingRmaQty: 0,
          remainingReturnableQty: 1,
          isReturnable: true,
          unitPriceVnd: 2_450_000,
        },
      ],
      checkedAt: '2026-12-18T08:00:00.000Z',
    };

    const ui = resolveAttachmentVerdictUi({
      attachmentType: ChatAttachmentType.AUTO,
      imageCategory: ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
      verdict: ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH,
      piiRedacted: true,
      verifiedOrderContext,
      receiptExtraction: makeExtraction({
        extractedAmountVnd: 2_450_000,
        bankOrWalletName: 'Vietcombank',
      }),
      sessionStatus: ChatSessionStatus.ACTIVE,
    });

    assert.equal(ui.primaryPill, '✓ Chứng từ mua hàng / Chuyển khoản');
    assert.equal(ui.piiRedactedBadge, '🔒 Đã tự động che thông tin nhạy cảm');
    assert.equal(ui.tone, 'emerald');
    assert.equal(ui.openRmaHref, '/don-hang/ORD-2026-009876?openRma=1');
    assert.equal(ui.orderCodeDisplay, 'ORD-2026-009876');
  });

  it('uses neutral label before imageCategory is classified', () => {
    assert.equal(
      getAttachmentTypeLabel(ChatAttachmentType.AUTO),
      'Ảnh đính kèm đang kiểm tra',
    );
    assert.equal(
      getAttachmentTypeLabel(ChatAttachmentType.DAMAGE_PROOF),
      'Ảnh đính kèm đang kiểm tra',
    );
    assert.equal(
      getAttachmentTypeLabel(
        ChatAttachmentType.AUTO,
        ChatImageProofCategory.GARMENT_PHOTO,
      ),
      'Ảnh sản phẩm thực tế',
    );
  });
});

describe('2. Dynamic receipt verdicts, one-way handover & progressive abuse banners', () => {
  it('maps VERIFIED_RECEIPT_MATCH for EXACT_MATCH vs ALREADY_PAID_IN_ERP', () => {
    const exactUi = resolveAttachmentVerdictUi({
      attachmentType: ChatAttachmentType.BANK_RECEIPT,
      verdict: ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH,
      receiptExtraction: makeExtraction({
        extractedAmountVnd: 2_450_000,
        bankOrWalletName: 'Techcombank',
      }),
      erpReceiptCrossCheck: makeCrossCheck({
        matchStatus: ErpReceiptCrossCheckMatchStatus.EXACT_MATCH,
        extractedAmountVnd: 2_450_000,
        expectedOrderTotalVnd: 2_450_000,
      }),
      sessionStatus: ChatSessionStatus.ESCALATED_TO_HUMAN,
    });

    assert.equal(exactUi.primaryPill, '✓ Chứng từ mua hàng / Chuyển khoản');
    assert.equal(
      exactUi.secondaryPill,
      'Khớp số tiền đơn hàng · Đã chuyển chuyên viên',
    );
    assert.equal(exactUi.tone, 'emerald');
    assert.equal(exactUi.allowRetake, false);
    assert.match(exactUi.amountDisplay ?? '', /2[.,]450[.,]000₫/);
    assert.equal(exactUi.bankLabel, 'Techcombank');

    const alreadyPaidUi = resolveAttachmentVerdictUi({
      attachmentType: ChatAttachmentType.BANK_RECEIPT,
      verdict: ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH,
      receiptExtraction: makeExtraction(),
      erpReceiptCrossCheck: makeCrossCheck({
        matchStatus: ErpReceiptCrossCheckMatchStatus.ALREADY_PAID_IN_ERP,
        orderStatus: 'PROCESSING',
      }),
      sessionStatus: ChatSessionStatus.AUTO_RESOLVED,
    });

    assert.equal(alreadyPaidUi.primaryPill, '✓ Đơn đã thanh toán');
    assert.equal(
      alreadyPaidUi.secondaryPill,
      'Đang xử lý giao hàng — Không cần chờ đối soát',
    );
    assert.equal(alreadyPaidUi.tone, 'emerald');
    assert.equal(alreadyPaidUi.allowRetake, false);
  });

  it('maps AMBIGUOUS_RECEIPT with exact missing reason (AMOUNT, OTP, missing order code)', () => {
    const missingAmount = resolveAttachmentVerdictUi({
      attachmentType: ChatAttachmentType.BANK_RECEIPT,
      verdict: ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
      receiptExtraction: makeExtraction({
        extractedAmountVnd: null,
        missingRequiredFields: [ReceiptMissingRequiredField.AMOUNT],
      }),
      erpReceiptCrossCheck: null,
      sessionStatus: ChatSessionStatus.WAITING_EVIDENCE,
    });
    assert.equal(missingAmount.primaryPill, 'Chứng từ thiếu thông tin');
    assert.equal(missingAmount.secondaryPill, 'Thiếu số tiền giao dịch');
    assert.equal(missingAmount.allowRetake, true);
    assert.equal(missingAmount.tone, 'amber');

    const needsOtp = resolveAttachmentVerdictUi({
      attachmentType: ChatAttachmentType.BANK_RECEIPT,
      verdict: ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
      receiptExtraction: makeExtraction({ missingRequiredFields: [] }),
      erpReceiptCrossCheck: makeCrossCheck({
        matchStatus: ErpReceiptCrossCheckMatchStatus.UNVERIFIED_ORDER_OWNERSHIP,
        reasonCode: 'GUEST_OTP_REQUIRED_FOR_ORDER',
      }),
      sessionStatus: ChatSessionStatus.WAITING_EVIDENCE,
    });
    assert.equal(needsOtp.primaryPill, 'Chứng từ thiếu thông tin');
    assert.equal(needsOtp.secondaryPill, 'Cần xác thực OTP đơn hàng');
    assert.equal(needsOtp.allowRetake, true);

    const missingOrder = resolveAttachmentVerdictUi({
      attachmentType: ChatAttachmentType.BANK_RECEIPT,
      verdict: ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
      receiptExtraction: makeExtraction({
        extractedOrderCode: null,
        missingRequiredFields: [ReceiptMissingRequiredField.ORDER_OR_TX_REF],
      }),
      erpReceiptCrossCheck: makeCrossCheck({
        matchedOrderCode: null,
        matchStatus: ErpReceiptCrossCheckMatchStatus.ORDER_NOT_FOUND_OR_MISSING,
        reasonCode: 'ORDER_NOT_FOUND_OR_MISSING',
      }),
      sessionStatus: ChatSessionStatus.WAITING_EVIDENCE,
    });
    assert.equal(missingOrder.primaryPill, 'Chứng từ thiếu thông tin');
    assert.equal(missingOrder.secondaryPill, 'Chưa rõ mã đơn #ORD-...');
    assert.equal(missingOrder.allowRetake, true);
  });

  it('maps AMOUNT_MISMATCH differently for WAITING_EVIDENCE vs ESCALATED_TO_HUMAN', () => {
    const waitingUi = resolveAttachmentVerdictUi({
      attachmentType: ChatAttachmentType.BANK_RECEIPT,
      verdict: ReceiptForensicsVerdict.AMOUNT_MISMATCH,
      receiptExtraction: makeExtraction({ extractedAmountVnd: 1_500_000 }),
      erpReceiptCrossCheck: makeCrossCheck({
        matchStatus: ErpReceiptCrossCheckMatchStatus.AMOUNT_DISCREPANCY,
        extractedAmountVnd: 1_500_000,
        expectedOrderTotalVnd: 1_850_000,
        amountDeltaVnd: -350_000,
      }),
      sessionStatus: ChatSessionStatus.WAITING_EVIDENCE,
    });
    assert.equal(waitingUi.primaryPill, '⚠ Lệch số tiền chuyển khoản');
    assert.equal(waitingUi.secondaryPill, 'Cần xác nhận chênh lệch');
    assert.equal(waitingUi.tone, 'amber');

    const escalatedUi = resolveAttachmentVerdictUi({
      attachmentType: ChatAttachmentType.BANK_RECEIPT,
      verdict: ReceiptForensicsVerdict.AMOUNT_MISMATCH,
      receiptExtraction: makeExtraction({ extractedAmountVnd: 1_500_000 }),
      erpReceiptCrossCheck: makeCrossCheck({
        matchStatus: ErpReceiptCrossCheckMatchStatus.AMOUNT_DISCREPANCY,
      }),
      sessionStatus: ChatSessionStatus.ESCALATED_TO_HUMAN,
    });
    assert.equal(escalatedUi.primaryPill, '⚠ Lệch số tiền chuyển khoản');
    assert.equal(
      escalatedUi.secondaryPill,
      'Chờ chuyên viên kiểm tra chênh lệch',
    );
    assert.equal(escalatedUi.tone, 'amber');
  });

  it('maps IMAGE_QUALITY_POOR and fraud verdicts (FORGED_OR_REUSED_RECEIPT, EXIF_SUSPICIOUS, DUPLICATE_RECEIPT)', () => {
    const poorUi = resolveAttachmentVerdictUi({
      attachmentType: ChatAttachmentType.BANK_RECEIPT,
      verdict: ReceiptForensicsVerdict.IMAGE_QUALITY_POOR,
      sessionStatus: ChatSessionStatus.WAITING_EVIDENCE,
    });
    assert.equal(poorUi.primaryPill, 'Ảnh bị mờ / chưa đọc được mã');
    assert.equal(
      poorUi.secondaryPill,
      'Vui lòng gửi lại hóa đơn / lịch sử chuyển khoản',
    );
    assert.equal(poorUi.allowRetake, true);
    assert.equal(poorUi.tone, 'amber');

    for (const fraudVerdict of [
      ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT,
      ReceiptForensicsVerdict.EXIF_SUSPICIOUS,
      ReceiptForensicsVerdict.DUPLICATE_RECEIPT,
    ]) {
      const fraudUi = resolveAttachmentVerdictUi({
        attachmentType: ChatAttachmentType.BANK_RECEIPT,
        verdict: fraudVerdict,
      });
      assert.equal(fraudUi.primaryPill, 'Chứng từ không hợp lệ');
      assert.equal(
        fraudUi.secondaryPill,
        'Phát hiện trùng lặp / sai thông tin thụ hưởng',
      );
      assert.equal(fraudUi.allowRetake, false);
      assert.equal(fraudUi.tone, 'rose');
    }
  });

  it('enforces Smart Handover resume-AI eligibility on ESCALATED_TO_HUMAN and locks only on AGENT_HANDLING', () => {
    assert.equal(
      canCustomerResumeAiInSession({
        status: ChatSessionStatus.ESCALATED_TO_HUMAN,
        aiMuted: false,
        customerCanResumeAi: true,
      }),
      true,
    );
    assert.equal(
      shouldShowOneWayHandoverBanner({
        status: ChatSessionStatus.ESCALATED_TO_HUMAN,
        aiMuted: false,
        customerCanResumeAi: true,
        handoverLockedOneWay: true,
      }),
      false,
    );
    assert.equal(
      canCustomerResumeAiInSession({
        status: ChatSessionStatus.AGENT_HANDLING,
        aiMuted: true,
        customerCanResumeAi: false,
      }),
      false,
    );
    assert.equal(
      shouldShowOneWayHandoverBanner({
        status: ChatSessionStatus.AGENT_HANDLING,
        aiMuted: true,
        customerCanResumeAi: false,
        handoverLockedOneWay: true,
      }),
      true,
    );
    assert.equal(
      shouldShowOneWayHandoverBanner({
        status: ChatSessionStatus.ESCALATED_TO_HUMAN,
        aiMuted: true,
        customerCanResumeAi: false,
        handoverLockedOneWay: true,
      }),
      true,
    );
    assert.equal(
      shouldShowOneWayHandoverBanner({
        status: ChatSessionStatus.ESCALATED_TO_HUMAN,
        handoverLockedOneWay: false,
      }),
      false,
    );
    for (const forbiddenStatus of [
      ChatSessionStatus.ACTIVE,
      ChatSessionStatus.WAITING_EVIDENCE,
      ChatSessionStatus.AUTO_RESOLVED,
      ChatSessionStatus.FLAGGED_ABUSE,
      ChatSessionStatus.RESOLVED,
    ]) {
      assert.equal(
        shouldShowOneWayHandoverBanner({
          status: forbiddenStatus,
          handoverLockedOneWay: true,
        }),
        false,
      );
    }
    assert.equal(
      shouldShowOneWayHandoverBanner({
        status: ChatSessionStatus.AGENT_HANDLING,
        handoverLockedOneWay: true,
        abuseRestrictionLevel: AbuseRestrictionLevel.SESSION_LOCKED,
      }),
      false,
    );
  });

  it('resolves abuse banner levels (NONE, WARN, UPLOAD_COOLDOWN, SESSION_LOCKED) and control locks accurately', () => {
    const nowMs = Date.parse('2026-12-18T07:20:00.000Z'); // 14:20 VN (UTC+7)
    const cooldownIso = '2026-12-18T07:35:00.000Z'; // 14:35 VN (UTC+7)

    const noneUi = resolveStorefrontAbuseBannerUi({
      restrictionLevel: AbuseRestrictionLevel.NONE,
      nowMs,
    });
    assert.equal(noneUi.visible, false);
    assert.equal(noneUi.testId, null);
    assert.equal(noneUi.disableUpload, false);
    assert.equal(noneUi.disableComposer, false);
    assert.equal(noneUi.disableHandover, false);

    const warnUi = resolveStorefrontAbuseBannerUi({
      restrictionLevel: AbuseRestrictionLevel.WARN,
      strikeCount: 1,
      nowMs,
    });
    assert.equal(warnUi.visible, true);
    assert.equal(warnUi.testId, 'chat-abuse-warn-banner');
    assert.equal(warnUi.disableUpload, false);
    assert.equal(warnUi.disableComposer, false);
    assert.equal(warnUi.disableHandover, false);

    const cooldownUi = resolveStorefrontAbuseBannerUi({
      restrictionLevel: AbuseRestrictionLevel.UPLOAD_COOLDOWN,
      cooldownUntil: cooldownIso,
      strikeCount: 2,
      nowMs,
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    assert.equal(cooldownUi.visible, true);
    assert.equal(cooldownUi.testId, 'chat-abuse-cooldown-banner');
    assert.equal(cooldownUi.title, 'Tạm khóa gửi tệp đến 14:35');
    assert.equal(cooldownUi.remainingMinutes, 15);
    assert.equal(cooldownUi.disableUpload, true);
    assert.equal(cooldownUi.disableComposer, false);
    assert.equal(cooldownUi.disableHandover, true);

    const lockedUi = resolveStorefrontAbuseBannerUi({
      restrictionLevel: AbuseRestrictionLevel.SESSION_LOCKED,
      cooldownUntil: cooldownIso,
      strikeCount: 3,
      sessionStatus: ChatSessionStatus.FLAGGED_ABUSE,
      nowMs,
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    assert.equal(lockedUi.visible, true);
    assert.equal(lockedUi.testId, 'chat-abuse-locked-banner');
    assert.match(lockedUi.title ?? '', /14:35/);
    assert.equal(lockedUi.disableUpload, true);
    assert.equal(lockedUi.disableComposer, true);
    assert.equal(lockedUi.disableHandover, true);
  });

  it('shows clarification progress only for WAITING_EVIDENCE with 0 < turns < maxTurns', () => {
    const activeTurn = resolveClarificationProgressUi({
      status: ChatSessionStatus.WAITING_EVIDENCE,
      evidenceClarificationTurns: 1,
      receiptVerificationSummary: null,
    });
    assert.equal(activeTurn.visible, true);
    assert.equal(activeTurn.stepLabel, 'Lượt xác minh 1/3');
    assert.equal(activeTurn.ctaLabel, 'Tải lại ảnh biên lai đủ thông tin');

    const exhausted = resolveClarificationProgressUi({
      status: ChatSessionStatus.WAITING_EVIDENCE,
      evidenceClarificationTurns: 3,
      receiptVerificationSummary: null,
    });
    assert.equal(exhausted.visible, false);

    const escalated = resolveClarificationProgressUi({
      status: ChatSessionStatus.ESCALATED_TO_HUMAN,
      evidenceClarificationTurns: 1,
      receiptVerificationSummary: null,
    });
    assert.equal(escalated.visible, false);
  });
});

describe('3. extractChatAbuseError & Stage-2/3 API extractors', () => {
  it('parses HTTP 429 CHAT_ABUSE_COOLDOWN_ACTIVE and CHAT_ABUSE_SESSION_LOCKED accurately', () => {
    const cooldownRes = {
      ok: false,
      status: 429,
      error: {
        code: 'CHAT_ABUSE_COOLDOWN_ACTIVE',
        message:
          'Tính năng gửi ảnh đính kèm và chuyển nhân viên đang tạm nghỉ (cooldown).',
        details: {
          abuseStrikeSnapshot: {
            strikeCount: 2,
            restrictionLevel: AbuseRestrictionLevel.UPLOAD_COOLDOWN,
            cooldownUntil: '2026-12-18T07:35:00.000Z',
            reasonCode: 'NON_RECEIPT_IMAGE',
            remainingUploadsBeforeCooldown: 0,
          },
        },
      },
    };
    const parsedCooldown = extractChatAbuseError(cooldownRes);
    assert.ok(parsedCooldown);
    assert.equal(parsedCooldown.isAbuseBlocked, true);
    assert.equal(parsedCooldown.code, 'CHAT_ABUSE_COOLDOWN_ACTIVE');
    assert.equal(
      parsedCooldown.abuseStrikeSnapshot.restrictionLevel,
      AbuseRestrictionLevel.UPLOAD_COOLDOWN,
    );
    assert.equal(
      parsedCooldown.abuseStrikeSnapshot.cooldownUntil,
      '2026-12-18T07:35:00.000Z',
    );
    assert.equal(parsedCooldown.abuseStrikeSnapshot.strikeCount, 2);
    assert.equal(
      parsedCooldown.abuseStrikeSnapshot.remainingUploadsBeforeCooldown,
      0,
    );

    const lockedRes = {
      ok: false,
      status: 429,
      error: {
        code: 'RATE_LIMITED',
        message: 'Phiên hỗ trợ đang tạm khóa do gửi ảnh không hợp lệ liên tiếp.',
        details: {
          code: 'CHAT_ABUSE_SESSION_LOCKED',
          abuseStrikeSnapshot: {
            strikeCount: 3,
            restrictionLevel: AbuseRestrictionLevel.SESSION_LOCKED,
            cooldownUntil: '2026-12-18T08:20:00.000Z',
            reasonCode: 'NON_RECEIPT_IMAGE',
            remainingUploadsBeforeCooldown: 0,
          },
        },
      },
    };
    const parsedLocked = extractChatAbuseError(lockedRes);
    assert.ok(parsedLocked);
    assert.equal(parsedLocked.isAbuseBlocked, true);
    assert.equal(parsedLocked.code, 'CHAT_ABUSE_SESSION_LOCKED');
    assert.equal(
      parsedLocked.abuseStrikeSnapshot.restrictionLevel,
      AbuseRestrictionLevel.SESSION_LOCKED,
    );
    assert.equal(
      parsedLocked.abuseStrikeSnapshot.cooldownUntil,
      '2026-12-18T08:20:00.000Z',
    );
    assert.equal(parsedLocked.abuseStrikeSnapshot.strikeCount, 3);

    // Generic 429 rate-limit without abuse code/snapshot must return null
    const genericRateLimit = extractChatAbuseError({
      ok: false,
      status: 429,
      error: {
        code: 'RATE_LIMITED',
        message: 'Quá nhanh',
        details: { retryAfterSeconds: 30 },
      },
    });
    assert.equal(genericRateLimit, null);
  });

  it('preserves full Stage-2/3 metadata across upload, sendMessage, singleSession and sessionDetail extractors', () => {
    const emptyMap = new Map();
    const sharedPayload = {
      session: {
        id: 'sess-100',
        status: ChatSessionStatus.WAITING_EVIDENCE,
        evidenceClarificationTurns: 2,
        receiptVerificationOutcome:
          ReceiptVerificationOutcome.MANUAL_VERIFY_NEEDED,
        abuseRestrictionLevel: AbuseRestrictionLevel.WARN,
        abuseCooldownUntil: null,
        abuseStrikeSnapshot: {
          strikeCount: 1,
          restrictionLevel: AbuseRestrictionLevel.WARN,
          cooldownUntil: null,
          reasonCode: 'NON_RECEIPT_IMAGE',
          remainingUploadsBeforeCooldown: 1,
        },
        erpReceiptCrossCheck: makeCrossCheck({
          matchStatus: ErpReceiptCrossCheckMatchStatus.ORDER_NOT_FOUND_OR_MISSING,
        }),
        receiptVerificationSummary: {
          outcome: ReceiptVerificationOutcome.MANUAL_VERIFY_NEEDED,
          latestVerdict: ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
          matchStatus: ErpReceiptCrossCheckMatchStatus.ORDER_NOT_FOUND_OR_MISSING,
          extractedAmountVnd: 1_850_000,
          expectedOrderTotalVnd: null,
          amountDeltaVnd: null,
          matchedOrderCode: null,
          bankOrWalletName: 'Vietcombank',
          receiverAccountLast4: '8899',
          transactionRef: 'FT26123456789',
          clarificationTurnsUsed: 2,
          maxClarificationTurns: 3,
          abuseRestrictionLevel: AbuseRestrictionLevel.WARN,
          cooldownUntil: null,
          summaryTextVi: 'Thiếu mã đơn hàng',
          customerExplanation: null,
        },
      },
      attachment: {
        id: 'att-1',
        sessionId: 'sess-100',
        attachmentType: ChatAttachmentType.BANK_RECEIPT,
        forensicsVerdict: ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
        receiptExtraction: makeExtraction({
          extractedOrderCode: null,
          missingRequiredFields: [ReceiptMissingRequiredField.ORDER_OR_TX_REF],
        }),
        erpReceiptCrossCheck: makeCrossCheck({
          matchStatus: ErpReceiptCrossCheckMatchStatus.ORDER_NOT_FOUND_OR_MISSING,
        }),
      },
    };

    const upload = extractUploadAttachmentResult(
      sharedPayload,
      emptyMap,
      emptyMap,
      'sess-100',
    );
    assert.equal(upload.evidenceClarificationTurns, 2);
    assert.equal(
      upload.receiptVerificationOutcome,
      ReceiptVerificationOutcome.MANUAL_VERIFY_NEEDED,
    );
    assert.equal(upload.abuseRestrictionLevel, AbuseRestrictionLevel.WARN);
    assert.equal(upload.abuseStrikeSnapshot?.strikeCount, 1);
    assert.equal(upload.receiptExtraction?.bankOrWalletName, 'Vietcombank');
    assert.equal(
      upload.erpReceiptCrossCheck?.matchStatus,
      ErpReceiptCrossCheckMatchStatus.ORDER_NOT_FOUND_OR_MISSING,
    );
    assert.equal(upload.receiptVerificationSummary?.clarificationTurnsUsed, 2);

    const sendRes = extractSendMessageResult(sharedPayload, emptyMap, emptyMap);
    assert.equal(sendRes.evidenceClarificationTurns, 2);
    assert.equal(sendRes.abuseRestrictionLevel, AbuseRestrictionLevel.WARN);
    assert.equal(
      sendRes.receiptVerificationOutcome,
      ReceiptVerificationOutcome.MANUAL_VERIFY_NEEDED,
    );

    const single = extractSingleSession(sharedPayload);
    assert.equal(single?.evidenceClarificationTurns, 2);
    assert.equal(single?.abuseRestrictionLevel, AbuseRestrictionLevel.WARN);

    const detail = extractSessionDetail(
      { ...sharedPayload, messages: [], attachments: [sharedPayload.attachment] },
      emptyMap,
      emptyMap,
    );
    assert.equal(detail.evidenceClarificationTurns, 2);
    assert.equal(detail.abuseRestrictionLevel, AbuseRestrictionLevel.WARN);
    assert.equal(detail.receiptExtraction?.bankOrWalletName, 'Vietcombank');
    assert.equal(detail.receiptVerificationSummary?.clarificationTurnsUsed, 2);
  });
});

describe('4. GARMENT_PHOTO & RMA deep-link preservation (zero hardcoded damage-proof copy)', () => {
  it('uses "Ảnh sản phẩm thực tế" with optional orderCode & piiRedacted badge and preserves /don-hang/:code?openRma=1 deep link', () => {
    const withOrder = resolveAttachmentVerdictUi({
      attachmentType: ChatAttachmentType.AUTO,
      imageCategory: ChatImageProofCategory.GARMENT_PHOTO,
      verdict: ReceiptForensicsVerdict.CLEAN,
      piiRedacted: true,
      orderCode: 'ORD-2026-004321',
      sessionStatus: ChatSessionStatus.ACTIVE,
    });

    assert.equal(withOrder.isDamageProof, true);
    assert.equal(withOrder.primaryPill, 'Ảnh sản phẩm thực tế');
    assert.equal(withOrder.secondaryPill, 'Gắn kèm đơn #ORD-2026-004321');
    assert.equal(
      withOrder.piiRedactedBadge,
      '🔒 Đã tự động che thông tin nhạy cảm',
    );
    assert.equal(withOrder.openRmaHref, '/don-hang/ORD-2026-004321?openRma=1');
    assert.equal(withOrder.allowRetake, false);
    assert.equal(withOrder.tone, 'emerald');

    const withoutOrder = resolveAttachmentVerdictUi({
      attachmentType: ChatAttachmentType.DAMAGE_PROOF,
      imageCategory: ChatImageProofCategory.GARMENT_PHOTO,
      verdict: ReceiptForensicsVerdict.CLEAN,
      sessionStatus: ChatSessionStatus.ACTIVE,
    });
    assert.equal(withoutOrder.primaryPill, 'Ảnh sản phẩm thực tế');
    assert.equal(withoutOrder.secondaryPill, 'Hình ảnh sản phẩm thực tế');
    assert.equal(withoutOrder.secondaryPill?.includes('RMA'), false);
  });

  it('normalizes SafeCSKH fields on attachment & session (imageCategory, piiRedacted, redactedRegions, detectedRotationDeg, verifiedOrderContext, customerCanResumeAi, handoverIntentTrigger)', () => {
    const att = normalizeReceiptAttachment({
      id: 'att-safe-1',
      session_id: 'sess-safe-1',
      attachment_type: ChatAttachmentType.AUTO,
      image_category: ChatImageProofCategory.SENSITIVE_ID_CARD,
      pii_redacted: true,
      redacted_regions_json: ['QR', 'CCCD_NUMBER', 'PORTRAIT'],
      detected_rotation_deg: 90,
      forensics_verdict: ReceiptForensicsVerdict.SENSITIVE_ID_REDACTED,
      extracted_references: {
        orderCodes: ['ORD-2026-001234'],
        compactOrderCodes: ['ORD2026001234'],
        receiptNumbers: ['BL-2026-008492'],
        compactReceiptNumbers: ['BL2026008492'],
        einvoiceNumbers: [],
        compactEinvoiceNumbers: [],
        receiptVerifyTokens: [],
        transferContentSnippet: null,
        extractedAmountVnd: null,
      },
    });
    assert.ok(att);
    assert.equal(att.attachmentType, ChatAttachmentType.AUTO);
    assert.equal(att.imageCategory, ChatImageProofCategory.SENSITIVE_ID_CARD);
    assert.equal(att.piiRedacted, true);
    assert.deepEqual(att.redactedRegions, ['QR', 'CCCD_NUMBER', 'PORTRAIT']);
    assert.equal(att.detectedRotationDeg, 90);
    assert.equal(
      att.forensicsVerdict,
      ReceiptForensicsVerdict.SENSITIVE_ID_REDACTED,
    );
    assert.deepEqual(att.extractedReferences?.receiptNumbers, [
      'BL-2026-008492',
    ]);

    const sess = extractSingleSession({
      id: 'sess-safe-1',
      status: ChatSessionStatus.ESCALATED_TO_HUMAN,
      ai_muted: false,
      customer_can_resume_ai: true,
      handover_intent_trigger: SmartHandoverTrigger.CUSTOMER_EXPLICIT_REQUEST,
      verified_order_context_jsonb: {
        matched: true,
        matched_by: VerifiedOrderProofMatchedBy.ORDER_CODE,
        matched_reference: 'ORD-2026-001234',
        order_code: 'ORD-2026-001234',
        order_status: 'DELIVERED',
        payment_status: 'PAID',
        grand_total_vnd: 1_200_000,
        paid_at: '2026-12-10T00:00:00.000Z',
        delivered_at: '2026-12-15T00:00:00.000Z',
        loyalty_tier: 'GOLD',
        return_policy: {
          window_days: 14,
          days_since_delivery: 5,
          eligible: true,
          reason_code: OrderReturnEligibilityReason.ELIGIBLE,
          eligible_item_count: 1,
          total_remaining_returnable_qty: 1,
          summary_vi: 'Đơn VIP Gold còn hạn đổi trả 14 ngày.',
        },
        items: [],
        checked_at: '2026-12-20T00:00:00.000Z',
      },
    });
    assert.ok(sess);
    assert.equal(sess.aiMuted, false);
    assert.equal(sess.customerCanResumeAi, true);
    assert.equal(
      sess.handoverIntentTrigger,
      SmartHandoverTrigger.CUSTOMER_EXPLICIT_REQUEST,
    );
    assert.equal(sess.verifiedOrderContext?.matched, true);
    assert.equal(sess.verifiedOrderContext?.returnPolicy.windowDays, 14);
  });
});

function makeCompensationResult(
  overrides?: Partial<ChatCompensationResult>,
): ChatCompensationResult {
  return {
    actionType: ChatCompensationActionType.VOUCHER_ONLY,
    orderCode: 'ORD-2026-8821',
    orderActionSummary: 'Cấp voucher xin lỗi CSKH 50.000₫',
    voucherCode: 'CSKH50KKQPG',
    voucherAmountVnd: 50_000,
    minOrderVnd: 300_000,
    voucherExpiresAt: '2027-01-18T08:00:00.000Z',
    executedBy: 'usr-cskh-01',
    executedAt: '2026-12-19T01:00:00.000Z',
    ...overrides,
  };
}

describe('5. SYSTEM message deduplication, internal link tokenization & StorefrontChatDrawer layout guards', () => {
  it('hides duplicate compensation SYSTEM messages only when compensationResult is active and never hides RMA/handover/reminder notices', () => {
    const comp = makeCompensationResult();

    assert.equal(
      isDuplicateCompensationSystemMessage(
        '✓ ĐÃ GIẢI QUYẾT • Cấp voucher xin lỗi CSKH 50.000₫ (Mã: CSKH50KKQPG)',
        comp,
      ),
      true,
    );
    assert.equal(
      isDuplicateCompensationSystemMessage(
        '✓ ĐÃ GIẢI QUYẾT\n• Đã gửi Voucher đền bù 50.000₫ (Mã: cskh50kkqpg)',
        comp,
      ),
      true,
    );
    assert.equal(
      isDuplicateCompensationSystemMessage(
        '✓ ĐÃ GIẢI QUYẾT\n• Khôi phục đơn hàng ORD-2026-8821',
        makeCompensationResult({ voucherCode: null, voucherAmountVnd: 0 }),
      ),
      true,
    );
    assert.equal(
      isDuplicateCompensationSystemMessage(
        '✓ ĐÃ GIẢI QUYẾT • Đã khởi tạo hoàn tiền thanh toán trễ cho đơn ORD-2026-8821',
        makeCompensationResult({ voucherCode: null, voucherAmountVnd: 0 }),
      ),
      true,
    );

    // Must NOT hide when compensationResult is absent
    assert.equal(
      isDuplicateCompensationSystemMessage(
        '✓ ĐÃ GIẢI QUYẾT • Cấp voucher xin lỗi CSKH 50.000₫ (Mã: CSKH50KKQPG)',
        null,
      ),
      false,
    );
    assert.equal(
      isDuplicateCompensationSystemMessage(
        '✓ ĐÃ GIẢI QUYẾT • Cấp voucher xin lỗi CSKH 50.000₫ (Mã: CSKH50KKQPG)',
        undefined,
      ),
      false,
    );

    // Must NEVER hide RMA intake, handover, 15m reminder, or auto-close messages
    assert.equal(
      isDuplicateCompensationSystemMessage(
        '✓ Hệ thống đã tiếp nhận ảnh sản phẩm thực tế và hỗ trợ đổi/trả tại mục Đơn hàng (/don-hang).',
        comp,
      ),
      false,
    );
    assert.equal(
      isDuplicateCompensationSystemMessage(
        'Nhân viên tư vấn TryVibe Fashion Store đã tiếp nhận phiên trò chuyện và đang hỗ trợ trực tiếp.',
        comp,
      ),
      false,
    );
    assert.equal(
      isDuplicateCompensationSystemMessage(
        'Nhắc nhẹ sau 15 phút: Quý khách vui lòng gửi ảnh biên lai để hệ thống tiếp tục hỗ trợ.',
        comp,
      ),
      false,
    );
    assert.equal(
      isDuplicateCompensationSystemMessage(
        'Phiên hỗ trợ đã tự động đóng do không có phản hồi mới.',
        comp,
      ),
      false,
    );
  });

  it('tokenizes whitelisted Storefront internal paths into clickable link tokens and rejects unsafe/external URLs', () => {
    const ordersTokens = tokenizeSystemMessageWithInternalLinks(
      'Quý khách có thể theo dõi hoặc gửi yêu cầu đổi/trả (RMA) chính thức tại mục Đơn hàng (/don-hang).',
    );
    assert.deepEqual(ordersTokens, [
      {
        kind: 'text',
        value:
          'Quý khách có thể theo dõi hoặc gửi yêu cầu đổi/trả (RMA) chính thức tại mục Đơn hàng ',
      },
      { kind: 'link', href: '/don-hang', label: 'Mở mục Đơn hàng →' },
      { kind: 'text', value: '.' },
    ]);

    const rmaOrderTokens = tokenizeSystemMessageWithInternalLinks(
      'Vui lòng mở phiếu tại (/don-hang/ORD-2026-8821?openRma=1) để tiếp tục.',
    );
    assert.deepEqual(rmaOrderTokens, [
      { kind: 'text', value: 'Vui lòng mở phiếu tại ' },
      {
        kind: 'link',
        href: '/don-hang/ORD-2026-8821?openRma=1',
        label: 'Mở đơn #ORD-2026-8821 →',
      },
      { kind: 'text', value: ' để tiếp tục.' },
    ]);

    const bareOrderTokens = tokenizeSystemMessageWithInternalLinks(
      'Theo dõi trực tiếp tại /don-hang/ORD-2026-8821.',
    );
    assert.deepEqual(bareOrderTokens, [
      { kind: 'text', value: 'Theo dõi trực tiếp tại ' },
      {
        kind: 'link',
        href: '/don-hang/ORD-2026-8821',
        label: 'Mở đơn #ORD-2026-8821 →',
      },
      { kind: 'text', value: '.' },
    ]);

    const accountTokens = tokenizeSystemMessageWithInternalLinks(
      'Cập nhật tại (/tai-khoan) hoặc (/ho-so).',
    );
    assert.deepEqual(accountTokens, [
      { kind: 'text', value: 'Cập nhật tại ' },
      { kind: 'link', href: '/tai-khoan', label: 'Mở Tài khoản →' },
      { kind: 'text', value: ' hoặc ' },
      { kind: 'link', href: '/ho-so', label: 'Mở Hồ sơ →' },
      { kind: 'text', value: '.' },
    ]);

    for (const unsafeText of [
      'Không được mở javascript:alert(1) hoặc (javascript:alert(1)).',
      'Không được mở https://evil.com hoặc https://evil.com/don-hang.',
      'Không được mở //evil.com/don-hang hoặc (/don-hang/../secret).',
      'Không phải whitelist (/checkout) hoặc (/san-pham/ao).',
    ]) {
      const tokens = tokenizeSystemMessageWithInternalLinks(unsafeText);
      assert.equal(
        tokens.some((tok) => tok.kind === 'link'),
        false,
        `Expected zero links for unsafe text: ${unsafeText}`,
      );
      assert.deepEqual(tokens, [{ kind: 'text', value: unsafeText }]);
    }
  });

  it('enforces Flexbox shrink-0 on compensation/evidence cards and forbids rounded-full on SYSTEM message bubble in StorefrontChatDrawer.tsx', () => {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const drawerSource = fs.readFileSync(
      path.join(currentDir, 'StorefrontChatDrawer.tsx'),
      'utf8',
    );

    const compCardMatch = drawerSource.match(
      /data-testid="storefront-chat-compensation-card"[\s\S]{0,260}?className="([^"]+)"/,
    );
    assert.ok(compCardMatch, 'storefront-chat-compensation-card must exist');
    assert.match(
      compCardMatch[1],
      /\bshrink-0\b/,
      'storefront-chat-compensation-card must include shrink-0 to prevent Flexbox vertical collapse',
    );

    const waitingCardMatch = drawerSource.match(
      /data-testid="storefront-chat-waiting-evidence-card"[\s\S]{0,260}?className="([^"]+)"/,
    );
    assert.ok(
      waitingCardMatch,
      'storefront-chat-waiting-evidence-card must exist',
    );
    assert.match(
      waitingCardMatch[1],
      /\bshrink-0\b/,
      'storefront-chat-waiting-evidence-card must include shrink-0',
    );

    const scrollContainerMatch = drawerSource.match(
      /className="sf-chat-scroll flex min-h-0 flex-1 flex-col overflow-y-auto ([^"]+)"/,
    );
    assert.ok(scrollContainerMatch, 'sf-chat-scroll thread container must exist');
    assert.match(scrollContainerMatch[1], /\bpb-5\b/);
    assert.match(
      drawerSource,
      /<div\s+ref=\{messagesEndRef\}\s+className="h-1 shrink-0"\s*\/>/,
    );

    const systemBubbleMatch = drawerSource.match(
      /if \(msg\.senderType === ChatSenderType\.SYSTEM\)[\s\S]{0,1200}?data-testid="storefront-chat-system-message"[\s\S]{0,600}?\}/,
    );
    assert.ok(
      systemBubbleMatch,
      'ChatSenderType.SYSTEM branch must render storefront-chat-system-message',
    );
    assert.equal(
      systemBubbleMatch[0].includes('rounded-full'),
      false,
      'ChatSenderType.SYSTEM message bubble must NOT use rounded-full',
    );
    assert.match(systemBubbleMatch[0], /\brounded-2xl\b/);
    assert.equal(
      drawerSource.includes('rounded-full bg-[#EDE4D6]'),
      false,
      'Legacy rounded-full bg-[#EDE4D6] SYSTEM pill must be removed',
    );

    const secondaryBadgeMatch = drawerSource.match(
      /<span[\s\S]{0,120}?data-testid="storefront-chat-attachment-secondary-badge"[\s\S]{0,200}?className=\{`([^`]+)`\}/,
    );
    assert.ok(
      secondaryBadgeMatch,
      'storefront-chat-attachment-secondary-badge must render as inline-flex <span>',
    );
    assert.match(secondaryBadgeMatch[1], /\binline-flex\b/);

    assert.match(
      drawerSource,
      /window\.requestAnimationFrame\(\(\)\s*=>\s*\{\s*const el = messagesContainerRef\.current;\s*el\?\.scrollTo\(/,
    );
    assert.equal(
      drawerSource.includes('scrollIntoView'),
      false,
      'StorefrontChatDrawer must scroll container directly without scrollIntoView',
    );
    assert.match(drawerSource, /window\.cancelAnimationFrame\(/);

    const globalsCss = fs.readFileSync(
      path.resolve(currentDir, '../../app/globals.css'),
      'utf8',
    );
    assert.match(globalsCss, /body\[data-scroll-locked="true"\]/);
    const smoothScrollSrc = fs.readFileSync(
      path.resolve(currentDir, '../motion/SmoothScrollProvider.tsx'),
      'utf8',
    );
    assert.match(smoothScrollSrc, /acquireScrollLock\(\)/);
    assert.match(smoothScrollSrc, /prevent:\s*shouldPreventLenisScroll/);

    // SafeCSKH Storefront UI hygiene & Smart Handover testid guards
    const privateImgSource = fs.readFileSync(
      path.join(currentDir, 'PrivateChatAttachmentImage.tsx'),
      'utf8',
    );
    const verdictUiSource = fs.readFileSync(
      path.join(currentDir, 'receipt-verdict-ui.ts'),
      'utf8',
    );

    const sizeExchangeCardSource = fs.readFileSync(
      path.join(currentDir, 'SizeExchangeChatCard.tsx'),
      'utf8',
    );

    // Clean Chat Canvas: pinned header RMA deeplink banner is completely removed from StorefrontChatDrawer,
    // and the order detail progress link lives cleanly inside the unified RMA progress card instead.
    assert.equal(
      drawerSource.includes('storefront-chat-rma-deeplink-bar'),
      false,
      'Pinned header storefront-chat-rma-deeplink-bar must be completely removed',
    );
    assert.equal(
      drawerSource.includes('data-testid="storefront-chat-open-rma-link"'),
      false,
      'Pinned header storefront-chat-open-rma-link must be completely removed',
    );
    assert.ok(
      sizeExchangeCardSource.includes(
        'data-testid="storefront-chat-unified-rma-progress-card"',
      ),
      'Unified RMA progress card must live cleanly inside SizeExchangeChatCard.tsx',
    );
    assert.ok(
      sizeExchangeCardSource.includes(
        'data-testid="size-exchange-order-detail-link"',
      ),
      'Order detail progress link must live inside the unified RMA progress card',
    );
    assert.ok(
      drawerSource.includes('data-testid="storefront-chat-resume-ai-btn"'),
    );
    assert.ok(
      drawerSource.includes('data-testid="storefront-chat-verified-order-card"'),
    );
    assert.ok(drawerSource.includes('Nhờ chuyên viên CSKH hỗ trợ'));

    for (const forbidden of [
      'Ảnh sản phẩm lỗi',
      'Minh chứng đổi trả / bảo hành RMA',
      'Crypto-Shred',
      'Cố vấn Stylist',
      'Nhắn tin cho Stylist',
      'Chuyên viên Atelier',
      '🔒 AI khóa 1 chiều',
      'vùng PII',
      'đã che PII',
      'PII đã bảo vệ',
      'Đối chiếu ERP',
      'đối chiếu ERP',
    ]) {
      assert.equal(
        drawerSource.includes(forbidden),
        false,
        `StorefrontChatDrawer.tsx must not contain "${forbidden}"`,
      );
      assert.equal(
        privateImgSource.includes(forbidden),
        false,
        `PrivateChatAttachmentImage.tsx must not contain "${forbidden}"`,
      );
      assert.equal(
        verdictUiSource.includes(forbidden),
        false,
        `receipt-verdict-ui.ts must not contain "${forbidden}"`,
      );
    }
  });
});

describe('6. DB-First Customer Order Legitimacy, timeout Vietnamese normalization & quick order picker', () => {
  it('normalizes English timeout/AbortError messages to friendly Vietnamese without leaking technical copy', () => {
    const englishTimeoutSamples = [
      { message: 'Downstream service timed out. Please retry shortly.' },
      { message: 'AbortError: The operation was aborted.' },
      { message: 'Request timed out after 35000ms' },
      { message: 'Gateway Time-out', status: 504 },
      { message: '', status: 504 },
      { message: 'Internal error', code: 'UPSTREAM_TIMEOUT' },
    ];

    for (const sample of englishTimeoutSamples) {
      const normalized = normalizeStorefrontChatErrorMessage(sample.message, {
        status: sample.status,
        code: sample.code,
      });
      assert.equal(normalized, FRIENDLY_ATTACHMENT_TIMEOUT_MESSAGE_VI);
      assert.equal(
        normalized.includes('Downstream service timed out'),
        false,
      );
      assert.equal(normalized.includes('AbortError'), false);
      assert.ok(normalized.includes('TryVibe AI'));
      assert.ok(normalized.includes('ORD-...'));
    }

    // Valid Vietnamese business message passes through untouched
    assert.equal(
      normalizeStorefrontChatErrorMessage('Ảnh đính kèm phải có dung lượng tối đa 5MB.'),
      'Ảnh đính kèm phải có dung lượng tối đa 5MB.',
    );

    // Ensure uploadStorefrontChatAttachment timeoutMs is raised to 35_000
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const apiSource = fs.readFileSync(
      path.join(currentDir, 'storefront-chat-api.ts'),
      'utf8',
    );
    assert.match(
      apiSource,
      /uploadStorefrontChatAttachment[\s\S]{0,1200}timeoutMs:\s*35_000/,
    );
  });

  it('parses customerOrderProfile & legitimacyVerdict across session, handover card, detail, sendMessage & uploadAttachment and strips extra fields', () => {
    const rawProfileSnake = {
      identity_state: CustomerOrderProfileIdentityState.AUTHENTICATED_CUSTOMER,
      total_orders: 3,
      paid_orders_count: 2,
      delivered_orders_count: 2,
      return_eligible_orders_count: 1,
      pending_payment_orders_count: 1,
      cancelled_orders_count: 0,
      recent_orders: [
        {
          order_code: 'ORD-2026-009101',
          order_status: 'DELIVERED',
          payment_status: 'PAID',
          grand_total_vnd: 2_450_000,
          paid_at: '2026-12-16T08:00:00.000Z',
          delivered_at: '2026-12-18T08:00:00.000Z',
          return_eligible: true,
          return_reason_code: OrderReturnEligibilityReason.ELIGIBLE,
          window_days: 7,
          days_since_delivery: 2,
          item_count: 2,
          primary_item_name: 'Áo sơ mi lụa TryVibe',
          internal_margin_vnd: 680_000,
          weighted_avg_unit_vnd: 650_000,
        },
        {
          order_code: 'ORD-2026-009055',
          order_status: 'PENDING_PAYMENT',
          payment_status: 'PENDING',
          grand_total_vnd: 1_190_000,
          return_eligible: false,
          return_reason_code: OrderReturnEligibilityReason.NOT_DELIVERED_YET,
          window_days: 7,
          days_since_delivery: null,
          item_count: 1,
          primary_item_name: 'Quần âu linen',
        },
      ],
      legitimacy_verdict: CustomerLegitimacyVerdict.LEGITIMATE_HAS_ORDERS,
      legitimacy_reason_code: 'CUSTOMER_HAS_VERIFIED_ORDERS',
      recommended_action:
        CustomerOrderProfileRecommendedAction.SUGGEST_PICK_EXISTING_ORDER,
      checked_at: '2026-12-20T03:00:00.000Z',
    };

    const parsedProfile = normalizeCustomerOrderProfile(rawProfileSnake);
    assert.ok(parsedProfile);
    assert.equal(parsedProfile.totalOrders, 3);
    assert.equal(parsedProfile.returnEligibleOrdersCount, 1);
    assert.equal(
      parsedProfile.legitimacyVerdict,
      CustomerLegitimacyVerdict.LEGITIMATE_HAS_ORDERS,
    );
    assert.equal(parsedProfile.recentOrders.length, 2);
    assert.equal(parsedProfile.recentOrders[0]?.orderCode, 'ORD-2026-009101');
    const serialized = JSON.stringify(parsedProfile);
    assert.equal(serialized.includes('internal_margin_vnd'), false);
    assert.equal(serialized.includes('weighted_avg_unit_vnd'), false);

    const handoverCard = normalizeHandoverSummaryCard({
      issue_category: 'Hỗ trợ đơn hàng',
      risk_level: 'LOW',
      draft_agent_reply: 'Xin chào quý khách.',
      customer_order_profile_jsonb: rawProfileSnake,
      legitimacy_verdict: CustomerLegitimacyVerdict.LEGITIMATE_HAS_ORDERS,
    });
    assert.ok(handoverCard);
    assert.equal(
      handoverCard.legitimacyVerdict,
      CustomerLegitimacyVerdict.LEGITIMATE_HAS_ORDERS,
    );
    assert.equal(handoverCard.customerOrderProfile?.totalOrders, 3);

    const emptyMap = new Map();
    const payload = {
      session: {
        id: 'sess-dbf-1',
        status: ChatSessionStatus.ACTIVE,
        customer_order_profile_jsonb: rawProfileSnake,
        legitimacy_verdict: CustomerLegitimacyVerdict.LEGITIMATE_HAS_ORDERS,
      },
      messages: [],
      attachments: [],
    };

    const detail = extractSessionDetail(payload, emptyMap, emptyMap);
    assert.equal(detail.customerOrderProfile?.totalOrders, 3);
    assert.equal(
      detail.legitimacyVerdict,
      CustomerLegitimacyVerdict.LEGITIMATE_HAS_ORDERS,
    );
    assert.equal(detail.session?.customerOrderProfile?.recentOrders.length, 2);

    const sendRes = extractSendMessageResult(payload, emptyMap, emptyMap);
    assert.equal(sendRes.customerOrderProfile?.totalOrders, 3);
    assert.equal(
      sendRes.legitimacyVerdict,
      CustomerLegitimacyVerdict.LEGITIMATE_HAS_ORDERS,
    );

    const uploadRes = extractUploadAttachmentResult(
      payload,
      emptyMap,
      emptyMap,
      'sess-dbf-1',
    );
    assert.equal(uploadRes.customerOrderProfile?.totalOrders, 3);
    assert.equal(
      uploadRes.legitimacyVerdict,
      CustomerLegitimacyVerdict.LEGITIMATE_HAS_ORDERS,
    );
  });

  it('resolves quick order picker chips (max 3), fallback behavior, zero-order hint & StorefrontChatDrawer shrink-0 guard', () => {
    const profile: CustomerOrderProfile = {
      identityState: CustomerOrderProfileIdentityState.AUTHENTICATED_CUSTOMER,
      totalOrders: 4,
      paidOrdersCount: 3,
      deliveredOrdersCount: 2,
      returnEligibleOrdersCount: 1,
      pendingPaymentOrdersCount: 1,
      cancelledOrdersCount: 0,
      recentOrders: [
        {
          orderCode: 'ORD-2026-000101',
          orderStatus: 'DELIVERED',
          paymentStatus: 'PAID',
          grandTotalVnd: 1_850_000,
          paidAt: '2026-12-16T08:00:00.000Z',
          deliveredAt: '2026-12-18T08:00:00.000Z',
          returnEligible: true,
          returnReasonCode: OrderReturnEligibilityReason.ELIGIBLE,
          windowDays: 7,
          daysSinceDelivery: 2,
          itemCount: 1,
          primaryItemName: 'Đầm lụa đen',
        },
        {
          orderCode: 'ORD-2026-000099',
          orderStatus: 'DELIVERED',
          paymentStatus: 'PAID',
          grandTotalVnd: 950_000,
          paidAt: '2026-11-20T08:00:00.000Z',
          deliveredAt: '2026-11-22T08:00:00.000Z',
          returnEligible: false,
          returnReasonCode: OrderReturnEligibilityReason.WINDOW_EXPIRED,
          windowDays: 7,
          daysSinceDelivery: 28,
          itemCount: 1,
          primaryItemName: 'Áo blazer tweed',
        },
        {
          orderCode: 'ORD-2026-000098',
          orderStatus: 'PENDING_PAYMENT',
          paymentStatus: 'PENDING',
          grandTotalVnd: 1_200_000,
          paidAt: null,
          deliveredAt: null,
          returnEligible: false,
          returnReasonCode: OrderReturnEligibilityReason.NOT_DELIVERED_YET,
          windowDays: 7,
          daysSinceDelivery: null,
          itemCount: 1,
          primaryItemName: 'Quần tây nam xếp ly',
        },
        {
          orderCode: 'ORD-2026-000097',
          orderStatus: 'CANCELLED',
          paymentStatus: 'CANCELLED',
          grandTotalVnd: 750_000,
          paidAt: null,
          deliveredAt: null,
          returnEligible: false,
          returnReasonCode: OrderReturnEligibilityReason.ORDER_CANCELLED,
          windowDays: 7,
          daysSinceDelivery: null,
          itemCount: 1,
          primaryItemName: 'Áo thun',
        },
      ],
      legitimacyVerdict: CustomerLegitimacyVerdict.LEGITIMATE_HAS_ORDERS,
      legitimacyReasonCode: 'HAS_RECENT_ORDERS',
      recommendedAction:
        CustomerOrderProfileRecommendedAction.SUGGEST_PICK_EXISTING_ORDER,
      checkedAt: '2026-12-20T03:00:00.000Z',
    };

    assert.equal(
      formatQuickOrderStatusLabelVi(profile.recentOrders[0]),
      'Đủ điều kiện đổi trả',
    );
    assert.equal(
      formatQuickOrderStatusLabelVi(profile.recentOrders[1]),
      'Đã giao',
    );
    assert.equal(
      formatQuickOrderStatusLabelVi(profile.recentOrders[2]),
      'Chờ thanh toán',
    );

    const picker = resolveQuickOrderPickerUi({
      customerOrderProfile: profile,
      legitimacyVerdict: CustomerLegitimacyVerdict.LEGITIMATE_HAS_ORDERS,
      verifiedOrderContext: null,
      sessionStatus: ChatSessionStatus.ACTIVE,
    });
    assert.equal(picker.visible, true);
    assert.equal(picker.items.length, 3);
    assert.equal(
      picker.items[0]?.chipLabel,
      '#ORD-2026-000101 · Đủ điều kiện đổi trả',
    );
    assert.equal(picker.items[1]?.chipLabel, '#ORD-2026-000099 · Đã giao');
    assert.equal(
      picker.items[2]?.chipLabel,
      '#ORD-2026-000098 · Chờ thanh toán',
    );
    assert.equal(picker.showZeroOrderHint, false);

    // Hidden once verifiedOrderContext.matched === true without newer fallback
    const verifiedCtx: VerifiedOrderProofContext = {
      matched: true,
      matchedBy: VerifiedOrderProofMatchedBy.ORDER_CODE,
      matchedReference: 'ORD-2026-000101',
      orderCode: 'ORD-2026-000101',
      orderStatus: 'DELIVERED',
      paymentStatus: 'PAID',
      grandTotalVnd: 1_850_000,
      paidAt: '2026-12-16T08:00:00.000Z',
      deliveredAt: '2026-12-18T08:00:00.000Z',
      loyaltyTier: 'SILVER',
      returnPolicy: {
        windowDays: 7,
        daysSinceDelivery: 2,
        eligible: true,
        reasonCode: OrderReturnEligibilityReason.ELIGIBLE,
        eligibleItemCount: 1,
        totalRemainingReturnableQty: 1,
        summaryVi: 'Đủ điều kiện đổi trả.',
      },
      items: [],
      checkedAt: '2026-12-20T03:10:00.000Z',
    };
    const hiddenWhenVerified = resolveQuickOrderPickerUi({
      customerOrderProfile: profile,
      verifiedOrderContext: verifiedCtx,
      sessionStatus: ChatSessionStatus.ACTIVE,
    });
    assert.equal(hiddenWhenVerified.visible, false);

    // Shown again if a newer OCR fallback attachment arrives
    const shownOnFallback = resolveQuickOrderPickerUi({
      customerOrderProfile: profile,
      verifiedOrderContext: verifiedCtx,
      latestAttachment: {
        ocrMode: ReceiptOcrMode.FALLBACK_OFFLINE,
        forensicsVerdict: ReceiptForensicsVerdict.UNVERIFIED_OFFLINE,
        createdAt: '2026-12-20T03:12:00.000Z',
      },
      sessionStatus: ChatSessionStatus.ACTIVE,
    });
    assert.equal(shownOnFallback.visible, true);
    assert.equal(shownOnFallback.items.length, 3);

    // Zero-order account claim shows gentle hint strip
    const zeroOrderUi = resolveQuickOrderPickerUi({
      customerOrderProfile: {
        ...profile,
        totalOrders: 0,
        paidOrdersCount: 0,
        deliveredOrdersCount: 0,
        returnEligibleOrdersCount: 0,
        pendingPaymentOrdersCount: 0,
        recentOrders: [],
        legitimacyVerdict: CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM,
        recommendedAction:
          CustomerOrderProfileRecommendedAction.WARN_ZERO_ORDER_CLAIM,
      },
      legitimacyVerdict: CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM,
      sessionStatus: ChatSessionStatus.ACTIVE,
    });
    assert.equal(zeroOrderUi.visible, false);
    assert.equal(zeroOrderUi.showZeroOrderHint, true);
    assert.equal(zeroOrderUi.zeroOrderHintText, ZERO_ORDER_ACCOUNT_HINT_VI);

    // Closed session hides both picker and hint
    const closedUi = resolveQuickOrderPickerUi({
      customerOrderProfile: profile,
      sessionStatus: ChatSessionStatus.RESOLVED,
    });
    assert.equal(closedUi.visible, false);
    assert.equal(closedUi.showZeroOrderHint, false);

    // Verify StorefrontChatDrawer renders quick-order picker with shrink-0
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const drawerSource = fs.readFileSync(
      path.join(currentDir, 'StorefrontChatDrawer.tsx'),
      'utf8',
    );
    const pickerMatch = drawerSource.match(
      /data-testid="storefront-chat-quick-order-picker"[\s\S]{0,260}?className="([^"]+)"/,
    );
    assert.ok(pickerMatch, 'storefront-chat-quick-order-picker must exist');
    assert.match(
      pickerMatch[1],
      /\bshrink-0\b/,
      'storefront-chat-quick-order-picker must include shrink-0',
    );
    assert.ok(
      drawerSource.includes('data-testid="storefront-chat-zero-order-hint"'),
    );
  });
});

describe('9. Branded TryVibe Receipt & OCR-Before-Redaction Verdict Invariants (DoD 1, 2, 4, 5)', () => {
  it('never displays false "Thiếu thông tin / cắt góc" on valid PAYMENT_OR_RECEIPT_PROOF with isIncompleteOrCropped === false', () => {
    const cleanProofUi = resolveAttachmentVerdictUi({
      attachmentType: ChatAttachmentType.AUTO,
      imageCategory: ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
      verdict: ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
      isIncompleteOrCropped: false,
      piiRedacted: true,
      redactedBoxCount: 2,
      redactedRegions: ['PHONE', 'ADDRESS'],
      ocrAmountVnd: 2_850_000,
      extractedOrderRefs: ['BL-2026-008492'],
      matchedOrderCode: 'ORD-2026-009876',
      reconciliationDiffVnd: 0,
      sessionStatus: ChatSessionStatus.ACTIVE,
    });

    assert.equal(cleanProofUi.primaryPill, '✓ Chứng từ mua hàng / Chuyển khoản');
    assert.equal(cleanProofUi.tone, 'emerald');
    assert.equal(cleanProofUi.allowRetake, false);
    assert.equal(cleanProofUi.primaryPill.includes('Thiếu thông tin'), false);
    assert.equal(
      (cleanProofUi.secondaryPill ?? '').includes('Thiếu thông tin'),
      false,
    );
    assert.equal(cleanProofUi.orderCodeDisplay, 'ORD-2026-009876');
    assert.match(cleanProofUi.amountDisplay ?? '', /2[.,]850[.,]000₫/);
  });

  it('enforces TryVibe receipt standard: 0 1C26TTR on BL-..., auto-hidden corporate row for retail, 0₫ VAT discrepancy, and soft-receipt badge rules', () => {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const receiptViewSource = fs.readFileSync(
      path.join(
        currentDir,
        '..',
        '..',
        'features',
        'orders',
        'TryVibeReceiptDocumentView.tsx',
      ),
      'utf8',
    );
    assert.ok(receiptViewSource.includes('TRYVIBE FASHION STORE'));
    assert.equal(receiptViewSource.includes('1C26TTR'), false);
    assert.equal(receiptViewSource.includes('1/001'), false);
    assert.doesNotMatch(receiptViewSource, /Math\.random\s*\(/);

    // Auto-hide corporate rows for retail buyer vs show for corporate buyer
    assert.equal(
      shouldShowCorporateBuyerRows({
        hasCorporateBuyer: false,
        buyerCompanyName: null,
        buyerTaxCode: null,
      }),
      false,
    );
    assert.equal(
      shouldShowCorporateBuyerRows({
        hasCorporateBuyer: true,
        buyerCompanyName: 'Công ty TNHH Thời Trang Nam Việt',
        buyerTaxCode: '0312345678',
      }),
      true,
    );

    // Backwards VAT decomposition guarantees grandTotalVnd === amountVnd (0₫ discrepancy)
    const totals = computeTryVibeReceiptTotals({
      amountVnd: 2_850_000,
      subtotalVnd: 3_070_000,
      discountVnd: 250_000,
      shippingFeeVnd: 30_000,
      vatRatePct: 8,
    });
    assert.equal(totals.grandTotalVnd, 2_850_000);
    assert.equal(totals.discrepancyVnd, 0);
    assert.equal(totals.netBeforeVatVnd + totals.vatAmountVnd, 2_850_000);
    assert.equal(
      formatVietnameseDongWordsWithPeriod(6_510_000),
      'Sáu triệu năm trăm mười nghìn đồng chẵn.',
    );

    // Deterministic TV-HMAC short code & QR matrix for dot-containing token
    const token =
      '0193c9d0-1234-7000-8000-123456789abc.8492adf820123456789abcdef0123456789abcdef0123456789abcdef0123456';
    const shortCode = deriveReceiptVerificationShortCode(
      token,
      'BL-2026-008492',
      '2026-12-19T07:32:10.000Z',
    );
    assert.match(shortCode, /^TV-HMAC-[A-Z0-9]{5}-[A-Z0-9]{4}-2026$/);
    const qr = encodeIsoQrMatrix(`https://www.tryvibefashion.vn/bien-lai/${token}`);
    assert.ok(qr.size >= 45);
    assert.equal(qr.modules.length, qr.size);

    // Retail receipt DTO view model + Public verify view model
    const vm = buildTryVibeReceiptViewModelFromDto({
      id: '0193c9d0-1234-7000-8000-123456789abc',
      receiptNumber: 'BL-2026-008492',
      orderId: '0193c9d0-1234-7000-8000-000000000001',
      orderCode: 'ORD-2026-008492',
      receiptType: ReceiptType.PAYMENT,
      amountVnd: 2_850_000,
      paymentMethod: PaymentMethod.VIETQR,
      paidAt: '2026-12-19T07:32:10.000Z',
      publicVerifyToken: token,
      createdAt: '2026-12-19T07:32:10.000Z',
    });
    assert.equal(vm.hasCorporateBuyer, false);
    assert.equal(vm.cashierDisplayName, 'Hệ thống TryVibe Online');
    assert.equal(vm.totals.grandTotalVnd, 2_850_000);

    const pubVm = buildTryVibeReceiptViewModelFromPublicVerify(
      {
        valid: true,
        signatureVerified: true,
        receiptNumber: 'BL-2026-008492',
        receiptType: ReceiptType.PAYMENT,
        orderCode: 'ORD-2026-008492',
        amountVnd: 2_850_000,
        currency: 'VND',
        paymentMethod: PaymentMethod.VIETQR,
        paidAt: '2026-12-19T07:32:10.000Z',
        sellerName: 'CÔNG TY TNHH THỜI TRANG TRYVIBE FASHION STORE',
        sellerTaxCode: '0109998888',
        maskedBuyerName: 'N**** N**',
        maskedPhone: '090****345',
        maskedAddress: '***, Quận 1, TP. Hồ Chí Minh',
        items: [],
        verifiedAt: '2026-12-20T08:00:00.000Z',
      },
      token,
    );
    assert.equal(pubVm.buyerPhone, '090****345');
    assert.equal(pubVm.isMaskedPublicView, true);

    // Purchase History soft-receipt badge: paid Online/POS & collected COD = true; uncollected COD = false
    assert.equal(
      orderHasIssuedSoftReceipt({
        status: OrderStatus.CONFIRMED,
        paymentMethod: PaymentMethod.VIETQR,
        paidAt: '2026-12-19T07:32:10.000Z',
      }),
      true,
    );
    assert.equal(
      orderHasIssuedSoftReceipt({
        status: OrderStatus.SHIPPED,
        paymentMethod: PaymentMethod.COD,
        paidAt: null,
      }),
      false,
    );
    assert.equal(
      orderHasIssuedSoftReceipt({
        status: OrderStatus.DELIVERED,
        paymentMethod: PaymentMethod.COD,
        paidAt: null,
      }),
      true,
    );
    assert.equal(
      orderHasIssuedSoftReceipt({
        status: OrderStatus.AWAITING_PAYMENT,
        paymentMethod: PaymentMethod.VIETQR,
        paidAt: null,
      }),
      false,
    );
  });

  it('computes fit-to-viewport scale so the entire receipt fits inside laptop/desktop modals without browser zoom-out', () => {
    // 1366x768 laptop modal viewport (~900x610) with 860x880 receipt sheet
    const laptopFit = computeReceiptModalFitScale({
      viewportWidth: 900,
      viewportHeight: 610,
      sheetWidth: 860,
      sheetHeight: 880,
      paddingX: 28,
      paddingY: 20,
    });
    assert.equal(laptopFit.shouldScale, true);
    assert.ok(laptopFit.scale > 0.6 && laptopFit.scale < 0.72);
    assert.ok(laptopFit.scaledHeight <= 610 - 20 + 1);
    assert.ok(laptopFit.scaledWidth <= 900 - 28 + 1);

    // Large desktop monitor (viewport 940x1000) fits at 100% without downscaling
    const largeFit = computeReceiptModalFitScale({
      viewportWidth: 940,
      viewportHeight: 1000,
      sheetWidth: 860,
      sheetHeight: 860,
      paddingX: 28,
      paddingY: 20,
    });
    assert.equal(largeFit.shouldScale, false);
    assert.equal(largeFit.scale, 1);

    // Very tall multi-item receipt clamps at minScale so text stays readable
    const tallClamped = computeReceiptModalFitScale({
      viewportWidth: 900,
      viewportHeight: 500,
      sheetWidth: 860,
      sheetHeight: 2400,
      minScale: 0.45,
    });
    assert.equal(tallClamped.shouldScale, true);
    assert.equal(tallClamped.scale, 0.45);
  });
});
