import {
  TryOnGarmentCategory,
  TryOnMode,
  resolveYaMeTryOnCategory,
  type CartDto,
  type ProductSpuDto,
  type TryOnLineContext,
} from '@atelier/contracts';
import type {
  OutfitTryOnAccessoryItem,
  OutfitTryOnPayload,
  OutfitTryOnWearableItem,
} from '@/features/virtual-tryon/outfit-tryon-bridge';
import { getStoredSession } from './api-client';
import {
  getCurrentReturnPath,
  purgeLegacyGuestCartStorage,
  requireStorefrontAuthForService,
} from './auth-gate';
import { normalizeMediaUrl, rewriteMinioUrlsDeep } from './media-url';

export type {
  OutfitTryOnAccessoryItem,
  OutfitTryOnPayload,
  OutfitTryOnWearableItem,
};

export interface TryOnGarmentRef {
  productId: string;
  variantId?: string;
  skuId?: string;
  slug?: string;
  productName?: string;
  imageUrl?: string | null;
  garmentCategory?: TryOnGarmentCategory | null;
}

export interface OpenTryOnOptions {
  mode?: TryOnMode;
  upper?: TryOnGarmentRef | null;
  lower?: TryOnGarmentRef | null;
  onePiece?: TryOnGarmentRef | null;
  outerwear?: TryOnGarmentRef | null;
  accessory?: TryOnGarmentRef | null;
  lineContext?: TryOnLineContext | null;
  outfitTryOnPayload?: OutfitTryOnPayload | null;
}

export type TryOnLaunchOptions = OpenTryOnOptions;

export interface OpenProductLineTryOnParams {
  lineContext: TryOnLineContext;
  initialGarment?: TryOnGarmentRef | null;
  mode?: 'MODAL' | 'PAGE';
}

export type ActiveStudioOutfitSlotKey =
  | 'HEADWEAR'
  | 'TOP'
  | 'BOTTOM'
  | 'ONE_PIECE'
  | 'OUTERWEAR'
  | 'SOCKS'
  | 'FOOTWEAR'
  | 'ACCESSORY'
  | 'COMPANION';

export interface ActiveStudioOutfitSlotEntry {
  productId: string;
  variantId?: string;
  skuId?: string;
  slug: string;
  productName: string;
  colorName?: string;
  sizeCode?: string;
  imageUrl?: string | null;
}

export interface ActiveStudioOutfitSnapshot {
  updatedAt: string;
  slots: Partial<Record<ActiveStudioOutfitSlotKey, ActiveStudioOutfitSlotEntry>>;
}

export interface OpenQuickBagDetail {
  quickProduct?: ProductSpuDto | null;
}

export const ACTIVE_STUDIO_OUTFIT_STORAGE_KEY = 'atelier_active_studio_outfit_v1';
export const CACHED_CART_STORAGE_KEY = 'atelier_cached_cart_v1';

const EVT_OPEN_BAG = 'atelier:open-quick-bag';
const EVT_OPEN_TRYON = 'atelier:open-virtual-tryon';
const EVT_CART_UPDATED = 'atelier:cart-updated';
const EVT_REFRESH_CART = 'atelier:refresh-cart';

export function saveActiveStudioOutfitSnapshot(
  snapshot: ActiveStudioOutfitSnapshot | null,
): void {
  if (typeof window === 'undefined') return;
  try {
    if (!snapshot) {
      window.localStorage.removeItem(ACTIVE_STUDIO_OUTFIT_STORAGE_KEY);
      return;
    }
    const normalized = rewriteMinioUrlsDeep(snapshot);
    window.localStorage.setItem(
      ACTIVE_STUDIO_OUTFIT_STORAGE_KEY,
      JSON.stringify(normalized),
    );
  } catch {
    // Ignore storage quota / private mode errors
  }
}

