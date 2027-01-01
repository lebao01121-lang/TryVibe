import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Role,
  STAGE5_RESTRICTED_FIELD_KEYS,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Request, Response } from 'express';
import { AdminBffController } from '../admin/admin-bff.controller';
import { AdminP2Controller } from '../admin/admin-p2.controller';
import { AdminPhase5Controller } from '../admin/admin-phase5.controller';
import type { CacheInvalidationService } from '../common/cache-invalidation.service';
import { HttpProxyService } from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import {
  redactBffLayer5Fields,
  stripPartnerRestrictedFields,
  stripStorefrontSensitiveFields,
} from '../common/sanitize';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import type { AuditLoggerService } from '../security/audit-logger.service';
import type { AuthenticatedRequest } from '../security/auth-types';
import type { JwtVerifierService } from '../security/jwt-verifier.service';
import { StorefrontCheckoutController } from '../storefront/storefront-checkout.controller';

const FORBIDDEN_KEY_PATTERN =
  /wac|cogs|landed_?cost|landed_?unit_?cost|margin|gateway_?fee|net_?settled|cost|gross_?profit|import_?duty|shrinkage_?loss|shipping_?subsidy|inventory_?value|total_?value|opening_?value|closing_?value|running_?value|remaining_?value|aging_?value|value_?variance|gianhap|gia_nhap/i;

const FORBIDDEN_PARTNER_INTERNAL_KEY_PATTERN =
  /wac|cogs|landed_?cost|landed_?unit_?cost|allocated_?landed_?cost|margin|gateway_?fee|net_?settled|cost_?price|wholesale_?cost|wholesale_?price|unit_?cost_?snapshot|last_?grn_?unit_?cost|effective_?unit_?cost|freight_?cost|packaging_?cost|other_?landed_?cost|gross_?profit|import_?duty|shrinkage_?loss|shipping_?subsidy|inventory_?value|total_?value|opening_?value|closing_?value|running_?value|remaining_?value|aging_?value|value_?variance|carrier_?fee_?variance|expected_?fee|actual_?fee|sale_?price|retail_?price|gianhap|gia_nhap/i;

function findMatchingKeys(
  value: unknown,
  pattern: RegExp,
  options: { allowCostDataRedactedFlag?: boolean } = {},
  path = '',
): string[] {
  if (value === null || value === undefined || typeof value !== 'object') {
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, idx) =>
      findMatchingKeys(item, pattern, options, `${path}[${idx}]`),
    );
  }
  const hits: string[] = [];
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = path ? `${path}.${key}` : key;
    const isAllowedFlag =
      options.allowCostDataRedactedFlag === true && key === 'costDataRedacted';
    if (!isAllowedFlag && pattern.test(key)) {
      hits.push(nextPath);
    }
    hits.push(...findMatchingKeys(entry, pattern, options, nextPath));
  }
  return hits;
}

function findForbiddenCostKeys(
  value: unknown,
  options: { allowCostDataRedactedFlag?: boolean } = {},
  path = '',
): string[] {
  return findMatchingKeys(value, FORBIDDEN_KEY_PATTERN, options, path);
}

function findForbiddenPartnerInternalKeys(value: unknown): string[] {
  return findMatchingKeys(value, FORBIDDEN_PARTNER_INTERNAL_KEY_PATTERN);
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
    revalidateSecret: 'reval-secret',
    internalServiceSecret: 'internal-secret',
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
    email: `${role.toLowerCase()}@atelier.local`,
    roles: [role],
    permissions: [],
    supplierId: role === Role.SUPPLIER ? 'sup-atelier-01' : null,
    loyaltyTier: 'GOLD',
    mfaVerified: true,
    permissionVersion: 1,
    jti: `jti-${role}`,
    iat: now - 10,
    exp: now + 900,
    ...overrides,
  };
}

function createCaptureRes(): {
  res: Response;
  getStatus: () => number;
  getBody: () => unknown;
} {
  let statusCode = 200;
  let capturedBody: unknown = undefined;
  const res = {
    setHeader: vi.fn(),
    status: vi.fn((code: number) => {
      statusCode = code;
      return res;
    }),
    type: vi.fn(() => res),
    send: vi.fn((body?: unknown) => {
      capturedBody = body;
      return res;
    }),
    json: vi.fn((body: unknown) => {
      capturedBody = body;
      return res;
    }),
  } as unknown as Response;

  return {
    res,
    getStatus: () => statusCode,
    getBody: () => capturedBody,
  };
}

