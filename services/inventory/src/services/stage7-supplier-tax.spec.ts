import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ErrorCode,
  PurchaseOrderCreatedSource,
  SupplierInvoiceDtoSchema,
  WarehouseType,
} from '@atelier/contracts';
import {
  createIsolatedPgClient,
  type AtelierDbClient,
} from '@atelier/db-client';
import type { InventoryConfig } from '../config/env';
import type { InventoryDatabaseService } from '../infra/database.service';
import type { InventoryRabbitMqService } from '../infra/rabbitmq.service';
import type { InventoryRedisService } from '../infra/redis.service';
import type { Request } from 'express';
import { AdminB2bProcurementController } from '../controllers/b2b-procurement.controller';
import { B2bFinanceService } from './b2b-finance.service';
import type { B2bSourcingService } from './b2b-sourcing.service';
import { ProcurementService } from './procurement.service';

const SUP_ID = '71111111-1111-4111-8111-111111111101';
const WH_CENTRAL_ID = '73333333-3333-4333-8333-333333333301';
const SKU_SILK = '74444444-4444-4444-8444-444444444401';
const PROD_SILK = '75555555-5555-4555-8555-555555555501';

function buildSampleTT78Xml(params: {
  sellerTaxCode: string;
  subtotalBeforeVatVnd: number;
  vatAmountVnd: number;
  grandTotalVnd: number;
  invoiceNumber?: string;
}): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<HDon>
  <DLHDon Id="ID1">
    <TTChung>
      <PBan>2.0.1</PBan>
      <THDon>HÓA ĐƠN GIÁ TRỊ GIA TĂNG</THDon>
      <KHMSHDon>1</KHMSHDon>
      <KHHDon>1C26TAA</KHHDon>
      <SHDon>${params.invoiceNumber ?? '00000101'}</SHDon>
      <NLap>2026-12-01</NLap>
      <DVTTe>VND</DVTTe>
      <HTTToan>CK</HTTToan>
    </TTChung>
    <NDHDon>
      <NBan>
        <Ten>Cty TNHH Dệt Kim Kỹ Thuật Nam A</Ten>
        <MST>${params.sellerTaxCode}</MST>
        <DChi>Bảo Lộc, Lâm Đồng</DChi>
      </NBan>
      <NMua>
        <Ten>Công ty TNHH TryVibe Fashion Atelier</Ten>
        <MST>0109998888</MST>
        <DChi>18 Phan Đình Phùng, Ba Đình, Hà Nội</DChi>
      </NMua>
      <DSHHDVu>
        <HHDVu>
          <STT>1</STT>
          <MHHDVu>AT-SILK-S7-M</MHHDVu>
          <THHDVu>Vải Lụa Tơ Tằm Cao Cấp</THHDVu>
          <DVTinh>Chiếc</DVTinh>
          <SLuong>10</SLuong>
          <DGia>${Math.round(params.subtotalBeforeVatVnd / 10)}</DGia>
          <ThTien>${params.subtotalBeforeVatVnd}</ThTien>
          <TSuat>8%</TSuat>
          <TThue>${params.vatAmountVnd}</TThue>
        </HHDVu>
      </DSHHDVu>
      <TToan>
        <TgTCThue>${params.subtotalBeforeVatVnd}</TgTCThue>
        <TgTThue>${params.vatAmountVnd}</TgTThue>
        <TgTTTBSo>${params.grandTotalVnd}</TgTTTBSo>
        <TgTTTBChu>Năm triệu bốn trăm nghìn đồng chẵn</TgTTTBChu>
      </TToan>
    </NDHDon>
  </DLHDon>
  <MCCQT>M1-26-SUP78-00000000001</MCCQT>
  <DSCKS>
    <NBan><Signature>SANDBOX_SIG</Signature></NBan>
  </DSCKS>
