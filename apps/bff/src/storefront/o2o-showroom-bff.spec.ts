import 'reflect-metadata';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  HttpException,
  HttpStatus,
  type ExecutionContext,
} from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ErrorCode,
  O2OInteractionChannel,
  Permission,
  Role,
  ROLE_PERMISSIONS,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Request, Response } from 'express';
import { HttpProxyService } from '../common/http-proxy.service';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import type { AuditLoggerService } from '../security/audit-logger.service';
import {
  REQUIRED_ANY_PERMISSIONS_METADATA_KEY,
  REQUIRED_PERMISSIONS_METADATA_KEY,
  type AuthenticatedRequest,
} from '../security/auth-types';
import {
  AdminPortalGuard,
  JwtAuthGuard,
} from '../security/guards';
import type { JwtVerifierService } from '../security/jwt-verifier.service';
import {
  O2OShowroomBffController,
  StorefrontGuestReservationOriginGuard,
} from './o2o-showroom-bff.controller';

const FORBIDDEN_LAYER5_KEY_RE =
  /wac|cogs|landed_?cost|landed_?unit_?cost|margin|gateway_?fee|net_?settled|cost_?price|unit_?cost|weighted_?avg_?cost|total_?inventory_?value|supplier_?id/i;

function findForbiddenLayer5Keys(value: unknown, currentPath = ''): string[] {
  if (value === null || value === undefined || typeof value !== 'object') {
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((entry, idx) =>
      findForbiddenLayer5Keys(entry, `${currentPath}[${idx}]`),
    );
  }
  const hits: string[] = [];
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = currentPath ? `${currentPath}.${key}` : key;
    if (FORBIDDEN_LAYER5_KEY_RE.test(key)) {
      hits.push(nextPath);
    }
    hits.push(...findForbiddenLayer5Keys(entry, nextPath));
  }
  return hits;
}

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
    revalidateSecret: 'reval-secret-o2o-test',
    internalServiceSecret: 'internal-secret-o2o-test-2026',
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

function makeUser(
  role: Role,
  overrides: Partial<JwtAccessPayload> = {},
): JwtAccessPayload {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: `user-${role.toLowerCase()}-01`,
    email: `${role.toLowerCase()}@tryvibe.vn`,
    roles: [role],
    permissions: [...(ROLE_PERMISSIONS[role] ?? [])],
    supplierId: null,
    loyaltyTier: 'GOLD',
    mfaVerified: true,
    permissionVersion: 1,
    jti: `jti-${role.toLowerCase()}-01`,
    iat: now - 10,
    exp: now + 900,
    ...overrides,
  };
}

function createMockReq(
  headers: Record<string, string> = {},
  extras: Partial<AuthenticatedRequest> = {},
): AuthenticatedRequest {
  return {
    headers: { ...headers },
    ip: '127.0.0.1',
    socket: { remoteAddress: '127.0.0.1' },
    url: '/api/v1/storefront/reservations/in-store',
    originalUrl: '/api/v1/storefront/reservations/in-store',
    ...extras,
  } as unknown as AuthenticatedRequest;
}

function createCaptureRes() {
  let statusCode = 200;
  let body: unknown = null;
  let redirectStatus: number | null = null;
  let redirectUrl: string | null = null;
  const headers: Record<string, unknown> = {};

  const res = {
    setHeader: vi.fn((name: string, val: unknown) => {
      headers[name.toLowerCase()] = val;
      return res;
    }),
    status: vi.fn((code: number) => {
      statusCode = code;
      return res;
    }),
    type: vi.fn(() => res),
    json: vi.fn((payload: unknown) => {
      body = payload;
      return res;
    }),
    send: vi.fn((payload?: unknown) => {
      body = payload;
      return res;
    }),
    redirect: vi.fn((statusOrUrl: number | string, maybeUrl?: string) => {
      if (typeof statusOrUrl === 'number') {
        redirectStatus = statusOrUrl;
        redirectUrl = maybeUrl ?? null;
        statusCode = statusOrUrl;
      } else {
        redirectStatus = 302;
        redirectUrl = statusOrUrl;
        statusCode = 302;
      }
      return res;
    }),
  } as unknown as Response;

  return {
    res,
    getStatus: () => statusCode,
    getBody: () => body as Record<string, unknown>,
    getHeader: (name: string) => headers[name.toLowerCase()],
    getRedirect: () => ({ status: redirectStatus, url: redirectUrl }),
  };
}

function buildExecutionContext(
  req: AuthenticatedRequest,
  handler: (...args: never[]) => unknown,
): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => req,
    }),
    getHandler: () => handler,
    getClass: () => O2OShowroomBffController,
  } as unknown as ExecutionContext;
}

function createControllerHarness(options?: {
  optionalUser?: JwtAccessPayload | null;
}) {
  const config = createMockBffConfig();
  const proxy = new HttpProxyService(config);
  const jwtVerifier = {
    verifyRequestOptional: vi.fn(async () => options?.optionalUser ?? null),
    verifyRequest: vi.fn(),
  } as unknown as JwtVerifierService;
  const audit = {
    record: vi.fn(async () => 'audit-id-001'),
  } as unknown as AuditLoggerService;

  const controller = new O2OShowroomBffController(
    config,
    proxy,
    jwtVerifier,
    audit,
  );
  return { config, proxy, jwtVerifier, audit, controller };
}

