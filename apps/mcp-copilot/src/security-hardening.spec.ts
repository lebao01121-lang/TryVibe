import { generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createNetServer, type AddressInfo, type Socket } from 'node:net';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  boundedMapSet,
  ChatSessionStatus,
  ErrorCode,
  Permission,
  Role,
  SizeCode,
} from '@atelier/contracts';
import { loadConfig } from './config.js';
import { McpJwtVerifier } from './jwt-verifier.js';
import { RedisSemanticCache } from './redis-cache.js';
import { createMcpCopilotServer, type McpCopilotApp } from './server.js';
import { parseLiveProductRow } from './tools.js';

function makeUnsignedTestJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString(
    'base64url',
  );
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `Bearer ${header}.${body}.sig-sec-test`;
}

describe('MCP Copilot Security Hardening, SOP Zero-Leak, Sold-Out Size Fix & Handover Dedupe', () => {
  const testDataDir = resolve(
    import.meta.dirname,
    '../../../.project-data/tmp',
    `mcp-sec-hardening-${randomUUID().slice(0, 8)}`,
  );
  const internalSecret = 'sec-hardening-internal-secret-2026';

  let mockBffServer: Server;
  let mockBffUrl: string;
  let app: McpCopilotApp;
  let mcpBaseUrl: string;

  const receivedRealtimeEvents: Array<{
    secretHeader: string | undefined;
    body: Record<string, unknown>;
  }> = [];
  const receivedOrderLookupRequests: Array<{
    path: string;
    portalScopeHeader: string | undefined;
    authHeader: string | undefined;
  }> = [];

  beforeAll(async () => {
    mkdirSync(testDataDir, { recursive: true });

    mockBffServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const rawText = Buffer.concat(chunks).toString('utf8').trim();
      let jsonBody: Record<string, unknown> = {};
      if (rawText) {
        try {
          jsonBody = JSON.parse(rawText) as Record<string, unknown>;
        } catch {
          jsonBody = {};
        }
      }

      res.setHeader('Content-Type', 'application/json');

      if (req.method === 'POST' && url.pathname === '/internal/realtime/chat-event') {
        const rawSec = req.headers['x-internal-secret'];
        receivedRealtimeEvents.push({
          secretHeader: Array.isArray(rawSec) ? rawSec[0] : rawSec,
          body: jsonBody,
        });
        res.statusCode = 200;
        res.end(JSON.stringify({ success: true, data: { broadcasted: true } }));
        return;
      }

      if (req.method === 'GET' && url.pathname.startsWith('/bff/v1/storefront/orders/')) {
        const rawPortalScope = req.headers['x-portal-scope'];
        const rawAuth = req.headers.authorization;
        receivedOrderLookupRequests.push({
          path: url.pathname,
          portalScopeHeader: Array.isArray(rawPortalScope)
            ? rawPortalScope[0]
            : rawPortalScope,
          authHeader: Array.isArray(rawAuth) ? rawAuth[0] : rawAuth,
        });
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            success: true,
            data: {
              orderCode: 'ORD-2026-000001',
              status: 'CONFIRMED',
              paymentStatus: 'PAID',
              totalVnd: 2_890_000,
              itemCount: 1,
              createdAt: '2026-12-01T10:00:00.000Z',
              rmaRequests: [],
            },
          }),
        );
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ success: false, error: { code: 'NOT_FOUND', message: url.pathname } }));
    });

    await new Promise<void>((resolveListen) => {
      mockBffServer.listen(0, '127.0.0.1', () => resolveListen());
    });
    const bffAddr = mockBffServer.address() as AddressInfo;
    mockBffUrl = `http://127.0.0.1:${bffAddr.port}`;

    const baseCfg = loadConfig();
    app = createMcpCopilotServer({
      ...baseCfg,
      port: 0,
      host: '127.0.0.1',
      bffUrl: mockBffUrl,
      ragVectorDatabaseUrl: '',
      ragDataDirRoot: testDataDir,
      ragDbName: 'rag_vector_db_sec_hardening_test',
      ollamaOfflineMode: true,
      internalServiceSecret: internalSecret,
      piiEncryptionSecret: 'sec-hardening-aes256gcm-key',
      piiRetentionIntervalMs: 0,
    });

    await app.ragService.initPersistence();
    await new Promise<void>((resolveListen) => {
      app.server.listen(0, '127.0.0.1', () => resolveListen());
    });
    const mcpAddr = app.server.address() as AddressInfo;
    mcpBaseUrl = `http://127.0.0.1:${mcpAddr.port}`;
  }, 90_000);

  afterAll(async () => {
    await new Promise<void>((resolveClose) => {
      app.server.close(() => resolveClose());
    });
    await app.close();
    await new Promise<void>((resolveClose) => {
      mockBffServer.close(() => resolveClose());
    });
    rmSync(testDataDir, { recursive: true, force: true });
  });

  it('retrieveStorefront() leaks ZERO internal SOP content (rag_doc_10/11/operations_sop) in answer & citations', async () => {
    const sopQueries = [
      'SOP kiểm định ảnh kép 2:3 Alpha hangerAnchorX Media Pipeline rag_doc_10_dual_media_sop',
      'Quy trình duyệt mẫu Đối tác Partner Portal NHAP_AI costPriceVnd rag_doc_11_supplier_nhap_ai_sop',
    ];

    for (const query of sopQueries) {
      const result = await app.ragService.retrieveStorefront(query, 3);
      for (const hit of result.citations) {
        expect(hit.sourceId).not.toContain('rag_doc_10_dual_media_sop');
        expect(hit.sourceId).not.toContain('rag_doc_11_supplier_nhap_ai_sop');
      }
      expect(result.answer).not.toContain('rag_doc_10_dual_media_sop');
      expect(result.answer).not.toContain('rag_doc_11_supplier_nhap_ai_sop');
      expect(result.answer).not.toContain('hangerAnchorX');
      expect(result.answer).not.toContain('Media Pipeline');
      expect(result.answer).not.toContain('costPriceVnd');

      if (result.citations.length === 0) {
        expect(result.status).toBe('NO_GROUNDED_EVIDENCE');
        expect(result.answer).toBe('NO_GROUNDED_EVIDENCE');
      } else {
        expect(result.status).toBe('GROUNDED');
        expect(result.answer).toContain(result.citations[0].sourceId);
      }
    }
  });

  it('blocks Storefront management/BI queries via STOREFRONT_MANAGEMENT_BI_REFUSAL without escalating session to CSKH', async () => {
    const customerId = `cust_bi_${randomUUID().slice(0, 8)}`;
    const customerJwt = makeUnsignedTestJwt({ sub: customerId, roles: [Role.CUSTOMER] });

    const createRes = await fetch(`${mcpBaseUrl}/internal/chatbot/storefront/sessions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: customerJwt,
        'x-internal-secret': internalSecret,
      },
      body: JSON.stringify({ userId: customerId }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { data: { session: { id: string } } };
    const sessionId = created.data.session.id;

    for (const prompt of [
      'Báo cáo doanh thu hôm nay',
      'Tồn kho thấp nhất',
      'Danh sách khách hàng',
    ]) {
      const msgRes = await fetch(
        `${mcpBaseUrl}/internal/chatbot/storefront/sessions/${sessionId}/messages`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            Authorization: customerJwt,
            'x-internal-secret': internalSecret,
          },
          body: JSON.stringify({ message: prompt, userId: customerId }),
        },
      );
      expect(msgRes.status).toBe(200);
      const body = (await msgRes.json()) as {
        data: {
          session: { status: string };
          escalated: boolean;
          handoverEvent: unknown;
          chatResponse: {
            guardrailBlocked: boolean;
            securityFlags?: { matchedRules?: string[] };
          };
        };
      };

      expect(body.data.chatResponse.guardrailBlocked).toBe(true);
      expect(body.data.chatResponse.securityFlags?.matchedRules).toContain(
        'STOREFRONT_MANAGEMENT_BI_REFUSAL',
      );
      expect(body.data.escalated).toBe(false);
      expect(body.data.handoverEvent).toBeNull();
      expect(body.data.session.status).toBe(ChatSessionStatus.ACTIVE);
    }
  });

  it('parseLiveProductRow() returns empty inStockSizes [] for sold-out products instead of falling back to all sizes or S/M/L', () => {
    const soldOutWithSkus = parseLiveProductRow({
      id: 'prod-soldout-1',
      slug: 'dam-lua-het-hang',
      name: 'Đầm Lụa Tơ Tằm Giới Hạn',
      variants: [
        {
          id: 'var-1',
          colorName: 'Trắng Ngà',
          skus: [
            { sizeCode: 'S', availableQty: 0, basePriceVnd: 2_890_000 },
            { sizeCode: 'M', availableQty: 0, basePriceVnd: 2_890_000 },
            { sizeCode: 'L', inStock: false, availableQty: 0, basePriceVnd: 2_890_000 },
          ],
        },
      ],
    });
    expect(soldOutWithSkus).not.toBeNull();
    expect(soldOutWithSkus?.inStockSizes).toEqual([]);

    const soldOutNoVariants = parseLiveProductRow({
      id: 'prod-soldout-2',
      slug: 'ao-tweed-het-hang',
      name: 'Áo Khoác Tweed Cổ Điển',
      variants: [],
      inStockSizes: [],
      minPriceVnd: 3_200_000,
    });
    expect(soldOutNoVariants).not.toBeNull();
    expect(soldOutNoVariants?.inStockSizes).toEqual([]);

    const partialStock = parseLiveProductRow({
      id: 'prod-partial-1',
      slug: 'ao-blazer-con-m',
      name: 'Áo Blazer Linen',
      variants: [
        {
          id: 'var-2',
          skus: [
            { sizeCode: 'S', availableQty: 0, basePriceVnd: 2_450_000 },
            { sizeCode: 'M', availableQty: 4, basePriceVnd: 2_450_000 },
          ],
        },
      ],
    });
    expect(partialStock?.inStockSizes).toEqual([SizeCode.M]);
  });

  it('get_customer_orders_and_rma_status includes x-portal-scope: STOREFRONT when calling BFF order lookup', async () => {
    const customerJwt = makeUnsignedTestJwt({ sub: 'cust-order-1', roles: [Role.CUSTOMER] });
    const caller = {
      bearerToken: customerJwt,
      userId: 'cust-order-1',
      roles: [Role.CUSTOMER],
      correlationId: 'corr-order-scope-test',
    };

    const result = await app.harness.jwtContext.run(caller, async () =>
      app.executors.getCustomerOrdersAndRmaStatus(
        { orderCode: 'ORD-2026-000001', limit: 5 },
        caller,
      ),
    );

    expect(result.authenticated).toBe(true);
    expect(result.orders.length).toBe(1);
    expect(result.orders[0].orderCode).toBe('ORD-2026-000001');
    expect(receivedOrderLookupRequests.length).toBeGreaterThanOrEqual(1);
    const lastReq = receivedOrderLookupRequests[receivedOrderLookupRequests.length - 1];
    expect(lastReq.path).toBe('/bff/v1/storefront/orders/ORD-2026-000001');
    expect(lastReq.portalScopeHeader).toBe('STOREFRONT');
    expect(lastReq.authHeader).toBe(customerJwt);
  });

  it('hard-locks mcp-copilot:4010 routes behind x-internal-secret (only /health and /ready stay open) and blocks unauthenticated /mcp/invoke role elevation', async () => {
    // /health and /ready MUST remain open without x-internal-secret
    const healthRes = await fetch(`${mcpBaseUrl}/health`);
    expect(healthRes.status).toBe(200);
    const readyRes = await fetch(`${mcpBaseUrl}/ready`);
    expect(readyRes.status).toBe(200);

    const protectedEndpoints: Array<{ method: 'GET' | 'POST'; path: string; body?: unknown }> = [
      { method: 'POST', path: '/mcp/invoke', body: { prompt: 'hello' } },
      { method: 'POST', path: '/v1/copilot/chat', body: { message: 'hello', portal: 'STOREFRONT' } },
      { method: 'POST', path: '/chat', body: { message: 'hello', portal: 'STOREFRONT' } },
      { method: 'GET', path: '/v1/copilot/ops/metrics' },
      { method: 'GET', path: '/v1/copilot/tools' },
      { method: 'GET', path: '/mcp/tools' },
    ];

    for (const ep of protectedEndpoints) {
      // Missing x-internal-secret -> 401
      const missingRes = await fetch(`${mcpBaseUrl}${ep.path}`, {
        method: ep.method,
        headers: ep.body ? { 'Content-Type': 'application/json' } : undefined,
        body: ep.body ? JSON.stringify(ep.body) : undefined,
      });
      expect(missingRes.status, `Expected 401 for missing secret on ${ep.method} ${ep.path}`).toBe(401);

      // Invalid x-internal-secret -> 403
      const invalidRes = await fetch(`${mcpBaseUrl}${ep.path}`, {
        method: ep.method,
        headers: {
          'x-internal-secret': 'wrong-secret-attempt',
          ...(ep.body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: ep.body ? JSON.stringify(ep.body) : undefined,
      });
      expect(invalidRes.status, `Expected 403 for invalid secret on ${ep.method} ${ep.path}`).toBe(403);
    }

    // Valid x-internal-secret allows ops & tool listing
    const metricsOk = await fetch(`${mcpBaseUrl}/v1/copilot/ops/metrics`, {
      headers: { 'x-internal-secret': internalSecret },
    });
    expect(metricsOk.status).toBe(200);
    const toolsOk = await fetch(`${mcpBaseUrl}/v1/copilot/tools`, {
      headers: { 'x-internal-secret': internalSecret },
    });
    expect(toolsOk.status).toBe(200);

    // /mcp/invoke with valid x-internal-secret MUST still block unauthenticated payload.caller role elevation
    const escalateRes = await fetch(`${mcpBaseUrl}/mcp/invoke`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-secret': internalSecret,
      },
      body: JSON.stringify({
        toolName: 'create_purchase_order_draft',
        scope: 'ADMIN',
        caller: { userId: 'attacker', roles: [Role.SUPER_ADMIN] },
      }),
    });
    expect(escalateRes.status).toBe(403);
  });

  it('requestHandover() returns realtimeBroadcasted: true when HTTP push to /internal/realtime/chat-event succeeds', async () => {
    const customerId = `cust_ho_${randomUUID().slice(0, 8)}`;
    const customerJwt = makeUnsignedTestJwt({ sub: customerId, roles: [Role.CUSTOMER] });

    const createRes = await fetch(`${mcpBaseUrl}/internal/chatbot/storefront/sessions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: customerJwt,
        'x-internal-secret': internalSecret,
      },
      body: JSON.stringify({ userId: customerId }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { data: { session: { id: string } } };
    const sessionId = created.data.session.id;

    const beforeCount = receivedRealtimeEvents.length;
    const handoverRes = await fetch(
      `${mcpBaseUrl}/internal/chatbot/storefront/sessions/${sessionId}/handover`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: customerJwt,
          'x-internal-secret': internalSecret,
        },
        body: JSON.stringify({
          userId: customerId,
          reason: 'Cần tư vấn chỉnh sửa số đo trực tiếp',
        }),
      },
    );
    expect(handoverRes.status).toBe(200);
    const handoverJson = (await handoverRes.json()) as {
      data: {
        session: { status: string };
        realtimeBroadcasted: boolean;
      };
    };

    expect(handoverJson.data.session.status).toBe(ChatSessionStatus.ESCALATED_TO_HUMAN);
    expect(handoverJson.data.realtimeBroadcasted).toBe(true);
    const newEvents = receivedRealtimeEvents.slice(beforeCount);
    expect(newEvents.length).toBe(1);
    expect(newEvents[0].secretHeader).toBe(internalSecret);
    expect(newEvents[0].body.event).toBe('chat:handover:requested');
  });

  it('[SEC-AI-01] rejects forged/unsigned privileged JWTs with 401 and cryptographically verifies RS256 JWTs against AUTH_SERVICE_URL JWKS', async () => {
    // 1. Default server without JWKS MUST reject forged unsigned SUPER_ADMIN JWT & alg:none JWT with 401
    const forgedAdminJwt = makeUnsignedTestJwt({
      sub: 'attacker-admin',
      roles: [Role.SUPER_ADMIN],
    });
    const algNoneHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString(
      'base64url',
    );
    const algNoneBody = Buffer.from(
      JSON.stringify({ sub: 'attacker-none', roles: [Role.SUPER_ADMIN] }),
    ).toString('base64url');
    const algNoneJwt = `Bearer ${algNoneHeader}.${algNoneBody}.`;

    for (const forgedToken of [forgedAdminJwt, algNoneJwt]) {
      const invokeRes = await fetch(`${mcpBaseUrl}/mcp/invoke`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-secret': internalSecret,
          Authorization: forgedToken,
        },
        body: JSON.stringify({
          prompt: 'Thống kê doanh thu',
          scope: 'ADMIN',
        }),
      });
      expect(invokeRes.status).toBe(401);

      const ragRes = await fetch(`${mcpBaseUrl}/internal/rag/documents`, {
        method: 'GET',
        headers: {
          'x-internal-secret': internalSecret,
          Authorization: forgedToken,
        },
      });
      expect(ragRes.status).toBe(401);
    }

    // 2. Spin up a real RS256 JWKS server and verify cryptographic signature enforcement
    const validKeyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const rogueKeyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwkPublic = validKeyPair.publicKey.export({ format: 'jwk' });
    const kid = 'mcp-sec-ai-01-kid-1';

    const signRs256Jwt = (
      payload: Record<string, unknown>,
      privateKey: KeyObject,
      headerKid: string = kid,
    ): string => {
      const headerB64 = Buffer.from(
        JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: headerKid }),
      ).toString('base64url');
      const bodyB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
      const sig = sign(
        'RSA-SHA256',
        Buffer.from(`${headerB64}.${bodyB64}`, 'utf8'),
        privateKey,
      ).toString('base64url');
      return `Bearer ${headerB64}.${bodyB64}.${sig}`;
    };

    const jwksServer = createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/.well-known/jwks.json') {
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            keys: [{ ...jwkPublic, kid, use: 'sig', alg: 'RS256' }],
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });

    await new Promise<void>((resolveListen) => {
      jwksServer.listen(0, '127.0.0.1', () => resolveListen());
    });
    const jwksAddr = jwksServer.address() as AddressInfo;
    const jwksDataDir = resolve(
      import.meta.dirname,
      '../../../.project-data/tmp',
      `mcp-sec-jwks-${randomUUID().slice(0, 8)}`,
    );
    mkdirSync(jwksDataDir, { recursive: true });

    const baseCfg = loadConfig();
    const jwksApp = createMcpCopilotServer({
      ...baseCfg,
      port: 0,
      host: '127.0.0.1',
      bffUrl: mockBffUrl,
      authServiceUrl: `http://127.0.0.1:${jwksAddr.port}`,
      ragVectorDatabaseUrl: '',
      ragDataDirRoot: jwksDataDir,
      ragDbName: 'rag_vector_db_jwks_test',
      ollamaOfflineMode: true,
      internalServiceSecret: internalSecret,
      piiEncryptionSecret: 'jwks-sec-aes256gcm-key-2026',
      piiRetentionIntervalMs: 0,
    });

    try {
      await jwksApp.ragService.initPersistence();
      await new Promise<void>((resolveListen) => {
        jwksApp.server.listen(0, '127.0.0.1', () => resolveListen());
      });
      const jwksMcpUrl = `http://127.0.0.1:${(jwksApp.server.address() as AddressInfo).port}`;
      const nowSec = Math.floor(Date.now() / 1000);

      // Valid RS256-signed SUPER_ADMIN JWT -> accepted (200)
      const validSignedAdminJwt = signRs256Jwt(
        {
          sub: 'verified-admin-1',
          roles: [Role.SUPER_ADMIN],
          mfaVerified: true,
          iat: nowSec - 10,
          exp: nowSec + 600,
        },
        validKeyPair.privateKey,
      );
      const validRes = await fetch(`${jwksMcpUrl}/v1/copilot/feedback/export`, {
        headers: {
          'x-internal-secret': internalSecret,
          Authorization: validSignedAdminJwt,
        },
      });
      expect(validRes.status).toBe(200);

      // Forged JWT signed by rogue key -> rejected (401)
      const rogueSignedJwt = signRs256Jwt(
        {
          sub: 'rogue-admin-1',
          roles: [Role.SUPER_ADMIN],
          iat: nowSec - 10,
          exp: nowSec + 600,
        },
        rogueKeyPair.privateKey,
      );
      const rogueRes = await fetch(`${jwksMcpUrl}/v1/copilot/feedback/export`, {
        headers: {
          'x-internal-secret': internalSecret,
          Authorization: rogueSignedJwt,
        },
      });
      expect(rogueRes.status).toBe(401);

      // Expired RS256 JWT -> rejected (401)
      const expiredSignedJwt = signRs256Jwt(
        {
          sub: 'expired-admin-1',
          roles: [Role.SUPER_ADMIN],
          iat: nowSec - 1200,
          exp: nowSec - 60,
        },
        validKeyPair.privateKey,
      );
      const expiredRes = await fetch(`${jwksMcpUrl}/v1/copilot/feedback/export`, {
        headers: {
          'x-internal-secret': internalSecret,
          Authorization: expiredSignedJwt,
        },
      });
      expect(expiredRes.status).toBe(401);

      // Unsigned forged JWT against JWKS-enabled server -> rejected (401)
      const unsignedRes = await fetch(`${jwksMcpUrl}/v1/copilot/feedback/export`, {
        headers: {
          'x-internal-secret': internalSecret,
          Authorization: forgedAdminJwt,
        },
      });
      expect(unsignedRes.status).toBe(401);

      // [#15-bff-auth] RS256-signed JWT MISSING `exp` claim -> rejected (401) by McpJwtVerifier
      const missingExpJwt = signRs256Jwt(
        {
          sub: 'no-exp-admin-1',
          roles: [Role.SUPER_ADMIN],
          mfaVerified: true,
          iat: nowSec - 10,
        },
        validKeyPair.privateKey,
      );
      const missingExpRes = await fetch(`${jwksMcpUrl}/v1/copilot/feedback/export`, {
        headers: {
          'x-internal-secret': internalSecret,
          Authorization: missingExpJwt,
        },
      });
      expect(missingExpRes.status).toBe(401);

      // Direct McpJwtVerifier unit check: rejects missing or non-finite `exp`
      const directVerifier = new McpJwtVerifier({
        staticPublicKeys: { [kid]: validKeyPair.publicKey },
      });
      const noExpVerdict = await directVerifier.verifyBearerJwt(missingExpJwt);
      expect(noExpVerdict.valid).toBe(false);
      expect(noExpVerdict.reason).toBe('JWT_MISSING_EXP');

      // [#15-bff-auth] Direct :4010 admin calls reject MFA-required roles without `mfaVerified: true` (403 MFA_REQUIRED)
      for (const mfaRole of [Role.SUPER_ADMIN, Role.WAREHOUSE_MANAGER]) {
        const preMfaJwt = signRs256Jwt(
          {
            sub: `pre-mfa-${mfaRole}`,
            roles: [mfaRole],
            mfaVerified: false,
            iat: nowSec - 10,
            exp: nowSec + 600,
          },
          validKeyPair.privateKey,
        );

        const chatBlocked = await fetch(`${jwksMcpUrl}/v1/copilot/chat`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-internal-secret': internalSecret,
            Authorization: preMfaJwt,
          },
          body: JSON.stringify({ portal: 'ADMIN_PORTAL', message: 'Thống kê doanh thu' }),
        });
        expect(chatBlocked.status).toBe(403);
        const chatErr = (await chatBlocked.json()) as { error?: { code?: string } };
        expect(chatErr.error?.code).toBe(ErrorCode.MFA_REQUIRED);

        const invokeBlocked = await fetch(`${jwksMcpUrl}/mcp/invoke`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-internal-secret': internalSecret,
            Authorization: preMfaJwt,
          },
          body: JSON.stringify({ prompt: 'Thống kê doanh thu', scope: 'ADMIN' }),
        });
        expect(invokeBlocked.status).toBe(403);
        const invokeErr = (await invokeBlocked.json()) as { error?: { code?: string } };
        expect(invokeErr.error?.code).toBe(ErrorCode.MFA_REQUIRED);
      }
    } finally {
      await new Promise<void>((resolveClose) => jwksApp.server.close(() => resolveClose()));
      await jwksApp.close();
      await new Promise<void>((resolveClose) => jwksServer.close(() => resolveClose()));
      rmSync(jwksDataDir, { recursive: true, force: true });
    }
  });

  it('[#10-bff-mcp] boundedMapSet & RedisSemanticCache fallback Maps strictly enforce maxEntries cap under max+50 insertions', async () => {
    const cap = 20;
    const m = new Map<string, number>();
    for (let i = 0; i < cap + 50; i += 1) {
      boundedMapSet(m, `k-${i}`, i, cap);
      expect(m.size).toBeLessThanOrEqual(cap);
    }
    expect(m.size).toBe(cap);
    expect(m.has('k-0')).toBe(false);
    expect(m.has(`k-${cap + 49}`)).toBe(true);

    // Offline RedisSemanticCache agentWipFallback (cap 1024) never exceeds 1024 on 1024 + 50 inserts
    const offlineCache = new RedisSemanticCache('');
    for (let i = 0; i < 1_024 + 50; i += 1) {
      await offlineCache.setAgentWipCount(`agent-${i}`, i % 5);
    }
    const wipMap = (offlineCache as unknown as { agentWipFallback: Map<string, unknown> })
      .agentWipFallback;
    expect(wipMap.size).toBeLessThanOrEqual(1_024);
    expect(wipMap.size).toBe(1_024);
    expect(wipMap.has('agent-0')).toBe(false);
    expect(wipMap.has('agent-1073')).toBe(true);
  });

  it('reuses a single persistent authenticated TCP connection across Redis commands and auto-reconnects after socket drop', async () => {
    let connectionCount = 0;
    let authCount = 0;
    const kv = new Map<string, string>();
    const activeSockets = new Set<Socket>();

    const mockRedis = createNetServer((sock) => {
      connectionCount += 1;
      activeSockets.add(sock);
      sock.on('close', () => activeSockets.delete(sock));
      let buf = '';
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        while (buf.startsWith('*')) {
          const lines = buf.split('\r\n');
          const argc = Number.parseInt(lines[0]!.slice(1), 10);
          if (lines.length < 1 + argc * 2 + 1) break;
          const args: string[] = [];
          for (let i = 0; i < argc; i += 1) {
            args.push(lines[2 + i * 2]!);
          }
          const consumed = lines.slice(0, 1 + argc * 2).join('\r\n') + '\r\n';
          buf = buf.slice(consumed.length);
          const cmd = args[0]!.toUpperCase();
          if (cmd === 'AUTH') {
            authCount += 1;
            sock.write('+OK\r\n');
          } else if (cmd === 'PING') {
            sock.write('+PONG\r\n');
          } else if (cmd === 'SET') {
            kv.set(args[1]!, args[2]!);
            sock.write('+OK\r\n');
          } else if (cmd === 'GET') {
            const val = kv.get(args[1]!);
            if (val === undefined) sock.write('$-1\r\n');
            else sock.write(`$${Buffer.byteLength(val, 'utf8')}\r\n${val}\r\n`);
          } else {
            sock.write('+OK\r\n');
          }
        }
      });
    });

    await new Promise<void>((r) => mockRedis.listen(0, '127.0.0.1', () => r()));
    const port = (mockRedis.address() as AddressInfo).port;
    const cache = new RedisSemanticCache(`redis://:testpass@127.0.0.1:${port}`, 120);

    try {
      const p1 = await cache.ping();
      expect(p1.reachable).toBe(true);
      await cache.setJson('k1', { ok: 1 });
      await cache.setJson('k2', { ok: 2 });
      const [g1, g2] = await Promise.all([
        cache.getJson<{ ok: number }>('k1'),
        cache.getJson<{ ok: number }>('k2'),
      ]);
      expect(g1).toEqual({ value: { ok: 1 }, backend: 'redis' });
      expect(g2).toEqual({ value: { ok: 2 }, backend: 'redis' });
      expect(connectionCount).toBe(1);
      expect(authCount).toBe(1);

      // Simulate server dropping socket -> next command cleanly reconnects once
      for (const s of activeSockets) s.destroy();
      await new Promise((r) => setTimeout(r, 15));

      const gAfterDrop = await cache.getJson<{ ok: number }>('k1');
      expect(gAfterDrop).toEqual({ value: { ok: 1 }, backend: 'redis' });
      expect(connectionCount).toBe(2);
      expect(authCount).toBe(2);
    } finally {
      cache.close();
      for (const s of activeSockets) s.destroy();
      await new Promise<void>((r) => mockRedis.close(() => r()));
    }
  });

  it('[R2-H02, R2-M02 & R2-L06d] blocks MCP tool on revoked JWT permission, blocks cross-staff HITL write IDOR & pre-MFA on /internal/copilot/*, and prioritizes JWT/headers over body.userId', async () => {
    const validKeyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwkPublic = validKeyPair.publicKey.export({ format: 'jwk' });
    const kid = 'mcp-r2-sec-kid-1';
    const nowSec = Math.floor(Date.now() / 1000);
    const signRs256Jwt = (payload: Record<string, unknown>): string => {
      const headerB64 = Buffer.from(
        JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }),
      ).toString('base64url');
      const bodyB64 = Buffer.from(
        JSON.stringify({ iat: nowSec - 10, exp: nowSec + 600, ...payload }),
      ).toString('base64url');
      const sig = sign(
        'RSA-SHA256',
        Buffer.from(`${headerB64}.${bodyB64}`, 'utf8'),
        validKeyPair.privateKey,
      ).toString('base64url');
      return `Bearer ${headerB64}.${bodyB64}.${sig}`;
    };

    const jwksServer = createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/.well-known/jwks.json') {
        res.statusCode = 200;
        res.end(JSON.stringify({ keys: [{ ...jwkPublic, kid, use: 'sig', alg: 'RS256' }] }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
    await new Promise<void>((r) => jwksServer.listen(0, '127.0.0.1', () => r()));
    const jwksPort = (jwksServer.address() as AddressInfo).port;
    const r2DataDir = resolve(
      import.meta.dirname,
      '../../../.project-data/tmp',
      `mcp-r2-jwks-${randomUUID().slice(0, 8)}`,
    );
    mkdirSync(r2DataDir, { recursive: true });

    const r2App = createMcpCopilotServer({
      ...loadConfig(),
      port: 0,
      host: '127.0.0.1',
      bffUrl: mockBffUrl,
      authServiceUrl: `http://127.0.0.1:${jwksPort}`,
      ragVectorDatabaseUrl: '',
      ragDataDirRoot: r2DataDir,
      ragDbName: 'rag_vector_db_r2_sec',
      ollamaOfflineMode: true,
      internalServiceSecret: internalSecret,
      piiEncryptionSecret: 'r2-sec-aes256gcm-key-2026',
      piiRetentionIntervalMs: 0,
    });

    try {
      await r2App.ragService.initPersistence();
      await new Promise<void>((r) => r2App.server.listen(0, '127.0.0.1', () => r()));
      const r2BaseUrl = `http://127.0.0.1:${(r2App.server.address() as AddressInfo).port}`;

      // 1) R2-H02: CATALOG_AI_OPERATOR with CATALOG_MEDIA_PROCESS revoked in JWT permissions -> 403 on /mcp/invoke
      const revokedToolJwt = signRs256Jwt({
        sub: 'catalog-op-revoked-01',
        roles: [Role.CATALOG_AI_OPERATOR],
        permissions: [Permission.COPILOT_ACCESS, Permission.CATALOG_PRODUCT_READ],
        mfaVerified: true,
      });
      const invokeRevokedRes = await fetch(`${r2BaseUrl}/mcp/invoke`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: revokedToolJwt,
          'x-internal-secret': internalSecret,
        },
        body: JSON.stringify({
          toolName: 'validate_and_process_garment_image',
          scope: 'ADMIN',
          arguments: {
            productId: 'prod-01',
            bucket: 'atelier-garments',
            objectKey: 'garments/prod-01/flat.webp',
          },
        }),
      });
      expect(invokeRevokedRes.status).toBe(403);

      // 2) R2-M02: Pre-MFA SUPER_ADMIN blocked on /internal/copilot/sessions (403 MFA_REQUIRED)
      const preMfaSuperJwt = signRs256Jwt({
        sub: 'super-pre-mfa-r2',
        roles: [Role.SUPER_ADMIN],
        mfaVerified: false,
      });
      const preMfaRes = await fetch(`${r2BaseUrl}/internal/copilot/sessions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: preMfaSuperJwt,
          'x-internal-secret': internalSecret,
        },
        body: JSON.stringify({ title: 'Blocked pre-MFA session' }),
      });
      expect(preMfaRes.status).toBe(403);
      const preMfaJson = (await preMfaRes.json()) as { error?: { code?: string } };
      expect(preMfaJson.error?.code).toBe(ErrorCode.MFA_REQUIRED);

      // 3) R2-M02: Cross-Staff HITL Write IDOR blocked (CATALOG_AI_OPERATOR cannot mutate SUPER_ADMIN session HITL)
      const superMfaJwt = signRs256Jwt({
        sub: 'super-owner-r2',
        roles: [Role.SUPER_ADMIN],
        mfaVerified: true,
      });
      const createSuperSess = await fetch(`${r2BaseUrl}/internal/copilot/sessions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: superMfaJwt,
          'x-internal-secret': internalSecret,
        },
        body: JSON.stringify({ title: 'Super Admin Private HITL Session' }),
      });
      expect(createSuperSess.status).toBe(201);
      const superSessId = (
        (await createSuperSess.json()) as { data: { session: { id: string } } }
      ).data.session.id;

      const otherStaffJwt = signRs256Jwt({
        sub: 'catalog-staff-other-r2',
        roles: [Role.CATALOG_AI_OPERATOR],
        permissions: [Permission.COPILOT_ACCESS],
        mfaVerified: true,
      });
      const crossHitlRes = await fetch(
        `${r2BaseUrl}/internal/copilot/sessions/${encodeURIComponent(superSessId)}/hitl-decision`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: otherStaffJwt,
            'x-internal-secret': internalSecret,
          },
          body: JSON.stringify({
            decision: 'APPROVED',
            decidedBy: 'super-owner-r2',
          }),
        },
      );
      expect(crossHitlRes.status).toBe(403);

      // 4) R2-M02: Non-admin caller rejected on /v1/copilot/ops/metrics and /internal/admin/ai-proposals
      const customerJwt = signRs256Jwt({
        sub: 'cust-probe-metrics',
        roles: [Role.CUSTOMER],
      });
      const custMetricsRes = await fetch(`${r2BaseUrl}/v1/copilot/ops/metrics`, {
        headers: {
          Authorization: customerJwt,
          'x-internal-secret': internalSecret,
        },
      });
      expect(custMetricsRes.status).toBe(403);

      const custPropRes = await fetch(`${r2BaseUrl}/internal/admin/ai-proposals`, {
        headers: {
          Authorization: customerJwt,
          'x-internal-secret': internalSecret,
        },
      });
      expect(custPropRes.status).toBe(403);

      // 5) R2-L06d: Storefront session creation & crypto-shred prioritize verified headers/JWT over forged body fields
      const spoofedSessRes = await fetch(`${r2BaseUrl}/internal/chatbot/storefront/sessions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-secret': internalSecret,
          'x-user-id': 'verified-header-user-01',
        },
        body: JSON.stringify({
          userId: 'forged-body-victim-99',
          title: 'Kiểm tra ưu tiên header userId',
        }),
      });
      expect(spoofedSessRes.status).toBe(201);
      const spoofedSessBody = (await spoofedSessRes.json()) as {
        data: { session: { id: string; userId: string } };
      };
      expect(spoofedSessBody.data.session.userId).toBe('verified-header-user-01');

      const forgedMfaShredRes = await fetch(
        `${r2BaseUrl}/internal/chat/sessions/${encodeURIComponent(spoofedSessBody.data.session.id)}/crypto-shred`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-internal-secret': internalSecret,
            Authorization: preMfaSuperJwt,
            'x-audit-log-id': 'aud_forged_mfa_01',
          },
          body: JSON.stringify({
            mfaVerified: true,
            reason: 'Thử giả mạo mfaVerified qua body JSON',
          }),
        },
      );
      expect([400, 403]).toContain(forgedMfaShredRes.status);
    } finally {
      await new Promise<void>((r) => r2App.server.close(() => r()));
      await r2App.ragService.close();
      await new Promise<void>((r) => jwksServer.close(() => r()));
      rmSync(r2DataDir, { recursive: true, force: true });
    }
  });
});
