import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BiGmroiBand,
  CopilotActionCardType,
  ErrorCode,
  NhapAiV2PricingSource,
  Role,
} from '@atelier/contracts';
import { loadConfig } from './config.js';
import { computeTryOnVelocityMultiplier, resolveNhapAiV2Line } from './nhap-ai-v2.js';
import { createMcpCopilotServer, type McpCopilotApp } from './server.js';

function makeUnsignedTestJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `Bearer ${header}.${body}.sig-stage9b-test`;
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

describe('Stage 9B (P2) DoD #2 — NHAP_AI v2 Quantitative Replenishment, CLEARANCE_ODD_SIZE & Layer-5 Isolation', () => {
  const testDataDir = resolve(
    import.meta.dirname,
    '../../../.project-data/tmp',
    `stage9b-mcp-spec-${randomUUID().slice(0, 8)}`,
  );
  const internalSecret = 'stage9b-test-internal-secret';

  let mockBffServer: Server;
  let mockBffUrl: string;
  let app: McpCopilotApp;
  let mcpBaseUrl: string;

  // Dynamic fixtures served by the local mock BFF HTTP server (strict BFF pass-through!)
  const SUP_A_ID = '11111111-1111-4111-8111-111111111111';
  const SUP_B_ID = '22222222-2222-4222-8222-222222222222';
  const SKU_MOQ_CODE = 'AT-AOBLLI-C1-M';
  const SKU_MOQ_ID = '86f73860-17cd-4361-87f1-41a47c66aa9a';
  const SKU_WAC_CODE = 'AT-AOPODE-C1-M';
  const SKU_WAC_ID = '96f73860-17cd-4361-87f1-41a47c66aa9b';
  const SKU_GRN_CODE = 'AT-QALINEN-C1-L';
  const SKU_GRN_ID = '76f73860-17cd-4361-87f1-41a47c66aa9c';
  const SKU_MISSING_CODE = 'AT-NOCOST-C1-S';
  const SKU_MISSING_ID = '66f73860-17cd-4361-87f1-41a47c66aa9d';
  const SKU_AP_LIMIT_CODE = 'AT-APLIMIT-C1-M';
  const SKU_AP_LIMIT_ID = '56f73860-17cd-4361-87f1-41a47c66aa9e';
  const SKU_CLEARANCE_CODE = 'AT-AOBLLI-C1-XL';
  const SKU_CLEARANCE_ID = '46f73860-17cd-4361-87f1-41a47c66aa9f';
  const SKU_TIGHT_MARGIN_CODE = 'AT-TIGHT-C1-XS';
  const SKU_TIGHT_MARGIN_ID = '36f73860-17cd-4361-87f1-41a47c66aa90';
  const SKU_MODEL_STYLING_CODE = 'AT-MSTYLE-C1-M';
  const SKU_MODEL_STYLING_ID = '26f73860-17cd-4361-87f1-41a47c66aa91';
  const PROD_MODEL_STYLING_ID = 'prod-model-styling-06';

  const recordedPoPayloads: Array<Record<string, unknown>> = [];
  const recordedClearancePayloads: Array<Record<string, unknown>> = [];

  const nhapAiFixtureItems = [
    {
      skuId: SKU_MOQ_ID,
      skuCode: SKU_MOQ_CODE,
      productId: 'abc8d089-785d-4562-89dc-e788ab683f30',
      productName: 'Áo Blazer Linen Dáng Suông',
      sizeCode: 'M',
      warehouseCode: 'WH_HN_CENTRAL',
      availableQty: 2,
      inTransitQty: 3,
      openPoQty: 0,
      avgDailySales: 2.0,
      sigmaDailyDemand: 0.7,
      ropUnits: 13,
      doiDays: 1.0,
      strPct: 78.5,
      leadTimeDays: 5,
      zScore: 1.65,
      gmroi: 3.4,
      gmroiBand: BiGmroiBand.EXCELLENT,
      capitalPriority: true,
      weightedAvgCostVnd: 740_000,
      lastGrnUnitCostVnd: 750_000,
      tryonCount7d: 26,
      tryonToCartRatePct: 61.5,
      tryonToOrderRatePct: 19.2,
      tryonVelocityMultiplier: 1.48,
      unmetDemandCount: 4,
      suppliers: [
        // Lower SLA Tier B listed first to prove ranking strictly selects SLA Tier A + higher OTIF!
        {
          supplierId: SUP_B_ID,
          supplierCode: 'SUP-B-TEX',
          supplierName: 'Xưởng Dệt B (SLA B)',
          slaTier: 'B',
          onTimeInFullPct: 89.0,
          leadTimeDays: 9,
          moq: 10,
          isPreferred: false,
          baseUnitCostVnd: 780_000,
          apBalanceDueVnd: 15_000_000,
          apCreditLimitVnd: 200_000_000,
          priceTiers: [{ minQty: 10, maxQty: 100, unitCostVnd: 760_000 }],
        },
        {
          supplierId: SUP_A_ID,
          supplierCode: 'SUP-A-SILK',
          supplierName: 'Xưởng Lụa & Linen Bảo Lộc (SLA A)',
          slaTier: 'A',
          onTimeInFullPct: 98.5,
          leadTimeDays: 5,
          moq: 20,
          isPreferred: true,
          baseUnitCostVnd: 710_000,
          apBalanceDueVnd: 45_000_000,
          apCreditLimitVnd: 500_000_000,
          priceTiers: [
            { minQty: 20, maxQty: 49, unitCostVnd: 690_000 },
            { minQty: 50, maxQty: 199, unitCostVnd: 610_000 },
          ],
        },
      ],
    },
    {
      skuId: SKU_WAC_ID,
      skuCode: SKU_WAC_CODE,
      productId: 'prod-polo-02',
      productName: 'Áo Polo Dệt Kim Bông Ai Cập',
      sizeCode: 'M',
      warehouseCode: 'WH_HN_CENTRAL',
      availableQty: 4,
      inTransitQty: 0,
      openPoQty: 0,
      avgDailySales: 1.5,
      sigmaDailyDemand: 0.4,
      ropUnits: 10,
      doiDays: 2.7,
      strPct: 72.0,
      leadTimeDays: 6,
      zScore: 1.65,
      gmroi: 2.8,
      gmroiBand: BiGmroiBand.HEALTHY,
      capitalPriority: true,
      weightedAvgCostVnd: 520_000,
      lastGrnUnitCostVnd: 540_000,
      tryonCount7d: 14,
      tryonToCartRatePct: 42.0,
      tryonToOrderRatePct: 14.0,
      tryonVelocityMultiplier: 1.28,
      unmetDemandCount: 2,
      suppliers: [
        {
          supplierId: SUP_A_ID,
          supplierCode: 'SUP-A-SILK',
          supplierName: 'Xưởng Lụa & Linen Bảo Lộc (SLA A)',
          slaTier: 'A',
          onTimeInFullPct: 98.5,
          leadTimeDays: 6,
          moq: 15,
          isPreferred: true,
          apBalanceDueVnd: 45_000_000,
          apCreditLimitVnd: 500_000_000,
          priceTiers: [], // Intentionally empty -> MUST resolve to SKU_WAC (520_000)
        },
      ],
    },
    {
      skuId: SKU_GRN_ID,
      skuCode: SKU_GRN_CODE,
      productId: 'prod-quan-03',
      productName: 'Quần Âu Linen Ống Suông',
      sizeCode: 'L',
      warehouseCode: 'WH_HN_CENTRAL',
      availableQty: 3,
      inTransitQty: 0,
      openPoQty: 0,
      avgDailySales: 1.0,
      sigmaDailyDemand: 0.3,
      ropUnits: 8,
      doiDays: 3.0,
      strPct: 68.0,
      leadTimeDays: 7,
      zScore: 1.65,
      gmroi: 2.2,
      gmroiBand: BiGmroiBand.HEALTHY,
      capitalPriority: false,
      weightedAvgCostVnd: 0,
      lastGrnUnitCostVnd: 495_000,
      tryonCount7d: 8,
      tryonToCartRatePct: 35.0,
      tryonToOrderRatePct: 10.0,
      tryonVelocityMultiplier: 1.18,
      unmetDemandCount: 0,
      suppliers: [
        {
          supplierId: SUP_A_ID,
          supplierCode: 'SUP-A-SILK',
          supplierName: 'Xưởng Lụa & Linen Bảo Lộc (SLA A)',
          slaTier: 'A',
          onTimeInFullPct: 98.5,
          leadTimeDays: 7,
          moq: 10,
          isPreferred: true,
          apBalanceDueVnd: 10_000_000,
          apCreditLimitVnd: 500_000_000,
          priceTiers: [], // Empty tiers + 0 WAC -> MUST resolve to LAST_GRN_COST (495_000)
        },
      ],
    },
    {
      skuId: SKU_MISSING_ID,
      skuCode: SKU_MISSING_CODE,
      productId: 'prod-nocost-04',
      productName: 'Áo Mới Chưa Cấu Hình Giá NCC',
      sizeCode: 'S',
      warehouseCode: 'WH_HN_CENTRAL',
      availableQty: 1,
      inTransitQty: 0,
      openPoQty: 0,
      avgDailySales: 1.0,
      sigmaDailyDemand: 0.2,
      ropUnits: 6,
      doiDays: 1.0,
      strPct: 80.0,
      leadTimeDays: 5,
      zScore: 1.65,
      gmroi: 0,
      gmroiBand: BiGmroiBand.LOW,
      capitalPriority: false,
      weightedAvgCostVnd: 0,
      lastGrnUnitCostVnd: null,
      suppliers: [], // No tiers, no WAC, no GRN -> MUST fail with MISSING_SUPPLIER_COST_CONFIG
    },
    {
      skuId: SKU_AP_LIMIT_ID,
      skuCode: SKU_AP_LIMIT_CODE,
      productId: 'prod-ap-05',
      productName: 'Đầm Cashmere Cao Cấp',
      sizeCode: 'M',
      warehouseCode: 'WH_HN_CENTRAL',
      availableQty: 1,
      inTransitQty: 0,
      openPoQty: 0,
      avgDailySales: 2.0,
      sigmaDailyDemand: 0.5,
      ropUnits: 12,
      doiDays: 0.5,
      strPct: 82.0,
      leadTimeDays: 5,
      zScore: 1.65,
      gmroi: 3.1,
      gmroiBand: BiGmroiBand.EXCELLENT,
      capitalPriority: true,
      weightedAvgCostVnd: 1_500_000,
      suppliers: [
        {
          supplierId: SUP_B_ID,
          supplierCode: 'SUP-B-TEX',
          supplierName: 'Xưởng Cashmere B',
          slaTier: 'A',
          onTimeInFullPct: 97.0,
          leadTimeDays: 5,
          moq: 20,
          isPreferred: true,
          apBalanceDueVnd: 95_000_000,
          apCreditLimitVnd: 100_000_000,
          priceTiers: [{ minQty: 20, maxQty: null, unitCostVnd: 1_400_000 }],
        },
      ],
    },
    {
      skuId: SKU_MODEL_STYLING_ID,
      skuCode: SKU_MODEL_STYLING_CODE,
      productId: PROD_MODEL_STYLING_ID,
      productName: 'Áo Sơ Mi Lụa Phối Đồ Người Mẫu',
      sizeCode: 'M',
      warehouseCode: 'WH_HN_CENTRAL',
      availableQty: 2,
      inTransitQty: 0,
      openPoQty: 0,
      avgDailySales: 1.5,
      sigmaDailyDemand: 0.4,
      ropUnits: 10,
      doiDays: 1.3,
      strPct: 74.0,
      leadTimeDays: 5,
      zScore: 1.65,
      gmroi: 3.0,
      gmroiBand: BiGmroiBand.EXCELLENT,
      capitalPriority: true,
      weightedAvgCostVnd: 580_000,
      lastGrnUnitCostVnd: 590_000,
      tryonCount7d: 4,
      tryonToCartRatePct: 25.0,
      tryonToOrderRatePct: 10.0,
      unmetDemandCount: 1,
      suppliers: [
        {
          supplierId: SUP_A_ID,
          supplierCode: 'SUP-A-SILK',
          supplierName: 'Xưởng Lụa & Linen Bảo Lộc (SLA A)',
          slaTier: 'A',
          onTimeInFullPct: 98.5,
          leadTimeDays: 5,
          moq: 15,
          isPreferred: true,
          apBalanceDueVnd: 45_000_000,
          apCreditLimitVnd: 500_000_000,
          priceTiers: [{ minQty: 15, maxQty: 150, unitCostVnd: 550_000 }],
        },
      ],
    },
  ];

  const inventoryHealthFixtureItems = [
    {
      skuId: SKU_CLEARANCE_ID,
      skuCode: SKU_CLEARANCE_CODE,
      productId: 'abc8d089-785d-4562-89dc-e788ab683f30',
      productName: 'Áo Blazer Linen Dáng Suông (Lẻ Size XL)',
      sizeCode: 'XL',
      warehouseCode: 'WH_HN_CENTRAL',
      availableQty: 14,
      inTransitQty: 0,
      openPoQty: 0,
      strPct: 18.5,
      inventoryTurnover: 1.1,
      doiDays: 112.0,
      agingQty: { days0To30: 0, days31To60: 2, days61To90: 5, days90Plus: 7 },
      agingValue61To90Vnd: 5_500_000,
      agingValue90PlusVnd: 7_700_000,
      gmroi: 0.85,
      gmroiBand: BiGmroiBand.LOW,
      capitalPriority: false,
      ropUnits: 2,
      sigmaDailyDemand: 0.1,
      avgDailySales: 0.12,
      leadTimeDays: 5,
      zScore: 1.65,
      belowRop: false,
      deadStockClearanceCandidate: true,
      weightedAvgCostVnd: 1_100_000,
      retailPriceVnd: 2_000_000,
    },
    {
      skuId: SKU_TIGHT_MARGIN_ID,
      skuCode: SKU_TIGHT_MARGIN_CODE,
      productId: 'prod-tight-margin',
      productName: 'Đầm Lụa Tơ Tằm (Lẻ Size XS)',
      sizeCode: 'XS',
      warehouseCode: 'WH_HN_CENTRAL',
      availableQty: 8,
      inTransitQty: 0,
      openPoQty: 0,
      strPct: 12.0,
      inventoryTurnover: 0.8,
      doiDays: 140.0,
      agingQty: { days0To30: 0, days31To60: 0, days61To90: 3, days90Plus: 5 },
      agingValue61To90Vnd: 3_600_000,
      agingValue90PlusVnd: 6_000_000,
      gmroi: 0.65,
      gmroiBand: BiGmroiBand.LOW,
      capitalPriority: false,
      ropUnits: 1,
      sigmaDailyDemand: 0.1,
      avgDailySales: 0.05,
      leadTimeDays: 7,
      zScore: 1.65,
      belowRop: false,
      deadStockClearanceCandidate: true,
      weightedAvgCostVnd: 1_200_000,
      retailPriceVnd: 1_500_000,
    },
  ];

  beforeAll(async () => {
    mkdirSync(testDataDir, { recursive: true });

    mockBffServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const jsonBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

      res.setHeader('Content-Type', 'application/json; charset=utf-8');

      if (req.method === 'GET' && url.pathname === '/api/v1/admin/bi/nhap-ai-inputs') {
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            success: true,
            data: {
              totalItems: nhapAiFixtureItems.length,
              items: nhapAiFixtureItems,
              truncated: false,
              generatedAt: new Date().toISOString(),
            },
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/v1/admin/bi/inventory-health') {
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            success: true,
            data: {
              periodDays: 30,
              summary: {
                totalSkus: inventoryHealthFixtureItems.length,
                belowRopCount: 0,
                deadStockCandidateCount: inventoryHealthFixtureItems.length,
              },
              items: inventoryHealthFixtureItems,
              generatedAt: new Date().toISOString(),
            },
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/v1/admin/inventory/stock-levels') {
        res.statusCode = 200;
        res.end(JSON.stringify({ success: true, data: { items: [] } }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/v1/admin/procurement/suppliers') {
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            success: true,
            data: {
              items: [
                { id: SUP_A_ID, code: 'SUP-A-SILK', name: 'Xưởng Lụa & Linen Bảo Lộc (SLA A)', status: 'ACTIVE' },
              ],
            },
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/v1/admin/tryon/demand-summary') {
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            success: true,
            data: {
              items: [
                {
                  productId: 'abc8d089-785d-4562-89dc-e788ab683f30',
                  skuId: SKU_MOQ_ID,
                  skuCode: SKU_MOQ_CODE,
                  size: 'M',
                  tryOnSessions: 26,
                  tryonCount7d: 26,
                  addToCartCount: 16,
                  purchaseCount: 5,
                  tryOnToCartRatePct: 61.5,
                  tryonToOrderRatePct: 19.2,
                  tryonVelocityMultiplier: 1.48,
                  unmetDemandCount: 4,
                },
                {
                  productId: PROD_MODEL_STYLING_ID,
                  skuId: SKU_MODEL_STYLING_ID,
                  skuCode: SKU_MODEL_STYLING_CODE,
                  size: 'M',
                  tryOnSessions: 22,
                  tryonCount7d: 22,
                  modelStylingDemandCount: 18,
                  addToCartCount: 8,
                  purchaseCount: 3,
                  tryOnToCartRatePct: 36.36,
                  tryonToOrderRatePct: 13.64,
                  unmetDemandCount: 1,
                },
              ],
            },
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/v1/admin/products') {
        const variant = (colorName: string, code: string) => ({
          colorName,
          skus: ['S', 'M'].map((sizeCode) => ({
            id: `${code}-${sizeCode}`,
            skuCode: `${code}-${sizeCode}`,
            sizeCode,
          })),
        });
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            success: true,
            data: {
              items: [
                {
                  name: 'Quần Culottes Linen Hữu Cơ',
                  variants: [variant('Be Cát', 'AT-QUCULI-C1')],
                },
                {
                  name: 'Áo Khoác Tweed',
                  variants: [variant('Ngà', 'AT-TWEED-C1'), variant('Cacao', 'AT-TWEED-C2')],
                },
                {
                  name: 'Áo Khoác Tweed Nút Đồng',
                  variants: [variant('Kem', 'AT-TWNUT-C1')],
                },
              ],
            },
          }),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/v1/admin/procurement/purchase-orders/ai-draft') {
        recordedPoPayloads.push(jsonBody);
        const items = Array.isArray(jsonBody.items)
          ? (jsonBody.items as Array<Record<string, unknown>>)
          : [];
        const totalQty = items.reduce((s, i) => s + Number(i.orderedQty ?? 0), 0);
        const totalCost = items.reduce(
          (s, i) => s + Number(i.orderedQty ?? 0) * Number(i.unitCostVnd ?? 0),
          0,
        );
        const poId = `po_stage9b_${randomUUID().slice(0, 8)}`;
        res.statusCode = 201;
        res.end(
          JSON.stringify({
            success: true,
            data: {
              id: poId,
              poNumber: `PO-V2-${poId.slice(-6).toUpperCase()}`,
              status: 'NHAP_AI',
              supplierId: jsonBody.supplierId,
              warehouseCode: jsonBody.warehouseCode,
              expectedDeliveryDate: jsonBody.expectedDeliveryDate,
              totalOrderedQty: totalQty,
              totalCostVnd: totalCost,
              rationale: jsonBody.rationale,
              items,
              createdAt: new Date().toISOString(),
            },
          }),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/v1/admin/promotions/ai-clearance-draft') {
        recordedClearancePayloads.push(jsonBody);
        const promoId = `promo_clr_${randomUUID().slice(0, 8)}`;
        res.statusCode = 201;
        res.end(
          JSON.stringify({
            success: true,
            data: {
              id: promoId,
              code: jsonBody.code,
              name: jsonBody.name,
              status: 'NHAP_AI',
              discountPercent: jsonBody.discountPercent,
              createdAt: new Date().toISOString(),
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
    app = createMcpCopilotServer(
      {
        ...baseCfg,
        port: 0,
        host: '127.0.0.1',
        bffUrl: mockBffUrl,
        ragVectorDatabaseUrl: '',
        ragDataDirRoot: testDataDir,
        ragDbName: 'rag_vector_db_stage9b_test',
        ollamaOfflineMode: true,
        allowUnsignedTestJwt: true,
        internalServiceSecret: internalSecret,
        piiEncryptionSecret: 'stage9b-aes256gcm-test-key',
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

  it(
    'DoD #2.1: resolves SUPPLIER_MOQ_TIER (ranked by SLA A > B & OTIF), computes quantitative ROP/DOI/Try-On order qty, emits full Explainable Rationale, and has ZERO forbidden hardcoded fallback cost',
    async () => {
      const { status, body } = await postAdminChat(
        `Lập nháp NHAP_AI v2 cho SKU ${SKU_MOQ_CODE}`,
        [Role.SUPER_ADMIN],
      );

      expect(status).toBe(200);
      const data = body.data as Record<string, unknown>;
      const cards = data.actionCards as Array<Record<string, unknown>>;
      const poCard = cards.find((c) => c.type === CopilotActionCardType.PO_DRAFT_CREATED);
      expect(poCard).toBeDefined();
      expect(poCard?.status).toBe('NHAP_AI');
      expect(poCard?.requiresHumanApproval).toBe(true);

      const payload = poCard?.payload as Record<string, unknown>;
      // Must rank SLA Tier A (SUP_A_ID, OTIF 98.5%) strictly ahead of SLA Tier B (SUP_B_ID)
      expect(payload.supplierId).toBe(SUP_A_ID);
      expect(payload.supplierSlaTier).toBe('A');
      expect(payload.supplierOtifPct).toBe(98.5);
      expect(payload.modelVersion).toBe('NHAP_AI_V2');
      expect(payload.pricingSource).toBe(NhapAiV2PricingSource.SUPPLIER_MOQ_TIER);
      expect(payload.apBudgetChecked).toBe(true);

      // Quantitative Order Qty verification:
      // baseNeed = ROP (13) + targetCoverDemand (2.0 * 21 = 42) - (2 + 3 + 0) = 50
      // adjusted = ceil(50 * 1.48 + ceil(4 * 0.5)) = ceil(74 + 2) = 76 >= MOQ(20)
      // At qty 76 -> matches volume tier [50..199] => unitCostVnd = 610_000!
      expect(payload.totalQuantity).toBe(76);
      expect(payload.appliedMoqTier).toEqual({ minQty: 50, maxQty: 199 });
      expect(payload.totalCostVnd).toBe(76 * 610_000);

      const items = payload.items as Array<Record<string, unknown>>;
      expect(items[0]?.appliedUnitCostVnd).toBe(610_000);
      expect(items[0]?.pricingSource).toBe(NhapAiV2PricingSource.SUPPLIER_MOQ_TIER);
      expect(items[0]?.ropUnits).toBe(13);
      expect(items[0]?.doiDays).toBe(1.0);
      expect(items[0]?.strPct).toBe(78.5);
      expect(items[0]?.gmroi).toBe(3.4);
      expect(items[0]?.gmroiBand).toBe(BiGmroiBand.EXCELLENT);
      expect(items[0]?.capitalPriority).toBe(true);
      expect(items[0]?.tryonCount7d).toBe(26);
      expect(items[0]?.tryonVelocityMultiplier).toBe(1.48);

      // Verify full Explainable Rationale on PO_DRAFT_CREATED HITL card
      const rationale = String(payload.rationale ?? '');
      expect(rationale).toContain('ROP 13');
      expect(rationale).toContain('DOI 1 ngày vs Lead Time NCC 5 ngày');
      expect(rationale).toContain('STR 78.5%');
      expect(rationale).toContain('GMROI 3.40x');
      expect(rationale).toContain('Try-On 7 ngày: 26');
      expect(rationale).toContain('1.48x');
      expect(rationale).toContain('SLA hạng A');
      expect(rationale).toContain('OTIF 98.5%');
      expect(rationale).toContain('SUPPLIER_MOQ_TIER');
      expect(rationale).toContain('apBudgetChecked=true');

      // ZERO forbidden fallback cost (850 * 1000) in response JSON OR anywhere in apps/mcp-copilot/src/**
      const forbiddenCost = 850 * 1000;
      expect(items[0]?.appliedUnitCostVnd).not.toBe(forbiddenCost);
      const serialized = JSON.stringify(body);
      const forbiddenPattern = new RegExp('850_' + '000|850' + '000');
      expect(forbiddenPattern.test(serialized)).toBe(false);

      const srcDir = import.meta.dirname;
      const srcFiles = readdirSync(srcDir)
        .filter((f) => f.endsWith('.ts'))
        .map((f) => join(srcDir, f));
      for (const filePath of srcFiles) {
        const content = readFileSync(filePath, 'utf8');
        expect(forbiddenPattern.test(content)).toBe(false);
      }
    },
    90_000,
  );

  it(
    'drafts exactly the product, quantity and price written in the request, and asks instead of guessing',
    async () => {
      recordedPoPayloads.length = 0;
      for (const message of [
        'Tạo đơn nhập hàng nháp: 12 Quần Culottes Linen Hữu Cơ size M, đơn giá 500000 đồng',
        'Tạo đơn nhập hàng nháp: 7 áo khoác tweed nút đồng size S, giá 1tr2',
        'Tạo đơn nhập hàng nháp: 9 cái mã AT-QUCULI-C1-S, giá 520k',
      ]) {
        const { status } = await postAdminChat(message, [Role.SUPER_ADMIN]);
        expect(status).toBe(200);
      }
      const lines = recordedPoPayloads.map(
        (p) => (p.items as Array<Record<string, unknown>>)[0],
      );
      expect(lines).toEqual([
        {
          skuId: 'AT-QUCULI-C1-M',
          skuCode: 'AT-QUCULI-C1-M',
          productName: 'Quần Culottes Linen Hữu Cơ (Be Cát · Size M)',
          orderedQty: 12,
          unitCostVnd: 500_000,
        },
        {
          skuId: 'AT-TWNUT-C1-S',
          skuCode: 'AT-TWNUT-C1-S',
          productName: 'Áo Khoác Tweed Nút Đồng (Kem · Size S)',
          orderedQty: 7,
          unitCostVnd: 1_200_000,
        },
        {
          skuId: 'AT-QUCULI-C1-S',
          skuCode: 'AT-QUCULI-C1-S',
          productName: 'Quần Culottes Linen Hữu Cơ (Be Cát · Size S)',
          orderedQty: 9,
          unitCostVnd: 520_000,
        },
      ]);

      for (const [message, question] of [
        [
          'Tạo đơn nhập hàng nháp: 10 quần culottes size M',
          'Có phải bạn muốn nhập: Quần Culottes Linen Hữu Cơ',
        ],
        ['Tạo đơn nhập hàng nháp', 'Mình chưa biết cần nhập sản phẩm nào'],
        ['Tạo đơn nhập hàng nháp: 10 Áo Khoác Tweed size M', 'Ngà, Cacao'],
        ['Tạo đơn nhập hàng nháp: 10 Quần Culottes Linen Hữu Cơ', 'S, M'],
        ['Tạo đơn nhập hàng nháp: 10 Quần Culottes Linen Hữu Cơ size S và M', 'ghi rõ một size'],
        [
          'Tạo đơn nhập hàng nháp: 10 Quần Culottes Linen Hữu Cơ và Áo Khoác Tweed size M',
          'từng sản phẩm một',
        ],
        ['Tạo đơn nhập hàng nháp: 10 cái mã AT-KHONGCO-C9-M', 'AT-KHONGCO-C9-M'],
      ] as const) {
        const { status, body } = await postAdminChat(message, [Role.SUPER_ADMIN]);
        expect(status).toBe(422);
        expect((body.error as { message: string }).message).toContain(question);
      }
      expect(recordedPoPayloads).toHaveLength(3);

      const raised = await postAdminChat(
        `Tạo đơn nhập hàng nháp: 5 cái mã ${SKU_MOQ_CODE}`,
        [Role.SUPER_ADMIN],
      );
      expect(JSON.stringify(raised.body)).toContain(
        'yêu cầu 5 sp nhưng NCC nhận tối thiểu 20 sp',
      );

      await postAdminChat(
        `Tổng hợp toàn bộ hàng chờ tín hiệu thử đồ cao / tồn kho thấp và lập phiếu nhập hàng NHAP_AI: NHAP_AI-AOBLLI-M (${SKU_MOQ_CODE} · Kem Size M: 54 lượt thử / tồn 2 -> đề xuất +35); NHAP_AI-SOMILU-M (${SKU_WAC_CODE} · Be Size M: 30 lượt thử / tồn 3 -> đề xuất +25).`,
        [Role.SUPER_ADMIN],
      );
      expect(recordedPoPayloads.at(-1)?.items).toMatchObject([
        { skuCode: SKU_MOQ_CODE, orderedQty: 35 },
        { skuCode: SKU_WAC_CODE, orderedQty: 25 },
      ]);

      const fromSignals = await postAdminChat(
        'Kiểm tra các sản phẩm đang được thử đồ AI nhiều trong tuần qua mà tồn kho thấp và lập nháp đơn nhập hàng',
        [Role.SUPER_ADMIN],
      );
      expect(fromSignals.status).toBe(200);
      expect(recordedPoPayloads.at(-1)?.items).toMatchObject([
        { skuCode: SKU_MOQ_CODE },
        { skuCode: SKU_MODEL_STYLING_CODE },
      ]);
    },
    90_000,
  );

  it(
    'DoD #2.2: falls back to SKU_WAC and LAST_GRN_COST, checks AP exposure ceiling, and returns MISSING_SUPPLIER_COST_CONFIG when no cost exists',
    async () => {
      // 1) Empty supplier priceTiers -> SKU_WAC (520_000)
      const wacRes = await postAdminChat(
        `Lập nháp NHAP_AI v2 cho SKU ${SKU_WAC_CODE}`,
        [Role.WAREHOUSE_MANAGER],
      );
      expect(wacRes.status).toBe(200);
      const wacCard = (
        (wacRes.body.data as Record<string, unknown>).actionCards as Array<Record<string, unknown>>
      ).find((c) => c.type === CopilotActionCardType.PO_DRAFT_CREATED);
      const wacPayload = wacCard?.payload as Record<string, unknown>;
      expect(wacPayload.pricingSource).toBe(NhapAiV2PricingSource.SKU_WAC);
      expect((wacPayload.items as Array<Record<string, unknown>>)[0]?.appliedUnitCostVnd).toBe(
        520_000,
      );

      // 2) Empty tiers + 0 WAC -> LAST_GRN_COST (495_000)
      const grnRes = await postAdminChat(
        `Lập nháp NHAP_AI v2 cho SKU ${SKU_GRN_CODE}`,
        [Role.SUPER_ADMIN],
      );
      expect(grnRes.status).toBe(200);
      const grnCard = (
        (grnRes.body.data as Record<string, unknown>).actionCards as Array<Record<string, unknown>>
      ).find((c) => c.type === CopilotActionCardType.PO_DRAFT_CREATED);
      const grnPayload = grnCard?.payload as Record<string, unknown>;
      expect(grnPayload.pricingSource).toBe(NhapAiV2PricingSource.LAST_GRN_COST);
      expect((grnPayload.items as Array<Record<string, unknown>>)[0]?.appliedUnitCostVnd).toBe(
        495_000,
      );

      // 3) Supplier AP exposure exceeds credit limit (95M + lineCost > 100M) -> apBudgetChecked === false
      const apRes = await postAdminChat(
        `Lập nháp NHAP_AI v2 cho SKU ${SKU_AP_LIMIT_CODE}`,
        [Role.SUPER_ADMIN],
      );
      expect(apRes.status).toBe(200);
      const apCard = (
        (apRes.body.data as Record<string, unknown>).actionCards as Array<Record<string, unknown>>
      ).find((c) => c.type === CopilotActionCardType.PO_DRAFT_CREATED);
      const apPayload = apCard?.payload as Record<string, unknown>;
      expect(apPayload.apBudgetChecked).toBe(false);
      expect(String(apPayload.rationale)).toContain('apBudgetChecked=false');

      // 4) No supplier priceTiers, no WAC, no GRN, no explicit unitCostVnd -> structured MISSING_SUPPLIER_COST_CONFIG (422)
      const beforePoCount = recordedPoPayloads.length;
      const missingRes = await postAdminChat(
        `Lập nháp NHAP_AI v2 cho SKU ${SKU_MISSING_CODE}`,
        [Role.SUPER_ADMIN],
      );
      expect(missingRes.status).toBe(422);
      const errObj = missingRes.body.error as Record<string, unknown>;
      expect(errObj.code).toBe(ErrorCode.MISSING_SUPPLIER_COST_CONFIG);
      const errDetails = errObj.details as Record<string, unknown>;
      expect(errDetails.errorCode).toBe(ErrorCode.MISSING_SUPPLIER_COST_CONFIG);
      expect(errDetails.pricingSource).toBe(NhapAiV2PricingSource.MISSING_SUPPLIER_COST);
      // MUST NOT have posted any fabricated PO to BFF!
      expect(recordedPoPayloads.length).toBe(beforePoCount);

      // 4b) Session route (/internal/copilot/sessions/:id/messages) MUST preserve HTTP 422 (NOT downgrade to 400!)
      const adminToken = makeUnsignedTestJwt({
        sub: 'admin-stage9b-422',
        roles: [Role.SUPER_ADMIN],
        mfaVerified: true,
      });
      const createSessRes = await fetch(`${mcpBaseUrl}/internal/copilot/sessions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: adminToken,
          'x-internal-secret': internalSecret,
        },
        body: JSON.stringify({ title: 'NHAP_AI 422 Regression' }),
      });
      expect(createSessRes.status).toBe(201);
      const createdSessBody = (await createSessRes.json()) as { data: { id: string } };
      const sessMsgRes = await fetch(
        `${mcpBaseUrl}/internal/copilot/sessions/${encodeURIComponent(createdSessBody.data.id)}/messages`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: adminToken,
            'x-internal-secret': internalSecret,
          },
          body: JSON.stringify({ message: `Lập nháp NHAP_AI v2 cho SKU ${SKU_MISSING_CODE}` }),
        },
      );
      expect(sessMsgRes.status).toBe(422);
      const sessErrBody = (await sessMsgRes.json()) as { error: { code: string } };
      expect(sessErrBody.error.code).toBe(ErrorCode.MISSING_SUPPLIER_COST_CONFIG);
    },
    90_000,
  );

  it(
    'DoD #2.3: auto-detects CLEARANCE_ODD_SIZE dead-stock (>60-90d & STR < 30%) and strictly clamps markdown % to protect minMarginGuardPct >= 15%',
    async () => {
      // Case A: Standard dead-stock XL SKU (retail 2_000_000, WAC 1_100_000 -> max safe markdown at 15% floor = 35%)
      const resA = await postAdminChat(
        `Gợi ý xả kho CLEARANCE_ODD_SIZE cho SKU ${SKU_CLEARANCE_CODE}`,
        [Role.SUPER_ADMIN],
      );
      expect(resA.status).toBe(200);
      const cardsA = (resA.body.data as Record<string, unknown>).actionCards as Array<
        Record<string, unknown>
      >;
      const clrCardA = cardsA.find((c) => c.type === CopilotActionCardType.CLEARANCE_CAMPAIGN_DRAFT);
      expect(clrCardA).toBeDefined();
      expect(clrCardA?.status).toBe('NHAP_AI');
      expect(clrCardA?.requiresHumanApproval).toBe(true);
      expect(typeof clrCardA?.approveEndpoint).toBe('string');
      expect(String(clrCardA?.approveEndpoint)).toMatch(
        /^\/api\/v1\/admin\/promotions\/[^/]+\/approve-draft$/,
      );

      const payloadA = clrCardA?.payload as Record<string, unknown>;
      expect(payloadA.campaignType).toBe('CLEARANCE_ODD_SIZE');
      expect(payloadA.minMarginGuardPct).toBe(15);
      expect(payloadA.marginGuardRespected).toBe(true);
      expect(payloadA.totalCandidateSkus).toBe(1);
      const candidatesA = payloadA.candidates as Array<Record<string, unknown>>;
      expect(candidatesA[0]?.skuCode).toBe(SKU_CLEARANCE_CODE);
      expect(Number(candidatesA[0]?.aging61PlusQty)).toBe(12);
      expect(Number(candidatesA[0]?.strPct)).toBeLessThan(30);
      expect(Number(candidatesA[0]?.grossMarginPct)).toBeGreaterThanOrEqual(15);

      // Case B: Tight-margin XS SKU (retail 1_500_000, WAC 1_200_000 -> max safe markdown at 15% floor = 5%!)
      // Even when caller requests 50% discount, margin guard MUST clamp discount to <= 5% so gross margin >= 15%!
      const resB = await postAdminChat(
        `Gợi ý xả kho CLEARANCE_ODD_SIZE cho SKU ${SKU_TIGHT_MARGIN_CODE}`,
        [Role.SUPER_ADMIN],
        { discountPercent: 50, minMarginGuardPct: 15 },
      );
      expect(resB.status).toBe(200);
      const clrCardB = (
        (resB.body.data as Record<string, unknown>).actionCards as Array<Record<string, unknown>>
      ).find((c) => c.type === CopilotActionCardType.CLEARANCE_CAMPAIGN_DRAFT);
      const payloadB = clrCardB?.payload as Record<string, unknown>;
      expect(payloadB.campaignType).toBe('CLEARANCE_ODD_SIZE');
      expect(payloadB.marginGuardRespected).toBe(true);
      expect(Number(payloadB.discountPercent)).toBeLessThanOrEqual(5);
      const candB = (payloadB.candidates as Array<Record<string, unknown>>)[0];
      expect(Number(candB?.suggestedMarkdownPct)).toBeLessThanOrEqual(5);
      expect(Number(candB?.grossMarginPct)).toBeGreaterThanOrEqual(15);
      expect(recordedClearancePayloads.length).toBeGreaterThanOrEqual(2);
      for (const poBody of recordedPoPayloads) {
        expect(String(poBody.rationale ?? '').length).toBeLessThanOrEqual(600);
      }
      for (const clrBody of recordedClearancePayloads) {
        expect(String(clrBody.rationale ?? '').length).toBeLessThanOrEqual(500);
      }
    },
    90_000,
  );

  it(
    'DoD #2.4: Layer-5 Redaction strips numeric cost/WAC/GMROI/agingValue for CATALOG_AI_OPERATOR while preserving gmroiBand, ROP, DOI, STR, Try-On & transactionalDbConnections === 0',
    async () => {
      // 1) Hard System Invariant #6: transactionalDbConnections === 0 on /health & /ready
      const healthRes = await fetch(`${mcpBaseUrl}/health`);
      const healthJson = (await healthRes.json()) as {
        transactionalDbConnections?: number;
        metadata?: { transactionalDbConnections?: number };
      };
      expect(healthRes.status).toBe(200);
      expect(
        healthJson.transactionalDbConnections ?? healthJson.metadata?.transactionalDbConnections,
      ).toBe(0);

      const readyRes = await fetch(`${mcpBaseUrl}/ready`);
      const readyJson = (await readyRes.json()) as Record<string, unknown>;
      expect(readyRes.status).toBe(200);
      expect(readyJson.transactionalDbConnections).toBe(0);

      // 2) CATALOG_AI_OPERATOR calling NHAP_AI v2 executor directly (plus CLEARANCE_ODD_SIZE via HTTP chat):
      //    ALL numeric cost/WAC/GMROI/profit/AP keys MUST be 100% stripped, while safe operational KPIs remain!
      const catalogOpToken = makeUnsignedTestJwt({
        sub: 'op-catalog-01',
        roles: [Role.CATALOG_AI_OPERATOR],
      });

      const poDraftForCatalogOp = await app.harness.jwtContext.run(
        {
          userId: 'op-catalog-01',
          roles: [Role.CATALOG_AI_OPERATOR],
          bearerToken: catalogOpToken,
          correlationId: 'corr-stage9b-layer5',
        },
        () =>
          app.executors.createPurchaseOrderDraft(
            {
              rationale: 'Test Layer-5 redaction for CATALOG_AI_OPERATOR',
              items: [{ skuCode: SKU_MOQ_CODE, useQuantitativeQty: true }],
            },
            [Role.CATALOG_AI_OPERATOR],
          ),
      );

      const poKeyPaths = collectKeyPaths(poDraftForCatalogOp);
      for (const forbiddenKey of [
        'weightedAvgCostVnd',
        'appliedUnitCostVnd',
        'lastGrnUnitCostVnd',
        'gmroi',
        'totalCostVnd',
        'estimatedCostVnd',
        'lineCostVnd',
        'unitCostVnd',
        'cost_price',
        'apBalanceDueVnd',
      ]) {
        const leaked = poKeyPaths.filter(
          (p) => p === forbiddenKey || p.endsWith(`.${forbiddenKey}`),
        );
        expect(leaked).toEqual([]);
      }
      // Prose rationale must NOT leak numeric GMROI or VND unit cost either
      expect(poDraftForCatalogOp.rationale).not.toContain('3.40x');
      expect(poDraftForCatalogOp.rationale).not.toContain('610000');
      expect(poDraftForCatalogOp.rationale).toContain('EXCELLENT');

      // Safe qualitative & operational KPIs MUST stay preserved
      expect(poDraftForCatalogOp.costDataRedacted).toBe(true);
      expect(poDraftForCatalogOp.pricingSource).toBe(NhapAiV2PricingSource.SUPPLIER_MOQ_TIER);
      expect(poDraftForCatalogOp.supplierSlaTier).toBe('A');
      expect(poDraftForCatalogOp.apBudgetChecked).toBe(true);
      expect(poDraftForCatalogOp.items[0]?.gmroiBand).toBe(BiGmroiBand.EXCELLENT);
      expect(poDraftForCatalogOp.items[0]?.ropUnits).toBe(13);
      expect(poDraftForCatalogOp.items[0]?.doiDays).toBe(1.0);
      expect(poDraftForCatalogOp.items[0]?.strPct).toBe(78.5);
      expect(poDraftForCatalogOp.items[0]?.tryonCount7d).toBe(26);
      expect(poDraftForCatalogOp.items[0]?.tryonVelocityMultiplier).toBe(1.48);

      // 3) CATALOG_AI_OPERATOR via HTTP chat for CLEARANCE_ODD_SIZE -> strips WAC, agingValue*, grossMarginPct
      const clrOpRes = await postAdminChat(
        `Gợi ý xả kho CLEARANCE_ODD_SIZE cho SKU ${SKU_CLEARANCE_CODE}`,
        [Role.CATALOG_AI_OPERATOR],
      );
      expect(clrOpRes.status).toBe(200);
      const clrKeyPaths = collectKeyPaths(clrOpRes.body.data);
      for (const forbiddenKey of [
        'weightedAvgCostVnd',
        'agingValue61To90Vnd',
        'agingValue90PlusVnd',
        'grossMarginPct',
        'gmroi',
      ]) {
        const leaked = clrKeyPaths.filter(
          (p) => p === forbiddenKey || p.endsWith(`.${forbiddenKey}`),
        );
        expect(leaked).toEqual([]);
      }
      const clrOpCard = (
        (clrOpRes.body.data as Record<string, unknown>).actionCards as Array<
          Record<string, unknown>
        >
      ).find((c) => c.type === CopilotActionCardType.CLEARANCE_CAMPAIGN_DRAFT);
      const clrOpCand = (
        (clrOpCard?.payload as Record<string, unknown>).candidates as Array<Record<string, unknown>>
      )[0];
      expect(clrOpCand?.gmroiBand).toBe(BiGmroiBand.LOW);
      expect(clrOpCand?.strPct).toBe(18.5);
      expect(clrOpCand?.minMarginGuardPct).toBe(15);
    },
    90_000,
  );

  it(
    'DoD #4: NHAP_AI v2 incorporates modelStylingDemandCount (MODEL_COMBO_RENDERED / MODEL_STYLING_SAVED / MODEL_STYLING_PERSONAL_TRYON) into replenishment priority & rationale while keeping transactionalDbConnections === 0',
    async () => {
      // 1) Pure comparison: same SKU with vs without modelStylingDemandCount -> strictly higher multiplier & qty
      const multWithout = computeTryOnVelocityMultiplier({
        tryonCount7d: 4,
        modelStylingDemandCount: 0,
        tryonToCartRatePct: 25.0,
        tryonToOrderRatePct: 10.0,
        unmetDemandCount: 1,
      });
      const multWith = computeTryOnVelocityMultiplier({
        tryonCount7d: 4,
        modelStylingDemandCount: 18,
        tryonToCartRatePct: 25.0,
        tryonToOrderRatePct: 10.0,
        unmetDemandCount: 1,
      });
      expect(multWith).toBeGreaterThan(multWithout);
      expect(multWith).toBeLessThanOrEqual(1.8);

      const msFixture = nhapAiFixtureItems.find((item) => item.skuCode === SKU_MODEL_STYLING_CODE)!;
      const baseLine = resolveNhapAiV2Line({
        skuId: SKU_MODEL_STYLING_ID,
        skuCode: SKU_MODEL_STYLING_CODE,
        productName: msFixture.productName,
        warehouseCode: 'WH_HN_CENTRAL',
        nhapAiRow: {
          ...msFixture,
          suppliers: msFixture.suppliers.map((s) => ({
            ...s,
            slaTier: s.slaTier as 'A' | 'B' | 'C' | 'D',
          })),
        },
        tryonSignal: {
          tryonCount7d: 4,
          modelStylingDemandCount: 0,
          tryonToCartRatePct: 25.0,
          tryonToOrderRatePct: 10.0,
          unmetDemandCount: 1,
        },
        canSeeCost: true,
      });
      const boostedLine = resolveNhapAiV2Line({
        skuId: SKU_MODEL_STYLING_ID,
        skuCode: SKU_MODEL_STYLING_CODE,
        productName: msFixture.productName,
        warehouseCode: 'WH_HN_CENTRAL',
        nhapAiRow: {
          ...msFixture,
          suppliers: msFixture.suppliers.map((s) => ({
            ...s,
            slaTier: s.slaTier as 'A' | 'B' | 'C' | 'D',
          })),
        },
        tryonSignal: {
          tryonCount7d: 22,
          modelStylingDemandCount: 18,
          tryonToCartRatePct: 36.36,
          tryonToOrderRatePct: 13.64,
          unmetDemandCount: 1,
        },
        canSeeCost: true,
      });

      expect(boostedLine.recommendation.modelStylingDemandCount).toBe(18);
      expect(boostedLine.recommendation.tryonDemandCount).toBeGreaterThan(
        baseLine.recommendation.tryonDemandCount,
      );
      expect(boostedLine.recommendation.tryonVelocityMultiplier).toBeGreaterThan(
        baseLine.recommendation.tryonVelocityMultiplier,
      );
      expect(boostedLine.orderedQty).toBeGreaterThan(baseLine.orderedQty);
      expect(boostedLine.recommendation.rationaleVi).toContain(
        'Nhu cầu cao từ Phối đồ trên Người mẫu & Thử đồ AI',
      );
      expect(baseLine.recommendation.rationaleVi).not.toContain('Phối đồ trên Người mẫu');

      // 2) End-to-end HTTP NHAP_AI v2 PO draft via BFF -> surfaces modelStylingDemandCount & rationale
      const { status, body } = await postAdminChat(
        `Lập nháp NHAP_AI v2 cho SKU ${SKU_MODEL_STYLING_CODE}`,
        [Role.SUPER_ADMIN],
      );
      expect(status).toBe(200);
      const data = body.data as Record<string, unknown>;
      const cards = data.actionCards as Array<Record<string, unknown>>;
      const poCard = cards.find((c) => c.type === CopilotActionCardType.PO_DRAFT_CREATED);
      expect(poCard).toBeDefined();
      const payload = poCard?.payload as Record<string, unknown>;
      const items = payload.items as Array<Record<string, unknown>>;
      expect(items[0]?.skuCode).toBe(SKU_MODEL_STYLING_CODE);
      expect(items[0]?.modelStylingDemandCount).toBe(18);
      expect(Number(items[0]?.tryonDemandCount)).toBeGreaterThanOrEqual(22);
      expect(Number(items[0]?.recommendedOrderQty)).toBeGreaterThan(baseLine.orderedQty);
      expect(String(payload.rationale ?? '')).toContain(
        'Nhu cầu cao từ Phối đồ trên Người mẫu & Thử đồ AI',
      );

      // 3) getTryOnDemandAnalytics (get_tryon_demand_signals) exposes modelStylingDemandCount cleanly
      const adminToken = makeUnsignedTestJwt({
        sub: 'admin-stage5-ms',
        roles: [Role.SUPER_ADMIN],
      });
      const demandAnalytics = await app.harness.jwtContext.run(
        {
          userId: 'admin-stage5-ms',
          roles: [Role.SUPER_ADMIN],
          bearerToken: adminToken,
          correlationId: 'corr-stage5-model-styling',
        },
        () => app.executors.getTryOnDemandAnalytics({ periodDays: 14, limit: 10 }, [Role.SUPER_ADMIN]),
      );
      const msEntry = demandAnalytics.signals.find((s) => s.skuCode === SKU_MODEL_STYLING_CODE);
      expect(msEntry).toBeDefined();
      expect(msEntry?.modelStylingDemandCount).toBe(18);
      expect(msEntry?.tryonDemandCount).toBeGreaterThanOrEqual(22);
      expect(msEntry?.stockoutRisk).toBe('HIGH');

      // 4) Hard System Invariant: transactionalDbConnections === 0 MUST remain 0
      const healthRes = await fetch(`${mcpBaseUrl}/health`);
      const healthJson = (await healthRes.json()) as {
        transactionalDbConnections?: number;
        metadata?: { transactionalDbConnections?: number };
      };
      expect(healthRes.status).toBe(200);
      expect(
        healthJson.transactionalDbConnections ?? healthJson.metadata?.transactionalDbConnections,
      ).toBe(0);
    },
    90_000,
  );

  it(
    'DoD #5: NHAP_AI v2 folds Chatbot unmet demand & Aging >60d cover dampening into optimal qty, emits valid HITL+2FA approveEndpoint, and enforces ZERO hardcoded 850k or stock-levels?limit=200 truncation',
    async () => {
      const msFixture = nhapAiFixtureItems.find((item) => item.skuCode === SKU_MODEL_STYLING_CODE)!;

      // 1) Chatbot unmet demand signal increases velocity & recommended qty and appears in Vietnamese rationale
      const withoutChatbot = resolveNhapAiV2Line({
        skuId: SKU_MODEL_STYLING_ID,
        skuCode: SKU_MODEL_STYLING_CODE,
        productName: msFixture.productName,
        warehouseCode: 'WH_HN_CENTRAL',
        nhapAiRow: {
          ...msFixture,
          suppliers: msFixture.suppliers.map((s) => ({
            ...s,
            slaTier: s.slaTier as 'A' | 'B' | 'C' | 'D',
          })),
        },
        tryonSignal: {
          tryonCount7d: 4,
          unmetDemandCount: 1,
          chatbotDemandCount: 0,
        },
        canSeeCost: true,
      });
      const withChatbot = resolveNhapAiV2Line({
        skuId: SKU_MODEL_STYLING_ID,
        skuCode: SKU_MODEL_STYLING_CODE,
        productName: msFixture.productName,
        warehouseCode: 'WH_HN_CENTRAL',
        nhapAiRow: {
          ...msFixture,
          suppliers: msFixture.suppliers.map((s) => ({
            ...s,
            slaTier: s.slaTier as 'A' | 'B' | 'C' | 'D',
          })),
        },
        tryonSignal: {
          tryonCount7d: 4,
          unmetDemandCount: 1,
          chatbotDemandCount: 9,
        },
        canSeeCost: true,
      });
      expect(withChatbot.recommendation.unmetDemandCount).toBe(10);
      expect(withChatbot.orderedQty).toBeGreaterThan(withoutChatbot.orderedQty);
      expect(withChatbot.recommendation.rationaleVi).toContain('cầu Chatbot 9');

      // 2) Aging >60d + low STR (<30%) dampens targetCoverDemand (preventing overstock on slow-moving inventory) while respecting MOQ
      const freshAgingLine = resolveNhapAiV2Line({
        skuId: SKU_MODEL_STYLING_ID,
        skuCode: SKU_MODEL_STYLING_CODE,
        productName: msFixture.productName,
        warehouseCode: 'WH_HN_CENTRAL',
        nhapAiRow: {
          ...msFixture,
          strPct: 22.0,
          aging61PlusQty: 0,
          aging90PlusQty: 0,
          suppliers: msFixture.suppliers.map((s) => ({
            ...s,
            slaTier: s.slaTier as 'A' | 'B' | 'C' | 'D',
          })),
        },
        canSeeCost: true,
      });
      const heavyAgingLine = resolveNhapAiV2Line({
        skuId: SKU_MODEL_STYLING_ID,
        skuCode: SKU_MODEL_STYLING_CODE,
        productName: msFixture.productName,
        warehouseCode: 'WH_HN_CENTRAL',
        nhapAiRow: {
          ...msFixture,
          strPct: 22.0,
          aging61PlusQty: 12,
          aging90PlusQty: 5,
          suppliers: msFixture.suppliers.map((s) => ({
            ...s,
            slaTier: s.slaTier as 'A' | 'B' | 'C' | 'D',
          })),
        },
        canSeeCost: true,
      });
      expect(heavyAgingLine.targetCoverDemand).toBeLessThan(freshAgingLine.targetCoverDemand);
      expect(heavyAgingLine.orderedQty).toBeLessThan(freshAgingLine.orderedQty);
      expect(heavyAgingLine.orderedQty).toBeGreaterThanOrEqual(15); // MOQ respected
      expect(heavyAgingLine.recommendation.rationaleVi).toContain('tồn >60d: 12 sp');

      // 3) Static source guard: ZERO hardcoded 850k cost & ZERO stock-levels?limit=200 truncation
      const nhapSrc = readFileSync(resolve(import.meta.dirname, 'nhap-ai-v2.ts'), 'utf8');
      const toolsSrc = readFileSync(resolve(import.meta.dirname, 'tools.ts'), 'utf8');
      const forbiddenCostRegex = new RegExp('850_' + '000|850' + '000|850\\.' + '000');
      expect(forbiddenCostRegex.test(nhapSrc)).toBe(false);
      expect(forbiddenCostRegex.test(toolsSrc)).toBe(false);
      expect(toolsSrc.includes('stock-levels?limit=200')).toBe(false);

      // 4) Action card emits valid approveEndpoint for HITL + 2FA session & audit logging
      const { status, body } = await postAdminChat(
        `Lập nháp NHAP_AI v2 cho SKU ${SKU_MOQ_CODE}`,
        [Role.SUPER_ADMIN],
      );
      expect(status).toBe(200);
      const cards = (body.data as Record<string, unknown>).actionCards as Array<
        Record<string, unknown>
      >;
      const poCard = cards.find((c) => c.type === CopilotActionCardType.PO_DRAFT_CREATED);
      expect(poCard).toBeDefined();
      expect(String(poCard?.approveEndpoint ?? '')).toMatch(
        /^\/api\/v1\/admin\/procurement\/purchase-orders\/[^/]+\/submit$/,
      );
      expect(poCard?.status).toBe('NHAP_AI');
      expect(poCard?.requiresHumanApproval).toBe(true);
    },
    90_000,
  );
});
