#!/usr/bin/env node
/**
 * TryVibe Wave 3 — Offline BFF (:4000) & Local AI 0đ Architecture Verification Gate
 */

import {
  createGateRunner,
  FORBIDDEN_PG_IMPORT_REGEX,
  hasSelfHostedVtonConfig,
  parseDotEnv,
  readUtf8,
  toPosixRel,
  walkFiles,
} from './_lib.mjs';

const gate = createGateRunner({
  title: ' TryVibe Wave 3 — Offline BFF (:4000) & Local AI 0đ Architecture Verification',
});

const hasAll = (src, tokens) => Boolean(src) && tokens.every((t) => src.includes(t));

function checkGateABffSecurityAnd2Portal() {
  const details = [];
  let ok = true;
  const files = {
    appModule: 'apps/bff/src/app.module.ts',
    jwtVerifier: 'apps/bff/src/security/jwt-verifier.service.ts',
    guards: 'apps/bff/src/security/guards.ts',
    rateLimit: 'apps/bff/src/security/rate-limit.middleware.ts',
    realtimeGateway: 'apps/bff/src/realtime/realtime.gateway.ts',
  };
  const src = Object.fromEntries(
    Object.entries(files).map(([k, rel]) => {
      const content = readUtf8(rel);
      if (!content) {
        ok = false;
        details.push(`FAIL: missing ${rel}`);
      }
      return [k, content];
    }),
  );

  // 1. 0 partner routes in app.module.ts
  if (src.appModule) {
    if (/partner/i.test(src.appModule)) {
      ok = false;
      details.push('FAIL: legacy partner route/controller reference detected in apps/bff/src/app.module.ts');
    } else {
      details.push('OK   2-Portal boundary: 0 partner routes/controllers in apps/bff/src/app.module.ts');
    }
  }

  // 2. 0 direct PostgreSQL DB imports in apps/bff/src
  const bffTsFiles = walkFiles('apps/bff/src', '.ts');
  const pgViolations = bffTsFiles
    .filter((f) => FORBIDDEN_PG_IMPORT_REGEX.test(readUtf8(f, { required: true })))
    .map((f) => toPosixRel(f));
  if (pgViolations.length > 0) {
    ok = false;
    details.push(`FAIL: direct PostgreSQL DB import/pool detected in apps/bff/src: ${pgViolations.join(', ')}`);
  } else {
    details.push(`OK   DB isolation: 0 direct PostgreSQL imports across ${bffTsFiles.length} BFF TypeScript files`);
  }

  // 3. RS256 JWKS + Redis instant revocation
  if (src.jwtVerifier) {
    if (!hasAll(src.jwtVerifier, ["header.alg !== 'RS256'", '.well-known/jwks.json', 'user:locked:', 'user:perm_ver:', 'revoked_jti:'])) {
      ok = false;
      details.push('FAIL: jwt-verifier.service.ts missing RS256 JWKS or Redis revocation checks');
    } else {
      details.push('OK   JWT verifier: RS256 JWKS + Redis instant revocation (user:locked/perm_ver/revoked_jti)');
    }
  }

  // 4. Security guards
  if (src.guards) {
    const guardChecks = [
      ['AdminPortalGuard + 2FA', ['class AdminPortalGuard', 'isMfaRequiredForRoles', 'mfaVerified']],
      ['CsrfOriginGuard', ['class CsrfOriginGuard', 'atelier_csrf_token']],
      ['PrivacyConsentAndRoomAuthGuard', ['class PrivacyConsentAndRoomAuthGuard', 'PRIVACY_CONSENT_REQUIRED']],
      ['CustomerAuthGuard', ['class CustomerAuthGuard', 'AUTH_REQUIRED_FOR_SERVICE']],
    ];
    const failedGuards = guardChecks.filter(([, toks]) => !hasAll(src.guards, toks)).map(([n]) => n);
    if (failedGuards.length > 0) {
      ok = false;
      details.push(`FAIL: apps/bff/src/security/guards.ts missing: ${failedGuards.join(', ')}`);
    } else {
      details.push('OK   Security guards: AdminPortalGuard (2FA), CsrfOriginGuard, PrivacyConsentAndRoomAuthGuard, CustomerAuthGuard');
    }
  }

  // 5. Rate-limit middleware
  if (src.rateLimit) {
    if (!hasAll(src.rateLimit, ['class TieredRateLimitMiddleware', 'auth_login', 'auth_2fa', 'tryon_sessions', 'checkout_orders'])) {
      ok = false;
      details.push('FAIL: rate-limit.middleware.ts missing expected sliding-window buckets');
    } else {
      details.push('OK   Rate limiting: TieredRateLimitMiddleware (auth_login, auth_2fa, tryon_sessions, checkout_orders)');
    }
  }

  // 6. Socket.io Redis adapter + 60s replay buffer + 40s stream cap
  if (src.realtimeGateway) {
    if (!hasAll(src.realtimeGateway, ['@socket.io/redis-adapter', 'atelier:ws:replay:tryon:', 'atelier:ws:replay:order:', 'atelier:ws:replay:chat:', 'TRYON_STREAM_MAX_SECONDS'])) {
      ok = false;
      details.push('FAIL: realtime.gateway.ts missing Redis adapter, replay buffer keys, or 40s stream cap');
    } else {
      details.push('OK   Realtime hub: @socket.io/redis-adapter + 60s Redis replay (tryon/order/chat) + 40s stream cap');
    }
  }

  gate.record('GATE A', 'BFF :4000 Security & 2-Portal Boundary', ok, details);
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
    const s3000 = /proxy_pass\s+http:\/\/host\.docker\.internal:3000\s*;/.test(nginxConf);
    const a3001 = /proxy_pass\s+http:\/\/host\.docker\.internal:3001\s*;/.test(nginxConf);
    const bff4000 = /location\s+\/bff\/\s*\{[\s\S]*?proxy_pass\s+http:\/\/host\.docker\.internal:4000\s*;/.test(nginxConf);
    const ws4000 = /location\s+\/socket\.io\/\s*\{[\s\S]*?proxy_pass\s+http:\/\/host\.docker\.internal:4000\s*;/.test(nginxConf);
    const hasPartner = /partner\.localhost|:3002\b/i.test(nginxConf);
    if (!s3000 || !a3001 || !bff4000 || !ws4000) {
      ok = false;
      details.push(`FAIL [nginx.conf]: routing check failed (3000=${s3000}, 3001=${a3001}, /bff/->4000=${bff4000}, /socket.io/->4000=${ws4000})`);
    } else {
      details.push('OK   nginx.conf: routes :3000 (Storefront), :3001 (Admin), /bff/ & /socket.io/ -> :4000');
    }
    if (hasPartner) {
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
    const hasExpectedSans = hasAll(setupCerts, ['"localhost"', '"admin.localhost"']);
    const hasPartnerSan = /partner\.localhost/i.test(setupCerts);
    if (!hasExpectedSans || hasPartnerSan) {
      ok = false;
      details.push(`FAIL [setup-certs.mjs]: expectedSans=${hasExpectedSans}, partnerSanPresent=${hasPartnerSan}`);
    } else {
      details.push('OK   setup-certs.mjs: 2-Portal SANs (localhost, admin.localhost) & 0 partner.localhost');
    }
  }

  gate.record('GATE B', 'Nginx 2-Portal TLS Gateway & Cert SAN Hygiene', ok, details);
}

function checkGateCLocalAiZeroCostFailClosed() {
  const details = [];
  let ok = true;

  // 1. services/ai-tryon/app/config.py fail-closed defaults
  const pyConfig = readUtf8('services/ai-tryon/app/config.py');
  if (!pyConfig) {
    ok = false;
    details.push('FAIL: missing services/ai-tryon/app/config.py');
  } else if (!hasSelfHostedVtonConfig(pyConfig)) {
    ok = false;
    details.push('FAIL [ai-tryon config.py]: fail-closed defaults failed');
  } else {
    details.push('OK   services/ai-tryon/app/config.py: tryon_engine_strategy="self_hosted", tryon_allow_zerogpu_fallback=False');
  }

  // 2. packages/ai-harness Local AI 0đ invariants
  const ollamaClient = readUtf8('packages/ai-harness/src/layer1-models/ollama-client.ts');
  const threeTierRouter = readUtf8('packages/ai-harness/src/layer7-cache-router/three-tier-router.ts');
  const vtonClient = readUtf8('packages/ai-harness/src/layer1-models/vton-client.ts');
  if (!ollamaClient || !threeTierRouter || !vtonClient) {
    ok = false;
    details.push('FAIL: missing packages/ai-harness core layer files');
  } else {
    const ollamaOk = hasAll(ollamaClient, ['costUsd: 0', "aiProvider: 'ollama'"]) && hasAll(threeTierRouter, ['costUsd: 0', "aiProvider: 'ollama'"]);
    const vtonOk = hasAll(vtonClient, ["DEFAULT_VTON_ENGINE_STRATEGY = 'self_hosted'", 'allowPaidCloudFallback', 'costUsd: 0']);
    if (!ollamaOk || !vtonOk) {
      ok = false;
      details.push(`FAIL [ai-harness]: ollamaZeroCost=${ollamaOk}, failClosedVton=${vtonOk}`);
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
  } else if (
    !copilotServer.includes('transactionalDbConnections: 0') ||
    !copilotConfig.includes("aiProvider: 'ollama'") ||
    !copilotSpec?.includes('transactionalDbConnections === 0')
  ) {
    ok = false;
    details.push('FAIL [mcp-copilot]: transactionalDbConnections === 0 or aiProvider: ollama invariant missing');
  } else {
    details.push("OK   apps/mcp-copilot: transactionalDbConnections === 0 & aiProvider: 'ollama'");
  }

  // 4. apps/bff zero paid cloud SDKs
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

  // 5. .env.example portable paths & empty cloud keys
  const envExample = readUtf8('.env.example');
  if (!envExample) {
    ok = false;
    details.push('FAIL: missing .env.example');
  } else {
    const envMap = parseDotEnv(envExample, { stripQuotes: false });
    const nonEmptyCloudKeys = ['HF_TOKEN', 'FASHN_API_KEY', 'FAL_KEY', 'DECART_API_KEY'].filter((k) => (envMap[k] ?? '') !== '');
    const hasHardcodedWinPath = /D:\\github\\TryVibe|=[A-Za-z]:\\/i.test(envExample);
    const strategyOk = envMap.TRYON_ENGINE_STRATEGY === 'self_hosted';
    const zerogpuOk = envMap.TRYON_ALLOW_ZEROGPU_FALLBACK === 'false';
    const retentionOk = envMap.TRYON_RETENTION_SECONDS === '900';
    const ollamaOk = envMap.AI_PROVIDER === 'ollama' && envMap.OLLAMA_MAIN_MODEL === 'qwen3.5:4b';
    if (nonEmptyCloudKeys.length > 0 || hasHardcodedWinPath || !strategyOk || !zerogpuOk || !retentionOk || !ollamaOk) {
      ok = false;
      details.push(
        `FAIL [.env.example]: nonEmptyCloudKeys=[${nonEmptyCloudKeys.join(',')}], hardcodedWinPath=${hasHardcodedWinPath}, strategy=${strategyOk}, zerogpu=${zerogpuOk}, retention900=${retentionOk}, ollama=${ollamaOk}`,
      );
    } else {
      details.push('OK   .env.example: empty cloud keys (HF/FASHN/FAL/DECART), 0 hardcoded Windows paths, self_hosted + qwen3.5:4b + 900s retention');
    }
  }

  gate.record('GATE C', 'Local AI 0đ Fail-Closed & Zero Paid Cloud Keys', ok, details);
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
    const retention900 = /tryon_retention_seconds\s*:\s*int\s*=\s*Field\([\s\S]*?default\s*=\s*900\b/.test(pyConfig);
    const purgeTtl15 = /tryon_purge_ttl_minutes\s*:\s*int\s*=\s*Field\([\s\S]*?default\s*=\s*15\b/.test(pyConfig);
    const hasAutoPurge = hasAll(autoPurge, ['class TryOnAutoPurgeTask', 'StrictAutoPurge15Min']) && shield.includes('class StrictAutoPurge15Min');
    const hasCacheQuota = hasAll(quota, ['def compute_v2_cache_key', 'hashlib.sha256', 'tryon:v2:', 'ATELIER_LUA_QUOTA', 'ATELIER_LUA_QUOTA_REFUND']);
    if (!retention900 || !purgeTtl15) {
      ok = false;
      details.push(`FAIL [config.py]: retention900=${retention900}, purgeTtl15=${purgeTtl15}`);
    } else {
      details.push('OK   Retention TTLs: tryon_retention_seconds=900, tryon_purge_ttl_minutes=15');
    }
    if (!hasAutoPurge) {
      ok = false;
      details.push('FAIL [auto-purge]: TryOnAutoPurgeTask or StrictAutoPurge15Min missing');
    } else {
      details.push('OK   Auto-Purge: TryOnAutoPurgeTask + Shield 5 StrictAutoPurge15Min verified');
    }
    if (!hasCacheQuota) {
      ok = false;
      details.push('FAIL [cache/quota]: compute_v2_cache_key SHA-256 or ATELIER_LUA_QUOTA missing');
    } else {
      details.push('OK   Redis SHA-256 cache & Lua quota: compute_v2_cache_key (tryon:v2:<sha256>) + ATELIER_LUA_QUOTA/_REFUND');
    }
  }

  gate.record('GATE D', '15-Minute Auto-Purge & Redis SHA-256 Cache/Quota', ok, details);
}

function checkGateEObservability() {
  const details = [];
  let ok = true;
  const moduleSpecs = [
    ['packages/observability/src/logger.ts', ['DEFAULT_REDACT_PATHS', 'redactPiiForLog', 'REDACTED_VALUE', 'createLogger']],
    ['packages/observability/src/correlation.ts', ['TRACEPARENT_HEADER', 'parseTraceparent', 'createChildTraceparent', 'correlationIdMiddleware']],
    ['packages/observability/src/otel.ts', ['initOpenTelemetry', 'OTLPTraceExporter', 'extractTraceContextFromHeaders', 'injectTraceHeaders']],
    ['packages/observability/src/metrics.ts', ['AtelierMetricsRegistry', 'createPrometheusHttpMiddleware', 'atelier_http_request_duration_seconds']],
    ['packages/observability/src/health.ts', ['buildHealthResponse', 'buildReadinessResponse', 'buildHealthPayload', 'buildReadinessPayload']],
  ];
  for (const [relPath, tokens] of moduleSpecs) {
    const src = readUtf8(relPath);
    if (!src) {
      ok = false;
      details.push(`FAIL: missing ${relPath}`);
      continue;
    }
    const missing = tokens.filter((t) => !src.includes(t));
    if (missing.length > 0) {
      ok = false;
      details.push(`FAIL [${relPath}]: missing ${missing.join(', ')}`);
    } else {
      details.push(`OK   ${relPath}: ${tokens.join(', ')}`);
    }
  }
  gate.record('GATE E', 'Observability (Pino Redaction, W3C traceparent, OTel, Prometheus, Health)', ok, details);
}

gate.banner();
checkGateABffSecurityAnd2Portal();
checkGateBNginx2PortalGateway();
checkGateCLocalAiZeroCostFailClosed();
checkGateDAutoPurgeAndSha256Cache();
checkGateEObservability();
gate.summarize();
