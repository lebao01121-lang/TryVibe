import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import {
  BatchCycleCountRequestDtoSchema,
  CANONICAL_PO_STATUSES,
  RecordSupplierPaymentDtoSchema,
  SupplierPaymentType,
  ZaloDocumentFormatSchema,
  isPoStatusEligibleForGrn,
  normalizeCanonicalPoStatus,
} from '@atelier/contracts';
import {
  classifyInventoryDocumentCode,
  consumeAdminNavigateIntent,
  extractRecognizedDocumentLinks,
  recordAdminNavigateIntent,
} from '@/lib/admin-cross-tab-intent';
import {
  ADMIN_NAV_GROUPS,
  ALL_ADMIN_NAV_ITEMS,
  resolveAdminWorkspaceTarget,
} from '@/lib/admin-navigation';
import {
  PROCUREMENT_5STEP_META,
  buildCatalogSkuLookupMap,
  buildPerWarehouseAvailableMap,
  buildProductColorSizeMatrix,
  formatFriendlyWarehouseName,
  formatHumanSkuDisplay,
  getSkuWarehouseAvailableQty,
  mergeCatalogSkusWithStockLevels,
  resolvePoCanonicalStatus,
} from './procurement-utils';
import {
  ADMIN_REPORTS_PAGE_SIZE_OPTIONS,
  buildInternalStatementExportUrl,
  buildInternalStatementFilename,
  buildPoZaloDownloadFilename,
  buildPoZaloSheetUrl,
  buildReportsAdminInventoryLedgerUrl,
  buildReportsAdminOrdersUrl,
  buildReportsAdminRmaUrl,
  buildSupplierPaymentPayload,
  extractServerPaginatedPayload,
  getInboundDraftLineSeq,
  makePoLine,
  makeQuickLine,
  resetInboundDraftLineSeq,
  resolveMinioUploadedProofAsset,
  resolveReportsDisplaySlice,
  sanitizeZaloFilenameStem,
} from './procurement-wave2-utils';

const ADMIN_SRC_ROOT = path.resolve(process.cwd(), 'src');

function readAdminSrc(relPath: string): string {
  return fs.readFileSync(path.join(ADMIN_SRC_ROOT, relPath), 'utf8');
}

