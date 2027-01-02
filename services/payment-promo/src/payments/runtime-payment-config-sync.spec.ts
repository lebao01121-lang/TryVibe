import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AgencySettingGroup,
  DecryptedAgencyRuntimeSnapshotSchema,
  ErrorCode,
  ReceiptType,
  type DecryptedAgencyRuntimeSnapshot,
} from '@atelier/contracts';
import {
  createIsolatedPgClient,
  ensureOutboxAndProcessedEventsSchema,
  type AtelierDbClient,
  type AtelierDbExecutor,
} from '@atelier/db-client';
import { loadPaymentPromoConfig, type PaymentPromoConfig } from '../config/env';
import type { PaymentDbService } from '../db/payment-db.service';
import { DocumentStorageService } from '../documents/document-storage.service';
import { OrderTaxClientService } from '../documents/order-tax-client.service';
import { extractUnicodeTextFromPdfBuffer } from '../documents/tryvibe-receipt-pdf.builder';
import { ReceiptsService } from '../receipts/receipts.service';
import { verifyVietQrEmvCoCrc16 } from './payment-helpers';
import { RuntimePaymentConfigSyncService } from './runtime-payment-config-sync.service';
import { RuntimePaymentConfigController } from './runtime-payment-config.controller';

function buildFullSnapshot(
  overrides: Partial<{
    payment_banking: Partial<DecryptedAgencyRuntimeSnapshot['payment_banking']>;
    legal_einvoice: Partial<DecryptedAgencyRuntimeSnapshot['legal_einvoice']>;
  }> = {},
): DecryptedAgencyRuntimeSnapshot {
  return DecryptedAgencyRuntimeSnapshotSchema.parse({
    legal_einvoice: {
      agencyDisplayName: 'MINH ANH LUXURY STORE',
      sellerLegalName: 'CÔNG TY TNHH THỜI TRANG MINH ANH LUXURY',
      sellerTaxCode: '0316889900',
      sellerAddress: '128 Nguyễn Huệ, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
      hotlinePhone: '02839998888',
      billingEmail: 'ketoan@minhanhluxury.vn',
      defaultVatRatePct: 10,
      defaultSymbol: '1C26MAL',
      einvoiceProvider: 'MISA_MEINVOICE',
      misaApiUrl: 'https://api.meinvoice.vn',
      misaAppId: 'MISA-APP-01',
      misaUsername: 'ketoan@minhanhluxury.vn',
      misaPassword: 'MisaSecretPassword2026!',
      ...overrides.legal_einvoice,
    },
    payment_banking: {
      livePaymentEnabled: true,
      vietqrProvider: 'sepay',
      bankCode: 'VCB',
      bankBin: '970436',
      bankAccountNo: '0071001234567',
      bankAccountName: 'CONG TY MINH ANH LUXURY',
      sepayOrderPrefix: 'MINHANH',
      sepayAutoPollEnabled: true,
      sepayWebhookApiKey: 'SePay_Live_Webhook_Key_2026!',
      sepayApiToken: 'SePay_Live_Api_Token_2026!',
      payosClientId: 'payos-client-99',
      payosApiKey: 'payos-api-key-99',
      payosChecksumKey: 'payos-checksum-99',
      vnpayEnabled: true,
      vnpayTmnCode: 'MALUX001',
      vnpayHashSecret: 'VNPay_Live_Hash_Secret_2026!',
      vnpaySandbox: false,
      momoEnabled: true,
      momoPartnerCode: 'MOMOMALUX',
      momoAccessKey: 'MoMoAccess2026',
      momoSecretKey: 'MoMoSecret2026!',
      momoSandbox: false,
      ...overrides.payment_banking,
    },
    shipping_warehouse: {},
    omnichannel: {},
    email_oauth: {},
    generatedAt: new Date().toISOString(),
  });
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

describe('RuntimePaymentConfigSyncService & RuntimePaymentConfigController (:4007 0s Hot-Reload)', () => {
  let pgClient: AtelierDbClient;
  let tempRoot: string;
  let config: PaymentPromoConfig;
  let syncService: RuntimePaymentConfigSyncService;
  let controller: RuntimePaymentConfigController;
  let receiptsService: ReceiptsService;

  beforeAll(async () => {
    tempRoot = path.resolve(
      __dirname,
      `../../../../.project-data/tmp/pglite-pay-hotsync-${randomUUID().slice(0, 8)}`,
    );
    pgClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://localhost/payment_db_hotsync',
      dbName: 'payment_db_hotsync',
      dataDirRoot: tempRoot,
      forcePglite: true,
    });
    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
    await pgClient.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(pgClient);

    config = loadPaymentPromoConfig();
    config.nodeEnv = 'test';
    config.internalServiceSecret = 'HotSync_Internal_Secret_2026!';
    config.minio = {
      endpointUrl: 'http://127.0.0.1:9000',
      accessKey: 'atelier_minio',
      secretKey: 'Atelier_Minio2026!',
      documentsBucket: 'atelier-documents',
      localFallbackDir: path.join(tempRoot, 'atelier-documents'),
    };

    const db = wrapPaymentDb(pgClient);
    const storage = new DocumentStorageService(config);
    const orderTaxClient = new OrderTaxClientService(config);
    receiptsService = new ReceiptsService(config, db, storage, orderTaxClient);
    syncService = new RuntimePaymentConfigSyncService(config);
    controller = new RuntimePaymentConfigController(config, syncService);
  }, 60_000);

  afterAll(async () => {
    await pgClient.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('guards internal endpoints with constant-time x-internal-secret and skips onModuleInit fetch in test mode', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await syncService.onModuleInit();
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();

    expect(() =>
      controller.applyRuntimeConfig({ snapshot: buildFullSnapshot() }, {}),
    ).toThrow(/x-internal-secret/i);

    expect(() =>
      controller.applyRuntimeConfig(
        { snapshot: buildFullSnapshot() },
        { 'x-internal-secret': 'wrong-secret' },
      ),
    ).toThrow(/x-internal-secret/i);

    await expect(
      controller.probeRuntimeConfig(
        { group: AgencySettingGroup.PAYMENT_BANKING },
        { 'x-internal-secret': 'wrong-secret' },
      ),
    ).rejects.toThrow(/x-internal-secret/i);
  });

  it('probes VietQR & E-Invoice candidates without mutating live config on failure, and builds genuine EMVCo + VietQR quicklink preview', async () => {
    const originalBankBin = config.vietqr.bankBin;
    const originalLegalName = config.einvoice?.sellerLegalName;

    // 1. Failing probe (livePaymentEnabled with placeholder 0000000000 account) -> ok: false, live config untouched
    const badBankingProbe = await controller.probeRuntimeConfig(
      {
        group: AgencySettingGroup.PAYMENT_BANKING,
        candidatePayload: {
          livePaymentEnabled: true,
          bankCode: 'TCB',
          bankBin: '970407',
          bankAccountNo: '0000000000',
          bankAccountName: 'DAI LY THU NGHIEM',
        },
      },
      { 'x-internal-secret': config.internalServiceSecret },
    );
    expect(badBankingProbe.success).toBe(true);
    expect(badBankingProbe.data?.ok).toBe(false);
    expect(config.vietqr.bankBin).toBe(originalBankBin);

    // 2. Failing legal probe (invalid Vietnam MST) -> ok: false, live config untouched
    const badLegalProbe = await controller.probeRuntimeConfig(
      {
        group: AgencySettingGroup.LEGAL_EINVOICE,
        candidatePayload: {
          sellerLegalName: 'CÔNG TY SAI MST',
          sellerTaxCode: '12345',
        },
      },
      { 'x-internal-secret': config.internalServiceSecret },
    );
    expect(badLegalProbe.data?.ok).toBe(false);
    expect(badLegalProbe.data?.errorCode).toBe(ErrorCode.VALIDATION_ERROR);
    expect(config.einvoice?.sellerLegalName).toBe(originalLegalName);

    // 3. Valid VietQR preview probe -> returns VietQR quicklink + verified EMVCo CRC16 payload
    const validProbe = await controller.probeRuntimeConfig(
      {
        group: AgencySettingGroup.PAYMENT_BANKING,
        amountVnd: 25_000,
        candidatePayload: {
          livePaymentEnabled: true,
          bankCode: 'ACB',
          bankBin: '970416',
          bankAccountNo: '88996677',
          bankAccountName: 'CONG TY THOI TRANG ACB',
          sepayOrderPrefix: 'ACBVIP',
        },
      },
      { 'x-internal-secret': config.internalServiceSecret },
    );

    expect(validProbe.data?.ok).toBe(true);
    const preview = validProbe.data?.previewPayload ?? {};
    expect(preview.bankCode).toBe('ACB');
    expect(preview.bankBin).toBe('970416');
    expect(String(preview.bankName)).toContain('ACB');
    expect(preview.accountNo).toBe('88996677');
    expect(preview.accountName).toBe('CONG TY THOI TRANG ACB');
    expect(preview.amountVnd).toBe(25_000);
    expect(preview.transferContent).toBe('ACBVIP KT2026');
    expect(String(preview.qrImageUrl)).toContain(
      'https://img.vietqr.io/image/970416-88996677-compact2.png',
    );
    expect(verifyVietQrEmvCoCrc16(String(preview.qrPayload))).toBe(true);
    // Live config still untouched by probe!
    expect(config.vietqr.bankBin).toBe(originalBankBin);
  });

  it('mutates singleton PAYMENT_CONFIG_TOKEN in-place on apply and immediately updates Receipt PDFs & /bien-lai/[token] with 0s restart', async () => {
    const snapshot = buildFullSnapshot();
    const res = controller.applyRuntimeConfig(
      { snapshot },
      {
        'x-internal-secret': config.internalServiceSecret,
        'x-correlation-id': 'corr-hotsync-pay-1',
      },
    );

    expect(res.success).toBe(true);
    expect(res.data?.applied).toBe(true);
    expect(config.vietqr.bankBin).toBe('970436');
    expect(config.vietqr.accountNo).toBe('0071001234567');
    expect(config.sepay.bankCode).toBe('VCB');
    expect(config.sepay.bankName).toContain('Vietcombank');
    expect(config.sepay.orderPrefix).toBe('MINHANH');
    expect(config.sepay.isLiveConfigured).toBe(true);
    expect(config.payos.isLiveConfigured).toBe(true);
    expect(config.vnpay.isLiveConfigured).toBe(true);
    expect(config.vnpay.liveApiEnabled).toBe(true);
    expect(config.vnpay.paymentUrl).toBe('https://pay.vnpay.vn/vpcpay.html');
    expect(config.momo.isLiveConfigured).toBe(true);
    expect(config.momo.apiUrl).toBe('https://payment.momo.vn');

    expect(config.einvoice?.provider).toBe('MISA_MEINVOICE');
    expect(config.einvoice?.defaultSymbol).toBe('1C26MAL');
    expect(config.einvoice?.defaultVatRatePct).toBe(10);
    expect(config.einvoice?.sellerLegalName).toBe(
      'CÔNG TY TNHH THỜI TRANG MINH ANH LUXURY',
    );
    expect(config.einvoice?.sellerTaxCode).toBe('0316889900');
    expect(config.einvoice?.hotlinePhone).toBe('02839998888');
    expect(config.einvoice?.billingEmail).toBe('ketoan@minhanhluxury.vn');

    // Issue a new receipt immediately after 0s hot-reload -> reflects updated legal info in PDF & /bien-lai/[token]
    const receipt = await receiptsService.issueReceipt({
      orderId: randomUUID(),
      orderCode: 'ORD-HOTSYNC-001',
      receiptType: ReceiptType.PAYMENT,
      amountVnd: 2_200_000,
      paymentMethod: 'VIETQR',
      buyerName: 'Lê Thanh Hà',
      buyerPhone: '0909111222',
      buyerEmail: 'ha.le@example.com',
      items: [
        {
          skuCode: 'MAL-SILK-01',
          productName: 'Đầm Lụa Tơ Tằm Minh Anh',
          qty: 1,
          unitPriceVnd: 2_200_000,
          lineTotalVnd: 2_200_000,
        },
      ],
    });

    expect(receipt.vatRatePct).toBe(10);
    const verified = await receiptsService.verifyReceiptToken(receipt.publicVerifyToken);
    expect(verified.verification.sellerName).toBe(
      'CÔNG TY TNHH THỜI TRANG MINH ANH LUXURY',
    );
    expect(verified.verification.sellerTaxCode).toBe('0316889900');
    expect(verified.verification.sellerAddress).toContain('128 Nguyễn Huệ');

    const tokenPdf = await receiptsService.getReceiptPdfByToken(receipt.publicVerifyToken);
    const decodedPdfText = extractUnicodeTextFromPdfBuffer(tokenPdf.buffer);
    expect(decodedPdfText).toContain('CÔNG TY TNHH THỜI TRANG MINH ANH LUXURY');
    expect(decodedPdfText).toContain('0316889900');
    expect(decodedPdfText).toContain('128 Nguyễn Huệ');
    expect(decodedPdfText).toContain('02839998888');
    expect(decodedPdfText).toContain('ketoan@minhanhluxury.vn');

    // Turning off livePaymentEnabled, vnpayEnabled, momoEnabled cleanly drops gateways back to SANDBOX_LOCAL
    const disabledSnapshot = buildFullSnapshot({
      payment_banking: {
        livePaymentEnabled: false,
        vnpayEnabled: false,
        vnpaySandbox: true,
        momoEnabled: false,
        momoSandbox: true,
      },
    });
    controller.applyRuntimeConfig(
      disabledSnapshot,
      { 'x-internal-secret': config.internalServiceSecret },
    );
    expect(config.sepay.isLiveConfigured).toBe(false);
    expect(config.sepay.apiTokenConfigured).toBe(false);
    expect(config.payos.isLiveConfigured).toBe(false);
    expect(config.vnpay.isLiveConfigured).toBe(false);
    expect(config.vnpay.liveApiEnabled).toBe(false);
    expect(config.momo.isLiveConfigured).toBe(false);
  });
});
