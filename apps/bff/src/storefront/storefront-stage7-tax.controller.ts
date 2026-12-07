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
  UseGuards,
} from '@nestjs/common';
import {
  BuyerVatInfoSchema,
  createApiErrorResponse,
  ErrorCode,
  normalizeVietnamTaxCode,
  Role,
  type BuyerVatInfo,
  type JwtAccessPayload,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import type { Response } from 'express';
import { HttpProxyService, type ProxyResponseResult } from '../common/http-proxy.service';
import {
  buildCanonicalQueryString,
  stripStorefrontSensitiveFields,
} from '../common/sanitize';
import { BFF_CONFIG_TOKEN, type BffConfig } from '../config/env';
import { CurrentUser, type AuthenticatedRequest } from '../security/auth-types';
import { JwtAuthGuard } from '../security/guards';
import { JwtVerifierService } from '../security/jwt-verifier.service';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractDataObject(body: unknown): Record<string, unknown> | null {
  const rec = asRecord(body);
  if (!rec) return null;
  const inner = asRecord(rec.data);
  return inner ?? rec;
}

function extractDataList(body: unknown): Record<string, unknown>[] {
  if (Array.isArray(body)) {
    return body.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)));
  }
  const rec = asRecord(body);
  if (!rec) return [];
  const root = rec.data !== undefined ? rec.data : rec;
  if (Array.isArray(root)) {
    return root.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)));
  }
  const rootObj = asRecord(root);
  if (rootObj) {
    const candidate = rootObj.items ?? rootObj.einvoices ?? rootObj.receipts;
    if (Array.isArray(candidate)) {
      return candidate.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)));
    }
  }
  return [];
}

function isJsonContentType(contentType: string): boolean {
  return contentType.toLowerCase().includes('application/json');
}

const PUBLIC_VERIFY_RAW_PII_KEYS: ReadonlySet<string> = new Set([
  'phone',
  'customerphone',
  'customer_phone',
  'buyerphone',
  'buyer_phone',
  'recipientphone',
  'recipient_phone',
  'email',
  'customeremail',
  'customer_email',
  'buyeremail',
  'buyer_email',
  'streetline',
  'street_line',
  'shippingaddress',
  'shipping_address',
  'buyeraddress',
  'buyer_address',
  'hmacsignature',
  'hmac_signature',
]);

function scrubRawPiiRecursive(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubRawPiiRecursive(item));
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (PUBLIC_VERIFY_RAW_PII_KEYS.has(key.toLowerCase())) {
      continue;
    }
    out[key] = scrubRawPiiRecursive(val);
  }
  return out;
}

function sanitizePublicReceiptVerifyPayload(payload: unknown): unknown {
  return scrubRawPiiRecursive(stripStorefrontSensitiveFields(payload));
}

function extractVerifiedBuyerVatInfo(
  body: unknown,
): { ok: true; buyerVatInfo: BuyerVatInfo; note?: string } | { ok: false; message: string } {
  const rec = asRecord(body);
  if (!rec) {
    return {
      ok: false,
      message: 'Vui lòng cung cấp thông tin xuất hóa đơn VAT hợp lệ.',
    };
  }
  const candidate = asRecord(rec.buyerVatInfo) ?? rec;
  const normalizedCandidate: Record<string, unknown> = {
    ...candidate,
  };
  if (typeof normalizedCandidate.taxCode === 'string') {
    const norm = normalizeVietnamTaxCode(normalizedCandidate.taxCode);
    normalizedCandidate.taxCode = norm || null;
  }
  const parsed = BuyerVatInfoSchema.safeParse(normalizedCandidate);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    return {
      ok: false,
      message:
        firstIssue?.message ||
        'Thông tin hóa đơn VAT chưa hợp lệ (kiểm tra Mã số thuế và tên công ty).',
    };
  }
  const note =
    typeof rec.note === 'string' && rec.note.trim().length > 0
      ? rec.note.trim().slice(0, 500)
      : undefined;
  return { ok: true, buyerVatInfo: parsed.data, note };
}

