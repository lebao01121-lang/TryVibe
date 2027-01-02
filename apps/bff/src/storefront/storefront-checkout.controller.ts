import * as crypto from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  asRecord,
  boundedMapSet,
  createApiErrorResponse,
  createApiResponse,
  ErrorCode,
  RmaExchangeMode,
  RmaType,
  RmaTypeSchema,
  Role,
  type JwtAccessPayload,
} from '@atelier/contracts';
import {
  isNestRouteMissing404,
  normalizeRmaForwardBody,
} from '../admin/admin-order-tax-enrichment.helper';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import type { Response } from 'express';
import {
  collectRawRequestBody,
  HttpProxyService,
} from '../common/http-proxy.service';
import {
  buildCanonicalQueryString,
  sanitizeMarginGuardResponse,
  stripStorefrontSensitiveFields,
} from '../common/sanitize';
import {
  BFF_CONFIG_TOKEN,
  isPaymentSimulationEnabled,
  isProductionRuntime,
  type BffConfig,
} from '../config/env';
import { CurrentUser, type AuthenticatedRequest } from '../security/auth-types';
import { CustomerAuthGuard } from '../security/guards';
import { JwtVerifierService } from '../security/jwt-verifier.service';
import {
  extractRawQueryString,
  extractWebhookForwardHeaders,
  resolveWebhookRawBody,
} from '../webhooks/public-webhooks.controller';

const MAX_RMA_EVIDENCE_BYTES = 5 * 1024 * 1024; // 5MB
const MAX_RMA_MULTIPART_BYTES = MAX_RMA_EVIDENCE_BYTES + 256 * 1024;
const PUBLIC_LOOKUP_RMA_RATE_LIMIT = 10;
const PUBLIC_LOOKUP_RMA_WINDOW_MS = 60_000;
const PUBLIC_EMAIL_ORDER_ACCESS_RATE_LIMIT = 30;
const PUBLIC_EMAIL_ORDER_ACCESS_WINDOW_MS = 60_000;
const SAFE_LOOKUP_ORDER_CODE_RE = /^[A-Za-z0-9._-]{3,64}$/;

export const PAYMENT_SIMULATION_DISABLED_CODE = 'PAYMENT_SIMULATION_DISABLED' as const;
export const PAYMENT_SIMULATION_DISABLED_MESSAGE =
  'Tính năng giả lập thanh toán SePay đã bị vô hiệu hóa trên môi trường production. Vui lòng thực hiện chuyển khoản thực qua mã VietQR SePay.';

type DetectedEvidenceImage = {
  valid: true;
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp';
  ext: 'jpg' | 'png' | 'webp';
};

function detectImageMagicBytes(
  buf: Buffer,
): DetectedEvidenceImage | { valid: false } {
  if (buf.length < 12) {
    return { valid: false };
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { valid: true, mimeType: 'image/jpeg', ext: 'jpg' };
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { valid: true, mimeType: 'image/png', ext: 'png' };
  }
  // WebP: RIFF....WEBP
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { valid: true, mimeType: 'image/webp', ext: 'webp' };
  }
  return { valid: false };
}

function parseFirstMultipartFile(
  rawBody: Buffer,
  contentType: string,
): { buffer: Buffer; fileName: string; mimeType?: string } | null {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  const boundary = boundaryMatch?.[1] || boundaryMatch?.[2];
  if (!boundary) {
    return null;
  }

  const delimiter = Buffer.from(`--${boundary}`, 'latin1');
  const headerSep = Buffer.from('\r\n\r\n', 'latin1');
  let cursor = rawBody.indexOf(delimiter);

  while (cursor !== -1) {
    const partStart = cursor + delimiter.length;
    if (
      rawBody[partStart] === 0x2d &&
      rawBody[partStart + 1] === 0x2d
    ) {
      break; // closing --boundary--
    }
    const nextBoundaryIdx = rawBody.indexOf(delimiter, partStart);
    if (nextBoundaryIdx === -1) {
      break;
    }

    const headerOffset =
      rawBody[partStart] === 0x0d && rawBody[partStart + 1] === 0x0a
        ? partStart + 2
        : partStart;
    const sepIdx = rawBody.indexOf(headerSep, headerOffset);
    if (sepIdx !== -1 && sepIdx < nextBoundaryIdx) {
      const headersText = rawBody.subarray(headerOffset, sepIdx).toString('utf8');
      const dispMatch = /filename="([^"]*)"/i.exec(headersText);
      const nameMatch = /\bname="([^"]*)"/i.exec(headersText);
      const isFilePart =
        Boolean(dispMatch) ||
        nameMatch?.[1] === 'file' ||
        nameMatch?.[1] === 'image';

      if (isFilePart) {
        let dataEnd = nextBoundaryIdx;
        if (
          dataEnd >= 2 &&
          rawBody[dataEnd - 2] === 0x0d &&
          rawBody[dataEnd - 1] === 0x0a
        ) {
          dataEnd -= 2;
        }
        const fileBuffer = rawBody.subarray(sepIdx + 4, dataEnd);
        const typeMatch = /content-type:\s*([^\r\n;]+)/i.exec(headersText);
        return {
          buffer: fileBuffer,
          fileName: dispMatch?.[1]?.trim() || 'rma-evidence.jpg',
          mimeType: typeMatch?.[1]?.trim().toLowerCase(),
        };
      }
    }

    cursor = nextBoundaryIdx;
  }

  return null;
}

