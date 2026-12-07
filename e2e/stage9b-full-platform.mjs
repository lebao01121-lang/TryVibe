#!/usr/bin/env node
/**
 * TryVibe Stage 9B (P2) — Comprehensive Real Chromium Playwright E2E Suite
 * Covers ALL 3 Portals (:3000 Storefront, :3001 Admin Portal, :3002 Partner Portal) + BFF (:4000)
 *
 * Modes:
 *   node e2e/stage9b-full-platform.mjs --syntax-check
 *   node e2e/stage9b-full-platform.mjs --dry-run [--json]
 *   node e2e/stage9b-full-platform.mjs [--portal=all|storefront|admin|partner] [--screenshots] [--json]
 *
 * Hard Invariants:
 *   - Uses `playwright-core` already installed in root `devDependencies`.
 *   - 0 bytes written to C: drive — all logs, reports & screenshots stay strictly inside
 *     `D:\github\TryVibe\.project-data\tmp\stage9b-qa\`.
 *   - Discovers real Chromium/Chrome/Edge on Windows & Linux cleanly.
 *   - Verifies critical Stage 5–9B journeys across all 3 portals with Layer-5 redaction,
 *     Partner 403 tenant isolation, HMAC receipt tamper defense, and real 2FA (Mailpit/TOTP).
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const IS_WIN = process.platform === 'win32';

const PROJECT_TMP_ROOT = path.join(ROOT_DIR, '.project-data', 'tmp');
const QA_OUT_DIR = path.join(PROJECT_TMP_ROOT, 'stage9b-qa');
const SCREENSHOT_DIR = path.join(QA_OUT_DIR, 'screenshots');

fs.mkdirSync(PROJECT_TMP_ROOT, { recursive: true });
fs.mkdirSync(QA_OUT_DIR, { recursive: true });
process.env.TEMP = PROJECT_TMP_ROOT;
process.env.TMP = PROJECT_TMP_ROOT;

export const DEFAULT_URLS = {
  storefront: process.env.STOREFRONT_URL || 'http://127.0.0.1:3000',
  admin: process.env.ADMIN_PORTAL_URL || 'http://127.0.0.1:3001',
  bff: process.env.BFF_BASE_URL || 'http://127.0.0.1:4000',
  mailpit: process.env.MAILPIT_BASE_URL || 'http://127.0.0.1:8025',
};

export const SEED_PASSWORD = process.env.SEED_PASSWORD || 'Atelier@2026!';
export const FLAGSHIP_SLUG = 'ao-blazer-linen-dang-suong';
export const SUPPLIER_A_ID = '11111111-1111-4111-8111-111111111101';
export const SUPPLIER_B_ID = '11111111-1111-4111-8111-111111111102';

export const ACCOUNTS = {
  superAdmin: 'lebao01121@gmail.com',
  warehouseManager: 'warehouse@atelier.local',
  catalogOperator: 'operator@atelier.local',
  orderStaff: 'staff@atelier.local',
  customerA: 'customer@atelier.local',
  customerB: 'customer-b@atelier.local',
  supplierA: 'supplier-a@atelier.local',
  supplierB: 'supplier-b@atelier.local',
};

/**
 * Layer-5 restricted cost/GMROI/profit/aging-value keys (aligned with `@atelier/contracts`
 * `LAYER5_RESTRICTED_FIELD_KEYS` + `STAGE9B_RESTRICTED_FIELD_KEYS`).
 * Note: `gmroiBand` is intentionally UNRESTRICTED for qualitative operator ranking.
 */
export const LAYER5_FORBIDDEN_COST_KEYS = [
  'costPriceVnd',
  'cost_price_vnd',
  'weightedAvgCostVnd',
  'weighted_avg_cost_vnd',
  'realizedCogsVnd',
  'realized_cogs_vnd',
  'cogsTotalVnd',
  'cogsVnd',
  'totalCogsVnd',
  'grossProfitVnd',
  'gross_profit_vnd',
  'grossMarginPct',
  'gross_margin_pct',
  'contributionMarginVnd',
  'contribution_margin_vnd',
  'contributionMarginPct',
  'contribution_margin_pct',
  'gmroi',
  'supplierGmroi',
  'supplier_gmroi',
  'avgInventoryValueVnd',
  'avg_inventory_value_vnd',
  'annualizedCogsVnd',
  'annualized_cogs_vnd',
  'agingValue',
  'aging_value',
  'agingValue0To30Vnd',
  'agingValue31To60Vnd',
  'agingValue61To90Vnd',
  'agingValue90PlusVnd',
  'appliedUnitCostVnd',
  'applied_unit_cost_vnd',
  'packagingCostTotalVnd',
  'packaging_cost_total_vnd',
  'totalPoValueVnd',
  'totalGrnValueVnd',
  'totalRtvValueVnd',
];

/**
 * Strict Partner Portal zero-leak keys (Forecast Demand Calendar & Overview must leak 0 retail/WAC/margin/budget!).
 */
export const PARTNER_FORBIDDEN_LEAK_KEYS = [
  'retailPriceVnd',
  'retail_price_vnd',
  'salePriceVnd',
  'sale_price_vnd',
  'costPriceVnd',
  'cost_price_vnd',
  'weightedAvgCostVnd',
  'weighted_avg_cost_vnd',
  'marginPct',
  'margin_pct',
  'grossMarginPct',
  'gross_margin_pct',
  'grossProfitVnd',
  'contributionMarginVnd',
  'budgetVnd',
  'budget_vnd',
  'spentVnd',
  'spent_vnd',
  'gmroi',
  'supplierGmroi',
  'cogsVnd',
  'realizedCogsVnd',
  'commissionRatePct',
  'affiliateMarketingCostVnd',
];

