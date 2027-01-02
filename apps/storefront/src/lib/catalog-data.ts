import {
  COLOR_FAMILY_CATALOG,
  YAME_CATEGORY_HIERARCHY,
  YAME_FIT_LABELS_VI,
  expandYaMeCategoryFilterSlugs,
  foldVietnamese as foldCatalogSearch,
  isPrimaryStoreBrandSlug,
  normalizeColorFamily,
  normalizeYaMeFitType,
  resolveCanonicalYaMeLineSlug,
  type ProductSpuDto,
  type YaMeFitCode,
} from '@atelier/contracts';
import { normalizeMediaUrl } from './media-url';

export interface CategoryNavItem {
  slug: string;
  name: string;
  count?: number;
}

export interface CatalogFacetBucket {
  slug: string;
  label: string;
  count: number;
}

export interface CatalogColorFamilyBucket extends CatalogFacetBucket {
  hex: string;
}

export interface CatalogFacetDistribution {
  categories: CatalogFacetBucket[];
  colorFamilies: CatalogColorFamilyBucket[];
  fitCodes?: CatalogFacetBucket[];
  occasions: CatalogFacetBucket[];
  seasons: CatalogFacetBucket[];
  priceRange: {
    minVnd: number;
    maxVnd: number;
  } | null;
}

