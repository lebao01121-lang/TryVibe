'use client';

import { useEffect, useState } from 'react';
import {
  ALL_SIZE_CODES,
  SizeCode,
  calibrateSizeRowsForProductFit,
  classifyProductMeasurementKind,
  getCanonicalSizeOrderRank,
  sortByNaturalSizeOrder,
  type FitType,
  type ProductMeasurementDisplayKind,
  type SizeMeasurementRow,
} from '@atelier/contracts';

export interface SizeChartWithRowsOption {
  id: string;
  code?: string | null;
  name: string;
  categorySlug?: string | null;
  categoryId?: string | null;
  garmentCategory?: string | null;
  rows?: readonly SizeMeasurementRow[];
}

const VALID_SIZE_CODE_SET = new Set<string>(ALL_SIZE_CODES);

const KIND_CANDIDATE_LADDERS: Readonly<
  Record<ProductMeasurementDisplayKind, readonly SizeCode[]>
> = {
  TOP: [
    SizeCode.S,
    SizeCode.M,
    SizeCode.L,
    SizeCode.XL,
    SizeCode.XXL,
    SizeCode.XS,
    SizeCode['3XL'],
    SizeCode.XXS,
  ],
  BOTTOM: [
    SizeCode.W29,
    SizeCode.W30,
    SizeCode.W31,
    SizeCode.W32,
    SizeCode.W34,
    SizeCode.W36,
    SizeCode.W28,
    SizeCode.W33,
    SizeCode.W35,
  ],
  FOOTWEAR: [
    SizeCode.EU39,
    SizeCode.EU40,
    SizeCode.EU41,
    SizeCode.EU42,
    SizeCode.EU43,
    SizeCode.EU44,
    SizeCode.EU45,
    SizeCode.SANDAL_38_39,
    SizeCode.SANDAL_40_41,
    SizeCode.SANDAL_42_43,
    SizeCode.SANDAL_44_45,
  ],
  ACCESSORY: [
    SizeCode.FREESIZE,
    SizeCode.S,
    SizeCode.M,
    SizeCode.L,
    SizeCode.VOL_8ML,
    SizeCode.VOL_50ML,
    SizeCode.VOL_100ML,
    SizeCode.COMBO_3,
    SizeCode.COMBO_5,
  ],
};

const SORTED_ALL_SIZE_CODES: readonly SizeCode[] = sortByNaturalSizeOrder(
  ALL_SIZE_CODES,
  (code) => code,
);

function optNum(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const n = typeof val === 'number' ? val : Number(val);
  return Number.isFinite(n) ? Math.round(n * 10) / 10 : null;
}

function midOrSingle(
  direct: unknown,
  altDirect: unknown,
  minVal: unknown,
  maxVal: unknown,
): number | null {
  const d = optNum(direct) ?? optNum(altDirect);
  if (d !== null && d > 0) return d;
  const lo = optNum(minVal);
  const hi = optNum(maxVal);
  if (lo !== null && hi !== null) return Math.round(((lo + hi) / 2) * 10) / 10;
  return lo ?? hi;
}

export function normalizeKnownSizeCode(raw: unknown): SizeCode | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toUpperCase();
  if (VALID_SIZE_CODE_SET.has(trimmed)) return trimmed as SizeCode;
  if (trimmed === '2XL') return SizeCode.XXL;
  return null;
}

export function parseSizeChartOptionRows(
  rawChart: Record<string, unknown>,
): SizeMeasurementRow[] {
  const candidates = Array.isArray(rawChart.rows)
    ? rawChart.rows
    : Array.isArray(rawChart.measurements)
      ? rawChart.measurements
      : Array.isArray(rawChart.measurementsJsonb)
        ? rawChart.measurementsJsonb
        : [];
  const parsed: SizeMeasurementRow[] = [];
  for (const item of candidates) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const sizeCode = normalizeKnownSizeCode(r.sizeCode ?? r.size);
    if (!sizeCode) continue;
    const hMin = optNum(r.heightMinCm) ?? 165;
    const hMax = optNum(r.heightMaxCm) ?? Math.max(hMin, 175);
    const wMin = optNum(r.weightMinKg) ?? 56;
    const wMax = optNum(r.weightMaxKg) ?? Math.max(wMin, 68);
    parsed.push({
      sizeCode,
      heightMinCm: Math.min(230, Math.max(120, Math.min(hMin, hMax))),
      heightMaxCm: Math.min(230, Math.max(120, Math.max(hMin, hMax))),
      weightMinKg: Math.min(200, Math.max(25, Math.min(wMin, wMax))),
      weightMaxKg: Math.min(200, Math.max(25, Math.max(wMin, wMax))),
      chestCm: midOrSingle(
        r.chestCm,
        r.bustCm,
        r.chestMinCm ?? r.chestMin,
        r.chestMaxCm ?? r.chestMax,
      ),
      bustCm: optNum(r.bustCm),
      waistCm: midOrSingle(
        r.waistCm,
        null,
        r.waistMinCm ?? r.waistMin,
        r.waistMaxCm ?? r.waistMax,
      ),
      hipCm: midOrSingle(
        r.hipCm,
        null,
        r.hipMinCm ?? r.hipMin,
        r.hipMaxCm ?? r.hipMax,
      ),
      shoulderCm: optNum(r.shoulderCm),
      lengthCm: optNum(r.lengthCm),
      footLengthCm: optNum(r.footLengthCm),
    });
  }
  return sortByNaturalSizeOrder(parsed, (row) => row.sizeCode);
}

