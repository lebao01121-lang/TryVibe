import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import {
  ErrorCode,
  TryOnVisionInspectResponseSchema,
} from '@atelier/contracts';
import type { Response } from 'express';
import { HttpProxyService, type ProxyResponseResult } from '../common/http-proxy.service';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import type { BufferedTryOnRequest } from '../security/guards';
import type { JwtVerifierService } from '../security/jwt-verifier.service';
import { StorefrontCommerceTryOnController } from '../storefront/storefront-commerce-tryon.controller';

const SAMPLE_IMAGE_DATA_URL =
  'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsL';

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

function createMockRes() {
  const headers = new Map<string, string>();
  const state = { statusCode: 200, body: undefined as unknown };
  const res = {
    setHeader: vi.fn((name: string, value: string) => {
      headers.set(name.toLowerCase(), String(value));
      return res;
    }),
    status: vi.fn((code: number) => {
      state.statusCode = code;
      return res;
    }),
    json: vi.fn((payload: unknown) => {
      state.body = payload;
      return res;
    }),
    send: vi.fn((payload: unknown) => {
      state.body = payload;
      return res;
    }),
  } as unknown as Response;

  return { res, headers, state };
}

function createMockReq(overrides: Partial<BufferedTryOnRequest> = {}): BufferedTryOnRequest {
  return {
    headers: {
      'content-type': 'application/json',
      'x-guest-session-id': 'guest-vision-demo-01',
    },
    ip: '127.0.0.1',
    socket: { remoteAddress: '127.0.0.1' },
    ...overrides,
  } as unknown as BufferedTryOnRequest;
}

