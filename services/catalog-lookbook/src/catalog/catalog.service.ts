import { randomUUID } from 'node:crypto';
import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import {
  ErrorCode,
  EVENT_NAMES,
  FitType,
  Gender,
  normalizeColorFamily,
  ProductStatus,
  SizeCode,
  StockStatusSummary,
  StretchLevel,
  SubmissionStatus,
  TryOnGarmentCategory,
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
  type SupplierProductSubmissionDto,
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
import { LookbookHotspotsService } from '../lookbooks/lookbook-hotspots.service';
import { MeilisearchService } from '../search/meilisearch.service';
import {
  hydrateSeasonCollectionDto,
  type HydratedSeasonCollectionDto,
  type SeasonDbRow,
  type SeasonSwatchEntry,
} from '../seasons/season-lookbook-data';
import {
  buildSeedMediaRegistrationAssets,
  ensureBrandsAndProductLinesSeeded,
  runCatalogSeed,
  type SeedSummary,
} from '../seed/catalog-seed';
import { computeHonestSizeRecommendation } from './size-recommender';

interface CategoryRow {
  id: string;
  parent_id: string | null;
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

interface SizeChartRow {
  id: string;
  code: string;
  name: string;
  gender: Gender;
  garment_group: string;
  category_id?: string | null;
  stretch_level?: string | null;
  fit_note: string | null;
  measurements_jsonb: SizeMeasurementRow[] | string;
  updated_at?: Date | string | null;
}

interface ProductRow {
  id: string;
  category_id: string;
  category_slug: string;
  category_name: string;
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

interface OccasionDbRow {
  id: string;
  slug: string;
  title: string;
  subtitle: string;
  description?: string | null;
  palette_bg: string;
  palette_ink: string;
  palette_accent: string;
  is_dark: boolean;
  badge_tag: string | null;
  hero_image_url: string | null;
  cover_image_url?: string | null;
  sort_order: number;
  is_active?: boolean | null;
  seo_title?: string | null;
  seo_description?: string | null;
  og_image_url?: string | null;
  updated_at?: Date | string | null;
}

interface SubmissionRow {
  id: string;
  supplier_id: string;
  proposed_name: string;
  category_slug: string;
  wholesale_price_vnd: number;
  suggested_retail_vnd: number;
  fabric_composition: string;
  available_sizes_jsonb: SizeCode[] | string;
  color_name: string;
  color_hex: string;
  asset_ids_jsonb: string[] | string;
  raw_size_spec_jsonb: Record<string, unknown> | string;
  flat_asset_url: string | null;
  rack_asset_url: string | null;
  notes: string | null;
  status: SubmissionStatus;
  reviewer_id: string | null;
  review_note: string | null;
  reviewed_at: Date | string | null;
  created_product_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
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

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

function toIsoString(val: Date | string | null | undefined): string {
  if (!val) {
    return new Date().toISOString();
  }
  return val instanceof Date ? val.toISOString() : String(val);
}

function foldVietnamese(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function slugifyVietnamese(input: string): string {
  return foldVietnamese(input)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 72);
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

export interface ProductListFilters {
  q?: string;
  brandId?: string;
  brandSlug?: string;
  productLineId?: string;
  productLineSlug?: string;
  categoryId?: string;
  categorySlug?: string;
  size?: string;
  inStockSize?: string;
  inStock?: boolean;
  color?: string;
  colorFamily?: string;
  occasion?: string;
  season?: string;
  gender?: string;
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

export interface SocialFeedProductItem {
  id: string;
  skuId: string;
  productId: string;
  itemGroupId: string;
  slug: string;
  title: string;
  description: string;
  canonicalPath: string;
  imageUrl: string;
  additionalImageUrls: string[];
  priceVnd: number;
  salePriceVnd: number | null;
  effectivePriceVnd: number;
  currency: 'VND';
  availability: 'in_stock' | 'out_of_stock';
  condition: 'new';
  sku: string;
  mpn: string;
  gtin: string | null;
  brand: string;
  category: string;
  categorySlug: string;
  color: string;
  colorFamily: string;
  colorHex: string;
  size: string;
}

export interface SocialFeedProductsResponse {
  generatedAt: string;
  totalActiveProducts: number;
  totalFeedItems: number;
  currency: 'VND';
  items: SocialFeedProductItem[];
}

export interface CategoryViewDto extends CategoryDto {
  productCount?: number;
}

export interface ExtendedSizeMeasurementRow extends SizeMeasurementRow {
  chestMin?: number | null;
  chestMax?: number | null;
  chestMinCm?: number | null;
  chestMaxCm?: number | null;
  waistMin?: number | null;
  waistMax?: number | null;
  waistMinCm?: number | null;
  waistMaxCm?: number | null;
  hipMin?: number | null;
  hipMax?: number | null;
  hipMinCm?: number | null;
  hipMaxCm?: number | null;
  stretchLevel?: string | null;
  fitNotes?: string | null;
}

export interface SizeChartViewDto extends Omit<SizeChartDto, 'rows'> {
  categoryId: string | null;
  garmentType: string;
  stretchLevel: string;
  fitNotes: string | null;
  rows: ExtendedSizeMeasurementRow[];
  sizeCode?: SizeCode;
  chestMin?: number | null;
  chestMax?: number | null;
  waistMin?: number | null;
  waistMax?: number | null;
  hipMin?: number | null;
  hipMax?: number | null;
  shoulderCm?: number | null;
  weightMinKg?: number | null;
  weightMaxKg?: number | null;
  heightMinCm?: number | null;
  heightMaxCm?: number | null;
  updatedAt?: string;
}

export interface OccasionViewDto extends OccasionLookbookDto {
  title: string;
  coverImageUrl: string | null;
  heroImageUrl: string | null;
  isActive: boolean;
  spuIds: string[];
  seoTitle?: string | null;
  seoDescription?: string | null;
  ogImageUrl?: string | null;
  updatedAt?: string;
}

export interface CreateOccasionInput {
  slug?: string;
  key?: string;
  name: string;
  tagline?: string;
  description?: string | null;
  themeBg?: string;
  themeInk?: string;
  themeAccent?: string;
  isDark?: boolean;
  badgeTag?: string | null;
  coverImageUrl?: string | null;
  heroImageUrl?: string | null;
  heroCutoutUrl?: string | null;
  macroImageUrl?: string | null;
  sortOrder?: number;
  isActive?: boolean;
  spuIds?: string[];
  productSlugs?: string[];
  seoTitle?: string | null;
  seoDescription?: string | null;
  ogImageUrl?: string | null;
}

export type UpdateOccasionInput = Partial<CreateOccasionInput>;

export interface CreateSeasonInput {
  slug?: string;
  code?: string;
  name: string;
  shortName?: string;
  subtitle?: string;
  months?: string;
  seasonTag?: string;
  materialHeadline?: string;
  note?: string;
  paletteHex?: string;
  seasonOrder?: number;
  sortOrder?: number;
  heroImageUrl?: string | null;
  coverAssetUrl?: string | null;
  swatches?: SeasonSwatchEntry[];
  paletteJsonb?: SeasonSwatchEntry[] | Record<string, unknown>;
  lookbookMeta?: Record<string, unknown> | null;
  isCurrent?: boolean;
  isActive?: boolean;
  spuIds?: string[];
  productSlugs?: string[];
  seoTitle?: string | null;
  seoDescription?: string | null;
  ogImageUrl?: string | null;
}

export type UpdateSeasonInput = Partial<CreateSeasonInput>;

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

export interface SizeChartRowInputItem {
  sizeCode: SizeCode;
  heightMinCm?: number | null;
  heightMaxCm?: number | null;
  weightMinKg?: number | null;
  weightMaxKg?: number | null;
  chestMin?: number | null;
  chestMax?: number | null;
  chestMinCm?: number | null;
  chestMaxCm?: number | null;
  bustCm?: number | null;
  waistMin?: number | null;
  waistMax?: number | null;
  waistMinCm?: number | null;
  waistMaxCm?: number | null;
  waistCm?: number | null;
  hipMin?: number | null;
  hipMax?: number | null;
  hipMinCm?: number | null;
  hipMaxCm?: number | null;
  hipCm?: number | null;
  shoulderCm?: number | null;
  lengthCm?: number | null;
  stretchLevel?: string | null;
  fitNotes?: string | null;
}

export interface CreateSizeChartInput {
  code?: string;
  name?: string;
  categoryId?: string | null;
  garmentCategory?: string;
  garmentType?: string;
  gender?: Gender;
  stretchLevel?: string;
  fitNote?: string | null;
  fitNotes?: string | null;
  sizeCode?: SizeCode;
  chestMin?: number | null;
  chestMax?: number | null;
  waistMin?: number | null;
  waistMax?: number | null;
  hipMin?: number | null;
  hipMax?: number | null;
  shoulderCm?: number | null;
  weightMinKg?: number | null;
  weightMaxKg?: number | null;
  heightMinCm?: number | null;
  heightMaxCm?: number | null;
  rows?: SizeChartRowInputItem[];
}

export type UpdateSizeChartInput = Partial<CreateSizeChartInput>;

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
  fitType?: FitType;
  stretchLevel?: StretchLevel;
  fabricWeight?: number | string;
  gender?: Gender;
  isTryonEnabled?: boolean;
  allowTryon?: boolean;
  tryonGarmentCategory?: TryOnGarmentCategory;
  tryonFlatAssetUrl?: string | null;
  tryonFlatAspectRatio?: string | null;
  licenseId?: string | null;
  licenseExpiresAt?: string | null;
  ngayHetHan?: string | null;
  fitCalibrationNote?: string | null;
  status?: ProductStatus;
  sizeChartId?: string | null;
  occasionSlugs?: string[];
  seasonSlugs?: string[];
  seoTitle?: string | null;
  seoDescription?: string | null;
  ogImageUrl?: string | null;
  variants?: Array<{
    colorName: string;
    colorFamily?: string | null;
    colorHex: string;
    lookbookMainUrl?: string | null;
    tryonFlatPreviewUrl?: string | null;
    rackFrontUrl?: string | null;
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
  fitType?: FitType;
  stretchLevel?: StretchLevel;
  fabricWeight?: number | string;
  gender?: Gender;
  isTryonEnabled?: boolean;
  allowTryon?: boolean;
  tryonGarmentCategory?: TryOnGarmentCategory;
  tryonFlatAssetUrl?: string | null;
  tryonFlatAspectRatio?: string | null;
  licenseId?: string | null;
  licenseExpiresAt?: string | null;
  ngayHetHan?: string | null;
  fitCalibrationNote?: string | null;
  status?: ProductStatus;
  isActive?: boolean;
  sizeChartId?: string | null;
  occasionSlugs?: string[];
  seasonSlugs?: string[];
  seoTitle?: string | null;
  seoDescription?: string | null;
  ogImageUrl?: string | null;
  variantId?: string | null;
  lookbookMainUrl?: string | null;
  rackFrontAssetId?: string | null;
  rackFrontUrl?: string | null;
  mediaAttach?: AttachProductMediaInput | null;
}

export interface UpdateAdminSkuInput {
  basePriceVnd?: number;
  salePriceVnd?: number | null;
  costPriceVnd?: number;
  inStock?: boolean;
  weightGrams?: number;
  isReturnable?: boolean;
}

export interface CreatePartnerSubmissionInput {
  proposedName: string;
  proposedCategorySlug?: string;
  categorySlug?: string;
  fabricComposition: string;
  wholesaleCostVnd?: number;
  wholesalePriceVnd?: number;
  suggestedRetailVnd: number;
  availableSizes?: SizeCode[];
  colorName?: string;
  colorHex?: string;
  assetIds?: string[];
  rawSizeSpec?: Record<string, unknown>;
  flatAssetUrl?: string | null;
  rackAssetUrl?: string | null;
  notes?: string | null;
}

export interface ReviewSubmissionInput {
  decision?: 'APPROVED' | 'REJECTED';
  status?: 'APPROVED' | 'REJECTED';
  reviewComment?: string;
  reviewNote?: string;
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

export interface LookbookStudioSessionView {
  id: string;
  productId: string;
  variantId: string | null;
  virtualModelCode: VirtualModelCode;
  scenePrompt: string;
  sourceGarmentUrl: string | null;
  resultUrl: string;
  bucket: string;
  objectKey: string;
  providerUsed: string;
  width: number;
  height: number;
  status: 'GENERATED' | 'ATTACHED';
  approvedForGallery: boolean;
  attachedAt: string | null;
  createdByUserId: string | null;
  createdAt: string;
  completedAt: string | null;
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

interface LookbookSessionRow {
  id: string;
  product_id: string;
  variant_id: string | null;
  virtual_model_code: VirtualModelCode;
  scene_prompt: string;
  source_garment_url: string | null;
  result_url: string;
  object_key: string;
  provider_used: string;
  status: string;
  attached_at: Date | string | null;
  created_by: string | null;
  created_at: Date | string;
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

interface StorefrontPublishedSnapshot {
  loadedAt: number;
  products: ProductSpuDto[];
  byId: Map<string, ProductSpuDto>;
  facetDistribution: CatalogFacetDistributionResult;
  occTitleBySlug: Map<string, string>;
  seasonTitleBySlug: Map<string, string>;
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
    @Optional() private readonly hotspotsService?: LookbookHotspotsService,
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

    let variantsBackfilled = 0;
    for (const row of variantRows.rows) {
      const normalized = normalizeColorFamily(row.color_name);
      await db.query(
        `UPDATE product_variants
         SET color_family = $2
         WHERE id = $1::uuid`,
        [row.id, normalized.label],
      );
      variantsBackfilled += 1;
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

    let hotspotsSeeded = 0;
    const isTestEnv = process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);
    if (isTestEnv) {
      if (this.hotspotsService) {
        hotspotsSeeded = await this.hotspotsService.seedDefaultHotspots().catch(() => 0);
      }

      await ensureBrandsAndProductLinesSeeded(db).catch((err: unknown) => {
        this.logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'ensureBrandsAndProductLinesSeeded skipped during backfill',
        );
      });
    }

    this.publishedSnapshot = null;
    return { variantsBackfilled, skusBackfilled, hotspotsSeeded };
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
    if (filters?.parentId && UUID_REGEX.test(filters.parentId)) {
      params.push(filters.parentId);
      conditions.push(`c.parent_id = $${params.length}`);
    }

    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const res = await db.query<CategoryRow>(
      `SELECT c.id, c.parent_id, c.slug, c.name, c.description,
              c.seo_title, c.seo_description, c.og_image_url,
              c.sort_order, c.is_active,
              (SELECT COUNT(*)::int FROM products p WHERE p.category_id = c.id AND p.status <> 'ARCHIVED') AS product_count
       FROM categories c
       ${whereClause}
       ORDER BY c.sort_order ASC, c.name ASC`,
      params,
    );
    return res.rows.map((row) => ({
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
      if (!UUID_REGEX.test(parentId)) {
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
    const isUuid = UUID_REGEX.test(idOrSlug);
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
          `SELECT id FROM categories WHERE ${UUID_REGEX.test(candidate) ? 'id = $1' : 'slug = $1'}`,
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
    const isUuid = UUID_REGEX.test(idOrSlug);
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

  private normalizeSizeMeasurementRow(
    raw: SizeChartRowInputItem | Record<string, unknown>,
    defaultStretch?: string,
  ): ExtendedSizeMeasurementRow {
    const rec = raw as Record<string, unknown>;
    const sizeCode = (String(rec.sizeCode ?? 'M').toUpperCase() as SizeCode);
    const toNum = (v: unknown): number | null => {
      if (v === null || v === undefined || v === '') return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };

    const chestMin = toNum(rec.chestMin ?? rec.chestMinCm);
    const chestMax = toNum(rec.chestMax ?? rec.chestMaxCm);
    const rawBust = toNum(rec.bustCm);
    const bustCm =
      rawBust ??
      (chestMin !== null && chestMax !== null
        ? Math.round(((chestMin + chestMax) / 2) * 10) / 10
        : (chestMin ?? chestMax));

    const waistMin = toNum(rec.waistMin ?? rec.waistMinCm);
    const waistMax = toNum(rec.waistMax ?? rec.waistMaxCm);
    const rawWaist = toNum(rec.waistCm);
    const waistCm =
      rawWaist ??
      (waistMin !== null && waistMax !== null
        ? Math.round(((waistMin + waistMax) / 2) * 10) / 10
        : (waistMin ?? waistMax));

    const hipMin = toNum(rec.hipMin ?? rec.hipMinCm);
    const hipMax = toNum(rec.hipMax ?? rec.hipMaxCm);
    const rawHip = toNum(rec.hipCm);
    const hipCm =
      rawHip ??
      (hipMin !== null && hipMax !== null
        ? Math.round(((hipMin + hipMax) / 2) * 10) / 10
        : (hipMin ?? hipMax));

    const heightMinCm = toNum(rec.heightMinCm) ?? 150;
    const heightMaxCm = toNum(rec.heightMaxCm) ?? 170;
    const weightMinKg = toNum(rec.weightMinKg) ?? 42;
    const weightMaxKg = toNum(rec.weightMaxKg) ?? 60;
    const shoulderCm = toNum(rec.shoulderCm);
    const lengthCm = toNum(rec.lengthCm);
    const stretchLevel =
      typeof rec.stretchLevel === 'string' && rec.stretchLevel.trim()
        ? rec.stretchLevel.trim().toUpperCase()
        : (defaultStretch ?? null);
    const fitNotes =
      typeof rec.fitNotes === 'string' ? rec.fitNotes : null;

    return {
      sizeCode,
      heightMinCm,
      heightMaxCm,
      weightMinKg,
      weightMaxKg,
      bustCm,
      waistCm,
      hipCm,
      shoulderCm,
      lengthCm,
      chestMin: chestMin ?? (bustCm !== null ? Math.round((bustCm - 2) * 10) / 10 : null),
      chestMax: chestMax ?? (bustCm !== null ? Math.round((bustCm + 2) * 10) / 10 : null),
      chestMinCm: chestMin ?? (bustCm !== null ? Math.round((bustCm - 2) * 10) / 10 : null),
      chestMaxCm: chestMax ?? (bustCm !== null ? Math.round((bustCm + 2) * 10) / 10 : null),
      waistMin: waistMin ?? (waistCm !== null ? Math.round((waistCm - 2) * 10) / 10 : null),
      waistMax: waistMax ?? (waistCm !== null ? Math.round((waistCm + 2) * 10) / 10 : null),
      waistMinCm: waistMin ?? (waistCm !== null ? Math.round((waistCm - 2) * 10) / 10 : null),
      waistMaxCm: waistMax ?? (waistCm !== null ? Math.round((waistCm + 2) * 10) / 10 : null),
      hipMin: hipMin ?? (hipCm !== null ? Math.round((hipCm - 2) * 10) / 10 : null),
      hipMax: hipMax ?? (hipCm !== null ? Math.round((hipCm + 2) * 10) / 10 : null),
      hipMinCm: hipMin ?? (hipCm !== null ? Math.round((hipCm - 2) * 10) / 10 : null),
      hipMaxCm: hipMax ?? (hipCm !== null ? Math.round((hipCm + 2) * 10) / 10 : null),
      stretchLevel,
      fitNotes,
    };
  }

  private mapSizeChartRow(row: SizeChartRow): SizeChartViewDto {
    const stretchLevel = (row.stretch_level || 'NONE').toUpperCase();
    const rawRows = parseJsonField<Array<Record<string, unknown>>>(
      row.measurements_jsonb,
      [],
    );
    const rows = rawRows.map((item) =>
      this.normalizeSizeMeasurementRow(item, stretchLevel),
    );
    const first = rows[0];

    return {
      id: row.id,
      code: row.code,
      name: row.name,
      gender: row.gender,
      categoryId: row.category_id ?? null,
      garmentCategory: row.garment_group,
      garmentType: row.garment_group,
      stretchLevel,
      fitNote: row.fit_note,
      fitNotes: row.fit_note,
      rows,
      ...(first
        ? {
            sizeCode: first.sizeCode,
            chestMin: first.chestMin ?? null,
            chestMax: first.chestMax ?? null,
            waistMin: first.waistMin ?? null,
            waistMax: first.waistMax ?? null,
            hipMin: first.hipMin ?? null,
            hipMax: first.hipMax ?? null,
            shoulderCm: first.shoulderCm ?? null,
            weightMinKg: first.weightMinKg,
            weightMaxKg: first.weightMaxKg,
            heightMinCm: first.heightMinCm,
            heightMaxCm: first.heightMaxCm,
          }
        : {}),
      ...(row.updated_at ? { updatedAt: toIsoString(row.updated_at) } : {}),
    };
  }

  public async listSizeCharts(filters?: {
    categoryId?: string;
    garmentType?: string;
    gender?: string;
  }): Promise<SizeChartViewDto[]> {
    const db = await this.dbService.getClient();
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filters?.categoryId && UUID_REGEX.test(filters.categoryId)) {
      params.push(filters.categoryId);
      conditions.push(`category_id = $${params.length}`);
    }
    if (filters?.garmentType && filters.garmentType.trim()) {
      params.push(filters.garmentType.trim());
      conditions.push(`LOWER(garment_group) = LOWER($${params.length})`);
    }
    if (filters?.gender && filters.gender.trim()) {
      params.push(filters.gender.trim().toUpperCase());
      conditions.push(`UPPER(gender) = $${params.length}`);
    }

    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const res = await db.query<SizeChartRow>(
      `SELECT id, code, name, gender, garment_group, category_id, stretch_level, fit_note, measurements_jsonb, updated_at
       FROM size_charts
       ${whereClause}
       ORDER BY code ASC`,
      params,
    );
    return res.rows.map((row) => this.mapSizeChartRow(row));
  }

  public async createSizeChart(
    input: CreateSizeChartInput,
  ): Promise<SizeChartViewDto> {
    const db = await this.dbService.getClient();
    const id = randomUUID();
    const garmentGroup = (
      input.garmentType?.trim() ||
      input.garmentCategory?.trim() ||
      'GENERAL'
    ).toUpperCase();
    const stretchLevel = (input.stretchLevel?.trim() || 'NONE').toUpperCase();
    const fitNote = input.fitNotes ?? input.fitNote ?? null;

    let categoryId: string | null = input.categoryId?.trim() || null;
    if (categoryId && !UUID_REGEX.test(categoryId)) {
      const cat = await db.query<{ id: string }>(
        'SELECT id FROM categories WHERE slug = $1',
        [categoryId],
      );
      categoryId = cat.rows[0]?.id ?? null;
    }

    const rawRows: SizeChartRowInputItem[] =
      input.rows && input.rows.length > 0
        ? input.rows
        : input.sizeCode
          ? [
              {
                sizeCode: input.sizeCode,
                heightMinCm: input.heightMinCm,
                heightMaxCm: input.heightMaxCm,
                weightMinKg: input.weightMinKg,
                weightMaxKg: input.weightMaxKg,
                chestMin: input.chestMin,
                chestMax: input.chestMax,
                waistMin: input.waistMin,
                waistMax: input.waistMax,
                hipMin: input.hipMin,
                hipMax: input.hipMax,
                shoulderCm: input.shoulderCm,
                stretchLevel,
                fitNotes: fitNote,
              },
            ]
          : [];

    const normalizedRows = rawRows.map((r) =>
      this.normalizeSizeMeasurementRow(r, stretchLevel),
    );

    const baseCode =
      input.code?.trim().toUpperCase() ||
      `SC_${slugifyVietnamese(`${garmentGroup}-${input.sizeCode ?? input.name ?? id.slice(0, 6)}`)
        .toUpperCase()
        .replace(/-/g, '_')}_${id.slice(0, 4).toUpperCase()}`;

    const dup = await db.query<{ id: string }>(
      'SELECT id FROM size_charts WHERE UPPER(code) = UPPER($1)',
      [baseCode],
    );
    if (dup.rows.length > 0) {
      throw new ConflictException({
        code: ErrorCode.CONFLICT,
        message: `Size chart code "${baseCode}" already exists`,
      });
    }

    const name =
      input.name?.trim() ||
      `Bảng size ${garmentGroup}${input.sizeCode ? ` (${input.sizeCode})` : ''}`;

    const inserted = await db.query<SizeChartRow>(
      `INSERT INTO size_charts (
         id, code, name, gender, garment_group, category_id, stretch_level, fit_note, measurements_jsonb, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, NOW())
       RETURNING id, code, name, gender, garment_group, category_id, stretch_level, fit_note, measurements_jsonb, updated_at`,
      [
        id,
        baseCode,
        name,
        input.gender ?? Gender.WOMEN,
        garmentGroup,
        categoryId,
        stretchLevel,
        fitNote,
        JSON.stringify(normalizedRows),
      ],
    );

    await this.invalidateStorefrontCaches();
    return this.mapSizeChartRow(inserted.rows[0]);
  }

  public async updateSizeChart(
    idOrCode: string,
    input: UpdateSizeChartInput,
  ): Promise<SizeChartViewDto> {
    const db = await this.dbService.getClient();
    const isUuid = UUID_REGEX.test(idOrCode);
    const existingRes = await db.query<SizeChartRow>(
      `SELECT id, code, name, gender, garment_group, category_id, stretch_level, fit_note, measurements_jsonb, updated_at
       FROM size_charts
       WHERE ${isUuid ? 'id = $1' : 'UPPER(code) = UPPER($1)'}`,
      [idOrCode],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Size chart "${idOrCode}" not found`,
      });
    }

    const nextCode = input.code?.trim().toUpperCase() || existing.code;
    if (nextCode.toUpperCase() !== existing.code.toUpperCase()) {
      const dup = await db.query<{ id: string }>(
        'SELECT id FROM size_charts WHERE UPPER(code) = UPPER($1) AND id <> $2',
        [nextCode, existing.id],
      );
      if (dup.rows.length > 0) {
        throw new ConflictException({
          code: ErrorCode.CONFLICT,
          message: `Size chart code "${nextCode}" already exists`,
        });
      }
    }

    const nextStretch = (
      input.stretchLevel?.trim() ||
      existing.stretch_level ||
      'NONE'
    ).toUpperCase();
    const nextFitNote =
      input.fitNotes !== undefined
        ? input.fitNotes
        : input.fitNote !== undefined
          ? input.fitNote
          : existing.fit_note;

    let nextCategoryId = existing.category_id ?? null;
    if (input.categoryId !== undefined) {
      if (!input.categoryId) {
        nextCategoryId = null;
      } else if (UUID_REGEX.test(input.categoryId)) {
        nextCategoryId = input.categoryId;
      } else {
        const cat = await db.query<{ id: string }>(
          'SELECT id FROM categories WHERE slug = $1',
          [input.categoryId],
        );
        nextCategoryId = cat.rows[0]?.id ?? null;
      }
    }

    const existingRows = parseJsonField<Array<Record<string, unknown>>>(
      existing.measurements_jsonb,
      [],
    ).map((r) => this.normalizeSizeMeasurementRow(r, nextStretch));

    let nextRows = existingRows;
    if (input.rows !== undefined) {
      nextRows = input.rows.map((r) =>
        this.normalizeSizeMeasurementRow(r, nextStretch),
      );
    } else if (
      input.sizeCode !== undefined ||
      input.chestMin !== undefined ||
      input.chestMax !== undefined ||
      input.waistMin !== undefined ||
      input.waistMax !== undefined ||
      input.hipMin !== undefined ||
      input.hipMax !== undefined ||
      input.shoulderCm !== undefined ||
      input.weightMinKg !== undefined ||
      input.weightMaxKg !== undefined ||
      input.heightMinCm !== undefined ||
      input.heightMaxCm !== undefined
    ) {
      const baseRow = existingRows[0] ?? ({ sizeCode: SizeCode.M } as ExtendedSizeMeasurementRow);
      const updatedSingle = this.normalizeSizeMeasurementRow(
        {
          sizeCode: input.sizeCode ?? baseRow.sizeCode,
          heightMinCm: input.heightMinCm ?? baseRow.heightMinCm,
          heightMaxCm: input.heightMaxCm ?? baseRow.heightMaxCm,
          weightMinKg: input.weightMinKg ?? baseRow.weightMinKg,
          weightMaxKg: input.weightMaxKg ?? baseRow.weightMaxKg,
          chestMin: input.chestMin !== undefined ? input.chestMin : baseRow.chestMin,
          chestMax: input.chestMax !== undefined ? input.chestMax : baseRow.chestMax,
          waistMin: input.waistMin !== undefined ? input.waistMin : baseRow.waistMin,
          waistMax: input.waistMax !== undefined ? input.waistMax : baseRow.waistMax,
          hipMin: input.hipMin !== undefined ? input.hipMin : baseRow.hipMin,
          hipMax: input.hipMax !== undefined ? input.hipMax : baseRow.hipMax,
          shoulderCm: input.shoulderCm !== undefined ? input.shoulderCm : baseRow.shoulderCm,
          stretchLevel: nextStretch,
          fitNotes: nextFitNote,
        },
        nextStretch,
      );
      if (existingRows.length <= 1) {
        nextRows = [updatedSingle];
      } else {
        const matchIdx = existingRows.findIndex(
          (r) => r.sizeCode === updatedSingle.sizeCode,
        );
        if (matchIdx >= 0) {
          nextRows = existingRows.map((r, i) => (i === matchIdx ? updatedSingle : r));
        } else {
          nextRows = [...existingRows, updatedSingle];
        }
      }
    }

    const updated = await db.query<SizeChartRow>(
      `UPDATE size_charts SET
         code = $2,
         name = $3,
         gender = $4,
         garment_group = $5,
         category_id = $6,
         stretch_level = $7,
         fit_note = $8,
         measurements_jsonb = $9::jsonb,
         updated_at = NOW()
       WHERE id = $1
       RETURNING id, code, name, gender, garment_group, category_id, stretch_level, fit_note, measurements_jsonb, updated_at`,
      [
        existing.id,
        nextCode,
        input.name?.trim() || existing.name,
        input.gender ?? existing.gender,
        (
          input.garmentType?.trim() ||
          input.garmentCategory?.trim() ||
          existing.garment_group
        ).toUpperCase(),
        nextCategoryId,
        nextStretch,
        nextFitNote,
        JSON.stringify(nextRows),
      ],
    );

    await this.invalidateStorefrontCaches();
    return this.mapSizeChartRow(updated.rows[0]);
  }

  public async deleteSizeChart(
    idOrCode: string,
  ): Promise<{ deleted: true; id: string; code: string }> {
    const db = await this.dbService.getClient();
    const isUuid = UUID_REGEX.test(idOrCode);
    const existingRes = await db.query<{ id: string; code: string }>(
      `SELECT id, code FROM size_charts WHERE ${isUuid ? 'id = $1' : 'UPPER(code) = UPPER($1)'}`,
      [idOrCode],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Size chart "${idOrCode}" not found`,
      });
    }

    await db.transaction(async (tx) => {
      await tx.query(
        'UPDATE products SET size_chart_id = NULL WHERE size_chart_id = $1',
        [existing.id],
      );
      await tx.query('DELETE FROM size_charts WHERE id = $1', [existing.id]);
    });

    await this.invalidateStorefrontCaches();
    return { deleted: true, id: existing.id, code: existing.code };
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
    const sizeChartMap = await this.loadSizeChartMap();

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

    const skusByVariant = new Map<string, SkuDto[]>();
    for (const skuRow of skuRes.rows) {
      const vMeta = variantMetaById.get(skuRow.variant_id);
      const effectiveSale =
        skuRow.sale_price_vnd !== null && skuRow.sale_price_vnd !== undefined
          ? Number(skuRow.sale_price_vnd)
          : Number(skuRow.base_price_vnd);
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
        skus: skusByVariant.get(vRow.id) ?? [],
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
        createdAt: toIsoString(mRow.created_at),
      });
      mediaByProduct.set(mRow.product_id, list);
    }

    return productRows.map((pRow) => {
      const variants = variantsByProduct.get(pRow.id) ?? [];
      const firstVariant = variants[0];
      const fitStats = parseJsonField<ProductFitStatsDto | null>(pRow.fit_stats_jsonb, null);
      return {
        id: pRow.id,
        categoryId: pRow.category_id,
        categorySlug: pRow.category_slug,
        categoryName: pRow.category_name,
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
        fitType: pRow.fit_type,
        stretchLevel: pRow.stretch_level,
        fabricWeight: `${Number(pRow.fabric_weight)}gsm`,
        gender: pRow.gender,
        isTryonEnabled: Boolean(pRow.is_tryon_enabled),
        tryonGarmentCategory: pRow.tryon_garment_category,
        tryonFlatAssetUrl: pRow.tryon_flat_asset_url,
        fitCalibrationNote: pRow.fit_calibration_note,
        minPriceVnd: Number(pRow.min_price_vnd),
        stockStatusSummary: pRow.stock_status_summary,
        status: pRow.status,
        isActive: pRow.status !== ProductStatus.ARCHIVED && pRow.is_active !== false,
        sizeChartId: pRow.size_chart_id,
        sizeChart: pRow.size_chart_id
          ? (sizeChartMap.get(pRow.size_chart_id) ?? null)
          : null,
        occasionSlugs: parseJsonField<string[]>(pRow.occasion_slugs, []),
        seasonSlugs: parseJsonField<string[]>(pRow.season_slugs, []),
        seoTitle: pRow.seo_title ?? null,
        seoDescription: pRow.seo_description ?? null,
        ogImageUrl: pRow.og_image_url ?? firstVariant?.lookbookMainUrl ?? null,
        colorFamily: firstVariant?.colorFamily ?? null,
        colorHex: firstVariant?.colorHex ?? null,
        ...(fitStats ? { fitStats } : {}),
        variants,
        galleryImages: mediaByProduct.get(pRow.id) ?? [],
        createdAt: toIsoString(pRow.created_at),
        updatedAt: toIsoString(pRow.updated_at),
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
             p.fit_calibration_note, p.min_price_vnd, p.stock_status_summary, p.status,
             p.is_active, p.size_chart_id, p.occasion_slugs, p.season_slugs,
             p.fit_stats_jsonb, p.seo_title, p.seo_description, p.og_image_url,
             p.created_at, p.updated_at
      FROM products p
      JOIN categories c ON c.id = p.category_id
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
    const uniqueIds = Array.from(new Set(productIds.filter((id) => UUID_REGEX.test(id))));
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

  private buildFacetDistributionFromMaps(
    products: readonly ProductSpuDto[],
    occTitleBySlug: ReadonlyMap<string, string>,
    seasonTitleBySlug: ReadonlyMap<string, string>,
  ): CatalogFacetDistributionResult {
    const catMap = new Map<string, CatalogFacetBucket>();
    const brandMap = new Map<string, CatalogFacetBucket>();
    const lineMap = new Map<string, CatalogFacetBucket>();
    const colorMap = new Map<string, CatalogFacetBucket>();
    const occMap = new Map<string, CatalogFacetBucket>();
    const seasonMap = new Map<string, CatalogFacetBucket>();
    let minVnd = Number.MAX_SAFE_INTEGER;
    let maxVnd = 0;

    for (const prod of products) {
      if (prod.minPriceVnd > 0) {
        if (prod.minPriceVnd < minVnd) minVnd = prod.minPriceVnd;
        if (prod.minPriceVnd > maxVnd) maxVnd = prod.minPriceVnd;
      }

      const cat = catMap.get(prod.categorySlug) ?? {
        value: prod.categorySlug,
        slug: prod.categorySlug,
        name: prod.categoryName,
        label: prod.categoryName,
        count: 0,
      };
      cat.count += 1;
      catMap.set(prod.categorySlug, cat);

      if (prod.brandSlug) {
        const brandBucket = brandMap.get(prod.brandSlug) ?? {
          value: prod.brandSlug,
          slug: prod.brandSlug,
          name: prod.brandName,
          label: prod.brandName,
          count: 0,
        };
        brandBucket.count += 1;
        brandMap.set(prod.brandSlug, brandBucket);
      }

      if (prod.productLineSlug) {
        const lineLabel = prod.productLineName || prod.productLineSlug;
        const lineBucket = lineMap.get(prod.productLineSlug) ?? {
          value: prod.productLineSlug,
          slug: prod.productLineSlug,
          name: lineLabel,
          label: lineLabel,
          count: 0,
        };
        lineBucket.count += 1;
        lineMap.set(prod.productLineSlug, lineBucket);
      }

      // Deduplicate color families per product so a 2-variant same-family product counts once
      const seenColorsForProduct = new Set<string>();
      for (const variant of prod.variants) {
        const entry = normalizeColorFamily(variant.colorFamily || variant.colorName);
        if (!seenColorsForProduct.has(entry.slug)) {
          seenColorsForProduct.add(entry.slug);
          const bucket = colorMap.get(entry.slug) ?? {
            value: entry.slug,
            slug: entry.slug,
            name: entry.label,
            label: entry.label,
            hex: entry.hex,
            count: 0,
          };
          bucket.count += 1;
          colorMap.set(entry.slug, bucket);
        }
      }

      for (const occSlug of new Set(prod.occasionSlugs)) {
        const label = occTitleBySlug.get(occSlug) ?? occSlug;
        const bucket = occMap.get(occSlug) ?? {
          value: occSlug,
          slug: occSlug,
          name: label,
          label,
          count: 0,
        };
        bucket.count += 1;
        occMap.set(occSlug, bucket);
      }

      for (const seasonSlug of new Set(prod.seasonSlugs)) {
        const label = seasonTitleBySlug.get(seasonSlug) ?? seasonSlug;
        const bucket = seasonMap.get(seasonSlug) ?? {
          value: seasonSlug,
          slug: seasonSlug,
          name: label,
          label,
          count: 0,
        };
        bucket.count += 1;
        seasonMap.set(seasonSlug, bucket);
      }
    }

    const byCountDesc = (a: CatalogFacetBucket, b: CatalogFacetBucket) =>
      b.count - a.count || a.label.localeCompare(b.label);

    return {
      categories: Array.from(catMap.values()).sort(byCountDesc),
      brands: Array.from(brandMap.values()).sort(byCountDesc),
      productLines: Array.from(lineMap.values()).sort(byCountDesc),
      colorFamilies: Array.from(colorMap.values()).sort(byCountDesc),
      occasions: Array.from(occMap.values()).sort(byCountDesc),
      seasons: Array.from(seasonMap.values()).sort(byCountDesc),
      priceRange: {
        minVnd: minVnd === Number.MAX_SAFE_INTEGER ? 0 : minVnd,
        maxVnd,
      },
    };
  }

  private setPublishedStorefrontSnapshot(
    publishedProducts: readonly ProductSpuDto[],
    occRows: ReadonlyArray<{ slug: string; title: string }>,
    seasonRows: ReadonlyArray<{ slug: string; title: string }>,
  ): StorefrontPublishedSnapshot {
    const cleanProducts = publishedProducts.map(stripSensitiveProductFields);
    const byId = new Map<string, ProductSpuDto>(cleanProducts.map((p) => [p.id, p]));
    const occTitleBySlug = new Map(occRows.map((r) => [r.slug, r.title]));
    const seasonTitleBySlug = new Map(seasonRows.map((r) => [r.slug, r.title]));
    const facetDistribution = this.buildFacetDistributionFromMaps(
      cleanProducts,
      occTitleBySlug,
      seasonTitleBySlug,
    );
    const snapshot: StorefrontPublishedSnapshot = {
      loadedAt: Date.now(),
      products: cleanProducts,
      byId,
      facetDistribution,
      occTitleBySlug,
      seasonTitleBySlug,
    };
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
      return this.buildFacetDistributionFromMaps(
        products,
        preloadedMaps.occTitleBySlug,
        preloadedMaps.seasonTitleBySlug,
      );
    }
    if (
      this.publishedSnapshot &&
      Date.now() - this.publishedSnapshot.loadedAt < PUBLISHED_SNAPSHOT_TTL_MS
    ) {
      return this.buildFacetDistributionFromMaps(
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
    return this.buildFacetDistributionFromMaps(products, occTitleBySlug, seasonTitleBySlug);
  }

  public async listProducts(
    filters: ProductListFilters,
  ): Promise<ProductListResult> {
    const startedAt = Date.now();
    const page = Math.max(1, filters.page ?? 1);
    const pageSize = Math.min(200, Math.max(1, filters.pageSize ?? 20));
    const offset = (page - 1) * pageSize;
    const includeCostFields = Boolean(filters.includeCostFields);
    const includeArchived = filters.includeArchived;
    const statusFilter =
      filters.status ??
      (includeCostFields || includeArchived === true
        ? undefined
        : ProductStatus.PUBLISHED);

    const effectiveColorFilter = (filters.colorFamily ?? filters.color)?.trim() || undefined;
    const canUsePublishedSnapshot =
      !includeCostFields &&
      statusFilter === ProductStatus.PUBLISHED &&
      !filters.categoryId;

    // Load base scope for dynamic facetDistribution (always accurate across both Meilisearch & PostgreSQL paths)
    const baseWhereClauses: string[] = [];
    const baseWhereParams: unknown[] = [];
    if (statusFilter) {
      baseWhereParams.push(statusFilter);
      baseWhereClauses.push(`p.status = $${baseWhereParams.length}`);
    } else if (includeArchived === false) {
      baseWhereClauses.push(`p.status <> 'ARCHIVED'`);
    }
    if (!includeCostFields) {
      baseWhereClauses.push(STOREFRONT_COPYRIGHT_VALID_SQL);
    }
    if (filters.categoryId && UUID_REGEX.test(filters.categoryId)) {
      baseWhereParams.push(filters.categoryId);
      baseWhereClauses.push(`p.category_id = $${baseWhereParams.length}`);
    }

    // Try Meilisearch first whenever search query or storefront faceted filtering is used
    const shouldUseMeili = Boolean(
      !filters.categoryId &&
        !filters.brandId &&
        includeArchived === undefined &&
        (filters.q?.trim() ||
          (!includeCostFields &&
            (filters.categorySlug ||
              filters.brandSlug ||
              filters.productLineId ||
              filters.productLineSlug ||
              filters.size ||
              filters.inStockSize ||
              filters.inStock !== undefined ||
              effectiveColorFilter ||
              filters.occasion ||
              filters.season ||
              filters.isTryonEnabled !== undefined))),
    );

    if (shouldUseMeili) {
      const meiliResult = await this.meili.searchProducts({
        q: filters.q,
        brandSlug: filters.brandSlug,
        productLineId: filters.productLineId,
        productLineSlug: filters.productLineSlug,
        categorySlug: filters.categorySlug,
        size: filters.size,
        inStockSize: filters.inStockSize,
        inStock: filters.inStock,
        colorFamily: effectiveColorFilter,
        color: effectiveColorFilter,
        occasion: filters.occasion,
        season: filters.season,
        gender: filters.gender,
        isTryonEnabled: filters.isTryonEnabled,
        minPriceVnd: filters.minPriceVnd,
        maxPriceVnd: filters.maxPriceVnd,
        status: statusFilter,
        sort: filters.sort,
        limit: pageSize,
        offset,
      });

      if (meiliResult.usedMeilisearch) {
        if (canUsePublishedSnapshot) {
          const snapshot = await this.getPublishedStorefrontSnapshot();
          const facetDistribution = snapshot.facetDistribution;

          if (meiliResult.hitIds.length === 0) {
            return {
              items: [],
              total: 0,
              page,
              pageSize,
              limit: pageSize,
              totalPages: 1,
              pagination: {
                page,
                limit: pageSize,
                total: 0,
                totalPages: 1,
              },
              facetDistribution,
              usedMeilisearch: true,
              processingTimeMs: meiliResult.processingTimeMs,
            };
          }

          // Hydrate directly from cached in-memory snapshot (0 redundant SQL queries)
          const missingIds = meiliResult.hitIds.filter((id) => !snapshot.byId.has(id));
          let extraById: Map<string, ProductSpuDto> | null = null;
          if (missingIds.length > 0) {
            const extraHydrated = await this.loadProductsByWhere(
              `p.id = ANY($1::uuid[]) AND p.status = $2 AND ${STOREFRONT_COPYRIGHT_VALID_SQL}`,
              [missingIds, ProductStatus.PUBLISHED],
              false,
            );
            extraById = new Map(
              extraHydrated.map((p) => [p.id, stripSensitiveProductFields(p)]),
            );
          }

          const ordered = meiliResult.hitIds
            .map((id) => snapshot.byId.get(id) ?? extraById?.get(id))
            .filter((p): p is ProductSpuDto => p !== undefined);

          const totalPages = Math.max(1, Math.ceil(meiliResult.totalHits / pageSize));
          return {
            items: ordered,
            total: meiliResult.totalHits,
            page,
            pageSize,
            limit: pageSize,
            totalPages,
            pagination: {
              page,
              limit: pageSize,
              total: meiliResult.totalHits,
              totalPages,
            },
            facetDistribution,
            usedMeilisearch: true,
            processingTimeMs: meiliResult.processingTimeMs,
          };
        }

        // Non-cached Meilisearch branch (admin/cost fields or non-PUBLISHED filter): load ONCE and reuse!
        const baseProducts = await this.loadProductsByWhere(
          baseWhereClauses.join(' AND '),
          baseWhereParams,
          includeCostFields,
        );
        const facetDistribution = await this.computeFacetDistribution(baseProducts);

        if (meiliResult.hitIds.length === 0) {
          return {
            items: [],
            total: 0,
            page,
            pageSize,
            limit: pageSize,
            totalPages: 1,
            pagination: {
              page,
              limit: pageSize,
              total: 0,
              totalPages: 1,
            },
            facetDistribution,
            usedMeilisearch: true,
            processingTimeMs: meiliResult.processingTimeMs,
          };
        }

        const byId = new Map(baseProducts.map((p) => [p.id, p]));
        const ordered = meiliResult.hitIds
          .map((id) => byId.get(id))
          .filter((p): p is ProductSpuDto => p !== undefined)
          .map((p) => (includeCostFields ? p : stripSensitiveProductFields(p)));

        const totalPages = Math.max(1, Math.ceil(meiliResult.totalHits / pageSize));
        return {
          items: ordered,
          total: meiliResult.totalHits,
          page,
          pageSize,
          limit: pageSize,
          totalPages,
          pagination: {
            page,
            limit: pageSize,
            total: meiliResult.totalHits,
            totalPages,
          },
          facetDistribution,
          usedMeilisearch: true,
          processingTimeMs: meiliResult.processingTimeMs,
        };
      }
    }

    // Direct PostgreSQL fallback (full Vietnamese accent-insensitive filtering + B12 colorFamily/sort/facets)
    const publishedSnap = canUsePublishedSnapshot
      ? await this.getPublishedStorefrontSnapshot()
      : null;
    const all = publishedSnap
      ? publishedSnap.products
      : await this.loadProductsByWhere(
          baseWhereClauses.join(' AND '),
          baseWhereParams,
          includeCostFields,
        );

    const foldedQ = filters.q ? foldVietnamese(filters.q) : '';
    const matchesSearchQ = (prod: ProductSpuDto): boolean => {
      if (!foldedQ) return true;
      const skuText = prod.variants
        .flatMap((v) => v.skus.map((s) => s.skuCode))
        .join(' ');
      const haystack = foldVietnamese(
        `${prod.name} ${prod.slug} ${prod.subtitle ?? ''} ${prod.brandName} ${prod.brandSlug ?? ''} ${prod.productLineName ?? ''} ${prod.productLineSlug ?? ''} ${prod.categoryName} ${prod.fabricComposition} ${prod.description} ${skuText}`,
      );
      const tokens = foldedQ.split(' ').filter(Boolean);
      const synonymsFallback =
        foldedQ.includes('vay di tiec') && haystack.includes('dam du tiec');
      return synonymsFallback || tokens.every((tok) => haystack.includes(tok));
    };

    const searchScoped = foldedQ ? all.filter(matchesSearchQ) : all;
    const facetDistribution =
      publishedSnap && !foldedQ
        ? publishedSnap.facetDistribution
        : await this.computeFacetDistribution(
            searchScoped,
            publishedSnap
              ? {
                  occTitleBySlug: publishedSnap.occTitleBySlug,
                  seasonTitleBySlug: publishedSnap.seasonTitleBySlug,
                }
              : undefined,
          );

    const normalizedColorFilter = effectiveColorFilter
      ? normalizeColorFamily(effectiveColorFilter)
      : null;
    const foldedColorFilter = effectiveColorFilter
      ? foldVietnamese(effectiveColorFilter)
      : '';

    const filtered = searchScoped.filter((prod) => {
      if (filters.categoryId && !UUID_REGEX.test(filters.categoryId)) {
        if (prod.categoryId !== filters.categoryId && prod.categorySlug !== filters.categoryId) {
          return false;
        }
      }
      if (filters.categorySlug && prod.categorySlug !== filters.categorySlug) {
        return false;
      }
      if (filters.brandId && prod.brandId !== filters.brandId) {
        return false;
      }
      if (
        filters.brandSlug &&
        prod.brandSlug?.toLowerCase() !== filters.brandSlug.toLowerCase()
      ) {
        return false;
      }
      if (filters.productLineId && prod.productLineId !== filters.productLineId) {
        return false;
      }
      if (
        filters.productLineSlug &&
        prod.productLineSlug?.toLowerCase() !== filters.productLineSlug.toLowerCase()
      ) {
        return false;
      }
      if (filters.gender && prod.gender !== filters.gender.toUpperCase()) {
        return false;
      }
      if (
        filters.isTryonEnabled !== undefined &&
        prod.isTryonEnabled !== filters.isTryonEnabled
      ) {
        return false;
      }
      if (
        filters.minPriceVnd !== undefined &&
        prod.minPriceVnd < filters.minPriceVnd
      ) {
        return false;
      }
      if (
        filters.maxPriceVnd !== undefined &&
        prod.minPriceVnd > filters.maxPriceVnd
      ) {
        return false;
      }
      if (filters.occasion && !prod.occasionSlugs.includes(filters.occasion)) {
        return false;
      }
      if (filters.season && !prod.seasonSlugs.includes(filters.season)) {
        return false;
      }
      if (filters.inStock === true) {
        const hasAnyStock = prod.variants.some((v) => v.skus.some((s) => s.inStock));
        if (!hasAnyStock) return false;
      }
      if (filters.size) {
        const want = filters.size.toUpperCase();
        const hasSize = prod.variants.some((v) =>
          v.skus.some((s) => s.sizeCode === want),
        );
        if (!hasSize) return false;
      }
      if (filters.inStockSize) {
        const want = filters.inStockSize.toUpperCase();
        const hasStock = prod.variants.some((v) =>
          v.skus.some((s) => s.sizeCode === want && s.inStock),
        );
        if (!hasStock) return false;
      }
      if (effectiveColorFilter) {
        const hasColor = prod.variants.some((v) => {
          const variantFamily = normalizeColorFamily(v.colorFamily || v.colorName);
          if (
            normalizedColorFilter &&
            normalizedColorFilter.slug !== 'khac' &&
            variantFamily.slug === normalizedColorFilter.slug
          ) {
            return true;
          }
          if (v.colorFamily && foldVietnamese(v.colorFamily).includes(foldedColorFilter)) {
            return true;
          }
          return foldVietnamese(v.colorName).includes(foldedColorFilter);
        });
        if (!hasColor) return false;
      }
      return true;
    });

    type WithFitStats = ProductSpuDto & { fitStats?: ProductFitStatsDto | null };
    if (filters.sort === 'price_asc' || filters.sort === 'minPriceVnd:asc') {
      filtered.sort((a, b) => a.minPriceVnd - b.minPriceVnd);
    } else if (
      filters.sort === 'price_desc' ||
      filters.sort === 'minPriceVnd:desc'
    ) {
      filtered.sort((a, b) => b.minPriceVnd - a.minPriceVnd);
    } else if (filters.sort === 'newest' || filters.sort === 'createdAt:desc') {
      filtered.sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      );
    } else if (filters.sort === 'rating') {
      filtered.sort((a, b) => {
        const ra = Number((a as WithFitStats).fitStats?.averageRating ?? 0);
        const rb = Number((b as WithFitStats).fitStats?.averageRating ?? 0);
        if (rb !== ra) return rb - ra;
        const ca = Number((a as WithFitStats).fitStats?.totalReviews ?? 0);
        const cb = Number((b as WithFitStats).fitStats?.totalReviews ?? 0);
        return cb - ca || a.name.localeCompare(b.name);
      });
    } else if (filters.sort === 'bestseller') {
      filtered.sort((a, b) => {
        const ca = Number((a as WithFitStats).fitStats?.totalReviews ?? 0);
        const cb = Number((b as WithFitStats).fitStats?.totalReviews ?? 0);
        if (cb !== ca) return cb - ca;
        const ra = Number((a as WithFitStats).fitStats?.averageRating ?? 0);
        const rb = Number((b as WithFitStats).fitStats?.averageRating ?? 0);
        return rb - ra || a.name.localeCompare(b.name);
      });
    }

    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const pageItems = filtered
      .slice(offset, offset + pageSize)
      .map((p) => (includeCostFields ? p : stripSensitiveProductFields(p)));

    return {
      items: pageItems,
      total,
      page,
      pageSize,
      limit: pageSize,
      totalPages,
      pagination: {
        page,
        limit: pageSize,
        total,
        totalPages,
      },
      facetDistribution,
      usedMeilisearch: false,
      processingTimeMs: Date.now() - startedAt,
    };
  }

  public async getSimilarProducts(
    slugOrId: string,
    limitRaw = 6,
  ): Promise<{ productId: string; productSlug: string; items: ProductSpuDto[] }> {
    const key = slugOrId.trim();
    const isUuid = UUID_REGEX.test(key);
    const targetList = await this.loadProductsByWhere(
      isUuid ? 'p.id = $1::uuid' : 'p.slug = $1',
      [key],
      false,
    );
    const target = targetList[0];
    if (!target) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Product "${slugOrId}" not found`,
      });
    }

    const limit = Math.min(20, Math.max(1, Math.trunc(limitRaw)));
    const candidates = await this.loadProductsByWhere(
      `p.status = $1 AND COALESCE(p.is_active, TRUE) = TRUE AND p.id <> $2::uuid AND ${STOREFRONT_COPYRIGHT_VALID_SQL}`,
      [ProductStatus.PUBLISHED, target.id],
      false,
    );

    const targetOcc = new Set(target.occasionSlugs);
    const targetSeason = new Set(target.seasonSlugs);

    const scored = candidates
      .map((cand) => {
        let score = 0;
        if (cand.categoryId === target.categoryId) score += 4;
        for (const occ of cand.occasionSlugs) {
          if (targetOcc.has(occ)) score += 2;
        }
        for (const s of cand.seasonSlugs) {
          if (targetSeason.has(s)) score += 1;
        }
        if (cand.stockStatusSummary !== StockStatusSummary.OUT_OF_STOCK) {
          score += 1;
        }
        return { cand, score };
      })
      .sort((a, b) => b.score - a.score || a.cand.name.localeCompare(b.cand.name))
      .slice(0, limit)
      .map(({ cand }) => stripSensitiveProductFields(cand));

    return {
      productId: target.id,
      productSlug: target.slug,
      items: scored,
    };
  }

  /**
   * Social Product Feeds Source (`GET /v1/catalog/feeds/products`):
   * Strictly returns 100% ACTIVE (`status = 'PUBLISHED' AND is_active = TRUE`) products/SKUs,
   * Layer-5 clean (0 cost/supplier fields), ready for Google Shopping XML / Meta CSV / TikTok JSON.
   */
  public async getSocialFeedProducts(): Promise<SocialFeedProductsResponse> {
    const activeProducts = await this.loadProductsByWhere(
      `p.status = $1 AND COALESCE(p.is_active, TRUE) = TRUE AND ${STOREFRONT_COPYRIGHT_VALID_SQL}`,
      [ProductStatus.PUBLISHED],
      false,
    );
    const cleanProducts = activeProducts.map(stripSensitiveProductFields);

    const items: SocialFeedProductItem[] = [];
    for (const prod of cleanProducts) {
      const galleryUrls = Array.isArray((prod as { galleryImages?: Array<{ url?: string }> }).galleryImages)
        ? ((prod as { galleryImages?: Array<{ url?: string }> }).galleryImages ?? [])
            .map((g) => g.url)
            .filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
        : [];

      for (const variant of prod.variants) {
        const primaryImage =
          variant.lookbookMainUrl ||
          prod.ogImageUrl ||
          variant.rackFrontUrl ||
          variant.tryonFlatPreviewUrl ||
          galleryUrls[0] ||
          `/images/products/${prod.slug}.webp`;
        const additionalImages = Array.from(
          new Set(
            [
              variant.rackFrontUrl,
              variant.rackBackUrl,
              variant.tryonFlatPreviewUrl,
              ...galleryUrls,
            ].filter((u): u is string => Boolean(u && u !== primaryImage)),
          ),
        );
        const colorFamily =
          variant.colorFamily?.trim() || normalizeColorFamily(variant.colorName).label;

        for (const sku of variant.skus) {
          const skuExt = sku as SkuDto & { barcode?: string | null; isActive?: boolean };
          if (skuExt.isActive === false) {
            continue;
          }
          const basePrice = Math.max(0, Math.round(sku.basePriceVnd));
          const rawSale = Math.max(0, Math.round(sku.salePriceVnd));
          const hasDiscount = rawSale > 0 && rawSale < basePrice;
          const salePriceVnd = hasDiscount ? rawSale : null;
          const effectivePriceVnd = hasDiscount ? rawSale : basePrice;

          items.push({
            id: sku.skuCode,
            skuId: sku.id,
            productId: prod.id,
            itemGroupId: prod.slug,
            slug: prod.slug,
            title: `${prod.name} — ${variant.colorName} (Size ${sku.sizeCode})`,
            description: prod.seoDescription || prod.description || prod.subtitle || prod.name,
            canonicalPath: `/san-pham/${prod.slug}`,
            imageUrl: primaryImage,
            additionalImageUrls: additionalImages,
            priceVnd: basePrice,
            salePriceVnd,
            effectivePriceVnd,
            currency: 'VND',
            availability: sku.inStock ? 'in_stock' : 'out_of_stock',
            condition: 'new',
            sku: sku.skuCode,
            mpn: sku.skuCode,
            gtin: skuExt.barcode ?? null,
            brand: prod.brandName || 'TryVibe Atelier',
            category: prod.categoryName,
            categorySlug: prod.categorySlug,
            color: variant.colorName,
            colorFamily,
            colorHex: variant.colorHex,
            size: sku.sizeCode,
          });
        }
      }
    }

    return {
      generatedAt: new Date().toISOString(),
      totalActiveProducts: cleanProducts.length,
      totalFeedItems: items.length,
      currency: 'VND',
      items,
    };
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
    const isUuid = UUID_REGEX.test(idOrSlug);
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
      updatedAt: toIsoString(row.updated_at),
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
      this.listCategories(),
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

    const seasons: SeasonalCollectionDto[] = this.buildHydratedSeasons(
      seasonsRes.rows,
      cleanProducts,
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
      brand: 'TryVibe · Fashion Atelier',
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
    let product: ProductSpuDto;
    if (request.productId && UUID_REGEX.test(request.productId)) {
      product = await this.getAdminProductByIdOrSlug(request.productId);
    } else if (request.productSlug) {
      product = await this.getAdminProductByIdOrSlug(request.productSlug);
    } else if (request.productId) {
      product = await this.getAdminProductByIdOrSlug(request.productId);
    } else {
      throw new BadRequestException('Either productId or productSlug is required');
    }

    let chart = product.sizeChart ?? null;
    if (!chart) {
      const charts = await this.listSizeCharts();
      chart = charts[0] ?? null;
    }
    if (!chart) {
      throw new NotFoundException('No size chart available for this product');
    }

    const availableSizes = Array.from(
      new Set(
        product.variants.flatMap((v) =>
          v.skus.filter((s) => s.inStock).map((s) => s.sizeCode),
        ),
      ),
    );

    const liveFitStats = await this.fetchLiveFitStatsForProduct(product.id);
    let fitStats: ProductFitStatsDto | null = liveFitStats;
    if (!fitStats) {
      const storedMap = await this.loadStoredFitStatsMap([product.id]);
      fitStats = storedMap.get(product.id) ?? null;
    }

    return computeHonestSizeRecommendation({
      request,
      sizeChart: chart,
      fitType: product.fitType,
      stretchLevel: product.stretchLevel,
      fitCalibrationNote: product.fitCalibrationNote,
      fitStats,
      availableSizes,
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
      params.push(filters.productLineSlug.trim().toLowerCase());
      clauses.push(`LOWER(pl.slug) = $${params.length}`);
    }
    if (filters?.productLineId?.trim()) {
      if (!UUID_REGEX.test(filters.productLineId.trim())) {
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

  private mapOccasionRow(
    occ: OccasionDbRow,
    occItems: Array<{ occasion_id: string; product_id: string; slot_label: string }>,
    productById: Map<string, ProductSpuDto>,
  ): OccasionViewDto {
    const linkedRows = occItems.filter(
      (row) => row.occasion_id === occ.id && productById.has(row.product_id),
    );
    const allLinkedProducts = linkedRows.map((row) => productById.get(row.product_id)!);
    const featuredProducts = allLinkedProducts.slice(0, 8);

    const items: OccasionLookbookItemDto[] = linkedRows.slice(0, 8).map((row) => {
      const p = productById.get(row.product_id)!;
      const v0 =
        p.variants.find((v) => !/-v\d+-lookbook/i.test(v.lookbookMainUrl ?? '')) ??
        p.variants[0];
      return {
        productId: p.id,
        slug: p.slug,
        name: p.name,
        minPriceVnd: p.minPriceVnd,
        lookbookMainUrl: v0?.lookbookMainUrl ?? null,
        heroCutoutUrl: v0?.rackFrontUrl ?? v0?.lookbookMainUrl ?? null,
        tryonFlatPreviewUrl:
          v0?.tryonFlatPreviewUrl ?? p.tryonFlatAssetUrl ?? null,
        macroImageUrl: null,
        isTryonEnabled: p.isTryonEnabled,
        slotLabel: row.slot_label || 'FEATURED',
      };
    });

    const coverImageUrl = occ.cover_image_url ?? occ.hero_image_url ?? null;

    return {
      id: occ.id,
      slug: occ.slug,
      key: occ.slug,
      name: occ.title,
      title: occ.title,
      tagline: occ.subtitle,
      description: occ.description ?? occ.subtitle,
      coverImageUrl,
      heroImageUrl: occ.hero_image_url ?? coverImageUrl,
      themeBg: occ.palette_bg,
      themeInk: occ.palette_ink,
      themeAccent: occ.palette_accent,
      isDark: Boolean(occ.is_dark),
      badgeTag: occ.badge_tag,
      heroCutoutUrl: coverImageUrl ?? items[0]?.heroCutoutUrl ?? null,
      macroImageUrl: items[0]?.macroImageUrl ?? null,
      sortOrder: Number(occ.sort_order),
      isActive: occ.is_active !== false,
      spuIds: allLinkedProducts.map((p) => p.id),
      productSlugs: allLinkedProducts.map((p) => p.slug),
      featuredProducts,
      items,
      seoTitle: occ.seo_title ?? null,
      seoDescription: occ.seo_description ?? null,
      ogImageUrl: occ.og_image_url ?? coverImageUrl ?? null,
      ...(occ.updated_at ? { updatedAt: toIsoString(occ.updated_at) } : {}),
    };
  }

  public async listOccasions(filters?: {
    activeOnly?: boolean;
  }): Promise<OccasionViewDto[]> {
    const db = await this.dbService.getClient();
    const isActiveOnly = filters?.activeOnly === true;
    const whereOcc = isActiveOnly ? 'WHERE COALESCE(is_active, TRUE) = TRUE' : '';
    const productWhere = isActiveOnly
      ? `p.status = $1 AND ${STOREFRONT_COPYRIGHT_VALID_SQL}`
      : `p.status <> 'ARCHIVED'`;
    const productParams = isActiveOnly ? [ProductStatus.PUBLISHED] : [];
    const [products, occasionsRes, occItemsRes] = await Promise.all([
      this.loadProductsByWhere(productWhere, productParams, false),
      db.query<OccasionDbRow>(
        `SELECT * FROM occasion_lookbooks ${whereOcc} ORDER BY sort_order ASC, title ASC`,
      ),
      db.query<{ occasion_id: string; product_id: string; slot_label: string }>(
        'SELECT occasion_id, product_id, slot_label FROM occasion_lookbook_items ORDER BY sort_order ASC',
      ),
    ]);

    const cleanProducts = products.map(stripSensitiveProductFields);
    const productById = new Map(cleanProducts.map((p) => [p.id, p]));

    return occasionsRes.rows.map((occ) =>
      this.mapOccasionRow(occ, occItemsRes.rows, productById),
    );
  }

  public async getOccasionByIdOrSlug(
    idOrSlug: string,
    filters?: { activeOnly?: boolean },
  ): Promise<OccasionViewDto> {
    const db = await this.dbService.getClient();
    const isUuid = UUID_REGEX.test(idOrSlug);
    const isActiveOnly = filters?.activeOnly === true;
    const productWhere = isActiveOnly
      ? `p.status = $1 AND ${STOREFRONT_COPYRIGHT_VALID_SQL}`
      : `p.status <> 'ARCHIVED'`;
    const productParams = isActiveOnly ? [ProductStatus.PUBLISHED] : [];
    const activeOccFilter = isActiveOnly ? ' AND COALESCE(is_active, TRUE) = TRUE' : '';
    const [products, occRes, occItemsRes] = await Promise.all([
      this.loadProductsByWhere(productWhere, productParams, false),
      db.query<OccasionDbRow>(
        `SELECT * FROM occasion_lookbooks WHERE ${isUuid ? 'id = $1' : 'slug = $1'}${activeOccFilter} LIMIT 1`,
        [idOrSlug],
      ),
      db.query<{ occasion_id: string; product_id: string; slot_label: string }>(
        'SELECT occasion_id, product_id, slot_label FROM occasion_lookbook_items ORDER BY sort_order ASC',
      ),
    ]);
    const occ = occRes.rows[0];
    if (!occ) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Occasion "${idOrSlug}" not found`,
      });
    }
    const cleanProducts = products.map(stripSensitiveProductFields);
    const productById = new Map(cleanProducts.map((p) => [p.id, p]));
    return this.mapOccasionRow(occ, occItemsRes.rows, productById);
  }

  private async resolveProductRefs(
    spuIds?: string[],
    productSlugs?: string[],
  ): Promise<Array<{ id: string; slug: string }>> {
    const db = await this.dbService.getClient();
    const validIds = (spuIds ?? []).filter((id) => UUID_REGEX.test(id));
    const slugCandidates = [
      ...(productSlugs ?? []),
      ...(spuIds ?? []).filter((id) => !UUID_REGEX.test(id)),
    ]
      .map((s) => s.trim())
      .filter(Boolean);

    if (validIds.length === 0 && slugCandidates.length === 0) {
      return [];
    }

    const clauses: string[] = [];
    const params: unknown[] = [];
    if (validIds.length > 0) {
      params.push(validIds);
      clauses.push(`id = ANY($${params.length}::uuid[])`);
    }
    if (slugCandidates.length > 0) {
      params.push(slugCandidates);
      clauses.push(`slug = ANY($${params.length}::text[])`);
    }

    const res = await db.query<{ id: string; slug: string }>(
      `SELECT id, slug FROM products WHERE ${clauses.join(' OR ')}`,
      params,
    );
    const byId = new Map(res.rows.map((r) => [r.id, r]));
    const bySlug = new Map(res.rows.map((r) => [r.slug, r]));
    const ordered: Array<{ id: string; slug: string }> = [];
    const seen = new Set<string>();

    for (const ref of [...(spuIds ?? []), ...(productSlugs ?? [])]) {
      const found = byId.get(ref) ?? bySlug.get(ref);
      if (found && !seen.has(found.id)) {
        seen.add(found.id);
        ordered.push(found);
      }
    }
    return ordered;
  }

  private async syncProductJsonTagSlug(
    column: 'occasion_slugs' | 'season_slugs',
    slug: string,
    linkedProductIds: string[],
  ): Promise<void> {
    const db = await this.dbService.getClient();
    const linkedSet = new Set(linkedProductIds);
    const rowsRes = await db.query<{ id: string; slugs: string[] | string }>(
      `SELECT id, ${column} AS slugs FROM products`,
    );
    for (const row of rowsRes.rows) {
      const current = parseJsonField<string[]>(row.slugs, []);
      const hasSlug = current.includes(slug);
      const shouldHave = linkedSet.has(row.id);
      if (shouldHave && !hasSlug) {
        const next = [...current, slug];
        await db.query(
          `UPDATE products SET ${column} = $2::jsonb, updated_at = NOW() WHERE id = $1`,
          [row.id, JSON.stringify(next)],
        );
      } else if (!shouldHave && hasSlug) {
        const next = current.filter((s) => s !== slug);
        await db.query(
          `UPDATE products SET ${column} = $2::jsonb, updated_at = NOW() WHERE id = $1`,
          [row.id, JSON.stringify(next)],
        );
      }
    }
  }

  public async createOccasion(
    input: CreateOccasionInput,
  ): Promise<OccasionViewDto> {
    const db = await this.dbService.getClient();
    const slug = (
      input.slug?.trim() ||
      input.key?.trim() ||
      slugifyVietnamese(input.name)
    ).toLowerCase();
    if (!slug) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Occasion slug is required',
      });
    }

    const dup = await db.query<{ id: string }>(
      'SELECT id FROM occasion_lookbooks WHERE LOWER(slug) = LOWER($1)',
      [slug],
    );
    if (dup.rows.length > 0) {
      throw new ConflictException({
        code: ErrorCode.CONFLICT,
        message: `Occasion slug "${slug}" already exists`,
      });
    }

    const id = randomUUID();
    const coverImageUrl =
      input.coverImageUrl ?? input.heroImageUrl ?? input.heroCutoutUrl ?? null;
    const subtitle =
      input.tagline?.trim() || input.description?.trim() || input.name.trim();
    const linkedProducts = await this.resolveProductRefs(
      input.spuIds,
      input.productSlugs,
    );

    await db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO occasion_lookbooks (
           id, slug, title, subtitle, description, palette_bg, palette_ink, palette_accent,
           is_dark, badge_tag, hero_image_url, cover_image_url, sort_order, is_active,
           seo_title, seo_description, og_image_url, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8,
           $9, $10, $11, $12, $13, $14,
           $15, $16, $17, NOW()
         )`,
        [
          id,
          slug,
          input.name.trim(),
          subtitle,
          input.description ?? subtitle,
          input.themeBg ?? '#FBF7EF',
          input.themeInk ?? '#1C1410',
          input.themeAccent ?? '#B08A4A',
          Boolean(input.isDark ?? false),
          input.badgeTag ?? null,
          coverImageUrl,
          coverImageUrl,
          Number(input.sortOrder ?? 0),
          input.isActive ?? true,
          input.seoTitle ?? null,
          input.seoDescription ?? null,
          input.ogImageUrl ?? coverImageUrl,
        ],
      );

      for (let i = 0; i < linkedProducts.length; i += 1) {
        await tx.query(
          `INSERT INTO occasion_lookbook_items (id, occasion_id, product_id, slot_label, sort_order)
           VALUES ($1, $2, $3, 'FEATURED', $4)
           ON CONFLICT (occasion_id, product_id) DO NOTHING`,
          [randomUUID(), id, linkedProducts[i].id, i],
        );
      }
    });

    if (linkedProducts.length > 0) {
      await this.syncProductJsonTagSlug(
        'occasion_slugs',
        slug,
        linkedProducts.map((p) => p.id),
      );
    }

    await this.invalidateStorefrontCaches();
    return this.getOccasionByIdOrSlug(id);
  }

  public async updateOccasion(
    idOrSlug: string,
    input: UpdateOccasionInput,
  ): Promise<OccasionViewDto> {
    const db = await this.dbService.getClient();
    const isUuid = UUID_REGEX.test(idOrSlug);
    const existingRes = await db.query<OccasionDbRow>(
      `SELECT * FROM occasion_lookbooks WHERE ${isUuid ? 'id = $1' : 'slug = $1'} LIMIT 1`,
      [idOrSlug],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Occasion "${idOrSlug}" not found`,
      });
    }

    let nextSlug = existing.slug;
    const requestedSlug = (input.slug ?? input.key)?.trim().toLowerCase();
    if (requestedSlug && requestedSlug !== existing.slug.toLowerCase()) {
      const dup = await db.query<{ id: string }>(
        'SELECT id FROM occasion_lookbooks WHERE LOWER(slug) = LOWER($1) AND id <> $2',
        [requestedSlug, existing.id],
      );
      if (dup.rows.length > 0) {
        throw new ConflictException({
          code: ErrorCode.CONFLICT,
          message: `Occasion slug "${requestedSlug}" already exists`,
        });
      }
      nextSlug = requestedSlug;
    }

    const nextCover =
      input.coverImageUrl !== undefined
        ? input.coverImageUrl
        : input.heroImageUrl !== undefined
          ? input.heroImageUrl
          : input.heroCutoutUrl !== undefined
            ? input.heroCutoutUrl
            : (existing.cover_image_url ?? existing.hero_image_url);

    const hasLinksUpdate =
      input.spuIds !== undefined || input.productSlugs !== undefined;
    const linkedProducts = hasLinksUpdate
      ? await this.resolveProductRefs(input.spuIds, input.productSlugs)
      : [];

    await db.transaction(async (tx) => {
      await tx.query(
        `UPDATE occasion_lookbooks SET
           slug = $2,
           title = $3,
           subtitle = $4,
           description = $5,
           palette_bg = $6,
           palette_ink = $7,
           palette_accent = $8,
           is_dark = $9,
           badge_tag = $10,
           hero_image_url = $11,
           cover_image_url = $12,
           sort_order = $13,
           is_active = $14,
           seo_title = $15,
           seo_description = $16,
           og_image_url = $17,
           updated_at = NOW()
         WHERE id = $1`,
        [
          existing.id,
          nextSlug,
          input.name !== undefined ? input.name.trim() : existing.title,
          input.tagline !== undefined ? input.tagline.trim() : existing.subtitle,
          input.description !== undefined
            ? input.description
            : (existing.description ?? existing.subtitle),
          input.themeBg ?? existing.palette_bg,
          input.themeInk ?? existing.palette_ink,
          input.themeAccent ?? existing.palette_accent,
          input.isDark !== undefined ? Boolean(input.isDark) : Boolean(existing.is_dark),
          input.badgeTag !== undefined ? input.badgeTag : existing.badge_tag,
          nextCover,
          nextCover,
          input.sortOrder !== undefined
            ? Number(input.sortOrder)
            : Number(existing.sort_order),
          input.isActive !== undefined
            ? Boolean(input.isActive)
            : existing.is_active !== false,
          input.seoTitle !== undefined ? input.seoTitle : (existing.seo_title ?? null),
          input.seoDescription !== undefined
            ? input.seoDescription
            : (existing.seo_description ?? null),
          input.ogImageUrl !== undefined ? input.ogImageUrl : (existing.og_image_url ?? nextCover),
        ],
      );

      if (hasLinksUpdate) {
        await tx.query(
          'DELETE FROM occasion_lookbook_items WHERE occasion_id = $1',
          [existing.id],
        );
        for (let i = 0; i < linkedProducts.length; i += 1) {
          await tx.query(
            `INSERT INTO occasion_lookbook_items (id, occasion_id, product_id, slot_label, sort_order)
             VALUES ($1, $2, $3, 'FEATURED', $4)
             ON CONFLICT (occasion_id, product_id) DO NOTHING`,
            [randomUUID(), existing.id, linkedProducts[i].id, i],
          );
        }
      }
    });

    if (hasLinksUpdate) {
      await this.syncProductJsonTagSlug(
        'occasion_slugs',
        nextSlug,
        linkedProducts.map((p) => p.id),
      );
    }

    await this.invalidateStorefrontCaches();
    return this.getOccasionByIdOrSlug(existing.id);
  }

  public async deleteOccasion(
    idOrSlug: string,
  ): Promise<{ deleted: true; id: string; slug: string }> {
    const db = await this.dbService.getClient();
    const isUuid = UUID_REGEX.test(idOrSlug);
    const existingRes = await db.query<{ id: string; slug: string }>(
      `SELECT id, slug FROM occasion_lookbooks WHERE ${isUuid ? 'id = $1' : 'slug = $1'} LIMIT 1`,
      [idOrSlug],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Occasion "${idOrSlug}" not found`,
      });
    }

    await db.query('DELETE FROM occasion_lookbooks WHERE id = $1', [existing.id]);
    await this.syncProductJsonTagSlug('occasion_slugs', existing.slug, []);
    await this.invalidateStorefrontCaches();
    return { deleted: true, id: existing.id, slug: existing.slug };
  }

  private buildHydratedSeasons(
    rows: readonly SeasonDbRow[],
    cleanProducts: readonly ProductSpuDto[],
  ): HydratedSeasonCollectionDto[] {
    return rows.map((row) => hydrateSeasonCollectionDto(row, cleanProducts));
  }

  public async listSeasons(filters?: {
    activeOnly?: boolean;
  }): Promise<HydratedSeasonCollectionDto[]> {
    const db = await this.dbService.getClient();
    const isActiveOnly = filters?.activeOnly === true;
    const whereClause = isActiveOnly ? 'WHERE COALESCE(is_active, TRUE) = TRUE' : '';
    const productWhere = isActiveOnly
      ? `p.status = $1 AND ${STOREFRONT_COPYRIGHT_VALID_SQL}`
      : `p.status <> 'ARCHIVED'`;
    const productParams = isActiveOnly ? [ProductStatus.PUBLISHED] : [];
    const [products, seasonsRes] = await Promise.all([
      this.loadProductsByWhere(productWhere, productParams, false),
      db.query<SeasonDbRow>(
        `SELECT * FROM seasonal_collections ${whereClause} ORDER BY sort_order ASC, title ASC`,
      ),
    ]);

    const cleanProducts = products.map(stripSensitiveProductFields);
    return this.buildHydratedSeasons(seasonsRes.rows, cleanProducts);
  }

  public async getSeasonByIdOrSlug(
    idOrSlug: string,
    filters?: { activeOnly?: boolean },
  ): Promise<HydratedSeasonCollectionDto> {
    const db = await this.dbService.getClient();
    const isUuid = UUID_REGEX.test(idOrSlug);
    const isActiveOnly = filters?.activeOnly === true;
    const productWhere = isActiveOnly
      ? `p.status = $1 AND ${STOREFRONT_COPYRIGHT_VALID_SQL}`
      : `p.status <> 'ARCHIVED'`;
    const productParams = isActiveOnly ? [ProductStatus.PUBLISHED] : [];
    const activeSeasonFilter = isActiveOnly ? ' AND COALESCE(is_active, TRUE) = TRUE' : '';
    const [products, seasonsRes] = await Promise.all([
      this.loadProductsByWhere(productWhere, productParams, false),
      db.query<SeasonDbRow>(
        `SELECT * FROM seasonal_collections WHERE (${isUuid ? 'id = $1' : 'slug = $1 OR code = $1'})${activeSeasonFilter} LIMIT 1`,
        [idOrSlug],
      ),
    ]);
    if (seasonsRes.rows.length === 0) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Season "${idOrSlug}" not found`,
      });
    }
    const cleanProducts = products.map(stripSensitiveProductFields);
    return this.buildHydratedSeasons(seasonsRes.rows, cleanProducts)[0];
  }

  private normalizeInputSwatches(
    swatches?: SeasonSwatchEntry[],
    paletteJsonb?: SeasonSwatchEntry[] | Record<string, unknown>,
  ): SeasonSwatchEntry[] {
    if (Array.isArray(swatches)) {
      return swatches;
    }
    if (Array.isArray(paletteJsonb)) {
      return paletteJsonb;
    }
    if (paletteJsonb && typeof paletteJsonb === 'object') {
      return Object.entries(paletteJsonb)
        .filter(([, v]) => typeof v === 'string' && v.trim().length > 0)
        .map(([k, v]) => ({ name: k, hex: String(v).trim() }));
    }
    return [];
  }

  public async createSeason(
    input: CreateSeasonInput,
  ): Promise<HydratedSeasonCollectionDto> {
    const db = await this.dbService.getClient();
    const slug = (
      input.slug?.trim() ||
      input.code?.trim() ||
      slugifyVietnamese(input.name)
    ).toLowerCase();
    if (!slug) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Season slug/code is required',
      });
    }

    const dup = await db.query<{ id: string }>(
      'SELECT id FROM seasonal_collections WHERE LOWER(slug) = LOWER($1)',
      [slug],
    );
    if (dup.rows.length > 0) {
      throw new ConflictException({
        code: ErrorCode.CONFLICT,
        message: `Season slug "${slug}" already exists`,
      });
    }

    const id = randomUUID();
    const swatches = this.normalizeInputSwatches(input.swatches, input.paletteJsonb);
    const paletteHex =
      input.paletteHex?.trim() || swatches[0]?.hex || '#B08A4A';
    const heroImageUrl = input.heroImageUrl ?? input.coverAssetUrl ?? null;
    const sortOrder = Number(input.seasonOrder ?? input.sortOrder ?? 0);
    const subtitle =
      input.subtitle?.trim() || input.note?.trim() || input.materialHeadline?.trim() || input.name.trim();
    const linkedProducts = await this.resolveProductRefs(
      input.spuIds,
      input.productSlugs,
    );
    const spuIds = linkedProducts.map((p) => p.id);
    const productSlugs = Array.from(
      new Set([
        ...linkedProducts.map((p) => p.slug),
        ...(input.productSlugs ?? []),
      ]),
    );

    await db.transaction(async (tx) => {
      if (input.isCurrent === true) {
        await tx.query('UPDATE seasonal_collections SET is_current = FALSE');
      }
      await tx.query(
        `INSERT INTO seasonal_collections (
           id, slug, code, months, title, season_tag, short_name, material_headline,
           subtitle, palette_hex, hero_image_url, swatches_jsonb, palette_jsonb,
           lookbook_meta_jsonb, spu_ids_jsonb, product_slugs_jsonb,
           is_current, is_active, sort_order,
           seo_title, seo_description, og_image_url, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8,
           $9, $10, $11, $12::jsonb, $13::jsonb,
           $14::jsonb, $15::jsonb, $16::jsonb,
           $17, $18, $19,
           $20, $21, $22, NOW()
         )`,
        [
          id,
          slug,
          input.code?.trim() || slug,
          input.months?.trim() || 'T1–T12',
          input.name.trim(),
          input.seasonTag?.trim() || input.shortName?.trim() || input.name.trim(),
          input.shortName?.trim() || input.name.trim(),
          input.materialHeadline?.trim() || subtitle,
          subtitle,
          paletteHex,
          heroImageUrl,
          JSON.stringify(swatches),
          JSON.stringify(swatches),
          JSON.stringify(input.lookbookMeta ?? {}),
          JSON.stringify(spuIds),
          JSON.stringify(productSlugs),
          Boolean(input.isCurrent ?? false),
          input.isActive ?? true,
          sortOrder,
          input.seoTitle ?? null,
          input.seoDescription ?? null,
          input.ogImageUrl ?? heroImageUrl,
        ],
      );
    });

    if (spuIds.length > 0) {
      await this.syncProductJsonTagSlug('season_slugs', slug, spuIds);
    }

    await this.invalidateStorefrontCaches();
    return this.getSeasonByIdOrSlug(id);
  }

  public async updateSeason(
    idOrSlug: string,
    input: UpdateSeasonInput,
  ): Promise<HydratedSeasonCollectionDto> {
    const db = await this.dbService.getClient();
    const isUuid = UUID_REGEX.test(idOrSlug);
    const existingRes = await db.query<SeasonDbRow>(
      `SELECT * FROM seasonal_collections WHERE ${isUuid ? 'id = $1' : 'slug = $1 OR code = $1'} LIMIT 1`,
      [idOrSlug],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Season "${idOrSlug}" not found`,
      });
    }

    let nextSlug = existing.slug;
    if (input.slug && input.slug.trim().toLowerCase() !== existing.slug.toLowerCase()) {
      const candidate = input.slug.trim().toLowerCase();
      const dup = await db.query<{ id: string }>(
        'SELECT id FROM seasonal_collections WHERE LOWER(slug) = LOWER($1) AND id <> $2',
        [candidate, existing.id],
      );
      if (dup.rows.length > 0) {
        throw new ConflictException({
          code: ErrorCode.CONFLICT,
          message: `Season slug "${candidate}" already exists`,
        });
      }
      nextSlug = candidate;
    }

    const hasSwatchUpdate =
      input.swatches !== undefined || input.paletteJsonb !== undefined;
    const nextSwatches = hasSwatchUpdate
      ? this.normalizeInputSwatches(input.swatches, input.paletteJsonb)
      : parseJsonField<SeasonSwatchEntry[]>(
          existing.swatches_jsonb as SeasonSwatchEntry[] | string | null | undefined,
          [],
        );

    const hasLinksUpdate =
      input.spuIds !== undefined || input.productSlugs !== undefined;
    const linkedProducts = hasLinksUpdate
      ? await this.resolveProductRefs(input.spuIds, input.productSlugs)
      : [];
    const nextSpuIds = hasLinksUpdate
      ? linkedProducts.map((p) => p.id)
      : parseJsonField<string[]>(
          existing.spu_ids_jsonb as string[] | string | null | undefined,
          [],
        );
    const nextProductSlugs = hasLinksUpdate
      ? Array.from(
          new Set([
            ...linkedProducts.map((p) => p.slug),
            ...(input.productSlugs ?? []),
          ]),
        )
      : parseJsonField<string[]>(
          existing.product_slugs_jsonb as string[] | string | null | undefined,
          [],
        );

    const nextHero =
      input.heroImageUrl !== undefined
        ? input.heroImageUrl
        : input.coverAssetUrl !== undefined
          ? input.coverAssetUrl
          : existing.hero_image_url;
    const nextOrder =
      input.seasonOrder !== undefined
        ? Number(input.seasonOrder)
        : input.sortOrder !== undefined
          ? Number(input.sortOrder)
          : Number(existing.sort_order);
    const nextSubtitle =
      input.subtitle !== undefined
        ? input.subtitle
        : input.note !== undefined
          ? input.note
          : existing.subtitle;
    const nextLookbookMeta =
      input.lookbookMeta !== undefined
        ? (input.lookbookMeta ?? {})
        : parseJsonField<Record<string, unknown>>(
            existing.lookbook_meta_jsonb as Record<string, unknown> | string | null | undefined,
            {},
          );

    await db.transaction(async (tx) => {
      if (input.isCurrent === true) {
        await tx.query(
          'UPDATE seasonal_collections SET is_current = FALSE WHERE id <> $1',
          [existing.id],
        );
      }
      await tx.query(
        `UPDATE seasonal_collections SET
           slug = $2,
           code = $3,
           months = $4,
           title = $5,
           season_tag = $6,
           short_name = $7,
           material_headline = $8,
           subtitle = $9,
           palette_hex = $10,
           hero_image_url = $11,
           swatches_jsonb = $12::jsonb,
           palette_jsonb = $13::jsonb,
           lookbook_meta_jsonb = $14::jsonb,
           spu_ids_jsonb = $15::jsonb,
           product_slugs_jsonb = $16::jsonb,
           is_current = $17,
           is_active = $18,
           sort_order = $19,
           seo_title = $20,
           seo_description = $21,
           og_image_url = $22,
           updated_at = NOW()
         WHERE id = $1`,
        [
          existing.id,
          nextSlug,
          input.code?.trim() || existing.code || nextSlug,
          input.months?.trim() || existing.months,
          input.name?.trim() || existing.title,
          input.seasonTag?.trim() || existing.season_tag || existing.title,
          input.shortName !== undefined
            ? input.shortName.trim()
            : (existing.short_name ?? existing.title),
          input.materialHeadline !== undefined
            ? input.materialHeadline.trim()
            : (existing.material_headline ?? nextSubtitle),
          nextSubtitle,
          input.paletteHex?.trim() ||
            nextSwatches[0]?.hex ||
            existing.palette_hex ||
            '#B08A4A',
          nextHero,
          JSON.stringify(nextSwatches),
          JSON.stringify(nextSwatches),
          JSON.stringify(nextLookbookMeta),
          JSON.stringify(nextSpuIds),
          JSON.stringify(nextProductSlugs),
          input.isCurrent !== undefined
            ? Boolean(input.isCurrent)
            : Boolean(existing.is_current),
          input.isActive !== undefined
            ? Boolean(input.isActive)
            : existing.is_active !== false,
          nextOrder,
          input.seoTitle !== undefined ? input.seoTitle : (existing.seo_title ?? null),
          input.seoDescription !== undefined
            ? input.seoDescription
            : (existing.seo_description ?? null),
          input.ogImageUrl !== undefined ? input.ogImageUrl : (existing.og_image_url ?? nextHero),
        ],
      );
    });

    if (hasLinksUpdate) {
      await this.syncProductJsonTagSlug('season_slugs', nextSlug, nextSpuIds);
    }

    await this.invalidateStorefrontCaches();
    return this.getSeasonByIdOrSlug(existing.id);
  }

  public async deleteSeason(
    idOrSlug: string,
  ): Promise<{ deleted: true; id: string; slug: string }> {
    const db = await this.dbService.getClient();
    const isUuid = UUID_REGEX.test(idOrSlug);
    const existingRes = await db.query<{ id: string; slug: string }>(
      `SELECT id, slug FROM seasonal_collections WHERE ${isUuid ? 'id = $1' : 'slug = $1 OR code = $1'} LIMIT 1`,
      [idOrSlug],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Season "${idOrSlug}" not found`,
      });
    }

    await db.query('DELETE FROM seasonal_collections WHERE id = $1', [existing.id]);
    await this.syncProductJsonTagSlug('season_slugs', existing.slug, []);
    await this.invalidateStorefrontCaches();
    return { deleted: true, id: existing.id, slug: existing.slug };
  }

  public async handleFitStatsUpdated(
    productId: string,
    fitStats: ProductFitStatsDto,
  ): Promise<{ updated: boolean; productId: string }> {
    if (!UUID_REGEX.test(productId)) {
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
      const firstChart = await db.query<{ id: string }>(
        'SELECT id FROM size_charts ORDER BY code ASC LIMIT 1',
      );
      sizeChartId = firstChart.rows[0]?.id ?? null;
    }

    let resolvedBrandId: string | null = null;
    let resolvedProductLineId: string | null = null;
    let resolvedBrandName = input.brandName?.trim() || 'TryVibe Atelier';

    if (input.productLineId && input.productLineId.trim()) {
      const candidateLineId = input.productLineId.trim();
      if (!UUID_REGEX.test(candidateLineId)) {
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
      if (!UUID_REGEX.test(candidateBrandId)) {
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

    const variantsInput =
      input.variants && input.variants.length > 0
        ? input.variants
        : [
            {
              colorName: 'Trắng Ngà',
              colorHex: '#EFE7DA',
              skus: [
                {
                  sizeCode: SizeCode.S,
                  basePriceVnd: 1_950_000,
                  costPriceVnd: 650_000,
                },
                {
                  sizeCode: SizeCode.M,
                  basePriceVnd: 1_950_000,
                  costPriceVnd: 650_000,
                },
                {
                  sizeCode: SizeCode.L,
                  basePriceVnd: 1_950_000,
                  costPriceVnd: 650_000,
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
    const minPriceVnd = allPrices.length > 0 ? Math.min(...allPrices) : 1_950_000;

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
           is_tryon_enabled, tryon_garment_category, tryon_flat_asset_url,
           tryon_flat_aspect_ratio, tryon_flat_verified,
           license_id, license_expires_at,
           fit_calibration_note, min_price_vnd, stock_status_summary, status,
           size_chart_id, occasion_slugs, season_slugs,
           seo_title, seo_description, og_image_url
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7::uuid, $8::uuid,
           $9,
           $10, $11, $12, $13, $14,
           $15, $16, $17,
           $18, $19,
           $20, $21::timestamptz,
           $22, $23, $24, $25,
           $26, $27::jsonb, $28::jsonb,
           $29, $30, $31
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
          input.gender ?? Gender.WOMEN,
          effectiveAllowTryon,
          input.tryonGarmentCategory ?? TryOnGarmentCategory.NONE,
          input.tryonFlatAssetUrl ?? null,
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
          input.ogImageUrl ?? variantsInput[0]?.lookbookMainUrl ?? null,
        ],
      );

      for (let vIdx = 0; vIdx < variantsInput.length; vIdx += 1) {
        const v = variantsInput[vIdx];
        const variantId = randomUUID();
        const variantColorFamily =
          v.colorFamily?.trim() || normalizeColorFamily(v.colorName).label;
        await tx.query(
          `INSERT INTO product_variants (
             id, product_id, color_name, color_family, color_hex, lookbook_main_url,
             tryon_flat_preview_url, rack_front_url
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            variantId,
            productId,
            v.colorName,
            variantColorFamily,
            v.colorHex,
            v.lookbookMainUrl ?? null,
            v.tryonFlatPreviewUrl ?? null,
            v.rackFrontUrl ?? null,
          ],
        );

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
          await tx.query(
            `INSERT INTO skus (
               id, variant_id, sku_code, size_code, base_price_vnd, sale_price_vnd,
               cost_price_vnd, supplier_id, weight_grams, in_stock, is_returnable,
               color_family, color_hex
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
            [
              skuId,
              variantId,
              skuCode,
              s.sizeCode,
              s.basePriceVnd,
              s.salePriceVnd ?? null,
              s.costPriceVnd ?? 0,
              s.supplierId ?? null,
              s.weightGrams ?? 320,
              false,
              s.isReturnable ?? true,
              variantColorFamily,
              v.colorHex,
            ],
          );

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
    }>(
      `SELECT tryon_flat_aspect_ratio, license_id, license_expires_at
       FROM products
       WHERE id = $1
       LIMIT 1`,
      [existing.id],
    );
    const currentMeta = currentMetaRes.rows[0];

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
        if (!UUID_REGEX.test(candidateLineId)) {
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
        if (!UUID_REGEX.test(candidateBrandId)) {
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
      ],
    );

    if (input.mediaAttach) {
      await this.attachProductMedia(existing.id, input.mediaAttach);
    } else if (
      input.lookbookMainUrl !== undefined ||
      input.rackFrontAssetId !== undefined ||
      input.rackFrontUrl !== undefined
    ) {
      const targetVariantId =
        input.variantId ?? existing.variants[0]?.id ?? null;
      if (targetVariantId) {
        await db.query(
          `UPDATE product_variants SET
             lookbook_main_url = COALESCE($2, lookbook_main_url),
             rack_front_asset_id = COALESCE($3, rack_front_asset_id),
             rack_front_url = COALESCE($4, rack_front_url)
           WHERE id = $1`,
          [
            targetVariantId,
            input.lookbookMainUrl ?? null,
            input.rackFrontAssetId ?? null,
            input.rackFrontUrl ?? null,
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
    if (input.variantId && UUID_REGEX.test(input.variantId)) {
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
             tryon_flat_preview_url, rack_front_url
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            targetVariantId,
            product.id,
            colorName,
            variantColorFamily,
            colorHex,
            input.lookbookMainUrl ?? product.variants[0]?.lookbookMainUrl ?? null,
            input.tryonFlatPreviewUrl ?? product.tryonFlatAssetUrl ?? null,
            input.rackFrontUrl ?? null,
          ],
        );
      }

      for (let i = 0; i < skuInputs.length; i += 1) {
        const s = skuInputs[i];
        const sizeCode = (s.sizeCode ?? s.size ?? SizeCode.M) as SizeCode;
        const basePriceVnd = Number(
          s.basePriceVnd ?? s.priceVnd ?? product.minPriceVnd ?? 1_950_000,
        );
        const salePriceVnd =
          s.salePriceVnd !== undefined && s.salePriceVnd !== null
            ? Number(s.salePriceVnd)
            : null;
        const costPriceVnd = Number(s.costPriceVnd ?? 0);
        const weightGrams = Number(s.weightGrams ?? 350);
        const isActive = s.isActive ?? true;
        const inStock = s.inStock ?? isActive;
        const isReturnable = s.isReturnable ?? true;
        const skuId = randomUUID();
        const skuCode =
          (s.skuCode ?? s.sku)?.trim() ||
          `AT-${product.id.slice(0, 6).toUpperCase()}-${sizeCode}-${skuId.slice(0, 4).toUpperCase()}`;

        const dupSku = await tx.query<{ id: string }>(
          'SELECT id FROM skus WHERE UPPER(sku_code) = UPPER($1)',
          [skuCode],
        );
        if (dupSku.rows.length > 0) {
          throw new ConflictException({
            code: ErrorCode.CONFLICT,
            message: `SKU code "${skuCode}" already exists`,
          });
        }

        await tx.query(
          `INSERT INTO skus (
             id, variant_id, sku_code, size_code, base_price_vnd, sale_price_vnd,
             cost_price_vnd, supplier_id, barcode, weight_grams, in_stock, is_active, is_returnable,
             color_family, color_hex
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
          [
            skuId,
            targetVariantId,
            skuCode,
            sizeCode,
            basePriceVnd,
            salePriceVnd,
            costPriceVnd,
            s.supplierId && UUID_REGEX.test(s.supplierId) ? s.supplierId : null,
            s.barcode ?? null,
            weightGrams,
            inStock,
            isActive,
            isReturnable,
            variantColorFamily,
            colorHex,
          ],
        );
        createdSkuIds.push(skuId);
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
    slug: string;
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
      slug: updated.slug,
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
      slug: updated.slug,
      variantId: targetVariant?.id ?? null,
      slot: normalizedSlot,
      url,
      assetId,
      product: updated,
    };
  }

  public async updateAdminSku(
    idOrCode: string,
    input: UpdateAdminSkuInput,
  ): Promise<{ sku: SkuDto; product: ProductSpuDto }> {
    const db = await this.dbService.getClient();
    const isUuid = UUID_REGEX.test(idOrCode);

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

    const nextBase = input.basePriceVnd ?? Number(current.base_price_vnd);
    const nextSale =
      input.salePriceVnd !== undefined
        ? input.salePriceVnd
        : current.sale_price_vnd;
    const nextCost = input.costPriceVnd ?? Number(current.cost_price_vnd);
    const nextInStock = input.inStock ?? Boolean(current.in_stock);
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
           is_returnable = $7
         WHERE id = $1`,
        [
          current.id,
          nextBase,
          nextSale,
          nextCost,
          nextInStock,
          nextWeight,
          nextReturnable,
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
             ORDER BY sort_order ASC, id ASC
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
    this.publishedSnapshot = null;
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

    const updatedSku = updatedProduct.variants
      .flatMap((v) => v.skus)
      .find((s) => s.id === current.id)!;

    return { sku: updatedSku, product: updatedProduct };
  }

  private mapSubmissionRow(
    row: SubmissionRow,
  ): SupplierProductSubmissionDto & {
    categorySlug: string;
    wholesalePriceVnd: number;
    flatAssetUrl: string | null;
    rackAssetUrl: string | null;
    rawSizeSpec: Record<string, unknown>;
    reviewNote: string | null;
  } {
    return {
      id: row.id,
      supplierId: row.supplier_id,
      proposedName: row.proposed_name,
      proposedCategorySlug: row.category_slug,
      categorySlug: row.category_slug,
      fabricComposition: row.fabric_composition,
      wholesaleCostVnd: Number(row.wholesale_price_vnd),
      wholesalePriceVnd: Number(row.wholesale_price_vnd),
      suggestedRetailVnd: Number(row.suggested_retail_vnd),
      availableSizes: parseJsonField<SizeCode[]>(row.available_sizes_jsonb, [
        SizeCode.S,
        SizeCode.M,
        SizeCode.L,
      ]),
      colorName: row.color_name,
      colorHex: row.color_hex,
      assetIds: parseJsonField<string[]>(row.asset_ids_jsonb, []),
      rawSizeSpec: parseJsonField<Record<string, unknown>>(
        row.raw_size_spec_jsonb,
        {},
      ),
      flatAssetUrl: row.flat_asset_url,
      rackAssetUrl: row.rack_asset_url,
      notes: row.notes,
      status: row.status,
      reviewComment: row.review_note,
      reviewNote: row.review_note,
      reviewedBy: row.reviewer_id,
      reviewedAt: row.reviewed_at ? toIsoString(row.reviewed_at) : null,
      createdProductId: row.created_product_id,
      createdAt: toIsoString(row.created_at),
      updatedAt: toIsoString(row.updated_at),
    };
  }

  public async listAdminSubmissions(filters?: {
    status?: string;
    supplierId?: string;
  }): Promise<ReturnType<CatalogService['mapSubmissionRow']>[]> {
    const db = await this.dbService.getClient();
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filters?.status) {
      params.push(filters.status.toUpperCase());
      clauses.push(`status = $${params.length}`);
    }
    if (filters?.supplierId) {
      params.push(filters.supplierId);
      clauses.push(`supplier_id = $${params.length}`);
    }

    const res = await db.query<SubmissionRow>(
      `SELECT * FROM supplier_product_submissions
       ${clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''}
       ORDER BY created_at DESC`,
      params,
    );
    return res.rows.map((r) => this.mapSubmissionRow(r));
  }

  public async reviewAdminSubmission(
    id: string,
    input: ReviewSubmissionInput,
    reviewerId?: string,
  ): Promise<ReturnType<CatalogService['mapSubmissionRow']>> {
    if (!UUID_REGEX.test(id)) {
      throw new NotFoundException(`Submission "${id}" not found`);
    }
    const db = await this.dbService.getClient();
    const found = await db.query<SubmissionRow>(
      'SELECT * FROM supplier_product_submissions WHERE id = $1',
      [id],
    );
    const current = found.rows[0];
    if (!current) {
      throw new NotFoundException(`Submission "${id}" not found`);
    }

    const decision = input.decision ?? input.status;
    if (
      decision !== SubmissionStatus.APPROVED &&
      decision !== SubmissionStatus.REJECTED
    ) {
      throw new BadRequestException(
        'decision must be either APPROVED or REJECTED',
      );
    }

    const comment = input.reviewComment ?? input.reviewNote ?? null;
    let createdProductId = current.created_product_id;

    if (decision === SubmissionStatus.APPROVED && !createdProductId) {
      const sizes = parseJsonField<SizeCode[]>(current.available_sizes_jsonb, [
        SizeCode.S,
        SizeCode.M,
        SizeCode.L,
      ]);
      const created = await this.createAdminProduct({
        categorySlug: current.category_slug,
        name: current.proposed_name,
        description:
          current.notes ??
          `Thiết kế đề xuất từ đối tác ${current.supplier_id}, đã qua thẩm định danh mục Atelier.`,
        fabricComposition: current.fabric_composition,
        isTryonEnabled: Boolean(current.flat_asset_url),
        tryonGarmentCategory: current.flat_asset_url
          ? TryOnGarmentCategory.UPPER
          : TryOnGarmentCategory.NONE,
        tryonFlatAssetUrl: current.flat_asset_url,
        status: ProductStatus.DRAFT,
        variants: [
          {
            colorName: current.color_name,
            colorHex: current.color_hex,
            lookbookMainUrl: current.rack_asset_url ?? current.flat_asset_url,
            tryonFlatPreviewUrl: current.flat_asset_url,
            rackFrontUrl: current.rack_asset_url,
            skus: sizes.map((sizeCode) => ({
              sizeCode,
              basePriceVnd: Number(current.suggested_retail_vnd),
              costPriceVnd: Number(current.wholesale_price_vnd),
              supplierId: current.supplier_id,
              inStock: true,
            })),
          },
        ],
      });
      createdProductId = created.id;
    }

    const validReviewerUuid =
      reviewerId && UUID_REGEX.test(reviewerId) ? reviewerId : null;

    const updatedRes = await db.query<SubmissionRow>(
      `UPDATE supplier_product_submissions SET
         status = $2,
         reviewer_id = $3,
         review_note = $4,
         reviewed_at = NOW(),
         created_product_id = $5,
         updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [id, decision, validReviewerUuid, comment, createdProductId],
    );

    return this.mapSubmissionRow(updatedRes.rows[0]);
  }

  public async listPartnerSubmissions(
    supplierId: string,
  ): Promise<ReturnType<CatalogService['mapSubmissionRow']>[]> {
    if (!supplierId || !UUID_REGEX.test(supplierId)) {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN,
        message: 'Missing or invalid x-supplier-id tenant context',
      });
    }
    const db = await this.dbService.getClient();
    const res = await db.query<SubmissionRow>(
      `SELECT * FROM supplier_product_submissions
       WHERE supplier_id = $1
       ORDER BY created_at DESC`,
      [supplierId],
    );
    return res.rows.map((r) => this.mapSubmissionRow(r));
  }

  public async getPartnerSubmissionById(
    supplierId: string,
    submissionId: string,
  ): Promise<ReturnType<CatalogService['mapSubmissionRow']>> {
    if (!supplierId || !UUID_REGEX.test(supplierId)) {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN,
        message: 'Missing or invalid x-supplier-id tenant context',
      });
    }
    if (!UUID_REGEX.test(submissionId)) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Submission "${submissionId}" not found`,
      });
    }

    const db = await this.dbService.getClient();
    const res = await db.query<SubmissionRow>(
      'SELECT * FROM supplier_product_submissions WHERE id = $1',
      [submissionId],
    );
    const row = res.rows[0];
    if (!row) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Submission "${submissionId}" not found`,
      });
    }
    if (row.supplier_id !== supplierId) {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN,
        message: 'Tenant isolation violation: submission belongs to another supplier',
      });
    }
    return this.mapSubmissionRow(row);
  }

  public async createPartnerSubmission(
    supplierId: string,
    input: CreatePartnerSubmissionInput,
  ): Promise<ReturnType<CatalogService['mapSubmissionRow']>> {
    if (!supplierId || !UUID_REGEX.test(supplierId)) {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN,
        message: 'Missing or invalid x-supplier-id tenant context',
      });
    }

    const wholesaleVnd = input.wholesaleCostVnd ?? input.wholesalePriceVnd ?? 0;
    const categorySlug =
      input.proposedCategorySlug ?? input.categorySlug ?? 'ao-so-mi';
    const sizes =
      input.availableSizes && input.availableSizes.length > 0
        ? input.availableSizes
        : [SizeCode.S, SizeCode.M, SizeCode.L];

    const id = randomUUID();
    const db = await this.dbService.getClient();
    const res = await db.query<SubmissionRow>(
      `INSERT INTO supplier_product_submissions (
         id, supplier_id, proposed_name, category_slug, wholesale_price_vnd,
         suggested_retail_vnd, fabric_composition, available_sizes_jsonb,
         color_name, color_hex, asset_ids_jsonb, raw_size_spec_jsonb,
         flat_asset_url, rack_asset_url, notes, status
       ) VALUES (
         $1, $2, $3, $4, $5,
         $6, $7, $8::jsonb,
         $9, $10, $11::jsonb, $12::jsonb,
         $13, $14, $15, $16
       )
       RETURNING *`,
      [
        id,
        supplierId,
        input.proposedName,
        categorySlug,
        wholesaleVnd,
        input.suggestedRetailVnd,
        input.fabricComposition,
        JSON.stringify(sizes),
        input.colorName ?? 'Trắng Ngà',
        input.colorHex ?? '#EFE7DA',
        JSON.stringify(input.assetIds ?? []),
        JSON.stringify(input.rawSizeSpec ?? {}),
        input.flatAssetUrl ?? null,
        input.rackAssetUrl ?? null,
        input.notes ?? null,
        SubmissionStatus.PENDING_REVIEW,
      ],
    );

    return this.mapSubmissionRow(res.rows[0]);
  }

  public async getSkusSnapshot(params: {
    skuIds?: string[];
    skuCodes?: string[];
  }): Promise<Array<Record<string, unknown>>> {
    const db = await this.dbService.getClient();
    const skuIds = (params.skuIds ?? []).filter((id) => UUID_REGEX.test(id));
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
  ): Promise<{ updated: boolean; productId?: string; variantId?: string }> {
    const db = await this.dbService.getClient();
    let targetProductId = input.productId;

    if (input.variantId && UUID_REGEX.test(input.variantId)) {
      const variantRes = await db.query<{
        id: string;
        product_id: string;
        layer_spec_jsonb: Record<string, unknown> | string | null;
      }>('SELECT id, product_id, layer_spec_jsonb FROM product_variants WHERE id = $1', [
        input.variantId,
      ]);
      const variant = variantRes.rows[0];
      if (variant) {
        targetProductId = variant.product_id;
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
    }

    if (targetProductId && UUID_REGEX.test(targetProductId)) {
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
      this.publishedSnapshot = null;
      await this.meili.syncProducts([updated]);
      return {
        updated: true,
        productId: targetProductId,
        variantId: input.variantId,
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

  private mapLookbookSessionRow(row: LookbookSessionRow): LookbookStudioSessionView {
    const normalizedStatus: 'GENERATED' | 'ATTACHED' =
      row.status === 'ATTACHED' ? 'ATTACHED' : 'GENERATED';
    const createdAtIso = toIsoString(row.created_at);
    return {
      id: row.id,
      productId: row.product_id,
      variantId: row.variant_id,
      virtualModelCode: row.virtual_model_code,
      scenePrompt: row.scene_prompt,
      sourceGarmentUrl: row.source_garment_url,
      resultUrl: row.result_url,
      bucket: this.config.infra.minioBucketPublic,
      objectKey: row.object_key,
      providerUsed: row.provider_used,
      width: 960,
      height: 1280,
      status: normalizedStatus,
      approvedForGallery: normalizedStatus === 'ATTACHED',
      attachedAt: row.attached_at ? toIsoString(row.attached_at) : null,
      createdByUserId: row.created_by,
      createdAt: createdAtIso,
      completedAt: createdAtIso,
    };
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
    return res.rows.map((row) => this.mapLookbookSessionRow(row));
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

    let targetVariant: ProductVariantDto | undefined;
    if (input.variantId) {
      targetVariant = product.variants.find((v) => v.id === input.variantId);
      if (!targetVariant) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: `Variant "${input.variantId}" does not belong to product "${product.id}"`,
        });
      }
    } else {
      targetVariant = product.variants[0];
    }

    const sourceGarmentUrl =
      targetVariant?.tryonFlatPreviewUrl ??
      product.tryonFlatAssetUrl ??
      targetVariant?.lookbookMainUrl ??
      null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    let generated: {
      lookbookId?: string;
      resultUrl: string;
      objectKey: string;
      providerUsed: string;
      width?: number;
      height?: number;
    };

    try {
      const response = await fetch(
        `${this.config.infra.aiTryOnServiceUrl}/v1/tryon/lookbook-generate`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            ...(correlationId ? { 'X-Correlation-Id': correlationId } : {}),
            [TRACEPARENT_HEADER]: createChildTraceparent(traceparent),
          },
          body: JSON.stringify({
            productId: product.id,
            variantId: targetVariant?.id ?? null,
            garmentImageUrl: sourceGarmentUrl,
            virtualModelCode: input.virtualModelCode,
            scenePrompt: input.scenePrompt,
            productName: product.name,
          }),
          signal: controller.signal,
        },
      );

      const rawJson = (await response.json().catch(() => null)) as
        | {
            success?: boolean;
            data?: Record<string, unknown>;
            error?: { code?: string; message?: string };
          }
        | null;

      if (!response.ok || !rawJson) {
        const errMsg =
          rawJson?.error?.message ??
          `AI Try-On Lookbook generator returned HTTP ${response.status}`;
        if (response.status >= 400 && response.status < 500) {
          throw new BadRequestException({
            code: rawJson?.error?.code ?? ErrorCode.VALIDATION_ERROR,
            message: errMsg,
          });
        }
        throw new BadGatewayException({
          code: ErrorCode.DEPENDENCY_UNAVAILABLE,
          message: errMsg,
        });
      }

      const payload = (rawJson.data ?? rawJson) as Record<string, unknown>;
      const resultUrl = typeof payload.resultUrl === 'string' ? payload.resultUrl : '';
      const objectKey = typeof payload.objectKey === 'string' ? payload.objectKey : '';
      const providerUsed =
        typeof payload.providerUsed === 'string' ? payload.providerUsed : 'MOCK';

      if (!resultUrl || !objectKey) {
        throw new BadGatewayException({
          code: ErrorCode.DEPENDENCY_UNAVAILABLE,
          message: 'AI Lookbook generator returned incomplete asset metadata',
        });
      }

      generated = {
        lookbookId:
          typeof payload.lookbookId === 'string' && UUID_REGEX.test(payload.lookbookId)
            ? payload.lookbookId
            : undefined,
        resultUrl,
        objectKey,
        providerUsed,
        width: typeof payload.width === 'number' ? payload.width : 960,
        height: typeof payload.height === 'number' ? payload.height : 1280,
      };
    } catch (error) {
      if (
        error instanceof BadRequestException ||
        error instanceof BadGatewayException ||
        error instanceof NotFoundException
      ) {
        throw error;
      }
      throw new BadGatewayException({
        code: ErrorCode.DEPENDENCY_UNAVAILABLE,
        message: `Failed to reach AI Lookbook service: ${
          error instanceof Error ? error.message : String(error)
        }`,
      });
    } finally {
      clearTimeout(timer);
    }

    const sessionId = generated.lookbookId ?? randomUUID();
    const db = await this.dbService.getClient();
    const inserted = await db.query<LookbookSessionRow>(
      `INSERT INTO lookbook_studio_sessions (
         id, product_id, variant_id, virtual_model_code, scene_prompt,
         source_garment_url, result_url, object_key, provider_used,
         status, created_by
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'GENERATED', $10)
       RETURNING id, product_id, variant_id, virtual_model_code, scene_prompt,
                 source_garment_url, result_url, object_key, provider_used,
                 status, attached_at, created_by, created_at`,
      [
        sessionId,
        product.id,
        targetVariant?.id ?? null,
        input.virtualModelCode,
        input.scenePrompt,
        sourceGarmentUrl,
        generated.resultUrl,
        generated.objectKey,
        generated.providerUsed,
        createdBy?.slice(0, 64) ?? null,
      ],
    );

    const mapped = this.mapLookbookSessionRow(inserted.rows[0]);
    mapped.width = generated.width ?? 960;
    mapped.height = generated.height ?? 1280;
    return mapped;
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
    if (!UUID_REGEX.test(sessionId)) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Lookbook session "${sessionId}" not found`,
      });
    }

    const db = await this.dbService.getClient();
    const existingRes = await db.query<LookbookSessionRow>(
      `SELECT id, product_id, variant_id, virtual_model_code, scene_prompt,
              source_garment_url, result_url, object_key, provider_used,
              status, attached_at, created_by, created_at
       FROM lookbook_studio_sessions
       WHERE id = $1 AND product_id = $2`,
      [sessionId, product.id],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Lookbook session "${sessionId}" not found for product "${product.id}"`,
      });
    }

    const targetVariantId =
      existing.variant_id ?? product.variants[0]?.id ?? null;

    const updatedSessionRes = await db.transaction(async (tx) => {
      const updated = await tx.query<LookbookSessionRow>(
        `UPDATE lookbook_studio_sessions
         SET status = 'ATTACHED',
             attached_at = NOW()
         WHERE id = $1
         RETURNING id, product_id, variant_id, virtual_model_code, scene_prompt,
                   source_garment_url, result_url, object_key, provider_used,
                   status, attached_at, created_by, created_at`,
        [existing.id],
      );

      if (targetVariantId) {
        await tx.query(
          `UPDATE product_variants
           SET lookbook_main_url = $2
           WHERE id = $1`,
          [targetVariantId, existing.result_url],
        );
      }

      const existingMedia = await tx.query<{ id: string }>(
        `SELECT id FROM product_media
         WHERE product_id = $1 AND source_session_id = $2
         LIMIT 1`,
        [product.id, existing.id],
      );

      if (existingMedia.rows.length > 0) {
        await tx.query(
          `UPDATE product_media
           SET variant_id = $2,
               media_type = 'LOOKBOOK',
               url = $3,
               object_key = $4
           WHERE id = $1`,
          [
            existingMedia.rows[0].id,
            targetVariantId,
            existing.result_url,
            existing.object_key,
          ],
        );
      } else {
        await tx.query(
          `INSERT INTO product_media (
             id, product_id, variant_id, media_type, url, object_key,
             source_session_id, sort_order
           ) VALUES ($1, $2, $3, 'LOOKBOOK', $4, $5, $6, 0)`,
          [
            randomUUID(),
            product.id,
            targetVariantId,
            existing.result_url,
            existing.object_key,
            existing.id,
          ],
        );
      }

      await tx.query(
        'UPDATE products SET updated_at = NOW() WHERE id = $1',
        [product.id],
      );

      return updated;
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
      session: this.mapLookbookSessionRow(updatedSessionRes.rows[0]),
      productSlug: product.slug,
      attachedImageUrl: existing.result_url,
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

    // 1. Apply explicit per-SKU item updates (with availableQty if given, else true)
    const items = input.items ?? [];
    for (const item of items) {
      const nextInStock =
        typeof item.availableQty === 'number' ? item.availableQty > 0 : true;

      if (item.skuId && UUID_REGEX.test(item.skuId)) {
        const res = await db.query<{ id: string; product_id: string }>(
          `UPDATE skus s
           SET in_stock = $2
           FROM product_variants v
           WHERE s.variant_id = v.id AND s.id = $1
           RETURNING s.id, v.product_id`,
          [item.skuId, nextInStock],
        );
        for (const row of res.rows) {
          updatedSkuCount += 1;
          affectedProductIds.add(row.product_id);
        }
      } else if (item.skuCode && item.skuCode.trim().length > 0) {
        const res = await db.query<{ id: string; product_id: string }>(
          `UPDATE skus s
           SET in_stock = $2
           FROM product_variants v
           WHERE s.variant_id = v.id AND s.sku_code = $1
           RETURNING s.id, v.product_id`,
          [item.skuCode.trim(), nextInStock],
        );
        for (const row of res.rows) {
          updatedSkuCount += 1;
          affectedProductIds.add(row.product_id);
        }
      }

      if (item.productId && UUID_REGEX.test(item.productId)) {
        affectedProductIds.add(item.productId);
      }
    }

    // 2. Apply bulk skuIds (all marked in_stock = true)
    const validSkuIds = (input.skuIds ?? []).filter((id) => UUID_REGEX.test(id));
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
      UUID_REGEX.test(id),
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

    // 4. Recompute stock_status_summary for each affected product
    const refreshedProducts: ProductSpuDto[] = [];
    for (const productId of updatedProductIds) {
      const skuStateRes = await db.query<{ in_stock: boolean }>(
        `SELECT s.in_stock
         FROM skus s
         JOIN product_variants v ON v.id = s.variant_id
         WHERE v.product_id = $1`,
        [productId],
      );
      const inStockCount = skuStateRes.rows.filter((r) => r.in_stock).length;
      const summary =
        inStockCount === 0
          ? StockStatusSummary.OUT_OF_STOCK
          : inStockCount === 1
            ? StockStatusSummary.LOW_STOCK
            : StockStatusSummary.IN_STOCK;

      await db.query(
        `UPDATE products
         SET stock_status_summary = $2,
             updated_at = NOW()
         WHERE id = $1`,
        [productId, summary],
      );

      try {
        const prod = await this.getAdminProductByIdOrSlug(productId);
        refreshedProducts.push(prod);
      } catch {
        // Ignore unknown product IDs
      }
    }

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
}
