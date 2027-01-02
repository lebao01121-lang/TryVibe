import { describe, expect, it } from 'vitest';
import {
  FitPreference,
  FitType,
  Gender,
  SizeCode,
  StretchLevel,
  type ProductFitStatsDto,
  type SizeChartDto,
} from '@atelier/contracts';
import {
  computeHonestSizeRecommendation,
  interpolateAnatomicalMeasurements,
  normalizeStretchLevel,
} from './size-recommender';

const MENS_TOPS_CHART: SizeChartDto = {
  id: 'chart-mens-tops-01',
  code: 'CHART_MENS_TOPS',
  name: 'Bảng size Áo Nam YaMe (S–XXL)',
  gender: Gender.MEN,
  garmentCategory: 'TOP',
  fitNote: 'Phom chuẩn nam giới Việt Nam F1–F5',
  rows: [
    {
      sizeCode: SizeCode.S,
      heightMinCm: 160,
      heightMaxCm: 167,
      weightMinKg: 52,
      weightMaxKg: 60,
      bustCm: 90,
      waistCm: 75,
      hipCm: 92,
      shoulderCm: 43,
    },
    {
      sizeCode: SizeCode.M,
      heightMinCm: 165,
      heightMaxCm: 172,
      weightMinKg: 60,
      weightMaxKg: 68,
      bustCm: 95,
      waistCm: 79,
      hipCm: 96,
      shoulderCm: 44.5,
    },
    {
      sizeCode: SizeCode.L,
      heightMinCm: 170,
      heightMaxCm: 177,
      weightMinKg: 68,
      weightMaxKg: 76,
      bustCm: 100,
      waistCm: 84,
      hipCm: 101,
      shoulderCm: 46,
    },
    {
      sizeCode: SizeCode.XL,
      heightMinCm: 174,
      heightMaxCm: 182,
      weightMinKg: 76,
      weightMaxKg: 84,
      bustCm: 105,
      waistCm: 89,
      hipCm: 106,
      shoulderCm: 47.5,
    },
    {
      sizeCode: SizeCode.XXL,
      heightMinCm: 177,
      heightMaxCm: 188,
      weightMinKg: 84,
      weightMaxKg: 96,
      bustCm: 111,
      waistCm: 95,
      hipCm: 112,
      shoulderCm: 49,
    },
  ],
};

const MENS_SHOES_CHART: SizeChartDto = {
  id: 'chart-mens-shoes-01',
  code: 'CHART_MENS_SHOES',
  name: 'Bảng size Giày Nam YaMe (39–44)',
  gender: Gender.MEN,
  garmentCategory: 'FOOTWEAR',
  fitNote: 'Đo chiều dài bàn chân từ gót tới ngón dài nhất (cm).',
  rows: [
    { sizeCode: SizeCode.EU39, heightMinCm: 160, heightMaxCm: 168, weightMinKg: 50, weightMaxKg: 62, bustCm: null, waistCm: null, hipCm: null, shoulderCm: null, lengthCm: 24.5 },
    { sizeCode: SizeCode.EU40, heightMinCm: 163, heightMaxCm: 172, weightMinKg: 54, weightMaxKg: 68, bustCm: null, waistCm: null, hipCm: null, shoulderCm: null, lengthCm: 25.0 },
    { sizeCode: SizeCode.EU41, heightMinCm: 167, heightMaxCm: 176, weightMinKg: 60, weightMaxKg: 74, bustCm: null, waistCm: null, hipCm: null, shoulderCm: null, lengthCm: 25.5 },
    { sizeCode: SizeCode.EU42, heightMinCm: 170, heightMaxCm: 180, weightMinKg: 65, weightMaxKg: 80, bustCm: null, waistCm: null, hipCm: null, shoulderCm: null, lengthCm: 26.2 },
    { sizeCode: SizeCode.EU43, heightMinCm: 174, heightMaxCm: 184, weightMinKg: 70, weightMaxKg: 88, bustCm: null, waistCm: null, hipCm: null, shoulderCm: null, lengthCm: 27.0 },
    { sizeCode: SizeCode.EU44, heightMinCm: 177, heightMaxCm: 188, weightMinKg: 75, weightMaxKg: 96, bustCm: null, waistCm: null, hipCm: null, shoulderCm: null, lengthCm: 27.7 },
  ],
};

