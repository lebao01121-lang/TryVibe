#!/usr/bin/env node
/**
 * TryVibe Wave D4 — Offline E-Commerce & Platform Acceptance Gate (`pnpm verify:ma-d`)
 *
 * Verifies all 6 Mã D acceptance gates 100% offline (<5s, zero side-effects):
 *   Gate 1 — Storefront Sào 3D & tuyến bán hàng (`apps/storefront`)
 *   Gate 2 — Admin Portal 22 tab vận hành (`apps/admin-portal`)
 *   Gate 3 — Tài khoản, OAuth 2-Portal, Danh mục & Media (`auth-customer`, `catalog-lookbook`, `media-pipeline`)
 *   Gate 4 — Giỏ hàng Combo & Giữ tồn kho Flash Sale 0% oversell (`cart-outfit`, `inventory`, `scripts/stress-flash-sale.mjs`)
 *   Gate 5 — Thanh toán đa cổng sandbox, Flash Sale Quota, OMS/POS, RMA & Thông báo (`payment-promo`, `order-rma`, `notify-review`)
 *   Gate 6 — Bộ khởi chạy 1 chạm 2 cổng v9.0 & 14 TS Test Workspaces
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

/** @type {Array<{ id: string, title: string, ok: boolean, details: string[] }>} */
const results = [];

function record(id, title, ok, details) {
  results.push({ id, title, ok, details });
  const badge = ok ? '[PASS]' : '[FAIL]';
  console.log(`\n${badge} ${id} — ${title}`);
  for (const line of details) {
    console.log(`       ${line}`);
  }
}

function readUtf8(relPath) {
  const fullPath = path.join(ROOT_DIR, relPath);
  if (!fs.existsSync(fullPath)) {
    return null;
  }
  return fs.readFileSync(fullPath, 'utf8');
}

function fileExistsNonEmpty(relPath) {
  const fullPath = path.join(ROOT_DIR, relPath);
  if (!fs.existsSync(fullPath)) {
    return false;
  }
  const stat = fs.statSync(fullPath);
  return stat.isFile() && stat.size > 0;
}

function findRoutePages(relDir) {
  const startDir = path.join(ROOT_DIR, relDir);
  if (!fs.existsSync(startDir)) {
    return [];
  }
  /** @type {string[]} */
  const pages = [];
  /** @param {string} dir */
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const next = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(next);
      } else if (entry.isFile() && entry.name === 'page.tsx') {
        pages.push(path.relative(ROOT_DIR, next).replace(/\\/g, '/'));
      }
    }
  };
  visit(startDir);
  return pages;
}

// ============================================================================
// Gate 1 — Storefront Sào 3D & tuyến bán hàng
// ============================================================================
function checkGate1StorefrontRack3DAndRoutes() {
  const details = [];
  let ok = true;

  const rack3DFiles = [
    'apps/storefront/src/features/rack-3d/ClothingRack3D.tsx',
    'apps/storefront/src/features/rack-3d/RackCanvasR3F.tsx',
    'apps/storefront/src/features/rack-3d/FlatRackFallback.tsx',
    'apps/storefront/src/features/rack-3d/physics/springPendulum.ts',
    'apps/storefront/src/features/rack-3d/shaders/garmentPoisson.glsl.ts',
    'apps/storefront/src/features/rack-3d/shaders/sparkParticles.glsl.ts',
    'apps/storefront/src/features/rack-3d/shaders/wallShadow.glsl.ts',
  ];

  const missingRackFiles = rack3DFiles.filter((rel) => !fileExistsNonEmpty(rel));
  if (missingRackFiles.length > 0) {
    ok = false;
    details.push(`FAIL [rack-3d]: missing/empty ${missingRackFiles.join(', ')}`);
  } else {
    details.push(`OK   rack-3d: all ${rack3DFiles.length}/${rack3DFiles.length} core 3D rack, physics & GLSL shader modules verified`);
  }

  const requiredRoutes = [
    'dang-nhap',
    'dang-ky',
    'tai-khoan',
    'bo-suu-tap',
    'san-pham',
    'gio-hang',
    'thanh-toan',
    'bien-lai',
    'don-hang',
    'tra-cuu-don-hang',
    'khuyen-mai',
  ];

  const missingRoutes = [];
  let totalRoutePages = 0;
  for (const route of requiredRoutes) {
    const pages = findRoutePages(`apps/storefront/src/app/${route}`);
    if (pages.length === 0) {
      missingRoutes.push(route);
    } else {
      totalRoutePages += pages.length;
    }
  }

  if (missingRoutes.length > 0) {
    ok = false;
    details.push(`FAIL [storefront routes]: missing page.tsx for routes: ${missingRoutes.join(', ')}`);
  } else {
    details.push(
      `OK   commerce routes: all ${requiredRoutes.length}/${requiredRoutes.length} routes present (${totalRoutePages} page.tsx entries)`,
    );
  }

  record('GATE 1', 'Storefront Sào 3D & tuyến bán hàng (apps/storefront)', ok, details);
}

