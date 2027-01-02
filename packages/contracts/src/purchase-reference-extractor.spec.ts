import { describe, expect, it } from 'vitest';
import {
  ChatAttachmentType,
  ChatAttachmentTypeSchema,
  ChatHandoverSummaryCardSchema,
  ChatImageProofCategory,
  ChatImageProofCategorySchema,
  ChatProofViewLevel,
  ChatProofViewLevelSchema,
  ChatReceiptAttachmentSchema,
  ChatSessionDetailDtoSchema,
  ChatSessionDtoSchema,
  ChatSessionSummarySchema,
  CustomerLegitimacyVerdict,
  CustomerLegitimacyVerdictSchema,
  CustomerLegitimacyVerdictValues,
  CustomerOrderProfileIdentityState,
  CustomerOrderProfileIdentityStateSchema,
  CustomerOrderProfileRecommendedAction,
  CustomerOrderProfileRecommendedActionSchema,
  CustomerOrderProfileSchema,
  CustomerOrderSnapshotItemSchema,
  ExtractedPurchaseReferencesSchema,
  FollowUpReceiptReconciliationSchema,
  OrderReturnEligibilityReason,
  OrderReturnEligibilityReasonSchema,
  OrderReturnPolicyEvaluationSchema,
  ReceiptForensicsVerdict,
  ReceiptForensicsVerdictSchema,
  SmartHandoverDecisionSchema,
  SmartHandoverTrigger,
  SmartHandoverTriggerSchema,
  VerifiedOrderProofContextSchema,
  VerifiedOrderProofItemSchema,
  VerifiedOrderProofMatchedBy,
  VerifiedOrderProofMatchedBySchema,
  VerifyOrderProofRequestSchema,
  VerifyOrderProofResponseSchema,
  extractPurchaseReferences,
  formatCanonicalOrderCodeCandidates,
  formatCanonicalReceiptNumber,
  formatCanonicalVerificationShortCode,
  normalizeCompactReference,
} from './index';

