import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import {
  calibrateSizeRowsForProductFit,
  ErrorCode,
  EVENT_NAMES,
  ExchangePolicy,
  expandYaMeLineSlugAliases,
  FitType,
  Gender,
  GenderAffinity,
  inferDefaultGenderAffinity,
  isValidUuid,
  mapGarmentToOutfitSlot,
  normalizeColorFamily,
  normalizeYaMeFitType,
  OutfitSlot,
  ProductStatus,
  resolveYaMeItemPolicy,
  SizeCode,
  slugifyVi,
  sortByNaturalSizeOrder,
  StockStatusSummary,
  StretchLevel,
  toIso,
  TryOnGarmentCategory,
  WarrantyPolicy,
  type AtelierStep,
  type CampaignFinale,
  type CampaignHero,
  type CampaignIntro,
  type CategoryDto,
  type HomepageCampaignDto,
  type OccasionLookbookDto,
  type OccasionLookbookItemDto,
  type PackagingOptionDto,
  type ProductFitStatsDto,
  type ProductSpuDto,
  type ProductVariantDto,
  type RackCollectionDto,
  type RackGarmentItemDto,
  type SeasonalCollectionDto,
  type SizeChartDto,
  type SizeMeasurementRow,
  type SizeRecommendRequest,
  type SizeRecommendResponse,
  type SkuDto,
  type StorefrontBootstrapDto,
  type UpdateHomepageCampaignRequest,
  type VirtualModelCode,
} from '@atelier/contracts';
import {
  createRedisClient,
  insertOutboxEvent,
  type AtelierRedisClient,
} from '@atelier/db-client';
import {
  createChildTraceparent,
  createLogger,
  TRACEPARENT_HEADER,
} from '@atelier/observability';
import {
  CATALOG_CONFIG_TOKEN,
  type CatalogLookbookConfig,
  SERVICE_NAME,
} from '../config/env';
import { CatalogDbService } from '../db/catalog-db.service';
import { normalizePublicGlbStorageUrl } from '../model-styling/model-styling-prebake.helper';
import { validateSafeModel3dGlbUrl } from '../model-styling/model-styling.service';
import { MeilisearchService } from '../search/meilisearch.service';
import {
  hydrateSeasonCollectionDto,
  type HydratedSeasonCollectionDto,
  type SeasonDbRow,
} from '../seasons/season-lookbook-data';
import {
  buildSeedMediaRegistrationAssets,
  ensureBrandsAndProductLinesSeeded,
  runCatalogSeed,
  type SeedSummary,
} from '../seed/catalog-seed';
import {
  attachLookbookStudioSessionInDb,
  buildSocialFeedProductsResponse,
  createOccasionInDb,
  createSeasonInDb,
  deleteOccasionInDb,
  deleteSeasonInDb,
  generateLookbookStudioSession,
  getOccasionByIdOrSlugFromDb,
  getSeasonByIdOrSlugFromDb,
  listOccasionsFromDb,
  listSeasonsFromDb,
  mapLookbookSessionRow,
  updateOccasionInDb,
  updateSeasonInDb,
  type CreateOccasionInput,
  type CreateSeasonInput,
  type LookbookSessionRow,
  type LookbookStudioSessionView,
  type OccasionDbRow,
  type OccasionViewDto,
  type SocialFeedProductItem,
  type SocialFeedProductsResponse,
  type UpdateOccasionInput,
  type UpdateSeasonInput,
} from './catalog-lookbook-social.helper';
import {
  buildFacetDistributionFromMaps,
  buildPublishedStorefrontSnapshot,
  executeCatalogProductListQuery,
  findSimilarPublishedProducts,
  type StorefrontPublishedSnapshot,
} from './catalog-search-rag.helper';
import {
  createSizeChartInDb,
  deleteSizeChartInDb,
  listSizeChartsFromDb,
  recommendProductSize,
  updateSizeChartInDb,
  type CreateSizeChartInput,
  type ExtendedSizeMeasurementRow,
  type SizeChartRowInputItem,
  type SizeChartViewDto,
  type UpdateSizeChartInput,
} from './size-recommendation.helper';

export type {
  CreateOccasionInput,
  CreateSeasonInput,
  CreateSizeChartInput,
  ExtendedSizeMeasurementRow,
  LookbookStudioSessionView,
  OccasionViewDto,
  SizeChartRowInputItem,
  SizeChartViewDto,
  SocialFeedProductItem,
  SocialFeedProductsResponse,
  UpdateOccasionInput,
  UpdateSeasonInput,
  UpdateSizeChartInput,
};

interface CategoryRow {
  id: string;
  parent_id: string | null;
  parent_slug?: string | null;
  slug: string;
  name: string;
  description: string | null;
  seo_title?: string | null;
  seo_description?: string | null;
  og_image_url?: string | null;
  sort_order: number;
  is_active: boolean;
  product_count?: number | string;
}

interface ProductRow {
  id: string;
  category_id: string;
  category_slug: string;
  category_name: string;
  parent_category_id?: string | null;
  parent_category_slug?: string | null;
  parent_category_name?: string | null;
  slug: string;
  name: string;
  subtitle: string | null;
  brand_name: string;
  brand_id?: string | null;
  brand_slug?: string | null;
  product_line_id?: string | null;
  product_line_slug?: string | null;
  product_line_name?: string | null;
  description: string;
  fabric_composition: string;
  fit_type: FitType;
  stretch_level: StretchLevel;
  fabric_weight: number;
  gender: Gender;
  is_tryon_enabled: boolean;
  tryon_garment_category: TryOnGarmentCategory;
  tryon_flat_asset_url: string | null;
  model_3d_url?: string | null;
  fit_calibration_note: string | null;
  min_price_vnd: number;
  stock_status_summary: StockStatusSummary;
  status: ProductStatus;
  is_active?: boolean | null;
  size_chart_id: string | null;
  occasion_slugs: string[] | string;
  season_slugs: string[] | string;
  fit_stats_jsonb?: ProductFitStatsDto | string | null;
  seo_title?: string | null;
  seo_description?: string | null;
  og_image_url?: string | null;
  outfit_slot?: string | null;
  gender_affinity?: string | null;
  fabric_closeup_url?: string | null;
  fabric_composition_vi?: string | null;
  accessory_cutout_url?: string | null;
  physical_width_cm?: number | string | null;
  size_measurements_override_jsonb?: SizeMeasurementRow[] | string | null;
  fit_code?: string | null;
  launched_at?: Date | string | null;
  pack_qty?: number | string | null;
  volume_ml?: number | string | null;
  warranty_days?: number | string | null;
  warranty_policy?: string | null;
  exchange_policy?: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface VariantRow {
  id: string;
  product_id: string;
  color_name: string;
  color_family?: string | null;
  color_hex: string;
  lookbook_main_url: string | null;
  rack_front_asset_id: string | null;
  rack_back_asset_id: string | null;
  studio_layer_asset_id: string | null;
  tryon_flat_preview_url: string | null;
  rack_front_url: string | null;
  rack_back_url: string | null;
  studio_layer_url: string | null;
  layer_spec_jsonb: Record<string, unknown> | string | null;
}

interface SkuRow {
  id: string;
  variant_id: string;
  sku_code: string;
  size_code: SizeCode;
  base_price_vnd: number;
  sale_price_vnd: number | null;
  cost_price_vnd: number;
  supplier_id: string | null;
  barcode?: string | null;
  weight_grams: number;
  in_stock: boolean;
  is_active?: boolean | null;
  is_returnable: boolean;
  color_family?: string | null;
  color_hex?: string | null;
}

interface HomepageCampaignRow {
  id: string;
  slug: string;
  eyebrow: string;
  hero_title: string;
  hero_subtitle: string;
  atelier_manifesto: string;
  cta_label: string;
  service_note: string;
  privacy_guarantee_minutes: number;
  hero_image_url: string | null;
  intro_jsonb: CampaignIntro | string | null;
  hero_jsonb: CampaignHero | string | null;
  atelier_steps_jsonb: AtelierStep[] | string | null;
  finale_jsonb: CampaignFinale | string | null;
  is_active: boolean;
  updated_at: Date | string;
}

const STOREFRONT_COPYRIGHT_VALID_SQL = `NOT (
  cp.id IS NOT NULL
  AND (
    cp.ngay_het_han < NOW()
    OR cp.status IN ('EXPIRED', 'REVOKED')
  )
)`;

function parseJsonField<T>(raw: T | string | null | undefined, fallback: T): T {
  if (raw === null || raw === undefined) {
    return fallback;
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }
  return raw;
}

function slugifyVietnamese(input: string): string {
  return slugifyVi(input).slice(0, 72);
}

function normalizeProductSizeOverrideRows(
  rawRows: unknown,
  isFootwearHint = false,
): SizeMeasurementRow[] | null {
  const parsed =
    typeof rawRows === 'string'
      ? parseJsonField<unknown>(rawRows, null)
      : rawRows;
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return null;
  }
  const toOptNum = (v: unknown): number | null => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? Math.round(n * 10) / 10 : null;
  };
  const clampNum = (v: unknown, min: number, max: number, fallback: number): number => {
    const n = toOptNum(v);
    if (n === null) return fallback;
    return Math.min(max, Math.max(min, n));
  };

  const bySize = new Map<string, SizeMeasurementRow>();
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const rawSize = typeof rec.sizeCode === 'string' ? rec.sizeCode.trim().toUpperCase() : '';
    if (!rawSize) continue;

    const chestOrBust = toOptNum(rec.chestCm ?? rec.bustCm);
    const bustVal = toOptNum(rec.bustCm ?? rec.chestCm);
    const lengthVal = toOptNum(rec.lengthCm);
    const footVal = isFootwearHint
      ? toOptNum(rec.footLengthCm ?? rec.lengthCm)
      : toOptNum(rec.footLengthCm);

    bySize.set(rawSize, {
      sizeCode: rawSize as SizeCode,
      heightMinCm: clampNum(rec.heightMinCm, 120, 230, 158),
      heightMaxCm: clampNum(rec.heightMaxCm, 120, 230, 178),
      weightMinKg: clampNum(rec.weightMinKg, 25, 200, 50),
      weightMaxKg: clampNum(rec.weightMaxKg, 25, 200, 72),
      chestCm: chestOrBust,
      bustCm: bustVal,
      waistCm: toOptNum(rec.waistCm),
      hipCm: toOptNum(rec.hipCm),
      shoulderCm: toOptNum(rec.shoulderCm),
      lengthCm: lengthVal,
      footLengthCm: footVal,
    });
  }
  const rows = [...bySize.values()];
  if (rows.length === 0) {
    return null;
  }
  return sortByNaturalSizeOrder(rows, (r) => r.sizeCode);
}

function resolveFallbackSizeChartForProduct(
  charts: readonly SizeChartViewDto[],
  pRow: ProductRow,
  allSkus: readonly SkuDto[],
): SizeChartViewDto | null {
  if (charts.length === 0) return null;
  const directCat = charts.find(
    (c) =>
      c.categoryId &&
      (c.categoryId === pRow.category_id ||
        (pRow.parent_category_id && c.categoryId === pRow.parent_category_id)),
  );
  if (directCat) return directCat;

  const byCode = new Map(charts.map((c) => [c.code.toUpperCase(), c]));
  const hay = `${pRow.category_slug} ${pRow.parent_category_slug ?? ''} ${pRow.slug} ${pRow.name}`
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  const sizeCodes = allSkus.map((s) => String(s.sizeCode).toUpperCase());

  if (/\b(dep|sandal)\b/.test(hay) || sizeCodes.some((s) => /^\d{2}-\d{2}$/.test(s))) {
    return byCode.get('CHART_MENS_SANDALS') ?? byCode.get('CHART_MENS_SHOES') ?? charts[0]!;
  }
  if (
    /\b(giay|shoe|sneaker|loafer|boot)\b/.test(hay) ||
    sizeCodes.some((s) => /^(38|39|40|41|42|43|44|45)$/.test(s))
  ) {
    return byCode.get('CHART_MENS_SHOES') ?? charts[0]!;
  }
  if (
    /\b(nuoc-hoa|perfume|phu-kien|that-lung|day-nit|vi|balo|tui|non|mu|tat|vo|boxer|quan-lot)\b/.test(
      hay,
    ) ||
    (sizeCodes.length > 0 &&
      sizeCodes.every((s) => s === 'FREESIZE' || s.endsWith('ML') || s.startsWith('COMBO_')))
  ) {
    return byCode.get('CHART_MENS_ACCESSORIES') ?? null;
  }
  if (/\b(quan|jean|denim|trouser|kaki|chino|short|jogger|cargo)\b/.test(hay)) {
    if (pRow.gender === Gender.WOMEN) {
      return byCode.get('CHART_BOTTOMS_SKIRTS') ?? charts[0]!;
    }
    const hasNumericWaist = sizeCodes.some((s) => /^(26|27|28|29|30|31|32|33|34|35|36)$/.test(s));
    return hasNumericWaist
      ? (byCode.get('CHART_MENS_BOTTOMS') ?? charts[0]!)
      : (byCode.get('CHART_MENS_ALPHA_BOTTOMS') ?? byCode.get('CHART_MENS_BOTTOMS') ?? charts[0]!);
  }
  if (pRow.gender === Gender.WOMEN) {
    return byCode.get('CHART_TOPS_BLAZER') ?? charts[0]!;
  }
  return byCode.get('CHART_MENS_TOPS') ?? charts[0]!;
}

function stripSensitiveProductFields(product: ProductSpuDto): ProductSpuDto {
  return {
    ...product,
    variants: product.variants.map((variant) => ({
      ...variant,
      skus: variant.skus.map((sku) => {
        const cleanSku: SkuDto = {
          id: sku.id,
          variantId: sku.variantId,
          skuCode: sku.skuCode,
          sizeCode: sku.sizeCode,
          basePriceVnd: sku.basePriceVnd,
          salePriceVnd: sku.salePriceVnd,
          weightGrams: sku.weightGrams,
          inStock: sku.inStock,
          isReturnable: sku.isReturnable,
          ...(sku.colorFamily !== undefined ? { colorFamily: sku.colorFamily } : {}),
          ...(sku.colorHex !== undefined ? { colorHex: sku.colorHex } : {}),
        };
        return cleanSku;
      }),
    })),
  };
}

export function resolveYaMeDisplayPrice(
  msrpVnd: number,
  salePriceVnd: number | null | undefined,
  launchedAt?: Date | string | null,
  nowMs = Date.now(),
): { displayPriceVnd: number; isNewLaunchTrial: boolean } {
  const launchMs = launchedAt ? Date.parse(String(launchedAt)) : Number.NaN;
  const isNewLaunchTrial = Number.isFinite(launchMs) && nowMs >= launchMs && nowMs - launchMs <= 7 * 86_400_000;
  const autoSaleVnd = Math.round((msrpVnd * (isNewLaunchTrial ? 0.8 : 0.95)) / 1000) * 1000;
  const displayPriceVnd = salePriceVnd && salePriceVnd > 0 && salePriceVnd < msrpVnd ? salePriceVnd : autoSaleVnd;
  return { displayPriceVnd, isNewLaunchTrial };
}

export interface ProductListFilters {
  q?: string;
  brandId?: string;
  brandSlug?: string;
  productLineId?: string;
  productLineSlug?: string;
  categoryId?: string;
  categorySlug?: string;
  subCategorySlug?: string;
  size?: string;
  inStockSize?: string;
  inStock?: boolean;
  color?: string;
  colorFamily?: string;
  occasion?: string;
  season?: string;
  gender?: string;
  fitType?: string;
  priceBucket?: string;
  saleMode?: string;
  isTryonEnabled?: boolean;
  minPriceVnd?: number;
  maxPriceVnd?: number;
  sort?: string;
  status?: ProductStatus;
  includeArchived?: boolean;
  page?: number;
  pageSize?: number;
  includeCostFields?: boolean;
}

export interface RackShowcaseFilters {
  brandSlug?: string;
  productLineSlug?: string;
  productLineId?: string;
}

export interface CatalogFacetBucket {
  value: string;
  slug: string;
  name: string;
  label: string;
  parentSlug?: string | null;
  hex?: string;
  count: number;
}

export interface CatalogFacetDistributionResult {
  categories: CatalogFacetBucket[];
  brands: CatalogFacetBucket[];
  productLines: CatalogFacetBucket[];
  colorFamilies: CatalogFacetBucket[];
  occasions: CatalogFacetBucket[];
  seasons: CatalogFacetBucket[];
  priceRange: {
    minVnd: number;
    maxVnd: number;
  };
}

export interface ProductListResult {
  items: ProductSpuDto[];
  total: number;
  page: number;
  pageSize: number;
  limit: number;
  totalPages: number;
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
  facetDistribution: CatalogFacetDistributionResult;
  usedMeilisearch: boolean;
  processingTimeMs: number;
}

export interface CategoryViewDto extends CategoryDto {
  productCount?: number;
}

export interface CreateCategoryInput {
  parentId?: string | null;
  slug?: string;
  name: string;
  description?: string | null;
  sortOrder?: number;
  isActive?: boolean;
  seoTitle?: string | null;
  seoDescription?: string | null;
  ogImageUrl?: string | null;
}

export type UpdateCategoryInput = Partial<CreateCategoryInput>;

export interface AddProductVariantInput {
  variantId?: string | null;
  sku?: string;
  skuCode?: string;
  size?: SizeCode;
  sizeCode?: SizeCode;
  colorName: string;
  colorFamily?: string | null;
  colorHex?: string;
  priceVnd?: number;
  basePriceVnd?: number;
  salePriceVnd?: number | null;
  costPriceVnd?: number;
  barcode?: string | null;
  weightGrams?: number;
  isActive?: boolean;
  inStock?: boolean;
  isReturnable?: boolean;
  supplierId?: string | null;
  lookbookMainUrl?: string | null;
  tryonFlatPreviewUrl?: string | null;
  rackFrontUrl?: string | null;
  rackBackUrl?: string | null;
  skus?: Array<{
    sku?: string;
    skuCode?: string;
    size?: SizeCode;
    sizeCode?: SizeCode;
    priceVnd?: number;
    basePriceVnd?: number;
    salePriceVnd?: number | null;
    costPriceVnd?: number;
    barcode?: string | null;
    weightGrams?: number;
    isActive?: boolean;
    inStock?: boolean;
    isReturnable?: boolean;
    supplierId?: string | null;
  }>;
}

export interface AttachProductMediaInput {
  assetId?: string | null;
  variantId?: string | null;
  url?: string | null;
  mediaUrl?: string | null;
  publicUrl?: string | null;
  slot?: string;
  role?: string;
  mediaType?: string;
  assetType?: string;
  objectKey?: string | null;
  spatialMetadata?: Record<string, unknown> | null;
  sortOrder?: number;
  setAsPrimary?: boolean;
}

export interface CreateAdminProductInput {
  categoryId?: string;
  categorySlug?: string;
  slug?: string;
  name: string;
  subtitle?: string | null;
  brandName?: string;
  brandId?: string | null;
  productLineId?: string | null;
  description: string;
  fabricComposition: string;
  fitCode?: string | null;
  fitType?: FitType;
  stretchLevel?: StretchLevel;
  fabricWeight?: number | string;
  gender?: Gender;
  isTryonEnabled?: boolean;
  allowTryon?: boolean;
  tryonGarmentCategory?: TryOnGarmentCategory;
  tryonFlatAssetUrl?: string | null;
  lookbookMainUrl?: string | null;
  rackFrontUrl?: string | null;
  rackBackUrl?: string | null;
  model3dUrl?: string | null;
  tryonFlatAspectRatio?: string | null;
  licenseId?: string | null;
  licenseExpiresAt?: string | null;
  ngayHetHan?: string | null;
  fitCalibrationNote?: string | null;
  status?: ProductStatus;
  sizeChartId?: string | null;
  basePriceVnd?: number;
  salePriceVnd?: number | null;
  costPriceVnd?: number;
  packQty?: number | null;
  volumeMl?: number | null;
  warrantyPolicy?: string | null;
  warrantyDays?: number | null;
  exchangePolicy?: string | null;
  occasionSlugs?: string[];
  seasonSlugs?: string[];
  seoTitle?: string | null;
  seoDescription?: string | null;
  ogImageUrl?: string | null;
  outfitSlot?: OutfitSlot | null;
  genderAffinity?: GenderAffinity | null;
  fabricCloseupUrl?: string | null;
  fabricCompositionVi?: string | null;
  accessoryCutoutUrl?: string | null;
  physicalWidthCm?: number | null;
  sizeMeasurementsOverride?: SizeMeasurementRow[] | null;
  variants?: Array<{
    colorName: string;
    colorFamily?: string | null;
    colorHex: string;
    lookbookMainUrl?: string | null;
    tryonFlatPreviewUrl?: string | null;
    rackFrontUrl?: string | null;
    rackBackUrl?: string | null;
    skus?: Array<{
      skuCode?: string;
      sizeCode: SizeCode;
      basePriceVnd: number;
      salePriceVnd?: number | null;
      costPriceVnd?: number;
      supplierId?: string | null;
      weightGrams?: number;
      inStock?: boolean;
      isReturnable?: boolean;
    }>;
  }>;
}

export interface UpdateAdminProductInput {
  categoryId?: string;
  categorySlug?: string;
  name?: string;
  subtitle?: string | null;
  brandName?: string;
  brandId?: string | null;
  productLineId?: string | null;
  description?: string;
  fabricComposition?: string;
  fitCode?: string | null;
  fitType?: FitType;
  stretchLevel?: StretchLevel;
  fabricWeight?: number | string;
  gender?: Gender;
  isTryonEnabled?: boolean;
  allowTryon?: boolean;
  tryonGarmentCategory?: TryOnGarmentCategory;
  tryonFlatAssetUrl?: string | null;
  model3dUrl?: string | null;
  tryonFlatAspectRatio?: string | null;
  licenseId?: string | null;
  licenseExpiresAt?: string | null;
  ngayHetHan?: string | null;
  fitCalibrationNote?: string | null;
  status?: ProductStatus;
  isActive?: boolean;
  sizeChartId?: string | null;
  basePriceVnd?: number;
  salePriceVnd?: number | null;
  costPriceVnd?: number;
  packQty?: number | null;
  volumeMl?: number | null;
  warrantyPolicy?: string | null;
  warrantyDays?: number | null;
  exchangePolicy?: string | null;
  occasionSlugs?: string[];
  seasonSlugs?: string[];
  seoTitle?: string | null;
  seoDescription?: string | null;
  ogImageUrl?: string | null;
  outfitSlot?: OutfitSlot | null;
  genderAffinity?: GenderAffinity | null;
  fabricCloseupUrl?: string | null;
  fabricCompositionVi?: string | null;
  accessoryCutoutUrl?: string | null;
  physicalWidthCm?: number | null;
  sizeMeasurementsOverride?: SizeMeasurementRow[] | null;
  variantId?: string | null;
  lookbookMainUrl?: string | null;
  rackFrontAssetId?: string | null;
  rackFrontUrl?: string | null;
  rackBackAssetId?: string | null;
  rackBackUrl?: string | null;
  mediaAttach?: AttachProductMediaInput | null;
}

export interface UpdateAdminSkuInput {
  basePriceVnd?: number;
  salePriceVnd?: number | null;
  costPriceVnd?: number;
  inStock?: boolean;
  isActive?: boolean;
  status?: 'ACTIVE' | 'INACTIVE';
  weightGrams?: number;
  isReturnable?: boolean;
}

