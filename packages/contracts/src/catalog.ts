import { z } from 'zod';
import { BRAND_IDENTITY } from './brand';
import { FitPreference, FitPreferenceSchema } from './auth';
import { ProductFitStatsDtoSchema, VerifiedReviewDtoSchema } from './reviews';
import { TryOnGarmentCategorySchema } from './tryon';

export const YAME_CANONICAL_FIT_CODES = [
  'F1_ATHLETIC',
  'F2_SLIM',
  'F3_REGULAR',
  'F4_LOOSE',
  'F5_BOXY_BAGGY',
] as const;
export type YaMeFitCode = (typeof YAME_CANONICAL_FIT_CODES)[number];

export const YAME_FIT_TYPES = [
  ...YAME_CANONICAL_FIT_CODES,
  'SLIM',
  'REGULAR',
  'RELAXED',
  'OVERSIZE',
] as const;

export const FitType = {
  F1_ATHLETIC: 'F1_ATHLETIC',
  F2_SLIM: 'F2_SLIM',
  F3_REGULAR: 'F3_REGULAR',
  F4_LOOSE: 'F4_LOOSE',
  F5_BOXY_BAGGY: 'F5_BOXY_BAGGY',
  F5_BOXYY_BAGGY: 'F5_BOXY_BAGGY',
  SLIM: 'SLIM',
  REGULAR: 'REGULAR',
  RELAXED: 'RELAXED',
  OVERSIZE: 'OVERSIZE',
} as const;
export type FitType = (typeof YAME_FIT_TYPES)[number];

export const YAME_FIT_LABELS_VI: Readonly<Record<YaMeFitCode, string>> = {
  F1_ATHLETIC: 'F1 · Ôm Thể Thao (Athletic)',
  F2_SLIM: 'F2 · Vừa Vặn Tôn Dáng (Slim)',
  F3_REGULAR: 'F3 · Suông Tiêu Chuẩn (Regular)',
  F4_LOOSE: 'F4 · Rộng Thoải Mái (Loose)',
  F5_BOXY_BAGGY: 'F5 · Rộng Thùng Thình (Boxy / Baggy)',
} as const;

const LEGACY_FIT_TO_YAME: Readonly<Record<string, YaMeFitCode>> = {
  F1: 'F1_ATHLETIC',
  F1_ATHLETIC: 'F1_ATHLETIC',
  ATHLETIC: 'F1_ATHLETIC',
  F2: 'F2_SLIM',
  F2_SLIM: 'F2_SLIM',
  SLIM: 'F2_SLIM',
  F3: 'F3_REGULAR',
  F3_REGULAR: 'F3_REGULAR',
  REGULAR: 'F3_REGULAR',
  F4: 'F4_LOOSE',
  F4_LOOSE: 'F4_LOOSE',
  LOOSE: 'F4_LOOSE',
  RELAXED: 'F4_LOOSE',
  F5: 'F5_BOXY_BAGGY',
  F5_BOXY_BAGGY: 'F5_BOXY_BAGGY',
  F5_BOXYY_BAGGY: 'F5_BOXY_BAGGY',
  F5_SUPER_BOXY_BAGGY: 'F5_BOXY_BAGGY',
  BOXY: 'F5_BOXY_BAGGY',
  BAGGY: 'F5_BOXY_BAGGY',
  OVERSIZE: 'F5_BOXY_BAGGY',
};

export const normalizeYaMeFitType = (raw: unknown): YaMeFitCode =>
  LEGACY_FIT_TO_YAME[typeof raw === 'string' ? raw.trim().toUpperCase() : ''] ?? 'F3_REGULAR';

const BaseFitTypeSchema = z.enum(YAME_FIT_TYPES);
export const FitTypeSchema = z.preprocess(
  (val) => {
    if (typeof val !== 'string') return val;
    const u = val.trim().toUpperCase();
    if ((YAME_FIT_TYPES as readonly string[]).includes(u)) return u;
    return LEGACY_FIT_TO_YAME[u] ?? val;
  },
  BaseFitTypeSchema,
);

export const StretchLevel = {
  NONE: 'NONE',
  LIGHT: 'LIGHT',
  HIGH: 'HIGH',
} as const;
export type StretchLevel = (typeof StretchLevel)[keyof typeof StretchLevel];
export const StretchLevelSchema = z.enum([
  StretchLevel.NONE,
  StretchLevel.LIGHT,
  StretchLevel.HIGH,
]);

export const Gender = {
  MEN: 'MEN',
  UNISEX: 'UNISEX',
  /** @deprecated Retained only so archived legacy DB rows do not fail schema parsing. */
  WOMEN: 'WOMEN',
} as const;
export type Gender = (typeof Gender)[keyof typeof Gender];
export const DEFAULT_CATALOG_GENDER = Gender.MEN;
export const GenderSchema = z.enum([Gender.MEN, Gender.UNISEX, Gender.WOMEN]);

export const YAME_EXCHANGE_WINDOW_DAYS = 14 as const;
export const YAME_STANDARD_WARRANTY_DAYS = 365 as const;

export const WarrantyPolicy = {
  WARRANTY_365D: 'WARRANTY_365D',
  NONE: 'NONE',
} as const;
export type WarrantyPolicy = (typeof WarrantyPolicy)[keyof typeof WarrantyPolicy];
export const WarrantyPolicySchema = z.enum([
  WarrantyPolicy.WARRANTY_365D,
  WarrantyPolicy.NONE,
]);

export const ExchangePolicy = {
  EXCHANGE_14D_FULL: 'EXCHANGE_14D_FULL',
  PROMO_SAME_SKU_SIZE_ONLY: 'PROMO_SAME_SKU_SIZE_ONLY',
  NON_EXCHANGEABLE_HYGIENE: 'NON_EXCHANGEABLE_HYGIENE',
} as const;
export type ExchangePolicy = (typeof ExchangePolicy)[keyof typeof ExchangePolicy];
export const ExchangePolicySchema = z.enum([
  ExchangePolicy.EXCHANGE_14D_FULL,
  ExchangePolicy.PROMO_SAME_SKU_SIZE_ONLY,
  ExchangePolicy.NON_EXCHANGEABLE_HYGIENE,
]);

const NO_WARRANTY_RE =
  /\b(nuoc[-_\s]?hoa|perfume|edp|boxer|quan[-_\s]?lot|do[-_\s]?lot|underwear)\b/i;
const HYGIENE_NO_EXCHANGE_RE =
  /\b(nuoc[-_\s]?hoa|perfume|edp|boxer|quan[-_\s]?lot|do[-_\s]?lot|underwear|tat|vo|sock|socks)\b/i;

export function resolveYaMeItemPolicy(
  categoryOrName: string,
  discountPct = 0,
): { warrantyPolicy: WarrantyPolicy; warrantyDays: 0 | 365; exchangePolicy: ExchangePolicy } {
  const noWarranty = NO_WARRANTY_RE.test(categoryOrName);
  const exchangePolicy = HYGIENE_NO_EXCHANGE_RE.test(categoryOrName)
    ? ExchangePolicy.NON_EXCHANGEABLE_HYGIENE
    : discountPct >= 20 ? ExchangePolicy.PROMO_SAME_SKU_SIZE_ONLY : ExchangePolicy.EXCHANGE_14D_FULL;
  return { warrantyPolicy: noWarranty ? WarrantyPolicy.NONE : WarrantyPolicy.WARRANTY_365D, warrantyDays: noWarranty ? 0 : 365, exchangePolicy };
}

export const StockStatusSummary = {
  IN_STOCK: 'IN_STOCK',
  LOW_STOCK: 'LOW_STOCK',
  OUT_OF_STOCK: 'OUT_OF_STOCK',
} as const;
export type StockStatusSummary = (typeof StockStatusSummary)[keyof typeof StockStatusSummary];
export const StockStatusSummarySchema = z.enum([
  StockStatusSummary.IN_STOCK,
  StockStatusSummary.LOW_STOCK,
  StockStatusSummary.OUT_OF_STOCK,
]);

export const ProductStatus = {
  DRAFT: 'DRAFT',
  PUBLISHED: 'PUBLISHED',
  ARCHIVED: 'ARCHIVED',
} as const;
export type ProductStatus = (typeof ProductStatus)[keyof typeof ProductStatus];
export const ProductStatusSchema = z.enum([
  ProductStatus.DRAFT,
  ProductStatus.PUBLISHED,
  ProductStatus.ARCHIVED,
]);

export const ALL_SIZE_CODES = [
  'XXS',
  'XS',
  'S',
  'M',
  'L',
  'XL',
  'XXL',
  '3XL',
  '26',
  '27',
  '28',
  '29',
  '30',
  '31',
  '32',
  '33',
  '34',
  '35',
  '36',
  '38',
  '39',
  '40',
  '41',
  '42',
  '43',
  '44',
  '45',
  '38-39',
  '40-41',
  '42-43',
  '44-45',
  '8ML',
  '10ML',
  '50ML',
  '100ML',
  'COMBO_3',
  'COMBO_5',
  'FREESIZE',
] as const;

export const SizeCode = {
  XXS: 'XXS',
  XS: 'XS',
  S: 'S',
  M: 'M',
  L: 'L',
  XL: 'XL',
  XXL: 'XXL',
  '3XL': '3XL',
  W28: '28',
  W29: '29',
  W30: '30',
  W31: '31',
  W32: '32',
  W33: '33',
  W34: '34',
  W35: '35',
  W36: '36',
  EU39: '39',
  EU40: '40',
  EU41: '41',
  EU42: '42',
  EU43: '43',
  EU44: '44',
  EU45: '45',
  SANDAL_38_39: '38-39',
  SANDAL_40_41: '40-41',
  SANDAL_42_43: '42-43',
  SANDAL_44_45: '44-45',
  VOL_8ML: '8ML',
  VOL_50ML: '50ML',
  VOL_100ML: '100ML',
  COMBO_3: 'COMBO_3',
  COMBO_5: 'COMBO_5',
  FREESIZE: 'FREESIZE',
} as const;
export type SizeCode = (typeof ALL_SIZE_CODES)[number];
export const SizeCodeSchema = z.enum(ALL_SIZE_CODES);

export const SubmissionStatus = {
  PENDING_REVIEW: 'PENDING_REVIEW',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
} as const;
export type SubmissionStatus = (typeof SubmissionStatus)[keyof typeof SubmissionStatus];
export const SubmissionStatusSchema = z.enum([
  SubmissionStatus.PENDING_REVIEW,
  SubmissionStatus.APPROVED,
  SubmissionStatus.REJECTED,
]);

export const CategoryDtoSchema = z.object({
  id: z.string().min(1),
  parentId: z.string().nullable(),
  parentSlug: z.string().nullable().optional(),
  slug: z.string().min(1),
  name: z.string().min(1),
  description: z.string().nullable().optional(),
  seoTitle: z.string().nullable().optional(),
  seoDescription: z.string().nullable().optional(),
  ogImageUrl: z.string().nullable().optional(),
  sortOrder: z.number().int(),
  isActive: z.boolean(),
});
export type CategoryDto = z.infer<typeof CategoryDtoSchema>;

export const CatalogFacetCountSchema = z.object({
  value: z.string().min(1),
  label: z.string().optional(),
  parentSlug: z.string().nullable().optional(),
  hex: z.string().optional(),
  count: z.number().int().nonnegative(),
});
export type CatalogFacetCount = z.infer<typeof CatalogFacetCountSchema>;

