import { z } from 'zod';

export const AUTH_REQUIRED_FOR_SERVICE_MESSAGE =
  'Vui lòng đăng nhập hoặc đăng ký tài khoản để sử dụng dịch vụ của TryVibe.';

export const GUEST_DWELL_STORAGE_KEY = 'tv_guest_dwell_v1';
export const GUEST_GATE_COOKIE_NAME = 'tv_guest_gate';
export const PENDING_INTENT_STORAGE_KEY = 'tv_pending_intent_v1';

export const DEFAULT_GUEST_BROWSE_LIMIT_SEC = 90;
export const MIN_GUEST_BROWSE_LIMIT_SEC = 60;
export const MAX_GUEST_BROWSE_LIMIT_SEC = 120;
export const SOFT_ONCE_EXTENSION_SEC = 60;
export const GUEST_DWELL_TTL_MS = 24 * 60 * 60 * 1000;
export const PENDING_INTENT_TTL_MS = 15 * 60 * 1000;
export const ACTIVE_INTERACTION_WINDOW_MS = 30 * 1000;

export const AuthGateModeSchema = z.enum(['HARD_LOCK', 'SOFT_ONCE']);
export type AuthGateMode = z.infer<typeof AuthGateModeSchema>;

export const GuestDwellStateSchema = z.object({
  elapsedSec: z.number().int().min(0),
  firstSeenAt: z.number().int().positive(),
  gateTriggered: z.boolean(),
  softExtendedOnce: z.boolean(),
  expiresAt: z.number().int().positive(),
});
export type GuestDwellState = z.infer<typeof GuestDwellStateSchema>;

export const PendingAddToCartIntentSchema = z.object({
  type: z.literal('ADD_TO_CART'),
  productId: z.string().min(1),
  variantId: z.string().min(1).optional(),
  skuId: z.string().min(1),
  sizeCode: z.string().min(1).optional(),
  colorName: z.string().min(1).optional(),
  slot: z.string().min(1).optional(),
  fromAiTryon: z.boolean().optional(),
  quantity: z.number().int().min(1).max(99).default(1),
  unitPriceVnd: z.number().nonnegative().optional(),
  productTitle: z.string().min(1).optional(),
  thumbnailUrl: z.string().min(1).optional(),
  openCartDrawer: z.boolean().default(true),
  returnPath: z.string().min(1),
  createdAt: z.number().int().positive(),
});

export const PendingAddOutfitBundleIntentSchema = z.object({
  type: z.literal('ADD_OUTFIT_BUNDLE'),
  items: z
    .array(
      z.object({
        skuId: z.string().min(1),
        productId: z.string().min(1),
        variantId: z.string().min(1).optional(),
        slot: z.string().min(1).optional(),
        qty: z.number().int().min(1).max(99).default(1),
        fromAiTryon: z.boolean().optional(),
      }),
    )
    .min(1),
  packagingOptionId: z.string().nullable().optional(),
  giftNote: z.string().max(140).optional(),
  productTitle: z.string().min(1).optional(),
  thumbnailUrl: z.string().min(1).optional(),
  openCartDrawer: z.boolean().default(true),
  returnPath: z.string().min(1),
  createdAt: z.number().int().positive(),
});

export const PendingBuyNowIntentSchema = z.object({
  type: z.literal('BUY_NOW'),
  productId: z.string().min(1),
  variantId: z.string().min(1).optional(),
  skuId: z.string().min(1),
  sizeCode: z.string().min(1).optional(),
  colorName: z.string().min(1).optional(),
  slot: z.string().min(1).optional(),
  quantity: z.number().int().min(1).max(99).default(1),
  unitPriceVnd: z.number().nonnegative().optional(),
  productTitle: z.string().min(1).optional(),
  thumbnailUrl: z.string().min(1).optional(),
  returnPath: z.string().min(1).default('/thanh-toan'),
  createdAt: z.number().int().positive(),
});

export const PendingOpenTryOnIntentSchema = z.object({
  type: z.literal('OPEN_TRYON'),
  productId: z.string().min(1).optional(),
  variantId: z.string().min(1).optional(),
  skuId: z.string().min(1).optional(),
  garmentImageUrl: z.string().min(1).optional(),
  productTitle: z.string().min(1).optional(),
  productLineId: z.string().min(1).optional(),
  productLineSlug: z.string().min(1).optional(),
  brandSlug: z.string().min(1).optional(),
  productLineName: z.string().min(1).optional(),
  lineProductIds: z.array(z.string().min(1)).optional(),
  mode: z.enum(['MODAL', 'PAGE']).default('MODAL'),
  tryOnOptions: z.record(z.string(), z.unknown()).optional(),
  returnPath: z.string().min(1),
  createdAt: z.number().int().positive(),
});
export type PendingOpenTryOnIntent = z.infer<typeof PendingOpenTryOnIntentSchema>;

