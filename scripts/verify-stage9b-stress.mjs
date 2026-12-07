#!/usr/bin/env node
/**
 * TryVibe Stage 9B (P2) — Combined High-Concurrency Stress & Recovery Verification Suite
 *
 * Usage:
 *   pnpm exec tsx scripts/verify-stage9b-stress.mjs [--json] [--keep-tmp] [--live]
 *   node scripts/verify-stage9b-stress.mjs [--json] [--keep-tmp] [--live]
 *
 * Hard Invariants:
 *   - 0 bytes written to C: drive — all PGlite data & artifacts stay strictly inside
 *     `<repo>/.project-data/tmp/stage9b-stress/` and `<repo>/.project-data/tmp/stage9b-qa/`.
 *   - NEVER reads, modifies, or corrupts `.local-pgdata` or `.local-minio`.
 *   - Executes ALL 3 Mandatory Stage 9B Stress Bursts against real service modules & PGlite:
 *       Burst 1 — Flash Sale 100 Concurrent Requests (`flash_quota = 15` -> exact 15 sold, 85 rejected, 0% oversell)
 *       Burst 2 — 50 Concurrent E-Invoice Issuances on `1C26TTR` (exact contiguous `00000001..00000050`,
 *                 0 duplicates, 0 gaps, 50/50 valid TT 78 XML, 0₫ VAT variance)
 *       Burst 3 — Outbox Burst Recovery (100 events + simulated transient broker outage + `FOR UPDATE SKIP LOCKED`
 *                 + idempotent `processed_events` consumer -> 100/100 delivered, 0 lost, 0 duplicate side-effects)
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const PROJECT_TMP_ROOT = path.join(ROOT_DIR, '.project-data', 'tmp');
const STRESS_TMP_ROOT = path.join(PROJECT_TMP_ROOT, 'stage9b-stress');
const QA_OUT_DIR = path.join(PROJECT_TMP_ROOT, 'stage9b-qa');

// Enforce D:-drive temp isolation inside process environment as defense-in-depth
fs.mkdirSync(PROJECT_TMP_ROOT, { recursive: true });
fs.mkdirSync(STRESS_TMP_ROOT, { recursive: true });
fs.mkdirSync(QA_OUT_DIR, { recursive: true });
process.env.TEMP = PROJECT_TMP_ROOT;
process.env.TMP = PROJECT_TMP_ROOT;

const JSON_ONLY = process.argv.includes('--json');
const KEEP_TMP = process.argv.includes('--keep-tmp');
const INCLUDE_LIVE = process.argv.includes('--live');

const paymentPkgPath = path.join(ROOT_DIR, 'services', 'payment-promo', 'package.json');
const paymentRequire = createRequire(paymentPkgPath);

// Ensure reflect-metadata is loaded before loading NestJS service classes
paymentRequire('reflect-metadata');

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function summarizeLatencies(latenciesMs) {
  if (!latenciesMs.length) {
    return { min: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  }
  const sorted = [...latenciesMs].sort((a, b) => a - b);
  return {
    min: Number(sorted[0].toFixed(2)),
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: Number(sorted[sorted.length - 1].toFixed(2)),
  };
}

/**
 * Loads a module from `services/payment-promo`: prefers compiled `dist/*.js` via
 * `paymentRequire`, and falls back to `src/*.ts` via dynamic ESM import (when run via `tsx`).
 */
async function loadPaymentModule(relNoExt) {
  const distPath = path.join(ROOT_DIR, 'services', 'payment-promo', 'dist', `${relNoExt}.js`);
  if (fs.existsSync(distPath)) {
    return paymentRequire(distPath);
  }
  const srcPath = path.join(ROOT_DIR, 'services', 'payment-promo', 'src', `${relNoExt}.ts`);
  assert.ok(fs.existsSync(srcPath), `Missing payment-promo module at ${distPath} or ${srcPath}`);
  return import(pathToFileURL(srcPath).href);
}

