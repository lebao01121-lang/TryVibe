import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const STOREFRONT_ROOT = path.resolve(__dirname, '..', '..');

function resolveStorefrontPath(relPath: string): string {
  return path.join(STOREFRONT_ROOT, relPath);
}

function readStorefrontFile(relPath: string): string {
  return fs.readFileSync(resolveStorefrontPath(relPath), 'utf8');
}

const LEGACY_ANTIQUE_HEX_RE = /#(?:EBCF8F|B08A4A|8A672C|FBF7EF|F4EBDA|1C1410)\b/i;

describe('Phase 2 Minimalist Retail Storefront (YaMe.vn Editorial Retail Architecture)', () => {
  it('renders Editorial Lookbook Split (block-type-1) in CategoryQuickShopStrip.tsx with sharp 3:4 photo tiles', () => {
    const stripSrc = readStorefrontFile(
      'src/features/home/CategoryQuickShopStrip.tsx',
    );

    assert.ok(
      stripSrc.includes(
        'ÁO QUẦN PHOM F1–F5, GIÀY DÉP & NƯỚC HOA NAM — THIẾT YẾU, BỀN BỈ, ĐÚNG GU.',
      ),
    );
    assert.ok(stripSrc.includes(".normalize(\n      'NFC'") || stripSrc.includes(".normalize('NFC')"));
    assert.ok(stripSrc.includes('bg-[#FCFCFC]'));
    assert.ok(stripSrc.includes('aspect-[3/4]'));
    assert.ok(stripSrc.includes('rounded-none'));
    assert.equal(LEGACY_ANTIQUE_HEX_RE.test(stripSrc), false);

    for (const expectedText of [
      'data-testid="category-quick-shop-strip"',
      'Áo Thun, Polo & Dệt Kim Nam',
      'Áo Sơ Mi & Áo Khoác Nam',
      'Quần Jeans, Quần Tây & Short',
      'Nước Hoa EDP, Giày Dép & Phụ Kiện',
      "'/bo-suu-tap?category=ao-thun'",
      "'/bo-suu-tap?category=ao-khoac'",
      "'/bo-suu-tap?category=quan-jeans'",
      "'/bo-suu-tap?category=phu-kien'",
    ]) {
      assert.ok(
        stripSrc.includes(expectedText),
        `CategoryQuickShopStrip.tsx must include ${expectedText}`,
      );
    }
  });

  it('keeps app/page.tsx on YaMe #FCFCFC/#FFFFFF/#1C2024 sharp retail tokens without legacy Cinema/Atelier sections', () => {
    const homePageSrc = readStorefrontFile('src/app/page.tsx');

    assert.equal(homePageSrc.includes('IntroCurtain'), false);
    assert.equal(homePageSrc.includes('DynamicHeroStage'), false);
    assert.equal(homePageSrc.includes('DeferredHomeSections'), false);
    assert.ok(homePageSrc.includes('bg-[#FCFCFC]'));
    assert.ok(homePageSrc.includes('text-[#202020]'));
    assert.ok(homePageSrc.includes('<DualZoneSlidingShowcase'));
    assert.ok(homePageSrc.includes('<HomeRetailShowcaseShelves'));
    assert.ok(homePageSrc.includes('<CategoryQuickShopStrip'));
    assert.ok(homePageSrc.includes('<YaMeEditorialManifesto'));
    assert.equal(LEGACY_ANTIQUE_HEX_RE.test(homePageSrc), false);
  });

  it('keeps DualZoneSlidingShowcase, CenterPeekHeroCarousel, HomeRetailShowcaseShelves & YaMeEditorialManifesto clean while legacy Atelier sections stay pruned', () => {
    const showcaseSrc = readStorefrontFile('src/features/home/DualZoneSlidingShowcase.tsx');
    const heroSrc = readStorefrontFile('src/features/home/CenterPeekHeroCarousel.tsx');
    const shelvesSrc = readStorefrontFile('src/features/home/HomeRetailShowcaseShelves.tsx');
    const manifestoSrc = readStorefrontFile('src/features/home/YaMeEditorialManifesto.tsx');

    for (const [name, src] of [
      ['DualZoneSlidingShowcase.tsx', showcaseSrc],
      ['CenterPeekHeroCarousel.tsx', heroSrc],
      ['HomeRetailShowcaseShelves.tsx', shelvesSrc],
      ['YaMeEditorialManifesto.tsx', manifestoSrc],
    ] as const) {
      assert.equal(
        LEGACY_ANTIQUE_HEX_RE.test(src),
        false,
        `${name} must not contain legacy antique gold/cream/espresso hex tokens`,
      );
      assert.equal(
        /\bMath\.random\s*\(/.test(src),
        false,
        `${name} must not call Math.random()`,
      );
    }

    assert.ok(heroSrc.includes('fetchPriority="high"'));
    assert.ok(heroSrc.includes('video/webm'));
    assert.ok(heroSrc.includes('video/mp4'));
    assert.equal(heroSrc.includes('setInterval('), false);
    assert.ok(shelvesSrc.includes('THIẾT KẾ VỪA RA MẮT'));
    assert.ok(shelvesSrc.includes('PaginationBar'));
    assert.ok(manifestoSrc.includes('overflow-x-auto w-full'));

    for (const prunedRel of [
      'src/components/DynamicHeroStage.tsx',
      'src/components/hero/HeroShoppableFilmstrip.tsx',
      'src/features/occasion/OccasionShowcase.tsx',
      'src/features/atelier-story/AtelierCraftJourney.tsx',
      'src/features/finale/FinaleShowcase.tsx',
      'src/app/_components/DeferredHomeSections.tsx',
    ]) {
      assert.equal(
        fs.existsSync(resolveStorefrontPath(prunedRel)),
        false,
        `Orphaned legacy section must stay pruned: ${prunedRel}`,
      );
    }
  });

  it('verifies SiteHeader.tsx Sticky White YaMe 3-Column Mega-Menu & header invariants', () => {
    const headerSrc = readStorefrontFile('src/components/layout/SiteHeader.tsx');

    assert.ok(headerSrc.includes("brandName = 'TryVibe'"));
    assert.ok(headerSrc.includes("brandSub = 'Fashion Store'"));
    assert.ok(headerSrc.includes('function formatCompactAccountDisplay'));
    assert.ok(headerSrc.includes('--storefront-header-h'));
    assert.ok(headerSrc.includes('bg-[#FFFFFF]'));
    assert.ok(headerSrc.includes('bg-white/75'));
    assert.ok(headerSrc.includes('backdrop-blur-[10px]'));
    assert.equal(headerSrc.includes('DiagonalSlashSvg'), false);
    assert.equal(headerSrc.includes('stepBadge'), false);

    for (const megaToken of [
      'BALO · TÚI · VÍ · THẮT LƯNG',
      'GIÀY DÉP · BOXER · TẤT VỚ',
      'NƯỚC HOA EDP · NÓN NAM',
      'Non Branded · Thiết Yếu',
      'Seventy Seven · Năng Động',
      'The CEO · Công Sở Nam',
      'VIP',
      'CỬA HÀNG',
      '/phoi-do',
      "event.key === 'Escape'",
    ]) {
      assert.ok(
        headerSrc.includes(megaToken),
        `SiteHeader.tsx must include Mega-Menu invariant: ${megaToken}`,
      );
    }
  });

  it('verifies RetailProductCard.tsx sharp rounded-none anatomy, circular color swatches, and 1-click 3D Try-On', () => {
    const cardSrc = readStorefrontFile('src/components/RetailProductCard.tsx');

    assert.ok(cardSrc.includes('export function RetailProductCard'));
    assert.ok(cardSrc.includes('rounded-none'));
    assert.ok(cardSrc.includes('border-0'));
    assert.ok(cardSrc.includes('aspect-[3/4]'));
    assert.ok(cardSrc.includes('bg-[#F5F5F5]'));
    assert.ok(cardSrc.includes('bg-[#000000]'));
    assert.ok(cardSrc.includes('selectedVariantIdx'));
    assert.ok(cardSrc.includes('attachTryVibeGarmentDragData'));
    assert.ok(cardSrc.includes('Thử 3D'));
    assert.ok(cardSrc.includes('/thu-do-ai'));
  });
});