export function createDefaultSizeMeasurementRow(
  sizeCode: SizeCode,
  kind: ProductMeasurementDisplayKind,
): SizeMeasurementRow {
  const rank = getCanonicalSizeOrderRank(sizeCode);
  if (kind === 'FOOTWEAR') {
    const shoeNum =
      rank >= 200 && rank < 300
        ? rank - 200
        : rank >= 135 && rank <= 148
          ? rank - 100
          : 41;
    const footCm = Math.round((24.5 + (shoeNum - 39) * 0.65) * 10) / 10;
    return {
      sizeCode,
      heightMinCm: 162,
      heightMaxCm: 185,
      weightMinKg: 52,
      weightMaxKg: 90,
      chestCm: null,
      bustCm: null,
      waistCm: null,
      hipCm: null,
      shoulderCm: null,
      lengthCm: null,
      footLengthCm: Math.max(22, Math.min(31, footCm)),
    };
  }

  if (kind === 'BOTTOM') {
    const step =
      rank >= 126 && rank <= 138
        ? rank - 129
        : rank >= 10 && rank <= 20
          ? rank - 12
          : 1;
    return {
      sizeCode,
      heightMinCm: Math.min(200, Math.max(155, 164 + step * 2)),
      heightMaxCm: Math.min(205, Math.max(162, 172 + step * 2)),
      weightMinKg: Math.min(120, Math.max(45, 55 + step * 4)),
      weightMaxKg: Math.min(130, Math.max(52, 63 + step * 4)),
      chestCm: null,
      bustCm: null,
      waistCm: Math.round((76 + step * 2.5) * 2) / 2,
      hipCm: Math.round((94 + step * 2.5) * 2) / 2,
      shoulderCm: null,
      lengthCm: Math.round((98 + step * 1) * 2) / 2,
      footLengthCm: null,
    };
  }

  if (kind === 'ACCESSORY') {
    return {
      sizeCode,
      heightMinCm: 158,
      heightMaxCm: 188,
      weightMinKg: 48,
      weightMaxKg: 95,
      chestCm: null,
      bustCm: null,
      waistCm: null,
      hipCm: null,
      shoulderCm: null,
      lengthCm: 28,
      footLengthCm: null,
    };
  }

  const alphaStep = rank >= 9 && rank <= 20 ? rank - 12 : 1;
  return {
    sizeCode,
    heightMinCm: Math.min(200, Math.max(155, 163 + alphaStep * 4)),
    heightMaxCm: Math.min(205, Math.max(162, 170 + alphaStep * 4)),
    weightMinKg: Math.min(125, Math.max(45, 53 + alphaStep * 7)),
    weightMaxKg: Math.min(135, Math.max(52, 61 + alphaStep * 7)),
    chestCm: Math.round((96 + alphaStep * 4) * 2) / 2,
    bustCm: null,
    waistCm: null,
    hipCm: null,
    shoulderCm: Math.round((43.5 + alphaStep * 1.5) * 2) / 2,
    lengthCm: Math.round((67 + alphaStep * 2) * 2) / 2,
    footLengthCm: null,
  };
}

export interface ResolveProductSizeRowsInput {
  draftOverrideRows?: readonly SizeMeasurementRow[] | null;
  productOverrideRows?: readonly SizeMeasurementRow[] | null;
  productSizeChartRows?: readonly SizeMeasurementRow[] | null;
  useProductSizeChartDirect?: boolean;
  selectedSizeChartId?: string | null;
  sizeCharts?: readonly SizeChartWithRowsOption[];
  fitCode?: string | null;
  fitType?: FitType | string | null;
  categorySlug?: string | null;
  categoryId?: string | null;
  categoryName?: string | null;
  productName?: string | null;
  tryonGarmentCategory?: string | null;
  activeSizeCodes?: readonly string[];
  volumeMl?: number | null;
  physicalWidthCm?: number | null;
}

