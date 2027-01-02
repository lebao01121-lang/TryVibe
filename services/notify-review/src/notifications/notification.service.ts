import { randomUUID } from 'node:crypto';
import * as dns from 'node:dns/promises';
import * as net from 'node:net';
import { Inject, Injectable } from '@nestjs/common';
import nodemailer from 'nodemailer';
import { formatVnd, NotificationChannel } from '@atelier/contracts';
import {
  createSignedEmailOrderViewToken,
  deriveStorefrontOriginFromPublicOrigin,
  resolveReachableStorefrontBaseUrl,
} from '@atelier/db-client';
import { createLogger, isProductionRuntime } from '@atelier/observability';
import {
  sanitizeMarketingHtml,
  sanitizeMarketingImageUrl,
  sanitizePackPhotoUrl,
  sanitizeSafeHttpUrl,
} from '../common/html-sanitize';
import {
  NOTIFY_CONFIG_TOKEN,
  SERVICE_NAME,
  type NotifyReviewConfig,
} from '../config/env';
import { NotifyDbService } from '../db/notify-db.service';
import { NotifyDlqService } from './notify-dlq.service';
import {
  ZaloZnsClient,
  type ZaloZnsDeliveryMode,
  type ZaloZnsDeliveryStatus,
} from './zalo-zns.client';

export interface OrderConfirmedNotifyInput {
  eventId?: string;
  orderCode: string;
  customerEmail: string;
  customerPhone?: string;
  customerName?: string;
  grandTotalVnd?: number;
  trackingCode?: string;
  shippingMethod?: string;
  paymentMethod?: string;
  simulateZnsFailure?: boolean;
  items?: Array<{
    productName?: string;
    skuCode?: string;
    sizeCode?: string;
    colorName?: string;
    qty?: number;
    unitPriceVnd?: number;
  }>;
}

export interface OrderPackedNotifyInput {
  eventId?: string;
  orderCode: string;
  customerEmail: string;
  customerPhone?: string;
  customerName?: string;
  packPhotoUrl: string;
  trackingCode?: string;
  simulateZnsFailure?: boolean;
}

export interface PoSubmittedNotifyInput {
  eventId?: string;
  poNumber: string;
  supplierEmail: string;
  supplierName?: string;
  supplierPhone?: string;
  expectedDeliveryDate?: string;
  totalAmountVnd?: number;
  notes?: string;
  simulateZnsFailure?: boolean;
  items?: Array<{
    skuCode?: string;
    skuId?: string;
    orderedQty?: number;
    unitCostVnd?: number;
  }>;
}

export interface RmaRejectedNotifyInput {
  eventId?: string;
  rmaId: string;
  rmaCode: string;
  orderCode: string;
  customerEmail: string;
  customerPhone?: string;
  customerName?: string;
  reason: string;
  rejectedBy?: string;
  simulateZnsFailure?: boolean;
}

export interface DirectZnsNotifyInput {
  eventId?: string;
  phone: string;
  templateCode: string;
  subject?: string;
  templateData: Record<string, string | number | boolean | null | undefined>;
  simulateZnsFailure?: boolean;
}

export interface OrderPaymentPendingNotifyInput {
  eventId?: string;
  orderCode: string;
  customerEmail: string;
  customerPhone?: string;
  customerName?: string;
  grandTotalVnd?: number;
  paymentMethod?: string;
  simulateZnsFailure?: boolean;
  items?: Array<{
    productName?: string;
    skuCode?: string;
    sizeCode?: string;
    colorName?: string;
    qty?: number;
    unitPriceVnd?: number;
  }>;
}

export interface OrderShippedNotifyInput {
  eventId?: string;
  orderCode: string;
  customerEmail: string;
  customerPhone?: string;
  customerName?: string;
  carrier?: string;
  trackingCode?: string;
  expectedDeliveryTime?: string;
  simulateZnsFailure?: boolean;
  items?: Array<{
    productName?: string;
    skuCode?: string;
    sizeCode?: string;
    colorName?: string;
    qty?: number;
    unitPriceVnd?: number;
  }>;
}

export interface OrderDeliveredNotifyInput {
  eventId?: string;
  orderId?: string;
  orderCode: string;
  customerEmail: string;
  customerPhone?: string;
  customerName?: string;
  deliveredAt?: string;
  productName?: string;
  simulateZnsFailure?: boolean;
}

export interface RmaRequestedNotifyInput {
  eventId?: string;
  rmaId: string;
  rmaCode: string;
  orderCode: string;
  rmaType?: string;
  customerEmail: string;
  customerPhone?: string;
  customerName?: string;
  reason?: string;
  simulateZnsFailure?: boolean;
  items?: Array<{
    productName?: string;
    skuCode?: string;
    sizeCode?: string;
    colorName?: string;
    qty?: number;
    quantity?: number;
    reason?: string;
  }>;
}

export interface RmaApprovedNotifyInput {
  eventId?: string;
  rmaId: string;
  rmaCode: string;
  orderCode: string;
  rmaType?: string;
  exchangeMode?: string;
  returnTrackingCode?: string;
  exchangeTrackingCode?: string;
  customerEmail: string;
  customerPhone?: string;
  customerName?: string;
  simulateZnsFailure?: boolean;
}

export type CskhSupportEventType =
  | 'HANDOVER_REQUESTED'
  | 'AGENT_REPLIED'
  | 'COMPENSATION_GRANTED'
  | 'SESSION_RESOLVED';

export interface CskhSupportNotifyInput {
  eventId?: string;
  sessionId: string;
  eventType: CskhSupportEventType;
  customerEmail: string;
  customerName?: string;
  orderCode?: string;
  agentName?: string;
  messagePreview?: string;
  voucherCode?: string;
  discountLabel?: string;
  loyaltyPoints?: number;
  nowMs?: number;
}

export interface OrderRefundNotifyInput {
  eventId?: string;
  orderCode: string;
  orderId?: string;
  rmaId?: string;
  customerEmail: string;
  customerPhone?: string;
  customerName?: string;
  refundAmountVnd: number;
  reason?: string;
  sourceEvent?: 'order.cancelled_paid' | 'rma.refund_approved' | string;
  simulateZnsFailure?: boolean;
}

export interface ReceiptIssuedNotifyInput {
  eventId?: string;
  receiptId?: string;
  receiptNumber: string;
  receiptType?: string;
  parentReceiptNumber?: string;
  verificationShortCode?: string;
  orderCode: string;
  customerEmail: string;
  customerPhone?: string;
  customerName?: string;
  amountVnd: number;
  amountInWordsVi?: string;
  paymentMethod?: string;
  paidAt?: string;
  publicVerifyToken?: string;
  verifyUrl?: string;
  pdfUrl?: string;
  simulateZnsFailure?: boolean;
}

export interface EInvoiceIssuedNotifyInput {
  eventId?: string;
  einvoiceId?: string;
  orderCode: string;
  formCode?: string;
  symbol: string;
  invoiceNumber: string;
  cqtCode: string;
  lookupCode: string;
  buyerCompanyName?: string;
  buyerFullName?: string;
  buyerTaxCode?: string;
  buyerEmail: string;
  customerPhone?: string;
  subtotalBeforeVatVnd?: number;
  vatAmountVnd?: number;
  grandTotalVnd: number;
  issuedAt?: string;
  xmlUrl?: string;
  pdfUrl?: string;
  simulateZnsFailure?: boolean;
}

export interface EInvoiceAdjustedNotifyInput {
  eventId?: string;
  einvoiceId?: string;
  orderCode: string;
  invoiceKind?: string;
  symbol: string;
  invoiceNumber: string;
  cqtCode?: string;
  lookupCode?: string;
  parentSymbol: string;
  parentInvoiceNumber: string;
  parentIssuedDate: string;
  adjustmentReason: string;
  adjustmentAmountVnd: number;
  buyerCompanyName?: string;
  buyerFullName?: string;
  buyerTaxCode?: string;
  buyerEmail: string;
  customerPhone?: string;
  xmlUrl?: string;
  pdfUrl?: string;
  simulateZnsFailure?: boolean;
}

export interface SendSmtpAndLogParams {
  eventId: string;
  recipient: string;
  subject: string;
  html: string;
  text: string;
  templateCode: string;
  payload: Record<string, unknown>;
  znsPhone?: string;
  znsTemplateData?: Record<string, string | number | boolean | null | undefined>;
  simulateZnsFailure?: boolean;
  correlationId: string;
  traceparent?: string;
}

export interface NotificationDispatchResult {
  eventId: string;
  templateCode: string;
  recipient: string;
  subject: string;
  emailStatus: 'SENT' | 'DEDUPLICATED' | 'FAILED' | 'SKIPPED';
  emailLogId: string | null;
  znsStatus: ZaloZnsDeliveryStatus | 'DEDUPLICATED' | 'SKIPPED';
  znsLogId: string | null;
  znsDeliveryMode: ZaloZnsDeliveryMode | null;
  znsProviderMessageId: string | null;
  znsErrorCode: string | null;
  znsErrorMessage: string | null;
  znsRetryCount: number;
  znsDeadLettered: boolean;
  deduplicated: boolean;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatViTimestamp(raw: string | undefined): string {
  if (!raw || !raw.trim()) {
    return new Date().toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
  }
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) {
    return raw.trim();
  }
  return dt.toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
}

function describeReceiptTypeVi(receiptType: string | undefined): string {
  switch ((receiptType ?? '').trim().toUpperCase()) {
    case 'COD_COLLECTED':
      return 'Biên lai thu hộ COD';
    case 'REFUND_VOUCHER':
      return 'Phiếu xác nhận hoàn tiền';
    default:
      return 'Biên lai thanh toán';
  }
}

function describeEInvoiceKindVi(kind: string | undefined): string {
  switch ((kind ?? '').trim().toUpperCase()) {
    case 'ADJUSTMENT_INCREASE':
      return 'Hóa đơn điều chỉnh tăng';
    case 'REPLACEMENT':
      return 'Hóa đơn thay thế';
    default:
      return 'Hóa đơn điều chỉnh giảm';
  }
}

function renderAtelierEmailShell(params: {
  eyebrow: string;
  title: string;
  lead: string;
  bodyHtml: string;
  footerNote: string;
}): string {
  return [
    '<!DOCTYPE html>',
    '<html lang="vi"><body style="margin:0;padding:24px;background:#F4EBDA;font-family:\'Be Vietnam Pro\',Inter,Arial,sans-serif;color:#1C1410;">',
    '<div style="max-width:600px;margin:0 auto;background:#FBF7EF;border:1px solid #D9C8A9;border-radius:12px;overflow:hidden;">',
    '<div style="background:#1C1410;color:#FBF7EF;padding:22px 28px;border-bottom:2px solid #B08A4A;">',
    `<p style="margin:0 0 6px;font-size:11px;letter-spacing:0.22em;text-transform:uppercase;color:#EBCF8F;">${escapeHtml(params.eyebrow)}</p>`,
    `<h1 style="margin:0;font-family:Georgia,'Cormorant Garamond',serif;font-size:24px;font-weight:600;color:#FBF7EF;">${escapeHtml(params.title)}</h1>`,
    '</div>',
    '<div style="padding:26px 28px;">',
    `<p style="margin:0 0 18px;font-size:14px;line-height:1.65;color:#3A2D25;">${escapeHtml(params.lead)}</p>`,
    params.bodyHtml,
    '</div>',
    '<div style="padding:18px 28px;background:#F4EBDA;border-top:1px solid #E3D5BD;font-size:12px;color:#665547;line-height:1.5;">',
    `<p style="margin:0;">${escapeHtml(params.footerNote)}</p>`,
    '<p style="margin:6px 0 0;color:#8D6E3B;">TryVibe · Fashion Store · 28 Tràng Tiền, Hoàn Kiếm (HN) &amp; 14 Xuân Thủy, Thảo Điền (TP.HCM)</p>',
    '</div>',
    '</div>',
    '</body></html>',
  ].join('');
}

function isLocalSmtpHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === 'mailpit'
  );
}

function sanitizeHeaderToken(raw: string | undefined): string {
  return (raw ?? '').replace(/[\r\n"<>]/g, ' ').replace(/\s+/g, ' ').trim();
}

export function formatNotifyRuntimeSmtpFrom(params: {
  fromName?: string;
  fromEmail?: string;
  smtpUser?: string;
  fallbackFrom?: string;
}): string {
  const cleanName = sanitizeHeaderToken(params.fromName);
  const cleanEmail = (params.fromEmail ?? '').replace(/[\r\n<>]/g, '').trim();
  if (cleanName && cleanEmail) {
    return `${cleanName} <${cleanEmail}>`;
  }
  if (cleanEmail) {
    return cleanEmail;
  }
  if (params.smtpUser && params.smtpUser.trim().includes('@')) {
    return cleanName
      ? `${cleanName} <${params.smtpUser.trim()}>`
      : params.smtpUser.trim();
  }
  return params.fallbackFrom?.trim() || 'TryVibe Fashion Store <no-reply@tryvibe.local>';
}

export interface RuntimeNotifySmtpInput {
  emailMode: 'LOCAL_MAILBOX' | 'LIVE_SMTP';
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  smtpUser?: string;
  smtpPass?: string;
  smtpFromName?: string;
  smtpFromEmail?: string;
  publicStorefrontUrl?: string | null;
}

export interface ProbeNotifySmtpResult {
  ok: boolean;
  latencyMs: number;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  from: string;
  summaryVi: string;
  errorCode: string | null;
  errorDetail: string | null;
}

function normalizeNotifySmtpPasswordForHost(
  host: string,
  rawPass: string | undefined,
): string | undefined {
  const trimmed = rawPass?.trim();
  if (!trimmed) return undefined;
  if (/(?:^|\.)(?:gmail|googlemail)\.com$/i.test(host.trim())) {
    return trimmed.replace(/\s+/g, '');
  }
  return trimmed;
}

function buildNotifyNodemailerTransport(
  params: {
    host: string;
    port: number;
    secure: boolean;
    user?: string;
    pass?: string;
  },
  factory: typeof nodemailer.createTransport = nodemailer.createTransport,
): nodemailer.Transporter {
  const normalizedPass = normalizeNotifySmtpPasswordForHost(params.host, params.pass);
  const hasAuth = Boolean(params.user && normalizedPass);
  const useLocalMailpitMode = !hasAuth && isLocalSmtpHost(params.host);

  return factory({
    host: params.host,
    port: params.port,
    secure: useLocalMailpitMode ? false : params.secure,
    ...(useLocalMailpitMode ? { ignoreTLS: true } : { requireTLS: !params.secure }),
    ...(hasAuth ? { auth: { user: params.user, pass: normalizedPass } } : {}),
    connectionTimeout: useLocalMailpitMode ? 5000 : 12000,
    greetingTimeout: useLocalMailpitMode ? 5000 : 12000,
    socketTimeout: useLocalMailpitMode ? 8000 : 15000,
  });
}

const ALLOWED_LIVE_SMTP_PORTS = new Set([25, 465, 587, 2525]);

const BLOCKED_SMTP_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata.goog',
  'host.docker.internal',
  '0.0.0.0',
]);

function isBlockedPrivateOrLoopbackIp(rawIp: string, allowLoopback: boolean): boolean {
  const cleaned = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const ver = net.isIP(cleaned);
  if (ver === 4) {
    const parts = cleaned.split('.').map((p) => Number.parseInt(p, 10));
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b, c] = parts as [number, number, number, number];
    if (a === 127) return !allowLoopback;
    if (a === 0 || a === 10 || a >= 224) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    return false;
  }
  if (ver === 6) {
    const noZone = cleaned.split('%')[0] ?? cleaned;
    if (noZone === '::1') return !allowLoopback;
    if (noZone === '::') return true;
    const v4Mapped = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(noZone);
    if (v4Mapped?.[1]) return isBlockedPrivateOrLoopbackIp(v4Mapped[1], allowLoopback);
    const v4Hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(noZone);
    if (v4Hex?.[1] && v4Hex?.[2]) {
      const hi = Number.parseInt(v4Hex[1], 16);
      const lo = Number.parseInt(v4Hex[2], 16);
      return isBlockedPrivateOrLoopbackIp(
        `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`,
        allowLoopback,
      );
    }
    const first = Number.parseInt(noZone.split(':')[0] || '0', 16);
    if (Number.isNaN(first)) return true;
    if ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00) {
      return true;
    }
    return false;
  }
  return true;
}

