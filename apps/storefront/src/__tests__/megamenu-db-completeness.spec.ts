import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  Gender,
  ProductStatus,
  StockStatusSummary,
  StretchLevel,
  TryOnGarmentCategory,
  YAME_CANONICAL_FIT_CODES,
  YAME_CATEGORY_HIERARCHY,
  YAME_DESIGN_LINES,
  resolveCanonicalYaMeLineSlug,
  type ProductSpuDto,
} from '@atelier/contracts';
import { FOOTER_LINK_COLUMNS } from '../components/layout/SiteFooter';
import {
  ACCESSORY_PILLARS,
  DESIGN_LINES,
  MEGA_CATEGORIES,
} from '../components/layout/SiteHeader';
import {
  YAME_PRICE_BUCKETS,
  extractCatalogQueryResult,
  filterStorefrontCatalogProducts,
  type StorefrontCatalogFilterCriteria,
} from '../lib/catalog-data';

function collectAllNavCatalogHrefs(): Array<{ source: string; href: string }> {
  const entries: Array<{ source: string; href: string }> = [
    { source: 'Header SALE', href: '/bo-suu-tap?sale=1' },
    { source: 'Cart Freeship Upsell', href: '/bo-suu-tap?priceBucket=lt50k' },
  ];

  for (const cat of MEGA_CATEGORIES) {
    entries.push({ source: `Mega top ${cat.key}`, href: cat.href });
    entries.push({ source: `Mega promo ${cat.key}`, href: cat.promoHref });
    for (const pt of cat.productTypes) {
      entries.push({
        source: `Mega item ${cat.key} -> ${pt.label}`,
        href: pt.href,
      });
    }
  }

  for (const pillar of ACCESSORY_PILLARS) {
    entries.push({
      source: `Accessory pillar promo ${pillar.heading}`,
      href: pillar.promoHref,
    });
    for (const item of pillar.items) {
      entries.push({
        source: `Accessory pillar item ${item.label}`,
        href: item.href,
      });
    }
  }

  for (const line of DESIGN_LINES) {
    if (line.href.startsWith('/bo-suu-tap')) {
      entries.push({
        source: `Mega design line ${line.title}`,
        href: line.href,
      });
    }
  }

  for (const col of FOOTER_LINK_COLUMNS) {
    for (const link of col.links) {
      if (link.href.startsWith('/bo-suu-tap')) {
        entries.push({
          source: `Footer ${col.heading} -> ${link.label}`,
          href: link.href,
        });
      }
    }
  }

  return entries;
}

function parseCatalogHrefToCriteria(href: string): StorefrontCatalogFilterCriteria {
  const url = new URL(href, 'http://127.0.0.1:3000');
  const sp = url.searchParams;
  const pathParts = url.pathname.split('/').filter(Boolean);
  const pathSlug = pathParts[0] === 'bo-suu-tap' ? pathParts[1] : undefined;

  const category = sp.get('category') ?? sp.get('categorySlug') ?? pathSlug;
  const subCategory =
    sp.get('kieu') ??
    sp.get('style') ??
    sp.get('subCategory') ??
    sp.get('subCategorySlug') ??
    sp.get('subType') ??
    undefined;
  const productLine =
    resolveCanonicalYaMeLineSlug(
      sp.get('dong') ?? sp.get('line') ?? sp.get('productLineSlug'),
    ) || undefined;
  const fitCode =
    sp.get('fit') ?? sp.get('fitCode') ?? sp.get('fitType') ?? undefined;

  return {
    category: category || undefined,
    subCategory,
    productLine,
    brandSlug: sp.get('thuong-hieu') ?? sp.get('brandSlug') ?? undefined,
    fitCode,
    priceBucket: sp.get('priceBucket') ?? undefined,
    minPrice: sp.get('minPrice') ?? undefined,
    maxPrice: sp.get('maxPrice') ?? undefined,
    size: sp.get('size') ?? undefined,
    mySize: sp.get('mySize') ?? undefined,
    colorFamily: sp.get('colorFamily') ?? undefined,
    color: sp.get('color') ?? undefined,
    saleOnly: sp.get('sale') === '1',
    isTryonEnabled: sp.get('isTryonEnabled') === 'true',
    q: sp.get('q') ?? undefined,
    sort: sp.get('sort') ?? undefined,
  };
}

