import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChatSessionStatus, Role, SizeCode } from '@atelier/contracts';
import { loadConfig } from './config.js';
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
    process.cwd(),
    '../../.project-data/tmp',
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
});