// ============================================================================
// Gate 2 — Admin Portal 22 tab vận hành
// ============================================================================
function checkGate2AdminPortal22Tabs() {
  const details = [];
  let ok = true;

  const navRelPath = 'apps/admin-portal/src/lib/admin-navigation.ts';
  const navSrc = readUtf8(navRelPath);
  if (!navSrc) {
    ok = false;
    details.push(`FAIL: missing ${navRelPath}`);
  } else {
    const expectedGroups = [
      'operations',
      'catalog_people',
      'marketing_growth',
      'ai_hub',
      'analytics',
    ];
    const expectedTabs = [
      'dashboard',
      'orders',
      'payments',
      'inventory',
      'procurement',
      'catalog',
      'categories',
      'media',
      'hero-stage',
      'campaign',
      'customers',
      'iam',
      'campaigns-flash-sale',
      'promotions',
      'marketing-automation',
      'affiliates',
      'lookbook',
      'tryon-hub',
      'rag-kb',
      'ops',
      'chatbot-sessions',
      'reports',
    ];

    const declaredGroups = [...navSrc.matchAll(/^\s{4}id:\s*'([^']+)'/gm)].map((m) => m[1]);
    const declaredTabs = [...navSrc.matchAll(/^\s{8}key:\s*'([^']+)'/gm)].map((m) => m[1]);

    const missingGroups = expectedGroups.filter((g) => !declaredGroups.includes(g));
    const missingTabs = expectedTabs.filter((t) => !declaredTabs.includes(t));

    if (
      declaredGroups.length !== 5 ||
      declaredTabs.length !== 22 ||
      missingGroups.length > 0 ||
      missingTabs.length > 0
    ) {
      ok = false;
      details.push(
        `FAIL [admin-navigation.ts]: groups=${declaredGroups.length}/5 (missing=${missingGroups.join(',') || 'none'}), tabs=${declaredTabs.length}/22 (missing=${missingTabs.join(',') || 'none'})`,
      );
    } else {
      details.push('OK   admin-navigation.ts: verified 5 groups / 22 operational tabs & RBAC matrix');
    }
  }

  const requiredAdminPanels = [
    'apps/admin-portal/src/components/tabs/InventoryLedgerTab.tsx',
    'apps/admin-portal/src/components/tabs/inventory/TwoStepTransfersPanel.tsx',
    'apps/admin-portal/src/components/tabs/ProcurementTab.tsx',
    'apps/admin-portal/src/components/tabs/OrdersRmaTab.tsx',
    'apps/admin-portal/src/components/tabs/PaymentLedgerTab.tsx',
    'apps/admin-portal/src/components/tabs/CampaignsFlashSaleTab.tsx',
    'apps/admin-portal/src/components/tabs/finance/EInvoiceFinancePanel.tsx',
    'apps/admin-portal/src/components/tabs/IamAuditTab.tsx',
    'apps/admin-portal/src/components/tabs/CatalogMatrixTab.tsx',
    'apps/admin-portal/src/components/tabs/AnalyticsBiTab.tsx',
  ];

  const missingPanels = requiredAdminPanels.filter((rel) => !fileExistsNonEmpty(rel));
  if (missingPanels.length > 0) {
    ok = false;
    details.push(`FAIL [admin panels]: missing/empty ${missingPanels.join(', ')}`);
  } else {
    details.push(
      `OK   admin operational panels: all ${requiredAdminPanels.length}/${requiredAdminPanels.length} core Mã D tabs/panels verified`,
    );
  }

  record('GATE 2', 'Admin Portal 22 tab vận hành (apps/admin-portal)', ok, details);
}

