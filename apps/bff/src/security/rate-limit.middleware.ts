import { Inject, Injectable, Optional, type NestMiddleware } from '@nestjs/common';
import { boundedMapSet, createApiErrorResponse, ErrorCode } from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import type { NextFunction, Request, Response } from 'express';
import { PublicOriginLearnerService } from '../common/public-origin-learner.service';
import { BffRedisService } from '../common/redis.service';
import { BFF_CONFIG_TOKEN, type BffConfig } from '../config/env';
import { extractTrustedClientIp, isLoadTestBypassAllowed } from './client-ip';

const SEASON_AI_RESTYLE_PATH_RE = /^\/bff\/v1\/(?:storefront\/)?seasons\/[^/]+\/ai-restyle$/;
const IN_STORE_RESERVATION_CREATE_PATH_RE =
  /^\/(?:api|bff)\/v1\/storefront\/reservations\/in-store$/;
const IN_STORE_RESERVATION_LOOKUP_PATH_RE =
  /^\/(?:api|bff)\/v1\/storefront\/reservations\/in-store\/[^/]+$/;
const IN_STORE_RESERVATION_CANCEL_PATH_RE =
  /^\/(?:api|bff)\/v1\/storefront\/reservations\/in-store\/[^/]+\/cancel$/;
const PUBLIC_SUPPLIER_PORTAL_READ_PATH_RE =
  /^\/(?:api|bff)\/v1\/public\/supplier-portal\/[^/]+$/;
const PUBLIC_SUPPLIER_PORTAL_WRITE_PATH_RE =
  /^\/(?:api|bff)\/v1\/public\/supplier-portal\/[^/]+\/(?:proposals|upload-image)$/;
const PUBLIC_KOL_PORTAL_READ_PATH_RE =
  /^\/(?:api|bff)\/v1\/public\/kol-portal\/(?:oauth\/[^/]+\/callback|[^/]+|[^/]+\/oauth\/[^/]+\/start)$/;
const PUBLIC_KOL_PORTAL_WRITE_PATH_RE =
  /^\/(?:api|bff)\/v1\/public\/kol-portal\/[^/]+\/(?:videos|oauth\/[^/]+\/start)$/;
const AUTH_OAUTH_START_PATH_RE =
  /^\/(?:api|bff)\/v1\/(?:storefront\/)?auth\/oauth\/[^/]+\/start$/;
const ADMIN_AGENCY_SETTINGS_GROUP_PATH_RE =
  /^\/(?:api|bff)\/v1\/admin\/agency-settings\/[^/]+$/;
const PAYMENT_SHIPPING_WEBHOOK_PATH_RE =
  /^\/(?:api|bff)\/v1\/(?:(?:storefront\/)?payments\/(?:webhooks\/[^/]+|vnpay\/ipn|momo\/ipn|payos\/webhook|sepay\/webhook)|webhooks\/shipping\/[^/]+)$/;
const PUBLIC_EINVOICE_REQUEST_PATH_RE =
  /^\/(?:api|bff)\/v1\/(?:storefront\/)?orders\/[^/]+\/einvoice-request$/;

