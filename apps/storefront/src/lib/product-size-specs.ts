import {
  ExchangePolicy,
  calibrateSizeRowsForProductFit,
  classifyProductMeasurementKind,
  formatProductFabricWeightLabelVi,
  formatProductFitLabelVi,
  formatProductStretchLabelVi,
  sortByNaturalSizeOrder,
  type ProductMeasurementDisplayKind,
  type ProductSpuDto,
  type SizeMeasurementRow,
} from '@atelier/contracts';

export interface SelectedSizeSpecsPresentation {
  kind: ProductMeasurementDisplayKind;
  activeSizeCode: string | null;
  isPreviewFallback: boolean;
  matchedRow: SizeMeasurementRow | null;
  titleVi: string;
  primaryMetricsVi: string[];
  bodyFitHintVi: string | null;
  attributeItemsVi: string[];
}

export interface DynamicSizeChartColumn {
  key: string;
  headerVi: string;
  render: (row: SizeMeasurementRow) => string | null;
}

export function formatMeasurementValue(
  value: number | null | undefined,
): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded)
    ? String(rounded)
    : rounded.toFixed(1).replace(/\.0$/, '');
}

export function getProductMeasurementKind(
  product: ProductSpuDto,
): ProductMeasurementDisplayKind {
  return classifyProductMeasurementKind({
    categorySlug: product.categorySlug,
    parentCategorySlug: product.parentCategorySlug,
    categoryName: product.categoryName,
    name: product.name,
    tryonGarmentCategory: product.tryonGarmentCategory,
    volumeMl: product.volumeMl ?? null,
    physicalWidthCm: product.physicalWidthCm ?? null,
    sizeChart: product.sizeChart ?? null,
  });
}

function isShortTrousersProduct(product: ProductSpuDto): boolean {
  const probe = `${product.categorySlug ?? ''} ${product.name ?? ''}`.toLowerCase();
  return /\b(short|quan-short|quần\s*short|quần\s*đùi)\b/.test(probe);
}

export function resolveProductSizeChartRows(
  product: ProductSpuDto,
): SizeMeasurementRow[] {
  const kind = getProductMeasurementKind(product);
  const overrideRows = Array.isArray(product.sizeMeasurementsOverride)
    ? product.sizeMeasurementsOverride
    : null;

  if (overrideRows && overrideRows.length > 0) {
    return sortByNaturalSizeOrder(
      overrideRows.map((row) => ({
        ...row,
        chestCm: row.chestCm ?? row.bustCm ?? null,
        footLengthCm:
          row.footLengthCm ??
          (kind === 'FOOTWEAR' ? (row.lengthCm ?? null) : null),
      })),
      (row) => row.sizeCode,
    );
  }

  const baseRows = product.sizeChart?.rows ?? [];
  if (baseRows.length === 0) return [];

  if (product.sizeChart?.isProductOverride) {
    return sortByNaturalSizeOrder(
      baseRows.map((row) => ({
        ...row,
        chestCm: row.chestCm ?? row.bustCm ?? null,
        footLengthCm:
          row.footLengthCm ??
          (kind === 'FOOTWEAR' ? (row.lengthCm ?? null) : null),
      })),
      (row) => row.sizeCode,
    );
  }

  const needsClientCalibration =
    (kind === 'TOP' &&
      baseRows.some((r) => r.chestCm == null && r.bustCm != null)) ||
    (kind === 'FOOTWEAR' &&
      baseRows.some((r) => r.footLengthCm == null && r.lengthCm != null)) ||
    (kind === 'BOTTOM' &&
      isShortTrousersProduct(product) &&
      baseRows.some((r) => (r.lengthCm ?? 0) >= 80));

  if (!needsClientCalibration) {
    return sortByNaturalSizeOrder(baseRows, (row) => row.sizeCode);
  }

  return calibrateSizeRowsForProductFit(baseRows, {
    fitCode: product.fitCode ?? null,
    fitType: product.fitType ?? null,
    categorySlug: product.categorySlug ?? null,
    productName: product.name ?? null,
    garmentCategory: product.sizeChart?.garmentCategory ?? null,
  });
}

export function isMatchingSizeCode(
  rowSizeCode: string | null | undefined,
  targetSizeCode: string | null | undefined,
): boolean {
  const rowNorm = rowSizeCode?.trim().toUpperCase();
  const targetNorm = targetSizeCode?.trim().toUpperCase();
  if (!rowNorm || !targetNorm) return false;
  if (rowNorm === targetNorm) return true;
  if (rowNorm.includes('-')) {
    return rowNorm.split('-').some((part) => part.trim() === targetNorm);
  }
  if (targetNorm.includes('-')) {
    return targetNorm.split('-').some((part) => part.trim() === rowNorm);
  }
  return false;
}