function matchBestSizeChart(
  sizeCharts: readonly SizeChartWithRowsOption[],
  selectedId: string | null | undefined,
  categoryId: string | null | undefined,
  categorySlug: string | null | undefined,
  kind: ProductMeasurementDisplayKind,
): SizeChartWithRowsOption | null {
  if (selectedId) {
    const exact = sizeCharts.find((c) => c.id === selectedId);
    if (exact) return exact;
  }
  if (categoryId) {
    const byCatId = sizeCharts.find(
      (c) => c.categoryId === categoryId && (c.rows?.length ?? 0) > 0,
    );
    if (byCatId) return byCatId;
  }
  if (categorySlug) {
    const bySlug = sizeCharts.find(
      (c) => c.categorySlug === categorySlug && (c.rows?.length ?? 0) > 0,
    );
    if (bySlug) return bySlug;
  }
  return (
    sizeCharts.find((c) => {
      if (!c.rows || c.rows.length === 0) return false;
      const chartKind = classifyProductMeasurementKind({
        categorySlug: c.categorySlug,
        name: c.name,
        sizeChart: { garmentCategory: c.garmentCategory },
      });
      return chartKind === kind;
    }) ?? null
  );
}

export function resolveInheritedProductSizeRows(
  input: ResolveProductSizeRowsInput,
): { rows: SizeMeasurementRow[]; kind: ProductMeasurementDisplayKind } {
  const matchedChart = matchBestSizeChart(
    input.sizeCharts ?? [],
    input.selectedSizeChartId,
    input.categoryId,
    input.categorySlug,
    classifyProductMeasurementKind({
      categorySlug: input.categorySlug,
      categoryName: input.categoryName,
      name: input.productName,
      tryonGarmentCategory: input.tryonGarmentCategory,
      volumeMl: input.volumeMl,
      physicalWidthCm: input.physicalWidthCm,
    }),
  );

  const kind = classifyProductMeasurementKind({
    categorySlug: input.categorySlug,
    categoryName: input.categoryName,
    name: input.productName,
    tryonGarmentCategory: input.tryonGarmentCategory,
    volumeMl: input.volumeMl,
    physicalWidthCm: input.physicalWidthCm,
    sizeChart: matchedChart?.garmentCategory
      ? { garmentCategory: matchedChart.garmentCategory }
      : null,
  });

  const normalizedActiveSizes = sortByNaturalSizeOrder(
    Array.from(
      new Set(
        (input.activeSizeCodes ?? [])
          .map((code) => normalizeKnownSizeCode(code))
          .filter((code): code is SizeCode => code !== null),
      ),
    ),
    (code) => code,
  );

  let calibratedRows: SizeMeasurementRow[] = [];
  if (
    input.useProductSizeChartDirect &&
    Array.isArray(input.productSizeChartRows) &&
    input.productSizeChartRows.length > 0
  ) {
    calibratedRows = sortByNaturalSizeOrder(
      input.productSizeChartRows.map((row) => ({
        ...row,
        chestCm: row.chestCm ?? row.bustCm ?? null,
        footLengthCm:
          kind === 'FOOTWEAR'
            ? (row.footLengthCm ?? row.lengthCm ?? null)
            : (row.footLengthCm ?? null),
      })),
      (r) => r.sizeCode,
    );
  } else if (matchedChart?.rows && matchedChart.rows.length > 0) {
    calibratedRows = calibrateSizeRowsForProductFit(matchedChart.rows, {
      fitCode: input.fitCode,
      fitType: input.fitType,
      categorySlug: input.categorySlug,
      productName: input.productName,
      garmentCategory: matchedChart.garmentCategory,
    });
  }

  if (normalizedActiveSizes.length === 0) {
    if (calibratedRows.length > 0) {
      return { rows: calibratedRows, kind };
    }
    const defaultLadder = KIND_CANDIDATE_LADDERS[kind].slice(
      0,
      kind === 'ACCESSORY' ? 1 : 5,
    );
    return {
      rows: calibrateSizeRowsForProductFit(
        defaultLadder.map((sz) => createDefaultSizeMeasurementRow(sz, kind)),
        {
          fitCode: input.fitCode,
          fitType: input.fitType,
          categorySlug: input.categorySlug,
          productName: input.productName,
        },
      ),
      kind,
    };
  }

  const bySize = new Map<SizeCode, SizeMeasurementRow>();
  for (const row of calibratedRows) {
    bySize.set(row.sizeCode, row);
  }

  const hasOverlap = normalizedActiveSizes.some((sz) => bySize.has(sz));
  if (calibratedRows.length > 0 && !hasOverlap) {
    return { rows: calibratedRows, kind };
  }

  const synced = normalizedActiveSizes.map((sz) => {
    const existing = bySize.get(sz);
    if (existing) return existing;
    const fallback = calibrateSizeRowsForProductFit(
      [createDefaultSizeMeasurementRow(sz, kind)],
      {
        fitCode: input.fitCode,
        fitType: input.fitType,
        categorySlug: input.categorySlug,
        productName: input.productName,
        garmentCategory: matchedChart?.garmentCategory,
      },
    );
    return fallback[0] ?? createDefaultSizeMeasurementRow(sz, kind);
  });

  return {
    rows: sortByNaturalSizeOrder(synced, (r) => r.sizeCode),
    kind,
  };
}

