import { describe, expect, it, vi } from 'vitest';
import { Role } from '@atelier/contracts';
import type { BffPassThroughClient, BffRequestResult } from './bff-client.js';
import { loadConfig } from './config.js';
import type { CopilotRagService } from './rag-service.js';
import {
  GetCustomerOrdersRmaOutputSchema,
  ORDER_STATUS_VI,
  PAYMENT_STATUS_VI,
  SHIPMENT_STATUS_VI,
  createLiveToolExecutors,
  localizeOrderStatusVi,
  localizePaymentStatusVi,
  localizeShipmentStatusVi,
} from './tools.js';

function createMockExecutors(
  getStorefrontJsonImpl: (
    path: string,
    extraHeaders?: Record<string, string>,
    timeoutMs?: number,
  ) => Promise<BffRequestResult<unknown>>,
) {
  const getStorefrontJson = vi.fn(getStorefrontJsonImpl);
  const mockBffClient = {
    getStorefrontJson,
  } as unknown as BffPassThroughClient;
  const mockRagService = {} as unknown as CopilotRagService;
  const config = loadConfig();
  const executors = createLiveToolExecutors(mockBffClient, mockRagService, config);
  return { executors, getStorefrontJson };
}

const CUSTOMER_CALLER = {
  userId: 'cust_order_enrich_01',
  bearerToken: 'Bearer mock-customer-jwt',
  roles: [Role.CUSTOMER] as readonly Role[],
};

