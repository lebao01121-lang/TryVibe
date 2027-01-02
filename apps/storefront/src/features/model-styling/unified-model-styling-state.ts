import {
  GenderAffinity,
  GenderSwitchMode,
  ModelComboRenderStatus,
  ModelGender,
  NON_GPU_OVERLAY_OR_COMPANION_SLOTS,
  OUTFIT_OCCASION_LABELS_VI,
  OUTFIT_SLOT_LABELS_VI,
  OutfitOccasion,
  OutfitSlot,
  STAGE_OVERLAY_Z_INDEX,
  TryOnGarmentCategory,
  TryOnMode,
  ModelRenderTier,
  buildAccessoryOverlayLayer,
  foldVietnamese,
  isShortBottomGarment,
  mapGarmentToOutfitSlot,
  type AddOutfitBundleResponseDto,
  type CustomerSavedOutfitDto,
  type ModelComboRenderQualityMode,
  type AccessoryOverlayLayerDto,
  type ModelOutfitComboDto,
  type OutfitHotspotPinDto,
  type OutfitSlotAssignmentDto,
  type OutfitSlotItemRef,
  type OutfitUndoSnapshotDto,
  type StudioModelDto,
  type WardrobeCandidateDto,
  type WardrobeCandidateSkuDto,
} from '@atelier/contracts';
import {
  getCurrentReturnPath,
  type ModelStylingSnapshot,
  type ModelStylingSnapshotSlot,
} from '@/lib/auth-gate';
import { CANONICAL_MALE_AVATAR_GLB_URL } from '@/lib/media-url';
import {
  saveActiveStudioOutfitSnapshot,
  type ActiveStudioOutfitSlotEntry,
  type OpenTryOnOptions,
  type TryOnGarmentRef,
} from '@/lib/storefront-actions';
import {
  normalizeStorefrontModel3dGlbUrl,
  type StorefrontAddOutfitBundleItemInput,
  type StorefrontBrandOptionDto,
  type StorefrontModelStylingOccasionSummaryDto,
  type StorefrontWardrobeCandidatesQuery,
  type StorefrontWardrobeCandidatesResponseDto,
  type StorefrontLookbookPresetDto,
  type StorefrontWardrobeCandidateDto,
  type StorefrontWardrobeCandidateSkuDto,
} from './storefront-model-styling-api';

// ============================================================================
// Core Unified Model Styling State Types
// ============================================================================

export type UnifiedRenderState =
  | 'IDLE'
  | 'TIER1_READY'
  | 'TIER2_QUEUED'
  | 'TIER2_RENDERING'
  | 'TIER2_FAILED';

export type ModelStageSide = 'FRONT' | 'BACK';

export type GenderSwitchControlValue = 'AUTO' | 'FEMALE' | 'MALE';

export interface UnifiedSlotCardState {
  slot: OutfitSlot;
  productId: string;
  slug: string;
  title: string;
  brandName?: string | null;
  brandSlug?: string | null;
  subCategory?: string | null;
  imageUrl: string | null;
  defaultImageUrl?: string | null;
  flatAssetUrl?: string | null;
  backImageUrl: string | null;
  fabricCloseupUrl: string | null;
  fabricCompositionVi: string | null;
  accessoryCutoutUrl: string | null;
  model3dUrl: string | null;
  physicalWidthCm: number | null;
  isCompanionOnly?: boolean;
  renderedColorName?: string | null;
  genderAffinity: GenderAffinity;
  basePriceVnd: number;
  salePriceVnd: number | null;
  effectivePriceVnd: number;
  flashSaleActive?: boolean;
  flashSalePriceVnd?: number | null;
  flashSaleItemId?: string | null;
  flashQuotaRemaining?: number | null;
  selectedSkuId: string | null;
  selectedSizeCode: string | null;
  selectedColorName: string | null;
  availableQty: number;
  inStock: boolean;
  checkedForCart: boolean;
  skus: StorefrontWardrobeCandidateSkuDto[];
}

export type UnifiedSlotsMap = Partial<Record<OutfitSlot, UnifiedSlotCardState>>;

export interface GenderSwitchBannerState {
  switchNoticeVi: string;
  targetGender: ModelGender;
  undoSnapshot: OutfitUndoSnapshotDto | null;
}

export type PendingGenderConfirmTargetProduct =
  | StorefrontWardrobeCandidateDto
  | WardrobeCandidateDto
  | {
      id: string;
      title: string;
      outfitSlot?: OutfitSlot;
      genderAffinity?: GenderAffinity;
    };

export interface PendingGenderConfirmState {
  suggestedGender: ModelGender;
  confirmMessageVi: string;
  targetSlot: OutfitSlot;
  targetProduct: PendingGenderConfirmTargetProduct;
}

export interface AnchorProductMeta {
  id?: string;
  productId?: string;
  title?: string;
  slug?: string;
  outfitSlot?: OutfitSlot;
  genderAffinity?: GenderAffinity;
  categoryName?: string;
  categorySlug?: string;
}

export interface ResolveInitialBootstrapSelectionInput {
  studioModels: readonly StudioModelDto[];
  presets: readonly StorefrontLookbookPresetDto[];
  initialPresetId?: string | null;
  anchorProductId?: string | null;
  anchorProductMeta?: AnchorProductMeta | null;
}

export interface InitialBootstrapSelectionResult {
  selectedPreset: StorefrontLookbookPresetDto | null;
  selectedStudioModel: StudioModelDto | null;
  needsAnchorResolve: boolean;
  anchorSlot: OutfitSlot | null;
}

export interface CheckedBundleSummary {
  checkedCount: number;
  totalVnd: number;
  inStockCount: number;
  outOfStockSlots: OutfitSlot[];
  bundleItems: StorefrontAddOutfitBundleItemInput[];
}

export interface UnifiedVirtualTryOnGarmentItem extends TryOnGarmentRef {
  slot: OutfitSlot;
  title: string;
  sizeCode: string | null;
  colorName: string | null;
  inStock: boolean;
  effectivePriceVnd: number;
}

export interface OutfitTryOnWearableItem {
  productId: string;
  slug: string;
  title: string;
  outfitSlot: 'ONE_PIECE' | 'TOP' | 'BOTTOM' | 'OUTERWEAR';
  skuId: string | null;
  sizeCode: string | null;
  colorName: string | null;
  garmentImageUrl: string;
  priceVnd: number;
  availableQty: number;
}

export interface OutfitTryOnAccessoryItem {
  slot?: OutfitSlot;
  productId: string;
  slug: string;
  title: string;
  skuId: string | null;
  sizeCode: string | null;
  colorName: string | null;
  imageUrl: string | null;
  priceVnd: number;
  availableQty: number;
  checkedForCart: boolean;
}

export interface OutfitTryOnPayload {
  wearableGarments: OutfitTryOnWearableItem[];
  companionAccessories: OutfitTryOnAccessoryItem[];
  studioModelId: string | null;
  studioModelGender: 'FEMALE' | 'MALE';
  sourcePresetId: string | null;
  comboHash: string | null;
}

export interface BuildOutfitTryOnPayloadContext {
  studioModelId?: string | null;
  studioModelGender?: ModelGender | 'FEMALE' | 'MALE' | null;
  sourcePresetId?: string | null;
  comboHash?: string | null;
}

export type OpenTryOnOptionsWithOutfit = OpenTryOnOptions & {
  outfitTryOnPayload?: OutfitTryOnPayload;
};

export interface ModelStylingSnapshotSlotOverride {
  productId: string;
  skuId: string | null;
  sizeCode: string | null;
  colorName: string | null;
  checkedForCart: boolean;
}

export interface FabricInspectorItem {
  slot: OutfitSlot;
  slotLabelVi: string;
  productId: string;
  slug: string;
  title: string;
  imageUrl: string | null;
  fabricCloseupUrl: string | null;
  fabricCompositionVi: string | null;
  selectedColorName: string | null;
}

export interface StyleAndFitMetricItem {
  labelVi: string;
  pct: number;
  detailVi: string;
}

export interface StyleAndFitMetricsInput {
  slotCards: readonly UnifiedSlotCardState[];
  activeStudioModel: StudioModelDto | null;
  activePreset: StorefrontLookbookPresetDto | null;
  selectedOccasion: OutfitOccasion | 'ALL';
}

export interface StyleAndFitMetricsResult {
  fitReadiness: StyleAndFitMetricItem;
  styleHarmony: StyleAndFitMetricItem;
  proportionBalance: StyleAndFitMetricItem;
}

export type ModelStylingAuthGateAction =
  | 'BROWSE_PRESET'
  | 'TOGGLE_HOTSPOT'
  | 'FLIP_SIDE'
  | 'OPEN_FABRIC_LOUPE'
  | 'APPLY_TIER1_OR_TIER3_SWAP'
  | 'TRIGGER_TIER2_RENDER'
  | 'SAVE_OUTFIT'
  | 'ADD_BUNDLE_TO_CART'
  | 'OPEN_PERSONAL_VTON';

export interface EvaluateAuthGatePolicyInput {
  action: ModelStylingAuthGateAction;
  isAuthenticated: boolean;
  cacheHit?: boolean;
}

export interface EvaluateAuthGatePolicyResult {
  requiresAuth: boolean;
  reasonVi?: string;
}

// ============================================================================
// Constants
// ============================================================================

export const UNIFIED_SLOT_DISPLAY_ORDER: readonly OutfitSlot[] = [
  OutfitSlot.ONE_PIECE,
  OutfitSlot.HEADWEAR,
  OutfitSlot.TOP,
  OutfitSlot.BOTTOM,
  OutfitSlot.OUTERWEAR,
  OutfitSlot.SOCKS,
  OutfitSlot.FOOTWEAR,
  OutfitSlot.ACCESSORY,
  OutfitSlot.COMPANION,
] as const;

export const TIER2_AUTH_GATE_REASON_VI =
  'Đăng nhập thành viên TryVibe để AI kết xuất bộ phối riêng theo gu của bạn trên người mẫu';

export const SAVE_OUTFIT_AUTH_GATE_REASON_VI =
  'Đăng nhập thành viên TryVibe để lưu bộ phối đồ yêu thích vào tủ đồ cá nhân';

export const ADD_BUNDLE_AUTH_GATE_REASON_VI =
  'Đăng nhập thành viên TryVibe để thêm trọn bộ phối vào giỏ hàng cá nhân';

export const PERSONAL_VTON_AUTH_GATE_REASON_VI =
  'Đăng nhập thành viên TryVibe để mở Phòng Thử Đồ AI trên chính vóc dáng của bạn';

// ============================================================================
// Internal Helpers
// ============================================================================

function toNonEmptyString(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function toSafeNonNegInt(value: number | null | undefined, fallback = 0): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return fallback;
  }
  return Math.round(value);
}

function pickDefaultStudioModelForGender(
  studioModels: readonly StudioModelDto[],
  gender: ModelGender,
): StudioModelDto | null {
  const activeMatching = studioModels
    .filter((m) => m.gender === gender && m.isActive)
    .sort((a, b) => {
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      return a.sortOrder - b.sortOrder;
    });
  if (activeMatching[0]) return activeMatching[0];

  const anyMatching = studioModels.find((m) => m.gender === gender);
  if (anyMatching) return anyMatching;

  const defaultActive = studioModels.find((m) => m.isDefault && m.isActive);
  return defaultActive ?? studioModels[0] ?? null;
}

function resolvePresetGender(
  preset: StorefrontLookbookPresetDto,
  studioModels: readonly StudioModelDto[],
): ModelGender {
  if (preset.modelGender) return preset.modelGender;
  if (preset.studioModel?.gender) return preset.studioModel.gender;
  const matchedModel = studioModels.find((m) => m.id === preset.studioModelId);
  if (matchedModel?.gender) return matchedModel.gender;
  return ModelGender.MALE;
}

function findProductSlotInPreset(
  preset: StorefrontLookbookPresetDto,
  productId: string,
): OutfitSlot | null {
  const target = productId.trim();
  if (!target) return null;

  if (preset.slots.headwearProductId === target) return OutfitSlot.HEADWEAR;
  if (preset.slots.topProductId === target) return OutfitSlot.TOP;
  if (preset.slots.bottomProductId === target) return OutfitSlot.BOTTOM;
  if (preset.slots.onePieceProductId === target) return OutfitSlot.ONE_PIECE;
  if (preset.slots.outerwearProductId === target) return OutfitSlot.OUTERWEAR;
  if (preset.slots.socksProductId === target) return OutfitSlot.SOCKS;
  if (preset.slots.footwearProductId === target) return OutfitSlot.FOOTWEAR;
  if (preset.slots.accessoryProductId === target) return OutfitSlot.ACCESSORY;
  if (preset.slots.companionProductId === target) return OutfitSlot.COMPANION;

  const slotItem = preset.slots.items?.find((item) => item.productId === target);
  if (slotItem) return slotItem.slot;

  const resolvedProduct = preset.resolvedProducts?.find(
    (product) => product.productId === target,
  );
  if (resolvedProduct) return resolvedProduct.outfitSlot;

  return null;
}

function inferAnchorSlotFromMeta(
  anchorProductMeta?: AnchorProductMeta | null,
): OutfitSlot | null {
  if (!anchorProductMeta) return null;
  if (anchorProductMeta.outfitSlot) return anchorProductMeta.outfitSlot;
  const label = [
    anchorProductMeta.categoryName ?? '',
    anchorProductMeta.categorySlug ?? '',
    anchorProductMeta.title ?? '',
  ]
    .filter(Boolean)
    .join(' ')
    .trim();
  if (!label) return null;
  return mapGarmentToOutfitSlot(label);
}

function mapSlotToTryOnGarmentCategory(
  slot: OutfitSlot,
): TryOnGarmentCategory | null {
  switch (slot) {
    case OutfitSlot.ONE_PIECE:
      return TryOnGarmentCategory.OVERALL;
    case OutfitSlot.BOTTOM:
      return TryOnGarmentCategory.LOWER;
    case OutfitSlot.TOP:
    case OutfitSlot.OUTERWEAR:
      return TryOnGarmentCategory.UPPER;
    case OutfitSlot.HEADWEAR:
    case OutfitSlot.SOCKS:
    case OutfitSlot.FOOTWEAR:
    case OutfitSlot.ACCESSORY:
    case OutfitSlot.COMPANION:
    default:
      return null;
  }
}

