import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import {
  asRecord,
  createApiErrorResponse,
  createApiResponse,
  ErrorCode,
  SubmitKolPortalVideoInputSchema,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, isProductionRuntime, type HeaderBag } from '@atelier/observability';
import type { Request, Response } from 'express';
import { HttpProxyService } from '../common/http-proxy.service';
import { stripStorefrontSensitiveFields } from '../common/sanitize';
import { BFF_CONFIG_TOKEN, type BffConfig } from '../config/env';

export const KOL_PORTAL_TOKEN_RE = /^[a-f0-9]{32,128}$/i;

const FORBIDDEN_PUBLIC_KOL_KEYS = new Set([
  'bankAccountNo',
  'payoutBankAccount',
  'payout_bank_account',
  'bankBin',
  'bank_bin',
  'payoutBankName',
  'payout_bank_name',
  'payoutAccountHolder',
  'payout_account_holder',
  'taxCodeOrCccd',
  'tax_code_or_cccd',
  'email',
  'phone',
  'tokenHash',
  'token_hash',
  'rawToken',
  'buyerFingerprint',
  'buyer_fingerprint',
  'encryptedTokensPayload',
  'encrypted_tokens_payload',
  'payloadIv',
  'payload_iv',
  'payloadAuthTag',
  'payload_auth_tag',
  'cogsVnd',
  'seedingCogsVnd',
  'unitCostVnd',
  'wacVnd',
  'grossProfitVnd',
]);

function deepScrubPublicKolPayload(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => deepScrubPublicKolPayload(item));
  }
  const obj = asRecord(value);
  if (!obj) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(obj)) {
    if (FORBIDDEN_PUBLIC_KOL_KEYS.has(key)) {
      continue;
    }
    out[key] = deepScrubPublicKolPayload(val);
  }
  return out;
}

function unwrapUpstreamData(body: unknown): Record<string, unknown> | null {
  const root = asRecord(body);
  if (!root) return null;
  return root.data !== undefined ? asRecord(root.data) : root;
}

function normalizeOrigin(raw: string | undefined): string | null {
  if (!raw?.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.origin;
    }
  } catch {
    return null;
  }
  return null;
}

function buildTrustedKolPortalOrigins(config: BffConfig): { allowed: Set<string>; fallback: string } {
  const allowed = new Set<string>();
  const candidates = [...(config.corsAllowedOrigins ?? []), config.storefrontUrl];
  for (const entry of candidates) {
    const origin = normalizeOrigin(entry);
    if (origin) allowed.add(origin);
  }
  if (!isProductionRuntime(config.nodeEnv)) {
    for (const devOrigin of [
      'http://localhost:3000',
      'http://localhost:3001',
      'http://127.0.0.1:3000',
      'http://127.0.0.1:3001',
    ]) {
      allowed.add(devOrigin);
    }
  }
  const fallback =
    normalizeOrigin(config.storefrontUrl) ??
    Array.from(allowed)[0] ??
    'http://localhost:3000';
  return { allowed, fallback };
}

function detectTrustedPublicOrigin(req: Request, config: BffConfig): string {
  const { allowed, fallback } = buildTrustedKolPortalOrigins(config);
  const xfProto =
    typeof req.headers['x-forwarded-proto'] === 'string'
      ? req.headers['x-forwarded-proto'].split(',')[0]!.trim()
      : '';
  const xfHost =
    typeof req.headers['x-forwarded-host'] === 'string'
      ? req.headers['x-forwarded-host'].split(',')[0]!.trim()
      : '';
  if (xfProto && xfHost && /^https?$/i.test(xfProto) && /^[a-z0-9.:-]+$/i.test(xfHost)) {
    const candidate = normalizeOrigin(`${xfProto.toLowerCase()}://${xfHost}`);
    if (candidate && allowed.has(candidate)) {
      return candidate;
    }
  }
  const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
  const parsedOrigin = normalizeOrigin(originHeader);
  if (parsedOrigin && allowed.has(parsedOrigin)) {
    return parsedOrigin;
  }
  return fallback;
}

