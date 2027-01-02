'use client';

import { useMemo, useState } from 'react';
import {
  CopilotChartType,
  type CopilotChartPayload,
} from '@atelier/contracts';
import { triggerBlobDownload } from '@/lib/api-client';
import {
  COMPACT_PAGE_SIZE_OPTIONS,
  usePagination,
} from '@/hooks/usePagination';
import { PaginationBar } from '../PaginationBar';
import {
  buildCopilotChartCsvContent,
  computeComboBarLineGeometry,
  computeHorizontalBarRows,
  computeWaterfallPnlGeometry,
  formatChartMetricValue,
  formatCopilotVnd,
  formatSignedDeltaPct,
  sanitizeCsvFilename,
  sanitizeSummaryKpisForRbac,
} from './copilot-ui-helpers';

export interface InlineCopilotChartCardProps {
  chart: CopilotChartPayload;
  canSeeCost: boolean;
}

export function InlineCopilotChartCard({
  chart,
  canSeeCost,
}: InlineCopilotChartCardProps) {
  const [activePointIdx, setActivePointIdx] = useState<number | null>(null);

  const isCostHidden = Boolean(chart.costDataRedacted || !canSeeCost);
  const visibleKpis = useMemo(
    () => sanitizeSummaryKpisForRbac(chart.summaryKpis, isCostHidden),
    [chart.summaryKpis, isCostHidden],
  );

  const horizontalRows = useMemo(
    () =>
      chart.chartType === CopilotChartType.HORIZONTAL_BAR
        ? computeHorizontalBarRows(chart, canSeeCost)
        : [],
    [chart, canSeeCost],
  );

  const horizontalPagination = usePagination(horizontalRows, {
    defaultPageSize: 10,
    pageSizeOptions: COMPACT_PAGE_SIZE_OPTIONS,
    resetDeps: [chart.chartId],
  });

  const comboGeometry = useMemo(
    () =>
      chart.chartType === CopilotChartType.COMBO_BAR_LINE
        ? computeComboBarLineGeometry(chart, canSeeCost)
        : null,
    [chart, canSeeCost],
  );

  const waterfallGeometry = useMemo(
    () =>
      chart.chartType === CopilotChartType.WATERFALL_PNL
        ? computeWaterfallPnlGeometry(chart, canSeeCost)
        : null,
    [chart, canSeeCost],
  );

  const handleExportCsv = () => {
    const csvText = buildCopilotChartCsvContent(chart, canSeeCost);
    const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8;' });
    triggerBlobDownload(blob, sanitizeCsvFilename(chart.csvFilename));
  };

  const activeComboCol =
    comboGeometry &&
    activePointIdx !== null &&
    activePointIdx >= 0 &&
    activePointIdx < comboGeometry.columns.length
      ? comboGeometry.columns[activePointIdx]
      : null;

  const activeWaterfallStep =
    waterfallGeometry &&
    activePointIdx !== null &&
    activePointIdx >= 0 &&
    activePointIdx < waterfallGeometry.steps.length
      ? waterfallGeometry.steps[activePointIdx]
      : null;

  return (
    <section
      data-testid="inline-copilot-chart-card"
      aria-label={chart.titleVi}
      className="w-full overflow-hidden rounded-2xl border border-[#E5E5E3] bg-white p-3.5 text-xs text-[#111111] shadow-2xs"
    >
      {/* Header Row: Period Pill + CSV Export Button */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="inline-flex items-center rounded-md border border-[#E5E5E3] bg-[#F6F6F5] px-2 py-0.5 font-mono text-[9.5px] font-medium whitespace-nowrap tabular-nums text-[#666660]">
              {chart.periodLabelVi}
            </span>
            {isCostHidden ? (
              <span
                data-testid="copilot-chart-rbac-redacted-pill"
                className="inline-flex items-center rounded-md border border-[#E5E5E3] bg-[#F6F6F5] px-2 py-0.5 text-[9.5px] font-medium whitespace-nowrap text-[#666660]"
              >
                🔒 Đã ẩn giá vốn theo RBAC
              </span>
            ) : null}
          </div>
          <h3
            title={chart.titleVi}
            className="mt-1.5 truncate text-[13.5px] font-semibold text-[#111111]"
          >
            {chart.titleVi}
          </h3>
          {chart.subtitleVi ? (
            <p
              title={chart.subtitleVi}
              className="mt-0.5 truncate text-[11px] text-[#666660]"
            >
              {chart.subtitleVi}
            </p>
          ) : null}
        </div>

        <button
          type="button"
          data-testid="copilot-chart-export-csv-btn"
          onClick={handleExportCsv}
          className="shrink-0 cursor-pointer rounded-lg border border-[#D4D4D0] bg-[#F6F6F5] px-2.5 py-1 text-[10.5px] font-medium whitespace-nowrap text-[#111111] transition-colors hover:border-[#111111] hover:bg-[#111111] hover:text-white"
        >
          ↓ Xuất CSV
        </button>
      </div>

      {/* Summary KPI Strip */}
      {visibleKpis.length > 0 ? (
        <div className="mt-2.5 grid grid-cols-2 gap-1.5">
          {visibleKpis.map((kpi, idx) => {
            const hasDelta =
              typeof kpi.deltaPct === 'number' && Number.isFinite(kpi.deltaPct);
            const deltaPositive =
              (hasDelta && (kpi.deltaPct ?? 0) > 0) || kpi.tone === 'positive';
            const deltaNegative =
              (hasDelta && (kpi.deltaPct ?? 0) < 0) || kpi.tone === 'negative';

            return (
              <div
                key={`${kpi.labelVi}-${idx}`}
                className="min-w-0 rounded-xl border border-[#E5E5E3] bg-[#F6F6F5] px-2.5 py-2"
              >
                <p
                  title={kpi.labelVi}
                  className="truncate text-[10px] font-medium text-[#666660]"
                >
                  {kpi.labelVi}
                </p>
                <div className="mt-0.5 flex flex-wrap items-center justify-between gap-1">
                  <span className="font-mono text-[12px] font-semibold whitespace-nowrap tabular-nums text-[#111111]">
                    {kpi.valueFormatted}
                  </span>
                  {hasDelta ? (
                    <span
                      className={`inline-flex items-center rounded-full border px-1.5 py-0.5 font-mono text-[9.5px] font-semibold whitespace-nowrap tabular-nums ${
                        deltaPositive
                          ? 'border-[#15803D]/30 bg-emerald-50 text-[#15803D]'
                          : deltaNegative
                            ? 'border-[#C81E1E]/30 bg-red-50 text-[#C81E1E]'
                            : 'border-[#D4D4D0] bg-white text-[#666660]'
                      }`}
                    >
                      {formatSignedDeltaPct(kpi.deltaPct ?? 0)}
                    </span>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {/* MODE 1: HORIZONTAL_BAR (Top-Selling Products Ranking) */}
      {chart.chartType === CopilotChartType.HORIZONTAL_BAR ? (
        <div className="mt-3">
          {horizontalRows.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[#D4D4D0] bg-[#F6F6F5] px-3 py-4 text-center text-[11px] text-[#666660]">
              Chưa phát sinh sản phẩm bán ra trong kỳ đối chiếu này (0₫).
            </div>
          ) : (
            <div className="space-y-2">
              {horizontalPagination.paginatedItems.map((row, rIdx) => {
                const isActive = activePointIdx === row.rank - 1;
                return (
                  <div
                    key={`${row.key}-${row.rank}`}
                    tabIndex={0}
                    onMouseEnter={() => setActivePointIdx(row.rank - 1)}
                    onMouseLeave={() => setActivePointIdx(null)}
                    onFocus={() => setActivePointIdx(row.rank - 1)}
                    onBlur={() => setActivePointIdx(null)}
                    className={`rounded-xl border px-2.5 py-2 transition-colors outline-none ${
                      isActive
                        ? 'border-[#111111] bg-[#F6F6F7]'
                        : 'border-[#E5E5E3] bg-[#F6F6F5]/60'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span
                          className={`inline-flex h-5 min-w-[24px] shrink-0 items-center justify-center rounded-md px-1.5 font-mono text-[10px] font-semibold whitespace-nowrap tabular-nums ${
                            row.rank <= 3
                              ? 'bg-[#111214] text-white'
                              : 'bg-[#E5E5E3] text-[#111111]'
                          }`}
                        >
                          #{row.rank}
                        </span>
                        <span
                          title={row.label}
                          className="max-w-[175px] truncate text-[11.5px] font-medium text-[#111111]"
                        >
                          {row.label}
                        </span>
                      </div>

                      <span className="shrink-0 font-mono text-[11px] font-semibold whitespace-nowrap tabular-nums text-[#111111]">
                        {row.primaryFormatted}
                      </span>
                    </div>

                    {/* Proportional Crisp SVG Horizontal Bar */}
                    <svg
                      viewBox="0 0 260 8"
                      aria-hidden="true"
                      className="mt-1.5 h-2 w-full overflow-visible"
                    >
                      <rect
                        x={0}
                        y={0}
                        width={260}
                        height={8}
                        rx={4}
                        fill="#E5E5E3"
                      />
                      {row.widthPct > 0 ? (
                        <rect
                          x={0}
                          y={0}
                          width={Number(((row.widthPct / 100) * 260).toFixed(2))}
                          height={8}
                          rx={4}
                          fill={
                            row.alertFlag
                              ? '#B45309'
                              : rIdx === 0
                                ? '#111111'
                                : '#52525B'
                          }
                        />
                      ) : null}
                    </svg>

                    {/* Stock & Low-Stock Alert Strip */}
                    <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1.5 text-[10px]">
                      <div className="flex items-center gap-2 text-[#666660]">
                        {row.secondaryFormatted ? (
                          <span className="font-mono whitespace-nowrap tabular-nums">
                            {row.secondaryFormatted}
                          </span>
                        ) : null}
                        {row.availableQty !== null ? (
                          <span className="font-mono whitespace-nowrap tabular-nums">
                            Tồn kho: <strong className="text-[#111111]">{row.availableQty}</strong>
                          </span>
                        ) : null}
                      </div>

                      {row.alertFlag ? (
                        <span
                          data-testid="copilot-chart-low-stock-badge"
                          className="inline-flex items-center rounded-full border border-[#B45309]/35 bg-amber-50 px-2 py-0.5 text-[9.5px] font-semibold whitespace-nowrap text-[#B45309]"
                        >
                          ⚠️ {row.alertLabelVi}
                        </span>
                      ) : null}
                    </div>
                  </div>
                );
              })}

              {horizontalRows.length > horizontalPagination.pageSize ? (
                <PaginationBar
                  compact
                  page={horizontalPagination.page}
                  pageSize={horizontalPagination.pageSize}
                  totalItems={horizontalPagination.totalItems}
                  pageSizeOptions={horizontalPagination.pageSizeOptions}
                  onPageChange={horizontalPagination.setPage}
                  onPageSizeChange={horizontalPagination.setPageSize}
                  itemLabel="sản phẩm"
                  className="mt-2 border-t border-[#E5E5E3] pt-2"
                />
              ) : null}
            </div>
          )}
        </div>
      ) : null}

      {/* MODE 2: COMBO_BAR_LINE (Revenue Bars + Gross Profit Line) */}
      {chart.chartType === CopilotChartType.COMBO_BAR_LINE && comboGeometry ? (
        <div className="mt-3">
          {comboGeometry.columns.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[#D4D4D0] bg-[#F6F6F5] px-3 py-4 text-center text-[11px] text-[#666660]">
              Chưa có mốc dữ liệu doanh thu trong kỳ đối chiếu này (0₫).
            </div>
          ) : (
            <div className="rounded-xl border border-[#E5E5E3] bg-[#F6F6F7] p-2.5">
              {/* Interactive Hover / Focus Tooltip Strip */}
              <div
                data-testid="copilot-chart-tooltip"
                aria-live="polite"
                className="mb-1.5 flex min-h-[26px] flex-wrap items-center justify-between gap-x-2.5 gap-y-1 rounded-lg bg-[#111214] px-2.5 py-1 text-[10px] text-white"
              >
                {activeComboCol ? (
                  <>
                    <span className="font-semibold whitespace-nowrap text-zinc-200">
                      {activeComboCol.label}
                    </span>
                    <div className="flex flex-wrap items-center gap-2 font-mono whitespace-nowrap tabular-nums">
                      <span>
                        Doanh thu:{' '}
                        <strong>
                          {formatChartMetricValue(
                            activeComboCol.primaryValue,
                            chart.valueUnit,
                          )}
                        </strong>
                      </span>
                      {comboGeometry.showSecondaryLine &&
                      activeComboCol.secondaryValue !== null ? (
                        <span className="text-emerald-300">
                          Lãi gộp:{' '}
                          <strong>
                            {formatCopilotVnd(activeComboCol.secondaryValue)}
                          </strong>
                        </span>
                      ) : null}
                      {activeComboCol.unitCount !== null ? (
                        <span className="text-zinc-300">
                          Số đơn: <strong>{activeComboCol.unitCount}</strong>
                        </span>
                      ) : null}
                    </div>
                  </>
                ) : (
                  <span className="text-zinc-300">
                    {comboGeometry.allZero
                      ? 'Kỳ này ghi nhận 0₫ · Rê chuột hoặc chạm cột ngày để xem chi tiết'
                      : 'Rê chuột hoặc nhấn vào từng cột ngày để xem Doanh thu & Số đơn'}
                  </span>
                )}
              </div>

              <svg
                viewBox={`0 0 ${comboGeometry.viewWidth} ${comboGeometry.viewHeight}`}
                role="img"
                aria-label={chart.titleVi}
                onMouseLeave={() => setActivePointIdx(null)}
                className="h-auto w-full select-none"
              >
                {/* Y-Axis Gridlines & Labels */}
                {comboGeometry.yTicks.map((tick, tIdx) => (
                  <g key={`ytick-${tIdx}`}>
                    <line
                      x1={comboGeometry.plotLeft}
                      y1={tick.y}
                      x2={comboGeometry.plotRight}
                      y2={tick.y}
                      stroke="#E5E5E3"
                      strokeWidth={1}
                      strokeDasharray={tIdx === comboGeometry.yTicks.length - 1 ? undefined : '3 3'}
                    />
                    <text
                      x={comboGeometry.plotLeft - 5}
                      y={tick.y + 3}
                      textAnchor="end"
                      fill="#666660"
                      fontSize={9}
                      fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                    >
                      {tick.label}
                    </text>
                  </g>
                ))}

                {/* Revenue Bars */}
                {comboGeometry.columns.map((col) => {
                  const isActive = activePointIdx === col.index;
                  return (
                    <g key={`col-${col.index}-${col.key}`}>
                      {isActive ? (
                        <rect
                          x={col.hitX}
                          y={comboGeometry.plotTop}
                          width={col.hitWidth}
                          height={comboGeometry.plotBottom - comboGeometry.plotTop}
                          fill="#111111"
                          fillOpacity={0.06}
                          rx={4}
                        />
                      ) : null}
                      <rect
                        x={col.barX}
                        y={col.barY}
                        width={col.barWidth}
                        height={col.barHeight}
                        rx={Math.min(4, col.barWidth / 2)}
                        fill={
                          comboGeometry.allZero
                            ? '#D4D4D0'
                            : isActive
                              ? '#111111'
                              : '#52525B'
                        }
                      />
                      {col.showXLabel ? (
                        <text
                          x={col.centerX}
                          y={comboGeometry.plotBottom + 14}
                          textAnchor="middle"
                          fill={isActive ? '#111111' : '#666660'}
                          fontWeight={isActive ? 600 : 400}
                          fontSize={8.5}
                          fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                        >
                          {col.label.length > 8 ? col.label.slice(0, 8) : col.label}
                        </text>
                      ) : null}
                    </g>
                  );
                })}

                {/* Secondary Gross Profit Smooth Polyline + Circle Nodes */}
                {comboGeometry.showSecondaryLine &&
                comboGeometry.polylinePoints.length > 0 ? (
                  <g>
                    <polyline
                      fill="none"
                      stroke="#15803D"
                      strokeWidth={2}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      points={comboGeometry.polylinePoints}
                    />
                    {comboGeometry.columns.map((col) =>
                      col.lineY !== null ? (
                        <circle
                          key={`dot-${col.index}-${col.key}`}
                          cx={col.centerX}
                          cy={col.lineY}
                          r={activePointIdx === col.index ? 4.4 : 2.8}
                          fill={activePointIdx === col.index ? '#111111' : '#15803D'}
                          stroke="#FFFFFF"
                          strokeWidth={1.2}
                        />
                      ) : null,
                    )}
                  </g>
                ) : null}

                {/* Accessible Interactive Hit Columns */}
                {comboGeometry.columns.map((col) => (
                  <rect
                    key={`hit-${col.index}-${col.key}`}
                    x={col.hitX}
                    y={comboGeometry.plotTop}
                    width={col.hitWidth}
                    height={comboGeometry.plotBottom - comboGeometry.plotTop + 18}
                    fill="transparent"
                    tabIndex={0}
                    role="button"
                    aria-label={`${col.label}: Doanh thu ${formatChartMetricValue(col.primaryValue, chart.valueUnit)}`}
                    onMouseEnter={() => setActivePointIdx(col.index)}
                    onFocus={() => setActivePointIdx(col.index)}
                    onClick={() => setActivePointIdx(col.index)}
                    className="cursor-pointer outline-none"
                  />
                ))}
              </svg>

              {/* Legend */}
              <div className="mt-1 flex flex-wrap items-center justify-between gap-2 border-t border-[#E5E5E3] pt-1.5 text-[10px] text-[#666660]">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="inline-flex items-center gap-1 whitespace-nowrap">
                    <span className="h-2.5 w-2.5 rounded-xs bg-[#52525B]" />
                    <span>{chart.primaryMetricLabelVi || 'Doanh thu thuần'}</span>
                  </span>
                  {comboGeometry.showSecondaryLine ? (
                    <span className="inline-flex items-center gap-1 whitespace-nowrap">
                      <span className="h-2 w-2 rounded-full bg-[#15803D]" />
                      <span>{chart.secondaryMetricLabelVi || 'Lãi gộp'}</span>
                    </span>
                  ) : null}
                </div>
                {comboGeometry.allZero ? (
                  <span className="font-mono text-[9.5px] whitespace-nowrap tabular-nums text-[#666660]">
                    0₫ phát sinh
                  </span>
                ) : null}
              </div>
            </div>
          )}
        </div>
      ) : null}

      {/* MODE 3: WATERFALL_PNL (4-Tier P&L Stepped Waterfall) */}
      {chart.chartType === CopilotChartType.WATERFALL_PNL && waterfallGeometry ? (
        <div className="mt-3">
          {waterfallGeometry.steps.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[#D4D4D0] bg-[#F6F6F5] px-3 py-4 text-center text-[11px] text-[#666660]">
              Chưa có dữ liệu thác lợi nhuận trong kỳ đối chiếu này (0₫).
            </div>
          ) : (
            <div className="rounded-xl border border-[#E5E5E3] bg-[#F6F6F7] p-2.5">
              {/* Interactive Waterfall Tooltip */}
              <div
                data-testid="copilot-chart-tooltip"
                aria-live="polite"
                className="mb-1.5 flex min-h-[26px] flex-wrap items-center justify-between gap-2 rounded-lg bg-[#111214] px-2.5 py-1 text-[10px] text-white"
              >
                {activeWaterfallStep ? (
                  <>
                    <span className="font-semibold whitespace-nowrap text-zinc-200">
                      {activeWaterfallStep.label}
                    </span>
                    <span className="font-mono whitespace-nowrap tabular-nums">
                      <strong>{activeWaterfallStep.valueFormatted}</strong> (
                      {activeWaterfallStep.pctOfBaseFormatted} GMV)
                    </span>
                  </>
                ) : (
                  <span className="text-zinc-300">
                    Thác P&amp;L · Chạm từng tầng để đối chiếu tỷ trọng trên GMV
                  </span>
                )}
              </div>

              <svg
                viewBox={`0 0 ${waterfallGeometry.viewWidth} ${waterfallGeometry.viewHeight}`}
                role="img"
                aria-label={chart.titleVi}
                onMouseLeave={() => setActivePointIdx(null)}
                className="h-auto w-full select-none"
              >
                <line
                  x1={14}
                  y1={waterfallGeometry.zeroY}
                  x2={waterfallGeometry.viewWidth - 14}
                  y2={waterfallGeometry.zeroY}
                  stroke="#D4D4D0"
                  strokeWidth={1}
                />

                {waterfallGeometry.steps.map((step) => {
                  const isActive = activePointIdx === step.index;
                  return (
                    <g key={`step-${step.index}-${step.key}`}>
                      {step.connectorFromX !== null && step.connectorY !== null ? (
                        <line
                          x1={step.connectorFromX}
                          y1={step.connectorY}
                          x2={step.barX}
                          y2={step.topY}
                          stroke="#A1A1AA"
                          strokeWidth={1}
                          strokeDasharray="3 2"
                        />
                      ) : null}

                      <rect
                        x={step.barX}
                        y={step.barY}
                        width={step.barWidth}
                        height={step.barHeight}
                        rx={5}
                        fill={step.fillHex}
                        fillOpacity={isActive ? 1 : 0.9}
                        stroke={isActive ? '#111111' : 'none'}
                        strokeWidth={isActive ? 1.5 : 0}
                      />

                      <text
                        x={step.centerX}
                        y={Math.max(12, step.barY - 5)}
                        textAnchor="middle"
                        fill="#111111"
                        fontSize={8.5}
                        fontWeight={600}
                        fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
                      >
                        {step.valueFormatted}
                      </text>

                      <text
                        x={step.centerX}
                        y={waterfallGeometry.zeroY + 15}
                        textAnchor="middle"
                        fill="#666660"
                        fontSize={8.5}
                        fontWeight={isActive ? 600 : 500}
                      >
                        {step.label.length > 14
                          ? `${step.label.slice(0, 13)}…`
                          : step.label}
                      </text>

                      <rect
                        x={step.barX - 6}
                        y={16}
                        width={step.barWidth + 12}
                        height={waterfallGeometry.viewHeight - 24}
                        fill="transparent"
                        tabIndex={0}
                        role="button"
                        aria-label={`${step.label}: ${step.valueFormatted}`}
                        onMouseEnter={() => setActivePointIdx(step.index)}
                        onFocus={() => setActivePointIdx(step.index)}
                        onClick={() => setActivePointIdx(step.index)}
                        className="cursor-pointer outline-none"
                      />
                    </g>
                  );
                })}
              </svg>
            </div>
          )}
        </div>
      ) : null}
    </section>
  );
}
