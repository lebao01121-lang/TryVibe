import { z } from 'zod';
import { OutfitSlot, OutfitSlotSchema } from './cart';
import { OptionalQueryBooleanSchema } from './shared-web/common-utils';

export { OutfitSlot, OutfitSlotSchema };

// ============================================================================
// Chặng 1.1: Model Styling & Virtual Lookbook Studio Contracts
// ============================================================================
// Security boundary:
// NEVER declare any cost/WAC/COGS/margin/landed-cost fields (Layer 5 restricted
// keys in `rbac.ts`) in Storefront/Public model-styling DTOs.
// ============================================================================

export const ALL_OUTFIT_SLOTS: readonly OutfitSlot[] = [
  OutfitSlot.HEADWEAR,
  OutfitSlot.TOP,
  OutfitSlot.BOTTOM,
  OutfitSlot.ONE_PIECE,
  OutfitSlot.OUTERWEAR,
  OutfitSlot.SOCKS,
  OutfitSlot.FOOTWEAR,
  OutfitSlot.ACCESSORY,
  OutfitSlot.COMPANION,
] as const;

export const OUTFIT_SLOT_LABELS_VI: Readonly<Record<OutfitSlot, string>> = {
  [OutfitSlot.HEADWEAR]: 'Nón & Mũ nam',
  [OutfitSlot.TOP]: 'Áo Nam',
  [OutfitSlot.BOTTOM]: 'Quần Nam',
  [OutfitSlot.ONE_PIECE]: 'Bộ phối / Set Nam',
  [OutfitSlot.OUTERWEAR]: 'Áo khoác Nam',
  [OutfitSlot.SOCKS]: 'Tất & Vớ nam',
  [OutfitSlot.FOOTWEAR]: 'Giày & Dép Nam',
  [OutfitSlot.ACCESSORY]: 'Phụ kiện Nam',
  [OutfitSlot.COMPANION]: 'Nước hoa & Phụ kiện kèm',
} as const;

export const ModelGender = {
  MALE: 'MALE',
  /** @deprecated Retained only so archived legacy rows do not fail schema parsing. */
  FEMALE: 'FEMALE',
} as const;
export type ModelGender = (typeof ModelGender)[keyof typeof ModelGender];
export const DEFAULT_MODEL_GENDER = ModelGender.MALE;
export const ModelGenderSchema = z.enum([ModelGender.MALE, ModelGender.FEMALE]);

export const GenderAffinity = {
  MALE: 'MALE',
  UNISEX: 'UNISEX',
  /** @deprecated Retained only so archived legacy rows do not fail schema parsing. */
  FEMALE: 'FEMALE',
} as const;
export type GenderAffinity = (typeof GenderAffinity)[keyof typeof GenderAffinity];
export const DEFAULT_GENDER_AFFINITY = GenderAffinity.MALE;
export const GenderAffinitySchema = z.enum([
  GenderAffinity.MALE,
  GenderAffinity.UNISEX,
  GenderAffinity.FEMALE,
]);

export const GenderSwitchMode = {
  AUTO: 'AUTO',
  PINNED: 'PINNED',
} as const;
export type GenderSwitchMode = (typeof GenderSwitchMode)[keyof typeof GenderSwitchMode];
export const GenderSwitchModeSchema = z.enum([
  GenderSwitchMode.AUTO,
  GenderSwitchMode.PINNED,
]);

export const OutfitOccasion = {
  CONG_SO: 'CONG_SO',
  TIEC_TOI: 'TIEC_TOI',
  DAO_PHO: 'DAO_PHO',
  RESORT: 'RESORT',
  THUONG_NGAY: 'THUONG_NGAY',
} as const;
export type OutfitOccasion = (typeof OutfitOccasion)[keyof typeof OutfitOccasion];
export const OutfitOccasionSchema = z.enum([
  OutfitOccasion.CONG_SO,
  OutfitOccasion.TIEC_TOI,
  OutfitOccasion.DAO_PHO,
  OutfitOccasion.RESORT,
  OutfitOccasion.THUONG_NGAY,
]);

export const OUTFIT_OCCASION_LABELS_VI: Readonly<Record<OutfitOccasion, string>> = {
  [OutfitOccasion.CONG_SO]: 'Công sở',
  [OutfitOccasion.TIEC_TOI]: 'Tiệc tối',
  [OutfitOccasion.DAO_PHO]: 'Dạo phố',
  [OutfitOccasion.RESORT]: 'Resort',
  [OutfitOccasion.THUONG_NGAY]: 'Thường ngày',
} as const;

export const ModelComboRenderSource = {
  STUDIO_PHOTO: 'STUDIO_PHOTO',
  ADMIN_PREBAKE: 'ADMIN_PREBAKE',
  USER_ONDEMAND_CACHE: 'USER_ONDEMAND_CACHE',
} as const;
export type ModelComboRenderSource =
  (typeof ModelComboRenderSource)[keyof typeof ModelComboRenderSource];
export const ModelComboRenderSourceSchema = z.enum([
  ModelComboRenderSource.STUDIO_PHOTO,
  ModelComboRenderSource.ADMIN_PREBAKE,
  ModelComboRenderSource.USER_ONDEMAND_CACHE,
]);

export const LookbookPresetStatus = {
  DRAFT: 'DRAFT',
  PUBLISHED: 'PUBLISHED',
  ARCHIVED: 'ARCHIVED',
} as const;
export type LookbookPresetStatus =
  (typeof LookbookPresetStatus)[keyof typeof LookbookPresetStatus];
export const LookbookPresetStatusSchema = z.enum([
  LookbookPresetStatus.DRAFT,
  LookbookPresetStatus.PUBLISHED,
  LookbookPresetStatus.ARCHIVED,
]);

export const ResolveOutfitAction = {
  SELECT_GARMENT: 'SELECT_GARMENT',
  REMOVE_SLOT: 'REMOVE_SLOT',
  SWITCH_MODEL: 'SWITCH_MODEL',
  APPLY_PRESET: 'APPLY_PRESET',
} as const;
export type ResolveOutfitAction =
  (typeof ResolveOutfitAction)[keyof typeof ResolveOutfitAction];
export const ResolveOutfitActionSchema = z.enum([
  ResolveOutfitAction.SELECT_GARMENT,
  ResolveOutfitAction.REMOVE_SLOT,
  ResolveOutfitAction.SWITCH_MODEL,
  ResolveOutfitAction.APPLY_PRESET,
]);

// ============================================================================
// Chặng 2.1: 3-Tier Render Orchestration, Queue Priorities & Status Enums
// ============================================================================

export const ModelRenderTier = {
  TIER1_PREBAKED_CACHE: 'TIER1_PREBAKED_CACHE',
  TIER2_ONDEMAND_AI: 'TIER2_ONDEMAND_AI',
  TIER3_ACCESSORY_COMPOSITE: 'TIER3_ACCESSORY_COMPOSITE',
} as const;
export type ModelRenderTier =
  (typeof ModelRenderTier)[keyof typeof ModelRenderTier];
export const ModelRenderTierSchema = z.enum([
  ModelRenderTier.TIER1_PREBAKED_CACHE,
  ModelRenderTier.TIER2_ONDEMAND_AI,
  ModelRenderTier.TIER3_ACCESSORY_COMPOSITE,
]);

export const VtonQueuePriority = {
  P1_PRIVATE_USER_TRYON: 'P1_PRIVATE_USER_TRYON',
  P2_MODEL_COMBO_ONDEMAND: 'P2_MODEL_COMBO_ONDEMAND',
  P3_ADMIN_PREBAKE_BATCH: 'P3_ADMIN_PREBAKE_BATCH',
} as const;
export type VtonQueuePriority =
  (typeof VtonQueuePriority)[keyof typeof VtonQueuePriority];
export const VtonQueuePrioritySchema = z.enum([
  VtonQueuePriority.P1_PRIVATE_USER_TRYON,
  VtonQueuePriority.P2_MODEL_COMBO_ONDEMAND,
  VtonQueuePriority.P3_ADMIN_PREBAKE_BATCH,
]);

export const VTON_QUEUE_PRIORITY_WEIGHT: Readonly<Record<VtonQueuePriority, 1 | 2 | 3>> = {
  [VtonQueuePriority.P1_PRIVATE_USER_TRYON]: 1,
  [VtonQueuePriority.P2_MODEL_COMBO_ONDEMAND]: 2,
  [VtonQueuePriority.P3_ADMIN_PREBAKE_BATCH]: 3,
} as const;

/**
 * Compares two VTON queue priority classes (lower weight executes first: P1 < P2 < P3).
 */
export function compareVtonQueuePriority(
  a: VtonQueuePriority,
  b: VtonQueuePriority,
): number {
  return VTON_QUEUE_PRIORITY_WEIGHT[a] - VTON_QUEUE_PRIORITY_WEIGHT[b];
}

export const ModelComboRenderStatus = {
  CACHE_HIT: 'CACHE_HIT',
  QUEUED: 'QUEUED',
  RENDERING: 'RENDERING',
  SUCCEEDED: 'SUCCEEDED',
  FAILED: 'FAILED',
  CANCELLED_SUPERSEDED: 'CANCELLED_SUPERSEDED',
} as const;
export type ModelComboRenderStatus =
  (typeof ModelComboRenderStatus)[keyof typeof ModelComboRenderStatus];
export const ModelComboRenderStatusSchema = z.enum([
  ModelComboRenderStatus.CACHE_HIT,
  ModelComboRenderStatus.QUEUED,
  ModelComboRenderStatus.RENDERING,
  ModelComboRenderStatus.SUCCEEDED,
  ModelComboRenderStatus.FAILED,
  ModelComboRenderStatus.CANCELLED_SUPERSEDED,
]);

export const AdminPrebakeBatchStatus = {
  QUEUED: 'QUEUED',
  RUNNING: 'RUNNING',
  COMPLETED: 'COMPLETED',
  PARTIAL_FAILED: 'PARTIAL_FAILED',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
} as const;
export type AdminPrebakeBatchStatus =
  (typeof AdminPrebakeBatchStatus)[keyof typeof AdminPrebakeBatchStatus];
export const AdminPrebakeBatchStatusSchema = z.enum([
  AdminPrebakeBatchStatus.QUEUED,
  AdminPrebakeBatchStatus.RUNNING,
  AdminPrebakeBatchStatus.COMPLETED,
  AdminPrebakeBatchStatus.PARTIAL_FAILED,
  AdminPrebakeBatchStatus.FAILED,
  AdminPrebakeBatchStatus.CANCELLED,
]);

export const AccessoryAnchorZone = {
  HEAD_CAP: 'HEAD_CAP',
  HAND_GRIP: 'HAND_GRIP',
  SHOULDER: 'SHOULDER',
  BACKPACK: 'BACKPACK',
  WAIST: 'WAIST',
  ANKLE_SOCKS: 'ANKLE_SOCKS',
  FEET: 'FEET',
} as const;
export type AccessoryAnchorZone =
  (typeof AccessoryAnchorZone)[keyof typeof AccessoryAnchorZone];
export const AccessoryAnchorZoneSchema = z.enum([
  AccessoryAnchorZone.HEAD_CAP,
  AccessoryAnchorZone.HAND_GRIP,
  AccessoryAnchorZone.SHOULDER,
  AccessoryAnchorZone.BACKPACK,
  AccessoryAnchorZone.WAIST,
  AccessoryAnchorZone.ANKLE_SOCKS,
  AccessoryAnchorZone.FEET,
]);

export const STAGE_OVERLAY_Z_INDEX: Readonly<{
  SOCKS: 8;
  FOOTWEAR: 9;
  ACCESSORY: 11;
  HEADWEAR: 12;
}> = {
  SOCKS: 8,
  FOOTWEAR: 9,
  ACCESSORY: 11,
  HEADWEAR: 12,
} as const;

export const AccessoryOverlayLayerDtoSchema = z.object({
  productId: z.string().min(1),
  slot: OutfitSlotSchema.optional(),
  accessoryCutoutUrl: z.string().min(1).nullable(),
  anchorZone: AccessoryAnchorZoneSchema,
  anchorXPct: z.number().min(0).max(100),
  anchorYPct: z.number().min(0).max(100),
  renderedWidthPct: z.number().gt(0).max(100),
  renderedHeightPct: z.number().gt(0).max(100),
  rotationDeg: z.number().min(-180).max(180),
  dropShadowCss: z.string().min(1),
  foregroundHandMaskUrl: z.string().min(1).nullable(),
  handOcclusionEnabled: z.boolean(),
  physicalWidthCm: z.number().positive().nullable().optional(),
  zIndex: z.number().int().optional(),
  hiddenByLongBottom: z.boolean().optional(),
  hiddenByOuterwear: z.boolean().optional(),
  statusNoteVi: z.string().nullable().optional(),
});
export type AccessoryOverlayLayerDto = z.infer<typeof AccessoryOverlayLayerDtoSchema>;

export const SHA256_HEX_REGEX = /^[a-f0-9]{64}$/;
export const ModelComboHashSchema = z
  .string()
  .regex(SHA256_HEX_REGEX, 'comboHash must be a lowercase 64-character SHA-256 hex digest');

// ============================================================================
// Studio Models & Accessory Anchors DTOs
// ============================================================================

export const AccessoryAnchorPointSchema = z.object({
  xPct: z.number().min(0).max(100),
  yPct: z.number().min(0).max(100),
  pxPerCm: z.number().positive().optional(),
  scale: z.number().positive().optional(),
  rotationDeg: z.number().min(-180).max(180).optional(),
});
export type AccessoryAnchorPoint = z.infer<typeof AccessoryAnchorPointSchema>;

export const AccessoryAnchorsDtoSchema = z.object({
  pxPerCm: z.number().positive().optional(),
  headCap: AccessoryAnchorPointSchema.nullable().optional(),
  handGrip: AccessoryAnchorPointSchema.nullable().optional(),
  shoulder: AccessoryAnchorPointSchema.nullable().optional(),
  backpack: AccessoryAnchorPointSchema.nullable().optional(),
  waist: AccessoryAnchorPointSchema.nullable().optional(),
  ankleSocks: AccessoryAnchorPointSchema.nullable().optional(),
  feet: AccessoryAnchorPointSchema.nullable().optional(),
});
export type AccessoryAnchorsDto = z.infer<typeof AccessoryAnchorsDtoSchema>;

export const StudioModelPoseKeypointsSchema = z.union([
  z.record(z.string(), z.unknown()),
  z.array(z.unknown()),
]);
export type StudioModelPoseKeypoints = z.infer<typeof StudioModelPoseKeypointsSchema>;

