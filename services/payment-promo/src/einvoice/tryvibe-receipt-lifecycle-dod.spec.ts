import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  BuyerVatType,
  EInvoiceKind,
  EInvoiceStatus,
  EVENT_NAMES,
  PaymentProvider,
  ReceiptType,
  readVndToVietnameseWords,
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
import { extractUnicodeTextFromPdfBuffer } from '../documents/tryvibe-receipt-pdf.builder';
import type { PaymentEventPublisherService } from '../messaging/payment-event-publisher.service';
import { PaymentMessagingLifecycleService } from '../messaging/payment-messaging.service';
import { MomoAdapter } from '../payments/adapters/momo.adapter';
import { PayOsAdapter } from '../payments/adapters/payos.adapter';
import { SePayAdapter } from '../payments/adapters/sepay.adapter';
import { VnpayAdapter } from '../payments/adapters/vnpay.adapter';
import { PaymentsService } from '../payments/payments.service';
import { ReceiptsController } from '../receipts/receipts.controller';
import { ReceiptsService } from '../receipts/receipts.service';
import { SandboxLocalEInvoiceAdapter } from './adapters/sandbox-local.adapter';
import {
  EInvoiceProviderRegistry,
  MisaMeInvoiceAdapter,
  ViettelSInvoiceAdapter,
  VnptInvoiceAdapter,
} from './adapters/tvan-production.adapters';
import { EInvoiceService } from './einvoice.service';

