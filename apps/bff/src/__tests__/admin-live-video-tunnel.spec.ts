import 'reflect-metadata';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { HttpException } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AdminLiveVideoTunnelStatusSchema,
  ErrorCode,
  Role,
  TRYON_ZERO_TRUST_SHIELDS,
  TryOnCapabilitiesSchema,
  TryOnMultiLayerScanResponseSchema,
  TryOnProviderTier,
  TryOnStreamTokenResponseSchema,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Request, Response } from 'express';
import {
  AdminLiveVideoTunnelController,
  maskLiveVideoTunnelSecret,
  parseRawLiveVideoEnvBlock,
  validateLiveVideoTunnelUrl,
} from '../admin/admin-live-video-tunnel.controller';
import { HttpProxyService } from '../common/http-proxy.service';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import type { AuditLoggerService } from '../security/audit-logger.service';
import type { AuthenticatedRequest } from '../security/auth-types';
import {
  AdminPortalGuard,
  CustomerAuthGuard,
  JwtAuthGuard,
  type BufferedTryOnRequest,
} from '../security/guards';
import type { JwtVerifierService } from '../security/jwt-verifier.service';
import { StorefrontCommerceTryOnController } from '../storefront/storefront-commerce-tryon.controller';

const PROJECT_TMP_ROOT = path.resolve(
  __dirname,
  '../../../../.project-data/tmp/bff-tunnel-tests',
);

const ENV_KEYS_TO_RESTORE = [
  'TRYON_LIVE_VIDEO_PROVIDER',
  'REMOTE_STREAM_VTON_URL',
  'REMOTE_STREAM_VTON_SECRET',
  'REMOTE_STREAM_VTON_MODEL',
  'FAL_KEY',
  'DECART_API_KEY',
] as const;

function createMockBffConfig(): BffConfig {
  return {
    serviceName: '@atelier/bff',
    port: 4000,
    nodeEnv: 'test',
    corsAllowedOrigins: [...DEFAULT_CSRF_ORIGINS],
    csrfAllowedOrigins: [...DEFAULT_CSRF_ORIGINS],
    vtonProvider: 'auto',
    redisUrl: 'redis://127.0.0.1:6379',
    redisConfigured: false,
    socketIoRedisEnabled: false,
    rabbitmqConfigured: false,
    meilisearchHost: 'http://127.0.0.1:7700',
    minioPublicUrl: 'http://127.0.0.1:9000',
    mailpitUiUrl: 'http://127.0.0.1:8025',
    rabbitmqMgmtUrl: 'http://127.0.0.1:15672',
    rabbitmqUser: 'atelier_mq',
    rabbitmqPassword: 'secret',
    ollamaBaseUrl: 'http://127.0.0.1:11434',
    ollamaMainModel: 'qwen3.5:4b',
    ollamaFastModel: 'qwen3.5:4b',
    ollamaEmbedModel: 'nomic-embed-text',
    ollamaEmbedDim: 768,
    inventoryServiceUrl: 'http://127.0.0.1:4004',
    cartOutfitServiceUrl: 'http://127.0.0.1:4005',
    orderRmaServiceUrl: 'http://127.0.0.1:4006',
    paymentPromoServiceUrl: 'http://127.0.0.1:4007',
    notifyReviewServiceUrl: 'http://127.0.0.1:4008',
    aiTryonServiceUrl: 'http://127.0.0.1:4009',
    mcpCopilotUrl: 'http://127.0.0.1:4010',
    storefrontUrl: 'http://127.0.0.1:3000',
    revalidateSecret: 'reval-secret',
    internalServiceSecret: 'internal-svc-secret-4009',
    upstreams: {
      authCustomerUrl: 'http://127.0.0.1:4001',
      catalogLookbookUrl: 'http://127.0.0.1:4002',
      mediaPipelineUrl: 'http://127.0.0.1:4003',
      inventoryUrl: 'http://127.0.0.1:4004',
      cartOutfitUrl: 'http://127.0.0.1:4005',
      orderRmaUrl: 'http://127.0.0.1:4006',
      paymentPromoUrl: 'http://127.0.0.1:4007',
      notifyReviewUrl: 'http://127.0.0.1:4008',
      aiTryOnUrl: 'http://127.0.0.1:4009',
      mcpCopilotUrl: 'http://127.0.0.1:4010',
    },
  };
}