function classifySafeSmtpErrorCode(rawMsg: string): string {
  if (/535|534|530|auth|password|credential|EAUTH/i.test(rawMsg)) return 'SMTP_AUTH_FAILED';
  if (/ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH/i.test(rawMsg)) return 'SMTP_CONNECTION_FAILED';
  if (/ETIMEDOUT|timeout|timed out/i.test(rawMsg)) return 'SMTP_TIMEOUT';
  if (/TLS|SSL|certificate|CERT_/i.test(rawMsg)) return 'SMTP_TLS_FAILED';
  return 'SMTP_VERIFY_FAILED';
}

function validateLiveSmtpTargetSync(params: {
  host: string;
  port: number;
  nodeEnv?: string;
}): { ok: true; normalizedHost: string; allowLocalLoopback: boolean } | { ok: false; errorCode: string; errorDetail: string; summaryVi: string } {
  const isProd = isProductionRuntime(params.nodeEnv);
  const host = params.host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host || /\s/.test(host)) {
    return {
      ok: false,
      errorCode: 'VALIDATION_ERROR',
      errorDetail: 'INVALID_SMTP_HOST',
      summaryVi: 'Địa chỉ máy chủ SMTP không hợp lệ.',
    };
  }
  if (isProd && !ALLOWED_LIVE_SMTP_PORTS.has(params.port)) {
    return {
      ok: false,
      errorCode: 'VALIDATION_ERROR',
      errorDetail: 'DISALLOWED_SMTP_PORT',
      summaryVi: 'Cổng SMTP không nằm trong danh sách cho phép ở production (25, 465, 587, 2525).',
    };
  }
  const allowLocalLoopback = !isProd && isLocalSmtpHost(host);
  if (!allowLocalLoopback) {
    if (
      BLOCKED_SMTP_HOSTNAMES.has(host) ||
      (net.isIP(host) === 0 && !host.includes('.')) ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal')
    ) {
      return {
        ok: false,
        errorCode: 'VALIDATION_ERROR',
        errorDetail: 'SSRF_BLOCKED_SMTP_HOST',
        summaryVi: 'Không được phép kết nối LIVE_SMTP tới máy chủ nội bộ hoặc loopback (SSRF blocked).',
      };
    }
  }
  if (net.isIP(host) !== 0 && isBlockedPrivateOrLoopbackIp(host, allowLocalLoopback)) {
    return {
      ok: false,
      errorCode: 'VALIDATION_ERROR',
      errorDetail: 'SSRF_BLOCKED_SMTP_IP',
      summaryVi: 'Không được phép kết nối LIVE_SMTP tới địa chỉ IP nội bộ/loopback/metadata (SSRF blocked).',
    };
  }
  return { ok: true, normalizedHost: host, allowLocalLoopback };
}

export async function validateLiveSmtpProbeTarget(params: {
  host: string;
  port: number;
  nodeEnv?: string;
  hasCustomTransportFactory?: boolean;
}): Promise<{ ok: true } | { ok: false; errorCode: string; errorDetail: string; summaryVi: string }> {
  const syncCheck = validateLiveSmtpTargetSync(params);
  if (!syncCheck.ok) {
    return syncCheck;
  }
  const { normalizedHost: host, allowLocalLoopback } = syncCheck;
  if (net.isIP(host) !== 0) {
    return { ok: true };
  }
  if (!allowLocalLoopback) {
    const isTestEnv = (params.nodeEnv ?? process.env.NODE_ENV ?? '').trim().toLowerCase() === 'test';
    try {
      const resolved = await dns.lookup(host, { all: true, verbatim: true });
      if (resolved.length === 0) {
        return {
          ok: false,
          errorCode: 'VALIDATION_ERROR',
          errorDetail: 'SMTP_HOST_UNRESOLVED',
          summaryVi: 'Không thể phân giải địa chỉ IP công khai cho máy chủ SMTP.',
        };
      }
      for (const entry of resolved) {
        if (isBlockedPrivateOrLoopbackIp(entry.address, false)) {
          return {
            ok: false,
            errorCode: 'VALIDATION_ERROR',
            errorDetail: 'SSRF_BLOCKED_SMTP_DNS',
            summaryVi: 'Tên miền máy chủ SMTP phân giải về IP nội bộ/loopback/metadata (SSRF blocked).',
          };
        }
      }
    } catch {
      if (!isTestEnv || !params.hasCustomTransportFactory) {
        return {
          ok: false,
          errorCode: 'VALIDATION_ERROR',
          errorDetail: 'SMTP_DNS_LOOKUP_FAILED',
          summaryVi: 'Không thể phân giải DNS cho máy chủ SMTP.',
        };
      }
    }
  }
  return { ok: true };
}

@Injectable()
export class NotificationService {
  private readonly logger = createLogger(`${SERVICE_NAME}:mail`);
  private transporter: nodemailer.Transporter;
  private transportFactory: typeof nodemailer.createTransport = nodemailer.createTransport;
  private readonly initialLocalHost: string;
  private readonly initialLocalPort: number;
  private configuredPublicStorefrontUrl: string | null = null;
  private learnedPublicStorefrontOrigin: string | null = null;

  constructor(
    @Inject(NOTIFY_CONFIG_TOKEN) private readonly config: NotifyReviewConfig,
    @Inject(NotifyDbService) private readonly db: NotifyDbService,
    @Inject(ZaloZnsClient) private readonly zaloZnsClient: ZaloZnsClient,
    @Inject(NotifyDlqService) private readonly notifyDlq: NotifyDlqService,
  ) {
    const { smtpHost, smtpPort, smtpSecure, smtpUser, smtpPass } = this.config.infra;
    this.initialLocalHost = isLocalSmtpHost(smtpHost) ? smtpHost : '127.0.0.1';
    this.initialLocalPort = isLocalSmtpHost(smtpHost) ? smtpPort : 1025;
    this.transporter = buildNotifyNodemailerTransport({
      host: smtpHost,
      port: smtpPort,
      secure: smtpSecure,
      user: smtpUser,
      pass: smtpPass,
    });
  }

  private resolveRuntimeSmtpParams(input: RuntimeNotifySmtpInput): {
    host: string;
    port: number;
    secure: boolean;
    user?: string;
    pass?: string;
    from: string;
  } {
    if (input.emailMode === 'LOCAL_MAILBOX') {
      const candidateHost = input.smtpHost?.trim() || this.initialLocalHost;
      const host = isLocalSmtpHost(candidateHost) ? candidateHost : this.initialLocalHost;
      const port =
        isLocalSmtpHost(candidateHost) &&
        Number.isInteger(input.smtpPort) &&
        input.smtpPort > 0
          ? input.smtpPort
          : this.initialLocalPort;
      const from = formatNotifyRuntimeSmtpFrom({
        fromName: input.smtpFromName,
        fromEmail: input.smtpFromEmail,
        fallbackFrom: this.config.infra.smtpFrom,
      });
      return {
        host,
        port,
        secure: false,
        from,
      };
    }

    const host = input.smtpHost.trim() || 'smtp.gmail.com';
    const port =
      Number.isInteger(input.smtpPort) && input.smtpPort > 0 ? input.smtpPort : 465;
    const secure = Boolean(input.smtpSecure);
    const user = input.smtpUser?.trim() || undefined;
    const pass = normalizeNotifySmtpPasswordForHost(host, input.smtpPass);
    const from = formatNotifyRuntimeSmtpFrom({
      fromName: input.smtpFromName,
      fromEmail: input.smtpFromEmail,
      smtpUser: user,
      fallbackFrom: this.config.infra.smtpFrom,
    });

    return {
      host,
      port,
      secure,
      ...(user ? { user } : {}),
      ...(pass ? { pass } : {}),
      from,
    };
  }

  /**
   * Hot-swaps `NOTIFY_CONFIG_TOKEN.infra` SMTP fields and replaces the active
   * `nodemailer` transporter in 0ms without restarting `notify-review`.
   */
  public async assertSafeRuntimeSmtpTarget(
    input: RuntimeNotifySmtpInput,
    hasCustomTransportFactory = false,
  ): Promise<void> {
    if (input.emailMode !== 'LIVE_SMTP') {
      return;
    }
    const next = this.resolveRuntimeSmtpParams(input);
    const targetCheck = await validateLiveSmtpProbeTarget({
      host: next.host,
      port: next.port,
      nodeEnv: this.config.nodeEnv,
      hasCustomTransportFactory,
    });
    if (!targetCheck.ok) {
      throw new Error(`${targetCheck.errorDetail}: ${targetCheck.summaryVi}`);
    }
  }

  public applyRuntimeSmtpConfig(
    input: RuntimeNotifySmtpInput,
    transportFactory: typeof nodemailer.createTransport = nodemailer.createTransport,
  ): void {
    const next = this.resolveRuntimeSmtpParams(input);
    if (input.emailMode === 'LIVE_SMTP') {
      const syncCheck = validateLiveSmtpTargetSync({
        host: next.host,
        port: next.port,
        nodeEnv: this.config.nodeEnv,
      });
      if (!syncCheck.ok) {
        throw new Error(`${syncCheck.errorDetail}: ${syncCheck.summaryVi}`);
      }
    }
    this.transportFactory = transportFactory;
    const nextTransporter = buildNotifyNodemailerTransport(next, transportFactory);
    const previous = this.transporter;

    this.config.infra.smtpHost = next.host;
    this.config.infra.smtpPort = next.port;
    this.config.infra.smtpSecure = next.secure;
    if (next.user) {
      this.config.infra.smtpUser = next.user;
    } else {
      delete this.config.infra.smtpUser;
    }
    if (next.pass) {
      this.config.infra.smtpPass = next.pass;
    } else {
      delete this.config.infra.smtpPass;
    }
    this.config.infra.smtpFrom = next.from;
    this.config.infra.mailpitConfigured = true;
    if (input.publicStorefrontUrl !== undefined) {
      this.configuredPublicStorefrontUrl = input.publicStorefrontUrl?.trim() || null;
    }

    this.transporter = nextTransporter;

    if (previous && typeof (previous as { close?: unknown }).close === 'function') {
      try {
        previous.close();
      } catch {
        // Ignore cleanup errors on retired connection pool
      }
    }

    this.logger.info(
      {
        emailMode: input.emailMode,
        smtpHost: next.host,
        smtpPort: next.port,
        smtpSecure: next.secure,
        smtpAuthConfigured: Boolean(next.user && next.pass),
        from: next.from,
      },
      'Hot-applied runtime SMTP configuration in notify-review (0ms restart)',
    );
  }

  public getConfiguredPublicStorefrontUrl(): string | null {
    return this.configuredPublicStorefrontUrl;
  }

  public applyLearnedPublicOrigin(rawOrigin: string | null | undefined): {
    applied: boolean;
    learnedPublicOrigin: string | null;
    effectiveStorefrontBaseUrl: string;
  } {
    const derived = deriveStorefrontOriginFromPublicOrigin(rawOrigin);
    if (derived) {
      this.learnedPublicStorefrontOrigin = derived;
    }
    return {
      applied: Boolean(derived),
      learnedPublicOrigin: this.learnedPublicStorefrontOrigin,
      effectiveStorefrontBaseUrl: this.resolveStorefrontBaseUrl(),
    };
  }

  public resolveStorefrontBaseUrl(): string {
    return resolveReachableStorefrontBaseUrl({
      configuredPublicUrl: this.configuredPublicStorefrontUrl,
      learnedPublicOrigin: this.learnedPublicStorefrontOrigin,
      envStorefrontUrl: this.config.infra.storefrontUrl,
    });
  }

  public buildCustomerOrderEmailUrl(
    orderCode: string,
    customerEmail: string,
    extraQuery?: Record<string, string>,
  ): string {
    const token = createSignedEmailOrderViewToken({
      orderCode,
      customerEmail,
      secret: this.config.internalServiceSecret,
    });
    const params = new URLSearchParams({ t: token });
    if (extraQuery) {
      for (const [k, v] of Object.entries(extraQuery)) {
        if (v !== undefined && v !== null && String(v).length > 0) {
          params.set(k, String(v));
        }
      }
    }
    return `${this.resolveStorefrontBaseUrl()}/don-hang/${encodeURIComponent(orderCode.trim())}?${params.toString()}`;
  }

  /**
   * Probes a candidate SMTP configuration using a temporary transporter without
   * mutating `this.config.infra` or `this.transporter`.
   */
  public async probeRuntimeSmtpConfig(params: {
    candidateConfig: RuntimeNotifySmtpInput;
    recipientEmail?: string;
    transportFactory?: typeof nodemailer.createTransport;
  }): Promise<ProbeNotifySmtpResult> {
    const startedAt = Date.now();
    const resolved = this.resolveRuntimeSmtpParams(params.candidateConfig);

    if (params.candidateConfig.emailMode === 'LIVE_SMTP') {
      const targetCheck = await validateLiveSmtpProbeTarget({
        host: resolved.host,
        port: resolved.port,
        nodeEnv: this.config.nodeEnv,
        hasCustomTransportFactory: Boolean(params.transportFactory),
      });
      if (!targetCheck.ok) {
        return {
          ok: false,
          latencyMs: Math.max(0, Date.now() - startedAt),
          smtpHost: resolved.host,
          smtpPort: resolved.port,
          smtpSecure: resolved.secure,
          from: resolved.from,
          summaryVi: targetCheck.summaryVi,
          errorCode: targetCheck.errorCode,
          errorDetail: targetCheck.errorDetail,
        };
      }
      if (!resolved.user || !resolved.pass) {
        return {
          ok: false,
          latencyMs: Math.max(0, Date.now() - startedAt),
          smtpHost: resolved.host,
          smtpPort: resolved.port,
          smtpSecure: resolved.secure,
          from: resolved.from,
          summaryVi:
            'Chưa đủ thông tin đăng nhập máy chủ Email (thiếu địa chỉ Email gửi đi hoặc Mật khẩu ứng dụng).',
          errorCode: 'INTEGRATION_VERIFY_FAILED',
          errorDetail: 'MISSING_SMTP_CREDENTIALS',
        };
      }
    }

    const tempTransporter = buildNotifyNodemailerTransport(
      resolved,
      params.transportFactory ?? nodemailer.createTransport,
    );

    try {
      if (typeof tempTransporter.verify === 'function') {
        await tempTransporter.verify();
      }

      if (params.recipientEmail && params.recipientEmail.trim()) {
        const cleanRecipient = params.recipientEmail.trim();
        await tempTransporter.sendMail({
          from: resolved.from,
          to: cleanRecipient,
          subject: '[TryVibe Fashion Store] Kiểm tra kết nối Email Thông báo thành công',
          text: `Hệ thống thông báo đơn hàng & hóa đơn TryVibe Fashion Store đã kết nối thành công qua máy chủ ${resolved.host}:${resolved.port}.`,
        });
      }

      return {
        ok: true,
        latencyMs: Math.max(0, Date.now() - startedAt),
        smtpHost: resolved.host,
        smtpPort: resolved.port,
        smtpSecure: resolved.secure,
        from: resolved.from,
        summaryVi: params.recipientEmail?.trim()
          ? `Đã kết nối máy chủ ${resolved.host}:${resolved.port} và gửi thư kiểm tra tới ${params.recipientEmail.trim()}.`
          : `Kết nối máy chủ gửi thư ${resolved.host}:${resolved.port} thành công.`,
        errorCode: null,
        errorDetail: null,
      };
    } catch (error: unknown) {
      const rawMsg = error instanceof Error ? error.message : String(error);
      const safeErrorCode = classifySafeSmtpErrorCode(rawMsg);
      const isGoogleBadCreds =
        /535[- ]5\.7\.8|Username and Password not accepted|BadCredentials/i.test(rawMsg) &&
        /gmail|google/i.test(resolved.host);
      this.logger.warn(
        { smtpHost: resolved.host, smtpPort: resolved.port, errorCode: safeErrorCode },
        'Runtime SMTP probe failed (raw TCP banner suppressed from API response)',
      );
      return {
        ok: false,
        latencyMs: Math.max(0, Date.now() - startedAt),
        smtpHost: resolved.host,
        smtpPort: resolved.port,
        smtpSecure: resolved.secure,
        from: resolved.from,
        summaryVi: isGoogleBadCreds
          ? 'Google từ chối đăng nhập (535-5.7.8): Mật khẩu ứng dụng 16 ký tự đã hết hiệu lực hoặc chưa đúng. Hãy tạo mã Mật khẩu ứng dụng mới trong Tài khoản Google (Bảo mật -> Xác minh 2 bước -> Mật khẩu ứng dụng) rồi dán lại.'
          : 'Không thể xác thực kết nối tới máy chủ Email. Vui lòng kiểm tra lại Email và Mật khẩu ứng dụng.',
        errorCode: 'INTEGRATION_VERIFY_FAILED',
        errorDetail: safeErrorCode,
      };
    } finally {
      if (
        tempTransporter &&
        typeof (tempTransporter as { close?: unknown }).close === 'function'
      ) {
        try {
          tempTransporter.close();
        } catch {
          // Ignore close error on temporary probe transporter
        }
      }
    }
  }