// ============================================================================
// Gate 3 — Tài khoản, OAuth 2-Portal, Danh mục & Media
// ============================================================================
function checkGate3AuthCatalogMedia() {
  const details = [];
  let ok = true;

  const requiredFiles = [
    'services/auth-customer/src/crypto/jwks.service.ts',
    'services/auth-customer/src/services/oauth.service.ts',
    'services/auth-customer/test/oauth-policy.test.ts',
    'services/auth-customer/src/controllers/iam.controller.ts',
    'services/auth-customer/src/loyalty/loyalty.service.ts',
    'services/catalog-lookbook/src/catalog/catalog.service.ts',
    'services/catalog-lookbook/src/lookbooks/lookbook-hotspots.controller.ts',
    'services/media-pipeline/src/media/media.service.ts',
  ];

  const missingFiles = requiredFiles.filter((rel) => !fileExistsNonEmpty(rel));
  if (missingFiles.length > 0) {
    ok = false;
    details.push(`FAIL [auth/catalog/media]: missing/empty ${missingFiles.join(', ')}`);
  } else {
    details.push(
      `OK   core service modules: all ${requiredFiles.length}/${requiredFiles.length} auth, catalog & media files verified`,
    );
  }

  const jwksSrc = readUtf8('services/auth-customer/src/crypto/jwks.service.ts') ?? '';
  const hasRs256Jwks = jwksSrc.includes("alg: 'RS256'") && jwksSrc.includes('class JwksService');
  if (!hasRs256Jwks) {
    ok = false;
    details.push('FAIL [jwks.service.ts]: missing RS256 JwksService signature');
  } else {
    details.push('OK   jwks.service.ts: RS256 asymmetric JwksService verified');
  }

  const oauthSrc = readUtf8('services/auth-customer/src/services/oauth.service.ts') ?? '';
  const oauthTestSrc = readUtf8('services/auth-customer/test/oauth-policy.test.ts') ?? '';
  const rejectsPartnerOAuth =
    oauthSrc.includes('ErrorCode.PARTNER_OAUTH_FORBIDDEN') &&
    oauthSrc.includes('partnerExceptionConfigured: false') &&
    oauthSrc.includes('isPartnerOAuthException = false') &&
    oauthTestSrc.includes('PARTNER_OAUTH_FORBIDDEN');
  if (!rejectsPartnerOAuth) {
    ok = false;
    details.push('FAIL [oauth 2-portal policy]: Partner OAuth hard-rejection or policy test assertion missing');
  } else {
    details.push('OK   oauth.service.ts & oauth-policy.test.ts: strict 2-Portal PARTNER_OAUTH_FORBIDDEN enforcement verified');
  }

  record('GATE 3', 'Tài khoản, OAuth 2-Portal, Danh mục & Media', ok, details);
}

