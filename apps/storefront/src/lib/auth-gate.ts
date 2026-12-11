import {
  ACTIVE_INTERACTION_WINDOW_MS,
  AuthGateModeSchema,
  DEFAULT_GUEST_BROWSE_LIMIT_SEC,
  GUEST_DWELL_STORAGE_KEY,
  GUEST_DWELL_TTL_MS,
  GUEST_GATE_COOKIE_NAME,
  GuestDwellStateSchema,
  MAX_GUEST_BROWSE_LIMIT_SEC,
  MIN_GUEST_BROWSE_LIMIT_SEC,
  PENDING_INTENT_STORAGE_KEY,
  PENDING_INTENT_TTL_MS,
  PendingServiceIntentSchema,
  SOFT_ONCE_EXTENSION_SEC,
  type AuthGateMode,
  type GuestDwellState,
  type PendingServiceIntent,
} from '@atelier/contracts';
import { getStoredSession } from './api-client';

export {
  ACTIVE_INTERACTION_WINDOW_MS,
  DEFAULT_GUEST_BROWSE_LIMIT_SEC,
  GUEST_DWELL_STORAGE_KEY,
  GUEST_DWELL_TTL_MS,
  GUEST_GATE_COOKIE_NAME,
  MAX_GUEST_BROWSE_LIMIT_SEC,
  MIN_GUEST_BROWSE_LIMIT_SEC,
  PENDING_INTENT_STORAGE_KEY,
  PENDING_INTENT_TTL_MS,
  SOFT_ONCE_EXTENSION_SEC,
  type AuthGateMode,
  type GuestDwellState,
  type PendingServiceIntent,
};

export const LEGACY_GUEST_CART_KEYS = [
  'atelier_cached_cart_v1',
  'atelier_guest_cart_v1',
  'tv_guest_cart_v1',
] as const;

export const AUTH_GATE_OPEN_EVENT = 'atelier:auth-gate-open';
export const OPEN_STYLIST_CHAT_EVENT = 'atelier:open-stylist-chat';

export type AuthGateTriggerReason = 'DWELL_TIMEOUT' | 'SERVICE_ACTION';

export interface AuthGateOpenRequestDetail {
  reason: AuthGateTriggerReason;
  intent?: PendingServiceIntent | null;
}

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

export function getGuestBrowseLimitSec(): number {
  return parseGuestBrowseLimitSec(process.env.NEXT_PUBLIC_GUEST_BROWSE_LIMIT_SEC);
}

export function parseAuthGateMode(rawValue?: string | null): AuthGateMode {
  if (!rawValue) return 'HARD_LOCK';
  const normalized = rawValue.trim().toUpperCase();
  const parsed = AuthGateModeSchema.safeParse(normalized);
  return parsed.success ? parsed.data : 'HARD_LOCK';
}

export function getAuthGateMode(): AuthGateMode {
  return parseAuthGateMode(process.env.NEXT_PUBLIC_AUTH_GATE_MODE);
}

export function isSearchOrSocialCrawler(userAgent?: string | null): boolean {
  if (!userAgent) return false;
  return CRAWLER_USER_AGENT_PATTERNS.some((pattern) => pattern.test(userAgent));
}

export function normalizePathname(pathname: string): string {
  const trimmed = pathname.trim();
  if (!trimmed) return '/';
  const withoutQuery = trimmed.split('?')[0]?.split('#')[0] ?? '/';
  if (withoutQuery.length > 1 && withoutQuery.endsWith('/')) {
    return withoutQuery.slice(0, -1);
  }
  return withoutQuery || '/';
}

/**
 * Absolute Whitelist routes that are NEVER blocked by the 90-120s dwell gate
 * or by Next.js protected-service middleware.
 */