describe('Order enrichment & Vietnamese localization (get_customer_orders_and_rma_status)', () => {
  describe('pure localization maps & functions', () => {
    it('exports ORDER_STATUS_VI, PAYMENT_STATUS_VI, SHIPMENT_STATUS_VI with all required statuses', () => {
      for (const code of [
        'PENDING',
        'CONFIRMED',
        'PACKING',
        'SHIPPING',
        'DELIVERED',
        'COMPLETED',
        'CANCELLED',
        'RETURNED',
      ]) {
        expect(ORDER_STATUS_VI[code]).toBeTruthy();
        expect(localizeOrderStatusVi(code)).toBe(ORDER_STATUS_VI[code]);
      }

      for (const code of ['PAID', 'UNPAID', 'REFUNDED', 'FAILED']) {
        expect(PAYMENT_STATUS_VI[code]).toBeTruthy();
        expect(localizePaymentStatusVi(code)).toBe(PAYMENT_STATUS_VI[code]);
      }

      for (const code of [
        'READY_TO_PICK',
        'PICKED',
        'IN_TRANSIT',
        'DELIVERED',
        'DELIVERY_FAILED',
      ]) {
        expect(SHIPMENT_STATUS_VI[code]).toBeTruthy();
        expect(localizeShipmentStatusVi(code)).toBe(SHIPMENT_STATUS_VI[code]);
      }
    });

    it('handles lowercase/whitespace and returns unknown codes unchanged', () => {
      expect(localizeOrderStatusVi('  shipping ')).toBe(ORDER_STATUS_VI.SHIPPING);
      expect(localizeOrderStatusVi('CUSTOM_HOLD_99')).toBe('CUSTOM_HOLD_99');

      expect(localizePaymentStatusVi(' paid ')).toBe(PAYMENT_STATUS_VI.PAID);
      expect(localizePaymentStatusVi('PARTIAL_CUSTOM')).toBe('PARTIAL_CUSTOM');

      expect(localizeShipmentStatusVi(' in_transit ')).toBe(SHIPMENT_STATUS_VI.IN_TRANSIT);
      expect(localizeShipmentStatusVi('CARRIER_CUSTOM_EVENT')).toBe('CARRIER_CUSTOM_EVENT');
    });
  });

  describe('getCustomerOrdersAndRmaStatus enriched response', () => {
    it('enriches order with statusVi, paymentStatusVi, orderUrl, max 5 items, shipment/latestEvent and rich Vietnamese summary', async () => {
      const sevenItems = Array.from({ length: 7 }, (_, idx) => ({
        id: `oi_${idx + 1}`,
        productName: `Áo Blazer Linen #${idx + 1}`,
        colorName: idx % 2 === 0 ? 'Trắng Ngà' : 'Cát Ngà',
        sizeCode: idx === 0 ? 'M' : 'L',
        qty: idx === 0 ? 2 : 1,
        unitPriceVnd: 1_250_000,
        unitCostSnapshotVnd: 420_000,
        costPrice: 420_000,
        costPriceVnd: 420_000,
        cogsTotalVnd: 840_000,
        supplierId: 'sup_secret_01',
      }));

      const { executors, getStorefrontJson } = createMockExecutors(async () => ({
        ok: true,
        status: 200,
        data: {
          orderCode: 'ORD-2026-000123',
          status: 'SHIPPING',
          paymentStatus: 'PAID',
          totalAmountVnd: 4_890_000,
          createdAt: '2026-12-18T08:00:00.000Z',
          customerEmail: 'nguyenvana@example.com',
          shippingAddress: {
            recipientName: 'Nguyễn Văn A',
            phone: '0901234567',
            provinceName: 'TP. Hồ Chí Minh',
            districtName: 'Quận 1',
            wardName: 'Phường Bến Nghé',
            streetLine: '123 Lê Lợi',
          },
          items: sevenItems,
          shipment: {
            carrier: 'GHN',
            trackingCode: 'GHN-2026-8899',
            status: 'IN_TRANSIT',
            warehouseCode: 'wh-hcm-internal-01',
            trackingEvents: [
              {
                status: 'PICKED',
                location: 'Kho Hà Nội',
                occurredAt: '2026-12-18T10:00:00.000Z',
              },
              {
                status: 'IN_TRANSIT',
                location: 'Kho HCM',
                occurredAt: '2026-12-19T06:30:00.000Z',
              },
              {
                status: 'READY_TO_PICK',
                location: 'Kho Hà Nội',
                occurredAt: '2026-12-18T09:00:00.000Z',
              },
            ],
          },
          rmaRequests: [{ status: 'APPROVED' }],
        },
        rawBody: null,
        offlineFallback: false,
      }));

      const res = await executors.getCustomerOrdersAndRmaStatus(
        { orderCode: 'ORD-2026-000123', limit: 5 },
        CUSTOMER_CALLER,
      );

      expect(getStorefrontJson).toHaveBeenCalledWith(
        '/bff/v1/storefront/orders/ORD-2026-000123',
        { 'x-portal-scope': 'STOREFRONT' },
        5_000,
      );

      // Output satisfies Zod schema
      const parsed = GetCustomerOrdersRmaOutputSchema.safeParse(res);
      expect(parsed.success).toBe(true);

      expect(res.authenticated).toBe(true);
      expect(res.sourceMode).toBe('live-bff');
      expect(res.orders).toHaveLength(1);

      const order = res.orders[0];
      // Legacy fields preserved
      expect(order.orderCode).toBe('ORD-2026-000123');
      expect(order.status).toBe('SHIPPING');
      expect(order.paymentStatus).toBe('PAID');
      expect(order.totalVnd).toBe(4_890_000);
      expect(order.itemCount).toBe(7);
      expect(order.createdAt).toBe('2026-12-18T08:00:00.000Z');
      expect(order.rmaStatus).toBe('APPROVED');
      expect(order.rmaCount).toBe(1);

      // New enriched fields
      expect(order.statusVi).toBe(ORDER_STATUS_VI.SHIPPING);
      expect(order.paymentStatusVi).toBe(PAYMENT_STATUS_VI.PAID);
      expect(order.orderUrl).toBe('/don-hang/ORD-2026-000123');

      // Items truncated to max 5
      expect(order.items).toHaveLength(5);
      expect(order.items[0]).toEqual({
        productName: 'Áo Blazer Linen #1',
        colorName: 'Trắng Ngà',
        sizeCode: 'M',
        qty: 2,
      });

      // Shipment & latestEvent (picked 2026-12-19T06:30:00.000Z even when unsorted)
      expect(order.shipment).toEqual({
        carrier: 'GHN',
        trackingCode: 'GHN-2026-8899',
        status: 'IN_TRANSIT',
        statusVi: SHIPMENT_STATUS_VI.IN_TRANSIT,
        latestEvent: {
          statusVi: SHIPMENT_STATUS_VI.IN_TRANSIT,
          location: 'Kho HCM',
          occurredAt: '2026-12-19T06:30:00.000Z',
        },
      });

      // Rich Vietnamese summary
      expect(res.summary).toContain('ORD-2026-000123');
      expect(res.summary).toContain(ORDER_STATUS_VI.SHIPPING);
      expect(res.summary).toContain(PAYMENT_STATUS_VI.PAID);
      expect(res.summary).toContain('4.890.000₫');
      expect(res.summary).toContain('Áo Blazer Linen #1 · Trắng Ngà · M × 2');
      expect(res.summary).toContain('+2 sản phẩm khác');
      expect(res.summary).toContain('GHN');
      expect(res.summary).toContain('GHN-2026-8899');
      expect(res.summary).toContain('Kho HCM');
      expect(res.summary).toContain('/don-hang/ORD-2026-000123');

      // Zero PII or internal cost fields leaked anywhere in payload or summary
      const serialized = JSON.stringify(res);
      expect(serialized).not.toContain('Nguyễn Văn A');
      expect(serialized).not.toContain('0901234567');
      expect(serialized).not.toContain('nguyenvana@example.com');
      expect(serialized).not.toContain('123 Lê Lợi');
      expect(serialized).not.toContain('Phường Bến Nghé');
      expect(serialized).not.toContain('costPrice');
      expect(serialized).not.toContain('unitCostSnapshotVnd');
      expect(serialized).not.toContain('cogsTotalVnd');
      expect(serialized).not.toContain('sup_secret_01');
      expect(serialized).not.toContain('wh-hcm-internal-01');
    });

    it('sanitizes detailed street addresses and PII out of shipment latestEvent.location', async () => {
      const { executors } = createMockExecutors(async () => ({
        ok: true,
        status: 200,
        data: {
          orders: [
            {
              orderCode: 'ORD-2026-000201',
              status: 'DELIVERED',
              paidAt: '2026-12-17T12:00:00.000Z',
              totalVnd: 1_950_000,
              items: [{ productName: 'Đầm Lụa Tơ Tằm', colorName: null, sizeCode: 'S', qty: 1 }],
              shipments: [
                {
                  carrier: 'GHTK',
                  trackingCode: 'GHTK-9988',
                  status: 'DELIVERED',
                  trackingEvents: [
                    {
                      status: 'DELIVERED',
                      location: '123 Lê Lợi, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
                      occurredAt: '2026-12-19T05:00:00.000Z',
                    },
                  ],
                },
              ],
            },
            {
              orderCode: 'ORD-2026-000202',
              status: 'PACKING',
              paymentStatus: 'UNPAID',
              totalVnd: 990_000,
              items: [],
              shipment: {
                carrier: 'VNPOST',
                trackingCode: 'VNP-1122',
                status: 'READY_TO_PICK',
                latestEvent: {
                  status: 'READY_TO_PICK',
                  location: 'Số 45 Ngõ 12 Đường Láng - 0987654321 - leak@test.vn',
                  occurredAt: '2026-12-19T04:00:00.000Z',
                },
              },
            },
            {
              orderCode: 'ORD-2026-000203',
              status: 'PENDING',
              paymentStatus: 'UNPAID',
              totalVnd: 750_000,
              items: [],
              shipment: null,
            },
          ],
        },
        rawBody: null,
        offlineFallback: false,
      }));

      const res = await executors.getCustomerOrdersAndRmaStatus(
        { limit: 5 },
        CUSTOMER_CALLER,
      );

      expect(res.orders).toHaveLength(3);
      // Order 1: reduced to province level only
      expect(res.orders[0].paymentStatus).toBe('PAID');
      expect(res.orders[0].paymentStatusVi).toBe(PAYMENT_STATUS_VI.PAID);
      expect(res.orders[0].shipment?.latestEvent?.location).toBe('TP. Hồ Chí Minh');
      // Order 2: street + phone + email fully redacted to null
      expect(res.orders[1].shipment?.latestEvent?.location).toBeNull();
      // Order 3: shipment is null when absent
      expect(res.orders[2].shipment).toBeNull();

      const serialized = JSON.stringify(res);
      expect(serialized).not.toContain('123 Lê Lợi');
      expect(serialized).not.toContain('Đường Láng');
      expect(serialized).not.toContain('0987654321');
      expect(serialized).not.toContain('leak@test.vn');
    });

    it('preserves unauthenticated and offline-fallback branches unchanged', async () => {
      const { executors, getStorefrontJson } = createMockExecutors(async () => ({
        ok: false,
        status: 503,
        data: null,
        rawBody: null,
        offlineFallback: true,
      }));

      // 1. Missing bearer token -> unauthenticated without calling BFF
      const noAuthRes = await executors.getCustomerOrdersAndRmaStatus(
        { limit: 5 },
        { userId: 'guest', bearerToken: '', roles: [Role.CUSTOMER] },
      );
      expect(noAuthRes.authenticated).toBe(false);
      expect(noAuthRes.sourceMode).toBe('unauthenticated');
      expect(noAuthRes.orders).toEqual([]);
      expect(getStorefrontJson).not.toHaveBeenCalled();

      // 2. BFF offline / 503 -> offline-fallback
      const offlineRes = await executors.getCustomerOrdersAndRmaStatus(
        { limit: 5 },
        CUSTOMER_CALLER,
      );
      expect(offlineRes.authenticated).toBe(true);
      expect(offlineRes.sourceMode).toBe('offline-fallback');
      expect(offlineRes.orders).toEqual([]);

      // 3. BFF 401 -> unauthenticated
      const { executors: authFailExecutors } = createMockExecutors(async () => ({
        ok: false,
        status: 401,
        data: null,
        rawBody: null,
        offlineFallback: false,
      }));
      const unauthorizedRes = await authFailExecutors.getCustomerOrdersAndRmaStatus(
        { orderCode: 'ORD-2026-000123', limit: 5 },
        CUSTOMER_CALLER,
      );
      expect(unauthorizedRes.authenticated).toBe(false);
      expect(unauthorizedRes.sourceMode).toBe('unauthenticated');
      expect(unauthorizedRes.orders).toEqual([]);
    });
  });
});