function createMockReq(headers: Record<string, string> = {}): Request {
  return {
    headers,
    ip: '127.0.0.1',
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as Request;
}

const ALL_19_STAGE5_FIELDS_SAMPLE: Record<string, unknown> = {
  id: 'rec-001',
  skuCode: 'TV-BLZ-BLK-M',
  availableQty: 12,
  reservedQty: 1,
  committedQty: 0,
  damagedQty: 1,
  // 19 snake_case fields
  weighted_avg_cost_vnd: 820_000,
  total_inventory_value_vnd: 9_840_000,
  last_grn_unit_cost_vnd: 830_000,
  landed_unit_cost_vnd: 845_000,
  freight_cost_vnd: 120_000,
  import_duty_vnd: 85_000,
  packaging_cost_vnd: 35_000,
  other_landed_cost_vnd: 15_000,
  unit_cost_vnd: 820_000,
  total_value_vnd: 1_640_000,
  wac_after_vnd: 825_000,
  unit_cost_snapshot_vnd: 820_000,
  cogs_total_vnd: 1_640_000,
  gross_profit_vnd: 2_100_000,
  gross_margin_pct: 56.15,
  contribution_margin_vnd: 1_850_000,
  contribution_margin_pct: 49.47,
  gateway_fee_vnd: 42_000,
  net_settled_vnd: 3_698_000,
  // 19 camelCase equivalents
  weightedAvgCostVnd: 820_000,
  totalInventoryValueVnd: 9_840_000,
  lastGrnUnitCostVnd: 830_000,
  landedUnitCostVnd: 845_000,
  freightCostVnd: 120_000,
  importDutyVnd: 85_000,
  packagingCostVnd: 35_000,
  otherLandedCostVnd: 15_000,
  unitCostVnd: 820_000,
  totalValueVnd: 1_640_000,
  wacAfterVnd: 825_000,
  unitCostSnapshotVnd: 820_000,
  cogsTotalVnd: 1_640_000,
  grossProfitVnd: 2_100_000,
  grossMarginPct: 56.15,
  contributionMarginVnd: 1_850_000,
  contributionMarginPct: 49.47,
  gatewayFeeVnd: 42_000,
  netSettledVnd: 3_698_000,
};

describe('Stage 5 DoD #5 — BFF Layer-5 Redaction & SQL P&L Proxies', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('strips 100% of all 19+ Stage 5 restricted keys (snake_case & camelCase) recursively for unauthorized roles', () => {
    expect(STAGE5_RESTRICTED_FIELD_KEYS.length).toBeGreaterThanOrEqual(38);

    const nestedPayload: Record<string, unknown> = {
      ...ALL_19_STAGE5_FIELDS_SAMPLE,
      nested: {
        items: [{ ...ALL_19_STAGE5_FIELDS_SAMPLE }],
      },
    };

    for (const role of [
      Role.ORDER_STAFF,
      Role.CATALOG_AI_OPERATOR,
      Role.CUSTOMER,
      Role.SUPPLIER,
    ]) {
      const redacted = redactBffLayer5Fields(nestedPayload, [role]);
      expect(findForbiddenCostKeys(redacted)).toEqual([]);
      expect(redacted.skuCode).toBe('TV-BLZ-BLK-M');
      expect(redacted.availableQty).toBe(12);
    }

    // Storefront & Partner unconditional strippers
    expect(
      findForbiddenCostKeys(stripStorefrontSensitiveFields(nestedPayload)),
    ).toEqual([]);
    expect(
      findForbiddenPartnerInternalKeys(stripPartnerRestrictedFields(nestedPayload)),
    ).toEqual([]);

    // Authorized finance / warehouse roles retain all cost/WAC/margin fields cleanly
    for (const authRole of [Role.SUPER_ADMIN, Role.WAREHOUSE_MANAGER]) {
      const preserved = redactBffLayer5Fields(nestedPayload, [authRole]);
      expect(preserved.weightedAvgCostVnd).toBe(820_000);
      expect(preserved.wac_after_vnd).toBe(825_000);
      expect(preserved.contributionMarginPct).toBe(49.47);
      expect(preserved.gatewayFeeVnd).toBe(42_000);
      expect(preserved.netSettledVnd).toBe(3_698_000);
    }
  });

  it('redacts Stock Card & Valuations proxies for ORDER_STAFF / CATALOG_AI_OPERATOR while preserving authorized fields for SUPER_ADMIN / WAREHOUSE_MANAGER', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const cacheInv = {
      invalidateAndRevalidate: vi.fn(),
    } as unknown as CacheInvalidationService;
    const redis = {} as unknown as BffRedisService;
    const audit = { record: vi.fn() } as unknown as AuditLoggerService;

    const controller = new AdminBffController(
      config,
      proxy,
      cacheInv,
      redis,
      audit,
    );

    const stockCardUpstream = {
      success: true,
      data: {
        skuId: 'sku-blazer-m',
        skuCode: 'TV-BLZ-M',
        warehouseCode: 'CENTRAL_WH',
        openingQty: 10,
        openingValueVnd: 8_000_000,
        closingQty: 18,
        closingValueVnd: 14_760_000,
        weightedAvgCostVnd: 820_000,
        totalInventoryValueVnd: 14_760_000,
        balanced: true,
        currentStock: {
          availableQty: 18,
          reservedQty: 0,
          committedQty: 0,
          inTransitQty: 0,
          damagedQty: 0,
          onHandQty: 18,
        },
        equation: {
          openingQty: 10,
          grnInboundQty: 10,
          rmaRestockQty: 0,
          transferInQty: 0,
          adjustmentPlusQty: 0,
          outboundShipQty: 2,
          outboundRtvQty: 0,
          shrinkageQty: 0,
          transferOutQty: 0,
          adjustmentMinusQty: 0,
          computedClosingQty: 18,
          actualClosingQty: 18,
          qtyVariance: 0,
          valueVarianceVnd: 0,
        },
        movements: [
          {
            id: 'mv-1',
            skuId: 'sku-blazer-m',
            warehouseId: 'wh-1',
            warehouseCode: 'CENTRAL_WH',
            reasonCode: 'GRN_INBOUND',
            deltaAvailable: 10,
            deltaReserved: 0,
            deltaCommitted: 0,
            deltaDamaged: 0,
            deltaInTransit: 0,
            runningQtyAfter: 20,
            runningValueAfterVnd: 16_400_000,
            unitCostVnd: 840_000,
            totalValueVnd: 8_400_000,
            wacAfterVnd: 820_000,
            batchCode: 'LOT-2026-001',
            createdAt: '2026-12-01T10:00:00.000Z',
          },
        ],
      },
    };

    const valuationsUpstream = {
      success: true,
      data: {
        summary: {
          totalSkus: 1,
          totalOnHandQty: 18,
          totalAvailableQty: 18,
          totalReservedQty: 0,
          totalCommittedQty: 0,
          totalInTransitQty: 0,
          totalDamagedQty: 0,
          totalInventoryValueVnd: 14_760_000,
        },
        agingBuckets: [
          {
            bucket: '0-30',
            lotCount: 1,
            qty: 18,
            totalInventoryValueVnd: 14_760_000,
            agingValueVnd: 14_760_000,
            sharePct: 100,
          },
        ],
        fifoLots: [
          {
            lotId: 'lot-1',
            skuId: 'sku-blazer-m',
            skuCode: 'TV-BLZ-M',
            warehouseId: 'wh-1',
            warehouseCode: 'CENTRAL_WH',
            batchCode: 'LOT-2026-001',
            receivedAt: '2026-12-01T10:00:00.000Z',
            ageDays: 1,
            agingBucket: '0-30',
            initialQty: 10,
            remainingQty: 8,
            landedUnitCostVnd: 840_000,
            remainingValueVnd: 6_720_000,
          },
        ],
        items: [
          {
            skuId: 'sku-blazer-m',
            skuCode: 'TV-BLZ-M',
            warehouseId: 'wh-1',
            warehouseCode: 'CENTRAL_WH',
            onHandQty: 18,
            availableQty: 18,
            reservedQty: 0,
            committedQty: 0,
            damagedQty: 0,
            weightedAvgCostVnd: 820_000,
            totalInventoryValueVnd: 14_760_000,
            lastGrnUnitCostVnd: 840_000,
            updatedAt: '2026-12-01T10:00:00.000Z',
          },
        ],
      },
    };

    const requestedUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      const body = url.includes('/stock-card/')
        ? stockCardUpstream
        : valuationsUpstream;
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    // Unauthorized admin roles: 0 cost/WAC/value keys in Stock Card & Valuations
    for (const role of [Role.ORDER_STAFF, Role.CATALOG_AI_OPERATOR]) {
      const scCap = createCaptureRes();
      await controller.getInventoryStockCard(
        'sku-blazer-m',
        { warehouseCode: 'CENTRAL_WH' },
        createMockReq(),
        scCap.res,
        makeUser(role),
      );
      expect(scCap.getStatus()).toBe(200);
      expect(findForbiddenCostKeys(scCap.getBody())).toEqual([]);
      expect((scCap.getBody() as { data: { balanced: boolean } }).data.balanced).toBe(true);

      const valCap = createCaptureRes();
      await controller.listInventoryValuations(
        { warehouseCode: 'CENTRAL_WH' },
        createMockReq(),
        valCap.res,
        makeUser(role),
      );
      expect(valCap.getStatus()).toBe(200);
      expect(findForbiddenCostKeys(valCap.getBody())).toEqual([]);
      expect(
        (valCap.getBody() as { data: { summary: { totalAvailableQty: number } } })
          .data.summary.totalAvailableQty,
      ).toBe(18);
    }

    // Authorized roles see full WAC, Landed Cost & Monetary Values
    for (const role of [Role.SUPER_ADMIN, Role.WAREHOUSE_MANAGER]) {
      const scCap = createCaptureRes();
      await controller.getInventoryStockCard(
        'sku-blazer-m',
        {},
        createMockReq(),
        scCap.res,
        makeUser(role),
      );
      const scData = (scCap.getBody() as { data: Record<string, unknown> }).data;
      expect(scData.weightedAvgCostVnd).toBe(820_000);
      expect(scData.closingValueVnd).toBe(14_760_000);

      const valCap = createCaptureRes();
      await controller.listInventoryValuations(
        {},
        createMockReq(),
        valCap.res,
        makeUser(role),
      );
      const valData = (valCap.getBody() as { data: { summary: Record<string, unknown>; fifoLots: Array<Record<string, unknown>> } }).data;
      expect(valData.summary.totalInventoryValueVnd).toBe(14_760_000);
      expect(valData.fifoLots[0]?.landedUnitCostVnd).toBe(840_000);
    }

    expect(requestedUrls.some((u) => u.includes('/v1/inventory/stock-card/sku-blazer-m'))).toBe(true);
    expect(requestedUrls.some((u) => u.includes('/v1/inventory/valuations'))).toBe(true);
  });

  it('merges SQL P&L Waterfall cleanly without limit=200/1000 truncation and enforces Layer-5 redaction across Reports, BI & Orders', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const cacheInv = {
      invalidateAndRevalidate: vi.fn(),
    } as unknown as CacheInvalidationService;
    const redis = {} as unknown as BffRedisService;
    const audit = { record: vi.fn() } as unknown as AuditLoggerService;

    const p2Ctrl = new AdminP2Controller(config, proxy, cacheInv, redis, audit);
    const phase5Ctrl = new AdminPhase5Controller(
      config,
      proxy,
      cacheInv,
      redis,
      audit,
    );

    const calledUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      calledUrls.push(url);

      if (url.includes('/v1/orders/reports/pnl-source')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              validOrderCount: 120,
              totalOrderCount: 145,
              completedOrderCount: 100,
              cancelledOrderCount: 25,
              rmaCount: 5,
              gmvVnd: 240_000_000,
              voucherComboDiscountVnd: 15_000_000,
              rmaRefundVnd: 5_000_000,
              netRevenueVnd: 220_000_000,
              realizedCogsVnd: 95_000_000,
              rmaRestockCogsReversalVnd: 2_000_000,
              grossProfitVnd: 125_000_000,
              grossMarginPct: 56.82,
              shippingSubsidyVnd: 4_000_000,
              packagingCostVnd: 3_000_000,
              rmaShrinkageLossVnd: 1_000_000,
              topSkus: [
                {
                  skuId: 'sku-1',
                  skuCode: 'TV-BLZ-M',
                  productId: 'prod-1',
                  productName: 'Blazer Kem Ngà',
                  unitsSold: 40,
                  gmvVnd: 80_000_000,
                  voucherComboDiscountVnd: 5_000_000,
                  rmaRefundVnd: 1_000_000,
                  netRevenueVnd: 74_000_000,
                  realizedCogsVnd: 32_000_000,
                  grossProfitVnd: 42_000_000,
                  grossMarginPct: 56.76,
                },
              ],
              dailySeries: [
                {
                  date: '2026-12-01',
                  validOrderCount: 120,
                  gmvVnd: 240_000_000,
                  voucherComboDiscountVnd: 15_000_000,
                  rmaRefundVnd: 5_000_000,
                  netRevenueVnd: 220_000_000,
                  realizedCogsVnd: 95_000_000,
                  shippingSubsidyVnd: 4_000_000,
                  packagingCostVnd: 3_000_000,
                  rmaShrinkageLossVnd: 1_000_000,
                },
              ],
              highRmaSkus: [],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.includes('/v1/payments/reports/pnl-source')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              gatewayFeeVnd: 2_500_000,
              netSettledVnd: 217_500_000,
              totalChargedVnd: 225_000_000,
              totalRefundedVnd: 5_000_000,
              dailySeries: [
                {
                  date: '2026-12-01',
                  gatewayFeeVnd: 2_500_000,
                  netSettledVnd: 217_500_000,
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.includes('/v1/admin/orders')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: [
              {
                id: 'ord-1',
                orderCode: 'TX-20260001',
                status: 'DELIVERED',
                totalAmountVnd: 2_000_000,
                gateway_fee_vnd: 25_000,
                net_settled_vnd: 1_975_000,
                items: [
                  {
                    skuId: 'sku-1',
                    qty: 1,
                    unitPriceVnd: 2_000_000,
                    unitCostSnapshotVnd: 820_000,
                    cogsTotalVnd: 820_000,
                    unit_cost_snapshot_vnd: 820_000,
                    cogs_total_vnd: 820_000,
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response(JSON.stringify({ success: true, data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    // 1. SUPER_ADMIN gets exact 4-layer merged P&L Waterfall
    const adminPnlCap = createCaptureRes();
    await p2Ctrl.getPnlWaterfallReport(
      { range: '30d' },
      createMockReq(),
      adminPnlCap.res,
      makeUser(Role.SUPER_ADMIN),
    );
    const adminPnl = (adminPnlCap.getBody() as { data: Record<string, unknown> }).data;
    expect(adminPnl.gmvVnd).toBe(240_000_000);
    expect(adminPnl.netRevenueVnd).toBe(220_000_000);
    expect(adminPnl.realizedCogsVnd).toBe(95_000_000);
    expect(adminPnl.grossProfitVnd).toBe(125_000_000);
    expect(adminPnl.gatewayFeeVnd).toBe(2_500_000);
    expect(adminPnl.netSettledVnd).toBe(217_500_000);
    // CM = 125M - 4M (shipSub) - 2.5M (gwFee) - 3M (pkg) - 1M (shrink) = 114.5M
    expect(adminPnl.contributionMarginVnd).toBe(114_500_000);
    expect(adminPnl.contributionMarginPct).toBe(52.05);

    // Verify ZERO limit=200 / limit=1000 truncation URLs were called
    expect(calledUrls.some((u) => /limit=(200|1000)/.test(u))).toBe(false);

    // 2. ORDER_STAFF & CATALOG_AI_OPERATOR receive 0 forbidden keys across Reports, BI & Orders
    for (const role of [Role.ORDER_STAFF, Role.CATALOG_AI_OPERATOR]) {
      const pnlCap = createCaptureRes();
      await p2Ctrl.getPnlWaterfallReport(
        { range: '30d' },
        createMockReq(),
        pnlCap.res,
        makeUser(role),
      );
      expect(findForbiddenCostKeys(pnlCap.getBody())).toEqual([]);
      expect((pnlCap.getBody() as { data: { netRevenueVnd: number } }).data.netRevenueVnd).toBe(
        220_000_000,
      );

      const biCap = createCaptureRes();
      await p2Ctrl.getBiAnalytics(
        { range: '30d' },
        createMockReq(),
        biCap.res,
        makeUser(role),
      );
      expect(
        findForbiddenCostKeys(biCap.getBody(), { allowCostDataRedactedFlag: true }),
      ).toEqual([]);

      const ordCap = createCaptureRes();
      await phase5Ctrl.listOrders(
        {},
        createMockReq(),
        ordCap.res,
        makeUser(role),
      );
      expect(findForbiddenCostKeys(ordCap.getBody())).toEqual([]);
    }
  });

  it('counts completed try-ons per Vietnamese day for the overview chart', async () => {
    const config = createMockBffConfig();
    const ctrl = new AdminPhase5Controller(
      config,
      new HttpProxyService(config),
      {} as unknown as CacheInvalidationService,
      {} as unknown as BffRedisService,
      {} as unknown as AuditLoggerService,
    );
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const items = String(input).includes('/v1/tryon/signals')
        ? [
            // 18:30 UTC is already the next morning in Vietnam
            { signalType: 'THU_THANH_CONG', createdAt: '2026-12-31T18:30:00.123456+00:00' },
            { signalType: 'TRYON_COMPLETED', createdAt: '2027-01-01T03:00:00+00:00' },
            { signalType: 'THU_THANH_CONG', createdAt: '2026-12-31T10:00:00+00:00' },
            { signalType: 'MO_PHONG_THU', createdAt: '2026-12-31T10:00:00+00:00' },
          ]
        : [];
      return new Response(JSON.stringify({ success: true, data: { items } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const cap = createCaptureRes();
    await ctrl.getTryOnDemandSummary({}, createMockReq(), cap.res, makeUser(Role.SUPER_ADMIN));
    expect((cap.getBody() as { data: { dailyTryOns: unknown } }).data.dailyTryOns).toEqual({
      '2026-12-31': 1,
      '2027-01-01': 2,
    });
  });

  it('enforces unconditional Layer-5 redaction across ALL Storefront (:3000) endpoints for CUSTOMER', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);

    const customerUser = makeUser(Role.CUSTOMER);
    const jwtVerifier = {
      verifyRequestOptional: vi.fn(async () => customerUser),
    } as unknown as JwtVerifierService;

    const storefrontCtrl = new StorefrontCheckoutController(
      config,
      proxy,
      jwtVerifier,
    );

    const capturedPromoEvalBodies: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/v1/promotions/evaluate') && typeof init?.body === 'string') {
        capturedPromoEvalBodies.push(
          JSON.parse(init.body) as Record<string, unknown>,
        );
      }
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            ...ALL_19_STAGE5_FIELDS_SAMPLE,
            supplierId: 'sup-atelier-01',
            poNumber: 'PO-2026-0001',
            grnNumber: 'GRN-2026-0001',
            amountPayableVnd: 8_200_000,
            suggestedRetailVnd: 2_150_000,
            wholesaleCostVnd: 920_000,
            totalCostVnd: 8_200_000,
            items: [
              {
                skuId: 'sku-1',
                batchCode: 'LOT-2026-001',
                ...ALL_19_STAGE5_FIELDS_SAMPLE,
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    // Storefront (CUSTOMER) endpoints: 0 cost/WAC/margin/fee/supplier leakage
    const orderCap = createCaptureRes();
    await storefrontCtrl.getOrderByCode(
      'TX-20260001',
      createMockReq() as AuthenticatedRequest,
      orderCap.res,
    );
    expect(findForbiddenCostKeys(orderCap.getBody())).toEqual([]);
    expect('supplierId' in ((orderCap.getBody() as { data: Record<string, unknown> }).data)).toBe(false);

    // Storefront /promotions/evaluate: zero-trust userId binding + preserves sizeCode/skuCode/productId
    const promoCap = createCaptureRes();
    await storefrontCtrl.evaluatePromotions(
      {
        voucherCode: 'VIP10',
        userId: 'spoofed-other-user',
        items: [
          {
            skuId: 'sku-1',
            productId: 'prod-1',
            skuCode: 'TV-BLZ-M',
            sizeCode: 'M',
            unitPriceVnd: 2_000_000,
            qty: 1,
            slot: 'OUTERWEAR',
          },
        ],
      },
      createMockReq() as AuthenticatedRequest,
      promoCap.res,
    );
    expect(findForbiddenCostKeys(promoCap.getBody())).toEqual([]);
    const capturedPromoEvalBody = capturedPromoEvalBodies[0];
    expect(capturedPromoEvalBody?.userId).toBe(customerUser.sub);
    expect(
      (capturedPromoEvalBody?.items as Array<Record<string, unknown>>)[0]?.sizeCode,
    ).toBe('M');
  });
});
