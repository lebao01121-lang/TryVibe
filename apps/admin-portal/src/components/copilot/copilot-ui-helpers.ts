import {
  AdminAiProposalStatus,
  AdminAiProposalType,
  ChatHitlStatus,
  CopilotActionCardStatus,
  CopilotActionCardType,
  CopilotChartPayloadSchema,
  CopilotChartType,
  CopilotChartValueUnit,
  CopilotGroundingStatus,
  Role,
  formatRoleLabelVi,
  isLayer5RestrictedFieldKey,
  type AdminAiProposalEditableField,
  type AdminAiProposalEditableFieldInputType,
  type AdminAiProposalImpactMetric,
  type ChatMessageDto,
  type ChatSessionDetailDto,
  type CopilotActionCard,
  type CopilotChartPayload,
  type CopilotChartSeriesPoint,
  type CopilotChartSummaryKpi,
  type CopilotChartTone,
} from '@atelier/contracts';
import { escapeCsvCell } from '@/lib/api-client';
import {
  asFiniteNumber,
  asNullableStr as asNonEmptyStr,
  asRecord,
  foldVietnamese,
  formatIntegerVi,
  formatVnd,
} from '@/lib/admin-format';

// ============================================================================
// 1. Opening Quick Action Chips (4 Battle-Tested Operational Prompts)
// ============================================================================

export interface CopilotPromptChip {
  readonly label: string;
  readonly prompt: string;
}

export const ADMIN_COPILOT_OPENING_PROMPT_CHIPS: readonly CopilotPromptChip[] = [
  {
    label: '📊 Biểu đồ doanh thu tuần vừa rồi',
    prompt: 'Xuất biểu đồ doanh thu tuần vừa rồi',
  },
  {
    label: '🔥 Top bán chạy 3 ngày gần đây',
    prompt: 'Trong 3 ngày gần đây sản phẩm nào bán chạy nhất?',
  },
  {
    label: '📦 Đề xuất nhập bù mẫu sắp hết',
    prompt: 'Đề xuất nhập bù các mẫu bán chạy sắp hết tồn kho',
  },
  {
    label: '⚠️ Điểm nghẽn đơn & RMA chờ duyệt',
    prompt: 'Báo cáo điểm nghẽn đơn trễ SLA và RMA chờ duyệt đầu ca',
  },
] as const;

export function getOpeningCopilotPromptChips(): CopilotPromptChip[] {
  return [...ADMIN_COPILOT_OPENING_PROMPT_CHIPS];
}

// ============================================================================
// 2. Formatting & Layer-5 Cost Sensitivity Helpers
// ============================================================================

export const UTF8_BOM = '\uFEFF';

export function formatCopilotVnd(amount: number): string {
  return formatVnd(Number.isFinite(amount) ? amount : 0, '0₫');
}

export function formatCompactAxisVnd(amount: number): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  if (safe === 0) return '0₫';
  const sign = safe < 0 ? '-' : '';
  const abs = Math.abs(safe);
  if (abs >= 1_000_000_000) {
    const v = (abs / 1_000_000_000).toFixed(abs >= 10_000_000_000 ? 0 : 1);
    return `${sign}${v.replace(/\.0$/, '').replace('.', ',')}tỷ`;
  }
  if (abs >= 1_000_000) {
    const v = (abs / 1_000_000).toFixed(abs >= 100_000_000 ? 0 : 1);
    return `${sign}${v.replace(/\.0$/, '').replace('.', ',')}tr`;
  }
  if (abs >= 1_000) {
    const v = Math.round(abs / 1_000);
    return `${sign}${v}k`;
  }
  return `${sign}${Math.round(abs)}₫`;
}

export function formatChartMetricValue(
  value: number,
  unit: CopilotChartValueUnit,
): string {
  const safe = Number.isFinite(value) ? value : 0;
  switch (unit) {
    case CopilotChartValueUnit.VND:
      return formatCopilotVnd(safe);
    case CopilotChartValueUnit.PERCENT:
      return `${safe.toFixed(1).replace('.', ',')}%`;
    case CopilotChartValueUnit.QUANTITY:
    default:
      return `${formatIntegerVi(safe)} sp`;
  }
}

export function formatSignedDeltaPct(deltaPct: number): string {
  const safe = Number.isFinite(deltaPct) ? deltaPct : 0;
  const prefix = safe > 0 ? '+' : '';
  return `${prefix}${safe.toFixed(1).replace('.', ',')}%`;
}

function foldAsciiLower(text: string): string {
  return foldVietnamese(text);
}

const COST_SENSITIVE_VI_PATTERNS: readonly RegExp[] = [
  /\bgia\s*von\b/,
  /\bgia\s*nhap\b/,
  /\bdon\s*gia\s*nhap\b/,
  /\bchi\s*phi\s*nhap\b/,
  /\btong\s*tien\s*nhap\b/,
  /\bvon\s*nhap\b/,
  /\bwac\b/,
  /\bcogs\b/,
  /\blai\s*gop\b/,
  /\bloi\s*nhuan\s*gop\b/,
  /\blai\s*dong\s*gop\b/,
  /\bloi\s*nhuan\s*dong\s*gop\b/,
  /\bbien\s*lai\b/,
  /\bbien\s*gop\b/,
  /\bbien\s*loi\s*nhuan\b/,
  /\bgmroi\b/,
  /\bland(?:ed)?\s*cost\b/,
  /\bgross\s*profit\b/,
  /\bgross\s*margin\b/,
  /\bcontribution\s*margin\b/,
];

export function isCostSensitiveLabelOrKey(
  raw: string | null | undefined,
): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (isLayer5RestrictedFieldKey(trimmed)) {
    return true;
  }
  const folded = foldAsciiLower(trimmed);
  return COST_SENSITIVE_VI_PATTERNS.some((re) => re.test(folded));
}

export function sanitizeSummaryKpisForRbac(
  kpis: readonly CopilotChartSummaryKpi[],
  isCostHidden: boolean,
): CopilotChartSummaryKpi[] {
  if (!isCostHidden) {
    return [...kpis];
  }
  return kpis.filter((kpi) => !isCostSensitiveLabelOrKey(kpi.labelVi));
}

// ============================================================================
// 3. UTF-8 BOM CSV Exporter for Excel Vietnamese Compatibility
// ============================================================================

export { escapeCsvCell };

