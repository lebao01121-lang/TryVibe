import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';

(globalThis as { React?: unknown }).React = React;

const SPEC_DIR = dirname(fileURLToPath(import.meta.url));
const TABS_DIR = resolve(SPEC_DIR, '..');

function readTabSrc(fileName: string): string {
  return readFileSync(resolve(TABS_DIR, fileName), 'utf8');
}

const LEGACY_ANTIQUE_HEXES = [
  '#FBF7EF',
  '#F4EBDA',
  '#EBCF8F',
  '#1C1410',
  '#B08A4A',
] as const;

const FORBIDDEN_DEMO_DOMAINS = [
  'images.unsplash.com',
  'picsum.photos',
  'placehold.co',
  'via.placeholder.com',
  'pravatar.cc',
] as const;

const FORBIDDEN_LEAKED_SQL_OR_TOKENS = [
  'purchase_orders',
  'goods_receipts',
  'payment_db',
  'sku_valuations',
  'TryVibe Atelier',
  'TRYVIBE ATELIER',
] as const;

describe('Wave 1 Financial Reports Tabs — InboundAnalyticsTab & CashflowLedgerTab (:3001)', async () => {
  const {
    formatInboundPoStatusVi,
    getVietnamTodayIso,
    resolveComboVndAxisScale,
    sanitizeRetailDisplayText,
    scaleDonutVndUnit,
    unwrapFinancialReportPayload,
  } = await import('../InboundAnalyticsTab');
  const {
    CASHFLOW_VOUCHER_CATEGORIES,
    buildValidatedCashflowVoucherPayload,
    formatCashflowKindBadgeVi,
    formatCashflowPaymentMethodVi,
    formatCashflowSourceVi,
  } = await import('../CashflowLedgerTab');
  it('1. translates inbound PO statuses, cashflow methods/sources, Vietnam date, and sanitizes legacy YaMe substrings', () => {
    assert.equal(formatInboundPoStatusVi('COMPLETED', true).label, 'Đã nhập kho');
    assert.equal(
      formatInboundPoStatusVi('NHAP_AI', false).label,
      'Đặt xưởng chờ duyệt',
    );
    assert.equal(
      formatInboundPoStatusVi('PENDING_RECONCILE', false).label,
      'Chờ đối soát thanh toán',
    );

    assert.equal(
      sanitizeRetailDisplayText('YaMe Tech-Knit Partner A'),
      'TryVibe Tech-Knit Partner A',
    );
    assert.equal(
      sanitizeRetailDisplayText('Đen Chuẩn YaMe', ''),
      'Đen Chuẩn',
    );

    assert.equal(
      formatCashflowPaymentMethodVi('VIETQR'),
      'Chuyển khoản VietQR',
    );
    assert.equal(
      formatCashflowPaymentMethodVi('RESERVE_IN_STORE'),
      'Thanh toán tại cửa hàng (O2O)',
    );
    assert.equal(
      formatCashflowSourceVi('ORDER_PAYMENT'),
      'Thu tiền đơn bán hàng',
    );
    assert.equal(
      formatCashflowSourceVi('SUPPLIER_PAYABLE'),
      'Công nợ xưởng chờ chi',
    );
    assert.equal(formatCashflowKindBadgeVi('IN').prefix, '+');
    assert.equal(formatCashflowKindBadgeVi('OUT').prefix, '−');

    const vnIso = getVietnamTodayIso(new Date('2026-12-27T17:30:00.000Z'));
    assert.equal(vnIso, '2026-12-28');

    assert.deepEqual(scaleDonutVndUnit(45_000_000), {
      divisor: 1_000_000,
      unitLabel: 'triệu ₫',
    });
    assert.deepEqual(scaleDonutVndUnit(1_991_700), {
      divisor: 1_000,
      unitLabel: 'nghìn ₫',
    });

    const mScale = resolveComboVndAxisScale(22_400_000);
    assert.equal(mScale.unitLabel, 'triệu ₫');
    assert.equal(mScale.scaleValue(22_400_000), 22.4);
    assert.equal(mScale.scaleValue(20_276_090), 20.3);

    const kScale = resolveComboVndAxisScale(1_991_700);
    assert.equal(kScale.unitLabel, 'nghìn ₫');
    assert.equal(kScale.scaleValue(1_991_700), 1992);
  });

  it('2. unwraps both direct BFF data and nested { status: "ok", data } report envelopes without fake fallback rows', () => {
    const direct = unwrapFinancialReportPayload<{ kpis: { totalPoVnd: number } }>(
      { kpis: { totalPoVnd: 0 } },
      'kpis',
    );
    assert.equal(direct?.kpis.totalPoVnd, 0);

    const nested = unwrapFinancialReportPayload<{ kpis: { totalPoVnd: number } }>(
      { status: 'ok', data: { kpis: { totalPoVnd: 12_500_000 } } },
      'kpis',
    );
    assert.equal(nested?.kpis.totalPoVnd, 12_500_000);
    assert.equal(
      unwrapFinancialReportPayload<{ kpis: unknown }>(null, 'kpis'),
      null,
    );
  });

  it('3. validates Cashflow Voucher creation payload boundaries (amount > 0 <= 50B, required Vietnamese fields, +07:00 timestamp)', () => {
    const zeroAmt = buildValidatedCashflowVoucherPayload({
      direction: 'OUT',
      category: CASHFLOW_VOUCHER_CATEGORIES[0],
      amountRaw: '0',
      paymentMethod: 'VIETQR',
      occurredDate: '2026-12-28',
      referenceCode: '',
      title: 'Chi thuê mặt bằng',
      note: '',
    });
    assert.equal(zeroAmt.ok, false);

    const overCap = buildValidatedCashflowVoucherPayload({
      direction: 'OUT',
      category: CASHFLOW_VOUCHER_CATEGORIES[0],
      amountRaw: '50000000001',
      paymentMethod: 'VIETQR',
      occurredDate: '2026-12-28',
      referenceCode: '',
      title: 'Vượt trần',
      note: '',
    });
    assert.equal(overCap.ok, false);

    const valid = buildValidatedCashflowVoucherPayload({
      direction: 'OUT',
      category: 'Chi phí thuê mặt bằng cửa hàng',
      amountRaw: '15000000',
      paymentMethod: 'BANK_TRANSFER',
      occurredDate: '2026-12-28',
      referenceCode: 'HD-MB-12',
      title: 'Thanh toán tiền thuê mặt bằng tháng 12',
      note: 'Ủy nhiệm chi Vietcombank',
    });
    assert.equal(valid.ok, true);
    if (valid.ok) {
      assert.equal(valid.payload.amountVnd, 15_000_000);
      assert.equal(valid.payload.direction, 'OUT');
      assert.equal(valid.payload.occurredAt, '2026-12-28T12:00:00+07:00');
      assert.equal(valid.payload.referenceCode, 'HD-MB-12');
    }
  });

  it('4. enforces :3001 UI governance on InboundAnalyticsTab.tsx & CashflowLedgerTab.tsx (pagination, drawer closed on mount, zero emojis/SQL/legacy hexes/demo URLs)', () => {
    for (const file of ['InboundAnalyticsTab.tsx', 'CashflowLedgerTab.tsx']) {
      const src = readTabSrc(file);
      const upper = src.toUpperCase();

      for (const hex of LEGACY_ANTIQUE_HEXES) {
        assert.equal(
          upper.includes(hex),
          false,
          `${file} must not contain legacy antique hex ${hex}`,
        );
      }
      for (const domain of FORBIDDEN_DEMO_DOMAINS) {
        assert.equal(
          src.includes(domain),
          false,
          `${file} must not embed external demo domain ${domain}`,
        );
      }
      for (const leaked of FORBIDDEN_LEAKED_SQL_OR_TOKENS) {
        assert.equal(
          src.includes(leaked),
          false,
          `${file} must not leak SQL/legacy token "${leaked}"`,
        );
      }
      assert.doesNotMatch(
        src,
        /Math\.random\s*\(/,
        `${file} must not call Math.random()`,
      );
      assert.doesNotMatch(
        src,
        /\p{Extended_Pictographic}/u,
        `${file} must use monochrome AdminIcons with zero cartoon emojis`,
      );

      assert.ok(src.includes('<PaginationBar'), `${file} must render <PaginationBar`);
      assert.ok(src.includes('usePagination'), `${file} must use usePagination`);
      assert.ok(
        src.includes('LiveComboAreaBarChart'),
        `${file} must render LiveComboAreaBarChart`,
      );
      assert.ok(
        src.includes('LiveDonutBreakdownChart'),
        `${file} must render LiveDonutBreakdownChart`,
      );

      const tableCount = (src.match(/<table\b/g) ?? []).length;
      const overflowCount = (
        src.match(
          /(?:overflow-x-auto[^"'`]*\bw-full\b|\bw-full\b[^"'`]*overflow-x-auto)/g,
        ) ?? []
      ).length;
      assert.ok(
        tableCount >= 1 && overflowCount >= tableCount,
        `${file} must wrap every <table> in overflow-x-auto w-full`,
      );
    }

    const inboundSrc = readTabSrc('InboundAnalyticsTab.tsx');
    assert.ok(inboundSrc.includes('data-testid="inbound-analytics-tab"'));
    assert.ok(inboundSrc.includes('/api/v1/admin/reports/inbound-timeline'));
    assert.ok(inboundSrc.includes('<SkuVisualCell'));
    assert.ok(
      inboundSrc.includes("useState<'COMPLETED' | 'TOTAL_PO'>('TOTAL_PO')"),
    );
    assert.ok(inboundSrc.includes('size={148}'));
    assert.ok(inboundSrc.includes('className="!grid-cols-1"'));

    const cashflowSrc = readTabSrc('CashflowLedgerTab.tsx');
    assert.ok(cashflowSrc.includes('data-testid="cashflow-ledger-tab"'));
    assert.ok(cashflowSrc.includes('size={148}'));
    assert.ok(cashflowSrc.includes('className="!grid-cols-1"'));
    assert.ok(
      cashflowSrc.includes('data-testid="btn-open-cashflow-voucher-drawer"'),
    );
    assert.ok(cashflowSrc.includes('layout="drawer"'));
    assert.ok(
      cashflowSrc.includes('useState<boolean>(false)'),
      'Cashflow voucher drawer MUST stay closed on mount (open === false)',
    );
    assert.ok(cashflowSrc.includes('/api/v1/admin/reports/cashflow-ledger'));
    assert.ok(cashflowSrc.includes('/api/v1/admin/reports/cashflow-vouchers'));
  });
});