export function findSizeMeasurementRow(
  rows: readonly SizeMeasurementRow[],
  sizeCode?: string | null,
): SizeMeasurementRow | null {
  if (rows.length === 0) return null;
  if (sizeCode) {
    const exact = rows.find(
      (r) => r.sizeCode.trim().toUpperCase() === sizeCode.trim().toUpperCase(),
    );
    if (exact) return exact;
    const partial = rows.find((r) => isMatchingSizeCode(r.sizeCode, sizeCode));
    if (partial) return partial;
  }
  if (
    rows.length === 1 &&
    (!sizeCode || sizeCode.trim().toUpperCase() === 'FREESIZE')
  ) {
    return rows[0] ?? null;
  }
  return null;
}

function formatWarrantyAndExchangeVi(product: ProductSpuDto): string {
  const days =
    typeof product.warrantyDays === 'number' && product.warrantyDays > 0
      ? product.warrantyDays
      : product.exchangePolicy === ExchangePolicy.NON_EXCHANGEABLE_HYGIENE
        ? 0
        : 365;
  const exchangeVi =
    product.exchangePolicy === ExchangePolicy.NON_EXCHANGEABLE_HYGIENE
      ? 'Đổi trả khi có lỗi sản xuất'
      : product.exchangePolicy === ExchangePolicy.PROMO_SAME_SKU_SIZE_ONLY
        ? 'Đổi size 14 ngày'
        : 'Đổi hàng 14 ngày';
  return days > 0 ? `${exchangeVi} · Bảo hành ${days} ngày` : exchangeVi;
}

function parseComboQtyFromSizeOrProduct(
  product: ProductSpuDto,
  sizeCode?: string | null,
): number | null {
  if (typeof product.packQty === 'number' && product.packQty > 1) {
    return product.packQty;
  }
  const match = /^COMBO[_-]?(\d+)$/i.exec(sizeCode?.trim() ?? '');
  return match?.[1] ? Number.parseInt(match[1], 10) : null;
}

function parseVolumeMlFromSizeOrProduct(
  product: ProductSpuDto,
  sizeCode?: string | null,
): number | null {
  const match = /^(\d+)\s*ML$/i.exec(sizeCode?.trim() ?? '');
  if (match?.[1]) {
    return Number.parseInt(match[1], 10);
  }
  return typeof product.volumeMl === 'number' && product.volumeMl > 0
    ? product.volumeMl
    : null;
}