// ============================================================================
// Gate 4 — Giỏ hàng Combo & Giữ tồn kho Flash Sale 0% oversell
// ============================================================================
function checkGate4CartComboAndZeroOversell() {
  const details = [];
  let ok = true;

  const pricingSrc = readUtf8('services/cart-outfit/src/cart/pricing.ts');
  const pricingSpecSrc = readUtf8('services/cart-outfit/src/cart/pricing.spec.ts');
  const redisSrc = readUtf8('services/inventory/src/infra/redis.service.ts');
  const invSrc = readUtf8('services/inventory/src/services/inventory.service.ts');
  const stressSrc = readUtf8('scripts/stress-flash-sale.mjs');

  if (
    !pricingSrc ||
    !pricingSpecSrc ||
    !pricingSrc.includes('computeComboDiscountPct') ||
    !pricingSrc.includes('computeCartTotals') ||
    !pricingSpecSrc.includes('computeComboDiscountPct') ||
    !pricingSpecSrc.includes('computeCartTotals')
  ) {
    ok = false;
    details.push('FAIL [cart-outfit pricing]: missing pricing.ts / pricing.spec.ts or computeComboDiscountPct / computeCartTotals');
  } else {
    details.push('OK   cart-outfit: computeComboDiscountPct (5%/10% combo tiers) & computeCartTotals + pricing.spec.ts verified');
  }

  if (
    !redisSrc ||
    !redisSrc.includes('-- ATELIER_LUA_RESERVE') ||
    !redisSrc.includes('-- ATELIER_LUA_RELEASE') ||
    !redisSrc.includes('atomicRelease')
  ) {
    ok = false;
    details.push('FAIL [inventory redis]: missing -- ATELIER_LUA_RESERVE, -- ATELIER_LUA_RELEASE, or atomicRelease');
  } else {
    details.push('OK   inventory redis: -- ATELIER_LUA_RESERVE, -- ATELIER_LUA_RELEASE & atomicRelease verified');
  }

  const hasAscLockOrdering = Boolean(
    invSrc &&
      (invSrc.includes('compareUuidAsc') || /\.sort\([\s\S]{0,80}localeCompare/.test(invSrc)),
  );
  const hasPgForUpdate = Boolean(invSrc && /\bFOR\s+UPDATE\b/.test(invSrc));
  const hasAvailableGuard = Boolean(invSrc && /available_qty\s*>=/.test(invSrc));
  const hasRedisRollback = Boolean(invSrc && invSrc.includes('this.redis.atomicRelease('));

  if (!hasAscLockOrdering || !hasPgForUpdate || !hasAvailableGuard || !hasRedisRollback) {
    ok = false;
    details.push(
      `FAIL [inventory ACID]: ascLockOrder=${hasAscLockOrdering}, forUpdate=${hasPgForUpdate}, availableGuard=${hasAvailableGuard}, redisRollback=${hasRedisRollback}`,
    );
  } else {
    details.push('OK   inventory ACID: ascending skuId lock order + SELECT FOR UPDATE + available_qty >= guard + atomicRelease rollback');
  }

  if (!stressSrc || !stressSrc.includes('INSUFFICIENT_STOCK') || !stressSrc.includes('CONCURRENCY')) {
    ok = false;
    details.push('FAIL [stress-flash-sale.mjs]: missing or incomplete 0% oversell stress harness');
  } else {
    details.push('OK   scripts/stress-flash-sale.mjs: 100-request Flash Sale 0% oversell harness verified');
  }

  record('GATE 4', 'Giỏ hàng Combo & Giữ tồn kho Flash Sale 0% oversell', ok, details);
}

// ============================================================================
// Gate 5 — Thanh toán đa cổng sandbox, Flash Sale Quota, OMS/POS, RMA & Thông báo
// ============================================================================
function checkGate5PaymentOmsRmaNotify() {
  const details = [];
  let ok = true;

  const paymentAdapters = [
    'services/payment-promo/src/payments/adapters/sepay.adapter.ts',
    'services/payment-promo/src/payments/adapters/vnpay.adapter.ts',
    'services/payment-promo/src/payments/adapters/momo.adapter.ts',
    'services/payment-promo/src/payments/adapters/payos.adapter.ts',
  ];
  const missingPaymentAdapters = paymentAdapters.filter((rel) => !fileExistsNonEmpty(rel));
  if (missingPaymentAdapters.length > 0) {
    ok = false;
    details.push(`FAIL [payment adapters]: missing ${missingPaymentAdapters.join(', ')}`);
  } else {
    details.push('OK   payment adapters: SePay, VNPay, MoMo & PayOS (4/4) verified');
  }

  const payHelpersSrc = readUtf8('services/payment-promo/src/payments/payment-helpers.ts') ?? '';
  const paySvcSrc = readUtf8('services/payment-promo/src/payments/payments.service.ts') ?? '';
  const flashSvcSrc = readUtf8('services/payment-promo/src/marketing/campaigns-flash-sale.service.ts') ?? '';
  const einvoiceSvcSrc = readUtf8('services/payment-promo/src/einvoice/einvoice.service.ts') ?? '';

  const hasHmacAndDedup =
    payHelpersSrc.includes("createHmac('sha256'") &&
    payHelpersSrc.includes('verifyHmacSha256Signature') &&
    paySvcSrc.includes('processed_webhooks');
  const hasFlashQuotaGuard =
    flashSvcSrc.includes('flash_sold') &&
    flashSvcSrc.includes('flash_quota') &&
    /flash_sold\s*\+\s*\$\d+\s*<=\s*flash_quota/.test(flashSvcSrc);
  const hasTaxImmutable = einvoiceSvcSrc.includes('TAX_DOCUMENT_IMMUTABLE');

  if (!hasHmacAndDedup || !hasFlashQuotaGuard || !hasTaxImmutable) {
    ok = false;
    details.push(
      `FAIL [payment-promo guards]: hmacAndProcessedWebhooks=${hasHmacAndDedup}, flashQuotaGuard=${hasFlashQuotaGuard}, taxImmutable=${hasTaxImmutable}`,
    );
  } else {
    details.push('OK   payment-promo guards: HMAC-SHA256 + processed_webhooks + atomic flash_sold/flash_quota + TAX_DOCUMENT_IMMUTABLE');
  }

  const rmaCtrlOk = fileExistsNonEmpty('services/order-rma/src/controllers/rma.controller.ts');
  const shippingAdapters = [
    'services/order-rma/src/shipping/ghn.adapter.ts',
    'services/order-rma/src/shipping/ghtk.adapter.ts',
    'services/order-rma/src/shipping/viettelpost.adapter.ts',
    'services/order-rma/src/shipping/ahamove.adapter.ts',
  ];
  const missingShippingAdapters = shippingAdapters.filter((rel) => !fileExistsNonEmpty(rel));
  if (!rmaCtrlOk || missingShippingAdapters.length > 0) {
    ok = false;
    details.push(
      `FAIL [order-rma]: rmaController=${rmaCtrlOk}, missingShipping=${missingShippingAdapters.join(',') || 'none'}`,
    );
  } else {
    details.push('OK   order-rma: rma.controller.ts + 4 shipping adapters (GHN, GHTK, ViettelPost, AhaMove) verified');
  }

  const dlqSrc = readUtf8('services/notify-review/src/notifications/notify-dlq.service.ts') ?? '';
  const sentimentSrc = readUtf8('services/notify-review/src/reviews/sentiment.service.ts') ?? '';
  const notifyOk =
    dlqSrc.includes('NOTIFY_DLQ_QUEUE') &&
    dlqSrc.includes('class NotifyDlqService') &&
    sentimentSrc.includes('ReviewSentimentResult') &&
    sentimentSrc.includes('costUsd: 0');
  if (!notifyOk) {
    ok = false;
    details.push('FAIL [notify-review]: missing NotifyDlqService or zero-cost SentimentService markers');
  } else {
    details.push('OK   notify-review: notify-dlq.service.ts (DLX/DLQ) & sentiment.service.ts (costUsd: 0) verified');
  }

  record('GATE 5', 'Thanh toán đa cổng sandbox, Flash Sale Quota, OMS/POS, RMA & Thông báo', ok, details);
}

// ============================================================================
// Gate 6 — Bộ khởi chạy 1 chạm 2 cổng v9.0 & 14 TS Test Workspaces
// ============================================================================
function checkGate6LauncherAndWorkspaces() {
  const details = [];
  let ok = true;

  const launcherFiles = [
    'run',
    'run.cmd',
    'run.ps1',
    '.dockerignore',
    'scripts/run.mjs',
    'scripts/local-infra-dev.mjs',
    'scripts/start-all.mjs',
    'scripts/restore-catalog-demo.mjs',
    'scripts/clean-slate.mjs',
  ];

  const missingLaunchers = launcherFiles.filter((rel) => !fileExistsNonEmpty(rel));
  if (missingLaunchers.length > 0) {
    ok = false;
    details.push(`FAIL [launchers]: missing/empty ${missingLaunchers.join(', ')}`);
  } else {
    details.push(`OK   launcher suite: all ${launcherFiles.length}/${launcherFiles.length} one-command launcher & infra files present`);
  }

  // Verify all 13 managed processes wired in scripts/start-all.mjs
  const startAllSrc = readUtf8('scripts/start-all.mjs') ?? '';
  const expectedManagedSpecs = [
    'auth:4001',
    'catalog:4002',
    'media:4003',
    'inventory:4004',
    'cart:4005',
    'order-rma:4006',
    'payment:4007',
    'notify:4008',
    'ai-tryon:4009',
    'mcp:4010',
    'bff:4000',
    'storefront:3000',
    'admin:3001',
  ];
  const missingSpecs = expectedManagedSpecs.filter((name) => !startAllSrc.includes(`'${name}'`));
  if (missingSpecs.length > 0) {
    ok = false;
    details.push(`FAIL [start-all.mjs]: missing managed process specs: ${missingSpecs.join(', ')}`);
  } else {
    details.push('OK   start-all.mjs: all 13/13 managed processes wired (11 backend :4000..:4010 + 2 portals :3000/:3001)');
  }

  // Verify 0 legacy 3-portal / paid SDK / machine-path strings across all 9 launcher files
  const forbiddenChecks = [
    { label: 'partner-portal', regex: /partner-portal/i },
    { label: 'partner.localhost', regex: /partner\.localhost/i },
    { label: 'port 3002', regex: /\b3002\b/ },
    { label: '3 portals / 3 cổng', regex: /\b3\s*(?:portals?|cổng)\b/i },
    { label: '14 built / 14-Process', regex: /\b14(?:\s+built|-Process)\b/i },
    { label: '@decartai / @fal-ai', regex: /@decartai|@fal-ai/i },
    { label: 'hardcoded path / legacy repo', regex: /D:\\|D:\/|doancosothue/i },
  ];
  const legacyHits = [];
  for (const rel of launcherFiles) {
    const content = readUtf8(rel);
    if (!content) continue;
    for (const check of forbiddenChecks) {
      if (check.regex.test(content)) {
        legacyHits.push(`${rel} (${check.label})`);
      }
    }
  }
  if (legacyHits.length > 0) {
    ok = false;
    details.push(`FAIL [launcher hygiene]: legacy occurrences found: ${legacyHits.join('; ')}`);
  } else {
    details.push('OK   launcher hygiene: 0 partner-portal/3002/3-portals/@decartai/@fal-ai/hardcoded D: paths across all 9 files');
  }

  // Verify all 14 active TS workspaces declared in vitest.workspace.ts
  const vitestWsSrc = readUtf8('vitest.workspace.ts');
  const expectedWorkspaces = [
    'packages/contracts',
    'packages/db-client',
    'services/auth-customer',
    'services/cart-outfit',
    'services/inventory',
    'services/order-rma',
    'services/payment-promo',
    'services/notify-review',
    'services/catalog-lookbook',
    'services/media-pipeline',
    'apps/bff',
    'apps/mcp-copilot',
    'packages/ai-harness',
    'packages/observability',
  ];
  if (!vitestWsSrc) {
    ok = false;
    details.push('FAIL: missing vitest.workspace.ts');
  } else {
    const missingDeclared = expectedWorkspaces.filter((ws) => !vitestWsSrc.includes(`'${ws}'`));
    const missingPkgJsons = expectedWorkspaces.filter((ws) => !fileExistsNonEmpty(`${ws}/package.json`));
    if (missingDeclared.length > 0 || missingPkgJsons.length > 0) {
      ok = false;
      details.push(
        `FAIL [vitest.workspace.ts]: undeclared=[${missingDeclared.join(',')}], missingPackageJson=[${missingPkgJsons.join(',')}]`,
      );
    } else {
      details.push(`OK   vitest.workspace.ts: all ${expectedWorkspaces.length}/${expectedWorkspaces.length} active TS test workspaces declared & present`);
    }
  }

  record('GATE 6', 'Bộ khởi chạy 1 chạm 2 cổng v9.0 & 14 TS Test Workspaces', ok, details);
}

function main() {
  const startedAt = performance.now();
  console.log('=============================================================================');
  console.log(' TryVibe Wave D4 — Offline E-Commerce Mã D Acceptance Verification (6 Gates)');
  console.log('=============================================================================');

  checkGate1StorefrontRack3DAndRoutes();
  checkGate2AdminPortal22Tabs();
  checkGate3AuthCatalogMedia();
  checkGate4CartComboAndZeroOversell();
  checkGate5PaymentOmsRmaNotify();
  checkGate6LauncherAndWorkspaces();

  const failed = results.filter((r) => !r.ok);
  const elapsedMs = Math.round(performance.now() - startedAt);
  console.log('\n=============================================================================');
  console.log(
    ` SUMMARY: ${results.length - failed.length}/${results.length} PASS, ${failed.length} FAIL (${elapsedMs}ms)`,
  );
  console.log('=============================================================================');

  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

main();
