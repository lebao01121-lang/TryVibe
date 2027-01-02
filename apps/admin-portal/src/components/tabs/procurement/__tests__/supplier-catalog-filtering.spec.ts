import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type {
  CatalogSkuDirectoryItemDto,
  StockLevelAdminDto,
  SupplierSkuCatalogItemDTO,
} from '@atelier/contracts';
import {
  buildAdminSupplierProposalCsvTemplate,
  filterSupplierCatalogProducts,
  mergeCatalogSkusWithStockLevels,
  parseAdminSupplierProposalsCsv,
  recalculateDraftLinesWithProductTierPricing,
  resolveSupplierTierUnitCostVnd,
} from '../procurement-utils';
import { makePoLine, type PoDraftLine } from '../procurement-wave2-utils';

const PROCUREMENT_DIR = path.resolve(__dirname, '..');
const TABS_DIR = path.resolve(PROCUREMENT_DIR, '..');

function makeCatalogSku(
  overrides: Partial<CatalogSkuDirectoryItemDto> & {
    skuId: string;
    skuCode: string;
    productId: string;
    productName: string;
  },
): CatalogSkuDirectoryItemDto {
  return {
    skuId: overrides.skuId,
    skuCode: overrides.skuCode,
    productId: overrides.productId,
    productSlug: overrides.productSlug ?? 'mau-ao-so-mi',
    productName: overrides.productName,
    colorName: overrides.colorName ?? 'Đen Chuẩn',
    colorHex: overrides.colorHex ?? '#18181B',
    sizeCode: overrides.sizeCode ?? 'M',
    thumbnailUrl: overrides.thumbnailUrl ?? '/media/products/sample.webp',
    retailPriceVnd: overrides.retailPriceVnd ?? 590_000,
    status: overrides.status ?? 'PUBLISHED',
    inStock: overrides.inStock ?? true,
  };
}

function makeStockRow(
  overrides: Partial<StockLevelAdminDto> & {
    skuId: string;
    skuCode: string;
    productId: string;
  },
): StockLevelAdminDto {
  return {
    id: overrides.id ?? `st-${overrides.skuId}`,
    skuId: overrides.skuId,
    skuCode: overrides.skuCode,
    productId: overrides.productId,
    warehouseId: overrides.warehouseId ?? 'wh-central',
    warehouseCode: overrides.warehouseCode ?? 'CENTRAL_WH',
    warehouseName: overrides.warehouseName ?? 'Kho Trung Tâm Miền Bắc',
    availableQty: overrides.availableQty ?? 12,
    reservedQty: overrides.reservedQty ?? 0,
    committedQty: overrides.committedQty ?? 0,
    safetyThreshold: overrides.safetyThreshold ?? 3,
    lowStockWarning: overrides.lowStockWarning ?? false,
    updatedAt: overrides.updatedAt ?? '2026-12-28T00:00:00.000Z',
  };
}

function makeSupplierCatalogEntry(
  overrides: Partial<SupplierSkuCatalogItemDTO> & {
    supplierId: string;
    skuId: string;
    skuCode: string;
  },
): SupplierSkuCatalogItemDTO {
  return {
    id: overrides.id ?? `cat-entry-${overrides.skuId}`,
    supplierId: overrides.supplierId,
    skuId: overrides.skuId,
    skuCode: overrides.skuCode,
    supplierSkuCode: overrides.supplierSkuCode ?? null,
    moq: overrides.moq ?? 10,
    baseUnitCostVnd: overrides.baseUnitCostVnd ?? 260_000,
    leadTimeDays: overrides.leadTimeDays ?? 7,
    isPreferred: overrides.isPreferred ?? true,
    isActive: overrides.isActive ?? true,
    priceTiers: overrides.priceTiers ?? [
      { id: 't1', minQty: 10, maxQty: 29, unitCostVnd: 260_000 },
      { id: 't2', minQty: 30, maxQty: 99, unitCostVnd: 240_000 },
      { id: 't3', minQty: 100, maxQty: null, unitCostVnd: 215_000 },
    ],
    updatedAt: overrides.updatedAt ?? '2026-12-28T00:00:00.000Z',
  };
}