export interface CatalogQueryResult {
  items: ProductSpuDto[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  facetDistribution: CatalogFacetDistribution;
}

export interface ActiveFlashSaleItemView {
  id?: string;
  flashSaleId: string;
  flashSaleTitle?: string;
  startsAt?: string;
  endsAt: string;
  skuId: string;
  productId?: string;
  productSlug?: string;
  productName?: string;
  imageUrl?: string | null;
  flashPriceVnd: number;
  originalPriceVnd?: number;
  flashQuota: number;
  soldQty: number;
  maxPerUser?: number;
}

export interface ActiveFlashSaleEventView {
  id: string;
  campaignId?: string | null;
  title: string;
  slug?: string | null;
  status: string;
  startsAt: string;
  endsAt: string;
  items: ActiveFlashSaleItemView[];
}

export interface StorefrontCampaignView {
  id: string;
  code?: string;
  slug: string;
  name: string;
  subtitle?: string | null;
  description?: string | null;
  type?: string;
  campaignType?: string;
  status: string;
  isEnded?: boolean;
  endedMessage?: string | null;
  exploreCollectionUrl?: string | null;
  heroBannerUrl?: string | null;
  mobileBannerUrl?: string | null;
  heroImageUrl?: string | null;
  bannerImageUrl?: string | null;
  heroVideoUrl?: string | null;
  videoDesktopUrl?: string | null;
  videoMobileUrl?: string | null;
  themeColorHex?: string | null;
  ctaLabel?: string | null;
  startsAt?: string | null;
  endsAt?: string | null;
  targetCategorySlugs?: string[];
  targetProductIds?: string[];
  targetProductSlugs?: string[];
  featuredProductSlugs?: string[];
  seoTitle?: string | null;
  seoDescription?: string | null;
  ogImageUrl?: string | null;
  flashSales?: ActiveFlashSaleEventView[];
  products?: ProductSpuDto[];
}

export const YAME_PRICE_BUCKETS = [
  { id: 'lt50k', label: 'Dưới 50.000₫', shortLabel: '< 50.000₫', min: '', max: '49999' },
  { id: '50k-100k', label: '50.000₫ – 100.000₫', shortLabel: '50–100K', min: '50000', max: '100000' },
  { id: '100k-200k', label: '100.000₫ – 200.000₫', shortLabel: '100–200K', min: '100000', max: '200000' },
  { id: '200k-400k', label: '200.000₫ – 400.000₫', shortLabel: '200–400K', min: '200000', max: '400000' },
  { id: 'gt400k', label: 'Trên 400.000₫', shortLabel: '> 400K', min: '400001', max: '' },
] as const;
export type YaMePriceBucketId = (typeof YAME_PRICE_BUCKETS)[number]['id'];

export const matchesYaMePriceBucket = (priceVnd: number, bucketId: string): boolean => {
  const normId = bucketId.trim().toLowerCase().replace(/_/g, '-');
  const b = YAME_PRICE_BUCKETS.find((x) => x.id === normId);
  if (!b) return true;
  if (b.min && priceVnd < Number(b.min)) return false;
  if (b.max && priceVnd > Number(b.max)) return false;
  return true;
};

export interface StorefrontCatalogFilterCriteria {
  category?: string;
  subCategory?: string;
  productLine?: string;
  brandSlug?: string;
  fitCode?: string;
  priceBucket?: string;
  minPrice?: string;
  maxPrice?: string;
  size?: string;
  mySize?: string;
  colorFamily?: string;
  color?: string;
  occasion?: string;
  occasionProductSlugs?: readonly string[];
  season?: string;
  seasonProductSlugs?: readonly string[];
  saleOnly?: boolean;
  isTryonEnabled?: boolean;
  q?: string;
  sort?: string;
}

export function matchesColorFamily(
  product: ProductSpuDto,
  targetFamilySlug: string,
): boolean {
  const want = targetFamilySlug.trim().toLowerCase();
  if (!want) return true;
  if (
    product.colorFamily &&
    normalizeColorFamily(product.colorFamily).slug === want
  ) {
    return true;
  }
  return product.variants.some(
    (v) =>
      normalizeColorFamily(
        (v as { colorFamily?: string | null }).colorFamily || v.colorName,
      ).slug === want,
  );
}

export function productMatchesCategorySlug(
  product: ProductSpuDto,
  rawSlug: string,
): boolean {
  const expanded = new Set(expandYaMeCategoryFilterSlugs(rawSlug));
  if (expanded.size === 0) return true;
  const prodSlugs = [
    product.categorySlug,
    product.parentCategorySlug,
    ...(product.categorySlugs ?? []),
  ].filter((s): s is string => Boolean(s));
  return prodSlugs.some((s) => expanded.has(s.trim().toLowerCase()));
}

export function filterStorefrontCatalogProducts(
  allProducts: readonly ProductSpuDto[],
  criteria: StorefrontCatalogFilterCriteria,
  flashLookup?: ReturnType<typeof buildFlashSaleLookup>,
): ProductSpuDto[] {
  const wantLine = resolveCanonicalYaMeLineSlug(criteria.productLine);
  const wantBrand = (criteria.brandSlug ?? '').trim().toLowerCase();
  const wantPrimaryBrand = wantBrand ? isPrimaryStoreBrandSlug(wantBrand) : false;
  const wantFit = criteria.fitCode ? normalizeYaMeFitType(criteria.fitCode) : null;
  const wantSize = (criteria.mySize || criteria.size || '').trim().toUpperCase();
  const requireSizeStock = Boolean(criteria.mySize);
  const wantColorFamily = (criteria.colorFamily ?? '').trim().toLowerCase();
  const wantColor = foldCatalogSearch((criteria.color ?? '').trim());
  const minVnd = criteria.minPrice ? Number(criteria.minPrice) : Number.NaN;
  const maxVnd = criteria.maxPrice ? Number(criteria.maxPrice) : Number.NaN;
  const qFolded = foldCatalogSearch((criteria.q ?? '').trim());

  const filtered = allProducts.filter((p) => {
    if (criteria.category && !productMatchesCategorySlug(p, criteria.category)) {
      return false;
    }
    if (criteria.subCategory && !productMatchesCategorySlug(p, criteria.subCategory)) {
      return false;
    }
    if (wantLine) {
      const prodLine = resolveCanonicalYaMeLineSlug(p.productLineSlug);
      if (prodLine !== wantLine) return false;
    }
    if (wantBrand) {
      const pBrand = (p.brandSlug ?? '').toLowerCase();
      const byName = p.brandName.toLowerCase().replace(/\s+/g, '-');
      const ok =
        pBrand === wantBrand ||
        byName === wantBrand ||
        (wantPrimaryBrand && (!pBrand || isPrimaryStoreBrandSlug(pBrand)));
      if (!ok) return false;
    }
    if (wantFit && normalizeYaMeFitType(p.fitType) !== wantFit) {
      return false;
    }
    const flash = flashLookup ? findFlashSaleForProduct(p, flashLookup) : null;
    const effectivePrice = flash?.flashPriceVnd ?? p.minPriceVnd;
    if (
      criteria.priceBucket &&
      !matchesYaMePriceBucket(effectivePrice, criteria.priceBucket)
    ) {
      return false;
    }
    if (Number.isFinite(minVnd) && effectivePrice < minVnd) return false;
    if (Number.isFinite(maxVnd) && effectivePrice > maxVnd) return false;
    if (wantSize) {
      const hasSize = p.variants.some((v) =>
        v.skus.some(
          (sku) =>
            sku.sizeCode.toUpperCase() === wantSize &&
            (!requireSizeStock || sku.inStock),
        ),
      );
      if (!hasSize) return false;
    }
    if (wantColorFamily) {
      if (!matchesColorFamily(p, wantColorFamily)) return false;
    } else if (wantColor) {
      const hasRawColor = p.variants.some((v) =>
        foldCatalogSearch(v.colorName).includes(wantColor),
      );
      if (!hasRawColor) return false;
    }
    if (criteria.occasion) {
      const wantOcc = criteria.occasion.trim().toLowerCase();
      const occSet = criteria.occasionProductSlugs
        ? new Set(criteria.occasionProductSlugs.map((s) => s.toLowerCase()))
        : null;
      const byProdOcc = (p.occasionSlugs ?? []).some(
        (s) => s.toLowerCase() === wantOcc,
      );
      const byOccList = occSet ? occSet.has(p.slug.toLowerCase()) : false;
      if (!byProdOcc && !byOccList && ((p.occasionSlugs?.length ?? 0) > 0 || (occSet?.size ?? 0) > 0)) {
        return false;
      }
    }
    if (criteria.season) {
      const wantSeason = criteria.season.trim().toLowerCase();
      const seasonSet = criteria.seasonProductSlugs
        ? new Set(criteria.seasonProductSlugs.map((s) => s.toLowerCase()))
        : null;
      const byProdSeason = (p.seasonSlugs ?? []).some(
        (s) => s.toLowerCase() === wantSeason,
      );
      const bySeasonList = seasonSet ? seasonSet.has(p.slug.toLowerCase()) : false;
      if (!byProdSeason && !bySeasonList && ((p.seasonSlugs?.length ?? 0) > 0 || (seasonSet?.size ?? 0) > 0)) {
        return false;
      }
    }
    if (criteria.isTryonEnabled && !p.isTryonEnabled) return false;
    if (criteria.saleOnly) {
      const hasMarkdown =
        Boolean(flash || p.flashSale) ||
        p.variants.some((v) =>
          v.skus.some(
            (s) =>
              typeof s.salePriceVnd === 'number' &&
              s.salePriceVnd > 0 &&
              s.salePriceVnd < s.basePriceVnd,
          ),
        );
      if (!hasMarkdown) return false;
    }
    if (qFolded) {
      const haystack = foldCatalogSearch(
        `${p.name} ${p.slug} ${p.categoryName ?? ''} ${p.parentCategoryName ?? ''} ${p.productLineName ?? ''} ${p.fabricComposition ?? ''}`,
      );
      const tokens = qFolded.split(/\s+/).filter(Boolean);
      if (!tokens.every((tok) => haystack.includes(tok))) return false;
    }
    return true;
  });

  if (criteria.sort === 'price_asc') {
    return [...filtered].sort((a, b) => a.minPriceVnd - b.minPriceVnd);
  }
  if (criteria.sort === 'price_desc') {
    return [...filtered].sort((a, b) => b.minPriceVnd - a.minPriceVnd);
  }
  if (criteria.sort === 'newest') {
    return [...filtered].sort((a, b) =>
      (b.createdAt ?? '').localeCompare(a.createdAt ?? ''),
    );
  }
  return filtered;
}

export const FORMAT_VND = (amount: number): string =>
  `${new Intl.NumberFormat('vi-VN').format(amount)}₫`;

export function resolveColorFamilyFallback(
  rawColorName: string,
  rawHex?: string | null,
): { slug: string; label: string; hex: string } {
  const canonical = normalizeColorFamily(rawColorName);
  const catalogEntry = COLOR_FAMILY_CATALOG.find((c) => c.slug === canonical.slug);
  return {
    slug: canonical.slug,
    label: canonical.label,
    hex: catalogEntry?.hex || canonical.hex || rawHex || '#666660',
  };
}

function prettifySlug(slug: string): string {
  return slug
    .split('-')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function parseFacetBuckets(
  raw: unknown,
  labelHints: Map<string, string>,
): CatalogFacetBucket[] {
  if (Array.isArray(raw)) {
    const out: CatalogFacetBucket[] = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const slug = String(rec.slug ?? rec.value ?? rec.key ?? '').trim();
      if (!slug) continue;
      const label =
        String(rec.label ?? rec.name ?? rec.title ?? '').trim() ||
        labelHints.get(slug) ||
        prettifySlug(slug);
      const count = Number(rec.count ?? rec.total ?? 0);
      out.push({ slug, label, count: Number.isFinite(count) ? count : 0 });
    }
    return out;
  }

  if (raw && typeof raw === 'object') {
    const out: CatalogFacetBucket[] = [];
    for (const [slug, val] of Object.entries(raw as Record<string, unknown>)) {
      if (!slug) continue;
      if (typeof val === 'number') {
        out.push({
          slug,
          label: labelHints.get(slug) || prettifySlug(slug),
          count: val,
        });
      } else if (val && typeof val === 'object') {
        const rec = val as Record<string, unknown>;
        out.push({
          slug,
          label:
            String(rec.label ?? rec.name ?? '').trim() ||
            labelHints.get(slug) ||
            prettifySlug(slug),
          count: Number(rec.count ?? 0),
        });
      }
    }
    return out.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, 'vi'));
  }

  return [];
}