  /**
   * Atomically deduplicates `(event_id, 'EMAIL')` and `(event_id, 'ZALO_ZNS')`
   * in `notification_logs` (`UNIQUE(event_id, channel)`) and delivers HTML/text
   * email to Mailpit SMTP (`127.0.0.1:1025`).
   */
  public async sendSmtpAndLog(params: SendSmtpAndLogParams): Promise<NotificationDispatchResult> {
    const emailRowId = randomUUID();
    const insertEmailRes = await this.db.query<{ id: string }>(
      `INSERT INTO notification_logs (
         id, event_id, channel, recipient, template_code, subject,
         payload_jsonb, status, retry_count, sent_at, created_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6,
         $7::jsonb, 'SENT', 0, NOW(), NOW()
       )
       ON CONFLICT (event_id, channel) DO NOTHING
       RETURNING id`,
      [
        emailRowId,
        params.eventId,
        NotificationChannel.EMAIL,
        params.recipient,
        params.templateCode,
        params.subject,
        JSON.stringify(params.payload),
      ],
    );

    let emailStatus: 'SENT' | 'DEDUPLICATED' | 'FAILED' = 'DEDUPLICATED';
    let emailLogId: string | null = null;

    if (insertEmailRes.rows.length > 0) {
      emailLogId = insertEmailRes.rows[0].id;
      try {
        await this.transporter.sendMail({
          from: this.config.infra.smtpFrom,
          to: params.recipient,
          subject: params.subject,
          text: params.text,
          html: params.html,
        });
        emailStatus = 'SENT';
        this.logger.info(
          {
            eventId: params.eventId,
            recipient: params.recipient,
            templateCode: params.templateCode,
            smtpHost: this.config.infra.smtpHost,
            smtpPort: this.config.infra.smtpPort,
            correlationId: params.correlationId,
            traceparent: params.traceparent,
          },
          'Dispatched Atelier transactional email via SMTP',
        );
      } catch (error: unknown) {
        const isDevEnv =
          (this.config.nodeEnv ?? '').trim().toLowerCase() === 'development';
        let deliveredViaDevMailpit = false;

        if (isDevEnv && !isLocalSmtpHost(this.config.infra.smtpHost)) {
          const fallbackHost = this.initialLocalHost || '127.0.0.1';
          const fallbackPort = this.initialLocalPort || 1025;
          const fallbackTransporter = buildNotifyNodemailerTransport(
            {
              host: fallbackHost,
              port: fallbackPort,
              secure: false,
            },
            this.transportFactory,
          );
          try {
            await fallbackTransporter.sendMail({
              from: this.config.infra.smtpFrom,
              to: params.recipient,
              subject: params.subject,
              text: params.text,
              html: params.html,
            });
            deliveredViaDevMailpit = true;
            emailStatus = 'SENT';
            this.logger.warn(
              {
                eventId: params.eventId,
                recipient: params.recipient,
                templateCode: params.templateCode,
                primarySmtpHost: this.config.infra.smtpHost,
                fallbackSmtpHost: fallbackHost,
                fallbackSmtpPort: fallbackPort,
              },
              'External SMTP send failed in development; delivered via local Mailpit fallback (:1025)',
            );
          } catch {
            deliveredViaDevMailpit = false;
          } finally {
            if (typeof (fallbackTransporter as { close?: unknown }).close === 'function') {
              try {
                fallbackTransporter.close();
              } catch {
                // Ignore close errors on temporary fallback transporter
              }
            }
          }
        }

        if (!deliveredViaDevMailpit) {
          emailStatus = 'FAILED';
          await this.db
            .query(
              `UPDATE notification_logs
               SET status = 'FAILED', retry_count = retry_count + 1
               WHERE id = $1`,
              [emailLogId],
            )
            .catch(() => undefined);
          this.logger.warn(
            {
              eventId: params.eventId,
              recipient: params.recipient,
              templateCode: params.templateCode,
              correlationId: params.correlationId,
              err: error instanceof Error ? error.message : String(error),
            },
            'SMTP delivery failed (logged as FAILED in notification_logs)',
          );
        }
      }
    } else {
      this.logger.info(
        {
          eventId: params.eventId,
          channel: NotificationChannel.EMAIL,
          correlationId: params.correlationId,
        },
        'Deduplicated repeat EMAIL notification by (event_id, channel)',
      );
    }

    let znsStatus: ZaloZnsDeliveryStatus | 'DEDUPLICATED' | 'SKIPPED' = 'SKIPPED';
    let znsLogId: string | null = null;
    let znsDeliveryMode: ZaloZnsDeliveryMode | null = null;
    let znsProviderMessageId: string | null = null;
    let znsErrorCode: string | null = null;
    let znsErrorMessage: string | null = null;
    let znsRetryCount = 0;
    let znsDeadLettered = false;

    const znsRecipient = params.znsPhone?.trim();
    if (znsRecipient) {
      const znsOutcome = await this.dispatchZnsAndLog({
        eventId: params.eventId,
        phone: znsRecipient,
        templateCode: params.templateCode,
        subject: params.subject,
        originalPayload: params.payload,
        templateData:
          params.znsTemplateData ?? this.extractFlatTemplateData(params.payload),
        simulateZnsFailure: params.simulateZnsFailure,
        correlationId: params.correlationId,
        traceparent: params.traceparent,
      });

      znsStatus = znsOutcome.status;
      znsLogId = znsOutcome.logId;
      znsDeliveryMode = znsOutcome.deliveryMode;
      znsProviderMessageId = znsOutcome.providerMessageId;
      znsErrorCode = znsOutcome.errorCode;
      znsErrorMessage = znsOutcome.errorMessage;
      znsRetryCount = znsOutcome.retryCount;
      znsDeadLettered = znsOutcome.deadLettered;
    }

    return {
      eventId: params.eventId,
      templateCode: params.templateCode,
      recipient: params.recipient,
      subject: params.subject,
      emailStatus,
      emailLogId,
      znsStatus,
      znsLogId,
      znsDeliveryMode,
      znsProviderMessageId,
      znsErrorCode,
      znsErrorMessage,
      znsRetryCount,
      znsDeadLettered,
      deduplicated: emailStatus === 'DEDUPLICATED',
    };
  }

  private extractFlatTemplateData(
    payload: Record<string, unknown>,
  ): Record<string, string | number | boolean | null> {
    const out: Record<string, string | number | boolean | null> = {};
    for (const [k, v] of Object.entries(payload)) {
      if (
        typeof v === 'string' ||
        typeof v === 'number' ||
        typeof v === 'boolean' ||
        v === null
      ) {
        out[k] = v;
      }
    }
    return out;
  }

  private async dispatchZnsAndLog(params: {
    eventId: string;
    phone: string;
    templateCode: string;
    subject: string;
    originalPayload: Record<string, unknown>;
    templateData: Record<string, string | number | boolean | null | undefined>;
    simulateZnsFailure?: boolean;
    correlationId: string;
    traceparent?: string;
  }): Promise<{
    status: ZaloZnsDeliveryStatus | 'DEDUPLICATED';
    logId: string | null;
    deliveryMode: ZaloZnsDeliveryMode | null;
    providerMessageId: string | null;
    errorCode: string | null;
    errorMessage: string | null;
    retryCount: number;
    deadLettered: boolean;
  }> {
    const znsRowId = randomUUID();
    const insertZnsRes = await this.db.query<{ id: string }>(
      `INSERT INTO notification_logs (
         id, event_id, channel, recipient, template_code, subject,
         payload_jsonb, status, retry_count, delivery_mode, sent_at, created_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6,
         $7::jsonb, 'PENDING', 0, 'LIVE', NOW(), NOW()
       )
       ON CONFLICT (event_id, channel) DO NOTHING
       RETURNING id`,
      [
        znsRowId,
        params.eventId,
        NotificationChannel.ZALO_ZNS,
        params.phone,
        params.templateCode,
        params.subject,
        JSON.stringify(params.originalPayload),
      ],
    );

    if (insertZnsRes.rows.length === 0) {
      this.logger.info(
        {
          eventId: params.eventId,
          channel: NotificationChannel.ZALO_ZNS,
          correlationId: params.correlationId,
        },
        'Deduplicated repeat ZALO_ZNS notification by (event_id, channel)',
      );
      return {
        status: 'DEDUPLICATED',
        logId: null,
        deliveryMode: null,
        providerMessageId: null,
        errorCode: null,
        errorMessage: null,
        retryCount: 0,
        deadLettered: false,
      };
    }

    const logId = insertZnsRes.rows[0].id;
    const znsResult = await this.zaloZnsClient.sendTemplateMessage({
      phone: params.phone,
      templateCode: params.templateCode,
      templateData: params.templateData,
      trackingId: params.eventId,
      simulateZnsFailure: params.simulateZnsFailure,
    });

    const enrichedPayload = {
      ...params.originalPayload,
      znsFormattedPayload: znsResult.formattedPayload,
    };

    await this.db
      .query(
        `UPDATE notification_logs
         SET recipient = $2,
             payload_jsonb = $3::jsonb,
             status = $4,
             retry_count = $5,
             provider_message_id = $6,
             provider_error_code = $7,
             provider_error_message = $8,
             delivery_mode = $9,
             sent_at = NOW()
         WHERE id = $1`,
        [
          logId,
          znsResult.normalizedPhone ?? params.phone,
          JSON.stringify(enrichedPayload),
          znsResult.status,
          znsResult.retryCount,
          znsResult.providerMessageId,
          znsResult.errorCode,
          znsResult.errorMessage,
          znsResult.deliveryMode,
        ],
      )
      .catch((err: unknown) => {
        this.logger.warn(
          { err: err instanceof Error ? err.message : String(err), logId },
          'Failed to update ZALO_ZNS notification_logs row',
        );
      });

    let deadLettered = false;
    if (znsResult.shouldDeadLetter) {
      deadLettered = await this.notifyDlq.publishFailedZnsToDlq({
        eventId: params.eventId,
        notificationLogId: logId,
        channel: 'ZALO_ZNS',
        recipient: znsResult.normalizedPhone ?? params.phone,
        templateCode: params.templateCode,
        templateId: znsResult.templateId,
        subject: params.subject,
        formattedPayload: znsResult.formattedPayload,
        originalPayload: params.originalPayload,
        errorCode: znsResult.errorCode,
        errorMessage: znsResult.errorMessage,
        retryCount: znsResult.retryCount,
        deliveryMode: znsResult.deliveryMode,
        correlationId: params.correlationId,
        traceparent: params.traceparent,
        failedAt: new Date().toISOString(),
      });
    }

    return {
      status: znsResult.status,
      logId,
      deliveryMode: znsResult.deliveryMode,
      providerMessageId: znsResult.providerMessageId,
      errorCode: znsResult.errorCode,
      errorMessage: znsResult.errorMessage,
      retryCount: znsResult.retryCount,
      deadLettered,
    };
  }

  public async sendDirectZns(
    input: DirectZnsNotifyInput,
    correlationId: string,
    traceparent?: string,
  ): Promise<NotificationDispatchResult> {
    const eventId = input.eventId?.trim() || `zns-direct:${randomUUID()}`;
    const subject = input.subject?.trim() || `TryVibe Fashion Store · ZNS ${input.templateCode}`;

    const znsOutcome = await this.dispatchZnsAndLog({
      eventId,
      phone: input.phone,
      templateCode: input.templateCode,
      subject,
      originalPayload: input.templateData,
      templateData: input.templateData,
      simulateZnsFailure: input.simulateZnsFailure,
      correlationId,
      traceparent,
    });

    return {
      eventId,
      templateCode: input.templateCode,
      recipient: input.phone,
      subject,
      emailStatus: 'SKIPPED',
      emailLogId: null,
      znsStatus: znsOutcome.status,
      znsLogId: znsOutcome.logId,
      znsDeliveryMode: znsOutcome.deliveryMode,
      znsProviderMessageId: znsOutcome.providerMessageId,
      znsErrorCode: znsOutcome.errorCode,
      znsErrorMessage: znsOutcome.errorMessage,
      znsRetryCount: znsOutcome.retryCount,
      znsDeadLettered: znsOutcome.deadLettered,
      deduplicated: znsOutcome.status === 'DEDUPLICATED',
    };
  }

  public async sendRmaRejected(
    input: RmaRejectedNotifyInput,
    correlationId: string,
    traceparent?: string,
  ): Promise<NotificationDispatchResult> {
    const eventId = input.eventId?.trim() || `rma-rejected:${input.rmaCode}`;
    const subject = `TryVibe Fashion Store · Cập nhật yêu cầu đổi trả ${input.rmaCode}`;
    const greetingName = input.customerName?.trim() || 'Quý khách';

    const rmaOrderUrl = this.buildCustomerOrderEmailUrl(input.orderCode, input.customerEmail, {
      section: 'rma',
    });
    const bodyHtml = [
      '<div style="background:#F4EBDA;border:1px solid #DFCFAF;border-radius:8px;padding:16px 18px;margin-bottom:18px;">',
      `<p style="margin:0;font-size:13px;color:#5A493B;">Mã RMA: <strong style="color:#1C1410;">${escapeHtml(input.rmaCode)}</strong></p>`,
      `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Đơn hàng gốc: <strong style="color:#1C1410;">${escapeHtml(input.orderCode)}</strong></p>`,
      `<p style="margin:8px 0 0;font-size:13px;color:#8B2E2E;">Lý do từ chối: <strong>${escapeHtml(input.reason)}</strong></p>`,
      '</div>',
      '<p style="margin:0 0 16px;font-size:13px;color:#5A493B;line-height:1.6;">Nếu bạn cần hỗ trợ thêm hoặc muốn khiếu nại thẩm định, vui lòng phản hồi trực tiếp email này hoặc liên hệ bộ phận Chăm sóc Khách hàng TryVibe Fashion Store.</p>',
      `<div style="margin:0 0 8px;"><a href="${escapeHtml(rmaOrderUrl)}" style="display:inline-block;background:#1C1410;color:#FBF7EF;text-decoration:none;padding:11px 20px;border-radius:6px;font-size:13px;font-weight:600;border:1px solid #B08A4A;">Xem Trạng thái Đổi trả &amp; Đơn hàng</a></div>`,
    ].join('');

    const html = renderAtelierEmailShell({
      eyebrow: 'TryVibe Fashion Store · Cập nhật đổi trả & bảo hành',
      title: `Thông báo yêu cầu RMA ${input.rmaCode}`,
      lead: `Xin chào ${greetingName}, chúng tôi đã hoàn tất xem xét yêu cầu đổi trả của bạn.`,
      bodyHtml,
      footerNote:
        'TryVibe Fashion Store luôn đồng hành hỗ trợ kiểm định minh bạch cho mọi thiết kế.',
    });

    const text = [
      `Xin chào ${greetingName},`,
      `Yêu cầu đổi trả ${input.rmaCode} (đơn hàng ${input.orderCode}) chưa đủ điều kiện phê duyệt.`,
      `Lý do: ${input.reason}`,
      `Xem chi tiết tại: ${rmaOrderUrl}`,
      'Trân trọng, TryVibe Fashion Store.',
    ].join('\n');

    return this.sendSmtpAndLog({
      eventId,
      recipient: input.customerEmail,
      subject,
      html,
      text,
      templateCode: 'RMA_REJECTED_VI',
      payload: {
        rmaId: input.rmaId,
        rmaCode: input.rmaCode,
        orderCode: input.orderCode,
        reason: input.reason,
        rejectedBy: input.rejectedBy ?? null,
      },
      znsPhone: input.customerPhone?.trim() || undefined,
      znsTemplateData: {
        rma_code: input.rmaCode,
        order_code: input.orderCode,
        customer_name: greetingName,
        reason: input.reason,
      },
      simulateZnsFailure: input.simulateZnsFailure,
      correlationId,
      traceparent,
    });
  }