function decodeBase64Payload(raw: string): Buffer {
  const trimmed = raw.trim();
  const dataUriMatch = /^data:([^;]+);base64,([\s\S]+)$/i.exec(trimmed);
  const b64 = (dataUriMatch ? dataUriMatch[2] : trimmed).replace(/\s+/g, '');
  return Buffer.from(b64, 'base64');
}

function sanitizeActivePromotionsEnvelope(payload: unknown): unknown {
  const stripped = stripStorefrontSensitiveFields(payload);
  if (!stripped || typeof stripped !== 'object' || Array.isArray(stripped)) {
    return stripped;
  }
  const root = stripped as Record<string, unknown>;
  const rawList = Array.isArray(root.data)
    ? root.data
    : root.data &&
        typeof root.data === 'object' &&
        !Array.isArray(root.data) &&
        Array.isArray((root.data as Record<string, unknown>).items)
      ? ((root.data as Record<string, unknown>).items as unknown[])
      : null;
  if (!rawList) {
    return stripped;
  }

  const nowMs = Date.now();
  const INTERNAL_PROMO_KEYS = new Set([
    'createdByActorType',
    'created_by_actor_type',
    'createdBy',
    'created_by',
    'internalNotes',
    'internal_notes',
    'rationale',
  ]);

  const filtered = rawList
    .filter((entry): entry is Record<string, unknown> => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return false;
      }
      const rec = entry as Record<string, unknown>;
      if (String(rec.status ?? '').toUpperCase() !== 'ACTIVE') {
        return false;
      }
      if (rec.isPrivate === true || rec.is_private === true) {
        return false;
      }
      if (typeof rec.startsAt === 'string') {
        const startMs = Date.parse(rec.startsAt);
        if (Number.isFinite(startMs) && startMs > nowMs) {
          return false;
        }
      }
      if (typeof rec.endsAt === 'string') {
        const endMs = Date.parse(rec.endsAt);
        if (Number.isFinite(endMs) && endMs < nowMs) {
          return false;
        }
      }
      const maxUses =
        rec.maxUses !== null && rec.maxUses !== undefined ? Number(rec.maxUses) : null;
      const usedCount = Number(rec.usedCount ?? 0);
      if (maxUses !== null && Number.isFinite(maxUses) && maxUses > 0 && usedCount >= maxUses) {
        return false;
      }
      return true;
    })
    .map((rec) => {
      const clean: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(rec)) {
        if (!INTERNAL_PROMO_KEYS.has(key)) {
          clean[key] = val;
        }
      }
      return clean;
    });

  return {
    ...root,
    data: filtered,
  };
}

function normalizeStage8LineItems(rawItems: unknown): unknown {
  if (!Array.isArray(rawItems)) {
    return rawItems;
  }
  return rawItems.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return entry;
    }
    const item = { ...(entry as Record<string, unknown>) };
    // [F-03] Unconditionally strip client-supplied cost fields so Margin Guard always queries authoritative WAC
    delete item.unitCostVnd;
    delete item.unit_cost_vnd;
    delete item.costPriceVnd;
    delete item.cost_price_vnd;
    const resolvedSizeCode =
      (typeof item.sizeCode === 'string' && item.sizeCode.trim()) ||
      (typeof item.size_code === 'string' && item.size_code.trim()) ||
      (typeof item.size === 'string' && item.size.trim()) ||
      undefined;
    if (resolvedSizeCode) {
      item.sizeCode = resolvedSizeCode;
    }
    return item;
  });
}

function normalizeStage8CheckoutBody(
  body: unknown,
  verifiedUserId: string | undefined,
  verifiedLoyaltyTier: string | undefined,
  options: { bindLoyaltyTier?: boolean } = {},
): Record<string, unknown> {
  const out: Record<string, unknown> =
    body && typeof body === 'object' && !Array.isArray(body)
      ? { ...(body as Record<string, unknown>) }
      : {};

  // Zero-trust userId binding: overwrite any client-supplied userId with verified JWT sub
  if (verifiedUserId) {
    out.userId = verifiedUserId;
  } else {
    delete out.userId;
  }

  // [F-03] Unconditionally strip client-spoofable VIP/first-order/discount fields
  delete out.loyaltyTier;
  delete out.loyalty_tier;
  delete out.isFirstOrder;
  delete out.is_first_order;
  delete out.isNewCustomer;
  delete out.is_new_customer;
  delete out.vipDiscountPct;
  delete out.vip_discount_pct;

  if (options.bindLoyaltyTier && verifiedUserId && verifiedLoyaltyTier) {
    out.loyaltyTier = verifiedLoyaltyTier;
  }

  if (Array.isArray(out.items)) {
    out.items = normalizeStage8LineItems(out.items);
  }

  // Normalize optional snake_case Stage 8 checkout/attribution aliases -> canonical camelCase
  const aliasPairs: ReadonlyArray<[string, string]> = [
    ['shipping_promo_code', 'shippingPromoCode'],
    ['loyalty_points_used', 'loyaltyPointsUsed'],
    ['utm_source', 'utmSource'],
    ['utm_medium', 'utmMedium'],
    ['utm_campaign', 'utmCampaign'],
    ['utm_content', 'utmContent'],
    ['affiliate_code', 'affiliateCode'],
    ['referral_code', 'referralCode'],
    ['landing_path', 'landingPath'],
    ['payment_method', 'paymentMethod'],
  ];
  for (const [snakeKey, camelKey] of aliasPairs) {
    if (out[camelKey] === undefined && out[snakeKey] !== undefined) {
      out[camelKey] = out[snakeKey];
    }
  }

  // Accept 'SEPAY' cleanly as an alias for canonical 'VIETQR' (backed by SePay MB Bank)
  if (typeof out.paymentMethod === 'string' && out.paymentMethod.trim().toUpperCase() === 'SEPAY') {
    out.paymentMethod = 'VIETQR';
  }

  return out;
}

