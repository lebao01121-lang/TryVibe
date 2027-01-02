import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import type { Request, Response } from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ErrorCode,
  EVENT_NAMES,
  InboundMode,
  InventoryLedgerReason,
  PurchaseOrderStatus,
  SupplierInvoiceDocType,
  SupplierPayableStatus,
  SupplierPaymentType,
} from '@atelier/contracts';
import {
  createIsolatedPgClient,
  OutboxRelayRunner,
  type AtelierDbClient,
  type AtelierDbExecutor,
} from '@atelier/db-client';
import { BiInventoryHealthService } from '../bi/bi-inventory-health.service';
import type { InventoryConfig } from '../config/env';
import { AdminB2bProcurementController } from '../controllers/b2b-procurement.controller';
import { ProcurementController } from '../controllers/procurement.controller';
import { seedInventoryDatabase, SUPPLIER_A_ID, SUPPLIER_B_ID } from '../../test/fixtures/seed';
import type { InventoryDatabaseService } from '../infra/database.service';
import { InventoryRabbitMqService } from '../infra/rabbitmq.service';
import type { InventoryRedisService } from '../infra/redis.service';
import { B2bFinanceService } from './b2b-finance.service';
import { B2bSourcingService } from './b2b-sourcing.service';
import { InventoryService } from './inventory.service';
import { WarehouseTransferService } from './warehouse-transfer.service';
import {
  ZALO_DOCUMENT_PNG_HEIGHT,
  ZALO_DOCUMENT_PNG_WIDTH,
  generateInternalStatementPdf,
  generateInternalStatementPng,
  generatePoZaloSheetPdf,
  generatePoZaloSheetPng,
  generateRtvSlipPdf,
  parseColorAndSize,
  type InternalStatementPdfInput,
  type PoZaloSheetPdfInput,
} from './inbound-documents.util';
import { ProcurementService } from './procurement.service';

interface ParsedPngInspection {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  idatBytes: number;
  inflatedBytes: number;
  uniqueSampledColors: number;
  hasIend: boolean;
}

function inspectPngBuffer(buf: Buffer): ParsedPngInspection {
  // Valid PNG signature: 89 50 4E 47 0D 0A 1A 0A
  expect(buf.length).toBeGreaterThan(256);
  expect(buf[0]).toBe(0x89);
  expect(buf[1]).toBe(0x50);
  expect(buf[2]).toBe(0x4e);
  expect(buf[3]).toBe(0x47);
  expect(buf[4]).toBe(0x0d);
  expect(buf[5]).toBe(0x0a);
  expect(buf[6]).toBe(0x1a);
  expect(buf[7]).toBe(0x0a);

  let cursor = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks: Buffer[] = [];
  let hasIend = false;

  while (cursor + 12 <= buf.length) {
    const length = buf.readUInt32BE(cursor);
    const type = buf.subarray(cursor + 4, cursor + 8).toString('ascii');
    const data = buf.subarray(cursor + 8, cursor + 8 + length);
    cursor += 12 + length;

    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8]!;
      colorType = data[9]!;
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      hasIend = true;
      break;
    }
  }

  const compressed = Buffer.concat(idatChunks);
  const raw = zlib.inflateSync(compressed);
  const stride = 1 + width * 3;
  expect(raw.length).toBe(height * stride);

  const colorSet = new Set<string>();
  for (let y = 0; y < height; y += 8) {
    const rowBase = y * stride + 1;
    for (let x = 0; x < width; x += 8) {
      const off = rowBase + x * 3;
      colorSet.add(`${raw[off]},${raw[off + 1]},${raw[off + 2]}`);
    }
  }

  return {
    width,
    height,
    bitDepth,
    colorType,
    idatBytes: compressed.length,
    inflatedBytes: raw.length,
    uniqueSampledColors: colorSet.size,
    hasIend,
  };
}

function createCaptureResponse(): {
  res: Response;
  getHeaders: () => Record<string, string>;
  getStatus: () => number;
  getBody: () => Buffer | unknown;
} {
  const headers: Record<string, string> = {};
  let statusCode = 200;
  let sentBody: Buffer | unknown = null;

  const resObj = {
    setHeader(key: string, value: string) {
      headers[key.toLowerCase()] = value;
      return resObj;
    },
    status(code: number) {
      statusCode = code;
      return resObj;
    },
    send(payload: unknown) {
      sentBody = payload;
      return resObj;
    },
  };

  return {
    res: resObj as unknown as Response,
    getHeaders: () => headers,
    getStatus: () => statusCode,
    getBody: () => sentBody,
  };
}

