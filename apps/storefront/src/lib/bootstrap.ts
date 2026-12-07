import {
  BrandProductLineStatus,
  BrandType,
  type ApiResponse,
  type AtelierStep,
  type BrandDto,
  type BrandProductLineDto,
  type CampaignFinale,
  type CampaignHero,
  type CampaignIntro,
  type EditorialArticle,
  type HomeStageResponse,
  type OccasionLookbookDto,
  type PackagingOptionDto,
  type ProductFitStatsDto,
  type ProductSpuDto,
  type RackCollectionDto,
  type RackGarmentItemDto,
  type SeasonalCollectionDto,
  type StorefrontBootstrapDto,
  type StorefrontBrandLineDetailDto,
  type StorefrontBrandOverviewDto,
  type VerifiedReviewDto,
} from '@atelier/contracts';
import {
  extractActiveFlashSales,
  extractCatalogQueryResult,
  type ActiveFlashSaleEventView,
  type CatalogFacetDistribution,
  type OccasionCard,
  type SeasonDrop,
  type StorefrontCampaignView,
} from './catalog-data';

export type StorefrontHeroView = Omit<CampaignHero, 'posterUrl'> & {
  posterUrl: string | null;
};

export interface StorefrontBootstrapView {
  source: 'live-bff' | 'bff-unavailable';
  connectionError?: string | null;
  bffUrl: string;
  intro: CampaignIntro;
  hero: StorefrontHeroView;
  atelierSteps: AtelierStep[];
  finale: CampaignFinale;
  rackPreviewCount: number;
  occasionsCount: number;
  seasonsCount: number;
  serviceStatus: string;
  occasions: OccasionCard[];
  seasons: SeasonDrop[];
  featuredProducts: ProductSpuDto[];
  packagingOptions: PackagingOptionDto[];
}

export interface ProductQueryParams {
  categorySlug?: string;
  brandSlug?: string;
  productLineSlug?: string;
  q?: string;
  size?: string;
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
const MAX_STOREFRONT_CACHE_ENTRIES = 128;

function getMemoryCached<T>(key: string): T | null {
  const entry = storefrontMemoryCache.get(key);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    storefrontMemoryCache.delete(key);
    return null;
  }
  return entry.value as T;
}

function setMemoryCached<T>(
  key: string,
  value: T,
  ttlMs: number,
  tags: readonly string[],
): void {
  if (
    storefrontMemoryCache.size >= MAX_STOREFRONT_CACHE_ENTRIES &&
    !storefrontMemoryCache.has(key)
  ) {
    const oldestKey = storefrontMemoryCache.keys().next().value;
    if (oldestKey !== undefined) {
      storefrontMemoryCache.delete(oldestKey);
    }
  }
  storefrontMemoryCache.set(key, {
    value,
    expiresAt: Date.now() + ttlMs,
    tags,
  });
}

export function invalidateStorefrontMemoryCache(tags?: readonly string[]): void {
  if (!tags || tags.length === 0) {
    storefrontMemoryCache.clear();
    return;
  }
  const tagSet = new Set(tags);
  if (tagSet.has('storefront')) {
    storefrontMemoryCache.clear();
    return;
  }
  for (const [key, entry] of storefrontMemoryCache.entries()) {
    if (entry.tags.some((t) => tagSet.has(t))) {
      storefrontMemoryCache.delete(key);
    }
  }
}

export function getServerBffUrl(): string {
  if (typeof window !== 'undefined') {
    return '';
  }
  return (
    process.env.BFF_INTERNAL_URL?.replace(/\/+$/, '') ||
    'http://127.0.0.1:4000'
  );
}

export function getSiteBaseUrl(): string {
  return (
    process.env.NEXT_PUBLIC_SITE_URL?.replace(/\/$/, '') ||
    process.env.STOREFRONT_URL?.replace(/\/$/, '') ||
    'http://localhost:3000'
  );
}

const HERO_EYEBROW_CANONICAL =
  'TRYVIBE FASHION STORE · SẴN KHO XS–XL · THỬ ĐỒ AI · HÀ NỘI';

const STALE_BESPOKE_RE =
  /may\s*đo|đặt\s*may|khâu\s*tay|ghé\s*xưởng|xưởng\s*may|dựng\s*rập|phan\s*đình\s*phùng|hàng\s*trống|nhà\s*mốt|fashion\s*atelier/i;