export const StudioModelDtoSchema = z.object({
  id: z.string().min(1),
  code: z.string().min(1),
  displayNameVi: z.string().min(1),
  gender: ModelGenderSchema,
  heightCm: z.number().min(100).max(230),
  weightKg: z.number().min(25).max(200),
  statsLabelVi: z.string().min(1),
  baseFrontImageUrl: z.string().min(1),
  baseBackImageUrl: z.string().min(1).nullable().optional(),
  segformerMaskUrl: z.string().min(1).nullable().optional(),
  poseKeypoints: StudioModelPoseKeypointsSchema.nullable().optional(),
  foregroundHandMaskUrl: z.string().min(1).nullable().optional(),
  accessoryAnchors: AccessoryAnchorsDtoSchema.nullable().optional(),
  defaultCompanionTopId: z.string().min(1).nullable().optional(),
  defaultCompanionBottomId: z.string().min(1).nullable().optional(),
  isDefault: z.boolean(),
  isActive: z.boolean(),
  sortOrder: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type StudioModelDto = z.infer<typeof StudioModelDtoSchema>;

// ============================================================================
// Outfit Slot Items, Assignments & Hotspots DTOs
// ============================================================================

export const OutfitSlotItemRefSchema = z.object({
  slot: OutfitSlotSchema,
  productId: z.string().min(1),
  variantId: z.string().min(1).nullable().optional(),
  skuId: z.string().min(1).nullable().optional(),
  skuCode: z.string().min(1).nullable().optional(),
  sizeCode: z.string().min(1).nullable().optional(),
  colorName: z.string().min(1).nullable().optional(),
  renderedColorName: z.string().min(1).nullable().optional(),
  colorHex: z.string().min(4).max(16).nullable().optional(),
  selectedForPurchase: z.boolean().optional(),
  genderAffinity: GenderAffinitySchema.optional(),
  garmentCategory: z.string().nullable().optional(),
  title: z.string().nullable().optional(),
  slug: z.string().nullable().optional(),
  priceVnd: z.number().int().nonnegative().nullable().optional(),
  imageUrl: z.string().nullable().optional(),
  inStock: z.boolean().optional(),
  availableQty: z.number().int().nonnegative().optional(),
  isAutoFilled: z.boolean().optional(),
});
export type OutfitSlotItemRef = z.infer<typeof OutfitSlotItemRefSchema>;

export const OutfitSlotSkuMapSchema = z.object({
  HEADWEAR: z.string().min(1).nullable().optional(),
  TOP: z.string().min(1).nullable().optional(),
  BOTTOM: z.string().min(1).nullable().optional(),
  ONE_PIECE: z.string().min(1).nullable().optional(),
  OUTERWEAR: z.string().min(1).nullable().optional(),
  SOCKS: z.string().min(1).nullable().optional(),
  FOOTWEAR: z.string().min(1).nullable().optional(),
  ACCESSORY: z.string().min(1).nullable().optional(),
  COMPANION: z.string().min(1).nullable().optional(),
});
export type OutfitSlotSkuMap = z.infer<typeof OutfitSlotSkuMapSchema>;

export const OutfitSlotAssignmentDtoSchema = z.object({
  headwearProductId: z.string().min(1).nullable().optional(),
  topProductId: z.string().min(1).nullable().optional(),
  bottomProductId: z.string().min(1).nullable().optional(),
  onePieceProductId: z.string().min(1).nullable().optional(),
  outerwearProductId: z.string().min(1).nullable().optional(),
  socksProductId: z.string().min(1).nullable().optional(),
  footwearProductId: z.string().min(1).nullable().optional(),
  accessoryProductId: z.string().min(1).nullable().optional(),
  companionProductId: z.string().min(1).nullable().optional(),
  defaultSkuIds: OutfitSlotSkuMapSchema.optional(),
  items: z.array(OutfitSlotItemRefSchema).optional(),
});
export type OutfitSlotAssignmentDto = z.infer<typeof OutfitSlotAssignmentDtoSchema>;

export const OutfitHotspotPinDtoSchema = z.object({
  slot: OutfitSlotSchema,
  productId: z.string().min(1),
  pinXPct: z.number().min(0).max(100),
  pinYPct: z.number().min(0).max(100),
  labelVi: z.string().min(1),
  slug: z.string().min(1).nullable().optional(),
  priceVnd: z.number().int().nonnegative().nullable().optional(),
  inStock: z.boolean().optional(),
});
export type OutfitHotspotPinDto = z.infer<typeof OutfitHotspotPinDtoSchema>;

// ============================================================================
// Wardrobe Candidates (Public / Storefront Safe — No Cost / Margin Fields)
// ============================================================================

export const WardrobeCandidateSkuDtoSchema = z.object({
  skuId: z.string().min(1),
  variantId: z.string().min(1),
  skuCode: z.string().min(1),
  sizeCode: z.string().min(1),
  colorName: z.string().min(1),
  colorHex: z.string().min(4).max(16),
  imageUrl: z.string().nullable().optional(),
  tryonFlatPreviewUrl: z.string().nullable().optional(),
  basePriceVnd: z.number().int().nonnegative(),
  salePriceVnd: z.number().int().nonnegative(),
  availableQty: z.number().int().nonnegative(),
  inStock: z.boolean(),
  lowStockWarning: z.boolean().optional(),
});
export type WardrobeCandidateSkuDto = z.infer<typeof WardrobeCandidateSkuDtoSchema>;

export const WardrobeSubCategory = {
  SHOES_SANDALS: 'SHOES_SANDALS',
  PERFUME: 'PERFUME',
  BACKPACKS_BAGS: 'BACKPACKS_BAGS',
  WALLETS_BELTS: 'WALLETS_BELTS',
  CAPS_SOCKS_BOXERS: 'CAPS_SOCKS_BOXERS',
  /** Backward-compatible aliases */
  SHOES: 'SHOES',
  BAGS_ACCESSORIES: 'BAGS_ACCESSORIES',
} as const;
export type WardrobeSubCategory =
  (typeof WardrobeSubCategory)[keyof typeof WardrobeSubCategory];
export const WardrobeSubCategorySchema = z.enum([
  WardrobeSubCategory.SHOES_SANDALS,
  WardrobeSubCategory.PERFUME,
  WardrobeSubCategory.BACKPACKS_BAGS,
  WardrobeSubCategory.WALLETS_BELTS,
  WardrobeSubCategory.CAPS_SOCKS_BOXERS,
  WardrobeSubCategory.SHOES,
  WardrobeSubCategory.BAGS_ACCESSORIES,
]);

export const ModelStylingBrandOptionDtoSchema = z.object({
  id: z.string().min(1),
  slug: z.string().min(1),
  name: z.string().min(1),
  productCount: z.number().int().nonnegative(),
});
export type ModelStylingBrandOptionDto = z.infer<
  typeof ModelStylingBrandOptionDtoSchema
>;

export const WardrobeCandidateDtoSchema = z.object({
  productId: z.string().min(1),
  slug: z.string().min(1),
  title: z.string().min(1),
  subtitle: z.string().nullable().optional(),
  categorySlug: z.string().min(1),
  categoryName: z.string().min(1),
  brandId: z.string().min(1).nullable().optional(),
  brandSlug: z.string().min(1).nullable().optional(),
  brandName: z.string().min(1).nullable().optional(),
  outfitSlot: OutfitSlotSchema,
  genderAffinity: GenderAffinitySchema,
  minPriceVnd: z.number().int().nonnegative(),
  salePriceVnd: z.number().int().nonnegative().optional(),
  imageUrl: z.string().nullable(),
  flatAssetUrl: z.string().nullable().optional(),
  colorName: z.string().nullable().optional(),
  renderedColorName: z.string().nullable().optional(),
  renderedVariantId: z.string().nullable().optional(),
  colorHex: z.string().min(4).max(16).nullable().optional(),
  fabricComposition: z.string().nullable().optional(),
  occasionSlugs: z.array(z.string()).default([]),
  seasonSlugs: z.array(z.string()).default([]),
  defaultSkuId: z.string().min(1).nullable().optional(),
  defaultSizeCode: z.string().min(1).nullable().optional(),
  inStock: z.boolean(),
  totalAvailableQty: z.number().int().nonnegative(),
  isPrebakedWithActiveModel: z.boolean().optional(),
  isInstantPrebaked: z.boolean().optional(),
  isCompanionOnly: z.boolean().optional(),
  accessoryCutoutUrl: z.string().nullable().optional(),
  physicalWidthCm: z.number().positive().nullable().optional(),
  skus: z.array(WardrobeCandidateSkuDtoSchema).default([]),
});
export type WardrobeCandidateDto = z.infer<typeof WardrobeCandidateDtoSchema>;

export const WardrobeCandidatesQuerySchema = z.object({
  slot: OutfitSlotSchema.optional(),
  subCategory: WardrobeSubCategorySchema.optional(),
  brandId: z.string().trim().min(1).optional(),
  brandSlug: z.string().trim().min(1).optional(),
  gender: GenderAffinitySchema.optional(),
  modelGender: ModelGenderSchema.optional(),
  studioModelId: z.string().trim().min(1).optional(),
  occasion: OutfitOccasionSchema.optional(),
  search: z.string().trim().max(120).optional(),
  inStockOnly: OptionalQueryBooleanSchema,
  colorFamily: z.string().trim().max(64).optional(),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
});
export type WardrobeCandidatesQuery = z.infer<typeof WardrobeCandidatesQuerySchema>;

// ============================================================================
// Lookbook Presets & Pre-Baked Model Outfit Combos DTOs
// ============================================================================

export const LookbookSuggestedSwapDtoSchema = z.object({
  slot: OutfitSlotSchema,
  productId: z.string().min(1),
  reasonVi: z.string().min(1).nullable().optional(),
  title: z.string().min(1).nullable().optional(),
  slug: z.string().min(1).nullable().optional(),
  priceVnd: z.number().int().nonnegative().nullable().optional(),
  imageUrl: z.string().min(1).nullable().optional(),
  inStock: z.boolean().optional(),
});
export type LookbookSuggestedSwapDto = z.infer<typeof LookbookSuggestedSwapDtoSchema>;

export const LookbookPresetDtoSchema = z.object({
  id: z.string().min(1),
  slug: z.string().min(1),
  code: z.string().min(1).nullable().optional(),
  titleVi: z.string().min(1),
  subtitleVi: z.string().nullable().optional(),
  descriptionVi: z.string().nullable().optional(),
  stylistNoteVi: z.string().nullable().optional(),
  occasion: OutfitOccasionSchema,
  seasonSlug: z.string().nullable().optional(),
  studioModelId: z.string().min(1),
  studioModel: StudioModelDtoSchema.nullable().optional(),
  modelGender: ModelGenderSchema.optional(),
  comboHash: ModelComboHashSchema,
  heroImageUrl: z.string().min(1),
  backImageUrl: z.string().min(1).nullable().optional(),
  thumbnailUrl: z.string().min(1).nullable().optional(),
  slots: OutfitSlotAssignmentDtoSchema,
  hotspots: z.array(OutfitHotspotPinDtoSchema).default([]),
  suggestedSwaps: z.array(LookbookSuggestedSwapDtoSchema).default([]),
  badgeVi: z.string().nullable().optional(),
  totalPriceVnd: z.number().int().nonnegative().optional(),
  comboDiscountPct: z.number().min(0).max(100).optional(),
  status: LookbookPresetStatusSchema,
  isFeatured: z.boolean().default(false),
  sortOrder: z.number().int(),
  resolvedProducts: z.array(WardrobeCandidateDtoSchema).optional(),
  accessoryOverlay: AccessoryOverlayLayerDtoSchema.nullable().optional(),
  stageOverlays: z.array(AccessoryOverlayLayerDtoSchema).optional(),
  allInStock: z.boolean().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type LookbookPresetDto = z.infer<typeof LookbookPresetDtoSchema>;

export const ModelOutfitComboDtoSchema = z.object({
  id: z.string().min(1),
  comboHash: ModelComboHashSchema,
  studioModelId: z.string().min(1),
  topProductId: z.string().min(1).nullable(),
  bottomProductId: z.string().min(1).nullable(),
  onePieceProductId: z.string().min(1).nullable(),
  outerwearProductId: z.string().min(1).nullable(),
  frontImageUrl: z.string().min(1),
  backImageUrl: z.string().min(1).nullable().optional(),
  hotspots: z.array(OutfitHotspotPinDtoSchema).default([]),
  renderSource: ModelComboRenderSourceSchema,
  hitCount: z.number().int().nonnegative(),
  isVerified: z.boolean(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
});
export type ModelOutfitComboDto = z.infer<typeof ModelOutfitComboDtoSchema>;

// ============================================================================
// Resolve Outfit Slots Request / Response DTOs
// ============================================================================

export const OutfitUndoSnapshotDtoSchema = z.object({
  studioModelId: z.string().min(1),
  modelGender: ModelGenderSchema,
  genderSwitchMode: GenderSwitchModeSchema,
  slots: OutfitSlotAssignmentDtoSchema,
  comboHash: ModelComboHashSchema,
});
export type OutfitUndoSnapshotDto = z.infer<typeof OutfitUndoSnapshotDtoSchema>;

export const ResolveOutfitSlotsRequestDtoSchema = z.object({
  action: ResolveOutfitActionSchema,
  activeStudioModelId: z.string().min(1),
  genderSwitchMode: GenderSwitchModeSchema.default(GenderSwitchMode.AUTO),
  currentSlots: OutfitSlotAssignmentDtoSchema.default({}),
  targetSlot: OutfitSlotSchema.optional(),
  targetProductId: z.string().min(1).optional(),
  targetGender: ModelGenderSchema.optional(),
  targetStudioModelId: z.string().min(1).optional(),
  presetId: z.string().min(1).optional(),
  allowAutoFill: z.boolean().default(true),
  confirmGenderSwitch: z.boolean().optional(),
});
export type ResolveOutfitSlotsRequestDto = z.infer<
  typeof ResolveOutfitSlotsRequestDtoSchema
>;

export const ResolveOutfitSlotsResponseDtoSchema = z.object({
  applied: z.boolean(),
  requiresGenderConfirm: z.boolean(),
  suggestedGender: ModelGenderSchema.nullable(),
  confirmMessageVi: z.string().nullable(),
  activeStudioModelId: z.string().min(1),
  activeModelGender: ModelGenderSchema,
  genderSwitchMode: GenderSwitchModeSchema,
  slots: OutfitSlotAssignmentDtoSchema,
  comboHash: ModelComboHashSchema,
  cacheHit: z.boolean(),
  comboRecord: ModelOutfitComboDtoSchema.nullable(),
  hotspots: z.array(OutfitHotspotPinDtoSchema).default([]),
  autoSwitchedGender: z.boolean(),
  switchNoticeVi: z.string().nullable(),
  purgedSlots: z.array(OutfitSlotSchema).default([]),
  autoFilledSlots: z.array(OutfitSlotSchema).default([]),
  undoSnapshot: OutfitUndoSnapshotDtoSchema.nullable(),
  resolvedProducts: z.array(WardrobeCandidateDtoSchema).default([]),
  renderTier: ModelRenderTierSchema.optional(),
  requiresOnDemandRender: z.boolean().optional(),
  targetStudioModelId: z.string().min(1).optional(),
  accessoryOverlay: AccessoryOverlayLayerDtoSchema.nullable().optional(),
  stageOverlays: z.array(AccessoryOverlayLayerDtoSchema).optional(),
});
export type ResolveOutfitSlotsResponseDto = z.infer<
  typeof ResolveOutfitSlotsResponseDtoSchema
>;

// ============================================================================
// Customer Saved Outfits & Outfit Bundle Cart DTOs
// ============================================================================

export const CustomerSavedOutfitDtoSchema = z.object({
  id: z.string().min(1),
  userId: z.string().min(1).nullable().optional(),
  shareCode: z.string().min(1),
  titleVi: z.string().min(1),
  occasion: OutfitOccasionSchema.nullable().optional(),
  studioModelId: z.string().min(1),
  modelGender: ModelGenderSchema.optional(),
  comboHash: ModelComboHashSchema,
  slots: OutfitSlotAssignmentDtoSchema,
  previewImageUrl: z.string().min(1).nullable(),
  hotspots: z.array(OutfitHotspotPinDtoSchema).default([]),
  noteVi: z.string().max(300).nullable().optional(),
  isPublic: z.boolean().default(false),
  createdAt: z.string(),
  updatedAt: z.string().optional(),
});
export type CustomerSavedOutfitDto = z.infer<typeof CustomerSavedOutfitDtoSchema>;

export const CreateSavedOutfitRequestDtoSchema = z.object({
  titleVi: z.string().trim().min(1).max(120),
  occasion: OutfitOccasionSchema.nullable().optional(),
  studioModelId: z.string().min(1),
  slots: OutfitSlotAssignmentDtoSchema,
  previewImageUrl: z.string().min(1).nullable().optional(),
  noteVi: z.string().trim().max(300).nullable().optional(),
  isPublic: z.boolean().default(false),
});
export type CreateSavedOutfitRequestDto = z.infer<
  typeof CreateSavedOutfitRequestDtoSchema
>;

export const AddOutfitBundleItemDtoSchema = z.object({
  slot: OutfitSlotSchema,
  productId: z.string().min(1),
  variantId: z.string().min(1).optional(),
  skuId: z.string().min(1),
  sizeCode: z.string().min(1).optional(),
  colorName: z.string().min(1).optional(),
  qty: z.number().int().positive().max(99).default(1),
  selectedForPurchase: z.boolean().default(true),
  fromAiTryon: z.boolean().default(false),
});
export type AddOutfitBundleItemDto = z.infer<typeof AddOutfitBundleItemDtoSchema>;

export const AddOutfitBundleRequestDtoSchema = z.object({
  studioModelId: z.string().min(1).optional(),
  comboHash: ModelComboHashSchema.optional(),
  lookbookPresetId: z.string().min(1).optional(),
  items: z.array(AddOutfitBundleItemDtoSchema).min(1).max(10),
  packagingOptionId: z.string().min(1).nullable().optional(),
  giftNote: z.string().max(140).nullable().optional(),
});
export type AddOutfitBundleRequestDto = z.infer<typeof AddOutfitBundleRequestDtoSchema>;

export const OutfitBundleAddedItemDtoSchema = z.object({
  slot: OutfitSlotSchema,
  productId: z.string().min(1),
  skuId: z.string().min(1),
  productName: z.string().min(1),
  sizeCode: z.string().min(1).optional(),
  colorName: z.string().min(1).optional(),
  qty: z.number().int().positive(),
  unitPriceVnd: z.number().int().nonnegative(),
  lineTotalVnd: z.number().int().nonnegative(),
  bundleGroupId: z.string().min(1).nullable().optional(),
});
export type OutfitBundleAddedItemDto = z.infer<typeof OutfitBundleAddedItemDtoSchema>;

export const OutfitBundleReplacementSuggestionDtoSchema = z.object({
  slot: OutfitSlotSchema,
  productId: z.string().min(1),
  slug: z.string().min(1),
  title: z.string().min(1),
  skuId: z.string().min(1),
  sizeCode: z.string().min(1).optional(),
  priceVnd: z.number().int().nonnegative(),
  imageUrl: z.string().nullable().optional(),
  availableQty: z.number().int().positive(),
});
export type OutfitBundleReplacementSuggestionDto = z.infer<
  typeof OutfitBundleReplacementSuggestionDtoSchema
>;

export const OutfitBundleSkippedUnavailableReasonSchema = z.enum([
  'OUT_OF_STOCK',
  'INSUFFICIENT_STOCK',
  'PRODUCT_UNAVAILABLE',
  'SKU_NOT_FOUND',
]);
export type OutfitBundleSkippedUnavailableReason = z.infer<
  typeof OutfitBundleSkippedUnavailableReasonSchema
>;

export const OutfitBundleSkippedUnavailableItemDtoSchema = z.object({
  slot: OutfitSlotSchema,
  productId: z.string().min(1),
  skuId: z.string().min(1),
  productName: z.string().nullable().optional(),
  sizeCode: z.string().nullable().optional(),
  requestedQty: z.number().int().positive(),
  availableQty: z.number().int().nonnegative(),
  reasonCode: OutfitBundleSkippedUnavailableReasonSchema,
  reasonVi: z.string().min(1),
  suggestions: z.array(OutfitBundleReplacementSuggestionDtoSchema).default([]),
});
export type OutfitBundleSkippedUnavailableItemDto = z.infer<
  typeof OutfitBundleSkippedUnavailableItemDtoSchema
>;

export const OutfitBundleCartSummaryDtoSchema = z.object({
  cartKey: z.string().min(1),
  totalQty: z.number().int().nonnegative(),
  subtotalVnd: z.number().int().nonnegative(),
  comboDiscountPct: z.number().min(0).max(100),
  comboDiscountVnd: z.number().int().nonnegative(),
  totalVnd: z.number().int().nonnegative(),
  freeShipThresholdVnd: z.number().int().nonnegative().optional(),
  remainingForFreeShipVnd: z.number().int().nonnegative().optional(),
});
export type OutfitBundleCartSummaryDto = z.infer<
  typeof OutfitBundleCartSummaryDtoSchema
>;

export const AddOutfitBundleResponseDtoSchema = z.object({
  bundleGroupId: z.string().min(1).nullable().optional(),
  addedItems: z.array(OutfitBundleAddedItemDtoSchema),
  skippedUnavailableItems: z.array(OutfitBundleSkippedUnavailableItemDtoSchema),
  cartSummary: OutfitBundleCartSummaryDtoSchema,
});
export type AddOutfitBundleResponseDto = z.infer<
  typeof AddOutfitBundleResponseDtoSchema
>;

// ============================================================================
// Admin Upsert DTOs
// ============================================================================

export const UpsertStudioModelRequestDtoSchema = z.object({
  id: z.string().trim().min(1).optional(),
  code: z.string().trim().min(2).max(64),
  displayNameVi: z.string().trim().min(2).max(120),
  gender: ModelGenderSchema,
  heightCm: z.coerce.number().min(100).max(230),
  weightKg: z.coerce.number().min(25).max(200),
  statsLabelVi: z.string().trim().min(2).max(160),
  baseFrontImageUrl: z.string().trim().min(1),
  baseBackImageUrl: z.string().trim().min(1).nullable().optional(),
  segformerMaskUrl: z.string().trim().min(1).nullable().optional(),
  poseKeypoints: StudioModelPoseKeypointsSchema.nullable().optional(),
  foregroundHandMaskUrl: z.string().trim().min(1).nullable().optional(),
  accessoryAnchors: AccessoryAnchorsDtoSchema.nullable().optional(),
  defaultCompanionTopId: z.string().trim().min(1).nullable().optional(),
  defaultCompanionBottomId: z.string().trim().min(1).nullable().optional(),
  isDefault: z.boolean().default(false),
  isActive: z.boolean().default(true),
  sortOrder: z.coerce.number().int().default(0),
});
export type UpsertStudioModelRequestDto = z.infer<
  typeof UpsertStudioModelRequestDtoSchema
>;

export const UpsertLookbookPresetRequestDtoSchema = z.object({
  id: z.string().trim().min(1).optional(),
  slug: z.string().trim().min(2).max(140),
  code: z.string().trim().min(2).max(64).nullable().optional(),
  titleVi: z.string().trim().min(2).max(180),
  subtitleVi: z.string().trim().max(240).nullable().optional(),
  descriptionVi: z.string().trim().max(1000).nullable().optional(),
  stylistNoteVi: z.string().trim().max(1000).nullable().optional(),
  occasion: OutfitOccasionSchema,
  seasonSlug: z.string().trim().max(120).nullable().optional(),
  studioModelId: z.string().trim().min(1),
  heroImageUrl: z.string().trim().min(1),
  backImageUrl: z.string().trim().min(1).nullable().optional(),
  thumbnailUrl: z.string().trim().min(1).nullable().optional(),
  slots: OutfitSlotAssignmentDtoSchema,
  hotspots: z.array(OutfitHotspotPinDtoSchema).default([]),
  suggestedSwaps: z.array(LookbookSuggestedSwapDtoSchema).default([]),
  badgeVi: z.string().trim().max(80).nullable().optional(),
  status: LookbookPresetStatusSchema.default(LookbookPresetStatus.DRAFT),
  isFeatured: z.boolean().default(false),
  sortOrder: z.coerce.number().int().default(0),
});
export type UpsertLookbookPresetRequestDto = z.infer<
  typeof UpsertLookbookPresetRequestDtoSchema
>;

export const UpsertModelOutfitComboRequestDtoSchema = z.object({
  id: z.string().trim().min(1).optional(),
  studioModelId: z.string().trim().min(1),
  topProductId: z.string().trim().min(1).nullable().optional(),
  bottomProductId: z.string().trim().min(1).nullable().optional(),
  onePieceProductId: z.string().trim().min(1).nullable().optional(),
  outerwearProductId: z.string().trim().min(1).nullable().optional(),
  comboHash: ModelComboHashSchema.optional(),
  frontImageUrl: z.string().trim().min(1),
  backImageUrl: z.string().trim().min(1).nullable().optional(),
  hotspots: z.array(OutfitHotspotPinDtoSchema).default([]),
  renderSource: ModelComboRenderSourceSchema.default(ModelComboRenderSource.ADMIN_PREBAKE),
  isVerified: z.boolean().default(false),
});
export type UpsertModelOutfitComboRequestDto = z.infer<
  typeof UpsertModelOutfitComboRequestDtoSchema
>;

// ============================================================================
// Chặng 2.1: Tier 2 On-Demand Render, Admin Pre-bake Matrix & Realtime DTOs
// (Security boundary: ZERO cost/WAC/COGS/margin/landed-cost fields)
// ============================================================================

export const ModelComboRenderQualityModeSchema = z.enum(['fast', 'hd']);
export type ModelComboRenderQualityMode = z.infer<
  typeof ModelComboRenderQualityModeSchema
>;

export const RequestModelComboRenderDtoSchema = z.object({
  studioModelId: z.string().trim().min(1),
  slots: OutfitSlotAssignmentDtoSchema.optional(),
  headwearProductId: z.string().trim().min(1).nullable().optional(),
  topProductId: z.string().trim().min(1).nullable().optional(),
  bottomProductId: z.string().trim().min(1).nullable().optional(),
  onePieceProductId: z.string().trim().min(1).nullable().optional(),
  outerwearProductId: z.string().trim().min(1).nullable().optional(),
  socksProductId: z.string().trim().min(1).nullable().optional(),
  footwearProductId: z.string().trim().min(1).nullable().optional(),
  accessoryProductId: z.string().trim().min(1).nullable().optional(),
  companionProductId: z.string().trim().min(1).nullable().optional(),
  genderSwitchMode: GenderSwitchModeSchema.optional(),
  qualityMode: ModelComboRenderQualityModeSchema.default('fast'),
  forceRerender: z.boolean().default(false),
});
export type RequestModelComboRenderDto = z.infer<
  typeof RequestModelComboRenderDtoSchema
>;

export const ModelComboRenderJobDtoSchema = z.object({
  jobId: z.string().min(1),
  comboHash: ModelComboHashSchema,
  studioModelId: z.string().min(1),
  priorityClass: VtonQueuePrioritySchema,
  status: ModelComboRenderStatusSchema,
  renderTier: ModelRenderTierSchema,
  queuePosition: z.number().int().nonnegative().nullable().default(null),
  resultImageUrl: z.string().min(1).nullable(),
  comboRecord: ModelOutfitComboDtoSchema.nullable().optional(),
  accessoryOverlay: AccessoryOverlayLayerDtoSchema.nullable().optional(),
  errorCode: z.string().min(1).nullable().optional(),
  errorMessage: z.string().min(1).nullable().optional(),
  renderDurationMs: z.number().int().nonnegative().nullable().optional(),
  createdAt: z.string().min(1),
  startedAt: z.string().min(1).nullable().optional(),
  completedAt: z.string().min(1).nullable().optional(),
});
export type ModelComboRenderJobDto = z.infer<typeof ModelComboRenderJobDtoSchema>;

export const ADMIN_PREBAKE_MAX_COMBOS_LIMIT = 60 as const;

export const AdminPrebakeMatrixRequestDtoSchema = z.object({
  presetId: z.string().trim().min(1).nullable().optional(),
  studioModelId: z.string().trim().min(1),
  baseSlots: OutfitSlotAssignmentDtoSchema.optional(),
  candidateTopIds: z.array(z.string().trim().min(1)).max(ADMIN_PREBAKE_MAX_COMBOS_LIMIT).optional(),
  candidateBottomIds: z
    .array(z.string().trim().min(1))
    .max(ADMIN_PREBAKE_MAX_COMBOS_LIMIT)
    .optional(),
  candidateOnePieceIds: z
    .array(z.string().trim().min(1))
    .max(ADMIN_PREBAKE_MAX_COMBOS_LIMIT)
    .optional(),
  candidateOuterwearIds: z
    .array(z.string().trim().min(1))
    .max(ADMIN_PREBAKE_MAX_COMBOS_LIMIT)
    .optional(),
  maxCombos: z.coerce
    .number()
    .int()
    .positive()
    .max(ADMIN_PREBAKE_MAX_COMBOS_LIMIT)
    .default(ADMIN_PREBAKE_MAX_COMBOS_LIMIT),
  qualityMode: ModelComboRenderQualityModeSchema.default('hd'),
});
export type AdminPrebakeMatrixRequestDto = z.infer<
  typeof AdminPrebakeMatrixRequestDtoSchema
>;

export const AdminPrebakeBatchDtoSchema = z.object({
  batchId: z.string().min(1),
  presetId: z.string().min(1).nullable(),
  studioModelId: z.string().min(1),
  totalCombos: z.number().int().nonnegative(),
  completedCombos: z.number().int().nonnegative(),
  cachedSkippedCombos: z.number().int().nonnegative(),
  failedCombos: z.number().int().nonnegative(),
  status: AdminPrebakeBatchStatusSchema,
  jobIds: z.array(z.string().min(1)).optional(),
  createdBy: z.string().min(1).nullable().optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type AdminPrebakeBatchDto = z.infer<typeof AdminPrebakeBatchDtoSchema>;

export const ModelStylingSocketEvents = {
  COMBO_UPDATED: 'model-styling:combo-updated',
} as const;
export type ModelStylingSocketEvent =
  (typeof ModelStylingSocketEvents)[keyof typeof ModelStylingSocketEvents];

export const ModelStylingComboUpdatedEventSchema = z.object({
  event: z
    .literal(ModelStylingSocketEvents.COMBO_UPDATED)
    .default(ModelStylingSocketEvents.COMBO_UPDATED),
  jobId: z.string().min(1),
  comboHash: ModelComboHashSchema,
  studioModelId: z.string().min(1),
  priorityClass: VtonQueuePrioritySchema.optional(),
  status: ModelComboRenderStatusSchema,
  renderTier: ModelRenderTierSchema.default(ModelRenderTier.TIER2_ONDEMAND_AI),
  queuePosition: z.number().int().nonnegative().nullable().optional(),
  resultImageUrl: z.string().min(1).nullable().optional(),
  comboRecord: ModelOutfitComboDtoSchema.nullable().optional(),
  accessoryOverlay: AccessoryOverlayLayerDtoSchema.nullable().optional(),
  batchId: z.string().min(1).nullable().optional(),
  errorCode: z.string().min(1).nullable().optional(),
  errorMessage: z.string().min(1).nullable().optional(),
  renderDurationMs: z.number().int().nonnegative().nullable().optional(),
  updatedAt: z.string().min(1),
});
export type ModelStylingComboUpdatedEvent = z.infer<
  typeof ModelStylingComboUpdatedEventSchema
>;

// ============================================================================
// Pure Deterministic Helpers: Normalization & SHA-256
// ============================================================================

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const VIETNAMESE_DARK_COLOR_ASCII_RE =
  /\b(xanh|xam|cam|nau|do|tim|vang|den|reu|be|ghi|jean|duong|la|hong|mau|indigo|navy|olive|than)\s+dam\b/g;

const VIETNAMESE_CAO_CAP_ASCII_RE = /\bcao\s+cap\b/g;

function normalizeVietnameseText(raw: string | null | undefined): string {
  if (!raw) return '';
  // Disambiguate Vietnamese "đậm" (dark shade) & "cao cấp" (premium) before NFD stripping
  // so they never collide with "đầm" ("dam" = dress) or English "cap" (headwear).
  const preDisambiguated = raw
    .normalize('NFC')
    .replace(/(^|[^\p{L}\p{N}])đậm(?=$|[^\p{L}\p{N}])/giu, '$1dark')
    .replace(/(^|[^\p{L}\p{N}])cao\s+cấp(?=$|[^\p{L}\p{N}])/giu, '$1premium');
  return preDisambiguated
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/[^a-z0-9'\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(VIETNAMESE_DARK_COLOR_ASCII_RE, '$1 dark')
    .replace(VIETNAMESE_CAO_CAP_ASCII_RE, 'premium')
    .trim();
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesAnyKeyword(normalized: string, keywords: readonly string[]): boolean {
  if (!normalized) return false;
  return keywords.some((kw) => {
    const pattern = new RegExp(`(?:^|\\s)${escapeRegExp(kw)}(?:\\s|$)`);
    return pattern.test(normalized);
  });
}

function normalizeModelComboId(rawId: string): string {
  const trimmed = rawId.trim();
  return UUID_REGEX.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

function normalizeOptionalModelComboId(rawId?: string | null): string {
  if (!rawId) return 'none';
  const trimmed = rawId.trim();
  if (!trimmed) return 'none';
  return normalizeModelComboId(trimmed);
}

// FIPS 180-4 SHA-256 constants for browser/edge fallback when `node:crypto` is unavailable
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
  0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
  0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
  0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
  0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
  0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
  0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
]);

function pureSha256HexUtf8(message: string): string {
  const bytes = new TextEncoder().encode(message);
  const bitLen = bytes.length * 8;
  const paddedLength = (((bytes.length + 9 + 63) >> 6) << 6);
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;

  const view = new DataView(padded.buffer);
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  view.setUint32(paddedLength - 8, highBits, false);
  view.setUint32(paddedLength - 4, lowBits, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 =
        ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
        ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^
        (w[i - 15] >>> 3);
      const s1 =
        ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
        ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^
        (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, '0'))
    .join('');
}

interface NodeCryptoBuiltin {
  createHash?: (algorithm: string) => {
    update: (data: string, encoding: string) => {
      digest: (encoding: string) => string;
    };
  };
}

/**
 * Uses native `node:crypto` SHA-256 on Node.js (via `process.getBuiltinModule` so Next.js/Webpack
 * client bundles transpiling `@atelier/contracts` never fail on a static `node:crypto` import),
 * falling back to an identical pure-TS FIPS 180-4 SHA-256 implementation in browser environments.
 */
function sha256HexUtf8(canonical: string): string {
  const getBuiltinModule = (
    globalThis as {
      process?: {
        getBuiltinModule?: (moduleId: string) => NodeCryptoBuiltin | undefined;
      };
    }
  ).process?.getBuiltinModule;

  if (typeof getBuiltinModule === 'function') {
    const nodeCrypto = getBuiltinModule('node:crypto');
    if (nodeCrypto && typeof nodeCrypto.createHash === 'function') {
      return nodeCrypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
    }
  }

  return pureSha256HexUtf8(canonical);
}

// ============================================================================
// Pure Function 1: mapGarmentToOutfitSlot
// ============================================================================

const BOTTOM_PRIORITY_KEYWORDS = [
  'chan vay',
  'skirt',
  'miniskirt',
  'midi skirt',
  'maxi skirt',
  'skort',
  'dress pants',
  'dress pant',
  'dress trousers',
  'dress trouser',
] as const;

const TOP_PRIORITY_KEYWORDS = ['dress shirt', 'dress shirts'] as const;

const OUTERWEAR_KEYWORDS = [
  'outerwear',
  'ao khoac',
  'blazer',
  'trench coat',
  'trench',
  'cardigan',
  'vest khoac',
  'ao vest',
  'jacket',
  'coat',
  'overcoat',
  'bomber',
  'parka',
  'mang to',
  'manto',
  'gile khoac',
  'shacket',
  'bolero',
  'poncho',
] as const;

const ONE_PIECE_KEYWORDS = [
  'one piece',
  'onepiece',
  'overall',
  'ao dai',
  'dam',
  'vay lien',
  'vay dam',
  'jumpsuit',
  'romper',
  'playsuit',
  'dress',
  'sundress',
  'slip dress',
  'maxi dress',
  'midi dress',
  'mini dress',
  'gown',
  'bo lien',
  'vay',
] as const;

const PIN_BROOCH_OVERRIDE_KEYWORDS = ['cai ao', 'brooch'] as const;

const COMPANION_KEYWORDS = [
  'nuoc hoa edp',
  'nuoc hoa',
  'eau de parfum',
  'edp',
  'parfum',
  'perfume',
  'fragrance',
  'dau thom',
  'quan lot',
  'quan sip',
  'do lot',
  'boxer',
  'boxers',
  'underwear',
  'briefs',
  'vi da',
  'vi nam',
  'vi bo tui',
  'vi tien',
  'cardholder',
  'card holder',
  'wallet',
  'bifold',
] as const;

const HEADWEAR_KEYWORDS = [
  'non nam',
  'non luoi trai',
  'non bucket',
  'non',
  'mu luoi trai',
  'mu bucket',
  'mu coi',
  'mu len',
  'mu',
  'baseball cap',
  'bucket hat',
  'bucket',
  'beanie',
  'beret',
  'snapback',
  'hat',
  'cap',
  'headwear',
] as const;

const SOCKS_KEYWORDS = [
  'tat vo',
  'tat nam',
  'tat co cao',
  'tat co ngan',
  'tat luoi',
  'tat',
  'vo nam',
  'vo co cao',
  'vo co ngan',
  'vo',
  'socks',
  'sock',
  'crew socks',
  'ankle socks',
] as const;

const FOOTWEAR_SLOT_KEYWORDS = [
  'giay nam',
  'giay dep',
  'giay',
  'dep nam',
  'dep',
  'sneaker',
  'sneakers',
  'loafer',
  'loafers',
  'giay oxford',
  'oxford derby',
  'derby',
  'sandal',
  'sandals',
  'slip on',
  'boot',
  'boots',
  'heel',
  'heels',
  'guoc',
  'mule',
  'mules',
  'pump',
  'pumps',
  'shoe',
  'shoes',
  'footwear',
] as const;

const ACCESSORY_KEYWORDS = [
  'balo',
  'ba lo',
  'backpack',
  'rucksack',
  'daypack',
  'tui xach',
  'tui deo',
  'tui cam tay',
  'tui tote',
  'tui',
  'vi cam tay',
  'clutch',
  'handbag',
  'bag',
  'tote',
  'messenger',
  'crossbody',
  'purse',
  'khan',
  'khan lua',
  'khan choang',
  'scarf',
  'shawl',
  'that lung',
  'day nit',
  'belt',
  'kinh',
  'mat kinh',
  'sunglasses',
  'eyewear',
  'trang suc',
  'khuyen tai',
  'bong tai',
  'vong co',
  'day chuyen',
  'vong tay',
  'jewelry',
  'earring',
  'earrings',
  'necklace',
  'bracelet',
  'ca vat',
  'cravat',
  'tie',
  'bowtie',
  'dong ho',
  'watch',
  'phu kien',
  'accessory',
  'accessories',
] as const;

const BOTTOM_PANTS_KEYWORDS = [
  'bottom',
  'lower',
  'quan tay',
  'quan au',
  'quan ong suong',
  'quan ong rong',
  'quan ong dung',
  'quan jean',
  'quan jeans',
  'jeans',
  'jean',
  'quan short',
  'quan sooc',
  'short',
  'shorts',
  'quan kaki',
  'quan dui',
  'quan culottes',
  'culottes',
  'trouser',
  'trousers',
  'pants',
  'pant',
  'chino',
  'chinos',
  'slacks',
  'legging',
  'leggings',
  'quan',
] as const;

const TOP_KEYWORDS = [
  'top',
  'upper',
  'so mi',
  'somi',
  'ao kieu',
  'ao thun',
  'ao phong',
  'ao sat nach',
  'ao hai day',
  'ao 2 day',
  'polo',
  'ao len',
  'shirt',
  't shirt',
  'tshirt',
  'blouse',
  'sweater',
  'knit',
  'pullover',
  'hoodie',
  'sweatshirt',
  'tank top',
  'camisole',
  'crop top',
  'croptop',
  'tee',
  'bodysuit',
  'ao',
] as const;

/**
 * Deterministic 5-slot garment classifier supporting accented Vietnamese, unaccented Vietnamese,
 * and English garment categories/titles.
 *
 * Precedence guards:
 * 1. `chan vay` / `skirt` -> `BOTTOM` before `vay` / `dam` -> `ONE_PIECE`.
 * 2. `áo khoác` / `blazer` / `trench` / `cardigan` / `vest khoác` -> `OUTERWEAR` before `áo` -> `TOP`.
 * 3. `ao dai` / `dam` / `vay lien` / `jumpsuit` -> `ONE_PIECE` before `áo` -> `TOP`.
 * 4. Explicit accessory phrases (`phụ kiện`, `cài áo`, `brooch`) before `BOTTOM`/`TOP`.
 * 5. `BOTTOM` & `TOP` before generic accessory nouns (`túi`, `ví`, `thắt lưng`, `mũ`, ...)
 *    so `"Áo sơ mi có túi"`, `"Quần tây kèm thắt lưng"`, and `"Áo hoodie có mũ"` stay in
 *    their primary clothing slot.
 */
export function mapGarmentToOutfitSlot(loaiTrangPhucOrCategory: string): OutfitSlot {
  const normalized = normalizeVietnameseText(loaiTrangPhucOrCategory);
  if (!normalized) {
    return OutfitSlot.TOP;
  }

  // Direct canonical enum names
  if (normalized === 'top' || normalized === 'upper') return OutfitSlot.TOP;
  if (normalized === 'bottom' || normalized === 'lower') return OutfitSlot.BOTTOM;
  if (normalized === 'one piece' || normalized === 'onepiece' || normalized === 'overall') {
    return OutfitSlot.ONE_PIECE;
  }
  if (normalized === 'outerwear') return OutfitSlot.OUTERWEAR;
  if (normalized === 'headwear') return OutfitSlot.HEADWEAR;
  if (normalized === 'socks' || normalized === 'sock') return OutfitSlot.SOCKS;
  if (normalized === 'footwear') return OutfitSlot.FOOTWEAR;
  if (normalized === 'companion') return OutfitSlot.COMPANION;
  if (normalized === 'accessory' || normalized === 'accessories') {
    return OutfitSlot.ACCESSORY;
  }

  // 1. Companion items (perfume, underwear/boxer, pocket wallets) must precede generic "quần" / "phụ kiện"
  if (matchesAnyKeyword(normalized, COMPANION_KEYWORDS)) {
    return OutfitSlot.COMPANION;
  }

  // 2. Skirt & compound dress-trouser / dress-shirt terms must precede "váy" / "dress"
  if (matchesAnyKeyword(normalized, BOTTOM_PRIORITY_KEYWORDS)) {
    return OutfitSlot.BOTTOM;
  }
  if (matchesAnyKeyword(normalized, TOP_PRIORITY_KEYWORDS)) {
    return OutfitSlot.TOP;
  }

  // 3. Outerwear must precede generic "áo"
  if (matchesAnyKeyword(normalized, OUTERWEAR_KEYWORDS)) {
    return OutfitSlot.OUTERWEAR;
  }

  // 4. One-piece (including "ao dai") must precede generic "áo"
  if (matchesAnyKeyword(normalized, ONE_PIECE_KEYWORDS)) {
    return OutfitSlot.ONE_PIECE;
  }

  // 5. Pin / brooch containing "áo" (e.g. "cài áo") before TOP
  if (matchesAnyKeyword(normalized, PIN_BROOCH_OVERRIDE_KEYWORDS)) {
    return OutfitSlot.ACCESSORY;
  }

  // 6. Pants / shorts / trousers (precedes belt/bag so "Quần tây kèm thắt lưng" stays BOTTOM)
  if (matchesAnyKeyword(normalized, BOTTOM_PANTS_KEYWORDS)) {
    return OutfitSlot.BOTTOM;
  }

  // 7. Tops / shirts / blouses (precedes cap/bag/oxford so "Áo hoodie có mũ", "Áo sơ mi Oxford" stay TOP)
  if (matchesAnyKeyword(normalized, TOP_KEYWORDS)) {
    return OutfitSlot.TOP;
  }

  // 8. Headwear (caps, hats, bucket hats, beanies, berets)
  if (matchesAnyKeyword(normalized, HEADWEAR_KEYWORDS)) {
    return OutfitSlot.HEADWEAR;
  }

  // 9. Socks & hosiery
  if (matchesAnyKeyword(normalized, SOCKS_KEYWORDS)) {
    return OutfitSlot.SOCKS;
  }

  // 10. Footwear (shoes, sneakers, loafers, sandals)
  if (matchesAnyKeyword(normalized, FOOTWEAR_SLOT_KEYWORDS)) {
    return OutfitSlot.FOOTWEAR;
  }

  // 11. Wearable bags, backpacks, clutches, belts, scarves, eyewear, watches, jewelry
  if (matchesAnyKeyword(normalized, ACCESSORY_KEYWORDS)) {
    return OutfitSlot.ACCESSORY;
  }

  // 12. Bare pocket wallet ("ví") -> COMPANION
  if (
    matchesAnyKeyword(normalized, ['vi']) ||
    /(?:^|\s)ví(?:\s|$)/i.test(loaiTrangPhucOrCategory)
  ) {
    return OutfitSlot.COMPANION;
  }

  return OutfitSlot.TOP;
}

const SHORT_BOTTOM_KEYWORDS = [
  'quan short',
  'quan sooc',
  'quan dui',
  'short',
  'shorts',
  'bermuda',
] as const;

/**
 * Pure deterministic detector for short pants / bermuda shorts vs full-length trousers/jeans.
 * Used to determine whether ankle socks (`SOCKS`) are visibly rendered on bare calves or marked
 * `hiddenByLongBottom: true`.
 */
export function isShortBottomGarment(
  garment:
    | {
        title?: string | null;
        slug?: string | null;
        categoryName?: string | null;
        categorySlug?: string | null;
        garmentCategory?: string | null;
      }
    | null
    | undefined,
): boolean {
  if (!garment) return false;
  const normalized = normalizeVietnameseText(
    [
      garment.categoryName ?? '',
      garment.categorySlug ?? '',
      garment.garmentCategory ?? '',
      garment.title ?? '',
      garment.slug ?? '',
    ]
      .filter(Boolean)
      .join(' '),
  );
  return matchesAnyKeyword(normalized, SHORT_BOTTOM_KEYWORDS);
}

// ============================================================================
// Pure Function 2: inferDefaultGenderAffinity
// ============================================================================

export interface InferDefaultGenderAffinityInput {
  loaiTrangPhuc?: string | null;
  title?: string | null;
  existingGender?: string | null;
}

const EXPLICIT_UNISEX_KEYWORDS = ['unisex', 'nam nu', 'nu nam', 'phi gioi tinh'] as const;

const FEMALE_GENDER_KEYWORDS = [
  'dam',
  'chan vay',
  'vay lien',
  'vay dam',
  'vay',
  'ao hai day',
  'ao 2 day',
  'ao dai nu',
  'dress',
  'gown',
  'skirt',
  'miniskirt',
  'camisole',
  'women',
  'womens',
  "women's",
  'woman',
  'female',
  'ladies',
  'lady',
  'quy co',
  'phai dep',
  'nu',
] as const;

const MALE_GENDER_KEYWORDS = [
  'so mi nam',
  'quan tay nam',
  'quan au nam',
  'blazer nam',
  'vest nam',
  'ao khoac nam',
  'ao dai nam',
  'quy ong',
  'gentleman',
  'gentlemen',
  'mens',
  "men's",
  'men',
  'male',
  'man',
  'nam',
] as const;

const UNISEX_ACCESSORY_KEYWORDS = [
  'phu kien',
  'accessory',
  'accessories',
  'khan',
  'khan lua',
  'khan choang',
  'scarf',
  'kinh',
  'mat kinh',
  'sunglasses',
  'eyewear',
  'that lung',
  'belt',
  'mu',
  'non',
  'hat',
  'cap',
  'tui',
  'bag',
  'vi',
  'wallet',
  'clutch',
  'dong ho',
  'watch',
] as const;

function parseExplicitGender(existingGender?: string | null): GenderAffinity | null {
  if (!existingGender) return null;
  const upper = existingGender.trim().toUpperCase();
  if (!upper) return null;
  if (upper === 'MALE' || upper === 'MEN' || upper === 'MAN' || upper === 'NAM') {
    return GenderAffinity.MALE;
  }
  if (
    upper === 'FEMALE' ||
    upper === 'WOMEN' ||
    upper === 'WOMAN' ||
    upper === 'NU' ||
    upper === 'NỮ'
  ) {
    return GenderAffinity.FEMALE;
  }
  if (upper === 'UNISEX' || upper === 'ALL' || upper === 'NEUTRAL') {
    return GenderAffinity.UNISEX;
  }
  return null;
}

export function inferDefaultGenderAffinity(
  input: InferDefaultGenderAffinityInput,
): GenderAffinity {
  const explicit = parseExplicitGender(input.existingGender);
  if (explicit) {
    return explicit;
  }

  const combined = normalizeVietnameseText(
    [input.loaiTrangPhuc ?? '', input.title ?? ''].filter(Boolean).join(' '),
  );
  if (!combined) {
    return GenderAffinity.MALE;
  }

  if (matchesAnyKeyword(combined, EXPLICIT_UNISEX_KEYWORDS)) {
    return GenderAffinity.UNISEX;
  }

  // Specific male traditional garment override before generic "ao dai"
  if (matchesAnyKeyword(combined, ['ao dai nam'])) {
    return GenderAffinity.MALE;
  }

  // Strip country phrase "Việt Nam" and compound tailoring terms ("dress shirt", "dress pants")
  // so they never false-positive as men's gender ("nam") or women's dress ("dress").
  const combinedForGender = combined
    .replace(/(?:^|\s)viet nam(?:\s|$)/g, ' ')
    .replace(/(?:^|\s)dress (?:shirts?|pants?|trousers?|shoes?)(?:\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Check feminine garments & explicit female markers
  if (matchesAnyKeyword(combinedForGender, FEMALE_GENDER_KEYWORDS)) {
    return GenderAffinity.FEMALE;
  }

  // Check explicit male markers
  if (matchesAnyKeyword(combinedForGender, MALE_GENDER_KEYWORDS)) {
    return GenderAffinity.MALE;
  }

  // Neutral accessories / scarves / eyewear default to UNISEX
  if (matchesAnyKeyword(combined, UNISEX_ACCESSORY_KEYWORDS)) {
    return GenderAffinity.UNISEX;
  }

  // Safe default for YaMe Men's Fashion platform
  return GenderAffinity.MALE;
}

// ============================================================================
// Pure Function 3: computeModelComboHash
// ============================================================================

export interface ComputeModelComboHashInput {
  studioModelId: string;
  topProductId?: string | null;
  bottomProductId?: string | null;
  onePieceProductId?: string | null;
  outerwearProductId?: string | null;
}

/**
 * Builds the canonical cache key string for a studio-model outfit combination.
 * `ACCESSORY` is strictly excluded so swapping/removing accessories never busts the
 * pre-baked or on-demand VTON garment cache.
 */
export function buildModelComboCanonicalString(input: ComputeModelComboHashInput): string {
  const modelId = input.studioModelId?.trim();
  if (!modelId) {
    throw new Error('studioModelId is required to compute model combo hash.');
  }
  const normalizedModelId = normalizeModelComboId(modelId);
  const onePiece = normalizeOptionalModelComboId(input.onePieceProductId);
  const top = normalizeOptionalModelComboId(input.topProductId);
  const bottom = normalizeOptionalModelComboId(input.bottomProductId);
  const outerwear = normalizeOptionalModelComboId(input.outerwearProductId);

  return `model=${normalizedModelId}|one_piece=${onePiece}|top=${top}|bottom=${bottom}|outerwear=${outerwear}`;
}

/**
 * Computes the deterministic 64-character lowercase SHA-256 hex digest for a studio-model
 * garment combination. `ACCESSORY` is NEVER included in the hash.
 */
export function computeModelComboHash(input: ComputeModelComboHashInput): string {
  const canonical = buildModelComboCanonicalString(input);
  return sha256HexUtf8(canonical);
}

// ============================================================================
// Pure Function 4: resolveOutfitSlotAndGenderSwitch
// ============================================================================

export interface StudioModelRuntimeRef {
  id: string;
  code?: string;
  displayNameVi?: string;
  gender: ModelGender;
  defaultCompanionTopId?: string | null;
  defaultCompanionBottomId?: string | null;
  isDefault?: boolean;
  isActive?: boolean;
  sortOrder?: number;
}

export interface OutfitSlotGarmentInput {
  productId: string;
  slot: OutfitSlot;
  genderAffinity: GenderAffinity;
  garmentCategory?: string | null;
  title?: string | null;
  isAutoFilled?: boolean;
}

export type OutfitSlotsStateMap = Partial<Record<OutfitSlot, OutfitSlotGarmentInput | null>>;

export type ResolveOutfitSlotAction =
  | {
      type: 'SELECT_GARMENT';
      garment: OutfitSlotGarmentInput;
    }
  | {
      type: 'REMOVE_SLOT';
      slot: OutfitSlot;
    }
  | {
      type: 'SWITCH_MODEL';
      targetModelId?: string;
      targetGender?: ModelGender;
    };

export interface ResolveOutfitSlotAndGenderSwitchInput {
  currentStudioModel: StudioModelRuntimeRef;
  availableModels: readonly StudioModelRuntimeRef[];
  genderSwitchMode: GenderSwitchMode;
  currentSlots: OutfitSlotsStateMap;
  action: ResolveOutfitSlotAction;
  allowAutoFill?: boolean;
}

export interface OutfitSlotStateUndoSnapshot {
  studioModelId: string;
  modelGender: ModelGender;
  genderSwitchMode: GenderSwitchMode;
  slots: OutfitSlotAssignmentDto;
  slotItems: OutfitSlotsStateMap;
  comboHash: string;
}

export interface ResolveOutfitSlotAndGenderSwitchResult {
  applied: boolean;
  requiresGenderConfirm: boolean;
  suggestedGender: ModelGender | null;
  confirmMessageVi: string | null;
  activeStudioModel: StudioModelRuntimeRef;
  activeStudioModelId: string;
  activeModelGender: ModelGender;
  genderSwitchMode: GenderSwitchMode;
  slots: OutfitSlotAssignmentDto;
  slotItems: OutfitSlotsStateMap;
  comboHash: string;
  autoSwitchedGender: boolean;
  switchNoticeVi: string | null;
  purgedSlots: OutfitSlot[];
  autoFilledSlots: OutfitSlot[];
  undoSnapshot: OutfitSlotStateUndoSnapshot | null;
}

const SHIRT_PAIR_KEYWORDS = [
  'so mi',
  'somi',
  'shirt',
  'dress shirt',
  'oxford',
  'poplin',
  'button down',
  'button up',
] as const;

const NON_DRESS_SHIRT_EXCLUSIONS = [
  't shirt',
  'tshirt',
  'ao thun',
  'ao phong',
  'sweatshirt',
] as const;

const TROUSERS_PAIR_KEYWORDS = [
  'quan tay',
  'quan au',
  'trouser',
  'trousers',
  'dress pants',
  'tailored pants',
  'suit pants',
  'slacks',
] as const;

const DRESS_OR_SKIRT_TIER2_KEYWORDS = [
  'dam',
  'chan vay',
  'vay lien',
  'vay dam',
  'vay',
  'dress',
  'gown',
  'skirt',
  'miniskirt',
  'midi skirt',
  'maxi skirt',
] as const;

function cloneSlotsMap(source: OutfitSlotsStateMap): OutfitSlotsStateMap {
  const copy: OutfitSlotsStateMap = {};
  for (const slot of ALL_OUTFIT_SLOTS) {
    const item = source[slot];
    if (item) {
      copy[slot] = { ...item };
    }
  }
  return copy;
}

function toSlotAssignmentDto(slotItems: OutfitSlotsStateMap): OutfitSlotAssignmentDto {
  const items: OutfitSlotItemRef[] = [];
  for (const slot of ALL_OUTFIT_SLOTS) {
    const entry = slotItems[slot];
    if (entry) {
      items.push({
        slot,
        productId: entry.productId,
        genderAffinity: entry.genderAffinity,
        garmentCategory: entry.garmentCategory ?? null,
        title: entry.title ?? null,
        isAutoFilled: entry.isAutoFilled,
      });
    }
  }
  return {
    headwearProductId: slotItems[OutfitSlot.HEADWEAR]?.productId ?? null,
    topProductId: slotItems[OutfitSlot.TOP]?.productId ?? null,
    bottomProductId: slotItems[OutfitSlot.BOTTOM]?.productId ?? null,
    onePieceProductId: slotItems[OutfitSlot.ONE_PIECE]?.productId ?? null,
    outerwearProductId: slotItems[OutfitSlot.OUTERWEAR]?.productId ?? null,
    socksProductId: slotItems[OutfitSlot.SOCKS]?.productId ?? null,
    footwearProductId: slotItems[OutfitSlot.FOOTWEAR]?.productId ?? null,
    accessoryProductId: slotItems[OutfitSlot.ACCESSORY]?.productId ?? null,
    companionProductId: slotItems[OutfitSlot.COMPANION]?.productId ?? null,
    items,
  };
}

function getGarmentNormalizedText(garment: OutfitSlotGarmentInput | null | undefined): string {
  if (!garment) return '';
  return normalizeVietnameseText(
    [garment.garmentCategory ?? '', garment.title ?? ''].filter(Boolean).join(' '),
  );
}

function isShirtForFormalPair(garment: OutfitSlotGarmentInput | null | undefined): boolean {
  if (!garment || garment.slot !== OutfitSlot.TOP) return false;
  const text = getGarmentNormalizedText(garment);
  if (!text) return false;
  if (matchesAnyKeyword(text, NON_DRESS_SHIRT_EXCLUSIONS)) return false;
  return matchesAnyKeyword(text, SHIRT_PAIR_KEYWORDS);
}

function isTrousersForFormalPair(garment: OutfitSlotGarmentInput | null | undefined): boolean {
  if (!garment || garment.slot !== OutfitSlot.BOTTOM) return false;
  const text = getGarmentNormalizedText(garment);
  if (!text) return false;
  return matchesAnyKeyword(text, TROUSERS_PAIR_KEYWORDS);
}

function isDressOrSkirtForFemaleTier2(garment: OutfitSlotGarmentInput): boolean {
  const text = getGarmentNormalizedText(garment);
  if (matchesAnyKeyword(text, ['ao dai nam', 'jumpsuit', 'romper', 'playsuit'])) {
    return false;
  }
  if (matchesAnyKeyword(text, DRESS_OR_SKIRT_TIER2_KEYWORDS)) {
    return true;
  }
  if (garment.slot === OutfitSlot.ONE_PIECE && text.length === 0) {
    return true;
  }
  return false;
}

function pickDefaultStudioModelForGender(
  availableModels: readonly StudioModelRuntimeRef[],
  gender: ModelGender,
  fallback: StudioModelRuntimeRef,
): StudioModelRuntimeRef {
  const candidates = availableModels
    .filter((m) => m.gender === gender && m.isActive !== false)
    .sort((a, b) => {
      const aDefault = a.isDefault ? 0 : 1;
      const bDefault = b.isDefault ? 0 : 1;
      if (aDefault !== bDefault) return aDefault - bDefault;
      return (a.sortOrder ?? 0) - (b.sortOrder ?? 0);
    });

  if (candidates.length > 0) {
    return candidates[0];
  }

  const anyGenderMatch = availableModels.find((m) => m.gender === gender);
  return anyGenderMatch ?? fallback;
}

function buildCompanionGarment(
  model: StudioModelRuntimeRef,
  slot: typeof OutfitSlot.TOP | typeof OutfitSlot.BOTTOM,
  productId: string,
): OutfitSlotGarmentInput {
  const isMale = model.gender === ModelGender.MALE;
  return {
    productId,
    slot,
    genderAffinity: model.gender,
    garmentCategory:
      slot === OutfitSlot.TOP
        ? isMale
          ? 'Áo nền nam'
          : 'Áo nền nữ'
        : isMale
          ? 'Quần nền nam'
          : 'Quần nền nữ',
    title:
      slot === OutfitSlot.TOP
        ? isMale
          ? 'Áo nền mặc định Nam'
          : 'Áo nền mặc định Nữ'
        : isMale
          ? 'Quần nền mặc định Nam'
          : 'Quần nền mặc định Nữ',
    isAutoFilled: true,
  };
}

function isOppositeGenderAffinity(
  affinity: GenderAffinity,
  targetGender: ModelGender,
): boolean {
  return affinity !== GenderAffinity.UNISEX && affinity !== targetGender;
}

function buildResult(params: {
  applied: boolean;
  requiresGenderConfirm: boolean;
  suggestedGender: ModelGender | null;
  confirmMessageVi: string | null;
  activeStudioModel: StudioModelRuntimeRef;
  genderSwitchMode: GenderSwitchMode;
  slotItems: OutfitSlotsStateMap;
  autoSwitchedGender: boolean;
  switchNoticeVi: string | null;
  purgedSlots: OutfitSlot[];
  autoFilledSlots: OutfitSlot[];
  undoSnapshot: OutfitSlotStateUndoSnapshot | null;
}): ResolveOutfitSlotAndGenderSwitchResult {
  const slots = toSlotAssignmentDto(params.slotItems);
  const comboHash = computeModelComboHash({
    studioModelId: params.activeStudioModel.id,
    topProductId: slots.topProductId,
    bottomProductId: slots.bottomProductId,
    onePieceProductId: slots.onePieceProductId,
    outerwearProductId: slots.outerwearProductId,
  });

  return {
    applied: params.applied,
    requiresGenderConfirm: params.requiresGenderConfirm,
    suggestedGender: params.suggestedGender,
    confirmMessageVi: params.confirmMessageVi,
    activeStudioModel: params.activeStudioModel,
    activeStudioModelId: params.activeStudioModel.id,
    activeModelGender: params.activeStudioModel.gender,
    genderSwitchMode: params.genderSwitchMode,
    slots,
    slotItems: params.slotItems,
    comboHash,
    autoSwitchedGender: params.autoSwitchedGender,
    switchNoticeVi: params.switchNoticeVi,
    purgedSlots: params.purgedSlots,
    autoFilledSlots: params.autoFilledSlots,
    undoSnapshot: params.undoSnapshot,
  };
}

function createUndoSnapshot(
  currentStudioModel: StudioModelRuntimeRef,
  genderSwitchMode: GenderSwitchMode,
  currentSlots: OutfitSlotsStateMap,
): OutfitSlotStateUndoSnapshot {
  const cloned = cloneSlotsMap(currentSlots);
  const slots = toSlotAssignmentDto(cloned);
  return {
    studioModelId: currentStudioModel.id,
    modelGender: currentStudioModel.gender,
    genderSwitchMode,
    slots,
    slotItems: cloned,
    comboHash: computeModelComboHash({
      studioModelId: currentStudioModel.id,
      topProductId: slots.topProductId,
      bottomProductId: slots.bottomProductId,
      onePieceProductId: slots.onePieceProductId,
      outerwearProductId: slots.outerwearProductId,
    }),
  };
}

/**
 * Pure deterministic 5-slot & 2-tier gender-switch state machine for the TryVibe
 * Virtual Model Styling Studio.
 */
export function resolveOutfitSlotAndGenderSwitch(
  input: ResolveOutfitSlotAndGenderSwitchInput,
): ResolveOutfitSlotAndGenderSwitchResult {
  const {
    currentStudioModel,
    availableModels,
    genderSwitchMode,
    currentSlots,
    action,
    allowAutoFill = true,
  } = input;

  const baseSlots = cloneSlotsMap(currentSlots);

  // --------------------------------------------------------------------------
  // Action 1: REMOVE_SLOT
  // --------------------------------------------------------------------------
  if (action.type === 'REMOVE_SLOT') {
    const nextSlots = cloneSlotsMap(baseSlots);
    const removed = nextSlots[action.slot] ?? null;
    delete nextSlots[action.slot];

    const autoFilledSlots: OutfitSlot[] = [];

    // Keep the model clothed if removing TOP while BOTTOM remains (or vice versa),
    // unless the removed garment was already the default companion or auto-fill is disabled.
    if (allowAutoFill && !nextSlots[OutfitSlot.ONE_PIECE]) {
      if (
        action.slot === OutfitSlot.TOP &&
        nextSlots[OutfitSlot.BOTTOM] &&
        currentStudioModel.defaultCompanionTopId &&
        removed?.productId !== currentStudioModel.defaultCompanionTopId
      ) {
        nextSlots[OutfitSlot.TOP] = buildCompanionGarment(
          currentStudioModel,
          OutfitSlot.TOP,
          currentStudioModel.defaultCompanionTopId,
        );
        autoFilledSlots.push(OutfitSlot.TOP);
      } else if (
        action.slot === OutfitSlot.BOTTOM &&
        nextSlots[OutfitSlot.TOP] &&
        currentStudioModel.defaultCompanionBottomId &&
        removed?.productId !== currentStudioModel.defaultCompanionBottomId
      ) {
        nextSlots[OutfitSlot.BOTTOM] = buildCompanionGarment(
          currentStudioModel,
          OutfitSlot.BOTTOM,
          currentStudioModel.defaultCompanionBottomId,
        );
        autoFilledSlots.push(OutfitSlot.BOTTOM);
      }
    }

    return buildResult({
      applied: true,
      requiresGenderConfirm: false,
      suggestedGender: null,
      confirmMessageVi: null,
      activeStudioModel: currentStudioModel,
      genderSwitchMode,
      slotItems: nextSlots,
      autoSwitchedGender: false,
      switchNoticeVi: null,
      purgedSlots: [],
      autoFilledSlots,
      undoSnapshot: null,
    });
  }

  // --------------------------------------------------------------------------
  // Action 2: SWITCH_MODEL (Manual switch by model ID or gender)
  // --------------------------------------------------------------------------
  if (action.type === 'SWITCH_MODEL') {
    let targetModel: StudioModelRuntimeRef | undefined;
    if (action.targetModelId) {
      targetModel = availableModels.find((m) => m.id === action.targetModelId);
    } else if (action.targetGender) {
      targetModel = pickDefaultStudioModelForGender(
        availableModels,
        action.targetGender,
        currentStudioModel,
      );
    }

    if (!targetModel || targetModel.id === currentStudioModel.id) {
      return buildResult({
        applied: true,
        requiresGenderConfirm: false,
        suggestedGender: null,
        confirmMessageVi: null,
        activeStudioModel: currentStudioModel,
        genderSwitchMode,
        slotItems: baseSlots,
        autoSwitchedGender: false,
        switchNoticeVi: null,
        purgedSlots: [],
        autoFilledSlots: [],
        undoSnapshot: null,
      });
    }

    const genderChanged = targetModel.gender !== currentStudioModel.gender;
    const nextSlots = cloneSlotsMap(baseSlots);
    const purgedSlots: OutfitSlot[] = [];
    const autoFilledSlots: OutfitSlot[] = [];
    let undoSnapshot: OutfitSlotStateUndoSnapshot | null = null;
    let switchNoticeVi: string | null = null;

    if (genderChanged) {
      undoSnapshot = createUndoSnapshot(currentStudioModel, genderSwitchMode, baseSlots);

      for (const slot of ALL_OUTFIT_SLOTS) {
        const item = nextSlots[slot];
        if (item && isOppositeGenderAffinity(item.genderAffinity, targetModel.gender)) {
          delete nextSlots[slot];
          purgedSlots.push(slot);
        }
      }

      if (allowAutoFill && !nextSlots[OutfitSlot.ONE_PIECE]) {
        const hasAnyRemainingGarment = Boolean(
          nextSlots[OutfitSlot.TOP] ||
            nextSlots[OutfitSlot.BOTTOM] ||
            nextSlots[OutfitSlot.OUTERWEAR] ||
            purgedSlots.length > 0,
        );
        if (hasAnyRemainingGarment) {
          if (!nextSlots[OutfitSlot.TOP] && targetModel.defaultCompanionTopId) {
            nextSlots[OutfitSlot.TOP] = buildCompanionGarment(
              targetModel,
              OutfitSlot.TOP,
              targetModel.defaultCompanionTopId,
            );
            autoFilledSlots.push(OutfitSlot.TOP);
          }
          if (!nextSlots[OutfitSlot.BOTTOM] && targetModel.defaultCompanionBottomId) {
            nextSlots[OutfitSlot.BOTTOM] = buildCompanionGarment(
              targetModel,
              OutfitSlot.BOTTOM,
              targetModel.defaultCompanionBottomId,
            );
            autoFilledSlots.push(OutfitSlot.BOTTOM);
          }
        }
      }

      const targetGenderVi = targetModel.gender === ModelGender.MALE ? 'Nam' : 'Nữ';
      switchNoticeVi =
        purgedSlots.length > 0
          ? `Đã chuyển sang Người mẫu ${targetGenderVi} và dọn các món không cùng giới tính`
          : `Đã chuyển sang Người mẫu ${targetGenderVi}`;
    }

    return buildResult({
      applied: true,
      requiresGenderConfirm: false,
      suggestedGender: null,
      confirmMessageVi: null,
      activeStudioModel: targetModel,
      genderSwitchMode,
      slotItems: nextSlots,
      autoSwitchedGender: false,
      switchNoticeVi,
      purgedSlots,
      autoFilledSlots,
      undoSnapshot,
    });
  }

  // --------------------------------------------------------------------------
  // Action 3: SELECT_GARMENT
  // --------------------------------------------------------------------------
  const garment = action.garment;
  const currentGender = currentStudioModel.gender;

  // PINNED mode: allow UNISEX and same gender; block opposite gender without mutating slots
  if (genderSwitchMode === GenderSwitchMode.PINNED) {
    if (isOppositeGenderAffinity(garment.genderAffinity, currentGender)) {
      const suggestedGender: ModelGender =
        garment.genderAffinity === GenderAffinity.MALE
          ? ModelGender.MALE
          : ModelGender.FEMALE;
      const suggestedVi = suggestedGender === ModelGender.MALE ? 'Nam' : 'Nữ';
      const currentVi = currentGender === ModelGender.MALE ? 'Nam' : 'Nữ';
      const label = garment.title?.trim() || garment.garmentCategory?.trim() || 'Sản phẩm này';

      return buildResult({
        applied: false,
        requiresGenderConfirm: true,
        suggestedGender,
        confirmMessageVi: `${label} thuộc dòng ${suggestedVi} trong khi bạn đang khóa Người mẫu ${currentVi}. Chuyển sang Người mẫu ${suggestedVi} để mặc thử?`,
        activeStudioModel: currentStudioModel,
        genderSwitchMode,
        slotItems: baseSlots,
        autoSwitchedGender: false,
        switchNoticeVi: null,
        purgedSlots: [],
        autoFilledSlots: [],
        undoSnapshot: null,
      });
    }
  }

  // Determine target gender under 2-tier AUTO rules (or stay on currentGender when PINNED)
  let targetGender: ModelGender = currentGender;
  let switchReasonVi: string | null = null;

  if (genderSwitchMode === GenderSwitchMode.AUTO) {
    // Tier 1: Explicit product gender affinity
    if (garment.genderAffinity === GenderAffinity.FEMALE) {
      targetGender = ModelGender.FEMALE;
      if (targetGender !== currentGender) {
        const label = garment.title?.trim() || garment.garmentCategory?.trim() || 'trang phục Nữ';
        switchReasonVi = `Đã chuyển sang Người mẫu Nữ phù hợp với ${label}`;
      }
    } else if (garment.genderAffinity === GenderAffinity.MALE) {
      targetGender = ModelGender.MALE;
      if (targetGender !== currentGender) {
        const label = garment.title?.trim() || garment.garmentCategory?.trim() || 'trang phục Nam';
        switchReasonVi = `Đã chuyển sang Người mẫu Nam phù hợp với ${label}`;
      }
    } else {
      // Tier 2: UNISEX / neutral garments
      if (
        garment.slot === OutfitSlot.HEADWEAR ||
        garment.slot === OutfitSlot.SOCKS ||
        garment.slot === OutfitSlot.FOOTWEAR ||
        garment.slot === OutfitSlot.ACCESSORY ||
        garment.slot === OutfitSlot.COMPANION ||
        garment.slot === OutfitSlot.OUTERWEAR
      ) {
        // Swapping UNISEX headwear, socks, footwear, accessory, companion, or outerwear never flips the active studio model
        targetGender = currentGender;
      } else if (isDressOrSkirtForFemaleTier2(garment)) {
        targetGender = ModelGender.FEMALE;
        if (targetGender !== currentGender) {
          const label = garment.title?.trim() || garment.garmentCategory?.trim() || 'Đầm nữ';
          switchReasonVi = `Đã chuyển sang Người mẫu Nữ phù hợp với ${label}`;
        }
      } else if (garment.slot === OutfitSlot.TOP || garment.slot === OutfitSlot.BOTTOM) {
        // Check resulting main-body pair (TOP + BOTTOM) after placing this garment
        const candidateTop =
          garment.slot === OutfitSlot.TOP ? garment : (baseSlots[OutfitSlot.TOP] ?? null);
        const candidateBottom =
          garment.slot === OutfitSlot.BOTTOM ? garment : (baseSlots[OutfitSlot.BOTTOM] ?? null);

        const formsFormalShirtTrousersPair =
          isShirtForFormalPair(candidateTop) && isTrousersForFormalPair(candidateBottom);
        const hasZeroFemaleInPair =
          candidateTop != null &&
          candidateBottom != null &&
          candidateTop.genderAffinity !== GenderAffinity.FEMALE &&
          candidateBottom.genderAffinity !== GenderAffinity.FEMALE;

        if (formsFormalShirtTrousersPair && hasZeroFemaleInPair) {
          targetGender = ModelGender.MALE;
          if (targetGender !== currentGender) {
            switchReasonVi = 'Đã chuyển sang Người mẫu Nam phù hợp với Sơ mi & Quần tây';
          }
        }
      }
    }
  }

  const shouldFlipGender = targetGender !== currentGender;
  const activeModel = shouldFlipGender
    ? pickDefaultStudioModelForGender(availableModels, targetGender, currentStudioModel)
    : currentStudioModel;
  const didSwitchGender = activeModel.gender !== currentGender;

  const nextSlots = cloneSlotsMap(baseSlots);
  const purgedSlots: OutfitSlot[] = [];
  const autoFilledSlots: OutfitSlot[] = [];
  const undoSnapshot = didSwitchGender
    ? createUndoSnapshot(currentStudioModel, genderSwitchMode, baseSlots)
    : null;

  // Step 1: On gender flip, purge every OTHER slot whose genderAffinity opposes the new gender
  // (UNISEX items are preserved).
  if (didSwitchGender) {
    for (const slot of ALL_OUTFIT_SLOTS) {
      if (slot === garment.slot) continue;
      const existing = nextSlots[slot];
      if (existing && isOppositeGenderAffinity(existing.genderAffinity, activeModel.gender)) {
        delete nextSlots[slot];
        purgedSlots.push(slot);
      }
    }
  }

  // Step 2: Apply 5-slot mutual exclusion rules (ONE_PIECE <-> TOP / BOTTOM)
  if (garment.slot === OutfitSlot.ONE_PIECE) {
    delete nextSlots[OutfitSlot.TOP];
    delete nextSlots[OutfitSlot.BOTTOM];
  } else if (garment.slot === OutfitSlot.TOP || garment.slot === OutfitSlot.BOTTOM) {
    delete nextSlots[OutfitSlot.ONE_PIECE];
  }

  nextSlots[garment.slot] = { ...garment, isAutoFilled: false };

  // Step 3: Companion auto-fill so the model is never left partially unclothed
  if (allowAutoFill && !nextSlots[OutfitSlot.ONE_PIECE]) {
    const needsTop =
      !nextSlots[OutfitSlot.TOP] &&
      Boolean(nextSlots[OutfitSlot.BOTTOM] || didSwitchGender);
    const needsBottom =
      !nextSlots[OutfitSlot.BOTTOM] &&
      Boolean(nextSlots[OutfitSlot.TOP] || didSwitchGender);

    if (needsTop && activeModel.defaultCompanionTopId) {
      nextSlots[OutfitSlot.TOP] = buildCompanionGarment(
        activeModel,
        OutfitSlot.TOP,
        activeModel.defaultCompanionTopId,
      );
      autoFilledSlots.push(OutfitSlot.TOP);
    }
    if (needsBottom && activeModel.defaultCompanionBottomId) {
      nextSlots[OutfitSlot.BOTTOM] = buildCompanionGarment(
        activeModel,
        OutfitSlot.BOTTOM,
        activeModel.defaultCompanionBottomId,
      );
      autoFilledSlots.push(OutfitSlot.BOTTOM);
    }
  }

  return buildResult({
    applied: true,
    requiresGenderConfirm: false,
    suggestedGender: null,
    confirmMessageVi: null,
    activeStudioModel: activeModel,
    genderSwitchMode,
    slotItems: nextSlots,
    autoSwitchedGender: didSwitchGender,
    switchNoticeVi: didSwitchGender
      ? (switchReasonVi ??
        `Đã chuyển sang Người mẫu ${activeModel.gender === ModelGender.MALE ? 'Nam' : 'Nữ'}`)
      : null,
    purgedSlots,
    autoFilledSlots,
    undoSnapshot,
  });
}

// ============================================================================
// Chặng 2.1 — Pure Function 5: buildAccessoryOverlayLayer (Tier 3 Composite)
// ============================================================================

export const DEFAULT_STUDIO_MODEL_CANVAS_WIDTH_PX = 768 as const;
export const DEFAULT_STUDIO_MODEL_CANVAS_HEIGHT_PX = 1024 as const;
export const DEFAULT_ACCESSORY_PX_PER_CM = 5.2 as const;
export const DEFAULT_ACCESSORY_DROP_SHADOW_CSS =
  'drop-shadow(0 10px 14px rgba(28,20,16,0.22))' as const;

const ACCESSORY_WIDTH_PCT_MIN = 8;
const ACCESSORY_WIDTH_PCT_MAX = 45;

const SHOULDER_ACCESSORY_KEYWORDS = [
  'tui deo vai',
  'tui deo cheo',
  'tui deo',
  'crossbody',
  'cross body',
  'shoulder bag',
  'shoulder',
  'messenger bag',
  'sling bag',
  'khan choang',
  'khan lua',
  'khan quang',
  'khan',
  'scarf',
  'shawl',
  'stole',
] as const;

const SCARF_ACCESSORY_KEYWORDS = [
  'khan choang',
  'khan lua',
  'khan quang',
  'khan',
  'scarf',
  'shawl',
  'stole',
] as const;

const WAIST_ACCESSORY_KEYWORDS = [
  'that lung',
  'day nit',
  'belt',
  'waist belt',
  'obi',
  'cummerbund',
] as const;

const FEET_ACCESSORY_KEYWORDS = [
  'giay',
  'guoc',
  'boot',
  'boots',
  'sandal',
  'sandals',
  'cao got',
  'giay cao got',
  'loafer',
  'loafers',
  'sneaker',
  'sneakers',
  'heel',
  'heels',
  'shoe',
  'shoes',
  'footwear',
  'dep',
  'mule',
  'mules',
  'pump',
  'pumps',
] as const;

const CLUTCH_OR_WALLET_KEYWORDS = [
  'vi cam tay',
  'clutch',
  'vi da',
  'vi tien',
  'vi',
  'wallet',
  'purse',
  'pochette',
  'mini bag',
] as const;

const HAND_GRIP_ACCESSORY_KEYWORDS = [
  'vi cam tay',
  'clutch',
  'tui xach tay',
  'tui xach',
  'tui cam tay',
  'handbag',
  'tote',
  'tote bag',
  'mini bag',
  'top handle',
  'satchel',
  'bucket bag',
  'pochette',
  'pouch',
  'vi da',
  'vi',
  'wallet',
  'purse',
  'tui',
  'bag',
] as const;

const HEAD_CAP_ACCESSORY_KEYWORDS = [
  'non nam',
  'non luoi trai',
  'non bucket',
  'non',
  'mu luoi trai',
  'mu bucket',
  'mu coi',
  'mu len',
  'mu',
  'baseball cap',
  'bucket hat',
  'beanie',
  'beret',
  'snapback',
  'hat',
  'cap',
  'headwear',
] as const;

const ANKLE_SOCKS_ACCESSORY_KEYWORDS = [
  'tat vo',
  'tat nam',
  'tat co cao',
  'tat co ngan',
  'tat luoi',
  'tat',
  'vo nam',
  'vo co cao',
  'vo co ngan',
  'vo',
  'socks',
  'sock',
  'crew socks',
  'ankle socks',
] as const;

const BACKPACK_ACCESSORY_KEYWORDS = [
  'balo',
  'ba lo',
  'backpack',
  'rucksack',
  'daypack',
] as const;

const DEFAULT_ANCHOR_COORDS_BY_ZONE: Readonly<
  Record<AccessoryAnchorZone, { xPct: number; yPct: number; rotationDeg: number }>
> = {
  [AccessoryAnchorZone.HEAD_CAP]: { xPct: 50, yPct: 5.8, rotationDeg: 0 },
  [AccessoryAnchorZone.HAND_GRIP]: { xPct: 68, yPct: 55, rotationDeg: -6 },
  [AccessoryAnchorZone.SHOULDER]: { xPct: 36, yPct: 26, rotationDeg: 4 },
  [AccessoryAnchorZone.BACKPACK]: { xPct: 62.5, yPct: 34.5, rotationDeg: -3 },
  [AccessoryAnchorZone.WAIST]: { xPct: 49.8, yPct: 39.7, rotationDeg: 0 },
  [AccessoryAnchorZone.ANKLE_SOCKS]: { xPct: 50, yPct: 86.2, rotationDeg: 0 },
  [AccessoryAnchorZone.FEET]: { xPct: 50, yPct: 92.4, rotationDeg: 0 },
} as const;

const WAIST_CANONICAL_WIDTH_PCT = 22.6 as const;

export interface BuildAccessoryOverlayStudioModelInput {
  id?: string;
  gender?: ModelGender;
  foregroundHandMaskUrl?: string | null;
  accessoryAnchors?: AccessoryAnchorsDto | null;
  poseKeypoints?: StudioModelPoseKeypoints | null;
  canvasWidthPx?: number | null;
  canvasHeightPx?: number | null;
  studioModelCanvasWidthPx?: number | null;
  studioModelCanvasHeightPx?: number | null;
}

export interface BuildAccessoryOverlayProductInput {
  productId: string;
  slot?: OutfitSlot | null;
  title?: string | null;
  garmentCategory?: string | null;
  categoryName?: string | null;
  categorySlug?: string | null;
  accessoryCutoutUrl?: string | null;
  flatAssetUrl?: string | null;
  imageUrl?: string | null;
  physicalWidthCm?: number | null;
  physicalHeightCm?: number | null;
  aspectRatio?: number | null;
  anchorZone?: AccessoryAnchorZone | null;
  zIndex?: number | null;
  hiddenByLongBottom?: boolean;
  hiddenByOuterwear?: boolean;
  statusNoteVi?: string | null;
}

export interface BuildAccessoryOverlayLayerInput {
  studioModel: BuildAccessoryOverlayStudioModelInput;
  accessoryProduct: BuildAccessoryOverlayProductInput;
  studioModelCanvasWidthPx?: number;
  studioModelCanvasHeightPx?: number;
}

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function roundTo2(value: number): number {
  return Math.round(value * 100) / 100;
}

function positiveFinite(value: number | null | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function nonEmptyTrimmed(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function getAccessoryNormalizedText(
  product: Pick<
    BuildAccessoryOverlayProductInput,
    'title' | 'garmentCategory' | 'categoryName' | 'categorySlug'
  >,
): string {
  return normalizeVietnameseText(
    [
      product.garmentCategory ?? '',
      product.categoryName ?? '',
      product.categorySlug ?? '',
      product.title ?? '',
    ]
      .filter(Boolean)
      .join(' '),
  );
}

/**
 * Classifies an accessory product into its anatomical anchor zone (`HAND_GRIP`, `SHOULDER`,
 * `WAIST`, `FEET`), supporting Vietnamese (accented/unaccented) and English names/categories.
 */
export function inferAccessoryAnchorZone(
  accessoryProduct: Pick<
    BuildAccessoryOverlayProductInput,
    'slot' | 'title' | 'garmentCategory' | 'categoryName' | 'categorySlug' | 'anchorZone'
  >,
): AccessoryAnchorZone {
  if (accessoryProduct.anchorZone) {
    return accessoryProduct.anchorZone;
  }
  if (accessoryProduct.slot === OutfitSlot.HEADWEAR) {
    return AccessoryAnchorZone.HEAD_CAP;
  }
  if (accessoryProduct.slot === OutfitSlot.SOCKS) {
    return AccessoryAnchorZone.ANKLE_SOCKS;
  }
  if (accessoryProduct.slot === OutfitSlot.FOOTWEAR) {
    return AccessoryAnchorZone.FEET;
  }

  const normalized = getAccessoryNormalizedText(accessoryProduct);
  if (!normalized) {
    return AccessoryAnchorZone.HAND_GRIP;
  }

  // 1. Headwear (caps, hats, beanies, berets)
  if (matchesAnyKeyword(normalized, HEAD_CAP_ACCESSORY_KEYWORDS)) {
    return AccessoryAnchorZone.HEAD_CAP;
  }

  // 2. Ankle socks / hosiery
  if (matchesAnyKeyword(normalized, ANKLE_SOCKS_ACCESSORY_KEYWORDS)) {
    return AccessoryAnchorZone.ANKLE_SOCKS;
  }

  // 3. Feet (shoes, boots, sandals, heels, loafers, sneakers)
  if (matchesAnyKeyword(normalized, FEET_ACCESSORY_KEYWORDS)) {
    return AccessoryAnchorZone.FEET;
  }

  // 4. Waist (belts, dây nịt, thắt lưng)
  if (matchesAnyKeyword(normalized, WAIST_ACCESSORY_KEYWORDS)) {
    return AccessoryAnchorZone.WAIST;
  }

  // 5. Backpack (balo, backpack)
  if (matchesAnyKeyword(normalized, BACKPACK_ACCESSORY_KEYWORDS)) {
    return AccessoryAnchorZone.BACKPACK;
  }

  // 6. Shoulder (shoulder bag, crossbody, túi đeo vai/chéo, khăn choàng/scarf)
  // Must precede generic "túi" / "bag" so "Túi đeo vai" / "Túi đeo chéo" never misroutes to HAND_GRIP.
  if (matchesAnyKeyword(normalized, SHOULDER_ACCESSORY_KEYWORDS)) {
    return AccessoryAnchorZone.SHOULDER;
  }

  // 7. Hand grip (clutch, ví cầm tay, túi xách tay, handbag, tote, mini bag)
  if (matchesAnyKeyword(normalized, HAND_GRIP_ACCESSORY_KEYWORDS)) {
    return AccessoryAnchorZone.HAND_GRIP;
  }

  return AccessoryAnchorZone.HAND_GRIP;
}

function resolveDefaultPhysicalWidthCm(
  anchorZone: AccessoryAnchorZone,
  normalizedText: string,
): number {
  if (anchorZone === AccessoryAnchorZone.HEAD_CAP) {
    return 21;
  }
  if (anchorZone === AccessoryAnchorZone.ANKLE_SOCKS) {
    return 30.8;
  }
  if (anchorZone === AccessoryAnchorZone.WAIST) {
    return 32;
  }
  if (anchorZone === AccessoryAnchorZone.FEET) {
    return 33.4;
  }
  if (anchorZone === AccessoryAnchorZone.BACKPACK) {
    return 31;
  }
  if (anchorZone === AccessoryAnchorZone.SHOULDER) {
    return matchesAnyKeyword(normalizedText, SCARF_ACCESSORY_KEYWORDS) ? 30 : 28;
  }
  // HAND_GRIP: distinguish compact clutch/wallet (24cm) from handbag/tote (28cm)
  if (matchesAnyKeyword(normalizedText, CLUTCH_OR_WALLET_KEYWORDS)) {
    return 24;
  }
  return 28;
}

function resolveDefaultAccessoryAspectRatio(
  anchorZone: AccessoryAnchorZone,
  normalizedText: string,
): number {
  if (anchorZone === AccessoryAnchorZone.HEAD_CAP) {
    return 0.68;
  }
  if (anchorZone === AccessoryAnchorZone.ANKLE_SOCKS) {
    return 0.52;
  }
  if (anchorZone === AccessoryAnchorZone.WAIST) {
    return 0.24;
  }
  if (anchorZone === AccessoryAnchorZone.FEET) {
    return 0.54;
  }
  if (anchorZone === AccessoryAnchorZone.BACKPACK) {
    return 1.18;
  }
  if (anchorZone === AccessoryAnchorZone.SHOULDER) {
    return matchesAnyKeyword(normalizedText, SCARF_ACCESSORY_KEYWORDS) ? 1.25 : 0.95;
  }
  if (matchesAnyKeyword(normalizedText, CLUTCH_OR_WALLET_KEYWORDS)) {
    return 0.62;
  }
  return 0.85;
}

function getAnchorPointForZone(
  anchors: AccessoryAnchorsDto | null | undefined,
  zone: AccessoryAnchorZone,
): AccessoryAnchorPoint | null | undefined {
  if (!anchors) return undefined;
  switch (zone) {
    case AccessoryAnchorZone.HEAD_CAP:
      return anchors.headCap;
    case AccessoryAnchorZone.HAND_GRIP:
      return anchors.handGrip;
    case AccessoryAnchorZone.SHOULDER:
      return anchors.shoulder;
    case AccessoryAnchorZone.BACKPACK:
      return anchors.backpack ?? anchors.shoulder;
    case AccessoryAnchorZone.WAIST:
      return anchors.waist;
    case AccessoryAnchorZone.ANKLE_SOCKS:
      return anchors.ankleSocks;
    case AccessoryAnchorZone.FEET:
      return anchors.feet;
  }
}

/**
 * Pure deterministic Tier-3 2D Pose-Anchored Accessory Composite builder with
 * real-world cm -> percentage scaling and foreground hand-occlusion mask wiring.
 */
export function buildAccessoryOverlayLayer(
  input: BuildAccessoryOverlayLayerInput,
): AccessoryOverlayLayerDto {
  const { studioModel, accessoryProduct } = input;
  const normalizedText = getAccessoryNormalizedText(accessoryProduct);
  const anchorZone = inferAccessoryAnchorZone(accessoryProduct);
  const defaultAnchor = DEFAULT_ANCHOR_COORDS_BY_ZONE[anchorZone];
  const anchorPoint = getAnchorPointForZone(studioModel.accessoryAnchors, anchorZone);

  const anchorXPct = roundTo2(
    clampNumber(anchorPoint?.xPct ?? defaultAnchor.xPct, 0, 100),
  );
  const anchorYPct = roundTo2(
    clampNumber(anchorPoint?.yPct ?? defaultAnchor.yPct, 0, 100),
  );
  const rotationDeg = roundTo2(
    clampNumber(anchorPoint?.rotationDeg ?? defaultAnchor.rotationDeg, -180, 180),
  );

  const physicalWidthCm =
    positiveFinite(accessoryProduct.physicalWidthCm) ??
    resolveDefaultPhysicalWidthCm(anchorZone, normalizedText);

  const pxPerCm =
    positiveFinite(anchorPoint?.pxPerCm) ??
    positiveFinite(studioModel.accessoryAnchors?.pxPerCm) ??
    DEFAULT_ACCESSORY_PX_PER_CM;

  const anchorScale = positiveFinite(anchorPoint?.scale) ?? 1;

  const canvasWidthPx =
    positiveFinite(input.studioModelCanvasWidthPx) ??
    positiveFinite(studioModel.studioModelCanvasWidthPx) ??
    positiveFinite(studioModel.canvasWidthPx) ??
    DEFAULT_STUDIO_MODEL_CANVAS_WIDTH_PX;

  const canvasHeightPx =
    positiveFinite(input.studioModelCanvasHeightPx) ??
    positiveFinite(studioModel.studioModelCanvasHeightPx) ??
    positiveFinite(studioModel.canvasHeightPx) ??
    Math.round(
      canvasWidthPx *
        (DEFAULT_STUDIO_MODEL_CANVAS_HEIGHT_PX / DEFAULT_STUDIO_MODEL_CANVAS_WIDTH_PX),
    );

  const rawWidthPx = physicalWidthCm * pxPerCm * anchorScale;
  const rawWidthPct =
    anchorZone === AccessoryAnchorZone.WAIST
      ? WAIST_CANONICAL_WIDTH_PCT * anchorScale
      : (rawWidthPx / canvasWidthPx) * 100;
  const renderedWidthPct = roundTo2(
    clampNumber(rawWidthPct, ACCESSORY_WIDTH_PCT_MIN, ACCESSORY_WIDTH_PCT_MAX),
  );

  const physicalHeightCm = positiveFinite(accessoryProduct.physicalHeightCm);
  const aspectRatio =
    positiveFinite(accessoryProduct.aspectRatio) ??
    (physicalHeightCm !== undefined
      ? physicalHeightCm / physicalWidthCm
      : resolveDefaultAccessoryAspectRatio(anchorZone, normalizedText));

  const renderedWidthPx = (renderedWidthPct / 100) * canvasWidthPx;
  const renderedHeightPx = renderedWidthPx * aspectRatio;
  const renderedHeightPct = roundTo2(
    clampNumber((renderedHeightPx / canvasHeightPx) * 100, 3, 55),
  );

  const foregroundHandMaskUrl = nonEmptyTrimmed(studioModel.foregroundHandMaskUrl);
  const handOcclusionEnabled =
    anchorZone === AccessoryAnchorZone.HAND_GRIP && Boolean(foregroundHandMaskUrl);

  const accessoryCutoutUrl =
    nonEmptyTrimmed(accessoryProduct.accessoryCutoutUrl) ??
    nonEmptyTrimmed(accessoryProduct.flatAssetUrl) ??
    nonEmptyTrimmed(accessoryProduct.imageUrl);

  return {
    productId: accessoryProduct.productId,
    ...(accessoryProduct.slot ? { slot: accessoryProduct.slot } : {}),
    accessoryCutoutUrl,
    anchorZone,
    anchorXPct,
    anchorYPct,
    renderedWidthPct,
    renderedHeightPct,
    rotationDeg,
    dropShadowCss: DEFAULT_ACCESSORY_DROP_SHADOW_CSS,
    foregroundHandMaskUrl,
    handOcclusionEnabled,
    physicalWidthCm,
    ...(typeof accessoryProduct.zIndex === 'number'
      ? { zIndex: Math.trunc(accessoryProduct.zIndex) }
      : {}),
    ...(accessoryProduct.hiddenByLongBottom !== undefined
      ? { hiddenByLongBottom: Boolean(accessoryProduct.hiddenByLongBottom) }
      : {}),
    ...(accessoryProduct.hiddenByOuterwear !== undefined
      ? { hiddenByOuterwear: Boolean(accessoryProduct.hiddenByOuterwear) }
      : {}),
    ...(accessoryProduct.statusNoteVi !== undefined
      ? { statusNoteVi: accessoryProduct.statusNoteVi }
      : {}),
  };
}

// ============================================================================
// Chặng 2.1 — Pure Function 6: deriveDefaultOutfitHotspots
// ============================================================================

export interface DeriveDefaultOutfitHotspotsProductMeta {
  productId: string;
  title?: string | null;
  slug?: string | null;
  categoryName?: string | null;
  categorySlug?: string | null;
  garmentCategory?: string | null;
  minPriceVnd?: number | null;
  salePriceVnd?: number | null;
  priceVnd?: number | null;
  inStock?: boolean;
  imageUrl?: string | null;
  flatAssetUrl?: string | null;
  accessoryCutoutUrl?: string | null;
  physicalWidthCm?: number | null;
  anchorZone?: AccessoryAnchorZone | null;
}

export interface DeriveDefaultOutfitHotspotsInput {
  studioModel: BuildAccessoryOverlayStudioModelInput;
  slots: OutfitSlotAssignmentDto | OutfitSlotsStateMap;
  resolvedProducts?: readonly DeriveDefaultOutfitHotspotsProductMeta[];
}

interface NormalizedPosePoint {
  xPct: number;
  yPct: number;
}

function parseRawPosePoint(
  raw: unknown,
  canvasWidthPx: number,
  canvasHeightPx: number,
): NormalizedPosePoint | null {
  let rawX: number | undefined;
  let rawY: number | undefined;

  if (Array.isArray(raw) && raw.length >= 2) {
    if (typeof raw[0] === 'number' && typeof raw[1] === 'number') {
      rawX = raw[0];
      rawY = raw[1];
    }
  } else if (raw && typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    if (typeof rec.xPct === 'number' && typeof rec.yPct === 'number') {
      rawX = rec.xPct;
      rawY = rec.yPct;
    } else if (typeof rec.x === 'number' && typeof rec.y === 'number') {
      rawX = rec.x;
      rawY = rec.y;
    }
  }

  if (
    rawX === undefined ||
    rawY === undefined ||
    !Number.isFinite(rawX) ||
    !Number.isFinite(rawY)
  ) {
    return null;
  }

  // Normalized 0..1 coordinates (MediaPipe / PoseNet standard)
  if (rawX >= 0 && rawX <= 1 && rawY >= 0 && rawY <= 1) {
    return {
      xPct: clampNumber(rawX * 100, 0, 100),
      yPct: clampNumber(rawY * 100, 0, 100),
    };
  }

  // Pixel coordinates (> 100) normalized against studio canvas dimensions
  if (rawX > 100 || rawY > 100) {
    return {
      xPct: clampNumber((rawX / canvasWidthPx) * 100, 0, 100),
      yPct: clampNumber((rawY / canvasHeightPx) * 100, 0, 100),
    };
  }

  // Already percentage coordinates (0..100)
  return {
    xPct: clampNumber(rawX, 0, 100),
    yPct: clampNumber(rawY, 0, 100),
  };
}

function lookupPoseKeypoint(
  poseKeypoints: StudioModelPoseKeypoints | null | undefined,
  names: readonly string[],
  mediaPipeIndex: number,
  cocoIndex: number,
  canvasWidthPx: number,
  canvasHeightPx: number,
): NormalizedPosePoint | null {
  if (!poseKeypoints) return null;

  const lowerNames = new Set(names.map((n) => n.toLowerCase()));

  if (Array.isArray(poseKeypoints)) {
    // Array of named keypoint objects: [{ name: 'left_shoulder', x, y }, ...]
    for (const entry of poseKeypoints) {
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const rec = entry as Record<string, unknown>;
        const name =
          typeof rec.name === 'string'
            ? rec.name.toLowerCase()
            : typeof rec.part === 'string'
              ? rec.part.toLowerCase()
              : null;
        if (name && lowerNames.has(name)) {
          const parsed = parseRawPosePoint(rec, canvasWidthPx, canvasHeightPx);
          if (parsed) return parsed;
        }
      }
    }

    // Indexed landmark array: MediaPipe 33 landmarks vs COCO 17 keypoints
    const idx = poseKeypoints.length >= 25 ? mediaPipeIndex : cocoIndex;
    if (idx >= 0 && idx < poseKeypoints.length) {
      return parseRawPosePoint(poseKeypoints[idx], canvasWidthPx, canvasHeightPx);
    }
    return null;
  }

  if (typeof poseKeypoints === 'object') {
    const map = poseKeypoints as Record<string, unknown>;
    for (const [key, value] of Object.entries(map)) {
      if (lowerNames.has(key.toLowerCase())) {
        const parsed = parseRawPosePoint(value, canvasWidthPx, canvasHeightPx);
        if (parsed) return parsed;
      }
    }
  }

  return null;
}

function extractSlotDescriptors(
  slots: OutfitSlotAssignmentDto | OutfitSlotsStateMap,
): Partial<
  Record<
    OutfitSlot,
    {
      productId: string;
      title?: string | null;
      garmentCategory?: string | null;
      slug?: string | null;
      priceVnd?: number | null;
      inStock?: boolean;
      imageUrl?: string | null;
    }
  >
> {
  const result: Partial<
    Record<
      OutfitSlot,
      {
        productId: string;
        title?: string | null;
        garmentCategory?: string | null;
        slug?: string | null;
        priceVnd?: number | null;
        inStock?: boolean;
        imageUrl?: string | null;
      }
    >
  > = {};

  const isAssignmentDto =
    'headwearProductId' in slots ||
    'topProductId' in slots ||
    'bottomProductId' in slots ||
    'onePieceProductId' in slots ||
    'outerwearProductId' in slots ||
    'socksProductId' in slots ||
    'footwearProductId' in slots ||
    'accessoryProductId' in slots ||
    'companionProductId' in slots ||
    'items' in slots;

  if (isAssignmentDto) {
    const dto = slots as OutfitSlotAssignmentDto;
    const itemBySlot = new Map<OutfitSlot, OutfitSlotItemRef>();
    for (const item of dto.items ?? []) {
      itemBySlot.set(item.slot, item);
    }

    const idBySlot: Record<OutfitSlot, string | null | undefined> = {
      [OutfitSlot.HEADWEAR]:
        dto.headwearProductId ?? itemBySlot.get(OutfitSlot.HEADWEAR)?.productId,
      [OutfitSlot.TOP]: dto.topProductId ?? itemBySlot.get(OutfitSlot.TOP)?.productId,
      [OutfitSlot.BOTTOM]:
        dto.bottomProductId ?? itemBySlot.get(OutfitSlot.BOTTOM)?.productId,
      [OutfitSlot.ONE_PIECE]:
        dto.onePieceProductId ?? itemBySlot.get(OutfitSlot.ONE_PIECE)?.productId,
      [OutfitSlot.OUTERWEAR]:
        dto.outerwearProductId ?? itemBySlot.get(OutfitSlot.OUTERWEAR)?.productId,
      [OutfitSlot.SOCKS]:
        dto.socksProductId ?? itemBySlot.get(OutfitSlot.SOCKS)?.productId,
      [OutfitSlot.FOOTWEAR]:
        dto.footwearProductId ?? itemBySlot.get(OutfitSlot.FOOTWEAR)?.productId,
      [OutfitSlot.ACCESSORY]:
        dto.accessoryProductId ?? itemBySlot.get(OutfitSlot.ACCESSORY)?.productId,
      [OutfitSlot.COMPANION]:
        dto.companionProductId ?? itemBySlot.get(OutfitSlot.COMPANION)?.productId,
    };

    for (const slot of ALL_OUTFIT_SLOTS) {
      const productId = nonEmptyTrimmed(idBySlot[slot]);
      if (!productId) continue;
      const item = itemBySlot.get(slot);
      result[slot] = {
        productId,
        title: item?.title ?? null,
        garmentCategory: item?.garmentCategory ?? null,
        slug: item?.slug ?? null,
        priceVnd: item?.priceVnd ?? null,
        inStock: item?.inStock,
        imageUrl: item?.imageUrl ?? null,
      };
    }
    return result;
  }

  const map = slots as OutfitSlotsStateMap;
  for (const slot of ALL_OUTFIT_SLOTS) {
    const entry = map[slot];
    const productId = nonEmptyTrimmed(entry?.productId);
    if (!productId || !entry) continue;
    result[slot] = {
      productId,
      title: entry.title ?? null,
      garmentCategory: entry.garmentCategory ?? null,
    };
  }
  return result;
}

const HOTSPOT_SLOT_ORDER: readonly OutfitSlot[] = [
  OutfitSlot.HEADWEAR,
  OutfitSlot.OUTERWEAR,
  OutfitSlot.ONE_PIECE,
  OutfitSlot.TOP,
  OutfitSlot.BOTTOM,
  OutfitSlot.SOCKS,
  OutfitSlot.FOOTWEAR,
  OutfitSlot.ACCESSORY,
] as const;

/**
 * Pure deterministic hotspot generator using `studioModel.poseKeypoints` (supporting both
 * 0..100% and 0..1 normalized coordinates), `studioModel.accessoryAnchors`, and anatomical
 * fallbacks for every populated outfit slot.
 */
export function deriveDefaultOutfitHotspots(
  input: DeriveDefaultOutfitHotspotsInput,
): OutfitHotspotPinDto[] {
  const { studioModel, slots, resolvedProducts } = input;
  const descriptors = extractSlotDescriptors(slots);

  const productById = new Map<string, DeriveDefaultOutfitHotspotsProductMeta>();
  for (const product of resolvedProducts ?? []) {
    productById.set(product.productId, product);
  }

  const canvasWidthPx =
    positiveFinite(studioModel.studioModelCanvasWidthPx) ??
    positiveFinite(studioModel.canvasWidthPx) ??
    DEFAULT_STUDIO_MODEL_CANVAS_WIDTH_PX;
  const canvasHeightPx =
    positiveFinite(studioModel.studioModelCanvasHeightPx) ??
    positiveFinite(studioModel.canvasHeightPx) ??
    DEFAULT_STUDIO_MODEL_CANVAS_HEIGHT_PX;

  const leftShoulder = lookupPoseKeypoint(
    studioModel.poseKeypoints,
    ['left_shoulder', 'leftShoulder', 'shoulder_left', 'shoulderLeft'],
    11,
    5,
    canvasWidthPx,
    canvasHeightPx,
  );
  const rightShoulder = lookupPoseKeypoint(
    studioModel.poseKeypoints,
    ['right_shoulder', 'rightShoulder', 'shoulder_right', 'shoulderRight'],
    12,
    6,
    canvasWidthPx,
    canvasHeightPx,
  );
  const leftHip = lookupPoseKeypoint(
    studioModel.poseKeypoints,
    ['left_hip', 'leftHip', 'hip_left', 'hipLeft'],
    23,
    11,
    canvasWidthPx,
    canvasHeightPx,
  );
  const rightHip = lookupPoseKeypoint(
    studioModel.poseKeypoints,
    ['right_hip', 'rightHip', 'hip_right', 'hipRight'],
    24,
    12,
    canvasWidthPx,
    canvasHeightPx,
  );
  const leftKnee = lookupPoseKeypoint(
    studioModel.poseKeypoints,
    ['left_knee', 'leftKnee', 'knee_left', 'kneeLeft'],
    25,
    13,
    canvasWidthPx,
    canvasHeightPx,
  );
  const rightKnee = lookupPoseKeypoint(
    studioModel.poseKeypoints,
    ['right_knee', 'rightKnee', 'knee_right', 'kneeRight'],
    26,
    14,
    canvasWidthPx,
    canvasHeightPx,
  );
  const chestPoint = lookupPoseKeypoint(
    studioModel.poseKeypoints,
    ['chest', 'torso', 'upper_chest', 'upperChest'],
    -1,
    -1,
    canvasWidthPx,
    canvasHeightPx,
  );
  const waistPoint = lookupPoseKeypoint(
    studioModel.poseKeypoints,
    ['waist', 'mid_hip', 'midHip', 'pelvis'],
    -1,
    -1,
    canvasWidthPx,
    canvasHeightPx,
  );

  const shoulderMidX =
    leftShoulder && rightShoulder
      ? (leftShoulder.xPct + rightShoulder.xPct) / 2
      : (chestPoint?.xPct ?? null);
  const shoulderMidY =
    leftShoulder && rightShoulder
      ? (leftShoulder.yPct + rightShoulder.yPct) / 2
      : null;
  const shoulderSpan =
    leftShoulder && rightShoulder
      ? Math.abs(rightShoulder.xPct - leftShoulder.xPct)
      : null;

  const hipMidX =
    leftHip && rightHip
      ? (leftHip.xPct + rightHip.xPct) / 2
      : (waistPoint?.xPct ?? null);
  const hipMidY =
    leftHip && rightHip
      ? (leftHip.yPct + rightHip.yPct) / 2
      : (waistPoint?.yPct ?? null);

  const kneeMidY =
    leftKnee && rightKnee
      ? (leftKnee.yPct + rightKnee.yPct) / 2
      : (leftKnee?.yPct ?? rightKnee?.yPct ?? null);

  const torsoHeight =
    shoulderMidY !== null && hipMidY !== null && hipMidY > shoulderMidY
      ? hipMidY - shoulderMidY
      : 26;

  const pins: OutfitHotspotPinDto[] = [];

  for (const slot of HOTSPOT_SLOT_ORDER) {
    const desc = descriptors[slot];
    if (!desc) continue;

    const meta = productById.get(desc.productId);
    let pinXPct: number;
    let pinYPct: number;

    switch (slot) {
      case OutfitSlot.OUTERWEAR: {
        // Lapel / chest left (~36-42%, 27-31%)
        const rawX =
          shoulderMidX !== null
            ? shoulderMidX - Math.max((shoulderSpan ?? 22) * 0.44, 8)
            : 39;
        const rawY =
          shoulderMidY !== null ? shoulderMidY + torsoHeight * 0.27 : 29;
        pinXPct = roundTo2(clampNumber(rawX, 5, 95));
        pinYPct = roundTo2(clampNumber(rawY, 5, 95));
        break;
      }
      case OutfitSlot.TOP: {
        // Upper torso (~50%, 34-42%)
        const rawX = chestPoint?.xPct ?? shoulderMidX ?? 50;
        const rawY =
          chestPoint?.yPct ??
          (shoulderMidY !== null ? shoulderMidY + torsoHeight * 0.48 : 35);
        pinXPct = roundTo2(clampNumber(rawX, 5, 95));
        pinYPct = roundTo2(clampNumber(rawY, 5, 95));
        break;
      }
      case OutfitSlot.ONE_PIECE: {
        // Mid-torso / waist (~50%, 34-42%)
        const rawX =
          shoulderMidX !== null && hipMidX !== null
            ? (shoulderMidX + hipMidX) / 2
            : (waistPoint?.xPct ?? shoulderMidX ?? hipMidX ?? 50);
        const rawY =
          shoulderMidY !== null && hipMidY !== null
            ? shoulderMidY + torsoHeight * 0.72
            : (waistPoint?.yPct ?? 40);
        pinXPct = roundTo2(clampNumber(rawX, 5, 95));
        pinYPct = roundTo2(clampNumber(rawY, 5, 95));
        break;
      }
      case OutfitSlot.BOTTOM: {
        // Thigh / trouser leg (~52%, 62-66%)
        const rawX = hipMidX !== null ? hipMidX + 2 : 52;
        const rawY =
          hipMidY !== null && kneeMidY !== null && kneeMidY > hipMidY
            ? hipMidY + (kneeMidY - hipMidY) * 0.62
            : hipMidY !== null
              ? hipMidY + 16
              : 64;
        pinXPct = roundTo2(clampNumber(rawX, 5, 95));
        pinYPct = roundTo2(clampNumber(rawY, 5, 95));
        break;
      }
      case OutfitSlot.HEADWEAR:
      case OutfitSlot.SOCKS:
      case OutfitSlot.FOOTWEAR:
      case OutfitSlot.ACCESSORY: {
        // Exact match with Tier-3 stage overlay anchor coordinates
        const forcedZone =
          slot === OutfitSlot.HEADWEAR
            ? AccessoryAnchorZone.HEAD_CAP
            : slot === OutfitSlot.SOCKS
              ? AccessoryAnchorZone.ANKLE_SOCKS
              : slot === OutfitSlot.FOOTWEAR
                ? AccessoryAnchorZone.FEET
                : (meta?.anchorZone ?? null);
        const overlay = buildAccessoryOverlayLayer({
          studioModel,
          accessoryProduct: {
            productId: desc.productId,
            slot,
            title: desc.title ?? meta?.title ?? null,
            garmentCategory: desc.garmentCategory ?? meta?.garmentCategory ?? null,
            categoryName: meta?.categoryName ?? null,
            categorySlug: meta?.categorySlug ?? null,
            accessoryCutoutUrl: meta?.accessoryCutoutUrl ?? null,
            flatAssetUrl: meta?.flatAssetUrl ?? null,
            imageUrl: desc.imageUrl ?? meta?.imageUrl ?? null,
            physicalWidthCm: meta?.physicalWidthCm ?? null,
            anchorZone: forcedZone,
          },
        });
        pinXPct = overlay.anchorXPct;
        pinYPct = overlay.anchorYPct;
        break;
      }
      case OutfitSlot.COMPANION:
        continue;
    }

    const labelVi =
      nonEmptyTrimmed(desc.title) ??
      nonEmptyTrimmed(meta?.title) ??
      OUTFIT_SLOT_LABELS_VI[slot];

    const resolvedPrice =
      desc.priceVnd ?? meta?.salePriceVnd ?? meta?.priceVnd ?? meta?.minPriceVnd ?? null;

    pins.push({
      slot,
      productId: desc.productId,
      pinXPct,
      pinYPct,
      labelVi,
      slug: desc.slug ?? meta?.slug ?? null,
      priceVnd:
        typeof resolvedPrice === 'number' && Number.isFinite(resolvedPrice)
          ? Math.max(0, Math.round(resolvedPrice))
          : null,
      inStock: desc.inStock ?? meta?.inStock,
    });
  }

  return pins;
}

// ============================================================================
// Chặng 2.1 — Pure Function 7: validateModelComboForGpuRender (Pre-GPU Guard)
// ============================================================================

export const GpuRenderValidationErrorCode = {
  ACCESSORY_NOT_ALLOWED_ON_GPU: 'ACCESSORY_NOT_ALLOWED_ON_GPU',
  CONFLICTING_ONE_PIECE_AND_SEPARATES: 'CONFLICTING_ONE_PIECE_AND_SEPARATES',
  EMPTY_MAIN_GARMENTS: 'EMPTY_MAIN_GARMENTS',
  MODEL_GARMENT_GENDER_MISMATCH: 'MODEL_GARMENT_GENDER_MISMATCH',
} as const;
export type GpuRenderValidationErrorCode =
  (typeof GpuRenderValidationErrorCode)[keyof typeof GpuRenderValidationErrorCode];
export const GpuRenderValidationErrorCodeSchema = z.enum([
  GpuRenderValidationErrorCode.ACCESSORY_NOT_ALLOWED_ON_GPU,
  GpuRenderValidationErrorCode.CONFLICTING_ONE_PIECE_AND_SEPARATES,
  GpuRenderValidationErrorCode.EMPTY_MAIN_GARMENTS,
  GpuRenderValidationErrorCode.MODEL_GARMENT_GENDER_MISMATCH,
]);

export const NON_GPU_OVERLAY_OR_COMPANION_SLOTS: ReadonlySet<OutfitSlot> = new Set<OutfitSlot>([
  OutfitSlot.HEADWEAR,
  OutfitSlot.SOCKS,
  OutfitSlot.FOOTWEAR,
  OutfitSlot.ACCESSORY,
  OutfitSlot.COMPANION,
]);

export type MainGarmentOutfitSlot = Exclude<
  OutfitSlot,
  | typeof OutfitSlot.HEADWEAR
  | typeof OutfitSlot.SOCKS
  | typeof OutfitSlot.FOOTWEAR
  | typeof OutfitSlot.ACCESSORY
  | typeof OutfitSlot.COMPANION
>;

export interface GpuRenderSlotWithMeta {
  slot: OutfitSlot;
  productId: string;
  genderAffinity: GenderAffinity;
  title?: string | null;
  garmentCategory?: string | null;
}

export interface MainGarmentSlotWithMeta extends GpuRenderSlotWithMeta {
  slot: MainGarmentOutfitSlot;
}

export interface ValidateModelComboForGpuRenderInput {
  studioModelGender: ModelGender;
  slotsWithMeta: readonly GpuRenderSlotWithMeta[];
}

export type ValidateModelComboForGpuRenderResult =
  | {
      valid: true;
      mainGarmentSlots: MainGarmentSlotWithMeta[];
    }
  | {
      valid: false;
      code: GpuRenderValidationErrorCode;
      messageVi: string;
      offendingSlot?: OutfitSlot;
      offendingProductId?: string;
    };

const FEMININE_ONLY_GPU_GUARD_KEYWORDS = [
  'dam',
  'chan vay',
  'vay lien',
  'vay dam',
  'vay',
  'ao hai day',
  'ao 2 day',
  'camisole',
  'dress',
  'gown',
  'skirt',
  'miniskirt',
  'midi skirt',
  'maxi skirt',
  'skort',
  'sundress',
  'slip dress',
  'maxi dress',
  'midi dress',
  'mini dress',
] as const;

const MALE_ALLOWED_ONE_PIECE_KEYWORDS = ['ao dai nam'] as const;

function isFeminineGarmentBlockedOnMaleModel(item: GpuRenderSlotWithMeta): boolean {
  if (item.genderAffinity === GenderAffinity.FEMALE) {
    return true;
  }

  const normalized = normalizeVietnameseText(
    [item.garmentCategory ?? '', item.title ?? ''].filter(Boolean).join(' '),
  );

  // Strip neutral tailoring phrases ("dress shirt", "dress pants", "dress trousers")
  // so they never false-positive against "dress".
  const sanitizedForFeminineCheck = normalized
    .replace(/(?:^|\s)dress (?:shirts?|pants?|trousers?|shoes?)(?:\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (
    sanitizedForFeminineCheck &&
    matchesAnyKeyword(sanitizedForFeminineCheck, FEMININE_ONLY_GPU_GUARD_KEYWORDS)
  ) {
    return true;
  }

  if (item.slot === OutfitSlot.ONE_PIECE) {
    if (
      item.genderAffinity === GenderAffinity.MALE ||
      matchesAnyKeyword(normalized, MALE_ALLOWED_ONE_PIECE_KEYWORDS)
    ) {
      return false;
    }
    return true;
  }

  return false;
}

/**
 * Strict pre-GPU safety gate before enqueueing any Tier-2 on-demand or Tier-1 admin pre-bake
 * VTON render job. Prevents accessories from entering GPU synthesis, prevents ONE_PIECE + TOP/BOTTOM
 * conflicts, rejects empty payloads, and hard-blocks any gender mismatch between studio model and garments.
 */
export function validateModelComboForGpuRender(
  input: ValidateModelComboForGpuRenderInput,
): ValidateModelComboForGpuRenderResult {
  const { studioModelGender, slotsWithMeta } = input;

  // 1. Hard-block HEADWEAR, SOCKS, FOOTWEAR, ACCESSORY & COMPANION on GPU pipeline (rendered via Tier-3 Stage Overlay / Companion Tray)
  const accessoryEntry = slotsWithMeta.find((entry) =>
    NON_GPU_OVERLAY_OR_COMPANION_SLOTS.has(entry.slot),
  );
  if (accessoryEntry) {
    return {
      valid: false,
      code: GpuRenderValidationErrorCode.ACCESSORY_NOT_ALLOWED_ON_GPU,
      messageVi:
        'Nón, Tất, Giày dép, Phụ kiện hoặc Đồ mang kèm không được phép đẩy sang GPU VTON; hãy kết xuất qua tầng Stage Overlay RGBA.',
      offendingSlot: accessoryEntry.slot,
      offendingProductId: accessoryEntry.productId,
    };
  }

  const mainEntries = slotsWithMeta.filter(
    (entry): entry is MainGarmentSlotWithMeta =>
      !NON_GPU_OVERLAY_OR_COMPANION_SLOTS.has(entry.slot) &&
      Boolean(entry.productId?.trim()),
  );

  // 2. Reject empty main garments
  if (mainEntries.length === 0) {
    return {
      valid: false,
      code: GpuRenderValidationErrorCode.EMPTY_MAIN_GARMENTS,
      messageVi:
        'Cần ít nhất một trang phục chính (TOP, BOTTOM, ONE_PIECE hoặc OUTERWEAR) trước khi gửi lên GPU.',
    };
  }

  // 3. Reject conflicting ONE_PIECE with TOP or BOTTOM
  const onePieceEntry = mainEntries.find(
    (entry) => entry.slot === OutfitSlot.ONE_PIECE,
  );
  const conflictingSeparate = mainEntries.find(
    (entry) => entry.slot === OutfitSlot.TOP || entry.slot === OutfitSlot.BOTTOM,
  );
  if (onePieceEntry && conflictingSeparate) {
    return {
      valid: false,
      code: GpuRenderValidationErrorCode.CONFLICTING_ONE_PIECE_AND_SEPARATES,
      messageVi:
        'Không thể kết xuất đồng thời Nguyên bộ (ONE_PIECE) cùng Áo (TOP) hoặc Quần (BOTTOM) trên GPU.',
      offendingSlot: conflictingSeparate.slot,
      offendingProductId: conflictingSeparate.productId,
    };
  }

  // 4. Hard-block gender mismatch (UNISEX allowed on both FEMALE & MALE unless feminine-only garment on MALE)
  for (const entry of mainEntries) {
    if (studioModelGender === ModelGender.MALE) {
      if (isFeminineGarmentBlockedOnMaleModel(entry)) {
        const label =
          nonEmptyTrimmed(entry.title) ??
          nonEmptyTrimmed(entry.garmentCategory) ??
          OUTFIT_SLOT_LABELS_VI[entry.slot];
        return {
          valid: false,
          code: GpuRenderValidationErrorCode.MODEL_GARMENT_GENDER_MISMATCH,
          messageVi: `Chặn kết xuất GPU: ${label} không phù hợp với Người mẫu Nam (MODEL_GARMENT_GENDER_MISMATCH).`,
          offendingSlot: entry.slot,
          offendingProductId: entry.productId,
        };
      }
    } else if (studioModelGender === ModelGender.FEMALE) {
      if (entry.genderAffinity === GenderAffinity.MALE) {
        const label =
          nonEmptyTrimmed(entry.title) ??
          nonEmptyTrimmed(entry.garmentCategory) ??
          OUTFIT_SLOT_LABELS_VI[entry.slot];
        return {
          valid: false,
          code: GpuRenderValidationErrorCode.MODEL_GARMENT_GENDER_MISMATCH,
          messageVi: `Chặn kết xuất GPU: ${label} thuộc dòng Nam, không phù hợp với Người mẫu Nữ (MODEL_GARMENT_GENDER_MISMATCH).`,
          offendingSlot: entry.slot,
          offendingProductId: entry.productId,
        };
      }
    }
  }

  return {
    valid: true,
    mainGarmentSlots: mainEntries.map((entry) => ({ ...entry })),
  };
}