function renderOAuthPopupHtml(params: {
  ok: boolean;
  platform: string;
  portalOrigin: string;
  messageVi: string;
}): string {
  const safeTargetOrigin = (() => {
    try {
      return new URL(params.portalOrigin).origin;
    } catch {
      return 'http://localhost:3001';
    }
  })();
  const payloadJson = JSON.stringify({
    type: 'TRYVIBE_KOL_CREATOR_OAUTH_RESULT',
    ok: params.ok,
    platform: params.platform,
    messageVi: params.messageVi,
  }).replace(/</g, '\\u003c');
  const originJson = JSON.stringify(safeTargetOrigin).replace(/</g, '\\u003c');
  const escapedMsg = params.messageVi
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

  return `<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <title>Kết nối tài khoản nhà sáng tạo · TryVibe</title>
</head>
<body style="font-family:system-ui,-apple-system,sans-serif;background:#0F1012;color:#F5F5F7;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px;">
  <div style="max-width:420px;border:1px solid rgba(255,255,255,0.12);border-radius:14px;padding:24px;background:#17181C;text-align:center;">
    <p style="font-size:15px;line-height:1.5;margin:0 0 12px;">${escapedMsg}</p>
    <p style="font-size:12px;color:#A1A1AA;margin:0;">Cửa sổ này sẽ tự đóng sau giây lát...</p>
  </div>
  <script>
    (function () {
      try {
        if (window.opener && !window.opener.closed) {
          window.opener.postMessage(${payloadJson}, ${originJson});
        }
      } catch (_) {}
      setTimeout(function () { window.close(); }, 600);
    })();
  </script>
</body>
</html>`;
}