export function resolveEffectiveProductSizeRows(
  input: ResolveProductSizeRowsInput,
): {
  rows: SizeMeasurementRow[];
  isCustomOverride: boolean;
  kind: ProductMeasurementDisplayKind;
} {
  const inherited = resolveInheritedProductSizeRows(input);
  if (Array.isArray(input.draftOverrideRows) && input.draftOverrideRows.length > 0) {
    return {
      rows: sortByNaturalSizeOrder(input.draftOverrideRows, (r) => r.sizeCode),
      isCustomOverride: true,
      kind: inherited.kind,
    };
  }
  if (
    input.draftOverrideRows === undefined &&
    Array.isArray(input.productOverrideRows) &&
    input.productOverrideRows.length > 0
  ) {
    return {
      rows: sortByNaturalSizeOrder(input.productOverrideRows, (r) => r.sizeCode),
      isCustomOverride: true,
      kind: inherited.kind,
    };
  }
  return {
    rows: inherited.rows,
    isCustomOverride: false,
    kind: inherited.kind,
  };
}

export function serializeSizeMeasurementsOverridePayload(
  draftOverrideRows: readonly SizeMeasurementRow[] | null | undefined,
): SizeMeasurementRow[] | null {
  if (!Array.isArray(draftOverrideRows) || draftOverrideRows.length === 0) {
    return null;
  }
  const deduped = new Map<SizeCode, SizeMeasurementRow>();
  for (const row of draftOverrideRows) {
    const code = normalizeKnownSizeCode(row.sizeCode);
    if (!code) continue;
    const rawHMin = Number.isFinite(row.heightMinCm) ? row.heightMinCm : 165;
    const rawHMax = Number.isFinite(row.heightMaxCm) ? row.heightMaxCm : 175;
    const hMin = Math.min(230, Math.max(120, Math.round(Math.min(rawHMin, rawHMax))));
    const hMax = Math.min(230, Math.max(hMin, Math.round(Math.max(rawHMin, rawHMax))));

    const rawWMin = Number.isFinite(row.weightMinKg) ? row.weightMinKg : 55;
    const rawWMax = Number.isFinite(row.weightMaxKg) ? row.weightMaxKg : 68;
    const wMin = Math.min(200, Math.max(25, Math.round(Math.min(rawWMin, rawWMax))));
    const wMax = Math.min(200, Math.max(wMin, Math.round(Math.max(rawWMin, rawWMax))));

    const posOpt = (v: number | null | undefined): number | null =>
      typeof v === 'number' && Number.isFinite(v) && v > 0
        ? Math.round(v * 10) / 10
        : null;

    const chest = posOpt(row.chestCm ?? row.bustCm);
    deduped.set(code, {
      sizeCode: code,
      heightMinCm: hMin,
      heightMaxCm: hMax,
      weightMinKg: wMin,
      weightMaxKg: wMax,
      chestCm: chest,
      bustCm: null,
      waistCm: posOpt(row.waistCm),
      hipCm: posOpt(row.hipCm),
      shoulderCm: posOpt(row.shoulderCm),
      lengthCm: posOpt(row.lengthCm),
      footLengthCm: posOpt(row.footLengthCm),
    });
  }
  const list = Array.from(deduped.values());
  return list.length > 0
    ? sortByNaturalSizeOrder(list, (row) => row.sizeCode)
    : null;
}