function makeJwtUser(overrides: Partial<JwtAccessPayload> = {}): JwtAccessPayload {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: '11111111-1111-4111-8111-111111111111',
    email: 'ai-ops@atelier.vn',
    roles: [Role.CATALOG_AI_OPERATOR],
    permissions: [],
    supplierId: null,
    loyaltyTier: 'BRONZE',
    mfaVerified: false,
    permissionVersion: 1,
    jti: 'jti-tunnel-001',
    iat: now - 10,
    exp: now + 900,
    ...overrides,
  };
}

function createResMock() {
  let statusCode = 200;
  let jsonPayload: unknown = null;
  const headers: Record<string, unknown> = {};
  const res = {
    setHeader: vi.fn((k: string, v: unknown) => {
      headers[k.toLowerCase()] = v;
    }),
    status: vi.fn((code: number) => {
      statusCode = code;
      return res;
    }),
    type: vi.fn().mockReturnThis(),
    send: vi.fn((payload: unknown) => {
      jsonPayload = payload;
      return res;
    }),
    json: vi.fn((payload: unknown) => {
      jsonPayload = payload;
      return res;
    }),
  } as unknown as Response;
  return {
    res,
    getStatus: () => statusCode,
    getBody: () => jsonPayload,
    getHeader: (k: string) => headers[k.toLowerCase()],
  };
}

