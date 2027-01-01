/* global __ENV, __VU, __ITER */
/**
 * TryVibe Fashion Atelier v9.0 — Flash Sale Anti-Oversell k6 Load Test (Mã F)
 *
 * Simulates 500–1,000 concurrent virtual users (VUs) competing simultaneously for a scarce
 * Flash Sale allocation (default `FLASH_STOCK=10`) through BFF Gateway (`:4000`) ->
 * `order-rma` (`:4006`) -> `inventory` (`:4004`, Redis Lua gate + PostgreSQL 16 `FOR UPDATE` + `CHECK >= 0`).
 *
 * DoD thresholds:
 *   1. `atelier_flash_orders_created`: `count <= FLASH_STOCK`  (0% oversell, 0 negative stock)
 *   2. `atelier_flash_server_5xx_rate`: `rate < 0.001`         (< 0.1% HTTP 5xx / transport errors)
 *   3. `atelier_flash_checkout_latency_ms`: `p(95) < 500`      (p95 checkout latency < 500ms)
 */

import http from 'k6/http';
import { check, fail } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

// =============================================================================
// Environment Configuration
// =============================================================================

function parsePositiveInt(rawValue, fallback, minValue, maxValue) {
  const parsed = Number.parseInt(String(rawValue ?? '').trim(), 10);
  if (!Number.isInteger(parsed) || parsed < minValue) {
    return fallback;
  }
  if (typeof maxValue === 'number' && parsed > maxValue) {
    return maxValue;
  }
  return parsed;
}