function resolveTargetEInvoiceId(
  invoices: Record<string, unknown>[],
  requestedId: string | undefined,
): { ok: true; einvoiceId: string } | { ok: false; status: number; code: ErrorCode; message: string } {
  if (invoices.length === 0) {
    return {
      ok: false,
      status: HttpStatus.NOT_FOUND,
      code: ErrorCode.NOT_FOUND,
      message: 'Đơn hàng này chưa có Hóa đơn Điện tử được phát hành.',
    };
  }

  const trimmedReq = requestedId?.trim();
  if (trimmedReq) {
    const matched = invoices.find((inv) => String(inv.id ?? '') === trimmedReq);
    if (!matched) {
      return {
        ok: false,
        status: HttpStatus.FORBIDDEN,
        code: ErrorCode.FORBIDDEN,
        message: 'Hóa đơn điện tử được yêu cầu không thuộc về đơn hàng này.',
      };
    }
    return { ok: true, einvoiceId: trimmedReq };
  }

  const preferred =
    invoices.find((inv) => String(inv.invoiceKind ?? '').toUpperCase() === 'ORIGINAL') ??
    invoices[0];
  const resolvedId = typeof preferred?.id === 'string' ? preferred.id.trim() : '';
  if (!resolvedId) {
    return {
      ok: false,
      status: HttpStatus.NOT_FOUND,
      code: ErrorCode.NOT_FOUND,
      message: 'Không tìm thấy mã định danh Hóa đơn Điện tử cho đơn hàng này.',
    };
  }
  return { ok: true, einvoiceId: resolvedId };
}

function sendStorefrontJsonOrBinary(
  proxy: HttpProxyService,
  res: Response,
  upstream: ProxyResponseResult,
): void {
  if (isJsonContentType(upstream.contentType) && !Buffer.isBuffer(upstream.body)) {
    proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
    return;
  }
  proxy.sendProxyResponse(res, upstream);
}

// ============================================================================
// 1. Public Receipt Verification & Order-Lookup / Guest Session Tax Documents
// ============================================================================