function resolveSkuPricing(
  sku: StorefrontWardrobeCandidateSkuDto | WardrobeCandidateSkuDto | null,
  product: StorefrontWardrobeCandidateDto | WardrobeCandidateDto,
): {
  basePriceVnd: number;
  salePriceVnd: number | null;
  effectivePriceVnd: number;
  flashSaleActive: boolean;
  flashSalePriceVnd: number | null;
  flashSaleItemId: string | null;
  flashQuotaRemaining: number | null;
} {
  const sfSku = sku as StorefrontWardrobeCandidateSkuDto | null;
  const sfProduct = product as StorefrontWardrobeCandidateDto;

  const skuQuota =
    typeof sfSku?.flashQuotaRemaining === 'number' &&
    Number.isFinite(sfSku.flashQuotaRemaining)
      ? Math.max(0, Math.trunc(sfSku.flashQuotaRemaining))
      : null;
  const prodQuota =
    typeof sfProduct.flashQuotaRemaining === 'number' &&
    Number.isFinite(sfProduct.flashQuotaRemaining)
      ? Math.max(0, Math.trunc(sfProduct.flashQuotaRemaining))
      : null;

  const skuHasFlash = Boolean(
    sfSku &&
      sfSku.flashSaleActive === true &&
      typeof sfSku.flashSalePriceVnd === 'number' &&
      Number.isFinite(sfSku.flashSalePriceVnd) &&
      sfSku.flashSalePriceVnd > 0 &&
      (skuQuota === null || skuQuota > 0),
  );
  const prodHasFlash = Boolean(
    sfSku?.flashSaleActive !== false &&
      sfProduct.flashSaleActive === true &&
      typeof sfProduct.flashSalePriceVnd === 'number' &&
      Number.isFinite(sfProduct.flashSalePriceVnd) &&
      sfProduct.flashSalePriceVnd > 0 &&
      (prodQuota === null || prodQuota > 0),
  );

  const flashSaleActive = skuHasFlash || prodHasFlash;
  const flashSalePriceVnd = skuHasFlash
    ? toSafeNonNegInt(sfSku?.flashSalePriceVnd, 0) || null
    : prodHasFlash
      ? toSafeNonNegInt(sfProduct.flashSalePriceVnd, 0) || null
      : null;
  const flashSaleItemId = flashSaleActive
    ? (toNonEmptyString(sfSku?.flashSaleItemId) ??
      toNonEmptyString(sfProduct.flashSaleItemId))
    : null;
  const flashQuotaRemaining = flashSaleActive
    ? (skuHasFlash ? skuQuota : prodQuota)
    : null;

  if (sku) {
    const base = toSafeNonNegInt(
      sku.basePriceVnd,
      toSafeNonNegInt(product.minPriceVnd, 0),
    );
    const rawSale =
      flashSaleActive && flashSalePriceVnd
        ? flashSalePriceVnd
        : toSafeNonNegInt(sku.salePriceVnd, base);
    const hasDiscount = rawSale > 0 && rawSale < base;
    const effective = rawSale > 0 ? rawSale : base;
    return {
      basePriceVnd: base,
      salePriceVnd: hasDiscount ? rawSale : null,
      effectivePriceVnd: effective,
      flashSaleActive,
      flashSalePriceVnd,
      flashSaleItemId,
      flashQuotaRemaining,
    };
  }

  const base = toSafeNonNegInt(product.minPriceVnd, 0);
  const rawSale =
    flashSaleActive && flashSalePriceVnd
      ? flashSalePriceVnd
      : typeof product.salePriceVnd === 'number' &&
          Number.isFinite(product.salePriceVnd)
        ? toSafeNonNegInt(product.salePriceVnd, base)
        : null;
  const hasDiscount = rawSale !== null && rawSale > 0 && rawSale < base;
  const effective = hasDiscount && rawSale !== null ? rawSale : base;

  return {
    basePriceVnd: base,
    salePriceVnd: hasDiscount ? rawSale : null,
    effectivePriceVnd: effective,
    flashSaleActive,
    flashSalePriceVnd,
    flashSaleItemId,
    flashQuotaRemaining,
  };
}

function findPresetByQueryKey(
  presets: readonly StorefrontLookbookPresetDto[],
  presetKey: string,
): StorefrontLookbookPresetDto | null {
  const normalized = presetKey.trim().toLowerCase();
  if (!normalized) return null;
  return (
    presets.find((preset) => {
      const candidates = [
        preset.id,
        preset.slug,
        preset.code,
        preset.presetCode,
      ];
      return candidates.some(
        (val) => typeof val === 'string' && val.trim().toLowerCase() === normalized,
      );
    }) ?? null
  );
}

// ============================================================================
// Pure Function 1: resolveInitialBootstrapSelection
// ============================================================================

/**
 * Determines the initial lookbook preset and studio model when bootstrapping the
 * Unified Model Styling Studio (either standalone or anchored to a PDP product).
 * - If `anchorProductId` is already contained in a preset -> open that preset directly.
 * - If `anchorProductId` is not in any preset -> open the first preset matching
 *   `anchorProductMeta.genderAffinity` (defaulting to `FEMALE`) and flag
 *   `needsAnchorResolve: true` so the hook resolves `anchorProductId` into its slot.
 */
export function resolveInitialBootstrapSelection(
  input: ResolveInitialBootstrapSelectionInput,
): InitialBootstrapSelectionResult {
  const {
    studioModels,
    presets,
    initialPresetId,
    anchorProductId,
    anchorProductMeta,
  } = input;
  const normalizedPresetKey = toNonEmptyString(initialPresetId);
  const normalizedAnchorId = toNonEmptyString(anchorProductId);

  if (normalizedPresetKey) {
    const matchedPreset = findPresetByQueryKey(presets, normalizedPresetKey);
    if (matchedPreset) {
      const matchedModel =
        studioModels.find((m) => m.id === matchedPreset.studioModelId) ??
        matchedPreset.studioModel ??
        pickDefaultStudioModelForGender(
          studioModels,
          resolvePresetGender(matchedPreset, studioModels),
        );

      if (normalizedAnchorId) {
        const anchorSlotInPreset = findProductSlotInPreset(
          matchedPreset,
          normalizedAnchorId,
        );
        return {
          selectedPreset: matchedPreset,
          selectedStudioModel: matchedModel,
          needsAnchorResolve: !anchorSlotInPreset,
          anchorSlot:
            anchorSlotInPreset ?? inferAnchorSlotFromMeta(anchorProductMeta),
        };
      }

      return {
        selectedPreset: matchedPreset,
        selectedStudioModel: matchedModel,
        needsAnchorResolve: false,
        anchorSlot: null,
      };
    }
  }

  if (normalizedAnchorId) {
    for (const preset of presets) {
      const matchedSlot = findProductSlotInPreset(preset, normalizedAnchorId);
      if (matchedSlot) {
        const matchedModel =
          studioModels.find((m) => m.id === preset.studioModelId) ??
          preset.studioModel ??
          pickDefaultStudioModelForGender(
            studioModels,
            resolvePresetGender(preset, studioModels),
          );
        return {
          selectedPreset: preset,
          selectedStudioModel: matchedModel,
          needsAnchorResolve: false,
          anchorSlot: matchedSlot,
        };
      }
    }

    const targetGender: ModelGender = ModelGender.MALE;

    const genderMatchedPreset =
      presets.find(
        (preset) => resolvePresetGender(preset, studioModels) === targetGender,
      ) ??
      presets[0] ??
      null;

    const selectedStudioModel =
      (genderMatchedPreset
        ? studioModels.find((m) => m.id === genderMatchedPreset.studioModelId) ??
          genderMatchedPreset.studioModel
        : null) ?? pickDefaultStudioModelForGender(studioModels, targetGender);

    return {
      selectedPreset: genderMatchedPreset,
      selectedStudioModel,
      needsAnchorResolve: true,
      anchorSlot: inferAnchorSlotFromMeta(anchorProductMeta),
    };
  }

  const firstPreset = presets[0] ?? null;
  const selectedStudioModel = firstPreset
    ? (studioModels.find((m) => m.id === firstPreset.studioModelId) ??
      firstPreset.studioModel ??
      pickDefaultStudioModelForGender(
        studioModels,
        resolvePresetGender(firstPreset, studioModels),
      ))
    : pickDefaultStudioModelForGender(studioModels, ModelGender.MALE);

  return {
    selectedPreset: firstPreset,
    selectedStudioModel,
    needsAnchorResolve: false,
    anchorSlot: null,
  };
}

// ============================================================================
// Pure Function 2: buildSlotCardsFromResolvedProducts
// ============================================================================

/**
 * Hydrates per-slot UI cards from BFF `resolvedProducts`:
 * - Preserves customer's previously selected SKU / color / size when the product in
 *   that slot has not changed.
 * - Otherwise auto-picks the first in-stock SKU (`availableQty > 0`), falling back
 *   to `defaultSkuId` or the first SKU if all SKUs are out of stock.
 * - Strictly sets `checkedForCart = false` whenever `availableQty <= 0`.
 */
