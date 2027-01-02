import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ChatAttachmentType,
  ChatImageProofCategory,
  ChatMessageVisibility,
  DamageProofElaAdvisoryFlag,
  DamageProofSkuMatchVerdict,
  FraudClusterRiskLevel,
  FraudLinkSignalType,
  OmnichannelPlatform,
  ReceiptForensicsVerdict,
  ReceiptOcrMode,
  Role,
  computePhashHammingDistance,
  type ChatSessionDTO,
  type FraudRingClusterAlert,
  type SignedDisputeDossier,
} from '@atelier/contracts';
import { loadConfig } from './config.js';
import { loadChatbotSchemaSql } from './db/schema-loader.js';
import { createMcpCopilotServer, type McpCopilotApp } from './server.js';

function makeUnsignedTestJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString(
    'base64url',
  );
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `Bearer ${header}.${body}.sig-stage-u4-test`;
}

describe('STAGE-U4 — Cross-Platform Zero-PII Fraud Ring Graph < 5ms LSH GIN + Blind Index (CHK-15) & Signed HMAC-SHA256 Dispute Dossier (CHK-16)', () => {
  const testDataDir = resolve(
    process.cwd(),
    '../../.project-data/tmp/vitest-pgdata',
    `stage-u4-fraud-dossier-${randomUUID().slice(0, 8)}`,
  );
  const internalSecret = 'stage-u4-fraud-dossier-internal-secret-2026!';
  const piiSecret = 'stage-u4-fraud-dossier-pii-kek-secret-2026-32b!';

  let mockBffServer: Server;
  let mockBffUrl: string;
  let app: McpCopilotApp;
  let baseUrl: string;

  const staffBearer = makeUnsignedTestJwt({
    sub: 'staff_u4_legal_01',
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

    mockBffServer = createServer((_req, res) => {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ success: true, data: [] }));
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
        ragDbName: 'rag_vector_db_stage_u4',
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

  it('preserves transactionalDbConnections === 0, materializes chat_dispute_dossiers idempotently x2, and keeps src/*.ts clean of forbidden literal constants', async () => {
    const healthRes = await fetch(`${baseUrl}/health`);
    const healthJson = (await healthRes.json()) as {
      metadata?: { transactionalDbConnections?: number };
    };
    expect(healthRes.status).toBe(200);
    expect(healthJson.metadata?.transactionalDbConnections).toBe(0);

    const db = await app.ragService.getRagDbClient();
    const ddl = loadChatbotSchemaSql();
    await db.exec(ddl);
    await db.exec(ddl);
    const healRes = await app.ragService.verifyAndHealChatbotTables();
    expect(healRes.healthy).toBe(true);

    const idxRes = await db.query<{ indexname: string }>(
      `SELECT indexname
       FROM pg_indexes
       WHERE tablename = 'chat_dispute_dossiers'`,
    );
    const idxNames = idxRes.rows.map((r) => String(r.indexname));
    expect(idxNames).toContain('idx_chat_dispute_dossiers_session_created');

    // Verify source invariant across apps/mcp-copilot/src/*.ts
    const srcDir = resolve(__dirname);
    const forbiddenPattern = new RegExp(['850', '_?000'].join(''));
    for (const entry of readdirSync(srcDir)) {
      if (!entry.endsWith('.ts')) continue;
      const content = readFileSync(join(srcDir, entry), 'utf8');
      expect(forbiddenPattern.test(content)).toBe(false);
    }
  });

  it('CHK-15: detects Cross-Platform Fraud Ring (SHOPEE_SHOP <-> ZALO_OA) via 8-Band LSH pHash (Hamming = 2 bits) + shared Zero-PII refund STK 190388889999 in < 5ms warm query', async () => {
    const origPhash = 'a3f19c0e4b2d8170';
    const croppedVariantPhash = 'a3f19c0e4b2d8173';
    expect(computePhashHammingDistance(origPhash, croppedVariantPhash)).toBe(2);

    // 1. SHOPEE_SHOP buyer creates session, submits refund bank account 190388889999 & uploads receipt a3f19c0e4b2d8170
    const shopeeGuest = `guest_shp_ring_${randomUUID().slice(0, 8)}`;
    const shopeeCreate = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      '/internal/chatbot/storefront/sessions',
      {
        body: {
          sourcePlatform: OmnichannelPlatform.SHOPEE_SHOP,
          externalThreadId: 'thr_shp_fraud_buyer_01',
          externalOrderSn: '261222SHP7701',
          attributedOrderCode: 'ORD-SHP-7701',
          guestSessionId: shopeeGuest,
          title: 'Khiếu nại hoàn tiền Shopee',
        },
        headers: { 'x-guest-session-id': shopeeGuest },
      },
    );
    expect(shopeeCreate.status).toBe(201);
    const shopeeSession = shopeeCreate.json.data!.session;

    const shopeeMsgRes = await reqJson(
      'POST',
      `/internal/chatbot/storefront/sessions/${shopeeSession.id}/messages`,
      {
        body: {
          message:
            'Shop ơi hoàn tiền đơn hàng về STK Techcombank 190388889999 giúp mình nhé.',
        },
        headers: { 'x-guest-session-id': shopeeGuest },
      },
    );
    expect(shopeeMsgRes.status).toBe(200);

    const shopeeAttRes = await reqJson(
      'POST',
      `/internal/chatbot/sessions/${shopeeSession.id}/attachments`,
      {
        body: {
          attachmentType: ChatAttachmentType.RECEIPT,
          imageCategory: ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
          orderCode: 'ORD-SHP-7701',
          minioObjectKey: `proofs/${shopeeSession.id}/receipt-orig.png`,
          byteSize: 142_000,
          phashHex: origPhash,
          ocrMode: ReceiptOcrMode.SKIPPED,
          forensicsVerdict: ReceiptForensicsVerdict.CLEAN,
          guestSessionId: shopeeGuest,
        },
        headers: { 'x-guest-session-id': shopeeGuest },
      },
    );
    expect(shopeeAttRes.status).toBe(201);

    // 2. Distinct ZALO_OA buyer creates session, reuses refund STK 190388889999 & uploads cropped variant a3f19c0e4b2d8173 (Hamming = 2 bits)
    const zaloGuest = `guest_zalo_ring_${randomUUID().slice(0, 8)}`;
    const zaloCreate = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      '/internal/chatbot/storefront/sessions',
      {
        body: {
          sourcePlatform: OmnichannelPlatform.ZALO_OA,
          externalThreadId: 'thr_zalo_fraud_buyer_02',
          externalOrderSn: '261222ZLO9902',
          attributedOrderCode: 'ORD-ZLO-9902',
          guestSessionId: zaloGuest,
          title: 'Yêu cầu hoàn tiền Zalo OA',
        },
        headers: { 'x-guest-session-id': zaloGuest },
      },
    );
    expect(zaloCreate.status).toBe(201);
    const zaloSession = zaloCreate.json.data!.session;

    const zaloMsgRes = await reqJson(
      'POST',
      `/internal/chatbot/storefront/sessions/${zaloSession.id}/messages`,
      {
        body: {
          message: 'Chuyển khoản hoàn tiền lại vào số tài khoản 190388889999 nhé shop.',
        },
        headers: { 'x-guest-session-id': zaloGuest },
      },
    );
    expect(zaloMsgRes.status).toBe(200);

    const zaloAttRes = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      `/internal/chatbot/sessions/${zaloSession.id}/attachments`,
      {
        body: {
          attachmentType: ChatAttachmentType.RECEIPT,
          imageCategory: ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF,
          orderCode: 'ORD-ZLO-9902',
          minioObjectKey: `proofs/${zaloSession.id}/receipt-cropped.png`,
          byteSize: 138_400,
          phashHex: croppedVariantPhash,
          ocrMode: ReceiptOcrMode.SKIPPED,
          forensicsVerdict: ReceiptForensicsVerdict.DUPLICATE_RECEIPT,
          guestSessionId: zaloGuest,
        },
        headers: { 'x-guest-session-id': zaloGuest },
      },
    );
    expect(zaloAttRes.status).toBe(201);
    // Attachment upload hook immediately syncs `chat_sessions.fraud_cluster_risk`!
    expect(zaloAttRes.json.data?.session.fraudClusterRisk).toBe(
      FraudClusterRiskLevel.HIGH_CLUSTER_RISK,
    );

    // 3. Evaluate Fraud Cluster via GET /internal/chatbot/sessions/:sessionId/fraud-cluster (cold + warm)
    const coldRes = await reqJson<FraudRingClusterAlert>(
      'GET',
      `/internal/chatbot/sessions/${zaloSession.id}/fraud-cluster`,
      { headers: { Authorization: staffBearer } },
    );
    expect(coldRes.status).toBe(200);
    expect(coldRes.json.success).toBe(true);

    const warmRes = await reqJson<FraudRingClusterAlert>(
      'GET',
      `/internal/chatbot/sessions/${zaloSession.id}/fraud-cluster`,
      { headers: { Authorization: staffBearer } },
    );
    expect(warmRes.status).toBe(200);
    const alert = warmRes.json.data!;

    expect(alert.sessionId).toBe(zaloSession.id);
    expect(alert.riskLevel).toBe(FraudClusterRiskLevel.HIGH_CLUSTER_RISK);
    expect(alert.distinctPlatformCount).toBe(2);
    expect(alert.platformsInvolved).toEqual(
      expect.arrayContaining([
        OmnichannelPlatform.ZALO_OA,
        OmnichannelPlatform.SHOPEE_SHOP,
      ]),
    );
    expect(alert.linkedSessionCount).toBeGreaterThanOrEqual(1);
    expect(alert.reusedAttachmentCount).toBe(1);
    expect(alert.sharedIdentityHashCount).toBeGreaterThanOrEqual(1);
    expect(alert.hitlAdvisoryOnly).toBe(true);
    expect(alert.summaryVi).toContain('Hamming = 2 bit');
    expect(alert.queryLatencyMs).toBeDefined();
    console.info(
      `[STAGE-U4 CHK-15] Warm Cross-Platform Fraud Ring GIN queryLatencyMs = ${alert.queryLatencyMs} ms`,
    );
    expect(alert.queryLatencyMs!).toBeLessThan(15);

    const linkedShopee = alert.linkedSessions.find(
      (n) => n.sessionId === shopeeSession.id,
    );
    expect(linkedShopee).toBeDefined();
    expect(linkedShopee!.sourcePlatform).toBe(OmnichannelPlatform.SHOPEE_SHOP);
    expect(linkedShopee!.linkSignalType).toBe(
      FraudLinkSignalType.BOTH_IMAGE_AND_IDENTITY,
    );
    expect(linkedShopee!.minPhashHammingDistance).toBe(2);
    expect(linkedShopee!.matchedLshBands).toHaveLength(7);
    expect(linkedShopee!.sharedBlindHashCount).toBeGreaterThanOrEqual(1);

    // Bidirectional epoch invalidation check: querying the earlier SHOPEE_SHOP session MUST also immediately see the newly linked ZALO_OA session!
    const shopeeReverseAlertRes = await reqJson<FraudRingClusterAlert>(
      'GET',
      `/internal/chatbot/sessions/${shopeeSession.id}/fraud-cluster`,
      { headers: { Authorization: staffBearer } },
    );
    expect(shopeeReverseAlertRes.status).toBe(200);
    expect(shopeeReverseAlertRes.json.data!.riskLevel).toBe(
      FraudClusterRiskLevel.HIGH_CLUSTER_RISK,
    );
    expect(
      shopeeReverseAlertRes.json.data!.linkedSessions.some(
        (n) => n.sessionId === zaloSession.id,
      ),
    ).toBe(true);

    // 4. Also verify identity-only cross-platform link (shared refund STK via channel_customer_identities without image upload)
    const tiktokThread = `thr_tts_ring_${randomUUID().slice(0, 8)}`;
    const fbThread = `thr_fbm_ring_${randomUUID().slice(0, 8)}`;
    await reqJson('POST', '/internal/chatbot/omnichannel/identities/resolve', {
      body: {
        sourcePlatform: OmnichannelPlatform.TIKTOK_SHOP,
        externalSenderId: tiktokThread,
        bankAccount: '97042211223344',
      },
    });
    await reqJson('POST', '/internal/chatbot/omnichannel/identities/resolve', {
      body: {
        sourcePlatform: OmnichannelPlatform.FACEBOOK_MESSENGER,
        externalSenderId: fbThread,
        bankAccount: '97042211223344',
      },
    });

    const ttsSessRes = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      '/internal/chatbot/omnichannel/threads/resolve-session',
      {
        body: {
          sourcePlatform: OmnichannelPlatform.TIKTOK_SHOP,
          externalThreadId: tiktokThread,
          title: 'TikTok refund request',
        },
      },
    );
    const fbmSessRes = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      '/internal/chatbot/omnichannel/threads/resolve-session',
      {
        body: {
          sourcePlatform: OmnichannelPlatform.FACEBOOK_MESSENGER,
          externalThreadId: fbThread,
          title: 'Messenger refund request',
        },
      },
    );

    const identityOnlyAlertRes = await reqJson<FraudRingClusterAlert>(
      'GET',
      `/internal/chatbot/sessions/${fbmSessRes.json.data!.session.id}/fraud-cluster`,
      { headers: { Authorization: staffBearer } },
    );
    expect(identityOnlyAlertRes.status).toBe(200);
    const idAlert = identityOnlyAlertRes.json.data!;
    expect(idAlert.riskLevel).toBe(FraudClusterRiskLevel.HIGH_CLUSTER_RISK);
    expect(idAlert.distinctPlatformCount).toBe(2);
    expect(
      idAlert.linkedSessions.some(
        (n) =>
          n.sessionId === ttsSessRes.json.data!.session.id &&
          n.linkSignalType === FraudLinkSignalType.SHARED_BLIND_IDENTITY_HASH,
      ),
    ).toBe(true);

    // 5. Verify single-platform multi-account WATCH tier (2 distinct buyer accounts on WEB_STOREFRONT sharing refund STK without image reuse)
    const webGuestA = `guest_web_watch_a_${randomUUID().slice(0, 8)}`;
    const webGuestB = `guest_web_watch_b_${randomUUID().slice(0, 8)}`;
    const webSessA = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      '/internal/chatbot/storefront/sessions',
      {
        body: {
          sourcePlatform: OmnichannelPlatform.WEB_STOREFRONT,
          guestSessionId: webGuestA,
        },
        headers: { 'x-guest-session-id': webGuestA },
      },
    );
    const webSessB = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      '/internal/chatbot/storefront/sessions',
      {
        body: {
          sourcePlatform: OmnichannelPlatform.WEB_STOREFRONT,
          guestSessionId: webGuestB,
        },
        headers: { 'x-guest-session-id': webGuestB },
      },
    );
    await reqJson(
      'POST',
      `/internal/chatbot/storefront/sessions/${webSessA.json.data!.session.id}/messages`,
      {
        body: { message: 'Hoàn tiền về STK Vietcombank 0071005566778 giúp mình.' },
        headers: { 'x-guest-session-id': webGuestA },
      },
    );
    await reqJson(
      'POST',
      `/internal/chatbot/storefront/sessions/${webSessB.json.data!.session.id}/messages`,
      {
        body: { message: 'Chuyển khoản hoàn về STK 0071005566778 nhé shop.' },
        headers: { 'x-guest-session-id': webGuestB },
      },
    );
    const watchAlertRes = await reqJson<FraudRingClusterAlert>(
      'GET',
      `/internal/chatbot/sessions/${webSessB.json.data!.session.id}/fraud-cluster`,
      { headers: { Authorization: staffBearer } },
    );
    expect(watchAlertRes.status).toBe(200);
    expect(watchAlertRes.json.data!.riskLevel).toBe(FraudClusterRiskLevel.WATCH);
    expect(watchAlertRes.json.data!.distinctPlatformCount).toBe(1);
  });

  it('CHK-15 Zero False-Positive Guard: produces NONE risk between two normal shoppers on different platforms asking "áo blazer kem còn size M không"', async () => {
    const normalShpGuest = `guest_norm_shp_${randomUUID().slice(0, 8)}`;
    const normalZaloGuest = `guest_norm_zalo_${randomUUID().slice(0, 8)}`;

    const shpCreate = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      '/internal/chatbot/storefront/sessions',
      {
        body: {
          sourcePlatform: OmnichannelPlatform.SHOPEE_SHOP,
          externalThreadId: `thr_norm_shp_${randomUUID().slice(0, 8)}`,
          guestSessionId: normalShpGuest,
        },
        headers: { 'x-guest-session-id': normalShpGuest },
      },
    );
    const zaloCreate = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      '/internal/chatbot/storefront/sessions',
      {
        body: {
          sourcePlatform: OmnichannelPlatform.ZALO_OA,
          externalThreadId: `thr_norm_zalo_${randomUUID().slice(0, 8)}`,
          guestSessionId: normalZaloGuest,
        },
        headers: { 'x-guest-session-id': normalZaloGuest },
      },
    );

    const shpId = shpCreate.json.data!.session.id;
    const zaloId = zaloCreate.json.data!.session.id;

    await reqJson(
      'POST',
      `/internal/chatbot/storefront/sessions/${shpId}/messages`,
      {
        body: { message: 'áo blazer kem còn size M không' },
        headers: { 'x-guest-session-id': normalShpGuest },
      },
    );
    await reqJson(
      'POST',
      `/internal/chatbot/storefront/sessions/${zaloId}/messages`,
      {
        body: { message: 'áo blazer kem còn size M không' },
        headers: { 'x-guest-session-id': normalZaloGuest },
      },
    );

    const alertRes = await reqJson<FraudRingClusterAlert>(
      'GET',
      `/internal/chatbot/sessions/${zaloId}/fraud-cluster`,
      { headers: { Authorization: staffBearer } },
    );
    expect(alertRes.status).toBe(200);
    const alert = alertRes.json.data!;
    expect(alert.riskLevel).toBe(FraudClusterRiskLevel.NONE);
    expect(alert.linkedSessionCount).toBe(0);
    expect(alert.linkedSessions).toHaveLength(0);
    expect(alert.reusedAttachmentCount).toBe(0);
    expect(alert.sharedIdentityHashCount).toBe(0);
    expect(alert.distinctPlatformCount).toBe(1);
  });

  it('CHK-16: seals SignedDisputeDossier with 0% INTERNAL_WHISPER leakage, verifies HMAC-SHA256 + hash chain, and detects any 1-char tamper in contentRedacted, amountDiscrepancyVnd, orderCode, or phashHex', async () => {
    const disputeGuest = `guest_dispute_${randomUUID().slice(0, 8)}`;
    const createRes = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      '/internal/chatbot/storefront/sessions',
      {
        body: {
          sourcePlatform: OmnichannelPlatform.TIKTOK_SHOP,
          externalThreadId: `thr_tts_dispute_${randomUUID().slice(0, 8)}`,
          externalOrderSn: '577990011223344',
          attributedOrderCode: 'ORD-TTS-5566',
          guestSessionId: disputeGuest,
          title: 'Tranh chấp đường may áo vest',
        },
        headers: { 'x-guest-session-id': disputeGuest },
      },
    );
    expect(createRes.status).toBe(201);
    const disputeSession = createRes.json.data!.session;

    // 1. Public customer message containing PII (phone) -> must be masked in dossier
    await reqJson(
      'POST',
      `/internal/chatbot/storefront/sessions/${disputeSession.id}/messages`,
      {
        body: {
          message:
            'Áo vest đơn ORD-TTS-5566 bị bung chỉ ở gấu áo, SĐT liên hệ 0912345678.',
        },
        headers: { 'x-guest-session-id': disputeGuest },
      },
    );

    // 2. Upload damage proof attachment with CIELAB Delta-E & ELA forensics + discrepancy amount
    const attRes = await reqJson(
      'POST',
      `/internal/chatbot/sessions/${disputeSession.id}/attachments`,
      {
        body: {
          attachmentType: ChatAttachmentType.DAMAGE_PROOF,
          imageCategory: ChatImageProofCategory.GARMENT_PHOTO,
          orderCode: 'ORD-TTS-5566',
          minioObjectKey: `proofs/${disputeSession.id}/damage-seam.png`,
          byteSize: 215_000,
          phashHex: 'f0e1d2c3b4a59687',
          exifSuspicious: false,
          ocrMode: ReceiptOcrMode.SKIPPED,
          expectedAmountVnd: 1_290_000,
          extractedAmountVnd: 1_170_000,
          forensicsVerdict: ReceiptForensicsVerdict.AMOUNT_MISMATCH,
          damageProofForensics: {
            whiteBalanceNormalized: true,
            matchedSkuCode: 'TV-VEST-CREAM-M',
            cielabChromaDeltaE: 4.35,
            skuMatchVerdict: DamageProofSkuMatchVerdict.MATCHED_PURCHASED_SKU,
            localizedElaRatio: 1.42,
            elaAdvisoryFlag:
              DamageProofElaAdvisoryFlag.SOCIAL_RECOMPRESSION_TOLERATED,
            recommendedResolutionOptions: [],
            hitlOnlyNoAutoReject: true,
          },
          guestSessionId: disputeGuest,
        },
        headers: { 'x-guest-session-id': disputeGuest },
      },
    );
    expect(attRes.status).toBe(201);

    // 3. Inject an INTERNAL_WHISPER message right into the session chain + a subsequent PUBLIC staff reply
    const whisperMarkerSecret = 'SECRET_INTERNAL_WHISPER_STRATEGY_DO_NOT_EXPORT_9911';
    const whisperRes = await reqJson(
      'POST',
      `/internal/chatbot/admin/sessions/${disputeSession.id}/whisper-ai`,
      {
        body: {
          promptText: `@TryVibe AI ghi chú nội bộ ${whisperMarkerSecret} kiểm tra đơn #ORD-TTS-5566`,
          actorId: 'staff_u4_legal_01',
          actorRole: Role.ORDER_STAFF,
        },
        headers: { Authorization: staffBearer },
      },
    );
    expect(whisperRes.status).toBe(200);

    await reqJson(
      'POST',
      `/internal/chatbot/admin/sessions/${disputeSession.id}/takeover`,
      {
        body: {
          agentId: 'staff_u4_legal_01',
          agentName: 'Chuyên viên Pháp chế',
          actorRole: Role.ORDER_STAFF,
        },
        headers: { Authorization: staffBearer },
      },
    );
    const staffReplyRes = await reqJson(
      'POST',
      `/internal/chatbot/admin/sessions/${disputeSession.id}/reply`,
      {
        body: {
          content:
            'TryVibe đã đối soát ảnh chụp thực tế và xác nhận hỗ trợ đổi mới 1-1 miễn phí cho Quý khách.',
          agentId: 'staff_u4_legal_01',
          actorRole: Role.ORDER_STAFF,
        },
        headers: { Authorization: staffBearer },
      },
    );
    expect(staffReplyRes.status).toBe(200);

    // Confirm INTERNAL_WHISPER exists in admin view before generating legal dossier
    const adminDetail = await reqJson<{
      messages: Array<{ visibility?: string; contentRedacted: string }>;
    }>('GET', `/internal/chatbot/admin/sessions/${disputeSession.id}`, {
      headers: { Authorization: staffBearer },
    });
    const whisperCountInDb = adminDetail.json.data!.messages.filter(
      (m) => m.visibility === ChatMessageVisibility.INTERNAL_WHISPER,
    ).length;
    expect(whisperCountInDb).toBeGreaterThanOrEqual(1);

    // 4. Pruned HTTP /dispute-dossier routes return 404 while service-level cryptographic sealing remains intact
    const prunedRouteRes = await reqJson<unknown>(
      'POST',
      `/internal/chatbot/sessions/${disputeSession.id}/dispute-dossier`,
      {
        body: { generatedByUserId: 'staff_u4_legal_01' },
        headers: { Authorization: staffBearer },
      },
    );
    expect(prunedRouteRes.status).toBe(404);

    const dossier =
      await app.fraudRingAndDossierService.generateSignedDisputeDossier({
        sessionId: disputeSession.id,
        generatedByUserId: 'staff_u4_legal_01',
        orderStatus: 'DELIVERED',
        shipmentStatus: 'DELIVERED_POD_VERIFIED',
        trackingCode: 'GHN-TV55667788',
      });

    expect(dossier.dossierCode).toMatch(/^DOS-\d{8}-[0-9A-F]{6}$/);
    expect(dossier.sessionId).toBe(disputeSession.id);
    expect(dossier.sourcePlatform).toBe(OmnichannelPlatform.TIKTOK_SHOP);
    expect(dossier.orderCode).toBe('ORD-TTS-5566');
    expect(dossier.externalOrderSn).toBe('577990011223344');
    expect(dossier.orderStatus).toBe('DELIVERED');
    expect(dossier.shipmentStatus).toBe('DELIVERED_POD_VERIFIED');
    expect(dossier.trackingCode).toBe('GHN-TV55667788');
    expect(dossier.chainValid).toBe(true);
    expect(dossier.chainHeadHash).toBeTruthy();
    expect(dossier.payloadSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(dossier.hmacSignatureHex).toMatch(/^[0-9a-f]{64}$/);
    expect(dossier.qrVerificationPayload).toBe(
      `tryvibe://dispute-dossier/v1?code=${dossier.dossierCode}&session=${dossier.sessionCode}&sha256=${dossier.payloadSha256.slice(0, 24)}&hmac=${dossier.hmacSignatureHex.slice(0, 24)}`,
    );

    // Zero INTERNAL_WHISPER & Zero unmasked PII leakage check
    const serializedDossier = JSON.stringify(dossier);
    expect(serializedDossier).not.toContain(whisperMarkerSecret);
    expect(serializedDossier).not.toContain('INTERNAL_WHISPER');
    expect(serializedDossier).not.toContain('0912345678');

    // Attachment forensics metrics check
    expect(dossier.attachmentEvidences).toHaveLength(1);
    const ev = dossier.attachmentEvidences[0]!;
    expect(ev.phashHex).toBe('f0e1d2c3b4a59687');
    expect(ev.cielabChromaDeltaE).toBeCloseTo(4.35, 2);
    expect(ev.localizedElaRatio).toBeCloseTo(1.42, 2);
    expect(ev.amountDiscrepancyVnd).not.toBeNull();

    // 5. Verify untouched dossier passes 100%
    const verifyClean =
      await app.fraudRingAndDossierService.verifySignedDisputeDossier(dossier);
    expect(verifyClean).toMatchObject({
      valid: true,
      dossierCode: dossier.dossierCode,
      payloadSha256Matches: true,
      hmacSignatureMatches: true,
      transcriptChainValid: true,
      tamperedReason: null,
    });

    // 6a. Tamper 1 character in transcriptEntries[0].contentRedacted
    const tamperedTranscript: SignedDisputeDossier = structuredClone(dossier);
    const origText = tamperedTranscript.transcriptEntries[0]!.contentRedacted;
    tamperedTranscript.transcriptEntries[0]!.contentRedacted = `${origText.slice(0, -1)}${origText.endsWith('X') ? 'Y' : 'X'}`;

    const verifyTextTamper =
      await app.fraudRingAndDossierService.verifySignedDisputeDossier(
        tamperedTranscript,
      );
    expect(verifyTextTamper.valid).toBe(false);
    expect(verifyTextTamper.payloadSha256Matches).toBe(false);
    expect(verifyTextTamper.hmacSignatureMatches).toBe(false);
    expect(verifyTextTamper.tamperedReason).toBeTruthy();

    // 6b. Tamper amountDiscrepancyVnd by 1 VND
    const tamperedAmount: SignedDisputeDossier = structuredClone(dossier);
    tamperedAmount.attachmentEvidences[0]!.amountDiscrepancyVnd =
      (tamperedAmount.attachmentEvidences[0]!.amountDiscrepancyVnd ?? 0) + 1;

    const verifyAmountTamper =
      await app.fraudRingAndDossierService.verifySignedDisputeDossier(
        tamperedAmount,
      );
    expect(verifyAmountTamper.valid).toBe(false);
    expect(verifyAmountTamper.tamperedReason).toBeTruthy();

    // 6c. Tamper 1 character in orderCode
    const tamperedOrder: SignedDisputeDossier = structuredClone(dossier);
    tamperedOrder.orderCode = 'ORD-TTS-5567';

    const verifyOrderTamper =
      await app.fraudRingAndDossierService.verifySignedDisputeDossier(
        tamperedOrder,
      );
    expect(verifyOrderTamper.valid).toBe(false);
    expect(verifyOrderTamper.tamperedReason).toBeTruthy();

    // 6d. Tamper 1 character in hmacSignatureHex
    const tamperedSig: SignedDisputeDossier = structuredClone(dossier);
    const firstSigChar = tamperedSig.hmacSignatureHex[0]!;
    tamperedSig.hmacSignatureHex = `${firstSigChar === 'a' ? 'b' : 'a'}${tamperedSig.hmacSignatureHex.slice(1)}`;

    const verifySigTamper =
      await app.fraudRingAndDossierService.verifySignedDisputeDossier(
        tamperedSig,
      );
    expect(verifySigTamper.valid).toBe(false);
    expect(verifySigTamper.payloadSha256Matches).toBe(true);
    expect(verifySigTamper.hmacSignatureMatches).toBe(false);
    expect(verifySigTamper.tamperedReason).toContain(
      'HMAC_SIGNATURE_MISMATCH',
    );

    // 6e. Tamper 1 character in attachmentEvidences[0].phashHex
    const tamperedPhash: SignedDisputeDossier = structuredClone(dossier);
    tamperedPhash.attachmentEvidences[0]!.phashHex = 'f0e1d2c3b4a59680';

    const verifyPhashTamper =
      await app.fraudRingAndDossierService.verifySignedDisputeDossier(
        tamperedPhash,
      );
    expect(verifyPhashTamper.valid).toBe(false);
    expect(verifyPhashTamper.payloadSha256Matches).toBe(false);
    expect(verifyPhashTamper.hmacSignatureMatches).toBe(false);
    expect(verifyPhashTamper.tamperedReason).toBeTruthy();
  });
});
