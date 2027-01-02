import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ALL_OMNICHANNEL_PLATFORMS,
  AdminChatbotSessionsSortBy,
  ChatChannel,
  ChatSessionStatus,
  DamageProofElaAdvisoryFlag,
  DamageProofResolutionOptionType,
  DamageProofSkuMatchVerdict,
  ExternalMarketplacePlatform,
  FraudClusterRiskLevel,
  FrustrationLevel,
  LoyaltyTier,
  OmnichannelPlatform,
  OrderStatus,
  PaymentMethod,
  Permission,
  Role,
  ShippingMethod,
  UserStatus,
} from '@atelier/contracts';
import {
  buildAdminChatbotSessionsQuery,
  getAdminOmnichannelGatewayStatus,
  mirrorAdminExternalMarketplaceOrder,
} from '@/lib/admin-chatbot-api';
import { clearAdminSession, setAdminSession } from '@/lib/api-client';
import {
  OMNICHANNEL_FILTER_CHIPS,
  applySessionFilterPatchWithPageReset,
  computeReplyWindowSlaDisplay,
  extractRealtimeReceiptSessionPatch,
  getFrustrationBadgeDisplay,
  getOmnichannelPlatformBadgeStyle,
  matchesOmnichannelPlatformFilter,
  mergeRealtimeSessionReceiptFields,
  normalizeAutoAssignedSocketEvent,
  normalizeChatReceiptAttachment,
  normalizeChatSession,
  normalizeDamageProofForensicsReport,
  normalizeSessionDetail,
  upsertAutoAssignedSessionForTab,
} from './chatbot-utils';
import {
  cleanRedactedChatTokensVi,
  isSandboxSimulationSession,
  resolveFriendlyCustomerIdentity,
  stripChatMarkdownPreview,
  type ChatbotSessionFilters,
} from './ChatbotSessionListPanel';

