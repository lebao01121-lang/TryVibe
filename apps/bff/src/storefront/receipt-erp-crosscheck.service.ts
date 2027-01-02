import { createHash } from 'node:crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  asRecord,
  boundedMapSet,
  ChatErpVerificationStatus,
  ErpReceiptCrossCheckMatchStatus,
  HTTP_HEADERS,
  ReceiptForensicsVerdict,
  Role,
  type ChatAttachmentType,
  type ChatSilentErpContext,
  type ErpReceiptCrossCheck,
  type JwtAccessPayload,
  type ReceiptSemanticExtraction,
} from '@atelier/contracts';
import { createLogger, verifyInternalSecretToken } from '@atelier/observability';
import { HttpProxyService, type ProxyResponseResult } from '../common/http-proxy.service';
import { BffRedisService } from '../common/redis.service';
import {
  BFF_CONFIG_TOKEN,
  DEFAULT_MERCHANT_RECEIVER_NAME_KEYWORDS,
  DEFAULT_RECEIPT_AMOUNT_TOLERANCE_VND,
  type BffConfig,
} from '../config/env';
import type { AuthenticatedRequest } from '../security/auth-types';
import { GuestOrderTokenService } from '../security/guest-order-token.service';

const TX_REF_CLAIM_TTL_SECONDS = 30 * 86_400; // 30 days
const STALE_RECEIPT_THRESHOLD_MS = 24 * 60 * 60 * 1000; // 24 hours
const VIETNAM_UTC_OFFSET_MS = 7 * 60 * 60 * 1000; // UTC+7

const PAID_ACTIVE_ORDER_STATUSES: ReadonlySet<string> = new Set([
  'CONFIRMED',
  'PACKING',
  'SHIPPING',
  'SHIPPED',
  'DELIVERED',
  'COMPLETED',
]);

interface StoredTxRefClaim {
  orderCode: string;
  actorKeyHash: string;
  recordedAt: string;
  expiresAtMs?: number;
}

export interface EvaluateBankReceiptCrossCheckInput {
  attachmentType: ChatAttachmentType;
  aiVerdict: ReceiptForensicsVerdict | undefined;
  receiptExtraction: ReceiptSemanticExtraction | null;
  ocrExtracted?: {
    detectedAmountVnd?: number | null;
    detectedOrderCode?: string | null;
    detectedBankName?: string | null;
    detectedTxRef?: string | null;
  } | null;
  transferContentHint?: string | null;
  extractedReceiptNumberHint?: string | null;
  verifiedSessionOrderCode?: string | null;
  sessionId: string;
  req: AuthenticatedRequest;
  user: JwtAccessPayload | null;
  guestSessionId: string;
  actorKeyHash: string;
  clientIp: string;
  correlationId: string;
  exifSuspicious?: boolean;
}

export interface BankReceiptCrossCheckResult {
  finalVerdict: ReceiptForensicsVerdict;
  erpReceiptCrossCheck: ErpReceiptCrossCheck;
  silentErpContext: ChatSilentErpContext | null;
  expectedAmountVnd: number | null;
  shouldEscalate: boolean;
}


function extractDataObject(body: unknown): Record<string, unknown> | null {
  const rec = asRecord(body);
  if (!rec) return null;
  return asRecord(rec.data) ?? rec;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

const timingSafeStringEqual = verifyInternalSecretToken;

function normalizeOptionalOrderCode(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim().toUpperCase();
  return trimmed.length >= 4 ? trimmed : null;
}

function normalizeOptionalString(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeNonNegativeInt(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    return null;
  }
  return Math.round(raw);
}

export function stripVietnameseAccentsAndUpper(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'D')
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeTransactionRef(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const normalized = raw.trim().toUpperCase().replace(/\s+/g, '');
  return normalized.length >= 4 ? normalized : null;
}

/**
 * Parses common Vietnamese banking receipt timestamps (`dd/mm/yyyy`, `dd-mm-yyyy` + optional `HH:MM(:SS)`,
 * `HH:MM(:SS) dd/mm/yyyy`, or ISO `yyyy-mm-dd`). Local VN timestamps without explicit TZ are interpreted as UTC+7.
 */
export function parseReceiptTimestampMs(raw: string | null | undefined): number | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  // Case 1: dd/mm/yyyy or dd-mm-yyyy with optional time after
  const dmyAfter =
    /\b(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?:[\s,T-]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?\b/.exec(
      trimmed,
    );
  if (dmyAfter) {
    const day = Number.parseInt(dmyAfter[1]!, 10);
    const month = Number.parseInt(dmyAfter[2]!, 10);
    const year = Number.parseInt(dmyAfter[3]!, 10);
    const hour = dmyAfter[4] !== undefined ? Number.parseInt(dmyAfter[4], 10) : 12;
    const minute = dmyAfter[5] !== undefined ? Number.parseInt(dmyAfter[5], 10) : 0;
    const second = dmyAfter[6] !== undefined ? Number.parseInt(dmyAfter[6], 10) : 0;
    return buildValidatedVietnamUtcMs(year, month, day, hour, minute, second);
  }

  // Case 2: HH:MM(:SS) before dd/mm/yyyy or dd-mm-yyyy
  const timeBeforeDmy =
    /\b(\d{1,2}):(\d{2})(?::(\d{2}))?[\s,-]+(\d{1,2})[/-](\d{1,2})[/-](\d{4})\b/.exec(trimmed);
  if (timeBeforeDmy) {
    const hour = Number.parseInt(timeBeforeDmy[1]!, 10);
    const minute = Number.parseInt(timeBeforeDmy[2]!, 10);
    const second = timeBeforeDmy[3] !== undefined ? Number.parseInt(timeBeforeDmy[3], 10) : 0;
    const day = Number.parseInt(timeBeforeDmy[4]!, 10);
    const month = Number.parseInt(timeBeforeDmy[5]!, 10);
    const year = Number.parseInt(timeBeforeDmy[6]!, 10);
    return buildValidatedVietnamUtcMs(year, month, day, hour, minute, second);
  }

  // Case 3: ISO-8601 fallback (yyyy-mm-dd...)
  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
    const parsedIso = Date.parse(trimmed);
    return Number.isFinite(parsedIso) ? parsedIso : null;
  }

  return null;
}

function buildValidatedVietnamUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
): number | null {
  if (
    !Number.isInteger(year) ||
    year < 2000 ||
    year > 2100 ||
    !Number.isInteger(month) ||
    month < 1 ||
    month > 12 ||
    !Number.isInteger(day) ||
    day < 1 ||
    day > 31 ||
    !Number.isInteger(hour) ||
    hour < 0 ||
    hour > 23 ||
    !Number.isInteger(minute) ||
    minute < 0 ||
    minute > 59 ||
    !Number.isInteger(second) ||
    second < 0 ||
    second > 59
  ) {
    return null;
  }
  const utcCheck = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    utcCheck.getUTCFullYear() !== year ||
    utcCheck.getUTCMonth() !== month - 1 ||
    utcCheck.getUTCDate() !== day
  ) {
    return null;
  }
  return utcCheck.getTime() - VIETNAM_UTC_OFFSET_MS;
}

function isFraudAiVerdict(
  aiVerdict: ReceiptForensicsVerdict | undefined,
  exifSuspicious?: boolean,
): boolean {
  return (
    aiVerdict === ReceiptForensicsVerdict.EXIF_SUSPICIOUS ||
    aiVerdict === ReceiptForensicsVerdict.DUPLICATE_RECEIPT ||
    aiVerdict === ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT ||
    Boolean(exifSuspicious)
  );
}

function preserveFraudOr(
  fallback: ReceiptForensicsVerdict,
  aiVerdict: ReceiptForensicsVerdict | undefined,
  exifSuspicious?: boolean,
): ReceiptForensicsVerdict {
  if (aiVerdict === ReceiptForensicsVerdict.DUPLICATE_RECEIPT) {
    return ReceiptForensicsVerdict.DUPLICATE_RECEIPT;
  }
  if (aiVerdict === ReceiptForensicsVerdict.EXIF_SUSPICIOUS || exifSuspicious) {
    return ReceiptForensicsVerdict.EXIF_SUSPICIOUS;
  }
  if (aiVerdict === ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT) {
    return ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT;
  }
  return fallback;
}

/**
 * Stage-2 Zero-Trust ERP Bank Receipt Cross-Check Engine.
 * - ZERO direct PostgreSQL imports: all order/payment lookups go exclusively over internal HTTP
 *   (`HttpProxyService`) to `order-rma (:4006)` and `payment-promo (:4007)`.
 * - ZERO-IDOR: `expectedOrderTotalVnd` and `orderStatus` are NEVER populated unless caller
 *   ownership is strictly verified via `CUSTOMER` JWT (`user.sub`) or `timingSafeEqual`
 *   `x-guest-order-token` bound to `(guestSessionId, sessionId, orderCode)`.
 */