  public async sendOrderConfirmed(
    input: OrderConfirmedNotifyInput,
    correlationId: string,
    traceparent?: string,
  ): Promise<NotificationDispatchResult> {
    const eventId = input.eventId?.trim() || `order-confirmed:${input.orderCode}`;
    const subject = `TryVibe Fashion Store · Xác nhận đơn hàng ${input.orderCode}`;
    const greetingName = input.customerName?.trim() || 'Quý khách';
    const items = input.items ?? [];

    const itemsRowsHtml = items
      .map((item) => {
        const title = item.productName || item.skuCode || 'Thiết kế TryVibe Fashion Store';
        const variantBits = [item.colorName, item.sizeCode ? `Size ${item.sizeCode}` : null]
          .filter(Boolean)
          .join(' · ');
        const qty = item.qty ?? 1;
        const price =
          typeof item.unitPriceVnd === 'number' ? formatVnd(item.unitPriceVnd * qty) : '';
        return [
          '<tr>',
          `<td style="padding:10px 0;border-bottom:1px solid #EADFD0;font-size:13px;color:#1C1410;"><strong>${escapeHtml(title)}</strong>${variantBits ? `<br><span style="color:#6F5D4E;font-size:12px;">${escapeHtml(variantBits)}</span>` : ''}</td>`,
          `<td style="padding:10px 8px;border-bottom:1px solid #EADFD0;text-align:center;font-size:13px;color:#3A2D25;">×${qty}</td>`,
          `<td style="padding:10px 0;border-bottom:1px solid #EADFD0;text-align:right;font-size:13px;font-weight:600;color:#1C1410;">${escapeHtml(price)}</td>`,
          '</tr>',
        ].join('');
      })
      .join('');

    const trackingHtml = input.trackingCode
      ? `<p style="margin:12px 0 0;font-size:13px;color:#3A2D25;">Mã vận đơn dự kiến: <strong style="color:#8D6E3B;">${escapeHtml(input.trackingCode)}</strong></p>`
      : '';

    const orderDetailUrl = this.buildCustomerOrderEmailUrl(input.orderCode, input.customerEmail);
    const bodyHtml = [
      `<div style="background:#F4EBDA;border:1px solid #DFCFAF;border-radius:8px;padding:16px 18px;margin-bottom:18px;">`,
      `<p style="margin:0;font-size:13px;color:#5A493B;">Mã đơn hàng: <strong style="color:#1C1410;">${escapeHtml(input.orderCode)}</strong></p>`,
      `<p style="margin:8px 0 0;font-size:15px;color:#1C1410;">Tổng thanh toán: <strong style="color:#8D6E3B;">${escapeHtml(formatVnd(input.grandTotalVnd))}</strong></p>`,
      trackingHtml,
      '</div>',
      items.length > 0
        ? `<table style="width:100%;border-collapse:collapse;margin-bottom:16px;">${itemsRowsHtml}</table>`
        : '',
      '<p style="margin:0 0 16px;font-size:13px;color:#5A493B;line-height:1.6;">Đội ngũ TryVibe đang kiểm chuẩn chất lượng sản phẩm và sẽ gửi ảnh chụp hộp trang phục trước khi niêm phong bàn giao đơn vị vận chuyển.</p>',
      `<div style="margin:0 0 8px;"><a href="${escapeHtml(orderDetailUrl)}" style="display:inline-block;background:#1C1410;color:#FBF7EF;text-decoration:none;padding:11px 20px;border-radius:6px;font-size:13px;font-weight:600;border:1px solid #B08A4A;">Xem Chi tiết Đơn hàng</a></div>`,
    ].join('');

    const html = renderAtelierEmailShell({
      eyebrow: 'TryVibe Fashion Store · Xác nhận đơn hàng',
      title: `Xác nhận đơn hàng ${input.orderCode}`,
      lead: `Xin chào ${greetingName}, TryVibe Fashion Store đã tiếp nhận và xác nhận thanh toán cho đơn hàng của bạn.`,
      bodyHtml,
      footerNote:
        'Quyền lợi đổi size miễn phí 7 ngày (14 ngày cho hạng GOLD/DIAMOND) · Quà tặng +5 lượt Ướm thử AI đã được cộng vào tài khoản của bạn.',
    });

    const textLines = [
      `Xin chào ${greetingName},`,
      `TryVibe Fashion Store xác nhận đơn hàng ${input.orderCode}.`,
      `Tổng thanh toán: ${formatVnd(input.grandTotalVnd)}`,
      ...(input.trackingCode ? [`Mã vận đơn: ${input.trackingCode}`] : []),
      ...items.map(
        (item) =>
          `- ${item.productName || item.skuCode || 'Sản phẩm'} (${item.sizeCode || '-'}) x${item.qty ?? 1}`,
      ),
      `Xem chi tiết đơn hàng: ${orderDetailUrl}`,
      'Trân trọng, TryVibe Fashion Store.',
    ];

    return this.sendSmtpAndLog({
      eventId,
      recipient: input.customerEmail,
      subject,
      html,
      text: textLines.join('\n'),
      templateCode: 'ORDER_CONFIRMED_VI',
      payload: {
        orderCode: input.orderCode,
        grandTotalVnd: input.grandTotalVnd ?? 0,
        trackingCode: input.trackingCode ?? null,
        itemCount: items.length,
      },
      znsPhone: input.customerPhone?.trim() || undefined,
      znsTemplateData: {
        order_code: input.orderCode,
        customer_name: greetingName,
        total_amount: formatVnd(input.grandTotalVnd),
        tracking_code: input.trackingCode ?? '',
      },
      simulateZnsFailure: input.simulateZnsFailure,
      correlationId,
      traceparent,
    });
  }

  public async sendOrderPacked(
    input: OrderPackedNotifyInput,
    correlationId: string,
    traceparent?: string,
  ): Promise<NotificationDispatchResult> {
    const eventId = input.eventId?.trim() || `order-packed:${input.orderCode}`;
    const subject = `TryVibe Fashion Store · Ảnh chụp hộp trang phục đơn ${input.orderCode} trước khi giao`;
    const greetingName = input.customerName?.trim() || 'Quý khách';
    const safePackPhotoUrl = sanitizePackPhotoUrl(input.packPhotoUrl);

    const photoBlockHtml = safePackPhotoUrl
      ? [
          '<div style="text-align:center;margin:0 0 18px;">',
          `<img src="${escapeHtml(safePackPhotoUrl)}" alt="Ảnh chụp hộp trang phục đơn ${escapeHtml(input.orderCode)}" style="max-width:100%;border-radius:10px;border:1px solid #D9C8A9;" />`,
          `<p style="margin:10px 0 0;font-size:12px;color:#6F5D4E;">Liên kết ảnh gốc: <a href="${escapeHtml(safePackPhotoUrl)}" style="color:#8D6E3B;">${escapeHtml(safePackPhotoUrl)}</a></p>`,
          '</div>',
        ].join('')
      : '';

    const packedOrderUrl = this.buildCustomerOrderEmailUrl(input.orderCode, input.customerEmail);
    const bodyHtml = [
      '<div style="background:#F4EBDA;border:1px solid #DFCFAF;border-radius:8px;padding:16px 18px;margin-bottom:18px;">',
      `<p style="margin:0;font-size:13px;color:#5A493B;">Đơn hàng: <strong style="color:#1C1410;">${escapeHtml(input.orderCode)}</strong></p>`,
      input.trackingCode
        ? `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Mã vận đơn: <strong style="color:#8D6E3B;">${escapeHtml(input.trackingCode)}</strong></p>`
        : '',
      '</div>',
      photoBlockHtml,
      '<p style="margin:0 0 16px;font-size:13px;color:#5A493B;line-height:1.6;">Trang phục nam của bạn đã hoàn tất bước là hơi, kiểm chuẩn thông số F1–F5 và đóng gói niêm phong chuẩn TryVibe trước khi bàn giao giao nhận.</p>',
      `<div style="margin:0 0 8px;"><a href="${escapeHtml(packedOrderUrl)}" style="display:inline-block;background:#1C1410;color:#FBF7EF;text-decoration:none;padding:11px 20px;border-radius:6px;font-size:13px;font-weight:600;border:1px solid #B08A4A;">Xem Ảnh Đóng gói &amp; Hành trình Đơn hàng</a></div>`,
    ].join('');

    const html = renderAtelierEmailShell({
      eyebrow: 'TryVibe Fashion Store · Ảnh đóng gói thực tế',
      title: `Hộp trang phục đơn ${input.orderCode} đã sẵn sàng`,
      lead: `Xin chào ${greetingName}, TryVibe gửi bạn ảnh chụp thực tế hộp trang phục trước khi niêm phong giao đi.`,
      bodyHtml,
      footerNote:
        'Bạn có thể theo dõi hành trình đơn hàng trực tiếp tại trang Chi tiết Đơn hàng trên Storefront.',
    });

    const text = [
      `Xin chào ${greetingName},`,
      `Đơn hàng ${input.orderCode} đã được đóng gói hoàn thiện tại kho TryVibe.`,
      ...(input.trackingCode ? [`Mã vận đơn: ${input.trackingCode}`] : []),
      ...(safePackPhotoUrl ? [`Ảnh chụp hộp trang phục trước khi giao: ${safePackPhotoUrl}`] : []),
      `Xem đơn hàng & hành trình vận chuyển: ${packedOrderUrl}`,
      'Trân trọng, TryVibe Fashion Store.',
    ].join('\n');

    return this.sendSmtpAndLog({
      eventId,
      recipient: input.customerEmail,
      subject,
      html,
      text,
      templateCode: 'ORDER_PACKED_PHOTO_VI',
      payload: {
        orderCode: input.orderCode,
        packPhotoUrl: safePackPhotoUrl,
        trackingCode: input.trackingCode ?? null,
      },
      znsPhone: input.customerPhone?.trim() || undefined,
      znsTemplateData: {
        order_code: input.orderCode,
        customer_name: greetingName,
        tracking_code: input.trackingCode ?? '',
        pack_photo_url: safePackPhotoUrl ?? '',
      },
      simulateZnsFailure: input.simulateZnsFailure,
      correlationId,
      traceparent,
    });
  }

  public async sendPoSubmitted(
    input: PoSubmittedNotifyInput,
    correlationId: string,
    traceparent?: string,
  ): Promise<NotificationDispatchResult> {
    const eventId = input.eventId?.trim() || `po-submitted:${input.poNumber}`;
    const subject = `TryVibe Fashion Store B2B · Đơn đặt hàng nhập mới ${input.poNumber}`;
    const supplierLabel = input.supplierName?.trim() || 'Quý đối tác cung ứng';
    const items = input.items ?? [];

    const itemsRowsHtml = items
      .map((item) => {
        const skuLabel = item.skuCode || item.skuId || 'SKU';
        const qty = item.orderedQty ?? 0;
        const unitCost =
          typeof item.unitCostVnd === 'number' ? formatVnd(item.unitCostVnd) : '-';
        const lineTotal =
          typeof item.unitCostVnd === 'number' ? formatVnd(item.unitCostVnd * qty) : '-';
        return [
          '<tr>',
          `<td style="padding:9px 0;border-bottom:1px solid #EADFD0;font-size:13px;color:#1C1410;"><strong>${escapeHtml(skuLabel)}</strong></td>`,
          `<td style="padding:9px 8px;border-bottom:1px solid #EADFD0;text-align:center;font-size:13px;">${qty}</td>`,
          `<td style="padding:9px 8px;border-bottom:1px solid #EADFD0;text-align:right;font-size:13px;">${escapeHtml(unitCost)}</td>`,
          `<td style="padding:9px 0;border-bottom:1px solid #EADFD0;text-align:right;font-size:13px;font-weight:600;">${escapeHtml(lineTotal)}</td>`,
          '</tr>',
        ].join('');
      })
      .join('');

    const bodyHtml = [
      '<div style="background:#F4EBDA;border:1px solid #DFCFAF;border-radius:8px;padding:16px 18px;margin-bottom:18px;">',
      `<p style="margin:0;font-size:13px;color:#5A493B;">Số PO: <strong style="color:#1C1410;">${escapeHtml(input.poNumber)}</strong></p>`,
      input.expectedDeliveryDate
        ? `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Ngày giao dự kiến: <strong style="color:#1C1410;">${escapeHtml(input.expectedDeliveryDate)}</strong></p>`
        : '',
      `<p style="margin:6px 0 0;font-size:15px;color:#1C1410;">Tổng giá trị dự kiến: <strong style="color:#8D6E3B;">${escapeHtml(formatVnd(input.totalAmountVnd))}</strong></p>`,
      '</div>',
      items.length > 0
        ? `<table style="width:100%;border-collapse:collapse;margin-bottom:16px;"><thead><tr><th style="text-align:left;padding-bottom:8px;border-bottom:2px solid #D9C8A9;font-size:12px;color:#6F5D4E;">SKU</th><th style="text-align:center;padding-bottom:8px;border-bottom:2px solid #D9C8A9;font-size:12px;color:#6F5D4E;">SL</th><th style="text-align:right;padding-bottom:8px;border-bottom:2px solid #D9C8A9;font-size:12px;color:#6F5D4E;">Đơn giá</th><th style="text-align:right;padding-bottom:8px;border-bottom:2px solid #D9C8A9;font-size:12px;color:#6F5D4E;">Thành tiền</th></tr></thead><tbody>${itemsRowsHtml}</tbody></table>`
        : '',
      '<p style="margin:0;font-size:13px;color:#5A493B;line-height:1.6;">Vui lòng đăng nhập <strong>Cổng Đối tác B2B (Partner Portal)</strong> để xác nhận khả năng đáp ứng và chốt ngày bàn giao lô hàng về kho Hà Nội.</p>',
    ].join('');

    const html = renderAtelierEmailShell({
      eyebrow: 'TryVibe Fashion Store · Đơn đặt hàng thu mua B2B',
      title: `Đơn đặt hàng nhập mới ${input.poNumber}`,
      lead: `Kính gửi ${supplierLabel}, TryVibe Fashion Store đã phê duyệt và phát hành đơn đặt hàng nhập chính thức.`,
      bodyHtml,
      footerNote:
        'Email tự động từ hệ thống Thu mua B2B TryVibe Fashion Store. Công nợ đối soát sẽ được tạo tự động dựa trên số lượng nghiệm thu đạt chuẩn (GRN).',
    });

    const text = [
      `Kính gửi ${supplierLabel},`,
      `TryVibe Fashion Store phát hành đơn đặt hàng nhập mới: ${input.poNumber}`,
      ...(input.expectedDeliveryDate ? [`Ngày giao dự kiến: ${input.expectedDeliveryDate}`] : []),
      `Tổng giá trị: ${formatVnd(input.totalAmountVnd)}`,
      ...items.map(
        (item) =>
          `- ${item.skuCode || item.skuId || 'SKU'}: SL ${item.orderedQty ?? 0} x ${formatVnd(item.unitCostVnd)}`,
      ),
      'Vui lòng xác nhận trên Cổng Đối tác B2B.',
    ].join('\n');

    return this.sendSmtpAndLog({
      eventId,
      recipient: input.supplierEmail,
      subject,
      html,
      text,
      templateCode: 'B2B_PO_SUBMITTED_VI',
      payload: {
        poNumber: input.poNumber,
        supplierName: supplierLabel,
        expectedDeliveryDate: input.expectedDeliveryDate ?? null,
        totalAmountVnd: input.totalAmountVnd ?? 0,
        itemCount: items.length,
      },
      znsPhone: input.supplierPhone?.trim() || undefined,
      znsTemplateData: {
        po_number: input.poNumber,
        supplier_name: supplierLabel,
        expected_delivery_date: input.expectedDeliveryDate ?? '',
        total_amount: formatVnd(input.totalAmountVnd),
      },
      simulateZnsFailure: input.simulateZnsFailure,
      correlationId,
      traceparent,
    });
  }

