import { apiFetch } from './api-client';

export const ATTRIBUTION_COOKIE_NAME = 'tv_attrib_v1';
const ATTRIBUTION_COOKIE_MAX_AGE_SEC = 30 * 24 * 60 * 60; // 30 days
const VISITOR_HASH_STORAGE_KEY = 'tv_visitor_hash_v1';
const RECENTLY_VIEWED_STORAGE_KEY = 'tv_recently_viewed_v1';
const MAX_RECENTLY_VIEWED = 12;

export interface AttributionSnapshot {
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmContent?: string;
  affiliateCode?: string;
  referralCode?: string;
  landingPath?: string;
  visitorHash?: string;
  capturedAt?: string;
}

export interface RecentlyViewedProductItem {
  id: string;
  slug: string;
  name: string;
  categoryName: string;
  minPriceVnd: number;
  imageUrl: string;
  isTryonEnabled?: boolean;
  viewedAt: string;
}

export type PixelEventName =
  | 'PageView'
  | 'ViewContent'
  | 'AddToCart'
  | 'InitiateCheckout'
  | 'Purchase'
  | 'AddToWishlist'
  | 'Search'
  | 'Lead';

export interface PixelEventPayloadInput {
  eventName: PixelEventName;
  eventId?: string;
  pageUrl?: string;
  currency?: string;
  valueVnd?: number;
  productIds?: string[];
  orderCode?: string;
  utmSource?: string;
  utmCampaign?: string;
}

function generateId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function getOrCreateVisitorHash(): string {
  if (typeof window === 'undefined') return 'ssr-visitor';
  try {
    const existing = window.localStorage.getItem(VISITOR_HASH_STORAGE_KEY);
    if (existing && existing.trim().length >= 8) {
      return existing.trim();
    }
    const created = generateId('tvv');
    window.localStorage.setItem(VISITOR_HASH_STORAGE_KEY, created);
    return created;
  } catch {
    return generateId('tvv');
  }
}

