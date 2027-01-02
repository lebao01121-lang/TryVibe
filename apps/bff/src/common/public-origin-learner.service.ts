import { Inject, Injectable } from '@nestjs/common';
import { deriveStorefrontOriginFromPublicOrigin } from '@atelier/db-client';
import type { Request } from 'express';
import { BFF_CONFIG_TOKEN, isProductionRuntime, type BffConfig } from '../config/env';
import { DEV_TUNNEL_ORIGIN_REGEX } from './http-compression.middleware';
import { HttpProxyService } from './http-proxy.service';

function readFirstHeaderValue(raw: string | string[] | undefined): string | null {
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (typeof first !== 'string') return null;
  const part = first.split(',')[0]?.trim() ?? '';
  return part.length > 0 ? part : null;
}

@Injectable()
export class PublicOriginLearnerService {
  private lastSyncedOrigin: string | null = null;
  private inflightOrigin: string | null = null;

  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
  ) {}

  getLastSyncedOrigin(): string | null {
    return this.lastSyncedOrigin;
  }

  observeRequest(req: Request): void {
    try {
      const candidate = this.extractTrustedHttpsStorefrontOrigin(req);
      if (
        !candidate ||
        candidate === this.lastSyncedOrigin ||
        candidate === this.inflightOrigin
      ) {
        return;
      }

      const notifyBaseUrl =
        this.config.notifyReviewServiceUrl ||
        this.config.upstreams?.notifyReviewUrl;
      if (!notifyBaseUrl) {
        return;
      }

      this.inflightOrigin = candidate;
      void Promise.resolve(
        this.proxy.request({
          method: 'POST',
          url: `${notifyBaseUrl}/internal/runtime-config/public-origin`,
          body: { origin: candidate },
          timeoutMs: 3_000,
          disableRetry: true,
          extraHeaders: {
            'x-internal-secret': this.config.internalServiceSecret,
          },
        }),
      )
        .then((res) => {
          if (res?.ok) {
            this.lastSyncedOrigin = candidate;
          }
        })
        .catch(() => undefined)
        .finally(() => {
          if (this.inflightOrigin === candidate) {
            this.inflightOrigin = null;
          }
        });
    } catch {
      // Non-fatal background observer
    }
  }

  private extractTrustedHttpsStorefrontOrigin(req: Request): string | null {
    const headers = req?.headers;
    if (!headers) return null;

    // V-08: Disable runtime public origin learning completely in production.
    const isProd =
      isProductionRuntime(this.config.nodeEnv, this.config.appEnv) ||
      isProductionRuntime('', process.env.APP_ENV);
    if (isProd) {
      return null;
    }

    const isExplicitDev =
      this.config.nodeEnv.trim().toLowerCase() === 'development' &&
      (this.config.appEnv ?? process.env.APP_ENV ?? '').trim().toLowerCase() !== 'staging';
    const configuredOrigins = new Set<string>(
      [
        ...(this.config.corsAllowedOrigins ?? []),
        ...(this.config.csrfAllowedOrigins ?? []),
      ]
        .map((o) => o.trim().replace(/\/+$/, '').toLowerCase())
        .filter(Boolean),
    );

    const rawOriginHeader = readFirstHeaderValue(headers.origin);
    if (rawOriginHeader) {
      const normalizedRaw = rawOriginHeader.replace(/\/+$/, '');
      const derived = deriveStorefrontOriginFromPublicOrigin(normalizedRaw);
      if (!derived || !derived.startsWith('https://')) {
        return null;
      }
      const trustedByTunnel =
        isExplicitDev &&
        (DEV_TUNNEL_ORIGIN_REGEX.test(normalizedRaw) ||
          DEV_TUNNEL_ORIGIN_REGEX.test(derived));
      const trustedByAllowlist =
        configuredOrigins.has(normalizedRaw.toLowerCase()) ||
        configuredOrigins.has(derived.toLowerCase());
      return trustedByTunnel || trustedByAllowlist ? derived : null;
    }

    const forwardedProto = readFirstHeaderValue(
      headers['x-forwarded-proto'] as string | string[] | undefined,
    );
    const forwardedHost = readFirstHeaderValue(
      headers['x-forwarded-host'] as string | string[] | undefined,
    );
    if (
      !forwardedProto ||
      forwardedProto.toLowerCase() !== 'https' ||
      !forwardedHost
    ) {
      return null;
    }

    const candidateUrl = `https://${forwardedHost}`;
    const derived = deriveStorefrontOriginFromPublicOrigin(candidateUrl);
    if (!derived || !derived.startsWith('https://')) {
      return null;
    }

    const trustedByTunnel =
      isExplicitDev &&
      (DEV_TUNNEL_ORIGIN_REGEX.test(candidateUrl) ||
        DEV_TUNNEL_ORIGIN_REGEX.test(derived));
    const trustedByAllowlist =
      configuredOrigins.has(candidateUrl.toLowerCase()) ||
      configuredOrigins.has(derived.toLowerCase());

    return trustedByTunnel || trustedByAllowlist ? derived : null;
  }
}
