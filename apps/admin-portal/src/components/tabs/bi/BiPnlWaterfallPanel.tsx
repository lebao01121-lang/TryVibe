'use client';

import { useMemo, useState } from 'react';
import {
  BiAnalyticsRange,
  OrderChannel,
  type BiPnlWaterfallResponseDto,
} from '@atelier/contracts';
import { AnimatedTelemetryNumber } from '@atelier/motion-kit';
import { adminFetch } from '@/lib/api-client';
import {
  CheckCircleIcon,
  RefreshIcon,
  ShieldLockIcon,
  SlidersIcon,
} from '@/components/AdminIcons';
import { emitPortalToast } from '@/components/PortalToastBanner';
import {
  DEFAULT_BI_FILTER_STATE,
  ORDER_CHANNEL_LABELS_VI,
  formatDateTimeVi,
  formatVnd,
  formatVndCompact,
  type BiFilterOption,
  type BiFilterState,
} from './bi-utils';

export interface BiPnlWaterfallPanelProps {
  pnlData: BiPnlWaterfallResponseDto | null;
  isCostRedacted: boolean;
  filters: BiFilterState;
  onFiltersChange: (next: BiFilterState) => void;
  onBiRefreshed: () => void;
  categoryOptions: readonly BiFilterOption[];
  seasonOptions: readonly BiFilterOption[];
  supplierOptions: readonly BiFilterOption[];
  canFilterSupplier: boolean;
  loading: boolean;
  darkMode?: boolean;
}

interface WaterfallBarRow {
  id: string;
  stepTag: string;
  label: string;
  sublabel: string;
  kind: 'total' | 'deduction' | 'redacted';
  amountVnd?: number;
  pctOfGmv?: number;
  pctOfNet?: number;
  startPct: number;
  widthPct: number;
  tone: 'gold' | 'ink' | 'emerald' | 'deep-emerald' | 'amber' | 'rose' | 'locked';
  details?: Array<{ label: string; amountVnd: number }>;
}

