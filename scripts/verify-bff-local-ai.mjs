#!/usr/bin/env node
/**
 * TryVibe Wave 3 — Offline BFF (:4000) & Local AI 0đ Architecture Verification Gate
 *
 * Verifies all Pillar 3 (Kiến trúc BFF :4000 & Local AI 0đ) invariants 100% offline:
 *   (a) BFF :4000 Security & 2-Portal Boundary:
 *       0 partner routes in app.module.ts, 0 direct PostgreSQL DB imports in apps/bff/src,
 *       RS256 JWKS + Redis instant revocation, AdminPortalGuard 2FA, CsrfOriginGuard,
 *       rate-limit.middleware.ts, PrivacyConsentAndRoomAuthGuard, Socket.io Redis replay.
 *   (b) Nginx 2-Portal Gateway:
 *       infra/nginx/nginx.conf routes :3000, :3001, /bff/ & /socket.io/ -> :4000;
 *       0 legacy partner.localhost entries in nginx.conf & setup-certs.mjs.
 *   (c) Local AI 0đ Fail-Closed:
 *       services/ai-tryon/app/config.py defaults self_hosted & False,
 *       packages/ai-harness costUsd: 0 & aiProvider: 'ollama' + fail-closed VTONProviderClient,
 *       apps/mcp-copilot transactionalDbConnections === 0,
 *       apps/bff 0 paid cloud SDKs (@decartai/sdk, @fal-ai/client),
 *       .env.example empty cloud keys & 0 hardcoded machine-specific paths.
 *   (d) 15-Minute Auto-Purge & SHA-256 Cache:
 *       tryon_retention_seconds=900, tryon_purge_ttl_minutes=15, TryOnAutoPurgeTask,
 *       StrictAutoPurge15Min, compute_v2_cache_key SHA-256 + ATELIER_LUA_QUOTA.
 *   (e) Observability:
 *       packages/observability/src/{logger,correlation,otel,metrics,health}.ts
 *       with PII/secret redaction & W3C traceparent propagation.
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

function walkFiles(relDir, ext) {
  const startDir = path.join(ROOT_DIR, relDir);
  if (!fs.existsSync(startDir)) {
    return [];
  }
  /** @type {string[]} */
  const collected = [];
  /** @param {string} currentDir */
  const visit = (currentDir) => {
    for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.next') {
        continue;
      }
      const nextPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        visit(nextPath);
      } else if (entry.isFile() && entry.name.endsWith(ext)) {
        collected.push(nextPath);
      }
    }
  };
  visit(startDir);
  return collected;
}

function parseEnvFile(raw) {
  /** @type {Map<string, string>} */
  const envMap = new Map();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) {
      continue;
    }
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    envMap.set(key, val);
  }
  return envMap;
}