function createIsolatedPaymentConfig(runTmpDir) {
  return {
    serviceName: '@atelier/payment-promo',
    boundedContext: 'payment-promo',
    port: 4007,
    nodeEnv: 'test',
    corsAllowedOrigins: ['http://localhost:3000'],
    internalServiceSecret: 'stage9b-stress-internal',
    storefrontPublicUrl: 'http://localhost:3000',
    bffPublicUrl: 'http://localhost:4000',
    database: {
      envVar: 'PAYMENT_DATABASE_URL',
      url: 'postgresql://127.0.0.1:59999/payment_db_stage9b_stress',
      configured: false,
      targetDatabase: 'payment_db_stage9b_stress',
      host: '127.0.0.1',
      port: 5432,
    },
    infra: {
      redisUrl: 'redis://127.0.0.1:6379',
      redisConfigured: false,
      rabbitmqUrl: 'amqp://127.0.0.1:5672',
      rabbitmqConfigured: false,
    },
    upstreams: {
      orderRmaServiceUrl: 'http://127.0.0.1:4006',
    },
    webhookSecrets: {
      VIETQR: 'vietqr-stress-secret',
      VNPAY: 'vnpay-stress-secret',
      MOMO: 'momo-stress-secret',
    },
    vietqrProvider: 'sepay',
    vietqr: {
      bankBin: '970422',
      accountNo: '0000000000',
      accountName: 'TRYVIBE ATELIER',
    },
    sepay: {
      bankCode: 'MB',
      bankBin: '970422',
      bankName: 'MB Bank',
      accountNo: '0000000000',
      accountName: 'TRYVIBE ATELIER',
      orderPrefix: 'TRYVIBE',
      qrTemplate: 'compact2',
      webhookApiKey: 'sepay-stress-key',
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
      checksumKey: 'payos-stress-check',
      baseUrl: 'https://api-merchant.payos.vn',
      isLiveConfigured: false,
    },
    vnpay: {
      tmnCode: 'ATELIER01',
      hashSecret: 'VNPAY_STRESS_SECRET',
      paymentUrl: 'https://sandbox.vnpayment.vn/paymentv2/vpcpay.html',
      apiUrl: 'https://sandbox.vnpayment.vn/merchant_webapi/api/transaction',
      returnUrl: 'http://localhost:3000/thanh-toan/ket-qua',
      isLiveConfigured: false,
      liveApiEnabled: false,
    },
    momo: {
      partnerCode: 'MOMO_STRESS',
      accessKey: 'MOMO_ACCESS',
      secretKey: 'MOMO_SECRET',
      apiUrl: 'https://test-payment.momo.vn/v2/gateway/api',
      redirectUrl: 'http://localhost:3000/thanh-toan/ket-qua',
      ipnUrl: 'http://localhost:4000/bff/v1/payments/momo/ipn',
      isLiveConfigured: false,
    },
    minio: {
      endpointUrl: 'http://127.0.0.1:19999',
      accessKey: 'stress',
      secretKey: 'stress',
      documentsBucket: 'atelier-documents',
      localFallbackDir: path.join(runTmpDir, 'docs'),
    },
    receipts: {
      hmacSecret: 'Stage9B_Stress_Receipt_Hmac_Secret_2026!',
    },
    einvoice: {
      provider: 'SANDBOX_LOCAL',
      defaultVatRatePct: 8,
      defaultSymbol: '1C26TTR',
      sellerTaxCode: '0109998888',
      sellerLegalName: 'CÔNG TY TNHH THỜI TRANG TRYVIBE ATELIER',
      sellerAddress: 'Số 88 Phố Tràng Tiền, Phường Tràng Tiền, Quận Hoàn Kiếm, Thành phố Hà Nội',
      sellerBankAccount: '088820269999 - MB Bank',
      misa: { apiUrl: '', appId: '', taxCode: '', username: '', password: '' },
      vnpt: { apiUrl: '', account: '', acPass: '', username: '', password: '' },
      viettel: { apiUrl: '', username: '', password: '', supplierTaxCode: '' },
    },
  };
}

function createOfflineRedisStub() {
  return {
    tryAcquireFlashCounter: async (_code, _limit, baseline) => ({
      available: false,
      allowed: true,
      count: baseline,
    }),
    releaseFlashCounter: async () => undefined,
    clearPromotionCaches: async () => 0,
    tryReserveFlashSaleItemLua: async (params) => ({
      available: false,
      allowed: true,
      reason: 'REDIS_UNAVAILABLE',
      soldCount: params?.baselineSold ?? 0,
      userBoughtCount: params?.baselineUserBought ?? 0,
    }),
    releaseFlashSaleItemLua: async () => undefined,
    clearFlashSaleCounters: async () => 0,
  };
}

function wrapDbService(dbClient) {
  return {
    isReady: () => true,
    query: (sql, params) => dbClient.query(sql, params),
    exec: (sql) => dbClient.exec(sql),
    transaction: (fn) => dbClient.transaction(fn),
  };
}