export interface ProductSizeMeasurementsSectionProps {
  defaultOpen?: boolean;
  canWrite: boolean;
  overrideRows: readonly SizeMeasurementRow[] | null;
  onChangeOverride: (next: SizeMeasurementRow[] | null) => void;
  productSizeChartRows?: readonly SizeMeasurementRow[] | null;
  useProductSizeChartDirect?: boolean;
  selectedSizeChartId?: string | null;
  sizeCharts: readonly SizeChartWithRowsOption[];
  fitCode?: string | null;
  fitType?: FitType | string | null;
  categorySlug?: string | null;
  categoryId?: string | null;
  categoryName?: string | null;
  productName?: string | null;
  tryonGarmentCategory?: string | null;
  activeSizeCodes?: readonly string[];
  volumeMl?: number | null;
  physicalWidthCm?: number | null;
  inputCls: string;
  subCardCls: string;
  mutedCls: string;
}

export function ProductSizeMeasurementsSection({
  defaultOpen = false,
  canWrite,
  overrideRows,
  onChangeOverride,
  productSizeChartRows,
  useProductSizeChartDirect = false,
  selectedSizeChartId,
  sizeCharts,
  fitCode,
  fitType,
  categorySlug,
  categoryId,
  categoryName,
  productName,
  tryonGarmentCategory,
  activeSizeCodes,
  volumeMl,
  physicalWidthCm,
  inputCls,
  subCardCls,
  mutedCls,
}: ProductSizeMeasurementsSectionProps) {
  const [isOpen, setIsOpen] = useState(defaultOpen);

  useEffect(() => {
    setIsOpen(defaultOpen);
  }, [defaultOpen]);

  const { rows, isCustomOverride, kind } = resolveEffectiveProductSizeRows({
    draftOverrideRows: overrideRows,
    productSizeChartRows,
    useProductSizeChartDirect,
    selectedSizeChartId,
    sizeCharts,
    fitCode,
    fitType,
    categorySlug,
    categoryId,
    categoryName,
    productName,
    tryonGarmentCategory,
    activeSizeCodes,
    volumeMl,
    physicalWidthCm,
  });

  const updateRowField = (
    targetIdx: number,
    patch: Partial<SizeMeasurementRow>,
    resort = false,
  ) => {
    if (!canWrite) return;
    const next = rows.map((row, idx) =>
      idx === targetIdx ? { ...row, ...patch } : { ...row },
    );
    onChangeOverride(
      resort ? sortByNaturalSizeOrder(next, (r) => r.sizeCode) : next,
    );
  };

  const handleAddRow = () => {
    if (!canWrite) return;
    const existingSet = new Set<string>(rows.map((r) => r.sizeCode));
    const preferred =
      KIND_CANDIDATE_LADDERS[kind].find((code) => !existingSet.has(code)) ??
      SORTED_ALL_SIZE_CODES.find((code) => !existingSet.has(code));
    if (!preferred) return;
    const added = createDefaultSizeMeasurementRow(preferred, kind);
    onChangeOverride(
      sortByNaturalSizeOrder([...rows, added], (r) => r.sizeCode),
    );
  };

  const handleRemoveRow = (targetIdx: number) => {
    if (!canWrite || rows.length <= 1) return;
    const next = rows.filter((_, idx) => idx !== targetIdx);
    onChangeOverride(sortByNaturalSizeOrder(next, (r) => r.sizeCode));
  };

  const parseOptInput = (raw: string): number | null => {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };

  const parseReqInput = (raw: string, fallback: number): number => {
    const trimmed = raw.trim();
    if (!trimmed) return fallback;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : fallback;
  };

  const clampOnBlur = (
    targetIdx: number,
    field: 'heightMinCm' | 'heightMaxCm' | 'weightMinKg' | 'weightMaxKg',
    minBound: number,
    maxBound: number,
  ) => {
    if (!isCustomOverride) return;
    const row = rows[targetIdx];
    if (!row) return;
    const val = row[field];
    const clamped = Math.min(maxBound, Math.max(minBound, Math.round(val)));
    if (clamped !== val) {
      updateRowField(targetIdx, { [field]: clamped });
    }
  };

  const spinnerResetCls =
    '[appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none';
  const numCellInputCls = `w-14 rounded-lg border px-1.5 py-1 text-center font-mono text-xs tabular-nums outline-none disabled:opacity-60 ${spinnerResetCls} ${inputCls}`;
  const rangeCellInputCls = `w-12 rounded-lg border px-1 py-1 text-center font-mono text-xs tabular-nums outline-none disabled:opacity-60 ${spinnerResetCls} ${inputCls}`;

  const heightColLabel = 'Chiều cao (cm)';
  const weightColLabel = 'Cân nặng (kg)';

  return (
    <details
      open={isOpen}
      onToggle={(e) => setIsOpen(e.currentTarget.open)}
      data-testid="admin-product-size-measurements-section"
      className={`rounded-2xl border p-3.5 text-xs ${subCardCls}`}
    >
      <summary className="flex cursor-pointer flex-wrap items-center justify-between gap-2 font-semibold select-none">
        <span>Thông số kích thước theo từng Size (cm / kg)</span>
        <span
          data-testid="admin-size-measurements-status-badge"
          className={`whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold ${
            isCustomOverride
              ? 'border-amber-500/50 bg-amber-500/15 text-amber-800 dark:text-amber-300'
              : 'border-emerald-500/45 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
          }`}
        >
          {isCustomOverride
            ? 'Đang áp dụng thông số riêng của mẫu'
            : 'Đang kế thừa Bảng Size chuẩn'}
        </span>
      </summary>

      <div className="mt-3 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className={`text-[11px] ${mutedCls}`}>
            {isCustomOverride
              ? 'Bảng thông số này đang được tùy chỉnh riêng cho mẫu sản phẩm và đồng bộ trực tiếp sang trang bán hàng.'
              : 'Tự động đồng bộ theo Bảng Size chuẩn & hệ phom dáng. Chỉnh sửa số đo bất kỳ để lưu thông số riêng cho mẫu.'}
          </p>
          <div className="flex flex-wrap items-center gap-1.5">
            {canWrite ? (
              <button
                type="button"
                data-testid="admin-add-size-measurement-row-btn"
                onClick={handleAddRow}
                className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1 text-[11px] font-semibold hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)]"
              >
                + Thêm dòng Size
              </button>
            ) : null}
            <button
              type="button"
              data-testid="admin-reset-size-override-btn"
              disabled={!canWrite || !isCustomOverride}
              onClick={() => onChangeOverride(null)}
              className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-3 py-1 text-[11px] font-medium transition-opacity hover:opacity-85 disabled:cursor-not-allowed disabled:opacity-45"
            >
              Khôi phục theo Bảng Size chuẩn
            </button>
          </div>
        </div>

        <div className="overflow-x-auto w-full rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)]">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[10.5px] font-semibold text-[var(--adm-text-muted)]">
              <tr>
                <th className="whitespace-nowrap px-1.5 py-2">Kích cỡ</th>
                {kind === 'TOP' ? (
                  <>
                    <th className="whitespace-nowrap px-1.5 py-2">
                      Dài áo (cm)
                    </th>
                    <th className="whitespace-nowrap px-1.5 py-2">
                      Rộng vai (cm)
                    </th>
                    <th className="whitespace-nowrap px-1.5 py-2">
                      Vòng ngực (cm)
                    </th>
                  </>
                ) : null}
                {kind === 'BOTTOM' ? (
                  <>
                    <th className="whitespace-nowrap px-1.5 py-2">
                      Dài quần (cm)
                    </th>
                    <th className="whitespace-nowrap px-1.5 py-2">
                      Vòng eo (cm)
                    </th>
                    <th className="whitespace-nowrap px-1.5 py-2">
                      Vòng mông (cm)
                    </th>
                  </>
                ) : null}
                {kind === 'FOOTWEAR' ? (
                  <th className="whitespace-nowrap px-1.5 py-2">
                    Dài bàn chân (cm)
                  </th>
                ) : null}
                {kind === 'ACCESSORY' ? (
                  <th className="whitespace-nowrap px-1.5 py-2">
                    Chiều dài (cm)
                  </th>
                ) : null}
                <th className="whitespace-nowrap px-1.5 py-2">
                  {heightColLabel}
                </th>
                <th className="whitespace-nowrap px-1.5 py-2">
                  {weightColLabel}
                </th>
                {canWrite ? (
                  <th className="whitespace-nowrap px-1.5 py-2 text-right">
                    Xóa
                  </th>
                ) : null}
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--adm-border)]">
              {rows.map((row, idx) => {
                const chestValue = row.chestCm ?? row.bustCm ?? '';
                const footValue = row.footLengthCm ?? row.lengthCm ?? '';
                return (
                  <tr
                    key={`${row.sizeCode}-${idx}`}
                    data-testid={`admin-size-measurement-row-${row.sizeCode}`}
                  >
                    <td className="whitespace-nowrap px-1.5 py-1.5 font-mono font-semibold tabular-nums">
                      <select
                        aria-label={`Chọn kích cỡ dòng ${idx + 1}`}
                        disabled={!canWrite}
                        value={row.sizeCode}
                        onChange={(e) =>
                          updateRowField(
                            idx,
                            { sizeCode: e.target.value as SizeCode },
                            true,
                          )
                        }
                        className={`rounded-lg border px-1.5 py-1 font-mono text-xs font-semibold outline-none disabled:opacity-60 ${inputCls}`}
                      >
                        {SORTED_ALL_SIZE_CODES.map((code) => (
                          <option
                            key={code}
                            value={code}
                            disabled={
                              code !== row.sizeCode &&
                              rows.some((other) => other.sizeCode === code)
                            }
                          >
                            {code}
                          </option>
                        ))}
                      </select>
                    </td>

                    {kind === 'TOP' ? (
                      <>
                        <td className="whitespace-nowrap px-1.5 py-1.5 tabular-nums">
                          <input
                            type="number"
                            step={0.5}
                            min={0}
                            disabled={!canWrite}
                            aria-label={`Dài áo cỡ ${row.sizeCode} (cm)`}
                            value={row.lengthCm ?? ''}
                            placeholder="—"
                            onChange={(e) =>
                              updateRowField(idx, {
                                lengthCm: parseOptInput(e.target.value),
                              })
                            }
                            className={numCellInputCls}
                          />
                        </td>
                        <td className="whitespace-nowrap px-1.5 py-1.5 tabular-nums">
                          <input
                            type="number"
                            step={0.5}
                            min={0}
                            disabled={!canWrite}
                            aria-label={`Rộng vai cỡ ${row.sizeCode} (cm)`}
                            value={row.shoulderCm ?? ''}
                            placeholder="—"
                            onChange={(e) =>
                              updateRowField(idx, {
                                shoulderCm: parseOptInput(e.target.value),
                              })
                            }
                            className={numCellInputCls}
                          />
                        </td>
                        <td className="whitespace-nowrap px-1.5 py-1.5 tabular-nums">
                          <input
                            type="number"
                            step={0.5}
                            min={0}
                            disabled={!canWrite}
                            aria-label={`Vòng ngực cỡ ${row.sizeCode} (cm)`}
                            value={chestValue}
                            placeholder="—"
                            onChange={(e) =>
                              updateRowField(idx, {
                                chestCm: parseOptInput(e.target.value),
                                bustCm: null,
                              })
                            }
                            className={numCellInputCls}
                          />
                        </td>
                      </>
                    ) : null}

                    {kind === 'BOTTOM' ? (
                      <>
                        <td className="whitespace-nowrap px-1.5 py-1.5 tabular-nums">
                          <input
                            type="number"
                            step={0.5}
                            min={0}
                            disabled={!canWrite}
                            aria-label={`Dài quần cỡ ${row.sizeCode} (cm)`}
                            value={row.lengthCm ?? ''}
                            placeholder="—"
                            onChange={(e) =>
                              updateRowField(idx, {
                                lengthCm: parseOptInput(e.target.value),
                              })
                            }
                            className={numCellInputCls}
                          />
                        </td>
                        <td className="whitespace-nowrap px-1.5 py-1.5 tabular-nums">
                          <input
                            type="number"
                            step={0.5}
                            min={0}
                            disabled={!canWrite}
                            aria-label={`Vòng eo cỡ ${row.sizeCode} (cm)`}
                            value={row.waistCm ?? ''}
                            placeholder="—"
                            onChange={(e) =>
                              updateRowField(idx, {
                                waistCm: parseOptInput(e.target.value),
                              })
                            }
                            className={numCellInputCls}
                          />
                        </td>
                        <td className="whitespace-nowrap px-1.5 py-1.5 tabular-nums">
                          <input
                            type="number"
                            step={0.5}
                            min={0}
                            disabled={!canWrite}
                            aria-label={`Vòng mông cỡ ${row.sizeCode} (cm)`}
                            value={row.hipCm ?? ''}
                            placeholder="—"
                            onChange={(e) =>
                              updateRowField(idx, {
                                hipCm: parseOptInput(e.target.value),
                              })
                            }
                            className={numCellInputCls}
                          />
                        </td>
                      </>
                    ) : null}

                    {kind === 'FOOTWEAR' ? (
                      <td className="whitespace-nowrap px-1.5 py-1.5 tabular-nums">
                        <input
                          type="number"
                          step={0.1}
                          min={0}
                          disabled={!canWrite}
                          aria-label={`Dài bàn chân cỡ ${row.sizeCode} (cm)`}
                          value={footValue}
                          placeholder="—"
                          onChange={(e) =>
                            updateRowField(idx, {
                              footLengthCm: parseOptInput(e.target.value),
                              lengthCm: null,
                            })
                          }
                          className={numCellInputCls}
                        />
                      </td>
                    ) : null}

                    {kind === 'ACCESSORY' ? (
                      <td className="whitespace-nowrap px-1.5 py-1.5 tabular-nums">
                        <input
                          type="number"
                          step={0.5}
                          min={0}
                          disabled={!canWrite}
                          aria-label={`Chiều dài cỡ ${row.sizeCode} (cm)`}
                          value={row.lengthCm ?? ''}
                          placeholder="—"
                          onChange={(e) =>
                            updateRowField(idx, {
                              lengthCm: parseOptInput(e.target.value),
                            })
                          }
                          className={numCellInputCls}
                        />
                      </td>
                    ) : null}

                    <td className="whitespace-nowrap px-1.5 py-1.5 tabular-nums">
                      <div className="inline-flex items-center gap-1">
                        <input
                          type="number"
                          min={120}
                          max={230}
                          disabled={!canWrite}
                          aria-label={`Chiều cao tối thiểu cỡ ${row.sizeCode} (cm)`}
                          value={row.heightMinCm}
                          onChange={(e) =>
                            updateRowField(idx, {
                              heightMinCm: parseReqInput(
                                e.target.value,
                                row.heightMinCm,
                              ),
                            })
                          }
                          onBlur={() =>
                            clampOnBlur(idx, 'heightMinCm', 120, 230)
                          }
                          className={rangeCellInputCls}
                        />
                        <span className={mutedCls}>–</span>
                        <input
                          type="number"
                          min={120}
                          max={230}
                          disabled={!canWrite}
                          aria-label={`Chiều cao tối đa cỡ ${row.sizeCode} (cm)`}
                          value={row.heightMaxCm}
                          onChange={(e) =>
                            updateRowField(idx, {
                              heightMaxCm: parseReqInput(
                                e.target.value,
                                row.heightMaxCm,
                              ),
                            })
                          }
                          onBlur={() =>
                            clampOnBlur(idx, 'heightMaxCm', 120, 230)
                          }
                          className={rangeCellInputCls}
                        />
                      </div>
                    </td>

                    <td className="whitespace-nowrap px-1.5 py-1.5 tabular-nums">
                      <div className="inline-flex items-center gap-1">
                        <input
                          type="number"
                          min={25}
                          max={200}
                          disabled={!canWrite}
                          aria-label={`Cân nặng tối thiểu cỡ ${row.sizeCode} (kg)`}
                          value={row.weightMinKg}
                          onChange={(e) =>
                            updateRowField(idx, {
                              weightMinKg: parseReqInput(
                                e.target.value,
                                row.weightMinKg,
                              ),
                            })
                          }
                          onBlur={() =>
                            clampOnBlur(idx, 'weightMinKg', 25, 200)
                          }
                          className={rangeCellInputCls}
                        />
                        <span className={mutedCls}>–</span>
                        <input
                          type="number"
                          min={25}
                          max={200}
                          disabled={!canWrite}
                          aria-label={`Cân nặng tối đa cỡ ${row.sizeCode} (kg)`}
                          value={row.weightMaxKg}
                          onChange={(e) =>
                            updateRowField(idx, {
                              weightMaxKg: parseReqInput(
                                e.target.value,
                                row.weightMaxKg,
                              ),
                            })
                          }
                          onBlur={() =>
                            clampOnBlur(idx, 'weightMaxKg', 25, 200)
                          }
                          className={rangeCellInputCls}
                        />
                      </div>
                    </td>

                    {canWrite ? (
                      <td className="whitespace-nowrap px-1.5 py-1.5 text-right">
                        <button
                          type="button"
                          disabled={rows.length <= 1}
                          aria-label={`Xóa dòng cỡ ${row.sizeCode}`}
                          onClick={() => handleRemoveRow(idx)}
                          className="rounded-full border border-rose-500/35 px-2 py-0.5 text-[10px] font-medium text-rose-700 hover:opacity-85 disabled:opacity-35 dark:text-rose-300"
                        >
                          Xóa
                        </button>
                      </td>
                    ) : null}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </details>
  );
}
