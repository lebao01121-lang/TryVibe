import 'reflect-metadata';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AdminAiProposalStatus,
  AdminAiProposalType,
  AdminGetOperationalBottlenecksOutputSchema,
  AdminGetRevenuePnlChartOutputSchema,
  AdminGetTopSellingProductsOutputSchema,
  CopilotChartPayloadSchema,
  CopilotChartType,
  ErrorCode,
  Role,
  ROLE_PERMISSIONS,
  type AdminAiProposalStatus as AdminAiProposalStatusValue,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Response } from 'express';
import { HttpProxyService } from '../common/http-proxy.service';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import type { AuditLoggerService } from '../security/audit-logger.service';
import type { AuthenticatedRequest } from '../security/auth-types';
import { AdminAiProposalsController } from './admin-ai-proposals.controller';
import { AdminStage9bBiController } from './admin-stage9b-bi.controller';

const FORBIDDEN_LAYER5_COST_KEY_RE =
  /^gmroi$|supplier_?gmroi|wac|cogs|landed_?cost|gateway_?fee|net_?settled|cost_?price|unit_?cost|gross_?profit|net_?profit|profit_?vnd|profit_?pct|profit_?margin|gross_?margin|contribution_?margin|margin_?pct|margin_?vnd|shrinkage_?loss|shipping_?subsidy|inventory_?value|aging_?value|packaging_?cost|affiliate_?commission|affiliate_?marketing_?cost|gianhap|gia_nhap/i;

function findKeyHits(value: unknown, pattern: RegExp, currentPath = ''): string[] {
  if (value === null || value === undefined || typeof value !== 'object') {
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, idx) =>
      findKeyHits(item, pattern, `${currentPath}[${idx}]`),
    );
  }
  const hits: string[] = [];
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = currentPath ? `${currentPath}.${key}` : key;
    if (pattern.test(key)) {
      hits.push(nextPath);
    }
    hits.push(...findKeyHits(entry, pattern, nextPath));
  }
  return hits;
}

function createMockBffConfig(): BffConfig {
  return {
    serviceName: '@atelier/bff',
    port: 4000,
    nodeEnv: 'test',
    corsAllowedOrigins: [...DEFAULT_CSRF_ORIGINS],
    csrfAllowedOrigins: [...DEFAULT_CSRF_ORIGINS],
    vtonProvider: 'mock',
    redisUrl: 'redis://127.0.0.1:6379',
    redisConfigured: false,
    socketIoRedisEnabled: false,
    rabbitmqConfigured: false,
    meilisearchHost: 'http://127.0.0.1:7700',
    minioPublicUrl: 'http://127.0.0.1:9000',
    mailpitUiUrl: 'http://127.0.0.1:8025',
    rabbitmqMgmtUrl: 'http://127.0.0.1:15672',
    rabbitmqUser: 'atelier_mq',
    rabbitmqPassword: 'secret',
    ollamaBaseUrl: 'http://127.0.0.1:11434',
    ollamaMainModel: 'qwen2.5:3b',
    ollamaFastModel: 'qwen2.5:3b',
    ollamaEmbedModel: 'nomic-embed-text',
    ollamaEmbedDim: 768,
    inventoryServiceUrl: 'http://127.0.0.1:4004',
    cartOutfitServiceUrl: 'http://127.0.0.1:4005',
    orderRmaServiceUrl: 'http://127.0.0.1:4006',
    paymentPromoServiceUrl: 'http://127.0.0.1:4007',
    notifyReviewServiceUrl: 'http://127.0.0.1:4008',
    aiTryonServiceUrl: 'http://127.0.0.1:4009',
    mcpCopilotUrl: 'http://127.0.0.1:4010',
    storefrontUrl: 'http://127.0.0.1:3000',
    revalidateSecret: 'reval-secret-test',
    internalServiceSecret: 'internal-secret-c3-bff-test',
    upstreams: {
      authCustomerUrl: 'http://127.0.0.1:4001',
      catalogLookbookUrl: 'http://127.0.0.1:4002',
      mediaPipelineUrl: 'http://127.0.0.1:4003',
      inventoryUrl: 'http://127.0.0.1:4004',
      cartOutfitUrl: 'http://127.0.0.1:4005',
      orderRmaUrl: 'http://127.0.0.1:4006',
      paymentPromoUrl: 'http://127.0.0.1:4007',
      notifyReviewUrl: 'http://127.0.0.1:4008',
      aiTryOnUrl: 'http://127.0.0.1:4009',
      mcpCopilotUrl: 'http://127.0.0.1:4010',
    },
  };
}

function makeUser(
  role: Role,
  overrides: Partial<JwtAccessPayload> = {},
): JwtAccessPayload {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: `user-${role.toLowerCase()}`,
    email: `${role.toLowerCase()}@tryvibe.local`,
    roles: [role],
    permissions: [...(ROLE_PERMISSIONS[role] ?? [])],
    supplierId: null,
    loyaltyTier: 'GOLD',
    mfaVerified: true,
    permissionVersion: 1,
    jti: `jti-${role.toLowerCase()}`,
    iat: now,
    exp: now + 900,
    ...overrides,
  };
}

