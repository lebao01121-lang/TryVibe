import { describe, expect, it } from 'vitest';
import {
  ALL_ROLES,
  DomainEventSchemas,
  EVENT_NAMES,
  GrnLandedCostInputSchema,
  InventoryAgingBucketSummarySchema,
  InventoryCostLotDtoSchema,
  InventoryLedgerReason,
  InventoryLedgerReasonSchema,
  LAYER5_RESTRICTED_FIELD_KEYS,
  OutboundShipRequestSchema,
  OutboundShipResponseSchema,
  PnlWaterfallQuerySchema,
  PnlWaterfallResponseSchema,
  RABBITMQ_EXCHANGES,
  ROLE_DISPLAY_LABELS_VI,
  Role,
  STAGE5_DOMAIN_EVENT_SCHEMAS,
  STAGE5_EVENT_ROUTING_KEYS,
  STANDARD_INVENTORY_LEDGER_REASONS,
  SkuValuationDtoSchema,
  StockCardMovementDtoSchema,
  StockCardResponseDtoSchema,
  isLayer5RestrictedFieldKey,
} from './index';

describe('@atelier/contracts — Stage 5.1 Foundation Schemas & RBAC Layer-5 Keys', () => {
  it('preserves all 6 Vietnamese RBAC role labels', () => {
    expect(ALL_ROLES).toHaveLength(6);
    expect(ROLE_DISPLAY_LABELS_VI[Role.SUPER_ADMIN]).toBe('Quản trị cao nhất');
    expect(ROLE_DISPLAY_LABELS_VI[Role.CATALOG_AI_OPERATOR]).toBe('Vận hành Sản phẩm & AI');
    expect(ROLE_DISPLAY_LABELS_VI[Role.WAREHOUSE_MANAGER]).toBe('Quản lý Kho vận');
    expect(ROLE_DISPLAY_LABELS_VI[Role.ORDER_STAFF]).toBe('Nhân viên Đơn hàng');
    expect(ROLE_DISPLAY_LABELS_VI[Role.SUPPLIER]).toBe('Đối tác Cung ứng');
    expect(ROLE_DISPLAY_LABELS_VI[Role.CUSTOMER]).toBe('Khách hàng');
  });

  it('defines all 13 standardized InventoryLedgerReason values while preserving legacy TRANSFER_OUT', () => {
    expect(STANDARD_INVENTORY_LEDGER_REASONS).toEqual([
      'INITIAL_SEED',
      'RESERVE',
      'COMMIT',
      'OUTBOUND_SHIP',
      'RELEASE_EXPIRED',
      'CANCEL_RELEASE',
      'GRN_INBOUND',
      'RMA_RESTOCK',
      'OUTBOUND_RTV',
      'SHRINKAGE_WRITE_OFF',
      'ADJUSTMENT',
      'TRANSFER_IN_TRANSIT',
      'TRANSFER_IN',
    ]);
    for (const reason of STANDARD_INVENTORY_LEDGER_REASONS) {
      expect(InventoryLedgerReasonSchema.parse(reason)).toBe(reason);
    }
    expect(InventoryLedgerReasonSchema.parse(InventoryLedgerReason.TRANSFER_OUT)).toBe(
      'TRANSFER_OUT',
    );
  });

  it('validates Stock Card, Valuation, FIFO Lots, Aging Buckets, Landed Cost & Outbound Ship DTOs', () => {
    const aging = InventoryAgingBucketSummarySchema.parse({
      bucket: '0-30',
      lotCount: 2,
      qty: 35,
      totalInventoryValueVnd: 17_500_000,
      sharePct: 70,
    });
    expect(aging.bucket).toBe('0-30');

    const lot = InventoryCostLotDtoSchema.parse({
      lotId: 'lot-001',
      skuId: 'sku-001',
      warehouseId: 'wh-001',
      batchCode: 'BATCH-2026-01',
      receivedAt: '2026-11-01T00:00:00.000Z',
      initialQty: 50,
      remainingQty: 35,
      landedUnitCostVnd: 520_000,
    });
    expect(lot.batchCode).toBe('BATCH-2026-01');

    const valuation = SkuValuationDtoSchema.parse({
      skuId: 'sku-001',
      warehouseId: 'wh-001',
      onHandQty: 35,
      weightedAvgCostVnd: 520_000,
      totalInventoryValueVnd: 18_200_000,
      lastGrnUnitCostVnd: 520_000,
      updatedAt: '2026-12-01T00:00:00.000Z',
      agingBuckets: [aging],
      lots: [lot],
    });
    expect(valuation.weightedAvgCostVnd).toBe(520_000);

    const movement = StockCardMovementDtoSchema.parse({
      id: 'mov-001',
      skuId: 'sku-001',
      warehouseId: 'wh-001',
      deltaAvailable: 0,
      deltaReserved: 0,
      deltaCommitted: -2,
      deltaDamaged: 0,
      deltaInTransit: 0,
      unitCostVnd: 520_000,
      totalValueVnd: -1_040_000,
      wacAfterVnd: 520_000,
      batchCode: 'BATCH-2026-01',
      referenceType: 'ORDER',
      referenceId: 'ORD-2026-0001',
      reasonCode: InventoryLedgerReason.OUTBOUND_SHIP,
      createdAt: '2026-12-01T10:00:00.000Z',
    });
    expect(movement.reasonCode).toBe('OUTBOUND_SHIP');

    const card = StockCardResponseDtoSchema.parse({
      skuId: 'sku-001',
      openingQty: 50,
      openingValueVnd: 26_000_000,
      closingQty: 48,
      closingValueVnd: 24_960_000,
      balanced: true,
      movements: [movement],
    });
    expect(card.balanced).toBe(true);

    const landed = GrnLandedCostInputSchema.parse({
      freightCostVnd: 500_000,
      importDutyVnd: 250_000,
      packagingCostVnd: 100_000,
      otherLandedCostVnd: 50_000,
    });
    expect(landed.freightCostVnd).toBe(500_000);

    const outboundReq = OutboundShipRequestSchema.parse({
      orderId: 'ord-001',
      shipmentId: 'shp-001',
      items: [{ skuId: 'sku-001', qty: 2 }],
    });
    expect(outboundReq.items).toHaveLength(1);

    const outboundRes = OutboundShipResponseSchema.parse({
      orderId: 'ord-001',
      shipmentId: 'shp-001',
      idempotentReplay: false,
      totalShippedQty: 2,
      totalCogsVnd: 1_040_000,
      items: [
        {
          skuId: 'sku-001',
          shippedQty: 2,
          unitCostSnapshotVnd: 520_000,
          cogsTotalVnd: 1_040_000,
          supplierBatchCode: 'BATCH-2026-01',
          consumedLots: [
            {
              lotId: 'lot-001',
              batchCode: 'BATCH-2026-01',
              qty: 2,
              landedUnitCostVnd: 520_000,
            },
          ],
        },
      ],
    });
    expect(outboundRes.items[0]?.supplierBatchCode).toBe('BATCH-2026-01');
  });

  it('validates SQL 4-Layer P&L Waterfall query and response DTOs', () => {
    const query = PnlWaterfallQuerySchema.parse({
      dateFrom: '2026-11-01',
      dateTo: '2026-12-01',
      skuId: 'sku-001',
      categoryId: 'cat-blazers',
      channel: 'STOREFRONT',
    });
    expect(query.channel).toBe('STOREFRONT');

    const pnl = PnlWaterfallResponseSchema.parse({
      gmvVnd: 100_000_000,
      voucherComboDiscountVnd: 10_000_000,
      rmaRefundVnd: 5_000_000,
      netRevenueVnd: 85_000_000,
      realizedCogsVnd: 35_000_000,
      rmaRestockCogsReversalVnd: 2_000_000,
      grossProfitVnd: 52_000_000,
      grossMarginPct: 61.18,
      shippingSubsidyVnd: 1_500_000,
      gatewayFeeVnd: 1_200_000,
      packagingCostVnd: 800_000,
      rmaShrinkageLossVnd: 500_000,
      contributionMarginVnd: 48_000_000,
      contributionMarginPct: 56.47,
      validOrderCount: 42,
      topSkus: [
        {
          skuId: 'sku-001',
          skuCode: 'AT-BLZ-M',
          productId: 'prod-001',
          productName: 'Blazer Linen',
          unitsSold: 12,
          netRevenueVnd: 28_000_000,
          realizedCogsVnd: 11_000_000,
          grossProfitVnd: 17_000_000,
          grossMarginPct: 60.71,
        },
      ],
      dailySeries: [
        {
          date: '2026-12-01',
          validOrderCount: 5,
          gmvVnd: 12_000_000,
          voucherComboDiscountVnd: 1_000_000,
          rmaRefundVnd: 0,
          netRevenueVnd: 11_000_000,
          realizedCogsVnd: 4_500_000,
          grossProfitVnd: 6_500_000,
          grossMarginPct: 59.09,
          contributionMarginVnd: 6_000_000,
          contributionMarginPct: 54.55,
        },
      ],
    });
    expect(pnl.validOrderCount).toBe(42);
  });

  it('registers all 12 Stage 5 RabbitMQ domain event routing keys & schemas', () => {
    expect(RABBITMQ_EXCHANGES.EVENTS_TOPIC).toBe('atelier.events');
    expect(STAGE5_EVENT_ROUTING_KEYS).toEqual([
      'catalog.variants.created',
      'payment.succeeded',
      'payment.late_succeeded',
      'shipping.status_updated',
      'order.shipped',
      'order.cancelled',
      'order.cancelled_paid',
      'order.cod_collected',
      'rma.qc_completed',
      'rma.refund_approved',
      'inventory.wac.updated',
      'inventory.stock.availability_changed',
    ]);
    for (const key of STAGE5_EVENT_ROUTING_KEYS) {
      expect(STAGE5_DOMAIN_EVENT_SCHEMAS[key]).toBeDefined();
      expect(DomainEventSchemas[key]).toBeDefined();
    }

    const wacEvent = STAGE5_DOMAIN_EVENT_SCHEMAS[EVENT_NAMES.INVENTORY_WAC_UPDATED].parse({
      skuId: 'sku-001',
      weightedAvgCostVnd: 525_000,
      onHandQty: 100,
      totalInventoryValueVnd: 52_500_000,
      updatedAt: '2026-12-01T12:00:00.000Z',
    });
    expect(wacEvent.weightedAvgCostVnd).toBe(525_000);
  });

  it('includes every required Stage 5 restricted field in LAYER5_RESTRICTED_FIELD_KEYS in both snake_case and camelCase', () => {
    const requiredPairs: Array<[string, string]> = [
      ['weighted_avg_cost_vnd', 'weightedAvgCostVnd'],
      ['total_inventory_value_vnd', 'totalInventoryValueVnd'],
      ['last_grn_unit_cost_vnd', 'lastGrnUnitCostVnd'],
      ['landed_unit_cost_vnd', 'landedUnitCostVnd'],
      ['freight_cost_vnd', 'freightCostVnd'],
      ['import_duty_vnd', 'importDutyVnd'],
      ['packaging_cost_vnd', 'packagingCostVnd'],
      ['other_landed_cost_vnd', 'otherLandedCostVnd'],
      ['unit_cost_vnd', 'unitCostVnd'],
      ['total_value_vnd', 'totalValueVnd'],
      ['wac_after_vnd', 'wacAfterVnd'],
      ['unit_cost_snapshot_vnd', 'unitCostSnapshotVnd'],
      ['cogs_total_vnd', 'cogsTotalVnd'],
      ['gross_profit_vnd', 'grossProfitVnd'],
      ['gross_margin_pct', 'grossMarginPct'],
      ['contribution_margin_vnd', 'contributionMarginVnd'],
      ['contribution_margin_pct', 'contributionMarginPct'],
      ['gateway_fee_vnd', 'gatewayFeeVnd'],
      ['net_settled_vnd', 'netSettledVnd'],
      ['cost_price_vnd', 'costPriceVnd'],
      ['realized_cogs_vnd', 'realizedCogsVnd'],
      ['rma_shrinkage_loss_vnd', 'rmaShrinkageLossVnd'],
      ['shipping_subsidy_vnd', 'shippingSubsidyVnd'],
    ];

    for (const [snake, camel] of requiredPairs) {
      expect(LAYER5_RESTRICTED_FIELD_KEYS).toContain(snake);
      expect(LAYER5_RESTRICTED_FIELD_KEYS).toContain(camel);
      expect(isLayer5RestrictedFieldKey(snake)).toBe(true);
      expect(isLayer5RestrictedFieldKey(camel)).toBe(true);
    }
    expect(isLayer5RestrictedFieldKey('retailPriceVnd')).toBe(false);
    expect(isLayer5RestrictedFieldKey('availableQty')).toBe(false);
  });
});