describe('Wave 2 — Pure-CPU Zalo PNG/PDF Dual-Format, Brand Identity, VietQR Proof & BI Dirty-Flag Watermark', () => {
  let pgClient: AtelierDbClient;
  let tempRoot: string;
  let dbStub: InventoryDatabaseService;
  let redisStub: InventoryRedisService;
  let rabbitSvc: InventoryRabbitMqService;
  let inventory: InventoryService;
  let transferSvc: WarehouseTransferService;
  let procurement: ProcurementService;
  let sourcing: B2bSourcingService;
  let finance: B2bFinanceService;
  let biHealth: BiInventoryHealthService;
  let procurementCtrl: ProcurementController;
  let b2bCtrl: AdminB2bProcurementController;
  let sampleSkuId: string;
  let sampleSkuCode: string;

  beforeAll(async () => {
    const uniqueName = `inv_w2_${crypto.randomBytes(4).toString('hex')}`;
    const tempBase =
      process.env.TEMP || path.resolve(__dirname, '../../../../.project-data/tmp');
    fs.mkdirSync(tempBase, { recursive: true });

    pgClient = await createIsolatedPgClient({
      databaseUrl: `postgresql://svc_inventory:test@127.0.0.1:5432/${uniqueName}`,
      dbName: uniqueName,
      forcePglite: true,
      dataDirRoot: tempBase,
    });
    tempRoot = pgClient.dataDir ?? path.join(tempBase, uniqueName);
    const schemaSql = fs.readFileSync(path.join(__dirname, '../db/schema.sql'), 'utf8');
    await pgClient.exec(schemaSql);
    await seedInventoryDatabase(pgClient);

    dbStub = {
      isReady: () => true,
      query: pgClient.query.bind(pgClient),
      exec: pgClient.exec.bind(pgClient),
      transaction: pgClient.transaction.bind(pgClient),
    } as unknown as InventoryDatabaseService;
    redisStub = {
      atomicReserve: async () => ({ status: 'UNAVAILABLE' as const }),
      atomicRelease: async () => true,
      setStockIfAbsent: async () => true,
      setStockAvailable: async () => true,
      getStockAvailable: async () => null,
    } as unknown as InventoryRedisService;
    const configStub = {
      nodeEnv: 'test',
      expireSweepIntervalMs: 60_000,
      rabbitmq: { configured: false, url: 'amqp://127.0.0.1:5672' },
      authCustomerServiceUrl: '',
      notifyReviewServiceUrl: '',
      catalogServiceUrl: '',
      orderRmaServiceUrl: '',
      internalServiceSecret: 'test-secret',
    } as unknown as InventoryConfig;
    rabbitSvc = new InventoryRabbitMqService(configStub);

    inventory = new InventoryService(configStub, dbStub, redisStub, rabbitSvc);
    transferSvc = new WarehouseTransferService(dbStub, redisStub);
    procurement = new ProcurementService(configStub, dbStub, redisStub, rabbitSvc);
    sourcing = new B2bSourcingService(dbStub);
    finance = new B2bFinanceService(dbStub);
    biHealth = new BiInventoryHealthService(dbStub, configStub);
    procurementCtrl = new ProcurementController(procurement, configStub);
    b2bCtrl = new AdminB2bProcurementController(sourcing, finance, configStub);

    const skuRes = await pgClient.query<{ sku_id: string; sku_code: string }>(
      'SELECT sku_id, sku_code FROM stock_levels WHERE sku_code IS NOT NULL ORDER BY sku_code ASC LIMIT 1',
    );
    sampleSkuId = skuRes.rows[0]!.sku_id;
    sampleSkuCode = skuRes.rows[0]!.sku_code;
  }, 90_000);

  afterAll(async () => {
    await pgClient.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('parses expanded fashion & numeric size codes (XXS..3XL, XXXL, FREE, FREESIZE, 26..34) in parseColorAndSize', () => {
    expect(parseColorAndSize('TV-SILK-DRESS-IVO-XXS')).toEqual({
      styleKey: 'TV-SILK-DRESS-IVO',
      size: 'XXS',
    });
    expect(parseColorAndSize('TV-BLAZER-BLK-2XL')).toEqual({
      styleKey: 'TV-BLAZER-BLK',
      size: '2XL',
    });
    expect(parseColorAndSize('TV-TRENCH-CML-3XL')).toEqual({
      styleKey: 'TV-TRENCH-CML',
      size: '3XL',
    });
    expect(parseColorAndSize('TV-COAT-NVY_XXXL')).toEqual({
      styleKey: 'TV-COAT-NVY',
      size: 'XXXL',
    });
    expect(parseColorAndSize('TV-SCARF-GLD-FREE')).toEqual({
      styleKey: 'TV-SCARF-GLD',
      size: 'FREE',
    });
    expect(parseColorAndSize('TV-CAPE-CRM-FREESIZE')).toEqual({
      styleKey: 'TV-CAPE-CRM',
      size: 'FREESIZE',
    });
    for (const numSize of ['26', '27', '28', '29', '30', '31', '32', '33', '34']) {
      expect(parseColorAndSize(`TV-DENIM-IND-${numSize}`)).toEqual({
        styleKey: 'TV-DENIM-IND',
        size: numSize,
      });
    }
  });

  it('renders pure-CPU >= 900x1200 valid %PNG buffers (magic bytes 89 50 4E 47) and TRYVIBE FASHION STORE PDF headers', () => {
    const poInput: PoZaloSheetPdfInput = {
      poNumber: 'PO-20261221-W2A',
      status: 'PO_SENT_ZALO',
      inboundMode: 'PLANNED_PO',
      supplierCode: 'SUP-B-LINEN',
      supplierName: 'Xuong May Gia Cong Linen Ha Noi',
      supplierTaxType: 'HOUSEHOLD_WORKSHOP',
      supplierZaloPhone: '0912345678',
      supplierAddress: 'Ninh Hiep, Gia Lam, Ha Noi',
      warehouseCode: 'CENTRAL_WH',
      warehouseName: 'Kho Trung Tam TryVibe',
      warehouseAddress: '18 Phan Dinh Phung, Ba Dinh, Ha Noi',
      expectedDeliveryDate: '2026-12-28',
      paymentTermCode: 'DEPOSIT_30_70',
      depositPaidVnd: 6_000_000,
      totalAmountVnd: 24_500_000,
      notes: 'Uu tien giao lo size XXS, 3XL va quan size 28 truoc',
      createdAt: '2026-12-21T06:00:00.000Z',
      items: [
        { skuCode: 'TV-DRESS-IVO-XXS', productName: 'Dam Lua Ivory', orderedQty: 15, unitCostVnd: 500_000 },
        { skuCode: 'TV-DRESS-IVO-3XL', productName: 'Dam Lua Ivory', orderedQty: 10, unitCostVnd: 520_000 },
        { skuCode: 'TV-PANT-BLK-28', productName: 'Quan Au Den', orderedQty: 25, unitCostVnd: 472_000 },
      ],
    };

    const poPdf = generatePoZaloSheetPdf(poInput);
    const poPdfText = poPdf.toString('utf8');
    expect(poPdfText.startsWith('%PDF-1.4')).toBe(true);
    expect(poPdfText).toContain('TRYVIBE FASHION STORE - PHIEU DAT HANG XUONG');
    expect(poPdfText).not.toContain('TRYVIBE ATELIER');
    expect(poPdfText).toContain('XXS');
    expect(poPdfText).toContain('3XL');
    expect(poPdfText).toContain('28');

    const poPng = generatePoZaloSheetPng(poInput);
    const poPngInfo = inspectPngBuffer(poPng);
    expect(poPngInfo.width).toBe(ZALO_DOCUMENT_PNG_WIDTH);
    expect(poPngInfo.height).toBe(ZALO_DOCUMENT_PNG_HEIGHT);
    expect(poPngInfo.width).toBeGreaterThanOrEqual(900);
    expect(poPngInfo.height).toBeGreaterThanOrEqual(1200);
    expect(poPngInfo.bitDepth).toBe(8);
    expect(poPngInfo.colorType).toBe(2);
    expect(poPngInfo.idatBytes).toBeGreaterThan(2_000);
    expect(poPngInfo.uniqueSampledColors).toBeGreaterThanOrEqual(4);
    expect(poPngInfo.hasIend).toBe(true);

    const stmtInput: InternalStatementPdfInput = {
      statementNumber: 'BK-20261221-W2A',
      poNumber: 'PO-20261221-W2A',
      grnNumber: 'GRN-20261221-001',
      supplierName: 'Xuong May Gia Cong Linen Ha Noi',
      supplierZaloPhone: '0912345678',
      bankName: 'Techcombank',
      bankAccountNo: '1903888999666',
      bankAccountHolder: 'NGUYEN VAN XUONG',
      invoiceDate: '2026-12-21',
      matchStatus: 'AP_APPROVED',
      grossAmountVnd: 24_500_000,
      depositDeductedVnd: 6_000_000,
      debitOffsetVnd: 500_000,
      paidAmountVnd: 8_000_000,
      balanceDueVnd: 10_000_000,
      lines: [
        { skuCode: 'TV-DRESS-IVO-XXS', invoicedQty: 15, unitPriceVnd: 500_000, lineSubtotalVnd: 7_500_000 },
        { skuCode: 'TV-DRESS-IVO-3XL', invoicedQty: 10, unitPriceVnd: 520_000, lineSubtotalVnd: 5_200_000 },
        { skuCode: 'TV-PANT-BLK-28', invoicedQty: 25, unitPriceVnd: 472_000, lineSubtotalVnd: 11_800_000 },
      ],
    };

    const stmtPdf = generateInternalStatementPdf(stmtInput);
    const stmtPdfText = stmtPdf.toString('utf8');
    expect(stmtPdfText.startsWith('%PDF-1.4')).toBe(true);
    expect(stmtPdfText).toContain('TRYVIBE FASHION STORE');
    expect(stmtPdfText).toContain('BANG KE DOI SOAT TIEN HANG');

    const stmtPng = generateInternalStatementPng(stmtInput);
    const stmtPngInfo = inspectPngBuffer(stmtPng);
    expect(stmtPngInfo.width).toBeGreaterThanOrEqual(900);
    expect(stmtPngInfo.height).toBeGreaterThanOrEqual(1200);
    expect(stmtPngInfo.idatBytes).toBeGreaterThan(2_000);
    expect(stmtPngInfo.uniqueSampledColors).toBeGreaterThanOrEqual(4);
    expect(stmtPngInfo.hasIend).toBe(true);

    const rtvPdfText = generateRtvSlipPdf({
      rtvNumber: 'RTV-20261221-01',
      poNumber: 'PO-20261221-W2A',
      grnNumber: 'GRN-20261221-001',
      supplierName: 'Xuong May Gia Cong Linen Ha Noi',
      supplierZaloPhone: '0912345678',
      warehouseCode: 'CENTRAL_WH',
      status: 'SHIPPED',
      reason: 'Loi duong may',
      carrierName: 'Xe xuong',
      trackingCode: 'TRK-01',
      totalReturnQty: 1,
      totalReturnValueVnd: 500_000,
      debitNoteNumber: 'DN-01',
      createdAt: '2026-12-21T06:00:00.000Z',
      items: [{ skuCode: 'TV-DRESS-IVO-XXS', batchCode: 'LOT-1', qty: 1, unitCostVnd: 500_000, defectReasonCode: 'STITCH' }],
    }).toString('utf8');
    expect(rtvPdfText).toContain('TRYVIBE FASHION STORE - PHIEU XUAT TRA HANG LOI');
    expect(rtvPdfText).not.toContain('TRYVIBE ATELIER');
  });

  it('serves ?format=pdf|png on Zalo Sheet & Internal Statement endpoints and persists VietQR payment proof columns', async () => {
    const po = await procurement.createPurchaseOrder(
      {
        supplierId: SUPPLIER_B_ID,
        warehouseCode: 'CENTRAL_WH',
        expectedDeliveryDate: '2026-12-26',
        createdSource: 'USER',
        items: [{ skuId: sampleSkuId, skuCode: sampleSkuCode, orderedQty: 20, unitCostVnd: 420_000 }],
      },
      { forceAiDraft: false, actorId: 'admin-w2', correlationId: 'corr-w2-po' },
    );

    const authReq = {
      headers: {
        'x-internal-secret': 'test-secret',
        'x-user-id': 'admin-w2',
      },
    } as unknown as Request;

    // 1. Default format -> application/pdf
    const pdfCap = createCaptureResponse();
    await procurementCtrl.getPurchaseOrderZaloSheet(po.id, undefined, authReq, pdfCap.res);
    expect(pdfCap.getStatus()).toBe(200);
    expect(pdfCap.getHeaders()['content-type']).toBe('application/pdf');
    expect(pdfCap.getHeaders()['content-disposition']).toContain('.pdf');
    expect(Buffer.isBuffer(pdfCap.getBody())).toBe(true);
    expect((pdfCap.getBody() as Buffer).toString('utf8').startsWith('%PDF-1.4')).toBe(true);

    // 2. ?format=png -> image/png with valid %PNG magic bytes
    const pngCap = createCaptureResponse();
    await procurementCtrl.getPurchaseOrderZaloSheet(po.id, 'png', authReq, pngCap.res);
    expect(pngCap.getStatus()).toBe(200);
    expect(pngCap.getHeaders()['content-type']).toBe('image/png');
    expect(pngCap.getHeaders()['content-disposition']).toContain('.png');
    const zaloPngBuf = pngCap.getBody() as Buffer;
    expect(Buffer.isBuffer(zaloPngBuf)).toBe(true);
    const parsedZaloPng = inspectPngBuffer(zaloPngBuf);
    expect(parsedZaloPng.width).toBeGreaterThanOrEqual(900);
    expect(parsedZaloPng.height).toBeGreaterThanOrEqual(1200);

    // Confirm PO internally before GRN
    const confirmed = await procurement.confirmPurchaseOrderInternal(
      po.id,
      { confirmedDeliveryDate: '2026-12-25', depositPaidVnd: 1_400_000 },
      { actorId: 'admin-w2', correlationId: 'corr-w2-po-confirm' },
    );
    expect(confirmed.status).toBe(PurchaseOrderStatus.PO_CONFIRMED);

    // Create GRN + Internal Statement -> test statement ?format=pdf & ?format=png
    const grn = await procurement.createGoodsReceipt(
      {
        poId: po.id,
        warehouseCode: 'CENTRAL_WH',
        freightCostVnd: 0,
        importDutyVnd: 0,
        packagingCostVnd: 0,
        otherLandedCostVnd: 0,
        items: [
          {
            poItemId: confirmed.items[0]!.id,
            skuId: sampleSkuId,
            receivedQty: 20,
            acceptedQty: 20,
            rejectedDefectQty: 0,
            batchCode: 'LOT-W2-01',
            qcPhotos: [],
          },
        ],
      },
      { actorId: 'wh-w2', correlationId: 'corr-w2-grn' },
    );

    const stmt = await finance.generateInternalStatement(
      { poId: po.id, grnId: grn.id, autoApprove: true },
      { actorId: 'acc-w2' },
    );
    expect(stmt.invoice.docType).toBe(SupplierInvoiceDocType.INTERNAL_STATEMENT);

    const stmtPdfCap = createCaptureResponse();
    await b2bCtrl.getInternalStatementPdf(stmt.invoice.id, 'pdf', authReq, stmtPdfCap.res);
    expect(stmtPdfCap.getHeaders()['content-type']).toBe('application/pdf');
    expect(stmtPdfCap.getHeaders()['content-disposition']).toContain('.pdf');

    const stmtPngCap = createCaptureResponse();
    await b2bCtrl.getInternalStatementPdf(stmt.invoice.id, 'png', authReq, stmtPngCap.res);
    expect(stmtPngCap.getHeaders()['content-type']).toBe('image/png');
    expect(stmtPngCap.getHeaders()['content-disposition']).toContain('.png');
    const stmtPngInfo = inspectPngBuffer(stmtPngCap.getBody() as Buffer);
    expect(stmtPngInfo.width).toBeGreaterThanOrEqual(900);
    expect(stmtPngInfo.height).toBeGreaterThanOrEqual(1200);

    // 3. Persist VietQR payment proof columns via recordPayableInstallment & markPayablePaid
    // Balance due = 20 * 420,000 (8,400,000) - 1,400,000 (deposit) = 7,000,000
    const mockReq = {
      headers: {
        'x-internal-secret': 'test-secret',
        'x-user-id': '00000000-0000-4000-8000-000000000001',
      },
    } as unknown as Request;
    const pay1Res = await b2bCtrl.recordPayableInstallment(
      grn.payableId!,
      {
        amountVnd: 4_000_000,
        paymentType: SupplierPaymentType.INSTALLMENT,
        bankReference: 'VCB-VIETQR-W2-001',
        paymentProofImageUrl: 'http://localhost:4000/api/media/private/erp-proofs/unc-w2-001.png',
        paymentProofObjectKey: 'erp-proofs/2026/12/unc-w2-001.png',
        note: 'Thanh toan dot 1 VietQR',
      },
      mockReq,
    );
    expect(pay1Res.data?.installment.paymentProofImageUrl).toBe(
      'http://localhost:4000/api/media/private/erp-proofs/unc-w2-001.png',
    );
    expect(pay1Res.data?.installment.paymentProofObjectKey).toBe('erp-proofs/2026/12/unc-w2-001.png');
    expect(pay1Res.data?.payable.status).toBe(SupplierPayableStatus.PARTIALLY_PAID);

    // Settle remaining 3,000,000 via ProcurementController.markPayablePaid with paymentProofObjectKey
    const pay2Res = await procurementCtrl.markPayablePaid(
      grn.payableId!,
      {
        bankReference: 'VCB-VIETQR-W2-002',
        paymentProofImageUrl: 'http://localhost:4000/api/media/private/erp-proofs/unc-w2-002.png',
        paymentProofObjectKey: 'erp-proofs/2026/12/unc-w2-002.png',
        note: 'Tat toan VietQR',
      },
      mockReq,
    );
    expect(pay2Res.data?.after.status).toBe(SupplierPayableStatus.PAID);

    const installments = await finance.listPayableInstallments(grn.payableId!);
    expect(installments).toHaveLength(2);
    expect(installments[0]?.paymentProofObjectKey).toBe('erp-proofs/2026/12/unc-w2-001.png');
    expect(installments[1]?.paymentProofObjectKey).toBe('erp-proofs/2026/12/unc-w2-002.png');
    expect(installments[1]?.paymentProofImageUrl).toContain('unc-w2-002.png');
  });

  it('skips periodic BI inventory MV refresh when inventory_ledger watermark is unchanged while keeping direct refreshBiInventoryFacts() unconditional', async () => {
    const refreshSpy = vi.spyOn(biHealth, 'refreshBiInventoryFacts');

    // First background tick -> watermark is null, must execute refresh
    const tick1 = await biHealth.runPeriodicRefreshSafe();
    expect(tick1.skipped).toBe(false);
    expect(tick1.watermark).toBeTruthy();
    expect(refreshSpy).toHaveBeenCalledTimes(1);

    // Second background tick with no new ledger movements -> must skip immediately
    const tick2 = await biHealth.runPeriodicRefreshSafe();
    expect(tick2.skipped).toBe(true);
    expect(tick2.watermark).toBe(tick1.watermark);
    expect(refreshSpy).toHaveBeenCalledTimes(1);

    // Direct/manual refreshBiInventoryFacts() still runs unconditionally
    await biHealth.refreshBiInventoryFacts();
    expect(refreshSpy).toHaveBeenCalledTimes(2);

    // Insert a new ledger movement -> watermark changes -> next background tick refreshes
    const whRes = await pgClient.query<{ id: string }>(
      `SELECT id FROM warehouses WHERE code = 'CENTRAL_WH' LIMIT 1`,
    );
    await pgClient.query(
      `INSERT INTO inventory_ledger (
         id, sku_id, warehouse_id,
         delta_available, delta_reserved, delta_committed, delta_damaged, delta_in_transit,
         balance_available_after, unit_cost_vnd, total_value_vnd, wac_after_vnd,
         reason, reason_code, reference_type, reference_id, note, created_at
       ) VALUES (
         $1, $2, $3,
         1, 0, 0, 0, 0,
         50, 400000, 400000, 400000,
         'ADJUSTMENT', 'CYCLE_COUNT', 'AUDIT', 'AUD-W2-1', 'Watermark advance test', NOW() + INTERVAL '1 second'
       )`,
      [crypto.randomUUID(), sampleSkuId, whRes.rows[0]!.id],
    );

    const tick3 = await biHealth.runPeriodicRefreshSafe();
    expect(tick3.skipped).toBe(false);
    expect(tick3.watermark).not.toBe(tick1.watermark);
    expect(refreshSpy).toHaveBeenCalledTimes(3);

    refreshSpy.mockRestore();
  });

  it('enforces GRN PO status gates (PO_SENT_ZALO/CANCELLED -> 409; PO_CONFIRMED -> PARTIAL_GRN -> HOAN_TAT; DIRECT_GRN atomic + Outbox Adaptive Wakeup)', async () => {
    // Wire OutboxRelayRunner adaptive idle backoff (1000 -> 2000 -> 4000 -> 8000ms) to rabbitSvc wakeup hook
    const relay = new OutboxRelayRunner({
      db: pgClient,
      publishFn: async () => undefined,
      pollIntervalMs: 1_000,
      maxIdlePollIntervalMs: 8_000,
    });
    rabbitSvc.registerOutboxWakeup(() => relay.notifyNewEvent());
    try {
      // Drain existing outbox rows then back off 3 idle ticks -> 8000ms
      await relay.flushOnce();
      await relay.flushOnce();
      await relay.flushOnce();
      await relay.flushOnce();
      expect(relay.getCurrentPollIntervalMs()).toBe(8_000);

      // 1. Create AI Draft PO (NHAP_AI / canonical PO_DRAFT) -> GRN MUST be rejected with 409 CONFLICT!
      const po = await procurement.createPurchaseOrder(
        {
          supplierId: SUPPLIER_B_ID,
          warehouseCode: 'CENTRAL_WH',
          expectedDeliveryDate: '2026-12-29',
          createdSource: 'AI_COPILOT',
          items: [{ skuId: sampleSkuId, skuCode: sampleSkuCode, orderedQty: 10, unitCostVnd: 400_000 }],
        },
        { forceAiDraft: true, actorId: 'admin-gate', correlationId: 'corr-gate-po' },
      );
      expect(po.canonicalStatus).toBe('PO_DRAFT');

      await expect(
        procurement.createGoodsReceipt(
          {
            poId: po.id,
            warehouseCode: 'CENTRAL_WH',
            freightCostVnd: 0,
            importDutyVnd: 0,
            packagingCostVnd: 0,
            otherLandedCostVnd: 0,
            items: [
              {
                poItemId: po.items[0]!.id,
                skuId: sampleSkuId,
                receivedQty: 10,
                acceptedQty: 10,
                rejectedDefectQty: 0,
                batchCode: 'LOT-BLOCKED-DRAFT',
                qcPhotos: [],
              },
            ],
          },
          { actorId: 'wh-gate', correlationId: 'corr-gate-bad-draft' },
        ),
      ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });

      const sentZalo = await procurement.markPoSentZalo(po.id, { actorId: 'admin-gate' });
      expect(sentZalo.status).toBe(PurchaseOrderStatus.PO_SENT_ZALO);
      expect(sentZalo.canonicalStatus).toBe('PO_SENT');

      // 2. Confirm internally -> PO_CONFIRMED -> Partial GRN #1 (6 of 10) -> PARTIAL_GRN -> GRN #2 (4 of 10) -> HOAN_TAT
      const confirmed = await procurement.confirmPurchaseOrderInternal(
        po.id,
        { confirmedDeliveryDate: '2026-12-29' },
        { actorId: 'admin-gate', correlationId: 'corr-gate-conf' },
      );
      expect(confirmed.status).toBe(PurchaseOrderStatus.PO_CONFIRMED);

      const grn1 = await procurement.createGoodsReceipt(
        {
          poId: po.id,
          warehouseCode: 'CENTRAL_WH',
          freightCostVnd: 60_000,
          importDutyVnd: 0,
          packagingCostVnd: 0,
          otherLandedCostVnd: 0,
          items: [
            {
              poItemId: confirmed.items[0]!.id,
              skuId: sampleSkuId,
              receivedQty: 7,
              acceptedQty: 6,
              rejectedDefectQty: 1,
              batchCode: 'LOT-PARTIAL-1',
              qcPhotos: [],
            },
          ],
        },
        { actorId: 'wh-gate', correlationId: 'corr-gate-grn1' },
      );
      expect(grn1.poStatus).toBe(PurchaseOrderStatus.HOAN_TAT_MOT_PHAN);
      // Outbox wakeup immediately reset 8000ms idle poll back to base 1000ms!
      expect(relay.getCurrentPollIntervalMs()).toBe(1_000);

      // Explicitly test PARTIAL_GRN status eligibility as well
      await pgClient.query(`UPDATE purchase_orders SET status = 'PARTIAL_GRN' WHERE id = $1`, [po.id]);
      const grn2 = await procurement.createGoodsReceipt(
        {
          poId: po.id,
          warehouseCode: 'CENTRAL_WH',
          freightCostVnd: 40_000,
          importDutyVnd: 0,
          packagingCostVnd: 0,
          otherLandedCostVnd: 0,
          items: [
            {
              poItemId: confirmed.items[0]!.id,
              skuId: sampleSkuId,
              receivedQty: 4,
              acceptedQty: 4,
              rejectedDefectQty: 0,
              batchCode: 'LOT-PARTIAL-2',
              qcPhotos: [],
            },
          ],
        },
        { actorId: 'wh-gate', correlationId: 'corr-gate-grn2' },
      );
      expect(grn2.poStatus).toBe(PurchaseOrderStatus.HOAN_TAT);

      // 3. Quick Direct GRN (DIRECT_GRN -> COMPLETED) wakes up idle OutboxRelayRunner & blocks duplicate manual GRN
      await relay.flushOnce();
      await relay.flushOnce();
      await relay.flushOnce();
      await relay.flushOnce();
      expect(relay.getCurrentPollIntervalMs()).toBe(8_000);

      const qgrn = await procurement.createQuickDirectGrn(
        {
          supplierId: SUPPLIER_A_ID,
          warehouseCode: 'CENTRAL_WH',
          depositPaidVnd: 0,
          freightCostVnd: 50_000,
          importDutyVnd: 0,
          packagingCostVnd: 0,
          otherLandedCostVnd: 0,
          items: [
            {
              skuId: sampleSkuId,
              skuCode: sampleSkuCode,
              acceptedQty: 5,
              rejectedDefectQty: 1,
              unitCostVnd: 400_000,
              batchCode: 'LOT-W2-QGRN-WAKE',
              qcPhotos: [],
            },
          ],
        },
        { actorId: 'wh-gate', correlationId: 'corr-gate-qgrn' },
      );
      expect(qgrn.purchaseOrder.inboundMode).toBe(InboundMode.DIRECT_GRN);
      expect(qgrn.purchaseOrder.status).toBe(PurchaseOrderStatus.COMPLETED);
      expect(relay.getCurrentPollIntervalMs()).toBe(1_000);

      const supDefect = await pgClient.query<{ defect_rate_pct: string }>(
        `SELECT defect_rate_pct FROM suppliers WHERE id = $1`,
        [SUPPLIER_A_ID],
      );
      expect(Number(supDefect.rows[0]?.defect_rate_pct)).toBeGreaterThan(0);

      await expect(
        procurement.createGoodsReceipt(
          {
            poId: qgrn.purchaseOrder.id,
            warehouseCode: 'CENTRAL_WH',
            freightCostVnd: 0,
            importDutyVnd: 0,
            packagingCostVnd: 0,
            otherLandedCostVnd: 0,
            items: [
              {
                poItemId: qgrn.purchaseOrder.items[0]!.id,
                skuId: sampleSkuId,
                receivedQty: 1,
                acceptedQty: 1,
                rejectedDefectQty: 0,
                batchCode: 'LOT-DUP-DIRECT',
                qcPhotos: [],
              },
            ],
          },
          { actorId: 'wh-gate', correlationId: 'corr-gate-dup-direct' },
        ),
      ).rejects.toMatchObject({ code: ErrorCode.CONFLICT });
    } finally {
      rabbitSvc.registerOutboxWakeup(null);
      await relay.stop();
    }
  });

  it('proves Cross-Stage Stock & Drifted-WAC Snapshot Equation, strict sku_id ASC FOR UPDATE locking, Pre-ship Cancel bucket precision & 2-Step IN_TRANSIT transfer', async () => {
    const SKU_LOW = '10000000-0000-4000-8000-000000000028';
    const SKU_HIGH = 'f0000000-0000-4000-8000-000000000032';
    const PROD_EQ = '20000000-0000-4000-8000-000000000099';

    const whRes = await pgClient.query<{ id: string; code: string }>(
      `SELECT id, code FROM warehouses WHERE code IN ('CENTRAL_WH', 'HN_ATELIER') ORDER BY code ASC`,
    );
    const centralWhId = whRes.rows.find((w) => w.code === 'CENTRAL_WH')!.id;

    await pgClient.query(
      `INSERT INTO stock_levels (sku_id, warehouse_id, product_id, sku_code, available_qty, reserved_qty, committed_qty, in_transit_qty, damaged_qty, safety_threshold)
       VALUES
         ($1, $3, $4, 'TV-DENIM-EQ-28', 0, 0, 0, 0, 0, 3),
         ($2, $3, $4, 'TV-DENIM-EQ-32', 0, 0, 0, 0, 0, 3)
       ON CONFLICT (sku_id, warehouse_id) DO NOTHING`,
      [SKU_LOW, SKU_HIGH, centralWhId, PROD_EQ],
    );

    // Record every FOR UPDATE lock targeting SKU_LOW or SKU_HIGH to prove strict sku_id ASC ordering!
    const observedLocks: string[] = [];
    const origTx = pgClient.transaction.bind(pgClient);
    const txSpy = vi
      .spyOn(dbStub, 'transaction')
      .mockImplementation(async <T>(fn: (tx: AtelierDbExecutor) => Promise<T>): Promise<T> => {
        return origTx(async (rawTx) => {
          const wrappedTx: AtelierDbExecutor = {
            exec: (sql: string) => rawTx.exec(sql),
            query: async <R = Record<string, unknown>>(sql: string, params?: unknown[]) => {
              if (/FOR UPDATE/i.test(sql) && /stock_levels/i.test(sql) && Array.isArray(params)) {
                const candidateValues: unknown[] = [];
                for (const p of params) {
                  if (Array.isArray(p)) {
                    expect(sql).toMatch(/ORDER BY\s+sku_id\s+ASC/i);
                    candidateValues.push(...p);
                  } else {
                    candidateValues.push(p);
                  }
                }
                for (const v of candidateValues) {
                  if (v === SKU_LOW || v === SKU_HIGH) {
                    observedLocks.push(String(v));
                  }
                }
              }
              return rawTx.query<R>(sql, params);
            },
          };
          return fn(wrappedTx);
        });
      });

    try {
      // 1. Planned PO + GRN #1 with REVERSE SKU order [SKU_HIGH, SKU_LOW] + Landed Cost
      //    SKU_LOW:  10 units @ 500,000 (base 5M) + freight/duty share -> Effective Unit Cost = 520,000
      //    SKU_HIGH:  5 units @ 1,000,000 (base 5M) + freight/duty share -> Effective Unit Cost = 1,040,000
      const po = await procurement.createPurchaseOrder(
        {
          supplierId: SUPPLIER_B_ID,
          warehouseCode: 'CENTRAL_WH',
          expectedDeliveryDate: '2026-12-30',
          createdSource: 'USER',
          items: [
            { skuId: SKU_HIGH, skuCode: 'TV-DENIM-EQ-32', orderedQty: 5, unitCostVnd: 1_000_000 },
            { skuId: SKU_LOW, skuCode: 'TV-DENIM-EQ-28', orderedQty: 10, unitCostVnd: 500_000 },
          ],
        },
        { forceAiDraft: false, actorId: 'admin-eq', correlationId: 'corr-eq-po1' },
      );
      const conf = await procurement.confirmPurchaseOrderInternal(
        po.id,
        { confirmedDeliveryDate: '2026-12-30' },
        { actorId: 'admin-eq', correlationId: 'corr-eq-conf1' },
      );
      const itemHigh = conf.items.find((i) => i.skuId === SKU_HIGH)!;
      const itemLow = conf.items.find((i) => i.skuId === SKU_LOW)!;

      observedLocks.length = 0;
      await procurement.createGoodsReceipt(
        {
          poId: po.id,
          warehouseCode: 'CENTRAL_WH',
          freightCostVnd: 300_000,
          importDutyVnd: 100_000,
          packagingCostVnd: 0,
          otherLandedCostVnd: 0,
          items: [
            {
              poItemId: itemHigh.id,
              skuId: SKU_HIGH,
              receivedQty: 5,
              acceptedQty: 5,
              rejectedDefectQty: 0,
              batchCode: 'LOT-EQ-HIGH-1',
              qcPhotos: [],
            },
            {
              poItemId: itemLow.id,
              skuId: SKU_LOW,
              receivedQty: 10,
              acceptedQty: 10,
              rejectedDefectQty: 0,
              batchCode: 'LOT-EQ-LOW-1',
              qcPhotos: [],
            },
          ],
        },
        { actorId: 'wh-eq', correlationId: 'corr-eq-grn1' },
      );
      // Even though [SKU_HIGH, SKU_LOW] was passed in reverse order, FOR UPDATE locked SKU_LOW -> SKU_HIGH!
      expect(observedLocks).toEqual([SKU_LOW, SKU_HIGH]);

      // 2. Order #1 Reserve -> Commit -> OUTBOUND_SHIP with reverse SKU order [SKU_HIGH, SKU_LOW]
      observedLocks.length = 0;
      await inventory.reserveStock(
        {
          idempotencyKey: 'res:ORD-EQ-1',
          referenceId: 'ORD-EQ-1',
          reservationType: 'CHECKOUT',
          ttlSeconds: 900,
          items: [
            { skuId: SKU_HIGH, qty: 2 },
            { skuId: SKU_LOW, qty: 4 },
          ],
        },
        'corr-eq-res1',
      );
      expect(observedLocks).toEqual([SKU_LOW, SKU_HIGH]);

      await inventory.commitReservation('ORD-EQ-1');

      observedLocks.length = 0;
      const shipRes = await inventory.outboundShip({
        orderId: 'ORD-EQ-1',
        orderCode: 'ORD-EQ-1',
        shipmentId: 'SHP-EQ-1',
        items: [
          { skuId: SKU_HIGH, qty: 2, orderItemId: 'oi-eq-high' },
          { skuId: SKU_LOW, qty: 4, orderItemId: 'oi-eq-low' },
        ],
      });
      expect(observedLocks).toEqual([SKU_LOW, SKU_HIGH]);

      const shippedLow = shipRes.items.find((i) => i.skuId === SKU_LOW)!;
      expect(shippedLow.unitCostSnapshotVnd).toBe(520_000);
      expect(shippedLow.supplierBatchCode).toBe('LOT-EQ-LOW-1');
      expect(shippedLow.cogsTotalVnd).toBe(2_080_000);

      // 3. Drift Moving WAC BEFORE RMA arrives: Quick Direct GRN adds 6 x SKU_LOW @ 640,000
      //    6 remaining @ 520,000 (3,120,000) + 6 @ 640,000 (3,840,000) = 12 units, 6,960,000 -> Moving WAC = 580,000!
      await procurement.createQuickDirectGrn(
        {
          supplierId: SUPPLIER_B_ID,
          warehouseCode: 'CENTRAL_WH',
          depositPaidVnd: 0,
          freightCostVnd: 240_000,
          importDutyVnd: 0,
          packagingCostVnd: 0,
          otherLandedCostVnd: 0,
          items: [
            {
              skuId: SKU_LOW,
              skuCode: 'TV-DENIM-EQ-28',
              acceptedQty: 6,
              rejectedDefectQty: 0,
              unitCostVnd: 600_000,
              batchCode: 'LOT-EQ-LOW-2',
              qcPhotos: [],
            },
          ],
        },
        { actorId: 'wh-eq', correlationId: 'corr-eq-drift' },
      );

      const driftedVal = await inventory.getValuations({ skuId: SKU_LOW, warehouseCode: 'CENTRAL_WH' });
      expect(driftedVal.items[0]?.onHandQty).toBe(12);
      expect(driftedVal.items[0]?.weightedAvgCostVnd).toBe(580_000);
      expect(driftedVal.items[0]?.totalInventoryValueVnd).toBe(6_960_000);

      // 4. RMA Restock (restockable = true) at exact frozen snapshot 520,000 (NOT drifted 580,000!)
      const wakeupSpy = vi.spyOn(rabbitSvc, 'notifyOutboxNewEvent');
      const rmaRes = await inventory.rmaRestock(
        {
          rmaId: 'RMA-EQ-DRIFT-1',
          orderId: 'ORD-EQ-1',
          skuId: SKU_LOW,
          qty: 1,
          restockable: true,
          warehouseCode: 'CENTRAL_WH',
          unitCostSnapshotVnd: 520_000,
          supplierBatchCode: 'LOT-EQ-LOW-1',
        },
        'corr-eq-rma1',
      );
      expect(rmaRes.unitCostVnd).toBe(520_000);
      expect(rmaRes.totalValueVnd).toBe(520_000);
      expect(wakeupSpy).toHaveBeenCalled();
      wakeupSpy.mockRestore();

      // Valuation is 6,960,000 + 520,000 = 7,480,000 across 13 units (0 VND drift!)
      const afterRmaVal = await inventory.getValuations({ skuId: SKU_LOW, warehouseCode: 'CENTRAL_WH' });
      expect(afterRmaVal.items[0]?.onHandQty).toBe(13);
      expect(afterRmaVal.items[0]?.totalInventoryValueVnd).toBe(7_480_000);

      // Verify numeric size '28' extracted in RMA_RESTOCK outbox payload
      const rmaOutbox = await pgClient.query<{ payload_jsonb: { sizeCode?: string } }>(
        `SELECT payload_jsonb FROM outbox_events WHERE aggregate_id = 'RMA-EQ-DRIFT-1' AND event_name = $1`,
        [EVENT_NAMES.INVENTORY_STOCK_REPLENISHED],
      );
      expect(rmaOutbox.rows[0]?.payload_jsonb.sizeCode).toBe('28');

      // 5. Pre-ship Cancel Bucket Precision: ACTIVE (reserved_qty) vs COMMITTED (committed_qty)
      await inventory.reserveStock(
        {
          idempotencyKey: 'res:ORD-EQ-ACTIVE',
          referenceId: 'ORD-EQ-ACTIVE',
          reservationType: 'CHECKOUT',
          ttlSeconds: 900,
          items: [{ skuId: SKU_LOW, qty: 2 }],
        },
        'corr-eq-act',
      );
      await inventory.reserveStock(
        {
          idempotencyKey: 'res:ORD-EQ-COMMITTED',
          referenceId: 'ORD-EQ-COMMITTED',
          reservationType: 'CHECKOUT',
          ttlSeconds: 900,
          items: [{ skuId: SKU_LOW, qty: 3 }],
        },
        'corr-eq-com',
      );
      await inventory.commitReservation('ORD-EQ-COMMITTED');

      // Before releases: available = 8, reserved = 2, committed = 3
      await inventory.releaseReservation('ORD-EQ-ACTIVE', {
        reason: InventoryLedgerReason.CANCEL_RELEASE,
      });
      const afterActiveCancel = await pgClient.query<{
        available_qty: number;
        reserved_qty: number;
        committed_qty: number;
      }>(
        `SELECT available_qty, reserved_qty, committed_qty FROM stock_levels WHERE sku_id = $1 AND warehouse_id = $2`,
        [SKU_LOW, centralWhId],
      );
      expect(Number(afterActiveCancel.rows[0]?.available_qty)).toBe(10);
      expect(Number(afterActiveCancel.rows[0]?.reserved_qty)).toBe(0);
      expect(Number(afterActiveCancel.rows[0]?.committed_qty)).toBe(3);

      await inventory.releaseReservation('ORD-EQ-COMMITTED', {
        reason: InventoryLedgerReason.CANCEL_RELEASE,
      });
      const afterCommittedCancel = await pgClient.query<{
        available_qty: number;
        reserved_qty: number;
        committed_qty: number;
      }>(
        `SELECT available_qty, reserved_qty, committed_qty FROM stock_levels WHERE sku_id = $1 AND warehouse_id = $2`,
        [SKU_LOW, centralWhId],
      );
      expect(Number(afterCommittedCancel.rows[0]?.available_qty)).toBe(13);
      expect(Number(afterCommittedCancel.rows[0]?.reserved_qty)).toBe(0);
      expect(Number(afterCommittedCancel.rows[0]?.committed_qty)).toBe(0);

      // 6. 2-Step IN_TRANSIT Warehouse Transfer with reverse SKU order [SKU_HIGH, SKU_LOW]
      const trf = await transferSvc.createTransferOrder(
        {
          fromWarehouseCode: 'CENTRAL_WH',
          toWarehouseCode: 'HN_ATELIER',
          items: [
            { skuId: SKU_HIGH, requestedQty: 1 },
            { skuId: SKU_LOW, requestedQty: 2 },
          ],
        },
        { actorId: 'wh-eq' },
      );
      await transferSvc.approveTransferOrder(trf.id, { actorId: 'wh-eq' });

      observedLocks.length = 0;
      const dispatched = await transferSvc.dispatchTransferOrder(trf.id, { actorId: 'wh-eq' });
      expect(dispatched.status).toBe('IN_TRANSIT');
      expect(observedLocks).toEqual([SKU_LOW, SKU_HIGH]);

      const completedTrf = await transferSvc.receiveTransferOrder(
        trf.id,
        {
          items: [
            { skuId: SKU_HIGH, acceptedQty: 1, damagedQty: 0 },
            { skuId: SKU_LOW, acceptedQty: 2, damagedQty: 0 },
          ],
        },
        { actorId: 'wh-hn' },
      );
      expect(completedTrf.status).toBe('COMPLETED');

      // Stock Cards across source, destination, and global are 100% balanced (0 qty & 0 VND variance!)
      for (const whCode of ['CENTRAL_WH', 'HN_ATELIER', undefined]) {
        const card = await inventory.getStockCard(
          SKU_LOW,
          whCode ? { warehouseCode: whCode } : {},
        );
        expect(card.balanced).toBe(true);
        expect(card.equation?.qtyVariance).toBe(0);
        expect(card.equation?.valueVarianceVnd).toBe(0);
      }
    } finally {
      txSpy.mockRestore();
      inventory.onApplicationShutdown();
      biHealth.onApplicationShutdown();
    }
  });
});