export function readAttributionCookie(): AttributionSnapshot | null {
  if (typeof document === 'undefined') return null;
  const escaped = ATTRIBUTION_COOKIE_NAME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${escaped}=([^;]*)`));
  if (!match?.[1]) return null;
  try {
    const decoded = decodeURIComponent(match[1]);
    const parsed = JSON.parse(decoded) as AttributionSnapshot | null;
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

export function writeAttributionCookie(snapshot: AttributionSnapshot): void {
  if (typeof document === 'undefined') return;
  try {
    const encoded = encodeURIComponent(JSON.stringify(snapshot));
    const secureFlag =
      typeof window !== 'undefined' && window.location.protocol === 'https:'
        ? '; Secure'
        : '';
    document.cookie = `${ATTRIBUTION_COOKIE_NAME}=${encoded}; path=/; max-age=${ATTRIBUTION_COOKIE_MAX_AGE_SEC}; SameSite=Lax${secureFlag}`;
  } catch {
    // Ignore restricted cookie contexts
  }
}

function cleanParam(value: string | null): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 120) : undefined;
}

/**
 * Extracts UTM + Affiliate / Referral attribution fields from a URL search string.
 * Returns null if no tracking parameters are present.
 */
export function extractAttributionFromSearch(
  search: string,
  pathname: string,
): AttributionSnapshot | null {
  const params = new URLSearchParams(search);
  const utmSource = cleanParam(params.get('utm_source'));
  const utmMedium = cleanParam(params.get('utm_medium'));
  const utmCampaign = cleanParam(params.get('utm_campaign'));
  const utmContent = cleanParam(params.get('utm_content'));
  const rawRef = cleanParam(params.get('ref'));
  const explicitAff = cleanParam(params.get('affiliate') ?? params.get('aff'));
  const explicitReferral = cleanParam(params.get('referral'));

  let affiliateCode = explicitAff;
  let referralCode = explicitReferral;

  if (rawRef) {
    const upperRef = rawRef.toUpperCase();
    if (upperRef.startsWith('TV-')) {
      referralCode = referralCode ?? upperRef;
    } else {
      affiliateCode = affiliateCode ?? upperRef;
    }
  }

  if (
    !utmSource &&
    !utmMedium &&
    !utmCampaign &&
    !utmContent &&
    !affiliateCode &&
    !referralCode
  ) {
    return null;
  }

  return {
    ...(utmSource ? { utmSource } : {}),
    ...(utmMedium ? { utmMedium } : {}),
    ...(utmCampaign ? { utmCampaign } : {}),
    ...(utmContent ? { utmContent } : {}),
    ...(affiliateCode ? { affiliateCode } : {}),
    ...(referralCode ? { referralCode } : {}),
    landingPath: pathname || '/',
    visitorHash: getOrCreateVisitorHash(),
    capturedAt: new Date().toISOString(),
  };
}

/**
 * Builds clean optional attribution payload to attach onto `POST /bff/v1/storefront/orders`.
 */
export function getOrderAttributionFields(): {
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmContent?: string;
  affiliateCode?: string;
  referralCode?: string;
  landingPath?: string;
} {
  const cookie = readAttributionCookie();
  if (!cookie) return {};
  return {
    ...(cookie.utmSource ? { utmSource: cookie.utmSource } : {}),
    ...(cookie.utmMedium ? { utmMedium: cookie.utmMedium } : {}),
    ...(cookie.utmCampaign ? { utmCampaign: cookie.utmCampaign } : {}),
    ...(cookie.utmContent ? { utmContent: cookie.utmContent } : {}),
    ...(cookie.affiliateCode ? { affiliateCode: cookie.affiliateCode } : {}),
    ...(cookie.referralCode ? { referralCode: cookie.referralCode } : {}),
    ...(cookie.landingPath ? { landingPath: cookie.landingPath } : {}),
  };
}

/**
 * Sends a deduplicated server-side Pixel CAPI event (`POST /bff/v1/storefront/events/pixel`).
 * Never throws or blocks user actions.
 */
export async function emitPixelEvent(
  input: PixelEventPayloadInput,
): Promise<string> {
  const eventId = input.eventId || generateId(`px-${input.eventName.toLowerCase()}`);
  if (typeof window === 'undefined') return eventId;

  const attrib = readAttributionCookie();
  const payload = {
    eventId,
    eventName: input.eventName,
    pageUrl: input.pageUrl || window.location.href,
    currency: input.currency || 'VND',
    ...(typeof input.valueVnd === 'number' && Number.isFinite(input.valueVnd)
      ? { valueVnd: Math.max(0, Math.round(input.valueVnd)) }
      : {}),
    ...(input.productIds && input.productIds.length > 0
      ? { productIds: input.productIds }
      : {}),
    ...(input.orderCode ? { orderCode: input.orderCode } : {}),
    ...(input.utmSource || attrib?.utmSource
      ? { utmSource: input.utmSource || attrib?.utmSource }
      : {}),
    ...(input.utmCampaign || attrib?.utmCampaign
      ? { utmCampaign: input.utmCampaign || attrib?.utmCampaign }
      : {}),
  };

  try {
    await apiFetch<unknown>('/bff/v1/storefront/events/pixel', {
      method: 'POST',
      skipAuthRefresh: true,
      timeoutMs: 4000,
      body: JSON.stringify(payload),
    });
  } catch {
    // Non-blocking telemetry
  }

  return eventId;
}

/**
 * Records a viewed product into `localStorage` for the PDP "Đã xem gần đây" rail.
 */
export function recordRecentlyViewedProduct(
  item: Omit<RecentlyViewedProductItem, 'viewedAt'>,
): void {
  if (typeof window === 'undefined' || !item.slug) return;
  try {
    const raw = window.localStorage.getItem(RECENTLY_VIEWED_STORAGE_KEY);
    const existing: RecentlyViewedProductItem[] = raw
      ? (JSON.parse(raw) as RecentlyViewedProductItem[])
      : [];
    const safeList = Array.isArray(existing) ? existing : [];
    const filtered = safeList.filter((entry) => entry && entry.slug !== item.slug);
    const updated: RecentlyViewedProductItem[] = [
      { ...item, viewedAt: new Date().toISOString() },
      ...filtered,
    ].slice(0, MAX_RECENTLY_VIEWED);
    window.localStorage.setItem(
      RECENTLY_VIEWED_STORAGE_KEY,
      JSON.stringify(updated),
    );
  } catch {
    // Ignore storage restrictions
  }
}

export function loadRecentlyViewedProducts(
  excludeSlug?: string,
  limit = 6,
): RecentlyViewedProductItem[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(RECENTLY_VIEWED_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as RecentlyViewedProductItem[];
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item) =>
          item &&
          typeof item.slug === 'string' &&
          item.slug.length > 0 &&
          (!excludeSlug || item.slug !== excludeSlug),
      )
      .slice(0, limit);
  } catch {
    return [];
  }
}
