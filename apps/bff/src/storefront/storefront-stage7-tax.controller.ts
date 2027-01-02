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
import { redactRestrictedFields } from '@atelier/ai-harness';
import {
  asRecord,
  BuyerVatInfoSchema,
  createApiErrorResponse,
  createApiResponse,
  ErrorCode,
  normalizeVietnamTaxCode,
  Role,
  type BuyerVatInfo,
  type JwtAccessPayload,
} from '@atelier/contracts';
import {
  getOrCreateCorrelationId,
  verifyInternalSecretToken,
  type HeaderBag,
} from '@atelier/observability';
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

const SAFE_PUBLIC_RECEIPT_TOKEN_RE = /^[A-Za-z0-9._-]{8,200}$/;
const ADMIN_AREA_PREFIX_RE =
  /^(?:phường|p\.|xã|thị\s*trấn|tt\.|quận|q\.|huyện|h\.|thị\s*xã|tx\.|thành\s*phố|tp\.?|tỉnh|ward|district|province|city)\b/iu;

function timingSafeOwnerEqual(a: string, b: string): boolean {
  return verifyInternalSecretToken(a.trim().toLowerCase(), b.trim().toLowerCase());
}

function isVerifiedSuperAdminUser(user: JwtAccessPayload | null | undefined): boolean {
  return Boolean(user?.roles?.includes(Role.SUPER_ADMIN) && user?.mfaVerified === true);
}

function sanitizeStorefrontTaxPayload<T>(payload: T): T {
  return redactRestrictedFields(stripStorefrontSensitiveFields(payload), [Role.CUSTOMER]);
}

function maskPublicPhoneMiddle(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.includes('*')) {
    return trimmed;
  }
  let normalized = trimmed.replace(/[^\d+]/g, '');
  if (normalized.startsWith('+84') && normalized.length >= 11) {
    normalized = `0${normalized.slice(3)}`;
  } else if (normalized.startsWith('84') && normalized.length === 11) {
    normalized = `0${normalized.slice(2)}`;
  }
  const digits = normalized.replace(/\D/g, '');
  if (!digits) {
    return '***';
  }
  if (digits.length < 7) {
    return `***${digits.slice(-2)}`;
  }
  return `${digits.slice(0, 3)}****${digits.slice(-3)}`;
}

function maskPublicEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.includes('*')) {
    return trimmed;
  }
  const atIdx = trimmed.indexOf('@');
  if (atIdx <= 0) {
    return '***';
  }
  const local = trimmed.slice(0, atIdx);
  const domain = trimmed.slice(atIdx + 1);
  if (!domain) {
    return '***';
  }
  const visible = local.length <= 2 ? local[0] ?? '*' : local.slice(0, 2);
  return `${visible}***@${domain}`;
}

function maskPublicStreetAddress(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.includes('***')) {
    return trimmed;
  }
  const parts = trimmed
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length >= 4) {
    return parts.slice(-3).join(', ');
  }
  if (parts.length === 3) {
    return ADMIN_AREA_PREFIX_RE.test(parts[0] ?? '')
      ? parts.join(', ')
      : parts.slice(1).join(', ');
  }
  if (parts.length === 2) {
    return ADMIN_AREA_PREFIX_RE.test(parts[0] ?? '')
      ? parts.join(', ')
      : parts[1] ?? '*** (Đã ẩn địa chỉ chi tiết)';
  }
  const adminTailMatch =
    /((?:Phường|Xã|Thị\s+trấn|Quận|Huyện|Thị\s+xã|Thành\s+phố|TP\.?|Tỉnh)\s+.+)$/iu.exec(
      trimmed,
    );
  if (adminTailMatch?.[1]) {
    return adminTailMatch[1].trim();
  }
  return '*** (Đã ẩn địa chỉ chi tiết)';
}

function sanitizeReceiptFilenameSegment(raw: string): string {
  const cleaned = raw.trim().replace(/[^A-Za-z0-9._-]/g, '-');
  return cleaned.length > 0 ? cleaned : 'Receipt';
}