function parseColorFamilyBuckets(raw: unknown): CatalogColorFamilyBucket[] {
  if (Array.isArray(raw)) {
    const out: CatalogColorFamilyBucket[] = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const slug = String(rec.slug ?? rec.value ?? rec.key ?? '').trim();
      if (!slug) continue;
      const fallback = resolveColorFamilyFallback(
        String(rec.label ?? rec.name ?? slug),
        typeof rec.hex === 'string' ? rec.hex : undefined,
      );
      out.push({
        slug,
        label: String(rec.label ?? rec.name ?? '').trim() || fallback.label,
        hex:
          (typeof rec.hex === 'string' && rec.hex.trim()) ||
          (typeof rec.colorHex === 'string' && rec.colorHex.trim()) ||
          fallback.hex,
        count: Number(rec.count ?? 0),
      });
    }
    return out;
  }

  if (raw && typeof raw === 'object') {
    const out: CatalogColorFamilyBucket[] = [];
    for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
      if (!key) continue;
      const resolved = resolveColorFamilyFallback(key);
      if (typeof val === 'number') {
        out.push({
          slug: key,
          label: resolved.label,
          hex: resolved.hex,
          count: val,
        });
      } else if (val && typeof val === 'object') {
        const rec = val as Record<string, unknown>;
        out.push({
          slug: String(rec.slug ?? key),
          label: String(rec.label ?? rec.name ?? resolved.label),
          hex:
            (typeof rec.hex === 'string' && rec.hex.trim()) ||
            (typeof rec.colorHex === 'string' && rec.colorHex.trim()) ||
            resolved.hex,
          count: Number(rec.count ?? 0),
        });
      }
    }
    return out.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, 'vi'));
  }

  return [];
}

