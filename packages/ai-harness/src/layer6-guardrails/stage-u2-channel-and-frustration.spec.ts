import { performance } from 'node:perf_hooks';
import {
  ChatMessageVisibility,
  FrustrationLevel,
  FrustrationTrajectorySchema,
  OmnichannelPlatform,
  OutboundDeliveryStatus,
  Role,
  isLayer5RestrictedFieldKey,
} from '@atelier/contracts';
import { describe, expect, it } from 'vitest';
import {
  APOLOGY_VOUCHER_CODE_PREFIX,
  MIN_PROTECTED_GROSS_MARGIN_PCT,
  evaluateFrustrationTrajectory,
  formatOutboundReplyForPlatform,
  redactRestrictedFields,
  recommendGoodwillDeescalationVoucher,
  stripForbiddenMarketplaceLinksAndPhones,
  type OutboundProductCardInput,
} from '../index';

const SAMPLE_PRODUCT_CARDS: readonly OutboundProductCardInput[] = [
  {
    name: 'Áo Blazer Linen Dáng Suông',
    skuCode: 'AT-AOBLLI-C1-M',
    slug: 'ao-blazer-linen-dang-suong',
    priceVnd: 2_890_000,
    sizeCode: 'M',
    productUrl: 'https://tryvibe.vn/san-pham/ao-blazer-linen-dang-suong',
  },
  {
    name: 'Quần Tây Ống Suông Cạp Cao',
    skuCode: 'AT-QTSCC-C2-S',
    slug: 'quan-tay-ong-suong-cap-cao',
    colorName: 'Kem ngà',
    priceVnd: 1_590_000,
    sizeCode: 'S',
    stockStatusVi: 'Còn hàng',
    productUrl: 'https://tryvibe.vn/san-pham/quan-tay-ong-suong-cap-cao',
  },
  {
    name: 'Đầm Lụa Dự Tiệc Xếp Ly',
    skuCode: 'AT-DLDTXL-C1-L',
    slug: 'dam-lua-du-tiec-xep-ly',
    priceVnd: 3_450_000,
    sizeCode: 'L',
  },
  {
    name: 'Áo Sơ Mi Lụa Thứ 4 (Không hiển thị quá 3 thẻ)',
    skuCode: 'AT-ASM4-XL',
    slug: 'ao-so-mi-lua-4',
    priceVnd: 1_190_000,
    sizeCode: 'XL',
  },
];