function checkGateABffSecurityAnd2Portal() {
  const details = [];
  let ok = true;

  const appModule = readUtf8('apps/bff/src/app.module.ts');
  const jwtVerifier = readUtf8('apps/bff/src/security/jwt-verifier.service.ts');
  const guards = readUtf8('apps/bff/src/security/guards.ts');
  const rateLimit = readUtf8('apps/bff/src/security/rate-limit.middleware.ts');
  const realtimeGateway = readUtf8('apps/bff/src/realtime/realtime.gateway.ts');

  const requiredFiles = [
    ['apps/bff/src/app.module.ts', appModule],
    ['apps/bff/src/security/jwt-verifier.service.ts', jwtVerifier],
    ['apps/bff/src/security/guards.ts', guards],
    ['apps/bff/src/security/rate-limit.middleware.ts', rateLimit],
    ['apps/bff/src/realtime/realtime.gateway.ts', realtimeGateway],
  ];
  for (const [relPath, content] of requiredFiles) {
    if (!content) {
      ok = false;
      details.push(`FAIL: missing ${relPath}`);
    }
  }

  // 1. 0 partner routes in app.module.ts
  if (appModule) {
    const hasPartnerRoute = /partner/i.test(appModule);
    if (hasPartnerRoute) {
      ok = false;
      details.push('FAIL: legacy partner route/controller reference detected in apps/bff/src/app.module.ts');
    } else {
      details.push('OK   2-Portal boundary: 0 partner routes/controllers in apps/bff/src/app.module.ts');
    }
  }

  // 2. 0 direct PostgreSQL DB imports in apps/bff/src
  const bffTsFiles = walkFiles('apps/bff/src', '.ts');
  const forbiddenPgImportPattern =
    /(?:import\s+[^;]*from\s+['"](?:pg|pg-pool|postgres|@prisma\/client|drizzle-orm|typeorm|sequelize)['"]|require\(\s*['"](?:pg|pg-pool|postgres|@prisma\/client|drizzle-orm|typeorm|sequelize)['"]\s*\)|\bcreatePgPool\b|\bnew\s+Pool\s*\()/;
  /** @type {string[]} */
  const pgViolations = [];
  for (const absFile of bffTsFiles) {
    const src = fs.readFileSync(absFile, 'utf8');
    if (forbiddenPgImportPattern.test(src)) {
      pgViolations.push(path.relative(ROOT_DIR, absFile));
    }
  }
  if (pgViolations.length > 0) {
    ok = false;
    details.push(`FAIL: direct PostgreSQL DB import/pool detected in apps/bff/src: ${pgViolations.join(', ')}`);
  } else {
    details.push(`OK   DB isolation: 0 direct PostgreSQL imports across ${bffTsFiles.length} BFF TypeScript files`);
  }

  // 3. RS256 JWKS + Redis instant revocation
  if (jwtVerifier) {
    const hasRs256 =
      jwtVerifier.includes("header.alg !== 'RS256'") &&
      jwtVerifier.includes('.well-known/jwks.json') &&
      jwtVerifier.includes('user:locked:') &&
      jwtVerifier.includes('user:perm_ver:') &&
      jwtVerifier.includes('revoked_jti:');
    if (!hasRs256) {
      ok = false;
      details.push('FAIL: jwt-verifier.service.ts missing RS256 JWKS or Redis revocation checks');
    } else {
      details.push('OK   JWT verifier: RS256 JWKS + Redis instant revocation (user:locked/perm_ver/revoked_jti)');
    }
  }

  // 4. Guards (AdminPortalGuard 2FA, CsrfOriginGuard, PrivacyConsentAndRoomAuthGuard)
  if (guards) {
    const checks = [
      ['AdminPortalGuard + 2FA', guards.includes('class AdminPortalGuard') && guards.includes('isMfaRequiredForRoles') && guards.includes('mfaVerified')],
      ['CsrfOriginGuard', guards.includes('class CsrfOriginGuard') && guards.includes('atelier_csrf_token')],
      ['PrivacyConsentAndRoomAuthGuard', guards.includes('class PrivacyConsentAndRoomAuthGuard') && guards.includes('PRIVACY_CONSENT_REQUIRED')],
      ['CustomerAuthGuard', guards.includes('class CustomerAuthGuard') && guards.includes('AUTH_REQUIRED_FOR_SERVICE')],
    ];
    const failedGuards = checks.filter(([, passed]) => !passed).map(([name]) => name);
    if (failedGuards.length > 0) {
      ok = false;
      details.push(`FAIL: apps/bff/src/security/guards.ts missing: ${failedGuards.join(', ')}`);
    } else {
      details.push('OK   Security guards: AdminPortalGuard (2FA), CsrfOriginGuard, PrivacyConsentAndRoomAuthGuard, CustomerAuthGuard');
    }
  }

  // 5. Rate-limit middleware
  if (rateLimit) {
    const hasRateLimit =
      rateLimit.includes('class TieredRateLimitMiddleware') &&
      rateLimit.includes('auth_login') &&
      rateLimit.includes('auth_2fa') &&
      rateLimit.includes('tryon_sessions') &&
      rateLimit.includes('checkout_orders');
    if (!hasRateLimit) {
      ok = false;
      details.push('FAIL: rate-limit.middleware.ts missing expected sliding-window buckets');
    } else {
      details.push('OK   Rate limiting: TieredRateLimitMiddleware (auth_login, auth_2fa, tryon_sessions, checkout_orders)');
    }
  }

  // 6. Socket.io Redis adapter + 60s replay buffer + 40s stream cap
  if (realtimeGateway) {
    const hasRealtime =
      realtimeGateway.includes('@socket.io/redis-adapter') &&
      realtimeGateway.includes('atelier:ws:replay:tryon:') &&
      realtimeGateway.includes('atelier:ws:replay:order:') &&
      realtimeGateway.includes('atelier:ws:replay:chat:') &&
      realtimeGateway.includes('TRYON_STREAM_MAX_SECONDS');
    if (!hasRealtime) {
      ok = false;
      details.push('FAIL: realtime.gateway.ts missing Redis adapter, replay buffer keys, or 40s stream cap');
    } else {
      details.push('OK   Realtime hub: @socket.io/redis-adapter + 60s Redis replay (tryon/order/chat) + 40s stream cap');
    }
  }

  record('GATE A', 'BFF :4000 Security & 2-Portal Boundary', ok, details);
}

function checkGateBNginx2PortalGateway() {
  const details = [];
  let ok = true;

  const nginxConf = readUtf8('infra/nginx/nginx.conf');
  const setupCerts = readUtf8('infra/nginx/setup-certs.mjs');

  if (!nginxConf) {
    ok = false;
    details.push('FAIL: missing infra/nginx/nginx.conf');
  } else {
    const hasStorefront3000 = /proxy_pass\s+http:\/\/host\.docker\.internal:3000\s*;/.test(nginxConf);
    const hasAdmin3001 = /proxy_pass\s+http:\/\/host\.docker\.internal:3001\s*;/.test(nginxConf);
    const hasBffRoute4000 = /location\s+\/bff\/\s*\{[\s\S]*?proxy_pass\s+http:\/\/host\.docker\.internal:4000\s*;/.test(nginxConf);
    const hasSocketRoute4000 = /location\s+\/socket\.io\/\s*\{[\s\S]*?proxy_pass\s+http:\/\/host\.docker\.internal:4000\s*;/.test(nginxConf);
    const hasPartnerInNginx = /partner\.localhost|:3002\b/i.test(nginxConf);

    if (!hasStorefront3000 || !hasAdmin3001 || !hasBffRoute4000 || !hasSocketRoute4000) {
      ok = false;
      details.push(
        `FAIL [nginx.conf]: routing check failed (3000=${hasStorefront3000}, 3001=${hasAdmin3001}, /bff/->4000=${hasBffRoute4000}, /socket.io/->4000=${hasSocketRoute4000})`,
      );
    } else {
      details.push('OK   nginx.conf: routes :3000 (Storefront), :3001 (Admin), /bff/ & /socket.io/ -> :4000');
    }

    if (hasPartnerInNginx) {
      ok = false;
      details.push('FAIL [nginx.conf]: legacy partner.localhost or :3002 entry detected');
    } else {
      details.push('OK   nginx.conf: 0 legacy partner.localhost / :3002 entries');
    }
  }

  if (!setupCerts) {
    ok = false;
    details.push('FAIL: missing infra/nginx/setup-certs.mjs');
  } else {
    const hasExpectedSans =
      setupCerts.includes('"localhost"') &&
      setupCerts.includes('"admin.localhost"');
    const hasPartnerSan = /partner\.localhost/i.test(setupCerts);
    if (!hasExpectedSans || hasPartnerSan) {
      ok = false;
      details.push(`FAIL [setup-certs.mjs]: expectedSans=${hasExpectedSans}, partnerSanPresent=${hasPartnerSan}`);
    } else {
      details.push('OK   setup-certs.mjs: 2-Portal SANs (localhost, admin.localhost) & 0 partner.localhost');
    }
  }

  record('GATE B', 'Nginx 2-Portal TLS Gateway & Cert SAN Hygiene', ok, details);
}

function checkGateCLocalAiZeroCostFailClosed() {
  const details = [];
  let ok = true;

  // 1. services/ai-tryon/app/config.py fail-closed defaults
  const pyConfig = readUtf8('services/ai-tryon/app/config.py');
  if (!pyConfig) {
    ok = false;
    details.push('FAIL: missing services/ai-tryon/app/config.py');
  } else {
    const strategySelfHosted =
      /tryon_engine_strategy\s*:\s*str\s*=\s*Field\([\s\S]*?default\s*=\s*["']self_hosted["']/.test(pyConfig);
    const zerogpuFalse =
      /tryon_allow_zerogpu_fallback\s*:\s*bool\s*=\s*Field\([\s\S]*?default\s*=\s*False\b/.test(pyConfig);
    if (!strategySelfHosted || !zerogpuFalse) {
      ok = false;
      details.push(
        `FAIL [ai-tryon config.py]: fail-closed defaults failed (strategySelfHosted=${strategySelfHosted}, zerogpuFalse=${zerogpuFalse})`,
      );
    } else {
      details.push('OK   services/ai-tryon/app/config.py: tryon_engine_strategy="self_hosted", tryon_allow_zerogpu_fallback=False');
    }
  }

  // 2. packages/ai-harness Local AI 0đ invariants
  const ollamaClient = readUtf8('packages/ai-harness/src/layer1-models/ollama-client.ts');
  const threeTierRouter = readUtf8('packages/ai-harness/src/layer7-cache-router/three-tier-router.ts');
  const vtonClient = readUtf8('packages/ai-harness/src/layer1-models/vton-client.ts');
  if (!ollamaClient || !threeTierRouter || !vtonClient) {
    ok = false;
    details.push('FAIL: missing packages/ai-harness core layer files');
  } else {
    const hasOllamaZeroCost =
      ollamaClient.includes('costUsd: 0') &&
      ollamaClient.includes("aiProvider: 'ollama'") &&
      threeTierRouter.includes('costUsd: 0') &&
      threeTierRouter.includes("aiProvider: 'ollama'");
    const hasFailClosedVton =
      vtonClient.includes("DEFAULT_VTON_ENGINE_STRATEGY = 'self_hosted'") &&
      vtonClient.includes('allowPaidCloudFallback') &&
      vtonClient.includes('costUsd: 0');
    if (!hasOllamaZeroCost || !hasFailClosedVton) {
      ok = false;
      details.push(
        `FAIL [ai-harness]: ollamaZeroCost=${hasOllamaZeroCost}, failClosedVton=${hasFailClosedVton}`,
      );
    } else {
      details.push("OK   packages/ai-harness: costUsd: 0, aiProvider: 'ollama', VTONProviderClient fail-closed self_hosted");
    }
  }

  // 3. apps/mcp-copilot transactionalDbConnections === 0 & Ollama-only
  const copilotServer = readUtf8('apps/mcp-copilot/src/server.ts');
  const copilotConfig = readUtf8('apps/mcp-copilot/src/config.ts');
  const copilotSpec = readUtf8('apps/mcp-copilot/src/stage9a-chatbot-sessions.spec.ts');
  if (!copilotServer || !copilotConfig) {
    ok = false;
    details.push('FAIL: missing apps/mcp-copilot/src/{server,config}.ts');
  } else {
    const hasZeroTxDb =
      copilotServer.includes('transactionalDbConnections: 0') &&
      copilotConfig.includes("aiProvider: 'ollama'") &&
      Boolean(copilotSpec && copilotSpec.includes('transactionalDbConnections === 0'));
    if (!hasZeroTxDb) {
      ok = false;
      details.push('FAIL [mcp-copilot]: transactionalDbConnections === 0 or aiProvider: ollama invariant missing');
    } else {
      details.push("OK   apps/mcp-copilot: transactionalDbConnections === 0 & aiProvider: 'ollama'");
    }
  }

  // 4. apps/bff zero paid cloud SDKs (@decartai/sdk, @fal-ai/client)
  const bffPkg = readUtf8('apps/bff/package.json');
  const bffTryonCtrl = readUtf8('apps/bff/src/storefront/storefront-commerce-tryon.controller.ts');
  if (!bffPkg || !bffTryonCtrl) {
    ok = false;
    details.push('FAIL: missing apps/bff/package.json or storefront-commerce-tryon.controller.ts');
  } else {
    const hasPaidSdk = /@decartai|@fal-ai/i.test(bffPkg) || /@decartai|@fal-ai/i.test(bffTryonCtrl);
    const hasLocalOnlyGuard = bffTryonCtrl.includes("code: 'LOCAL_AI_ONLY_MODE'");
    if (hasPaidSdk || !hasLocalOnlyGuard) {
      ok = false;
      details.push(`FAIL [apps/bff]: paidSdkPresent=${hasPaidSdk}, localOnlyGuard=${hasLocalOnlyGuard}`);
    } else {
      details.push('OK   apps/bff: 0 @decartai/@fal-ai SDK dependencies & LOCAL_AI_ONLY_MODE fail-closed guard');
    }
  }

  // 5. .env.example portable paths, empty cloud API keys, Local AI 0đ defaults
  const envExample = readUtf8('.env.example');
  if (!envExample) {
    ok = false;
    details.push('FAIL: missing .env.example');
  } else {
    const envMap = parseEnvFile(envExample);
    const cloudKeys = ['HF_TOKEN', 'FASHN_API_KEY', 'FAL_KEY', 'DECART_API_KEY'];
    const nonEmptyCloudKeys = cloudKeys.filter((key) => (envMap.get(key) ?? '') !== '');
    const hasHardcodedWinPath = /D:\\github\\TryVibe|=[A-Za-z]:\\/i.test(envExample);
    const strategyOk = envMap.get('TRYON_ENGINE_STRATEGY') === 'self_hosted';
    const zerogpuOk = envMap.get('TRYON_ALLOW_ZEROGPU_FALLBACK') === 'false';
    const retentionOk = envMap.get('TRYON_RETENTION_SECONDS') === '900';
    const ollamaOk =
      envMap.get('AI_PROVIDER') === 'ollama' && envMap.get('OLLAMA_MAIN_MODEL') === 'qwen3.5:4b';

    if (
      nonEmptyCloudKeys.length > 0 ||
      hasHardcodedWinPath ||
      !strategyOk ||
      !zerogpuOk ||
      !retentionOk ||
      !ollamaOk
    ) {
      ok = false;
      details.push(
        `FAIL [.env.example]: nonEmptyCloudKeys=[${nonEmptyCloudKeys.join(',')}], hardcodedWinPath=${hasHardcodedWinPath}, strategy=${strategyOk}, zerogpu=${zerogpuOk}, retention900=${retentionOk}, ollama=${ollamaOk}`,
      );
    } else {
      details.push(
        'OK   .env.example: empty cloud keys (HF/FASHN/FAL/DECART), 0 hardcoded Windows paths, self_hosted + qwen3.5:4b + 900s retention',
      );
    }
  }

  record('GATE C', 'Local AI 0đ Fail-Closed & Zero Paid Cloud Keys', ok, details);
}

function checkGateDAutoPurgeAndSha256Cache() {
  const details = [];
  let ok = true;

  const pyConfig = readUtf8('services/ai-tryon/app/config.py');
  const autoPurge = readUtf8('services/ai-tryon/app/tasks/auto_purge.py');
  const shield = readUtf8('services/ai-tryon/app/security/vton_security_shield.py');
  const quota = readUtf8('services/ai-tryon/app/cache_quota/quota.py');

  if (!pyConfig || !autoPurge || !shield || !quota) {
    ok = false;
    details.push('FAIL: missing one or more ai-tryon purge/cache source files');
  } else {
    const retention900 =
      /tryon_retention_seconds\s*:\s*int\s*=\s*Field\([\s\S]*?default\s*=\s*900\b/.test(pyConfig);
    const purgeTtl15 =
      /tryon_purge_ttl_minutes\s*:\s*int\s*=\s*Field\([\s\S]*?default\s*=\s*15\b/.test(pyConfig);
    const hasAutoPurgeTask =
      autoPurge.includes('class TryOnAutoPurgeTask') &&
      autoPurge.includes('StrictAutoPurge15Min');
    const hasShield5 = shield.includes('class StrictAutoPurge15Min');
    const hasSha256AndLua =
      quota.includes('def compute_v2_cache_key') &&
      quota.includes('hashlib.sha256') &&
      quota.includes('tryon:v2:') &&
      quota.includes('ATELIER_LUA_QUOTA') &&
      quota.includes('ATELIER_LUA_QUOTA_REFUND');

    if (!retention900 || !purgeTtl15) {
      ok = false;
      details.push(`FAIL [config.py]: retention900=${retention900}, purgeTtl15=${purgeTtl15}`);
    } else {
      details.push('OK   Retention TTLs: tryon_retention_seconds=900, tryon_purge_ttl_minutes=15');
    }

    if (!hasAutoPurgeTask || !hasShield5) {
      ok = false;
      details.push(`FAIL [auto-purge]: TryOnAutoPurgeTask=${hasAutoPurgeTask}, StrictAutoPurge15Min=${hasShield5}`);
    } else {
      details.push('OK   Auto-Purge: TryOnAutoPurgeTask + Shield 5 StrictAutoPurge15Min verified');
    }

    if (!hasSha256AndLua) {
      ok = false;
      details.push('FAIL [cache/quota]: compute_v2_cache_key SHA-256 or ATELIER_LUA_QUOTA missing');
    } else {
      details.push('OK   Redis SHA-256 cache & Lua quota: compute_v2_cache_key (tryon:v2:<sha256>) + ATELIER_LUA_QUOTA/_REFUND');
    }
  }

  record('GATE D', '15-Minute Auto-Purge & Redis SHA-256 Cache/Quota', ok, details);
}

function checkGateEObservability() {
  const details = [];
  let ok = true;

  const moduleSpecs = [
    {
      relPath: 'packages/observability/src/logger.ts',
      tokens: ['DEFAULT_REDACT_PATHS', 'redactPiiForLog', 'REDACTED_VALUE', 'createLogger'],
    },
    {
      relPath: 'packages/observability/src/correlation.ts',
      tokens: ['TRACEPARENT_HEADER', 'parseTraceparent', 'createChildTraceparent', 'correlationIdMiddleware'],
    },
    {
      relPath: 'packages/observability/src/otel.ts',
      tokens: ['initOpenTelemetry', 'OTLPTraceExporter', 'extractTraceContextFromHeaders', 'injectTraceHeaders'],
    },
    {
      relPath: 'packages/observability/src/metrics.ts',
      tokens: ['AtelierMetricsRegistry', 'createPrometheusHttpMiddleware', 'atelier_http_request_duration_seconds'],
    },
    {
      relPath: 'packages/observability/src/health.ts',
      tokens: ['buildHealthResponse', 'buildReadinessResponse', 'buildHealthPayload', 'buildReadinessPayload'],
    },
  ];

  for (const spec of moduleSpecs) {
    const src = readUtf8(spec.relPath);
    if (!src) {
      ok = false;
      details.push(`FAIL: missing ${spec.relPath}`);
      continue;
    }
    const missingTokens = spec.tokens.filter((t) => !src.includes(t));
    if (missingTokens.length > 0) {
      ok = false;
      details.push(`FAIL [${spec.relPath}]: missing ${missingTokens.join(', ')}`);
    } else {
      details.push(`OK   ${spec.relPath}: ${spec.tokens.join(', ')}`);
    }
  }

  record('GATE E', 'Observability (Pino Redaction, W3C traceparent, OTel, Prometheus, Health)', ok, details);
}

function main() {
  console.log('=============================================================================');
  console.log(' TryVibe Wave 3 — Offline BFF (:4000) & Local AI 0đ Architecture Verification');
  console.log('=============================================================================');

  checkGateABffSecurityAnd2Portal();
  checkGateBNginx2PortalGateway();
  checkGateCLocalAiZeroCostFailClosed();
  checkGateDAutoPurgeAndSha256Cache();
  checkGateEObservability();

  const failed = results.filter((r) => !r.ok);
  console.log('\n=============================================================================');
  console.log(` SUMMARY: ${results.length - failed.length}/${results.length} PASS, ${failed.length} FAIL`);
  console.log('=============================================================================');

  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

main();