export function deriveFacetsFromProducts(
  products: ProductSpuDto[],
): CatalogFacetDistribution {
  const catMap = new Map<string, CatalogFacetBucket>();
  const colorMap = new Map<string, CatalogColorFamilyBucket>();
  const fitMap = new Map<YaMeFitCode, CatalogFacetBucket>();
  const occMap = new Map<string, CatalogFacetBucket>();
  const seasonMap = new Map<string, CatalogFacetBucket>();
  let minVnd = Number.POSITIVE_INFINITY;
  let maxVnd = 0;

  for (const product of products) {
    if (product.categorySlug) {
      const prev = catMap.get(product.categorySlug);
      catMap.set(product.categorySlug, {
        slug: product.categorySlug,
        label: product.categoryName || prev?.label || prettifySlug(product.categorySlug),
        count: (prev?.count ?? 0) + 1,
      });
    }

    if (product.fitType) {
      const fitCode = normalizeYaMeFitType(product.fitType);
      const prevFit = fitMap.get(fitCode);
      fitMap.set(fitCode, {
        slug: fitCode,
        label: YAME_FIT_LABELS_VI[fitCode],
        count: (prevFit?.count ?? 0) + 1,
      });
    }

    const productColorFamilies = new Set<string>();
    for (const variant of product.variants ?? []) {
      const ext = variant as typeof variant & { colorFamily?: string | null };
      const fam = resolveColorFamilyFallback(
        ext.colorFamily || variant.colorName,
        variant.colorHex,
      );
      if (!productColorFamilies.has(fam.slug)) {
        productColorFamilies.add(fam.slug);
        const prev = colorMap.get(fam.slug);
        colorMap.set(fam.slug, {
          slug: fam.slug,
          label: fam.label,
          hex: prev?.hex || fam.hex,
          count: (prev?.count ?? 0) + 1,
        });
      }
    }

    for (const occSlug of product.occasionSlugs ?? []) {
      if (!occSlug) continue;
      const prev = occMap.get(occSlug);
      occMap.set(occSlug, {
        slug: occSlug,
        label: prev?.label || prettifySlug(occSlug),
        count: (prev?.count ?? 0) + 1,
      });
    }

    for (const seasonSlug of product.seasonSlugs ?? []) {
      if (!seasonSlug) continue;
      const prev = seasonMap.get(seasonSlug);
      seasonMap.set(seasonSlug, {
        slug: seasonSlug,
        label: prev?.label || prettifySlug(seasonSlug),
        count: (prev?.count ?? 0) + 1,
      });
    }

    if (Number.isFinite(product.minPriceVnd) && product.minPriceVnd > 0) {
      minVnd = Math.min(minVnd, product.minPriceVnd);
      maxVnd = Math.max(maxVnd, product.minPriceVnd);
    }
  }

  const parentBuckets: CatalogFacetBucket[] = YAME_CATEGORY_HIERARCHY.map(
    (parent) => ({
      slug: parent.slug,
      label: parent.name,
      count: products.filter((p) => productMatchesCategorySlug(p, parent.slug))
        .length,
    }),
  ).filter((b) => b.count > 0);

  return {
    categories:
      parentBuckets.length > 0
        ? parentBuckets
        : Array.from(catMap.values()).sort((a, b) => b.count - a.count),
    colorFamilies: Array.from(colorMap.values()).sort((a, b) => b.count - a.count),
    fitCodes: Array.from(fitMap.values()),
    occasions: Array.from(occMap.values()).sort((a, b) => b.count - a.count),
    seasons: Array.from(seasonMap.values()).sort((a, b) => b.count - a.count),
    priceRange:
      Number.isFinite(minVnd) && maxVnd > 0 ? { minVnd, maxVnd } : null,
  };
}