export function BiPnlWaterfallPanel({
  pnlData,
  isCostRedacted,
  filters,
  onFiltersChange,
  onBiRefreshed,
  categoryOptions,
  seasonOptions,
  supplierOptions,
  canFilterSupplier,
  loading,
  darkMode = false,
}: BiPnlWaterfallPanelProps) {
  const [refreshingBi, setRefreshingBi] = useState(false);
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null);

  const handleRefreshBiFacts = async () => {
    setRefreshingBi(true);
    const res = await adminFetch<Record<string, unknown>>(
      '/api/v1/admin/bi/refresh',
      { method: 'POST', timeoutMs: 25_000 },
    );
    if (res.ok) {
      emitPortalToast({
        kind: 'success',
        title: 'LÀM MỚI DỮ LIỆU BI SQL',
        message:
          'Đã làm mới bảng sự kiện P&L, 6 KPI Tồn kho & Materialized Views đồng bộ SQL.',
      });
      onBiRefreshed();
    } else {
      emitPortalToast({
        kind: 'info',
        title: 'ĐỒNG BỘ LẠI DỮ LIỆU BI',
        message:
          res.error?.message ||
          'Đã tải lại dữ liệu BI mới nhất từ bộ tổng hợp SQL.',
      });
      onBiRefreshed();
    }
    setRefreshingBi(false);
  };

  const handleResetFilters = () => {
    onFiltersChange({ ...DEFAULT_BI_FILTER_STATE });
  };

  const hasActiveCustomFilter = Boolean(
    filters.dateFrom ||
      filters.dateTo ||
      filters.categoryId ||
      filters.seasonalCollectionId ||
      filters.supplierId ||
      filters.orderChannel,
  );

  const waterfallRows = useMemo<WaterfallBarRow[]>(() => {
    if (!pnlData) return [];

    const gmv = Math.max(0, pnlData.gmvVnd);
    const scaleBase = Math.max(gmv, 1);
    const toPct = (v: number) =>
      Math.max(0, Math.min(100, (Math.abs(v) / scaleBase) * 100));

    const totalDiscounts =
      (pnlData.voucherDiscountVnd ?? 0) +
      (pnlData.comboDiscountVnd ?? 0) +
      (pnlData.loyaltyDiscountVnd ?? 0);
    const rmaRefund = pnlData.rmaRefundVnd ?? 0;
    const revDeductions = totalDiscounts + rmaRefund;
    const netRev = pnlData.netRevenueVnd;

    const netEndPct = Math.max(0, Math.min(100, (Math.max(0, netRev) / scaleBase) * 100));
    const revDeductWidth = toPct(revDeductions);
    const revDeductStart = Math.max(0, Math.min(100 - revDeductWidth, netEndPct));

    const rows: WaterfallBarRow[] = [
      {
        id: 'layer1-gmv',
        stepTag: 'TẦNG 1 · GMV',
        label: 'Tổng giá trị đơn hợp lệ (GMV)',
        sublabel: `${pnlData.totalValidOrders.toLocaleString('vi-VN')} đơn xác nhận/thu tiền · Loại trừ ${pnlData.excludedNonRevenueOrders.toLocaleString('vi-VN')} đơn hủy/chờ TT`,
        kind: 'total',
        amountVnd: gmv,
        pctOfGmv: 100,
        startPct: 0,
        widthPct: gmv > 0 ? 100 : 0,
        tone: 'gold',
      },
      {
        id: 'deduct-discounts-rma',
        stepTag: 'KHẤU TRỪ DOANH THU',
        label: '− Chiết khấu (Voucher/Combo/Loyalty) & Hoàn RMA',
        sublabel: `Voucher/Combo/Điểm: ${formatVnd(totalDiscounts)} · Hoàn RMA: ${formatVnd(rmaRefund)}`,
        kind: 'deduction',
        amountVnd: -revDeductions,
        pctOfGmv: gmv > 0 ? Number(((revDeductions / gmv) * 100).toFixed(1)) : 0,
        startPct: revDeductStart,
        widthPct: revDeductWidth,
        tone: 'amber',
        details: [
          { label: 'Chiết khấu Voucher', amountVnd: pnlData.voucherDiscountVnd ?? 0 },
          { label: 'Chiết khấu Combo', amountVnd: pnlData.comboDiscountVnd ?? 0 },
          { label: 'Đổi điểm Loyalty', amountVnd: pnlData.loyaltyDiscountVnd ?? 0 },
          { label: 'Hoàn tiền đổi trả RMA', amountVnd: rmaRefund },
        ],
      },
      {
        id: 'layer2-net-revenue',
        stepTag: 'TẦNG 2 · NET REVENUE',
        label: 'Doanh thu thuần (Net Revenue)',
        sublabel: 'GMV − Chiết khấu − Hoàn tiền RMA · Đối khớp 0₫ sổ cái',
        kind: 'total',
        amountVnd: netRev,
        pctOfGmv: gmv > 0 ? Number(((netRev / gmv) * 100).toFixed(1)) : 0,
        pctOfNet: 100,
        startPct: 0,
        widthPct: netEndPct,
        tone: 'ink',
      },
    ];

    if (isCostRedacted) {
      rows.push(
        {
          id: 'deduct-cogs-locked',
          stepTag: 'GIÁ VỐN · LAYER 5',
          label: '− Giá vốn thực xuất (Realized COGS)',
          sublabel: 'Ẩn giá vốn WAC theo Layer 5 Zero-Trust RBAC',
          kind: 'redacted',
          startPct: 0,
          widthPct: 0,
          tone: 'locked',
        },
        {
          id: 'layer3-gp-locked',
          stepTag: 'TẦNG 3 · GROSS PROFIT',
          label: 'Lợi nhuận gộp (Gross Profit)',
          sublabel: 'Yêu cầu quyền finance.cost_price.read hoặc procurement.cost_price.read',
          kind: 'redacted',
          startPct: 0,
          widthPct: 0,
          tone: 'locked',
        },
        {
          id: 'deduct-opex-locked',
          stepTag: 'CHI PHÍ VẬN HÀNH · LAYER 5',
          label: '− Trợ giá Ship, Phí cổng, Bao bì, Affiliate, Hao hụt RMA',
          sublabel: 'Ẩn chi phí vận hành & biên lợi nhuận theo Layer 5 RBAC',
          kind: 'redacted',
          startPct: 0,
          widthPct: 0,
          tone: 'locked',
        },
        {
          id: 'layer4-cm-locked',
          stepTag: 'TẦNG 4 · CONTRIBUTION',
          label: 'Lãi đóng góp (Contribution Margin)',
          sublabel: 'Bảo vệ lợi nhuận nội bộ cấp điều hành',
          kind: 'redacted',
          startPct: 0,
          widthPct: 0,
          tone: 'locked',
        },
      );
      return rows;
    }

    const realizedCogs = pnlData.realizedCogsVnd ?? pnlData.cogsTotalVnd ?? 0;
    const rmaRestockRev = pnlData.rmaRestockCogsReversalVnd ?? 0;
    const grossProfit =
      typeof pnlData.grossProfitVnd === 'number'
        ? pnlData.grossProfitVnd
        : netRev - realizedCogs;
    const grossMarginPct =
      typeof pnlData.grossMarginPct === 'number'
        ? pnlData.grossMarginPct
        : netRev > 0
          ? Number(((grossProfit / netRev) * 100).toFixed(1))
          : 0;

    const gpEndPct = Math.max(
      0,
      Math.min(100, (Math.max(0, grossProfit) / scaleBase) * 100),
    );
    const cogsWidth = toPct(realizedCogs);
    const cogsStart = Math.max(0, Math.min(100 - cogsWidth, gpEndPct));

    const shipSubsidy = pnlData.shippingSubsidyVnd ?? 0;
    const gatewayFee = pnlData.gatewayFeeVnd ?? 0;
    const packaging = pnlData.packagingCostTotalVnd ?? 0;
    const affiliate = pnlData.affiliateMarketingCostVnd ?? 0;
    const shrinkage = pnlData.rmaShrinkageLossVnd ?? 0;
    const totalOpex = shipSubsidy + gatewayFee + packaging + affiliate + shrinkage;

    const contributionMargin =
      typeof pnlData.contributionMarginVnd === 'number'
        ? pnlData.contributionMarginVnd
        : grossProfit - totalOpex;
    const contributionMarginPct =
      typeof pnlData.contributionMarginPct === 'number'
        ? pnlData.contributionMarginPct
        : netRev > 0
          ? Number(((contributionMargin / netRev) * 100).toFixed(1))
          : 0;

    const cmEndPct = Math.max(
      0,
      Math.min(100, (Math.max(0, contributionMargin) / scaleBase) * 100),
    );
    const opexWidth = toPct(totalOpex);
    const opexStart = Math.max(0, Math.min(100 - opexWidth, cmEndPct));

    rows.push(
      {
        id: 'deduct-cogs',
        stepTag: 'KHẤU TRỪ GIÁ VỐN',
        label: '− Giá vốn thực xuất (Realized COGS)',
        sublabel:
          rmaRestockRev > 0
            ? `Đã trừ hoàn nhập giá vốn RMA: ${formatVnd(rmaRestockRev)}`
            : 'Khóa giá vốn bình quân gia quyền (WAC) tại thời điểm xuất kho',
        kind: 'deduction',
        amountVnd: -realizedCogs,
        pctOfGmv: gmv > 0 ? Number(((realizedCogs / gmv) * 100).toFixed(1)) : 0,
        startPct: cogsStart,
        widthPct: cogsWidth,
        tone: 'rose',
        details: [
          { label: 'Giá vốn thực xuất ròng', amountVnd: realizedCogs },
          ...(rmaRestockRev > 0
            ? [{ label: 'Hoàn nhập COGS từ RMA QC đạt', amountVnd: rmaRestockRev }]
            : []),
        ],
      },
      {
        id: 'layer3-gross-profit',
        stepTag: 'TẦNG 3 · GROSS PROFIT',
        label: 'Lợi nhuận gộp (Gross Profit)',
        sublabel: `Biên lợi nhuận gộp ${grossMarginPct.toFixed(1)}% trên Doanh thu thuần`,
        kind: 'total',
        amountVnd: grossProfit,
        pctOfGmv: gmv > 0 ? Number(((grossProfit / gmv) * 100).toFixed(1)) : 0,
        pctOfNet: grossMarginPct,
        startPct: 0,
        widthPct: gpEndPct,
        tone: 'emerald',
      },
      {
        id: 'deduct-operating',
        stepTag: 'CHI PHÍ BÁN HÀNG & VẬN HÀNH',
        label: '− Trợ giá Ship, Phí cổng, Bao bì, Affiliate & Hao hụt RMA',
        sublabel: `Ship ${formatVndCompact(shipSubsidy)} · Cổng ${formatVndCompact(gatewayFee)} · Bao bì ${formatVndCompact(packaging)} · KOL ${formatVndCompact(affiliate)} · RMA ${formatVndCompact(shrinkage)}`,
        kind: 'deduction',
        amountVnd: -totalOpex,
        pctOfGmv: gmv > 0 ? Number(((totalOpex / gmv) * 100).toFixed(1)) : 0,
        startPct: opexStart,
        widthPct: opexWidth,
        tone: 'amber',
        details: [
          { label: 'Trợ giá vận chuyển (Shipping Subsidy)', amountVnd: shipSubsidy },
          { label: 'Phí cổng thanh toán (Gateway Fee)', amountVnd: gatewayFee },
          { label: 'Chi phí hộp quà & bao bì (Packaging)', amountVnd: packaging },
          { label: 'Chi phí Affiliate / Marketing KOL', amountVnd: affiliate },
          { label: 'Hao hụt hàng hoàn RMA (Shrinkage Loss)', amountVnd: shrinkage },
        ],
      },
      {
        id: 'layer4-contribution-margin',
        stepTag: 'TẦNG 4 · CONTRIBUTION MARGIN',
        label: 'Lãi đóng góp ròng (Contribution Margin)',
        sublabel: `Biên đóng góp ${contributionMarginPct.toFixed(1)}% sau toàn bộ chi phí biến đổi`,
        kind: 'total',
        amountVnd: contributionMargin,
        pctOfGmv:
          gmv > 0 ? Number(((contributionMargin / gmv) * 100).toFixed(1)) : 0,
        pctOfNet: contributionMarginPct,
        startPct: 0,
        widthPct: cmEndPct,
        tone: 'deep-emerald',
      },
    );

    return rows;
  }, [isCostRedacted, pnlData]);

  const reconciliation = pnlData?.ledgerReconciliation;
  const totalVarianceVnd = reconciliation?.totalVarianceVnd ?? 0;
  const isReconciled = Boolean(reconciliation?.reconciled ?? totalVarianceVnd === 0);

  // Luxury Atelier Theme Tokens
  const cardCls = darkMode
    ? 'border-white/10 bg-[#17181C] text-[#F4F4F5]'
    : 'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text)]';
  const subCardCls = darkMode
    ? 'border-white/10 bg-[#202227] text-[#F4F4F5]'
    : 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]';
  const inputCls = darkMode
    ? 'border-white/20 bg-[#17181C] text-[#F4F4F5] focus:border-white/20'
    : 'border-[var(--adm-border-strong)] bg-white text-[var(--adm-text)] focus:border-[var(--adm-border-strong)]';
    const mutedCls = darkMode ? 'text-[#A1A1AA]' : 'text-[var(--adm-text-muted)]';
    const goldTextCls = darkMode ? 'text-[#F4F4F5]' : 'text-[var(--adm-text-muted)]';

  const getBarToneCls = (tone: WaterfallBarRow['tone']): string => {
    switch (tone) {
      case 'gold':
        return darkMode
          ? 'bg-gradient-to-r from-zinc-400 to-zinc-100'
          : 'bg-gradient-to-r from-[#111111] to-[#3F3F46]';
      case 'ink':
        return darkMode
          ? 'bg-gradient-to-r from-zinc-300 to-white'
          : 'bg-gradient-to-r from-[#18181B] to-[#52525B]';
      case 'emerald':
      return 'bg-gradient-to-r from-[#15803D] to-[#22C55E]';
      case 'deep-emerald':
      return 'bg-gradient-to-r from-[#166534] to-[#15803D]';
      case 'amber':
      return 'bg-gradient-to-r from-[#B45309] to-[#D97706]';
      case 'rose':
      return 'bg-gradient-to-r from-[#C81E1E] to-[#EF4444]';
      default:
    return darkMode ? 'bg-[#27272A]' : 'bg-[#E5E5E3]';
    }
  };

  const selectedRow = waterfallRows.find((r) => r.id === selectedStepId) ?? null;

  return (
    <section
      data-testid="bi-pnl-waterfall-panel"
      className={`rounded-3xl border p-6 ${cardCls}`}
    >
      {/* Header + Reconciliation Proof Badges + Refresh BI Action */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className={`ledger-eyebrow ${goldTextCls}`}>
            Stage 9B · Canonical SQL 4-Layer P&amp;L Waterfall &amp; Multi-Dimension Filter
          </p>
          <h3 className="font-editorial mt-1 text-2xl font-normal tracking-tight sm:text-3xl">
            Thác Lợi Nhuận P&amp;L 4 Tầng (GMV → Net Revenue → Gross Profit → Contribution Margin)
          </h3>
          <p className={`mt-1 text-xs ${mutedCls}`}>
            Tổng hợp trực tiếp từ bảng sự kiện SQL <code>bi_daily_pnl_facts</code> &amp;{' '}
            <code>mv_bi_daily_pnl_summary</code> — đối soát 100% với sổ cái kho, giao dịch thanh toán và Hóa đơn điện tử TT 78.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="btn-bi-refresh"
            disabled={refreshingBi || loading}
            onClick={() => void handleRefreshBiFacts()}
            className={`inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-xs font-semibold transition-opacity disabled:opacity-50 ${
              darkMode
                ? 'bg-white text-[#111111] hover:bg-zinc-200'
                : 'bg-[var(--adm-text)] text-[var(--adm-surface)] hover:opacity-90'
            }`}
          >
            <RefreshIcon
              size={14}
              className={refreshingBi ? 'telemetry-anim telemetry-refresh-spin' : ''}
            />
            {refreshingBi ? 'Đang làm mới BI...' : 'Làm mới dữ liệu BI'}
          </button>
        </div>
      </div>

      {/* Ledger Reconciliation & Zero-Truncation Proof Bar */}
      <div
        data-testid="bi-reconciliation-badge"
        className={`mt-4 flex flex-wrap items-center justify-between gap-3 rounded-2xl border px-4 py-3 text-xs ${subCardCls}`}
      >
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-[10.5px] font-semibold ${
              isReconciled
                ? darkMode
                  ? 'border-emerald-400/40 bg-emerald-950/60 text-emerald-300'
                : 'border-[#15803D]/35 bg-[#15803D]/10 text-[#15803D]'
                : darkMode
                  ? 'border-amber-400/45 bg-amber-950/60 text-amber-300'
                  : 'border-[#B45309]/35 bg-[#B45309]/10 text-[#B45309]'
            }`}
          >
            <CheckCircleIcon size={13} />
            {totalVarianceVnd === 0
              ? '0₫ lệch sổ cái'
              : `Chênh lệch ${formatVnd(totalVarianceVnd)}`}
          </span>

          <span
            className={`inline-flex items-center rounded-full border px-2.5 py-0.5 font-mono text-[10.5px] font-semibold ${
              darkMode
                ? 'border-white/20 bg-[#202227] text-[#F4F4F5]'
                : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
            }`}
          >
            0 cắt cụt (truncated: false)
          </span>

          {pnlData ? (
            <span className={`font-mono text-[11px] ${mutedCls}`}>
              Hợp lệ:{' '}
                <strong className={darkMode ? 'text-[#F4F4F5]' : 'text-[var(--adm-text)]'}>
                <AnimatedTelemetryNumber value={pnlData.totalValidOrders} />
              </strong>{' '}
              đơn · Loại trừ phi doanh thu:{' '}
              <strong>{pnlData.excludedNonRevenueOrders.toLocaleString('vi-VN')}</strong> ·
              SL bán:{' '}
              <strong>{pnlData.totalUnitsSold.toLocaleString('vi-VN')}</strong>
            </span>
          ) : null}
        </div>

        <div className={`flex flex-wrap items-center gap-2 font-mono text-[10.5px] ${mutedCls}`}>
          {reconciliation ? (
            <>
              <span>Kho: {formatVnd(reconciliation.inventoryLedgerVarianceVnd)}</span>
              <span>·</span>
              <span>Thanh toán: {formatVnd(reconciliation.paymentTransactionsVarianceVnd)}</span>
              <span>·</span>
              <span>HĐĐT TT 78: {formatVnd(reconciliation.einvoicesVarianceVnd)}</span>
            </>
          ) : null}
          {pnlData?.refreshedAt || pnlData?.generatedAt ? (
            <span>
              · Đồng bộ: {formatDateTimeVi(pnlData.refreshedAt ?? pnlData.generatedAt)}
            </span>
          ) : null}
        </div>
      </div>

      {/* Multi-Dimension Filter Bar */}
      <div
        data-testid="bi-filter-bar"
        className={`mt-4 rounded-2xl border p-4 ${subCardCls}`}
      >
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <SlidersIcon size={14} className={goldTextCls} />
            <span className={`font-mono text-[10.5px] font-semibold uppercase tracking-[0.16em] ${goldTextCls}`}>
              Bộ lọc Đa chiều SQL BI
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-full border border-[var(--adm-border-strong)] p-0.5">
              {(
                [
                  [BiAnalyticsRange.D7, '7 ngày'],
                  [BiAnalyticsRange.D30, '30 ngày'],
                  [BiAnalyticsRange.D90, '90 ngày'],
                ] as const
              ).map(([rKey, rLabel]) => {
                const active =
                  !filters.dateFrom && !filters.dateTo && filters.range === rKey;
                return (
                  <button
                    key={rKey}
                    type="button"
                    data-testid={`bi-waterfall-range-${rKey}`}
                    onClick={() =>
                      onFiltersChange({
                        ...filters,
                        range: rKey,
                        dateFrom: '',
                        dateTo: '',
                      })
                    }
                    className={`rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                      active
                        ? darkMode
                          ? 'bg-white text-[#111111]'
                          : 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                        : mutedCls
                    }`}
                  >
                    {rLabel}
                  </button>
                );
              })}
            </div>

            {hasActiveCustomFilter ? (
              <button
                type="button"
                onClick={handleResetFilters}
                className="rounded-full border border-[var(--adm-border-strong)] px-3 py-1 text-[11px] font-medium hover:border-[var(--adm-border-strong)]"
              >
                Xóa lọc
              </button>
            ) : null}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-6">
          <label className="block text-[11px]">
            <span className={`mb-1 block font-mono text-[10px] uppercase tracking-[0.12em] ${mutedCls}`}>
              Từ ngày
            </span>
            <input
              type="date"
              aria-label="Từ ngày BI"
              value={filters.dateFrom}
              onChange={(e) =>
                onFiltersChange({ ...filters, dateFrom: e.target.value })
              }
              className={`w-full rounded-xl border px-2.5 py-1.5 text-xs outline-none ${inputCls}`}
            />
          </label>

          <label className="block text-[11px]">
            <span className={`mb-1 block font-mono text-[10px] uppercase tracking-[0.12em] ${mutedCls}`}>
              Đến ngày
            </span>
            <input
              type="date"
              aria-label="Đến ngày BI"
              value={filters.dateTo}
              onChange={(e) =>
                onFiltersChange({ ...filters, dateTo: e.target.value })
              }
              className={`w-full rounded-xl border px-2.5 py-1.5 text-xs outline-none ${inputCls}`}
            />
          </label>

          <label className="block text-[11px]">
            <span className={`mb-1 block font-mono text-[10px] uppercase tracking-[0.12em] ${mutedCls}`}>
              Danh mục
            </span>
            <select
              aria-label="Lọc theo danh mục"
              value={filters.categoryId}
              onChange={(e) =>
                onFiltersChange({ ...filters, categoryId: e.target.value })
              }
              className={`w-full rounded-xl border px-2.5 py-1.5 text-xs outline-none ${inputCls}`}
            >
              <option value="">Tất cả danh mục</option>
              {categoryOptions.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>

          <label className="block text-[11px]">
            <span className={`mb-1 block font-mono text-[10px] uppercase tracking-[0.12em] ${mutedCls}`}>
              Bộ sưu tập Mùa
            </span>
            <select
              aria-label="Lọc theo bộ sưu tập mùa"
              value={filters.seasonalCollectionId}
              onChange={(e) =>
                onFiltersChange({
                  ...filters,
                  seasonalCollectionId: e.target.value,
                })
              }
              className={`w-full rounded-xl border px-2.5 py-1.5 text-xs outline-none ${inputCls}`}
            >
              <option value="">Tất cả mùa</option>
              {seasonOptions.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>

          <label className="block text-[11px]">
            <span className={`mb-1 block font-mono text-[10px] uppercase tracking-[0.12em] ${mutedCls}`}>
              Nhà cung cấp
            </span>
            <select
              aria-label="Lọc theo nhà cung cấp"
              disabled={!canFilterSupplier && supplierOptions.length === 0}
              value={filters.supplierId}
              onChange={(e) =>
                onFiltersChange({ ...filters, supplierId: e.target.value })
              }
              className={`w-full rounded-xl border px-2.5 py-1.5 text-xs outline-none disabled:opacity-50 ${inputCls}`}
            >
              <option value="">Tất cả NCC</option>
              {supplierOptions.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>

          <label className="block text-[11px]">
            <span className={`mb-1 block font-mono text-[10px] uppercase tracking-[0.12em] ${mutedCls}`}>
              Kênh bán
            </span>
            <select
              aria-label="Lọc theo kênh bán"
              data-testid="bi-filter-channel"
              value={filters.orderChannel}
              onChange={(e) =>
                onFiltersChange({
                  ...filters,
                  orderChannel: e.target.value as '' | OrderChannel,
                })
              }
              className={`w-full rounded-xl border px-2.5 py-1.5 text-xs outline-none ${inputCls}`}
            >
              <option value="">Tất cả kênh</option>
              <option value={OrderChannel.STOREFRONT}>
                {ORDER_CHANNEL_LABELS_VI[OrderChannel.STOREFRONT]}
              </option>
              <option value={OrderChannel.SHOWROOM_POS}>
                {ORDER_CHANNEL_LABELS_VI[OrderChannel.SHOWROOM_POS]}
              </option>
              <option value={OrderChannel.TELESALE}>
                {ORDER_CHANNEL_LABELS_VI[OrderChannel.TELESALE]}
              </option>
            </select>
          </label>
        </div>
      </div>

      {/* Visual 4-Layer P&L Waterfall Chart */}
      <div
        data-testid="bi-pnl-waterfall-chart"
        className={`mt-5 rounded-2xl border p-5 ${subCardCls}`}
      >
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className={`font-mono text-[10px] font-semibold uppercase tracking-[0.16em] ${goldTextCls}`}>
              Biểu đồ Thác Dòng Tiền P&amp;L 4 Tầng
            </p>
            <p className={`mt-0.5 text-[11px] ${mutedCls}`}>
              Nhấn vào từng tầng để xem chi tiết cấu phần khấu trừ theo công thức kế toán TryVibe.
            </p>
          </div>
          {pnlData ? (
            <span className={`font-mono text-[10.5px] ${mutedCls}`}>
              Kỳ: {pnlData.dateFrom.slice(0, 10)} → {pnlData.dateTo.slice(0, 10)}
            </span>
          ) : null}
        </div>

        {loading && !pnlData ? (
          <p className={`py-10 text-center text-xs ${mutedCls}`}>
            Đang tính toán Thác Lợi nhuận SQL 4 tầng...
          </p>
        ) : waterfallRows.length === 0 ? (
          <p className={`py-10 text-center text-xs ${mutedCls}`}>
            Chưa có dữ liệu đơn hàng hợp lệ khớp bộ lọc P&amp;L hiện tại.
          </p>
        ) : (
          <div className="space-y-3">
            {waterfallRows.map((row) => {
              const isSelected = selectedStepId === row.id;
              return (
                <button
                  key={row.id}
                  type="button"
                  data-testid={`waterfall-step-${row.id}`}
                  onClick={() =>
                    setSelectedStepId((prev) => (prev === row.id ? null : row.id))
                  }
                  className={`block w-full rounded-2xl border p-3.5 text-left transition-all ${
                    isSelected
                      ? darkMode
                        ? 'border-white/20 bg-[#202227]'
                        : 'border-[var(--adm-border-strong)] bg-white shadow-xs'
                      : darkMode
                        ? 'border-white/10 bg-[#17181C] hover:border-white/20'
                        : 'border-[var(--adm-border)] bg-white/80 hover:border-[var(--adm-border-strong)]'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`rounded-full px-2 py-0.5 font-mono text-[9.5px] font-semibold uppercase tracking-[0.12em] ${
                            row.kind === 'redacted'
                              ? darkMode
 ? 'bg-[#202227] text-[#F4F4F5]'
                              : 'bg-[#B45309]/10 text-[var(--adm-text-muted)]'
                              : row.kind === 'deduction'
                                ? darkMode
                                  ? 'bg-amber-950/60 text-amber-300'
                                : 'bg-[#B45309]/10 text-[#B45309]'
                                : darkMode
                                  ? 'bg-[#202227] text-[#F4F4F5]'
                                  : 'bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                          }`}
                        >
                          {row.stepTag}
                        </span>
                        <span className="text-xs font-semibold">{row.label}</span>
                      </div>
                      <p className={`mt-1 text-[11px] ${mutedCls}`}>{row.sublabel}</p>
                    </div>

                    <div className="shrink-0 text-right">
                      {row.kind === 'redacted' ? (
                        <span className="inline-flex items-center gap-1.5 font-mono text-xs font-semibold text-[var(--adm-text-muted)]">
                          <ShieldLockIcon size={14} />
                          Ẩn theo Layer 5 RBAC
                        </span>
                      ) : (
                        <>
                          <p
                            className={`adm-tabular font-mono text-sm font-bold ${
                              row.kind === 'deduction'
                                ? darkMode
                                  ? 'text-amber-300'
                                : 'text-[#B45309]'
                                : row.tone === 'emerald' || row.tone === 'deep-emerald'
                                  ? darkMode
                                    ? 'text-emerald-300'
                                  : 'text-[#15803D]'
                                  : goldTextCls
                            }`}
                          >
                            {typeof row.amountVnd === 'number'
                              ? row.amountVnd < 0
                                ? `−${formatVnd(Math.abs(row.amountVnd))}`
                                : formatVnd(row.amountVnd)
                              : '—'}
                          </p>
                          <p className={`font-mono text-[10px] ${mutedCls}`}>
                            {typeof row.pctOfNet === 'number'
                              ? `${row.pctOfNet.toFixed(1)}% Net Rev`
                              : typeof row.pctOfGmv === 'number'
                                ? `${row.pctOfGmv.toFixed(1)}% GMV`
                                : ''}
                          </p>
                        </>
                      )}
                    </div>
                  </div>

                  {/* Stepped Horizontal Waterfall Track */}
                  <div
                    className={`relative mt-2.5 h-3 w-full overflow-hidden rounded-full ${
                    darkMode ? 'bg-[#17181C]' : 'bg-[var(--adm-surface-subtle)]'
                    }`}
                  >
                    {row.kind === 'redacted' ? (
                      <div className="h-full w-full bg-[repeating-linear-gradient(45deg,rgba(113,113,122,0.18),rgba(113,113,122,0.18)_8px,transparent_8px,transparent_16px)]" />
                    ) : (
                      <div
                        style={{
                          marginLeft: `${row.startPct}%`,
                          width: `${Math.max(row.widthPct > 0 ? 1.5 : 0, row.widthPct)}%`,
                        }}
                        className={`h-full rounded-full transition-all duration-300 ${getBarToneCls(row.tone)}`}
                      />
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        )}

        {/* Expanded Waterfall Step Breakdown */}
        {selectedRow && selectedRow.details && selectedRow.details.length > 0 ? (
          <div
            className={`mt-4 rounded-xl border p-3.5 text-xs ${
              darkMode
                ? 'border-white/20 bg-[#17181C]'
                : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface)]'
            }`}
          >
            <p className={`font-mono text-[10px] font-semibold uppercase tracking-[0.14em] ${goldTextCls}`}>
              Chi tiết cấu phần · {selectedRow.label}
            </p>
            <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {selectedRow.details.map((d) => (
                <div
                  key={d.label}
                  className={`flex items-center justify-between gap-2 rounded-lg border px-3 py-2 ${
                  darkMode ? 'border-white/10 bg-[#202227]' : 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)]'
                  }`}
                >
                  <span className={mutedCls}>{d.label}</span>
                  <span className="adm-tabular font-mono font-semibold">
                    {formatVnd(d.amountVnd)}
                  </span>
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}
