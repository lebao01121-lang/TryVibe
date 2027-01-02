import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { LoyaltyTier, Role, type JwtAccessPayload } from '@atelier/contracts';
import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import type { HttpProxyService, ProxyRequestOptions, ProxyResponseResult } from '../common/http-proxy.service';
import type { BffConfig } from '../config/env';
import type { AuditLoggerService } from '../security/audit-logger.service';
import { AdminFinancialReportsController } from './admin-financial-reports.controller';
import {
  AdminFinancialReportsService,
  computeOrderRevenueBreakdown,
  normalizeProductImageUrl,
  resolveTimelineWindow,
  sanitizeCatalogText,
  sanitizeSupplierText,
  toVnYmd,
} from './admin-financial-reports.service';

function makeUser(roles: Role[]): JwtAccessPayload {
  return {
    sub: '00000000-0000-4000-8000-000000000001',
    email: 'admin@tryvibe.local',
    roles,
    permissions: [],
    permissionVersion: 1,
    mfaVerified: true,
    supplierId: null,
    loyaltyTier: LoyaltyTier.MEMBER,
    jti: 'jti-test-1',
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

function okJson(body: unknown, status = 200): ProxyResponseResult {
  return {
    status,
    ok: status >= 200 && status < 300,
    body,
    rawText: JSON.stringify(body),
    contentType: 'application/json',
    setCookies: [],
  };
}

function createMockRes(): {
  res: Response;
  getStatus: () => number;
  getBody: () => Record<string, unknown>;
  headers: Record<string, string>;
} {
  let statusCode = 200;
  let jsonBody: Record<string, unknown> = {};
  const headers: Record<string, string> = {};
  const res = {
    setHeader: (k: string, v: string) => {
      headers[k.toLowerCase()] = v;
    },
    status: (code: number) => {
      statusCode = code;
      return res;
    },
    json: (payload: Record<string, unknown>) => {
      jsonBody = payload;
      return res;
    },
  } as unknown as Response;
  return {
    res,
    getStatus: () => statusCode,
    getBody: () => jsonBody,
    headers,
  };
}

const FIXED_NOW = new Date('2026-12-28T03:00:00.000Z'); // 2026-12-28 10:00:00+07:00

function buildLiveFixtureRouter(options?: { vouchers404?: boolean }) {
  const orders = [
    {
      id: '8882782d-e6ad-4004-bc79-a1d21112b7ac',
      orderCode: 'TX-20260B67B2',
      orderChannel: 'STOREFRONT',
      status: 'DELIVERED',
      subtotalVnd: 662000,
      vipDiscountVnd: 33100,
      shippingFeeVnd: 35000,
      grandTotalVnd: 663900,
      shippingAddress: { recipientName: 'Nguyễn Minh Khoa', phone: '0918268899' },
      paidAt: '2026-12-27T06:37:44.000Z',
      createdAt: '2026-12-27T06:37:42.961Z',
      items: [
        {
          skuId: '28fc2a1a-07b2-485a-875f-a52b443f3b34',
          skuCode: 'AT-YMS22-C1-L',
          productName: 'Áo Khoác Dù 2 Mặt Đảo Chiều CloudTouch',
          colorName: 'Đen Chuẩn YaMe',
          sizeCode: 'L',
          imageUrl:
            'http://127.0.0.1:9000/atelier-public/seed/ao-khoac-blazer-smart-suit-the-ceo-lookbook.webp',
          unitPriceVnd: 662000,
          allocatedDiscountVnd: 33100,
          netRefundableUnitVnd: 628900,
          qty: 1,
          cancelledQty: 0,
          unitCostSnapshotVnd: 251000,
          cogsTotalVnd: 251000,
        },
      ],
    },
    {
      id: 'b6002cc3-9e6d-48b8-a678-d1611ae03cd1',
      orderCode: 'TX-20269CD882',
      orderChannel: 'STOREFRONT',
      status: 'CONFIRMED',
      subtotalVnd: 662000,
      // implicit VIP discount (vipDiscountVnd omitted to verify subtotal + shipping - grandTotal fallback)
      shippingFeeVnd: 35000,
      grandTotalVnd: 663900,
      shippingAddress: { recipientName: 'Nguyễn Minh Khoa', phone: '0918268899' },
      paidAt: '2026-12-27T05:57:00.000Z',
      createdAt: '2026-12-27T05:56:59.647Z',
      items: [
        {
          skuId: '28fc2a1a-07b2-485a-875f-a52b443f3b34',
          skuCode: 'AT-YMS22-C1-L',
          productName: 'Áo Khoác Dù 2 Mặt Đảo Chiều CloudTouch',
          colorName: 'Đen Chuẩn YaMe',
          sizeCode: 'L',
          imageUrl: 'https://images.unsplash.com/photo-fake-demo',
          unitPriceVnd: 662000,
          allocatedDiscountVnd: 33100,
          netRefundableUnitVnd: 628900,
          qty: 1,
          cancelledQty: 0,
          cogsTotalVnd: 0,
        },
      ],
    },
    {
      id: 'dd68c439-9ad0-4b8f-8f24-202c88f4a1e5',
      orderCode: 'TX-20269783A6',
      orderChannel: 'STOREFRONT',
      status: 'CONFIRMED',
      subtotalVnd: 662000,
      vipDiscountVnd: 33100,
      shippingFeeVnd: 35000,
      grandTotalVnd: 663900,
      paidAt: '2026-12-27T04:57:32.000Z',
      createdAt: '2026-12-27T04:57:31.145Z',
      items: [
        {
          skuId: '28fc2a1a-07b2-485a-875f-a52b443f3b34',
          skuCode: 'AT-YMS22-C1-L',
          productName: 'Áo Khoác Dù 2 Mặt Đảo Chiều CloudTouch',
          colorName: 'Đen Chuẩn YaMe',
          sizeCode: 'L',
          unitPriceVnd: 662000,
          allocatedDiscountVnd: 33100,
          netRefundableUnitVnd: 628900,
          qty: 1,
          cancelledQty: 0,
          cogsTotalVnd: 0,
        },
      ],
    },
    {
      id: '99999999-9ad0-4b8f-8f24-202c88f4a1e5',
      orderCode: 'ORD-RSV-20261224-B9D15805BFCEC7',
      orderChannel: 'STOREFRONT',
      status: 'CANCELLED',
      subtotalVnd: 890000,
      shippingFeeVnd: 0,
      grandTotalVnd: 890000,
      paidAt: null,
      createdAt: '2026-12-24T09:11:50.405Z',
      items: [],
    },
  ];

  const transactions = [
    {
      id: '0cba552e-0a51-45fb-a908-b289199c08bf',
      orderId: '8882782d-e6ad-4004-bc79-a1d21112b7ac',
      orderCode: 'TX-20260B67B2',
      method: 'VIETQR',
      txType: 'CHARGE',
      amountVnd: 663900,
      status: 'SUCCEEDED',
      providerTxId: 'FT8353464112',
      paidAt: '2026-12-27T06:37:44.000Z',
      createdAt: '2026-12-27T06:37:43.027Z',
      refunds: [],
    },
    {
      id: '205d8398-0da1-4728-859a-f6867a5fe7ea',
      orderId: 'b6002cc3-9e6d-48b8-a678-d1611ae03cd1',
      orderCode: 'TX-20269CD882',
      method: 'VIETQR',
      txType: 'CHARGE',
      amountVnd: 663900,
      status: 'SUCCEEDED',
      providerTxId: 'FT8351020924',
      paidAt: '2026-12-27T05:57:00.000Z',
      createdAt: '2026-12-27T05:56:59.700Z',
      refunds: [],
    },
    {
      id: 'f0933a31-e88a-4aa1-b129-c1f968f43994',
      orderId: 'dd68c439-9ad0-4b8f-8f24-202c88f4a1e5',
      orderCode: 'TX-20269783A6',
      method: 'VIETQR',
      txType: 'CHARGE',
      amountVnd: 663900,
      status: 'SUCCEEDED',
      providerTxId: 'FT8350998877',
      paidAt: '2026-12-27T04:57:32.000Z',
      createdAt: '2026-12-27T04:57:31.200Z',
      refunds: [],
    },
  ];

  const receipts = [
    {
      id: 'e8149835-0f24-45be-aacf-c1de45658d1d',
      receiptNumber: 'BL-2026-000003',
      orderId: '8882782d-e6ad-4004-bc79-a1d21112b7ac',
      orderCode: 'TX-20260B67B2',
      paymentTxId: '0cba552e-0a51-45fb-a908-b289199c08bf',
      receiptType: 'PAYMENT',
      amountVnd: 663900,
    },
  ];

  const purchaseOrders = [
    {
      id: '56e36959-8d8d-403f-aae7-2168d54c09bd',
      poNumber: 'PO-20261227-06D34A',
      supplierId: '11111111-1111-4111-8111-111111111101',
      supplierCode: 'SUP-A-SILK',
      supplierName: 'YaMe Tech-Knit Partner A (Dệt Kim Coolmax & Pique)',
      status: 'COMPLETED',
      canonicalStatus: 'COMPLETED',
      totalOrderedQty: 10,
      totalReceivedQty: 10,
      totalAmountVnd: 3363370,
      // 23:07:23+07:00 on 27/12 (must bucket into 2026-12-27, NOT 2026-12-28!)
      createdAt: '2026-12-27T16:07:23.553Z',
      items: [
        {
          skuId: 'aab8714a-cd7d-4919-8a89-d9f9dbb0424a',
          skuCode: 'AT-YMS54-C1-FREESIZE',
          productName: 'Nón Nam Baseball Cap Vải Jean Wash',
          orderedQty: 10,
          receivedQty: 10,
          unitCostVnd: 336337,
          lineCostVnd: 3363370,
        },
      ],
    },
    {
      id: '7713ae00-8d8d-403f-aae7-2168d54c09bd',
      poNumber: 'PO-20261221-7713AE',
      supplierId: '22222222-2222-4222-8222-222222222202',
      supplierCode: 'SUP-B-LINEN',
      supplierName: 'YaMe Atelier Linen Partner B',
      status: 'NHAP_AI',
      canonicalStatus: 'PO_DRAFT',
      totalOrderedQty: 20,
      totalReceivedQty: 0,
      totalAmountVnd: 22400000,
      createdAt: '2026-12-21T12:21:31.891Z',
      items: [
        {
          skuId: 'aab8714a-cd7d-4919-8a89-d9f9dbb0424a',
          skuCode: 'AT-YMS54-C1-FREESIZE',
          productName: 'Nón Nam Baseball Cap Vải Jean Wash',
          orderedQty: 20,
          receivedQty: 0,
          unitCostVnd: 1120000,
          lineCostVnd: 22400000,
        },
      ],
    },
  ];

  const goodsReceipts = [
    {
      id: 'ebec659a-edc1-40dc-a674-f1964d19b7c4',
      grnNumber: 'GRN-20261227-180B87',
      poId: '56e36959-8d8d-403f-aae7-2168d54c09bd',
      poNumber: 'PO-20261227-06D34A',
      totalAcceptedQty: 10,
      payableAmountVnd: 3363370,
      createdAt: '2026-12-27T16:07:23.553Z',
    },
  ];

  const payables = [
    {
      id: 'f43ee6fc-78c6-4cae-aaf5-971a89ad5c98',
      supplierId: '11111111-1111-4111-8111-111111111101',
      supplierCode: 'SUP-A-SILK',
      supplierName: 'YaMe Tech-Knit Partner A (Dệt Kim Coolmax & Pique)',
      grnId: 'ebec659a-edc1-40dc-a674-f1964d19b7c4',
      grnNumber: 'GRN-20261227-180B87',
      poId: '56e36959-8d8d-403f-aae7-2168d54c09bd',
      poNumber: 'PO-20261227-06D34A',
      amountPayableVnd: 3363370,
      paidAmountVnd: 0,
      balanceDueVnd: 3363370,
      status: 'PENDING_RECONCILE',
      dueDate: '2027-01-26',
      paidAt: null,
      createdAt: '2026-12-27T16:07:23.553Z',
    },
  ];

  const suppliers = [
    {
      id: '11111111-1111-4111-8111-111111111101',
      code: 'SUP-A-SILK',
      name: 'YaMe Tech-Knit Partner A (Dệt Kim Coolmax & Pique)',
      bankName: 'Vietcombank',
    },
    {
      id: '22222222-2222-4222-8222-222222222202',
      code: 'SUP-B-LINEN',
      name: 'YaMe Atelier Linen Partner B',
      bankName: 'Techcombank',
    },
  ];

  const catalogProducts = [
    {
      id: '7b9e8274-c577-43ef-8768-813c8aa4e13a',
      name: 'Nón Nam Baseball Cap Vải Jean Wash',
      variants: [
        {
          id: 'e37c2717-1090-40a8-8c7d-05295d49c11c',
          colorName: 'Xanh Jean Nhạt YaMe',
          lookbookMainUrl:
            'http://127.0.0.1:9000/atelier-public/seed/non-dad-hat-theu-minimal-the-beginner-lookbook.webp',
          skus: [
            {
              id: 'aab8714a-cd7d-4919-8a89-d9f9dbb0424a',
              skuCode: 'AT-YMS54-C1-FREESIZE',
              sizeCode: 'FREESIZE',
            },
          ],
        },
        {
          id: '3f9fcb49-1b8b-4f3f-8f4c-80786d1dc6bf',
          colorName: 'Đen Chuẩn YaMe',
          lookbookMainUrl:
            'http://127.0.0.1:9000/atelier-public/seed/ao-khoac-blazer-smart-suit-the-ceo-lookbook.webp',
          skus: [
            {
              id: '28fc2a1a-07b2-485a-875f-a52b443f3b34',
              skuCode: 'AT-YMS22-C1-L',
              sizeCode: 'L',
            },
          ],
        },
      ],
    },
  ];

  const vouchers = [
    {
      id: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
      voucherCode: 'PC-20261228-AA11BB',
      direction: 'OUT',
      category: 'Chi phí thuê mặt bằng cửa hàng',
      amountVnd: 500000,
      paymentMethod: 'VIETQR',
      title: 'Chi phí vệ sinh showroom cuối tuần',
      referenceCode: 'HD-MB-12',
      occurredAt: '2026-12-28T02:00:00.000Z',
      createdAt: '2026-12-28T02:00:00.000Z',
    },
  ];

  const request = vi.fn(async (opts: ProxyRequestOptions): Promise<ProxyResponseResult> => {
    const u = opts.url;
    if (u.includes('/v1/admin/orders')) {
      return okJson({ data: { items: orders, totalPages: 1 } });
    }
    if (u.includes('/v1/admin/rma')) {
      return okJson({ data: { items: [], totalPages: 1 } });
    }
    if (u.includes('/v1/payments/transactions')) {
      return okJson({ success: true, data: { items: transactions, totalPages: 1 } });
    }
    if (u.includes('/v1/receipts')) {
      return okJson({ success: true, data: { items: receipts, totalPages: 1 } });
    }
    if (u.includes('/v1/procurement/purchase-orders')) {
      return okJson({ success: true, data: purchaseOrders });
    }
    if (u.includes('/v1/procurement/goods-receipts')) {
      return okJson({ success: true, data: goodsReceipts });
    }
    if (u.includes('/v1/procurement/payables')) {
      return okJson({ success: true, data: payables });
    }
    if (u.includes('/v1/procurement/suppliers')) {
      return okJson({ success: true, data: suppliers });
    }
    if (u.includes('/v1/internal/bi/inventory-health')) {
      return okJson({
        success: true,
        data: {
          truncated: false,
          summary: {
            totalSkus: 1933,
            totalAvailableQty: 12718,
            totalInventoryValueVnd: 3171907090,
          },
          items: [
            { endingOnHandQty: 12700, endingInventoryValueVnd: 3160000000 },
            { endingOnHandQty: 21, endingInventoryValueVnd: 11907090 },
          ],
        },
      });
    }
    if (u.includes('/v1/inventory/valuations')) {
      return okJson({
        success: true,
        data: {
          summary: {
            totalOnHandQty: 4360,
            totalInventoryValueVnd: 2267256090,
          },
        },
      });
    }
    if (u.includes('/v1/catalog/admin/products')) {
      return okJson({
        success: true,
        data: { items: catalogProducts, totalPages: 1 },
      });
    }
    if (u.includes('/v1/payments/cashflow-vouchers')) {
      if (opts.method === 'GET') {
        if (options?.vouchers404) {
          return okJson({ message: 'Not Found' }, 404);
        }
        return okJson({
          status: 'ok',
          data: { items: vouchers, totalInVnd: 0, totalOutVnd: 500000 },
        });
      }
      if (opts.method === 'POST') {
        const body = opts.body as Record<string, unknown>;
        return okJson(
          {
            status: 'ok',
            data: {
              id: 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e',
              voucherCode: body.direction === 'IN' ? 'PT-20261228-112233' : 'PC-20261228-112233',
              ...body,
            },
          },
          201,
        );
      }
      if (opts.method === 'DELETE') {
        return okJson({ status: 'ok', data: { deleted: true } }, 200);
      }
    }
    return okJson({ message: `Unhandled URL ${u}` }, 404);
  });

  return { proxy: { request } as unknown as HttpProxyService, request };
}

describe('AdminFinancialReportsService & AdminFinancialReportsController', () => {
  it('buckets timestamps in Asia/Ho_Chi_Minh (UTC+7) across day, month (T01..T12), and year (Năm YYYY)', () => {
    expect(toVnYmd('2026-12-27T16:07:23.553Z')).toBe('2026-12-27');
    expect(toVnYmd('2026-12-27T17:05:00.000Z')).toBe('2026-12-28');

    const dayWin = resolveTimelineWindow({ granularity: 'day', days: 14 }, FIXED_NOW);
    expect(dayWin.dateFrom).toBe('2026-12-15');
    expect(dayWin.dateTo).toBe('2026-12-28');
    expect(dayWin.buckets).toHaveLength(14);
    expect(dayWin.buckets[12]).toEqual({ bucketKey: '2026-12-27', label: '27/12' });

    const monthWin = resolveTimelineWindow({ granularity: 'month', year: 2026 }, FIXED_NOW);
    expect(monthWin.buckets).toHaveLength(12);
    expect(monthWin.buckets[0]).toEqual({ bucketKey: '2026-01', label: 'T01' });
    expect(monthWin.buckets[11]).toEqual({ bucketKey: '2026-12', label: 'T12' });

    const yearWin = resolveTimelineWindow({ granularity: 'year', year: 2026 }, FIXED_NOW);
    expect(yearWin.buckets).toEqual([
      { bucketKey: '2024', label: 'Năm 2024' },
      { bucketKey: '2025', label: 'Năm 2025' },
      { bucketKey: '2026', label: 'Năm 2026' },
    ]);
  });

  it('computes exact VIP discount (explicit & implicit) and sanitizes legacy YaMe & demo image URLs', () => {
    const implicit = computeOrderRevenueBreakdown({
      subtotalVnd: 662000,
      shippingFeeVnd: 35000,
      grandTotalVnd: 663900,
    });
    expect(implicit.discountVnd).toBe(33100);
    expect(implicit.netMerchandiseVnd).toBe(628900);

    expect(
      sanitizeSupplierText('YaMe Tech-Knit Partner A (Dệt Kim Coolmax & Pique)'),
    ).toBe('TryVibe Tech-Knit Partner A (Dệt Kim Coolmax & Pique)');
    expect(sanitizeCatalogText('Đen Chuẩn YaMe')).toBe('Đen Chuẩn');
    expect(normalizeProductImageUrl('https://images.unsplash.com/photo-123')).toBeNull();
    expect(
      normalizeProductImageUrl(
        'http://127.0.0.1:9000/atelier-public/seed/non-dad-hat-theu-minimal-the-beginner-lookbook.webp',
      ),
    ).toContain(':9000/atelier-public/');
  });

  it('aggregates 100% real revenue-timeline with 0 on empty buckets and exact 3-order totals for SUPER_ADMIN', async () => {
    const { proxy } = buildLiveFixtureRouter();
    const audit = { record: vi.fn() } as unknown as AuditLoggerService;
    const svc = new AdminFinancialReportsService(makeConfig(), proxy, audit);

    const res = await svc.getRevenueTimeline(
      { granularity: 'day', days: 14 },
      makeUser([Role.SUPER_ADMIN]),
      'corr-rev-1',
      FIXED_NOW,
    );

    expect(res.costRedacted).toBe(false);
    expect(res.kpis.grossMerchandiseVnd).toBe(1_986_000);
    expect(res.kpis.discountTotalVnd).toBe(99_300);
    expect(res.kpis.netRevenueVnd).toBe(1_886_700);
    expect(res.kpis.cashCollectedVnd).toBe(1_991_700);
    expect(res.kpis.shippingCollectedVnd).toBe(105_000);
    expect(res.kpis.realizedCogsVnd).toBe(251_000);
    expect(res.kpis.realizedGrossProfitVnd).toBe(1_635_700);
    expect(res.kpis.validOrderCount).toBe(3);
    expect(res.kpis.totalOrderCount).toBe(4);
    expect(res.kpis.cancelledOrderCount).toBe(1);
    expect(res.kpis.deliveredOrderCount).toBe(1);
    expect(res.kpis.pendingFulfillmentCount).toBe(2);

    const dec27 = res.series.find((b) => b.bucketKey === '2026-12-27')!;
    expect(dec27.netRevenueVnd).toBe(1_886_700);
    expect(dec27.cashCollectedVnd).toBe(1_991_700);
    expect(dec27.cogsVnd).toBe(251_000);
    expect(dec27.grossProfitVnd).toBe(1_635_700);

    // Empty days must strictly remain 0 with zero fake/demo padding
    const dec28 = res.series.find((b) => b.bucketKey === '2026-12-28')!;
    expect(dec28).toEqual({
      bucketKey: '2026-12-28',
      label: '28/12',
      netRevenueVnd: 0,
      cashCollectedVnd: 0,
      grossProfitVnd: 0,
      cogsVnd: 0,
      validOrderCount: 0,
      cancelledOrderCount: 0,
    });

    // Historical empty year (2025) must return 0 across all 12 months
    const empty2025 = await svc.getRevenueTimeline(
      { granularity: 'month', year: 2025 },
      makeUser([Role.SUPER_ADMIN]),
      'corr-rev-2025',
      FIXED_NOW,
    );
    expect(empty2025.kpis.netRevenueVnd).toBe(0);
    expect(empty2025.orders).toHaveLength(0);
    expect(empty2025.series).toHaveLength(12);
    expect(empty2025.series.every((m) => m.netRevenueVnd === 0 && m.cashCollectedVnd === 0)).toBe(true);

    // Sanitized variant & fallback catalog image when item image was external demo URL
    const secondOrder = res.orders.find((o) => o.orderCode === 'TX-20269CD882')!;
    expect(secondOrder.primaryVariantLabel).toBe('Đen Chuẩn · Size L');
    expect(secondOrder.primaryImageUrl).toContain(':9000/atelier-public/');
  });

  it('redacts COGS & gross profit for ORDER_STAFF on revenue-timeline and blocks ORDER_STAFF from inbound-timeline', async () => {
    const { proxy } = buildLiveFixtureRouter();
    const audit = { record: vi.fn() } as unknown as AuditLoggerService;
    const config = makeConfig();
    const svc = new AdminFinancialReportsService(config, proxy, audit);
    const ctrl = new AdminFinancialReportsController(config, svc);

    const staffUser = makeUser([Role.ORDER_STAFF]);
    const svcRev = await svc.getRevenueTimeline(
      { granularity: 'day', days: 14 },
      staffUser,
      'corr-staff-rev',
      FIXED_NOW,
    );
    expect(svcRev.costRedacted).toBe(true);
    expect(svcRev.kpis.realizedCogsVnd).toBeNull();
    expect(svcRev.kpis.realizedGrossProfitVnd).toBeNull();
    expect(svcRev.kpis.realizedGrossMarginPct).toBeNull();
    expect(svcRev.series.every((s) => s.cogsVnd === null && s.grossProfitVnd === null)).toBe(true);
    expect(svcRev.orders.every((o) => o.cogsVnd === null && o.grossProfitVnd === null)).toBe(true);
    expect(svcRev.topProducts.every((p) => p.cogsVnd === null && p.grossProfitVnd === null)).toBe(true);

    const mockRes = createMockRes();
    await ctrl.getRevenueTimeline(
      { granularity: 'day', days: 14 },
      { headers: {} } as unknown as Request,
      mockRes.res,
      staffUser,
    );
    expect(mockRes.getStatus()).toBe(200);
    const wire = mockRes.getBody();
    expect(wire.success).toBe(true);
    expect(wire.status).toBe('ok');
    expect(JSON.stringify(wire)).not.toMatch(/cogsVnd|grossProfitVnd|realizedCogsVnd/i);

    await expect(
      ctrl.getInboundTimeline(
        { granularity: 'day', days: 14 },
        { headers: {} } as unknown as Request,
        createMockRes().res,
        staffUser,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('aggregates inbound-timeline in UTC+7 (bucketing 23:07+07 into 27/12) with sanitized suppliers & real catalog photos', async () => {
    const { proxy } = buildLiveFixtureRouter();
    const audit = { record: vi.fn() } as unknown as AuditLoggerService;
    const svc = new AdminFinancialReportsService(makeConfig(), proxy, audit);

    const inbound = await svc.getInboundTimeline(
      { granularity: 'day', days: 14 },
      makeUser([Role.WAREHOUSE_MANAGER]),
      'corr-inb-1',
      FIXED_NOW,
    );

    expect(inbound.kpis.completedInboundVnd).toBe(3_363_370);
    expect(inbound.kpis.completedInboundQty).toBe(10);
    expect(inbound.kpis.completedGrnCount).toBe(1);
    expect(inbound.kpis.pendingPoVnd).toBe(22_400_000);
    expect(inbound.kpis.pendingPoQty).toBe(20);
    expect(inbound.kpis.pendingPoCount).toBe(1);
    expect(inbound.kpis.totalPoVnd).toBe(25_763_370);
    expect(inbound.kpis.payableBalanceDueVnd).toBe(3_363_370);
    expect(inbound.kpis.inventoryValuationVnd).toBe(3_171_907_090);
    expect(inbound.kpis.inventoryOnHandQty).toBe(12_721);

    const dec27 = inbound.series.find((b) => b.bucketKey === '2026-12-27')!;
    const dec28 = inbound.series.find((b) => b.bucketKey === '2026-12-28')!;
    expect(dec27.completedInboundVnd).toBe(3_363_370);
    expect(dec28.completedInboundVnd).toBe(0);

    expect(inbound.supplierBreakdown.every((s) => !/yame/i.test(s.supplierName))).toBe(true);
    expect(inbound.purchaseOrders[0]?.primaryImageUrl).toContain(':9000/atelier-public/');
    expect(inbound.purchaseOrders[0]?.primaryVariantLabel).toBe('Xanh Jean Nhạt · Size FREESIZE');
  });

  it('unifies cashflow-ledger, hides supplier payables from ORDER_STAFF, degrades 404 vouchers to [], and audits voucher CRUD', async () => {
    const { proxy } = buildLiveFixtureRouter();
    const auditRecord = vi.fn(async () => 'audit-1');
    const audit = { record: auditRecord } as unknown as AuditLoggerService;
    const config = makeConfig();
    const svc = new AdminFinancialReportsService(config, proxy, audit);
    const ctrl = new AdminFinancialReportsController(config, svc);

    const adminLedger = await svc.getCashflowLedger(
      { granularity: 'day', days: 14 },
      makeUser([Role.SUPER_ADMIN]),
      'corr-cf-admin',
      FIXED_NOW,
    );
    expect(adminLedger.costRedacted).toBe(false);
    expect(adminLedger.kpis.totalCashInVnd).toBe(1_991_700);
    expect(adminLedger.kpis.totalCashOutVnd).toBe(500_000);
    expect(adminLedger.kpis.netCashflowVnd).toBe(1_491_700);
    expect(adminLedger.kpis.upcomingPayableVnd).toBe(3_363_370);
    expect(adminLedger.kpis.upcomingPayableCount).toBe(1);
    expect(adminLedger.kpis.nextDueDate).toBe('2027-01-26');
    expect(adminLedger.kpis.manualVoucherCount).toBe(1);

    // ORDER_STAFF must NOT see SUPPLIER_PAYABLE or SUPPLIER_PAID entries
    const staffLedger = await svc.getCashflowLedger(
      { granularity: 'day', days: 14 },
      makeUser([Role.ORDER_STAFF]),
      'corr-cf-staff',
      FIXED_NOW,
    );
    expect(staffLedger.costRedacted).toBe(true);
    expect(staffLedger.kpis.upcomingPayableVnd).toBe(0);
    expect(staffLedger.kpis.upcomingPayableCount).toBe(0);
    expect(staffLedger.kpis.nextDueDate).toBeNull();
    expect(
      staffLedger.entries.some(
        (e) => e.source === 'SUPPLIER_PAYABLE' || e.source === 'SUPPLIER_PAID',
      ),
    ).toBe(false);

    // Graceful 404 degradation when cashflow-vouchers upstream is not yet booted
    const { proxy: proxy404 } = buildLiveFixtureRouter({ vouchers404: true });
    const svc404 = new AdminFinancialReportsService(config, proxy404, audit);
    const degraded = await svc404.getCashflowLedger(
      { granularity: 'day', days: 14 },
      makeUser([Role.SUPER_ADMIN]),
      'corr-cf-404',
      FIXED_NOW,
    );
    expect(degraded.kpis.manualVoucherCount).toBe(0);
    expect(degraded.kpis.totalCashOutVnd).toBe(0);

    // Voucher mutations enforce RBAC, input validation, and audit logging
    await expect(
      ctrl.createCashflowVoucher(
        { direction: 'OUT', category: 'Thuê mặt bằng', amountVnd: 100000, title: 'Test' },
        { headers: {} } as unknown as Request,
        createMockRes().res,
        makeUser([Role.CATALOG_AI_OPERATOR]),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);

    await expect(
      svc.createCashflowVoucher(
        { direction: 'OUT', category: 'Thuê mặt bằng', amountVnd: -50, title: 'Invalid' },
        makeUser([Role.SUPER_ADMIN]),
        'corr-bad-amt',
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    const createRes = createMockRes();
    await ctrl.createCashflowVoucher(
      {
        direction: 'OUT',
        category: 'Chi phí thuê mặt bằng cửa hàng',
        amountVnd: 1_200_000,
        paymentMethod: 'VIETQR',
        occurredAt: '2026-12-28',
        title: 'Thanh toán điện nước showroom tháng 12',
      },
      { headers: {}, socket: { remoteAddress: '127.0.0.1' } } as unknown as Request,
      createRes.res,
      makeUser([Role.SUPER_ADMIN]),
    );
    expect(createRes.getStatus()).toBe(201);
    expect(createRes.getBody().status).toBe('ok');
    expect(auditRecord).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'ADMIN_CASHFLOW_VOUCHER_CREATED' }),
    );

    await expect(
      svc.deleteCashflowVoucher(
        'not-a-uuid',
        makeUser([Role.SUPER_ADMIN]),
        'corr-bad-uuid',
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    const delRes = createMockRes();
    await ctrl.deleteCashflowVoucher(
      'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e',
      { headers: {}, socket: { remoteAddress: '127.0.0.1' } } as unknown as Request,
      delRes.res,
      makeUser([Role.SUPER_ADMIN]),
    );
    expect(delRes.getStatus()).toBe(200);
    expect(auditRecord).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'ADMIN_CASHFLOW_VOUCHER_DELETED' }),
    );
  });
});