@Controller('bff/v1/storefront')
export class StorefrontStage7TaxController {
  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
    @Inject(JwtVerifierService) private readonly jwtVerifier: JwtVerifierService,
  ) {}

  private buildInternalHeaders(correlationId: string): Record<string, string> {
    return {
      'x-internal-secret': this.config.internalServiceSecret,
      'x-correlation-id': correlationId,
    };
  }

  private async resolveCallerHeaders(
    req: AuthenticatedRequest,
  ): Promise<Record<string, string | undefined>> {
    delete req.headers['x-user-id'];
    delete req.headers['x-actor-roles'];
    delete req.headers['x-supplier-id'];
    delete req.headers['x-internal-secret'];

    const user = await this.jwtVerifier.verifyRequestOptional(req);
    const rawGuest = req.headers['x-guest-session-id'];
    const guestSessionId = (Array.isArray(rawGuest) ? rawGuest[0] : rawGuest)?.trim() || undefined;
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const clientIp = this.proxy.extractClientIp(req);

    return {
      'x-user-id': user?.sub,
      'x-actor-roles': user ? user.roles.join(',') : undefined,
      'x-user-email': user?.email,
      'x-loyalty-tier': user?.loyaltyTier,
      'x-guest-session-id': guestSessionId,
      'x-client-ip': clientIp,
      'x-correlation-id': correlationId,
    };
  }

  private async verifyPublicLookupOrder(
    query: Record<string, unknown>,
    req: AuthenticatedRequest,
    res: Response,
    correlationId: string,
  ): Promise<string | null> {
    const orderCode = typeof query.orderCode === 'string' ? query.orderCode.trim() : '';
    const contact =
      (typeof query.contact === 'string' && query.contact.trim()) ||
      (typeof query.phone === 'string' && query.phone.trim()) ||
      (typeof query.email === 'string' && query.email.trim()) ||
      '';

    if (!orderCode || !contact) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Vui lòng cung cấp đầy đủ orderCode và contact (số điện thoại hoặc email đặt hàng).',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return null;
    }

    const lookupParams: Record<string, unknown> = {
      orderCode,
      contact,
      ...(typeof query.phone === 'string' && query.phone.trim()
        ? { phone: query.phone.trim() }
        : !contact.includes('@')
          ? { phone: contact }
          : {}),
      ...(typeof query.email === 'string' && query.email.trim()
        ? { email: query.email.trim() }
        : contact.includes('@')
          ? { email: contact }
          : {}),
    };

    const qs = buildCanonicalQueryString(lookupParams);
    const lookupRes = await this.proxy.request({
      method: 'GET',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/public/lookup?${qs}`,
      req,
      correlationId,
    });

    if (!lookupRes.ok) {
      this.proxy.sendProxyResponse(res, lookupRes, (payload) =>
        stripStorefrontSensitiveFields(payload),
      );
      return null;
    }

    const dataObj = extractDataObject(lookupRes.body);
    const verifiedCode =
      typeof dataObj?.orderCode === 'string' && dataObj.orderCode.trim()
        ? dataObj.orderCode.trim()
        : orderCode;
    return verifiedCode;
  }

  private async verifySessionOrderOwnership(
    orderCode: string,
    req: AuthenticatedRequest,
    res: Response,
    correlationId: string,
  ): Promise<{ orderCode: string; callerHeaders: Record<string, string | undefined> } | null> {
    const callerHeaders = await this.resolveCallerHeaders(req);
    if (!callerHeaders['x-user-id'] && !callerHeaders['x-guest-session-id']) {
      res.status(HttpStatus.UNAUTHORIZED).json(
        createApiErrorResponse(
          ErrorCode.UNAUTHORIZED,
          'Vui lòng đăng nhập hoặc cung cấp phiên đơn hàng để truy cập chứng từ điện tử.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return null;
    }

    const orderRes = await this.proxy.request({
      method: 'GET',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(orderCode)}`,
      req,
      correlationId,
      extraHeaders: callerHeaders,
    });

    if (!orderRes.ok) {
      this.proxy.sendProxyResponse(res, orderRes, (payload) =>
        stripStorefrontSensitiveFields(payload),
      );
      return null;
    }

    const orderObj = extractDataObject(orderRes.body);
    const canonicalCode =
      typeof orderObj?.orderCode === 'string' && orderObj.orderCode.trim()
        ? orderObj.orderCode.trim()
        : orderCode;
    return { orderCode: canonicalCode, callerHeaders };
  }

  // ---- Public Receipt HMAC Verification (`/bien-lai/[token]`) ----

  @Get('receipts/verify/:token')
  async verifyPublicReceipt(
    @Param('token') token: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const trimmed = token?.trim() ?? '';
    if (!trimmed || trimmed.length < 8) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã xác thực biên lai không hợp lệ hoặc đã bị chỉnh sửa.',
          { signatureVerified: false },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/receipts/verify/${encodeURIComponent(trimmed)}`,
      req,
      correlationId,
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizePublicReceiptVerifyPayload(payload),
    );
  }

  @Get('receipts/verify/:token/pdf')
  async downloadPublicVerifiedReceiptPdf(
    @Param('token') token: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const trimmed = token?.trim() ?? '';
    if (!trimmed || trimmed.length < 8) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã xác thực biên lai không hợp lệ hoặc đã bị chỉnh sửa.',
          { signatureVerified: false },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/receipts/verify/${encodeURIComponent(trimmed)}/pdf`,
      req,
      binary: true,
      timeoutMs: 25_000,
      correlationId,
    });

    res.setHeader('Cache-Control', 'no-store');
    sendStorefrontJsonOrBinary(this.proxy, res, upstream);
  }

  // ---- Public Order Lookup Tax Document Proxies (verified via order-rma lookup!) ----

  @Get('orders/lookup/receipt-pdf')
  async downloadLookupReceiptPdf(
    @Query() query: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const verifiedCode = await this.verifyPublicLookupOrder(query, req, res, correlationId);
    if (!verifiedCode) return;

    const receiptParams: Record<string, unknown> = {};
    if (typeof query.receiptId === 'string' && query.receiptId.trim()) {
      receiptParams.receiptId = query.receiptId.trim();
    }
    if (typeof query.receiptType === 'string' && query.receiptType.trim()) {
      receiptParams.receiptType = query.receiptType.trim();
    }
    const receiptQs = buildCanonicalQueryString(receiptParams);

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/receipts/by-order/${encodeURIComponent(verifiedCode)}/pdf${receiptQs ? `?${receiptQs}` : ''}`,
      req,
      binary: true,
      timeoutMs: 25_000,
      correlationId,
      extraHeaders: this.buildInternalHeaders(correlationId),
    });

    res.setHeader('Cache-Control', 'no-store');
    sendStorefrontJsonOrBinary(this.proxy, res, upstream);
  }

  @Get('orders/lookup/receipts')
  async listLookupReceipts(
    @Query() query: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const verifiedCode = await this.verifyPublicLookupOrder(query, req, res, correlationId);
    if (!verifiedCode) return;

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/receipts/by-order/${encodeURIComponent(verifiedCode)}`,
      req,
      correlationId,
      extraHeaders: this.buildInternalHeaders(correlationId),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizePublicReceiptVerifyPayload(payload),
    );
  }

  @Get('orders/lookup/einvoice')
  async listLookupEInvoices(
    @Query() query: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const verifiedCode = await this.verifyPublicLookupOrder(query, req, res, correlationId);
    if (!verifiedCode) return;

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/by-order/${encodeURIComponent(verifiedCode)}`,
      req,
      correlationId,
      extraHeaders: this.buildInternalHeaders(correlationId),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Get('orders/lookup/einvoice/pdf')
  async downloadLookupEInvoicePdf(
    @Query() query: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const verifiedCode = await this.verifyPublicLookupOrder(query, req, res, correlationId);
    if (!verifiedCode) return;

    const listRes = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/by-order/${encodeURIComponent(verifiedCode)}`,
      req,
      correlationId,
      extraHeaders: this.buildInternalHeaders(correlationId),
    });
    if (!listRes.ok) {
      this.proxy.sendProxyResponse(res, listRes, (payload) =>
        stripStorefrontSensitiveFields(payload),
      );
      return;
    }

    const requestedId =
      typeof query.einvoiceId === 'string' ? query.einvoiceId : undefined;
    const resolved = resolveTargetEInvoiceId(extractDataList(listRes.body), requestedId);
    if (!resolved.ok) {
      res.status(resolved.status).json(
        createApiErrorResponse(resolved.code, resolved.message, undefined, {
          correlationId,
          service: this.config.serviceName,
        }),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/${encodeURIComponent(resolved.einvoiceId)}/pdf`,
      req,
      binary: true,
      timeoutMs: 25_000,
      correlationId,
      extraHeaders: this.buildInternalHeaders(correlationId),
    });

    res.setHeader('Cache-Control', 'no-store');
    sendStorefrontJsonOrBinary(this.proxy, res, upstream);
  }

  @Get('orders/lookup/einvoice/xml')
  async downloadLookupEInvoiceXml(
    @Query() query: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const verifiedCode = await this.verifyPublicLookupOrder(query, req, res, correlationId);
    if (!verifiedCode) return;

    const listRes = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/by-order/${encodeURIComponent(verifiedCode)}`,
      req,
      correlationId,
      extraHeaders: this.buildInternalHeaders(correlationId),
    });
    if (!listRes.ok) {
      this.proxy.sendProxyResponse(res, listRes, (payload) =>
        stripStorefrontSensitiveFields(payload),
      );
      return;
    }

    const requestedId =
      typeof query.einvoiceId === 'string' ? query.einvoiceId : undefined;
    const resolved = resolveTargetEInvoiceId(extractDataList(listRes.body), requestedId);
    if (!resolved.ok) {
      res.status(resolved.status).json(
        createApiErrorResponse(resolved.code, resolved.message, undefined, {
          correlationId,
          service: this.config.serviceName,
        }),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/${encodeURIComponent(resolved.einvoiceId)}/xml`,
      req,
      binary: true,
      timeoutMs: 25_000,
      correlationId,
      extraHeaders: this.buildInternalHeaders(correlationId),
    });

    res.setHeader('Cache-Control', 'no-store');
    sendStorefrontJsonOrBinary(this.proxy, res, upstream);
  }

  @Post('orders/lookup/einvoice-request')
  @HttpCode(HttpStatus.OK)
  async requestLookupOrderEInvoice(
    @Query() query: Record<string, unknown>,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const bodyObj = asRecord(body) ?? {};
    const mergedLookupQuery: Record<string, unknown> = {
      orderCode: query.orderCode ?? bodyObj.orderCode,
      contact: query.contact ?? bodyObj.contact,
      phone: query.phone ?? bodyObj.phone,
      email: query.email ?? bodyObj.email,
    };

    const verifiedCode = await this.verifyPublicLookupOrder(
      mergedLookupQuery,
      req,
      res,
      correlationId,
    );
    if (!verifiedCode) return;

    const vatParsed = extractVerifiedBuyerVatInfo(body);
    if (!vatParsed.ok) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(ErrorCode.VALIDATION_ERROR, vatParsed.message, undefined, {
          correlationId,
          service: this.config.serviceName,
        }),
      );
      return;
    }

    // Enforce vatRequestDeadlineAt before delegating with internal secret
    const payloadCheckRes = await this.proxy.request({
      method: 'GET',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/internal/${encodeURIComponent(verifiedCode)}/einvoice-payload`,
      req,
      correlationId,
      extraHeaders: this.buildInternalHeaders(correlationId),
    });
    if (payloadCheckRes.ok) {
      const existingPayload = extractDataObject(payloadCheckRes.body);
      const deadlineIso =
        typeof existingPayload?.vatRequestDeadlineAt === 'string'
          ? existingPayload.vatRequestDeadlineAt
          : null;
      if (deadlineIso) {
        const deadlineMs = Date.parse(deadlineIso);
        if (Number.isFinite(deadlineMs) && Date.now() > deadlineMs) {
          res.status(HttpStatus.BAD_REQUEST).json(
            createApiErrorResponse(
              ErrorCode.VALIDATION_ERROR,
              'Đã quá thời hạn yêu cầu xuất hóa đơn VAT bổ sung cho đơn hàng này. Vui lòng liên hệ bộ phận CSKH TryVibe Atelier để được hỗ trợ.',
              { vatRequestDeadlineAt: deadlineIso },
              { correlationId, service: this.config.serviceName },
            ),
          );
          return;
        }
      }
    }

    const orderReqRes = await this.proxy.request({
      method: 'POST',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(verifiedCode)}/einvoice-request`,
      req,
      body: {
        buyerVatInfo: vatParsed.buyerVatInfo,
        ...(vatParsed.note ? { note: vatParsed.note } : {}),
      },
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildInternalHeaders(correlationId),
    });

    if (!orderReqRes.ok) {
      this.proxy.sendProxyResponse(res, orderReqRes, (payload) =>
        stripStorefrontSensitiveFields(payload),
      );
      return;
    }

    const orderPayload = extractDataObject(orderReqRes.body) ?? {};
    const issueRes = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/issue-for-order`,
      req,
      body: {
        ...orderPayload,
        orderCode: verifiedCode,
        orderPayload,
        buyerVatInfo: vatParsed.buyerVatInfo,
        ...(vatParsed.note ? { note: vatParsed.note } : {}),
        actorId: 'public-lookup',
        actorRole: Role.CUSTOMER,
      },
      correlationId,
      timeoutMs: 25_000,
      extraHeaders: this.buildInternalHeaders(correlationId),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, issueRes, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  // ---- Guest/Session Storefront Order Tax Document Endpoints (`/don-hang/[code]`) ----

  @Get('orders/:code/receipts')
  async listStorefrontOrderReceipts(
    @Param('code') code: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const verified = await this.verifySessionOrderOwnership(code, req, res, correlationId);
    if (!verified) return;

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/receipts/by-order/${encodeURIComponent(verified.orderCode)}`,
      req,
      correlationId,
      extraHeaders: this.buildInternalHeaders(correlationId),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Get('orders/:code/receipt-pdf')
  async downloadStorefrontOrderReceiptPdf(
    @Param('code') code: string,
    @Query('receiptId') receiptId: string | undefined,
    @Query('receiptType') receiptType: string | undefined,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const verified = await this.verifySessionOrderOwnership(code, req, res, correlationId);
    if (!verified) return;

    const receiptQs = buildCanonicalQueryString({
      ...(receiptId?.trim() ? { receiptId: receiptId.trim() } : {}),
      ...(receiptType?.trim() ? { receiptType: receiptType.trim() } : {}),
    });

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/receipts/by-order/${encodeURIComponent(verified.orderCode)}/pdf${receiptQs ? `?${receiptQs}` : ''}`,
      req,
      binary: true,
      timeoutMs: 25_000,
      correlationId,
      extraHeaders: this.buildInternalHeaders(correlationId),
    });

    res.setHeader('Cache-Control', 'no-store');
    sendStorefrontJsonOrBinary(this.proxy, res, upstream);
  }

  @Get('orders/:code/einvoice')
  async listStorefrontOrderEInvoices(
    @Param('code') code: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const verified = await this.verifySessionOrderOwnership(code, req, res, correlationId);
    if (!verified) return;

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/by-order/${encodeURIComponent(verified.orderCode)}`,
      req,
      correlationId,
      extraHeaders: this.buildInternalHeaders(correlationId),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Get('orders/:code/einvoice/pdf')
  async downloadStorefrontOrderEInvoicePdf(
    @Param('code') code: string,
    @Query('einvoiceId') einvoiceId: string | undefined,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const verified = await this.verifySessionOrderOwnership(code, req, res, correlationId);
    if (!verified) return;

    const listRes = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/by-order/${encodeURIComponent(verified.orderCode)}`,
      req,
      correlationId,
      extraHeaders: this.buildInternalHeaders(correlationId),
    });
    if (!listRes.ok) {
      this.proxy.sendProxyResponse(res, listRes, (payload) =>
        stripStorefrontSensitiveFields(payload),
      );
      return;
    }

    const resolved = resolveTargetEInvoiceId(extractDataList(listRes.body), einvoiceId);
    if (!resolved.ok) {
      res.status(resolved.status).json(
        createApiErrorResponse(resolved.code, resolved.message, undefined, {
          correlationId,
          service: this.config.serviceName,
        }),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/${encodeURIComponent(resolved.einvoiceId)}/pdf`,
      req,
      binary: true,
      timeoutMs: 25_000,
      correlationId,
      extraHeaders: this.buildInternalHeaders(correlationId),
    });

    res.setHeader('Cache-Control', 'no-store');
    sendStorefrontJsonOrBinary(this.proxy, res, upstream);
  }

  @Get('orders/:code/einvoice/xml')
  async downloadStorefrontOrderEInvoiceXml(
    @Param('code') code: string,
    @Query('einvoiceId') einvoiceId: string | undefined,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const verified = await this.verifySessionOrderOwnership(code, req, res, correlationId);
    if (!verified) return;

    const listRes = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/by-order/${encodeURIComponent(verified.orderCode)}`,
      req,
      correlationId,
      extraHeaders: this.buildInternalHeaders(correlationId),
    });
    if (!listRes.ok) {
      this.proxy.sendProxyResponse(res, listRes, (payload) =>
        stripStorefrontSensitiveFields(payload),
      );
      return;
    }

    const resolved = resolveTargetEInvoiceId(extractDataList(listRes.body), einvoiceId);
    if (!resolved.ok) {
      res.status(resolved.status).json(
        createApiErrorResponse(resolved.code, resolved.message, undefined, {
          correlationId,
          service: this.config.serviceName,
        }),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/${encodeURIComponent(resolved.einvoiceId)}/xml`,
      req,
      binary: true,
      timeoutMs: 25_000,
      correlationId,
      extraHeaders: this.buildInternalHeaders(correlationId),
    });

    res.setHeader('Cache-Control', 'no-store');
    sendStorefrontJsonOrBinary(this.proxy, res, upstream);
  }

  @Post('orders/:code/einvoice-request')
  @HttpCode(HttpStatus.OK)
  async requestStorefrontOrderEInvoice(
    @Param('code') code: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const vatParsed = extractVerifiedBuyerVatInfo(body);
    if (!vatParsed.ok) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(ErrorCode.VALIDATION_ERROR, vatParsed.message, undefined, {
          correlationId,
          service: this.config.serviceName,
        }),
      );
      return;
    }

    const callerHeaders = await this.resolveCallerHeaders(req);
    if (!callerHeaders['x-user-id'] && !callerHeaders['x-guest-session-id']) {
      res.status(HttpStatus.UNAUTHORIZED).json(
        createApiErrorResponse(
          ErrorCode.UNAUTHORIZED,
          'Vui lòng đăng nhập hoặc mở từ phiên đặt hàng để gửi yêu cầu xuất hóa đơn VAT.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const orderReqRes = await this.proxy.request({
      method: 'POST',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(code)}/einvoice-request`,
      req,
      body: {
        buyerVatInfo: vatParsed.buyerVatInfo,
        ...(vatParsed.note ? { note: vatParsed.note } : {}),
      },
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: callerHeaders,
    });

    if (!orderReqRes.ok) {
      this.proxy.sendProxyResponse(res, orderReqRes, (payload) =>
        stripStorefrontSensitiveFields(payload),
      );
      return;
    }

    const orderPayload = extractDataObject(orderReqRes.body) ?? {};
    const canonicalCode =
      typeof orderPayload.orderCode === 'string' && orderPayload.orderCode.trim()
        ? orderPayload.orderCode.trim()
        : code;

    const issueRes = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/issue-for-order`,
      req,
      body: {
        ...orderPayload,
        orderCode: canonicalCode,
        orderPayload,
        buyerVatInfo: vatParsed.buyerVatInfo,
        ...(vatParsed.note ? { note: vatParsed.note } : {}),
        actorId: callerHeaders['x-user-id'] ?? 'guest',
        actorRole: callerHeaders['x-actor-roles'] ?? Role.CUSTOMER,
      },
      correlationId,
      timeoutMs: 25_000,
      extraHeaders: {
        ...this.buildInternalHeaders(correlationId),
        ...(callerHeaders['x-user-id'] ? { 'x-user-id': callerHeaders['x-user-id'] } : {}),
      },
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, issueRes, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }
}

// ============================================================================
// 2. Authenticated Customer Receipt & E-Invoice Controller (`/bff/v1/customers/me`)
// ============================================================================

@Controller('bff/v1/customers/me')
@UseGuards(JwtAuthGuard)
export class CustomerStage7TaxController {
  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
  ) {}

  private buildVerifiedCustomerHeaders(
    req: AuthenticatedRequest,
    user: JwtAccessPayload,
    correlationId: string,
  ): Record<string, string> {
    delete req.headers['x-user-id'];
    delete req.headers['x-actor-roles'];
    delete req.headers['x-supplier-id'];
    delete req.headers['x-internal-secret'];
    return {
      'x-user-id': user.sub,
      'x-user-email': user.email,
      'x-actor-roles': user.roles.join(','),
      'x-loyalty-tier': user.loyaltyTier,
      'x-correlation-id': correlationId,
    };
  }

  private buildInternalHeaders(
    user: JwtAccessPayload,
    correlationId: string,
  ): Record<string, string> {
    return {
      'x-internal-secret': this.config.internalServiceSecret,
      'x-user-id': user.sub,
      'x-user-email': user.email,
      'x-actor-roles': user.roles.join(','),
      'x-correlation-id': correlationId,
    };
  }

  /**
   * Strict JWT ownership verification via `order-rma`:
   * verifies that `:code` exists and belongs to `user.sub` (or caller is internal admin).
   */
  private async verifyCustomerOrderOwnership(
    code: string,
    req: AuthenticatedRequest,
    res: Response,
    user: JwtAccessPayload,
    correlationId: string,
  ): Promise<string | null> {
    const orderRes = await this.proxy.request({
      method: 'GET',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(code)}`,
      req,
      correlationId,
      extraHeaders: this.buildVerifiedCustomerHeaders(req, user, correlationId),
    });

    if (!orderRes.ok) {
      this.proxy.sendProxyResponse(res, orderRes, (payload) =>
        stripStorefrontSensitiveFields(payload),
      );
      return null;
    }

    const orderObj = extractDataObject(orderRes.body);
    const isAdmin =
      user.roles.includes(Role.SUPER_ADMIN) || user.roles.includes(Role.ORDER_STAFF);
    const ownerUserId =
      typeof orderObj?.userId === 'string' ? orderObj.userId.trim() : null;

    if (!isAdmin && ownerUserId && ownerUserId !== user.sub) {
      res.status(HttpStatus.FORBIDDEN).json(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          'Bạn không có quyền truy cập chứng từ của đơn hàng thuộc tài khoản khác.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return null;
    }

    return typeof orderObj?.orderCode === 'string' && orderObj.orderCode.trim()
      ? orderObj.orderCode.trim()
      : code;
  }

  @Get('orders/:code/receipts')
  async listMyOrderReceipts(
    @Param('code') code: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const verifiedCode = await this.verifyCustomerOrderOwnership(
      code,
      req,
      res,
      user,
      correlationId,
    );
    if (!verifiedCode) return;

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/receipts/by-order/${encodeURIComponent(verifiedCode)}`,
      req,
      correlationId,
      extraHeaders: this.buildInternalHeaders(user, correlationId),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Get('orders/:code/receipt-pdf')
  async downloadMyOrderReceiptPdf(
    @Param('code') code: string,
    @Query('receiptId') receiptId: string | undefined,
    @Query('receiptType') receiptType: string | undefined,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const verifiedCode = await this.verifyCustomerOrderOwnership(
      code,
      req,
      res,
      user,
      correlationId,
    );
    if (!verifiedCode) return;

    const receiptQs = buildCanonicalQueryString({
      ...(receiptId?.trim() ? { receiptId: receiptId.trim() } : {}),
      ...(receiptType?.trim() ? { receiptType: receiptType.trim() } : {}),
    });

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/receipts/by-order/${encodeURIComponent(verifiedCode)}/pdf${receiptQs ? `?${receiptQs}` : ''}`,
      req,
      binary: true,
      timeoutMs: 25_000,
      correlationId,
      extraHeaders: this.buildInternalHeaders(user, correlationId),
    });

    res.setHeader('Cache-Control', 'no-store');
    sendStorefrontJsonOrBinary(this.proxy, res, upstream);
  }

  @Post('orders/:code/einvoice-request')
  @HttpCode(HttpStatus.OK)
  async requestMyOrderEInvoice(
    @Param('code') code: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const vatParsed = extractVerifiedBuyerVatInfo(body);
    if (!vatParsed.ok) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(ErrorCode.VALIDATION_ERROR, vatParsed.message, undefined, {
          correlationId,
          service: this.config.serviceName,
        }),
      );
      return;
    }

    // 1. Persist buyer VAT request on order-rma (verifies owner + vat_request_deadline_at!)
    const orderReqRes = await this.proxy.request({
      method: 'POST',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(code)}/einvoice-request`,
      req,
      body: {
        buyerVatInfo: vatParsed.buyerVatInfo,
        ...(vatParsed.note ? { note: vatParsed.note } : {}),
      },
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildVerifiedCustomerHeaders(req, user, correlationId),
    });

    if (!orderReqRes.ok) {
      this.proxy.sendProxyResponse(res, orderReqRes, (payload) =>
        stripStorefrontSensitiveFields(payload),
      );
      return;
    }

    const orderPayload = extractDataObject(orderReqRes.body) ?? {};
    const canonicalCode =
      typeof orderPayload.orderCode === 'string' && orderPayload.orderCode.trim()
        ? orderPayload.orderCode.trim()
        : code;

    // 2. Trigger payment-promo to issue/sign the E-Invoice immediately for this order
    const issueRes = await this.proxy.request({
      method: 'POST',
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/issue-for-order`,
      req,
      body: {
        ...orderPayload,
        orderCode: canonicalCode,
        orderPayload,
        buyerVatInfo: vatParsed.buyerVatInfo,
        ...(vatParsed.note ? { note: vatParsed.note } : {}),
        actorId: user.sub,
        actorEmail: user.email,
        actorRole: user.roles[0] ?? Role.CUSTOMER,
      },
      correlationId,
      timeoutMs: 25_000,
      extraHeaders: this.buildInternalHeaders(user, correlationId),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, issueRes, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Get('orders/:code/einvoice')
  async listMyOrderEInvoices(
    @Param('code') code: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const verifiedCode = await this.verifyCustomerOrderOwnership(
      code,
      req,
      res,
      user,
      correlationId,
    );
    if (!verifiedCode) return;

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/by-order/${encodeURIComponent(verifiedCode)}`,
      req,
      correlationId,
      extraHeaders: this.buildInternalHeaders(user, correlationId),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Get('orders/:code/einvoice/pdf')
  async downloadMyOrderEInvoicePdf(
    @Param('code') code: string,
    @Query('einvoiceId') einvoiceId: string | undefined,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const verifiedCode = await this.verifyCustomerOrderOwnership(
      code,
      req,
      res,
      user,
      correlationId,
    );
    if (!verifiedCode) return;

    const listRes = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/by-order/${encodeURIComponent(verifiedCode)}`,
      req,
      correlationId,
      extraHeaders: this.buildInternalHeaders(user, correlationId),
    });
    if (!listRes.ok) {
      this.proxy.sendProxyResponse(res, listRes, (payload) =>
        stripStorefrontSensitiveFields(payload),
      );
      return;
    }

    const resolved = resolveTargetEInvoiceId(extractDataList(listRes.body), einvoiceId);
    if (!resolved.ok) {
      res.status(resolved.status).json(
        createApiErrorResponse(resolved.code, resolved.message, undefined, {
          correlationId,
          service: this.config.serviceName,
        }),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/${encodeURIComponent(resolved.einvoiceId)}/pdf`,
      req,
      binary: true,
      timeoutMs: 25_000,
      correlationId,
      extraHeaders: this.buildInternalHeaders(user, correlationId),
    });

    res.setHeader('Cache-Control', 'no-store');
    sendStorefrontJsonOrBinary(this.proxy, res, upstream);
  }

  @Get('orders/:code/einvoice/xml')
  async downloadMyOrderEInvoiceXml(
    @Param('code') code: string,
    @Query('einvoiceId') einvoiceId: string | undefined,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const verifiedCode = await this.verifyCustomerOrderOwnership(
      code,
      req,
      res,
      user,
      correlationId,
    );
    if (!verifiedCode) return;

    const listRes = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/by-order/${encodeURIComponent(verifiedCode)}`,
      req,
      correlationId,
      extraHeaders: this.buildInternalHeaders(user, correlationId),
    });
    if (!listRes.ok) {
      this.proxy.sendProxyResponse(res, listRes, (payload) =>
        stripStorefrontSensitiveFields(payload),
      );
      return;
    }

    const resolved = resolveTargetEInvoiceId(extractDataList(listRes.body), einvoiceId);
    if (!resolved.ok) {
      res.status(resolved.status).json(
        createApiErrorResponse(resolved.code, resolved.message, undefined, {
          correlationId,
          service: this.config.serviceName,
        }),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/${encodeURIComponent(resolved.einvoiceId)}/xml`,
      req,
      binary: true,
      timeoutMs: 25_000,
      correlationId,
      extraHeaders: this.buildInternalHeaders(user, correlationId),
    });

    res.setHeader('Cache-Control', 'no-store');
    sendStorefrontJsonOrBinary(this.proxy, res, upstream);
  }
}