describe('Phase 3B — O2OShowroomBffController (Showroom, Shortlink /go/:code, In-Store Reservation & Admin RBAC)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ==========================================================================
  // 1. Storefront Showroom Availability + Layer-5 Redaction
  // ==========================================================================

  describe('GET /api/v1/storefront/showrooms/availability', () => {
    it('validates query with ShowroomAvailabilityQuerySchema, proxies to inventory :4004 with x-internal-service-secret, and strips 100% of injected WAC/COGS/supplier fields', async () => {
      const { controller, config } = createControllerHarness();

      let capturedUrl = '';
      const capturedHeadersList: Headers[] = [];
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        capturedUrl = String(input);
        capturedHeadersList.push(new Headers(init?.headers));
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              productId: 'prod-linen-01',
              productName: 'Áo Sơ Mi Linen Trắng',
              requestedProvince: 'TP. Hồ Chí Minh',
              requestedDistrict: 'Thủ Đức',
              requestedAreaHasStock: true,
              weighted_avg_cost_vnd: 420_000,
              cogs: 420_000,
              supplierId: 'sup-internal-01',
              requestedAreaMatch: {
                warehouseId: 'wh-td-01',
                warehouseCode: 'SR_HCM_THUDUC',
                warehouseName: 'TryVibe Showroom Thủ Đức',
                provinceCity: 'TP. Hồ Chí Minh',
                districtName: 'Thủ Đức',
                streetAddress: '18 Võ Văn Ngân, Thủ Đức',
                googleMapsUrl: 'https://maps.google.com/?q=10.8505,106.7717',
                availableQty: 5,
                isRequestedArea: true,
                eligibleForZeroVndHold: true,
                weighted_avg_cost_vnd: 420_000,
                weightedAvgCostVnd: 420_000,
                landed_unit_cost_vnd: 455_000,
                cogs_total_vnd: 2_100_000,
                availableSkus: [
                  {
                    skuId: 'sku-linen-m',
                    skuCode: 'TV-LN-WHT-M',
                    colorName: 'Trắng',
                    sizeCode: 'M',
                    availableQty: 5,
                    cogs: 420_000,
                    cost_price: 420_000,
                  },
                ],
              },
              nearestFallbacks: [],
              totalAvailableAcrossShowrooms: 5,
              channel: O2OInteractionChannel.WEB_STOREFRONT,
              checkedAt: '2026-12-24T07:00:00.000Z',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      });

      const cap = createCaptureRes();
      await controller.getShowroomAvailability(
        {
          productId: 'prod-linen-01',
          districtQuery: 'Thủ Đức',
          provinceQuery: 'TP. Hồ Chí Minh',
          latitude: '10.8505',
          longitude: '106.7717',
          maxFallbacks: '3',
        },
        createMockReq() as Request,
        cap.res,
      );

      expect(cap.getStatus()).toBe(200);
      expect(cap.getHeader('cache-control')).toBe('no-store');
      expect(capturedUrl).toContain(
        `${config.inventoryServiceUrl}/internal/showrooms/availability?`,
      );
      expect(capturedUrl).toContain('productId=prod-linen-01');
      expect(capturedUrl).toContain('latitude=10.8505');
      expect(capturedUrl).toContain('longitude=106.7717');
      const capturedHeaders = capturedHeadersList[0];
      expect(capturedHeaders?.get('x-internal-service-secret')).toBe(
        config.internalServiceSecret,
      );
      expect(capturedHeaders?.get('x-internal-secret')).toBe(
        config.internalServiceSecret,
      );

      // Layer-5 Redaction assertion: 0 WAC / COGS / Cost / Supplier keys anywhere
      const body = cap.getBody();
      expect(findForbiddenLayer5Keys(body)).toEqual([]);
      const data = body.data as Record<string, unknown>;
      expect(data.requestedAreaHasStock).toBe(true);
      expect(data.totalAvailableAcrossShowrooms).toBe(5);
      expect(
        (data.requestedAreaMatch as Record<string, unknown>).warehouseCode,
      ).toBe('SR_HCM_THUDUC');
    });

    it('rejects invalid showroom availability query (missing product/sku or unpaired lat/lng) with 400 without calling inventory upstream', async () => {
      const { controller } = createControllerHarness();
      const fetchSpy = vi.spyOn(globalThis, 'fetch');

      const capMissingId = createCaptureRes();
      await controller.getShowroomAvailability(
        { districtQuery: 'Thủ Đức' },
        createMockReq() as Request,
        capMissingId.res,
      );
      expect(capMissingId.getStatus()).toBe(400);
      expect(
        (capMissingId.getBody().error as Record<string, unknown>).code,
      ).toBe(ErrorCode.VALIDATION_ERROR);

      const capUnpairedCoords = createCaptureRes();
      await controller.getShowroomAvailability(
        { productId: 'prod-linen-01', latitude: '10.8505' },
        createMockReq() as Request,
        capUnpairedCoords.res,
      );
      expect(capUnpairedCoords.getStatus()).toBe(400);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  // ==========================================================================
  // 2. Storefront In-Store Reservation (Zod Validation, Anti-Price-Override, CSRF & Proxy to :4006)
  // ==========================================================================

  describe('Storefront In-Store Reservations (/api/v1/storefront/reservations/in-store)', () => {
    it('declares StorefrontGuestReservationOriginGuard on state-changing reservation endpoints, allows unauthenticated guests with allowlisted origin (P1-02), and rejects forged origins or missing CSRF tokens for authenticated/cookie requests', () => {
      const config = createMockBffConfig();
      const guestGuard = new StorefrontGuestReservationOriginGuard(config);

      const createGuards = Reflect.getMetadata(
        GUARDS_METADATA,
        O2OShowroomBffController.prototype.createInStoreReservation,
      ) as unknown[];
      const cancelGuards = Reflect.getMetadata(
        GUARDS_METADATA,
        O2OShowroomBffController.prototype.cancelInStoreReservation,
      ) as unknown[];

      expect(createGuards).toContain(StorefrontGuestReservationOriginGuard);
      expect(cancelGuards).toContain(StorefrontGuestReservationOriginGuard);

      // Evil origin -> 403 CSRF_INVALID
      const evilReq = createMockReq({
        origin: 'https://evil.example',
        'x-csrf-token': 'tok-123',
        cookie: 'atelier_csrf_token=tok-123',
      });
      expect(() =>
        guestGuard.canActivate(
          buildExecutionContext(
            evilReq,
            O2OShowroomBffController.prototype.createInStoreReservation,
          ),
        ),
      ).toThrowError(HttpException);

      // P1-02: Unauthenticated guest without auth/CSRF cookies + allowlisted origin -> allowed
      const guestReq = createMockReq({
        origin: 'http://localhost:3000',
      });
      expect(
        guestGuard.canActivate(
          buildExecutionContext(
            guestReq,
            O2OShowroomBffController.prototype.createInStoreReservation,
          ),
        ),
      ).toBe(true);

      // Authenticated session cookie without matching X-CSRF-Token -> rejected 403
      const authMissingCsrfReq = createMockReq({
        origin: 'http://localhost:3000',
        cookie: 'atelier_access_token=jwt.abc.def; atelier_csrf_token=csrf-match-token-2026',
      });
      expect(() =>
        guestGuard.canActivate(
          buildExecutionContext(
            authMissingCsrfReq,
            O2OShowroomBffController.prototype.createInStoreReservation,
          ),
        ),
      ).toThrowError(HttpException);

      // Valid allowlisted origin + matching Double-Submit Cookie -> allowed
      const validReq = createMockReq({
        origin: 'http://localhost:3000',
        'x-csrf-token': 'csrf-match-token-2026',
        cookie: 'atelier_access_token=jwt.abc.def; atelier_csrf_token=csrf-match-token-2026',
      });
      expect(
        guestGuard.canActivate(
          buildExecutionContext(
            validReq,
            O2OShowroomBffController.prototype.createInStoreReservation,
          ),
        ),
      ).toBe(true);
    });

    it('rejects > 3 SKU lines AND total quantity > 3 with HTTP 400 without calling order-rma :4006', async () => {
      const { controller } = createControllerHarness();
      const fetchSpy = vi.spyOn(globalThis, 'fetch');

      // Case A: 4 distinct SKU lines (> 3 maxSkusPerHold)
      const capTooManyLines = createCaptureRes();
      await controller.createInStoreReservation(
        {
          pickupWarehouseId: 'wh-td-01',
          customerName: 'Nguyễn Minh Anh',
          customerPhone: '0901234567',
          items: [
            { skuId: 'sku-1', qty: 1 },
            { skuId: 'sku-2', qty: 1 },
            { skuId: 'sku-3', qty: 1 },
            { skuId: 'sku-4', qty: 1 },
          ],
        },
        createMockReq(),
        capTooManyLines.res,
      );
      expect(capTooManyLines.getStatus()).toBe(400);
      expect(
        (capTooManyLines.getBody().error as Record<string, unknown>).code,
      ).toBe(ErrorCode.VALIDATION_ERROR);

      // Case B: 2 SKU lines whose sum qty = 4 (> 3 maxSkusPerHold)
      const capTooManyQty = createCaptureRes();
      await controller.createInStoreReservation(
        {
          pickupWarehouseId: 'wh-td-01',
          customerName: 'Nguyễn Minh Anh',
          customerPhone: '0901234567',
          items: [
            { skuId: 'sku-1', qty: 2 },
            { skuId: 'sku-2', qty: 2 },
          ],
        },
        createMockReq(),
        capTooManyQty.res,
      );
      expect(capTooManyQty.getStatus()).toBe(400);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('rejects client-supplied price overrides (at root or inside items[]) with HTTP 400 without calling :4006', async () => {
      const { controller } = createControllerHarness();
      const fetchSpy = vi.spyOn(globalThis, 'fetch');

      // Case A: price override inside items[]
      const capItemPrice = createCaptureRes();
      await controller.createInStoreReservation(
        {
          pickupWarehouseId: 'wh-td-01',
          customerName: 'Nguyễn Minh Anh',
          customerPhone: '0901234567',
          items: [{ skuId: 'sku-1', qty: 1, unitPriceVnd: 1000 }],
        },
        createMockReq(),
        capItemPrice.res,
      );
      expect(capItemPrice.getStatus()).toBe(400);
      expect(
        (capItemPrice.getBody().error as Record<string, unknown>).code,
      ).toBe(ErrorCode.VALIDATION_ERROR);

      // Case B: root-level estimatedTotalVnd / depositRequiredVnd / discountVnd override
      const capRootPrice = createCaptureRes();
      await controller.createInStoreReservation(
        {
          pickupWarehouseId: 'wh-td-01',
          customerName: 'Nguyễn Minh Anh',
          customerPhone: '0901234567',
          estimatedTotalVnd: 1,
          items: [{ skuId: 'sku-1', qty: 1 }],
        },
        createMockReq(),
        capRootPrice.res,
      );
      expect(capRootPrice.getStatus()).toBe(400);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('forwards valid guest-with-phone reservation to order-rma :4006 (scrubbing spoofed userId), binds verified JWT sub when logged in, and strips Layer-5 fields', async () => {
      const capturedBodies: Array<Record<string, unknown>> = [];
      const capturedUrls: string[] = [];
      const capturedSecrets: Array<string | null> = [];

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        capturedUrls.push(String(input));
        const headers = new Headers(init?.headers);
        capturedSecrets.push(headers.get('x-internal-service-secret'));
        if (typeof init?.body === 'string') {
          capturedBodies.push(JSON.parse(init.body) as Record<string, unknown>);
        }
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              orderId: 'ord-rsv-01',
              orderCode: 'ORD-RSV-20261224-001',
              reservationId: 'rsv-01',
              paymentMethod: 'RESERVE_IN_STORE',
              depositRequiredVnd: 0,
              estimatedTotalVnd: 1_290_000,
              reservationStatus: 'HOLDING',
              weighted_avg_cost_vnd: 480_000,
              cogs: 480_000,
              items: [
                {
                  skuId: 'sku-linen-m',
                  skuCode: 'TV-LN-WHT-M',
                  qty: 1,
                  unitPriceVnd: 1_290_000,
                  unit_cost_snapshot_vnd: 480_000,
                },
              ],
            },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      });

      // 1. Guest with phone (spoofed userId MUST be nulled)
      const guestHarness = createControllerHarness({ optionalUser: null });
      const guestCap = createCaptureRes();
      await guestHarness.controller.createInStoreReservation(
        {
          pickupWarehouseId: 'wh-td-01',
          customerName: 'Trần Thảo Vy',
          customerPhone: '0909888777',
          userId: 'spoofed-victim-user-id',
          items: [{ skuId: 'sku-linen-m', qty: 1 }],
        },
        createMockReq(),
        guestCap.res,
      );

      expect(guestCap.getStatus()).toBe(201);
      expect(capturedUrls[0]).toBe(
        `${guestHarness.config.orderRmaServiceUrl}/internal/reservations/in-store`,
      );
      expect(capturedSecrets[0]).toBe(guestHarness.config.internalServiceSecret);
      expect(capturedBodies[0]?.userId).toBeNull();
      expect(findForbiddenLayer5Keys(guestCap.getBody())).toEqual([]);
      expect((guestCap.getBody().data as Record<string, unknown>).orderCode).toBe(
        'ORD-RSV-20261224-001',
      );

      // 2. Authenticated customer -> binds verified JWT sub
      const authUser = makeUser(Role.CUSTOMER, { sub: 'verified-cust-99' });
      const authHarness = createControllerHarness({ optionalUser: authUser });
      const authCap = createCaptureRes();
      await authHarness.controller.createInStoreReservation(
        {
          pickupWarehouseId: 'wh-td-01',
          customerName: 'Trần Thảo Vy',
          customerPhone: '0909888777',
          userId: 'spoofed-other-id',
          items: [{ skuId: 'sku-linen-m', qty: 1 }],
        },
        createMockReq({ authorization: 'Bearer valid-jwt' }),
        authCap.res,
      );
      expect(authCap.getStatus()).toBe(201);
      expect(capturedBodies[1]?.userId).toBe('verified-cust-99');
    });

    it('proxies GET /in-store/:orderCode and POST /in-store/:orderCode/cancel to :4006 with Layer-5 redaction', async () => {
      const { controller, config } = createControllerHarness();
      const calls: Array<{ method: string; url: string }> = [];

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        calls.push({ method: String(init?.method ?? 'GET'), url: String(input) });
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              orderCode: 'ORD-RSV-20261224-001',
              reservationStatus:
                String(init?.method ?? 'GET') === 'POST'
                  ? 'CANCELLED_BY_CUSTOMER'
                  : 'HOLDING',
              weighted_avg_cost_vnd: 500_000,
              cogs: 500_000,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      });

      const getCap = createCaptureRes();
      await controller.getInStoreReservationByCode(
        'ORD-RSV-20261224-001',
        {},
        createMockReq(),
        getCap.res,
      );
      expect(getCap.getStatus()).toBe(200);
      expect(findForbiddenLayer5Keys(getCap.getBody())).toEqual([]);
      expect(calls[0]).toEqual({
        method: 'GET',
        url: `${config.orderRmaServiceUrl}/internal/reservations/in-store/ORD-RSV-20261224-001`,
      });

      const cancelCap = createCaptureRes();
      await controller.cancelInStoreReservation(
        'ORD-RSV-20261224-001',
        { reason: 'Đổi lịch ghé cửa hàng' },
        createMockReq(),
        cancelCap.res,
      );
      expect(cancelCap.getStatus()).toBe(200);
      expect(findForbiddenLayer5Keys(cancelCap.getBody())).toEqual([]);
      expect(calls[1]).toEqual({
        method: 'POST',
        url: `${config.orderRmaServiceUrl}/internal/reservations/in-store/ORD-RSV-20261224-001/cancel`,
      });
    });
  });

  // ==========================================================================
  // 3. Shortlink Deep-Link Redirect (`GET /go/:code`) + Anti Open-Redirect
  // ==========================================================================

  describe('GET /go/:code — Shortlink Redirect & Anti Open-Redirect Guard', () => {
    it('returns HTTP 302 redirect to allowlisted Shopee and Storefront targetUrls', async () => {
      const { controller, config } = createControllerHarness();
      const targetUrls: Record<string, string> = {
        shpA1B2C: 'https://shopee.vn/ao-so-mi-linen-tryvibe-i.12345.67890',
        webZ9Y8X: 'https://tryvibe.vn/products/ao-so-mi-linen-trang',
      };

      const seenSecrets: Array<string | null> = [];
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        seenSecrets.push(headers.get('x-internal-service-secret'));
        const code = url.includes('shpA1B2C') ? 'shpA1B2C' : 'webZ9Y8X';
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              code,
              targetChannel: code === 'shpA1B2C' ? 'SHOPEE' : 'STOREFRONT',
              targetUrl: targetUrls[code],
              clickCount: 7,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      });

      // Shopee 302
      const shopeeCap = createCaptureRes();
      await controller.resolveShortlinkRedirect(
        'shpA1B2C',
        undefined,
        createMockReq() as Request,
        shopeeCap.res,
      );
      expect(shopeeCap.getRedirect()).toEqual({
        status: 302,
        url: targetUrls.shpA1B2C,
      });
      expect(shopeeCap.getHeader('cache-control')).toBe('no-store');

      // Storefront 302
      const webCap = createCaptureRes();
      await controller.resolveShortlinkRedirect(
        'webZ9Y8X',
        undefined,
        createMockReq() as Request,
        webCap.res,
      );
      expect(webCap.getRedirect()).toEqual({
        status: 302,
        url: targetUrls.webZ9Y8X,
      });
      expect(seenSecrets).toEqual([
        config.internalServiceSecret,
        config.internalServiceSecret,
      ]);

      // ?format=json returns 200 JSON envelope instead of 302
      const jsonCap = createCaptureRes();
      await controller.resolveShortlinkRedirect(
        'shpA1B2C',
        'json',
        createMockReq() as Request,
        jsonCap.res,
      );
      expect(jsonCap.getStatus()).toBe(200);
      expect(jsonCap.getRedirect()).toEqual({ status: null, url: null });
      expect((jsonCap.getBody().data as Record<string, unknown>).targetUrl).toBe(
        targetUrls.shpA1B2C,
      );
    });

    it('blocks Open-Redirect attacks with HTTP 400 when upstream returns disallowed URLs (e.g. https://evil.example/phish)', async () => {
      const { controller } = createControllerHarness();
      const maliciousUrls = [
        'https://evil.example/phish',
        'https://shopee.vn.evil.example/steal',
        'javascript:alert(1)',
        'https://user:pass@shopee.vn/item',
      ];

      for (const badUrl of maliciousUrls) {
        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              success: true,
              data: {
                code: 'evil1234',
                targetChannel: 'SHOPEE',
                targetUrl: badUrl,
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        );

        const cap = createCaptureRes();
        await controller.resolveShortlinkRedirect(
          'evil1234',
          undefined,
          createMockReq() as Request,
          cap.res,
        );
        expect(cap.getStatus()).toBe(400);
        expect(cap.getRedirect()).toEqual({ status: null, url: null });
        expect((cap.getBody().error as Record<string, unknown>).code).toBe(
          ErrorCode.VALIDATION_ERROR,
        );
      }
    });

    it('rejects malformed shortlink codes with HTTP 400 without calling catalog upstream', async () => {
      const { controller } = createControllerHarness();
      const fetchSpy = vi.spyOn(globalThis, 'fetch');

      for (const badCode of ['abc', '../etc/passwd', 'bad$code', 'a'.repeat(25)]) {
        const cap = createCaptureRes();
        await controller.resolveShortlinkRedirect(
          badCode,
          undefined,
          createMockReq() as Request,
          cap.res,
        );
        expect(cap.getStatus()).toBe(400);
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  // ==========================================================================
  // 4. Admin O2O Management RBAC + Guard Metadata + Layer-5 Non-SUPER_ADMIN Redaction
  // ==========================================================================

  describe('Admin O2O Management RBAC & Layer-5 Redaction', () => {
    it('attaches JwtAuthGuard + AdminPortalGuard and exact Permission metadata to all Admin O2O handlers', () => {
      const proto = O2OShowroomBffController.prototype;
      const adminHandlers = [
        proto.listAdminChannelListings,
        proto.getAdminShortlinkStats,
        proto.upsertAdminChannelListing,
        proto.deleteAdminChannelListing,
        proto.listAdminShowrooms,
        proto.updateAdminShowroomGeo,
        proto.listAdminReservations,
        proto.checkInAdminReservation,
      ];

      for (const handler of adminHandlers) {
        const guards = Reflect.getMetadata(GUARDS_METADATA, handler) as unknown[];
        expect(guards).toContain(JwtAuthGuard);
        expect(guards).toContain(AdminPortalGuard);
      }

      expect(
        Reflect.getMetadata(
          REQUIRED_PERMISSIONS_METADATA_KEY,
          proto.listAdminChannelListings,
        ),
      ).toEqual([Permission.CATALOG_PRODUCT_WRITE]);
      expect(
        Reflect.getMetadata(
          REQUIRED_PERMISSIONS_METADATA_KEY,
          proto.updateAdminShowroomGeo,
        ),
      ).toEqual([Permission.INVENTORY_STOCK_WRITE]);
      expect(
        Reflect.getMetadata(
          REQUIRED_ANY_PERMISSIONS_METADATA_KEY,
          proto.listAdminReservations,
        ),
      ).toEqual([Permission.ORDER_MANAGE, Permission.INVENTORY_STOCK_WRITE]);
    });

    it('enforces AdminPortalGuard + controller RBAC on Channel Listings (SUPER_ADMIN & CATALOG_AI_OPERATOR = 200; ORDER_STAFF, WAREHOUSE_MANAGER, CUSTOMER = 403)', async () => {
      const { controller, config, audit } = createControllerHarness();
      const adminGuard = new AdminPortalGuard(new Reflector(), config);

      vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
        new Response(
          JSON.stringify({
            success: true,
            data: {
              items: [
                {
                  id: 'cl-01',
                  productId: 'prod-linen-01',
                  shopeeUrl: 'https://shopee.vn/item-1',
                  weighted_avg_cost_vnd: 410_000,
                  cogs: 410_000,
                },
              ],
              total: 1,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );

      // Unauthorized roles -> 403 at both AdminPortalGuard and controller
      for (const blockedRole of [
        Role.ORDER_STAFF,
        Role.WAREHOUSE_MANAGER,
        Role.CUSTOMER,
      ]) {
        const blockedUser = makeUser(blockedRole);
        const req = createMockReq({}, { user: blockedUser });

        expect(() =>
          adminGuard.canActivate(
            buildExecutionContext(
              req,
              O2OShowroomBffController.prototype.listAdminChannelListings,
            ),
          ),
        ).toThrowError(HttpException);

        const cap = createCaptureRes();
        await expect(
          controller.listAdminChannelListings({}, req, cap.res, blockedUser),
        ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });
      }

      // Permitted roles -> 200 (and CATALOG_AI_OPERATOR has Layer-5 stripped)
      for (const allowedRole of [Role.SUPER_ADMIN, Role.CATALOG_AI_OPERATOR]) {
        const user = makeUser(allowedRole);
        const req = createMockReq({}, { user });
        expect(
          adminGuard.canActivate(
            buildExecutionContext(
              req,
              O2OShowroomBffController.prototype.listAdminChannelListings,
            ),
          ),
        ).toBe(true);

        const cap = createCaptureRes();
        await controller.listAdminChannelListings({}, req, cap.res, user);
        expect(cap.getStatus()).toBe(200);
        if (allowedRole === Role.CATALOG_AI_OPERATOR) {
          expect(findForbiddenLayer5Keys(cap.getBody())).toEqual([]);
        }
      }

      // PUT rejects disallowed open-redirect Shopee URL with 400
      const catUser = makeUser(Role.CATALOG_AI_OPERATOR);
      const badPutCap = createCaptureRes();
      await controller.upsertAdminChannelListing(
        {
          productId: 'prod-linen-01',
          shopeeUrl: 'https://evil.example/phish',
        },
        createMockReq({}, { user: catUser }),
        badPutCap.res,
        catUser,
      );
      expect(badPutCap.getStatus()).toBe(400);

      // Valid PUT + DELETE succeed and write Audit logs
      const okPutCap = createCaptureRes();
      await controller.upsertAdminChannelListing(
        {
          productId: 'prod-linen-01',
          shopeeUrl: 'https://shopee.vn/tryvibe-ao-linen-i.1.2',
          storefrontUrl: '/products/ao-linen',
        },
        createMockReq({}, { user: catUser }),
        okPutCap.res,
        catUser,
      );
      expect(okPutCap.getStatus()).toBe(200);

      const delCap = createCaptureRes();
      await controller.deleteAdminChannelListing(
        'cl-01',
        createMockReq({}, { user: catUser }),
        delCap.res,
        catUser,
      );
      expect(delCap.getStatus()).toBe(200);
      expect(audit.record).toHaveBeenCalledTimes(2);
    });

    it('enforces Admin RBAC on Showrooms & Geo (SUPER_ADMIN & WAREHOUSE_MANAGER = 200; ORDER_STAFF, CATALOG_AI_OPERATOR, CUSTOMER = 403; unverified 2FA = 403)', async () => {
      const { controller, config, audit } = createControllerHarness();
      const adminGuard = new AdminPortalGuard(new Reflector(), config);

      vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
        new Response(
          JSON.stringify({
            success: true,
            data: {
              warehouseId: 'wh-td-01',
              provinceCity: 'TP. Hồ Chí Minh',
              districtName: 'Thủ Đức',
              latitude: 10.8505,
              longitude: 106.7717,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );

      for (const blockedRole of [
        Role.ORDER_STAFF,
        Role.CATALOG_AI_OPERATOR,
        Role.CUSTOMER,
      ]) {
        const blockedUser = makeUser(blockedRole);
        const req = createMockReq({}, { user: blockedUser });
        expect(() =>
          adminGuard.canActivate(
            buildExecutionContext(
              req,
              O2OShowroomBffController.prototype.listAdminShowrooms,
            ),
          ),
        ).toThrowError(HttpException);

        const cap = createCaptureRes();
        await expect(
          controller.listAdminShowrooms({}, req, cap.res, blockedUser),
        ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });
      }

      // WAREHOUSE_MANAGER without 2FA -> 403 MFA_REQUIRED
      const noMfaWh = makeUser(Role.WAREHOUSE_MANAGER, { mfaVerified: false });
      const noMfaCap = createCaptureRes();
      await expect(
        controller.listAdminShowrooms(
          {},
          createMockReq({}, { user: noMfaWh }),
          noMfaCap.res,
          noMfaWh,
        ),
      ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

      // Permitted roles -> 200 + audit on PUT geo
      const whManager = makeUser(Role.WAREHOUSE_MANAGER);
      const listCap = createCaptureRes();
      await controller.listAdminShowrooms(
        { page: '1', limit: '20' },
        createMockReq({}, { user: whManager }),
        listCap.res,
        whManager,
      );
      expect(listCap.getStatus()).toBe(200);

      const geoCap = createCaptureRes();
      await controller.updateAdminShowroomGeo(
        'wh-td-01',
        {
          isPublicShowroom: true,
          provinceCity: 'TP. Hồ Chí Minh',
          districtName: 'Thủ Đức',
          streetAddress: '18 Võ Văn Ngân, Thủ Đức',
          latitude: 10.8505,
          longitude: 106.7717,
        },
        createMockReq({}, { user: whManager }),
        geoCap.res,
        whManager,
      );
      expect(geoCap.getStatus()).toBe(200);
      expect(audit.record).toHaveBeenCalledTimes(1);
    });

    it('enforces Admin RBAC on Reservations & Check-In (SUPER_ADMIN, ORDER_STAFF, WAREHOUSE_MANAGER = 200; CATALOG_AI_OPERATOR, CUSTOMER = 403) and applies redactRestrictedFields() for non-SUPER_ADMIN', async () => {
      const { controller, config, audit } = createControllerHarness();
      const adminGuard = new AdminPortalGuard(new Reflector(), config);

      vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
        new Response(
          JSON.stringify({
            success: true,
            data: {
              items: [
                {
                  orderCode: 'ORD-RSV-20261224-001',
                  reservationStatus: 'HOLDING',
                  estimatedTotalVnd: 1_290_000,
                  weighted_avg_cost_vnd: 480_000,
                  cogs: 480_000,
                  cogsTotalVnd: 480_000,
                },
              ],
              total: 1,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );

      // Blocked roles -> 403
      for (const blockedRole of [Role.CATALOG_AI_OPERATOR, Role.CUSTOMER]) {
        const blockedUser = makeUser(blockedRole);
        const req = createMockReq({}, { user: blockedUser });
        expect(() =>
          adminGuard.canActivate(
            buildExecutionContext(
              req,
              O2OShowroomBffController.prototype.listAdminReservations,
            ),
          ),
        ).toThrowError(HttpException);

        const cap = createCaptureRes();
        await expect(
          controller.listAdminReservations({}, req, cap.res, blockedUser),
        ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });
      }

      // Non-SUPER_ADMIN permitted roles (ORDER_STAFF & WAREHOUSE_MANAGER): 200 + 0 WAC/COGS keys
      for (const nonSuperRole of [Role.ORDER_STAFF, Role.WAREHOUSE_MANAGER]) {
        const staffUser = makeUser(nonSuperRole);
        const req = createMockReq({}, { user: staffUser });
        expect(
          adminGuard.canActivate(
            buildExecutionContext(
              req,
              O2OShowroomBffController.prototype.listAdminReservations,
            ),
          ),
        ).toBe(true);

        const listCap = createCaptureRes();
        await controller.listAdminReservations({}, req, listCap.res, staffUser);
        expect(listCap.getStatus()).toBe(200);
        expect(findForbiddenLayer5Keys(listCap.getBody())).toEqual([]);

        const checkInCap = createCaptureRes();
        await controller.checkInAdminReservation(
          'ORD-RSV-20261224-001',
          { note: 'Khách đã tới thử đồ' },
          req,
          checkInCap.res,
          staffUser,
        );
        expect(checkInCap.getStatus()).toBe(200);
        expect(findForbiddenLayer5Keys(checkInCap.getBody())).toEqual([]);
      }

      // SUPER_ADMIN: 200 and preserves full fields
      const superAdmin = makeUser(Role.SUPER_ADMIN);
      const superCap = createCaptureRes();
      await controller.listAdminReservations(
        {},
        createMockReq({}, { user: superAdmin }),
        superCap.res,
        superAdmin,
      );
      expect(superCap.getStatus()).toBe(200);
      const firstItem = (
        (superCap.getBody().data as Record<string, unknown>).items as Array<
          Record<string, unknown>
        >
      )[0];
      expect(firstItem?.weighted_avg_cost_vnd).toBe(480_000);
      expect(firstItem?.cogs).toBe(480_000);
      expect(audit.record).toHaveBeenCalledTimes(2);
    });
  });

  // ==========================================================================
  // 5. Architecture Gate A Static Verification (0 Direct DB Imports)
  // ==========================================================================

  it('contains zero direct database imports and is registered in AppModule (Gate A compliance)', () => {
    const ctrlSource = fs.readFileSync(
      path.resolve(__dirname, './o2o-showroom-bff.controller.ts'),
      'utf8',
    );
    const appModuleSource = fs.readFileSync(
      path.resolve(__dirname, '../app.module.ts'),
      'utf8',
    );

    expect(ctrlSource).not.toMatch(
      /from\s+['"](?:pg|pg-pool|postgres|@prisma\/client|drizzle-orm|typeorm|sequelize|@atelier\/db-client)['"]/,
    );
    expect(appModuleSource).toContain('O2OShowroomBffController');
  });

  // ==========================================================================
  // 6. SEC-COM-04 & SEC-COM-07: customerPhone Forwarding + HttpProxyService Internal Secret Coverage
  // ==========================================================================

  it('SEC-COM-04: forwards customerPhone from query/header on GET lookup and body/header on POST cancel', async () => {
    const { controller } = createControllerHarness();
    const captured: Array<{ url: string; headers: Headers; body: unknown }> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      captured.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
      });
      return new Response(
        JSON.stringify({ success: true, data: { orderCode: 'ORD-RSV-20261224-001' } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const getCap = createCaptureRes();
    await controller.getInStoreReservationByCode(
      'ORD-RSV-20261224-001',
      { phone: '0901234567' },
      createMockReq(),
      getCap.res,
    );
    expect(getCap.getStatus()).toBe(200);
    expect(captured[0]?.url).toContain('customerPhone=0901234567');
    expect(captured[0]?.headers.get('x-customer-phone')).toBe('0901234567');

    const cancelCap = createCaptureRes();
    await controller.cancelInStoreReservation(
      'ORD-RSV-20261224-001',
      { reason: 'Đổi ý' },
      createMockReq({ 'x-customer-phone': '0901234567' }),
      cancelCap.res,
    );
    expect(cancelCap.getStatus()).toBe(200);
    expect((captured[1]?.body as Record<string, unknown>)?.customerPhone).toBe('0901234567');
    expect(captured[1]?.headers.get('x-customer-phone')).toBe('0901234567');
  });

  it('SEC-COM-07: HttpProxyService attaches x-internal-secret to ALL 9 downstream microservices and NEVER to external hosts', async () => {
    const config = createMockBffConfig();
    const proxy = new HttpProxyService(config);
    const seenHeadersByUrl = new Map<string, string | null>();

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      seenHeadersByUrl.set(String(input), new Headers(init?.headers).get('x-internal-secret'));
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const internalUrls = [
      `${config.upstreams.catalogLookbookUrl}/v1/catalog/products`,
      `${config.notifyReviewServiceUrl}/v1/reviews`,
      `${config.upstreams.mediaPipelineUrl}/v1/media/presign`,
      `${config.inventoryServiceUrl}/v1/inventory/stock`,
      `${config.orderRmaServiceUrl}/v1/orders`,
      `${config.paymentPromoServiceUrl}/v1/receipts`,
      `${config.cartOutfitServiceUrl}/internal/saved-outfits`,
      `${config.aiTryonServiceUrl}/v1/tryon/jobs`,
      `${config.mcpCopilotUrl}/internal/chatbot/sessions`,
    ];

    for (const url of internalUrls) {
      await proxy.request({ method: 'GET', url, disableRetry: true });
      expect(seenHeadersByUrl.get(url)).toBe(config.internalServiceSecret);
    }

    const externalUrl = 'https://evil.example.com/leak-check';
    await proxy.request({ method: 'GET', url: externalUrl, disableRetry: true });
    expect(seenHeadersByUrl.get(externalUrl)).toBeNull();
  });

  it('requires -(?:3000|3001) port suffix on *.devtunnels.ms in StorefrontGuestReservationOriginGuard (non-prod only)', () => {
    const devGuard = new StorefrontGuestReservationOriginGuard({
      ...createMockBffConfig(),
      nodeEnv: 'development',
    });
    const makeOriginCtx = (origin: string): ExecutionContext =>
      ({
        switchToHttp: () => ({
          getRequest: () => createMockReq({ origin }),
        }),
      }) as unknown as ExecutionContext;

    expect(
      devGuard.canActivate(makeOriginCtx('https://wvb8pqpr-3000.asse.devtunnels.ms')),
    ).toBe(true);
    expect(() =>
      devGuard.canActivate(makeOriginCtx('https://wvb8pqpr-4000.asse.devtunnels.ms')),
    ).toThrow(HttpException);
    expect(() =>
      devGuard.canActivate(makeOriginCtx('https://evil-subdomain.asse.devtunnels.ms')),
    ).toThrow(HttpException);
  });
});