export interface MediaProcessedHookInput {
  assetId: string;
  productId?: string;
  variantId?: string;
  assetType?: 'RACK_CUTOUT_2_3' | 'TRYON_FLAT_3_4' | 'LOOKBOOK' | 'STUDIO_LAYER';
  publicUrl?: string;
  flatAssetUrl?: string;
  rackFrontUrl?: string;
  rackBackUrl?: string;
  studioLayerUrl?: string;
  spatialMetadata?: Record<string, unknown>;
}

export interface StockReplenishedItemInput {
  skuId?: string;
  skuCode?: string;
  productId?: string;
  availableQty?: number;
}

export interface StockReplenishedInput {
  skuIds?: string[];
  productIds?: string[];
  items?: StockReplenishedItemInput[];
}

interface ProductMediaRow {
  id: string;
  product_id: string;
  variant_id: string | null;
  media_type: string;
  url: string;
  object_key: string | null;
  source_session_id: string | null;
  sort_order: number;
  created_at: Date | string;
}

const PUBLISHED_SNAPSHOT_TTL_MS = 30_000;

@Injectable()
export class CatalogService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = createLogger(`${SERVICE_NAME}:catalog`);
  private readonly redisClient: AtelierRedisClient;
  private lastSeedSummary: SeedSummary | null = null;
  private seedAssetsRegistered = false;
  private isDestroyed = false;
  private publishedSnapshot: StorefrontPublishedSnapshot | null = null;

  constructor(
    @Inject(CATALOG_CONFIG_TOKEN)
    private readonly config: CatalogLookbookConfig,
    private readonly dbService: CatalogDbService,
    private readonly meili: MeilisearchService,
  ) {
    this.redisClient = createRedisClient({ url: this.config.infra.redisUrl });
  }

  async onModuleInit(): Promise<void> {
    const db = await this.dbService.getClient();
    const [published, occRes, seasonRes] = await Promise.all([
      this.loadProductsByWhere(
        `p.status = $1 AND ${STOREFRONT_COPYRIGHT_VALID_SQL}`,
        [ProductStatus.PUBLISHED],
        false,
      ),
      db.query<{ slug: string; title: string }>('SELECT slug, title FROM occasion_lookbooks'),
      db.query<{ slug: string; title: string }>('SELECT slug, title FROM seasonal_collections'),
    ]);
    this.setPublishedStorefrontSnapshot(published, occRes.rows, seasonRes.rows);

    this.logger.info(
      {
        publishedProducts: published.length,
        occasions: occRes.rows.length,
        seasons: seasonRes.rows.length,
        meilisearchSyncScheduled: published.length > 0,
      },
      'Catalog service initialized cleanly (zero auto-seed)',
    );

    if (published.length > 0) {
      void this.syncExistingProductsToMeilisearchOnStartup(published);
    } else {
      void this.ensureMeilisearchReadyOnStartup();
    }
  }

  private async ensureMeilisearchReadyOnStartup(): Promise<void> {
    if (this.isDestroyed || typeof this.meili.ensureIndexConfigured !== 'function') {
      return;
    }
    try {
      await this.meili.ensureIndexConfigured();
    } catch (err: unknown) {
      if (!this.isDestroyed) {
        this.logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'Background Meilisearch index configuration skipped (offline)',
        );
      }
    }
  }

  private async syncExistingProductsToMeilisearchOnStartup(
    published: readonly ProductSpuDto[],
  ): Promise<void> {
    if (this.isDestroyed || published.length === 0) {
      return;
    }
    try {
      const synced = await this.meili.syncProducts(published);
      if (!this.isDestroyed) {
        this.logger.info(
          {
            publishedProducts: published.length,
            meilisearchSynced: synced,
          },
          synced
            ? 'Background Meilisearch startup sync completed for existing DB products'
            : 'Meilisearch unavailable at startup; skipped background product index sync',
        );
      }
    } catch (err: unknown) {
      if (!this.isDestroyed) {
        this.logger.warn(
          {
            publishedProducts: published.length,
            err: err instanceof Error ? err.message : String(err),
          },
          'Background Meilisearch startup sync failed (ignored gracefully)',
        );
      }
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.isDestroyed = true;
    await this.redisClient.quit();
  }

  public getLastSeedSummary(): SeedSummary | null {
    return this.lastSeedSummary;
  }

  private async fetchJsonWithTimeout<T>(
    url: string,
    options: {
      method?: string;
      body?: unknown;
      timeoutMs?: number;
      headers?: Record<string, string>;
    } = {},
  ): Promise<T | null> {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      options.timeoutMs ?? 1500,
    );
    try {
      const baseHeaders: Record<string, string> =
        options.body !== undefined
          ? { 'Content-Type': 'application/json', Accept: 'application/json' }
          : { Accept: 'application/json' };
      const res = await fetch(url, {
        method: options.method ?? 'GET',
        headers: {
          ...baseHeaders,
          ...(options.headers ?? {}),
        },
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
      });
      if (!res.ok) {
        return null;
      }
      return (await res.json()) as T;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  public async registerSeedAssetsWithMediaPipeline(): Promise<boolean> {
    if (process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN,
        message: 'Seed asset registration is disabled outside test environments.',
      });
    }
    if (this.seedAssetsRegistered) {
      return true;
    }
    const assets = buildSeedMediaRegistrationAssets(this.config);
    const res = await this.fetchJsonWithTimeout<{ success?: boolean }>(
      `${this.config.infra.mediaServiceUrl}/v1/media/internal/register-seed-assets`,
      {
        method: 'POST',
        headers: {
          'x-internal-secret': this.config.infra.internalServiceSecret,
        },
        body: { assets },
        timeoutMs: 2000,
      },
    );
    if (res && res.success !== false) {
      this.seedAssetsRegistered = true;
      this.logger.info(
        { count: assets.length },
        'Registered seeded 2:3 rack cutout assets with media-pipeline',
      );
      return true;
    }
    return false;
  }

  private async fetchMediaSpatialMap(): Promise<
    Record<string, { hangerAnchorX: number; hangerAnchorY: number }>
  > {
    const res = await this.fetchJsonWithTimeout<{
      data?: Record<string, { hangerAnchorX?: number; hangerAnchorY?: number }>;
    }>(`${this.config.infra.mediaServiceUrl}/v1/media/internal/spatial-map`, {
      headers: {
        'x-internal-secret': this.config.infra.internalServiceSecret,
      },
      timeoutMs: 1200,
    });
    const raw = res?.data;
    if (!raw || typeof raw !== 'object') {
      return {};
    }
    const out: Record<string, { hangerAnchorX: number; hangerAnchorY: number }> =
      {};
    for (const [assetId, meta] of Object.entries(raw)) {
      if (meta && typeof meta === 'object') {
        const x = Number(meta.hangerAnchorX);
        const y = Number(meta.hangerAnchorY);
        if (Number.isFinite(x) && Number.isFinite(y)) {
          out[assetId] = { hangerAnchorX: x, hangerAnchorY: y };
        }
      }
    }
    return out;
  }

  private async fetchLiveFitStatsForProduct(
    productId: string,
  ): Promise<ProductFitStatsDto | null> {
    const res = await this.fetchJsonWithTimeout<{
      data?: { fitStats?: ProductFitStatsDto };
    }>(
      `${this.config.infra.notifyReviewServiceUrl}/v1/reviews/products/${encodeURIComponent(productId)}`,
      { timeoutMs: 1500 },
    );
    const stats = res?.data?.fitStats;
    if (stats && typeof stats.totalReviews === 'number') {
      const db = await this.dbService.getClient();
      await db
        .query('UPDATE products SET fit_stats_jsonb = $2::jsonb WHERE id = $1', [
          productId,
          JSON.stringify(stats),
        ])
        .catch(() => undefined);
      return stats;
    }
    return null;
  }

  private async fetchLiveFitStatsBatch(
    productIds: readonly string[],
  ): Promise<Record<string, ProductFitStatsDto>> {
    if (productIds.length === 0) {
      return {};
    }
    const qs = encodeURIComponent(productIds.join(','));
    const res = await this.fetchJsonWithTimeout<{
      data?: Record<string, ProductFitStatsDto>;
    }>(
      `${this.config.infra.notifyReviewServiceUrl}/v1/reviews/stats/batch?productIds=${qs}`,
      { timeoutMs: 1500 },
    );
    if (res?.data && typeof res.data === 'object') {
      return res.data;
    }
    return {};
  }

  private async loadStoredFitStatsMap(
    productIds: readonly string[],
  ): Promise<Map<string, ProductFitStatsDto>> {
    const map = new Map<string, ProductFitStatsDto>();
    if (productIds.length === 0) {
      return map;
    }
    const db = await this.dbService.getClient();
    const res = await db.query<{
      id: string;
      fit_stats_jsonb: ProductFitStatsDto | string | null;
    }>('SELECT id, fit_stats_jsonb FROM products WHERE id = ANY($1::uuid[])', [
      productIds,
    ]);
    for (const row of res.rows) {
      const parsed = parseJsonField<ProductFitStatsDto | null>(
        row.fit_stats_jsonb,
        null,
      );
      if (parsed) {
        map.set(row.id, parsed);
      }
    }
    return map;
  }

  public async ensureStage8CatalogBackfill(): Promise<{
    variantsBackfilled: number;
    skusBackfilled: number;
    hotspotsSeeded: number;
  }> {
    const db = await this.dbService.getClient();
    const variantRows = await db.query<{
      id: string;
      color_name: string;
      color_family: string | null;
      color_hex: string;
    }>(
      `SELECT id, color_name, color_family, color_hex
       FROM product_variants
       WHERE color_family IS NULL OR BTRIM(color_family) = ''`,
    );

    const variantsBackfilled = variantRows.rows.length;
    if (variantsBackfilled > 0) {
      await db.query(
        `UPDATE product_variants pv
         SET color_family = u.color_family
         FROM unnest($1::uuid[], $2::text[]) AS u(id, color_family)
         WHERE pv.id = u.id`,
        [
          variantRows.rows.map((r) => r.id),
          variantRows.rows.map((r) => normalizeColorFamily(r.color_name).label),
        ],
      );
    }

    const skuUpdateRes = await db.query<{ id: string }>(
      `UPDATE skus s
       SET color_family = COALESCE(NULLIF(BTRIM(s.color_family), ''), v.color_family),
           color_hex = COALESCE(NULLIF(BTRIM(s.color_hex), ''), v.color_hex)
       FROM product_variants v
       WHERE s.variant_id = v.id
         AND (
           s.color_family IS NULL OR BTRIM(s.color_family) = ''
           OR s.color_hex IS NULL OR BTRIM(s.color_hex) = ''
         )
       RETURNING s.id`,
    );
    const skusBackfilled = skuUpdateRes.rows.length;

    const isTestEnv = process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);
    if (isTestEnv) {
      await ensureBrandsAndProductLinesSeeded(db).catch((err: unknown) => {
        this.logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'ensureBrandsAndProductLinesSeeded skipped during backfill',
        );
      });
    }

    this.publishedSnapshot = null;
    return { variantsBackfilled, skusBackfilled, hotspotsSeeded: 0 };
  }

  public async seedAndSync(force = false): Promise<SeedSummary> {
    const db = await this.dbService.getClient();
    const summary = await runCatalogSeed(db, this.config, { force });
    this.lastSeedSummary = summary;

    await this.ensureStage8CatalogBackfill();

    const [published, occRes, seasonRes] = await Promise.all([
      this.loadProductsByWhere(
        `p.status = $1 AND ${STOREFRONT_COPYRIGHT_VALID_SQL}`,
        [ProductStatus.PUBLISHED],
        false,
      ),
      db.query<{ slug: string; title: string }>('SELECT slug, title FROM occasion_lookbooks'),
      db.query<{ slug: string; title: string }>('SELECT slug, title FROM seasonal_collections'),
    ]);
    this.setPublishedStorefrontSnapshot(published, occRes.rows, seasonRes.rows);
    const synced = await this.meili.syncProducts(published);

    this.logger.info(
      {
        ...summary,
        meilisearchSynced: synced,
        syncedProducts: published.length,
      },
      'Catalog seed and Meilisearch sync completed',
    );
    return summary;
  }

  public async listCategories(filters?: {
    includeInactive?: boolean;
    parentId?: string;
  }): Promise<CategoryViewDto[]> {
    const db = await this.dbService.getClient();
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filters?.includeInactive === false) {
      conditions.push('c.is_active = TRUE');
    }
    if (filters?.parentId && isValidUuid(filters.parentId)) {
      params.push(filters.parentId);
      conditions.push(`c.parent_id = $${params.length}`);
    }

    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const res = await db.query<CategoryRow>(
      `SELECT c.id, c.parent_id, pc.slug AS parent_slug, c.slug, c.name, c.description,
              c.seo_title, c.seo_description, c.og_image_url,
              c.sort_order, c.is_active,
              (SELECT COUNT(*)::int
               FROM products p
               JOIN categories cc ON cc.id = p.category_id
               WHERE (
                 p.category_id = c.id
                 OR cc.parent_id = c.id
                 OR (c.slug = 'phu-kien' AND (cc.slug IN ('giay-dep', 'nuoc-hoa') OR cc.parent_id IN (SELECT id FROM categories WHERE slug IN ('giay-dep', 'nuoc-hoa'))))
               )
               AND p.status = 'PUBLISHED'
               AND COALESCE(p.is_active, TRUE) = TRUE) AS product_count
       FROM categories c
       LEFT JOIN categories pc ON pc.id = c.parent_id
       ${whereClause}
       ORDER BY c.sort_order ASC, c.name ASC`,
      params,
    );
    return res.rows.map((row) => ({
      id: row.id,
      parentId: row.parent_id,
      parentSlug: row.parent_slug ?? null,
      slug: row.slug,
      name: row.name,
      description: row.description,
      seoTitle: row.seo_title ?? null,
      seoDescription: row.seo_description ?? null,
      ogImageUrl: row.og_image_url ?? null,
      sortOrder: Number(row.sort_order),
      isActive: Boolean(row.is_active),
      productCount: Number(row.product_count ?? 0),
    }));
  }

  public async createCategory(
    input: CreateCategoryInput,
  ): Promise<CategoryViewDto> {
    const db = await this.dbService.getClient();
    const slug = (input.slug?.trim() || slugifyVietnamese(input.name)).toLowerCase();
    if (!slug) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Category slug could not be derived from name',
      });
    }

    const dupRes = await db.query<{ id: string }>(
      'SELECT id FROM categories WHERE LOWER(slug) = LOWER($1)',
      [slug],
    );
    if (dupRes.rows.length > 0) {
      throw new ConflictException({
        code: ErrorCode.CONFLICT,
        message: `Category slug "${slug}" already exists`,
      });
    }

    let parentId: string | null = input.parentId?.trim() || null;
    if (parentId) {
      if (!isValidUuid(parentId)) {
        const parentBySlug = await db.query<{ id: string }>(
          'SELECT id FROM categories WHERE slug = $1',
          [parentId],
        );
        parentId = parentBySlug.rows[0]?.id ?? null;
      }
      if (!parentId) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: `Parent category "${input.parentId}" not found`,
        });
      }
      const parentCheck = await db.query<{ id: string }>(
        'SELECT id FROM categories WHERE id = $1',
        [parentId],
      );
      if (parentCheck.rows.length === 0) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: `Parent category "${parentId}" not found`,
        });
      }
    }

    const id = randomUUID();
    const inserted = await db.query<CategoryRow>(
      `INSERT INTO categories (
         id, parent_id, slug, name, description,
         seo_title, seo_description, og_image_url,
         sort_order, is_active
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING id, parent_id, slug, name, description,
                 seo_title, seo_description, og_image_url,
                 sort_order, is_active`,
      [
        id,
        parentId,
        slug,
        input.name.trim(),
        input.description ?? null,
        input.seoTitle ?? null,
        input.seoDescription ?? null,
        input.ogImageUrl ?? null,
        Number(input.sortOrder ?? 0),
        input.isActive ?? true,
      ],
    );

    await this.invalidateStorefrontCaches();
    const row = inserted.rows[0];
    return {
      id: row.id,
      parentId: row.parent_id,
      slug: row.slug,
      name: row.name,
      description: row.description,
      seoTitle: row.seo_title ?? null,
      seoDescription: row.seo_description ?? null,
      ogImageUrl: row.og_image_url ?? null,
      sortOrder: Number(row.sort_order),
      isActive: Boolean(row.is_active),
      productCount: 0,
    };
  }

  public async updateCategory(
    idOrSlug: string,
    input: UpdateCategoryInput,
  ): Promise<CategoryViewDto> {
    const db = await this.dbService.getClient();
    const isUuid = isValidUuid(idOrSlug);
    const existingRes = await db.query<CategoryRow>(
      `SELECT id, parent_id, slug, name, description,
              seo_title, seo_description, og_image_url,
              sort_order, is_active
       FROM categories
       WHERE ${isUuid ? 'id = $1' : 'slug = $1'}`,
      [idOrSlug],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Category "${idOrSlug}" not found`,
      });
    }

    let nextSlug = existing.slug;
    if (input.slug !== undefined && input.slug.trim()) {
      nextSlug = input.slug.trim().toLowerCase();
      if (nextSlug !== existing.slug.toLowerCase()) {
        const dup = await db.query<{ id: string }>(
          'SELECT id FROM categories WHERE LOWER(slug) = LOWER($1) AND id <> $2',
          [nextSlug, existing.id],
        );
        if (dup.rows.length > 0) {
          throw new ConflictException({
            code: ErrorCode.CONFLICT,
            message: `Category slug "${nextSlug}" already exists`,
          });
        }
      }
    }

    let nextParentId: string | null = existing.parent_id;
    if (input.parentId !== undefined) {
      const candidate = input.parentId ? input.parentId.trim() : null;
      if (candidate === null || candidate === '') {
        nextParentId = null;
      } else {
        if (candidate === existing.id) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: 'Category cannot be its own parent',
          });
        }
        const parentCheck = await db.query<{ id: string }>(
          `SELECT id FROM categories WHERE ${isValidUuid(candidate) ? 'id = $1' : 'slug = $1'}`,
          [candidate],
        );
        if (parentCheck.rows.length === 0) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: `Parent category "${candidate}" not found`,
          });
        }
        if (parentCheck.rows[0].id === existing.id) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: 'Category cannot be its own parent',
          });
        }
        nextParentId = parentCheck.rows[0].id;
      }
    }

    const updatedRes = await db.query<CategoryRow>(
      `UPDATE categories SET
         parent_id = $2,
         slug = $3,
         name = $4,
         description = $5,
         seo_title = $6,
         seo_description = $7,
         og_image_url = $8,
         sort_order = $9,
         is_active = $10
       WHERE id = $1
       RETURNING id, parent_id, slug, name, description,
                 seo_title, seo_description, og_image_url,
                 sort_order, is_active`,
      [
        existing.id,
        nextParentId,
        nextSlug,
        input.name !== undefined ? input.name.trim() : existing.name,
        input.description !== undefined ? input.description : existing.description,
        input.seoTitle !== undefined ? input.seoTitle : (existing.seo_title ?? null),
        input.seoDescription !== undefined
          ? input.seoDescription
          : (existing.seo_description ?? null),
        input.ogImageUrl !== undefined ? input.ogImageUrl : (existing.og_image_url ?? null),
        input.sortOrder !== undefined
          ? Number(input.sortOrder)
          : Number(existing.sort_order),
        input.isActive !== undefined ? Boolean(input.isActive) : Boolean(existing.is_active),
      ],
    );

    const countRes = await db.query<{ cnt: number | string }>(
      `SELECT COUNT(*)::int AS cnt FROM products WHERE category_id = $1 AND status <> 'ARCHIVED'`,
      [existing.id],
    );
    await this.invalidateStorefrontCaches();
    const row = updatedRes.rows[0];
    return {
      id: row.id,
      parentId: row.parent_id,
      slug: row.slug,
      name: row.name,
      description: row.description,
      seoTitle: row.seo_title ?? null,
      seoDescription: row.seo_description ?? null,
      ogImageUrl: row.og_image_url ?? null,
      sortOrder: Number(row.sort_order),
      isActive: Boolean(row.is_active),
      productCount: Number(countRes.rows[0]?.cnt ?? 0),
    };
  }

  public async deleteCategory(idOrSlug: string): Promise<{
    deleted: boolean;
    archived: boolean;
    id: string;
    slug: string;
    productCount: number;
    message?: string;
  }> {
    const db = await this.dbService.getClient();
    const isUuid = isValidUuid(idOrSlug);
    const existingRes = await db.query<CategoryRow>(
      `SELECT id, slug FROM categories WHERE ${isUuid ? 'id = $1' : 'slug = $1'}`,
      [idOrSlug],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Category "${idOrSlug}" not found`,
      });
    }

    const refRes = await db.query<{ cnt: number | string }>(
      'SELECT COUNT(*)::int AS cnt FROM products WHERE category_id = $1',
      [existing.id],
    );
    const productCount = Number(refRes.rows[0]?.cnt ?? 0);

    if (productCount > 0) {
      await db.query(
        'UPDATE categories SET is_active = FALSE WHERE id = $1',
        [existing.id],
      );
      await this.invalidateStorefrontCaches();
      return {
        deleted: false,
        archived: true,
        id: existing.id,
        slug: existing.slug,
        productCount,
        message: `Danh mục đang có ${productCount} sản phẩm liên kết nên đã được chuyển sang trạng thái tạm ẩn (soft-archive).`,
      };
    }

    await db.query('DELETE FROM categories WHERE id = $1', [existing.id]);
    await this.invalidateStorefrontCaches();
    return {
      deleted: true,
      archived: false,
      id: existing.id,
      slug: existing.slug,
      productCount: 0,
    };
  }

  public async listSizeCharts(filters?: {
    categoryId?: string;
    garmentType?: string;
    gender?: string;
  }): Promise<SizeChartViewDto[]> {
    const db = await this.dbService.getClient();
    return listSizeChartsFromDb(db, filters);
  }

  public async createSizeChart(
    input: CreateSizeChartInput,
  ): Promise<SizeChartViewDto> {
    const db = await this.dbService.getClient();
    const created = await createSizeChartInDb(db, input);
    await this.invalidateStorefrontCaches();
    return created;
  }

  public async updateSizeChart(
    idOrCode: string,
    input: UpdateSizeChartInput,
  ): Promise<SizeChartViewDto> {
    const db = await this.dbService.getClient();
    const updated = await updateSizeChartInDb(db, idOrCode, input);
    await this.invalidateStorefrontCaches();
    return updated;
  }

  public async deleteSizeChart(
    idOrCode: string,
  ): Promise<{ deleted: true; id: string; code: string }> {
    const db = await this.dbService.getClient();
    const deleted = await deleteSizeChartInDb(db, idOrCode);
    await this.invalidateStorefrontCaches();
    return deleted;
  }

  private async loadSizeChartMap(): Promise<Map<string, SizeChartDto>> {
    const charts = await this.listSizeCharts();
    const map = new Map<string, SizeChartDto>();
    for (const c of charts) {
      map.set(c.id, c);
    }
    return map;
  }

  private async hydrateProducts(
    productRows: ProductRow[],
    includeCostFields: boolean,
  ): Promise<ProductSpuDto[]> {
    if (productRows.length === 0) {
      return [];
    }

    const db = await this.dbService.getClient();
    const productIds = productRows.map((p) => p.id);
    const sizeChartList = await this.listSizeCharts();
    const sizeChartMap = new Map<string, SizeChartViewDto>();
    for (const c of sizeChartList) {
      sizeChartMap.set(c.id, c);
    }

    const variantRes = await db.query<VariantRow>(
      `SELECT id, product_id, color_name, color_family, color_hex, lookbook_main_url,
              rack_front_asset_id, rack_back_asset_id, studio_layer_asset_id,
              tryon_flat_preview_url, rack_front_url, rack_back_url, studio_layer_url,
              layer_spec_jsonb
       FROM product_variants
       WHERE product_id = ANY($1::uuid[])
       ORDER BY
         CASE
           WHEN COALESCE(lookbook_main_url, '') ~ '-v[0-9]+-lookbook' THEN 1
           ELSE 0
         END ASC,
         COALESCE(lookbook_main_url, '') ASC,
         id ASC`,
      [productIds],
    );

    const variantMetaById = new Map<string, { colorFamily: string; colorHex: string }>();
    for (const vRow of variantRes.rows) {
      const normalized = normalizeColorFamily(vRow.color_family || vRow.color_name);
      variantMetaById.set(vRow.id, {
        colorFamily: vRow.color_family?.trim() || normalized.label,
        colorHex: vRow.color_hex,
      });
    }

    const variantIds = variantRes.rows.map((v) => v.id);
    const skuRes =
      variantIds.length > 0
        ? await db.query<SkuRow>(
            `SELECT id, variant_id, sku_code, size_code, base_price_vnd, sale_price_vnd,
                    cost_price_vnd, supplier_id, barcode, weight_grams, in_stock, is_active, is_returnable,
                    color_family, color_hex
             FROM skus
             WHERE variant_id = ANY($1::uuid[])
             ORDER BY sku_code ASC`,
            [variantIds],
          )
        : { rows: [] as SkuRow[] };

    const launchedAtByProductId = new Map<string, Date | string | null>();
    for (const pRow of productRows) {
      launchedAtByProductId.set(pRow.id, pRow.launched_at ?? null);
    }
    const productByVariantId = new Map<string, string>();
    for (const vRow of variantRes.rows) {
      productByVariantId.set(vRow.id, vRow.product_id);
    }

    const skusByVariant = new Map<string, SkuDto[]>();
    for (const skuRow of skuRes.rows) {
      const vMeta = variantMetaById.get(skuRow.variant_id);
      const prodIdForSku = productByVariantId.get(skuRow.variant_id);
      const prodLaunch = prodIdForSku ? launchedAtByProductId.get(prodIdForSku) : null;
      const baseMsrp = Number(skuRow.base_price_vnd);
      const rawSale =
        skuRow.sale_price_vnd !== null && skuRow.sale_price_vnd !== undefined
          ? Number(skuRow.sale_price_vnd)
          : null;
      const effectiveSale =
        rawSale !== null
          ? rawSale
          : prodLaunch
            ? resolveYaMeDisplayPrice(baseMsrp, null, prodLaunch).displayPriceVnd
            : baseMsrp;
      const dto: SkuDto & { barcode?: string | null; isActive?: boolean } = {
        id: skuRow.id,
        variantId: skuRow.variant_id,
        skuCode: skuRow.sku_code,
        sizeCode: skuRow.size_code,
        basePriceVnd: Number(skuRow.base_price_vnd),
        salePriceVnd: effectiveSale,
        weightGrams: Number(skuRow.weight_grams),
        inStock: Boolean(skuRow.in_stock),
        isReturnable: Boolean(skuRow.is_returnable),
        colorFamily: skuRow.color_family?.trim() || vMeta?.colorFamily || null,
        colorHex: skuRow.color_hex?.trim() || vMeta?.colorHex || null,
        ...(skuRow.barcode !== undefined ? { barcode: skuRow.barcode } : {}),
        isActive: skuRow.is_active !== false,
      };
      if (includeCostFields) {
        dto.costPriceVnd = Number(skuRow.cost_price_vnd);
        dto.supplierId = skuRow.supplier_id;
      }
      const list = skusByVariant.get(skuRow.variant_id) ?? [];
      list.push(dto);
      skusByVariant.set(skuRow.variant_id, list);
    }

    const variantsByProduct = new Map<string, ProductVariantDto[]>();
    for (const vRow of variantRes.rows) {
      const vMeta = variantMetaById.get(vRow.id);
      const dto: ProductVariantDto = {
        id: vRow.id,
        productId: vRow.product_id,
        colorName: vRow.color_name,
        colorFamily: vMeta?.colorFamily ?? normalizeColorFamily(vRow.color_name).label,
        colorHex: vRow.color_hex,
        lookbookMainUrl: vRow.lookbook_main_url,
        rackFrontAssetId: vRow.rack_front_asset_id,
        rackBackAssetId: vRow.rack_back_asset_id,
        studioLayerAssetId: vRow.studio_layer_asset_id,
        tryonFlatPreviewUrl: vRow.tryon_flat_preview_url,
        rackFrontUrl: vRow.rack_front_url,
        rackBackUrl: vRow.rack_back_url,
        studioLayerUrl: vRow.studio_layer_url,
        layerSpecJsonb: parseJsonField<Record<string, unknown> | null>(
          vRow.layer_spec_jsonb,
          null,
        ),
        skus: sortByNaturalSizeOrder(skusByVariant.get(vRow.id) ?? [], (s) => s.sizeCode),
      };
      const list = variantsByProduct.get(vRow.product_id) ?? [];
      list.push(dto);
      variantsByProduct.set(vRow.product_id, list);
    }

    const mediaRes = await db.query<ProductMediaRow>(
      `SELECT id, product_id, variant_id, media_type, url, object_key,
              source_session_id, sort_order, created_at
       FROM product_media
       WHERE product_id = ANY($1::uuid[])
       ORDER BY sort_order ASC, created_at DESC`,
      [productIds],
    );
    const mediaByProduct = new Map<
      string,
      Array<{
        id: string;
        variantId: string | null;
        mediaType: string;
        url: string;
        objectKey: string | null;
        sourceSessionId: string | null;
        sortOrder: number;
        createdAt: string;
      }>
    >();
    for (const mRow of mediaRes.rows) {
      const list = mediaByProduct.get(mRow.product_id) ?? [];
      list.push({
        id: mRow.id,
        variantId: mRow.variant_id,
        mediaType: mRow.media_type,
        url: mRow.url,
        objectKey: mRow.object_key,
        sourceSessionId: mRow.source_session_id,
        sortOrder: Number(mRow.sort_order),
        createdAt: toIso(mRow.created_at),
      });
      mediaByProduct.set(mRow.product_id, list);
    }

    return productRows.map((pRow) => {
      const variants = variantsByProduct.get(pRow.id) ?? [];
      const firstVariant = variants[0];
      const fitStats = parseJsonField<ProductFitStatsDto | null>(pRow.fit_stats_jsonb, null);
      const allSkus = variants.flatMap((v) => v.skus);
      const maxMsrp = allSkus.reduce((m, s) => Math.max(m, s.basePriceVnd), Number(pRow.min_price_vnd));
      const minEffectiveSkuPrice =
        allSkus.length > 0
          ? Math.min(...allSkus.map((s) => s.salePriceVnd ?? s.basePriceVnd))
          : Number(pRow.min_price_vnd);
      const effectiveMinPrice = pRow.launched_at
        ? minEffectiveSkuPrice
        : Number(pRow.min_price_vnd);
      const priceState = resolveYaMeDisplayPrice(maxMsrp, effectiveMinPrice, pRow.launched_at);
      const discountPct = maxMsrp > 0 ? Math.round(((maxMsrp - effectiveMinPrice) / maxMsrp) * 100) : 0;
      const fallbackPolicy = resolveYaMeItemPolicy(
        `${pRow.category_slug} ${pRow.slug}`,
        discountPct,
      );
      const parentCategorySlug = pRow.parent_category_slug ?? null;
      const categorySlugs = Array.from(
        new Set([
          pRow.category_slug,
          ...(parentCategorySlug ? [parentCategorySlug] : []),
        ]),
      );
      const baseChart =
        (pRow.size_chart_id ? (sizeChartMap.get(pRow.size_chart_id) ?? null) : null) ??
        resolveFallbackSizeChartForProduct(sizeChartList, pRow, allSkus);
      const isFootwearHint =
        Boolean(baseChart && /SHOE|SANDAL|FOOTWEAR/i.test(baseChart.garmentCategory)) ||
        /\b(giay|dep|sandal|shoe|sneaker)\b/i.test(`${pRow.category_slug} ${pRow.slug}`);
      const parsedOverrideRows = normalizeProductSizeOverrideRows(
        pRow.size_measurements_override_jsonb,
        isFootwearHint,
      );
      const resolvedSizeChart: SizeChartDto | null =
        parsedOverrideRows && parsedOverrideRows.length > 0
          ? {
              id: baseChart?.id ?? `override:${pRow.id}`,
              code: baseChart?.code ?? 'PRODUCT_CUSTOM_SIZE_CHART',
              name: baseChart?.name ?? `Bảng thông số kích cỡ · ${pRow.name}`,
              gender: baseChart?.gender ?? pRow.gender,
              garmentCategory:
                baseChart?.garmentCategory ?? (pRow.tryon_garment_category || 'CUSTOM'),
              fitNote: pRow.fit_calibration_note ?? baseChart?.fitNote ?? null,
              rows: parsedOverrideRows,
              isProductOverride: true,
            }
          : baseChart
            ? {
                id: baseChart.id,
                code: baseChart.code,
                name: baseChart.name,
                gender: baseChart.gender,
                garmentCategory: baseChart.garmentCategory,
                fitNote: baseChart.fitNote,
                rows: calibrateSizeRowsForProductFit(baseChart.rows, {
                  fitCode: pRow.fit_code ?? null,
                  fitType: pRow.fit_type ?? null,
                  categorySlug: pRow.category_slug,
                  productName: pRow.name,
                  garmentCategory: baseChart.garmentCategory,
                }),
                isProductOverride: false,
              }
            : null;

      return {
        id: pRow.id,
        categoryId: pRow.category_id,
        categorySlug: pRow.category_slug,
        categoryName: pRow.category_name,
        parentCategoryId: pRow.parent_category_id ?? null,
        parentCategorySlug,
        parentCategoryName: pRow.parent_category_name ?? null,
        categorySlugs,
        slug: pRow.slug,
        name: pRow.name,
        subtitle: pRow.subtitle,
        brandName: pRow.brand_name,
        brandId: pRow.brand_id ?? null,
        brandSlug: pRow.brand_slug ?? null,
        productLineId: pRow.product_line_id ?? null,
        productLineSlug: pRow.product_line_slug ?? null,
        productLineName: pRow.product_line_name ?? null,
        description: pRow.description,
        fabricComposition: pRow.fabric_composition,
        fitCode: pRow.fit_code ?? null,
        fitType: normalizeYaMeFitType(pRow.fit_code || pRow.fit_type),
        stretchLevel: pRow.stretch_level,
        fabricWeight: `${Number(pRow.fabric_weight)}gsm`,
        gender: pRow.gender,
        isTryonEnabled: Boolean(pRow.is_tryon_enabled),
        tryonGarmentCategory: pRow.tryon_garment_category,
        tryonFlatAssetUrl: pRow.tryon_flat_asset_url,
        model3dUrl: normalizePublicGlbStorageUrl(pRow.model_3d_url),
        fitCalibrationNote: pRow.fit_calibration_note,
        minPriceVnd: effectiveMinPrice,
        launchedAt: pRow.launched_at ? toIso(pRow.launched_at) : null,
        packQty: pRow.pack_qty !== null && pRow.pack_qty !== undefined ? Number(pRow.pack_qty) : 1,
        volumeMl: pRow.volume_ml !== null && pRow.volume_ml !== undefined ? Number(pRow.volume_ml) : null,
        warrantyDays:
          pRow.warranty_days !== null && pRow.warranty_days !== undefined
            ? Number(pRow.warranty_days)
            : fallbackPolicy.warrantyDays,
        warrantyPolicy:
          (pRow.warranty_policy as WarrantyPolicy | null) ?? fallbackPolicy.warrantyPolicy,
        exchangePolicy:
          (pRow.exchange_policy as ExchangePolicy | null) ?? fallbackPolicy.exchangePolicy,
        isNewLaunchTrial: priceState.isNewLaunchTrial,
        stockStatusSummary: pRow.stock_status_summary,
        status: pRow.status,
        isActive: pRow.status !== ProductStatus.ARCHIVED && pRow.is_active !== false,
        sizeChartId: pRow.size_chart_id,
        sizeChart: resolvedSizeChart,
        sizeMeasurementsOverride: parsedOverrideRows,
        occasionSlugs: parseJsonField<string[]>(pRow.occasion_slugs, []),
        seasonSlugs: parseJsonField<string[]>(pRow.season_slugs, []),
        seoTitle: pRow.seo_title ?? null,
        seoDescription: pRow.seo_description ?? null,
        ogImageUrl: pRow.og_image_url ?? firstVariant?.lookbookMainUrl ?? null,
        outfitSlot: (pRow.outfit_slot as OutfitSlot | null) ?? null,
        genderAffinity: (pRow.gender_affinity as GenderAffinity | null) ?? null,
        fabricCloseupUrl: pRow.fabric_closeup_url ?? null,
        fabricCompositionVi: pRow.fabric_composition_vi ?? null,
        accessoryCutoutUrl: pRow.accessory_cutout_url ?? null,
        physicalWidthCm:
          pRow.physical_width_cm !== null && pRow.physical_width_cm !== undefined
            ? Number(pRow.physical_width_cm)
            : null,
        colorFamily: firstVariant?.colorFamily ?? null,
        colorHex: firstVariant?.colorHex ?? null,
        ...(fitStats ? { fitStats } : {}),
        variants,
        galleryImages: mediaByProduct.get(pRow.id) ?? [],
        createdAt: toIso(pRow.created_at),
        updatedAt: toIso(pRow.updated_at),
      };
    });
  }

  private async loadProductsByWhere(
    whereClause: string,
    params: unknown[],
    includeCostFields: boolean,
  ): Promise<ProductSpuDto[]> {
    const db = await this.dbService.getClient();
    const sql = `
      SELECT p.id, p.category_id, c.slug AS category_slug, c.name AS category_name,
             pc.id AS parent_category_id, pc.slug AS parent_category_slug, pc.name AS parent_category_name,
             p.slug, p.name, p.subtitle,
             COALESCE(b.name, p.brand_name) AS brand_name,
             p.brand_id,
             b.slug AS brand_slug,
             p.product_line_id,
             pl.slug AS product_line_slug,
             pl.name_vi AS product_line_name,
             p.description,
             p.fabric_composition, p.fit_type, p.stretch_level, p.fabric_weight,
             p.gender, p.is_tryon_enabled, p.tryon_garment_category, p.tryon_flat_asset_url,
             p.model_3d_url,
             p.fit_calibration_note, p.min_price_vnd, p.stock_status_summary, p.status,
             p.is_active, p.size_chart_id, p.occasion_slugs, p.season_slugs,
             p.fit_stats_jsonb, p.seo_title, p.seo_description, p.og_image_url,
             p.outfit_slot, p.gender_affinity, p.fabric_closeup_url,
             p.fabric_composition_vi, p.accessory_cutout_url, p.physical_width_cm,
             p.size_measurements_override_jsonb,
             p.fit_code, p.launched_at, p.pack_qty, p.volume_ml,
             p.warranty_days, p.warranty_policy, p.exchange_policy,
             p.created_at, p.updated_at
      FROM products p
      JOIN categories c ON c.id = p.category_id
      LEFT JOIN categories pc ON pc.id = c.parent_id
      LEFT JOIN brands b ON b.id = p.brand_id
      LEFT JOIN brand_product_lines pl ON pl.id = p.product_line_id
      LEFT JOIN copyrights cp ON cp.id = pl.license_id
      ${whereClause ? `WHERE ${whereClause}` : ''}
      ORDER BY p.created_at DESC, p.name ASC
    `;
    const res = await db.query<ProductRow>(sql, params);
    return this.hydrateProducts(res.rows, includeCostFields);
  }

  public async loadProductsForLine(
    productLineId: string,
    options?: { publishedOnly?: boolean; includeCostFields?: boolean },
  ): Promise<ProductSpuDto[]> {
    const includeCost = Boolean(options?.includeCostFields);
    const clauses = ['p.product_line_id = $1::uuid'];
    const params: unknown[] = [productLineId];
    if (options?.publishedOnly) {
      params.push(ProductStatus.PUBLISHED);
      clauses.push(`p.status = $${params.length}`);
      clauses.push('COALESCE(p.is_active, TRUE) = TRUE');
    }
    const products = await this.loadProductsByWhere(
      clauses.join(' AND '),
      params,
      includeCost,
    );
    return includeCost ? products : products.map(stripSensitiveProductFields);
  }

  public async loadProductsForBrand(
    brandId: string,
    options?: {
      publishedOnly?: boolean;
      excludeExpiredCopyright?: boolean;
      includeCostFields?: boolean;
    },
  ): Promise<ProductSpuDto[]> {
    const includeCost = Boolean(options?.includeCostFields);
    const clauses = ['p.brand_id = $1::uuid'];
    const params: unknown[] = [brandId];
    if (options?.publishedOnly) {
      params.push(ProductStatus.PUBLISHED);
      clauses.push(`p.status = $${params.length}`);
      clauses.push('COALESCE(p.is_active, TRUE) = TRUE');
    }
    if (options?.excludeExpiredCopyright) {
      clauses.push(STOREFRONT_COPYRIGHT_VALID_SQL);
      clauses.push(`(pl.id IS NULL OR pl.status = 'ACTIVE')`);
    }
    const products = await this.loadProductsByWhere(
      clauses.join(' AND '),
      params,
      includeCost,
    );
    return includeCost ? products : products.map(stripSensitiveProductFields);
  }

  public async syncProductIdsToMeilisearch(
    productIds: readonly string[],
  ): Promise<boolean> {
    const uniqueIds = Array.from(new Set(productIds.filter((id) => isValidUuid(id))));
    if (uniqueIds.length === 0) {
      return true;
    }
    const products = await this.loadProductsByWhere(
      'p.id = ANY($1::uuid[])',
      [uniqueIds],
      false,
    );
    return this.meili.syncProducts(products);
  }

  public async invalidateCaches(slugs: string[] = []): Promise<void> {
    await this.invalidateStorefrontCaches(slugs);
  }

  private setPublishedStorefrontSnapshot(
    publishedProducts: readonly ProductSpuDto[],
    occRows: ReadonlyArray<{ slug: string; title: string }>,
    seasonRows: ReadonlyArray<{ slug: string; title: string }>,
  ): StorefrontPublishedSnapshot {
    const snapshot = buildPublishedStorefrontSnapshot({
      publishedProducts,
      occRows,
      seasonRows,
      stripSensitiveProductFields,
    });
    this.publishedSnapshot = snapshot;
    return snapshot;
  }

  private async getPublishedStorefrontSnapshot(
    forceRefresh = false,
  ): Promise<StorefrontPublishedSnapshot> {
    if (
      !forceRefresh &&
      this.publishedSnapshot &&
      Date.now() - this.publishedSnapshot.loadedAt < PUBLISHED_SNAPSHOT_TTL_MS
    ) {
      return this.publishedSnapshot;
    }
    const db = await this.dbService.getClient();
    const [publishedProducts, occRes, seasonRes] = await Promise.all([
      this.loadProductsByWhere(
        `p.status = $1 AND ${STOREFRONT_COPYRIGHT_VALID_SQL}`,
        [ProductStatus.PUBLISHED],
        false,
      ),
      db.query<{ slug: string; title: string }>('SELECT slug, title FROM occasion_lookbooks'),
      db.query<{ slug: string; title: string }>('SELECT slug, title FROM seasonal_collections'),
    ]);
    return this.setPublishedStorefrontSnapshot(
      publishedProducts,
      occRes.rows,
      seasonRes.rows,
    );
  }

  private async computeFacetDistribution(
    products: readonly ProductSpuDto[],
    preloadedMaps?: {
      occTitleBySlug: ReadonlyMap<string, string>;
      seasonTitleBySlug: ReadonlyMap<string, string>;
    },
  ): Promise<CatalogFacetDistributionResult> {
    if (preloadedMaps) {
      return buildFacetDistributionFromMaps(
        products,
        preloadedMaps.occTitleBySlug,
        preloadedMaps.seasonTitleBySlug,
      );
    }
    if (
      this.publishedSnapshot &&
      Date.now() - this.publishedSnapshot.loadedAt < PUBLISHED_SNAPSHOT_TTL_MS
    ) {
      return buildFacetDistributionFromMaps(
        products,
        this.publishedSnapshot.occTitleBySlug,
        this.publishedSnapshot.seasonTitleBySlug,
      );
    }
    const db = await this.dbService.getClient();
    const [occRes, seasonRes] = await Promise.all([
      db.query<{ slug: string; title: string }>('SELECT slug, title FROM occasion_lookbooks'),
      db.query<{ slug: string; title: string }>('SELECT slug, title FROM seasonal_collections'),
    ]);
    const occTitleBySlug = new Map(occRes.rows.map((r) => [r.slug, r.title]));
    const seasonTitleBySlug = new Map(seasonRes.rows.map((r) => [r.slug, r.title]));
    return buildFacetDistributionFromMaps(products, occTitleBySlug, seasonTitleBySlug);
  }

  public async listProducts(
    filters: ProductListFilters,
  ): Promise<ProductListResult> {
    return executeCatalogProductListQuery({
      filters,
      meili: this.meili,
      storefrontCopyrightValidSql: STOREFRONT_COPYRIGHT_VALID_SQL,
      getPublishedStorefrontSnapshot: () => this.getPublishedStorefrontSnapshot(),
      loadProductsByWhere: (w, p, c) => this.loadProductsByWhere(w, p, c),
      computeFacetDistribution: (p, m) => this.computeFacetDistribution(p, m),
      stripSensitiveProductFields,
    });
  }

  public async getSimilarProducts(
    slugOrId: string,
    limitRaw = 6,
  ): Promise<{ productId: string; productSlug: string; items: ProductSpuDto[] }> {
    return findSimilarPublishedProducts({
      slugOrId,
      limitRaw,
      storefrontCopyrightValidSql: STOREFRONT_COPYRIGHT_VALID_SQL,
      loadProductsByWhere: (w, p, c) => this.loadProductsByWhere(w, p, c),
      stripSensitiveProductFields,
    });
  }

  public async getSocialFeedProducts(): Promise<SocialFeedProductsResponse> {
    const activeProducts = await this.loadProductsByWhere(
      `p.status = $1 AND COALESCE(p.is_active, TRUE) = TRUE AND ${STOREFRONT_COPYRIGHT_VALID_SQL}`,
      [ProductStatus.PUBLISHED],
      false,
    );
    return buildSocialFeedProductsResponse(
      activeProducts.map(stripSensitiveProductFields),
    );
  }

  public async getProductBySlug(
    slug: string,
    includeCostFields = false,
  ): Promise<ProductSpuDto> {
    const where = includeCostFields
      ? 'p.slug = $1'
      : `p.slug = $1 AND p.status = $2 AND ${STOREFRONT_COPYRIGHT_VALID_SQL}`;
    const params = includeCostFields ? [slug] : [slug, ProductStatus.PUBLISHED];
    const products = await this.loadProductsByWhere(
      where,
      params,
      includeCostFields,
    );
    if (products.length === 0) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Product "${slug}" not found`,
      });
    }
    return includeCostFields
      ? products[0]
      : stripSensitiveProductFields(products[0]);
  }

  public async getAdminProductByIdOrSlug(
    idOrSlug: string,
  ): Promise<ProductSpuDto> {
    const isUuid = isValidUuid(idOrSlug);
    const products = await this.loadProductsByWhere(
      isUuid ? 'p.id = $1' : 'p.slug = $1',
      [idOrSlug],
      true,
    );
    if (products.length === 0) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Product "${idOrSlug}" not found`,
      });
    }
    return products[0];
  }

  private mapHomepageCampaignRow(row: HomepageCampaignRow): HomepageCampaignDto {
    const parsedIntro = parseJsonField<Partial<CampaignIntro> | null>(
      row.intro_jsonb,
      null,
    );
    const parsedHero = parseJsonField<Partial<CampaignHero> | null>(
      row.hero_jsonb,
      null,
    );
    const parsedSteps = parseJsonField<AtelierStep[] | null>(
      row.atelier_steps_jsonb,
      null,
    );
    const parsedFinale = parseJsonField<Partial<CampaignFinale> | null>(
      row.finale_jsonb,
      null,
    );

    const sanitizeMediaUrl = (url: string | null | undefined): string | null => {
      if (!url) {
        return null;
      }
      const trimmed = url.trim();
      if (!trimmed) {
        return null;
      }
      const lower = trimmed.toLowerCase();
      const isValidMinioSeedUrl =
        (lower.startsWith('http://') || lower.startsWith('https://')) &&
        lower.includes('/atelier-public/seed/');
      if (
        lower.startsWith('/media/') ||
        lower.includes('/media/atelier-hero-poster.webp') ||
        lower.includes('/seasons-vitrine/') ||
        lower.includes('/seasons/season-') ||
        (lower.includes('/seed/') && !isValidMinioSeedUrl)
      ) {
        return null;
      }
      if (
        lower.startsWith('http://') ||
        lower.startsWith('https://') ||
        trimmed.startsWith('/')
      ) {
        return trimmed;
      }
      return null;
    };

    const eyebrow = parsedHero?.eyebrow || row.eyebrow || 'TRYVIBE FASHION STORE';
    const title = parsedHero?.title || row.hero_title || 'TryVibe';
    const lead = parsedHero?.lead || row.hero_subtitle || '';
    const primaryCtaLabel =
      parsedHero?.primaryCtaLabel || row.cta_label || 'Khám phá bộ sưu tập';
    const serviceNote = parsedHero?.serviceNote || row.service_note || '';
    const posterUrl =
      sanitizeMediaUrl(parsedHero?.posterUrl) ??
      sanitizeMediaUrl(row.hero_image_url);
    const videoWebmUrl = sanitizeMediaUrl(parsedHero?.videoWebmUrl);
    const videoMp4Url = sanitizeMediaUrl(parsedHero?.videoMp4Url);

    const intro: CampaignIntro | undefined =
      parsedIntro &&
      parsedIntro.monogramLeft &&
      parsedIntro.monogramAmp &&
      parsedIntro.monogramRight &&
      parsedIntro.tagline &&
      parsedIntro.brandName &&
      parsedIntro.brandSub
        ? {
            monogramLeft: parsedIntro.monogramLeft,
            monogramAmp: parsedIntro.monogramAmp,
            monogramRight: parsedIntro.monogramRight,
            tagline: parsedIntro.tagline,
            brandName: parsedIntro.brandName,
            brandSub: parsedIntro.brandSub,
          }
        : undefined;

    const hero: CampaignHero | undefined = posterUrl
      ? {
          eyebrow,
          title,
          lead: lead || title,
          primaryCtaLabel,
          serviceNote: serviceNote || eyebrow,
          posterUrl,
          videoWebmUrl,
          videoMp4Url,
        }
      : undefined;

    const atelierSteps: AtelierStep[] = Array.isArray(parsedSteps)
      ? [...parsedSteps].sort((a, b) => a.stepOrder - b.stepOrder)
      : [];

    const finale: CampaignFinale | undefined =
      parsedFinale &&
      parsedFinale.eyebrow &&
      parsedFinale.leadMain &&
      parsedFinale.leadEmphasis &&
      parsedFinale.ctaLabel &&
      parsedFinale.showroomInfo &&
      parsedFinale.wordmark
        ? {
            eyebrow: parsedFinale.eyebrow,
            leadMain: parsedFinale.leadMain,
            leadEmphasis: parsedFinale.leadEmphasis,
            ctaLabel: parsedFinale.ctaLabel,
            showroomInfo: parsedFinale.showroomInfo,
            wordmark: parsedFinale.wordmark,
            featuredVoices: Array.isArray(parsedFinale.featuredVoices)
              ? parsedFinale.featuredVoices
              : [],
          }
        : undefined;

    return {
      id: row.id,
      code: row.slug,
      slug: row.slug,
      eyebrow,
      title,
      subtitle: lead,
      heroTitle: title,
      heroSubtitle: lead,
      atelierManifesto: row.atelier_manifesto || '',
      privacyGuaranteeMinutes: Number(row.privacy_guarantee_minutes ?? 15),
      heroImageUrl: posterUrl,
      heroVideoUrl: videoWebmUrl ?? videoMp4Url ?? null,
      heroPosterUrl: posterUrl,
      ctaLabel: primaryCtaLabel,
      serviceNote,
      isActive: Boolean(row.is_active),
      updatedAt: toIso(row.updated_at),
      ...(intro ? { intro } : {}),
      ...(hero ? { hero } : {}),
      atelierSteps,
      ...(finale ? { finale } : {}),
    };
  }

  public async getHomepageCampaign(): Promise<HomepageCampaignDto | null> {
    const db = await this.dbService.getClient();
    const res = await db.query<HomepageCampaignRow>(
      'SELECT * FROM homepage_campaigns WHERE is_active = TRUE ORDER BY updated_at DESC LIMIT 1',
    );
    if (res.rows.length === 0) {
      return null;
    }
    return this.mapHomepageCampaignRow(res.rows[0]);
  }

  public async updateHomepageCampaign(
    input: UpdateHomepageCampaignRequest,
  ): Promise<HomepageCampaignDto> {
    const current = await this.getHomepageCampaign();
    const db = await this.dbService.getClient();

    const baseIntro: CampaignIntro = current?.intro ?? {
      monogramLeft: 'T',
      monogramAmp: '&',
      monogramRight: 'V',
      tagline: 'Thời trang may sẵn cao cấp',
      brandName: 'TryVibe',
      brandSub: 'Fashion Store',
    };
    const nextIntro: CampaignIntro = {
      ...baseIntro,
      ...(input.intro ?? {}),
      ...(input.tagline ? { tagline: input.tagline } : {}),
    };

    const nextEyebrow =
      input.hero?.eyebrow ?? input.eyebrow ?? current?.eyebrow ?? 'TRYVIBE FASHION STORE';
    const nextTitle =
      input.hero?.title ?? input.heroTitle ?? input.title ?? current?.title ?? 'TryVibe';
    const nextLead =
      input.hero?.lead ?? input.heroSubtitle ?? input.subtitle ?? current?.subtitle ?? '';
    const nextCtaLabel =
      input.hero?.primaryCtaLabel ??
      input.ctaLabel ??
      current?.ctaLabel ??
      'Khám phá bộ sưu tập';
    const nextServiceNote =
      input.hero?.serviceNote ?? input.serviceNote ?? current?.serviceNote ?? '';
    const nextPosterUrl =
      input.hero?.posterUrl ??
      input.heroPosterUrl ??
      input.heroImageUrl ??
      current?.heroPosterUrl ??
      null;
    const nextVideoWebm =
      input.hero?.videoWebmUrl !== undefined
        ? input.hero.videoWebmUrl
        : input.heroVideoUrl !== undefined
          ? input.heroVideoUrl
          : (current?.hero?.videoWebmUrl ?? null);
    const nextVideoMp4 =
      input.hero?.videoMp4Url !== undefined
        ? input.hero.videoMp4Url
        : (current?.hero?.videoMp4Url ?? null);

    const nextHeroJson = {
      eyebrow: nextEyebrow,
      title: nextTitle,
      lead: nextLead,
      primaryCtaLabel: nextCtaLabel,
      serviceNote: nextServiceNote,
      posterUrl: nextPosterUrl,
      videoWebmUrl: nextVideoWebm,
      videoMp4Url: nextVideoMp4,
    };

    const baseSteps = current?.atelierSteps ?? [];
    let nextSteps: AtelierStep[] = baseSteps;
    if (input.atelierSteps && input.atelierSteps.length > 0) {
      if (input.atelierSteps.length === 1 && baseSteps.length > 1) {
        const incoming = input.atelierSteps[0];
        const exists = baseSteps.some((s) => s.stepOrder === incoming.stepOrder);
        nextSteps = exists
          ? baseSteps.map((s) =>
              s.stepOrder === incoming.stepOrder ? incoming : s,
            )
          : [...baseSteps, incoming];
      } else {
        nextSteps = [...input.atelierSteps];
      }
      nextSteps = nextSteps.sort((a, b) => a.stepOrder - b.stepOrder);
    }

    const baseFinale: CampaignFinale | null = current?.finale ?? null;
    const nextFinale: CampaignFinale | null =
      input.finale || baseFinale
        ? {
            eyebrow: input.finale?.eyebrow ?? baseFinale?.eyebrow ?? 'TryVibe',
            leadMain: input.finale?.leadMain ?? baseFinale?.leadMain ?? nextTitle,
            leadEmphasis: input.finale?.leadEmphasis ?? baseFinale?.leadEmphasis ?? '',
            ctaLabel: input.finale?.ctaLabel ?? baseFinale?.ctaLabel ?? nextCtaLabel,
            showroomInfo: input.finale?.showroomInfo ?? baseFinale?.showroomInfo ?? '',
            wordmark: input.finale?.wordmark ?? baseFinale?.wordmark ?? 'TryVibe',
            featuredVoices:
              input.finale?.featuredVoices ?? baseFinale?.featuredVoices ?? [],
          }
        : null;

    const nextManifesto =
      input.atelierManifesto ?? current?.atelierManifesto ?? '';
    const nextPrivacyMin =
      input.privacyGuaranteeMinutes ?? current?.privacyGuaranteeMinutes ?? 15;
    const nextIsActive = input.isActive ?? current?.isActive ?? true;

    if (!current) {
      const createdId = randomUUID();
      const slug = input.slug?.trim() || input.code?.trim() || 'homepage-main';
      const insertedRes = await db.query<HomepageCampaignRow>(
        `INSERT INTO homepage_campaigns (
           id, slug, eyebrow, hero_title, hero_subtitle, atelier_manifesto,
           cta_label, service_note, privacy_guarantee_minutes, hero_image_url,
           intro_jsonb, hero_jsonb, atelier_steps_jsonb, finale_jsonb, is_active, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7, $8, $9, $10,
           $11::jsonb, $12::jsonb, $13::jsonb, $14::jsonb, $15, NOW()
         )
         RETURNING *`,
        [
          createdId,
          slug,
          nextEyebrow,
          nextTitle,
          nextLead,
          nextManifesto,
          nextCtaLabel,
          nextServiceNote,
          nextPrivacyMin,
          nextPosterUrl,
          JSON.stringify(nextIntro),
          JSON.stringify(nextHeroJson),
          JSON.stringify(nextSteps),
          JSON.stringify(nextFinale),
          nextIsActive,
        ],
      );
      return this.mapHomepageCampaignRow(insertedRes.rows[0]);
    }

    const updatedRes = await db.query<HomepageCampaignRow>(
      `UPDATE homepage_campaigns SET
         eyebrow = $2,
         hero_title = $3,
         hero_subtitle = $4,
         atelier_manifesto = $5,
         cta_label = $6,
         service_note = $7,
         privacy_guarantee_minutes = $8,
         hero_image_url = $9,
         intro_jsonb = $10::jsonb,
         hero_jsonb = $11::jsonb,
         atelier_steps_jsonb = $12::jsonb,
         finale_jsonb = $13::jsonb,
         is_active = $14,
         updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [
        current.id,
        nextEyebrow,
        nextTitle,
        nextLead,
        nextManifesto,
        nextCtaLabel,
        nextServiceNote,
        nextPrivacyMin,
        nextPosterUrl,
        JSON.stringify(nextIntro),
        JSON.stringify(nextHeroJson),
        JSON.stringify(nextSteps),
        JSON.stringify(nextFinale),
        nextIsActive,
      ],
    );

    return this.mapHomepageCampaignRow(updatedRes.rows[0]);
  }

  public async getStorefrontBootstrap(): Promise<
    StorefrontBootstrapDto & {
      categories: CategoryDto[];
      occasionLookbooks: OccasionLookbookDto[];
    }
  > {
    const db = await this.dbService.getClient();
    const [
      categories,
      publishedProducts,
      occasionsRes,
      occItemsRes,
      seasonsRes,
      packagingRes,
      homepageCampaign,
    ] = await Promise.all([
      this.listCategories({ includeInactive: false }),
      this.loadProductsByWhere(
        `p.status = $1 AND ${STOREFRONT_COPYRIGHT_VALID_SQL}`,
        [ProductStatus.PUBLISHED],
        false,
      ),
      db.query<OccasionDbRow>(
        'SELECT * FROM occasion_lookbooks WHERE COALESCE(is_active, TRUE) = TRUE ORDER BY sort_order ASC',
      ),
      db.query<{ occasion_id: string; product_id: string; slot_label: string }>(
        'SELECT occasion_id, product_id, slot_label FROM occasion_lookbook_items ORDER BY sort_order ASC',
      ),
      db.query<SeasonDbRow>(
        'SELECT * FROM seasonal_collections WHERE COALESCE(is_active, TRUE) = TRUE ORDER BY sort_order ASC',
      ),
      db.query<{
        id: string;
        code: string;
        name: string;
        description: string;
        swatch_hex: string;
        price_vnd: number;
        image_url: string | null;
        back_image_url: string | null;
        is_default: boolean;
        sort_order: number;
      }>('SELECT * FROM packaging_options ORDER BY sort_order ASC'),
      this.getHomepageCampaign(),
    ]);

    const warmedSnapshot = this.setPublishedStorefrontSnapshot(
      publishedProducts,
      occasionsRes.rows,
      seasonsRes.rows,
    );
    const cleanProducts = warmedSnapshot.products;
    const productById = warmedSnapshot.byId;

    const occasionLookbooks: OccasionLookbookDto[] = occasionsRes.rows.map(
      (occ) => {
        const linkedRows = occItemsRes.rows.filter(
          (item) => item.occasion_id === occ.id && productById.has(item.product_id),
        );
        const linkedProducts = linkedRows
          .map((item) => productById.get(item.product_id)!)
          .slice(0, 4);

        const items: OccasionLookbookItemDto[] = linkedRows
          .slice(0, 4)
          .map((row) => {
            const p = productById.get(row.product_id)!;
            const v0 =
              p.variants.find(
                (v) => !/-v\d+-lookbook/i.test(v.lookbookMainUrl ?? ''),
              ) ?? p.variants[0];
            return {
              productId: p.id,
              slug: p.slug,
              name: p.name,
              minPriceVnd: p.minPriceVnd,
              lookbookMainUrl: v0?.lookbookMainUrl ?? null,
              heroCutoutUrl: v0?.rackFrontUrl ?? v0?.lookbookMainUrl ?? null,
              tryonFlatPreviewUrl:
                v0?.tryonFlatPreviewUrl ?? p.tryonFlatAssetUrl ?? null,
              model3dUrl: p.model3dUrl ?? null,
              macroImageUrl: null,
              isTryonEnabled: p.isTryonEnabled,
              slotLabel: row.slot_label || 'FEATURED',
            };
          });

        return {
          id: occ.id,
          slug: occ.slug,
          key: occ.slug,
          name: occ.title,
          tagline: occ.subtitle,
          description: occ.subtitle,
          themeBg: occ.palette_bg,
          themeInk: occ.palette_ink,
          themeAccent: occ.palette_accent,
          isDark: Boolean(occ.is_dark),
          badgeTag: occ.badge_tag,
          heroCutoutUrl: items[0]?.heroCutoutUrl ?? null,
          macroImageUrl: items[0]?.macroImageUrl ?? null,
          sortOrder: Number(occ.sort_order),
          productSlugs: linkedProducts.map((p) => p.slug),
          featuredProducts: linkedProducts,
          items,
        };
      },
    );

    const seasons: SeasonalCollectionDto[] = seasonsRes.rows.map((row) =>
      hydrateSeasonCollectionDto(row, cleanProducts),
    );

    const packagingOptions: PackagingOptionDto[] = packagingRes.rows.map(
      (pkg) => ({
        id: pkg.id,
        code: pkg.code,
        name: pkg.name,
        description: pkg.description,
        swatchHex: pkg.swatch_hex,
        priceVnd: Number(pkg.price_vnd),
        backAssetUrl: pkg.back_image_url ?? pkg.image_url,
        frontAssetUrl: pkg.image_url,
        isDefault: Boolean(pkg.is_default),
        sortOrder: Number(pkg.sort_order),
      }),
    );

    return {
      brand: 'TryVibe Fashion Store',
      platformVersion: '3.0.0',
      campaign: homepageCampaign
        ? {
            code: homepageCampaign.code,
            eyebrow: homepageCampaign.eyebrow,
            title: homepageCampaign.title,
            subtitle: homepageCampaign.subtitle,
            heroVideoUrl: homepageCampaign.heroVideoUrl ?? undefined,
            heroPosterUrl: homepageCampaign.heroPosterUrl ?? undefined,
            ctaLabel: homepageCampaign.ctaLabel,
            serviceNote: homepageCampaign.serviceNote,
          }
        : {
            code: 'tryvibe-default',
            eyebrow: 'TRYVIBE FASHION STORE',
            title: 'TryVibe',
            subtitle: 'Thời trang may sẵn cao cấp — dữ liệu đang được cập nhật.',
            ctaLabel: 'Khám phá bộ sưu tập',
            serviceNote: 'Đổi size miễn phí 7–14 ngày · Xóa ảnh thử đồ AI sau 15 phút',
          },
      rackPreviewCount: cleanProducts.length,
      occasions: occasionLookbooks.map((occ) => ({
        key: occ.key,
        slug: occ.slug,
        name: occ.name,
        tagline: occ.tagline,
        themeBg: occ.themeBg,
        themeInk: occ.themeInk,
        themeAccent: occ.themeAccent,
        isDark: occ.isDark,
        itemCount: occ.productSlugs.length,
      })),
      seasonalCollections: seasons.map((s) => ({
        slug: s.slug,
        months: s.months,
        name: s.name,
        shortName: s.shortName,
        materialHeadline: s.materialHeadline,
        note: s.note,
        isCurrent: s.isCurrent,
        isCurrentSeason: s.isCurrentSeason ?? s.isCurrent,
        coverAssetUrl: s.coverAssetUrl,
        productCount: s.productCount ?? s.productSlugs.length,
        interactiveLookbook: s.interactiveLookbook ?? null,
        heroProducts: s.heroProducts ?? [],
      })),
      serviceStatus: {
        bff: 'ok',
        aiTryOnMode:
          (process.env.VTON_PROVIDER ?? 'mock').toLowerCase() === 'fal'
            ? 'fal'
            : 'mock',
        phase: 'phase-2',
      },
      generatedAt: new Date().toISOString(),
      featuredProducts: cleanProducts,
      seasons,
      packagingOptions,
      homepageCampaign,
      servicesStatus: {
        catalog: 'ok',
        meilisearch: this.meili.isHealthy() ? 'ok' : 'degraded',
      },
      categories,
      occasionLookbooks,
    };
  }

  public async recommendSize(
    request: SizeRecommendRequest,
  ): Promise<SizeRecommendResponse> {
    return recommendProductSize({
      request,
      loadProductByIdOrSlug: (idOrSlug) => this.getAdminProductByIdOrSlug(idOrSlug),
      listSizeCharts: () => this.listSizeCharts(),
      fetchLiveFitStatsForProduct: (productId) =>
        this.fetchLiveFitStatsForProduct(productId),
      loadStoredFitStatsMap: (ids) => this.loadStoredFitStatsMap(ids),
    });
  }

  public async buildRackItemsForProducts(
    cleanProducts: readonly ProductSpuDto[],
  ): Promise<RackGarmentItemDto[]> {
    const productIds = cleanProducts.map((p) => p.id);
    if (productIds.length === 0) {
      return [];
    }

    const [spatialMap, liveStatsMap, storedStatsMap] = await Promise.all([
      this.fetchMediaSpatialMap(),
      this.fetchLiveFitStatsBatch(productIds),
      this.loadStoredFitStatsMap(productIds),
    ]);

    return cleanProducts.map((product) => {
      const fitStats =
        liveStatsMap[product.id] ?? storedStatsMap.get(product.id) ?? null;
      const numericWeight = Number.parseFloat(product.fabricWeight);

      return {
        productId: product.id,
        slug: product.slug,
        name: product.name,
        subtitle: product.subtitle ?? null,
        fabricComposition: product.fabricComposition,
        fabricWeight: Number.isFinite(numericWeight)
          ? numericWeight
          : product.fabricWeight,
        minPriceVnd: product.minPriceVnd,
        isTryonEnabled: product.isTryonEnabled,
        tryonGarmentCategory: product.tryonGarmentCategory,
        model3dUrl: product.model3dUrl ?? null,
        fitStats,
        variants: product.variants.map((variant) => {
          const liveSpatial = variant.rackFrontAssetId
            ? spatialMap[variant.rackFrontAssetId]
            : undefined;
          const spec = variant.layerSpecJsonb ?? {};
          const fallbackX =
            typeof spec.hangerAnchorX === 'number' ? spec.hangerAnchorX : 0.5;
          const fallbackY =
            typeof spec.hangerAnchorY === 'number' ? spec.hangerAnchorY : 0.14;

          const inStockSizes = Array.from(
            new Set(
              variant.skus.filter((s) => s.inStock).map((s) => s.sizeCode),
            ),
          );

          return {
            id: variant.id,
            colorName: variant.colorName,
            colorHex: variant.colorHex,
            frontCutoutUrl: variant.rackFrontUrl ?? variant.lookbookMainUrl,
            backCutoutUrl:
              variant.rackBackUrl ??
              variant.rackFrontUrl ??
              variant.lookbookMainUrl,
            lookbookMainUrl: variant.lookbookMainUrl,
            tryonFlatPreviewUrl: variant.tryonFlatPreviewUrl,
            rackFrontAssetId: variant.rackFrontAssetId,
            hangerAnchorX: liveSpatial?.hangerAnchorX ?? fallbackX,
            hangerAnchorY: liveSpatial?.hangerAnchorY ?? fallbackY,
            inStockSizes,
            skus: variant.skus,
          };
        }),
      };
    });
  }

  public async getRackShowcase(
    filters?: RackShowcaseFilters,
  ): Promise<RackCollectionDto> {
    const clauses = ['p.status = $1', STOREFRONT_COPYRIGHT_VALID_SQL];
    const params: unknown[] = [ProductStatus.PUBLISHED];

    if (filters?.brandSlug?.trim()) {
      params.push(filters.brandSlug.trim().toLowerCase());
      clauses.push(`LOWER(b.slug) = $${params.length}`);
    }
    if (filters?.productLineSlug?.trim()) {
      params.push(expandYaMeLineSlugAliases(filters.productLineSlug));
      clauses.push(`LOWER(pl.slug) = ANY($${params.length}::text[])`);
    }
    if (filters?.productLineId?.trim()) {
      if (!isValidUuid(filters.productLineId.trim())) {
        return {
          items: [],
          total: 0,
          updatedAt: new Date().toISOString(),
        };
      }
      params.push(filters.productLineId.trim());
      clauses.push(`p.product_line_id = $${params.length}::uuid`);
    }

    const published = await this.loadProductsByWhere(
      clauses.join(' AND '),
      params,
      false,
    );
    const cleanProducts = published.map(stripSensitiveProductFields);
    const items = await this.buildRackItemsForProducts(cleanProducts);

    return {
      items,
      total: items.length,
      updatedAt: new Date().toISOString(),
    };
  }

  public async listOccasions(filters?: {
    activeOnly?: boolean;
  }): Promise<OccasionViewDto[]> {
    const db = await this.dbService.getClient();
    return listOccasionsFromDb({
      db,
      activeOnly: filters?.activeOnly,
      storefrontCopyrightValidSql: STOREFRONT_COPYRIGHT_VALID_SQL,
      loadProductsByWhere: (w, p, c) => this.loadProductsByWhere(w, p, c),
      stripSensitiveProductFields,
    });
  }

  public async getOccasionByIdOrSlug(
    idOrSlug: string,
    filters?: { activeOnly?: boolean },
  ): Promise<OccasionViewDto> {
    const db = await this.dbService.getClient();
    return getOccasionByIdOrSlugFromDb({
      db,
      idOrSlug,
      activeOnly: filters?.activeOnly,
      storefrontCopyrightValidSql: STOREFRONT_COPYRIGHT_VALID_SQL,
      loadProductsByWhere: (w, p, c) => this.loadProductsByWhere(w, p, c),
      stripSensitiveProductFields,
    });
  }

  public async createOccasion(
    input: CreateOccasionInput,
  ): Promise<OccasionViewDto> {
    const db = await this.dbService.getClient();
    const id = await createOccasionInDb(db, input);
    await this.invalidateStorefrontCaches();
    return this.getOccasionByIdOrSlug(id);
  }

  public async updateOccasion(
    idOrSlug: string,
    input: UpdateOccasionInput,
  ): Promise<OccasionViewDto> {
    const db = await this.dbService.getClient();
    const id = await updateOccasionInDb(db, idOrSlug, input);
    await this.invalidateStorefrontCaches();
    return this.getOccasionByIdOrSlug(id);
  }

  public async deleteOccasion(
    idOrSlug: string,
  ): Promise<{ deleted: true; id: string; slug: string }> {
    const db = await this.dbService.getClient();
    const deleted = await deleteOccasionInDb(db, idOrSlug);
    await this.invalidateStorefrontCaches();
    return deleted;
  }

  public async listSeasons(filters?: {
    activeOnly?: boolean;
  }): Promise<HydratedSeasonCollectionDto[]> {
    const db = await this.dbService.getClient();
    return listSeasonsFromDb({
      db,
      activeOnly: filters?.activeOnly,
      storefrontCopyrightValidSql: STOREFRONT_COPYRIGHT_VALID_SQL,
      loadProductsByWhere: (w, p, c) => this.loadProductsByWhere(w, p, c),
      stripSensitiveProductFields,
    });
  }

  public async getSeasonByIdOrSlug(
    idOrSlug: string,
    filters?: { activeOnly?: boolean },
  ): Promise<HydratedSeasonCollectionDto> {
    const db = await this.dbService.getClient();
    return getSeasonByIdOrSlugFromDb({
      db,
      idOrSlug,
      activeOnly: filters?.activeOnly,
      storefrontCopyrightValidSql: STOREFRONT_COPYRIGHT_VALID_SQL,
      loadProductsByWhere: (w, p, c) => this.loadProductsByWhere(w, p, c),
      stripSensitiveProductFields,
    });
  }

  public async createSeason(
    input: CreateSeasonInput,
  ): Promise<HydratedSeasonCollectionDto> {
    const db = await this.dbService.getClient();
    const id = await createSeasonInDb(db, input);
    await this.invalidateStorefrontCaches();
    return this.getSeasonByIdOrSlug(id);
  }

  public async updateSeason(
    idOrSlug: string,
    input: UpdateSeasonInput,
  ): Promise<HydratedSeasonCollectionDto> {
    const db = await this.dbService.getClient();
    const id = await updateSeasonInDb(db, idOrSlug, input);
    await this.invalidateStorefrontCaches();
    return this.getSeasonByIdOrSlug(id);
  }

  public async deleteSeason(
    idOrSlug: string,
  ): Promise<{ deleted: true; id: string; slug: string }> {
    const db = await this.dbService.getClient();
    const deleted = await deleteSeasonInDb(db, idOrSlug);
    await this.invalidateStorefrontCaches();
    return deleted;
  }

  public async handleFitStatsUpdated(
    productId: string,
    fitStats: ProductFitStatsDto,
  ): Promise<{ updated: boolean; productId: string }> {
    if (!isValidUuid(productId)) {
      throw new BadRequestException('Invalid productId UUID');
    }
    const db = await this.dbService.getClient();
    const res = await db.query<{ id: string }>(
      `UPDATE products SET
         fit_stats_jsonb = $2::jsonb,
         updated_at = NOW()
       WHERE id = $1
       RETURNING id`,
      [productId, JSON.stringify(fitStats)],
    );
    if (res.rows.length === 0) {
      throw new NotFoundException(`Product "${productId}" not found`);
    }
    const updatedProduct = await this.getAdminProductByIdOrSlug(productId);
    this.publishedSnapshot = null;
    await this.meili.syncProducts([updatedProduct]);
    return { updated: true, productId };
  }

  public async createAdminProduct(
    input: CreateAdminProductInput,
  ): Promise<ProductSpuDto> {
    const db = await this.dbService.getClient();

    let categoryId = input.categoryId;
    if (!categoryId && input.categorySlug) {
      const catRes = await db.query<{ id: string }>(
        'SELECT id FROM categories WHERE slug = $1',
        [input.categorySlug],
      );
      categoryId = catRes.rows[0]?.id;
    }
    if (!categoryId) {
      const firstCat = await db.query<{ id: string }>(
        'SELECT id FROM categories ORDER BY sort_order ASC LIMIT 1',
      );
      categoryId = firstCat.rows[0]?.id;
    }
    if (!categoryId) {
      throw new BadRequestException('Valid categoryId or categorySlug is required');
    }

    let sizeChartId = input.sizeChartId ?? null;
    if (!sizeChartId) {
      const catChart = await db.query<{ id: string }>(
        `SELECT id FROM size_charts
         ORDER BY CASE WHEN category_id = $1::uuid THEN 0 ELSE 1 END, code ASC
         LIMIT 1`,
        [categoryId],
      );
      sizeChartId = catChart.rows[0]?.id ?? null;
    }

    let resolvedBrandId: string | null = null;
    let resolvedProductLineId: string | null = null;
    let resolvedBrandName = input.brandName?.trim() || 'TryVibe Fashion Store';

    if (input.productLineId && input.productLineId.trim()) {
      const candidateLineId = input.productLineId.trim();
      if (!isValidUuid(candidateLineId)) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: `productLineId "${candidateLineId}" không phải UUID hợp lệ.`,
        });
      }
      const lineRes = await db.query<{
        id: string;
        brand_id: string;
        brand_name: string;
      }>(
        `SELECT pl.id, pl.brand_id, b.name AS brand_name
         FROM brand_product_lines pl
         JOIN brands b ON b.id = pl.brand_id
         WHERE pl.id = $1::uuid`,
        [candidateLineId],
      );
      const lineRow = lineRes.rows[0];
      if (!lineRow) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: `Dòng sản phẩm "${candidateLineId}" không tồn tại.`,
        });
      }
      if (input.brandId && input.brandId.trim() && input.brandId.trim() !== lineRow.brand_id) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: 'productLineId không thuộc thương hiệu brandId đã chọn.',
        });
      }
      resolvedProductLineId = lineRow.id;
      resolvedBrandId = lineRow.brand_id;
      resolvedBrandName = input.brandName?.trim() || lineRow.brand_name;
    } else if (input.brandId && input.brandId.trim()) {
      const candidateBrandId = input.brandId.trim();
      if (!isValidUuid(candidateBrandId)) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: `brandId "${candidateBrandId}" không phải UUID hợp lệ.`,
        });
      }
      const brandRes = await db.query<{ id: string; name: string }>(
        'SELECT id, name FROM brands WHERE id = $1::uuid',
        [candidateBrandId],
      );
      const brandRow = brandRes.rows[0];
      if (!brandRow) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: `Thương hiệu "${candidateBrandId}" không tồn tại.`,
        });
      }
      resolvedBrandId = brandRow.id;
      resolvedBrandName = input.brandName?.trim() || brandRow.name;
    }

    const productId = randomUUID();
    const baseSlug = input.slug?.trim() || slugifyVietnamese(input.name);
    const slug = `${baseSlug}-${productId.slice(0, 6)}`;
    const parsedWeight =
      typeof input.fabricWeight === 'number'
        ? input.fabricWeight
        : Number.parseFloat(String(input.fabricWeight ?? '200')) || 200;

    const resolvedBasePrice = Math.max(0, Math.round(input.basePriceVnd ?? 390_000));
    const resolvedSalePrice =
      input.salePriceVnd !== undefined && input.salePriceVnd !== null
        ? Math.max(0, Math.round(input.salePriceVnd))
        : null;
    const resolvedCostPrice =
      input.costPriceVnd !== undefined && input.costPriceVnd !== null
        ? Math.max(0, Math.round(input.costPriceVnd))
        : Math.round(resolvedBasePrice * 0.45);
    const topLookbookUrl = input.lookbookMainUrl?.trim() || null;
    const topRackFrontUrl = input.rackFrontUrl?.trim() || null;
    const topRackBackUrl = input.rackBackUrl?.trim() || null;
    const topTryonFlatUrl = input.tryonFlatAssetUrl?.trim() || null;

    const variantsInput =
      input.variants && input.variants.length > 0
        ? input.variants.map((v, idx) =>
            idx === 0
              ? {
                  ...v,
                  lookbookMainUrl: v.lookbookMainUrl ?? topLookbookUrl,
                  rackFrontUrl: v.rackFrontUrl ?? topRackFrontUrl,
                  rackBackUrl: v.rackBackUrl ?? topRackBackUrl,
                  tryonFlatPreviewUrl: v.tryonFlatPreviewUrl ?? topTryonFlatUrl,
                }
              : v,
          )
        : [
            {
              colorName: 'Đen Chuẩn',
              colorHex: '#1C1410',
              lookbookMainUrl: topLookbookUrl,
              rackFrontUrl: topRackFrontUrl,
              rackBackUrl: topRackBackUrl,
              tryonFlatPreviewUrl: topTryonFlatUrl,
              skus: [
                {
                  sizeCode: SizeCode.S,
                  basePriceVnd: resolvedBasePrice,
                  salePriceVnd: resolvedSalePrice,
                  costPriceVnd: resolvedCostPrice,
                },
                {
                  sizeCode: SizeCode.M,
                  basePriceVnd: resolvedBasePrice,
                  salePriceVnd: resolvedSalePrice,
                  costPriceVnd: resolvedCostPrice,
                },
                {
                  sizeCode: SizeCode.L,
                  basePriceVnd: resolvedBasePrice,
                  salePriceVnd: resolvedSalePrice,
                  costPriceVnd: resolvedCostPrice,
                },
              ],
            },
          ];

    const allPrices: number[] = [];
    for (const v of variantsInput) {
      for (const s of v.skus ?? []) {
        allPrices.push(s.salePriceVnd ?? s.basePriceVnd);
      }
    }
    const minPriceVnd = allPrices.length > 0 ? Math.min(...allPrices) : resolvedBasePrice;

    const rawLicenseExpiresAt = input.licenseExpiresAt ?? input.ngayHetHan ?? null;
    let parsedLicenseExpiresAt: string | null = null;
    if (rawLicenseExpiresAt && rawLicenseExpiresAt.trim().length > 0) {
      const expiresMs = Date.parse(rawLicenseExpiresAt);
      if (Number.isNaN(expiresMs)) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Ngày hết hạn bản quyền (licenseExpiresAt / ngay_het_han) không hợp lệ.',
        });
      }
      if (expiresMs <= Date.now()) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Giấy phép bản quyền sản phẩm đã hết hạn, không thể tạo mới.',
        });
      }
      parsedLicenseExpiresAt = new Date(expiresMs).toISOString();
    }

    const effectiveAllowTryon = Boolean(input.isTryonEnabled ?? input.allowTryon ?? false);
    const tryonFlatAspectRatio = input.tryonFlatAspectRatio?.trim() || null;
    const tryonFlatVerified = Boolean(
      input.tryonFlatAssetUrl?.trim() &&
        (!tryonFlatAspectRatio || tryonFlatAspectRatio === '3:4'),
    );
    const resolvedOutfitSlot: OutfitSlot =
      input.outfitSlot ??
      mapGarmentToOutfitSlot(`${input.categorySlug ?? ''} ${input.name}`);
    const resolvedGenderAffinity: GenderAffinity =
      input.genderAffinity ??
      inferDefaultGenderAffinity({
        loaiTrangPhuc: input.categorySlug,
        title: input.name,
        existingGender: input.gender,
      });
    const resolvedFabricCloseupUrl = input.fabricCloseupUrl?.trim() || null;
    const resolvedFabricCompositionVi =
      input.fabricCompositionVi !== undefined
        ? (input.fabricCompositionVi?.trim().slice(0, 240) || null)
        : (input.fabricComposition ? input.fabricComposition.slice(0, 240) : null);
    const resolvedAccessoryCutoutUrl = input.accessoryCutoutUrl?.trim() || null;
    const resolvedModel3dUrl = validateSafeModel3dGlbUrl(input.model3dUrl, {
      nodeEnv: this.config.nodeEnv,
      minioPublicBaseUrl: this.config.infra.minioPublicBaseUrl,
      mediaServiceUrl: this.config.infra.mediaServiceUrl,
      storefrontUrl: this.config.infra.storefrontUrl,
    });
    const resolvedPhysicalWidthCm =
      input.physicalWidthCm !== undefined && input.physicalWidthCm !== null
        ? Number(input.physicalWidthCm)
        : null;
    const resolvedFitCode = input.fitCode?.trim() || null;
    const resolvedSizeOverride = normalizeProductSizeOverrideRows(input.sizeMeasurementsOverride);
    const resolvedPackQty =
      input.packQty !== undefined && input.packQty !== null ? Math.max(1, Math.trunc(input.packQty)) : 1;
    const resolvedVolumeMl =
      input.volumeMl !== undefined && input.volumeMl !== null ? Math.max(1, Math.trunc(input.volumeMl)) : null;
    const resolvedWarrantyPolicy = input.warrantyPolicy?.trim() || 'WARRANTY_365D';
    const resolvedWarrantyDays =
      input.warrantyDays !== undefined && input.warrantyDays !== null
        ? Math.max(0, Math.trunc(input.warrantyDays))
        : resolvedWarrantyPolicy === 'NONE'
          ? 0
          : 365;
    const resolvedExchangePolicy = input.exchangePolicy?.trim() || 'EXCHANGE_14D_FULL';

    const outboxVariants: Array<{
      variantId: string;
      colorName: string;
      colorHex: string;
      skus: Array<{
        skuId: string;
        skuCode: string;
        sizeCode: string;
        basePriceVnd: number;
        costPriceVnd: number;
      }>;
    }> = [];

    // Stage 5.2 (v9.0): Single atomic PostgreSQL transaction:
    // Save product as DRAFT + bulk-insert SKUs (in_stock=false) + emit `catalog.variants.created` Outbox event!
    await db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO products (
           id, category_id, slug, name, subtitle, brand_name, brand_id, product_line_id,
           description,
           fabric_composition, fit_type, stretch_level, fabric_weight, gender,
           is_tryon_enabled, tryon_garment_category, tryon_flat_asset_url, model_3d_url,
           tryon_flat_aspect_ratio, tryon_flat_verified,
           license_id, license_expires_at,
           fit_calibration_note, min_price_vnd, stock_status_summary, status,
           size_chart_id, occasion_slugs, season_slugs,
           seo_title, seo_description, og_image_url,
           outfit_slot, gender_affinity, fabric_closeup_url,
           fabric_composition_vi, accessory_cutout_url, physical_width_cm,
           pack_qty, volume_ml, warranty_policy, warranty_days, exchange_policy,
           fit_code, size_measurements_override_jsonb
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7::uuid, $8::uuid,
           $9,
           $10, $11, $12, $13, $14,
           $15, $16, $17, $18,
           $19, $20,
           $21, $22::timestamptz,
           $23, $24, $25, $26,
           $27, $28::jsonb, $29::jsonb,
           $30, $31, $32,
           $33, $34, $35,
           $36, $37, $38,
           $39, $40, $41, $42, $43,
           $44, $45::jsonb
         )`,
        [
          productId,
          categoryId,
          slug,
          input.name,
          input.subtitle ?? null,
          resolvedBrandName,
          resolvedBrandId,
          resolvedProductLineId,
          input.description,
          input.fabricComposition,
          input.fitType ?? FitType.REGULAR,
          input.stretchLevel ?? StretchLevel.NONE,
          parsedWeight,
          input.gender ?? Gender.MEN,
          effectiveAllowTryon,
          input.tryonGarmentCategory ?? TryOnGarmentCategory.NONE,
          topTryonFlatUrl,
          resolvedModel3dUrl,
          tryonFlatAspectRatio,
          tryonFlatVerified,
          input.licenseId?.trim() || null,
          parsedLicenseExpiresAt,
          input.fitCalibrationNote ?? null,
          minPriceVnd,
          StockStatusSummary.OUT_OF_STOCK,
          ProductStatus.DRAFT,
          sizeChartId,
          JSON.stringify(input.occasionSlugs ?? []),
          JSON.stringify(input.seasonSlugs ?? []),
          input.seoTitle ?? null,
          input.seoDescription ?? null,
          input.ogImageUrl?.trim() || variantsInput[0]?.lookbookMainUrl || topRackFrontUrl || null,
          resolvedOutfitSlot,
          resolvedGenderAffinity,
          resolvedFabricCloseupUrl,
          resolvedFabricCompositionVi,
          resolvedAccessoryCutoutUrl,
          resolvedPhysicalWidthCm,
          resolvedPackQty,
          resolvedVolumeMl,
          resolvedWarrantyPolicy,
          resolvedWarrantyDays,
          resolvedExchangePolicy,
          resolvedFitCode,
          resolvedSizeOverride ? JSON.stringify(resolvedSizeOverride) : null,
        ],
      );

      const variantInsertRows: Array<{
        id: string;
        colorName: string;
        colorFamily: string;
        colorHex: string;
        lookbookMainUrl: string | null;
        tryonFlatPreviewUrl: string | null;
        rackFrontUrl: string | null;
        rackBackUrl: string | null;
      }> = [];
      const skuInsertRows: Array<{
        id: string;
        variantId: string;
        skuCode: string;
        sizeCode: string;
        basePriceVnd: number;
        salePriceVnd: number | null;
        costPriceVnd: number;
        supplierId: string | null;
        weightGrams: number;
        isReturnable: boolean;
        colorFamily: string;
        colorHex: string;
      }> = [];

      for (let vIdx = 0; vIdx < variantsInput.length; vIdx += 1) {
        const v = variantsInput[vIdx];
        const variantId = randomUUID();
        const variantColorFamily =
          v.colorFamily?.trim() || normalizeColorFamily(v.colorName).label;
        variantInsertRows.push({
          id: variantId,
          colorName: v.colorName,
          colorFamily: variantColorFamily,
          colorHex: v.colorHex,
          lookbookMainUrl: v.lookbookMainUrl ?? null,
          tryonFlatPreviewUrl: v.tryonFlatPreviewUrl ?? null,
          rackFrontUrl: v.rackFrontUrl ?? null,
          rackBackUrl: v.rackBackUrl ?? null,
        });

        const variantOutboxSkus: Array<{
          skuId: string;
          skuCode: string;
          sizeCode: string;
          basePriceVnd: number;
          costPriceVnd: number;
        }> = [];

        for (const s of v.skus ?? []) {
          const skuId = randomUUID();
          const skuCode =
            s.skuCode?.trim() ||
            `AT-${productId.slice(0, 6).toUpperCase()}-C${vIdx + 1}-${s.sizeCode}`;
          skuInsertRows.push({
            id: skuId,
            variantId,
            skuCode,
            sizeCode: s.sizeCode,
            basePriceVnd: s.basePriceVnd,
            salePriceVnd: s.salePriceVnd ?? null,
            costPriceVnd: s.costPriceVnd ?? 0,
            supplierId: s.supplierId ?? null,
            weightGrams: s.weightGrams ?? 320,
            isReturnable: s.isReturnable ?? true,
            colorFamily: variantColorFamily,
            colorHex: v.colorHex,
          });
          variantOutboxSkus.push({
            skuId,
            skuCode,
            sizeCode: s.sizeCode,
            basePriceVnd: s.basePriceVnd,
            costPriceVnd: s.costPriceVnd ?? 0,
          });
        }

        outboxVariants.push({
          variantId,
          colorName: v.colorName,
          colorHex: v.colorHex,
          skus: variantOutboxSkus,
        });
      }

      if (variantInsertRows.length > 0) {
        await tx.query(
          `INSERT INTO product_variants (
             id, product_id, color_name, color_family, color_hex, lookbook_main_url,
             tryon_flat_preview_url, rack_front_url, rack_back_url
           )
           SELECT u.id, $1::uuid, u.color_name, u.color_family, u.color_hex,
                  u.lookbook_main_url, u.tryon_flat_preview_url, u.rack_front_url, u.rack_back_url
           FROM unnest(
             $2::uuid[], $3::text[], $4::text[], $5::text[],
             $6::text[], $7::text[], $8::text[], $9::text[]
           ) AS u(id, color_name, color_family, color_hex, lookbook_main_url, tryon_flat_preview_url, rack_front_url, rack_back_url)`,
          [
            productId,
            variantInsertRows.map((r) => r.id),
            variantInsertRows.map((r) => r.colorName),
            variantInsertRows.map((r) => r.colorFamily),
            variantInsertRows.map((r) => r.colorHex),
            variantInsertRows.map((r) => r.lookbookMainUrl),
            variantInsertRows.map((r) => r.tryonFlatPreviewUrl),
            variantInsertRows.map((r) => r.rackFrontUrl),
            variantInsertRows.map((r) => r.rackBackUrl),
          ],
        );
      }

      if (skuInsertRows.length > 0) {
        await tx.query(
          `INSERT INTO skus (
             id, variant_id, sku_code, size_code, base_price_vnd, sale_price_vnd,
             cost_price_vnd, supplier_id, weight_grams, in_stock, is_returnable,
             color_family, color_hex
           )
           SELECT u.id, u.variant_id, u.sku_code, u.size_code, u.base_price_vnd, u.sale_price_vnd,
                  u.cost_price_vnd, u.supplier_id, u.weight_grams, FALSE, u.is_returnable,
                  u.color_family, u.color_hex
           FROM unnest(
             $1::uuid[], $2::uuid[], $3::text[], $4::text[], $5::bigint[], $6::bigint[],
             $7::bigint[], $8::uuid[], $9::int[], $10::boolean[], $11::text[], $12::text[]
           ) AS u(id, variant_id, sku_code, size_code, base_price_vnd, sale_price_vnd, cost_price_vnd, supplier_id, weight_grams, is_returnable, color_family, color_hex)`,
          [
            skuInsertRows.map((r) => r.id),
            skuInsertRows.map((r) => r.variantId),
            skuInsertRows.map((r) => r.skuCode),
            skuInsertRows.map((r) => r.sizeCode),
            skuInsertRows.map((r) => r.basePriceVnd),
            skuInsertRows.map((r) => r.salePriceVnd),
            skuInsertRows.map((r) => r.costPriceVnd),
            skuInsertRows.map((r) => r.supplierId),
            skuInsertRows.map((r) => r.weightGrams),
            skuInsertRows.map((r) => r.isReturnable),
            skuInsertRows.map((r) => r.colorFamily),
            skuInsertRows.map((r) => r.colorHex),
          ],
        );
      }

      if (variantInsertRows.length > 0) {
        const primaryVar = variantInsertRows[0]!;
        const initialMediaRows: Array<{ slot: string; url: string; sortOrder: number }> = [];
        if (primaryVar.lookbookMainUrl) {
          initialMediaRows.push({ slot: 'LOOKBOOK_MAIN', url: primaryVar.lookbookMainUrl, sortOrder: 0 });
        }
        if (primaryVar.rackFrontUrl && primaryVar.rackFrontUrl !== primaryVar.lookbookMainUrl) {
          initialMediaRows.push({ slot: 'RACK_FRONT', url: primaryVar.rackFrontUrl, sortOrder: 1 });
        }
        if (
          primaryVar.rackBackUrl &&
          primaryVar.rackBackUrl !== primaryVar.lookbookMainUrl &&
          primaryVar.rackBackUrl !== primaryVar.rackFrontUrl
        ) {
          initialMediaRows.push({ slot: 'RACK_BACK', url: primaryVar.rackBackUrl, sortOrder: 2 });
        }
        if (topTryonFlatUrl && topTryonFlatUrl !== primaryVar.lookbookMainUrl) {
          initialMediaRows.push({ slot: 'TRYON_FLAT', url: topTryonFlatUrl, sortOrder: 3 });
        }
        for (const m of initialMediaRows) {
          await tx.query(
            `INSERT INTO product_media (
               id, product_id, variant_id, media_type, url, object_key, sort_order
             ) VALUES ($1, $2, $3, $4, $5, NULL, $6)`,
            [randomUUID(), productId, primaryVar.id, m.slot, m.url, m.sortOrder],
          );
        }
      }

      await insertOutboxEvent(tx, {
        eventId: `catalog.variants.created:${productId}`,
        aggregateType: 'product',
        aggregateId: productId,
        eventType: EVENT_NAMES.CATALOG_VARIANTS_CREATED,
        routingKey: EVENT_NAMES.CATALOG_VARIANTS_CREATED,
        payload: {
          productId,
          productSlug: slug,
          productName: input.name,
          status: ProductStatus.DRAFT,
          licenseId: input.licenseId?.trim() || null,
          licenseExpiresAt: parsedLicenseExpiresAt,
          variants: outboxVariants,
          createdAt: new Date().toISOString(),
        },
      });
    });

    const created = await this.getAdminProductByIdOrSlug(productId);
    this.publishedSnapshot = null;
    return created;
  }

  private assertReadyForPublish(params: {
    isTryonEnabled: boolean;
    tryonFlatAssetUrl: string | null;
    tryonFlatAspectRatio: string | null;
    variantFlatPreviewUrls: Array<string | null>;
    licenseExpiresAt: string | Date | null;
  }): void {
    if (params.licenseExpiresAt) {
      const expiresMs =
        params.licenseExpiresAt instanceof Date
          ? params.licenseExpiresAt.getTime()
          : Date.parse(String(params.licenseExpiresAt));
      if (Number.isNaN(expiresMs) || expiresMs <= Date.now()) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message:
            'Không thể xuất bản (PUBLISHED): giấy phép bản quyền sản phẩm đã hết hiệu lực.',
        });
      }
    }

    if (params.isTryonEnabled) {
      const candidateFlatUrl =
        params.tryonFlatAssetUrl?.trim() ||
        params.variantFlatPreviewUrls.find((u) => Boolean(u && u.trim().length > 0))?.trim() ||
        '';
      if (!candidateFlatUrl) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message:
            'Không thể chuyển sang PUBLISHED khi bật Thử đồ AI (allow_tryon = true) mà chưa có ảnh phẳng chuẩn tỷ lệ 3:4 đã xử lý hợp lệ.',
        });
      }
      const normalizedRatio = params.tryonFlatAspectRatio?.trim();
      if (normalizedRatio && normalizedRatio !== '3:4') {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: `Ảnh phẳng thử đồ AI phải đạt chuẩn tỷ lệ 3:4 (tỷ lệ hiện tại: ${normalizedRatio}).`,
        });
      }
    }
  }

  public async publishAdminProduct(idOrSlug: string): Promise<ProductSpuDto> {
    const existing = await this.getAdminProductByIdOrSlug(idOrSlug);
    const db = await this.dbService.getClient();
    const metaRes = await db.query<{
      tryon_flat_aspect_ratio: string | null;
      license_expires_at: string | Date | null;
    }>(
      `SELECT tryon_flat_aspect_ratio, license_expires_at
       FROM products
       WHERE id = $1
       LIMIT 1`,
      [existing.id],
    );
    const meta = metaRes.rows[0];

    this.assertReadyForPublish({
      isTryonEnabled: existing.isTryonEnabled,
      tryonFlatAssetUrl: existing.tryonFlatAssetUrl,
      tryonFlatAspectRatio: meta?.tryon_flat_aspect_ratio ?? null,
      variantFlatPreviewUrls: existing.variants.map((v) => v.tryonFlatPreviewUrl),
      licenseExpiresAt: meta?.license_expires_at ?? null,
    });

    await db.query(
      `UPDATE products
       SET status = $2,
           is_active = TRUE,
           updated_at = NOW()
       WHERE id = $1`,
      [existing.id, ProductStatus.PUBLISHED],
    );

    const updated = await this.getAdminProductByIdOrSlug(existing.id);
    this.publishedSnapshot = null;
    await this.meili.syncProducts([updated]);
    await this.invalidateStorefrontCaches([updated.slug]);
    return updated;
  }

  public async updateAdminProduct(
    idOrSlug: string,
    input: UpdateAdminProductInput,
  ): Promise<ProductSpuDto> {
    const existing = await this.getAdminProductByIdOrSlug(idOrSlug);
    const db = await this.dbService.getClient();

    let categoryId = input.categoryId ?? existing.categoryId;
    if (!input.categoryId && input.categorySlug) {
      const catRes = await db.query<{ id: string }>(
        'SELECT id FROM categories WHERE slug = $1',
        [input.categorySlug],
      );
      if (catRes.rows[0]?.id) {
        categoryId = catRes.rows[0].id;
      }
    }

    const fabricWeightNum =
      input.fabricWeight !== undefined
        ? Number.parseFloat(String(input.fabricWeight)) || 200
        : Number.parseFloat(existing.fabricWeight) || 200;

    const nextStatus =
      input.status ??
      (input.isActive === false
        ? ProductStatus.ARCHIVED
        : input.isActive === true && existing.status === ProductStatus.ARCHIVED
          ? ProductStatus.PUBLISHED
          : existing.status);
    const nextIsActive =
      input.isActive !== undefined
        ? Boolean(input.isActive)
        : nextStatus !== ProductStatus.ARCHIVED;

    const currentMetaRes = await db.query<{
      tryon_flat_aspect_ratio: string | null;
      license_id: string | null;
      license_expires_at: string | Date | null;
      outfit_slot: string | null;
      gender_affinity: string | null;
      fabric_closeup_url: string | null;
      fabric_composition_vi: string | null;
      accessory_cutout_url: string | null;
      physical_width_cm: number | string | null;
      fit_code: string | null;
      size_measurements_override_jsonb: SizeMeasurementRow[] | string | null;
    }>(
      `SELECT tryon_flat_aspect_ratio, license_id, license_expires_at,
              outfit_slot, gender_affinity, fabric_closeup_url,
              fabric_composition_vi, accessory_cutout_url, physical_width_cm,
              fit_code, size_measurements_override_jsonb
       FROM products
       WHERE id = $1
       LIMIT 1`,
      [existing.id],
    );
    const currentMeta = currentMetaRes.rows[0];
    const nextFitCode =
      input.fitCode !== undefined
        ? (input.fitCode?.trim() || null)
        : (currentMeta?.fit_code ?? null);
    const nextSizeOverrideRows =
      input.sizeMeasurementsOverride !== undefined
        ? normalizeProductSizeOverrideRows(input.sizeMeasurementsOverride)
        : normalizeProductSizeOverrideRows(currentMeta?.size_measurements_override_jsonb);
    const nextOutfitSlot =
      input.outfitSlot !== undefined
        ? input.outfitSlot
        : (currentMeta?.outfit_slot ?? null);
    const nextGenderAffinity =
      input.genderAffinity !== undefined
        ? (input.genderAffinity ?? GenderAffinity.MALE)
        : (currentMeta?.gender_affinity ?? GenderAffinity.MALE);
    const nextFabricCloseupUrl =
      input.fabricCloseupUrl !== undefined
        ? (input.fabricCloseupUrl?.trim() || null)
        : (currentMeta?.fabric_closeup_url ?? null);
    const nextFabricCompositionVi =
      input.fabricCompositionVi !== undefined
        ? (input.fabricCompositionVi?.trim().slice(0, 240) || null)
        : (currentMeta?.fabric_composition_vi ?? null);
    const nextAccessoryCutoutUrl =
      input.accessoryCutoutUrl !== undefined
        ? (input.accessoryCutoutUrl?.trim() || null)
        : (currentMeta?.accessory_cutout_url ?? null);
    const nextPhysicalWidthCm =
      input.physicalWidthCm !== undefined
        ? (input.physicalWidthCm !== null ? Number(input.physicalWidthCm) : null)
        : (currentMeta?.physical_width_cm !== null &&
          currentMeta?.physical_width_cm !== undefined
            ? Number(currentMeta.physical_width_cm)
            : null);

    const nextIsTryonEnabled =
      input.isTryonEnabled !== undefined
        ? input.isTryonEnabled
        : input.allowTryon !== undefined
          ? input.allowTryon
          : existing.isTryonEnabled;
    const nextTryonFlatAssetUrl =
      input.tryonFlatAssetUrl !== undefined
        ? input.tryonFlatAssetUrl
        : existing.tryonFlatAssetUrl;
    const nextModel3dUrl =
      input.model3dUrl !== undefined
        ? validateSafeModel3dGlbUrl(input.model3dUrl, {
            nodeEnv: this.config.nodeEnv,
            minioPublicBaseUrl: this.config.infra.minioPublicBaseUrl,
            mediaServiceUrl: this.config.infra.mediaServiceUrl,
            storefrontUrl: this.config.infra.storefrontUrl,
          })
        : (existing.model3dUrl ?? null);
    const nextTryonFlatAspectRatio =
      input.tryonFlatAspectRatio !== undefined
        ? input.tryonFlatAspectRatio
        : (currentMeta?.tryon_flat_aspect_ratio ?? null);
    const nextLicenseId =
      input.licenseId !== undefined ? input.licenseId : (currentMeta?.license_id ?? null);
    const nextLicenseExpiresAt =
      input.licenseExpiresAt !== undefined
        ? input.licenseExpiresAt
        : input.ngayHetHan !== undefined
          ? input.ngayHetHan
          : (currentMeta?.license_expires_at ?? null);

    if (nextStatus === ProductStatus.PUBLISHED) {
      this.assertReadyForPublish({
        isTryonEnabled: nextIsTryonEnabled,
        tryonFlatAssetUrl: nextTryonFlatAssetUrl,
        tryonFlatAspectRatio: nextTryonFlatAspectRatio,
        variantFlatPreviewUrls: existing.variants.map((v) => v.tryonFlatPreviewUrl),
        licenseExpiresAt: nextLicenseExpiresAt,
      });
    }

    let nextBrandId: string | null = existing.brandId ?? null;
    let nextProductLineId: string | null = existing.productLineId ?? null;
    let nextBrandName: string = input.brandName?.trim() || existing.brandName;

    if (input.productLineId !== undefined) {
      if (input.productLineId === null || input.productLineId.trim() === '') {
        nextProductLineId = null;
      } else {
        const candidateLineId = input.productLineId.trim();
        if (!isValidUuid(candidateLineId)) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: `productLineId "${candidateLineId}" không phải UUID hợp lệ.`,
          });
        }
        const lineRes = await db.query<{
          id: string;
          brand_id: string;
          brand_name: string;
        }>(
          `SELECT pl.id, pl.brand_id, b.name AS brand_name
           FROM brand_product_lines pl
           JOIN brands b ON b.id = pl.brand_id
           WHERE pl.id = $1::uuid`,
          [candidateLineId],
        );
        const lineRow = lineRes.rows[0];
        if (!lineRow) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: `Dòng sản phẩm "${candidateLineId}" không tồn tại.`,
          });
        }
        if (input.brandId && input.brandId.trim() && input.brandId.trim() !== lineRow.brand_id) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: 'productLineId không thuộc thương hiệu brandId đã chọn.',
          });
        }
        nextProductLineId = lineRow.id;
        nextBrandId = lineRow.brand_id;
        nextBrandName = input.brandName?.trim() || lineRow.brand_name;
      }
    }

    if (input.brandId !== undefined && input.productLineId === undefined) {
      if (input.brandId === null || input.brandId.trim() === '') {
        nextBrandId = null;
        nextProductLineId = null;
      } else {
        const candidateBrandId = input.brandId.trim();
        if (!isValidUuid(candidateBrandId)) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: `brandId "${candidateBrandId}" không phải UUID hợp lệ.`,
          });
        }
        const brandRes = await db.query<{ id: string; name: string }>(
          'SELECT id, name FROM brands WHERE id = $1::uuid',
          [candidateBrandId],
        );
        const brandRow = brandRes.rows[0];
        if (!brandRow) {
          throw new BadRequestException({
            code: ErrorCode.VALIDATION_ERROR,
            message: `Thương hiệu "${candidateBrandId}" không tồn tại.`,
          });
        }
        if (nextBrandId !== brandRow.id) {
          nextProductLineId = null;
        }
        nextBrandId = brandRow.id;
        nextBrandName = input.brandName?.trim() || brandRow.name;
      }
    }

    const nextPackQty =
      input.packQty !== undefined
        ? (input.packQty !== null ? Math.max(1, Math.trunc(input.packQty)) : 1)
        : (existing.packQty ?? 1);
    const nextVolumeMl =
      input.volumeMl !== undefined
        ? (input.volumeMl !== null ? Math.max(1, Math.trunc(input.volumeMl)) : null)
        : (existing.volumeMl ?? null);
    const nextWarrantyPolicy =
      input.warrantyPolicy !== undefined
        ? (input.warrantyPolicy?.trim() || 'WARRANTY_365D')
        : (existing.warrantyPolicy ?? 'WARRANTY_365D');
    const nextWarrantyDays =
      input.warrantyDays !== undefined && input.warrantyDays !== null
        ? Math.max(0, Math.trunc(input.warrantyDays))
        : nextWarrantyPolicy === 'NONE'
          ? 0
          : (existing.warrantyDays ?? 365);
    const nextExchangePolicy =
      input.exchangePolicy !== undefined
        ? (input.exchangePolicy?.trim() || 'EXCHANGE_14D_FULL')
        : (existing.exchangePolicy ?? 'EXCHANGE_14D_FULL');

    await db.query(
      `UPDATE products SET
         category_id = $2,
         name = $3,
         subtitle = $4,
         description = $5,
         fabric_composition = $6,
         fit_type = $7,
         stretch_level = $8,
         fabric_weight = $9,
         gender = $10,
         is_tryon_enabled = $11,
         tryon_garment_category = $12,
         tryon_flat_asset_url = $13,
         fit_calibration_note = $14,
         status = $15,
         is_active = $16,
         size_chart_id = $17,
         occasion_slugs = $18::jsonb,
         season_slugs = $19::jsonb,
         seo_title = $20,
         seo_description = $21,
         og_image_url = $22,
         tryon_flat_aspect_ratio = $23,
         license_id = $24,
         license_expires_at = $25::timestamptz,
         brand_id = $26::uuid,
         product_line_id = $27::uuid,
         brand_name = $28,
         outfit_slot = $29,
         gender_affinity = $30,
         fabric_closeup_url = $31,
         fabric_composition_vi = $32,
         accessory_cutout_url = $33,
         physical_width_cm = $34,
         model_3d_url = $35,
         pack_qty = $36,
         volume_ml = $37,
         warranty_policy = $38,
         warranty_days = $39,
         exchange_policy = $40,
         fit_code = $41,
         size_measurements_override_jsonb = $42::jsonb,
         updated_at = NOW()
       WHERE id = $1`,
      [
        existing.id,
        categoryId,
        input.name ?? existing.name,
        input.subtitle !== undefined ? input.subtitle : (existing.subtitle ?? null),
        input.description ?? existing.description,
        input.fabricComposition ?? existing.fabricComposition,
        input.fitType ?? existing.fitType,
        input.stretchLevel ?? existing.stretchLevel,
        fabricWeightNum,
        input.gender ?? existing.gender,
        nextIsTryonEnabled,
        input.tryonGarmentCategory ?? existing.tryonGarmentCategory,
        nextTryonFlatAssetUrl,
        input.fitCalibrationNote !== undefined
          ? input.fitCalibrationNote
          : existing.fitCalibrationNote,
        nextStatus,
        nextIsActive,
        input.sizeChartId !== undefined ? input.sizeChartId : existing.sizeChartId,
        JSON.stringify(input.occasionSlugs ?? existing.occasionSlugs),
        JSON.stringify(input.seasonSlugs ?? existing.seasonSlugs),
        input.seoTitle !== undefined ? input.seoTitle : (existing.seoTitle ?? null),
        input.seoDescription !== undefined
          ? input.seoDescription
          : (existing.seoDescription ?? null),
        input.ogImageUrl !== undefined ? input.ogImageUrl : (existing.ogImageUrl ?? null),
        nextTryonFlatAspectRatio,
        nextLicenseId,
        nextLicenseExpiresAt
          ? nextLicenseExpiresAt instanceof Date
            ? nextLicenseExpiresAt.toISOString()
            : String(nextLicenseExpiresAt)
          : null,
        nextBrandId,
        nextProductLineId,
        nextBrandName,
        nextOutfitSlot,
        nextGenderAffinity,
        nextFabricCloseupUrl,
        nextFabricCompositionVi,
        nextAccessoryCutoutUrl,
        nextPhysicalWidthCm,
        nextModel3dUrl,
        nextPackQty,
        nextVolumeMl,
        nextWarrantyPolicy,
        nextWarrantyDays,
        nextExchangePolicy,
        nextFitCode,
        nextSizeOverrideRows ? JSON.stringify(nextSizeOverrideRows) : null,
      ],
    );

    if (
      input.basePriceVnd !== undefined ||
      input.salePriceVnd !== undefined ||
      input.costPriceVnd !== undefined
    ) {
      const targetVarIds = input.variantId
        ? [input.variantId]
        : existing.variants.map((v) => v.id);
      if (targetVarIds.length > 0) {
        await db.query(
          `UPDATE skus SET
             base_price_vnd = CASE WHEN $2::boolean THEN $3::int ELSE base_price_vnd END,
             sale_price_vnd = CASE WHEN $4::boolean THEN $5::int ELSE sale_price_vnd END,
             cost_price_vnd = CASE WHEN $6::boolean THEN $7::int ELSE cost_price_vnd END
           WHERE variant_id = ANY($1::uuid[])`,
          [
            targetVarIds,
            input.basePriceVnd !== undefined,
            input.basePriceVnd !== undefined ? Math.max(0, Math.round(input.basePriceVnd)) : 0,
            input.salePriceVnd !== undefined,
            input.salePriceVnd !== undefined && input.salePriceVnd !== null
              ? Math.max(0, Math.round(input.salePriceVnd))
              : null,
            input.costPriceVnd !== undefined,
            input.costPriceVnd !== undefined ? Math.max(0, Math.round(input.costPriceVnd)) : 0,
          ],
        );
        const minRes = await db.query<{ min_eff: number | string | null }>(
          `SELECT MIN(COALESCE(s.sale_price_vnd, s.base_price_vnd))::int AS min_eff
           FROM skus s
           JOIN product_variants v ON v.id = s.variant_id
           WHERE v.product_id = $1`,
          [existing.id],
        );
        if (minRes.rows[0]?.min_eff !== null && minRes.rows[0]?.min_eff !== undefined) {
          await db.query('UPDATE products SET min_price_vnd = $2 WHERE id = $1', [
            existing.id,
            Number(minRes.rows[0].min_eff),
          ]);
        }
      }
    }

    if (input.mediaAttach) {
      await this.attachProductMedia(existing.id, input.mediaAttach);
    } else if (
      input.lookbookMainUrl !== undefined ||
      input.rackFrontAssetId !== undefined ||
      input.rackFrontUrl !== undefined ||
      input.rackBackAssetId !== undefined ||
      input.rackBackUrl !== undefined ||
      input.tryonFlatAssetUrl !== undefined
    ) {
      const targetVariantId =
        input.variantId ?? existing.variants[0]?.id ?? null;
      if (targetVariantId) {
        await db.query(
          `UPDATE product_variants SET
             lookbook_main_url = COALESCE($2, lookbook_main_url),
             rack_front_asset_id = COALESCE($3, rack_front_asset_id),
             rack_front_url = COALESCE($4, rack_front_url),
             tryon_flat_preview_url = COALESCE($5, tryon_flat_preview_url),
             rack_back_asset_id = COALESCE($6, rack_back_asset_id),
             rack_back_url = COALESCE($7, rack_back_url)
           WHERE id = $1`,
          [
            targetVariantId,
            input.lookbookMainUrl ?? null,
            input.rackFrontAssetId ?? null,
            input.rackFrontUrl ?? null,
            input.tryonFlatAssetUrl ?? null,
            input.rackBackAssetId ?? null,
            input.rackBackUrl ?? null,
          ],
        );
      }
    }

    const updated = await this.getAdminProductByIdOrSlug(existing.id);
    await this.meili.syncProducts([updated]);
    await this.invalidateStorefrontCaches([updated.slug]);
    return updated;
  }

  public async addProductVariant(
    productIdOrSlug: string,
    input: AddProductVariantInput,
  ): Promise<{
    productId: string;
    productSlug: string;
    slug: string;
    variant: ProductVariantDto;
    sku: SkuDto;
    skus: SkuDto[];
    product: ProductSpuDto;
  }> {
    const product = await this.getAdminProductByIdOrSlug(productIdOrSlug);
    const db = await this.dbService.getClient();

    const colorName = input.colorName.trim();
    const colorHex = (input.colorHex?.trim() || '#1C1410').toUpperCase();
    const variantColorFamily =
      input.colorFamily?.trim() || normalizeColorFamily(colorName).label;

    const skuInputs =
      input.skus && input.skus.length > 0
        ? input.skus
        : [
            {
              sku: input.sku,
              skuCode: input.skuCode,
              size: input.size,
              sizeCode: input.sizeCode,
              priceVnd: input.priceVnd,
              basePriceVnd: input.basePriceVnd,
              salePriceVnd: input.salePriceVnd,
              costPriceVnd: input.costPriceVnd,
              barcode: input.barcode,
              weightGrams: input.weightGrams,
              isActive: input.isActive,
              inStock: input.inStock,
              isReturnable: input.isReturnable,
              supplierId: input.supplierId,
            },
          ];

    let targetVariantId: string | null = null;
    if (input.variantId && isValidUuid(input.variantId)) {
      const existingVar = product.variants.find((v) => v.id === input.variantId);
      if (!existingVar) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: `Variant "${input.variantId}" does not belong to product "${product.id}"`,
        });
      }
      targetVariantId = existingVar.id;
    } else {
      const matchedVar = product.variants.find(
        (v) =>
          v.colorName.trim().toLowerCase() === colorName.toLowerCase() &&
          v.colorHex.trim().toUpperCase() === colorHex,
      );
      if (matchedVar) {
        targetVariantId = matchedVar.id;
      }
    }

    const createdSkuIds: string[] = [];

    await db.transaction(async (tx) => {
      if (!targetVariantId) {
        targetVariantId = randomUUID();
        await tx.query(
          `INSERT INTO product_variants (
             id, product_id, color_name, color_family, color_hex, lookbook_main_url,
             tryon_flat_preview_url, rack_front_url, rack_back_url
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            targetVariantId,
            product.id,
            colorName,
            variantColorFamily,
            colorHex,
            input.lookbookMainUrl ?? product.variants[0]?.lookbookMainUrl ?? null,
            input.tryonFlatPreviewUrl ?? product.tryonFlatAssetUrl ?? null,
            input.rackFrontUrl ?? null,
            input.rackBackUrl ?? null,
          ],
        );
      } else if (
        input.lookbookMainUrl !== undefined ||
        input.tryonFlatPreviewUrl !== undefined ||
        input.rackFrontUrl !== undefined ||
        input.rackBackUrl !== undefined
      ) {
        await tx.query(
          `UPDATE product_variants SET
             lookbook_main_url = COALESCE($2, lookbook_main_url),
             tryon_flat_preview_url = COALESCE($3, tryon_flat_preview_url),
             rack_front_url = COALESCE($4, rack_front_url),
             rack_back_url = COALESCE($5, rack_back_url)
           WHERE id = $1`,
          [
            targetVariantId,
            input.lookbookMainUrl?.trim() || null,
            input.tryonFlatPreviewUrl?.trim() || null,
            input.rackFrontUrl?.trim() || null,
            input.rackBackUrl?.trim() || null,
          ],
        );
      }

      const preparedSkus = skuInputs.map((s) => {
        const sizeCode = (s.sizeCode ?? s.size ?? SizeCode.M) as SizeCode;
        const isActive = s.isActive ?? true;
        const skuId = randomUUID();
        const skuCode =
          (s.skuCode ?? s.sku)?.trim() ||
          `AT-${product.id.slice(0, 6).toUpperCase()}-${sizeCode}-${skuId.slice(0, 4).toUpperCase()}`;
        return {
          skuId,
          skuCode,
          sizeCode,
          basePriceVnd: Number(s.basePriceVnd ?? s.priceVnd ?? product.minPriceVnd ?? 1_950_000),
          salePriceVnd:
            s.salePriceVnd !== undefined && s.salePriceVnd !== null ? Number(s.salePriceVnd) : null,
          costPriceVnd: Number(s.costPriceVnd ?? 0),
          supplierId: s.supplierId && isValidUuid(s.supplierId) ? s.supplierId : null,
          barcode: s.barcode ?? null,
          weightGrams: Number(s.weightGrams ?? 350),
          inStock: s.inStock ?? isActive,
          isActive,
          isReturnable: s.isReturnable ?? true,
        };
      });

      const seenCodes = new Set<string>();
      for (const s of preparedSkus) {
        const upper = s.skuCode.toUpperCase();
        if (seenCodes.has(upper)) {
          throw new ConflictException({
            code: ErrorCode.CONFLICT,
            message: `SKU code "${s.skuCode}" already exists`,
          });
        }
        seenCodes.add(upper);
      }

      if (preparedSkus.length > 0) {
        const dupRes = await tx.query<{ sku_code: string }>(
          'SELECT sku_code FROM skus WHERE UPPER(sku_code) = ANY($1::text[])',
          [Array.from(seenCodes)],
        );
        if (dupRes.rows.length > 0) {
          const dupSet = new Set(dupRes.rows.map((r) => r.sku_code.toUpperCase()));
          const conflictCode =
            preparedSkus.find((s) => dupSet.has(s.skuCode.toUpperCase()))?.skuCode ??
            dupRes.rows[0].sku_code;
          throw new ConflictException({
            code: ErrorCode.CONFLICT,
            message: `SKU code "${conflictCode}" already exists`,
          });
        }

        await tx.query(
          `INSERT INTO skus (
             id, variant_id, sku_code, size_code, base_price_vnd, sale_price_vnd,
             cost_price_vnd, supplier_id, barcode, weight_grams, in_stock, is_active, is_returnable,
             color_family, color_hex
           )
           SELECT u.id, $1::uuid, u.sku_code, u.size_code, u.base_price_vnd, u.sale_price_vnd,
                  u.cost_price_vnd, u.supplier_id, u.barcode, u.weight_grams, u.in_stock, u.is_active, u.is_returnable,
                  $2, $3
           FROM unnest(
             $4::uuid[], $5::text[], $6::text[], $7::bigint[], $8::bigint[],
             $9::bigint[], $10::uuid[], $11::text[], $12::int[], $13::boolean[], $14::boolean[], $15::boolean[]
           ) AS u(id, sku_code, size_code, base_price_vnd, sale_price_vnd, cost_price_vnd, supplier_id, barcode, weight_grams, in_stock, is_active, is_returnable)`,
          [
            targetVariantId,
            variantColorFamily,
            colorHex,
            preparedSkus.map((s) => s.skuId),
            preparedSkus.map((s) => s.skuCode),
            preparedSkus.map((s) => s.sizeCode),
            preparedSkus.map((s) => s.basePriceVnd),
            preparedSkus.map((s) => s.salePriceVnd),
            preparedSkus.map((s) => s.costPriceVnd),
            preparedSkus.map((s) => s.supplierId),
            preparedSkus.map((s) => s.barcode),
            preparedSkus.map((s) => s.weightGrams),
            preparedSkus.map((s) => s.inStock),
            preparedSkus.map((s) => s.isActive),
            preparedSkus.map((s) => s.isReturnable),
          ],
        );
        createdSkuIds.push(...preparedSkus.map((s) => s.skuId));
      }

      const siblingSkus = await tx.query<{
        base_price_vnd: number;
        sale_price_vnd: number | null;
        in_stock: boolean;
      }>(
        `SELECT s.base_price_vnd, s.sale_price_vnd, s.in_stock
         FROM skus s
         JOIN product_variants v ON v.id = s.variant_id
         WHERE v.product_id = $1`,
        [product.id],
      );

      const minPrice = siblingSkus.rows.reduce((min, row) => {
        const eff =
          row.sale_price_vnd !== null && row.sale_price_vnd !== undefined
            ? Number(row.sale_price_vnd)
            : Number(row.base_price_vnd);
        return Math.min(min, eff);
      }, Number.MAX_SAFE_INTEGER);

      const inStockCount = siblingSkus.rows.filter((r) => r.in_stock).length;
      const stockSummary =
        inStockCount === 0
          ? StockStatusSummary.OUT_OF_STOCK
          : inStockCount <= 2
            ? StockStatusSummary.LOW_STOCK
            : StockStatusSummary.IN_STOCK;

      await tx.query(
        `UPDATE products SET
           min_price_vnd = $2,
           stock_status_summary = $3,
           updated_at = NOW()
         WHERE id = $1`,
        [
          product.id,
          minPrice === Number.MAX_SAFE_INTEGER ? product.minPriceVnd : minPrice,
          stockSummary,
        ],
      );
    });

    const updatedProduct = await this.getAdminProductByIdOrSlug(product.id);
    await this.meili.syncProducts([updatedProduct]);
    await this.invalidateStorefrontCaches([updatedProduct.slug]);

    const variant =
      updatedProduct.variants.find((v) => v.id === targetVariantId) ??
      updatedProduct.variants[0];
    const createdSkus = variant.skus.filter((s) => createdSkuIds.includes(s.id));
    const firstSku = createdSkus[0] ?? variant.skus[variant.skus.length - 1];

    return {
      productId: updatedProduct.id,
      productSlug: updatedProduct.slug,
      slug: updatedProduct.slug,
      variant,
      sku: firstSku,
      skus: createdSkus,
      product: updatedProduct,
    };
  }

  public async archiveProduct(
    idOrSlug: string,
    correlationId?: string,
    traceparent?: string,
  ): Promise<{
    archived: true;
    deleted: true;
    id: string;
    productId: string;
    slug: string;
    productSlug: string;
    status: ProductStatus;
    isActive: false;
    product: ProductSpuDto;
  }> {
    const existing = await this.getAdminProductByIdOrSlug(idOrSlug);
    const db = await this.dbService.getClient();

    await db.query(
      `UPDATE products
       SET status = $2,
           is_active = FALSE,
           updated_at = NOW()
       WHERE id = $1`,
      [existing.id, ProductStatus.ARCHIVED],
    );

    const updated = await this.getAdminProductByIdOrSlug(existing.id);
    await this.meili.syncProducts([updated]);
    await this.invalidateStorefrontCaches([updated.slug]);
    void this.triggerStorefrontRevalidate(
      [updated.slug],
      correlationId,
      traceparent,
    );

    return {
      archived: true,
      deleted: true,
      id: updated.id,
      productId: updated.id,
      slug: updated.slug,
      productSlug: updated.slug,
      status: ProductStatus.ARCHIVED,
      isActive: false,
      product: updated,
    };
  }

  public async attachProductMedia(
    productIdOrSlug: string,
    input: AttachProductMediaInput,
    correlationId?: string,
    traceparent?: string,
  ): Promise<{
    attached: true;
    productId: string;
    productSlug: string;
    slug: string;
    variantId: string | null;
    slot: string;
    url: string | null;
    assetId: string | null;
    product: ProductSpuDto;
  }> {
    const product = await this.getAdminProductByIdOrSlug(productIdOrSlug);
    const db = await this.dbService.getClient();

    const url = (input.url ?? input.mediaUrl ?? input.publicUrl ?? '').trim() || null;
    const assetId = input.assetId?.trim() || null;
    if (!url && !assetId) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Either url (mediaUrl/publicUrl) or assetId is required to attach media',
      });
    }

    let targetVariant = product.variants[0] ?? null;
    if (input.variantId) {
      const foundVar = product.variants.find((v) => v.id === input.variantId);
      if (!foundVar) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: `Variant "${input.variantId}" does not belong to product "${product.id}"`,
        });
      }
      targetVariant = foundVar;
    }

    const rawKind = (
      input.slot ??
      input.role ??
      input.mediaType ??
      input.assetType ??
      'LOOKBOOK_MAIN'
    )
      .trim()
      .toUpperCase();

    const normalizedSlot:
      | 'LOOKBOOK_MAIN'
      | 'RACK_FRONT'
      | 'RACK_BACK'
      | 'STUDIO_LAYER'
      | 'TRYON_FLAT' =
      rawKind === 'RACK_FRONT' || rawKind === 'RACK_CUTOUT_2_3'
        ? 'RACK_FRONT'
        : rawKind === 'RACK_BACK'
          ? 'RACK_BACK'
          : rawKind === 'STUDIO_LAYER' || rawKind === 'STUDIO_LAYER_2_3'
            ? 'STUDIO_LAYER'
            : rawKind === 'TRYON_FLAT' || rawKind === 'TRYON_FLAT_3_4'
              ? 'TRYON_FLAT'
              : 'LOOKBOOK_MAIN';

    await db.transaction(async (tx) => {
      if (targetVariant) {
        const mergedSpec = input.spatialMetadata
          ? {
              ...(targetVariant.layerSpecJsonb ?? {}),
              ...input.spatialMetadata,
            }
          : (targetVariant.layerSpecJsonb ?? {});

        if (normalizedSlot === 'RACK_FRONT') {
          await tx.query(
            `UPDATE product_variants SET
               rack_front_asset_id = COALESCE($2, rack_front_asset_id),
               rack_front_url = COALESCE($3, rack_front_url),
               layer_spec_jsonb = $4::jsonb
             WHERE id = $1`,
            [targetVariant.id, assetId, url, JSON.stringify(mergedSpec)],
          );
        } else if (normalizedSlot === 'RACK_BACK') {
          await tx.query(
            `UPDATE product_variants SET
               rack_back_asset_id = COALESCE($2, rack_back_asset_id),
               rack_back_url = COALESCE($3, rack_back_url)
             WHERE id = $1`,
            [targetVariant.id, assetId, url],
          );
        } else if (normalizedSlot === 'STUDIO_LAYER') {
          await tx.query(
            `UPDATE product_variants SET
               studio_layer_asset_id = COALESCE($2, studio_layer_asset_id),
               studio_layer_url = COALESCE($3, studio_layer_url),
               layer_spec_jsonb = $4::jsonb
             WHERE id = $1`,
            [targetVariant.id, assetId, url, JSON.stringify(mergedSpec)],
          );
        } else if (normalizedSlot === 'TRYON_FLAT') {
          await tx.query(
            `UPDATE product_variants SET
               tryon_flat_preview_url = COALESCE($2, tryon_flat_preview_url)
             WHERE id = $1`,
            [targetVariant.id, url],
          );
        } else {
          if (url && input.setAsPrimary !== false) {
            await tx.query(
              `UPDATE product_variants SET
                 lookbook_main_url = $2
               WHERE id = $1`,
              [targetVariant.id, url],
            );
          }
        }
      }

      if (normalizedSlot === 'TRYON_FLAT' && url) {
        await tx.query(
          `UPDATE products SET
             tryon_flat_asset_url = $2,
             is_tryon_enabled = TRUE,
             tryon_garment_category = CASE
               WHEN tryon_garment_category = 'NONE' THEN 'UPPER'
               ELSE tryon_garment_category
             END,
             updated_at = NOW()
           WHERE id = $1`,
          [product.id, url],
        );
      } else {
        await tx.query('UPDATE products SET updated_at = NOW() WHERE id = $1', [
          product.id,
        ]);
      }

      if (url) {
        await tx.query(
          `INSERT INTO product_media (
             id, product_id, variant_id, media_type, url, object_key, sort_order
           ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            randomUUID(),
            product.id,
            targetVariant?.id ?? null,
            normalizedSlot,
            url,
            input.objectKey ?? assetId ?? null,
            Number(input.sortOrder ?? 0),
          ],
        );
      }
    });

    const updated = await this.getAdminProductByIdOrSlug(product.id);
    await this.meili.syncProducts([updated]);
    await this.invalidateStorefrontCaches([updated.slug]);
    void this.triggerStorefrontRevalidate(
      [updated.slug],
      correlationId,
      traceparent,
    );

    return {
      attached: true,
      productId: updated.id,
      productSlug: updated.slug,
      slug: updated.slug,
      variantId: targetVariant?.id ?? null,
      slot: normalizedSlot,
      url,
      assetId,
      product: updated,
    };
  }

  public async getAdminSkuByIdOrCode(idOrCode: string): Promise<{
    sku: SkuDto;
    product: ProductSpuDto;
    productId: string;
    productSlug: string;
  }> {
    const db = await this.dbService.getClient();
    const isUuid = isValidUuid(idOrCode);
    const found = await db.query<{ id: string; product_id: string }>(
      `SELECT s.id, v.product_id
       FROM skus s
       JOIN product_variants v ON v.id = s.variant_id
       WHERE ${isUuid ? 's.id = $1' : 's.sku_code = $1'}
       LIMIT 1`,
      [idOrCode],
    );
    const row = found.rows[0];
    if (!row) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `SKU "${idOrCode}" not found`,
      });
    }
    const product = await this.getAdminProductByIdOrSlug(row.product_id);
    const sku = product.variants.flatMap((v) => v.skus).find((s) => s.id === row.id);
    if (!sku) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `SKU "${idOrCode}" not found`,
      });
    }
    return { sku, product, productId: product.id, productSlug: product.slug };
  }

  public async updateAdminSku(
    idOrCode: string,
    input: UpdateAdminSkuInput,
  ): Promise<{
    sku: SkuDto;
    beforeSku: SkuDto;
    product: ProductSpuDto;
    productId: string;
    productSlug: string;
  }> {
    const db = await this.dbService.getClient();
    const isUuid = isValidUuid(idOrCode);

    const found = await db.query<SkuRow & { product_id: string }>(
      `SELECT s.*, v.product_id
       FROM skus s
       JOIN product_variants v ON v.id = s.variant_id
       WHERE ${isUuid ? 's.id = $1' : 's.sku_code = $1'}`,
      [idOrCode],
    );
    const current = found.rows[0];
    if (!current) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `SKU "${idOrCode}" not found`,
      });
    }

    const oldEffectivePrice =
      current.sale_price_vnd !== null && current.sale_price_vnd !== undefined
        ? Number(current.sale_price_vnd)
        : Number(current.base_price_vnd);

    const beforeSku: SkuDto & { isActive?: boolean; status?: 'ACTIVE' | 'INACTIVE' } = {
      id: current.id,
      variantId: current.variant_id,
      skuCode: current.sku_code,
      sizeCode: current.size_code,
      basePriceVnd: Number(current.base_price_vnd),
      salePriceVnd: oldEffectivePrice,
      costPriceVnd: Number(current.cost_price_vnd),
      weightGrams: Number(current.weight_grams),
      inStock: Boolean(current.in_stock),
      isReturnable: Boolean(current.is_returnable),
      isActive: current.is_active !== false,
      status: current.is_active !== false ? 'ACTIVE' : 'INACTIVE',
    };

    const nextBase = input.basePriceVnd ?? Number(current.base_price_vnd);
    const nextSale =
      input.salePriceVnd !== undefined
        ? input.salePriceVnd
        : current.sale_price_vnd;
    const nextCost = input.costPriceVnd ?? Number(current.cost_price_vnd);
    const nextIsActive =
      input.isActive !== undefined
        ? input.isActive
        : input.status !== undefined
          ? input.status === 'ACTIVE'
          : current.is_active !== false;
    const nextInStock = nextIsActive
      ? (input.inStock ?? Boolean(current.in_stock))
      : false;
    const nextWeight = input.weightGrams ?? Number(current.weight_grams);
    const nextReturnable = input.isReturnable ?? Boolean(current.is_returnable);
    const newEffectivePrice =
      nextSale !== null && nextSale !== undefined ? Number(nextSale) : Number(nextBase);

    let droppedPayload: {
      productId: string;
      productSlug: string;
      productName: string;
      skuId: string;
      skuCode: string;
      previousPriceVnd: number;
      newPriceVnd: number;
      dropPct: number;
      imageUrl: string | null;
      droppedAt: string;
    } | null = null;

    await db.transaction(async (tx) => {
      await tx.query(
        `UPDATE skus SET
           base_price_vnd = $2,
           sale_price_vnd = $3,
           cost_price_vnd = $4,
           in_stock = $5,
           weight_grams = $6,
           is_returnable = $7,
           is_active = $8
         WHERE id = $1`,
        [
          current.id,
          nextBase,
          nextSale,
          nextCost,
          nextInStock,
          nextWeight,
          nextReturnable,
          nextIsActive,
        ],
      );

      // Recompute parent product min_price_vnd & stock_status_summary atomically inside the same TX
      const siblingSkus = await tx.query<{
        base_price_vnd: number;
        sale_price_vnd: number | null;
        in_stock: boolean;
      }>(
        `SELECT s.base_price_vnd, s.sale_price_vnd, s.in_stock
         FROM skus s
         JOIN product_variants v ON v.id = s.variant_id
         WHERE v.product_id = $1`,
        [current.product_id],
      );

      const minPrice = siblingSkus.rows.reduce((min, s) => {
        const eff =
          s.sale_price_vnd !== null && s.sale_price_vnd !== undefined
            ? Number(s.sale_price_vnd)
            : Number(s.base_price_vnd);
        return Math.min(min, eff);
      }, Number.MAX_SAFE_INTEGER);

      const inStockCount = siblingSkus.rows.filter((s) => s.in_stock).length;
      const stockSummary =
        inStockCount === 0
          ? StockStatusSummary.OUT_OF_STOCK
          : inStockCount <= 2
            ? StockStatusSummary.LOW_STOCK
            : StockStatusSummary.IN_STOCK;

      const updatedProdRowRes = await tx.query<{
        id: string;
        slug: string;
        name: string;
        og_image_url: string | null;
      }>(
        `UPDATE products SET
           min_price_vnd = $2,
           stock_status_summary = $3,
           updated_at = NOW()
         WHERE id = $1
         RETURNING id, slug, name, og_image_url`,
        [
          current.product_id,
          minPrice === Number.MAX_SAFE_INTEGER ? nextBase : minPrice,
          stockSummary,
        ],
      );

      // Stage 8: Emit catalog.price.dropped atomically inside the same TX when price drops
      if (newEffectivePrice > 0 && newEffectivePrice < oldEffectivePrice) {
        const prodMeta = updatedProdRowRes.rows[0];
        let fallbackImageUrl: string | null = prodMeta?.og_image_url ?? null;
        if (!fallbackImageUrl) {
          const variantImgRes = await tx.query<{ lookbook_main_url: string | null }>(
            `SELECT lookbook_main_url
             FROM product_variants
             WHERE product_id = $1
             ORDER BY id ASC
             LIMIT 1`,
            [current.product_id],
          );
          fallbackImageUrl = variantImgRes.rows[0]?.lookbook_main_url ?? null;
        }
        const dropPct =
          oldEffectivePrice > 0
            ? Math.round(((oldEffectivePrice - newEffectivePrice) / oldEffectivePrice) * 10000) /
              100
            : 0;
        droppedPayload = {
          productId: prodMeta?.id ?? current.product_id,
          productSlug: prodMeta?.slug ?? '',
          productName: prodMeta?.name ?? '',
          skuId: current.id,
          skuCode: current.sku_code,
          previousPriceVnd: Math.round(oldEffectivePrice),
          newPriceVnd: Math.round(newEffectivePrice),
          dropPct,
          imageUrl: fallbackImageUrl,
          droppedAt: new Date().toISOString(),
        };
        await insertOutboxEvent(tx, {
          aggregateType: 'product',
          aggregateId: droppedPayload.productId,
          eventType: EVENT_NAMES.CATALOG_PRICE_DROPPED,
          routingKey: EVENT_NAMES.CATALOG_PRICE_DROPPED,
          correlationId: randomUUID(),
          payload: droppedPayload,
        });
      }
    });

    const updatedProduct = await this.getAdminProductByIdOrSlug(
      current.product_id,
    );
    await this.invalidateStorefrontCaches([updatedProduct.slug]);
    await this.meili.syncProducts([updatedProduct]);

    if (droppedPayload && this.config.infra.notifyReviewServiceUrl) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1500);
      void fetch(`${this.config.infra.notifyReviewServiceUrl}/internal/notify/price-dropped`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-secret': this.config.infra.internalServiceSecret,
        },
        body: JSON.stringify(droppedPayload),
        signal: controller.signal,
      })
        .catch(() => undefined)
        .finally(() => clearTimeout(timer));
    }

    const updatedSkuBase = updatedProduct.variants
      .flatMap((v) => v.skus)
      .find((s) => s.id === current.id)!;
    const updatedSku = {
      ...updatedSkuBase,
      isActive: nextIsActive,
      status: nextIsActive ? ('ACTIVE' as const) : ('INACTIVE' as const),
    };

    return {
      sku: updatedSku,
      beforeSku,
      product: updatedProduct,
      productId: updatedProduct.id,
      productSlug: updatedProduct.slug,
    };
  }

  public async getSkusSnapshot(params: {
    skuIds?: string[];
    skuCodes?: string[];
  }): Promise<Array<Record<string, unknown>>> {
    const db = await this.dbService.getClient();
    const skuIds = (params.skuIds ?? []).filter((id) => isValidUuid(id));
    const skuCodes = params.skuCodes ?? [];

    if (skuIds.length === 0 && skuCodes.length === 0) {
      return [];
    }

    const clauses: string[] = [];
    const queryParams: unknown[] = [];
    if (skuIds.length > 0) {
      queryParams.push(skuIds);
      clauses.push(`s.id = ANY($${queryParams.length}::uuid[])`);
    }
    if (skuCodes.length > 0) {
      queryParams.push(skuCodes);
      clauses.push(`s.sku_code = ANY($${queryParams.length}::text[])`);
    }

    const res = await db.query<{
      id: string;
      sku_code: string;
      variant_id: string;
      product_id: string;
      product_name: string;
      product_slug: string;
      color_name: string;
      color_hex: string;
      size_code: string;
      base_price_vnd: number;
      sale_price_vnd: number | null;
      weight_grams: number;
      in_stock: boolean;
      is_returnable: boolean;
      lookbook_main_url: string | null;
    }>(
      `SELECT s.id, s.sku_code, s.variant_id, p.id AS product_id, p.name AS product_name,
              p.slug AS product_slug, v.color_name, v.color_hex, v.lookbook_main_url,
              s.size_code, s.base_price_vnd, s.sale_price_vnd, s.weight_grams,
              s.in_stock, s.is_returnable
       FROM skus s
       JOIN product_variants v ON v.id = s.variant_id
       JOIN products p ON p.id = v.product_id
       WHERE ${clauses.join(' OR ')}`,
      queryParams,
    );

    return res.rows.map((row) => {
      const effectivePrice =
        row.sale_price_vnd !== null && row.sale_price_vnd !== undefined
          ? Number(row.sale_price_vnd)
          : Number(row.base_price_vnd);
      return {
        skuId: row.id,
        skuCode: row.sku_code,
        variantId: row.variant_id,
        productId: row.product_id,
        productName: row.product_name,
        productSlug: row.product_slug,
        colorName: row.color_name,
        colorHex: row.color_hex,
        sizeCode: row.size_code,
        basePriceVnd: Number(row.base_price_vnd),
        salePriceVnd: effectivePrice,
        effectivePriceVnd: effectivePrice,
        weightGrams: Number(row.weight_grams),
        inStock: Boolean(row.in_stock),
        isReturnable: Boolean(row.is_returnable),
        imageUrl: row.lookbook_main_url,
      };
    });
  }

  public async handleMediaProcessed(
    input: MediaProcessedHookInput,
  ): Promise<{
    updated: boolean;
    productId?: string;
    productSlug?: string;
    slug?: string;
    variantId?: string;
  }> {
    const db = await this.dbService.getClient();
    let targetProductId = input.productId;
    let resolvedVariantId = input.variantId;

    let variant:
      | {
          id: string;
          product_id: string;
          layer_spec_jsonb: Record<string, unknown> | string | null;
        }
      | undefined;

    if (input.variantId && isValidUuid(input.variantId)) {
      const variantRes = await db.query<{
        id: string;
        product_id: string;
        layer_spec_jsonb: Record<string, unknown> | string | null;
      }>('SELECT id, product_id, layer_spec_jsonb FROM product_variants WHERE id = $1', [
        input.variantId,
      ]);
      variant = variantRes.rows[0];
    }

    if (!variant && input.assetId?.trim()) {
      const byAssetRes = await db.query<{
        id: string;
        product_id: string;
        layer_spec_jsonb: Record<string, unknown> | string | null;
      }>(
        `SELECT id, product_id, layer_spec_jsonb
         FROM product_variants
         WHERE rack_front_asset_id = $1
            OR rack_back_asset_id = $1
            OR studio_layer_asset_id = $1
         ORDER BY id ASC
         LIMIT 1`,
        [input.assetId.trim()],
      );
      variant = byAssetRes.rows[0];
    }

    if (variant) {
      targetProductId = variant.product_id;
      resolvedVariantId = variant.id;
      const mergedSpec = {
        ...parseJsonField<Record<string, unknown>>(variant.layer_spec_jsonb, {}),
        ...(input.spatialMetadata ?? {}),
      };

      await db.query(
        `UPDATE product_variants SET
           rack_front_asset_id = COALESCE($2, rack_front_asset_id),
           rack_front_url = COALESCE($3, rack_front_url),
           rack_back_url = COALESCE($4, rack_back_url),
           studio_layer_url = COALESCE($5, studio_layer_url),
           tryon_flat_preview_url = COALESCE($6, tryon_flat_preview_url),
           layer_spec_jsonb = $7::jsonb
         WHERE id = $1`,
        [
          variant.id,
          input.assetType === 'RACK_CUTOUT_2_3' ? input.assetId : null,
          input.rackFrontUrl ??
            (input.assetType === 'RACK_CUTOUT_2_3' ? input.publicUrl : null),
          input.rackBackUrl ?? null,
          input.studioLayerUrl ??
            (input.assetType === 'STUDIO_LAYER' ? input.publicUrl : null),
          input.flatAssetUrl ??
            (input.assetType === 'TRYON_FLAT_3_4' ? input.publicUrl : null),
          JSON.stringify(mergedSpec),
        ],
      );
    }

    if (targetProductId && isValidUuid(targetProductId)) {
      if (input.assetType === 'TRYON_FLAT_3_4' || input.flatAssetUrl) {
        await db.query(
          `UPDATE products SET
             tryon_flat_asset_url = COALESCE($2, tryon_flat_asset_url),
             updated_at = NOW()
           WHERE id = $1`,
          [targetProductId, input.flatAssetUrl ?? input.publicUrl ?? null],
        );
      }
      const updated = await this.getAdminProductByIdOrSlug(targetProductId);
      await this.invalidateStorefrontCaches([updated.slug]);
      await this.meili.syncProducts([updated]);
      return {
        updated: true,
        productId: updated.id,
        productSlug: updated.slug,
        slug: updated.slug,
        variantId: resolvedVariantId,
      };
    }

    return { updated: false };
  }

  // ==========================================================================
  // Phase 5: Cache Invalidation, On-Demand ISR, AI Lookbook Studio & Stock Sync
  // ==========================================================================

  private async invalidateStorefrontCaches(slugs: string[] = []): Promise<void> {
    this.publishedSnapshot = null;
    const patterns = [
      'bff:storefront:*',
      'bff:product:*',
      'bff:bootstrap:*',
      'bff:rack:*',
      'catalog:*',
    ];
    for (const pattern of patterns) {
      try {
        await this.redisClient.delByPattern(pattern);
      } catch {
        // Non-fatal if Redis is offline
      }
    }
    const directKeys = slugs.flatMap((slug) => [
      `bff:storefront:product:${slug}`,
      `bff:product:${slug}`,
    ]);
    if (directKeys.length > 0) {
      try {
        await this.redisClient.del(...directKeys);
      } catch {
        // Non-fatal if Redis is offline
      }
    }
  }

  private async triggerStorefrontRevalidate(
    slugs: string[],
    correlationId?: string,
    traceparent?: string,
  ): Promise<boolean> {
    const uniqueSlugs = Array.from(new Set(slugs.filter((s) => s.trim().length > 0)));
    const paths = ['/', '/bo-suu-tap', ...uniqueSlugs.map((slug) => `/san-pham/${slug}`)];
    const tags = [
      'storefront',
      'products',
      ...uniqueSlugs.map((slug) => `product:${slug}`),
    ];

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    try {
      const res = await fetch(`${this.config.infra.storefrontUrl}/api/revalidate`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-revalidate-secret': this.config.infra.revalidateSecret,
          ...(correlationId ? { 'X-Correlation-Id': correlationId } : {}),
          [TRACEPARENT_HEADER]: createChildTraceparent(traceparent),
        },
        body: JSON.stringify({ tags, paths }),
        signal: controller.signal,
      });
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  public async listLookbookSessions(
    productIdOrSlug: string,
  ): Promise<LookbookStudioSessionView[]> {
    const product = await this.getAdminProductByIdOrSlug(productIdOrSlug);
    const db = await this.dbService.getClient();
    const res = await db.query<LookbookSessionRow>(
      `SELECT id, product_id, variant_id, virtual_model_code, scene_prompt,
              source_garment_url, result_url, object_key, provider_used,
              status, attached_at, created_by, created_at
       FROM lookbook_studio_sessions
       WHERE product_id = $1
       ORDER BY created_at DESC`,
      [product.id],
    );
    return res.rows.map((row) =>
      mapLookbookSessionRow(row, this.config.infra.minioBucketPublic),
    );
  }

  public async generateLookbookSession(
    productIdOrSlug: string,
    input: {
      variantId?: string | null;
      virtualModelCode: VirtualModelCode;
      scenePrompt: string;
    },
    createdBy?: string,
    correlationId?: string,
    traceparent?: string,
  ): Promise<LookbookStudioSessionView> {
    const product = await this.getAdminProductByIdOrSlug(productIdOrSlug);
    const db = await this.dbService.getClient();
    return generateLookbookStudioSession({
      db,
      product,
      input,
      aiTryOnServiceUrl: this.config.infra.aiTryOnServiceUrl,
      minioBucketPublic: this.config.infra.minioBucketPublic,
      createdBy,
      correlationId,
      traceparent,
    });
  }

  public async attachLookbookSession(
    productIdOrSlug: string,
    sessionId: string,
    correlationId?: string,
    traceparent?: string,
  ): Promise<{
    session: LookbookStudioSessionView;
    productSlug: string;
    attachedImageUrl: string;
    isrRevalidated: boolean;
  }> {
    const product = await this.getAdminProductByIdOrSlug(productIdOrSlug);
    const db = await this.dbService.getClient();
    const { session, attachedImageUrl } = await attachLookbookStudioSessionInDb({
      db,
      product,
      sessionId,
      minioBucketPublic: this.config.infra.minioBucketPublic,
    });

    const refreshedProduct = await this.getAdminProductByIdOrSlug(product.id);
    await this.meili.syncProducts([refreshedProduct]);
    await this.invalidateStorefrontCaches([product.slug]);
    const isrRevalidated = await this.triggerStorefrontRevalidate(
      [product.slug],
      correlationId,
      traceparent,
    );

    return {
      session,
      productSlug: product.slug,
      attachedImageUrl,
      isrRevalidated,
    };
  }

  public async handleStockReplenished(
    input: StockReplenishedInput,
    correlationId?: string,
    traceparent?: string,
  ): Promise<{
    synced: boolean;
    updatedSkuCount: number;
    updatedProductIds: string[];
    updatedProductSlugs: string[];
    meilisearchSynced: boolean;
  }> {
    const db = await this.dbService.getClient();
    const affectedProductIds = new Set<string>();
    let updatedSkuCount = 0;

    // 1. Apply explicit per-SKU item updates in batched unnest UPDATEs (by skuId and by skuCode)
    const items = input.items ?? [];
    const byIdState = new Map<string, boolean>();
    const byCodeState = new Map<string, boolean>();
    for (const item of items) {
      const nextInStock =
        typeof item.availableQty === 'number' ? item.availableQty > 0 : true;
      if (item.skuId && isValidUuid(item.skuId)) {
        byIdState.set(item.skuId, nextInStock);
      } else if (item.skuCode && item.skuCode.trim().length > 0) {
        byCodeState.set(item.skuCode.trim(), nextInStock);
      }
      if (item.productId && isValidUuid(item.productId)) {
        affectedProductIds.add(item.productId);
      }
    }

    if (byIdState.size > 0) {
      const idEntries = Array.from(byIdState.entries());
      const res = await db.query<{ id: string; product_id: string }>(
        `UPDATE skus s
         SET in_stock = u.in_stock
         FROM product_variants v, unnest($1::uuid[], $2::boolean[]) AS u(sku_id, in_stock)
         WHERE s.variant_id = v.id AND s.id = u.sku_id
         RETURNING s.id, v.product_id`,
        [idEntries.map(([id]) => id), idEntries.map(([, val]) => val)],
      );
      for (const row of res.rows) {
        updatedSkuCount += 1;
        affectedProductIds.add(row.product_id);
      }
    }

    if (byCodeState.size > 0) {
      const codeEntries = Array.from(byCodeState.entries());
      const res = await db.query<{ id: string; product_id: string }>(
        `UPDATE skus s
         SET in_stock = u.in_stock
         FROM product_variants v, unnest($1::text[], $2::boolean[]) AS u(sku_code, in_stock)
         WHERE s.variant_id = v.id AND s.sku_code = u.sku_code
         RETURNING s.id, v.product_id`,
        [codeEntries.map(([code]) => code), codeEntries.map(([, val]) => val)],
      );
      for (const row of res.rows) {
        updatedSkuCount += 1;
        affectedProductIds.add(row.product_id);
      }
    }

    // 2. Apply bulk skuIds (all marked in_stock = true)
    const validSkuIds = (input.skuIds ?? []).filter((id) => isValidUuid(id));
    if (validSkuIds.length > 0) {
      const res = await db.query<{ id: string; product_id: string }>(
        `UPDATE skus s
         SET in_stock = TRUE
         FROM product_variants v
         WHERE s.variant_id = v.id AND s.id = ANY($1::uuid[])
         RETURNING s.id, v.product_id`,
        [validSkuIds],
      );
      for (const row of res.rows) {
        updatedSkuCount += 1;
        affectedProductIds.add(row.product_id);
      }
    }

    // 3. Apply explicit productIds (if no SKU rows were supplied, mark their SKUs in_stock = true)
    const validProductIds = (input.productIds ?? []).filter((id) =>
      isValidUuid(id),
    );
    for (const pid of validProductIds) {
      affectedProductIds.add(pid);
    }
    if (
      validProductIds.length > 0 &&
      items.length === 0 &&
      validSkuIds.length === 0
    ) {
      const res = await db.query<{ id: string }>(
        `UPDATE skus s
         SET in_stock = TRUE
         FROM product_variants v
         WHERE s.variant_id = v.id AND v.product_id = ANY($1::uuid[])
         RETURNING s.id`,
        [validProductIds],
      );
      updatedSkuCount += res.rows.length;
    }

    const updatedProductIds = Array.from(affectedProductIds);
    if (updatedProductIds.length === 0) {
      return {
        synced: true,
        updatedSkuCount,
        updatedProductIds: [],
        updatedProductSlugs: [],
        meilisearchSynced: true,
      };
    }

    // 4. Recompute stock_status_summary in batch for all affected products
    const refreshedProducts = await this.recomputeProductStockSummariesBatch(
      updatedProductIds,
      new Set<string>(),
    );

    const publishedToSync = refreshedProducts.filter(
      (p) => p.status === ProductStatus.PUBLISHED,
    );
    const meilisearchSynced =
      publishedToSync.length > 0
        ? await this.meili.syncProducts(publishedToSync)
        : true;

    const updatedProductSlugs = refreshedProducts.map((p) => p.slug);
    await this.invalidateStorefrontCaches(updatedProductSlugs);
    void this.triggerStorefrontRevalidate(
      updatedProductSlugs,
      correlationId,
      traceparent,
    );

    return {
      synced: true,
      updatedSkuCount,
      updatedProductIds: refreshedProducts.map((p) => p.id),
      updatedProductSlugs,
      meilisearchSynced,
    };
  }

  /**
   * P1-03: Handles `POST /v1/catalog/internal/inventory-changed` from `services/inventory`.
   * Updates `skus.in_stock`, recomputes parent `products.stock_status_summary`, and syncs Meilisearch.
   */
  public async handleInventoryChanged(
    input: {
      alerts?: Array<{
        skuId?: string;
        skuCode?: string;
        productId?: string;
        totalAvailable?: number;
        availableQty?: number;
        inStock?: boolean;
        safetyThreshold?: number;
      }>;
      items?: Array<{
        skuId?: string;
        skuCode?: string;
        productId?: string;
        totalAvailable?: number;
        availableQty?: number;
        inStock?: boolean;
        safetyThreshold?: number;
      }>;
      changes?: Array<{
        skuId?: string;
        skuCode?: string;
        productId?: string;
        totalAvailable?: number;
        availableQty?: number;
        inStock?: boolean;
        safetyThreshold?: number;
      }>;
    },
    correlationId?: string,
    traceparent?: string,
  ): Promise<{
    synced: boolean;
    updatedSkuCount: number;
    updatedProductIds: string[];
    updatedProductSlugs: string[];
    meilisearchSynced: boolean;
  }> {
    const db = await this.dbService.getClient();
    const entries = [
      ...(input.alerts ?? []),
      ...(input.items ?? []),
      ...(input.changes ?? []),
    ];
    const affectedProductIds = new Set<string>();
    const lowStockProducts = new Set<string>();
    let updatedSkuCount = 0;

    const normalizedEntries = entries.map((entry) => {
      const qty =
        typeof entry.totalAvailable === 'number'
          ? entry.totalAvailable
          : typeof entry.availableQty === 'number'
            ? entry.availableQty
            : undefined;
      const nextInStock =
        typeof entry.inStock === 'boolean'
          ? entry.inStock
          : typeof qty === 'number'
            ? qty > 0
            : undefined;
      const isLowStock =
        nextInStock === true &&
        typeof qty === 'number' &&
        typeof entry.safetyThreshold === 'number' &&
        qty <= entry.safetyThreshold;
      return {
        skuId: entry.skuId && isValidUuid(entry.skuId) ? entry.skuId : null,
        skuCode: entry.skuCode?.trim() || null,
        productId: entry.productId && isValidUuid(entry.productId) ? entry.productId : null,
        nextInStock,
        isLowStock,
      };
    });

    const idUpdates = new Map<string, { inStock: boolean; isLowStock: boolean }>();
    for (const e of normalizedEntries) {
      if (e.productId) affectedProductIds.add(e.productId);
      if (typeof e.nextInStock === 'boolean' && e.skuId) {
        idUpdates.set(e.skuId, { inStock: e.nextInStock, isLowStock: e.isLowStock });
      }
    }

    const matchedById = new Set<string>();
    if (idUpdates.size > 0) {
      const pairs = Array.from(idUpdates.entries());
      const res = await db.query<{ id: string; product_id: string }>(
        `UPDATE skus s
         SET in_stock = u.in_stock
         FROM product_variants v, unnest($1::uuid[], $2::boolean[]) AS u(sku_id, in_stock)
         WHERE s.variant_id = v.id AND s.id = u.sku_id
         RETURNING s.id, v.product_id`,
        [pairs.map(([id]) => id), pairs.map(([, v]) => v.inStock)],
      );
      for (const row of res.rows) {
        matchedById.add(row.id);
        updatedSkuCount += 1;
        affectedProductIds.add(row.product_id);
        if (idUpdates.get(row.id)?.isLowStock) {
          lowStockProducts.add(row.product_id);
        }
      }
    }

    const codeUpdates = new Map<string, { inStock: boolean; isLowStock: boolean }>();
    for (const e of normalizedEntries) {
      if (typeof e.nextInStock !== 'boolean' || !e.skuCode) continue;
      if (e.skuId && matchedById.has(e.skuId)) continue;
      codeUpdates.set(e.skuCode.toUpperCase(), {
        inStock: e.nextInStock,
        isLowStock: e.isLowStock,
      });
    }

    if (codeUpdates.size > 0) {
      const pairs = Array.from(codeUpdates.entries());
      const res = await db.query<{ id: string; sku_code: string; product_id: string }>(
        `UPDATE skus s
         SET in_stock = u.in_stock
         FROM product_variants v, unnest($1::text[], $2::boolean[]) AS u(upper_code, in_stock)
         WHERE s.variant_id = v.id AND UPPER(s.sku_code) = u.upper_code
         RETURNING s.id, s.sku_code, v.product_id`,
        [pairs.map(([code]) => code), pairs.map(([, v]) => v.inStock)],
      );
      for (const row of res.rows) {
        updatedSkuCount += 1;
        affectedProductIds.add(row.product_id);
        if (codeUpdates.get(row.sku_code.toUpperCase())?.isLowStock) {
          lowStockProducts.add(row.product_id);
        }
      }
    }

    const updatedProductIds = Array.from(affectedProductIds);
    if (updatedProductIds.length === 0) {
      return {
        synced: true,
        updatedSkuCount,
        updatedProductIds: [],
        updatedProductSlugs: [],
        meilisearchSynced: true,
      };
    }

    const refreshedProducts = await this.recomputeProductStockSummariesBatch(
      updatedProductIds,
      lowStockProducts,
    );

    const publishedToSync = refreshedProducts.filter(
      (p) => p.status === ProductStatus.PUBLISHED,
    );
    const meilisearchSynced =
      publishedToSync.length > 0
        ? await this.meili.syncProducts(publishedToSync)
        : true;

    const updatedProductSlugs = refreshedProducts.map((p) => p.slug);
    await this.invalidateStorefrontCaches(updatedProductSlugs);
    void this.triggerStorefrontRevalidate(
      updatedProductSlugs,
      correlationId,
      traceparent,
    );

    return {
      synced: true,
      updatedSkuCount,
      updatedProductIds: refreshedProducts.map((p) => p.id),
      updatedProductSlugs,
      meilisearchSynced,
    };
  }

  private async recomputeProductStockSummariesBatch(
    productIds: string[],
    lowStockProducts: ReadonlySet<string>,
  ): Promise<ProductSpuDto[]> {
    if (productIds.length === 0) return [];
    const db = await this.dbService.getClient();
    const aggRes = await db.query<{ product_id: string; in_stock_count: number | string }>(
      `SELECT v.product_id, COUNT(*) FILTER (WHERE s.in_stock)::int AS in_stock_count
       FROM skus s
       JOIN product_variants v ON v.id = s.variant_id
       WHERE v.product_id = ANY($1::uuid[])
       GROUP BY v.product_id`,
      [productIds],
    );
    const inStockByProduct = new Map(
      aggRes.rows.map((r) => [r.product_id, Number(r.in_stock_count ?? 0)]),
    );
    const summaries = productIds.map((productId) => {
      const count = inStockByProduct.get(productId) ?? 0;
      if (count === 0) return StockStatusSummary.OUT_OF_STOCK;
      if (count === 1 || lowStockProducts.has(productId)) return StockStatusSummary.LOW_STOCK;
      return StockStatusSummary.IN_STOCK;
    });
    await db.query(
      `UPDATE products p
       SET stock_status_summary = u.summary,
           updated_at = NOW()
       FROM unnest($1::uuid[], $2::text[]) AS u(id, summary)
       WHERE p.id = u.id`,
      [productIds, summaries],
    );
    return this.loadProductsByWhere('p.id = ANY($1::uuid[])', [productIds], true);
  }
}