export const PendingOpenOutfitBuilderIntentSchema = z.object({
  type: z.literal('OPEN_OUTFIT_BUILDER'),
  seedProductId: z.string().min(1).optional(),
  productTitle: z.string().min(1).optional(),
  returnPath: z.string().min(1).default('/phoi-do'),
  createdAt: z.number().int().positive(),
});

export const PendingToggleWishlistIntentSchema = z.object({
  type: z.literal('TOGGLE_WISHLIST'),
  productId: z.string().min(1),
  preferredSkuId: z.string().min(1).optional(),
  variantId: z.string().min(1).optional(),
  productTitle: z.string().min(1).optional(),
  priceVnd: z.number().nonnegative().optional(),
  thumbnailUrl: z.string().min(1).optional(),
  returnPath: z.string().min(1),
  createdAt: z.number().int().positive(),
});

export const PendingOpenStylistChatIntentSchema = z.object({
  type: z.literal('OPEN_STYLIST_CHAT'),
  initialPrompt: z.string().max(1000).optional(),
  returnPath: z.string().min(1),
  createdAt: z.number().int().positive(),
});

export const PendingOpenCartDrawerIntentSchema = z.object({
  type: z.literal('OPEN_CART_DRAWER'),
  returnPath: z.string().min(1),
  createdAt: z.number().int().positive(),
});

export const PendingServiceIntentSchema = z.discriminatedUnion('type', [
  PendingAddToCartIntentSchema,
  PendingAddOutfitBundleIntentSchema,
  PendingBuyNowIntentSchema,
  PendingOpenTryOnIntentSchema,
  PendingOpenOutfitBuilderIntentSchema,
  PendingToggleWishlistIntentSchema,
  PendingOpenStylistChatIntentSchema,
  PendingOpenCartDrawerIntentSchema,
]);

export type PendingServiceIntent = z.infer<typeof PendingServiceIntentSchema>;
export type PendingServiceIntentType = PendingServiceIntent['type'];

const CRAWLER_USER_AGENT_PATTERNS = [
  /googlebot/i,
  /bingbot/i,
  /facebookexternalhit/i,
  /facebot/i,
  /tiktokspider/i,
] as const;

const PROTECTED_SERVICE_ROUTE_PREFIXES = [
  '/gio-hang',
  '/thanh-toan',
  '/thu-do-ai',
  '/phoi-do',
  '/tai-khoan',
] as const;

export function parseGuestBrowseLimitSec(rawValue?: string | number | null): number {
  const numeric =
    typeof rawValue === 'number'
      ? rawValue
      : typeof rawValue === 'string' && rawValue.trim().length > 0
        ? Number(rawValue.trim())
        : NaN;
  if (!Number.isFinite(numeric)) {
    return DEFAULT_GUEST_BROWSE_LIMIT_SEC;
  }
  const rounded = Math.trunc(numeric);
  if (rounded < MIN_GUEST_BROWSE_LIMIT_SEC) return MIN_GUEST_BROWSE_LIMIT_SEC;
  if (rounded > MAX_GUEST_BROWSE_LIMIT_SEC) return MAX_GUEST_BROWSE_LIMIT_SEC;
  return rounded;
}

export function parseAuthGateMode(rawValue?: string | null): AuthGateMode {
  if (!rawValue) return 'HARD_LOCK';
  const normalized = rawValue.trim().toUpperCase();
  const parsed = AuthGateModeSchema.safeParse(normalized);
  return parsed.success ? parsed.data : 'HARD_LOCK';
}

export function isSearchOrSocialCrawler(userAgent?: string | null): boolean {
  if (!userAgent) return false;
  return CRAWLER_USER_AGENT_PATTERNS.some((pattern) => pattern.test(userAgent));
}

export function normalizeAuthGatePathname(pathname: string): string {
  const trimmed = pathname.trim();
  if (!trimmed) return '/';
  const withoutQuery = trimmed.split('?')[0]?.split('#')[0] ?? '/';
  if (withoutQuery.length > 1 && withoutQuery.endsWith('/')) {
    return withoutQuery.slice(0, -1);
  }
  return withoutQuery || '/';
}

