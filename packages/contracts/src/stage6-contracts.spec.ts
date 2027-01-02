import { describe, expect, it } from 'vitest';
import {
  ALL_PERMISSIONS,
  ALL_ROLES,
  AdminConfirmCodOrderDtoSchema,
  AdminCreateOrderSchema,
  AdminEditOrderSchema,
  AdminShipOrderRequestSchema,
  ApproveRmaDtoSchema,
  AsnItemSchema,
  BatchCycleCountItemDtoSchema,
  BatchCycleCountRequestDtoSchema,
  BatchCycleCountResponseDtoSchema,
  CANONICAL_PO_STATUSES,
  CancelOrderItemSchema,
  CanonicalPoStatus,
  CanonicalPoStatusSchema,
  CatalogSkuDirectoryItemDtoSchema,
  CodReconciliationStatus,
  CodSettlementBatchDtoSchema,
  CodSettlementImportSchema,
  CodSettlementLineDtoSchema,
  CompleteO2OReservationPosDtoSchema,
  CompleteRmaQcDtoSchema,
  CreateAsnSchema,
  CreateReplacementOrderSchema,
  CreateRfqRequestSchema,
  CreateRmaRequestDtoSchema,
  CreateRtvSchema,
  CreateWarehouseTransferSchema,
  EVENT_NAMES,
  GenerateSupplierStatementSchema,
  LAYER5_RESTRICTED_FIELD_KEYS,
  OrderChannel,
  OrderChannelSchema,
  OrderDtoSchema,
  OrderEditHistoryDtoSchema,
  OrderItemCancelledPaidPayloadSchema,
  OrderItemDtoSchema,
  OrderShipmentDtoSchema,
  PaymentMethod,
  PaymentMethodSchema,
  PaymentProvider,
  PaymentProviderSchema,
  Permission,
  PermissionSchema,
  PickingListDtoSchema,
  PoCounterOfferSchema,
  PoRevisionDecisionSchema,
  PoRevisionDtoSchema,
  PublicOrderLookupQuerySchema,
  PublicOrderLookupResponseSchema,
  PurchaseOrderStatus,
  PurchaseOrderStatusSchema,
  ROLE_DISPLAY_LABELS_VI,
  ROLE_PERMISSIONS,
  ReceiveWarehouseTransferSchema,
  ReleaseO2OReservationDtoSchema,
  RmaType,
  RmaTypeSchema,
  isPoStatusEligibleForGrn,
  normalizeCanonicalPoStatus,
  RecordPayableInstallmentSchema,
  ReturnToVendorDtoSchema,
  RfqQuoteDtoSchema,
  RfqRequestDtoSchema,
  RmaItemInputSchema,
  RmaRequestDtoSchema,
  Role,
  STAGE6_PURCHASE_ORDER_STATUSES,
  STAGE6_RESTRICTED_FIELD_KEYS,
  ShipmentItemDtoSchema,
  ShippingMethod,
  ShippingMethodSchema,
  SplitShipmentRequestSchema,
  SubmitRfqQuoteSchema,
  SubmitSupplierInvoiceSchema,
  SupplierDebitNoteDtoSchema,
  SupplierInvoiceDtoSchema,
  SupplierKycProfileSchema,
  SupplierPayableStatus,
  SupplierPayableStatusSchema,
  SupplierPaymentInstallmentDtoSchema,
  SupplierPriceTierSchema,
  SupplierShipmentAsnDtoSchema,
  SupplierSkuCatalogItemSchema,
  SupplierSlaSnapshotDtoSchema,
  SupplierStatementActionSchema,
  SupplierStatementDtoSchema,
  ThreeWayMatchResultSchema,
  WarehouseTransferOrderDtoSchema,
  WarehouseTransferStatus,
  WarehouseTransferStatusSchema,
  hasPermission,
  isLayer5RestrictedFieldKey,
} from './index';

