import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  BuyerVatType,
  EInvoiceKind,
  EInvoiceProvider,
  EInvoiceStatus,
  EVENT_NAMES,
  parseTT78Xml,
  PaymentProvider,
  ReceiptType,
  validateTT78Xml,
} from '@atelier/contracts';
import {
  createIsolatedPgClient,
  ensureOutboxAndProcessedEventsSchema,
  type AtelierDbClient,
  type AtelierDbExecutor,
} from '@atelier/db-client';
import type { PaymentPromoConfig } from '../config/env';
import type { PaymentDbService } from '../db/payment-db.service';
import { DocumentStorageService } from '../documents/document-storage.service';
import { OrderTaxClientService } from '../documents/order-tax-client.service';
import type { PaymentEventPublisherService } from '../messaging/payment-event-publisher.service';
import { PaymentMessagingLifecycleService } from '../messaging/payment-messaging.service';
import { MomoAdapter } from '../payments/adapters/momo.adapter';
import { PayOsAdapter } from '../payments/adapters/payos.adapter';
import { SePayAdapter } from '../payments/adapters/sepay.adapter';
import { VnpayAdapter } from '../payments/adapters/vnpay.adapter';
import { PaymentsService } from '../payments/payments.service';
import { ReceiptsService } from '../receipts/receipts.service';
import { SandboxLocalEInvoiceAdapter } from './adapters/sandbox-local.adapter';
import {
  EInvoiceProviderRegistry,
  MisaMeInvoiceAdapter,
  ViettelSInvoiceAdapter,
  VnptInvoiceAdapter,
} from './adapters/tvan-production.adapters';
import { EInvoiceService } from './einvoice.service';
import { calculateZeroVarianceVat } from './vat-calculator.util';

function createStage7Config(tmpDir: string): PaymentPromoConfig {
  return {
    serviceName: '@atelier/payment-promo',
    boundedContext: 'payment-promo',
    port: 4007,
    nodeEnv: 'test',
    corsAllowedOrigins: ['http://localhost:3000'],
    internalServiceSecret: 'test-internal',
    storefrontPublicUrl: 'http://localhost:3000',
    bffPublicUrl: 'http://localhost:4000',
    database: {
      envVar: 'PAYMENT_DATABASE_URL',
      url: 'postgresql://localhost/payment_db',
      configured: false,
      targetDatabase: 'payment_db',
      host: '127.0.0.1',
      port: 5432,
    },
    infra: {
      redisUrl: 'redis://localhost:6379',
      redisConfigured: false,
      rabbitmqUrl: 'amqp://localhost:5672',
      rabbitmqConfigured: false,
    },
    upstreams: {
      orderRmaServiceUrl: 'http://127.0.0.1:4006',
    },
    webhookSecrets: {
      VIETQR: 'vietqr-secret',
      VNPAY: 'vnpay-secret',
      MOMO: 'momo-secret',
    },
    vietqrProvider: 'sepay',
    vietqr: {
      bankBin: '970422',
      accountNo: '0000000000',
      accountName: 'TRYVIBE FASHION STORE',
    },
    sepay: {
      bankCode: 'MB',
      bankBin: '970422',
      bankName: 'MB Bank',
      accountNo: '0000000000',
      accountName: 'TRYVIBE FASHION STORE',
      orderPrefix: 'TRYVIBE',
      qrTemplate: 'compact2',
      webhookApiKey: 'sepay-test-key',
      webhookApiKeyConfigured: true,
      apiToken: '',
      apiTokenConfigured: false,
      apiBaseUrl: 'https://my.sepay.vn/userapi',
      autoPollEnabled: false,
      pollIntervalMs: 15_000,
      isLiveConfigured: false,
    },
    payos: {
      clientId: '',
      apiKey: '',
      checksumKey: 'payos-check',
      baseUrl: 'https://api-merchant.payos.vn',
      isLiveConfigured: false,
    },
    vnpay: {
      tmnCode: 'ATELIER01',
      hashSecret: 'VNPAY_TEST_SECRET',
      paymentUrl: 'https://sandbox.vnpayment.vn/paymentv2/vpcpay.html',
      apiUrl: 'https://sandbox.vnpayment.vn/merchant_webapi/api/transaction',
      returnUrl: 'http://localhost:3000/thanh-toan/ket-qua',
      isLiveConfigured: false,
      liveApiEnabled: false,
    },
    momo: {
      partnerCode: 'MOMO_TEST',
      accessKey: 'MOMO_ACCESS',
      secretKey: 'MOMO_SECRET',
      apiUrl: 'https://test-payment.momo.vn/v2/gateway/api',
      redirectUrl: 'http://localhost:3000/thanh-toan/ket-qua',
      ipnUrl: 'http://localhost:4000/bff/v1/payments/momo/ipn',
      isLiveConfigured: false,
    },
    minio: {
      endpointUrl: 'http://127.0.0.1:9000',
      accessKey: 'atelier_minio',
      secretKey: 'Atelier_Minio2026!',
      documentsBucket: 'atelier-documents',
      localFallbackDir: path.join(tmpDir, 'atelier-documents'),
    },
    receipts: {
      hmacSecret: 'Stage7_Test_Receipt_Hmac_Secret_2026!',
    },
    einvoice: {
      provider: 'SANDBOX_LOCAL',
      defaultVatRatePct: 8,
      defaultSymbol: '1C26TTR',
      sellerTaxCode: '0109998888',
      sellerLegalName: 'CÔNG TY TNHH THỜI TRANG TRYVIBE FASHION STORE',
      sellerAddress:
        'Số 88 Phố Tràng Tiền, Phường Tràng Tiền, Quận Hoàn Kiếm, Thành phố Hà Nội, Việt Nam',
      sellerBankAccount: '0000000000 (TRYVIBE FASHION STORE) - MB Bank',
      misa: {
        apiUrl: 'https://testapi.meinvoice.vn',
        appId: '',
        taxCode: '',
        username: '',
        password: '',
      },
      vnpt: {
        apiUrl: '',
        account: '',
        acPass: '',
        username: '',
        password: '',
      },
      viettel: {
        apiUrl: 'https://api-vinvoice.viettel.vn/services/einvoiceapplication/api',
        username: '',
        password: '',
        supplierTaxCode: '',
      },
    },
  };
}

