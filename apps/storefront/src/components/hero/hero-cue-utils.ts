import {
  HTTP_HEADERS,
  type HeroStageTrackEvent,
  type PromotedBrandLineDto,
  type PromotedBrandLineItem,
  type TryOnLineContext,
} from '@atelier/contracts';
import {
  getExistingGuestSessionId,
  getOrCreateGuestSessionId,
} from '../../lib/guest-session';
import type {
  OpenProductLineTryOnParams,
  TryOnGarmentRef,
} from '../../lib/storefront-actions';

export interface HeroUtmUrlParams {
  slotId?: string | null;
  lineSlug?: string | null;
}

export const HERO_STAGE_TRACK_ENDPOINT = '/bff/v1/storefront/home-stage/track';

/**
 * Non-mutating stable sort of promoted brand line items by `sortOrder` ascending.
 */
export function sortPromotedLineItems(
  items: readonly PromotedBrandLineItem[] | null | undefined,
): PromotedBrandLineItem[] {
  if (!items || items.length === 0) return [];
  return items
    .map((item, index) => ({ item, index }))
    .sort(
      (a, b) =>
        (a.item.sortOrder ?? 0) - (b.item.sortOrder ?? 0) || a.index - b.index,
    )
    .map((entry) => entry.item);
}

/**
 * Returns the first `PromotedBrandLineItem` (ordered by `sortOrder` ascending)
 * whose `[cueStartSec, cueEndSec]` range covers `currentTimeSec`.
 * Returns `null` if no item matches or `currentTimeSec` is invalid.
 */
export function findActiveVideoCueItem(
  items: readonly PromotedBrandLineItem[] | null | undefined,
  currentTimeSec: number,
): PromotedBrandLineItem | null {
  if (
    !items ||
    items.length === 0 ||
    typeof currentTimeSec !== 'number' ||
    !Number.isFinite(currentTimeSec) ||
    currentTimeSec < 0
  ) {
    return null;
  }

  const ordered = sortPromotedLineItems(items);
  for (const item of ordered) {
    if (
      typeof item.cueStartSec === 'number' &&
      Number.isFinite(item.cueStartSec) &&
      typeof item.cueEndSec === 'number' &&
      Number.isFinite(item.cueEndSec) &&
      item.cueEndSec >= item.cueStartSec &&
      currentTimeSec >= item.cueStartSec &&
      currentTimeSec <= item.cueEndSec
    ) {
      return item;
    }
  }

  return null;
}

/**
 * Attaches canonical Hero Stage UTM attribution params (`utm_source=home_hero`,
 * `utm_medium=stage_video`, `hero_slot`, `line`) while preserving any existing
 * query parameters and hash fragments.
 */
