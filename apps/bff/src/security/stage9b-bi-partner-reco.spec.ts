import 'reflect-metadata';
import { inflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BiInventoryHealthResponseDtoSchema,
  BiPnlWaterfallResponseDtoSchema,
  BiSupplierProfitabilityResponseDtoSchema,
  PersonalizedRecommendationsResponseSchema,
  PersonalizedSignalTag,
  Permission,
  Role,
  ROLE_PERMISSIONS,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Response } from 'express';
import { AdminP2Controller } from '../admin/admin-p2.controller';
import { AdminStage9bBiController } from '../admin/admin-stage9b-bi.controller';
import type { CacheInvalidationService } from '../common/cache-invalidation.service';
import { HttpProxyService } from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import { StorefrontStage9bRecoController } from '../storefront/storefront-stage9b-reco.controller';
import type { AuditLoggerService } from './audit-logger.service';
import type { AuthenticatedRequest } from './auth-types';
import type { JwtVerifierService } from './jwt-verifier.service';

const FORBIDDEN_STAGE9B_COST_KEY_PATTERN =
  /^gmroi$|supplier_?gmroi|wac|cogs|landed_?cost|gateway_?fee|net_?settled|cost_?price|unit_?cost|gross_?profit|net_?profit|profit_?vnd|profit_?pct|profit_?margin|gross_?margin|contribution_?margin|margin_?pct|margin_?vnd|import_?duty|shrinkage_?loss|shipping_?subsidy|inventory_?value|aging_?value|packaging_?cost|total_?po_?value|total_?grn_?value|total_?rtv_?value|balance_?due|debit_?offset|affiliate_?commission|affiliate_?marketing_?cost|gianhap|gia_nhap/i;

function findKeyHits(
  value: unknown,
  pattern: RegExp,
  options: { allowKeys?: ReadonlySet<string> } = {},
  path = '',
): string[] {
  if (value === null || value === undefined || typeof value !== 'object') {
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, idx) =>
      findKeyHits(item, pattern, options, `${path}[${idx}]`),
    );
  }
  const hits: string[] = [];
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = path ? `${path}.${key}` : key;
    if (!options.allowKeys?.has(key) && pattern.test(key)) {
      hits.push(nextPath);
    }
    hits.push(...findKeyHits(entry, pattern, options, nextPath));
  }
  return hits;
}

/** Minimal ZIP entry reader to verify our genuine OOXML `.xlsx` binary archive. */
function extractZipEntryTexts(zipBuf: Buffer): Record<string, string> {
  const files: Record<string, string> = {};
  let offset = 0;
  while (offset + 30 <= zipBuf.length) {
    const sig = zipBuf.readUInt32LE(offset);
    if (sig !== 0x04034b50) break;
    const method = zipBuf.readUInt16LE(offset + 8);
    const compressedSize = zipBuf.readUInt32LE(offset + 18);
    const nameLen = zipBuf.readUInt16LE(offset + 26);
    const extraLen = zipBuf.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const name = zipBuf.subarray(nameStart, nameStart + nameLen).toString('utf8');
    const dataStart = nameStart + nameLen + extraLen;
    const dataSlice = zipBuf.subarray(dataStart, dataStart + compressedSize);
    const inflated = method === 8 ? inflateRawSync(dataSlice) : dataSlice;
    files[name] = inflated.toString('utf8');
    offset = dataStart + compressedSize;
  }
  return files;
}

function createMockBffConfig(): BffConfig {
  return {
    serviceName: '@atelier/bff',
    port: 4000,
    nodeEnv: 'production',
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
    internalServiceSecret: 'internal-secret-stage9b',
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
    permissions: [...(ROLE_PERMISSIONS[role] ?? [])],
    supplierId:
      role === Role.SUPPLIER ? '11111111-1111-4111-8111-111111111101' : null,
    loyaltyTier: 'GOLD',
    mfaVerified: true,
    permissionVersion: 1,
    jti: `jti-stage9b-${role.toLowerCase()}`,
    iat: now,
    exp: now + 900,
    ...overrides,
  };
}

