import { cache } from 'react';
import {
  BrandProductLineStatus,
  BrandType,
  resolveCanonicalYaMeLineSlug,
  sortByNaturalSizeOrder,
  type ApiResponse,
  type BrandDto,
  type BrandProductLineDto,
  type CampaignHero,
  type EditorialArticle,
  type HomeStageResponse,
  type OccasionLookbookDto,
  type PackagingOptionDto,
  type ProductFitStatsDto,
  type ProductSpuDto,
  type SeasonalCollectionDto,
  type StorefrontBootstrapDto,
  type StorefrontBrandLineDetailDto,
  type StorefrontBrandOverviewDto,
  type VerifiedReviewDto,
} from '@atelier/contracts';
import {
  extractActiveFlashSales,
  extractCatalogQueryResult,
  isObsoleteDemoAssetUrl,
  resolveYaMeBrandCoverUrl,
  resolveYaMeCampaignBannerUrl,
  resolveYaMeProductLineBannerUrl,
  resolveYaMeSeasonBannerUrl,
  type ActiveFlashSaleEventView,
  type CatalogFacetDistribution,
  type StorefrontCampaignView,
} from './catalog-data';
import { normalizeMediaUrl, rewriteMinioUrlsDeep } from './media-url';

export type StorefrontHeroView = Omit<CampaignHero, 'posterUrl'> & {
  posterUrl: string | null;
};

export interface StorefrontBootstrapView {
  source: 'live-bff' | 'bff-unavailable';
  connectionError?: string | null;
  bffUrl: string;
  hero: StorefrontHeroView;
  tagline: string;
  rackPreviewCount: number;
  seasonsCount: number;
  serviceStatus: string;
  featuredProducts: ProductSpuDto[];
  packagingOptions: PackagingOptionDto[];
}

export interface ProductQueryParams {
  category?: string;
  categorySlug?: string;
  subCategory?: string;
  subCategorySlug?: string;
  kieu?: string;
  style?: string;
  subType?: string;
  brandSlug?: string;
  dong?: string;
  line?: string;
  productLineSlug?: string;
  productLineId?: string;
  q?: string;
  size?: string;
  fit?: string;
  fitType?: string;
  fitCode?: string;
  priceBucket?: string;
  sale?: string;
  saleMode?: string;
  color?: string;
  colorFamily?: string;
  occasion?: string;
  season?: string;
  minPrice?: string;
  maxPrice?: string;
  isTryonEnabled?: string;
  inStock?: string;
  sort?: string;
  page?: number;
  pageSize?: number;
  limit?: number;
}

export interface StorefrontProductsResult {
  source: 'live-bff' | 'bff-unavailable';
  connectionError?: string | null;
  products: ProductSpuDto[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  facetDistribution: CatalogFacetDistribution;
}

export interface PdpCompositeView {
  source: 'live-bff' | 'bff-unavailable';
  product: ProductSpuDto;
  fitStats: ProductFitStatsDto | null;
  reviews: VerifiedReviewDto[];
  reviewsDegraded: boolean;
}

interface StorefrontMemoryCacheEntry<T> {
  value: T;
  expiresAt: number;
  tags: readonly string[];
}

const storefrontMemoryCache = new Map<string, StorefrontMemoryCacheEntry<unknown>>();
export const MAX_STOREFRONT_CACHE_ENTRIES = 128;
const HOME_SSR_MEMORY_TTL_MS = 20_000;

const ALLOWED_PRODUCT_QUERY_KEYS = [
  'brandSlug',
  'category',
  'categorySlug',
  'color',
  'colorFamily',
  'dong',
  'fit',
  'fitCode',
  'fitType',
  'inStock',
  'isTryonEnabled',
  'kieu',
  'limit',
  'line',
  'maxPrice',
  'minPrice',
  'occasion',
  'page',
  'pageSize',
  'priceBucket',
  'productLineId',
  'productLineSlug',
  'q',
  'sale',
  'saleMode',
  'season',
  'size',
  'sort',
  'style',
  'subCategory',
  'subCategorySlug',
  'subType',
] as const satisfies ReadonlyArray<keyof ProductQueryParams>;

const dedupeSsrRequest = <TArgs extends unknown[], TResult>(
  fn: (...args: TArgs) => TResult,
): ((...args: TArgs) => TResult) =>
  typeof cache === 'function' ? cache(fn) : fn;

function pruneExpiredMemoryCache(now = Date.now()): void {
  for (const [existingKey, existingEntry] of storefrontMemoryCache.entries()) {
    if (now >= existingEntry.expiresAt) {
      storefrontMemoryCache.delete(existingKey);
    }
  }
}

function getMemoryCached<T>(key: string): T | null {
  const entry = storefrontMemoryCache.get(key);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    storefrontMemoryCache.delete(key);
    return null;
  }
  storefrontMemoryCache.delete(key);
  storefrontMemoryCache.set(key, entry);
  return entry.value as T;
}

function setMemoryCached<T>(
  key: string,
  value: T,
  ttlMs: number,
  tags: readonly string[],
): void {
  if (ttlMs <= 0) return;
  const now = Date.now();
  pruneExpiredMemoryCache(now);
  if (storefrontMemoryCache.has(key)) {
    storefrontMemoryCache.delete(key);
  }
  while (storefrontMemoryCache.size >= MAX_STOREFRONT_CACHE_ENTRIES) {
    const oldestKey = storefrontMemoryCache.keys().next().value;
    if (oldestKey === undefined) break;
    storefrontMemoryCache.delete(oldestKey);
  }
  storefrontMemoryCache.set(key, { value, expiresAt: now + ttlMs, tags });
}

export function getStorefrontMemoryCacheSize(): number {
  pruneExpiredMemoryCache();
  return storefrontMemoryCache.size;
}