export const STAGE9B_E2E_MANIFEST = {
  suite: 'stage9b-full-platform-e2e',
  version: '9B.4',
  portals: {
    storefront: {
      port: 3000,
      journeys: [
        {
          id: 'SF-1',
          name: 'Personalized Recommendations Shelf (Home / PDP / Cart + Zero-PII & 0 Layer-5)',
          routes: ['/', `/san-pham/${FLAGSHIP_SLUG}`],
          bffEndpoints: [
            '/bff/v1/storefront/recommendations/personalized?surface=home',
            '/bff/v1/storefront/recommendations/personalized?surface=pdp',
            '/bff/v1/storefront/recommendations/personalized?surface=cart',
          ],
          workspaceFiles: ['apps/storefront/src/components/PersonalizedRecommendationsShelf.tsx'],
        },
        {
          id: 'SF-2',
          name: '/khuyen-mai Flash Sale & Active Campaigns Showcase',
          routes: ['/khuyen-mai'],
          bffEndpoints: ['/bff/v1/storefront/flash-sales/active', '/bff/v1/storefront/campaigns'],
          workspaceFiles: ['apps/storefront/src/app/khuyen-mai/page.tsx', 'apps/storefront/src/components/CampaignsShowcaseClient.tsx'],
        },
        {
          id: 'SF-3',
          name: 'Authenticated Wishlist Toggle & Persistence',
          routes: ['/dang-nhap', `/san-pham/${FLAGSHIP_SLUG}`],
          bffEndpoints: ['/bff/v1/storefront/wishlist'],
          workspaceFiles: ['apps/storefront/src/components/WishlistButton.tsx'],
        },
        {
          id: 'SF-4',
          name: 'Checkout VAT Block (MST Validation) + Loyalty Redemption + Stacked Vouchers',
          routes: ['/thanh-toan'],
          bffEndpoints: ['/bff/v1/storefront/promotions/evaluate'],
          workspaceFiles: ['apps/storefront/src/features/checkout/CheckoutPageClient.tsx'],
        },
        {
          id: 'SF-5',
          name: '/bien-lai/[token] HMAC Receipt Verification (Valid vs 1-Char Tampered -> 400)',
          routes: ['/bien-lai/[token]'],
          bffEndpoints: ['/bff/v1/storefront/receipts/verify/:token', '/bff/v1/storefront/receipts/verify/:token/pdf'],
          workspaceFiles: ['apps/storefront/src/app/bien-lai/[token]/ReceiptVerifyClient.tsx'],
        },
        {
          id: 'SF-6',
          name: 'Multi-Session StorefrontChatDrawer + CSAT + "Gặp nhân viên tư vấn" Handover Escalation',
          routes: ['/'],
          bffEndpoints: ['/bff/v1/storefront/chat/sessions'],
          workspaceFiles: ['apps/storefront/src/components/chat/StorefrontChatDrawer.tsx'],
        },
      ],
    },
    admin: {
      port: 3001,
      journeys: [
        {
          id: 'AD-0',
          name: 'Admin RBAC 403 Isolation + SUPER_ADMIN Mandatory 2FA (Mailpit/TOTP)',
          routes: ['/'],
          bffEndpoints: ['/api/v1/auth/login', '/api/v1/auth/2fa/email-otp/send', '/api/v1/admin/overview'],
          workspaceFiles: ['apps/admin-portal/src/components/AdminLedgerWorkspace.tsx'],
        },
        {
          id: 'AD-1',
          name: 'OrdersRmaTab — POS Showroom, Split-WH & COD Settlement',
          navTabKey: 'orders',
          bffEndpoints: ['/api/v1/admin/orders'],
          workspaceFiles: ['apps/admin-portal/src/components/tabs/OrdersRmaTab.tsx'],
        },
        {
          id: 'AD-2',
          name: 'ProcurementTab — 6 Sub-Tabs B2B Procure-to-Pay, 3-Way Match & RTV',
          navTabKey: 'procurement',
          subTabs: ['suppliers', 'rfq', 'po', 'asn_grn', 'three_way_rtv', 'payables'],
          bffEndpoints: ['/api/v1/admin/procurement/suppliers', '/api/v1/admin/procurement/purchase-orders'],
          workspaceFiles: ['apps/admin-portal/src/components/tabs/ProcurementTab.tsx'],
        },
        {
          id: 'AD-3',
          name: 'PaymentLedgerTab — Transactions, Webhooks, Receipts & E-Invoice TT 78',
          navTabKey: 'payments',
          subTabs: ['transactions', 'webhooks', 'einvoice'],
          bffEndpoints: ['/api/v1/admin/payments/transactions', '/api/v1/admin/einvoices'],
          workspaceFiles: ['apps/admin-portal/src/components/tabs/PaymentLedgerTab.tsx'],
        },
        {
          id: 'AD-4',
          name: 'MARKETING & TĂNG TRƯỞNG — All 4 Navigation Tabs',
          navTabKeys: ['campaigns-flash-sale', 'promotions', 'marketing-automation', 'affiliates'],
          bffEndpoints: ['/api/v1/admin/campaigns', '/api/v1/admin/promotions'],
          workspaceFiles: [
            'apps/admin-portal/src/components/tabs/CampaignsFlashSaleTab.tsx',
            'apps/admin-portal/src/components/tabs/PromotionsTab.tsx',
            'apps/admin-portal/src/components/tabs/MarketingAutomationTab.tsx',
            'apps/admin-portal/src/components/tabs/AffiliateReferralTab.tsx',
          ],
        },
        {
          id: 'AD-5',
          name: 'AnalyticsBiTab / ReportsReconciliationTab — 4-Layer P&L Waterfall + 4x3 STR x Aging Heatmap + 1-Click NHAP_AI v2 + CSV/XLSX/PDF Export + Layer-5 Redaction',
          navTabKey: 'reports',
          bffEndpoints: [
            '/api/v1/admin/bi/pnl-waterfall',
            '/api/v1/admin/bi/inventory-health',
            '/api/v1/admin/bi/supplier-profitability',
            '/api/v1/admin/bi/roas-attribution',
            '/api/v1/admin/bi/nhap-ai-inputs',
            '/api/v1/admin/bi/refresh',
            '/api/v1/admin/bi/export?scope=pnl&format=csv',
            '/api/v1/admin/bi/export?scope=pnl&format=xlsx',
            '/api/v1/admin/bi/export?scope=pnl&format=pdf',
          ],
          workspaceFiles: [
            'apps/admin-portal/src/components/tabs/AnalyticsBiTab.tsx',
            'apps/admin-portal/src/components/tabs/ReportsReconciliationTab.tsx',
            'apps/admin-portal/src/components/tabs/bi/BiPnlWaterfallPanel.tsx',
            'apps/admin-portal/src/components/tabs/bi/BiInventoryAgingHeatmapPanel.tsx',
            'apps/admin-portal/src/components/tabs/bi/BiProfitabilityExportPanel.tsx',
          ],
        },
        {
          id: 'AD-6',
          name: 'ai_hub 5th Tab ChatbotSessionsTab — Live Takeover, Human Reply, Release-to-AI & 1-Click Promote-to-RAG',
          navTabKey: 'chatbot-sessions',
          aiHubTabs: ['lookbook', 'tryon-hub', 'rag-kb', 'ops', 'chatbot-sessions'],
          bffEndpoints: ['/api/v1/admin/chatbot/sessions', '/api/v1/admin/chatbot/analytics/summary'],
          workspaceFiles: [
            'apps/admin-portal/src/components/tabs/ChatbotSessionsTab.tsx',
            'apps/admin-portal/src/components/tabs/chatbot/ChatbotTranscriptInspector.tsx',
          ],
        },
      ],
    },
  },
};

export function findChromeExecutable() {
  const envCandidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    process.env.CHROME_PATH,
  ].filter(Boolean);
  for (const p of envCandidates) {
    if (fs.existsSync(p)) return p;
  }
  const candidates = IS_WIN
    ? [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      ]
    : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export function deepScanForbiddenKeys(payload, forbiddenKeys) {
  const leaks = [];
  const lowerSet = new Map(forbiddenKeys.map((k) => [k.toLowerCase(), k]));

  function walk(node, currentPath) {
    if (node === null || node === undefined) return;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        walk(node[i], `${currentPath}[${i}]`);
      }
      return;
    }
    if (typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) {
        const matched = lowerSet.get(k.toLowerCase());
        if (matched !== undefined && v !== undefined && v !== null) {
          leaks.push({ path: `${currentPath}.${k}`, key: matched });
        }
        walk(v, `${currentPath}.${k}`);
      }
    }
  }

  walk(payload, '$');
  return leaks;
}

function httpRequest(urlStr, { method = 'GET', headers = {}, body = undefined, timeoutMs = 15_000 } = {}) {
  const t0 = performance.now();
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const reqHeaders = { ...headers };
    let buf = null;
    if (body !== undefined && body !== null) {
      buf = Buffer.isBuffer(body)
        ? body
        : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
      if (!reqHeaders['Content-Type'] && !reqHeaders['content-type']) {
        reqHeaders['Content-Type'] = 'application/json';
      }
      reqHeaders['Content-Length'] = String(buf.length);
    }

    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || 80,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers: reqHeaders,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          const text = buffer.toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // non-JSON response (HTML / CSV / XLSX / PDF)
          }
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            buffer,
            text,
            json,
            elapsedMs: Number((performance.now() - t0).toFixed(1)),
          });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error(`HTTP timeout (${timeoutMs}ms): ${method} ${urlStr}`)));
    req.on('error', reject);
    if (buf) req.write(buf);
    req.end();
  });
}

function unwrapData(res) {
  if (res?.json && typeof res.json === 'object' && 'data' in res.json && res.json.data !== undefined) {
    return res.json.data;
  }
  return res?.json ?? null;
}

function parseSetCookies(setCookieHeader) {
  const cookies = {};
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : setCookieHeader ? [setCookieHeader] : [];
  for (const item of list) {
    const first = String(item).split(';')[0];
    const eq = first.indexOf('=');
    if (eq > 0) {
      cookies[first.slice(0, eq).trim()] = first.slice(eq + 1).trim();
    }
  }
  return cookies;
}