export function isAuthGateWhitelistedPath(pathname: string): boolean {
  const path = normalizeAuthGatePathname(pathname);

  if (
    path === '/dang-nhap' ||
    path.startsWith('/dang-nhap/') ||
    path === '/dang-ky' ||
    path.startsWith('/dang-ky/') ||
    path === '/quen-mat-khau' ||
    path.startsWith('/quen-mat-khau/') ||
    path === '/dat-lai-mat-khau' ||
    path.startsWith('/dat-lai-mat-khau/') ||
    path === '/oauth' ||
    path.startsWith('/oauth/') ||
    path === '/api/auth' ||
    path.startsWith('/api/auth/')
  ) {
    return true;
  }

  if (
    path === '/bien-lai' ||
    path.startsWith('/bien-lai/') ||
    path === '/tra-cuu-don-hang' ||
    path.startsWith('/tra-cuu-don-hang/') ||
    path.startsWith('/chinh-sach-') ||
    path.startsWith('/dieu-khoan-')
  ) {
    return true;
  }

  if (
    path === '/sitemap.xml' ||
    path === '/robots.txt' ||
    path.startsWith('/opengraph-image') ||
    path.startsWith('/bff/v1/storefront/feeds/')
  ) {
    return true;
  }

  return false;
}

export function isProtectedServicePath(pathname: string): boolean {
  const path = normalizeAuthGatePathname(pathname);
  if (isAuthGateWhitelistedPath(path)) {
    return false;
  }
  return PROTECTED_SERVICE_ROUTE_PREFIXES.some(
    (prefix) => path === prefix || path.startsWith(`${prefix}/`),
  );
}

export function getEffectiveLimitSec(
  baseLimitSec: number,
  state: GuestDwellState,
  mode: AuthGateMode,
): number {
  if (mode === 'SOFT_ONCE' && state.softExtendedOnce) {
    return baseLimitSec + SOFT_ONCE_EXTENSION_SEC;
  }
  return baseLimitSec;
}

export function createInitialGuestDwellState(nowMs: number = Date.now()): GuestDwellState {
  return {
    elapsedSec: 0,
    firstSeenAt: nowMs,
    gateTriggered: false,
    softExtendedOnce: false,
    expiresAt: nowMs + GUEST_DWELL_TTL_MS,
  };
}

export function sanitizeGuestDwellState(
  raw: unknown,
  nowMs: number = Date.now(),
): GuestDwellState | null {
  const parsed = GuestDwellStateSchema.safeParse(raw);
  if (!parsed.success) {
    return null;
  }
  if (parsed.data.expiresAt <= nowMs) {
    return null;
  }
  return parsed.data;
}

export function advanceActiveDwellState(params: {
  state: GuestDwellState;
  nowMs: number;
  lastInteractionMs: number;
  isVisible: boolean;
  isAuthenticated: boolean;
  isWhitelisted: boolean;
  baseLimitSec: number;
  mode: AuthGateMode;
  stepSec?: number;
}): { nextState: GuestDwellState; changed: boolean } {
  const {
    state,
    nowMs,
    lastInteractionMs,
    isVisible,
    isAuthenticated,
    isWhitelisted,
    baseLimitSec,
    mode,
    stepSec = 1,
  } = params;

  if (isAuthenticated || isWhitelisted) {
    return { nextState: state, changed: false };
  }

  const effectiveLimit = getEffectiveLimitSec(baseLimitSec, state, mode);
  if (state.gateTriggered || state.elapsedSec >= effectiveLimit) {
    if (!state.gateTriggered) {
      return {
        nextState: {
          ...state,
          elapsedSec: Math.max(state.elapsedSec, effectiveLimit),
          gateTriggered: true,
        },
        changed: true,
      };
    }
    return { nextState: state, changed: false };
  }

  if (!isVisible) {
    return { nextState: state, changed: false };
  }

  const sinceInteractionMs = nowMs - lastInteractionMs;
  if (sinceInteractionMs < 0 || sinceInteractionMs > ACTIVE_INTERACTION_WINDOW_MS) {
    return { nextState: state, changed: false };
  }

  const nextElapsed = state.elapsedSec + Math.max(1, Math.trunc(stepSec));
  const triggered = nextElapsed >= effectiveLimit;
  return {
    nextState: {
      ...state,
      elapsedSec: nextElapsed,
      gateTriggered: triggered,
    },
    changed: true,
  };
}

export function applySoftOnceExtension(
  state: GuestDwellState,
  mode: AuthGateMode,
): GuestDwellState {
  if (mode !== 'SOFT_ONCE' || state.softExtendedOnce) {
    return state;
  }
  return {
    ...state,
    softExtendedOnce: true,
    gateTriggered: false,
  };
}