@Injectable()
export class ReceiptErpCrossCheckService {
  private readonly logger = createLogger('bff:receipt-erp-crosscheck');
  private readonly fallbackTxRefClaims = new Map<string, StoredTxRefClaim>();
  private readonly guestOrderTokenService: GuestOrderTokenService;

  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
    @Inject(BffRedisService) private readonly redis: BffRedisService,
    @Optional()
    @Inject(GuestOrderTokenService)
    guestOrderTokenService?: GuestOrderTokenService,
  ) {
    this.guestOrderTokenService =
      guestOrderTokenService ?? new GuestOrderTokenService(config);
  }

  async evaluateBankReceiptCrossCheck(
    input: EvaluateBankReceiptCrossCheckInput,
  ): Promise<BankReceiptCrossCheckResult> {
    const checkedAt = new Date().toISOString();
    const extractedAmountVnd = normalizeNonNegativeInt(
      input.receiptExtraction?.extractedAmountVnd ?? input.ocrExtracted?.detectedAmountVnd ?? null,
    );

    if (input.attachmentType !== 'BANK_RECEIPT') {
      const verdict = input.aiVerdict ?? ReceiptForensicsVerdict.CLEAN;
      return {
        finalVerdict: verdict,
        erpReceiptCrossCheck: {
          matchedOrderCode: null,
          expectedOrderTotalVnd: null,
          extractedAmountVnd,
          amountDeltaVnd: null,
          orderStatus: null,
          receiverVerified: null,
          matchStatus: ErpReceiptCrossCheckMatchStatus.NOT_APPLICABLE,
          reasonCode: 'NON_BANK_RECEIPT_ATTACHMENT',
          checkedAt,
        },
        silentErpContext: null,
        expectedAmountVnd: null,
        shouldEscalate: false,
      };
    }

    // 1. Non-financial / Poor quality bypass
    if (
      input.aiVerdict === ReceiptForensicsVerdict.IMAGE_QUALITY_POOR ||
      input.aiVerdict === ReceiptForensicsVerdict.NON_RECEIPT_IMAGE
    ) {
      return {
        finalVerdict: input.aiVerdict,
        erpReceiptCrossCheck: {
          matchedOrderCode: null,
          expectedOrderTotalVnd: null,
          extractedAmountVnd,
          amountDeltaVnd: null,
          orderStatus: null,
          receiverVerified: null,
          matchStatus: ErpReceiptCrossCheckMatchStatus.NOT_APPLICABLE,
          reasonCode: input.aiVerdict,
          checkedAt,
        },
        silentErpContext: null,
        expectedAmountVnd: null,
        shouldEscalate: false,
      };
    }

    // 2. Merchant Receiver Verification
    const allowlist = this.config.merchantReceiverAccountLast4Allowlist ?? [];
    const receiverNameKeywords =
      this.config.merchantReceiverNameKeywords &&
      this.config.merchantReceiverNameKeywords.length > 0
        ? this.config.merchantReceiverNameKeywords
        : DEFAULT_MERCHANT_RECEIVER_NAME_KEYWORDS;
    const strictNameCheck = Boolean(this.config.merchantReceiverNameStrictCheck);

    let receiverVerified: boolean | null = null;
    const extractedLast4 = input.receiptExtraction?.receiverAccountLast4 ?? null;
    const extractedReceiverName = input.receiptExtraction?.receiverNameHint ?? null;

    if (allowlist.length > 0 && extractedLast4) {
      if (!allowlist.includes(extractedLast4)) {
        return {
          finalVerdict: ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT,
          erpReceiptCrossCheck: {
            matchedOrderCode: null,
            expectedOrderTotalVnd: null,
            extractedAmountVnd,
            amountDeltaVnd: null,
            orderStatus: null,
            receiverVerified: false,
            matchStatus: ErpReceiptCrossCheckMatchStatus.WRONG_RECEIVER,
            reasonCode: 'RECEIPT_WRONG_MERCHANT_ACCOUNT',
            checkedAt,
          },
          silentErpContext: null,
          expectedAmountVnd: null,
          shouldEscalate: false,
        };
      }
      receiverVerified = true;
    } else if (!extractedLast4 && extractedReceiverName && strictNameCheck) {
      const normalizedHint = stripVietnameseAccentsAndUpper(extractedReceiverName);
      const matchedKeyword = receiverNameKeywords.some((kw) => {
        const normalizedKw = stripVietnameseAccentsAndUpper(kw);
        return normalizedKw.length > 0 && normalizedHint.includes(normalizedKw);
      });
      if (!matchedKeyword) {
        return {
          finalVerdict: ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT,
          erpReceiptCrossCheck: {
            matchedOrderCode: null,
            expectedOrderTotalVnd: null,
            extractedAmountVnd,
            amountDeltaVnd: null,
            orderStatus: null,
            receiverVerified: false,
            matchStatus: ErpReceiptCrossCheckMatchStatus.WRONG_RECEIVER,
            reasonCode: 'RECEIPT_WRONG_MERCHANT_NAME',
            checkedAt,
          },
          silentErpContext: null,
          expectedAmountVnd: null,
          shouldEscalate: false,
        };
      }
      receiverVerified = true;
    }

    // Resolve candidate orderCode & transactionRef (including dashless ORD2026... / BL2026... / TX2026... fallback)
    let candidateOrderCode =
      normalizeOptionalOrderCode(input.verifiedSessionOrderCode) ??
      normalizeOptionalOrderCode(input.receiptExtraction?.extractedOrderCode) ??
      normalizeOptionalOrderCode(input.ocrExtracted?.detectedOrderCode);

    const normalizedTxRef = normalizeTransactionRef(
      input.receiptExtraction?.transactionRef ?? input.ocrExtracted?.detectedTxRef ?? null,
    );

    const dashlessQueries: string[] = [];
    if (candidateOrderCode && !candidateOrderCode.includes('-')) {
      dashlessQueries.push(candidateOrderCode);
    }
    if (
      typeof input.extractedReceiptNumberHint === 'string' &&
      input.extractedReceiptNumberHint.trim().length >= 6
    ) {
      dashlessQueries.push(input.extractedReceiptNumberHint.trim());
    }
    if (
      typeof input.transferContentHint === 'string' &&
      /\b(?:ORD|BL|TX|AT)[-\s_]?20\d{2}[A-Z0-9-]{2,}\b/i.test(input.transferContentHint)
    ) {
      dashlessQueries.push(input.transferContentHint.trim());
    }
    if (
      !candidateOrderCode &&
      normalizedTxRef &&
      /^(?:ORD|BL|TX|AT)20\d{2}[A-Z0-9]{2,}$/i.test(normalizedTxRef)
    ) {
      dashlessQueries.push(normalizedTxRef);
    }

    if ((!candidateOrderCode || !candidateOrderCode.includes('-')) && dashlessQueries.length > 0) {
      const resolvedDashless = await this.resolveDashlessReference(
        dashlessQueries,
        input.correlationId,
      );
      if (resolvedDashless) {
        // Strict Zero-IDOR check: if internal index reports another user's order, block immediately!
        if (
          input.user &&
          resolvedDashless.customerId &&
          !timingSafeStringEqual(resolvedDashless.customerId, input.user.sub)
        ) {
          return {
            finalVerdict: ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT,
            erpReceiptCrossCheck: {
              matchedOrderCode: null,
              expectedOrderTotalVnd: null,
              extractedAmountVnd,
              amountDeltaVnd: null,
              orderStatus: null,
              receiverVerified,
              matchStatus: ErpReceiptCrossCheckMatchStatus.UNVERIFIED_ORDER_OWNERSHIP,
              reasonCode: 'CROSS_ACCOUNT_ORDER_CODE',
              checkedAt,
            },
            silentErpContext: null,
            expectedAmountVnd: null,
            shouldEscalate: false,
          };
        }
        candidateOrderCode = resolvedDashless.orderCode;
      }
    }

    const txRefKey = normalizedTxRef ? `chat:receipt:txref:${sha256Hex(normalizedTxRef)}` : null;

    // 3. Cross-Order transactionRef Replay Guard (Redis + in-memory fallback)
    if (txRefKey) {
      const existingClaim = await this.readTxRefClaim(txRefKey);
      if (
        existingClaim &&
        ((candidateOrderCode !== null && existingClaim.orderCode !== candidateOrderCode) ||
          existingClaim.actorKeyHash !== input.actorKeyHash)
      ) {
        return {
          finalVerdict: ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT,
          erpReceiptCrossCheck: {
            matchedOrderCode: null,
            expectedOrderTotalVnd: null,
            extractedAmountVnd,
            amountDeltaVnd: null,
            orderStatus: null,
            receiverVerified,
            matchStatus: ErpReceiptCrossCheckMatchStatus.DUPLICATE_TX_REF,
            reasonCode: 'DUPLICATE_TX_REF_ACROSS_ORDERS',
            checkedAt,
          },
          silentErpContext: null,
          expectedAmountVnd: null,
          shouldEscalate: false,
        };
      }
    }

    // 4. Target Order Identification & Zero-IDOR Ownership Check
    if (!candidateOrderCode) {
      return {
        finalVerdict: preserveFraudOr(
          ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
          input.aiVerdict,
          input.exifSuspicious,
        ),
        erpReceiptCrossCheck: {
          matchedOrderCode: null,
          expectedOrderTotalVnd: null,
          extractedAmountVnd,
          amountDeltaVnd: null,
          orderStatus: null,
          receiverVerified,
          matchStatus: ErpReceiptCrossCheckMatchStatus.ORDER_NOT_FOUND_OR_MISSING,
          reasonCode: 'MISSING_ORDER_CODE',
          checkedAt,
        },
        silentErpContext: null,
        expectedAmountVnd: null,
        shouldEscalate: false,
      };
    }

    let orderData: Record<string, unknown> | null = null;
    let verifiedBy: 'AUTHENTICATED_USER' | 'GUEST_OTP_TOKEN';

    if (input.user) {
      let orderRes: ProxyResponseResult;
      try {
        orderRes = await this.proxy.request({
          method: 'GET',
          url: `${this.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(candidateOrderCode)}`,
          req: input.req,
          correlationId: input.correlationId,
          timeoutMs: 4_000,
          extraHeaders: {
            'x-user-id': input.user.sub,
            'x-user-roles': Role.CUSTOMER,
            'x-actor-roles': Role.CUSTOMER,
            'x-portal-scope': 'STOREFRONT',
            'x-user-email': input.user.email,
            'x-loyalty-tier': input.user.loyaltyTier,
            'x-client-ip': input.clientIp,
            'x-correlation-id': input.correlationId,
          },
        });
      } catch (err) {
        this.logger.warn(
          {
            sessionId: input.sessionId,
            correlationId: input.correlationId,
            err: err instanceof Error ? err.message : String(err),
          },
          'order-rma lookup threw during receipt cross-check',
        );
        return this.buildErpUnavailableResult(
          extractedAmountVnd,
          receiverVerified,
          input.aiVerdict,
          input.exifSuspicious,
          checkedAt,
        );
      }

      if (orderRes.status === 403) {
        return {
          finalVerdict: ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT,
          erpReceiptCrossCheck: {
            matchedOrderCode: null,
            expectedOrderTotalVnd: null,
            extractedAmountVnd,
            amountDeltaVnd: null,
            orderStatus: null,
            receiverVerified,
            matchStatus: ErpReceiptCrossCheckMatchStatus.UNVERIFIED_ORDER_OWNERSHIP,
            reasonCode: 'CROSS_ACCOUNT_ORDER_CODE',
            checkedAt,
          },
          silentErpContext: null,
          expectedAmountVnd: null,
          shouldEscalate: false,
        };
      }

      if (orderRes.status === 404) {
        return {
          finalVerdict: preserveFraudOr(
            ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
            input.aiVerdict,
            input.exifSuspicious,
          ),
          erpReceiptCrossCheck: {
            matchedOrderCode: null,
            expectedOrderTotalVnd: null,
            extractedAmountVnd,
            amountDeltaVnd: null,
            orderStatus: null,
            receiverVerified,
            matchStatus: ErpReceiptCrossCheckMatchStatus.ORDER_NOT_FOUND_OR_MISSING,
            reasonCode: 'ORDER_NOT_FOUND',
            checkedAt,
          },
          silentErpContext: null,
          expectedAmountVnd: null,
          shouldEscalate: false,
        };
      }

      if (!orderRes.ok) {
        if (orderRes.status >= 500 || orderRes.status === 0) {
          return this.buildErpUnavailableResult(
            extractedAmountVnd,
            receiverVerified,
            input.aiVerdict,
            input.exifSuspicious,
            checkedAt,
          );
        }
        return {
          finalVerdict: preserveFraudOr(
            ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
            input.aiVerdict,
            input.exifSuspicious,
          ),
          erpReceiptCrossCheck: {
            matchedOrderCode: null,
            expectedOrderTotalVnd: null,
            extractedAmountVnd,
            amountDeltaVnd: null,
            orderStatus: null,
            receiverVerified,
            matchStatus: ErpReceiptCrossCheckMatchStatus.UNVERIFIED_ORDER_OWNERSHIP,
            reasonCode: 'ORDER_OWNERSHIP_DENIED',
            checkedAt,
          },
          silentErpContext: null,
          expectedAmountVnd: null,
          shouldEscalate: false,
        };
      }

      const extracted = extractDataObject(orderRes.body) ?? {};
      const candidateOrderData = asRecord(extracted.order) ?? extracted;

      // Defense-in-depth ZERO-IDOR check even on HTTP 200
      const returnedOwnerId = normalizeOptionalString(
        candidateOrderData.userId ??
          candidateOrderData.user_id ??
          candidateOrderData.customerId ??
          candidateOrderData.customer_id,
      );
      if (returnedOwnerId && !timingSafeStringEqual(returnedOwnerId, input.user.sub)) {
        return {
          finalVerdict: ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT,
          erpReceiptCrossCheck: {
            matchedOrderCode: null,
            expectedOrderTotalVnd: null,
            extractedAmountVnd,
            amountDeltaVnd: null,
            orderStatus: null,
            receiverVerified,
            matchStatus: ErpReceiptCrossCheckMatchStatus.UNVERIFIED_ORDER_OWNERSHIP,
            reasonCode: 'CROSS_ACCOUNT_ORDER_CODE',
            checkedAt,
          },
          silentErpContext: null,
          expectedAmountVnd: null,
          shouldEscalate: false,
        };
      }

      orderData = candidateOrderData;
      verifiedBy = 'AUTHENTICATED_USER';
    } else {
      const rawGuestTokenHeader = input.req.headers[HTTP_HEADERS.GUEST_ORDER_TOKEN];
      const rawToken = Array.isArray(rawGuestTokenHeader)
        ? rawGuestTokenHeader[0]
        : rawGuestTokenHeader;
      const verifiedToken =
        this.guestOrderTokenService.verify(
          typeof rawToken === 'string' ? rawToken : null,
          {
            guestSessionId: input.guestSessionId,
            sessionId: input.sessionId,
            orderCode: candidateOrderCode,
          },
        ) ??
        null;
      if (
        !verifiedToken ||
        !timingSafeStringEqual(verifiedToken.ord, candidateOrderCode) ||
        !timingSafeStringEqual(verifiedToken.sub, input.guestSessionId) ||
        !timingSafeStringEqual(verifiedToken.sid, input.sessionId)
      ) {
        return {
          finalVerdict: preserveFraudOr(
            ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
            input.aiVerdict,
            input.exifSuspicious,
          ),
          erpReceiptCrossCheck: {
            matchedOrderCode: null,
            expectedOrderTotalVnd: null,
            extractedAmountVnd,
            amountDeltaVnd: null,
            orderStatus: null,
            receiverVerified,
            matchStatus: ErpReceiptCrossCheckMatchStatus.UNVERIFIED_ORDER_OWNERSHIP,
            reasonCode: 'GUEST_OTP_REQUIRED_FOR_ORDER',
            checkedAt,
          },
          silentErpContext: null,
          expectedAmountVnd: null,
          shouldEscalate: false,
        };
      }

      let einvoiceRes: ProxyResponseResult;
      try {
        einvoiceRes = await this.proxy.request({
          method: 'GET',
          url: `${this.config.orderRmaServiceUrl}/v1/orders/internal/${encodeURIComponent(candidateOrderCode)}/einvoice-payload`,
          correlationId: input.correlationId,
          timeoutMs: 4_000,
          extraHeaders: {
            'x-internal-secret': this.config.internalServiceSecret,
          },
        });
      } catch (err) {
        this.logger.warn(
          {
            sessionId: input.sessionId,
            correlationId: input.correlationId,
            err: err instanceof Error ? err.message : String(err),
          },
          'order-rma internal einvoice-payload lookup threw during guest receipt cross-check',
        );
        return this.buildErpUnavailableResult(
          extractedAmountVnd,
          receiverVerified,
          input.aiVerdict,
          input.exifSuspicious,
          checkedAt,
        );
      }

      if (einvoiceRes.status === 404) {
        return {
          finalVerdict: preserveFraudOr(
            ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
            input.aiVerdict,
            input.exifSuspicious,
          ),
          erpReceiptCrossCheck: {
            matchedOrderCode: null,
            expectedOrderTotalVnd: null,
            extractedAmountVnd,
            amountDeltaVnd: null,
            orderStatus: null,
            receiverVerified,
            matchStatus: ErpReceiptCrossCheckMatchStatus.ORDER_NOT_FOUND_OR_MISSING,
            reasonCode: 'ORDER_NOT_FOUND',
            checkedAt,
          },
          silentErpContext: null,
          expectedAmountVnd: null,
          shouldEscalate: false,
        };
      }

      if (!einvoiceRes.ok) {
        return this.buildErpUnavailableResult(
          extractedAmountVnd,
          receiverVerified,
          input.aiVerdict,
          input.exifSuspicious,
          checkedAt,
        );
      }

      const extracted = extractDataObject(einvoiceRes.body) ?? {};
      orderData = asRecord(extracted.order) ?? extracted;
      verifiedBy = 'GUEST_OTP_TOKEN';
    }

    // Ownership strictly verified! Now query payment-promo:4007 (non-fatal)
    const [sepaySettled, txSettled] = await Promise.allSettled([
      this.proxy.request({
        method: 'GET',
        url: `${this.config.paymentPromoServiceUrl}/v1/payments/sepay/status/${encodeURIComponent(candidateOrderCode)}`,
        correlationId: input.correlationId,
        timeoutMs: 4_000,
        extraHeaders: {
          'x-internal-secret': this.config.internalServiceSecret,
          'x-actor-roles': Role.ORDER_STAFF,
        },
      }),
      this.proxy.request({
        method: 'GET',
        url: `${this.config.paymentPromoServiceUrl}/v1/payments/transactions/${encodeURIComponent(candidateOrderCode)}`,
        correlationId: input.correlationId,
        timeoutMs: 4_000,
        extraHeaders: {
          'x-internal-secret': this.config.internalServiceSecret,
        },
      }),
    ]);

    const sepayRes = sepaySettled.status === 'fulfilled' ? sepaySettled.value : null;
    const txRes = txSettled.status === 'fulfilled' ? txSettled.value : null;
    const sepayData = sepayRes?.ok ? (extractDataObject(sepayRes.body) ?? {}) : {};
    const txRaw = txRes?.ok ? ((asRecord(txRes.body)?.data ?? txRes.body) as unknown) : null;
    const txItems: Record<string, unknown>[] = Array.isArray(txRaw)
      ? txRaw.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)))
      : asRecord(txRaw) && Array.isArray(asRecord(txRaw)?.items)
        ? (asRecord(txRaw)!.items as unknown[]).filter(
            (item): item is Record<string, unknown> => Boolean(asRecord(item)),
          )
        : [];

    const rawTotal = Number(
      orderData.grandTotalVnd ??
        orderData.totalAmountVnd ??
        orderData.grand_total_vnd ??
        orderData.totalVnd ??
        orderData.finalTotalVnd ??
        orderData.total_amount_vnd ??
        sepayData.amountVnd,
    );
    const expectedOrderTotalVnd =
      Number.isFinite(rawTotal) && rawTotal >= 0 ? Math.round(rawTotal) : null;

    const chargeTxs = txItems.filter(
      (tx) => String(tx.txType ?? tx.tx_type ?? 'CHARGE').toUpperCase() === 'CHARGE',
    );
    const settledChargeSum = chargeTxs.reduce((sum, tx) => {
      const st = String(tx.status ?? '').toUpperCase();
      if (
        st === 'PAID' ||
        st === 'SETTLED' ||
        st === 'SUCCEEDED' ||
        st === 'LATE_SUCCEEDED' ||
        st === 'REFUNDED'
      ) {
        const amt = Number(tx.amountVnd ?? tx.amount_vnd ?? 0);
        return sum + (Number.isFinite(amt) && amt > 0 ? Math.round(amt) : 0);
      }
      return sum;
    }, 0);

    const paidAmountVnd =
      settledChargeSum > 0
        ? settledChargeSum
        : sepayData.paid === true
          ? Math.max(0, Math.round(Number(sepayData.amountVnd ?? expectedOrderTotalVnd ?? 0) || 0))
          : 0;
    const discrepancyVnd =
      expectedOrderTotalVnd !== null ? paidAmountVnd - expectedOrderTotalVnd : null;

    const rawOrderStatus = orderData.status ?? orderData.orderStatus ?? orderData.order_status;
    const orderStatus =
      typeof rawOrderStatus === 'string' && rawOrderStatus.trim()
        ? rawOrderStatus.trim().toUpperCase()
        : null;

    const rawPaymentMethod =
      orderData.paymentMethod ?? orderData.payment_method ?? sepayData.provider ?? null;
    const paymentMethod =
      typeof rawPaymentMethod === 'string' && rawPaymentMethod.trim()
        ? rawPaymentMethod.trim().toUpperCase()
        : null;

    const latestChargeStatus =
      chargeTxs.length > 0 && typeof chargeTxs[0]?.status === 'string'
        ? chargeTxs[0].status.trim().toUpperCase()
        : null;
    const orderPaymentStatusRaw = orderData.paymentStatus ?? orderData.payment_status;
    const orderPaymentStatus =
      typeof orderPaymentStatusRaw === 'string' && orderPaymentStatusRaw.trim()
        ? orderPaymentStatusRaw.trim().toUpperCase()
        : null;
    const sepayStatusRaw =
      typeof sepayData.status === 'string' && sepayData.status.trim()
        ? sepayData.status.trim().toUpperCase()
        : null;

    const paymentStatus =
      sepayStatusRaw ??
      latestChargeStatus ??
      (sepayData.paid === true || paidAmountVnd > 0
        ? 'PAID'
        : orderPaymentStatus ?? (sepayRes?.ok || txRes?.ok ? 'UNPAID' : null));

    const isPaidStatus =
      paymentStatus === 'PAID' ||
      paymentStatus === 'SETTLED' ||
      paymentStatus === 'SUCCEEDED' ||
      paymentStatus === 'LATE_SUCCEEDED' ||
      sepayData.paid === true ||
      (expectedOrderTotalVnd !== null &&
        expectedOrderTotalVnd > 0 &&
        paidAmountVnd >= expectedOrderTotalVnd);
    const isCancelledOrLateRefund =
      orderStatus === 'CANCELLED' || orderStatus === 'LATE_PAYMENT_NEEDS_REFUND';
    const isLatePaymentNeedsRefund =
      orderStatus === 'LATE_PAYMENT_NEEDS_REFUND' || paymentStatus === 'LATE_SUCCEEDED';

    let erpVerificationStatus: ChatErpVerificationStatus = ChatErpVerificationStatus.UNVERIFIED;
    if (isPaidStatus && isCancelledOrLateRefund) {
      erpVerificationStatus = ChatErpVerificationStatus.PAID_BUT_CANCELLED;
    } else if (
      expectedOrderTotalVnd !== null &&
      expectedOrderTotalVnd > 0 &&
      paidAmountVnd > 0 &&
      paidAmountVnd !== expectedOrderTotalVnd
    ) {
      erpVerificationStatus = ChatErpVerificationStatus.AMOUNT_MISMATCH;
    } else if (isPaidStatus && orderStatus && !isCancelledOrLateRefund) {
      erpVerificationStatus = ChatErpVerificationStatus.MATCHED_OK;
    }

    const silentErpContext: ChatSilentErpContext = {
      orderCode: candidateOrderCode,
      orderStatus,
      paymentMethod,
      paymentStatus,
      orderTotalVnd: expectedOrderTotalVnd,
      paidAmountVnd,
      discrepancyVnd,
      isLatePaymentNeedsRefund,
      sepaySyncedNow: Boolean(sepayData.sepaySyncedNow),
      erpVerificationStatus,
      verifiedBy,
    };

    // 5. Timestamp Stale Check, Amount Reconciliation & TxRef Claim
    const receiptTimestampMs = parseReceiptTimestampMs(
      input.receiptExtraction?.transactionTimestampText,
    );
    const orderCreatedRaw =
      orderData.createdAt ?? orderData.created_at ?? orderData.placedAt ?? orderData.placed_at;
    const orderCreatedMs =
      typeof orderCreatedRaw === 'string' || typeof orderCreatedRaw === 'number'
        ? Date.parse(String(orderCreatedRaw))
        : Number.NaN;

    if (
      receiptTimestampMs !== null &&
      Number.isFinite(orderCreatedMs) &&
      orderCreatedMs - receiptTimestampMs > STALE_RECEIPT_THRESHOLD_MS
    ) {
      return {
        finalVerdict: ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT,
        erpReceiptCrossCheck: {
          matchedOrderCode: candidateOrderCode,
          expectedOrderTotalVnd,
          extractedAmountVnd,
          amountDeltaVnd:
            extractedAmountVnd !== null && expectedOrderTotalVnd !== null
              ? extractedAmountVnd - expectedOrderTotalVnd
              : null,
          orderStatus,
          receiverVerified,
          matchStatus: ErpReceiptCrossCheckMatchStatus.STALE_RECEIPT,
          reasonCode: 'RECEIPT_OLDER_THAN_ORDER',
          checkedAt,
        },
        silentErpContext,
        expectedAmountVnd: expectedOrderTotalVnd,
        shouldEscalate: false,
      };
    }

    // Missing extracted amount -> AMBIGUOUS_RECEIPT (or preserve AI fraud verdict)
    if (extractedAmountVnd === null || extractedAmountVnd <= 0) {
      return {
        finalVerdict: preserveFraudOr(
          ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
          input.aiVerdict,
          input.exifSuspicious,
        ),
        erpReceiptCrossCheck: {
          matchedOrderCode: candidateOrderCode,
          expectedOrderTotalVnd,
          extractedAmountVnd,
          amountDeltaVnd: null,
          orderStatus,
          receiverVerified,
          matchStatus: ErpReceiptCrossCheckMatchStatus.NOT_APPLICABLE,
          reasonCode: 'MISSING_EXTRACTED_AMOUNT',
          checkedAt,
        },
        silentErpContext,
        expectedAmountVnd: expectedOrderTotalVnd,
        shouldEscalate: false,
      };
    }

    if (expectedOrderTotalVnd === null || expectedOrderTotalVnd <= 0) {
      return {
        finalVerdict: preserveFraudOr(
          ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
          input.aiVerdict,
          input.exifSuspicious,
        ),
        erpReceiptCrossCheck: {
          matchedOrderCode: candidateOrderCode,
          expectedOrderTotalVnd: null,
          extractedAmountVnd,
          amountDeltaVnd: null,
          orderStatus,
          receiverVerified,
          matchStatus: ErpReceiptCrossCheckMatchStatus.ERP_UNAVAILABLE,
          reasonCode: 'ORDER_TOTAL_UNAVAILABLE',
          checkedAt,
        },
        silentErpContext,
        expectedAmountVnd: null,
        shouldEscalate: false,
      };
    }

    const amountDeltaVnd = extractedAmountVnd - expectedOrderTotalVnd;
    const isPaymentAlreadyPaid =
      paymentStatus === 'PAID' ||
      paymentStatus === 'SETTLED' ||
      paymentStatus === 'SUCCEEDED' ||
      sepayData.paid === true;

    // ALREADY_PAID_IN_ERP (order already paid & actively progressing — NOT cancelled/late-refund)
    if (
      isPaymentAlreadyPaid &&
      orderStatus !== null &&
      PAID_ACTIVE_ORDER_STATUSES.has(orderStatus)
    ) {
      return {
        finalVerdict: preserveFraudOr(
          ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH,
          input.aiVerdict,
          input.exifSuspicious,
        ),
        erpReceiptCrossCheck: {
          matchedOrderCode: candidateOrderCode,
          expectedOrderTotalVnd,
          extractedAmountVnd,
          amountDeltaVnd,
          orderStatus,
          receiverVerified,
          matchStatus: ErpReceiptCrossCheckMatchStatus.ALREADY_PAID_IN_ERP,
          reasonCode: 'ORDER_ALREADY_PAID_NO_ESC_NEEDED',
          checkedAt,
        },
        silentErpContext,
        expectedAmountVnd: expectedOrderTotalVnd,
        shouldEscalate: false,
      };
    }

    const toleranceVnd =
      this.config.receiptAmountToleranceVnd ?? DEFAULT_RECEIPT_AMOUNT_TOLERANCE_VND;

    if (Math.abs(amountDeltaVnd) <= toleranceVnd) {
      const fraudFromAi = isFraudAiVerdict(input.aiVerdict, input.exifSuspicious);

      // Do not blindly upgrade an ambiguous incomplete screenshot to VERIFIED_RECEIPT_MATCH
      if (!fraudFromAi && input.aiVerdict === ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT) {
        return {
          finalVerdict: ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
          erpReceiptCrossCheck: {
            matchedOrderCode: candidateOrderCode,
            expectedOrderTotalVnd,
            extractedAmountVnd,
            amountDeltaVnd,
            orderStatus,
            receiverVerified,
            matchStatus: ErpReceiptCrossCheckMatchStatus.NOT_APPLICABLE,
            reasonCode: 'AMBIGUOUS_RECEIPT_MISSING_FIELDS',
            checkedAt,
          },
          silentErpContext,
          expectedAmountVnd: expectedOrderTotalVnd,
          shouldEscalate: false,
        };
      }

      // Claim transactionRef atomically to prevent cross-order / cross-actor replay
      if (!fraudFromAi && txRefKey) {
        const claimConflict = await this.claimTxRefAtomic(txRefKey, {
          orderCode: candidateOrderCode,
          actorKeyHash: input.actorKeyHash,
          recordedAt: checkedAt,
        });
        if (claimConflict) {
          return {
            finalVerdict: ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT,
            erpReceiptCrossCheck: {
              matchedOrderCode: null,
              expectedOrderTotalVnd: null,
              extractedAmountVnd,
              amountDeltaVnd: null,
              orderStatus: null,
              receiverVerified,
              matchStatus: ErpReceiptCrossCheckMatchStatus.DUPLICATE_TX_REF,
              reasonCode: 'DUPLICATE_TX_REF_ACROSS_ORDERS',
              checkedAt,
            },
            silentErpContext: null,
            expectedAmountVnd: null,
            shouldEscalate: false,
          };
        }
      }

      const finalVerdict = fraudFromAi
        ? preserveFraudOr(
            ReceiptForensicsVerdict.EXIF_SUSPICIOUS,
            input.aiVerdict,
            input.exifSuspicious,
          )
        : ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH;

      return {
        finalVerdict,
        erpReceiptCrossCheck: {
          matchedOrderCode: candidateOrderCode,
          expectedOrderTotalVnd,
          extractedAmountVnd,
          amountDeltaVnd,
          orderStatus,
          receiverVerified,
          matchStatus: ErpReceiptCrossCheckMatchStatus.EXACT_MATCH,
          reasonCode: fraudFromAi ? String(finalVerdict) : 'VERIFIED_EXACT_MATCH',
          checkedAt,
        },
        silentErpContext,
        expectedAmountVnd: expectedOrderTotalVnd,
        shouldEscalate: !fraudFromAi,
      };
    }

    // Amount discrepancy beyond tolerance
    return {
      finalVerdict: preserveFraudOr(
        ReceiptForensicsVerdict.AMOUNT_MISMATCH,
        input.aiVerdict,
        input.exifSuspicious,
      ),
      erpReceiptCrossCheck: {
        matchedOrderCode: candidateOrderCode,
        expectedOrderTotalVnd,
        extractedAmountVnd,
        amountDeltaVnd,
        orderStatus,
        receiverVerified,
        matchStatus: ErpReceiptCrossCheckMatchStatus.AMOUNT_DISCREPANCY,
        reasonCode: 'RECEIPT_AMOUNT_MISMATCH',
        checkedAt,
      },
      silentErpContext,
      expectedAmountVnd: expectedOrderTotalVnd,
      shouldEscalate: false,
    };
  }

  private async resolveDashlessReference(
    queries: readonly string[],
    correlationId: string,
  ): Promise<{ orderCode: string; customerId: string | null } | null> {
    const uniqueQueries = Array.from(
      new Set(queries.map((q) => q.trim()).filter((q) => q.length >= 6)),
    ).slice(0, 4);

    for (const q of uniqueQueries) {
      const preferReceipt = /^BL/i.test(q);
      const tryOrder = async (): Promise<{ orderCode: string; customerId: string | null } | null> => {
        try {
          const res = await this.proxy.request({
            method: 'GET',
            url: `${this.config.orderRmaServiceUrl}/internal/orders/resolve-reference?query=${encodeURIComponent(q)}`,
            correlationId,
            timeoutMs: 3_500,
            extraHeaders: {
              'x-internal-secret': this.config.internalServiceSecret,
              'x-correlation-id': correlationId,
            },
          });
          if (!res.ok) return null;
          const data = extractDataObject(res.body);
          const orderCode = normalizeOptionalOrderCode(data?.orderCode ?? data?.order_code);
          if (data?.matched === true && orderCode) {
            return {
              orderCode,
              customerId: normalizeOptionalString(
                data.customerId ?? data.customer_id ?? data.userId ?? data.user_id,
              ),
            };
          }
        } catch {
          // Non-fatal fallback
        }
        return null;
      };

      const tryReceipt = async (): Promise<{ orderCode: string; customerId: string | null } | null> => {
        try {
          const res = await this.proxy.request({
            method: 'GET',
            url: `${this.config.paymentPromoServiceUrl}/v1/receipts/internal/resolve-reference?query=${encodeURIComponent(q)}`,
            correlationId,
            timeoutMs: 3_500,
            extraHeaders: {
              'x-internal-secret': this.config.internalServiceSecret,
              'x-correlation-id': correlationId,
            },
          });
          if (!res.ok) return null;
          const data = extractDataObject(res.body);
          const orderCode = normalizeOptionalOrderCode(data?.orderCode ?? data?.order_code);
          if (data?.matched === true && orderCode) {
            return {
              orderCode,
              customerId: normalizeOptionalString(
                data.customerId ?? data.customer_id ?? data.userId ?? data.user_id,
              ),
            };
          }
        } catch {
          // Non-fatal fallback
        }
        return null;
      };

      const found = preferReceipt
        ? ((await tryReceipt()) ?? (await tryOrder()))
        : ((await tryOrder()) ?? (await tryReceipt()));
      if (found) {
        return found;
      }
    }

    return null;
  }

  private buildErpUnavailableResult(
    extractedAmountVnd: number | null,
    receiverVerified: boolean | null,
    aiVerdict: ReceiptForensicsVerdict | undefined,
    exifSuspicious: boolean | undefined,
    checkedAt: string,
  ): BankReceiptCrossCheckResult {
    return {
      finalVerdict: preserveFraudOr(
        ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT,
        aiVerdict,
        exifSuspicious,
      ),
      erpReceiptCrossCheck: {
        matchedOrderCode: null,
        expectedOrderTotalVnd: null,
        extractedAmountVnd,
        amountDeltaVnd: null,
        orderStatus: null,
        receiverVerified,
        matchStatus: ErpReceiptCrossCheckMatchStatus.ERP_UNAVAILABLE,
        reasonCode: 'ERP_UPSTREAM_UNAVAILABLE',
        checkedAt,
      },
      silentErpContext: null,
      expectedAmountVnd: null,
      shouldEscalate: false,
    };
  }

  private async readTxRefClaim(txRefKey: string): Promise<StoredTxRefClaim | null> {
    const now = Date.now();
    if (typeof this.redis?.getSafe === 'function') {
      const raw = await this.redis.getSafe(txRefKey);
      if (raw) {
        const parsed = this.parseStoredTxRefClaim(raw, now);
        if (parsed) {
          return parsed;
        }
      }
    }
    const local = this.fallbackTxRefClaims.get(txRefKey);
    if (!local) {
      return null;
    }
    if (typeof local.expiresAtMs === 'number' && local.expiresAtMs <= now) {
      this.fallbackTxRefClaims.delete(txRefKey);
      return null;
    }
    return local;
  }

  /**
   * Returns `true` if a conflicting claim for a different order/actor already exists.
   */
  private async claimTxRefAtomic(
    txRefKey: string,
    claim: { orderCode: string; actorKeyHash: string; recordedAt: string },
  ): Promise<boolean> {
    const now = Date.now();
    const record: StoredTxRefClaim = {
      ...claim,
      expiresAtMs: now + TX_REF_CLAIM_TTL_SECONDS * 1000,
    };
    const serialized = JSON.stringify(record);

    if (typeof this.redis?.setNxWithTtlSafe === 'function') {
      const acquired = await this.redis.setNxWithTtlSafe(
        txRefKey,
        serialized,
        TX_REF_CLAIM_TTL_SECONDS,
      );
      if (acquired === true) {
        this.fallbackTxRefClaims.delete(txRefKey);
        return false;
      }
      if (acquired === false) {
        const existing = await this.readTxRefClaim(txRefKey);
        if (
          existing &&
          (existing.orderCode !== claim.orderCode ||
            existing.actorKeyHash !== claim.actorKeyHash)
        ) {
          return true;
        }
        return false;
      }
    }

    // Fallback: atomic in-memory check-and-set + best-effort Redis setSafe
    const existingLocal = this.fallbackTxRefClaims.get(txRefKey);
    if (
      existingLocal &&
      (typeof existingLocal.expiresAtMs !== 'number' || existingLocal.expiresAtMs > now)
    ) {
      if (
        existingLocal.orderCode !== claim.orderCode ||
        existingLocal.actorKeyHash !== claim.actorKeyHash
      ) {
        return true;
      }
      return false;
    }

    boundedMapSet(
      this.fallbackTxRefClaims,
      txRefKey,
      record,
      5_000,
      (entry) => typeof entry.expiresAtMs === 'number' && entry.expiresAtMs <= now,
    );
    if (typeof this.redis?.setSafe === 'function') {
      await this.redis.setSafe(txRefKey, serialized, TX_REF_CLAIM_TTL_SECONDS);
    }
    return false;
  }

  private parseStoredTxRefClaim(raw: string, nowMs: number): StoredTxRefClaim | null {
    try {
      const parsed = JSON.parse(raw) as Partial<StoredTxRefClaim>;
      if (
        !parsed ||
        typeof parsed.orderCode !== 'string' ||
        typeof parsed.actorKeyHash !== 'string' ||
        typeof parsed.recordedAt !== 'string'
      ) {
        return null;
      }
      if (typeof parsed.expiresAtMs === 'number' && parsed.expiresAtMs <= nowMs) {
        return null;
      }
      return {
        orderCode: parsed.orderCode,
        actorKeyHash: parsed.actorKeyHash,
        recordedAt: parsed.recordedAt,
        expiresAtMs: parsed.expiresAtMs,
      };
    } catch {
      return null;
    }
  }
}