describe('Admin 1-Click Kaggle Tunnel Hot-Connect, Multi-Layer Scan Proxy & Smart remote_gpu Routing', () => {
  const savedEnv = new Map<string, string | undefined>();
  const createdTempFiles: string[] = [];

  beforeEach(() => {
    savedEnv.clear();
    for (const key of ENV_KEYS_TO_RESTORE) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const key of ENV_KEYS_TO_RESTORE) {
      const prev = savedEnv.get(key);
      if (prev === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prev;
      }
    }
    for (const filePath of createdTempFiles.splice(0, createdTempFiles.length)) {
      await fs.rm(filePath, { force: true }).catch(() => undefined);
    }
  });

  it('parses rawEnvBlock cleanly while stripping quotes, whitespace, export prefixes, and # comments', () => {
    const rawBlock = `
      # Copy from Kaggle Dual-T4 Notebook output
      export TRYON_LIVE_VIDEO_PROVIDER="remote_gpu"
      REMOTE_STREAM_VTON_URL = 'https://atelier-dual-t4-demo.trycloudflare.com'
      REMOTE_STREAM_VTON_SECRET=Kaggle_Super_Secret_9876 # inline comment
      UNRELATED_KEY=ignored_value
    `;
    const parsed = parseRawLiveVideoEnvBlock(rawBlock);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.data).toEqual({
        liveVideoProvider: 'remote_gpu',
        remoteStreamVtonUrl: 'https://atelier-dual-t4-demo.trycloudflare.com',
        remoteStreamVtonSecret: 'Kaggle_Super_Secret_9876',
      });
    }

    const badProvider = parseRawLiveVideoEnvBlock(
      'TRYON_LIVE_VIDEO_PROVIDER=invalid_engine_xyz',
    );
    expect(badProvider.ok).toBe(false);
  });

  it('enforces strict SSRF allowlist on validateLiveVideoTunnelUrl and rejects metadata, internal ports, private IPs, and arbitrary hosts with HTTP 400 SSRF_BLOCKED_TUNNEL_HOST', async () => {
    // Allowed public tunnel domains & local dev video worker port 4029
    expect(
      validateLiveVideoTunnelUrl('https://kaggle-t4-stream.trycloudflare.com/'),
    ).toEqual({
      ok: true,
      normalizedUrl: 'https://kaggle-t4-stream.trycloudflare.com',
    });
    expect(
      validateLiveVideoTunnelUrl('https://tryvibe--stream-vton.modal.run'),
    ).toEqual({
      ok: true,
      normalizedUrl: 'https://tryvibe--stream-vton.modal.run',
    });
    expect(
      validateLiveVideoTunnelUrl('https://a1b2-34-56.ngrok-free.app'),
    ).toEqual({
      ok: true,
      normalizedUrl: 'https://a1b2-34-56.ngrok-free.app',
    });
    expect(validateLiveVideoTunnelUrl('https://atelier-vton.ngrok.app')).toEqual({
      ok: true,
      normalizedUrl: 'https://atelier-vton.ngrok.app',
    });
    expect(validateLiveVideoTunnelUrl('http://127.0.0.1:4029')).toEqual({
      ok: true,
      normalizedUrl: 'http://127.0.0.1:4029',
    });
    expect(validateLiveVideoTunnelUrl('http://localhost:4029/')).toEqual({
      ok: true,
      normalizedUrl: 'http://localhost:4029',
    });

    // Blocked SSRF targets
    const blockedUrls = [
      'http://169.254.169.254/latest/meta-data/',
      'https://169.254.169.254',
      'http://127.0.0.1:5432',
      'http://127.0.0.1:6379',
      'http://127.0.0.1:9000',
      'http://127.0.0.1:11434',
      'http://127.0.0.1:4009',
      'http://localhost:3000',
      'http://10.0.0.12:4029',
      'http://172.16.5.4:4029',
      'http://172.31.255.1:4029',
      'http://192.168.1.25:4029',
      'http://0.0.0.0:4029',
      'http://[::]:4029',
      'https://evil.example.com',
      'https://evil-trycloudflare.com',
      'http://kaggle-t4.trycloudflare.com',
      'https://user:secret@kaggle-t4.trycloudflare.com',
      'https://kaggle-t4.trycloudflare.com:5432',
      'https://kaggle-t4.trycloudflare.com/internal/admin',
    ];
    for (const badUrl of blockedUrls) {
      expect(validateLiveVideoTunnelUrl(badUrl).ok, `Expected ${badUrl} to be blocked`).toBe(
        false,
      );
    }

    // Controller PUT rejects SSRF hosts with HTTP 400 + code: SSRF_BLOCKED_TUNNEL_HOST without calling fetch
    const config = createMockBffConfig();
    const ctrl = new AdminLiveVideoTunnelController(config);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const operator = makeJwtUser({ roles: [Role.CATALOG_AI_OPERATOR] });

    for (const ssrfTarget of [
      'http://169.254.169.254',
      'http://127.0.0.1:5432',
      'https://attacker-controlled.io',
    ]) {
      let caught: unknown;
      try {
        await ctrl.updateLiveVideoTunnel(
          { remoteStreamVtonUrl: ssrfTarget },
          { headers: {} } as unknown as Request,
          operator,
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(HttpException);
      const httpErr = caught as HttpException;
      expect(httpErr.getStatus()).toBe(400);
      const body = httpErr.getResponse() as Record<string, unknown>;
      expect(body.code).toBe('SSRF_BLOCKED_TUNNEL_HOST');
      expect((body.error as Record<string, unknown>).code).toBe(
        'SSRF_BLOCKED_TUNNEL_HOST',
      );
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('enforces Admin RBAC (SUPER_ADMIN + MFA and CATALOG_AI_OPERATOR only), probes *.trycloudflare.com/health, masks secrets (0 leak), hot-reloads :4009, and persists safely to temp .env', async () => {
    const classGuards = Reflect.getMetadata(
      '__guards__',
      AdminLiveVideoTunnelController,
    );
    expect(classGuards).toEqual([JwtAuthGuard, AdminPortalGuard]);

    const config = createMockBffConfig();
    const auditRecordFn = vi.fn().mockResolvedValue('audit-1');
    const auditMock = {
      record: auditRecordFn,
    } as unknown as AuditLoggerService;

    await fs.mkdir(PROJECT_TMP_ROOT, { recursive: true });
    const tempEnvFile = path.join(
      PROJECT_TMP_ROOT,
      `temp-tunnel-${Date.now()}-${Math.random().toString(16).slice(2)}.env`,
    );
    createdTempFiles.push(tempEnvFile);

    const initialEnvContent = [
      '# Atelier Root Config Comment',
      'DATABASE_URL=postgresql://atelier:pw@127.0.0.1:5432/atelier',
      'TRYON_LIVE_VIDEO_PROVIDER=fal_lucy',
      'FAL_KEY=dead_fal_key_403',
      '',
    ].join('\n');
    await fs.writeFile(tempEnvFile, initialEnvContent, 'utf8');

    const ctrl = new AdminLiveVideoTunnelController(config, auditMock, tempEnvFile);

    // 1. Disallowed roles (WAREHOUSE_MANAGER, ORDER_STAFF, CUSTOMER) & SUPER_ADMIN without MFA -> 403
    for (const forbiddenUser of [
      makeJwtUser({ roles: [Role.WAREHOUSE_MANAGER] }),
      makeJwtUser({ roles: [Role.ORDER_STAFF] }),
      makeJwtUser({ roles: [Role.CUSTOMER] }),
      makeJwtUser({ roles: [Role.SUPER_ADMIN], mfaVerified: false }),
    ]) {
      await expect(
        ctrl.getLiveVideoTunnelStatus(
          { headers: {} } as unknown as Request,
          forbiddenUser,
        ),
      ).rejects.toMatchObject({ status: 403 });
    }

    // 2. Valid 1-click Kaggle rawEnvBlock hot-connect + :4009 internal push + /health probe + temp .env persist
    const RAW_SECRET = 'Atelier_Kaggle_Secret_Token_Z9X8';
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) => {
        const url = String(input);
        if (
          url === 'http://127.0.0.1:4009/v1/internal/runtime-config/live-video-tunnel'
        ) {
          const headers = (init?.headers ?? {}) as Record<string, string>;
          expect(headers['X-Internal-Service-Secret']).toBe(
            'internal-svc-secret-4009',
          );
          return new globalThis.Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url === 'https://kaggle-dual-t4-live.trycloudflare.com/health') {
          return new globalThis.Response(
            JSON.stringify({
              ok: true,
              gpuName: 'Tesla T4',
              gpuCount: 2,
              vramTotalGb: 30,
              dualGpuActive: true,
              occlusionMaskReady: true,
              lcmLoraLoaded: true,
              frameTunnelReady: true,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      });

    const superAdmin = makeJwtUser({
      roles: [Role.SUPER_ADMIN],
      mfaVerified: true,
    });
    const putResp = await ctrl.updateLiveVideoTunnel(
      {
        rawEnvBlock: [
          '# Paste from Kaggle cell',
          'TRYON_LIVE_VIDEO_PROVIDER=remote_gpu',
          'REMOTE_STREAM_VTON_URL=https://kaggle-dual-t4-live.trycloudflare.com/',
          `REMOTE_STREAM_VTON_SECRET="${RAW_SECRET}"`,
        ].join('\n'),
        persistToEnv: true,
      },
      { headers: { 'x-correlation-id': 'corr-kaggle-1' } } as unknown as Request,
      superAdmin,
    );

    expect(putResp.success).toBe(true);
    const validatedStatus = AdminLiveVideoTunnelStatusSchema.parse(putResp.data);
    expect(validatedStatus.ok).toBe(true);
    expect(validatedStatus.configured).toBe(true);
    expect(validatedStatus.liveVideoProvider).toBe('remote_gpu');
    expect(validatedStatus.remoteStreamVtonUrl).toBe(
      'https://kaggle-dual-t4-live.trycloudflare.com',
    );
    expect(validatedStatus.secretConfigured).toBe(true);
    expect(validatedStatus.secretMasked).toBe('••••Z9X8');
    expect(validatedStatus.healthy).toBe(true);
    expect(validatedStatus.gpuName).toBe('Tesla T4');
    expect(validatedStatus.gpuCount).toBe(2);
    expect(validatedStatus.vramTotalGb).toBe(30);
    expect(validatedStatus.dualGpuActive).toBe(true);
    expect(validatedStatus.occlusionMaskReady).toBe(true);
    expect(validatedStatus.lcmLoraLoaded).toBe(true);
    expect(validatedStatus.frameTunnelReady).toBe(true);
    expect(typeof validatedStatus.latencyMs).toBe('number');
    expect(validatedStatus.persistedToEnv).toBe(true);

    // Zero raw secret leak anywhere in response or audit log!
    expect(JSON.stringify(putResp)).not.toContain(RAW_SECRET);
    expect(auditRecordFn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(auditRecordFn.mock.calls)).not.toContain(RAW_SECRET);
    expect(maskLiveVideoTunnelSecret('ab')).toEqual({
      secretConfigured: true,
      secretMasked: '••••',
    });

    // BFF in-memory env updated immediately
    expect(process.env.TRYON_LIVE_VIDEO_PROVIDER).toBe('remote_gpu');
    expect(process.env.REMOTE_STREAM_VTON_URL).toBe(
      'https://kaggle-dual-t4-live.trycloudflare.com',
    );
    expect(process.env.REMOTE_STREAM_VTON_SECRET).toBe(RAW_SECRET);

    // Temp .env updated cleanly while preserving comments & unrelated keys
    const updatedEnvText = await fs.readFile(tempEnvFile, 'utf8');
    expect(updatedEnvText).toContain('# Atelier Root Config Comment');
    expect(updatedEnvText).toContain(
      'DATABASE_URL=postgresql://atelier:pw@127.0.0.1:5432/atelier',
    );
    expect(updatedEnvText).toContain('FAL_KEY=dead_fal_key_403');
    expect(updatedEnvText).toContain('TRYON_LIVE_VIDEO_PROVIDER=remote_gpu');
    expect(updatedEnvText).toContain(
      'REMOTE_STREAM_VTON_URL=https://kaggle-dual-t4-live.trycloudflare.com',
    );
    expect(updatedEnvText).toContain(`REMOTE_STREAM_VTON_SECRET=${RAW_SECRET}`);
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // 3. Best-effort non-fatal when :4009 is offline during hot-reload
    fetchSpy.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes(':4009/')) {
        throw new Error('connect ECONNREFUSED 127.0.0.1:4009');
      }
      return new globalThis.Response(
        JSON.stringify({ ok: true, gpuName: 'Tesla T4', gpuCount: 2 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
    const catalogOp = makeJwtUser({ roles: [Role.CATALOG_AI_OPERATOR] });
    const offline4009Resp = await ctrl.updateLiveVideoTunnel(
      {
        remoteStreamVtonUrl: 'https://kaggle-dual-t4-live.trycloudflare.com',
        liveVideoProvider: 'remote_gpu',
      },
      { headers: {} } as unknown as Request,
      catalogOp,
    );
    expect(offline4009Resp.success).toBe(true);
    expect(
      AdminLiveVideoTunnelStatusSchema.parse(offline4009Resp.data).healthy,
    ).toBe(true);

    // 4. Test-mode safety invariant: refuses to mutate real workspace .env if override is omitted
    const ctrlWithoutTempOverride = new AdminLiveVideoTunnelController(config);
    await expect(
      ctrlWithoutTempOverride.updateLiveVideoTunnel(
        {
          remoteStreamVtonUrl: 'https://kaggle-dual-t4-live.trycloudflare.com',
          persistToEnv: true,
        },
        { headers: {} } as unknown as Request,
        catalogOp,
      ),
    ).rejects.toThrow(/Refusing to mutate workspace root \.env during tests/);
  });

  it('proxies POST /bff/v1/storefront/tryon/scan-garment-set for guests with Cache-Control: no-store, 20 req/60s rate limit, Zod validation, and secret scrubbing', async () => {
    // Public/guest-accessible: must NOT require CustomerAuthGuard
    const methodGuards = Reflect.getMetadata(
      '__guards__',
      StorefrontCommerceTryOnController.prototype.scanMultiLayerGarmentSet,
    );
    expect(methodGuards ?? []).not.toContain(CustomerAuthGuard);

    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const jwtVerifier = {
      verifyRequestOptional: vi.fn().mockResolvedValue(null),
      verifyRequest: vi.fn(),
    } as unknown as JwtVerifierService;
    const ctrl = new StorefrontCommerceTryOnController(config, proxy, jwtVerifier);

    // 1. Invalid payload -> 400 VALIDATION_ERROR
    const badRes = createResMock();
    await ctrl.scanMultiLayerGarmentSet(
      { imageDataUrl: 'short', targetSlots: ['upper'] },
      {
        headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-pin-1' },
        ip: '10.9.0.1',
      } as unknown as BufferedTryOnRequest,
      badRes.res,
    );
    expect(badRes.getStatus()).toBe(400);
    expect(badRes.getHeader('cache-control')).toBe('no-store');
    expect((badRes.getBody() as { error: { code: string } }).error.code).toBe(
      ErrorCode.VALIDATION_ERROR,
    );

    // 2. Valid guest outfit drop -> proxies to :4009/v1/tryon/scan-garment-set & scrubs worker/cost secrets
    const validDataUrl =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new globalThis.Response(
        JSON.stringify({
          ok: true,
          isMultiLayerSet: true,
          aiProvider: 'ollama_vision',
          latencyMs: 620,
          workerSecret: 'MUST_NEVER_LEAK_WORKER_SECRET',
          remoteStreamVtonSecret: 'MUST_NEVER_LEAK_TUNNEL_SECRET',
          costPriceVnd: 250000,
          layers: [
            {
              slot: 'upper',
              cleanGarmentDataUrl: validDataUrl,
              coverageRatio: 0.36,
              sleeveStyle: 'long_sleeve',
              labelVi: 'Áo sơ mi lụa trắng',
              colorNameVi: 'Trắng ngà',
            },
            {
              slot: 'lower',
              cleanGarmentDataUrl: validDataUrl,
              coverageRatio: 0.42,
              labelVi: 'Quần âu ống suông',
              colorNameVi: 'Đen tuyền',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    const okRes = createResMock();
    await ctrl.scanMultiLayerGarmentSet(
      {
        imageDataUrl: validDataUrl,
        targetSlots: ['upper', 'lower'],
        garmentSummary: 'Set công sở Pinterest áo sơ mi trắng phối quần âu đen',
      },
      {
        headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-pin-1' },
        ip: '10.9.0.2',
      } as unknown as BufferedTryOnRequest,
      okRes.res,
    );
    expect(okRes.getStatus()).toBe(200);
    expect(okRes.getHeader('cache-control')).toBe('no-store');
    expect(String(fetchSpy.mock.calls[0]?.[0])).toBe(
      'http://127.0.0.1:4009/v1/tryon/scan-garment-set',
    );

    const okBody = okRes.getBody() as Record<string, unknown>;
    expect(okBody.success).toBe(true);
    const parsedScan = TryOnMultiLayerScanResponseSchema.parse(okBody.data);
    expect(parsedScan.isMultiLayerSet).toBe(true);
    expect(parsedScan.layers).toHaveLength(2);
    expect(JSON.stringify(okBody)).not.toContain('MUST_NEVER_LEAK_WORKER_SECRET');
    expect(JSON.stringify(okBody)).not.toContain('MUST_NEVER_LEAK_TUNNEL_SECRET');
    expect(JSON.stringify(okBody)).not.toContain('costPriceVnd');

    // 3. Rate limit: 20 req / 60s -> 21st request returns 429 RATE_LIMITED
    for (let i = 0; i < 20; i += 1) {
      const r = createResMock();
      await ctrl.scanMultiLayerGarmentSet(
        { imageDataUrl: validDataUrl },
        {
          headers: { 'content-type': 'application/json' },
          ip: '10.9.0.88',
        } as unknown as BufferedTryOnRequest,
        r.res,
      );
      expect(r.getStatus()).toBe(200);
    }
    const rateLimitedRes = createResMock();
    await ctrl.scanMultiLayerGarmentSet(
      { imageDataUrl: validDataUrl },
      {
        headers: { 'content-type': 'application/json' },
        ip: '10.9.0.88',
      } as unknown as BufferedTryOnRequest,
      rateLimitedRes.res,
    );
    expect(rateLimitedRes.getStatus()).toBe(429);
  });

  it('routes capabilities & stream/token cleanly to remote_gpu (bypassing dead FAL_KEY 403), auto-fallbacks fal_lucy 403 -> remote_gpu, and guides to Ảnh HD Offline RTX 3050 Ti 0đ when offline', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const jwtVerifier = {
      verifyRequestOptional: vi.fn().mockResolvedValue(null),
      verifyRequest: vi.fn(),
    } as unknown as JwtVerifierService;
    const ctrl = new StorefrontCommerceTryOnController(config, proxy, jwtVerifier);

    // Dead FAL_KEY present in env, but TRYON_LIVE_VIDEO_PROVIDER=remote_gpu + Kaggle tunnel configured
    process.env.FAL_KEY = 'dead_fal_key_exhausted_403';
    process.env.TRYON_LIVE_VIDEO_PROVIDER = 'remote_gpu';
    process.env.REMOTE_STREAM_VTON_URL =
      'https://kaggle-dual-t4-mirror.trycloudflare.com';
    process.env.REMOTE_STREAM_VTON_SECRET = 'Tunnel_Secret_Never_Leak_1122';

    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    // 1. Capabilities advertises remote_gpu WITHOUT touching fal.ai
    fetchSpy.mockResolvedValueOnce(
      new globalThis.Response(
        JSON.stringify({
          success: true,
          data: {
            activeTier: TryOnProviderTier.TIER2_CLOUD_HD_IMAGE,
            realtimeVideoAvailable: false,
            hdImageVtonAvailable: true,
            activeProviders: ['local_gpu_catvton'],
            maxStreamSeconds: 40,
            retentionSeconds: 900,
            requiresPrivacyConsent: true,
            securityShieldsActive: [...TRYON_ZERO_TRUST_SHIELDS],
            localWorkerOnline: true,
            weightsReady: true,
            streamVtonAvailable: false,
            liveVideoProvider: 'none',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const capsRes = createResMock();
    await ctrl.getTryOnCapabilities(
      { headers: {}, ip: '127.0.0.1' } as unknown as AuthenticatedRequest,
      capsRes.res,
    );
    const caps = TryOnCapabilitiesSchema.parse(capsRes.getBody());
    expect(caps.liveVideoProvider).toBe('remote_gpu');
    expect(caps.realtimeVideoAvailable).toBe(true);
    expect(caps.streamVtonAvailable).toBe(true);
    expect(caps.activeProviders).toContain('remote_gpu');
    expect(caps.activeProviders).not.toContain('fal_lucy');

    // 2. stream/token routes directly to remote_gpu (0 calls to fal.ai!)
    fetchSpy.mockClear();
    fetchSpy.mockResolvedValueOnce(
      new globalThis.Response(JSON.stringify({ ok: true, gpuCount: 2 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const tokRes = createResMock();
    await ctrl.mintTryOnStreamToken(
      { sessionId: 'kaggle-sess-1', privacyConsent: true, clothType: 'upper' },
      {
        headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-k1' },
        body: { sessionId: 'kaggle-sess-1', privacyConsent: true, clothType: 'upper' },
        ip: '10.8.0.1',
      } as unknown as BufferedTryOnRequest,
      tokRes.res,
    );
    expect(tokRes.getStatus()).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toBe(
      'https://kaggle-dual-t4-mirror.trycloudflare.com/health',
    );
    const tokBody = TryOnStreamTokenResponseSchema.parse(tokRes.getBody());
    expect(tokBody.ok).toBe(true);
    expect(tokBody.provider).toBe('remote_gpu');
    expect(tokBody.apiKey).toMatch(/^rtk_[a-f0-9]{32}$/);
    expect(JSON.stringify(tokRes.getBody())).not.toContain(
      'Tunnel_Secret_Never_Leak_1122',
    );

    // 3. When liveProviderPref === 'fal_lucy' fails with 403 AND REMOTE_STREAM_VTON_URL is set -> auto-fallback to remote_gpu!
    process.env.TRYON_LIVE_VIDEO_PROVIDER = 'fal_lucy';
    fetchSpy.mockClear();
    fetchSpy
      .mockResolvedValueOnce(
        new globalThis.Response('{"detail":"Exhausted balance"}', {
          status: 403,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new globalThis.Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    const fallbackTokRes = createResMock();
    await ctrl.mintTryOnStreamToken(
      { sessionId: 'kaggle-sess-2', privacyConsent: true },
      {
        headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-k2' },
        body: { sessionId: 'kaggle-sess-2', privacyConsent: true },
        ip: '10.8.0.2',
      } as unknown as BufferedTryOnRequest,
      fallbackTokRes.res,
    );
    expect(fallbackTokRes.getStatus()).toBe(200);
    const fallbackTok = TryOnStreamTokenResponseSchema.parse(
      fallbackTokRes.getBody(),
    );
    expect(fallbackTok.provider).toBe('remote_gpu');

    // 4. When Kaggle tunnel is offline -> returns 503 SELF_HOSTED_OFFLINE_HD with Vietnamese guidance ("Ảnh HD Offline RTX 3050 Ti 0đ")
    process.env.TRYON_LIVE_VIDEO_PROVIDER = 'remote_gpu';
    fetchSpy.mockClear();
    fetchSpy.mockRejectedValueOnce(new Error('Tunnel offline 502'));
    const offlineRes = createResMock();
    await ctrl.mintTryOnStreamToken(
      { sessionId: 'kaggle-sess-3', privacyConsent: true },
      {
        headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-k3' },
        body: { sessionId: 'kaggle-sess-3', privacyConsent: true },
        ip: '10.8.0.3',
      } as unknown as BufferedTryOnRequest,
      offlineRes.res,
    );
    expect(offlineRes.getStatus()).toBe(503);
    const offlineBody = TryOnStreamTokenResponseSchema.parse(offlineRes.getBody());
    expect(offlineBody.ok).toBe(false);
    expect(offlineBody.code).toBe('REMOTE_STREAM_GPU_REQUIRED');
    expect(offlineBody.fallbackMode).toBe('SELF_HOSTED_OFFLINE_HD');
    expect(offlineBody.message).toContain('Ảnh HD Offline RTX 3050 Ti 0đ');
  });

  it('blocks http://127.0.0.1:4029 and http://localhost:4029 in production and enforces 10MB cap + anti-spoofing rate limit on vision-inspect/scan-garment-set', async () => {
    // 1. Production tunnel validator blocks loopback HTTP :4029
    expect(
      validateLiveVideoTunnelUrl('http://127.0.0.1:4029', { nodeEnv: 'production' }).ok,
    ).toBe(false);
    expect(
      validateLiveVideoTunnelUrl('http://localhost:4029', { nodeEnv: 'production' }).ok,
    ).toBe(false);
    expect(
      validateLiveVideoTunnelUrl('https://kaggle-prod-t4.trycloudflare.com', {
        nodeEnv: 'production',
      }).ok,
    ).toBe(true);

    const prodConfig: BffConfig = { ...createMockBffConfig(), nodeEnv: 'production' };
    const prodTunnelCtrl = new AdminLiveVideoTunnelController(prodConfig);
    const operator = makeJwtUser({ roles: [Role.CATALOG_AI_OPERATOR] });
    await expect(
      prodTunnelCtrl.updateLiveVideoTunnel(
        { remoteStreamVtonUrl: 'http://127.0.0.1:4029' },
        { headers: {} } as unknown as Request,
        operator,
      ),
    ).rejects.toMatchObject({ status: 400 });

    // 2. vision-inspect & scan-garment-set reject payloads > 10MB with HTTP 413
    const devConfig: BffConfig = {
      ...createMockBffConfig(),
      nodeEnv: 'development',
      trustProxyCidrs: [],
      allowLoadTestBypass: false,
    };
    const proxy = new HttpProxyService(devConfig);
    const jwtVerifier = {
      verifyRequestOptional: vi.fn().mockResolvedValue(null),
      verifyRequest: vi.fn(),
    } as unknown as JwtVerifierService;
    const tryonCtrl = new StorefrontCommerceTryOnController(devConfig, proxy, jwtVerifier);

    const hugeVisionRes = createResMock();
    await tryonCtrl.inspectTryOnVision(
      { task: 'GARMENT_ANALYZE', imageDataUrl: 'data:image/png;base64,iVBORw0KGgo=' },
      {
        headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-big-1' },
        rawBody: { byteLength: 10 * 1024 * 1024 + 1 } as Buffer,
        socket: { remoteAddress: '198.51.100.11' },
      } as unknown as BufferedTryOnRequest,
      hugeVisionRes.res,
    );
    expect(hugeVisionRes.getStatus()).toBe(413);

    const hugeScanRes = createResMock();
    await tryonCtrl.scanMultiLayerGarmentSet(
      { imageDataUrl: 'data:image/png;base64,iVBORw0KGgo=' },
      {
        headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-big-2' },
        rawBody: { byteLength: 10 * 1024 * 1024 + 512 } as Buffer,
        socket: { remoteAddress: '198.51.100.12' },
      } as unknown as BufferedTryOnRequest,
      hugeScanRes.res,
    );
    expect(hugeScanRes.getStatus()).toBe(413);
  });
});