  public async sendOrderRefunded(
    input: OrderRefundNotifyInput,
    correlationId: string,
    traceparent?: string,
  ): Promise<NotificationDispatchResult> {
    const source = input.sourceEvent ?? 'rma.refund_approved';
    const eventId =
      input.eventId?.trim() ||
      (input.rmaId
        ? `rma-refund:${input.rmaId}`
        : `order-refund:${input.orderCode}:${input.refundAmountVnd}`);
    const isPaidCancel = source === 'order.cancelled_paid';
    const greetingName = input.customerName?.trim() || 'Quý khách';
    const amountLabel = formatVnd(input.refundAmountVnd);
    const subject = isPaidCancel
      ? `TryVibe Fashion Store · Đã khởi tạo hoàn tiền hủy đơn ${input.orderCode} (${amountLabel})`
      : `TryVibe Fashion Store · Xác nhận hoàn tiền RMA đơn ${input.orderCode} (${amountLabel})`;

    const refundOrderUrl = this.buildCustomerOrderEmailUrl(input.orderCode, input.customerEmail, {
      section: 'rma',
    });
    const bodyHtml = [
      '<div style="background:#F4EBDA;border:1px solid #DFCFAF;border-radius:8px;padding:16px 18px;margin-bottom:18px;">',
      `<p style="margin:0;font-size:13px;color:#5A493B;">Mã đơn hàng: <strong style="color:#1C1410;">${escapeHtml(input.orderCode)}</strong></p>`,
      input.rmaId
        ? `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Mã yêu cầu RMA: <strong style="color:#1C1410;">${escapeHtml(input.rmaId)}</strong></p>`
        : '',
      `<p style="margin:6px 0 0;font-size:15px;color:#1C1410;">Số tiền hoàn trả: <strong style="color:#8D6E3B;">${escapeHtml(amountLabel)}</strong></p>`,
      input.reason
        ? `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Lý do: ${escapeHtml(input.reason)}</p>`
        : '',
      '</div>',
      '<p style="margin:0 0 16px;font-size:13px;color:#5A493B;line-height:1.6;">Yêu cầu hoàn tiền tự động đã được ghi nhận trên hệ thống thanh toán TryVibe. Tiền sẽ về lại tài khoản/phương thức thanh toán gốc trong 1–3 ngày làm việc.</p>',
      `<div style="margin:0 0 8px;"><a href="${escapeHtml(refundOrderUrl)}" style="display:inline-block;background:#1C1410;color:#FBF7EF;text-decoration:none;padding:11px 20px;border-radius:6px;font-size:13px;font-weight:600;border:1px solid #B08A4A;">Xem Trạng thái Đổi trả &amp; Đơn hàng</a></div>`,
    ].join('');

    const html = renderAtelierEmailShell({
      eyebrow: isPaidCancel
        ? 'TryVibe Fashion Store · Hoàn tiền hủy đơn hàng'
        : 'TryVibe Fashion Store · Xác nhận hoàn tiền đổi trả',
      title: isPaidCancel
        ? `Hoàn tiền hủy đơn ${input.orderCode}`
        : `Phê duyệt hoàn tiền đơn ${input.orderCode}`,
      lead: `Xin chào ${greetingName}, TryVibe Fashion Store xác nhận khoản hoàn tiền ${amountLabel} cho đơn hàng ${input.orderCode}.`,
      bodyHtml,
      footerNote:
        'Nếu bạn cần hỗ trợ đối soát giao dịch hoàn tiền, vui lòng liên hệ bộ phận Chăm sóc Khách hàng TryVibe.',
    });

    const text = [
      `Xin chào ${greetingName},`,
      `TryVibe Fashion Store đã tạo lệnh hoàn tiền ${amountLabel} cho đơn hàng ${input.orderCode}.`,
      ...(input.rmaId ? [`Mã RMA: ${input.rmaId}`] : []),
      ...(input.reason ? [`Lý do: ${input.reason}`] : []),
      `Xem trạng thái đổi trả & đơn hàng: ${refundOrderUrl}`,
      'Trân trọng, TryVibe Fashion Store.',
    ].join('\n');

    return this.sendSmtpAndLog({
      eventId,
      recipient: input.customerEmail,
      subject,
      html,
      text,
      templateCode: isPaidCancel ? 'ORDER_CANCELLED_REFUND_VI' : 'RMA_REFUND_APPROVED_VI',
      payload: {
        orderId: input.orderId ?? null,
        orderCode: input.orderCode,
        rmaId: input.rmaId ?? null,
        refundAmountVnd: input.refundAmountVnd,
        reason: input.reason ?? null,
        sourceEvent: source,
      },
      znsPhone: input.customerPhone?.trim() || undefined,
      znsTemplateData: {
        order_code: input.orderCode,
        customer_name: greetingName,
        refund_amount: amountLabel,
      },
      simulateZnsFailure: input.simulateZnsFailure,
      correlationId,
      traceparent,
    });
  }

  public async sendReceiptIssued(
    input: ReceiptIssuedNotifyInput,
    correlationId: string,
    traceparent?: string,
  ): Promise<NotificationDispatchResult> {
    const eventId = input.eventId?.trim() || `receipt.issued:${input.receiptNumber}`;
    const greetingName = input.customerName?.trim() || 'Quý khách';
    const receiptTypeLabel = describeReceiptTypeVi(input.receiptType);
    const amountLabel = formatVnd(input.amountVnd);
    const paidAtLabel = formatViTimestamp(input.paidAt);
    const storefrontBase = this.resolveStorefrontBaseUrl();
    const bffBase = this.config.infra.bffUrl ?? 'http://localhost:4000';
    const verifyUrl =
      input.verifyUrl?.trim() ||
      (input.publicVerifyToken
        ? `${storefrontBase}/bien-lai/${encodeURIComponent(input.publicVerifyToken)}`
        : `${storefrontBase}/bien-lai`);
    const pdfUrl =
      input.pdfUrl?.trim() ||
      (input.publicVerifyToken
        ? `${bffBase}/bff/v1/storefront/receipts/verify/${encodeURIComponent(input.publicVerifyToken)}/pdf`
        : `${bffBase}/bff/v1/customers/me/orders/${encodeURIComponent(input.orderCode)}/receipt-pdf`);

    const subject = `TryVibe Fashion Store · ${receiptTypeLabel} ${input.receiptNumber} — Đơn ${input.orderCode}`;

    const bodyHtml = [
      '<div style="background:#F4EBDA;border:1px solid #DFCFAF;border-radius:8px;padding:18px 20px;margin-bottom:20px;">',
      `<p style="margin:0;font-size:13px;color:#5A493B;">Số biên lai: <strong style="color:#1C1410;font-size:15px;">${escapeHtml(input.receiptNumber)}</strong></p>`,
      `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Loại chứng từ: <strong style="color:#1C1410;">${escapeHtml(receiptTypeLabel)}</strong></p>`,
      input.parentReceiptNumber
        ? `<p style="margin:6px 0 0;font-size:13px;color:#8B2E2E;">Tham chiếu biên lai gốc: <strong>${escapeHtml(input.parentReceiptNumber)}</strong></p>`
        : '',
      `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Mã đơn hàng: <strong style="color:#1C1410;">${escapeHtml(input.orderCode)}</strong></p>`,
      input.verificationShortCode
        ? `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Mã xác thực HMAC: <strong style="color:#8D6E3B;font-family:monospace;">${escapeHtml(input.verificationShortCode)}</strong></p>`
        : '',
      input.paymentMethod
        ? `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Phương thức thanh toán: <strong style="color:#1C1410;">${escapeHtml(input.paymentMethod)}</strong></p>`
        : '',
      `<p style="margin:8px 0 0;font-size:16px;color:#1C1410;">Số tiền: <strong style="color:#8D6E3B;">${escapeHtml(amountLabel)}</strong></p>`,
      input.amountInWordsVi
        ? `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Số tiền bằng chữ: <strong style="color:#1C1410;">${escapeHtml(input.amountInWordsVi)}</strong></p>`
        : '',
      `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Thời điểm ghi nhận: <strong style="color:#1C1410;">${escapeHtml(paidAtLabel)}</strong></p>`,
      '</div>',
      '<div style="margin:0 0 18px;">',
      `<a href="${escapeHtml(verifyUrl)}" style="display:inline-block;background:#1C1410;color:#FBF7EF;text-decoration:none;padding:11px 20px;border-radius:6px;font-size:13px;font-weight:600;margin-right:10px;border:1px solid #B08A4A;">Xác thực Biên lai (QR HMAC)</a>`,
      `<a href="${escapeHtml(pdfUrl)}" style="display:inline-block;background:#F4EBDA;color:#1C1410;text-decoration:none;padding:11px 18px;border-radius:6px;font-size:13px;font-weight:600;border:1px solid #B08A4A;">Tải Biên lai PDF</a>`,
      '</div>',
      `<p style="margin:0;font-size:12px;color:#6F5D4E;line-height:1.6;">Liên kết xác thực chữ ký số QR: <a href="${escapeHtml(verifyUrl)}" style="color:#8D6E3B;">${escapeHtml(verifyUrl)}</a><br/>Tải bản PDF: <a href="${escapeHtml(pdfUrl)}" style="color:#8D6E3B;">${escapeHtml(pdfUrl)}</a></p>`,
    ].join('');

    const html = renderAtelierEmailShell({
      eyebrow: 'TryVibe Fashion Store · Biên lai điện tử chính thức',
      title: `${receiptTypeLabel} ${input.receiptNumber}`,
      lead: `Xin chào ${greetingName}, TryVibe Fashion Store trân trọng gửi đến bạn biên lai điện tử có mã QR xác thực chữ ký số HMAC-SHA256 cho đơn hàng ${input.orderCode}.`,
      bodyHtml,
      footerNote:
        'Biên lai mua hàng là chứng từ xác nhận thanh toán tức thì. Nếu bạn cần xuất Hóa đơn GTGT điện tử (NĐ 123/TT 78), vui lòng yêu cầu trong vòng 24h tại trang Chi tiết Đơn hàng.',
    });

    const text = [
      `Xin chào ${greetingName},`,
      `TryVibe Fashion Store phát hành ${receiptTypeLabel} số ${input.receiptNumber} cho đơn hàng ${input.orderCode}.`,
      ...(input.parentReceiptNumber ? [`Tham chiếu biên lai gốc: ${input.parentReceiptNumber}`] : []),
      ...(input.verificationShortCode ? [`Mã tra cứu HMAC: ${input.verificationShortCode}`] : []),
      `Số tiền: ${amountLabel}`,
      ...(input.amountInWordsVi ? [`Số tiền bằng chữ: ${input.amountInWordsVi}`] : []),
      `Thời điểm thanh toán: ${paidAtLabel}`,
      `Xác thực QR trực tuyến: ${verifyUrl}`,
      `Tải biên lai PDF: ${pdfUrl}`,
      'Trân trọng, TryVibe Fashion Store.',
    ].join('\n');

    return this.sendSmtpAndLog({
      eventId,
      recipient: input.customerEmail,
      subject,
      html,
      text,
      templateCode: 'RECEIPT_ISSUED_VI',
      payload: {
        receiptId: input.receiptId ?? null,
        receiptNumber: input.receiptNumber,
        receiptType: input.receiptType ?? 'PAYMENT',
        parentReceiptNumber: input.parentReceiptNumber ?? null,
        verificationShortCode: input.verificationShortCode ?? null,
        orderCode: input.orderCode,
        amountVnd: input.amountVnd,
        amountInWordsVi: input.amountInWordsVi ?? null,
        paidAt: input.paidAt ?? null,
        verifyUrl,
        pdfUrl,
      },
      znsPhone: input.customerPhone?.trim() || undefined,
      znsTemplateData: {
        receipt_number: input.receiptNumber,
        order_code: input.orderCode,
        customer_name: greetingName,
        amount: amountLabel,
        verify_url: verifyUrl,
      },
      simulateZnsFailure: input.simulateZnsFailure,
      correlationId,
      traceparent,
    });
  }

  public async sendEInvoiceIssued(
    input: EInvoiceIssuedNotifyInput,
    correlationId: string,
    traceparent?: string,
  ): Promise<NotificationDispatchResult> {
    const eventId =
      input.eventId?.trim() ||
      `einvoice.issued:${input.symbol}-${input.invoiceNumber}`;
    const buyerDisplay =
      input.buyerCompanyName?.trim() || input.buyerFullName?.trim() || 'Quý khách';
    const formPrefix = input.formCode?.trim() ? `${input.formCode.trim()}` : '';
    const fullSymbol = formPrefix && !input.symbol.startsWith(formPrefix)
      ? `${formPrefix}${input.symbol}`
      : input.symbol;
    const totalLabel = formatVnd(input.grandTotalVnd);
    const issuedAtLabel = formatViTimestamp(input.issuedAt);
    const bffBase = this.config.infra.bffUrl ?? 'http://localhost:4000';
    const querySuffix = input.einvoiceId
      ? `?einvoiceId=${encodeURIComponent(input.einvoiceId)}`
      : '';
    const pdfUrl =
      input.pdfUrl?.trim() ||
      `${bffBase}/bff/v1/customers/me/orders/${encodeURIComponent(input.orderCode)}/einvoice/pdf${querySuffix}`;
    const xmlUrl =
      input.xmlUrl?.trim() ||
      `${bffBase}/bff/v1/customers/me/orders/${encodeURIComponent(input.orderCode)}/einvoice/xml${querySuffix}`;

    const subject = `TryVibe Fashion Store · Hóa đơn điện tử GTGT ${fullSymbol}-${input.invoiceNumber} (Đơn ${input.orderCode})`;

    const bodyHtml = [
      '<div style="background:#F4EBDA;border:1px solid #DFCFAF;border-radius:8px;padding:18px 20px;margin-bottom:20px;">',
      `<p style="margin:0;font-size:13px;color:#5A493B;">Ký hiệu hóa đơn: <strong style="color:#1C1410;">${escapeHtml(fullSymbol)}</strong> · Số hóa đơn: <strong style="color:#1C1410;font-size:15px;">${escapeHtml(input.invoiceNumber)}</strong></p>`,
      `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Mã của Cơ quan Thuế (CQT): <strong style="color:#8D6E3B;font-family:monospace;">${escapeHtml(input.cqtCode)}</strong></p>`,
      `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Mã tra cứu hóa đơn: <strong style="color:#1C1410;font-family:monospace;">${escapeHtml(input.lookupCode)}</strong></p>`,
      `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Đơn vị / Người mua hàng: <strong style="color:#1C1410;">${escapeHtml(buyerDisplay)}</strong></p>`,
      input.buyerTaxCode
        ? `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Mã số thuế (MST): <strong style="color:#1C1410;">${escapeHtml(input.buyerTaxCode)}</strong></p>`
        : '',
      `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Mã đơn hàng: <strong style="color:#1C1410;">${escapeHtml(input.orderCode)}</strong> · Ngày lập: <strong>${escapeHtml(issuedAtLabel)}</strong></p>`,
      typeof input.subtotalBeforeVatVnd === 'number'
        ? `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Tiền hàng trước thuế: <strong>${escapeHtml(formatVnd(input.subtotalBeforeVatVnd))}</strong>${typeof input.vatAmountVnd === 'number' ? ` · Thuế GTGT: <strong>${escapeHtml(formatVnd(input.vatAmountVnd))}</strong>` : ''}</p>`
        : '',
      `<p style="margin:8px 0 0;font-size:16px;color:#1C1410;">Tổng tiền thanh toán: <strong style="color:#8D6E3B;">${escapeHtml(totalLabel)}</strong></p>`,
      '</div>',
      '<div style="margin:0 0 18px;">',
      `<a href="${escapeHtml(pdfUrl)}" style="display:inline-block;background:#1C1410;color:#FBF7EF;text-decoration:none;padding:11px 20px;border-radius:6px;font-size:13px;font-weight:600;margin-right:10px;border:1px solid #B08A4A;">Tải Bản thể hiện PDF</a>`,
      `<a href="${escapeHtml(xmlUrl)}" style="display:inline-block;background:#F4EBDA;color:#1C1410;text-decoration:none;padding:11px 18px;border-radius:6px;font-size:13px;font-weight:600;border:1px solid #B08A4A;">Tải Tệp gốc XML (TT 78)</a>`,
      '</div>',
      `<p style="margin:0;font-size:12px;color:#6F5D4E;line-height:1.6;">Bản thể hiện PDF: <a href="${escapeHtml(pdfUrl)}" style="color:#8D6E3B;">${escapeHtml(pdfUrl)}</a><br/>Tệp dữ liệu gốc XML chuẩn Thông tư 78/2021/TT-BTC: <a href="${escapeHtml(xmlUrl)}" style="color:#8D6E3B;">${escapeHtml(xmlUrl)}</a></p>`,
    ].join('');

    const html = renderAtelierEmailShell({
      eyebrow: 'TryVibe Fashion Store · Hóa đơn Điện tử GTGT (NĐ 123 / TT 78)',
      title: `Phát hành Hóa đơn điện tử ${fullSymbol}-${input.invoiceNumber}`,
      lead: `Kính gửi ${buyerDisplay}, TryVibe Fashion Store đã phát hành và ký số Hóa đơn giá trị gia tăng điện tử có mã Cơ quan Thuế cho đơn hàng ${input.orderCode}.`,
      bodyHtml,
      footerNote:
        'Lưu ý: Tệp XML có chứa chữ ký số mới là chứng từ pháp lý gốc để kê khai thuế theo Nghị định 123/2020/NĐ-CP và Thông tư 78/2021/TT-BTC.',
    });

    const text = [
      `Kính gửi ${buyerDisplay},`,
      `TryVibe Fashion Store đã phát hành Hóa đơn GTGT điện tử cho đơn hàng ${input.orderCode}.`,
      `Ký hiệu: ${fullSymbol} | Số hóa đơn: ${input.invoiceNumber}`,
      `Mã của Cơ quan Thuế (CQT): ${input.cqtCode}`,
      `Mã tra cứu: ${input.lookupCode}`,
      ...(input.buyerTaxCode ? [`Mã số thuế người mua: ${input.buyerTaxCode}`] : []),
      `Tổng tiền thanh toán: ${totalLabel}`,
      `Tải PDF: ${pdfUrl}`,
      `Tải XML gốc (TT 78): ${xmlUrl}`,
      'Trân trọng, TryVibe Fashion Store.',
    ].join('\n');

    return this.sendSmtpAndLog({
      eventId,
      recipient: input.buyerEmail,
      subject,
      html,
      text,
      templateCode: 'EINVOICE_ISSUED_VI',
      payload: {
        einvoiceId: input.einvoiceId ?? null,
        orderCode: input.orderCode,
        symbol: fullSymbol,
        invoiceNumber: input.invoiceNumber,
        cqtCode: input.cqtCode,
        lookupCode: input.lookupCode,
        buyerCompanyName: input.buyerCompanyName ?? null,
        buyerTaxCode: input.buyerTaxCode ?? null,
        grandTotalVnd: input.grandTotalVnd,
        pdfUrl,
        xmlUrl,
      },
      znsPhone: input.customerPhone?.trim() || undefined,
      znsTemplateData: {
        order_code: input.orderCode,
        invoice_symbol: fullSymbol,
        invoice_number: input.invoiceNumber,
        cqt_code: input.cqtCode,
        lookup_code: input.lookupCode,
        total_amount: totalLabel,
      },
      simulateZnsFailure: input.simulateZnsFailure,
      correlationId,
      traceparent,
    });
  }

