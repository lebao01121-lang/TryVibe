import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import {
  ErrorCode,
  Gender,
  isValidUuid,
  SizeCode,
  slugifyVi,
  toIso,
  type ProductFitStatsDto,
  type ProductSpuDto,
  type SizeChartDto,
  type SizeMeasurementRow,
  type SizeRecommendRequest,
  type SizeRecommendResponse,
} from '@atelier/contracts';
import type { AtelierDbClient } from '@atelier/db-client';
import { computeHonestSizeRecommendation } from './size-recommender';

export interface SizeChartRow {
  id: string;
  code: string;
  name: string;
  gender: Gender;
  garment_group: string;
  category_id?: string | null;
  stretch_level?: string | null;
  fit_note: string | null;
  measurements_jsonb: SizeMeasurementRow[] | string;
  updated_at?: Date | string | null;
}

export interface ExtendedSizeMeasurementRow extends SizeMeasurementRow {
  chestMin?: number | null;
  chestMax?: number | null;
  chestMinCm?: number | null;
  chestMaxCm?: number | null;
  waistMin?: number | null;
  waistMax?: number | null;
  waistMinCm?: number | null;
  waistMaxCm?: number | null;
  hipMin?: number | null;
  hipMax?: number | null;
  hipMinCm?: number | null;
  hipMaxCm?: number | null;
  stretchLevel?: string | null;
  fitNotes?: string | null;
}

export interface SizeChartViewDto extends Omit<SizeChartDto, 'rows'> {
  categoryId: string | null;
  garmentType: string;
  stretchLevel: string;
  fitNotes: string | null;
  rows: ExtendedSizeMeasurementRow[];
  sizeCode?: SizeCode;
  chestMin?: number | null;
  chestMax?: number | null;
  waistMin?: number | null;
  waistMax?: number | null;
  hipMin?: number | null;
  hipMax?: number | null;
  shoulderCm?: number | null;
  weightMinKg?: number | null;
  weightMaxKg?: number | null;
  heightMinCm?: number | null;
  heightMaxCm?: number | null;
  updatedAt?: string;
}

export interface SizeChartRowInputItem {
  sizeCode: SizeCode;
  heightMinCm?: number | null;
  heightMaxCm?: number | null;
  weightMinKg?: number | null;
  weightMaxKg?: number | null;
  chestMin?: number | null;
  chestMax?: number | null;
  chestMinCm?: number | null;
  chestMaxCm?: number | null;
  bustCm?: number | null;
  waistMin?: number | null;
  waistMax?: number | null;
  waistMinCm?: number | null;
  waistMaxCm?: number | null;
  waistCm?: number | null;
  hipMin?: number | null;
  hipMax?: number | null;
  hipMinCm?: number | null;
  hipMaxCm?: number | null;
  hipCm?: number | null;
  shoulderCm?: number | null;
  lengthCm?: number | null;
  stretchLevel?: string | null;
  fitNotes?: string | null;
}

export interface CreateSizeChartInput {
  code?: string;
  name?: string;
  categoryId?: string | null;
  garmentCategory?: string;
  garmentType?: string;
  gender?: Gender;
  stretchLevel?: string;
  fitNote?: string | null;
  fitNotes?: string | null;
  sizeCode?: SizeCode;
  chestMin?: number | null;
  chestMax?: number | null;
  waistMin?: number | null;
  waistMax?: number | null;
  hipMin?: number | null;
  hipMax?: number | null;
  shoulderCm?: number | null;
  weightMinKg?: number | null;
  weightMaxKg?: number | null;
  heightMinCm?: number | null;
  heightMaxCm?: number | null;
  rows?: SizeChartRowInputItem[];
}

export type UpdateSizeChartInput = Partial<CreateSizeChartInput>;

function parseJsonField<T>(raw: T | string | null | undefined, fallback: T): T {
  if (raw === null || raw === undefined) {
    return fallback;
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }
  return raw;
}

function slugifyVietnamese(input: string): string {
  return slugifyVi(input).slice(0, 72);
}

