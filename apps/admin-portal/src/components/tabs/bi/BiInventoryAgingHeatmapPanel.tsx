'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BiAgingColumnKey,
  BiStrBandKey,
  type BiInventoryHealthResponseDto,
  type BiSkuInventoryHealthItemDto,
  type BiStrAgingHeatmapCell,
} from '@atelier/contracts';
import {
  AnimatedTelemetryNumber,
  LiveStreamProgressBar,
} from '@atelier/motion-kit';
import { adminFetch, buildQueryString } from '@/lib/api-client';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import {
  AlertTriangleIcon,
  BotIcon,
  SearchIcon,
  ShieldLockIcon,
  SparklesIcon,
} from '@/components/AdminIcons';
import { emitPortalToast } from '@/components/PortalToastBanner';
import {
  AGING_COLUMN_META,
  STR_BAND_META,
  formatVnd,
  formatVndCompact,
  getGmroiBandBadgeMeta,
  rangeToPeriodDays,
  type BiFilterState,
} from './bi-utils';

export interface BiInventoryAgingHeatmapPanelProps {
  filters: BiFilterState;
  isCostRedacted: boolean;
  refreshNonce: number;
  onOpenCopilotWithPrompt?: (prompt: string) => void;
  darkMode?: boolean;
}

type SkuQuickFilter = 'ALL' | 'BELOW_ROP' | 'DEAD_STOCK' | 'CAPITAL_PRIORITY';

function classifyItemStrBand(strPct: number): BiStrBandKey {
  if (strPct > 70) return BiStrBandKey.HIGH_GT_70;
  if (strPct >= 30) return BiStrBandKey.MID_30_70;
  return BiStrBandKey.LOW_LT_30;
}

function classifyItemDominantAging(
  item: BiSkuInventoryHealthItemDto,
): BiAgingColumnKey {
  if (item.agingQty.days90Plus > 0) return BiAgingColumnKey.D90_PLUS;
  if (item.agingQty.days61To90 > 0) return BiAgingColumnKey.D61_90;
  if (item.agingQty.days31To60 > 0) return BiAgingColumnKey.D31_60;
  return BiAgingColumnKey.D0_30;
}

