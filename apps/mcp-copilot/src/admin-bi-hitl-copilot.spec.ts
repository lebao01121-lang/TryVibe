import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN_OUT_OF_SCOPE_GUIDANCE_VI } from '@atelier/ai-harness';
import {
  AdminAiProposalStatus,
  BiGmroiBand,
  CopilotActionCardType,
  CopilotChartType,
  CopilotGroundingStatus,
  ErrorCode,
  McpToolName,
  Role,
} from '@atelier/contracts';
import { loadConfig } from './config.js';
import { createMcpCopilotServer, type McpCopilotApp } from './server.js';

function makeUnsignedTestJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `Bearer ${header}.${body}.sig-admin-bi-hitl-spec`;
}

function collectKeyPaths(value: unknown, prefix = ''): string[] {
  if (!value || typeof value !== 'object') return [];
  if (Array.isArray(value)) {
    return value.flatMap((item, idx) => collectKeyPaths(item, `${prefix}[${idx}]`));
  }
  const out: string[] = [];
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const next = prefix ? `${prefix}.${k}` : k;
    out.push(next);
    out.push(...collectKeyPaths(v, next));
  }
  return out;
}

describe('Admin AI Copilot Phase 2B — Inline BI Charts, Zero-Mutation HITL Proposals & F5 Persistence', () => {
  const testDataDir = resolve(
    process.cwd(),
    '../../.project-data/tmp',
    `admin-bi-hitl-spec-${randomUUID().slice(0, 8)}`,
  );
  const internalSecret = 'admin-bi-hitl-test-secret';

  let mockBffServer: Server;
  let mockBffUrl: string;
  let app: McpCopilotApp;
  let mcpBaseUrl: string;

  let bffMutatingRequestsCount = 0;
  let simulateZeroOrdersWindow = false;
  const recordedBffRequests: Array<{ method: string; path: string; authHeader: string }> = [];

  const SUP_A_ID = '11111111-1111-4111-8111-111111111111';
  const SKU_FAST_CODE = 'AT-AOBLLI-C1-M';
  const SKU_TIGHT_CODE = 'AT-TIGHT-C1-XS';

  beforeAll(async () => {
    mkdirSync(testDataDir, { recursive: true });

    mockBffServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const method = (req.method ?? 'GET').toUpperCase();
      for await (const _chunk of req) {
        // drain request body if any
      }

      if (method !== 'GET' && !url.pathname.startsWith('/internal/realtime/')) {
        bffMutatingRequestsCount += 1;
      }
      recordedBffRequests.push({
        method,
        path: `${url.pathname}${url.search}`,
        authHeader: String(req.headers.authorization ?? ''),
      });

      res.setHeader('Content-Type', 'application/json; charset=utf-8');

      if (method === 'GET' && url.pathname === '/api/v1/admin/bi/top-selling-products') {
        if (simulateZeroOrdersWindow) {
          res.statusCode = 200;
          res.end(
            JSON.stringify({
              success: true,
              data: {
                totalValidOrders: 0,
                totalUnitsSold: 0,
                totalNetRevenueVnd: 0,
                items: [],
              },
            }),
          );
          return;
        }
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            success: true,
            data: {
              totalValidOrders: 14,
              totalUnitsSold: 22,
              totalNetRevenueVnd: 39_600_000,
              items: [
                {
                  skuId: 'sku-fast-01',
                  skuCode: SKU_FAST_CODE,
                  productId: 'prod-blazer-01',
                  productName: 'Áo Blazer Linen Dáng Suông',
                  categoryName: 'Áo khoác',
                  sizeCode: 'M',
                  unitsSold: 15,
                  orderCount: 10,
                  netRevenueVnd: 27_000_000,
                  realizedCogsVnd: 11_100_000,
                  grossProfitVnd: 15_900_000,
                  grossMarginPct: 58.89,
                  availableQty: 2,
                  ropUnits: 12,
                },
                {
                  skuId: 'sku-silk-02',
                  skuCode: 'AT-SMLUA-C1-S',
                  productId: 'prod-silk-02',
                  productName: 'Áo Sơ Mi Lụa Tơ Tằm',
                  categoryName: 'Áo sơ mi',
                  sizeCode: 'S',
                  unitsSold: 7,
                  orderCount: 4,
                  netRevenueVnd: 12_600_000,
                  realizedCogsVnd: 5_600_000,
                  grossProfitVnd: 7_000_000,
                  grossMarginPct: 55.56,
                  availableQty: 24,
                  ropUnits: 6,
                },
              ],
            },
          }),
        );
        return;
      }

      if (method === 'GET' && url.pathname === '/api/v1/admin/bi/pnl-waterfall') {
        // Fallback source for revenue-pnl-chart when /api/v1/admin/bi/revenue-pnl-chart returns 404
        const dateFrom = url.searchParams.get('dateFrom') ?? '2026-12-14';
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            success: true,
            data: {
              totalValidOrders: 28,
              gmvVnd: 56_000_000,
              discountVnd: 4_000_000,
              refundRmaVnd: 2_000_000,
              netRevenueVnd: 50_000_000,
              realizedCogsVnd: 21_000_000,
              grossProfitVnd: 29_000_000,
              dailySeries: [
                {
                  date: dateFrom,
                  netRevenueVnd: 14_000_000,
                  grossProfitVnd: 8_200_000,
                  orderCount: 8,
                },
              ],
            },
          }),
        );
        return;
      }

      if (method === 'GET' && url.pathname === '/api/v1/admin/bi/operational-bottlenecks') {
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            success: true,
            data: {
              delayedOrdersCount: 3,
              pendingRmaCount: 2,
              lowStockFastMoversCount: 1,
              deadStockCount: 1,
              delayedOrders: [{ orderCode: 'ORD-SLA-01', hoursDelayed: 31 }],
              pendingRmas: [{ rmaCode: 'RMA-9901', orderCode: 'ORD-9901' }],
              lowStockSkus: [{ skuCode: SKU_FAST_CODE, availableQty: 2 }],
              deadStockSkus: [{ skuCode: SKU_TIGHT_CODE, availableQty: 8 }],
            },
          }),
        );
        return;
      }

      if (method === 'GET' && url.pathname === '/api/v1/admin/bi/nhap-ai-inputs') {
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            success: true,
            data: {
              items: [
                {
                  skuId: 'sku-fast-01',
                  skuCode: SKU_FAST_CODE,
                  productId: 'prod-blazer-01',
                  productName: 'Áo Blazer Linen Dáng Suông',
                  sizeCode: 'M',
                  warehouseCode: 'WH_HN_CENTRAL',
                  availableQty: 2,
                  inTransitQty: 0,
                  openPoQty: 0,
                  avgDailySales: 2.0,
                  sigmaDailyDemand: 0.5,
                  ropUnits: 12,
                  doiDays: 1.0,
                  strPct: 79.0,
                  leadTimeDays: 5,
                  zScore: 1.65,
                  gmroi: 3.2,
                  gmroiBand: BiGmroiBand.EXCELLENT,
                  weightedAvgCostVnd: 720_000,
                  tryonCount7d: 20,
                  tryonToCartRatePct: 50,
                  tryonToOrderRatePct: 18,
                  suppliers: [
                    {
                      supplierId: SUP_A_ID,
                      supplierCode: 'SUP-A-SILK',
                      supplierName: 'Nhà Máy Dệt Kim Nam Việt (SLA A)',
                      slaTier: 'A',
                      onTimeInFullPct: 98.0,
                      leadTimeDays: 5,
                      moq: 20,
                      isPreferred: true,
                      apBalanceDueVnd: 30_000_000,
                      apCreditLimitVnd: 500_000_000,
                      priceTiers: [{ minQty: 20, maxQty: 200, unitCostVnd: 620_000 }],
                    },
                  ],
                },
              ],
            },
          }),
        );
        return;
      }

      if (method === 'GET' && url.pathname === '/api/v1/admin/bi/inventory-health') {
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            success: true,
            data: {
              items: [
                {
                  skuId: 'sku-tight-01',
                  skuCode: SKU_TIGHT_CODE,
                  productId: 'prod-tight-01',
                  productName: 'Đầm Lụa Tơ Tằm (Lẻ Size XS)',
                  sizeCode: 'XS',
                  warehouseCode: 'WH_HN_CENTRAL',
                  availableQty: 8,
                  strPct: 12.0,
                  doiDays: 130,
                  agingQty: { days0To30: 0, days31To60: 0, days61To90: 3, days90Plus: 5 },
                  gmroi: 0.7,
                  gmroiBand: BiGmroiBand.LOW,
                  deadStockClearanceCandidate: true,
                  weightedAvgCostVnd: 1_200_000,
                  retailPriceVnd: 1_500_000,
                },
              ],
            },
          }),
        );
        return;
      }

      if (method === 'GET' && url.pathname === '/api/v1/admin/inventory/stock-levels') {
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            success: true,
            data: {
              items: [
                {
                  skuId: 'sku-fast-01',
                  skuCode: SKU_FAST_CODE,
                  productName: 'Áo Blazer Linen Dáng Suông',
                  warehouseCode: 'WH_HN_CENTRAL',
                  availableQty: 22,
                },
                {
                  skuId: 'sku-fast-01',
                  skuCode: SKU_FAST_CODE,
                  productName: 'Áo Blazer Linen Dáng Suông',
                  warehouseCode: 'WH_HCM_FLAGSHIP',
                  availableQty: 1,
                },
              ],
            },
          }),
        );
        return;
      }

      if (method === 'GET' && url.pathname === '/api/v1/admin/orders') {
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            success: true,
            data: {
              items: [
                {
                  id: 'ord-id-9901',
                  orderCode: 'ORD-9901',
                  grandTotalVnd: 1_900_000,
                  status: 'DELIVERED',
                },
              ],
            },
          }),
        );
        return;
      }

      if (
        method === 'GET' &&
        (url.pathname === '/api/v1/admin/procurement/suppliers' ||
          url.pathname === '/api/v1/admin/tryon/demand-summary' ||
          url.pathname === '/api/v1/admin/products' ||
          url.pathname === '/api/v1/admin/rma/stats')
      ) {
        res.statusCode = 200;
        res.end(JSON.stringify({ success: true, data: { items: [] } }));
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
    app = createMcpCopilotServer(
      {
        ...baseCfg,
        port: 0,
        host: '127.0.0.1',
        bffUrl: mockBffUrl,
        ragVectorDatabaseUrl: '',
        ragDataDirRoot: testDataDir,
        ragDbName: 'rag_vector_db_admin_bi_hitl_test',
        ollamaOfflineMode: true,
        allowUnsignedTestJwt: true,
        internalServiceSecret: internalSecret,
        piiEncryptionSecret: 'admin-bi-hitl-aes256gcm-key',
        piiRetentionIntervalMs: 0,
      },
      { disableHttpRealtimeCallback: true },
    );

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

  async function postAdminChat(
    message: string,
    roles: Role[],
    context?: Record<string, unknown>,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const token = makeUnsignedTestJwt({
      sub: `user-${roles[0]}`,
      roles,
      mfaVerified: true,
    });
    const res = await fetch(`${mcpBaseUrl}/v1/copilot/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: token,
        'x-internal-secret': internalSecret,
      },
      body: JSON.stringify({
        message,
        portal: 'ADMIN_PORTAL',
        ...(context ? { context } : {}),
      }),
    });
    const body = (await res.json()) as Record<string, unknown>;
    return { status: res.status, body };
  }

  it('1. resolves Vietnamese typo "trong 3 ngày gần đây sản phẩn nào bán chạy nhất" into HORIZONTAL_BAR chartPayload, TOOL_GROUNDED, Layer-5 cost redaction, and honest 0-order fallback', async () => {
    const adminRes = await postAdminChat(
      'trong 3 ngày gần đây sản phẩn nào bán chạy nhất',
      [Role.SUPER_ADMIN],
    );
    expect(adminRes.status).toBe(200);
    const data = adminRes.body.data as Record<string, unknown>;
    expect(data.groundingStatus).toBe(CopilotGroundingStatus.TOOL_GROUNDED);
    expect(String(data.reply)).not.toContain('NO_GROUNDED_EVIDENCE');
    expect(String(data.reply)).toContain(SKU_FAST_CODE);

    const chart = data.chartPayload as Record<string, unknown>;
    expect(chart).toBeDefined();
    expect(chart.chartType).toBe(CopilotChartType.HORIZONTAL_BAR);
    expect(chart.costDataRedacted).toBe(false);
    const points = chart.points as Array<Record<string, unknown>>;
    expect(points.length).toBe(2);
    expect(points[0]?.key).toBe(SKU_FAST_CODE);
    expect(points[0]?.primaryValue).toBe(15);
    expect(points[0]?.alertFlag).toBe(true);

    // Layer-5 Cost Redaction for CATALOG_AI_OPERATOR & ORDER_STAFF
    for (const nonCostRole of [Role.CATALOG_AI_OPERATOR, Role.ORDER_STAFF]) {
      const staffRes = await postAdminChat(
        'trong 3 ngày gần đây sản phẩn nào bán chạy nhất',
        [nonCostRole],
      );
      expect(staffRes.status).toBe(200);
      const staffData = staffRes.body.data as Record<string, unknown>;
      const staffChart = staffData.chartPayload as Record<string, unknown>;
      expect(staffChart.costDataRedacted).toBe(true);
      const staffKeyPaths = collectKeyPaths(staffData);
      for (const forbidden of ['grossProfitVnd', 'grossMarginPct', 'realizedCogsVnd']) {
        expect(
          staffKeyPaths.filter((p) => p === forbidden || p.endsWith(`.${forbidden}`)),
        ).toEqual([]);
      }
      expect(String(staffData.reply)).not.toContain('15.900.000');
    }

    // Honest 0-order window (items: [] -> 0 units, empty points, zero fabricated sales)
    simulateZeroOrdersWindow = true;
    try {
      const zeroRes = await postAdminChat(
        'trong 3 ngày gần đây sản phẩm nào bán chạy nhất',
        [Role.SUPER_ADMIN],
      );
      expect(zeroRes.status).toBe(200);
      const zeroData = zeroRes.body.data as Record<string, unknown>;
      expect(zeroData.groundingStatus).toBe(CopilotGroundingStatus.TOOL_GROUNDED);
      expect(String(zeroData.reply)).toContain('0 sản phẩm bán ra');
      const zeroChart = zeroData.chartPayload as Record<string, unknown>;
      expect((zeroChart.points as unknown[]).length).toBe(0);
    } finally {
      simulateZeroOrdersWindow = false;
    }
  });

  it('2. resolves "xuất biểu đồ doanh thu tuần vừa rồi" into 7-day Asia/Ho_Chi_Minh COMBO_BAR_LINE chartPayload with Layer-5 cost redaction', async () => {
    const res = await postAdminChat('xuất biểu đồ doanh thu tuần vừa rồi', [
      Role.SUPER_ADMIN,
    ]);
    expect(res.status).toBe(200);
    const data = res.body.data as Record<string, unknown>;
    expect(data.groundingStatus).toBe(CopilotGroundingStatus.TOOL_GROUNDED);
    expect(String(data.reply)).toContain('50.000.000₫');
    expect(String(data.reply)).toContain('29.000.000₫');

    const chart = data.chartPayload as Record<string, unknown>;
    expect(chart).toBeDefined();
    expect(chart.chartType).toBe(CopilotChartType.COMBO_BAR_LINE);
    const points = chart.points as Array<Record<string, unknown>>;
    // "tuần vừa rồi" MUST always populate all 7 consecutive days (Mon..Sun)
    expect(points.length).toBe(7);

    // CUSTOMER and ORDER_STAFF are strictly blocked 403 from Revenue/P&L Chart tool (DoD 3)
    for (const deniedRole of [Role.CUSTOMER, Role.ORDER_STAFF]) {
      const deniedRes = await postAdminChat('xuất biểu đồ doanh thu tuần vừa rồi', [
        deniedRole,
      ]);
      expect(deniedRes.status).toBe(403);
    }

    // CATALOG_AI_OPERATOR sees revenue chart but ZERO Moving WAC / COGS / Gross Margin
    const catalogRes = await postAdminChat('xuất biểu đồ doanh thu tuần vừa rồi', [
      Role.CATALOG_AI_OPERATOR,
    ]);
    expect(catalogRes.status).toBe(200);
    const catalogData = catalogRes.body.data as Record<string, unknown>;
    expect(String(catalogData.reply)).not.toContain('29.000.000₫');
    const catalogPoints = (
      (catalogData.chartPayload as Record<string, unknown>).points as Array<
        Record<string, unknown>
      >
    );
    expect(catalogPoints.every((pt) => pt.secondaryValue === null)).toBe(true);
  });

  it('3. executes all 5 Propose-Only HITL tools with ZERO autonomous POST/PATCH/PUT/DELETE to BFF, enforces Margin Guard >= 15%, and reflects pending count in operational bottlenecks', async () => {
    bffMutatingRequestsCount = 0;

    // 3.1 Restock PO proposal
    const poRes = await postAdminChat('📦 Đề xuất nhập bù mẫu sắp hết', [
      Role.SUPER_ADMIN,
    ]);
    expect(poRes.status).toBe(200);
    const poCard = (
      (poRes.body.data as Record<string, unknown>).actionCards as Array<
        Record<string, unknown>
      >
    )[0]!;
    expect(poCard.type).toBe(CopilotActionCardType.ADMIN_RESTOCK_PO_PROPOSAL);
    expect(poCard.status).toBe(AdminAiProposalStatus.PENDING_ADMIN_APPROVAL);
    expect(poCard.requires2fa).toBe(true);
    expect(String(poCard.approveEndpoint)).toMatch(
      /^\/api\/v1\/admin\/ai-proposals\/prop_[^/]+\/approve$/,
    );
    expect(String(poCard.rejectEndpoint)).toMatch(
      /^\/api\/v1\/admin\/ai-proposals\/prop_[^/]+\/reject$/,
    );

    // 3.2 Stock Transfer proposal
    const trfRes = await postAdminChat(
      `Đề xuất chuyển kho 8 sản phẩm ${SKU_FAST_CODE} từ kho Hà Nội sang kho HCM`,
      [Role.WAREHOUSE_MANAGER],
    );
    expect(trfRes.status).toBe(200);
    const trfCard = (
      (trfRes.body.data as Record<string, unknown>).actionCards as Array<
        Record<string, unknown>
      >
    )[0]!;
    expect(trfCard.type).toBe(CopilotActionCardType.ADMIN_STOCK_TRANSFER_PROPOSAL);
    expect(trfCard.requires2fa).toBe(true);
    const trfEditable = (trfCard.payload as Record<string, unknown>)
      .editableFields as Array<Record<string, unknown>>;
    expect(trfEditable[0]?.key).toBe('transferQty');
    expect(trfEditable[0]?.value).toBe(8);

    // 3.3 Promotion / Clearance proposal with Margin Guard >= 15% clamping (50% requested -> clamped to <= 5% for tight-margin SKU)
    const prmRes = await postAdminChat(
      `Tạo đề xuất mã giảm giá xả tồn giảm 50% cho SKU ${SKU_TIGHT_CODE}`,
      [Role.SUPER_ADMIN],
    );
    expect(prmRes.status).toBe(200);
    const prmCard = (
      (prmRes.body.data as Record<string, unknown>).actionCards as Array<
        Record<string, unknown>
      >
    )[0]!;
    expect(prmCard.type).toBe(CopilotActionCardType.ADMIN_PROMOTION_PROPOSAL);
    expect(prmCard.requires2fa).toBe(true);
    const prmEditable = (prmCard.payload as Record<string, unknown>)
      .editableFields as Array<Record<string, unknown>>;
    expect(prmEditable[0]?.key).toBe('discountPercent');
    expect(Number(prmEditable[0]?.value)).toBeLessThanOrEqual(5);
    expect(Number(prmEditable[0]?.max)).toBeLessThanOrEqual(5);

    // 3.4 RMA / Refund + E-Invoice 1C26TTR proposal
    const rmaRes = await postAdminChat(
      'Đề xuất hoàn tiền kèm điều chỉnh hóa đơn 1C26TTR cho đơn ORD-9901',
      [Role.SUPER_ADMIN],
    );
    expect(rmaRes.status).toBe(200);
    const rmaCard = (
      (rmaRes.body.data as Record<string, unknown>).actionCards as Array<
        Record<string, unknown>
      >
    )[0]!;
    expect(rmaCard.type).toBe(CopilotActionCardType.ADMIN_RMA_REFUND_PROPOSAL);
    expect(rmaCard.requires2fa).toBe(true);
    expect(String((rmaRes.body.data as Record<string, unknown>).reply)).toContain('1C26TTR');

    // 3.5 Catalog / RAG Governance proposal
    const govRes = await postAdminChat(
      'Đề xuất tạm ẩn SKU AT-AOBLLI-C1-S kiểm tra chất lượng',
      [Role.CATALOG_AI_OPERATOR],
    );
    expect(govRes.status).toBe(200);
    const govCard = (
      (govRes.body.data as Record<string, unknown>).actionCards as Array<
        Record<string, unknown>
      >
    )[0]!;
    expect(govCard.type).toBe(CopilotActionCardType.ADMIN_CATALOG_RAG_PROPOSAL);
    expect(govCard.requires2fa).toBe(false);

    // HARD INVARIANT: ZERO autonomous mutation requests sent to BFF across all 5 proposals!
    expect(bffMutatingRequestsCount).toBe(0);

    // 3.6 Operational Bottlenecks digest reflects the 5 pending proposals in rag_vector_db
    const digestRes = await postAdminChat('điểm nghẽn đơn & RMA chờ duyệt', [
      Role.SUPER_ADMIN,
    ]);
    expect(digestRes.status).toBe(200);
    const digestData = digestRes.body.data as Record<string, unknown>;
    expect(digestData.groundingStatus).toBe(CopilotGroundingStatus.TOOL_GROUNDED);
    const digestTraces = digestData.toolTraces as Array<Record<string, unknown>>;
    expect(digestTraces[0]?.toolName).toBe(
      McpToolName.ADMIN_GET_OPERATIONAL_BOTTLENECKS_DIGEST,
    );
    expect(String(digestData.reply)).toContain('**5** đề xuất');
  });

  it('4. persists chartPayload, groundingStatus & proposal actionCards across F5 session reloads and enforces 409 Conflict on duplicate status transitions', async () => {
    const adminJwt = makeUnsignedTestJwt({
      sub: 'admin-f5-01',
      roles: [Role.SUPER_ADMIN],
      mfaVerified: true,
    });

    // 4.1 Create ADMIN_MCP session
    const sessRes = await fetch(`${mcpBaseUrl}/internal/copilot/sessions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: adminJwt,
        'x-internal-secret': internalSecret,
      },
      body: JSON.stringify({ title: 'Kiểm định bền vững F5 BI & HITL' }),
    });
    expect(sessRes.status).toBe(201);
    const sessionId = (
      (await sessRes.json()) as { data: { session: { id: string } } }
    ).data.session.id;

    // 4.2 Send BI chart turn + HITL Restock PO proposal turn
    const turn1Res = await fetch(
      `${mcpBaseUrl}/internal/copilot/sessions/${encodeURIComponent(sessionId)}/messages`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: adminJwt,
          'x-internal-secret': internalSecret,
        },
        body: JSON.stringify({ message: '📊 Biểu đồ doanh thu tuần vừa rồi' }),
      },
    );
    expect(turn1Res.status).toBe(200);

    const turn2Res = await fetch(
      `${mcpBaseUrl}/internal/copilot/sessions/${encodeURIComponent(sessionId)}/messages`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: adminJwt,
          'x-internal-secret': internalSecret,
        },
        body: JSON.stringify({ message: 'Đề xuất đặt hàng bù cho SKU AT-AOBLLI-C1-M' }),
      },
    );
    expect(turn2Res.status).toBe(200);
    const turn2Json = (await turn2Res.json()) as {
      data: {
        assistantMessage: {
          id: string;
          actionCards: Array<{ proposalId: string; status: string }>;
        };
      };
    };
    const proposalId = turn2Json.data.assistantMessage.actionCards[0]!.proposalId;
    expect(proposalId).toMatch(/^prop_/);

    // 4.3 Internal proposal endpoints require valid x-internal-secret
    const unauthGet = await fetch(
      `${mcpBaseUrl}/internal/admin/ai-proposals/${encodeURIComponent(proposalId)}`,
    );
    expect(unauthGet.status).toBe(401);

    const badSecretGet = await fetch(
      `${mcpBaseUrl}/internal/admin/ai-proposals/${encodeURIComponent(proposalId)}`,
      { headers: { 'x-internal-secret': 'wrong-secret' } },
    );
    expect(badSecretGet.status).toBe(403);

    const getPropRes = await fetch(
      `${mcpBaseUrl}/internal/admin/ai-proposals/${encodeURIComponent(proposalId)}`,
      { headers: { 'x-internal-secret': internalSecret } },
    );
    expect(getPropRes.status).toBe(200);
    const propDetail = (
      (await getPropRes.json()) as { data: Record<string, unknown> }
    ).data;
    expect(propDetail.sessionId).toBe(sessionId);
    expect(propDetail.messageId).toBe(turn2Json.data.assistantMessage.id);

    // 4.4 Transition proposal to APPROVED_EXECUTED
    const patchRes = await fetch(
      `${mcpBaseUrl}/internal/admin/ai-proposals/${encodeURIComponent(proposalId)}/status`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-secret': internalSecret,
        },
        body: JSON.stringify({
          status: 'APPROVED_EXECUTED',
          approvedByUserId: 'admin-f5-01',
          approvedByRole: Role.SUPER_ADMIN,
          executedEntityType: 'purchase_order',
          executedEntityId: 'po-exec-9001',
          executedEntityCode: 'PO-2612-9001',
          auditLogId: 'audit-hitl-9001',
          editedParams: { quantity: 42 },
        }),
      },
    );
    expect(patchRes.status).toBe(200);

    // 4.5 Duplicate PATCH MUST return 409 Conflict!
    const dupPatchRes = await fetch(
      `${mcpBaseUrl}/internal/admin/ai-proposals/${encodeURIComponent(proposalId)}/status`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-secret': internalSecret,
        },
        body: JSON.stringify({
          status: 'APPROVED_EXECUTED',
          approvedByUserId: 'admin-f5-01',
        }),
      },
    );
    expect(dupPatchRes.status).toBe(409);
    const dupErr = (await dupPatchRes.json()) as { error: { code: string } };
    expect(dupErr.error.code).toBe(ErrorCode.CONFLICT);

    // 4.6 Simulate F5 Reload (`GET /internal/copilot/sessions/:sessionId`):
    //     BOTH chartPayload AND APPROVED_EXECUTED proposal card + trace hitlStatus MUST persist!
    const reloadRes = await fetch(
      `${mcpBaseUrl}/internal/copilot/sessions/${encodeURIComponent(sessionId)}`,
      {
        headers: {
          Authorization: adminJwt,
          'x-internal-secret': internalSecret,
        },
      },
    );
    expect(reloadRes.status).toBe(200);
    const reloadData = (
      (await reloadRes.json()) as {
        data: {
          messages: Array<Record<string, unknown>>;
          toolTraces: Array<Record<string, unknown>>;
        };
      }
    ).data;

    const aiMsgs = reloadData.messages.filter((m) => m.senderType === 'AI_ASSISTANT');
    expect(aiMsgs.length).toBe(2);

    const reloadedChartMsg = aiMsgs[0]!;
    expect(reloadedChartMsg.groundingStatus).toBe(CopilotGroundingStatus.TOOL_GROUNDED);
    expect((reloadedChartMsg.chartPayload as Record<string, unknown>)?.chartType).toBe(
      CopilotChartType.COMBO_BAR_LINE,
    );

    const reloadedProposalMsg = aiMsgs[1]!;
    expect(reloadedProposalMsg.groundingStatus).toBe(CopilotGroundingStatus.TOOL_GROUNDED);
    const reloadedCard = (
      reloadedProposalMsg.actionCards as Array<Record<string, unknown>>
    )[0]!;
    expect(reloadedCard.status).toBe(AdminAiProposalStatus.APPROVED_EXECUTED);
    expect(reloadedCard.entityId).toBe('po-exec-9001');
    const reloadedCardPayload = reloadedCard.payload as Record<string, unknown>;
    expect(reloadedCardPayload.executedEntityCode).toBe('PO-2612-9001');
    expect(reloadedCardPayload.auditLogId).toBe('audit-hitl-9001');
    expect(reloadedCardPayload.editedParams).toEqual({ quantity: 42 });

    const proposalTrace = reloadData.toolTraces.find(
      (tr) => tr.toolName === McpToolName.ADMIN_PROPOSE_RESTOCK_PO,
    );
    expect(proposalTrace?.hitlStatus).toBe('APPROVED');
    expect(proposalTrace?.hitlAuditLogId).toBe('audit-hitl-9001');
  });

  it('5. returns ADMIN_OUT_OF_SCOPE_GUIDANCE_VI (UNGROUNDED) for out-of-scope Admin queries with zero NO_GROUNDED_EVIDENCE or retail fabric/size prompts', async () => {
    const res = await postAdminChat(
      'Thời tiết trên bề mặt sao Hỏa năm 2099 như thế nào?',
      [Role.SUPER_ADMIN],
    );
    expect(res.status).toBe(200);
    const data = res.body.data as Record<string, unknown>;
    expect(data.groundingStatus).toBe(CopilotGroundingStatus.UNGROUNDED);
    expect(String(data.reply)).toBe(ADMIN_OUT_OF_SCOPE_GUIDANCE_VI);
    expect(String(data.reply)).not.toContain('NO_GROUNDED_EVIDENCE');
    expect(String(data.reply)).not.toContain('bảo quản vải');
    expect(String(data.reply)).not.toContain('bảng size');
  });

  it('6. merges duplicate BLZ-LINEN-KEM-M rows in normalizeTopSellingItems & deduplicates upstream chartPayload.points so keys are 100% unique', async () => {
    const { AdminBiHitlService } = await import('./admin-bi-hitl-service.js');
    const caller = {
      userId: 'admin-dedupe-01',
      roles: [Role.SUPER_ADMIN],
      rawAuthHeader: 'Bearer test',
      isAuthenticated: true,
      mfaVerified: true,
    };

    // 6A. Upstream /api/v1/admin/bi/top-selling-products returns 3 duplicate BLZ-LINEN-KEM-M rows + duplicate existingChart.points
    const stubPrimaryBff = {
      async getJson<T>() {
        return {
          ok: true,
          status: 200,
          correlationId: 'corr-dedupe-primary',
          data: {
            totalValidOrders: 12,
            items: [
              {
                skuCode: 'BLZ-LINEN-KEM-M',
                productName: 'BLZ-LINEN-KEM-M',
                unitsSold: 6,
                gmvVnd: 12_000_000,
                netRevenueVnd: 10_800_000,
                realizedCogsVnd: 4_500_000,
                grossProfitVnd: 6_300_000,
                availableQty: 5,
                ropUnits: 10,
              },
              {
                skuCode: ' blz-linen-kem-m ',
                productName: 'Áo Blazer Linen Kem',
                unitsSold: 5,
                gmvVnd: 10_000_000,
                netRevenueVnd: 9_000_000,
                realizedCogsVnd: 3_750_000,
                grossProfitVnd: 5_250_000,
                availableQty: 5,
                ropUnits: 10,
              },
              {
                skuCode: 'BLZ-LINEN-KEM-M',
                productName: 'Áo Blazer Linen Kem',
                unitsSold: 4,
                gmvVnd: 8_000_000,
                netRevenueVnd: 7_200_000,
                realizedCogsVnd: 3_000_000,
                grossProfitVnd: 4_200_000,
                availableQty: 5,
                ropUnits: 10,
              },
              {
                skuCode: 'AT-SMLUA-C1-S',
                productName: 'Áo Sơ Mi Lụa Tơ Tằm',
                unitsSold: 7,
                netRevenueVnd: 12_600_000,
                realizedCogsVnd: 5_600_000,
                grossProfitVnd: 7_000_000,
                availableQty: 20,
                ropUnits: 6,
              },
            ],
            chartPayload: {
              chartId: 'bi-top-selling-dup-upstream',
              chartType: CopilotChartType.HORIZONTAL_BAR,
              titleVi: 'Top sản phẩm bán chạy',
              periodLabelVi: '7 ngày qua',
              fromIso: '2026-12-15T00:00:00.000+07:00',
              toIso: '2026-12-21T23:59:59.999+07:00',
              primaryMetricLabelVi: 'Số lượng bán (SP)',
              secondaryMetricLabelVi: 'Doanh thu thuần (VND)',
              valueUnit: 'QUANTITY',
              costDataRedacted: false,
              points: [
                {
                  key: 'BLZ-LINEN-KEM-M',
                  label: 'Áo Blazer Linen Kem (BLZ-LINEN-KEM-M)',
                  primaryValue: 6,
                  secondaryValue: 10_800_000,
                  unitCount: 6,
                  availableQty: 5,
                },
                {
                  key: 'blz-linen-kem-m',
                  label: 'Áo Blazer Linen Kem (BLZ-LINEN-KEM-M)',
                  primaryValue: 9,
                  secondaryValue: 16_200_000,
                  unitCount: 9,
                  availableQty: 5,
                },
                {
                  key: 'AT-SMLUA-C1-S',
                  label: 'Áo Sơ Mi Lụa Tơ Tằm (AT-SMLUA-C1-S)',
                  primaryValue: 7,
                  secondaryValue: 12_600_000,
                  unitCount: 7,
                  availableQty: 20,
                },
              ],
              summaryKpis: [],
              csvFilename: 'dup-test.csv',
            },
          } as unknown as T,
        };
      },
    };

    const svcPrimary = new AdminBiHitlService(
      stubPrimaryBff as unknown as ConstructorParameters<typeof AdminBiHitlService>[0],
      app.ragService,
    );
    const outPrimary = await svcPrimary.executeAdminGetTopSellingProducts(
      { limit: 5, metric: 'QUANTITY' },
      caller,
    );
    expect(outPrimary.items).toHaveLength(2);
    expect(outPrimary.items[0]).toMatchObject({
      rank: 1,
      skuCode: 'BLZ-LINEN-KEM-M',
      productName: 'Áo Blazer Linen Kem',
      unitsSold: 15,
      gmvVnd: 30_000_000,
      netRevenueVnd: 27_000_000,
      realizedCogsVnd: 11_250_000,
      grossProfitVnd: 15_750_000,
      grossMarginPct: 58.33,
      availableQty: 5, // pre-hydrated aggregate stock not double-counted
    });
    const primaryKeys = outPrimary.chartPayload!.points.map((pt) => pt.key);
    expect(primaryKeys).toEqual(['BLZ-LINEN-KEM-M', 'AT-SMLUA-C1-S']);
    expect(new Set(primaryKeys).size).toBe(primaryKeys.length);
    expect(outPrimary.chartPayload!.points[0]?.primaryValue).toBe(15);

    // 6B. Fallback inventory-health per-warehouse rows sum availableQty across distinct warehouseCode
    const stubFallbackBff = {
      async getJson<T>(path: string) {
        if (path.startsWith('/api/v1/admin/bi/inventory-health')) {
          return {
            ok: true,
            status: 200,
            correlationId: 'corr-dedupe-health',
            data: {
              items: [
                {
                  skuCode: 'BLZ-LINEN-KEM-M',
                  productName: 'Áo Blazer Linen Kem',
                  warehouseCode: 'WH_HN_CENTRAL',
                  unitsSold: 6,
                  netRevenueVnd: 10_800_000,
                  weightedAvgCostVnd: 750_000,
                  availableQty: 3,
                  ropUnits: 6,
                },
                {
                  skuCode: 'BLZ-LINEN-KEM-M',
                  productName: 'Áo Blazer Linen Kem',
                  warehouseCode: 'WH_HCM_FLAGSHIP',
                  unitsSold: 4,
                  netRevenueVnd: 7_200_000,
                  weightedAvgCostVnd: 750_000,
                  availableQty: 2,
                  ropUnits: 4,
                },
              ],
            } as unknown as T,
          };
        }
        return {
          ok: false,
          status: 404,
          correlationId: 'corr-404',
          data: null,
        };
      },
    };

    const svcFallback = new AdminBiHitlService(
      stubFallbackBff as unknown as ConstructorParameters<typeof AdminBiHitlService>[0],
      app.ragService,
    );
    const outFallback = await svcFallback.executeAdminGetTopSellingProducts(
      { limit: 5, metric: 'QUANTITY' },
      caller,
    );
    expect(outFallback.items).toHaveLength(1);
    expect(outFallback.items[0]).toMatchObject({
      skuCode: 'BLZ-LINEN-KEM-M',
      unitsSold: 10,
      netRevenueVnd: 18_000_000,
      availableQty: 5, // 3 (HN) + 2 (HCM)
      ropUnits: 10,
    });
    expect(outFallback.chartPayload!.points).toHaveLength(1);
    expect(outFallback.chartPayload!.points[0]?.key).toBe('BLZ-LINEN-KEM-M');
  });
});