export function normalizeSizeMeasurementRow(
  raw: SizeChartRowInputItem | Record<string, unknown>,
  defaultStretch?: string,
): ExtendedSizeMeasurementRow {
  const rec = raw as Record<string, unknown>;
  const sizeCode = String(rec.sizeCode ?? 'M').toUpperCase() as SizeCode;
  const toNum = (v: unknown): number | null => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };

  const chestMin = toNum(rec.chestMin ?? rec.chestMinCm);
  const chestMax = toNum(rec.chestMax ?? rec.chestMaxCm);
  const rawBust = toNum(rec.bustCm);
  const bustCm =
    rawBust ??
    (chestMin !== null && chestMax !== null
      ? Math.round(((chestMin + chestMax) / 2) * 10) / 10
      : (chestMin ?? chestMax));

  const waistMin = toNum(rec.waistMin ?? rec.waistMinCm);
  const waistMax = toNum(rec.waistMax ?? rec.waistMaxCm);
  const rawWaist = toNum(rec.waistCm);
  const waistCm =
    rawWaist ??
    (waistMin !== null && waistMax !== null
      ? Math.round(((waistMin + waistMax) / 2) * 10) / 10
      : (waistMin ?? waistMax));

  const hipMin = toNum(rec.hipMin ?? rec.hipMinCm);
  const hipMax = toNum(rec.hipMax ?? rec.hipMaxCm);
  const rawHip = toNum(rec.hipCm);
  const hipCm =
    rawHip ??
    (hipMin !== null && hipMax !== null
      ? Math.round(((hipMin + hipMax) / 2) * 10) / 10
      : (hipMin ?? hipMax));

  const heightMinCm = toNum(rec.heightMinCm) ?? 150;
  const heightMaxCm = toNum(rec.heightMaxCm) ?? 170;
  const weightMinKg = toNum(rec.weightMinKg) ?? 42;
  const weightMaxKg = toNum(rec.weightMaxKg) ?? 60;
  const shoulderCm = toNum(rec.shoulderCm);
  const lengthCm = toNum(rec.lengthCm);
  const stretchLevel =
    typeof rec.stretchLevel === 'string' && rec.stretchLevel.trim()
      ? rec.stretchLevel.trim().toUpperCase()
      : (defaultStretch ?? null);
  const fitNotes = typeof rec.fitNotes === 'string' ? rec.fitNotes : null;

  return {
    sizeCode,
    heightMinCm,
    heightMaxCm,
    weightMinKg,
    weightMaxKg,
    bustCm,
    waistCm,
    hipCm,
    shoulderCm,
    lengthCm,
    chestMin: chestMin ?? (bustCm !== null ? Math.round((bustCm - 2) * 10) / 10 : null),
    chestMax: chestMax ?? (bustCm !== null ? Math.round((bustCm + 2) * 10) / 10 : null),
    chestMinCm: chestMin ?? (bustCm !== null ? Math.round((bustCm - 2) * 10) / 10 : null),
    chestMaxCm: chestMax ?? (bustCm !== null ? Math.round((bustCm + 2) * 10) / 10 : null),
    waistMin: waistMin ?? (waistCm !== null ? Math.round((waistCm - 2) * 10) / 10 : null),
    waistMax: waistMax ?? (waistCm !== null ? Math.round((waistCm + 2) * 10) / 10 : null),
    waistMinCm: waistMin ?? (waistCm !== null ? Math.round((waistCm - 2) * 10) / 10 : null),
    waistMaxCm: waistMax ?? (waistCm !== null ? Math.round((waistCm + 2) * 10) / 10 : null),
    hipMin: hipMin ?? (hipCm !== null ? Math.round((hipCm - 2) * 10) / 10 : null),
    hipMax: hipMax ?? (hipCm !== null ? Math.round((hipCm + 2) * 10) / 10 : null),
    hipMinCm: hipMin ?? (hipCm !== null ? Math.round((hipCm - 2) * 10) / 10 : null),
    hipMaxCm: hipMax ?? (hipCm !== null ? Math.round((hipCm + 2) * 10) / 10 : null),
    stretchLevel,
    fitNotes,
  };
}

export function mapSizeChartRow(row: SizeChartRow): SizeChartViewDto {
  const stretchLevel = (row.stretch_level || 'NONE').toUpperCase();
  const rawRows = parseJsonField<Array<Record<string, unknown>>>(
    row.measurements_jsonb,
    [],
  );
  const rows = rawRows.map((item) =>
    normalizeSizeMeasurementRow(item, stretchLevel),
  );
  const first = rows[0];

  return {
    id: row.id,
    code: row.code,
    name: row.name,
    gender: row.gender,
    categoryId: row.category_id ?? null,
    garmentCategory: row.garment_group,
    garmentType: row.garment_group,
    stretchLevel,
    fitNote: row.fit_note,
    fitNotes: row.fit_note,
    rows,
    ...(first
      ? {
          sizeCode: first.sizeCode,
          chestMin: first.chestMin ?? null,
          chestMax: first.chestMax ?? null,
          waistMin: first.waistMin ?? null,
          waistMax: first.waistMax ?? null,
          hipMin: first.hipMin ?? null,
          hipMax: first.hipMax ?? null,
          shoulderCm: first.shoulderCm ?? null,
          weightMinKg: first.weightMinKg,
          weightMaxKg: first.weightMaxKg,
          heightMinCm: first.heightMinCm,
          heightMaxCm: first.heightMaxCm,
        }
      : {}),
    ...(row.updated_at ? { updatedAt: toIso(row.updated_at) } : {}),
  };
}