  public async sendEInvoiceAdjusted(
    input: EInvoiceAdjustedNotifyInput,
    correlationId: string,
    traceparent?: string,
  ): Promise<NotificationDispatchResult> {
    const eventId =
      input.eventId?.trim() ||
      `einvoice.adjusted:${input.symbol}-${input.invoiceNumber}`;
    const buyerDisplay =
      input.buyerCompanyName?.trim() || input.buyerFullName?.trim() || 'Quý khách';
    const kindLabel = describeEInvoiceKindVi(input.invoiceKind);
    const amountLabel = formatVnd(input.adjustmentAmountVnd);
    const bffBase = this.config.infra.bffUrl ?? 'http://localhost:4000';
    const querySuffix = input.einvoiceId
      ? `?einvoiceId=${encodeURIComponent(input.einvoiceId)}`
      : '';
    const pdfUrl =
      input.pdfUrl?.trim() ||
      `${bffBase}/bff/v1/customers/me/orders/${encodeURIComponent(input.orderCode)}/einvoice/pdf${querySuffix}`;
    const xmlUrl =
      input.xmlUrl?.trim() ||
      `${bffBase}/bff/v1/customers/me/orders/${encodeURIComponent(input.orderCode)}/einvoice/xml${querySuffix}`;

    const subject = `TryVibe Fashion Store · ${kindLabel} ${input.symbol}-${input.invoiceNumber} (Đơn ${input.orderCode})`;

    const bodyHtml = [
      '<div style="background:#F4EBDA;border:1px solid #DFCFAF;border-radius:8px;padding:18px 20px;margin-bottom:20px;">',
      `<p style="margin:0;font-size:13px;color:#5A493B;">Loại hóa đơn: <strong style="color:#8B2E2E;">${escapeHtml(kindLabel)}</strong></p>`,
      `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Ký hiệu & Số hóa đơn mới: <strong style="color:#1C1410;font-size:15px;">${escapeHtml(input.symbol)}-${escapeHtml(input.invoiceNumber)}</strong></p>`,
      `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Tham chiếu hóa đơn gốc: <strong style="color:#1C1410;">Ký hiệu ${escapeHtml(input.parentSymbol)} · Số ${escapeHtml(input.parentInvoiceNumber)} · Ngày ${escapeHtml(input.parentIssuedDate)}</strong></p>`,
      input.cqtCode
        ? `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Mã CQT: <strong style="color:#8D6E3B;font-family:monospace;">${escapeHtml(input.cqtCode)}</strong></p>`
        : '',
      input.lookupCode
        ? `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Mã tra cứu: <strong style="color:#1C1410;font-family:monospace;">${escapeHtml(input.lookupCode)}</strong></p>`
        : '',
      `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Lý do điều chỉnh: <strong style="color:#1C1410;">${escapeHtml(input.adjustmentReason)}</strong></p>`,
      `<p style="margin:8px 0 0;font-size:16px;color:#1C1410;">Giá trị điều chỉnh: <strong style="color:#8D6E3B;">${escapeHtml(amountLabel)}</strong></p>`,
      '</div>',
      '<div style="margin:0 0 18px;">',
      `<a href="${escapeHtml(pdfUrl)}" style="display:inline-block;background:#1C1410;color:#FBF7EF;text-decoration:none;padding:11px 20px;border-radius:6px;font-size:13px;font-weight:600;margin-right:10px;border:1px solid #B08A4A;">Tải Bản thể hiện PDF</a>`,
      `<a href="${escapeHtml(xmlUrl)}" style="display:inline-block;background:#F4EBDA;color:#1C1410;text-decoration:none;padding:11px 18px;border-radius:6px;font-size:13px;font-weight:600;border:1px solid #B08A4A;">Tải Tệp gốc XML (TT 78)</a>`,
      '</div>',
      `<p style="margin:0;font-size:12px;color:#6F5D4E;line-height:1.6;">Bản thể hiện PDF: <a href="${escapeHtml(pdfUrl)}" style="color:#8D6E3B;">${escapeHtml(pdfUrl)}</a><br/>Tệp gốc XML (có thẻ &lt;TTHDLQuan&gt; tham chiếu hóa đơn gốc): <a href="${escapeHtml(xmlUrl)}" style="color:#8D6E3B;">${escapeHtml(xmlUrl)}</a></p>`,
    ].join('');

    const html = renderAtelierEmailShell({
      eyebrow: 'TryVibe Fashion Store · Thông báo Điều chỉnh / Thay thế HĐĐT',
      title: `${kindLabel} ${input.symbol}-${input.invoiceNumber}`,
      lead: `Kính gửi ${buyerDisplay}, TryVibe Fashion Store đã lập và phát hành ${kindLabel.toLowerCase()} liên quan đến hóa đơn gốc ${input.parentSymbol}-${input.parentInvoiceNumber} cho đơn hàng ${input.orderCode}.`,
      bodyHtml,
      footerNote:
        'Hóa đơn điều chỉnh/thay thế được lưu trữ bất biến theo Điều 19 Nghị định 123/2020/NĐ-CP và Thông tư 78/2021/TT-BTC.',
    });

    const text = [
      `Kính gửi ${buyerDisplay},`,
      `TryVibe Fashion Store phát hành ${kindLabel} số ${input.symbol}-${input.invoiceNumber} cho đơn hàng ${input.orderCode}.`,
      `Tham chiếu hóa đơn gốc: Ký hiệu ${input.parentSymbol}, Số ${input.parentInvoiceNumber}, Ngày ${input.parentIssuedDate}.`,
      `Lý do điều chỉnh: ${input.adjustmentReason}`,
      `Giá trị điều chỉnh: ${amountLabel}`,
      `Tải PDF: ${pdfUrl}`,
      `Tải XML gốc (TT 78): ${xmlUrl}`,
      'Trân trọng, TryVibe Fashion Store.',
    ].join('\n');

    return this.sendSmtpAndLog({
      eventId,
      recipient: input.buyerEmail,
      subject,
      html,
      text,
      templateCode: 'EINVOICE_ADJUSTED_VI',
      payload: {
        einvoiceId: input.einvoiceId ?? null,
        orderCode: input.orderCode,
        invoiceKind: input.invoiceKind ?? 'ADJUSTMENT_DECREASE',
        symbol: input.symbol,
        invoiceNumber: input.invoiceNumber,
        cqtCode: input.cqtCode ?? null,
        lookupCode: input.lookupCode ?? null,
        parentSymbol: input.parentSymbol,
        parentInvoiceNumber: input.parentInvoiceNumber,
        parentIssuedDate: input.parentIssuedDate,
        adjustmentReason: input.adjustmentReason,
        adjustmentAmountVnd: input.adjustmentAmountVnd,
        pdfUrl,
        xmlUrl,
      },
      znsPhone: input.customerPhone?.trim() || undefined,
      znsTemplateData: {
        order_code: input.orderCode,
        invoice_symbol: input.symbol,
        invoice_number: input.invoiceNumber,
        parent_invoice: `${input.parentSymbol}-${input.parentInvoiceNumber}`,
        adjustment_amount: amountLabel,
      },
      simulateZnsFailure: input.simulateZnsFailure,
      correlationId,
      traceparent,
    });
  }

  /**
   * Stage 8 Remarketing & Broadcast HTML/text email dispatcher.
   * Renders inside the canonical Quiet Luxury TryVibe Fashion Store email shell,
   * supports optional product thumbnail & CTA button, and logs idempotently
   * into `notification_logs` (`UNIQUE(event_id, channel)`).
   */
  public async sendMarketingEmail(
    input: {
      eventId: string;
      recipientEmail: string;
      recipientName?: string | null;
      eyebrow: string;
      title: string;
      lead: string;
      bodyHtml: string;
      text: string;
      subject: string;
      templateCode: string;
      ctaUrl?: string | null;
      ctaLabel?: string | null;
      productImageUrl?: string | null;
      footerNote?: string;
      payload?: Record<string, unknown>;
    },
    correlationId: string,
    traceparent?: string,
  ): Promise<NotificationDispatchResult> {
    const safeImageUrl = sanitizeMarketingImageUrl(input.productImageUrl);
    const safeCtaUrl = sanitizeSafeHttpUrl(input.ctaUrl);
    const safeBodyHtml = sanitizeMarketingHtml(input.bodyHtml);

    const imageBlock = safeImageUrl
      ? `<div style="text-align:center;margin:0 0 18px;"><img src="${escapeHtml(safeImageUrl)}" alt="${escapeHtml(input.title)}" style="max-width:100%;max-height:320px;border-radius:10px;border:1px solid #D9C8A9;object-fit:cover;" /></div>`
      : '';
    const ctaBlock =
      safeCtaUrl && input.ctaLabel
        ? `<div style="margin:18px 0 4px;"><a href="${escapeHtml(safeCtaUrl)}" style="display:inline-block;background:#1C1410;color:#FBF7EF;text-decoration:none;padding:12px 22px;border-radius:6px;font-size:13px;font-weight:600;border:1px solid #B08A4A;">${escapeHtml(input.ctaLabel)}</a></div>`
        : '';

    const html = renderAtelierEmailShell({
      eyebrow: input.eyebrow,
      title: input.title,
      lead: input.lead,
      bodyHtml: `${imageBlock}${safeBodyHtml}${ctaBlock}`,
      footerNote:
        input.footerNote ??
        'Bạn nhận được bản tin này theo tùy chọn nhận thông tin ưu đãi tại TryVibe Fashion Store. Bạn có thể điều chỉnh tần suất hoặc tắt nhận tin bất kỳ lúc nào tại trang Tài khoản.',
    });

    return this.sendSmtpAndLog({
      eventId: input.eventId,
      recipient: input.recipientEmail,
      subject: input.subject,
      html,
      text: input.text,
      templateCode: input.templateCode,
      payload: input.payload ?? {},
      correlationId,
      traceparent,
    });
  }

  private renderOrderItemsTableHtml(
    items?: Array<{
      productName?: string;
      skuCode?: string;
      sizeCode?: string;
      colorName?: string;
      qty?: number;
      quantity?: number;
      unitPriceVnd?: number;
      reason?: string;
    }>,
  ): string {
    const list = items ?? [];
    if (list.length === 0) return '';
    const rows = list
      .map((item) => {
        const title = item.productName || item.skuCode || 'Thiết kế TryVibe Fashion Store';
        const meta = [
          item.colorName,
          item.sizeCode ? `Size ${item.sizeCode}` : null,
          item.reason ? `Lý do: ${item.reason}` : null,
        ]
          .filter(Boolean)
          .join(' · ');
        const qty = item.qty ?? item.quantity ?? 1;
        const price =
          typeof item.unitPriceVnd === 'number' ? formatVnd(item.unitPriceVnd * qty) : '';
        return [
          '<tr>',
          `<td style="padding:9px 0;border-bottom:1px solid #EADFD0;font-size:13px;color:#1C1410;"><strong>${escapeHtml(title)}</strong>${meta ? `<br><span style="color:#6F5D4E;font-size:12px;">${escapeHtml(meta)}</span>` : ''}</td>`,
          `<td style="padding:9px 8px;border-bottom:1px solid #EADFD0;text-align:center;font-size:13px;color:#3A2D25;">×${qty}</td>`,
          price
            ? `<td style="padding:9px 0;border-bottom:1px solid #EADFD0;text-align:right;font-size:13px;font-weight:600;color:#1C1410;">${escapeHtml(price)}</td>`
            : '',
          '</tr>',
        ].join('');
      })
      .join('');
    return `<table style="width:100%;border-collapse:collapse;margin-bottom:16px;">${rows}</table>`;
  }

