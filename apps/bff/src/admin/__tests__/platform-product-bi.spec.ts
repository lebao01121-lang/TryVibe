import { LoyaltyTier, Role, type JwtAccessPayload } from '@atelier/contracts';
import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import type {
  HttpProxyService,
  ProxyRequestOptions,
  ProxyResponseResult,
} from '../../common/http-proxy.service';
import type { BffConfig } from '../../config/env';
import type { AuditLoggerService } from '../../security/audit-logger.service';
import { AdminFinancialReportsController } from '../admin-financial-reports.controller';
import {
  AdminFinancialReportsService,
  normalizeOrderChannel,
} from '../admin-financial-reports.service';

const FIXED_NOW = new Date('2026-12-28T03:00:00.000Z');

function makeUser(roles: Role[]): JwtAccessPayload {
  return {
    sub: '00000000-0000-4000-8000-000000000010',
    email: 'admin@tryvibe.local',
    roles,
    permissions: [],
    permissionVersion: 1,
    mfaVerified: true,
    supplierId: null,
    loyaltyTier: LoyaltyTier.MEMBER,
    jti: 'jti-pp-bi-1',
    iat: 1_798_000_000,
    exp: 1_798_086_400,
  };
}

function makeConfig(): BffConfig {
  return {
    serviceName: '@atelier/bff',
    internalServiceSecret: 'test-internal-secret',
    trustProxyCidrs: [],
    orderRmaServiceUrl: 'http://127.0.0.1:4006',
    paymentPromoServiceUrl: 'http://127.0.0.1:4007',
    inventoryServiceUrl: 'http://127.0.0.1:4004',
    upstreams: {
      catalogLookbookUrl: 'http://127.0.0.1:4002',
    },
  } as unknown as BffConfig;
}

function okJson(body: unknown): ProxyResponseResult {
  return {
    status: 200,
    ok: true,
    body,
    rawText: JSON.stringify(body),
    contentType: 'application/json',
    setCookies: [],
  };
}

function createMockRes() {
  let statusCode = 200;
  let jsonBody: Record<string, unknown> = {};
  const res = {
    setHeader: () => undefined,
    status: (code: number) => {
      statusCode = code;
      return res;
    },
    json: (payload: Record<string, unknown>) => {
      jsonBody = payload;
      return res;
    },
  } as unknown as Response;
  return { res, getStatus: () => statusCode, getBody: () => jsonBody };
}