function resolveOrderVatMetadata(orderObj: Record<string, unknown> | null): {
  vatInvoiceRequested: boolean;
  vatRequestDeadlineAt: string | null;
} {
  const vatInvoiceRequested = Boolean(
    orderObj?.vatInvoiceRequested ?? orderObj?.vat_invoice_requested ?? false,
  );
  const explicitDeadline =
    typeof orderObj?.vatRequestDeadlineAt === 'string' && orderObj.vatRequestDeadlineAt.trim()
      ? orderObj.vatRequestDeadlineAt.trim()
      : typeof orderObj?.vat_request_deadline_at === 'string' &&
          orderObj.vat_request_deadline_at.trim()
        ? orderObj.vat_request_deadline_at.trim()
        : null;
  if (explicitDeadline) {
    return { vatInvoiceRequested, vatRequestDeadlineAt: explicitDeadline };
  }
  const rawCreatedAt =
    typeof orderObj?.createdAt === 'string'
      ? orderObj.createdAt
      : typeof orderObj?.created_at === 'string'
        ? orderObj.created_at
        : null;
  if (rawCreatedAt) {
    const createdMs = Date.parse(rawCreatedAt);
    if (Number.isFinite(createdMs)) {
      return {
        vatInvoiceRequested,
        vatRequestDeadlineAt: new Date(createdMs + 24 * 60 * 60 * 1000).toISOString(),
      };
    }
  }
  return { vatInvoiceRequested, vatRequestDeadlineAt: null };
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
  const rec = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  const fallbackRawPhone =
    rec.phone ??
    rec.buyerPhone ??
    rec.buyer_phone ??
    rec.customerPhone ??
    rec.customer_phone ??
    rec.recipientPhone ??
    rec.recipient_phone;
  const fallbackRawAddress =
    rec.buyerAddress ??
    rec.buyer_address ??
    rec.shippingAddress ??
    rec.shipping_address ??
    rec.streetLine ??
    rec.street_line;
  const fallbackRawEmail =
    rec.email ??
    rec.buyerEmail ??
    rec.buyer_email ??
    rec.customerEmail ??
    rec.customer_email;

  for (const [key, val] of Object.entries(rec)) {
    const lower = key.toLowerCase();
    if (PUBLIC_VERIFY_RAW_PII_KEYS.has(lower)) {
      continue;
    }
    if (lower === 'maskedphone' || lower === 'masked_phone') {
      out[key] = maskPublicPhoneMiddle(val ?? fallbackRawPhone);
      continue;
    }
    if (lower === 'maskedaddress' || lower === 'masked_address') {
      out[key] = maskPublicStreetAddress(val ?? fallbackRawAddress);
      continue;
    }
    if (lower === 'maskedemail' || lower === 'masked_email') {
      out[key] = maskPublicEmail(val ?? fallbackRawEmail);
      continue;
    }
    out[key] = scrubRawPiiRecursive(val);
  }

  if (
    out.maskedPhone === undefined &&
    out.masked_phone === undefined &&
    typeof fallbackRawPhone === 'string' &&
    fallbackRawPhone.trim()
  ) {
    out.maskedPhone = maskPublicPhoneMiddle(fallbackRawPhone);
  }
  if (
    out.maskedAddress === undefined &&
    out.masked_address === undefined &&
    typeof fallbackRawAddress === 'string' &&
    fallbackRawAddress.trim()
  ) {
    out.maskedAddress = maskPublicStreetAddress(fallbackRawAddress);
  }
  if (
    out.maskedEmail === undefined &&
    out.masked_email === undefined &&
    typeof fallbackRawEmail === 'string' &&
    fallbackRawEmail.trim()
  ) {
    out.maskedEmail = maskPublicEmail(fallbackRawEmail);
  }

  return out;
}

function sanitizePublicReceiptVerifyPayload(payload: unknown): unknown {
  return scrubRawPiiRecursive(sanitizeStorefrontTaxPayload(payload));
}

function maskLookupReceiptRecord(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => maskLookupReceiptRecord(item));
  }
  const rec = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(rec)) {
    const lower = key.toLowerCase();
    if (lower === 'hmacsignature' || lower === 'hmac_signature') {
      continue;
    }
    if (
      lower === 'phone' ||
      lower === 'buyerphone' ||
      lower === 'buyer_phone' ||
      lower === 'customerphone' ||
      lower === 'customer_phone' ||
      lower === 'recipientphone' ||
      lower === 'recipient_phone' ||
      lower === 'maskedphone' ||
      lower === 'masked_phone'
    ) {
      out[key] = maskPublicPhoneMiddle(val);
      continue;
    }
    if (
      lower === 'shippingaddress' ||
      lower === 'shipping_address' ||
      lower === 'buyeraddress' ||
      lower === 'buyer_address' ||
      lower === 'streetline' ||
      lower === 'street_line' ||
      lower === 'maskedaddress' ||
      lower === 'masked_address'
    ) {
      out[key] = maskPublicStreetAddress(val);
      continue;
    }
    if (
      lower === 'email' ||
      lower === 'buyeremail' ||
      lower === 'buyer_email' ||
      lower === 'customeremail' ||
      lower === 'customer_email' ||
      lower === 'maskedemail' ||
      lower === 'masked_email'
    ) {
      out[key] = maskPublicEmail(val);
      continue;
    }
    out[key] = maskLookupReceiptRecord(val);
  }
  return out;
}