export function buildHeroUtmUrl(
  basePath: string,
  params: HeroUtmUrlParams = {},
): string {
  const trimmed = (basePath ?? '').trim() || '/';
  const isAbsolute = /^https?:\/\//i.test(trimmed);

  try {
    const parsed = new URL(trimmed, 'http://tryvibe.local');
    parsed.searchParams.set('utm_source', 'home_hero');
    parsed.searchParams.set('utm_medium', 'stage_video');

    const cleanSlotId = params.slotId?.trim();
    if (cleanSlotId) {
      parsed.searchParams.set('hero_slot', cleanSlotId);
    }

    const cleanLineSlug = params.lineSlug?.trim();
    if (cleanLineSlug) {
      parsed.searchParams.set('line', cleanLineSlug);
    }

    if (isAbsolute) {
      return parsed.toString();
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    const query = new URLSearchParams();
    query.set('utm_source', 'home_hero');
    query.set('utm_medium', 'stage_video');
    const cleanSlotId = params.slotId?.trim();
    if (cleanSlotId) query.set('hero_slot', cleanSlotId);
    const cleanLineSlug = params.lineSlug?.trim();
    if (cleanLineSlug) query.set('line', cleanLineSlug);
    const sep = trimmed.includes('?') ? '&' : '?';
    return `${trimmed}${sep}${query.toString()}`;
  }
}

/**
 * Non-blocking Hero Stage analytics beacon (`POST /bff/v1/storefront/home-stage/track`).
 * Uses `keepalive: true` so navigation clicks do not abort the event and catches
 * all errors silently so UX is never interrupted.
 */
export async function trackHeroStageEvent(
  payload: HeroStageTrackEvent,
  fetchImpl?: typeof fetch,
): Promise<boolean> {
  const cleanSlotId = payload?.slotId?.trim();
  if (!cleanSlotId || !payload?.eventType) {
    return false;
  }

  const runtimeFetch =
    fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
  if (!runtimeFetch) {
    return false;
  }

  const guestSessionId =
    typeof window !== 'undefined'
      ? getOrCreateGuestSessionId()
      : getExistingGuestSessionId();

  const bodyPayload: HeroStageTrackEvent = {
    slotId: cleanSlotId,
    eventType: payload.eventType,
    ...(payload.productLineId ? { productLineId: payload.productLineId } : {}),
    ...(payload.lineSlug ? { lineSlug: payload.lineSlug } : {}),
    ...(payload.productId ? { productId: payload.productId } : {}),
    ...(payload.visitorHash || guestSessionId
      ? { visitorHash: payload.visitorHash ?? guestSessionId }
      : {}),
  };

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (guestSessionId) {
    headers[HTTP_HEADERS.GUEST_SESSION_ID] = guestSessionId;
  }

  try {
    const response = await runtimeFetch(HERO_STAGE_TRACK_ENDPOINT, {
      method: 'POST',
      credentials: 'include',
      keepalive: true,
      headers,
      body: JSON.stringify(bodyPayload),
    });
    return Boolean(response?.ok);
  } catch {
    return false;
  }
}

export function resolvePromotedBrandLineCounts(
  promotedBrandLine: PromotedBrandLineDto,
): {
  totalPublishedDesigns: number;
  inStockDesigns: number;
  tryonDesigns: number;
} {
  const items = promotedBrandLine.items ?? [];
  const itemInStockCount = items.filter((item) => item.inStock).length;
  const itemTryonCount = items.filter((item) => item.isTryonEnabled).length;

  return {
    totalPublishedDesigns: Math.max(
      promotedBrandLine.publishedCount ?? 0,
      items.length,
    ),
    inStockDesigns: Math.max(
      promotedBrandLine.inStockCount ?? 0,
      itemInStockCount,
    ),
    tryonDesigns: Math.max(
      promotedBrandLine.tryonEnabledCount ?? 0,
      itemTryonCount,
    ),
  };
}

/**
 * Extracts deduplicated product IDs prioritized for AI Try-On within a promoted
 * Brand Product Line (featured VTON-enabled items first in `sortOrder`, followed
 * by additional line product IDs).
 */
export function extractHeroLineTryOnIds(
  promotedBrandLine: PromotedBrandLineDto,
): string[] {
  const orderedItems = sortPromotedLineItems(promotedBrandLine.items);
  const nonTryonItemIds = new Set(
    orderedItems
      .filter((item) => !item.isTryonEnabled)
      .map((item) => item.productId),
  );

  const ids: string[] = [];
  const seen = new Set<string>();

  for (const item of orderedItems) {
    const cleanId = item.productId.trim();
    if (item.isTryonEnabled && cleanId && !seen.has(cleanId)) {
      seen.add(cleanId);
      ids.push(cleanId);
    }
  }

  for (const rawId of promotedBrandLine.lineProductIds ?? []) {
    const cleanId = rawId.trim();
    if (cleanId && !seen.has(cleanId) && !nonTryonItemIds.has(cleanId)) {
      seen.add(cleanId);
      ids.push(cleanId);
    }
  }

  if (ids.length === 0) {
    for (const rawId of promotedBrandLine.lineProductIds ?? []) {
      const cleanId = rawId.trim();
      if (cleanId && !seen.has(cleanId)) {
        seen.add(cleanId);
        ids.push(cleanId);
      }
    }
    for (const item of orderedItems) {
      const cleanId = item.productId.trim();
      if (cleanId && !seen.has(cleanId)) {
        seen.add(cleanId);
        ids.push(cleanId);
      }
    }
  }

  return ids;
}

export function buildGarmentRefFromPromotedItem(
  item: PromotedBrandLineItem | null | undefined,
): TryOnGarmentRef | null {
  if (!item) return null;
  return {
    productId: item.productId,
    ...(item.defaultVariantId ? { variantId: item.defaultVariantId } : {}),
    ...(item.defaultSkuId ? { skuId: item.defaultSkuId } : {}),
    slug: item.slug,
    productName: item.name,
    imageUrl: item.tryonFlatAssetUrl ?? item.primaryImageUrl ?? null,
    garmentCategory: item.tryonGarmentCategory ?? null,
  };
}

/**
 * Builds the `openProductLineTryOn` invocation payload from a Hero Stage's
 * `promotedBrandLine` and an optional specifically selected item (e.g., from
 * the Live Video Cue Card or Shoppable Filmstrip).
 */
export function buildHeroLineTryOnParams(
  promotedBrandLine: PromotedBrandLineDto,
  selectedItem?: PromotedBrandLineItem | null,
): OpenProductLineTryOnParams {
  const orderedItems = sortPromotedLineItems(promotedBrandLine.items);
  const tryonIds = extractHeroLineTryOnIds(promotedBrandLine);
  const initialItem =
    selectedItem ??
    orderedItems.find((item) => item.isTryonEnabled) ??
    orderedItems[0] ??
    null;

  const lineContext: TryOnLineContext = {
    productLineId: promotedBrandLine.productLineId,
    productLineSlug: promotedBrandLine.productLineSlug,
    brandSlug: promotedBrandLine.brandSlug,
    productLineName: promotedBrandLine.productLineNameVi,
    lineProductIds: tryonIds,
  };

  return {
    lineContext,
    initialGarment: buildGarmentRefFromPromotedItem(initialItem),
    mode: 'MODAL',
  };
}
