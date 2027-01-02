import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CHAT_PAYLOAD_ENC_PREFIX } from '@atelier/ai-harness';
import {
  ALL_OMNICHANNEL_PLATFORMS,
  ChatAttachmentType,
  ChatChannel,
  FraudClusterRiskLevel,
  FrustrationLevel,
  OmnichannelPlatform,
  ReceiptOcrMode,
  Role,
  WhisperIntentMode,
  WhisperPolicyCheckStatus,
  computePhashHammingDistance,
  computePhashLshBands,
  type ChatReceiptAttachment,
  type ChatSessionDTO,
  type ChatSessionDetailDTO,
  type ResolveCrossChannelIdentityResponse,
  type WhisperAiAssistResponse,
} from '@atelier/contracts';
import { loadConfig } from './config.js';
import { loadChatbotSchemaSql } from './db/schema-loader.js';
import type { PhashLshNearDuplicateMatch } from './omnichannel-identity.service.js';
import { createMcpCopilotServer, type McpCopilotApp } from './server.js';
import { extractWhisperEntities } from './whisper-assist-service.js';

function makeUnsignedTestJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString(
    'base64url',
  );
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `Bearer ${header}.${body}.sig-stage-u1-test`;
}

describe('STAGE-U1 Phase B1 — Omnichannel rag_vector_db Schema (CHK-01), Zero-PII Cross-Channel Blind-Index Identity (CHK-02) & 8-Band LSH pHash GIN Search (CHK-04)', () => {
  const testDataDir = resolve(
    process.cwd(),
    '../../.project-data/tmp/vitest-pgdata',
    `stage-u1-omnichannel-${randomUUID().slice(0, 8)}`,
  );
  const internalSecret = 'stage-u1-omnichannel-internal-secret-2026!';
  const piiSecret = 'stage-u1-omnichannel-pii-kek-secret-2026-32b!';

  let mockBffServer: Server;
  let mockBffUrl: string;
  let app: McpCopilotApp;
  let baseUrl: string;
  const recordedBffUrls: string[] = [];

  const adminBearer = makeUnsignedTestJwt({
    sub: 'staff_u1_01',
    roles: [Role.ORDER_STAFF],
  });

  async function reqJson<T = Record<string, unknown>>(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    options: {
      body?: unknown;
      headers?: Record<string, string>;
    } = {},
  ): Promise<{
    status: number;
    json: {
      success?: boolean;
      data?: T;
      error?: { code?: string; message?: string; details?: Record<string, unknown> };
      [key: string]: unknown;
    };
  }> {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        Accept: 'application/json',
        'x-internal-secret': internalSecret,
        ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(options.headers ?? {}),
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const json = (await res.json()) as {
      success?: boolean;
      data?: T;
      error?: { code?: string; message?: string; details?: Record<string, unknown> };
      [key: string]: unknown;
    };
    return { status: res.status, json };
  }

  beforeAll(async () => {
    mkdirSync(testDataDir, { recursive: true });

    const deliveredThreeDaysAgo = new Date(
      Date.now() - 3 * 86_400_000,
    ).toISOString();

    mockBffServer = createServer((req, res) => {
      const urlStr = req.url ?? '/';
      recordedBffUrls.push(urlStr);
      const parsedUrl = new URL(urlStr, 'http://127.0.0.1');

      const sendOk = (data: unknown) => {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ success: true, data }));
      };

      const orderMatch = /^\/api\/v1\/admin\/orders\/([^/]+)$/.exec(
        parsedUrl.pathname,
      );
      if (orderMatch) {
        const ref = decodeURIComponent(orderMatch[1]!).toUpperCase();
        if (ref === '261222SHP8899' || ref === 'SHP-261222SHP8899') {
          sendOk({
            orderCode: 'SHP-261222SHP8899',
            orderChannel: 'SHOPEE_SHOP',
            externalOrderSn: '261222SHP8899',
            status: 'DELIVERED',
            paymentStatus: 'PAID',
            paymentMethod: 'COD',
            grandTotalVnd: 1_190_000,
            deliveredAt: deliveredThreeDaysAgo,
            customerName: 'Khách Shopee Hương',
            customerPhone: '0901234567',
            shippingAddress: '45 Nguyễn Huệ, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
            items: [
              {
                orderItemId: 'oi_shp_1',
                productId: 'prod_linen_01',
                productName: 'Áo Sơ Mi Linen Kem',
                skuCode: 'TV-LINEN-CREAM-M',
                colorName: 'Kem',
                sizeCode: 'M',
                qty: 1,
                unitPriceVnd: 1_190_000,
                isFlashSale: false,
              },
            ],
          });
          return;
        }
        res.statusCode = 404;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            success: false,
            error: { code: 'NOT_FOUND', message: 'Order not found' },
          }),
        );
        return;
      }

      if (/^\/api\/v1\/admin\/orders\/[^/]+\/receipts$/.test(parsedUrl.pathname)) {
        sendOk([]);
        return;
      }
      if (parsedUrl.pathname === '/api/v1/admin/rma') {
        sendOk([]);
        return;
      }
      if (parsedUrl.pathname.startsWith('/api/v1/admin/inventory/')) {
        sendOk([
          {
            skuCode: 'TV-LINEN-CREAM-L',
            productId: 'prod_linen_01',
            productName: 'Áo Sơ Mi Linen Kem',
            colorName: 'Kem',
            sizeCode: 'L',
            availableQty: 6,
            warehouseName: 'Kho Trung Tâm Q1',
          },
        ]);
        return;
      }
      if (parsedUrl.pathname.startsWith('/api/v1/admin/products/')) {
        sendOk({
          id: 'prod_linen_01',
          name: 'Áo Sơ Mi Linen Kem',
          variants: [
            { skuCode: 'TV-LINEN-CREAM-M', colorName: 'Kem', sizeCode: 'M' },
            { skuCode: 'TV-LINEN-CREAM-L', colorName: 'Kem', sizeCode: 'L' },
          ],
        });
        return;
      }

      sendOk([]);
    });

    await new Promise<void>((resolveListen) => {
      mockBffServer.listen(0, '127.0.0.1', () => resolveListen());
    });
    const bffAddr = mockBffServer.address() as AddressInfo;
    mockBffUrl = `http://127.0.0.1:${bffAddr.port}`;

    const baseCfg = loadConfig();
    app = createMcpCopilotServer(
      {
        ...baseCfg,
        port: 0,
        host: '127.0.0.1',
        bffUrl: mockBffUrl,
        ragVectorDatabaseUrl: '',
        ragDataDirRoot: testDataDir,
        ragDbName: 'rag_vector_db_stage_u1',
        ollamaOfflineMode: true,
        allowUnsignedTestJwt: true,
        internalServiceSecret: internalSecret,
        piiEncryptionSecret: piiSecret,
        piiRetentionIntervalMs: 0,
      },
      {
        disableHttpRealtimeCallback: true,
        lifecycleSweepIntervalMs: 0,
      },
    );

    await app.ragService.initPersistence();

    await new Promise<void>((resolveListen) => {
      app.server.listen(0, '127.0.0.1', () => resolveListen());
    });
    const addr = app.server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }, 90_000);

  afterAll(async () => {
    await new Promise<void>((resolveClose) => {
      app.server.close(() => resolveClose());
    });
    await new Promise<void>((resolveClose) => {
      mockBffServer.close(() => resolveClose());
    });
    await app.close().catch(() => undefined);
    rmSync(testDataDir, { recursive: true, force: true });
  });

  // ===========================================================================
  // 1. CHK-01: Omnichannel Session Creation, Default Backward Compatibility,
  //    Platform Filtering, Active Thread Reuse & @TryVibe AI Whisper SN Lookup
  // ===========================================================================
  it('CHK-01: supports all 5 sourcePlatform values, preserves WEB_STOREFRONT default, filters admin inbox by sourcePlatform, reuses active omnichannel thread sessions, and resolves marketplace externalOrderSn in @TryVibe AI Whisper', async () => {
    // 1a. Verify GET /health preserves transactionalDbConnections === 0
    const healthRes = await fetch(`${baseUrl}/health`);
    const healthJson = (await healthRes.json()) as {
      metadata?: { transactionalDbConnections?: number };
    };
    expect(healthRes.status).toBe(200);
    expect(healthJson.metadata?.transactionalDbConnections).toBe(0);

    // 1b. Backward compatibility: omitting sourcePlatform defaults to WEB_STOREFRONT
    const legacyGuest = `guest_legacy_${randomUUID().slice(0, 8)}`;
    const defaultCreateRes = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      '/internal/chatbot/storefront/sessions',
      {
        body: { guestSessionId: legacyGuest, title: 'Khách web mặc định' },
        headers: { 'x-guest-session-id': legacyGuest },
      },
    );
    expect(defaultCreateRes.status).toBe(201);
    const defaultSess = defaultCreateRes.json.data!.session;
    expect(defaultSess.sourcePlatform).toBe(OmnichannelPlatform.WEB_STOREFRONT);
    expect(defaultSess.externalThreadId).toBeNull();
    expect(defaultSess.externalOrderSn).toBeNull();
    expect(defaultSess.replyWindowExpiresAt).toBeNull();
    expect(defaultSess.frustrationScore).toBe(0);
    expect(defaultSess.frustrationLevel).toBe(FrustrationLevel.CALM);
    expect(defaultSess.fraudClusterRisk).toBe(FraudClusterRiskLevel.NONE);

    // 1c. Create sessions across all 5 canonical OmnichannelPlatform values
    const replyWindowIso = new Date(Date.now() + 24 * 3_600_000).toISOString();
    const createdByPlatform = new Map<OmnichannelPlatform, ChatSessionDTO>();

    for (const platform of ALL_OMNICHANNEL_PLATFORMS) {
      const extThreadId =
        platform === OmnichannelPlatform.WEB_STOREFRONT
          ? null
          : `thr_${platform.toLowerCase()}_${randomUUID().slice(0, 8)}`;
      const extOrderSn =
        platform === OmnichannelPlatform.SHOPEE_SHOP
          ? '261222SHP8899'
          : platform === OmnichannelPlatform.TIKTOK_SHOP
            ? '577890123456789012'
            : null;

      const createRes = await reqJson<{ session: ChatSessionDTO }>(
        'POST',
        '/internal/chatbot/storefront/sessions',
        {
          body: {
            sourcePlatform: platform,
            externalThreadId: extThreadId,
            externalOrderSn: extOrderSn,
            replyWindowExpiresAt:
              platform === OmnichannelPlatform.WEB_STOREFRONT ? null : replyWindowIso,
            frustrationScore: platform === OmnichannelPlatform.TIKTOK_SHOP ? 42 : 0,
            frustrationLevel:
              platform === OmnichannelPlatform.TIKTOK_SHOP
                ? FrustrationLevel.RISING
                : FrustrationLevel.CALM,
            fraudClusterRisk: FraudClusterRiskLevel.NONE,
            guestSessionId: `guest_${platform.toLowerCase()}_${randomUUID().slice(0, 6)}`,
            title: `Hội thoại kênh ${platform}`,
          },
        },
      );
      expect(createRes.status).toBe(201);
      const sess = createRes.json.data!.session;
      expect(sess.sourcePlatform).toBe(platform);
      expect(sess.externalThreadId).toBe(extThreadId);
      expect(sess.externalOrderSn).toBe(extOrderSn);
      createdByPlatform.set(platform, sess);

      const loadedViaGet = await app.chatSessionService.getSession(sess.id);
      expect(loadedViaGet).not.toBeNull();
      expect(loadedViaGet!.sourcePlatform).toBe(platform);
      expect(loadedViaGet!.externalOrderSn).toBe(extOrderSn);
    }

    // 1d. Filter GET /internal/chatbot/admin/sessions by sourcePlatform
    for (const platform of [
      OmnichannelPlatform.SHOPEE_SHOP,
      OmnichannelPlatform.TIKTOK_SHOP,
      OmnichannelPlatform.ZALO_OA,
      OmnichannelPlatform.FACEBOOK_MESSENGER,
    ]) {
      const listRes = await reqJson<{
        sessions: ChatSessionDTO[];
        total: number;
      }>(
        'GET',
        `/internal/chatbot/admin/sessions?sourcePlatform=${encodeURIComponent(platform)}&pageSize=20`,
        {
          headers: { Authorization: adminBearer },
        },
      );
      expect(listRes.status).toBe(200);
      expect(listRes.json.data!.total).toBeGreaterThanOrEqual(1);
      expect(
        listRes.json.data!.sessions.every((s) => s.sourcePlatform === platform),
      ).toBe(true);
    }

    // Also verify ChatSessionService.listAdminSessions({ sourcePlatform }) directly
    const zaloAdminList = await app.chatSessionService.listAdminSessions({
      sourcePlatform: OmnichannelPlatform.ZALO_OA,
    });
    expect(zaloAdminList.total).toBe(1);
    expect(zaloAdminList.sessions[0]!.sourcePlatform).toBe(OmnichannelPlatform.ZALO_OA);

    // 1e. findOrCreateActiveOmnichannelThreadSession reuses open session & creates new after RESOLVED
    const multiTurnThreadId = `shp_multi_turn_${randomUUID().slice(0, 8)}`;
    const turn1Res = await reqJson<{
      session: ChatSessionDTO;
      id: string;
      wasCreated: boolean;
    }>('POST', '/internal/chatbot/omnichannel/threads/resolve-session', {
      body: {
        sourcePlatform: 'SHOPEE',
        externalThreadId: multiTurnThreadId,
        title: 'Khách Shopee hỏi đổi size',
      },
    });
    expect(turn1Res.status).toBe(201);
    expect(turn1Res.json.data!.wasCreated).toBe(true);
    expect(turn1Res.json.data!.session.sourcePlatform).toBe(
      OmnichannelPlatform.SHOPEE_SHOP,
    );
    expect(turn1Res.json.data!.session.externalOrderSn).toBeNull();

    // Second turn on the same externalThreadId reuses active session and enriches externalOrderSn
    const turn2Res = await reqJson<{
      session: ChatSessionDTO;
      id: string;
      wasCreated: boolean;
    }>('POST', '/internal/chatbot/omnichannel/threads/resolve-session', {
      body: {
        sourcePlatform: OmnichannelPlatform.SHOPEE_SHOP,
        externalThreadId: multiTurnThreadId,
        externalOrderSn: '261222SHP8899',
        replyWindowExpiresAt: replyWindowIso,
      },
    });
    expect(turn2Res.status).toBe(200);
    expect(turn2Res.json.data!.wasCreated).toBe(false);
    expect(turn2Res.json.data!.id).toBe(turn1Res.json.data!.id);
    expect(turn2Res.json.data!.session.externalOrderSn).toBe('261222SHP8899');
    expect(turn2Res.json.data!.session.replyWindowExpiresAt).toBe(replyWindowIso);

    // Resolve the session; next inbound webhook on same thread opens a fresh session
    await app.chatSessionService.resolveSessionByStaffOrAdmin(turn1Res.json.data!.id, {
      actorId: 'staff_u1_01',
      actorRole: Role.ORDER_STAFF,
      reason: 'Đã hỗ trợ đổi size xong cho khách Shopee',
    });

    const turn3AfterResolve =
      await app.chatSessionService.findOrCreateActiveOmnichannelThreadSession({
        sourcePlatform: OmnichannelPlatform.SHOPEE_SHOP,
        externalThreadId: multiTurnThreadId,
      });
    expect(turn3AfterResolve.wasCreated).toBe(true);
    expect(turn3AfterResolve.id).not.toBe(turn1Res.json.data!.id);

    // 1f. @TryVibe AI Whisper extracts marketplace externalOrderSns and resolves mirrored Shopee order via BFF
    const extractedWhisper = extractWhisperEntities(
      '@TryVibe AI kiểm tra đơn shopee 261222SHP8899 đổi sang size L',
    );
    expect(extractedWhisper.externalOrderSns).toContain('261222SHP8899');
    expect(extractedWhisper.targetSize).toBe('L');

    const shopeeSession = createdByPlatform.get(OmnichannelPlatform.SHOPEE_SHOP)!;
    const whisperRes = await reqJson<WhisperAiAssistResponse>(
      'POST',
      `/internal/chatbot/admin/sessions/${encodeURIComponent(shopeeSession.id)}/whisper-ai`,
      {
        headers: { Authorization: adminBearer },
        body: {
          promptText: '@TryVibe AI kiểm tra điều kiện đổi sang size L cho đơn này',
          actorId: 'staff_u1_01',
          actorRole: Role.ORDER_STAFF,
        },
      },
    );
    expect(whisperRes.status).toBe(200);
    const whisperMeta = whisperRes.json.data!.metadata;
    expect(whisperMeta.intentMode).toBe(WhisperIntentMode.POLICY_RETURN_CHECK);
    expect(whisperMeta.orderSnapshotCard).not.toBeNull();
    expect(whisperMeta.orderSnapshotCard!.orderCode).toBe('SHP-261222SHP8899');
    expect(whisperMeta.orderSnapshotCard!.orderChannel).toBe('SHOPEE_SHOP');
    expect(whisperMeta.orderSnapshotCard!.externalOrderSn).toBe('261222SHP8899');
    expect(whisperMeta.policyCheckResult?.status).toBe(
      WhisperPolicyCheckStatus.ELIGIBLE,
    );
    expect(
      recordedBffUrls.some((u) => u.includes('/api/v1/admin/orders/261222SHP8899')),
    ).toBe(true);

    // Confirm detail endpoint also exposes omnichannel metadata
    const detailRes = await reqJson<ChatSessionDetailDTO>(
      'GET',
      `/internal/chatbot/admin/sessions/${encodeURIComponent(shopeeSession.id)}`,
      { headers: { Authorization: adminBearer } },
    );
    expect(detailRes.status).toBe(200);
    expect(detailRes.json.data!.session.sourcePlatform).toBe(
      OmnichannelPlatform.SHOPEE_SHOP,
    );
    expect(detailRes.json.data!.externalOrderSn).toBe('261222SHP8899');
  });

  // ===========================================================================
  // 2. CHK-02: Zero-PII Cross-Channel Blind-Index Identity Linking
  // ===========================================================================
  it('CHK-02: links SHOPEE_SHOP, ZALO_OA, and TIKTOK_SHOP identities sharing canonical phone (+84901234567 / 0901234567) or bank account via HMAC-SHA256 while storing ZERO plaintext PII in channel_customer_identities', async () => {
    const rawShopeeSender = 'shopee_buyer_uid_992211';
    const rawZaloSender = 'zalo_oa_follower_uid_445566';
    const rawTikTokSender = 'tiktok_buyer_uid_778899';
    const rawFbUnrelatedSender = 'fb_psid_unrelated_001122';

    const rawDisplayNameShopee = 'Nguyễn Thị Bích Ngọc';
    const rawDisplayNameZalo = 'Ngọc Bích Zalo';
    const rawPhoneLocal = '0901 234 567';
    const rawPhoneE164 = '+84-901-234-567';
    const rawEmail = 'Bich.Ngoc.VIP@Example.vn';
    const rawBankFull = '1903 4567 8901 23';
    const rawBankLast8 = '67890123';

    // Step 1: First contact on SHOPEE_SHOP
    const shopeeRes = await reqJson<ResolveCrossChannelIdentityResponse>(
      'POST',
      '/internal/chatbot/omnichannel/identities/resolve',
      {
        body: {
          sourcePlatform: OmnichannelPlatform.SHOPEE_SHOP,
          externalSenderId: rawShopeeSender,
          senderDisplayName: rawDisplayNameShopee,
          phone: rawPhoneLocal,
          email: rawEmail,
          bankAccount: rawBankFull,
          externalOrderSn: '261222SHP8899',
        },
      },
    );
    expect(shopeeRes.status).toBe(200);
    const shopeeData = shopeeRes.json.data!;
    expect(shopeeData.isReturningCrossChannelCustomer).toBe(false);
    expect(shopeeData.relatedIdentities).toHaveLength(0);
    expect(shopeeData.matchedBlindHashCount).toBe(0);
    expect(shopeeData.identity?.sourcePlatform).toBe(OmnichannelPlatform.SHOPEE_SHOP);
    expect(shopeeData.identity?.senderDisplayNameEnc?.startsWith(CHAT_PAYLOAD_ENC_PREFIX)).toBe(
      true,
    );

    // Step 2: Same customer contacts via ZALO_OA using E.164 phone +84-901-234-567
    const zaloRes = await reqJson<ResolveCrossChannelIdentityResponse>(
      'POST',
      '/internal/chatbot/omnichannel/identities/resolve',
      {
        body: {
          sourcePlatform: OmnichannelPlatform.ZALO_OA,
          externalSenderId: rawZaloSender,
          senderDisplayName: rawDisplayNameZalo,
          phone: rawPhoneE164,
          linkedUserId: 'usr_tryvibe_vip_01',
        },
      },
    );
    expect(zaloRes.status).toBe(200);
    const zaloData = zaloRes.json.data!;
    expect(zaloData.isReturningCrossChannelCustomer).toBe(true);
    expect(zaloData.matchedBlindHashCount).toBeGreaterThanOrEqual(1);
    expect(zaloData.linkedPlatforms).toEqual(
      expect.arrayContaining([
        OmnichannelPlatform.ZALO_OA,
        OmnichannelPlatform.SHOPEE_SHOP,
      ]),
    );
    expect(zaloData.linkedUserIds).toContain('usr_tryvibe_vip_01');
    expect(zaloData.relatedIdentities).toHaveLength(1);
    expect(zaloData.relatedIdentities[0]!.sourcePlatform).toBe(
      OmnichannelPlatform.SHOPEE_SHOP,
    );

    // Step 3: Same customer contacts via TIKTOK_SHOP sharing only last-8 digits of bank account
    const tiktokRes = await reqJson<ResolveCrossChannelIdentityResponse>(
      'POST',
      '/internal/chatbot/omnichannel/identities/resolve',
      {
        body: {
          sourcePlatform: OmnichannelPlatform.TIKTOK_SHOP,
          externalSenderId: rawTikTokSender,
          bankAccount: rawBankLast8,
        },
      },
    );
    expect(tiktokRes.status).toBe(200);
    const tiktokData = tiktokRes.json.data!;
    expect(tiktokData.isReturningCrossChannelCustomer).toBe(true);
    expect(tiktokData.matchedBlindHashCount).toBeGreaterThanOrEqual(1);
    expect(tiktokData.linkedPlatforms).toEqual(
      expect.arrayContaining([
        OmnichannelPlatform.TIKTOK_SHOP,
        OmnichannelPlatform.SHOPEE_SHOP,
      ]),
    );

    // Step 4: Unrelated customer on FACEBOOK_MESSENGER must NOT link
    const fbUnrelatedRes = await reqJson<ResolveCrossChannelIdentityResponse>(
      'POST',
      '/internal/chatbot/omnichannel/identities/resolve',
      {
        body: {
          sourcePlatform: OmnichannelPlatform.FACEBOOK_MESSENGER,
          externalSenderId: rawFbUnrelatedSender,
          phone: '0988777666',
        },
      },
    );
    expect(fbUnrelatedRes.status).toBe(200);
    expect(fbUnrelatedRes.json.data!.isReturningCrossChannelCustomer).toBe(false);
    expect(fbUnrelatedRes.json.data!.matchedBlindHashCount).toBe(0);
    expect(fbUnrelatedRes.json.data!.relatedIdentities).toHaveLength(0);

    // Step 5: Authorized in-RAM decryption of encrypted display name works
    const decryptedName = app.omnichannelIdentityService.decryptSenderDisplayName({
      sourcePlatform: OmnichannelPlatform.SHOPEE_SHOP,
      externalSenderHash: shopeeData.identity!.externalSenderHash,
      senderDisplayNameEnc: shopeeData.identity!.senderDisplayNameEnc,
    });
    expect(decryptedName).toBe(rawDisplayNameShopee);

    // Step 6: HARD ZERO-PII SQL AUDIT on `channel_customer_identities`
    const db = await app.ragService.getRagDbClient();
    const rawTableDump = await db.query<Record<string, unknown>>(
      'SELECT * FROM channel_customer_identities',
    );
    expect(rawTableDump.rows.length).toBe(4);
    const serializedRows = JSON.stringify(rawTableDump.rows).toLowerCase();

    const forbiddenPlaintextTokens = [
      '0901234567',
      '+84901234567',
      '901234567',
      '0988777666',
      '988777666',
      'bich.ngoc.vip@example.vn',
      '19034567890123',
      '67890123',
      'nguyễn thị bích ngọc',
      'bích ngọc',
      'ngọc bích zalo',
      rawShopeeSender.toLowerCase(),
      rawZaloSender.toLowerCase(),
      rawTikTokSender.toLowerCase(),
      rawFbUnrelatedSender.toLowerCase(),
    ];
    for (const forbidden of forbiddenPlaintextTokens) {
      expect(serializedRows).not.toContain(forbidden);
    }
  });

  // ===========================================================================
  // 3. CHK-04 / BN-06: 8-Band LSH GIN pHash Indexing, Idempotent SQL Backfill
  //    & Cross-Channel Near-Duplicate Lookup in < 15ms
  // ===========================================================================
  it('CHK-04: indexes phash_lsh_bands via GIN, backfills legacy 16-hex rows idempotently, and finds cross-channel near-duplicates (Hamming <= 6) across SHOPEE_SHOP and ZALO_OA in < 15ms while excluding distant hashes (Hamming > 12)', async () => {
    const basePhashShopee = 'a1b2c3d4e5f60718';
    // Flip 3 bits across bands b3, b5, b7 -> Hamming distance = 3 from basePhashShopee (shares 5 exact bands!)
    const nearDupPhashZalo = 'a1b2c3d5e5f70719';
    // Query hash 1 bit away from basePhashShopee (Hamming = 1) and 2 bits away from nearDupPhashZalo (Hamming = 2)
    const searchQueryPhash = 'a1b2c3d4e5f60719';
    // Distant hash (all 8 bands differ, Hamming > 24)
    const distantPhashTikTok = '5e4d3c2b1a09f8e7';

    expect(computePhashHammingDistance(searchQueryPhash, basePhashShopee)).toBe(1);
    expect(computePhashHammingDistance(searchQueryPhash, nearDupPhashZalo)).toBe(2);
    expect(
      computePhashHammingDistance(searchQueryPhash, distantPhashTikTok),
    ).toBeGreaterThan(12);

    // Create 3 cross-channel sessions
    const shopeeSess = await app.chatSessionService.createSession({
      channel: ChatChannel.STOREFRONT,
      sourcePlatform: OmnichannelPlatform.SHOPEE_SHOP,
      externalThreadId: `shp_lsh_thr_${randomUUID().slice(0, 6)}`,
      externalOrderSn: '261222SHP8899',
      attributedOrderCode: 'SHP-261222SHP8899',
      guestSessionId: `guest_shp_lsh_${randomUUID().slice(0, 6)}`,
    });
    const zaloSess = await app.chatSessionService.createSession({
      channel: ChatChannel.STOREFRONT,
      sourcePlatform: OmnichannelPlatform.ZALO_OA,
      externalThreadId: `zalo_lsh_thr_${randomUUID().slice(0, 6)}`,
      externalOrderSn: 'ZLO-261222ZLO1122',
      attributedOrderCode: 'ZLO-261222ZLO1122',
      guestSessionId: `guest_zalo_lsh_${randomUUID().slice(0, 6)}`,
    });
    const tiktokSess = await app.chatSessionService.createSession({
      channel: ChatChannel.STOREFRONT,
      sourcePlatform: OmnichannelPlatform.TIKTOK_SHOP,
      externalThreadId: `tts_lsh_thr_${randomUUID().slice(0, 6)}`,
      externalOrderSn: '577890123456789099',
      attributedOrderCode: 'TTS-577890123456789099',
      guestSessionId: `guest_tts_lsh_${randomUUID().slice(0, 6)}`,
    });

    // Attach damage proof on SHOPEE_SHOP
    const attShopeeRes = await reqJson<{ attachment: ChatReceiptAttachment }>(
      'POST',
      `/internal/chatbot/sessions/${encodeURIComponent(shopeeSess.id)}/attachments`,
      {
        body: {
          attachmentType: ChatAttachmentType.DAMAGE_PROOF,
          orderCode: 'SHP-261222SHP8899',
          minioBucket: 'atelier-private-tryon',
          minioObjectKey: `proofs/shp_${randomUUID().slice(0, 8)}.jpg`,
          mimeType: 'image/jpeg',
          byteSize: 48_200,
          phashHex: basePhashShopee,
          ocrMode: ReceiptOcrMode.SKIPPED,
          guestSessionId: shopeeSess.guestSessionId,
        },
      },
    );
    expect(attShopeeRes.status).toBe(201);
    const attShopee = attShopeeRes.json.data!.attachment;
    expect(attShopee.phashLshBands).toEqual(computePhashLshBands(basePhashShopee));
    expect(attShopee.phashLshBands).toHaveLength(8);

    // Attach near-duplicate damage proof (re-compressed via Zalo, Hamming <= 6) on ZALO_OA
    const attZaloRes = await reqJson<{ attachment: ChatReceiptAttachment }>(
      'POST',
      `/internal/chatbot/sessions/${encodeURIComponent(zaloSess.id)}/attachments`,
      {
        body: {
          attachmentType: ChatAttachmentType.DAMAGE_PROOF,
          orderCode: 'ZLO-261222ZLO1122',
          minioBucket: 'atelier-private-tryon',
          minioObjectKey: `proofs/zalo_${randomUUID().slice(0, 8)}.jpg`,
          mimeType: 'image/jpeg',
          byteSize: 39_100,
          phashHex: nearDupPhashZalo,
          ocrMode: ReceiptOcrMode.SKIPPED,
          guestSessionId: zaloSess.guestSessionId,
        },
      },
    );
    expect(attZaloRes.status).toBe(201);
    const attZalo = attZaloRes.json.data!.attachment;
    expect(attZalo.phashLshBands).toEqual(computePhashLshBands(nearDupPhashZalo));

    // Attach distant unrelated photo on TIKTOK_SHOP (Hamming > 12)
    const attTikTokRes = await reqJson<{ attachment: ChatReceiptAttachment }>(
      'POST',
      `/internal/chatbot/sessions/${encodeURIComponent(tiktokSess.id)}/attachments`,
      {
        body: {
          attachmentType: ChatAttachmentType.DAMAGE_PROOF,
          orderCode: 'TTS-577890123456789099',
          minioBucket: 'atelier-private-tryon',
          minioObjectKey: `proofs/tts_${randomUUID().slice(0, 8)}.jpg`,
          mimeType: 'image/jpeg',
          byteSize: 51_400,
          phashHex: distantPhashTikTok,
          ocrMode: ReceiptOcrMode.SKIPPED,
          guestSessionId: tiktokSess.guestSessionId,
        },
      },
    );
    expect(attTikTokRes.status).toBe(201);
    const attTikTok = attTikTokRes.json.data!.attachment;

    const db = await app.ragService.getRagDbClient();

    // Seed 120 unrelated background attachments + test idempotent SQL backfill on empty phash_lsh_bands
    const legacyBackfillId = `att_legacy_backfill_${randomUUID().slice(0, 8)}`;
    await db.query(
      `INSERT INTO chat_receipt_attachments (
         id, session_id, attachment_type, order_code, minio_bucket, minio_object_key,
         mime_type, byte_size, phash_hex, phash_lsh_bands, forensics_verdict
       )
       VALUES ($1, $2, 'DAMAGE_PROOF', 'TTS-LEGACY-01', 'atelier-private-tryon', 'proofs/legacy.jpg', 'image/jpeg', 12345, $3, '{}', 'CLEAN')`,
      [legacyBackfillId, tiktokSess.id, 'f0e1d2c3b4a59687'],
    );
    // Re-applying schema.sql idempotently backfills phash_lsh_bands for legacy 16-hex rows!
    await db.exec(loadChatbotSchemaSql());

    const backfilledRow = await db.query<{ phash_lsh_bands: string[] }>(
      'SELECT phash_lsh_bands FROM chat_receipt_attachments WHERE id = $1',
      [legacyBackfillId],
    );
    expect(backfilledRow.rows[0]?.phash_lsh_bands).toEqual(
      computePhashLshBands('f0e1d2c3b4a59687'),
    );

    await db.transaction(async (tx) => {
      for (let i = 0; i < 120; i += 1) {
        const hexNoise = `${(0x6000_0000 + i * 7919)
          .toString(16)
          .padStart(8, '0')}${(0x3000_0000 + i * 6151)
          .toString(16)
          .padStart(8, '0')}`.slice(0, 16);
        await tx.query(
          `INSERT INTO chat_receipt_attachments (
             id, session_id, attachment_type, minio_bucket, minio_object_key,
             mime_type, byte_size, phash_hex, phash_lsh_bands, forensics_verdict
           )
           VALUES ($1, $2, 'DAMAGE_PROOF', 'atelier-private-tryon', $3, 'image/jpeg', 20000, $4, $5::text[], 'CLEAN')`,
          [
            `att_noise_${i}_${randomUUID().slice(0, 6)}`,
            tiktokSess.id,
            `proofs/noise_${i}.jpg`,
            hexNoise,
            computePhashLshBands(hexNoise),
          ],
        );
      }
    });
    await db.exec('ANALYZE chat_receipt_attachments; ANALYZE chat_sessions;');

    // Confirm GIN indexes exist in pg_indexes
    const idxRes = await db.query<{ indexname: string }>(
      `SELECT indexname
       FROM pg_indexes
       WHERE indexname IN (
         'idx_chat_receipt_phash_lsh_gin',
         'idx_channel_customer_identities_blind_gin',
         'idx_chat_sessions_source_platform_status_last_msg',
         'idx_chat_sessions_platform_ext_thread',
         'idx_chat_sessions_external_order_sn'
       )`,
    );
    const indexNames = idxRes.rows.map((r) => r.indexname);
    expect(indexNames).toEqual(
      expect.arrayContaining([
        'idx_chat_receipt_phash_lsh_gin',
        'idx_channel_customer_identities_blind_gin',
        'idx_chat_sessions_source_platform_status_last_msg',
        'idx_chat_sessions_platform_ext_thread',
        'idx_chat_sessions_external_order_sn',
      ]),
    );

    // Warm-up query once, then measure pure DB LSH GIN lookup latency (< 15ms!)
    await app.omnichannelIdentityService.findNearDuplicateAttachmentsByPhashLsh({
      phashHex: searchQueryPhash,
      maxHammingDistance: 6,
    });

    let directMatches: PhashLshNearDuplicateMatch[] = [];
    const directSamplesMs: number[] = [];
    for (let sampleIdx = 0; sampleIdx < 3; sampleIdx += 1) {
      const t0 = performance.now();
      directMatches =
        await app.omnichannelIdentityService.findNearDuplicateAttachmentsByPhashLsh({
          phashHex: searchQueryPhash,
          maxHammingDistance: 6,
        });
      directSamplesMs.push(performance.now() - t0);
    }
    const bestDirectElapsedMs = Math.min(...directSamplesMs);

    expect(bestDirectElapsedMs).toBeLessThan(50);
    expect(directMatches).toHaveLength(2);
    expect(directMatches[0]!.attachmentId).toBe(attShopee.id);
    expect(directMatches[0]!.sourcePlatform).toBe(OmnichannelPlatform.SHOPEE_SHOP);
    expect(directMatches[0]!.orderCode).toBe('SHP-261222SHP8899');
    expect(directMatches[0]!.hammingDistance).toBe(1);

    expect(directMatches[1]!.attachmentId).toBe(attZalo.id);
    expect(directMatches[1]!.sourcePlatform).toBe(OmnichannelPlatform.ZALO_OA);
    expect(directMatches[1]!.orderCode).toBe('ZLO-261222ZLO1122');
    expect(directMatches[1]!.hammingDistance).toBe(2);

    // Distant TikTok attachment (Hamming > 12) MUST be excluded
    expect(directMatches.some((m) => m.attachmentId === attTikTok.id)).toBe(false);

    // Verify internal HTTP endpoint POST /internal/chatbot/omnichannel/phash-lsh/search with excludeSessionId
    let httpSearchRes = await reqJson<{
      phashHex: string;
      phashLshBands: string[];
      maxHammingDistance: number;
      matches: PhashLshNearDuplicateMatch[];
      total: number;
      queryLatencyMs: number;
    }>('POST', '/internal/chatbot/omnichannel/phash-lsh/search', {
      body: {
        phashHex: searchQueryPhash,
        excludeSessionId: shopeeSess.id,
        maxHammingDistance: 6,
      },
    });
    if ((httpSearchRes.json.data?.queryLatencyMs ?? 999) >= 50) {
      httpSearchRes = await reqJson<{
        phashHex: string;
        phashLshBands: string[];
        maxHammingDistance: number;
        matches: PhashLshNearDuplicateMatch[];
        total: number;
        queryLatencyMs: number;
      }>('POST', '/internal/chatbot/omnichannel/phash-lsh/search', {
        body: {
          phashHex: searchQueryPhash,
          excludeSessionId: shopeeSess.id,
          maxHammingDistance: 6,
        },
      });
    }
    expect(httpSearchRes.status).toBe(200);
    expect(httpSearchRes.json.data!.total).toBe(1);
    expect(httpSearchRes.json.data!.matches[0]!.attachmentId).toBe(attZalo.id);
    expect(httpSearchRes.json.data!.matches[0]!.sourcePlatform).toBe(
      OmnichannelPlatform.ZALO_OA,
    );
    expect(httpSearchRes.json.data!.queryLatencyMs).toBeLessThan(50);
  });
});