export async function listSizeChartsFromDb(
  db: AtelierDbClient,
  filters?: {
    categoryId?: string;
    garmentType?: string;
    gender?: string;
  },
): Promise<SizeChartViewDto[]> {
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (filters?.categoryId && isValidUuid(filters.categoryId)) {
    params.push(filters.categoryId);
    conditions.push(`category_id = $${params.length}`);
  }
  if (filters?.garmentType && filters.garmentType.trim()) {
    params.push(filters.garmentType.trim());
    conditions.push(`LOWER(garment_group) = LOWER($${params.length})`);
  }
  if (filters?.gender && filters.gender.trim()) {
    params.push(filters.gender.trim().toUpperCase());
    conditions.push(`UPPER(gender) = $${params.length}`);
  }

  const whereClause =
    conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const res = await db.query<SizeChartRow>(
    `SELECT id, code, name, gender, garment_group, category_id, stretch_level, fit_note, measurements_jsonb, updated_at
     FROM size_charts
     ${whereClause}
     ORDER BY code ASC`,
    params,
  );
  return res.rows.map(mapSizeChartRow);
}

export async function createSizeChartInDb(
  db: AtelierDbClient,
  input: CreateSizeChartInput,
): Promise<SizeChartViewDto> {
  const id = randomUUID();
  const garmentGroup = (
    input.garmentType?.trim() ||
    input.garmentCategory?.trim() ||
    'GENERAL'
  ).toUpperCase();
  const stretchLevel = (input.stretchLevel?.trim() || 'NONE').toUpperCase();
  const fitNote = input.fitNotes ?? input.fitNote ?? null;

  let categoryId: string | null = input.categoryId?.trim() || null;
  if (categoryId && !isValidUuid(categoryId)) {
    const cat = await db.query<{ id: string }>(
      'SELECT id FROM categories WHERE slug = $1',
      [categoryId],
    );
    categoryId = cat.rows[0]?.id ?? null;
  }

  const rawRows: SizeChartRowInputItem[] =
    input.rows && input.rows.length > 0
      ? input.rows
      : input.sizeCode
        ? [
            {
              sizeCode: input.sizeCode,
              heightMinCm: input.heightMinCm,
              heightMaxCm: input.heightMaxCm,
              weightMinKg: input.weightMinKg,
              weightMaxKg: input.weightMaxKg,
              chestMin: input.chestMin,
              chestMax: input.chestMax,
              waistMin: input.waistMin,
              waistMax: input.waistMax,
              hipMin: input.hipMin,
              hipMax: input.hipMax,
              shoulderCm: input.shoulderCm,
              stretchLevel,
              fitNotes: fitNote,
            },
          ]
        : [];

  const normalizedRows = rawRows.map((r) =>
    normalizeSizeMeasurementRow(r, stretchLevel),
  );

  const baseCode =
    input.code?.trim().toUpperCase() ||
    `SC_${slugifyVietnamese(`${garmentGroup}-${input.sizeCode ?? input.name ?? id.slice(0, 6)}`)
      .toUpperCase()
      .replace(/-/g, '_')}_${id.slice(0, 4).toUpperCase()}`;

  const dup = await db.query<{ id: string }>(
    'SELECT id FROM size_charts WHERE UPPER(code) = UPPER($1)',
    [baseCode],
  );
  if (dup.rows.length > 0) {
    throw new ConflictException({
      code: ErrorCode.CONFLICT,
      message: `Size chart code "${baseCode}" already exists`,
    });
  }

  const name =
    input.name?.trim() ||
    `Bảng size ${garmentGroup}${input.sizeCode ? ` (${input.sizeCode})` : ''}`;

  const inserted = await db.query<SizeChartRow>(
    `INSERT INTO size_charts (
       id, code, name, gender, garment_group, category_id, stretch_level, fit_note, measurements_jsonb, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, NOW())
     RETURNING id, code, name, gender, garment_group, category_id, stretch_level, fit_note, measurements_jsonb, updated_at`,
    [
      id,
      baseCode,
      name,
      input.gender ?? Gender.MEN,
      garmentGroup,
      categoryId,
      stretchLevel,
      fitNote,
      JSON.stringify(normalizedRows),
    ],
  );

  return mapSizeChartRow(inserted.rows[0]!);
}

