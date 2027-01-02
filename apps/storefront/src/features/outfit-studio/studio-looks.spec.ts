import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { FitPreference } from '@atelier/contracts';
import { buildEditorialStoryCopy } from './presets';
import { computeRecommendedStudioSize } from './SizeGuideModal';

const FORBIDDEN_FAKE_MATCH_PCT_REGEX =
  /\b(?:8[5-9]|9\d)%\s*(?:phù hợp|hợp với|match|fit)/i;

describe('Atelier Studio Editorial Story & Size Guide Contract', () => {
  it('buildEditorialStoryCopy generates Vietnamese Quiet Luxury copy without forbidden fake-match-% regex', () => {
    const looks = [
      { label: 'Dạ Tiệc Đỏ Vang', occasion: 'Tiệc tối' },
      { label: 'Công Sở Thanh Lịch', occasion: 'Công sở' },
      { label: 'Nghỉ Dưỡng Lanh Pháp', occasion: 'Resort' },
    ] as const;

    for (const look of looks) {
      for (const variationSeed of [0, 1, 2]) {
        const copy = buildEditorialStoryCopy({
          customerName: variationSeed === 0 ? 'Minh Anh' : null,
          heightCm: 164,
          weightKg: 51,
          fitPreference: variationSeed === 1 ? 'SLIM' : 'REGULAR',
          activeLookLabel: look.label,
          occasionLabel: look.occasion,
          slotNames: ['Áo Sơ Mi Nam Oxford', 'Quần Tây Nam Xếp Ly'],
          fabricHighlights: ['Cotton Bông Ai Cập Pique', 'Linen hữu cơ Bỉ'],
          comboDiscountPct: 10,
          variationSeed,
        });

        assert.ok(copy.includes(look.label));
        assert.ok(copy.includes('164 cm'));
        assert.ok(copy.includes('51 kg'));
        assert.ok(copy.includes('Cotton Bông Ai Cập Pique'));
        assert.equal(
          FORBIDDEN_FAKE_MATCH_PCT_REGEX.test(copy),
          false,
          `Story copy for ${look.label} must NEVER trigger verify:ui fake match % gate`,
        );
      }
    }
  });

  it('computeRecommendedStudioSize returns valid canonical Men sizes across S-XXL', () => {
    const compact = computeRecommendedStudioSize({
      heightCm: 163,
      weightKg: 55,
      bustCm: 89,
      waistCm: 73,
      hipCm: 90,
      fitPreference: FitPreference.REGULAR,
    });
    assert.equal(compact.recommendedSize, 'S');

    const standard = computeRecommendedStudioSize({
      heightCm: 169,
      weightKg: 64,
      bustCm: 95,
      waistCm: 78,
      hipCm: 94,
      fitPreference: FitPreference.REGULAR,
    });
    assert.equal(standard.recommendedSize, 'M');

    const relaxedTall = computeRecommendedStudioSize({
      heightCm: 180,
      weightKg: 80,
      bustCm: 105,
      waistCm: 88,
      hipCm: 103,
      fitPreference: FitPreference.REGULAR,
    });
    assert.equal(relaxedTall.recommendedSize, 'XL');

    const xxl = computeRecommendedStudioSize({
      heightCm: 185,
      weightKg: 91,
      bustCm: 111,
      waistCm: 94,
      hipCm: 108,
      fitPreference: FitPreference.RELAXED,
    });
    assert.equal(xxl.recommendedSize, 'XXL');
  });

  it('retains Male studio model lookbook assets on disk and confirms female/legacy assets are completely removed', () => {
    const publicDir = path.resolve(process.cwd(), 'public', 'studio-looks');
    const requiredAssets = [
      'model-male-base.webp',
      'model-male-back.webp',
      'preset-cong-so-ceo.webp',
      'preset-dao-pho-weekend.webp',
      'preset-the-thao-active.webp',
      'preset-du-lich-outdoor.webp',
    ];
    for (const asset of requiredAssets) {
      const fullPath = path.join(publicDir, asset);
      assert.ok(
        fs.existsSync(fullPath),
        `Expected real-model asset missing at ${fullPath}`,
      );
      assert.ok(
        fs.statSync(fullPath).size > 5_000,
        `Expected non-empty image at ${fullPath}`,
      );
    }
    assert.equal(
      fs.existsSync(path.join(publicDir, ['model', 'female', 'base.webp'].join('-'))),
      false,
      'Pruned female studio asset must not exist on disk',
    );

    const legacyFiles = [
      'GarmentLayerStage.tsx',
      'VellAtelierStage.tsx',
      'VellStudioPanels.tsx',
      'AutoFittedGarmentCanvas.tsx',
      'autoCalibrateGarment.ts',
      'GhostMannequinSvg.tsx',
      'mannequinMetrics.ts',
      'compositor.ts',
      'vell-atelier-studio.module.css',
    ];
    const outfitStudioDir = path.resolve(
      process.cwd(),
      'src',
      'features',
      'outfit-studio',
    );
    for (const legacyFile of legacyFiles) {
      assert.equal(
        fs.existsSync(path.join(outfitStudioDir, legacyFile)),
        false,
        `Legacy 2D overlay file must be removed: ${legacyFile}`,
      );
    }
  });
});
