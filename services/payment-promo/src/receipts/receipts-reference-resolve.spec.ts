import 'reflect-metadata';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { Module } from '@nestjs/common';
import { APP_FILTER, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  OrderTransferReferenceMatchedBy,
  ReceiptType,
  type OrderTransferReferenceResolveResponse,
} from '@atelier/contracts';
import {
  createIsolatedPgClient,
  type AtelierDbClient,
} from '@atelier/db-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiExceptionFilter } from '../common/payment-api.exception';
import {
  loadPaymentPromoConfig,
  PAYMENT_CONFIG_TOKEN,
  type PaymentPromoConfig,
} from '../config/env';
import type { PaymentDbService } from '../db/payment-db.service';
import type { DocumentStorageService } from '../documents/document-storage.service';
import type { OrderTaxClientService } from '../documents/order-tax-client.service';
import { ReceiptsController } from './receipts.controller';
import {
  buildReceiptCanonicalPayload,
  computeReceiptHmacHex,
  ReceiptsService,
} from './receipts.service';

const TEST_INTERNAL_SECRET = 'test-payment-receipts-resolve-secret-2026';
const TEST_HMAC_SECRET = 'Test_Receipt_Hmac_Secret_Phase2_W2_2026!';
const RECEIPT_1_ID = '80000000-0000-4000-8000-000000000201';
const ORDER_1_ID = '60000000-0000-4000-8000-000000000201';

