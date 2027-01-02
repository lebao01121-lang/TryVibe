import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AffiliateChannelType,
  AffiliateCommissionStatus,
  BuyerVatType,
  CampaignStatus,
  CampaignType,
  EInvoiceKind,
  EInvoiceProvider,
  EInvoiceStatus,
  EVENT_NAMES,
  parseSupplierEinvoiceXml,
  parseTT78Xml,
  PaymentProvider,
  PaymentTransactionStatus,
  PromoStatus,
  PromoType,
  PromotionStackingGroup,
  ReceiptType,
  redactRestrictedFields,
  Role,
  validateTT78Xml,
  validateVietnamTaxCode,
} from '@atelier/contracts';
import {
  createIsolatedPgClient,
  createRedisClient,
  ensureOutboxAndProcessedEventsSchema,
  type AtelierDbClient,
  type AtelierDbExecutor,
  type AtelierRedisClient,
} from '@atelier/db-client';
import { BiPaymentSummaryService } from '../bi/bi-payment-summary.service';
import {
  FLASH_SALE_RELEASE_LUA,
  FLASH_SALE_RESERVE_LUA,
  PaymentRedisService,
} from '../cache/payment-redis.service';
import type { PaymentPromoConfig } from '../config/env';
import type { PaymentDbService } from '../db/payment-db.service';
import { seedDefaultFallbackHeroSlot } from '../../test/fixtures/seed';
import { DocumentStorageService } from '../documents/document-storage.service';
import { OrderTaxClientService } from '../documents/order-tax-client.service';
import { extractUnicodeTextFromPdfBuffer } from '../documents/tryvibe-receipt-pdf.builder';
import { AffiliateAttributionService } from '../marketing/affiliate-attribution.service';
import { CampaignsFlashSaleService } from '../marketing/campaigns-flash-sale.service';
import { HeroStageService } from '../marketing/hero-stage.service';
import {
  computeKolPitWithholding,
  KolEcosystemService,
} from '../marketing/kol-ecosystem.service';
import type { PaymentEventPublisherService } from '../messaging/payment-event-publisher.service';
import { PaymentMessagingLifecycleService } from '../messaging/payment-messaging.service';
import { MomoAdapter } from '../payments/adapters/momo.adapter';
import { PayOsAdapter } from '../payments/adapters/payos.adapter';
import { SePayAdapter } from '../payments/adapters/sepay.adapter';
import { VnpayAdapter } from '../payments/adapters/vnpay.adapter';
import { verifyVietQrEmvCoCrc16 } from '../payments/payment-helpers';
import { PaymentsService } from '../payments/payments.service';
import { PromotionsService } from '../promotions/promotions.service';
import { ReceiptsService } from '../receipts/receipts.service';
import { SandboxLocalEInvoiceAdapter } from './adapters/sandbox-local.adapter';
import {
  EInvoiceProviderRegistry,
  MisaMeInvoiceAdapter,
  ViettelSInvoiceAdapter,
  VnptInvoiceAdapter,
} from './adapters/tvan-production.adapters';
import { EInvoiceService } from './einvoice.service';

const LOYALTY_POINT_VALUE_VND = 1_000;
const LOYALTY_MAX_REDEEM_PCT = 0.2;

/**
 * Deterministic single-threaded in-memory Redis Lua VM backing `PaymentRedisService`.
 * Asserts the exact `FLASH_SALE_RESERVE_LUA` & `FLASH_SALE_RELEASE_LUA` scripts are passed
 * to `AtelierRedisClient.eval(...)` and executes their atomic semantics without external flakiness.
 */
class AtomicLuaRedisTestClient implements AtelierRedisClient {
  public readonly url = 'redis://in-memory-lua-test:6379';
  public readonly raw = {
    set: async (key: string, value: string, mode?: string) => {
      if (mode === 'NX' && this.hasLiveKey(key)) {
        return null;
      }
      this.store.set(key, { value, expiresAtMs: null });
      return 'OK';
    },
    incr: async (key: string) => {
      const next = Number(this.getLiveValue(key) ?? '0') + 1;
      const prev = this.store.get(key);
      this.store.set(key, { value: String(next), expiresAtMs: prev?.expiresAtMs ?? null });
      return next;
    },
    decr: async (key: string) => {
      const next = Number(this.getLiveValue(key) ?? '0') - 1;
      const prev = this.store.get(key);
      this.store.set(key, { value: String(next), expiresAtMs: prev?.expiresAtMs ?? null });
      return next;
    },
    scan: async (_cursor: string, _matchKw: string, pattern: string) => {
      const regex = new RegExp(
        '^' +
          pattern
            .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
            .replace(/\*/g, '.*') +
          '$',
      );
      const matched = Array.from(this.store.keys()).filter(
        (k) => this.hasLiveKey(k) && regex.test(k),
      );
      return ['0', matched] as [string, string[]];
    },
    del: async (...keys: string[]) => this.del(...keys),
  } as unknown as AtelierRedisClient['raw'];

  public reserveLuaEvalCalls = 0;
  public releaseLuaEvalCalls = 0;
  public quotaExhaustedLuaShortCircuits = 0;
  public userLimitLuaShortCircuits = 0;

  private readonly store = new Map<string, { value: string; expiresAtMs: number | null }>();

  private hasLiveKey(key: string): boolean {
    const entry = this.store.get(key);
    if (!entry) return false;
    if (entry.expiresAtMs !== null && Date.now() >= entry.expiresAtMs) {
      this.store.delete(key);
      return false;
    }
    return true;
  }

  private getLiveValue(key: string): string | null {
    return this.hasLiveKey(key) ? (this.store.get(key)?.value ?? null) : null;
  }

  async connect(): Promise<boolean> {
    return true;
  }

  isConnected(): boolean {
    return true;
  }

  async ping(): Promise<boolean> {
    return true;
  }

  async get(key: string): Promise<string | null> {
    return this.getLiveValue(key);
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    const expiresAtMs =
      typeof ttlSeconds === 'number' && ttlSeconds > 0
        ? Date.now() + Math.ceil(ttlSeconds) * 1000
        : null;
    this.store.set(key, { value, expiresAtMs });
  }

  async del(...keys: string[]): Promise<number> {
    let deleted = 0;
    for (const k of keys) {
      if (this.store.delete(k)) {
        deleted += 1;
      }
    }
    return deleted;
  }

  async delByPattern(pattern: string): Promise<number> {
    const [, keys] = await this.raw.scan('0', 'MATCH', pattern);
    return this.del(...keys);
  }

  async incr(key: string, ttlSeconds?: number): Promise<number> {
    const next = Number(this.getLiveValue(key) ?? '0') + 1;
    const prevExp = this.store.get(key)?.expiresAtMs ?? null;
    const expiresAtMs =
      next === 1 && typeof ttlSeconds === 'number' && ttlSeconds > 0
        ? Date.now() + Math.ceil(ttlSeconds) * 1000
        : prevExp;
    this.store.set(key, { value: String(next), expiresAtMs });
    return next;
  }

  async ttl(key: string): Promise<number> {
    if (!this.hasLiveKey(key)) return -2;
    const exp = this.store.get(key)?.expiresAtMs ?? null;
    if (exp === null) return -1;
    return Math.max(0, Math.ceil((exp - Date.now()) / 1000));
  }