// =============================================================================
// BURST 1: Flash Sale 100 Concurrent Requests (flash_quota = 15, 0% oversell)
// =============================================================================
async function runBurst1FlashSale({ dbClient, dbService, config, contracts, CampaignsFlashSaleService }) {
  const tBurstStart = performance.now();
  const flashQuota = 15;
  const concurrency = 100;
  const redisStub = createOfflineRedisStub();
  const campaignsService = new CampaignsFlashSaleService(dbService, redisStub, config);

  const now = Date.now();
  const startsAt = new Date(now - 60_000).toISOString();
  const endsAt = new Date(now + 60 * 60 * 1000).toISOString();

  const campaign = await campaignsService.createCampaign({
    slug: `stage9b-flash-stress-${crypto.randomUUID().slice(0, 6)}`,
    name: 'Stage 9B Stress Flash Sale Drop',
    campaignType: contracts.CampaignType.FLASH_SALE,
    status: contracts.CampaignStatus.ACTIVE,
    targetCategorySlugs: ['dam-lua', 'ao-blazer'],
    budgetVnd: 180_000_000,
    expectedDemandUpliftPct: 60,
    demandNotes: 'Ưu tiên chuẩn bị vải lụa tơ tằm và rập size M trước 14 ngày.',
    startsAt,
    endsAt,
  });

  // Verify Partner Demand Signal leaks ZERO budget/cost/margin keys
  const partnerSignals = await campaignsService.listPartnerDemandSignals();
  const signalText = JSON.stringify(partnerSignals);
  assert.ok(!signalText.includes('budgetVnd'), 'Partner demand signals leaked budgetVnd');
  assert.ok(!signalText.includes('180000000'), 'Partner demand signals leaked raw budget amount');
  assert.ok(!signalText.includes('spentVnd'), 'Partner demand signals leaked spentVnd');

  const skuId = `sku-s9b-flash-${crypto.randomUUID().slice(0, 8)}`;
  const flashSale = await campaignsService.createFlashSale({
    campaignId: campaign.id,
    code: `FS_S9B_${crypto.randomUUID().slice(0, 6).toUpperCase()}`,
    name: 'Flash Sale Stress Quota 15 vs 100 Concurrent',
    startsAt,
    endsAt,
    items: [
      {
        productId: 'prod-s9b-silk-dress',
        skuId,
        skuCode: 'TV-S9B-SILK-M',
        productName: 'Đầm Lụa Tơ Tằm Atelier Limited',
        regularPriceVnd: 2_890_000,
        flashPriceVnd: 1_590_000,
        flashQuota,
        perUserLimit: 1,
      },
    ],
  });

  // Confirm flash_sale.activated outbox row exists
  const outboxCheck = await dbClient.query(
    `SELECT event_type FROM outbox_events WHERE aggregate_id = $1`,
    [flashSale.id],
  );
  assert.ok(
    outboxCheck.rows.some((r) => r.event_type === contracts.EVENT_NAMES.FLASH_SALE_ACTIVATED),
    'Missing flash_sale.activated outbox event',
  );

  // Fire 100 simultaneous reserveFlashSale calls via Promise.allSettled
  const latencies = [];
  const tRaceStart = performance.now();
  const attempts = Array.from({ length: concurrency }, (_, idx) => {
    const reqStart = performance.now();
    return campaignsService
      .reserveFlashSale({
        flashSaleId: flashSale.id,
        skuId,
        qty: 1,
        userId: `stress-buyer-${String(idx + 1).padStart(3, '0')}`,
        orderId: crypto.randomUUID(),
      })
      .then((res) => {
        latencies.push(performance.now() - reqStart);
        return { ok: true, res };
      })
      .catch((err) => {
        latencies.push(performance.now() - reqStart);
        const status = Number(err?.status ?? err?.getStatus?.() ?? 500);
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, status, msg };
      });
  });

  const results = await Promise.all(attempts);
  const raceWallMs = Number((performance.now() - tRaceStart).toFixed(1));

  const succeeded = results.filter((r) => r.ok);
  const rejected = results.filter((r) => !r.ok);
  const unexpectedErrors = rejected.filter((r) => r.status >= 500 || /deadlock|40P01/i.test(r.msg));

  const dbItem = await dbClient.query(
    `SELECT flash_sold, flash_quota FROM flash_sale_items WHERE flash_sale_id = $1::uuid AND sku_id = $2`,
    [flashSale.id, skuId],
  );
  const flashSold = Number(dbItem.rows[0]?.flash_sold ?? -1);
  const dbQuota = Number(dbItem.rows[0]?.flash_quota ?? -1);

  const dbReservations = await dbClient.query(
    `SELECT COUNT(*)::int AS cnt FROM flash_sale_reservations WHERE flash_sale_id = $1::uuid AND status = 'RESERVED'`,
    [flashSale.id],
  );
  const activeReservationRows = Number(dbReservations.rows[0]?.cnt ?? -1);

  assert.equal(succeeded.length, flashQuota, `Expected exactly ${flashQuota} succeeded, got ${succeeded.length}`);
  assert.equal(rejected.length, concurrency - flashQuota, `Expected exactly ${concurrency - flashQuota} rejected, got ${rejected.length}`);
  assert.equal(unexpectedErrors.length, 0, `Unexpected 5xx/deadlock errors: ${JSON.stringify(unexpectedErrors.slice(0, 3))}`);
  assert.equal(flashSold, flashQuota, `DB flash_sold expected ${flashQuota}, got ${flashSold}`);
  assert.equal(dbQuota, flashQuota, `DB flash_quota expected ${flashQuota}, got ${dbQuota}`);
  assert.equal(activeReservationRows, flashQuota, `Expected ${flashQuota} RESERVED rows, got ${activeReservationRows}`);

  const oversellCount = Math.max(0, flashSold - flashQuota);
  assert.equal(oversellCount, 0, `Oversell detected: ${oversellCount}`);

  return {
    burst: 'BURST_1_FLASH_SALE_100_CONCURRENT',
    status: 'PASS',
    flashQuota,
    concurrency,
    succeeded: succeeded.length,
    rejected: rejected.length,
    flashSold,
    activeReservationRows,
    oversellCount,
    oversellPct: 0,
    unexpected5xxOrDeadlocks: unexpectedErrors.length,
    partnerBudgetLeakCheck: 'PASS (0 budget/margin keys)',
    raceWallMs,
    totalDurationMs: Number((performance.now() - tBurstStart).toFixed(1)),
    latencyMs: summarizeLatencies(latencies),
  };
}