export function invalidateStorefrontMemoryCache(tags?: readonly string[]): void {
  if (!tags || tags.length === 0) {
    storefrontMemoryCache.clear();
    return;
  }
  const tagSet = new Set(tags);
  if (tagSet.has('storefront') || tagSet.has('catalog')) {
    storefrontMemoryCache.clear();
    return;
  }
  for (const [key, entry] of storefrontMemoryCache.entries()) {
    if (entry.tags.some((t) => tagSet.has(t))) {
      storefrontMemoryCache.delete(key);
    }
  }
}

function getServerBffUrl(): string {
  if (typeof window !== 'undefined') return '';
  return (
    process.env.BFF_INTERNAL_URL?.replace(/\/+$/, '') ||
    'http://127.0.0.1:4000'
  );
}

export function getSiteBaseUrl(): string {
  for (const raw of [process.env.NEXT_PUBLIC_SITE_URL, process.env.STOREFRONT_URL]) {
    const trimmed = raw?.trim().replace(/\/+$/, '');
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return trimmed;
      }
    } catch {
      // Ignore malformed env values
    }
  }
  return 'http://localhost:3000';
}

const DEFAULT_MENS_TAGLINE =
  'Thời trang & Phụ kiện Nam phom F1–F5 · Quần 29–36 · Giày 39–45 · Nước hoa EDP · VIP 5–15% · Freeship từ 50.000₫';

const STALE_LEGACY_COPY_RE =
  /may\s*đo|đặt\s*may|khâu\s*tay|xưởng\s*may|nhà\s*mốt|fashion\s*atelier|lụa\s*tơ\s*tằm|bảo\s*lộc|đầm|chân\s*váy|áo\s*dài/i;

const EMPTY_FACET_DISTRIBUTION: CatalogFacetDistribution = {
  categories: [],
  colorFamilies: [],
  fitCodes: [],
  occasions: [],
  seasons: [],
  priceRange: null,
};

function pickMensRetailCopy(
  candidate: string | null | undefined,
  fallbackValue: string,
): string {
  const trimmed = candidate?.trim();
  if (!trimmed || STALE_LEGACY_COPY_RE.test(trimmed)) return fallbackValue;
  return trimmed;
}