export function isAuthGateWhitelistedPath(pathname: string): boolean {
  const path = normalizePathname(pathname);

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
  const path = normalizePathname(pathname);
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

export function hasGuestGateCookie(): boolean {
  if (typeof document === 'undefined') return false;
  try {
    return new RegExp(`(?:^|;\\s*)${GUEST_GATE_COOKIE_NAME}=1(?:;|$)`).test(
      document.cookie,
    );
  } catch {
    return false;
  }
}

export function setGuestGateCookie(): void {
  if (typeof document === 'undefined') return;
  try {
    const secureFlag =
      typeof window !== 'undefined' && window.location.protocol === 'https:'
        ? '; Secure'
        : '';
    document.cookie = `${GUEST_GATE_COOKIE_NAME}=1; Max-Age=86400; Path=/; SameSite=Lax${secureFlag}`;
  } catch {
    // Ignore restricted cookie contexts
  }
}

export function clearGuestGateCookie(): void {
  if (typeof document === 'undefined') return;
  try {
    document.cookie = `${GUEST_GATE_COOKIE_NAME}=; Max-Age=0; Path=/; SameSite=Lax`;
  } catch {
    // Ignore restricted cookie contexts
  }
}

export function readGuestDwellState(nowMs: number = Date.now()): GuestDwellState | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(GUEST_DWELL_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    const valid = sanitizeGuestDwellState(parsed, nowMs);
    if (!valid) {
      window.localStorage.removeItem(GUEST_DWELL_STORAGE_KEY);
      return null;
    }
    return valid;
  } catch {
    return null;
  }
}

export function writeGuestDwellState(state: GuestDwellState): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(GUEST_DWELL_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota errors
  }
}

export function clearGuestDwellState(): void {
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.removeItem(GUEST_DWELL_STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
  }
  clearGuestGateCookie();
}

export function savePendingServiceIntent(intent: PendingServiceIntent): PendingServiceIntent {
  const parsed = PendingServiceIntentSchema.parse(intent);
  if (typeof window !== 'undefined') {
    try {
      window.sessionStorage.setItem(
        PENDING_INTENT_STORAGE_KEY,
        JSON.stringify(parsed),
      );
    } catch {
      // Ignore sessionStorage errors
    }
  }
  return parsed;
}

export function readPendingServiceIntent(
  nowMs: number = Date.now(),
): PendingServiceIntent | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(PENDING_INTENT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = PendingServiceIntentSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      window.sessionStorage.removeItem(PENDING_INTENT_STORAGE_KEY);
      return null;
    }
    if (nowMs - parsed.data.createdAt > PENDING_INTENT_TTL_MS) {
      window.sessionStorage.removeItem(PENDING_INTENT_STORAGE_KEY);
      return null;
    }
    return parsed.data;
  } catch {
    return null;
  }
}

export function consumePendingServiceIntent(
  nowMs: number = Date.now(),
): PendingServiceIntent | null {
  const intent = readPendingServiceIntent(nowMs);
  clearPendingServiceIntent();
  return intent;
}

export function clearPendingServiceIntent(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(PENDING_INTENT_STORAGE_KEY);
  } catch {
    // Ignore sessionStorage errors
  }
}

export function purgeLegacyGuestCartStorage(): void {
  if (typeof window === 'undefined') return;
  for (const key of LEGACY_GUEST_CART_KEYS) {
    try {
      window.localStorage.removeItem(key);
    } catch {
      // Ignore storage errors
    }
  }
}

export function getCurrentReturnPath(): string {
  if (typeof window === 'undefined') return '/';
  const raw = `${window.location.pathname}${window.location.search}`;
  return raw.startsWith('/') && !raw.startsWith('//') ? raw : '/';
}

export function sanitizeCallbackPath(
  raw: string | null | undefined,
  fallback = '/tai-khoan',
): string {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) {
    return fallback;
  }
  return trimmed;
}

export function hasCsrfSessionHintCookie(): boolean {
  if (typeof document === 'undefined') return false;
  try {
    return /(?:^|;\s*)atelier_csrf_token=[^;]+/.test(document.cookie);
  } catch {
    return false;
  }
}

export function dispatchAuthGateOpen(detail: AuthGateOpenRequestDetail): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent<AuthGateOpenRequestDetail>(AUTH_GATE_OPEN_EVENT, {
      detail,
    }),
  );
}

export function dispatchOpenStylistChat(initialPrompt?: string): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent<{ initialPrompt?: string }>(OPEN_STYLIST_CHAT_EVENT, {
      detail: { initialPrompt },
    }),
  );
}

/**
 * Imperative guard usable from ANY client component or action helper without
 * requiring hook wiring:
 * - If authenticated -> invokes `callbackIfAuthenticated()` immediately.
 * - If unauthenticated -> blocks original action, persists `intent` to
 *   `sessionStorage` (`tv_pending_intent_v1`, 15m TTL) and opens AtelierAuthGateModal.
 */