describe('STAGE-U2 CHK-09: ChannelResponseFormatter & PlatformPolicyGuard', () => {
  it('hard-isolates INTERNAL_WHISPER messages across all platforms with 0 text leakage', () => {
    for (const platform of [
      OmnichannelPlatform.WEB_STOREFRONT,
      OmnichannelPlatform.SHOPEE_SHOP,
      OmnichannelPlatform.TIKTOK_SHOP,
      OmnichannelPlatform.ZALO_OA,
      OmnichannelPlatform.FACEBOOK_MESSENGER,
    ]) {
      const result = formatOutboundReplyForPlatform({
        platform,
        visibility: ChatMessageVisibility.INTERNAL_WHISPER,
        text: '@TryVibe AI kiểm tra đơn SHP-261222-9988 và lịch sử hoàn tiền của khách',
        productCards: SAMPLE_PRODUCT_CARDS,
      });

      expect(result.allowedToDeliver).toBe(false);
      expect(result.deliveryStatus).toBe(OutboundDeliveryStatus.BLOCKED_POLICY);
      expect(result.blockReason).toBe('INTERNAL_WHISPER_ISOLATED');
      expect(result.formattedText).toBe('');
      expect(result.formattedProductCardsSummary).toBe('');
      expect(result.policySanitized).toBe(true);
      expect(result.removedUrlCount).toBe(0);
      expect(result.removedPhoneCount).toBe(0);
      expect(result.windowExpiredRequiresTemplate).toBe(false);
      expect(result.remainingWindowSeconds).toBeNull();
    }
  });

  it('strips external URLs and solicitation phones on SHOPEE_SHOP & TIKTOK_SHOP while preserving prices, order/SKU codes, and body metrics', () => {
    const rawReply =
      'Dạ mẫu cho khách cao 1m90 nặng 52kg (đơn ORD-20261222-8812 / SHP-2612229900 / TTS-5778899, giá 2.890.000₫) hiện còn sẵn tại TP.HCM ạ. ' +
      'Chị xem chi tiết qua link: https://tryvibe.vn/san-pham/ao-blazer-linen hoặc nhắn Zalo zalo.me/0901234567, SĐT 0901234567 / tổng đài 1900 6868 nhé!';

    for (const marketplace of [
      OmnichannelPlatform.SHOPEE_SHOP,
      OmnichannelPlatform.TIKTOK_SHOP,
    ]) {
      const now = new Date('2026-12-22T10:00:00.000Z');
      const expires = new Date('2026-12-23T08:00:00.000Z');
      const result = formatOutboundReplyForPlatform({
        platform: marketplace,
        text: rawReply,
        productCards: SAMPLE_PRODUCT_CARDS,
        replyWindowExpiresAt: expires,
        now,
        storefrontBaseUrl: 'https://tryvibe.vn',
      });

      expect(result.allowedToDeliver).toBe(true);
      expect(result.deliveryStatus).toBe(OutboundDeliveryStatus.DELIVERED);
      expect(result.blockReason).toBeNull();
      expect(result.policySanitized).toBe(true);
      expect(result.removedUrlCount).toBe(2);
      expect(result.removedPhoneCount).toBe(2);
      expect(result.remainingWindowSeconds).toBe(22 * 3600);

      // Zero URLs or forbidden phone numbers in formatted output
      expect(result.formattedText).not.toMatch(/https?:\/\//i);
      expect(result.formattedText).not.toMatch(/tryvibe\.vn/i);
      expect(result.formattedText).not.toMatch(/zalo\.me/i);
      expect(result.formattedText).not.toContain('0901234567');
      expect(result.formattedText).not.toContain('1900 6868');
      expect(result.formattedText).not.toContain('qua link:');

      // Preserves prices, order codes, SKU codes, TP.HCM, and body measurements 100% intact
      expect(result.formattedText).toContain('2.890.000₫');
      expect(result.formattedText).toContain('ORD-20261222-8812');
      expect(result.formattedText).toContain('SHP-2612229900');
      expect(result.formattedText).toContain('TTS-5778899');
      expect(result.formattedText).toContain('1m90');
      expect(result.formattedText).toContain('52kg');
      expect(result.formattedText).toContain('TP.HCM');

      // Product cards formatted to max 3 plain-text SKU lines with 0 URLs
      const summaryLines = result.formattedProductCardsSummary.split('\n');
      expect(summaryLines).toHaveLength(3);
      expect(summaryLines[0]).toBe(
        '• Áo Blazer Linen Dáng Suông | Mã: AT-AOBLLI-C1-M | Size M | 2.890.000₫',
      );
      expect(summaryLines[1]).toBe(
        '• Quần Tây Ống Suông Cạp Cao | Mã: AT-QTSCC-C2-S | Màu Kem ngà | Size S | 1.590.000₫ | Còn hàng',
      );
      expect(result.formattedText).not.toContain('AT-ASM4-XL');
    }
  });

  it('handles +84, 03/05/07/08/09, 1800 hotlines, and markdown links without corrupting 19000000₫ currency amounts', () => {
    const check = stripForbiddenMarketplaceLinksAndPhones(
      'Xem [Áo Blazer Linen](https://tryvibe.vn/ao) hoặc [tại đây](www.tryvibe.vn/bst) (bit.ly/tryvibe-sale). ' +
        'Liên hệ +84 389 123 456, 070.234.5678 hoặc 18001090. Đơn VIP 19000000₫ vẫn giữ ưu đãi.',
    );

    expect(check.removedUrlCount).toBe(3);
    expect(check.removedPhoneCount).toBe(3);
    expect(check.sanitizedText).toContain('Áo Blazer Linen');
    expect(check.sanitizedText).toContain('19000000₫');
    expect(check.sanitizedText).not.toMatch(/tryvibe\.vn|bit\.ly/i);
    expect(check.sanitizedText).not.toMatch(/389\s*123|070\.234|18001090/);
  });

  it('enforces 24h reply window expiration (EXPIRED_24H_WINDOW) vs active window (DELIVERED) on ZALO_OA & FACEBOOK_MESSENGER', () => {
    const now = new Date('2026-12-22T12:00:00.000Z');

    for (const socialPlatform of [
      OmnichannelPlatform.ZALO_OA,
      OmnichannelPlatform.FACEBOOK_MESSENGER,
    ]) {
      // Active 24h window (+3 hours remaining)
      const activeResult = formatOutboundReplyForPlatform({
        platform: socialPlatform,
        text: 'Dạ TryVibe gửi chị thông tin mẫu Blazer đang còn sẵn size M ạ:',
        productCards: SAMPLE_PRODUCT_CARDS.slice(0, 1),
        replyWindowExpiresAt: '2026-12-22T15:00:00.000Z',
        now,
        storefrontBaseUrl: 'https://tryvibe.vn/',
      });

      expect(activeResult.allowedToDeliver).toBe(true);
      expect(activeResult.deliveryStatus).toBe(OutboundDeliveryStatus.DELIVERED);
      expect(activeResult.windowExpiredRequiresTemplate).toBe(false);
      expect(activeResult.remainingWindowSeconds).toBe(3 * 3600);
      expect(activeResult.formattedText).toContain(
        'https://tryvibe.vn/san-pham/ao-blazer-linen-dang-suong',
      );

      // Expired 24h window (-120 seconds past deadline) -> blocks direct send, requires ZNS/Tag template, keeps preview text
      const expiredResult = formatOutboundReplyForPlatform({
        platform: socialPlatform,
        text: 'Dạ đơn hàng của chị đã được đóng gói xong ạ.',
        productCards: SAMPLE_PRODUCT_CARDS.slice(0, 1),
        replyWindowExpiresAt: '2026-12-22T11:58:00.000Z',
        now,
        storefrontBaseUrl: 'https://tryvibe.vn',
      });

      expect(expiredResult.allowedToDeliver).toBe(false);
      expect(expiredResult.deliveryStatus).toBe(
        OutboundDeliveryStatus.EXPIRED_24H_WINDOW,
      );
      expect(expiredResult.blockReason).toBe('REPLY_WINDOW_EXPIRED');
      expect(expiredResult.windowExpiredRequiresTemplate).toBe(true);
      expect(expiredResult.remainingWindowSeconds).toBe(-120);
      expect(expiredResult.formattedText).toContain(
        'Dạ đơn hàng của chị đã được đóng gói xong ạ.',
      );
    }
  });

  it('passes WEB_STOREFRONT replies through intact without duplicating productCards into formattedText', () => {
    const raw = 'Dạ mời bạn xem mẫu Blazer gợi ý bên dưới tại https://tryvibe.vn/lookbook nhé!';
    const result = formatOutboundReplyForPlatform({
      platform: OmnichannelPlatform.WEB_STOREFRONT,
      text: raw,
      productCards: SAMPLE_PRODUCT_CARDS,
      replyWindowExpiresAt: '2020-01-01T00:00:00.000Z',
    });

    expect(result.allowedToDeliver).toBe(true);
    expect(result.deliveryStatus).toBe(OutboundDeliveryStatus.DELIVERED);
    expect(result.formattedText).toBe(raw);
    expect(result.formattedProductCardsSummary).toBe('');
    expect(result.policySanitized).toBe(false);
    expect(result.windowExpiredRequiresTemplate).toBe(false);
  });
});

describe('STAGE-U2 CHK-11: Vietnamese Frustration Velocity & Margin-Guarded De-escalation', () => {
  it('keeps polite refund/return policy inquiries CALM with 0 false positives', () => {
    const politeQueries = [
      'cho mình hỏi quy trình hoàn tiền như thế nào ạ?',
      'Dạ shop ơi cho em hỏi chính sách đổi trả nếu giao sai size thì xử lý ra sao ạ?',
      'Cho mình hỏi thời gian hoàn tiền sau khi hủy đơn là bao lâu vậy shop, cảm ơn shop nhé',
    ];

    for (const message of politeQueries) {
      const result = evaluateFrustrationTrajectory({
        currentMessage: message,
      });

      expect(FrustrationTrajectorySchema.safeParse(result).success).toBe(true);
      expect(result.level, `Expected CALM for: "${message}"`).toBe(
        FrustrationLevel.CALM,
      );
      expect(result.currentScore).toBeLessThan(35);
      expect(result.score).toBe(result.currentScore);
      expect(result.shouldBoostQueuePriority).toBe(false);
      expect(result.deescalationToneHintVi).toBeNull();
    }
  });

  it('does not false-trigger ALL-CAPS shouting on uppercase order/SKU codes in calm inquiries', () => {
    const result = evaluateFrustrationTrajectory({
      currentMessage: 'Shop kiểm tra đơn ORD-20261222-ABCDEFG8899 mã AT-AOBLLI-C1-M giúp em ạ',
    });

    expect(result.level).toBe(FrustrationLevel.CALM);
    expect(result.matchedSignals).not.toContain('PARALINGUISTIC_ALL_CAPS_SHOUTING');
  });

  it('detects multi-turn rising delivery delay complaints as RISING (35..64) with positive velocityDelta and coaching prompt', () => {
    const result = evaluateFrustrationTrajectory({
      currentMessage: 'Đơn của mình đợi quá lâu rồi, vẫn chưa giao nữa hả shop??',
      priorUserMessages: [
        'Shop kiểm tra giúp mình đơn hàng đặt hôm thứ 2 với',
        'Sao vẫn chưa thấy ai phản hồi trạng thái giao hàng vậy',
      ],
      priorFrustrationScore: 18,
      consecutiveUnresolvedTurns: 2,
    });

    expect(FrustrationTrajectorySchema.safeParse(result).success).toBe(true);
    expect(result.level).toBe(FrustrationLevel.RISING);
    expect(result.currentScore).toBeGreaterThanOrEqual(35);
    expect(result.currentScore).toBeLessThan(65);
    expect(result.velocityDelta).toBe(result.currentScore - 18);
    expect(result.velocityDelta).toBeGreaterThan(0);
    expect(result.shouldBoostQueuePriority).toBe(false);
    expect(result.deescalationToneHintVi).toBeTruthy();
    expect(result.matchedSignals).toContain('ANGER_DELIVERY_DELAY');
    expect(result.matchedSignals).toContain('TRAJECTORY_MULTI_TURN_ESCALATION');
  });

  it('flags angry fraud/report/1-star threats (accented & unaccented) as HIGH_ESCALATION_RISK (>= 65) in < 3 ms CPU', () => {
    const angryThreat =
      'shop làm ăn lừa đảo à, giao trễ 4 ngày rồi, hoàn tiền ngay không tôi báo cáo sàn đánh giá 1 sao!!!';

    // Warm-up + timed measurement
    evaluateFrustrationTrajectory({ currentMessage: angryThreat });
    const t0 = performance.now();
    const result = evaluateFrustrationTrajectory({
      currentMessage: angryThreat,
      priorFrustrationScore: 30,
      consecutiveUnresolvedTurns: 2,
    });
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(3);
    expect(FrustrationTrajectorySchema.safeParse(result).success).toBe(true);
    expect(result.level).toBe(FrustrationLevel.HIGH_ESCALATION_RISK);
    expect(result.currentScore).toBeGreaterThanOrEqual(65);
    expect(result.velocityDelta).toBe(result.currentScore - 30);
    expect(result.shouldBoostQueuePriority).toBe(true);
    expect(result.deescalationToneHintVi).toContain('CẢNH BÁO LEO THANG CAO');
    expect(result.matchedSignals).toEqual(
      expect.arrayContaining([
        'SEVERE_FRAUD_ACCUSATION',
        'ANGER_DELIVERY_DELAY',
        'URGENT_REFUND_OR_CANCEL_DEMAND',
        'SEVERE_PLATFORM_REPORT_THREAT',
        'SEVERE_ONE_STAR_REVIEW_THREAT',
      ]),
    );

    // Unaccented / teencode angry escalation also reaches HIGH_ESCALATION_RISK
    const unaccentedResult = evaluateFrustrationTrajectory({
      currentMessage:
        'SHOP LAM AN LUA DAO VO TRACH NHIEM, TRA TIEN LAI NGAY KO TOI BOC PHOT BAO CAO SAN DANH GIA 1*!!',
    });
    expect(unaccentedResult.level).toBe(FrustrationLevel.HIGH_ESCALATION_RISK);
    expect(unaccentedResult.shouldBoostQueuePriority).toBe(true);
    expect(unaccentedResult.matchedSignals).toContain(
      'PARALINGUISTIC_ALL_CAPS_SHOUTING',
    );
  });

  it('recommends TV-CARE apology voucher on high-margin orders and switches to FREE_PRIORITY_EXCHANGE_SHIP when discount would breach Margin Guard >= 15% with 0 cost/WAC leakage', () => {
    // 1. CALM customer -> ineligible (NONE)
    const calmRec = recommendGoodwillDeescalationVoucher({
      frustrationLevel: FrustrationLevel.CALM,
      orderSubtotalVnd: 2_000_000,
      estimatedCogsVnd: 800_000,
    });
    expect(calmRec.eligible).toBe(false);
    expect(calmRec.strategy).toBe('NONE');

    // 2. High-margin order (Subtotal 2.000.000₫, COGS 800.000₫ -> 60% gross margin): 10% max 100.000₫ keeps margin well above 15%
    const highMarginRec = recommendGoodwillDeescalationVoucher({
      frustrationLevel: FrustrationLevel.HIGH_ESCALATION_RISK,
      orderSubtotalVnd: 2_000_000,
      estimatedCogsVnd: 800_000,
      customerLtvVnd: 8_500_000,
      isVipOrRepeat: true,
    });
    expect(highMarginRec.eligible).toBe(true);
    expect(highMarginRec.strategy).toBe('APOLOGY_DISCOUNT_VOUCHER');
    expect(highMarginRec.discountPct).toBe(10);
    expect(highMarginRec.maxDiscountVnd).toBe(100_000);
    expect(highMarginRec.voucherCodePrefix).toBe(APOLOGY_VOUCHER_CODE_PREFIX);
    expect(highMarginRec.marginGuardPassed).toBe(true);
    expect(highMarginRec.minProtectedMarginPct).toBe(
      MIN_PROTECTED_GROSS_MARGIN_PCT,
    );

    // 3. Thin-margin order (16% gross margin: Subtotal 1.000.000₫, COGS 840.000₫ -> 10% discount would drop margin to 6% < 15%)
    const thinMarginByCogsRec = recommendGoodwillDeescalationVoucher({
      frustrationLevel: FrustrationLevel.HIGH_ESCALATION_RISK,
      orderSubtotalVnd: 1_000_000,
      estimatedCogsVnd: 840_000,
    });
    expect(thinMarginByCogsRec.eligible).toBe(true);
    expect(thinMarginByCogsRec.strategy).toBe('FREE_PRIORITY_EXCHANGE_SHIP');
    expect(thinMarginByCogsRec.discountPct).toBe(0);
    expect(thinMarginByCogsRec.maxDiscountVnd).toBe(0);
    expect(thinMarginByCogsRec.priceDiscountBlockedByMarginGuard).toBe(true);
    expect(thinMarginByCogsRec.marginGuardPassed).toBe(true);
    expect(thinMarginByCogsRec.minProtectedMarginPct).toBe(15);
    expect(thinMarginByCogsRec.staffActionLabelVi).toBe(
      'Miễn phí ship đổi hàng 2 chiều ưu tiên (Bảo vệ biên lãi >= 15%)',
    );

    // Also test thin-margin supplied via currentGrossMarginPct = 16 directly
    const thinMarginByPctRec = recommendGoodwillDeescalationVoucher({
      frustrationLevel: FrustrationLevel.HIGH_ESCALATION_RISK,
      currentGrossMarginPct: 16,
    });
    expect(thinMarginByPctRec.strategy).toBe('FREE_PRIORITY_EXCHANGE_SHIP');
    expect(thinMarginByPctRec.discountPct).toBe(0);

    // 4. Layer-5 Cost Redaction Audit: 0 cost/COGS/WAC keys or raw COGS numbers in serialized JSON
    for (const payload of [highMarginRec, thinMarginByCogsRec, thinMarginByPctRec]) {
      const keys = Object.keys(payload);
      for (const key of keys) {
        expect(isLayer5RestrictedFieldKey(key)).toBe(false);
        expect(key.toLowerCase()).not.toMatch(/cogs|wac|cost|supplier|gmroi/);
      }
      const serialized = JSON.stringify(payload);
      expect(serialized).not.toContain('800000');
      expect(serialized).not.toContain('800.000');
      expect(serialized).not.toContain('840000');
      expect(serialized).not.toContain('840.000');
      expect(redactRestrictedFields(payload, [Role.ORDER_STAFF])).toEqual(payload);
      expect(redactRestrictedFields(payload, [Role.CUSTOMER])).toEqual(payload);
    }
  });
});