describe('Supplier Catalog Strict Filtering, MOQ Tier Pricing & Onboarding Inbox', () => {
  it('excludes ARCHIVED catalog SKUs and unmapped archived stock_levels while preserving PUBLISHED and 0-stock DRAFT SKUs', () => {
    const catalogSkus: CatalogSkuDirectoryItemDto[] = [
      makeCatalogSku({
        skuId: 'sku-pub-m',
        skuCode: 'AT-SILK-BLK-M',
        productId: '11111111-1111-4111-8111-111111111111',
        productName: 'Áo Polo Dệt Kim Coolmax',
        status: 'PUBLISHED',
      }),
      makeCatalogSku({
        skuId: 'sku-draft-l',
        skuCode: 'AT-NEW01-C1-L',
        productId: '22222222-2222-4222-8222-222222222222',
        productName: 'Áo Sơ Mi Linen Mẫu Mới Xưởng Chào',
        status: 'DRAFT',
        inStock: false,
      }),
      makeCatalogSku({
        skuId: 'sku-arch-explicit',
        skuCode: 'AT-OLD-ARCH-S',
        productId: '33333333-3333-4333-8333-333333333333',
        productName: 'Mẫu Cũ Đã Ngừng Kinh Doanh',
        status: 'ARCHIVED',
      }),
    ];

    const stockLevels: StockLevelAdminDto[] = [
      makeStockRow({
        skuId: 'sku-pub-m',
        skuCode: 'AT-SILK-BLK-M',
        productId: '11111111-1111-4111-8111-111111111111',
        availableQty: 18,
      }),
      // Residual stock_levels row belonging to one of the 22 ARCHIVED products omitted by sku-directory
      makeStockRow({
        skuId: 'sku-orphan-archived',
        skuCode: 'AT-LEGACY-2024-XL',
        productId: '44444444-4444-4444-8444-444444444444',
        availableQty: 4,
      }),
    ];

    const merged = mergeCatalogSkusWithStockLevels(catalogSkus, stockLevels);
    assert.equal(merged.length, 2);
    assert.deepEqual(
      merged.map((m) => m.skuId),
      ['sku-pub-m', 'sku-draft-l'],
    );
    assert.equal(merged[0]?.availableQty, 18);
    assert.equal(merged[0]?.productStatus, 'PUBLISHED');
    assert.equal(merged[1]?.availableQty, 0);
    assert.equal(merged[1]?.productStatus, 'DRAFT');
  });

  it('strictly filters supplier products to active supplier_sku_catalog mappings and computes unassigned non-archived products', () => {
    const mergedSkus = mergeCatalogSkusWithStockLevels(
      [
        makeCatalogSku({
          skuId: 'supA-p1-m',
          skuCode: 'AT-A1-BLK-M',
          productId: '11111111-1111-4111-8111-111111111111',
          productName: 'Áo Polo Dệt Kim Coolmax',
          colorName: 'Đen',
          sizeCode: 'M',
          status: 'PUBLISHED',
        }),
        makeCatalogSku({
          skuId: 'supA-p1-l',
          skuCode: 'AT-A1-NVY-L',
          productId: '11111111-1111-4111-8111-111111111111',
          productName: 'Áo Polo Dệt Kim Coolmax',
          colorName: 'Xanh Navy',
          sizeCode: 'L',
          status: 'PUBLISHED',
        }),
        makeCatalogSku({
          skuId: 'supA-draft-s',
          skuCode: 'AT-NEW99-C1-S',
          productId: '22222222-2222-4222-8222-222222222222',
          productName: 'Sơ Mi Tơ Tằm Bảo Lộc Mới Duyệt',
          colorName: 'Trắng Kem',
          sizeCode: 'S',
          status: 'DRAFT',
        }),
        makeCatalogSku({
          skuId: 'supB-linen-m',
          skuCode: 'AT-B1-BEG-M',
          productId: '55555555-5555-4555-8555-555555555555',
          productName: 'Quần Dài Linen Cạp Chun Xưởng B',
          colorName: 'Be Cát',
          sizeCode: 'M',
          status: 'PUBLISHED',
        }),
      ],
      [],
    );

    const supACatalog: SupplierSkuCatalogItemDTO[] = [
      makeSupplierCatalogEntry({
        supplierId: 'sup-a',
        skuId: 'supA-p1-m',
        skuCode: 'AT-A1-BLK-M',
        moq: 15,
        leadTimeDays: 6,
        baseUnitCostVnd: 230_000,
      }),
      makeSupplierCatalogEntry({
        supplierId: 'sup-a',
        skuId: 'supA-p1-l',
        skuCode: 'AT-A1-NVY-L',
        moq: 15,
        leadTimeDays: 6,
        baseUnitCostVnd: 230_000,
      }),
      makeSupplierCatalogEntry({
        supplierId: 'sup-a',
        skuId: 'supA-draft-s',
        skuCode: 'AT-NEW99-C1-S',
        moq: 20,
        leadTimeDays: 9,
        baseUnitCostVnd: 310_000,
      }),
      // Inactive mapping for supB product must be excluded
      makeSupplierCatalogEntry({
        supplierId: 'sup-a',
        skuId: 'supB-linen-m',
        skuCode: 'AT-B1-BEG-M',
        isActive: false,
      }),
    ];

    const filtered = filterSupplierCatalogProducts(mergedSkus, supACatalog);

    assert.equal(filtered.supplierSkus.length, 3);
    assert.equal(filtered.supplierProducts.length, 2);

    const p1 = filtered.supplierProducts.find(
      (p) => p.productId === '11111111-1111-4111-8111-111111111111',
    );
    assert.ok(p1);
    assert.equal(p1.skuCount, 2);
    assert.equal(p1.colorCount, 2);
    assert.equal(p1.sizeCount, 2);
    assert.equal(p1.moq, 15);
    assert.equal(p1.leadTimeDays, 6);
    assert.equal(p1.baseUnitCostVnd, 230_000);

    const draftProd = filtered.supplierProducts.find(
      (p) => p.productId === '22222222-2222-4222-8222-222222222222',
    );
    assert.ok(draftProd);
    assert.equal(draftProd.productStatus, 'DRAFT');

    // Only supB's product remains unassigned for supA
    assert.equal(filtered.unassignedProducts.length, 1);
    assert.equal(
      filtered.unassignedProducts[0]?.productId,
      '55555555-5555-4555-8555-555555555555',
    );
  });

  it('resolves MOQ price tiers accurately across 10-29, 30-99, 100+ and base fallback', () => {
    const entry = makeSupplierCatalogEntry({
      supplierId: 'sup-a',
      skuId: 'sku-1',
      skuCode: 'AT-1',
      baseUnitCostVnd: 260_000,
      priceTiers: [
        { id: 't1', minQty: 10, maxQty: 29, unitCostVnd: 255_000 },
        { id: 't2', minQty: 30, maxQty: 99, unitCostVnd: 235_000 },
        { id: 't3', minQty: 100, maxQty: null, unitCostVnd: 210_000 },
      ],
    });

    assert.deepEqual(resolveSupplierTierUnitCostVnd(entry, 5), {
      unitCostVnd: 260_000,
      matchedTierMinQty: null,
    });
    assert.deepEqual(resolveSupplierTierUnitCostVnd(entry, 15), {
      unitCostVnd: 255_000,
      matchedTierMinQty: 10,
    });
    assert.deepEqual(resolveSupplierTierUnitCostVnd(entry, 45), {
      unitCostVnd: 235_000,
      matchedTierMinQty: 30,
    });
    assert.deepEqual(resolveSupplierTierUnitCostVnd(entry, 120), {
      unitCostVnd: 210_000,
      matchedTierMinQty: 100,
    });
    assert.deepEqual(resolveSupplierTierUnitCostVnd(null, 25), {
      unitCostVnd: 0,
      matchedTierMinQty: null,
    });
  });

  it('generates safe UTF-8 BOM CSV template (# comment sample ignored) and parses real multi-row workshop CSV proposals', () => {
    const template = buildAdminSupplierProposalCsvTemplate();
    assert.ok(template.startsWith('\uFEFF'));
    const unmodifiedParse = parseAdminSupplierProposalsCsv(template);
    assert.equal(unmodifiedParse.items.length, 0);
    assert.ok(unmodifiedParse.errors.length > 0);

    const realCsv = [
      '\uFEFFTên mẫu sản phẩm,Mã danh mục (slug),Mã mẫu tại xưởng,Chất liệu vải,Bảng màu (ngăn bởi |),Dải kích cỡ (ngăn bởi |),Giá sỉ cơ bản (VND),Giá sỉ từ 30 chiếc (VND),Giá sỉ từ 100 chiếc (VND),Đặt tối thiểu MOQ,Tồn sẵn tại xưởng,Thời gian giao (ngày),Ghi chú xưởng',
      '"Áo Sơ Mi Linen Cổ Tàu, Dài Tay",ao-so-mi,XM-204,"100% Linen 185gsm","Trắng Kem|Xanh Navy","S|M|L|XL",285000,265000,245000,20,40,7,"May kỹ đường chỉ đôi"',
      '"Quần Tây Nam Ống Đứng",quan-tay,QT-108,"Tuýt-xi co giãn","Đen|Xám Đậm","29|30|31|32",320000,300000,,15,0,10,"Có sẵn vải mộc"',
      '"A",ao-thun,,,,,,,10,0,7,"Tên quá ngắn và thiếu giá"',
    ].join('\n');

    const parsed = parseAdminSupplierProposalsCsv(realCsv);
    assert.equal(parsed.items.length, 2);
    assert.equal(parsed.errors.length, 1);
    assert.match(parsed.errors[0]!, /Dòng 4/);

    const first = parsed.items[0]!;
    assert.equal(first.productName, 'Áo Sơ Mi Linen Cổ Tàu, Dài Tay');
    assert.equal(first.categorySlug, 'ao-so-mi');
    assert.equal(first.supplierSkuCode, 'XM-204');
    assert.equal(first.proposedUnitCostVnd, 285_000);
    assert.equal(first.moq, 20);
    assert.equal(first.readyStockQty, 40);
    assert.equal(first.leadTimeDays, 7);
    assert.deepEqual(
      first.colors.map((c) => c.name),
      ['Trắng Kem', 'Xanh Navy'],
    );
    assert.deepEqual(first.sizes, ['S', 'M', 'L', 'XL']);
    assert.deepEqual(first.priceTiers, [
      { minQty: 30, maxQty: 99, unitCostVnd: 265_000 },
      { minQty: 100, maxQty: null, unitCostVnd: 245_000 },
    ]);

    const second = parsed.items[1]!;
    assert.deepEqual(second.priceTiers, [
      { minQty: 30, maxQty: null, unitCostVnd: 300_000 },
    ]);
  });

  it('enforces Visual Supplier Product Picker, Proposals Inbox, Magic-Link Card, PaginationBar, 0 emojis, and 0 legacy hexes across touched UI files', () => {
    const procurementTabSrc = fs.readFileSync(
      path.join(TABS_DIR, 'ProcurementTab.tsx'),
      'utf8',
    );
    const inboundSrc = fs.readFileSync(
      path.join(PROCUREMENT_DIR, 'InboundPoQuickGrnPanel.tsx'),
      'utf8',
    );
    const suppliersSrc = fs.readFileSync(
      path.join(PROCUREMENT_DIR, 'SuppliersKycCatalogPanel.tsx'),
      'utf8',
    );
    const inboxSrc = fs.readFileSync(
      path.join(PROCUREMENT_DIR, 'SupplierProposalsInboxDrawer.tsx'),
      'utf8',
    );

    assert.ok(procurementTabSrc.includes('btn-open-supplier-proposals-inbox'));
    assert.ok(procurementTabSrc.includes('Hàng mới Xưởng chào'));
    assert.ok(procurementTabSrc.includes('<SupplierProposalsInboxDrawer'));

    // Visual picker replaces unfiltered 114-product <select>
    assert.ok(inboundSrc.includes('supplier-visual-product-picker'));
    assert.ok(inboundSrc.includes('assign-existing-product-to-supplier-drawer'));
    assert.ok(inboundSrc.includes('Gán thêm mẫu có sẵn cho xưởng này'));
    assert.ok(!inboundSrc.includes('data-testid="po-matrix-product-select"'));

    // Multi-product inbound cart, below-matrix Add CTA, mode switcher & transparent cost summary
    assert.ok(inboundSrc.includes('data-testid="inbound-drawer-mode-switcher"'));
    assert.ok(inboundSrc.includes('data-testid="inbound-selected-cart-table"'));
    assert.ok(inboundSrc.includes('data-testid="inbound-estimated-cost-summary"'));
    assert.ok(inboundSrc.includes('Xóa tất cả chọn lại'));
    assert.ok(!inboundSrc.includes('+ Đổ bảng Màu × Size vào phiếu'));
    assert.ok(!inboundSrc.includes('+ Thêm dòng mẫu / cỡ lẻ'));
    assert.ok(!inboundSrc.includes('scrollIntoView'));
    const matrixTableIdx = inboundSrc.indexOf('Màu sắc \\ Kích cỡ');
    const applyMatrixBtnIdx = inboundSrc.indexOf(
      'data-testid="apply-po-color-size-matrix-btn"',
    );
    assert.ok(
      matrixTableIdx > 0 && applyMatrixBtnIdx > matrixTableIdx,
      'Expected apply-po-color-size-matrix-btn to be rendered BELOW the Màu sắc \\ Kích cỡ matrix table',
    );

    // Magic-link card in SuppliersKycCatalogPanel
    assert.ok(suppliersSrc.includes('supplier-portal-magic-link-card'));
    assert.ok(suppliersSrc.includes('/chao-mau/'));
    assert.ok(suppliersSrc.includes('Sao chép link gửi xưởng'));
    assert.ok(suppliersSrc.includes('Thu hồi link'));

    // Proposals inbox drawer with 3 sub-views & PaginationBar
    assert.ok(inboxSrc.includes('supplier-proposals-inbox-drawer'));
    assert.ok(
      inboxSrc.includes('Duyệt mẫu &amp; Mở đặt nhập ngay') ||
        inboxSrc.includes('Duyệt mẫu & Mở đặt nhập ngay'),
    );
    assert.ok(inboxSrc.includes('Phiếu hỏi hàng đang mở'));
    assert.ok(inboxSrc.includes('<PaginationBar'));

    const emojiRe = /\p{Extended_Pictographic}/u;
    const legacyHexRe = /#(FBF7EF|F4EBDA|EBCF8F|1C1410|B08A4A)/i;
    for (const [name, src] of [
      ['ProcurementTab.tsx', procurementTabSrc],
      ['InboundPoQuickGrnPanel.tsx', inboundSrc],
      ['SuppliersKycCatalogPanel.tsx', suppliersSrc],
      ['SupplierProposalsInboxDrawer.tsx', inboxSrc],
    ] as const) {
      assert.equal(
        emojiRe.test(src),
        false,
        `Expected 0 cartoon emojis in ${name}`,
      );
      assert.equal(
        legacyHexRe.test(src),
        false,
        `Expected 0 legacy antique hexes in ${name}`,
      );
      assert.equal(
        src.includes('https://'),
        false,
        `Expected 0 external https:// URLs in ${name}`,
      );
    }
  });

  it('recalculates model-level wholesale tier pricing across multiple sizes, preserves manual cost overrides, and computes savings & soft MOQ warnings', () => {
    const jacketId = '11111111-1111-4111-8111-111111111111';
    const shirtId = '22222222-2222-4222-8222-222222222222';
    const sizes = ['S', 'M', 'L', 'XL', 'XXL'] as const;

    const mergedSkus = mergeCatalogSkusWithStockLevels(
      [
        ...sizes.map((sz) =>
          makeCatalogSku({
            skuId: `jkt-${sz.toLowerCase()}`,
            skuCode: `AT-JKT-BLK-${sz}`,
            productId: jacketId,
            productName: 'Áo Khoác Da Lộn Atelier',
            sizeCode: sz,
          }),
        ),
        makeCatalogSku({
          skuId: 'sht-m',
          skuCode: 'AT-SHT-WHT-M',
          productId: shirtId,
          productName: 'Sơ Mi Linen Cổ Tàu',
          sizeCode: 'M',
        }),
      ],
      [],
    );

    const supplierCatalog: SupplierSkuCatalogItemDTO[] = [
      ...sizes.map((sz) =>
        makeSupplierCatalogEntry({
          supplierId: 'sup-a',
          skuId: `jkt-${sz.toLowerCase()}`,
          skuCode: `AT-JKT-BLK-${sz}`,
          moq: 15,
          baseUnitCostVnd: 251_000,
          priceTiers: [
            { id: 'jt1', minQty: 15, maxQty: 29, unitCostVnd: 251_000 },
            { id: 'jt2', minQty: 30, maxQty: 99, unitCostVnd: 238_450 },
            { id: 'jt3', minQty: 100, maxQty: null, unitCostVnd: 215_000 },
          ],
        }),
      ),
      makeSupplierCatalogEntry({
        supplierId: 'sup-a',
        skuId: 'sht-m',
        skuCode: 'AT-SHT-WHT-M',
        moq: 12,
        baseUnitCostVnd: 195_000,
        priceTiers: [
          { id: 'st1', minQty: 12, maxQty: 29, unitCostVnd: 195_000 },
          { id: 'st2', minQty: 30, maxQty: null, unitCostVnd: 180_000 },
        ],
      }),
    ];

    const filtered = filterSupplierCatalogProducts(mergedSkus, supplierCatalog);

    // 1. Multi-size order of same jacket: S:6 + M:8 + L:8 + XL:6 + XXL:4 = 32 >= 30 unlocks 238,450₫
    const qtys = [6, 8, 8, 6, 4] as const;
    const draftLines: PoDraftLine[] = [
      ...sizes.map((sz, idx) =>
        makePoLine(
          `jkt-${sz.toLowerCase()}`,
          `AT-JKT-BLK-${sz}`,
          qtys[idx]!,
          0,
          1_700_000_000_000 + idx,
        ),
      ),
      // Second model in cart with 5 pcs (< MOQ 12)
      makePoLine('sht-m', 'AT-SHT-WHT-M', 5, 0, 1_700_000_000_099),
    ];

    const recalc = recalculateDraftLinesWithProductTierPricing({
      lines: draftLines,
      getLineQty: (line) => line.orderedQty,
      uniqueSkus: mergedSkus,
      catalogEntryBySkuKey: filtered.catalogEntryBySkuKey,
    });

    assert.equal(recalc.distinctModelCount, 2);
    assert.equal(recalc.totalUnits, 37);
    assert.equal(recalc.totalQtyByProductId.get(jacketId), 32);
    assert.equal(recalc.totalQtyByProductId.get(shirtId), 5);

    for (const jacketLine of recalc.lines.slice(0, 5)) {
      assert.equal(jacketLine.unitCostVnd, 238_450);
      assert.equal(jacketLine.matchedTierMinQty, 30);
      assert.equal(jacketLine.quoteHint, 'Giá sỉ ≥30c');
    }
    const shirtLine = recalc.lines[5]!;
    assert.equal(shirtLine.unitCostVnd, 195_000);
    assert.equal(shirtLine.matchedTierMinQty, null);
    assert.equal(shirtLine.quoteHint, 'Giá sỉ cơ bản');

    // Savings: 32 * (251,000 - 238,450) = 32 * 12,550 = 401,600₫
    assert.equal(recalc.tierSavedVnd, 32 * (251_000 - 238_450));
    assert.equal(
      recalc.merchandiseSubtotalVnd,
      32 * 238_450 + 5 * 195_000,
    );
    assert.deepEqual(recalc.belowMoqWarnings, [
      {
        productId: shirtId,
        productName: 'Sơ Mi Linen Cổ Tàu',
        totalQty: 5,
        moq: 12,
      },
    ]);

    // 2. Manual agreement cost on size S is preserved while still counting toward sibling sizes' 32-unit tier
    const withManualLine: PoDraftLine[] = recalc.lines.map((line, idx) =>
      idx === 0
        ? { ...line, unitCostVnd: 220_000, isManualCost: true }
        : line,
    );
    const recalcManual = recalculateDraftLinesWithProductTierPricing({
      lines: withManualLine,
      getLineQty: (line) => line.orderedQty,
      uniqueSkus: mergedSkus,
      catalogEntryBySkuKey: filtered.catalogEntryBySkuKey,
    });
    assert.equal(recalcManual.lines[0]?.unitCostVnd, 220_000);
    assert.equal(recalcManual.lines[0]?.isManualCost, true);
    assert.equal(recalcManual.lines[0]?.quoteHint, 'Giá thỏa thuận');
    // Sibling sizes M..XXL (26 pcs) + S (6 pcs) = 32 pcs still unlock >=30c tier!
    assert.equal(recalcManual.lines[1]?.unitCostVnd, 238_450);
    assert.equal(recalcManual.tierSavedVnd, 26 * (251_000 - 238_450));
  });
});
