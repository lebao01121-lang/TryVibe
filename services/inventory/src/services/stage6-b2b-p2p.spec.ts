import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ErrorCode,
  InventoryLedgerReason,
  PoRevisionDtoSchema,
  PurchaseOrderCreatedSource,
  PurchaseOrderStatus,
  ReturnToVendorDtoSchema,
  RfqQuoteDtoSchema,
  RfqRequestDtoSchema,
  RtvStatus,
  SupplierDebitNoteDtoSchema,
  SupplierDebitNoteStatus,
  SupplierInvoiceDtoSchema,
  SupplierInvoiceMatchStatus,
  SupplierKycProfileSchema,
  SupplierPayableStatus,
  SupplierPaymentInstallmentDtoSchema,
  SupplierShipmentAsnDtoSchema,
  SupplierSkuCatalogItemSchema,
  SupplierSlaSnapshotDtoSchema,
  SupplierStatementDtoSchema,
  SupplierStatementStatus,
  ThreeWayMatchResultSchema,
  WarehouseTransferOrderDtoSchema,
  WarehouseTransferStatus,
  WarehouseType,
} from '@atelier/contracts';
import {
  createIsolatedPgClient,
  type AtelierDbClient,
} from '@atelier/db-client';
import type { Request } from 'express';
import type { InventoryConfig } from '../config/env';
import { PartnerB2bProcurementController } from '../controllers/b2b-procurement.controller';
import { seedInventoryDatabase } from '../db/seed';
import type { InventoryDatabaseService } from '../infra/database.service';
import type { InventoryRabbitMqService } from '../infra/rabbitmq.service';
import type { InventoryRedisService } from '../infra/redis.service';
import { B2bFinanceService } from './b2b-finance.service';
import { B2bSourcingService } from './b2b-sourcing.service';
import { InventoryService } from './inventory.service';
import { ProcurementService } from './procurement.service';
import { WarehouseTransferService } from './warehouse-transfer.service';

const SUP_A_ID = '61111111-1111-4111-8111-111111111101';
const SUP_B_ID = '62222222-2222-4222-8222-222222222202';
const WH_CENTRAL_ID = '63333333-3333-4333-8333-333333333301';
const WH_HN_ID = '63333333-3333-4333-8333-333333333302';
const SKU_SILK = '64444444-4444-4444-8444-444444444401';
const SKU_LINEN = '64444444-4444-4444-8444-444444444402';
const PROD_SILK = '65555555-5555-4555-8555-555555555501';
const PROD_LINEN = '65555555-5555-4555-8555-555555555502';

interface Stage6Harness {
  db: AtelierDbClient;
  dataDir: string;
  inventoryService: InventoryService;
  transferService: WarehouseTransferService;
  procurementService: ProcurementService;
  sourcingService: B2bSourcingService;
  financeService: B2bFinanceService;
  partnerController: PartnerB2bProcurementController;
}