export async function updateSizeChartInDb(
  db: AtelierDbClient,
  idOrCode: string,
  input: UpdateSizeChartInput,
): Promise<SizeChartViewDto> {
  const isUuid = isValidUuid(idOrCode);
  const existingRes = await db.query<SizeChartRow>(
    `SELECT id, code, name, gender, garment_group, category_id, stretch_level, fit_note, measurements_jsonb, updated_at
     FROM size_charts
     WHERE ${isUuid ? 'id = $1' : 'UPPER(code) = UPPER($1)'}`,
    [idOrCode],
  );
  const existing = existingRes.rows[0];
  if (!existing) {
    throw new NotFoundException({
      code: ErrorCode.NOT_FOUND,
      message: `Size chart "${idOrCode}" not found`,
    });
  }

  const nextCode = input.code?.trim().toUpperCase() || existing.code;
  if (nextCode.toUpperCase() !== existing.code.toUpperCase()) {
    const dup = await db.query<{ id: string }>(
      'SELECT id FROM size_charts WHERE UPPER(code) = UPPER($1) AND id <> $2',
      [nextCode, existing.id],
    );
    if (dup.rows.length > 0) {
      throw new ConflictException({
        code: ErrorCode.CONFLICT,
        message: `Size chart code "${nextCode}" already exists`,
      });
    }
  }

  const nextStretch = (
    input.stretchLevel?.trim() ||
    existing.stretch_level ||
    'NONE'
  ).toUpperCase();
  const nextFitNote =
    input.fitNotes !== undefined
      ? input.fitNotes
      : input.fitNote !== undefined
        ? input.fitNote
        : existing.fit_note;

  let nextCategoryId = existing.category_id ?? null;
  if (input.categoryId !== undefined) {
    if (!input.categoryId) {
      nextCategoryId = null;
    } else if (isValidUuid(input.categoryId)) {
      nextCategoryId = input.categoryId;
    } else {
      const cat = await db.query<{ id: string }>(
        'SELECT id FROM categories WHERE slug = $1',
        [input.categoryId],
      );
      nextCategoryId = cat.rows[0]?.id ?? null;
    }
  }

  const existingRows = parseJsonField<Array<Record<string, unknown>>>(
    existing.measurements_jsonb,
    [],
  ).map((r) => normalizeSizeMeasurementRow(r, nextStretch));

  let nextRows = existingRows;
  if (input.rows !== undefined) {
    nextRows = input.rows.map((r) =>
      normalizeSizeMeasurementRow(r, nextStretch),
    );
  } else if (
    input.sizeCode !== undefined ||
    input.chestMin !== undefined ||
    input.chestMax !== undefined ||
    input.waistMin !== undefined ||
    input.waistMax !== undefined ||
    input.hipMin !== undefined ||
    input.hipMax !== undefined ||
    input.shoulderCm !== undefined ||
    input.weightMinKg !== undefined ||
    input.weightMaxKg !== undefined ||
    input.heightMinCm !== undefined ||
    input.heightMaxCm !== undefined
  ) {
    const baseRow = existingRows[0] ?? ({ sizeCode: SizeCode.M } as ExtendedSizeMeasurementRow);
    const updatedSingle = normalizeSizeMeasurementRow(
      {
        sizeCode: input.sizeCode ?? baseRow.sizeCode,
        heightMinCm: input.heightMinCm ?? baseRow.heightMinCm,
        heightMaxCm: input.heightMaxCm ?? baseRow.heightMaxCm,
        weightMinKg: input.weightMinKg ?? baseRow.weightMinKg,
        weightMaxKg: input.weightMaxKg ?? baseRow.weightMaxKg,
        chestMin: input.chestMin !== undefined ? input.chestMin : baseRow.chestMin,
        chestMax: input.chestMax !== undefined ? input.chestMax : baseRow.chestMax,
        waistMin: input.waistMin !== undefined ? input.waistMin : baseRow.waistMin,
        waistMax: input.waistMax !== undefined ? input.waistMax : baseRow.waistMax,
        hipMin: input.hipMin !== undefined ? input.hipMin : baseRow.hipMin,
        hipMax: input.hipMax !== undefined ? input.hipMax : baseRow.hipMax,
        shoulderCm: input.shoulderCm !== undefined ? input.shoulderCm : baseRow.shoulderCm,
        stretchLevel: nextStretch,
        fitNotes: nextFitNote,
      },
      nextStretch,
    );
    if (existingRows.length <= 1) {
      nextRows = [updatedSingle];
    } else {
      const matchIdx = existingRows.findIndex(
        (r) => r.sizeCode === updatedSingle.sizeCode,
      );
      if (matchIdx >= 0) {
        nextRows = existingRows.map((r, i) => (i === matchIdx ? updatedSingle : r));
      } else {
        nextRows = [...existingRows, updatedSingle];
      }
    }
  }

  const updated = await db.query<SizeChartRow>(
    `UPDATE size_charts SET
       code = $2,
       name = $3,
       gender = $4,
       garment_group = $5,
       category_id = $6,
       stretch_level = $7,
       fit_note = $8,
       measurements_jsonb = $9::jsonb,
       updated_at = NOW()
     WHERE id = $1
     RETURNING id, code, name, gender, garment_group, category_id, stretch_level, fit_note, measurements_jsonb, updated_at`,
    [
      existing.id,
      nextCode,
      input.name?.trim() || existing.name,
      input.gender ?? existing.gender,
      (
        input.garmentType?.trim() ||
        input.garmentCategory?.trim() ||
        existing.garment_group
      ).toUpperCase(),
      nextCategoryId,
      nextStretch,
      nextFitNote,
      JSON.stringify(nextRows),
    ],
  );

  return mapSizeChartRow(updated.rows[0]!);
}