export const CatalogFacetDistributionSchema = z.object({
  categories: z.array(CatalogFacetCountSchema).optional(),
  brands: z.array(CatalogFacetCountSchema).optional(),
  productLines: z.array(CatalogFacetCountSchema).optional(),
  colorFamilies: z.array(CatalogFacetCountSchema).optional(),
  occasions: z.array(CatalogFacetCountSchema).optional(),
  seasons: z.array(CatalogFacetCountSchema).optional(),
  priceRange: z
    .object({
      minVnd: z.number().int().nonnegative(),
      maxVnd: z.number().int().nonnegative(),
    })
    .optional(),
});
export type CatalogFacetDistribution = z.infer<typeof CatalogFacetDistributionSchema>;

export const CatalogProductFlashSaleBadgeSchema = z.object({
  flashSaleId: z.string().min(1),
  name: z.string().optional(),
  skuId: z.string().min(1).optional(),
  originalPriceVnd: z.number().int().nonnegative(),
  flashPriceVnd: z.number().int().nonnegative(),
  flashQuota: z.number().int().positive(),
  flashSold: z.number().int().nonnegative(),
  perUserLimit: z.number().int().positive().optional(),
  startsAt: z.string(),
  endsAt: z.string(),
});
export type CatalogProductFlashSaleBadge = z.infer<typeof CatalogProductFlashSaleBadgeSchema>;

export const SizeMeasurementRowSchema = z.object({
  sizeCode: SizeCodeSchema,
  heightMinCm: z.number().min(120).max(230),
  heightMaxCm: z.number().min(120).max(230),
  weightMinKg: z.number().min(25).max(200),
  weightMaxKg: z.number().min(25).max(200),
  chestCm: z.number().nullable().optional(),
  bustCm: z.number().nullable().optional(),
  waistCm: z.number().nullable().optional(),
  hipCm: z.number().nullable().optional(),
  shoulderCm: z.number().nullable().optional(),
  lengthCm: z.number().nullable().optional(),
  footLengthCm: z.number().nullable().optional(),
});
export type SizeMeasurementRow = z.infer<typeof SizeMeasurementRowSchema>;

export const SizeChartDtoSchema = z.object({
  id: z.string().min(1),
  code: z.string().min(1),
  name: z.string().min(1),
  gender: GenderSchema,
  garmentCategory: z.string().min(1),
  fitNote: z.string().nullable().optional(),
  isProductOverride: z.boolean().optional(),
  rows: z.array(SizeMeasurementRowSchema),
});
export type SizeChartDto = z.infer<typeof SizeChartDtoSchema>;

export const SkuDtoSchema = z.object({
  id: z.string().min(1),
  variantId: z.string().min(1),
  skuCode: z.string().min(1),
  sizeCode: SizeCodeSchema,
  basePriceVnd: z.number().int().nonnegative(),
  salePriceVnd: z.number().int().nonnegative(),
  /**
   * Sensitive procurement cost field. MUST be stripped by Storefront BFF
   * and Layer 5 `redactRestrictedFields` when caller lacks cost_price permission.
   */
  costPriceVnd: z.number().int().nonnegative().optional(),
  supplierId: z.string().nullable().optional(),
  weightGrams: z.number().int().nonnegative(),
  inStock: z.boolean(),
  isReturnable: z.boolean(),
  colorFamily: z.string().nullable().optional(),
  colorHex: z.string().min(4).max(16).nullable().optional(),
  flashSale: CatalogProductFlashSaleBadgeSchema.nullable().optional(),
});
export type SkuDto = z.infer<typeof SkuDtoSchema>;

export const ProductVariantDtoSchema = z.object({
  id: z.string().min(1),
  productId: z.string().min(1),
  colorName: z.string().min(1),
  colorFamily: z.string().nullable().optional(),
  colorHex: z.string().min(4).max(16),
  lookbookMainUrl: z.string().nullable(),
  lookbookGalleryUrls: z.array(z.string()).nullable().optional(),
  rackFrontAssetId: z.string().nullable(),
  rackBackAssetId: z.string().nullable(),
  studioLayerAssetId: z.string().nullable(),
  tryonFlatPreviewUrl: z.string().nullable(),
  rackFrontUrl: z.string().nullable().optional(),
  rackBackUrl: z.string().nullable().optional(),
  studioLayerUrl: z.string().nullable().optional(),
  layerSpecJsonb: z.record(z.unknown()).nullable(),
  skus: z.array(SkuDtoSchema),
});
export type ProductVariantDto = z.infer<typeof ProductVariantDtoSchema>;