export function loadActiveStudioOutfitSnapshot(): ActiveStudioOutfitSnapshot | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(ACTIVE_STUDIO_OUTFIT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as ActiveStudioOutfitSnapshot | null;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.updatedAt !== 'string' ||
      !parsed.slots ||
      typeof parsed.slots !== 'object'
    ) {
      return null;
    }
    const normalized = rewriteMinioUrlsDeep(parsed);
    if (normalized !== parsed) {
      window.localStorage.setItem(
        ACTIVE_STUDIO_OUTFIT_STORAGE_KEY,
        JSON.stringify(normalized),
      );
    }
    return normalized;
  } catch {
    return null;
  }
}

export function saveCachedCartSnapshot(cart: CartDto | null): void {
  if (typeof window === 'undefined') return;
  try {
    // Zero-Trust Guest Policy: NEVER persist cart snapshots to localStorage for unauthenticated visitors
    if (!cart || !getStoredSession()?.accessToken) {
      window.localStorage.removeItem(CACHED_CART_STORAGE_KEY);
      return;
    }
    const normalized = rewriteMinioUrlsDeep(cart);
    window.localStorage.setItem(
      CACHED_CART_STORAGE_KEY,
      JSON.stringify(normalized),
    );
  } catch {
    // Ignore storage quota / private mode errors
  }
}