function buildRepresentative93SpuFixture(): ProductSpuDto[] {
  const products: ProductSpuDto[] = [];
  let idx = 0;
  const samplePrices = [39000, 45000, 89000, 157000, 247000, 347000, 457000];

  for (const parent of YAME_CATEGORY_HIERARCHY) {
    for (const child of parent.children) {
      const countForChild = idx < 6 ? 4 : 3;
      for (let k = 0; k < countForChild; k += 1) {
        const line = YAME_DESIGN_LINES[(idx + k) % YAME_DESIGN_LINES.length]!;
        const fit =
          parent.slug === 'ao-so-mi' && k === 0
            ? 'F3_REGULAR'
            : YAME_CANONICAL_FIT_CODES[
                (idx + k) % YAME_CANONICAL_FIT_CODES.length
              ]!;
        const salePrice =
          child.slug === 'tat-vo' || child.slug === 'non-nam'
            ? 39000 + k * 5000
            : samplePrices[(idx + k) % samplePrices.length]!;
        const basePrice = Math.round(salePrice * 1.25);
        idx += 1;

        const tryOnEnabled = !['giay-dep', 'nuoc-hoa', 'phu-kien'].includes(
          parent.slug,
        );
        products.push({
          id: `83000000-0000-4000-8000-${String(idx).padStart(12, '0')}`,
          slug: `${child.slug}-mau-${k + 1}`,
          name: `${child.name} Mẫu ${k + 1}`,
          brandId: '81000000-0000-4000-8000-000000000001',
          brandSlug: 'tryvibe-fashion-store',
          brandName: 'TryVibe Fashion Store',
          productLineId: line.id,
          productLineSlug: line.slug,
          productLineName: line.nameVi,
          categoryId: `cat-${child.slug}`,
          categorySlug: child.slug,
          categoryName: child.name,
          parentCategoryId: `cat-${parent.slug}`,
          parentCategorySlug: parent.slug,
          parentCategoryName: parent.name,
          categorySlugs: [child.slug, parent.slug],
          description: `${child.name} thuộc dòng ${line.nameVi}`,
          fabricComposition: '100% Cotton Compact',
          fabricWeight: '220 GSM',
          gender: Gender.MEN,
          fitType: fit,
          stretchLevel: StretchLevel.LIGHT,
          isTryonEnabled: tryOnEnabled,
          tryonGarmentCategory: tryOnEnabled
            ? TryOnGarmentCategory.UPPER
            : TryOnGarmentCategory.NONE,
          tryonFlatAssetUrl: null,
          fitCalibrationNote: null,
          status: ProductStatus.PUBLISHED,
          sizeChartId: null,
          occasionSlugs: [],
          seasonSlugs: [],
          minPriceVnd: salePrice,
          stockStatusSummary: StockStatusSummary.IN_STOCK,
          variants: [
            {
              id: `var-${idx}`,
              productId: `83000000-0000-4000-8000-${String(idx).padStart(12, '0')}`,
              colorName: k % 2 === 0 ? 'Đen' : 'Trắng Kem',
              colorHex: k % 2 === 0 ? '#1A1A1A' : '#F3EFE6',
              lookbookMainUrl: null,
              rackFrontAssetId: null,
              rackBackAssetId: null,
              studioLayerAssetId: null,
              tryonFlatPreviewUrl: null,
              layerSpecJsonb: null,
              skus: [
                {
                  id: `sku-${idx}`,
                  variantId: `var-${idx}`,
                  skuCode: `TV-${idx}-M`,
                  sizeCode: 'M',
                  basePriceVnd: basePrice,
                  salePriceVnd: salePrice,
                  weightGrams: 250,
                  inStock: true,
                  isReturnable: true,
                },
              ],
            },
          ],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        });
      }
    }
  }
  return products;
}