const EMPTY_FACET_DISTRIBUTION: CatalogFacetDistribution = {
  categories: [],
  colorFamilies: [],
  occasions: [],
  seasons: [],
  priceRange: null,
};

function pickRetailCopy(
  candidate: string | null | undefined,
  fallbackValue: string,
): string {
  const trimmed = candidate?.trim();
  if (!trimmed || STALE_BESPOKE_RE.test(trimmed)) {
    return fallbackValue;
  }
  return trimmed;
}

function sanitizeLiveMediaUrl(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('/bff/') ||
    trimmed.startsWith('/api/')
  ) {
    return trimmed;
  }
  return null;
}

const NEUTRAL_INTRO: CampaignIntro = {
  monogramLeft: 'T',
  monogramAmp: '&',
  monogramRight: 'V',
  tagline: 'Thời trang may sẵn cao cấp · Hà Nội',
  brandName: 'TryVibe',
  brandSub: 'Fashion Store',
};

const NEUTRAL_HERO: StorefrontHeroView = {
  eyebrow: HERO_EYEBROW_CANONICAL,
  title: 'TryVibe',
  lead: 'Tuyển chọn thiết kế lụa tơ tằm và linen hữu cơ may sẵn chuẩn phom dáng Việt — ướm thử dáng thật bằng AI trước khi đặt mua.',
  primaryCtaLabel: 'Khám phá bộ sưu tập',
  serviceNote: 'Sẵn size XS–XL · Đổi size miễn phí 7–14 ngày · Xóa ảnh AI sau 15 phút',
  posterUrl: null,
  videoWebmUrl: null,
  videoMp4Url: null,
};

const NEUTRAL_FINALE: CampaignFinale = {
  eyebrow: 'Showroom & Phòng Thử Đồ AI',
  leadMain: 'Ghé showroom hoặc ướm thử trực tuyến —',
  leadEmphasis: 'chọn chuẩn phom dáng ngay từ lần đầu.',
  ctaLabel: 'Khám phá bộ sưu tập',
  showroomInfo:
    '28 Tràng Tiền, Hoàn Kiếm, Hà Nội & 14 Xuân Thủy, Thảo Điền, TP.HCM · 09:00 – 21:00 mỗi ngày',
  wordmark: 'TryVibe',
  featuredVoices: [],
};

export async function fetchRackCollection(): Promise<RackGarmentItemDto[]> {
  const cacheKey = 'rack-collection';
  const cached = getMemoryCached<RackGarmentItemDto[]>(cacheKey);
  if (cached) return cached;

  const bffUrl = getServerBffUrl();
  try {
    const res = await fetch(`${bffUrl}/bff/v1/storefront/rack-collection`, {
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(2500),
    });
    if (res.ok) {
      const json = (await res.json()) as ApiResponse<
        RackCollectionDto | RackGarmentItemDto[]
      >;
      if (json?.success && json.data) {
        const items = Array.isArray(json.data)
          ? json.data
          : json.data.items ?? [];
        if (items.length > 0) {
          setMemoryCached(cacheKey, items, 120_000, ['storefront', 'rack']);
        }
        return items;
      }
    }
  } catch {
    // Return empty array when BFF is unreachable — never fabricate demo rack items
  }
  return [];
}

export async function fetchOccasionLookbooks(): Promise<OccasionLookbookDto[]> {
  const cacheKey = 'occasions';
  const cached = getMemoryCached<OccasionLookbookDto[]>(cacheKey);
  if (cached) return cached;

  const bffUrl = getServerBffUrl();
  try {
    const res = await fetch(`${bffUrl}/bff/v1/storefront/occasions`, {
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(2500),
    });
    if (res.ok) {
      const json = (await res.json()) as ApiResponse<
        OccasionLookbookDto[] | { items: OccasionLookbookDto[] }
      >;
      if (json?.success && json.data) {
        const list = Array.isArray(json.data)
          ? json.data
          : json.data.items ?? [];
        if (list.length > 0) {
          setMemoryCached(cacheKey, list, 180_000, ['storefront', 'occasions']);
        }
        return list;
      }
    }
  } catch {
    // Return empty array when BFF is unreachable — never fabricate demo occasions
  }
  return [];
}

export async function fetchSeasonalCollections(): Promise<
  SeasonalCollectionDto[]