  async eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown> {
    expect(numKeys).toBe(2);

    if (script === FLASH_SALE_RESERVE_LUA) {
      this.reserveLuaEvalCalls += 1;
      const soldKey = String(args[0]);
      const userKey = String(args[1]);
      const qty = Number(args[2]);
      const quota = Number(args[3]);
      const userLimit = Number(args[4]);
      const baseSold = Number(args[5]);
      const baseUser = Number(args[6]);
      const ttlSec = Number(args[7]);
      const expiresAtMs = Date.now() + ttlSec * 1000;

      if (!this.hasLiveKey(soldKey)) {
        this.store.set(soldKey, { value: String(baseSold), expiresAtMs });
      }
      if (!this.hasLiveKey(userKey)) {
        this.store.set(userKey, { value: String(baseUser), expiresAtMs });
      }

      const curSold = Number(this.getLiveValue(soldKey) ?? '0');
      const curUser = Number(this.getLiveValue(userKey) ?? '0');

      if (curSold + qty > quota) {
        this.quotaExhaustedLuaShortCircuits += 1;
        return [0, 'QUOTA_EXHAUSTED', curSold, curUser];
      }
      if (curUser + qty > userLimit) {
        this.userLimitLuaShortCircuits += 1;
        return [0, 'USER_LIMIT_EXCEEDED', curSold, curUser];
      }

      const nextSold = curSold + qty;
      const nextUser = curUser + qty;
      this.store.set(soldKey, { value: String(nextSold), expiresAtMs });
      this.store.set(userKey, { value: String(nextUser), expiresAtMs });
      return [1, 'OK', nextSold, nextUser];
    }

    if (script === FLASH_SALE_RELEASE_LUA) {
      this.releaseLuaEvalCalls += 1;
      const soldKey = String(args[0]);
      const userKey = String(args[1]);
      const qty = Number(args[2]);

      const curSold = Number(this.getLiveValue(soldKey) ?? '0');
      const curUser = Number(this.getLiveValue(userKey) ?? '0');
      const nextSold = Math.max(0, curSold - qty);
      const nextUser = Math.max(0, curUser - qty);

      if (this.hasLiveKey(soldKey)) {
        const exp = this.store.get(soldKey)?.expiresAtMs ?? null;
        this.store.set(soldKey, { value: String(nextSold), expiresAtMs: exp });
      }
      if (this.hasLiveKey(userKey)) {
        const exp = this.store.get(userKey)?.expiresAtMs ?? null;
        this.store.set(userKey, { value: String(nextUser), expiresAtMs: exp });
      }
      return [1, nextSold, nextUser];
    }

    throw new Error(`Unexpected Lua script passed to PaymentRedisService.eval`);
  }

  async quit(): Promise<void> {
    this.store.clear();
  }
}