describe('@atelier/contracts — Stage 6.1 Extended RBAC, OMS/POS, Split Shipments, Transfers & 16 B2B P2P Contracts', () => {
  it('preserves all 6 Vietnamese RBAC role labels and enforces all 9 new Stage 6 permissions', () => {
    expect(ALL_ROLES).toHaveLength(6);
    expect(ROLE_DISPLAY_LABELS_VI[Role.SUPER_ADMIN]).toBe('Quản trị cao nhất');
    expect(ROLE_DISPLAY_LABELS_VI[Role.CATALOG_AI_OPERATOR]).toBe('Vận hành Sản phẩm & AI');
    expect(ROLE_DISPLAY_LABELS_VI[Role.WAREHOUSE_MANAGER]).toBe('Quản lý Kho vận');
    expect(ROLE_DISPLAY_LABELS_VI[Role.ORDER_STAFF]).toBe('Nhân viên Đơn hàng');
    expect(ROLE_DISPLAY_LABELS_VI[Role.SUPPLIER]).toBe('Đối tác Cung ứng');
    expect(ROLE_DISPLAY_LABELS_VI[Role.CUSTOMER]).toBe('Khách hàng');

    const newPermissions = [
      Permission.ORDER_CREATE_POS,
      Permission.ORDER_EDIT,
      Permission.ORDER_COD_RECONCILE,
      Permission.PROCUREMENT_RFQ_MANAGE,
      Permission.PROCUREMENT_3WAY_MATCH,
      Permission.PROCUREMENT_RTV_MANAGE,
      Permission.SUPPLIER_RFQ_QUOTE,
      Permission.SUPPLIER_ASN_MANAGE,
      Permission.SUPPLIER_INVOICE_SUBMIT,
    ] as const;

    for (const perm of newPermissions) {
      expect(ALL_PERMISSIONS).toContain(perm);
      expect(PermissionSchema.parse(perm)).toBe(perm);
    }

    // order.create.pos & order.edit -> SUPER_ADMIN, ORDER_STAFF
    expect(hasPermission(Role.SUPER_ADMIN, Permission.ORDER_CREATE_POS)).toBe(true);
    expect(hasPermission(Role.ORDER_STAFF, Permission.ORDER_CREATE_POS)).toBe(true);
    expect(hasPermission(Role.WAREHOUSE_MANAGER, Permission.ORDER_CREATE_POS)).toBe(false);
    expect(hasPermission(Role.CATALOG_AI_OPERATOR, Permission.ORDER_CREATE_POS)).toBe(false);
    expect(hasPermission(Role.SUPPLIER, Permission.ORDER_CREATE_POS)).toBe(false);
    expect(hasPermission(Role.CUSTOMER, Permission.ORDER_CREATE_POS)).toBe(false);

    expect(hasPermission(Role.SUPER_ADMIN, Permission.ORDER_EDIT)).toBe(true);
    expect(hasPermission(Role.ORDER_STAFF, Permission.ORDER_EDIT)).toBe(true);
    expect(hasPermission(Role.WAREHOUSE_MANAGER, Permission.ORDER_EDIT)).toBe(false);

    // order.cod.reconcile -> SUPER_ADMIN only
    expect(hasPermission(Role.SUPER_ADMIN, Permission.ORDER_COD_RECONCILE)).toBe(true);
    expect(hasPermission(Role.ORDER_STAFF, Permission.ORDER_COD_RECONCILE)).toBe(false);
    expect(hasPermission(Role.WAREHOUSE_MANAGER, Permission.ORDER_COD_RECONCILE)).toBe(false);
    expect(hasPermission(Role.SUPPLIER, Permission.ORDER_COD_RECONCILE)).toBe(false);

    // procurement.{rfq.manage, 3way.match, rtv.manage} -> SUPER_ADMIN, WAREHOUSE_MANAGER
    for (const perm of [
      Permission.PROCUREMENT_RFQ_MANAGE,
      Permission.PROCUREMENT_3WAY_MATCH,
      Permission.PROCUREMENT_RTV_MANAGE,
    ]) {
      expect(hasPermission(Role.SUPER_ADMIN, perm)).toBe(true);
      expect(hasPermission(Role.WAREHOUSE_MANAGER, perm)).toBe(true);
      expect(hasPermission(Role.ORDER_STAFF, perm)).toBe(false);
      expect(hasPermission(Role.CATALOG_AI_OPERATOR, perm)).toBe(false);
      expect(hasPermission(Role.SUPPLIER, perm)).toBe(false);
      expect(hasPermission(Role.CUSTOMER, perm)).toBe(false);
    }

    // supplier.{rfq.quote, asn.manage, invoice.submit} -> SUPPLIER
    for (const perm of [
      Permission.SUPPLIER_RFQ_QUOTE,
      Permission.SUPPLIER_ASN_MANAGE,
      Permission.SUPPLIER_INVOICE_SUBMIT,
    ]) {
      expect(hasPermission(Role.SUPPLIER, perm)).toBe(true);
      expect(hasPermission(Role.ORDER_STAFF, perm)).toBe(false);
      expect(hasPermission(Role.CUSTOMER, perm)).toBe(false);
      expect(ROLE_PERMISSIONS[Role.SUPPLIER]).toContain(perm);
    }
  });

  it('validates Stage 6 OMS/POS, Pre-Pack Edit, Split Shipments, ViettelPost, Picking List, Multi-line RMA, COD Settlement & Public Lookup schemas', () => {
    expect(PaymentMethodSchema.parse(PaymentMethod.CASH)).toBe('CASH');
    expect(PaymentMethodSchema.parse(PaymentMethod.POS_CARD)).toBe('POS_CARD');
    expect(PaymentProviderSchema.parse(PaymentProvider.CASH)).toBe('CASH');
    expect(PaymentProviderSchema.parse(PaymentProvider.POS_CARD)).toBe('POS_CARD');
    expect(ShippingMethodSchema.parse(ShippingMethod.VIETTEL_POST)).toBe('VIETTEL_POST');

    for (const ch of ['STOREFRONT', 'SHOWROOM_POS', 'TELESALE', 'ZALO_OA', 'DRAFT'] as const) {
      expect(OrderChannelSchema.parse(ch)).toBe(ch);
    }

    const posOrder = AdminCreateOrderSchema.parse({
      orderChannel: OrderChannel.SHOWROOM_POS,
      customerName: 'Nguyễn Minh Anh',
      customerPhone: '0901234567',
      paymentMethod: PaymentMethod.CASH,
      shippingMethod: ShippingMethod.PICKUP,
      immediateCounterHandover: true,
      items: [{ skuId: 'sku-001', qty: 2, warehouseCode: 'HCM_SHOWROOM' }],
    });
    expect(posOrder.orderChannel).toBe('SHOWROOM_POS');
    expect(posOrder.immediateCounterHandover).toBe(true);

    const editReq = AdminEditOrderSchema.parse({
      shippingAddress: { streetLine: '18 Phan Đình Phùng' },
      reason: 'Khách đổi địa chỉ giao hàng trước khi đóng gói',
      items: [{ orderItemId: 'oi-1', assignedWarehouseCode: 'HN_ATELIER' }],
    });
    expect(editReq.reason).toContain('địa chỉ');
    for (const goodsChange of [{ sizeCode: 'L' }, { newSkuId: 'sku-2' }, { qty: 2 }]) {
      expect(
        AdminEditOrderSchema.safeParse({
          reason: 'Khách đổi hàng',
          items: [{ orderItemId: 'oi-1', assignedWarehouseCode: 'HN_ATELIER', ...goodsChange }],
        }).success,
      ).toBe(false);
    }

    const editHist = OrderEditHistoryDtoSchema.parse({
      id: 'hist-1',
      orderId: 'ord-1',
      versionNo: 2,
      editedBy: 'staff-1',
      reason: 'Đổi size S -> M',
      beforeSnapshot: { sizeCode: 'S' },
      afterSnapshot: { sizeCode: 'M' },
      createdAt: '2026-12-01T10:00:00.000Z',
    });
    expect(editHist.versionNo).toBe(2);

    const cancelItem = CancelOrderItemSchema.parse({
      qty: 1,
      reason: 'Khách hủy bớt 1 chiếc trước đóng gói',
    });
    expect(cancelItem.qty).toBe(1);

    const shipmentItem = ShipmentItemDtoSchema.parse({
      id: 'si-1',
      shipmentId: 'shp-1',
      orderItemId: 'oi-1',
      skuId: 'sku-1',
      qty: 1,
    });

    const splitReq = SplitShipmentRequestSchema.parse({
      groups: [
        {
          warehouseCode: 'HN_ATELIER',
          carrier: ShippingMethod.VIETTEL_POST,
          weightGrams: 650,
          items: [{ orderItemId: 'oi-1', skuId: 'sku-1', qty: 1 }],
        },
      ],
    });
    expect(splitReq.groups).toHaveLength(1);

    const shipment = OrderShipmentDtoSchema.parse({
      id: 'shp-1',
      orderId: 'ord-1',
      warehouseCode: 'HN_ATELIER',
      carrier: ShippingMethod.VIETTEL_POST,
      trackingCode: 'VTP-2026-0001',
      status: 'READY_TO_PICK',
      packPhotoUrl: null,
      codCollectVnd: 1_500_000,
      labelPdfUrl: '/api/v1/admin/shipments/shp-1/label-pdf',
      codReconciliationStatus: CodReconciliationStatus.UNRECONCILED,
      codRemittedVnd: 0,
      items: [shipmentItem],
      updatedAt: '2026-12-01T10:05:00.000Z',
    });
    expect(shipment.codReconciliationStatus).toBe('UNRECONCILED');

    const orderDto = OrderDtoSchema.parse({
      id: 'ord-1',
      orderCode: 'ORD-2026-0001',
      userId: 'user-1',
      guestSessionId: null,
      customerEmail: 'khach@atelier.local',
      orderChannel: OrderChannel.TELESALE,
      editVersion: 2,
      status: 'SHIPPED',
      paymentMethod: PaymentMethod.COD,
      shippingMethod: ShippingMethod.VIETTEL_POST,
      shippingAddress: {
        recipientName: 'Lan Anh',
        phone: '0901234567',
        provinceName: 'Hà Nội',
        districtName: 'Ba Đình',
        wardName: 'Quán Thánh',
        streetLine: '18 Phan Đình Phùng',
      },
      deliveryDate: null,
      deliverySlot: null,
      packagingOptionId: null,
      packagingPriceVnd: 0,
      giftNote: null,
      voucherCode: null,
      subtotalVnd: 2_890_000,
      comboDiscountVnd: 0,
      voucherDiscountVnd: 0,
      shippingFeeVnd: 30_000,
      totalAmountVnd: 2_920_000,
      reservationId: 'res-1',
      reservationExpiresAt: null,
      paidAt: null,
      deliveredAt: null,
      cancelledAt: null,
      cancelReason: null,
      items: [],
      shipment,
      shipments: [shipment],
      createdAt: '2026-12-01T09:00:00.000Z',
      updatedAt: '2026-12-01T10:05:00.000Z',
    });
    expect(orderDto.shipments).toHaveLength(1);

    const shipReq = AdminShipOrderRequestSchema.parse({
      carrier: ShippingMethod.VIETTEL_POST,
      weightGrams: 750,
      warehouseCode: 'HN_ATELIER',
      trackingCodeOverride: 'VTP-CUSTOM-999',
      shipmentId: 'shp-1',
    });
    expect(shipReq.carrier).toBe('VIETTEL_POST');

    const pickingList = PickingListDtoSchema.parse({
      orderId: 'ord-1',
      orderCode: 'ORD-2026-0001',
      orderStatus: 'PACKING',
      recipientName: 'Lan Anh',
      shippingAddressSummary: '18 Phan Đình Phùng, Ba Đình, Hà Nội',
      totalItemsQty: 2,
      warehouses: [
        {
          warehouseCode: 'HN_ATELIER',
          totalQty: 2,
          items: [
            {
              orderItemId: 'oi-1',
              skuId: 'sku-1',
              skuCode: 'AT-BLZ-M',
              productName: 'Áo Blazer Linen',
              colorName: 'Ngà',
              sizeCode: 'M',
              qty: 2,
              binLocation: 'A-01-02',
            },
          ],
        },
      ],
      generatedAt: '2026-12-01T10:00:00.000Z',
    });
    expect(pickingList.warehouses[0]?.items[0]?.binLocation).toBe('A-01-02');

    // Multi-line RMA & Replacement Order
    const rmaLine = RmaItemInputSchema.parse({
      orderItemId: 'oi-1',
      skuId: 'sku-1',
      targetSkuId: 'sku-2',
      qty: 1,
      reason: 'Hơi chật vai',
      evidencePhotoUrls: ['https://cdn.atelier.local/rma/1.jpg'],
    });
    const multiLineRma = CreateRmaRequestDtoSchema.parse({
      type: 'SIZE_EXCHANGE',
      reasonCode: 'SAI_KICH_CO_CHAT',
      items: [rmaLine],
    });
    expect(multiLineRma.items).toHaveLength(1);

    const replReq = CreateReplacementOrderSchema.parse({
      targetSkuId: 'sku-2',
      warehouseCode: 'HN_ATELIER',
      carrier: ShippingMethod.VIETTEL_POST,
    });
    expect(replReq.carrier).toBe('VIETTEL_POST');

    const rmaDto = RmaRequestDtoSchema.parse({
      id: 'rma-1',
      rmaCode: 'RMA-2026-0001',
      orderId: 'ord-1',
      orderItemId: 'oi-1',
      userId: 'user-1',
      productId: 'prod-1',
      skuId: 'sku-1',
      targetSkuId: 'sku-2',
      qty: 1,
      type: 'SIZE_EXCHANGE',
      exchangeMode: 'STANDARD_QC',
      reasonCode: 'SAI_KICH_CO_CHAT',
      status: 'RMA_APPROVED',
      customerNote: 'Đổi sang size L',
      evidencePhotoUrls: [],
      exchangeReservationId: null,
      refundAmountVnd: null,
      refundTransactionId: null,
      replacementOrderId: 'ord-ex-1',
      replacementOrderCode: 'ORD-EX-2026-0001',
      priceDifferenceVnd: 0,
      supplierBatchCode: 'BATCH-01',
      createdAt: '2026-12-01T11:00:00.000Z',
      updatedAt: '2026-12-01T11:10:00.000Z',
    });
    expect(rmaDto.replacementOrderCode).toBe('ORD-EX-2026-0001');

    // COD Settlement
    const codImport = CodSettlementImportSchema.parse({
      carrier: ShippingMethod.VIETTEL_POST,
      statementRef: 'VTP-COD-2026-12',
      lines: [{ trackingCode: 'VTP-2026-0001', actualCodVnd: 1_500_000, actualFeeVnd: 28_000 }],
    });
    expect(codImport.lines).toHaveLength(1);

    const codLine = CodSettlementLineDtoSchema.parse({
      id: 'cl-1',
      batchId: 'cb-1',
      shipmentId: 'shp-1',
      orderCode: 'ORD-2026-0001',
      trackingCode: 'VTP-2026-0001',
      expectedCodVnd: 1_500_000,
      actualCodVnd: 1_500_000,
      codVarianceVnd: 0,
      expectedFeeVnd: 25_000,
      actualFeeVnd: 28_000,
      carrierFeeVarianceVnd: 3_000,
      matchStatus: 'MATCHED',
    });
    const codBatch = CodSettlementBatchDtoSchema.parse({
      id: 'cb-1',
      batchCode: 'COD-BATCH-001',
      carrier: 'VIETTEL_POST',
      status: 'RECONCILED',
      totalLines: 1,
      matchedCount: 1,
      mismatchCount: 0,
      notFoundCount: 0,
      totalExpectedCodVnd: 1_500_000,
      totalActualCodVnd: 1_500_000,
      carrierFeeVarianceVnd: 3_000,
      lines: [codLine],
      createdAt: '2026-12-01T12:00:00.000Z',
    });
    expect(codBatch.matchedCount).toBe(1);

    // Public Order Lookup (PII-masked)
    expect(
      PublicOrderLookupQuerySchema.parse({ orderCode: 'ORD-2026-0001', phone: '0901234567' })
        .orderCode,
    ).toBe('ORD-2026-0001');

    const publicLookup = PublicOrderLookupResponseSchema.parse({
      orderCode: 'ORD-2026-0001',
      status: 'SHIPPED',
      paymentMethod: PaymentMethod.COD,
      shippingMethod: ShippingMethod.VIETTEL_POST,
      maskedRecipientName: 'L*** A***',
      maskedPhone: '090***567',
      maskedEmail: 'kh***@atelier.local',
      maskedAddress: '18 ***, Ba Đình, Hà Nội',
      subtotalVnd: 2_890_000,
      shippingFeeVnd: 30_000,
      totalAmountVnd: 2_920_000,
      replacementOrderCode: 'ORD-EX-2026-0001',
      items: [
        {
          productName: 'Áo Blazer Linen',
          colorName: 'Ngà',
          sizeCode: 'M',
          qty: 1,
          unitPriceVnd: 2_890_000,
        },
      ],
      shipments: [
        {
          id: 'shp-1',
          carrier: 'VIETTEL_POST',
          trackingCode: 'VTP-2026-0001',
          status: 'IN_TRANSIT',
          trackingEvents: [],
          updatedAt: '2026-12-01T12:00:00.000Z',
        },
      ],
      createdAt: '2026-12-01T09:00:00.000Z',
      updatedAt: '2026-12-01T12:00:00.000Z',
    });
    expect(publicLookup.maskedPhone).toBe('090***567');

    // Stage 6 partial item refund event payload
    expect(EVENT_NAMES.ORDER_ITEM_CANCELLED_PAID).toBe('order.item_cancelled_paid');
    const itemRefundEvent = OrderItemCancelledPaidPayloadSchema.parse({
      orderId: 'ord-1',
      orderCode: 'ORD-2026-0001',
      orderItemId: 'oi-1',
      skuId: 'sku-1',
      cancelledQty: 1,
      provider: 'POS_CARD',
      refundAmountVnd: 1_200_000,
      reason: 'Hủy 1 dòng hàng',
      cancelledAt: '2026-12-01T12:30:00.000Z',
    });
    expect(itemRefundEvent.refundAmountVnd).toBe(1_200_000);
  });

  it('validates 2-step Warehouse Transfer & expanded PurchaseOrder / SupplierPayable statuses', () => {
    for (const status of [
      WarehouseTransferStatus.DRAFT,
      WarehouseTransferStatus.APPROVED,
      WarehouseTransferStatus.IN_TRANSIT,
      WarehouseTransferStatus.RECEIVED_PARTIAL,
      WarehouseTransferStatus.COMPLETED,
      WarehouseTransferStatus.CANCELLED,
    ]) {
      expect(WarehouseTransferStatusSchema.parse(status)).toBe(status);
    }

    expect(() =>
      CreateWarehouseTransferSchema.parse({
        fromWarehouseCode: 'HN_ATELIER',
        toWarehouseCode: 'HN_ATELIER',
        items: [{ skuId: 'sku-1', requestedQty: 5 }],
      }),
    ).toThrow();

    const createTransfer = CreateWarehouseTransferSchema.parse({
      fromWarehouseCode: 'HN_ATELIER',
      toWarehouseCode: 'HCM_SHOWROOM',
      items: [{ skuId: 'sku-1', requestedQty: 10 }],
    });
    expect(createTransfer.items[0]?.requestedQty).toBe(10);

    const receiveTransfer = ReceiveWarehouseTransferSchema.parse({
      items: [{ skuId: 'sku-1', acceptedQty: 9, damagedQty: 1 }],
    });
    expect(receiveTransfer.items[0]?.damagedQty).toBe(1);

    const transferOrder = WarehouseTransferOrderDtoSchema.parse({
      id: 'trf-1',
      transferCode: 'TRF-2026-0001',
      fromWarehouseCode: 'HN_ATELIER',
      toWarehouseCode: 'HCM_SHOWROOM',
      status: WarehouseTransferStatus.IN_TRANSIT,
      items: [
        {
          id: 'trfi-1',
          transferOrderId: 'trf-1',
          skuId: 'sku-1',
          requestedQty: 10,
          dispatchedQty: 10,
          receivedQty: 0,
          damagedQty: 0,
          unitCostVnd: 520_000,
          totalValueVnd: 5_200_000,
        },
      ],
      createdAt: '2026-12-01T08:00:00.000Z',
      updatedAt: '2026-12-01T09:00:00.000Z',
    });
    expect(transferOrder.status).toBe('IN_TRANSIT');

    expect(STAGE6_PURCHASE_ORDER_STATUSES).toEqual([
      'NHAP_AI',
      'PO_DRAFT',
      'PO_SENT_ZALO',
      'CHO_NCC_XAC_NHAN',
      'NEGOTIATING',
      'PO_CONFIRMED',
      'NCC_DA_XAC_NHAN',
      'SUPPLIER_REJECTED',
      'PARTIALLY_SHIPPED',
      'IN_TRANSIT',
      'PARTIAL_GRN',
      'HOAN_TAT_MOT_PHAN',
      'COMPLETED',
      'HOAN_TAT',
      'MATCHING_3WAY',
      'AP_APPROVED',
      'VARIANCE_HOLD',
      'CANCELLED',
    ]);
    for (const s of STAGE6_PURCHASE_ORDER_STATUSES) {
      expect(PurchaseOrderStatusSchema.parse(s)).toBe(s);
    }
    expect(PurchaseOrderStatusSchema.parse(PurchaseOrderStatus.DA_HUY)).toBe('DA_HUY');

    for (const ps of [
      SupplierPayableStatus.UNPAID,
      SupplierPayableStatus.PENDING_RECONCILE,
      SupplierPayableStatus.PENDING_MATCH,
      SupplierPayableStatus.AP_APPROVED,
      SupplierPayableStatus.VARIANCE_HOLD,
      SupplierPayableStatus.PARTIALLY_PAID,
      SupplierPayableStatus.PAID,
    ]) {
      expect(SupplierPayableStatusSchema.parse(ps)).toBe(ps);
    }
  });

  it('validates all 16 B2B Procure-to-Pay entity DTO and Input schemas', () => {
    const kyc = SupplierKycProfileSchema.parse({
      supplierId: 'sup-1',
      legalName: 'Công ty TNHH Dệt May Nam Việt',
      taxCode: '0101234567',
      kycStatus: 'VERIFIED',
      kycDocs: [{ docType: 'GPKD', fileName: 'gpkd.pdf', url: 'https://minio.local/gpkd.pdf' }],
      bankName: 'Vietcombank',
      bankAccountNo: '0011001234567',
      bankAccountHolder: 'CONG TY DET MAY LUA VIET',
      contractNo: 'HD-2026-001',
      contractValidFrom: '2026-01-01',
      contractValidUntil: '2026-12-31',
      paymentTermCode: '30_70',
      otifTargetPct: 95,
      slaTier: 'A',
    });
    expect(kyc.slaTier).toBe('A');

    const tier = SupplierPriceTierSchema.parse({ minQty: 50, maxQty: 199, unitCostVnd: 480_000 });
    const catalogItem = SupplierSkuCatalogItemSchema.parse({
      supplierId: 'sup-1',
      skuId: 'sku-1',
      moq: 20,
      baseUnitCostVnd: 520_000,
      leadTimeDays: 10,
      isPreferred: true,
      priceTiers: [tier],
    });
    expect(catalogItem.priceTiers[0]?.unitCostVnd).toBe(480_000);

    const createRfq = CreateRfqRequestSchema.parse({
      title: 'Báo giá lô Áo Blazer Thu Đông 2026',
      targetDeliveryDate: '2026-12-20',
      quoteDeadlineAt: '2026-12-05T17:00:00.000Z',
      invitedSupplierIds: ['sup-1', 'sup-2'],
      items: [{ skuId: 'sku-1', requestedQty: 100, targetUnitCostVnd: 490_000 }],
    });
    expect(createRfq.invitedSupplierIds).toHaveLength(2);

    const submitQuote = SubmitRfqQuoteSchema.parse({
      leadTimeDays: 9,
      paymentTermCode: 'NET_30',
      items: [{ skuId: 'sku-1', quotedQty: 100, unitCostVnd: 485_000 }],
    });
    expect(submitQuote.items[0]?.unitCostVnd).toBe(485_000);

    const quoteDto = RfqQuoteDtoSchema.parse({
      id: 'q-1',
      rfqId: 'rfq-1',
      supplierId: 'sup-1',
      status: 'AWARDED',
      totalQuotedVnd: 48_500_000,
      leadTimeDays: 9,
      items: [{ skuId: 'sku-1', quotedQty: 100, unitCostVnd: 485_000 }],
      submittedAt: '2026-12-02T09:00:00.000Z',
    });
    const rfqDto = RfqRequestDtoSchema.parse({
      id: 'rfq-1',
      rfqNumber: 'RFQ-2026-0001',
      title: 'Báo giá lô Áo Blazer Thu Đông 2026',
      warehouseCode: 'WH_HN_CENTRAL',
      status: 'RFQ_AWARDED',
      targetDeliveryDate: '2026-12-20',
      quoteDeadlineAt: '2026-12-05T17:00:00.000Z',
      invitedSupplierIds: ['sup-1', 'sup-2'],
      awardedSupplierId: 'sup-1',
      awardedQuoteId: 'q-1',
      awardedPoId: 'po-1',
      items: [{ id: 'ri-1', rfqId: 'rfq-1', skuId: 'sku-1', requestedQty: 100 }],
      quotes: [quoteDto],
      createdAt: '2026-12-01T08:00:00.000Z',
      updatedAt: '2026-12-02T10:00:00.000Z',
    });
    expect(rfqDto.awardedPoId).toBe('po-1');

    const counter = PoCounterOfferSchema.parse({
      proposedDeliveryDate: '2026-12-22',
      reason: 'Đề xuất lùi lịch giao 2 ngày do nhuộm vải linen',
      items: [{ skuId: 'sku-1', proposedQty: 100, proposedUnitCostVnd: 490_000 }],
    });
    const decision = PoRevisionDecisionSchema.parse({
      decision: 'ACCEPT',
      note: 'Chấp thuận giá 490k và ETA mới',
    });
    const revision = PoRevisionDtoSchema.parse({
      id: 'rev-1',
      poId: 'po-1',
      revisionNo: 1,
      proposedByRole: 'SUPPLIER',
      status: 'ACCEPTED',
      proposedDeliveryDate: counter.proposedDeliveryDate,
      reason: counter.reason,
      items: counter.items,
      decisionNote: decision.note,
      createdAt: '2026-12-02T11:00:00.000Z',
    });
    expect(revision.status).toBe('ACCEPTED');

    const asnItem = AsnItemSchema.parse({
      skuId: 'sku-1',
      shippedQty: 100,
      batchCode: 'BATCH-2026-12-A',
      cartonLabelCode: 'CTN-001',
    });
    const createAsn = CreateAsnSchema.parse({
      poId: 'po-1',
      carrierName: 'Xe tải nội bộ Xưởng Dệt Nam Việt',
      vehicleOrTracking: '29C-888.99',
      driverPhone: '0912345678',
      cartonCount: 4,
      etaDate: '2026-12-22',
      items: [asnItem],
    });
    const asnDto = SupplierShipmentAsnDtoSchema.parse({
      id: 'asn-1',
      asnNumber: 'ASN-2026-0001',
      poId: 'po-1',
      supplierId: 'sup-1',
      carrierName: createAsn.carrierName,
      vehicleOrTracking: createAsn.vehicleOrTracking,
      cartonCount: 4,
      etaDate: '2026-12-22',
      status: 'IN_TRANSIT',
      items: [asnItem],
      createdAt: '2026-12-20T08:00:00.000Z',
      updatedAt: '2026-12-20T09:00:00.000Z',
    });
    expect(asnDto.asnNumber).toBe('ASN-2026-0001');

    const submitInv = SubmitSupplierInvoiceSchema.parse({
      poId: 'po-1',
      grnId: 'grn-1',
      invoiceNumber: '00001234',
      invoiceSymbol: '1C26TLV',
      invoiceDate: '2026-12-22',
      subtotalVnd: 48_020_000,
      vatRatePct: 8,
      vatAmountVnd: 3_841_600,
      totalAmountVnd: 51_861_600,
    });
    const matchRes = ThreeWayMatchResultSchema.parse({
      invoiceId: 'inv-1',
      poId: 'po-1',
      grnId: 'grn-1',
      matchStatus: 'MATCHED',
      matched: true,
      poTotalVnd: 49_000_000,
      grnAcceptedValueVnd: 48_020_000,
      invoiceSubtotalVnd: 48_020_000,
      varianceVnd: 0,
      qtyVariance: 0,
      matchedAt: '2026-12-22T14:00:00.000Z',
    });
    const invDto = SupplierInvoiceDtoSchema.parse({
      id: 'inv-1',
      poId: submitInv.poId,
      grnId: submitInv.grnId,
      supplierId: 'sup-1',
      invoiceNumber: submitInv.invoiceNumber,
      invoiceDate: submitInv.invoiceDate,
      subtotalVnd: submitInv.subtotalVnd,
      vatRatePct: submitInv.vatRatePct,
      vatAmountVnd: submitInv.vatAmountVnd,
      totalAmountVnd: submitInv.totalAmountVnd,
      matchStatus: 'MATCHED',
      matchVariance: matchRes,
      createdAt: '2026-12-22T13:00:00.000Z',
      updatedAt: '2026-12-22T14:00:00.000Z',
    });
    expect(invDto.matchStatus).toBe('MATCHED');

    const createRtv = CreateRtvSchema.parse({
      supplierId: 'sup-1',
      poId: 'po-1',
      grnId: 'grn-1',
      reason: 'Trả 2 sản phẩm lỗi đường may từ GRN',
      items: [
        {
          skuId: 'sku-1',
          batchCode: 'BATCH-2026-12-A',
          qty: 2,
          unitCostVnd: 490_000,
          defectReasonCode: 'LOI_SAN_XUAT',
        },
      ],
    });
    const debitNote = SupplierDebitNoteDtoSchema.parse({
      id: 'dn-1',
      debitNoteNumber: 'DN-2026-0001',
      supplierId: 'sup-1',
      rtvId: 'rtv-1',
      payableId: 'ap-1',
      amountVnd: 980_000,
      status: 'APPLIED_TO_AP',
      reason: createRtv.reason,
      createdAt: '2026-12-22T15:00:00.000Z',
    });
    const rtvDto = ReturnToVendorDtoSchema.parse({
      id: 'rtv-1',
      rtvNumber: 'RTV-2026-0001',
      supplierId: 'sup-1',
      poId: 'po-1',
      grnId: 'grn-1',
      warehouseCode: 'WH_HN_CENTRAL',
      status: 'SHIPPED',
      reason: createRtv.reason,
      totalReturnQty: 2,
      totalReturnValueVnd: 980_000,
      debitNoteId: 'dn-1',
      debitNote,
      items: [
        {
          id: 'rtvi-1',
          rtvId: 'rtv-1',
          skuId: 'sku-1',
          qty: 2,
          defectReasonCode: 'LOI_SAN_XUAT',
          evidencePhotoUrls: [],
        },
      ],
      createdAt: '2026-12-22T14:30:00.000Z',
      updatedAt: '2026-12-22T15:00:00.000Z',
    });
    expect(rtvDto.debitNote?.amountVnd).toBe(980_000);

    const recordInst = RecordPayableInstallmentSchema.parse({
      amountVnd: 15_000_000,
      bankReference: 'VCB-FT-20261223-01',
    });
    const instDto = SupplierPaymentInstallmentDtoSchema.parse({
      id: 'inst-1',
      payableId: 'ap-1',
      supplierId: 'sup-1',
      installmentNo: 1,
      amountVnd: recordInst.amountVnd,
      bankReference: recordInst.bankReference,
      paymentMethod: recordInst.paymentMethod,
      paidAt: '2026-12-23T09:00:00.000Z',
      createdAt: '2026-12-23T09:00:00.000Z',
    });
    expect(instDto.installmentNo).toBe(1);

    const genStmt = GenerateSupplierStatementSchema.parse({
      supplierId: 'sup-1',
      periodMonth: '2026-12',
    });
    const stmtAction = SupplierStatementActionSchema.parse({
      action: 'CONFIRM',
      note: 'Đã đối chiếu khớp công nợ tháng 12/2026',
    });
    const stmtDto = SupplierStatementDtoSchema.parse({
      id: 'stmt-1',
      statementNumber: 'STMT-2026-12-001',
      supplierId: genStmt.supplierId,
      periodMonth: genStmt.periodMonth,
      status: 'SUPPLIER_CONFIRMED',
      openingBalanceVnd: 0,
      invoicedTotalVnd: 48_020_000,
      debitNotesTotalVnd: 980_000,
      paidTotalVnd: 47_040_000,
      closingBalanceVnd: 0,
      balanceDueVnd: 0,
      note: stmtAction.note,
      createdAt: '2026-12-31T08:00:00.000Z',
      updatedAt: '2026-12-31T09:00:00.000Z',
    });
    expect(stmtDto.status).toBe('SUPPLIER_CONFIRMED');

    const sla = SupplierSlaSnapshotDtoSchema.parse({
      id: 'sla-1',
      supplierId: 'sup-1',
      totalPos: 12,
      completedPos: 11,
      onTimeDeliveries: 11,
      inFullDeliveries: 10,
      onTimeInFullPct: 90.9,
      fillRatePct: 98.2,
      grnDefectRatePct: 1.5,
      rmaDefectRatePct: 0.4,
      defectRatePct: 1.9,
      avgLeadTimeDays: 8.5,
      computedTier: 'A',
      computedAt: '2026-12-31T10:00:00.000Z',
    });
    expect(sla.computedTier).toBe('A');
  });

  it('includes all Stage 6 restricted fields in LAYER5_RESTRICTED_FIELD_KEYS with zero duplicates', () => {
    const requiredStage6Keys = [
      'debit_offset_vnd',
      'debitOffsetVnd',
      'balance_due_vnd',
      'balanceDueVnd',
      'base_unit_cost_vnd',
      'baseUnitCostVnd',
      'total_return_value_vnd',
      'totalReturnValueVnd',
      'carrier_fee_variance_vnd',
      'carrierFeeVarianceVnd',
      'expected_fee_vnd',
      'expectedFeeVnd',
      'actual_fee_vnd',
      'actualFeeVnd',
      'allocated_landed_cost_vnd',
      'allocatedLandedCostVnd',
    ] as const;

    for (const key of requiredStage6Keys) {
      expect(STAGE6_RESTRICTED_FIELD_KEYS).toContain(key);
      expect(LAYER5_RESTRICTED_FIELD_KEYS).toContain(key);
      expect(isLayer5RestrictedFieldKey(key)).toBe(true);
    }

    // Ensure canonical LAYER5_RESTRICTED_FIELD_KEYS contains no duplicate entries
    expect(new Set(LAYER5_RESTRICTED_FIELD_KEYS).size).toBe(LAYER5_RESTRICTED_FIELD_KEYS.length);
  });

  it('validates Phase B OMS/O2O/RMA contracts (WARRANTY_REPAIR, returnTrackingNumber/returnCarrierCode, COD/Receipt/VAT/FIFO metadata, O2O POS actions)', () => {
    expect(RmaTypeSchema.parse(RmaType.WARRANTY_REPAIR)).toBe('WARRANTY_REPAIR');

    const warrantyCreate = CreateRmaRequestDtoSchema.parse({
      orderItemId: 'oi-w1',
      qty: 1,
      type: RmaType.WARRANTY_REPAIR,
      reasonCode: 'LOI_SAN_XUAT',
      customerNote: 'Bảo hành đường chỉ áo khoác sau 60 ngày',
      returnTrackingNumber: 'GHN-RET-2026-8899',
      returnCarrierCode: 'GHN',
    });
    expect(warrantyCreate.type).toBe(RmaType.WARRANTY_REPAIR);
    expect(warrantyCreate.returnTrackingNumber).toBe('GHN-RET-2026-8899');
    expect(warrantyCreate.returnCarrierCode).toBe('GHN');

    const approved = ApproveRmaDtoSchema.parse({
      note: 'Đã nhận mã vận đơn chiều hoàn',
      returnTrackingNumber: 'VTP-RET-001',
      returnCarrierCode: 'VIETTEL_POST',
    });
    expect(approved?.returnCarrierCode).toBe('VIETTEL_POST');
    expect(ApproveRmaDtoSchema.parse(undefined)).toBeUndefined();

    const qc = CompleteRmaQcDtoSchema.parse({
      tagsIntact: false,
      unwashed: false,
      noStainsOrOdor: true,
      passed: true,
      returnTrackingNumber: 'VTP-RET-001',
      returnCarrierCode: 'VIETTEL_POST',
    });
    expect(qc.returnTrackingNumber).toBe('VTP-RET-001');

    const itemWithoutBatch = OrderItemDtoSchema.parse({
      id: 'oi-1',
      orderId: 'ord-1',
      productId: 'p-1',
      variantId: 'v-1',
      skuId: 's-1',
      skuCode: 'TV-BLZ-M',
      productName: 'Áo Blazer',
      colorName: 'Đen',
      sizeCode: 'M',
      imageUrl: null,
      unitPriceVnd: 1_500_000,
      allocatedDiscountVnd: 0,
      netRefundableUnitVnd: 1_500_000,
      qty: 1,
      bundleGroupId: null,
      isReturnable: true,
    });
    expect(itemWithoutBatch.supplierBatchCode).toBeUndefined();

    expect(
      AdminConfirmCodOrderDtoSchema.parse({ confirmedBy: 'staff-01', note: 'Đã gọi xác nhận' })
        ?.confirmedBy,
    ).toBe('staff-01');
    expect(
      CompleteO2OReservationPosDtoSchema.parse({
        paymentMethod: PaymentMethod.POS_CARD,
        actorId: 'pos-staff-01',
      }).paymentMethod,
    ).toBe(PaymentMethod.POS_CARD);
    expect(ReleaseO2OReservationDtoSchema.parse({ reason: 'Khách thử không lấy' })?.reason).toBe(
      'Khách thử không lấy',
    );
  });

  it('validates Phase C 6-stage canonical PO normalizer, GRN eligibility, batch cycle-count, and Catalog SKU directory DTOs', () => {
    expect(CANONICAL_PO_STATUSES).toEqual([
      'PO_DRAFT',
      'PO_SENT',
      'PO_CONFIRMED',
      'PARTIAL_GRN',
      'COMPLETED',
      'CANCELLED',
    ]);
    for (const s of CANONICAL_PO_STATUSES) {
      expect(CanonicalPoStatusSchema.parse(s)).toBe(s);
    }

    expect(normalizeCanonicalPoStatus('NHAP_AI')).toBe(CanonicalPoStatus.PO_DRAFT);
    expect(normalizeCanonicalPoStatus('PO_DRAFT')).toBe(CanonicalPoStatus.PO_DRAFT);
    expect(normalizeCanonicalPoStatus('PO_SENT')).toBe(CanonicalPoStatus.PO_SENT);
    expect(normalizeCanonicalPoStatus('PO_SENT_ZALO')).toBe(CanonicalPoStatus.PO_SENT);
    expect(normalizeCanonicalPoStatus('CHO_NCC_XAC_NHAN')).toBe(CanonicalPoStatus.PO_SENT);
    expect(normalizeCanonicalPoStatus('NEGOTIATING')).toBe(CanonicalPoStatus.PO_SENT);
    expect(normalizeCanonicalPoStatus('PO_CONFIRMED')).toBe(CanonicalPoStatus.PO_CONFIRMED);
    expect(normalizeCanonicalPoStatus('NCC_DA_XAC_NHAN')).toBe(CanonicalPoStatus.PO_CONFIRMED);
    expect(normalizeCanonicalPoStatus('PARTIALLY_SHIPPED')).toBe(CanonicalPoStatus.PO_CONFIRMED);
    expect(normalizeCanonicalPoStatus('IN_TRANSIT')).toBe(CanonicalPoStatus.PO_CONFIRMED);
    expect(normalizeCanonicalPoStatus('PARTIAL_GRN')).toBe(CanonicalPoStatus.PARTIAL_GRN);
    expect(normalizeCanonicalPoStatus('HOAN_TAT_MOT_PHAN')).toBe(CanonicalPoStatus.PARTIAL_GRN);
    expect(normalizeCanonicalPoStatus('COMPLETED')).toBe(CanonicalPoStatus.COMPLETED);
    expect(normalizeCanonicalPoStatus('HOAN_TAT')).toBe(CanonicalPoStatus.COMPLETED);
    expect(normalizeCanonicalPoStatus('MATCHING_3WAY')).toBe(CanonicalPoStatus.COMPLETED);
    expect(normalizeCanonicalPoStatus('AP_APPROVED')).toBe(CanonicalPoStatus.COMPLETED);
    expect(normalizeCanonicalPoStatus('VARIANCE_HOLD')).toBe(CanonicalPoStatus.COMPLETED);
    expect(normalizeCanonicalPoStatus('CANCELLED')).toBe(CanonicalPoStatus.CANCELLED);
    expect(normalizeCanonicalPoStatus('DA_HUY')).toBe(CanonicalPoStatus.CANCELLED);
    expect(normalizeCanonicalPoStatus('SUPPLIER_REJECTED')).toBe(CanonicalPoStatus.CANCELLED);

    expect(isPoStatusEligibleForGrn('PO_SENT_ZALO')).toBe(true);
    expect(isPoStatusEligibleForGrn('PO_CONFIRMED')).toBe(true);
    expect(isPoStatusEligibleForGrn('HOAN_TAT_MOT_PHAN')).toBe(true);
    expect(isPoStatusEligibleForGrn('PO_DRAFT')).toBe(false);
    expect(isPoStatusEligibleForGrn('COMPLETED')).toBe(false);

    const cycleReq = BatchCycleCountRequestDtoSchema.parse({
      warehouseCode: 'WH_HCM_SHOWROOM',
      reason: 'Kiểm kê cuối ca',
      items: [
        { skuId: 'sku-01', countedQty: '18' },
        { skuId: 'sku-02', countedQty: 0 },
      ],
    });
    expect(cycleReq.items).toHaveLength(2);
    expect(cycleReq.items[0]?.countedQty).toBe(18);
    expect(BatchCycleCountItemDtoSchema.parse({ skuId: 'sku-03', countedQty: 5 }).countedQty).toBe(
      5,
    );

    const cycleRes = BatchCycleCountResponseDtoSchema.parse({
      batchCode: 'CC-2026-0001',
      warehouseCode: 'WH_HCM_SHOWROOM',
      adjustedCount: 1,
      unchangedCount: 1,
      items: [
        { skuId: 'sku-01', previousQty: 20, countedQty: 18, deltaQty: -2 },
        { skuId: 'sku-02', previousQty: 0, countedQty: 0, deltaQty: 0 },
      ],
    });
    expect(cycleRes.adjustedCount).toBe(1);

    const skuDir = CatalogSkuDirectoryItemDtoSchema.parse({
      skuId: 'sku-new-01',
      skuCode: 'TV-NEW-DEN-M',
      productId: 'prod-new-01',
      productName: 'Áo Sơ Mi Lụa Mới',
      colorName: 'Đen',
      sizeCode: 'M',
      thumbnailUrl: null,
      retailPriceVnd: 890_000,
    });
    expect(skuDir.skuCode).toBe('TV-NEW-DEN-M');
  });
});