> {
  const cacheKey = 'seasons';
  const cached = getMemoryCached<SeasonalCollectionDto[]>(cacheKey);
  if (cached) return cached;

  const bffUrl = getServerBffUrl();
  try {
    const res = await fetch(`${bffUrl}/bff/v1/storefront/seasons`, {
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(2500),
    });
    if (res.ok) {
      const json = (await res.json()) as ApiResponse<
        SeasonalCollectionDto[] | { items: SeasonalCollectionDto[] }
      >;
      if (json?.success && json.data) {
        const list = Array.isArray(json.data)
          ? json.data
          : json.data.items ?? [];
        if (list.length > 0) {
          setMemoryCached(cacheKey, list, 180_000, ['storefront', 'seasons']);
        }
        return list;
      }
    }
  } catch {
    // Return empty array when BFF is unreachable — never fabricate demo seasons
  }
  return [];
}

export async function fetchStorefrontProducts(
  params: ProductQueryParams = {},
): Promise<StorefrontProductsResult> {
  const bffUrl = getServerBffUrl();
  const requestedPage = params.page && params.page > 0 ? params.page : 1;
  const requestedPageSize =
    params.pageSize && params.pageSize > 0
      ? params.pageSize
      : params.limit && params.limit > 0
        ? params.limit
        : 12;

  const query = new URLSearchParams();
  if (params.categorySlug) query.set('categorySlug', params.categorySlug);
  if (params.brandSlug) query.set('brandSlug', params.brandSlug);
  if (params.productLineSlug) query.set('productLineSlug', params.productLineSlug);
  if (params.q) query.set('q', params.q);
  if (params.size) query.set('size', params.size);
  if (params.color) query.set('color', params.color);
  if (params.colorFamily) query.set('colorFamily', params.colorFamily);
  if (params.occasion) query.set('occasion', params.occasion);
  if (params.season) query.set('season', params.season);
  if (params.minPrice) query.set('minPrice', params.minPrice);
  if (params.maxPrice) query.set('maxPrice', params.maxPrice);
  if (params.isTryonEnabled) query.set('isTryonEnabled', params.isTryonEnabled);
  if (params.inStock) query.set('inStock', params.inStock);
  if (params.sort) query.set('sort', params.sort);
  if (params.page) query.set('page', String(params.page));
  if (params.pageSize) query.set('pageSize', String(params.pageSize));
  if (params.limit) query.set('limit', String(params.limit));

  const qs = query.toString();
  const cacheKey = `products:${qs}`;
  const cached = getMemoryCached<StorefrontProductsResult>(cacheKey);
  if (cached) return cached;

  try {
    const res = await fetch(
      `${bffUrl}/bff/v1/storefront/products${qs ? `?${qs}` : ''}`,
      {
        cache: 'no-store',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(2500),
      },
    );
    if (res.ok) {
      const json = (await res.json()) as ApiResponse<unknown>;
      if (json?.success) {
        const parsed = extractCatalogQueryResult(
          json.data,
          requestedPage,
          requestedPageSize,
        );
        const result: StorefrontProductsResult = {
          source: 'live-bff',
          connectionError: null,
          products: parsed.items,
          total: parsed.total,
          page: parsed.page,
          pageSize: parsed.pageSize,
          totalPages: parsed.totalPages,
          facetDistribution: parsed.facetDistribution,
        };
        if (parsed.items.length > 0) {
          setMemoryCached(cacheKey, result, 120_000, ['storefront', 'products']);
        }
        return result;
      }
    }
  } catch {
    // BFF unreachable — return honest unavailable state (never cached, never fabricated)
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
}

export async function fetchPdpCompositeBySlug(
  slug: string,
): Promise<PdpCompositeView | null> {
  const cleanSlug = slug.trim();
  if (!cleanSlug) return null;

  const cacheKey = `pdp:${cleanSlug}`;
  const cached = getMemoryCached<PdpCompositeView>(cacheKey);
  if (cached) return cached;

  const bffUrl = getServerBffUrl();
  try {
    const res = await fetch(
      `${bffUrl}/bff/v1/storefront/products/${encodeURIComponent(cleanSlug)}`,
      {
        cache: 'no-store',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(2500),
      },
    );
    if (res.status === 404 || res.status === 410) {
      return null;
    }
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
        const raw = json.data;
        const product: ProductSpuDto = raw.product ?? raw;
        const view: PdpCompositeView = {
          source: 'live-bff',
          product,
          fitStats: raw.fitStats ?? null,
          reviews: Array.isArray(raw.reviews) ? raw.reviews : [],
          reviewsDegraded: Boolean(raw.reviewsDegraded),
        };
        if (!view.reviewsDegraded) {
          setMemoryCached(cacheKey, view, 120_000, [
            'storefront',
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
    // BFF unreachable — never fabricate fallback PDP items
  }

  return null;
}

export async function fetchStorefrontBootstrap(): Promise<StorefrontBootstrapView> {
  const cacheKey = 'bootstrap';
  const cached = getMemoryCached<StorefrontBootstrapView>(cacheKey);
  if (cached) return cached;

  const bffUrl = getServerBffUrl();

  const unavailable: StorefrontBootstrapView = {
    source: 'bff-unavailable',
    connectionError:
      'Không thể kết nối tới máy chủ cửa hàng (BFF). Vui lòng kiểm tra hệ thống hoặc thử tải lại trang sau giây lát.',
    bffUrl: '',
    intro: NEUTRAL_INTRO,
    hero: NEUTRAL_HERO,
    atelierSteps: [],
    finale: NEUTRAL_FINALE,
    rackPreviewCount: 0,
    occasionsCount: 0,
    seasonsCount: 0,
    serviceStatus: 'Mất kết nối máy chủ cửa hàng (BFF)',
    occasions: [],
    seasons: [],
    featuredProducts: [],
    packagingOptions: [],
  };

  try {
    const response = await fetch(`${bffUrl}/bff/v1/storefront/bootstrap`, {
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(2500),
    });

    if (!response.ok) {
      return unavailable;
    }

    const payload =
      (await response.json()) as ApiResponse<StorefrontBootstrapDto>;
    const data = payload?.data;

    if (!payload?.success || !data) {
      return unavailable;
    }

    const hc = data.homepageCampaign;
    const campaign = data.campaign;

    const intro: CampaignIntro = {
      ...NEUTRAL_INTRO,
      ...(hc?.intro ?? {}),
      tagline: pickRetailCopy(hc?.intro?.tagline, NEUTRAL_INTRO.tagline),
      brandSub: pickRetailCopy(hc?.intro?.brandSub, NEUTRAL_INTRO.brandSub),
    };

    const hero: StorefrontHeroView = {
      ...NEUTRAL_HERO,
      eyebrow: pickRetailCopy(
        hc?.hero?.eyebrow || hc?.eyebrow || campaign?.eyebrow,
        NEUTRAL_HERO.eyebrow,
      ),
      title:
        hc?.hero?.title ||
        hc?.heroTitle ||
        hc?.title ||
        campaign?.title ||
        NEUTRAL_HERO.title,
      lead: pickRetailCopy(
        hc?.hero?.lead ||
          hc?.heroSubtitle ||
          hc?.subtitle ||
          campaign?.subtitle,
        NEUTRAL_HERO.lead,
      ),
      primaryCtaLabel: pickRetailCopy(
        hc?.hero?.primaryCtaLabel || hc?.ctaLabel || campaign?.ctaLabel,
        NEUTRAL_HERO.primaryCtaLabel,
      ),
      serviceNote: pickRetailCopy(
        hc?.hero?.serviceNote || hc?.serviceNote || campaign?.serviceNote,
        NEUTRAL_HERO.serviceNote,
      ),
      posterUrl: sanitizeLiveMediaUrl(
        hc?.hero?.posterUrl ||
          hc?.heroPosterUrl ||
          hc?.heroImageUrl ||
          campaign?.heroPosterUrl,
      ),
      videoWebmUrl: sanitizeLiveMediaUrl(hc?.hero?.videoWebmUrl),
      videoMp4Url: sanitizeLiveMediaUrl(hc?.hero?.videoMp4Url),
    };

    const atelierSteps: AtelierStep[] = Array.isArray(hc?.atelierSteps)
      ? hc.atelierSteps.filter(
          (step) =>
            Boolean(step?.title?.trim()) &&
            !STALE_BESPOKE_RE.test(step.title) &&
            !STALE_BESPOKE_RE.test(step.description || '') &&
            Boolean(sanitizeLiveMediaUrl(step.imageUrl)),
        )
      : [];

    const finale: CampaignFinale = {
      ...NEUTRAL_FINALE,
      ...(hc?.finale ?? {}),
      eyebrow: pickRetailCopy(hc?.finale?.eyebrow, NEUTRAL_FINALE.eyebrow),
      leadMain: pickRetailCopy(hc?.finale?.leadMain, NEUTRAL_FINALE.leadMain),
      leadEmphasis: pickRetailCopy(
        hc?.finale?.leadEmphasis,
        NEUTRAL_FINALE.leadEmphasis,
      ),
      showroomInfo: pickRetailCopy(
        hc?.finale?.showroomInfo,
        NEUTRAL_FINALE.showroomInfo,
      ),
      featuredVoices:
        Array.isArray(hc?.finale?.featuredVoices) &&
        hc.finale.featuredVoices.length > 0
          ? hc.finale.featuredVoices.map((v) => ({
              ...v,
              quote: v.quote
                .replace(/đặt\s+may/gi, 'đặt mua')
                .replace(/nhà\s+may\s+thủ\s+công/gi, 'thời trang cao cấp'),
            }))
          : [],
    };

    const occasions: OccasionCard[] =
      Array.isArray(data.occasions) && data.occasions.length > 0
        ? data.occasions.map((occ) => ({
            key: occ.key,
            slug: occ.slug || occ.key,
            title: occ.name,
            tagline: occ.tagline,
            paletteBg: occ.themeBg,
            paletteInk: occ.themeInk,
            accentHex: occ.themeAccent,
            featuredCount: occ.itemCount,
          }))
        : [];

    const seasons: SeasonDrop[] =
      Array.isArray(data.seasonalCollections) &&
      data.seasonalCollections.length > 0
        ? data.seasonalCollections.map((col) => ({
            slug: col.slug,
            months: col.months,
            title: col.name,
            note: col.note,
            isCurrent: col.isCurrent,
          }))
        : [];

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
      intro,
      hero,
      atelierSteps,
      finale,
      rackPreviewCount: data.rackPreviewCount || featuredProducts.length,
      occasionsCount: occasions.length,
      seasonsCount: seasons.length,
      serviceStatus: data.serviceStatus
        ? `Fashion BFF ${data.serviceStatus.bff.toUpperCase()} · Try-On ${data.serviceStatus.aiTryOnMode} (${data.serviceStatus.phase})`
        : 'Fashion BFF OK',
      occasions,
      seasons,
      featuredProducts,
      packagingOptions: Array.isArray(data.packagingOptions)
        ? data.packagingOptions
        : [],
    };

    // Only cache healthy non-empty live bootstrap responses
    if (!isDegraded && featuredProducts.length > 0) {
      setMemoryCached(cacheKey, view, 180_000, ['storefront', 'bootstrap']);
    }

    return view;
  } catch {
    return unavailable;
  }
}

function extractCampaignsArray(raw: unknown): StorefrontCampaignView[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object'
      ? ((raw as { items?: unknown[]; campaigns?: unknown[] }).items ??
        (raw as { campaigns?: unknown[] }).campaigns ??
        [])
      : [];
  if (!Array.isArray(list)) return [];
  return list.filter(
    (item): item is StorefrontCampaignView =>
      Boolean(item && typeof item === 'object' && 'slug' in item && 'name' in item),
  );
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
      if (json?.success && json.data) {
        return extractCampaignsArray(json.data);
      }
    }
  } catch {
    // Graceful empty fallback when offline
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
        const raw = json.data;
        if (raw.campaign) {
          return {
            ...raw.campaign,
            flashSales: raw.flashSales ?? raw.campaign.flashSales,
            products: raw.products ?? raw.campaign.products,
          };
        }
        return raw;
      }
    }
  } catch {
    // Graceful null fallback
  }
  return null;
}