export function sanitizeCsvFilename(rawName?: string | null): string {
  const cleaned = (rawName ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  if (!cleaned) return 'tryvibe-admin-bi.csv';
  return cleaned.toLowerCase().endsWith('.csv') ? cleaned : `${cleaned}.csv`;
}

export function buildCopilotChartCsvContent(
  chart: CopilotChartPayload,
  canSeeCost: boolean,
): string {
  const isCostHidden = Boolean(chart.costDataRedacted || !canSeeCost);
  const rows: Array<Array<string | number>> = [];

  if (chart.chartType === CopilotChartType.HORIZONTAL_BAR) {
    const showSecondary =
      Boolean(chart.secondaryMetricLabelVi) &&
      !(isCostHidden && isCostSensitiveLabelOrKey(chart.secondaryMetricLabelVi));

    const header: Array<string | number> = [
      'Hạng',
      'Sản phẩm / SKU',
      chart.primaryMetricLabelVi,
    ];
    if (showSecondary && chart.secondaryMetricLabelVi) {
      header.push(chart.secondaryMetricLabelVi);
    }
    header.push('Tồn kho hiện tại', 'Cảnh báo tồn');
    rows.push(header);

    const dedupedPoints = dedupeHorizontalBarPoints(chart.points, chart.valueUnit);
    dedupedPoints.forEach((pt, idx) => {
      const line: Array<string | number> = [
        `#${idx + 1}`,
        pt.label,
        Number.isFinite(pt.primaryValue) ? pt.primaryValue : 0,
      ];
      if (showSecondary && chart.secondaryMetricLabelVi) {
        line.push(
          pt.secondaryValue != null && Number.isFinite(pt.secondaryValue)
            ? pt.secondaryValue
            : '',
        );
      }
      line.push(
        pt.availableQty != null && Number.isFinite(pt.availableQty)
          ? pt.availableQty
          : '',
        pt.alertFlag ? pt.badgeVi || 'Sắp hết tồn' : 'Bình thường',
      );
      rows.push(line);
    });
  } else if (chart.chartType === CopilotChartType.WATERFALL_PNL) {
    rows.push(['Tầng P&L', chart.primaryMetricLabelVi || 'Giá trị (VND)']);
    for (const pt of chart.points) {
      if (isCostHidden && (isCostSensitiveLabelOrKey(pt.label) || isCostSensitiveLabelOrKey(pt.key))) {
        continue;
      }
      rows.push([
        pt.label,
        Number.isFinite(pt.primaryValue) ? pt.primaryValue : 0,
      ]);
    }
  } else {
    const showSecondary =
      !isCostHidden &&
      chart.points.some(
        (p) => typeof p.secondaryValue === 'number' && Number.isFinite(p.secondaryValue),
      );
    const header: Array<string | number> = [
      'Mốc thời gian',
      chart.primaryMetricLabelVi || 'Doanh thu thuần (VND)',
    ];
    if (showSecondary) {
      header.push(chart.secondaryMetricLabelVi || 'Lãi gộp (VND)');
    }
    header.push('Số đơn hợp lệ');
    rows.push(header);

    for (const pt of chart.points) {
      const line: Array<string | number> = [
        pt.label,
        Number.isFinite(pt.primaryValue) ? pt.primaryValue : 0,
      ];
      if (showSecondary) {
        line.push(
          pt.secondaryValue != null && Number.isFinite(pt.secondaryValue)
            ? pt.secondaryValue
            : 0,
        );
      }
      line.push(
        pt.unitCount != null && Number.isFinite(pt.unitCount)
          ? pt.unitCount
          : 0,
      );
      rows.push(line);
    }
  }

  const csvBody = rows
    .map((cols) => cols.map((cell) => escapeCsvCell(cell)).join(','))
    .join('\r\n');
  return `${UTF8_BOM}${csvBody}`;
}

// ============================================================================
// 4. SVG Chart Geometry Builders (Zero-Division Safe for 0₫ Periods)
// ============================================================================

function allocateUniqueKey(
  rawKey: string | null | undefined,
  fallbackPrefix: string,
  idx: number,
  seen: Set<string>,
): string {
  const base = rawKey?.trim() || `${fallbackPrefix}-${idx}`;
  let candidate = base;
  let seq = idx || 1;
  while (seen.has(candidate)) {
    candidate = `${base}-${seq}`;
    seq += 1;
  }
  seen.add(candidate);
  return candidate;
}

function dedupeHorizontalBarPoints(
  points: readonly CopilotChartSeriesPoint[],
  valueUnit: CopilotChartValueUnit,
): CopilotChartSeriesPoint[] {
  const byKey = new Map<string, CopilotChartSeriesPoint>();
  const merged: CopilotChartSeriesPoint[] = [];
  let didMerge = false;

  for (const pt of points) {
    const safePrimary = Number.isFinite(pt.primaryValue) ? Math.max(0, pt.primaryValue) : 0;
    const trimmedKey = pt.key?.trim() ?? '';
    if (!trimmedKey) {
      merged.push({ ...pt, primaryValue: safePrimary });
      continue;
    }
    const normKey = trimmedKey.toUpperCase();
    const prev = byKey.get(normKey);
    if (!prev) {
      const clone: CopilotChartSeriesPoint = {
        ...pt,
        key: trimmedKey,
        primaryValue: safePrimary,
      };
      byKey.set(normKey, clone);
      merged.push(clone);
      continue;
    }

    didMerge = true;
    prev.primaryValue =
      valueUnit === CopilotChartValueUnit.PERCENT
        ? Math.max(prev.primaryValue, safePrimary)
        : prev.primaryValue + safePrimary;

    if (typeof pt.secondaryValue === 'number' && Number.isFinite(pt.secondaryValue)) {
      const baseSec =
        typeof prev.secondaryValue === 'number' && Number.isFinite(prev.secondaryValue)
          ? prev.secondaryValue
          : 0;
      prev.secondaryValue = baseSec + pt.secondaryValue;
    }
    if (typeof pt.tertiaryValue === 'number' && Number.isFinite(pt.tertiaryValue)) {
      const baseTer =
        typeof prev.tertiaryValue === 'number' && Number.isFinite(prev.tertiaryValue)
          ? prev.tertiaryValue
          : 0;
      prev.tertiaryValue = baseTer + pt.tertiaryValue;
    }
    if (typeof pt.unitCount === 'number' && Number.isFinite(pt.unitCount)) {
      const baseUnits =
        typeof prev.unitCount === 'number' && Number.isFinite(prev.unitCount)
          ? prev.unitCount
          : 0;
      prev.unitCount = baseUnits + pt.unitCount;
    }
    if (typeof pt.availableQty === 'number' && Number.isFinite(pt.availableQty)) {
      // shortcut: historical points lack warehouseCode, take max availableQty to avoid doubling pre-aggregated stockMap totals; upgrade if per-warehouse series are introduced
      const nextAvail = Math.max(0, Math.round(pt.availableQty));
      prev.availableQty =
        typeof prev.availableQty === 'number' && Number.isFinite(prev.availableQty)
          ? Math.max(Math.max(0, Math.round(prev.availableQty)), nextAvail)
          : nextAvail;
    }
    prev.alertFlag = Boolean(prev.alertFlag || pt.alertFlag);
    if (!prev.badgeVi?.trim() && pt.badgeVi?.trim()) {
      prev.badgeVi = pt.badgeVi.trim();
    }
  }

  if (didMerge) {
    merged.sort((a, b) => b.primaryValue - a.primaryValue);
  }
  return merged;
}

export interface HorizontalBarRowModel {
  key: string;
  rank: number;
  label: string;
  primaryValue: number;
  primaryFormatted: string;
  secondaryFormatted: string | null;
  availableQty: number | null;
  alertFlag: boolean;
  alertLabelVi: string;
  widthPct: number;
}

export function computeHorizontalBarRows(
  chart: CopilotChartPayload,
  canSeeCost: boolean,
): HorizontalBarRowModel[] {
  const isCostHidden = Boolean(chart.costDataRedacted || !canSeeCost);
  const secondaryIsCost = isCostSensitiveLabelOrKey(chart.secondaryMetricLabelVi);
  const allowSecondary = Boolean(chart.secondaryMetricLabelVi) && !(isCostHidden && secondaryIsCost);
  const points = dedupeHorizontalBarPoints(chart.points, chart.valueUnit);

  const maxPrimary = points.reduce((acc, pt) => {
    const val = Number.isFinite(pt.primaryValue) ? Math.max(0, pt.primaryValue) : 0;
    return val > acc ? val : acc;
  }, 0);

  const seenKeys = new Set<string>();
  return points.map((pt, idx) => {
    const safePrimary = Number.isFinite(pt.primaryValue) ? Math.max(0, pt.primaryValue) : 0;
    const widthPct =
      maxPrimary > 0 && safePrimary > 0
        ? Math.min(100, Math.max(4, Number(((safePrimary / maxPrimary) * 100).toFixed(2))))
        : 0;

    let secondaryFormatted: string | null = null;
    if (
      allowSecondary &&
      typeof pt.secondaryValue === 'number' &&
      Number.isFinite(pt.secondaryValue)
    ) {
      const secUnit =
        chart.valueUnit === CopilotChartValueUnit.QUANTITY
          ? CopilotChartValueUnit.VND
          : CopilotChartValueUnit.QUANTITY;
      secondaryFormatted = formatChartMetricValue(pt.secondaryValue, secUnit);
    }

    return {
      key: allocateUniqueKey(pt.key, 'hbar', idx, seenKeys),
      rank: idx + 1,
      label: pt.label,
      primaryValue: safePrimary,
      primaryFormatted: formatChartMetricValue(safePrimary, chart.valueUnit),
      secondaryFormatted,
      availableQty:
        typeof pt.availableQty === 'number' && Number.isFinite(pt.availableQty)
          ? Math.max(0, Math.round(pt.availableQty))
          : null,
      alertFlag: Boolean(pt.alertFlag),
      alertLabelVi: pt.badgeVi?.trim() || 'Sắp hết tồn',
      widthPct,
    };
  });
}

export interface ComboBarLinePointGeometry {
  index: number;
  key: string;
  label: string;
  primaryValue: number;
  secondaryValue: number | null;
  unitCount: number | null;
  centerX: number;
  barX: number;
  barY: number;
  barWidth: number;
  barHeight: number;
  lineY: number | null;
  hitX: number;
  hitWidth: number;
  showXLabel: boolean;
}

export interface ComboBarLineGeometry {
  viewWidth: number;
  viewHeight: number;
  plotLeft: number;
  plotRight: number;
  plotTop: number;
  plotBottom: number;
  zeroY: number;
  allZero: boolean;
  showSecondaryLine: boolean;
  yTicks: Array<{ value: number; y: number; label: string }>;
  polylinePoints: string;
  columns: ComboBarLinePointGeometry[];
}

export function computeComboBarLineGeometry(
  chart: CopilotChartPayload,
  canSeeCost: boolean,
): ComboBarLineGeometry {
  const viewWidth = 360;
  const viewHeight = 192;
  const padLeft = 46;
  const padRight = 12;
  const padTop = 18;
  const padBottom = 32;
  const plotWidth = viewWidth - padLeft - padRight;
  const plotHeight = viewHeight - padTop - padBottom;
  const plotBottom = padTop + plotHeight;

  const isCostHidden = Boolean(chart.costDataRedacted || !canSeeCost);
  const showSecondaryLine =
    !isCostHidden &&
    chart.points.some(
      (p) => typeof p.secondaryValue === 'number' && Number.isFinite(p.secondaryValue),
    );

  if (chart.points.length === 0) {
    return {
      viewWidth,
      viewHeight,
      plotLeft: padLeft,
      plotRight: viewWidth - padRight,
      plotTop: padTop,
      plotBottom,
      zeroY: plotBottom,
      allZero: true,
      showSecondaryLine: false,
      yTicks: [{ value: 0, y: plotBottom, label: '0₫' }],
      polylinePoints: '',
      columns: [],
    };
  }

  const allValues: number[] = [0];
  for (const pt of chart.points) {
    const pVal = Number.isFinite(pt.primaryValue) ? pt.primaryValue : 0;
    allValues.push(pVal);
    if (
      showSecondaryLine &&
      typeof pt.secondaryValue === 'number' &&
      Number.isFinite(pt.secondaryValue)
    ) {
      allValues.push(pt.secondaryValue);
    }
  }

  const rawMax = Math.max(...allValues);
  const rawMin = Math.min(...allValues);
  const allZero = rawMax === 0 && rawMin === 0;

  const maxVal = allZero ? 1 : rawMax > 0 ? rawMax * 1.08 : 1;
  const minVal = allZero ? 0 : rawMin < 0 ? rawMin * 1.08 : 0;
  const span = Math.max(maxVal - minVal, 1);

  const valueToY = (val: number): number => {
    const clamped = Number.isFinite(val) ? val : 0;
    const ratio = (maxVal - clamped) / span;
    return Number((padTop + ratio * plotHeight).toFixed(2));
  };

  const zeroY = allZero ? plotBottom : valueToY(0);

  const yTicks = allZero
    ? [
        { value: 0, y: padTop + plotHeight * 0.5, label: '0₫' },
        { value: 0, y: plotBottom, label: '0₫' },
      ]
    : [
        { value: rawMax, y: valueToY(rawMax), label: formatCompactAxisVnd(rawMax) },
        {
          value: rawMax / 2,
          y: valueToY(rawMax / 2),
          label: formatCompactAxisVnd(rawMax / 2),
        },
        { value: 0, y: zeroY, label: '0₫' },
      ];

  const count = chart.points.length;
  const slotWidth = plotWidth / Math.max(count, 1);
  const barWidth = Math.min(28, Math.max(6, Number((slotWidth * 0.54).toFixed(2))));
  const labelStride = count <= 8 ? 1 : Math.ceil(count / 6);

  const lineCoords: string[] = [];
  const seenKeys = new Set<string>();
  const columns: ComboBarLinePointGeometry[] = chart.points.map((pt, idx) => {
    const pVal = Number.isFinite(pt.primaryValue) ? pt.primaryValue : 0;
    const sVal =
      showSecondaryLine &&
      typeof pt.secondaryValue === 'number' &&
      Number.isFinite(pt.secondaryValue)
        ? pt.secondaryValue
        : null;

    const hitX = Number((padLeft + idx * slotWidth).toFixed(2));
    const centerX = Number((hitX + slotWidth / 2).toFixed(2));
    const barX = Number((centerX - barWidth / 2).toFixed(2));

    let barY: number;
    let barHeight: number;
    if (allZero || pVal === 0) {
      barHeight = 2;
      barY = Number((zeroY - 2).toFixed(2));
    } else if (pVal > 0) {
      const topY = valueToY(pVal);
      barY = topY;
      barHeight = Math.max(2.5, Number((zeroY - topY).toFixed(2)));
    } else {
      const bottomY = valueToY(pVal);
      barY = zeroY;
      barHeight = Math.max(2.5, Number((bottomY - zeroY).toFixed(2)));
    }

    const lineY = sVal !== null ? (allZero && sVal === 0 ? zeroY : valueToY(sVal)) : null;
    if (lineY !== null) {
      lineCoords.push(`${centerX},${lineY}`);
    }

    const showXLabel = idx === 0 || idx === count - 1 || idx % labelStride === 0;

    return {
      index: idx,
      key: allocateUniqueKey(pt.key, 'cbl', idx, seenKeys),
      label: pt.label,
      primaryValue: pVal,
      secondaryValue: sVal,
      unitCount:
        typeof pt.unitCount === 'number' && Number.isFinite(pt.unitCount)
          ? Math.max(0, Math.round(pt.unitCount))
          : null,
      centerX,
      barX,
      barY,
      barWidth,
      barHeight,
      lineY,
      hitX,
      hitWidth: Number(slotWidth.toFixed(2)),
      showXLabel,
    };
  });

  return {
    viewWidth,
    viewHeight,
    plotLeft: padLeft,
    plotRight: viewWidth - padRight,
    plotTop: padTop,
    plotBottom,
    zeroY,
    allZero,
    showSecondaryLine,
    yTicks,
    polylinePoints: lineCoords.join(' '),
    columns,
  };
}

export interface WaterfallStepGeometry {
  index: number;
  key: string;
  label: string;
  value: number;
  valueFormatted: string;
  pctOfBaseFormatted: string;
  fillHex: string;
  barX: number;
  barY: number;
  barWidth: number;
  barHeight: number;
  centerX: number;
  topY: number;
  connectorFromX: number | null;
  connectorY: number | null;
}

export interface WaterfallPnlGeometry {
  viewWidth: number;
  viewHeight: number;
  zeroY: number;
  allZero: boolean;
  steps: WaterfallStepGeometry[];
}

export function computeWaterfallPnlGeometry(
  chart: CopilotChartPayload,
  canSeeCost: boolean,
): WaterfallPnlGeometry {
  const viewWidth = 360;
  const viewHeight = 196;
  const padLeft = 18;
  const padRight = 18;
  const padTop = 26;
  const padBottom = 38;
  const plotWidth = viewWidth - padLeft - padRight;
  const plotHeight = viewHeight - padTop - padBottom;
  const plotBottom = padTop + plotHeight;

  const isCostHidden = Boolean(chart.costDataRedacted || !canSeeCost);
  const filteredPoints = chart.points.filter((pt) => {
    if (!isCostHidden) return true;
    return !isCostSensitiveLabelOrKey(pt.label) && !isCostSensitiveLabelOrKey(pt.key);
  });

  if (filteredPoints.length === 0) {
    return {
      viewWidth,
      viewHeight,
      zeroY: plotBottom,
      allZero: true,
      steps: [],
    };
  }

  const values = filteredPoints.map((p) =>
    Number.isFinite(p.primaryValue) ? p.primaryValue : 0,
  );
  const rawMax = Math.max(0, ...values);
  const rawMin = Math.min(0, ...values);
  const allZero = rawMax === 0 && rawMin === 0;

  const maxVal = allZero ? 1 : rawMax > 0 ? rawMax * 1.12 : 1;
  const minVal = allZero ? 0 : rawMin < 0 ? rawMin * 1.12 : 0;
  const span = Math.max(maxVal - minVal, 1);

  const valueToY = (val: number): number =>
    Number((padTop + ((maxVal - val) / span) * plotHeight).toFixed(2));

  const zeroY = allZero ? plotBottom : valueToY(0);
  const baseGmv = values[0] && values[0] > 0 ? values[0] : rawMax;

  const palette = ['#111111', '#52525B', '#15803D', '#3F3F46'];
  const count = filteredPoints.length;
  const slotWidth = plotWidth / count;
  const barWidth = Math.min(54, Math.max(24, Number((slotWidth * 0.62).toFixed(2))));

  let prevBarRightX: number | null = null;
  let prevTopY: number | null = null;
  const seenKeys = new Set<string>();

  const steps: WaterfallStepGeometry[] = filteredPoints.map((pt, idx) => {
    const val = values[idx] ?? 0;
    const centerX = Number((padLeft + idx * slotWidth + slotWidth / 2).toFixed(2));
    const barX = Number((centerX - barWidth / 2).toFixed(2));

    let barY: number;
    let barHeight: number;
    let topY: number;
    if (allZero || val === 0) {
      barHeight = 2.5;
      barY = Number((zeroY - 2.5).toFixed(2));
      topY = barY;
    } else if (val > 0) {
      topY = valueToY(val);
      barY = topY;
      barHeight = Math.max(3, Number((zeroY - topY).toFixed(2)));
    } else {
      const bottomY = valueToY(val);
      barY = zeroY;
      barHeight = Math.max(3, Number((bottomY - zeroY).toFixed(2)));
      topY = bottomY;
    }

    const fillHex = val < 0 ? '#C81E1E' : (palette[idx % palette.length] ?? '#52525B');
    const pct =
      baseGmv > 0
        ? `${((val / baseGmv) * 100).toFixed(1).replace('.', ',')}%`
        : '0,0%';

    const connectorFromX = prevBarRightX;
    const connectorY = prevTopY;
    prevBarRightX = Number((barX + barWidth).toFixed(2));
    prevTopY = topY;

    return {
      index: idx,
      key: allocateUniqueKey(pt.key, 'wf', idx, seenKeys),
      label: pt.label,
      value: val,
      valueFormatted: formatChartMetricValue(val, chart.valueUnit),
      pctOfBaseFormatted: pct,
      fillHex,
      barX,
      barY,
      barWidth,
      barHeight,
      centerX,
      topY,
      connectorFromX,
      connectorY,
    };
  });

  return {
    viewWidth,
    viewHeight,
    zeroY,
    allZero,
    steps,
  };
}

// ============================================================================
// 5. HITL Governance Proposal Card Normalization, RBAC & Field Validation
// ============================================================================

const ADMIN_HITL_PROPOSAL_CARD_TYPE_SET: ReadonlySet<string> = new Set([
  CopilotActionCardType.ADMIN_HITL_PROPOSAL,
  CopilotActionCardType.ADMIN_RESTOCK_PO_PROPOSAL,
  CopilotActionCardType.ADMIN_STOCK_TRANSFER_PROPOSAL,
  CopilotActionCardType.ADMIN_PROMOTION_PROPOSAL,
  CopilotActionCardType.ADMIN_RMA_REFUND_PROPOSAL,
  CopilotActionCardType.ADMIN_CATALOG_RAG_PROPOSAL,
]);

const ADMIN_HITL_PROPOSAL_STATUS_SET: ReadonlySet<string> = new Set([
  CopilotActionCardStatus.PENDING_ADMIN_APPROVAL,
  CopilotActionCardStatus.APPROVED_EXECUTED,
  CopilotActionCardStatus.REJECTED_BY_ADMIN,
  CopilotActionCardStatus.EXPIRED,
]);

export function isAdminHitlProposalCard(card: CopilotActionCard): boolean {
  if (ADMIN_HITL_PROPOSAL_CARD_TYPE_SET.has(card.type)) {
    return true;
  }
  if (card.proposalId && card.proposalId.trim().length > 0) {
    return true;
  }
  const payloadProposalId = asNonEmptyStr(card.payload?.proposalId);
  if (payloadProposalId) {
    return true;
  }
  if (ADMIN_HITL_PROPOSAL_STATUS_SET.has(card.status)) {
    return true;
  }
  const rawStatus = asNonEmptyStr(
    (card as CopilotActionCard & { rawStatus?: unknown }).rawStatus,
  );
  if (rawStatus && ADMIN_HITL_PROPOSAL_STATUS_SET.has(rawStatus.toUpperCase())) {
    return true;
  }
  return false;
}

export function inferAdminProposalType(
  card: CopilotActionCard,
): AdminAiProposalType | null {
  const candidates = [
    card.proposalType,
    asNonEmptyStr(card.payload?.proposalType),
    asNonEmptyStr(card.payload?.proposal_type),
  ];
  const validTypes = new Set<string>(Object.values(AdminAiProposalType));
  for (const cand of candidates) {
    if (cand && validTypes.has(cand.toUpperCase())) {
      return cand.toUpperCase() as AdminAiProposalType;
    }
  }

  switch (card.type) {
    case CopilotActionCardType.ADMIN_RESTOCK_PO_PROPOSAL:
      return AdminAiProposalType.RESTOCK_PO;
    case CopilotActionCardType.ADMIN_STOCK_TRANSFER_PROPOSAL:
      return AdminAiProposalType.STOCK_TRANSFER;
    case CopilotActionCardType.ADMIN_PROMOTION_PROPOSAL:
      return AdminAiProposalType.PROMOTION_CLEARANCE;
    case CopilotActionCardType.ADMIN_RMA_REFUND_PROPOSAL:
      return AdminAiProposalType.RMA_REFUND_RESOLUTION;
    case CopilotActionCardType.ADMIN_CATALOG_RAG_PROPOSAL:
      return AdminAiProposalType.CATALOG_OR_RAG_GOVERNANCE;
    default:
      return null;
  }
}

export const PROPOSAL_TYPE_LABELS_VI: Readonly<
  Record<AdminAiProposalType, string>
> = {
  [AdminAiProposalType.RESTOCK_PO]: 'Đề xuất Nhập hàng NCC',
  [AdminAiProposalType.STOCK_TRANSFER]: 'Đề xuất Luân chuyển kho',
  [AdminAiProposalType.PROMOTION_CLEARANCE]: 'Đề xuất Khuyến mãi / Xả tồn',
  [AdminAiProposalType.RMA_REFUND_RESOLUTION]: 'Đề xuất Xử lý Đổi trả & Hoàn tiền',
  [AdminAiProposalType.CATALOG_OR_RAG_GOVERNANCE]:
    'Đề xuất Kiểm soát Danh mục & Tri thức',
};

export interface ProposalRoleAuthorization {
  allowed: boolean;
  requiredRolesVi: string;
  reasonVi: string | null;
}

export function checkProposalRoleAuthorization(
  activeRoleOrRoles: Role | readonly Role[],
  proposalType: AdminAiProposalType | null,
): ProposalRoleAuthorization {
  const rolesList: readonly Role[] = Array.isArray(activeRoleOrRoles)
    ? activeRoleOrRoles
    : [activeRoleOrRoles];
  const roleLabel =
    rolesList.length > 0
      ? rolesList.map((r) => formatRoleLabelVi(r)).join(' / ')
      : formatRoleLabelVi(Role.CUSTOMER);
  const hasSuperAdmin = rolesList.includes(Role.SUPER_ADMIN);
  const hasWarehouse = rolesList.includes(Role.WAREHOUSE_MANAGER);
  const hasCatalogAi = rolesList.includes(Role.CATALOG_AI_OPERATOR);

  if (!hasSuperAdmin && !hasWarehouse && !hasCatalogAi) {
    const requiredVi =
      proposalType === AdminAiProposalType.RESTOCK_PO ||
      proposalType === AdminAiProposalType.STOCK_TRANSFER
        ? `${formatRoleLabelVi(Role.SUPER_ADMIN)} hoặc ${formatRoleLabelVi(Role.WAREHOUSE_MANAGER)}`
        : proposalType === AdminAiProposalType.CATALOG_OR_RAG_GOVERNANCE ||
            proposalType === AdminAiProposalType.PROMOTION_CLEARANCE
          ? `${formatRoleLabelVi(Role.SUPER_ADMIN)} hoặc ${formatRoleLabelVi(Role.CATALOG_AI_OPERATOR)}`
          : formatRoleLabelVi(Role.SUPER_ADMIN);
    return {
      allowed: false,
      requiredRolesVi: requiredVi,
      reasonVi: `Vai trò ${roleLabel} không có quyền phê duyệt thực thi đề xuất này (yêu cầu: ${requiredVi}).`,
    };
  }

  switch (proposalType) {
    case AdminAiProposalType.RESTOCK_PO:
    case AdminAiProposalType.STOCK_TRANSFER: {
      const allowed = hasSuperAdmin || hasWarehouse;
      const requiredVi = `${formatRoleLabelVi(Role.SUPER_ADMIN)} hoặc ${formatRoleLabelVi(Role.WAREHOUSE_MANAGER)}`;
      return {
        allowed,
        requiredRolesVi: requiredVi,
        reasonVi: allowed
          ? null
          : `Vai trò ${roleLabel} không có quyền duyệt nghiệp vụ kho/nhập hàng (yêu cầu: ${requiredVi}).`,
      };
    }
    case AdminAiProposalType.CATALOG_OR_RAG_GOVERNANCE:
    case AdminAiProposalType.PROMOTION_CLEARANCE: {
      const allowed = hasSuperAdmin || hasCatalogAi;
      const requiredVi = `${formatRoleLabelVi(Role.SUPER_ADMIN)} hoặc ${formatRoleLabelVi(Role.CATALOG_AI_OPERATOR)}`;
      return {
        allowed,
        requiredRolesVi: requiredVi,
        reasonVi: allowed
          ? null
          : `Vai trò ${roleLabel} không có quyền duyệt danh mục/khuyến mãi (yêu cầu: ${requiredVi}).`,
      };
    }
    case AdminAiProposalType.RMA_REFUND_RESOLUTION:
    default: {
      const allowed = hasSuperAdmin;
      const requiredVi = formatRoleLabelVi(Role.SUPER_ADMIN);
      return {
        allowed,
        requiredRolesVi: requiredVi,
        reasonVi: allowed
          ? null
          : `Vai trò ${roleLabel} không có quyền phê duyệt đề xuất này (chỉ ${requiredVi}).`,
      };
    }
  }
}

export interface NormalizedProposalImpactMetric extends AdminAiProposalImpactMetric {
  redactedByRbac: boolean;
}

export interface NormalizedAdminHitlProposalView {
  proposalId: string;
  proposalCode: string | null;
  proposalType: AdminAiProposalType | null;
  proposalTypeLabelVi: string;
  status: AdminAiProposalStatus;
  requires2fa: boolean;
  approveEndpoint: string;
  rejectEndpoint: string;
  impactSummaryVi: string | null;
  impactMetrics: NormalizedProposalImpactMetric[];
  impactWarningsVi: string[];
  editableFields: AdminAiProposalEditableField[];
  executedEntityId: string | null;
  executedEntityCode: string | null;
  executedEntityType: string | null;
  poIdForZalo: string | null;
  poNumberForZalo: string | null;
  auditLogId: string | null;
  rejectionReason: string | null;
  costDataRedacted: boolean;
}

function normalizeProposalStatus(
  card: CopilotActionCard,
): AdminAiProposalStatus {
  const extCard = card as CopilotActionCard & {
    rawStatus?: string;
    hitlStatus?: string;
  };
  const candidates = [
    card.status,
    extCard.rawStatus,
    asNonEmptyStr(card.payload?.status),
    asNonEmptyStr(card.payload?.proposalStatus),
  ];
  for (const c of candidates) {
    if (!c) continue;
    const upper = c.trim().toUpperCase();
    if (upper === AdminAiProposalStatus.APPROVED_EXECUTED || upper === 'APPROVED') {
      return AdminAiProposalStatus.APPROVED_EXECUTED;
    }
    if (upper === AdminAiProposalStatus.REJECTED_BY_ADMIN || upper === 'REJECTED') {
      return AdminAiProposalStatus.REJECTED_BY_ADMIN;
    }
    if (upper === AdminAiProposalStatus.EXPIRED) {
      return AdminAiProposalStatus.EXPIRED;
    }
    if (upper === AdminAiProposalStatus.PENDING_ADMIN_APPROVAL) {
      return AdminAiProposalStatus.PENDING_ADMIN_APPROVAL;
    }
  }

  const hitlUpper = (extCard.hitlStatus ?? '').trim().toUpperCase();
  if (hitlUpper === ChatHitlStatus.APPROVED) {
    return AdminAiProposalStatus.APPROVED_EXECUTED;
  }
  if (hitlUpper === ChatHitlStatus.REJECTED) {
    return AdminAiProposalStatus.REJECTED_BY_ADMIN;
  }
  return AdminAiProposalStatus.PENDING_ADMIN_APPROVAL;
}

function normalizeEditableFields(
  rawSource: unknown,
  canSeeCost: boolean,
): AdminAiProposalEditableField[] {
  if (!Array.isArray(rawSource)) return [];
  const allowedInputTypes = new Set<AdminAiProposalEditableFieldInputType>([
    'INTEGER',
    'NUMBER',
    'PERCENT',
    'TEXT',
  ]);
  const out: AdminAiProposalEditableField[] = [];

  for (const item of rawSource) {
    const rec = asRecord(item);
    if (!rec) continue;
    const key = asNonEmptyStr(rec.key);
    const labelVi = asNonEmptyStr(rec.labelVi ?? rec.label_vi ?? rec.label);
    if (!key || !labelVi) continue;
    if (!canSeeCost && (isCostSensitiveLabelOrKey(key) || isCostSensitiveLabelOrKey(labelVi))) {
      continue;
    }

    const rawType = String(rec.inputType ?? rec.input_type ?? 'NUMBER')
      .trim()
      .toUpperCase() as AdminAiProposalEditableFieldInputType;
    const inputType: AdminAiProposalEditableFieldInputType = allowedInputTypes.has(rawType)
      ? rawType
      : typeof rec.value === 'string' && asFiniteNumber(rec.value) === null
        ? 'TEXT'
        : 'NUMBER';

    const value: number | string =
      typeof rec.value === 'number' && Number.isFinite(rec.value)
        ? rec.value
        : typeof rec.value === 'string'
          ? rec.value
          : '';

    out.push({
      key,
      labelVi,
      inputType,
      value,
      min: asFiniteNumber(rec.min),
      max: asFiniteNumber(rec.max),
      unitVi: asNonEmptyStr(rec.unitVi ?? rec.unit_vi),
    });
  }

  return out;
}

function normalizeImpactSimulation(
  rawImpact: unknown,
  canSeeCost: boolean,
): {
  summaryVi: string | null;
  metrics: NormalizedProposalImpactMetric[];
  warningsVi: string[];
  costDataRedacted: boolean;
} {
  const rec = asRecord(rawImpact);
  const rawMetrics = Array.isArray(rawImpact)
    ? rawImpact
    : Array.isArray(rec?.metrics)
      ? rec.metrics
      : [];

  const summaryVi = asNonEmptyStr(rec?.summaryVi ?? rec?.summary_vi);
  const warningsVi = Array.isArray(rec?.warningsVi ?? rec?.warnings_vi)
    ? ((rec?.warningsVi ?? rec?.warnings_vi) as unknown[])
        .map((w) => asNonEmptyStr(w))
        .filter((w): w is string => Boolean(w))
    : [];

  let anyRedacted = Boolean(rec?.costDataRedacted ?? rec?.cost_data_redacted);

  const metrics: NormalizedProposalImpactMetric[] = [];
  for (const item of rawMetrics) {
    const m = asRecord(item);
    if (!m) continue;
    const labelVi = asNonEmptyStr(m.labelVi ?? m.label_vi ?? m.label);
    if (!labelVi) continue;

    const beforeRaw = String(m.beforeText ?? m.before_text ?? m.before ?? '—');
    const afterRaw = String(m.afterText ?? m.after_text ?? m.after ?? '—');
    const deltaRaw = asNonEmptyStr(m.deltaText ?? m.delta_text ?? m.delta);
    const toneRaw = asNonEmptyStr(m.tone)?.toLowerCase();
    const tone: CopilotChartTone | undefined =
      toneRaw === 'positive' ||
      toneRaw === 'negative' ||
      toneRaw === 'warning' ||
      toneRaw === 'neutral'
        ? toneRaw
        : undefined;

    const isCostMetric = !canSeeCost && isCostSensitiveLabelOrKey(labelVi);
    if (isCostMetric) {
      anyRedacted = true;
      metrics.push({
        labelVi,
        beforeText: '[RBAC]',
        afterText: '[RBAC]',
        deltaText: '[RBAC]',
        tone: 'neutral',
        redactedByRbac: true,
      });
    } else {
      metrics.push({
        labelVi,
        beforeText: beforeRaw,
        afterText: afterRaw,
        deltaText: deltaRaw,
        tone,
        redactedByRbac: false,
      });
    }
  }

  return {
    summaryVi,
    metrics,
    warningsVi,
    costDataRedacted: anyRedacted,
  };
}

export function normalizeAdminHitlProposalCard(
  card: CopilotActionCard,
  canSeeCost: boolean,
): NormalizedAdminHitlProposalView {
  const payload = asRecord(card.payload) ?? {};
  const proposalId =
    asNonEmptyStr(card.proposalId) ??
    asNonEmptyStr(payload.proposalId) ??
    asNonEmptyStr(payload.proposal_id) ??
    asNonEmptyStr(payload.id) ??
    asNonEmptyStr(card.entityId) ??
    card.id;

  const proposalCode =
    asNonEmptyStr(payload.proposalCode) ??
    asNonEmptyStr(payload.proposal_code);

  const proposalType = inferAdminProposalType(card);
  const proposalTypeLabelVi = proposalType
    ? PROPOSAL_TYPE_LABELS_VI[proposalType]
    : 'Đề xuất Quyết định Quản trị';

  const status = normalizeProposalStatus(card);

  const requires2fa =
    typeof card.requires2fa === 'boolean'
      ? card.requires2fa
      : typeof payload.requires2fa === 'boolean'
        ? payload.requires2fa
        : typeof payload.requires_2fa === 'boolean'
          ? payload.requires_2fa
          : proposalType !== AdminAiProposalType.CATALOG_OR_RAG_GOVERNANCE;

  const encodedId = encodeURIComponent(proposalId);
  const rawApprove =
    asNonEmptyStr(card.approveEndpoint) ??
    asNonEmptyStr(payload.approveEndpoint) ??
    asNonEmptyStr(payload.approve_endpoint);
  const approveEndpoint =
    rawApprove && isAllowedAdminHitlDecisionEndpoint(rawApprove, 'approve')
      ? rawApprove.trim()
      : `/api/v1/admin/ai-proposals/${encodedId}/approve`;

  const rawReject =
    asNonEmptyStr(card.rejectEndpoint) ??
    asNonEmptyStr(payload.rejectEndpoint) ??
    asNonEmptyStr(payload.reject_endpoint);
  const rejectEndpoint =
    rawReject && isAllowedAdminHitlDecisionEndpoint(rawReject, 'reject')
      ? rawReject.trim()
      : `/api/v1/admin/ai-proposals/${encodedId}/reject`;

  const impact = normalizeImpactSimulation(
    payload.impactSimulation ?? payload.impact_simulation,
    canSeeCost,
  );

  const editableFields = normalizeEditableFields(
    payload.editableFields ??
      payload.editableParams ??
      payload.editable_fields ??
      payload.editable_params,
    canSeeCost,
  );

  const executedEntityId =
    asNonEmptyStr(payload.executedEntityId) ??
    asNonEmptyStr(payload.executed_entity_id) ??
    asNonEmptyStr(payload.poId) ??
    asNonEmptyStr(payload.purchaseOrderId) ??
    (status === AdminAiProposalStatus.APPROVED_EXECUTED
      ? asNonEmptyStr(card.entityId)
      : null);

  const executedEntityCode =
    asNonEmptyStr(payload.executedEntityCode) ??
    asNonEmptyStr(payload.executed_entity_code) ??
    asNonEmptyStr(payload.poNumber) ??
    asNonEmptyStr(payload.po_number) ??
    asNonEmptyStr(payload.transferCode) ??
    asNonEmptyStr(payload.promoCode) ??
    asNonEmptyStr(payload.code) ??
    asNonEmptyStr(payload.rmaCode);

  const executedEntityType =
    asNonEmptyStr(payload.executedEntityType) ??
    asNonEmptyStr(payload.executed_entity_type) ??
    asNonEmptyStr(card.entityType);

  const extCard = card as CopilotActionCard & { hitlAuditLogId?: string | null };
  const auditLogId =
    asNonEmptyStr(payload.auditLogId) ??
    asNonEmptyStr(payload.audit_log_id) ??
    asNonEmptyStr(extCard.hitlAuditLogId);

  const rejectionReason =
    asNonEmptyStr(payload.rejectionReason) ??
    asNonEmptyStr(payload.rejection_reason);

  const isRestockPo =
    proposalType === AdminAiProposalType.RESTOCK_PO ||
    card.type === CopilotActionCardType.ADMIN_RESTOCK_PO_PROPOSAL;

  const poIdForZalo = isRestockPo
    ? (asNonEmptyStr(payload.poId) ??
        asNonEmptyStr(payload.purchaseOrderId) ??
        executedEntityId ??
        executedEntityCode)
    : null;
  const poNumberForZalo = isRestockPo
    ? (asNonEmptyStr(payload.poNumber) ?? executedEntityCode)
    : null;

  return {
    proposalId,
    proposalCode,
    proposalType,
    proposalTypeLabelVi,
    status,
    requires2fa,
    approveEndpoint,
    rejectEndpoint,
    impactSummaryVi: impact.summaryVi,
    impactMetrics: impact.metrics,
    impactWarningsVi: impact.warningsVi,
    editableFields,
    executedEntityId,
    executedEntityCode,
    executedEntityType,
    poIdForZalo,
    poNumberForZalo,
    auditLogId,
    rejectionReason,
    costDataRedacted: Boolean(
      payload.costDataRedacted || impact.costDataRedacted || !canSeeCost,
    ),
  };
}

export interface EditableFieldValidationResult {
  valid: boolean;
  parsedValue: number | string;
  warningVi: string | null;
}

export function validateProposalEditableField(
  field: AdminAiProposalEditableField,
  rawInput: string,
): EditableFieldValidationResult {
  const trimmed = rawInput.trim();
  if (field.inputType === 'TEXT') {
    if (!trimmed) {
      return {
        valid: false,
        parsedValue: '',
        warningVi: `Trường "${field.labelVi}" không được để trống.`,
      };
    }
    return { valid: true, parsedValue: trimmed, warningVi: null };
  }

  if (!trimmed) {
    return {
      valid: false,
      parsedValue: 0,
      warningVi: `Vui lòng nhập giá trị cho "${field.labelVi}".`,
    };
  }

  const num = Number(trimmed);
  if (!Number.isFinite(num)) {
    return {
      valid: false,
      parsedValue: 0,
      warningVi: `"${field.labelVi}" phải là một con số hợp lệ.`,
    };
  }

  if (field.inputType === 'INTEGER' && !Number.isInteger(num)) {
    return {
      valid: false,
      parsedValue: Math.round(num),
      warningVi: `"${field.labelVi}" yêu cầu số nguyên (không lẻ thập phân).`,
    };
  }

  const unitSuffix = field.unitVi
    ? field.unitVi === '%'
      ? '%'
      : ` ${field.unitVi}`
    : field.inputType === 'PERCENT'
      ? '%'
      : '';

  const isMarginGuardField =
    field.inputType === 'PERCENT' ||
    /discount|giam|margin|voucher|promo/i.test(field.key);

  if (field.min != null && num < field.min) {
    return {
      valid: false,
      parsedValue: num,
      warningVi: `Giá trị tối thiểu cho phép của "${field.labelVi}" là ${field.min}${unitSuffix}.`,
    };
  }

  if (field.max != null && num > field.max) {
    return {
      valid: false,
      parsedValue: num,
      warningVi: isMarginGuardField
        ? `⚠️ Vượt trần Margin Guard: tối đa ${field.max}${unitSuffix} để bảo vệ biên lợi nhuận tối thiểu.`
        : `Giá trị tối đa cho phép của "${field.labelVi}" là ${field.max}${unitSuffix}.`,
    };
  }

  return { valid: true, parsedValue: num, warningVi: null };
}

export interface ApprovalExecutionOutcome {
  executedEntityId: string | null;
  executedEntityCode: string | null;
  executedEntityType: string | null;
  poIdForZalo: string | null;
  poNumberForZalo: string | null;
  auditLogId: string | null;
}

export function extractApprovalExecutionOutcome(
  rawData: unknown,
  fallbackView: NormalizedAdminHitlProposalView,
): ApprovalExecutionOutcome {
  const top = asRecord(rawData) ?? {};
  const proposalRec = asRecord(top.proposal) ?? {};
  const execRec =
    asRecord(top.executionResult ?? top.execution_result ?? top.entity) ?? {};

  const pick = (...keys: string[]): string | null => {
    for (const src of [top, proposalRec, execRec]) {
      for (const k of keys) {
        const v = asNonEmptyStr(src[k]);
        if (v) return v;
      }
    }
    return null;
  };

  const executedEntityId =
    pick(
      'executedEntityId',
      'executed_entity_id',
      'poId',
      'purchaseOrderId',
      'transferId',
      'promotionId',
      'rmaId',
      'entityId',
      'id',
    ) ?? fallbackView.executedEntityId;

  const executedEntityCode =
    pick(
      'executedEntityCode',
      'executed_entity_code',
      'poNumber',
      'po_number',
      'transferCode',
      'transferNumber',
      'promoCode',
      'promotionCode',
      'code',
      'rmaCode',
      'rmaNumber',
    ) ?? fallbackView.executedEntityCode;

  const executedEntityType =
    pick('executedEntityType', 'executed_entity_type', 'entityType') ??
    fallbackView.executedEntityType;

  const auditLogId =
    pick('auditLogId', 'audit_log_id') ?? fallbackView.auditLogId;

  const isRestock =
    fallbackView.proposalType === AdminAiProposalType.RESTOCK_PO;
  const poIdForZalo = isRestock
    ? (pick('poId', 'purchaseOrderId', 'executedEntityId', 'executed_entity_id') ??
        executedEntityId ??
        executedEntityCode)
    : null;
  const poNumberForZalo = isRestock
    ? (pick('poNumber', 'po_number', 'executedEntityCode', 'executed_entity_code') ??
        executedEntityCode)
    : null;

  return {
    executedEntityId,
    executedEntityCode,
    executedEntityType,
    poIdForZalo,
    poNumberForZalo,
    auditLogId,
  };
}

// ============================================================================
// 6. Session Hydration & Chart Payload Preservation Across Live Send & F5
// ============================================================================

export function normalizeCopilotChartPayload(
  rawInput: unknown,
): CopilotChartPayload | null {
  const rec = asRecord(rawInput);
  if (!rec) return null;

  const direct = CopilotChartPayloadSchema.safeParse(rec);
  if (direct.success) {
    return direct.data.chartType === CopilotChartType.HORIZONTAL_BAR
      ? {
          ...direct.data,
          points: dedupeHorizontalBarPoints(
            direct.data.points,
            direct.data.valueUnit,
          ),
        }
      : direct.data;
  }

  const chartTypeRaw = String(rec.chartType ?? rec.chart_type ?? '')
    .trim()
    .toUpperCase();
  const validChartTypes = new Set<string>(Object.values(CopilotChartType));
  if (!validChartTypes.has(chartTypeRaw)) {
    return null;
  }

  const unitRaw = String(rec.valueUnit ?? rec.value_unit ?? 'VND')
    .trim()
    .toUpperCase();
  const validUnits = new Set<string>(Object.values(CopilotChartValueUnit));
  const valueUnit = validUnits.has(unitRaw)
    ? (unitRaw as CopilotChartValueUnit)
    : CopilotChartValueUnit.VND;

  const rawPoints = Array.isArray(rec.points) ? rec.points : [];
  const points: CopilotChartSeriesPoint[] = rawPoints
    .map((item, idx) => {
      const p = asRecord(item);
      if (!p) return null;
      const label = asNonEmptyStr(p.label) ?? `#${idx + 1}`;
      const key = asNonEmptyStr(p.key) ?? `pt-${idx}`;
      const primaryValue = asFiniteNumber(p.primaryValue ?? p.primary_value) ?? 0;
      return {
        key,
        label,
        primaryValue,
        secondaryValue: asFiniteNumber(p.secondaryValue ?? p.secondary_value),
        tertiaryValue: asFiniteNumber(p.tertiaryValue ?? p.tertiary_value),
        unitCount: asFiniteNumber(p.unitCount ?? p.unit_count),
        availableQty: asFiniteNumber(p.availableQty ?? p.available_qty),
        badgeVi: asNonEmptyStr(p.badgeVi ?? p.badge_vi),
        alertFlag: Boolean(p.alertFlag ?? p.alert_flag ?? false),
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  const rawKpis = Array.isArray(rec.summaryKpis ?? rec.summary_kpis)
    ? ((rec.summaryKpis ?? rec.summary_kpis) as unknown[])
    : [];
  const summaryKpis: CopilotChartSummaryKpi[] = [];
  for (const item of rawKpis) {
    const k = asRecord(item);
    if (!k) continue;
    const labelVi = asNonEmptyStr(k.labelVi ?? k.label_vi);
    const valueFormatted = asNonEmptyStr(k.valueFormatted ?? k.value_formatted);
    if (!labelVi || !valueFormatted) continue;
    const toneRaw = asNonEmptyStr(k.tone)?.toLowerCase();
    const tone: CopilotChartTone | undefined =
      toneRaw === 'positive' ||
      toneRaw === 'negative' ||
      toneRaw === 'warning' ||
      toneRaw === 'neutral'
        ? toneRaw
        : undefined;
    summaryKpis.push({
      labelVi,
      valueFormatted,
      deltaPct: asFiniteNumber(k.deltaPct ?? k.delta_pct),
      ...(tone ? { tone } : {}),
    });
  }

  return {
    chartId: asNonEmptyStr(rec.chartId ?? rec.chart_id) ?? `chart-${Date.now()}`,
    chartType: chartTypeRaw as CopilotChartType,
    titleVi: asNonEmptyStr(rec.titleVi ?? rec.title_vi) ?? 'Biểu đồ phân tích vận hành',
    subtitleVi: asNonEmptyStr(rec.subtitleVi ?? rec.subtitle_vi),
    periodLabelVi: asNonEmptyStr(rec.periodLabelVi ?? rec.period_label_vi) ?? 'Kỳ báo cáo',
    fromIso: asNonEmptyStr(rec.fromIso ?? rec.from_iso) ?? '',
    toIso: asNonEmptyStr(rec.toIso ?? rec.to_iso) ?? '',
    primaryMetricLabelVi:
      asNonEmptyStr(rec.primaryMetricLabelVi ?? rec.primary_metric_label_vi) ?? 'Giá trị',
    secondaryMetricLabelVi: asNonEmptyStr(
      rec.secondaryMetricLabelVi ?? rec.secondary_metric_label_vi,
    ),
    tertiaryMetricLabelVi: asNonEmptyStr(
      rec.tertiaryMetricLabelVi ?? rec.tertiary_metric_label_vi,
    ),
    valueUnit,
    costDataRedacted: Boolean(rec.costDataRedacted ?? rec.cost_data_redacted ?? false),
    points:
      (chartTypeRaw as CopilotChartType) === CopilotChartType.HORIZONTAL_BAR
        ? dedupeHorizontalBarPoints(points, valueUnit)
        : points,
    summaryKpis,
    csvFilename: sanitizeCsvFilename(
      asNonEmptyStr(rec.csvFilename ?? rec.csv_filename),
    ),
  };
}

export function normalizeCopilotGroundingStatus(
  raw: unknown,
): CopilotGroundingStatus | undefined {
  if (typeof raw !== 'string') return undefined;
  const upper = raw.trim().toUpperCase();
  if (
    upper === CopilotGroundingStatus.RAG_GROUNDED ||
    upper === CopilotGroundingStatus.TOOL_GROUNDED ||
    upper === CopilotGroundingStatus.UNGROUNDED
  ) {
    return upper as CopilotGroundingStatus;
  }
  return undefined;
}

export type HydratedCopilotActionCard = CopilotActionCard & {
  rawStatus?: string;
  hitlStatus?: string;
  hitlAuditLogId?: string | null;
};

const HITL_PROPOSAL_APPROVE_RE =
  /^(?:\/api\/v1|\/bff\/v1)\/admin\/ai-proposals\/[A-Za-z0-9_-]+\/approve$/;
const HITL_PROPOSAL_REJECT_RE =
  /^(?:\/api\/v1|\/bff\/v1)\/admin\/ai-proposals\/[A-Za-z0-9_-]+\/reject$/;
const LEGACY_HITL_APPROVE_PATTERNS = {
  po: /^(?:\/api\/v1|\/bff\/v1)\/admin\/procurement\/purchase-orders\/[A-Za-z0-9_-]+\/submit$/,
  garment: /^(?:\/api\/v1|\/bff\/v1)\/admin\/chatbot\/hitl\/garment-approve$/,
  clearance:
    /^(?:\/api\/v1|\/bff\/v1)\/admin\/promotions\/[A-Za-z0-9_-]+\/approve-draft$/,
} as const;

export function isAllowedAdminHitlDecisionEndpoint(
  rawPath: string | null | undefined,
  action?: 'approve' | 'reject',
): boolean {
  if (typeof rawPath !== 'string') return false;
  const trimmed = rawPath.trim();
  if (action === 'approve') return HITL_PROPOSAL_APPROVE_RE.test(trimmed);
  if (action === 'reject') return HITL_PROPOSAL_REJECT_RE.test(trimmed);
  return (
    HITL_PROPOSAL_APPROVE_RE.test(trimmed) ||
    HITL_PROPOSAL_REJECT_RE.test(trimmed)
  );
}

export function isAllowedLegacyCopilotApproveEndpoint(
  rawPath: string | null | undefined,
  kind: keyof typeof LEGACY_HITL_APPROVE_PATTERNS,
): boolean {
  return (
    typeof rawPath === 'string' &&
    LEGACY_HITL_APPROVE_PATTERNS[kind].test(rawPath.trim())
  );
}

function isAllowedAnyCopilotCardEndpoint(
  rawPath: string | null | undefined,
  action: 'approve' | 'reject',
): boolean {
  if (isAllowedAdminHitlDecisionEndpoint(rawPath, action)) return true;
  if (action === 'reject') return false;
  return (
    isAllowedLegacyCopilotApproveEndpoint(rawPath, 'po') ||
    isAllowedLegacyCopilotApproveEndpoint(rawPath, 'garment') ||
    isAllowedLegacyCopilotApproveEndpoint(rawPath, 'clearance')
  );
}

export function coerceCopilotActionCard(
  raw: Record<string, unknown>,
  fallbackIdx: number,
): HydratedCopilotActionCard {
  const typeRaw = String(
    raw.type ?? CopilotActionCardType.SIZING_ADJUSTMENT_PROPOSAL,
  )
    .trim()
    .toUpperCase();
  const type = Object.values(CopilotActionCardType).includes(
    typeRaw as CopilotActionCardType,
  )
    ? (typeRaw as CopilotActionCardType)
    : CopilotActionCardType.SIZING_ADJUSTMENT_PROPOSAL;

  const payload = asRecord(raw.payload) ? { ...(raw.payload as Record<string, unknown>) } : {};

  const rawStatusStr =
    asNonEmptyStr(raw.status) ??
    asNonEmptyStr(payload.status) ??
    CopilotActionCardStatus.NHAP_AI;
  const upperStatus = rawStatusStr.toUpperCase();
  const validCardStatuses = new Set<string>(Object.values(CopilotActionCardStatus));
  const status: CopilotActionCardStatus = validCardStatuses.has(upperStatus)
    ? (upperStatus as CopilotActionCardStatus)
    : upperStatus === 'APPROVED'
      ? CopilotActionCardStatus.APPROVED_EXECUTED
      : upperStatus === 'REJECTED'
        ? CopilotActionCardStatus.REJECTED_BY_ADMIN
        : CopilotActionCardStatus.NHAP_AI;

  const proposalId =
    asNonEmptyStr(raw.proposalId ?? raw.proposal_id) ??
    asNonEmptyStr(payload.proposalId ?? payload.proposal_id);

  const rawPropType =
    asNonEmptyStr(raw.proposalType ?? raw.proposal_type) ??
    asNonEmptyStr(payload.proposalType ?? payload.proposal_type);
  const validPropTypes = new Set<string>(Object.values(AdminAiProposalType));
  const proposalType: AdminAiProposalType | null =
    rawPropType && validPropTypes.has(rawPropType.toUpperCase())
      ? (rawPropType.toUpperCase() as AdminAiProposalType)
      : null;

  const requires2fa =
    typeof raw.requires2fa === 'boolean'
      ? raw.requires2fa
      : typeof raw.requires_2fa === 'boolean'
        ? raw.requires_2fa
        : typeof payload.requires2fa === 'boolean'
          ? payload.requires2fa
          : undefined;

  const rawApprove =
    asNonEmptyStr(raw.approveEndpoint ?? raw.approve_endpoint) ??
    asNonEmptyStr(payload.approveEndpoint ?? payload.approve_endpoint);
  const approveEndpoint =
    rawApprove && isAllowedAnyCopilotCardEndpoint(rawApprove, 'approve')
      ? rawApprove.trim()
      : undefined;

  const rawReject =
    asNonEmptyStr(raw.rejectEndpoint ?? raw.reject_endpoint) ??
    asNonEmptyStr(payload.rejectEndpoint ?? payload.reject_endpoint);
  const rejectEndpoint =
    rawReject && isAllowedAnyCopilotCardEndpoint(rawReject, 'reject')
      ? rawReject.trim()
      : undefined;

  return {
    id: asNonEmptyStr(raw.id) ?? proposalId ?? `card-${fallbackIdx}`,
    type,
    title: asNonEmptyStr(raw.title) ?? 'Thẻ đề xuất phê duyệt quản trị',
    summary: typeof raw.summary === 'string' ? raw.summary : '',
    status,
    requiresHumanApproval: true,
    rawStatus: rawStatusStr,
    entityId:
      asNonEmptyStr(raw.entityId ?? raw.entity_id) ??
      asNonEmptyStr(payload.executedEntityId ?? payload.executed_entity_id),
    entityType:
      asNonEmptyStr(raw.entityType ?? raw.entity_type) ??
      asNonEmptyStr(payload.executedEntityType ?? payload.executed_entity_type),
    approveEndpoint,
    rejectEndpoint,
    ...(requires2fa !== undefined ? { requires2fa } : {}),
    ...(proposalId ? { proposalId } : {}),
    ...(proposalType ? { proposalType } : {}),
    createdAt:
      asNonEmptyStr(raw.createdAt ?? raw.created_at) ?? new Date().toISOString(),
    payload,
    hitlStatus:
      asNonEmptyStr(raw.hitlStatus ?? raw.hitl_status) ?? undefined,
    hitlAuditLogId:
      asNonEmptyStr(raw.hitlAuditLogId ?? raw.hitl_audit_log_id) ??
      asNonEmptyStr(payload.auditLogId ?? payload.audit_log_id),
  };
}

/**
 * Enriches `normalizeSessionDetail` output with `chartPayload`, `groundingStatus`,
 * and any server-attached `proposals` snapshot so F5 reload never drops BI charts
 * or latest HITL approval states without modifying `tabs/chatbot/chatbot-utils.ts`.
 */
export function normalizeCopilotSessionDetail(
  rawData: unknown,
  baseNormalizer: (raw: unknown) => ChatSessionDetailDto | null,
): ChatSessionDetailDto | null {
  const base = baseNormalizer(rawData);
  if (!base) return null;

  const root = asRecord(rawData);
  const rawMessages = Array.isArray(root?.messages) ? root.messages : [];
  const rawMsgById = new Map<string, Record<string, unknown>>();
  for (const item of rawMessages) {
    const rec = asRecord(item);
    const id = asNonEmptyStr(rec?.id);
    if (rec && id) {
      rawMsgById.set(id, rec);
    }
  }

  const rawProposals = Array.isArray(root?.proposals ?? root?.aiProposals ?? root?.ai_proposals)
    ? ((root?.proposals ?? root?.aiProposals ?? root?.ai_proposals) as unknown[])
    : [];
  const proposalById = new Map<string, Record<string, unknown>>();
  for (const item of rawProposals) {
    const p = asRecord(item);
    const pid = asNonEmptyStr(p?.proposalId ?? p?.proposal_id ?? p?.id);
    if (p && pid) {
      proposalById.set(pid, p);
    }
  }

  const enrichedMessages: ChatMessageDto[] = base.messages.map((msg) => {
    const rawMsg = rawMsgById.get(msg.id);
    const chartPayload = normalizeCopilotChartPayload(
      msg.chartPayload ??
        rawMsg?.chartPayload ??
        rawMsg?.chart_payload ??
        rawMsg?.chart_payload_jsonb,
    );
    const groundingStatus = normalizeCopilotGroundingStatus(
      msg.groundingStatus ??
        rawMsg?.groundingStatus ??
        rawMsg?.grounding_status,
    );

    const updatedCards = msg.actionCards.map((cardRaw) => {
      const cardRec = asRecord(cardRaw);
      if (!cardRec) return cardRaw;
      const payloadRec = asRecord(cardRec.payload) ?? {};
      const pid =
        asNonEmptyStr(cardRec.proposalId ?? cardRec.proposal_id) ??
        asNonEmptyStr(payloadRec.proposalId ?? payloadRec.proposal_id);
      if (!pid || !proposalById.has(pid)) {
        return cardRec;
      }
      const latest = proposalById.get(pid)!;
      return mergeProposalRecordIntoRawCard(cardRec, latest);
    });

    return {
      ...msg,
      actionCards: updatedCards,
      ...(chartPayload ? { chartPayload } : {}),
      ...(groundingStatus ? { groundingStatus } : {}),
    };
  });

  return {
    ...base,
    messages: enrichedMessages,
  };
}

export function mergeProposalRecordIntoRawCard(
  cardRec: Record<string, unknown>,
  proposalRec: Record<string, unknown>,
): Record<string, unknown> {
  const prevPayload = asRecord(cardRec.payload) ?? {};
  const latestStatus =
    asNonEmptyStr(proposalRec.status) ?? asNonEmptyStr(cardRec.status);
  const executedEntityId =
    asNonEmptyStr(proposalRec.executedEntityId ?? proposalRec.executed_entity_id) ??
    asNonEmptyStr(prevPayload.executedEntityId);
  const executedEntityCode =
    asNonEmptyStr(proposalRec.executedEntityCode ?? proposalRec.executed_entity_code) ??
    asNonEmptyStr(prevPayload.executedEntityCode);
  const executedEntityType =
    asNonEmptyStr(proposalRec.executedEntityType ?? proposalRec.executed_entity_type) ??
    asNonEmptyStr(prevPayload.executedEntityType);
  const auditLogId =
    asNonEmptyStr(proposalRec.auditLogId ?? proposalRec.audit_log_id) ??
    asNonEmptyStr(prevPayload.auditLogId);
  const rejectionReason =
    asNonEmptyStr(proposalRec.rejectionReason ?? proposalRec.rejection_reason) ??
    asNonEmptyStr(prevPayload.rejectionReason);

  return {
    ...cardRec,
    ...(latestStatus ? { status: latestStatus } : {}),
    ...(executedEntityId ? { entityId: executedEntityId } : {}),
    ...(executedEntityType ? { entityType: executedEntityType } : {}),
    payload: {
      ...prevPayload,
      ...(latestStatus ? { status: latestStatus } : {}),
      ...(executedEntityId ? { executedEntityId } : {}),
      ...(executedEntityCode ? { executedEntityCode } : {}),
      ...(executedEntityType ? { executedEntityType } : {}),
      ...(auditLogId ? { auditLogId } : {}),
      ...(rejectionReason ? { rejectionReason } : {}),
    },
  };
}
