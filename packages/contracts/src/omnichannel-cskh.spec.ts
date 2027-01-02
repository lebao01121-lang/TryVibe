import { describe, expect, it } from 'vitest';
import {
  ALL_FRAUD_CLUSTER_RISK_LEVELS,
  ALL_FRUSTRATION_LEVELS,
  ALL_OMNICHANNEL_PLATFORMS,
  ALL_OUTBOUND_DELIVERY_STATUSES,
  AdminChatbotSessionsQuerySchema,
  AdminListChatSessionsQuerySchema,
  ChannelCustomerIdentityLinkSchema,
  ChatChannel,
  ChatReceiptAttachmentSchema,
  ChatSessionDetailDtoSchema,
  ChatSessionDtoSchema,
  ChatSessionStatus,
  CreateChatSessionSchema,
  CustomerOrderMentionItemSchema,
  DamageProofElaAdvisoryFlag,
  DamageProofForensicsReportSchema,
  DamageProofResolutionOptionType,
  DamageProofSkuMatchVerdict,
  EXTERNAL_MARKETPLACE_PLATFORMS,
  ExternalMarketplacePlatform,
  ExternalMarketplacePlatformSchema,
  FraudClusterRiskLevel,
  FraudClusterRiskLevelSchema,
  FraudLinkSignalType,
  FraudLinkedSessionNodeSchema,
  FraudRingClusterAlertSchema,
  FrustrationLevel,
  FrustrationLevelSchema,
  FrustrationTrajectorySchema,
  MentionableOrderItemSchema,
  MirrorExternalOrderRequestSchema,
  MirroredExternalOrderItemInputSchema,
  MirroredExternalOrderSummarySchema,
  NormalizedInboundChannelEventSchema,
  OmnichannelAttachmentHint,
  OmnichannelMediaAttachmentInputSchema,
  OmnichannelPlatform,
  OmnichannelPlatformPolicyMetaSchema,
  OmnichannelPlatformSchema,
  OrderChannel,
  OrderChannelSchema,
  OrderStatus,
  OutboundChannelDeliveryJobSchema,
  OutboundDeliveryStatus,
  OutboundDeliveryStatusSchema,
  PHASH_HEX64_LENGTH,
  PHASH_LSH_BAND_COUNT,
  PHASH_LSH_GUARANTEED_MAX_HAMMING,
  PaymentMethod,
  ResolveCrossChannelIdentityRequestSchema,
  ResolveCrossChannelIdentityResponseSchema,
  ShippingMethod,
  SignedDisputeDossierSchema,
  computePhashHammingDistance,
  computePhashLshBands,
  extractExternalMarketplaceOrderSns,
  extractPurchaseReferences,
  getOmnichannelPlatformPolicyMeta,
  normalizeOmnichannelPlatform,
  normalizePhashHex64,
  type ChatSessionDTO,
  type MentionableOrderItem,
} from './index';

function flipBitsInHex64(baseHex16: string, bitPositions: readonly number[]): string {
  let value = BigInt(`0x${baseHex16}`);
  for (const bit of bitPositions) {
    value ^= 1n << BigInt(bit);
  }
  return value.toString(16).padStart(16, '0');
}

function countOverlappingBands(bandsA: readonly string[], bandsB: readonly string[]): number {
  const setB = new Set(bandsB);
  return bandsA.filter((b) => setB.has(b)).length;
}

