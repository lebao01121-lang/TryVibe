import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Request } from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  CanonicalPoStatus,
  InboundMode,
  Permission,
  PurchaseOrderCreatedSource,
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
import { InventoryApiController } from '../controllers/inventory.controller';
import { seedInventoryDatabase, SUPPLIER_A_ID, SUPPLIER_B_ID } from '../../test/fixtures/seed';
import type { InventoryDatabaseService } from '../infra/database.service';
import type { InventoryRabbitMqService } from '../infra/rabbitmq.service';
import type { InventoryRedisService } from '../infra/redis.service';
import { B2bFinanceService } from './b2b-finance.service';
import { B2bSourcingService } from './b2b-sourcing.service';
import { InventoryService } from './inventory.service';
import { ProcurementService } from './procurement.service';
import { WarehouseTransferService } from './warehouse-transfer.service';

describe('Stage 6 v9.0 Internal-Led Inbound ERP E2E (Real PGlite)', () => {
  let pgClient: AtelierDbClient;
  let tempRoot: string;
  let procurement: ProcurementService;
  let sourcing: B2bSourcingService;
  let finance: B2bFinanceService;
  let inventory: InventoryService;
  let inventoryCtrl: InventoryApiController;
  let transferSvc: WarehouseTransferService;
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
    inventory = new InventoryService(configStub, dbStub, redisStub, rabbitStub);
    inventoryCtrl = new InventoryApiController(configStub, inventory);
    transferSvc = new WarehouseTransferService(dbStub, redisStub);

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

  it('Phase C: 6-stage canonicalStatus + frictionless GRN directly from PO_SENT_ZALO + VARIANCE_HOLD-free VietQR AP + 2-step Transfer ONLY + ACID POST /v1/inventory/cycle-count', async () => {
    // 1. 1-step transfer is removed from InventoryApiController; 2-step WarehouseTransferService is canonical
    expect('createTransfer' in (inventoryCtrl as unknown as Record<string, unknown>)).toBe(false);
    expect('createTransfer' in (inventory as unknown as Record<string, unknown>)).toBe(false);

    // 2. PO created as NHAP_AI -> canonicalStatus = PO_DRAFT -> markPoSentZalo -> canonicalStatus = PO_SENT
    const poSent = await procurement.createPurchaseOrder(
      {
        supplierId: SUPPLIER_B_ID,
        warehouseCode: 'CENTRAL_WH',
        expectedDeliveryDate: '2026-12-28',
        createdSource: PurchaseOrderCreatedSource.AI_COPILOT,
        items: [
          { skuId: sampleSkuId, skuCode: sampleSkuCode, orderedQty: 10, unitCostVnd: 350_000 },
        ],
      },
      { forceAiDraft: true, actorId: 'ai', correlationId: 'corr-c-posent' },
    );
    expect(poSent.canonicalStatus).toBe(CanonicalPoStatus.PO_DRAFT);

    const markedSent = await procurement.markPoSentZalo(poSent.id, {
      actorId: 'buyer-1',
      note: 'Đã gửi file PO qua Zalo xưởng',
    });
    expect(markedSent.status).toBe(PurchaseOrderStatus.PO_SENT_ZALO);
    expect(markedSent.canonicalStatus).toBe(CanonicalPoStatus.PO_SENT);

    // Filter listPurchaseOrders by canonical PO_SENT finds PO_SENT_ZALO row!
    const sentList = await procurement.listPurchaseOrders({ status: CanonicalPoStatus.PO_SENT });
    expect(sentList.some((p) => p.id === poSent.id)).toBe(true);

    // 3. Frictionless GRN directly from PO_SENT_ZALO (partial 6/10 -> PARTIAL_GRN, remaining 4/10 -> COMPLETED)
    const grnPart = await procurement.createGoodsReceipt(
      {
        poId: poSent.id,
        warehouseCode: 'CENTRAL_WH',
        freightCostVnd: 0,
        importDutyVnd: 0,
        packagingCostVnd: 0,
        otherLandedCostVnd: 0,
        items: [
          {
            poItemId: markedSent.items[0]!.id,
            skuId: sampleSkuId,
            receivedQty: 6,
            acceptedQty: 6,
            rejectedDefectQty: 0,
            batchCode: 'LOT-PHASE-C-SENT-1',
          },
        ],
      },
      { actorId: 'wh-1', correlationId: 'corr-c-grn1' },
    );
    const poAfterPart = await procurement.getPurchaseOrderById(poSent.id);
    expect(poAfterPart.canonicalStatus).toBe(CanonicalPoStatus.PARTIAL_GRN);

    // Even if payable is put in VARIANCE_HOLD, VietQR + recordPayableInstallment settles directly without blocker!
    await pgClient.query(`UPDATE supplier_payables SET status = 'VARIANCE_HOLD' WHERE id = $1`, [
      grnPart.payableId!,
    ]);
    const qr = await finance.getPayableVietQr(grnPart.payableId!);
    expect(qr.amountVnd).toBe(2_100_000);
    const settled = await finance.recordPayableInstallment(grnPart.payableId!, {
      amountVnd: 2_100_000,
      bankReference: 'TCB-PHASE-C-DIRECT',
      paymentProofImageUrl: '/storage/unc-phase-c.jpg',
      actorId: 'acc-1',
    });
    expect(settled.payable.status).toBe(SupplierPayableStatus.PAID);
    expect(settled.payable.balanceDueVnd).toBe(0);

    // 4. Canonical 2-step Transfer (CENTRAL_WH -> HN_ATELIER) preserves in_transit_qty & FIFO batch
    const trfDraft = await transferSvc.createTransferOrder(
      {
        fromWarehouseCode: 'CENTRAL_WH',
        toWarehouseCode: 'HN_ATELIER',
        note: 'Bổ sung kệ trưng bày Showroom Hà Nội',
        items: [{ skuId: sampleSkuId, skuCode: sampleSkuCode, requestedQty: 2 }],
      },
      { actorId: 'wh-1' },
    );
    await transferSvc.approveTransferOrder(trfDraft.id, { actorId: 'wh-mgr-1' });
    const trfDispatched = await transferSvc.dispatchTransferOrder(trfDraft.id, {
      actorId: 'wh-1',
      note: 'Nội bộ TRF-HN-01',
    });
    expect(trfDispatched.status).toBe('IN_TRANSIT');
    const trfReceived = await transferSvc.receiveTransferOrder(
      trfDraft.id,
      { items: [{ skuId: sampleSkuId, acceptedQty: 2, damagedQty: 0 }] },
      { actorId: 'wh-hn-1' },
    );
    expect(trfReceived.status).toBe('COMPLETED');

    // 5. ACID Batch Cycle-Count via POST /v1/inventory/cycle-count (InventoryApiController.batchCycleCount)
    const skuTwoRes = await pgClient.query<{ sku_id: string; sku_code: string }>(
      `SELECT sku_id, sku_code FROM stock_levels WHERE sku_id <> $1 AND sku_code IS NOT NULL LIMIT 1`,
      [sampleSkuId],
    );
    const secondSku = skuTwoRes.rows[0]!;
    const notifySpy = vi.spyOn(
      inventory as unknown as {
        notifyCatalogAvailabilityChanged: (...args: unknown[]) => Promise<void>;
      },
      'notifyCatalogAvailabilityChanged',
    );

    const mockReq = {
      headers: {
        'x-internal-secret': 'test-secret',
        'x-user-email': 'auditor-wms@tryvibe.vn',
      },
    } as unknown as Request;

    const ccEnvelope = await inventoryCtrl.batchCycleCount(
      {
        warehouseCode: 'HN_ATELIER',
        reason: 'QUARTERLY_CYCLE_COUNT',
        note: 'Kiểm kê thực tế quầy Hà Nội',
        items: [
          { skuId: sampleSkuId, skuCode: sampleSkuCode, countedQty: 0 },
          { skuId: secondSku.sku_id, skuCode: secondSku.sku_code, countedQty: 9 },
        ],
      },
      mockReq,
    );

    expect(ccEnvelope.success).toBe(true);
    expect(ccEnvelope.data?.batchCode).toMatch(/^CC-/);
    expect(ccEnvelope.data?.warehouseCode).toBe('HN_ATELIER');
    expect(ccEnvelope.data?.adjustedCount).toBeGreaterThanOrEqual(1);
    expect(
      ccEnvelope.data?.items.find((it) => it.skuId === sampleSkuId)?.countedQty,
    ).toBe(0);
    expect(
      ccEnvelope.data?.items.find((it) => it.skuId === secondSku.sku_id)?.countedQty,
    ).toBe(9);

    const ledgerCcRes = await pgClient.query<{
      reason: string;
      reason_code: string;
      reference_type: string;
    }>(
      `SELECT reason, reason_code, reference_type FROM inventory_ledger WHERE reference_id = $1`,
      [ccEnvelope.data!.batchCode],
    );
    expect(ledgerCcRes.rows.length).toBe(ccEnvelope.data!.adjustedCount);
    expect(ledgerCcRes.rows[0]).toMatchObject({
      reason: 'ADJUSTMENT',
      reason_code: 'CYCLE_COUNT',
      reference_type: 'CYCLE_COUNT',
    });
    expect(notifySpy).toHaveBeenCalled();
    notifySpy.mockRestore();
  });

  it('Phase D (GAP-05 & GAP-06): 2-step warehouse transfer (dispatch >0->0 & receive 0->>0) and GRN LOW_STOCK->IN_STOCK emit INVENTORY_STOCK_AVAILABILITY_CHANGED & notify catalog inventory-changed', async () => {
    const whRes = await pgClient.query<{ id: string; code: string }>(
      `SELECT id, code FROM warehouses WHERE is_active = TRUE ORDER BY code ASC`,
    );
    expect(whRes.rows.length).toBeGreaterThanOrEqual(2);
    const fromWh = whRes.rows[0]!;
    const toWh = whRes.rows[1]!;

    // Isolate sampleSkuId across all warehouses: 4 units at fromWh (LOW_STOCK <= 5), 0 elsewhere
    await pgClient.query(
      `UPDATE stock_levels
       SET available_qty = CASE WHEN warehouse_id = $2 THEN 4 ELSE 0 END,
           in_transit_qty = 0,
           safety_threshold = 5
       WHERE sku_id = $1`,
      [sampleSkuId, fromWh.id],
    );
    await pgClient.query(
      `DELETE FROM outbox_events WHERE aggregate_id = $1 AND event_name = 'inventory.stock.availability_changed'`,
      [sampleSkuId],
    );

    const dbStub = {
      query: pgClient.query.bind(pgClient),
      exec: pgClient.exec.bind(pgClient),
      transaction: pgClient.transaction.bind(pgClient),
    } as unknown as InventoryDatabaseService;
    const redisStub = {
      setStockAvailable: vi.fn(async () => undefined),
      getStockAvailable: async () => null,
    } as unknown as InventoryRedisService;
    const rabbitStub = {
      publishDomainEvent: async () => true,
      notifyOutboxNewEvent: vi.fn(),
    } as unknown as InventoryRabbitMqService;
    const liveTransferSvc = new WarehouseTransferService(
      dbStub,
      redisStub,
      {
        catalogServiceUrl: '',
        internalServiceSecret: 'test-secret',
      } as unknown as InventoryConfig,
      rabbitStub,
    );
    const transferNotifySpy = vi.spyOn(
      liveTransferSvc as unknown as {
        notifyCatalogAvailabilityChanged: (
          alerts: Array<{ skuId: string; totalAvailable: number; safetyThreshold: number }>,
          corr: string,
        ) => Promise<void>;
      },
      'notifyCatalogAvailabilityChanged',
    );

    const draft = await liveTransferSvc.createTransferOrder({
      fromWarehouseCode: fromWh.code,
      toWarehouseCode: toWh.code,
      items: [{ skuId: sampleSkuId, skuCode: sampleSkuCode, requestedQty: 4 }],
    });
    await liveTransferSvc.approveTransferOrder(draft.id);

    // 1. Dispatch last 4 units onto truck (LOW_STOCK 4 -> OUT_OF_STOCK 0)
    const dispatched = await liveTransferSvc.dispatchTransferOrder(draft.id);
    expect(dispatched.status).toBe('IN_TRANSIT');
    expect(transferNotifySpy).toHaveBeenCalledWith(
      [{ skuId: sampleSkuId, totalAvailable: 0, safetyThreshold: 5 }],
      expect.stringContaining('transfer-dispatch:'),
    );

    const afterDispatchOutbox = await pgClient.query<{
      payload_jsonb: { inStock: boolean; availableQty: number; previousAvailableQty: number };
    }>(
      `SELECT payload_jsonb FROM outbox_events
       WHERE aggregate_id = $1 AND event_name = 'inventory.stock.availability_changed'
       ORDER BY created_at ASC`,
      [sampleSkuId],
    );
    expect(afterDispatchOutbox.rows).toHaveLength(1);
    expect(afterDispatchOutbox.rows[0]?.payload_jsonb).toMatchObject({
      inStock: false,
      availableQty: 0,
      previousAvailableQty: 4,
    });

    // 2. Receive 4 units at destination showroom (OUT_OF_STOCK 0 -> LOW_STOCK 4)
    transferNotifySpy.mockClear();
    const received = await liveTransferSvc.receiveTransferOrder(draft.id, {});
    expect(received.status).toBe('COMPLETED');
    expect(transferNotifySpy).toHaveBeenCalledWith(
      [{ skuId: sampleSkuId, totalAvailable: 4, safetyThreshold: 5 }],
      expect.stringContaining('transfer-receive:'),
    );

    const afterReceiveOutbox = await pgClient.query<{
      payload_jsonb: { inStock: boolean; lowStock: boolean; availableQty: number };
    }>(
      `SELECT payload_jsonb FROM outbox_events
       WHERE aggregate_id = $1 AND event_name = 'inventory.stock.availability_changed'
       ORDER BY created_at ASC`,
      [sampleSkuId],
    );
    expect(afterReceiveOutbox.rows).toHaveLength(2);
    expect(afterReceiveOutbox.rows[1]?.payload_jsonb).toMatchObject({
      inStock: true,
      lowStock: true,
      availableQty: 4,
    });

    // 3. GAP-06: Quick Direct GRN replenishes 6 units at toWh (LOW_STOCK 4 -> IN_STOCK 10)
    const grnNotifySpy = vi.spyOn(
      procurement as unknown as {
        notifyCatalogStockReplenished: (...args: unknown[]) => Promise<void>;
      },
      'notifyCatalogStockReplenished',
    );
    await procurement.createQuickDirectGrn(
      {
        supplierId: SUPPLIER_B_ID,
        warehouseCode: toWh.code,
        depositPaidVnd: 0,
        freightCostVnd: 0,
        importDutyVnd: 0,
        packagingCostVnd: 0,
        otherLandedCostVnd: 0,
        items: [
          {
            skuId: sampleSkuId,
            skuCode: sampleSkuCode,
            acceptedQty: 6,
            rejectedDefectQty: 0,
            unitCostVnd: 260_000,
            qcPhotos: [],
          },
        ],
      },
      { actorId: 'wh-mgr-phase-d', correlationId: 'corr-phase-d-grn-low-to-in' },
    );
    expect(grnNotifySpy).toHaveBeenCalled();

    const afterGrnOutbox = await pgClient.query<{
      payload_jsonb: { inStock: boolean; lowStock: boolean; availableQty: number; previousAvailableQty: number };
    }>(
      `SELECT payload_jsonb FROM outbox_events
       WHERE aggregate_id = $1 AND event_name = 'inventory.stock.availability_changed'
       ORDER BY created_at ASC`,
      [sampleSkuId],
    );
    expect(afterGrnOutbox.rows).toHaveLength(3);
    expect(afterGrnOutbox.rows[2]?.payload_jsonb).toMatchObject({
      inStock: true,
      lowStock: false,
      availableQty: 10,
      previousAvailableQty: 4,
    });

    transferNotifySpy.mockRestore();
    grnNotifySpy.mockRestore();

    // Operational Upgrade Phase 1: listAdminStockLevels supports >250 rows without truncation & getOpsSummary aggregates distinct global SKUs across active warehouses
    for (let idx = 0; idx < 110; idx += 1) {
      const extraSkuId = `90000000-0000-4000-8000-${String(idx).padStart(12, '0')}`;
      for (const wh of whRes.rows) {
        await pgClient.query(
          `INSERT INTO stock_levels (
             sku_id, warehouse_id, product_id, sku_code, available_qty, reserved_qty, committed_qty, in_transit_qty, damaged_qty, safety_threshold
           ) VALUES ($1, $2, '10000000-0000-4000-8000-000000000001', $3, $4, 0, 0, 0, 0, 5)
           ON CONFLICT (sku_id, warehouse_id) DO NOTHING`,
          [extraSkuId, wh.id, `TV-BULK-${idx}`, wh.id === fromWh.id ? 15 : 0],
        );
      }
    }
    const allLevels = await inventory.listAdminStockLevels({});
    expect(allLevels.length).toBeGreaterThan(250);

    const opsSummary = await inventory.getOpsSummary();
    // The 110 extra SKUs each have 15 units at fromWh and 0 at other showrooms -> global SUM(available_qty)=15 > 5, so 0 false out-of-stock inflation!
    expect(opsSummary.totalSkus).toBeGreaterThanOrEqual(110);
    expect(opsSummary.outOfStockSkus).toBe(opsSummary.outOfStockCount);
    expect(opsSummary.lowStockSkus).toBe(opsSummary.lowStockCount);
    expect(opsSummary.outOfStockCount).toBeLessThan(opsSummary.totalSkus - 100);
  });

  it('Phase 1A: onboards Zalo local workshop without email + VietQR bank fields, supports saveAsDraft PO_DRAFT lifecycle, and preserves real productId for brand-new 0-stock Catalog SKUs', async () => {
    // 1. Local Zalo workshop onboarding with blank email + VietQR bank fields
    const zaloWorkshop = await procurement.createSupplier({
      code: 'XUONG-ZALO-NINH-HIEP',
      name: 'Xưởng May Anh Tuấn Ninh Hiệp',
      contactEmail: '',
      zaloPhone: '0904 123 889',
      bankName: 'Vietcombank',
      bankBin: '970436',
      bankAccountNumber: '0021001234567',
      bankAccountHolder: 'NGUYEN VAN TUAN',
    });
    expect(zaloWorkshop.contactEmail).toBe('zalo-0904123889@xuong.tryvibe.local');
    expect(zaloWorkshop.bankBin).toBe('970436');
    expect(zaloWorkshop.bankAccountNo).toBe('0021001234567');
    expect(zaloWorkshop.bankAccountHolder).toBe('NGUYEN VAN TUAN');

    // 2. Brand-new 0-stock Catalog SKU (not yet in stock_levels) + saveAsDraft: true -> PO_DRAFT
    const brandNewSkuId = '88000000-0000-4000-8000-000000000001';
    const realCatalogProductId = '77000000-0000-4000-8000-000000000077';
    const draftPo = await procurement.createPurchaseOrder(
      {
        supplierId: zaloWorkshop.id,
        warehouseCode: 'CENTRAL_WH',
        expectedDeliveryDate: '2027-01-15',
        createdSource: 'USER',
        saveAsDraft: true,
        note: 'Bản nháp PO đặt mẫu Polo Coolmax đầu mùa',
        items: [
          {
            skuId: brandNewSkuId,
            skuCode: 'TV-POLO-NEW-M',
            productId: realCatalogProductId,
            productName: 'Áo Polo Nam Coolmax Mới — Đen / M',
            orderedQty: 30,
            unitCostVnd: 115_000,
          },
        ],
      },
      { forceAiDraft: false, actorId: 'buyer-1', correlationId: 'corr-1a-draft-po' },
    );
    expect(draftPo.status).toBe(PurchaseOrderStatus.PO_DRAFT);
    expect(draftPo.canonicalStatus).toBe('PO_DRAFT');

    // Transition PO_DRAFT -> PO_SENT_ZALO -> revise -> confirm -> GRN -> real product_id written to stock_levels + 1-click VietQR works!
    const sentPo = await procurement.markPoSentZalo(draftPo.id, {
      actorId: 'buyer-1',
      note: 'Đã gửi ảnh phiếu Zalo cho anh Tuấn',
    });
    expect(sentPo.status).toBe(PurchaseOrderStatus.PO_SENT_ZALO);

    const revisedPo = await procurement.createInternalPoRevision(
      draftPo.id,
      {
        reason: 'Xưởng báo tăng 5 áo',
        items: [{ skuId: brandNewSkuId, orderedQty: 35, unitCostVnd: 115_000 }],
      },
      { actorId: 'buyer-1' },
    );
    expect(revisedPo.po.totalAmountVnd).toBe(35 * 115_000);

    const confirmedPo = await procurement.confirmPurchaseOrderInternal(
      draftPo.id,
      { depositPaidVnd: 1_000_000, note: 'Xưởng chốt giao thứ 5' },
      { actorId: 'buyer-1', correlationId: 'corr-1a-confirm' },
    );
    expect(confirmedPo.status).toBe(PurchaseOrderStatus.PO_CONFIRMED);

    const grn = await procurement.createGoodsReceipt(
      {
        poId: draftPo.id,
        warehouseCode: 'CENTRAL_WH',
        freightCostVnd: 0,
        importDutyVnd: 0,
        packagingCostVnd: 0,
        otherLandedCostVnd: 0,
        items: [
          {
            poItemId: confirmedPo.items[0]!.id,
            skuId: brandNewSkuId,
            receivedQty: 35,
            acceptedQty: 35,
            rejectedDefectQty: 0,
            batchCode: 'LOT-1A-NEW-01',
          },
        ],
      },
      { actorId: 'wh-1', correlationId: 'corr-1a-grn' },
    );
    expect(grn.payableId).toBeTruthy();

    // Verify stock_levels received the REAL catalog product_id (not corrupted to sku_id!)
    const stockRow = await pgClient.query<{ product_id: string; available_qty: number }>(
      `SELECT product_id, available_qty FROM stock_levels WHERE sku_id = $1 LIMIT 1`,
      [brandNewSkuId],
    );
    expect(stockRow.rows[0]?.product_id).toBe(realCatalogProductId);
    expect(Number(stockRow.rows[0]?.available_qty)).toBe(35);

    // Also verify QuickDirectGrn with another brand-new 0-stock SKU preserves real productId & VietQR payable works immediately
    const qgrnNewSkuId = '88000000-0000-4000-8000-000000000002';
    const qgrnRes = await procurement.createQuickDirectGrn(
      {
        supplierId: zaloWorkshop.id,
        warehouseCode: 'CENTRAL_WH',
        depositPaidVnd: 0,
        freightCostVnd: 0,
        importDutyVnd: 0,
        packagingCostVnd: 0,
        otherLandedCostVnd: 0,
        items: [
          {
            skuId: qgrnNewSkuId,
            skuCode: 'TV-POLO-NEW-L',
            productId: realCatalogProductId,
            productName: 'Áo Polo Nam Coolmax Mới — Đen / L',
            acceptedQty: 20,
            rejectedDefectQty: 0,
            unitCostVnd: 115_000,
            qcPhotos: [],
          },
        ],
      },
      { actorId: 'wh-1', correlationId: 'corr-1a-qgrn' },
    );
    const qgrnStockRow = await pgClient.query<{ product_id: string; available_qty: number }>(
      `SELECT product_id, available_qty FROM stock_levels WHERE sku_id = $1 LIMIT 1`,
      [qgrnNewSkuId],
    );
    expect(qgrnStockRow.rows[0]?.product_id).toBe(realCatalogProductId);
    expect(Number(qgrnStockRow.rows[0]?.available_qty)).toBe(20);

    const vietQr = await finance.getPayableVietQr(qgrnRes.payable.id);
    expect(vietQr.bankBin).toBe('970436');
    expect(vietQr.bankAccountNo).toBe('0021001234567');
    expect(vietQr.amountVnd).toBe(20 * 115_000);

    // Also verify PO_DRAFT can be cancelled cleanly
    const cancelDraft = await procurement.createPurchaseOrder(
      {
        supplierId: zaloWorkshop.id,
        warehouseCode: 'CENTRAL_WH',
        expectedDeliveryDate: '2027-01-20',
        createdSource: 'USER',
        saveAsDraft: true,
        items: [
          {
            skuId: brandNewSkuId,
            skuCode: 'TV-POLO-NEW-M',
            productId: realCatalogProductId,
            orderedQty: 10,
            unitCostVnd: 115_000,
          },
        ],
      },
      { forceAiDraft: false, actorId: 'buyer-1', correlationId: 'corr-1a-cancel-draft' },
    );
    const cancelled = await procurement.cancelPurchaseOrder(
      cancelDraft.id,
      { reason: 'Đổi mẫu thiết kế trước khi gửi xưởng', actorId: 'buyer-1' },
      { correlationId: 'corr-1a-cancel-exec' },
    );
    expect(cancelled.after.status).toBe(PurchaseOrderStatus.CANCELLED);
  });
});