export function BiInventoryAgingHeatmapPanel({
  filters,
  isCostRedacted,
  refreshNonce,
  onOpenCopilotWithPrompt,
  darkMode = false,
}: BiInventoryAgingHeatmapPanelProps) {
  const [healthData, setHealthData] =
    useState<BiInventoryHealthResponseDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Interactive drill-down filters
  const [selectedCell, setSelectedCell] = useState<{
    strBand: BiStrBandKey;
    agingColumn: BiAgingColumnKey;
  } | null>(null);
  const [quickFilter, setQuickFilter] = useState<SkuQuickFilter>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedSkuId, setExpandedSkuId] = useState<string | null>(null);

  const loadInventoryHealth = useCallback(async () => {
    setLoading(true);
    setErrorMessage(null);
    const qs = buildQueryString({
      periodDays: rangeToPeriodDays(filters.range),
      categoryId: filters.categoryId || undefined,
      seasonalCollectionId: filters.seasonalCollectionId || undefined,
      supplierId: filters.supplierId || undefined,
      warehouseCode: filters.warehouseCode || undefined,
    });
    const res = await adminFetch<BiInventoryHealthResponseDto>(
      `/api/v1/admin/bi/inventory-health${qs}`,
      { timeoutMs: 15_000 },
    );
    if (res.ok && res.data) {
      setHealthData(res.data);
    } else {
      setErrorMessage(
        res.error?.message ||
          'Chưa thể tải 6 KPI Tồn kho & Ma trận STR × Aging từ BFF (/api/v1/admin/bi/inventory-health).',
      );
    }
    setLoading(false);
  }, [
    filters.range,
    filters.categoryId,
    filters.seasonalCollectionId,
    filters.supplierId,
    filters.warehouseCode,
  ]);

  useEffect(() => {
    void loadInventoryHealth();
  }, [loadInventoryHealth, refreshNonce]);

  const effectiveCostRedacted =
    isCostRedacted || Boolean(healthData?.costDataRedacted);

  // Lookup map for 4x3 Heatmap cells
  const heatmapLookup = useMemo(() => {
    const map = new Map<string, BiStrAgingHeatmapCell>();
    for (const cell of healthData?.heatmap ?? []) {
      map.set(`${cell.strBand}:${cell.agingColumn}`, cell);
    }
    return map;
  }, [healthData?.heatmap]);

  const maxCellSkuCount = useMemo(() => {
    let maxVal = 1;
    for (const cell of healthData?.heatmap ?? []) {
      if (cell.skuCount > maxVal) maxVal = cell.skuCount;
    }
    return maxVal;
  }, [healthData?.heatmap]);

  const filteredItems = useMemo(() => {
    const raw = healthData?.items ?? [];
    const q = searchQuery.trim().toLowerCase();

    const activeCell = selectedCell
      ? heatmapLookup.get(`${selectedCell.strBand}:${selectedCell.agingColumn}`)
      : null;
    const cellSkuIdSet =
      activeCell && activeCell.skuIds.length > 0
        ? new Set(activeCell.skuIds)
        : null;

    return raw.filter((item) => {
      if (selectedCell) {
        if (cellSkuIdSet) {
          if (!cellSkuIdSet.has(item.skuId)) return false;
        } else {
          if (classifyItemStrBand(item.strPct) !== selectedCell.strBand) {
            return false;
          }
          if (classifyItemDominantAging(item) !== selectedCell.agingColumn) {
            return false;
          }
        }
      }

      if (quickFilter === 'BELOW_ROP') {
        if (!item.belowRop && item.availableQty > item.ropUnits) return false;
      } else if (quickFilter === 'DEAD_STOCK') {
        const aging61Plus = item.agingQty.days61To90 + item.agingQty.days90Plus;
        if (!item.deadStockClearanceCandidate && !(aging61Plus > 0 && item.strPct < 30)) {
          return false;
        }
      } else if (quickFilter === 'CAPITAL_PRIORITY') {
        if (!item.capitalPriority) return false;
      }

      if (q) {
        const hay = `${item.skuCode} ${item.productName ?? ''} ${item.sizeCode ?? ''} ${item.warehouseCode} ${item.supplierName ?? ''} ${item.categoryName ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }

      return true;
    });
  }, [healthData?.items, heatmapLookup, quickFilter, searchQuery, selectedCell]);

  const itemsPag = usePagination(filteredItems, {
    defaultPageSize: 15,
    resetDeps: [
      quickFilter,
      searchQuery,
      selectedCell?.strBand ?? '',
      selectedCell?.agingColumn ?? '',
      filters.range,
      filters.categoryId,
      filters.seasonalCollectionId,
      filters.supplierId,
      filters.warehouseCode,
    ],
  });

  // 1-Click AI Trigger: NHAP_AI v2 Replenishment Draft (strictly omits WAC/numeric GMROI when redacted)
  const handleTriggerNhapAiV2 = (item: BiSkuInventoryHealthItemDto) => {
    const doiText =
      item.doiDays !== null ? `${item.doiDays.toFixed(1)} ngày` : 'chưa đủ dữ liệu bán';
    const gmroiInfo =
      !effectiveCostRedacted && typeof item.gmroi === 'number'
        ? `GMROI ${item.gmroi.toFixed(2)}x (${item.gmroiBand})`
        : `xếp hạng hiệu suất vốn ${item.gmroiBand}`;

    const prompt = `Lập nháp NHAP_AI v2 cho SKU ${item.skuCode} (skuId: ${item.skuId}, sản phẩm "${item.productName ?? item.skuCode}", size ${item.sizeCode ?? 'STD'}, kho ${item.warehouseCode}): tồn khả dụng ${item.availableQty} <= ROP ${item.ropUnits} (đang về ${item.inTransitQty}, PO đang mở ${item.openPoQty}, bán TB ${item.avgDailySales.toFixed(2)} sp/ngày, độ lệch chuẩn σ=${item.sigmaDailyDemand.toFixed(2)}, Lead Time NCC ${item.leadTimeDays} ngày, DOI ${doiText}, STR ${item.strPct.toFixed(1)}%, ${gmroiInfo}). Hãy dùng bảng giá MOQ tier NCC hoặc WAC chuẩn từ ERP (tuyệt đối không giả định giá vốn) và tạo đơn nhập nháp NHAP_AI chờ duyệt HITL.`;

    if (onOpenCopilotWithPrompt) {
      onOpenCopilotWithPrompt(prompt);
    }
    emitPortalToast({
      kind: 'info',
      title: '1 CHẠM · NHAP_AI v2',
      message: `Đã chuyển ngữ cảnh ROP (${item.availableQty}/${item.ropUnits}) của SKU ${item.skuCode} sang MCP Copilot.`,
    });
  };

  // 1-Click AI Trigger: CLEARANCE_ODD_SIZE Dead-Stock Clearance Draft
  const handleTriggerClearanceOddSize = (item: BiSkuInventoryHealthItemDto) => {
    const aging61Plus = item.agingQty.days61To90 + item.agingQty.days90Plus;
    const prompt = `Gợi ý xả kho CLEARANCE_ODD_SIZE cho SKU ${item.skuCode} (skuId: ${item.skuId}, sản phẩm "${item.productName ?? item.skuCode}", size ${item.sizeCode ?? 'STD'}, kho ${item.warehouseCode}): tồn kho trên 60 ngày là ${aging61Plus} chiếc (61–90d: ${item.agingQty.days61To90}, 90+d: ${item.agingQty.days90Plus}), STR hiện tại ${item.strPct.toFixed(1)}%, DOI ${item.doiDays !== null ? `${item.doiDays.toFixed(0)} ngày` : 'cao'}, xếp hạng vốn ${item.gmroiBand}. Hãy tính mức giảm giá xả kho tối ưu đảm bảo min_margin_guard_pct >= 15% và tạo bản nháp chiến dịch CLEARANCE_ODD_SIZE chờ duyệt HITL.`;

    if (onOpenCopilotWithPrompt) {
      onOpenCopilotWithPrompt(prompt);
    }
    emitPortalToast({
      kind: 'info',
      title: '1 CHẠM · CLEARANCE_ODD_SIZE',
      message: `Đã gửi đề xuất xả kho tồn lâu (${aging61Plus} sp >60d) cho SKU ${item.skuCode} sang MCP Copilot.`,
    });
  };

  // Theme tokens
  const cardCls = darkMode
    ? 'border-white/10 bg-[#17181C] text-[#F4F4F5]'
    : 'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text)]';
  const subCardCls = darkMode
    ? 'border-white/10 bg-[#202227] text-[#F4F4F5]'
    : 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]';
    const mutedCls = darkMode ? 'text-[#A1A1AA]' : 'text-[var(--adm-text-muted)]';
  const goldTextCls = darkMode ? 'text-[#F4F4F5]' : 'text-[var(--adm-text-muted)]';
  const tableHeadCls = darkMode
    ? 'border-b border-white/10 bg-[#202227] text-[#F4F4F5]'
    : 'border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]';
  const rowHoverCls = darkMode ? 'hover:bg-[#272930]' : 'hover:bg-[var(--adm-surface-subtle)]';
  const paginationCls = darkMode
    ? '!border-[var(--adm-border)] !bg-[#202227] [&_p]:!text-[#A1A1AA] [&_p_span]:!text-[#F4F4F5]'
    : '';

  const getHeatmapCellClasses = (
    strBand: BiStrBandKey,
    agingColumn: BiAgingColumnKey,
    skuCount: number,
    isSelected: boolean,
  ): string => {
    const intensity = skuCount / maxCellSkuCount;
    const selectedRing = isSelected
      ? darkMode
        ? 'ring-2 ring-[var(--adm-text)] ring-offset-1 ring-offset-[#17181C]'
        : 'ring-2 ring-[var(--adm-text)] ring-offset-1 ring-offset-white'
      : '';

    const isDeadStockZone =
      strBand === BiStrBandKey.LOW_LT_30 &&
      (agingColumn === BiAgingColumnKey.D61_90 ||
        agingColumn === BiAgingColumnKey.D90_PLUS);
    const isHotRestockZone =
      strBand === BiStrBandKey.HIGH_GT_70 &&
      (agingColumn === BiAgingColumnKey.D0_30 ||
        agingColumn === BiAgingColumnKey.D31_60);

    if (skuCount === 0) {
      return `${selectedRing} ${
        darkMode
          ? 'border-white/10 bg-black/65 text-[var(--adm-text-muted)]'
          : 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[#A1A1AA]'
      }`;
    }

    if (isDeadStockZone) {
      return `${selectedRing} ${
        darkMode
          ? intensity > 0.5
            ? 'border-rose-400/60 bg-rose-950/75 text-rose-100'
            : 'border-rose-500/40 bg-rose-950/45 text-rose-200'
          : intensity > 0.5
 ? 'border-[#C81E1E]/35 bg-[#C81E1E]/10 text-[#C81E1E]'
 : 'border-[#C81E1E]/35 bg-[#C81E1E]/10 text-[#C81E1E]'
      }`;
    }

    if (isHotRestockZone) {
      return `${selectedRing} ${
        darkMode
          ? intensity > 0.5
            ? 'border-emerald-400/60 bg-emerald-950/70 text-emerald-100'
            : 'border-emerald-500/40 bg-emerald-950/45 text-emerald-200'
          : intensity > 0.5
 ? 'border-[#15803D]/35 bg-[#15803D]/10 text-[#15803D]'
 : 'border-[#15803D]/35 bg-[#15803D]/10 text-[#15803D]'
      }`;
    }

    if (
      agingColumn === BiAgingColumnKey.D90_PLUS ||
      strBand === BiStrBandKey.LOW_LT_30
    ) {
      return `${selectedRing} ${
        darkMode
          ? 'border-amber-400/50 bg-amber-950/55 text-amber-100'
          : 'border-[#B45309]/35 bg-[#B45309]/10 text-[#B45309]'
      }`;
    }

    return `${selectedRing} ${
      darkMode
        ? 'border-white/20 bg-[#202227] text-[#F4F4F5]'
        : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]'
    }`;
  };

  const summary = healthData?.summary;
  const agingTotals = healthData?.agingTotalsQty;

  return (
    <section
      data-testid="bi-inventory-aging-heatmap-panel"
      className={`rounded-3xl border p-6 ${cardCls}`}
    >
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className={`ledger-eyebrow ${goldTextCls}`}>
            Stage 9B · 6 Fashion Inventory KPIs · 4×3 STR × Aging Heatmap &amp; 1-Click Copilot Actions
          </p>
          <h3 className="font-editorial mt-1 text-2xl font-normal tracking-tight sm:text-3xl">
            Sức Khỏe Tồn Kho, Ma Trận STR × Tuổi Tồn &amp; Điểm Đặt Hàng ROP
          </h3>
          <p className={`mt-1 text-xs ${mutedCls}`}>
            6 chỉ số cốt lõi thời trang (<code>STR %</code>, <code>Turnover</code>,{' '}
            <code>DOI</code>, <code>Aging 4 bậc</code>,{' '}
            <code>{effectiveCostRedacted ? 'Xếp hạng Vốn (gmroiBand)' : 'GMROI'}</code>,{' '}
            <code>ROP Z=1.65</code>) kèm nút 1 chạm kích hoạt{' '}
            <code>NHAP_AI v2</code> &amp; <code>CLEARANCE_ODD_SIZE</code>.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {summary ? (
            <>
              <span
                className={`rounded-full border px-3 py-1 font-mono text-[10.5px] font-semibold ${
                  summary.belowRopCount > 0
                    ? darkMode
                      ? 'border-amber-400/45 bg-amber-950/55 text-amber-300'
                    : 'border-[#B45309]/35 bg-[#B45309]/10 text-[#B45309]'
                    : darkMode
                      ? 'border-emerald-400/40 bg-emerald-950/50 text-emerald-300'
                      : 'border-[#15803D]/35 bg-[#15803D]/10 text-[#15803D]'
                }`}
              >
                {summary.belowRopCount} SKU dưới ROP
              </span>
              <span
                className={`rounded-full border px-3 py-1 font-mono text-[10.5px] font-semibold ${
                  summary.deadStockCandidateCount > 0
                    ? darkMode
                      ? 'border-rose-400/45 bg-rose-950/55 text-rose-300'
                    : 'border-[#C81E1E]/35 bg-[#C81E1E]/10 text-[#C81E1E]'
                    : darkMode
                      ? 'border-emerald-400/40 bg-emerald-950/50 text-emerald-300'
                      : 'border-[#15803D]/35 bg-[#15803D]/10 text-[#15803D]'
                }`}
              >
                {summary.deadStockCandidateCount} SKU tồn lâu cần xả
              </span>
            </>
          ) : null}
        </div>
      </div>

      {errorMessage ? (
        <div
          role="alert"
          className={`mt-4 rounded-2xl border px-4 py-3 text-xs ${
            darkMode
              ? 'border-rose-500/45 bg-rose-950/40 text-rose-200'
              : 'border-[#C81E1E]/35 bg-[#C81E1E]/10 text-[#C81E1E]'
          }`}
        >
          {errorMessage}
        </div>
      ) : null}

      {/* 6 Fashion Inventory KPI Summary Strip */}
      <div className="mt-5 grid grid-cols-2 gap-3 lg:grid-cols-6">
        <div className={`rounded-2xl border p-3.5 ${subCardCls}`}>
          <p className={`text-[10px] font-semibold uppercase tracking-[0.14em] ${mutedCls}`}>
            1. Tỷ lệ bán (STR)
          </p>
          <p className={`adm-tabular mt-1 font-mono text-xl font-bold ${goldTextCls}`}>
            {summary ? (
              <AnimatedTelemetryNumber
                value={summary.avgStrPct}
                format="percent"
                decimals={1}
              />
            ) : (
              '—'
            )}
          </p>
          <p className={`mt-0.5 text-[10px] ${mutedCls}`}>
            Bán ròng / (Bán + Tồn cuối)
          </p>
        </div>

        <div className={`rounded-2xl border p-3.5 ${subCardCls}`}>
          <p className={`text-[10px] font-semibold uppercase tracking-[0.14em] ${mutedCls}`}>
            2. Vòng quay (Turnover)
          </p>
          <p className="adm-tabular mt-1 font-mono text-xl font-bold">
            {summary ? `${summary.avgTurnover.toFixed(2)}x` : '—'}
          </p>
          <p className={`mt-0.5 text-[10px] ${mutedCls}`}>
            Quy đổi năm · {summary?.totalSkus ?? 0} SKU
          </p>
        </div>

        <div className={`rounded-2xl border p-3.5 ${subCardCls}`}>
          <p className={`text-[10px] font-semibold uppercase tracking-[0.14em] ${mutedCls}`}>
            3. Ngày tồn (DOI)
          </p>
          <p className="adm-tabular mt-1 font-mono text-xl font-bold">
            {summary && summary.avgDoiDays !== null
              ? `${Math.round(summary.avgDoiDays)} ngày`
              : '—'}
          </p>
          <p className={`mt-0.5 text-[10px] ${mutedCls}`}>
            Sẵn bán: {summary?.totalAvailableQty.toLocaleString('vi-VN') ?? 0} sp
          </p>
        </div>

        <div className={`rounded-2xl border p-3.5 ${subCardCls}`}>
          <p className={`text-[10px] font-semibold uppercase tracking-[0.14em] ${mutedCls}`}>
            4. Tuổi tồn &gt;60 ngày
          </p>
          <p
            className={`adm-tabular mt-1 font-mono text-xl font-bold ${
              (agingTotals?.days61To90 ?? 0) + (agingTotals?.days90Plus ?? 0) > 0
                ? darkMode
                  ? 'text-rose-300'
                : 'text-[#C81E1E]'
                : ''
            }`}
          >
            {agingTotals
              ? (agingTotals.days61To90 + agingTotals.days90Plus).toLocaleString(
                  'vi-VN',
                )
              : '—'}{' '}
            <span className="text-xs font-normal">sp</span>
          </p>
          <p className={`mt-0.5 text-[10px] ${mutedCls}`}>
            90+ ngày: {agingTotals?.days90Plus ?? 0} sp
          </p>
        </div>

        <div className={`rounded-2xl border p-3.5 ${subCardCls}`}>
          <p className={`text-[10px] font-semibold uppercase tracking-[0.14em] ${mutedCls}`}>
            5. {effectiveCostRedacted ? 'Hiệu suất Vốn' : 'GMROI Tổng hợp'}
          </p>
          {effectiveCostRedacted ? (
            <div className="mt-1.5">
              <span
                className={`inline-flex rounded-full border px-2 py-0.5 font-mono text-[10.5px] font-semibold ${
                  getGmroiBandBadgeMeta(summary?.gmroiBand, darkMode).cls
                }`}
              >
                {summary?.gmroiBand ?? 'HEALTHY'}
              </span>
              <p className={`mt-1 text-[10px] ${mutedCls}`}>
                {summary?.capitalPriorityCount ?? 0} SKU ưu tiên vốn
              </p>
            </div>
          ) : (
            <>
              <p
                className={`adm-tabular mt-1 font-mono text-xl font-bold ${
                darkMode ? 'text-emerald-300' : 'text-[#15803D]'
                }`}
              >
                {typeof summary?.gmroi === 'number'
                  ? `${summary.gmroi.toFixed(2)}x`
                  : '—'}
              </p>
              <p className={`mt-0.5 text-[10px] ${mutedCls}`}>
                {summary?.capitalPriorityCount ?? 0} SKU đạt GMROI ≥ 2.5
              </p>
            </>
          )}
        </div>

        <div className={`rounded-2xl border p-3.5 ${subCardCls}`}>
          <p className={`text-[10px] font-semibold uppercase tracking-[0.14em] ${mutedCls}`}>
            6. Cảnh báo ROP (Z=1.65)
          </p>
          <p
            className={`adm-tabular mt-1 font-mono text-xl font-bold ${
              (summary?.belowRopCount ?? 0) > 0
                ? darkMode
                  ? 'text-amber-300'
                : 'text-[#B45309]'
                : ''
            }`}
          >
            {summary?.belowRopCount ?? 0}{' '}
            <span className="text-xs font-normal">SKU</span>
          </p>
          <p className={`mt-0.5 text-[10px] ${mutedCls}`}>
            Đang về: {summary?.totalInTransitQty ?? 0} · PO mở:{' '}
            {summary?.totalOpenPoQty ?? 0}
          </p>
        </div>
      </div>

      {/* Interactive 4x3 STR x Aging Heatmap Matrix */}
      <div
        data-testid="bi-str-aging-heatmap"
        className={`mt-5 rounded-2xl border p-4 sm:p-5 ${subCardCls}`}
      >
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className={`font-mono text-[10px] font-semibold uppercase tracking-[0.16em] ${goldTextCls}`}>
              Ma trận nhiệt 4 × 3 · Tỷ lệ bán (STR) × Tuổi Tồn Kho (Aging Buckets)
            </p>
            <p className={`mt-0.5 text-[11px] ${mutedCls}`}>
              Nhấn vào bất kỳ ô nào trên ma trận để lọc nhanh danh sách SKU chi tiết bên dưới.
            </p>
          </div>
          {selectedCell ? (
            <button
              type="button"
              onClick={() => setSelectedCell(null)}
              className={`rounded-full border px-3 py-1 text-[11px] font-semibold ${
                darkMode
                  ? 'border-white/20 bg-[#17181C] text-[#F4F4F5]'
                  : 'border-[var(--adm-text)] bg-[var(--adm-text)] text-[var(--adm-surface)]'
              }`}
            >
              Đang lọc ô ({selectedCell.strBand} × {selectedCell.agingColumn}) · Bỏ chọn ×
            </button>
          ) : null}
        </div>

        <div className="overflow-x-auto">
          <div className="min-w-[640px]">
            {/* Column Headers: 4 Aging Buckets */}
            <div className="grid grid-cols-[185px_repeat(4,minmax(0,1fr))] gap-2 pb-2">
              <div className={`px-2 py-1 font-mono text-[10px] font-semibold uppercase tracking-[0.12em] ${mutedCls}`}>
                STR \ Tuổi tồn
              </div>
              {AGING_COLUMN_META.map((col) => (
                <div
                  key={col.key}
                  className={`rounded-xl border px-3 py-1.5 text-center font-mono text-[10.5px] font-semibold ${
                    col.riskTone === 'critical'
                      ? darkMode
                        ? 'border-rose-500/35 bg-rose-950/35 text-rose-300'
                      : 'border-[#C81E1E]/35 bg-[#C81E1E]/10 text-[#C81E1E]'
                      : col.riskTone === 'warn'
                        ? darkMode
                          ? 'border-amber-500/35 bg-amber-950/35 text-amber-300'
                        : 'border-[#B45309]/35 bg-[#B45309]/10 text-[#B45309]'
                        : darkMode
                          ? 'border-white/10 bg-[#17181C] text-[#F4F4F5]'
                          : 'border-[var(--adm-border)] bg-white text-[var(--adm-text)]'
                  }`}
                >
                  {col.labelVi}
                </div>
              ))}
            </div>

            {/* 3 STR Band Rows */}
            <div className="space-y-2">
              {STR_BAND_META.map((row) => (
                <div
                  key={row.key}
                  className="grid grid-cols-[185px_repeat(4,minmax(0,1fr))] gap-2"
                >
                  <div
                    className={`flex flex-col justify-center rounded-xl border px-3 py-2.5 ${
                      darkMode
                        ? 'border-white/10 bg-[#17181C]'
                        : 'border-[var(--adm-border)] bg-white'
                    }`}
                  >
                    <p className="font-mono text-xs font-bold">{row.labelVi}</p>
                    <p className={`mt-0.5 text-[10px] leading-snug ${mutedCls}`}>
                      {row.descriptionVi}
                    </p>
                  </div>

                  {AGING_COLUMN_META.map((col) => {
                    const cell = heatmapLookup.get(`${row.key}:${col.key}`);
                    const skuCount = cell?.skuCount ?? 0;
                    const totalUnits = cell?.totalUnits ?? 0;
                    const isSelected =
                      selectedCell?.strBand === row.key &&
                      selectedCell?.agingColumn === col.key;

                    return (
                      <button
                        key={`${row.key}-${col.key}`}
                        type="button"
                        data-testid={`heatmap-cell-${row.key}-${col.key}`}
                        onClick={() =>
                          setSelectedCell((prev) =>
                            prev?.strBand === row.key &&
                            prev?.agingColumn === col.key
                              ? null
                              : { strBand: row.key, agingColumn: col.key },
                          )
                        }
                        className={`flex min-h-[82px] flex-col justify-between rounded-xl border p-3 text-left transition-all hover:brightness-98 ${getHeatmapCellClasses(
                          row.key,
                          col.key,
                          skuCount,
                          isSelected,
                        )}`}
                      >
                        <div className="flex items-baseline justify-between gap-1">
                          <span className="adm-tabular font-mono text-lg font-bold">
                            {skuCount}
                          </span>
                          <span className="font-mono text-[10px] opacity-80">
                            SKU
                          </span>
                        </div>
                        <div className="space-y-0.5">
                          <p className="adm-tabular font-mono text-[11px] font-medium">
                            {totalUnits.toLocaleString('vi-VN')} sp
                          </p>
                          {!effectiveCostRedacted &&
                          typeof cell?.totalInventoryValueVnd === 'number' &&
                          cell.totalInventoryValueVnd > 0 ? (
                            <p className="adm-tabular font-mono text-[10px] opacity-80">
                              {formatVndCompact(cell.totalInventoryValueVnd)}
                            </p>
                          ) : null}
                          {cell?.restockUrgent ? (
                            <span className="inline-block rounded bg-emerald-600/20 px-1.5 py-0.5 font-mono text-[9px] font-semibold">
                              Ưu tiên nhập ROP
                            </span>
                          ) : cell?.clearanceRecommended ? (
                            <span className="inline-block rounded bg-rose-600/20 px-1.5 py-0.5 font-mono text-[9px] font-semibold">
                              Cần xả Dead-Stock
                            </span>
                          ) : null}
                        </div>
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* SKU Drill-Down Controls + Table with 1-Click Copilot Actions */}
      <div className="mt-5">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                ['ALL', `Tất cả (${healthData?.items.length ?? 0})`],
                ['BELOW_ROP', `Dưới ROP (${summary?.belowRopCount ?? 0})`],
                [
                  'DEAD_STOCK',
                  `Tồn lâu >60d / STR <30% (${summary?.deadStockCandidateCount ?? 0})`,
                ],
                [
                  'CAPITAL_PRIORITY',
                  `Ưu tiên vốn (${summary?.capitalPriorityCount ?? 0})`,
                ],
              ] as const
            ).map(([qKey, qLabel]) => (
              <button
                key={qKey}
                type="button"
                data-testid={`bi-inventory-filter-${qKey}`}
                onClick={() => setQuickFilter(qKey)}
                className={`rounded-full px-3 py-1.5 text-[11px] font-medium transition-colors ${
                  quickFilter === qKey
                    ? darkMode
                      ? 'bg-white font-semibold text-[#111111]'
                      : 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                    : darkMode
                      ? 'border border-white/10 bg-[#202227] text-[#A1A1AA]'
                      : 'border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                }`}
              >
                {qLabel}
              </button>
            ))}
          </div>

          <div className="relative min-w-[220px]">
            <SearchIcon
              size={14}
              className={`pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 ${mutedCls}`}
            />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Tìm mã SKU, sản phẩm, kho..."
              className={`w-full rounded-full border py-1.5 pr-3 pl-8 text-xs outline-none ${
                darkMode
                  ? 'border-white/20 bg-[#17181C] text-[#F4F4F5] placeholder:text-zinc-500'
                  : 'border-[var(--adm-border-strong)] bg-white text-[var(--adm-text)] placeholder:text-[var(--adm-text-muted)]/70'
              }`}
            />
          </div>
        </div>

        <div className="overflow-hidden rounded-2xl border border-[var(--adm-border)]">
          <div className="w-full overflow-x-auto">
            <table className="w-full min-w-[880px] text-left text-xs">
              <thead
                className={`text-[10px] uppercase tracking-[0.13em] ${tableHeadCls}`}
              >
                <tr>
                  <th className="px-4 py-3">SKU / Sản phẩm / Kho</th>
                  <th className="px-3 py-3 text-right">Tồn / ROP</th>
                  <th className="px-3 py-3 text-right">STR / Turn / DOI</th>
                  <th className="px-3 py-3">Tuổi tồn (0–30 / 31–60 / 61–90 / 90+)</th>
                  <th className="px-3 py-3 text-right">
                    {effectiveCostRedacted ? 'Xếp hạng Vốn (Band)' : 'GMROI'}
                  </th>
                  <th className="px-4 py-3 text-right">Hành động AI (1 chạm)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--adm-border)]">
                {loading && !healthData ? (
                  <tr>
                    <td colSpan={6} className={`px-4 py-8 text-center ${mutedCls}`}>
                      Đang tính toán 6 KPI tồn kho &amp; điểm đặt hàng ROP...
                    </td>
                  </tr>
                ) : itemsPag.paginatedItems.length === 0 ? (
                  <tr>
                    <td colSpan={6} className={`px-4 py-8 text-center ${mutedCls}`}>
                      Không có SKU nào khớp bộ lọc sức khỏe tồn kho hiện tại.
                    </td>
                  </tr>
                ) : (
                  itemsPag.paginatedItems.map((item) => {
                    const isBelowRop =
                      item.belowRop || item.availableQty <= item.ropUnits;
                    const aging61Plus =
                      item.agingQty.days61To90 + item.agingQty.days90Plus;
                    const isDeadStock =
                      item.deadStockClearanceCandidate ||
                      (aging61Plus > 0 && item.strPct < 30);
                    const bandMeta = getGmroiBandBadgeMeta(
                      item.gmroiBand,
                      darkMode,
                    );
                    const isExpanded = expandedSkuId === item.skuId;
                    const totalAgingQty = Math.max(
                      1,
                      item.agingQty.days0To30 +
                        item.agingQty.days31To60 +
                        item.agingQty.days61To90 +
                        item.agingQty.days90Plus,
                    );
                    const displayName = item.productName || item.skuCode;

                    return (
                      <tr
                        key={`${item.skuId}-${item.warehouseCode}`}
                        className={`align-top transition-colors ${rowHoverCls}`}
                      >
                        <td className="px-4 py-3">
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedSkuId((prev) =>
                                prev === item.skuId ? null : item.skuId,
                              )
                            }
                            className="text-left"
                          >
                            <p
                              title={displayName}
                              className="max-w-[240px] truncate font-semibold hover:underline"
                            >
                              {displayName}
                            </p>
                            <p className={`mt-0.5 whitespace-nowrap font-mono text-[10.5px] ${mutedCls}`}>
                              {item.skuCode}
                              {item.sizeCode ? ` · Size ${item.sizeCode}` : ''} ·{' '}
                              {item.warehouseCode}
                            </p>
                          </button>
                          {isExpanded ? (
                            <div
                              className={`mt-2 rounded-xl border p-2.5 font-mono text-[10px] ${
                                darkMode
                                  ? 'border-white/10 bg-[#17181C] text-[#A1A1AA]'
                                  : 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]'
                              }`}
                            >
                              <p>
                                ROP = ROUND({item.avgDailySales.toFixed(2)} ×{' '}
                                {item.leadTimeDays}d + {item.zScore} ×{' '}
                                {item.sigmaDailyDemand.toFixed(2)} × √
                                {item.leadTimeDays}) ={' '}
                                <strong>{item.ropUnits} sp</strong>
                              </p>
                              <p className="mt-1">
                                Đang về: {item.inTransitQty} · PO mở:{' '}
                                {item.openPoQty} · Đã bán kỳ:{' '}
                                {item.unitsSoldPeriod ?? 0}
                              </p>
                              {!effectiveCostRedacted &&
                              typeof item.avgInventoryValueVnd === 'number' ? (
                                <p className="mt-1">
                                  Giá trị tồn TB:{' '}
                                  {formatVnd(item.avgInventoryValueVnd)}
                                  {typeof item.weightedAvgCostVnd === 'number'
                                    ? ` · WAC: ${formatVnd(item.weightedAvgCostVnd)}`
                                    : ''}
                                </p>
                              ) : null}
                            </div>
                          ) : null}
                        </td>

                        <td className="adm-tabular whitespace-nowrap px-3 py-3 text-right font-mono tabular-nums">
                          <p
                            className={`font-bold ${
                              isBelowRop
                                ? darkMode
                                  ? 'text-amber-300'
                                : 'text-[#B45309]'
                                : ''
                            }`}
                          >
                            {item.availableQty} / ROP {item.ropUnits}
                          </p>
                          <p className={`mt-0.5 text-[10px] ${mutedCls}`}>
                            Về {item.inTransitQty} · PO {item.openPoQty}
                          </p>
                          {isBelowRop ? (
                            <span className="mt-1 inline-flex items-center gap-1 whitespace-nowrap rounded-full bg-amber-500/15 px-2 py-0.5 text-[9.5px] font-semibold text-amber-600">
                              <AlertTriangleIcon size={10} />
                              Dưới ngưỡng ROP
                            </span>
                          ) : null}
                        </td>

                        <td className="adm-tabular whitespace-nowrap px-3 py-3 text-right font-mono tabular-nums">
                          <p className="font-semibold">
                            STR {item.strPct.toFixed(1)}%
                          </p>
                          <div className="ml-auto mt-1 w-20">
                            <LiveStreamProgressBar
                              percent={Math.min(100, item.strPct)}
                              tone={
                                item.strPct > 70
                                  ? 'emerald'
                                  : item.strPct < 30
                                    ? 'crimson'
                                    : 'gold'
                              }
                              height="xs"
                              isDark={darkMode}
                            />
                          </div>
                          <p className={`mt-1 text-[10px] ${mutedCls}`}>
                            Turn {item.inventoryTurnover.toFixed(1)}x · DOI{' '}
                            {item.doiDays !== null
                              ? `${Math.round(item.doiDays)}d`
                              : '∞'}
                          </p>
                        </td>

                        <td className="whitespace-nowrap px-3 py-3 tabular-nums">
                          <div className="flex h-2 w-36 overflow-hidden rounded-full bg-[var(--adm-surface-subtle)]">
                            <div
                              style={{
                                width: `${(item.agingQty.days0To30 / totalAgingQty) * 100}%`,
                              }}
                              className="bg-emerald-500"
                              title={`0–30d: ${item.agingQty.days0To30} sp`}
                            />
                            <div
                              style={{
                                width: `${(item.agingQty.days31To60 / totalAgingQty) * 100}%`,
                              }}
                              className="bg-[var(--adm-text)]"
                              title={`31–60d: ${item.agingQty.days31To60} sp`}
                            />
                            <div
                              style={{
                                width: `${(item.agingQty.days61To90 / totalAgingQty) * 100}%`,
                              }}
                              className="bg-amber-500"
                              title={`61–90d: ${item.agingQty.days61To90} sp`}
                            />
                            <div
                              style={{
                                width: `${(item.agingQty.days90Plus / totalAgingQty) * 100}%`,
                              }}
                              className="bg-rose-500"
                              title={`90+d: ${item.agingQty.days90Plus} sp`}
                            />
                          </div>
                          <p className={`adm-tabular mt-1.5 font-mono text-[10px] ${mutedCls}`}>
                            {item.agingQty.days0To30} / {item.agingQty.days31To60} /{' '}
                            <span
                              className={
                                item.agingQty.days61To90 > 0
                                  ? 'font-semibold text-amber-600'
                                  : ''
                              }
                            >
                              {item.agingQty.days61To90}
                            </span>{' '}
                            /{' '}
                            <span
                              className={
                                item.agingQty.days90Plus > 0
                                  ? 'font-semibold text-rose-600'
                                  : ''
                              }
                            >
                              {item.agingQty.days90Plus}
                            </span>
                          </p>
                          {!effectiveCostRedacted &&
                          typeof item.agingValue90PlusVnd === 'number' &&
                          item.agingValue90PlusVnd > 0 ? (
                            <p className="mt-0.5 font-mono text-[9.5px] text-rose-500">
                              90+d: {formatVndCompact(item.agingValue90PlusVnd)}
                            </p>
                          ) : null}
                        </td>

                        <td className="whitespace-nowrap px-3 py-3 text-right tabular-nums">
                          {!effectiveCostRedacted &&
                          typeof item.gmroi === 'number' ? (
                            <p
                              className={`adm-tabular font-mono text-sm font-bold ${
                                item.capitalPriority
                                  ? darkMode
                                    ? 'text-emerald-300'
                                  : 'text-[#15803D]'
                                  : ''
                              }`}
                            >
                              {item.gmroi.toFixed(2)}x
                            </p>
                          ) : null}
                          <span
                            className={`mt-0.5 inline-flex whitespace-nowrap rounded-full border px-2 py-0.5 font-mono text-[9.5px] font-semibold ${bandMeta.cls}`}
                          >
                            {item.gmroiBand}
                          </span>
                          {item.capitalPriority ? (
                            <p className={`mt-0.5 font-mono text-[9.5px] ${goldTextCls}`}>
                              ★ Ưu tiên vốn
                            </p>
                          ) : null}
                        </td>

                        <td className="whitespace-nowrap px-4 py-3 text-right">
                          <div className="flex shrink-0 flex-col items-end gap-1.5">
                            {isBelowRop ? (
                              <button
                                type="button"
                                data-testid={`btn-nhap-ai-v2-${item.skuCode}`}
                                onClick={() => handleTriggerNhapAiV2(item)}
                                className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-3 py-1.5 text-[10.5px] font-semibold transition-opacity hover:opacity-90 ${
                                  darkMode
                                    ? 'bg-white text-[#111111]'
                                    : 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                                }`}
                              >
                                <SparklesIcon size={12} />
                                <span>1 chạm lập nháp NHAP_AI v2</span>
                              </button>
                            ) : null}

                            {isDeadStock ? (
                              <button
                                type="button"
                                data-testid={`btn-clearance-odd-size-${item.skuCode}`}
                                onClick={() => handleTriggerClearanceOddSize(item)}
                                className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-3 py-1.5 text-[10.5px] font-semibold transition-colors ${
                                  darkMode
                                    ? 'border-rose-400/50 bg-rose-950/55 text-rose-200 hover:bg-rose-900/60'
                                    : 'border-[#C81E1E]/35 bg-[#C81E1E]/10 text-[#C81E1E] hover:bg-[#C81E1E]/10'
                                }`}
                              >
                                <BotIcon size={12} />
                                <span>1 chạm xả kho CLEARANCE_ODD_SIZE</span>
                              </button>
                            ) : null}

                            {!isBelowRop && !isDeadStock ? (
                              <span className={`font-mono text-[10px] ${mutedCls}`}>
                                Tồn an toàn
                              </span>
                            ) : null}
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
          <PaginationBar
            page={itemsPag.page}
            pageSize={itemsPag.pageSize}
            totalItems={itemsPag.totalItems}
            onPageChange={itemsPag.setPage}
            onPageSizeChange={itemsPag.setPageSize}
            pageSizeOptions={itemsPag.pageSizeOptions}
            itemLabel="SKU"
            className={paginationCls}
          />
        </div>

        {effectiveCostRedacted ? (
          <p className={`mt-2.5 flex items-center gap-1.5 font-mono text-[10.5px] ${mutedCls}`}>
            <ShieldLockIcon size={13} className="text-[var(--adm-text-muted)]" />
            Layer 5 RBAC đang ẩn các cột giá vốn WAC, giá trị tồn kho (VND) và GMROI số — hiển thị xếp hạng định tính <code>gmroiBand</code> và chỉ số đơn vị an toàn.
          </p>
        ) : null}
      </div>
    </section>
  );
}