  public async sendOrderPaymentPending(
    input: OrderPaymentPendingNotifyInput,
    correlationId: string,
    traceparent?: string,
  ): Promise<NotificationDispatchResult> {
    const eventId = input.eventId?.trim() || `order-payment-pending:${input.orderCode}`;
    const greetingName = input.customerName?.trim() || 'Quý khách';
    const totalLabel = formatVnd(input.grandTotalVnd);
    const methodLabel = input.paymentMethod?.trim() || 'Chuyển khoản VietQR / Thanh toán trực tuyến';
    const payUrl = this.buildCustomerOrderEmailUrl(input.orderCode, input.customerEmail);
    const subject = `TryVibe Fashion Store · Đã giữ đơn hàng ${input.orderCode} — Hướng dẫn hoàn tất thanh toán`;

    const bodyHtml = [
      '<div style="background:#F4EBDA;border:1px solid #DFCFAF;border-radius:8px;padding:16px 18px;margin-bottom:18px;">',
      `<p style="margin:0;font-size:13px;color:#5A493B;">Mã đơn hàng đang giữ tồn kho: <strong style="color:#1C1410;">${escapeHtml(input.orderCode)}</strong></p>`,
      `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Phương thức thanh toán: <strong style="color:#1C1410;">${escapeHtml(methodLabel)}</strong></p>`,
      `<p style="margin:8px 0 0;font-size:16px;color:#1C1410;">Số tiền cần thanh toán: <strong style="color:#8D6E3B;">${escapeHtml(totalLabel)}</strong></p>`,
      '</div>',
      this.renderOrderItemsTableHtml(input.items),
      '<p style="margin:0 0 16px;font-size:13px;color:#5A493B;line-height:1.6;">Hệ thống đã tạm giữ sản phẩm cho đơn hàng của bạn. Vui lòng quét mã VietQR hoặc hoàn tất thanh toán trực tuyến đúng nội dung mã đơn hàng để kho ưu tiên đóng gói và bàn giao vận chuyển ngay.</p>',
      `<div style="margin:0 0 8px;"><a href="${escapeHtml(payUrl)}" style="display:inline-block;background:#1C1410;color:#FBF7EF;text-decoration:none;padding:11px 20px;border-radius:6px;font-size:13px;font-weight:600;border:1px solid #B08A4A;">Xem Đơn hàng &amp; Thanh toán</a></div>`,
    ].join('');

    const html = renderAtelierEmailShell({
      eyebrow: 'TryVibe Fashion Store · Giữ đơn & Hướng dẫn thanh toán',
      title: `Đơn hàng ${input.orderCode} đang chờ thanh toán`,
      lead: `Xin chào ${greetingName}, TryVibe Fashion Store đã ghi nhận đơn hàng và giữ sẵn sản phẩm dành cho bạn.`,
      bodyHtml,
      footerNote:
        'Ngay khi giao dịch được xác nhận tự động, biên lai điện tử QR HMAC và thông báo xác nhận đơn hàng sẽ được gửi tức thì tới email của bạn.',
    });

    const text = [
      `Xin chào ${greetingName},`,
      `TryVibe Fashion Store đã giữ đơn hàng ${input.orderCode} (Phương thức: ${methodLabel}).`,
      `Số tiền thanh toán: ${totalLabel}.`,
      `Tra cứu và hoàn tất thanh toán tại: ${payUrl}`,
      'Trân trọng, TryVibe Fashion Store.',
    ].join('\n');

    return this.sendSmtpAndLog({
      eventId,
      recipient: input.customerEmail,
      subject,
      html,
      text,
      templateCode: 'ORDER_PAYMENT_PENDING_VI',
      payload: {
        orderCode: input.orderCode,
        grandTotalVnd: input.grandTotalVnd ?? 0,
        paymentMethod: methodLabel,
        itemCount: input.items?.length ?? 0,
      },
      znsPhone: input.customerPhone?.trim() || undefined,
      znsTemplateData: {
        order_code: input.orderCode,
        customer_name: greetingName,
        total_amount: totalLabel,
      },
      simulateZnsFailure: input.simulateZnsFailure,
      correlationId,
      traceparent,
    });
  }

  public async sendOrderShipped(
    input: OrderShippedNotifyInput,
    correlationId: string,
    traceparent?: string,
  ): Promise<NotificationDispatchResult> {
    const eventId =
      input.eventId?.trim() ||
      `order-shipped:${input.orderCode}${input.trackingCode ? `:${input.trackingCode}` : ''}`;
    const greetingName = input.customerName?.trim() || 'Quý khách';
    const carrierLabel = input.carrier?.trim() || 'Đối tác vận chuyển TryVibe';
    const etaLabel = input.expectedDeliveryTime?.trim()
      ? formatViTimestamp(input.expectedDeliveryTime)
      : null;
    const trackUrl = this.buildCustomerOrderEmailUrl(input.orderCode, input.customerEmail);
    const subject = `TryVibe Fashion Store · Đơn hàng ${input.orderCode} đang trên đường giao đến bạn`;

    const bodyHtml = [
      '<div style="background:#F4EBDA;border:1px solid #DFCFAF;border-radius:8px;padding:16px 18px;margin-bottom:18px;">',
      `<p style="margin:0;font-size:13px;color:#5A493B;">Mã đơn hàng: <strong style="color:#1C1410;">${escapeHtml(input.orderCode)}</strong></p>`,
      `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Đơn vị vận chuyển: <strong style="color:#1C1410;">${escapeHtml(carrierLabel)}</strong></p>`,
      input.trackingCode
        ? `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Mã vận đơn: <strong style="color:#8D6E3B;font-family:monospace;">${escapeHtml(input.trackingCode)}</strong></p>`
        : '',
      etaLabel
        ? `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Dự kiến giao hàng: <strong style="color:#1C1410;">${escapeHtml(etaLabel)}</strong></p>`
        : '',
      '</div>',
      this.renderOrderItemsTableHtml(input.items),
      '<p style="margin:0 0 16px;font-size:13px;color:#5A493B;line-height:1.6;">Vui lòng giữ liên lạc điện thoại để bưu tá bàn giao thuận lợi. Quý khách khuyến khích quay video mở hộp niêm phong TryVibe để được bảo vệ quyền lợi đổi trả nhanh nhất.</p>',
      `<div style="margin:0 0 8px;"><a href="${escapeHtml(trackUrl)}" style="display:inline-block;background:#1C1410;color:#FBF7EF;text-decoration:none;padding:11px 20px;border-radius:6px;font-size:13px;font-weight:600;border:1px solid #B08A4A;">Theo dõi Hành trình Đơn hàng</a></div>`,
    ].join('');

    const html = renderAtelierEmailShell({
      eyebrow: 'TryVibe Fashion Store · Hành trình giao hàng',
      title: `Đơn hàng ${input.orderCode} đang được giao`,
      lead: `Xin chào ${greetingName}, kiện hàng của bạn đã xuất kho và bàn giao cho đơn vị vận chuyển ${carrierLabel}.`,
      bodyHtml,
      footerNote:
        'Chính sách an tâm mua sắm TryVibe: Đổi hàng 14 ngày linh hoạt và Bảo hành đường may & phụ liệu 365 ngày.',
    });

    const text = [
      `Xin chào ${greetingName},`,
      `Đơn hàng ${input.orderCode} đang được giao qua ${carrierLabel}.`,
      ...(input.trackingCode ? [`Mã vận đơn: ${input.trackingCode}`] : []),
      ...(etaLabel ? [`Dự kiến giao: ${etaLabel}`] : []),
      `Theo dõi tại: ${trackUrl}`,
      'Trân trọng, TryVibe Fashion Store.',
    ].join('\n');

    return this.sendSmtpAndLog({
      eventId,
      recipient: input.customerEmail,
      subject,
      html,
      text,
      templateCode: 'ORDER_SHIPPED_VI',
      payload: {
        orderCode: input.orderCode,
        carrier: carrierLabel,
        trackingCode: input.trackingCode ?? null,
        expectedDeliveryTime: input.expectedDeliveryTime ?? null,
      },
      znsPhone: input.customerPhone?.trim() || undefined,
      znsTemplateData: {
        order_code: input.orderCode,
        customer_name: greetingName,
        carrier: carrierLabel,
        tracking_code: input.trackingCode ?? '',
      },
      simulateZnsFailure: input.simulateZnsFailure,
      correlationId,
      traceparent,
    });
  }

  public async sendOrderDelivered(
    input: OrderDeliveredNotifyInput,
    correlationId: string,
    traceparent?: string,
  ): Promise<NotificationDispatchResult> {
    const eventId = input.eventId?.trim() || `order-delivered:${input.orderCode}`;
    const greetingName = input.customerName?.trim() || 'Quý khách';
    const deliveredAtLabel = formatViTimestamp(input.deliveredAt);
    const accountUrl = this.buildCustomerOrderEmailUrl(input.orderCode, input.customerEmail, {
      action: 'review',
    });
    const subject = `TryVibe Fashion Store · Giao hàng thành công & Quyền lợi Đổi hàng 14 ngày / Bảo hành 365 ngày (${input.orderCode})`;

    const bodyHtml = [
      '<div style="background:#F4EBDA;border:1px solid #DFCFAF;border-radius:8px;padding:16px 18px;margin-bottom:18px;">',
      `<p style="margin:0;font-size:13px;color:#5A493B;">Mã đơn hàng: <strong style="color:#1C1410;">${escapeHtml(input.orderCode)}</strong></p>`,
      `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Thời điểm giao thành công: <strong style="color:#1C1410;">${escapeHtml(deliveredAtLabel)}</strong></p>`,
      `<p style="margin:8px 0 0;font-size:13px;color:#8D6E3B;"><strong>Đặc quyền kích hoạt:</strong> Đổi size/mẫu trong <strong>14 ngày</strong> · Bảo hành kỹ thuật <strong>365 ngày</strong>.</p>`,
      '</div>',
      '<p style="margin:0 0 16px;font-size:13px;color:#5A493B;line-height:1.6;">Cảm ơn bạn đã lựa chọn TryVibe Fashion Store. Nếu cần hỗ trợ đổi size hoặc chăm sóc trang phục, bạn có thể gửi yêu cầu đổi trả trực tuyến ngay trong mục Tài khoản hoặc chat cùng chuyên viên CSKH.</p>',
      `<div style="margin:0 0 8px;"><a href="${escapeHtml(accountUrl)}" style="display:inline-block;background:#1C1410;color:#FBF7EF;text-decoration:none;padding:11px 20px;border-radius:6px;font-size:13px;font-weight:600;border:1px solid #B08A4A;">Xem Đơn hàng &amp; Đánh giá Nhận Điểm</a></div>`,
    ].join('');

    const html = renderAtelierEmailShell({
      eyebrow: 'TryVibe Fashion Store · Giao hàng thành công',
      title: 'Giao hàng thành công & Quyền lợi Đổi hàng 14 ngày / Bảo hành 365 ngày',
      lead: `Xin chào ${greetingName}, đơn hàng ${input.orderCode} đã được giao thành công đến bạn.`,
      bodyHtml,
      footerNote:
        'Chia sẻ đánh giá thực tế sau khi trải nghiệm trang phục để nhận thêm điểm thưởng Loyalty tích lũy hạng VIP.',
    });

    const text = [
      `Xin chào ${greetingName},`,
      `Đơn hàng ${input.orderCode} đã được giao thành công vào ${deliveredAtLabel}.`,
      'Quyền lợi của bạn: Đổi hàng 14 ngày & Bảo hành 365 ngày trên toàn hệ thống TryVibe Fashion Store.',
      `Quản lý đơn hàng & gửi đánh giá nhận điểm thưởng tại: ${accountUrl}`,
      'Trân trọng, TryVibe Fashion Store.',
    ].join('\n');

    return this.sendSmtpAndLog({
      eventId,
      recipient: input.customerEmail,
      subject,
      html,
      text,
      templateCode: 'ORDER_DELIVERED_VI',
      payload: {
        orderId: input.orderId ?? null,
        orderCode: input.orderCode,
        deliveredAt: input.deliveredAt ?? null,
      },
      znsPhone: input.customerPhone?.trim() || undefined,
      znsTemplateData: {
        order_code: input.orderCode,
        customer_name: greetingName,
        delivered_at: deliveredAtLabel,
      },
      simulateZnsFailure: input.simulateZnsFailure,
      correlationId,
      traceparent,
    });
  }

  public async sendRmaRequested(
    input: RmaRequestedNotifyInput,
    correlationId: string,
    traceparent?: string,
  ): Promise<NotificationDispatchResult> {
    const eventId = input.eventId?.trim() || `rma-requested:${input.rmaCode}`;
    const greetingName = input.customerName?.trim() || 'Quý khách';
    const rmaTypeVi =
      (input.rmaType ?? '').trim().toUpperCase() === 'REFUND'
        ? 'Trả hàng & Hoàn tiền'
        : 'Đổi size / Đổi sản phẩm';
    const subject = `TryVibe Fashion Store · Đã tiếp nhận yêu cầu đổi trả ${input.rmaCode} (Đơn ${input.orderCode})`;

    const bodyHtml = [
      '<div style="background:#F4EBDA;border:1px solid #DFCFAF;border-radius:8px;padding:16px 18px;margin-bottom:18px;">',
      `<p style="margin:0;font-size:13px;color:#5A493B;">Mã yêu cầu RMA: <strong style="color:#1C1410;">${escapeHtml(input.rmaCode)}</strong></p>`,
      `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Đơn hàng gốc: <strong style="color:#1C1410;">${escapeHtml(input.orderCode)}</strong> · Hình thức: <strong>${escapeHtml(rmaTypeVi)}</strong></p>`,
      input.reason
        ? `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Lý do ghi nhận: <strong style="color:#1C1410;">${escapeHtml(input.reason)}</strong></p>`
        : '',
      '</div>',
      this.renderOrderItemsTableHtml(input.items),
      '<p style="margin:0 0 16px;font-size:13px;color:#5A493B;line-height:1.6;">Bộ phận Thẩm định Chất lượng (QC) TryVibe sẽ kiểm tra và phản hồi kết quả phê duyệt kèm hướng dẫn thu hồi tận nơi trong vòng 24 giờ làm việc.</p>',
      `<div style="margin:0 0 8px;"><a href="${escapeHtml(this.buildCustomerOrderEmailUrl(input.orderCode, input.customerEmail, { section: 'rma' }))}" style="display:inline-block;background:#1C1410;color:#FBF7EF;text-decoration:none;padding:11px 20px;border-radius:6px;font-size:13px;font-weight:600;border:1px solid #B08A4A;">Xem Trạng thái Đổi trả &amp; Đơn hàng</a></div>`,
    ].join('');

    const html = renderAtelierEmailShell({
      eyebrow: 'TryVibe Fashion Store · Tiếp nhận đổi trả & bảo hành',
      title: `Đã tiếp nhận yêu cầu ${input.rmaCode}`,
      lead: `Xin chào ${greetingName}, TryVibe Fashion Store đã ghi nhận yêu cầu ${rmaTypeVi.toLowerCase()} cho đơn hàng ${input.orderCode}.`,
      bodyHtml,
      footerNote:
        'Vui lòng giữ nguyên tem mác và bao bì sản phẩm trong thời gian chờ chuyên viên xác nhận lịch thu hồi.',
    });

    const text = [
      `Xin chào ${greetingName},`,
      `TryVibe Fashion Store đã tiếp nhận yêu cầu đổi trả ${input.rmaCode} (${rmaTypeVi}) cho đơn hàng ${input.orderCode}.`,
      ...(input.reason ? [`Lý do: ${input.reason}`] : []),
      `Xem trạng thái đổi trả & đơn hàng: ${this.buildCustomerOrderEmailUrl(input.orderCode, input.customerEmail, { section: 'rma' })}`,
      'Chúng tôi sẽ phản hồi kết quả phê duyệt sớm nhất qua email này.',
      'Trân trọng, TryVibe Fashion Store.',
    ].join('\n');

    return this.sendSmtpAndLog({
      eventId,
      recipient: input.customerEmail,
      subject,
      html,
      text,
      templateCode: 'RMA_REQUESTED_VI',
      payload: {
        rmaId: input.rmaId,
        rmaCode: input.rmaCode,
        orderCode: input.orderCode,
        rmaType: input.rmaType ?? null,
        reason: input.reason ?? null,
      },
      znsPhone: input.customerPhone?.trim() || undefined,
      znsTemplateData: {
        rma_code: input.rmaCode,
        order_code: input.orderCode,
        customer_name: greetingName,
      },
      simulateZnsFailure: input.simulateZnsFailure,
      correlationId,
      traceparent,
    });
  }

