import * as crypto from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { verifyInternalSecretToken } from '@atelier/observability';
import { BFF_CONFIG_TOKEN, type BffConfig } from '../config/env';

export interface VerifiedGuestOrderToken {
  typ: 'guest_order_scope';
  sub: string;
  sid: string;
  ord: string;
  emailMasked: string;
  iat: number;
  exp: number;
}

export interface IssueGuestOrderTokenInput {
  guestSessionId: string;
  sessionId: string;
  orderCode: string;
  maskedEmail: string;
  ttlSeconds?: number;
}

export interface VerifyGuestOrderTokenExpected {
  guestSessionId?: string;
  sessionId?: string;
  orderCode?: string;
}

const DEFAULT_GUEST_ORDER_TOKEN_TTL_SECONDS = 900;

const timingSafeStringEqual = verifyInternalSecretToken;

@Injectable()
export class GuestOrderTokenService {
  constructor(@Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig) {}

  private getSigningSecret(): string {
    const candidate =
      this.config.guestOrderTokenSecret?.trim() ||
      this.config.internalServiceSecret?.trim() ||
      '';
    if (!candidate) {
      throw new Error('GuestOrderTokenService signing secret is not configured.');
    }
    return candidate;
  }

  issue(input: IssueGuestOrderTokenInput): { token: string; expiresAt: string } {
    const ttlSeconds =
      typeof input.ttlSeconds === 'number' &&
      Number.isFinite(input.ttlSeconds) &&
      input.ttlSeconds > 0
        ? Math.trunc(input.ttlSeconds)
        : DEFAULT_GUEST_ORDER_TOKEN_TTL_SECONDS;

    const iat = Math.floor(Date.now() / 1000);
    const exp = iat + ttlSeconds;
    const payload: VerifiedGuestOrderToken = {
      typ: 'guest_order_scope',
      sub: input.guestSessionId.trim(),
      sid: input.sessionId.trim(),
      ord: input.orderCode.trim().toUpperCase(),
      emailMasked: input.maskedEmail.trim(),
      iat,
      exp,
    };

    const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sigB64 = crypto
      .createHmac('sha256', this.getSigningSecret())
      .update(payloadB64, 'utf8')
      .digest('base64url');

    return {
      token: `${payloadB64}.${sigB64}`,
      expiresAt: new Date(exp * 1000).toISOString(),
    };
  }

  verify(
    rawToken: string | null | undefined,
    expected?: VerifyGuestOrderTokenExpected,
  ): VerifiedGuestOrderToken | null {
    if (typeof rawToken !== 'string') {
      return null;
    }
    const trimmed = rawToken.trim();
    if (!trimmed) {
      return null;
    }
    const parts = trimmed.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      return null;
    }

    const [payloadB64, sigB64] = parts;
    let secret: string;
    try {
      secret = this.getSigningSecret();
    } catch {
      return null;
    }

    const expectedSigB64 = crypto
      .createHmac('sha256', secret)
      .update(payloadB64, 'utf8')
      .digest('base64url');

    if (!timingSafeStringEqual(sigB64, expectedSigB64)) {
      return null;
    }

    let parsed: unknown;
    try {
      const jsonStr = Buffer.from(payloadB64, 'base64url').toString('utf8');
      parsed = JSON.parse(jsonStr);
    } catch {
      return null;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }

    const rec = parsed as Record<string, unknown>;
    if (
      rec.typ !== 'guest_order_scope' ||
      typeof rec.sub !== 'string' ||
      rec.sub.trim().length === 0 ||
      typeof rec.sid !== 'string' ||
      rec.sid.trim().length === 0 ||
      typeof rec.ord !== 'string' ||
      rec.ord.trim().length === 0 ||
      typeof rec.emailMasked !== 'string' ||
      typeof rec.iat !== 'number' ||
      !Number.isFinite(rec.iat) ||
      typeof rec.exp !== 'number' ||
      !Number.isFinite(rec.exp)
    ) {
      return null;
    }

    const nowSeconds = Math.floor(Date.now() / 1000);
    if (nowSeconds >= rec.exp) {
      return null;
    }

    const verified: VerifiedGuestOrderToken = {
      typ: 'guest_order_scope',
      sub: rec.sub,
      sid: rec.sid,
      ord: rec.ord.toUpperCase(),
      emailMasked: rec.emailMasked,
      iat: Math.trunc(rec.iat),
      exp: Math.trunc(rec.exp),
    };

    if (
      expected?.guestSessionId !== undefined &&
      !timingSafeStringEqual(verified.sub, expected.guestSessionId.trim())
    ) {
      return null;
    }
    if (
      expected?.sessionId !== undefined &&
      !timingSafeStringEqual(verified.sid, expected.sessionId.trim())
    ) {
      return null;
    }
    if (
      expected?.orderCode !== undefined &&
      !timingSafeStringEqual(verified.ord, expected.orderCode.trim().toUpperCase())
    ) {
      return null;
    }

    return verified;
  }
}