export const ProductSpuDtoSchema = z.object({
  id: z.string().min(1),
  categoryId: z.string().min(1),
  categorySlug: z.string().min(1),
  categoryName: z.string().min(1),
  parentCategoryId: z.string().min(1).nullable().optional(),
  parentCategorySlug: z.string().min(1).nullable().optional(),
  parentCategoryName: z.string().min(1).nullable().optional(),
  categorySlugs: z.array(z.string()).optional(),
  slug: z.string().min(1),
  name: z.string().min(1),
  subtitle: z.string().nullable().optional(),
  brandName: z.string().min(1),
  brandId: z.string().min(1).nullable().optional(),
  brandSlug: z.string().min(1).nullable().optional(),
  productLineId: z.string().min(1).nullable().optional(),
  productLineSlug: z.string().min(1).nullable().optional(),
  productLineName: z.string().min(1).nullable().optional(),
  description: z.string(),
  fabricComposition: z.string(),
  fabricCompositionVi: z.string().nullable().optional(),
  fitCode: z.string().nullable().optional(),
  fitType: FitTypeSchema,
  stretchLevel: StretchLevelSchema,
  fabricWeight: z.string(),
  gender: GenderSchema,
  isTryonEnabled: z.boolean(),
  tryonGarmentCategory: TryOnGarmentCategorySchema,
  tryonFlatAssetUrl: z.string().nullable(),
  model3dUrl: z.string().nullable().optional(),
  fitCalibrationNote: z.string().nullable(),
  minPriceVnd: z.number().int().nonnegative(),
  stockStatusSummary: StockStatusSummarySchema,
  status: ProductStatusSchema,
  sizeChartId: z.string().nullable(),
  sizeChart: SizeChartDtoSchema.nullable().optional(),
  sizeMeasurementsOverride: z.array(SizeMeasurementRowSchema).nullable().optional(),
  occasionSlugs: z.array(z.string()),
  seasonSlugs: z.array(z.string()),
  seoTitle: z.string().nullable().optional(),
  seoDescription: z.string().nullable().optional(),
  ogImageUrl: z.string().nullable().optional(),
  colorFamily: z.string().nullable().optional(),
  colorHex: z.string().nullable().optional(),
  facetDistribution: CatalogFacetDistributionSchema.nullable().optional(),
  flashSale: CatalogProductFlashSaleBadgeSchema.nullable().optional(),
  launchedAt: z.string().nullable().optional(),
  packQty: z.number().int().positive().nullable().optional(),
  volumeMl: z.number().int().positive().nullable().optional(),
  physicalWidthCm: z.number().positive().nullable().optional(),
  warrantyDays: z.number().int().nonnegative().optional(),
  warrantyPolicy: WarrantyPolicySchema.optional(),
  exchangePolicy: ExchangePolicySchema.optional(),
  isNewLaunchTrial: z.boolean().optional(),
  variants: z.array(ProductVariantDtoSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProductSpuDto = z.infer<typeof ProductSpuDtoSchema>;

export const CatalogProductListResponseDtoSchema = z.object({
  items: z.array(ProductSpuDtoSchema),
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  pageSize: z.number().int().positive(),
  totalPages: z.number().int().nonnegative(),
  facetDistribution: CatalogFacetDistributionSchema.optional(),
});
export type CatalogProductListResponseDto = z.infer<typeof CatalogProductListResponseDtoSchema>;

export const OccasionLookbookItemDtoSchema = z.object({
  productId: z.string().min(1),
  slug: z.string().min(1),
  name: z.string().min(1),
  minPriceVnd: z.number().int().nonnegative(),
  lookbookMainUrl: z.string().nullable(),
  heroCutoutUrl: z.string().nullable().optional(),
  tryonFlatPreviewUrl: z.string().nullable(),
  model3dUrl: z.string().nullable().optional(),
  macroImageUrl: z.string().nullable().optional(),
  isTryonEnabled: z.boolean(),
  slotLabel: z.string().min(1),
});
export type OccasionLookbookItemDto = z.infer<typeof OccasionLookbookItemDtoSchema>;

export const OccasionLookbookDtoSchema = z.object({
  id: z.string().min(1),
  slug: z.string().min(1),
  key: z.string().min(1),
  name: z.string().min(1),
  tagline: z.string(),
  description: z.string().nullable().optional(),
  themeBg: z.string().min(1),
  themeInk: z.string().min(1),
  themeAccent: z.string().min(1),
  isDark: z.boolean(),
  badgeTag: z.string().nullable().optional(),
  heroCutoutUrl: z.string().nullable().optional(),
  macroImageUrl: z.string().nullable().optional(),
  seoTitle: z.string().nullable().optional(),
  seoDescription: z.string().nullable().optional(),
  ogImageUrl: z.string().nullable().optional(),
  sortOrder: z.number().int(),
  productSlugs: z.array(z.string()),
  featuredProducts: z.array(ProductSpuDtoSchema).optional(),
  items: z.array(OccasionLookbookItemDtoSchema).optional(),
});
export type OccasionLookbookDto = z.infer<typeof OccasionLookbookDtoSchema>;

export const SeasonWearableSlotKeySchema = z.enum([
  'TOP',
  'BOTTOM',
  'ONE_PIECE',
  'OUTERWEAR',
  'ACCESSORY',
]);
export type SeasonWearableSlotKey = z.infer<typeof SeasonWearableSlotKeySchema>;

export const SeasonOutfitFormulaSchema = z.enum([
  'TOP_BOTTOM_ACCESSORY',
  'ONE_PIECE_OUTERWEAR_ACCESSORY',
]);
export type SeasonOutfitFormula = z.infer<typeof SeasonOutfitFormulaSchema>;

export const MaterialOpticalProfileSchema = z.object({
  sheen: z.enum(['cotton', 'denim', 'tech', 'leather', 'linen', 'silk', 'tweed']),
  specularIntensity: z.number(),
  shadowDepth: z.number(),
});
export type MaterialOpticalProfile = z.infer<typeof MaterialOpticalProfileSchema>;

export const SeasonWearableVariantSchema = z.object({
  variantId: z.string().min(1),
  skuDefaultId: z.string().min(1),
  sizeSkuMap: z.record(z.string()).optional(),
  colorKey: z.string().min(1),
  colorName: z.string().min(1),
  colorHex: z.string().min(4).max(16),
  inStockSizes: z.array(z.string()),
  studioCutoutUrl: z.string().min(1),
  macroSwatchUrl: z.string().min(1),
  fabricSpecText: z.string().min(1),
  prebakedSceneUrl: z.string().nullable().optional(),
});
export type SeasonWearableVariant = z.infer<typeof SeasonWearableVariantSchema>;

export const SeasonWearableSlotSchema = z.object({
  slotKey: SeasonWearableSlotKeySchema,
  productId: z.string().min(1),
  productSlug: z.string().min(1),
  productName: z.string().min(1),
  shortPinLabel: z.string().min(1).optional(),
  defaultColorKey: z.string().min(1).optional(),
  basePriceVnd: z.number().int().nonnegative(),
  pinPosition: z.object({
    xPercent: z.number(),
    yPercent: z.number(),
  }),
  garmentRegionMask: z.string().min(1),
  maskBbox: z
    .object({
      x: z.number(),
      y: z.number(),
      w: z.number(),
      h: z.number(),
    })
    .optional(),
  materialOpticalProfile: MaterialOpticalProfileSchema,
  variants: z.array(SeasonWearableVariantSchema),
});
export type SeasonWearableSlot = z.infer<typeof SeasonWearableSlotSchema>;

export const SeasonInteractiveLookbookSchema = z.object({
  baseEditorialImageUrl: z.string().min(1),
  materialHeadline: z.string().min(1),
  shortName: z.string().min(1),
  outfitFormula: SeasonOutfitFormulaSchema.optional(),
  defaultMacroSlotKey: SeasonWearableSlotKeySchema.optional(),
  totalDesigns: z.number().int().nonnegative(),
  wearableSlots: z.array(SeasonWearableSlotSchema),
  restyleCacheMap: z.record(z.string()),
});
export type SeasonInteractiveLookbook = z.infer<typeof SeasonInteractiveLookbookSchema>;

export const SeasonAiRestyleSelectionSchema = z.object({
  slotKey: SeasonWearableSlotKeySchema,
  productId: z.string().min(1),
  variantId: z.string().min(1),
  colorHex: z.string().min(4).max(16),
  colorKey: z.string().min(1).optional(),
});
export type SeasonAiRestyleSelection = z.infer<typeof SeasonAiRestyleSelectionSchema>;

export const SeasonAiRestyleRequestSchema = z.object({
  selections: z.array(SeasonAiRestyleSelectionSchema).min(1),
});
export type SeasonAiRestyleRequest = z.infer<typeof SeasonAiRestyleRequestSchema>;

export const SeasonAiRestyleResponseSchema = z.object({
  status: z.enum(['COMPLETED', 'FAILED']),
  seasonSlug: z.string().min(1),
  comboKey: z.string().min(1),
  cacheHit: z.boolean(),
  sceneImageUrl: z.string(),
  latencyMs: z.number().int().nonnegative(),
});
export type SeasonAiRestyleResponse = z.infer<typeof SeasonAiRestyleResponseSchema>;

export const SeasonalCollectionDtoSchema = z.object({
  id: z.string().min(1),
  slug: z.string().min(1),
  months: z.string().min(1),
  name: z.string().min(1),
  shortName: z.string().optional(),
  materialHeadline: z.string().optional(),
  note: z.string(),
  coverAssetUrl: z.string().nullable().optional(),
  launchAt: z.string().nullable().optional(),
  endAt: z.string().nullable().optional(),
  isCurrent: z.boolean(),
  isCurrentSeason: z.boolean().optional(),
  isNow: z.boolean().optional(),
  sortOrder: z.number().int(),
  productSlugs: z.array(z.string()),
  productCount: z.number().int().nonnegative().optional(),
  featuredProductSlugs: z.array(z.string()).optional(),
  interactiveLookbook: SeasonInteractiveLookbookSchema.nullable().optional(),
  heroProducts: z.array(ProductSpuDtoSchema).optional(),
  seoTitle: z.string().nullable().optional(),
  seoDescription: z.string().nullable().optional(),
  ogImageUrl: z.string().nullable().optional(),
});
export type SeasonalCollectionDto = z.infer<typeof SeasonalCollectionDtoSchema>;

export const PackagingOptionDtoSchema = z.object({
  id: z.string().min(1),
  code: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  swatchHex: z.string().min(4).max(16),
  priceVnd: z.number().int().nonnegative(),
  backAssetUrl: z.string().nullable().optional(),
  frontAssetUrl: z.string().nullable().optional(),
  isDefault: z.boolean(),
  sortOrder: z.number().int(),
});
export type PackagingOptionDto = z.infer<typeof PackagingOptionDtoSchema>;

export const CampaignIntroSchema = z.object({
  monogramLeft: z.string().min(1),
  monogramAmp: z.string().min(1),
  monogramRight: z.string().min(1),
  tagline: z.string().min(1),
  brandName: z.string().min(1),
  brandSub: z.string().min(1),
});
export type CampaignIntro = z.infer<typeof CampaignIntroSchema>;

export const CampaignHeroSchema = z.object({
  eyebrow: z.string().min(1),
  title: z.string().min(1),
  lead: z.string().min(1),
  primaryCtaLabel: z.string().min(1),
  serviceNote: z.string().min(1),
  posterUrl: z.string().min(1),
  videoWebmUrl: z.string().nullable(),
  videoMp4Url: z.string().nullable(),
});
export type CampaignHero = z.infer<typeof CampaignHeroSchema>;

export const AtelierStepSchema = z.object({
  stepOrder: z.number().int().positive(),
  timeTarget: z.string().min(1),
  title: z.string().min(1),
  description: z.string().min(1),
  imageUrl: z.string().min(1),
  imageAlt: z.string().min(1),
});
export type AtelierStep = z.infer<typeof AtelierStepSchema>;

export const FeaturedVoiceSchema = z.object({
  quote: z.string().min(1),
  author: z.string().min(1),
  fitMeta: z.string().min(1),
});
export type FeaturedVoice = z.infer<typeof FeaturedVoiceSchema>;

export const CampaignFinaleSchema = z.object({
  eyebrow: z.string().min(1),
  leadMain: z.string().min(1),
  leadEmphasis: z.string().min(1),
  ctaLabel: z.string().min(1),
  showroomInfo: z.string().min(1),
  wordmark: z.string().min(1),
  featuredVoices: z.array(FeaturedVoiceSchema),
});
export type CampaignFinale = z.infer<typeof CampaignFinaleSchema>;

export const HomepageCampaignDtoSchema = z.object({
  id: z.string().min(1),
  code: z.string().min(1),
  slug: z.string().min(1).optional(),
  eyebrow: z.string(),
  title: z.string(),
  subtitle: z.string(),
  heroTitle: z.string().optional(),
  heroSubtitle: z.string().optional(),
  atelierManifesto: z.string().optional(),
  privacyGuaranteeMinutes: z.number().int().positive().optional(),
  heroImageUrl: z.string().nullable().optional(),
  heroVideoUrl: z.string().nullable().optional(),
  heroPosterUrl: z.string().nullable().optional(),
  ctaLabel: z.string(),
  serviceNote: z.string(),
  isActive: z.boolean(),
  updatedAt: z.string(),

  // Phase 2 structured editorial campaign sections
  intro: CampaignIntroSchema.optional(),
  hero: CampaignHeroSchema.optional(),
  atelierSteps: z.array(AtelierStepSchema).optional(),
  finale: CampaignFinaleSchema.optional(),
});
export type HomepageCampaignDto = z.infer<typeof HomepageCampaignDtoSchema>;

export const UpdateHomepageCampaignSchema = z.object({
  slug: z.string().min(1).optional(),
  code: z.string().min(1).optional(),
  eyebrow: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
  subtitle: z.string().min(1).optional(),
  heroTitle: z.string().min(1).optional(),
  heroSubtitle: z.string().min(1).optional(),
  atelierManifesto: z.string().min(1).optional(),
  privacyGuaranteeMinutes: z.number().int().positive().max(1440).optional(),
  heroImageUrl: z.string().nullable().optional(),
  heroVideoUrl: z.string().nullable().optional(),
  heroPosterUrl: z.string().nullable().optional(),
  ctaLabel: z.string().min(1).optional(),
  serviceNote: z.string().min(1).optional(),
  tagline: z.string().min(1).optional(),
  isActive: z.boolean().optional(),
  intro: CampaignIntroSchema.partial().optional(),
  hero: CampaignHeroSchema.partial().optional(),
  atelierSteps: z.array(AtelierStepSchema).min(1).max(8).optional(),
  finale: CampaignFinaleSchema.partial().optional(),
});
export type UpdateHomepageCampaignRequest = z.infer<typeof UpdateHomepageCampaignSchema>;

export const SupplierProductSubmissionDtoSchema = z.object({
  id: z.string().min(1),
  supplierId: z.string().min(1),
  proposedName: z.string().min(1),
  proposedCategorySlug: z.string().min(1),
  fabricComposition: z.string().min(1),
  wholesaleCostVnd: z.number().int().nonnegative(),
  suggestedRetailVnd: z.number().int().nonnegative(),
  availableSizes: z.array(SizeCodeSchema).min(1),
  colorName: z.string().min(1),
  colorHex: z.string().min(4).max(16),
  assetIds: z.array(z.string()),
  notes: z.string().nullable().optional(),
  status: SubmissionStatusSchema,
  reviewComment: z.string().nullable(),
  reviewedBy: z.string().nullable(),
  reviewedAt: z.string().nullable(),
  createdProductId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SupplierProductSubmissionDto = z.infer<typeof SupplierProductSubmissionDtoSchema>;

export const CreateSupplierSubmissionSchema = z.object({
  proposedName: z.string().trim().min(2).max(180),
  proposedCategorySlug: z.string().trim().min(1).max(64),
  fabricComposition: z.string().trim().min(2).max(240),
  wholesaleCostVnd: z.number().int().nonnegative(),
  suggestedRetailVnd: z.number().int().nonnegative(),
  availableSizes: z.array(SizeCodeSchema).min(1),
  colorName: z.string().trim().min(1).max(64),
  colorHex: z.string().trim().min(4).max(16),
  assetIds: z.array(z.string().min(1)).default([]),
  notes: z.string().max(500).optional(),
});
export type CreateSupplierSubmissionRequest = z.infer<typeof CreateSupplierSubmissionSchema>;

export const ReviewSupplierSubmissionSchema = z.object({
  decision: z.enum([SubmissionStatus.APPROVED, SubmissionStatus.REJECTED]),
  reviewComment: z.string().max(500).optional(),
});
export type ReviewSupplierSubmissionRequest = z.infer<typeof ReviewSupplierSubmissionSchema>;

export const SizeRecommendRequestSchema = z
  .object({
    productId: z.string().min(1).optional(),
    productSlug: z.string().min(1).optional(),
    heightCm: z.number().min(120).max(230),
    weightKg: z.number().min(25).max(200),
    chestCm: z.number().min(50).max(180).nullable().optional(),
    bustCm: z.number().min(50).max(180).nullable().optional(),
    waistCm: z.number().min(40).max(170).nullable().optional(),
    hipCm: z.number().min(50).max(190).nullable().optional(),
    shoulderCm: z.number().min(28).max(70).nullable().optional(),
    footLengthCm: z.number().min(18).max(33).nullable().optional(),
    fitPreference: FitPreferenceSchema.default(FitPreference.REGULAR),
  })
  .refine((value) => Boolean(value.productId || value.productSlug), {
    message: 'Either productId or productSlug is required',
  });
export type SizeRecommendRequest = z.infer<typeof SizeRecommendRequestSchema>;

export const SizeMeasurementBreakdownItemSchema = z.object({
  metric: z.string(),
  userValue: z.number().nullable(),
  chartMin: z.number().nullable().optional(),
  chartMax: z.number().nullable().optional(),
  chartTarget: z.number().nullable().optional(),
  delta: z.number().nullable(),
  verdict: z.enum(['TIGHT', 'IDEAL', 'RELAXED', 'UNKNOWN']),
});
export type SizeMeasurementBreakdownItem = z.infer<typeof SizeMeasurementBreakdownItemSchema>;

export const SizeRecommendResponseSchema = z.object({
  recommendedSize: SizeCodeSchema,
  confidence: z.number().min(0).max(1),
  fitNotes: z.array(z.string()),
  measurementBreakdown: z.array(SizeMeasurementBreakdownItemSchema),
  alternatives: z.array(
    z.object({
      sizeCode: SizeCodeSchema,
      reason: z.string(),
    }),
  ),
  fitCalibrationNote: z.string().nullable(),
  fitStats: ProductFitStatsDtoSchema.nullable().optional(),
  crowdAdjusted: z.boolean().optional(),
  crowdAdjustmentReason: z.string().nullable().optional(),
});
export type SizeRecommendResponse = z.infer<typeof SizeRecommendResponseSchema>;

export const SizeRecommendationRequestSchema = SizeRecommendRequestSchema;
export type SizeRecommendationRequestDTO = SizeRecommendRequest;

export const SizeRecommendationResponseSchema = SizeRecommendResponseSchema;
export type SizeRecommendationResponseDTO = SizeRecommendResponse;

// ----------------------------------------------------------------------------
// Phase 3: Rack 3D Collection & PDP Composite DTOs
// ----------------------------------------------------------------------------

export const RackGarmentVariantDtoSchema = z.object({
  id: z.string().min(1),
  colorName: z.string().min(1),
  colorHex: z.string().min(4).max(16),
  frontCutoutUrl: z.string().nullable(),
  backCutoutUrl: z.string().nullable(),
  lookbookMainUrl: z.string().nullable(),
  tryonFlatPreviewUrl: z.string().nullable(),
  rackFrontAssetId: z.string().nullable(),
  hangerAnchorX: z.number().min(0).max(1),
  hangerAnchorY: z.number().min(0).max(1),
  inStockSizes: z.array(SizeCodeSchema),
  skus: z.array(SkuDtoSchema),
});
export type RackGarmentVariantDto = z.infer<typeof RackGarmentVariantDtoSchema>;

export const RackGarmentItemDtoSchema = z.object({
  productId: z.string().min(1),
  slug: z.string().min(1),
  name: z.string().min(1),
  subtitle: z.string().nullable().optional(),
  fabricComposition: z.string(),
  fabricWeight: z.union([z.number(), z.string()]),
  minPriceVnd: z.number().int().nonnegative(),
  isTryonEnabled: z.boolean(),
  tryonGarmentCategory: TryOnGarmentCategorySchema,
  model3dUrl: z.string().nullable().optional(),
  fitStats: ProductFitStatsDtoSchema.nullable().optional(),
  variants: z.array(RackGarmentVariantDtoSchema),
});
export type RackGarmentItemDto = z.infer<typeof RackGarmentItemDtoSchema>;

export const RackCollectionDtoSchema = z.object({
  items: z.array(RackGarmentItemDtoSchema),
  total: z.number().int().nonnegative(),
  updatedAt: z.string(),
});
export type RackCollectionDto = z.infer<typeof RackCollectionDtoSchema>;

export const PdpCompositeDtoSchema = z.object({
  product: ProductSpuDtoSchema,
  fitStats: ProductFitStatsDtoSchema.nullable(),
  reviews: z.array(VerifiedReviewDtoSchema),
  reviewsDegraded: z.boolean(),
});
export type PdpCompositeDto = z.infer<typeof PdpCompositeDtoSchema>;

// ----------------------------------------------------------------------------
// Stage P2.1: Occasions, Seasons, Categories, Size Charts & Variants CRUD DTOs
// ----------------------------------------------------------------------------

export const CreateOccasionDtoSchema = z.object({
  slug: z.string().trim().min(2).max(120),
  key: z.string().trim().min(2).max(80).optional(),
  name: z.string().trim().min(2).max(180),
  tagline: z.string().trim().max(240).optional(),
  description: z.string().max(1000).nullable().optional(),
  themeBg: z.string().trim().min(1).max(32).optional(),
  themeInk: z.string().trim().min(1).max(32).optional(),
  themeAccent: z.string().trim().min(1).max(32).optional(),
  isDark: z.boolean().optional(),
  badgeTag: z.string().max(80).nullable().optional(),
  coverImageUrl: z.string().nullable().optional(),
  heroCutoutUrl: z.string().nullable().optional(),
  macroImageUrl: z.string().nullable().optional(),
  sortOrder: z.coerce.number().int().optional(),
  isActive: z.boolean().optional(),
  spuIds: z.array(z.string().min(1)).optional(),
  productSlugs: z.array(z.string().min(1)).optional(),
  seoTitle: z.string().trim().max(200).nullable().optional(),
  seoDescription: z.string().trim().max(500).nullable().optional(),
  ogImageUrl: z.string().max(1000).nullable().optional(),
});
export type CreateOccasionDto = z.infer<typeof CreateOccasionDtoSchema>;

export const UpdateOccasionDtoSchema = CreateOccasionDtoSchema.partial();
export type UpdateOccasionDto = z.infer<typeof UpdateOccasionDtoSchema>;

export const SeasonColorSwatchSchema = z.object({
  name: z.string().trim().min(1).max(100),
  hex: z.string().trim().min(4).max(16),
  fabricNote: z.string().max(240).optional(),
});
export type SeasonColorSwatch = z.infer<typeof SeasonColorSwatchSchema>;

export const CreateSeasonDtoSchema = z.object({
  slug: z.string().trim().min(2).max(120),
  code: z.string().trim().min(2).max(80).optional(),
  name: z.string().trim().min(2).max(180),
  shortName: z.string().trim().max(80).optional(),
  subtitle: z.string().trim().max(240).optional(),
  months: z.string().trim().max(64).optional(),
  materialHeadline: z.string().trim().max(240).optional(),
  note: z.string().max(1000).optional(),
  seasonOrder: z.coerce.number().int().optional(),
  sortOrder: z.coerce.number().int().optional(),
  heroImageUrl: z.string().nullable().optional(),
  coverAssetUrl: z.string().nullable().optional(),
  swatches: z.array(SeasonColorSwatchSchema).optional(),
  paletteJsonb: z.union([z.array(SeasonColorSwatchSchema), z.record(z.unknown())]).optional(),
  lookbookMeta: z.record(z.unknown()).nullable().optional(),
  isCurrent: z.boolean().optional(),
  isActive: z.boolean().optional(),
  spuIds: z.array(z.string().min(1)).optional(),
  productSlugs: z.array(z.string().min(1)).optional(),
  seoTitle: z.string().trim().max(200).nullable().optional(),
  seoDescription: z.string().trim().max(500).nullable().optional(),
  ogImageUrl: z.string().max(1000).nullable().optional(),
});
export type CreateSeasonDto = z.infer<typeof CreateSeasonDtoSchema>;

export const UpdateSeasonDtoSchema = CreateSeasonDtoSchema.partial();
export type UpdateSeasonDto = z.infer<typeof UpdateSeasonDtoSchema>;

export const CreateCategoryDtoSchema = z.object({
  parentId: z.string().min(1).nullable().optional(),
  slug: z.string().trim().min(2).max(120),
  name: z.string().trim().min(2).max(180),
  description: z.string().max(1000).nullable().optional(),
  seoTitle: z.string().trim().max(200).nullable().optional(),
  seoDescription: z.string().trim().max(500).nullable().optional(),
  ogImageUrl: z.string().max(1000).nullable().optional(),
  sortOrder: z.coerce.number().int().default(0),
  isActive: z.boolean().default(true),
});
export type CreateCategoryDto = z.infer<typeof CreateCategoryDtoSchema>;

export const UpdateCategoryDtoSchema = CreateCategoryDtoSchema.partial();
export type UpdateCategoryDto = z.infer<typeof UpdateCategoryDtoSchema>;

export const SizeChartStretchLevelInputSchema = z.enum([
  'NONE',
  'LOW',
  'LIGHT',
  'MEDIUM',
  'HIGH',
]);
export type SizeChartStretchLevelInput = z.infer<typeof SizeChartStretchLevelInputSchema>;

export const SizeChartRowInputSchema = z.object({
  sizeCode: SizeCodeSchema,
  heightMinCm: z.coerce.number().min(100).max(240).optional(),
  heightMaxCm: z.coerce.number().min(100).max(240).optional(),
  weightMinKg: z.coerce.number().min(20).max(220).optional(),
  weightMaxKg: z.coerce.number().min(20).max(220).optional(),
  chestMinCm: z.coerce.number().nullable().optional(),
  chestMaxCm: z.coerce.number().nullable().optional(),
  bustCm: z.coerce.number().nullable().optional(),
  waistMinCm: z.coerce.number().nullable().optional(),
  waistMaxCm: z.coerce.number().nullable().optional(),
  waistCm: z.coerce.number().nullable().optional(),
  hipMinCm: z.coerce.number().nullable().optional(),
  hipMaxCm: z.coerce.number().nullable().optional(),
  hipCm: z.coerce.number().nullable().optional(),
  shoulderCm: z.coerce.number().nullable().optional(),
  lengthCm: z.coerce.number().nullable().optional(),
});
export type SizeChartRowInput = z.infer<typeof SizeChartRowInputSchema>;

export const CreateSizeChartDtoSchema = z.object({
  code: z.string().trim().min(2).max(80).optional(),
  name: z.string().trim().min(2).max(180),
  categoryId: z.string().min(1).nullable().optional(),
  garmentCategory: z.string().trim().min(1).max(80).optional(),
  garmentType: z.string().trim().min(1).max(80).optional(),
  gender: GenderSchema.default(Gender.MEN),
  stretchLevel: SizeChartStretchLevelInputSchema.optional(),
  fitNote: z.string().max(1000).nullable().optional(),
  fitNotes: z.string().max(1000).nullable().optional(),
  sizeCode: SizeCodeSchema.optional(),
  chestMin: z.coerce.number().nullable().optional(),
  chestMax: z.coerce.number().nullable().optional(),
  waistMin: z.coerce.number().nullable().optional(),
  waistMax: z.coerce.number().nullable().optional(),
  hipMin: z.coerce.number().nullable().optional(),
  hipMax: z.coerce.number().nullable().optional(),
  shoulderCm: z.coerce.number().nullable().optional(),
  weightMinKg: z.coerce.number().nullable().optional(),
  weightMaxKg: z.coerce.number().nullable().optional(),
  heightMinCm: z.coerce.number().nullable().optional(),
  heightMaxCm: z.coerce.number().nullable().optional(),
  rows: z.array(SizeChartRowInputSchema).optional(),
});
export type CreateSizeChartDto = z.infer<typeof CreateSizeChartDtoSchema>;

export const UpdateSizeChartDtoSchema = CreateSizeChartDtoSchema.partial();
export type UpdateSizeChartDto = z.infer<typeof UpdateSizeChartDtoSchema>;

export const CreateProductVariantDtoSchema = z.object({
  sku: z.string().trim().min(2).max(80).optional(),
  skuCode: z.string().trim().min(2).max(80).optional(),
  size: SizeCodeSchema.optional(),
  sizeCode: SizeCodeSchema.optional(),
  colorName: z.string().trim().min(1).max(100),
  colorFamily: z.string().trim().max(48).nullable().optional(),
  colorHex: z.string().trim().min(4).max(16).default('#1C1410'),
  priceVnd: z.coerce.number().int().nonnegative().optional(),
  basePriceVnd: z.coerce.number().int().nonnegative().optional(),
  salePriceVnd: z.coerce.number().int().nonnegative().optional(),
  costPriceVnd: z.coerce.number().int().nonnegative().optional(),
  barcode: z.string().trim().max(80).nullable().optional(),
  weightGrams: z.coerce.number().int().nonnegative().default(350),
  isActive: z.boolean().default(true),
  isReturnable: z.boolean().default(true),
  lookbookMainUrl: z.string().nullable().optional(),
});
export type CreateProductVariantDto = z.infer<typeof CreateProductVariantDtoSchema>;

export const AttachMediaToProductDtoSchema = z.object({
  productId: z.string().min(1),
  variantId: z.string().min(1).nullable().optional(),
  assetId: z.string().min(1).optional(),
  url: z.string().min(1).optional(),
  slot: z
    .enum([
      'LOOKBOOK_MAIN',
      'RACK_FRONT',
      'RACK_BACK',
      'STUDIO_LAYER',
      'TRYON_FLAT',
      'MODEL_3D_GLB',
    ])
    .default('LOOKBOOK_MAIN'),
});
export type AttachMediaToProductDto = z.infer<typeof AttachMediaToProductDtoSchema>;

// ----------------------------------------------------------------------------
// Brand & Product Line Hero Merchandising + Copyright Licensing + Vitrine DTOs
// ----------------------------------------------------------------------------

export const DEFAULT_ATELIER_BRAND_ID = '81000000-0000-4000-8000-000000000001';
export const DEFAULT_ATELIER_BRAND_SLUG = BRAND_IDENTITY.defaultBrandSlug;
export const DEFAULT_YAME_NON_BRANDED_LINE_ID = '82000000-0000-4000-8000-000000000001';
export const DEFAULT_YAME_NON_BRANDED_LINE_SLUG = 'non-branded';
export const DEFAULT_YAME_SEVENTY_SEVEN_LINE_ID = '82000000-0000-4000-8000-000000000002';
export const DEFAULT_YAME_SEVENTY_SEVEN_LINE_SLUG = 'seventy-seven';
export const DEFAULT_YAME_THE_CEO_LINE_ID = '82000000-0000-4000-8000-000000000003';
export const DEFAULT_YAME_THE_CEO_LINE_SLUG = 'the-ceo';
export const DEFAULT_YAME_Y2010_LINE_ID = '82000000-0000-4000-8000-000000000004';
export const DEFAULT_YAME_Y2010_LINE_SLUG = 'y2010';
export const DEFAULT_YAME_THE_NO_STYLE_LINE_ID = '82000000-0000-4000-8000-000000000005';
export const DEFAULT_YAME_THE_NO_STYLE_LINE_SLUG = 'the-no-style';
export const DEFAULT_YAME_THE_WEEKEND_LINE_ID = '82000000-0000-4000-8000-000000000006';
export const DEFAULT_YAME_THE_WEEKEND_LINE_SLUG = 'the-weekend';
export const DEFAULT_YAME_THE_BEGINNER_LINE_ID = '82000000-0000-4000-8000-000000000007';
export const DEFAULT_YAME_THE_BEGINNER_LINE_SLUG = 'the-beginner';

export const YAME_DESIGN_LINES = [
  {
    id: DEFAULT_YAME_NON_BRANDED_LINE_ID,
    code: 'YAME-NON-BRANDED',
    slug: DEFAULT_YAME_NON_BRANDED_LINE_SLUG,
    nameVi: 'Non Branded · Thiết Yếu',
    aliases: ['non-branded', 'non-branded-gu-don-gian', 'the-minimalist'],
  },
  {
    id: DEFAULT_YAME_SEVENTY_SEVEN_LINE_ID,
    code: 'YAME-SEVENTY-SEVEN',
    slug: DEFAULT_YAME_SEVENTY_SEVEN_LINE_SLUG,
    nameVi: 'Seventy Seven · Năng Động',
    aliases: ['seventy-seven', 'seventy-seven-cool-touch'],
  },
  {
    id: DEFAULT_YAME_THE_CEO_LINE_ID,
    code: 'YAME-THE-CEO',
    slug: DEFAULT_YAME_THE_CEO_LINE_SLUG,
    nameVi: 'The CEO · Công Sở Nam',
    aliases: ['the-ceo', 'the-ceo-lich-lam', 'the-ceo-smart-tailored', 'the-ceo-cong-so'],
  },
  {
    id: DEFAULT_YAME_THE_NO_STYLE_LINE_ID,
    code: 'YAME-THE-NO-STYLE',
    slug: DEFAULT_YAME_THE_NO_STYLE_LINE_SLUG,
    nameVi: 'The No Style · Phóng Khoáng',
    aliases: ['the-no-style', 'no-style', 'the-no-style-boxy'],
  },
  {
    id: DEFAULT_YAME_THE_WEEKEND_LINE_ID,
    code: 'YAME-THE-WEEKEND',
    slug: DEFAULT_YAME_THE_WEEKEND_LINE_SLUG,
    nameVi: 'The Weekend · Thư Giãn',
    aliases: ['the-weekend', 'weekend', 'the-home-body'],
  },
  {
    id: DEFAULT_YAME_THE_BEGINNER_LINE_ID,
    code: 'YAME-THE-BEGINNER',
    slug: DEFAULT_YAME_THE_BEGINNER_LINE_SLUG,
    nameVi: 'The Beginner · Thể Thao',
    aliases: ['the-beginner', 'beginner', 'the-trainer', 'trainer'],
  },
  {
    id: DEFAULT_YAME_Y2010_LINE_ID,
    code: 'YAME-Y2010',
    slug: DEFAULT_YAME_Y2010_LINE_SLUG,
    nameVi: '#Y2010 · Phụ Kiện & Nước Hoa',
    aliases: ['y2010', 'y2010-phu-kien-nuoc-hoa-giay', 'y2010-heritage'],
  },
] as const;

export function resolveCanonicalYaMeLineSlug(rawSlug: string | null | undefined): string {
  const clean = (rawSlug ?? '').trim().toLowerCase().replace(/^#+/, '');
  if (!clean) return '';
  for (const line of YAME_DESIGN_LINES) {
    if (
      line.slug === clean ||
      line.aliases.includes(clean as never) ||
      clean.startsWith(`${line.slug}-`)
    ) {
      return line.slug;
    }
  }
  return clean;
}

export function expandYaMeLineSlugAliases(rawSlug: string | null | undefined): string[] {
  const clean = (rawSlug ?? '').trim().toLowerCase().replace(/^#+/, '');
  if (!clean) return [];
  const canonical = resolveCanonicalYaMeLineSlug(clean);
  const found = YAME_DESIGN_LINES.find((l) => l.slug === canonical);
  return found ? Array.from(new Set([found.slug, ...found.aliases, clean])) : [clean];
}

export const YAME_CATEGORY_HIERARCHY = [
  {
    slug: 'ao-thun',
    name: 'Áo Thun & Polo Nam',
    children: [
      { slug: 'ao-thun-co-tron', name: 'Áo Thun Cổ Tròn Nam' },
      { slug: 'ao-polo-henley', name: 'Áo Polo & Henley Nam' },
      { slug: 'ao-tank-top', name: 'Áo Tank Top & Ba Lỗ Nam' },
      { slug: 'ao-thun-det-kim', name: 'Áo Thun Dệt Kim Nam' },
    ],
  },
  {
    slug: 'ao-so-mi',
    name: 'Áo Sơ Mi Nam',
    children: [
      { slug: 'ao-so-mi-tay-ngan', name: 'Áo Sơ Mi Tay Ngắn & Cổ Cuban' },
      { slug: 'ao-so-mi-tay-dai', name: 'Áo Sơ Mi Tay Dài Công Sở' },
    ],
  },
  {
    slug: 'ao-khoac',
    name: 'Áo Khoác Nam',
    children: [
      { slug: 'ao-khoac-du', name: 'Áo Khoác Gió & Dù Trượt Nước' },
      { slug: 'ao-khoac-thun', name: 'Áo Khoác Hoodie & Sweater Thun' },
      { slug: 'ao-khoac-jean-kaki', name: 'Áo Khoác Bomber, Jean & Kaki' },
      { slug: 'ao-khoac-blazer', name: 'Áo Khoác Blazer & Cardigan Nam' },
    ],
  },
  {
    slug: 'quan-jeans',
    name: 'Quần Jeans Nam',
    children: [
      { slug: 'quan-jeans-slim-regular', name: 'Quần Jeans Slim & Straight (F2–F3)' },
      { slug: 'quan-jeans-baggy-ong-rong', name: 'Quần Jeans Baggy & Ống Rộng (F4–F5)' },
      { slug: 'quan-jeans-cong-nghe', name: 'Quần Jeans Công Nghệ Co Giãn' },
    ],
  },
  {
    slug: 'quan-dai',
    name: 'Quần Dài & Kaki Nam',
    children: [
      { slug: 'quan-dai-lung-thun-jogger', name: 'Quần Dài Lưng Thun & Jogger' },
      { slug: 'quan-dai-kaki-cargo', name: 'Quần Dài Kaki, Chinos & Cargo' },
    ],
  },
  {
    slug: 'quan-tay',
    name: 'Quần Tây Nam',
    children: [
      { slug: 'quan-tay-cong-so', name: 'Quần Tây Công Sở Smart-Fit' },
      { slug: 'quan-tay-ong-suong', name: 'Quần Tây Ống Suông & Ống Rộng' },
    ],
  },
  {
    slug: 'quan-short',
    name: 'Quần Short Nam',
    children: [
      { slug: 'quan-short-lung-thun', name: 'Quần Short Lưng Thun & Thể Thao' },
      { slug: 'quan-short-kaki-jeans', name: 'Quần Short Kaki & Jeans Lưng Gài' },
    ],
  },
  {
    slug: 'giay-dep',
    name: 'Giày & Dép Nam',
    children: [
      { slug: 'giay-nam', name: 'Giày Sneaker & Loafer Nam' },
      { slug: 'dep-nam', name: 'Dép EVA & Đế Trấu Nam' },
    ],
  },
  {
    slug: 'nuoc-hoa',
    name: 'Nước Hoa Nam EDP',
    children: [{ slug: 'nuoc-hoa-edp', name: 'Nước Hoa Nam Eau De Parfum' }],
  },
  {
    slug: 'phu-kien',
    name: 'Phụ Kiện Nam',
    children: [
      { slug: 'balo', name: 'Balo Laptop & Du Lịch Nam' },
      { slug: 'tui-deo', name: 'Túi Đeo Chéo & Messenger Nam' },
      { slug: 'vi-da', name: 'Ví Da & Cardholder RFID Nam' },
      { slug: 'that-lung', name: 'Thắt Lưng Da Nam' },
      { slug: 'quan-lot', name: 'Quần Lót Boxer Nam' },
      { slug: 'tat-vo', name: 'Tất Vớ Khử Mùi Nam' },
      { slug: 'non-nam', name: 'Nón Lưỡi Trai & Bucket Nam' },
    ],
  },
] as const;

const CATEGORY_FILTER_ALIASES: Readonly<Record<string, readonly string[]>> = {
  'co-tron': ['ao-thun-co-tron'],
  'polo-henley': ['ao-polo-henley'],
  'ao-polo': ['ao-polo-henley'],
  'tank-det-kim': ['ao-tank-top', 'ao-thun-det-kim'],
  'so-mi-chong-nhan': ['ao-so-mi-tay-dai', 'ao-so-mi-tay-ngan'],
  'khoac-gio-bomber': ['ao-khoac-du', 'ao-khoac-thun', 'ao-khoac-jean-kaki', 'ao-khoac-blazer'],
  'jeans-kaki-tay': [
    'quan-jeans-slim-regular',
    'quan-jeans-baggy-ong-rong',
    'quan-jeans-cong-nghe',
    'quan-dai-lung-thun-jogger',
    'quan-dai-kaki-cargo',
    'quan-tay-cong-so',
    'quan-tay-ong-suong',
  ],
  'giay-dep-nam': ['giay-dep', 'giay-nam', 'dep-nam'],
  giay: ['giay-nam'],
  dep: ['dep-nam'],
  'balo-vi-that-lung': ['balo', 'tui-deo', 'vi-da', 'that-lung', 'non-nam'],
  'balo-tui': ['balo', 'tui-deo'],
  'vi-that-lung': ['vi-da', 'that-lung'],
  'day-nit': ['that-lung'],
  vi: ['vi-da'],
  non: ['non-nam'],
  vo: ['tat-vo'],
  'boxer-tat-combo': ['quan-lot', 'tat-vo'],
  ao: ['ao-thun', 'ao-so-mi', 'ao-khoac'],
  quan: ['quan-jeans', 'quan-dai', 'quan-tay', 'quan-short'],
};

export function expandYaMeCategoryFilterSlugs(rawSlug: string | null | undefined): string[] {
  const clean = (rawSlug ?? '').trim().toLowerCase();
  if (!clean) return [];
  const directAlias = CATEGORY_FILTER_ALIASES[clean];
  const roots = directAlias ? [...directAlias] : [clean];
  const out = new Set<string>(roots);

  // Clicking "Xem tất cả Phụ Kiện Nam" (?category=phu-kien) includes all 3 PHỤ KIỆN Mega-Menu pillars!
  if (out.has('phu-kien')) {
    out.add('giay-dep');
    out.add('nuoc-hoa');
  }

  for (const parent of YAME_CATEGORY_HIERARCHY) {
    if (out.has(parent.slug)) {
      for (const child of parent.children) {
        out.add(child.slug);
      }
    }
  }
  return Array.from(out);
}

/** @deprecated Backward-compatible legacy line constants preserved for Stage 1 contract specs. */
export const DEFAULT_SILK_LINEN_LINE_ID = DEFAULT_YAME_NON_BRANDED_LINE_ID;
/** @deprecated */
export const DEFAULT_SILK_LINEN_LINE_SLUG = 'non-branded-gu-don-gian';
/** @deprecated */
export const DEFAULT_EVENING_SATIN_LINE_ID = DEFAULT_YAME_SEVENTY_SEVEN_LINE_ID;
/** @deprecated */
export const DEFAULT_EVENING_SATIN_LINE_SLUG = 'seventy-seven-cool-touch';
/** @deprecated */
export const DEFAULT_TAILORED_OFFICE_LINE_ID = DEFAULT_YAME_THE_CEO_LINE_ID;
/** @deprecated */
export const DEFAULT_TAILORED_OFFICE_LINE_SLUG = 'the-ceo-lich-lam';

export const BrandType = {
  IN_HOUSE_ATELIER: 'IN_HOUSE_ATELIER',
  PARTNER_BRAND: 'PARTNER_BRAND',
  LIMITED_COLLAB: 'LIMITED_COLLAB',
} as const;
export type BrandType = (typeof BrandType)[keyof typeof BrandType];
export const BrandTypeSchema = z.enum([
  BrandType.IN_HOUSE_ATELIER,
  BrandType.PARTNER_BRAND,
  BrandType.LIMITED_COLLAB,
]);

export const BrandProductLineStatus = {
  DRAFT: 'DRAFT',
  ACTIVE: 'ACTIVE',
  ARCHIVED: 'ARCHIVED',
} as const;
export type BrandProductLineStatus =
  (typeof BrandProductLineStatus)[keyof typeof BrandProductLineStatus];
export const BrandProductLineStatusSchema = z.enum([
  BrandProductLineStatus.DRAFT,
  BrandProductLineStatus.ACTIVE,
  BrandProductLineStatus.ARCHIVED,
]);

export const CopyrightReadinessStatus = {
  VALID: 'VALID',
  IN_HOUSE_EXEMPT: 'IN_HOUSE_EXEMPT',
  EXPIRING_SOON: 'EXPIRING_SOON',
  EXPIRED: 'EXPIRED',
} as const;
export type CopyrightReadinessStatus =
  (typeof CopyrightReadinessStatus)[keyof typeof CopyrightReadinessStatus];
export const CopyrightReadinessStatusSchema = z.enum([
  CopyrightReadinessStatus.VALID,
  CopyrightReadinessStatus.IN_HOUSE_EXEMPT,
  CopyrightReadinessStatus.EXPIRING_SOON,
  CopyrightReadinessStatus.EXPIRED,
]);

export const BrandCopyrightStatus = {
  ACTIVE: 'ACTIVE',
  EXPIRED: 'EXPIRED',
  REVOKED: 'REVOKED',
} as const;
export type BrandCopyrightStatus =
  (typeof BrandCopyrightStatus)[keyof typeof BrandCopyrightStatus];
export const BrandCopyrightStatusSchema = z.enum([
  BrandCopyrightStatus.ACTIVE,
  BrandCopyrightStatus.EXPIRED,
  BrandCopyrightStatus.REVOKED,
]);

export const BrandCopyrightDtoSchema = z.object({
  id: z.string().min(1),
  code: z.string().min(1),
  brandId: z.string().min(1).nullable().optional(),
  titleVi: z.string().min(1),
  licensorName: z.string().min(1),
  contractRef: z.string().nullable().optional(),
  startsAt: z.string().nullable().optional(),
  ngayHetHan: z.string().min(1),
  status: BrandCopyrightStatusSchema.default(BrandCopyrightStatus.ACTIVE),
  notes: z.string().nullable().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
});
export type BrandCopyrightDto = z.infer<typeof BrandCopyrightDtoSchema>;
export type BrandCopyrightDTO = BrandCopyrightDto;

export const CreateBrandCopyrightInputSchema = z.object({
  code: z.string().trim().min(2).max(80).optional(),
  brandId: z.string().min(1).nullable().optional(),
  titleVi: z.string().trim().min(2).max(240),
  licensorName: z.string().trim().min(2).max(200),
  contractRef: z.string().trim().max(200).nullable().optional(),
  startsAt: z.string().nullable().optional(),
  ngayHetHan: z.string().min(1),
  status: BrandCopyrightStatusSchema.default(BrandCopyrightStatus.ACTIVE),
  notes: z.string().trim().max(2000).nullable().optional(),
});
export type CreateBrandCopyrightInput = z.infer<typeof CreateBrandCopyrightInputSchema>;

export const UpdateBrandCopyrightInputSchema = CreateBrandCopyrightInputSchema.partial();
export type UpdateBrandCopyrightInput = z.infer<typeof UpdateBrandCopyrightInputSchema>;

export const BrandDtoSchema = z.object({
  id: z.string().min(1),
  slug: z.string().min(1),
  name: z.string().min(1),
  logoUrl: z.string().nullable().optional(),
  coverImageUrl: z.string().nullable().optional(),
  originCountry: z.string().default('Việt Nam'),
  brandType: BrandTypeSchema.default(BrandType.IN_HOUSE_ATELIER),
  storyVi: z.string().nullable().optional(),
  isActive: z.boolean().default(true),
  sortOrder: z.number().int().default(0),
  productLineCount: z.number().int().nonnegative().optional(),
  publishedProductCount: z.number().int().nonnegative().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
});
export type BrandDto = z.infer<typeof BrandDtoSchema>;
export type BrandDTO = BrandDto;

export const CreateBrandInputSchema = z.object({
  slug: z.string().trim().min(2).max(140),
  name: z.string().trim().min(2).max(200),
  logoUrl: z.string().trim().max(2000).nullable().optional(),
  coverImageUrl: z.string().trim().max(2000).nullable().optional(),
  originCountry: z.string().trim().min(1).max(120).default('Việt Nam'),
  brandType: BrandTypeSchema.default(BrandType.IN_HOUSE_ATELIER),
  storyVi: z.string().trim().max(5000).nullable().optional(),
  isActive: z.boolean().default(true),
  sortOrder: z.coerce.number().int().default(0),
});
export type CreateBrandInput = z.infer<typeof CreateBrandInputSchema>;

export const UpdateBrandInputSchema = CreateBrandInputSchema.partial();
export type UpdateBrandInput = z.infer<typeof UpdateBrandInputSchema>;

export const BrandProductLineDtoSchema = z.object({
  id: z.string().min(1),
  brandId: z.string().min(1),
  brandSlug: z.string().min(1).optional(),
  brandName: z.string().min(1).optional(),
  brandLogoUrl: z.string().nullable().optional(),
  brandType: BrandTypeSchema.optional(),
  licenseId: z.string().min(1).nullable().default(null),
  ngayHetHan: z.string().nullable().optional(),
  licenseExpiresAt: z.string().nullable().optional(),
  copyrightStatus: CopyrightReadinessStatusSchema.optional(),
  code: z.string().min(1),
  slug: z.string().min(1),
  nameVi: z.string().min(1),
  taglineVi: z.string().nullable().optional(),
  storyVi: z.string().nullable().optional(),
  signatureMaterial: z.string().nullable().optional(),
  heroBannerUrl: z.string().nullable().optional(),
  heroVideoUrl: z.string().nullable().optional(),
  lookbookMoodPreset: z.string().min(1).default('ATELIER_GOLD'),
  enable3dRack: z.boolean().default(true),
  status: BrandProductLineStatusSchema.default(BrandProductLineStatus.ACTIVE),
  sortOrder: z.number().int().default(0),
  canonicalUrl: z.string().min(1).optional(),
  publishedProductCount: z.number().int().nonnegative().optional(),
  inStockProductCount: z.number().int().nonnegative().optional(),
  tryonProductCount: z.number().int().nonnegative().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type BrandProductLineDto = z.infer<typeof BrandProductLineDtoSchema>;
export type BrandProductLineDTO = BrandProductLineDto;

export const CreateBrandProductLineInputSchema = z.object({
  brandId: z.string().min(1),
  licenseId: z.string().min(1).nullable().optional(),
  code: z.string().trim().min(2).max(80).optional(),
  slug: z.string().trim().min(2).max(140),
  nameVi: z.string().trim().min(2).max(200),
  taglineVi: z.string().trim().max(300).nullable().optional(),
  storyVi: z.string().trim().max(5000).nullable().optional(),
  signatureMaterial: z.string().trim().max(240).nullable().optional(),
  heroBannerUrl: z.string().trim().max(2000).nullable().optional(),
  heroVideoUrl: z.string().trim().max(2000).nullable().optional(),
  lookbookMoodPreset: z.string().trim().min(1).max(64).default('ATELIER_GOLD'),
  enable3dRack: z.boolean().default(true),
  status: BrandProductLineStatusSchema.default(BrandProductLineStatus.ACTIVE),
  sortOrder: z.coerce.number().int().default(0),
  productIds: z.array(z.string().min(1)).optional(),
  ngayHetHan: z.string().nullable().optional(),
  licensorName: z.string().trim().max(200).nullable().optional(),
  licenseCode: z.string().trim().max(80).nullable().optional(),
});
export type CreateBrandProductLineInput = z.infer<typeof CreateBrandProductLineInputSchema>;

export const UpdateBrandProductLineInputSchema = CreateBrandProductLineInputSchema.partial();
export type UpdateBrandProductLineInput = z.infer<typeof UpdateBrandProductLineInputSchema>;

export const ProductLineMerchandisingColorSwatchSchema = z
  .object({
    variantId: z.string().min(1).optional(),
    colorName: z.string().min(1),
    colorHex: z.string().min(4).max(16),
  })
  .strict();
export type ProductLineMerchandisingColorSwatch = z.infer<
  typeof ProductLineMerchandisingColorSwatchSchema
>;

/**
 * Layer-5 Safe merchandising product item for Hero Filmstrip & Line Readiness.
 * Strictly `.strict()` — ZERO cost / WAC / COGS / margin fields are permitted.
 */
export const ProductLineMerchandisingProductItemSchema = z
  .object({
    productId: z.string().min(1),
    slug: z.string().min(1),
    name: z.string().min(1),
    subtitle: z.string().nullable().optional(),
    minPriceVnd: z.number().int().nonnegative(),
    salePriceVnd: z.number().int().nonnegative().nullable().optional(),
    flashPriceVnd: z.number().int().nonnegative().nullable().optional(),
    isFlashSale: z.boolean().optional(),
    primaryImageUrl: z.string().nullable(),
    tryonFlatAssetUrl: z.string().nullable().optional(),
    model3dUrl: z.string().nullable().optional(),
    colorSwatches: z.array(ProductLineMerchandisingColorSwatchSchema).default([]),
    availableQty: z.number().int().nonnegative(),
    inStock: z.boolean(),
    inStockSizes: z.array(z.string()).default([]),
    defaultSkuId: z.string().min(1).nullable().optional(),
    defaultVariantId: z.string().min(1).nullable().optional(),
    isTryonEnabled: z.boolean(),
    tryonGarmentCategory: TryOnGarmentCategorySchema.nullable().optional(),
  })
  .strict();
export type ProductLineMerchandisingProductItem = z.infer<
  typeof ProductLineMerchandisingProductItemSchema
>;

/**
 * Layer-5 Safe Hero Merchandising Readiness snapshot for a Brand Product Line.
 * Strictly `.strict()` — ZERO cost / WAC / COGS / margin fields are permitted.
 */
export const ProductLineMerchandisingReadinessDtoSchema = z
  .object({
    brand: BrandDtoSchema,
    line: BrandProductLineDtoSchema,
    canonicalUrl: z.string().min(1),
    publishedCount: z.number().int().nonnegative(),
    inStockCount: z.number().int().nonnegative(),
    tryonEnabledCount: z.number().int().nonnegative(),
    copyrightStatus: CopyrightReadinessStatusSchema,
    licenseId: z.string().min(1).nullable(),
    ngayHetHan: z.string().nullable(),
    expiresAt: z.string().nullable().optional(),
    daysUntilExpiry: z.number().int().nullable(),
    canPublishOnHero: z.boolean(),
    warnings: z.array(z.string()).default([]),
    products: z.array(ProductLineMerchandisingProductItemSchema).default([]),
  })
  .strict();
export type ProductLineMerchandisingReadinessDto = z.infer<
  typeof ProductLineMerchandisingReadinessDtoSchema
>;
export type ProductLineMerchandisingReadinessDTO = ProductLineMerchandisingReadinessDto;

export const StorefrontBrandLineStatsSchema = z.object({
  totalPublished: z.number().int().nonnegative(),
  inStockCount: z.number().int().nonnegative(),
  tryonEnabledCount: z.number().int().nonnegative(),
});
export type StorefrontBrandLineStats = z.infer<typeof StorefrontBrandLineStatsSchema>;

export const StorefrontBrandLineProductDtoSchema = ProductSpuDtoSchema.extend({
  availableQty: z.number().int().nonnegative().optional(),
  inStock: z.boolean().optional(),
});
export type StorefrontBrandLineProductDto = z.infer<typeof StorefrontBrandLineProductDtoSchema>;

export const StorefrontBrandOverviewDtoSchema = z.object({
  brand: BrandDtoSchema,
  lines: z.array(BrandProductLineDtoSchema),
  copyrightVerified: z.boolean().default(true),
  copyrightBadgeLabelVi: z.string().nullable().optional(),
  stats: StorefrontBrandLineStatsSchema.optional(),
  products: z.array(StorefrontBrandLineProductDtoSchema).optional(),
  rackItems: z.array(RackGarmentItemDtoSchema).optional(),
  tryonProducts: z.array(ProductSpuDtoSchema).optional(),
});
export type StorefrontBrandOverviewDto = z.infer<typeof StorefrontBrandOverviewDtoSchema>;
export type StorefrontBrandOverviewDTO = StorefrontBrandOverviewDto;

export const StorefrontBrandLineDetailDtoSchema = z.object({
  brand: BrandDtoSchema,
  line: BrandProductLineDtoSchema,
  copyrightVerified: z.boolean(),
  copyrightBadgeLabelVi: z.string().nullable().optional(),
  stats: StorefrontBrandLineStatsSchema,
  products: z.array(StorefrontBrandLineProductDtoSchema).default([]),
  rackItems: z.array(RackGarmentItemDtoSchema).default([]),
  tryonProducts: z.array(ProductSpuDtoSchema).default([]),
});
export type StorefrontBrandLineDetailDto = z.infer<typeof StorefrontBrandLineDetailDtoSchema>;
export type StorefrontBrandLineDetailDTO = StorefrontBrandLineDetailDto;

export const TryOnLineContextSchema = z.object({
  productLineId: z.string().min(1),
  productLineSlug: z.string().min(1).optional(),
  brandSlug: z.string().min(1).optional(),
  productLineName: z.string().min(1),
  lineProductIds: z.array(z.string().min(1)).default([]),
});
export type TryOnLineContext = z.infer<typeof TryOnLineContextSchema>;

// ----------------------------------------------------------------------------
// Natural Size Ordering, Fit F1-F5 Measurement Calibration & Vietnamese Display Helpers
// ----------------------------------------------------------------------------

const NATURAL_ALPHA_SIZE_RANKS: Readonly<Record<string, number>> = {
  '3XS': 9,
  XXXS: 9,
  '2XS': 10,
  XXS: 10,
  XS: 11,
  EXTRASMALL: 11,
  S: 12,
  SMALL: 12,
  M: 13,
  MEDIUM: 13,
  L: 14,
  LARGE: 14,
  XL: 15,
  '1XL': 15,
  EXTRALARGE: 15,
  XXL: 16,
  '2XL': 17,
  '3XL': 18,
  XXXL: 18,
  '4XL': 19,
  XXXXL: 19,
  '5XL': 20,
};

function stripViAsciiUpper(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'D')
    .toUpperCase()
    .trim();
}

export function getCanonicalSizeOrderRank(sizeCode: string | null | undefined): number {
  const cleaned = stripViAsciiUpper(sizeCode).replace(
    /^(?:SIZE|CO|SZ|KICH\s*CO|KICH\s*THUOC)\b\s*[:#-]?\s*/,
    '',
  );
  if (!cleaned) return 999;

  const dualMatch = /^(?:EU\s*)?(\d{2})\s*[-/_]\s*(\d{2})$/.exec(cleaned);
  if (dualMatch) return 200 + Number(dualMatch[1]);

  const comboMatch = /^(?:COMBO|PACK)[\s_-]*(\d+)\b/.exec(cleaned);
  if (comboMatch) return 400 + Number(comboMatch[1]);

  const compact = cleaned.replace(/[\s_-]+/g, '');
  if (
    compact === 'FREESIZE' ||
    compact === 'FREE' ||
    compact === 'FS' ||
    compact === 'ONESIZE' ||
    compact === 'OS'
  ) {
    return 900;
  }

  const alphaRank = NATURAL_ALPHA_SIZE_RANKS[compact];
  if (alphaRank !== undefined) return alphaRank;

  const volMatch = /^(\d+(?:\.\d+)?)ML$/.exec(compact);
  if (volMatch) return 300 + Number(volMatch[1]) / 1000;

  const numMatch = /^(?:W|WAIST|EU|GIAY)?(\d{1,3})$/.exec(compact);
  if (numMatch) return 100 + Number(numMatch[1]);

  return 950;
}

export function compareSizeCodesNatural(
  a: string | null | undefined,
  b: string | null | undefined,
): number {
  const ra = getCanonicalSizeOrderRank(a);
  const rb = getCanonicalSizeOrderRank(b);
  if (ra !== rb) return ra - rb;
  return (a ?? '').trim().localeCompare((b ?? '').trim(), 'en', {
    numeric: true,
    sensitivity: 'base',
  });
}

export function sortByNaturalSizeOrder<T>(
  items: readonly T[],
  getSizeCode: (item: T) => string | null | undefined,
): T[] {
  return items
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => {
      const cmp = compareSizeCodesNatural(getSizeCode(a.item), getSizeCode(b.item));
      return cmp !== 0 ? cmp : a.idx - b.idx;
    })
    .map((entry) => entry.item);
}

export type ProductMeasurementDisplayKind = 'TOP' | 'BOTTOM' | 'FOOTWEAR' | 'ACCESSORY';

export function classifyProductMeasurementKind(input: {
  categorySlug?: string | null;
  parentCategorySlug?: string | null;
  categoryName?: string | null;
  name?: string | null;
  tryonGarmentCategory?: string | null;
  volumeMl?: number | null;
  physicalWidthCm?: number | null;
  sizeChart?: { garmentCategory?: string | null } | null;
}): ProductMeasurementDisplayKind {
  const cat = stripViAsciiUpper(input.categorySlug);
  const parent = stripViAsciiUpper(input.parentCategorySlug);
  const catName = stripViAsciiUpper(input.categoryName);
  const prodName = stripViAsciiUpper(input.name);
  const chartCat = stripViAsciiUpper(input.sizeChart?.garmentCategory);
  const tryonCat = stripViAsciiUpper(input.tryonGarmentCategory);
  const slugAndChart = `${cat} ${parent} ${chartCat} ${catName}`;

  if (
    /\b(GIAY|DEP|SHOES|SHOES_MEN|SANDAL|SANDALS|SANDALS_MEN|FOOTWEAR|SNEAKER|LOAFER)\b/.test(
      slugAndChart.replace(/-/g, '_'),
    ) ||
    /^(GIAY|DEP)(-|$)/.test(cat) ||
    /^(GIAY|DEP)(-|$)/.test(parent) ||
    (!/\b(AO|QUAN)\b/.test(slugAndChart) &&
      /\b(GIAY|DEP|SNEAKER|LOAFER|SANDAL)\b/.test(prodName))
  ) {
    return 'FOOTWEAR';
  }

  if (
    (typeof input.volumeMl === 'number' && input.volumeMl > 0) ||
    /^(PHU-KIEN|NUOC-HOA|BALO|TUI-DEO|VI-DA|THAT-LUNG|TAT-VO|NON-NAM|QUAN-LOT)$/.test(cat) ||
    /^(PHU-KIEN|NUOC-HOA)$/.test(parent) ||
    /\b(ACCESSORIES|PERFUME)\b/.test(chartCat) ||
    (!/\b(AO|QUAN)\b/.test(slugAndChart) &&
      ((typeof input.physicalWidthCm === 'number' && input.physicalWidthCm > 0) ||
        /\b(NUOC\s*HOA|PERFUME|EDP|BALO|BACKPACK|TUI|VI\s*DA|CARDHOLDER|THAT\s*LUNG|DAY\s*NIT|NON|BUCKET|CAP|TAT|VO|SOCK|BOXER|QUAN\s*LOT)\b/.test(
          prodName,
        )))
  ) {
    return 'ACCESSORY';
  }

  if (
    tryonCat === 'LOWER' ||
    /^QUAN(-|$)/.test(cat) ||
    /^QUAN(-|$)/.test(parent) ||
    /\b(BOTTOM|BOTTOMS|TROUSER|TROUSERS|JEANS|SHORTS|SKIRT|PANTS)\b/.test(
      slugAndChart.replace(/-/g, '_'),
    ) ||
    (!/^AO(-|$)/.test(cat) && /\b(QUAN|JEANS|CHINOS|JOGGER|CARGO|SHORT)\b/.test(prodName))
  ) {
    return 'BOTTOM';
  }

  return 'TOP';
}

function resolveFitTierCode(
  fitCode?: string | null,
  fitType?: string | null,
  productName?: string | null,
): 'F1' | 'F2' | 'F3' | 'F4' | 'F5' {
  const parseToken = (raw?: string | null): 'F1' | 'F2' | 'F3' | 'F4' | 'F5' | null => {
    const u = stripViAsciiUpper(raw);
    if (!u) return null;
    if (u.startsWith('F1') || u === 'ATHLETIC') return 'F1';
    if (u.startsWith('F2') || u === 'SLIM') return 'F2';
    if (u.startsWith('F3') || u === 'REGULAR') return 'F3';
    if (u.startsWith('F4') || u === 'LOOSE' || u === 'RELAXED') return 'F4';
    if (
      u.startsWith('F5') ||
      u === 'BOXY' ||
      u === 'BAGGY' ||
      u === 'OVERSIZE' ||
      u === 'OVERSIZED'
    ) {
      return 'F5';
    }
    return null;
  };

  const fromCode = parseToken(fitCode);
  if (fromCode) return fromCode;

  const nameMatch = /\bF([1-5])\b/.exec(stripViAsciiUpper(productName));
  const fromType = parseToken(fitType);
  if (nameMatch && (!fromType || fromType === 'F3')) {
    return `F${nameMatch[1]}` as 'F1' | 'F2' | 'F3' | 'F4' | 'F5';
  }
  return fromType ?? 'F3';
}

function roundHalfCm(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.round(value * 2) / 2;
}

function resolveShortBaseLengthCm(sizeCode: string): number {
  const r = getCanonicalSizeOrderRank(sizeCode);
  if (r <= 11 || (r >= 100 && r <= 128)) return 46;
  if (r === 12 || r === 129) return 47;
  if (r === 13 || r === 130) return 48.5;
  if (r === 14 || r === 131) return 50;
  if (r === 15 || r === 132) return 51;
  if (r === 16 || r === 17 || r === 133 || r === 134) return 52;
  return 53;
}

function resolveLongPantBaseLengthCm(sizeCode: string): number {
  const r = getCanonicalSizeOrderRank(sizeCode);
  if (r <= 11 || (r >= 100 && r <= 128)) return 96;
  if (r === 12 || r === 129) return 97;
  if (r === 13 || r === 130) return 99;
  if (r === 14 || r === 131) return 101;
  if (r === 15 || r === 132) return 102.5;
  return 104;
}

export function calibrateSizeRowsForProductFit(
  baseRows: readonly SizeMeasurementRow[],
  opts: {
    fitCode?: string | null;
    fitType?: string | null;
    categorySlug?: string | null;
    productName?: string | null;
    garmentCategory?: string | null;
  } = {},
): SizeMeasurementRow[] {
  if (!Array.isArray(baseRows) || baseRows.length === 0) return [];

  const sampleFootwearRow = baseRows.some((r) => {
    const rank = getCanonicalSizeOrderRank(r.sizeCode);
    const len = r.footLengthCm ?? r.lengthCm;
    return (
      ((rank >= 138 && rank <= 146) || (rank >= 238 && rank <= 246)) &&
      typeof len === 'number' &&
      len > 0 &&
      len <= 35
    );
  });

  const kind: ProductMeasurementDisplayKind = sampleFootwearRow
    ? 'FOOTWEAR'
    : classifyProductMeasurementKind({
        categorySlug: opts.categorySlug,
        name: opts.productName,
        sizeChart: opts.garmentCategory ? { garmentCategory: opts.garmentCategory } : null,
      });

  const fitTier = resolveFitTierCode(opts.fitCode, opts.fitType, opts.productName);
  const combinedText = `${stripViAsciiUpper(opts.categorySlug)} ${stripViAsciiUpper(opts.productName)} ${stripViAsciiUpper(opts.garmentCategory)}`;
  const isShorts = /\b(SHORT|SHORTS)\b/.test(combinedText.replace(/-/g, ' '));
  const isLongBottom =
    kind === 'BOTTOM' &&
    !isShorts &&
    /\b(QUAN\s*DAI|QUAN\s*TAY|QUAN\s*JEANS|JOGGER|CARGO|TROUSER|CHINOS)\b/.test(
      combinedText.replace(/-/g, ' '),
    );

  const topDeltas: Record<typeof fitTier, { chest: number; shoulder: number; length: number }> = {
    F1: { chest: -2, shoulder: -1, length: -1 },
    F2: { chest: -1, shoulder: -0.5, length: -0.5 },
    F3: { chest: 0, shoulder: 0, length: 0 },
    F4: { chest: 4, shoulder: 1.5, length: 1.5 },
    F5: { chest: 8, shoulder: 3, length: 2 },
  };
  const bottomDeltas: Record<typeof fitTier, { waist: number; hip: number; length: number }> = {
    F1: { waist: -1, hip: -2, length: -0.5 },
    F2: { waist: -0.5, hip: -1, length: 0 },
    F3: { waist: 0, hip: 0, length: 0 },
    F4: { waist: 0, hip: 3, length: 1 },
    F5: { waist: 1, hip: 6, length: 1.5 },
  };

  const sorted = sortByNaturalSizeOrder(baseRows, (r) => r.sizeCode);
  return sorted.map((row) => {
    const isFree = getCanonicalSizeOrderRank(row.sizeCode) === 900;
    if (kind === 'FOOTWEAR') {
      const footRaw = row.footLengthCm ?? row.lengthCm ?? null;
      const footVal =
        typeof footRaw === 'number' && Number.isFinite(footRaw)
          ? Math.round(footRaw * 10) / 10
          : null;
      return {
        ...row,
        chestCm: null,
        bustCm: null,
        shoulderCm: null,
        waistCm: null,
        hipCm: null,
        lengthCm: null,
        footLengthCm: footVal,
      };
    }

    if (kind === 'ACCESSORY' || isFree) {
      return {
        ...row,
        chestCm: roundHalfCm(row.chestCm ?? row.bustCm ?? null),
        shoulderCm: roundHalfCm(row.shoulderCm ?? null),
        waistCm: roundHalfCm(row.waistCm ?? null),
        hipCm: roundHalfCm(row.hipCm ?? null),
        lengthCm: roundHalfCm(row.lengthCm ?? null),
        footLengthCm: roundHalfCm(row.footLengthCm ?? null),
      };
    }

    if (kind === 'BOTTOM') {
      const d = bottomDeltas[fitTier];
      let baseLen = row.lengthCm ?? null;
      if (isShorts && (baseLen === null || baseLen >= 80)) {
        baseLen = resolveShortBaseLengthCm(row.sizeCode);
      } else if (isLongBottom && baseLen !== null && baseLen < 65) {
        baseLen = resolveLongPantBaseLengthCm(row.sizeCode);
      }
      return {
        ...row,
        chestCm: null,
        bustCm: null,
        shoulderCm: null,
        waistCm: row.waistCm != null ? roundHalfCm(row.waistCm + d.waist) : null,
        hipCm: row.hipCm != null ? roundHalfCm(row.hipCm + d.hip) : null,
        lengthCm: baseLen != null ? roundHalfCm(baseLen + d.length) : null,
        footLengthCm: null,
      };
    }

    // kind === 'TOP'
    const d = topDeltas[fitTier];
    const baseChest = row.chestCm ?? row.bustCm ?? null;
    const nextChest = baseChest != null ? roundHalfCm(baseChest + d.chest) : null;
    return {
      ...row,
      chestCm: nextChest,
      bustCm: null,
      waistCm: null,
      hipCm: null,
      shoulderCm: row.shoulderCm != null ? roundHalfCm(row.shoulderCm + d.shoulder) : null,
      lengthCm: row.lengthCm != null ? roundHalfCm(row.lengthCm + d.length) : null,
      footLengthCm: null,
    };
  });
}

export function formatProductFitLabelVi(
  fitCode?: string | null,
  fitType?: string | null,
): string {
  const tier = resolveFitTierCode(fitCode, fitType);
  const labels: Record<typeof tier, string> = {
    F1: 'Phom F1 · Ôm gọn thể thao',
    F2: 'Phom F2 · Ôm vừa',
    F3: 'Phom F3 · Tiêu chuẩn',
    F4: 'Phom F4 · Rộng thoải mái',
    F5: 'Phom F5 · Rộng Boxy / Baggy',
  };
  return labels[tier];
}

export function formatProductStretchLabelVi(stretchLevel?: string | null): string {
  const u = stripViAsciiUpper(stretchLevel);
  if (u === 'SUPER' || u === 'ULTRA' || u === 'MAX') return 'Siêu co giãn';
  if (u === 'HIGH' || u === 'MEDIUM' || u === '4_WAY' || u === '4C') return 'Co giãn tốt 4 chiều';
  if (u === 'LIGHT' || u === '2_WAY' || u === '2C') return 'Co giãn nhẹ 2 chiều';
  return 'Ít co giãn / Giữ phom';
}

export function formatProductFabricWeightLabelVi(
  fabricWeight?: string | number | null,
): string | null {
  if (fabricWeight === null || fabricWeight === undefined) return null;
  const raw = String(fabricWeight).trim();
  if (!raw || /^(?:0+|n\/a|none|null|-+)$/i.test(raw)) return null;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? `${n} gsm` : null;
  }
  const gsmMatch = /^(\d+(?:\.\d+)?)\s*gsm$/i.exec(raw);
  if (gsmMatch) {
    const n = Number(gsmMatch[1]);
    return Number.isFinite(n) && n > 0 ? `${gsmMatch[1]} gsm` : null;
  }
  if (/^0(?:\.0+)?\s*[a-z/%]+$/i.test(raw)) return null;
  return raw;
}