export function buildSelectedSizeSpecsPresentation(
  product: ProductSpuDto,
  options: {
    selectedSizeCode?: string | null;
    fallbackSizeCode?: string | null;
    includeWarrantyOnApparel?: boolean;
  } = {},
): SelectedSizeSpecsPresentation {
  const kind = getProductMeasurementKind(product);
  const rows = resolveProductSizeChartRows(product);
  const explicitSize = options.selectedSizeCode?.trim() || null;
  const activeSizeCode =
    explicitSize ?? options.fallbackSizeCode?.trim() ?? rows[0]?.sizeCode ?? null;
  const isPreviewFallback = !explicitSize && Boolean(activeSizeCode);
  const matchedRow = findSizeMeasurementRow(rows, activeSizeCode);

  const materialRaw =
    product.fabricCompositionVi?.trim() || product.fabricComposition?.trim() || '';
  const weightVi = formatProductFabricWeightLabelVi(product.fabricWeight);
  const fitVi = formatProductFitLabelVi(product.fitCode, product.fitType);
  const stretchVi = formatProductStretchLabelVi(product.stretchLevel);
  const policyVi = formatWarrantyAndExchangeVi(product);

  const primaryMetricsVi: string[] = [];
  let bodyFitHintVi: string | null = null;
  const attributeItemsVi: string[] = [];

  if (materialRaw) {
    attributeItemsVi.push(`Chất liệu: ${materialRaw}`);
  }

  if (kind === 'TOP') {
    const lengthStr = formatMeasurementValue(matchedRow?.lengthCm);
    const shoulderStr = formatMeasurementValue(matchedRow?.shoulderCm);
    const chestStr = formatMeasurementValue(
      matchedRow?.chestCm ?? matchedRow?.bustCm,
    );
    if (lengthStr) primaryMetricsVi.push(`Dài áo: ${lengthStr} cm`);
    if (shoulderStr) primaryMetricsVi.push(`Rộng vai: ${shoulderStr} cm`);
    if (chestStr) primaryMetricsVi.push(`Vòng ngực: ${chestStr} cm`);

    if (
      matchedRow &&
      matchedRow.heightMinCm > 0 &&
      matchedRow.heightMaxCm > 0 &&
      matchedRow.weightMinKg > 0 &&
      matchedRow.weightMaxKg > 0
    ) {
      bodyFitHintVi = `Gợi ý vóc dáng: Cao ${matchedRow.heightMinCm}–${matchedRow.heightMaxCm} cm · Nặng ${matchedRow.weightMinKg}–${matchedRow.weightMaxKg} kg`;
    }
    if (weightVi) attributeItemsVi.push(`Định lượng: ${weightVi}`);
    if (fitVi) attributeItemsVi.push(fitVi);
    if (stretchVi) attributeItemsVi.push(`Độ co giãn: ${stretchVi}`);
    if (options.includeWarrantyOnApparel) attributeItemsVi.push(policyVi);

    const titleVi = activeSizeCode
      ? isPreviewFallback
        ? `Thông số tham khảo Size ${activeSizeCode}`
        : `Thông số Size ${activeSizeCode}`
      : 'Thông số kích cỡ áo';

    return {
      kind,
      activeSizeCode,
      isPreviewFallback,
      matchedRow,
      titleVi,
      primaryMetricsVi,
      bodyFitHintVi,
      attributeItemsVi,
    };
  }

  if (kind === 'BOTTOM') {
    const lengthStr = formatMeasurementValue(matchedRow?.lengthCm);
    const waistStr = formatMeasurementValue(matchedRow?.waistCm);
    const hipStr = formatMeasurementValue(matchedRow?.hipCm);
    if (lengthStr) primaryMetricsVi.push(`Dài quần: ${lengthStr} cm`);
    if (waistStr) primaryMetricsVi.push(`Vòng eo: ${waistStr} cm`);
    if (hipStr) primaryMetricsVi.push(`Vòng mông: ${hipStr} cm`);

    if (
      matchedRow &&
      matchedRow.heightMinCm > 0 &&
      matchedRow.heightMaxCm > 0 &&
      matchedRow.weightMinKg > 0 &&
      matchedRow.weightMaxKg > 0
    ) {
      bodyFitHintVi = `Gợi ý vóc dáng: Cao ${matchedRow.heightMinCm}–${matchedRow.heightMaxCm} cm · Nặng ${matchedRow.weightMinKg}–${matchedRow.weightMaxKg} kg`;
    }
    if (weightVi) attributeItemsVi.push(`Định lượng: ${weightVi}`);
    if (fitVi) attributeItemsVi.push(fitVi);
    if (stretchVi) attributeItemsVi.push(`Độ co giãn: ${stretchVi}`);
    if (options.includeWarrantyOnApparel) attributeItemsVi.push(policyVi);

    const titleVi = activeSizeCode
      ? isPreviewFallback
        ? `Thông số tham khảo Size ${activeSizeCode}`
        : `Thông số Size ${activeSizeCode}`
      : 'Thông số kích cỡ quần';

    return {
      kind,
      activeSizeCode,
      isPreviewFallback,
      matchedRow,
      titleVi,
      primaryMetricsVi,
      bodyFitHintVi,
      attributeItemsVi,
    };
  }

  if (kind === 'FOOTWEAR') {
    const footLenStr = formatMeasurementValue(
      matchedRow?.footLengthCm ?? matchedRow?.lengthCm,
    );
    if (footLenStr) {
      primaryMetricsVi.push(`Chiều dài bàn chân phù hợp: ${footLenStr} cm`);
    }
    attributeItemsVi.push(policyVi);

    const titleVi = activeSizeCode
      ? isPreviewFallback
        ? `Thông số tham khảo Size ${activeSizeCode}`
        : `Thông số Size ${activeSizeCode}`
      : 'Thông số kích cỡ giày / dép';

    return {
      kind,
      activeSizeCode,
      isPreviewFallback,
      matchedRow,
      titleVi,
      primaryMetricsVi,
      bodyFitHintVi: null,
      attributeItemsVi,
    };
  }

  // ACCESSORY / PERFUME / COMBO
  const volumeMl = parseVolumeMlFromSizeOrProduct(product, activeSizeCode);
  const widthStr = formatMeasurementValue(product.physicalWidthCm);
  const comboQty = parseComboQtyFromSizeOrProduct(product, activeSizeCode);

  if (volumeMl) primaryMetricsVi.push(`Dung tích: ${volumeMl} ml`);
  if (widthStr) primaryMetricsVi.push(`Kích thước ngang: ${widthStr} cm`);
  if (comboQty) primaryMetricsVi.push(`Quy cách: Combo ${comboQty} món`);
  if (
    primaryMetricsVi.length === 0 &&
    activeSizeCode &&
    activeSizeCode.toUpperCase() === 'FREESIZE'
  ) {
    primaryMetricsVi.push('Kích cỡ: Freesize chuẩn nam giới');
  }
  attributeItemsVi.push(policyVi);

  const titleVi = volumeMl
    ? `Thông số Dung tích ${volumeMl} ml`
    : activeSizeCode && activeSizeCode.toUpperCase() !== 'FREESIZE'
      ? `Thông số Size ${activeSizeCode}`
      : 'Thông số & Quy cách sản phẩm';

  return {
    kind,
    activeSizeCode,
    isPreviewFallback: false,
    matchedRow,
    titleVi,
    primaryMetricsVi,
    bodyFitHintVi: null,
    attributeItemsVi,
  };
}