export async function deleteSizeChartInDb(
  db: AtelierDbClient,
  idOrCode: string,
): Promise<{ deleted: true; id: string; code: string }> {
  const isUuid = isValidUuid(idOrCode);
  const existingRes = await db.query<{ id: string; code: string }>(
    `SELECT id, code FROM size_charts WHERE ${isUuid ? 'id = $1' : 'UPPER(code) = UPPER($1)'}`,
    [idOrCode],
  );
  const existing = existingRes.rows[0];
  if (!existing) {
    throw new NotFoundException({
      code: ErrorCode.NOT_FOUND,
      message: `Size chart "${idOrCode}" not found`,
    });
  }

  await db.transaction(async (tx) => {
    await tx.query(
      'UPDATE products SET size_chart_id = NULL WHERE size_chart_id = $1',
      [existing.id],
    );
    await tx.query('DELETE FROM size_charts WHERE id = $1', [existing.id]);
  });

  return { deleted: true, id: existing.id, code: existing.code };
}

export async function recommendProductSize(params: {
  request: SizeRecommendRequest;
  loadProductByIdOrSlug: (idOrSlug: string) => Promise<ProductSpuDto>;
  listSizeCharts: () => Promise<SizeChartDto[]>;
  fetchLiveFitStatsForProduct: (productId: string) => Promise<ProductFitStatsDto | null>;
  loadStoredFitStatsMap: (productIds: readonly string[]) => Promise<Map<string, ProductFitStatsDto>>;
}): Promise<SizeRecommendResponse> {
  const { request } = params;
  let product: ProductSpuDto;
  if (request.productId && isValidUuid(request.productId)) {
    product = await params.loadProductByIdOrSlug(request.productId);
  } else if (request.productSlug) {
    product = await params.loadProductByIdOrSlug(request.productSlug);
  } else if (request.productId) {
    product = await params.loadProductByIdOrSlug(request.productId);
  } else {
    throw new BadRequestException('Either productId or productSlug is required');
  }

  let chart = product.sizeChart ?? null;
  if (!chart) {
    const charts = await params.listSizeCharts();
    chart = charts[0] ?? null;
  }
  if (!chart) {
    throw new NotFoundException('No size chart available for this product');
  }

  const availableSizes = Array.from(
    new Set(
      product.variants.flatMap((v) =>
        v.skus.filter((s) => s.inStock).map((s) => s.sizeCode),
      ),
    ),
  );

  let fitStats = await params.fetchLiveFitStatsForProduct(product.id);
  if (!fitStats) {
    const storedMap = await params.loadStoredFitStatsMap([product.id]);
    fitStats = storedMap.get(product.id) ?? null;
  }

  return computeHonestSizeRecommendation({
    request,
    sizeChart: chart,
    fitType: product.fitType,
    stretchLevel: product.stretchLevel,
    fitCalibrationNote: product.fitCalibrationNote,
    fitStats,
    availableSizes,
  });
}