describe('Wave 2 Admin ERP, Zalo Dual-Format (PDF/PNG), VietQR MinIO Proof & Zero-Truncation BI Pagination', () => {
  beforeEach(() => {
    resetInboundDraftLineSeq();
  });

  it('builds exact Zalo PDF & PNG URLs and download filenames for PO Zalo sheets and Household Internal Statements', () => {
    assert.deepEqual(ZaloDocumentFormatSchema.options, ['pdf', 'png']);

    assert.equal(
      buildPoZaloSheetUrl('po-uuid-001', 'pdf'),
      '/api/v1/admin/procurement/purchase-orders/po-uuid-001/zalo-sheet',
    );
    assert.equal(
      buildPoZaloSheetUrl('po-uuid-001', 'png'),
      '/api/v1/admin/procurement/purchase-orders/po-uuid-001/zalo-sheet?format=png',
    );
    assert.equal(
      buildPoZaloSheetUrl('po/special id', 'png'),
      '/api/v1/admin/procurement/purchase-orders/po%2Fspecial%20id/zalo-sheet?format=png',
    );

    assert.equal(
      buildPoZaloDownloadFilename('PO-2026-0088', 'png', 'panel'),
      'PO-2026-0088-phieu-dat-hang-zalo.png',
    );
    assert.equal(
      buildPoZaloDownloadFilename('PO-2026-0088', 'pdf', 'panel'),
      'PO-2026-0088-zalo-sheet.pdf',
    );
    assert.equal(
      buildPoZaloDownloadFilename(
        sanitizeZaloFilenameStem('PO-2026-0088', 'po-uuid-001'),
        'png',
        'copilot',
      ),
      'PO-2026-0088-phieu-dat-hang-zalo.png',
    );
    assert.equal(
      buildPoZaloDownloadFilename(
        sanitizeZaloFilenameStem('PO-2026-0088', 'po-uuid-001'),
        'pdf',
        'copilot',
      ),
      'PO-2026-0088-phieu-dat-hang-zalo.pdf',
    );

    assert.equal(
      buildInternalStatementExportUrl('inv-hh-01', 'pdf'),
      '/api/v1/admin/procurement/invoices/inv-hh-01/statement-pdf',
    );
    assert.equal(
      buildInternalStatementExportUrl('inv-hh-01', 'png'),
      '/api/v1/admin/procurement/invoices/inv-hh-01/statement-pdf?format=png',
    );
    assert.equal(
      buildInternalStatementFilename('BK-202612-001', 'pdf'),
      'BK-202612-001-bang-ke.pdf',
    );
    assert.equal(
      buildInternalStatementFilename('BK-202612-001', 'png'),
      'BK-202612-001-bang-ke-zalo.png',
    );
  });

  it('generates deterministic monotonic line IDs for makePoLine & makeQuickLine with ZERO Math.random()', () => {
    const fixedTs = Date.UTC(2026, 11, 21, 8, 0, 0);
    assert.equal(getInboundDraftLineSeq(), 0);

    const po1 = makePoLine('sku-1', 'TV-SILK-S', 20, 450_000, fixedTs);
    const po2 = makePoLine('sku-2', 'TV-SILK-M', 30, 450_000, fixedTs);
    const q1 = makeQuickLine('sku-3', 'TV-LINEN-L', 12, 390_000, fixedTs);

    assert.equal(po1.rowId, `po-${fixedTs}-0001`);
    assert.equal(po2.rowId, `po-${fixedTs}-0002`);
    assert.equal(q1.rowId, `qgrn-${fixedTs}-0003`);
    assert.equal(q1.batchCode, 'LOT-QGRN-20261221-INEN-L');
    assert.equal(getInboundDraftLineSeq(), 3);

    const inboundPoSrc = readAdminSrc(
      'components/tabs/procurement/InboundPoQuickGrnPanel.tsx',
    );
    const utilsSrc = readAdminSrc(
      'components/tabs/procurement/procurement-wave2-utils.ts',
    );
    assert.equal(
      inboundPoSrc.includes('Math.random'),
      false,
      'InboundPoQuickGrnPanel.tsx must contain ZERO Math.random() calls',
    );
    assert.equal(
      utilsSrc.includes('Math.random'),
      false,
      'procurement-wave2-utils.ts must contain ZERO Math.random() calls',
    );
    assert.ok(inboundPoSrc.includes('btn-po-zalo-png-'));
    assert.ok(inboundPoSrc.includes('Tải Ảnh PNG gửi Zalo'));
  });

  it('resolves MinIO media upload proof URLs and builds RecordSupplierPaymentDtoSchema-valid payment payloads', () => {
    const resolved = resolveMinioUploadedProofAsset({
      id: 'asset-unc-01',
      publicUrl: 'http://localhost:9000/atelier-public/payment-advice/unc-01.png',
      originalKey: 'payment-advice/unc-01.png',
    });
    assert.equal(
      resolved.url,
      'http://localhost:9000/atelier-public/payment-advice/unc-01.png',
    );
    assert.equal(resolved.objectKey, 'payment-advice/unc-01.png');
    assert.equal(resolved.assetId, 'asset-unc-01');

    const payload = buildSupplierPaymentPayload({
      amountVnd: 12_500_000,
      paymentType: SupplierPaymentType.FINAL_SETTLEMENT,
      bankReference: 'VCB-998877',
      paymentProofImageUrl: resolved.url,
      paymentAdviceUrl: resolved.url,
      paymentProofObjectKey: resolved.objectKey,
      note: 'Tất toán PO-2026-0088 qua VietQR',
    });

    const parsed = RecordSupplierPaymentDtoSchema.parse(payload);
    assert.equal(parsed.amountVnd, 12_500_000);
    assert.equal(parsed.paymentProofImageUrl, resolved.url);
    assert.equal(parsed.paymentAdviceUrl, resolved.url);
    assert.equal(parsed.paymentProofObjectKey, 'payment-advice/unc-01.png');

    const apSrc = readAdminSrc(
      'components/tabs/procurement/InboundApVietQrPanel.tsx',
    );
    assert.ok(apSrc.includes('/api/v1/admin/media/upload'));
    assert.ok(apSrc.includes('accept="image/png,image/jpeg,image/webp"'));
    assert.ok(apSrc.includes('Tải Ảnh PNG Bảng kê Zalo'));

    const copilotSrc = readAdminSrc('components/McpCopilotDrawer.tsx');
    assert.ok(copilotSrc.includes('copilot-download-zalo-po-png-btn'));
    assert.ok(copilotSrc.includes('Tải Ảnh PNG gửi Zalo xưởng'));
  });

  it('builds server-paginated ReportsReconciliationTab queries with ZERO ?limit=250/200/1000 truncation and graceful fallback', () => {
    assert.deepEqual(ADMIN_REPORTS_PAGE_SIZE_OPTIONS, [10, 20, 50, 100]);
    assert.equal(
      buildReportsAdminOrdersUrl(2, 20),
      '/api/v1/admin/orders?page=2&limit=20',
    );
    assert.equal(
      buildReportsAdminRmaUrl(3, 50),
      '/api/v1/admin/rma?page=3&limit=50',
    );
    assert.equal(
      buildReportsAdminInventoryLedgerUrl(1, 10),
      '/api/v1/admin/inventory/ledger?page=1&limit=10',
    );

    // Server response with explicit pagination.total
    const serverPaged = extractServerPaginatedPayload<{ id: string }>(
      {
        items: [{ id: 'ord-1' }, { id: 'ord-2' }],
        pagination: { page: 1, limit: 20, total: 340 },
      },
      ['items', 'orders'],
      1,
      20,
    );
    assert.equal(serverPaged.hasExplicitServerTotal, true);
    assert.equal(serverPaged.total, 340);
    assert.equal(serverPaged.totalPages, 17);

    const serverSlice = resolveReportsDisplaySlice(
      serverPaged.items,
      1,
      20,
      serverPaged.total,
      false,
    );
    assert.equal(serverSlice.totalItems, 340);
    assert.equal(serverSlice.visibleItems.length, 2);

    // Graceful client fallback when server omits total and returns full array
    const fullItems = Array.from({ length: 25 }, (_, i) => ({ id: `rma-${i + 1}` }));
    const fallbackPaged = extractServerPaginatedPayload<{ id: string }>(
      fullItems,
      ['items', 'rmas'],
      3,
      10,
    );
    assert.equal(fallbackPaged.hasExplicitServerTotal, false);
    assert.equal(fallbackPaged.total, 25);

    const fallbackSlice = resolveReportsDisplaySlice(
      fallbackPaged.items,
      9, // out-of-range page must clamp to page 3
      10,
      null,
      false,
    );
    assert.equal(fallbackSlice.totalPages, 3);
    assert.equal(fallbackSlice.safePage, 3);
    assert.equal(fallbackSlice.visibleItems.length, 5);
    assert.equal(fallbackSlice.visibleItems[0]?.id, 'rma-21');

    const reportsSrc = readAdminSrc(
      'components/tabs/ReportsReconciliationTab.tsx',
    );
    assert.ok(reportsSrc.includes('fetchCanonicalBiPnlWaterfall'));
    for (const forbiddenLimit of ['limit=250', 'limit=200', 'limit=1000']) {
      assert.equal(
        reportsSrc.includes(forbiddenLimit),
        false,
        `ReportsReconciliationTab.tsx must NOT contain hardcoded "${forbiddenLimit}"`,
      );
    }
  });

  it('enforces Wave 2 Admin brand, CustomerReviewsTab removal, zero Math.random in procurement/ERP, standard [10,20,50,100] pagination & zero-truncation SQL BI', () => {
    // 1. CustomersReviewsTab.tsx must NOT exist; brand must be TryVibe Fashion Store · Quản trị
    assert.equal(
      fs.existsSync(path.join(ADMIN_SRC_ROOT, 'components/tabs/CustomersReviewsTab.tsx')),
      false,
      'Legacy CustomersReviewsTab.tsx must not exist',
    );
    const layoutSrc = readAdminSrc('app/layout.tsx');
    const workspaceSrc = readAdminSrc('components/AdminLedgerWorkspace.tsx');
    assert.ok(layoutSrc.includes('TryVibe Fashion Store · Quản trị'));
    assert.ok(workspaceSrc.includes('TryVibe Fashion Store · Quản trị'));

    // 2. Zero Math.random() across all 4 procurement sub-tabs
    const procurementFiles = [
      'components/tabs/ProcurementTab.tsx',
      'components/tabs/procurement/InboundPoQuickGrnPanel.tsx',
      'components/tabs/procurement/InboundGrnRtvPanel.tsx',
      'components/tabs/procurement/InboundApVietQrPanel.tsx',
      'components/tabs/procurement/SuppliersKycCatalogPanel.tsx',
      'components/tabs/procurement/procurement-wave2-utils.ts',
    ];
    for (const rel of procurementFiles) {
      const content = readAdminSrc(rel);
      assert.equal(
        content.includes('Math.random'),
        false,
        `${rel} must contain ZERO Math.random() calls`,
      );
    }

    // 3. Standard [10, 20, 50, 100] pagination options in usePagination.ts
    const usePaginationSrc = readAdminSrc('hooks/usePagination.ts');
    assert.ok(usePaginationSrc.includes('STANDARD_TABLE_PAGE_SIZE_OPTIONS'));
    assert.ok(usePaginationSrc.includes('10, 20, 50, 100'));
    assert.ok(usePaginationSrc.includes('normalizedDefaultSize < 10'));

    // 4. Zero-truncation SQL BI & WAC/COGS RBAC across AnalyticsBiTab, bi/*, InventoryLedgerTab, ReportsReconciliationTab
    const biAndLedgerFiles = [
      'components/tabs/AnalyticsBiTab.tsx',
      'components/tabs/bi/bi-utils.ts',
      'components/tabs/bi/BiPnlWaterfallPanel.tsx',
      'components/tabs/bi/BiInventoryAgingHeatmapPanel.tsx',
      'components/tabs/bi/BiProfitabilityExportPanel.tsx',
      'components/tabs/InventoryLedgerTab.tsx',
      'components/tabs/ReportsReconciliationTab.tsx',
    ];
    for (const rel of biAndLedgerFiles) {
      const content = readAdminSrc(rel);
      for (const forbiddenLimit of ['limit=200', 'limit=250', 'limit=1000']) {
        assert.equal(
          content.includes(forbiddenLimit),
          false,
          `${rel} must contain ZERO "${forbiddenLimit}" truncation`,
        );
      }
    }
    const analyticsBiSrc = readAdminSrc('components/tabs/AnalyticsBiTab.tsx');
    const inventoryLedgerSrc = readAdminSrc('components/tabs/InventoryLedgerTab.tsx');
    assert.ok(analyticsBiSrc.includes('canReadCostPrice'));
    assert.ok(inventoryLedgerSrc.includes('canReadCostPrice'));
  });

  it('Phase C: merges 0-stock Catalog SKUs, builds Color × Size apparel matrix, enforces 6 canonical PO statuses & frictionless GRN, and upgrades WMS 2-step transfer + batch cycle-count + cross-tab document links', () => {
    // 1. P0 Bug Fix: Brand-new 0-stock Catalog SKUs appear immediately alongside stockLevels
    const catalogSkus = [
      {
        skuId: 'sku-new-ivory-m',
        skuCode: 'TV-SILK-DRESS-IVORY-M',
        productId: 'prod-silk-dress',
        productName: 'Đầm Lụa Tơ Tằm Cổ Đổ',
        colorName: 'Trắng Ngà',
        sizeCode: 'M',
        thumbnailUrl: '/storage/atelier-public/dress-ivory.webp',
        retailPriceVnd: 1_890_000,
      },
      {
        skuId: 'sku-new-ivory-s',
        skuCode: 'TV-SILK-DRESS-IVORY-S',
        productId: 'prod-silk-dress',
        productName: 'Đầm Lụa Tơ Tằm Cổ Đổ',
        colorName: 'Trắng Ngà',
        sizeCode: 'S',
        thumbnailUrl: '/storage/atelier-public/dress-ivory.webp',
        retailPriceVnd: 1_890_000,
      },
      {
        skuId: 'sku-new-black-l',
        skuCode: 'TV-SILK-DRESS-BLACK-L',
        productId: 'prod-silk-dress',
        productName: 'Đầm Lụa Tơ Tằm Cổ Đổ',
        colorName: 'Đen Tuyền',
        sizeCode: 'L',
        thumbnailUrl: '/storage/atelier-public/dress-black.webp',
        retailPriceVnd: 1_890_000,
      },
    ];
    const stockLevels = [
      {
        id: 'st-1',
        skuId: 'sku-new-black-l',
        skuCode: 'TV-SILK-DRESS-BLACK-L',
        productId: 'prod-silk-dress',
        warehouseId: 'wh-central',
        warehouseCode: 'CENTRAL_WH',
        warehouseName: 'Kho Trung Tâm',
        availableQty: 14,
        reservedQty: 2,
        committedQty: 1,
        safetyThreshold: 3,
        lowStockWarning: false,
        updatedAt: '2026-12-26T00:00:00.000Z',
      },
    ];

    const merged = mergeCatalogSkusWithStockLevels(
      catalogSkus,
      stockLevels,
      'CENTRAL_WH',
    );
    assert.equal(merged.length, 3);
    assert.equal(
      merged.find((m) => m.skuId === 'sku-new-ivory-m')?.availableQty,
      0,
    );
    assert.equal(
      merged.find((m) => m.skuId === 'sku-new-black-l')?.availableQty,
      14,
    );

    // Human-readable Product · Color · Size formatting (zero raw UUID truncation)
    const lookupMap = buildCatalogSkuLookupMap(catalogSkus, stockLevels);
    const display = formatHumanSkuDisplay('sku-new-ivory-m', lookupMap);
    assert.equal(display.hasCatalogMeta, true);
    assert.equal(display.title, 'Đầm Lụa Tơ Tằm Cổ Đổ · Trắng Ngà · Size M');
    assert.equal(
      display.fullLabel,
      'Đầm Lụa Tơ Tằm Cổ Đổ · Trắng Ngà · Size M (TV-SILK-DRESS-IVORY-M)',
    );

    // 2. Apparel Color × Size Matrix sorts sizes canonically (S -> M -> L)
    const matrix = buildProductColorSizeMatrix(merged, 'prod-silk-dress');
    assert.deepEqual(matrix.sizes, ['S', 'M', 'L']);
    assert.deepEqual(matrix.colors, ['Trắng Ngà', 'Đen Tuyền']);
    assert.equal(
      matrix.cells.get('Trắng Ngà:::S')?.skuCode,
      'TV-SILK-DRESS-IVORY-S',
    );
    assert.equal(
      matrix.cells.get('Đen Tuyền:::L')?.skuCode,
      'TV-SILK-DRESS-BLACK-L',
    );

    // 3. 5-Step Stepper & 6 Canonical PO Statuses + Frictionless GRN from PO_SENT
    assert.equal(PROCUREMENT_5STEP_META.length, 5);
    assert.deepEqual(CANONICAL_PO_STATUSES, [
      'PO_DRAFT',
      'PO_SENT',
      'PO_CONFIRMED',
      'PARTIAL_GRN',
      'COMPLETED',
      'CANCELLED',
    ]);
    assert.equal(normalizeCanonicalPoStatus('NHAP_AI'), 'PO_DRAFT');
    assert.equal(normalizeCanonicalPoStatus('PO_SENT_ZALO'), 'PO_SENT');
    assert.equal(normalizeCanonicalPoStatus('CHO_NCC_XAC_NHAN'), 'PO_SENT');
    assert.equal(normalizeCanonicalPoStatus('NCC_DA_XAC_NHAN'), 'PO_CONFIRMED');
    assert.equal(normalizeCanonicalPoStatus('HOAN_TAT_MOT_PHAN'), 'PARTIAL_GRN');
    assert.equal(normalizeCanonicalPoStatus('VARIANCE_HOLD'), 'COMPLETED');
    assert.equal(
      resolvePoCanonicalStatus({ status: 'PO_SENT_ZALO' }),
      'PO_SENT',
    );
    assert.equal(isPoStatusEligibleForGrn('PO_SENT'), true);
    assert.equal(isPoStatusEligibleForGrn('PO_SENT_ZALO'), true);
    assert.equal(isPoStatusEligibleForGrn('PO_CONFIRMED'), true);
    assert.equal(isPoStatusEligibleForGrn('PARTIAL_GRN'), true);
    assert.equal(isPoStatusEligibleForGrn('PO_DRAFT'), false);

    // 4. Cross-tab navigation intent queue & document code deep-links
    recordAdminNavigateIntent({
      tab: 'procurement',
      action: 'CREATE_PO',
      warehouseCode: 'CENTRAL_WH',
      skus: [{ skuId: 'sku-new-ivory-s', skuCode: 'TV-SILK-DRESS-IVORY-S', suggestedQty: 20 }],
    });
    const consumed = consumeAdminNavigateIntent('procurement');
    assert.equal(consumed?.action, 'CREATE_PO');
    assert.equal(consumed?.skus?.[0]?.skuCode, 'TV-SILK-DRESS-IVORY-S');
    assert.equal(consumeAdminNavigateIntent('procurement'), null);

    const extractedLinks = extractRecognizedDocumentLinks(
      'Ref: ORD-2026-1088 · PO-2026-0042 · GRN-2026-0019 · TRF-2026-0007 · RMA-2026-0005',
    );
    assert.deepEqual(
      extractedLinks.map((d) => d.code),
      [
        'ORD-2026-1088',
        'PO-2026-0042',
        'GRN-2026-0019',
        'TRF-2026-0007',
        'RMA-2026-0005',
      ],
    );
    assert.equal(
      classifyInventoryDocumentCode('ORD-2026-1088')?.intent.tab,
      'orders',
    );
    const rmaDoc = classifyInventoryDocumentCode('RMA-2026-0005');
    assert.ok(
      rmaDoc?.intent.tab === 'rma-warranty' || rmaDoc?.intent.focusRma === true,
    );
    const trfLegacyDoc = classifyInventoryDocumentCode('TRF-2026-0007');
    assert.ok(
      trfLegacyDoc?.intent.tab === 'stock-transfers' ||
        trfLegacyDoc?.intent.subTab === 'TRANSFERS_2STEP',
    );

    // 5. Batch cycle-count request schema alignment
    const parsedCycleReq = BatchCycleCountRequestDtoSchema.parse({
      warehouseCode: 'CENTRAL_WH',
      reason: 'CYCLE_COUNT',
      note: 'Kiểm kê kệ A1',
      items: [{ skuId: 'sku-new-black-l', skuCode: 'TV-SILK-DRESS-BLACK-L', countedQty: 12 }],
    });
    assert.equal(parsedCycleReq.items[0]?.countedQty, 12);

    // 6. Static UI source checks across Procurement & WMS panels
    const procTabSrc = readAdminSrc('components/tabs/ProcurementTab.tsx');
    const poPanelSrc = readAdminSrc('components/tabs/procurement/InboundPoQuickGrnPanel.tsx');
    const grnPanelSrc = readAdminSrc('components/tabs/procurement/InboundGrnRtvPanel.tsx');
    const apPanelSrc = readAdminSrc('components/tabs/procurement/InboundApVietQrPanel.tsx');
    const wmsTabSrc = readAdminSrc('components/tabs/InventoryLedgerTab.tsx');

    assert.ok(
      procTabSrc.includes('data-testid="procurement-5step-stepper"') ||
        procTabSrc.includes('data-testid="procurement-tab"'),
    );
    assert.ok(poPanelSrc.includes('data-testid="po-color-size-matrix"'));
    assert.equal(
      poPanelSrc.includes('https://...'),
      false,
      'InboundPoQuickGrnPanel must replace raw https://... inputs with MinIO file uploads',
    );
    assert.equal(
      grnPanelSrc.includes('https://...'),
      false,
      'InboundGrnRtvPanel must replace raw https://... inputs with MinIO file uploads',
    );
    assert.ok(grnPanelSrc.includes('grn-open-ap-btn-'));
    assert.ok(grnPanelSrc.includes('grn-jump-fifo-btn-'));
    assert.equal(
      apPanelSrc.includes('VARIANCE_HOLD'),
      false,
      'InboundApVietQrPanel must remove VARIANCE_HOLD 3-Way Match blocker UI',
    );

    // WMS checks: 1-step transfer modal & /api/v1/admin/inventory/transfers eliminated; Batch Cycle-Count present
    assert.equal(wmsTabSrc.includes('showTransferModal'), false);
    assert.equal(wmsTabSrc.includes('/api/v1/admin/inventory/transfers'), false);
    assert.ok(wmsTabSrc.includes('data-testid="wms-batch-cycle-count"'));
    assert.ok(wmsTabSrc.includes('/api/v1/admin/inventory/cycle-count'));
    assert.ok(wmsTabSrc.includes('wms-bulk-create-po-btn'));
    assert.ok(wmsTabSrc.includes('wms-damaged-rtv-btn-'));
    assert.ok(wmsTabSrc.includes('wms-damaged-writeoff-btn-'));
  });

  it('Slice 3 Operational Upgrade: verifies extended cross-tab intents, 6-card shift dashboard, OMS/POS/RMA workflows, CSKH inline bind/reopen, and WMS/Procurement batch MOQ + 3-Way Match', () => {
    recordAdminNavigateIntent({
      tab: 'payments',
      orderCode: 'ORD-2026-9901',
      rmaId: 'rma-uuid-99',
      rmaCode: 'RMA-2026-0099',
      refundAmountVnd: 650_000,
    });
    const payIntent = consumeAdminNavigateIntent('payments');
    assert.equal(payIntent?.rmaId, 'rma-uuid-99');
    assert.equal(payIntent?.rmaCode, 'RMA-2026-0099');
    assert.equal(payIntent?.refundAmountVnd, 650_000);

    recordAdminNavigateIntent({
      tab: 'inventory',
      stockFilter: 'LOW_OUT',
    });
    const invIntent = consumeAdminNavigateIntent('inventory');
    assert.equal(invIntent?.stockFilter, 'LOW_OUT');

    const dashSrc = readAdminSrc('components/tabs/DashboardOverviewTab.tsx');
    assert.ok(dashSrc.includes("id: 'shift-pending-cskh'"));
    assert.ok(dashSrc.includes("stockFilter: 'LOW_OUT'"));
    assert.equal(dashSrc.includes('metrics.totalPos + metrics.totalUsers'), false);

    const posSrc = readAdminSrc('components/tabs/orders/PosOrderCreateModal.tsx');
    assert.ok(posSrc.includes('fetchAdminCatalogSkuDirectory'));
    assert.ok(posSrc.includes('data-testid="pos-sku-search-input"'));
    assert.ok(posSrc.includes('data-testid="pos-estimated-total-bar"'));

    const ordersSrc = readAdminSrc('components/tabs/OrdersRmaTab.tsx');
    assert.ok(ordersSrc.includes('data-testid="orders-bulk-action-bar"'));
    assert.ok(ordersSrc.includes('btn-inline-confirm-cod-'));
    assert.ok(ordersSrc.includes('o2o-checkin-btn-'));

    const shipSrc = readAdminSrc('components/tabs/orders/ShipmentsAwbPanel.tsx');
    assert.ok(shipSrc.includes('data-testid="btn-bulk-create-awb"'));
    assert.ok(shipSrc.includes('data-testid="btn-bulk-picking-list"'));

    const rmaSrc = readAdminSrc('components/tabs/orders/RmaMultiLinePanel.tsx');
    assert.ok(rmaSrc.includes('btn-rma-jump-refund-'));
    assert.ok(rmaSrc.includes('data-testid="rma-replace-variant-select"'));
    assert.ok(rmaSrc.includes('data-testid="create-rma-order-search-input"'));

    const cskhDossierSrc = readAdminSrc(
      'components/tabs/chatbot/ChatbotDossierRightSidebar.tsx',
    );
    assert.ok(cskhDossierSrc.includes('data-testid="dossier-bind-order-search-input"'));
    assert.ok(cskhDossierSrc.includes('/bind-order'));
    assert.ok(cskhDossierSrc.includes('data-testid="insert-compensation-voucher-btn"'));

    const cskhTranscriptSrc = readAdminSrc(
      'components/tabs/chatbot/ChatbotTranscriptInspector.tsx',
    );
    assert.ok(cskhTranscriptSrc.includes('data-testid="closed-session-reopen-bar"'));

    const wmsSrc = readAdminSrc('components/tabs/InventoryLedgerTab.tsx');
    assert.ok(wmsSrc.includes('data-testid="kpi-filter-low-stock"'));
    assert.ok(wmsSrc.includes('data-testid="kpi-filter-out-of-stock"'));
    assert.ok(wmsSrc.includes('data-testid="btn-replenish-all-low-stock"'));

    const poSrc = readAdminSrc('components/tabs/procurement/InboundPoQuickGrnPanel.tsx');
    assert.ok(poSrc.includes('batchHydratePoMoqQuotes'));

    const grnSrc = readAdminSrc('components/tabs/procurement/InboundGrnRtvPanel.tsx');
    assert.ok(grnSrc.includes('data-testid="btn-rtv-add-line"'));
    assert.ok(grnSrc.includes('grn-batch-code-'));
    assert.ok(grnSrc.includes('grn-line-variance-'));

    const apSrc = readAdminSrc('components/tabs/procurement/InboundApVietQrPanel.tsx');
    assert.ok(apSrc.includes('data-testid="ap-three-way-match-banner"'));
    assert.ok(apSrc.includes('data-testid="vietqr-three-way-match-badge"'));
  });

  it('V2/V3 Warehouse & Inbound Redesign: 33-item 8-group Sidebar split, WTO/TRF stock-transfers routing, friendly per-warehouse stock maps, SkuVisualCell, 2-tab inbound split, Smart Chain Triage & unwrapSlaSnapshot', () => {
    // 1. 33 canonical Sidebar items across 8 Vietnamese groups with 5 dedicated warehouse/inbound pages
    assert.equal(ADMIN_NAV_GROUPS.length, 8);
    assert.equal(ALL_ADMIN_NAV_ITEMS.length, 33);
    assert.deepEqual(
      ADMIN_NAV_GROUPS.map((g) => g.id),
      [
        'overview',
        'finance-analytics',
        'sales-orders',
        'customers-cskh',
        'warehouse-inbound',
        'catalog-showcase',
        'growth-marketing',
        'system-audit-settings',
      ],
    );
    assert.equal(
      ADMIN_NAV_GROUPS[4]?.label.toLowerCase(),
      'kho hàng & nhập xưởng',
    );
    assert.deepEqual(
      ADMIN_NAV_GROUPS[4]?.items.map((it) => it.key),
      [
        'inventory',
        'stock-count-ledger',
        'stock-transfers',
        'procurement',
        'suppliers-payables',
      ],
    );
    const invNav = ALL_ADMIN_NAV_ITEMS.find((it) => it.key === 'inventory');
    const trfNav = ALL_ADMIN_NAV_ITEMS.find((it) => it.key === 'stock-transfers');
    const procNav = ALL_ADMIN_NAV_ITEMS.find((it) => it.key === 'procurement');
    const supPayNav = ALL_ADMIN_NAV_ITEMS.find((it) => it.key === 'suppliers-payables');
    assert.ok(invNav?.label.toLowerCase().includes('tồn kho'));
    assert.ok(trfNav?.label.toLowerCase().includes('điều chuyển'));
    assert.equal(procNav?.label.toLowerCase(), 'nhập hàng & đặt xưởng');
    assert.ok(supPayNav?.label.toLowerCase().includes('vietqr'));
    assert.equal(resolveAdminWorkspaceTarget('stock-transfers')?.tab, 'stock-transfers');
    assert.equal(resolveAdminWorkspaceTarget('transfers')?.tab, 'stock-transfers');
    assert.equal(resolveAdminWorkspaceTarget('warehouse-transfers')?.tab, 'stock-transfers');

    // 2. WTO-* and TRF-* document codes route directly to standalone 'stock-transfers'
    const wtoDoc = classifyInventoryDocumentCode('WTO-20261227-0018');
    const trfDoc = classifyInventoryDocumentCode('TRF-2026-0007');
    assert.equal(wtoDoc?.intent.tab, 'stock-transfers');
    assert.equal(wtoDoc?.intent.transferCode, 'WTO-20261227-0018');
    assert.equal(trfDoc?.intent.tab, 'stock-transfers');
    assert.equal(trfDoc?.intent.transferCode, 'TRF-2026-0007');

    recordAdminNavigateIntent({
      tab: 'inventory',
      subTab: 'TRANSFERS_2STEP',
      fromWarehouseCode: 'CENTRAL_WH',
      toWarehouseCode: 'HCM_SHOWROOM',
    });
    assert.equal(consumeAdminNavigateIntent('inventory'), null);
    const remappedTrf = consumeAdminNavigateIntent('stock-transfers');
    assert.equal(remappedTrf?.tab, 'stock-transfers');
    assert.equal(remappedTrf?.toWarehouseCode, 'HCM_SHOWROOM');

    // 3. Friendly Vietnamese warehouse names & isolated per-warehouse stock maps
    assert.equal(formatFriendlyWarehouseName('CENTRAL_WH'), 'Kho Trung Tâm Miền Bắc');
    assert.equal(formatFriendlyWarehouseName('HN_ATELIER'), 'Cửa hàng Flagship Hà Nội');
    assert.equal(formatFriendlyWarehouseName('HCM_SHOWROOM'), 'Cửa hàng Thảo Điền TP.HCM');
    assert.equal(formatFriendlyWarehouseName('ALL_WAREHOUSES'), 'Toàn chuỗi');

    const perWhMap = buildPerWarehouseAvailableMap([
      {
        id: 'row-c',
        skuId: 'sku-oxf-m',
        skuCode: 'TV-OXF-NAVY-M',
        productId: 'prod-oxf',
        warehouseId: 'wh-1',
        warehouseCode: 'CENTRAL_WH',
        warehouseName: 'CENTRAL_WH',
        availableQty: 40,
        reservedQty: 0,
        committedQty: 0,
        safetyThreshold: 3,
        lowStockWarning: false,
        updatedAt: '2026-12-27T00:00:00.000Z',
      },
      {
        id: 'row-hcm',
        skuId: 'sku-oxf-m',
        skuCode: 'TV-OXF-NAVY-M',
        productId: 'prod-oxf',
        warehouseId: 'wh-3',
        warehouseCode: 'HCM_SHOWROOM',
        warehouseName: 'HCM_SHOWROOM',
        availableQty: 2,
        reservedQty: 0,
        committedQty: 0,
        safetyThreshold: 3,
        lowStockWarning: true,
        updatedAt: '2026-12-27T00:00:00.000Z',
      },
    ]);
    assert.equal(
      getSkuWarehouseAvailableQty(perWhMap, 'CENTRAL_WH', 'sku-oxf-m', 'TV-OXF-NAVY-M'),
      40,
    );
    assert.equal(
      getSkuWarehouseAvailableQty(perWhMap, 'HCM_SHOWROOM', null, 'tv-oxf-navy-m'),
      2,
    );
    assert.equal(
      getSkuWarehouseAvailableQty(perWhMap, 'HN_ATELIER', 'sku-oxf-m', 'TV-OXF-NAVY-M'),
      0,
    );
    assert.equal(
      getSkuWarehouseAvailableQty(perWhMap, 'ALL', 'sku-oxf-m', 'TV-OXF-NAVY-M'),
      42,
    );

    // 4. V2 components & invariants wired cleanly with zero orphaned files
    const skuCellSrc = readAdminSrc('components/tabs/procurement/SkuVisualCell.tsx');
    const stockTransfersSrc = readAdminSrc('components/tabs/StockTransfersTab.tsx');
    const twoStepSrc = readAdminSrc('components/tabs/inventory/TwoStepTransfersPanel.tsx');
    const procTabSrc = readAdminSrc('components/tabs/ProcurementTab.tsx');
    const wmsTabSrc = readAdminSrc('components/tabs/InventoryLedgerTab.tsx');
    const suppliersSrc = readAdminSrc('components/tabs/procurement/SuppliersKycCatalogPanel.tsx');
    const workspaceSrc = readAdminSrc('components/AdminLedgerWorkspace.tsx');

    assert.equal(skuCellSrc.includes('dangerouslySetInnerHTML'), false);
    assert.ok(stockTransfersSrc.includes('data-testid="stock-transfers-tab"'));
    assert.ok(stockTransfersSrc.includes('TwoStepTransfersPanel'));
    assert.ok(workspaceSrc.includes('StockTransfersTab'));
    assert.ok(twoStepSrc.includes('SkuVisualCell'));
    assert.ok(procTabSrc.includes('procurement-tab-btn-${key.toLowerCase()}'));
    assert.ok(procTabSrc.includes("'QUICK_INBOUND'"));
    assert.ok(procTabSrc.includes("'PO_QUICK_GRN'"));
    assert.ok(procTabSrc.includes('fixedMode="QUICK_GRN"'));
    assert.ok(procTabSrc.includes('fixedMode="PLANNED_PO"'));
    assert.ok(wmsTabSrc.includes('NEED_TRANSFER'));
    assert.ok(wmsTabSrc.includes('GLOBAL_LOW_OUT'));
    assert.ok(wmsTabSrc.includes('SkuVisualCell'));
    assert.ok(suppliersSrc.includes('unwrapSlaSnapshot'));
    assert.ok(suppliersSrc.includes('SkuVisualCell'));
  });
});
