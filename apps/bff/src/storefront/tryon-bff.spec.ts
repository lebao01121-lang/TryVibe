import 'reflect-metadata';
import { HttpException, HttpStatus } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DECART_DEFAULT_VTON_MODEL,
  DECART_FREE_SETUP_URL,
  ErrorCode,
  GarmentLayerCategory,
  LiveVideoProviderSchema,
  LookbookGenerateRequestSchema,
  LookbookGenerateResponseSchema,
  ParseMultilayerRequestSchema,
  ParseMultilayerResponseSchema,
  Role,
  TRYON_STREAM_MAX_SECONDS,
  TRYON_ZERO_TRUST_SHIELDS,
  TryOnCapabilitiesSchema,
  TryOnDemandSignalsResponseSchema,
  TryOnMotionClipRequestSchema,
  TryOnMotionClipResponseSchema,
  TryOnProviderTier,
  TryOnSignalType,
  TryOnSignalTypeSchema,
  TryOnStreamAnswerSchema,
  TryOnStreamHotSwapSchema,
  TryOnStreamOfferSchema,
  TryOnStreamTokenRequestSchema,
  TryOnStreamTokenResponseSchema,
  requiresFullBodyFraming,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Response } from 'express';
import type { Server, Socket } from 'socket.io';
import { HttpProxyService } from '../common/http-proxy.service';
import type { BffRedisService } from '../common/redis.service';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import type { AuthenticatedRequest } from '../security/auth-types';
import {
  AdminPortalGuard,
  CustomerAuthGuard,
  JwtAuthGuard,
  PrivacyConsentAndRoomAuthGuard,
  type BufferedTryOnRequest,
} from '../security/guards';
import type { JwtVerifierService } from '../security/jwt-verifier.service';
import {
  RealtimeGateway,
  TRYON_STREAM_HARD_CAP_MS,
} from '../realtime/realtime.gateway';
import { StorefrontCommerceTryOnController, resolveTryOnQualityMode } from './storefront-commerce-tryon.controller';