function createReceiptTestConfig(tmpDir: string): PaymentPromoConfig {
  return {
    serviceName: '@atelier/payment-promo',
    boundedContext: 'payment-promo',
    port: 4007,
    nodeEnv: 'test',
    corsAllowedOrigins: ['http://localhost:3000'],
    internalServiceSecret: 'test-internal-secret',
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
      notifyReviewServiceUrl: 'http://127.0.0.1:4008',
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
      hmacSecret: 'TryVibe_Receipt_DoD_Hmac_Secret_2026!',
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

describe('TryVibe Branded Unicode Vector Receipt Engine & Lifecycle DoD 1–3 (Real PGlite)', () => {
  let pgClient: AtelierDbClient;
  let tempRoot: string;
  let receiptsService: ReceiptsService;
  let receiptsController: ReceiptsController;
  let einvoiceService: EInvoiceService;
  let paymentsService: PaymentsService;
  let messaging: PaymentMessagingLifecycleService;

  beforeAll(async () => {
    tempRoot = path.resolve(
      __dirname,
      `../../../../.project-data/tmp/pglite-tryvibe-rcpt-${randomUUID().slice(0, 8)}`,
    );
    pgClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://localhost/payment_db_tryvibe_rcpt',
      dbName: 'payment_db_tryvibe_rcpt',
      dataDirRoot: tempRoot,
      forcePglite: true,
    });

    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
    // Execute schema twice to prove 100% idempotent DDL on existing payment_db
    await pgClient.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(pgClient);
    await pgClient.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(pgClient);

    const config = createReceiptTestConfig(tempRoot);
    const db = wrapPaymentDb(pgClient);
    const storage = new DocumentStorageService(config);
    const orderTaxClient = new OrderTaxClientService(config);
    receiptsService = new ReceiptsService(config, db, storage, orderTaxClient);
    receiptsController = new ReceiptsController(receiptsService, config);

    const registry = new EInvoiceProviderRegistry(
      new SandboxLocalEInvoiceAdapter(),
      new MisaMeInvoiceAdapter(config),
      new VnptInvoiceAdapter(config),
      new ViettelSInvoiceAdapter(config),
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

  it('DoD 1: Renders genuine Unicode Vietnamese Vector PDF (TRYVIBE FASHION STORE, 0% toPdfAscii stripping, 0% 1C26TTR, auto-hidden retail corporate row, 0₫ VAT decomposition, TV-HMAC short code & red vector stamp)', async () => {
    // 1. Personal Retail Online Buyer -> auto-hides Đơn vị (Company) & buyer Mã số thuế row
    const retailOrderId = randomUUID();
    const retailReceipt = await receiptsService.issueReceipt({
      orderId: retailOrderId,
      orderCode: 'ORD-2026-849201',
      orderChannel: 'STOREFRONT',
      receiptType: ReceiptType.PAYMENT,
      amountVnd: 2_850_000,
      subtotalVnd: 3_070_000,
      discountVnd: 250_000,
      voucherDiscountVnd: 250_000,
      shippingFeeVnd: 30_000,
      paymentMethod: 'VIETQR',
      paidAt: '2026-12-20T07:32:10.000Z',
      buyerName: 'Nguyễn Hoàng Nam',
      buyerPhone: '0905123345',
      buyerEmail: 'nam.nguyen@tryvibe.vn',
      shippingAddress: {
        streetLine: '124 Lê Lợi',
        wardName: 'Phường Bến Thành',
        districtName: 'Quận 1',
        provinceName: 'TP. Hồ Chí Minh',
      },
      items: [
        {
          skuCode: 'TV-JKT-042',
          productName: 'Áo khoác Blazer Silk Midnight',
          colorName: 'Đen Tuyền',
          sizeCode: 'M',
          unit: 'Chiếc',
          qty: 1,
          unitPriceVnd: 3_070_000,
          lineTotalVnd: 2_820_000,
        },
      ],
    });

    expect(retailReceipt.receiptNumber).toMatch(/^BL-2026-\d{6}$/);
    expect(retailReceipt.verificationShortCode).toMatch(/^TV-HMAC-[A-Z0-9]{5}-[A-Z0-9]{4}-2026$/);
    expect(retailReceipt.orderChannel).toBe('STOREFRONT');
    expect(retailReceipt.cashierDisplayName).toBe('Hệ thống TryVibe Online');
    expect(retailReceipt.hasCorporateBuyer).toBe(false);
    expect(retailReceipt.buyerCompanyName).toBeNull();
    expect(retailReceipt.buyerTaxCode).toBeNull();

    // Exact 0₫ VAT decomposition invariant: subtotalBeforeVatVnd + vatAmountVnd === amountVnd
    expect(retailReceipt.amountVnd).toBe(2_850_000);
    expect((retailReceipt.subtotalBeforeVatVnd ?? 0) + (retailReceipt.vatAmountVnd ?? 0)).toBe(
      2_850_000,
    );
    expect(retailReceipt.snapshot?.grandTotalVnd).toBe(2_850_000);
    expect(retailReceipt.amountInWordsVi).toBe(readVndToVietnameseWords(2_850_000));
    expect(retailReceipt.amountInWordsVi).toBe('Hai triệu tám trăm năm mươi nghìn đồng chẵn.');

    const pdfFile = await receiptsService.getReceiptPdfById(retailReceipt.id);
    expect(pdfFile.buffer.subarray(0, 8).toString('ascii')).toContain('%PDF-1.4');
    // Embedded /Type0 /CIDFontType2 /Identity-H /ToUnicode TrueType fonts
    const rawLatin1 = pdfFile.buffer.toString('latin1');
    expect(rawLatin1).toContain('/Subtype /Type0');
    expect(rawLatin1).toContain('/Subtype /CIDFontType2');
    expect(rawLatin1).toContain('/Encoding /Identity-H');
    expect(rawLatin1).toContain('/ToUnicode');
    expect(rawLatin1).toContain('ISO/IEC 18004');

    // Decode rendered page content stream glyphs via PDF /ToUnicode CMap
    const decodedText = extractUnicodeTextFromPdfBuffer(pdfFile.buffer);
    expect(decodedText).toContain('TRYVIBE FASHION STORE');
    expect(decodedText).toContain('BIÊN LAI BÁN HÀNG & CHỨNG TỪ THANH TOÁN');
    expect(decodedText).toContain(`Mã đơn hàng (Order Code): ${retailReceipt.orderCode}`);
    expect(decodedText).toContain(`Số biên lai (Receipt No): ${retailReceipt.receiptNumber}`);
    expect(decodedText).toContain(retailReceipt.verificationShortCode!);
    expect(decodedText).toContain('Nguyễn Hoàng Nam');
    expect(decodedText).toContain('Áo khoác Blazer Silk Midnight');
    expect(decodedText).toContain('Hệ thống TryVibe Online');
    expect(decodedText).toContain('Xác nhận giao dịch điện tử');
    expect(decodedText).toContain('ĐÃ THU TIỀN');
    expect(decodedText).toContain('Hai triệu tám trăm năm mươi nghìn đồng chẵn.');

    // STRICT LEGAL RULE: ZERO 1C26TTR or Mẫu số 1/001 anywhere in BL-... PDF!
    expect(decodedText).not.toContain('1C26TTR');
    expect(decodedText).not.toContain('1/001');
    expect(rawLatin1).not.toContain('1C26TTR');
    expect(rawLatin1).not.toContain('1/001');
    // ZERO legacy toPdfAscii stripped headers
    expect(decodedText).not.toContain('BIEN LAI MUA HANG DIEN TU');

    // Retail buyer: corporate "Đơn vị (Company):" row MUST be auto-hidden!
    expect(decodedText).not.toContain('Đơn vị (Company):');

    // 2. Corporate POS Buyer -> shows Đơn vị (Company) + buyer MST + POS cashier name
    const corpPosReceipt = await receiptsService.issueReceipt({
      orderId: randomUUID(),
      orderCode: 'ORD-2026-POS009',
      orderChannel: 'POS',
      cashierDisplayName: 'Nguyễn Thị Mai Anh',
      receiptType: ReceiptType.PAYMENT,
      amountVnd: 6_510_000,
      paymentMethod: 'POS_CARD',
      paidAt: '2026-12-20T08:00:00.000Z',
      buyerName: 'Trần Quốc Bảo',
      buyerEmail: 'ketoan@namviet.com',
      buyerPhone: '0909888777',
      buyerVatInfo: {
        buyerType: BuyerVatType.CORPORATE,
        companyName: 'Công ty TNHH Tư vấn & Sáng tạo Nam Việt',
        taxCode: '0312345678',
        taxAddress: '124 Lê Lợi, Quận 1, TP. Hồ Chí Minh',
        invoiceEmail: 'ketoan@namviet.com',
      },
      items: [
        {
          skuCode: 'TV-SET-01',
          productName: 'Bộ Suit Lụa Tơ Tằm Cao Cấp',
          qty: 1,
          unitPriceVnd: 6_510_000,
          lineTotalVnd: 6_510_000,
        },
      ],
    });
    expect(corpPosReceipt.hasCorporateBuyer).toBe(true);
    expect(corpPosReceipt.cashierDisplayName).toBe('Nguyễn Thị Mai Anh');
    const corpPdf = await receiptsService.getReceiptPdfById(corpPosReceipt.id);
    const corpDecoded = extractUnicodeTextFromPdfBuffer(corpPdf.buffer);
    expect(corpDecoded).toContain('Đơn vị (Company):');
    expect(corpDecoded).toContain('Công ty TNHH Tư vấn & Sáng tạo Nam Việt');
    expect(corpDecoded).toContain('0312345678');
    expect(corpDecoded).toContain('Nguyễn Thị Mai Anh');
    expect(corpDecoded).toContain('Sáu triệu năm trăm mười nghìn đồng chẵn.');
    expect(corpDecoded).not.toContain('1C26TTR');
  });

  it('DoD 2: Online/POS SUCCEEDED issues immediate PAYMENT receipt; COD has 0 receipts until COD_COLLECTED; 20 concurrent issueReceipt calls produce gap-free sequential BL-YYYY-XXXXXX; resend-email works cleanly', async () => {
    const notifyFetchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/internal/events/payment-succeeded')) {
        return new Response(JSON.stringify({ data: { status: 'CONFIRMED' } }), { status: 200 });
      }
      if (url.includes('/internal/notify/receipt-issued')) {
        const parsedBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        notifyFetchCalls.push({ url, body: parsedBody });
        return new Response(JSON.stringify({ data: { emailStatus: 'SENT' } }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    // 1. Online VIETQR SUCCEEDED -> immediate 1 PAYMENT receipt + resend-email endpoint
    const onlineOrderId = randomUUID();
    await paymentsService.createPaymentIntent(
      {
        orderId: onlineOrderId,
        orderCode: 'ORD-DOD2-ONLINE',
        provider: PaymentProvider.VIETQR,
        amountVnd: 1_950_000,
        customerEmail: 'customer.dod2@tryvibe.vn',
      },
      `dod2-online:${onlineOrderId}`,
    );
    await paymentsService.devSimulateWebhook({ orderCode: 'ORD-DOD2-ONLINE' }, 'corr-dod2-on');

    const onlineList = await receiptsService.getReceiptsByOrderCode('ORD-DOD2-ONLINE');
    expect(onlineList).toHaveLength(1);
    expect(onlineList[0]?.receiptType).toBe(ReceiptType.PAYMENT);

    // Resend email via controller POST /v1/receipts/:id/resend-email
    const resendRes = await receiptsController.resendReceiptEmail(
      onlineList[0]!.id,
      { email: 'resend.dod2@tryvibe.vn' },
      { 'x-internal-secret': 'test-internal-secret' },
    );
    expect(resendRes.data?.resent).toBe(true);
    expect(resendRes.data?.recipientEmail).toBe('resend.dod2@tryvibe.vn');
    expect(notifyFetchCalls).toHaveLength(1);
    expect(notifyFetchCalls[0]?.body.customerEmail).toBe('resend.dod2@tryvibe.vn');

    // 2. COD Order: 0 receipts while PENDING/CONFIRMED/PACKING/SHIPPING -> 1 COD_COLLECTED upon delivery/collection
    const codOrderId = randomUUID();
    await paymentsService.createPaymentIntent(
      {
        orderId: codOrderId,
        orderCode: 'ORD-DOD2-COD',
        provider: PaymentProvider.COD,
        amountVnd: 2_450_000,
      },
      `dod2-cod:${codOrderId}`,
    );

    // While uncollected (PENDING / CONFIRMED / SHIPPING): strictly 0 receipts!
    const beforeCollect = await receiptsService.getReceiptsByOrderCode('ORD-DOD2-COD');
    expect(beforeCollect).toHaveLength(0);

    // Upon COD_COLLECTED: issues exactly 1 COD_COLLECTED receipt
    await messaging.consumeDomainEvent(
      EVENT_NAMES.ORDER_COD_COLLECTED,
      `order.cod_collected:${codOrderId}`,
      {
        orderId: codOrderId,
        orderCode: 'ORD-DOD2-COD',
        amountVnd: 2_450_000,
        carrier: 'GHN',
        collectedAt: '2026-12-20T10:00:00.000Z',
      },
      'corr-dod2-cod-1',
    );
    // Retry + carrier settlement batch -> idempotent, still 1 receipt!
    await messaging.consumeDomainEvent(
      EVENT_NAMES.ORDER_COD_COLLECTED,
      `order.cod_collected:${codOrderId}`,
      {
        orderId: codOrderId,
        orderCode: 'ORD-DOD2-COD',
        amountVnd: 2_450_000,
        carrier: 'GHN',
        collectedAt: '2026-12-20T10:00:00.000Z',
      },
      'corr-dod2-cod-dup',
    );
    await receiptsService.issueReceipt({
      orderId: codOrderId,
      orderCode: 'ORD-DOD2-COD',
      receiptType: ReceiptType.COD_COLLECTED,
      amountVnd: 2_450_000,
      paymentMethod: 'COD',
    });

    const afterCollect = await receiptsService.getReceiptsByOrderCode('ORD-DOD2-COD');
    expect(afterCollect).toHaveLength(1);
    expect(afterCollect[0]?.receiptType).toBe(ReceiptType.COD_COLLECTED);

    // 3. 20 CONCURRENT issueReceipt calls -> strictly gap-free sequential BL-2026-XXXXXX
    const seqBeforeRes = await pgClient.query<{ current_seq: string }>(
      `SELECT current_seq::text FROM receipt_sequences WHERE year = 2026`,
    );
    const startSeq = Number(seqBeforeRes.rows[0]?.current_seq ?? 0);

    const concurrentReceipts = await Promise.all(
      Array.from({ length: 20 }, (_, idx) =>
        receiptsService.issueReceipt({
          orderId: randomUUID(),
          orderCode: `ORD-CONC20-${String(idx + 1).padStart(2, '0')}`,
          receiptType: ReceiptType.PAYMENT,
          amountVnd: 1_200_000 + idx * 50_000,
          paymentMethod: 'VIETQR',
          paidAt: '2026-12-20T11:00:00.000Z',
          buyerName: `Khách Đồng Thời ${idx + 1}`,
        }),
      ),
    );

    expect(concurrentReceipts).toHaveLength(20);
    const assignedSeqs = concurrentReceipts
      .map((r) => r.seqNo!)
      .sort((a, b) => a - b);
    const expectedSeqs = Array.from({ length: 20 }, (_, i) => startSeq + i + 1);
    expect(assignedSeqs).toEqual(expectedSeqs);

    const expectedNumbers = expectedSeqs.map(
      (seq) => `BL-2026-${String(seq).padStart(6, '0')}`,
    );
    const assignedNumbers = concurrentReceipts
      .map((r) => r.receiptNumber)
      .sort();
    expect(assignedNumbers).toEqual(expectedNumbers);
    expect(new Set(concurrentReceipts.map((r) => r.verificationShortCode)).size).toBe(20);
  });

  it('DoD 3: RMA refund preserves original receipt, links REFUND_VOUCHER via parent_receipt_id (+ ADJUSTMENT_DECREASE einvoice), and PostgreSQL Trigger trg_payment_receipts_immutable blocks UPDATE amount_vnd & DELETE', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: { status: 'CONFIRMED' } }), { status: 200 }),
    );

    const orderId = randomUUID();
    const orderCode = 'ORD-DOD3-RMA01';
    const item1Id = randomUUID();
    const item2Id = randomUUID();

    await paymentsService.createPaymentIntent(
      {
        orderId,
        orderCode,
        provider: PaymentProvider.VIETQR,
        amountVnd: 3_500_000,
        customerEmail: 'dod3@tryvibe.vn',
      },
      `dod3-pay:${orderId}`,
    );
    await paymentsService.devSimulateWebhook({ orderCode }, 'corr-dod3-pay');

    // Issue CQT_SIGNED VAT E-Invoice on the paid order
    const originalEinvoice = await einvoiceService.issueForOrder({
      orderId,
      orderCode,
      vatRatePct: 8,
      buyerVatInfo: {
        buyerType: BuyerVatType.PERSONAL,
        fullName: 'Lê Hoàng Phương',
        taxAddress: '88 Đồng Khởi, Quận 1, TP. Hồ Chí Minh',
        invoiceEmail: 'dod3@tryvibe.vn',
      },
      items: [
        { orderItemId: item1Id, skuCode: 'TV-DRS-01', itemName: 'Đầm Lụa Satin Kem', qty: 1, unitPriceGrossVnd: 2_000_000 },
        { orderItemId: item2Id, skuCode: 'TV-SHL-02', itemName: 'Khăn Choàng Cashmere', qty: 1, unitPriceGrossVnd: 1_500_000 },
      ],
      grandTotalVnd: 3_500_000,
      paymentMethod: 'VIETQR',
    });
    expect(originalEinvoice.status).toBe(EInvoiceStatus.CQT_SIGNED);

    // Approve partial RMA refund (1,500,000 VND)
    const rmaId = randomUUID();
    await messaging.consumeDomainEvent(
      EVENT_NAMES.RMA_REFUND_APPROVED,
      `rma.refund_approved:${rmaId}`,
      {
        rmaId,
        orderId,
        orderCode,
        refundAmountVnd: 1_500_000,
        isPartialRefund: true,
        customerEmail: 'dod3@tryvibe.vn',
        reason: 'Hoàn tiền trả Khăn Choàng Cashmere theo RMA',
        approvedBy: 'superadmin@tryvibe.vn',
        approvedAt: '2026-12-20T14:00:00.000Z',
        rmaItems: [
          {
            orderItemId: item2Id,
            skuCode: 'TV-SHL-02',
            itemName: 'Khăn Choàng Cashmere',
            qty: 1,
            unitPriceVnd: 1_500_000,
            netRefundableUnitVnd: 1_500_000,
            refundLineVnd: 1_500_000,
          },
        ],
      },
      'corr-dod3-rma',
    );

    // Ordered receipt list has [original PAYMENT, child REFUND_VOUCHER] with parent_receipt_id & parentReceiptNumber
    const receipts = await receiptsService.getReceiptsByOrderCode(orderCode);
    expect(receipts).toHaveLength(2);
    const originalReceipt = receipts[0]!;
    const refundReceipt = receipts[1]!;

    expect(originalReceipt.receiptType).toBe(ReceiptType.PAYMENT);
    expect(originalReceipt.amountVnd).toBe(3_500_000);
    expect(originalReceipt.parentReceiptId).toBeNull();

    expect(refundReceipt.receiptType).toBe(ReceiptType.REFUND_VOUCHER);
    expect(refundReceipt.amountVnd).toBe(1_500_000);
    expect(refundReceipt.parentReceiptId).toBe(originalReceipt.id);
    expect(refundReceipt.parentReceiptNumber).toBe(originalReceipt.receiptNumber);

    // Refund PDF renders Vietnamese Unicode ĐÃ HOÀN TIỀN stamp + Tham chiếu biên lai gốc
    const refundPdf = await receiptsService.getReceiptPdfById(refundReceipt.id);
    const refundText = extractUnicodeTextFromPdfBuffer(refundPdf.buffer);
    expect(refundText).toContain('PHIẾU HOÀN TIỀN & CHỨNG TỪ ĐIỀU CHỈNH');
    expect(refundText).toContain(`Tham chiếu biên lai gốc: ${originalReceipt.receiptNumber}`);
    expect(refundText).toContain('ĐÃ HOÀN TIỀN');
    expect(refundText).not.toContain('1C26TTR');

    // Parallel ADJUSTMENT_DECREASE E-Invoice was also issued
    const einvoices = await einvoiceService.getByOrderCode(orderCode);
    expect(einvoices).toHaveLength(2);
    const adjInv = einvoices.find((e) => e.invoiceKind === EInvoiceKind.ADJUSTMENT_DECREASE);
    expect(adjInv).toBeTruthy();
    expect(adjInv?.parentEinvoiceId).toBe(originalEinvoice.id);
    expect(adjInv?.grandTotalVnd).toBe(-1_500_000);

    // PostgreSQL Trigger trg_payment_receipts_immutable strictly blocks UPDATE amount_vnd and DELETE!
    await expect(
      pgClient.query(
        `UPDATE payment_receipts SET amount_vnd = 100 WHERE id = $1::uuid`,
        [originalReceipt.id],
      ),
    ).rejects.toThrow(/TAX_DOCUMENT_IMMUTABLE/i);

    await expect(
      pgClient.query(`DELETE FROM payment_receipts WHERE id = $1::uuid`, [originalReceipt.id]),
    ).rejects.toThrow(/TAX_DOCUMENT_IMMUTABLE/i);

    // Controller API guards also block PATCH & DELETE with 409 Conflict
    expect(() => receiptsController.rejectUpdate()).toThrow(/TAX_DOCUMENT_IMMUTABLE/i);
    expect(() => receiptsController.rejectDelete()).toThrow(/TAX_DOCUMENT_IMMUTABLE/i);
  });
});