export function extractProductArray(raw: unknown): ProductSpuDto[] {
  if (Array.isArray(raw)) return raw as ProductSpuDto[];
  if (raw && typeof raw === 'object') {
    const record = raw as Record<string, unknown>;
    if (Array.isArray(record.items)) return record.items as ProductSpuDto[];
    if (Array.isArray(record.products)) return record.products as ProductSpuDto[];
    if (Array.isArray(record.hits)) return record.hits as ProductSpuDto[];
  }
  return [];
}

export function extractCatalogQueryResult(
  raw: unknown,
  requestedPage = 1,
  requestedPageSize = 12,
): CatalogQueryResult {
  const items = extractProductArray(raw);
  const derived = deriveFacetsFromProducts(items);
  const categoryHints = new Map(
    items
      .filter((p) => p.categorySlug && p.categoryName)
      .map((p) => [p.categorySlug, p.categoryName]),
  );

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    const total = items.length;
    const totalPages = Math.max(1, Math.ceil(total / Math.max(1, requestedPageSize)));
    return {
      items,
      total,
      page: requestedPage,
      pageSize: requestedPageSize,
      totalPages,
      facetDistribution: derived,
    };
  }

  const rec = raw as Record<string, unknown>;
  const total =
    typeof rec.total === 'number' && Number.isFinite(rec.total)
      ? rec.total
      : typeof rec.estimatedTotalHits === 'number'
        ? rec.estimatedTotalHits
        : items.length;
  const page =
    typeof rec.page === 'number' && rec.page > 0 ? rec.page : requestedPage;
  const pageSize =
    typeof rec.pageSize === 'number' && rec.pageSize > 0
      ? rec.pageSize
      : typeof rec.limit === 'number' && rec.limit > 0
        ? rec.limit
        : requestedPageSize;
  const totalPages =
    typeof rec.totalPages === 'number' && rec.totalPages > 0
      ? rec.totalPages
      : Math.max(1, Math.ceil(total / Math.max(1, pageSize)));

  const rawFacet = (rec.facetDistribution ?? rec.facets) as
    | Record<string, unknown>
    | undefined;

  if (!rawFacet || typeof rawFacet !== 'object') {
    return {
      items,
      total,
      page,
      pageSize,
      totalPages,
      facetDistribution: derived,
    };
  }

  const parsedCategories = parseFacetBuckets(
    rawFacet.categories ?? rawFacet.categorySlug,
    categoryHints,
  );
  const parsedColorFamilies = parseColorFamilyBuckets(
    rawFacet.colorFamilies ?? rawFacet.colorFamily ?? rawFacet.colors,
  );
  const parsedFits = parseFacetBuckets(
    rawFacet.fitCodes ?? rawFacet.fitCode ?? rawFacet.fitType,
    new Map(Object.entries(YAME_FIT_LABELS_VI)),
  );
  const parsedOccasions = parseFacetBuckets(
    rawFacet.occasions ?? rawFacet.occasionSlugs,
    new Map(),
  );
  const parsedSeasons = parseFacetBuckets(
    rawFacet.seasons ?? rawFacet.seasonSlugs,
    new Map(),
  );

  const rawRange = rawFacet.priceRange as
    | { minVnd?: number; maxVnd?: number; min?: number; max?: number }
    | undefined;
  const priceRange =
    rawRange &&
    typeof (rawRange.minVnd ?? rawRange.min) === 'number' &&
    typeof (rawRange.maxVnd ?? rawRange.max) === 'number'
      ? {
          minVnd: Number(rawRange.minVnd ?? rawRange.min),
          maxVnd: Number(rawRange.maxVnd ?? rawRange.max),
        }
      : derived.priceRange;

  return {
    items,
    total,
    page,
    pageSize,
    totalPages,
    facetDistribution: {
      categories: parsedCategories.length > 0 ? parsedCategories : derived.categories,
      colorFamilies:
        parsedColorFamilies.length > 0 ? parsedColorFamilies : derived.colorFamilies,
      fitCodes: parsedFits.length > 0 ? parsedFits : derived.fitCodes,
      occasions: parsedOccasions.length > 0 ? parsedOccasions : derived.occasions,
      seasons: parsedSeasons.length > 0 ? parsedSeasons : derived.seasons,
      priceRange,
    },
  };
}