  public async sendRmaApproved(
    input: RmaApprovedNotifyInput,
    correlationId: string,
    traceparent?: string,
  ): Promise<NotificationDispatchResult> {
    const eventId = input.eventId?.trim() || `rma-approved:${input.rmaCode}`;
    const greetingName = input.customerName?.trim() || 'Quý khách';
    const isInstantSwap = (input.exchangeMode ?? '').trim().toUpperCase() === 'INSTANT_SWAP';
    const modeLabelVi = isInstantSwap
      ? 'Đổi hàng hai chiều tận nơi (Giao sản phẩm mới & Thu hồi sản phẩm cũ)'
      : (input.rmaType ?? '').trim().toUpperCase() === 'REFUND'
        ? 'Thu hồi kiểm định QC & Hoàn tiền'
        : 'Thu hồi kiểm định QC & Đổi sản phẩm';
    const subject = `TryVibe Fashion Store · Đã phê duyệt yêu cầu đổi trả ${input.rmaCode} — Hướng dẫn bàn giao`;

    const bodyHtml = [
      '<div style="background:#F4EBDA;border:1px solid #DFCFAF;border-radius:8px;padding:16px 18px;margin-bottom:18px;">',
      `<p style="margin:0;font-size:13px;color:#5A493B;">Mã RMA đã duyệt: <strong style="color:#1C1410;">${escapeHtml(input.rmaCode)}</strong> (Đơn gốc: <strong>${escapeHtml(input.orderCode)}</strong>)</p>`,
      `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Quy trình xử lý: <strong style="color:#1C1410;">${escapeHtml(modeLabelVi)}</strong></p>`,
      input.returnTrackingCode
        ? `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Mã vận đơn thu hồi hàng hoàn: <strong style="color:#8D6E3B;font-family:monospace;">${escapeHtml(input.returnTrackingCode)}</strong></p>`
        : '',
      input.exchangeTrackingCode
        ? `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Mã vận đơn giao sản phẩm đổi mới: <strong style="color:#8D6E3B;font-family:monospace;">${escapeHtml(input.exchangeTrackingCode)}</strong></p>`
        : '',
      '</div>',
      '<p style="margin:0 0 16px;font-size:13px;color:#5A493B;line-height:1.6;">Vui lòng đóng gói gọn sản phẩm kèm phụ kiện/tem mác và ghi mã <strong>' +
        escapeHtml(input.rmaCode) +
        '</strong> bên ngoài kiện hàng để bưu tá đến tiếp nhận đúng lịch hẹn.</p>',
      `<div style="margin:0 0 8px;"><a href="${escapeHtml(this.buildCustomerOrderEmailUrl(input.orderCode, input.customerEmail, { section: 'rma' }))}" style="display:inline-block;background:#1C1410;color:#FBF7EF;text-decoration:none;padding:11px 20px;border-radius:6px;font-size:13px;font-weight:600;border:1px solid #B08A4A;">Xem Trạng thái Đổi trả &amp; Đơn hàng</a></div>`,
    ].join('');

    const html = renderAtelierEmailShell({
      eyebrow: 'TryVibe Fashion Store · Cập nhật đổi trả & bảo hành',
      title: `Yêu cầu đổi trả ${input.rmaCode} đã được phê duyệt`,
      lead: `Xin chào ${greetingName}, yêu cầu đổi trả cho đơn hàng ${input.orderCode} của bạn đã được phê duyệt.`,
      bodyHtml,
      footerNote:
        'Ngay khi kho TryVibe hoàn tất nghiệm thu QC kiện hàng hoàn về, hệ thống sẽ gửi thông báo hoàn tất đổi hàng hoặc hoàn tiền tự động.',
    });

    const text = [
      `Xin chào ${greetingName},`,
      `Yêu cầu đổi trả ${input.rmaCode} (đơn ${input.orderCode}) đã được phê duyệt (${modeLabelVi}).`,
      ...(input.returnTrackingCode ? [`Mã vận đơn thu hồi: ${input.returnTrackingCode}`] : []),
      ...(input.exchangeTrackingCode ? [`Mã vận đơn giao đổi mới: ${input.exchangeTrackingCode}`] : []),
      `Xem trạng thái đổi trả & đơn hàng: ${this.buildCustomerOrderEmailUrl(input.orderCode, input.customerEmail, { section: 'rma' })}`,
      'Trân trọng, TryVibe Fashion Store.',
    ].join('\n');

    return this.sendSmtpAndLog({
      eventId,
      recipient: input.customerEmail,
      subject,
      html,
      text,
      templateCode: 'RMA_APPROVED_VI',
      payload: {
        rmaId: input.rmaId,
        rmaCode: input.rmaCode,
        orderCode: input.orderCode,
        rmaType: input.rmaType ?? null,
        exchangeMode: input.exchangeMode ?? null,
        returnTrackingCode: input.returnTrackingCode ?? null,
        exchangeTrackingCode: input.exchangeTrackingCode ?? null,
      },
      znsPhone: input.customerPhone?.trim() || undefined,
      znsTemplateData: {
        rma_code: input.rmaCode,
        order_code: input.orderCode,
        customer_name: greetingName,
        return_tracking_code: input.returnTrackingCode ?? '',
      },
      simulateZnsFailure: input.simulateZnsFailure,
      correlationId,
      traceparent,
    });
  }

  public async sendCskhSupport(
    input: CskhSupportNotifyInput,
    correlationId: string,
    traceparent?: string,
  ): Promise<NotificationDispatchResult> {
    if (
      input.eventType === 'AGENT_REPLIED' &&
      isCskhInternalWhisperMessage(input.messagePreview)
    ) {
      return {
        eventId: input.eventId?.trim() || `cskh-whisper-suppressed:${input.sessionId.trim()}`,
        templateCode: 'CSKH_AGENT_REPLIED_VI',
        recipient: input.customerEmail,
        subject: '',
        emailStatus: 'SKIPPED',
        emailLogId: null,
        znsStatus: 'SKIPPED',
        znsLogId: null,
        znsDeliveryMode: null,
        znsProviderMessageId: null,
        znsErrorCode: null,
        znsErrorMessage: null,
        znsRetryCount: 0,
        znsDeadLettered: false,
        deduplicated: false,
      };
    }

    const cleanSessionId = input.sessionId.trim();
    const greetingName = input.customerName?.trim() || 'Quý khách';
    const storefrontBase = this.resolveStorefrontBaseUrl();
    const orderHintHtml = input.orderCode?.trim()
      ? `<p style="margin:6px 0 0;font-size:13px;color:#5A493B;">Đơn hàng liên quan: <strong style="color:#1C1410;">${escapeHtml(input.orderCode.trim())}</strong></p>`
      : '';

    let eventId: string;
    let templateCode: string;
    let eyebrow: string;
    let title: string;
    let lead: string;
    let subject: string;
    let bodyHtml: string;
    let text: string;

    switch (input.eventType) {
      case 'HANDOVER_REQUESTED': {
        eventId = input.eventId?.trim() || `cskh-handover:${cleanSessionId}`;
        templateCode = 'CSKH_HANDOVER_VI';
        eyebrow = 'TryVibe Fashion Store · Hỗ trợ Chăm sóc Khách hàng';
        title = 'Đã tiếp nhận yêu cầu kết nối chuyên viên CSKH';
        lead = `Xin chào ${greetingName}, yêu cầu gặp chuyên viên tư vấn & hỗ trợ của bạn đã được chuyển tới bàn trực CSKH TryVibe.`;
        subject = `TryVibe Fashion Store · Đã tiếp nhận yêu cầu hỗ trợ CSKH${input.orderCode ? ` (Đơn ${input.orderCode})` : ''}`;
        bodyHtml = [
          '<div style="background:#F4EBDA;border:1px solid #DFCFAF;border-radius:8px;padding:16px 18px;margin-bottom:18px;">',
          `<p style="margin:0;font-size:13px;color:#5A493B;">Mã phiên hỗ trợ: <strong style="color:#1C1410;font-family:monospace;">${escapeHtml(cleanSessionId.slice(0, 12))}</strong></p>`,
          orderHintHtml,
          '</div>',
          `<p style="margin:0 0 14px;font-size:13px;color:#5A493B;line-height:1.6;">Chuyên viên trực ca sẽ phản hồi trực tiếp trong khung chat trên Storefront và gửi thông báo qua email ngay khi có câu trả lời mới.</p>`,
          `<div><a href="${escapeHtml(storefrontBase)}" style="display:inline-block;background:#1C1410;color:#FBF7EF;text-decoration:none;padding:11px 20px;border-radius:6px;font-size:13px;font-weight:600;border:1px solid #B08A4A;">Mở Khung Hỗ trợ Trực tuyến</a></div>`,
        ].join('');
        text = `Xin chào ${greetingName}, TryVibe CSKH đã tiếp nhận yêu cầu hỗ trợ (phiên ${cleanSessionId.slice(0, 12)}). Xem tại ${storefrontBase}`;
        break;
      }

      case 'AGENT_REPLIED': {
        const bucket15m = Math.floor((input.nowMs ?? Date.now()) / 900_000);
        eventId = input.eventId?.trim() || `cskh-reply:${cleanSessionId}:${bucket15m}`;
        templateCode = 'CSKH_AGENT_REPLIED_VI';
        const agentLabel = input.agentName?.trim() || 'Chuyên viên CSKH TryVibe';
        const preview =
          input.messagePreview?.trim().slice(0, 280) ||
          'Chuyên viên CSKH vừa gửi phản hồi mới trong phiên hỗ trợ của bạn.';
        eyebrow = 'TryVibe Fashion Store · Phản hồi từ Chuyên viên CSKH';
        title = `${agentLabel} vừa phản hồi bạn`;
        lead = `Xin chào ${greetingName}, bạn có tin nhắn hỗ trợ mới từ đội ngũ Chăm sóc Khách hàng TryVibe Fashion Store.`;
        subject = `TryVibe Fashion Store · Phản hồi mới từ chuyên viên CSKH${input.orderCode ? ` (Đơn ${input.orderCode})` : ''}`;
        bodyHtml = [
          '<div style="background:#F4EBDA;border:1px solid #DFCFAF;border-radius:8px;padding:16px 18px;margin-bottom:18px;">',
          `<p style="margin:0 0 6px;font-size:12px;color:#8D6E3B;font-weight:600;">${escapeHtml(agentLabel)}:</p>`,
          `<p style="margin:0;font-size:14px;color:#1C1410;line-height:1.6;">“${escapeHtml(preview)}”</p>`,
          orderHintHtml,
          '</div>',
          `<div><a href="${escapeHtml(storefrontBase)}" style="display:inline-block;background:#1C1410;color:#FBF7EF;text-decoration:none;padding:11px 20px;border-radius:6px;font-size:13px;font-weight:600;border:1px solid #B08A4A;">Xem &amp; Trả lời Tin nhắn</a></div>`,
        ].join('');
        text = `Xin chào ${greetingName}, ${agentLabel} vừa phản hồi: "${preview}". Tiếp tục trò chuyện tại ${storefrontBase}`;
        break;
      }

      case 'COMPENSATION_GRANTED': {
        const compKey = input.voucherCode?.trim() || String(input.loyaltyPoints ?? 'gift');
        eventId = input.eventId?.trim() || `cskh-compensation:${cleanSessionId}:${compKey}`;
        templateCode = 'CSKH_COMPENSATION_VI';
        eyebrow = 'TryVibe Fashion Store · Quà tặng Tri ân & Hỗ trợ CSKH';
        title = 'TryVibe gửi tặng bạn ưu đãi hỗ trợ đặc biệt';
        lead = `Xin chào ${greetingName}, thay lời tri ân và đồng hành cùng trải nghiệm mua sắm của bạn, đội ngũ CSKH TryVibe gửi tặng bạn quyền lợi ưu đãi dưới đây.`;
        subject = `TryVibe Fashion Store · Quà tặng ưu đãi CSKH dành riêng cho bạn`;
        const ctaUrl = input.voucherCode?.trim()
          ? `${storefrontBase}/thanh-toan?voucher=${encodeURIComponent(input.voucherCode.trim())}`
          : `${storefrontBase}/tai-khoan`;
        bodyHtml = [
          '<div style="background:#F4EBDA;border:1px solid #B08A4A;border-radius:8px;padding:18px 20px;margin-bottom:18px;">',
          input.voucherCode?.trim()
            ? `<p style="margin:0;font-size:13px;color:#5A493B;">Mã ưu đãi riêng: <strong style="color:#1C1410;font-size:16px;font-family:monospace;letter-spacing:0.08em;">${escapeHtml(input.voucherCode.trim())}</strong></p>`
            : '',
          input.discountLabel?.trim()
            ? `<p style="margin:6px 0 0;font-size:14px;color:#8D6E3B;font-weight:600;">Mức ưu đãi: ${escapeHtml(input.discountLabel.trim())}</p>`
            : '',
          typeof input.loyaltyPoints === 'number' && input.loyaltyPoints > 0
            ? `<p style="margin:6px 0 0;font-size:14px;color:#8D6E3B;font-weight:600;">Điểm thưởng Loyalty cộng thẳng vào ví: +${input.loyaltyPoints} điểm (${escapeHtml(formatVnd(input.loyaltyPoints * 1000))})</p>`
            : '',
          orderHintHtml,
          '</div>',
          `<div><a href="${escapeHtml(ctaUrl)}" style="display:inline-block;background:#1C1410;color:#FBF7EF;text-decoration:none;padding:11px 20px;border-radius:6px;font-size:13px;font-weight:600;border:1px solid #B08A4A;">Sử dụng Ưu đãi Ngay</a></div>`,
        ].join('');
        text = [
          `Xin chào ${greetingName},`,
          'CSKH TryVibe gửi tặng bạn ưu đãi hỗ trợ:',
          ...(input.voucherCode ? [`- Mã ưu đãi: ${input.voucherCode} (${input.discountLabel || 'Ưu đãi đặc biệt'})`] : []),
          ...(typeof input.loyaltyPoints === 'number' && input.loyaltyPoints > 0
            ? [`- Điểm thưởng Loyalty: +${input.loyaltyPoints} điểm`]
            : []),
          `Sử dụng tại: ${ctaUrl}`,
        ].join('\n');
        break;
      }

      case 'SESSION_RESOLVED':
      default: {
        eventId = input.eventId?.trim() || `cskh-resolved:${cleanSessionId}`;
        templateCode = 'CSKH_RESOLVED_VI';
        eyebrow = 'TryVibe Fashion Store · Hoàn tất Phiên Hỗ trợ';
        title = 'Phiên hỗ trợ CSKH của bạn đã hoàn tất';
        lead = `Xin chào ${greetingName}, chuyên viên TryVibe đã đánh dấu hoàn tất xử lý phiên hỗ trợ của bạn.`;
        subject = `TryVibe Fashion Store · Biên bản hoàn tất phiên hỗ trợ CSKH${input.orderCode ? ` (Đơn ${input.orderCode})` : ''}`;
        bodyHtml = [
          '<div style="background:#F4EBDA;border:1px solid #DFCFAF;border-radius:8px;padding:16px 18px;margin-bottom:18px;">',
          `<p style="margin:0;font-size:13px;color:#5A493B;">Mã phiên hỗ trợ: <strong style="color:#1C1410;font-family:monospace;">${escapeHtml(cleanSessionId.slice(0, 12))}</strong> · Trạng thái: <strong>Đã giải quyết</strong></p>`,
          orderHintHtml,
          '</div>',
          '<p style="margin:0;font-size:13px;color:#5A493B;line-height:1.6;">Nếu bạn vẫn cần trao đổi thêm về kích cỡ, chất liệu hay đơn hàng, chỉ cần mở lại khung chat trên Storefront bất kỳ lúc nào — đội ngũ TryVibe luôn sẵn sàng hỗ trợ.</p>',
        ].join('');
        text = `Xin chào ${greetingName}, phiên hỗ trợ CSKH (${cleanSessionId.slice(0, 12)}) đã hoàn tất. Cảm ơn bạn đã đồng hành cùng TryVibe Fashion Store.`;
        break;
      }
    }

    const html = renderAtelierEmailShell({
      eyebrow,
      title,
      lead,
      bodyHtml,
      footerNote:
        'Trung tâm Chăm sóc Khách hàng TryVibe Fashion Store · Cam kết phản hồi minh bạch & bảo vệ quyền lợi 14 ngày đổi hàng / 365 ngày bảo hành.',
    });

    return this.sendSmtpAndLog({
      eventId,
      recipient: input.customerEmail,
      subject,
      html,
      text,
      templateCode,
      payload: {
        sessionId: cleanSessionId,
        eventType: input.eventType,
        orderCode: input.orderCode ?? null,
        agentName: input.agentName ?? null,
        voucherCode: input.voucherCode ?? null,
        loyaltyPoints: input.loyaltyPoints ?? null,
      },
      correlationId,
      traceparent,
    });
  }
}

export function isCskhInternalWhisperMessage(text?: string | null): boolean {
  const raw = (text ?? '').trim();
  if (!raw) return false;
  return /(?:^|\s)@tryvibe(?:\s*ai)?\b/i.test(raw) || /\binternal[_\s-]?whisper\b/i.test(raw);
}