// =============================================================================
// BURST 2: 50 Concurrent E-Invoice Issuances (1C26TTR -> 00000001..00000050)
// =============================================================================
async function runBurst2ConcurrentEInvoices({
  dbClient,
  dbService,
  config,
  contracts,
  DocumentStorageService,
  OrderTaxClientService,
  SandboxLocalEInvoiceAdapter,
  EInvoiceProviderRegistry,
  MisaMeInvoiceAdapter,
  VnptInvoiceAdapter,
  ViettelSInvoiceAdapter,
  EInvoiceService,
}) {
  const tBurstStart = performance.now();
  const targetCount = 50;
  const targetSymbol = '1C26TTR';

  const storage = new DocumentStorageService(config);
  const orderTaxClient = new OrderTaxClientService(config);
  const registry = new EInvoiceProviderRegistry(
    new SandboxLocalEInvoiceAdapter(),
    new MisaMeInvoiceAdapter(config),
    new VnptInvoiceAdapter(config),
    new ViettelSInvoiceAdapter(config),
  );
  const einvoiceService = new EInvoiceService(config, dbService, storage, registry, orderTaxClient);

  // Pre-check: invalid corporate MST MUST fail HTTP 400 BEFORE burning any sequence number
  let invalidMstRejected = false;
  try {
    await einvoiceService.issueForOrder({
      orderId: crypto.randomUUID(),
      orderCode: 'S9B-BAD-MST',
      buyerVatInfo: {
        buyerType: contracts.BuyerVatType.CORPORATE,
        taxCode: '12345',
        companyName: 'Invalid Tax Corp',
        taxAddress: 'Hà Nội',
        invoiceEmail: 'bad@corp.vn',
      },
      items: [{ itemName: 'Áo Blazer Cashmere', qty: 1, unitPriceGrossVnd: 1_500_000 }],
    });
  } catch (err) {
    const status = Number(err?.status ?? err?.getStatus?.() ?? 0);
    if (status === 400) invalidMstRejected = true;
  }
  assert.equal(invalidMstRejected, true, 'Invalid corporate MST must be rejected with HTTP 400');

  const seqBefore = await dbClient.query(
    `SELECT current_seq::int AS seq FROM einvoice_series WHERE symbol = $1`,
    [targetSymbol],
  );
  assert.equal(Number(seqBefore.rows[0]?.seq ?? -1), 0, 'Invalid MST burned an E-Invoice sequence number!');

  // Fire 50 concurrent E-Invoice issuances via Promise.all
  const latencies = [];
  const tRaceStart = performance.now();
  const jobs = Array.from({ length: targetCount }, (_, idx) => {
    const orderId = crypto.randomUUID();
    const orderCode = `S9B-EI-${String(idx + 1).padStart(3, '0')}`;
    const isCorporate = idx % 2 === 0;
    const item1Price = 1_450_000 + idx * 1_111;
    const item2Price = 890_000 + idx * 777;
    const discount = 123_456 + idx * 111;
    const shipping = idx % 3 === 0 ? 35_000 : 0;
    const expectedGrandTotal = item1Price + item2Price - discount + shipping;
    const reqStart = performance.now();

    return einvoiceService
      .issueForOrder({
        orderId,
        orderCode,
        vatRatePct: idx % 5 === 0 ? 10 : 8,
        buyerVatInfo: isCorporate
          ? {
              buyerType: contracts.BuyerVatType.CORPORATE,
              taxCode: `01099988${String(idx).padStart(2, '0')}`,
              companyName: `Công ty TNHH Đối Tác S9B #${idx + 1}`,
              fullName: `Đại diện Pháp lý ${idx + 1}`,
              taxAddress: 'Quận 1, TP. Hồ Chí Minh',
              invoiceEmail: `corp${idx + 1}@partner.vn`,
            }
          : {
              buyerType: contracts.BuyerVatType.PERSONAL,
              fullName: `Khách Hàng Atelier #${idx + 1}`,
              taxAddress: 'Quận Hoàn Kiếm, Hà Nội',
              invoiceEmail: `buyer${idx + 1}@atelier.vn`,
            },
        items: [
          { skuCode: `S9B-A-${idx}`, itemName: 'Áo Blazer Linen Dáng Suông', qty: 1, unitPriceGrossVnd: item1Price },
          { skuCode: `S9B-B-${idx}`, itemName: 'Chân Váy Midi Lụa', qty: 1, unitPriceGrossVnd: item2Price },
        ],
        totalDiscountVnd: discount,
        shippingFeeVnd: shipping,
        grandTotalVnd: expectedGrandTotal,
        paymentMethod: 'VIETQR',
      })
      .then((dto) => {
        latencies.push(performance.now() - reqStart);
        return { dto, expectedGrandTotal };
      });
  });

  const settled = await Promise.all(jobs);
  const raceWallMs = Number((performance.now() - tRaceStart).toFixed(1));
  assert.equal(settled.length, targetCount, `Expected ${targetCount} issued E-Invoices, got ${settled.length}`);

  const rawNumbers = settled.map((s) => String(s.dto.invoiceNumber || ''));
  const sortedNumbers = [...rawNumbers].sort((a, b) => Number(a) - Number(b));
  const expectedContiguous = Array.from({ length: targetCount }, (_, i) => String(i + 1).padStart(8, '0'));

  const uniqueCount = new Set(rawNumbers).size;
  const duplicates = rawNumbers.length - uniqueCount;
  let gaps = 0;
  for (let i = 0; i < expectedContiguous.length; i += 1) {
    if (sortedNumbers[i] !== expectedContiguous[i]) gaps += 1;
  }

  assert.equal(duplicates, 0, `Duplicate E-Invoice numbers detected: ${duplicates}`);
  assert.equal(gaps, 0, `Contiguous sequence mismatch (gaps=${gaps}): ${sortedNumbers.slice(0, 10).join(',')}`);
  assert.deepEqual(sortedNumbers, expectedContiguous, 'Invoice numbers must be exact contiguous 00000001..00000050');

  const seqAfter = await dbClient.query(
    `SELECT current_seq::int AS seq FROM einvoice_series WHERE symbol = $1`,
    [targetSymbol],
  );
  assert.equal(Number(seqAfter.rows[0]?.seq ?? -1), targetCount, `einvoice_series.current_seq expected ${targetCount}`);

  // Validate 50/50 generated XMLs against Circular 78/2021/TT-BTC validator + 0₫ VAT variance
  let validXmlCount = 0;
  let vatVarianceTotal = 0;
  for (const { dto, expectedGrandTotal } of settled) {
    assert.equal(dto.symbol, targetSymbol);
    assert.equal(dto.status, contracts.EInvoiceStatus.CQT_SIGNED);
    assert.equal(String(dto.cqtCode || '').length, 34, `Invalid CQT code length on ${dto.invoiceNumber}`);
    assert.equal(dto.grandTotalVnd, expectedGrandTotal);
    const variance = Math.abs(dto.subtotalBeforeVatVnd + dto.vatAmountVnd - expectedGrandTotal);
    vatVarianceTotal += variance;
    assert.equal(variance, 0, `Non-zero VAT variance on ${dto.invoiceNumber}`);

    const xmlFile = await einvoiceService.getEInvoiceXml(dto.id);
    const validation = contracts.validateTT78Xml(xmlFile.xml, { invoiceKind: contracts.EInvoiceKind.ORIGINAL });
    assert.equal(validation.valid, true, `TT 78 XML invalid for ${dto.invoiceNumber}: ${JSON.stringify(validation.errors)}`);
    assert.equal(validation.parsed?.invoiceNumber, dto.invoiceNumber);
    assert.equal(validation.parsed?.grandTotalVnd, expectedGrandTotal);
    validXmlCount += 1;
  }

  // Spot-check genuine %PDF-1.4 artifact
  const samplePdf = await einvoiceService.getEInvoicePdf(settled[0].dto.id);
  const pdfHeader = samplePdf.buffer.subarray(0, 8).toString('ascii');
  assert.ok(pdfHeader.includes('%PDF-1.4'), `Expected %PDF-1.4 header, got ${pdfHeader}`);
  assert.ok(samplePdf.buffer.toString('latin1').includes(settled[0].dto.cqtCode), 'Sample E-Invoice PDF missing CQT code');

  return {
    burst: 'BURST_2_CONCURRENT_50_EINVOICES_TT78',
    status: 'PASS',
    symbol: targetSymbol,
    issuedCount: settled.length,
    range: `${sortedNumbers[0]}..${sortedNumbers[sortedNumbers.length - 1]}`,
    duplicates,
    gaps,
    validTt78XmlCount: validXmlCount,
    vatVarianceVnd: vatVarianceTotal,
    invalidMstBurnedZero: true,
    samplePdfHeader: pdfHeader.trim(),
    raceWallMs,
    totalDurationMs: Number((performance.now() - tBurstStart).toFixed(1)),
    latencyMs: summarizeLatencies(latencies),
  };
}