function createMockBffConfig(): BffConfig {
  return {
    serviceName: '@atelier/bff',
    port: 4000,
    nodeEnv: 'test',
    corsAllowedOrigins: [...DEFAULT_CSRF_ORIGINS],
    csrfAllowedOrigins: [...DEFAULT_CSRF_ORIGINS],
    vtonProvider: 'mock',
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
    ollamaMainModel: 'qwen2.5:3b',
    ollamaFastModel: 'qwen2.5:3b',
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
    internalServiceSecret: 'internal-secret',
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
    email: 'admin@atelier.vn',
    roles: [Role.SUPER_ADMIN],
    permissions: [],
    supplierId: null,
    loyaltyTier: 'MEMBER',
    mfaVerified: true,
    permissionVersion: 1,
    jti: 'jti-001',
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

function createMockSocket(opts: {
  id: string;
  auth?: Record<string, unknown>;
  headers?: Record<string, string>;
}) {
  const join = vi.fn().mockResolvedValue(undefined);
  const emit = vi.fn();
  const roomEmit = vi.fn();
  const to = vi.fn(() => ({ emit: roomEmit }));
  const socket = {
    id: opts.id,
    data: {},
    handshake: {
      auth: opts.auth ?? {},
      headers: opts.headers ?? {},
      address: '127.0.0.1',
    },
    join,
    emit,
    to,
  } as unknown as Socket;
  return { socket, join, emit, to, roomEmit };
}

describe('Stage 2 & Stage 4 Try-On Contracts, BFF Proxies & 0:40 Stream Circuit Breaker', () => {
  const savedDecartEnvKeys = [
    'DECART_API_KEY',
    'DECART_VTON_MODEL',
    'TRYON_LIVE_VIDEO_PROVIDER',
    'TRYON_STREAM_DAILY_LIMIT',
    'TRYON_STREAM_MAX_SECONDS',
  ] as const;

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const key of savedDecartEnvKeys) {
      delete process.env[key];
    }
  });

  it('validates extended Try-On capabilities, multilayer parser, WebRTC stream, Lookbook, and NHAP_AI contracts', () => {
    expect(TRYON_STREAM_MAX_SECONDS).toBe(40);
    expect(TRYON_STREAM_HARD_CAP_MS).toBe(40_000);
    expect(requiresFullBodyFraming(GarmentLayerCategory.AO_DAI)).toBe(true);
    expect(requiresFullBodyFraming(GarmentLayerCategory.OUTERWEAR)).toBe(false);

    const caps = TryOnCapabilitiesSchema.parse({
      activeTier: TryOnProviderTier.TIER2_CLOUD_HD_IMAGE,
      realtimeVideoAvailable: false,
      hdImageVtonAvailable: true,
      activeProviders: ['local_gpu_catvton'],
      requiresPrivacyConsent: true,
      securityShieldsActive: [...TRYON_ZERO_TRUST_SHIELDS],
      localWorkerOnline: true,
      weightsReady: true,
      loraLoaded: false,
      vramFreeMb: 3420,
      gpuName: 'NVIDIA GeForce RTX 3050 Ti Laptop GPU',
      streamVtonAvailable: false,
    });
    expect(caps.streamMaxSeconds).toBe(40);
    expect(caps.localWorkerOnline).toBe(true);
    expect(caps.gpuName).toContain('RTX 3050 Ti');

    expect(
      ParseMultilayerRequestSchema.safeParse({ maxSuggestions: 3 }).success,
    ).toBe(false);
    expect(
      ParseMultilayerRequestSchema.parse({
        imageDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
        maxSuggestions: 3,
      }).maxSuggestions,
    ).toBe(3);

    const parsedLayer = ParseMultilayerResponseSchema.parse({
      ok: true,
      backend: 'segformer_onnx',
      latencyMs: 620,
      layers: [
        {
          layerId: 'layer-1',
          category: 'OUTERWEAR',
          label: 'Áo khoác ngoài',
          dominantColorHex: '#8A2B2B',
          coverageRatio: 0.34,
          confidence: 0.92,
          cropDataUrl: 'data:image/webp;base64,UklGRg==',
          suggestedCatalogProducts: [
            {
              spuId: 'spu-1',
              title: 'Áo Blazer Linen Dáng Suông',
              slug: 'ao-blazer-linen-dang-suong',
              priceVnd: 2_850_000,
              imageUrl: '/images/seasons-vitrine/blazer.webp',
              category: 'OUTERWEAR',
              dominantColorHex: '#EFE6D5',
              similarityScore: 0.89,
              inStock: true,
            },
          ],
        },
      ],
    });
    expect(parsedLayer.layers).toHaveLength(1);

    expect(
      TryOnStreamOfferSchema.safeParse({
        sessionId: 'sess-1',
        sdp: 'v=0\r\n...',
        maxDurationSeconds: 99,
      }).success,
    ).toBe(false);
    expect(
      TryOnStreamAnswerSchema.parse({
        ok: false,
        code: 'REMOTE_STREAM_GPU_REQUIRED',
        fallbackMode: 'SELF_HOSTED_OFFLINE_HD',
      }).streamMaxSeconds,
    ).toBe(40);
    expect(
      TryOnStreamHotSwapSchema.parse({
        sessionId: 'sess-1',
        productId: 'prod-1',
        garmentCategory: 'AO_DAI',
      }).garmentCategory,
    ).toBe('AO_DAI');

    expect(
      LookbookGenerateRequestSchema.parse({
        seasonSlug: 'di-san-ao-dai',
        garmentCategory: 'AO_DAI',
        useTryVibeLora: true,
      }).useTryVibeLora,
    ).toBe(true);
    expect(
      LookbookGenerateResponseSchema.parse({
        ok: true,
        providerUsed: 'local_gpu_catvton',
        loraLoaded: true,
      }).loraLoaded,
    ).toBe(true);

    const demand = TryOnDemandSignalsResponseSchema.parse({
      ok: true,
      generatedAt: new Date().toISOString(),
      draftPrefix: 'NHAP_AI',
      signals: [
        {
          spuId: 'spu-1',
          title: 'Áo Blazer Linen Dáng Suông',
          skuCode: 'AT-AOBLLI-C1-M',
          colorName: 'Kem Ngà',
          size: 'M',
          tryonCount: 38,
          stockQty: 2,
          demandRatio: 19,
          recommendedQty: 30,
          priority: 'CRITICAL',
          draftCode: 'NHAP_AI-AOBLLI-M',
        },
      ],
    });
    expect(demand.draftPrefix).toBe('NHAP_AI');
    expect(demand.signals[0]?.draftCode).toBe('NHAP_AI-AOBLLI-M');
  });

  it('validates, rate-limits, and proxies POST /bff/v1/storefront/tryon/garment/parse-multilayer', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const jwtVerifier = {
      verifyRequestOptional: vi.fn().mockResolvedValue(null),
    } as unknown as JwtVerifierService;
    const ctrl = new StorefrontCommerceTryOnController(config, proxy, jwtVerifier);

    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    // 1. Invalid body rejected 400 without calling upstream
    const badRes = createResMock();
    await ctrl.parseMultilayerGarment(
      { maxSuggestions: 3 },
      { headers: { 'content-type': 'application/json' }, ip: '10.0.0.10' } as unknown as BufferedTryOnRequest,
      badRes.res,
    );
    expect(badRes.getStatus()).toBe(400);
    expect((badRes.getBody() as { error: { code: string } }).error.code).toBe(
      ErrorCode.VALIDATION_ERROR,
    );
    expect(fetchSpy).not.toHaveBeenCalled();

    // 2. Valid JSON proxied to ai-tryon:4009/v1/tryon/garment/parse-multilayer & strips secrets
    fetchSpy.mockImplementation(async () =>
      new globalThis.Response(
        JSON.stringify({
          ok: true,
          backend: 'segformer_onnx',
          latencyMs: 410,
          workerSecret: 'MUST_NEVER_LEAK',
          layers: [
            {
              layerId: 'l1',
              category: 'UPPER',
              label: 'Áo',
              dominantColorHex: '#FBF7EF',
              coverageRatio: 0.41,
              confidence: 0.94,
              cropDataUrl: 'data:image/webp;base64,UklGRg==',
              suggestedCatalogProducts: [],
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    const okRes = createResMock();
    await ctrl.parseMultilayerGarment(
      { imageDataUrl: 'data:image/png;base64,iVBORw0KGgo=', maxSuggestions: 3 },
      { headers: { 'content-type': 'application/json' }, ip: '10.0.0.11' } as unknown as BufferedTryOnRequest,
      okRes.res,
    );
    expect(okRes.getStatus()).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toBe(
      'http://127.0.0.1:4009/v1/tryon/garment/parse-multilayer',
    );
    const okBody = okRes.getBody() as Record<string, unknown>;
    expect(okBody.success).toBe(true);
    expect(okBody.backend).toBe('segformer_onnx');
    expect(okBody.workerSecret).toBeUndefined();

    // 3. Per-IP Try-On rate limit kicks in after 20 requests in 60s window
    for (let i = 0; i < 20; i += 1) {
      const r = createResMock();
      await ctrl.parseMultilayerGarment(
        { imageDataUrl: 'data:image/png;base64,iVBORw0KGgo=' },
        { headers: { 'content-type': 'application/json' }, ip: '10.0.0.99' } as unknown as BufferedTryOnRequest,
        r.res,
      );
      expect(r.getStatus()).toBe(200);
    }
    const limitedRes = createResMock();
    await ctrl.parseMultilayerGarment(
      { imageDataUrl: 'data:image/png;base64,iVBORw0KGgo=' },
      { headers: { 'content-type': 'application/json' }, ip: '10.0.0.99' } as unknown as BufferedTryOnRequest,
      limitedRes.res,
    );
    expect(limitedRes.getStatus()).toBe(429);
    expect((limitedRes.getBody() as { error: { code: string } }).error.code).toBe(
      ErrorCode.RATE_LIMITED,
    );
    expect(limitedRes.getHeader('retry-after')).toBeDefined();
  });

  it('enforces consent, ownership, secret scrubbing, and honest 503 fallback on POST /bff/v1/storefront/tryon/stream/offer', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const jwtVerifier = {
      verifyRequestOptional: vi.fn().mockResolvedValue(null),
    } as unknown as JwtVerifierService;
    const ctrl = new StorefrontCommerceTryOnController(config, proxy, jwtVerifier);

    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    // 1. Missing privacyConsent -> 400 PRIVACY_CONSENT_REQUIRED
    const noConsentRes = createResMock();
    await ctrl.negotiateTryOnStreamOffer(
      { sessionId: 'stream-sess-1', sdp: 'v=0\r\noffer', privacyConsent: false },
      {
        headers: {
          'content-type': 'application/json',
          'x-guest-session-id': 'guest-owner-1',
        },
        body: { sessionId: 'stream-sess-1', sdp: 'v=0\r\noffer', privacyConsent: false },
        ip: '127.0.0.1',
      } as unknown as BufferedTryOnRequest,
      noConsentRes.res,
    );
    expect(noConsentRes.getStatus()).toBe(400);
    expect((noConsentRes.getBody() as { error: { code: string } }).error.code).toBe(
      ErrorCode.PRIVACY_CONSENT_REQUIRED,
    );

    // 2. Cross-user session hijack (Guest A -> Guest B's session) -> 403 FORBIDDEN
    fetchSpy.mockResolvedValueOnce(
      new globalThis.Response(
        JSON.stringify({
          success: true,
          data: { sessionId: 'stream-sess-b', guestSessionId: 'guest-owner-B' },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const hijackRes = createResMock();
    await ctrl.negotiateTryOnStreamOffer(
      { sessionId: 'stream-sess-b', sdp: 'v=0\r\noffer', privacyConsent: true },
      {
        headers: {
          'content-type': 'application/json',
          'x-guest-session-id': 'guest-attacker-A',
        },
        body: { sessionId: 'stream-sess-b', sdp: 'v=0\r\noffer', privacyConsent: true },
        ip: '127.0.0.1',
      } as unknown as BufferedTryOnRequest,
      hijackRes.res,
    );
    expect(hijackRes.getStatus()).toBe(403);
    expect((hijackRes.getBody() as { error: { code: string } }).error.code).toBe(
      ErrorCode.FORBIDDEN,
    );

    // 3. Valid owner -> preserves honest 503 REMOTE_STREAM_GPU_REQUIRED & scrubs worker secrets
    fetchSpy
      .mockResolvedValueOnce(
        new globalThis.Response(
          JSON.stringify({
            success: true,
            data: { sessionId: 'stream-sess-b', guestSessionId: 'guest-owner-B' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new globalThis.Response(
          JSON.stringify({
            ok: false,
            code: 'REMOTE_STREAM_GPU_REQUIRED',
            message: 'Cần GPU rời 16-24 GB VRAM cho WebRTC Live Mirror.',
            fallbackMode: 'SELF_HOSTED_OFFLINE_HD',
            streamMaxSeconds: 40,
            workerSecret: 'TOP_SECRET_WORKER_TOKEN',
            internalSecret: 'TOP_SECRET_INTERNAL',
          }),
          { status: 503, headers: { 'content-type': 'application/json' } },
        ),
      );

    const fallbackRes = createResMock();
    await ctrl.negotiateTryOnStreamOffer(
      { sessionId: 'stream-sess-b', sdp: 'v=0\r\noffer', privacyConsent: true },
      {
        headers: {
          'content-type': 'application/json',
          'x-guest-session-id': 'guest-owner-B',
        },
        body: { sessionId: 'stream-sess-b', sdp: 'v=0\r\noffer', privacyConsent: true },
        ip: '127.0.0.1',
      } as unknown as BufferedTryOnRequest,
      fallbackRes.res,
    );
    expect(fallbackRes.getStatus()).toBe(503);
    const body503 = fallbackRes.getBody() as Record<string, unknown>;
    expect(body503.ok).toBe(false);
    expect(body503.code).toBe('REMOTE_STREAM_GPU_REQUIRED');
    expect(body503.fallbackMode).toBe('SELF_HOSTED_OFFLINE_HD');
    expect(body503.streamMaxSeconds).toBe(40);
    expect(body503.workerSecret).toBeUndefined();
    expect(body503.internalSecret).toBeUndefined();
  });

  it('guards and proxies Admin Lookbook Generate & Demand Signals endpoints', async () => {
    // Verify NestJS guard metadata enforces JwtAuthGuard + AdminPortalGuard
    const lookbookGuards = Reflect.getMetadata(
      '__guards__',
      StorefrontCommerceTryOnController.prototype.generateAdminTryOnLookbook,
    );
    const demandGuards = Reflect.getMetadata(
      '__guards__',
      StorefrontCommerceTryOnController.prototype.getAdminTryOnDemandSignals,
    );
    expect(lookbookGuards).toEqual([JwtAuthGuard, AdminPortalGuard]);
    expect(demandGuards).toEqual([JwtAuthGuard, AdminPortalGuard]);

    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const jwtVerifier = {
      verifyRequestOptional: vi.fn().mockResolvedValue(null),
    } as unknown as JwtVerifierService;
    const ctrl = new StorefrontCommerceTryOnController(config, proxy, jwtVerifier);
    const adminUser = makeJwtUser({ roles: [Role.SUPER_ADMIN] });

    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    // Lookbook generate proxy
    fetchSpy.mockResolvedValueOnce(
      new globalThis.Response(
        JSON.stringify({
          ok: true,
          jobId: 'lb-001',
          providerUsed: 'local_gpu_catvton',
          loraLoaded: true,
          workerSecret: 'DO_NOT_LEAK',
          sanitizedMinioPresignedUrl:
            'http://127.0.0.1:9000/atelier-public/lookbook-001.webp',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const lbRes = createResMock();
    await ctrl.generateAdminTryOnLookbook(
      { seasonSlug: 'di-san-ao-dai', garmentCategory: 'AO_DAI', useTryVibeLora: true },
      { headers: {}, ip: '127.0.0.1' } as unknown as AuthenticatedRequest,
      lbRes.res,
      adminUser,
    );
    expect(lbRes.getStatus()).toBe(200);
    const lbBody = lbRes.getBody() as Record<string, unknown>;
    expect(lbBody.success).toBe(true);
    expect(lbBody.loraLoaded).toBe(true);
    expect(lbBody.workerSecret).toBeUndefined();
    expect(String(fetchSpy.mock.calls[0]?.[0])).toBe(
      'http://127.0.0.1:4009/v1/tryon/lookbook/generate',
    );

    // Demand signals proxy
    fetchSpy.mockResolvedValueOnce(
      new globalThis.Response(
        JSON.stringify({
          ok: true,
          generatedAt: new Date().toISOString(),
          draftPrefix: 'NHAP_AI',
          signals: [
            {
              spuId: 'spu-1',
              title: 'Áo Blazer Linen Dáng Suông',
              skuCode: 'AT-AOBLLI-C1-M',
              colorName: 'Kem Ngà',
              size: 'M',
              tryonCount: 45,
              stockQty: 2,
              demandRatio: 22.5,
              recommendedQty: 30,
              priority: 'CRITICAL',
              draftCode: 'NHAP_AI-AOBLLI-M',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const sigRes = createResMock();
    await ctrl.getAdminTryOnDemandSignals(
      { limit: '10' },
      { headers: {}, ip: '127.0.0.1' } as unknown as AuthenticatedRequest,
      sigRes.res,
      adminUser,
    );
    expect(sigRes.getStatus()).toBe(200);
    const sigBody = sigRes.getBody() as Record<string, unknown>;
    expect(sigBody.success).toBe(true);
    expect(sigBody.draftPrefix).toBe('NHAP_AI');
    expect(String(fetchSpy.mock.calls[1]?.[0])).toBe(
      'http://127.0.0.1:4009/v1/tryon/demand-signals?limit=10',
    );
  });

  it('enforces room ownership & hard 40s server circuit breaker on Socket.io tryon:stream:* handlers', async () => {
    vi.useFakeTimers();

    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const mockRedis = {
      getReplayEventsSafe: vi.fn().mockResolvedValue([]),
      pushReplayEventSafe: vi.fn().mockResolvedValue(false),
    } as unknown as BffRedisService;
    const ownerUser = makeJwtUser({
      sub: '22222222-2222-4222-8222-222222222222',
      email: 'owner@atelier.vn',
      roles: [Role.CUSTOMER],
    });
    const attackerUser = makeJwtUser({
      sub: '33333333-3333-4333-8333-333333333333',
      email: 'attacker@atelier.vn',
      roles: [Role.CUSTOMER],
    });
    const jwtVerifier = {
      verifyAccessToken: vi.fn(async (token: string) => {
        if (token === 'token-owner') return ownerUser;
        if (token === 'token-attacker') return attackerUser;
        throw new Error('invalid');
      }),
    } as unknown as JwtVerifierService;

    const gateway = new RealtimeGateway(config, jwtVerifier, proxy, mockRedis);
    const roomEvents: Array<{ room: string; event: string; payload: unknown }> = [];
    gateway.server = {
      to: vi.fn((room: string) => ({
        emit: vi.fn((event: string, payload: unknown) => {
          roomEvents.push({ room, event, payload });
        }),
      })),
    } as unknown as Server;

    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    // Upstream confirms session belongs to authenticated ownerUser
    const mockOwnerSessionResponse = () =>
      new globalThis.Response(
        JSON.stringify({
          success: true,
          data: {
            sessionId: 'live-sess-40s',
            userId: ownerUser.sub,
            status: 'PROCESSING',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );

    // 1. Unauthenticated / guest-only callers blocked
    const anon = createMockSocket({ id: 'sock-anon' });
    const anonStart = await gateway.handleTryOnStreamStart(anon.socket, {
      sessionId: 'live-sess-40s',
      privacyConsent: true,
    });
    expect(anonStart.ok).toBe(false);
    expect(anonStart.code).toBe('FORBIDDEN');

    const guestOnly = createMockSocket({
      id: 'sock-guest-only',
      auth: { guestSessionId: 'guest-owner-1' },
    });
    const guestStart = await gateway.handleTryOnStreamStart(guestOnly.socket, {
      sessionId: 'live-sess-40s',
      privacyConsent: true,
    });
    expect(guestStart.ok).toBe(false);
    expect(guestStart.code).toBe('FORBIDDEN');

    // 2. Owner missing privacyConsent blocked
    const owner = createMockSocket({
      id: 'sock-owner',
      auth: { token: 'token-owner' },
    });
    const noConsentStart = await gateway.handleTryOnStreamStart(owner.socket, {
      sessionId: 'live-sess-40s',
      privacyConsent: false,
    });
    expect(noConsentStart.ok).toBe(false);
    expect(noConsentStart.code).toBe('PRIVACY_CONSENT_REQUIRED');

    // 3. Owner starts stream -> joins room & arms hard 40s server timer
    fetchSpy.mockResolvedValueOnce(mockOwnerSessionResponse());
    const startAck = await gateway.handleTryOnStreamStart(owner.socket, {
      sessionId: 'live-sess-40s',
      privacyConsent: true,
      maxDurationSeconds: 120, // Server MUST clamp to 40s!
    });
    expect(startAck.ok).toBe(true);
    expect(startAck.room).toBe('tryon:live-sess-40s');
    expect(startAck.streamMaxSeconds).toBe(40);
    expect(startAck.remainingSeconds).toBe(40);
    expect(owner.join).toHaveBeenCalledWith('tryon:live-sess-40s');
    expect(gateway.getActiveTryOnStreamSession('live-sess-40s')).toBeDefined();

    // 4. Different user (attacker) CANNOT hotswap, send ICE, or stop owner's stream!
    const attacker = createMockSocket({
      id: 'sock-attacker',
      auth: { token: 'token-attacker' },
    });
    const hijackHotSwap = await gateway.handleTryOnStreamHotSwap(attacker.socket, {
      sessionId: 'live-sess-40s',
      productId: 'prod-hijack',
    });
    expect(hijackHotSwap.ok).toBe(false);
    expect(hijackHotSwap.code).toBe('FORBIDDEN');

    const hijackStop = await gateway.handleTryOnStreamStop(attacker.socket, {
      sessionId: 'live-sess-40s',
    });
    expect(hijackStop.ok).toBe(false);
    expect(hijackStop.code).toBe('FORBIDDEN');

    // 5. At t=20s, owner sends ICE + Hot-Swap -> succeeds WITHOUT extending 40s timer!
    vi.advanceTimersByTime(20_000);
    const iceAck = await gateway.handleTryOnStreamIce(owner.socket, {
      sessionId: 'live-sess-40s',
      candidate: { candidate: 'candidate:1 1 UDP 123 127.0.0.1 5000 typ host' },
    });
    expect(iceAck.ok).toBe(true);
    expect(iceAck.remainingSeconds).toBe(20);

    const swapAck = await gateway.handleTryOnStreamHotSwap(owner.socket, {
      sessionId: 'live-sess-40s',
      productId: 'prod-ao-dai-1',
      garmentCategory: 'AO_DAI',
    });
    expect(swapAck.ok).toBe(true);
    expect(swapAck.remainingSeconds).toBe(20);

    // 6. Owner sends WebRTC offer when remote GPU unavailable -> honest REMOTE_STREAM_GPU_REQUIRED
    fetchSpy.mockResolvedValueOnce(
      new globalThis.Response(
        JSON.stringify({
          ok: false,
          code: 'REMOTE_STREAM_GPU_REQUIRED',
          message: 'GPU rời chưa kết nối',
          fallbackMode: 'SELF_HOSTED_OFFLINE_HD',
          streamMaxSeconds: 40,
          workerSecret: 'NEVER_LEAK',
        }),
        { status: 503, headers: { 'content-type': 'application/json' } },
      ),
    );
    const offerAck = await gateway.handleTryOnStreamOffer(owner.socket, {
      sessionId: 'live-sess-40s',
      sdp: 'v=0\r\noffer',
    });
    expect(offerAck.ok).toBe(false);
    expect(offerAck.code).toBe('REMOTE_STREAM_GPU_REQUIRED');
    expect(offerAck.fallbackMode).toBe('SELF_HOSTED_OFFLINE_HD');

    // 7. At t=39.9s still active; at t=40.0s hard circuit breaker fires tryon:stream:expired & clears state!
    vi.advanceTimersByTime(19_900);
    expect(gateway.getActiveTryOnStreamSession('live-sess-40s')).toBeDefined();

    vi.advanceTimersByTime(100);
    expect(gateway.getActiveTryOnStreamSession('live-sess-40s')).toBeUndefined();
    const expiredEvt = roomEvents.find((e) => e.event === 'tryon:stream:expired');
    expect(expiredEvt).toBeDefined();
    expect(expiredEvt?.room).toBe('tryon:live-sess-40s');
    expect((expiredEvt?.payload as Record<string, unknown>).reason).toBe(
      'MAX_STREAM_DURATION_EXCEEDED',
    );
    expect((expiredEvt?.payload as Record<string, unknown>).maxStreamSeconds).toBe(40);

    // 8. Manual stop clears timer cleanly and never fires expired
    fetchSpy.mockResolvedValueOnce(
      new globalThis.Response(
        JSON.stringify({
          success: true,
          data: { sessionId: 'live-sess-stop', userId: ownerUser.sub },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    await gateway.handleTryOnStreamStart(owner.socket, {
      sessionId: 'live-sess-stop',
      privacyConsent: true,
    });
    const stopAck = await gateway.handleTryOnStreamStop(owner.socket, {
      sessionId: 'live-sess-stop',
      reason: 'USER_CLOSED_MIRROR',
    });
    expect(stopAck.ok).toBe(true);
    expect(gateway.getActiveTryOnStreamSession('live-sess-stop')).toBeUndefined();

    const expiredBefore = roomEvents.filter((e) => e.event === 'tryon:stream:expired').length;
    vi.advanceTimersByTime(45_000);
    const expiredAfter = roomEvents.filter((e) => e.event === 'tryon:stream:expired').length;
    expect(expiredAfter).toBe(expiredBefore);

    await gateway.onModuleDestroy();
  });

  it('validates Stage 2A LiveVideoProvider & TryOnStreamToken contracts and merges BFF DECART_API_KEY into capabilities', async () => {
    expect(LiveVideoProviderSchema.parse('decart_lucy')).toBe('decart_lucy');
    expect(LiveVideoProviderSchema.parse('remote_gpu')).toBe('remote_gpu');
    expect(LiveVideoProviderSchema.parse('none')).toBe('none');
    expect(LiveVideoProviderSchema.safeParse('unknown').success).toBe(false);

    expect(
      TryOnStreamTokenRequestSchema.parse({
        sessionId: 'live-sess-1',
        privacyConsent: true,
        clothType: 'upper',
      }).privacyConsent,
    ).toBe(true);

    const parsedTokenResp = TryOnStreamTokenResponseSchema.parse({
      ok: true,
      provider: 'decart_lucy',
      model: DECART_DEFAULT_VTON_MODEL,
      apiKey: 'ek_ephemeral_client_token_001',
      expiresAt: '2026-12-01T07:01:00.000Z',
      streamMaxSeconds: 40,
    });
    expect(parsedTokenResp.provider).toBe('decart_lucy');
    expect(parsedTokenResp.streamMaxSeconds).toBe(40);

    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const jwtVerifier = {
      verifyRequestOptional: vi.fn().mockResolvedValue(null),
    } as unknown as JwtVerifierService;
    const ctrl = new StorefrontCommerceTryOnController(config, proxy, jwtVerifier);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    // Upstream ai-tryon has no DECART_API_KEY, but BFF DOES have DECART_API_KEY in root .env
    process.env.DECART_API_KEY = 'sk_master_decart_never_expose_caps_99999';
    process.env.DECART_VTON_MODEL = 'lucy-vton-latest';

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
    expect(capsRes.getStatus()).toBe(200);
    const capsBody = capsRes.getBody() as Record<string, unknown>;
    const parsedCaps = TryOnCapabilitiesSchema.parse(capsBody);
    expect(parsedCaps.streamVtonAvailable).toBe(true);
    expect(parsedCaps.realtimeVideoAvailable).toBe(true);
    expect(parsedCaps.liveVideoProvider).toBe('decart_lucy');
    expect(parsedCaps.liveVideoModel).toBe('lucy-vton-latest');
    expect(parsedCaps.liveVideoFreeSetupUrl).toBe(DECART_FREE_SETUP_URL);
    expect(parsedCaps.activeProviders).toContain('decart_lucy');
    expect(JSON.stringify(capsBody)).not.toContain('sk_master_decart_never_expose_caps_99999');

    // Explicit disable via TRYON_LIVE_VIDEO_PROVIDER=disabled overrides DECART_API_KEY
    process.env.TRYON_LIVE_VIDEO_PROVIDER = 'disabled';
    fetchSpy.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const disabledCapsRes = createResMock();
    await ctrl.getTryOnCapabilities(
      { headers: {}, ip: '127.0.0.1' } as unknown as AuthenticatedRequest,
      disabledCapsRes.res,
    );
    const disabledCaps = TryOnCapabilitiesSchema.parse(disabledCapsRes.getBody());
    expect(disabledCaps.streamVtonAvailable).toBe(false);
    expect(disabledCaps.liveVideoProvider).toBe('none');
  });

  it('enforces consent, fails closed to Local AI 0đ (503 LOCAL_AI_ONLY_MODE) when paid cloud keys are set, prevents master-key leaks, and returns honest 503 when unconfigured', async () => {
    // Guard metadata verifies PrivacyConsentAndRoomAuthGuard is attached
    const tokenGuards = Reflect.getMetadata(
      '__guards__',
      StorefrontCommerceTryOnController.prototype.mintTryOnStreamToken,
    );
    expect(tokenGuards).toEqual([CustomerAuthGuard, PrivacyConsentAndRoomAuthGuard]);

    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const jwtVerifier = {
      verifyRequestOptional: vi.fn().mockResolvedValue(null),
    } as unknown as JwtVerifierService;
    const ctrl = new StorefrontCommerceTryOnController(config, proxy, jwtVerifier);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    // 1. Consent enforcement -> 400 PRIVACY_CONSENT_REQUIRED without calling upstream
    const noConsentRes = createResMock();
    await ctrl.mintTryOnStreamToken(
      { sessionId: 'live-1', privacyConsent: false, clothType: 'upper' },
      {
        headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-token-1' },
        body: { sessionId: 'live-1', privacyConsent: false, clothType: 'upper' },
        ip: '10.0.1.10',
      } as unknown as BufferedTryOnRequest,
      noConsentRes.res,
    );
    expect(noConsentRes.getStatus()).toBe(400);
    expect((noConsentRes.getBody() as { error: { code: string } }).error.code).toBe(
      ErrorCode.PRIVACY_CONSENT_REQUIRED,
    );
    expect(fetchSpy).not.toHaveBeenCalled();

    // 2. Honest 503 DECART_API_KEY_NOT_CONFIGURED when unconfigured on BFF & upstream ai-tryon
    delete process.env.DECART_API_KEY;
    fetchSpy.mockResolvedValueOnce(
      new globalThis.Response(
        JSON.stringify({
          ok: false,
          provider: 'none',
          code: 'DECART_API_KEY_NOT_CONFIGURED',
          freeSetupUrl: DECART_FREE_SETUP_URL,
          fallbackMode: 'SELF_HOSTED_OFFLINE_HD',
          streamMaxSeconds: 40,
          message: 'DECART_API_KEY chưa được cấu hình.',
          workerSecret: 'MUST_BE_SCRUBBED',
        }),
        { status: 503, headers: { 'content-type': 'application/json' } },
      ),
    );
    const unconfRes = createResMock();
    await ctrl.mintTryOnStreamToken(
      { sessionId: 'live-2', privacyConsent: true },
      {
        headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-unconf' },
        body: { sessionId: 'live-2', privacyConsent: true },
        ip: '10.0.1.11',
      } as unknown as BufferedTryOnRequest,
      unconfRes.res,
    );
    expect(unconfRes.getStatus()).toBe(503);
    const unconfBody = unconfRes.getBody() as Record<string, unknown>;
    const parsedUnconf = TryOnStreamTokenResponseSchema.parse(unconfBody);
    expect(parsedUnconf.ok).toBe(false);
    expect(parsedUnconf.provider).toBe('none');
    expect(parsedUnconf.code).toBe('DECART_API_KEY_NOT_CONFIGURED');
    expect(parsedUnconf.freeSetupUrl).toBe(DECART_FREE_SETUP_URL);
    expect(parsedUnconf.fallbackMode).toBe('SELF_HOSTED_OFFLINE_HD');
    expect(parsedUnconf.streamMaxSeconds).toBe(40);
    expect(JSON.stringify(unconfBody)).not.toContain('MUST_BE_SCRUBBED');

    // 3. Strict Local AI 0đ fail-closed: even if DECART_API_KEY is present in env,
    // BFF returns 503 LOCAL_AI_ONLY_MODE with 0 paid cloud calls and 0 master-key leakage.
    const MASTER_SECRET = 'sk_decart_MASTER_SECRET_KEY_DO_NOT_LEAK_777';
    process.env.DECART_API_KEY = MASTER_SECRET;
    process.env.TRYON_STREAM_DAILY_LIMIT = '2';
    fetchSpy.mockClear();

    const localOnlyRes = createResMock();
    await ctrl.mintTryOnStreamToken(
      { sessionId: 'live-local-only-1', privacyConsent: true, clothType: 'upper' },
      {
        headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-local-only' },
        body: { sessionId: 'live-local-only-1', privacyConsent: true, clothType: 'upper' },
        ip: '10.0.1.20',
      } as unknown as BufferedTryOnRequest,
      localOnlyRes.res,
    );
    expect(localOnlyRes.getStatus()).toBe(503);
    expect(localOnlyRes.getHeader('cache-control')).toBe('no-store');
    expect(fetchSpy).not.toHaveBeenCalled();
    const localOnlyBody = localOnlyRes.getBody() as Record<string, unknown>;
    const parsedLocalOnly = TryOnStreamTokenResponseSchema.parse(localOnlyBody);
    expect(parsedLocalOnly.ok).toBe(false);
    expect(parsedLocalOnly.provider).toBe('none');
    expect(parsedLocalOnly.code).toBe('LOCAL_AI_ONLY_MODE');
    expect(parsedLocalOnly.fallbackMode).toBe('SELF_HOSTED_OFFLINE_HD');
    expect(parsedLocalOnly.streamMaxSeconds).toBe(40);
    expect(JSON.stringify(localOnlyBody)).not.toContain(MASTER_SECRET);

    // 4. Same strict Local AI 0đ fail-closed guarantee for FAL_KEY when liveProviderPref=fal_lucy
    delete process.env.DECART_API_KEY;
    const FAL_SECRET = 'fal_MASTER_SECRET_DO_NOT_LEAK_888';
    process.env.FAL_KEY = FAL_SECRET;
    process.env.TRYON_LIVE_VIDEO_PROVIDER = 'fal_lucy';
    try {
      const falBlockedRes = createResMock();
      await ctrl.mintTryOnStreamToken(
        { sessionId: 'live-local-only-2', privacyConsent: true },
        {
          headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-fal-block' },
          body: { sessionId: 'live-local-only-2', privacyConsent: true },
          ip: '10.0.1.30',
        } as unknown as BufferedTryOnRequest,
        falBlockedRes.res,
      );
      expect(falBlockedRes.getStatus()).toBe(503);
      expect(fetchSpy).not.toHaveBeenCalled();
      const falBlockedBody = falBlockedRes.getBody() as Record<string, unknown>;
      expect(falBlockedBody.code).toBe('LOCAL_AI_ONLY_MODE');
      expect(falBlockedBody.fallbackMode).toBe('SELF_HOSTED_OFFLINE_HD');
      expect(JSON.stringify(falBlockedBody)).not.toContain(FAL_SECRET);
    } finally {
      delete process.env.FAL_KEY;
      delete process.env.TRYON_LIVE_VIDEO_PROVIDER;
    }
  });

  it('validates Stage 4 LIVE_VIDEO signal contracts & guards POST /bff/v1/storefront/tryon/stream/motion-clip', async () => {
    expect(TryOnSignalType.LIVE_VIDEO_HOTSWAP).toBe('LIVE_VIDEO_HOTSWAP');
    expect(TryOnSignalType.LIVE_VIDEO_SNAPSHOT).toBe('LIVE_VIDEO_SNAPSHOT');
    expect(TryOnSignalTypeSchema.parse('LIVE_VIDEO_HOTSWAP')).toBe('LIVE_VIDEO_HOTSWAP');
    expect(TryOnSignalTypeSchema.parse('LIVE_VIDEO_SNAPSHOT')).toBe('LIVE_VIDEO_SNAPSHOT');

    expect(
      TryOnMotionClipRequestSchema.safeParse({
        privacyConsent: true,
        framesB64: ['ZmFrZQ=='],
        garmentImageB64: 'ZmFrZQ==',
        engine: 'catv2ton',
      }).success,
    ).toBe(true);
    expect(
      TryOnMotionClipResponseSchema.parse({
        ok: true,
        engine: 'catv2ton',
        mimeType: 'video/mp4',
        clipB64: 'AAAAGGZ0eXBtcDQy',
        frameCount: 48,
      }).mimeType,
    ).toBe('video/mp4');

    // Verify NestJS guard enforces PrivacyConsentAndRoomAuthGuard
    const clipGuards = Reflect.getMetadata(
      '__guards__',
      StorefrontCommerceTryOnController.prototype.generateTryOnMotionClip,
    );
    expect(clipGuards).toEqual([CustomerAuthGuard, PrivacyConsentAndRoomAuthGuard]);

    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const jwtVerifier = {
      verifyRequestOptional: vi.fn().mockResolvedValue(null),
    } as unknown as JwtVerifierService;
    const ctrl = new StorefrontCommerceTryOnController(config, proxy, jwtVerifier);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    // 1. Missing privacyConsent -> 400 PRIVACY_CONSENT_REQUIRED
    const noConsentRes = createResMock();
    await ctrl.generateTryOnMotionClip(
      {
        privacyConsent: false,
        framesB64: ['ZmFrZQ=='],
        garmentImageB64: 'ZmFrZQ==',
      },
      {
        headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-clip-1' },
        body: { privacyConsent: false, framesB64: ['ZmFrZQ=='], garmentImageB64: 'ZmFrZQ==' },
        ip: '10.0.2.1',
      } as unknown as BufferedTryOnRequest,
      noConsentRes.res,
    );
    expect(noConsentRes.getStatus()).toBe(400);
    expect((noConsentRes.getBody() as { error: { code: string } }).error.code).toBe(
      ErrorCode.PRIVACY_CONSENT_REQUIRED,
    );

    // 2. Honest 503 REMOTE_STREAM_GPU_REQUIRED preserved & secrets scrubbed
    fetchSpy.mockResolvedValueOnce(
      new globalThis.Response(
        JSON.stringify({
          ok: false,
          code: 'REMOTE_STREAM_GPU_REQUIRED',
          message: 'Cần GPU rời 24GB+ VRAM (REMOTE_STREAM_VTON_URL).',
          fallbackMode: 'SELF_HOSTED_OFFLINE_HD',
          workerSecret: 'NEVER_LEAK_CLIP_SECRET',
        }),
        { status: 503, headers: { 'content-type': 'application/json' } },
      ),
    );
    const res503 = createResMock();
    await ctrl.generateTryOnMotionClip(
      {
        privacyConsent: true,
        framesB64: ['ZmFrZQ=='],
        garmentImageB64: 'ZmFrZQ==',
        engine: 'magic_tryon',
      },
      {
        headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-clip-1' },
        body: {
          privacyConsent: true,
          framesB64: ['ZmFrZQ=='],
          garmentImageB64: 'ZmFrZQ==',
          engine: 'magic_tryon',
        },
        ip: '10.0.2.2',
      } as unknown as BufferedTryOnRequest,
      res503.res,
    );
    expect(res503.getStatus()).toBe(503);
    const body503 = res503.getBody() as Record<string, unknown>;
    expect(body503.code).toBe('REMOTE_STREAM_GPU_REQUIRED');
    expect(body503.workerSecret).toBeUndefined();
    expect(String(fetchSpy.mock.calls[0]?.[0])).toBe(
      'http://127.0.0.1:4009/v1/tryon/stream/motion-clip',
    );

    // 3. Valid remote GPU proxy -> 200 OK with clipB64 & secret scrubbed
    fetchSpy
      .mockResolvedValueOnce(
        new globalThis.Response(
          JSON.stringify({
            success: true,
            data: { sessionId: 'clip-sess-1', guestSessionId: 'guest-clip-1' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new globalThis.Response(
          JSON.stringify({
            ok: true,
            sessionId: 'clip-sess-1',
            engine: 'catv2ton',
            mimeType: 'video/mp4',
            clipB64: 'AAAAGGZ0eXBtcDQy',
            frameCount: 48,
            workerSecret: 'MUST_BE_STRIPPED',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    const okRes = createResMock();
    await ctrl.generateTryOnMotionClip(
      {
        sessionId: 'clip-sess-1',
        privacyConsent: true,
        framesB64: ['ZmFrZQ=='],
        garmentImageB64: 'ZmFrZQ==',
        engine: 'catv2ton',
      },
      {
        headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-clip-1' },
        body: {
          sessionId: 'clip-sess-1',
          privacyConsent: true,
          framesB64: ['ZmFrZQ=='],
          garmentImageB64: 'ZmFrZQ==',
          engine: 'catv2ton',
        },
        ip: '10.0.2.3',
      } as unknown as BufferedTryOnRequest,
      okRes.res,
    );
    expect(okRes.getStatus()).toBe(200);
    const okBody = okRes.getBody() as Record<string, unknown>;
    expect(okBody.ok).toBe(true);
    expect(okBody.clipB64).toBe('AAAAGGZ0eXBtcDQy');
    expect(okBody.workerSecret).toBeUndefined();
  });

  it('proxies POST /bff/v1/storefront/tryon/garment/scan & /extract-fitted-layer with 12MB cap, guest headers & secret scrubbing', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const jwtVerifier = {
      verifyRequestOptional: vi.fn().mockResolvedValue(null),
      verifyRequest: vi.fn(),
    } as unknown as JwtVerifierService;
    const ctrl = new StorefrontCommerceTryOnController(config, proxy, jwtVerifier);

    // 1. Missing imageBase64 -> 400 VALIDATION_ERROR
    const badScanRes = createResMock();
    await ctrl.scanGarment(
      { imageBase64: '', hintSlot: 'upper' },
      {
        headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-scan-1' },
        ip: '10.0.4.1',
      } as unknown as BufferedTryOnRequest,
      badScanRes.res,
    );
    expect(badScanRes.getStatus()).toBe(400);

    // 2. Payload > 12MB -> 413
    const hugeScanRes = createResMock();
    await ctrl.scanGarment(
      { imageBase64: 'iVBORw0KGgo=' },
      {
        headers: { 'content-type': 'application/json' },
        rawBody: { byteLength: 13 * 1024 * 1024 } as Buffer,
        ip: '10.0.4.2',
      } as unknown as BufferedTryOnRequest,
      hugeScanRes.res,
    );
    expect(hugeScanRes.getStatus()).toBe(413);

    // 3. Valid /tryon/garment/scan -> forwards to :4009/v1/tryon/garment/scan & wraps response envelope
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new globalThis.Response(
        JSON.stringify({
          success: true,
          garmentRgbaDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
          garmentStudioDataUrl: 'data:image/webp;base64,UklGRg==',
          detectedSlot: 'upper',
          sleeveStyle: 'short_sleeve',
          sharpnessScore: 88.2,
          coverageRatio: 0.34,
          garmentBounds: { x0: 0.07, y0: 0.06, x1: 0.93, y1: 0.94 },
          data: {
            garmentRgbaDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
            garmentStudioDataUrl: 'data:image/webp;base64,UklGRg==',
            detectedSlot: 'upper',
            sleeveStyle: 'short_sleeve',
            sharpnessScore: 88.2,
            coverageRatio: 0.34,
            garmentBounds: { x0: 0.07, y0: 0.06, x1: 0.93, y1: 0.94 },
            workerSecret: 'DO_NOT_LEAK',
          },
          error: null,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    const okScanRes = createResMock();
    await ctrl.scanGarment(
      { imageBase64: 'data:image/png;base64,iVBORw0KGgo=', hintSlot: 'upper' },
      {
        headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-scan-1' },
        ip: '10.0.4.3',
      } as unknown as BufferedTryOnRequest,
      okScanRes.res,
    );
    expect(okScanRes.getStatus()).toBe(200);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toBe(
      'http://127.0.0.1:4009/v1/tryon/garment/scan',
    );
    const scanBody = okScanRes.getBody() as Record<string, unknown>;
    const scanData = scanBody.data as Record<string, unknown>;
    expect(scanData.garmentRgbaDataUrl).toBe('data:image/png;base64,iVBORw0KGgo=');
    expect(scanData.detectedSlot).toBe('upper');
    expect(scanData.workerSecret).toBeUndefined();

    // 4. Valid /tryon/garment/extract-fitted-layer -> forwards to :4009/v1/tryon/garment/extract-fitted-layer
    fetchSpy.mockResolvedValueOnce(
      new globalThis.Response(
        JSON.stringify({
          success: true,
          fittedRgbaDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
          detectedSlot: 'onePiece',
          sleeveStyle: 'sleeveless',
          coverageRatio: 0.29,
          garmentBounds: { x0: 0.16, y0: 0.22, x1: 0.74, y1: 0.92 },
          data: {
            fittedRgbaDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
            detectedSlot: 'onePiece',
            sleeveStyle: 'sleeveless',
            coverageRatio: 0.29,
            garmentBounds: { x0: 0.16, y0: 0.22, x1: 0.74, y1: 0.92 },
          },
          error: null,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const okFitRes = createResMock();
    await ctrl.extractFittedGarmentLayer(
      { imageBase64: 'data:image/webp;base64,UklGRg==', slot: 'onePiece' },
      {
        headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-scan-1' },
        ip: '10.0.4.4',
      } as unknown as BufferedTryOnRequest,
      okFitRes.res,
    );
    expect(okFitRes.getStatus()).toBe(200);
    expect(String(fetchSpy.mock.calls[1]?.[0])).toBe(
      'http://127.0.0.1:4009/v1/tryon/garment/extract-fitted-layer',
    );
    const fitData = (okFitRes.getBody() as Record<string, unknown>).data as Record<string, unknown>;
    expect(fitData.fittedRgbaDataUrl).toBe('data:image/png;base64,iVBORw0KGgo=');
    expect(fitData.detectedSlot).toBe('onePiece');
  });

  it('proxies POST /bff/v1/storefront/tryon/animate-still with 12MB cap, internal secret, 45s timeout & secret scrubbing', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const jwtVerifier = {
      verifyRequestOptional: vi.fn().mockResolvedValue(null),
      verifyRequest: vi.fn(),
    } as unknown as JwtVerifierService;
    const ctrl = new StorefrontCommerceTryOnController(config, proxy, jwtVerifier);

    // 1. Missing imageBase64 -> 400 VALIDATION_ERROR
    const badImgRes = createResMock();
    await ctrl.animateStillMotionReel(
      { imageBase64: '', preset: 'editorial_sway' },
      {
        headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-motion-1' },
        ip: '10.0.5.1',
      } as unknown as BufferedTryOnRequest,
      badImgRes.res,
    );
    expect(badImgRes.getStatus()).toBe(400);

    // 2. Invalid preset -> 400 VALIDATION_ERROR
    const badPresetRes = createResMock();
    await ctrl.animateStillMotionReel(
      { imageBase64: 'data:image/webp;base64,UklGRg==', preset: 'unknown_orbit' },
      {
        headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-motion-1' },
        ip: '10.0.5.2',
      } as unknown as BufferedTryOnRequest,
      badPresetRes.res,
    );
    expect(badPresetRes.getStatus()).toBe(400);

    // 3. Payload > 12MB -> 413
    const hugeRes = createResMock();
    await ctrl.animateStillMotionReel(
      { imageBase64: 'data:image/webp;base64,UklGRg==', preset: 'runway_zoom' },
      {
        headers: { 'content-type': 'application/json' },
        rawBody: { byteLength: 13 * 1024 * 1024 } as Buffer,
        ip: '10.0.5.3',
      } as unknown as BufferedTryOnRequest,
      hugeRes.res,
    );
    expect(hugeRes.getStatus()).toBe(413);

    // 4. Valid request -> forwards to :4009/v1/tryon/animate-still with x-internal-secret
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new globalThis.Response(
        JSON.stringify({
          success: true,
          ok: true,
          motionDataUrl: 'data:image/webp;base64,UklGRh4AAABXRUJQ',
          contentType: 'image/webp',
          format: 'webp',
          width: 576,
          height: 768,
          frameCount: 54,
          fps: 18,
          durationSeconds: 3.0,
          preset: 'gentle_breeze',
          depthBackend: 'segformer_silhouette_2_5d',
          latencyMs: 1180,
          zeroPiiRamOnly: true,
          workerSecret: 'MUST_BE_SCRUBBED',
          data: {
            ok: true,
            motionDataUrl: 'data:image/webp;base64,UklGRh4AAABXRUJQ',
            contentType: 'image/webp',
            format: 'webp',
            width: 576,
            height: 768,
            frameCount: 54,
            fps: 18,
            durationSeconds: 3.0,
            preset: 'gentle_breeze',
            depthBackend: 'segformer_silhouette_2_5d',
            latencyMs: 1180,
            zeroPiiRamOnly: true,
            workerSecret: 'MUST_BE_SCRUBBED',
          },
          error: null,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    const okRes = createResMock();
    await ctrl.animateStillMotionReel(
      {
        imageBase64: 'data:image/webp;base64,UklGRg==',
        clothType: 'ao_dai',
        preset: 'gentle_breeze',
        durationSeconds: 3.0,
        fps: 18,
        outputFormat: 'webp',
      },
      {
        headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-motion-1' },
        ip: '10.0.5.4',
      } as unknown as BufferedTryOnRequest,
      okRes.res,
    );
    expect(okRes.getStatus()).toBe(200);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toBe(
      'http://127.0.0.1:4009/v1/tryon/animate-still',
    );
    const sentHeaders = fetchSpy.mock.calls[0]?.[1]?.headers as Headers;
    expect(sentHeaders.get('x-internal-secret')).toBe(config.internalServiceSecret);
    const body = okRes.getBody() as Record<string, unknown>;
    const data = body.data as Record<string, unknown>;
    expect(data.motionDataUrl).toBe('data:image/webp;base64,UklGRh4AAABXRUJQ');
    expect(data.preset).toBe('gentle_breeze');
    expect(data.zeroPiiRamOnly).toBe(true);
    expect(data.workerSecret).toBeUndefined();
  });

  it('passes through Stage 2B mode, motionPrompt, 95s timeout on animate-still and cloudI2vReady on capabilities', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const jwtVerifier = {
      verifyRequestOptional: vi.fn().mockResolvedValue(null),
      verifyRequest: vi.fn(),
    } as unknown as JwtVerifierService;
    const ctrl = new StorefrontCommerceTryOnController(config, proxy, jwtVerifier);

    // 1. Capabilities passes through cloudI2vReady=true from ai-tryon
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new globalThis.Response(
        JSON.stringify({
          success: true,
          data: {
            activeTier: TryOnProviderTier.TIER3_REALTIME_VIDEO_WEBRTC,
            realtimeVideoAvailable: true,
            hdImageVtonAvailable: true,
            activeProviders: ['SELF_HOSTED_CATVTON_LOCAL', 'remote_stream_vton'],
            maxStreamSeconds: 40,
            streamMaxSeconds: 40,
            streamVtonAvailable: true,
            liveVideoProvider: 'remote_gpu',
            retentionSeconds: 900,
            requiresPrivacyConsent: true,
            securityShieldsActive: ['VerifiedEndpointAllowlist'],
            localWorkerOnline: true,
            weightsReady: true,
            offlineMotionReelReady: true,
            cloudI2vReady: true,
          },
          error: null,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const capsRes = createResMock();
    await ctrl.getTryOnCapabilities(
      { headers: { 'x-guest-session-id': 'guest-stage2b-1' }, ip: '10.0.6.1' } as unknown as AuthenticatedRequest,
      capsRes.res,
    );
    expect(capsRes.getStatus()).toBe(200);
    const capsBody = capsRes.getBody() as Record<string, unknown>;
    expect(capsBody.cloudI2vReady).toBe(true);
    expect((capsBody.data as Record<string, unknown>).cloudI2vReady).toBe(true);

    // 2. Invalid mode -> 400
    const badModeRes = createResMock();
    await ctrl.animateStillMotionReel(
      { imageBase64: 'data:image/webp;base64,UklGRg==', mode: 'invalid_engine' },
      { headers: { 'content-type': 'application/json' }, ip: '10.0.6.2' } as unknown as BufferedTryOnRequest,
      badModeRes.res,
    );
    expect(badModeRes.getStatus()).toBe(400);

    // 3. mode='cloud_i2v' forwards mode, motionPrompt, outputFormat='mp4' with 95_000ms timeout
    const proxySpy = vi.spyOn(proxy, 'request').mockResolvedValueOnce({
      ok: true,
      status: 200,
      contentType: 'application/json',
      setCookies: [],
      correlationId: 'corr-stage2b-i2v',
      isJson: true,
      body: {
        ok: true,
        motionDataUrl: 'data:video/mp4;base64,AAAAIGZ0eXBpc29t',
        contentType: 'video/mp4',
        format: 'mp4',
        width: 576,
        height: 768,
        frameCount: 36,
        fps: 12,
        durationSeconds: 3.0,
        engine: 'CLOUD_NEURAL_I2V_SVD_XT',
        mode: 'cloud_i2v',
        zeroPiiRamOnly: true,
      },
    } as unknown as Awaited<ReturnType<HttpProxyService['request']>>);
    const cloudRes = createResMock();
    await ctrl.animateStillMotionReel(
      {
        imageBase64: 'data:image/webp;base64,UklGRg==',
        clothType: 'ao_dai',
        mode: 'cloud_i2v',
        motionPrompt: 'runway turn with flowing silk hem',
        durationSeconds: 3.0,
        fps: 12,
        outputFormat: 'mp4',
      },
      { headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-stage2b-1' }, ip: '10.0.6.3' } as unknown as BufferedTryOnRequest,
      cloudRes.res,
    );
    expect(cloudRes.getStatus()).toBe(200);
    expect(proxySpy).toHaveBeenCalledTimes(1);
    const reqArg = proxySpy.mock.calls[0]?.[0];
    expect(reqArg?.timeoutMs).toBe(95_000);
    expect(reqArg?.body).toMatchObject({
      mode: 'cloud_i2v',
      motionPrompt: 'runway turn with flowing silk hem',
      outputFormat: 'mp4',
      fps: 12,
    });
    const cloudBody = cloudRes.getBody() as Record<string, unknown>;
    expect((cloudBody.data as Record<string, unknown>).contentType).toBe('video/mp4');
  });

  it('streams a result picture as the verified caller, uncached, and passes a refusal through', async () => {
    expect(
      Reflect.getMetadata('__guards__', StorefrontCommerceTryOnController.prototype.getTryOnJobImage),
    ).toEqual([CustomerAuthGuard]);

    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const owner = makeJwtUser({ roles: [Role.CUSTOMER] });
    const jwtVerifier = {
      verifyRequestOptional: vi.fn().mockResolvedValue(owner),
    } as unknown as JwtVerifierService;
    const ctrl = new StorefrontCommerceTryOnController(config, proxy, jwtVerifier);
    const makeReq = () =>
      ({ headers: { 'x-user-id': 'spoofed' }, ip: '127.0.0.1' }) as unknown as AuthenticatedRequest;

    const picture = Buffer.from([0x52, 0x49, 0x46, 0x46, 0xff, 0x00]);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new globalThis.Response(picture, {
        status: 200,
        headers: { 'content-type': 'image/webp' },
      }),
    );
    const okRes = createResMock();
    await ctrl.getTryOnJobImage('job/1', makeReq(), okRes.res);
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(String(url)).toBe('http://127.0.0.1:4009/v1/tryon/jobs/job%2F1/image');
    expect(new Headers(init?.headers).get('x-user-id')).toBe(owner.sub);
    expect(okRes.getStatus()).toBe(200);
    expect(okRes.getBody()).toEqual(picture);
    expect(okRes.getHeader('cache-control')).toBe('private, no-store');

    fetchSpy.mockResolvedValueOnce(
      new globalThis.Response(JSON.stringify({ success: false, error: { code: 'FORBIDDEN' } }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const deniedRes = createResMock();
    await ctrl.getTryOnJobImage('job-2', makeReq(), deniedRes.res);
    expect(deniedRes.getStatus()).toBe(403);
  });

  it('differentiates 504 UPSTREAM_TIMEOUT from 503 DEPENDENCY_UNAVAILABLE in HttpProxyService', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);

    const timeoutVariants: Error[] = [
      Object.assign(new Error('aborted'), { name: 'AbortError' }),
      Object.assign(new Error('timed out'), { name: 'TimeoutError' }),
      Object.assign(new Error('headers timeout'), {
        cause: { code: 'UND_ERR_HEADERS_TIMEOUT' },
      }),
      Object.assign(new Error('body timeout'), {
        cause: { code: 'UND_ERR_BODY_TIMEOUT' },
      }),
    ];

    for (const err of timeoutVariants) {
      vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(err);
      const res = await proxy.request({
        method: 'GET',
        url: 'http://127.0.0.1:4009/v1/tryon/jobs/job-timeout-check',
      });
      expect(res.status).toBe(504);
      expect(res.ok).toBe(false);
      expect((res.body as { error: { code: string } }).error.code).toBe('UPSTREAM_TIMEOUT');
    }

    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(
      Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }),
    );
    const offlineRes = await proxy.request({
      method: 'POST',
      url: 'http://127.0.0.1:4009/v1/tryon/synthesize',
      body: { privacyConsent: true },
    });
    expect(offlineRes.status).toBe(503);
    expect(offlineRes.ok).toBe(false);
    expect((offlineRes.body as { error: { code: string } }).error.code).toBe(
      ErrorCode.DEPENDENCY_UNAVAILABLE,
    );
  });

  it('aligns try-on controller timeouts and preserves distinct 504/503/500 error codes from ai-tryon', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const jwtVerifier = {
      verifyRequestOptional: vi.fn().mockResolvedValue(null),
    } as unknown as JwtVerifierService;
    const ctrl = new StorefrontCommerceTryOnController(config, proxy, jwtVerifier);
    const adminUser = makeJwtUser({ roles: [Role.SUPER_ADMIN] });

    const synthReq = {
      headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-err-1' },
      body: {
        privacyConsent: true,
        personFrameHash: 'hash-1',
        lightingPreset: 'atelier',
        garments: [{ productId: 'p1', variantId: 'v1', slot: 'upper' }],
      },
      ip: '127.0.0.1',
    } as unknown as BufferedTryOnRequest;

    // 1. Verify exact aligned timeouts across synthesize, lookbook, job status, and cancel
    const proxySpy = vi.spyOn(proxy, 'request').mockResolvedValue({
      ok: true,
      status: 200,
      rawText: '{}',
      contentType: 'application/json',
      setCookies: [],
      body: { success: true, data: { ok: true } },
    });

    await ctrl.synthesizeTryOn(synthReq.body, synthReq, createResMock().res);
    expect(proxySpy.mock.calls[0]?.[0]?.timeoutMs).toBe(165_000);

    await ctrl.generateAdminTryOnLookbook(
      { seasonSlug: 'di-san-ao-dai', garmentCategory: 'AO_DAI', useTryVibeLora: true },
      { headers: {}, ip: '127.0.0.1' } as unknown as AuthenticatedRequest,
      createResMock().res,
      adminUser,
    );
    expect(proxySpy.mock.calls[1]?.[0]?.timeoutMs).toBe(165_000);

    await ctrl.getTryOnJob(
      'job-status-1',
      { headers: { 'x-guest-session-id': 'guest-err-1' }, ip: '127.0.0.1' } as unknown as AuthenticatedRequest,
      createResMock().res,
    );
    expect(proxySpy.mock.calls[2]?.[0]?.timeoutMs).toBe(15_000);

    await ctrl.cancelTryOnJob(
      'job-status-1',
      {},
      { headers: { 'x-guest-session-id': 'guest-err-1' }, ip: '127.0.0.1' } as unknown as AuthenticatedRequest,
      createResMock().res,
    );
    expect(proxySpy.mock.calls[3]?.[0]?.timeoutMs).toBe(10_000);
    proxySpy.mockRestore();

    // 2. Preserve distinct error codes & statuses from :4009 without collapsing into DEPENDENCY_UNAVAILABLE
    const distinctUpstreamErrors = [
      { status: 504, code: 'LOCAL_VTON_TIMEOUT' },
      { status: 503, code: 'LOCAL_VTON_WORKER_BUSY' },
      { status: 503, code: 'LOCAL_VTON_CIRCUIT_OPEN' },
      { status: 500, code: 'LOCAL_VTON_INFERENCE_FAILED' },
    ] as const;

    for (const item of distinctUpstreamErrors) {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new globalThis.Response(
          JSON.stringify({
            success: false,
            code: item.code,
            errorCode: item.code,
            data: null,
            error: { code: item.code, message: `Upstream ${item.code}` },
            meta: { service: 'ai-tryon', timestamp: new Date().toISOString() },
          }),
          { status: item.status, headers: { 'content-type': 'application/json' } },
        ),
      );
      const r = createResMock();
      await ctrl.synthesizeTryOn(synthReq.body, synthReq, r.res);
      expect(r.getStatus()).toBe(item.status);
      const body = r.getBody() as { code?: string; error?: { code?: string } };
      expect(body.error?.code).toBe(item.code);
      expect(body.code).toBe(item.code);
    }

    // 3. BFF proxy timeout -> 504 UPSTREAM_TIMEOUT (NOT 503 DEPENDENCY_UNAVAILABLE!)
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(
      Object.assign(new Error('request timed out'), { name: 'AbortError' }),
    );
    const timeoutRes = createResMock();
    await ctrl.synthesizeTryOn(synthReq.body, synthReq, timeoutRes.res);
    expect(timeoutRes.getStatus()).toBe(504);
    expect((timeoutRes.getBody() as { error: { code: string } }).error.code).toBe(
      'UPSTREAM_TIMEOUT',
    );

    // 4. Genuine connection failure -> 503 DEPENDENCY_UNAVAILABLE
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    const offlineRes = createResMock();
    await ctrl.synthesizeTryOn(synthReq.body, synthReq, offlineRes.res);
    expect(offlineRes.getStatus()).toBe(503);
    expect((offlineRes.getBody() as { error: { code: string } }).error.code).toBe(
      ErrorCode.DEPENDENCY_UNAVAILABLE,
    );
  });

  it('forwards qualityMode fast|hd to ai-tryon, rejects other values, and only alters the fallback cache key for fast', async () => {
    expect(resolveTryOnQualityMode({})).toEqual({ ok: true, value: undefined });
    expect(resolveTryOnQualityMode({ qualityMode: ' FAST ' })).toEqual({ ok: true, value: 'fast' });
    expect(resolveTryOnQualityMode({ quality_mode: 'hd' })).toEqual({ ok: true, value: 'hd' });
    expect(resolveTryOnQualityMode({ qualityMode: 'ultra' })).toEqual({ ok: false });
    expect(resolveTryOnQualityMode({ qualityMode: 12 })).toEqual({ ok: false });

    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const jwtVerifier = {
      verifyRequestOptional: vi.fn().mockResolvedValue(null),
    } as unknown as JwtVerifierService;
    const ctrl = new StorefrontCommerceTryOnController(config, proxy, jwtVerifier);
    const baseBody = {
      privacyConsent: true,
      personFrameHash: 'hash-quality-1',
      lightingPreset: 'atelier',
      garments: [{ productId: 'p1', variantId: 'v1', slot: 'upper' }],
    };
    const makeReq = (body: Record<string, unknown>) =>
      ({
        headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-quality-1' },
        body,
        ip: '127.0.0.1',
      }) as unknown as BufferedTryOnRequest;

    // Upstream unreachable -> BFF emits its own fallback X-Cache-Key we can compare
    const proxySpy = vi.spyOn(proxy, 'request').mockResolvedValue({
      ok: false,
      status: 503,
      rawText: '',
      contentType: 'application/json',
      setCookies: [],
      body: { success: false, error: { code: ErrorCode.DEPENDENCY_UNAVAILABLE } },
    });
    const fallbackKeyFor = async (body: Record<string, unknown>) => {
      const r = createResMock();
      await ctrl.synthesizeTryOn(body, makeReq(body), r.res);
      return { key: r.getHeader('x-cache-key'), status: r.getStatus() };
    };

    const legacy = await fallbackKeyFor(baseBody);
    const hd = await fallbackKeyFor({ ...baseBody, qualityMode: 'hd' });
    const fast = await fallbackKeyFor({ ...baseBody, qualityMode: 'fast' });
    expect(typeof legacy.key).toBe('string');
    expect(hd.key).toBe(legacy.key);
    expect(fast.key).not.toBe(legacy.key);

    const forwardedFast = proxySpy.mock.calls[2]?.[0]?.body as Record<string, unknown>;
    expect(forwardedFast.qualityMode).toBe('fast');
    const forwardedLegacy = proxySpy.mock.calls[0]?.[0]?.body as Record<string, unknown>;
    expect('qualityMode' in forwardedLegacy).toBe(false);

    const snake = await fallbackKeyFor({ ...baseBody, quality_mode: 'HD' });
    expect(snake.key).toBe(legacy.key);
    const forwardedSnake = proxySpy.mock.calls[3]?.[0]?.body as Record<string, unknown>;
    expect(forwardedSnake.qualityMode).toBe('hd');
    expect('quality_mode' in forwardedSnake).toBe(false);

    // Invalid value -> 400 VALIDATION_ERROR, never proxied upstream
    const callsBefore = proxySpy.mock.calls.length;
    const badRes = createResMock();
    const badBody = { ...baseBody, qualityMode: 'ultra' };
    await ctrl.synthesizeTryOn(badBody, makeReq(badBody), badRes.res);
    expect(badRes.getStatus()).toBe(400);
    expect((badRes.getBody() as { error: { code: string } }).error.code).toBe(
      ErrorCode.VALIDATION_ERROR,
    );
    expect(proxySpy.mock.calls.length).toBe(callsBefore);
  });

  it('guards POST /bff/v1/storefront/tryon/live-frame and preserves inProcessCpuEngine capabilities on macOS', async () => {
    const guards = Reflect.getMetadata(
      '__guards__',
      StorefrontCommerceTryOnController.prototype.synthesizeTryOnLiveFrame,
    );
    expect(guards).toEqual([CustomerAuthGuard, PrivacyConsentAndRoomAuthGuard]);

    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const jwtVerifier = {
      verifyRequestOptional: vi.fn().mockResolvedValue(null),
    } as unknown as JwtVerifierService;
    const ctrl = new StorefrontCommerceTryOnController(config, proxy, jwtVerifier);

    // 1. Capabilities preserves inProcessCpuEngine=true & localWorkerOnline=true on Apple Silicon macOS
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new globalThis.Response(
        JSON.stringify({
          success: true,
          data: {
            activeTier: TryOnProviderTier.TIER2_CLOUD_HD_IMAGE,
            realtimeVideoAvailable: false,
            hdImageVtonAvailable: true,
            activeProviders: ['SELF_HOSTED_ONNX_CPU'],
            maxStreamSeconds: 40,
            streamMaxSeconds: 40,
            streamVtonAvailable: false,
            liveVideoProvider: 'none',
            retentionSeconds: 900,
            requiresPrivacyConsent: true,
            securityShieldsActive: [...TRYON_ZERO_TRUST_SHIELDS],
            localWorkerOnline: true,
            weightsReady: true,
            offlineMotionReelReady: true,
            inProcessCpuEngine: true,
            gpuName: 'Apple Silicon (arm64 · ONNX CPU)',
          },
          error: null,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const capsRes = createResMock();
    await ctrl.getTryOnCapabilities(
      { headers: { 'x-guest-session-id': 'guest-macos-caps' }, ip: '127.0.0.1' } as unknown as AuthenticatedRequest,
      capsRes.res,
    );
    expect(capsRes.getStatus()).toBe(200);
    const capsBody = capsRes.getBody() as Record<string, unknown>;
    expect(capsBody.localWorkerOnline).toBe(true);
    expect(capsBody.hdImageVtonAvailable).toBe(true);
    expect(capsBody.inProcessCpuEngine).toBe(true);
    expect(capsBody.offlineMotionReelReady).toBe(true);

    // 2. live-frame rejects missing privacyConsent -> 400 PRIVACY_CONSENT_REQUIRED
    const noConsentRes = createResMock();
    await ctrl.synthesizeTryOnLiveFrame(
      {
        privacyConsent: false,
        personImageDataUrl: 'data:image/jpeg;base64,' + 'A'.repeat(64),
        garments: [{ productId: 'p1', slot: 'upper' }],
      },
      {
        headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-live-1' },
        body: { privacyConsent: false },
        ip: '10.0.9.1',
      } as unknown as BufferedTryOnRequest,
      noConsentRes.res,
    );
    expect(noConsentRes.getStatus()).toBe(400);
    expect((noConsentRes.getBody() as { error: { code: string } }).error.code).toBe(
      ErrorCode.PRIVACY_CONSENT_REQUIRED,
    );

    // 3. live-frame proxies cleanly to :4009/v1/tryon/live-frame and scrubs internal secrets
    const proxySpy = vi.spyOn(proxy, 'request').mockResolvedValueOnce({
      ok: true,
      status: 200,
      contentType: 'application/json',
      setCookies: [],
      correlationId: 'corr-live-macos',
      isJson: true,
      body: {
        ok: true,
        frameDataUrl: 'data:image/webp;base64,UklGRh4AAABXRUJQ',
        contentType: 'image/webp',
        width: 576,
        height: 768,
        latencyMs: 320,
        engine: 'SELF_HOSTED_ONNX_CPU_LIVE',
        zeroPiiRamOnly: true,
        workerSecret: 'MUST_BE_SCRUBBED',
      },
    } as unknown as Awaited<ReturnType<HttpProxyService['request']>>);

    const okLiveRes = createResMock();
    const livePayload = {
      privacyConsent: true,
      personImageDataUrl: 'data:image/jpeg;base64,' + 'A'.repeat(64),
      garments: [
        {
          productId: 'ao-so-mi-bao-loc',
          slot: 'upper',
          garmentImageUrl: '/storage/atelier-garments/seed/ao-so-mi-lua-to-tam-bao-loc-flat-3x4.webp',
        },
      ],
    };
    await ctrl.synthesizeTryOnLiveFrame(
      livePayload,
      {
        headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-live-1' },
        body: livePayload,
        ip: '10.0.9.2',
      } as unknown as BufferedTryOnRequest,
      okLiveRes.res,
    );
    expect(okLiveRes.getStatus()).toBe(200);
    expect(okLiveRes.getHeader('cache-control')).toBe('no-store');
    expect(proxySpy.mock.calls[0]?.[0]?.url).toBe('http://127.0.0.1:4009/v1/tryon/live-frame');
    const liveBody = okLiveRes.getBody() as Record<string, unknown>;
    expect((liveBody.data as Record<string, unknown>).frameDataUrl).toBe(
      'data:image/webp;base64,UklGRh4AAABXRUJQ',
    );
    expect((liveBody.data as Record<string, unknown>).workerSecret).toBeUndefined();
  });

  it('passes through smoothLiveMirror60Fps, depth3dVideoReady, and deviceBackend on capabilities and supports depth_orbit + 30 FPS on animate-still', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const jwtVerifier = {
      verifyRequestOptional: vi.fn().mockResolvedValue(null),
    } as unknown as JwtVerifierService;
    const ctrl = new StorefrontCommerceTryOnController(config, proxy, jwtVerifier);

    // 1. Capabilities passthrough for Apple Silicon MPS + 60 FPS Live Mirror + 3D Depth Video
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new globalThis.Response(
        JSON.stringify({
          success: true,
          data: {
            activeTier: TryOnProviderTier.TIER2_CLOUD_HD_IMAGE,
            realtimeVideoAvailable: false,
            hdImageVtonAvailable: true,
            activeProviders: ['local_gpu_catvton'],
            maxStreamSeconds: 40,
            streamMaxSeconds: 40,
            streamVtonAvailable: false,
            liveVideoProvider: 'none',
            retentionSeconds: 900,
            requiresPrivacyConsent: true,
            securityShieldsActive: [...TRYON_ZERO_TRUST_SHIELDS],
            localWorkerOnline: true,
            weightsReady: true,
            offlineMotionReelReady: true,
            gpuName: 'Apple Silicon MPS (arm64 Unified Memory)',
            smoothLiveMirror60Fps: true,
            depth3dVideoReady: true,
            deviceBackend: 'mps',
          },
          error: null,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const capsRes = createResMock();
    await ctrl.getTryOnCapabilities(
      { headers: { 'x-guest-session-id': 'guest-mps-caps' }, ip: '127.0.0.1' } as unknown as AuthenticatedRequest,
      capsRes.res,
    );
    expect(capsRes.getStatus()).toBe(200);
    const capsBody = capsRes.getBody() as Record<string, unknown>;
    const capsData = capsBody.data as Record<string, unknown>;
    expect(capsBody.smoothLiveMirror60Fps).toBe(true);
    expect(capsBody.depth3dVideoReady).toBe(true);
    expect(capsBody.deviceBackend).toBe('mps');
    expect(capsData.smoothLiveMirror60Fps).toBe(true);
    expect(capsData.depth3dVideoReady).toBe(true);
    expect(capsData.deviceBackend).toBe('mps');
    expect(TryOnCapabilitiesSchema.parse(capsBody).deviceBackend).toBe('mps');

    // 2. animate-still accepts preset='depth_orbit' and fps=30 cleanly, rejects fps=31
    const proxySpy = vi.spyOn(proxy, 'request').mockResolvedValueOnce({
      ok: true,
      status: 200,
      rawText: '{}',
      contentType: 'application/json',
      setCookies: [],
      body: {
        ok: true,
        motionDataUrl: 'data:image/webp;base64,UklGRh4AAABXRUJQ',
        contentType: 'image/webp',
        format: 'webp',
        width: 576,
        height: 768,
        frameCount: 90,
        fps: 30,
        durationSeconds: 3.0,
        preset: 'depth_orbit',
        depthBackend: 'depth_anything_v2_onnx',
        latencyMs: 920,
        zeroPiiRamOnly: true,
      },
    });
    const orbitRes = createResMock();
    await ctrl.animateStillMotionReel(
      {
        imageBase64: 'data:image/webp;base64,UklGRg==',
        clothType: 'upper',
        preset: 'depth_orbit',
        durationSeconds: 3.0,
        fps: 30,
        outputFormat: 'webp',
      },
      {
        headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-mps-orbit' },
        ip: '10.0.10.1',
      } as unknown as BufferedTryOnRequest,
      orbitRes.res,
    );
    expect(orbitRes.getStatus()).toBe(200);
    expect(proxySpy.mock.calls[0]?.[0]?.body).toMatchObject({
      preset: 'depth_orbit',
      fps: 30,
    });

    const tooFastFpsRes = createResMock();
    await ctrl.animateStillMotionReel(
      {
        imageBase64: 'data:image/webp;base64,UklGRg==',
        preset: 'depth_orbit',
        fps: 31,
      },
      {
        headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-mps-orbit' },
        ip: '10.0.10.2',
      } as unknown as BufferedTryOnRequest,
      tooFastFpsRes.res,
    );
    expect(tooFastFpsRes.getStatus()).toBe(400);
  });

  it('requires CustomerAuthGuard + PrivacyConsentAndRoomAuthGuard while enforcing consent/payload-cap/rate-limit, forwarding x-internal-secret, and scrubbing secrets on POST /bff/v1/storefront/tryon/live-garment-rig', async () => {
    const guards = Reflect.getMetadata(
      '__guards__',
      StorefrontCommerceTryOnController.prototype.extractTryOnLiveGarmentRig,
    );
    expect(guards).toEqual([CustomerAuthGuard, PrivacyConsentAndRoomAuthGuard]);

    const config = createMockBffConfig();
    const unauthCustomerGuard = new CustomerAuthGuard(
      {
        verifyRequest: vi.fn().mockRejectedValue(
          new HttpException({ message: 'Missing token' }, HttpStatus.UNAUTHORIZED),
        ),
      } as unknown as JwtVerifierService,
      config,
    );
    await expect(
      unauthCustomerGuard.canActivate({
        switchToHttp: () => ({
          getRequest: () => ({
            originalUrl: '/bff/v1/storefront/tryon/live-garment-rig',
            headers: { 'content-type': 'application/json' },
          }),
        }),
      } as never),
    ).rejects.toMatchObject({ status: HttpStatus.UNAUTHORIZED });

    const consentGuard = new PrivacyConsentAndRoomAuthGuard(config);
    await expect(
      consentGuard.canActivate({
        switchToHttp: () => ({
          getRequest: () => ({
            headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-3d-mirror' },
            body: { privacyConsent: true, garments: [{ productId: 'p1', slot: 'upper' }] },
          }),
        }),
      } as never),
    ).resolves.toBe(true);
    await expect(
      consentGuard.canActivate({
        switchToHttp: () => ({
          getRequest: () => ({
            headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-3d-mirror' },
            body: { privacyConsent: false, garments: [{ productId: 'p1', slot: 'upper' }] },
          }),
        }),
      } as never),
    ).rejects.toThrow();
    const proxy = new HttpProxyService(config);
    const jwtVerifier = {
      verifyRequestOptional: vi.fn().mockResolvedValue(null),
    } as unknown as JwtVerifierService;
    const ctrl = new StorefrontCommerceTryOnController(config, proxy, jwtVerifier);

    // 1. Missing privacyConsent -> 400 PRIVACY_CONSENT_REQUIRED + Cache-Control: no-store
    const noConsentRes = createResMock();
    await ctrl.extractTryOnLiveGarmentRig(
      {
        privacyConsent: false,
        garments: [{ productId: 'p1', slot: 'upper', garmentImageUrl: '/storage/atelier-garments/seed/top.webp' }],
      },
      {
        headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-rig-1' },
        body: { privacyConsent: false },
        ip: '10.0.11.1',
      } as unknown as BufferedTryOnRequest,
      noConsentRes.res,
    );
    expect(noConsentRes.getStatus()).toBe(400);
    expect(noConsentRes.getHeader('cache-control')).toBe('no-store');
    expect((noConsentRes.getBody() as { error: { code: string } }).error.code).toBe(
      ErrorCode.PRIVACY_CONSENT_REQUIRED,
    );

    // 2. Payload > 12MB -> 413
    const hugeRes = createResMock();
    await ctrl.extractTryOnLiveGarmentRig(
      {
        privacyConsent: true,
        garments: [{ productId: 'p1', slot: 'upper', garmentImageUrl: '/storage/atelier-garments/seed/top.webp' }],
      },
      {
        headers: { 'content-type': 'application/json' },
        rawBody: { byteLength: 13 * 1024 * 1024 } as Buffer,
        ip: '10.0.11.2',
      } as unknown as BufferedTryOnRequest,
      hugeRes.res,
    );
    expect(hugeRes.getStatus()).toBe(413);
    expect(hugeRes.getHeader('cache-control')).toBe('no-store');

    // 3. Empty garments -> 400 VALIDATION_ERROR
    const emptyGarmentsRes = createResMock();
    await ctrl.extractTryOnLiveGarmentRig(
      { privacyConsent: true, garments: [] },
      {
        headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-rig-1' },
        body: { privacyConsent: true, garments: [] },
        ip: '10.0.11.3',
      } as unknown as BufferedTryOnRequest,
      emptyGarmentsRes.res,
    );
    expect(emptyGarmentsRes.getStatus()).toBe(400);
    expect((emptyGarmentsRes.getBody() as { error: { code: string } }).error.code).toBe(
      ErrorCode.VALIDATION_ERROR,
    );

    // 4. Valid request forwards x-internal-secret to :4009/v1/tryon/live-garment-rig (25s timeout) and scrubs secrets
    const rigPayload = {
      privacyConsent: true,
      garments: [
        {
          productId: 'ao-so-mi-bao-loc',
          variantId: 'var-ivory',
          name: 'Áo Sơ Mi Nam Oxford',
          slot: 'upper',
          garmentImageUrl: '/storage/atelier-garments/seed/ao-so-mi-lua-to-tam-bao-loc-flat-3x4.webp',
        },
      ],
    };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new globalThis.Response(
        JSON.stringify({
          ok: true,
          layers: [
            {
              productId: 'ao-so-mi-bao-loc',
              variantId: 'var-ivory',
              name: 'Áo Sơ Mi Nam Oxford',
              slot: 'upper',
              zOrder: 3,
              sleeveStyle: 'long_sleeve',
              garmentRgbaDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
              anchorRig: {
                shoulderLeft: { x: 0.3, y: 0.18 },
                shoulderRight: { x: 0.7, y: 0.18 },
                hipLeft: { x: 0.34, y: 0.74 },
                hipRight: { x: 0.66, y: 0.74 },
                neckCenter: { x: 0.5, y: 0.14 },
                sleeveLeftTip: { x: 0.15, y: 0.48 },
                sleeveRightTip: { x: 0.85, y: 0.48 },
                garmentBounds: { x0: 0.12, y0: 0.1, x1: 0.88, y1: 0.92 },
              },
              meshGrid: { cols: 10, rows: 14 },
              luminanceMean: 0.82,
            },
          ],
          primaryRig: null,
          latencyMs: 84,
          engine: 'SELF_HOSTED_COREML_RIG',
          zeroPiiRamOnly: true,
          workerSecret: 'MUST_NOT_LEAK_RIG_SECRET',
          internalSecret: 'MUST_NOT_LEAK_INTERNAL',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const proxySpy = vi.spyOn(proxy, 'request');

    const okRes = createResMock();
    await ctrl.extractTryOnLiveGarmentRig(
      rigPayload,
      {
        headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-rig-1' },
        body: rigPayload,
        ip: '10.0.11.4',
      } as unknown as BufferedTryOnRequest,
      okRes.res,
    );
    expect(okRes.getStatus()).toBe(200);
    expect(okRes.getHeader('cache-control')).toBe('no-store');
    expect(proxySpy.mock.calls[0]?.[0]?.timeoutMs).toBe(25_000);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toBe(
      'http://127.0.0.1:4009/v1/tryon/live-garment-rig',
    );
    const sentHeaders = fetchSpy.mock.calls[0]?.[1]?.headers as Headers;
    expect(sentHeaders.get('x-internal-secret')).toBe(config.internalServiceSecret);
    const rigBody = okRes.getBody() as Record<string, unknown>;
    const rigData = rigBody.data as Record<string, unknown>;
    expect(rigData.engine).toBe('SELF_HOSTED_COREML_RIG');
    expect(rigData.zeroPiiRamOnly).toBe(true);
    expect(rigData.workerSecret).toBeUndefined();
    expect(rigData.internalSecret).toBeUndefined();
    expect(JSON.stringify(rigBody)).not.toContain('MUST_NOT_LEAK');

    // 5. Rate limit enforces 30 requests / 60s window
    proxySpy.mockResolvedValue({
      ok: true,
      status: 200,
      rawText: '{}',
      contentType: 'application/json',
      setCookies: [],
      body: { ok: true, layers: [], primaryRig: null, latencyMs: 10, engine: 'SELF_HOSTED_COREML_RIG', zeroPiiRamOnly: true },
    });
    for (let i = 0; i < 30; i += 1) {
      const r = createResMock();
      await ctrl.extractTryOnLiveGarmentRig(
        rigPayload,
        {
          headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-rig-rl' },
          body: rigPayload,
          ip: '10.0.11.99',
        } as unknown as BufferedTryOnRequest,
        r.res,
      );
      expect(r.getStatus()).toBe(200);
    }
    const rlRes = createResMock();
    await ctrl.extractTryOnLiveGarmentRig(
      rigPayload,
      {
        headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-rig-rl' },
        body: rigPayload,
        ip: '10.0.11.99',
      } as unknown as BufferedTryOnRequest,
      rlRes.res,
    );
    expect(rlRes.getStatus()).toBe(429);
    expect((rlRes.getBody() as { error: { code: string } }).error.code).toBe(
      ErrorCode.RATE_LIMITED,
    );
  });

  it('guards, enforces consent/payload-cap/rate-limit, forwards x-internal-secret, and scrubs secrets on POST /bff/v1/storefront/tryon/depth-map', async () => {
    const guards = Reflect.getMetadata(
      '__guards__',
      StorefrontCommerceTryOnController.prototype.estimateTryOnDepthMap,
    );
    expect(guards).toEqual([CustomerAuthGuard, PrivacyConsentAndRoomAuthGuard]);

    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const jwtVerifier = {
      verifyRequestOptional: vi.fn().mockResolvedValue(null),
    } as unknown as JwtVerifierService;
    const ctrl = new StorefrontCommerceTryOnController(config, proxy, jwtVerifier);

    // 1. Missing privacyConsent -> 400 PRIVACY_CONSENT_REQUIRED + Cache-Control: no-store
    const noConsentRes = createResMock();
    await ctrl.estimateTryOnDepthMap(
      {
        privacyConsent: false,
        imageDataUrl: 'data:image/webp;base64,UklGRg==',
        clothType: 'upper',
      },
      {
        headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-depth-1' },
        body: { privacyConsent: false },
        ip: '10.0.12.1',
      } as unknown as BufferedTryOnRequest,
      noConsentRes.res,
    );
    expect(noConsentRes.getStatus()).toBe(400);
    expect(noConsentRes.getHeader('cache-control')).toBe('no-store');
    expect((noConsentRes.getBody() as { error: { code: string } }).error.code).toBe(
      ErrorCode.PRIVACY_CONSENT_REQUIRED,
    );

    // 2. Payload > 12MB -> 413
    const hugeRes = createResMock();
    await ctrl.estimateTryOnDepthMap(
      {
        privacyConsent: true,
        imageDataUrl: 'data:image/webp;base64,UklGRg==',
      },
      {
        headers: { 'content-type': 'application/json' },
        rawBody: { byteLength: 13 * 1024 * 1024 } as Buffer,
        ip: '10.0.12.2',
      } as unknown as BufferedTryOnRequest,
      hugeRes.res,
    );
    expect(hugeRes.getStatus()).toBe(413);
    expect(hugeRes.getHeader('cache-control')).toBe('no-store');

    // 3. Missing image -> 400 VALIDATION_ERROR
    const missingImgRes = createResMock();
    await ctrl.estimateTryOnDepthMap(
      { privacyConsent: true, imageBase64: '' },
      {
        headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-depth-1' },
        body: { privacyConsent: true, imageBase64: '' },
        ip: '10.0.12.3',
      } as unknown as BufferedTryOnRequest,
      missingImgRes.res,
    );
    expect(missingImgRes.getStatus()).toBe(400);

    // 4. Valid request forwards x-internal-secret to :4009/v1/tryon/depth-map (30s timeout) and scrubs secrets
    const depthPayload = {
      privacyConsent: true,
      imageDataUrl: 'data:image/webp;base64,UklGRg==',
      clothType: 'ao_dai',
    };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new globalThis.Response(
        JSON.stringify({
          ok: true,
          depthMapDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
          clothMaskDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
          personMaskDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
          width: 384,
          height: 512,
          depthBackend: 'depth_anything_v2_onnx',
          latencyMs: 195,
          zeroPiiRamOnly: true,
          workerSecret: 'MUST_NOT_LEAK_DEPTH_SECRET',
          internalSecret: 'MUST_NOT_LEAK_INTERNAL',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const proxySpy = vi.spyOn(proxy, 'request');

    const okRes = createResMock();
    await ctrl.estimateTryOnDepthMap(
      depthPayload,
      {
        headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-depth-1' },
        body: depthPayload,
        ip: '10.0.12.4',
      } as unknown as BufferedTryOnRequest,
      okRes.res,
    );
    expect(okRes.getStatus()).toBe(200);
    expect(okRes.getHeader('cache-control')).toBe('no-store');
    expect(proxySpy.mock.calls[0]?.[0]?.timeoutMs).toBe(30_000);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toBe(
      'http://127.0.0.1:4009/v1/tryon/depth-map',
    );
    const sentHeaders = fetchSpy.mock.calls[0]?.[1]?.headers as Headers;
    expect(sentHeaders.get('x-internal-secret')).toBe(config.internalServiceSecret);
    const depthBody = okRes.getBody() as Record<string, unknown>;
    const depthData = depthBody.data as Record<string, unknown>;
    expect(depthData.depthBackend).toBe('depth_anything_v2_onnx');
    expect(depthData.width).toBe(384);
    expect(depthData.height).toBe(512);
    expect(depthData.zeroPiiRamOnly).toBe(true);
    expect(depthData.workerSecret).toBeUndefined();
    expect(depthData.internalSecret).toBeUndefined();
    expect(JSON.stringify(depthBody)).not.toContain('MUST_NOT_LEAK');

    // 5. Rate limit enforces 20 requests / 60s window
    proxySpy.mockResolvedValue({
      ok: true,
      status: 200,
      rawText: '{}',
      contentType: 'application/json',
      setCookies: [],
      body: {
        ok: true,
        depthMapDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
        clothMaskDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
        personMaskDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
        width: 384,
        height: 512,
        depthBackend: 'depth_anything_v2_onnx',
        latencyMs: 120,
        zeroPiiRamOnly: true,
      },
    });
    for (let i = 0; i < 20; i += 1) {
      const r = createResMock();
      await ctrl.estimateTryOnDepthMap(
        depthPayload,
        {
          headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-depth-rl' },
          body: depthPayload,
          ip: '10.0.12.99',
        } as unknown as BufferedTryOnRequest,
        r.res,
      );
      expect(r.getStatus()).toBe(200);
    }
    const rlRes = createResMock();
    await ctrl.estimateTryOnDepthMap(
      depthPayload,
      {
        headers: { 'content-type': 'application/json', 'x-guest-session-id': 'guest-depth-rl' },
        body: depthPayload,
        ip: '10.0.12.99',
      } as unknown as BufferedTryOnRequest,
      rlRes.res,
    );
    expect(rlRes.getStatus()).toBe(429);
    expect((rlRes.getBody() as { error: { code: string } }).error.code).toBe(
      ErrorCode.RATE_LIMITED,
    );
  });
});
