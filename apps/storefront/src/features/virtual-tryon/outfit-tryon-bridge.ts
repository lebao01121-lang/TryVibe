import {
  FitType,
  Gender,
  OutfitSlot,
  ProductStatus,
  SizeCode,
  StockStatusSummary,
  StretchLevel,
  TryOnGarmentCategory,
  type ProductSpuDto,
} from '@atelier/contracts';

// ============================================================================
// Shared Multi-Garment Try-On Bridge Contracts (100% aligned with p5-auth-pending)
// ============================================================================

export type OutfitTryOnWearableSlot = 'ONE_PIECE' | 'TOP' | 'BOTTOM' | 'OUTERWEAR';

export interface OutfitTryOnWearableItem {
  productId: string;
  slug: string;
  title: string;
  outfitSlot: OutfitTryOnWearableSlot;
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

export type ModalTryOnSlot = 'onePiece' | 'upper' | 'lower' | 'outerwear';

export interface SequentialP1TryOnStep {
  stepIndex: number;
  totalSteps: number;
  priorityClass: 'P1_PRIVATE_USER_TRYON';
  bucketPolicy: 'atelier-private-tryon';
  ttlSeconds: 900;
  outfitSlot: OutfitTryOnWearableSlot;
  tryOnSlot: ModalTryOnSlot;
  garmentCategory: TryOnGarmentCategory;
  garment: OutfitTryOnWearableItem;
  stageLabelVi: string;
}

export interface TryOnModalBundleItemInput {
  slot: OutfitSlot;
  productId: string;
  skuId: string;
  sizeCode?: string;
  colorName?: string;
  qty: 1;
  selectedForPurchase: true;
  fromAiTryon: true;
  productName: string;
  titleSnapshot: string;
  unitPriceVnd: number;
  imageUrl: string | null;
}

export interface TryOnModalBundleRequestPayload {
  studioModelId?: string;
  comboHash?: string;
  lookbookPresetId?: string;
  items: TryOnModalBundleItemInput[];
}

export interface BuildBundleFromTryOnModalOptions {
  studioModelId?: string | null;
  comboHash?: string | null;
  sourcePresetId?: string | null;
  selectedWearablesMap?: Readonly<Record<string, boolean>>;
  fallbackSizeCode?: string | null;
}

const WEARABLE_SLOT_RANK: Readonly<Record<OutfitTryOnWearableSlot, number>> = {
  ONE_PIECE: 0,
  TOP: 1,
  BOTTOM: 2,
  OUTERWEAR: 3,
};

function isWearableOutfitSlot(value: unknown): value is OutfitTryOnWearableSlot {
  return (
    value === 'ONE_PIECE' ||
    value === 'TOP' ||
    value === 'BOTTOM' ||
    value === 'OUTERWEAR'
  );
}

function toCleanString(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function toSafePriceVnd(value: number | null | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.round(value);
}

function toSafeAvailableQty(value: number | null | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.floor(value);
}

export function mapOutfitSlotToModalSlot(
  slot: OutfitTryOnWearableSlot,
): ModalTryOnSlot {
  switch (slot) {
    case 'ONE_PIECE':
      return 'onePiece';
    case 'BOTTOM':
      return 'lower';
    case 'OUTERWEAR':
      return 'outerwear';
    case 'TOP':
    default:
      return 'upper';
  }
}

export function mapOutfitSlotToTryOnCategory(
  slot: OutfitTryOnWearableSlot,
): TryOnGarmentCategory {
  switch (slot) {
    case 'ONE_PIECE':
      return TryOnGarmentCategory.OVERALL;
    case 'BOTTOM':
      return TryOnGarmentCategory.LOWER;
    case 'TOP':
    case 'OUTERWEAR':
    default:
      return TryOnGarmentCategory.UPPER;
  }
}

function mapWearableSlotToContractOutfitSlot(
  slot: OutfitTryOnWearableSlot,
): OutfitSlot {
  switch (slot) {
    case 'ONE_PIECE':
      return OutfitSlot.ONE_PIECE;
    case 'BOTTOM':
      return OutfitSlot.BOTTOM;
    case 'OUTERWEAR':
      return OutfitSlot.OUTERWEAR;
    case 'TOP':
    default:
      return OutfitSlot.TOP;
  }
}

/**
 * Builds the deterministic sequential P1 CatVTON try-on pipeline for a multi-garment
 * outfit on `P1_PRIVATE_USER_TRYON` (`atelier-private-tryon`, TTL 15 minutes):
 * - Strictly filters out any `ACCESSORY` or non-wearable entries so accessories
 *   NEVER enter the GPU VTON pipeline.
 * - Preserves strict garment layering order:
 *     - `ONE_PIECE` -> `OUTERWEAR` (drops conflicting `TOP`/`BOTTOM` if `ONE_PIECE` is worn)
 *     - `TOP` -> `BOTTOM` -> `OUTERWEAR`
 * - Generates clear Vietnamese progress labels (`"Bước 1/2: Đang ướm ..."`, `"Bước 2/2: Đang ghép ..."`).
 */
export function buildSequentialP1TryOnSteps(
  wearableGarments: readonly (
    | OutfitTryOnWearableItem
    | (Omit<OutfitTryOnWearableItem, 'outfitSlot'> & { outfitSlot: string })
  )[],
): SequentialP1TryOnStep[] {
  if (!Array.isArray(wearableGarments) || wearableGarments.length === 0) {
    return [];
  }

  const bySlot = new Map<OutfitTryOnWearableSlot, OutfitTryOnWearableItem>();

  for (const rawItem of wearableGarments) {
    if (!rawItem || typeof rawItem !== 'object') continue;
    const rawSlot = String(rawItem.outfitSlot ?? '').trim().toUpperCase();
    if (rawSlot === 'ACCESSORY' || !isWearableOutfitSlot(rawSlot)) {
      continue;
    }
    const productId = toCleanString(rawItem.productId);
    if (!productId) continue;
    if (bySlot.has(rawSlot)) continue;

    bySlot.set(rawSlot, {
      productId,
      slug: toCleanString(rawItem.slug) ?? productId,
      title: toCleanString(rawItem.title) ?? 'Thiết kế TryVibe',
      outfitSlot: rawSlot,
      skuId: toCleanString(rawItem.skuId),
      sizeCode: toCleanString(rawItem.sizeCode),
      colorName: toCleanString(rawItem.colorName),
      garmentImageUrl: toCleanString(rawItem.garmentImageUrl) ?? '',
      priceVnd: toSafePriceVnd(rawItem.priceVnd),
      availableQty: toSafeAvailableQty(rawItem.availableQty),
    });
  }

  // If a full ONE_PIECE is active, remove separate TOP/BOTTOM to preserve valid silhouette layering
  if (bySlot.has('ONE_PIECE')) {
    bySlot.delete('TOP');
    bySlot.delete('BOTTOM');
  }

  const orderedItems = Array.from(bySlot.values()).sort(
    (a, b) => WEARABLE_SLOT_RANK[a.outfitSlot] - WEARABLE_SLOT_RANK[b.outfitSlot],
  );

  const totalSteps = orderedItems.length;
  return orderedItems.map((garment, idx) => {
    const stepIndex = idx + 1;
    const actionVerb = idx === 0 ? 'Đang ướm' : 'Đang ghép';
    return {
      stepIndex,
      totalSteps,
      priorityClass: 'P1_PRIVATE_USER_TRYON',
      bucketPolicy: 'atelier-private-tryon',
      ttlSeconds: 900,
      outfitSlot: garment.outfitSlot,
      tryOnSlot: mapOutfitSlotToModalSlot(garment.outfitSlot),
      garmentCategory: mapOutfitSlotToTryOnCategory(garment.outfitSlot),
      garment,
      stageLabelVi: `Bước ${stepIndex}/${totalSteps}: ${actionVerb} ${garment.title}...`,
    };
  });
}

export function formatSequentialP1ProgressTrailVi(
  steps: readonly SequentialP1TryOnStep[],
): string {
  return steps.map((step) => step.stageLabelVi).join(' → ');
}

/**
 * Builds the exact `POST /bff/v1/customers/me/cart/outfit-bundle` request payload
 * from the active Try-On Modal outfit:
 * - Includes all in-stock (`availableQty > 0`) wearable garments with a valid `skuId`.
 * - Includes all in-stock (`availableQty > 0`) companion accessories whose selection
 *   is checked in `selectedAccessoriesMap` (falling back to `checkedForCart`).
 * - Strictly excludes any item with `availableQty <= 0` or missing `skuId`.
 */
export function buildBundleRequestFromTryOnModal(
  wearableGarments: readonly OutfitTryOnWearableItem[],
  companionAccessories: readonly OutfitTryOnAccessoryItem[] = [],
  selectedAccessoriesMap: Readonly<Record<string, boolean>> = {},
  options?: BuildBundleFromTryOnModalOptions,
): TryOnModalBundleRequestPayload {
  const orderedSteps = buildSequentialP1TryOnSteps(wearableGarments);
  const items: TryOnModalBundleItemInput[] = [];
  const seenSkuIds = new Set<string>();
  const fallbackSizeCode = toCleanString(options?.fallbackSizeCode);

  for (const step of orderedSteps) {
    const garment = step.garment;
    if (toSafeAvailableQty(garment.availableQty) <= 0) continue;
    if (options?.selectedWearablesMap?.[garment.productId] === false) continue;

    const skuId = toCleanString(garment.skuId);
    if (!skuId || seenSkuIds.has(skuId)) continue;
    seenSkuIds.add(skuId);

    const sizeCode = toCleanString(garment.sizeCode) ?? fallbackSizeCode;
    const colorName = toCleanString(garment.colorName);

    items.push({
      slot: mapWearableSlotToContractOutfitSlot(garment.outfitSlot),
      productId: garment.productId,
      skuId,
      ...(sizeCode ? { sizeCode } : {}),
      ...(colorName ? { colorName } : {}),
      qty: 1,
      selectedForPurchase: true,
      fromAiTryon: true,
      productName: garment.title,
      titleSnapshot: garment.title,
      unitPriceVnd: toSafePriceVnd(garment.priceVnd),
      imageUrl: toCleanString(garment.garmentImageUrl),
    });
  }

  for (const accessory of companionAccessories) {
    if (!accessory || typeof accessory !== 'object') continue;
    if (toSafeAvailableQty(accessory.availableQty) <= 0) continue;

    const productId = toCleanString(accessory.productId);
    const skuId = toCleanString(accessory.skuId);
    if (!productId || !skuId || seenSkuIds.has(skuId)) continue;

    const hasProductKey = Object.prototype.hasOwnProperty.call(
      selectedAccessoriesMap,
      productId,
    );
    const hasSkuKey = Object.prototype.hasOwnProperty.call(
      selectedAccessoriesMap,
      skuId,
    );
    const isChecked = hasProductKey
      ? Boolean(selectedAccessoriesMap[productId])
      : hasSkuKey
        ? Boolean(selectedAccessoriesMap[skuId])
        : Boolean(accessory.checkedForCart);

    if (!isChecked) continue;
    seenSkuIds.add(skuId);

    const sizeCode = toCleanString(accessory.sizeCode);
    const colorName = toCleanString(accessory.colorName);

    items.push({
      slot: accessory.slot ?? OutfitSlot.ACCESSORY,
      productId,
      skuId,
      ...(sizeCode ? { sizeCode } : {}),
      ...(colorName ? { colorName } : {}),
      qty: 1,
      selectedForPurchase: true,
      fromAiTryon: true,
      productName: toCleanString(accessory.title) ?? 'Phụ kiện TryVibe',
      titleSnapshot: toCleanString(accessory.title) ?? 'Phụ kiện TryVibe',
      unitPriceVnd: toSafePriceVnd(accessory.priceVnd),
      imageUrl: toCleanString(accessory.imageUrl),
    });
  }

  const studioModelId = toCleanString(options?.studioModelId);
  const comboHash = toCleanString(options?.comboHash);
  const lookbookPresetId = toCleanString(options?.sourcePresetId);

  return {
    ...(studioModelId ? { studioModelId } : {}),
    ...(comboHash ? { comboHash } : {}),
    ...(lookbookPresetId ? { lookbookPresetId } : {}),
    items,
  };
}

/**
 * Synthesizes a fallback `ProductSpuDto` when a wearable item inside
 * `outfitTryOnPayload` is not yet hydrated in the modal's top-24 catalog array.
 */
export function synthesizeProductFromOutfitWearable(
  item: OutfitTryOnWearableItem,
  studioModelGender: 'FEMALE' | 'MALE' = 'MALE',
): ProductSpuDto {
  const tryonCat = mapOutfitSlotToTryOnCategory(item.outfitSlot);
  const img = toCleanString(item.garmentImageUrl);
  const priceVnd = toSafePriceVnd(item.priceVnd);
  const qty = toSafeAvailableQty(item.availableQty);
  const inStock = qty > 0;
  const resolvedSize =
    item.sizeCode === SizeCode.S ||
    item.sizeCode === SizeCode.M ||
    item.sizeCode === SizeCode.L ||
    item.sizeCode === SizeCode.XL ||
    item.sizeCode === SizeCode.XXL
      ? item.sizeCode
      : SizeCode.L;
  const variantId = `var-outfit-${item.productId}`;
  const skuId = toCleanString(item.skuId) ?? `sku-outfit-${item.productId}`;
  const now = new Date().toISOString();

  return {
    id: item.productId,
    categoryId: 'cat-outfit-tryon',
    categorySlug:
      item.outfitSlot === 'OUTERWEAR'
        ? 'ao-khoac'
        : item.outfitSlot === 'BOTTOM'
          ? 'quan-nam'
          : item.outfitSlot === 'ONE_PIECE'
            ? 'set-phoi-nam'
            : 'ao-nam',
    categoryName: 'Bộ đang phối',
    slug: item.slug,
    name: item.title,
    subtitle: [item.colorName, item.sizeCode ? `Size ${item.sizeCode}` : null]
      .filter(Boolean)
      .join(' · '),
    brandName: 'TryVibe Fashion Store',
    description: item.title,
    fabricComposition: 'Chất liệu Nam chuẩn hiệu',
    fitType: FitType.F3_REGULAR,
    stretchLevel: StretchLevel.LIGHT,
    fabricWeight: '210gsm',
    gender: studioModelGender === 'FEMALE' ? Gender.UNISEX : Gender.MEN,
    isTryonEnabled: true,
    tryonGarmentCategory: tryonCat,
    tryonFlatAssetUrl: img,
    fitCalibrationNote: null,
    minPriceVnd: priceVnd,
    stockStatusSummary: inStock
      ? StockStatusSummary.IN_STOCK
      : StockStatusSummary.OUT_OF_STOCK,
    status: ProductStatus.PUBLISHED,
    sizeChartId: null,
    sizeChart: null,
    occasionSlugs: [],
    seasonSlugs: [],
    variants: [
      {
        id: variantId,
        productId: item.productId,
        colorName: item.colorName || 'Nguyên bản',
        colorHex: '#EBD9B4',
        lookbookMainUrl: img,
        rackFrontAssetId: null,
        rackBackAssetId: null,
        rackFrontUrl: img,
        rackBackUrl: null,
        studioLayerAssetId: null,
        studioLayerUrl: img,
        tryonFlatPreviewUrl: img,
        layerSpecJsonb: null,
        skus: [
          {
            id: skuId,
            variantId,
            skuCode: skuId,
            sizeCode: resolvedSize,
            basePriceVnd: priceVnd,
            salePriceVnd: priceVnd,
            weightGrams: 340,
            inStock,
            isReturnable: true,
          },
        ],
      },
    ],
    createdAt: now,
    updatedAt: now,
  };
}