function makeFitStats(overrides: Partial<ProductFitStatsDto> = {}): ProductFitStatsDto {
  return {
    productId: 'prod-01',
    totalReviews: 12,
    averageRating: 4.8,
    trueToSizePct: 75,
    runsSmallPct: 15,
    runsLargePct: 10,
    dominantFeedback: 'TRUE_TO_SIZE',
    ...overrides,
  };
}

describe('size-recommender (YaMe Men’s F1–F5 & Multi-Category Calibration)', () => {
  describe('normalizeStretchLevel', () => {
    it('normalizes valid stretch levels case-insensitively and falls back on unknown inputs', () => {
      expect(normalizeStretchLevel(' high ')).toBe('HIGH');
      expect(normalizeStretchLevel('medium')).toBe('MEDIUM');
      expect(normalizeStretchLevel('light')).toBe('LIGHT');
      expect(normalizeStretchLevel('low')).toBe('LOW');
      expect(normalizeStretchLevel('none')).toBe('NONE');
      expect(normalizeStretchLevel('ULTRA', StretchLevel.LIGHT)).toBe('LIGHT');
      expect(normalizeStretchLevel(undefined, StretchLevel.HIGH)).toBe('HIGH');
      expect(normalizeStretchLevel(null)).toBe('NONE');
    });
  });

  describe('interpolateAnatomicalMeasurements', () => {
    it('interpolates Men’s chest/waist/hip/shoulder measurements from height and weight', () => {
      const est = interpolateAnatomicalMeasurements({ heightCm: 172, weightKg: 66 });
      expect(est.interpolated).toBe(true);
      expect(est.interpolatedFields).toEqual(['bustCm', 'waistCm', 'hipCm', 'shoulderCm']);
      expect(est.chestCm).toBeGreaterThanOrEqual(90);
      expect(est.bustCm).toBe(est.chestCm);
      expect(est.waistCm).toBeGreaterThanOrEqual(75);
      expect(est.hipCm).toBeGreaterThanOrEqual(92);
      expect(est.shoulderCm).toBeGreaterThanOrEqual(42);
    });

    it('preserves explicit chestCm/waistCm/hipCm/shoulderCm measurements without interpolation', () => {
      const est = interpolateAnatomicalMeasurements({
        heightCm: 175,
        weightKg: 70,
        chestCm: 99.26,
        waistCm: 83.4,
        hipCm: 100.1,
        shoulderCm: 45.8,
      });
      expect(est.interpolated).toBe(false);
      expect(est.interpolatedFields).toEqual([]);
      expect(est.chestCm).toBe(99.3);
      expect(est.waistCm).toBe(83.4);
      expect(est.hipCm).toBe(100.1);
      expect(est.shoulderCm).toBe(45.8);
    });
  });

  describe('computeHonestSizeRecommendation — Men’s Tops, F1–F5 Ease & Shoes', () => {
    it('returns fallback size M with 0.5 confidence when size chart has no rows', () => {
      const result = computeHonestSizeRecommendation({
        request: {
          productSlug: 'ao-thun-nam-coolmax',
          heightCm: 170,
          weightKg: 64,
          fitPreference: FitPreference.REGULAR,
        },
        sizeChart: { ...MENS_TOPS_CHART, rows: [] },
        fitType: FitType.F3_REGULAR,
        stretchLevel: StretchLevel.NONE,
        fitCalibrationNote: 'Phom F3 Regular chuẩn nam Việt',
      });

      expect(result.recommendedSize).toBe(SizeCode.M);
      expect(result.confidence).toBe(0.5);
      expect(result.crowdAdjusted).toBe(false);
      expect(result.measurementBreakdown).toEqual([]);
      expect(result.fitZones).toHaveLength(4);
      expect(result.allSizesFitZones.XXL).toHaveLength(4);
    });

    it('selects exact matching size L with high confidence when Men’s 174cm / 72kg metrics match', () => {
      const result = computeHonestSizeRecommendation({
        request: {
          productSlug: 'ao-polo-det-kim-bong-ai-cap',
          heightCm: 174,
          weightKg: 72,
          chestCm: 100,
          waistCm: 84,
          hipCm: 101,
          shoulderCm: 46,
          fitPreference: FitPreference.REGULAR,
        },
        sizeChart: MENS_TOPS_CHART,
        fitType: FitType.F3_REGULAR,
        stretchLevel: StretchLevel.LIGHT,
        fitCalibrationNote: 'Phom F3 Regular đứng vai gọn gàng',
        fitStats: makeFitStats({ totalReviews: 20, trueToSizePct: 85, runsSmallPct: 10, runsLargePct: 5 }),
      });

      expect(result.recommendedSize).toBe(SizeCode.L);
      expect(result.confidence).toBeGreaterThanOrEqual(0.85);
      expect(result.crowdAdjusted).toBe(false);
      expect(result.measurementBreakdown).toHaveLength(6);
      expect(result.measurementBreakdown.every((m) => m.verdict === 'IDEAL')).toBe(true);
      expect(result.alternatives.map((a) => a.sizeCode)).toEqual([SizeCode.XL, SizeCode.M]);
    });

    it('handles compact S and tall/muscular XXL Men’s measurements safely', () => {
      const compact = computeHonestSizeRecommendation({
        request: {
          productSlug: 'ao-thun-nam',
          heightCm: 162,
          weightKg: 54,
          chestCm: 89,
          waistCm: 74,
          hipCm: 91,
          shoulderCm: 42.5,
          fitPreference: FitPreference.REGULAR,
        },
        sizeChart: MENS_TOPS_CHART,
        fitType: FitType.F5_BOXY_BAGGY,
        stretchLevel: StretchLevel.HIGH,
        fitCalibrationNote: null,
      });

      expect(compact.recommendedSize).toBe(SizeCode.S);
      expect(compact.confidence).toBeGreaterThanOrEqual(0.48);

      const muscular = computeHonestSizeRecommendation({
        request: {
          productSlug: 'ao-khoac-gio-nam',
          heightCm: 185,
          weightKg: 91,
          chestCm: 112,
          waistCm: 95,
          hipCm: 112,
          shoulderCm: 49.5,
          fitPreference: FitPreference.REGULAR,
        },
        sizeChart: MENS_TOPS_CHART,
        fitType: FitType.F2_SLIM,
        stretchLevel: StretchLevel.NONE,
        fitCalibrationNote: null,
      });

      expect(muscular.recommendedSize).toBe(SizeCode.XXL);
      expect(muscular.alternatives.map((a) => a.sizeCode)).toEqual([SizeCode.XL]);
    });

    it('auto sizes up on non-stretch Oxford shirt when F1 Athletic shoulder zone is TIGHT', () => {
      const result = computeHonestSizeRecommendation({
        request: {
          productSlug: 'ao-so-mi-nam-oxford',
          heightCm: 169,
          weightKg: 64,
          chestCm: 95,
          waistCm: 80,
          hipCm: 96,
          shoulderCm: 45.6, // tighter than M shoulder (44.5 + 0.4 F1 ease = 44.9)
          fitPreference: FitPreference.REGULAR,
        },
        sizeChart: MENS_TOPS_CHART,
        fitType: FitType.F1_ATHLETIC,
        stretchLevel: StretchLevel.NONE,
        fitCalibrationNote: null,
      });

      expect(result.recommendedSize).toBe(SizeCode.L);
      expect(result.rationaleVi).toContain('không co giãn');
    });

    it('recommends exact EU Men’s shoe size from footLengthCm (26.2cm -> EU 42)', () => {
      const shoe = computeHonestSizeRecommendation({
        request: {
          productSlug: 'giay-sneaker-nam-da-trang',
          heightCm: 174,
          weightKg: 70,
          footLengthCm: 26.2,
          fitPreference: FitPreference.REGULAR,
        },
        sizeChart: MENS_SHOES_CHART,
        fitType: FitType.F3_REGULAR,
        stretchLevel: StretchLevel.NONE,
        fitCalibrationNote: null,
      });

      expect(shoe.recommendedSize).toBe(SizeCode.EU42);
      expect(shoe.confidence).toBeGreaterThanOrEqual(0.7);
    });
  });

  describe('computeHonestSizeRecommendation — Crowd-Fit Calibration', () => {
    it('bumps recommended size up when verified reviews report runsSmallPct >= 50%', () => {
      const baseReq = {
        productSlug: 'ao-blazer-nam',
        heightCm: 170,
        weightKg: 65,
        chestCm: 95,
        waistCm: 79,
        hipCm: 96,
        shoulderCm: 44.5,
        fitPreference: FitPreference.REGULAR,
      };

      const runsSmall = computeHonestSizeRecommendation({
        request: baseReq,
        sizeChart: MENS_TOPS_CHART,
        fitType: FitType.F3_REGULAR,
        stretchLevel: StretchLevel.LIGHT,
        fitCalibrationNote: null,
        fitStats: makeFitStats({
          totalReviews: 15,
          trueToSizePct: 25,
          runsSmallPct: 68,
          runsLargePct: 7,
          dominantFeedback: 'RUNS_SMALL',
        }),
      });

      expect(runsSmall.recommendedSize).toBe(SizeCode.L);
      expect(runsSmall.crowdAdjusted).toBe(true);
      expect(runsSmall.crowdAdjustmentReason).toContain('68%');
      expect(runsSmall.crowdAdjustmentReason).toContain('Size L');
    });

    it('lowers recommended size down when verified reviews report runsLargePct >= 55%', () => {
      const runsLarge = computeHonestSizeRecommendation({
        request: {
          productSlug: 'ao-thun-boxy-nam',
          heightCm: 170,
          weightKg: 65,
          chestCm: 95,
          waistCm: 79,
          hipCm: 96,
          shoulderCm: 44.5,
          fitPreference: FitPreference.REGULAR,
        },
        sizeChart: MENS_TOPS_CHART,
        fitType: FitType.F5_BOXY_BAGGY,
        stretchLevel: StretchLevel.LIGHT,
        fitCalibrationNote: null,
        fitStats: makeFitStats({
          totalReviews: 9,
          trueToSizePct: 30,
          runsSmallPct: 5,
          runsLargePct: 65,
          dominantFeedback: 'RUNS_LARGE',
        }),
      });

      expect(runsLarge.recommendedSize).toBe(SizeCode.S);
      expect(runsLarge.crowdAdjusted).toBe(true);
      expect(runsLarge.crowdAdjustmentReason).toContain('Size S');
    });

    it('keeps XXL with runs-small rationale when already at largest size in chart', () => {
      const res = computeHonestSizeRecommendation({
        request: {
          productSlug: 'blazer-xxl-nam',
          heightCm: 184,
          weightKg: 89,
          chestCm: 111,
          waistCm: 95,
          hipCm: 112,
          shoulderCm: 49,
          fitPreference: FitPreference.REGULAR,
        },
        sizeChart: MENS_TOPS_CHART,
        fitType: FitType.F3_REGULAR,
        stretchLevel: StretchLevel.LIGHT,
        fitCalibrationNote: null,
        fitStats: makeFitStats({ totalReviews: 8, runsSmallPct: 60, trueToSizePct: 30, runsLargePct: 10 }),
      });

      expect(res.recommendedSize).toBe(SizeCode.XXL);
      expect(res.crowdAdjusted).toBe(false);
      expect(res.rationaleVi).toContain('60%');
    });
  });
});