describe('Platform × Product × Time Cross-Filtered BI (Stage 1.2)', () => {
  const catalogProducts = [
    {
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Áo Blazer Nam Linen Tràng Tiền',
      categorySlug: 'ao-khoac-blazer',
      categoryName: 'Áo Khoác & Blazer',
      variants: [
        {
          id: '22222222-2222-4222-8222-222222222222',
          colorName: 'Kem Ngà',
          lookbookMainUrl: 'http://127.0.0.1:9000/atelier-public/seed/blazer-linen.webp',
          skus: [
            {
              id: '33333333-3333-4333-8333-333333333333',
              skuCode: 'TV-BLZ-01-L',
              sizeCode: 'L',
            },
          ],
        },
      ],
    },
    {
      id: '44444444-4444-4444-8444-444444444444',
      name: 'Quần Tây Smart-Fit Wool',
      categorySlug: 'quan-tay-nam',
      categoryName: 'Quần Tây Nam',
      variants: [
        {
          id: '55555555-5555-4555-8555-555555555555',
          colorName: 'Đen Tuyền',
          lookbookMainUrl: 'http://127.0.0.1:9000/atelier-public/seed/quan-tay.webp',
          skus: [
            {
              id: '66666666-6666-4666-8666-666666666666',
              skuCode: 'TV-PNT-02-M',
              sizeCode: 'M',
            },
          ],
        },
      ],
    },
  ];

  const orders = [
    // 1. Shopee order: 3 ordered, 1 RMA returned -> net soldQty = 2; platformFee = 85k, gatewayFee = 15k, discount = 60k
    {
      id: 'ord-shp-1',
      orderCode: 'SHP-261227001',
      orderChannel: 'SHOPEE_SHOP',
      status: 'DELIVERED',
      subtotalVnd: 2_700_000,
      voucherDiscountVnd: 90_000,
      platformFeeVnd: 85_000,
      gatewayFeeVnd: 15_000,
      shippingFeeVnd: 0,
      grandTotalVnd: 2_610_000,
      paidAt: '2026-12-27T04:00:00.000Z',
      createdAt: '2026-12-27T04:00:00.000Z',
      items: [
        {
          id: 'oi-shp-1',
          productId: '11111111-1111-4111-8111-111111111111',
          skuId: '33333333-3333-4333-8333-333333333333',
          skuCode: 'TV-BLZ-01-L',
          productName: 'Áo Blazer Nam Linen Tràng Tiền',
          colorName: 'Kem Ngà',
          sizeCode: 'L',
          unitPriceVnd: 900_000,
          allocatedDiscountVnd: 90_000, // 30k per unit -> 60k for 2 net units
          qty: 3,
          cancelledQty: 0,
          unitCostSnapshotVnd: 350_000,
          cogsTotalVnd: 1_050_000,
        },
      ],
    },
    // 2. TikTok Shop order: 2 units of Blazer + 1 unit of Pants
    {
      id: 'ord-tts-1',
      orderCode: 'TTS-261227002',
      orderChannel: 'TIKTOK_SHOP',
      status: 'COMPLETED',
      subtotalVnd: 2_400_000,
      voucherDiscountVnd: 120_000,
      platformFeeVnd: 120_000,
      gatewayFeeVnd: 0,
      shippingFeeVnd: 0,
      grandTotalVnd: 2_280_000,
      paidAt: '2026-12-27T08:00:00.000Z',
      createdAt: '2026-12-27T08:00:00.000Z',
      items: [
        {
          id: 'oi-tts-1',
          productId: '11111111-1111-4111-8111-111111111111',
          skuId: '33333333-3333-4333-8333-333333333333',
          skuCode: 'TV-BLZ-01-L',
          productName: 'Áo Blazer Nam Linen Tràng Tiền',
          colorName: 'Kem Ngà',
          sizeCode: 'L',
          unitPriceVnd: 900_000,
          allocatedDiscountVnd: 90_000,
          qty: 2,
          cancelledQty: 0,
          unitCostSnapshotVnd: 350_000,
          cogsTotalVnd: 700_000,
        },
        {
          id: 'oi-tts-2',
          productId: '44444444-4444-4444-8444-444444444444',
          skuId: '66666666-6666-4666-8666-666666666666',
          skuCode: 'TV-PNT-02-M',
          productName: 'Quần Tây Smart-Fit Wool',
          colorName: 'Đen Tuyền',
          sizeCode: 'M',
          unitPriceVnd: 600_000,
          allocatedDiscountVnd: 30_000,
          qty: 1,
          cancelledQty: 0,
          unitCostSnapshotVnd: 220_000,
          cogsTotalVnd: 220_000,
        },
      ],
    },
    // 3. Facebook Messenger CSKH order: 1 unit Pants
    {
      id: 'ord-fbm-1',
      orderCode: 'FBM-261226003',
      orderChannel: 'FACEBOOK_MESSENGER',
      status: 'CONFIRMED',
      subtotalVnd: 600_000,
      voucherDiscountVnd: 0,
      platformFeeVnd: 0,
      gatewayFeeVnd: 0,
      shippingFeeVnd: 30_000,
      grandTotalVnd: 630_000,
      paidAt: '2026-12-26T09:00:00.000Z',
      createdAt: '2026-12-26T09:00:00.000Z',
      items: [
        {
          id: 'oi-fbm-1',
          productId: '44444444-4444-4444-8444-444444444444',
          skuId: '66666666-6666-4666-8666-666666666666',
          skuCode: 'TV-PNT-02-M',
          productName: 'Quần Tây Smart-Fit Wool',
          colorName: 'Đen Tuyền',
          sizeCode: 'M',
          unitPriceVnd: 600_000,
          allocatedDiscountVnd: 0,
          qty: 1,
          cancelledQty: 0,
          unitCostSnapshotVnd: 220_000,
          cogsTotalVnd: 220_000,
        },
      ],
    },
    // 4. KOL_SEEDING 0₫ sample gift -> MUST be excluded from commercial soldQty & revenue
    {
      id: 'ord-seed-1',
      orderCode: 'KOL-SEED-001',
      orderChannel: 'KOL_SEEDING',
      status: 'DELIVERED',
      subtotalVnd: 0,
      grandTotalVnd: 0,
      createdAt: '2026-12-27T05:00:00.000Z',
      items: [
        {
          id: 'oi-seed-1',
          skuCode: 'TV-BLZ-01-L',
          productName: 'Áo Blazer Nam Linen Tràng Tiền',
          colorName: 'Kem Ngà',
          sizeCode: 'L',
          unitPriceVnd: 0,
          qty: 5,
          cancelledQty: 0,
          cogsTotalVnd: 1_750_000,
        },
      ],
    },
  ];

  const rmas = [
    {
      id: 'rma-shp-1',
      orderId: 'ord-shp-1',
      orderCode: 'SHP-261227001',
      status: 'COMPLETED',
      refundAmountVnd: 0,
      createdAt: '2026-12-27T11:00:00.000Z',
      items: [
        {
          orderItemId: 'oi-shp-1',
          skuId: '33333333-3333-4333-8333-333333333333',
          skuCode: 'TV-BLZ-01-L',
          qty: 1,
        },
      ],
    },
  ];

  function createHarness() {
    const proxy = {
      request: vi.fn(async (opts: ProxyRequestOptions) => {
        if (opts.url.includes('/v1/admin/orders')) {
          return okJson({ data: { items: orders, totalPages: 1 } });
        }
        if (opts.url.includes('/v1/admin/rma')) {
          return okJson({ data: { items: rmas, totalPages: 1 } });
        }
        if (opts.url.includes('/v1/payments/transactions')) {
          return okJson({ data: { items: [], totalPages: 1 } });
        }
        if (opts.url.includes('/v1/receipts')) {
          return okJson({ data: { items: [], totalPages: 1 } });
        }
        if (opts.url.includes('/v1/catalog/admin/products')) {
          return okJson({ data: { items: catalogProducts, totalPages: 1 } });
        }
        return okJson({ data: [] });
      }),
    } as unknown as HttpProxyService;

    const config = makeConfig();
    const audit = { record: vi.fn() } as unknown as AuditLoggerService;
    const svc = new AdminFinancialReportsService(config, proxy, audit);
    const ctrl = new AdminFinancialReportsController(config, svc);
    return { svc, ctrl };
  }

  it('keeps all 7 omnichannel platforms distinct in normalizeOrderChannel and channelBreakdown', async () => {
    expect(normalizeOrderChannel('SHOPEE_SHOP')).toBe('SHOPEE_SHOP');
    expect(normalizeOrderChannel('TIKTOK_SHOP')).toBe('TIKTOK_SHOP');
    expect(normalizeOrderChannel('FACEBOOK_MESSENGER')).toBe('FACEBOOK_MESSENGER');
    expect(normalizeOrderChannel('ZALO_OA')).toBe('ZALO_OA');
    expect(normalizeOrderChannel('SHOWROOM_POS')).toBe('SHOWROOM_POS');
    expect(normalizeOrderChannel('POS')).toBe('SHOWROOM_POS');
    expect(normalizeOrderChannel('O2O')).toBe('O2O');
    expect(normalizeOrderChannel('STOREFRONT')).toBe('STOREFRONT');

    const { svc } = createHarness();
    const res = await svc.getRevenueTimeline(
      { days: 14 },
      makeUser([Role.SUPER_ADMIN]),
      'corr-bi-1',
      FIXED_NOW,
    );

    expect(res.channelBreakdown.map((c) => c.channelKey)).toEqual([
      'STOREFRONT',
      'SHOPEE_SHOP',
      'TIKTOK_SHOP',
      'FACEBOOK_MESSENGER',
      'ZALO_OA',
      'SHOWROOM_POS',
      'O2O',
    ]);

    // KOL_SEEDING excluded -> validOrderCount = 3 (Shopee + TikTok + Messenger)
    expect(res.kpis.validOrderCount).toBe(3);

    // Shopee Blazer row: 3 ordered - 1 RMA = 2 soldQty; gross = 1,800,000; discount = 90,000 (60k item + 30k order remainder); platformFee = 100,000 -> netPayout = 1,610,000
    const shopeeBlazer = res.platformProductRows.find(
      (r) => r.skuCode === 'TV-BLZ-01-L' && r.orderChannel === 'SHOPEE_SHOP',
    )!;
    expect(shopeeBlazer).toBeDefined();
    expect(shopeeBlazer.soldQty).toBe(2);
    expect(shopeeBlazer.grossMerchandiseVnd).toBe(1_800_000);
    expect(shopeeBlazer.platformFeeVnd).toBe(100_000);
    expect(shopeeBlazer.discountVnd).toBe(90_000);
    expect(shopeeBlazer.discountAndPlatformFeeVnd).toBe(190_000);
    expect(shopeeBlazer.netShopPayoutVnd).toBe(1_610_000);
    expect(shopeeBlazer.cogsVnd).toBe(700_000);
    expect(shopeeBlazer.grossProfitVnd).toBe(910_000);

    // TikTok Blazer (75% of 2,400k gross -> 90k of 120k platform fee) + TikTok Pants (25% -> 30k of 120k platform fee)
    const tiktokBlazer = res.platformProductRows.find(
      (r) => r.skuCode === 'TV-BLZ-01-L' && r.orderChannel === 'TIKTOK_SHOP',
    )!;
    const tiktokPants = res.platformProductRows.find(
      (r) => r.skuCode === 'TV-PNT-02-M' && r.orderChannel === 'TIKTOK_SHOP',
    )!;
    expect(tiktokBlazer.soldQty).toBe(2);
    expect(tiktokBlazer.platformFeeVnd).toBe(90_000);
    expect(tiktokBlazer.discountVnd).toBe(90_000);
    expect(tiktokBlazer.netShopPayoutVnd).toBe(1_620_000);

    expect(tiktokPants.soldQty).toBe(1);
    expect(tiktokPants.platformFeeVnd).toBe(30_000);
    expect(tiktokPants.discountVnd).toBe(30_000);
    expect(tiktokPants.netShopPayoutVnd).toBe(540_000);
  });

  it('cross-filters by orderChannel, categorySlug, productId, q, and from/to timeframe, and enforces Layer-5 COGS redaction for ORDER_STAFF', async () => {
    const { svc, ctrl } = createHarness();

    const filtered = await svc.getRevenueTimeline(
      {
        orderChannel: 'TIKTOK_SHOP',
        categorySlug: 'quan-tay-nam',
        from: '2026-12-26',
        to: '2026-12-28',
      },
      makeUser([Role.SUPER_ADMIN]),
      'corr-bi-filter',
      FIXED_NOW,
    );

    expect(filtered.platformProductRows).toHaveLength(1);
    expect(filtered.platformProductRows[0]?.skuCode).toBe('TV-PNT-02-M');
    expect(filtered.platformProductRows[0]?.orderChannel).toBe('TIKTOK_SHOP');
    expect(filtered.kpis.validOrderCount).toBe(1);
    expect(filtered.kpis.grossMerchandiseVnd).toBe(600_000);

    // ORDER_STAFF receives null cogsVnd & grossProfitVnd on service and 0% Layer-5 fields on HTTP wire
    const staffUser = makeUser([Role.ORDER_STAFF]);
    const pagedStaff = await svc.getPlatformProductRevenue(
      { q: 'Blazer', page: 1, limit: 10 },
      staffUser,
      'corr-bi-staff',
      FIXED_NOW,
    );
    expect(pagedStaff.costRedacted).toBe(true);
    expect(pagedStaff.total).toBe(2); // Shopee Blazer + TikTok Blazer
    expect(
      pagedStaff.items.every(
        (r) => r.cogsVnd === null && r.grossProfitVnd === null,
      ),
    ).toBe(true);

    const mockRes = createMockRes();
    await ctrl.getPlatformProductRevenue(
      { orderChannel: 'SHOPEE_SHOP', page: 1, limit: 10 },
      { headers: {} } as unknown as Request,
      mockRes.res,
      staffUser,
    );
    expect(mockRes.getStatus()).toBe(200);
    const wire = JSON.stringify(mockRes.getBody());
    expect(wire).toContain('TV-BLZ-01-L');
    expect(wire).not.toMatch(/cogsVnd|grossProfitVnd/i);
  });
});