export async function fetchActiveFlashSales(): Promise<ActiveFlashSaleEventView[]> {
  const bffUrl = getServerBffUrl();
  try {
    const res = await fetch(`${bffUrl}/bff/v1/storefront/flash-sales/active`, {
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(2500),
    });
    if (res.ok) {
      const json = (await res.json()) as ApiResponse<unknown>;
      if (json?.success && json.data) {
        return extractActiveFlashSales(json.data);
      }
    }
  } catch {
    // Graceful empty fallback
  }
  return [];
}

export interface HomeStagePreviewQuery {
  preview_campaign_id?: string;
  preview_slot_id?: string;
  at?: string;
  token?: string;
}

export async function fetchStorefrontHomeStage(
  previewQuery?: HomeStagePreviewQuery,
): Promise<HomeStageResponse | null> {
  const bffUrl = getServerBffUrl();
  const params = new URLSearchParams();
  if (previewQuery?.preview_campaign_id?.trim()) {
    params.set('preview_campaign_id', previewQuery.preview_campaign_id.trim());
  }
  if (previewQuery?.preview_slot_id?.trim()) {
    params.set('preview_slot_id', previewQuery.preview_slot_id.trim());
  }
  if (previewQuery?.at?.trim()) {
    params.set('at', previewQuery.at.trim());
  }
  if (previewQuery?.token?.trim()) {
    params.set('token', previewQuery.token.trim());
  }
  const qs = params.toString();

  try {
    const res = await fetch(
      `${bffUrl}/bff/v1/storefront/home-stage${qs ? `?${qs}` : ''}`,
      {
        cache: 'no-store',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(2500),
      },
    );
    if (res.ok) {
      const json = (await res.json()) as ApiResponse<HomeStageResponse>;
      if (json?.success && json.data && json.data.activeSlot) {
        return json.data;
      }
    }
  } catch {
    // Graceful null fallback when offline — DynamicHeroStage renders bootstrap default poster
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
  const qs = new URLSearchParams();
  qs.set('page', String(page));
  qs.set('pageSize', String(pageSize));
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

  return {
    items: [],
    total: 0,
    page,
    pageSize,
    totalPages: 1,
  };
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
      if (json?.success && json.data && json.data.slug) {
        return json.data;
      }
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
    const brand = rec.brand as BrandDto;
    if (!brand.slug || !brand.name) return null;
    const rawLines = Array.isArray(rec.lines)
      ? (rec.lines as BrandProductLineDto[])
      : [];
    return {
      brand,
      lines: rawLines,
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

  // Support flat BrandDto + optional lines array
  if (typeof rec.slug === 'string' && typeof rec.name === 'string') {
    const brand: BrandDto = {
      id: typeof rec.id === 'string' && rec.id ? rec.id : rec.slug,
      slug: rec.slug,
      name: rec.name,
      logoUrl: typeof rec.logoUrl === 'string' ? rec.logoUrl : null,
      coverImageUrl:
        typeof rec.coverImageUrl === 'string' ? rec.coverImageUrl : null,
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
    const rawLines = Array.isArray(rec.lines)
      ? (rec.lines as BrandProductLineDto[])
      : Array.isArray(rec.productLines)
        ? (rec.productLines as BrandProductLineDto[])
        : [];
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

export async function fetchStorefrontBrands(): Promise<
  StorefrontBrandOverviewDto[]
> {
  const cacheKey = 'storefront-brands';
  const cached = getMemoryCached<StorefrontBrandOverviewDto[]>(cacheKey);
  if (cached) return cached;

  const bffUrl = getServerBffUrl();
  try {
    const res = await fetch(`${bffUrl}/bff/v1/storefront/brands`, {
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(2500),
    });
    if (res.ok) {
      const json = (await res.json()) as unknown;
      const items = unwrapStorefrontBrandsPayload(json);
      if (items.length > 0) {
        setMemoryCached(cacheKey, items, 120_000, ['storefront', 'brands']);
      }
      return items;
    }
  } catch {
    // Graceful empty fallback when BFF is offline
  }
  return [];
}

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
    if (res.status === 404 || res.status === 410) {
      return null;
    }
    if (res.ok) {
      const json = (await res.json()) as
        | ApiResponse<StorefrontBrandOverviewDto>
        | StorefrontBrandOverviewDto;
      if (json && typeof json === 'object' && 'success' in json) {
        if (!json.success || !json.data) return null;
        return normalizeBrandOverviewEntry(json.data);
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
  const cleanLine = lineSlug.trim();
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
    if (res.status === 404 || res.status === 410) {
      return null;
    }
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
        payload.line
      ) {
        if (payload.line.status !== BrandProductLineStatus.ACTIVE) {
          return null;
        }
        return {
          ...payload,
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