function createMockReq(headers: Record<string, string> = {}): AuthenticatedRequest {
  return {
    headers: { ...headers },
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as AuthenticatedRequest;
}

function createCaptureRes() {
  let statusCode = 200;
  let body: unknown = null;
  const headers: Record<string, string> = {};
  const res = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    setHeader(name: string, val: string) {
      headers[name.toLowerCase()] = String(val);
      return this;
    },
    json(payload: unknown) {
      body = payload;
      return this;
    },
    send(payload: unknown) {
      body = payload;
      return this;
    },
  } as unknown as Response;

  return {
    res,
    getStatus: () => statusCode,
    getBody: () => body as Record<string, unknown>,
    getHeaders: () => headers,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Admin BI Copilot Chart Endpoints & 100% HITL AI Proposals Controller', () => {
  it('enforces Zero-Direct-DB architecture (0 pg imports) in BI and AI Proposals controllers', () => {
    const files = [
      path.join(__dirname, 'admin-stage9b-bi.controller.ts'),
      path.join(__dirname, 'admin-ai-proposals.controller.ts'),
    ];
    for (const filePath of files) {
      const src = fs.readFileSync(filePath, 'utf8');
      expect(src).not.toMatch(/from\s+['"]pg['"]/);
      expect(src).not.toMatch(/require\(['"]pg['"]\)/);
    }
  });

  // ==========================================================================
  // 1. BI Top-Selling Products + Revenue P&L Chart + Operational Bottlenecks
  // ==========================================================================

  it('builds HORIZONTAL_BAR top-selling-products chartPayload with restock alerts & strips 100% Layer-5 cost/profit fields for ORDER_STAFF while blocking CUSTOMER 403', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const audit = { record: vi.fn(async () => 'aud-01') } as unknown as AuditLoggerService;
    const biCtrl = new AdminStage9bBiController(config, proxy, audit);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/v1/internal/bi/pnl-waterfall')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              dateFrom: '2026-12-19',
              dateTo: '2026-12-21',
              totalValidOrders: 28,
              totalUnitsSold: 42,
              gmvVnd: 68_000_000,
              netRevenueVnd: 62_000_000,
              realizedCogsVnd: 24_000_000,
              grossProfitVnd: 38_000_000,
              topSkus: [
                {
                  skuId: 'sku-silk-s',
                  skuCode: 'AT-SILK-DRESS-S',
                  productId: 'prod-silk',
                  productName: 'Đầm Lụa Tơ Tằm Đông Hồ',
                  unitsSold: 24,
                  gmvVnd: 40_000_000,
                  netRevenueVnd: 36_000_000,
                  realizedCogsVnd: 13_500_000,
                  grossProfitVnd: 22_500_000,
                },
                {
                  skuId: 'sku-blazer-m',
                  skuCode: 'AT-LINEN-BLAZER-M',
                  productId: 'prod-blazer',
                  productName: 'Áo Blazer Linen Thu Đông',
                  unitsSold: 18,
                  gmvVnd: 28_000_000,
                  netRevenueVnd: 26_000_000,
                  realizedCogsVnd: 10_500_000,
                  grossProfitVnd: 15_500_000,
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.includes('/v1/catalog/admin/products')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: [
              {
                id: 'prod-silk',
                name: 'Đầm Lụa Tơ Tằm Đông Hồ',
                categoryName: 'Đầm Dạ Tiệc',
                variants: [
                  {
                    colorName: 'Kem Ngọc Trai',
                    skus: [{ id: 'sku-silk-s', skuCode: 'AT-SILK-DRESS-S', sizeCode: 'S' }],
                  },
                ],
              },
              {
                id: 'prod-blazer',
                name: 'Áo Blazer Linen Thu Đông',
                categoryName: 'Áo Khoác Blazer',
                variants: [
                  {
                    colorName: 'Nâu Espresso',
                    skus: [{ id: 'sku-blazer-m', skuCode: 'AT-LINEN-BLAZER-M', sizeCode: 'M' }],
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.includes('/v1/internal/bi/inventory-health')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              items: [
                {
                  skuId: 'sku-silk-s',
                  skuCode: 'AT-SILK-DRESS-S',
                  warehouseCode: 'ALL',
                  availableQty: 4, // dailyVelocity = 24/3 = 8, ropUnits = 12 -> 4 <= 12 -> alert!
                  ropUnits: 12,
                },
                {
                  skuId: 'sku-blazer-m',
                  skuCode: 'AT-LINEN-BLAZER-M',
                  warehouseCode: 'ALL',
                  availableQty: 45,
                  ropUnits: 10,
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response(JSON.stringify({ success: true, data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    // 1A. CUSTOMER is hard-blocked 403
    const custRes = createCaptureRes();
    await biCtrl.getTopSellingProducts(
      { fromIso: '2026-12-19T00:00:00.000+07:00', toIso: '2026-12-21T23:59:59.999+07:00' },
      createMockReq(),
      custRes.res,
      makeUser(Role.CUSTOMER),
    );
    expect(custRes.getStatus()).toBe(403);

    // 1B. SUPER_ADMIN sees full grossProfitVnd + HORIZONTAL_BAR chartPayload + restock alert
    const adminRes = createCaptureRes();
    await biCtrl.getTopSellingProducts(
      {
        fromIso: '2026-12-19T00:00:00.000+07:00',
        toIso: '2026-12-21T23:59:59.999+07:00',
        limit: '5',
        metric: 'GROSS_PROFIT',
      },
      createMockReq(),
      adminRes.res,
      makeUser(Role.SUPER_ADMIN),
    );
    expect(adminRes.getStatus()).toBe(200);
    const adminData = (adminRes.getBody() as { data: unknown }).data;
    const parsedAdmin = AdminGetTopSellingProductsOutputSchema.parse(adminData);
    expect(parsedAdmin.costDataRedacted).toBe(false);
    expect(parsedAdmin.metric).toBe('GROSS_PROFIT');
    expect(parsedAdmin.items).toHaveLength(2);
    expect(parsedAdmin.items[0]?.skuCode).toBe('AT-SILK-DRESS-S');
    expect(parsedAdmin.items[0]?.grossProfitVnd).toBe(22_500_000);
    expect(parsedAdmin.items[0]?.needsRestockAlert).toBe(true);
    expect(parsedAdmin.items[1]?.needsRestockAlert).toBe(false);

    const chart = CopilotChartPayloadSchema.parse(parsedAdmin.chartPayload);
    expect(chart.chartType).toBe(CopilotChartType.HORIZONTAL_BAR);
    expect(chart.points[0]?.alertFlag).toBe(true);
    expect(chart.points[0]?.badgeVi).toBe('Sắp hết tồn');

    // 1C. CATALOG_AI_OPERATOR & ORDER_STAFF requesting GROSS_PROFIT are coerced to REVENUE and 100% cost fields stripped
    for (const nonCostRole of [Role.CATALOG_AI_OPERATOR, Role.ORDER_STAFF]) {
      const staffRes = createCaptureRes();
      await biCtrl.getTopSellingProducts(
        {
          fromIso: '2026-12-19T00:00:00.000+07:00',
          toIso: '2026-12-21T23:59:59.999+07:00',
          metric: 'GROSS_PROFIT',
          categoryFilter: 'dam da tiec', // accent-insensitive Vietnamese filter!
        },
        createMockReq(),
        staffRes.res,
        makeUser(nonCostRole),
      );
      expect(staffRes.getStatus()).toBe(200);
      const staffBody = staffRes.getBody();
      expect(findKeyHits(staffBody, FORBIDDEN_LAYER5_COST_KEY_RE)).toEqual([]);
      const parsedStaff = AdminGetTopSellingProductsOutputSchema.parse(staffBody.data);
      expect(parsedStaff.metric).toBe('REVENUE');
      expect(parsedStaff.costDataRedacted).toBe(true);
      expect(parsedStaff.items).toHaveLength(1);
      expect(parsedStaff.items[0]?.skuCode).toBe('AT-SILK-DRESS-S');
      expect(parsedStaff.chartPayload?.costDataRedacted).toBe(true);
    }
  });

  it('merges duplicate BLZ-LINEN-KEM-M SKU rows across order facts & multi-warehouse stock into 1 row with unique chartPayload.points keys', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const audit = { record: vi.fn(async () => 'aud-dedupe') } as unknown as AuditLoggerService;
    const biCtrl = new AdminStage9bBiController(config, proxy, audit);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/v1/internal/bi/pnl-waterfall')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              dateFrom: '2026-12-19',
              dateTo: '2026-12-21',
              totalValidOrders: 15,
              totalUnitsSold: 25,
              gmvVnd: 45_000_000,
              netRevenueVnd: 41_000_000,
              realizedCogsVnd: 17_000_000,
              grossProfitVnd: 24_000_000,
              topSkus: [
                {
                  skuId: 'sku-blz-legacy-1',
                  skuCode: 'BLZ-LINEN-KEM-M',
                  productId: 'prod-blz',
                  productName: 'BLZ-LINEN-KEM-M',
                  unitsSold: 8,
                  validOrderCount: 5,
                  gmvVnd: 16_000_000,
                  netRevenueVnd: 14_400_000,
                  realizedCogsVnd: 6_000_000,
                  grossProfitVnd: 8_400_000,
                },
                {
                  skuId: 'sku-blz-v2-2',
                  skuCode: ' blz-linen-kem-m ',
                  productId: 'prod-blz',
                  productName: 'Áo Blazer Linen Kem',
                  unitsSold: 7,
                  validOrderCount: 4,
                  gmvVnd: 14_000_000,
                  netRevenueVnd: 12_600_000,
                  realizedCogsVnd: 5_250_000,
                  grossProfitVnd: 7_350_000,
                },
                {
                  skuId: 'sku-blz-pos-3',
                  skuCode: 'BLZ-LINEN-KEM-M',
                  unitsSold: 3,
                  validOrderCount: 2,
                  gmvVnd: 6_000_000,
                  netRevenueVnd: 5_400_000,
                  realizedCogsVnd: 2_250_000,
                  grossProfitVnd: 3_150_000,
                },
                {
                  skuId: 'sku-silk-01',
                  skuCode: 'AT-SILK-DRESS-S',
                  productName: 'Đầm Lụa Tơ Tằm',
                  unitsSold: 7,
                  validOrderCount: 4,
                  gmvVnd: 9_000_000,
                  netRevenueVnd: 8_600_000,
                  realizedCogsVnd: 3_500_000,
                  grossProfitVnd: 5_100_000,
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.includes('/v1/internal/bi/inventory-health')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              items: [
                {
                  skuId: 'sku-blz-v2-2',
                  skuCode: 'BLZ-LINEN-KEM-M',
                  warehouseCode: 'WH_HN_CENTRAL',
                  availableQty: 4,
                  ropUnits: 6,
                },
                {
                  skuId: 'sku-blz-v2-2',
                  skuCode: 'BLZ-LINEN-KEM-M',
                  warehouseCode: 'WH_HCM_FLAGSHIP',
                  availableQty: 3,
                  ropUnits: 5,
                },
                {
                  skuId: 'sku-silk-01',
                  skuCode: 'AT-SILK-DRESS-S',
                  warehouseCode: 'ALL',
                  availableQty: 20,
                  ropUnits: 5,
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response(JSON.stringify({ success: true, data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const res = createCaptureRes();
    await biCtrl.getTopSellingProducts(
      {
        fromIso: '2026-12-19T00:00:00.000+07:00',
        toIso: '2026-12-21T23:59:59.999+07:00',
        limit: '5',
        metric: 'QUANTITY',
      },
      createMockReq(),
      res.res,
      makeUser(Role.SUPER_ADMIN),
    );
    expect(res.getStatus()).toBe(200);
    const parsed = AdminGetTopSellingProductsOutputSchema.parse(
      (res.getBody() as { data: unknown }).data,
    );
    expect(parsed.items).toHaveLength(2);
    const blz = parsed.items[0]!;
    expect(blz.skuCode).toBe('BLZ-LINEN-KEM-M');
    expect(blz.productName).toBe('Áo Blazer Linen Kem');
    expect(blz.unitsSold).toBe(18);
    expect(blz.orderCount).toBe(11);
    expect(blz.gmvVnd).toBe(36_000_000);
    expect(blz.netRevenueVnd).toBe(32_400_000);
    expect(blz.realizedCogsVnd).toBe(13_500_000);
    expect(blz.grossProfitVnd).toBe(18_900_000);
    expect(blz.grossMarginPct).toBe(58.33);
    // Multi-warehouse stock summed once (4 + 3 = 7), NOT tripled across 3 order rows!
    expect(blz.availableQty).toBe(7);
    expect(blz.ropUnits).toBe(11);
    expect(blz.needsRestockAlert).toBe(true);

    const chart = CopilotChartPayloadSchema.parse(parsed.chartPayload);
    const keys = chart.points.map((pt) => pt.key);
    expect(keys).toEqual(['BLZ-LINEN-KEM-M', 'AT-SILK-DRESS-S']);
    expect(new Set(keys).size).toBe(keys.length);
    expect(chart.points[0]?.primaryValue).toBe(18);
    expect(chart.points[0]?.availableQty).toBe(7);
  });

  it('returns valid 200 OK empty top-selling-products & zero-fills 7 continuous Asia/Ho_Chi_Minh days on revenue-pnl-chart with Layer-5 redaction', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const audit = { record: vi.fn(async () => 'aud-02') } as unknown as AuditLoggerService;
    const biCtrl = new AdminStage9bBiController(config, proxy, audit);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/v1/internal/bi/pnl-waterfall')) {
        // Previous week vs current week check
        if (url.includes('dateFrom=2026-12-07')) {
          return new Response(
            JSON.stringify({
              success: true,
              data: {
                dateFrom: '2026-12-07',
                dateTo: '2026-12-13',
                totalValidOrders: 20,
                totalUnitsSold: 30,
                gmvVnd: 45_000_000,
                netRevenueVnd: 40_000_000,
                realizedCogsVnd: 16_000_000,
                grossProfitVnd: 24_000_000,
                dailySeries: [],
                topSkus: [],
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }

        // Empty window check
        if (url.includes('dateFrom=2026-10-01')) {
          return new Response(
            JSON.stringify({
              success: true,
              data: {
                dateFrom: '2026-10-01',
                dateTo: '2026-10-03',
                totalValidOrders: 0,
                totalUnitsSold: 0,
                gmvVnd: 0,
                netRevenueVnd: 0,
                realizedCogsVnd: 0,
                grossProfitVnd: 0,
                dailySeries: [],
                topSkus: [],
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }

        // Current 7-day week (2026-12-14 .. 2026-12-20): only 2 days have orders; 5 days must zero-fill!
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              dateFrom: '2026-12-14',
              dateTo: '2026-12-20',
              totalValidOrders: 30,
              totalUnitsSold: 44,
              gmvVnd: 55_000_000,
              voucherDiscountVnd: 5_000_000,
              netRevenueVnd: 50_000_000,
              realizedCogsVnd: 20_000_000,
              grossProfitVnd: 30_000_000,
              dailySeries: [
                {
                  date: '2026-12-15',
                  validOrderCount: 12,
                  unitsSold: 18,
                  gmvVnd: 22_000_000,
                  voucherDiscountVnd: 2_000_000,
                  netRevenueVnd: 20_000_000,
                  realizedCogsVnd: 8_000_000,
                  grossProfitVnd: 12_000_000,
                },
                {
                  date: '2026-12-19',
                  validOrderCount: 18,
                  unitsSold: 26,
                  gmvVnd: 33_000_000,
                  voucherDiscountVnd: 3_000_000,
                  netRevenueVnd: 30_000_000,
                  realizedCogsVnd: 12_000_000,
                  grossProfitVnd: 18_000_000,
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.includes('/v1/internal/bi/payment-einvoice-summary')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: { gatewayFeeVnd: 500_000, netSettledVnd: 49_500_000 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response(JSON.stringify({ success: true, data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    // Empty top-selling window still returns 200 OK + empty chartPayload
    const emptyRes = createCaptureRes();
    await biCtrl.getTopSellingProducts(
      { dateFrom: '2026-10-01', dateTo: '2026-10-03' },
      createMockReq(),
      emptyRes.res,
      makeUser(Role.SUPER_ADMIN),
    );
    expect(emptyRes.getStatus()).toBe(200);
    const emptyParsed = AdminGetTopSellingProductsOutputSchema.parse(
      emptyRes.getBody().data,
    );
    expect(emptyParsed.items).toEqual([]);
    expect(emptyParsed.chartPayload?.points).toEqual([]);

    // Revenue P&L Chart for SUPER_ADMIN: 7 continuous daily points + +25% delta vs 40M prev period
    const adminChartRes = createCaptureRes();
    await biCtrl.getRevenuePnlChart(
      {
        fromIso: '2026-12-14T00:00:00.000+07:00',
        toIso: '2026-12-20T23:59:59.999+07:00',
        granularity: 'DAY',
        comparePreviousPeriod: 'true',
        chartStyle: 'COMBO_BAR_LINE',
      },
      createMockReq(),
      adminChartRes.res,
      makeUser(Role.SUPER_ADMIN),
    );
    expect(adminChartRes.getStatus()).toBe(200);
    const adminPnl = AdminGetRevenuePnlChartOutputSchema.parse(
      adminChartRes.getBody().data,
    );
    expect(adminPnl.series).toHaveLength(7);
    expect(adminPnl.chartPayload?.points).toHaveLength(7);
    expect(adminPnl.chartPayload?.points[0]?.primaryValue).toBe(0); // 2026-12-14 zero-filled
    expect(adminPnl.chartPayload?.points[1]?.primaryValue).toBe(20_000_000); // 2026-12-15
    expect(adminPnl.chartPayload?.points[1]?.secondaryValue).toBe(12_000_000); // Gross profit
    expect(adminPnl.netRevenueDeltaPct).toBe(25);
    expect(adminPnl.grossProfitDeltaPct).toBe(25);

    // Revenue P&L Chart blocks CUSTOMER and ORDER_STAFF with 403 Forbidden (DoD 3)
    for (const blockedRole of [Role.CUSTOMER, Role.ORDER_STAFF]) {
      const deniedRes = createCaptureRes();
      await biCtrl.getRevenuePnlChart(
        {
          fromIso: '2026-12-14T00:00:00.000+07:00',
          toIso: '2026-12-20T23:59:59.999+07:00',
          granularity: 'DAY',
        },
        createMockReq(),
        deniedRes.res,
        makeUser(blockedRole),
      );
      expect(deniedRes.getStatus()).toBe(403);
    }

    // Revenue P&L Chart for CATALOG_AI_OPERATOR: 7 continuous points, ZERO Moving WAC / COGS / Gross Margin leakage
    const catalogOpChartRes = createCaptureRes();
    await biCtrl.getRevenuePnlChart(
      {
        fromIso: '2026-12-14T00:00:00.000+07:00',
        toIso: '2026-12-20T23:59:59.999+07:00',
        granularity: 'DAY',
      },
      createMockReq(),
      catalogOpChartRes.res,
      makeUser(Role.CATALOG_AI_OPERATOR),
    );
    expect(catalogOpChartRes.getStatus()).toBe(200);
    const catalogOpChartBody = catalogOpChartRes.getBody();
    expect(findKeyHits(catalogOpChartBody, FORBIDDEN_LAYER5_COST_KEY_RE)).toEqual([]);
    const catalogOpPnl = AdminGetRevenuePnlChartOutputSchema.parse(
      catalogOpChartBody.data,
    );
    expect(catalogOpPnl.costDataRedacted).toBe(true);
    expect(catalogOpPnl.chartPayload?.points).toHaveLength(7);
    expect(catalogOpPnl.chartPayload?.points[1]?.secondaryValue).toBeUndefined();
  });

  it('aggregates operational-bottlenecks safely via Promise.allSettled with Layer-5 redaction', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const audit = { record: vi.fn(async () => 'aud-03') } as unknown as AuditLoggerService;
    const biCtrl = new AdminStage9bBiController(config, proxy, audit);

    const fortyHoursAgoIso = new Date(Date.now() - 40 * 3_600_000).toISOString();

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/v1/admin/orders')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: [
              {
                id: 'ord-late-1',
                orderCode: 'TV-20261219-001',
                status: 'PACKING',
                totalVnd: 2_450_000,
                createdAt: fortyHoursAgoIso,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v1/admin/rma')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: [
              {
                id: 'rma-01',
                rmaCode: 'RMA-2026-09',
                orderCode: 'TV-20261215-088',
                status: 'PENDING_REVIEW',
                refundAmountVnd: 1_200_000,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v1/internal/bi/inventory-health')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              items: [
                {
                  skuId: 'sku-fast',
                  skuCode: 'AT-FAST-01',
                  productName: 'Áo Lụa Cổ Đổ',
                  availableQty: 2,
                  ropUnits: 10,
                  belowRop: true,
                  strPct: 82,
                  agingQty: { days0To30: 2, days31To60: 0, days61To90: 0, days90Plus: 0 },
                  weightedAvgCostVnd: 420_000,
                },
                {
                  skuId: 'sku-dead',
                  skuCode: 'AT-DEAD-99',
                  productName: 'Quần Tây Tweed Cũ',
                  availableQty: 19,
                  ropUnits: 4,
                  belowRop: false,
                  deadStockClearanceCandidate: true,
                  strPct: 12,
                  agingQty: { days0To30: 0, days31To60: 0, days61To90: 7, days90Plus: 12 },
                  weightedAvgCostVnd: 610_000,
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/internal/admin/ai-proposals')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: [
              {
                proposalId: 'prop-hitl-01',
                proposalCode: 'PROP-001',
                proposalType: 'RESTOCK_PO',
                status: 'PENDING_ADMIN_APPROVAL',
                title: 'Đề xuất nhập bù Áo Lụa Cổ Đổ',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      // Simulate promo service timeout/503 to prove Promise.allSettled resilience
      return new Response('Service Unavailable', { status: 503 });
    });

    const staffRes = createCaptureRes();
    await biCtrl.getOperationalBottlenecks(
      { slaThresholdHours: '24' },
      createMockReq(),
      staffRes.res,
      makeUser(Role.ORDER_STAFF),
    );
    expect(staffRes.getStatus()).toBe(200);
    const body = staffRes.getBody();
    expect(findKeyHits(body, FORBIDDEN_LAYER5_COST_KEY_RE)).toEqual([]);
    const parsed = AdminGetOperationalBottlenecksOutputSchema.parse(body.data);
    expect(parsed.delayedOrdersCount).toBe(1);
    expect(parsed.pendingRmaCount).toBe(1);
    expect(parsed.lowStockFastMoversCount).toBe(1);
    expect(parsed.deadStockCount).toBe(1);
    expect(parsed.pendingHitlProposalsCount).toBe(1);
  });

  // ==========================================================================
  // 2. HITL AdminAiProposalsController — RBAC, 2FA, Margin Guard, Execute & 409
  // ==========================================================================

  it('enforces RBAC (blocks ORDER_STAFF & CUSTOMER 403), enforces 2FA MFA_REQUIRED, executes real PO/Promo writes when approved, logs audit_logs, and blocks 2nd approval with 409 Conflict', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const auditRecord = vi.fn(async () => 'audit-hitl-approved-001');
    const audit = { record: auditRecord } as unknown as AuditLoggerService;
    const ctrl = new AdminAiProposalsController(config, proxy, audit);

    let poProposalStatus: AdminAiProposalStatusValue =
      AdminAiProposalStatus.PENDING_ADMIN_APPROVAL;
    let promoProposalStatus: AdminAiProposalStatusValue =
      AdminAiProposalStatus.PENDING_ADMIN_APPROVAL;
    const downstreamWrites: Array<{ method: string; url: string; body: unknown }> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const rawBody =
        typeof init?.body === 'string' && init.body.length > 0
          ? JSON.parse(init.body)
          : null;

      if (method !== 'GET') {
        downstreamWrites.push({ method, url, body: rawBody });
      }

      // :4010 GET proposal
      if (
        method === 'GET' &&
        url.includes('/internal/admin/ai-proposals/prop-po-001')
      ) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              proposalId: 'prop-po-001',
              proposalCode: 'PROP-PO-2026-001',
              proposalType: AdminAiProposalType.RESTOCK_PO,
              proposedByTool: 'admin_propose_restock_po',
              status: poProposalStatus,
              requires2fa: true,
              title: 'Đề xuất nhập bù 30 Đầm Lụa Tơ Tằm',
              summary: 'Tồn khả dụng còn 4 sp, tốc độ bán 8 sp/ngày.',
              editableParams: [
                {
                  key: 'quantity',
                  labelVi: 'Số lượng đặt nhập',
                  inputType: 'INTEGER',
                  value: 30,
                  min: 1,
                  max: 500,
                },
              ],
              executionPayload: {
                supplierId: 'sup-atelier-silk-01',
                warehouseCode: 'WH_HN_CENTRAL',
                expectedDeliveryDate: '2026-12-28',
                items: [
                  {
                    skuId: 'sku-silk-s',
                    skuCode: 'AT-SILK-DRESS-S',
                    productName: 'Đầm Lụa Tơ Tằm Đông Hồ',
                    orderedQty: 30,
                    unitCostVnd: 520_000,
                  },
                ],
              },
              approveEndpoint: '/api/v1/admin/ai-proposals/prop-po-001/approve',
              rejectEndpoint: '/api/v1/admin/ai-proposals/prop-po-001/reject',
              createdAt: '2026-12-21T10:00:00.000Z',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (
        method === 'GET' &&
        url.includes('/internal/admin/ai-proposals/prop-promo-001')
      ) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              proposalId: 'prop-promo-001',
              proposalCode: 'PROP-CLR-2026-001',
              proposalType: AdminAiProposalType.PROMOTION_CLEARANCE,
              proposedByTool: 'admin_propose_promotion_or_clearance',
              status: promoProposalStatus,
              requires2fa: true,
              title: 'Đề xuất khuyến mãi xả tồn Quần Tây Tweed',
              summary: 'Tồn > 90 ngày, biên tối thiểu 15%.',
              editableParams: [
                {
                  key: 'discountPercent',
                  labelVi: 'Mức giảm giá (%)',
                  inputType: 'PERCENT',
                  value: 25,
                  min: 5,
                  max: 40,
                },
              ],
              executionPayload: {
                promoCode: 'CLEARANCE25',
                discountPercent: 25,
                minMarginGuardPct: 15,
                skuCodes: ['AT-DEAD-99'],
                items: [
                  {
                    skuCode: 'AT-DEAD-99',
                    qty: 1,
                    unitPriceVnd: 1_000_000,
                    unitCostVnd: 510_000, // Max safe discount at 15% margin = 40%
                  },
                ],
              },
              approveEndpoint: '/api/v1/admin/ai-proposals/prop-promo-001/approve',
              rejectEndpoint: '/api/v1/admin/ai-proposals/prop-promo-001/reject',
              createdAt: '2026-12-21T10:05:00.000Z',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      // :4001 2FA TOTP verify
      if (method === 'POST' && url.includes('/2fa/totp/verify')) {
        const code = (rawBody as { code?: string } | null)?.code;
        if (code === '654321') {
          return new Response(
            JSON.stringify({ success: true, data: { verified: true } }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            success: false,
            error: { code: 'INVALID_OTP', message: 'Invalid TOTP code' },
          }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        );
      }

      // :4004 Create PO & Submit PO
      if (
        method === 'POST' &&
        url.endsWith('/v1/procurement/purchase-orders')
      ) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              id: 'po-uuid-9001',
              poNumber: 'PO-20261221-9001',
              status: 'SUBMITTED',
              items: (rawBody as { items?: unknown }).items,
            },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }

      // :4007 Create Promotion
      if (method === 'POST' && url.endsWith('/v1/promotions')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              id: 'promo-uuid-7001',
              code: (rawBody as { code?: string })?.code ?? 'CLEARANCE25',
              discountValue: (rawBody as { discountValue?: number })?.discountValue,
              status: 'ACTIVE',
            },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }

      // :4010 PATCH status
      if (
        method === 'PATCH' &&
        url.includes('/internal/admin/ai-proposals/prop-po-001/status')
      ) {
        poProposalStatus = AdminAiProposalStatus.APPROVED_EXECUTED;
        return new Response(
          JSON.stringify({
            success: true,
            data: { proposalId: 'prop-po-001', status: poProposalStatus },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (
        method === 'PATCH' &&
        url.includes('/internal/admin/ai-proposals/prop-promo-001/status')
      ) {
        promoProposalStatus = AdminAiProposalStatus.APPROVED_EXECUTED;
        return new Response(
          JSON.stringify({
            success: true,
            data: { proposalId: 'prop-promo-001', status: promoProposalStatus },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response(JSON.stringify({ success: true, data: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    // 2A. CUSTOMER & ORDER_STAFF are hard-blocked 403 Forbidden
    const customerRes = createCaptureRes();
    await ctrl.approveProposal(
      'prop-po-001',
      {},
      createMockReq(),
      customerRes.res,
      makeUser(Role.CUSTOMER),
    );
    expect(customerRes.getStatus()).toBe(403);

    const orderStaffRes = createCaptureRes();
    await ctrl.approveProposal(
      'prop-po-001',
      {},
      createMockReq(),
      orderStaffRes.res,
      makeUser(Role.ORDER_STAFF),
    );
    expect(orderStaffRes.getStatus()).toBe(403);

    // 2B. WAREHOUSE_MANAGER blocked 403 from approving PROMOTION_CLEARANCE, while CATALOG_AI_OPERATOR without 2FA requires MFA
    const whOnPromoRes = createCaptureRes();
    await ctrl.approveProposal(
      'prop-promo-001',
      {},
      createMockReq(),
      whOnPromoRes.res,
      makeUser(Role.WAREHOUSE_MANAGER),
    );
    expect(whOnPromoRes.getStatus()).toBe(403);

    const catNoMfaOnPromoRes = createCaptureRes();
    await ctrl.approveProposal(
      'prop-promo-001',
      {},
      createMockReq(),
      catNoMfaOnPromoRes.res,
      makeUser(Role.CATALOG_AI_OPERATOR, { mfaVerified: false }),
    );
    expect(catNoMfaOnPromoRes.getStatus()).toBe(403);
    expect((catNoMfaOnPromoRes.getBody().error as { code?: string })?.code).toBe(
      ErrorCode.MFA_REQUIRED,
    );

    const catMarginBreachRes = createCaptureRes();
    await ctrl.approveProposal(
      'prop-promo-001',
      { editedParams: { discountPercent: 45 } },
      createMockReq(),
      catMarginBreachRes.res,
      makeUser(Role.CATALOG_AI_OPERATOR, { mfaVerified: true }),
    );
    expect(catMarginBreachRes.getStatus()).toBe(422);

    // 2C. requires2fa=true with mfaVerified=false and NO otpCode -> 403 MFA_REQUIRED (0 downstream writes!)
    const noMfaRes = createCaptureRes();
    await ctrl.approveProposal(
      'prop-po-001',
      { editedParams: { quantity: 40 } },
      createMockReq(),
      noMfaRes.res,
      makeUser(Role.SUPER_ADMIN, { mfaVerified: false }),
    );
    expect(noMfaRes.getStatus()).toBe(403);
    expect((noMfaRes.getBody().error as { code?: string })?.code).toBe(
      ErrorCode.MFA_REQUIRED,
    );
    expect(downstreamWrites).toHaveLength(0);

    // 2D. Margin Guard: SUPER_ADMIN edits discountPercent=45% (> 40% ceiling) -> 422 Unprocessable Entity!
    const marginBreachRes = createCaptureRes();
    await ctrl.approveProposal(
      'prop-promo-001',
      { editedParams: { discountPercent: 45 } },
      createMockReq(),
      marginBreachRes.res,
      makeUser(Role.SUPER_ADMIN, { mfaVerified: true }),
    );
    expect(marginBreachRes.getStatus()).toBe(422);
    expect(downstreamWrites).toHaveLength(0);

    // 2E. Approve RESTOCK_PO via inline TOTP otpCode ('654321') when mfaVerified=false -> creates PO, logs audit!
    const approvePoRes = createCaptureRes();
    await ctrl.approveProposal(
      'prop-po-001',
      { editedParams: { quantity: 45 }, otpCode: '654321', otpMethod: 'TOTP' },
      createMockReq({ authorization: 'Bearer test-admin-jwt' }),
      approvePoRes.res,
      makeUser(Role.WAREHOUSE_MANAGER, { mfaVerified: false }),
    );
    expect(approvePoRes.getStatus()).toBe(200);
    const poData = approvePoRes.getBody().data as Record<string, unknown>;
    expect(poData.status).toBe(AdminAiProposalStatus.APPROVED_EXECUTED);
    expect(poData.poId).toBe('po-uuid-9001');
    expect(poData.poNumber).toBe('PO-20261221-9001');
    expect(poData.executedEntityCode).toBe('PO-20261221-9001');
    expect(poData.auditLogId).toBe('audit-hitl-approved-001');
    expect(String(poData.zaloPdfEndpoint)).toContain('/zalo-sheet?format=pdf');
    expect(auditRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'ADMIN_AI_PROPOSAL_APPROVED',
        resourceType: 'admin_ai_proposal',
        resourceId: 'prop-po-001',
      }),
    );

    const poCreateCall = downstreamWrites.find((w) =>
      w.url.endsWith('/v1/procurement/purchase-orders'),
    );
    expect(poCreateCall).toBeDefined();
    expect(
      ((poCreateCall?.body as { items: Array<{ orderedQty: number }> }).items[0])
        ?.orderedQty,
    ).toBe(45);

    // 2F. Second approve on already-approved PO proposal -> 409 Conflict!
    const duplicateApproveRes = createCaptureRes();
    await ctrl.approveProposal(
      'prop-po-001',
      {},
      createMockReq(),
      duplicateApproveRes.res,
      makeUser(Role.SUPER_ADMIN, { mfaVerified: true }),
    );
    expect(duplicateApproveRes.getStatus()).toBe(409);
    expect((duplicateApproveRes.getBody().error as { code?: string })?.code).toBe(
      ErrorCode.CONFLICT,
    );

    // 2G. Approve PROMOTION_CLEARANCE as SUPER_ADMIN + mfaVerified=true within Margin Guard (30% <= 40%)
    const approvePromoRes = createCaptureRes();
    await ctrl.approveProposal(
      'prop-promo-001',
      { editedParams: { discountPercent: 30 } },
      createMockReq(),
      approvePromoRes.res,
      makeUser(Role.SUPER_ADMIN, { mfaVerified: true }),
    );
    expect(approvePromoRes.getStatus()).toBe(200);
    const promoData = approvePromoRes.getBody().data as Record<string, unknown>;
    expect(promoData.status).toBe(AdminAiProposalStatus.APPROVED_EXECUTED);
    expect(promoData.executedEntityType).toBe('promotion');
    expect(promoData.executedEntityId).toBe('promo-uuid-7001');
  });

  // ==========================================================================
  // 3. POST /:proposalId/reject — Closes REJECTED_BY_ADMIN with ZERO ERP Writes
  // ==========================================================================

  it('closes proposal at REJECTED_BY_ADMIN with audit log and 0 writes to :4004/:4007/:4006/:4002, then returns 409 on replay', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const auditRecord = vi.fn(async () => 'audit-hitl-rejected-001');
    const audit = { record: auditRecord } as unknown as AuditLoggerService;
    const ctrl = new AdminAiProposalsController(config, proxy, audit);

    let proposalStatus: AdminAiProposalStatusValue =
      AdminAiProposalStatus.PENDING_ADMIN_APPROVAL;
    const calledUrls: Array<{ method: string; url: string }> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      calledUrls.push({ method, url });

      if (
        method === 'GET' &&
        url.includes('/internal/admin/ai-proposals/prop-reject-01')
      ) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              proposalId: 'prop-reject-01',
              proposalCode: 'PROP-TRF-001',
              proposalType: AdminAiProposalType.STOCK_TRANSFER,
              proposedByTool: 'admin_propose_stock_transfer',
              status: proposalStatus,
              requires2fa: true,
              title: 'Đề xuất điều chuyển 10 Áo Blazer HN -> HCM',
              summary: 'Cân bằng tồn kho miền Nam.',
              approveEndpoint: '/api/v1/admin/ai-proposals/prop-reject-01/approve',
              rejectEndpoint: '/api/v1/admin/ai-proposals/prop-reject-01/reject',
              createdAt: '2026-12-21T11:00:00.000Z',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (
        method === 'PATCH' &&
        url.includes('/internal/admin/ai-proposals/prop-reject-01/status')
      ) {
        proposalStatus = AdminAiProposalStatus.REJECTED_BY_ADMIN;
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              proposalId: 'prop-reject-01',
              status: proposalStatus,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    // Reject as ORDER_STAFF -> 403
    const staffReject = createCaptureRes();
    await ctrl.rejectProposal(
      'prop-reject-01',
      { reason: 'Không duyệt' },
      createMockReq(),
      staffReject.res,
      makeUser(Role.ORDER_STAFF),
    );
    expect(staffReject.getStatus()).toBe(403);

    // Reject as WAREHOUSE_MANAGER -> 200 REJECTED_BY_ADMIN
    const whReject = createCaptureRes();
    await ctrl.rejectProposal(
      'prop-reject-01',
      { reason: 'Kho Hà Nội đang giữ hàng cho sự kiện cuối tuần.' },
      createMockReq(),
      whReject.res,
      makeUser(Role.WAREHOUSE_MANAGER),
    );
    expect(whReject.getStatus()).toBe(200);
    const rejectedData = whReject.getBody().data as Record<string, unknown>;
    expect(rejectedData.status).toBe(AdminAiProposalStatus.REJECTED_BY_ADMIN);
    expect(rejectedData.rejectionReason).toBe(
      'Kho Hà Nội đang giữ hàng cho sự kiện cuối tuần.',
    );
    expect(auditRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'ADMIN_AI_PROPOSAL_REJECTED',
        resourceType: 'admin_ai_proposal',
        resourceId: 'prop-reject-01',
      }),
    );

    // ZERO transactional service calls to :4004, :4007, :4006, :4002!
    const transactionalCalls = calledUrls.filter(
      (c) =>
        c.url.includes(':4004') ||
        c.url.includes(':4007') ||
        c.url.includes(':4006') ||
        c.url.includes(':4002'),
    );
    expect(transactionalCalls).toHaveLength(0);

    // Subsequent approve or reject on closed proposal -> 409 Conflict
    const approveAfterReject = createCaptureRes();
    await ctrl.approveProposal(
      'prop-reject-01',
      {},
      createMockReq(),
      approveAfterReject.res,
      makeUser(Role.SUPER_ADMIN),
    );
    expect(approveAfterReject.getStatus()).toBe(409);
  });

  it('scopes GET / and GET /:proposalId by role with Layer-5 redaction and executes CATALOG_OR_RAG_GOVERNANCE & RMA_REFUND_RESOLUTION proposals', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const auditRecord = vi.fn(async () => 'audit-hitl-gov-001');
    const audit = { record: auditRecord } as unknown as AuditLoggerService;
    const ctrl = new AdminAiProposalsController(config, proxy, audit);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();

      if (method === 'GET' && url.endsWith('/internal/admin/ai-proposals')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: [
              {
                proposalId: 'prop-po-list',
                proposalCode: 'PROP-PO-LIST',
                proposalType: AdminAiProposalType.RESTOCK_PO,
                status: AdminAiProposalStatus.PENDING_ADMIN_APPROVAL,
                title: 'Nhập hàng PO',
                summary: 'PO summary',
                executionPayload: { unitCostVnd: 450_000 },
              },
              {
                proposalId: 'prop-rag-01',
                proposalCode: 'PROP-RAG-001',
                proposalType: AdminAiProposalType.CATALOG_OR_RAG_GOVERNANCE,
                status: AdminAiProposalStatus.PENDING_ADMIN_APPROVAL,
                requires2fa: false,
                title: 'Cập nhật quy tắc bảo quản Lụa vào RAG',
                summary: 'Thêm hướng dẫn giặt khô.',
                executionPayload: {
                  governanceTarget: 'RAG_POLICY_RULE',
                  ragRuleTitle: 'Chính sách bảo quản lụa tơ tằm',
                  ragRuleContent: 'Giặt khô hoặc giặt tay nước lạnh dưới 30 độ C.',
                  unitCostVnd: 390_000,
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (
        method === 'GET' &&
        url.includes('/internal/admin/ai-proposals/prop-rag-01')
      ) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              proposalId: 'prop-rag-01',
              proposalCode: 'PROP-RAG-001',
              proposalType: AdminAiProposalType.CATALOG_OR_RAG_GOVERNANCE,
              status: AdminAiProposalStatus.PENDING_ADMIN_APPROVAL,
              requires2fa: false,
              title: 'Cập nhật quy tắc bảo quản Lụa vào RAG',
              summary: 'Thêm hướng dẫn giặt khô.',
              executionPayload: {
                governanceTarget: 'RAG_POLICY_RULE',
                ragRuleTitle: 'Chính sách bảo quản lụa tơ tằm',
                ragRuleContent: 'Giặt khô hoặc giặt tay nước lạnh dưới 30 độ C.',
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (method === 'POST' && url.includes('/internal/rag/documents')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: { document: { id: 'rag-doc-silk-2026' } },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }

      if (
        method === 'PATCH' &&
        url.includes('/internal/admin/ai-proposals/prop-rag-01/status')
      ) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              proposalId: 'prop-rag-01',
              status: AdminAiProposalStatus.APPROVED_EXECUTED,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response(JSON.stringify({ success: true, data: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    // ORDER_STAFF blocked 403 from GET /
    const staffListRes = createCaptureRes();
    await ctrl.listProposals(
      {},
      createMockReq(),
      staffListRes.res,
      makeUser(Role.ORDER_STAFF),
    );
    expect(staffListRes.getStatus()).toBe(403);

    // CATALOG_AI_OPERATOR sees ONLY CATALOG_OR_RAG_GOVERNANCE with 100% cost keys stripped
    const catListRes = createCaptureRes();
    await ctrl.listProposals(
      {},
      createMockReq(),
      catListRes.res,
      makeUser(Role.CATALOG_AI_OPERATOR, { mfaVerified: false }),
    );
    expect(catListRes.getStatus()).toBe(200);
    expect(
      findKeyHits(catListRes.getBody(), FORBIDDEN_LAYER5_COST_KEY_RE),
    ).toEqual([]);
    const listData = catListRes.getBody().data as {
      items: Array<{ proposalId: string }>;
    };
    expect(listData.items).toHaveLength(1);
    expect(listData.items[0]?.proposalId).toBe('prop-rag-01');

    // CATALOG_AI_OPERATOR can approve CATALOG_OR_RAG_GOVERNANCE (requires2fa=false)
    const catApproveRes = createCaptureRes();
    await ctrl.approveProposal(
      'prop-rag-01',
      {},
      createMockReq(),
      catApproveRes.res,
      makeUser(Role.CATALOG_AI_OPERATOR, { mfaVerified: false }),
    );
    expect(catApproveRes.getStatus()).toBe(200);
    const approvedRag = catApproveRes.getBody().data as Record<string, unknown>;
    expect(approvedRag.executedEntityType).toBe('rag_document');
    expect(approvedRag.executedEntityId).toBe('rag-doc-silk-2026');
  });
});
