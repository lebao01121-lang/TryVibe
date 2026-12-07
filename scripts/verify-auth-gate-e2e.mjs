#!/usr/bin/env node
/**
 * Live E2E Verification Script for Mandatory Auth Gate (DoD 1 -> DoD 5)
 * Verifies real Storefront (:3000), real BFF (:4000), and real cart-outfit (:4005).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';

const STOREFRONT_BASE = process.env.STOREFRONT_URL || 'http://127.0.0.1:3000';
const BFF_BASE = process.env.BFF_URL || 'http://127.0.0.1:4000';
const CART_BASE = process.env.CART_URL || 'http://127.0.0.1:4005';

function findBrowserExecutable() {
  const candidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, json, text };
}

async function main() {
  console.log('=== VERIFY AUTH GATE E2E (DoD 1 -> DoD 5) ===');

  // --------------------------------------------------------------------------
  // DoD 3 (Backend Zero-Trust API): BFF (:4000) & cart-outfit (:4005) reject guest
  // --------------------------------------------------------------------------
  console.log('\n[DoD 3 API] Checking Zero-Trust 401 AUTH_REQUIRED_FOR_SERVICE on BFF & cart-outfit...');
  const guestHeaders = {
    'Content-Type': 'application/json',
    'X-Guest-Session-Id': 'guest-e2e-unauthorized-probe',
  };

  const apiProbes = [
    { name: 'BFF GET /cart', url: `${BFF_BASE}/bff/v1/storefront/cart`, method: 'GET' },
    {
      name: 'BFF POST /cart/items',
      url: `${BFF_BASE}/bff/v1/storefront/cart/items`,
      method: 'POST',
      body: JSON.stringify({ skuId: '00000000-0000-4000-8000-000000000001', qty: 1 }),
    },
    {
      name: 'BFF POST /tryon/sessions',
      url: `${BFF_BASE}/bff/v1/storefront/tryon/sessions`,
      method: 'POST',
      body: JSON.stringify({ privacyConsent: true }),
    },
    {
      name: 'BFF GET /tryon/capabilities',
      url: `${BFF_BASE}/bff/v1/storefront/tryon/capabilities`,
      method: 'GET',
    },
    {
      name: 'BFF POST /chat/sessions',
      url: `${BFF_BASE}/bff/v1/storefront/chat/sessions`,
      method: 'POST',
      body: JSON.stringify({ title: 'Guest test' }),
    },
    {
      name: 'BFF POST /outfits',
      url: `${BFF_BASE}/bff/v1/storefront/outfits`,
      method: 'POST',
      body: JSON.stringify({ title: 'Guest outfit', slots: [] }),
    },
    {
      name: 'BFF POST /orders',
      url: `${BFF_BASE}/bff/v1/storefront/orders`,
      method: 'POST',
      body: JSON.stringify({}),
    },
    {
      name: 'cart-outfit POST /v1/cart/items (guest-only header)',
      url: `${CART_BASE}/v1/cart/items`,
      method: 'POST',
      body: JSON.stringify({ skuId: '00000000-0000-4000-8000-000000000001', qty: 1 }),
    },
  ];

  for (const probe of apiProbes) {
    const r = await fetchJson(probe.url, {
      method: probe.method,
      headers: guestHeaders,
      ...(probe.body ? { body: probe.body } : {}),
    });
    assert.equal(
      r.status,
      401,
      `${probe.name} expected 401, got ${r.status}: ${r.text}`,
    );
    const code = r.json?.code ?? r.json?.error?.code;
    assert.equal(
      code,
      'AUTH_REQUIRED_FOR_SERVICE',
      `${probe.name} expected AUTH_REQUIRED_FOR_SERVICE, got ${JSON.stringify(r.json)}`,
    );
    console.log(`  PASS: ${probe.name} -> 401 AUTH_REQUIRED_FOR_SERVICE`);
  }

  // --------------------------------------------------------------------------
  // DoD 5 (Direct URL Protection & Whitelist/SEO/Feeds)
  // --------------------------------------------------------------------------
  console.log('\n[DoD 5] Checking 307 Middleware Redirects & Public Whitelist/SEO/Feeds...');
  const protectedPaths = [
    '/gio-hang',
    '/thanh-toan',
    '/thu-do-ai',
    '/phoi-do',
    '/tai-khoan',
  ];
  for (const p of protectedPaths) {
    const res = await fetch(`${STOREFRONT_BASE}${p}`, { redirect: 'manual' });
    assert.equal(
      res.status,
      307,
      `Direct GET ${p} expected 307 redirect, got ${res.status}`,
    );
    const loc = res.headers.get('location') || '';
    assert.ok(
      loc.includes('/dang-nhap') &&
        loc.includes(`callbackUrl=${encodeURIComponent(p)}`) &&
        loc.includes('reason=auth_required'),
      `Direct GET ${p} unexpected Location: ${loc}`,
    );
    console.log(`  PASS: GET ${p} -> 307 ${loc}`);
  }

  const publicPaths = [
    { name: 'Storefront /dang-nhap', url: `${STOREFRONT_BASE}/dang-nhap` },
    { name: 'Storefront /dang-ky', url: `${STOREFRONT_BASE}/dang-ky` },
    { name: 'Storefront /tra-cuu-don-hang', url: `${STOREFRONT_BASE}/tra-cuu-don-hang` },
    { name: 'Storefront /bien-lai/test-token', url: `${STOREFRONT_BASE}/bien-lai/test-token` },
    { name: 'Storefront /sitemap.xml', url: `${STOREFRONT_BASE}/sitemap.xml` },
    { name: 'Storefront /robots.txt', url: `${STOREFRONT_BASE}/robots.txt` },
    {
      name: 'Feed Google Shopping XML',
      url: `${BFF_BASE}/bff/v1/storefront/feeds/google-shopping.xml`,
    },
    {
      name: 'Feed Meta Catalog CSV',
      url: `${BFF_BASE}/bff/v1/storefront/feeds/meta-catalog.csv`,
    },
    {
      name: 'Feed TikTok Catalog JSON',
      url: `${BFF_BASE}/bff/v1/storefront/feeds/tiktok-catalog.json`,
    },
  ];
  for (const pub of publicPaths) {
    const res = await fetch(pub.url, { redirect: 'manual' });
    assert.equal(
      res.status,
      200,
      `Public route ${pub.name} expected 200 OK, got ${res.status}`,
    );
    console.log(`  PASS: GET ${pub.name} -> 200 OK`);
  }

  // Fetch 1 real published product with an in-stock SKU for Browser E2E (DoD 1, 2, 3 UI, 4)
  const prodList = await fetchJson(`${BFF_BASE}/bff/v1/storefront/products?limit=12`);
  assert.equal(prodList.status, 200, `Public product list failed: ${prodList.text}`);
  const items = Array.isArray(prodList.json?.data)
    ? prodList.json.data
    : Array.isArray(prodList.json?.data?.items)
      ? prodList.json.data.items
      : [];
  assert.ok(items.length > 0, 'No published products found for E2E');
  let targetSlug = items[0].slug;
  let targetProduct = null;
  for (const p of items) {
    const d = await fetchJson(
      `${BFF_BASE}/bff/v1/storefront/products/${encodeURIComponent(p.slug)}`,
    );
    const prod = d.json?.data?.product ?? d.json?.data;
    const hasInStock = prod?.variants?.some((v) =>
      v.skus?.some((s) => s.inStock),
    );
    if (hasInStock) {
      targetSlug = p.slug;
      targetProduct = prod;
      break;
    }
  }
  assert.ok(targetProduct, 'Could not find a published product with in-stock SKU');
  console.log(`\nSelected PDP for Browser E2E: /san-pham/${targetSlug}`);

  const executablePath = findBrowserExecutable();
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });

  try {
    // ------------------------------------------------------------------------
    // DoD 1 & DoD 2: Free browsing 0..89s + Anti-F5 resume + HARD_LOCK at 90s
    // ------------------------------------------------------------------------
    console.log('\n[DoD 1 & DoD 2] Verifying 0..89s free browse, F5 persistence & 90s HARD_LOCK...');
    const ctx1 = await browser.newContext();
    const page1 = await ctx1.newPage();

    // Pre-seed stale guest cart in localStorage to confirm auto-purge + badge=0
    await page1.addInitScript(() => {
      window.localStorage.setItem(
        'atelier_cached_cart_v1',
        JSON.stringify({ totalQty: 9, items: [] }),
      );
    });

    await page1.goto(`${STOREFRONT_BASE}/san-pham/${encodeURIComponent(targetSlug)}`, {
      waitUntil: 'domcontentloaded',
    });
    await page1.waitForSelector('[data-testid="pdp-add-to-cart-btn"]', {
      timeout: 15_000,
    });
    await page1.waitForTimeout(1500);

    // At t=1..2s: NO Auth Gate Modal, stale guest cart purged, badge = 0
    const modalVisibleAtStart = await page1
      .locator('[data-testid="atelier-auth-gate-modal"]')
      .isVisible()
      .catch(() => false);
    assert.equal(modalVisibleAtStart, false, 'DoD 1: Modal must NOT show at t=0..5s');

    const staleCartAfterMount = await page1.evaluate(() =>
      window.localStorage.getItem('atelier_cached_cart_v1'),
    );
    assert.equal(staleCartAfterMount, null, 'DoD 3: Stale localStorage guest cart must be purged');

    const badgeQty = await page1
      .locator('[data-testid="header-cart-badge"]')
      .getAttribute('data-cart-qty');
    assert.equal(badgeQty, '0', `DoD 3: Guest cart badge must be 0, got ${badgeQty}`);

    // Simulate 50s elapsed -> reload (F5) -> dwell state must resume from >= 50 (not reset to 0)
    await page1.evaluate(() => {
      const now = Date.now();
      window.localStorage.setItem(
        'tv_guest_dwell_v1',
        JSON.stringify({
          elapsedSec: 50,
          firstSeenAt: now - 50_000,
          gateTriggered: false,
          softExtendedOnce: false,
          expiresAt: now + 86_400_000,
        }),
      );
    });
    await page1.reload({ waitUntil: 'domcontentloaded' });
    await page1.waitForSelector('[data-testid="pdp-add-to-cart-btn"]', {
      timeout: 15_000,
    });
    await page1.mouse.move(240, 240);
    await page1.waitForTimeout(2200);
    const dwellAfterReload = await page1.evaluate(() => {
      const raw = window.localStorage.getItem('tv_guest_dwell_v1');
      return raw ? JSON.parse(raw) : null;
    });
    assert.ok(
      dwellAfterReload && dwellAfterReload.elapsedSec >= 51,
      `DoD 2: Expected elapsedSec >= 51 after F5, got ${JSON.stringify(dwellAfterReload)}`,
    );
    console.log(`  PASS: DoD 2 F5 resume verified (elapsedSec=${dwellAfterReload.elapsedSec})`);

    // Simulate reaching 89s -> trigger active interaction -> hits 90s -> HARD_LOCK activates!
    await page1.evaluate(() => {
      const now = Date.now();
      window.localStorage.setItem(
        'tv_guest_dwell_v1',
        JSON.stringify({
          elapsedSec: 89,
          firstSeenAt: now - 89_000,
          gateTriggered: false,
          softExtendedOnce: false,
          expiresAt: now + 86_400_000,
        }),
      );
    });
    await page1.reload({ waitUntil: 'domcontentloaded' });
    await page1.mouse.move(320, 320);
    await page1.waitForSelector('[data-testid="atelier-auth-gate-modal"]', {
      timeout: 10_000,
    });
    const hardLockedAttr = await page1
      .locator('[data-testid="atelier-auth-gate-modal"]')
      .getAttribute('data-hard-locked');
    assert.equal(hardLockedAttr, 'true', 'DoD 1: Modal must be HARD_LOCK at 90s');
    const closeBtnCount = await page1
      .locator('[data-testid="auth-gate-close-btn"]')
      .count();
    assert.equal(closeBtnCount, 0, 'DoD 1: HARD_LOCK modal must have NO close button');

    // Escape key must NOT dismiss HARD_LOCK modal
    await page1.keyboard.press('Escape');
    await page1.waitForTimeout(300);
    assert.equal(
      await page1.locator('[data-testid="atelier-auth-gate-modal"]').isVisible(),
      true,
      'DoD 1: Escape must NOT close HARD_LOCK modal',
    );

    // Reloading or navigating to another product page MUST keep HARD_LOCK active immediately (anti-F5)
    const gateCookie = await page1.evaluate(() => document.cookie);
    assert.ok(
      gateCookie.includes('tv_guest_gate=1'),
      `DoD 2: Expected tv_guest_gate=1 cookie, got ${gateCookie}`,
    );
    await page1.reload({ waitUntil: 'domcontentloaded' });
    await page1.waitForSelector('[data-testid="atelier-auth-gate-modal"]', {
      timeout: 10_000,
    });
    console.log('  PASS: DoD 1 & DoD 2 90s HARD_LOCK + F5 persistence verified!');
    await ctx1.close();

    // ------------------------------------------------------------------------
    // DoD 3 (UI) & DoD 4 (PendingIntent Auto-Replay after Registration)
    // ------------------------------------------------------------------------
    console.log('\n[DoD 3 UI & DoD 4] Verifying Add-to-Cart lock + PendingIntent auto-replay on Register...');
    const ctx2 = await browser.newContext();
    const page2 = await ctx2.newPage();

    await page2.goto(`${STOREFRONT_BASE}/san-pham/${encodeURIComponent(targetSlug)}`, {
      waitUntil: 'domcontentloaded',
    });
    await page2.waitForSelector('[data-testid="pdp-add-to-cart-btn"]', {
      timeout: 15_000,
    });

    // Try selecting size M if available
    const sizeMBtn = page2.locator('button', { hasText: /^M$/ }).first();
    if (await sizeMBtn.isVisible().catch(() => false)) {
      const disabled = await sizeMBtn.isDisabled().catch(() => true);
      if (!disabled) {
        await sizeMBtn.click();
      }
    }

    // Click "THÊM VÀO GIỎ HÀNG" as unauthenticated guest (at t=2s)
    await page2.locator('[data-testid="pdp-add-to-cart-btn"]').click();
    await page2.waitForSelector('[data-testid="atelier-auth-gate-modal"]', {
      timeout: 8_000,
    });

    // Verify badge stays 0, no localStorage guest cart, and tv_pending_intent_v1 saved in sessionStorage
    const badgeBeforeAuth = await page2
      .locator('[data-testid="header-cart-badge"]')
      .getAttribute('data-cart-qty');
    assert.equal(badgeBeforeAuth, '0', 'DoD 3 UI: Badge must remain 0 after blocked Add-to-Cart');

    const pendingRaw = await page2.evaluate(() =>
      window.sessionStorage.getItem('tv_pending_intent_v1'),
    );
    assert.ok(pendingRaw, 'DoD 4: tv_pending_intent_v1 must be stored in sessionStorage');
    const pendingObj = JSON.parse(pendingRaw);
    assert.equal(pendingObj.type, 'ADD_TO_CART');
    assert.ok(pendingObj.skuId, 'DoD 4: PendingIntent must capture exact skuId');
    console.log(
      `  PASS: DoD 3 UI blocked guest Add-to-Cart & saved PendingIntent (skuId=${pendingObj.skuId}, size=${pendingObj.sizeCode})`,
    );

    // Register a fresh customer account directly inside AtelierAuthGateModal
    const uniqueEmail = `authgate.e2e.${Date.now()}@tryvibe.local`;
    await page2.locator('[data-testid="auth-gate-tab-register"]').click();
    await page2.locator('[data-testid="auth-gate-fullname-input"]').fill('Khách Hàng E2E AuthGate');
    await page2.locator('[data-testid="auth-gate-register-email-input"]').fill(uniqueEmail);
    await page2.locator('[data-testid="auth-gate-register-password-input"]').fill('AtelierPass2026!');
    await page2.locator('[data-testid="auth-gate-submit-register"]').click();

    // Wait for modal to close and cart badge to update to >= 1 via auto-replayed POST /cart/items
    await page2.waitForFunction(
      () => {
        const badge = document.querySelector('[data-testid="header-cart-badge"]');
        return badge && Number(badge.getAttribute('data-cart-qty') || '0') >= 1;
      },
      null,
      { timeout: 15_000 },
    );

    // Confirm tv_pending_intent_v1 was consumed (deleted for idempotency) & tv_guest_dwell_v1 cleared
    const postAuthState = await page2.evaluate(() => ({
      pendingIntent: window.sessionStorage.getItem('tv_pending_intent_v1'),
      dwellState: window.localStorage.getItem('tv_guest_dwell_v1'),
      gateCookie: document.cookie.includes('tv_guest_gate=1'),
      sessionRaw: window.sessionStorage.getItem('atelier_storefront_session_v1'),
    }));
    assert.equal(postAuthState.pendingIntent, null, 'DoD 4: tv_pending_intent_v1 must be cleared after replay');
    assert.equal(postAuthState.dwellState, null, 'DoD 4: tv_guest_dwell_v1 must be cleared on auth');
    assert.equal(postAuthState.gateCookie, false, 'DoD 4: tv_guest_gate cookie must be cleared on auth');
    assert.ok(postAuthState.sessionRaw, 'DoD 4: Auth session must be stored');

    // Verify directly against BFF GET /bff/v1/storefront/cart that the exact SKU is persisted in cart_db!
    const parsedSession = JSON.parse(postAuthState.sessionRaw);
    const liveCart = await fetchJson(`${BFF_BASE}/bff/v1/storefront/cart`, {
      headers: { Authorization: `Bearer ${parsedSession.accessToken}` },
    });
    assert.equal(liveCart.status, 200, `Authenticated GET /cart failed: ${liveCart.text}`);
    const cartItems = liveCart.json?.data?.items ?? [];
    const matchedItem = cartItems.find((it) => it.skuId === pendingObj.skuId);
    assert.ok(
      matchedItem && matchedItem.qty >= 1,
      `DoD 4: Exact SKU ${pendingObj.skuId} not found in user cart_db: ${JSON.stringify(cartItems)}`,
    );
    console.log(
      `  PASS: DoD 4 PendingIntent auto-replayed -> persisted in cart_db (skuId=${matchedItem.skuId}, size=${matchedItem.sizeCode}, qty=${matchedItem.qty})!`,
    );

    await ctx2.close();
  } finally {
    await browser.close();
  }

  console.log('\n=== ALL LIVE E2E AUTH GATE CHECKS (DoD 1 -> DoD 5) PASSED 100% ===');
}

main().catch((err) => {
  console.error('\n[AUTH GATE E2E FAILED]', err);
  process.exit(1);
});