export function requireStorefrontAuthForService<T = void>(
  intent: PendingServiceIntent,
  callbackIfAuthenticated?: () => T,
): T | false {
  const session = getStoredSession();
  if (session?.accessToken) {
    return callbackIfAuthenticated ? callbackIfAuthenticated() : (undefined as T);
  }
  purgeLegacyGuestCartStorage();
  const saved = savePendingServiceIntent(intent);
  dispatchAuthGateOpen({ reason: 'SERVICE_ACTION', intent: saved });
  return false;
}

export function describePendingIntentForGate(
  intent: PendingServiceIntent | null | undefined,
): {
  headline: string;
  description: string;
  actionBadge: string;
} {
  if (!intent) {
    return {
      headline: 'Đăng nhập thành viên TryVibe',
      description:
        'Đăng nhập hoặc tạo tài khoản miễn phí để tiếp tục sử dụng dịch vụ mua sắm và cá nhân hóa của TryVibe.',
      actionBadge: 'Quyền lợi thành viên',
    };
  }

  switch (intent.type) {
    case 'ADD_TO_CART':
      return {
        headline: 'Đăng nhập để lưu thiết kế vào giỏ hàng',
        description:
          'Đăng nhập thành viên TryVibe để lưu thiết kế này vào giỏ hàng của bạn. Hệ thống sẽ tự động thêm ngay sau khi xác thực.',
        actionBadge: 'Thêm vào giỏ hàng',
      };
    case 'ADD_OUTFIT_BUNDLE':
      return {
        headline: 'Đăng nhập để thêm trọn bộ phối vào giỏ',
        description:
          'Đăng nhập thành viên TryVibe để lưu bộ phối đồ kèm ưu đãi Combo vào giỏ hàng cá nhân của bạn.',
        actionBadge: `Thêm bộ phối (${intent.items.length} món)`,
      };
    case 'BUY_NOW':
      return {
        headline: 'Đăng nhập để tiến hành Mua ngay',
        description:
          'Đăng nhập hoặc tạo tài khoản TryVibe trong giây lát để giữ tồn kho và chuyển thẳng đến bước thanh toán an toàn.',
        actionBadge: 'Mua ngay · Thanh toán',
      };
    case 'OPEN_TRYON': {
      const lineName = intent.productLineName?.trim();
      if (lineName) {
        return {
          headline: `Đăng nhập để ướm thử ${lineName}`,
          description: `Đăng nhập thành viên TryVibe để mở Phòng Thử Đồ AI với trọn bộ thiết kế ${lineName}`,
          actionBadge: 'Phòng Thử Đồ AI · Trọn dòng',
        };
      }
      return {
        headline: 'Đăng nhập để mở Phòng Thử Đồ AI',
        description:
          'Phòng Thử Đồ AI TryVibe bảo vệ riêng tư tuyệt đối, tự xóa ảnh sau 15 phút và gắn hạn mức cá nhân theo tài khoản thành viên của bạn.',
        actionBadge: 'Phòng Thử Đồ AI',
      };
    }
    case 'OPEN_OUTFIT_BUILDER':
      return {
        headline: 'Đăng nhập để sử dụng Phòng Phối Đồ Mix & Match',
        description:
          'Tạo tài khoản thành viên TryVibe để phối đồ Mix & Match, lưu bộ sưu tập cá nhân và nhận ưu đãi Combo Set.',
        actionBadge: 'Phối đồ Mix & Match',
      };
    case 'TOGGLE_WISHLIST':
      return {
        headline: 'Đăng nhập để lưu thiết kế Yêu thích',
        description:
          'Lưu lại thiết kế bạn yêu thích và nhận thông báo ngay khi có ưu đãi giảm giá hoặc hàng về lại size của bạn.',
        actionBadge: 'Danh sách Yêu thích',
      };
    case 'OPEN_STYLIST_CHAT':
      return {
        headline: 'Đăng nhập để trò chuyện cùng AI Stylist',
        description:
          'AI Stylist & Chuyên viên TryVibe sẽ tư vấn size, phối đồ và hỗ trợ đơn hàng dựa trên hồ sơ thành viên của bạn.',
        actionBadge: 'AI Stylist Tư Vấn',
      };
    case 'OPEN_CART_DRAWER':
    default:
      return {
        headline: 'Đăng nhập để xem Giỏ hàng của bạn',
        description:
          'Giỏ hàng TryVibe được đồng bộ an toàn theo tài khoản thành viên trên mọi thiết bị của bạn.',
        actionBadge: 'Giỏ hàng cá nhân',
      };
  }
}