describe('ReceiptsController & ReceiptsService — GET /v1/receipts/internal/resolve-reference', () => {
  let pgClient: AtelierDbClient;
  let app: NestExpressApplication;
  let baseUrl = '';
  const paidAtIso = '2026-12-20T09:30:00.000Z';

  beforeAll(async () => {
    pgClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://localhost/payment_db_w2_ref_spec',
      dbName: 'payment_db_w2_ref_spec',
      forcePglite: true,
    });

    const schemaSql = fs.readFileSync(
      path.resolve(__dirname, '../db/schema.sql'),
      'utf8',
    );
    await pgClient.exec(schemaSql);

    const canonicalPayload = buildReceiptCanonicalPayload({
      id: RECEIPT_1_ID,
      receiptNumber: 'BL-2026-000002',
      orderId: ORDER_1_ID,
      orderCode: 'ORD-2026-001234',
      receiptType: ReceiptType.PAYMENT,
      amountVnd: 1490000,
      paymentMethod: 'VIETQR',
      paidAtIso,
    });
    const hmac = computeReceiptHmacHex(canonicalPayload, TEST_HMAC_SECRET);
    const verifyToken = `${RECEIPT_1_ID}.${hmac}`;

    await pgClient.query(
      `INSERT INTO payment_receipts (
         id, receipt_number, receipt_year, seq_no,
         order_id, order_code, order_channel, verification_short_code,
         receipt_type, amount_vnd, payment_method, paid_at,
         buyer_name, buyer_email, buyer_phone,
         snapshot_jsonb, pdf_object_key, hmac_signature, public_verify_token
       ) VALUES (
         $1, $2, 2026, 2,
         $3, $4, 'STOREFRONT', $5,
         $6, 1490000, 'VIETQR', $7::timestamptz,
         'Nguyễn Minh Anh', 'anh@example.com', '0909123456',
         '{}'::jsonb, 'receipts/2026/BL-2026-000002.pdf', $8, $9
       )`,
      [
        RECEIPT_1_ID,
        'BL-2026-000002',
        ORDER_1_ID,
        'ORD-2026-001234',
        'TV-HMAC-A1B2C-0002-2026',
        ReceiptType.PAYMENT,
        paidAtIso,
        hmac,
        verifyToken,
      ],
    );

    const baseConfig = loadPaymentPromoConfig();
    const testConfig: PaymentPromoConfig = {
      ...baseConfig,
      nodeEnv: 'test',
      internalServiceSecret: TEST_INTERNAL_SECRET,
      receipts: {
        hmacSecret: TEST_HMAC_SECRET,
      },
    };

    const dbStub = {
      query: pgClient.query.bind(pgClient),
      exec: pgClient.exec.bind(pgClient),
      transaction: pgClient.transaction.bind(pgClient),
    } as unknown as PaymentDbService;

    const storageStub = {
      getObject: async () => null,
      putObject: async () => undefined,
    } as unknown as DocumentStorageService;

    const taxClientStub = {} as unknown as OrderTaxClientService;

    @Module({
      controllers: [ReceiptsController],
      providers: [
        { provide: PAYMENT_CONFIG_TOKEN, useValue: testConfig },
        { provide: APP_FILTER, useClass: ApiExceptionFilter },
        {
          provide: ReceiptsService,
          useFactory: () =>
            new ReceiptsService(testConfig, dbStub, storageStub, taxClientStub),
        },
      ],
    })
    class ReceiptsRefSpecModule {}

    app = await NestFactory.create<NestExpressApplication>(ReceiptsRefSpecModule, {
      logger: false,
    });
    await app.listen(0, '127.0.0.1');
    const addr = (app.getHttpServer() as http.Server).address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
    if (pgClient) {
      await pgClient.close();
    }
  });

  it('rejects requests without valid x-internal-secret with 403 Forbidden', async () => {
    const res = await fetch(`${baseUrl}/v1/receipts/internal/resolve-reference?query=BL2026000002`);
    expect(res.status).toBe(403);
  });

  it('resolves exact BL-..., compact dashless BL2026..., compact dashless ORD2026..., and free-form transfer content', async () => {
    // 1. Compact dashless receipt number BL2026000002
    const compactBlRes = await fetch(
      `${baseUrl}/v1/receipts/internal/resolve-reference?query=BL2026000002`,
      {
        headers: { 'x-internal-secret': TEST_INTERNAL_SECRET },
      },
    );
    expect(compactBlRes.status).toBe(200);
    const compactBlBody = (await compactBlRes.json()) as {
      success: boolean;
      data: OrderTransferReferenceResolveResponse;
    };
    expect(compactBlBody.success).toBe(true);
    expect(compactBlBody.data.matched).toBe(true);
    expect(compactBlBody.data.matchedBy).toBe(
      OrderTransferReferenceMatchedBy.COMPACT_RECEIPT_NUMBER,
    );
    expect(compactBlBody.data.receiptNumber).toBe('BL-2026-000002');
    expect(compactBlBody.data.orderCode).toBe('ORD-2026-001234');
    expect(compactBlBody.data.receiptType).toBe(ReceiptType.PAYMENT);
    expect(compactBlBody.data.receiptAmountVnd).toBe(1490000);
    expect(compactBlBody.data.paidAt).toBe(paidAtIso);

    // 2. Exact hyphenated receipt number BL-2026-000002
    const exactBlRes = await fetch(
      `${baseUrl}/v1/receipts/internal/resolve-reference?query=BL-2026-000002`,
      {
        headers: { 'x-internal-secret': TEST_INTERNAL_SECRET },
      },
    );
    const exactBlBody = (await exactBlRes.json()) as {
      data: OrderTransferReferenceResolveResponse;
    };
    expect(exactBlBody.data.matched).toBe(true);
    expect(exactBlBody.data.matchedBy).toBe(OrderTransferReferenceMatchedBy.RECEIPT_NUMBER);

    // 3. Compact dashless order code ORD2026001234 -> resolves receipt via idx_payment_receipts_compact_order_code
    const compactOrdRes = await fetch(
      `${baseUrl}/v1/receipts/internal/resolve-reference?query=ORD2026001234`,
      {
        headers: { 'x-internal-secret': TEST_INTERNAL_SECRET },
      },
    );
    const compactOrdBody = (await compactOrdRes.json()) as {
      data: OrderTransferReferenceResolveResponse;
    };
    expect(compactOrdBody.data.matched).toBe(true);
    expect(compactOrdBody.data.matchedBy).toBe(OrderTransferReferenceMatchedBy.COMPACT_ORDER_CODE);
    expect(compactOrdBody.data.orderCode).toBe('ORD-2026-001234');
    expect(compactOrdBody.data.receiptNumber).toBe('BL-2026-000002');
    expect(compactOrdBody.data.receiptAmountVnd).toBe(1490000);

    // 4. Free-form bank transfer content containing dashless BL2026000002
    const transferQuery = encodeURIComponent('VCB IBFT THANH TOAN BIEN LAI BL2026000002');
    const transferRes = await fetch(
      `${baseUrl}/v1/receipts/internal/resolve-reference?query=${transferQuery}`,
      {
        headers: { 'x-internal-secret': TEST_INTERNAL_SECRET },
      },
    );
    const transferBody = (await transferRes.json()) as {
      data: OrderTransferReferenceResolveResponse;
    };
    expect(transferBody.data.matched).toBe(true);
    expect(transferBody.data.matchedBy).toBe(OrderTransferReferenceMatchedBy.TRANSFER_CONTENT);
    expect(transferBody.data.receiptNumber).toBe('BL-2026-000002');

    // 5. Unknown reference -> matched: false
    const unknownRes = await fetch(
      `${baseUrl}/v1/receipts/internal/resolve-reference?query=BL2026999999`,
      {
        headers: { 'x-internal-secret': TEST_INTERNAL_SECRET },
      },
    );
    const unknownBody = (await unknownRes.json()) as {
      data: OrderTransferReferenceResolveResponse;
    };
    expect(unknownBody.data.matched).toBe(false);
    expect(unknownBody.data.matchedBy).toBeNull();
    expect(unknownBody.data.orderCode).toBeNull();
  });
});