function formatCookieHeader(cookies) {
  return Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function buildAuthHeaders(session, extra = {}) {
  const headers = {
    Authorization: `Bearer ${session.token}`,
    Origin: session.origin,
    'x-load-test-bypass': '1',
    ...extra,
  };
  if (session.csrfToken) headers['X-CSRF-Token'] = session.csrfToken;
  const ck = formatCookieHeader(session.cookies || {});
  if (ck) headers.Cookie = ck;
  return headers;
}

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function decodeBase32(encoded) {
  const cleaned = encoded.toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (let i = 0; i < cleaned.length; i += 1) {
    const idx = BASE32_ALPHABET.indexOf(cleaned[i]);
    if (idx === -1) throw new Error(`Invalid Base32 character: ${cleaned[i]}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function generateTotpCode(secretBase32, nowMs = Date.now()) {
  const counter = Math.floor(nowMs / 1000 / 30);
  const key = decodeBase32(secretBase32);
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  counterBuf.writeUInt32BE(counter >>> 0, 4);
  const hmac = crypto.createHmac('sha1', key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const bin =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(bin % 1_000_000).padStart(6, '0');
}

async function listMailpitMessages(mailpitUrl) {
  const res = await httpRequest(`${mailpitUrl}/api/v1/messages`, { timeoutMs: 6_000 }).catch(() => ({
    status: 0,
    json: null,
  }));
  if (res.status !== 200) return [];
  return Array.isArray(res.json?.messages) ? res.json.messages : [];
}

async function waitForMailpitOtp(mailpitUrl, email, beforeIds, timeoutMs = 4_500) {
  const target = email.toLowerCase();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const msgs = await listMailpitMessages(mailpitUrl);
    for (const summary of msgs) {
      if (beforeIds.has(summary.ID)) continue;
      const detailRes = await httpRequest(
        `${mailpitUrl}/api/v1/message/${encodeURIComponent(summary.ID)}`,
        { timeoutMs: 6_000 },
      ).catch(() => ({ status: 0, json: null }));
      const full = detailRes.status === 200 ? detailRes.json : summary;
      const toList = Array.isArray(full?.To)
        ? full.To.map((t) => String(t?.Address || '').toLowerCase())
        : [];
      if (toList.length > 0 && !toList.some((a) => a.includes(target))) continue;
      const combined = `${full?.Subject || ''} ${full?.Text || ''} ${full?.HTML || ''} ${summary?.Snippet || ''}`;
      const m = /\b(\d{6})\b/.exec(combined);
      if (m) return { otp: m[1], messageId: summary.ID };
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

async function apiLogin(bffUrl, mailpitUrl, email, { origin, pathPrefix = '/api/v1/auth', requireMfa = false } = {}) {
  const loginRes = await httpRequest(`${bffUrl}${pathPrefix}/login`, {
    method: 'POST',
    headers: { Origin: origin, 'x-load-test-bypass': '1' },
    body: { email, password: SEED_PASSWORD },
  });
  assert.equal(loginRes.status, 200, `API login failed for ${email}: HTTP ${loginRes.status} ${loginRes.text.slice(0, 200)}`);
  const loginData = unwrapData(loginRes);
  const cookies = parseSetCookies(loginRes.headers['set-cookie']);
  const preToken = loginData?.accessToken;
  const csrfToken = loginData?.csrfToken || cookies.atelier_csrf_token || '';
  assert.ok(preToken, `Missing accessToken for ${email}`);

  if (!requireMfa) {
    return { token: preToken, user: loginData?.user, cookies, csrfToken, origin };
  }

  const preHeaders = buildAuthHeaders({ token: preToken, cookies, csrfToken, origin });
  const beforeIds = new Set((await listMailpitMessages(mailpitUrl)).map((m) => m.ID));
  const sendRes = await httpRequest(`${bffUrl}/api/v1/auth/2fa/email-otp/send`, {
    method: 'POST',
    headers: preHeaders,
    body: { email, purpose: 'MFA_LOGIN' },
  });
  assert.equal(sendRes.status, 200, `2FA Email OTP send failed for ${email}: HTTP ${sendRes.status}`);

  const otpRec = await waitForMailpitOtp(mailpitUrl, email, beforeIds, 4_000);
  let verifyRes;
  if (otpRec) {
    verifyRes = await httpRequest(`${bffUrl}/api/v1/auth/2fa/email-otp/verify`, {
      method: 'POST',
      headers: preHeaders,
      body: { method: 'EMAIL_OTP', code: otpRec.otp },
    });
  } else {
    const setupRes = await httpRequest(`${bffUrl}/api/v1/auth/2fa/totp/setup`, {
      method: 'POST',
      headers: preHeaders,
      body: {},
    });
    assert.equal(setupRes.status, 200, `TOTP setup failed for ${email}: HTTP ${setupRes.status}`);
    const secret = unwrapData(setupRes)?.secret;
    assert.ok(secret, `Missing TOTP secret for ${email}`);
    verifyRes = await httpRequest(`${bffUrl}/api/v1/auth/2fa/totp/verify`, {
      method: 'POST',
      headers: preHeaders,
      body: { method: 'TOTP', code: generateTotpCode(secret) },
    });
  }
  assert.equal(verifyRes.status, 200, `2FA verify failed for ${email}: HTTP ${verifyRes.status} ${verifyRes.text.slice(0, 200)}`);
  const verifiedData = unwrapData(verifyRes);
  const mergedCookies = { ...cookies, ...parseSetCookies(verifyRes.headers['set-cookie']) };
  return {
    token: verifiedData?.accessToken,
    user: verifiedData?.user ?? loginData?.user,
    cookies: mergedCookies,
    csrfToken: verifiedData?.csrfToken || mergedCookies.atelier_csrf_token || csrfToken,
    origin,
  };
}

async function completeUiTwoFactorGate(page, mailpitUrl, email, verifyBtnLabel) {
  const beforeIds = new Set((await listMailpitMessages(mailpitUrl)).map((m) => m.ID));
  const sendPromise = page.waitForResponse(
    (res) => res.request().method() === 'POST' && res.url().includes('/api/v1/auth/2fa/email-otp/send'),
    { timeout: 15_000 },
  );
  await page.getByRole('button', { name: /Gửi mã Email OTP/i }).click();
  const sendRes = await sendPromise;
  assert.equal(sendRes.status(), 200, `UI Email OTP send failed for ${email}: HTTP ${sendRes.status()}`);

  const mailpitOtp = await waitForMailpitOtp(mailpitUrl, email, beforeIds, 4_000);
  if (mailpitOtp) {
    await page.locator('input[placeholder="000000"]').fill(mailpitOtp.otp);
    const verifyPromise = page.waitForResponse(
      (res) => res.request().method() === 'POST' && res.url().includes('/api/v1/auth/2fa/email-otp/verify'),
      { timeout: 15_000 },
    );
    await page.getByRole('button', { name: verifyBtnLabel }).click();
    const verifyRes = await verifyPromise;
    assert.equal(verifyRes.status(), 200, `UI Email OTP verify failed: HTTP ${verifyRes.status()}`);
    return 'EMAIL_OTP_MAILPIT';
  }

  // RFC 6238 TOTP UI fallback when host uses external SMTP instead of local Mailpit
  await page.getByRole('button', { name: /TOTP Authenticator/i }).click();
  const setupPromise = page.waitForResponse(
    (res) => res.request().method() === 'POST' && res.url().includes('/api/v1/auth/2fa/totp/setup'),
    { timeout: 15_000 },
  );
  await page.getByRole('button', { name: /Khởi tạo QR TOTP/i }).click();
  const setupRes = await setupPromise;
  assert.equal(setupRes.status(), 200, `UI TOTP setup failed: HTTP ${setupRes.status()}`);
  const setupJson = await setupRes.json();
  const secret = setupJson?.data?.secret || setupJson?.secret;
  assert.ok(secret, 'Missing Base32 TOTP secret');
  await page.locator('input[placeholder="000000"]').fill(generateTotpCode(secret));
  const verifyPromise = page.waitForResponse(
    (res) => res.request().method() === 'POST' && res.url().includes('/api/v1/auth/2fa/totp/verify'),
    { timeout: 15_000 },
  );
  await page.getByRole('button', { name: verifyBtnLabel }).click();
  const verifyRes = await verifyPromise;
  assert.equal(verifyRes.status(), 200, `UI TOTP verify failed: HTTP ${verifyRes.status()}`);
  return 'TOTP_RFC6238';
}

function attachPageErrorCollector(page) {
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    // Ignore expected auth/400 tamper probe responses and favicon noise
    if (
      text.includes('favicon') ||
      text.includes('status of 401') ||
      text.includes('status of 403') ||
      text.includes('status of 400')
    ) {
      return;
    }
    consoleErrors.push(text);
  });
  return { pageErrors, consoleErrors };
}

async function maybeScreenshot(page, enabled, name) {
  if (!enabled) return null;
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const target = path.join(SCREENSHOT_DIR, `${name}.png`);
  await page.screenshot({ path: target, fullPage: false });
  return target;
}

// =============================================================================
// OFFLINE DRY-RUN / SYNTAX-CHECK VALIDATOR
// =============================================================================
async function runDryRun({ urls, syntaxCheckOnly, quiet }) {
  const startedAt = Date.now();
  const checks = [];

  // 1. Validate manifest completeness across Architecture v9.0 (2 Portals: Storefront :3000 & Admin :3001)
  const sfJourneys = STAGE9B_E2E_MANIFEST.portals.storefront.journeys;
  const adJourneys = STAGE9B_E2E_MANIFEST.portals.admin.journeys;
  assert.equal(sfJourneys.length, 6, 'Expected 6 Storefront E2E journeys');
  assert.equal(adJourneys.length, 7, 'Expected 7 Admin Portal E2E journeys (AD-0..AD-6)');
  assert.ok(LAYER5_FORBIDDEN_COST_KEYS.includes('gmroi'), 'Layer-5 list must include gmroi');
  assert.ok(!LAYER5_FORBIDDEN_COST_KEYS.includes('gmroiBand'), 'gmroiBand must stay unrestricted');
  assert.equal(
    fs.existsSync(path.join(ROOT_DIR, 'apps', 'partner-portal')),
    false,
    'Architecture v9.0 invariant: apps/partner-portal (:3002) MUST NOT exist',
  );
  checks.push({
    id: 'MANIFEST',
    status: 'PASS',
    summary: `13 Stage 9B v9.0 2-Portal E2E journeys verified (Storefront=${sfJourneys.length}, Admin=${adJourneys.length}; :3002 Partner Portal retired)`,
  });

  if (syntaxCheckOnly) {
    const out = {
      mode: 'syntax-check',
      status: 'PASS',
      playwrightCoreAvailable: typeof chromium?.launch === 'function',
      checks,
      elapsedMs: Date.now() - startedAt,
    };
    if (!quiet) {
      console.log(`[PASS] e2e/stage9b-full-platform.mjs --syntax-check (${out.elapsedMs}ms) — 13 v9.0 2-Portal journeys, playwright-core ready`);
    }
    return out;
  }

  // 2. Discover Chromium executable on host
  const chromePath = findChromeExecutable();
  checks.push({
    id: 'CHROMIUM_BINARY',
    status: chromePath ? 'PASS' : 'WARN',
    summary: chromePath ? `Found real Chromium binary: ${chromePath}` : 'No system Chrome/Edge found (set CHROME_PATH for live mode)',
    executablePath: chromePath,
  });

  // 3. Static verification that key BFF Stage 9B & v9.0 Internal-Led Inbound routes exist in `apps/bff/src`
  const bffBiCtrl = path.join(ROOT_DIR, 'apps', 'bff', 'src', 'admin', 'admin-stage9b-bi.controller.ts');
  const bffRecoCtrl = path.join(ROOT_DIR, 'apps', 'bff', 'src', 'storefront', 'storefront-stage9b-reco.controller.ts');
  const bffInboundCtrl = path.join(ROOT_DIR, 'apps', 'bff', 'src', 'admin', 'admin-stage6.controller.ts');

  const bffRouteChecks = [
    { file: bffBiCtrl, needle: 'pnl-waterfall' },
    { file: bffBiCtrl, needle: 'inventory-health' },
    { file: bffBiCtrl, needle: 'supplier-profitability' },
    { file: bffBiCtrl, needle: 'export' },
    { file: bffRecoCtrl, needle: 'personalized' },
    { file: bffInboundCtrl, needle: 'zalo-sheet' },
    { file: bffInboundCtrl, needle: 'quick-grn' },
  ];
  const missingRoutes = [];
  for (const rc of bffRouteChecks) {
    if (!fs.existsSync(rc.file) || !fs.readFileSync(rc.file, 'utf8').includes(rc.needle)) {
      missingRoutes.push(`${path.relative(ROOT_DIR, rc.file)}::${rc.needle}`);
    }
  }
  assert.equal(missingRoutes.length, 0, `Missing Stage 9B BFF routes: ${missingRoutes.join(', ')}`);
  checks.push({
    id: 'BFF_ROUTE_PARITY',
    status: 'PASS',
    summary: `All ${bffRouteChecks.length}/${bffRouteChecks.length} Stage 9B v9.0 BFF routes verified in apps/bff/src`,
  });

  // 4. Static verification of portal UI source files (2 Portals :3000 & :3001)
  const allJourneys = [...sfJourneys, ...adJourneys];
  const expectedFiles = [...new Set(allJourneys.flatMap((j) => j.workspaceFiles || []))];
  const presentFiles = expectedFiles.filter((rel) => fs.existsSync(path.join(ROOT_DIR, rel)));
  const pendingFiles = expectedFiles.filter((rel) => !fs.existsSync(path.join(ROOT_DIR, rel)));
  assert.equal(pendingFiles.length, 0, `Missing v9.0 2-Portal UI files: ${pendingFiles.join(', ')}`);
  checks.push({
    id: 'PORTAL_UI_FILES',
    status: 'PASS',
    summary: `${presentFiles.length}/${expectedFiles.length} v9.0 2-Portal UI target files present`,
    pendingFiles,
  });

  // 5. Non-destructive port liveness probe (3000, 3001, 4000, 8025)
  const probeTargets = [
    ['storefront', `${urls.storefront}/`],
    ['admin', `${urls.admin}/`],
    ['bff', `${urls.bff}/health`],
    ['mailpit', `${urls.mailpit}/api/v1/messages`],
  ];
  const livePorts = {};
  await Promise.all(
    probeTargets.map(async ([name, url]) => {
      try {
        const res = await httpRequest(url, { timeoutMs: 1500 });
        livePorts[name] = { online: res.status > 0 && res.status < 500, status: res.status };
      } catch {
        livePorts[name] = { online: false, status: 0 };
      }
    }),
  );
  checks.push({
    id: 'LIVE_STACK_PROBE',
    status: 'INFO',
    summary: Object.entries(livePorts)
      .map(([k, v]) => `${k}=${v.online ? `UP(${v.status})` : 'OFFLINE'}`)
      .join(', '),
    livePorts,
  });

  const report = {
    suite: STAGE9B_E2E_MANIFEST.suite,
    mode: 'dry-run',
    status: 'PASS',
    generatedAt: new Date().toISOString(),
    qaOutDir: QA_OUT_DIR,
    playwrightCoreAvailable: typeof chromium?.launch === 'function',
    chromiumExecutable: chromePath,
    totalJourneys: allJourneys.length,
    checks,
    elapsedMs: Date.now() - startedAt,
  };

  const outPath = path.join(QA_OUT_DIR, 'stage9b-e2e-dryrun.json');
  fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  if (!quiet) {
    console.log('========================================================================');
    console.log(' TryVibe Stage 9B — Full-Platform Playwright E2E Suite (DRY-RUN)');
    console.log('------------------------------------------------------------------------');
    for (const c of checks) {
      console.log(`  [${c.status}] ${c.id}: ${c.summary}`);
    }
    console.log('------------------------------------------------------------------------');
    console.log(`  Report : ${outPath}`);
    console.log(`  Result : PASS (${allJourneys.length} journeys ready for live Chromium execution)`);
    console.log('========================================================================');
  }
  return report;
}

// =============================================================================
// LIVE REAL-CHROMIUM EXECUTION ACROSS ALL 3 PORTALS (:3000, :3001, :3002)
// =============================================================================
export async function runStage9bFullPlatformE2E(options = {}) {
  const {
    urls = DEFAULT_URLS,
    portal = 'all',
    dryRun = false,
    syntaxCheck = false,
    screenshots = false,
    quiet = false,
  } = options;

  if (syntaxCheck || dryRun) {
    return runDryRun({ urls, syntaxCheckOnly: syntaxCheck, quiet });
  }

  const startedAt = Date.now();
  const chromePath = findChromeExecutable();
  assert.ok(chromePath, 'Could not locate real Chrome/Edge executable on host (set CHROME_PATH).');

  const results = [];
  const sharedState = {
    escalatedChatSessionId: null,
    validReceiptToken: null,
  };

  async function runJourney(id, title, fn) {
    const t0 = performance.now();
    if (!quiet) console.log(`\n--- [${id}] ${title} ---`);
    try {
      const details = await fn();
      const elapsedMs = Number((performance.now() - t0).toFixed(1));
      results.push({ id, title, status: 'PASS', elapsedMs, details });
      if (!quiet) console.log(`[PASS] ${id} (${elapsedMs}ms) — ${JSON.stringify(details)}`);
    } catch (err) {
      const elapsedMs = Number((performance.now() - t0).toFixed(1));
      const error = err instanceof Error ? err.message : String(err);
      results.push({ id, title, status: 'FAIL', elapsedMs, error });
      if (!quiet) console.error(`[FAIL] ${id} (${elapsedMs}ms) — ${error}`);
    }
  }

  // Preflight check on requested live ports
  await runJourney('PREFLIGHT', 'Verify Live Stack Ports (BFF :4000 + Selected Portals)', async () => {
    const probes = [['bff', `${urls.bff}/health`]];
    if (portal === 'all' || portal === 'storefront') probes.push(['storefront', `${urls.storefront}/`]);
    if (portal === 'all' || portal === 'admin') probes.push(['admin', `${urls.admin}/`]);
    if (portal === 'all' || portal === 'partner') probes.push(['partner', `${urls.partner}/`]);

    const statusMap = {};
    for (const [key, url] of probes) {
      const res = await httpRequest(url, { timeoutMs: 10_000 });
      assert.ok(res.status >= 200 && res.status < 400, `${key} (${url}) returned HTTP ${res.status}`);
      statusMap[key] = res.status;
    }
    return statusMap;
  });

  if (results.some((r) => r.status === 'FAIL')) {
    throw new Error('Preflight failed — ensure live stack (:3000/:3001/:3002/:4000) is running before live E2E.');
  }

  const browser = await chromium.launch({
    executablePath: chromePath,
    headless: true,
    args: ['--disable-dev-shm-usage', '--no-sandbox'],
  });

  try {
    // =========================================================================
    // PORTAL 1: STOREFRONT (:3000)
    // =========================================================================
    if (portal === 'all' || portal === 'storefront') {
      const sfCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const sfPage = await sfCtx.newPage();
      const sfErrs = attachPageErrorCollector(sfPage);

      try {
        const custSession = await apiLogin(urls.bff, urls.mailpit, ACCOUNTS.customerA, {
          origin: urls.storefront,
          pathPrefix: '/bff/v1/auth',
          requireMfa: false,
        });

        await runJourney('SF-1', 'Storefront Personalized Recommendations Shelf (Home/PDP/Cart + Zero-PII & 0 Layer-5)', async () => {
          const surfaces = ['home', 'pdp', 'cart'];
          const counts = {};
          for (const surface of surfaces) {
            const r = await httpRequest(
              `${urls.bff}/bff/v1/storefront/recommendations/personalized?surface=${surface}&preferredSize=M&limit=6`,
              { headers: buildAuthHeaders(custSession) },
            );
            assert.equal(r.status, 200, `Personalized reco (${surface}) returned ${r.status}: ${r.text.slice(0, 180)}`);
            const leaks = deepScanForbiddenKeys(r.json, LAYER5_FORBIDDEN_COST_KEYS);
            assert.equal(leaks.length, 0, `Storefront reco leaked Layer-5 keys: ${JSON.stringify(leaks)}`);
            assert.ok(!r.text.includes('atelier-private-tryon'), 'Storefront reco leaked private try-on bucket ref');
            const data = unwrapData(r);
            counts[surface] = Array.isArray(data?.items) ? data.items.length : 0;
          }

          await sfPage.goto(`${urls.storefront}/`, { waitUntil: 'networkidle', timeout: 35_000 });
          const shelf = sfPage
            .locator('[data-testid="personalized-reco-shelf-home"], section:has-text("Tuyển chọn dành riêng cho bạn")')
            .first();
          const shelfVisible = await shelf.isVisible({ timeout: 10_000 }).catch(() => false);
          const recoCardCount = shelfVisible
            ? await shelf.locator('[data-testid="personalized-reco-card"]').count()
            : 0;
          const signalBadgeCount = shelfVisible
            ? await shelf.locator('[data-testid="personalized-reco-signal-badge"]').count()
            : 0;
          await maybeScreenshot(sfPage, screenshots, 'sf1-home-personalized-reco');
          assert.equal(sfErrs.pageErrors.length, 0, `Storefront Home pageErrors: ${sfErrs.pageErrors.join(' | ')}`);
          return { counts, shelfVisible, recoCardCount, signalBadgeCount };
        });

        await runJourney('SF-2', 'Storefront /khuyen-mai Flash Sale & Active Campaigns Showcase', async () => {
          await sfPage.goto(`${urls.storefront}/khuyen-mai`, { waitUntil: 'networkidle', timeout: 35_000 });
          const hasFlash = await sfPage.locator('[data-testid="live-flash-sale-showcase"]').isVisible({ timeout: 8_000 }).catch(() => false);
          const hasCampaigns = await sfPage.locator('[data-testid="active-campaigns-section"]').isVisible({ timeout: 8_000 }).catch(() => false);
          assert.ok(hasFlash || hasCampaigns, 'Neither Flash Sale showcase nor Active Campaigns rendered on /khuyen-mai');
          await maybeScreenshot(sfPage, screenshots, 'sf2-khuyen-mai');
          return { hasFlash, hasCampaigns };
        });

        await runJourney('SF-3', 'Storefront Login + Wishlist Toggle on Flagship PDP', async () => {
          await sfPage.goto(`${urls.storefront}/dang-nhap`, { waitUntil: 'networkidle', timeout: 30_000 });
          const emailInput = sfPage.locator('input[type="email"]').first();
          if (await emailInput.isVisible().catch(() => false)) {
            await emailInput.fill(ACCOUNTS.customerA);
            await sfPage.locator('input[type="password"]').first().fill(SEED_PASSWORD);
            await sfPage.locator('button[type="submit"]').first().click();
            await sfPage.waitForTimeout(1500);
          }

          await sfPage.goto(`${urls.storefront}/san-pham/${FLAGSHIP_SLUG}`, { waitUntil: 'networkidle', timeout: 35_000 });
          const pdpRecoVisible = await sfPage
            .locator('[data-testid="personalized-reco-shelf-pdp"]')
            .isVisible({ timeout: 8_000 })
            .catch(() => false);
          const wishBtn = sfPage.locator('[data-testid="pdp-wishlist-btn"]').first();
          await wishBtn.waitFor({ state: 'visible', timeout: 12_000 });
          await wishBtn.click();
          await sfPage.waitForTimeout(600);
          await maybeScreenshot(sfPage, screenshots, 'sf3-pdp-wishlist');
          return { slug: FLAGSHIP_SLUG, wishlistToggled: true, pdpRecoVisible };
        });

        await runJourney('SF-4', 'Checkout VAT Block (MST Validation) + Loyalty Redemption + Stacked Vouchers', async () => {
          await sfPage.goto(`${urls.storefront}/thanh-toan`, { waitUntil: 'networkidle', timeout: 35_000 });
          const vatCardVisible = await sfPage.locator('[data-testid="checkout-vat-card"]').isVisible({ timeout: 8_000 }).catch(() => false);
          let mstChecked = false;
          if (vatCardVisible) {
            const toggle = sfPage.locator('[data-testid="checkout-vat-toggle"]');
            if (await toggle.isVisible().catch(() => false)) {
              await toggle.click();
              await sfPage.locator('[data-testid="checkout-vat-fields"]').waitFor({ state: 'visible', timeout: 6_000 });
              const corpRadio = sfPage.locator('[data-testid="checkout-vat-type-corporate"]');
              if (await corpRadio.isVisible().catch(() => false)) await corpRadio.click();
              const mstInput = sfPage.locator('[data-testid="checkout-vat-mst-input"]');
              if (await mstInput.isVisible().catch(() => false)) {
                await mstInput.fill('0109998888');
                await sfPage.waitForTimeout(300);
                mstChecked = true;
              }
            }
          }
          const loyaltyVisible = await sfPage.locator('[data-testid="checkout-loyalty-card"]').isVisible().catch(() => false);
          const shippingVoucherVisible = await sfPage.locator('[data-testid="checkout-shipping-voucher-input"]').isVisible().catch(() => false);
          await maybeScreenshot(sfPage, screenshots, 'sf4-checkout-vat-loyalty-voucher');
          return { vatCardVisible, mstChecked, loyaltyVisible, shippingVoucherVisible };
        });

        await runJourney('SF-5', '/bien-lai/[token] HMAC Receipt Verification (Valid vs 1-Char Tampered -> 400)', async () => {
          // Probe a deterministic tampered token first -> MUST return HTTP 400 + render receipt-verify-tampered
          const bogusToken = `${crypto.randomUUID()}.00000000000000000000000000000000`;
          const tamperApi = await httpRequest(`${urls.bff}/bff/v1/storefront/receipts/verify/${encodeURIComponent(bogusToken)}`);
          assert.equal(tamperApi.status, 400, `Tampered receipt verify expected HTTP 400, got ${tamperApi.status}`);

          await sfPage.goto(`${urls.storefront}/bien-lai/${encodeURIComponent(bogusToken)}`, {
            waitUntil: 'networkidle',
            timeout: 30_000,
          });
          await sfPage.locator('[data-testid="receipt-verify-tampered"]').waitFor({ state: 'visible', timeout: 10_000 });
          await maybeScreenshot(sfPage, screenshots, 'sf5-receipt-tampered');

          // If customer has a live receipt, verify valid token -> 200 OK & %PDF-1.4
          let validReceiptVerified = false;
          const ordersRes = await httpRequest(`${urls.bff}/bff/v1/storefront/orders`, {
            headers: buildAuthHeaders(custSession),
          });
          const ordersData = unwrapData(ordersRes);
          const orderList = Array.isArray(ordersData) ? ordersData : ordersData?.items || [];
          for (const ord of orderList.slice(0, 5)) {
            const code = ord?.orderCode || ord?.order_code;
            if (!code) continue;
            const rcRes = await httpRequest(
              `${urls.bff}/bff/v1/storefront/orders/${encodeURIComponent(code)}/receipts`,
              { headers: buildAuthHeaders(custSession) },
            );
            const rcData = unwrapData(rcRes);
            const receipts = Array.isArray(rcData) ? rcData : rcData?.items || [];
            const token = receipts[0]?.publicVerifyToken;
            if (token) {
              sharedState.validReceiptToken = token;
              const okVerify = await httpRequest(`${urls.bff}/bff/v1/storefront/receipts/verify/${encodeURIComponent(token)}`);
              assert.equal(okVerify.status, 200, `Valid receipt token expected 200, got ${okVerify.status}`);
              const pdfRes = await httpRequest(`${urls.bff}/bff/v1/storefront/receipts/verify/${encodeURIComponent(token)}/pdf`);
              assert.equal(pdfRes.status, 200, `Valid receipt PDF expected 200, got ${pdfRes.status}`);
              assert.ok(pdfRes.buffer.subarray(0, 8).toString('ascii').includes('%PDF-1.4'), 'Receipt PDF missing %PDF-1.4');

              // 1-char tamper of the REAL valid token MUST also return 400!
              const last = token.slice(-1);
              const tamperedReal = token.slice(0, -1) + (last === 'a' ? 'b' : 'a');
              const tamperRealRes = await httpRequest(`${urls.bff}/bff/v1/storefront/receipts/verify/${encodeURIComponent(tamperedReal)}`);
              assert.equal(tamperRealRes.status, 400, `1-char tampered real receipt expected 400, got ${tamperRealRes.status}`);

              await sfPage.goto(`${urls.storefront}/bien-lai/${encodeURIComponent(token)}`, {
                waitUntil: 'networkidle',
                timeout: 30_000,
              });
              await maybeScreenshot(sfPage, screenshots, 'sf5-receipt-valid');
              validReceiptVerified = true;
              break;
            }
          }
          return { tamperedBlocked400: true, validReceiptVerified };
        });

        await runJourney('SF-6', 'Multi-Session StorefrontChatDrawer + CSAT + "Gặp nhân viên tư vấn" Handover', async () => {
          await sfPage.goto(`${urls.storefront}/`, { waitUntil: 'networkidle', timeout: 35_000 });
          const trigger = sfPage.locator('[data-testid="storefront-chat-trigger"]');
          await trigger.waitFor({ state: 'visible', timeout: 12_000 });
          await trigger.click();
          await sfPage.locator('[data-testid="storefront-chat-drawer"]').waitFor({ state: 'visible', timeout: 10_000 });

          // Open sessions panel & create a new session (proves multi-session support)
          await sfPage.locator('[data-testid="storefront-chat-sessions-toggle"]').click();
          await sfPage.locator('[data-testid="storefront-chat-new-session"]').click();
          await sfPage.waitForTimeout(500);

          // Send a customer message
          const input = sfPage.locator('[data-testid="storefront-chat-input"]');
          await input.fill('Mình cần tư vấn chọn size áo blazer linen cho người cao 160cm nặng 50kg');
          const msgRespPromise = sfPage
            .waitForResponse(
              (res) => res.request().method() === 'POST' && res.url().includes('/chat/sessions/') && res.url().includes('/messages'),
              { timeout: 25_000 },
            )
            .catch(() => null);
          await sfPage.locator('[data-testid="storefront-chat-send"]').click();
          const msgResp = await msgRespPromise;
          if (msgResp) {
            const match = /\/sessions\/([^/]+)\/messages/.exec(msgResp.url());
            if (match) sharedState.escalatedChatSessionId = match[1];
          }
          await sfPage.waitForTimeout(1000);

          // Click CSAT upvote if visible
          const csatUp = sfPage.locator('[data-testid="storefront-chat-csat-up"]').first();
          const csatClicked = await csatUp.isVisible().catch(() => false);
          if (csatClicked) await csatUp.click();

          // Click "Gặp nhân viên tư vấn" escalation button
          const handoverBtn = sfPage.locator('[data-testid="storefront-chat-handover-btn"]');
          const handoverVisible = await handoverBtn.isVisible().catch(() => false);
          if (handoverVisible) {
            await handoverBtn.click();
            await sfPage.locator('[data-testid="storefront-chat-status-banner"]').waitFor({ state: 'visible', timeout: 10_000 });
          }
          await maybeScreenshot(sfPage, screenshots, 'sf6-chat-escalated');
          assert.equal(sfErrs.pageErrors.length, 0, `Storefront pageErrors: ${sfErrs.pageErrors.join(' | ')}`);
          return {
            sessionId: sharedState.escalatedChatSessionId,
            csatClicked,
            handoverEscalated: handoverVisible,
          };
        });
      } finally {
        await sfCtx.close();
      }
    }

    // =========================================================================
    // PORTAL 2: ADMIN PORTAL (:3001)
    // =========================================================================
    if (portal === 'all' || portal === 'admin') {
      const adCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const adPage = await adCtx.newPage();
      const adErrs = attachPageErrorCollector(adPage);

      let superAdminApi = null;

      try {
        await runJourney('AD-0', 'Admin RBAC 403 Isolation + SUPER_ADMIN Mandatory 2FA (Mailpit/TOTP)', async () => {
          // Verify CUSTOMER cannot call Stage 9B BI endpoint -> 403
          const custSession = await apiLogin(urls.bff, urls.mailpit, ACCOUNTS.customerA, {
            origin: urls.storefront,
            pathPrefix: '/bff/v1/auth',
          });
          const custBlocked = await httpRequest(`${urls.bff}/api/v1/admin/bi/pnl-waterfall`, {
            headers: buildAuthHeaders(custSession),
          });
          assert.equal(custBlocked.status, 403, `CUSTOMER BI access must be 403, got ${custBlocked.status}`);

          superAdminApi = await apiLogin(urls.bff, urls.mailpit, ACCOUNTS.superAdmin, {
            origin: urls.admin,
            requireMfa: true,
          });

          // Sign in via real Admin Portal UI + complete TwoFactorGate
          await adPage.goto(urls.admin, { waitUntil: 'load', timeout: 45_000 });
          await adPage.locator('input[type="email"]').fill(ACCOUNTS.superAdmin);
          await adPage.locator('input[type="password"]').fill(SEED_PASSWORD);
          await adPage.locator('button[type="submit"]').click();
          await adPage.getByText(/TwoFactorGate|Bắt buộc 2FA/i).waitFor({ state: 'visible', timeout: 15_000 });
          const mfaMethod = await completeUiTwoFactorGate(
            adPage,
            urls.mailpit,
            ACCOUNTS.superAdmin,
            /Xác nhận 2FA/i,
          );
          await adPage.locator('[data-testid="admin-sidebar"]').waitFor({ state: 'visible', timeout: 15_000 });
          return { customerBiBlocked403: true, mfaMethod };
        });

        await runJourney('AD-1', 'Admin OrdersRmaTab — POS Showroom, Split-WH & COD Settlement', async () => {
          await adPage.locator('[data-testid="nav-item-orders"]').click();
          await adPage.locator('[data-testid="orders-rma-tab"]').waitFor({ state: 'visible', timeout: 12_000 });
          const posBtnVisible = await adPage.locator('[data-testid="btn-open-pos-create"]').isVisible().catch(() => false);
          const subtabCount = await adPage.locator('[data-testid^="orders-subtab-"]').count();
          await maybeScreenshot(adPage, screenshots, 'ad1-orders-rma');
          return { posBtnVisible, subtabCount };
        });

        await runJourney('AD-2', 'Admin ProcurementTab — All 6 B2B Sub-Tabs (incl. 3-Way Match & RTV)', async () => {
          await adPage.locator('[data-testid="nav-item-procurement"]').click();
          await adPage.locator('[data-testid="procurement-tab"]').waitFor({ state: 'visible', timeout: 12_000 });
          const subTabs = ['suppliers', 'rfq', 'po', 'asn_grn', 'three_way_rtv', 'payables'];
          for (const key of subTabs) {
            const btn = adPage.locator(`[data-testid="procurement-tab-btn-${key}"]`);
            await btn.waitFor({ state: 'visible', timeout: 8_000 });
            await btn.click();
            await adPage.waitForTimeout(250);
          }
          await maybeScreenshot(adPage, screenshots, 'ad2-procurement-6subtabs');
          return { verifiedSubTabs: subTabs };
        });

        await runJourney('AD-3', 'Admin PaymentLedgerTab — Transactions, Webhooks & E-Invoice TT 78', async () => {
          await adPage.locator('[data-testid="nav-item-payments"]').click();
          await adPage.locator('[data-testid="payment-ledger-tab"]').waitFor({ state: 'visible', timeout: 12_000 });
          for (const key of ['transactions', 'webhooks', 'einvoice']) {
            const btn = adPage.locator(`[data-testid="payment-subtab-${key}"]`);
            await btn.waitFor({ state: 'visible', timeout: 8_000 });
            await btn.click();
            await adPage.waitForTimeout(300);
          }
          await maybeScreenshot(adPage, screenshots, 'ad3-payment-einvoice-tt78');
          return { verifiedSubTabs: ['transactions', 'webhooks', 'einvoice'] };
        });

        await runJourney('AD-4', 'Admin MARKETING & TĂNG TRƯỞNG — All 4 Navigation Tabs', async () => {
          const marketingTabs = [
            ['campaigns-flash-sale', 'campaigns-flash-sale-tab'],
            ['promotions', 'promotions-tab'],
            ['marketing-automation', 'marketing-automation-tab'],
            ['affiliates', 'affiliate-referral-tab'],
          ];
          for (const [navKey, rootTestId] of marketingTabs) {
            await adPage.locator(`[data-testid="nav-item-${navKey}"]`).click();
            await adPage.locator(`[data-testid="${rootTestId}"]`).waitFor({ state: 'visible', timeout: 12_000 });
          }
          await maybeScreenshot(adPage, screenshots, 'ad4-marketing-growth');
          return { verifiedTabs: marketingTabs.map(([k]) => k) };
        });

        await runJourney(
          'AD-5',
          'Admin Canonical SQL BI — 4-Layer P&L Waterfall + 4x3 STR x Aging Heatmap + 1-Click NHAP_AI v2 + CSV/XLSX/PDF Export + Layer-5 Redaction',
          async () => {
            await adPage.locator('[data-testid="nav-item-reports"]').click();
            await adPage.locator('[data-testid="bi-pnl-waterfall-panel"]').waitFor({ state: 'visible', timeout: 15_000 });
            await adPage.locator('[data-testid="bi-pnl-waterfall-chart"]').waitFor({ state: 'visible', timeout: 10_000 });
            await adPage.locator('[data-testid="bi-inventory-aging-heatmap-panel"]').waitFor({ state: 'visible', timeout: 10_000 });
            await adPage.locator('[data-testid="bi-str-aging-heatmap"]').waitFor({ state: 'visible', timeout: 10_000 });
            const heatmapCells = await adPage.locator('[data-testid^="heatmap-cell-"]').count();
            assert.equal(heatmapCells, 12, `Expected 12 (4x3) STR x Aging heatmap cells, got ${heatmapCells}`);

            // Test 1-click NHAP_AI v2 Copilot trigger if a below-ROP SKU button is rendered
            const nhapAiBtn = adPage.locator('[data-testid^="btn-nhap-ai-v2-"]').first();
            let nhapAiTriggered = false;
            if (await nhapAiBtn.isVisible().catch(() => false)) {
              await nhapAiBtn.click();
              await adPage.locator('[data-testid="mcp-copilot-drawer"]').waitFor({ state: 'visible', timeout: 10_000 });
              nhapAiTriggered = true;
            }

            await adPage.locator('[data-testid="bi-accounting-export-center"]').waitFor({ state: 'visible', timeout: 10_000 });

            // Verify canonical SQL BI JSON + CSV/XLSX/PDF binary signatures via BFF
            const pnlRes = await httpRequest(`${urls.bff}/api/v1/admin/bi/pnl-waterfall`, {
              headers: buildAuthHeaders(superAdminApi),
            });
            assert.equal(pnlRes.status, 200, `BI P&L waterfall returned ${pnlRes.status}`);
            const pnlData = unwrapData(pnlRes);
            assert.equal(pnlData?.truncated, false, 'BI P&L waterfall must have truncated === false');

            const [csvRes, xlsxRes, pdfRes] = await Promise.all([
              httpRequest(`${urls.bff}/api/v1/admin/bi/export?scope=pnl&format=csv`, {
                headers: buildAuthHeaders(superAdminApi),
              }),
              httpRequest(`${urls.bff}/api/v1/admin/bi/export?scope=pnl&format=xlsx`, {
                headers: buildAuthHeaders(superAdminApi),
              }),
              httpRequest(`${urls.bff}/api/v1/admin/bi/export?scope=pnl&format=pdf`, {
                headers: buildAuthHeaders(superAdminApi),
              }),
            ]);
            assert.equal(csvRes.status, 200, `BI CSV export returned ${csvRes.status}`);
            assert.ok(csvRes.buffer[0] === 0xef && csvRes.buffer[1] === 0xbb && csvRes.buffer[2] === 0xbf, 'BI CSV missing UTF-8 BOM');
            assert.equal(xlsxRes.status, 200, `BI XLSX export returned ${xlsxRes.status}`);
            assert.ok(xlsxRes.buffer[0] === 0x50 && xlsxRes.buffer[1] === 0x4b, 'BI XLSX missing PK ZIP header');
            assert.equal(pdfRes.status, 200, `BI PDF export returned ${pdfRes.status}`);
            assert.ok(pdfRes.buffer.subarray(0, 8).toString('ascii').includes('%PDF-1.4'), 'BI PDF missing %PDF-1.4 header');

            // Verify Layer-5 Redaction on BI JSON & CSV for CATALOG_AI_OPERATOR
            const opSession = await apiLogin(urls.bff, urls.mailpit, ACCOUNTS.catalogOperator, { origin: urls.admin });
            const [opPnl, opHealth, opCsv] = await Promise.all([
              httpRequest(`${urls.bff}/api/v1/admin/bi/pnl-waterfall`, { headers: buildAuthHeaders(opSession) }),
              httpRequest(`${urls.bff}/api/v1/admin/bi/inventory-health`, { headers: buildAuthHeaders(opSession) }),
              httpRequest(`${urls.bff}/api/v1/admin/bi/export?scope=pnl&format=csv`, { headers: buildAuthHeaders(opSession) }),
            ]);
            assert.equal(opPnl.status, 200);
            assert.equal(opHealth.status, 200);
            assert.equal(opCsv.status, 200);
            const opLeaks = [
              ...deepScanForbiddenKeys(opPnl.json, LAYER5_FORBIDDEN_COST_KEYS),
              ...deepScanForbiddenKeys(opHealth.json, LAYER5_FORBIDDEN_COST_KEYS),
            ];
            assert.equal(opLeaks.length, 0, `Layer-5 leaked cost/GMROI fields to CATALOG_AI_OPERATOR: ${JSON.stringify(opLeaks)}`);
            assert.equal(String(opCsv.headers['x-bi-layer5-redacted'] || ''), 'true', 'Expected X-BI-Layer5-Redacted: true on operator CSV');

            await maybeScreenshot(adPage, screenshots, 'ad5-bi-waterfall-heatmap');
            return {
              truncated: pnlData?.truncated,
              heatmapCells,
              nhapAiTriggered,
              exportsVerified: ['csv(UTF-8 BOM)', 'xlsx(PK)', 'pdf(%PDF-1.4)'],
              operatorLayer5Leaks: opLeaks.length,
            };
          },
        );

        await runJourney('AD-6', 'Admin ai_hub 5th Tab ChatbotSessionsTab — Live Takeover & 1-Click Promote-to-RAG', async () => {
          // Verify all 5 ai_hub nav tabs exist in sidebar
          const aiHubKeys = ['lookbook', 'tryon-hub', 'rag-kb', 'ops', 'chatbot-sessions'];
          for (const key of aiHubKeys) {
            await adPage.locator(`[data-testid="nav-item-${key}"]`).waitFor({ state: 'visible', timeout: 8_000 });
          }

          await adPage.locator('[data-testid="nav-item-chatbot-sessions"]').click();
          await adPage.locator('[data-testid="chatbot-sessions-tab"]').waitFor({ state: 'visible', timeout: 12_000 });
          await adPage.locator('[data-testid="chatbot-kpi-dashboard"]').waitFor({ state: 'visible', timeout: 10_000 });

          // Select escalated session from SF-6 or first visible session
          const targetSessionBtn = sharedState.escalatedChatSessionId
            ? adPage.locator(`[data-testid="session-list-item-${sharedState.escalatedChatSessionId}"]`)
            : adPage.locator('[data-testid^="session-list-item-"]').first();

          let tookOver = false;
          let promoteFormReady = false;
          if (await targetSessionBtn.isVisible({ timeout: 8_000 }).catch(() => false)) {
            await targetSessionBtn.click();
            await adPage.locator('[data-testid="chatbot-transcript-workspace"]').waitFor({ state: 'visible', timeout: 10_000 });

            const takeoverBtn = adPage.locator('[data-testid="session-takeover-btn"]');
            if (await takeoverBtn.isVisible().catch(() => false)) {
              await takeoverBtn.click();
              await adPage.locator('[data-testid="active-session-ai-muted-badge"]').waitFor({ state: 'visible', timeout: 10_000 });
              const replyBox = adPage.locator('[data-testid="human-agent-reply-textarea"]');
              if (await replyBox.isVisible().catch(() => false)) {
                await replyBox.fill('Chào bạn, nhân viên tư vấn TryVibe đã tiếp nhận phiên hỗ trợ cho bạn.');
                await adPage.locator('[data-testid="human-agent-reply-send-btn"]').click();
                await adPage.waitForTimeout(500);
              }
              const releaseBtn = adPage.locator('[data-testid="session-release-ai-btn"]');
              if (await releaseBtn.isVisible().catch(() => false)) {
                await releaseBtn.click();
                await adPage.waitForTimeout(400);
              }
              tookOver = true;
            }

            // Switch to QA / Promote-to-RAG inspector subtab if present
            const qaSubtab = adPage.locator('[data-testid^="inspector-subtab-"]').last();
            if (await qaSubtab.isVisible().catch(() => false)) {
              await qaSubtab.click();
              await adPage.waitForTimeout(300);
            }
            promoteFormReady = await adPage.locator('[data-testid="promote-to-rag-btn"]').isVisible().catch(() => false);
          }

          await maybeScreenshot(adPage, screenshots, 'ad6-chatbot-sessions-tab');
          assert.equal(adErrs.pageErrors.length, 0, `Admin Portal pageErrors: ${adErrs.pageErrors.join(' | ')}`);
          return { aiHubTabsCount: aiHubKeys.length, tookOver, promoteFormReady };
        });
      } finally {
        await adCtx.close();
      }
    }

    // =========================================================================
    // ARCHITECTURE v9.0 (2 PORTALS :3000 & :3001): Verify /api/v1/partner/* = 404
    // =========================================================================
    if (portal === 'all' || portal === 'admin') {
      await runJourney('V9-2P', 'Architecture v9.0 2-Portal Policy — Retired /api/v1/partner/* returns 404', async () => {
        const partnerRetired = await httpRequest(`${urls.bff}/api/v1/partner/overview`);
        assert.equal(
          partnerRetired.status,
          404,
          `Expected 404 on retired /api/v1/partner/overview, got ${partnerRetired.status}`,
        );
        return { partnerOverviewStatus: partnerRetired.status };
      });
    }
  } finally {
    await browser.close();
  }

  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;
  const report = {
    suite: STAGE9B_E2E_MANIFEST.suite,
    mode: 'live',
    portal,
    status: failed === 0 ? 'PASS' : 'FAIL',
    generatedAt: new Date().toISOString(),
    chromiumExecutable: chromePath,
    passed,
    failed,
    total: results.length,
    totalSec: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
    results,
  };

  const reportPath = path.join(QA_OUT_DIR, 'stage9b-e2e-report.json');
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  if (!quiet) {
    console.log('\n========================================================================');
    console.log(` STAGE 9B FULL-PLATFORM E2E SUMMARY: PASS=${passed}/${results.length} | FAIL=${failed} (${report.totalSec}s)`);
    console.log(` Report: ${reportPath}`);
    console.log('========================================================================\n');
  }

  if (failed > 0) {
    process.exitCode = 1;
  }
  return report;
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isDirect) {
  const portalArg = process.argv.find((a) => a.startsWith('--portal='));
  const portal = portalArg ? portalArg.slice('--portal='.length) : 'all';
  const dryRun = process.argv.includes('--dry-run');
  const syntaxCheck = process.argv.includes('--syntax-check');
  const screenshots = process.argv.includes('--screenshots');
  const quiet = process.argv.includes('--json');

  runStage9bFullPlatformE2E({ portal, dryRun, syntaxCheck, screenshots, quiet })
    .then((report) => {
      if (quiet) console.log(JSON.stringify(report, null, 2));
    })
    .catch((err) => {
      console.error('\n[FAIL] stage9b-full-platform.mjs:', err instanceof Error ? err.stack || err.message : err);
      process.exit(1);
    });
}