export function extractActiveFlashSales(raw: unknown): ActiveFlashSaleEventView[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object'
      ? ((raw as { items?: unknown[]; flashSales?: unknown[]; events?: unknown[] })
          .items ??
        (raw as { flashSales?: unknown[] }).flashSales ??
        (raw as { events?: unknown[] }).events ??
        [])
      : [];
  if (!Array.isArray(list)) return [];

  const nowMs = Date.now();
  const out: ActiveFlashSaleEventView[] = [];

  for (const row of list) {
    if (!row || typeof row !== 'object') continue;
    const rec = row as Record<string, unknown>;
    const id = String(rec.id ?? '').trim();
    const endsAt = String(rec.endsAt ?? rec.ends_at ?? '').trim();
    const startsAt = String(rec.startsAt ?? rec.starts_at ?? '').trim();
    if (!id || !endsAt) continue;
    if (Date.parse(endsAt) <= nowMs) continue;
    if (startsAt && Date.parse(startsAt) > nowMs) continue;

    const rawItems = Array.isArray(rec.items) ? rec.items : [];
    const items: ActiveFlashSaleItemView[] = [];
    for (const rawIt of rawItems) {
      if (!rawIt || typeof rawIt !== 'object') continue;
      const it = rawIt as Record<string, unknown>;
      const skuId = String(it.skuId ?? it.sku_id ?? '').trim();
      const flashPriceVnd = Number(it.flashPriceVnd ?? it.flash_price_vnd ?? 0);
      const flashQuota = Number(it.flashQuota ?? it.flash_quota ?? 0);
      const soldQty = Number(
        it.flashSold ?? it.flash_sold ?? it.soldQty ?? it.sold_qty ?? 0,
      );
      if (!skuId && !it.productId && !it.productSlug) continue;
      items.push({
        id: it.id ? String(it.id) : undefined,
        flashSaleId: id,
        flashSaleTitle: String(rec.name ?? rec.title ?? 'Flash Sale TryVibe'),
        startsAt: startsAt || undefined,
        endsAt,
        skuId,
        productId: it.productId ? String(it.productId) : it.product_id ? String(it.product_id) : undefined,
        productSlug: it.productSlug ? String(it.productSlug) : it.product_slug ? String(it.product_slug) : undefined,
        productName: it.productName ? String(it.productName) : undefined,
        imageUrl: typeof it.imageUrl === 'string' ? it.imageUrl : null,
        flashPriceVnd,
        originalPriceVnd:
          typeof it.originalPriceVnd === 'number'
            ? it.originalPriceVnd
            : typeof it.basePriceVnd === 'number'
              ? it.basePriceVnd
              : undefined,
        flashQuota,
        soldQty,
        maxPerUser:
          typeof it.perUserLimit === 'number'
            ? it.perUserLimit
            : typeof it.maxPerUser === 'number'
              ? it.maxPerUser
              : undefined,
      });
    }

    out.push({
      id,
      campaignId: rec.campaignId ? String(rec.campaignId) : null,
      title: String(rec.name ?? rec.title ?? 'Flash Sale TryVibe'),
      slug: rec.slug ? String(rec.slug) : null,
      status: String(rec.status ?? 'ACTIVE'),
      startsAt: startsAt || new Date().toISOString(),
      endsAt,
      items,
    });
  }

  return out;
}

