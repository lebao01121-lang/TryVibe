import {
  Body,
  type CanActivate,
  Controller,
  Delete,
  type ExecutionContext,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Optional,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { redactRestrictedFields } from '@atelier/ai-harness';
import {
  asRecord,
  CompleteO2OReservationPosDtoSchema,
  createApiErrorResponse,
  createApiResponse,
  CreateInStoreReservationRequestSchema,
  DEFAULT_IN_STORE_RESERVATION_POLICY,
  ErrorCode,
  isAllowedShortlinkTargetUrl,
  isMfaRequiredForRoles,
  Permission,
  ReleaseO2OReservationDtoSchema,
  Role,
  ShowroomAvailabilityQuerySchema,
  UpsertChannelListingRequestSchema,
  UpsertShowroomGeoRequestSchema,
  type JwtAccessPayload,
} from '@atelier/contracts';
import {
  getOrCreateCorrelationId,
  verifyInternalSecretToken,
  type HeaderBag,
} from '@atelier/observability';
import type { Request, Response } from 'express';
import { isNestRouteMissing404 } from '../admin/admin-order-tax-enrichment.helper';
import {
  CacheInvalidationService,
  type RevalidationResult,
} from '../common/cache-invalidation.service';
import { HttpProxyService, type ProxyResponseResult } from '../common/http-proxy.service';
import { BffRedisService } from '../common/redis.service';
import { emitBffOrderUpdatedRealtimeNonFatal } from '../realtime/order-realtime-broadcaster.helper';
import {
  RealtimeGateway,
  RootRealtimeGateway,
} from '../realtime/realtime.gateway';
import {
  buildCanonicalQueryString,
  isSuperAdminRole,
  redactBffLayer5Fields,
  stripStorefrontSensitiveFields,
} from '../common/sanitize';
import {
  BFF_CONFIG_TOKEN,
  isProductionRuntime,
  loadBffConfig,
  type BffConfig,
} from '../config/env';
import { AuditLoggerService } from '../security/audit-logger.service';
import {
  CurrentUser,
  RequireAnyPermission,
  RequirePermissions,
  type AuthenticatedRequest,
} from '../security/auth-types';
import { isAllowedNonProdRemotePortalOrigin } from '../common/http-compression.middleware';
import {
  AdminPortalGuard,
  JwtAuthGuard,
} from '../security/guards';

function extractOriginFromReq(req: Request): string | null {
  const rawOrigin = req.headers.origin;
  const originStr = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;
  if (typeof originStr === 'string' && originStr.trim().length > 0) {
    try {
      return new URL(originStr.trim()).origin;
    } catch {
      return null;
    }
  }
  const rawReferer = req.headers.referer;
  const refererStr = Array.isArray(rawReferer) ? rawReferer[0] : rawReferer;
  if (typeof refererStr === 'string' && refererStr.trim().length > 0) {
    try {
      return new URL(refererStr.trim()).origin;
    } catch {
      return null;
    }
  }
  return null;
}

function readCookieFromReq(req: Request, name: string): string | null {
  const rawCookie = req.headers.cookie;
  const cookieHeader = Array.isArray(rawCookie) ? rawCookie.join('; ') : rawCookie;
  if (typeof cookieHeader !== 'string' || !cookieHeader) {
    return null;
  }
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    if (key === name) {
      const value = part.slice(eqIdx + 1).trim();
      try {
        return decodeURIComponent(value);
      } catch {
        return value;
      }
    }
  }
  return null;
}

const timingSafeCsrfEqual = verifyInternalSecretToken;

function readSingleReqHeader(req: Request, headerName: string): string | undefined {
  const raw = req.headers[headerName.toLowerCase()];
  const candidate = Array.isArray(raw) ? raw[0] : raw;
  if (typeof candidate !== 'string') {
    return undefined;
  }
  const trimmed = candidate.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Guest-safe Origin + Conditional Double-Submit CSRF Guard for O2O Showroom Reservations (`P1-02`).
 * - ALWAYS enforces strict Origin/Referer allowlist (plus `*.devtunnels.ms` in non-production).
 * - Unauthenticated guests without auth cookies (`atelier_access_token` / `atelier_refresh_token`)
 *   and without an `atelier_csrf_token` cookie are allowed to submit/cancel showroom reservations
 *   without failing 403 CSRF_INVALID.
 * - Authenticated sessions or browsers presenting `atelier_csrf_token` MUST still pass strict
 *   Double-Submit CSRF matching (`X-CSRF-Token` == `atelier_csrf_token`).
 */
@Injectable()
export class StorefrontGuestReservationOriginGuard implements CanActivate {
  private readonly resolvedConfig: BffConfig;

  constructor(@Optional() @Inject(BFF_CONFIG_TOKEN) config?: BffConfig) {
    this.resolvedConfig = config ?? loadBffConfig();
  }

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const correlationId = getOrCreateCorrelationId((req.headers ?? {}) as HeaderBag);

    const origin = extractOriginFromReq(req);
    const isProd = isProductionRuntime(
      this.resolvedConfig.nodeEnv,
      this.resolvedConfig.appEnv ?? process.env.APP_ENV,
    );
    const effectiveNodeEnv = isProd
      ? 'production'
      : this.resolvedConfig.nodeEnv;
    const originAllowed = Boolean(
      origin &&
        (this.resolvedConfig.csrfAllowedOrigins.includes(origin) ||
          isAllowedNonProdRemotePortalOrigin(origin, effectiveNodeEnv)),
    );

    if (!originAllowed) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.CSRF_INVALID,
          `Missing or disallowed Origin "${origin ?? 'none'}" on showroom reservation endpoint.`,
          undefined,
          { correlationId, service: this.resolvedConfig.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }

    const accessCookie = readCookieFromReq(req, 'atelier_access_token');
    const refreshCookie = readCookieFromReq(req, 'atelier_refresh_token');
    const csrfCookie = readCookieFromReq(req, 'atelier_csrf_token');

    // Pure unauthenticated guest without auth or CSRF cookie: strict Origin check is sufficient
    if (!accessCookie && !refreshCookie && !csrfCookie) {
      return true;
    }

    const csrfHeader = readSingleReqHeader(req, 'x-csrf-token');
    if (!csrfHeader || !csrfCookie || !timingSafeCsrfEqual(csrfHeader, csrfCookie)) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.CSRF_INVALID,
          'Missing or mismatched X-CSRF-Token double-submit cookie on authenticated showroom reservation request.',
          undefined,
          { correlationId, service: this.resolvedConfig.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }

    return true;
  }
}
import { JwtVerifierService } from '../security/jwt-verifier.service';

export const SHORTLINK_CODE_REGEX = /^[A-Za-z0-9_-]{4,24}$/;
const SAFE_RESOURCE_ID_REGEX = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_ORDER_CODE_REGEX = /^[A-Za-z0-9_-]{3,64}$/;

const FORBIDDEN_CLIENT_PRICE_KEY_PATTERN =
  /price|amount|total|subtotal|discount|deposit|cost|wac|cogs|margin/i;

const CHANNEL_LISTING_ALLOWED_ROLES: readonly Role[] = [
  Role.SUPER_ADMIN,
  Role.CATALOG_AI_OPERATOR,
];

