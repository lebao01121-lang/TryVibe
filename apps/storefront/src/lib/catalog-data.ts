import {
  COLOR_FAMILY_CATALOG,
  normalizeColorFamily,
  type ProductSpuDto,
} from '@atelier/contracts';

export interface OccasionCard {
  key: string;
  slug: string;
  title: string;
  tagline: string;
  paletteBg: string;
  paletteInk: string;
  accentHex: string;
  featuredCount: number;
}

export interface SeasonDrop {
  slug: string;
  months: string;
  title: string;
  note: string;
  isCurrent: boolean;
}

export interface PackagingTier {
  id: string;
  name: string;
  description: string;
  priceVnd: number;
  swatchHex: string;
}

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
    hex: catalogEntry?.hex || canonical.hex || rawHex || '#B08A4A',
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

  return {
    categories: Array.from(catMap.values()).sort((a, b) => b.count - a.count),
    colorFamilies: Array.from(colorMap.values()).sort((a, b) => b.count - a.count),
    occasions: Array.from(occMap.values()).sort((a, b) => b.count - a.count),
    seasons: Array.from(seasonMap.values()).sort((a, b) => b.count - a.count),
    priceRange:
      Number.isFinite(minVnd) && maxVnd > 0 ? { minVnd, maxVnd } : null,
  };
}

export function extractProductArray(raw: unknown): ProductSpuDto[] {
  if (Array.isArray(raw)) {
    return raw as ProductSpuDto[];
  }
  if (raw && typeof raw === 'object') {
    const record = raw as Record<string, unknown>;
    if (Array.isArray(record.items)) {
      return record.items as ProductSpuDto[];
    }
    if (Array.isArray(record.products)) {
      return record.products as ProductSpuDto[];
    }
    if (Array.isArray(record.hits)) {
      return record.hits as ProductSpuDto[];
    }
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

  const lookbookUrl =
    variant?.lookbookMainUrl ||
    variant?.rackFrontUrl ||
    variant?.studioLayerUrl ||
    variant?.tryonFlatPreviewUrl ||
    product.tryonFlatAssetUrl ||
    '';

  const flatUrl =
    variant?.tryonFlatPreviewUrl ||
    product.tryonFlatAssetUrl ||
    variant?.lookbookMainUrl ||
    variant?.rackFrontUrl ||
    variant?.studioLayerUrl ||
    '';

  return { lookbookUrl, flatUrl };
}