export function buildFlashSaleLookup(events: ActiveFlashSaleEventView[]): {
  bySkuId: Map<string, ActiveFlashSaleItemView>;
  byProductId: Map<string, ActiveFlashSaleItemView>;
  byProductSlug: Map<string, ActiveFlashSaleItemView>;
} {
  const bySkuId = new Map<string, ActiveFlashSaleItemView>();
  const byProductId = new Map<string, ActiveFlashSaleItemView>();
  const byProductSlug = new Map<string, ActiveFlashSaleItemView>();

  for (const ev of events) {
    for (const item of ev.items) {
      if (item.skuId) {
        const existing = bySkuId.get(item.skuId);
        if (!existing || item.flashPriceVnd < existing.flashPriceVnd) {
          bySkuId.set(item.skuId, item);
        }
      }
      if (item.productId) {
        const existing = byProductId.get(item.productId);
        if (!existing || item.flashPriceVnd < existing.flashPriceVnd) {
          byProductId.set(item.productId, item);
        }
      }
      if (item.productSlug) {
        const existing = byProductSlug.get(item.productSlug);
        if (!existing || item.flashPriceVnd < existing.flashPriceVnd) {
          byProductSlug.set(item.productSlug, item);
        }
      }
    }
  }

  return { bySkuId, byProductId, byProductSlug };
}

/** Products carrying the running Flash Sale price on each SKU, for screens that read only the product prices. */
export function withFlashSalePrices(
  products: ProductSpuDto[],
  events: ActiveFlashSaleEventView[],
): ProductSpuDto[] {
  const { bySkuId } = buildFlashSaleLookup(events);
  return products.map((product) => {
    let minPriceVnd = product.minPriceVnd;
    const variants = product.variants.map((variant) => ({
      ...variant,
      skus: variant.skus.map((sku) => {
        const flash = bySkuId.get(sku.id);
        if (!flash || flash.soldQty >= flash.flashQuota) return sku;
        const salePriceVnd = Math.min(sku.salePriceVnd ?? sku.basePriceVnd, flash.flashPriceVnd);
        minPriceVnd = Math.min(minPriceVnd, salePriceVnd);
        return { ...sku, salePriceVnd };
      }),
    }));
    return { ...product, variants, minPriceVnd };
  });
}

export function findFlashSaleForProduct(
  product: ProductSpuDto,
  lookup: ReturnType<typeof buildFlashSaleLookup>,
): ActiveFlashSaleItemView | null {
  if (product.flashSale && product.flashSale.endsAt) {
    const endMs = Date.parse(product.flashSale.endsAt);
    if (Number.isFinite(endMs) && endMs > Date.now()) {
      return {
        flashSaleId: product.flashSale.flashSaleId,
        flashSaleTitle: product.flashSale.name ?? 'Flash Sale TryVibe',
        startsAt: product.flashSale.startsAt,
        endsAt: product.flashSale.endsAt,
        skuId: product.flashSale.skuId ?? product.variants[0]?.skus[0]?.id ?? '',
        productId: product.id,
        productSlug: product.slug,
        productName: product.name,
        flashPriceVnd: product.flashSale.flashPriceVnd,
        originalPriceVnd: product.flashSale.originalPriceVnd ?? product.minPriceVnd,
        flashQuota: product.flashSale.flashQuota,
        soldQty: product.flashSale.flashSold,
        maxPerUser: product.flashSale.perUserLimit,
      };
    }
  }
  const byId = lookup.byProductId.get(product.id);
  if (byId) return byId;
  const bySlug = lookup.byProductSlug.get(product.slug);
  if (bySlug) return bySlug;

  let best: ActiveFlashSaleItemView | null = null;
  for (const variant of product.variants ?? []) {
    for (const sku of variant.skus ?? []) {
      if (sku.flashSale && sku.flashSale.endsAt && Date.parse(sku.flashSale.endsAt) > Date.now()) {
        const candidate: ActiveFlashSaleItemView = {
          flashSaleId: sku.flashSale.flashSaleId,
          flashSaleTitle: sku.flashSale.name ?? 'Flash Sale TryVibe',
          startsAt: sku.flashSale.startsAt,
          endsAt: sku.flashSale.endsAt,
          skuId: sku.id,
          productId: product.id,
          productSlug: product.slug,
          productName: product.name,
          flashPriceVnd: sku.flashSale.flashPriceVnd,
          originalPriceVnd: sku.flashSale.originalPriceVnd ?? sku.basePriceVnd,
          flashQuota: sku.flashSale.flashQuota,
          soldQty: sku.flashSale.flashSold,
          maxPerUser: sku.flashSale.perUserLimit,
        };
        if (!best || candidate.flashPriceVnd < best.flashPriceVnd) {
          best = candidate;
        }
      }
      const match = lookup.bySkuId.get(sku.id);
      if (match && (!best || match.flashPriceVnd < best.flashPriceVnd)) {
        best = match;
      }
    }
  }
  return best;
}