@Controller('bff/v1/storefront')
export class StorefrontCheckoutController {
  private readonly lookupRmaRateWindows = new Map<string, number[]>();
  private readonly emailOrderAccessRateWindows = new Map<string, number[]>();

  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
    @Inject(JwtVerifierService) private readonly jwtVerifier: JwtVerifierService,
  ) {}

  // ============================================================================
  // Checkout & Order Tracking (proxied to order-rma:4006)
  // ============================================================================

  @Post('orders')
  @UseGuards(CustomerAuthGuard)
  async createOrder(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const extraHeaders = await this.resolveCallerHeaders(req);
    const forwardedBody = normalizeStage8CheckoutBody(
      body,
      extraHeaders['x-user-id'],
      extraHeaders['x-loyalty-tier'],
    );
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.orderRmaServiceUrl}/v1/orders`,
      req,
      body: forwardedBody,
      extraHeaders,
      timeoutMs: 20_000,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(stripStorefrontSensitiveFields(payload), [
        Role.CUSTOMER,
      ]),
    );
  }

  @Get('orders/me')
  @UseGuards(CustomerAuthGuard)
  async listMyOrders(
    @Query() query: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/me${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders: this.buildVerifiedHeaders(req, user),
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Get('orders/lookup')
  async lookupPublicOrder(
    @Query() query: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/public/lookup${qs ? `?${qs}` : ''}`,
      req,
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Get('orders/email-access/:code')
  async getOrderByEmailAccessToken(
    @Param('code') code: string,
    @Query('t') token: string | undefined,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    res.setHeader('Cache-Control', 'no-store');

    const trimmedCode = typeof code === 'string' ? code.trim() : '';
    if (!SAFE_LOOKUP_ORDER_CODE_RE.test(trimmedCode)) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã đơn hàng không hợp lệ.',
          { orderCode: trimmedCode || null },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const trimmedToken = typeof token === 'string' ? token.trim() : '';
    if (!trimmedToken || trimmedToken.length > 256) {
      res.status(HttpStatus.FORBIDDEN).json(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          'Liên kết xem nhanh đơn hàng từ email đã hết hạn hoặc không hợp lệ. Vui lòng xác nhận Số điện thoại hoặc Email đặt hàng để xem chi tiết.',
          { reason: 'EMAIL_ORDER_TOKEN_INVALID' },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    if (!this.consumeEmailOrderAccessRateSlot(req)) {
      res.setHeader('Retry-After', '60');
      res.status(HttpStatus.TOO_MANY_REQUESTS).json(
        createApiErrorResponse(
          ErrorCode.RATE_LIMITED,
          'Bạn đang truy cập liên kết đơn hàng quá nhanh. Vui lòng thử lại sau ít phút.',
          { bucket: 'public_email_order_access', retryAfterSeconds: 60 },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const clientIp =
      typeof this.proxy.extractClientIp === 'function'
        ? this.proxy.extractClientIp(req)
        : '127.0.0.1';
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/email-access/${encodeURIComponent(trimmedCode)}?t=${encodeURIComponent(trimmedToken)}`,
      correlationId,
      extraHeaders: {
        'x-client-ip': clientIp,
      },
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(stripStorefrontSensitiveFields(payload), [
        Role.CUSTOMER,
      ]),
    );
  }

  private consumeEmailOrderAccessRateSlot(req: AuthenticatedRequest): boolean {
    if (req.headers?.['x-load-test-bypass'] === '1' && !isProductionRuntime(this.config.nodeEnv, this.config.appEnv)) {
      return true;
    }
    const clientIp =
      typeof this.proxy.extractClientIp === 'function'
        ? this.proxy.extractClientIp(req)
        : '127.0.0.1';
    const nowMs = Date.now();
    const cutoff = nowMs - PUBLIC_EMAIL_ORDER_ACCESS_WINDOW_MS;
    const prev = (this.emailOrderAccessRateWindows.get(clientIp) ?? []).filter(
      (ts) => ts > cutoff,
    );
    if (prev.length >= PUBLIC_EMAIL_ORDER_ACCESS_RATE_LIMIT) {
      boundedMapSet(this.emailOrderAccessRateWindows, clientIp, prev, 2048);
      return false;
    }
    prev.push(nowMs);
    boundedMapSet(this.emailOrderAccessRateWindows, clientIp, prev, 2048);
    return true;
  }

  @Get('orders/:orderCode')
  @UseGuards(CustomerAuthGuard)
  async getOrderByCode(
    @Param('orderCode') orderCode: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const extraHeaders = await this.resolveCallerHeaders(req);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(orderCode)}`,
      req,
      extraHeaders,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Post('orders/:orderCode/cancel')
  @UseGuards(CustomerAuthGuard)
  @HttpCode(HttpStatus.OK)
  async cancelOrder(
    @Param('orderCode') orderCode: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const extraHeaders = await this.resolveCallerHeaders(req);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(orderCode)}/cancel`,
      req,
      body: body ?? {},
      extraHeaders,
      timeoutMs: 20_000,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Post('rma/evidence-upload')
  @UseGuards(CustomerAuthGuard)
  @HttpCode(HttpStatus.OK)
  async uploadRmaEvidence(
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const extraHeaders = await this.resolveCallerHeaders(req);
    if (!extraHeaders['x-user-id'] && !extraHeaders['x-guest-session-id']) {
      res.status(401).json(
        createApiErrorResponse(
          ErrorCode.UNAUTHORIZED,
          'Vui lòng đăng nhập hoặc cung cấp phiên khách hàng để tải lên ảnh minh chứng RMA.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const contentType = String(req.headers['content-type'] ?? 'application/json');
    const lowerContentType = contentType.toLowerCase();

    let fileBuffer: Buffer | null = null;
    let fileName = `rma-evidence-${crypto.randomUUID().slice(0, 8)}.jpg`;

    if (lowerContentType.includes('multipart/form-data')) {
      let rawBody: Buffer;
      try {
        rawBody = await collectRawRequestBody(req, MAX_RMA_MULTIPART_BYTES);
      } catch {
        res.status(413).json(
          createApiErrorResponse(
            ErrorCode.VALIDATION_ERROR,
            'Ảnh minh chứng RMA vượt quá giới hạn tối đa 5MB.',
            { maxBytes: MAX_RMA_EVIDENCE_BYTES },
            { correlationId, service: this.config.serviceName },
          ),
        );
        return;
      }

      const parsedPart = parseFirstMultipartFile(rawBody, contentType);
      if (!parsedPart || parsedPart.buffer.length === 0) {
        res.status(400).json(
          createApiErrorResponse(
            ErrorCode.VALIDATION_ERROR,
            'Không tìm thấy tệp ảnh hợp lệ trong yêu cầu multipart/form-data.',
            undefined,
            { correlationId, service: this.config.serviceName },
          ),
        );
        return;
      }
      fileBuffer = parsedPart.buffer;
      if (parsedPart.fileName) {
        fileName = parsedPart.fileName;
      }
    } else if (
      lowerContentType.startsWith('image/') ||
      lowerContentType.includes('application/octet-stream')
    ) {
      try {
        fileBuffer = await collectRawRequestBody(req, MAX_RMA_EVIDENCE_BYTES);
      } catch {
        res.status(413).json(
          createApiErrorResponse(
            ErrorCode.VALIDATION_ERROR,
            'Ảnh minh chứng RMA vượt quá giới hạn tối đa 5MB.',
            { maxBytes: MAX_RMA_EVIDENCE_BYTES },
            { correlationId, service: this.config.serviceName },
          ),
        );
        return;
      }
    } else {
      const bodyRec =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>)
          : {};
      const rawB64 =
        typeof bodyRec.fileBase64 === 'string'
          ? bodyRec.fileBase64
          : typeof bodyRec.imageBase64 === 'string'
            ? bodyRec.imageBase64
            : typeof bodyRec.dataUrl === 'string'
              ? bodyRec.dataUrl
              : typeof bodyRec.file === 'string'
                ? bodyRec.file
                : '';

      if (!rawB64.trim()) {
        res.status(400).json(
          createApiErrorResponse(
            ErrorCode.VALIDATION_ERROR,
            'Vui lòng gửi ảnh dạng multipart/form-data (trường "file") hoặc JSON chứa "fileBase64".',
            undefined,
            { correlationId, service: this.config.serviceName },
          ),
        );
        return;
      }

      fileBuffer = decodeBase64Payload(rawB64);
      if (typeof bodyRec.fileName === 'string' && bodyRec.fileName.trim()) {
        fileName = bodyRec.fileName.trim();
      }
    }

    if (!fileBuffer || fileBuffer.length === 0) {
      res.status(400).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Tệp ảnh minh chứng rỗng.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    if (fileBuffer.length > MAX_RMA_EVIDENCE_BYTES) {
      res.status(413).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Ảnh minh chứng RMA vượt quá giới hạn tối đa 5MB.',
          { sizeBytes: fileBuffer.length, maxBytes: MAX_RMA_EVIDENCE_BYTES },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    // Strict Magic Bytes verification (JPEG, PNG, WebP ONLY)
    const detected = detectImageMagicBytes(fileBuffer);
    if (!detected.valid) {
      res.status(400).json(
        createApiErrorResponse(
          ErrorCode.INVALID_MAGIC_BYTES,
          'Tệp minh chứng RMA không hợp lệ: chữ ký nhị phân (Magic Bytes) không khớp JPEG, PNG hoặc WebP thực.',
          { reason: 'INVALID_MAGIC_BYTES' },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const baseSafe = fileName
      .replace(/\.[^.]+$/, '')
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .slice(0, 64);
    const normalizedFileName = `rma-evidence-${baseSafe || crypto.randomUUID().slice(0, 8)}.${detected.ext}`;

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.mediaPipelineUrl}/v1/media/upload`,
      req,
      body: {
        assetType: 'LOOKBOOK_PHOTO',
        fileName: normalizedFileName,
        mimeType: detected.mimeType,
        fileBase64: fileBuffer.toString('base64'),
      },
      contentType: 'application/json',
      correlationId,
      timeoutMs: 30_000,
      extraHeaders,
    });

    if (!upstream.ok) {
      this.proxy.sendProxyResponse(res, upstream, (payload) =>
        stripStorefrontSensitiveFields(payload),
      );
      return;
    }

    const rawBody =
      upstream.body && typeof upstream.body === 'object' && !Array.isArray(upstream.body)
        ? (upstream.body as Record<string, unknown>)
        : {};
    const mediaAsset =
      rawBody.data && typeof rawBody.data === 'object' && !Array.isArray(rawBody.data)
        ? (rawBody.data as Record<string, unknown>)
        : rawBody;

    const bucketName =
      typeof mediaAsset.bucketName === 'string' && mediaAsset.bucketName.trim()
        ? mediaAsset.bucketName.trim()
        : 'atelier-public';
    const objectKey =
      typeof mediaAsset.originalKey === 'string' && mediaAsset.originalKey.trim()
        ? mediaAsset.originalKey.trim()
        : '';
    const variants =
      mediaAsset.variants && typeof mediaAsset.variants === 'object'
        ? (mediaAsset.variants as Record<string, unknown>)
        : {};
    const previewEntry = variants.preview_url ?? variants['720w'] ?? variants['480w'];
    const variantUrl =
      typeof previewEntry === 'string'
        ? previewEntry
        : previewEntry &&
            typeof previewEntry === 'object' &&
            typeof (previewEntry as Record<string, unknown>).url === 'string'
          ? String((previewEntry as Record<string, unknown>).url)
          : '';
    const resolvedUrl =
      (typeof mediaAsset.publicUrl === 'string' && mediaAsset.publicUrl.trim()) ||
      variantUrl ||
      (objectKey
        ? `${this.config.minioPublicUrl}/${encodeURIComponent(bucketName)}/${objectKey
            .split('/')
            .map((seg) => encodeURIComponent(seg))
            .join('/')}`
        : '');

    res.status(200).json(
      createApiResponse(
        {
          url: resolvedUrl,
          publicUrl: resolvedUrl,
          objectKey,
          assetId: typeof mediaAsset.id === 'string' ? mediaAsset.id : null,
          mimeType: detected.mimeType,
          sizeBytes: fileBuffer.length,
        },
        {
          correlationId,
          service: this.config.serviceName,
        },
      ),
    );
  }

  @Post('orders/lookup/rma')
  @HttpCode(HttpStatus.OK)
  async createPublicLookupOrderRma(
    @Body() body: unknown,
    @Query() query: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId((req.headers ?? {}) as HeaderBag);
    const clientIp = this.proxy.extractClientIp(req);
    const rec = asRecord(body) ?? {};

    const rawOrderCode =
      (typeof rec.orderCode === 'string' && rec.orderCode.trim()) ||
      (typeof query?.orderCode === 'string' && query.orderCode.trim()) ||
      '';
    const orderCode = rawOrderCode.trim().toUpperCase();
    const contact =
      (typeof rec.contact === 'string' && rec.contact.trim()) ||
      (typeof rec.phone === 'string' && rec.phone.trim()) ||
      (typeof rec.email === 'string' && rec.email.trim()) ||
      (typeof query?.contact === 'string' && query.contact.trim()) ||
      (typeof query?.phone === 'string' && query.phone.trim()) ||
      (typeof query?.email === 'string' && query.email.trim()) ||
      '';

    if (!orderCode || !SAFE_LOOKUP_ORDER_CODE_RE.test(orderCode) || contact.length < 5 || contact.length > 160) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Vui lòng cung cấp mã đơn hàng (orderCode) và số điện thoại hoặc email đặt hàng (contact) hợp lệ.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    // Sliding-window per-IP rate limit (10 req / 60s) against guest contact brute-forcing
    const nowMs = Date.now();
    const rateKey = `lookup-rma:${clientIp}`;
    const prevHits = (this.lookupRmaRateWindows.get(rateKey) ?? []).filter(
      (ts) => nowMs - ts < PUBLIC_LOOKUP_RMA_WINDOW_MS,
    );
    if (prevHits.length >= PUBLIC_LOOKUP_RMA_RATE_LIMIT) {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Retry-After', '60');
      res.status(HttpStatus.TOO_MANY_REQUESTS).json(
        createApiErrorResponse(
          ErrorCode.RATE_LIMITED,
          'Bạn đã gửi quá nhiều yêu cầu đổi trả / bảo hành liên tiếp. Vui lòng thử lại sau 1 phút.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }
    prevHits.push(nowMs);
    boundedMapSet(this.lookupRmaRateWindows, rateKey, prevHits, 2_000);

    const rawType = rec.type ?? rec.rmaType;
    let parsedRmaType: string | undefined;
    if (typeof rawType === 'string' && rawType.trim().length > 0) {
      const parsedType = RmaTypeSchema.safeParse(rawType.trim().toUpperCase());
      if (!parsedType.success) {
        res.setHeader('Cache-Control', 'no-store');
        res.status(HttpStatus.BAD_REQUEST).json(
          createApiErrorResponse(
            ErrorCode.VALIDATION_ERROR,
            'Loại yêu cầu đổi trả / bảo hành không hợp lệ.',
            parsedType.error.flatten(),
            { correlationId, service: this.config.serviceName },
          ),
        );
        return;
      }
      parsedRmaType = parsedType.data;
    }

    const normalized = normalizeRmaForwardBody(rec);
    const forceStandardQc =
      parsedRmaType === RmaType.WARRANTY_REPAIR ||
      parsedRmaType === RmaType.RETURN_REFUND;
    const phoneVal =
      typeof rec.phone === 'string' && rec.phone.trim()
        ? rec.phone.trim()
        : !contact.includes('@')
          ? contact
          : undefined;
    const emailVal =
      typeof rec.email === 'string' && rec.email.trim()
        ? rec.email.trim()
        : contact.includes('@')
          ? contact
          : undefined;

    const forwardedBody: Record<string, unknown> = {
      ...normalized,
      orderCode,
      contact,
      ...(phoneVal ? { phone: phoneVal, customerPhone: phoneVal } : {}),
      ...(emailVal ? { email: emailVal, customerEmail: emailVal } : {}),
      ...(parsedRmaType ? { type: parsedRmaType, rmaType: parsedRmaType } : {}),
      ...(forceStandardQc ? { exchangeMode: RmaExchangeMode.STANDARD_QC } : {}),
    };

    const extraHeaders: Record<string, string | undefined> = {
      'x-internal-secret': this.config.internalServiceSecret,
      'x-portal-scope': 'STOREFRONT',
      'x-client-ip': clientIp,
      'x-correlation-id': correlationId,
      'x-guest-session-id': this.extractGuestSessionId(req),
    };

    let upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/public-lookup/rma`,
      req,
      body: forwardedBody,
      correlationId,
      timeoutMs: 15_000,
      extraHeaders,
    });
    if (isNestRouteMissing404(upstream)) {
      upstream = await this.proxy.request({
        method: 'POST',
        url: `${this.config.orderRmaServiceUrl}/v1/orders/public/lookup/rma`,
        req,
        body: forwardedBody,
        correlationId,
        timeoutMs: 15_000,
        extraHeaders,
      });
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Post('orders/:orderCode/rma')
  @UseGuards(CustomerAuthGuard)
  async createOrderRma(
    @Param('orderCode') orderCode: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId((req.headers ?? {}) as HeaderBag);
    const rec = asRecord(body);
    const rawType = rec?.type ?? rec?.rmaType;
    let parsedRmaType: string | undefined;
    if (typeof rawType === 'string' && rawType.trim().length > 0) {
      const parsedType = RmaTypeSchema.safeParse(rawType.trim().toUpperCase());
      if (!parsedType.success) {
        res.status(HttpStatus.BAD_REQUEST).json(
          createApiErrorResponse(
            ErrorCode.VALIDATION_ERROR,
            'Loại yêu cầu đổi trả / bảo hành không hợp lệ.',
            parsedType.error.flatten(),
            { correlationId, service: this.config.serviceName },
          ),
        );
        return;
      }
      parsedRmaType = parsedType.data;
    }

    const normalized = rec ? normalizeRmaForwardBody(rec) : body;
    const forwardedBody =
      normalized &&
      typeof normalized === 'object' &&
      !Array.isArray(normalized) &&
      (parsedRmaType === RmaType.WARRANTY_REPAIR ||
        parsedRmaType === RmaType.RETURN_REFUND)
        ? {
            ...(normalized as Record<string, unknown>),
            exchangeMode: RmaExchangeMode.STANDARD_QC,
          }
        : normalized;
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(orderCode)}/rma`,
      req,
      body: forwardedBody,
      correlationId,
      extraHeaders: this.buildVerifiedHeaders(req, user),
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Get('orders/:orderCode/rma')
  @UseGuards(CustomerAuthGuard)
  async listOrderRmas(
    @Param('orderCode') orderCode: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const extraHeaders = await this.resolveCallerHeaders(req);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(orderCode)}/rma`,
      req,
      extraHeaders,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  // ============================================================================
  // Promotions & Dev Webhook Simulator (proxied to payment-promo:4007)
  // ============================================================================

  @Get('promotions')
  async listPromotions(
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const extraHeaders = await this.resolveCallerHeaders(req);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/promotions?status=ACTIVE`,
      req,
      extraHeaders,
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeActivePromotionsEnvelope(payload),
    );
  }

  @Post('promotions/evaluate')
  async evaluatePromotions(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const extraHeaders = await this.resolveCallerHeaders(req);
    const verifiedUserId = extraHeaders['x-user-id'];
    const rawBodyObj = normalizeStage8CheckoutBody(
      body,
      verifiedUserId,
      extraHeaders['x-loyalty-tier'],
      { bindLoyaltyTier: true },
    );
    if (verifiedUserId && this.config.upstreams?.authCustomerUrl) {
      const profRes = await this.proxy
        .request({
          method: 'GET',
          url: `${this.config.upstreams.authCustomerUrl}/internal/auth/users/${encodeURIComponent(verifiedUserId)}/checkout-profile`,
          req,
          timeoutMs: 2_000,
          extraHeaders: { 'x-internal-secret': this.config.internalServiceSecret },
        })
        .catch(() => null);
      if (profRes?.ok && profRes.body && typeof profRes.body === 'object') {
        const root = profRes.body as Record<string, unknown>;
        const data =
          root.data && typeof root.data === 'object'
            ? (root.data as Record<string, unknown>)
            : root;
        if (typeof data.loyaltyTier === 'string' && data.loyaltyTier.trim()) {
          rawBodyObj.loyaltyTier = data.loyaltyTier.trim();
        }
        if (Number.isFinite(Number(data.vipDiscountPct))) {
          rawBodyObj.vipDiscountPct = Math.max(0, Math.min(15, Math.trunc(Number(data.vipDiscountPct))));
        }
      }
    }
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/v1/promotions/evaluate`,
      req,
      body: rawBodyObj,
      extraHeaders,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeMarginGuardResponse(stripStorefrontSensitiveFields(payload), [
        Role.CUSTOMER,
      ]),
    );
  }

  private assertPaymentSimulationAllowed(req: AuthenticatedRequest): void {
    const isProdEnv =
      isProductionRuntime(this.config.nodeEnv, this.config.appEnv) ||
      isProductionRuntime(process.env.NODE_ENV, process.env.APP_ENV);
    if (isProdEnv || !isPaymentSimulationEnabled(this.config)) {
      const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
      throw new HttpException(
        {
          statusCode: HttpStatus.FORBIDDEN,
          code: PAYMENT_SIMULATION_DISABLED_CODE,
          message: PAYMENT_SIMULATION_DISABLED_MESSAGE,
          success: false,
          data: null,
          error: {
            code: PAYMENT_SIMULATION_DISABLED_CODE,
            message: PAYMENT_SIMULATION_DISABLED_MESSAGE,
          },
          meta: {
            correlationId,
            timestamp: new Date().toISOString(),
            service: this.config.serviceName,
          },
        },
        HttpStatus.FORBIDDEN,
      );
    }
  }

  @Post('payments/dev-simulate-webhook')
  @UseGuards(CustomerAuthGuard)
  async simulatePaymentWebhook(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    this.assertPaymentSimulationAllowed(req);
    const baseHeaders = req.user
      ? this.buildVerifiedHeaders(req, req.user)
      : await this.resolveCallerHeaders(req);
    const extraHeaders = {
      ...baseHeaders,
      'x-internal-secret': this.config.internalServiceSecret,
    };
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/v1/payments/dev-simulate-webhook`,
      req,
      body,
      extraHeaders,
      timeoutMs: 20_000,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Get('payments/sepay/status/:orderCode')
  @UseGuards(CustomerAuthGuard)
  async getSePayOrderStatus(
    @Param('orderCode') orderCode: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const baseHeaders = req.user
      ? this.buildVerifiedHeaders(req, req.user)
      : await this.resolveCallerHeaders(req);
    const extraHeaders = {
      ...baseHeaders,
      'x-internal-secret': this.config.internalServiceSecret,
    };
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/payments/sepay/status/${encodeURIComponent(orderCode)}`,
      req,
      extraHeaders,
      timeoutMs: 20_000,
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Post('payments/sepay/simulate')
  @UseGuards(CustomerAuthGuard)
  @HttpCode(HttpStatus.OK)
  async simulateSePayPayment(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    this.assertPaymentSimulationAllowed(req);
    const baseHeaders = req.user
      ? this.buildVerifiedHeaders(req, req.user)
      : await this.resolveCallerHeaders(req);
    const extraHeaders = {
      ...baseHeaders,
      'x-internal-secret': this.config.internalServiceSecret,
    };
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/v1/payments/sepay/simulate`,
      req,
      body: body ?? {},
      extraHeaders,
      timeoutMs: 20_000,
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  // ============================================================================
  // Payment Gateway Return Verification & Provider Webhooks (payment-promo:4007)
  // ============================================================================

  @Get('payments/return')
  async verifyPaymentReturn(
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const callerHeaders = await this.resolveCallerHeaders(req);
    const rawQs = extractRawQueryString(req);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/payments/return${rawQs}`,
      req,
      extraHeaders: {
        ...callerHeaders,
        'x-internal-secret': this.config.internalServiceSecret,
      },
      timeoutMs: 20_000,
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Get('payments/webhooks/:provider')
  async storefrontPaymentWebhookGet(
    @Param('provider') provider: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const clientIp = this.proxy.extractClientIp(req);
    const rawQs = extractRawQueryString(req);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/payments/webhooks/${encodeURIComponent(provider)}${rawQs}`,
      req,
      correlationId,
      extraHeaders: extractWebhookForwardHeaders(req, correlationId, clientIp),
      timeoutMs: 20_000,
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Post('payments/webhooks/:provider')
  @HttpCode(HttpStatus.OK)
  async storefrontPaymentWebhookPost(
    @Param('provider') provider: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const clientIp = this.proxy.extractClientIp(req);
    const rawQs = extractRawQueryString(req);
    const payload = await resolveWebhookRawBody(
      req as AuthenticatedRequest & { rawBody?: Buffer },
    );
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/v1/payments/webhooks/${encodeURIComponent(provider)}${rawQs}`,
      req,
      rawBody: payload.rawBody,
      body: payload.body,
      contentType: payload.contentType,
      correlationId,
      extraHeaders: extractWebhookForwardHeaders(req, correlationId, clientIp),
      timeoutMs: 20_000,
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  // ============================================================================
  // Live Shipping Fee & ETA Quotes (order-rma:4006 — GHN / GHTK / AhaMove)
  // ============================================================================

  @Post('shipping/quote')
  @HttpCode(HttpStatus.OK)
  async getShippingQuote(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const extraHeaders = await this.resolveCallerHeaders(req);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.orderRmaServiceUrl}/v1/shipping/quote`,
      req,
      body: body ?? {},
      extraHeaders,
      timeoutMs: 12_000,
    });
    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  private async resolveCallerHeaders(
    req: AuthenticatedRequest,
  ): Promise<Record<string, string | undefined>> {
    // Strip any client-spoofed privileged headers before injecting verified JWT claims
    delete req.headers['x-user-id'];
    delete req.headers['x-user-roles'];
    delete req.headers['x-actor-roles'];
    delete req.headers['x-portal-scope'];
    delete req.headers['x-supplier-id'];
    delete req.headers['x-internal-secret'];

    const user = await this.jwtVerifier.verifyRequestOptional(req);
    const guestSessionId = this.extractGuestSessionId(req);
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const clientIp = this.proxy.extractClientIp(req);

    // Zero-Trust Storefront Surface-Clamping:
    // On Storefront (:3000), ALWAYS clamp authenticated caller roles to Role.CUSTOMER
    // (even for SUPER_ADMIN / ORDER_STAFF JWTs) so order/RMA lookups strictly enforce
    // ownership by user.sub. Cross-customer admin lookup must use Admin Portal (/api/v1/admin/orders).
    return {
      'x-user-id': user?.sub,
      'x-user-roles': user ? Role.CUSTOMER : undefined,
      'x-actor-roles': user ? Role.CUSTOMER : undefined,
      'x-portal-scope': 'STOREFRONT',
      'x-user-email': user?.email,
      'x-loyalty-tier': user?.loyaltyTier,
      'x-guest-session-id': guestSessionId,
      'x-client-ip': clientIp,
      'x-correlation-id': correlationId,
    };
  }

  private buildVerifiedHeaders(
    req: AuthenticatedRequest,
    user: JwtAccessPayload,
  ): Record<string, string | undefined> {
    delete req.headers['x-user-id'];
    delete req.headers['x-user-roles'];
    delete req.headers['x-actor-roles'];
    delete req.headers['x-portal-scope'];
    delete req.headers['x-supplier-id'];
    delete req.headers['x-internal-secret'];

    const guestSessionId = this.extractGuestSessionId(req);
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const clientIp = this.proxy.extractClientIp(req);

    // Zero-Trust Storefront Surface-Clamping: strictly clamp to Role.CUSTOMER on Storefront
    return {
      'x-user-id': user.sub,
      'x-user-roles': Role.CUSTOMER,
      'x-actor-roles': Role.CUSTOMER,
      'x-portal-scope': 'STOREFRONT',
      'x-user-email': user.email,
      'x-loyalty-tier': user.loyaltyTier,
      'x-guest-session-id': guestSessionId,
      'x-client-ip': clientIp,
      'x-correlation-id': correlationId,
    };
  }

  private extractGuestSessionId(req: AuthenticatedRequest): string | undefined {
    const raw = req.headers['x-guest-session-id'];
    const val = Array.isArray(raw) ? raw[0] : raw;
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
    const cookieKeys = [
      'atelier_guest_session_id',
      'atelier_guest_session',
      'guest_session_id',
      'guestSessionId',
    ] as const;
    const bag = (
      req as AuthenticatedRequest & { cookies?: Record<string, unknown> }
    ).cookies;
    if (bag && typeof bag === 'object') {
      for (const key of cookieKeys) {
        const candidate = bag[key];
        if (typeof candidate === 'string' && candidate.trim().length > 0) {
          return candidate.trim();
        }
      }
    }
    const cookieHeader = req.headers.cookie;
    if (typeof cookieHeader === 'string' && cookieHeader.trim().length > 0) {
      for (const part of cookieHeader.split(';')) {
        const eqIdx = part.indexOf('=');
        if (eqIdx <= 0) continue;
        const name = part.slice(0, eqIdx).trim();
        if (!(cookieKeys as readonly string[]).includes(name)) continue;
        const rawVal = part.slice(eqIdx + 1).trim();
        if (!rawVal) continue;
        try {
          const decoded = decodeURIComponent(rawVal).trim();
          if (decoded.length > 0) {
            return decoded;
          }
        } catch {
          return rawVal;
        }
      }
    }
    return undefined;
  }
}

@Controller('api/v1/storefront')
export class StorefrontLookupRmaAliasController {
  constructor(
    @Inject(StorefrontCheckoutController)
    private readonly checkoutController: StorefrontCheckoutController,
  ) {}

  @Get('orders/email-access/:code')
  async getOrderByEmailAccessTokenAlias(
    @Param('code') code: string,
    @Query('t') token: string | undefined,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    await this.checkoutController.getOrderByEmailAccessToken(code, token, req, res);
  }

  @Post('orders/lookup/rma')
  @HttpCode(HttpStatus.OK)
  async createPublicLookupOrderRmaAlias(
    @Body() body: unknown,
    @Query() query: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    await this.checkoutController.createPublicLookupOrderRma(body, query, req, res);
  }
}