function createWave2TestConfig(tmpDir: string): PaymentPromoConfig {
  return {
    serviceName: '@atelier/payment-promo',
    boundedContext: 'payment-promo',
    port: 4007,
    nodeEnv: 'test',
    corsAllowedOrigins: ['http://localhost:3000', 'http://localhost:3001'],
    internalServiceSecret: 'wave2-test-internal-secret',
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
      redisUrl: process.env.REDIS_URL?.trim() || 'redis://:Atelier_Redis2026!@127.0.0.1:6379',
      redisConfigured: false,
      rabbitmqUrl: 'amqp://localhost:5672',
      rabbitmqConfigured: false,
    },
    upstreams: {
      orderRmaServiceUrl: 'http://127.0.0.1:4006',
      inventoryServiceUrl: 'http://127.0.0.1:4004',
      catalogLookbookServiceUrl: 'http://127.0.0.1:4002',
      authCustomerServiceUrl: 'http://127.0.0.1:4001',
      notifyReviewServiceUrl: 'http://127.0.0.1:4008',
    },
    marketing: {
      previewHmacSecret: 'Wave2_Hero_Preview_Hmac_Secret_2026!',
      socialWebhookSecret: 'Wave2_Social_Webhook_Secret_2026!',
      metaPageId: '',
      metaPageAccessToken: '',
      ollamaBaseUrl: 'http://127.0.0.1:11434',
      ollamaModel: 'qwen3.5:4b',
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
      endpointUrl: 'http://127.0.0.1:19999',
      accessKey: 'atelier_minio',
      secretKey: 'Atelier_Minio2026!',
      documentsBucket: 'atelier-documents',
      localFallbackDir: path.join(tmpDir, 'atelier-documents'),
    },
    receipts: {
      hmacSecret: 'Wave2_Receipt_Hmac_Secret_2026!',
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

describe('Swarm Wave 2 — Concurrent Receipts/E-Invoices, PG Immutability, 0₫ Loyalty Variance, 100-Concurrent Redis Lua Flash Sale & Moving WAC Margin Guard + 4-Tier KOL', () => {
  let pgClient: AtelierDbClient;
  let tempRoot: string;
  let config: PaymentPromoConfig;
  let luaRedisClient: AtomicLuaRedisTestClient;
  let paymentRedisService: PaymentRedisService;
  let receiptsService: ReceiptsService;
  let einvoiceService: EInvoiceService;
  let providerRegistry: EInvoiceProviderRegistry;
  let paymentsService: PaymentsService;
  let messaging: PaymentMessagingLifecycleService;
  let campaignsService: CampaignsFlashSaleService;
  let promotionsService: PromotionsService;
  let affiliatesService: AffiliateAttributionService;
  let kolEcosystemService: KolEcosystemService;
  let heroStageService: HeroStageService;
  let biSummaryService: BiPaymentSummaryService;

  beforeAll(async () => {
    const tmpBase =
      process.env.TEMP?.trim() ||
      path.resolve(__dirname, '../../../../.project-data/tmp');
    fs.mkdirSync(tmpBase, { recursive: true });
    tempRoot = fs.mkdtempSync(path.join(tmpBase, 'wave2-fin-tax-growth-'));

    pgClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://localhost/payment_db_wave2_audit',
      dbName: `payment_db_wave2_${Date.now()}`,
      dataDirRoot: path.join(tempRoot, 'pgdata'),
      forcePglite: true,
    });

    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
    // Execute schema.sql TWICE to verify 100% idempotency of tables, indexes & immutability triggers
    await pgClient.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(pgClient);
    await pgClient.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(pgClient);
    await seedDefaultFallbackHeroSlot(pgClient);

    config = createWave2TestConfig(tempRoot);
    const db = wrapPaymentDb(pgClient);
    luaRedisClient = new AtomicLuaRedisTestClient();
    paymentRedisService = new PaymentRedisService(config, luaRedisClient);

    const storage = new DocumentStorageService(config);
    const orderTaxClient = new OrderTaxClientService(config);
    receiptsService = new ReceiptsService(config, db, storage, orderTaxClient);

    providerRegistry = new EInvoiceProviderRegistry(
      new SandboxLocalEInvoiceAdapter(),
      new MisaMeInvoiceAdapter(config),
      new VnptInvoiceAdapter(config),
      new ViettelSInvoiceAdapter(config),
    );
    einvoiceService = new EInvoiceService(config, db, storage, providerRegistry, orderTaxClient);

    campaignsService = new CampaignsFlashSaleService(db, paymentRedisService, config);
    promotionsService = new PromotionsService(db, paymentRedisService, config);
    affiliatesService = new AffiliateAttributionService(db, config);
    heroStageService = new HeroStageService(db, config);
    kolEcosystemService = new KolEcosystemService(
      db,
      affiliatesService,
      promotionsService,
      campaignsService,
      heroStageService,
      config,
    );
    biSummaryService = new BiPaymentSummaryService(db);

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
      affiliatesService,
    );
    messaging = new PaymentMessagingLifecycleService(
      config,
      db,
      paymentsService,
      affiliatesService,
    );
  }, 90_000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await messaging.shutdown();
    await paymentRedisService.onModuleDestroy();
    await pgClient.close();
    if (tempRoot && fs.existsSync(tempRoot)) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 90_000);

  it('1(a): simultaneous concurrent issuance of 40 BL-YYYY-XXXXXX receipts & 40 1C26TTR E-Invoices produces 0 duplicate numbers, TryVibe Fashion Store branding, HMAC-SHA256 QR, COD -> SUCCEEDED, and Form 04/SS-HĐĐT + RMA adjustment', async () => {
    // Verify all 4 T-VAN provider adapters are registered cleanly
    expect(providerRegistry.resolve(EInvoiceProvider.SANDBOX_LOCAL).isLiveConfigured).toBe(true);
    expect(providerRegistry.resolve(EInvoiceProvider.MISA_MEINVOICE).providerName).toBe(
      EInvoiceProvider.MISA_MEINVOICE,
    );
    expect(providerRegistry.resolve(EInvoiceProvider.VNPT_INVOICE).providerName).toBe(
      EInvoiceProvider.VNPT_INVOICE,
    );
    expect(providerRegistry.resolve(EInvoiceProvider.VIETTEL_SINVOICE).providerName).toBe(
      EInvoiceProvider.VIETTEL_SINVOICE,
    );
    expect(validateVietnamTaxCode('0109998888').valid).toBe(true);
    expect(validateVietnamTaxCode('0109998888-001').valid).toBe(true);

    // Fire 40 BL-2026-XXXXXX receipts AND 40 1C26TTR E-Invoices simultaneously in one Promise.all!
    const receiptPromises = Array.from({ length: 40 }, (_, idx) =>
      receiptsService.issueReceipt({
        orderId: randomUUID(),
        orderCode: `W2-RCPT-${String(idx + 1).padStart(3, '0')}`,
        receiptType: ReceiptType.PAYMENT,
        amountVnd: 1_550_000 + idx * 10_000,
        paymentMethod: 'VIETQR',
        paidAt: '2026-12-21T08:00:00.000Z',
        buyerName: `Khách Hàng Biên Lai ${idx + 1}`,
        buyerEmail: `rcpt${idx + 1}@tryvibe.vn`,
        buyerPhone: '0909111222',
        items: [
          {
            skuCode: `TV-RCPT-${idx + 1}`,
            productName: 'Áo Blazer Lụa TryVibe',
            qty: 1,
            unitPriceVnd: 1_550_000 + idx * 10_000,
            lineTotalVnd: 1_550_000 + idx * 10_000,
          },
        ],
      }),
    );

    const einvoicePromises = Array.from({ length: 40 }, (_, idx) => {
      const gross = 2_160_000 + idx * 15_000;
      const isCorp = idx % 2 === 0;
      return einvoiceService.issueForOrder({
        orderId: randomUUID(),
        orderCode: `W2-EINV-${String(idx + 1).padStart(3, '0')}`,
        vatRatePct: 8,
        paymentMethod: 'VIETQR',
        grandTotalVnd: gross,
        buyerVatInfo: isCorp
          ? {
              buyerType: BuyerVatType.CORPORATE,
              taxCode: `01088877${String(idx).padStart(2, '0')}`,
              companyName: `Công Ty TNHH Thời Trang Đối Tác ${idx + 1}`,
              fullName: `Đại Diện ${idx + 1}`,
              taxAddress: 'Quận Hoàn Kiếm, Hà Nội',
              invoiceEmail: `corp${idx + 1}@partner.vn`,
            }
          : {
              buyerType: BuyerVatType.PERSONAL,
              fullName: `Khách Lẻ HĐĐT ${idx + 1}`,
              taxAddress: 'Quận 1, TP. Hồ Chí Minh',
              invoiceEmail: `personal${idx + 1}@tryvibe.vn`,
            },
        items: [
          {
            skuCode: `TV-EINV-${idx + 1}`,
            itemName: 'Đầm Lụa Tơ Tằm Cao Cấp',
            qty: 1,
            unitPriceGrossVnd: gross,
          },
        ],
      });
    });

    const [issuedReceipts, issuedEinvoices] = await Promise.all([
      Promise.all(receiptPromises),
      Promise.all(einvoicePromises),
    ]);

    expect(issuedReceipts).toHaveLength(40);
    expect(issuedEinvoices).toHaveLength(40);

    // 0 duplicate BL-2026-XXXXXX numbers & exact gap-free 000001..000040
    const receiptNumbers = issuedReceipts.map((r) => r.receiptNumber).sort();
    expect(new Set(receiptNumbers).size).toBe(40);
    expect(receiptNumbers).toEqual(
      Array.from({ length: 40 }, (_, i) => `BL-2026-${String(i + 1).padStart(6, '0')}`),
    );

    // 0 duplicate 1C26TTR invoice numbers & exact gap-free 00000001..00000040
    const invoiceNumbers = issuedEinvoices
      .map((inv) => inv.invoiceNumber!)
      .sort((a, b) => Number(a) - Number(b));
    expect(new Set(invoiceNumbers).size).toBe(40);
    expect(invoiceNumbers).toEqual(
      Array.from({ length: 40 }, (_, i) => String(i + 1).padStart(8, '0')),
    );

    // Verify TryVibe Fashion Store branding, Unicode PDF, and HMAC-SHA256 QR verification
    const sampleReceipt = issuedReceipts[0]!;
    expect(sampleReceipt.snapshot?.brandDisplayName).toBe('TRYVIBE FASHION STORE');
    expect(sampleReceipt.snapshot?.sellerLegalName).toBe(
      'CÔNG TY TNHH THỜI TRANG TRYVIBE FASHION STORE',
    );
    const pdfBuf = (await receiptsService.getReceiptPdfByToken(sampleReceipt.publicVerifyToken))
      .buffer;
    const pdfText = extractUnicodeTextFromPdfBuffer(pdfBuf);
    expect(pdfText).toContain('TRYVIBE FASHION STORE');
    expect(pdfText).not.toContain('1C26TTR');

    const verified = await receiptsService.verifyReceiptToken(sampleReceipt.publicVerifyToken);
    expect(verified.verification.valid).toBe(true);
    expect(verified.verification.signatureVerified).toBe(true);
    const tampered =
      sampleReceipt.publicVerifyToken.slice(0, -1) +
      (sampleReceipt.publicVerifyToken.endsWith('a') ? 'b' : 'a');
    await expect(receiptsService.verifyReceiptToken(tampered)).rejects.toMatchObject({
      status: 400,
    });

    // Verify shared TT78 XML & Supplier XML parser on issued 1C26TTR E-Invoice
    const sampleEinvoice = issuedEinvoices[0]!;
    expect(sampleEinvoice.symbol).toBe('1C26TTR');
    expect(sampleEinvoice.status).toBe(EInvoiceStatus.CQT_SIGNED);
    const xmlDownload = await einvoiceService.getEInvoiceXml(sampleEinvoice.id);
    expect(validateTT78Xml(xmlDownload.xml).valid).toBe(true);
    const supplierParsed = parseSupplierEinvoiceXml(xmlDownload.xml);
    expect(supplierParsed.valid).toBe(true);
    expect(supplierParsed.sellerName).toBe('CÔNG TY TNHH THỜI TRANG TRYVIBE FASHION STORE');
    expect(supplierParsed.sellerTaxCode).toBe('0109998888');
    expect(supplierParsed.sellerTaxCodeValid).toBe(true);

    // Verify COD completion transitions PENDING -> SUCCEEDED and auto-issues COD_COLLECTED receipt
    const codOrderId = randomUUID();
    await paymentsService.createPaymentIntent(
      {
        orderId: codOrderId,
        orderCode: 'W2-COD-001',
        provider: PaymentProvider.COD,
        amountVnd: 1_890_000,
      },
      `w2-cod:${codOrderId}`,
    );
    const codPendingTxs = await paymentsService.getTransactionsByOrderCode('W2-COD-001');
    expect(codPendingTxs[0]?.status).toBe(PaymentTransactionStatus.PENDING);

    await messaging.consumeDomainEvent(
      EVENT_NAMES.ORDER_COD_COLLECTED,
      `order.cod_collected:${codOrderId}`,
      {
        orderId: codOrderId,
        orderCode: 'W2-COD-001',
        amountVnd: 1_890_000,
        carrier: 'GHN',
        collectedAt: '2026-12-21T09:00:00.000Z',
      },
      'corr-w2-cod',
    );
    const codTxs = await paymentsService.getTransactionsByOrderCode('W2-COD-001');
    expect(codTxs[0]?.status).toBe(PaymentTransactionStatus.SUCCEEDED);
    const codReceipts = await receiptsService.getReceiptsByOrderCode('W2-COD-001');
    expect(codReceipts).toHaveLength(1);
    expect(codReceipts[0]?.receiptType).toBe(ReceiptType.COD_COLLECTED);

    // Verify RMA refund adjustment (<TTHDLQuan>) + Form 04/SS-HĐĐT cancellation
    const rmaId = randomUUID();
    const rmaAdj = await einvoiceService.autoAdjustForRmaRefund({
      orderId: sampleEinvoice.orderId,
      orderCode: sampleEinvoice.orderCode,
      rmaId,
      refundAmountVnd: 540_000,
      isPartialRefund: true,
      reason: 'Điều chỉnh giảm hoàn trả 1 sản phẩm RMA',
    });
    expect(rmaAdj.adjusted).toBe(true);
    expect(rmaAdj.einvoice?.invoiceKind).toBe(EInvoiceKind.ADJUSTMENT_DECREASE);
    expect(rmaAdj.einvoice?.grandTotalVnd).toBe(-540_000);
    const adjXml = await einvoiceService.getEInvoiceXml(rmaAdj.einvoice!.id);
    expect(parseTT78Xml(adjXml.xml).relatedInvoiceRef?.invoiceNumber).toBe(
      sampleEinvoice.invoiceNumber,
    );

    const cancelled04ss = await einvoiceService.cancelEInvoice(
      issuedEinvoices[1]!.id,
      { reason: 'Hủy hóa đơn sai thông tin theo Mẫu 04/SS-HĐĐT' },
      { actorId: 'cfo@tryvibe.vn', actorRole: 'SUPER_ADMIN' },
    );
    expect(cancelled04ss.status).toBe(EInvoiceStatus.CANCELLED);
    expect(cancelled04ss.form04ssRef).toMatch(/^04SS-/);
  });

  it('1(b): PostgreSQL triggers trg_payment_receipts_immutable & trg_einvoices_immutable strictly block direct UPDATE/DELETE on issued documents', async () => {
    // Confirm both triggers exist in pg_trigger
    const triggersRes = await pgClient.query<{ tgname: string }>(
      `SELECT tgname FROM pg_trigger WHERE tgname IN (
         'trg_payment_receipts_immutable',
         'trg_einvoices_immutable',
         'trg_einvoice_items_immutable',
         'trg_einvoice_audit_logs_immutable'
       )`,
    );
    const triggerNames = new Set(triggersRes.rows.map((r) => r.tgname));
    expect(triggerNames.has('trg_payment_receipts_immutable')).toBe(true);
    expect(triggerNames.has('trg_einvoices_immutable')).toBe(true);
    expect(triggerNames.has('trg_einvoice_items_immutable')).toBe(true);
    expect(triggerNames.has('trg_einvoice_audit_logs_immutable')).toBe(true);

    const receiptRow = (
      await pgClient.query<{ id: string }>(`SELECT id FROM payment_receipts LIMIT 1`)
    ).rows[0]!;
    const einvoiceRow = (
      await pgClient.query<{ id: string }>(
        `SELECT id FROM einvoices WHERE status = 'CQT_SIGNED' LIMIT 1`,
      )
    ).rows[0]!;

    // Direct SQL UPDATE & DELETE on payment_receipts -> blocked by trg_payment_receipts_immutable
    await expect(
      pgClient.query(`UPDATE payment_receipts SET amount_vnd = 999 WHERE id = $1::uuid`, [
        receiptRow.id,
      ]),
    ).rejects.toThrow(/TAX_DOCUMENT_IMMUTABLE/i);
    await expect(
      pgClient.query(`DELETE FROM payment_receipts WHERE id = $1::uuid`, [receiptRow.id]),
    ).rejects.toThrow(/TAX_DOCUMENT_IMMUTABLE/i);

    // Direct SQL UPDATE & DELETE on finalized einvoices -> blocked by trg_einvoices_immutable
    await expect(
      pgClient.query(`UPDATE einvoices SET grand_total_vnd = 12345 WHERE id = $1::uuid`, [
        einvoiceRow.id,
      ]),
    ).rejects.toThrow(/TAX_DOCUMENT_IMMUTABLE/i);
    await expect(
      pgClient.query(`UPDATE einvoices SET cqt_code = 'TAMPERED' WHERE id = $1::uuid`, [
        einvoiceRow.id,
      ]),
    ).rejects.toThrow(/TAX_DOCUMENT_IMMUTABLE/i);
    await expect(
      pgClient.query(`DELETE FROM einvoices WHERE id = $1::uuid`, [einvoiceRow.id]),
    ).rejects.toThrow(/TAX_DOCUMENT_IMMUTABLE/i);

    // Direct SQL UPDATE & DELETE on einvoice_items -> blocked by trg_einvoice_items_immutable
    await expect(
      pgClient.query(
        `UPDATE einvoice_items SET loyalty_discount_allocated_vnd = 999 WHERE einvoice_id = $1::uuid`,
        [einvoiceRow.id],
      ),
    ).rejects.toThrow(/TAX_DOCUMENT_IMMUTABLE/i);
    await expect(
      pgClient.query(`DELETE FROM einvoice_items WHERE einvoice_id = $1::uuid`, [einvoiceRow.id]),
    ).rejects.toThrow(/TAX_DOCUMENT_IMMUTABLE/i);
  });

  it('1(c): Checkout with Loyalty points (1 pt = 1.000₫, max 20% cap) reconciles with 0₫ variance against Receipt & E-Invoice einvoice_items.loyalty_discount_allocated_vnd & totals', async () => {
    await promotionsService.createPromotion({
      code: 'W2_LOYALTY_PROD10',
      name: 'Ưu đãi 10% Sản Phẩm Phối Cùng Điểm Thưởng',
      promoType: PromoType.PERCENT,
      discountValue: 10,
      maxDiscountVnd: 500_000,
      stackingGroup: PromotionStackingGroup.PRODUCT,
      status: PromoStatus.ACTIVE,
    });
    await promotionsService.createPromotion({
      code: 'W2_LOYALTY_SHIP',
      name: 'Miễn Phí Giao Hàng GHN',
      promoType: PromoType.FREESHIP,
      discountValue: 35_000,
      maxDiscountVnd: 35_000,
      stackingGroup: PromotionStackingGroup.SHIPPING,
      status: PromoStatus.ACTIVE,
    });

    // Awkward 3-item multi-slot order to stress rounding residuals (subtotal = 3,333,000₫)
    const checkoutItems = [
      {
        skuId: 'sku-w2-top',
        skuCode: 'TV-W2-TOP-S',
        productName: 'Áo Sơ Mi Lụa Tơ Tằm Bảo Lộc',
        unitPriceVnd: 1_333_000,
        qty: 1,
        slot: 'TOP',
      },
      {
        skuId: 'sku-w2-btm',
        skuCode: 'TV-W2-BTM-M',
        productName: 'Quần Tây Ống Suông Wool Blend',
        unitPriceVnd: 1_190_000,
        qty: 1,
        slot: 'BOTTOM',
      },
      {
        skuId: 'sku-w2-acc',
        skuCode: 'TV-W2-ACC-OS',
        productName: 'Khăn Lụa Vuông In Thủ Công',
        unitPriceVnd: 810_000,
        qty: 1,
        slot: 'ACCESSORY',
      },
    ];
    const subtotalVnd = checkoutItems.reduce((s, i) => s + i.unitPriceVnd * i.qty, 0);
    expect(subtotalVnd).toBe(3_333_000);

    // Loyalty rule: 1 pt = 1.000₫, max 20% of order value -> floor(3,333,000 * 20% / 1,000) = 666 pts = 666,000₫
    const maxAllowedLoyaltyDiscountVnd = Math.floor(subtotalVnd * LOYALTY_MAX_REDEEM_PCT);
    const redeemedPoints = Math.floor(maxAllowedLoyaltyDiscountVnd / LOYALTY_POINT_VALUE_VND);
    const loyaltyDiscountVnd = redeemedPoints * LOYALTY_POINT_VALUE_VND;
    expect(redeemedPoints).toBe(666);
    expect(loyaltyDiscountVnd).toBe(666_000);
    expect(loyaltyDiscountVnd).toBeLessThanOrEqual(subtotalVnd * 0.2);

    const promoEval = await promotionsService.evaluatePromotion({
      voucherCode: 'W2_LOYALTY_PROD10',
      shippingPromoCode: 'W2_LOYALTY_SHIP',
      shippingMethod: 'GHN',
      items: checkoutItems,
      loyaltyPointsUsed: redeemedPoints,
      loyaltyDiscountVnd,
    });
    expect(promoEval.valid).toBe(true);
    expect(promoEval.comboDiscountPct).toBe(10); // 3 distinct slots -> 10%

    const totalDiscountVnd =
      promoEval.comboDiscountVnd + promoEval.voucherDiscountVnd + loyaltyDiscountVnd;
    const customerPaidVnd = subtotalVnd - totalDiscountVnd + promoEval.shippingFeeVnd;

    const orderId = randomUUID();
    const orderCode = 'W2-LOYALTY-0D-001';

    // 1. Issue BL-2026-XXXXXX Receipt -> 0₫ variance
    const receipt = await receiptsService.issueReceipt({
      orderId,
      orderCode,
      receiptType: ReceiptType.PAYMENT,
      amountVnd: customerPaidVnd,
      paymentMethod: PaymentProvider.VIETQR,
      paidAt: '2026-12-21T10:00:00.000Z',
      buyerName: 'Phạm Minh Châu',
      buyerEmail: 'chau.loyalty@tryvibe.vn',
      subtotalVnd,
      comboDiscountVnd: promoEval.comboDiscountVnd,
      voucherDiscountVnd: promoEval.voucherDiscountVnd,
      loyaltyPointsUsed: redeemedPoints,
      loyaltyDiscountVnd,
      shippingDiscountVnd: promoEval.shippingDiscountVnd,
      shippingFeeVnd: promoEval.shippingFeeVnd,
      items: checkoutItems.map((it, idx) => ({
        skuCode: it.skuCode,
        productName: it.productName,
        qty: it.qty,
        unitPriceVnd: it.unitPriceVnd,
        allocatedDiscountVnd: promoEval.allocatedItems[idx]!.allocatedDiscountVnd,
        lineTotalVnd: it.unitPriceVnd - promoEval.allocatedItems[idx]!.allocatedDiscountVnd,
      })),
    });
    expect(receipt.amountVnd).toBe(customerPaidVnd);
    expect(receipt.loyaltyDiscountVnd).toBe(loyaltyDiscountVnd);
    expect((receipt.subtotalBeforeVatVnd ?? 0) + (receipt.vatAmountVnd ?? 0)).toBe(customerPaidVnd);

    // 2. Issue 1C26TTR E-Invoice -> 0₫ variance across header, einvoice_items & TT78 XML
    const einvoice = await einvoiceService.issueForOrder({
      orderId,
      orderCode,
      vatRatePct: 8,
      paymentMethod: PaymentProvider.VIETQR,
      comboDiscountVnd: promoEval.comboDiscountVnd,
      voucherDiscountVnd: promoEval.voucherDiscountVnd,
      loyaltyDiscountVnd,
      shippingDiscountVnd: promoEval.shippingDiscountVnd,
      shippingFeeVnd: promoEval.shippingFeeVnd,
      grandTotalVnd: customerPaidVnd,
      buyerVatInfo: {
        buyerType: BuyerVatType.PERSONAL,
        fullName: 'Phạm Minh Châu',
        taxAddress: '88 Tràng Tiền, Hoàn Kiếm, Hà Nội',
        invoiceEmail: 'chau.loyalty@tryvibe.vn',
      },
      items: checkoutItems.map((it, idx) => ({
        skuCode: it.skuCode,
        itemName: it.productName,
        qty: it.qty,
        unitPriceVnd: it.unitPriceVnd,
        allocatedDiscountVnd: promoEval.allocatedItems[idx]!.allocatedDiscountVnd,
      })),
    });

    // Exact 0₫ header &Receipt reconciliation
    expect(einvoice.grandTotalVnd).toBe(customerPaidVnd);
    expect(einvoice.grandTotalVnd - receipt.amountVnd).toBe(0);
    expect(einvoice.subtotalBeforeVatVnd + einvoice.vatAmountVnd).toBe(customerPaidVnd);

    // Query persisted einvoice_items rows directly from PostgreSQL
    const dbItemsRes = await pgClient.query<{
      line_no: number;
      discount_allocated_vnd: string;
      voucher_discount_allocated_vnd: string;
      combo_discount_allocated_vnd: string;
      loyalty_discount_allocated_vnd: string;
      line_subtotal_before_vat_vnd: string;
      net_amount_before_vat_vnd: string;
      vat_amount_vnd: string;
      line_total_vnd: string;
    }>(
      `SELECT line_no,
              discount_allocated_vnd::text,
              voucher_discount_allocated_vnd::text,
              combo_discount_allocated_vnd::text,
              loyalty_discount_allocated_vnd::text,
              line_subtotal_before_vat_vnd::text,
              net_amount_before_vat_vnd::text,
              vat_amount_vnd::text,
              line_total_vnd::text
       FROM einvoice_items
       WHERE einvoice_id = $1::uuid
       ORDER BY line_no ASC`,
      [einvoice.id],
    );
    expect(dbItemsRes.rows).toHaveLength(3);

    let sumLineBeforeVat = 0;
    let sumLineVat = 0;
    let sumLineTotal = 0;
    let sumDiscountBeforeVat = 0;
    let sumLoyaltyBeforeVat = 0;

    for (const row of dbItemsRes.rows) {
      const disc = Number(row.discount_allocated_vnd);
      const voucher = Number(row.voucher_discount_allocated_vnd);
      const combo = Number(row.combo_discount_allocated_vnd);
      const loyalty = Number(row.loyalty_discount_allocated_vnd);
      const netBeforeVat = Number(row.net_amount_before_vat_vnd);
      const vat = Number(row.vat_amount_vnd);
      const lineTotal = Number(row.line_total_vnd);

      // 0₫ variance on 3-tier discount split & VAT line decomposition
      expect(voucher + combo + loyalty).toBe(disc);
      expect(loyalty).toBeGreaterThan(0);
      expect(netBeforeVat).toBe(Number(row.line_subtotal_before_vat_vnd));
      expect(netBeforeVat + vat).toBe(lineTotal);

      sumLineBeforeVat += netBeforeVat;
      sumLineVat += vat;
      sumLineTotal += lineTotal;
      sumDiscountBeforeVat += disc;
      sumLoyaltyBeforeVat += loyalty;
    }

    expect(sumLoyaltyBeforeVat).toBeGreaterThan(0);
    expect(sumDiscountBeforeVat).toBe(einvoice.discountTotalVnd);
    expect(sumLineBeforeVat + einvoice.shippingFeeBeforeVatVnd).toBe(einvoice.subtotalBeforeVatVnd);
    expect(sumLineVat).toBe(einvoice.vatAmountVnd);
    expect(sumLineTotal).toBe(customerPaidVnd);

    // TT78 XML also validates with 0₫ variance
    const xmlCheck = validateTT78Xml((await einvoiceService.getEInvoiceXml(einvoice.id)).xml);
    expect(xmlCheck.valid).toBe(true);
    expect(xmlCheck.parsed?.grandTotalVnd).toBe(customerPaidVnd);
  });

  it('2(a): 100 concurrent Flash Sale reservation requests against finite flash_quota via PaymentRedisService Redis Lua script result in 0 oversell', async () => {
    luaRedisClient.reserveLuaEvalCalls = 0;
    luaRedisClient.releaseLuaEvalCalls = 0;
    luaRedisClient.quotaExhaustedLuaShortCircuits = 0;
    luaRedisClient.userLimitLuaShortCircuits = 0;

    const now = Date.now();
    const startsAt = new Date(now - 60_000).toISOString();
    const endsAt = new Date(now + 2 * 3600 * 1000).toISOString();

    const skuId = 'sku-wave2-lua-silk-15';
    const flashSale = await campaignsService.createFlashSale({
      code: 'W2_REDIS_LUA_100',
      name: 'Flash Sale Polo Nam — 15 Suất Qua Redis Lua',
      startsAt,
      endsAt,
      items: [
        {
          productId: 'prod-wave2-lua-silk',
          skuId,
          skuCode: 'TV-LUA15-S',
          productName: 'Đầm Lụa Satin Giới Hạn 15 Chiếc',
          regularPriceVnd: 2_600_000,
          flashPriceVnd: 1_590_000,
          flashQuota: 15,
          perUserLimit: 1,
        },
      ],
    });

    // Fire 100 CONCURRENT reservation requests through PaymentRedisService Lua script + PGlite!
    const outcomes = await Promise.allSettled(
      Array.from({ length: 100 }, (_, idx) =>
        campaignsService.reserveFlashSale({
          flashSaleId: flashSale.id,
          skuId,
          qty: 1,
          userId: `lua-buyer-${idx + 1}`,
          orderId: randomUUID(),
        }),
      ),
    );

    const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
    const rejected = outcomes.filter((o) => o.status === 'rejected');

    expect(fulfilled).toHaveLength(15);
    expect(rejected).toHaveLength(85);

    // Prove the real FLASH_SALE_RESERVE_LUA script ran 100 times and short-circuited 85 requests at Redis!
    expect(luaRedisClient.reserveLuaEvalCalls).toBe(100);
    expect(luaRedisClient.quotaExhaustedLuaShortCircuits).toBe(85);

    const soldKey = `flashsale:${flashSale.id}:sku:${skuId}:sold`;
    expect(Number(await luaRedisClient.get(soldKey))).toBe(15);

    const dbItem = await pgClient.query<{ flash_sold: number; flash_quota: number }>(
      `SELECT flash_sold, flash_quota FROM flash_sale_items WHERE flash_sale_id = $1::uuid AND sku_id = $2`,
      [flashSale.id, skuId],
    );
    expect(Number(dbItem.rows[0]?.flash_sold)).toBe(15);
    expect(Number(dbItem.rows[0]?.flash_quota)).toBe(15);

    const dbReservations = await pgClient.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM flash_sale_reservations WHERE flash_sale_id = $1::uuid AND status = 'RESERVED'`,
      [flashSale.id],
    );
    expect(Number(dbReservations.rows[0]?.cnt)).toBe(15);

    // Release 1 order -> invokes FLASH_SALE_RELEASE_LUA and frees exactly 1 slot (14/15), allowing 1 new buyer (15/15)
    const firstReservedOrderRes = await pgClient.query<{ order_id: string }>(
      `SELECT order_id FROM flash_sale_reservations WHERE flash_sale_id = $1::uuid AND status = 'RESERVED' LIMIT 1`,
      [flashSale.id],
    );
    const releasedOrderId = firstReservedOrderRes.rows[0]!.order_id;
    const rel = await campaignsService.releaseFlashSale({ orderId: releasedOrderId });
    expect(rel.releasedCount).toBe(1);
    expect(luaRedisClient.releaseLuaEvalCalls).toBe(1);
    expect(Number(await luaRedisClient.get(soldKey))).toBe(14);

    const replacementReserve = await campaignsService.reserveFlashSale({
      flashSaleId: flashSale.id,
      skuId,
      qty: 1,
      userId: 'lua-buyer-101',
      orderId: randomUUID(),
    });
    expect('reserved' in replacementReserve && replacementReserve.reserved).toBe(true);
    expect(Number(await luaRedisClient.get(soldKey))).toBe(15);

    // Also prove per_user_limit = 1 blocks 10 concurrent requests from the SAME user via Redis Lua
    const sameUserSku = 'sku-wave2-same-user-lua';
    const sameUserFs = await campaignsService.createFlashSale({
      code: 'W2_REDIS_LUA_SAMEUSER',
      name: 'Flash Sale Chặn Spam Cùng User Qua Lua',
      startsAt,
      endsAt,
      items: [
        {
          productId: 'prod-same-user',
          skuId: sameUserSku,
          regularPriceVnd: 1_800_000,
          flashPriceVnd: 990_000,
          flashQuota: 10,
          perUserLimit: 1,
        },
      ],
    });
    const spamBurst = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        campaignsService.reserveFlashSale({
          flashSaleId: sameUserFs.id,
          skuId: sameUserSku,
          qty: 1,
          userId: 'same-user-burst',
          orderId: randomUUID(),
        }),
      ),
    );
    expect(spamBurst.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(spamBurst.filter((r) => r.status === 'rejected')).toHaveLength(9);
    expect(luaRedisClient.userLimitLuaShortCircuits).toBe(9);

    // Optional bonus check against live local Redis C Lua VM (:6379) when running under --tunnel / Docker
    const liveProbe = createRedisClient({
      url: config.infra.redisUrl,
      connectTimeoutMs: 250,
      maxRetriesPerRequest: 0,
    });
    try {
      const isLiveRedisUp = await liveProbe.ping();
      if (isLiveRedisUp) {
        const liveRedisService = new PaymentRedisService(config, liveProbe);
        const liveFsId = randomUUID();
        const liveSku = `live-lua-${randomUUID().slice(0, 8)}`;
        try {
          const live100 = await Promise.all(
            Array.from({ length: 100 }, (_, i) =>
              liveRedisService.tryReserveFlashSaleItemLua({
                flashSaleId: liveFsId,
                skuId: liveSku,
                userId: `live-u-${i + 1}`,
                qty: 1,
                flashQuota: 15,
                perUserLimit: 1,
                baselineSold: 0,
                baselineUserBought: 0,
                ttlSeconds: 120,
              }),
            ),
          );
          if (live100.every((r) => r.available)) {
            // Real Docker Redis C Lua VM active on :6379
            expect(live100.filter((r) => r.allowed)).toHaveLength(15);
            expect(
              live100.filter((r) => !r.allowed && r.reason === 'QUOTA_EXHAUSTED'),
            ).toHaveLength(85);
          } else {
            // Local dev harness lightweight RESP shim (PING=true, EVAL unsupported) degrades safely without throwing
            expect(live100.every((r) => !r.available && r.allowed)).toBe(true);
          }
        } finally {
          await liveRedisService.clearFlashSaleCounters(liveFsId);
        }
      }
    } finally {
      await liveProbe.quit();
    }
  });

  it('2(b) & 2(c): Moving WAC Margin Guard transitions voucher to PENDING_HITL_APPROVAL / MARGIN_GUARD_HITL_REQUIRED with 0 cost leak to CATALOG_AI_OPERATOR, and KOL 4-Tier enforces dual attribution, KOL_SEEDING 0₫ GMV exclusion, 14-day hold + CLAWBACK_RMA, and 10% PIT >= 2M + VietQR', async () => {
    // Mock services/inventory (:4004) GET /v1/inventory/valuations returning Moving WAC = 1,280,000₫
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/v1/inventory/valuations')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              items: [
                {
                  skuId: '99000000-0000-4000-8000-000000000099',
                  skuCode: 'TV-SILK-AODAI-M',
                  onHandQty: 24,
                  weightedAvgCostVnd: 1_280_000,
                  totalInventoryValueVnd: 30_720_000,
                  updatedAt: '2026-12-21T06:00:00.000Z',
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    // CATALOG_AI_OPERATOR creates a 30% voucher without knowing WAC (only retail sampleUnitPriceVnd = 2,000,000₫)
    // Net after 30% = 1,400,000₫; Gross margin vs Moving WAC 1,280,000₫ = 8.57% < minMarginGuardPct 20%
    const hitlVoucher = await promotionsService.createPromotion({
      code: 'W2_MARGIN_GUARD_30',
      name: 'Ưu Đãi 30% Áo Blazer Nam Cao Cấp',
      promoType: PromoType.PERCENT,
      discountValue: 30,
      minMarginGuardPct: 20,
      targetSkuCodes: ['TV-SILK-AODAI-M'],
      sampleUnitPriceVnd: 2_000_000,
      status: PromoStatus.ACTIVE,
    });

    expect(hitlVoucher.status).toBe(PromoStatus.PENDING_HITL_APPROVAL);
    expect(hitlVoucher.marginGuardPassed).toBe(false);
    expect(hitlVoucher.marginGuard?.code).toBe('MARGIN_GUARD_HITL_REQUIRED');
    expect(hitlVoucher.code_guard).toBe('MARGIN_GUARD_HITL_REQUIRED');

    // Verify ZERO cost/Moving WAC leakage on both raw response and Layer-5 redacted CATALOG_AI_OPERATOR view!
    const operatorPayload = redactRestrictedFields(hitlVoucher, Role.CATALOG_AI_OPERATOR);
    for (const candidate of [hitlVoucher, operatorPayload]) {
      const json = JSON.stringify(candidate).replace(
        /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g,
        '',
      );
      expect(json).not.toContain('1280000');
      expect(json).not.toContain('30720000');
      expect(json).not.toContain('8.57');
      expect(json.toLowerCase()).not.toContain('weightedavgcost');
      expect(json.toLowerCase()).not.toContain('unitcost');
      expect(json.toLowerCase()).not.toContain('wac');
      expect(json.toLowerCase()).not.toContain('cogs');
    }

    // CATALOG_AI_OPERATOR cannot approve HITL (403); SUPER_ADMIN approves -> ACTIVE
    await expect(
      promotionsService.approveHitlPromotion(
        hitlVoucher.id,
        { approvalAuditLogId: 'audit-op-blocked' },
        'operator@tryvibe.vn',
        'CATALOG_AI_OPERATOR',
      ),
    ).rejects.toMatchObject({ status: 403 });

    const superApproved = await promotionsService.approveHitlPromotion(
      hitlVoucher.id,
      { approvalAuditLogId: 'audit-w2-super-001' },
      'founder@tryvibe.vn',
      'SUPER_ADMIN',
    );
    expect(superApproved.status).toBe(PromoStatus.ACTIVE);
    expect(superApproved.approvalAuditLogId).toBe('audit-w2-super-001');

    // ------------------------------------------------------------------------
    // 2(c): KOL 4-Tier Ecosystem Verification
    // ------------------------------------------------------------------------
    const campaign = await campaignsService.createCampaign({
      slug: 'wave2-kol-4tier-2026',
      name: 'Chiến Dịch KOL 4-Tier Wave 2',
      campaignType: CampaignType.KOL_COLLAB,
      status: CampaignStatus.ACTIVE,
      startsAt: new Date(Date.now() - 3600_000).toISOString(),
      endsAt: new Date(Date.now() + 14 * 24 * 3600_000).toISOString(),
    });

    const ambassador = await affiliatesService.createAffiliate({
      code: 'AMB_KHANHVY',
      displayName: 'Khánh Vy Ambassador',
      userId: 'user-amb-khanhvy',
      email: 'khanhvy@kol.tryvibe.vn',
      channelType: AffiliateChannelType.TIKTOK,
      tierLevel: 'AMBASSADOR',
      fixedCastingFeeVnd: 1_200_000,
      commissionRateBps: 1000, // 10%
      commissionTiersJsonb: [
        { minRevenueVnd: 0, rateBps: 1000, kpiBonusVnd: 0, label: 'Tier 1 (10%)' },
        { minRevenueVnd: 8_000_000, rateBps: 1500, kpiBonusVnd: 400_000, label: 'Tier 2 (15% + 400K)' },
      ],
      bankBin: '970422',
      bankName: 'MB Bank',
      bankAccountNo: '0868999888',
      bankAccountHolder: 'TRAN KHANH VY',
      pitWithholdingEnabled: true,
    });
    expect(ambassador.tierLevel).toBe('AMBASSADOR');

    // Tier 1: Dual attribution (?ref=AMB_KHANHVY + personal voucher KHANHVY10)
    const assigned = await kolEcosystemService.assignKolToCampaign(ambassador.id, {
      campaignId: campaign.id,
      voucherCode: 'KHANHVY10',
      discountType: 'PERCENT',
      discountValue: 10,
      castingFeeVnd: 1_200_000,
    });
    expect(assigned.assignment.trackingUrl).toContain('ref=AMB_KHANHVY');
    const byVoucher = await promotionsService.resolveAffiliateByVoucherCode('KHANHVY10');
    expect(byVoucher.found).toBe(true);
    expect(byVoucher.affiliateCode).toBe('AMB_KHANHVY');

    // Tier 2: KOL_SEEDING 0₫ shipment excluded from GMV & cost-redacted for CATALOG_AI_OPERATOR
    const gmvBeforeSeeding = (await biSummaryService.getPaymentEInvoiceSummary()).totalChargedVnd;
    const seeding = await kolEcosystemService.createSeedingShipment(
      {
        affiliateId: ambassador.id,
        campaignId: campaign.id,
        items: [{ skuId: 'sku-seed-01', productName: 'Áo Sơ Mi Nam Mẫu', qty: 1, unitCostVnd: 750_000 }],
        shippingAddress: '88 Đồng Khởi, Quận 1, TP.HCM',
        seedingCogsVnd: 750_000,
        skipOrderRmaCall: true,
      },
      'mkt@tryvibe.vn',
      'CATALOG_AI_OPERATOR',
      true,
    );
    expect(seeding.orderChannel).toBe('KOL_SEEDING');
    expect(seeding.costRedacted).toBe(true);
    expect(seeding.seedingCogsVnd).toBeNull();
    expect(JSON.stringify(seeding)).not.toContain('750000');

    // Attempt to record commission on KOL_SEEDING order -> explicitly blocked from GMV/commission!
    const seedingCommAttempt = await affiliatesService.recordOrderCommission({
      orderId: randomUUID(),
      orderCode: seeding.orderCode ?? 'SEED-20261221-001',
      orderChannel: 'KOL_SEEDING',
      affiliateCode: 'AMB_KHANHVY',
      campaignId: campaign.id,
      netOrderBasisVnd: 0,
    });
    expect(seedingCommAttempt.recorded).toBe(false);
    expect(seedingCommAttempt.blocked).toBe(true);
    expect(seedingCommAttempt.reason).toBe('KOL_SEEDING_EXCLUDED_FROM_GMV');

    const gmvAfterSeeding = (await biSummaryService.getPaymentEInvoiceSummary()).totalChargedVnd;
    expect(gmvAfterSeeding).toBe(gmvBeforeSeeding); // 0₫ added to GMV!

    const roasWithOnlySeeding = await kolEcosystemService.getCampaignTrueNetRoas(campaign.id, {
      actorRole: 'SUPER_ADMIN',
      includeCostDetails: true,
    });
    expect(roasWithOnlySeeding.netCollectedRevenueVnd).toBe(0); // Seeding 0₫ excluded from campaign GMV!
    expect(roasWithOnlySeeding.seedingCogsVnd).toBe(750_000);

    // Tier 3: Progressive commission + 14-day hold + CLAWBACK_RMA
    const kolOrder1 = randomUUID();
    const c1 = await affiliatesService.recordOrderCommission({
      orderId: kolOrder1,
      orderCode: 'W2-KOL-ORD1',
      affiliateCode: 'AMB_KHANHVY',
      campaignId: campaign.id,
      attributionSource: 'REF_LINK',
      customerId: 'cust-w2-1',
      netOrderBasisVnd: 5_000_000, // 10% -> 500,000₫
    });
    expect(c1.commission?.commissionVnd).toBe(500_000);

    const kolOrder2 = randomUUID();
    const c2 = await affiliatesService.recordOrderCommission({
      orderId: kolOrder2,
      orderCode: 'W2-KOL-ORD2',
      affiliateCode: 'AMB_KHANHVY',
      campaignId: campaign.id,
      attributionSource: 'VOUCHER',
      customerId: 'cust-w2-2',
      netOrderBasisVnd: 6_000_000, // cumulative 11M >= 8M -> Tier 2 (15%) = 900,000₫
    });
    expect(c2.commission?.commissionVnd).toBe(900_000);

    // Deliver both on Oct 1 -> Day 13 stays PENDING -> Day 15 unlocks to APPROVED
    await affiliatesService.markOrderDelivered({
      orderId: kolOrder1,
      deliveredAt: '2026-10-01T08:00:00.000Z',
    });
    await affiliatesService.markOrderDelivered({
      orderId: kolOrder2,
      deliveredAt: '2026-10-01T08:00:00.000Z',
    });
    const day13 = await affiliatesService.unlockMaturedCommissions('2026-10-14T07:59:59.000Z');
    expect(day13.commissionIds).not.toContain(c1.commission!.id);

    // Partial RMA on kolOrder1 (2,000,000₫ refunded before payout) -> CLAWBACK_RMA (remaining 3M * 10% = 300,000₫, clawback = 200,000₫)
    const rmaClaw = await affiliatesService.clawbackForRmaRefund({
      orderId: kolOrder1,
      rmaId: randomUUID(),
      refundAmountVnd: 2_000_000,
      isFullRefund: false,
      reason: 'Khách trả 1 sản phẩm RMA',
    });
    expect(rmaClaw.commission?.status).toBe(AffiliateCommissionStatus.CLAWBACK_RMA);
    expect(rmaClaw.commission?.clawbackVnd).toBe(200_000);
    expect(rmaClaw.commission?.commissionVnd).toBe(300_000);

    const day15 = await affiliatesService.unlockMaturedCommissions('2026-10-15T09:00:00.000Z');
    expect(day15.commissionIds).toContain(c2.commission!.id);

    // Tier 4: 10% PIT deduction >= 2.000.000₫ + VietQR EMVCo CRC16
    expect(
      computeKolPitWithholding({ grossPayoutVnd: 1_999_999, pitWithholdingEnabled: true })
        .pitTaxWithheldVnd,
    ).toBe(0);
    expect(
      computeKolPitWithholding({ grossPayoutVnd: 2_000_000, pitWithholdingEnabled: true })
        .pitTaxWithheldVnd,
    ).toBe(200_000);

    const settlement = await kolEcosystemService.createSettlement(
      {
        affiliateId: ambassador.id,
        campaignId: campaign.id,
        autoCalculateKpiBonus: true,
      },
      'finance@tryvibe.vn',
    );
    // Approved commission (c2 = 900,000; c1 is CLAWBACK_RMA so settled APPROVED revenue = 6M < 8M KPI threshold -> kpiBonusVnd = 0)
    // Gross = 900,000 + casting (1,200,000) + KPI (0) = 2,100,000₫ >= 2,000,000₫ -> 10% PIT = 210,000₫ -> net = 1,890,000₫
    expect(settlement.kpiBonusVnd).toBe(0);
    expect(settlement.grossPayoutVnd).toBe(2_100_000);
    expect(settlement.pitWithholdingApplied).toBe(true);
    expect(settlement.pitTaxWithheldVnd).toBe(210_000);
    expect(settlement.netPayoutVnd).toBe(1_890_000);
    expect(settlement.vietQrPayload).toBeTruthy();
    expect(verifyVietQrEmvCoCrc16(settlement.vietQrPayload!)).toBe(true);
    expect(settlement.vietQrImageUrl).toContain('amount=1890000');
  });
});