function createMockReq(
  headers: Record<string, string> = {},
): AuthenticatedRequest {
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
    getBody: () => body,
    getHeaders: () => headers,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Stage 9B BFF Security, Canonical SQL BI, Exports, Partner Forecast & Storefront Reco', () => {
  // ==========================================================================
  // 1. Canonical SQL BI Endpoints, Unified Legacy BI & Layer-5 Redaction
  // ==========================================================================
  it('delivers canonical 4-Layer P&L, 6 Inventory KPIs, Supplier Profitability, NHAP_AI v2 inputs & Refresh Audit for SUPER_ADMIN and strips 100% cost/WAC/COGS/GMROI/profit for ORDER_STAFF & CATALOG_AI_OPERATOR', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const auditRecord = vi.fn(async () => 'audit-bi-refresh-01');
    const audit = { record: auditRecord } as unknown as AuditLoggerService;
    const cacheInv = {
      invalidateAndRevalidate: vi.fn(),
    } as unknown as CacheInvalidationService;
    const redis = {} as unknown as BffRedisService;

    const biCtrl = new AdminStage9bBiController(config, proxy, audit);
    const p2Ctrl = new AdminP2Controller(config, proxy, cacheInv, redis, audit);

    const calledUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      calledUrls.push(url);

      if (url.includes('/v1/internal/bi/pnl-waterfall')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              dateFrom: '2026-11-01',
              dateTo: '2026-12-01',
              source: 'MATERIALIZED_VIEW',
              truncated: false,
              totalValidOrders: 10_050,
              excludedNonRevenueOrders: 180,
              totalUnitsSold: 14_200,
              gmvVnd: 25_000_000_000,
              voucherDiscountVnd: 1_200_000_000,
              comboDiscountVnd: 450_000_000,
              loyaltyDiscountVnd: 150_000_000,
              rmaRefundVnd: 700_000_000,
              netRevenueVnd: 22_500_000_000,
              realizedCogsVnd: 9_400_000_000,
              rmaRestockCogsReversalVnd: 250_000_000,
              cogsTotalVnd: 9_400_000_000,
              grossProfitVnd: 13_100_000_000,
              shippingSubsidyVnd: 320_000_000,
              packagingCostTotalVnd: 210_000_000,
              rmaShrinkageLossVnd: 90_000_000,
              dailySeries: [
                {
                  date: '2026-12-01',
                  validOrderCount: 10_050,
                  unitsSold: 14_200,
                  gmvVnd: 25_000_000_000,
                  voucherDiscountVnd: 1_200_000_000,
                  comboDiscountVnd: 450_000_000,
                  loyaltyDiscountVnd: 150_000_000,
                  rmaRefundVnd: 700_000_000,
                  netRevenueVnd: 22_500_000_000,
                  realizedCogsVnd: 9_400_000_000,
                  rmaRestockCogsReversalVnd: 250_000_000,
                  shippingSubsidyVnd: 320_000_000,
                  packagingCostTotalVnd: 210_000_000,
                  rmaShrinkageLossVnd: 90_000_000,
                },
              ],
              byChannel: [
                {
                  dimensionType: 'CHANNEL',
                  dimensionId: 'STOREFRONT',
                  dimensionName: 'Storefront Online',
                  validOrderCount: 8_050,
                  unitsSold: 11_000,
                  gmvVnd: 20_000_000_000,
                  netRevenueVnd: 18_000_000_000,
                  realizedCogsVnd: 7_500_000_000,
                  grossProfitVnd: 10_500_000_000,
                  gmroi: 3.4,
                  gmroiBand: 'EXCELLENT',
                },
              ],
              ledgerReconciliation: {
                reconciled: true,
                inventoryLedgerVarianceVnd: 0,
                paymentTransactionsVarianceVnd: 0,
                einvoicesVarianceVnd: 0,
                totalVarianceVnd: 0,
                inventoryLedgerReferenceCount: 14_200,
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.includes('/v1/internal/bi/payment-einvoice-summary')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              gatewayFeeVnd: 280_000_000,
              netSettledVnd: 22_220_000_000,
              refundTotalVnd: 700_000_000,
              affiliateCommissionVnd: 400_000_000,
              einvoiceSignedTotalVnd: 23_200_000_000,
              einvoiceAdjustmentTotalVnd: -700_000_000,
              einvoiceNetTotalVnd: 22_500_000_000,
              paymentTransactionCount: 10_050,
              einvoiceCount: 10_050,
              dailySeries: [
                {
                  date: '2026-12-01',
                  gatewayFeeVnd: 280_000_000,
                  affiliateCommissionVnd: 400_000_000,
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
              periodDays: 30,
              items: [
                {
                  skuId: 'sku-silk-m',
                  skuCode: 'AT-SILK-M',
                  productId: 'prod-silk',
                  productName: 'Áo Sơ Mi Nam Oxford',
                  warehouseCode: 'WH_HN_CENTRAL',
                  strPct: 78.5,
                  inventoryTurnover: 6.4,
                  doiDays: 9.2,
                  agingQty: { days0To30: 8, days31To60: 2, days61To90: 0, days90Plus: 0 },
                  agingValue: { days0To30: 6_400_000, days31To60: 1_600_000, days61To90: 0, days90Plus: 0 },
                  gmroi: 3.45,
                  gmroiBand: 'EXCELLENT',
                  capitalPriority: true,
                  ropUnits: 18,
                  sigmaDailyDemand: 1.4,
                  avgDailySales: 2.1,
                  leadTimeDays: 6,
                  zScore: 1.65,
                  availableQty: 10,
                  inTransitQty: 0,
                  openPoQty: 0,
                  belowRop: true,
                  deadStockClearanceCandidate: false,
                  weightedAvgCostVnd: 800_000,
                  avgInventoryValueVnd: 8_000_000,
                  annualizedCogsVnd: 51_200_000,
                  grossProfitVnd: 27_600_000,
                },
                {
                  skuId: 'sku-tweed-xl',
                  skuCode: 'AT-TWEED-XL',
                  productId: 'prod-tweed',
                  productName: 'Áo Khoác Tweed Dệt Nổi',
                  warehouseCode: 'WH_HN_CENTRAL',
                  strPct: 18.0,
                  inventoryTurnover: 1.1,
                  doiDays: 112.5,
                  agingQty: { days0To30: 0, days31To60: 4, days61To90: 10, days90Plus: 6 },
                  agingValue: { days0To30: 0, days31To60: 4_800_000, days61To90: 12_000_000, days90Plus: 7_200_000 },
                  gmroi: 0.72,
                  gmroiBand: 'LOW',
                  capitalPriority: false,
                  ropUnits: 5,
                  sigmaDailyDemand: 0.2,
                  avgDailySales: 0.18,
                  leadTimeDays: 7,
                  zScore: 1.65,
                  availableQty: 20,
                  inTransitQty: 0,
                  openPoQty: 0,
                  belowRop: false,
                  deadStockClearanceCandidate: true,
                  weightedAvgCostVnd: 1_200_000,
                  avgInventoryValueVnd: 24_000_000,
                  annualizedCogsVnd: 26_400_000,
                  grossProfitVnd: 17_280_000,
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.includes('/v1/internal/bi/supplier-profitability')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              items: [
                {
                  supplierId: 'sup-a',
                  supplierCode: 'SUP-A-SILK',
                  supplierName: 'Nhà Máy Dệt Kim Nam Việt',
                  slaTier: 'A',
                  totalPos: 12,
                  totalGrnCount: 12,
                  totalRtvCount: 1,
                  onTimeInFullPct: 96.5,
                  qcDefectRatePct: 0.8,
                  avgLeadTimeDays: 5.5,
                  unitsSold: 1800,
                  netRevenueVnd: 3_600_000_000,
                  totalPoValueVnd: 1_450_000_000,
                  totalGrnValueVnd: 1_420_000_000,
                  totalLandedCostVnd: 1_480_000_000,
                  totalRtvValueVnd: 24_000_000,
                  debitOffsetVnd: 24_000_000,
                  apBalanceDueVnd: 310_000_000,
                  avgInventoryValueVnd: 520_000_000,
                  realizedCogsVnd: 1_440_000_000,
                  grossProfitVnd: 2_160_000_000,
                  supplierGmroi: 4.15,
                  gmroiBand: 'EXCELLENT',
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.includes('/v1/internal/bi/nhap-ai-inputs')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              items: [
                {
                  skuId: 'sku-silk-m',
                  skuCode: 'AT-SILK-M',
                  productName: 'Áo Sơ Mi Nam Oxford',
                  warehouseCode: 'WH_HN_CENTRAL',
                  availableQty: 10,
                  inTransitQty: 0,
                  openPoQty: 0,
                  ropUnits: 18,
                  doiDays: 9.2,
                  strPct: 78.5,
                  avgDailySales: 2.1,
                  sigmaDailyDemand: 1.4,
                  leadTimeDays: 6,
                  gmroi: 3.45,
                  gmroiBand: 'EXCELLENT',
                  capitalPriority: true,
                  weightedAvgCostVnd: 800_000,
                  lastGrnUnitCostVnd: 790_000,
                  suppliers: [
                    {
                      supplierId: 'sup-a',
                      supplierName: 'Nhà Máy Dệt Kim Nam Việt',
                      slaTier: 'A',
                      onTimeInFullPct: 96.5,
                      leadTimeDays: 6,
                      moq: 20,
                      isPreferred: true,
                      baseUnitCostVnd: 760_000,
                      apBalanceDueVnd: 310_000_000,
                      priceTiers: [
                        { minQty: 20, maxQty: 49, unitCostVnd: 760_000 },
                        { minQty: 50, maxQty: null, unitCostVnd: 710_000 },
                      ],
                    },
                  ],
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.includes('/v1/tryon/demand-signals')) {
        return new Response(
          JSON.stringify({
            ok: true,
            signals: [
              {
                skuId: 'sku-silk-m',
                skuCode: 'AT-SILK-M',
                tryonCount7d: 64,
                tryonToCartRatePct: 38.5,
                tryonToOrderRatePct: 19.2,
                tryonVelocityMultiplier: 1.45,
                unmetDemandCount: 11,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.includes('/v1/internal/bi/refresh')) {
        return new Response(
          JSON.stringify({ success: true, data: { refreshed: true, rowsUpdated: 10_050 } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response(JSON.stringify({ success: true, data: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    // 1A. SUPER_ADMIN canonical P&L Waterfall + Unified Legacy Endpoints match 100%
    const superPnlCap = createCaptureRes();
    await biCtrl.getCanonicalPnlWaterfall(
      { dateFrom: '2026-11-01', dateTo: '2026-12-01' },
      createMockReq(),
      superPnlCap.res,
      makeUser(Role.SUPER_ADMIN),
    );
    expect(superPnlCap.getStatus()).toBe(200);
    const superPnlData = (superPnlCap.getBody() as { data: unknown }).data;
    const parsedPnl = BiPnlWaterfallResponseDtoSchema.parse(superPnlData);
    expect(parsedPnl.truncated).toBe(false);
    expect(parsedPnl.totalValidOrders).toBe(10_050);
    expect(parsedPnl.gmvVnd).toBe(25_000_000_000);
    expect(parsedPnl.netRevenueVnd).toBe(22_500_000_000);
    expect(parsedPnl.grossProfitVnd).toBe(13_100_000_000);
    // CM = 13.1B - 320M - 280M - 210M - 400M - 90M = 11.8B
    expect(parsedPnl.contributionMarginVnd).toBe(11_800_000_000);
    expect(parsedPnl.ledgerReconciliation.reconciled).toBe(true);
    expect(parsedPnl.ledgerReconciliation.totalVarianceVnd).toBe(0);

    // Unified legacy /reports/pnl-waterfall and /analytics/bi return IDENTICAL GMV & Net Revenue
    const legacyPnlCap = createCaptureRes();
    await p2Ctrl.getPnlWaterfallReport(
      { dateFrom: '2026-11-01', dateTo: '2026-12-01' },
      createMockReq(),
      legacyPnlCap.res,
      makeUser(Role.SUPER_ADMIN),
    );
    const legacyBiCap = createCaptureRes();
    await p2Ctrl.getBiAnalytics(
      { dateFrom: '2026-11-01', dateTo: '2026-12-01' },
      createMockReq(),
      legacyBiCap.res,
      makeUser(Role.SUPER_ADMIN),
    );
    const legacyPnl = (legacyPnlCap.getBody() as { data: Record<string, unknown> }).data;
    const legacyBi = (legacyBiCap.getBody() as { data: Record<string, unknown> }).data;
    expect(legacyPnl.gmvVnd).toBe(parsedPnl.gmvVnd);
    expect(legacyPnl.netRevenueVnd).toBe(parsedPnl.netRevenueVnd);
    expect(legacyPnl.contributionMarginVnd).toBe(parsedPnl.contributionMarginVnd);
    expect(legacyBi.gmvVnd).toBe(parsedPnl.gmvVnd);
    expect(legacyBi.netRevenueVnd).toBe(parsedPnl.netRevenueVnd);
    expect(calledUrls.some((u) => /limit=(200|1000)/.test(u))).toBe(false);

    // 1B. SUPER_ADMIN Inventory Health & Supplier Profitability schema-valid
    const superInvCap = createCaptureRes();
    await biCtrl.getInventoryHealth({}, createMockReq(), superInvCap.res, makeUser(Role.SUPER_ADMIN));
    const parsedInv = BiInventoryHealthResponseDtoSchema.parse(
      (superInvCap.getBody() as { data: unknown }).data,
    );
    expect(parsedInv.heatmap).toHaveLength(12);
    expect(parsedInv.items[0]?.gmroi).toBe(3.45);
    expect(parsedInv.items[0]?.belowRop).toBe(true);
    expect(parsedInv.items[1]?.deadStockClearanceCandidate).toBe(true);

    const superSupCap = createCaptureRes();
    await biCtrl.getSupplierProfitability({}, createMockReq(), superSupCap.res, makeUser(Role.SUPER_ADMIN));
    const parsedSup = BiSupplierProfitabilityResponseDtoSchema.parse(
      (superSupCap.getBody() as { data: unknown }).data,
    );
    expect(parsedSup.items[0]?.supplierGmroi).toBe(4.15);

    // 1C. NHAP_AI v2 inputs enriched with Try-On v2 signals + real MOQ tiers for SUPER_ADMIN
    const superNhapCap = createCaptureRes();
    await biCtrl.getNhapAiInputs({}, createMockReq(), superNhapCap.res, makeUser(Role.SUPER_ADMIN));
    const superNhapItems = (
      superNhapCap.getBody() as { data: { items: Array<Record<string, unknown>> } }
    ).data.items;
    expect(superNhapItems[0]?.tryonVelocityMultiplier).toBe(1.45);
    expect(superNhapItems[0]?.weightedAvgCostVnd).toBe(800_000);

    // 1D. ORDER_STAFF & CATALOG_AI_OPERATOR receive ZERO Layer-5 cost/WAC/COGS/GMROI/profit keys
    //     while preserving gmroiBand, ROP, DOI, STR & availableQty!
    const allowedFlag = new Set(['costDataRedacted']);
    for (const role of [Role.ORDER_STAFF, Role.CATALOG_AI_OPERATOR]) {
      const pnlCap = createCaptureRes();
      await biCtrl.getCanonicalPnlWaterfall({}, createMockReq(), pnlCap.res, makeUser(role));
      expect(
        findKeyHits(pnlCap.getBody(), FORBIDDEN_STAGE9B_COST_KEY_PATTERN, { allowKeys: allowedFlag }),
      ).toEqual([]);
      const pnlBody = (pnlCap.getBody() as { data: Record<string, unknown> }).data;
      expect(pnlBody.costDataRedacted).toBe(true);
      expect(pnlBody.netRevenueVnd).toBe(22_500_000_000);

      const invCap = createCaptureRes();
      await biCtrl.getInventoryHealth({}, createMockReq(), invCap.res, makeUser(role));
      expect(
        findKeyHits(invCap.getBody(), FORBIDDEN_STAGE9B_COST_KEY_PATTERN, { allowKeys: allowedFlag }),
      ).toEqual([]);
      const invItems = (
        invCap.getBody() as { data: { items: Array<Record<string, unknown>> } }
      ).data.items;
      expect(invItems[0]?.gmroiBand).toBe('EXCELLENT');
      expect(invItems[0]?.ropUnits).toBe(18);
      expect(invItems[0]?.strPct).toBe(78.5);
      expect(invItems[0]?.gmroi).toBeUndefined();

      const supCap = createCaptureRes();
      await biCtrl.getSupplierProfitability({}, createMockReq(), supCap.res, makeUser(role));
      expect(
        findKeyHits(supCap.getBody(), FORBIDDEN_STAGE9B_COST_KEY_PATTERN, { allowKeys: allowedFlag }),
      ).toEqual([]);

      const nhapCap = createCaptureRes();
      await biCtrl.getNhapAiInputs({}, createMockReq(), nhapCap.res, makeUser(role));
      expect(
        findKeyHits(nhapCap.getBody(), FORBIDDEN_STAGE9B_COST_KEY_PATTERN, { allowKeys: allowedFlag }),
      ).toEqual([]);
      const nhapItems = (
        nhapCap.getBody() as { data: { items: Array<Record<string, unknown>> } }
      ).data.items;
      expect(nhapItems[0]?.gmroiBand).toBe('EXCELLENT');
      expect(nhapItems[0]?.ropUnits).toBe(18);
      expect(nhapItems[0]?.tryonVelocityMultiplier).toBe(1.45);
    }

    // 1E. POST /api/v1/admin/bi/refresh triggers concurrent refresh & records BI_FACTS_REFRESHED audit
    const refreshCap = createCaptureRes();
    await biCtrl.refreshBiFacts(createMockReq(), refreshCap.res, makeUser(Role.SUPER_ADMIN));
    expect(refreshCap.getStatus()).toBe(200);
    expect(auditRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'BI_FACTS_REFRESHED',
        resourceType: 'bi_materialized_views',
      }),
    );
  });

  // ==========================================================================
  // 2. Genuine CSV (UTF-8 BOM), XLSX (PK ZIP OOXML), PDF (%PDF-1.4) + Layer-5 Redaction
  // ==========================================================================
  it('generates genuine UTF-8 BOM CSV, OOXML XLSX (PK), and %PDF-1.4 exports with full 4-layer P&L for SUPER_ADMIN and 100% cost/GMROI redaction for ORDER_STAFF & CATALOG_AI_OPERATOR', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const audit = { record: vi.fn(async () => null) } as unknown as AuditLoggerService;
    const biCtrl = new AdminStage9bBiController(config, proxy, audit);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/v1/internal/bi/pnl-waterfall')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              dateFrom: '2026-12-01',
              dateTo: '2026-12-01',
              truncated: false,
              totalValidOrders: 50,
              excludedNonRevenueOrders: 2,
              totalUnitsSold: 75,
              gmvVnd: 100_000_000,
              voucherDiscountVnd: 5_000_000,
              comboDiscountVnd: 0,
              loyaltyDiscountVnd: 0,
              rmaRefundVnd: 5_000_000,
              netRevenueVnd: 90_000_000,
              realizedCogsVnd: 38_765_432,
              grossProfitVnd: 51_234_568,
              shippingSubsidyVnd: 1_500_000,
              packagingCostTotalVnd: 900_000,
              rmaShrinkageLossVnd: 500_000,
              dailySeries: [
                {
                  date: '2026-12-01',
                  validOrderCount: 50,
                  unitsSold: 75,
                  gmvVnd: 100_000_000,
                  voucherDiscountVnd: 5_000_000,
                  comboDiscountVnd: 0,
                  loyaltyDiscountVnd: 0,
                  rmaRefundVnd: 5_000_000,
                  netRevenueVnd: 90_000_000,
                  realizedCogsVnd: 38_765_432,
                  shippingSubsidyVnd: 1_500_000,
                  packagingCostTotalVnd: 900_000,
                  rmaShrinkageLossVnd: 500_000,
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
            data: { gatewayFeeVnd: 1_111_111, affiliateCommissionVnd: 2_222_222 },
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
                  skuId: 'sku-exp-1',
                  skuCode: 'AT-SILK-EXP',
                  productName: 'Đầm Lụa Export',
                  warehouseCode: 'WH_HN_CENTRAL',
                  availableQty: 12,
                  inTransitQty: 4,
                  openPoQty: 10,
                  strPct: 72.5,
                  inventoryTurnover: 5.2,
                  doiDays: 14,
                  agingQty: { days0To30: 12, days31To60: 0, days61To90: 0, days90Plus: 0 },
                  agingValue: { days0To30: 9_876_543, days31To60: 0, days61To90: 0, days90Plus: 0 },
                  ropUnits: 15,
                  gmroi: 3.88,
                  gmroiBand: 'EXCELLENT',
                  belowRop: true,
                  deadStockClearanceCandidate: false,
                  weightedAvgCostVnd: 823_045,
                  avgInventoryValueVnd: 9_876_543,
                  grossProfitVnd: 38_320_987,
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

    // 2A. SUPER_ADMIN CSV, XLSX, PDF contain valid binary signatures & complete P&L / GMROI data
    const csvSuper = createCaptureRes();
    await biCtrl.exportBiReport(
      { scope: 'pnl', format: 'csv' },
      createMockReq(),
      csvSuper.res,
      makeUser(Role.SUPER_ADMIN),
    );
    const csvBuf = csvSuper.getBody() as Buffer;
    expect(Buffer.isBuffer(csvBuf)).toBe(true);
    expect(csvBuf[0]).toBe(0xef);
    expect(csvBuf[1]).toBe(0xbb);
    expect(csvBuf[2]).toBe(0xbf);
    expect(csvSuper.getHeaders()['content-disposition']).toContain('attachment; filename=');
    const csvText = csvBuf.toString('utf8');
    expect(csvText).toContain('Realized COGS');
    expect(csvText).toContain('38765432');
    expect(csvText).toContain('Contribution Margin');

    const xlsxSuper = createCaptureRes();
    await biCtrl.exportBiReport(
      { scope: 'inventory_health', format: 'xlsx' },
      createMockReq(),
      xlsxSuper.res,
      makeUser(Role.SUPER_ADMIN),
    );
    const xlsxBuf = xlsxSuper.getBody() as Buffer;
    expect(xlsxBuf.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04])); // PK\x03\x04
    const xlsxEntries = extractZipEntryTexts(xlsxBuf);
    expect(xlsxEntries['[Content_Types].xml']).toContain('spreadsheetml');
    expect(xlsxEntries['xl/workbook.xml']).toContain('Inventory_Health');
    expect(xlsxEntries['xl/worksheets/sheet1.xml']).toContain('823045');
    expect(xlsxEntries['xl/worksheets/sheet1.xml']).toContain('3.88');

    const pdfSuper = createCaptureRes();
    await biCtrl.exportBiReport(
      { scope: 'pnl', format: 'pdf' },
      createMockReq(),
      pdfSuper.res,
      makeUser(Role.SUPER_ADMIN),
    );
    const pdfBuf = pdfSuper.getBody() as Buffer;
    const pdfText = pdfBuf.toString('latin1');
    expect(pdfText.startsWith('%PDF-1.4')).toBe(true);
    expect(pdfText).toContain('xref');
    expect(pdfText).toContain('%%EOF');
    expect(pdfText).toContain('Layer 4 Contribution Margin');

    // 2B. ORDER_STAFF & CATALOG_AI_OPERATOR exports strip 100% COGS/WAC/GMROI/Profit in CSV, XLSX & PDF
    for (const role of [Role.ORDER_STAFF, Role.CATALOG_AI_OPERATOR]) {
      // P&L CSV
      const pnlCsvCap = createCaptureRes();
      await biCtrl.exportBiReport(
        { scope: 'pnl', format: 'csv' },
        createMockReq(),
        pnlCsvCap.res,
        makeUser(role),
      );
      const staffCsv = (pnlCsvCap.getBody() as Buffer).toString('utf8');
      expect(staffCsv.charCodeAt(0)).toBe(0xfeff);
      expect(staffCsv).toContain('90000000'); // Net Revenue preserved
      expect(staffCsv).not.toMatch(/COGS|Gross Profit|Contribution Margin|38765432|51234568|1111111/i);

      // Inventory Health XLSX
      const invXlsxCap = createCaptureRes();
      await biCtrl.exportBiReport(
        { scope: 'inventory_health', format: 'xlsx' },
        createMockReq(),
        invXlsxCap.res,
        makeUser(role),
      );
      const staffXlsxBuf = invXlsxCap.getBody() as Buffer;
      expect(staffXlsxBuf.subarray(0, 2).toString('ascii')).toBe('PK');
      const staffSheetXml = extractZipEntryTexts(staffXlsxBuf)['xl/worksheets/sheet1.xml'] ?? '';
      expect(staffSheetXml).toContain('AT-SILK-EXP');
      expect(staffSheetXml).toContain('EXCELLENT'); // gmroiBand preserved
      expect(staffSheetXml).not.toMatch(/WAC|GMROI|Gross Profit|823045|9876543|3\.88|38320987/i);

      // P&L PDF
      const pnlPdfCap = createCaptureRes();
      await biCtrl.exportBiReport(
        { scope: 'pnl', format: 'pdf' },
        createMockReq(),
        pnlPdfCap.res,
        makeUser(role),
      );
      const staffPdf = (pnlPdfCap.getBody() as Buffer).toString('latin1');
      expect(staffPdf.startsWith('%PDF-1.4')).toBe(true);
      expect(staffPdf).toContain('[LAYER-5 REDACTED]');
      expect(staffPdf).not.toMatch(/COGS|Gross Profit|Contribution Margin|38765432|51234568/i);
    }
  });

  // ==========================================================================
  // 4. Storefront Multi-Signal Personalized Recommendations (Zero-PII + Fallback)
  // ==========================================================================
  it('ranks Storefront personalized recommendations across 5 Zero-PII signals, falls back for guests, never touches private try-on storage, and leaks 0 Layer-5 cost/supplier keys', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);

    const customer = makeUser(Role.CUSTOMER, {
      sub: 'cust-reco-vip-01',
      loyaltyTier: 'DIAMOND',
      mfaVerified: false,
    });

    const calledUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      calledUrls.push(url);

      if (url.includes('/v1/catalog/products')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: [
              {
                id: 'prod-silk-hero',
                slug: 'ao-so-mi-lua-bao-loc',
                name: 'Áo Sơ Mi Nam Oxford Kem Ngà',
                status: 'ACTIVE',
                categorySlug: 'ao-so-mi',
                categoryName: 'Áo sơ mi',
                priceVnd: 2_490_000,
                isTryonEnabled: true,
                // Layer-5 & internal supplier fields that MUST be stripped!
                weightedAvgCostVnd: 810_000,
                supplierId: 'sup-a-secret',
                supplierName: 'Xưởng Lụa Mật',
                grossMarginPct: 67.5,
                variants: [
                  { skuId: 'sku-silk-s', sizeCode: 'S', availableQty: 0 },
                  { skuId: 'sku-silk-m', sizeCode: 'M', availableQty: 7 },
                ],
              },
              {
                id: 'prod-linen-dress',
                slug: 'dam-midi-linen-huu-co',
                name: 'Đầm Midi Linen Hữu Cơ Resort',
                status: 'ACTIVE',
                categorySlug: 'dam-midi',
                categoryName: 'Đầm Midi',
                priceVnd: 2_890_000,
                isTryonEnabled: true,
                variants: [
                  { skuId: 'sku-linen-m', sizeCode: 'M', availableQty: 5 },
                ],
              },
              {
                id: 'prod-excluded-pdp',
                slug: 'blazer-excluded',
                name: 'Blazer Đang Xem',
                status: 'ACTIVE',
                priceVnd: 3_500_000,
                variants: [{ skuId: 'sku-blz-m', sizeCode: 'M', availableQty: 9 }],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.includes('/v1/flash-sales/active')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: [{ productId: 'prod-silk-hero', flashPriceVnd: 2_190_000, discountPct: 12 }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.includes('/v1/tryon/signals')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              items: [
                {
                  productId: 'prod-silk-hero',
                  skuId: 'sku-silk-m',
                  sizeCode: 'M',
                  userId: customer.sub,
                  signalType: 'TRYON_COMPLETED',
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.includes('/v1/tryon/demand-summary')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              items: [
                { productId: 'prod-linen-dress', tryOnSessions: 42 },
                { productId: 'prod-silk-hero', tryOnSessions: 25 },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.includes('/v1/customers/me/body-profile')) {
        return new Response(
          JSON.stringify({ success: true, data: { recommendedSize: 'M' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.includes(`/v1/customers/${customer.sub}/wishlist`)) {
        return new Response(
          JSON.stringify({ success: true, data: [{ productId: 'prod-silk-hero' }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.includes(`/v1/customers/${customer.sub}/loyalty`)) {
        return new Response(
          JSON.stringify({ success: true, data: { tier: 'DIAMOND', rfmSegment: 'CHAMPIONS' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.includes('/internal/chatbot/storefront/sessions')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              items: [
                {
                  id: 'chat-1',
                  title: 'Tư vấn áo sơ mi lụa đi công sở',
                  context: { productIds: ['prod-silk-hero'] },
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.includes('/v1/inventory/availability/batch')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: [
              { skuId: 'sku-silk-s', availableQty: 0 },
              { skuId: 'sku-silk-m', availableQty: 7 },
              { skuId: 'sku-linen-m', availableQty: 5 },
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

    // 4A. Authenticated VIP customer with all 5 signals
    const authVerifier = {
      verifyRequestOptional: vi.fn(async () => customer),
    } as unknown as JwtVerifierService;
    const authRecoCtrl = new StorefrontStage9bRecoController(config, proxy, authVerifier);

    const authCap = createCaptureRes();
    await authRecoCtrl.getPersonalizedRecommendations(
      { surface: 'pdp', excludeProductId: 'prod-excluded-pdp', limit: 6 },
      createMockReq(),
      authCap.res,
    );
    expect(authCap.getStatus()).toBe(200);
    const parsedAuth = PersonalizedRecommendationsResponseSchema.parse(
      (authCap.getBody() as { data: unknown }).data,
    );
    expect(parsedAuth.personalized).toBe(true);
    expect(parsedAuth.fallbackUsed).toBe(false);
    expect(parsedAuth.preferredSize).toBe('M');
    expect(parsedAuth.rfmSegment).toBe('CHAMPIONS');
    expect(parsedAuth.items.map((i) => i.productId)).not.toContain('prod-excluded-pdp');
    expect(parsedAuth.items[0]?.productId).toBe('prod-silk-hero');
    expect(parsedAuth.items[0]?.matchedSizeCode).toBe('M');
    expect(parsedAuth.items[0]?.matchedSizeAvailableQty).toBe(7);
    expect(parsedAuth.items[0]?.isFlashSale).toBe(true);
    expect(parsedAuth.items[0]?.flashSalePriceVnd).toBe(2_190_000);
    expect(parsedAuth.items[0]?.isWishlisted).toBe(true);
    expect(parsedAuth.items[0]?.signalTags).toEqual(
      expect.arrayContaining([
        PersonalizedSignalTag.TRYON_SIGNAL,
        PersonalizedSignalTag.WISHLIST,
        PersonalizedSignalTag.CHAT_INTENT,
        PersonalizedSignalTag.BODY_FIT_MATCH,
        PersonalizedSignalTag.RFM_SEGMENT,
      ]),
    );

    // Zero-PII & Zero Layer-5 / supplier leaks
    expect(
      calledUrls.some(
        (u) => u.includes('atelier-private-tryon') || u.includes('temp_user_images'),
      ),
    ).toBe(false);
    expect(
      findKeyHits(
        authCap.getBody(),
        /wac|cogs|margin|cost_?price|supplier_?id|supplier_?name|gmroi/i,
      ),
    ).toEqual([]);

    // 4B. Anonymous guest fallback -> trending seasonal Try-On products
    const guestVerifier = {
      verifyRequestOptional: vi.fn(async () => null),
    } as unknown as JwtVerifierService;
    const guestRecoCtrl = new StorefrontStage9bRecoController(config, proxy, guestVerifier);

    const guestCap = createCaptureRes();
    await guestRecoCtrl.getPersonalizedRecommendations(
      { surface: 'home', limit: 4 },
      createMockReq(),
      guestCap.res,
    );
    expect(guestCap.getStatus()).toBe(200);
    const parsedGuest = PersonalizedRecommendationsResponseSchema.parse(
      (guestCap.getBody() as { data: unknown }).data,
    );
    expect(parsedGuest.personalized).toBe(false);
    expect(parsedGuest.fallbackUsed).toBe(true);
    expect(parsedGuest.items.length).toBeGreaterThan(0);
    expect(parsedGuest.items[0]?.productId).toBe('prod-linen-dress'); // highest global try-on trending!
    expect(parsedGuest.items[0]?.primarySignalTag).toBe(PersonalizedSignalTag.TRENDING_SEASON);
  });

  it('Adversarial Audit: maps payment-promo byKol -> byAffiliate, redacts marketingBudget/supplierPayable/avgGmroi/poas/commissionVnd for non-cost roles, and unpacks nested ProductSpuDto (variants[].skus[]) + nested Flash Sale items[] in Reco', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const audit = { record: vi.fn(async () => null) } as unknown as AuditLoggerService;
    const biCtrl = new AdminStage9bBiController(config, proxy, audit);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/v1/analytics/attribution')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              totalClicks: 500,
              totalAttributedOrders: 40,
              totalAttributedRevenueVnd: 80_000_000,
              totalCommissionVnd: 6_400_000,
              totalMarketingSpendVnd: 10_000_000,
              marketingBudgetVnd: 25_000_000,
              bySource: [
                {
                  key: 'tiktok',
                  clicks: 300,
                  orders: 25,
                  netRevenueVnd: 50_000_000,
                  commissionVnd: 4_000_000,
                  spendVnd: 4_000_000,
                  roas: 12.5,
                  cacVnd: 160_000,
                },
              ],
              byCampaign: [
                {
                  key: 'aw2026',
                  clicks: 200,
                  orders: 15,
                  netRevenueVnd: 30_000_000,
                  commissionVnd: 2_400_000,
                  spendVnd: 2_400_000,
                  budgetVnd: 15_000_000,
                  roas: 12.5,
                },
              ],
              byKol: [
                {
                  key: 'KOL_LINH',
                  label: 'Linh Atelier',
                  clicks: 150,
                  orders: 12,
                  netRevenueVnd: 24_000_000,
                  commissionVnd: 1_920_000,
                  spendVnd: 1_920_000,
                  roas: 12.5,
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v1/internal/bi/pnl-waterfall')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              dateFrom: '2026-11-01',
              dateTo: '2026-12-01',
              truncated: false,
              totalValidOrders: 40,
              gmvVnd: 85_000_000,
              netRevenueVnd: 80_000_000,
              realizedCogsVnd: 32_000_000,
              grossProfitVnd: 48_000_000,
              supplierPayableVnd: 12_000_000,
              amountPayableVnd: 12_000_000,
              avgGmroi: 3.9,
              marketingBudgetVnd: 25_000_000,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v1/internal/bi/payment-einvoice-summary')) {
        return new Response(
          JSON.stringify({ success: true, data: { gatewayFeeVnd: 800_000, affiliateCommissionVnd: 6_400_000 } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v1/procurement/payables')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: [
              {
                id: 'ap-1',
                supplierName: 'Xưởng Lụa A',
                poNumber: 'PO-01',
                invoiceNumber: 'INV-01',
                status: 'OPEN',
                dueDate: '2026-12-30',
                amountPayableVnd: 98_765_432,
                debitOffsetVnd: 1_000_000,
                paidAmountVnd: 10_000_000,
                balanceDueVnd: 87_765_432,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v1/catalog/products')) {
        // Real canonical ProductSpuDto nested structure: variants[].skus[] + lookbookMainUrl
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              items: [
                {
                  id: 'prod-spu-nested',
                  slug: 'ao-dai-lua-nested',
                  name: 'Áo Blazer Nam Nested',
                  status: 'PUBLISHED',
                  categorySlug: 'ao-khoac',
                  categoryName: 'Áo khoác',
                  minPriceVnd: 2_900_000,
                  isTryonEnabled: true,
                  variants: [
                    {
                      id: 'var-kem',
                      colorName: 'Kem Ngà',
                      lookbookMainUrl: 'http://127.0.0.1:9000/atelier-public/ao-dai-kem.webp',
                      skus: [
                        { id: 'sku-nested-s', sizeCode: 'S', basePriceVnd: 3_200_000, salePriceVnd: 2_900_000, inStock: false },
                        { id: 'sku-nested-m', sizeCode: 'M', basePriceVnd: 3_200_000, salePriceVnd: 2_900_000, inStock: true },
                      ],
                    },
                  ],
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v1/flash-sales/active')) {
        // Real payment-promo nested Flash Sale shape: [{ id, items: [...] }]
        return new Response(
          JSON.stringify({
            success: true,
            data: [
              {
                id: 'fs-nested-01',
                status: 'ACTIVE',
                items: [
                  {
                    productId: 'prod-spu-nested',
                    skuId: 'sku-nested-m',
                    originalPriceVnd: 2_900_000,
                    flashPriceVnd: 2_190_000,
                    remainingQuota: 5,
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v1/inventory/availability/batch')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: { items: [{ skuId: 'sku-nested-m', availableQty: 9 }, { skuId: 'sku-nested-s', availableQty: 0 }] },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ success: true, data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    // 1. SUPER_ADMIN gets byAffiliate populated from upstream byKol + full POAS/commission
    const superRoasCap = createCaptureRes();
    await biCtrl.getRoasAttribution({}, createMockReq(), superRoasCap.res, makeUser(Role.SUPER_ADMIN));
    const superRoas = (superRoasCap.getBody() as { data: Record<string, unknown> }).data;
    expect((superRoas.byAffiliate as Array<Record<string, unknown>>)).toHaveLength(1);
    expect((superRoas.byAffiliate as Array<Record<string, unknown>>)[0]?.key).toBe('KOL_LINH');
    expect((superRoas.summary as Record<string, unknown>).poas).toBeGreaterThan(0);

    // 2. ORDER_STAFF & CATALOG_AI_OPERATOR receive 0 marketingBudget/budgetVnd/supplierPayable/amountPayableVnd/avgGmroi/poas/commissionVnd/spendVnd
    for (const role of [Role.ORDER_STAFF, Role.CATALOG_AI_OPERATOR]) {
      const roasCap = createCaptureRes();
      await biCtrl.getRoasAttribution({}, createMockReq(), roasCap.res, makeUser(role));
      const leaked = findKeyHits(
        roasCap.getBody(),
        /budget|payable|gmroi|poas|commission_?vnd|spend_?vnd|cac_?vnd|gross_?profit|contribution_?margin/i,
        { allowKeys: new Set(['costDataRedacted', 'gmroiBand']) },
      );
      expect(leaked).toEqual([]);
      // byAffiliate is still mapped from byKol (with revenue/orders/roas, 0 commissionVnd)
      const affRows = ((roasCap.getBody() as { data: { byAffiliate: Array<Record<string, unknown>> } }).data).byAffiliate;
      expect(affRows).toHaveLength(1);
      expect(affRows[0]?.key).toBe('KOL_LINH');
      expect(affRows[0]?.commissionVnd).toBeUndefined();

      // V-13: ORDER_STAFF & CATALOG_AI_OPERATOR lack INVENTORY_PO_READ and must receive 403 on ap_payables export
      const apCsvCap = createCaptureRes();
      await biCtrl.exportBiReport(
        { scope: 'ap_payables', format: 'csv' },
        createMockReq(),
        apCsvCap.res,
        makeUser(role),
      );
      expect(apCsvCap.getStatus()).toBe(403);
    }

    // Non-cost role explicitly granted INVENTORY_PO_READ can export ap_payables CSV with ALL supplier payable figures stripped
    const apCsvNonCostCap = createCaptureRes();
    await biCtrl.exportBiReport(
      { scope: 'ap_payables', format: 'csv' },
      createMockReq(),
      apCsvNonCostCap.res,
      makeUser(Role.ORDER_STAFF, { permissions: [Permission.INVENTORY_PO_READ] }),
    );
    const apCsvText = (apCsvNonCostCap.getBody() as Buffer).toString('utf8');
    expect(apCsvText).toContain('PO-01');
    expect(apCsvText).not.toMatch(/98765432|87765432|Tong phai tra|Con no AP/i);

    // 3. Storefront Reco unpacks real ProductSpuDto (variants[].skus[] + lookbookMainUrl) & nested Flash Sale items[]
    const customer = makeUser(Role.CUSTOMER, { sub: 'cust-nested-01', mfaVerified: false });
    const recoCtrl = new StorefrontStage9bRecoController(
      config,
      proxy,
      { verifyRequestOptional: vi.fn(async () => customer) } as unknown as JwtVerifierService,
    );
    const recoCap = createCaptureRes();
    await recoCtrl.getPersonalizedRecommendations(
      { surface: 'home', preferredSize: 'M', limit: 4 },
      createMockReq(),
      recoCap.res,
    );
    expect(recoCap.getStatus()).toBe(200);
    const recoData = PersonalizedRecommendationsResponseSchema.parse(
      (recoCap.getBody() as { data: unknown }).data,
    );
    expect(recoData.items).toHaveLength(1);
    expect(recoData.items[0]?.primaryImageUrl).toBe(
      'http://127.0.0.1:9000/atelier-public/ao-dai-kem.webp',
    );
    expect(recoData.items[0]?.matchedSizeCode).toBe('M');
    expect(recoData.items[0]?.matchedSizeAvailableQty).toBe(9);
    expect(recoData.items[0]?.inStockSizes).toEqual(['M']);
    expect(recoData.items[0]?.isFlashSale).toBe(true);
    expect(recoData.items[0]?.flashSalePriceVnd).toBe(2_190_000);
  });
});
