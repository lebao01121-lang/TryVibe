import { describe, expect, it } from 'vitest';
import {
  ACTIVE_INTERACTION_WINDOW_MS,
  AUTH_REQUIRED_FOR_SERVICE_MESSAGE,
  AuthGateModeSchema,
  DEFAULT_GUEST_BROWSE_LIMIT_SEC,
  ErrorCode,
  ErrorCodeSchema,
  GUEST_DWELL_STORAGE_KEY,
  GUEST_GATE_COOKIE_NAME,
  GuestDwellStateSchema,
  PENDING_INTENT_STORAGE_KEY,
  PendingServiceIntentSchema,
  advanceActiveDwellState,
  applySoftOnceExtension,
  createInitialGuestDwellState,
  getEffectiveLimitSec,
  isAuthGateWhitelistedPath,
  isProtectedServicePath,
  isSearchOrSocialCrawler,
  parseAuthGateMode,
  parseGuestBrowseLimitSec,
  sanitizeGuestDwellState,
} from './index';

describe('Mandatory Auth Gate & PendingIntent Contracts', () => {
  it('exposes ErrorCode.AUTH_REQUIRED_FOR_SERVICE and standard Vietnamese message', () => {
    expect(ErrorCode.AUTH_REQUIRED_FOR_SERVICE).toBe('AUTH_REQUIRED_FOR_SERVICE');
    expect(ErrorCodeSchema.parse('AUTH_REQUIRED_FOR_SERVICE')).toBe(
      'AUTH_REQUIRED_FOR_SERVICE',
    );
    expect(AUTH_REQUIRED_FOR_SERVICE_MESSAGE).toContain('Vui lòng đăng nhập');
    expect(DEFAULT_GUEST_BROWSE_LIMIT_SEC).toBe(90);
    expect(GUEST_DWELL_STORAGE_KEY).toBe('tv_guest_dwell_v1');
    expect(GUEST_GATE_COOKIE_NAME).toBe('tv_guest_gate');
    expect(PENDING_INTENT_STORAGE_KEY).toBe('tv_pending_intent_v1');
  });

  it('validates GuestDwellStateSchema and AuthGateModeSchema', () => {
    expect(AuthGateModeSchema.parse('HARD_LOCK')).toBe('HARD_LOCK');
    expect(AuthGateModeSchema.parse('SOFT_ONCE')).toBe('SOFT_ONCE');
    expect(AuthGateModeSchema.safeParse('DISABLED').success).toBe(false);

    const now = Date.now();
    const state = GuestDwellStateSchema.parse({
      elapsedSec: 50,
      firstSeenAt: now - 50_000,
      gateTriggered: false,
      softExtendedOnce: false,
      expiresAt: now + 86_400_000,
    });
    expect(state.elapsedSec).toBe(50);
    expect(state.gateTriggered).toBe(false);
  });

  it('validates all PendingServiceIntent discriminated union variants', () => {
    const now = Date.now();
    const addToCart = PendingServiceIntentSchema.parse({
      type: 'ADD_TO_CART',
      productId: 'prod-1',
      variantId: 'var-1',
      skuId: 'sku-m-1',
      sizeCode: 'M',
      colorName: 'Kem Ngà',
      quantity: 1,
      unitPriceVnd: 282_000,
      productTitle: 'Áo Sơ Mi Nam Oxford Non-Branded',
      openCartDrawer: true,
      returnPath: '/san-pham/ao-so-mi-nam-oxford',
      createdAt: now,
    });
    expect(addToCart.type).toBe('ADD_TO_CART');
    if (addToCart.type === 'ADD_TO_CART') {
      expect(addToCart.skuId).toBe('sku-m-1');
      expect(addToCart.sizeCode).toBe('M');
    }

    const buyNow = PendingServiceIntentSchema.parse({
      type: 'BUY_NOW',
      productId: 'prod-1',
      skuId: 'sku-m-1',
      quantity: 1,
      returnPath: '/thanh-toan',
      createdAt: now,
    });
    expect(buyNow.type).toBe('BUY_NOW');

    const openTryOn = PendingServiceIntentSchema.parse({
      type: 'OPEN_TRYON',
      productId: 'prod-1',
      mode: 'MODAL',
      returnPath: '/san-pham/ao-so-mi-lua',
      createdAt: now,
    });
    expect(openTryOn.type).toBe('OPEN_TRYON');

    const wishlist = PendingServiceIntentSchema.parse({
      type: 'TOGGLE_WISHLIST',
      productId: 'prod-1',
      returnPath: '/bo-suu-tap',
      createdAt: now,
    });
    expect(wishlist.type).toBe('TOGGLE_WISHLIST');

    const chat = PendingServiceIntentSchema.parse({
      type: 'OPEN_STYLIST_CHAT',
      initialPrompt: 'Tư vấn size M giúp tôi',
      returnPath: '/',
      createdAt: now,
    });
    expect(chat.type).toBe('OPEN_STYLIST_CHAT');
  });

  it('DoD #1: counts Active Dwell Time ONLY when unauthenticated + visible + interacted within 30s and locks exactly at 90s', () => {
    expect(parseGuestBrowseLimitSec(undefined)).toBe(90);
    expect(parseGuestBrowseLimitSec('15')).toBe(60);
    expect(parseGuestBrowseLimitSec('500')).toBe(120);
    expect(parseAuthGateMode(undefined)).toBe('HARD_LOCK');
    expect(parseAuthGateMode('SOFT_ONCE')).toBe('SOFT_ONCE');

    const startMs = 1_700_000_000_000;
    let state = createInitialGuestDwellState(startMs);

    // Hidden tab does not count
    expect(
      advanceActiveDwellState({
        state,
        nowMs: startMs + 1000,
        lastInteractionMs: startMs,
        isVisible: false,
        isAuthenticated: false,
        isWhitelisted: false,
        baseLimitSec: 90,
        mode: 'HARD_LOCK',
      }).nextState.elapsedSec,
    ).toBe(0);

    // Idle > 30s does not count
    expect(
      advanceActiveDwellState({
        state,
        nowMs: startMs + ACTIVE_INTERACTION_WINDOW_MS + 1000,
        lastInteractionMs: startMs,
        isVisible: true,
        isAuthenticated: false,
        isWhitelisted: false,
        baseLimitSec: 90,
        mode: 'HARD_LOCK',
      }).nextState.elapsedSec,
    ).toBe(0);

    // 0..89s stays unlocked
    for (let sec = 1; sec <= 89; sec += 1) {
      const tickMs = startMs + sec * 1000;
      const res = advanceActiveDwellState({
        state,
        nowMs: tickMs,
        lastInteractionMs: tickMs - 500,
        isVisible: true,
        isAuthenticated: false,
        isWhitelisted: false,
        baseLimitSec: 90,
        mode: 'HARD_LOCK',
      });
      state = res.nextState;
      expect(state.gateTriggered).toBe(false);
    }

    // Second 90 triggers lock
    const locked = advanceActiveDwellState({
      state,
      nowMs: startMs + 90_000,
      lastInteractionMs: startMs + 89_500,
      isVisible: true,
      isAuthenticated: false,
      isWhitelisted: false,
      baseLimitSec: 90,
      mode: 'HARD_LOCK',
    }).nextState;
    expect(locked.elapsedSec).toBe(90);
    expect(locked.gateTriggered).toBe(true);
  });

  it('DoD #2 & #5: resumes dwell state across F5 reload, limits SOFT_ONCE to 1 extension, protects service URLs, and whitelists SEO/crawlers', () => {
    const now = 1_700_000_000_000;
    const saved = sanitizeGuestDwellState(
      {
        elapsedSec: 50,
        firstSeenAt: now - 50_000,
        gateTriggered: false,
        softExtendedOnce: false,
        expiresAt: now + 86_400_000,
      },
      now,
    );
    expect(saved?.elapsedSec).toBe(50);

    const resumed = advanceActiveDwellState({
      state: saved!,
      nowMs: now + 1000,
      lastInteractionMs: now,
      isVisible: true,
      isAuthenticated: false,
      isWhitelisted: false,
      baseLimitSec: 90,
      mode: 'HARD_LOCK',
    }).nextState;
    expect(resumed.elapsedSec).toBe(51);

    const extendedOnce = applySoftOnceExtension(
      { ...saved!, elapsedSec: 90, gateTriggered: true },
      'SOFT_ONCE',
    );
    expect(extendedOnce.softExtendedOnce).toBe(true);
    expect(extendedOnce.gateTriggered).toBe(false);
    expect(getEffectiveLimitSec(90, extendedOnce, 'SOFT_ONCE')).toBe(150);

    for (const p of ['/gio-hang', '/thanh-toan', '/thu-do-ai', '/phoi-do', '/tai-khoan']) {
      expect(isProtectedServicePath(p)).toBe(true);
    }
    for (const p of [
      '/dang-nhap',
      '/dang-ky',
      '/bien-lai/tok',
      '/tra-cuu-don-hang',
      '/sitemap.xml',
      '/robots.txt',
      '/bff/v1/storefront/feeds/google-shopping.xml',
      '/bff/v1/storefront/feeds/meta-catalog.csv',
      '/bff/v1/storefront/feeds/tiktok-catalog.json',
    ]) {
      expect(isAuthGateWhitelistedPath(p)).toBe(true);
      expect(isProtectedServicePath(p)).toBe(false);
    }
    expect(isSearchOrSocialCrawler('Mozilla/5.0 (compatible; Googlebot/2.1)')).toBe(true);
    expect(isSearchOrSocialCrawler('TikTokSpider')).toBe(true);
    expect(isSearchOrSocialCrawler('Mozilla/5.0 Chrome/125.0')).toBe(false);
  });
});