@Controller(['api/v1/public/kol-portal', 'bff/v1/public/kol-portal'])
export class PublicKolPortalController {
  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
  ) {}

  private get paymentPromoBaseUrl(): string {
    return this.config.upstreams?.paymentPromoUrl || this.config.paymentPromoServiceUrl;
  }

  private buildInternalHeaders(): Record<string, string> {
    return {
      'x-internal-secret': this.config.internalServiceSecret,
    };
  }

  private validateTokenOrSend400(
    rawToken: string,
    res: Response,
    correlationId: string,
  ): string | null {
    const token = typeof rawToken === 'string' ? rawToken.trim() : '';
    if (!KOL_PORTAL_TOKEN_RE.test(token)) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Liên kết Cổng đối tác KOL không đúng định dạng bảo mật. Vui lòng kiểm tra lại đường dẫn được đội ngũ Marketing TryVibe cung cấp.',
          { field: 'token' },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return null;
    }
    return token;
  }

  private sendUpstreamPortalError(
    res: Response,
    status: number,
    correlationId: string,
    fallbackMessage: string,
    upstreamBody?: unknown,
  ): void {
    const root = asRecord(upstreamBody);
    const errObj = asRecord(root?.error);
    const rawMsg =
      (typeof errObj?.message === 'string' && errObj.message.trim()) ||
      (typeof root?.message === 'string' && root.message.trim()) ||
      '';
    const httpStatus = status >= 400 && status < 600 ? status : HttpStatus.BAD_GATEWAY;
    const code =
      httpStatus === HttpStatus.NOT_FOUND
        ? ErrorCode.NOT_FOUND
        : httpStatus === HttpStatus.UNAUTHORIZED
          ? ErrorCode.UNAUTHORIZED
          : httpStatus === HttpStatus.FORBIDDEN
            ? ErrorCode.FORBIDDEN
            : httpStatus === HttpStatus.CONFLICT
              ? ErrorCode.CONFLICT
              : httpStatus === HttpStatus.BAD_REQUEST
                ? ErrorCode.VALIDATION_ERROR
                : ErrorCode.DEPENDENCY_UNAVAILABLE;
    const message =
      httpStatus === HttpStatus.NOT_FOUND ||
      httpStatus === HttpStatus.UNAUTHORIZED ||
      httpStatus === HttpStatus.FORBIDDEN
        ? 'Liên kết Cổng đối tác KOL không hợp lệ, đã hết hạn hoặc đã được thu hồi. Vui lòng liên hệ đội ngũ Marketing TryVibe để nhận liên kết mới.'
        : rawMsg || fallbackMessage;

    res.setHeader('Cache-Control', 'no-store');
    res.status(httpStatus).json(
      createApiErrorResponse(code, message, undefined, {
        correlationId,
        service: this.config.serviceName,
      }),
    );
  }

  @Get('oauth/:platform/callback')
  async handleCreatorOAuthCallback(
    @Param('platform') platform: string,
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.paymentPromoBaseUrl}/internal/marketing/public-kol-portal/oauth/${encodeURIComponent(platform)}/callback`,
      body: {
        code: typeof query.code === 'string' ? query.code : undefined,
        state: typeof query.state === 'string' ? query.state : undefined,
        error: typeof query.error === 'string' ? query.error : undefined,
      },
      correlationId,
      extraHeaders: this.buildInternalHeaders(),
      timeoutMs: 12_000,
    });

    const data = unwrapUpstreamData(upstream.body);
    const ok = Boolean(upstream.ok && data?.ok);
    const { allowed, fallback } = buildTrustedKolPortalOrigins(this.config);
    const rawReturnedOrigin =
      typeof data?.portalOrigin === 'string' ? normalizeOrigin(data.portalOrigin) : null;
    const portalOrigin =
      rawReturnedOrigin && allowed.has(rawReturnedOrigin)
        ? rawReturnedOrigin
        : detectTrustedPublicOrigin(req, this.config) || fallback;
    const messageVi =
      typeof data?.messageVi === 'string' && data.messageVi
        ? data.messageVi
        : ok
          ? 'Đã liên kết bảo mật tài khoản nhà sáng tạo thành công.'
          : 'Không thể hoàn tất xác thực OAuth nhà sáng tạo. Vui lòng thử lại.';

    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.status(upstream.ok ? HttpStatus.OK : HttpStatus.BAD_REQUEST).send(
      renderOAuthPopupHtml({
        ok,
        platform,
        portalOrigin,
        messageVi,
      }),
    );
  }

  @Get(':token')
  async getPublicKolPortal(
    @Param('token') rawToken: string,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const token = this.validateTokenOrSend400(rawToken, res, correlationId);
    if (!token) return;

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.paymentPromoBaseUrl}/internal/marketing/public-kol-portal/${encodeURIComponent(token)}`,
      correlationId,
      extraHeaders: this.buildInternalHeaders(),
      timeoutMs: 8000,
    });

    if (!upstream.ok) {
      this.sendUpstreamPortalError(
        res,
        upstream.status,
        correlationId,
        'Không thể tải thông tin Cổng đối tác KOL.',
        upstream.body,
      );
      return;
    }

    const rawData = unwrapUpstreamData(upstream.body) ?? {};
    const rawProfile = asRecord(rawData.profile);
    const sanitized =
      asRecord(deepScrubPublicKolPayload(stripStorefrontSensitiveFields(rawData))) ?? {};
    const sanitizedProfile = asRecord(sanitized.profile);
    if (
      sanitizedProfile &&
      typeof rawProfile?.commissionRateBps === 'number' &&
      Number.isFinite(rawProfile.commissionRateBps)
    ) {
      sanitizedProfile.commissionRateBps = rawProfile.commissionRateBps;
    }

    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).json(
      createApiResponse(sanitized, {
        correlationId,
        service: this.config.serviceName,
      }),
    );
  }

  @Get(':token/oauth/:platform/start')
  async startCreatorOAuthGet(
    @Param('token') rawToken: string,
    @Param('platform') platform: string,
    @Query('redirect') redirect: string | undefined,
    @Query('portalOrigin') portalOriginQuery: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    await this.handleStartCreatorOAuth(
      rawToken,
      platform,
      { redirect: redirect === '1' || redirect === 'true', portalOrigin: portalOriginQuery },
      req,
      res,
    );
  }

  @Post(':token/oauth/:platform/start')
  @HttpCode(HttpStatus.OK)
  async startCreatorOAuthPost(
    @Param('token') rawToken: string,
    @Param('platform') platform: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const bodyObj = asRecord(body);
    await this.handleStartCreatorOAuth(
      rawToken,
      platform,
      {
        redirect: bodyObj?.redirect === true,
        portalOrigin: typeof bodyObj?.portalOrigin === 'string' ? bodyObj.portalOrigin : undefined,
      },
      req,
      res,
    );
  }

  private async handleStartCreatorOAuth(
    rawToken: string,
    platform: string,
    opts: { redirect: boolean; portalOrigin?: string },
    req: Request,
    res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const token = this.validateTokenOrSend400(rawToken, res, correlationId);
    if (!token) return;

    const { allowed } = buildTrustedKolPortalOrigins(this.config);
    const detectedOrigin = detectTrustedPublicOrigin(req, this.config);
    let portalOrigin = detectedOrigin;
    if (opts.portalOrigin?.trim()) {
      const requestedOrigin = normalizeOrigin(opts.portalOrigin);
      if (!requestedOrigin || !allowed.has(requestedOrigin)) {
        res.setHeader('Cache-Control', 'no-store');
        res.status(HttpStatus.BAD_REQUEST).json(
          createApiErrorResponse(
            ErrorCode.VALIDATION_ERROR,
            'portalOrigin không nằm trong danh sách tên miền được phép (CORS allowlist).',
            undefined,
            { correlationId, service: this.config.serviceName },
          ),
        );
        return;
      }
      portalOrigin = requestedOrigin;
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.paymentPromoBaseUrl}/internal/marketing/public-kol-portal/${encodeURIComponent(token)}/oauth/${encodeURIComponent(platform)}/start`,
      body: {
        callbackBaseUrl: detectedOrigin,
        portalOrigin,
      },
      correlationId,
      extraHeaders: this.buildInternalHeaders(),
      timeoutMs: 8000,
    });

    if (!upstream.ok) {
      this.sendUpstreamPortalError(
        res,
        upstream.status,
        correlationId,
        'Không thể khởi tạo kết nối tài khoản nhà sáng tạo.',
        upstream.body,
      );
      return;
    }

    const data = unwrapUpstreamData(upstream.body) ?? {};
    if (opts.redirect && typeof data.authorizeUrl === 'string' && data.authorizeUrl.startsWith('https://')) {
      res.setHeader('Cache-Control', 'no-store');
      res.redirect(HttpStatus.FOUND, data.authorizeUrl);
      return;
    }

    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).json(
      createApiResponse(deepScrubPublicKolPayload(data), {
        correlationId,
        service: this.config.serviceName,
      }),
    );
  }

  @Post(':token/videos')
  @HttpCode(HttpStatus.CREATED)
  async submitPublicKolVideo(
    @Param('token') rawToken: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const token = this.validateTokenOrSend400(rawToken, res, correlationId);
    if (!token) return;

    const parsed = SubmitKolPortalVideoInputSchema.safeParse(body);
    if (!parsed.success) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thông tin gửi video chưa hợp lệ. Vui lòng dán đúng đường dẫn HTTPS chính thức từ TikTok, Facebook Reels, Instagram Reels hoặc YouTube Shorts.',
          { issues: parsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.paymentPromoBaseUrl}/internal/marketing/public-kol-portal/${encodeURIComponent(token)}/videos`,
      body: parsed.data,
      correlationId,
      extraHeaders: this.buildInternalHeaders(),
      timeoutMs: 10_000,
    });

    if (!upstream.ok) {
      this.sendUpstreamPortalError(
        res,
        upstream.status,
        correlationId,
        'Không thể ghi nhận video đối soát trên Cổng đối tác KOL.',
        upstream.body,
      );
      return;
    }

    const resultData = deepScrubPublicKolPayload(
      stripStorefrontSensitiveFields(unwrapUpstreamData(upstream.body) ?? upstream.body),
    );
    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.CREATED).json(
      createApiResponse(resultData, {
        correlationId,
        service: this.config.serviceName,
      }),
    );
  }
}