// =============================================================================
// BURST 3: Outbox Burst Recovery (100 Events + Transient Failures + SKIP LOCKED
//          + Idempotent `processed_events` -> 100/100 delivered, 0 lost, 0 dup)
// =============================================================================
async function runBurst3OutboxRecovery({ dbClientLib, runTmpDir }) {
  const tBurstStart = performance.now();
  const totalEvents = 100;
  const consumerGroup = 'stage9b-stress-consumer';

  // Separate producer & consumer PGlite DBs mirror TryVibe's real 10-DB microservice isolation
  // and prevent single-connection PGlite transaction re-entrancy during publishFn callbacks.
  const producerDb = await dbClientLib.createIsolatedPgClient({
    databaseUrl: 'postgresql://127.0.0.1:59999/outbox_producer_s9b',
    dbName: `outbox_pub_${crypto.randomUUID().slice(0, 8)}`,
    dataDirRoot: path.join(runTmpDir, 'pgdata-outbox-producer'),
    forcePglite: true,
  });

  const consumerDb = await dbClientLib.createIsolatedPgClient({
    databaseUrl: 'postgresql://127.0.0.1:59999/outbox_consumer_s9b',
    dbName: `outbox_sub_${crypto.randomUUID().slice(0, 8)}`,
    dataDirRoot: path.join(runTmpDir, 'pgdata-outbox-consumer'),
    forcePglite: true,
  });

  try {
    await dbClientLib.ensureOutboxAndProcessedEventsSchema(producerDb);
    await dbClientLib.ensureOutboxAndProcessedEventsSchema(consumerDb);
    await consumerDb.exec(`
      CREATE TABLE IF NOT EXISTS stress_consumer_ledger (
        id SERIAL PRIMARY KEY,
        event_id VARCHAR(128) NOT NULL,
        seq_no INT NOT NULL,
        event_type VARCHAR(128) NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // Instrument transaction query to prove `FOR UPDATE SKIP LOCKED` executes without fallback
    let skipLockedSqlExecutions = 0;
    const instrumentedProducerDb = {
      query: (sql, params) => producerDb.query(sql, params),
      exec: (sql) => producerDb.exec(sql),
      transaction: (fn) =>
        producerDb.transaction((tx) => {
          const wrappedTx = {
            exec: (sql) => tx.exec(sql),
            query: (sql, params) => {
              if (/FOR\s+UPDATE\s+SKIP\s+LOCKED/i.test(sql)) {
                skipLockedSqlExecutions += 1;
              }
              return tx.query(sql, params);
            },
          };
          return fn(wrappedTx);
        }),
    };

    let virtualNowMs = Date.parse('2026-12-02T10:00:00.000Z');
    const eventTypes = [
      'order.confirmed',
      'payment.succeeded',
      'inventory.wac.updated',
      'einvoice.issued',
    ];
    const enqueuedIds = [];

    // Enqueue 100 outbox events transactionally on producerDb
    await producerDb.transaction(async (tx) => {
      for (let i = 1; i <= totalEvents; i += 1) {
        const eventType = eventTypes[(i - 1) % eventTypes.length];
        const traceparent = `00-${crypto.randomBytes(16).toString('hex')}-${crypto.randomBytes(8).toString('hex')}-01`;
        const inserted = await dbClientLib.insertOutboxEvent(tx, {
          aggregateType: eventType.split('.')[0],
          aggregateId: `agg-s9b-${String(i).padStart(3, '0')}`,
          eventType,
          routingKey: eventType,
          payload: {
            seqNo: i,
            amountVnd: 1_000_000 + i * 5_000,
            stage: 'STAGE_9B_STRESS',
          },
          traceparent,
          nextRetryAt: new Date(virtualNowMs),
        });
        enqueuedIds.push(inserted.eventId);
      }
    });

    const deliveredMessages = [];
    let simulatedTransientFailures = 0;
    let consumerSideEffectsApplied = 0;
    let duplicateRedeliveriesBlocked = 0;

    async function handleAtLeastOnceDelivery(msg) {
      const res = await dbClientLib.consumeEventIdempotently(
        consumerDb,
        consumerGroup,
        msg.eventId,
        async (tx) => {
          await tx.query(
            `INSERT INTO stress_consumer_ledger (event_id, seq_no, event_type) VALUES ($1, $2, $3)`,
            [msg.eventId, Number(msg.payload?.seqNo ?? 0), msg.eventType],
          );
          consumerSideEffectsApplied += 1;
        },
      );
      if (res.duplicate) {
        duplicateRedeliveriesBlocked += 1;
      }
      return res;
    }

    const relay = new dbClientLib.OutboxRelayRunner({
      db: instrumentedProducerDb,
      batchSize: 20,
      maxRetries: 5,
      backoffScheduleMs: [100, 250, 500],
      nowFn: () => virtualNowMs,
      publishFn: async (msg) => {
        const seqNo = Number(msg.payload?.seqNo ?? 0);
        // Simulate transient broker outage on 40% of events on their 1st attempt (retryCount === 0)
        if (seqNo % 5 < 2 && msg.retryCount === 0) {
          simulatedTransientFailures += 1;
          throw new Error(`SIMULATED_TRANSIENT_BROKER_OUTAGE seq=${seqNo}`);
        }
        deliveredMessages.push(msg);
        await handleAtLeastOnceDelivery(msg);
      },
    });

    // Wave 1: drain all 100 initial events (60 publish immediately, 40 transiently fail & enter backoff)
    let wave1Published = 0;
    let wave1Retried = 0;
    for (let step = 0; step < 12; step += 1) {
      const r = await relay.flushOnce();
      wave1Published += r.published;
      wave1Retried += r.retried;
      if (r.claimed === 0) break;
    }

    assert.equal(wave1Published, 60, `Expected 60 immediate publishes in wave 1, got ${wave1Published}`);
    assert.equal(wave1Retried, 40, `Expected 40 transient retries in wave 1, got ${wave1Retried}`);
    assert.equal(simulatedTransientFailures, 40, `Expected 40 simulated transient failures, got ${simulatedTransientFailures}`);

    // Verify backoff is respected BEFORE 100ms elapses (0 rows claimed prematurely)
    virtualNowMs += 50;
    const prematureFlush = await relay.flushOnce();
    assert.equal(prematureFlush.claimed, 0, `Expected 0 claimed before retry backoff elapsed, got ${prematureFlush.claimed}`);

    // Wave 2: advance clock past backoff -> relay recovers all 40 transiently failed events!
    virtualNowMs += 100;
    let wave2Published = 0;
    let wave2DeadLettered = 0;
    for (let step = 0; step < 12; step += 1) {
      const r = await relay.flushOnce();
      wave2Published += r.published;
      wave2DeadLettered += r.deadLettered;
      if (r.claimed === 0) break;
    }

    assert.equal(wave2Published, 40, `Expected 40 recovered publishes in wave 2, got ${wave2Published}`);
    assert.equal(wave2DeadLettered, 0, `Expected 0 dead-lettered events, got ${wave2DeadLettered}`);

    // Wave 3: simulate aggressive broker at-least-once redelivery of 30 already-delivered events
    // (concurrent duplicate bursts against `processed_events` composite PK!)
    const redeliverySlice = deliveredMessages.slice(0, 30);
    await Promise.all(redeliverySlice.map((msg) => handleAtLeastOnceDelivery(msg)));

    // Verify exact database state on both producerDb and consumerDb
    const outboxStatsRes = await producerDb.query(`
      SELECT
        COUNT(*)::int AS total_rows,
        COUNT(*) FILTER (WHERE published = TRUE AND published_at IS NOT NULL)::int AS published_rows,
        COUNT(*) FILTER (WHERE dead_lettered_at IS NOT NULL)::int AS dead_lettered_rows,
        COUNT(*) FILTER (WHERE retry_count > 0)::int AS retried_rows
      FROM outbox_events
    `);
    const outboxStats = outboxStatsRes.rows[0];

    const processedStatsRes = await consumerDb.query(
      `SELECT COUNT(*)::int AS cnt FROM processed_events WHERE consumer_group = $1`,
      [consumerGroup],
    );
    const ledgerStatsRes = await consumerDb.query(`
      SELECT
        COUNT(*)::int AS total_side_effects,
        COUNT(DISTINCT event_id)::int AS distinct_events
      FROM stress_consumer_ledger
    `);
    const ledgerStats = ledgerStatsRes.rows[0];

    assert.equal(Number(outboxStats.total_rows), totalEvents);
    assert.equal(Number(outboxStats.published_rows), totalEvents, 'Not all 100 outbox events published');
    assert.equal(Number(outboxStats.dead_lettered_rows), 0, 'Unexpected dead-lettered outbox events');
    assert.equal(Number(outboxStats.retried_rows), 40, 'Expected 40 recovered rows with retry_count > 0');
    assert.ok(skipLockedSqlExecutions > 0, 'Expected FOR UPDATE SKIP LOCKED to execute during relay polling');
    assert.equal(Number(processedStatsRes.rows[0].cnt), totalEvents, 'processed_events count mismatch');
    assert.equal(Number(ledgerStats.total_side_effects), totalEvents, 'Duplicate consumer side-effects detected!');
    assert.equal(Number(ledgerStats.distinct_events), totalEvents, 'Missing distinct events in consumer ledger!');
    assert.equal(duplicateRedeliveriesBlocked, 30, `Expected 30 duplicate redeliveries blocked, got ${duplicateRedeliveriesBlocked}`);

    // Final idle flush must claim 0
    const idleFlush = await relay.flushOnce();
    assert.equal(idleFlush.claimed, 0);

    return {
      burst: 'BURST_3_OUTBOX_BURST_RECOVERY_100_EVENTS',
      status: 'PASS',
      totalEnqueued: totalEvents,
      publishedCount: Number(outboxStats.published_rows),
      transientFailuresInjected: simulatedTransientFailures,
      recoveredAfterRetry: wave2Published,
      deadLetteredCount: Number(outboxStats.dead_lettered_rows),
      skipLockedSqlExecutions,
      processedEventsCount: Number(processedStatsRes.rows[0].cnt),
      consumerSideEffectsTotal: Number(ledgerStats.total_side_effects),
      consumerDistinctEvents: Number(ledgerStats.distinct_events),
      duplicateSideEffects: Number(ledgerStats.total_side_effects) - Number(ledgerStats.distinct_events),
      lostEvents: totalEvents - Number(ledgerStats.distinct_events),
      duplicateRedeliveriesBlocked,
      totalDurationMs: Number((performance.now() - tBurstStart).toFixed(1)),
    };
  } finally {
    await producerDb.close().catch(() => undefined);
    await consumerDb.close().catch(() => undefined);
  }
}

async function main() {
  const startedAt = Date.now();
  const runId = `run-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`;
  const runTmpDir = path.join(STRESS_TMP_ROOT, runId);
  fs.mkdirSync(runTmpDir, { recursive: true });

  // Verify C: drive hygiene guard
  if (process.platform === 'win32') {
    assert.ok(
      runTmpDir.toUpperCase().startsWith('D:'),
      `Temp isolation violation: runTmpDir must live on D: drive, got ${runTmpDir}`,
    );
  }

  const contracts = paymentRequire('@atelier/contracts');
  const dbClientLib = paymentRequire('@atelier/db-client');

  const [
    { CampaignsFlashSaleService },
    { DocumentStorageService },
    { OrderTaxClientService },
    { SandboxLocalEInvoiceAdapter },
    {
      EInvoiceProviderRegistry,
      MisaMeInvoiceAdapter,
      VnptInvoiceAdapter,
      ViettelSInvoiceAdapter,
    },
    { EInvoiceService },
  ] = await Promise.all([
    loadPaymentModule('marketing/campaigns-flash-sale.service'),
    loadPaymentModule('documents/document-storage.service'),
    loadPaymentModule('documents/order-tax-client.service'),
    loadPaymentModule('einvoice/adapters/sandbox-local.adapter'),
    loadPaymentModule('einvoice/adapters/tvan-production.adapters'),
    loadPaymentModule('einvoice/einvoice.service'),
  ]);

  let paymentDbClient = null;
  const burstResults = [];

  try {
    const config = createIsolatedPaymentConfig(runTmpDir);
    paymentDbClient = await dbClientLib.createIsolatedPgClient({
      databaseUrl: config.database.url,
      dbName: `payment_s9b_${crypto.randomUUID().slice(0, 8)}`,
      dataDirRoot: path.join(runTmpDir, 'pgdata-payment'),
      forcePglite: true,
    });

    const schemaSqlPath = path.join(ROOT_DIR, 'services', 'payment-promo', 'src', 'db', 'schema.sql');
    const schemaSql = fs.readFileSync(schemaSqlPath, 'utf8');
    // Run DDL twice to verify 100% idempotency on isolated DB
    await paymentDbClient.exec(schemaSql);
    await dbClientLib.ensureOutboxAndProcessedEventsSchema(paymentDbClient);
    await paymentDbClient.exec(schemaSql);
    await dbClientLib.ensureOutboxAndProcessedEventsSchema(paymentDbClient);

    const dbService = wrapDbService(paymentDbClient);

    if (!JSON_ONLY) {
      console.log('========================================================================');
      console.log(' TryVibe Stage 9B (P2) — High-Concurrency Stress & Recovery Suite');
      console.log(` Isolated Temp : ${runTmpDir}`);
      console.log(` Node          : ${process.version} | Platform: ${process.platform}`);
      console.log('========================================================================');
    }

    // Execute Burst 1
    const b1 = await runBurst1FlashSale({
      dbClient: paymentDbClient,
      dbService,
      config,
      contracts,
      CampaignsFlashSaleService,
    });
    burstResults.push(b1);
    if (!JSON_ONLY) {
      console.log(
        `\n[PASS] Burst 1 — Flash Sale 100 Concurrent Requests (quota=${b1.flashQuota}): ` +
          `succeeded=${b1.succeeded}, rejected=${b1.rejected}, flash_sold=${b1.flashSold}, ` +
          `oversell=${b1.oversellPct}%, deadlocks=0, wall=${b1.raceWallMs}ms ` +
          `(p50=${b1.latencyMs.p50}ms, p95=${b1.latencyMs.p95}ms, p99=${b1.latencyMs.p99}ms)`,
      );
    }

    // Execute Burst 2
    const b2 = await runBurst2ConcurrentEInvoices({
      dbClient: paymentDbClient,
      dbService,
      config,
      contracts,
      DocumentStorageService,
      OrderTaxClientService,
      SandboxLocalEInvoiceAdapter,
      EInvoiceProviderRegistry,
      MisaMeInvoiceAdapter,
      VnptInvoiceAdapter,
      ViettelSInvoiceAdapter,
      EInvoiceService,
    });
    burstResults.push(b2);
    if (!JSON_ONLY) {
      console.log(
        `\n[PASS] Burst 2 — 50 Concurrent E-Invoices (${b2.symbol}): ` +
          `range=${b2.range}, duplicates=${b2.duplicates}, gaps=${b2.gaps}, ` +
          `validTT78Xml=${b2.validTt78XmlCount}/50, vatVariance=${b2.vatVarianceVnd}₫, ` +
          `wall=${b2.raceWallMs}ms (p50=${b2.latencyMs.p50}ms, p95=${b2.latencyMs.p95}ms, p99=${b2.latencyMs.p99}ms)`,
      );
    }

    // Execute Burst 3
    const b3 = await runBurst3OutboxRecovery({ dbClientLib, runTmpDir });
    burstResults.push(b3);
    if (!JSON_ONLY) {
      console.log(
        `\n[PASS] Burst 3 — Outbox Burst Recovery (${b3.totalEnqueued} events): ` +
          `published=${b3.publishedCount}/${b3.totalEnqueued}, transientRetries=${b3.recoveredAfterRetry}, ` +
          `skipLockedQueries=${b3.skipLockedSqlExecutions}, sideEffects=${b3.consumerSideEffectsTotal}, ` +
          `lost=${b3.lostEvents}, duplicateSideEffects=${b3.duplicateSideEffects}, ` +
          `redeliveriesBlocked=${b3.duplicateRedeliveriesBlocked} (${b3.totalDurationMs}ms)`,
      );
    }

    // Optional live stack Flash Sale cross-check when `--live` is explicitly passed
    let liveFlashSale = null;
    if (INCLUDE_LIVE) {
      const { runFlashSaleStress } = await import('./stress-flash-sale.mjs');
      liveFlashSale = await runFlashSaleStress({ stock: 15, concurrency: 100, quiet: JSON_ONLY });
    }

    const totalSec = Number(((Date.now() - startedAt) / 1000).toFixed(2));
    const report = {
      suite: 'stage9b-stress-concurrency',
      generatedAt: new Date().toISOString(),
      platform: process.platform,
      nodeVersion: process.version,
      isolatedTmpRoot: STRESS_TMP_ROOT,
      passedBursts: burstResults.filter((b) => b.status === 'PASS').length,
      totalBursts: burstResults.length,
      totalSec,
      bursts: burstResults,
      ...(liveFlashSale ? { liveFlashSale } : {}),
    };

    const reportPath = path.join(QA_OUT_DIR, 'stage9b-stress-metrics.json');
    fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

    if (JSON_ONLY) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log('\n========================================================================');
      console.log(` STAGE 9B STRESS SUITE SUMMARY: ${report.passedBursts}/${report.totalBursts} BURSTS PASSED (${totalSec}s)`);
      console.log(` Report: ${reportPath}`);
      console.log('========================================================================\n');
    }
  } finally {
    if (paymentDbClient) {
      await paymentDbClient.close().catch(() => undefined);
    }
    if (!KEEP_TMP && fs.existsSync(runTmpDir)) {
      fs.rmSync(runTmpDir, { recursive: true, force: true });
    }
  }
}

main().catch((err) => {
  console.error('\n[FAIL] verify-stage9b-stress.mjs failed:', err instanceof Error ? err.stack || err.message : err);
  process.exit(1);
});