export function normalizeRateLimitPathname(rawUrl: string): string {
  const rawPath = (rawUrl.split(/[?#]/)[0] ?? '').trim();
  if (!rawPath) {
    return '';
  }
  const collapsed = rawPath.replace(/\/+/g, '/');
  const trimmed =
    collapsed.length > 1 && collapsed.endsWith('/')
      ? collapsed.slice(0, -1)
      : collapsed;
  return trimmed.toLowerCase();
}

interface RateLimitRule {
  bucket: string;
  limit: number;
  windowSeconds: number;
  matches: (method: string, pathname: string) => boolean;
}

const RATE_LIMIT_RULES: readonly RateLimitRule[] = [
  {
    bucket: 'auth_login',
    limit: 30,
    windowSeconds: 60,
    matches: (method, pathname) =>
      method === 'POST' &&
      (pathname === '/api/v1/auth/login' ||
        pathname === '/bff/v1/auth/login' ||
        pathname === '/bff/v1/storefront/auth/login'),
  },
  {
    bucket: 'auth_register',
    limit: 10,
    windowSeconds: 60,
    matches: (method, pathname) =>
      method === 'POST' &&
      (pathname === '/api/v1/auth/register' ||
        pathname === '/bff/v1/auth/register' ||
        pathname === '/bff/v1/storefront/auth/register'),
  },
  {
    bucket: 'auth_first_run_status',
    limit: 60,
    windowSeconds: 60,
    matches: (method, pathname) =>
      method === 'GET' &&
      (pathname === '/api/v1/auth/first-run-status' ||
        pathname === '/bff/v1/auth/first-run-status' ||
        pathname === '/bff/v1/storefront/auth/first-run-status'),
  },
  {
    bucket: 'auth_first_run_claim',
    limit: 10,
    windowSeconds: 60,
    matches: (method, pathname) =>
      method === 'POST' &&
      (pathname === '/api/v1/auth/first-run-claim' ||
        pathname === '/bff/v1/auth/first-run-claim' ||
        pathname === '/bff/v1/storefront/auth/first-run-claim'),
  },
  {
    bucket: 'auth_reset_password',
    limit: 10,
    windowSeconds: 60,
    matches: (method, pathname) =>
      method === 'POST' &&
      (pathname === '/api/v1/auth/reset-password' ||
        pathname === '/bff/v1/auth/reset-password' ||
        pathname === '/bff/v1/storefront/auth/reset-password' ||
        pathname === '/api/v1/auth/forgot-password' ||
        pathname === '/bff/v1/auth/forgot-password' ||
        pathname === '/bff/v1/storefront/auth/forgot-password' ||
        pathname === '/api/v1/auth/recovery-reset-password' ||
        pathname === '/bff/v1/auth/recovery-reset-password' ||
        pathname === '/bff/v1/storefront/auth/recovery-reset-password'),
  },
  {
    bucket: 'public_agency_profile',
    limit: 120,
    windowSeconds: 60,
    matches: (method, pathname) =>
      method === 'GET' &&
      (pathname === '/api/v1/public/agency-profile' ||
        pathname === '/bff/v1/public/agency-profile' ||
        pathname === '/bff/v1/storefront/public/agency-profile' ||
        pathname === '/api/v1/storefront/public/agency-profile'),
  },
  {
    bucket: 'auth_oauth_start',
    limit: 30,
    windowSeconds: 60,
    matches: (method, pathname) =>
      method === 'GET' && AUTH_OAUTH_START_PATH_RE.test(pathname),
  },
  {
    bucket: 'auth_oauth_exchange',
    limit: 20,
    windowSeconds: 60,
    matches: (method, pathname) =>
      method === 'POST' &&
      (pathname === '/api/v1/auth/oauth/exchange' ||
        pathname === '/bff/v1/auth/oauth/exchange' ||
        pathname === '/bff/v1/storefront/auth/oauth/exchange'),
  },
  {
    bucket: 'auth_refresh',
    limit: 60,
    windowSeconds: 60,
    matches: (method, pathname) =>
      method === 'POST' &&
      (pathname === '/api/v1/auth/refresh' ||
        pathname === '/bff/v1/auth/refresh' ||
        pathname === '/bff/v1/storefront/auth/refresh'),
  },
  {
    bucket: 'auth_password_stepup',
    limit: 10,
    windowSeconds: 60,
    matches: (method, pathname) =>
      (method === 'POST' &&
        (pathname === '/api/v1/auth/change-password' ||
          pathname === '/bff/v1/auth/change-password' ||
          pathname === '/bff/v1/storefront/auth/change-password' ||
          pathname === '/api/v1/auth/me/recovery-codes/regenerate' ||
          pathname === '/bff/v1/auth/me/recovery-codes/regenerate' ||
          pathname === '/bff/v1/storefront/auth/me/recovery-codes/regenerate')) ||
      (method === 'PATCH' &&
        (pathname === '/api/v1/auth/me/profile' ||
          pathname === '/bff/v1/auth/me/profile' ||
          pathname === '/bff/v1/storefront/auth/me/profile')) ||
      (method === 'PUT' && ADMIN_AGENCY_SETTINGS_GROUP_PATH_RE.test(pathname)),
  },
  {
    bucket: 'auth_2fa',
    limit: 20,
    windowSeconds: 60,
    matches: (method, pathname) =>
      method === 'POST' &&
      (pathname === '/api/v1/auth/2fa' ||
        pathname.startsWith('/api/v1/auth/2fa/') ||
        pathname === '/bff/v1/auth/2fa' ||
        pathname.startsWith('/bff/v1/auth/2fa/') ||
        pathname === '/bff/v1/storefront/auth/2fa' ||
        pathname.startsWith('/bff/v1/storefront/auth/2fa/')),
  },
  {
    bucket: 'ai_season_restyle',
    limit: 15,
    windowSeconds: 60,
    matches: (method, pathname) =>
      method === 'POST' && SEASON_AI_RESTYLE_PATH_RE.test(pathname),
  },
  {
    bucket: 'tryon_sessions',
    limit: 30,
    windowSeconds: 60,
    matches: (method, pathname) =>
      method === 'POST' &&
      (pathname === '/bff/v1/storefront/tryon/sessions' ||
        pathname === '/bff/v1/tryon/sessions'),
  },
  {
    bucket: 'promo_evaluate',
    limit: 60,
    windowSeconds: 60,
    matches: (method, pathname) =>
      method === 'POST' &&
      (pathname === '/bff/v1/storefront/promotions/evaluate' ||
        pathname === '/bff/v1/promotions/evaluate'),
  },
  {
    bucket: 'checkout_orders',
    limit: 120,
    windowSeconds: 60,
    matches: (method, pathname) =>
      method === 'POST' &&
      (pathname === '/bff/v1/storefront/orders' || pathname === '/bff/v1/orders'),
  },
  {
    bucket: 'public_order_lookup',
    limit: 30,
    windowSeconds: 60,
    matches: (method, pathname) =>
      (method === 'GET' || method === 'POST') &&
      (pathname === '/bff/v1/storefront/orders/lookup' ||
        pathname.startsWith('/bff/v1/storefront/orders/lookup/') ||
        pathname === '/api/v1/storefront/orders/lookup' ||
        pathname.startsWith('/api/v1/storefront/orders/lookup/') ||
        pathname === '/bff/v1/orders/lookup' ||
        pathname.startsWith('/bff/v1/orders/lookup/') ||
        pathname.startsWith('/bff/v1/storefront/orders/email-access/') ||
        pathname.startsWith('/api/v1/storefront/orders/email-access/') ||
        pathname.startsWith('/bff/v1/orders/email-access/')),
  },
  {
    bucket: 'in_store_reservation_create',
    limit: 10,
    windowSeconds: 60,
    matches: (method, pathname) =>
      method === 'POST' && IN_STORE_RESERVATION_CREATE_PATH_RE.test(pathname),
  },
  {
    bucket: 'in_store_reservation_lookup',
    limit: 20,
    windowSeconds: 60,
    matches: (method, pathname) =>
      method === 'GET' && IN_STORE_RESERVATION_LOOKUP_PATH_RE.test(pathname),
  },
  {
    bucket: 'in_store_reservation_cancel',
    limit: 10,
    windowSeconds: 60,
    matches: (method, pathname) =>
      method === 'POST' && IN_STORE_RESERVATION_CANCEL_PATH_RE.test(pathname),
  },
  {
    bucket: 'public_receipt_verify',
    limit: 60,
    windowSeconds: 60,
    matches: (method, pathname) =>
      method === 'GET' &&
      (pathname.startsWith('/bff/v1/storefront/receipts/verify/') ||
        pathname.startsWith('/bff/v1/receipts/verify/')),
  },
  {
    bucket: 'public_growth_alerts_newsletter',
    limit: 30,
    windowSeconds: 60,
    matches: (method, pathname) =>
      method === 'POST' &&
      (pathname === '/bff/v1/storefront/newsletter' ||
        pathname === '/bff/v1/newsletter' ||
        pathname === '/bff/v1/storefront/alerts/back-in-stock' ||
        pathname === '/bff/v1/alerts/back-in-stock'),
  },
  {
    bucket: 'public_growth_telemetry',
    limit: 120,
    windowSeconds: 60,
    matches: (method, pathname) =>
      method === 'POST' &&
      (pathname === '/bff/v1/storefront/attribution/track' ||
        pathname === '/bff/v1/attribution/track' ||
        pathname === '/bff/v1/storefront/events/pixel' ||
        pathname === '/bff/v1/events/pixel'),
  },
  {
    bucket: 'omnichannel_webhooks',
    limit: 600,
    windowSeconds: 60,
    matches: (method, pathname) =>
      (method === 'GET' || method === 'POST') &&
      (pathname.startsWith('/webhooks/omnichannel/') ||
        pathname.startsWith('/api/v1/webhooks/omnichannel/') ||
        pathname.startsWith('/bff/v1/webhooks/omnichannel/')),
  },
  {
    bucket: 'payment_shipping_webhooks',
    limit: 600,
    windowSeconds: 60,
    matches: (method, pathname) =>
      (method === 'GET' || method === 'POST') &&
      PAYMENT_SHIPPING_WEBHOOK_PATH_RE.test(pathname),
  },
  {
    bucket: 'public_einvoice_request',
    limit: 15,
    windowSeconds: 60,
    matches: (method, pathname) =>
      method === 'POST' && PUBLIC_EINVOICE_REQUEST_PATH_RE.test(pathname),
  },
  {
    bucket: 'public_supplier_portal_read',
    limit: 60,
    windowSeconds: 60,
    matches: (method, pathname) =>
      method === 'GET' && PUBLIC_SUPPLIER_PORTAL_READ_PATH_RE.test(pathname),
  },
  {
    bucket: 'public_supplier_portal_write',
    limit: 20,
    windowSeconds: 60,
    matches: (method, pathname) =>
      method === 'POST' && PUBLIC_SUPPLIER_PORTAL_WRITE_PATH_RE.test(pathname),
  },
  {
    bucket: 'public_kol_portal_read',
    limit: 60,
    windowSeconds: 60,
    matches: (method, pathname) =>
      method === 'GET' && PUBLIC_KOL_PORTAL_READ_PATH_RE.test(pathname),
  },
  {
    bucket: 'public_kol_portal_write',
    limit: 20,
    windowSeconds: 60,
    matches: (method, pathname) =>
      method === 'POST' && PUBLIC_KOL_PORTAL_WRITE_PATH_RE.test(pathname),
  },
];

@Injectable()
export class TieredRateLimitMiddleware implements NestMiddleware {
  private readonly memoryWindows = new Map<string, number[]>();

  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(BffRedisService) private readonly redis: BffRedisService,
    @Optional()
    @Inject(PublicOriginLearnerService)
    private readonly publicOriginLearner?: PublicOriginLearnerService,
  ) {}

  async use(req: Request, res: Response, next: NextFunction): Promise<void> {
    this.publicOriginLearner?.observeRequest(req);
    const method = req.method.toUpperCase();
    const pathname = normalizeRateLimitPathname(req.originalUrl || req.url || '');

    const rule = RATE_LIMIT_RULES.find((item) => item.matches(method, pathname));
    if (!rule) {
      next();
      return;
    }

    // Allow explicit load-test bypass ONLY in NODE_ENV=test or explicit ALLOW_LOAD_TEST_BYPASS=true in non-prod
    const bypassHeader = req.headers['x-load-test-bypass'];
    if (isLoadTestBypassAllowed(this.config) && bypassHeader === '1') {
      res.setHeader('X-RateLimit-Limit', String(rule.limit));
      res.setHeader('X-RateLimit-Remaining', String(rule.limit));
      next();
      return;
    }

    const clientIp = this.extractClientIp(req);
    const { count, retryAfterSeconds } = await this.incrementWindow(
      rule.bucket,
      clientIp,
      rule.windowSeconds,
    );

    const remaining = Math.max(0, rule.limit - count);
    res.setHeader('X-RateLimit-Limit', String(rule.limit));
    res.setHeader('X-RateLimit-Remaining', String(remaining));

    if (count > rule.limit) {
      const retryAfter = Math.max(1, retryAfterSeconds);
      res.setHeader('Retry-After', String(retryAfter));
      const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
      res.status(429).json(
        createApiErrorResponse(
          ErrorCode.RATE_LIMITED,
          `Rate limit exceeded for ${rule.bucket} (${rule.limit} requests per ${rule.windowSeconds}s). Retry after ${retryAfter}s.`,
          {
            bucket: rule.bucket,
            limit: rule.limit,
            windowSeconds: rule.windowSeconds,
            retryAfterSeconds: retryAfter,
          },
          {
            correlationId,
            service: this.config.serviceName,
          },
        ),
      );
      return;
    }

    next();
  }

  private async incrementWindow(
    bucket: string,
    clientIp: string,
    windowSeconds: number,
  ): Promise<{ count: number; retryAfterSeconds: number }> {
    const nowMs = Date.now();
    const windowMs = windowSeconds * 1000;
    const currentSlot = Math.floor(nowMs / windowMs);
    const prevSlot = currentSlot - 1;
    const elapsedRatio = (nowMs % windowMs) / windowMs;
    const prevWeight = 1 - elapsedRatio;

    const currentKey = `rl:bff:${bucket}:${clientIp}:${currentSlot}`;
    const prevKey = `rl:bff:${bucket}:${clientIp}:${prevSlot}`;

    // Redis-backed sliding-window approximation with automatic in-memory fallback
    const currentRes = await this.redis.incrWithTtlSafe(currentKey, windowSeconds * 2);
    if (currentRes !== null) {
      const prevRaw = await this.redis.getSafe(prevKey);
      const prevCount = prevRaw ? Number.parseInt(prevRaw, 10) || 0 : 0;
      const weightedCount = Math.ceil(prevCount * prevWeight) + currentRes.count;
      const retryAfterSeconds = Math.max(1, Math.ceil((windowMs - (nowMs % windowMs)) / 1000));
      return { count: weightedCount, retryAfterSeconds };
    }

    // In-memory exact sliding window fallback
    const memKey = `${bucket}:${clientIp}`;
    const cutoff = nowMs - windowMs;
    const existing = this.memoryWindows.get(memKey) ?? [];
    const active = existing.filter((ts) => ts > cutoff);
    active.push(nowMs);
    boundedMapSet(
      this.memoryWindows,
      memKey,
      active,
      2_000,
      (timestamps) => timestamps.length === 0 || timestamps[timestamps.length - 1] <= cutoff,
    );

    const oldest = active[0] ?? nowMs;
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - nowMs) / 1000));
    return { count: active.length, retryAfterSeconds };
  }

  extractClientIp(req: Request): string {
    return extractTrustedClientIp(req, this.config.trustProxyCidrs);
  }
}