function parseBool(rawValue) {
  const normalized = String(rawValue ?? '').trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

function normalizePaymentMethod(rawValue) {
  const upper = String(rawValue || 'COD').trim().toUpperCase();
  if (upper === 'SEPAY_QR' || upper === 'SEPAY') {
    return 'VIETQR';
  }
  return upper || 'COD';
}

const BFF_URL = String(__ENV.BFF_URL || 'http://127.0.0.1:4000').replace(/\/+$/, '');
const DRY_RUN_PREFLIGHT = parseBool(__ENV.DRY_RUN_PREFLIGHT);
const VUS = parsePositiveInt(
  __ENV.VUS,
  DRY_RUN_PREFLIGHT ? 5 : 500,
  1,
  1000,
);
const FLASH_STOCK = parsePositiveInt(__ENV.FLASH_STOCK, 10, 1, 100000);
const SKU_ID = String(__ENV.SKU_ID || '').trim();
const WAREHOUSE_CODE = String(__ENV.WAREHOUSE_CODE || 'HCM_01').trim();
const RAW_PAYMENT_METHOD = String(__ENV.PAYMENT_METHOD || 'COD').trim().toUpperCase();
const PAYMENT_METHOD = normalizePaymentMethod(RAW_PAYMENT_METHOD);
const SHIPPING_METHOD = String(__ENV.SHIPPING_METHOD || 'GHN').trim().toUpperCase();
const ITERATIONS_PER_VU = parsePositiveInt(__ENV.ITERATIONS_PER_VU, 1, 1, 10);
const MAX_DURATION = String(__ENV.MAX_DURATION || '2m').trim();
const REQUEST_TIMEOUT = String(__ENV.REQUEST_TIMEOUT || '20s').trim();
const SUMMARY_JSON_PATH = String(__ENV.SUMMARY_JSON_PATH || '').trim();
const RUN_ID = String(__ENV.RUN_ID || `fs-${Date.now()}`).trim();

const AUTH_TOKEN_POOL = (() => {
  const multi = String(__ENV.AUTH_TOKENS || '')
    .split(',')
    .map((token) => token.trim())
    .filter(Boolean);
  if (multi.length > 0) {
    return multi;
  }
  const single = String(__ENV.AUTH_TOKEN || '').trim();
  return single ? [single] : [];
})();

// =============================================================================
// Custom k6 Metrics
// =============================================================================

export const ordersCreated = new Counter('atelier_flash_orders_created');
export const stockRejected409 = new Counter('atelier_flash_stock_rejected_409');
export const server5xxRate = new Rate('atelier_flash_server_5xx_rate');
export const checkoutLatencyMs = new Trend('atelier_flash_checkout_latency_ms', true);
export const unexpectedClient4xx = new Counter('atelier_flash_unexpected_4xx');

// =============================================================================
// k6 Scenario & Strict DoD Thresholds
// =============================================================================

export const options = {
  scenarios: {
    flash_sale_burst: {
      executor: 'per-vu-iterations',
      vus: VUS,
      iterations: ITERATIONS_PER_VU,
      maxDuration: MAX_DURATION,
      gracefulStop: '15s',
    },
  },
  thresholds: {
    atelier_flash_orders_created: [`count<=${FLASH_STOCK}`],
    atelier_flash_server_5xx_rate: ['rate<0.001'],
    atelier_flash_checkout_latency_ms: ['p(95)<500'],
  },
  summaryTrendStats: ['min', 'avg', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

// =============================================================================
// Preflight Setup
// =============================================================================

export function setup() {
  const healthUrl = `${BFF_URL}/health`;
  const healthRes = http.get(healthUrl, {
    timeout: '5s',
    tags: { name: 'bff_health_preflight' },
  });

  if (healthRes.status !== 200) {
    fail(
      `BFF health preflight failed at ${healthUrl} (status=${healthRes.status}). Start the Docker stack first with ".\\run.ps1 --docker".`,
    );
  }

  if (!DRY_RUN_PREFLIGHT) {
    if (!SKU_ID) {
      fail(
        'Missing required -e SKU_ID=<sku_uuid> for live Flash Sale load test (or pass -e DRY_RUN_PREFLIGHT=true to run connectivity preflight only).',
      );
    }
    if (AUTH_TOKEN_POOL.length === 0) {
      fail(
        'Missing required -e AUTH_TOKEN=<jwt> or -e AUTH_TOKENS=<jwt1,jwt2,...> for authenticated Storefront checkout (POST /bff/v1/storefront/orders requires CustomerAuthGuard).',
      );
    }
  }

  return {
    runId: RUN_ID,
    startedAtIso: new Date().toISOString(),
    bffUrl: BFF_URL,
    vus: VUS,
    iterationsPerVu: ITERATIONS_PER_VU,
    flashStock: FLASH_STOCK,
    skuId: SKU_ID || 'DRY_RUN_PREFLIGHT',
    warehouseCode: WAREHOUSE_CODE,
    paymentMethodRequested: RAW_PAYMENT_METHOD,
    paymentMethodPayload: PAYMENT_METHOD,
    shippingMethod: SHIPPING_METHOD,
    authTokenCount: AUTH_TOKEN_POOL.length,
    dryRunPreflight: DRY_RUN_PREFLIGHT,
  };
}

// =============================================================================
// Helpers
// =============================================================================

function safeParseJson(body) {
  if (typeof body !== 'string' || !body.trim()) {
    return null;
  }
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

function isOrderCreatedPayload(parsed) {
  if (!parsed || typeof parsed !== 'object') {
    return true;
  }
  const data = parsed.data && typeof parsed.data === 'object' ? parsed.data : parsed;
  const order = data.order && typeof data.order === 'object' ? data.order : data;
  const status = String(order.status || '').toUpperCase();
  if (status === 'FAILED_OUT_OF_STOCK' || status === 'CANCELLED') {
    return false;
  }
  if (data.idempotentReplay === true) {
    return false;
  }
  return true;
}

function isStockExhaustionRejection(status, parsed, rawBody) {
  if (status === 409) {
    return true;
  }
  if (status !== 400) {
    return false;
  }
  const code = String(parsed?.error?.code || parsed?.code || '').toUpperCase();
  const message = String(parsed?.error?.message || parsed?.message || rawBody || '').toLowerCase();
  return (
    code.includes('STOCK') ||
    code.includes('INVENTORY') ||
    code.includes('FLASH') ||
    code.includes('QUOTA') ||
    code.includes('SOLD_OUT') ||
    code.includes('OVERSOLD') ||
    message.includes('hết hàng') ||
    message.includes('không đủ tồn') ||
    message.includes('insufficient') ||
    message.includes('out of stock') ||
    message.includes('flash sale') ||
    message.includes('sold out')
  );
}

function buildCheckoutPayload(vu, iter) {
  const isHanoi = WAREHOUSE_CODE.toUpperCase().startsWith('HN');
  const suffix = String(10000000 + ((vu * 7919 + iter * 97) % 89999999));

  return {
    shippingAddress: {
      recipientName: `Flash Sale VU ${vu}`,
      phone: `09${suffix}`,
      provinceName: isHanoi ? 'Thành phố Hà Nội' : 'Thành phố Hồ Chí Minh',
      districtName: isHanoi ? 'Quận Hoàn Kiếm' : 'Quận 1',
      wardName: isHanoi ? 'Phường Tràng Tiền' : 'Phường Bến Nghé',
      streetLine: `${vu} Đường Đồng Khởi (k6 Flash Sale Load Test)`,
    },
    shippingMethod: SHIPPING_METHOD,
    paymentMethod: PAYMENT_METHOD,
    preferredWarehouseCode: WAREHOUSE_CODE,
    items: [
      {
        skuId: SKU_ID,
        qty: 1,
      },
    ],
  };
}

// =============================================================================
// Virtual User Execution
// =============================================================================

export default function flashSaleCheckoutAttempt(setupData) {
  if (DRY_RUN_PREFLIGHT) {
    const preflightRes = http.get(`${BFF_URL}/health`, {
      timeout: '5s',
      tags: { name: 'flash_sale_dry_run_health' },
    });

    const is5xx = preflightRes.status === 0 || preflightRes.status >= 500;
    server5xxRate.add(is5xx);
    checkoutLatencyMs.add(preflightRes.timings.duration);
    ordersCreated.add(0);
    stockRejected409.add(0);

    check(preflightRes, {
      'dry-run health HTTP 200': (r) => r.status === 200,
      'dry-run latency < 500ms': (r) => r.timings.duration < 500,
    });
    return;
  }

  const token = AUTH_TOKEN_POOL[(__VU - 1) % AUTH_TOKEN_POOL.length];
  const idempotencyKey = `k6-flash-${setupData.runId}-vu${__VU}-iter${__ITER}-${Date.now()}`;
  const correlationId = `corr-k6-${setupData.runId}-${__VU}-${__ITER}`;
  const payload = JSON.stringify(buildCheckoutPayload(__VU, __ITER));

  const res = http.post(`${BFF_URL}/bff/v1/storefront/orders`, payload, {
    timeout: REQUEST_TIMEOUT,
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
      'Idempotency-Key': idempotencyKey,
      'X-Correlation-Id': correlationId,
      'X-Preferred-Warehouse': WAREHOUSE_CODE,
    },
    tags: {
      name: 'storefront_flash_sale_checkout',
      payment_method: PAYMENT_METHOD,
      warehouse_code: WAREHOUSE_CODE,
    },
  });

  const isServer5xx = res.status === 0 || res.status >= 500;
  server5xxRate.add(isServer5xx);
  checkoutLatencyMs.add(res.timings.duration);

  const parsed = safeParseJson(res.body);
  const created = (res.status === 201 || res.status === 200) && isOrderCreatedPayload(parsed);
  const cleanStockExhausted =
    !created && isStockExhaustionRejection(res.status, parsed, res.body);

  if (created) {
    ordersCreated.add(1);
    stockRejected409.add(0);
  } else if (cleanStockExhausted) {
    ordersCreated.add(0);
    stockRejected409.add(1);
  } else {
    ordersCreated.add(0);
    stockRejected409.add(0);
    if (!isServer5xx) {
      unexpectedClient4xx.add(1);
    }
  }

  check(res, {
    'no server 5xx / transport error': (r) => r.status > 0 && r.status < 500,
    'expected flash-sale outcome (201 created or 409/400 oversell blocked)': () =>
      created || cleanStockExhausted,
  });
}

// =============================================================================
// Summary Report & 0% Oversell Verification
// =============================================================================

function getMetricValue(metrics, metricName, statName, fallback = 0) {
  const val = metrics?.[metricName]?.values?.[statName];
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback;
}

export function handleSummary(data) {
  const metrics = data?.metrics || {};
  const ordersCreatedCount = getMetricValue(metrics, 'atelier_flash_orders_created', 'count', 0);
  const stockRejectedCount = getMetricValue(metrics, 'atelier_flash_stock_rejected_409', 'count', 0);
  const unexpected4xxCount = getMetricValue(metrics, 'atelier_flash_unexpected_4xx', 'count', 0);
  const server5xxRateVal = getMetricValue(metrics, 'atelier_flash_server_5xx_rate', 'rate', 0);
  const totalRequests =
    getMetricValue(metrics, 'atelier_flash_server_5xx_rate', 'passes', 0) +
    getMetricValue(metrics, 'atelier_flash_server_5xx_rate', 'fails', 0);

  const latencyMin = getMetricValue(metrics, 'atelier_flash_checkout_latency_ms', 'min', 0);
  const latencyAvg = getMetricValue(metrics, 'atelier_flash_checkout_latency_ms', 'avg', 0);
  const latencyMed = getMetricValue(metrics, 'atelier_flash_checkout_latency_ms', 'med', 0);
  const latencyP95 = getMetricValue(metrics, 'atelier_flash_checkout_latency_ms', 'p(95)', 0);
  const latencyP99 = getMetricValue(metrics, 'atelier_flash_checkout_latency_ms', 'p(99)', 0);
  const latencyMax = getMetricValue(metrics, 'atelier_flash_checkout_latency_ms', 'max', 0);

  const oversellQty = Math.max(0, ordersCreatedCount - FLASH_STOCK);
  const oversellPct = FLASH_STOCK > 0 ? Number(((oversellQty / FLASH_STOCK) * 100).toFixed(4)) : 0;

  const dod = {
    zeroOversell: {
      threshold: `count <= ${FLASH_STOCK}`,
      actual: ordersCreatedCount,
      oversellQty,
      oversellPct,
      passed: ordersCreatedCount <= FLASH_STOCK,
    },
    server5xxRate: {
      threshold: 'rate < 0.001 (0.1%)',
      actual: Number(server5xxRateVal.toFixed(6)),
      actualPct: Number((server5xxRateVal * 100).toFixed(4)),
      passed: server5xxRateVal < 0.001,
    },
    p95CheckoutLatencyMs: {
      threshold: 'p(95) < 500ms',
      actualMs: Number(latencyP95.toFixed(2)),
      passed: latencyP95 < 500,
    },
  };

  const overallPassed =
    dod.zeroOversell.passed && dod.server5xxRate.passed && dod.p95CheckoutLatencyMs.passed;

  const jsonReport = {
    suite: 'TryVibe v9.0 Flash Sale Anti-Oversell k6 Load Test',
    runId: RUN_ID,
    generatedAt: new Date().toISOString(),
    config: {
      bffUrl: BFF_URL,
      vus: VUS,
      iterationsPerVu: ITERATIONS_PER_VU,
      flashStock: FLASH_STOCK,
      skuId: SKU_ID || 'DRY_RUN_PREFLIGHT',
      warehouseCode: WAREHOUSE_CODE,
      paymentMethodRequested: RAW_PAYMENT_METHOD,
      paymentMethodPayload: PAYMENT_METHOD,
      shippingMethod: SHIPPING_METHOD,
      authTokenCount: AUTH_TOKEN_POOL.length,
      dryRunPreflight: DRY_RUN_PREFLIGHT,
    },
    totals: {
      attempts: totalRequests,
      ordersCreated: ordersCreatedCount,
      stockRejected409Or400: stockRejectedCount,
      unexpected4xx: unexpected4xxCount,
    },
    latencyMs: {
      min: Number(latencyMin.toFixed(2)),
      avg: Number(latencyAvg.toFixed(2)),
      p50: Number(latencyMed.toFixed(2)),
      p95: Number(latencyP95.toFixed(2)),
      p99: Number(latencyP99.toFixed(2)),
      max: Number(latencyMax.toFixed(2)),
    },
    dod,
    overallVerdict: overallPassed ? 'PASS' : 'FAIL',
  };

  const statusTag = (ok) => (ok ? 'PASS' : 'FAIL');
  const lines = [
    '',
    '================================================================================',
    '  TRYVIBE v9.0 — FLASH SALE ANTI-OVERSELL k6 SUMMARY',
    '================================================================================',
    `  Run ID         : ${RUN_ID}`,
    `  Target BFF     : ${BFF_URL}/bff/v1/storefront/orders`,
    `  Mode           : ${DRY_RUN_PREFLIGHT ? 'DRY_RUN_PREFLIGHT (health-only)' : 'LIVE FLASH SALE CHECKOUT'}`,
    `  Load Profile   : ${VUS} VUs x ${ITERATIONS_PER_VU} iter | Stock: ${FLASH_STOCK} | Warehouse: ${WAREHOUSE_CODE} | Payment: ${RAW_PAYMENT_METHOD} (${PAYMENT_METHOD})`,
    '--------------------------------------------------------------------------------',
    `  Attempts       : ${totalRequests}`,
    `  Orders Created : ${ordersCreatedCount} / ${FLASH_STOCK} (Oversell: ${oversellQty} units / ${oversellPct}%)`,
    `  409/400 Blocked: ${stockRejectedCount}`,
    `  Other 4xx      : ${unexpected4xxCount}`,
    `  5xx Error Rate : ${(server5xxRateVal * 100).toFixed(4)}%`,
    `  Latency (ms)   : min=${latencyMin.toFixed(1)} | avg=${latencyAvg.toFixed(1)} | p50=${latencyMed.toFixed(1)} | p95=${latencyP95.toFixed(1)} | p99=${latencyP99.toFixed(1)} | max=${latencyMax.toFixed(1)}`,
    '--------------------------------------------------------------------------------',
    `  [DoD 1] Zero Oversell (${dod.zeroOversell.threshold})     : ${statusTag(dod.zeroOversell.passed)}`,
    `  [DoD 2] Server 5xx Rate (${dod.server5xxRate.threshold})  : ${statusTag(dod.server5xxRate.passed)}`,
    `  [DoD 3] Checkout Latency (${dod.p95CheckoutLatencyMs.threshold})      : ${statusTag(dod.p95CheckoutLatencyMs.passed)}`,
    '--------------------------------------------------------------------------------',
    `  OVERALL VERDICT: ${jsonReport.overallVerdict}`,
    '================================================================================',
    `  JSON_SUMMARY=${JSON.stringify(jsonReport)}`,
    '',
  ];

  const outputs = {
    stdout: lines.join('\n'),
  };

  if (SUMMARY_JSON_PATH) {
    outputs[SUMMARY_JSON_PATH] = JSON.stringify(jsonReport, null, 2);
  }

  return outputs;
}