export function buildDynamicSizeChartTableColumns(
  kind: ProductMeasurementDisplayKind,
  rows: readonly SizeMeasurementRow[],
): DynamicSizeChartColumn[] {
  const heightRange = (row: SizeMeasurementRow): string | null =>
    row.heightMinCm > 0 && row.heightMaxCm > 0
      ? `${row.heightMinCm} – ${row.heightMaxCm}`
      : null;
  const weightRange = (row: SizeMeasurementRow): string | null =>
    row.weightMinKg > 0 && row.weightMaxKg > 0
      ? `${row.weightMinKg} – ${row.weightMaxKg}`
      : null;

  let candidates: DynamicSizeChartColumn[];
  if (kind === 'FOOTWEAR') {
    candidates = [
      {
        key: 'footLengthCm',
        headerVi: 'Chiều dài bàn chân (cm)',
        render: (row) =>
          formatMeasurementValue(row.footLengthCm ?? row.lengthCm),
      },
    ];
  } else if (kind === 'BOTTOM') {
    candidates = [
      {
        key: 'lengthCm',
        headerVi: 'Dài quần (cm)',
        render: (row) => formatMeasurementValue(row.lengthCm),
      },
      {
        key: 'waistCm',
        headerVi: 'Vòng eo (cm)',
        render: (row) => formatMeasurementValue(row.waistCm),
      },
      {
        key: 'hipCm',
        headerVi: 'Vòng mông (cm)',
        render: (row) => formatMeasurementValue(row.hipCm),
      },
      { key: 'heightCm', headerVi: 'Chiều cao (cm)', render: heightRange },
      { key: 'weightKg', headerVi: 'Cân nặng (kg)', render: weightRange },
    ];
  } else if (kind === 'TOP') {
    candidates = [
      {
        key: 'lengthCm',
        headerVi: 'Dài áo (cm)',
        render: (row) => formatMeasurementValue(row.lengthCm),
      },
      {
        key: 'shoulderCm',
        headerVi: 'Rộng vai (cm)',
        render: (row) => formatMeasurementValue(row.shoulderCm),
      },
      {
        key: 'chestCm',
        headerVi: 'Vòng ngực (cm)',
        render: (row) => formatMeasurementValue(row.chestCm ?? row.bustCm),
      },
      { key: 'heightCm', headerVi: 'Chiều cao (cm)', render: heightRange },
      { key: 'weightKg', headerVi: 'Cân nặng (kg)', render: weightRange },
    ];
  } else {
    candidates = [
      {
        key: 'lengthCm',
        headerVi: 'Chiều dài (cm)',
        render: (row) => formatMeasurementValue(row.lengthCm),
      },
      {
        key: 'chestCm',
        headerVi: 'Vòng ngực (cm)',
        render: (row) => formatMeasurementValue(row.chestCm ?? row.bustCm),
      },
      {
        key: 'waistCm',
        headerVi: 'Vòng eo (cm)',
        render: (row) => formatMeasurementValue(row.waistCm),
      },
      { key: 'heightCm', headerVi: 'Chiều cao (cm)', render: heightRange },
      { key: 'weightKg', headerVi: 'Cân nặng (kg)', render: weightRange },
    ];
  }

  return candidates.filter((col) => rows.some((row) => col.render(row) !== null));
}