describe('StorefrontCommerceTryOnController — POST /bff/v1/storefront/tryon/vision-inspect', () => {
  it('rejects invalid payload with HTTP 400 VALIDATION_ERROR and sets Cache-Control: no-store', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const requestSpy = vi.spyOn(proxy, 'request');
    const jwtVerifier = {
      verifyRequestOptional: vi.fn().mockResolvedValue(null),
    } as unknown as JwtVerifierService;
    const controller = new StorefrontCommerceTryOnController(
      config,
      proxy,
      jwtVerifier,
    );

    const { res, headers, state } = createMockRes();
    await controller.inspectTryOnVision(
      { task: 'INVALID_TASK', imageDataUrl: 'short' },
      createMockReq(),
      res,
    );

    expect(headers.get('cache-control')).toBe('no-store');
    expect(state.statusCode).toBe(400);
    expect((state.body as { error?: { code?: string } }).error?.code).toBe(
      ErrorCode.VALIDATION_ERROR,
    );
    expect(requestSpy).not.toHaveBeenCalled();
  });

  it('rejects PORTRAIT_PREFLIGHT and RESULT_STYLIST without privacyConsent=true with HTTP 403 PRIVACY_CONSENT_REQUIRED', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const requestSpy = vi.spyOn(proxy, 'request');
    const jwtVerifier = {
      verifyRequestOptional: vi.fn().mockResolvedValue(null),
    } as unknown as JwtVerifierService;
    const controller = new StorefrontCommerceTryOnController(
      config,
      proxy,
      jwtVerifier,
    );

    for (const task of ['PORTRAIT_PREFLIGHT', 'RESULT_STYLIST'] as const) {
      const { res, state } = createMockRes();
      await controller.inspectTryOnVision(
        {
          task,
          imageDataUrl: SAMPLE_IMAGE_DATA_URL,
          privacyConsent: false,
        },
        createMockReq(),
        res,
      );

      expect(state.statusCode).toBe(403);
      expect((state.body as { code?: string }).code).toBe(
        ErrorCode.PRIVACY_CONSENT_REQUIRED,
      );
      expect((state.body as { error?: { code?: string } }).error?.code).toBe(
        ErrorCode.PRIVACY_CONSENT_REQUIRED,
      );
    }

    expect(requestSpy).not.toHaveBeenCalled();
  });

  it('allows guest GARMENT_ANALYZE without privacyConsent, proxies to ai-tryon:4009, and strips sensitive internal keys', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const upstreamResult: ProxyResponseResult = {
      ok: true,
      status: 200,
      contentType: 'application/json',
      rawText: '',
      setCookies: [],
      body: {
        ok: true,
        task: 'GARMENT_ANALYZE',
        aiProvider: 'ollama_vision',
        model: 'qwen3.5:4b',
        latencyMs: 412,
        vramReleased: true,
        workerSecret: 'must-be-stripped',
        internalUrl: 'http://127.0.0.1:11434/api/chat',
        costPriceVnd: 999999,
        garmentAnalysis: {
          recommendedSlot: 'outerwear',
          garmentCategory: 'UPPER',
          sleeveStyle: 'long_sleeve',
          necklineVi: 'Cổ ve thanh lịch',
          silhouetteVi: 'Dáng suông nhẹ tôn vai',
          fabricHintVi: 'Linen pha cao cấp',
          colorNameVi: 'Kem ngà',
          stylingNoteVi: 'Phối đẹp cùng quần tây ống suông.',
        },
      },
    };
    const requestSpy = vi.spyOn(proxy, 'request').mockResolvedValue(upstreamResult);
    const jwtVerifier = {
      verifyRequestOptional: vi.fn().mockResolvedValue(null),
    } as unknown as JwtVerifierService;
    const controller = new StorefrontCommerceTryOnController(
      config,
      proxy,
      jwtVerifier,
    );

    const { res, headers, state } = createMockRes();
    await controller.inspectTryOnVision(
      {
        task: 'GARMENT_ANALYZE',
        imageDataUrl: SAMPLE_IMAGE_DATA_URL,
        garmentSummary: 'Áo blazer linen màu kem ngà',
      },
      createMockReq(),
      res,
    );

    expect(headers.get('cache-control')).toBe('no-store');
    expect(state.statusCode).toBe(200);
    expect(requestSpy).toHaveBeenCalledTimes(1);
    expect(requestSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'POST',
        url: 'http://127.0.0.1:4009/v1/tryon/vision-inspect',
        timeoutMs: 22_000,
      }),
    );

    const payload = state.body as Record<string, unknown>;
    expect(payload.success).toBe(true);
    expect(payload.workerSecret).toBeUndefined();
    expect(payload.internalUrl).toBeUndefined();
    expect(payload.costPriceVnd).toBeUndefined();

    const parsedContract = TryOnVisionInspectResponseSchema.safeParse(payload.data);
    expect(parsedContract.success).toBe(true);
    if (parsedContract.success) {
      expect(parsedContract.data.vramReleased).toBe(true);
      expect(parsedContract.data.garmentAnalysis?.recommendedSlot).toBe('outerwear');
    }
  });

  it('proxies PORTRAIT_PREFLIGHT when privacyConsent=true and enforces 24 req/min rate limit', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    vi.spyOn(proxy, 'request').mockResolvedValue({
      ok: true,
      status: 200,
      contentType: 'application/json',
      rawText: '',
      setCookies: [],
      body: {
        ok: true,
        task: 'PORTRAIT_PREFLIGHT',
        aiProvider: 'ollama_vision',
        model: 'qwen3.5:4b',
        latencyMs: 320,
        vramReleased: true,
        portraitCheck: {
          qualityStatus: 'OPTIMAL',
          qualityScore: 93,
          isFullBodyVisible: true,
          lightingOk: true,
          occlusionDetected: false,
          heavyOuterwearDetected: false,
          headlineVi: 'Ảnh chân dung toàn thân rõ sáng.',
          tipsVi: ['Giữ tư thế đứng thẳng.'],
        },
      },
    });
    const jwtVerifier = {
      verifyRequestOptional: vi.fn().mockResolvedValue(null),
    } as unknown as JwtVerifierService;
    const controller = new StorefrontCommerceTryOnController(
      config,
      proxy,
      jwtVerifier,
    );

    for (let i = 0; i < 24; i += 1) {
      const { res, state } = createMockRes();
      await controller.inspectTryOnVision(
        {
          task: 'PORTRAIT_PREFLIGHT',
          imageDataUrl: SAMPLE_IMAGE_DATA_URL,
          privacyConsent: true,
          requiresFullBody: true,
        },
        createMockReq(),
        res,
      );
      expect(state.statusCode).toBe(200);
    }

    const rateLimited = createMockRes();
    await controller.inspectTryOnVision(
      {
        task: 'PORTRAIT_PREFLIGHT',
        imageDataUrl: SAMPLE_IMAGE_DATA_URL,
        privacyConsent: true,
      },
      createMockReq(),
      rateLimited.res,
    );
    expect(rateLimited.state.statusCode).toBe(429);
  });
});