function compactText(value: string | null | undefined, maxLen: number): string {
  if (!value) return '';
  const clean = value.replace(/\s+/g, ' ').trim();
  return clean.length <= maxLen ? clean : `${clean.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

export function toSlimHomeProduct(product: ProductSpuDto): ProductSpuDto {
  const slimVariants = (product.variants ?? []).slice(0, 4).map((variant) => {
    const lookbookMainUrl = normalizeMediaUrl(variant.lookbookMainUrl);
    const rackBackUrl =
      normalizeMediaUrl(variant.rackBackUrl) ??
      (Array.isArray(variant.lookbookGalleryUrls)
        ? variant.lookbookGalleryUrls
            .map((u) => normalizeMediaUrl(u))
            .find((u): u is string => Boolean(u) && u !== lookbookMainUrl)
        : undefined);
    const tryonFlatPreviewUrl = normalizeMediaUrl(variant.tryonFlatPreviewUrl);
    const fallbackRackUrl = lookbookMainUrl
      ? undefined
      : normalizeMediaUrl(variant.rackFrontUrl);
    const fallbackStudioUrl =
      lookbookMainUrl || fallbackRackUrl
        ? undefined
        : normalizeMediaUrl(variant.studioLayerUrl);

    const sortedSkus = sortByNaturalSizeOrder(
      variant.skus ?? [],
      (sku) => sku.sizeCode,
    );

    return {
      id: variant.id,
      productId: variant.productId,
      colorName: variant.colorName,
      colorHex: variant.colorHex,
      lookbookMainUrl,
      ...(rackBackUrl && rackBackUrl !== lookbookMainUrl ? { rackBackUrl } : {}),
      rackFrontAssetId: null,
      rackBackAssetId: null,
      studioLayerAssetId: null,
      tryonFlatPreviewUrl,
      ...(fallbackRackUrl ? { rackFrontUrl: fallbackRackUrl } : {}),
      ...(fallbackStudioUrl ? { studioLayerUrl: fallbackStudioUrl } : {}),
      layerSpecJsonb: null,
      skus: sortedSkus.map((sku) => ({
        id: sku.id,
        variantId: sku.variantId,
        skuCode: sku.skuCode,
        sizeCode: sku.sizeCode,
        basePriceVnd: sku.basePriceVnd,
        salePriceVnd: sku.salePriceVnd,
        weightGrams: 0,
        inStock: Boolean(sku.inStock),
        isReturnable: Boolean(sku.isReturnable),
        ...(sku.flashSale ? { flashSale: sku.flashSale } : {}),
      })),
    };
  });

  return {
    id: product.id,
    categoryId: product.categoryId,
    categorySlug: product.categorySlug,
    categoryName: product.categoryName,
    ...(product.parentCategoryId
      ? { parentCategoryId: product.parentCategoryId }
      : {}),
    ...(product.parentCategorySlug
      ? { parentCategorySlug: product.parentCategorySlug }
      : {}),
    ...(product.parentCategoryName
      ? { parentCategoryName: product.parentCategoryName }
      : {}),
    ...(Array.isArray(product.categorySlugs) && product.categorySlugs.length > 0
      ? { categorySlugs: product.categorySlugs }
      : {}),
    slug: product.slug,
    name: product.name,
    brandName: product.brandName,
    ...(product.brandSlug ? { brandSlug: product.brandSlug } : {}),
    ...(product.productLineId ? { productLineId: product.productLineId } : {}),
    ...(product.productLineSlug ? { productLineSlug: product.productLineSlug } : {}),
    ...(product.productLineName ? { productLineName: product.productLineName } : {}),
    description: '',
    fabricComposition: compactText(product.fabricComposition, 96),
    ...(product.fabricCompositionVi !== undefined
      ? { fabricCompositionVi: product.fabricCompositionVi ?? null }
      : {}),
    fitType: product.fitType,
    fitCode: product.fitCode ?? null,
    stretchLevel: product.stretchLevel,
    fabricWeight: compactText(String(product.fabricWeight ?? ''), 48),
    gender: product.gender,
    isTryonEnabled: Boolean(product.isTryonEnabled),
    tryonGarmentCategory: product.tryonGarmentCategory,
    tryonFlatAssetUrl: normalizeMediaUrl(product.tryonFlatAssetUrl),
    fitCalibrationNote: null,
    minPriceVnd: product.minPriceVnd,
    stockStatusSummary: product.stockStatusSummary,
    status: product.status,
    sizeChartId: product.sizeChartId ?? null,
    sizeChart: product.sizeChart ?? null,
    ...(product.sizeMeasurementsOverride !== undefined
      ? { sizeMeasurementsOverride: product.sizeMeasurementsOverride ?? null }
      : {}),
    packQty: product.packQty ?? null,
    volumeMl: product.volumeMl ?? null,
    physicalWidthCm: product.physicalWidthCm ?? null,
    ...(product.warrantyDays !== undefined
      ? { warrantyDays: product.warrantyDays }
      : {}),
    ...(product.warrantyPolicy !== undefined
      ? { warrantyPolicy: product.warrantyPolicy }
      : {}),
    ...(product.exchangePolicy !== undefined
      ? { exchangePolicy: product.exchangePolicy }
      : {}),
    occasionSlugs: [],
    seasonSlugs: [],
    ...(product.flashSale ? { flashSale: product.flashSale } : {}),
    variants: slimVariants,
    createdAt: product.createdAt ?? '',
    updatedAt: '',
  };
}

function normalizeProductNaturalSkuOrder(product: ProductSpuDto): ProductSpuDto {
  if (!Array.isArray(product.variants) || product.variants.length === 0) {
    return product;
  }
  return {
    ...product,
    variants: product.variants.map((variant) => ({
      ...variant,
      skus: sortByNaturalSizeOrder(variant.skus ?? [], (sku) => sku.sizeCode),
    })),
  };
}

const DEFAULT_MENS_HERO: StorefrontHeroView = {
  eyebrow: 'TRYVIBE NAM · PHOM F1–F5 · VIP 5–15% · FREESHIP TỪ 50.000Đ',
  title: 'Thời Trang & Phụ Kiện Nam Tối Giản',
  lead: 'Áo thun, sơ mi, quần Jeans 29–36, giày dép 39–45, nước hoa EDP No.01–No.10 và phụ kiện nam bền bỉ — Mở bán mới giảm 20%, bảo hành 365 ngày.',
  primaryCtaLabel: 'Khám phá thiết kế Nam',
  serviceNote: 'S–XXL · Quần 29–36 · Giày 39–45 · Đổi hàng 14 ngày · Freeship từ 50.000₫',
  posterUrl: '/campaigns/hero-left-mo-ban.webp',
  videoWebmUrl: null,
  videoMp4Url: null,
};

export const fetchOccasionLookbooks = dedupeSsrRequest(
  async (): Promise<OccasionLookbookDto[]> => {
    const cacheKey = 'occasions';
    const cached = getMemoryCached<OccasionLookbookDto[]>(cacheKey);
    if (cached) return cached;

    const bffUrl = getServerBffUrl();
    try {
      const res = await fetch(`${bffUrl}/bff/v1/storefront/occasions`, {
        next: {
          revalidate: 60,
          tags: ['storefront', 'catalog', 'collections', 'occasions'],
        },
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(2500),
      });
      if (res.ok) {
        const json = (await res.json()) as ApiResponse<
          OccasionLookbookDto[] | { items: OccasionLookbookDto[] }
        >;
        if (json?.success && json.data) {
          const list = rewriteMinioUrlsDeep(
            Array.isArray(json.data) ? json.data : json.data.items ?? [],
          ).map((season) => {
            const rawHero = (season as { heroImageUrl?: string | null }).heroImageUrl;
            return {
              ...season,
              heroImageUrl: resolveYaMeSeasonBannerUrl(season.slug, rawHero),
            };
          });
          if (list.length > 0) {
            setMemoryCached(cacheKey, list, HOME_SSR_MEMORY_TTL_MS, [
              'storefront',
              'catalog',
              'collections',
              'occasions',
            ]);
          }
          return list;
        }
      }
    } catch {
      // Honest empty fallback when offline
    }
    return [];
  },
);

export const fetchSeasonalCollections = dedupeSsrRequest(
  async (): Promise<SeasonalCollectionDto[]> => {
    const cacheKey = 'seasons';
    const cached = getMemoryCached<SeasonalCollectionDto[]>(cacheKey);
    if (cached) return cached;

    const bffUrl = getServerBffUrl();
    try {
      const res = await fetch(`${bffUrl}/bff/v1/storefront/seasons`, {
        next: {
          revalidate: 60,
          tags: ['storefront', 'catalog', 'collections', 'seasons'],
        },
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(2500),
      });
      if (res.ok) {
        const json = (await res.json()) as ApiResponse<
          SeasonalCollectionDto[] | { items: SeasonalCollectionDto[] }
        >;
        if (json?.success && json.data) {
          const list = rewriteMinioUrlsDeep(
            Array.isArray(json.data) ? json.data : json.data.items ?? [],
          ).map((season) => {
            const rawHero = (season as { heroImageUrl?: string | null }).heroImageUrl;
            return {
              ...season,
              heroImageUrl: resolveYaMeSeasonBannerUrl(season.slug, rawHero),
            };
          });
          if (list.length > 0) {
            setMemoryCached(cacheKey, list, HOME_SSR_MEMORY_TTL_MS, [
              'storefront',
              'catalog',
              'collections',
              'seasons',
            ]);
          }
          return list;
        }
      }
    } catch {
      // Honest empty fallback when offline
    }
    return [];
  },
);

const fetchStorefrontProductsCached = dedupeSsrRequest(
  async (
    qs: string,
    requestedPage: number,
    requestedPageSize: number,
  ): Promise<StorefrontProductsResult> => {
    const bffUrl = getServerBffUrl();
    const cacheKey = `products:${qs}`;
    const cached = getMemoryCached<StorefrontProductsResult>(cacheKey);
    if (cached) return cached;

    try {
      const res = await fetch(
        `${bffUrl}/bff/v1/storefront/products${qs ? `?${qs}` : ''}`,
        {
          next: {
            revalidate: 60,
            tags: ['storefront', 'catalog', 'collections', 'products'],
          },
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(2500),
        },
      );
      if (res.ok) {
        const json = (await res.json()) as ApiResponse<unknown>;
        if (json?.success) {
          const parsed = extractCatalogQueryResult(
            rewriteMinioUrlsDeep(json.data),
            requestedPage,
            requestedPageSize,
          );
          const result: StorefrontProductsResult = {
            source: 'live-bff',
            connectionError: null,
            products: parsed.items.map(normalizeProductNaturalSkuOrder),
            total: parsed.total,
            page: parsed.page,
            pageSize: parsed.pageSize,
            totalPages: parsed.totalPages,
            facetDistribution: parsed.facetDistribution,
          };
          if (parsed.items.length > 0) {
            setMemoryCached(cacheKey, result, HOME_SSR_MEMORY_TTL_MS, [
              'storefront',
              'catalog',
              'products',
            ]);
          }
          return result;
        }
      }
    } catch {
      // Honest unavailable state when offline
    }

    return {
      source: 'bff-unavailable',
      connectionError:
        'Không thể kết nối tới máy chủ danh mục sản phẩm (BFF). Vui lòng kiểm tra kết nối hoặc thử tải lại trang sau giây lát.',
      products: [],
      total: 0,
      page: requestedPage,
      pageSize: requestedPageSize,
      totalPages: 1,
      facetDistribution: EMPTY_FACET_DISTRIBUTION,
    };
  },
);

export function buildCanonicalProductQueryString(
  params: ProductQueryParams = {},
): string {
  const query = new URLSearchParams();
  const record = params as Record<string, unknown>;
  for (const key of ALLOWED_PRODUCT_QUERY_KEYS) {
    const raw = record[key];
    if (raw === undefined || raw === null) continue;
    if (typeof raw === 'number') {
      if (!Number.isFinite(raw)) continue;
      query.set(key, String(raw));
      continue;
    }
    const clean = String(raw).replace(/\s+/g, ' ').trim();
    if (clean !== '') {
      query.set(key, clean.slice(0, 160));
    }
  }
  return query.toString();
}

export async function fetchStorefrontProducts(
  params: ProductQueryParams = {},
): Promise<StorefrontProductsResult> {
  const requestedPage = params.page && params.page > 0 ? params.page : 1;
  const requestedPageSize =
    params.pageSize && params.pageSize > 0
      ? params.pageSize
      : params.limit && params.limit > 0
        ? params.limit
        : 12;

  return fetchStorefrontProductsCached(
    buildCanonicalProductQueryString(params),
    requestedPage,
    requestedPageSize,
  );
}

const fetchPdpCompositeByCleanSlug = dedupeSsrRequest(
  async (cleanSlug: string): Promise<PdpCompositeView | null> => {
    const cacheKey = `pdp:${cleanSlug}`;
    const cached = getMemoryCached<PdpCompositeView>(cacheKey);
    if (cached) return cached;

    const bffUrl = getServerBffUrl();
    try {
      const res = await fetch(
        `${bffUrl}/bff/v1/storefront/products/${encodeURIComponent(cleanSlug)}`,
        {
          next: {
            revalidate: 120,
            tags: ['storefront', 'catalog', 'products', `product:${cleanSlug}`],
          },
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(2500),
        },
      );
      if (res.status === 404 || res.status === 410) return null;
      if (res.ok) {
        const json = (await res.json()) as ApiResponse<
          ProductSpuDto & {
            product?: ProductSpuDto;
            fitStats?: ProductFitStatsDto | null;
            reviews?: VerifiedReviewDto[];
            reviewsDegraded?: boolean;
          }
        >;
        if (json?.success && json.data) {
          const raw = rewriteMinioUrlsDeep(json.data);
          const product: ProductSpuDto = normalizeProductNaturalSkuOrder(
            raw.product ?? raw,
          );
          const view: PdpCompositeView = {
            source: 'live-bff',
            product,
            fitStats: raw.fitStats ?? null,
            reviews: Array.isArray(raw.reviews) ? raw.reviews : [],
            reviewsDegraded: Boolean(raw.reviewsDegraded),
          };
          if (!view.reviewsDegraded) {
            setMemoryCached(cacheKey, view, 60_000, [
              'storefront',
              'catalog',
              'products',
              `product:${cleanSlug}`,
            ]);
          }
          return view;
        }
        if (json && !json.success && json.error?.code === 'NOT_FOUND') {
          return null;
        }
      }
    } catch {
      // Honest null fallback when offline
    }
    return null;
  },
);

export async function fetchPdpCompositeBySlug(
  slug: string,
): Promise<PdpCompositeView | null> {
  const cleanSlug = slug.trim();
  return cleanSlug ? fetchPdpCompositeByCleanSlug(cleanSlug) : null;
}

export function createUnavailableBootstrap(
  connectionError = 'Không thể kết nối tới máy chủ cửa hàng (BFF). Vui lòng kiểm tra hệ thống hoặc thử tải lại trang sau giây lát.',
): StorefrontBootstrapView {
  return {
    source: 'bff-unavailable',
    connectionError,
    bffUrl: '',
    hero: DEFAULT_MENS_HERO,
    tagline: DEFAULT_MENS_TAGLINE,
    rackPreviewCount: 0,
    seasonsCount: 0,
    serviceStatus: 'Mất kết nối máy chủ cửa hàng (BFF)',
    featuredProducts: [],
    packagingOptions: [],
  };
}

const fetchStorefrontBootstrapCached = dedupeSsrRequest(
  async (mode: 'compact' | 'full'): Promise<StorefrontBootstrapView> => {
    const isCompact = mode === 'compact';
    const cacheKey = isCompact ? 'bootstrap:compact' : 'bootstrap';
    const cached = getMemoryCached<StorefrontBootstrapView>(cacheKey);
    if (cached) return cached;

    const bffUrl = getServerBffUrl();
    const unavailable = createUnavailableBootstrap();

    try {
      const response = await fetch(
        `${bffUrl}/bff/v1/storefront/bootstrap${isCompact ? '?compact=1' : ''}`,
        {
          next: { revalidate: 60, tags: ['storefront', 'catalog', 'bootstrap'] },
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(2500),
        },
      );
      if (!response.ok) return unavailable;

      const payload =
        (await response.json()) as ApiResponse<StorefrontBootstrapDto>;
      const data = payload?.data ? rewriteMinioUrlsDeep(payload.data) : null;
      if (!payload?.success || !data) return unavailable;

      const hc = data.homepageCampaign;
      const campaign = data.campaign;

      const rawPoster = normalizeMediaUrl(
        hc?.hero?.posterUrl ||
          hc?.heroPosterUrl ||
          hc?.heroImageUrl ||
          campaign?.heroPosterUrl,
      );
      const hero: StorefrontHeroView = {
        ...DEFAULT_MENS_HERO,
        eyebrow: pickMensRetailCopy(
          hc?.hero?.eyebrow || hc?.eyebrow || campaign?.eyebrow,
          DEFAULT_MENS_HERO.eyebrow,
        ),
        title: pickMensRetailCopy(
          hc?.hero?.title || hc?.heroTitle || hc?.title || campaign?.title,
          DEFAULT_MENS_HERO.title,
        ),
        lead: pickMensRetailCopy(
          hc?.hero?.lead || hc?.heroSubtitle || hc?.subtitle || campaign?.subtitle,
          DEFAULT_MENS_HERO.lead,
        ),
        primaryCtaLabel: pickMensRetailCopy(
          hc?.hero?.primaryCtaLabel || hc?.ctaLabel || campaign?.ctaLabel,
          DEFAULT_MENS_HERO.primaryCtaLabel,
        ),
        serviceNote: pickMensRetailCopy(
          hc?.hero?.serviceNote || hc?.serviceNote || campaign?.serviceNote,
          DEFAULT_MENS_HERO.serviceNote,
        ),
        posterUrl:
          rawPoster && !isObsoleteDemoAssetUrl(rawPoster)
            ? rawPoster
            : DEFAULT_MENS_HERO.posterUrl,
        videoWebmUrl: normalizeMediaUrl(hc?.hero?.videoWebmUrl),
        videoMp4Url: normalizeMediaUrl(hc?.hero?.videoMp4Url),
      };

      const rawSeasonCount = Array.isArray(data.seasonalCollections)
        ? data.seasonalCollections.length
        : Array.isArray(data.seasons)
          ? data.seasons.length
          : 0;

      let featuredProducts: ProductSpuDto[] =
        Array.isArray(data.featuredProducts) && data.featuredProducts.length > 0
          ? data.featuredProducts
          : [];

      const bffHealth = (data.serviceStatus?.bff || '').toLowerCase();
      let isDegraded = bffHealth === 'degraded';

      if (featuredProducts.length === 0 && !isDegraded) {
        const listRes = await fetchStorefrontProducts({ limit: 12 });
        if (listRes.source === 'live-bff') {
          featuredProducts = listRes.products;
        } else {
          isDegraded = true;
        }
      }

      const view: StorefrontBootstrapView = {
        source: isDegraded ? 'bff-unavailable' : 'live-bff',
        connectionError: isDegraded
          ? 'Một số dịch vụ dữ liệu cửa hàng đang tạm gián đoạn. Vui lòng thử tải lại trang sau giây lát.'
          : null,
        bffUrl: '',
        hero,
        tagline: pickMensRetailCopy(hc?.intro?.tagline, DEFAULT_MENS_TAGLINE),
        rackPreviewCount: data.rackPreviewCount || featuredProducts.length,
        seasonsCount: rawSeasonCount,
        serviceStatus: data.serviceStatus
          ? `Fashion BFF ${data.serviceStatus.bff.toUpperCase()} · Try-On ${data.serviceStatus.aiTryOnMode} (${data.serviceStatus.phase})`
          : 'Fashion BFF OK',
        featuredProducts,
        packagingOptions: Array.isArray(data.packagingOptions)
          ? data.packagingOptions
          : [],
      };

      if (!isDegraded && featuredProducts.length > 0) {
        setMemoryCached(cacheKey, view, HOME_SSR_MEMORY_TTL_MS, [
          'storefront',
          'catalog',
          'bootstrap',
        ]);
      }
      return view;
    } catch {
      return unavailable;
    }
  },
);

export async function fetchStorefrontBootstrap(options?: {
  compact?: boolean;
}): Promise<StorefrontBootstrapView> {
  return fetchStorefrontBootstrapCached(options?.compact ? 'compact' : 'full');
}

function extractCampaignsArray(raw: unknown): StorefrontCampaignView[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object'
      ? ((raw as { items?: unknown[]; campaigns?: unknown[] }).items ??
        (raw as { campaigns?: unknown[] }).campaigns ??
        [])
      : [];
  return Array.isArray(list)
    ? list
        .filter(
          (item): item is StorefrontCampaignView =>
            Boolean(item && typeof item === 'object' && 'slug' in item && 'name' in item),
        )
        .map((item) => ({
          ...item,
          heroBannerUrl: resolveYaMeCampaignBannerUrl(item),
        }))
    : [];
}

export async function fetchActiveCampaigns(): Promise<StorefrontCampaignView[]> {
  const bffUrl = getServerBffUrl();
  try {
    const res = await fetch(`${bffUrl}/bff/v1/storefront/campaigns`, {
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(2500),
    });
    if (res.ok) {
      const json = (await res.json()) as ApiResponse<unknown>;
      if (json?.success && json.data) return extractCampaignsArray(json.data);
    }
  } catch {
    // Graceful empty fallback
  }
  return [];
}

export async function fetchCampaignBySlug(
  slug: string,
): Promise<StorefrontCampaignView | null> {
  const bffUrl = getServerBffUrl();
  try {
    const res = await fetch(
      `${bffUrl}/bff/v1/storefront/campaigns/${encodeURIComponent(slug)}`,
      {
        cache: 'no-store',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(2500),
      },
    );
    if (res.ok) {
      const json = (await res.json()) as ApiResponse<
        StorefrontCampaignView & { campaign?: StorefrontCampaignView }
      >;
      if (json?.success && json.data) {
        const raw = rewriteMinioUrlsDeep(json.data);
        const merged = raw.campaign
          ? {
              ...raw.campaign,
              flashSales: raw.flashSales ?? raw.campaign.flashSales,
              products: raw.products ?? raw.campaign.products,
            }
          : raw;
        return {
          ...merged,
          heroBannerUrl: resolveYaMeCampaignBannerUrl(merged),
        };
      }
    }
  } catch {
    // Graceful null fallback
  }
  return null;
}

export const fetchActiveFlashSales = dedupeSsrRequest(
  async (): Promise<ActiveFlashSaleEventView[]> => {
    const cacheKey = 'flash-sales:active';
    const cached = getMemoryCached<ActiveFlashSaleEventView[]>(cacheKey);
    if (cached) return cached;

    const bffUrl = getServerBffUrl();
    try {
      const res = await fetch(`${bffUrl}/bff/v1/storefront/flash-sales/active`, {
        next: {
          revalidate: 60,
          tags: ['storefront', 'catalog', 'collections', 'promotions'],
        },
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(2500),
      });
      if (res.ok) {
        const json = (await res.json()) as ApiResponse<unknown>;
        if (json?.success && json.data) {
          const events = extractActiveFlashSales(rewriteMinioUrlsDeep(json.data));
          setMemoryCached(cacheKey, events, HOME_SSR_MEMORY_TTL_MS, [
            'storefront',
            'catalog',
            'collections',
            'promotions',
          ]);
          return events;
        }
      }
    } catch {
      // Graceful empty fallback
    }
    return [];
  },
);

export interface HomeStagePreviewQuery {
  preview_campaign_id?: string;
  preview_slot_id?: string;
  at?: string;
  token?: string;
}

const fetchLiveHomeStageCached = dedupeSsrRequest(
  async (): Promise<HomeStageResponse | null> => {
    const cacheKey = 'home-stage:live';
    const cached = getMemoryCached<HomeStageResponse>(cacheKey);
    if (cached) return cached;

    const bffUrl = getServerBffUrl();
    try {
      const res = await fetch(`${bffUrl}/bff/v1/storefront/home-stage`, {
        next: {
          revalidate: 60,
          tags: ['storefront', 'catalog', 'home-stage'],
        },
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(2500),
      });
      if (res.ok) {
        const json = (await res.json()) as ApiResponse<HomeStageResponse>;
        if (json?.success && json.data?.activeSlot) {
          const normalized = rewriteMinioUrlsDeep(json.data);
          setMemoryCached(cacheKey, normalized, HOME_SSR_MEMORY_TTL_MS, [
            'storefront',
            'catalog',
            'home-stage',
          ]);
          return normalized;
        }
      }
    } catch {
      // Graceful null fallback
    }
    return null;
  },
);

export async function fetchStorefrontHomeStage(
  previewQuery?: HomeStagePreviewQuery,
): Promise<HomeStageResponse | null> {
  const params = new URLSearchParams();
  if (previewQuery?.preview_campaign_id?.trim()) {
    params.set('preview_campaign_id', previewQuery.preview_campaign_id.trim());
  }
  if (previewQuery?.preview_slot_id?.trim()) {
    params.set('preview_slot_id', previewQuery.preview_slot_id.trim());
  }
  if (previewQuery?.at?.trim()) params.set('at', previewQuery.at.trim());
  if (previewQuery?.token?.trim()) params.set('token', previewQuery.token.trim());
  const qs = params.toString();
  if (!qs) return fetchLiveHomeStageCached();

  const bffUrl = getServerBffUrl();
  try {
    const res = await fetch(`${bffUrl}/bff/v1/storefront/home-stage?${qs}`, {
      cache: 'no-store' as const,
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(2500),
    });
    if (res.ok) {
      const json = (await res.json()) as ApiResponse<HomeStageResponse>;
      if (json?.success && json.data?.activeSlot) {
        return rewriteMinioUrlsDeep(json.data);
      }
    }
  } catch {
    // Graceful null fallback
  }
  return null;
}

export interface StorefrontEditorialListResult {
  items: EditorialArticle[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export async function fetchStorefrontEditorialArticles(params?: {
  q?: string;
  campaignId?: string;
  page?: number;
  pageSize?: number;
}): Promise<StorefrontEditorialListResult> {
  const bffUrl = getServerBffUrl();
  const page = Math.max(1, params?.page ?? 1);
  const pageSize = Math.max(1, params?.pageSize ?? 24);
  const qs = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
  if (params?.q?.trim()) qs.set('q', params.q.trim());
  if (params?.campaignId?.trim()) qs.set('campaignId', params.campaignId.trim());

  try {
    const res = await fetch(
      `${bffUrl}/bff/v1/storefront/editorial?${qs.toString()}`,
      {
        cache: 'no-store',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(2500),
      },
    );
    if (res.ok) {
      const json = (await res.json()) as ApiResponse<
        StorefrontEditorialListResult | EditorialArticle[]
      >;
      if (json?.success && json.data) {
        if (Array.isArray(json.data)) {
          const total = json.data.length;
          return {
            items: json.data,
            total,
            page,
            pageSize,
            totalPages: Math.max(1, Math.ceil(total / pageSize)),
          };
        }
        const items = Array.isArray(json.data.items) ? json.data.items : [];
        const total =
          typeof json.data.total === 'number' ? json.data.total : items.length;
        return {
          items,
          total,
          page: typeof json.data.page === 'number' ? json.data.page : page,
          pageSize:
            typeof json.data.pageSize === 'number'
              ? json.data.pageSize
              : pageSize,
          totalPages:
            typeof json.data.totalPages === 'number'
              ? Math.max(1, json.data.totalPages)
              : Math.max(1, Math.ceil(total / pageSize)),
        };
      }
    }
  } catch {
    // Graceful empty fallback
  }
  return { items: [], total: 0, page, pageSize, totalPages: 1 };
}

export async function fetchStorefrontEditorialBySlug(
  slug: string,
): Promise<EditorialArticle | null> {
  const bffUrl = getServerBffUrl();
  try {
    const res = await fetch(
      `${bffUrl}/bff/v1/storefront/editorial/${encodeURIComponent(slug)}`,
      {
        cache: 'no-store',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(2500),
      },
    );
    if (res.ok) {
      const json = (await res.json()) as ApiResponse<EditorialArticle>;
      if (json?.success && json.data?.slug) return json.data;
    }
  } catch {
    // Graceful null fallback
  }
  return null;
}

function normalizeBrandOverviewEntry(
  raw: unknown,
): StorefrontBrandOverviewDto | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;

  if (rec.brand && typeof rec.brand === 'object') {
    const rawBrand = rec.brand as BrandDto;
    if (!rawBrand.slug || !rawBrand.name) return null;
    const brand: BrandDto = {
      ...rawBrand,
      coverImageUrl: resolveYaMeBrandCoverUrl(normalizeMediaUrl(rawBrand.coverImageUrl)),
    };
    const lines = (Array.isArray(rec.lines) ? (rec.lines as BrandProductLineDto[]) : []).map(
      (line) => ({
        ...line,
        heroBannerUrl: resolveYaMeProductLineBannerUrl(
          line.slug,
          normalizeMediaUrl(line.heroBannerUrl),
        ),
      }),
    );
    return {
      brand,
      lines,
      copyrightVerified:
        typeof rec.copyrightVerified === 'boolean' ? rec.copyrightVerified : true,
      copyrightBadgeLabelVi:
        typeof rec.copyrightBadgeLabelVi === 'string'
          ? rec.copyrightBadgeLabelVi
          : null,
      stats:
        rec.stats && typeof rec.stats === 'object'
          ? (rec.stats as StorefrontBrandOverviewDto['stats'])
          : undefined,
      products: Array.isArray(rec.products)
        ? (rec.products as StorefrontBrandOverviewDto['products'])
        : undefined,
      rackItems: Array.isArray(rec.rackItems)
        ? (rec.rackItems as StorefrontBrandOverviewDto['rackItems'])
        : undefined,
      tryonProducts: Array.isArray(rec.tryonProducts)
        ? (rec.tryonProducts as StorefrontBrandOverviewDto['tryonProducts'])
        : undefined,
    };
  }

  if (typeof rec.slug === 'string' && typeof rec.name === 'string') {
    const brand: BrandDto = {
      id: typeof rec.id === 'string' && rec.id ? rec.id : rec.slug,
      slug: rec.slug,
      name: rec.name,
      logoUrl: typeof rec.logoUrl === 'string' ? rec.logoUrl : null,
      coverImageUrl: resolveYaMeBrandCoverUrl(
        typeof rec.coverImageUrl === 'string'
          ? normalizeMediaUrl(rec.coverImageUrl)
          : null,
      ),
      originCountry:
        typeof rec.originCountry === 'string' && rec.originCountry
          ? rec.originCountry
          : 'Việt Nam',
      brandType:
        rec.brandType === BrandType.PARTNER_BRAND ||
        rec.brandType === BrandType.LIMITED_COLLAB ||
        rec.brandType === BrandType.IN_HOUSE_ATELIER
          ? rec.brandType
          : BrandType.IN_HOUSE_ATELIER,
      storyVi: typeof rec.storyVi === 'string' ? rec.storyVi : null,
      isActive: typeof rec.isActive === 'boolean' ? rec.isActive : true,
      sortOrder: typeof rec.sortOrder === 'number' ? rec.sortOrder : 0,
      productLineCount:
        typeof rec.productLineCount === 'number'
          ? rec.productLineCount
          : undefined,
      publishedProductCount:
        typeof rec.publishedProductCount === 'number'
          ? rec.publishedProductCount
          : undefined,
    };
    const rawLines = (
      Array.isArray(rec.lines)
        ? (rec.lines as BrandProductLineDto[])
        : Array.isArray(rec.productLines)
          ? (rec.productLines as BrandProductLineDto[])
          : []
    ).map((line) => ({
      ...line,
      heroBannerUrl: resolveYaMeProductLineBannerUrl(
        line.slug,
        normalizeMediaUrl(line.heroBannerUrl),
      ),
    }));
    return {
      brand,
      lines: rawLines,
      copyrightVerified: true,
      copyrightBadgeLabelVi: null,
    };
  }
  return null;
}

export function unwrapStorefrontBrandsPayload(
  raw: unknown,
): StorefrontBrandOverviewDto[] {
  const payload =
    raw &&
    typeof raw === 'object' &&
    'data' in (raw as Record<string, unknown>) &&
    (raw as Record<string, unknown>).data !== undefined
      ? (raw as Record<string, unknown>).data
      : raw;

  const list = Array.isArray(payload)
    ? payload
    : payload && typeof payload === 'object'
      ? ((payload as { items?: unknown[]; brands?: unknown[] }).items ??
        (payload as { brands?: unknown[] }).brands ??
        [])
      : [];

  if (!Array.isArray(list)) return [];
  const normalized: StorefrontBrandOverviewDto[] = [];
  for (const item of list) {
    const parsed = normalizeBrandOverviewEntry(item);
    if (parsed) normalized.push(parsed);
  }
  return normalized;
}

export const fetchStorefrontBrands = dedupeSsrRequest(
  async (): Promise<StorefrontBrandOverviewDto[]> => {
    const cacheKey = 'storefront-brands';
    const cached = getMemoryCached<StorefrontBrandOverviewDto[]>(cacheKey);
    if (cached) return cached;

    const bffUrl = getServerBffUrl();
    try {
      const res = await fetch(`${bffUrl}/bff/v1/storefront/brands`, {
        next: {
          revalidate: 60,
          tags: ['storefront', 'catalog', 'collections', 'brands'],
        },
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(2500),
      });
      if (res.ok) {
        const items = unwrapStorefrontBrandsPayload((await res.json()) as unknown);
        if (items.length > 0) {
          setMemoryCached(cacheKey, items, 120_000, [
            'storefront',
            'catalog',
            'collections',
            'brands',
          ]);
        }
        return items;
      }
    } catch {
      // Graceful empty fallback
    }
    return [];
  },
);

export async function fetchStorefrontBrandOverview(
  brandSlug: string,
): Promise<StorefrontBrandOverviewDto | null> {
  const cleanSlug = brandSlug.trim();
  if (!cleanSlug) return null;

  const bffUrl = getServerBffUrl();
  try {
    const res = await fetch(
      `${bffUrl}/bff/v1/storefront/brands/${encodeURIComponent(cleanSlug)}`,
      {
        cache: 'no-store',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(2500),
      },
    );
    if (res.status === 404 || res.status === 410) return null;
    if (res.ok) {
      const json = (await res.json()) as
        | ApiResponse<StorefrontBrandOverviewDto>
        | StorefrontBrandOverviewDto;
      if (json && typeof json === 'object' && 'success' in json) {
        return json.success && json.data
          ? normalizeBrandOverviewEntry(json.data)
          : null;
      }
      return normalizeBrandOverviewEntry(json);
    }
  } catch {
    // SSR-safe null fallback
  }
  return null;
}

export async function fetchStorefrontBrandLineDetail(
  brandSlug: string,
  lineSlug: string,
): Promise<StorefrontBrandLineDetailDto | null> {
  const cleanBrand = brandSlug.trim();
  const cleanLine = resolveCanonicalYaMeLineSlug(lineSlug) || lineSlug.trim();
  if (!cleanBrand || !cleanLine) return null;

  const bffUrl = getServerBffUrl();
  try {
    const res = await fetch(
      `${bffUrl}/bff/v1/storefront/brands/${encodeURIComponent(cleanBrand)}/lines/${encodeURIComponent(cleanLine)}`,
      {
        cache: 'no-store',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(2500),
      },
    );
    if (res.status === 404 || res.status === 410) return null;
    if (res.ok) {
      const json = (await res.json()) as
        | ApiResponse<StorefrontBrandLineDetailDto>
        | StorefrontBrandLineDetailDto;
      const payload =
        json && typeof json === 'object' && 'success' in json
          ? json.success
            ? json.data
            : null
          : json;
      if (
        payload &&
        typeof payload === 'object' &&
        'brand' in payload &&
        'line' in payload &&
        payload.brand &&
        payload.line &&
        payload.line.status === BrandProductLineStatus.ACTIVE
      ) {
        return {
          ...payload,
          brand: {
            ...payload.brand,
            coverImageUrl: resolveYaMeBrandCoverUrl(
              normalizeMediaUrl(payload.brand.coverImageUrl),
            ),
          },
          line: {
            ...payload.line,
            heroBannerUrl: resolveYaMeProductLineBannerUrl(
              payload.line.slug,
              normalizeMediaUrl(payload.line.heroBannerUrl),
            ),
          },
          products: Array.isArray(payload.products) ? payload.products : [],
          rackItems: Array.isArray(payload.rackItems) ? payload.rackItems : [],
          tryonProducts: Array.isArray(payload.tryonProducts)
            ? payload.tryonProducts
            : [],
        };
      }
    }
  } catch {
    // SSR-safe null fallback
  }
  return null;
}