</HDon>`;
}

describe('Stage 7 Partner Inbound supplier_invoices MST & TT 78 XML Validation (Real PGlite)', () => {
  const openDbs: Array<{ db: AtelierDbClient; dataDir: string }> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (openDbs.length > 0) {
      const item = openDbs.pop()!;
      await item.db.close();
      fs.rmSync(item.dataDir, { recursive: true, force: true });
    }
  });

  async function setupHarness() {
    const uniqueName = `inv_s7_${crypto.randomBytes(4).toString('hex')}`;
    const tempBase =
      process.env.TEMP || path.resolve(__dirname, '../../../../.project-data/tmp');

    const db = await createIsolatedPgClient({
      databaseUrl: `postgresql://svc_inventory:test@127.0.0.1:5432/${uniqueName}`,
      dbName: uniqueName,
      forcePglite: true,
      dataDirRoot: tempBase,
    });
    const dataDir = db.dataDir ?? path.join(tempBase, uniqueName);
    openDbs.push({ db, dataDir });

    const schemaSql = fs.readFileSync(
      path.resolve(__dirname, '../db/schema.sql'),
      'utf8',
    );
    await db.exec(schemaSql);
    await db.exec(schemaSql);

    await db.query(
      `INSERT INTO warehouses (id, code, name, type, province_code, city, priority, is_active)
       VALUES ($1, 'CENTRAL_WH', 'Kho Tổng Miền Bắc', $2, 'HN', 'Hà Nội', 1, TRUE)`,
      [WH_CENTRAL_ID, WarehouseType.CENTRAL],
    );
    await db.query(
      `INSERT INTO suppliers (
        id, code, name, contact_email, lead_time_days, payment_terms_days, defect_rate_pct,
        status, is_active, legal_name, tax_code, kyc_status, payment_term_code, otif_target_pct, sla_tier
       ) VALUES ($1, 'SUP-S7', 'Xưởng Dệt Kim Kỹ Thuật Nam', 'sup@atelier.local', 5, 30, 0,
         'ACTIVE', TRUE, 'Cty TNHH Dệt Kim Kỹ Thuật Nam A', '5801428910', 'VERIFIED', 'NET_30', 95, 'A')`,
      [SUP_ID],
    );
    await db.query(
      `INSERT INTO stock_levels (sku_id, warehouse_id, product_id, sku_code, available_qty, reserved_qty, committed_qty, in_transit_qty, damaged_qty, safety_threshold)
       VALUES ($1, $2, $3, 'AT-SILK-S7-M', 0, 0, 0, 0, 0, 5)`,
      [SKU_SILK, WH_CENTRAL_ID, PROD_SILK],
    );

    const dbService = {
      isReady: () => true,
      query: db.query.bind(db),
      exec: db.exec.bind(db),
      transaction: db.transaction.bind(db),
    } as unknown as InventoryDatabaseService;
    const redis = {
      atomicReserve: vi.fn(async () => ({ status: 'UNAVAILABLE' as const })),
      atomicRelease: vi.fn(async () => true),
      setStockIfAbsent: vi.fn(async () => true),
      setStockAvailable: vi.fn(async () => true),
    } as unknown as InventoryRedisService;
    const rabbitmq = {
      publishDomainEvent: vi.fn(async () => true),
    } as unknown as InventoryRabbitMqService;
    const config: InventoryConfig = {
      serviceName: '@atelier/inventory',
      boundedContext: 'inventory',
      port: 4004,
      nodeEnv: 'test',
      repoRoot: '.',
      database: {
        envVar: 'INVENTORY_DATABASE_URL',
        url: 'postgresql://localhost/inventory_db',
        configured: false,
        targetDatabase: uniqueName,
        host: '127.0.0.1',
        port: 5432,
      },
      redis: { url: 'redis://127.0.0.1:6379', configured: false },
      rabbitmq: { url: 'amqp://127.0.0.1:5672', configured: false },
      internalServiceSecret: 'test-secret',
      authCustomerServiceUrl: '',
      notifyReviewServiceUrl: '',
      catalogServiceUrl: '',
      allowedOrigins: [],
      expireSweepIntervalMs: 60_000,
      infra: { redisConfigured: false, rabbitmqConfigured: false },
    };

    const procurementService = new ProcurementService(config, dbService, redis, rabbitmq);
    const financeService = new B2bFinanceService(dbService);

    // Seed an approved + received PO (10 units x 500,000 = 5,000,000 VND)
    const po = await procurementService.createPurchaseOrder(
      {
        supplierId: SUP_ID,
        warehouseCode: 'CENTRAL_WH',
        expectedDeliveryDate: '2026-12-10',
        createdSource: PurchaseOrderCreatedSource.USER,
        items: [
          {
            skuId: SKU_SILK,
            skuCode: 'AT-SILK-S7-M',
            productName: 'Vải Lụa Tơ Tằm Cao Cấp',
            orderedQty: 10,
            unitCostVnd: 500_000,
          },
        ],
      },
      { forceAiDraft: false, actorId: 'admin-1', correlationId: 's7-po' },
    );
    await procurementService.confirmPurchaseOrderInternal(
      po.id,
      { confirmedDeliveryDate: '2026-12-10' },
      { actorId: 'admin-1', correlationId: 's7-po-confirm' },
    );
    const grn = await procurementService.createGoodsReceipt(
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
            skuId: SKU_SILK,
            receivedQty: 10,
            acceptedQty: 10,
            rejectedDefectQty: 0,
            batchCode: 'BATCH-S7-01',
          },
        ],
      },
      { actorId: 'wh-1', correlationId: 's7-grn' },
    );

    return { db, financeService, poId: po.id, poItemId: po.items[0]!.id, grnId: grn.id };
  }

  it('rejects malformed MST with 400 Bad Request and persists VALID / MISMATCH / INVALID / NOT_PROVIDED TT 78 XML validation results', async () => {
    const { financeService, poId, poItemId, grnId } = await setupHarness();

    // 1. Malformed taxCode -> 400 Bad Request
    await expect(
      financeService.submitSupplierInvoice(SUP_ID, {
        poId,
        grnId,
        invoiceNumber: 'INV-S7-BAD-MST',
        invoiceDate: '2026-12-01',
        taxCode: 'ABC-1234',
        subtotalVnd: 5_000_000,
        vatRatePct: 8,
        vatAmountVnd: 400_000,
        totalAmountVnd: 5_400_000,
      }),
    ).rejects.toMatchObject({
      status: 400,
      code: ErrorCode.VALIDATION_ERROR,
    });

    // 2. Valid MST without XML -> NOT_PROVIDED
    const noXml = await financeService.submitSupplierInvoice(SUP_ID, {
      poId,
      grnId,
      invoiceNumber: 'INV-S7-NO-XML',
      invoiceDate: '2026-12-01',
      taxCode: ' 5801428910 - 001 ',
      subtotalVnd: 5_000_000,
      vatRatePct: 8,
      vatAmountVnd: 400_000,
      totalAmountVnd: 5_400_000,
      lines: [{ poItemId, skuId: SKU_SILK, invoicedQty: 10, unitPriceVnd: 500_000 }],
    });
    expect(SupplierInvoiceDtoSchema.safeParse(noXml.invoice).success).toBe(true);
    expect(noXml.invoice.taxCode).toBe('5801428910-001');
    expect(noXml.invoice.xmlValidationStatus).toBe('NOT_PROVIDED');

    // 3. Valid TT 78 XML matching MST + subtotal + VAT + grandTotal -> VALID
    const validXml = buildSampleTT78Xml({
      sellerTaxCode: '5801428910',
      subtotalBeforeVatVnd: 5_000_000,
      vatAmountVnd: 400_000,
      grandTotalVnd: 5_400_000,
      invoiceNumber: '00000102',
    });
    const validRes = await financeService.submitSupplierInvoice(SUP_ID, {
      poId,
      grnId,
      invoiceNumber: 'INV-S7-XML-VALID',
      invoiceSymbol: '1C26TAA',
      invoiceDate: '2026-12-01',
      taxCode: '5801428910',
      subtotalVnd: 5_000_000,
      vatRatePct: 8,
      vatAmountVnd: 400_000,
      totalAmountVnd: 5_400_000,
      xmlContent: validXml,
      lines: [{ poItemId, skuId: SKU_SILK, invoicedQty: 10, unitPriceVnd: 500_000 }],
    });
    expect(SupplierInvoiceDtoSchema.safeParse(validRes.invoice).success).toBe(true);
    expect(validRes.invoice.xmlValidationStatus).toBe('VALID');
    expect(validRes.invoice.xmlValidation?.mismatches).toEqual([]);
    expect((validRes.invoice.xmlValidation?.extracted as Record<string, unknown>)?.cqtCode).toBe(
      'M1-26-SUP78-00000000001',
    );

    // 4. Valid TT 78 XML with mismatched sellerTaxCode & amounts -> MISMATCH
    const mismatchXml = buildSampleTT78Xml({
      sellerTaxCode: '0109991111',
      subtotalBeforeVatVnd: 6_000_000,
      vatAmountVnd: 480_000,
      grandTotalVnd: 6_480_000,
      invoiceNumber: '00000103',
    });
    const mismatchRes = await financeService.submitSupplierInvoice(SUP_ID, {
      poId,
      grnId,
      invoiceNumber: 'INV-S7-XML-MISMATCH',
      invoiceDate: '2026-12-01',
      taxCode: '5801428910',
      subtotalVnd: 5_000_000,
      vatRatePct: 8,
      vatAmountVnd: 400_000,
      totalAmountVnd: 5_400_000,
      xmlContent: mismatchXml,
    });
    expect(mismatchRes.invoice.xmlValidationStatus).toBe('MISMATCH');
    const mismatches = mismatchRes.invoice.xmlValidation?.mismatches as Array<{ field: string }>;
    expect(mismatches.map((m) => m.field)).toEqual(
      expect.arrayContaining(['sellerTaxCode', 'subtotalBeforeVatVnd', 'vatAmountVnd', 'grandTotalVnd']),
    );

    // 5. Broken TT 78 XML -> INVALID
    const brokenRes = await financeService.submitSupplierInvoice(SUP_ID, {
      poId,
      grnId,
      invoiceNumber: 'INV-S7-XML-INVALID',
      invoiceDate: '2026-12-01',
      taxCode: '5801428910',
      subtotalVnd: 5_000_000,
      vatRatePct: 8,
      vatAmountVnd: 400_000,
      totalAmountVnd: 5_400_000,
      xmlContent: '<HDon><DLHDon><TTChung><DVTTe>USD</DVTTe></TTChung></DLHDon></HDon>',
    });
    expect(brokenRes.invoice.xmlValidationStatus).toBe('INVALID');
    expect(Array.isArray(brokenRes.invoice.xmlValidation?.errors)).toBe(true);
    expect((brokenRes.invoice.xmlValidation?.errors as string[]).length).toBeGreaterThan(0);
  }, 90_000);

  it('DoD #5 (Admin ProcurementTab :3001): uploading TT 78 XML alone auto-parses MST, invoiceNumber, subtotal, VAT and passes 3-Way Match (MATCHED -> AP_APPROVED)', async () => {
    const { financeService, poId, poItemId, grnId } = await setupHarness();
    const controller = new AdminB2bProcurementController(
      {} as unknown as B2bSourcingService,
      financeService,
      { internalServiceSecret: 'test-secret' } as unknown as InventoryConfig,
    );

    const xmlContent = buildSampleTT78Xml({
      sellerTaxCode: '5801428910',
      subtotalBeforeVatVnd: 5_000_000,
      vatAmountVnd: 400_000,
      grandTotalVnd: 5_400_000,
      invoiceNumber: '00000999',
    });

    const mockReq = {
      headers: {
        'x-internal-secret': 'test-secret',
        'x-user-id': 'admin-accountant-01',
        'x-correlation-id': 's7-dod5',
      },
    } as unknown as Request;

    // Submit ONLY poId + grnId + xmlContent + lines — NO manual invoiceNumber/taxCode/subtotalVnd/vatAmountVnd!
    const response = await controller.submitAdminInvoice(
      {
        poId,
        grnId,
        xmlContent,
        lines: [{ poItemId, skuId: SKU_SILK, invoicedQty: 10, unitPriceVnd: 500_000 }],
      },
      mockReq,
    );

    expect(response.data).not.toBeNull();
    const { invoice, matchResult } = response.data!;
    expect(invoice.invoiceNumber).toBe('00000999');
    expect(invoice.invoiceSymbol).toBe('1C26TAA');
    expect(invoice.taxCode).toBe('5801428910');
    expect(invoice.subtotalVnd).toBe(5_000_000);
    expect(invoice.vatAmountVnd).toBe(400_000);
    expect(invoice.totalAmountVnd).toBe(5_400_000);
    expect(invoice.xmlValidationStatus).toBe('VALID');
    expect(matchResult.matchStatus).toBe('MATCHED');
    expect(matchResult.payableStatus).toBe('AP_APPROVED');
  }, 90_000);
});