export function getPrimaryVariantImage(
  product: ProductSpuDto,
  variantIndex = 0,
): { lookbookUrl: string; flatUrl: string } {
  const variant = product.variants[variantIndex] ?? product.variants[0];
  const fallbackSlugPhoto = product.slug ? `/products/${product.slug}-1.webp` : '';
  const rawLookbookUrl =
    variant?.lookbookMainUrl ||
    variant?.rackFrontUrl ||
    variant?.studioLayerUrl ||
    variant?.tryonFlatPreviewUrl ||
    product.tryonFlatAssetUrl ||
    fallbackSlugPhoto;
  const rawFlatUrl =
    variant?.tryonFlatPreviewUrl ||
    product.tryonFlatAssetUrl ||
    variant?.lookbookMainUrl ||
    variant?.rackFrontUrl ||
    variant?.studioLayerUrl ||
    fallbackSlugPhoto;
  return {
    lookbookUrl: normalizeMediaUrl(rawLookbookUrl) || fallbackSlugPhoto,
    flatUrl: normalizeMediaUrl(rawFlatUrl) || fallbackSlugPhoto,
  };
}

export const isObsoleteDemoAssetUrl = (url?: string | null): boolean =>
  !url || /\/studio-looks\/(look-\d|model-)/i.test(url.trim());

export function resolveYaMeCampaignBannerUrl(campaign?: {
  slug?: string | null;
  type?: string | null;
  campaignType?: string | null;
  heroBannerUrl?: string | null;
  heroImageUrl?: string | null;
  bannerImageUrl?: string | null;
} | null): string {
  const live = normalizeMediaUrl(
    campaign?.heroBannerUrl || campaign?.heroImageUrl || campaign?.bannerImageUrl,
  );
  if (live && !isObsoleteDemoAssetUrl(live)) return live;
  const probe = `${campaign?.type ?? ''} ${campaign?.campaignType ?? ''} ${campaign?.slug ?? ''}`.toLowerCase();
  if (/flash/.test(probe)) return '/campaigns/promo-flash-sale.webp';
  if (/clearance|outlet|xa-kho/.test(probe)) return '/campaigns/promo-outlet-sale.webp';
  return '/campaigns/promo-mo-ban-20.webp';
}

export const resolveYaMeBrandCoverUrl = (coverImageUrl?: string | null): string => {
  const normalized = normalizeMediaUrl(coverImageUrl);
  return normalized && !isObsoleteDemoAssetUrl(normalized)
    ? normalized
    : '/campaigns/brand-tryvibe-men-cover.webp';
};

export function resolveYaMeProductLineBannerUrl(
  lineSlug?: string | null,
  heroBannerUrl?: string | null,
): string {
  const normalized = normalizeMediaUrl(heroBannerUrl);
  if (normalized && !isObsoleteDemoAssetUrl(normalized)) return normalized;
  const canonical = resolveCanonicalYaMeLineSlug(lineSlug);
  if (canonical === 'seventy-seven') return '/campaigns/line-seventy-seven.webp';
  if (canonical === 'the-ceo') return '/campaigns/line-the-ceo.webp';
  if (canonical === 'y2010') return '/campaigns/line-y2010.webp';
  if (canonical === 'the-beginner') return '/campaigns/season-gu-the-thao.webp';
  if (canonical === 'the-no-style') return '/campaigns/season-gu-cong-nghe.webp';
  if (canonical === 'the-weekend') return '/campaigns/season-gu-don-gian.webp';
  return '/campaigns/line-non-branded.webp';
}

export function resolveYaMeSeasonBannerUrl(
  seasonSlug?: string | null,
  bannerUrl?: string | null,
): string {
  const normalized = normalizeMediaUrl(bannerUrl);
  if (normalized && !isObsoleteDemoAssetUrl(normalized)) return normalized;
  const s = (seasonSlug ?? '').toLowerCase();
  if (/cong-nghe|tech/.test(s)) return '/campaigns/season-gu-cong-nghe.webp';
  if (/the-thao|active|trainer/.test(s)) return '/campaigns/season-gu-the-thao.webp';
  if (/phu-kien|nuoc-hoa|giay/.test(s)) return '/campaigns/season-phu-kien-nuoc-hoa.webp';
  return '/campaigns/season-gu-don-gian.webp';
}