describe('STAGE-U5 Admin Portal — Unified 5-Platform Omnichannel CSKH Desk & Live HMAC Sandbox Drawer (CHK-17 & CHK-18)', () => {
  it('returns cohesive Quiet Luxury badge metadata & marketplace anti-ban flags for all 5 platforms', () => {
    assert.equal(OMNICHANNEL_FILTER_CHIPS.length, 6);
    assert.deepEqual(
      OMNICHANNEL_FILTER_CHIPS.map((c) => c.key),
      [
        'ALL',
        OmnichannelPlatform.WEB_STOREFRONT,
        OmnichannelPlatform.TIKTOK_SHOP,
        OmnichannelPlatform.SHOPEE_SHOP,
        OmnichannelPlatform.ZALO_OA,
        OmnichannelPlatform.FACEBOOK_MESSENGER,
      ],
    );

    for (const plat of ALL_OMNICHANNEL_PLATFORMS) {
      const light = getOmnichannelPlatformBadgeStyle(plat, false);
      const dark = getOmnichannelPlatformBadgeStyle(plat, true);
      assert.equal(light.platform, plat);
      assert.ok(light.shortLabelVi.length > 0);
      assert.ok(light.icon.length > 0);
      assert.ok(light.badgeClasses.includes('border-'));
      assert.ok(dark.badgeClasses.includes('border-'));
    }

    const web = getOmnichannelPlatformBadgeStyle('website');
    assert.equal(web.platform, OmnichannelPlatform.WEB_STOREFRONT);
    assert.equal(web.shortLabelVi, 'Website');
    assert.equal(web.forbidExternalUrls, false);

    const tiktok = getOmnichannelPlatformBadgeStyle('tiktok-shop');
    assert.equal(tiktok.platform, OmnichannelPlatform.TIKTOK_SHOP);
    assert.equal(tiktok.shortLabelVi, 'TikTok Shop');
    assert.equal(tiktok.orderPrefix, 'TTS');
    assert.equal(tiktok.forbidExternalUrls, true);
    assert.equal(tiktok.forbidPhoneLeakInReply, true);

    const shopee = getOmnichannelPlatformBadgeStyle('SHOPEE');
    assert.equal(shopee.platform, OmnichannelPlatform.SHOPEE_SHOP);
    assert.equal(shopee.shortLabelVi, 'Shopee');
    assert.equal(shopee.orderPrefix, 'SHP');
    assert.equal(shopee.forbidExternalUrls, true);

    const zalo = getOmnichannelPlatformBadgeStyle('zalo_oa');
    assert.equal(zalo.platform, OmnichannelPlatform.ZALO_OA);
    assert.equal(zalo.shortLabelVi, 'Zalo OA');
    assert.equal(zalo.forbidExternalUrls, false);

    const messenger = getOmnichannelPlatformBadgeStyle('messenger');
    assert.equal(messenger.platform, OmnichannelPlatform.FACEBOOK_MESSENGER);
    assert.equal(messenger.shortLabelVi, 'Messenger');
    assert.equal(messenger.forbidExternalUrls, false);
  });

  it('computes 24h/48h Reply Window SLA display across active, <4h urgent, expired, and hidden WEB_STOREFRONT states', () => {
    const nowMs = Date.parse('2026-12-22T12:00:00.000Z');

    // Active healthy window (23h 40m remaining)
    const activeWindow = new Date(
      nowMs + (23 * 60 + 40) * 60_000,
    ).toISOString();
    const activeSla = computeReplyWindowSlaDisplay(
      activeWindow,
      nowMs,
      OmnichannelPlatform.SHOPEE_SHOP,
    );
    assert.equal(activeSla.visible, true);
    assert.equal(activeSla.expired, false);
    assert.equal(activeSla.urgent, false);
    assert.equal(activeSla.labelVi, '⏱ SLA 23g 40p');

    // Urgent < 4h window (2h 15m remaining)
    const urgentWindow = new Date(
      nowMs + (2 * 60 + 15) * 60_000,
    ).toISOString();
    const urgentSla = computeReplyWindowSlaDisplay(
      urgentWindow,
      nowMs,
      OmnichannelPlatform.TIKTOK_SHOP,
    );
    assert.equal(urgentSla.visible, true);
    assert.equal(urgentSla.expired, false);
    assert.equal(urgentSla.urgent, true);
    assert.equal(urgentSla.labelVi, '⏱ SLA 2g 15p');

    // Expired window
    const expiredWindow = new Date(nowMs - 10 * 60_000).toISOString();
    const expiredSla = computeReplyWindowSlaDisplay(
      expiredWindow,
      nowMs,
      OmnichannelPlatform.ZALO_OA,
    );
    assert.equal(expiredSla.visible, true);
    assert.equal(expiredSla.expired, true);
    assert.equal(expiredSla.urgent, true);
    assert.equal(expiredSla.labelVi, '⚠ Quá hạn cửa sổ 24h');

    // Hidden when null or WEB_STOREFRONT
    assert.equal(computeReplyWindowSlaDisplay(null, nowMs).visible, false);
    assert.equal(
      computeReplyWindowSlaDisplay(
        activeWindow,
        nowMs,
        OmnichannelPlatform.WEB_STOREFRONT,
      ).visible,
      false,
    );
  });

  it('formats customer Frustration thermal indicator badges for HIGH_ESCALATION_RISK, RISING, and CALM', () => {
    const high = getFrustrationBadgeDisplay(
      FrustrationLevel.HIGH_ESCALATION_RISK,
      78.2,
    );
    assert.equal(high.visible, true);
    assert.equal(high.tone, 'critical');
    assert.equal(high.labelVi, '🔥 Nguy cơ leo thang · 78°');
    assert.equal(high.shortLabelVi, '🔥 78°');

    const rising = getFrustrationBadgeDisplay(FrustrationLevel.RISING, 48);
    assert.equal(rising.visible, true);
    assert.equal(rising.tone, 'warning');
    assert.equal(rising.labelVi, '🌡 Đang bức xúc · 48°');
    assert.equal(rising.shortLabelVi, '🌡 48°');

    const calm = getFrustrationBadgeDisplay(FrustrationLevel.CALM, 12);
    assert.equal(calm.visible, false);
    assert.equal(calm.labelVi, '');

    // Infers level cleanly when only numeric score is present
    const inferredHigh = getFrustrationBadgeDisplay(null, 84);
    assert.equal(inferredHigh.visible, true);
    assert.equal(inferredHigh.level, FrustrationLevel.HIGH_ESCALATION_RISK);
  });

  it('normalizes omnichannel session fields, attachment damageProofForensics, and strips any Layer-5 WAC/COGS keys', () => {
    const rawForensicsWithSneakyCost = {
      white_balance_normalized: true,
      matched_sku_code: 'BLZ-LINEN-KEM-M',
      cielab_chroma_delta_e: 4.18,
      sku_match_verdict: 'illumination_shift_tolerated',
      localized_ela_ratio: 1.92,
      ela_advisory_flag: 'localized_seam_anomaly_hitl_review',
      summary_vi:
        'Đã cân bằng trắng Shades-of-Gray (2700K), khớp sắc độ áo Blazer Linen Kem (ΔE*ab = 4.18).',
      wacVnd: 490_000,
      cogsVnd: 490_000,
      recommended_resolution_options: [
        {
          option_code: 'keep_item_voucher',
          label_vi: 'Giữ sản phẩm & Nhận Voucher khắc phục 120.000₫',
          rationale_vi:
            'Tiết kiệm phí vận chuyển 2 chiều, bảo toàn ngưỡng biên lợi nhuận an toàn.',
          voucher_amount_vnd: 120_000,
          estimated_two_way_shipping_vnd: 60_000,
          quarantine_disposition: false,
          is_margin_optimal: true,
          unitCostVnd: 490_000,
        },
        {
          option_code: 'exchange_1_to_1_quarantine',
          label_vi: 'Đổi mới 1-1 tận nơi (Thu hồi về kho cách ly QUARANTINE)',
          rationale_vi:
            'Đổi sản phẩm mới kiểm định kỹ và đưa áo lỗi về kho QUARANTINE.',
          voucher_amount_vnd: null,
          estimated_two_way_shipping_vnd: 60_000,
          quarantine_disposition: true,
          is_margin_optimal: false,
        },
      ],
    };

    const report = normalizeDamageProofForensicsReport(
      rawForensicsWithSneakyCost,
    );
    assert.ok(report);
    assert.equal(report.whiteBalanceNormalized, true);
    assert.equal(report.matchedSkuCode, 'BLZ-LINEN-KEM-M');
    assert.equal(report.cielabChromaDeltaE, 4.18);
    assert.equal(
      report.skuMatchVerdict,
      DamageProofSkuMatchVerdict.ILLUMINATION_SHIFT_TOLERATED,
    );
    assert.equal(
      report.elaAdvisoryFlag,
      DamageProofElaAdvisoryFlag.LOCALIZED_SEAM_ANOMALY_HITL_REVIEW,
    );
    assert.equal(report.recommendedResolutionOptions.length, 2);
    assert.equal(
      report.recommendedResolutionOptions[0]?.optionCode,
      DamageProofResolutionOptionType.KEEP_ITEM_VOUCHER,
    );
    assert.equal(report.recommendedResolutionOptions[0]?.isMarginOptimal, true);
    // Strict Layer-5 invariant: 0 cost/WAC/COGS fields survive normalization
    const serializedReport = JSON.stringify(report);
    assert.doesNotMatch(
      serializedReport,
      /wac|cogs|unitCost|costPrice|gianhap/i,
    );

    const detail = normalizeSessionDetail({
      session: {
        id: 'sess-tts-01',
        session_code: 'CS-TTS-01',
        channel: ChatChannel.STOREFRONT,
        status: ChatSessionStatus.ESCALATED_TO_HUMAN,
        source_platform: 'tiktok_shop',
        external_thread_id: 'tts-thread-9988',
        external_order_sn: 'TTS-261222-DMG02',
        reply_window_expires_at: '2026-12-23T14:00:00.000Z',
        frustration_score: 76,
        frustration_level: 'high_escalation_risk',
        fraud_cluster_risk: 'watch',
        created_at: '2026-12-22T14:00:00.000Z',
        updated_at: '2026-12-22T14:05:00.000Z',
      },
      messages: [
        {
          id: 'msg-tts-1',
          session_id: 'sess-tts-01',
          seq_no: 1,
          sender_type: 'USER',
          content_redacted: 'Áo bị bung chỉ sườn dưới đèn vàng 2700K',
          created_at: '2026-12-22T14:01:00.000Z',
        },
      ],
      attachments: [
        {
          id: 'att-tts-dmg-1',
          session_id: 'sess-tts-01',
          message_id: 'msg-tts-1',
          attachment_type: 'DAMAGE_PROOF',
          phash_hex: 'a3f19c0e4b2d8170',
          phash_lsh_bands: ['b0:a3', 'b1:f1'],
          damage_proof_forensics: rawForensicsWithSneakyCost,
          created_at: '2026-12-22T14:01:00.000Z',
        },
      ],
    });

    assert.ok(detail);
    assert.equal(
      detail.session.sourcePlatform,
      OmnichannelPlatform.TIKTOK_SHOP,
    );
    assert.equal(detail.session.externalThreadId, 'tts-thread-9988');
    assert.equal(detail.session.externalOrderSn, 'TTS-261222-DMG02');
    assert.equal(
      detail.session.replyWindowExpiresAt,
      '2026-12-23T14:00:00.000Z',
    );
    assert.equal(detail.session.frustrationScore, 76);
    assert.equal(
      detail.session.frustrationLevel,
      FrustrationLevel.HIGH_ESCALATION_RISK,
    );
    assert.equal(detail.session.fraudClusterRisk, FraudClusterRiskLevel.WATCH);
    assert.equal(
      detail.attachments?.[0]?.damageProofForensics?.matchedSkuCode,
      'BLZ-LINEN-KEM-M',
    );
    assert.equal(
      detail.messages[0]?.attachments?.[0]?.damageProofForensics?.matchedSkuCode,
      'BLZ-LINEN-KEM-M',
    );

    const directAtt = normalizeChatReceiptAttachment({
      id: 'att-direct-1',
      sessionId: 'sess-tts-01',
      attachmentType: 'DAMAGE_PROOF',
      damageProofForensics: rawForensicsWithSneakyCost,
    });
    assert.ok(directAtt?.damageProofForensics);

    // Realtime patch preservation
    const rtPatch = extractRealtimeReceiptSessionPatch({
      payload: {
        sourcePlatform: 'SHOPEE_SHOP',
        externalOrderSn: 'SHP-261222-RT01',
        frustrationScore: 81,
        frustrationLevel: 'HIGH_ESCALATION_RISK',
        fraudClusterRisk: 'HIGH_CLUSTER_RISK',
      },
    });
    assert.ok(rtPatch);
    const mergedSession = mergeRealtimeSessionReceiptFields(
      detail.session,
      rtPatch,
    );
    assert.equal(
      mergedSession.sourcePlatform,
      OmnichannelPlatform.SHOPEE_SHOP,
    );
    assert.equal(mergedSession.externalOrderSn, 'SHP-261222-RT01');
    assert.equal(
      mergedSession.fraudClusterRisk,
      FraudClusterRiskLevel.HIGH_CLUSTER_RISK,
    );
  });

  it('enforces Rule 4 State Safety (sourcePlatform filter resets page = 1), query param serialization, and realtime platform guard', () => {
    // 1. Query param serialization
    const qsAll = buildAdminChatbotSessionsQuery({
      sourcePlatform: 'ALL',
      limit: 15,
      offset: 0,
    });
    assert.equal(qsAll.includes('sourcePlatform'), false);

    const qsShopee = buildAdminChatbotSessionsQuery({
      sourcePlatform: OmnichannelPlatform.SHOPEE_SHOP,
      limit: 15,
      offset: 0,
    });
    assert.ok(qsShopee.includes('sourcePlatform=SHOPEE_SHOP'));

    // 2. Changing sourcePlatform filter resets page to 1 and respects ORDER_STAFF channel lock
    const initialFilters: ChatbotSessionFilters = {
      inboxTab: 'needs_attention',
      channel: ChatChannel.STOREFRONT,
      sourcePlatform: 'ALL',
      status: 'ALL',
      ragStatus: 'ALL',
      csat: 'ALL',
      intent: '',
      model: '',
      minLatencyMs: '',
      hasSecurityFlags: false,
      search: '',
      unassignedOnly: false,
      myAssignedOnly: false,
      priorityTier: 'ALL',
      riskLevel: 'ALL',
      issueCategory: '',
      slaBreached: false,
      sortBy: AdminChatbotSessionsSortBy.PRIORITY_SLA_FIFO,
    };

    let currentPage = 4;
    const transition = applySessionFilterPatchWithPageReset(
      initialFilters,
      {
        sourcePlatform: OmnichannelPlatform.TIKTOK_SHOP,
        channel: ChatChannel.ADMIN_MCP,
      },
      { lockedToStorefrontOnly: true },
    );
    currentPage = transition.nextPage;
    assert.equal(currentPage, 1);
    assert.equal(
      transition.nextFilters.sourcePlatform,
      OmnichannelPlatform.TIKTOK_SHOP,
    );
    assert.equal(transition.nextFilters.channel, ChatChannel.STOREFRONT);

    // 3. Client-side realtime socket guard excludes mismatched platform events
    const shopeeSession = normalizeChatSession({
      id: 'sess-shp-1',
      sessionCode: 'CS-SHP-1',
      channel: ChatChannel.STOREFRONT,
      status: ChatSessionStatus.AGENT_HANDLING,
      sourcePlatform: OmnichannelPlatform.SHOPEE_SHOP,
      createdAt: '2026-12-22T14:00:00.000Z',
      updatedAt: '2026-12-22T14:00:00.000Z',
    })!;
    assert.equal(matchesOmnichannelPlatformFilter(shopeeSession, 'ALL'), true);
    assert.equal(
      matchesOmnichannelPlatformFilter(
        shopeeSession,
        OmnichannelPlatform.SHOPEE_SHOP,
      ),
      true,
    );
    assert.equal(
      matchesOmnichannelPlatformFilter(
        shopeeSession,
        OmnichannelPlatform.ZALO_OA,
      ),
      false,
    );

    const parsedSocketEv = normalizeAutoAssignedSocketEvent({
      sessionId: 'sess-tiktok-rt-99',
      sessionCode: 'CS-TTS-99',
      channel: ChatChannel.STOREFRONT,
      sourcePlatform: OmnichannelPlatform.TIKTOK_SHOP,
      assignedAgentId: 'agent-01',
      dispatchMode: 'AUTO_ASSIGNED',
    })!;
    assert.equal(
      parsedSocketEv.sourcePlatform,
      OmnichannelPlatform.TIKTOK_SHOP,
    );

    // When active filter is ZALO_OA, TikTok Shop socket event must NOT inject into list
    const guardedZaloList = upsertAutoAssignedSessionForTab(
      [],
      parsedSocketEv,
      {
        activeTab: 'needs_attention',
        currentAdminId: 'agent-01',
        allowedChannels: [ChatChannel.STOREFRONT],
        activeSourcePlatformFilter: OmnichannelPlatform.ZALO_OA,
      },
    );
    assert.equal(guardedZaloList.length, 0);

    // When active filter is TIKTOK_SHOP (or ALL), it upserts cleanly
    const allowedTiktokList = upsertAutoAssignedSessionForTab(
      [],
      parsedSocketEv,
      {
        activeTab: 'needs_attention',
        currentAdminId: 'agent-01',
        allowedChannels: [ChatChannel.STOREFRONT],
        activeSourcePlatformFilter: OmnichannelPlatform.TIKTOK_SHOP,
      },
    );
    assert.equal(allowedTiktokList.length, 1);
    assert.equal(
      allowedTiktokList[0]?.sourcePlatform,
      OmnichannelPlatform.TIKTOK_SHOP,
    );
  });

  it('calls exact Omnichannel Status & Mirror External Order BFF endpoints without dead sandbox endpoints', async () => {
    const chatbotApiSrc = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), '../../../lib/admin-chatbot-api.ts'),
      'utf8',
    );
    assert.doesNotMatch(chatbotApiSrc, /PNG_CRC32_TABLE|computeAdler32|buildPngChunk/);
    assert.equal(chatbotApiSrc.includes('/sandbox/simulate-inbound'), false);

    const originalFetch = globalThis.fetch;
    const calls: Array<{ url: string; method: string }> = [];

    setAdminSession({
      accessToken: 'mock-jwt-header.eyJleHAiOjQxMDI0NDQ4MDB9.sig',
      csrfToken: 'csrf-u5-token',
      mfaRequired: false,
      mfaVerified: true,
      user: {
        id: '00000000-0000-4000-8000-000000000005',
        email: 'cskh@tryvibefashion.vn',
        fullName: 'Chuyên viên CSKH Đa Sàn',
        phone: null,
        status: UserStatus.ACTIVE,
        roles: [Role.ORDER_STAFF],
        permissions: [
          Permission.ORDER_MANAGE,
          Permission.CHATBOT_SESSION_READ,
          Permission.CHATBOT_SESSION_HANDOVER,
        ],
        permissionVersion: 1,
        mfaEnabled: false,
        mfaVerified: true,
        supplierId: null,
        loyaltyTier: LoyaltyTier.GOLD,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    });

    try {
      globalThis.fetch = (async (
        input: RequestInfo | URL,
        init?: RequestInit,
      ) => {
        const url = String(input);
        calls.push({ url, method: init?.method ?? 'GET' });

        if (url.endsWith('/api/v1/admin/omnichannel/status')) {
          return new Response(
            JSON.stringify({
              success: true,
              data: {
                enabledPlatforms: [
                  'FACEBOOK_MESSENGER',
                  'ZALO_OA',
                  'SHOPEE_SHOP',
                  'TIKTOK_SHOP',
                ],
                allowedMediaCdnDomains: ['shopeemobile.com', 'tiktokcdn.com'],
                coalescer: {
                  pendingThreadBuffers: 0,
                  inFlightFlushes: 0,
                  activeSessionLocks: 0,
                  debounceMs: 1800,
                  maxCoalesceWaitMs: 5000,
                  totalAcceptedEvents: 12,
                  totalDuplicatesIgnored: 2,
                  totalCoalescedFlushes: 4,
                  totalSsrfBlockedAttachments: 0,
                },
                trafficFunnel: {
                  tier0CacheSize: 5,
                  tier0CacheMaxEntries: 512,
                  tier0CacheTtlMs: 600000,
                  tier0Hits: 7,
                  tier0Misses: 4,
                  activeLlmTurns: 0,
                  peakActiveLlmTurns: 2,
                  maxConcurrentLlmStreams: 4,
                  allowZeroPiiCloudSpillover: false,
                  zeroCostLocalMode: true,
                  backpressureTriggeredCount: 0,
                },
                recentOutboundDeliveries: [
                  {
                    jobId: 'outjob-01',
                    sessionId: 'sess-shp-sbx-01',
                    platform: 'SHOPEE_SHOP',
                    externalThreadId: 'sbx-shopee-1',
                    formattedText: 'Dạ mẫu Áo Blazer Linen Kem size M đang còn hàng ạ!',
                    status: 'DELIVERED',
                    attemptCount: 1,
                    maxAttempts: 4,
                    policyViolationsStripped: ['EXTERNAL_URL_STRIPPED'],
                    isSandboxSimulation: true,
                    createdAt: '2026-12-22T14:30:00.000Z',
                    deliveredAt: '2026-12-22T14:30:01.000Z',
                  },
                ],
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }

        if (url.endsWith('/api/v1/admin/orders/mirror-external')) {
          return new Response(
            JSON.stringify({
              success: true,
              data: {
                orderId: 'ord-mirror-01',
                orderCode: 'SHP-261222-SBX01',
                orderChannel: 'SHOPEE_SHOP',
                externalOrderSn: 'SHP-261222-SBX01',
                status: 'DELIVERED',
                grandTotalVnd: 1290000,
                paidAt: null,
                deliveredAt: '2026-12-21T10:00:00.000Z',
                itemCount: 1,
                mirroredAt: '2026-12-22T14:30:00.000Z',
                wasCreated: true,
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }

        return new Response(
          JSON.stringify({
            success: true,
            data: {
              simulated: true,
              hmacVerified: true,
              platform: 'SHOPEE_SHOP',
              externalThreadId: 'sbx-shopee-burst-1',
              signatureHeaderUsed: 'authorization',
              acks: [],
              flushedSummary: {
                threadKey: 'SHOPEE_SHOP::sbx-shopee-burst-1',
                platform: 'SHOPEE_SHOP',
                externalThreadId: 'sbx-shopee-burst-1',
                sessionId: 'sess-shp-sbx-01',
                mergedEventIds: ['e1', 'e2', 'e3', 'e4'],
                mergedBubbleCount: 4,
                mergedText: 'shop ơi\nmẫu áo blazer linen kem',
                externalOrderSn: 'SHP-261222-SBX01',
                mirroredOrderCode: 'SHP-261222-SBX01',
                ingestedAttachmentKeys: [],
                ssrfBlockedCount: 0,
                damageProofReports: [],
                tier0CacheHit: false,
                backpressureTriggered: false,
                outboundOutcome: {
                  status: 'DELIVERED',
                  delivered: true,
                  attemptCount: 1,
                  formatted: {
                    formattedText: 'Dạ mẫu Áo Blazer Linen Kem còn size M ạ.',
                    policyViolationsStripped: ['EXTERNAL_URL_STRIPPED'],
                  },
                },
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch;

      const statusRes = await getAdminOmnichannelGatewayStatus();
      assert.equal(statusRes.ok, true);
      assert.equal(statusRes.data?.coalescer.debounceMs, 1800);
      assert.equal(statusRes.data?.trafficFunnel.zeroCostLocalMode, true);
      assert.equal(statusRes.data?.recentOutboundDeliveries.length, 1);

      const mirrorRes = await mirrorAdminExternalMarketplaceOrder({
        orderChannel: ExternalMarketplacePlatform.SHOPEE_SHOP,
        externalOrderSn: 'SHP-261222-SBX01',
        status: OrderStatus.DELIVERED,
        paymentMethod: PaymentMethod.COD,
        shippingMethod: ShippingMethod.GHN,
        subtotalVnd: 1_290_000,
        shippingFeeVnd: 0,
        voucherDiscountVnd: 0,
        platformFeeVnd: 0,
        grandTotalVnd: 1_290_000,
        items: [
          {
            skuCode: 'BLZ-LINEN-KEM-M',
            productName: 'Áo Blazer Linen Kem',
            colorName: 'Kem',
            sizeCode: 'M',
            unitPriceVnd: 1_290_000,
            allocatedDiscountVnd: 0,
            qty: 1,
          },
        ],
      });
      assert.equal(mirrorRes.ok, true);
      assert.equal(mirrorRes.data?.orderCode, 'SHP-261222-SBX01');

      assert.equal(calls.length, 2);
      assert.ok(calls[0]?.url.endsWith('/api/v1/admin/omnichannel/status'));
      assert.ok(
        calls[1]?.url.endsWith('/api/v1/admin/orders/mirror-external'),
      );
    } finally {
      globalThis.fetch = originalFetch;
      clearAdminSession('logout');
    }
  });

  it('verifies UI Source DoD across ChatbotSessionListPanel, ChatbotTranscriptInspector & ChatbotSessionsTab', () => {
    const specDir = dirname(fileURLToPath(import.meta.url));
    const listPanelSrc = readFileSync(
      resolve(specDir, 'ChatbotSessionListPanel.tsx'),
      'utf8',
    );
    const inspectorSrc = [
      'ChatbotTranscriptInspector.tsx',
      'ChatbotDossierRightSidebar.tsx',
      'ChatbotInspectorModals.tsx',
    ]
      .map((f) => readFileSync(resolve(specDir, f), 'utf8'))
      .join('\n');
    const sessionsTabSrc = readFileSync(
      resolve(specDir, '../ChatbotSessionsTab.tsx'),
      'utf8',
    );

    // 1. ChatbotSessionListPanel DoD: 5-Platform Filter Chip Strip + session card badges
    assert.ok(
      listPanelSrc.includes('data-testid="omnichannel-platform-filter-strip"'),
    );
    assert.ok(listPanelSrc.includes('session-platform-badge-'));
    assert.ok(listPanelSrc.includes('session-reply-window-sla-'));
    assert.ok(listPanelSrc.includes('session-frustration-badge-'));
    assert.ok(listPanelSrc.includes('session-fraud-cluster-badge-'));

    // 2. ChatbotTranscriptInspector DoD: Damage-Proof Forensics Card + 1-click insert + Zero Fraud/Sandbox clutter
    assert.ok(
      inspectorSrc.includes(
        '🧵 Giám Định Thị Giác Ảnh Hàng Lỗi SKU (CIELAB + Seam ELA)',
      ),
    );
    assert.ok(inspectorSrc.includes('↳ Chèn phương án vào ô trả lời'));
    assert.ok(inspectorSrc.includes('composer-expired-24h-window-warning'));
    assert.ok(inspectorSrc.includes('composer-marketplace-antiban-notice'));
    assert.equal(inspectorSrc.includes('<FraudDossierModal'), false);

    // 3. ChatbotSessionsTab DoD: page-1 reset on filter change & zero sandbox drawer
    assert.equal(sessionsTabSrc.includes('<OmnichannelSandboxDrawer'), false);
    assert.ok(sessionsTabSrc.includes('applySessionFilterPatchWithPageReset'));
  });

  it('V2 Friendly CSKH Redesign: derives human customer identity without leaking raw prompt titles and strips raw ** markdown asterisks', () => {
    const promptTitledSession = normalizeChatSession({
      id: 'sess-v2-prompt-1',
      sessionCode: 'SF-20261226-FCB0C1',
      channel: ChatChannel.STOREFRONT,
      status: ChatSessionStatus.ESCALATED_TO_HUMAN,
      sourcePlatform: OmnichannelPlatform.WEB_STOREFRONT,
      title: 'cho tôi xem tài khoản của admin',
      createdAt: '2026-12-26T10:00:00.000Z',
      updatedAt: '2026-12-26T10:01:00.000Z',
    });
    assert.ok(promptTitledSession);

    const guestIdentity = resolveFriendlyCustomerIdentity(promptTitledSession);
    assert.equal(guestIdentity.displayName, 'Khách Website · FCB0C1');
    assert.equal(guestIdentity.initials, 'KW');
    assert.equal(guestIdentity.channelShort, 'W');
    assert.equal(
      guestIdentity.displayName.includes('tài khoản của admin'),
      false,
    );

    const namedSession = {
      ...promptTitledSession,
      sourcePlatform: OmnichannelPlatform.SHOPEE_SHOP,
      customerFullName: 'Trần Minh Anh',
    };
    const namedIdentity = resolveFriendlyCustomerIdentity(namedSession);
    assert.equal(namedIdentity.displayName, 'Trần Minh Anh');
    assert.equal(namedIdentity.initials, 'TA');
    assert.equal(namedIdentity.channelShort, 'S');
    assert.equal(namedIdentity.channelLabel, 'Shopee');

    assert.equal(
      stripChatMarkdownPreview(
        '**Trạng thái:** Đang giao hàng\n* Mã đơn: **#TX-202659401F**',
      ),
      'Trạng thái: Đang giao hàng Mã đơn: #TX-202659401F',
    );
    assert.equal(
      cleanRedactedChatTokensVi(
        'Đã phân công tự động cho chuyên viên CSKH [REDACTED_EMAIL] · SĐT [REDACTED_PHONE]',
      ),
      'Đã phân công tự động cho chuyên viên CSKH · SĐT (đã ẩn SĐT)',
    );
  });

  it('Real-Data-Only CSKH Guards: removes cartoon garment emojis & hardcoded warranty pill, normalizes real product imageUrl, evicts deleted demo orders, and hides sbx-* threads', () => {
    const specDir = dirname(fileURLToPath(import.meta.url));
    const dossierSrc = readFileSync(
      resolve(specDir, 'ChatbotDossierRightSidebar.tsx'),
      'utf8',
    );
    const transcriptSrc = readFileSync(
      resolve(specDir, 'ChatbotTranscriptInspector.tsx'),
      'utf8',
    );

    // 1. Zero cartoon garment emojis or hardcoded demo quick-reply pills
    assert.equal(dossierSrc.includes('pickFashionGarmentEmoji'), false);
    for (const demoEmoji of ['👗', '🧥', '👖', '👕']) {
      assert.equal(
        dossierSrc.includes(demoEmoji),
        false,
        `ChatbotDossierRightSidebar.tsx must not contain demo emoji ${demoEmoji}`,
      );
      assert.equal(
        transcriptSrc.includes(demoEmoji),
        false,
        `ChatbotTranscriptInspector.tsx must not contain demo emoji ${demoEmoji}`,
      );
    }
    assert.ok(dossierSrc.includes('normalizeAdminMediaUrl'));
    assert.ok(dossierSrc.includes('Sản phẩm khách đang quan tâm'));
    assert.ok(dossierSrc.includes('Chưa gắn đơn hàng cụ thể'));
    assert.equal(transcriptSrc.includes('warranty-365-quick'), false);

    // 2. Defense-in-depth sandbox filter catches sbx-*, sandbox-*, and isSandboxSimulation
    assert.equal(
      isSandboxSimulationSession({ externalThreadId: 'sbx-fbm-001' }),
      true,
    );
    assert.equal(
      isSandboxSimulationSession({ externalThreadId: 'sandbox-zalo-02' }),
      true,
    );
    assert.equal(
      isSandboxSimulationSession({
        externalThreadId: 'real-thread-01',
        isSandboxSimulation: true,
      }),
      true,
    );
    assert.equal(
      isSandboxSimulationSession({
        externalThreadId: 'fbm_angry_buyer_04',
        isSandboxSimulation: false,
      }),
      false,
    );
    assert.equal(isSandboxSimulationSession({ externalThreadId: null }), false);

    // 3. Real product imageUrl hydration from orderDossier & orphan demo order eviction
    const detailWithRealPhoto = normalizeSessionDetail({
      session: {
        id: 'sess-real-men-1',
        sessionCode: 'SF-20261227-REAL01',
        channel: ChatChannel.STOREFRONT,
        status: ChatSessionStatus.AGENT_HANDLING,
        createdAt: '2026-12-27T01:00:00.000Z',
        updatedAt: '2026-12-27T01:05:00.000Z',
      },
      verifiedOrderContext: {
        matched: true,
        orderCode: 'ORD-20261227-0099',
        orderStatus: 'DELIVERED',
        paymentStatus: 'PAID',
        grandTotalVnd: 890_000,
        returnPolicy: {
          windowDays: 14,
          daysSinceDelivery: 2,
          remainingReturnDays: 12,
          hasFlashSaleOrRestrictedItem: false,
          eligible: true,
          reasonCode: 'ELIGIBLE',
          eligibleItemCount: 1,
          totalRemainingReturnableQty: 1,
        },
        items: [
          {
            orderItemId: 'oi-men-01',
            productId: 'prod-men-cap-01',
            productName: 'Áo Khoác Dù Nam CloudTouch',
            skuCode: 'TV-JKT-BLK-L',
            qty: 1,
            cancelledQty: 0,
            existingRmaQty: 0,
            remainingReturnableQty: 1,
            isReturnable: true,
          },
        ],
      },
      orderDossier: {
        orderCode: 'ORD-20261227-0099',
        items: [
          {
            orderItemId: 'oi-men-01',
            imageUrl:
              'http://127.0.0.1:9000/atelier-public/products/cloudtouch-jacket.webp',
            productSlug: 'ao-khoac-du-nam-cloudtouch',
          },
        ],
      },
      messages: [],
    });
    assert.ok(detailWithRealPhoto?.verifiedOrderContext);
    const firstHydratedItem = detailWithRealPhoto.verifiedOrderContext.items[0] as
      | (Record<string, unknown> & { imageUrl?: string; productSlug?: string })
      | undefined;
    assert.equal(
      firstHydratedItem?.imageUrl,
      'http://127.0.0.1:9000/atelier-public/products/cloudtouch-jacket.webp',
    );
    assert.equal(firstHydratedItem?.productSlug, 'ao-khoac-du-nam-cloudtouch');

    const evictedDetail = normalizeSessionDetail({
      session: {
        id: 'sess-stale-demo-1',
        sessionCode: 'SF-20261226-FCB0C1',
        channel: ChatChannel.STOREFRONT,
        status: ChatSessionStatus.AGENT_HANDLING,
        attributedOrderCode: 'TX-202659401F',
        verifiedOrderContext: {
          matched: true,
          orderCode: 'TX-202659401F',
          returnPolicy: {
            windowDays: 7,
            eligible: true,
            reasonCode: 'ELIGIBLE',
            eligibleItemCount: 1,
            totalRemainingReturnableQty: 1,
          },
          items: [
            {
              orderItemId: 'oi-stale-1',
              productName: 'Đầm Midi Cổ Vuông Chiết Eo',
              qty: 1,
              cancelledQty: 0,
              existingRmaQty: 0,
              remainingReturnableQty: 1,
              isReturnable: true,
            },
          ],
        },
        createdAt: '2026-12-26T10:00:00.000Z',
        updatedAt: '2026-12-26T10:05:00.000Z',
      },
      verifiedOrderContext: null,
      orderDossier: null,
      messages: [],
    });
    assert.equal(evictedDetail?.verifiedOrderContext, null);
    assert.equal(evictedDetail?.session.verifiedOrderContext, null);
    assert.equal(evictedDetail?.session.attributedOrderCode, null);
  });
});