export function loadCachedCartSnapshot(): CartDto | null {
  if (typeof window === 'undefined') return null;
  try {
    if (!getStoredSession()?.accessToken) {
      purgeLegacyGuestCartStorage();
      return null;
    }
    const raw = window.localStorage.getItem(CACHED_CART_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CartDto | null;
    if (!parsed || typeof parsed !== 'object') {
      return null;
    }
    const normalized = rewriteMinioUrlsDeep(parsed);
    if (normalized !== parsed) {
      window.localStorage.setItem(
        CACHED_CART_STORAGE_KEY,
        JSON.stringify(normalized),
      );
    }
    return normalized;
  } catch {
    return null;
  }
}

export function openQuickBagDrawer(quickProduct?: ProductSpuDto | null): void {
  if (typeof window === 'undefined') return;
  if (!getStoredSession()?.accessToken) {
    const firstVar = quickProduct?.variants?.[0];
    const firstSku =
      firstVar?.skus?.find((s) => s.inStock) ?? firstVar?.skus?.[0];
    if (quickProduct && firstSku) {
      requireStorefrontAuthForService({
        type: 'ADD_TO_CART',
        productId: quickProduct.id,
        variantId: firstVar?.id,
        skuId: firstSku.id,
        sizeCode: firstSku.sizeCode,
        colorName: firstVar?.colorName,
        quantity: 1,
        unitPriceVnd: firstSku.salePriceVnd ?? quickProduct.minPriceVnd,
        productTitle: quickProduct.name,
        thumbnailUrl:
          normalizeMediaUrl(
            firstVar?.lookbookMainUrl || firstVar?.tryonFlatPreviewUrl,
          ) ?? undefined,
        openCartDrawer: true,
        returnPath: getCurrentReturnPath(),
        createdAt: Date.now(),
      });
    } else {
      requireStorefrontAuthForService({
        type: 'OPEN_CART_DRAWER',
        returnPath: getCurrentReturnPath(),
        createdAt: Date.now(),
      });
    }
    return;
  }
  window.dispatchEvent(
    new CustomEvent<OpenQuickBagDetail>(EVT_OPEN_BAG, {
      detail: { quickProduct: quickProduct ?? null },
    }),
  );
}

function cleanOptionalNonEmpty(value?: string | null): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function buildGarmentSlotPatch(
  initialGarment?: TryOnGarmentRef | null,
): Pick<OpenTryOnOptions, 'upper' | 'lower' | 'onePiece' | 'outerwear'> {
  if (!initialGarment) return {};
  const probe = `${initialGarment.slug ?? ''} ${initialGarment.productName ?? ''}`;
  const cat = initialGarment.garmentCategory ?? resolveYaMeTryOnCategory(probe);
  if (cat === TryOnGarmentCategory.NONE) return {};
  if (cat === TryOnGarmentCategory.OVERALL) return { onePiece: initialGarment };
  if (cat === TryOnGarmentCategory.LOWER) return { lower: initialGarment };
  if (/\b(ao[-_\s]?khoac|blazer|bomber|hoodie|jacket|trench|cardigan)\b/i.test(probe)) {
    return { outerwear: initialGarment };
  }
  return { upper: initialGarment };
}

function isNonVtonGarment(ref?: TryOnGarmentRef | null): boolean {
  if (!ref) return false;
  if (ref.garmentCategory === TryOnGarmentCategory.NONE) return true;
  return resolveYaMeTryOnCategory(`${ref.slug ?? ''} ${ref.productName ?? ''}`) === TryOnGarmentCategory.NONE;
}

export function openVirtualTryOnModal(opts: OpenTryOnOptions = {}): void {
  if (typeof window === 'undefined') return;
  const singleRef = opts.onePiece ?? opts.upper ?? opts.lower ?? opts.outerwear ?? null;
  if (singleRef && !opts.outfitTryOnPayload?.wearableGarments?.length && isNonVtonGarment(singleRef)) {
    return;
  }
  if (!getStoredSession()?.accessToken) {
    const firstOutfitWearable =
      opts.outfitTryOnPayload?.wearableGarments?.[0] ?? null;
    const primaryGarment =
      opts.onePiece ??
      opts.upper ??
      opts.lower ??
      opts.outerwear ??
      (firstOutfitWearable
        ? {
            productId: firstOutfitWearable.productId,
            skuId: firstOutfitWearable.skuId ?? undefined,
            slug: firstOutfitWearable.slug,
            productName: firstOutfitWearable.title,
            imageUrl: firstOutfitWearable.garmentImageUrl,
          }
        : null);
    const lineContext = opts.lineContext ?? null;
    const cleanLineProductIds = lineContext?.lineProductIds
      ?.map((id) => id.trim())
      .filter((id) => id.length > 0);

    requireStorefrontAuthForService({
      type: 'OPEN_TRYON',
      productId: cleanOptionalNonEmpty(primaryGarment?.productId),
      variantId: cleanOptionalNonEmpty(primaryGarment?.variantId),
      skuId: cleanOptionalNonEmpty(primaryGarment?.skuId),
      garmentImageUrl: cleanOptionalNonEmpty(
        normalizeMediaUrl(primaryGarment?.imageUrl),
      ),
      productTitle:
        cleanOptionalNonEmpty(lineContext?.productLineName) ??
        cleanOptionalNonEmpty(primaryGarment?.productName),
      productLineId: cleanOptionalNonEmpty(lineContext?.productLineId),
      productLineSlug: cleanOptionalNonEmpty(lineContext?.productLineSlug),
      brandSlug: cleanOptionalNonEmpty(lineContext?.brandSlug),
      productLineName: cleanOptionalNonEmpty(lineContext?.productLineName),
      ...(cleanLineProductIds && cleanLineProductIds.length > 0
        ? { lineProductIds: cleanLineProductIds }
        : {}),
      mode: 'MODAL',
      tryOnOptions: opts as unknown as Record<string, unknown>,
      returnPath: getCurrentReturnPath(),
      createdAt: Date.now(),
    });
    return;
  }
  window.dispatchEvent(
    new CustomEvent<OpenTryOnOptions>(EVT_OPEN_TRYON, {
      detail: opts,
    }),
  );
}

export const openTryOnModal = openVirtualTryOnModal;

export function openProductLineTryOn(params: OpenProductLineTryOnParams): void {
  if (typeof window === 'undefined') return;
  const { lineContext, initialGarment = null, mode = 'MODAL' } = params;
  const cleanLineProductIds = (lineContext.lineProductIds ?? [])
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
  const normalizedLineContext: TryOnLineContext = {
    productLineId: lineContext.productLineId.trim(),
    ...(cleanOptionalNonEmpty(lineContext.productLineSlug)
      ? { productLineSlug: cleanOptionalNonEmpty(lineContext.productLineSlug) }
      : {}),
    ...(cleanOptionalNonEmpty(lineContext.brandSlug)
      ? { brandSlug: cleanOptionalNonEmpty(lineContext.brandSlug) }
      : {}),
    productLineName: lineContext.productLineName.trim(),
    lineProductIds: cleanLineProductIds,
  };

  const slotPatch = buildGarmentSlotPatch(initialGarment);

  if (!getStoredSession()?.accessToken) {
    const intentTryOnOptions: OpenTryOnOptions = {
      mode: TryOnMode.SINGLE,
      ...slotPatch,
      lineContext: normalizedLineContext,
    };

    requireStorefrontAuthForService({
      type: 'OPEN_TRYON',
      productLineId: normalizedLineContext.productLineId,
      productLineSlug: normalizedLineContext.productLineSlug,
      brandSlug: normalizedLineContext.brandSlug,
      productLineName: normalizedLineContext.productLineName,
      lineProductIds: normalizedLineContext.lineProductIds,
      productId: cleanOptionalNonEmpty(initialGarment?.productId),
      variantId: cleanOptionalNonEmpty(initialGarment?.variantId),
      skuId: cleanOptionalNonEmpty(initialGarment?.skuId),
      garmentImageUrl: cleanOptionalNonEmpty(
        normalizeMediaUrl(initialGarment?.imageUrl),
      ),
      productTitle: normalizedLineContext.productLineName,
      mode,
      tryOnOptions: intentTryOnOptions as unknown as Record<string, unknown>,
      returnPath: getCurrentReturnPath(),
      createdAt: Date.now(),
    });
    return;
  }

  if (mode === 'PAGE' && normalizedLineContext.productLineSlug) {
    window.location.assign(
      `/thu-do-ai?dong=${encodeURIComponent(normalizedLineContext.productLineSlug)}`,
    );
    return;
  }

  openVirtualTryOnModal({
    mode: TryOnMode.SINGLE,
    ...slotPatch,
    lineContext: normalizedLineContext,
  });
}

export function emitCartUpdated(cart: CartDto | null): void {
  const cleanCart = cart ? rewriteMinioUrlsDeep(cart) : null;
  saveCachedCartSnapshot(cleanCart);
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent<CartDto | null>(EVT_CART_UPDATED, {
      detail: getStoredSession()?.accessToken ? cleanCart : null,
    }),
  );
}