describe('@atelier/contracts — Stage U1 Omnichannel CSKH, Order Mirror & 8-Band LSH pHash Contracts', () => {
  describe('OmnichannelPlatform, normalizers & platform policy metadata (CHK-01)', () => {
    it('defines all 5 omnichannel platforms and 4 external marketplace platforms', () => {
      expect(ALL_OMNICHANNEL_PLATFORMS).toEqual([
        'WEB_STOREFRONT',
        'TIKTOK_SHOP',
        'SHOPEE_SHOP',
        'ZALO_OA',
        'FACEBOOK_MESSENGER',
      ]);
      expect(EXTERNAL_MARKETPLACE_PLATFORMS).toEqual([
        'TIKTOK_SHOP',
        'SHOPEE_SHOP',
        'ZALO_OA',
        'FACEBOOK_MESSENGER',
      ]);

      for (const p of ALL_OMNICHANNEL_PLATFORMS) {
        expect(OmnichannelPlatformSchema.parse(p)).toBe(p);
      }
      for (const mp of EXTERNAL_MARKETPLACE_PLATFORMS) {
        expect(ExternalMarketplacePlatformSchema.parse(mp)).toBe(mp);
        expect(OrderChannelSchema.parse(mp)).toBe(mp);
      }
      expect(() => ExternalMarketplacePlatformSchema.parse('WEB_STOREFRONT')).toThrow();
      expect(OrderChannel.TIKTOK_SHOP).toBe('TIKTOK_SHOP');
      expect(OrderChannel.SHOPEE_SHOP).toBe('SHOPEE_SHOP');
      expect(OrderChannel.FACEBOOK_MESSENGER).toBe('FACEBOOK_MESSENGER');
    });

    it('normalizes canonical names, shorthand aliases, and falls back safely on unknown input', () => {
      expect(normalizeOmnichannelPlatform('WEB_STOREFRONT')).toBe(
        OmnichannelPlatform.WEB_STOREFRONT,
      );
      expect(normalizeOmnichannelPlatform('  storefront ')).toBe(
        OmnichannelPlatform.WEB_STOREFRONT,
      );
      expect(normalizeOmnichannelPlatform('tiktok-shop')).toBe(OmnichannelPlatform.TIKTOK_SHOP);
      expect(normalizeOmnichannelPlatform('tts')).toBe(OmnichannelPlatform.TIKTOK_SHOP);
      expect(normalizeOmnichannelPlatform('shopee')).toBe(OmnichannelPlatform.SHOPEE_SHOP);
      expect(normalizeOmnichannelPlatform('SHP')).toBe(OmnichannelPlatform.SHOPEE_SHOP);
      expect(normalizeOmnichannelPlatform('zalo oa')).toBe(OmnichannelPlatform.ZALO_OA);
      expect(normalizeOmnichannelPlatform('ZOA')).toBe(OmnichannelPlatform.ZALO_OA);
      expect(normalizeOmnichannelPlatform('facebook-messenger')).toBe(
        OmnichannelPlatform.FACEBOOK_MESSENGER,
      );
      expect(normalizeOmnichannelPlatform('messenger')).toBe(
        OmnichannelPlatform.FACEBOOK_MESSENGER,
      );
      expect(normalizeOmnichannelPlatform('fbm')).toBe(OmnichannelPlatform.FACEBOOK_MESSENGER);

      // Safe fallbacks
      expect(normalizeOmnichannelPlatform('')).toBe(OmnichannelPlatform.WEB_STOREFRONT);
      expect(normalizeOmnichannelPlatform(null)).toBe(OmnichannelPlatform.WEB_STOREFRONT);
      expect(normalizeOmnichannelPlatform(undefined)).toBe(OmnichannelPlatform.WEB_STOREFRONT);
      expect(normalizeOmnichannelPlatform('UNKNOWN_CHANNEL', OmnichannelPlatform.ZALO_OA)).toBe(
        OmnichannelPlatform.ZALO_OA,
      );
    });

    it('returns deterministic policy metadata for all 5 platforms with strict Shopee/TikTok link & phone guards', () => {
      for (const platform of ALL_OMNICHANNEL_PLATFORMS) {
        const meta = getOmnichannelPlatformPolicyMeta(platform);
        expect(OmnichannelPlatformPolicyMetaSchema.parse(meta)).toEqual(meta);
        expect(meta.labelVi.length).toBeGreaterThan(2);
        expect(meta.shortBadgeVi.length).toBeGreaterThan(1);
        expect(meta.defaultReplyWindowHours).toBeGreaterThan(0);
      }

      const webMeta = getOmnichannelPlatformPolicyMeta(OmnichannelPlatform.WEB_STOREFRONT);
      expect(webMeta.forbidExternalUrls).toBe(false);
      expect(webMeta.forbidPhoneLeakInReply).toBe(false);
      expect(webMeta.orderPrefix).toBe('ORD');

      const shopeeMeta = getOmnichannelPlatformPolicyMeta(OmnichannelPlatform.SHOPEE_SHOP);
      expect(shopeeMeta.defaultReplyWindowHours).toBe(24);
      expect(shopeeMeta.forbidExternalUrls).toBe(true);
      expect(shopeeMeta.forbidPhoneLeakInReply).toBe(true);
      expect(shopeeMeta.orderPrefix).toBe('SHP');

      const tiktokMeta = getOmnichannelPlatformPolicyMeta(OmnichannelPlatform.TIKTOK_SHOP);
      expect(tiktokMeta.defaultReplyWindowHours).toBe(24);
      expect(tiktokMeta.forbidExternalUrls).toBe(true);
      expect(tiktokMeta.forbidPhoneLeakInReply).toBe(true);
      expect(tiktokMeta.orderPrefix).toBe('TTS');

      const zaloMeta = getOmnichannelPlatformPolicyMeta(OmnichannelPlatform.ZALO_OA);
      expect(zaloMeta.defaultReplyWindowHours).toBe(24);
      expect(zaloMeta.forbidExternalUrls).toBe(false);
      expect(zaloMeta.orderPrefix).toBe('ZLO');

      const fbMeta = getOmnichannelPlatformPolicyMeta(OmnichannelPlatform.FACEBOOK_MESSENGER);
      expect(fbMeta.defaultReplyWindowHours).toBe(24);
      expect(fbMeta.forbidExternalUrls).toBe(false);
      expect(fbMeta.orderPrefix).toBe('FBM');
    });
  });

  describe('Inbound / Outbound Omnichannel Event & Cross-Channel Identity Schemas (CHK-01, CHK-02)', () => {
    it('validates NormalizedInboundChannelEventSchema, media attachments & OutboundChannelDeliveryJobSchema', () => {
      const media = OmnichannelMediaAttachmentInputSchema.parse({
        mediaId: 'med-tiktok-001',
        sourceUrl: 'https://p16-oec-va.ibyteimg.com/tos-maliva-i-o3syd03w52-us/damage-01.jpeg',
        mimeType: 'image/jpeg',
        attachmentHint: OmnichannelAttachmentHint.DAMAGE_PROOF,
      });
      expect(media.mediaType).toBe('IMAGE');
      expect(media.attachmentHint).toBe('DAMAGE_PROOF');

      const inbound = NormalizedInboundChannelEventSchema.parse({
        eventId: 'evt-tts-20261222-0001',
        platform: OmnichannelPlatform.TIKTOK_SHOP,
        externalThreadId: 'tts-conv-998877',
        externalSenderId: 'tts-buyer-445566',
        senderDisplayName: 'Khách TikTok Minh Châu',
        externalOrderSn: 'TTS-577890123456789012',
        text: 'Shop ơi áo polo nam đơn này bị xước chỉ ở cổ áo ạ',
        mediaAttachments: [media],
        receivedAt: '2026-12-22T10:00:00.000Z',
        replyWindowExpiresAt: '2026-12-23T10:00:00.000Z',
        isSandboxSimulation: true,
        rawMetadata: { shopId: 'vn-tryvibe-official' },
      });
      expect(inbound.isSandboxSimulation).toBe(true);
      expect(inbound.mediaAttachments).toHaveLength(1);

      expect(ALL_OUTBOUND_DELIVERY_STATUSES).toEqual([
        'PENDING',
        'DELIVERED',
        'RETRYING',
        'EXPIRED_24H_WINDOW',
        'BLOCKED_POLICY',
        'FAILED_PERMANENT',
      ]);
      for (const st of ALL_OUTBOUND_DELIVERY_STATUSES) {
        expect(OutboundDeliveryStatusSchema.parse(st)).toBe(st);
      }

      const job = OutboundChannelDeliveryJobSchema.parse({
        jobId: 'out-job-001',
        sessionId: 'sess-omni-001',
        messageId: 'msg-002',
        platform: OmnichannelPlatform.SHOPEE_SHOP,
        externalThreadId: 'shp-conv-1122',
        formattedText: 'Dạ TryVibe đã kiểm tra mẫu Áo Polo Nam Cool-Touch (SKU: YM-POLO-BLK-M) còn sẵn ạ.',
        status: OutboundDeliveryStatus.DELIVERED,
        attemptCount: 1,
        policyViolationsStripped: ['EXTERNAL_URL_REMOVED'],
        createdAt: '2026-12-22T10:00:05.000Z',
        deliveredAt: '2026-12-22T10:00:06.000Z',
      });
      expect(job.status).toBe('DELIVERED');
      expect(job.policyViolationsStripped).toEqual(['EXTERNAL_URL_REMOVED']);
    });

    it('validates Zero-PII Cross-Channel Identity Linking request & response contracts', () => {
      const senderHash = 'a'.repeat(64);
      const phoneBlindHash = 'b'.repeat(64);
      const bankBlindHash = 'c'.repeat(64);

      const link = ChannelCustomerIdentityLinkSchema.parse({
        id: 'cid-001',
        sourcePlatform: OmnichannelPlatform.ZALO_OA,
        externalSenderHash: senderHash,
        senderDisplayNameEnc: 'v1:aes256gcm:encrypted-display-name-payload',
        identityBlindHashes: [phoneBlindHash, bankBlindHash],
        linkedUserId: 'usr-vip-001',
        sessionCount: 3,
        firstSeenAt: '2026-12-01T08:00:00.000Z',
        lastSeenAt: '2026-12-22T10:00:00.000Z',
      });
      expect(link.sessionCount).toBe(3);

      const req = ResolveCrossChannelIdentityRequestSchema.parse({
        sourcePlatform: OmnichannelPlatform.ZALO_OA,
        externalSenderHash: senderHash,
        identityBlindHashes: [phoneBlindHash],
      });
      expect(req.incrementSessionCount).toBe(true);

      const res = ResolveCrossChannelIdentityResponseSchema.parse({
        identity: link,
        relatedIdentities: [
          {
            ...link,
            id: 'cid-002',
            sourcePlatform: OmnichannelPlatform.SHOPEE_SHOP,
            externalSenderHash: 'd'.repeat(64),
          },
        ],
        linkedPlatforms: [OmnichannelPlatform.ZALO_OA, OmnichannelPlatform.SHOPEE_SHOP],
        linkedUserIds: ['usr-vip-001'],
        matchedBlindHashCount: 1,
        isReturningCrossChannelCustomer: true,
      });
      expect(res.isReturningCrossChannelCustomer).toBe(true);
      expect(res.linkedPlatforms).toHaveLength(2);
    });
  });

  describe('Backward-Compatible Extensions on Chatbot Session, Attachment & Mentionable Order Schemas', () => {
    it('keeps legacy ChatSessionDtoSchema, CreateChatSessionSchema, Query, Attachment & MentionableOrder 100% compatible', () => {
      // 1. Legacy ChatSessionDtoSchema.parse without any omnichannel fields defaults sourcePlatform='WEB_STOREFRONT'
      const legacySessionParsed = ChatSessionDtoSchema.parse({
        id: 'sess-legacy-web-1',
        sessionCode: 'CHT-20261222-0001',
        channel: ChatChannel.STOREFRONT,
        status: ChatSessionStatus.ACTIVE,
        createdAt: '2026-12-22T09:00:00.000Z',
        updatedAt: '2026-12-22T09:05:00.000Z',
      });
      expect(legacySessionParsed.sourcePlatform).toBe(OmnichannelPlatform.WEB_STOREFRONT);
      expect(legacySessionParsed.externalThreadId).toBeUndefined();
      expect(legacySessionParsed.externalOrderSn).toBeUndefined();

      // 2. TypeScript compile-time check: legacy ChatSessionDTO literal without omnichannel fields compiles cleanly
      const legacyTypedLiteral: ChatSessionDTO = {
        id: 'sess-legacy-typed',
        sessionCode: 'CHT-20261222-0002',
        channel: ChatChannel.STOREFRONT,
        status: ChatSessionStatus.ACTIVE,
        aiMuted: false,
        ragHitCount: 0,
        ragMissCount: 0,
        csatUpCount: 0,
        csatDownCount: 0,
        createdAt: '2026-12-22T09:00:00.000Z',
        updatedAt: '2026-12-22T09:05:00.000Z',
      };
      expect(legacyTypedLiteral.channel).toBe('STOREFRONT');

      // 3. Omnichannel enriched ChatSessionDtoSchema & ChatSessionDetailDtoSchema
      const omniSession = ChatSessionDtoSchema.parse({
        id: 'sess-omni-shp-1',
        sessionCode: 'CHT-SHP-20261222-0009',
        channel: ChatChannel.PARTNER,
        sourcePlatform: OmnichannelPlatform.SHOPEE_SHOP,
        externalThreadId: 'shp-thread-8821',
        externalOrderSn: 'SHP-261222AB89CD',
        replyWindowExpiresAt: '2026-12-23T09:00:00.000Z',
        frustrationScore: 74.5,
        frustrationLevel: FrustrationLevel.HIGH_ESCALATION_RISK,
        fraudClusterRisk: FraudClusterRiskLevel.WATCH,
        status: ChatSessionStatus.ESCALATED_TO_HUMAN,
        createdAt: '2026-12-22T09:00:00.000Z',
        updatedAt: '2026-12-22T09:10:00.000Z',
      });
      expect(omniSession.sourcePlatform).toBe('SHOPEE_SHOP');
      expect(omniSession.frustrationLevel).toBe('HIGH_ESCALATION_RISK');
      expect(omniSession.fraudClusterRisk).toBe('WATCH');

      const detail = ChatSessionDetailDtoSchema.parse({
        session: omniSession,
        messages: [],
        sourcePlatform: OmnichannelPlatform.SHOPEE_SHOP,
        externalOrderSn: 'SHP-261222AB89CD',
      });
      expect(detail.session.externalOrderSn).toBe('SHP-261222AB89CD');

      // 4. CreateChatSessionSchema & AdminListChatSessionsQuerySchema
      expect(CreateChatSessionSchema.parse({})).toEqual({});
      const createOmni = CreateChatSessionSchema.parse({
        channel: ChatChannel.PARTNER,
        sourcePlatform: OmnichannelPlatform.ZALO_OA,
        externalThreadId: 'zalo-thread-001',
        externalOrderSn: 'ZLO-20261222-01',
        replyWindowExpiresAt: '2026-12-23T10:00:00.000Z',
      });
      expect(createOmni.sourcePlatform).toBe('ZALO_OA');

      expect(AdminListChatSessionsQuerySchema).toBe(AdminChatbotSessionsQuerySchema);
      const adminFilter = AdminListChatSessionsQuerySchema.parse({
        sourcePlatform: 'TIKTOK_SHOP',
        tab: 'NEEDS_ACTION',
      });
      expect(adminFilter.sourcePlatform).toBe(OmnichannelPlatform.TIKTOK_SHOP);

      // 5. MentionableOrderItemSchema / CustomerOrderMentionItemSchema backward compatibility
      expect(MentionableOrderItemSchema).toBe(CustomerOrderMentionItemSchema);
      const legacyMention = MentionableOrderItemSchema.parse({
        orderCode: 'ORD-2026-001234',
        status: 'DELIVERED',
        totalVnd: 1_450_000,
        itemCount: 1,
      });
      expect(legacyMention.orderChannel).toBeUndefined();
      expect(legacyMention.externalOrderSn).toBeUndefined();

      const omniMention: MentionableOrderItem = MentionableOrderItemSchema.parse({
        orderCode: 'SHP-261222AB89CD',
        status: 'DELIVERED',
        totalVnd: 980_000,
        itemCount: 2,
        orderChannel: 'SHOPEE_SHOP',
        externalOrderSn: '261222AB89CD',
      });
      expect(omniMention.orderChannel).toBe('SHOPEE_SHOP');
      expect(omniMention.externalOrderSn).toBe('261222AB89CD');

      // 6. ChatReceiptAttachmentSchema backward compatibility + phashLshBands
      const legacyAttachmentPayload = {
        id: 'att-legacy-1',
        sessionId: 'sess-legacy-web-1',
        messageId: 'msg-1',
        attachmentType: 'BANK_RECEIPT' as const,
        orderCode: 'ORD-2026-001234',
        mimeType: 'image/webp',
        byteSize: 48_120,
        imageUrl: 'http://127.0.0.1:9000/atelier-public/proof.webp',
        phashHex: 'a1b2c3d4e5f60718',
        duplicateOfAttachmentId: null,
        phashHammingDistance: null,
        exifSuspicious: false,
        ocrMode: 'RAPIDOCR_ONNX_CPU' as const,
        ocrExtracted: {
          detectedAmountVnd: 1_450_000,
          detectedOrderCode: 'ORD-2026-001234',
          detectedBankName: 'VCB',
          detectedTxRef: 'FT263560001',
        },
        expectedAmountVnd: 1_450_000,
        amountDiscrepancyVnd: 0,
        forensicsVerdict: 'CLEAN' as const,
        createdAt: '2026-12-22T09:05:00.000Z',
      };
      const legacyAtt = ChatReceiptAttachmentSchema.parse(legacyAttachmentPayload);
      expect(legacyAtt.phashLshBands).toBeUndefined();

      const bands = computePhashLshBands('a1b2c3d4e5f60718');
      const lshAtt = ChatReceiptAttachmentSchema.parse({
        ...legacyAttachmentPayload,
        phashLshBands: bands,
      });
      expect(lshAtt.phashLshBands).toEqual([
        'b0:a1',
        'b1:b2',
        'b2:c3',
        'b3:d4',
        'b4:e5',
        'b5:f6',
        'b6:07',
        'b7:18',
      ]);
    });
  });

  describe('Pure Mathematical 8-Band LSH pHash Helpers & Pigeonhole Guarantee (CHK-04 — BN-06)', () => {
    it('normalizes valid 16-char 64-bit hex and safely handles invalid/sentinel inputs without throwing', () => {
      expect(PHASH_HEX64_LENGTH).toBe(16);
      expect(PHASH_LSH_BAND_COUNT).toBe(8);
      expect(PHASH_LSH_GUARANTEED_MAX_HAMMING).toBe(7);

      expect(normalizePhashHex64('  A1B2C3D4E5F60718 ')).toBe('a1b2c3d4e5f60718');
      expect(normalizePhashHex64('0000000000000000')).toBe('0000000000000000');
      expect(normalizePhashHex64('ffffffffffffffff')).toBe('ffffffffffffffff');

      for (const invalid of ['', '   ', 'OFFLINE_SENTINEL', '12345', '0x1234567890abcdef', 'g1b2c3d4e5f60718']) {
        expect(normalizePhashHex64(invalid)).toBeNull();
        expect(computePhashLshBands(invalid)).toEqual([]);
        expect(computePhashHammingDistance(invalid, 'a1b2c3d4e5f60718')).toBe(64);
        expect(computePhashHammingDistance('a1b2c3d4e5f60718', invalid)).toBe(64);
      }
    });

    it('guarantees 100% Pigeonhole band overlap (>= 1 shared band) for Hamming distances 0, 1, 3, 6, 7 and 0 overlap for distance 64', () => {
      const baseHashes = [
        'a1b2c3d4e5f60718',
        '0000000000000000',
        'ffffffffffffffff',
        '8000000000000001', // exercises MSB bit 63 and LSB bit 0 simultaneously
        '9c4e2b7a1d8f3056',
      ];

      for (const baseHex of baseHashes) {
        const baseBands = computePhashLshBands(baseHex);
        expect(baseBands).toHaveLength(8);

        // Distance 0: identical hash shares all 8 bands
        expect(computePhashHammingDistance(baseHex, baseHex.toUpperCase())).toBe(0);
        expect(countOverlappingBands(baseBands, computePhashLshBands(baseHex.toUpperCase()))).toBe(8);

        // Distance 1: every single bit position 0..63
        for (let bit = 0; bit < 64; bit += 1) {
          const mutated = flipBitsInHex64(baseHex, [bit]);
          expect(computePhashHammingDistance(baseHex, mutated)).toBe(1);
          expect(countOverlappingBands(baseBands, computePhashLshBands(mutated))).toBe(7);
        }

        // Distance 3: spread across 3 distinct bands vs clustered in 1 band
        const d3Spread = flipBitsInHex64(baseHex, [0, 17, 63]);
        expect(computePhashHammingDistance(baseHex, d3Spread)).toBe(3);
        expect(countOverlappingBands(baseBands, computePhashLshBands(d3Spread))).toBe(5);

        const d3Clustered = flipBitsInHex64(baseHex, [0, 1, 2]);
        expect(computePhashHammingDistance(baseHex, d3Clustered)).toBe(3);
        expect(countOverlappingBands(baseBands, computePhashLshBands(d3Clustered))).toBe(7);

        // Distance 6 (CHK-15 fraud ring threshold): worst-case spread across 6 distinct bands -> still shares 2 bands!
        const d6WorstSpread = flipBitsInHex64(baseHex, [1, 9, 18, 27, 36, 62]);
        expect(computePhashHammingDistance(baseHex, d6WorstSpread)).toBe(6);
        expect(countOverlappingBands(baseBands, computePhashLshBands(d6WorstSpread))).toBeGreaterThanOrEqual(2);

        // Distance 7 (maximum Pigeonhole guarantee for 8 bands): worst-case 1 bit flipped in 7 distinct bands -> shares >= 1 band!
        for (let untouchedBand = 0; untouchedBand < 8; untouchedBand += 1) {
          const sevenBitsInOtherBands: number[] = [];
          for (let band = 0; band < 8; band += 1) {
            if (band !== untouchedBand) {
              // Band 0 corresponds to bits 56..63, band 7 corresponds to bits 0..7
              const bitInBand = (7 - band) * 8 + (band % 8);
              sevenBitsInOtherBands.push(bitInBand);
            }
          }
          const d7Worst = flipBitsInHex64(baseHex, sevenBitsInOtherBands);
          expect(computePhashHammingDistance(baseHex, d7Worst)).toBe(7);
          const overlap = countOverlappingBands(baseBands, computePhashLshBands(d7Worst));
          expect(overlap).toBe(1);
        }

        // Distance 64: bitwise complement (~baseHex) flips all 64 bits -> 0 band overlap
        const all64Bits = Array.from({ length: 64 }, (_, idx) => idx);
        const complementHex = flipBitsInHex64(baseHex, all64Bits);
        expect(computePhashHammingDistance(baseHex, complementHex)).toBe(64);
        expect(countOverlappingBands(baseBands, computePhashLshBands(complementHex))).toBe(0);
      }
    });
  });

  describe('External Marketplace Order Mirror, Future-Stage Contracts & Zero-PII Order SN Extraction (CHK-03)', () => {
    it('validates MirrorExternalOrderRequestSchema, MirroredExternalOrderSummarySchema & enforces Layer-5 Zero-Trust', () => {
      // Ensure zero WAC / cost fields exist in MirroredExternalOrderItemInputSchema
      for (const forbidden of ['wacVnd', 'unitCostSnapshotVnd', 'cogsTotalVnd', 'costPriceVnd']) {
        expect(forbidden in MirroredExternalOrderItemInputSchema.shape).toBe(false);
        expect(forbidden in DamageProofForensicsReportSchema.shape).toBe(false);
      }

      const item = MirroredExternalOrderItemInputSchema.parse({
        skuCode: 'TV-SLK-DRESS-CRM-M',
        productName: 'Áo Khoác Bomber Nam Non-Branded Đen',
        colorName: 'Kem Ngọc Trai',
        sizeCode: 'M',
        unitPriceVnd: 1_290_000,
        allocatedDiscountVnd: 90_000,
        netRefundableUnitVnd: 1_200_000,
        qty: 1,
      });
      expect(item.qty).toBe(1);

      const mirrorReq = MirrorExternalOrderRequestSchema.parse({
        orderChannel: ExternalMarketplacePlatform.SHOPEE_SHOP,
        externalOrderSn: '261222AB89CD',
        externalBuyerHash: 'e'.repeat(64),
        status: OrderStatus.DELIVERED,
        paymentMethod: PaymentMethod.COD,
        shippingMethod: ShippingMethod.GHN,
        subtotalVnd: 1_290_000,
        shippingFeeVnd: 30_000,
        voucherDiscountVnd: 90_000,
        grandTotalVnd: 1_230_000,
        deliveredAt: '2026-12-21T09:00:00.000Z',
        shippingAddress: {
          recipientName: 'N***n M***h A***h',
          phone: '******456',
          provinceName: 'TP. Hồ Chí Minh',
        },
        items: [item],
        externalMetadata: { shopeeShopId: 99112233 },
      });
      expect(mirrorReq.orderChannel).toBe('SHOPEE_SHOP');
      expect(mirrorReq.items).toHaveLength(1);

      const summary = MirroredExternalOrderSummarySchema.parse({
        orderId: 'ord-uuid-shp-001',
        orderCode: 'SHP-261222AB89CD',
        orderChannel: ExternalMarketplacePlatform.SHOPEE_SHOP,
        externalOrderSn: '261222AB89CD',
        status: OrderStatus.DELIVERED,
        grandTotalVnd: 1_230_000,
        paidAt: '2026-12-21T09:00:00.000Z',
        deliveredAt: '2026-12-21T09:00:00.000Z',
        itemCount: 1,
        mirroredAt: '2026-12-22T10:05:00.000Z',
        wasCreated: true,
      });
      expect(summary.wasCreated).toBe(true);
    });

    it('extracts explicit and contextual marketplace order SNs with ZERO false positives on VN phone, CCCD, or bank STK', () => {
      // Explicit prefixed marketplace codes
      expect(
        extractExternalMarketplaceOrderSns(
          'Shop kiểm tra giúp đơn SHP-261222XXXX, TTS-577890123456789012, ZLO-20261222-081 và FBM-261222-991 ạ',
        ),
      ).toEqual([
        'SHP-261222XXXX',
        'TTS-577890123456789012',
        'ZLO-20261222-081',
        'FBM-261222-991',
      ]);

      // Compact prefixed + contextual Shopee alphanumeric & TikTok 18-digit order ID
      expect(
        extractExternalMarketplaceOrderSns(
          'Em hỏi đơn shopee 261222AB89CD với mã đơn tiktok 577890123456789012 và SHP261222K9M1',
        ),
      ).toEqual(['SHP-261222K9M1', '261222AB89CD', '577890123456789012']);

      // ZERO false positives on VN phones (10/11 digits), 12-digit CCCD, 9-digit CMND, 10..16-digit bank STK & 16-digit cards!
      const adversarialPiiText = [
        'Shop kiểm tra đơn shopee 0909123456 sđt +84912345678 84987654321',
        'mã đơn tiktok 079095001234 cccd 001095012345 cmnd 025123456',
        'đơn shopee 19038291048591 hoàn tiền STK 102938475612 thẻ 4111222233334444 9704229212345678',
        'Mã đơn web ORD-2026-001234 biên lai BL-2026-008492 hóa đơn 1C26TTR-0000123',
      ].join('\n');

      expect(extractExternalMarketplaceOrderSns(adversarialPiiText)).toEqual([]);

      // Integration with extractPurchaseReferences: preserves externalOrderSns while scrubbing PII from snippet
      const extracted = extractPurchaseReferences(
        'Nội dung CK: Hoan tien don SHP-261222AB89CD LH 0909123456 CCCD 079095001234 STK 19038291048591',
      );
      expect(extracted.externalOrderSns).toEqual(['SHP-261222AB89CD']);
      expect(extracted.transferContentSnippet).toContain('SHP-261222AB89CD');
      expect(extracted.transferContentSnippet).not.toContain('0909123456');
      expect(extracted.transferContentSnippet).not.toContain('079095001234');
      expect(extracted.transferContentSnippet).not.toContain('19038291048591');
    });

    it('validates UPG-02 DamageProofForensicsReport, UPG-03 FraudRingClusterAlert & SignedDisputeDossier, and UPG-04 FrustrationTrajectory', () => {
      expect(ALL_FRUSTRATION_LEVELS).toEqual(['CALM', 'RISING', 'HIGH_ESCALATION_RISK']);
      for (const lvl of ALL_FRUSTRATION_LEVELS) {
        expect(FrustrationLevelSchema.parse(lvl)).toBe(lvl);
      }

      const trajectory = FrustrationTrajectorySchema.parse({
        currentScore: 82,
        previousScore: 45,
        velocityDelta: 37,
        level: FrustrationLevel.HIGH_ESCALATION_RISK,
        matchedSignals: ['GIAO_TRE_NHIEU_NGAY', 'YEU_CAU_GAP_QUAN_LY'],
        shouldBoostQueuePriority: true,
        deescalationToneHintVi: 'Đồng cảm ngay đầu câu, nhận trách nhiệm kiểm tra vận đơn khẩn.',
        apologyVoucherEligible: true,
        recommendedApologyVoucherVnd: 50_000,
        marginGuardPassed: true,
        evaluatedAt: '2026-12-22T10:10:00.000Z',
      });
      expect(trajectory.shouldBoostQueuePriority).toBe(true);

      expect(ALL_FRAUD_CLUSTER_RISK_LEVELS).toEqual(['NONE', 'WATCH', 'HIGH_CLUSTER_RISK']);
      for (const risk of ALL_FRAUD_CLUSTER_RISK_LEVELS) {
        expect(FraudClusterRiskLevelSchema.parse(risk)).toBe(risk);
      }

      const linkedNode = FraudLinkedSessionNodeSchema.parse({
        sessionId: 'sess-zalo-009',
        sessionCode: 'CHT-ZLO-009',
        sourcePlatform: OmnichannelPlatform.ZALO_OA,
        externalOrderSn: 'ZLO-20261220-019',
        linkSignalType: FraudLinkSignalType.BOTH_IMAGE_AND_IDENTITY,
        minPhashHammingDistance: 4,
        matchedLshBands: ['b0:a1', 'b1:b2', 'b2:c3', 'b3:d4'],
        sharedBlindHashCount: 1,
        createdAt: '2026-12-20T14:00:00.000Z',
      });

      const alert = FraudRingClusterAlertSchema.parse({
        sessionId: 'sess-shp-010',
        riskLevel: FraudClusterRiskLevel.HIGH_CLUSTER_RISK,
        distinctPlatformCount: 2,
        platformsInvolved: [OmnichannelPlatform.SHOPEE_SHOP, OmnichannelPlatform.ZALO_OA],
        linkedSessionCount: 1,
        linkedSessions: [linkedNode],
        reusedAttachmentCount: 1,
        sharedIdentityHashCount: 1,
        summaryVi:
          'Phát hiện ảnh biên lai trùng cấu trúc thị giác (Hamming = 4) và trùng chỉ mục mù STK xuyên sàn Shopee ↔ Zalo OA.',
        queryLatencyMs: 2.4,
        detectedAt: '2026-12-22T10:12:00.000Z',
      });
      expect(alert.hitlAdvisoryOnly).toBe(true);

      const dossier = SignedDisputeDossierSchema.parse({
        dossierId: 'dos-001',
        dossierCode: 'DOS-20261222-0001',
        sessionId: 'sess-shp-010',
        sessionCode: 'CHT-SHP-010',
        sourcePlatform: OmnichannelPlatform.SHOPEE_SHOP,
        orderCode: 'SHP-261222AB89CD',
        externalOrderSn: '261222AB89CD',
        orderStatus: 'DELIVERED',
        shipmentStatus: 'DELIVERED',
        trackingCode: 'GHN-VN-998811',
        transcriptEntries: [
          {
            seqNo: 1,
            senderType: 'USER',
            contentRedacted: 'Shop ơi hoàn tiền giúp em đơn SHP-261222AB89CD',
            integrityHash: '1'.repeat(64),
            prevIntegrityHash: null,
            createdAt: '2026-12-22T10:00:00.000Z',
          },
        ],
        attachmentEvidences: [
          {
            attachmentId: 'att-010',
            attachmentType: 'BANK_RECEIPT',
            phashHex: 'a1b2c3d4e5f60718',
            forensicsVerdict: 'FORGED_OR_REUSED_RECEIPT',
            exifSuspicious: true,
            createdAt: '2026-12-22T10:01:00.000Z',
          },
        ],
        fraudClusterAlert: alert,
        chainValid: true,
        chainHeadHash: '1'.repeat(64),
        payloadSha256: '2'.repeat(64),
        hmacSignatureHex: '3'.repeat(64),
        qrVerificationPayload: 'TV-DOSSIER|DOS-20261222-0001|3333333333333333',
        generatedByUserId: 'usr-super-admin-1',
        generatedAt: '2026-12-22T10:15:00.000Z',
      });
      expect(dossier.chainValid).toBe(true);

      const damageReport = DamageProofForensicsReportSchema.parse({
        whiteBalanceNormalized: true,
        matchedSkuCode: 'TV-SLK-DRESS-CRM-M',
        cielabChromaDeltaE: 4.2,
        skuMatchVerdict: DamageProofSkuMatchVerdict.ILLUMINATION_SHIFT_TOLERATED,
        localizedElaRatio: 1.35,
        elaAdvisoryFlag: DamageProofElaAdvisoryFlag.SOCIAL_RECOMPRESSION_TOLERATED,
        recommendedResolutionOptions: [
          {
            optionCode: DamageProofResolutionOptionType.KEEP_ITEM_VOUCHER,
            labelVi: 'Tặng Voucher 80.000₫ giữ sản phẩm (Tối ưu biên lãi gộp)',
            rationaleVi: 'Chi phí vận chuyển thu hồi 2 chiều cao hơn chi phí hỗ trợ khắc phục chỉ thừa.',
            voucherAmountVnd: 80_000,
            estimatedTwoWayShippingVnd: 60_000,
            isMarginOptimal: true,
          },
          {
            optionCode: DamageProofResolutionOptionType.EXCHANGE_1_TO_1_QUARANTINE,
            labelVi: 'Thu hồi đổi mới 1-1 & nhập kho lỗi QUARANTINE',
            rationaleVi: 'Áp dụng khi khách yêu cầu đổi sản phẩm mới nguyên vẹn.',
            quarantineDisposition: true,
            isMarginOptimal: false,
          },
        ],
      });
      expect(damageReport.hitlOnlyNoAutoReject).toBe(true);
      expect(damageReport.recommendedResolutionOptions).toHaveLength(2);
      expect(damageReport.recommendedResolutionOptions[0]?.hitlApprovalRequired).toBe(true);
    });
  });
});