const SHOWROOM_ADMIN_ALLOWED_ROLES: readonly Role[] = [
  Role.SUPER_ADMIN,
  Role.WAREHOUSE_MANAGER,
];

const RESERVATION_ADMIN_ALLOWED_ROLES: readonly Role[] = [
  Role.SUPER_ADMIN,
  Role.ORDER_STAFF,
  Role.WAREHOUSE_MANAGER,
];

const ALLOWED_CHANNEL_LISTINGS_QUERY_KEYS: ReadonlySet<string> = new Set([
  'page',
  'limit',
  'search',
  'q',
  'productId',
  'skuId',
  'activeOnly',
  'isActive',
]);

const ALLOWED_SHORTLINK_STATS_QUERY_KEYS: ReadonlySet<string> = new Set([
  'page',
  'limit',
  'sourceChannel',
  'targetChannel',
  'productId',
]);

const ALLOWED_ADMIN_SHOWROOMS_QUERY_KEYS: ReadonlySet<string> = new Set([
  'page',
  'limit',
  'provinceCity',
  'isPublicOnly',
  'search',
  'q',
]);

const ALLOWED_ADMIN_RESERVATIONS_QUERY_KEYS: ReadonlySet<string> = new Set([
  'page',
  'limit',
  'status',
  'reservationStatus',
  'pickupWarehouseId',
  'warehouseId',
  'channel',
  'reservationChannel',
  'search',
  'q',
]);

const ALLOWED_STOREFRONT_RESERVATION_LOOKUP_QUERY_KEYS: ReadonlySet<string> =
  new Set(['phone', 'customerPhone', 'channel']);


function pickAllowedQuery(
  rawQuery: Record<string, unknown> | undefined,
  allowlist: ReadonlySet<string>,
): Record<string, unknown> {
  const filtered: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawQuery ?? {})) {
    if (!allowlist.has(key) || value === undefined || value === null) {
      continue;
    }
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length > 0) {
        filtered[key] = trimmed;
      }
      continue;
    }
    filtered[key] = value;
  }
  return filtered;
}

function sanitizeOptionalQueryRecord(
  rawQuery: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawQuery ?? {})) {
    if (value === undefined || value === null) {
      continue;
    }
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length === 0) {
        continue;
      }
      cleaned[key] = trimmed;
      continue;
    }
    if (Array.isArray(value)) {
      const first = value[0];
      if (typeof first === 'string' && first.trim().length > 0) {
        cleaned[key] = first.trim();
      } else if (first !== undefined && first !== null && typeof first !== 'string') {
        cleaned[key] = first;
      }
      continue;
    }
    cleaned[key] = value;
  }
  return cleaned;
}

/**
 * Recursively detects any client-supplied price/cost/amount/discount/deposit override
 * fields in an in-store reservation payload so authoritative prices are strictly server-only.
 */
export function findClientSuppliedPriceOverrideKeys(
  value: unknown,
  path = '',
): string[] {
  if (value === null || value === undefined || typeof value !== 'object') {
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((entry, idx) =>
      findClientSuppliedPriceOverrideKeys(entry, `${path}[${idx}]`),
    );
  }
  const hits: string[] = [];
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = path ? `${path}.${key}` : key;
    if (FORBIDDEN_CLIENT_PRICE_KEY_PATTERN.test(key)) {
      hits.push(nextPath);
    }
    hits.push(...findClientSuppliedPriceOverrideKeys(entry, nextPath));
  }
  return hits;
}

/**
 * Unconditional Layer-5 Storefront redaction: strips 100% of WAC/COGS/cost/margin/supplier
 * keys recursively for public Storefront O2O responses.
 */
export function redactStorefrontO2OPayload<T>(payload: T): T {
  const stripped = stripStorefrontSensitiveFields(payload);
  return redactRestrictedFields(stripped, [Role.CUSTOMER]);
}

/**
 * Role-aware Layer-5 Admin O2O redaction: preserves cost fields strictly for `SUPER_ADMIN`
 * and runs `redactRestrictedFields()` + `redactBffLayer5Fields()` for every non-`SUPER_ADMIN`
 * role (`ORDER_STAFF`, `CATALOG_AI_OPERATOR`, `WAREHOUSE_MANAGER`).
 */
export function redactAdminO2OPayload<T>(
  payload: T,
  roles: readonly Role[],
): T {
  if (isSuperAdminRole(roles)) {
    return payload;
  }
  const harnessRedacted = redactRestrictedFields(payload, [Role.ORDER_STAFF]);
  return redactBffLayer5Fields(harnessRedacted, [Role.ORDER_STAFF]);
}

function extractDataRecord(body: unknown): Record<string, unknown> | null {
  const root = asRecord(body);
  if (!root) {
    return null;
  }
  const nested = asRecord(root.data);
  return nested ?? root;
}

/**
 * Zero-Trust O2O Showroom, Shortlink Deep-Link Redirect (`/go/:code`),
 * In-Store 0-VND Reservation, and Admin O2O Management BFF Controller (TryVibe v10.0).
 *
 * - Strictly proxies over HTTP to `inventory (:4004)`, `order-rma (:4006)`, and
 *   `catalog-lookbook (:4002)` with zero direct database imports.
 * - Enforces Zod request validation, anti-price-tampering, anti-Open-Redirect
 *   (`isAllowedShortlinkTargetUrl`), CSRF double-submit protection on storefront mutations,
 *   Admin RBAC + 2FA, Audit logging, and Layer-5 `redactRestrictedFields()`.
 */