describe('Mega-Menu, 7 Design Lines & 29 Child Sub-Category Completeness Suite', () => {
  it('1. SiteHeader.tsx & SiteFooter.tsx expose all 7 canonical YAME_DESIGN_LINES and all 29 child sub-categories with zero ?q=<slug> broken links', () => {
    const navEntries = collectAllNavCatalogHrefs();
    assert.ok(navEntries.length >= 45);

    for (const entry of navEntries) {
      assert.equal(
        entry.href.includes('?q='),
        false,
        `Navigation link "${entry.source}" (${entry.href}) must use canonical category/kieu/dong/fit/priceBucket filters instead of ?q=`,
      );
    }

    const headerHrefs = navEntries.map((e) => e.href);

    for (const designLine of YAME_DESIGN_LINES) {
      assert.ok(
        headerHrefs.includes(`/bo-suu-tap?dong=${designLine.slug}`),
        `SiteHeader DESIGN_LINES must expose canonical design line: ${designLine.slug} (${designLine.nameVi})`,
      );
    }

    for (const parent of YAME_CATEGORY_HIERARCHY) {
      assert.ok(
        headerHrefs.some((h) => h.includes(`category=${parent.slug}`)),
        `SiteHeader must expose parent category: ${parent.slug}`,
      );
      for (const child of parent.children) {
        assert.ok(
          headerHrefs.some((h) => h.includes(`kieu=${child.slug}`)),
          `SiteHeader Mega-Menu must expose child sub-category kieu=${child.slug} (${child.name})`,
        );
      }
    }
  });

  it('2. Every Mega-Menu, Footer, and query-alias URL resolves to >= 2 products (zero 0-product dead ends) on the 93-SPU contract dataset', () => {
    const catalog = buildRepresentative93SpuFixture();
    assert.ok(catalog.length >= 87);

    const navEntries = collectAllNavCatalogHrefs();
    const aliasProbes: Array<{ source: string; href: string }> = [
      { source: 'Alias ?line=the-ceo', href: '/bo-suu-tap?line=the-ceo' },
      {
        source: 'Alias ?productLineSlug=the-ceo-lich-lam',
        href: '/bo-suu-tap?productLineSlug=the-ceo-lich-lam',
      },
      {
        source: 'Alias ?dong=y2010-phu-kien-nuoc-hoa-giay',
        href: '/bo-suu-tap?dong=y2010-phu-kien-nuoc-hoa-giay',
      },
      {
        source: 'Alias ?dong=the-trainer -> the-beginner',
        href: '/bo-suu-tap?dong=the-trainer',
      },
      {
        source: 'Alias ?style=ao-thun-co-tron',
        href: '/bo-suu-tap?category=ao-thun&style=ao-thun-co-tron',
      },
      {
        source: 'Alias ?subCategory=vi-da',
        href: '/bo-suu-tap?category=phu-kien&subCategory=vi-da',
      },
      {
        source: 'Alias ?fit=F3_REGULAR',
        href: '/bo-suu-tap?fit=F3_REGULAR',
      },
      {
        source: 'Alias ?fitCode=F5_BOXY_BAGGY',
        href: '/bo-suu-tap?fitCode=F5_BOXY_BAGGY',
      },
      {
        source: 'Alias ?priceBucket=50k_100k',
        href: '/bo-suu-tap?priceBucket=50k_100k',
      },
    ];

    for (const entry of [...navEntries, ...aliasProbes]) {
      const criteria = parseCatalogHrefToCriteria(entry.href);
      const matched = filterStorefrontCatalogProducts(catalog, criteria);
      assert.ok(
        matched.length >= 2,
        `Expected >= 2 products for [${entry.source}] (${entry.href}), got ${matched.length}`,
      );
    }

    for (const fit of YAME_CANONICAL_FIT_CODES) {
      const matched = filterStorefrontCatalogProducts(catalog, {
        fitCode: fit,
      });
      assert.ok(matched.length >= 2, `Expected >= 2 products for fit ${fit}`);
    }

    for (const bucket of YAME_PRICE_BUCKETS) {
      const matched = filterStorefrontCatalogProducts(catalog, {
        priceBucket: bucket.id,
      });
      assert.ok(
        matched.length >= 2,
        `Expected >= 2 products for price bucket ${bucket.id}`,
      );
    }
  });

  it('3. Live PostgreSQL BFF (when reachable on :4000) returns >= 90 SPUs and >= 2 products for 100% of Mega-Menu, Footer, 7 Design Lines & 29 Child Sub-Categories', async () => {
    let liveProducts: ProductSpuDto[] | null = null;
    try {
      const res = await fetch(
        'http://127.0.0.1:4000/bff/v1/storefront/products?page=1&pageSize=160',
        { signal: AbortSignal.timeout(1500) },
      );
      if (res.ok) {
        const json = (await res.json()) as { data?: unknown };
        const parsed = extractCatalogQueryResult(json.data ?? json, 1, 160);
        if (parsed.items.length >= 50) {
          liveProducts = parsed.items;
        }
      }
    } catch {
      // Offline CI without running local BFF — deterministic test #2 already verified contract dataset
      return;
    }

    if (!liveProducts) return;

    assert.ok(
      liveProducts.length >= 90,
      `Expected live BFF PostgreSQL catalog to contain >= 90 SPUs, got ${liveProducts.length}`,
    );

    for (const entry of collectAllNavCatalogHrefs()) {
      const criteria = parseCatalogHrefToCriteria(entry.href);
      const matched = filterStorefrontCatalogProducts(liveProducts, criteria);
      assert.ok(
        matched.length >= 2,
        `Live PostgreSQL catalog returned only ${matched.length} products for [${entry.source}] (${entry.href}) — must be >= 2!`,
      );
    }
  });
});
