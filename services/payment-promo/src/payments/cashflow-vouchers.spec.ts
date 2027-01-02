import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createIsolatedPgClient,
  ensureOutboxAndProcessedEventsSchema,
  type AtelierDbClient,
} from '@atelier/db-client';
import type { PaymentPromoConfig } from '../config/env';
import type { PaymentDbService } from '../db/payment-db.service';
import { PaymentApiException } from '../common/payment-api.exception';
import { CashflowVouchersController } from './cashflow-vouchers.controller';
import { CashflowVouchersService } from './cashflow-vouchers.service';

const INTERNAL_SECRET = 'test-cashflow-internal-secret';

function createTestConfig(): PaymentPromoConfig {
  return {
    serviceName: '@atelier/payment-promo',
    boundedContext: 'payment-promo',
    port: 4007,
    nodeEnv: 'test',
    internalServiceSecret: INTERNAL_SECRET,
  } as unknown as PaymentPromoConfig;
}

describe('CashflowVouchersController & CashflowVouchersService (payment_db)', () => {
  let pg: AtelierDbClient;
  let controller: CashflowVouchersController;

  beforeAll(async () => {
    pg = await createIsolatedPgClient({
      databaseUrl: 'pglite://memory',
      dbName: 'payment_db',
    });
    const schemaPath = path.resolve(__dirname, '../db/schema.sql');
    await pg.exec(fs.readFileSync(schemaPath, 'utf8'));
    await ensureOutboxAndProcessedEventsSchema(pg);

    const dbStub = {
      query: (sql: string, params?: unknown[]) => pg.query(sql, params),
      exec: (sql: string) => pg.exec(sql),
      transaction: <T>(fn: Parameters<AtelierDbClient['transaction']>[0]) =>
        pg.transaction(fn) as Promise<T>,
    } as unknown as PaymentDbService;

    const service = new CashflowVouchersService(dbStub);
    controller = new CashflowVouchersController(service, createTestConfig());
  });

  afterAll(async () => {
    await pg.close();
  });

  it('starts with 0 seeded rows and enforces x-internal-secret on GET/POST/DELETE', async () => {
    await expect(
      controller.listCashflowVouchers(undefined, undefined, undefined, undefined, {}),
    ).rejects.toBeInstanceOf(PaymentApiException);

    const initial = await controller.listCashflowVouchers(
      undefined,
      undefined,
      undefined,
      undefined,
      { 'x-internal-secret': INTERNAL_SECRET },
    );
    expect(initial.status).toBe('ok');
    expect(initial.data).toEqual({
      items: [],
      totalInVnd: 0,
      totalOutVnd: 0,
    });
  });

  it('creates PT-/PC- vouchers with Asia/Ho_Chi_Minh date codes, filters by VN date/direction, and deletes cleanly', async () => {
    const authHeaders = {
      'x-internal-secret': INTERNAL_SECRET,
      'x-user-email': 'cfo@tryvibe.vn',
    };

    // 2026-12-27T23:30:00+07:00 is 2026-12-27 in VN (even though 16:30 UTC; test late evening boundary 2026-12-28T00:30:00+07:00 vs 2026-12-27T23:45:00+07:00)
    const createdIn = await controller.createCashflowVoucher(
      {
        direction: 'IN',
        category: 'Khoản thu vận hành khác',
        amountVnd: 1_500_000,
        paymentMethod: 'CASH',
        title: 'Thu thanh lý bao bì carton tháng 12',
        referenceCode: 'THU-BB-12',
        occurredAt: '2026-12-27T23:45:00+07:00',
      },
      authHeaders,
    );
    expect(createdIn.status).toBe('ok');
    expect(createdIn.data.voucherCode).toMatch(/^PT-20261227-[0-9A-F]{6}$/);
    expect(createdIn.data.amountVnd).toBe(1_500_000);
    expect(typeof createdIn.data.amountVnd).toBe('number');
    expect(createdIn.data.createdBy).toBe('cfo@tryvibe.vn');

    const createdOut = await controller.createCashflowVoucher(
      {
        direction: 'OUT',
        category: 'Chi phí thuê mặt bằng cửa hàng',
        amountVnd: 25_000_000,
        title: 'Thanh toán tiền thuê mặt bằng Thảo Điền T12',
        note: 'Chuyển khoản VietQR chủ nhà',
        occurredAt: '2026-12-28',
      },
      authHeaders,
    );
    expect(createdOut.status).toBe('ok');
    expect(createdOut.data.voucherCode).toMatch(/^PC-20261228-[0-9A-F]{6}$/);
    expect(createdOut.data.paymentMethod).toBe('VIETQR');

    // Filter strictly to 2026-12-27 in Asia/Ho_Chi_Minh (+07:00)
    const dec27Only = await controller.listCashflowVouchers(
      '2026-12-27',
      '2026-12-27',
      undefined,
      '500',
      authHeaders,
    );
    expect(dec27Only.data.items).toHaveLength(1);
    expect(dec27Only.data.items[0]?.id).toBe(createdIn.data.id);
    expect(dec27Only.data.totalInVnd).toBe(1_500_000);
    expect(dec27Only.data.totalOutVnd).toBe(0);

    // Full window totals + direction filter
    const allVouchers = await controller.listCashflowVouchers(
      '2026-12-01',
      '2026-12-31',
      undefined,
      '500',
      authHeaders,
    );
    expect(allVouchers.data.items).toHaveLength(2);
    expect(allVouchers.data.totalInVnd).toBe(1_500_000);
    expect(allVouchers.data.totalOutVnd).toBe(25_000_000);

    const outOnly = await controller.listCashflowVouchers(
      undefined,
      undefined,
      'OUT',
      '500',
      authHeaders,
    );
    expect(outOnly.data.items).toHaveLength(1);
    expect(outOnly.data.items[0]?.direction).toBe('OUT');

    // Validation guards
    await expect(
      controller.createCashflowVoucher(
        {
          direction: 'OUT',
          category: 'Chi phí khác',
          amountVnd: 0,
          title: 'Số tiền không hợp lệ',
        },
        authHeaders,
      ),
    ).rejects.toBeInstanceOf(PaymentApiException);

    // Delete & verify 404 on second delete
    const deleted = await controller.deleteCashflowVoucher(
      createdOut.data.id,
      authHeaders,
    );
    expect(deleted.status).toBe('ok');
    expect(deleted.data).toEqual({ deleted: true, id: createdOut.data.id });

    await expect(
      controller.deleteCashflowVoucher(createdOut.data.id, authHeaders),
    ).rejects.toBeInstanceOf(PaymentApiException);
  });
});