export function refreshCartCount(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(EVT_REFRESH_CART));
}

export const requestCartCountRefresh = refreshCartCount;

export function onOpenQuickBag(
  handler: (detail: OpenQuickBagDetail) => void,
): () => void {
  if (typeof window === 'undefined') return () => {};
  const listener = (event: Event) => {
    const custom = event as CustomEvent<OpenQuickBagDetail>;
    handler(custom.detail ?? {});
  };
  window.addEventListener(EVT_OPEN_BAG, listener);
  return () => window.removeEventListener(EVT_OPEN_BAG, listener);
}

export function onOpenVirtualTryOn(
  handler: (opts: OpenTryOnOptions) => void,
): () => void {
  if (typeof window === 'undefined') return () => {};
  const listener = (event: Event) => {
    const custom = event as CustomEvent<OpenTryOnOptions>;
    handler(custom.detail ?? {});
  };
  window.addEventListener(EVT_OPEN_TRYON, listener);
  return () => window.removeEventListener(EVT_OPEN_TRYON, listener);
}

export function onCartUpdated(
  handler: (cart: CartDto | null) => void,
): () => void {
  if (typeof window === 'undefined') return () => {};
  const listener = (event: Event) => {
    const custom = event as CustomEvent<CartDto | null>;
    handler(custom.detail ?? null);
  };
  window.addEventListener(EVT_CART_UPDATED, listener);
  return () => window.removeEventListener(EVT_CART_UPDATED, listener);
}

export function onRefreshCartCount(handler: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener(EVT_REFRESH_CART, handler);
  return () => window.removeEventListener(EVT_REFRESH_CART, handler);
}
