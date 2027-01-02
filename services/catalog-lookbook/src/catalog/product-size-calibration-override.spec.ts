import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FitType, Gender, SizeCode } from '@atelier/contracts';
import { createIsolatedPgClient, type AtelierDbClient } from '@atelier/db-client';
import { loadCatalogLookbookConfig } from '../config/env';
import type { CatalogDbService } from '../db/catalog-db.service';
import type { MeilisearchService } from '../search/meilisearch.service';
import { CatalogService } from './catalog.service';

describe('Catalog Product Size Calibration (F1-F5), Per-Product Override JSONB & Natural SKU Order', () => {
  let db: AtelierDbClient;
  let tmpDir: string;
  let catalogService: CatalogService;
  let categoryId: string;
  let mensTopsChartId: string;

  beforeAll(async () => {
    const projectTmp = path.resolve(process.cwd(), '../../.project-data/tmp');
    fs.mkdirSync(projectTmp, { recursive: true });
    tmpDir = fs.mkdtempSync(path.join(projectTmp, 'catalog-size-override-'));

    db = await createIsolatedPgClient({
      databaseUrl: 'postgresql://127.0.0.1:5432/catalog_size_override_test',
      dbName: `catalog_size_override_${Date.now()}`,
      dataDirRoot: path.join(tmpDir, 'pgdata'),
      forcePglite: true,
    });

    const schemaSql = fs.readFileSync(
      path.resolve(__dirname, '../db/schema.sql'),
      'utf8',
    );
    await db.exec(schemaSql);
    await db.exec(schemaSql);

    categoryId = randomUUID();
    await db.query(
      `INSERT INTO categories (id, slug, name, description, sort_order)
       VALUES ($1, 'ao-so-mi', 'Áo Sơ Mi Nam', 'Danh mục kiểm thử bảng size', 1)`,
      [categoryId],
    );

    mensTopsChartId = randomUUID();
    const baseTopRows = [
      {
        sizeCode: 'L',
        heightMinCm: 170,
        heightMaxCm: 176,
        weightMinKg: 66,
        weightMaxKg: 73,
        bustCm: 104,
        shoulderCm: 46,
        lengthCm: 72,
      },
      {
        sizeCode: 'S',
        heightMinCm: 160,
        heightMaxCm: 167,
        weightMinKg: 52,
        weightMaxKg: 59,
        bustCm: 96,
        shoulderCm: 43,
        lengthCm: 68,
      },
      {
        sizeCode: 'XXL',
        heightMinCm: 178,
        heightMaxCm: 185,
        weightMinKg: 80,
        weightMaxKg: 88,
        bustCm: 112,
        shoulderCm: 49,
        lengthCm: 76,
      },
      {
        sizeCode: 'M',
        heightMinCm: 166,
        heightMaxCm: 172,
        weightMinKg: 59,
        weightMaxKg: 66,
        bustCm: 100,
        shoulderCm: 44.5,
        lengthCm: 70,
      },
      {
        sizeCode: 'XL',
        heightMinCm: 175,
        heightMaxCm: 181,
        weightMinKg: 73,
        weightMaxKg: 80,
        bustCm: 108,
        shoulderCm: 47.5,
        lengthCm: 74,
      },
    ];
    await db.query(
      `INSERT INTO size_charts (id, code, name, gender, garment_group, category_id, fit_note, measurements_jsonb)
       VALUES ($1, 'CHART_MENS_TOPS', 'Bảng Size Áo & Áo Khoác Nam (S–XXL)', $2, 'TOPS_OUTERWEAR_MEN', $3, 'Phom chuẩn nam Việt', $4::jsonb)`,
      [mensTopsChartId, Gender.MEN, categoryId, JSON.stringify(baseTopRows)],
    );

    const dbServiceStub = {
      getClient: async () => db,
      query: db.query.bind(db),
      transaction: db.transaction.bind(db),
    } as unknown as CatalogDbService;

    const meiliStub = {
      syncProducts: vi.fn(async () => undefined),
      searchProducts: vi.fn(async () => ({ hits: [], totalHits: 0 })),
      isConnected: () => false,
    } as unknown as MeilisearchService;

    catalogService = new CatalogService(
      { ...loadCatalogLookbookConfig(), nodeEnv: 'test' },
      dbServiceStub,
      meiliStub,
    );
  }, 90_000);

  afterAll(async () => {
    await db?.close();
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('sorts variant.skus S->M->L->XL->XXL, calibrates F1/F3/F5 fit rows from size_charts, and supports setting + resetting sizeMeasurementsOverride', async () => {
    // Deliberately insert SKUs in alphabetical scrambled order: L, M, S, XXL, XL
    const scrambledSizes = [SizeCode.L, SizeCode.M, SizeCode.S, SizeCode.XXL, SizeCode.XL];

    const f1Shirt = await catalogService.createAdminProduct({
      categoryId,
      sizeChartId: mensTopsChartId,
      name: 'Áo Thun Thể Thao Phom F1 Ôm Gọn',
      description: 'Áo thể thao co giãn thoáng khí',
      fabricComposition: '88% Poly · 12% Spandex',
      fitCode: 'F1_ATHLETIC',
      fitType: FitType.SLIM,
      variants: [
        {
          colorName: 'Đen',
          colorHex: '#111111',
          skus: scrambledSizes.map((sizeCode) => ({
            sizeCode,
            basePriceVnd: 290_000,
          })),
        },
      ],
    });

    const f3Shirt = await catalogService.createAdminProduct({
      categoryId,
      sizeChartId: mensTopsChartId,
      name: 'Áo Sơ Mi Oxford Phom F3 Tiêu Chuẩn',
      description: 'Sơ mi công sở lịch lãm',
      fabricComposition: '100% Cotton Oxford',
      fitCode: 'F3_REGULAR',
      fitType: FitType.REGULAR,
    });

    const f5Shirt = await catalogService.createAdminProduct({
      categoryId,
      sizeChartId: mensTopsChartId,
      name: 'Áo Khoác Oversized Phom F5 Boxy',
      description: 'Phom rộng Boxy hiện đại',
      fabricComposition: '100% Cotton Canvas',
      fitCode: 'F5_BOXY_BAGGY',
      fitType: FitType.OVERSIZE,
      physicalWidthCm: 58.5,
    });

    // (4) variant.skus MUST be sorted in natural order S -> M -> L -> XL -> XXL
    expect(f1Shirt.variants[0]!.skus.map((s) => s.sizeCode)).toEqual([
      'S',
      'M',
      'L',
      'XL',
      'XXL',
    ]);
    expect(f1Shirt.sizeChart?.rows.map((r) => r.sizeCode)).toEqual([
      'S',
      'M',
      'L',
      'XL',
      'XXL',
    ]);

    // (1) Inherited size_charts calibrated accurately across F1 < F3 < F5 (bustCm mapped to chestCm)
    expect(f1Shirt.sizeChart?.isProductOverride).toBe(false);
    expect(f3Shirt.sizeChart?.isProductOverride).toBe(false);
    expect(f5Shirt.sizeChart?.isProductOverride).toBe(false);
    expect(f5Shirt.physicalWidthCm).toBe(58.5);
    expect(f5Shirt.fitCode).toBe('F5_BOXY_BAGGY');

    const sF1 = f1Shirt.sizeChart!.rows.find((r) => r.sizeCode === 'S')!;
    const sF3 = f3Shirt.sizeChart!.rows.find((r) => r.sizeCode === 'S')!;
    const sF5 = f5Shirt.sizeChart!.rows.find((r) => r.sizeCode === 'S')!;

    expect(sF3.chestCm).toBe(96);
    expect(sF1.chestCm).toBeLessThan(sF3.chestCm!);
    expect(sF5.chestCm).toBeGreaterThan(sF3.chestCm!);
    expect(sF1.shoulderCm).toBeLessThan(sF3.shoulderCm!);
    expect(sF5.shoulderCm).toBeGreaterThan(sF3.shoulderCm!);

    // (2) Saving sizeMeasurementsOverride overrides product.sizeChart.rows with isProductOverride = true
    const overridden = await catalogService.updateAdminProduct(f3Shirt.id, {
      physicalWidthCm: 44.5,
      sizeMeasurementsOverride: [
        {
          sizeCode: SizeCode.L,
          heightMinCm: 171,
          heightMaxCm: 178,
          weightMinKg: 67,
          weightMaxKg: 75,
          chestCm: 109,
          shoulderCm: 47.5,
          lengthCm: 73.5,
        },
        {
          sizeCode: SizeCode.S,
          heightMinCm: 160,
          heightMaxCm: 167,
          weightMinKg: 52,
          weightMaxKg: 60,
          chestCm: 99,
          shoulderCm: 44,
          lengthCm: 69.5,
        },
      ],
    });
    expect(overridden.physicalWidthCm).toBe(44.5);
    expect(overridden.sizeChart?.isProductOverride).toBe(true);
    expect(overridden.sizeChart?.rows.map((r) => r.sizeCode)).toEqual(['S', 'L']);
    expect(overridden.sizeChart?.rows[0]?.chestCm).toBe(99);
    expect(overridden.sizeMeasurementsOverride?.map((r) => r.sizeCode)).toEqual(['S', 'L']);

    // (3) Passing sizeMeasurementsOverride: null restores automatic inherited calibrated chart!
    const restored = await catalogService.updateAdminProduct(f3Shirt.id, {
      sizeMeasurementsOverride: null,
    });
    expect(restored.sizeMeasurementsOverride).toBeNull();
    expect(restored.sizeChart?.isProductOverride).toBe(false);
    expect(restored.sizeChart?.rows.map((r) => r.sizeCode)).toEqual([
      'S',
      'M',
      'L',
      'XL',
      'XXL',
    ]);
    expect(restored.sizeChart?.rows[0]?.chestCm).toBe(96);
  });
});