function sanitizeLookupReceiptsPayload(payload: unknown): unknown {
  return maskLookupReceiptRecord(sanitizeStorefrontTaxPayload(payload));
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

export function resolveTargetReceiptId(
  receipts: Record<string, unknown>[],
  requestedReceiptId: string | undefined,
  requestedReceiptType?: string,
): { ok: true; receiptId: string } | { ok: false; status: number; code: ErrorCode; message: string } {
  if (receipts.length === 0) {
    return {
      ok: false,
      status: HttpStatus.NOT_FOUND,
      code: ErrorCode.NOT_FOUND,
      message: 'Đơn hàng này chưa có biên lai thanh toán được phát hành.',
    };
  }

  const trimmedReq = requestedReceiptId?.trim();
  if (trimmedReq) {
    const matched = receipts.find((r) => String(r.id ?? '').trim() === trimmedReq);
    if (!matched) {
      return {
        ok: false,
        status: HttpStatus.FORBIDDEN,
        code: ErrorCode.FORBIDDEN,
        message: 'Biên lai thanh toán được yêu cầu không thuộc về đơn hàng này.',
      };
    }
    return { ok: true, receiptId: trimmedReq };
  }

  const normalizedType = requestedReceiptType?.trim().toUpperCase();
  const preferred =
    (normalizedType
      ? receipts.find(
          (r) =>
            String(r.receiptType ?? r.receipt_type ?? '')
              .trim()
              .toUpperCase() === normalizedType,
        )
      : undefined) ?? receipts[0];
  const resolvedId = typeof preferred?.id === 'string' ? preferred.id.trim() : '';
  if (!resolvedId) {
    return {
      ok: false,
      status: HttpStatus.NOT_FOUND,
      code: ErrorCode.NOT_FOUND,
      message: 'Không tìm thấy mã định danh biên lai thanh toán cho đơn hàng này.',
    };
  }
  return { ok: true, receiptId: resolvedId };
}

function sendStorefrontJsonOrBinary(
  proxy: HttpProxyService,
  res: Response,
  upstream: ProxyResponseResult,
  receiptFilenameNumber?: string,
): void {
  if (isJsonContentType(upstream.contentType) && !Buffer.isBuffer(upstream.body)) {
    proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeStorefrontTaxPayload(payload),
    );
    return;
  }
  if (upstream.ok && receiptFilenameNumber) {
    const safeNo = sanitizeReceiptFilenameSegment(receiptFilenameNumber);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="Bien-lai-TryVibe-${safeNo}.pdf"`,
    );
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
  }
  proxy.sendProxyResponse(res, upstream);
}

async function resolveAndStreamOrderReceiptPdfByNumber(params: {
  proxy: HttpProxyService;
  paymentPromoServiceUrl: string;
  serviceName: string;
  verifiedOrderCode: string;
  receiptNumberOrId: string;
  req: AuthenticatedRequest;
  res: Response;
  correlationId: string;
  internalHeaders: Record<string, string>;
}): Promise<void> {
  const targetRef = params.receiptNumberOrId.trim();
  if (!targetRef) {
    params.res.status(HttpStatus.BAD_REQUEST).json(
      createApiErrorResponse(
        ErrorCode.VALIDATION_ERROR,
        'Số biên lai không hợp lệ.',
        undefined,
        { correlationId: params.correlationId, service: params.serviceName },
      ),
    );
    return;
  }

  const listRes = await params.proxy.request({
    method: 'GET',
    url: `${params.paymentPromoServiceUrl}/v1/receipts/by-order/${encodeURIComponent(params.verifiedOrderCode)}`,
    req: params.req,
    correlationId: params.correlationId,
    extraHeaders: params.internalHeaders,
  });

  if (!listRes.ok) {
    params.res.setHeader('Cache-Control', 'no-store');
    params.proxy.sendProxyResponse(params.res, listRes, (payload) =>
      sanitizeStorefrontTaxPayload(payload),
    );
    return;
  }

  const receipts = extractDataList(listRes.body);
  const targetUpper = targetRef.toUpperCase();
  const matched = receipts.find((r) => {
    const rNo = typeof r.receiptNumber === 'string' ? r.receiptNumber.trim().toUpperCase() : '';
    const rNoSnake =
      typeof r.receipt_number === 'string' ? r.receipt_number.trim().toUpperCase() : '';
    const rId = typeof r.id === 'string' ? r.id.trim() : '';
    return rNo === targetUpper || rNoSnake === targetUpper || rId === targetRef;
  });

  if (!matched) {
    params.res.status(HttpStatus.NOT_FOUND).json(
      createApiErrorResponse(
        ErrorCode.NOT_FOUND,
        'Không tìm thấy biên lai thuộc đơn hàng này.',
        { orderCode: params.verifiedOrderCode, receiptNumber: targetRef },
        { correlationId: params.correlationId, service: params.serviceName },
      ),
    );
    return;
  }

  const matchedId = typeof matched.id === 'string' ? matched.id.trim() : '';
  const canonicalReceiptNo =
    (typeof matched.receiptNumber === 'string' && matched.receiptNumber.trim()) ||
    (typeof matched.receipt_number === 'string' && matched.receipt_number.trim()) ||
    targetRef;
  const matchedType =
    (typeof matched.receiptType === 'string' && matched.receiptType.trim()) ||
    (typeof matched.receipt_type === 'string' && matched.receipt_type.trim()) ||
    undefined;

  let pdfRes: ProxyResponseResult | null = null;
  if (matchedId) {
    pdfRes = await params.proxy.request({
      method: 'GET',
      url: `${params.paymentPromoServiceUrl}/v1/receipts/${encodeURIComponent(matchedId)}/pdf`,
      req: params.req,
      binary: true,
      timeoutMs: 25_000,
      correlationId: params.correlationId,
      extraHeaders: params.internalHeaders,
    });
  }

  if (!pdfRes || pdfRes.status === HttpStatus.NOT_FOUND) {
    const qs = buildCanonicalQueryString({
      ...(matchedId ? { receiptId: matchedId } : {}),
      ...(matchedType ? { receiptType: matchedType } : {}),
    });
    pdfRes = await params.proxy.request({
      method: 'GET',
      url: `${params.paymentPromoServiceUrl}/v1/receipts/by-order/${encodeURIComponent(params.verifiedOrderCode)}/pdf${qs ? `?${qs}` : ''}`,
      req: params.req,
      binary: true,
      timeoutMs: 25_000,
      correlationId: params.correlationId,
      extraHeaders: params.internalHeaders,
    });
  }

  params.res.setHeader('Cache-Control', 'private, no-store');
  sendStorefrontJsonOrBinary(
    params.proxy,
    params.res,
    pdfRes,
    canonicalReceiptNo,
  );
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
    delete req.headers['x-user-roles'];
    delete req.headers['x-actor-roles'];
    delete req.headers['x-portal-scope'];
    delete req.headers['x-supplier-id'];
    delete req.headers['x-internal-secret'];
    delete req.headers['x-mfa-verified'];

    const user = (await this.jwtVerifier.verifyRequestOptional(req)) ?? req.user ?? null;
    if (user) {
      req.user = user;
    }
    const isVerifiedSuperAdmin = isVerifiedSuperAdminUser(user);
    const clampedRole = user
      ? isVerifiedSuperAdmin
        ? Role.SUPER_ADMIN
        : Role.CUSTOMER
      : undefined;

    const rawGuest = req.headers['x-guest-session-id'];
    const guestSessionId = (Array.isArray(rawGuest) ? rawGuest[0] : rawGuest)?.trim() || undefined;
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const clientIp = this.proxy.extractClientIp(req);

    return {
      'x-user-id': user?.sub,
      'x-actor-roles': clampedRole,
      'x-user-roles': clampedRole,
      'x-portal-scope': 'STOREFRONT',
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
  ): Promise<{
    orderCode: string;
    orderObj: Record<string, unknown> | null;
    callerHeaders: Record<string, string | undefined>;
  } | null> {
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
        sanitizeStorefrontTaxPayload(payload),
      );
      return null;
    }

    const rawDataObj = extractDataObject(orderRes.body);
    const orderObj = asRecord(rawDataObj?.order) ?? rawDataObj;
    const callerUserId = callerHeaders['x-user-id'];
    const callerGuestId = callerHeaders['x-guest-session-id'];
    const isVerifiedSuperAdmin = isVerifiedSuperAdminUser(req.user);
    const ownerUserId =
      (typeof orderObj?.userId === 'string' && orderObj.userId.trim()) ||
      (typeof orderObj?.user_id === 'string' && orderObj.user_id.trim()) ||
      (typeof orderObj?.customerId === 'string' && orderObj.customerId.trim()) ||
      (typeof orderObj?.customer_id === 'string' && orderObj.customer_id.trim()) ||
      null;
    const ownerGuestId =
      (typeof orderObj?.guestSessionId === 'string' && orderObj.guestSessionId.trim()) ||
      (typeof orderObj?.guest_session_id === 'string' && orderObj.guest_session_id.trim()) ||
      null;

    if (!isVerifiedSuperAdmin) {
      if (callerUserId) {
        const matchesUserOwner = Boolean(
          ownerUserId && timingSafeOwnerEqual(ownerUserId, callerUserId),
        );
        const matchesGuestOwner = Boolean(
          !ownerUserId &&
            callerGuestId &&
            ownerGuestId &&
            timingSafeOwnerEqual(ownerGuestId, callerGuestId),
        );
        if (!matchesUserOwner && !matchesGuestOwner) {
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
      } else if (
        ownerUserId ||
        (ownerGuestId && (!callerGuestId || !timingSafeOwnerEqual(ownerGuestId, callerGuestId)))
      ) {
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
    }

    const canonicalCode =
      typeof orderObj?.orderCode === 'string' && orderObj.orderCode.trim()
        ? orderObj.orderCode.trim()
        : orderCode;
    return { orderCode: canonicalCode, orderObj, callerHeaders };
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
    if (
      !trimmed ||
      trimmed.length < 8 ||
      !trimmed.includes('.') ||
      !SAFE_PUBLIC_RECEIPT_TOKEN_RE.test(trimmed)
    ) {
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
    if (
      !upstream.ok &&
      (upstream.status === HttpStatus.UNAUTHORIZED ||
        upstream.status === HttpStatus.FORBIDDEN ||
        upstream.status === HttpStatus.NOT_FOUND ||
        upstream.status === HttpStatus.UNPROCESSABLE_ENTITY)
    ) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Chữ ký HMAC-SHA256 không hợp lệ hoặc mã xác thực biên lai đã bị chỉnh sửa.',
          { signatureVerified: false },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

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
    if (
      !trimmed ||
      trimmed.length < 8 ||
      !trimmed.includes('.') ||
      !SAFE_PUBLIC_RECEIPT_TOKEN_RE.test(trimmed)
    ) {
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
    if (
      !upstream.ok &&
      (upstream.status === HttpStatus.UNAUTHORIZED ||
        upstream.status === HttpStatus.FORBIDDEN ||
        upstream.status === HttpStatus.NOT_FOUND ||
        upstream.status === HttpStatus.UNPROCESSABLE_ENTITY)
    ) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Chữ ký HMAC-SHA256 không hợp lệ hoặc mã xác thực biên lai đã bị chỉnh sửa.',
          { signatureVerified: false },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }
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

    const requestedReceiptNumber =
      typeof query.receiptNumber === 'string' && query.receiptNumber.trim()
        ? query.receiptNumber.trim()
        : undefined;

    if (requestedReceiptNumber) {
      await resolveAndStreamOrderReceiptPdfByNumber({
        proxy: this.proxy,
        paymentPromoServiceUrl: this.config.paymentPromoServiceUrl,
        serviceName: this.config.serviceName,
        verifiedOrderCode: verifiedCode,
        receiptNumberOrId: requestedReceiptNumber,
        req,
        res,
        correlationId,
        internalHeaders: this.buildInternalHeaders(correlationId),
      });
      return;
    }

    const requestedReceiptId =
      typeof query.receiptId === 'string' && query.receiptId.trim()
        ? query.receiptId.trim()
        : undefined;
    const requestedReceiptType =
      typeof query.receiptType === 'string' && query.receiptType.trim()
        ? query.receiptType.trim()
        : undefined;

    let verifiedReceiptId: string | undefined;
    if (requestedReceiptId) {
      const listRes = await this.proxy.request({
        method: 'GET',
        url: `${this.config.paymentPromoServiceUrl}/v1/receipts/by-order/${encodeURIComponent(verifiedCode)}`,
        req,
        correlationId,
        extraHeaders: this.buildInternalHeaders(correlationId),
      });
      if (!listRes.ok) {
        res.setHeader('Cache-Control', 'no-store');
        this.proxy.sendProxyResponse(res, listRes, (payload) =>
          sanitizeStorefrontTaxPayload(payload),
        );
        return;
      }
      const resolved = resolveTargetReceiptId(
        extractDataList(listRes.body),
        requestedReceiptId,
        requestedReceiptType,
      );
      if (!resolved.ok) {
        res.setHeader('Cache-Control', 'no-store');
        res.status(resolved.status).json(
          createApiErrorResponse(resolved.code, resolved.message, undefined, {
            correlationId,
            service: this.config.serviceName,
          }),
        );
        return;
      }
      verifiedReceiptId = resolved.receiptId;
    }

    const receiptParams: Record<string, unknown> = {};
    if (verifiedReceiptId) {
      receiptParams.receiptId = verifiedReceiptId;
    }
    if (requestedReceiptType) {
      receiptParams.receiptType = requestedReceiptType;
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
    sendStorefrontJsonOrBinary(this.proxy, res, upstream, verifiedCode);
  }

  @Get('orders/lookup/receipts/:receiptNumber/pdf')
  async downloadLookupReceiptPdfByNumber(
    @Param('receiptNumber') receiptNumber: string,
    @Query() query: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const verifiedCode = await this.verifyPublicLookupOrder(query, req, res, correlationId);
    if (!verifiedCode) return;

    await resolveAndStreamOrderReceiptPdfByNumber({
      proxy: this.proxy,
      paymentPromoServiceUrl: this.config.paymentPromoServiceUrl,
      serviceName: this.config.serviceName,
      verifiedOrderCode: verifiedCode,
      receiptNumberOrId: receiptNumber,
      req,
      res,
      correlationId,
      internalHeaders: this.buildInternalHeaders(correlationId),
    });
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

    const internalHeaders = this.buildInternalHeaders(correlationId);
    const [upstream, einvoicesSettled] = await Promise.all([
      this.proxy.request({
        method: 'GET',
        url: `${this.config.paymentPromoServiceUrl}/v1/receipts/by-order/${encodeURIComponent(verifiedCode)}`,
        req,
        correlationId,
        extraHeaders: internalHeaders,
      }),
      this.proxy
        .request({
          method: 'GET',
          url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/by-order/${encodeURIComponent(verifiedCode)}`,
          req,
          correlationId,
          extraHeaders: internalHeaders,
        })
        .catch(() => null),
    ]);

    res.setHeader('Cache-Control', 'no-store');
    if (!upstream.ok) {
      this.proxy.sendProxyResponse(res, upstream, (payload) =>
        sanitizeLookupReceiptsPayload(payload),
      );
      return;
    }

    const sanitizedReceipts = sanitizeLookupReceiptsPayload(extractDataList(upstream.body));
    const sanitizedEinvoices =
      einvoicesSettled && einvoicesSettled.ok
        ? sanitizeStorefrontTaxPayload(extractDataList(einvoicesSettled.body))
        : [];

    res.status(HttpStatus.OK).json(
      createApiResponse(
        {
          items: sanitizedReceipts,
          receipts: sanitizedReceipts,
          einvoices: sanitizedEinvoices,
        },
        { correlationId, service: this.config.serviceName },
      ),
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
              'Đã quá thời hạn yêu cầu xuất hóa đơn VAT bổ sung cho đơn hàng này. Vui lòng liên hệ bộ phận CSKH TryVibe Fashion Store để được hỗ trợ.',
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

    const internalHeaders = this.buildInternalHeaders(correlationId);
    const [upstream, einvoicesSettled] = await Promise.all([
      this.proxy.request({
        method: 'GET',
        url: `${this.config.paymentPromoServiceUrl}/v1/receipts/by-order/${encodeURIComponent(verified.orderCode)}`,
        req,
        correlationId,
        extraHeaders: internalHeaders,
      }),
      this.proxy
        .request({
          method: 'GET',
          url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/by-order/${encodeURIComponent(verified.orderCode)}`,
          req,
          correlationId,
          extraHeaders: internalHeaders,
        })
        .catch(() => null),
    ]);

    res.setHeader('Cache-Control', 'no-store');
    if (!upstream.ok) {
      this.proxy.sendProxyResponse(res, upstream, (payload) =>
        sanitizeStorefrontTaxPayload(payload),
      );
      return;
    }

    const sanitizedReceipts = sanitizeStorefrontTaxPayload(extractDataList(upstream.body));
    const sanitizedEinvoices =
      einvoicesSettled && einvoicesSettled.ok
        ? sanitizeStorefrontTaxPayload(extractDataList(einvoicesSettled.body))
        : [];
    const vatMeta = resolveOrderVatMetadata(verified.orderObj);

    res.status(HttpStatus.OK).json(
      createApiResponse(
        {
          items: sanitizedReceipts,
          receipts: sanitizedReceipts,
          einvoices: sanitizedEinvoices,
          vatInvoiceRequested: vatMeta.vatInvoiceRequested,
          vatRequestDeadlineAt: vatMeta.vatRequestDeadlineAt,
        },
        { correlationId, service: this.config.serviceName },
      ),
    );
  }

  @Get('orders/:code/receipts/:receiptNumber/pdf')
  async downloadStorefrontOrderReceiptPdfByNumber(
    @Param('code') code: string,
    @Param('receiptNumber') receiptNumber: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const verified = await this.verifySessionOrderOwnership(code, req, res, correlationId);
    if (!verified) return;

    await resolveAndStreamOrderReceiptPdfByNumber({
      proxy: this.proxy,
      paymentPromoServiceUrl: this.config.paymentPromoServiceUrl,
      serviceName: this.config.serviceName,
      verifiedOrderCode: verified.orderCode,
      receiptNumberOrId: receiptNumber,
      req,
      res,
      correlationId,
      internalHeaders: this.buildInternalHeaders(correlationId),
    });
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

    const requestedReceiptId = receiptId?.trim() || undefined;
    const requestedReceiptType = receiptType?.trim() || undefined;
    let verifiedReceiptId: string | undefined;

    if (requestedReceiptId) {
      const listRes = await this.proxy.request({
        method: 'GET',
        url: `${this.config.paymentPromoServiceUrl}/v1/receipts/by-order/${encodeURIComponent(verified.orderCode)}`,
        req,
        correlationId,
        extraHeaders: this.buildInternalHeaders(correlationId),
      });
      if (!listRes.ok) {
        res.setHeader('Cache-Control', 'no-store');
        this.proxy.sendProxyResponse(res, listRes, (payload) =>
          sanitizeStorefrontTaxPayload(payload),
        );
        return;
      }
      const resolved = resolveTargetReceiptId(
        extractDataList(listRes.body),
        requestedReceiptId,
        requestedReceiptType,
      );
      if (!resolved.ok) {
        res.setHeader('Cache-Control', 'no-store');
        res.status(resolved.status).json(
          createApiErrorResponse(resolved.code, resolved.message, undefined, {
            correlationId,
            service: this.config.serviceName,
          }),
        );
        return;
      }
      verifiedReceiptId = resolved.receiptId;
    }

    const receiptQs = buildCanonicalQueryString({
      ...(verifiedReceiptId ? { receiptId: verifiedReceiptId } : {}),
      ...(requestedReceiptType ? { receiptType: requestedReceiptType } : {}),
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
    sendStorefrontJsonOrBinary(this.proxy, res, upstream, verifiedReceiptId || verified.orderCode);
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

    const verified = await this.verifySessionOrderOwnership(code, req, res, correlationId);
    if (!verified) return;
    const callerHeaders = verified.callerHeaders;

    const orderReqRes = await this.proxy.request({
      method: 'POST',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(verified.orderCode)}/einvoice-request`,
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
        : verified.orderCode;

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
        ...(callerHeaders['x-actor-roles']
          ? {
              'x-actor-roles': callerHeaders['x-actor-roles'],
              'x-user-roles': callerHeaders['x-actor-roles'],
            }
          : {}),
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
    delete req.headers['x-user-roles'];
    delete req.headers['x-actor-roles'];
    delete req.headers['x-portal-scope'];
    delete req.headers['x-supplier-id'];
    delete req.headers['x-internal-secret'];
    delete req.headers['x-mfa-verified'];
    const clampedRole = isVerifiedSuperAdminUser(user) ? Role.SUPER_ADMIN : Role.CUSTOMER;
    return {
      'x-user-id': user.sub,
      'x-user-email': user.email,
      'x-actor-roles': clampedRole,
      'x-user-roles': clampedRole,
      'x-portal-scope': 'STOREFRONT',
      'x-loyalty-tier': user.loyaltyTier,
      'x-correlation-id': correlationId,
    };
  }

  private buildInternalHeaders(
    user: JwtAccessPayload,
    correlationId: string,
  ): Record<string, string> {
    const clampedRole = isVerifiedSuperAdminUser(user) ? Role.SUPER_ADMIN : Role.CUSTOMER;
    return {
      'x-internal-secret': this.config.internalServiceSecret,
      'x-user-id': user.sub,
      'x-user-email': user.email,
      'x-actor-roles': clampedRole,
      'x-user-roles': clampedRole,
      'x-portal-scope': 'STOREFRONT',
      'x-correlation-id': correlationId,
    };
  }

  /**
   * Strict JWT ownership verification via `order-rma`:
   * verifies that `:code` exists and belongs to `user.sub` (or caller is 2FA-verified SUPER_ADMIN).
   */
  private async verifyCustomerOrderOwnership(
    code: string,
    req: AuthenticatedRequest,
    res: Response,
    user: JwtAccessPayload,
    correlationId: string,
  ): Promise<{ orderCode: string; orderObj: Record<string, unknown> | null } | null> {
    const orderRes = await this.proxy.request({
      method: 'GET',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(code)}`,
      req,
      correlationId,
      extraHeaders: this.buildVerifiedCustomerHeaders(req, user, correlationId),
    });

    if (!orderRes.ok) {
      this.proxy.sendProxyResponse(res, orderRes, (payload) =>
        sanitizeStorefrontTaxPayload(payload),
      );
      return null;
    }

    const rawDataObj = extractDataObject(orderRes.body);
    const orderObj = asRecord(rawDataObj?.order) ?? rawDataObj;
    const isVerifiedSuperAdmin = isVerifiedSuperAdminUser(user);
    const ownerUserId =
      (typeof orderObj?.userId === 'string' && orderObj.userId.trim()) ||
      (typeof orderObj?.user_id === 'string' && orderObj.user_id.trim()) ||
      (typeof orderObj?.customerId === 'string' && orderObj.customerId.trim()) ||
      (typeof orderObj?.customer_id === 'string' && orderObj.customer_id.trim()) ||
      null;

    if (!isVerifiedSuperAdmin && (!ownerUserId || !timingSafeOwnerEqual(ownerUserId, user.sub))) {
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

    const canonicalOrderCode =
      typeof orderObj?.orderCode === 'string' && orderObj.orderCode.trim()
        ? orderObj.orderCode.trim()
        : code;
    return { orderCode: canonicalOrderCode, orderObj };
  }

  @Get('orders/:code/receipts')
  async listMyOrderReceipts(
    @Param('code') code: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const verified = await this.verifyCustomerOrderOwnership(
      code,
      req,
      res,
      user,
      correlationId,
    );
    if (!verified) return;

    const internalHeaders = this.buildInternalHeaders(user, correlationId);
    const [upstream, einvoicesSettled] = await Promise.all([
      this.proxy.request({
        method: 'GET',
        url: `${this.config.paymentPromoServiceUrl}/v1/receipts/by-order/${encodeURIComponent(verified.orderCode)}`,
        req,
        correlationId,
        extraHeaders: internalHeaders,
      }),
      this.proxy
        .request({
          method: 'GET',
          url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/by-order/${encodeURIComponent(verified.orderCode)}`,
          req,
          correlationId,
          extraHeaders: internalHeaders,
        })
        .catch(() => null),
    ]);

    res.setHeader('Cache-Control', 'no-store');
    if (!upstream.ok) {
      this.proxy.sendProxyResponse(res, upstream, (payload) =>
        sanitizeStorefrontTaxPayload(payload),
      );
      return;
    }

    const sanitizedReceipts = sanitizeStorefrontTaxPayload(extractDataList(upstream.body));
    const sanitizedEinvoices =
      einvoicesSettled && einvoicesSettled.ok
        ? sanitizeStorefrontTaxPayload(extractDataList(einvoicesSettled.body))
        : [];
    const vatMeta = resolveOrderVatMetadata(verified.orderObj);

    res.status(HttpStatus.OK).json(
      createApiResponse(
        {
          items: sanitizedReceipts,
          receipts: sanitizedReceipts,
          einvoices: sanitizedEinvoices,
          vatInvoiceRequested: vatMeta.vatInvoiceRequested,
          vatRequestDeadlineAt: vatMeta.vatRequestDeadlineAt,
        },
        { correlationId, service: this.config.serviceName },
      ),
    );
  }

  @Get('orders/:code/receipts/:receiptNumber/pdf')
  async downloadMyOrderReceiptPdfByNumber(
    @Param('code') code: string,
    @Param('receiptNumber') receiptNumber: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const verified = await this.verifyCustomerOrderOwnership(
      code,
      req,
      res,
      user,
      correlationId,
    );
    if (!verified) return;

    await resolveAndStreamOrderReceiptPdfByNumber({
      proxy: this.proxy,
      paymentPromoServiceUrl: this.config.paymentPromoServiceUrl,
      serviceName: this.config.serviceName,
      verifiedOrderCode: verified.orderCode,
      receiptNumberOrId: receiptNumber,
      req,
      res,
      correlationId,
      internalHeaders: this.buildInternalHeaders(user, correlationId),
    });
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
    const verified = await this.verifyCustomerOrderOwnership(
      code,
      req,
      res,
      user,
      correlationId,
    );
    if (!verified) return;

    const requestedReceiptId = receiptId?.trim() || undefined;
    const requestedReceiptType = receiptType?.trim() || undefined;
    let verifiedReceiptId: string | undefined;

    if (requestedReceiptId) {
      const listRes = await this.proxy.request({
        method: 'GET',
        url: `${this.config.paymentPromoServiceUrl}/v1/receipts/by-order/${encodeURIComponent(verified.orderCode)}`,
        req,
        correlationId,
        extraHeaders: this.buildInternalHeaders(user, correlationId),
      });
      if (!listRes.ok) {
        res.setHeader('Cache-Control', 'no-store');
        this.proxy.sendProxyResponse(res, listRes, (payload) =>
          sanitizeStorefrontTaxPayload(payload),
        );
        return;
      }
      const resolved = resolveTargetReceiptId(
        extractDataList(listRes.body),
        requestedReceiptId,
        requestedReceiptType,
      );
      if (!resolved.ok) {
        res.setHeader('Cache-Control', 'no-store');
        res.status(resolved.status).json(
          createApiErrorResponse(resolved.code, resolved.message, undefined, {
            correlationId,
            service: this.config.serviceName,
          }),
        );
        return;
      }
      verifiedReceiptId = resolved.receiptId;
    }

    const receiptQs = buildCanonicalQueryString({
      ...(verifiedReceiptId ? { receiptId: verifiedReceiptId } : {}),
      ...(requestedReceiptType ? { receiptType: requestedReceiptType } : {}),
    });

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/receipts/by-order/${encodeURIComponent(verified.orderCode)}/pdf${receiptQs ? `?${receiptQs}` : ''}`,
      req,
      binary: true,
      timeoutMs: 25_000,
      correlationId,
      extraHeaders: this.buildInternalHeaders(user, correlationId),
    });

    res.setHeader('Cache-Control', 'no-store');
    sendStorefrontJsonOrBinary(this.proxy, res, upstream, verifiedReceiptId || verified.orderCode);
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

    const verified = await this.verifyCustomerOrderOwnership(
      code,
      req,
      res,
      user,
      correlationId,
    );
    if (!verified) return;

    // 1. Persist buyer VAT request on order-rma (verifies owner + vat_request_deadline_at!)
    const orderReqRes = await this.proxy.request({
      method: 'POST',
      url: `${this.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(verified.orderCode)}/einvoice-request`,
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
        : verified.orderCode;

    // 2. Trigger payment-promo to issue/sign the E-Invoice immediately for this order
    const clampedRole = isVerifiedSuperAdminUser(user) ? Role.SUPER_ADMIN : Role.CUSTOMER;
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
        actorRole: clampedRole,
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
    const verified = await this.verifyCustomerOrderOwnership(
      code,
      req,
      res,
      user,
      correlationId,
    );
    if (!verified) return;

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/by-order/${encodeURIComponent(verified.orderCode)}`,
      req,
      correlationId,
      extraHeaders: this.buildInternalHeaders(user, correlationId),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeStorefrontTaxPayload(payload),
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
    const verified = await this.verifyCustomerOrderOwnership(
      code,
      req,
      res,
      user,
      correlationId,
    );
    if (!verified) return;

    const listRes = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/by-order/${encodeURIComponent(verified.orderCode)}`,
      req,
      correlationId,
      extraHeaders: this.buildInternalHeaders(user, correlationId),
    });
    if (!listRes.ok) {
      this.proxy.sendProxyResponse(res, listRes, (payload) =>
        sanitizeStorefrontTaxPayload(payload),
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
    const verified = await this.verifyCustomerOrderOwnership(
      code,
      req,
      res,
      user,
      correlationId,
    );
    if (!verified) return;

    const listRes = await this.proxy.request({
      method: 'GET',
      url: `${this.config.paymentPromoServiceUrl}/v1/einvoices/by-order/${encodeURIComponent(verified.orderCode)}`,
      req,
      correlationId,
      extraHeaders: this.buildInternalHeaders(user, correlationId),
    });
    if (!listRes.ok) {
      this.proxy.sendProxyResponse(res, listRes, (payload) =>
        sanitizeStorefrontTaxPayload(payload),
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