@Controller()
export class O2OShowroomBffController {
  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
    @Inject(JwtVerifierService) private readonly jwtVerifier: JwtVerifierService,
    @Optional()
    @Inject(AuditLoggerService)
    private readonly audit?: AuditLoggerService,
    @Optional()
    @Inject(CacheInvalidationService)
    private readonly cacheInvalidation?: CacheInvalidationService,
    @Optional()
    @Inject(BffRedisService)
    private readonly redis?: BffRedisService,
    @Optional()
    @Inject(RealtimeGateway)
    private readonly realtimeGateway?: RealtimeGateway,
    @Optional()
    @Inject(RootRealtimeGateway)
    private readonly rootRealtimeGateway?: RootRealtimeGateway,
  ) {}

  private getCatalogServiceUrl(): string {
    return this.config.upstreams.catalogLookbookUrl;
  }

  private getInventoryServiceUrl(): string {
    return this.config.inventoryServiceUrl || this.config.upstreams.inventoryUrl;
  }

  private getOrderRmaServiceUrl(): string {
    return this.config.orderRmaServiceUrl || this.config.upstreams.orderRmaUrl;
  }

  private buildInternalHeaders(
    correlationId: string,
    options?: {
      portalScope?: 'STOREFRONT' | 'ADMIN_PORTAL';
      user?: JwtAccessPayload | null;
    },
  ): Record<string, string> {
    const headers: Record<string, string> = {
      'x-internal-secret': this.config.internalServiceSecret,
      'x-internal-service-secret': this.config.internalServiceSecret,
      'x-correlation-id': correlationId,
    };
    if (options?.portalScope) {
      headers['x-portal-scope'] = options.portalScope;
    }
    if (options?.user) {
      headers['x-user-id'] = options.user.sub;
      headers['x-user-email'] = options.user.email;
      headers['x-actor-roles'] = options.user.roles.join(',');
      headers['x-user-roles'] = options.user.roles.join(',');
      headers['x-mfa-verified'] = options.user.mfaVerified ? 'true' : 'false';
    }
    return headers;
  }

  private assertAllowedAdminRoles(
    user: JwtAccessPayload | undefined,
    allowedRoles: readonly Role[],
    resourceLabelVi: string,
    correlationId: string,
  ): JwtAccessPayload {
    if (!user || !user.sub) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.UNAUTHORIZED,
          `Yêu cầu đăng nhập quản trị để truy cập ${resourceLabelVi}.`,
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.UNAUTHORIZED,
      );
    }

    const hasAllowedRole = user.roles.some((role) => allowedRoles.includes(role));
    if (!hasAllowedRole) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          `Vai trò hiện tại không có quyền truy cập ${resourceLabelVi}.`,
          {
            roles: user.roles,
            allowedRoles: [...allowedRoles],
          },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }

    if (isMfaRequiredForRoles(user.roles) && user.mfaVerified !== true) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.MFA_REQUIRED,
          `Bắt buộc xác thực 2FA (mfaVerified) trước khi truy cập ${resourceLabelVi}.`,
          { roles: user.roles },
          { correlationId, service: this.config.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }

    return user;
  }

  // ============================================================================
  // 1. Storefront / O2O Routes
  // ============================================================================

  /**
   * GET /api/v1/storefront/o2o/showrooms & /bff/v1/storefront/o2o/showrooms
   * Public Showroom directory for `/cua-hang` (`GAP-07`).
   * Filters strictly to active public showrooms (`isPublicShowroom !== false`) and strips 100% of Layer-5 fields.
   */
  @Get([
    'api/v1/storefront/o2o/showrooms',
    'bff/v1/storefront/o2o/showrooms',
    'api/v1/o2o/showrooms',
    'bff/v1/o2o/showrooms',
  ])
  async listPublicShowrooms(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(
      (req.headers ?? {}) as HeaderBag,
    );
    const cityFilter =
      typeof query?.city === 'string' && query.city.trim().length > 0
        ? query.city.trim().slice(0, 80)
        : undefined;
    const qs = buildCanonicalQueryString({
      ...(cityFilter ? { city: cityFilter } : {}),
    });

    let upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.getInventoryServiceUrl()}/internal/showrooms${qs ? `?${qs}` : ''}`,
      req,
      correlationId,
      timeoutMs: 10_000,
      extraHeaders: this.buildInternalHeaders(correlationId, {
        portalScope: 'STOREFRONT',
      }),
    });
    if (isNestRouteMissing404(upstream)) {
      upstream = await this.proxy.request({
        method: 'GET',
        url: `${this.getInventoryServiceUrl()}/internal/showrooms/availability${qs ? `?${qs}` : ''}`,
        req,
        correlationId,
        timeoutMs: 10_000,
        extraHeaders: this.buildInternalHeaders(correlationId, {
          portalScope: 'STOREFRONT',
        }),
      });
    }

    const filterPublicItems = (payload: unknown): unknown => {
      const redacted = redactStorefrontO2OPayload(payload);
      const root = asRecord(redacted);
      if (!root) return redacted;
      const filterArr = (arr: unknown[]) =>
        arr.filter((entry) => {
          const r = asRecord(entry);
          if (!r) return false;
          if (r.isPublicShowroom === false || r.is_public_showroom === false) {
            return false;
          }
          if (r.isActive === false || r.is_active === false) {
            return false;
          }
          return true;
        });
      const dataRec = asRecord(root.data);
      if (Array.isArray(root.data)) {
        return { ...root, data: filterArr(root.data) };
      }
      if (dataRec && Array.isArray(dataRec.items)) {
        const filtered = filterArr(dataRec.items);
        return {
          ...root,
          data: {
            ...dataRec,
            items: filtered,
            ...(Array.isArray(dataRec.showrooms) ? { showrooms: filtered } : {}),
            total: filtered.length,
          },
        };
      }
      if (dataRec && Array.isArray(dataRec.showrooms)) {
        const filtered = filterArr(dataRec.showrooms);
        return {
          ...root,
          data: { ...dataRec, showrooms: filtered, items: filtered, total: filtered.length },
        };
      }
      return redacted;
    };

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, filterPublicItems);
  }

  /**
   * GET /api/v1/storefront/showrooms/availability
   * Public Showroom stock availability + Haversine Geo-Fallback lookup.
   * Strips 100% of Layer-5 WAC/COGS/cost fields via `redactRestrictedFields()`.
   */
  @Get([
    'api/v1/storefront/showrooms/availability',
    'bff/v1/storefront/showrooms/availability',
  ])
  async getShowroomAvailability(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(
      (req.headers ?? {}) as HeaderBag,
    );
    const cleanedQuery = sanitizeOptionalQueryRecord(query);
    const parsed = ShowroomAvailabilityQuerySchema.safeParse(cleanedQuery);

    if (!parsed.success) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          parsed.error.issues[0]?.message ??
            'Tham số tra cứu tồn kho showroom không hợp lệ.',
          parsed.error.flatten(),
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const qs = buildCanonicalQueryString(
      parsed.data as unknown as Record<string, unknown>,
    );
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.getInventoryServiceUrl()}/internal/showrooms/availability${qs ? `?${qs}` : ''}`,
      req,
      correlationId,
      timeoutMs: 10_000,
      extraHeaders: this.buildInternalHeaders(correlationId, {
        portalScope: 'STOREFRONT',
      }),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactStorefrontO2OPayload(payload),
    );
  }

  /**
   * POST /api/v1/storefront/reservations/in-store
   * Creates a 0-VND in-store reservation (`RESERVE_IN_STORE`) with CSRF Origin + Double-Submit
   * protection, optional JWT customer attachment (guests with phone allowed), strict anti-price-override
   * + <= 3 SKU validation, and Layer-5 redaction.
   */
  @Post([
    'api/v1/storefront/reservations/in-store',
    'bff/v1/storefront/reservations/in-store',
  ])
  @UseGuards(StorefrontGuestReservationOriginGuard)
  async createInStoreReservation(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(
      (req.headers ?? {}) as HeaderBag,
    );

    const rawBody = asRecord(body);
    if (!rawBody) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Dữ liệu đặt giữ mẫu tại showroom không hợp lệ.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const forbiddenPriceKeys = findClientSuppliedPriceOverrideKeys(rawBody);
    if (forbiddenPriceKeys.length > 0) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Không được phép gửi giá hoặc số tiền từ phía client khi đặt giữ mẫu (giá được tính duy nhất tại máy chủ).',
          { forbiddenFields: forbiddenPriceKeys },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const parsed = CreateInStoreReservationRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          parsed.error.issues[0]?.message ??
            'Yêu cầu đặt giữ mẫu tại showroom không hợp lệ.',
          parsed.error.flatten(),
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const totalQty = parsed.data.items.reduce((sum, item) => sum + item.qty, 0);
    if (totalQty > DEFAULT_IN_STORE_RESERVATION_POLICY.maxSkusPerHold) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          `Mỗi phiếu giữ mẫu chỉ được giữ tối đa ${DEFAULT_IN_STORE_RESERVATION_POLICY.maxSkusPerHold} sản phẩm (SKU).`,
          {
            maxSkusPerHold: DEFAULT_IN_STORE_RESERVATION_POLICY.maxSkusPerHold,
            requestedTotalQty: totalQty,
          },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const verifiedUser = await this.jwtVerifier.verifyRequestOptional(req);

    // Zero-trust userId binding: bind verified JWT sub when authenticated, strip any client-spoofed userId for guests
    const forwardedBody: Record<string, unknown> = {
      ...parsed.data,
      userId: verifiedUser ? verifiedUser.sub : null,
    };

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.getOrderRmaServiceUrl()}/internal/reservations/in-store`,
      req,
      body: forwardedBody,
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildInternalHeaders(correlationId, {
        portalScope: 'STOREFRONT',
        user: verifiedUser,
      }),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactStorefrontO2OPayload(payload),
    );
  }

  /**
   * GET /api/v1/storefront/reservations/in-store/:orderCode
   * Retrieves an in-store reservation status/details by orderCode with Layer-5 redaction.
   */
  @Get([
    'api/v1/storefront/reservations/in-store/:orderCode',
    'bff/v1/storefront/reservations/in-store/:orderCode',
  ])
  async getInStoreReservationByCode(
    @Param('orderCode') orderCode: string,
    @Query() query: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(
      (req.headers ?? {}) as HeaderBag,
    );
    const trimmedOrderCode = (orderCode ?? '').trim();
    if (!SAFE_ORDER_CODE_REGEX.test(trimmedOrderCode)) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã phiếu giữ hàng (orderCode) không hợp lệ.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const verifiedUser = await this.jwtVerifier.verifyRequestOptional(req);
    const filteredQuery = pickAllowedQuery(
      query,
      ALLOWED_STOREFRONT_RESERVATION_LOOKUP_QUERY_KEYS,
    );
    const headerPhone = readSingleReqHeader(req, 'x-customer-phone')?.slice(0, 20);
    const resolvedPhone =
      (typeof filteredQuery.customerPhone === 'string' && filteredQuery.customerPhone) ||
      (typeof filteredQuery.phone === 'string' && filteredQuery.phone) ||
      headerPhone;
    if (resolvedPhone) {
      filteredQuery.customerPhone = resolvedPhone.slice(0, 20);
    }
    const qs = buildCanonicalQueryString(filteredQuery);

    const extraHeaders = this.buildInternalHeaders(correlationId, {
      portalScope: 'STOREFRONT',
      user: verifiedUser,
    });
    if (resolvedPhone) {
      extraHeaders['x-customer-phone'] = resolvedPhone.slice(0, 20);
    }

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.getOrderRmaServiceUrl()}/internal/reservations/in-store/${encodeURIComponent(trimmedOrderCode)}${qs ? `?${qs}` : ''}`,
      req,
      correlationId,
      timeoutMs: 10_000,
      extraHeaders,
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactStorefrontO2OPayload(payload),
    );
  }

  /**
   * POST /api/v1/storefront/reservations/in-store/:orderCode/cancel
   * Cancels an active in-store reservation (`HOLDING -> CANCELLED_BY_CUSTOMER`) with CSRF guard.
   */
  @Post([
    'api/v1/storefront/reservations/in-store/:orderCode/cancel',
    'bff/v1/storefront/reservations/in-store/:orderCode/cancel',
  ])
  @HttpCode(HttpStatus.OK)
  @UseGuards(StorefrontGuestReservationOriginGuard)
  async cancelInStoreReservation(
    @Param('orderCode') orderCode: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(
      (req.headers ?? {}) as HeaderBag,
    );
    const trimmedOrderCode = (orderCode ?? '').trim();
    if (!SAFE_ORDER_CODE_REGEX.test(trimmedOrderCode)) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã phiếu giữ hàng (orderCode) không hợp lệ.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const rawBody = asRecord(body) ?? {};
    const reason =
      typeof rawBody.reason === 'string' ? rawBody.reason.trim() : undefined;
    if (reason && reason.length > 300) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Lý do hủy phiếu giữ hàng không được vượt quá 300 ký tự.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const customerPhone =
      (typeof rawBody.customerPhone === 'string' && rawBody.customerPhone.trim().length > 0
        ? rawBody.customerPhone.trim().slice(0, 20)
        : undefined) ??
      (typeof rawBody.phone === 'string' && rawBody.phone.trim().length > 0
        ? rawBody.phone.trim().slice(0, 20)
        : undefined) ??
      readSingleReqHeader(req, 'x-customer-phone')?.slice(0, 20);

    const verifiedUser = await this.jwtVerifier.verifyRequestOptional(req);

    const forwardedBody: Record<string, unknown> = {
      ...(reason ? { reason } : {}),
      ...(customerPhone ? { customerPhone } : {}),
      ...(verifiedUser ? { userId: verifiedUser.sub } : {}),
    };

    const extraHeaders = this.buildInternalHeaders(correlationId, {
      portalScope: 'STOREFRONT',
      user: verifiedUser,
    });
    if (customerPhone) {
      extraHeaders['x-customer-phone'] = customerPhone;
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.getOrderRmaServiceUrl()}/internal/reservations/in-store/${encodeURIComponent(trimmedOrderCode)}/cancel`,
      req,
      body: forwardedBody,
      correlationId,
      timeoutMs: 15_000,
      extraHeaders,
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactStorefrontO2OPayload(payload),
    );
  }

  // ============================================================================
  // 2. Shortlink Deep-Link Redirect Route (`GET /go/:code`)
  // ============================================================================

  /**
   * GET /go/:code
   * Resolves a tracked shortlink via `catalog-lookbook (:4002)`, strictly enforces
   * `isAllowedShortlinkTargetUrl()` (anti Open-Redirect — returns 400 if disallowed),
   * and responds with HTTP 302 redirect (or 200 JSON envelope when `?format=json`).
   */
  @Get('go/:code')
  async resolveShortlinkRedirect(
    @Param('code') code: string,
    @Query('format') format: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(
      (req.headers ?? {}) as HeaderBag,
    );
    const trimmedCode = (code ?? '').trim();

    if (!SHORTLINK_CODE_REGEX.test(trimmedCode)) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã liên kết rút gọn (shortlink code) không hợp lệ.',
          { code: trimmedCode },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.getCatalogServiceUrl()}/internal/channel-listings/shortlinks/${encodeURIComponent(trimmedCode)}/resolve`,
      req,
      correlationId,
      timeoutMs: 8_000,
      extraHeaders: this.buildInternalHeaders(correlationId, {
        portalScope: 'STOREFRONT',
      }),
    });

    res.setHeader('Cache-Control', 'no-store');

    if (!upstream.ok) {
      this.proxy.sendProxyResponse(res, upstream, (payload) =>
        redactStorefrontO2OPayload(payload),
      );
      return;
    }

    const resolvedData = extractDataRecord(upstream.body);
    const rawTargetUrl =
      typeof resolvedData?.targetUrl === 'string'
        ? resolvedData.targetUrl.trim()
        : '';

    if (!rawTargetUrl || !isAllowedShortlinkTargetUrl(rawTargetUrl)) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Liên kết đích không nằm trong danh sách tên miền được phép chuyển hướng (Anti Open-Redirect).',
          {
            code: trimmedCode,
            reason: 'DISALLOWED_REDIRECT_TARGET',
          },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    if ((format ?? '').trim().toLowerCase() === 'json') {
      const sanitizedData = redactStorefrontO2OPayload({
        ...(resolvedData ?? {}),
        code:
          typeof resolvedData?.code === 'string'
            ? resolvedData.code
            : trimmedCode,
        targetUrl: rawTargetUrl,
      });
      res.status(HttpStatus.OK).json(
        createApiResponse(sanitizedData, {
          correlationId,
          service: this.config.serviceName,
        }),
      );
      return;
    }

    res.redirect(HttpStatus.FOUND, rawTargetUrl);
  }

  // ============================================================================
  // 3. Admin O2O Management Routes (`JwtAuthGuard` + `AdminPortalGuard`)
  // ============================================================================

  /**
   * GET /api/v1/admin/o2o/channel-listings
   * RBAC: `SUPER_ADMIN`, `CATALOG_AI_OPERATOR`.
   */
  @Get([
    'api/v1/admin/o2o/channel-listings',
    'bff/v1/admin/o2o/channel-listings',
  ])
  @UseGuards(JwtAuthGuard, AdminPortalGuard)
  @RequirePermissions(Permission.CATALOG_PRODUCT_WRITE)
  async listAdminChannelListings(
    @Query() query: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() currentUser?: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(
      (req.headers ?? {}) as HeaderBag,
    );
    const actor = this.assertAllowedAdminRoles(
      currentUser ?? req.user,
      CHANNEL_LISTING_ALLOWED_ROLES,
      'Quản lý liên kết đa kênh (Channel Listings)',
      correlationId,
    );

    const filteredQuery = pickAllowedQuery(
      query,
      ALLOWED_CHANNEL_LISTINGS_QUERY_KEYS,
    );
    const qs = buildCanonicalQueryString(filteredQuery);

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.getCatalogServiceUrl()}/internal/channel-listings${qs ? `?${qs}` : ''}`,
      req,
      correlationId,
      timeoutMs: 12_000,
      extraHeaders: this.buildInternalHeaders(correlationId, {
        portalScope: 'ADMIN_PORTAL',
        user: actor,
      }),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactAdminO2OPayload(payload, actor.roles),
    );
  }

  /**
   * GET /api/v1/admin/o2o/channel-listings/shortlinks/stats
   * RBAC: `SUPER_ADMIN`, `CATALOG_AI_OPERATOR`.
   */
  @Get([
    'api/v1/admin/o2o/channel-listings/shortlinks/stats',
    'bff/v1/admin/o2o/channel-listings/shortlinks/stats',
  ])
  @UseGuards(JwtAuthGuard, AdminPortalGuard)
  @RequirePermissions(Permission.CATALOG_PRODUCT_WRITE)
  async getAdminShortlinkStats(
    @Query() query: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() currentUser?: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(
      (req.headers ?? {}) as HeaderBag,
    );
    const actor = this.assertAllowedAdminRoles(
      currentUser ?? req.user,
      CHANNEL_LISTING_ALLOWED_ROLES,
      'Thống kê lượt bấm Shortlink đa kênh',
      correlationId,
    );

    const filteredQuery = pickAllowedQuery(
      query,
      ALLOWED_SHORTLINK_STATS_QUERY_KEYS,
    );
    const qs = buildCanonicalQueryString(filteredQuery);

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.getCatalogServiceUrl()}/internal/channel-listings/shortlinks/stats${qs ? `?${qs}` : ''}`,
      req,
      correlationId,
      timeoutMs: 12_000,
      extraHeaders: this.buildInternalHeaders(correlationId, {
        portalScope: 'ADMIN_PORTAL',
        user: actor,
      }),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactAdminO2OPayload(payload, actor.roles),
    );
  }

  /**
   * PUT /api/v1/admin/o2o/channel-listings
   * RBAC: `SUPER_ADMIN`, `CATALOG_AI_OPERATOR`.
   */
  @Put([
    'api/v1/admin/o2o/channel-listings',
    'bff/v1/admin/o2o/channel-listings',
  ])
  @UseGuards(JwtAuthGuard, AdminPortalGuard)
  @RequirePermissions(Permission.CATALOG_PRODUCT_WRITE)
  async upsertAdminChannelListing(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() currentUser?: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(
      (req.headers ?? {}) as HeaderBag,
    );
    const actor = this.assertAllowedAdminRoles(
      currentUser ?? req.user,
      CHANNEL_LISTING_ALLOWED_ROLES,
      'Cập nhật liên kết đa kênh (Channel Listings)',
      correlationId,
    );

    const parsed = UpsertChannelListingRequestSchema.safeParse(body);
    if (!parsed.success) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          parsed.error.issues[0]?.message ??
            'Dữ liệu liên kết đa kênh không hợp lệ.',
          parsed.error.flatten(),
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    // Anti Open-Redirect defense at admin write boundary as well
    const disallowedFields: string[] = [];
    if (
      parsed.data.shopeeUrl &&
      !isAllowedShortlinkTargetUrl(parsed.data.shopeeUrl)
    ) {
      disallowedFields.push('shopeeUrl');
    }
    if (
      parsed.data.lazadaUrl &&
      !isAllowedShortlinkTargetUrl(parsed.data.lazadaUrl)
    ) {
      disallowedFields.push('lazadaUrl');
    }
    if (
      parsed.data.storefrontUrl &&
      !parsed.data.storefrontUrl.startsWith('/') &&
      !isAllowedShortlinkTargetUrl(parsed.data.storefrontUrl)
    ) {
      disallowedFields.push('storefrontUrl');
    }
    if (disallowedFields.length > 0) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'URL kênh bán không nằm trong danh sách tên miền được phép (Anti Open-Redirect).',
          { disallowedFields },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const forwardedBody = {
      ...parsed.data,
      updatedBy: actor.email || actor.sub,
    };

    const upstream = await this.proxy.request({
      method: 'PUT',
      url: `${this.getCatalogServiceUrl()}/internal/channel-listings`,
      req,
      body: forwardedBody,
      correlationId,
      timeoutMs: 12_000,
      extraHeaders: this.buildInternalHeaders(correlationId, {
        portalScope: 'ADMIN_PORTAL',
        user: actor,
      }),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const dataObj = extractDataRecord(upstream.body);
      const resourceId =
        typeof dataObj?.id === 'string'
          ? dataObj.id
          : parsed.data.skuId ?? parsed.data.productId;
      const [revalResult] = await Promise.all([
        this.cacheInvalidation
          ? this.cacheInvalidation.invalidateAndRevalidate(
              ['storefront', 'products', 'showrooms', 'channel-listings', 'bootstrap'],
              ['/', '/bo-suu-tap', '/cua-hang'],
              correlationId,
              ['storefront:showrooms*'],
            )
          : Promise.resolve(null),
        this.audit
          ? this.audit.record({
              actorId: actor.sub,
              actorEmail: actor.email,
              action: 'O2O_CHANNEL_LISTING_UPSERTED',
              resourceType: 'CATALOG_CHANNEL_LISTING',
              resourceId,
              beforeJsonb: null,
              afterJsonb: dataObj,
              correlationId,
              ipAddress: this.proxy.extractClientIp(req),
            })
          : Promise.resolve(undefined),
      ]);
      revalidation = revalResult;
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.attachO2ORevalidationMeta(
        redactAdminO2OPayload(payload, actor.roles),
        revalidation,
      ),
    );
  }

  /**
   * DELETE /api/v1/admin/o2o/channel-listings/:id
   * RBAC: `SUPER_ADMIN`, `CATALOG_AI_OPERATOR`.
   */
  @Delete([
    'api/v1/admin/o2o/channel-listings/:id',
    'bff/v1/admin/o2o/channel-listings/:id',
  ])
  @UseGuards(JwtAuthGuard, AdminPortalGuard)
  @RequirePermissions(Permission.CATALOG_PRODUCT_WRITE)
  async deleteAdminChannelListing(
    @Param('id') id: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() currentUser?: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(
      (req.headers ?? {}) as HeaderBag,
    );
    const actor = this.assertAllowedAdminRoles(
      currentUser ?? req.user,
      CHANNEL_LISTING_ALLOWED_ROLES,
      'Xóa liên kết đa kênh (Channel Listings)',
      correlationId,
    );

    const trimmedId = (id ?? '').trim();
    if (!SAFE_RESOURCE_ID_REGEX.test(trimmedId)) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã liên kết đa kênh (id) không hợp lệ.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'DELETE',
      url: `${this.getCatalogServiceUrl()}/internal/channel-listings/${encodeURIComponent(trimmedId)}`,
      req,
      correlationId,
      timeoutMs: 12_000,
      extraHeaders: this.buildInternalHeaders(correlationId, {
        portalScope: 'ADMIN_PORTAL',
        user: actor,
      }),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const [revalResult] = await Promise.all([
        this.cacheInvalidation
          ? this.cacheInvalidation.invalidateAndRevalidate(
              ['storefront', 'products', 'showrooms', 'channel-listings', 'bootstrap'],
              ['/', '/bo-suu-tap', '/cua-hang'],
              correlationId,
              ['storefront:showrooms*'],
            )
          : Promise.resolve(null),
        this.audit
          ? this.audit.record({
              actorId: actor.sub,
              actorEmail: actor.email,
              action: 'O2O_CHANNEL_LISTING_DELETED',
              resourceType: 'CATALOG_CHANNEL_LISTING',
              resourceId: trimmedId,
              beforeJsonb: null,
              afterJsonb: { deletedId: trimmedId },
              correlationId,
              ipAddress: this.proxy.extractClientIp(req),
            })
          : Promise.resolve(undefined),
      ]);
      revalidation = revalResult;
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.attachO2ORevalidationMeta(
        redactAdminO2OPayload(payload, actor.roles),
        revalidation,
      ),
    );
  }

  /**
   * GET /api/v1/admin/o2o/showrooms
   * RBAC: `SUPER_ADMIN`, `WAREHOUSE_MANAGER`.
   */
  @Get(['api/v1/admin/o2o/showrooms', 'bff/v1/admin/o2o/showrooms'])
  @UseGuards(JwtAuthGuard, AdminPortalGuard)
  @RequirePermissions(Permission.INVENTORY_STOCK_WRITE)
  async listAdminShowrooms(
    @Query() query: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() currentUser?: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(
      (req.headers ?? {}) as HeaderBag,
    );
    const actor = this.assertAllowedAdminRoles(
      currentUser ?? req.user,
      SHOWROOM_ADMIN_ALLOWED_ROLES,
      'Quản lý danh sách Showroom O2O',
      correlationId,
    );

    const filteredQuery = pickAllowedQuery(
      query,
      ALLOWED_ADMIN_SHOWROOMS_QUERY_KEYS,
    );
    const qs = buildCanonicalQueryString(filteredQuery);

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.getInventoryServiceUrl()}/internal/showrooms${qs ? `?${qs}` : ''}`,
      req,
      correlationId,
      timeoutMs: 12_000,
      extraHeaders: this.buildInternalHeaders(correlationId, {
        portalScope: 'ADMIN_PORTAL',
        user: actor,
      }),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactAdminO2OPayload(payload, actor.roles),
    );
  }

  /**
   * PUT /api/v1/admin/o2o/showrooms/:warehouseId/geo
   * RBAC: `SUPER_ADMIN`, `WAREHOUSE_MANAGER`.
   */
  @Put([
    'api/v1/admin/o2o/showrooms/:warehouseId/geo',
    'bff/v1/admin/o2o/showrooms/:warehouseId/geo',
  ])
  @UseGuards(JwtAuthGuard, AdminPortalGuard)
  @RequirePermissions(Permission.INVENTORY_STOCK_WRITE)
  async updateAdminShowroomGeo(
    @Param('warehouseId') warehouseId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() currentUser?: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(
      (req.headers ?? {}) as HeaderBag,
    );
    const actor = this.assertAllowedAdminRoles(
      currentUser ?? req.user,
      SHOWROOM_ADMIN_ALLOWED_ROLES,
      'Cập nhật tọa độ & thông tin Showroom O2O',
      correlationId,
    );

    const trimmedWarehouseId = (warehouseId ?? '').trim();
    if (!SAFE_RESOURCE_ID_REGEX.test(trimmedWarehouseId)) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã kho / showroom (warehouseId) không hợp lệ.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const parsed = UpsertShowroomGeoRequestSchema.safeParse(body);
    if (!parsed.success) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          parsed.error.issues[0]?.message ??
            'Dữ liệu địa lý showroom không hợp lệ.',
          parsed.error.flatten(),
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'PUT',
      url: `${this.getInventoryServiceUrl()}/internal/showrooms/${encodeURIComponent(trimmedWarehouseId)}/geo`,
      req,
      body: parsed.data,
      correlationId,
      timeoutMs: 12_000,
      extraHeaders: this.buildInternalHeaders(correlationId, {
        portalScope: 'ADMIN_PORTAL',
        user: actor,
      }),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const [revalResult] = await Promise.all([
        this.cacheInvalidation
          ? this.cacheInvalidation.invalidateAndRevalidate(
              ['storefront', 'products', 'showrooms', 'bootstrap'],
              ['/', '/bo-suu-tap', '/cua-hang'],
              correlationId,
              ['storefront:showrooms*'],
            )
          : Promise.resolve(null),
        this.audit
          ? this.audit.record({
              actorId: actor.sub,
              actorEmail: actor.email,
              action: 'O2O_SHOWROOM_GEO_UPDATED',
              resourceType: 'SHOWROOM_WAREHOUSE',
              resourceId: trimmedWarehouseId,
              beforeJsonb: null,
              afterJsonb:
                extractDataRecord(upstream.body) ??
                (parsed.data as unknown as Record<string, unknown>),
              correlationId,
              ipAddress: this.proxy.extractClientIp(req),
            })
          : Promise.resolve(undefined),
      ]);
      revalidation = revalResult;
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.attachO2ORevalidationMeta(
        redactAdminO2OPayload(payload, actor.roles),
        revalidation,
      ),
    );
  }

  /**
   * GET /api/v1/admin/o2o/reservations
   * RBAC: `SUPER_ADMIN`, `ORDER_STAFF`, `WAREHOUSE_MANAGER`.
   * Applies Layer-5 `redactRestrictedFields()` for all non-`SUPER_ADMIN` roles.
   */
  @Get(['api/v1/admin/o2o/reservations', 'bff/v1/admin/o2o/reservations'])
  @UseGuards(JwtAuthGuard, AdminPortalGuard)
  @RequireAnyPermission(Permission.ORDER_MANAGE, Permission.INVENTORY_STOCK_WRITE)
  async listAdminReservations(
    @Query() query: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() currentUser?: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(
      (req.headers ?? {}) as HeaderBag,
    );
    const actor = this.assertAllowedAdminRoles(
      currentUser ?? req.user,
      RESERVATION_ADMIN_ALLOWED_ROLES,
      'Danh sách phiếu giữ mẫu tại showroom',
      correlationId,
    );

    const filteredQuery = pickAllowedQuery(
      query,
      ALLOWED_ADMIN_RESERVATIONS_QUERY_KEYS,
    );
    const qs = buildCanonicalQueryString(filteredQuery);

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.getOrderRmaServiceUrl()}/internal/reservations/in-store${qs ? `?${qs}` : ''}`,
      req,
      correlationId,
      timeoutMs: 12_000,
      extraHeaders: this.buildInternalHeaders(correlationId, {
        portalScope: 'ADMIN_PORTAL',
        user: actor,
      }),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      redactAdminO2OPayload(payload, actor.roles),
    );
  }

  /**
   * POST /api/v1/admin/o2o/reservations/:orderCode/check-in
   * RBAC: `SUPER_ADMIN`, `ORDER_STAFF`, `WAREHOUSE_MANAGER`.
   * Applies Layer-5 `redactRestrictedFields()` for all non-`SUPER_ADMIN` roles.
   */
  @Post([
    'api/v1/admin/o2o/reservations/:orderCode/check-in',
    'bff/v1/admin/o2o/reservations/:orderCode/check-in',
  ])
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard, AdminPortalGuard)
  @RequireAnyPermission(Permission.ORDER_MANAGE, Permission.INVENTORY_STOCK_WRITE)
  async checkInAdminReservation(
    @Param('orderCode') orderCode: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() currentUser?: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(
      (req.headers ?? {}) as HeaderBag,
    );
    const actor = this.assertAllowedAdminRoles(
      currentUser ?? req.user,
      RESERVATION_ADMIN_ALLOWED_ROLES,
      'Check-in phiếu giữ mẫu tại showroom',
      correlationId,
    );

    const trimmedOrderCode = (orderCode ?? '').trim();
    if (!SAFE_ORDER_CODE_REGEX.test(trimmedOrderCode)) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã phiếu giữ hàng (orderCode) không hợp lệ.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const rawBody = asRecord(body) ?? {};
    const note =
      typeof rawBody.note === 'string' ? rawBody.note.trim().slice(0, 300) : undefined;

    const forwardedBody: Record<string, unknown> = {
      ...(note ? { note } : {}),
      checkedInByUserId: actor.sub,
      checkedInByEmail: actor.email,
      staffActorId: actor.sub,
      staffActorEmail: actor.email,
      actorRoles: actor.roles,
    };

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.getOrderRmaServiceUrl()}/internal/reservations/in-store/${encodeURIComponent(trimmedOrderCode)}/check-in`,
      req,
      body: forwardedBody,
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildInternalHeaders(correlationId, {
        portalScope: 'ADMIN_PORTAL',
        user: actor,
      }),
    });

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const [revalResult] = await Promise.all([
        this.cacheInvalidation
          ? this.cacheInvalidation.invalidateAndRevalidate(
              ['storefront', 'products', 'rack', 'showrooms'],
              ['/', '/bo-suu-tap', '/cua-hang'],
              correlationId,
              ['storefront:showrooms*'],
            )
          : Promise.resolve(null),
        this.audit
          ? this.audit.record({
              actorId: actor.sub,
              actorEmail: actor.email,
              action: 'O2O_RESERVATION_CHECKED_IN',
              resourceType: 'IN_STORE_RESERVATION',
              resourceId: trimmedOrderCode,
              beforeJsonb: null,
              afterJsonb: redactAdminO2OPayload(
                extractDataRecord(upstream.body),
                actor.roles,
              ),
              correlationId,
              ipAddress: this.proxy.extractClientIp(req),
            })
          : Promise.resolve(undefined),
        emitBffOrderUpdatedRealtimeNonFatal({
          orderCode: trimmedOrderCode,
          payload: {
            source: 'o2o-check-in',
            reservationStatus: 'CHECKED_IN',
          },
          redis: this.redis,
          realtimeGateway: this.realtimeGateway,
          rootRealtimeGateway: this.rootRealtimeGateway,
        }),
      ]);
      revalidation = revalResult;
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.attachO2ORevalidationMeta(
        redactAdminO2OPayload(payload, actor.roles),
        revalidation,
      ),
    );
  }

  private attachO2ORevalidationMeta(
    payload: unknown,
    revalidation: RevalidationResult | null,
  ): unknown {
    if (!revalidation) return payload;
    const rec = asRecord(payload);
    if (!rec) return payload;
    const existingMeta = asRecord(rec.meta) ?? {};
    return {
      ...rec,
      meta: {
        ...existingMeta,
        revalidation,
      },
    };
  }

  private async requestFirstMountedO2OUrls(
    urls: readonly string[],
    req: Request,
    body: Record<string, unknown>,
    correlationId: string,
    extraHeaders: Record<string, string>,
  ): Promise<ProxyResponseResult> {
    let lastRes: ProxyResponseResult | null = null;
    for (const url of urls) {
      const candidate = await this.proxy.request({
        method: 'POST',
        url,
        req,
        body,
        correlationId,
        timeoutMs: 15_000,
        extraHeaders,
      });
      lastRes = candidate;
      if (!isNestRouteMissing404(candidate)) {
        return candidate;
      }
    }
    return lastRes!;
  }

  /**
   * POST /api/v1/admin/o2o/reservations/:orderCode/complete-pos
   * Atomically settles an O2O `HOLDING` or `CHECKED_IN` reservation at counter POS (`CASH | POS_CARD | VIETQR`).
   * RBAC: `SUPER_ADMIN` (with 2FA), `ORDER_STAFF`, `WAREHOUSE_MANAGER`.
   */
  @Post([
    'api/v1/admin/o2o/reservations/:orderCode/complete-pos',
    'bff/v1/admin/o2o/reservations/:orderCode/complete-pos',
  ])
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard, AdminPortalGuard)
  @RequireAnyPermission(Permission.ORDER_MANAGE, Permission.INVENTORY_STOCK_WRITE)
  async completePosAdminReservation(
    @Param('orderCode') orderCode: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() currentUser?: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(
      (req.headers ?? {}) as HeaderBag,
    );
    const actor = this.assertAllowedAdminRoles(
      currentUser ?? req.user,
      RESERVATION_ADMIN_ALLOWED_ROLES,
      'Chốt thu tiền POS phiếu giữ mẫu tại showroom',
      correlationId,
    );

    const trimmedOrderCode = (orderCode ?? '').trim();
    if (!SAFE_ORDER_CODE_REGEX.test(trimmedOrderCode)) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã phiếu giữ hàng (orderCode) không hợp lệ.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const parsed = CompleteO2OReservationPosDtoSchema.safeParse(body);
    if (!parsed.success) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          parsed.error.issues[0]?.message ??
            'Phương thức thu tiền POS tại quầy không hợp lệ (chỉ nhận CASH, POS_CARD, VIETQR).',
          parsed.error.flatten(),
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const encodedCode = encodeURIComponent(trimmedOrderCode);
    const forwardedBody: Record<string, unknown> = {
      paymentMethod: parsed.data.paymentMethod,
      actorId: parsed.data.actorId ?? actor.sub,
      actorEmail: actor.email,
      ...(parsed.data.note ? { note: parsed.data.note } : {}),
    };
    const extraHeaders = this.buildInternalHeaders(correlationId, {
      portalScope: 'ADMIN_PORTAL',
      user: actor,
    });

    const upstream = await this.requestFirstMountedO2OUrls(
      [
        `${this.getOrderRmaServiceUrl()}/internal/showrooms/reservations/${encodedCode}/complete-pos`,
        `${this.getOrderRmaServiceUrl()}/internal/reservations/in-store/${encodedCode}/complete-pos`,
        `${this.getInventoryServiceUrl()}/internal/showrooms/reservations/${encodedCode}/complete-pos`,
      ],
      req,
      forwardedBody,
      correlationId,
      extraHeaders,
    );

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const [revalResult] = await Promise.all([
        this.cacheInvalidation
          ? this.cacheInvalidation.invalidateAndRevalidate(
              ['storefront', 'products', 'rack', 'showrooms'],
              ['/', '/bo-suu-tap', '/cua-hang'],
              correlationId,
              ['storefront:showrooms*'],
            )
          : Promise.resolve(null),
        this.audit
          ? this.audit.record({
              actorId: actor.sub,
              actorEmail: actor.email,
              action: 'O2O_RESERVATION_COMPLETED_POS',
              resourceType: 'IN_STORE_RESERVATION',
              resourceId: trimmedOrderCode,
              beforeJsonb: null,
              afterJsonb: redactAdminO2OPayload(
                extractDataRecord(upstream.body),
                actor.roles,
              ),
              correlationId,
              ipAddress: this.proxy.extractClientIp(req),
            })
          : Promise.resolve(undefined),
        emitBffOrderUpdatedRealtimeNonFatal({
          orderCode: trimmedOrderCode,
          payload: {
            source: 'o2o-complete-pos',
            status: 'COMPLETED',
            paymentMethod: parsed.data.paymentMethod,
          },
          redis: this.redis,
          realtimeGateway: this.realtimeGateway,
          rootRealtimeGateway: this.rootRealtimeGateway,
        }),
      ]);
      revalidation = revalResult;
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.attachO2ORevalidationMeta(
        redactAdminO2OPayload(payload, actor.roles),
        revalidation,
      ),
    );
  }

  /**
   * POST /api/v1/admin/o2o/reservations/:orderCode/release
   * Releases reserved stock back to showroom shelf from either `HOLDING` or `CHECKED_IN`.
   * RBAC: `SUPER_ADMIN` (with 2FA), `ORDER_STAFF`, `WAREHOUSE_MANAGER`.
   */
  @Post([
    'api/v1/admin/o2o/reservations/:orderCode/release',
    'bff/v1/admin/o2o/reservations/:orderCode/release',
  ])
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard, AdminPortalGuard)
  @RequireAnyPermission(Permission.ORDER_MANAGE, Permission.INVENTORY_STOCK_WRITE)
  async releaseAdminReservation(
    @Param('orderCode') orderCode: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() currentUser?: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(
      (req.headers ?? {}) as HeaderBag,
    );
    const actor = this.assertAllowedAdminRoles(
      currentUser ?? req.user,
      RESERVATION_ADMIN_ALLOWED_ROLES,
      'Nhả kệ phiếu giữ mẫu tại showroom',
      correlationId,
    );

    const trimmedOrderCode = (orderCode ?? '').trim();
    if (!SAFE_ORDER_CODE_REGEX.test(trimmedOrderCode)) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã phiếu giữ hàng (orderCode) không hợp lệ.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const parsed = ReleaseO2OReservationDtoSchema.safeParse(body);
    if (!parsed.success) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          parsed.error.issues[0]?.message ??
            'Dữ liệu nhả kệ phiếu giữ mẫu không hợp lệ.',
          parsed.error.flatten(),
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const encodedCode = encodeURIComponent(trimmedOrderCode);
    const reasonText = parsed.data?.reason ?? parsed.data?.note;
    const forwardedBody: Record<string, unknown> = {
      ...(reasonText ? { reason: reasonText } : {}),
      ...(parsed.data?.note ? { note: parsed.data.note } : {}),
      actorId: parsed.data?.actorId ?? actor.sub,
      actorLabel: actor.email,
      cancelledBy: actor.email,
    };
    const extraHeaders = this.buildInternalHeaders(correlationId, {
      portalScope: 'ADMIN_PORTAL',
      user: actor,
    });

    const upstream = await this.requestFirstMountedO2OUrls(
      [
        `${this.getOrderRmaServiceUrl()}/internal/showrooms/reservations/${encodedCode}/release`,
        `${this.getOrderRmaServiceUrl()}/internal/reservations/in-store/${encodedCode}/release`,
        `${this.getOrderRmaServiceUrl()}/internal/reservations/in-store/${encodedCode}/cancel`,
        `${this.getInventoryServiceUrl()}/internal/showrooms/reservations/${encodedCode}/release`,
      ],
      req,
      forwardedBody,
      correlationId,
      extraHeaders,
    );

    let revalidation: RevalidationResult | null = null;
    if (upstream.ok) {
      const [revalResult] = await Promise.all([
        this.cacheInvalidation
          ? this.cacheInvalidation.invalidateAndRevalidate(
              ['storefront', 'products', 'rack', 'showrooms'],
              ['/', '/bo-suu-tap', '/cua-hang'],
              correlationId,
              ['storefront:showrooms*'],
            )
          : Promise.resolve(null),
        this.audit
          ? this.audit.record({
              actorId: actor.sub,
              actorEmail: actor.email,
              action: 'O2O_RESERVATION_RELEASED',
              resourceType: 'IN_STORE_RESERVATION',
              resourceId: trimmedOrderCode,
              beforeJsonb: null,
              afterJsonb: redactAdminO2OPayload(
                extractDataRecord(upstream.body),
                actor.roles,
              ),
              correlationId,
              ipAddress: this.proxy.extractClientIp(req),
            })
          : Promise.resolve(undefined),
        emitBffOrderUpdatedRealtimeNonFatal({
          orderCode: trimmedOrderCode,
          payload: {
            source: 'o2o-release',
            status: 'CANCELLED',
          },
          redis: this.redis,
          realtimeGateway: this.realtimeGateway,
          rootRealtimeGateway: this.rootRealtimeGateway,
        }),
      ]);
      revalidation = revalResult;
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.attachO2ORevalidationMeta(
        redactAdminO2OPayload(payload, actor.roles),
        revalidation,
      ),
    );
  }
}