function normalizeAssetCompareToken(
  url: string | null | undefined,
): string | null {
  const clean = toNonEmptyString(url);
  if (!clean) return null;
  const pathPart = (clean.split(/[?#]/)[0] ?? clean).trim().toLowerCase();
  const baseName = pathPart.split('/').pop() ?? pathPart;
  return baseName || null;
}

function resolveSkuVariantThumbnailUrl(
  sku: StorefrontWardrobeCandidateSkuDto | null | undefined,
  fallbackUrl: string | null,
): string | null {
  if (!sku) return fallbackUrl;
  return (
    toNonEmptyString(sku.imageUrl) ??
    toNonEmptyString(sku.lookbookMainUrl) ??
    toNonEmptyString(sku.tryonFlatPreviewUrl) ??
    toNonEmptyString(sku.flatAssetUrl) ??
    fallbackUrl
  );
}

function doesSkuMatchFlatAsset(
  sku: StorefrontWardrobeCandidateSkuDto,
  flatToken: string | null,
): boolean {
  if (!flatToken) return false;
  const candidates = [
    sku.tryonFlatPreviewUrl,
    sku.flatAssetUrl,
    sku.imageUrl,
    sku.lookbookMainUrl,
  ];
  return candidates.some(
    (candidate) => normalizeAssetCompareToken(candidate) === flatToken,
  );
}

function resolveProductRenderedColorName(
  product: StorefrontWardrobeCandidateDto,
  skus: readonly StorefrontWardrobeCandidateSkuDto[],
): string | null {
  const explicit = toNonEmptyString(product.renderedColorName);
  if (explicit) return explicit;

  const flatToken = normalizeAssetCompareToken(product.flatAssetUrl);
  if (flatToken) {
    const flatMatchedSku = skus.find((sku) =>
      doesSkuMatchFlatAsset(sku, flatToken),
    );
    if (flatMatchedSku?.colorName) {
      return toNonEmptyString(flatMatchedSku.colorName);
    }
  }

  return (
    toNonEmptyString(product.colorName) ??
    toNonEmptyString(skus[0]?.colorName) ??
    null
  );
}

export function buildSlotCardsFromResolvedProducts(
  resolvedProducts: readonly (StorefrontWardrobeCandidateDto | WardrobeCandidateDto)[],
  previousSlots?: UnifiedSlotsMap | null,
): UnifiedSlotsMap {
  const nextSlots: UnifiedSlotsMap = {};

  for (const rawProduct of resolvedProducts) {
    const product = rawProduct as StorefrontWardrobeCandidateDto;
    const slot = product.outfitSlot;
    const prevCard = previousSlots?.[slot];
    const isSameProduct = Boolean(
      prevCard && prevCard.productId === product.productId,
    );
    const skus: StorefrontWardrobeCandidateSkuDto[] = Array.isArray(product.skus)
      ? product.skus
      : [];
    const renderedColorName = resolveProductRenderedColorName(product, skus);
    const flatToken = normalizeAssetCompareToken(product.flatAssetUrl);

    let selectedSku: StorefrontWardrobeCandidateSkuDto | null = null;

    if (isSameProduct && prevCard && skus.length > 0) {
      if (prevCard.selectedSkuId) {
        selectedSku =
          skus.find((sku) => sku.skuId === prevCard.selectedSkuId) ?? null;
      }
      if (!selectedSku && (prevCard.selectedColorName || prevCard.selectedSizeCode)) {
        selectedSku =
          skus.find(
            (sku) =>
              (!prevCard.selectedColorName ||
                sku.colorName === prevCard.selectedColorName) &&
              (!prevCard.selectedSizeCode ||
                sku.sizeCode === prevCard.selectedSizeCode),
          ) ?? null;
      }
    }

    if (!selectedSku && skus.length > 0) {
      const matchesRenderedVariant = (sku: StorefrontWardrobeCandidateSkuDto) =>
        Boolean(
          (renderedColorName &&
            sku.colorName.trim().toLowerCase() ===
              renderedColorName.toLowerCase()) ||
            doesSkuMatchFlatAsset(sku, flatToken),
        );

      const renderedInStock =
        skus.find(
          (sku) =>
            matchesRenderedVariant(sku) &&
            sku.availableQty > 0 &&
            sku.inStock !== false &&
            (sku.sizeCode === 'M' || sku.sizeCode === 'L'),
        ) ??
        skus.find(
          (sku) =>
            matchesRenderedVariant(sku) &&
            sku.availableQty > 0 &&
            sku.inStock !== false,
        ) ??
        null;

      const firstInStockSku =
        renderedInStock ??
        skus.find((sku) => sku.availableQty > 0 && sku.inStock !== false) ??
        skus.find((sku) => sku.availableQty > 0) ??
        null;

      if (firstInStockSku) {
        selectedSku = firstInStockSku;
      } else if (product.defaultSkuId) {
        selectedSku =
          skus.find((sku) => sku.skuId === product.defaultSkuId) ??
          skus.find(matchesRenderedVariant) ??
          skus[0] ??
          null;
      } else {
        selectedSku = skus.find(matchesRenderedVariant) ?? skus[0] ?? null;
      }
    }

    const availableQty = selectedSku
      ? toSafeNonNegInt(selectedSku.availableQty, 0)
      : toSafeNonNegInt(
          product.availableQty ?? product.totalAvailableQty,
          product.inStock ? 1 : 0,
        );
    const inStock = availableQty > 0;

    const checkedForCart = inStock
      ? isSameProduct && prevCard && prevCard.availableQty > 0
        ? prevCard.checkedForCart
        : true
      : false;

    const pricing = resolveSkuPricing(selectedSku, product);
    const productMetaExt = product as StorefrontWardrobeCandidateDto & {
      brandName?: string | null;
      brandSlug?: string | null;
      subCategory?: string | null;
    };
    const defaultImageUrl = product.imageUrl ?? product.flatAssetUrl ?? null;
    const resolvedCardImageUrl = resolveSkuVariantThumbnailUrl(
      selectedSku,
      defaultImageUrl,
    );

    nextSlots[slot] = {
      slot,
      productId: product.productId,
      slug: product.slug,
      title: product.title,
      brandName: toNonEmptyString(productMetaExt.brandName),
      brandSlug: toNonEmptyString(productMetaExt.brandSlug),
      subCategory: toNonEmptyString(productMetaExt.subCategory),
      imageUrl: resolvedCardImageUrl,
      defaultImageUrl,
      flatAssetUrl: toNonEmptyString(product.flatAssetUrl),
      backImageUrl: toNonEmptyString(product.backImageUrl),
      fabricCloseupUrl: toNonEmptyString(product.fabricCloseupUrl),
      fabricCompositionVi:
        toNonEmptyString(product.fabricCompositionVi) ??
        toNonEmptyString(product.fabricComposition),
      accessoryCutoutUrl: toNonEmptyString(product.accessoryCutoutUrl),
      model3dUrl: normalizeStorefrontModel3dGlbUrl(product.model3dUrl),
      physicalWidthCm:
        typeof product.physicalWidthCm === 'number' &&
        Number.isFinite(product.physicalWidthCm) &&
        product.physicalWidthCm > 0
          ? product.physicalWidthCm
          : null,
      isCompanionOnly: Boolean(
        product.isCompanionOnly || slot === OutfitSlot.COMPANION,
      ),
      renderedColorName,
      genderAffinity: product.genderAffinity,
      basePriceVnd: pricing.basePriceVnd,
      salePriceVnd: pricing.salePriceVnd,
      effectivePriceVnd: pricing.effectivePriceVnd,
      flashSaleActive: pricing.flashSaleActive,
      flashSalePriceVnd: pricing.flashSalePriceVnd,
      flashSaleItemId: pricing.flashSaleItemId,
      flashQuotaRemaining: pricing.flashQuotaRemaining,
      selectedSkuId: selectedSku?.skuId ?? toNonEmptyString(product.defaultSkuId),
      selectedSizeCode:
        selectedSku?.sizeCode ?? toNonEmptyString(product.defaultSizeCode),
      selectedColorName:
        selectedSku?.colorName ??
        renderedColorName ??
        toNonEmptyString(product.colorName),
      availableQty,
      inStock,
      checkedForCart,
      skus,
    };
  }

  return nextSlots;
}

/**
 * Purely updates the chosen SKU on a single slot card and enforces `checkedForCart = false`
 * if the newly selected size/color SKU is out of stock.
 */
export function updateSlotCardSkuSelection(
  slotsMap: UnifiedSlotsMap,
  slot: OutfitSlot,
  skuId: string,
): UnifiedSlotsMap {
  const existing = slotsMap[slot];
  if (!existing) return slotsMap;

  const matchedSku = existing.skus.find((sku) => sku.skuId === skuId);
  if (!matchedSku) return slotsMap;

  const availableQty = toSafeNonNegInt(matchedSku.availableQty, 0);
  const inStock = availableQty > 0;
  const base = toSafeNonNegInt(matchedSku.basePriceVnd, existing.basePriceVnd);
  const skuQuota =
    typeof matchedSku.flashQuotaRemaining === 'number' &&
    Number.isFinite(matchedSku.flashQuotaRemaining)
      ? Math.max(0, Math.trunc(matchedSku.flashQuotaRemaining))
      : null;
  const skuFlashActive = Boolean(
    matchedSku.flashSaleActive === true &&
      typeof matchedSku.flashSalePriceVnd === 'number' &&
      Number.isFinite(matchedSku.flashSalePriceVnd) &&
      matchedSku.flashSalePriceVnd > 0 &&
      (skuQuota === null || skuQuota > 0),
  );
  const flashSalePriceVnd = skuFlashActive
    ? toSafeNonNegInt(matchedSku.flashSalePriceVnd, 0) || null
    : null;
  const rawSale =
    skuFlashActive && flashSalePriceVnd
      ? flashSalePriceVnd
      : toSafeNonNegInt(matchedSku.salePriceVnd, base);
  const hasDiscount = rawSale > 0 && rawSale < base;
  const effectivePriceVnd = rawSale > 0 ? rawSale : base;

  const nextImageUrl = resolveSkuVariantThumbnailUrl(
    matchedSku,
    existing.defaultImageUrl ?? existing.imageUrl,
  );

  return {
    ...slotsMap,
    [slot]: {
      ...existing,
      imageUrl: nextImageUrl,
      selectedSkuId: matchedSku.skuId,
      selectedSizeCode: matchedSku.sizeCode,
      selectedColorName: matchedSku.colorName,
      basePriceVnd: base,
      salePriceVnd: hasDiscount ? rawSale : null,
      effectivePriceVnd,
      flashSaleActive: skuFlashActive,
      flashSalePriceVnd,
      flashSaleItemId: skuFlashActive
        ? toNonEmptyString(matchedSku.flashSaleItemId)
        : null,
      flashQuotaRemaining: skuFlashActive ? skuQuota : null,
      availableQty,
      inStock,
      checkedForCart: inStock
        ? existing.availableQty > 0
          ? existing.checkedForCart
          : true
        : false,
    },
  };
}

/**
 * Restores persisted SKU / Size / Color / checkedForCart selections from a
 * `ModelStylingSnapshot` onto hydrated slot cards while still enforcing
 * `checkedForCart = false` for any out-of-stock SKU.
 */
export function applyModelStylingSnapshotSlotOverrides(
  slotsMap: UnifiedSlotsMap,
  snapshotSlots: Partial<Record<OutfitSlot, ModelStylingSnapshotSlotOverride>>,
): UnifiedSlotsMap {
  let nextMap: UnifiedSlotsMap = { ...slotsMap };

  for (const slot of UNIFIED_SLOT_DISPLAY_ORDER) {
    const snap = snapshotSlots[slot];
    const card = nextMap[slot];
    if (!snap || !card || card.productId !== snap.productId) continue;

    let matchedSkuId: string | null = null;
    if (snap.skuId && card.skus.some((s) => s.skuId === snap.skuId)) {
      matchedSkuId = snap.skuId;
    } else if (snap.sizeCode || snap.colorName) {
      const byMeta = card.skus.find(
        (s) =>
          (!snap.sizeCode || s.sizeCode === snap.sizeCode) &&
          (!snap.colorName || s.colorName === snap.colorName),
      );
      if (byMeta) {
        matchedSkuId = byMeta.skuId;
      }
    }

    if (matchedSkuId && matchedSkuId !== card.selectedSkuId) {
      nextMap = updateSlotCardSkuSelection(nextMap, slot, matchedSkuId);
    }

    const updatedCard = nextMap[slot];
    if (updatedCard) {
      nextMap = toggleSlotCardCheckedForCart(
        nextMap,
        slot,
        updatedCard.inStock && updatedCard.availableQty > 0
          ? snap.checkedForCart
          : false,
      );
    }
  }

  return nextMap;
}

/**
 * Purely toggles `checkedForCart` for a slot card. Out-of-stock cards can never be
 * checked for cart purchase.
 */
export function toggleSlotCardCheckedForCart(
  slotsMap: UnifiedSlotsMap,
  slot: OutfitSlot,
  explicitChecked?: boolean,
): UnifiedSlotsMap {
  const existing = slotsMap[slot];
  if (!existing) return slotsMap;

  if (existing.availableQty <= 0 || !existing.inStock) {
    if (!existing.checkedForCart) return slotsMap;
    return {
      ...slotsMap,
      [slot]: {
        ...existing,
        checkedForCart: false,
      },
    };
  }

  const nextChecked =
    typeof explicitChecked === 'boolean'
      ? explicitChecked
      : !existing.checkedForCart;

  return {
    ...slotsMap,
    [slot]: {
      ...existing,
      checkedForCart: nextChecked,
    },
  };
}

// ============================================================================
// Pure Function 3: computeCheckedBundleSummary
// ============================================================================

/**
 * Computes the accurate cart bundle summary across all populated slots.
 * ONLY items with `checkedForCart === true && availableQty > 0` are included in
 * `checkedCount`, `totalVnd`, and `bundleItems`.
 */
export function computeCheckedBundleSummary(
  slotsMap: UnifiedSlotsMap,
): CheckedBundleSummary {
  let checkedCount = 0;
  let totalVnd = 0;
  let inStockCount = 0;
  const outOfStockSlots: OutfitSlot[] = [];
  const bundleItems: StorefrontAddOutfitBundleItemInput[] = [];

  for (const slot of UNIFIED_SLOT_DISPLAY_ORDER) {
    const card = slotsMap[slot];
    if (!card) continue;

    const itemAvailable = card.availableQty > 0 && card.inStock;
    if (itemAvailable) {
      inStockCount += 1;
    } else {
      outOfStockSlots.push(slot);
    }

    if (card.checkedForCart && itemAvailable) {
      checkedCount += 1;
      totalVnd += toSafeNonNegInt(card.effectivePriceVnd, 0);

      const matchedSku = card.selectedSkuId
        ? card.skus.find((sku) => sku.skuId === card.selectedSkuId)
        : card.skus.find((sku) => sku.availableQty > 0);
      const skuId =
        toNonEmptyString(card.selectedSkuId) ??
        toNonEmptyString(matchedSku?.skuId);

      if (skuId) {
        bundleItems.push({
          slot: card.slot,
          productId: card.productId,
          ...(matchedSku?.variantId ? { variantId: matchedSku.variantId } : {}),
          skuId,
          ...(card.selectedSizeCode ? { sizeCode: card.selectedSizeCode } : {}),
          ...(card.selectedColorName ? { colorName: card.selectedColorName } : {}),
          qty: 1,
          selectedForPurchase: true,
          fromAiTryon: false,
          productName: card.title,
          titleSnapshot: card.title,
          unitPriceVnd: toSafeNonNegInt(card.effectivePriceVnd, 0),
          imageUrl: card.imageUrl,
          ...(card.flashSaleActive && card.flashSaleItemId
            ? { flashSaleItemId: card.flashSaleItemId }
            : {}),
          ...(card.flashSaleActive &&
          typeof card.flashSalePriceVnd === 'number' &&
          card.flashSalePriceVnd > 0
            ? { flashSalePriceVnd: card.flashSalePriceVnd }
            : {}),
        });
      }
    }
  }

  return {
    checkedCount,
    totalVnd,
    inStockCount,
    outOfStockSlots,
    bundleItems,
  };
}

// ============================================================================
// Pure Function 4: buildVirtualTryOnGarmentList & buildOpenTryOnOptionsFromSlots
// ============================================================================

/**
 * Converts every garment currently worn on the studio model (including custom items
 * swapped by the customer) into a deterministic array compatible with `VirtualTryOnModal`.
 */
export function buildVirtualTryOnGarmentList(
  slotsMap: UnifiedSlotsMap,
): UnifiedVirtualTryOnGarmentItem[] {
  const garments: UnifiedVirtualTryOnGarmentItem[] = [];

  for (const slot of UNIFIED_SLOT_DISPLAY_ORDER) {
    const card = slotsMap[slot];
    if (!card) continue;

    const matchedSku = card.selectedSkuId
      ? card.skus.find((sku) => sku.skuId === card.selectedSkuId)
      : card.skus[0];

    garments.push({
      slot: card.slot,
      productId: card.productId,
      ...(matchedSku?.variantId ? { variantId: matchedSku.variantId } : {}),
      ...(card.selectedSkuId ? { skuId: card.selectedSkuId } : {}),
      slug: card.slug,
      productName: card.title,
      title: card.title,
      imageUrl: card.imageUrl,
      garmentCategory: mapSlotToTryOnGarmentCategory(card.slot),
      sizeCode: card.selectedSizeCode,
      colorName: card.selectedColorName,
      inStock: card.inStock,
      effectivePriceVnd: card.effectivePriceVnd,
    });
  }

  return garments;
}

/**
 * Pure builder for the shared `OutfitTryOnPayload` contract between
 * `UnifiedModelStylingWorkspace` and multi-garment `VirtualTryOnModal`:
 * - `wearableGarments` strictly follows layer order: `ONE_PIECE` OR `TOP -> BOTTOM`,
 *   followed by `OUTERWEAR` (NEVER includes `ACCESSORY`).
 * - `companionAccessories` carries `ACCESSORY` separately for the shopping column.
 */
export function buildOutfitTryOnPayload(
  slotsMap: UnifiedSlotsMap,
  ctx?: BuildOutfitTryOnPayloadContext | null,
): OutfitTryOnPayload {
  const wearableGarments: OutfitTryOnWearableItem[] = [];
  const companionAccessories: OutfitTryOnAccessoryItem[] = [];

  const pushWearable = (
    slot: 'ONE_PIECE' | 'TOP' | 'BOTTOM' | 'OUTERWEAR',
    card: UnifiedSlotCardState | undefined,
  ) => {
    if (!card) return;
    wearableGarments.push({
      productId: card.productId,
      slug: card.slug,
      title: card.title,
      outfitSlot: slot,
      skuId: card.selectedSkuId,
      sizeCode: card.selectedSizeCode,
      colorName: card.selectedColorName,
      garmentImageUrl: card.imageUrl ?? '',
      priceVnd: toSafeNonNegInt(card.effectivePriceVnd, 0),
      availableQty: toSafeNonNegInt(card.availableQty, 0),
    });
  };

  const onePiece = slotsMap[OutfitSlot.ONE_PIECE];
  if (onePiece) {
    pushWearable('ONE_PIECE', onePiece);
  } else {
    pushWearable('TOP', slotsMap[OutfitSlot.TOP]);
    pushWearable('BOTTOM', slotsMap[OutfitSlot.BOTTOM]);
  }
  pushWearable('OUTERWEAR', slotsMap[OutfitSlot.OUTERWEAR]);

  for (const companionSlot of [
    OutfitSlot.HEADWEAR,
    OutfitSlot.SOCKS,
    OutfitSlot.FOOTWEAR,
    OutfitSlot.ACCESSORY,
    OutfitSlot.COMPANION,
  ] as const) {
    const companion = slotsMap[companionSlot];
    if (!companion) continue;
    const avail = toSafeNonNegInt(companion.availableQty, 0);
    companionAccessories.push({
      slot: companionSlot,
      productId: companion.productId,
      slug: companion.slug,
      title: companion.title,
      skuId: companion.selectedSkuId,
      sizeCode: companion.selectedSizeCode,
      colorName: companion.selectedColorName,
      imageUrl: companion.imageUrl ?? companion.accessoryCutoutUrl ?? null,
      priceVnd: toSafeNonNegInt(companion.effectivePriceVnd, 0),
      availableQty: avail,
      checkedForCart: Boolean(
        companion.checkedForCart && companion.inStock && avail > 0,
      ),
    });
  }

  const studioModelGender: 'FEMALE' | 'MALE' =
    ctx?.studioModelGender === 'FEMALE' ? 'FEMALE' : 'MALE';

  return {
    wearableGarments,
    companionAccessories,
    studioModelId: toNonEmptyString(ctx?.studioModelId),
    studioModelGender,
    sourcePresetId: toNonEmptyString(ctx?.sourcePresetId),
    comboHash: toNonEmptyString(ctx?.comboHash),
  };
}

/**
 * Maps worn studio slots directly into `OpenTryOnOptions` (including the full
 * `outfitTryOnPayload`) for `openVirtualTryOnModal`.
 */
export function buildOpenTryOnOptionsFromSlots(
  slotsMap: UnifiedSlotsMap,
  ctx?: BuildOutfitTryOnPayloadContext | null,
): OpenTryOnOptionsWithOutfit {
  const list = buildVirtualTryOnGarmentList(slotsMap);
  const bySlot = new Map<OutfitSlot, UnifiedVirtualTryOnGarmentItem>(
    list.map((item) => [item.slot, item]),
  );

  const upper = bySlot.get(OutfitSlot.TOP) ?? null;
  const lower = bySlot.get(OutfitSlot.BOTTOM) ?? null;
  const onePiece = bySlot.get(OutfitSlot.ONE_PIECE) ?? null;
  const outerwear = bySlot.get(OutfitSlot.OUTERWEAR) ?? null;
  const accessory =
    bySlot.get(OutfitSlot.ACCESSORY) ??
    bySlot.get(OutfitSlot.FOOTWEAR) ??
    bySlot.get(OutfitSlot.HEADWEAR) ??
    bySlot.get(OutfitSlot.SOCKS) ??
    bySlot.get(OutfitSlot.COMPANION) ??
    null;

  const outfitTryOnPayload = buildOutfitTryOnPayload(slotsMap, ctx);
  const mainGarmentCount = outfitTryOnPayload.wearableGarments.length;

  return {
    mode: mainGarmentCount >= 2 ? TryOnMode.MIX_MATCH_OUTFIT : TryOnMode.SINGLE,
    upper,
    lower,
    onePiece,
    outerwear,
    accessory,
    outfitTryOnPayload,
  };
}

// ============================================================================
// Pure Function 5: buildFabricInspectorItems
// ============================================================================

/**
 * Produces the full list of currently worn garments with macro fabric closeup images
 * and Vietnamese fabric composition labels for `FabricMacroInspectorModal`.
 */
export function buildFabricInspectorItems(
  slotsMap: UnifiedSlotsMap,
): FabricInspectorItem[] {
  const items: FabricInspectorItem[] = [];

  for (const slot of UNIFIED_SLOT_DISPLAY_ORDER) {
    const card = slotsMap[slot];
    if (!card) continue;

    items.push({
      slot: card.slot,
      slotLabelVi: OUTFIT_SLOT_LABELS_VI[card.slot],
      productId: card.productId,
      slug: card.slug,
      title: card.title,
      imageUrl: card.imageUrl,
      fabricCloseupUrl: card.fabricCloseupUrl,
      fabricCompositionVi: card.fabricCompositionVi,
      selectedColorName: card.selectedColorName,
    });
  }

  return items;
}

// ============================================================================
// Pure Function 6: evaluateAuthGatePolicy
// ============================================================================

/**
 * Zero-Trust 90s Discovery vs Customer Auth Gate policy evaluator:
 * - Free guest discovery actions (`BROWSE_PRESET`, `TOGGLE_HOTSPOT`, `FLIP_SIDE`,
 *   `OPEN_FABRIC_LOUPE`, `APPLY_TIER1_OR_TIER3_SWAP`) -> `{ requiresAuth: false }`.
 * - Tier-2 AI on-demand GPU render (`TRIGGER_TIER2_RENDER` when `cacheHit === false`),
 *   `SAVE_OUTFIT`, `ADD_BUNDLE_TO_CART`, `OPEN_PERSONAL_VTON` -> `{ requiresAuth: !isAuthenticated, reasonVi }`.
 */
export function evaluateAuthGatePolicy(
  input: EvaluateAuthGatePolicyInput,
): EvaluateAuthGatePolicyResult {
  const { action, isAuthenticated, cacheHit } = input;

  switch (action) {
    case 'BROWSE_PRESET':
    case 'TOGGLE_HOTSPOT':
    case 'FLIP_SIDE':
    case 'OPEN_FABRIC_LOUPE':
    case 'APPLY_TIER1_OR_TIER3_SWAP':
      return { requiresAuth: false };

    case 'TRIGGER_TIER2_RENDER': {
      if (cacheHit === true) {
        return { requiresAuth: false };
      }
      if (isAuthenticated) {
        return { requiresAuth: false };
      }
      return {
        requiresAuth: true,
        reasonVi: TIER2_AUTH_GATE_REASON_VI,
      };
    }

    case 'SAVE_OUTFIT':
      return isAuthenticated
        ? { requiresAuth: false }
        : { requiresAuth: true, reasonVi: SAVE_OUTFIT_AUTH_GATE_REASON_VI };

    case 'ADD_BUNDLE_TO_CART':
      return isAuthenticated
        ? { requiresAuth: false }
        : { requiresAuth: true, reasonVi: ADD_BUNDLE_AUTH_GATE_REASON_VI };

    case 'OPEN_PERSONAL_VTON':
      return isAuthenticated
        ? { requiresAuth: false }
        : { requiresAuth: true, reasonVi: PERSONAL_VTON_AUTH_GATE_REASON_VI };
  }
}

// ============================================================================
// Additional Deterministic Helpers for Hook & UI Consumers
// ============================================================================

export function slotsMapToAssignmentDto(
  slotsMap: UnifiedSlotsMap,
): OutfitSlotAssignmentDto {
  const items: OutfitSlotItemRef[] = [];
  const defaultSkuIds: Partial<Record<OutfitSlot, string | null>> = {};

  for (const slot of UNIFIED_SLOT_DISPLAY_ORDER) {
    const card = slotsMap[slot];
    if (!card) continue;

    const matchedSku = card.selectedSkuId
      ? card.skus.find((sku) => sku.skuId === card.selectedSkuId)
      : undefined;

    defaultSkuIds[slot] = card.selectedSkuId;
    items.push({
      slot: card.slot,
      productId: card.productId,
      variantId: matchedSku?.variantId ?? null,
      skuId: card.selectedSkuId,
      skuCode: matchedSku?.skuCode ?? null,
      sizeCode: card.selectedSizeCode,
      colorName: card.selectedColorName,
      colorHex: matchedSku?.colorHex ?? null,
      selectedForPurchase: card.checkedForCart,
      genderAffinity: card.genderAffinity,
      title: card.title,
      slug: card.slug,
      priceVnd: card.effectivePriceVnd,
      imageUrl: card.imageUrl,
      inStock: card.inStock,
      availableQty: card.availableQty,
    });
  }

  return {
    headwearProductId: slotsMap[OutfitSlot.HEADWEAR]?.productId ?? null,
    topProductId: slotsMap[OutfitSlot.TOP]?.productId ?? null,
    bottomProductId: slotsMap[OutfitSlot.BOTTOM]?.productId ?? null,
    onePieceProductId: slotsMap[OutfitSlot.ONE_PIECE]?.productId ?? null,
    outerwearProductId: slotsMap[OutfitSlot.OUTERWEAR]?.productId ?? null,
    socksProductId: slotsMap[OutfitSlot.SOCKS]?.productId ?? null,
    footwearProductId: slotsMap[OutfitSlot.FOOTWEAR]?.productId ?? null,
    accessoryProductId: slotsMap[OutfitSlot.ACCESSORY]?.productId ?? null,
    companionProductId: slotsMap[OutfitSlot.COMPANION]?.productId ?? null,
    defaultSkuIds,
    items,
  };
}

export function getOrderedSlotCards(
  slotsMap: UnifiedSlotsMap,
): UnifiedSlotCardState[] {
  const cards: UnifiedSlotCardState[] = [];
  for (const slot of UNIFIED_SLOT_DISPLAY_ORDER) {
    const card = slotsMap[slot];
    if (card) {
      cards.push(card);
    }
  }
  return cards;
}

export function filterPresetsByOccasion(
  presets: readonly StorefrontLookbookPresetDto[],
  selectedOccasion: OutfitOccasion | 'ALL',
): StorefrontLookbookPresetDto[] {
  if (selectedOccasion === 'ALL') {
    return [...presets];
  }
  return presets.filter(
    (preset) => (preset.occasion ?? preset.occasionTag) === selectedOccasion,
  );
}

export function mapRenderJobStatusToUnifiedState(
  status: ModelComboRenderStatus,
): UnifiedRenderState {
  switch (status) {
    case ModelComboRenderStatus.CACHE_HIT:
    case ModelComboRenderStatus.SUCCEEDED:
      return 'TIER1_READY';
    case ModelComboRenderStatus.QUEUED:
      return 'TIER2_QUEUED';
    case ModelComboRenderStatus.RENDERING:
      return 'TIER2_RENDERING';
    case ModelComboRenderStatus.FAILED:
      return 'TIER2_FAILED';
    case ModelComboRenderStatus.CANCELLED_SUPERSEDED:
    default:
      return 'IDLE';
  }
}

export function resolveStageImages(params: {
  comboRecord?: ModelOutfitComboDto | null;
  tier2ResultImageUrl?: string | null;
  activePreset?: StorefrontLookbookPresetDto | null;
  activeStudioModel?: StudioModelDto | null;
  isCustomizedFromPreset: boolean;
}): {
  frontImageUrl: string | null;
  backImageUrl: string | null;
} {
  const {
    comboRecord,
    tier2ResultImageUrl,
    activePreset,
    activeStudioModel,
    isCustomizedFromPreset,
  } = params;

  const frontImageUrl =
    toNonEmptyString(tier2ResultImageUrl) ??
    toNonEmptyString(comboRecord?.frontImageUrl) ??
    (!isCustomizedFromPreset
      ? (toNonEmptyString(activePreset?.heroImageUrl) ??
        toNonEmptyString(activePreset?.frontImageUrl))
      : null) ??
    toNonEmptyString(activeStudioModel?.baseFrontImageUrl) ??
    toNonEmptyString(activePreset?.heroImageUrl) ??
    null;

  const backImageUrl =
    toNonEmptyString(comboRecord?.backImageUrl) ??
    (!isCustomizedFromPreset ? toNonEmptyString(activePreset?.backImageUrl) : null) ??
    toNonEmptyString(activeStudioModel?.baseBackImageUrl) ??
    null;

  return {
    frontImageUrl,
    backImageUrl,
  };
}

/**
 * Computes a deterministic structural fingerprint for `UnifiedWorkspaceSummarySnapshot`
 * so embedded hosts (e.g. `OutfitStudio`) only receive state updates when meaningful
 * outfit or checkout summary values actually change — preventing render/effect loops.
 */
export function buildWorkspaceSnapshotFingerprint(params: {
  slotCards: readonly UnifiedSlotCardState[];
  checkedBundleSummary: CheckedBundleSummary;
  activePresetTitle: string | null;
  activeOccasionLabel: string | null;
  savedOutfitsCount: number;
  isAddingBundleToCart: boolean;
}): string {
  const slotsPart = params.slotCards
    .map(
      (card) =>
        `${card.slot}:${card.productId}:${card.selectedSkuId ?? ''}:${card.selectedSizeCode ?? ''}:${card.selectedColorName ?? ''}:${card.effectivePriceVnd}:${card.availableQty}:${card.inStock ? 1 : 0}:${card.checkedForCart ? 1 : 0}:${card.fabricCompositionVi ?? ''}`,
    )
    .join(',');
  return [
    params.activePresetTitle ?? '',
    params.activeOccasionLabel ?? '',
    params.savedOutfitsCount,
    params.isAddingBundleToCart ? 1 : 0,
    params.checkedBundleSummary.checkedCount,
    params.checkedBundleSummary.totalVnd,
    params.checkedBundleSummary.inStockCount,
    params.checkedBundleSummary.outOfStockSlots.length,
    slotsPart,
  ].join('|');
}

// ============================================================================
// Pure Function 7: computeStyleAndFitMetrics (100% Deterministic, Zero Random)
// ============================================================================

const FABRIC_FAMILY_KEYWORDS: ReadonlyArray<{
  family: string;
  tokens: readonly string[];
}> = [
  { family: 'cooltouch', tokens: ['cool touch', 'bamboo', 'pique', 'airism', 'dry'] },
  { family: 'linen', tokens: ['linen', 'đũi', 'dui', 'lanh'] },
  { family: 'cotton', tokens: ['cotton', 'poplin', 'kate', 'jersey', 'oxford'] },
  { family: 'wool', tokens: ['len', 'wool', 'cashmere', 'dạ', 'da ', 'nỉ', 'fleece'] },
  { family: 'denim', tokens: ['denim', 'jean', 'khaki', 'kaki', 'twill'] },
  { family: 'leather', tokens: ['da thật', 'da lộn', 'leather', 'suede', 'microfiber'] },
  { family: 'tailoring', tokens: ['tencel', 'modal', 'rayon', 'viscose', 'polyester', 'spandex'] },
];

function detectFabricFamily(composition: string | null | undefined): string | null {
  const normalized = toNonEmptyString(composition)?.toLowerCase();
  if (!normalized) return null;
  for (const entry of FABRIC_FAMILY_KEYWORDS) {
    if (entry.tokens.some((token) => normalized.includes(token))) {
      return entry.family;
    }
  }
  return 'atelier';
}

function collectPresetProductIds(
  preset: StorefrontLookbookPresetDto | null,
): Set<string> {
  const ids = new Set<string>();
  if (!preset) return ids;
  const directIds = [
    preset.slots.headwearProductId,
    preset.slots.topProductId,
    preset.slots.bottomProductId,
    preset.slots.onePieceProductId,
    preset.slots.outerwearProductId,
    preset.slots.socksProductId,
    preset.slots.footwearProductId,
    preset.slots.accessoryProductId,
    preset.slots.companionProductId,
  ];
  for (const id of directIds) {
    const clean = toNonEmptyString(id);
    if (clean) ids.add(clean);
  }
  if (Array.isArray(preset.slots.items)) {
    for (const item of preset.slots.items) {
      const clean = toNonEmptyString(item.productId);
      if (clean) ids.add(clean);
    }
  }
  if (Array.isArray(preset.resolvedProducts)) {
    for (const prod of preset.resolvedProducts) {
      const clean = toNonEmptyString(prod.productId);
      if (clean) ids.add(clean);
    }
  }
  return ids;
}

function doesAffinityMatchModelGender(
  affinity: GenderAffinity,
  modelGender: ModelGender,
): boolean {
  if (affinity === GenderAffinity.UNISEX) return true;
  if (modelGender === ModelGender.MALE) return affinity === GenderAffinity.MALE;
  return affinity === GenderAffinity.FEMALE;
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

/**
 * Deterministically computes the 3 transparent "Vừa vặn & Phong cách" metrics
 * for the Right Studio panel strictly from live worn slot cards, active studio
 * model body stats, active stylist preset, and chosen occasion.
 */
export function computeStyleAndFitMetrics(
  input: StyleAndFitMetricsInput,
): StyleAndFitMetricsResult {
  const { slotCards, activeStudioModel, activePreset, selectedOccasion } = input;
  const totalCount = slotCards.length;

  // 1. Fit & Size Readiness
  let statsSuffix = '';
  if (
    activeStudioModel &&
    typeof activeStudioModel.heightCm === 'number' &&
    Number.isFinite(activeStudioModel.heightCm) &&
    activeStudioModel.heightCm > 0 &&
    typeof activeStudioModel.weightKg === 'number' &&
    Number.isFinite(activeStudioModel.weightKg) &&
    activeStudioModel.weightKg > 0
  ) {
    statsSuffix = ` (${Math.round(activeStudioModel.heightCm)}cm, ${Math.round(activeStudioModel.weightKg)}kg)`;
  } else if (toNonEmptyString(activeStudioModel?.statsLabelVi)) {
    statsSuffix = ` (${toNonEmptyString(activeStudioModel?.statsLabelVi)})`;
  }

  const fitLabelVi = `Vừa vặn vóc dáng & Sẵn sàng Size${statsSuffix}`;
  let fitReadiness: StyleAndFitMetricItem;
  if (totalCount === 0) {
    fitReadiness = {
      labelVi: fitLabelVi,
      pct: 0,
      detailVi: 'Chưa chọn trang phục lên người mẫu',
    };
  } else {
    const readyCount = slotCards.filter(
      (card) =>
        card.inStock &&
        card.availableQty > 0 &&
        (card.skus.length === 0 ||
          Boolean(card.selectedSkuId || card.selectedSizeCode)),
    ).length;
    const oosCount = totalCount - readyCount;
    fitReadiness = {
      labelVi: fitLabelVi,
      pct: clampPct((readyCount / totalCount) * 100),
      detailVi:
        oosCount === 0
          ? `Sẵn hàng ${readyCount}/${totalCount} món · Đủ size chọn mua`
          : `${readyCount}/${totalCount} món còn hàng (${oosCount} món tạm hết)`,
    };
  }

  // 2. Style Harmony & Occasion Coherence
  const effectiveOccasion =
    selectedOccasion !== 'ALL'
      ? selectedOccasion
      : (activePreset?.occasion ?? null);
  const occasionLabel = effectiveOccasion
    ? OUTFIT_OCCASION_LABELS_VI[effectiveOccasion]
    : null;

  let styleHarmony: StyleAndFitMetricItem;
  if (totalCount === 0) {
    styleHarmony = {
      labelVi: 'Đồng điệu phong cách & Dịp mặc',
      pct: 0,
      detailVi: 'Chọn ít nhất 1 món để đo độ đồng điệu',
    };
  } else {
    const presetIds = collectPresetProductIds(activePreset);
    const presetMatchCount =
      presetIds.size > 0
        ? slotCards.filter((card) => presetIds.has(card.productId)).length
        : 0;
    const occasionAligned =
      selectedOccasion === 'ALL' ||
      !activePreset?.occasion ||
      activePreset.occasion === selectedOccasion;

    if (
      activePreset &&
      presetIds.size > 0 &&
      presetMatchCount === totalCount &&
      occasionAligned
    ) {
      styleHarmony = {
        labelVi: 'Đồng điệu phong cách & Dịp mặc',
        pct: 100,
        detailVi: occasionLabel
          ? `Chuẩn bộ phối Stylist · ${occasionLabel}`
          : 'Chuẩn bộ phối Stylist TryVibe',
      };
    } else {
      const presetScore =
        presetIds.size > 0
          ? (presetMatchCount / totalCount) * 28 + (occasionAligned ? 12 : 4)
          : occasionAligned
            ? 32
            : 20;

      const modelGender = activeStudioModel?.gender ?? ModelGender.MALE;
      const genderAlignedCount = slotCards.filter((card) =>
        doesAffinityMatchModelGender(card.genderAffinity, modelGender),
      ).length;
      const genderScore = (genderAlignedCount / totalCount) * 25;

      const brandKeys = new Set<string>();
      let firstBrandLabel: string | null = null;
      for (const card of slotCards) {
        const key =
          toNonEmptyString(card.brandSlug)?.toLowerCase() ??
          toNonEmptyString(card.brandName)?.toLowerCase();
        if (key) {
          brandKeys.add(key);
          if (!firstBrandLabel) {
            firstBrandLabel =
              toNonEmptyString(card.brandName) ?? toNonEmptyString(card.brandSlug);
          }
        }
      }
      const brandScore =
        brandKeys.size <= 1 ? 20 : brandKeys.size === 2 ? 15 : 10;

      const fabricFamilies = slotCards
        .map((card) => detectFabricFamily(card.fabricCompositionVi))
        .filter((f): f is string => Boolean(f));
      const distinctFabrics = new Set(fabricFamilies);
      let fabricScore = 10;
      if (fabricFamilies.length > 0) {
        const fabricCoherenceRatio =
          distinctFabrics.size <= 1
            ? 1
            : distinctFabrics.size === 2
              ? 0.85
              : 0.65;
        fabricScore = Math.round(fabricCoherenceRatio * 15);
      }

      const totalHarmonyPct = clampPct(
        presetScore + genderScore + brandScore + fabricScore,
      );

      const detailParts: string[] = [];
      if (presetIds.size > 0 && presetMatchCount > 0) {
        detailParts.push(`${presetMatchCount}/${totalCount} món đồng bộ bộ gốc`);
      } else if (brandKeys.size === 1 && firstBrandLabel) {
        detailParts.push(`Đồng bộ thương hiệu ${firstBrandLabel}`);
      } else if (brandKeys.size > 1) {
        detailParts.push(`Phối ${brandKeys.size} thương hiệu`);
      }
      if (occasionLabel) {
        detailParts.push(occasionLabel);
      }

      styleHarmony = {
        labelVi: 'Đồng điệu phong cách & Dịp mặc',
        pct: totalHarmonyPct,
        detailVi: detailParts.join(' · ') || 'Phối tự do theo phong cách riêng',
      };
    }
  }

  // 3. Proportion & Layering Balance on Model
  let proportionBalance: StyleAndFitMetricItem;
  if (totalCount === 0) {
    proportionBalance = {
      labelVi: 'Cân đối tỷ lệ trên người mẫu',
      pct: 0,
      detailVi: 'Chưa có lớp trang phục trên người mẫu',
    };
  } else {
    const slotSet = new Set<OutfitSlot>(slotCards.map((card) => card.slot));
    const hasOnePiece = slotSet.has(OutfitSlot.ONE_PIECE);
    const hasTop = slotSet.has(OutfitSlot.TOP);
    const hasBottom = slotSet.has(OutfitSlot.BOTTOM);
    const hasOuterwear = slotSet.has(OutfitSlot.OUTERWEAR);
    const hasHeadwear = slotSet.has(OutfitSlot.HEADWEAR);
    const hasSocks = slotSet.has(OutfitSlot.SOCKS);
    const hasFootwear = slotSet.has(OutfitSlot.FOOTWEAR);
    const hasAccessory = slotSet.has(OutfitSlot.ACCESSORY);
    const hasCompanion = slotSet.has(OutfitSlot.COMPANION);
    const hasAnyExtra =
      hasHeadwear || hasSocks || hasFootwear || hasAccessory || hasCompanion;

    const hasFullCore = hasOnePiece || (hasTop && hasBottom);
    const coreScore = hasFullCore ? 76 : hasTop || hasBottom ? 48 : 24;

    let layerBonus = 0;
    if (hasOuterwear && hasAnyExtra) {
      layerBonus = 24;
    } else if (
      hasOuterwear ||
      (hasFootwear && (hasAccessory || hasHeadwear || hasSocks))
    ) {
      layerBonus = 18;
    } else if (hasAnyExtra) {
      layerBonus = 14;
    } else if (hasFullCore) {
      layerBonus = 6;
    }

    const layerLabels: string[] = [];
    if (hasOnePiece) {
      layerLabels.push('Set đồng bộ Nam');
    } else if (hasTop && hasBottom) {
      layerLabels.push('Áo + Quần Nam');
    } else if (hasTop) {
      layerLabels.push('Đang có Áo Nam (nên thêm Quần Nam)');
    } else if (hasBottom) {
      layerLabels.push('Đang có Quần Nam (nên thêm Áo Nam)');
    } else {
      layerLabels.push('Chưa có lớp trang phục chính');
    }

    if (hasHeadwear) layerLabels.push('Nón/Mũ');
    if (hasOuterwear) layerLabels.push('Áo khoác');
    if (hasSocks) layerLabels.push('Tất/Vớ');
    if (hasFootwear) layerLabels.push('Giày/Dép');
    if (hasAccessory) layerLabels.push('Túi/Thắt lưng');
    if (hasCompanion) layerLabels.push('Đồ mang kèm');

    proportionBalance = {
      labelVi: 'Cân đối tỷ lệ trên người mẫu',
      pct: clampPct(coreScore + layerBonus),
      detailVi: layerLabels.join(' + '),
    };
  }

  return {
    fitReadiness,
    styleHarmony,
    proportionBalance,
  };
}

// ============================================================================
// Stage 6: 3-Phase Scan Transition, Camera/Lighting & 15-Step Undo/Redo Engine
// ============================================================================

export type ScanZone =
  | 'FULL_BODY'
  | 'UPPER_BODY'
  | 'LOWER_BODY'
  | 'ACCESSORY_SPOT';

export type ScanTransitionMode =
  | 'VERTICAL_MASK_WIPE'
  | 'SMOOTH_GARMENT_DISSOLVE'
  | 'MODEL_GENDER_CROSS_GLIDE';

export type ScanTransitionPhase =
  | 'IDLE'
  | 'CARD_SWEEP'
  | 'AWAITING_AI_LASER_LOOP'
  | 'WIPING_REVEAL';

export type CameraFraming = 'FULL' | 'MID';

export type StudioStageRenderMode = 'PHOTO_STUDIO' | 'AVATAR_3D';

export { CANONICAL_MALE_AVATAR_GLB_URL };

export type LightingMoodPreset =
  | 'WARM_ATELIER'
  | 'DAYLIGHT'
  | 'COOL_STUDIO'
  | 'EVENING_GLOW';

export interface LightingMoodOption {
  id: LightingMoodPreset;
  labelVi: string;
  swatchHex: string;
  accentHex: string;
}

export const SCAN_ZONE_BOUNDS_PCT: Record<
  ScanZone,
  { topPct: number; bottomPct: number }
> = {
  UPPER_BODY: { topPct: 14, bottomPct: 56 },
  LOWER_BODY: { topPct: 42, bottomPct: 92 },
  FULL_BODY: { topPct: 14, bottomPct: 90 },
  ACCESSORY_SPOT: { topPct: 46, bottomPct: 82 },
};

export const LIGHTING_MOOD_OPTIONS: readonly LightingMoodOption[] = [
  {
    id: 'DAYLIGHT',
    labelVi: 'Ban ngày',
    swatchHex: '#E8E0D5',
    accentHex: '#F3ECE2',
  },
  {
    id: 'COOL_STUDIO',
    labelVi: 'Phòng Lạnh',
    swatchHex: '#CBD4DF',
    accentHex: '#E2E9F2',
  },
  {
    id: 'WARM_ATELIER',
    labelVi: 'Phòng Ấm',
    swatchHex: '#D8B47C',
    accentHex: '#EBCF8F',
  },
  {
    id: 'EVENING_GLOW',
    labelVi: 'Tiệc Tối',
    swatchHex: '#8E6478',
    accentHex: '#C8A97E',
  },
] as const;

export interface ScanStageVisualLayer {
  frontImageUrl: string | null;
  backImageUrl: string | null;
  studioModelId: string | null;
  modelGender: ModelGender;
  accessoryOverlay: AccessoryOverlayLayerDto | null;
  stageOverlays?: AccessoryOverlayLayerDto[];
}

export interface ScanTransitionState {
  phase: ScanTransitionPhase;
  transitionMode: ScanTransitionMode;
  targetScanZone: ScanZone;
  scanningCardProductId: string | null;
  scanningLabelVi: string | null;
  previousLayer: ScanStageVisualLayer | null;
  incomingLayer: ScanStageVisualLayer | null;
  transitionSeq: number;
}

export const INITIAL_SCAN_TRANSITION_STATE: ScanTransitionState = {
  phase: 'IDLE',
  transitionMode: 'VERTICAL_MASK_WIPE',
  targetScanZone: 'FULL_BODY',
  scanningCardProductId: null,
  scanningLabelVi: null,
  previousLayer: null,
  incomingLayer: null,
  transitionSeq: 0,
};

export interface StylingHistorySnapshot {
  studioModelId: string | null;
  modelGender: ModelGender;
  genderSwitchMode: GenderSwitchMode;
  activePresetId: string | null;
  isCustomizedFromPreset: boolean;
  comboHash: string | null;
  comboRecord: ModelOutfitComboDto | null;
  slotsMap: UnifiedSlotsMap;
  hotspots: OutfitHotspotPinDto[];
  accessoryOverlay: AccessoryOverlayLayerDto | null;
  stageOverlays?: AccessoryOverlayLayerDto[];
  tier2ResultImageUrl: string | null;
  frontImageUrl: string | null;
  backImageUrl: string | null;
}

export interface StylingHistoryState {
  entries: StylingHistorySnapshot[];
  index: number;
}

export const MAX_STYLING_HISTORY_STEPS = 15;

function getStylingHistorySnapshotKey(
  snapshot: StylingHistorySnapshot,
): string {
  const extraSlotsKey = [
    OutfitSlot.HEADWEAR,
    OutfitSlot.SOCKS,
    OutfitSlot.FOOTWEAR,
    OutfitSlot.ACCESSORY,
    OutfitSlot.COMPANION,
  ]
    .map(
      (slot) =>
        `${slot}:${toNonEmptyString(snapshot.slotsMap[slot]?.productId) ?? ''}`,
    )
    .join(',');
  return [
    toNonEmptyString(snapshot.studioModelId) ?? '',
    toNonEmptyString(snapshot.comboHash) ?? '',
    toNonEmptyString(snapshot.frontImageUrl) ?? '',
    extraSlotsKey || (toNonEmptyString(snapshot.accessoryOverlay?.productId) ?? ''),
  ].join('|');
}

export function createInitialStylingHistory(
  initial?: StylingHistorySnapshot | null,
): StylingHistoryState {
  if (initial) {
    return {
      entries: [initial],
      index: 0,
    };
  }
  return {
    entries: [],
    index: -1,
  };
}

/**
 * Appends a styling snapshot onto the deterministic history stack:
 * - Skips push if identical to current entry (`studioModelId + comboHash + frontImageUrl + accessoryProductId`).
 * - Discards any redo branch after `state.index`.
 * - Retains at most the latest `maxSteps` (default 15) entries.
 */
export function pushStylingHistorySnapshot(
  state: StylingHistoryState,
  snapshot: StylingHistorySnapshot,
  maxSteps: number = MAX_STYLING_HISTORY_STEPS,
): StylingHistoryState {
  const safeMaxSteps =
    Number.isFinite(maxSteps) && maxSteps >= 1
      ? Math.trunc(maxSteps)
      : MAX_STYLING_HISTORY_STEPS;

  const hasValidCurrent =
    state.entries.length > 0 &&
    state.index >= 0 &&
    state.index < state.entries.length;

  if (hasValidCurrent) {
    const current = state.entries[state.index];
    if (
      current &&
      getStylingHistorySnapshotKey(current) ===
        getStylingHistorySnapshotKey(snapshot)
    ) {
      return state;
    }
  }

  const baseEntries = hasValidCurrent
    ? state.entries.slice(0, state.index + 1)
    : [];
  const nextEntries = [...baseEntries, snapshot];
  const boundedEntries =
    nextEntries.length > safeMaxSteps
      ? nextEntries.slice(nextEntries.length - safeMaxSteps)
      : nextEntries;

  return {
    entries: boundedEntries,
    index: boundedEntries.length - 1,
  };
}

export function stepStylingHistoryUndo(state: StylingHistoryState): {
  nextState: StylingHistoryState;
  snapshot: StylingHistorySnapshot | null;
} {
  if (state.entries.length === 0 || state.index <= 0) {
    return { nextState: state, snapshot: null };
  }
  const nextIndex = Math.min(state.index - 1, state.entries.length - 1);
  const snapshot = state.entries[nextIndex] ?? null;
  if (!snapshot) {
    return { nextState: state, snapshot: null };
  }
  return {
    nextState: {
      entries: state.entries,
      index: nextIndex,
    },
    snapshot,
  };
}

export function stepStylingHistoryRedo(state: StylingHistoryState): {
  nextState: StylingHistoryState;
  snapshot: StylingHistorySnapshot | null;
} {
  if (
    state.entries.length === 0 ||
    state.index < 0 ||
    state.index >= state.entries.length - 1
  ) {
    return { nextState: state, snapshot: null };
  }
  const nextIndex = state.index + 1;
  const snapshot = state.entries[nextIndex] ?? null;
  if (!snapshot) {
    return { nextState: state, snapshot: null };
  }
  return {
    nextState: {
      entries: state.entries,
      index: nextIndex,
    },
    snapshot,
  };
}

/**
 * Computes which outfit slots differ between two `UnifiedSlotsMap` snapshots.
 */
export function diffChangedSlots(
  prevSlots: UnifiedSlotsMap,
  nextSlots: UnifiedSlotsMap,
): OutfitSlot[] {
  const changed: OutfitSlot[] = [];
  for (const slot of UNIFIED_SLOT_DISPLAY_ORDER) {
    const prevId = prevSlots[slot]?.productId ?? null;
    const nextId = nextSlots[slot]?.productId ?? null;
    if (prevId !== nextId) {
      changed.push(slot);
    }
  }
  return changed;
}

/**
 * Deterministically maps a styling action and changed/target slot(s) to the exact
 * vertical scan zone on the studio model canvas:
 * - PRESET / SWITCH_MODEL / ONE_PIECE / >= 2 changed slots -> `FULL_BODY`
 * - Only `TOP` or `OUTERWEAR` -> `UPPER_BODY`
 * - Only `BOTTOM` -> `LOWER_BODY`
 * - Only `ACCESSORY` -> `ACCESSORY_SPOT`
 */
export function resolveTargetScanZone(params: {
  action?:
    | 'PRESET'
    | 'SELECT_GARMENT'
    | 'REMOVE_SLOT'
    | 'SWITCH_MODEL'
    | 'UNDO_REDO';
  changedSlots?: readonly OutfitSlot[];
  targetSlot?: OutfitSlot | null;
}): ScanZone {
  if (params.action === 'PRESET' || params.action === 'SWITCH_MODEL') {
    return 'FULL_BODY';
  }

  const slotList: OutfitSlot[] =
    params.changedSlots && params.changedSlots.length > 0
      ? Array.from(new Set(params.changedSlots))
      : params.targetSlot
        ? [params.targetSlot]
        : [];

  if (slotList.length === 0) {
    return 'FULL_BODY';
  }

  if (slotList.includes(OutfitSlot.ONE_PIECE) || slotList.length >= 2) {
    return 'FULL_BODY';
  }

  const singleSlot = slotList[0];
  switch (singleSlot) {
    case OutfitSlot.HEADWEAR:
    case OutfitSlot.TOP:
    case OutfitSlot.OUTERWEAR:
      return 'UPPER_BODY';
    case OutfitSlot.BOTTOM:
    case OutfitSlot.SOCKS:
    case OutfitSlot.FOOTWEAR:
      return 'LOWER_BODY';
    case OutfitSlot.ACCESSORY:
    case OutfitSlot.COMPANION:
      return 'ACCESSORY_SPOT';
    case OutfitSlot.ONE_PIECE:
    default:
      return 'FULL_BODY';
  }
}

/**
 * Determines whether transitioning between two studio models requires a
 * full-stage cross-glide (`MODEL_GENDER_CROSS_GLIDE`), an instant pre-baked
 * garment cross-dissolve (`SMOOTH_GARMENT_DISSOLVE`), or a vertical mask wipe
 * (`VERTICAL_MASK_WIPE`).
 */
export function resolveScanTransitionMode(
  prevModel: { studioModelId: string | null; modelGender: ModelGender } | null,
  nextModel: { studioModelId: string | null; modelGender: ModelGender } | null,
  options?: { isInstantCacheSwap?: boolean },
): ScanTransitionMode {
  if (!prevModel || !nextModel) {
    return options?.isInstantCacheSwap
      ? 'SMOOTH_GARMENT_DISSOLVE'
      : 'VERTICAL_MASK_WIPE';
  }
  if (
    prevModel.modelGender !== nextModel.modelGender ||
    (Boolean(prevModel.studioModelId) &&
      Boolean(nextModel.studioModelId) &&
      prevModel.studioModelId !== nextModel.studioModelId)
  ) {
    return 'MODEL_GENDER_CROSS_GLIDE';
  }
  if (options?.isInstantCacheSwap) {
    return 'SMOOTH_GARMENT_DISSOLVE';
  }
  return 'VERTICAL_MASK_WIPE';
}

export const TIER2_DEBOUNCE_MS = 350;
export const TIER2_POLL_INTERVAL_MS = 2500;
export const GENDER_BANNER_AUTO_HIDE_MS = 4500;
export const SCAN_WIPE_SAFETY_TIMEOUT_MS = 900;

export interface UseUnifiedModelStylingOptions {
  initialPresetId?: string | null;
  anchorProductId?: string | null;
  anchorProductMeta?: AnchorProductMeta | null;
  initialOccasion?: OutfitOccasion | 'ALL';
  onCartUpdated?: (result: AddOutfitBundleResponseDto) => void;
  onOpenVirtualTryOn?: (
    garments: UnifiedVirtualTryOnGarmentItem[],
    options: OpenTryOnOptionsWithOutfit,
  ) => void;
}

export interface UndoVisualSnapshot {
  comboHash: string | null;
  activeStudioModel: StudioModelDto | null;
  genderSwitchMode: GenderSwitchMode;
  slotsMap: UnifiedSlotsMap;
  comboRecord: ModelOutfitComboDto | null;
  hotspots: OutfitHotspotPinDto[];
  accessoryOverlay: AccessoryOverlayLayerDto | null;
  stageOverlays: AccessoryOverlayLayerDto[];
  tier2ResultImageUrl: string | null;
  activePreset: StorefrontLookbookPresetDto | null;
  isCustomizedFromPreset: boolean;
}

export interface ScanContextMeta {
  seq: number;
  previousLayer: ScanStageVisualLayer;
  targetScanZone: ScanZone;
  transitionMode: ScanTransitionMode;
  scanningCardProductId: string | null;
  scanningLabelVi: string | null;
  actionKind:
    | 'PRESET'
    | 'SELECT_GARMENT'
    | 'REMOVE_SLOT'
    | 'SWITCH_MODEL'
    | 'UNDO_REDO';
}

export function buildStylingHistorySnapshot(params: {
  studioModel: StudioModelDto | null;
  genderSwitchMode: GenderSwitchMode;
  activePresetId: string | null;
  isCustomizedFromPreset: boolean;
  comboHash: string | null;
  comboRecord: ModelOutfitComboDto | null;
  slotsMap: UnifiedSlotsMap;
  hotspots: OutfitHotspotPinDto[];
  accessoryOverlay: AccessoryOverlayLayerDto | null;
  stageOverlays?: AccessoryOverlayLayerDto[];
  tier2ResultImageUrl: string | null;
  frontImageUrl: string | null;
  backImageUrl: string | null;
}): StylingHistorySnapshot {
  return {
    studioModelId: params.studioModel?.id ?? null,
    modelGender: params.studioModel?.gender ?? ModelGender.MALE,
    genderSwitchMode: params.genderSwitchMode,
    activePresetId: params.activePresetId,
    isCustomizedFromPreset: params.isCustomizedFromPreset,
    comboHash: params.comboHash,
    comboRecord: params.comboRecord,
    slotsMap: params.slotsMap,
    hotspots: params.hotspots,
    accessoryOverlay: params.accessoryOverlay,
    stageOverlays:
      params.stageOverlays ??
      buildStageOverlaysFromSlots(params.studioModel, params.slotsMap),
    tier2ResultImageUrl: params.tier2ResultImageUrl,
    frontImageUrl: params.frontImageUrl,
    backImageUrl: params.backImageUrl,
  };
}

export interface UseUnifiedModelStylingResult {
  // Bootstrap & presets
  isBootstrapping: boolean;
  bootstrapError: string | null;
  studioModels: StudioModelDto[];
  presets: StorefrontLookbookPresetDto[];
  occasions: StorefrontModelStylingOccasionSummaryDto[];
  brands: StorefrontBrandOptionDto[];
  selectedOccasion: OutfitOccasion | 'ALL';
  setSelectedOccasion: (occasion: OutfitOccasion | 'ALL') => void;
  filteredPresets: StorefrontLookbookPresetDto[];
  activePreset: StorefrontLookbookPresetDto | null;
  isCustomizedFromPreset: boolean;
  reloadBootstrap: () => Promise<void>;

  // Stage, model & viewing controls
  activeStudioModel: StudioModelDto | null;
  activeModelGender: ModelGender;
  genderSwitchMode: GenderSwitchMode;
  genderSwitchControl: GenderSwitchControlValue;
  setGenderSwitchControl: (control: GenderSwitchControlValue) => Promise<void>;
  activeSide: ModelStageSide;
  setActiveSide: (side: ModelStageSide) => void;
  flipSide: () => void;
  showHotspots: boolean;
  setShowHotspots: (show: boolean) => void;
  toggleHotspots: () => void;
  activeFrontImageUrl: string | null;
  activeBackImageUrl: string | null;
  activeStageImageUrl: string | null;
  canFlipToBack: boolean;
  comboHash: string | null;
  comboRecord: ModelOutfitComboDto | null;
  hotspots: OutfitHotspotPinDto[];
  accessoryOverlay: AccessoryOverlayLayerDto | null;
  stageOverlays: AccessoryOverlayLayerDto[];

  // Slots & derived summaries
  slotsMap: UnifiedSlotsMap;
  slotCards: UnifiedSlotCardState[];
  checkedBundleSummary: CheckedBundleSummary;
  virtualTryOnGarments: UnifiedVirtualTryOnGarmentItem[];
  fabricInspectorItems: FabricInspectorItem[];
  isResolvingSlots: boolean;
  selectPreset: (presetId: string) => Promise<void>;
  selectGarmentForSlot: (
    slot: OutfitSlot,
    product: PendingGenderConfirmTargetProduct,
  ) => Promise<void>;
  removeGarmentFromSlot: (slot: OutfitSlot) => Promise<void>;
  selectSkuForSlot: (slot: OutfitSlot, skuId: string) => void;
  toggleSlotCheckedForCart: (slot: OutfitSlot, checked?: boolean) => void;
  resetToBasePreset: () => Promise<void>;

  // 15-Step Styling Undo/Redo History
  canUndo: boolean;
  canRedo: boolean;
  historyLength: number;
  historyIndex: number;
  undoStylingStep: () => void;
  redoStylingStep: () => void;
  resetToInitialPreset: () => Promise<void>;

  // Studio Camera Framing, Lighting Mood & 3-Phase Scan Transition
  cameraFraming: CameraFraming;
  setCameraFraming: (framing: CameraFraming) => void;
  toggleCameraFraming: () => void;
  lightingMood: LightingMoodPreset;
  setLightingMood: (mood: LightingMoodPreset) => void;
  scanTransition: ScanTransitionState;
  completeScanTransition: (seq?: number) => void;
  scheduleHoverPreload: (url: string | null | undefined) => void;
  cancelHoverPreload: () => void;

  // 3-Tier render orchestration & realtime status
  renderState: UnifiedRenderState;
  renderTier: ModelRenderTier;
  activeRenderJobId: string | null;
  queuePosition: number | null;
  renderError: string | null;
  requiresLoginForTier2: boolean;
  authPromptNoticeVi: string | null;
  retryTier2Render: (qualityMode?: ModelComboRenderQualityMode) => void;

  // Gender switch banner, confirm & undo
  genderSwitchBanner: GenderSwitchBannerState | null;
  dismissGenderSwitchBanner: () => void;
  undoLastGenderSwitch: () => Promise<void>;
  pendingGenderConfirm: PendingGenderConfirmState | null;
  confirmPendingGenderSwitch: () => Promise<void>;
  cancelPendingGenderSwitch: () => void;

  // Wardrobe helper & recommended extras
  recommendedExtras: StorefrontWardrobeCandidateDto[];
  isLoadingRecommendedExtras: boolean;
  loadWardrobeCandidates: (
    query?: StorefrontWardrobeCandidatesQuery,
    signal?: AbortSignal,
  ) => Promise<StorefrontWardrobeCandidatesResponseDto>;

  // Customer authenticated actions (all gated by StorefrontAuthGateProvider)
  isAuthenticated: boolean;
  isAddingBundleToCart: boolean;
  lastBundleCartResult: AddOutfitBundleResponseDto | null;
  bundleCartError: string | null;
  addCheckedBundleToCart: (opts?: {
    packagingOptionId?: string | null;
    giftNote?: string | null;
  }) => Promise<AddOutfitBundleResponseDto | null>;
  savedOutfits: CustomerSavedOutfitDto[];
  isLoadingSavedOutfits: boolean;
  isSavingOutfit: boolean;
  savedOutfitsError: string | null;
  loadSavedOutfits: () => Promise<CustomerSavedOutfitDto[]>;
  saveCurrentOutfit: (
    titleVi: string,
    noteVi?: string | null,
  ) => Promise<CustomerSavedOutfitDto | null>;
  applySavedOutfit: (outfit: CustomerSavedOutfitDto) => Promise<void>;
  deleteSavedOutfit: (id: string) => Promise<boolean>;
  openPersonalVirtualTryOn: () => void;
}

export function getTargetProductId(
  product: PendingGenderConfirmTargetProduct,
): string {
  if ('productId' in product && typeof product.productId === 'string') {
    return product.productId;
  }
  if ('id' in product && typeof product.id === 'string') {
    return product.id;
  }
  return '';
}

export function scrollToModelStylingRoot(): void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  const el = document.getElementById('unified-model-styling-root');
  if (!el || typeof el.scrollIntoView !== 'function') return;
  const reduced =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  el.scrollIntoView({
    behavior: reduced ? 'auto' : 'smooth',
    block: 'start',
  });
}

export function readPresetQueryFallbackFromUrl(): string | null {
  if (typeof window === 'undefined') return null;
  if (!window.location.pathname.startsWith('/phoi-do')) return null;
  try {
    const params = new URLSearchParams(window.location.search);
    const raw =
      params.get('preset') ??
      params.get('presetId') ??
      params.get('presetCode');
    const trimmed = raw?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

export function snapshotSlotsToAssignmentDto(
  snapshotSlots: Partial<Record<OutfitSlot, ModelStylingSnapshotSlot>>,
): OutfitSlotAssignmentDto {
  const defaultSkuIds: Partial<Record<OutfitSlot, string | null>> = {};
  const items: NonNullable<OutfitSlotAssignmentDto['items']> = [];
  for (const slot of UNIFIED_SLOT_DISPLAY_ORDER) {
    const entry = snapshotSlots[slot];
    if (!entry) continue;
    defaultSkuIds[slot] = entry.skuId;
    items.push({
      slot,
      productId: entry.productId,
      skuId: entry.skuId,
      sizeCode: entry.sizeCode,
      colorName: entry.colorName,
      selectedForPurchase: entry.checkedForCart,
    });
  }
  return {
    headwearProductId: snapshotSlots[OutfitSlot.HEADWEAR]?.productId ?? null,
    topProductId: snapshotSlots[OutfitSlot.TOP]?.productId ?? null,
    bottomProductId: snapshotSlots[OutfitSlot.BOTTOM]?.productId ?? null,
    onePieceProductId: snapshotSlots[OutfitSlot.ONE_PIECE]?.productId ?? null,
    outerwearProductId: snapshotSlots[OutfitSlot.OUTERWEAR]?.productId ?? null,
    socksProductId: snapshotSlots[OutfitSlot.SOCKS]?.productId ?? null,
    footwearProductId: snapshotSlots[OutfitSlot.FOOTWEAR]?.productId ?? null,
    accessoryProductId: snapshotSlots[OutfitSlot.ACCESSORY]?.productId ?? null,
    companionProductId: snapshotSlots[OutfitSlot.COMPANION]?.productId ?? null,
    defaultSkuIds,
    items,
  };
}

export function buildSnapshotFromSlotsMap(params: {
  activePresetId: string | null;
  activeStudioModelId: string | null;
  activeModelGender: ModelGender | 'FEMALE' | 'MALE';
  genderSwitchMode: GenderSwitchMode | 'AUTO' | 'PINNED';
  viewSide: ModelStageSide;
  slotsMap: UnifiedSlotsMap;
  fallbackSlotsDto?: OutfitSlotAssignmentDto | null;
  returnPath?: string;
}): ModelStylingSnapshot {
  const slots: Partial<Record<OutfitSlot, ModelStylingSnapshotSlot>> = {};
  for (const card of getOrderedSlotCards(params.slotsMap)) {
    slots[card.slot] = {
      productId: card.productId,
      skuId: card.selectedSkuId,
      sizeCode: card.selectedSizeCode,
      colorName: card.selectedColorName,
      checkedForCart: Boolean(card.checkedForCart && card.inStock && card.availableQty > 0),
    };
  }

  if (params.fallbackSlotsDto) {
    const dto = params.fallbackSlotsDto;
    const pairs: ReadonlyArray<[OutfitSlot, string | null | undefined]> = [
      [OutfitSlot.ONE_PIECE, dto.onePieceProductId],
      [OutfitSlot.HEADWEAR, dto.headwearProductId],
      [OutfitSlot.TOP, dto.topProductId],
      [OutfitSlot.BOTTOM, dto.bottomProductId],
      [OutfitSlot.OUTERWEAR, dto.outerwearProductId],
      [OutfitSlot.SOCKS, dto.socksProductId],
      [OutfitSlot.FOOTWEAR, dto.footwearProductId],
      [OutfitSlot.ACCESSORY, dto.accessoryProductId],
      [OutfitSlot.COMPANION, dto.companionProductId],
    ];
    for (const [slot, productId] of pairs) {
      if (productId && !slots[slot]) {
        const dtoItem = dto.items?.find((it) => it.slot === slot);
        slots[slot] = {
          productId,
          skuId: dtoItem?.skuId ?? dto.defaultSkuIds?.[slot] ?? null,
          sizeCode: dtoItem?.sizeCode ?? null,
          colorName: dtoItem?.colorName ?? null,
          checkedForCart: dtoItem?.selectedForPurchase ?? true,
        };
      }
    }
  }

  return {
    activePresetId: params.activePresetId,
    activeStudioModelId: params.activeStudioModelId,
    activeModelGender:
      params.activeModelGender === 'FEMALE' ? 'FEMALE' : 'MALE',
    genderSwitchMode:
      params.genderSwitchMode === GenderSwitchMode.PINNED ? 'PINNED' : 'AUTO',
    viewSide: params.viewSide === 'BACK' ? 'BACK' : 'FRONT',
    slots,
    returnPath: params.returnPath || getCurrentReturnPath(),
    createdAt: Date.now(),
  };
}

export function doesCurrentStateMatchSnapshot(
  currentModelId: string | null,
  currentSlotsMap: UnifiedSlotsMap,
  snapshot: ModelStylingSnapshot,
): boolean {
  if (
    snapshot.activeStudioModelId &&
    currentModelId !== snapshot.activeStudioModelId
  ) {
    return false;
  }
  for (const slot of UNIFIED_SLOT_DISPLAY_ORDER) {
    const expectedId = snapshot.slots[slot]?.productId ?? null;
    const actualId = currentSlotsMap[slot]?.productId ?? null;
    if (expectedId !== actualId) {
      return false;
    }
  }
  return true;
}

export function persistActiveStudioSnapshot(slotsMap: UnifiedSlotsMap): void {
  const entries: Partial<Record<OutfitSlot, ActiveStudioOutfitSlotEntry>> = {};
  for (const card of getOrderedSlotCards(slotsMap)) {
    const matchedSku = card.selectedSkuId
      ? card.skus.find((sku) => sku.skuId === card.selectedSkuId)
      : card.skus[0];
    entries[card.slot] = {
      productId: card.productId,
      ...(matchedSku?.variantId ? { variantId: matchedSku.variantId } : {}),
      ...(card.selectedSkuId ? { skuId: card.selectedSkuId } : {}),
      slug: card.slug,
      productName: card.title,
      ...(card.selectedColorName ? { colorName: card.selectedColorName } : {}),
      ...(card.selectedSizeCode ? { sizeCode: card.selectedSizeCode } : {}),
      imageUrl: card.imageUrl,
    };
  }
  saveActiveStudioOutfitSnapshot({
    updatedAt: new Date().toISOString(),
    slots: entries,
  });
}

export function deriveBrandsFromPresets(
  presets: readonly StorefrontLookbookPresetDto[],
): StorefrontBrandOptionDto[] {
  const seenProducts = new Set<string>();
  const brandMap = new Map<string, StorefrontBrandOptionDto>();

  for (const preset of presets) {
    for (const prod of preset.resolvedProducts ?? []) {
      const pid = prod.productId?.trim();
      if (!pid || seenProducts.has(pid)) continue;
      seenProducts.add(pid);

      const rawName = prod.brandName?.trim();
      const rawSlug = prod.brandSlug?.trim();
      if (!rawName && !rawSlug) continue;

      const slug = (rawSlug || rawName || '')
        .toLowerCase()
        .replace(/\s+/g, '-');
      const name = rawName || rawSlug || 'TryVibe Fashion Store';
      const id = prod.brandId?.trim() || slug;

      const existing = brandMap.get(slug);
      if (existing) {
        existing.productCount += 1;
      } else {
        brandMap.set(slug, { id, slug, name, productCount: 1 });
      }
    }
  }

  return Array.from(brandMap.values()).sort((a, b) => {
    if (b.productCount !== a.productCount) {
      return b.productCount - a.productCount;
    }
    return a.name.localeCompare(b.name, 'vi');
  });
}

export const RECOMMENDED_SLOT_PRIORITY: Readonly<Record<OutfitSlot, number>> = {
  [OutfitSlot.FOOTWEAR]: 0,
  [OutfitSlot.ACCESSORY]: 1,
  [OutfitSlot.HEADWEAR]: 2,
  [OutfitSlot.SOCKS]: 3,
  [OutfitSlot.OUTERWEAR]: 4,
  [OutfitSlot.COMPANION]: 5,
  [OutfitSlot.BOTTOM]: 6,
  [OutfitSlot.TOP]: 7,
  [OutfitSlot.ONE_PIECE]: 8,
};

export function isDedicatedTransparentCutoutUrl(
  cutoutUrl: string | null | undefined,
  flatProductImageUrl?: string | null,
): boolean {
  const clean = cutoutUrl?.trim() ?? '';
  if (!clean) return false;
  const pathOnly = (clean.split(/[?#]/)[0] ?? '').toLowerCase();
  if (/\/(products|campaigns|studio-looks|seed)\//.test(pathOnly)) {
    return false;
  }
  const isValidFormat =
    pathOnly.endsWith('.png') ||
    (pathOnly.endsWith('.webp') && pathOnly.includes('/studio-alpha/'));
  if (!isValidFormat) return false;
  if (flatProductImageUrl && flatProductImageUrl.trim() === clean) {
    return false;
  }
  return true;
}

export function isSocksOccludedByLongBottom(
  slotsMap: UnifiedSlotsMap,
): boolean {
  if (!slotsMap[OutfitSlot.SOCKS]) return false;
  const bottomCard = slotsMap[OutfitSlot.BOTTOM];
  if (bottomCard) {
    return !isShortBottomGarment({
      title: bottomCard.title,
      slug: bottomCard.slug,
      categoryName: bottomCard.subCategory,
    });
  }
  const onePieceCard = slotsMap[OutfitSlot.ONE_PIECE];
  if (onePieceCard) {
    return !isShortBottomGarment({
      title: onePieceCard.title,
      slug: onePieceCard.slug,
      categoryName: onePieceCard.subCategory,
    });
  }
  return false;
}

export const STAGE_BODY_OVERLAY_SLOTS = [
  OutfitSlot.SOCKS,
  OutfitSlot.FOOTWEAR,
  OutfitSlot.ACCESSORY,
  OutfitSlot.HEADWEAR,
] as const;

export const SOCKS_OCCLUDED_STATUS_NOTE_VI = 'Đang mang dưới gấu quần';
export const BELT_OCCLUDED_BY_OUTERWEAR_NOTE_VI =
  'Đang đeo dưới lớp áo khoác';
export const COMPANION_TRAY_BADGE_VI = 'Mang kèm bộ phối';

export function isWaistBeltGarment(item: {
  title?: string | null;
  slug?: string | null;
  subCategory?: string | null;
  categoryName?: string | null;
}): boolean {
  const probe = foldVietnamese(
    [item.title, item.slug, item.subCategory, item.categoryName]
      .filter(Boolean)
      .join(' '),
  );
  return /\b(that-lung|that lung|day-nit|day nit|belt)\b/.test(probe);
}

export function isBeltOccludedByOuterwear(
  slotsMap: UnifiedSlotsMap,
  stageOverlays?: readonly AccessoryOverlayLayerDto[] | null,
): boolean {
  const accCard = slotsMap[OutfitSlot.ACCESSORY];
  if (!accCard || !slotsMap[OutfitSlot.OUTERWEAR]) return false;
  if (Array.isArray(stageOverlays)) {
    const matched = stageOverlays.find(
      (ov) =>
        ov.slot === OutfitSlot.ACCESSORY || ov.productId === accCard.productId,
    ) as (AccessoryOverlayLayerDto & { hiddenByOuterwear?: boolean }) | undefined;
    if (matched?.hiddenByOuterwear) return true;
    if (matched?.anchorZone === 'WAIST') return true;
  }
  return isWaistBeltGarment(accCard);
}

export function buildStageOverlaysFromSlots(
  studioModel: StudioModelDto | null,
  slotsMap: UnifiedSlotsMap,
  serverOverlays?: readonly AccessoryOverlayLayerDto[] | null,
): AccessoryOverlayLayerDto[] {
  const socksOccluded = isSocksOccludedByLongBottom(slotsMap);
  const hasOuterwear = Boolean(slotsMap[OutfitSlot.OUTERWEAR]);
  const layers: AccessoryOverlayLayerDto[] = [];

  for (const slot of STAGE_BODY_OVERLAY_SLOTS) {
    const card = slotsMap[slot];
    if (!card || card.isCompanionOnly) continue;

    const zIndex = STAGE_OVERLAY_Z_INDEX[slot];
    const hiddenByLongBottom = slot === OutfitSlot.SOCKS && socksOccluded;
    const beltOccluded =
      slot === OutfitSlot.ACCESSORY &&
      hasOuterwear &&
      isWaistBeltGarment(card);
    const statusNoteVi = hiddenByLongBottom
      ? SOCKS_OCCLUDED_STATUS_NOTE_VI
      : beltOccluded
        ? BELT_OCCLUDED_BY_OUTERWEAR_NOTE_VI
        : null;

    const matchedServer = serverOverlays?.find(
      (ov) =>
        ov.productId === card.productId && (!ov.slot || ov.slot === slot),
    ) as (AccessoryOverlayLayerDto & { hiddenByOuterwear?: boolean }) | undefined;

    if (
      matchedServer &&
      (hiddenByLongBottom ||
        beltOccluded ||
        matchedServer.hiddenByOuterwear ||
        isDedicatedTransparentCutoutUrl(
          matchedServer.accessoryCutoutUrl,
          card.imageUrl,
        ))
    ) {
      const serverHiddenOuterwear = Boolean(
        matchedServer.hiddenByOuterwear ??
          (hasOuterwear &&
            (matchedServer.anchorZone === 'WAIST' || beltOccluded)),
      );
      layers.push({
        ...matchedServer,
        slot,
        zIndex: matchedServer.zIndex ?? zIndex,
        hiddenByLongBottom: Boolean(
          matchedServer.hiddenByLongBottom ?? hiddenByLongBottom,
        ),
        ...(serverHiddenOuterwear ? { hiddenByOuterwear: true } : {}),
        statusNoteVi:
          matchedServer.statusNoteVi ??
          (serverHiddenOuterwear
            ? BELT_OCCLUDED_BY_OUTERWEAR_NOTE_VI
            : statusNoteVi),
      } as AccessoryOverlayLayerDto);
      continue;
    }

    if (!studioModel) continue;

    const validCutout = isDedicatedTransparentCutoutUrl(
      card.accessoryCutoutUrl,
      card.imageUrl,
    )
      ? (card.accessoryCutoutUrl?.trim() ?? null)
      : null;

    if (!validCutout && !hiddenByLongBottom && !beltOccluded) continue;

    const built = buildAccessoryOverlayLayer({
      studioModel,
      accessoryProduct: {
        productId: card.productId,
        slot,
        title: card.title,
        categoryName: card.subCategory,
        accessoryCutoutUrl: validCutout,
        flatAssetUrl: null,
        imageUrl: null,
        physicalWidthCm: card.physicalWidthCm,
        zIndex,
        hiddenByLongBottom,
        statusNoteVi,
      },
    });
    const builtHiddenOuterwear =
      hasOuterwear && (built.anchorZone === 'WAIST' || beltOccluded);
    layers.push({
      ...built,
      accessoryCutoutUrl: validCutout,
      ...(builtHiddenOuterwear
        ? {
            hiddenByOuterwear: true,
            statusNoteVi: BELT_OCCLUDED_BY_OUTERWEAR_NOTE_VI,
          }
        : {}),
    } as AccessoryOverlayLayerDto);
  }

  return layers.sort((a, b) => (a.zIndex ?? 10) - (b.zIndex ?? 10));
}

export const STAGE_3D_WEARABLE_SLOT_ORDER: readonly OutfitSlot[] = [
  OutfitSlot.HEADWEAR,
  OutfitSlot.TOP,
  OutfitSlot.ONE_PIECE,
  OutfitSlot.BOTTOM,
  OutfitSlot.SOCKS,
  OutfitSlot.FOOTWEAR,
  OutfitSlot.OUTERWEAR,
  OutfitSlot.ACCESSORY,
] as const;

export interface Resolved3DStageGarmentLayer {
  slot: OutfitSlot;
  productId: string;
  slug: string;
  title: string;
  model3dUrl: string;
  colorName: string | null;
  renderedColorName: string | null;
  colorHex: string | null;
  isColorVariantOverride: boolean;
}

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

function resolveVietnameseColorHexFallback(
  colorLabel: string | null | undefined,
): string | null {
  const norm = toNonEmptyString(colorLabel)?.toLowerCase();
  if (!norm) return null;
  if (norm.includes('trắng') || norm.includes('white')) return '#F5F5F3';
  if (norm.includes('xám đậm') || norm.includes('charcoal') || norm.includes('chì')) {
    return '#3F444C';
  }
  if (norm.includes('xám') || norm.includes('grey') || norm.includes('gray')) {
    return '#8E939C';
  }
  if (norm.includes('xanh jean nhạt') || norm.includes('wash')) return '#8EA6C0';
  if (norm.includes('xanh dương nhạt') || norm.includes('sky')) return '#CBDCEB';
  if (norm.includes('navy') || norm.includes('xanh đen')) return '#1F2A3C';
  if (norm.includes('xanh jean') || norm.includes('denim')) return '#4A6482';
  if (norm.includes('rêu') || norm.includes('olive')) return '#4B533B';
  if (norm.includes('nâu') || norm.includes('brown') || norm.includes('bò')) {
    return '#5A3E2B';
  }
  if (norm.includes('be') || norm.includes('kem') || norm.includes('cát')) {
    return '#D8CEC0';
  }
  if (norm.includes('đen') || norm.includes('black')) return '#1C1E22';
  return null;
}

export interface Occluded3DStageGarmentNote {
  slot: OutfitSlot;
  productId: string;
  title: string;
  reasonVi: string;
}

export interface Resolved3DStagePlan {
  avatarGlbUrl: string;
  visibleLayers: Resolved3DStageGarmentLayer[];
  occludedLayers: Occluded3DStageGarmentNote[];
  pendingGlbCards: UnifiedSlotCardState[];
  companionCards: UnifiedSlotCardState[];
}

/**
 * Pure 3D Wardrobe Layer & Physical Occlusion Resolver for `StudioAvatar3DCanvas`:
 * - Simultaneously mounts all active wearable `.glb` slots aligned at `(0, 0, 0)`.
 * - Hides `SOCKS` `.glb` under long pants (`BOTTOM` not short), while showing `SOCKS` with Quần Short.
 * - Hides waist belt (`ACCESSORY` belt) under `OUTERWEAR`, while keeping Backpacks / Tote / Messenger bags visible outside `OUTERWEAR`.
 * - Separates `COMPANION` items (Perfume, Wallet, Boxer) cleanly from the 3D avatar stage.
 */
export function resolveActive3DStageLayers(
  slotsMap: UnifiedSlotsMap,
  avatarGlbUrl: string = CANONICAL_MALE_AVATAR_GLB_URL,
): Resolved3DStagePlan {
  const visibleLayers: Resolved3DStageGarmentLayer[] = [];
  const occludedLayers: Occluded3DStageGarmentNote[] = [];
  const pendingGlbCards: UnifiedSlotCardState[] = [];
  const companionCards: UnifiedSlotCardState[] = [];

  const socksOccluded = isSocksOccludedByLongBottom(slotsMap);
  const hasOuterwear = Boolean(slotsMap[OutfitSlot.OUTERWEAR]);

  const companion = slotsMap[OutfitSlot.COMPANION];
  if (companion) {
    companionCards.push(companion);
  }

  for (const slot of STAGE_3D_WEARABLE_SLOT_ORDER) {
    const card = slotsMap[slot];
    if (!card) continue;
    if (card.isCompanionOnly) {
      companionCards.push(card);
      continue;
    }

    if (slot === OutfitSlot.SOCKS && socksOccluded) {
      occludedLayers.push({
        slot,
        productId: card.productId,
        title: card.title,
        reasonVi: SOCKS_OCCLUDED_STATUS_NOTE_VI,
      });
      continue;
    }

    if (
      slot === OutfitSlot.ACCESSORY &&
      hasOuterwear &&
      isWaistBeltGarment(card)
    ) {
      occludedLayers.push({
        slot,
        productId: card.productId,
        title: card.title,
        reasonVi: BELT_OCCLUDED_BY_OUTERWEAR_NOTE_VI,
      });
      continue;
    }

    const cleanGlbUrl = normalizeStorefrontModel3dGlbUrl(card.model3dUrl);
    if (!cleanGlbUrl) {
      pendingGlbCards.push(card);
      continue;
    }

    const matchedSku = card.selectedSkuId
      ? card.skus.find((sku) => sku.skuId === card.selectedSkuId)
      : card.skus[0];
    const selectedColorName =
      toNonEmptyString(card.selectedColorName) ??
      toNonEmptyString(matchedSku?.colorName);
    const renderedColorName =
      toNonEmptyString(card.renderedColorName) ??
      toNonEmptyString(card.skus[0]?.colorName);
    const rawHex =
      (matchedSku?.colorHex && HEX_COLOR_RE.test(matchedSku.colorHex.trim())
        ? matchedSku.colorHex.trim()
        : null) ??
      (selectedColorName
        ? card.skus
            .find(
              (sku) =>
                sku.colorName.trim().toLowerCase() ===
                  selectedColorName.toLowerCase() &&
                Boolean(sku.colorHex && HEX_COLOR_RE.test(sku.colorHex.trim())),
            )
            ?.colorHex?.trim() ?? null
        : null) ??
      resolveVietnameseColorHexFallback(selectedColorName);
    const isColorVariantOverride = Boolean(
      selectedColorName &&
        renderedColorName &&
        selectedColorName.toLowerCase() !== renderedColorName.toLowerCase(),
    );

    visibleLayers.push({
      slot,
      productId: card.productId,
      slug: card.slug,
      title: card.title,
      model3dUrl: cleanGlbUrl,
      colorName: selectedColorName,
      renderedColorName,
      colorHex: rawHex,
      isColorVariantOverride,
    });
  }

  return {
    avatarGlbUrl,
    visibleLayers,
    occludedLayers,
    pendingGlbCards,
    companionCards,
  };
}

export { NON_GPU_OVERLAY_OR_COMPANION_SLOTS };

export function isCandidateInStock(item: StorefrontWardrobeCandidateDto): boolean {
  if (item.inStock === false) return false;
  const qty = item.availableQty ?? item.totalAvailableQty;
  if (typeof qty === 'number' && Number.isFinite(qty)) {
    return qty > 0;
  }
  if (Array.isArray(item.skus) && item.skus.length > 0) {
    return item.skus.some((sku) => sku.availableQty > 0 && sku.inStock !== false);
  }
  return Boolean(item.inStock);
}

export function isCandidateCompatibleWithModelGender(
  item: StorefrontWardrobeCandidateDto,
  modelGender: ModelGender,
): boolean {
  if (item.genderAffinity === GenderAffinity.UNISEX) return true;
  if (modelGender === ModelGender.MALE) {
    return item.genderAffinity === GenderAffinity.MALE;
  }
  return item.genderAffinity === GenderAffinity.FEMALE;
}

export function buildAccessoryOverlayFromSlots(
  studioModel: StudioModelDto | null,
  slotsMap: UnifiedSlotsMap,
  serverOverlays?: readonly AccessoryOverlayLayerDto[] | null,
): AccessoryOverlayLayerDto | null {
  const overlays = buildStageOverlaysFromSlots(
    studioModel,
    slotsMap,
    serverOverlays,
  ).filter(
    (ov) =>
      !ov.hiddenByLongBottom &&
      !(ov as AccessoryOverlayLayerDto & { hiddenByOuterwear?: boolean })
        .hiddenByOuterwear &&
      Boolean(ov.accessoryCutoutUrl),
  );
  if (overlays.length === 0) return null;
  return (
    overlays.find((ov) => ov.slot === OutfitSlot.ACCESSORY) ??
    overlays.find((ov) => ov.slot === OutfitSlot.FOOTWEAR) ??
    overlays[0] ??
    null
  );
}

export function selectRecommendedExtraCandidates(params: {
  slotCards: readonly UnifiedSlotCardState[];
  recommendedPool: readonly StorefrontWardrobeCandidateDto[];
  presets: readonly StorefrontLookbookPresetDto[];
  activeModelGender: ModelGender;
}): StorefrontWardrobeCandidateDto[] {
  const { slotCards, recommendedPool, presets, activeModelGender } = params;
  const wornProductIds = new Set<string>();
  const wornSlots = new Set<OutfitSlot>();
  for (const card of slotCards) {
    wornProductIds.add(card.productId);
    wornSlots.add(card.slot);
  }

  const deduped = new Map<string, StorefrontWardrobeCandidateDto>();
  for (const item of recommendedPool) {
    if (item.productId && !deduped.has(item.productId)) {
      deduped.set(item.productId, item);
    }
  }
  for (const preset of presets) {
    for (const prod of preset.resolvedProducts ?? []) {
      if (prod.productId && !deduped.has(prod.productId)) {
        deduped.set(prod.productId, prod);
      }
    }
  }

  const eligible = Array.from(deduped.values()).filter(
    (item) => !wornProductIds.has(item.productId) && isCandidateInStock(item),
  );

  const genderMatched = eligible.filter((item) =>
    isCandidateCompatibleWithModelGender(item, activeModelGender),
  );
  const pool = genderMatched.length >= 3 ? genderMatched : eligible;

  const sorted = [...pool].sort((a, b) => {
    const aMissingBoost = wornSlots.has(a.outfitSlot) ? 10 : 0;
    const bMissingBoost = wornSlots.has(b.outfitSlot) ? 10 : 0;
    const aRank =
      aMissingBoost + (RECOMMENDED_SLOT_PRIORITY[a.outfitSlot] ?? 5);
    const bRank =
      bMissingBoost + (RECOMMENDED_SLOT_PRIORITY[b.outfitSlot] ?? 5);
    if (aRank !== bRank) return aRank - bRank;

    const aPrebaked = a.isInstantPrebaked ? 0 : 1;
    const bPrebaked = b.isInstantPrebaked ? 0 : 1;
    if (aPrebaked !== bPrebaked) return aPrebaked - bPrebaked;

    return a.productId.localeCompare(b.productId);
  });

  const picked: StorefrontWardrobeCandidateDto[] = [];
  const pickedSlots = new Set<OutfitSlot>();
  for (const item of sorted) {
    if (picked.length >= 3) break;
    if (!pickedSlots.has(item.outfitSlot)) {
      picked.push(item);
      pickedSlots.add(item.outfitSlot);
    }
  }
  for (const item of sorted) {
    if (picked.length >= 3) break;
    if (!picked.some((p) => p.productId === item.productId)) {
      picked.push(item);
    }
  }
  return picked;
}