function wrapPaymentDb(client: AtelierDbClient): PaymentDbService {
  return {
    isReady: () => true,
    query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
      client.query<T>(sql, params),
    exec: (sql: string) => client.exec(sql),
    transaction: <T>(fn: (tx: AtelierDbExecutor) => Promise<T>) => client.transaction(fn),
  } as unknown as PaymentDbService;
}

describe('Stage 7 Receipts PDF/QR HMAC & Vietnam E-Invoice NĐ 123/TT 78 (Real PGlite DoD #1–#4)', () => {
  let pgClient: AtelierDbClient;
  let tempRoot: string;
  let storage: DocumentStorageService;
  let receiptsService: ReceiptsService;
  let einvoiceService: EInvoiceService;
  let paymentsService: PaymentsService;
  let messaging: PaymentMessagingLifecycleService;
  let misaAdapter: MisaMeInvoiceAdapter;

  beforeAll(async () => {
    tempRoot = path.resolve(
      __dirname,
      `../../../../.project-data/tmp/pglite-pay-s7-${randomUUID().slice(0, 8)}`,
    );
    pgClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://localhost/payment_db_s7',
      dbName: 'payment_db_s7',
      dataDirRoot: tempRoot,
      forcePglite: true,
    });

    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
    // Execute schema TWICE to prove 100% idempotency on existing DBs (tables + triggers + 1C26TTR seed)
    await pgClient.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(pgClient);
    await pgClient.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(pgClient);

    const config = createStage7Config(tempRoot);
    const db = wrapPaymentDb(pgClient);
    storage = new DocumentStorageService(config);
    const orderTaxClient = new OrderTaxClientService(config);
    receiptsService = new ReceiptsService(config, db, storage, orderTaxClient);

    const sandboxAdapter = new SandboxLocalEInvoiceAdapter();
    misaAdapter = new MisaMeInvoiceAdapter(config);
    const vnptAdapter = new VnptInvoiceAdapter(config);
    const viettelAdapter = new ViettelSInvoiceAdapter(config);
    const registry = new EInvoiceProviderRegistry(
      sandboxAdapter,
      misaAdapter,
      vnptAdapter,
      viettelAdapter,
    );

    einvoiceService = new EInvoiceService(config, db, storage, registry, orderTaxClient);

    const publisher = {
      publishPaymentSucceeded: vi.fn(async () => undefined),
      publishPaymentLateDetected: vi.fn(async () => undefined),
    } as unknown as PaymentEventPublisherService;

    paymentsService = new PaymentsService(
      config,
      db,
      publisher,
      new PayOsAdapter(config),
      new VnpayAdapter(config),
      new MomoAdapter(config),
      new SePayAdapter(config),
      receiptsService,
      einvoiceService,
      orderTaxClient,
    );
    messaging = new PaymentMessagingLifecycleService(config, db, paymentsService);
  }, 90_000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await messaging.shutdown();
    await pgClient.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('DoD #1: Online & COD payment auto-generates 1 BL-YYYY-XXXXXX receipt + %PDF-1.4 ISO QR; valid HMAC token -> 200 OK & 1-char tamper -> 400 Bad Request', async () => {
    // Mock order-rma internal callback & order payload (no VAT invoice requested on this order)
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/internal/events/payment-succeeded')) {
        return new Response(JSON.stringify({ data: { status: 'CONFIRMED' } }), { status: 200 });
      }
      if (url.includes('/einvoice-payload')) {
        return new Response(
          JSON.stringify({
            data: {
              orderId: randomUUID(),
              orderCode: 'S7-ONLINE-01',
              customerName: 'Nguyễn Minh Anh',
              customerEmail: 'minhanh@atelier.vn',
              customerPhone: '0912345678',
              shippingAddress: '12 Lý Thường Kiệt, Hoàn Kiếm, Hà Nội',
              subtotalVnd: 1_950_000,
              totalDiscountVnd: 100_000,
              shippingFeeVnd: 0,
              grandTotalVnd: 1_850_000,
              vatInvoiceRequested: false,
              items: [
                {
                  skuCode: 'AT-DRS-S',
                  itemName: 'Đầm Lụa Tơ Tằm Ivory',
                  qty: 1,
                  unitPriceVnd: 1_950_000,
                  allocatedDiscountVnd: 100_000,
                  netLineTotalVnd: 1_850_000,
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    // 1. Online payment (VIETQR) -> auto-generates 1 PAYMENT receipt
    const onlineOrderId = randomUUID();
    await paymentsService.createPaymentIntent(
      {
        orderId: onlineOrderId,
        orderCode: 'S7-ONLINE-01',
        provider: PaymentProvider.VIETQR,
        amountVnd: 1_850_000,
        customerEmail: 'minhanh@atelier.vn',
      },
      `s7-online:${onlineOrderId}`,
    );
    await paymentsService.devSimulateWebhook({ orderCode: 'S7-ONLINE-01' }, 'corr-s7-online');

    const onlineReceipts = await receiptsService.getReceiptsByOrderCode('S7-ONLINE-01');
    expect(onlineReceipts).toHaveLength(1);
    const r1 = onlineReceipts[0]!;
    expect(r1.receiptNumber).toMatch(/^BL-\d{4}-000001$/);
    expect(r1.receiptType).toBe(ReceiptType.PAYMENT);
    expect(r1.amountVnd).toBe(1_850_000);
    expect(r1.publicVerifyUrl).toContain(`/bien-lai/${encodeURIComponent(r1.publicVerifyToken)}`);

    // Check Outbox receipt.issued event emitted
    const receiptOutbox = await pgClient.query<{ routing_key: string }>(
      `SELECT routing_key FROM outbox_events WHERE aggregate_id = $1`,
      [r1.id],
    );
    expect(receiptOutbox.rows).toHaveLength(1);
    expect(receiptOutbox.rows[0]?.routing_key).toBe(EVENT_NAMES.RECEIPT_ISSUED);

    // Check genuine %PDF-1.4 with ISO/IEC 18004 QR stored in private bucket
    const pdfRes = await receiptsService.getReceiptPdfByToken(r1.publicVerifyToken);
    expect(pdfRes.buffer.subarray(0, 8).toString('ascii')).toContain('%PDF-1.4');
    expect(pdfRes.buffer.toString('latin1')).toContain('ISO/IEC 18004');
    expect(pdfRes.buffer.toString('latin1')).toContain(r1.receiptNumber);

    // Verify valid token -> valid: true with strictly masked PII
    const verified = await receiptsService.verifyReceiptToken(r1.publicVerifyToken);
    expect(verified.verification.valid).toBe(true);
    expect(verified.verification.signatureVerified).toBe(true);
    expect(verified.verification.receiptNumber).toBe(r1.receiptNumber);
    expect(verified.verification.maskedPhone).toBe('091****678');
    expect(verified.verification.maskedEmail).toBe('mi***@atelier.vn');
    expect(verified.verification.maskedAddress).not.toContain('12 Lý Thường Kiệt');

    // 1-char tamper in HMAC suffix -> hard 400 Bad Request!
    const lastChar = r1.publicVerifyToken.slice(-1);
    const flippedChar = lastChar === 'a' ? 'b' : 'a';
    const tamperedHmacToken = r1.publicVerifyToken.slice(0, -1) + flippedChar;
    await expect(receiptsService.verifyReceiptToken(tamperedHmacToken)).rejects.toMatchObject({
      status: 400,
    });
    await expect(receiptsService.getReceiptPdfByToken(tamperedHmacToken)).rejects.toMatchObject({
      status: 400,
    });

    // 1-char tamper in UUID prefix -> also hard 400 Bad Request!
    const firstChar = r1.publicVerifyToken[0] === '0' ? '1' : '0';
    const tamperedIdToken = firstChar + r1.publicVerifyToken.slice(1);
    await expect(receiptsService.verifyReceiptToken(tamperedIdToken)).rejects.toMatchObject({
      status: 400,
    });

    // 2. COD payment -> order.cod_collected auto-generates EXACTLY 1 COD_COLLECTED receipt (even if carrier settlement fires again)
    const codOrderId = randomUUID();
    await paymentsService.createPaymentIntent(
      {
        orderId: codOrderId,
        orderCode: 'S7-COD-01',
        provider: PaymentProvider.COD,
        amountVnd: 2_200_000,
      },
      `s7-cod:${codOrderId}`,
    );

    await messaging.consumeDomainEvent(
      EVENT_NAMES.ORDER_COD_COLLECTED,
      `s7-cod-deliv:${codOrderId}`,
      {
        orderId: codOrderId,
        orderCode: 'S7-COD-01',
        amountVnd: 2_200_000,
        carrier: 'GHN',
        collectedAt: new Date().toISOString(),
      },
      'corr-s7-cod-1',
    );
    // Carrier remittance batch update for same COD transaction must NOT emit a 2nd receipt!
    await messaging.consumeDomainEvent(
      EVENT_NAMES.ORDER_COD_COLLECTED,
      `s7-cod-deliv:${codOrderId}:settlement:${randomUUID()}`,
      {
        orderId: codOrderId,
        orderCode: 'S7-COD-01',
        amountVnd: 2_200_000,
        gatewayFeeVnd: 25_000,
        netSettledVnd: 2_175_000,
        carrier: 'GHN',
        collectedAt: new Date().toISOString(),
      },
      'corr-s7-cod-2',
    );

    const codReceipts = await receiptsService.getReceiptsByOrderCode('S7-COD-01');
    expect(codReceipts).toHaveLength(1);
    expect(codReceipts[0]?.receiptNumber).toMatch(/^BL-\d{4}-000002$/);
    expect(codReceipts[0]?.receiptType).toBe(ReceiptType.COD_COLLECTED);
  });

  it('DoD #2: 50 concurrent Promise.all E-Invoice issues on 1C26TTR produce exact contiguous 00000001..00000050 (0 duplicates, 0 gaps), 50/50 pass validateTT78Xml, and 0₫ VAT/discount variance', async () => {
    // 1. Pre-check: invalid corporate MST fails BEFORE locking sequence -> burns 0 numbers!
    await expect(
      einvoiceService.issueForOrder({
        orderId: randomUUID(),
        orderCode: 'S7-BAD-MST',
        buyerVatInfo: {
          buyerType: BuyerVatType.CORPORATE,
          taxCode: '12345',
          companyName: 'Invalid Corp',
          taxAddress: 'Hanoi',
          invoiceEmail: 'bad@corp.vn',
        },
        items: [{ itemName: 'Áo sơ mi lụa', qty: 1, unitPriceGrossVnd: 1_000_000 }],
      }),
    ).rejects.toMatchObject({ status: 400 });

    const seqBefore = await pgClient.query<{ current_seq: string }>(
      `SELECT current_seq::text FROM einvoice_series WHERE symbol = '1C26TTR'`,
    );
    expect(Number(seqBefore.rows[0]!.current_seq)).toBe(0);

    // 2. Unit check exact 0₫-variance VAT math on awkward multi-line discounted order + shipping (both 8% and 10%)
    for (const rate of [8, 10]) {
      const calc = calculateZeroVarianceVat({
        items: [
          { skuCode: 'SKU-A', itemName: 'Áo Blazer Cashmere', qty: 2, unitPriceGrossVnd: 1_234_567 },
          { skuCode: 'SKU-B', itemName: 'Quần Tây Ống Đứng', qty: 1, unitPriceGrossVnd: 987_654 },
          { skuCode: 'SKU-C', itemName: 'Khăn Lụa Tơ Tằm', qty: 3, unitPriceGrossVnd: 456_789 },
        ],
        totalDiscountGrossVnd: 333_333,
        shippingFeeGrossVnd: 35_000,
        vatRatePct: rate,
      });

      const expectedPaid = 2 * 1_234_567 + 987_654 + 3 * 456_789 - 333_333 + 35_000;
      expect(calc.grandTotalVnd).toBe(expectedPaid);
      expect(calc.subtotalBeforeVatVnd + calc.vatAmountVnd).toBe(expectedPaid);
      const sumLineSubtotal = calc.items.reduce((s, l) => s + l.lineSubtotalBeforeVatVnd, 0);
      const sumLineVat = calc.items.reduce((s, l) => s + l.vatAmountVnd, 0);
      expect(sumLineSubtotal + calc.shippingFeeBeforeVatVnd).toBe(calc.subtotalBeforeVatVnd);
      expect(sumLineVat + calc.shippingVatAmountVnd).toBe(calc.vatAmountVnd);
      for (const line of calc.items) {
        expect(line.lineSubtotalBeforeVatVnd + line.vatAmountVnd).toBe(line.lineTotalVnd);
      }
    }

    // 3. Fire 50 CONCURRENT E-Invoice issuances via Promise.all on series 1C26TTR!
    const concurrentJobs = Array.from({ length: 50 }, (_, idx) => {
      const orderId = randomUUID();
      const orderCode = `S7-CONC-${String(idx + 1).padStart(3, '0')}`;
      const isCorporate = idx % 2 === 0;
      const item1Price = 1_450_000 + idx * 1_111;
      const item2Price = 890_000 + idx * 777;
      const discount = 123_456 + idx * 111;
      const shipping = idx % 3 === 0 ? 35_000 : 0;
      const expectedGrandTotal = item1Price + item2Price - discount + shipping;

      return einvoiceService.issueForOrder({
        orderId,
        orderCode,
        vatRatePct: idx % 5 === 0 ? 10 : 8,
        buyerVatInfo: isCorporate
          ? {
              buyerType: BuyerVatType.CORPORATE,
              taxCode: `01099988${String(idx).padStart(2, '0')}`,
              companyName: `Công ty TNHH Đối Tác Số ${idx + 1}`,
              fullName: `Người Mua ${idx + 1}`,
              taxAddress: 'Quận 1, TP. Hồ Chí Minh',
              invoiceEmail: `buyer${idx + 1}@company.vn`,
            }
          : {
              buyerType: BuyerVatType.PERSONAL,
              fullName: `Khách Hàng Cá Nhân ${idx + 1}`,
              taxAddress: 'Quận Hoàn Kiếm, Hà Nội',
              invoiceEmail: `person${idx + 1}@mail.vn`,
            },
        items: [
          { skuCode: `SKU-1-${idx}`, itemName: 'Áo Khoác Len Atelier', qty: 1, unitPriceGrossVnd: item1Price },
          { skuCode: `SKU-2-${idx}`, itemName: 'Quần Tây Nam Xếp Ly', qty: 1, unitPriceGrossVnd: item2Price },
        ],
        totalDiscountVnd: discount,
        shippingFeeVnd: shipping,
        grandTotalVnd: expectedGrandTotal,
        paymentMethod: 'VIETQR',
      }).then((dto) => ({ dto, expectedGrandTotal }));
    });

    const settled = await Promise.all(concurrentJobs);
    expect(settled).toHaveLength(50);

    const assignedNumbers = settled
      .map((s) => s.dto.invoiceNumber!)
      .sort((a, b) => Number(a) - Number(b));
    const expectedContiguous = Array.from({ length: 50 }, (_, i) =>
      String(i + 1).padStart(8, '0'),
    );
    expect(assignedNumbers).toEqual(expectedContiguous);
    expect(new Set(assignedNumbers).size).toBe(50);

    // Confirm DB series counter is exactly 50
    const seqAfter = await pgClient.query<{ current_seq: string }>(
      `SELECT current_seq::text FROM einvoice_series WHERE symbol = '1C26TTR'`,
    );
    expect(Number(seqAfter.rows[0]!.current_seq)).toBe(50);

    // Validate ALL 50 generated XMLs against Circular 78/2021/TT-BTC validator + 0₫ variance!
    for (const { dto, expectedGrandTotal } of settled) {
      expect(dto.symbol).toBe('1C26TTR');
      expect(dto.status).toBe(EInvoiceStatus.CQT_SIGNED);
      expect(dto.cqtCode).toHaveLength(34);
      expect(dto.grandTotalVnd).toBe(expectedGrandTotal);
      expect(dto.subtotalBeforeVatVnd + dto.vatAmountVnd).toBe(expectedGrandTotal);

      const xmlFile = await einvoiceService.getEInvoiceXml(dto.id);
      const check = validateTT78Xml(xmlFile.xml, { invoiceKind: EInvoiceKind.ORIGINAL });
      expect(check.valid).toBe(true);
      expect(check.errors).toEqual([]);
      expect(check.parsed?.grandTotalVnd).toBe(expectedGrandTotal);
      expect(check.parsed?.invoiceNumber).toBe(dto.invoiceNumber);
    }

    // Spot-check PDF artifact starts with %PDF-1.4 and contains CQT code & ISO QR
    const samplePdf = await einvoiceService.getEInvoicePdf(settled[0]!.dto.id);
    expect(samplePdf.buffer.subarray(0, 8).toString('ascii')).toContain('%PDF-1.4');
    expect(samplePdf.buffer.toString('latin1')).toContain(settled[0]!.dto.cqtCode!);

    // 4. Verify 3-tier discount allocation (voucher + combo + loyalty) persisted in einvoice_items with 0₫ variance
    const tierOrderId = randomUUID();
    const tierGross = 2_450_000 + 1_350_000;
    const comboDisc = 200_000;
    const voucherDisc = 150_000;
    const loyaltyDisc = 85_000;
    const tierGrand = tierGross - comboDisc - voucherDisc - loyaltyDisc;
    const tierInv = await einvoiceService.issueForOrder({
      orderId: tierOrderId,
      orderCode: 'S7-3TIER-DISC-01',
      vatRatePct: 8,
      buyerVatInfo: {
        buyerType: BuyerVatType.PERSONAL,
        fullName: 'Phạm Quỳnh Anh',
        taxAddress: 'Quận 3, TP. Hồ Chí Minh',
        invoiceEmail: 'quynhanh@atelier.vn',
      },
      items: [
        { skuId: randomUUID(), skuCode: 'SKU-TIER-1', itemName: 'Đầm Lụa Tơ Tằm Cao Cấp', qty: 1, unitPriceGrossVnd: 2_450_000 },
        { skuId: randomUUID(), skuCode: 'SKU-TIER-2', itemName: 'Áo Khoác Blazer Linen', qty: 1, unitPriceGrossVnd: 1_350_000 },
      ],
      comboDiscountVnd: comboDisc,
      voucherDiscountVnd: voucherDisc,
      loyaltyDiscountVnd: loyaltyDisc,
      grandTotalVnd: tierGrand,
    });
    expect(tierInv.grandTotalVnd).toBe(tierGrand);
    expect(tierInv.subtotalBeforeVatVnd + tierInv.vatAmountVnd).toBe(tierGrand);
    const tierDbItems = await pgClient.query<{
      discount_allocated_vnd: string;
      voucher_discount_allocated_vnd: string;
      combo_discount_allocated_vnd: string;
      loyalty_discount_allocated_vnd: string;
      net_amount_before_vat_vnd: string;
      line_subtotal_before_vat_vnd: string;
      vat_amount_vnd: string;
      line_total_vnd: string;
    }>(
      `SELECT discount_allocated_vnd::text, voucher_discount_allocated_vnd::text,
              combo_discount_allocated_vnd::text, loyalty_discount_allocated_vnd::text,
              net_amount_before_vat_vnd::text, line_subtotal_before_vat_vnd::text,
              vat_amount_vnd::text, line_total_vnd::text
       FROM einvoice_items WHERE einvoice_id = $1::uuid ORDER BY line_no ASC`,
      [tierInv.id],
    );
    expect(tierDbItems.rows).toHaveLength(2);
    let sumNetBeforeVat = 0;
    let sumVat = 0;
    let sumVoucher = 0;
    let sumCombo = 0;
    let sumLoyalty = 0;
    for (const row of tierDbItems.rows) {
      const disc = Number(row.discount_allocated_vnd);
      const v = Number(row.voucher_discount_allocated_vnd);
      const c = Number(row.combo_discount_allocated_vnd);
      const l = Number(row.loyalty_discount_allocated_vnd);
      expect(v + c + l).toBe(disc);
      expect(Number(row.net_amount_before_vat_vnd)).toBe(Number(row.line_subtotal_before_vat_vnd));
      expect(Number(row.net_amount_before_vat_vnd) + Number(row.vat_amount_vnd)).toBe(
        Number(row.line_total_vnd),
      );
      sumNetBeforeVat += Number(row.net_amount_before_vat_vnd);
      sumVat += Number(row.vat_amount_vnd);
      sumVoucher += v;
      sumCombo += c;
      sumLoyalty += l;
    }
    expect(sumVoucher).toBeGreaterThan(0);
    expect(sumCombo).toBeGreaterThan(0);
    expect(sumLoyalty).toBeGreaterThan(0);
    expect(sumNetBeforeVat).toBe(tierInv.subtotalBeforeVatVnd);
    expect(sumVat).toBe(tierInv.vatAmountVnd);
    expect(sumNetBeforeVat + sumVat).toBe(tierGrand);
  }, 90_000);

  it('DoD #3: Partial RMA refund on CQT_SIGNED multi-item order auto-generates REFUND_VOUCHER receipt + ADJUSTMENT_DECREASE E-Invoice with parent_einvoice_id, rma_id, and <TTHDLQuan>', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: { status: 'CONFIRMED' } }), { status: 200 }),
    );

    // 1. Paid multi-item order (2,900,000 VND)
    const orderId = randomUUID();
    const orderCode = 'S7-RMA-ORD-01';
    const item1Id = randomUUID();
    const item2Id = randomUUID();

    await paymentsService.createPaymentIntent(
      {
        orderId,
        orderCode,
        provider: PaymentProvider.VIETQR,
        amountVnd: 2_900_000,
        customerEmail: 'corporate@partner.vn',
      },
      `s7-rma-pay:${orderId}`,
    );
    await paymentsService.devSimulateWebhook({ orderCode }, 'corr-s7-rma-pay');

    // 2. Issue ORIGINAL E-Invoice -> CQT_SIGNED
    const original = await einvoiceService.issueForOrder({
      orderId,
      orderCode,
      vatRatePct: 8,
      buyerVatInfo: {
        buyerType: BuyerVatType.CORPORATE,
        taxCode: '0108887766-001',
        companyName: 'Công ty Cổ phần Thời Trang Minh Châu',
        fullName: 'Trần Minh Châu',
        taxAddress: '102 Nguyễn Huệ, Quận 1, TP. HCM',
        invoiceEmail: 'ketoan@minhchau.vn',
      },
      items: [
        { orderItemId: item1Id, skuCode: 'AT-BLZ-M', itemName: 'Áo Blazer Len Lông Cừu', qty: 1, unitPriceGrossVnd: 1_700_000 },
        { orderItemId: item2Id, skuCode: 'AT-PNT-M', itemName: 'Quần Ống Suông Cashmere', qty: 1, unitPriceGrossVnd: 1_200_000 },
      ],
      totalDiscountVnd: 0,
      shippingFeeVnd: 0,
      grandTotalVnd: 2_900_000,
      paymentMethod: 'VIETQR',
    });
    expect(original.status).toBe(EInvoiceStatus.CQT_SIGNED);
    expect(original.invoiceNumber).toBe('00000052');

    // 3. Partial RMA refund for returning item 2 (1,200,000 VND) via rma.refund_approved event
    const rmaId = randomUUID();
    const rmaEventRes = await messaging.consumeDomainEvent(
      EVENT_NAMES.RMA_REFUND_APPROVED,
      `rma.refund_approved:${rmaId}`,
      {
        rmaId,
        orderId,
        orderCode,
        refundAmountVnd: 1_200_000,
        isPartialRefund: true,
        customerEmail: 'ketoan@minhchau.vn',
        reason: 'Khách đổi ý trả lại Quần Ống Suông Cashmere (size M)',
        approvedBy: 'admin@atelier.vn',
        approvedAt: new Date().toISOString(),
        rmaItems: [
          {
            orderItemId: item2Id,
            skuCode: 'AT-PNT-M',
            itemName: 'Quần Ống Suông Cashmere',
            qty: 1,
            unitPriceVnd: 1_200_000,
            netRefundableUnitVnd: 1_200_000,
            refundLineVnd: 1_200_000,
          },
        ],
      },
      'corr-s7-rma-1',
    );
    expect(rmaEventRes).toMatchObject({
      processed: true,
      refunded: true,
      refundAmountVnd: 1_200_000,
    });

    // 4. Verify REFUND_VOUCHER receipt auto-generated & linked to rmaId
    const orderReceipts = await receiptsService.getReceiptsByOrderCode(orderCode);
    const refundVoucher = orderReceipts.find((r) => r.receiptType === ReceiptType.REFUND_VOUCHER);
    expect(refundVoucher).toBeTruthy();
    expect(refundVoucher?.rmaId).toBe(rmaId);
    expect(refundVoucher?.amountVnd).toBe(1_200_000);

    // 5. Verify ADJUSTMENT_DECREASE E-Invoice auto-generated & linked to parent + rmaId
    const orderInvoices = await einvoiceService.getByOrderCode(orderCode);
    expect(orderInvoices).toHaveLength(2);
    const parentAfter = orderInvoices.find((i) => i.id === original.id)!;
    const adjInvoice = orderInvoices.find((i) => i.invoiceKind === EInvoiceKind.ADJUSTMENT_DECREASE)!;

    expect(parentAfter.status).toBe(EInvoiceStatus.ADJUSTED);
    expect(adjInvoice).toBeTruthy();
    expect(adjInvoice.parentEinvoiceId).toBe(original.id);
    expect(adjInvoice.rmaId).toBe(rmaId);
    expect(adjInvoice.symbol).toBe(original.symbol);
    expect(adjInvoice.invoiceNumber).toBe('00000053');
    expect(adjInvoice.status).toBe(EInvoiceStatus.CQT_SIGNED);
    expect(adjInvoice.grandTotalVnd).toBe(-1_200_000);
    expect(adjInvoice.subtotalBeforeVatVnd + adjInvoice.vatAmountVnd).toBe(-1_200_000);
    expect(adjInvoice.grandTotalWordsVi).toContain('Âm ');

    // 6. Verify <TTHDLQuan> in Adjustment XML matches original symbol, invoice number, and issued date!
    const adjXmlFile = await einvoiceService.getEInvoiceXml(adjInvoice.id);
    const adjXmlCheck = validateTT78Xml(adjXmlFile.xml, {
      invoiceKind: EInvoiceKind.ADJUSTMENT_DECREASE,
    });
    expect(adjXmlCheck.valid).toBe(true);
    expect(adjXmlCheck.errors).toEqual([]);

    const parsedAdj = parseTT78Xml(adjXmlFile.xml);
    expect(parsedAdj.relatedInvoiceRef).not.toBeNull();
    expect(parsedAdj.relatedInvoiceRef?.adjustmentType).toBe('2');
    expect(parsedAdj.relatedInvoiceRef?.symbol).toBe(original.symbol);
    expect(parsedAdj.relatedInvoiceRef?.invoiceNumber).toBe(original.invoiceNumber);
    expect(parsedAdj.relatedInvoiceRef?.issuedDate).toBe(original.issuedAt!.slice(0, 10));

    // Verify einvoice.adjusted event emitted in outbox_events
    const adjOutbox = await pgClient.query<{ routing_key: string }>(
      `SELECT routing_key FROM outbox_events WHERE aggregate_id = $1`,
      [adjInvoice.id],
    );
    expect(adjOutbox.rows[0]?.routing_key).toBe(EVENT_NAMES.EINVOICE_ADJUSTED);

    // 7. Replay of same RMA adjustment is 100% idempotent (0 duplicate invoices!)
    const replay = await einvoiceService.autoAdjustForRmaRefund({
      orderId,
      orderCode,
      rmaId,
      refundAmountVnd: 1_200_000,
    });
    expect(replay.adjusted).toBe(true);
    expect(replay.einvoice?.id).toBe(adjInvoice.id);
  });

  it('DoD #4 (Hard System Invariant #3): PostgreSQL Triggers & API Guards strictly block UPDATE/DELETE on finalized tax documents while allowing legal lifecycle transitions', async () => {
    const orderId = randomUUID();
    const orderCode = 'S7-IMMUT-01';

    const inv = await einvoiceService.issueForOrder({
      orderId,
      orderCode,
      vatRatePct: 8,
      buyerVatInfo: {
        buyerType: BuyerVatType.PERSONAL,
        fullName: 'Lê Thanh Tú',
        taxAddress: 'Ba Đình, Hà Nội',
        invoiceEmail: 'thanhtu@mail.vn',
      },
      items: [{ skuCode: 'AT-SHIRT-L', itemName: 'Áo Sơ Mi Cotton Ai Cập', qty: 1, unitPriceGrossVnd: 1_500_000 }],
      grandTotalVnd: 1_500_000,
    });
    expect(inv.status).toBe(EInvoiceStatus.CQT_SIGNED);

    // 1. Direct SQL UPDATE mutating financial / buyer / CQT / status-rollback fields -> BLOCKED by trg_einvoices_immutable!
    await expect(
      pgClient.query(`UPDATE einvoices SET grand_total_vnd = 999 WHERE id = $1::uuid`, [inv.id]),
    ).rejects.toThrow(/TAX_DOCUMENT_IMMUTABLE/i);

    await expect(
      pgClient.query(`UPDATE einvoices SET buyer_full_name = 'Tampered' WHERE id = $1::uuid`, [inv.id]),
    ).rejects.toThrow(/TAX_DOCUMENT_IMMUTABLE/i);

    await expect(
      pgClient.query(`UPDATE einvoices SET status = 'DRAFT' WHERE id = $1::uuid`, [inv.id]),
    ).rejects.toThrow(/TAX_DOCUMENT_IMMUTABLE/i);

    // 2. Direct SQL DELETE on einvoices, payment_receipts, einvoice_items, einvoice_audit_logs -> ALL BLOCKED!
    await expect(
      pgClient.query(`DELETE FROM einvoices WHERE id = $1::uuid`, [inv.id]),
    ).rejects.toThrow(/TAX_DOCUMENT_IMMUTABLE/i);

    await expect(
      pgClient.query(`UPDATE einvoice_items SET line_total_vnd = 1 WHERE einvoice_id = $1::uuid`, [inv.id]),
    ).rejects.toThrow(/TAX_DOCUMENT_IMMUTABLE/i);

    await expect(
      pgClient.query(`DELETE FROM einvoice_items WHERE einvoice_id = $1::uuid`, [inv.id]),
    ).rejects.toThrow(/TAX_DOCUMENT_IMMUTABLE/i);

    await expect(
      pgClient.query(`UPDATE einvoice_audit_logs SET note = 'tampered' WHERE einvoice_id = $1::uuid`, [inv.id]),
    ).rejects.toThrow(/TAX_DOCUMENT_IMMUTABLE/i);

    await expect(
      pgClient.query(`DELETE FROM einvoice_audit_logs WHERE einvoice_id = $1::uuid`, [inv.id]),
    ).rejects.toThrow(/TAX_DOCUMENT_IMMUTABLE/i);

    const anyReceipt = (
      await pgClient.query<{ id: string }>(`SELECT id FROM payment_receipts LIMIT 1`)
    ).rows[0]!;
    await expect(
      pgClient.query(`UPDATE payment_receipts SET amount_vnd = 1 WHERE id = $1::uuid`, [anyReceipt.id]),
    ).rejects.toThrow(/TAX_DOCUMENT_IMMUTABLE/i);

    await expect(
      pgClient.query(`DELETE FROM payment_receipts WHERE id = $1::uuid`, [anyReceipt.id]),
    ).rejects.toThrow(/TAX_DOCUMENT_IMMUTABLE/i);

    // 3. API-level Immutability Guards also reject direct UPDATE/DELETE with 409 CONFLICT!
    await expect(einvoiceService.rejectDirectMutation(inv.id, 'UPDATE')).rejects.toMatchObject({
      status: 409,
    });
    await expect(einvoiceService.rejectDirectMutation(inv.id, 'DELETE')).rejects.toMatchObject({
      status: 409,
    });
    expect(() => receiptsService.rejectReceiptMutation('DELETE')).toThrow(/TAX_DOCUMENT_IMMUTABLE/i);

    // 4. Legal lifecycle transitions succeed cleanly & write immutable audit logs:
    // (a) CQT_SIGNED -> SENT_TO_BUYER via resend
    const resent = await einvoiceService.resendEInvoiceEmail(inv.id, {
      actorId: 'staff-01',
      actorRole: 'ORDER_STAFF',
    });
    expect(resent.resent).toBe(true);
    expect(resent.einvoice.status).toBe(EInvoiceStatus.SENT_TO_BUYER);
    expect(resent.einvoice.sentAt).toBeTruthy();

    // (b) SENT_TO_BUYER -> REPLACED via replaceEInvoice (creates REPLACEMENT with <TCHDon>1</TCHDon>)
    const replacement = await einvoiceService.replaceEInvoice(
      inv.id,
      {
        reason: 'Cập nhật lại địa chỉ nhận hóa đơn theo yêu cầu khách hàng',
        buyerVatInfo: {
          buyerType: BuyerVatType.PERSONAL,
          fullName: 'Lê Thanh Tú',
          taxAddress: '88 Tràng Tiền, Hoàn Kiếm, Hà Nội',
          invoiceEmail: 'thanhtu@mail.vn',
        },
      },
      { actorId: 'super-admin-01', actorRole: 'SUPER_ADMIN' },
    );
    expect(replacement.invoiceKind).toBe(EInvoiceKind.REPLACEMENT);
    expect(replacement.parentEinvoiceId).toBe(inv.id);
    const replXml = await einvoiceService.getEInvoiceXml(replacement.id);
    expect(parseTT78Xml(replXml.xml).relatedInvoiceRef?.adjustmentType).toBe('1');

    const origAfterReplace = await einvoiceService.getById(inv.id);
    expect(origAfterReplace.status).toBe(EInvoiceStatus.REPLACED);

    // Terminal REPLACED row blocks any further SQL mutation!
    await expect(
      pgClient.query(`UPDATE einvoices SET status = 'CANCELLED', form_04ss_ref = 'X', adjustment_reason = 'Y' WHERE id = $1::uuid`, [inv.id]),
    ).rejects.toThrow(/TAX_DOCUMENT_IMMUTABLE/i);

    // (c) Cancel replacement via Mẫu 04/SS-HĐĐT -> CANCELLED + audit trail + outbox event
    const cancelled = await einvoiceService.cancelEInvoice(
      replacement.id,
      {
        reason: 'Khách hủy đơn trước khi giao hàng (lập Mẫu 04/SS-HĐĐT)',
      },
      { actorId: 'super-admin-01', actorRole: 'SUPER_ADMIN' },
    );
    expect(cancelled.status).toBe(EInvoiceStatus.CANCELLED);
    expect(cancelled.form04ssRef).toMatch(/^04SS-/);

    const auditLogs = await einvoiceService.getAuditLogs(replacement.id);
    expect(auditLogs.length).toBeGreaterThanOrEqual(2);
    expect(auditLogs.map((l) => l.action)).toContain('CANCEL_FORM_04SS');

    // (d) Live T-VAN adapter (MISA) throws clear 503 config error when live secrets are unset
    expect(misaAdapter.providerName).toBe(EInvoiceProvider.MISA_MEINVOICE);
    expect(misaAdapter.isLiveConfigured).toBe(false);
    await expect(
      misaAdapter.cancelWithForm04SS({
        einvoiceId: replacement.id,
        providerInvoiceId: null,
        formCode: '1',
        symbol: '1C26TTR',
        invoiceNumber: '00000054',
        cqtCode: null,
        form04ssRef: '04SS-TEST',
        reason: 'test',
        cancelledAtIso: new Date().toISOString(),
      }),
    ).rejects.toMatchObject({ status: 503 });

    // (e) Bulk tax declaration export includes XMLs and accurate totals
    const bundle = await einvoiceService.exportTaxDeclarationBundle({ symbol: '1C26TTR' });
    expect(bundle.totalInvoices).toBeGreaterThanOrEqual(50);
    expect(bundle.invoices.some((i) => Boolean(i.xmlContent))).toBe(true);
  });
});
