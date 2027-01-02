import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import {
  SUPPLIER_CSV_TEMPLATE_HEADERS,
  buildSupplierProposalPriceTiers,
  buildSupplierProposalsCsvTemplate,
  parseSupplierProposalsCsv,
  type SupplierCategoryOption,
} from '../supplier-csv-utils';

(globalThis as { React?: typeof React }).React = React;

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const VIEW_PATH = path.resolve(THIS_DIR, '../PublicSupplierPortalView.tsx');
const PAGE_PATH = path.resolve(
  THIS_DIR,
  '../../../app/chao-mau/[token]/page.tsx',
);

const REAL_CATEGORIES: SupplierCategoryOption[] = [
  { id: '11111111-1111-4111-8111-111111111111', name: 'Áo Sơ Mi', slug: 'ao-so-mi' },
  { id: '22222222-2222-4222-8222-222222222222', name: 'Áo Khoác & Blazer', slug: 'ao-khoac-blazer' },
  { id: '33333333-3333-4333-8333-333333333333', name: 'Quần Âu & Denim', slug: 'quan-au-denim' },
];

describe('Public Supplier Sample Portal (/chao-mau/[token]) & CSV Batch Parser', () => {
  it('generates UTF-8 BOM Vietnamese CSV template with 0 auto-submitted rows when parsed back', () => {
    const template = buildSupplierProposalsCsvTemplate(REAL_CATEGORIES);
    assert.ok(template.startsWith('\uFEFF'), 'CSV template must include UTF-8 BOM');
    for (const header of SUPPLIER_CSV_TEMPLATE_HEADERS) {
      assert.ok(
        template.includes(header),
        `CSV template missing Vietnamese header "${header}"`,
      );
    }

    // Parsing the unmodified downloadable template must yield 0 items (example row starts with #)
    const parsedUnmodified = parseSupplierProposalsCsv(template, REAL_CATEGORIES);
    assert.equal(parsedUnmodified.items.length, 0);
    assert.equal(parsedUnmodified.errors.length, 0);
    assert.equal(parsedUnmodified.totalDataRows, 0);
  });

  it('parses UTF-8 BOM CSV with quoted commas, Vietnamese category matching, and 3-tier MOQ prices', () => {
    const csv = [
      '\uFEFF# Dòng hướng dẫn đầu tệp',
      SUPPLIER_CSV_TEMPLATE_HEADERS.join(','),
      [
        '"Áo Sơ Mi Linen Cổ Tàu, Phom Rộng"',
        'Áo Sơ Mi',
        'XM-LN-204',
        '"100% Linen tưng 185gsm, đã xử lý co rút"',
        'Trắng Kem|Xanh Navy|Be Cát',
        'S|M|L|XL',
        '310.000',
        '295000',
        '275000',
        '10',
        '45',
        '7',
        '"Có sẵn mẫu thật tại xưởng, nhận gắn mác riêng"',
      ].join(','),
      [
        'Blazer Nam Dệt Kim Hai Hàng Khuy',
        'ao-khoac-blazer',
        'XM-BLZ-09',
        '70% Wool pha 30% Tencel thoáng khí',
        'Đen|Xám Đậm',
        'M|L|XL',
        '680000',
        '',
        '',
        '15',
        '0',
        '12',
        '',
      ].join(','),
    ].join('\r\n');

    const result = parseSupplierProposalsCsv(csv, REAL_CATEGORIES);
    assert.equal(result.errors.length, 0);
    assert.equal(result.items.length, 2);

    const first = result.items[0]!;
    assert.equal(first.productName, 'Áo Sơ Mi Linen Cổ Tàu, Phom Rộng');
    assert.equal(first.categoryId, '11111111-1111-4111-8111-111111111111');
    assert.equal(first.categorySlug, 'ao-so-mi');
    assert.equal(first.supplierSkuCode, 'XM-LN-204');
    assert.equal(first.fabricComposition, '100% Linen tưng 185gsm, đã xử lý co rút');
    assert.equal(first.proposedUnitCostVnd, 310000);
    assert.equal(first.moq, 10);
    assert.equal(first.readyStockQty, 45);
    assert.equal(first.leadTimeDays, 7);
    assert.deepEqual(
      first.colors.map((c) => c.name),
      ['Trắng Kem', 'Xanh Navy', 'Be Cát'],
    );
    assert.deepEqual(first.sizes, ['S', 'M', 'L', 'XL']);
    assert.deepEqual(first.priceTiers, [
      { minQty: 10, maxQty: 29, unitCostVnd: 310000 },
      { minQty: 30, maxQty: 99, unitCostVnd: 295000 },
      { minQty: 100, maxQty: null, unitCostVnd: 275000 },
    ]);
    assert.equal(
      first.supplierNote,
      'Có sẵn mẫu thật tại xưởng, nhận gắn mác riêng',
    );

    const second = result.items[1]!;
    assert.equal(second.categoryId, '22222222-2222-4222-8222-222222222222');
    assert.equal(second.categorySlug, 'ao-khoac-blazer');
    assert.deepEqual(second.priceTiers, [
      { minQty: 15, maxQty: null, unitCostVnd: 680000 },
    ]);
  });

  it('reports clear Vietnamese row-level validation errors for missing product name, invalid cost, or empty colors/sizes', () => {
    const invalidCsv = [
      SUPPLIER_CSV_TEMPLATE_HEADERS.join(','),
      ',ao-so-mi,XM-01,Cotton,Đen,S|M,250000,,,10,0,7,',
      'Quần Âu Nam Xếp Ly,quan-au-denim,XM-02,Wool,Đen|Xám,29|30|31,-5000,,,10,5,7,',
      'Áo Thun Pique Cổ Bẻ,ao-so-mi,XM-03,Pique,,,190000,,,0,0,200,',
    ].join('\n');

    const result = parseSupplierProposalsCsv(invalidCsv, REAL_CATEGORIES);
    assert.equal(result.items.length, 0);
    assert.equal(result.errors.length, 3);
    assert.match(result.errors[0]!.message, /Tên mẫu sản phẩm/);
    assert.match(result.errors[1]!.message, /Đơn giá sỉ cơ sở/);
    assert.match(result.errors[2]!.message, /Bảng màu/);
    assert.match(result.errors[2]!.message, /Dải kích cỡ/);
    assert.match(result.errors[2]!.message, /MOQ/);
    assert.match(result.errors[2]!.message, /1 đến 180 ngày/);
  });

  it('computes non-overlapping MOQ price tiers even when base MOQ >= 30', () => {
    const tiers = buildSupplierProposalPriceTiers({
      moq: 35,
      baseUnitCostVnd: 240000,
      tier30UnitCostVnd: 235000,
      tier100UnitCostVnd: 215000,
    });
    assert.deepEqual(tiers, [
      { minQty: 35, maxQty: 99, unitCostVnd: 240000 },
      { minQty: 100, maxQty: null, unitCostVnd: 215000 },
    ]);
  });

  it('normalizes real SQL payment_term_code values (30_70, NET_30, NET_15) into natural Vietnamese with zero raw DB enum leak', async () => {
    const { normalizePaymentTermVi } = await import(
      '../PublicSupplierPortalView'
    );
    assert.equal(
      normalizePaymentTermVi('30_70'),
      'Cọc 30% · Tất toán 70% khi nhận',
    );
    assert.equal(
      normalizePaymentTermVi('DEPOSIT_30_70'),
      'Cọc 30% · Tất toán 70% khi nhận',
    );
    assert.equal(
      normalizePaymentTermVi('50_50'),
      'Cọc 50% · Tất toán 50% khi nhận',
    );
    assert.equal(normalizePaymentTermVi('NET_30'), 'Công nợ 30 ngày');
    assert.equal(normalizePaymentTermVi('NET30'), 'Công nợ 30 ngày');
    assert.equal(normalizePaymentTermVi('NET_15'), 'Công nợ 15 ngày');
    assert.equal(normalizePaymentTermVi('NET_60'), 'Công nợ 60 ngày');
    assert.equal(normalizePaymentTermVi('PREPAID'), 'Thanh toán trước 100%');
    assert.equal(
      normalizePaymentTermVi('COD'),
      'Thanh toán ngay khi nhận hàng',
    );
    assert.equal(
      normalizePaymentTermVi('UNKNOWN_INTERNAL_CODE'),
      'Theo thỏa thuận hợp đồng',
    );
  });

  it('enforces standalone isolation, zero emojis, PaginationBar + overflow-x-auto w-full, and credentials: omit', () => {
    const viewSource = fs.readFileSync(VIEW_PATH, 'utf8');
    const pageSource = fs.readFileSync(PAGE_PATH, 'utf8');

    assert.ok(pageSource.includes('PublicSupplierPortalView'));
    assert.ok(!viewSource.includes('AdminLedgerWorkspace'));
    assert.ok(!viewSource.includes('adminFetch('));
    assert.ok(viewSource.includes("credentials: 'omit'"));
    assert.ok(viewSource.includes('usePagination('));
    assert.ok(viewSource.includes('<PaginationBar'));
    assert.ok(viewSource.includes('overflow-x-auto w-full'));
    assert.ok(
      viewSource.includes('Liên kết chào mẫu không hợp lệ hoặc đã được thu hồi'),
    );
    assert.ok(
      viewSource.includes('Xưởng chưa gửi đề xuất mẫu mới nào qua cổng này'),
    );
    assert.equal(
      /\p{Extended_Pictographic}/u.test(viewSource),
      false,
      'PublicSupplierPortalView must contain 0 cartoon emojis',
    );
  });
});