describe('@atelier/contracts — Purchase Reference Extractor & Proof Verification Contracts', () => {
  describe('normalizeCompactReference', () => {
    it('strips non-alphanumeric characters and uppercases matching PostgreSQL REGEXP_REPLACE', () => {
      expect(normalizeCompactReference(' ORD-2026-001234 ')).toBe('ORD2026001234');
      expect(normalizeCompactReference('bl-2026-008492')).toBe('BL2026008492');
      expect(normalizeCompactReference('1c26ttr-0000123')).toBe('1C26TTR0000123');
      expect(normalizeCompactReference('ORD_20260410 / A1B2')).toBe('ORD20260410A1B2');
      expect(normalizeCompactReference('')).toBe('');
    });
  });

  describe('formatCanonicalReceiptNumber', () => {
    it('canonicalizes compact, hyphenated, and space-separated receipt numbers', () => {
      expect(formatCanonicalReceiptNumber('BL2026008492')).toBe('BL-2026-008492');
      expect(formatCanonicalReceiptNumber('BL-2026-008492')).toBe('BL-2026-008492');
      expect(formatCanonicalReceiptNumber('bl 2026 008492')).toBe('BL-2026-008492');
      expect(formatCanonicalReceiptNumber('BL-2026-0001')).toBe('BL-2026-0001');
      expect(formatCanonicalReceiptNumber('ORD-2026-001234')).toBeNull();
      expect(formatCanonicalReceiptNumber('BL123')).toBeNull();
      expect(formatCanonicalReceiptNumber('')).toBeNull();
    });
  });

  describe('formatCanonicalOrderCodeCandidates', () => {
    it('produces both compact and canonical hyphenated candidates for ORD/AT/TX formats', () => {
      expect(formatCanonicalOrderCodeCandidates('ORD2026001234')).toEqual([
        'ORD2026001234',
        'ORD-2026-001234',
      ]);
      expect(formatCanonicalOrderCodeCandidates('ORD-2026-001234')).toEqual([
        'ORD-2026-001234',
        'ORD2026001234',
      ]);
      expect(formatCanonicalOrderCodeCandidates('ORD20260410A1B2')).toEqual([
        'ORD20260410A1B2',
        'ORD-20260410-A1B2',
      ]);
      expect(formatCanonicalOrderCodeCandidates('ORD-20260410-A1B2')).toEqual([
        'ORD-20260410-A1B2',
        'ORD20260410A1B2',
      ]);
      expect(formatCanonicalOrderCodeCandidates('AT-2026-001234')).toEqual([
        'AT-2026-001234',
        'AT2026001234',
      ]);
      expect(formatCanonicalOrderCodeCandidates('TX-2026A1B2C3')).toEqual([
        'TX-2026A1B2C3',
        'TX-2026-A1B2C3',
        'TX2026A1B2C3',
      ]);
      expect(formatCanonicalOrderCodeCandidates('ORDEXA1B2C3')).toEqual([
        'ORDEXA1B2C3',
        'ORD-EX-A1B2C3',
      ]);
      expect(formatCanonicalOrderCodeCandidates('AT-HOME')).toEqual([]);
      expect(formatCanonicalOrderCodeCandidates('')).toEqual([]);
    });
  });

  describe('extractPurchaseReferences', () => {
    it('extracts hyphenated order, receipt, e-invoice, and VND amount cleanly', () => {
      const ocr = [
        'TRYVIBE FASHION STORE - BIÊN LAI THANH TOÁN',
        'Mã đơn hàng: ORD-2026-001234',
        'Mã đơn đổi: AT-20260410-9F2A',
        'Số biên lai: BL-2026-008492',
        'Hóa đơn GTGT: 1C26TTR-0000123',
        'Tổng thanh toán: 1.850.000 VNĐ',
        'Nội dung chuyển khoản: Thanh toan don ORD-2026-001234 tai TryVibe',
      ].join('\n');

      const refs = extractPurchaseReferences(ocr);
      expect(ExtractedPurchaseReferencesSchema.parse(refs)).toEqual(refs);

      expect(refs.orderCodes).toContain('ORD-2026-001234');
      expect(refs.orderCodes).toContain('ORD2026001234');
      expect(refs.orderCodes).toContain('AT-20260410-9F2A');
      expect(refs.compactOrderCodes).toEqual(['ORD2026001234', 'AT202604109F2A']);

      expect(refs.receiptNumbers).toEqual(['BL-2026-008492']);
      expect(refs.compactReceiptNumbers).toEqual(['BL2026008492']);

      expect(refs.einvoiceNumbers).toContain('1C26TTR0000123');
      expect(refs.einvoiceNumbers).toContain('1C26TTR-0000123');
      expect(refs.compactEinvoiceNumbers).toEqual(['1C26TTR0000123']);

      expect(refs.extractedAmountVnd).toBe(1_850_000);
      expect(refs.transferContentSnippet).toBe('Thanh toan don ORD-2026-001234 tai TryVibe');
    });

    it('extracts hyphenless bank transfer references (ORD2026001234, ORD20260410A1B2, BL2026008492, 1C26TTR0000123)', () => {
      const ocr = [
        'Techcombank - Chuyển tiền thành công',
        'Số tiền: 2,490,000 VND',
        'Nội dung CK: TT ORD2026001234 ORD20260410A1B2 BL2026008492 1C26TTR0000123',
      ].join('\n');

      const refs = extractPurchaseReferences(ocr);
      expect(refs.orderCodes).toContain('ORD2026001234');
      expect(refs.orderCodes).toContain('ORD-2026-001234');
      expect(refs.orderCodes).toContain('ORD20260410A1B2');
      expect(refs.orderCodes).toContain('ORD-20260410-A1B2');
      expect(refs.compactOrderCodes).toEqual(['ORD2026001234', 'ORD20260410A1B2']);

      expect(refs.receiptNumbers).toEqual(['BL-2026-008492']);
      expect(refs.compactReceiptNumbers).toEqual(['BL2026008492']);

      expect(refs.einvoiceNumbers).toContain('1C26TTR0000123');
      expect(refs.einvoiceNumbers).toContain('1C26TTR-0000123');
      expect(refs.compactEinvoiceNumbers).toEqual(['1C26TTR0000123']);
      expect(refs.extractedAmountVnd).toBe(2_490_000);
    });

    it('combines OCR text with QR /bien-lai/<token> URLs and VietQR EMVCo memo', () => {
      const hmacToken =
        '550e8400-e29b-41d4-a716-446655440000.0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
      const simpleToken = 'verify_tok_2026_008492';
      // EMVCo VietQR with Tag 62 -> Subtag 08 = "TT ORD2026009999" (len 16 -> 0816TT ORD2026009999 -> len 20)
      const vietQrPayload = '00020101021238200010A00000072701020062200816TT ORD20260099996304ABCD';

      const ocr = [
        'Hóa đơn điện tử',
        'Ký hiệu: 1C25TAA',
        'Số hóa đơn: 0004567',
        `Tra cứu nhanh: https://tryvibe.vn/bien-lai/${simpleToken}.`,
        'Thành tiền: 950.000đ',
      ].join('\n');

      const refs = extractPurchaseReferences(ocr, [
        `https://tryvibe.vn/bien-lai/${hmacToken}`,
        vietQrPayload,
      ]);

      expect(refs.receiptVerifyTokens).toEqual([simpleToken, hmacToken]);
      expect(refs.compactOrderCodes).toEqual(['ORD2026009999']);
      expect(refs.orderCodes).toContain('ORD-2026-009999');
      expect(refs.compactEinvoiceNumbers).toEqual(['1C25TAA0004567']);
      expect(refs.einvoiceNumbers).toContain('1C25TAA-0004567');
      expect(refs.extractedAmountVnd).toBe(950_000);
      expect(refs.transferContentSnippet).toBe('TT ORD2026009999');

      // Also verify TV-HMAC-XXXXX-XXXX-YYYY and long dot-containing /bien-lai/<uuid.hmac> tokens up to 180 chars
      const longVerifyToken = `${'a'.repeat(36)}.${'b'.repeat(96)}`;
      const tvHmacRefs = extractPurchaseReferences(
        `TRYVIBE FASHION STORE\nSố biên lai: BL-2026-008492\nMã tra cứu: tv-hmac-9f3k2-8492-2026\nTổng cộng thanh toán: 6.510.000₫`,
        [`https://tryvibe.vn/bien-lai/${longVerifyToken}`],
      );
      expect(tvHmacRefs.verificationShortCodes).toEqual(['TV-HMAC-9F3K2-8492-2026']);
      expect(tvHmacRefs.receiptVerifyTokens).toEqual([longVerifyToken]);
      expect(tvHmacRefs.extractedAmountVnd).toBe(6_510_000);
      expect(formatCanonicalVerificationShortCode('tv hmac 9f3k2 8492 2026')).toBe(
        'TV-HMAC-9F3K2-8492-2026',
      );
      expect(ChatProofViewLevelSchema.parse(ChatProofViewLevel.FULL_UNREDACTED)).toBe(
        'FULL_UNREDACTED',
      );
      expect(ChatProofViewLevelSchema.parse(ChatProofViewLevel.PARTIAL_STAFF_REDACTED)).toBe(
        'PARTIAL_STAFF_REDACTED',
      );
      expect(ChatProofViewLevelSchema.parse(ChatProofViewLevel.LEGACY_REDACTED_ONLY)).toBe(
        'LEGACY_REDACTED_ONLY',
      );
    });

    it('strictly scrubs CCCD 12-digit IDs, phone numbers, full bank accounts, balances, and raw CCCD QR from transferContentSnippet', () => {
      const ocr = [
        'MB Bank - Giao dịch thành công',
        'Số tiền: 1.250.000 VND',
        'Số dư khả dụng: 45.800.000 VND',
        'STK nguồn: 19038291048591',
        'Nội dung chuyển khoản: TT ORD2026001234 BL2026008492 LH 0909123456 +84 912 345 678 CCCD 079095001234 079 095 001 234 STK 19038291048591 1903 8291 0485 91 card 4111 2222 3333 4444 mail khach@example.com',
      ].join('\n');

      const cccdQr =
        '079095001234|025123456|NGUYEN VAN AN|01011995|Nam|Quan 1, TP Ho Chi Minh|01012021';

      const refs = extractPurchaseReferences(ocr, [cccdQr]);

      expect(refs.extractedAmountVnd).toBe(1_250_000);
      expect(refs.compactOrderCodes).toEqual(['ORD2026001234']);
      expect(refs.receiptNumbers).toEqual(['BL-2026-008492']);

      const snippet = refs.transferContentSnippet ?? '';
      expect(snippet.length).toBeGreaterThan(0);
      expect(snippet.length).toBeLessThanOrEqual(240);
      expect(snippet).toContain('ORD2026001234');
      expect(snippet).toContain('BL2026008492');

      // Zero-PII assertions
      expect(snippet).not.toContain('079095001234');
      expect(snippet).not.toContain('079 095 001 234');
      expect(snippet).not.toContain('0909123456');
      expect(snippet).not.toContain('912 345 678');
      expect(snippet).not.toContain('19038291048591');
      expect(snippet).not.toContain('1903 8291 0485 91');
      expect(snippet).not.toContain('4111 2222 3333 4444');
      expect(snippet).not.toContain('khach@example.com');
      expect(snippet).not.toContain('NGUYEN VAN AN');
      expect(snippet).not.toContain('45.800.000');
    });

    it('returns null snippet and null amount for pure CCCD identity card OCR + QR', () => {
      const idCardOcr = [
        'CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM',
        'CĂN CƯỚC CÔNG DÂN',
        'Số / No.: 079095001234',
        'Họ và tên: NGUYỄN VĂN AN',
        'Ngày sinh: 01/01/1995',
        'Quê quán: Hoàn Kiếm, Hà Nội',
      ].join('\n');
      const cccdQr = '079095001234|025123456|NGUYEN VAN AN|01011995|Nam|Ha Noi|01012021';

      const refs = extractPurchaseReferences(idCardOcr, [cccdQr]);
      expect(refs.orderCodes).toEqual([]);
      expect(refs.receiptNumbers).toEqual([]);
      expect(refs.einvoiceNumbers).toEqual([]);
      expect(refs.receiptVerifyTokens).toEqual([]);
      expect(refs.extractedAmountVnd).toBeNull();
      expect(refs.transferContentSnippet).toBeNull();
    });

    it('truncates very long sanitized transferContentSnippet to at most 240 characters', () => {
      const longMemo = `Nội dung chuyển khoản: TT ORD-2026-001234 ${'san pham thoi trang TryVibe '.repeat(20)}`;
      const refs = extractPurchaseReferences(longMemo);
      expect(refs.transferContentSnippet).not.toBeNull();
      expect((refs.transferContentSnippet ?? '').length).toBeLessThanOrEqual(240);
    });
  });

  describe('Extended Chatbot Session, Proof Verification & Smart Handover Contracts', () => {
    it('supports all new enums while remaining backwards compatible with existing enums', () => {
      expect(Object.values(ChatImageProofCategory)).toEqual([
        'SENSITIVE_ID_CARD',
        'PAYMENT_OR_RECEIPT_PROOF',
        'GARMENT_PHOTO',
        'INVALID_OR_UNREADABLE',
      ]);
      for (const v of Object.values(ChatImageProofCategory)) {
        expect(ChatImageProofCategorySchema.parse(v)).toBe(v);
      }

      expect(Object.values(ChatAttachmentType)).toEqual(['BANK_RECEIPT', 'DAMAGE_PROOF', 'AUTO']);
      for (const v of Object.values(ChatAttachmentType)) {
        expect(ChatAttachmentTypeSchema.parse(v)).toBe(v);
      }

      expect(ReceiptForensicsVerdict.SENSITIVE_ID_REDACTED).toBe('SENSITIVE_ID_REDACTED');
      expect(ReceiptForensicsVerdictSchema.parse('SENSITIVE_ID_REDACTED')).toBe(
        'SENSITIVE_ID_REDACTED',
      );
      expect(Object.values(ReceiptForensicsVerdict)).toHaveLength(11);

      expect(Object.values(OrderReturnEligibilityReason)).toEqual([
        'ELIGIBLE',
        'WINDOW_EXPIRED',
        'NOT_DELIVERED_YET',
        'ORDER_CANCELLED',
        'NO_RETURNABLE_ITEMS',
        'FULLY_CLAIMED_BY_RMA',
        'ORDER_NOT_FOUND',
      ]);
      for (const r of Object.values(OrderReturnEligibilityReason)) {
        expect(OrderReturnEligibilityReasonSchema.parse(r)).toBe(r);
      }

      expect(Object.values(VerifiedOrderProofMatchedBy)).toEqual([
        'ORDER_CODE',
        'RECEIPT_NUMBER',
        'EINVOICE_NUMBER',
        'RECEIPT_TOKEN',
        'TRANSFER_MEMO',
      ]);
      for (const m of Object.values(VerifiedOrderProofMatchedBy)) {
        expect(VerifiedOrderProofMatchedBySchema.parse(m)).toBe(m);
      }

      expect(Object.values(SmartHandoverTrigger)).toEqual([
        'CUSTOMER_EXPLICIT_REQUEST',
        'VERIFIED_RETURN_CONFIRMED',
        'REPEATED_EXCEPTION_DISPUTE',
        'NONE',
      ]);
      for (const t of Object.values(SmartHandoverTrigger)) {
        expect(SmartHandoverTriggerSchema.parse(t)).toBe(t);
      }
    });

    it('validates VerifiedOrderProofContext, VerifyOrderProof request/response, SmartHandoverDecision & zero cost-price fields', () => {
      const item = VerifiedOrderProofItemSchema.parse({
        orderItemId: 'oi-001',
        productId: 'prod-001',
        productName: 'Áo Khoác Gió Nam Seventy Seven',
        skuCode: 'TV-DM-SLK-M',
        variantLabel: 'Kem Ngọc Trai / M',
        size: 'M',
        color: 'Kem Ngọc Trai',
        qty: 2,
        cancelledQty: 0,
        existingRmaQty: 1,
        remainingReturnableQty: 1,
        isReturnable: true,
        unitPriceVnd: 1_250_000,
      });
      // Ensure zero cost-price / WAC fields exist in schema shape
      expect('unitCostSnapshotVnd' in VerifiedOrderProofItemSchema.shape).toBe(false);
      expect('cogsTotalVnd' in VerifiedOrderProofItemSchema.shape).toBe(false);
      expect('wacVnd' in VerifiedOrderProofItemSchema.shape).toBe(false);

      const returnPolicy = OrderReturnPolicyEvaluationSchema.parse({
        windowDays: 14,
        daysSinceDelivery: 5,
        eligible: true,
        reasonCode: 'ELIGIBLE',
        eligibleItemCount: 1,
        totalRemainingReturnableQty: 1,
        summaryVi: 'Đơn hàng hạng GOLD còn trong thời hạn đổi trả 14 ngày (đã giao 5 ngày).',
      });

      const verifiedContext = VerifiedOrderProofContextSchema.parse({
        matched: true,
        matchedBy: 'RECEIPT_NUMBER',
        matchedReference: 'BL-2026-008492',
        orderCode: 'ORD-2026-001234',
        orderStatus: 'DELIVERED',
        paymentStatus: 'SUCCEEDED',
        grandTotalVnd: 2_500_000,
        paidAt: '2026-12-10T08:00:00.000Z',
        deliveredAt: '2026-12-15T10:00:00.000Z',
        loyaltyTier: 'GOLD',
        returnPolicy,
        items: [item],
        checkedAt: '2026-12-20T09:00:00.000Z',
      });

      const req = VerifyOrderProofRequestSchema.parse({
        sessionId: 'sess-001',
        receiptNumber: 'BL2026008492',
      });
      expect(req.receiptNumber).toBe('BL2026008492');
      expect(() => VerifyOrderProofRequestSchema.parse({ sessionId: 'sess-001' })).toThrow();

      const res = VerifyOrderProofResponseSchema.parse({
        verified: true,
        extractedReferences: extractPurchaseReferences('TT ORD2026001234 BL2026008492'),
        verifiedOrderContext: verifiedContext,
        sessionId: 'sess-001',
        attachmentId: 'att-001',
        messageVi: 'Đã xác thực đơn hàng ORD-2026-001234 từ biên lai BL-2026-008492.',
      });
      expect(res.verified).toBe(true);

      const decision = SmartHandoverDecisionSchema.parse({
        shouldEscalate: true,
        trigger: 'VERIFIED_RETURN_CONFIRMED',
        reason: 'Khách xác nhận tạo yêu cầu đổi size cho đơn hợp lệ',
        customerCanResumeAi: true,
        handoverLockedOneWay: false,
        priorityTier: 'HIGH',
        matchedOrderCode: 'ORD-2026-001234',
      });
      expect(decision.customerCanResumeAi).toBe(true);

      const attachment = ChatReceiptAttachmentSchema.parse({
        id: 'att-001',
        sessionId: 'sess-001',
        messageId: 'msg-001',
        attachmentType: 'AUTO',
        orderCode: 'ORD-2026-001234',
        mimeType: 'image/png',
        byteSize: 92_400,
        imageUrl: 'http://127.0.0.1:9000/atelier-public/chat/att-001.png',
        phashHex: 'a1b2c3d4e5f60718',
        duplicateOfAttachmentId: null,
        phashHammingDistance: null,
        exifSuspicious: false,
        ocrMode: 'RAPIDOCR_ONNX_CPU',
        ocrExtracted: {
          detectedAmountVnd: 2_500_000,
          detectedOrderCode: 'ORD-2026-001234',
          detectedBankName: 'Techcombank',
          detectedTxRef: 'FT261220001',
        },
        expectedAmountVnd: 2_500_000,
        amountDiscrepancyVnd: 0,
        forensicsVerdict: 'CLEAN',
        imageCategory: 'PAYMENT_OR_RECEIPT_PROOF',
        piiRedacted: true,
        redactedRegions: ['PHONE', 'BANK_ACCOUNT_PREFIX'],
        detectedRotationDeg: 0,
        detectedQrPayloads: ['/bien-lai/verify_tok_2026_008492'],
        extractedReferences: res.extractedReferences,
        verifiedOrderContext: verifiedContext,
        createdAt: '2026-12-20T09:00:00.000Z',
      });
      expect(attachment.imageCategory).toBe('PAYMENT_OR_RECEIPT_PROOF');
      expect(attachment.piiRedacted).toBe(true);

      const summaryCard = ChatHandoverSummaryCardSchema.parse({
        orderCode: 'ORD-2026-001234',
        orderStatus: 'DELIVERED',
        paymentStatus: 'SUCCEEDED',
        issueCategory: 'SIZE_EXCHANGE',
        riskLevel: 'LOW',
        keyFacts: ['Đơn đủ điều kiện đổi trả trong 14 ngày (VIP Gold)'],
        forensicsAlerts: [],
        suggestedPolicies: [],
        draftAgentReply: 'Em hỗ trợ anh/chị đổi size cho đơn ORD-2026-001234 ngay ạ.',
        verifiedOrderContext: verifiedContext,
        generatedAt: '2026-12-20T09:01:00.000Z',
      });
      expect(summaryCard.verifiedOrderContext?.orderCode).toBe('ORD-2026-001234');

      const session = ChatSessionDtoSchema.parse({
        id: 'sess-001',
        sessionCode: 'CHT-20261220-0001',
        channel: 'STOREFRONT',
        status: 'ACTIVE',
        verifiedOrderContext: verifiedContext,
        handoverIntentTrigger: 'VERIFIED_RETURN_CONFIRMED',
        customerCanResumeAi: true,
        createdAt: '2026-12-20T08:55:00.000Z',
        updatedAt: '2026-12-20T09:01:00.000Z',
      });
      expect(session.handoverIntentTrigger).toBe('VERIFIED_RETURN_CONFIRMED');
      expect(session.customerCanResumeAi).toBe(true);

      const detail = ChatSessionDetailDtoSchema.parse({
        session,
        messages: [],
        attachments: [attachment],
        verifiedOrderContext: verifiedContext,
      });
      expect(detail.verifiedOrderContext?.matched).toBe(true);

      const recon = FollowUpReceiptReconciliationSchema.parse({
        attachmentId: 'att-001',
        finalVerdict: 'SENSITIVE_ID_REDACTED',
        erpReceiptCrossCheck: {
          matchStatus: 'NOT_APPLICABLE',
          checkedAt: '2026-12-20T09:01:00.000Z',
        },
        imageCategory: 'SENSITIVE_ID_CARD',
        extractedReferences: res.extractedReferences,
        verifiedOrderContext: null,
      });
      expect(recon.finalVerdict).toBe('SENSITIVE_ID_REDACTED');
    });

    it('validates DB-First Customer Order Legitimacy Engine schemas, all 7 verdicts, and zero cost-price/WAC/COGS fields', () => {
      expect(CustomerLegitimacyVerdictValues).toEqual([
        'VERIFIED_ORDER_OWNER',
        'LEGITIMATE_HAS_ORDERS',
        'ZERO_ORDER_ACCOUNT_CLAIM',
        'UNOWNED_OR_FABRICATED_ORDER',
        'UNVERIFIED_GUEST_ORDER_CLAIM',
        'SUSPECTED_ABUSE_OR_FRAUD',
        'GENERAL_INQUIRY',
      ]);
      expect(CustomerLegitimacyVerdictValues).toHaveLength(7);
      expect(Object.values(CustomerLegitimacyVerdict)).toEqual([...CustomerLegitimacyVerdictValues]);
      for (const verdict of CustomerLegitimacyVerdictValues) {
        expect(CustomerLegitimacyVerdictSchema.parse(verdict)).toBe(verdict);
      }
      expect(() => CustomerLegitimacyVerdictSchema.parse('INVALID_VERDICT')).toThrow();

      expect(Object.values(CustomerOrderProfileIdentityState)).toEqual([
        'AUTHENTICATED_CUSTOMER',
        'VERIFIED_GUEST_ORDER',
        'UNAUTHENTICATED_GUEST',
      ]);
      for (const state of Object.values(CustomerOrderProfileIdentityState)) {
        expect(CustomerOrderProfileIdentityStateSchema.parse(state)).toBe(state);
      }

      expect(Object.values(CustomerOrderProfileRecommendedAction)).toEqual([
        'PROCEED_NORMAL',
        'SUGGEST_PICK_EXISTING_ORDER',
        'PROMPT_VERIFY_OTHER_ACCOUNT_OR_OTP',
        'WARN_ZERO_ORDER_CLAIM',
        'BLOCK_ABUSE_COOLDOWN',
      ]);
      for (const action of Object.values(CustomerOrderProfileRecommendedAction)) {
        expect(CustomerOrderProfileRecommendedActionSchema.parse(action)).toBe(action);
      }

      // Layer 5 Zero-Trust: assert zero cost-price / WAC / COGS fields on CustomerOrderSnapshotItemSchema
      const snapshotShapeKeys = Object.keys(CustomerOrderSnapshotItemSchema.shape);
      for (const forbiddenField of [
        'costPriceVnd',
        'weightedAvgCostVnd',
        'cogs',
        'cogsTotalVnd',
        'unitCostSnapshotVnd',
        'wacVnd',
      ]) {
        expect(snapshotShapeKeys).not.toContain(forbiddenField);
      }

      const snapshotItem = CustomerOrderSnapshotItemSchema.parse({
        orderCode: 'ORD-2026-001234',
        orderStatus: 'DELIVERED',
        paymentStatus: 'SUCCEEDED',
        grandTotalVnd: 2_500_000,
        paidAt: '2026-12-10T08:00:00.000Z',
        deliveredAt: '2026-12-15T10:00:00.000Z',
        returnEligible: true,
        returnReasonCode: 'ELIGIBLE',
        windowDays: 14,
        daysSinceDelivery: 5,
        itemCount: 2,
        primaryItemName: 'Áo Khoác Gió Nam Seventy Seven',
      });
      expect(snapshotItem.orderCode).toBe('ORD-2026-001234');

      // Strip check: unknown cost fields passed at runtime must not survive default object parsing
      const parsedWithCostAttempt = CustomerOrderSnapshotItemSchema.parse({
        ...snapshotItem,
        costPriceVnd: 900_000,
        weightedAvgCostVnd: 850_000,
        cogs: 1_700_000,
      } as Record<string, unknown>);
      expect('costPriceVnd' in parsedWithCostAttempt).toBe(false);
      expect('weightedAvgCostVnd' in parsedWithCostAttempt).toBe(false);
      expect('cogs' in parsedWithCostAttempt).toBe(false);

      const profile = CustomerOrderProfileSchema.parse({
        identityState: 'AUTHENTICATED_CUSTOMER',
        totalOrders: 3,
        paidOrdersCount: 2,
        deliveredOrdersCount: 1,
        returnEligibleOrdersCount: 1,
        pendingPaymentOrdersCount: 1,
        cancelledOrdersCount: 0,
        recentOrders: [snapshotItem],
        legitimacyVerdict: 'VERIFIED_ORDER_OWNER',
        legitimacyReasonCode: 'ORDER_OWNED_BY_AUTHENTICATED_CUSTOMER',
        recommendedAction: 'PROCEED_NORMAL',
        checkedAt: '2026-12-20T09:10:00.000Z',
      });
      expect(profile.legitimacyVerdict).toBe(CustomerLegitimacyVerdict.VERIFIED_ORDER_OWNER);
      expect(profile.recentOrders).toHaveLength(1);

      // Defaults check for zero-order profile
      const zeroOrderProfile = CustomerOrderProfileSchema.parse({
        identityState: 'AUTHENTICATED_CUSTOMER',
        totalOrders: 0,
        legitimacyVerdict: 'ZERO_ORDER_ACCOUNT_CLAIM',
        legitimacyReasonCode: 'NO_ORDERS_FOR_AUTHENTICATED_ACCOUNT',
        recommendedAction: 'WARN_ZERO_ORDER_CLAIM',
        checkedAt: '2026-12-20T09:11:00.000Z',
      });
      expect(zeroOrderProfile.paidOrdersCount).toBe(0);
      expect(zeroOrderProfile.deliveredOrdersCount).toBe(0);
      expect(zeroOrderProfile.returnEligibleOrdersCount).toBe(0);
      expect(zeroOrderProfile.pendingPaymentOrdersCount).toBe(0);
      expect(zeroOrderProfile.cancelledOrdersCount).toBe(0);
      expect(zeroOrderProfile.recentOrders).toEqual([]);

      // Max 10 recentOrders bound
      expect(() =>
        CustomerOrderProfileSchema.parse({
          ...profile,
          recentOrders: Array.from({ length: 11 }, (_, idx) => ({
            ...snapshotItem,
            orderCode: `ORD-2026-${String(idx).padStart(6, '0')}`,
          })),
        }),
      ).toThrow();

      // Verify optional customerOrderProfile + legitimacyVerdict on Session, Summary, Detail, and HandoverSummaryCard
      const sessionWithProfile = ChatSessionDtoSchema.parse({
        id: 'sess-dbf-001',
        sessionCode: 'CHT-20261220-0099',
        channel: 'STOREFRONT',
        status: 'ACTIVE',
        customerOrderProfile: profile,
        legitimacyVerdict: 'VERIFIED_ORDER_OWNER',
        createdAt: '2026-12-20T09:00:00.000Z',
        updatedAt: '2026-12-20T09:10:00.000Z',
      });
      expect(sessionWithProfile.customerOrderProfile?.totalOrders).toBe(3);
      expect(sessionWithProfile.legitimacyVerdict).toBe('VERIFIED_ORDER_OWNER');

      const summaryWithProfile = ChatSessionSummarySchema.parse(sessionWithProfile);
      expect(summaryWithProfile.legitimacyVerdict).toBe('VERIFIED_ORDER_OWNER');

      const detailWithProfile = ChatSessionDetailDtoSchema.parse({
        session: sessionWithProfile,
        messages: [],
        customerOrderProfile: profile,
        legitimacyVerdict: 'VERIFIED_ORDER_OWNER',
      });
      expect(detailWithProfile.customerOrderProfile?.legitimacyVerdict).toBe(
        'VERIFIED_ORDER_OWNER',
      );
      expect(detailWithProfile.legitimacyVerdict).toBe('VERIFIED_ORDER_OWNER');

      const handoverCardWithProfile = ChatHandoverSummaryCardSchema.parse({
        orderCode: 'ORD-2026-001234',
        orderStatus: 'DELIVERED',
        paymentStatus: 'SUCCEEDED',
        issueCategory: 'SIZE_EXCHANGE',
        riskLevel: 'LOW',
        draftAgentReply: 'Em hỗ trợ đổi size cho đơn ORD-2026-001234 ạ.',
        customerOrderProfile: profile,
        legitimacyVerdict: 'VERIFIED_ORDER_OWNER',
        generatedAt: '2026-12-20T09:12:00.000Z',
      });
      expect(handoverCardWithProfile.customerOrderProfile?.totalOrders).toBe(3);
      expect(handoverCardWithProfile.legitimacyVerdict).toBe('VERIFIED_ORDER_OWNER');
    });
  });
});
