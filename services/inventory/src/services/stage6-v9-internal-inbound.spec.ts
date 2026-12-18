import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  InboundMode,
  Permission,
  PurchaseOrderStatus,
  Role,
  SupplierInvoiceDocType,
  SupplierPayableStatus,
  SupplierPaymentType,
  SupplierTaxType,
  hasPermission,
  isLayer5RestrictedFieldKey,
} from '@atelier/contracts';
import { createIsolatedPgClient, type AtelierDbClient } from '@atelier/db-client';
import type { InventoryConfig } from '../config/env';
import { seedInventoryDatabase, SUPPLIER_A_ID, SUPPLIER_B_ID } from '../db/seed';
import type { InventoryDatabaseService } from '../infra/database.service';
import type { InventoryRabbitMqService } from '../infra/rabbitmq.service';
import type { InventoryRedisService } from '../infra/redis.service';
import { B2bFinanceService } from './b2b-finance.service';
import { B2bSourcingService } from './b2b-sourcing.service';
import { ProcurementService } from './procurement.service';

describe('Stage 6 v9.0 Internal-Led Inbound ERP E2E (Real PGlite)', () => {
  let pgClient: AtelierDbClient;
  let tempRoot: string;
  let procurement: ProcurementService;
  let sourcing: B2bSourcingService;
  let finance: B2bFinanceService;
  let sampleSkuId: string;
  let sampleSkuCode: string;

  beforeAll(async () => {
    const uniqueName = `inv_s6v9_${crypto.randomBytes(4).toString('hex')}`;
    const tempBase =
      process.env.TEMP || path.resolve(__dirname, '../../../../.project-data/tmp');
    pgClient = await createIsolatedPgClient({
      databaseUrl: `postgresql://svc_inventory:test@127.0.0.1:5432/${uniqueName}`,
      dbName: uniqueName,
      forcePglite: true,
      dataDirRoot: tempBase,
    });
    tempRoot = pgClient.dataDir ?? path.join(tempBase, uniqueName);
    const schemaSql = fs.readFileSync(path.join(__dirname, '../db/schema.sql'), 'utf8');
    // Run schema.sql twice to prove 100% idempotency on existing databases
    await pgClient.exec(schemaSql);
    await pgClient.exec(schemaSql);
    await seedInventoryDatabase(pgClient);

    const dbStub = {
      query: pgClient.query.bind(pgClient),
      exec: pgClient.exec.bind(pgClient),
      transaction: pgClient.transaction.bind(pgClient),
    } as unknown as InventoryDatabaseService;
    const redisStub = {
      setStockAvailable: async () => undefined,
      getStockAvailable: async () => null,
    } as unknown as InventoryRedisService;
    const rabbitStub = {
      publishDomainEvent: async () => true,
    } as unknown as InventoryRabbitMqService;
    const configStub = {
      authCustomerServiceUrl: '',
      notifyReviewServiceUrl: '',
      catalogServiceUrl: '',
      internalServiceSecret: 'test-secret',
    } as unknown as InventoryConfig;

    procurement = new ProcurementService(configStub, dbStub, redisStub, rabbitStub);
    sourcing = new B2bSourcingService(dbStub);
    finance = new B2bFinanceService(dbStub);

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

  it('enforces Stage 6 v9.0 RBAC (procurement.inbound.manage) and Layer-5 redaction keys', () => {
    expect(hasPermission(Role.SUPER_ADMIN, Permission.PROCUREMENT_INBOUND_MANAGE)).toBe(true);
    expect(hasPermission(Role.WAREHOUSE_MANAGER, Permission.PROCUREMENT_INBOUND_MANAGE)).toBe(true);
    expect(hasPermission(Role.ORDER_STAFF, Permission.PROCUREMENT_INBOUND_MANAGE)).toBe(false);
    expect(hasPermission(Role.CATALOG_AI_OPERATOR, Permission.PROCUREMENT_INBOUND_MANAGE)).toBe(false);
    expect(hasPermission(Role.CUSTOMER, Permission.PROCUREMENT_INBOUND_MANAGE)).toBe(false);

    expect(isLayer5RestrictedFieldKey('deposit_deducted_vnd')).toBe(true);
    expect(isLayer5RestrictedFieldKey('depositDeductedVnd')).toBe(true);
    expect(isLayer5RestrictedFieldKey('balance_due_vnd')).toBe(true);
    expect(isLayer5RestrictedFieldKey('debit_offset_vnd')).toBe(true);
    expect(isLayer5RestrictedFieldKey('moq_unit_cost_vnd')).toBe(true);
  });

  it('Mode 1 (Planned PO): MOQ auto-quote -> Zalo Sheet PDF -> PO_SENT_ZALO -> PO_CONFIRMED (deposit + Zalo proof) -> po_revisions -> GRN with deposit offset', async () => {
    await sourcing.upsertSupplierCatalogItem(SUPPLIER_B_ID, {
      skuId: sampleSkuId,
      moq: 10,
      baseUnitCostVnd: 520_000,
      priceTiers: [
        { minQty: 10, maxQty: 49, unitCostVnd: 500_000 },
        { minQty: 50, maxQty: null, unitCostVnd: 450_000 },
      ],
    });

    const quote = await procurement.quoteSupplierMoqPrice(SUPPLIER_B_ID, sampleSkuId, 60);
    expect(quote.source).toBe('PRICE_TIER');
    expect(quote.matchedTierMinQty).toBe(50);
    expect(quote.unitCostVnd).toBe(450_000);

    // Create Planned PO with unitCostVnd=0 -> backend resolves MOQ tier 450,000đ automatically
    const po = await procurement.createPurchaseOrder(
      {
        supplierId: SUPPLIER_B_ID,
        warehouseCode: 'CENTRAL_WH',
        expectedDeliveryDate: '2026-12-20',
        createdSource: 'USER',
        items: [{ skuId: sampleSkuId, skuCode: sampleSkuCode, orderedQty: 50, unitCostVnd: 0 }],
      },
      { forceAiDraft: false, actorId: 'admin-1', correlationId: 'corr-po-1' },
    );
    expect(po.inboundMode).toBe(InboundMode.PLANNED_PO);
    expect(po.supplierTaxType).toBe(SupplierTaxType.HOUSEHOLD_WORKSHOP);
    expect(po.items[0]!.unitCostVnd).toBe(450_000);
    expect(po.totalAmountVnd).toBe(22_500_000);

    // Export Zalo Sheet PDF (genuine %PDF-1.4 with Color x Size Matrix)
    const zaloPdf = await procurement.buildPoZaloSheetPdf(po.id);
    expect(zaloPdf.filename).toContain(po.poNumber);
    const pdfText = zaloPdf.pdfBuffer.toString('utf8');
    expect(pdfText.startsWith('%PDF-1.4')).toBe(true);
    expect(pdfText).toContain('PHIEU DAT HANG XUONG');
    expect(pdfText).toContain('MA TRAN MAU x SIZE');

    // Mark sent Zalo -> Confirm internal with Zalo proof + 5,000,000đ deposit
    const sent = await procurement.markPoSentZalo(po.id, { actorId: 'admin-1' });
    expect(sent.status).toBe(PurchaseOrderStatus.PO_SENT_ZALO);

    const confirmed = await procurement.confirmPurchaseOrderInternal(
      po.id,
      {
        confirmedDeliveryDate: '2026-12-19',
        zaloConfirmProofUrl: 'https://minio.local/zalo-proof-po1.jpg',
        carrierTrackingNote: 'Xe xưởng giao thẳng kho Hà Nội',
        depositPaidVnd: 5_000_000,
        note: 'Chủ xưởng đã chốt qua Zalo',
      },
      { actorId: 'admin-1', correlationId: 'corr-po-1' },
    );
    expect(confirmed.status).toBe(PurchaseOrderStatus.PO_CONFIRMED);
    expect(confirmed.depositPaidVnd).toBe(5_000_000);
    expect(confirmed.zaloConfirmProofUrl).toBe('https://minio.local/zalo-proof-po1.jpg');

    // Internal revision audit (before_jsonb / after_jsonb / proof_url)
    const rev = await procurement.createInternalPoRevision(
      po.id,
      {
        reason: 'Xưởng xác nhận giao sớm hơn 1 ngày',
        proofUrl: 'https://minio.local/zalo-rev2.jpg',
        expectedDeliveryDate: '2026-12-18',
      },
      { actorId: 'admin-1' },
    );
    expect(rev.revisionNo).toBe(2);
    const revRows = await pgClient.query<{ before_jsonb: unknown; after_jsonb: unknown; proof_url: string }>(
      'SELECT before_jsonb, after_jsonb, proof_url FROM po_revisions WHERE id = $1',
      [rev.revisionId],
    );
    expect(revRows.rows[0]?.proof_url).toBe('https://minio.local/zalo-rev2.jpg');
    expect(revRows.rows[0]?.before_jsonb).toBeTruthy();
    expect(revRows.rows[0]?.after_jsonb).toBeTruthy();

    // Receive GRN: 48 accepted + 2 damaged -> deposit 5,000,000đ automatically deducted from AP
    const grn = await procurement.createGoodsReceipt(
      {
        poId: po.id,
        warehouseCode: 'CENTRAL_WH',
        carrierReceiptPhotoUrl: 'https://minio.local/carrier-receipt.jpg',
        freightCostVnd: 480_000,
        importDutyVnd: 0,
        packagingCostVnd: 0,
        otherLandedCostVnd: 0,
        items: [
          {
            poItemId: confirmed.items[0]!.id,
            skuId: sampleSkuId,
            receivedQty: 50,
            acceptedQty: 48,
            rejectedDefectQty: 2,
            batchCode: 'LOT-HH-01',
            defectReasonCode: 'STITCH_DEFECT',
            qcPhotos: ['https://minio.local/qc-defect-1.jpg'],
          },
        ],
      },
      { actorId: 'wh-1', correlationId: 'corr-grn-1' },
    );
    expect(grn.carrierReceiptPhotoUrl).toBe('https://minio.local/carrier-receipt.jpg');
    expect(grn.payableAmountVnd).toBe(48 * 450_000); // 21,600,000

    // Household Workshop Legal Reconciliation (INTERNAL_STATEMENT 0% VAT, NO XML required)
    const hhStmt = await finance.generateInternalStatement(
      { poId: po.id, grnId: grn.id, autoApprove: true },
      { actorId: 'acc-1' },
    );
    expect(hhStmt.invoice.docType).toBe(SupplierInvoiceDocType.INTERNAL_STATEMENT);
    expect(hhStmt.invoice.vatAmountVnd).toBe(0);
    expect(hhStmt.matchResult.matched).toBe(true);
    expect(hhStmt.matchResult.payableStatus).toBe(SupplierPayableStatus.AP_APPROVED);

    const stmtPdf = await finance.buildInternalStatementPdf(hhStmt.invoice.id);
    expect(stmtPdf.pdfBuffer.toString('utf8').startsWith('%PDF-1.4')).toBe(true);
    expect(stmtPdf.pdfBuffer.toString('utf8')).toContain('BANG KE DOI SOAT TIEN HANG');

    // RTV for the 2 damaged units -> deducts damaged_qty (OUTBOUND_RTV), creates Debit Note (900,000đ), printable RTV slip PDF
    const rtv = await finance.createRtv(
      {
        supplierId: SUPPLIER_B_ID,
        poId: po.id,
        grnId: grn.id,
        warehouseCode: 'CENTRAL_WH',
        reason: 'Trả lại 2 sản phẩm lỗi đường may',
        items: [
          {
            skuId: sampleSkuId,
            qty: 2,
            unitCostVnd: 450_000,
            defectReasonCode: 'STITCH_DEFECT',
          },
        ],
      },
      { actorId: 'wh-1' },
    );
    await finance.approveRtv(rtv.id, { actorId: 'wh-1' });
    const shippedRtv = await finance.shipRtv(
      rtv.id,
      { carrierName: 'Xe xưởng thu hồi', payableId: grn.payableId! },
      { actorId: 'wh-1' },
    );
    expect(shippedRtv.debitNote.amountVnd).toBe(900_000);
    // Balance = 21,600,000 - 5,000,000 (deposit) - 900,000 (RTV debit) = 15,700,000
    expect(shippedRtv.updatedPayable?.balanceDueVnd).toBe(15_700_000);

    const rtvSlipPdf = await finance.buildRtvSlipPdf(rtv.id);
    expect(rtvSlipPdf.pdfBuffer.toString('utf8').startsWith('%PDF-1.4')).toBe(true);
    expect(rtvSlipPdf.pdfBuffer.toString('utf8')).toContain('PHIEU XUAT TRA HANG LOI');

    // Dynamic VietQR check (EMVCo + ISO QR SVG + exact balance formula)
    const vietQr = await finance.getPayableVietQr(grn.payableId!);
    expect(vietQr.bankBin).toBe('970407');
    expect(vietQr.amountVnd).toBe(15_700_000);
    expect(vietQr.transferContent).toBe(`TT ${po.poNumber}`);
    expect(vietQr.emvQrPayload).toContain('A000000727');
    expect(vietQr.qrSvg.startsWith('<svg')).toBe(true);
    expect(vietQr.balanceFormula.depositDeductedVnd).toBe(5_000_000);
    expect(vietQr.balanceFormula.debitOffsetVnd).toBe(900_000);
    expect(vietQr.balanceFormula.balanceDueVnd).toBe(15_700_000);

    // Record 2 payments with UNC paymentAdviceUrl -> PARTIALLY_PAID -> PAID + auto SLA update
    const pay1 = await finance.recordPayableInstallment(grn.payableId!, {
      amountVnd: 10_000_000,
      paymentType: SupplierPaymentType.INSTALLMENT,
      bankReference: 'TCB-UNC-001',
      paymentAdviceUrl: 'https://minio.local/unc-001.jpg',
      actorId: 'acc-1',
    });
    expect(pay1.installment.paymentType).toBe(SupplierPaymentType.INSTALLMENT);
    expect(pay1.payable.status).toBe(SupplierPayableStatus.PARTIALLY_PAID);
    expect(pay1.payable.balanceDueVnd).toBe(5_700_000);

    const pay2 = await finance.recordPayableInstallment(grn.payableId!, {
      amountVnd: 5_700_000,
      paymentType: SupplierPaymentType.FINAL_SETTLEMENT,
      bankReference: 'TCB-UNC-002',
      paymentAdviceUrl: 'https://minio.local/unc-002.jpg',
      actorId: 'acc-1',
    });
    expect(pay2.payable.status).toBe(SupplierPayableStatus.PAID);
    expect(pay2.payable.balanceDueVnd).toBe(0);

    const slaRes = await pgClient.query<{ computed_tier: string }>(
      'SELECT computed_tier FROM supplier_sla_snapshots WHERE supplier_id = $1 ORDER BY computed_at DESC LIMIT 1',
      [SUPPLIER_B_ID],
    );
    expect(slaRes.rows.length).toBeGreaterThan(0);
    expect(['A', 'B', 'C', 'D']).toContain(slaRes.rows[0]!.computed_tier);
  });

  it('Mode 2 (Quick Direct GRN): 1 atomic PostgreSQL tx auto-creates DIRECT_GRN PO (COMPLETED) + GRN + Moving WAC + FIFO Cost Lot + Payable', async () => {
    const beforeStock = await pgClient.query<{ available_qty: number }>(
      `SELECT sl.available_qty FROM stock_levels sl
       INNER JOIN warehouses w ON w.id = sl.warehouse_id
       WHERE sl.sku_id = $1 AND w.code = 'CENTRAL_WH' LIMIT 1`,
      [sampleSkuId],
    );
    const prevAvail = Number(beforeStock.rows[0]?.available_qty ?? 0);

    const res = await procurement.createQuickDirectGrn(
      {
        supplierId: SUPPLIER_A_ID,
        warehouseCode: 'CENTRAL_WH',
        carrierTrackingNote: 'Lấy sỉ chợ Ninh Hiệp giao thẳng',
        carrierReceiptPhotoUrl: 'https://minio.local/ninh-hiep-bill.jpg',
        depositPaidVnd: 1_000_000,
        freightCostVnd: 200_000,
        importDutyVnd: 0,
        packagingCostVnd: 0,
        otherLandedCostVnd: 0,
        note: 'Nhập nhanh lô hàng phụ kiện tháng 12',
        items: [
          {
            skuId: sampleSkuId,
            skuCode: sampleSkuCode,
            acceptedQty: 20,
            rejectedDefectQty: 1,
            unitCostVnd: 400_000,
            batchCode: 'LOT-QGRN-TEST-01',
            defectReasonCode: 'FABRIC_STAIN',
            qcPhotos: [],
          },
        ],
      },
      { actorId: 'wh-1', correlationId: 'corr-qgrn-1' },
    );

    expect(res.purchaseOrder.inboundMode).toBe(InboundMode.DIRECT_GRN);
    expect(res.purchaseOrder.status).toBe(PurchaseOrderStatus.COMPLETED);
    expect(res.goodsReceipt.totalAcceptedQty).toBe(20);
    expect(res.goodsReceipt.totalRejectedQty).toBe(1);
    expect(res.payable.amountPayableVnd).toBe(8_000_000);
    expect(res.payable.depositDeductedVnd).toBe(1_000_000);
    expect(res.payable.balanceDueVnd).toBe(7_000_000);
    expect(res.payable.status).toBe(SupplierPayableStatus.PENDING_RECONCILE);

    const afterStock = await pgClient.query<{ available_qty: number }>(
      `SELECT sl.available_qty FROM stock_levels sl
       INNER JOIN warehouses w ON w.id = sl.warehouse_id
       WHERE sl.sku_id = $1 AND w.code = 'CENTRAL_WH' LIMIT 1`,
      [sampleSkuId],
    );
    expect(Number(afterStock.rows[0]?.available_qty ?? 0)).toBe(prevAvail + 20);

    // Verify FIFO Cost Lot created with Landed Cost = 400,000 + (200,000 / 20) = 410,000đ
    const lotRes = await pgClient.query<{ initial_qty: number; landed_unit_cost_vnd: string }>(
      'SELECT initial_qty, landed_unit_cost_vnd FROM inventory_cost_lots WHERE batch_code = $1 LIMIT 1',
      ['LOT-QGRN-TEST-01'],
    );
    expect(Number(lotRes.rows[0]?.initial_qty)).toBe(20);
    expect(Number(lotRes.rows[0]?.landed_unit_cost_vnd)).toBe(410_000);
  });
});
