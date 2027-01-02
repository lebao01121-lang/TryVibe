import { describe, expect, it } from 'vitest';
import {
  calibrateSizeRowsForProductFit,
  classifyProductMeasurementKind,
  compareSizeCodesNatural,
  formatProductFabricWeightLabelVi,
  formatProductFitLabelVi,
  formatProductStretchLabelVi,
  getCanonicalSizeOrderRank,
  SizeChartDtoSchema,
  sortByNaturalSizeOrder,
  type SizeMeasurementRow,
} from '../index';

describe('@atelier/contracts — Natural Size Order, Fit F1-F5 Calibration & Product Measurement Display Helpers', () => {
  it('sorts alpha, numeric waist, EU footwear, dual sandal, volume & FREESIZE in natural progression without mutating input', () => {
    const alpha = ['L', 'M', 'S', 'XXL', 'XL'];
    expect(sortByNaturalSizeOrder(alpha, (s) => s)).toEqual(['S', 'M', 'L', 'XL', 'XXL']);
    expect(alpha).toEqual(['L', 'M', 'S', 'XXL', 'XL']);

    expect(
      sortByNaturalSizeOrder(['FREESIZE', '3XL', '2XL', 'XXL', 'XS', 'XXS'], (s) => s),
    ).toEqual(['XXS', 'XS', 'XXL', '2XL', '3XL', 'FREESIZE']);

    expect(sortByNaturalSizeOrder(['32', '29', '30', '28', '36'], (s) => s)).toEqual([
      '28',
      '29',
      '30',
      '32',
      '36',
    ]);

    expect(sortByNaturalSizeOrder(['42', '39', '40', '44', '41'], (s) => s)).toEqual([
      '39',
      '40',
      '41',
      '42',
      '44',
    ]);

    expect(sortByNaturalSizeOrder(['42-43', '38-39', '40-41'], (s) => s)).toEqual([
      '38-39',
      '40-41',
      '42-43',
    ]);

    expect(getCanonicalSizeOrderRank('S')).toBeLessThan(getCanonicalSizeOrderRank('M'));
    expect(compareSizeCodesNatural('XL', 'XXL')).toBeLessThan(0);
  });

  it('calibrates TOP rows across F1..F5, maps bustCm -> chestCm, and orders rows naturally', () => {
    const baseTopRows: SizeMeasurementRow[] = [
      {
        sizeCode: 'L',
        heightMinCm: 170,
        heightMaxCm: 177,
        weightMinKg: 68,
        weightMaxKg: 76,
        bustCm: 100,
        shoulderCm: 46,
        lengthCm: 71,
      },
      {
        sizeCode: 'S',
        heightMinCm: 160,
        heightMaxCm: 167,
        weightMinKg: 52,
        weightMaxKg: 60,
        bustCm: 90,
        shoulderCm: 43,
        lengthCm: 67,
      },
    ];

    const f1 = calibrateSizeRowsForProductFit(baseTopRows, {
      fitCode: 'F1_ATHLETIC',
      categorySlug: 'ao-thun-co-tron',
    });
    expect(f1.map((r) => r.sizeCode)).toEqual(['S', 'L']);
    expect(f1[0]).toMatchObject({ chestCm: 88, shoulderCm: 42, lengthCm: 66 });

    const f2 = calibrateSizeRowsForProductFit(baseTopRows, {
      fitCode: 'F2_SLIM',
      categorySlug: 'ao-so-mi-tay-dai',
    });
    expect(f2[0]).toMatchObject({ chestCm: 89, shoulderCm: 42.5, lengthCm: 66.5 });

    const f3 = calibrateSizeRowsForProductFit(baseTopRows, {
      fitCode: 'F3_REGULAR',
      categorySlug: 'ao-polo-henley',
    });
    expect(f3[0]).toMatchObject({ chestCm: 90, shoulderCm: 43, lengthCm: 67 });

    const f4 = calibrateSizeRowsForProductFit(baseTopRows, {
      fitCode: 'F4_LOOSE',
      categorySlug: 'ao-so-mi-tay-ngan',
    });
    expect(f4[0]).toMatchObject({ chestCm: 94, shoulderCm: 44.5, lengthCm: 68.5 });

    const f5 = calibrateSizeRowsForProductFit(baseTopRows, {
      fitCode: 'F5_BOXY_BAGGY',
      categorySlug: 'ao-khoac-thun',
    });
    expect(f5[0]).toMatchObject({ chestCm: 98, shoulderCm: 46, lengthCm: 69 });
  });

  it('calibrates FOOTWEAR (footLengthCm from CHART_MENS_SHOES lengthCm) and Quần Short lengthCm (46..53 cm)', () => {
    const shoeRows: SizeMeasurementRow[] = [
      {
        sizeCode: '42',
        heightMinCm: 170,
        heightMaxCm: 180,
        weightMinKg: 65,
        weightMaxKg: 80,
        lengthCm: 26.2,
      },
      {
        sizeCode: '39',
        heightMinCm: 160,
        heightMaxCm: 168,
        weightMinKg: 50,
        weightMaxKg: 62,
        lengthCm: 24.5,
      },
    ];
    const calShoes = calibrateSizeRowsForProductFit(shoeRows, {
      fitCode: 'F4_LOOSE',
      categorySlug: 'giay-nam',
      garmentCategory: 'SHOES_MEN',
    });
    expect(calShoes.map((r) => r.sizeCode)).toEqual(['39', '42']);
    expect(calShoes[0]?.footLengthCm).toBe(24.5);
    expect(calShoes[1]?.footLengthCm).toBe(26.2);

    const longTrouserChartRows: SizeMeasurementRow[] = [
      {
        sizeCode: '30',
        heightMinCm: 164,
        heightMaxCm: 172,
        weightMinKg: 58,
        weightMaxKg: 64,
        waistCm: 77,
        hipCm: 94,
        lengthCm: 99,
      },
    ];
    const calShorts = calibrateSizeRowsForProductFit(longTrouserChartRows, {
      fitCode: 'F4_LOOSE',
      categorySlug: 'quan-short-kaki-jeans',
      productName: 'Quần Short Jeans DurableTex Phom Rộng F4',
    });
    expect(calShorts[0]?.waistCm).toBe(77);
    expect(calShorts[0]?.hipCm).toBe(97);
    expect(calShorts[0]?.lengthCm).toBeGreaterThanOrEqual(46);
    expect(calShorts[0]?.lengthCm).toBeLessThanOrEqual(53);
  });

  it('classifies TOP / BOTTOM / FOOTWEAR / ACCESSORY accurately and formats Vietnamese labels cleanly', () => {
    expect(
      classifyProductMeasurementKind({
        categorySlug: 'ao-so-mi-tay-dai',
        name: 'Áo Sơ Mi Nam Oxford Tay Dài',
      }),
    ).toBe('TOP');
    expect(
      classifyProductMeasurementKind({
        categorySlug: 'quan-tay-cong-so',
        parentCategorySlug: 'quan-tay',
      }),
    ).toBe('BOTTOM');
    expect(
      classifyProductMeasurementKind({
        categorySlug: 'giay-nam',
        parentCategorySlug: 'giay-dep',
        physicalWidthCm: 10.5,
      }),
    ).toBe('FOOTWEAR');
    expect(
      classifyProductMeasurementKind({
        categorySlug: 'nuoc-hoa-edp',
        volumeMl: 50,
      }),
    ).toBe('ACCESSORY');
    expect(
      classifyProductMeasurementKind({
        categorySlug: 'balo',
        parentCategorySlug: 'phu-kien',
        physicalWidthCm: 30,
      }),
    ).toBe('ACCESSORY');

    expect(formatProductFitLabelVi('F1_ATHLETIC')).toBe('Phom F1 · Ôm gọn thể thao');
    expect(formatProductFitLabelVi(null, 'F4_LOOSE')).toBe('Phom F4 · Rộng thoải mái');
    expect(formatProductFitLabelVi('F5_BOXY_BAGGY')).toBe('Phom F5 · Rộng Boxy / Baggy');
    expect(formatProductStretchLabelVi('NONE')).toBe('Ít co giãn / Giữ phom');
    expect(formatProductStretchLabelVi('LIGHT')).toBe('Co giãn nhẹ 2 chiều');
    expect(formatProductStretchLabelVi('HIGH')).toBe('Co giãn tốt 4 chiều');
    expect(formatProductFabricWeightLabelVi('180')).toBe('180 gsm');
    expect(formatProductFabricWeightLabelVi('220 gsm')).toBe('220 gsm');
    expect(formatProductFabricWeightLabelVi('0')).toBeNull();
    expect(formatProductFabricWeightLabelVi('')).toBeNull();

    const parsedChart = SizeChartDtoSchema.parse({
      id: 'sc-1',
      code: 'CHART_MENS_TOPS',
      name: 'Bảng Size Áo Nam',
      gender: 'MEN',
      garmentCategory: 'TOPS_OUTERWEAR_MEN',
      isProductOverride: true,
      rows: [],
    });
    expect(parsedChart.isProductOverride).toBe(true);
  });
});