describe('Stage 6 B2B Procure-to-Pay, 2-Step Transfers & Strict Tenant 403 Isolation (Real PGlite — DoD #4 & DoD #5)', () => {
  const activeHarnesses: Stage6Harness[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (activeHarnesses.length > 0) {
      const h = activeHarnesses.pop()!;
      await h.db.close();
      fs.rmSync(h.dataDir, { recursive: true, force: true });
    }
  });

  async function createStage6Harness(opts?: { skipBaseFixtures?: boolean }): Promise<Stage6Harness> {
    const uniqueName = `inv_s6_${crypto.randomBytes(4).toString('hex')}`;
    const tempBase =
      process.env.TEMP || path.resolve(__dirname, '../../../../.project-data/tmp');

    const db = await createIsolatedPgClient({
      databaseUrl: `postgresql://svc_inventory:test@127.0.0.1:5432/${uniqueName}`,
      dbName: uniqueName,
      forcePglite: true,
      dataDirRoot: tempBase,
    });
    const dataDir = db.dataDir ?? path.join(tempBase, uniqueName);

    const schemaSql = fs.readFileSync(
      path.resolve(__dirname, '../db/schema.sql'),
      'utf8',
    );
    // Execute schema.sql twice to prove 100% DDL idempotency
    await db.exec(schemaSql);
    await db.exec(schemaSql);

    if (!opts?.skipBaseFixtures) {
      await db.query(
        `INSERT INTO warehouses (id, code, name, type, province_code, city, priority, is_active)
         VALUES ($1, 'CENTRAL_WH', 'Kho Tổng Miền Bắc', $2, 'HN', 'Hà Nội', 1, TRUE)
         ON CONFLICT (code) DO NOTHING`,
        [WH_CENTRAL_ID, WarehouseType.CENTRAL],
      );
      await db.query(
        `INSERT INTO warehouses (id, code, name, type, province_code, city, priority, is_active)
         VALUES ($1, 'HN_ATELIER', 'Atelier Flagship Hà Nội', $2, 'HN', 'Hà Nội', 2, TRUE)
         ON CONFLICT (code) DO NOTHING`,
        [WH_HN_ID, WarehouseType.SHOWROOM],
      );
      await db.query(
        `INSERT INTO suppliers (
          id, code, name, contact_email, lead_time_days, payment_terms_days, defect_rate_pct,
          status, is_active, legal_name, tax_code, kyc_status, payment_term_code, otif_target_pct, sla_tier
         ) VALUES ($1, 'SUP-A-SILK', 'Xưởng Lụa Bảo Lộc A', 'sup-a@atelier.local', 5, 30, 0,
           'ACTIVE', TRUE, 'Cty TNHH Lụa Bảo Lộc A', '5801428910', 'VERIFIED', '30_70', 95, 'A')
         ON CONFLICT (id) DO NOTHING`,
        [SUP_A_ID],
      );
      await db.query(
        `INSERT INTO suppliers (
          id, code, name, contact_email, lead_time_days, payment_terms_days, defect_rate_pct,
          status, is_active, legal_name, tax_code, kyc_status, payment_term_code, otif_target_pct, sla_tier
         ) VALUES ($1, 'SUP-B-LINEN', 'Xưởng Linen Hà Nội B', 'sup-b@atelier.local', 7, 30, 0,
           'ACTIVE', TRUE, 'Cty CP Linen Hà Nội B', '0109283746', 'VERIFIED', 'NET_30', 94, 'B')
         ON CONFLICT (id) DO NOTHING`,
        [SUP_B_ID],
      );
      await db.query(
        `INSERT INTO stock_levels (sku_id, warehouse_id, product_id, sku_code, available_qty, reserved_qty, committed_qty, in_transit_qty, damaged_qty, safety_threshold)
         VALUES ($1, $2, $3, 'AT-SILK-S6-M', 0, 0, 0, 0, 0, 5)
         ON CONFLICT (sku_id, warehouse_id) DO NOTHING`,
        [SKU_SILK, WH_CENTRAL_ID, PROD_SILK],
      );
      await db.query(
        `INSERT INTO stock_levels (sku_id, warehouse_id, product_id, sku_code, available_qty, reserved_qty, committed_qty, in_transit_qty, damaged_qty, safety_threshold)
         VALUES ($1, $2, $3, 'AT-LINEN-S6-M', 0, 0, 0, 0, 0, 5)
         ON CONFLICT (sku_id, warehouse_id) DO NOTHING`,
        [SKU_LINEN, WH_CENTRAL_ID, PROD_LINEN],
      );
    }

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

    const inventoryService = new InventoryService(config, dbService, redis, rabbitmq);
    const transferService = new WarehouseTransferService(dbService, redis);
    const procurementService = new ProcurementService(config, dbService, redis, rabbitmq);
    const sourcingService = new B2bSourcingService(dbService);
    const financeService = new B2bFinanceService(dbService);
    const partnerController = new PartnerB2bProcurementController(sourcingService, financeService);

    const harness: Stage6Harness = {
      db,
      dataDir,
      inventoryService,
      transferService,
      procurementService,
      sourcingService,
      financeService,
      partnerController,
    };
    activeHarnesses.push(harness);
    return harness;
  }

  it('DoD #4: executes complete B2B Procure-to-Pay E2E lifecycle (KYC/MOQ -> RFQ -> Quote -> Award PO -> Counter-Offer -> Approve -> ASN + Packing List PDF -> GRN -> 3-Way Match -> RTV + Debit Note -> 2 AP Installments -> Statement Confirm -> SLA OTIF & defect_rate_pct auto-update)', async () => {
    const {
      db,
      inventoryService,
      procurementService,
      sourcingService,
      financeService,
    } = await createStage6Harness();

    // 1. Supplier KYC Profile & MOQ Tiered Price Catalog
    const updatedProfile = await sourcingService.updateSupplierProfile(
      SUP_A_ID,
      {
        bankName: 'Vietcombank',
        bankAccountNo: '0561000999888',
        bankAccountHolder: 'CTY TNHH LUA BAO LOC A',
        contractNo: 'HD-S6-2026-001',
      },
      { isPartnerSelfService: true },
    );
    expect(SupplierKycProfileSchema.safeParse(updatedProfile).success).toBe(true);
    expect(updatedProfile.bankAccountNo).toBe('0561000999888');
    // Partner self-service cannot override contractNo
    expect(updatedProfile.contractNo).toBeNull();

    const catalogItem = await sourcingService.upsertSupplierCatalogItem(SUP_A_ID, {
      skuId: SKU_SILK,
      moq: 10,
      baseUnitCostVnd: 600_000,
      leadTimeDays: 5,
      isPreferred: true,
      priceTiers: [
        { minQty: 10, maxQty: 29, unitCostVnd: 580_000 },
        { minQty: 30, maxQty: 99, unitCostVnd: 540_000 },
        { minQty: 100, maxQty: null, unitCostVnd: 500_000 },
      ],
    });
    expect(SupplierSkuCatalogItemSchema.safeParse(catalogItem).success).toBe(true);
    expect(catalogItem.priceTiers).toHaveLength(3);

    // Verify automatic MOQ tier lookup when creating a PO with unitCostVnd = 0 (35 units -> tier 30..99 = 540,000!)
    const autoPricedPo = await procurementService.createPurchaseOrder(
      {
        supplierId: SUP_A_ID,
        warehouseCode: 'CENTRAL_WH',
        expectedDeliveryDate: '2026-12-25',
        createdSource: PurchaseOrderCreatedSource.USER,
        items: [{ skuId: SKU_SILK, orderedQty: 35, unitCostVnd: 0 }],
      },
      { forceAiDraft: true, actorId: 'admin-1', correlationId: 'corr-moq-auto' },
    );
    expect(autoPricedPo.items[0].unitCostVnd).toBe(540_000);
    expect(autoPricedPo.totalAmountVnd).toBe(35 * 540_000);

    // 2. Admin creates & publishes RFQ targeting Supplier A & Supplier B
    const futureDate = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
    const rfq = await sourcingService.createRfq(
      {
        title: 'RFQ Tái nhập Áo Lụa Tơ Tằm BST Đông 2026',
        warehouseCode: 'CENTRAL_WH',
        invitedSupplierIds: [SUP_A_ID, SUP_B_ID],
        targetDeliveryDate: futureDate,
        quoteDeadlineAt: new Date(Date.now() + 3 * 86_400_000).toISOString(),
        publishImmediately: true,
        items: [{ skuId: SKU_SILK, requestedQty: 20, targetUnitCostVnd: 520_000 }],
      },
      { actorId: 'wh-mgr-1' },
    );
    expect(RfqRequestDtoSchema.safeParse(rfq).success).toBe(true);
    expect(rfq.status).toBe('RFQ_OPEN');

    // 3. Partner A & Partner B submit competing quotes; Partner A MUST NOT see Partner B's quote
    const quoteA = await sourcingService.submitPartnerRfqQuote(
      SUP_A_ID,
      rfq.id,
      {
        leadTimeDays: 4,
        proposedDeliveryDate: futureDate,
        note: 'Giao lụa loại 1 Bảo Lộc',
        items: [{ skuId: SKU_SILK, quotedQty: 20, moq: 10, unitCostVnd: 520_000 }],
      },
      { actorId: 'sup-a-user' },
    );
    expect(RfqQuoteDtoSchema.safeParse(quoteA).success).toBe(true);
    expect(quoteA.totalQuotedVnd).toBe(10_400_000);

    const quoteB = await sourcingService.submitPartnerRfqQuote(
      SUP_B_ID,
      rfq.id,
      {
        leadTimeDays: 6,
        items: [{ skuId: SKU_SILK, quotedQty: 20, moq: 10, unitCostVnd: 570_000 }],
      },
      { actorId: 'sup-b-user' },
    );
    expect(quoteB.totalQuotedVnd).toBe(11_400_000);

    const partnerARfqView = await sourcingService.getPartnerRfq(SUP_A_ID, rfq.id);
    expect(partnerARfqView.quotes).toHaveLength(1);
    expect(partnerARfqView.quotes[0].supplierId).toBe(SUP_A_ID);

    // 4. Admin awards RFQ to Partner A -> auto-creates PO in CHO_NCC_XAC_NHAN linked via rfq_id
    const awarded = await sourcingService.awardRfq(
      rfq.id,
      { quoteId: quoteA.id, note: 'Chọn xưởng A giá tốt & lead time 4 ngày' },
      { actorId: 'wh-mgr-1' },
    );
    expect(awarded.rfq.status).toBe('RFQ_AWARDED');
    expect(awarded.purchaseOrder.rfqId).toBe(rfq.id);
    expect(awarded.purchaseOrder.status).toBe(PurchaseOrderStatus.CHO_NCC_XAC_NHAN);
    expect(awarded.purchaseOrder.totalAmountVnd).toBe(10_400_000);
    const poId = awarded.purchaseOrder.id;
    const poItemId = awarded.purchaseOrder.items[0].id;

    // 5. Partner A submits Counter-Offer (20 units @ 500,000 VND) -> PO moves to NEGOTIATING
    const counterRes = await sourcingService.submitPartnerPoCounterOffer(
      SUP_A_ID,
      poId,
      {
        proposedDeliveryDate: futureDate,
        reason: 'Chiết khấu trực tiếp 20.000đ/sp khi giao đủ 1 đợt',
        items: [{ poItemId, skuId: SKU_SILK, proposedQty: 20, proposedUnitCostVnd: 500_000 }],
      },
      { actorId: 'sup-a-user' },
    );
    expect(PoRevisionDtoSchema.safeParse(counterRes.revision).success).toBe(true);
    expect(counterRes.poStatus).toBe(PurchaseOrderStatus.NEGOTIATING);
    expect(counterRes.revisionNo).toBe(2);

    // 6. Admin ACCEPTS Counter-Offer -> PO lines updated to 500,000 & status -> NCC_DA_XAC_NHAN
    const decided = await sourcingService.decidePoRevision(
      poId,
      counterRes.revision.id,
      { decision: 'ACCEPT', note: 'Đồng ý mức giá chiết khấu 500.000đ/sp' },
      { actorId: 'wh-mgr-1' },
    );
    expect(decided.poStatus).toBe(PurchaseOrderStatus.NCC_DA_XAC_NHAN);
    expect(decided.totalAmountVnd).toBe(10_000_000);

    // 7. Partner A creates & dispatches ASN (batchCode + carton labels) -> PO -> IN_TRANSIT + Packing List PDF
    const asn = await sourcingService.createPartnerAsn(
      SUP_A_ID,
      {
        poId,
        carrierName: 'Xe tải Atelier Express',
        vehicleOrTracking: '49C-889.99',
        driverPhone: '0909888777',
        cartonCount: 2,
        etaDate: futureDate,
        dispatchImmediately: true,
        items: [
          {
            poItemId,
            skuId: SKU_SILK,
            shippedQty: 20,
            batchCode: 'BATCH-S6-SILK-01',
            cartonLabelCode: 'CTN-SILK-01',
          },
        ],
      },
      { actorId: 'sup-a-user' },
    );
    expect(SupplierShipmentAsnDtoSchema.safeParse(asn).success).toBe(true);
    expect(asn.status).toBe('IN_TRANSIT');

    const poAfterAsn = await procurementService.getPurchaseOrderById(poId);
    expect(poAfterAsn.status).toBe(PurchaseOrderStatus.IN_TRANSIT);

    const { pdfBuffer } = await sourcingService.generateAsnPackingListPdfBuffer(asn.id, SUP_A_ID);
    const pdfText = pdfBuffer.toString('utf8');
    expect(pdfText.startsWith('%PDF-1.4')).toBe(true);
    expect(pdfText.includes('%%EOF')).toBe(true);
    expect(pdfText.includes(asn.asnNumber)).toBe(true);
    expect(pdfText.includes('BATCH-S6-SILK-01')).toBe(true);

    // 8. Warehouse creates GRN linked to ASN: received 20 = accepted 18 + rejectedDefect 2 + freight 180,000
    //    Effective unit cost = 500,000 + (180,000 / 18) = 510,000 VND!
    //    Payable = 18 * 500,000 = 9,000,000 VND!
    const grn = await procurementService.createGoodsReceipt(
      {
        poId,
        asnId: asn.id,
        warehouseCode: 'CENTRAL_WH',
        freightCostVnd: 180_000,
        importDutyVnd: 0,
        packagingCostVnd: 0,
        otherLandedCostVnd: 0,
        items: [
          {
            poItemId,
            skuId: SKU_SILK,
            receivedQty: 20,
            acceptedQty: 18,
            rejectedDefectQty: 2,
            batchCode: 'BATCH-S6-SILK-01',
            defectReasonCode: 'LOI_DUONG_MAY',
            qcPhotos: ['https://atelier.local/qc/defect-1.jpg'],
          },
        ],
      },
      { actorId: 'wh-mgr-1', correlationId: 'corr-s6-grn' },
    );
    expect(grn.asnId).toBe(asn.id);
    expect(grn.totalAcceptedQty).toBe(18);
    expect(grn.totalRejectedQty).toBe(2);
    expect(grn.payableAmountVnd).toBe(9_000_000);
    expect(grn.payableId).toBeTruthy();

    const asnAfterGrn = await sourcingService.getAsnById(asn.id);
    expect(asnAfterGrn.status).toBe('RECEIVED');

    // 9. Supplier Invoice & 3-Way Match: first mismatched -> VARIANCE_HOLD, then exact -> MATCHED + AP_APPROVED
    const badInv = await financeService.submitPartnerInvoice(
      SUP_A_ID,
      {
        poId,
        grnId: grn.id,
        invoiceNumber: 'INV-S6-BAD-001',
        invoiceSymbol: '1C26TAA',
        invoiceDate: futureDate,
        subtotalVnd: 9_500_000, // +500,000 mismatch!
        vatRatePct: 8,
        lines: [{ poItemId, skuId: SKU_SILK, invoicedQty: 18, unitPriceVnd: 527_778 }],
      },
      { actorId: 'sup-a-user' },
    );
    expect(SupplierInvoiceDtoSchema.safeParse(badInv.invoice).success).toBe(true);
    expect(ThreeWayMatchResultSchema.safeParse(badInv.matchResult).success).toBe(true);
    expect(badInv.matchResult.matchStatus).toBe(SupplierInvoiceMatchStatus.VARIANCE_HOLD);
    expect(badInv.matchResult.varianceVnd).toBe(500_000);
    expect(badInv.matchResult.payableStatus).toBe(SupplierPayableStatus.VARIANCE_HOLD);

    const goodInv = await financeService.submitPartnerInvoice(
      SUP_A_ID,
      {
        poId,
        grnId: grn.id,
        invoiceNumber: 'INV-S6-OK-002',
        invoiceSymbol: '1C26TAA',
        invoiceDate: futureDate,
        subtotalVnd: 9_000_000,
        vatRatePct: 8,
        lines: [{ poItemId, skuId: SKU_SILK, invoicedQty: 18, unitPriceVnd: 500_000 }],
      },
      { actorId: 'sup-a-user' },
    );
    expect(goodInv.matchResult.matchStatus).toBe(SupplierInvoiceMatchStatus.MATCHED);
    expect(goodInv.matchResult.matched).toBe(true);
    expect(goodInv.matchResult.varianceVnd).toBe(0);
    expect(goodInv.matchResult.qtyVariance).toBe(0);
    expect(goodInv.matchResult.payableStatus).toBe(SupplierPayableStatus.AP_APPROVED);

    // 10. RTV & Auto-Issued Debit Note (OUTBOUND_RTV from damaged_qty offsetting AP!)
    const rtvDraft = await financeService.createRtv(
      {
        supplierId: SUP_A_ID,
        poId,
        grnId: grn.id,
        warehouseCode: 'CENTRAL_WH',
        reason: 'Xuất trả 2 áo lụa lỗi đường may sau kiểm QC GRN',
        items: [
          {
            skuId: SKU_SILK,
            batchCode: 'BATCH-S6-SILK-01',
            qty: 2,
            unitCostVnd: 500_000,
            defectReasonCode: 'LOI_DUONG_MAY',
          },
        ],
      },
      { actorId: 'wh-mgr-1' },
    );
    expect(rtvDraft.status).toBe(RtvStatus.DRAFT);
    expect(rtvDraft.totalReturnValueVnd).toBe(1_000_000);

    await financeService.approveRtv(rtvDraft.id, { actorId: 'wh-mgr-1' });
    const shippedRtv = await financeService.shipRtv(
      rtvDraft.id,
      { carrierName: 'GHTK Return', trackingCode: 'RTV-TRK-001', payableId: grn.payableId! },
      { actorId: 'wh-mgr-1' },
    );
    expect(ReturnToVendorDtoSchema.safeParse(shippedRtv.rtv).success).toBe(true);
    expect(SupplierDebitNoteDtoSchema.safeParse(shippedRtv.debitNote).success).toBe(true);
    expect(shippedRtv.debitNote.status).toBe(SupplierDebitNoteStatus.APPLIED_TO_AP);
    expect(shippedRtv.debitNote.amountVnd).toBe(1_000_000);
    expect(shippedRtv.updatedPayable?.debitOffsetVnd).toBe(1_000_000);
    expect(shippedRtv.updatedPayable?.balanceDueVnd).toBe(8_000_000);

    // Verify damaged_qty dropped 2 -> 0 and OUTBOUND_RTV ledger written + Stock Card still 100% balanced!
    const stockAfterRtv = await db.query<{ available_qty: number; damaged_qty: number }>(
      'SELECT available_qty, damaged_qty FROM stock_levels WHERE sku_id = $1 AND warehouse_id = $2',
      [SKU_SILK, WH_CENTRAL_ID],
    );
    expect(Number(stockAfterRtv.rows[0].available_qty)).toBe(18);
    expect(Number(stockAfterRtv.rows[0].damaged_qty)).toBe(0);

    const rtvLedger = await db.query<{ delta_damaged: number; reason: string }>(
      "SELECT delta_damaged, reason FROM inventory_ledger WHERE sku_id = $1 AND reason = 'OUTBOUND_RTV'",
      [SKU_SILK],
    );
    expect(rtvLedger.rows).toHaveLength(1);
    expect(Number(rtvLedger.rows[0].delta_damaged)).toBe(-2);

    const cardAfterRtv = await inventoryService.getStockCard(SKU_SILK, {
      warehouseCode: 'CENTRAL_WH',
    });
    expect(cardAfterRtv.balanced).toBe(true);
    expect(cardAfterRtv.equation?.qtyVariance).toBe(0);
    expect(cardAfterRtv.equation?.valueVarianceVnd).toBe(0);

    // Partner A acknowledges RTV
    const ackRtv = await financeService.acknowledgePartnerRtv(
      SUP_A_ID,
      rtvDraft.id,
      { note: 'Đã nhận lại 2 áo lỗi và xác nhận cấn trừ Debit Note' },
      { actorId: 'sup-a-user' },
    );
    expect(ackRtv.status).toBe(RtvStatus.SUPPLIER_ACKNOWLEDGED);

    // 11. AP Multi-Installment Payments (2 installments: 3,000,000 -> PARTIALLY_PAID, then 5,000,000 -> PAID)
    const pay1 = await financeService.recordPayableInstallment(grn.payableId!, {
      amountVnd: 3_000_000,
      bankReference: 'VCB-S6-INST-01',
      paymentMethod: 'BANK_TRANSFER',
      note: 'Thanh toán đợt 1 (đặt cọc / tạm ứng)',
      actorId: 'admin-finance',
    });
    expect(SupplierPaymentInstallmentDtoSchema.safeParse(pay1.installment).success).toBe(true);
    expect(pay1.installment.installmentNo).toBe(1);
    expect(pay1.payable.status).toBe(SupplierPayableStatus.PARTIALLY_PAID);
    expect(pay1.payable.paidAmountVnd).toBe(3_000_000);
    expect(pay1.payable.balanceDueVnd).toBe(5_000_000);

    const pay2 = await financeService.recordPayableInstallment(grn.payableId!, {
      amountVnd: 5_000_000,
      bankReference: 'VCB-S6-INST-02',
      paymentMethod: 'BANK_TRANSFER',
      note: 'Tất toán đợt 2 phần còn lại sau cấn trừ Debit Note',
      actorId: 'admin-finance',
    });
    expect(pay2.installment.installmentNo).toBe(2);
    expect(pay2.payable.status).toBe(SupplierPayableStatus.PAID);
    expect(pay2.payable.paidAmountVnd).toBe(8_000_000);
    expect(pay2.payable.balanceDueVnd).toBe(0);

    // 12. Monthly Statement Generate & Partner Confirm
    const currentYm = new Date().toISOString().slice(0, 7);
    const stmt = await financeService.generateMonthlyStatement(
      { supplierId: SUP_A_ID, periodMonth: currentYm, note: `Đối chiếu công nợ tháng ${currentYm}` },
      { actorId: 'admin-finance' },
    );
    expect(SupplierStatementDtoSchema.safeParse(stmt).success).toBe(true);
    expect(stmt.status).toBe(SupplierStatementStatus.ISSUED);
    expect(stmt.invoicedTotalVnd).toBe(9_000_000);
    expect(stmt.debitNotesTotalVnd).toBe(1_000_000);
    expect(stmt.paidTotalVnd).toBe(8_000_000);
    expect(stmt.closingBalanceVnd).toBe(0);

    const confirmedStmt = await financeService.confirmPartnerStatement(
      SUP_A_ID,
      stmt.id,
      { note: 'Số liệu công nợ tháng hoàn toàn khớp' },
      { actorId: 'sup-a-user' },
    );
    expect(confirmedStmt.status).toBe(SupplierStatementStatus.SUPPLIER_CONFIRMED);

    // 13. SLA Scorecard recomputation -> updates suppliers.sla_tier & defect_rate_pct
    const scorecard = await financeService.getSupplierSlaScorecard(SUP_A_ID, {
      periodMonth: currentYm,
    });
    expect(SupplierSlaSnapshotDtoSchema.safeParse(scorecard.currentSnapshot).success).toBe(true);
    expect(scorecard.currentSnapshot.defectRatePct).toBeCloseTo(10, 2);
    expect(scorecard.currentSnapshot.fillRatePct).toBeCloseTo(90, 2);
    expect(scorecard.currentSnapshot.totalPos).toBeGreaterThanOrEqual(1);

    const supRow = await db.query<{ defect_rate_pct: string; sla_tier: string }>(
      'SELECT defect_rate_pct, sla_tier FROM suppliers WHERE id = $1',
      [SUP_A_ID],
    );
    expect(Number(supRow.rows[0].defect_rate_pct)).toBeCloseTo(10, 2);
    expect(supRow.rows[0].sla_tier).toBe(scorecard.currentTier);
  }, 90_000);

  it('executes 2-Step Warehouse Transfers (DRAFT -> APPROVED -> IN_TRANSIT -> RECEIVED_PARTIAL -> COMPLETED) preserving source WAC, FIFO lots, Zero Negative Stock & 100% balanced Stock Cards', async () => {
    const {
      db,
      inventoryService,
      procurementService,
      transferService,
    } = await createStage6Harness();

    // Seed 10 units @ 520,000 VND via real PO + GRN in CENTRAL_WH
    const po = await procurementService.createPurchaseOrder(
      {
        supplierId: SUP_A_ID,
        warehouseCode: 'CENTRAL_WH',
        expectedDeliveryDate: '2026-12-20',
        createdSource: PurchaseOrderCreatedSource.USER,
        items: [{ skuId: SKU_LINEN, orderedQty: 10, unitCostVnd: 500_000 }],
      },
      { forceAiDraft: false, actorId: 'wh-mgr-1', correlationId: 'corr-trf-po' },
    );
    await procurementService.confirmPartnerPurchaseOrder(
      SUP_A_ID,
      po.id,
      { confirmedDeliveryDate: '2026-12-20' },
      { actorId: 'sup-a', correlationId: 'corr-trf-conf' },
    );
    await procurementService.createGoodsReceipt(
      {
        poId: po.id,
        warehouseCode: 'CENTRAL_WH',
        freightCostVnd: 200_000, // +20,000/unit -> Effective WAC = 520,000!
        importDutyVnd: 0,
        packagingCostVnd: 0,
        otherLandedCostVnd: 0,
        items: [
          {
            poItemId: po.items[0].id,
            skuId: SKU_LINEN,
            receivedQty: 10,
            acceptedQty: 10,
            rejectedDefectQty: 0,
            batchCode: 'LOT-TRF-LINEN-01',
          },
        ],
      },
      { actorId: 'wh-mgr-1', correlationId: 'corr-trf-grn' },
    );

    // 1. Create Transfer Order (6 units CENTRAL_WH -> HN_ATELIER)
    const draft = await transferService.createTransferOrder(
      {
        fromWarehouseCode: 'CENTRAL_WH',
        toWarehouseCode: 'HN_ATELIER',
        note: 'Bổ sung trưng bày Showroom Hà Nội',
        items: [{ skuId: SKU_LINEN, requestedQty: 6 }],
      },
      { actorId: 'wh-mgr-1' },
    );
    expect(WarehouseTransferOrderDtoSchema.safeParse(draft).success).toBe(true);
    expect(draft.status).toBe(WarehouseTransferStatus.DRAFT);

    // Cannot dispatch before APPROVED
    await expect(transferService.dispatchTransferOrder(draft.id)).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
    });

    // 2. Approve -> APPROVED -> Dispatch -> IN_TRANSIT
    const approved = await transferService.approveTransferOrder(draft.id, { actorId: 'wh-mgr-1' });
    expect(approved.status).toBe(WarehouseTransferStatus.APPROVED);

    const inTransit = await transferService.dispatchTransferOrder(draft.id, {
      actorId: 'wh-mgr-1',
      actorEmail: 'wh@atelier.local',
    });
    expect(inTransit.status).toBe(WarehouseTransferStatus.IN_TRANSIT);
    expect(inTransit.items[0].unitCostVnd).toBe(520_000);

    // Verify source available = 4, dest in_transit = 6, dest available = 0
    const srcMid = await db.query<{ available_qty: number; in_transit_qty: number }>(
      'SELECT available_qty, in_transit_qty FROM stock_levels WHERE sku_id = $1 AND warehouse_id = $2',
      [SKU_LINEN, WH_CENTRAL_ID],
    );
    const dstMid = await db.query<{ available_qty: number; in_transit_qty: number }>(
      'SELECT available_qty, in_transit_qty FROM stock_levels WHERE sku_id = $1 AND warehouse_id = $2',
      [SKU_LINEN, WH_HN_ID],
    );
    expect(Number(srcMid.rows[0].available_qty)).toBe(4);
    expect(Number(dstMid.rows[0].available_qty)).toBe(0);
    expect(Number(dstMid.rows[0].in_transit_qty)).toBe(6);

    // 3. Partial Receive: 4 accepted, 0 damaged -> RECEIVED_PARTIAL
    const partial = await transferService.receiveTransferOrder(
      draft.id,
      {
        note: 'Nhận đợt 1 (4 chiếc)',
        items: [{ skuId: SKU_LINEN, acceptedQty: 4, damagedQty: 0 }],
      },
      { actorId: 'hn-staff-1' },
    );
    expect(partial.status).toBe(WarehouseTransferStatus.RECEIVED_PARTIAL);
    expect(partial.items[0].remainingInTransitQty).toBe(2);

    // 4. Final Receive: 1 accepted, 1 damaged -> COMPLETED
    const completed = await transferService.receiveTransferOrder(
      draft.id,
      {
        note: 'Nhận đợt 2 (1 đạt, 1 rách khi vận chuyển)',
        items: [{ skuId: SKU_LINEN, acceptedQty: 1, damagedQty: 1 }],
      },
      { actorId: 'hn-staff-1' },
    );
    expect(WarehouseTransferOrderDtoSchema.safeParse(completed).success).toBe(true);
    expect(completed.status).toBe(WarehouseTransferStatus.COMPLETED);
    expect(completed.totalReceivedQty).toBe(5);
    expect(completed.totalDamagedQty).toBe(1);

    // Verify dest stock_levels, valuations & FIFO lot
    const dstFinal = await db.query<{ available_qty: number; in_transit_qty: number; damaged_qty: number }>(
      'SELECT available_qty, in_transit_qty, damaged_qty FROM stock_levels WHERE sku_id = $1 AND warehouse_id = $2',
      [SKU_LINEN, WH_HN_ID],
    );
    expect(Number(dstFinal.rows[0].available_qty)).toBe(5);
    expect(Number(dstFinal.rows[0].in_transit_qty)).toBe(0);
    expect(Number(dstFinal.rows[0].damaged_qty)).toBe(1);

    const destVal = await inventoryService.getValuations({
      skuId: SKU_LINEN,
      warehouseCode: 'HN_ATELIER',
    });
    expect(destVal.items[0].weightedAvgCostVnd).toBe(520_000);
    expect(destVal.items[0].totalInventoryValueVnd).toBe(5 * 520_000);
    expect(destVal.fifoLots[0].batchCode).toBe('LOT-TRF-LINEN-01');

    // Verify BOTH warehouse Stock Cards & global Stock Card are 100% balanced!
    const srcCard = await inventoryService.getStockCard(SKU_LINEN, { warehouseCode: 'CENTRAL_WH' });
    const dstCard = await inventoryService.getStockCard(SKU_LINEN, { warehouseCode: 'HN_ATELIER' });
    const globalCard = await inventoryService.getStockCard(SKU_LINEN, {});
    expect(srcCard.balanced).toBe(true);
    expect(srcCard.equation?.qtyVariance).toBe(0);
    expect(srcCard.equation?.valueVarianceVnd).toBe(0);
    expect(dstCard.balanced).toBe(true);
    expect(dstCard.equation?.qtyVariance).toBe(0);
    expect(dstCard.equation?.valueVarianceVnd).toBe(0);
    expect(globalCard.balanced).toBe(true);
    expect(globalCard.equation?.qtyVariance).toBe(0);
    expect(globalCard.equation?.valueVarianceVnd).toBe(0);

    // Verify ledger contains both TRANSFER_IN_TRANSIT and TRANSFER_IN
    const reasonsRes = await db.query<{ reason: string }>(
      'SELECT DISTINCT reason FROM inventory_ledger WHERE sku_id = $1',
      [SKU_LINEN],
    );
    const reasons = new Set(reasonsRes.rows.map((r) => r.reason));
    expect(reasons.has(InventoryLedgerReason.TRANSFER_IN_TRANSIT)).toBe(true);
    expect(reasons.has(InventoryLedgerReason.TRANSFER_IN)).toBe(true);
  }, 90_000);

  it('DoD #5: enforces strict 403 Forbidden cross-supplier isolation on RFQ/PO/ASN/Invoice/RTV/Statement/Payable and 0 NHAP_AI visibility', async () => {
    const {
      procurementService,
      sourcingService,
      financeService,
      partnerController,
    } = await createStage6Harness();

    const futureDate = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);

    // Create Supplier-B-only RFQ
    const rfqB = await sourcingService.createRfq(
      {
        title: 'RFQ Riêng Xưởng B',
        warehouseCode: 'CENTRAL_WH',
        invitedSupplierIds: [SUP_B_ID],
        targetDeliveryDate: futureDate,
        publishImmediately: true,
        items: [{ skuId: SKU_LINEN, requestedQty: 15, targetUnitCostVnd: 500_000 }],
      },
      { actorId: 'admin-1' },
    );

    // Create Supplier-B NHAP_AI draft PO AND Supplier-B Confirmed PO -> ASN -> GRN -> Invoice -> RTV -> Statement
    const draftPoB = await procurementService.createPurchaseOrder(
      {
        supplierId: SUP_B_ID,
        warehouseCode: 'CENTRAL_WH',
        expectedDeliveryDate: futureDate,
        createdSource: PurchaseOrderCreatedSource.AI_COPILOT,
        items: [{ skuId: SKU_LINEN, orderedQty: 10, unitCostVnd: 500_000 }],
      },
      { forceAiDraft: true, actorId: 'ai-copilot', correlationId: 'corr-iso-draft' },
    );

    const poB = await procurementService.createPurchaseOrder(
      {
        supplierId: SUP_B_ID,
        warehouseCode: 'CENTRAL_WH',
        expectedDeliveryDate: futureDate,
        createdSource: PurchaseOrderCreatedSource.USER,
        items: [{ skuId: SKU_LINEN, orderedQty: 10, unitCostVnd: 500_000 }],
      },
      { forceAiDraft: false, actorId: 'admin-1', correlationId: 'corr-iso-po' },
    );
    await procurementService.confirmPartnerPurchaseOrder(
      SUP_B_ID,
      poB.id,
      { confirmedDeliveryDate: futureDate },
      { actorId: 'sup-b-user', correlationId: 'corr-iso-conf' },
    );
    const asnB = await sourcingService.createPartnerAsn(
      SUP_B_ID,
      {
        poId: poB.id,
        carrierName: 'Truck B',
        vehicleOrTracking: '29C-123.45',
        etaDate: futureDate,
        dispatchImmediately: false,
        items: [{ poItemId: poB.items[0].id, skuId: SKU_LINEN, shippedQty: 10, batchCode: 'LOT-B-01' }],
      },
      { actorId: 'sup-b-user' },
    );
    const grnB = await procurementService.createGoodsReceipt(
      {
        poId: poB.id,
        warehouseCode: 'CENTRAL_WH',
        freightCostVnd: 0,
        importDutyVnd: 0,
        packagingCostVnd: 0,
        otherLandedCostVnd: 0,
        items: [
          {
            poItemId: poB.items[0].id,
            skuId: SKU_LINEN,
            receivedQty: 10,
            acceptedQty: 9,
            rejectedDefectQty: 1,
            batchCode: 'LOT-B-01',
          },
        ],
      },
      { actorId: 'wh-mgr-1', correlationId: 'corr-iso-grn' },
    );
    const invB = await financeService.submitPartnerInvoice(
      SUP_B_ID,
      {
        poId: poB.id,
        grnId: grnB.id,
        invoiceNumber: 'INV-SUPB-001',
        invoiceDate: futureDate,
        subtotalVnd: 4_500_000,
      },
      { actorId: 'sup-b-user' },
    );
    const rtvB = await financeService.createRtv(
      {
        supplierId: SUP_B_ID,
        poId: poB.id,
        grnId: grnB.id,
        warehouseCode: 'CENTRAL_WH',
        reason: 'Lỗi vải xưởng B',
        items: [{ skuId: SKU_LINEN, qty: 1, unitCostVnd: 500_000, defectReasonCode: 'FABRIC_HOLE' }],
      },
      { actorId: 'wh-mgr-1' },
    );
    await financeService.shipRtv(rtvB.id, { payableId: grnB.payableId! }, { actorId: 'wh-mgr-1' });
    const stmtB = await financeService.generateMonthlyStatement(
      { supplierId: SUP_B_ID, periodMonth: new Date().toISOString().slice(0, 7) },
      { actorId: 'admin-1' },
    );

    // 1. ZERO NHAP_AI visibility for Supplier B itself!
    const supBPos = await procurementService.listPartnerPurchaseOrders(SUP_B_ID);
    expect(supBPos.some((p) => p.status === PurchaseOrderStatus.NHAP_AI)).toBe(false);
    expect(supBPos.some((p) => p.id === draftPoB.id)).toBe(false);
    await expect(procurementService.getPartnerPurchaseOrder(SUP_B_ID, draftPoB.id)).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.PO_DRAFT_FORBIDDEN_FOR_SUPPLIER,
    });
    await expect(
      sourcingService.submitPartnerPoCounterOffer(SUP_B_ID, draftPoB.id, {
        reason: 'Trying to touch NHAP_AI',
        items: [{ skuId: SKU_LINEN, proposedQty: 10, proposedUnitCostVnd: 480_000 }],
      }),
    ).rejects.toMatchObject({ status: 403 });

    // 2. Partner A accessing ANY Partner B resource MUST receive 403 Forbidden!
    expect(await sourcingService.listPartnerRfqs(SUP_A_ID)).toEqual([]);
    await expect(sourcingService.getPartnerRfq(SUP_A_ID, rfqB.id)).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.FORBIDDEN,
    });
    await expect(
      sourcingService.submitPartnerRfqQuote(SUP_A_ID, rfqB.id, {
        items: [{ skuId: SKU_LINEN, quotedQty: 15, unitCostVnd: 490_000 }],
      }),
    ).rejects.toMatchObject({ status: 403, code: ErrorCode.FORBIDDEN });

    await expect(procurementService.getPartnerPurchaseOrder(SUP_A_ID, poB.id)).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.FORBIDDEN,
    });
    await expect(
      sourcingService.submitPartnerPoCounterOffer(SUP_A_ID, poB.id, {
        reason: 'Cross-tenant counter offer',
        items: [{ skuId: SKU_LINEN, proposedQty: 10, proposedUnitCostVnd: 400_000 }],
      }),
    ).rejects.toMatchObject({ status: 403, code: ErrorCode.FORBIDDEN });
    await expect(sourcingService.listPoRevisions(poB.id, SUP_A_ID)).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.FORBIDDEN,
    });

    await expect(sourcingService.getAsnById(asnB.id, SUP_A_ID)).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.FORBIDDEN,
    });
    await expect(sourcingService.dispatchPartnerAsn(SUP_A_ID, asnB.id)).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.FORBIDDEN,
    });
    await expect(sourcingService.generateAsnPackingListPdfBuffer(asnB.id, SUP_A_ID)).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.FORBIDDEN,
    });

    await expect(financeService.getInvoiceById(invB.invoice.id, SUP_A_ID)).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.FORBIDDEN,
    });
    await expect(
      financeService.submitPartnerInvoice(SUP_A_ID, {
        poId: poB.id,
        invoiceNumber: 'INV-HIJACK-001',
        invoiceDate: futureDate,
        subtotalVnd: 4_500_000,
      }),
    ).rejects.toMatchObject({ status: 403, code: ErrorCode.FORBIDDEN });

    await expect(financeService.getRtvById(rtvB.id, SUP_A_ID)).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.FORBIDDEN,
    });
    await expect(financeService.acknowledgePartnerRtv(SUP_A_ID, rtvB.id)).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.FORBIDDEN,
    });

    await expect(financeService.getStatementById(stmtB.id, SUP_A_ID)).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.FORBIDDEN,
    });
    await expect(financeService.confirmPartnerStatement(SUP_A_ID, stmtB.id)).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.FORBIDDEN,
    });
    await expect(
      financeService.disputePartnerStatement(SUP_A_ID, stmtB.id, { reason: 'Cross-tenant dispute' }),
    ).rejects.toMatchObject({ status: 403, code: ErrorCode.FORBIDDEN });

    await expect(financeService.listPayableInstallments(grnB.payableId!, SUP_A_ID)).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.FORBIDDEN,
    });

    // 3. Controller-level spoofed query/body supplierId override MUST be blocked with 403!
    const reqSupA = {
      headers: { 'x-supplier-id': SUP_A_ID, 'x-user-id': 'sup-a-user' },
    } as unknown as Request;
    await expect(partnerController.listPartnerRfqs(SUP_B_ID, reqSupA)).rejects.toMatchObject({
      status: 403,
      code: ErrorCode.FORBIDDEN,
    });
    await expect(
      partnerController.updatePartnerProfile({ supplierId: SUP_B_ID, bankName: 'Spoofed' }, reqSupA),
    ).rejects.toMatchObject({ status: 403, code: ErrorCode.FORBIDDEN });
  }, 90_000);

  it('seeds Stage 6 KYC profiles, MOQ price tiers, sample RFQ & SLA baseline 2x idempotently with 0 errors', async () => {
    const { db } = await createStage6Harness({ skipBaseFixtures: true });

    const first = await seedInventoryDatabase(db);
    const second = await seedInventoryDatabase(db);
    expect(first.skipped).toBe(false);
    expect(second.skipped).toBe(true);

    const kycCheck = await db.query<{ cnt: number }>(
      "SELECT COUNT(*)::int AS cnt FROM suppliers WHERE kyc_status = 'VERIFIED' AND tax_code IS NOT NULL AND bank_account_no IS NOT NULL",
    );
    expect(Number(kycCheck.rows[0].cnt)).toBe(3);

    const catalogCheck = await db.query<{ cnt: number }>(
      'SELECT COUNT(*)::int AS cnt FROM supplier_sku_catalog',
    );
    expect(Number(catalogCheck.rows[0].cnt)).toBeGreaterThanOrEqual(100);

    const tierCheck = await db.query<{ cnt: number }>(
      'SELECT COUNT(*)::int AS cnt FROM supplier_price_tiers',
    );
    expect(Number(tierCheck.rows[0].cnt)).toBeGreaterThanOrEqual(300);

    const rfqCheck = await db.query<{ cnt: number }>(
      "SELECT COUNT(*)::int AS cnt FROM rfq_requests WHERE rfq_number = 'RFQ-2026-SEED01' AND status = 'RFQ_OPEN'",
    );
    expect(Number(rfqCheck.rows[0].cnt)).toBe(1);

    const slaCheck = await db.query<{ cnt: number }>(
      'SELECT COUNT(*)::int AS cnt FROM supplier_sla_snapshots',
    );
    expect(Number(slaCheck.rows[0].cnt)).toBe(3);
  }, 90_000);

  it('Audit Regression (INV-5 & INV-6): persists paymentTermCode on Admin PO revision and blocks cross-SKU offsetting 3-Way Match bypass (+2 / -2)', async () => {
    const { db, procurementService, sourcingService, financeService } = await createStage6Harness();
    const futureDate = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);

    const po = await procurementService.createPurchaseOrder(
      {
        supplierId: SUP_A_ID,
        warehouseCode: 'CENTRAL_WH',
        expectedDeliveryDate: futureDate,
        createdSource: PurchaseOrderCreatedSource.USER,
        items: [
          { skuId: SKU_SILK, skuCode: 'AT-SILK-M', orderedQty: 5, unitCostVnd: 500_000 },
          { skuId: SKU_LINEN, skuCode: 'AT-LINEN-M', orderedQty: 5, unitCostVnd: 500_000 },
        ],
      },
      { forceAiDraft: false, actorId: 'admin-1', correlationId: 'corr-audit-b2b' },
    );

    // INV-5: Admin passes `paymentTermCode` (not `proposedPaymentTermCode`) -> BOTH revision & PO header MUST update!
    const revRes = await sourcingService.adminRevisePurchaseOrder(
      po.id,
      {
        paymentTermCode: 'NET_45',
        reason: 'Cập nhật điều khoản thanh toán NET_45',
        items: [
          { skuId: SKU_SILK, proposedQty: 5, proposedUnitCostVnd: 500_000 },
          { skuId: SKU_LINEN, proposedQty: 5, proposedUnitCostVnd: 500_000 },
        ],
      },
      { actorId: 'admin-1' },
    );
    expect(revRes.revision.proposedPaymentTermCode).toBe('NET_45');
    const poAfterRev = await db.query<{ payment_term_code: string }>(
      'SELECT payment_term_code FROM purchase_orders WHERE id = $1',
      [po.id],
    );
    expect(poAfterRev.rows[0].payment_term_code).toBe('NET_45');

    // Confirm PO & GRN exact 5 + 5 = 10 units (5,000,000 VND)
    await procurementService.confirmPartnerPurchaseOrder(
      SUP_A_ID,
      po.id,
      { confirmedDeliveryDate: futureDate },
      { actorId: 'sup-a-1', correlationId: 'corr-audit-conf' },
    );
    const poItemsRes = await db.query<{ id: string; sku_id: string }>(
      'SELECT id, sku_id FROM purchase_order_items WHERE po_id = $1',
      [po.id],
    );
    const silkPoItem = poItemsRes.rows.find((r) => r.sku_id === SKU_SILK)!;
    const linenPoItem = poItemsRes.rows.find((r) => r.sku_id === SKU_LINEN)!;

    const grn = await procurementService.createGoodsReceipt(
      {
        poId: po.id,
        warehouseCode: 'CENTRAL_WH',
        freightCostVnd: 0,
        importDutyVnd: 0,
        packagingCostVnd: 0,
        otherLandedCostVnd: 0,
        items: [
          { poItemId: silkPoItem.id, skuId: SKU_SILK, receivedQty: 5, acceptedQty: 5, rejectedDefectQty: 0, batchCode: 'LOT-A-1' },
          { poItemId: linenPoItem.id, skuId: SKU_LINEN, receivedQty: 5, acceptedQty: 5, rejectedDefectQty: 0, batchCode: 'LOT-A-2' },
        ],
      },
      { actorId: 'wh-1', correlationId: 'corr-audit-grn' },
    );

    // INV-6: Invoice offsets +2 on SKU_SILK and -2 on SKU_LINEN (aggregate qty = 10, aggregate VND = 5,000,000!)
    // 3-Way Match MUST detect per-SKU line qty mismatch and hold as VARIANCE_HOLD!
    const invRes = await financeService.submitPartnerInvoice(
      SUP_A_ID,
      {
        poId: po.id,
        grnId: grn.id,
        invoiceNumber: 'INV-OFFSET-BYPASS-01',
        invoiceDate: futureDate,
        subtotalVnd: 5_000_000,
        lines: [
          { poItemId: silkPoItem.id, skuId: SKU_SILK, invoicedQty: 7, unitPriceVnd: 500_000 },
          { poItemId: linenPoItem.id, skuId: SKU_LINEN, invoicedQty: 3, unitPriceVnd: 500_000 },
        ],
      },
      { actorId: 'sup-a-1' },
    );
    expect(invRes.matchResult.matchStatus).toBe(SupplierInvoiceMatchStatus.VARIANCE_HOLD);
    expect(invRes.matchResult.matched).toBe(false);
    expect(invRes.matchResult.reasons.some((r) => r.includes('SKU'))).toBe(true);
  }, 90_000);
});
