import { HttpStatus } from '@nestjs/common';
import {
  asRecord,
  boundedMapSet,
  CHAT_PRIVATE_DOCUMENTS_BUCKET,
  ChatChannel,
  ChatMessageVisibility,
  ChatProofViewLevel,
  createApiErrorResponse,
  createApiResponse,
  CryptoShredSessionRequestSchema,
  CustomerOrderMentionItemSchema,
  ErrorCode,
  EXTERNAL_MARKETPLACE_PLATFORMS,
  extractExternalMarketplaceOrderSns,
  extractPurchaseReferences,
  normalizeOmnichannelPlatform,
  normalizeVerifiedOrderProofContext,
  Role,
  WhisperAiAssistRequestSchema,
  WhisperOrderSnapshotCardSchema,
  type CryptoShredSessionResponse,
  type CustomerOrderMentionItem,
  type JwtAccessPayload,
  type MentionableOrdersResponse,
  type WhisperOrderSnapshotCard,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag, type Logger } from '@atelier/observability';
import type { Request, Response } from 'express';
import type { HttpProxyService } from '../common/http-proxy.service';
import {
  projectChatProofAndOrderByRole,
  SAFE_CHAT_ORIGINAL_PROOF_OBJECT_KEY_RE,
} from '../common/pii-projection';
import type { BffRedisService } from '../common/redis.service';
import { redactBffLayer5Fields } from '../common/sanitize';
import type { BffConfig } from '../config/env';
import {
  isOrderStaffStorefrontOnly,
  type RealtimeGateway,
  type RootRealtimeGateway,
} from '../realtime/realtime.gateway';
import type { AuditLoggerService } from '../security/audit-logger.service';
import {
  buildMentionableOrdersResponse,
  computeWhisperOrderReturnEligibility,
  extractMentionedOrderCodesFromPrompt,
  extractOrderRecordsFromProxyBody,
  extractPrimaryReceiptNumber,
  extractSessionMentionContext,
  MentionableOrdersLruCache,
} from './whisper-mentionable-orders.helper';

const ORDER_PROOF_AUDIT_DEBOUNCE_SECONDS = 300;
export const SAFE_CHAT_RECEIPT_OBJECT_KEY_RE =
  /^(?:chat-receipts|chat-proofs\/redacted)\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\.(?:png|webp)$/;

export function extractDataObject(body: unknown): Record<string, unknown> | null {
  const root = asRecord(body);
  if (!root) return null;
  return asRecord(root.data) ?? root;
}

export function extractSessionChannel(body: unknown): string | null {
  const dataObj = extractDataObject(body);
  if (!dataObj) return null;
  const nestedSession = asRecord(dataObj.session);
  const rawChannel = nestedSession?.channel ?? dataObj.channel;
  if (typeof rawChannel === 'string' && rawChannel.trim().length > 0) {
    return rawChannel.trim().toUpperCase();
  }
  return null;
}

export function extractSessionOwnerUserId(body: unknown): string | null {
  const dataObj = extractDataObject(body);
  if (!dataObj) return null;
  const nestedSession = asRecord(dataObj.session);
  const rawOwner =
    nestedSession?.userId ??
    nestedSession?.user_id ??
    nestedSession?.ownerUserId ??
    nestedSession?.owner_user_id ??
    dataObj.userId ??
    dataObj.user_id ??
    dataObj.ownerUserId;
  if (typeof rawOwner === 'string' && rawOwner.trim().length > 0) {
    return rawOwner.trim();
  }
  return null;
}

export function isSuperAdminWithVerifiedMfa(user: JwtAccessPayload): boolean {
  return user.roles.includes(Role.SUPER_ADMIN) && user.mfaVerified === true;
}

export function filterOutAdminMcpFromSessionsPayload<T>(payload: T): T {
  const root = asRecord(payload);
  if (!root) return payload;

  const filterListContainer = (container: Record<string, unknown>): Record<string, unknown> => {
    const removedIds = new Set<string>();
    let removedFallbackCount = 0;
    let removedEscalated = 0;
    const removedEscalatedIds = new Set<string>();

    const filterArr = (arr: unknown): unknown => {
      if (!Array.isArray(arr)) return arr;
      return arr.filter((entry) => {
        const rec = asRecord(entry);
        if (!rec) return true;
        const ch = String(rec.channel ?? '').trim().toUpperCase();
        if (ch !== ChatChannel.ADMIN_MCP) return true;
        const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : null;
        if (id) {
          removedIds.add(id);
        } else {
          removedFallbackCount += 1;
        }
        if (String(rec.status ?? '').trim().toUpperCase() === 'ESCALATED_TO_HUMAN') {
          if (id) {
            if (!removedEscalatedIds.has(id)) {
              removedEscalatedIds.add(id);
              removedEscalated += 1;
            }
          } else {
            removedEscalated += 1;
          }
        }
        return false;
      });
    };

    const next: Record<string, unknown> = { ...container };
    if (Array.isArray(next.sessions)) {
      next.sessions = filterArr(next.sessions);
    }
    if (Array.isArray(next.items)) {
      next.items = filterArr(next.items);
    }
    const removedTotal = removedIds.size + removedFallbackCount;
    if (removedTotal > 0 && typeof next.total === 'number' && Number.isFinite(next.total)) {
      next.total = Math.max(0, next.total - removedTotal);
    }
    if (
      removedEscalated > 0 &&
      typeof next.escalatedCount === 'number' &&
      Number.isFinite(next.escalatedCount)
    ) {
      next.escalatedCount = Math.max(0, next.escalatedCount - removedEscalated);
    }
    return next;
  };

  const dataRec = asRecord(root.data);
  if (dataRec) {
    return { ...root, data: filterListContainer(dataRec) } as unknown as T;
  }
  return filterListContainer(root) as unknown as T;
}

function isSafeExternalOrderSnToken(rawToken: string): boolean {
  const cleaned = rawToken.trim().replace(/^#+/, '').toUpperCase();
  if (cleaned.length < 6 || cleaned.length > 32) {
    return false;
  }
  if (
    /^(?:ORD|AT|TX|BL)(?:[-_]|20\d{2}|EX)/.test(cleaned) ||
    /^[1-6][CK]\d{2}[A-Z]{2,3}\d+/.test(cleaned)
  ) {
    return false;
  }
  if (/^(?:SHP|TTS|ZLO|ZOA|FBM)[-_][A-Z0-9-]{3,26}$/.test(cleaned) && /\d/.test(cleaned)) {
    return true;
  }
  if (/^\d+$/.test(cleaned)) {
    return (
      cleaned.length >= 17 &&
      cleaned.length <= 20 &&
      !cleaned.startsWith('0') &&
      !cleaned.startsWith('84')
    );
  }
  if (cleaned.length < 8 || cleaned.length > 26) {
    return false;
  }
  const hasLetter = /[A-Z]/.test(cleaned);
  const digitCount = (cleaned.match(/\d/g) ?? []).length;
  return hasLetter && digitCount >= 2 && /^[A-Z0-9][A-Z0-9_-]*$/.test(cleaned);
}

export function extractWhisperExternalOrderReferences(
  promptText: string,
  explicitCodes?: readonly string[] | null,
): string[] {
  const results: string[] = [];
  const pushUnique = (raw: unknown): void => {
    if (typeof raw !== 'string') return;
    const cleaned = raw.trim().replace(/^#+/, '').trim().toUpperCase();
    if (!cleaned || results.length >= 8) return;
    if (isSafeExternalOrderSnToken(cleaned) && !results.includes(cleaned)) {
      results.push(cleaned);
    }
  };

  if (Array.isArray(explicitCodes)) {
    for (const code of explicitCodes) {
      pushUnique(code);
    }
  }

  if (typeof promptText === 'string' && promptText.trim().length > 0) {
    const refs = extractPurchaseReferences(promptText);
    for (const extSn of refs.externalOrderSns ?? []) {
      pushUnique(extSn);
    }
    for (const extSn of extractExternalMarketplaceOrderSns(promptText)) {
      pushUnique(extSn);
    }

    const hashMentionRe = /#([A-Z0-9][A-Z0-9_-]{5,31})\b/gi;
    let match: RegExpExecArray | null = hashMentionRe.exec(promptText);
    while (match !== null) {
      pushUnique(match[1]);
      match = hashMentionRe.exec(promptText);
    }

    const contextualOrderCueRe =
      /(?:đ[oơ]n(?:\s*h[aà]ng)?|m[aã]\s*đ[oơ]n|order(?:\s*sn|\s*id|\s*code)?|\bsn\b)\s*[:#=-]?\s*#?([A-Z0-9][A-Z0-9_-]{7,27})(?![A-Z0-9])/giu;
    match = contextualOrderCueRe.exec(promptText);
    while (match !== null) {
      pushUnique(match[1]);
      match = contextualOrderCueRe.exec(promptText);
    }

    const shopeeDateSnRe =
      /(?<![A-Z0-9_-])(2\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])[A-Z0-9]{4,16})(?![A-Z0-9])/gi;
    match = shopeeDateSnRe.exec(promptText);
    while (match !== null) {
      if (match[1] && /[A-Z]/i.test(match[1])) {
        pushUnique(match[1]);
      }
      match = shopeeDateSnRe.exec(promptText);
    }

    const tiktokSnowflakeRe = /(?<![A-Z0-9_-])([1-9]\d{16,19})(?![A-Z0-9])/g;
    match = tiktokSnowflakeRe.exec(promptText);
    while (match !== null) {
      if (match[1] && !match[1].startsWith('84')) {
        pushUnique(match[1]);
      }
      match = tiktokSnowflakeRe.exec(promptText);
    }
  }

  return results;
}

interface SessionExternalMarketplaceContext {
  sourcePlatform: string | null;
  sessionExternalOrderSn: string | null;
  externalBuyerHash: string | null;
  externalOrderReferences: string[];
}

function extractSessionExternalMarketplaceContext(
  sessionBody: unknown,
): SessionExternalMarketplaceContext {
  const dataObj = extractDataObject(sessionBody);
  if (!dataObj) {
    return {
      sourcePlatform: null,
      sessionExternalOrderSn: null,
      externalBuyerHash: null,
      externalOrderReferences: [],
    };
  }

  const sessionObj = asRecord(dataObj.session) ?? dataObj;
  const handoverObj = asRecord(sessionObj.handoverSummary);
  const verifiedCtx =
    asRecord(dataObj.verifiedOrderContext) ??
    asRecord(sessionObj.verifiedOrderContext) ??
    asRecord(handoverObj?.verifiedOrderContext);
  const orderDossier =
    asRecord(dataObj.orderDossier) ?? asRecord(sessionObj.orderDossier);

  const pickNonEmptyStr = (...vals: unknown[]): string | null => {
    for (const v of vals) {
      if (typeof v === 'string' && v.trim().length > 0) {
        return v.trim();
      }
    }
    return null;
  };

  const rawPlatform = pickNonEmptyStr(
    sessionObj.sourcePlatform,
    sessionObj.source_platform,
    dataObj.sourcePlatform,
    dataObj.source_platform,
  );
  let sourcePlatform: string | null = null;
  if (rawPlatform) {
    const normalized = normalizeOmnichannelPlatform(rawPlatform);
    if (
      (EXTERNAL_MARKETPLACE_PLATFORMS as readonly string[]).includes(normalized) ||
      rawPlatform.toUpperCase() === 'WEB_STOREFRONT'
    ) {
      sourcePlatform = normalized;
    }
  }

  const rawExternalSn = pickNonEmptyStr(
    sessionObj.externalOrderSn,
    sessionObj.external_order_sn,
    dataObj.externalOrderSn,
    dataObj.external_order_sn,
    handoverObj?.externalOrderSn,
    verifiedCtx?.externalOrderSn,
    orderDossier?.externalOrderSn,
  );
  const sessionExternalOrderSn = rawExternalSn
    ? rawExternalSn.replace(/^#+/, '').trim().toUpperCase()
    : null;

  const externalBuyerHash = pickNonEmptyStr(
    sessionObj.externalBuyerHash,
    sessionObj.external_buyer_hash,
    dataObj.externalBuyerHash,
    dataObj.external_buyer_hash,
  );

  const externalOrderReferences: string[] = [];
  const pushRef = (candidate: string | null | undefined): void => {
    if (!candidate) return;
    const cleaned = candidate.replace(/^#+/, '').trim().toUpperCase();
    if (cleaned.length >= 3 && !externalOrderReferences.includes(cleaned) && externalOrderReferences.length < 6) {
      externalOrderReferences.push(cleaned);
    }
  };

  pushRef(sessionExternalOrderSn);
  pushRef(pickNonEmptyStr(verifiedCtx?.externalOrderSn, orderDossier?.externalOrderSn));

  if (Array.isArray(dataObj.messages)) {
    for (let idx = dataObj.messages.length - 1; idx >= 0 && externalOrderReferences.length < 6; idx -= 1) {
      const msg = asRecord(dataObj.messages[idx]);
      const text = typeof msg?.contentRedacted === 'string' ? msg.contentRedacted : '';
      if (!text) continue;
      for (const extractedRef of extractWhisperExternalOrderReferences(text)) {
        pushRef(extractedRef);
      }
    }
  }

  return {
    sourcePlatform,
    sessionExternalOrderSn,
    externalBuyerHash,
    externalOrderReferences,
  };
}

function doesRawOrderMatchReference(
  order: Record<string, unknown>,
  reference: string,
): boolean {
  const cleanRef = reference.trim().replace(/^#+/, '').toUpperCase();
  if (!cleanRef) return false;
  const orderCode =
    typeof order.orderCode === 'string'
      ? order.orderCode.trim().toUpperCase()
      : typeof order.order_code === 'string'
        ? order.order_code.trim().toUpperCase()
        : '';
  const externalSn =
    typeof order.externalOrderSn === 'string'
      ? order.externalOrderSn.trim().toUpperCase()
      : typeof order.external_order_sn === 'string'
        ? order.external_order_sn.trim().toUpperCase()
        : '';
  if (orderCode === cleanRef || externalSn === cleanRef) {
    return true;
  }
  const prefixMatch = /^(?:SHP|TTS|ZLO|ZOA|FBM)-(.+)$/i.exec(cleanRef);
  if (prefixMatch && prefixMatch[1] && externalSn === prefixMatch[1].trim().toUpperCase()) {
    return true;
  }
  return false;
}

function buildWhisperSnapshotCardFromRawOrder(
  rawOrder: Record<string, unknown>,
  options?: {
    receiptNumber?: string | null;
    loyaltyTier?: string | null;
    fallbackSourcePlatform?: string | null;
    nowMs?: number;
  },
): WhisperOrderSnapshotCard | null {
  const pickStr = (...vals: unknown[]): string | null => {
    for (const v of vals) {
      if (typeof v === 'string' && v.trim().length > 0) {
        return v.trim();
      }
    }
    return null;
  };
  const pickNum = (...vals: unknown[]): number | null => {
    for (const v of vals) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
        return Math.round(v);
      }
      if (typeof v === 'string' && v.trim().length > 0 && Number.isFinite(Number(v)) && Number(v) >= 0) {
        return Math.round(Number(v));
      }
    }
    return null;
  };
  const pickIso = (...vals: unknown[]): string | null => {
    for (const v of vals) {
      if (v instanceof Date && Number.isFinite(v.getTime())) {
        return v.toISOString();
      }
      if (typeof v === 'string' && v.trim().length > 0) {
        const parsed = Date.parse(v.trim());
        if (Number.isFinite(parsed)) {
          return new Date(parsed).toISOString();
        }
      }
    }
    return null;
  };

  const orderCode = pickStr(rawOrder.orderCode, rawOrder.order_code)?.toUpperCase();
  if (!orderCode) {
    return null;
  }

  const orderStatus =
    pickStr(rawOrder.status, rawOrder.orderStatus, rawOrder.order_status)?.toUpperCase() ??
    'UNKNOWN';
  const createdAt = pickIso(rawOrder.createdAt, rawOrder.created_at);
  const paidAt = pickIso(rawOrder.paidAt, rawOrder.paid_at);
  const deliveredAt = pickIso(
    rawOrder.deliveredAt,
    rawOrder.delivered_at,
    rawOrder.completedAt,
    rawOrder.completed_at,
  );
  const paymentMethod = pickStr(rawOrder.paymentMethod, rawOrder.payment_method)?.toUpperCase() ?? null;
  const explicitPaymentStatus = pickStr(rawOrder.paymentStatus, rawOrder.payment_status)?.toUpperCase();
  const paymentStatus =
    explicitPaymentStatus ??
    (paidAt
      ? 'PAID'
      : orderStatus === 'DELIVERED' || orderStatus === 'COMPLETED'
        ? 'PAID'
        : paymentMethod === 'COD'
          ? 'COD_PENDING'
          : null);

  const loyaltyTier =
    pickStr(rawOrder.loyaltyTier, rawOrder.loyalty_tier, options?.loyaltyTier)?.toUpperCase() ??
    null;
  const eligibility = computeWhisperOrderReturnEligibility({
    status: orderStatus,
    deliveredAt,
    loyaltyTier,
    nowMs: options?.nowMs,
  });

  const totalVnd = pickNum(
    rawOrder.grandTotalVnd,
    rawOrder.totalAmountVnd,
    rawOrder.totalVnd,
    rawOrder.grand_total_vnd,
    rawOrder.total_amount_vnd,
  );

  const addrObj = asRecord(
    rawOrder.shippingAddress ?? rawOrder.shipping_address ?? rawOrder.shipping_address_jsonb,
  );
  const shippingAddress =
    pickStr(rawOrder.shippingAddress, rawOrder.shipping_address, rawOrder.recipientAddress) ??
    (addrObj
      ? [
          pickStr(addrObj.streetLine, addrObj.street, addrObj.addressLine, addrObj.detail),
          pickStr(addrObj.wardName, addrObj.ward),
          pickStr(addrObj.districtName, addrObj.district),
          pickStr(addrObj.provinceName, addrObj.province, addrObj.city),
        ]
          .filter(Boolean)
          .join(', ') || null
      : null);

  const customerName = pickStr(
    rawOrder.customerName,
    rawOrder.customer_name,
    rawOrder.buyerName,
    rawOrder.recipientName,
    addrObj?.recipientName,
  );
  const customerPhone = pickStr(
    rawOrder.customerPhone,
    rawOrder.customer_phone,
    rawOrder.buyerPhone,
    rawOrder.recipientPhone,
    addrObj?.phone,
  );

  const orderChannel =
    pickStr(rawOrder.orderChannel, rawOrder.order_channel)?.toUpperCase() ??
    (options?.fallbackSourcePlatform &&
    (EXTERNAL_MARKETPLACE_PLATFORMS as readonly string[]).includes(
      options.fallbackSourcePlatform,
    )
      ? options.fallbackSourcePlatform
      : null);
  const externalOrderSn = pickStr(rawOrder.externalOrderSn, rawOrder.external_order_sn);

  const itemsSummary: string[] = [];
  if (Array.isArray(rawOrder.items)) {
    for (const entry of rawOrder.items.slice(0, 20)) {
      const item = asRecord(entry);
      if (!item) continue;
      const pName = pickStr(item.productName, item.product_name, item.itemName, item.name);
      if (!pName) continue;
      const color = pickStr(item.colorName, item.color_name, item.color);
      const size = pickStr(item.sizeCode, item.size_code, item.size);
      const qty = pickNum(item.qty, item.quantity) ?? 1;
      const attrs = [color ? `Màu ${color}` : null, size ? `Size ${size}` : null, `SL ${qty}`]
        .filter(Boolean)
        .join(' · ');
      itemsSummary.push((attrs ? `${pName} (${attrs})` : pName).slice(0, 240));
    }
  } else {
    const primaryItemName = pickStr(
      rawOrder.primaryItemName,
      rawOrder.primary_item_name,
      rawOrder.productName,
    );
    if (primaryItemName) {
      itemsSummary.push(primaryItemName.slice(0, 240));
    }
  }

  return WhisperOrderSnapshotCardSchema.parse({
    orderCode,
    orderStatus,
    paymentStatus,
    paymentMethod,
    totalVnd,
    createdAt,
    paidAt,
    deliveredAt,
    daysSinceDelivery: eligibility.daysSinceDelivery,
    receiptNumber:
      options?.receiptNumber ??
      pickStr(rawOrder.receiptNumber, rawOrder.receipt_number) ??
      null,
    einvoiceNumber: pickStr(rawOrder.einvoiceNumber, rawOrder.einvoice_number) ?? null,
    isFlashSaleOrFinalSale: false,
    existingRmaCount: 0,
    existingRmaStatus: null,
    loyaltyTier,
    customerName,
    customerPhone,
    shippingAddress,
    ...(orderChannel ? { orderChannel } : {}),
    ...(externalOrderSn ? { externalOrderSn } : {}),
    itemsSummary,
  });
}

export interface AdminChatbotDossierContext {
  config: BffConfig;
  proxy: HttpProxyService;
  redis: BffRedisService;
  audit: AuditLoggerService;
  logger: Logger;
  realtimeGateway: RealtimeGateway;
  rootRealtimeGateway: RootRealtimeGateway;
  mentionableOrdersCache: MentionableOrdersLruCache<MentionableOrdersResponse>;
  externalSnapshotCardCache: MentionableOrdersLruCache<WhisperOrderSnapshotCard>;
  fallbackProofAuditDebounce: Map<string, number>;
  buildInternalAdminHeaders: (user: JwtAccessPayload, req: Request) => Record<string, string>;
  assertWhisperAgentAccess: (user: JwtAccessPayload, correlationId: string) => void;
  assertSuperAdmin: (user: JwtAccessPayload, correlationId: string, message: string) => void;
  assertSuperAdminWithMfa: (user: JwtAccessPayload, correlationId: string, message: string) => void;
  assertSessionChannelPermittedForMutation: (
    sessionId: string,
    user: JwtAccessPayload,
    req: Request,
    correlationId: string,
  ) => Promise<void>;
}

export async function fetchMirroredExternalOrdersFromOrderRma(
  ctx: AdminChatbotDossierContext,
  params: {
  externalRefs: readonly string[];
  sourcePlatform: string | null;
  externalBuyerHash: string | null;
  req: Request;
  adminHeaders: Record<string, string>;
  correlationId: string;
  timeoutMs: number;
}): Promise<Record<string, unknown>[]> {
  const collected: Record<string, unknown>[] = [];
  const seenCodes = new Set<string>();
  const pushOrders = (list: Record<string, unknown>[]): void => {
    for (const order of list) {
      const rawCode = String(order.orderCode ?? order.order_code ?? '')
        .trim()
        .toUpperCase();
      if (!rawCode || seenCodes.has(rawCode)) {
        continue;
      }
      seenCodes.add(rawCode);
      collected.push(order);
    }
  };

  const uniqueRefs = Array.from(
    new Set(
      params.externalRefs
        .map((r) => r.trim().replace(/^#+/, '').toUpperCase())
        .filter((r) => r.length >= 3),
    ),
  ).slice(0, 4);

  if (uniqueRefs.length > 0) {
    const refTasks = uniqueRefs.map(async (extRef) => {
      const byExtRes = await ctx.proxy
        .request({
          method: 'GET',
          url: `${ctx.config.orderRmaServiceUrl}/internal/orders/by-external-sn?externalOrderSn=${encodeURIComponent(extRef)}`,
          req: params.req,
          correlationId: params.correlationId,
          timeoutMs: params.timeoutMs,
          extraHeaders: params.adminHeaders,
        })
        .catch(() => null);

      if (byExtRes?.ok) {
        const extracted = extractOrderRecordsFromProxyBody(byExtRes.body);
        if (extracted.length > 0) {
          return extracted;
        }
      }

      const directRes = await ctx.proxy
        .request({
          method: 'GET',
          url: `${ctx.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(extRef)}`,
          req: params.req,
          correlationId: params.correlationId,
          timeoutMs: params.timeoutMs,
          extraHeaders: params.adminHeaders,
        })
        .catch(() => null);

      if (directRes?.ok) {
        return extractOrderRecordsFromProxyBody(directRes.body);
      }
      return [];
    });

    const settled = await Promise.allSettled(refTasks);
    for (const s of settled) {
      if (s.status === 'fulfilled' && s.value.length > 0) {
        pushOrders(s.value);
      }
    }
  }

  if (params.externalBuyerHash) {
    const buyerRes = await ctx.proxy
      .request({
        method: 'GET',
        url: `${ctx.config.orderRmaServiceUrl}/internal/orders/by-external-sn?externalBuyerHash=${encodeURIComponent(params.externalBuyerHash)}&limit=8`,
        req: params.req,
        correlationId: params.correlationId,
        timeoutMs: params.timeoutMs,
        extraHeaders: params.adminHeaders,
      })
      .catch(() => null);
    if (buyerRes?.ok) {
      pushOrders(extractOrderRecordsFromProxyBody(buyerRes.body));
    }
  }

  return collected;
}

export async function hydrateMentionableOrdersForSession(
  ctx: AdminChatbotDossierContext,
  params: {
  sessionId: string;
  query: string;
  req: Request;
  user: JwtAccessPayload;
  correlationId: string;
  requestTimeoutMs?: number;
  additionalExternalRefs?: readonly string[];
}): Promise<
  | {
      ok: true;
      data: MentionableOrdersResponse;
      cached: boolean;
      primaryResolvedExternalCard: WhisperOrderSnapshotCard | null;
    }
  | { ok: false; forbiddenChannel: string }
  | { ok: false; upstreamError: Awaited<ReturnType<HttpProxyService['request']>> }
> {
  const { sessionId, query, req, user, correlationId } = params;
  const extraExtRefs = (params.additionalExternalRefs ?? [])
    .map((r) => r.trim().replace(/^#+/, '').toUpperCase())
    .filter((r) => r.length >= 3);
  const isSuperAdmin = user.roles.includes(Role.SUPER_ADMIN);
  const roleScope = isSuperAdmin ? Role.SUPER_ADMIN : Role.ORDER_STAFF;
  const cacheQueryToken =
    extraExtRefs.length > 0 ? `${query}||EXT:${extraExtRefs.join(',')}` : query;
  const cacheKey = MentionableOrdersLruCache.buildKey(
    sessionId,
    roleScope,
    cacheQueryToken,
  );

  const cached =
    extraExtRefs.length === 0 ? ctx.mentionableOrdersCache.get(cacheKey) : null;
  if (cached) {
    return {
      ok: true,
      data: cached,
      cached: true,
      primaryResolvedExternalCard: ctx.externalSnapshotCardCache.get(cacheKey),
    };
  }

  const sessionTimeoutMs = params.requestTimeoutMs ?? 10_000;
  const subCallTimeoutMs = Math.min(4_000, sessionTimeoutMs);
  const receiptTimeoutMs = Math.min(2_500, sessionTimeoutMs);

  const adminHeaders = ctx.buildInternalAdminHeaders(user, req);
  const sessionRes = await ctx.proxy.request({
    method: 'GET',
    url: `${ctx.config.upstreams.mcpCopilotUrl}/internal/chatbot/admin/sessions/${encodeURIComponent(sessionId)}`,
    req,
    correlationId,
    timeoutMs: sessionTimeoutMs,
    extraHeaders: adminHeaders,
  });

  if (!sessionRes.ok) {
    return { ok: false, upstreamError: sessionRes };
  }

  const mentionCtx = extractSessionMentionContext(sessionRes.body);
  if (
    isOrderStaffStorefrontOnly(user) &&
    mentionCtx.channel &&
    mentionCtx.channel !== ChatChannel.STOREFRONT
  ) {
    return { ok: false, forbiddenChannel: mentionCtx.channel };
  }

  const extSessionCtx = extractSessionExternalMarketplaceContext(sessionRes.body);

  const rawOrders: Record<string, unknown>[] = [];
  const seenOrderCodes = new Set<string>();
  const appendOrders = (list: Record<string, unknown>[]): void => {
    for (const order of list) {
      const rawCode =
        typeof order.orderCode === 'string'
          ? order.orderCode
          : typeof order.order_code === 'string'
            ? order.order_code
            : '';
      const normalizedCode = rawCode.trim().toUpperCase();
      if (!normalizedCode || seenOrderCodes.has(normalizedCode)) {
        continue;
      }
      seenOrderCodes.add(normalizedCode);
      rawOrders.push(order);
    }
  };

  // 0. Fetch mirrored external marketplace orders first when session or @TryVibe AI prompt has externalOrderSn
  //    (works even when session.userId is null for Shopee / TikTok / Zalo / Messenger buyers!)
  const queryExternalRefs =
    query.length >= 3 ? extractWhisperExternalOrderReferences(query, [query]) : [];
  const combinedExternalRefs: string[] = [];
  for (const ref of [
    ...extraExtRefs,
    ...extSessionCtx.externalOrderReferences,
    ...queryExternalRefs,
  ]) {
    const upper = ref.trim().replace(/^#+/, '').toUpperCase();
    if (upper && !combinedExternalRefs.includes(upper)) {
      combinedExternalRefs.push(upper);
    }
  }

  if (combinedExternalRefs.length > 0 || extSessionCtx.externalBuyerHash) {
    const mirroredExternalOrders = await fetchMirroredExternalOrdersFromOrderRma(ctx, {
      externalRefs: combinedExternalRefs,
      sourcePlatform: extSessionCtx.sourcePlatform,
      externalBuyerHash: extSessionCtx.externalBuyerHash,
      req,
      adminHeaders,
      correlationId,
      timeoutMs: Math.min(3_500, subCallTimeoutMs),
    });
    appendOrders(mirroredExternalOrders);
  }

  // 1. Fetch chatting customer's recent orders from order-rma (:4006) via HTTP (0 pg imports)
  if (mentionCtx.customerUserId) {
    const myOrdersRes = await ctx.proxy
      .request({
        method: 'GET',
        url: `${ctx.config.orderRmaServiceUrl}/v1/orders/me`,
        req,
        correlationId,
        timeoutMs: subCallTimeoutMs,
        extraHeaders: {
          ...adminHeaders,
          'x-user-id': mentionCtx.customerUserId,
        },
      })
      .catch(() => null);
    if (myOrdersRes?.ok) {
      appendOrders(extractOrderRecordsFromProxyBody(myOrdersRes.body));
    }
  }

  // Fallback search by customer email/phone/guestSessionId if userId absent or returned empty
  if (
    rawOrders.length === 0 &&
    (mentionCtx.customerEmail || mentionCtx.customerPhone || mentionCtx.guestSessionId)
  ) {
    const contactQuery =
      mentionCtx.customerEmail || mentionCtx.customerPhone || mentionCtx.guestSessionId || '';
    const contactRes = await ctx.proxy
      .request({
        method: 'GET',
        url: `${ctx.config.orderRmaServiceUrl}/v1/orders?q=${encodeURIComponent(contactQuery)}&limit=8`,
        req,
        correlationId,
        timeoutMs: subCallTimeoutMs,
        extraHeaders: adminHeaders,
      })
      .catch(() => null);
    if (contactRes?.ok) {
      appendOrders(extractOrderRecordsFromProxyBody(contactRes.body));
    }
  }

  // 2. Hydrate any active/attached/reconciled session orders not already in customer's list
  const missingActiveCodes = mentionCtx.activeOrderCodes
    .filter((code) => !seenOrderCodes.has(code))
    .slice(0, 3);
  if (missingActiveCodes.length > 0) {
    const activeSettled = await Promise.allSettled(
      missingActiveCodes.map((code) =>
        ctx.proxy.request({
          method: 'GET',
          url: `${ctx.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(code)}`,
          req,
          correlationId,
          timeoutMs: Math.min(3_500, subCallTimeoutMs),
          extraHeaders: adminHeaders,
        }),
      ),
    );
    for (const settled of activeSettled) {
      if (settled.status === 'fulfilled' && settled.value.ok) {
        appendOrders(extractOrderRecordsFromProxyBody(settled.value.body));
      }
    }
  }

  // 3. Support ?q=ORD..., ?q=090..., ?q=email, or ?q=<recipientName> lookup across order-rma
  if (query.length >= 2) {
    const cleanedQ = query.replace(/^#+/, '').trim();
    const cleanedUpper = cleanedQ.toUpperCase();
    const cleanedLower = cleanedQ.toLowerCase();
    const queryDigits = cleanedQ.replace(/\D/g, '');
    const hasLocalMatch = rawOrders.some((order) => {
      const ship = asRecord(
        order.shippingAddress ?? order.shipping_address ?? order.shipping_address_jsonb,
      );
      const code = String(order.orderCode ?? order.order_code ?? '').toUpperCase();
      const extSn = String(order.externalOrderSn ?? order.external_order_sn ?? '').toUpperCase();
      const phone = String(
        order.customerPhone ?? order.customer_phone ?? ship?.phone ?? '',
      );
      const email = String(
        order.customerEmail ?? order.customer_email ?? ship?.email ?? '',
      ).toLowerCase();
      const name = String(
        order.customerName ?? order.customer_name ?? ship?.recipientName ?? '',
      ).toLowerCase();
      const phoneDigits = phone.replace(/\D/g, '');
      return (
        code.includes(cleanedUpper) ||
        (extSn.length > 0 && extSn.includes(cleanedUpper)) ||
        (email.length > 0 && email.includes(cleanedLower)) ||
        (name.length > 0 && name.includes(cleanedLower)) ||
        (queryDigits.length >= 3 && phoneDigits.includes(queryDigits))
      );
    });
    const looksLikeExactOrderCode =
      /^(?:ORD|TX|AT|TV|SHP|TTS|ZLO|ZOA|FBM)-[A-Z0-9-]{3,}$/i.test(cleanedQ) ||
      isSafeExternalOrderSnToken(cleanedQ);

    if (!hasLocalMatch) {
      let foundViaExact = false;
      if (looksLikeExactOrderCode) {
        const exactRes = await ctx.proxy
          .request({
            method: 'GET',
            url: `${ctx.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(cleanedUpper)}`,
            req,
            correlationId,
            timeoutMs: Math.min(3_500, subCallTimeoutMs),
            extraHeaders: adminHeaders,
          })
          .catch(() => null);
        if (exactRes?.ok) {
          const exactOrders = extractOrderRecordsFromProxyBody(exactRes.body);
          if (exactOrders.length > 0) {
            appendOrders(exactOrders);
            foundViaExact = true;
          }
        }
      }
      if (!foundViaExact) {
        const searchRes = await ctx.proxy
          .request({
            method: 'GET',
            url: `${ctx.config.orderRmaServiceUrl}/v1/orders?q=${encodeURIComponent(cleanedQ)}&limit=10`,
            req,
            correlationId,
            timeoutMs: Math.min(3_500, subCallTimeoutMs),
            extraHeaders: adminHeaders,
          })
          .catch(() => null);
        if (searchRes?.ok) {
          appendOrders(extractOrderRecordsFromProxyBody(searchRes.body));
        }
      }
    }
  }

  // Build effective activeOrderCodes: prioritize prompt-mentioned external SN, then session.externalOrderSn, then existing activeOrderCodes
  const effectiveActiveOrderCodes: string[] = [];
  const pushActiveCode = (code: string | null | undefined): void => {
    if (!code) return;
    const upper = code.trim().toUpperCase();
    if (upper && !effectiveActiveOrderCodes.includes(upper)) {
      effectiveActiveOrderCodes.push(upper);
    }
  };

  const priorityExternalRefs = [
    ...extraExtRefs,
    ...(extSessionCtx.sessionExternalOrderSn ? [extSessionCtx.sessionExternalOrderSn] : []),
  ];
  let primaryMatchedExternalRawOrder: Record<string, unknown> | null = null;
  for (const extRef of priorityExternalRefs) {
    const matchedRaw = rawOrders.find((o) => doesRawOrderMatchReference(o, extRef));
    if (matchedRaw) {
      if (!primaryMatchedExternalRawOrder) {
        primaryMatchedExternalRawOrder = matchedRaw;
      }
      const resolvedCode = String(matchedRaw.orderCode ?? matchedRaw.order_code ?? '')
        .trim()
        .toUpperCase();
      pushActiveCode(resolvedCode);
    }
  }
  for (const code of mentionCtx.activeOrderCodes) {
    pushActiveCode(code);
  }

  // Build metadata map by canonical orderCode to enrich orderChannel & externalOrderSn on mentionable items
  const channelMetaByOrderCode = new Map<
    string,
    { orderChannel?: string; externalOrderSn?: string }
  >();
  for (const src of [...(mentionCtx.fallbackRecentOrders ?? []), ...rawOrders]) {
    const code = String(src.orderCode ?? src.order_code ?? '')
      .trim()
      .toUpperCase();
    if (!code) continue;
    const rawChannel =
      typeof src.orderChannel === 'string' && src.orderChannel.trim()
        ? src.orderChannel.trim().toUpperCase()
        : typeof src.order_channel === 'string' && src.order_channel.trim()
          ? src.order_channel.trim().toUpperCase()
          : undefined;
    const rawExternalSn =
      typeof src.externalOrderSn === 'string' && src.externalOrderSn.trim()
        ? src.externalOrderSn.trim()
        : typeof src.external_order_sn === 'string' && src.external_order_sn.trim()
          ? src.external_order_sn.trim()
          : undefined;
    const prev = channelMetaByOrderCode.get(code);
    channelMetaByOrderCode.set(code, {
      orderChannel: rawChannel ?? prev?.orderChannel,
      externalOrderSn: rawExternalSn ?? prev?.externalOrderSn,
    });
  }

  // If ?q= matches an order's externalOrderSn (even when orderCode does not contain q), bypass helper's narrower filter and filter across externalOrderSn too
  const normalizedQueryLower = query.trim().replace(/^#+/, '').toLowerCase();
  const queryMatchesExternalMeta =
    normalizedQueryLower.length > 0 &&
    Array.from(channelMetaByOrderCode.values()).some(
      (m) =>
        (m.externalOrderSn && m.externalOrderSn.toLowerCase().includes(normalizedQueryLower)) ||
        (m.orderChannel && m.orderChannel.toLowerCase().includes(normalizedQueryLower)),
    );
  const helperQueryParam = queryMatchesExternalMeta ? null : query || null;

  // 4. Pre-sort to find top 8 candidate orders, then enrich receiptNumber (BL-...) from payment-promo (:4007)
  const preliminary = buildMentionableOrdersResponse({
    sessionId,
    rawOrders,
    fallbackRecentOrders: mentionCtx.fallbackRecentOrders,
    activeOrderCodes: effectiveActiveOrderCodes,
    query: helperQueryParam,
    loyaltyTier: mentionCtx.loyaltyTier,
  });

  const receiptNumbersByOrderCode = new Map<string, string>();
  const codesNeedingReceipt = preliminary.orders
    .filter((item) => !item.receiptNumber)
    .map((item) => item.orderCode)
    .slice(0, 8);

  if (codesNeedingReceipt.length > 0) {
    const receiptSettled = await Promise.allSettled(
      codesNeedingReceipt.map(async (orderCode) => {
        const rRes = await ctx.proxy.request({
          method: 'GET',
          url: `${ctx.config.paymentPromoServiceUrl}/v1/receipts/by-order/${encodeURIComponent(orderCode)}`,
          req,
          correlationId,
          timeoutMs: receiptTimeoutMs,
          extraHeaders: adminHeaders,
        });
        return { orderCode, rRes };
      }),
    );
    for (const settled of receiptSettled) {
      if (settled.status === 'fulfilled' && settled.value.rRes.ok) {
        const receiptNo = extractPrimaryReceiptNumber(settled.value.rRes.body);
        if (receiptNo) {
          receiptNumbersByOrderCode.set(settled.value.orderCode, receiptNo);
        }
      }
    }
  }

  const enrichedBase = buildMentionableOrdersResponse({
    sessionId,
    rawOrders,
    fallbackRecentOrders: mentionCtx.fallbackRecentOrders,
    receiptNumbersByOrderCode,
    activeOrderCodes: effectiveActiveOrderCodes,
    query: helperQueryParam,
    loyaltyTier: mentionCtx.loyaltyTier,
  });

  const enrichedOrders: CustomerOrderMentionItem[] = [];
  for (const item of enrichedBase.orders) {
    const meta = channelMetaByOrderCode.get(item.orderCode.toUpperCase());
    const withChannelMeta = CustomerOrderMentionItemSchema.parse({
      ...item,
      ...(meta?.orderChannel ? { orderChannel: meta.orderChannel } : {}),
      ...(meta?.externalOrderSn ? { externalOrderSn: meta.externalOrderSn } : {}),
    });
    if (queryMatchesExternalMeta && normalizedQueryLower.length > 0) {
      const haystack = [
        withChannelMeta.orderCode,
        withChannelMeta.externalOrderSn ?? '',
        withChannelMeta.orderChannel ?? '',
        withChannelMeta.receiptNumber ?? '',
        withChannelMeta.primaryItemName ?? '',
        withChannelMeta.status,
      ]
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(normalizedQueryLower)) {
        continue;
      }
    }
    enrichedOrders.push(withChannelMeta);
  }

  const enriched: MentionableOrdersResponse = {
    ...enrichedBase,
    orders: enrichedOrders,
    activeOrderCode:
      enrichedOrders.find((o) => o.isSessionActiveOrder)?.orderCode ??
      enrichedBase.activeOrderCode,
  };

  const primaryResolvedExternalCard = primaryMatchedExternalRawOrder
    ? buildWhisperSnapshotCardFromRawOrder(primaryMatchedExternalRawOrder, {
        receiptNumber:
          receiptNumbersByOrderCode.get(
            String(
              primaryMatchedExternalRawOrder.orderCode ??
                primaryMatchedExternalRawOrder.order_code ??
                '',
            )
              .trim()
              .toUpperCase(),
          ) ?? null,
        loyaltyTier: mentionCtx.loyaltyTier,
        fallbackSourcePlatform: extSessionCtx.sourcePlatform,
      })
    : null;

  const projectedAndRedacted = redactBffLayer5Fields(
    projectChatProofAndOrderByRole(enriched, user, { sessionId }),
    [Role.ORDER_STAFF],
  );

  const sessionDataObj = extractDataObject(sessionRes.body);
  const hasRealSessionPayload = Boolean(
    asRecord(sessionDataObj?.session) ||
      (typeof sessionDataObj?.id === 'string' && sessionDataObj.id.trim().length > 0),
  );
  if (hasRealSessionPayload && extraExtRefs.length === 0) {
    ctx.mentionableOrdersCache.set(cacheKey, projectedAndRedacted);
    if (primaryResolvedExternalCard) {
      ctx.externalSnapshotCardCache.set(cacheKey, primaryResolvedExternalCard);
    }
  }

  return {
    ok: true,
    data: projectedAndRedacted,
    cached: false,
    primaryResolvedExternalCard,
  };
}

export async function hydrateMentionableOrdersHintSafe(
  ctx: AdminChatbotDossierContext,
  sessionId: string,
  req: Request,
  user: JwtAccessPayload,
  correlationId: string,
  additionalExternalRefs: readonly string[] = [],
  timeoutBudgetMs = 4_000,
): Promise<{
  orders: MentionableOrdersResponse['orders'] | undefined;
  primaryResolvedExternalCard: WhisperOrderSnapshotCard | null;
}> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const hydrationPromise = hydrateMentionableOrdersForSession(ctx, {
      sessionId,
      query: '',
      req,
      user,
      correlationId,
      requestTimeoutMs: Math.min(3_000, timeoutBudgetMs),
      additionalExternalRefs,
    }).then((result) =>
      result.ok
        ? {
            orders: result.data.orders,
            primaryResolvedExternalCard: result.primaryResolvedExternalCard,
          }
        : { orders: undefined, primaryResolvedExternalCard: null },
    );

    const timeoutPromise = new Promise<{
      orders: undefined;
      primaryResolvedExternalCard: null;
    }>((resolve) => {
      timer = setTimeout(
        () => resolve({ orders: undefined, primaryResolvedExternalCard: null }),
        timeoutBudgetMs,
      );
    });

    return await Promise.race([hydrationPromise, timeoutPromise]);
  } catch (err) {
    ctx.logger.warn(
      {
        sessionId,
        correlationId,
        err: err instanceof Error ? err.message : String(err),
      },
      'Mentionable orders hint hydration skipped after upstream error/timeout (non-fatal)',
    );
    return { orders: undefined, primaryResolvedExternalCard: null };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export function enrichWhisperBodyWithExternalOrderContext<T>(
  ctx: AdminChatbotDossierContext,
  upstreamBody: T,
  mentionableOrdersHint: readonly CustomerOrderMentionItem[] | undefined,
  resolvedExternalCard: WhisperOrderSnapshotCard | null,
): T {
  if (!resolvedExternalCard && (!mentionableOrdersHint || mentionableOrdersHint.length === 0)) {
    return upstreamBody;
  }
  const root = asRecord(upstreamBody);
  if (!root) {
    return upstreamBody;
  }

  const hintByCode = new Map<string, CustomerOrderMentionItem>();
  for (const m of mentionableOrdersHint ?? []) {
    hintByCode.set(m.orderCode.toUpperCase(), m);
    if (m.externalOrderSn) {
      hintByCode.set(m.externalOrderSn.toUpperCase(), m);
    }
  }

  const patchWhisperMetadata = (meta: Record<string, unknown>): Record<string, unknown> => {
    const nextMeta: Record<string, unknown> = { ...meta };
    const existingSnap = asRecord(nextMeta.orderSnapshotCard);

    if (existingSnap) {
      const snapCode =
        typeof existingSnap.orderCode === 'string'
          ? existingSnap.orderCode.trim().toUpperCase()
          : '';
      const matchedHint = snapCode ? hintByCode.get(snapCode) : undefined;
      const matchesResolvedExt =
        resolvedExternalCard &&
        (snapCode === resolvedExternalCard.orderCode.toUpperCase() ||
          (resolvedExternalCard.externalOrderSn &&
            snapCode === resolvedExternalCard.externalOrderSn.toUpperCase()));

      const orderChannel =
        (typeof existingSnap.orderChannel === 'string' && existingSnap.orderChannel.trim()) ||
        (matchesResolvedExt ? resolvedExternalCard?.orderChannel : undefined) ||
        matchedHint?.orderChannel ||
        undefined;
      const externalOrderSn =
        (typeof existingSnap.externalOrderSn === 'string' &&
          existingSnap.externalOrderSn.trim()) ||
        (matchesResolvedExt ? resolvedExternalCard?.externalOrderSn : undefined) ||
        matchedHint?.externalOrderSn ||
        undefined;

      if (orderChannel || externalOrderSn) {
        nextMeta.orderSnapshotCard = {
          ...existingSnap,
          ...(orderChannel ? { orderChannel } : {}),
          ...(externalOrderSn ? { externalOrderSn } : {}),
        };
      }
    } else if (resolvedExternalCard) {
      nextMeta.orderSnapshotCard = { ...resolvedExternalCard };
    }

    if (Array.isArray(nextMeta.customerOrders)) {
      const patchedCustomerOrders: Record<string, unknown>[] = [];
      let hasResolvedExtInList = false;
      for (const rawEntry of nextMeta.customerOrders) {
        const entry = asRecord(rawEntry);
        if (!entry) continue;
        const code =
          typeof entry.orderCode === 'string' ? entry.orderCode.trim().toUpperCase() : '';
        if (resolvedExternalCard && code === resolvedExternalCard.orderCode.toUpperCase()) {
          hasResolvedExtInList = true;
        }
        const matchedHint = code ? hintByCode.get(code) : undefined;
        patchedCustomerOrders.push({
          ...entry,
          ...(matchedHint?.orderChannel && !entry.orderChannel
            ? { orderChannel: matchedHint.orderChannel }
            : {}),
          ...(matchedHint?.externalOrderSn && !entry.externalOrderSn
            ? { externalOrderSn: matchedHint.externalOrderSn }
            : {}),
        });
      }
      if (resolvedExternalCard && !hasResolvedExtInList) {
        const topHint = hintByCode.get(resolvedExternalCard.orderCode.toUpperCase());
        if (topHint) {
          patchedCustomerOrders.unshift({ ...topHint });
        }
      }
      nextMeta.customerOrders = patchedCustomerOrders.slice(0, 10);
    }

    if (resolvedExternalCard) {
      const existingMentioned = Array.isArray(nextMeta.mentionedOrderCodes)
        ? (nextMeta.mentionedOrderCodes as unknown[]).filter(
            (v): v is string => typeof v === 'string' && v.trim().length > 0,
          )
        : [];
      if (
        !existingMentioned.some(
          (c) => c.toUpperCase() === resolvedExternalCard.orderCode.toUpperCase(),
        )
      ) {
        nextMeta.mentionedOrderCodes = [
          resolvedExternalCard.orderCode,
          ...existingMentioned,
        ].slice(0, 10);
      }
    }

    return nextMeta;
  };

  const patchDataContainer = (dataObj: Record<string, unknown>): Record<string, unknown> => {
    const nextData: Record<string, unknown> = { ...dataObj };
    const metaObj = asRecord(nextData.metadata);
    if (metaObj) {
      nextData.metadata = patchWhisperMetadata(metaObj);
    }
    const whisperMsg = asRecord(nextData.whisperMessage);
    if (whisperMsg) {
      const msgMeta = asRecord(whisperMsg.whisperMetadata);
      if (msgMeta) {
        nextData.whisperMessage = {
          ...whisperMsg,
          whisperMetadata: patchWhisperMetadata(msgMeta),
        };
      }
    }
    return nextData;
  };

  const innerData = asRecord(root.data);
  if (innerData) {
    return {
      ...root,
      data: patchDataContainer(innerData),
    } as T;
  }
  return patchDataContainer(root) as T;
}

export async function handleGetMentionableOrders(
  ctx: AdminChatbotDossierContext,
  sessionId: string,
  query: string | undefined,
  req: Request,
  res: Response,
  user: JwtAccessPayload,
): Promise<void> {
  const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
  ctx.assertWhisperAgentAccess(user, correlationId);

  const trimmedSessionId = sessionId.trim();
  if (!trimmedSessionId) {
    res.status(HttpStatus.BAD_REQUEST).json(
      createApiErrorResponse(
        ErrorCode.VALIDATION_ERROR,
        'Mã phiên Chatbot không hợp lệ.',
        undefined,
        { correlationId, service: ctx.config.serviceName },
      ),
    );
    return;
  }

  const trimmedQuery =
    typeof query === 'string' && query.trim().length > 0
      ? query.trim().slice(0, 64)
      : '';

  const result = await hydrateMentionableOrdersForSession(ctx, {
    sessionId: trimmedSessionId,
    query: trimmedQuery,
    req,
    user,
    correlationId,
  });

  if (!result.ok) {
    if ('forbiddenChannel' in result) {
      res.status(HttpStatus.FORBIDDEN).json(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          'ORDER_STAFF chỉ được phép xem danh sách đơn hàng gợi ý của phiên Chatbot kênh STOREFRONT.',
          { sessionId: trimmedSessionId, sessionChannel: result.forbiddenChannel },
          { correlationId, service: ctx.config.serviceName },
        ),
      );
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    ctx.proxy.sendProxyResponse(res, result.upstreamError, (payload) =>
      projectChatProofAndOrderByRole(payload, user, { sessionId: trimmedSessionId }),
    );
    return;
  }

  res.setHeader('Cache-Control', 'no-store');
  res.status(HttpStatus.OK).json(
    createApiResponse(result.data, {
      correlationId,
      service: ctx.config.serviceName,
    }),
  );
}

export async function handleBindOrderToSession(
  ctx: AdminChatbotDossierContext,
  sessionId: string,
  body: unknown,
  req: Request,
  res: Response,
  user: JwtAccessPayload,
): Promise<void> {
  const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
  const trimmedSessionId = sessionId.trim();
  const bodyObj = asRecord(body) ?? {};
  const rawOrderCode = typeof bodyObj.orderCode === 'string' ? bodyObj.orderCode : '';
  const cleanOrderCode = rawOrderCode.trim().replace(/^#+/, '').toUpperCase();

  if (!trimmedSessionId || cleanOrderCode.length < 3 || cleanOrderCode.length > 64) {
    res.status(HttpStatus.BAD_REQUEST).json(
      createApiErrorResponse(
        ErrorCode.VALIDATION_ERROR,
        'Mã đơn hàng cần gắn (orderCode) không hợp lệ.',
        undefined,
        { correlationId, service: ctx.config.serviceName },
      ),
    );
    return;
  }

  await ctx.assertSessionChannelPermittedForMutation(trimmedSessionId, user, req, correlationId);
  const adminHeaders = ctx.buildInternalAdminHeaders(user, req);

  let dossierState = await fetchAuthoritativeOrderDossierWithState(
    ctx,
    cleanOrderCode,
    null,
    user,
    req,
    correlationId,
  );

  if (!dossierState.dossier || !dossierState.hasMeaningfulOrder) {
    const searchRes = await ctx.proxy
      .request({
        method: 'GET',
        url: `${ctx.config.orderRmaServiceUrl}/v1/orders?q=${encodeURIComponent(cleanOrderCode)}&limit=5`,
        req,
        correlationId,
        timeoutMs: 4_000,
        extraHeaders: adminHeaders,
      })
      .catch(() => null);
    if (searchRes?.ok) {
      const candidates = extractOrderRecordsFromProxyBody(searchRes.body);
      const exactMatch = candidates.find((c) => {
        const code = String(c.orderCode ?? c.order_code ?? '').trim().toUpperCase();
        const extSn = String(c.externalOrderSn ?? c.external_order_sn ?? '').trim().toUpperCase();
        return code === cleanOrderCode || extSn === cleanOrderCode;
      });
      const resolvedCode = exactMatch
        ? String(exactMatch.orderCode ?? exactMatch.order_code ?? '').trim().toUpperCase()
        : '';
      if (resolvedCode && resolvedCode !== cleanOrderCode) {
        dossierState = await fetchAuthoritativeOrderDossierWithState(
          ctx,
          resolvedCode,
          null,
          user,
          req,
          correlationId,
        );
      }
    }
  }

  if (!dossierState.dossier || !dossierState.hasMeaningfulOrder) {
    res.status(HttpStatus.NOT_FOUND).json(
      createApiErrorResponse(
        ErrorCode.NOT_FOUND,
        `Không tìm thấy đơn hàng "${cleanOrderCode}" trong hệ thống OMS.`,
        { orderCode: cleanOrderCode },
        { correlationId, service: ctx.config.serviceName },
      ),
    );
    return;
  }

  const dossierItems = Array.isArray(dossierState.dossier.items)
    ? (dossierState.dossier.items as NormalizedDossierLineItem[])
    : [];
  const synthesized = buildSynthesizedVerifiedContextFromDossier(
    dossierState.dossier,
    dossierItems,
  );
  const verifiedOrderContext = normalizeVerifiedOrderProofContext({
    ...synthesized,
    checkedAt: new Date().toISOString(),
  });
  if (!verifiedOrderContext) {
    res.status(HttpStatus.UNPROCESSABLE_ENTITY).json(
      createApiErrorResponse(
        ErrorCode.VALIDATION_ERROR,
        'Không thể chuẩn hóa hồ sơ đơn hàng để gắn vào phiên CSKH.',
        { orderCode: cleanOrderCode },
        { correlationId, service: ctx.config.serviceName },
      ),
    );
    return;
  }

  const saveUpstream = await ctx.proxy.request({
    method: 'POST',
    url: `${ctx.config.upstreams.mcpCopilotUrl}/internal/chatbot/sessions/${encodeURIComponent(trimmedSessionId)}/verified-order-context`,
    req,
    body: { verifiedOrderContext },
    correlationId,
    timeoutMs: 10_000,
    extraHeaders: adminHeaders,
  });

  if (!saveUpstream.ok) {
    res.setHeader('Cache-Control', 'no-store');
    ctx.proxy.sendProxyResponse(res, saveUpstream, (payload) =>
      projectChatProofAndOrderByRole(payload, user, { sessionId: trimmedSessionId }),
    );
    return;
  }

  ctx.mentionableOrdersCache.clear();
  const resolvedOrderCode = verifiedOrderContext.orderCode ?? cleanOrderCode;

  const [detailUpstream] = await Promise.all([
    ctx.proxy.request({
      method: 'GET',
      url: `${ctx.config.upstreams.mcpCopilotUrl}/internal/chatbot/admin/sessions/${encodeURIComponent(trimmedSessionId)}`,
      req,
      correlationId,
      timeoutMs: 10_000,
      extraHeaders: adminHeaders,
    }),
    ctx.audit.record({
      actorId: user.sub,
      actorEmail: user.email,
      action: 'CHATBOT_SESSION_BIND_ORDER',
      resourceType: 'chat_session',
      resourceId: trimmedSessionId,
      afterJsonb: {
        orderCode: resolvedOrderCode,
        matched: true,
      },
      correlationId,
      ipAddress: ctx.proxy.extractClientIp(req),
    }),
  ]);

  const baseBody = detailUpstream.ok ? detailUpstream.body : saveUpstream.body;
  const enrichedBody = await enrichSessionDetailWithOrderDossier(
    ctx,
    baseBody,
    resolvedOrderCode,
    null,
    user,
    req,
    correlationId,
  );

  res.setHeader('Cache-Control', 'no-store');
  ctx.proxy.sendProxyResponse(
    res,
    { ...(detailUpstream.ok ? detailUpstream : saveUpstream), body: enrichedBody },
    (payload) =>
      projectChatProofAndOrderByRole(payload, user, { sessionId: trimmedSessionId }),
  );
}

export async function handleInvokeWhisperAiAssist(
  ctx: AdminChatbotDossierContext,
  sessionId: string,
  body: unknown,
  req: Request,
  res: Response,
  user: JwtAccessPayload,
): Promise<void> {
  const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
  ctx.assertWhisperAgentAccess(user, correlationId);

  const trimmedSessionId = sessionId.trim();
  const parsed = WhisperAiAssistRequestSchema.safeParse(asRecord(body) ?? {});
  if (!trimmedSessionId || !parsed.success) {
    res.status(HttpStatus.BAD_REQUEST).json(
      createApiErrorResponse(
        ErrorCode.VALIDATION_ERROR,
        'Nội dung câu hỏi tham mưu nội bộ @TryVibe AI không hợp lệ (cần từ 1 đến 2000 ký tự).',
        !parsed.success ? { issues: parsed.error.issues } : undefined,
        { correlationId, service: ctx.config.serviceName },
      ),
    );
    return;
  }

  await ctx.assertSessionChannelPermittedForMutation(
    trimmedSessionId,
    user,
    req,
    correlationId,
  );

  const baseMentionedOrderCodes = extractMentionedOrderCodesFromPrompt(
    parsed.data.promptText,
    parsed.data.mentionedOrderCodes,
  );
  const promptExternalOrderRefs = extractWhisperExternalOrderReferences(
    parsed.data.promptText,
    parsed.data.mentionedOrderCodes,
  );
  const isSuperAdmin = user.roles.includes(Role.SUPER_ADMIN);
  const actorRole = isSuperAdmin ? Role.SUPER_ADMIN : (user.roles[0] ?? Role.ORDER_STAFF);

  const rawAuthHeader = req.headers.authorization ?? req.headers.Authorization;
  const callerAuthHeader = Array.isArray(rawAuthHeader) ? rawAuthHeader[0] : rawAuthHeader;
  const forwardHeaders: Record<string, string> = {
    ...ctx.buildInternalAdminHeaders(user, req),
    ...(typeof callerAuthHeader === 'string' && callerAuthHeader.trim().length > 0
      ? { Authorization: callerAuthHeader.trim() }
      : {}),
  };

  // ALWAYS hydrate customer's real recent orders + external marketplace mirrored orders
  // (reusing 20s LRU cache when applicable, timeout-safe) so guest/marketplace sessions
  // (`session.userId = null`) and prompts mentioning external SNs receive authoritative order snapshots.
  const {
    orders: mentionableOrdersHint,
    primaryResolvedExternalCard,
  } = await hydrateMentionableOrdersHintSafe(ctx, 
    trimmedSessionId,
    req,
    user,
    correlationId,
    promptExternalOrderRefs,
  );

  const mentionedOrderCodes: string[] = [];
  const addMentionedCode = (code: string | null | undefined): void => {
    if (!code) return;
    const upper = code.trim().toUpperCase();
    if (upper && !mentionedOrderCodes.includes(upper) && mentionedOrderCodes.length < 10) {
      mentionedOrderCodes.push(upper);
    }
  };
  if (primaryResolvedExternalCard?.orderCode) {
    addMentionedCode(primaryResolvedExternalCard.orderCode);
  }
  for (const c of baseMentionedOrderCodes) {
    addMentionedCode(c);
  }
  for (const extRef of promptExternalOrderRefs) {
    addMentionedCode(extRef);
  }

  const upstream = await ctx.proxy.request({
    method: 'POST',
    url: `${ctx.config.upstreams.mcpCopilotUrl}/internal/chatbot/admin/sessions/${encodeURIComponent(trimmedSessionId)}/whisper-ai`,
    req,
    body: {
      promptText: parsed.data.promptText,
      ...(mentionedOrderCodes.length > 0 ? { mentionedOrderCodes } : {}),
      ...(mentionableOrdersHint !== undefined
        ? { mentionableOrdersHint: mentionableOrdersHint.slice(0, 15) }
        : {}),
      ...(primaryResolvedExternalCard !== null
        ? { orderDossierHint: primaryResolvedExternalCard }
        : {}),
      actorId: user.sub,
      actorRole,
      actorName: user.email || user.sub,
    },
    correlationId,
    timeoutMs: 65_000,
    extraHeaders: forwardHeaders,
  });

  if (!upstream.ok) {
    res.setHeader('Cache-Control', 'no-store');
    ctx.proxy.sendProxyResponse(res, upstream, (payload) =>
      projectChatProofAndOrderByRole(payload, user, { sessionId: trimmedSessionId }),
    );
    return;
  }

  const resolvedChannel = extractSessionChannel(upstream.body) ?? ChatChannel.STOREFRONT;
  if (isOrderStaffStorefrontOnly(user) && resolvedChannel !== ChatChannel.STOREFRONT) {
    res.status(HttpStatus.FORBIDDEN).json(
      createApiErrorResponse(
        ErrorCode.FORBIDDEN,
        'ORDER_STAFF chỉ được phép gọi tham mưu nội bộ @TryVibe AI trên phiên kênh STOREFRONT.',
        { sessionId: trimmedSessionId, sessionChannel: resolvedChannel },
        { correlationId, service: ctx.config.serviceName },
      ),
    );
    return;
  }

  const visibilityLevel = isSuperAdmin
    ? ChatProofViewLevel.FULL_UNREDACTED
    : ChatProofViewLevel.PARTIAL_STAFF_REDACTED;

  const enrichedUpstreamBody = enrichWhisperBodyWithExternalOrderContext(ctx, 
    upstream.body,
    mentionableOrdersHint,
    primaryResolvedExternalCard,
  );

  // Dual-Tier RBAC Projection (`SUPER_ADMIN`: full order PII; `ORDER_STAFF`: masked PII)
  // + Layer-5 Cost Redaction (`0` cost_price_vnd / weighted_avg_cost_vnd / WAC / COGS)
  const projectedBody = applyWhisperVisibilityLevel(ctx, 
    redactBffLayer5Fields(
      projectChatProofAndOrderByRole(enrichedUpstreamBody, user, {
        sessionId: trimmedSessionId,
      }),
      [Role.ORDER_STAFF],
    ),
    visibilityLevel,
  );

  const projectedData = extractDataObject(projectedBody) ?? {};
  const projectedMetadata = asRecord(projectedData.metadata);
  const snapshotCard = asRecord(projectedMetadata?.orderSnapshotCard);
  const effectiveOrderCodes = Array.isArray(projectedMetadata?.mentionedOrderCodes)
    ? (projectedMetadata!.mentionedOrderCodes as unknown[])
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : mentionedOrderCodes;
  const snapshotOrderCode =
    typeof snapshotCard?.orderCode === 'string' && snapshotCard.orderCode.trim()
      ? snapshotCard.orderCode.trim()
      : effectiveOrderCodes[0] ?? null;

  const hasUnredactedPiiSurfaced = Boolean(
    isSuperAdmin &&
      snapshotCard &&
      (snapshotCard.customerPhone ||
        snapshotCard.shippingAddress ||
        snapshotCard.customerName ||
        snapshotCard.orderCode),
  );

  const auditTasks: Array<Promise<unknown>> = [
    ctx.audit.record({
      actorId: user.sub,
      actorEmail: user.email,
      action: 'CHATBOT_INTERNAL_WHISPER_AI',
      resourceType: 'chat_session',
      resourceId: trimmedSessionId,
      afterJsonb: {
        sessionId: trimmedSessionId,
        intentMode: projectedMetadata?.intentMode ?? null,
        mentionedOrderCodes: effectiveOrderCodes,
        matchedOrderCode: snapshotOrderCode,
        customerOrderTotalCount: projectedMetadata?.customerOrderTotalCount ?? null,
        aiMutedPreserved: true,
        aiMuted: projectedData.aiMuted ?? null,
        sessionStatus: projectedData.sessionStatus ?? null,
        visibilityLevel,
        actorRoles: user.roles,
      },
      correlationId,
      ipAddress: ctx.proxy.extractClientIp(req),
      extraMetadata: {
        sessionId: trimmedSessionId,
        mentionedOrderCodes: effectiveOrderCodes,
        visibilityLevel,
        actorRoles: user.roles,
      },
    }),
  ];

  if (hasUnredactedPiiSurfaced) {
    auditTasks.push(
      recordDebouncedOrderProofViewAudit(ctx, {
        user,
        sessionId: trimmedSessionId,
        req,
        correlationId,
        extraMetadata: {
          source: 'WHISPER_AI_ASSIST',
          matchedOrderCode: snapshotOrderCode,
        },
      }),
    );
  }

  await Promise.all(auditTasks);

  const timestamp = new Date().toISOString();
  const actorWhisperPayload: Record<string, unknown> = {
    sessionId: trimmedSessionId,
    channel: resolvedChannel,
    status: projectedData.sessionStatus ?? null,
    aiMuted: projectedData.aiMuted ?? null,
    visibility: ChatMessageVisibility.INTERNAL_WHISPER,
    actorId: user.sub,
    promptMessage: projectedData.promptMessage ?? null,
    whisperMessage: projectedData.whisperMessage ?? null,
    metadata: projectedMetadata ?? null,
    notificationOnly: false,
    timestamp,
  };

  // Staff-safe metadata-only notification for `admin:chat-queue` so `SUPER_ADMIN`'s
  // unmasked PII NEVER leaks to an `ORDER_STAFF` socket!
  const staffSafeNotification: Record<string, unknown> = {
    sessionId: trimmedSessionId,
    channel: resolvedChannel,
    status: projectedData.sessionStatus ?? null,
    aiMuted: projectedData.aiMuted ?? null,
    visibility: ChatMessageVisibility.INTERNAL_WHISPER,
    actorId: user.sub,
    promptMessageId: asRecord(projectedData.promptMessage)?.id ?? null,
    whisperMessageId: asRecord(projectedData.whisperMessage)?.id ?? null,
    intentMode: projectedMetadata?.intentMode ?? null,
    mentionedOrderCodes: effectiveOrderCodes,
    policyStatus: asRecord(projectedMetadata?.policyCheckResult)?.status ?? null,
    notificationOnly: true,
    reloadRequired: true,
    timestamp,
  };

  ctx.realtimeGateway.emitAdminInternalWhisper(
    user.sub,
    trimmedSessionId,
    actorWhisperPayload,
    staffSafeNotification,
    { channel: resolvedChannel, notifyAdminQueue: true },
  );
  ctx.rootRealtimeGateway.emitAdminInternalWhisper(
    user.sub,
    trimmedSessionId,
    actorWhisperPayload,
    staffSafeNotification,
    { channel: resolvedChannel, notifyAdminQueue: true },
  );

  res.setHeader('Cache-Control', 'no-store');
  ctx.proxy.sendProxyResponse(res, upstream, () => projectedBody);
}

export function applyWhisperVisibilityLevel<T>(
  ctx: AdminChatbotDossierContext,
  payload: T,
  visibilityLevel: ChatProofViewLevel,
): T {
  const root = asRecord(payload);
  if (!root) {
    return payload;
  }

  const patchData = (dataObj: Record<string, unknown>): Record<string, unknown> => {
    const next: Record<string, unknown> = {
      ...dataObj,
      aiMutedPreserved: true,
    };
    const metaObj = asRecord(next.metadata);
    if (metaObj) {
      next.metadata = {
        ...metaObj,
        visibilityLevel,
        aiMutedPreserved: true,
      };
    }
    const whisperMsg = asRecord(next.whisperMessage);
    if (whisperMsg) {
      const msgMeta = asRecord(whisperMsg.whisperMetadata);
      next.whisperMessage = {
        ...whisperMsg,
        visibility: ChatMessageVisibility.INTERNAL_WHISPER,
        ...(msgMeta
          ? {
              whisperMetadata: {
                ...msgMeta,
                visibilityLevel,
                aiMutedPreserved: true,
              },
            }
          : {}),
      };
    }
    const promptMsg = asRecord(next.promptMessage);
    if (promptMsg) {
      next.promptMessage = {
        ...promptMsg,
        visibility: ChatMessageVisibility.INTERNAL_WHISPER,
      };
    }
    return next;
  };

  const innerData = asRecord(root.data);
  if (innerData) {
    return {
      ...root,
      data: patchData(innerData),
    } as T;
  }
  return patchData(root) as T;
}


export async function executeCryptoShredSessionPii(
  ctx: AdminChatbotDossierContext,
  id: string,
  body: unknown,
  req: Request,
  res: Response,
  user: JwtAccessPayload,
): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);

    // HARD SECURITY INVARIANT: SUPER_ADMIN + mfaVerified === true strictly required!
    ctx.assertSuperAdminWithMfa(
      user,
      correlationId,
      'Chỉ SUPER_ADMIN đã xác thực 2FA (mfaVerified) mới được phép hủy khóa mã hóa PII (Crypto-Shredding).',
    );

    const trimmedId = id.trim();
    const parsed = CryptoShredSessionRequestSchema.safeParse(asRecord(body) ?? {});
    if (!trimmedId || !parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Bắt buộc cung cấp lý do hủy khóa PII (tối thiểu 5 ký tự).',
          !parsed.success ? { issues: parsed.error.issues } : undefined,
          { correlationId, service: ctx.config.serviceName },
        ),
      );
      return;
    }

    // MANDATORY AUDIT BEFORE CRYPTO-SHRED: Write CHATBOT_PII_CRYPTO_SHREDDED to auth_db.audit_logs FIRST!
    let recordedAuditId: string | null = null;
    try {
      recordedAuditId = await ctx.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'CHATBOT_PII_CRYPTO_SHREDDED',
        resourceType: 'chat_session',
        resourceId: trimmedId,
        beforeJsonb: { dekStatus: 'ACTIVE' },
        afterJsonb: {
          dekStatus: 'SHREDDED',
          reason: parsed.data.reason,
          purgeReceiptImages: parsed.data.purgeReceiptImages,
          mfaVerified: true,
        },
        correlationId,
        ipAddress: ctx.proxy.extractClientIp(req),
        extraMetadata: {
          sessionId: trimmedId,
          reason: parsed.data.reason,
          purgeReceiptImages: parsed.data.purgeReceiptImages,
          actorRoles: user.roles,
          mfaVerified: true,
        },
        throwOnError: true,
      });
    } catch {
      res.status(HttpStatus.SERVICE_UNAVAILABLE).json(
        createApiErrorResponse(
          ErrorCode.DEPENDENCY_UNAVAILABLE,
          'Không thể ghi Audit Log (CHATBOT_PII_CRYPTO_SHREDDED) vào auth_db — từ chối hủy khóa PII theo nguyên tắc Zero-Trust.',
          undefined,
          { correlationId, service: ctx.config.serviceName },
        ),
      );
      return;
    }

    const auditLogId = recordedAuditId ?? `audit-shred-${correlationId}`;

    const upstream = await ctx.proxy.request({
      method: 'POST',
      url: `${ctx.config.upstreams.mcpCopilotUrl}/internal/chat/sessions/${encodeURIComponent(trimmedId)}/crypto-shred`,
      req,
      body: {
        actorId: user.sub,
        actorEmail: user.email,
        actorRoles: user.roles,
        mfaVerified: true,
        auditLogId,
        reason: parsed.data.reason,
        purgeReceiptImages: parsed.data.purgeReceiptImages,
      },
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: {
        ...ctx.buildInternalAdminHeaders(user, req),
        'x-audit-log-id': auditLogId,
      },
    });

    if (!upstream.ok) {
      res.setHeader('Cache-Control', 'no-store');
      ctx.proxy.sendProxyResponse(res, upstream);
      return;
    }

    const dataObj = extractDataObject(upstream.body) ?? {};
    const collectCandidateKeys = (source: unknown): string[] => {
      if (!Array.isArray(source)) return [];
      const out: string[] = [];
      for (const item of source) {
        if (typeof item === 'string' && item.trim() && item.trim() !== '__SHREDDED__') {
          out.push(item.trim());
        } else {
          const rec = asRecord(item);
          if (!rec) continue;
          for (const candidate of [
            rec.minioObjectKey,
            rec.minio_object_key,
            rec.originalPrivateObjectKey,
            rec.original_private_object_key,
          ]) {
            if (
              typeof candidate === 'string' &&
              candidate.trim() &&
              candidate.trim() !== '__SHREDDED__'
            ) {
              out.push(candidate.trim());
            }
          }
        }
      }
      return out;
    };

    const allCandidateKeys = Array.from(
      new Set([
        ...collectCandidateKeys(dataObj.attachmentObjectKeys),
        ...collectCandidateKeys(dataObj.originalPrivateObjectKeys),
        ...collectCandidateKeys(dataObj.originalAttachmentObjectKeys),
        ...collectCandidateKeys(dataObj.attachments),
      ]),
    );

    const rawKeys = allCandidateKeys.filter((k) => SAFE_CHAT_RECEIPT_OBJECT_KEY_RE.test(k));
    const originalKeys = allCandidateKeys.filter((k) =>
      SAFE_CHAT_ORIGINAL_PROOF_OBJECT_KEY_RE.test(k),
    );

    let purgedAttachmentCount = Number(dataObj.purgedAttachmentCount ?? 0) || 0;
    if (parsed.data.purgeReceiptImages) {
      let deletedCount = 0;
      const failedKeys: Array<{ objectKey: string; status?: number; error?: string }> = [];

      for (const objectKey of rawKeys) {
        const isMediaPipelineRedactedKey = objectKey.startsWith('chat-proofs/redacted/');
        const targetDeleteUrl = isMediaPipelineRedactedKey
          ? `${ctx.config.upstreams.mediaPipelineUrl}/internal/media/private-documents?bucket=atelier-private-tryon&objectKey=${encodeURIComponent(objectKey)}`
          : `${ctx.config.aiTryonServiceUrl}/internal/forensics/receipt-object?key=${encodeURIComponent(objectKey)}`;

        try {
          const delRes = await ctx.proxy.request({
            method: 'DELETE',
            url: targetDeleteUrl,
            correlationId,
            timeoutMs: 10_000,
            extraHeaders: {
              'x-internal-secret': ctx.config.internalServiceSecret,
            },
          });
          if (delRes.ok || delRes.status === HttpStatus.NOT_FOUND) {
            deletedCount += 1;
          } else {
            failedKeys.push({ objectKey, status: delRes.status });
          }
        } catch (err) {
          failedKeys.push({
            objectKey,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      for (const origKey of originalKeys) {
        let origDeleted = false;
        let lastStatus: number | undefined;
        let lastError: string | undefined;

        try {
          const delMediaOrigRes = await ctx.proxy.request({
            method: 'DELETE',
            url: `${ctx.config.upstreams.mediaPipelineUrl}/internal/media/private-documents?bucket=${encodeURIComponent(CHAT_PRIVATE_DOCUMENTS_BUCKET)}&objectKey=${encodeURIComponent(origKey)}`,
            correlationId,
            timeoutMs: 10_000,
            extraHeaders: {
              'x-internal-secret': ctx.config.internalServiceSecret,
            },
          });
          if (delMediaOrigRes.ok) {
            origDeleted = true;
          } else if (delMediaOrigRes.status === HttpStatus.NOT_FOUND && !origKey.endsWith('.webp')) {
            origDeleted = true;
          } else {
            lastStatus = delMediaOrigRes.status;
          }
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
        }

        if (!origDeleted || origKey.endsWith('.webp')) {
          try {
            const delOrigRes = await ctx.proxy.request({
              method: 'DELETE',
              url: `${ctx.config.aiTryonServiceUrl}/internal/forensics/original-proof-object?key=${encodeURIComponent(origKey)}`,
              correlationId,
              timeoutMs: 10_000,
              extraHeaders: {
                'x-internal-secret': ctx.config.internalServiceSecret,
              },
            });
            if (delOrigRes.ok || delOrigRes.status === HttpStatus.NOT_FOUND) {
              origDeleted = true;
            } else if (lastStatus === undefined) {
              lastStatus = delOrigRes.status;
            }
          } catch (err) {
            if (!lastError) {
              lastError = err instanceof Error ? err.message : String(err);
            }
          }
        }

        if (origDeleted) {
          deletedCount += 1;
        } else {
          failedKeys.push({
            objectKey: origKey,
            ...(lastStatus !== undefined ? { status: lastStatus } : {}),
            ...(lastError ? { error: lastError } : {}),
          });
        }
      }

      if (failedKeys.length > 0) {
        ctx.logger.warn(
          {
            sessionId: trimmedId,
            auditLogId,
            correlationId,
            actorId: user.sub,
            attemptedCount: rawKeys.length + originalKeys.length,
            purgedCount: deletedCount,
            failedKeys,
          },
          'One or more private receipt or original proof objects failed to purge during crypto-shredding',
        );
      }

      purgedAttachmentCount = deletedCount;
    }

    const responsePayload: CryptoShredSessionResponse = {
      sessionId: trimmedId,
      shredded: true,
      dekStatus: 'SHREDDED',
      shreddedAt:
        typeof dataObj.shreddedAt === 'string' && dataObj.shreddedAt.trim()
          ? dataObj.shreddedAt.trim()
          : new Date().toISOString(),
      purgedAttachmentCount,
      auditLogId,
    };

    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).json(
      createApiResponse(responsePayload, {
        correlationId,
        service: ctx.config.serviceName,
      }),
    );
}

export async function streamVerifiedOriginalProofFromMetadata(
  ctx: AdminChatbotDossierContext,
  params: {
  metaBody: unknown;
  sessionId: string;
  attachmentId: string;
  user: JwtAccessPayload;
  req: Request;
  res: Response;
  correlationId: string;
}): Promise<void> {
  ctx.assertSuperAdmin(
    params.user,
    params.correlationId,
    'Chỉ SUPER_ADMIN mới được phép xem ảnh chứng từ gốc chưa che PII.',
  );

  const metaData = extractDataObject(params.metaBody);
  const attachmentObj = asRecord(metaData?.attachment) ?? metaData;
  const rawCat = String(
    attachmentObj?.imageCategory ??
      attachmentObj?.category ??
      metaData?.imageCategory ??
      '',
  )
    .trim()
    .toUpperCase();

  if (rawCat === 'SENSITIVE_ID_CARD') {
    params.res.setHeader('Cache-Control', 'no-store');
    params.res.status(HttpStatus.NOT_FOUND).json(
      createApiErrorResponse(
        ErrorCode.NOT_FOUND,
        'Hệ thống tuyệt đối không lưu bản ảnh gốc cho giấy tờ tùy thân (SENSITIVE_ID_CARD).',
        undefined,
        { correlationId: params.correlationId, service: ctx.config.serviceName },
      ),
    );
    return;
  }

  const rawOriginalKey =
    (typeof metaData?.originalPrivateObjectKey === 'string' &&
      metaData.originalPrivateObjectKey.trim()) ||
    (typeof metaData?.original_private_object_key === 'string' &&
      metaData.original_private_object_key.trim()) ||
    (typeof attachmentObj?.originalPrivateObjectKey === 'string' &&
      attachmentObj.originalPrivateObjectKey.trim()) ||
    (typeof attachmentObj?.original_private_object_key === 'string' &&
      attachmentObj.original_private_object_key.trim()) ||
    '';

  if (!SAFE_CHAT_ORIGINAL_PROOF_OBJECT_KEY_RE.test(rawOriginalKey)) {
    params.res.setHeader('Cache-Control', 'no-store');
    params.res.status(HttpStatus.NOT_FOUND).json(
      createApiErrorResponse(
        ErrorCode.NOT_FOUND,
        'Không tìm thấy bản ảnh chứng từ gốc hợp lệ (hoặc chứng từ thuộc phiên bản cũ chỉ có bản che PII).',
        undefined,
        { correlationId: params.correlationId, service: ctx.config.serviceName },
      ),
    );
    return;
  }

  const rawOriginalBucket =
    (typeof metaData?.originalPrivateBucket === 'string' &&
      metaData.originalPrivateBucket.trim()) ||
    (typeof metaData?.original_private_bucket === 'string' &&
      metaData.original_private_bucket.trim()) ||
    (typeof attachmentObj?.originalPrivateBucket === 'string' &&
      attachmentObj.originalPrivateBucket.trim()) ||
    (typeof attachmentObj?.original_private_bucket === 'string' &&
      attachmentObj.original_private_bucket.trim()) ||
    CHAT_PRIVATE_DOCUMENTS_BUCKET;
  const safeOriginalBucket =
    rawOriginalBucket === CHAT_PRIVATE_DOCUMENTS_BUCKET ||
    rawOriginalBucket === 'atelier-private-tryon'
      ? rawOriginalBucket
      : CHAT_PRIVATE_DOCUMENTS_BUCKET;

  // 1. Primary stream from `'atelier-documents'` via `:4003 GET /internal/media/private-documents`
  let imgRes = await ctx.proxy
    .request({
      method: 'GET',
      url: `${ctx.config.upstreams.mediaPipelineUrl}/internal/media/private-documents?bucket=${encodeURIComponent(safeOriginalBucket)}&objectKey=${encodeURIComponent(rawOriginalKey)}`,
      binary: true,
      correlationId: params.correlationId,
      timeoutMs: 10_000,
      extraHeaders: {
        'x-internal-secret': ctx.config.internalServiceSecret,
      },
    })
    .catch(() => null);

  // 2. Clean fallback to legacy MinIO forensics storage (`:4009`) if not present in `:4003`
  if (!imgRes || !imgRes.ok) {
    const fallbackRes = await ctx.proxy
      .request({
        method: 'GET',
        url: `${ctx.config.aiTryonServiceUrl}/internal/forensics/original-proof-object?key=${encodeURIComponent(rawOriginalKey)}`,
        binary: true,
        correlationId: params.correlationId,
        timeoutMs: 12_000,
        extraHeaders: {
          'x-internal-secret': ctx.config.internalServiceSecret,
        },
      })
      .catch(() => null);
    if (fallbackRes && (fallbackRes.ok || !imgRes)) {
      imgRes = fallbackRes;
    }
  }

  if (!imgRes || !imgRes.ok) {
    params.res.setHeader('Cache-Control', 'no-store');
    if (imgRes) {
      ctx.proxy.sendProxyResponse(params.res, imgRes);
    } else {
      params.res.status(HttpStatus.NOT_FOUND).json(
        createApiErrorResponse(
          ErrorCode.NOT_FOUND,
          'Không tìm thấy bản ảnh chứng từ gốc trong kho lưu trữ riêng tư.',
          undefined,
          { correlationId: params.correlationId, service: ctx.config.serviceName },
        ),
      );
    }
    return;
  }

  await recordDebouncedOrderProofViewAudit(ctx, {
    user: params.user,
    sessionId: params.sessionId,
    req: params.req,
    correlationId: params.correlationId,
    extraMetadata: {
      source: 'ORIGINAL_IMAGE_STREAM',
      attachmentId: params.attachmentId,
    },
  });

  const imgBuffer =
    imgRes.rawBuffer ??
    (Buffer.isBuffer(imgRes.body)
      ? imgRes.body
      : Buffer.from(String(imgRes.body ?? ''), 'binary'));
  const resolvedMime = rawOriginalKey.toLowerCase().endsWith('.png')
    ? 'image/png'
    : imgRes.contentType && imgRes.contentType.toLowerCase().startsWith('image/')
      ? imgRes.contentType.split(';')[0]!.trim()
      : 'image/webp';

  params.res.setHeader('Content-Type', resolvedMime);
  params.res.setHeader('Cache-Control', 'private, no-store');
  params.res.setHeader('X-Content-Type-Options', 'nosniff');
  params.res.status(HttpStatus.OK).send(imgBuffer);
}

export async function recordDebouncedOrderProofViewAudit(
  ctx: AdminChatbotDossierContext,
  params: {
  user: JwtAccessPayload;
  sessionId: string;
  req: Request;
  correlationId: string;
  extraMetadata?: Record<string, unknown>;
}): Promise<void> {
  if (!params.user.roles.includes(Role.SUPER_ADMIN)) {
    return;
  }
  const debounceKey = `bff:audit:proof-view:${params.user.sub}:${params.sessionId}`;
  const nowMs = Date.now();

  let shouldRecord = false;
  const redisWithSetNx = ctx.redis as unknown as {
    setNxWithTtlSafe?: (key: string, val: string, ttlSec: number) => Promise<boolean>;
  };
  if (typeof redisWithSetNx.setNxWithTtlSafe === 'function') {
    try {
      shouldRecord = await redisWithSetNx.setNxWithTtlSafe(
        debounceKey,
        '1',
        ORDER_PROOF_AUDIT_DEBOUNCE_SECONDS,
      );
    } catch {
      shouldRecord = false;
    }
  }

  if (!shouldRecord) {
    const existingExp = ctx.fallbackProofAuditDebounce.get(debounceKey);
    if (existingExp && existingExp > nowMs) {
      return;
    }
    if (typeof redisWithSetNx.setNxWithTtlSafe === 'function') {
      const fromRedis = await ctx.redis.getSafe(debounceKey);
      if (fromRedis !== null) {
        boundedMapSet(
          ctx.fallbackProofAuditDebounce,
          debounceKey,
          nowMs + ORDER_PROOF_AUDIT_DEBOUNCE_SECONDS * 1000,
          2_000,
          (exp) => exp <= nowMs,
        );
        return;
      }
      await ctx.redis.setSafe(
        debounceKey,
        '1',
        ORDER_PROOF_AUDIT_DEBOUNCE_SECONDS,
      );
    }
  }

  boundedMapSet(
    ctx.fallbackProofAuditDebounce,
    debounceKey,
    nowMs + ORDER_PROOF_AUDIT_DEBOUNCE_SECONDS * 1000,
    2_000,
    (exp) => exp <= nowMs,
  );

  await ctx.audit.record({
    actorId: params.user.sub,
    actorEmail: params.user.email,
    action: 'ADMIN_VIEW_UNREDACTED_ORDER_PROOF',
    resourceType: 'chat_session',
    resourceId: params.sessionId,
    afterJsonb: {
      sessionId: params.sessionId,
      viewLevel: 'FULL_UNREDACTED',
      ...(params.extraMetadata ?? {}),
    },
    correlationId: params.correlationId,
    ipAddress: ctx.proxy.extractClientIp(params.req),
    extraMetadata: {
      sessionId: params.sessionId,
      actorRoles: params.user.roles,
      ...(params.extraMetadata ?? {}),
    },
  });
}

export function inspectSessionOrderProofState(ctx: AdminChatbotDossierContext, body: unknown): {
  hasOrderProof: boolean;
  hasUnredactedOriginal: boolean;
  matchedOrderCode: string | null;
  ocrAmountVnd: number | null;
} {
  const dataObj = extractDataObject(body);
  if (!dataObj) {
    return {
      hasOrderProof: false,
      hasUnredactedOriginal: false,
      matchedOrderCode: null,
      ocrAmountVnd: null,
    };
  }
  const sessionObj = asRecord(dataObj.session) ?? dataObj;
  const handoverObj = asRecord(sessionObj.handoverSummary);
  const verifiedCtx =
    asRecord(dataObj.verifiedOrderContext) ??
    asRecord(sessionObj.verifiedOrderContext) ??
    asRecord(handoverObj?.verifiedOrderContext);
  const crossCheck =
    asRecord(dataObj.erpReceiptCrossCheck) ?? asRecord(sessionObj.erpReceiptCrossCheck);

  let hasOrderProof = Boolean(verifiedCtx?.matched === true);
  let hasUnredactedOriginal = false;
  let ocrAmountVnd: number | null =
    typeof verifiedCtx?.extractedAmountVnd === 'number' &&
    Number.isFinite(verifiedCtx.extractedAmountVnd)
      ? Math.round(verifiedCtx.extractedAmountVnd)
      : null;
  let attOrderCode: string | null = null;

  const allAttachments: Record<string, unknown>[] = [];
  if (Array.isArray(dataObj.attachments)) {
    for (const a of dataObj.attachments) {
      const r = asRecord(a);
      if (r) allAttachments.push(r);
    }
  }
  if (Array.isArray(dataObj.messages)) {
    for (const m of dataObj.messages) {
      const mr = asRecord(m);
      if (mr && Array.isArray(mr.attachments)) {
        for (const a of mr.attachments) {
          const r = asRecord(a);
          if (r) allAttachments.push(r);
        }
      }
    }
  }

  for (const att of allAttachments) {
    const cat = String(att.imageCategory ?? att.category ?? '')
      .trim()
      .toUpperCase();
    const origKey =
      (typeof att.originalPrivateObjectKey === 'string' &&
        att.originalPrivateObjectKey.trim()) ||
      (typeof att.original_private_object_key === 'string' &&
        att.original_private_object_key.trim()) ||
      '';
    const isOrig =
      cat !== 'SENSITIVE_ID_CARD' &&
      (SAFE_CHAT_ORIGINAL_PROOF_OBJECT_KEY_RE.test(origKey) ||
        att.hasOriginalProof === true ||
        att.hasOriginalForSuperAdmin === true);
    if (isOrig) {
      hasUnredactedOriginal = true;
      hasOrderProof = true;
    }
    if (cat === 'PAYMENT_OR_RECEIPT_PROOF' || String(att.attachmentType ?? '') === 'BANK_RECEIPT') {
      hasOrderProof = true;
    }
    if (!attOrderCode) {
      const attVerified = asRecord(att.verifiedOrderContext);
      const cand =
        (typeof att.matchedOrderCode === 'string' && att.matchedOrderCode.trim()) ||
        (typeof attVerified?.orderCode === 'string' && attVerified.orderCode.trim()) ||
        (typeof att.orderCode === 'string' && att.orderCode.trim()) ||
        null;
      if (cand) {
        attOrderCode = cand.toUpperCase();
      }
    }
    if (ocrAmountVnd === null) {
      const rawAmt =
        att.ocrAmountVnd ??
        asRecord(att.ocrExtracted)?.detectedAmountVnd ??
        asRecord(att.receiptExtraction)?.extractedAmountVnd;
      if (typeof rawAmt === 'number' && Number.isFinite(rawAmt) && rawAmt >= 0) {
        ocrAmountVnd = Math.round(rawAmt);
      }
    }
  }

  const pickOrderCode = (...candidates: unknown[]): string | null => {
    for (const c of candidates) {
      if (typeof c === 'string' && c.trim().length > 0) {
        return c.trim().toUpperCase();
      }
    }
    return null;
  };

  const matchedOrderCode = pickOrderCode(
    verifiedCtx?.orderCode,
    crossCheck?.matchedOrderCode,
    attOrderCode,
    sessionObj.attributedOrderCode,
    handoverObj?.orderCode,
    sessionObj.externalOrderSn,
    sessionObj.external_order_sn,
    dataObj.externalOrderSn,
  );

  return {
    hasOrderProof,
    hasUnredactedOriginal,
    matchedOrderCode,
    ocrAmountVnd,
  };
}

interface AuthoritativeOrderDossierLookupResult {
  dossier: Record<string, unknown> | null;
  hasMeaningfulOrder: boolean;
  confirmedOrderMissing: boolean;
}

interface NormalizedDossierLineItem {
  orderItemId: string;
  productId: string | null;
  productName: string;
  productSlug: string | null;
  imageUrl: string | null;
  skuCode: string | null;
  variantLabel: string | null;
  size: string | null;
  color: string | null;
  qty: number;
  cancelledQty: number;
  existingRmaQty: number;
  remainingReturnableQty: number;
  isReturnable: boolean;
  unitPriceVnd: number;
}

function extractCatalogProductPhotoAndSlug(
  rawBody: unknown,
  preferredColor?: string | null,
): { imageUrl: string | null; productSlug: string | null } {
  const prodObj = extractDataObject(rawBody);
  if (!prodObj) {
    return { imageUrl: null, productSlug: null };
  }
  const pickStr = (...vals: unknown[]): string | null => {
    for (const v of vals) {
      if (typeof v === 'string' && v.trim().length > 0) {
        return v.trim();
      }
    }
    return null;
  };
  const productSlug = pickStr(prodObj.slug, prodObj.productSlug, prodObj.product_slug);

  const variants = Array.isArray(prodObj.variants)
    ? prodObj.variants.map((v) => asRecord(v)).filter((v): v is Record<string, unknown> => Boolean(v))
    : [];
  const normColor = preferredColor?.trim().toLowerCase() ?? '';
  const matchedVariant = normColor
    ? variants.find((v) => {
        const c = pickStr(v.colorName, v.color_name, v.color)?.toLowerCase() ?? '';
        return c.length > 0 && c === normColor;
      }) ?? null
    : null;

  const gallery = Array.isArray(prodObj.galleryImages)
    ? prodObj.galleryImages
    : Array.isArray(prodObj.gallery_images)
      ? prodObj.gallery_images
      : Array.isArray(prodObj.media)
        ? prodObj.media
        : [];
  let firstGalleryUrl: string | null = null;
  for (const entry of gallery) {
    if (typeof entry === 'string' && entry.trim().length > 0) {
      firstGalleryUrl = entry.trim();
      break;
    }
    const rec = asRecord(entry);
    const candidate = pickStr(rec?.url, rec?.imageUrl, rec?.image_url, rec?.publicUrl);
    if (candidate) {
      firstGalleryUrl = candidate;
      break;
    }
  }

  const firstVariant = matchedVariant ?? variants[0] ?? null;
  const imageUrl = pickStr(
    matchedVariant?.lookbookMainUrl,
    matchedVariant?.lookbook_main_url,
    matchedVariant?.rackFrontUrl,
    matchedVariant?.rack_front_url,
    matchedVariant?.imageUrl,
    firstGalleryUrl,
    firstVariant?.lookbookMainUrl,
    firstVariant?.lookbook_main_url,
    firstVariant?.rackFrontUrl,
    firstVariant?.rack_front_url,
    firstVariant?.imageUrl,
    prodObj.thumbnailUrl,
    prodObj.thumbnail_url,
    prodObj.coverImageUrl,
    prodObj.cover_image_url,
    prodObj.lookbookUrl,
    prodObj.imageUrl,
  );

  return { imageUrl, productSlug };
}

async function normalizeAndEnrichDossierOrderItems(
  ctx: AdminChatbotDossierContext,
  rawItems: unknown,
  fallbackOrderCode: string,
  adminHeaders: Record<string, string>,
  correlationId: string,
): Promise<NormalizedDossierLineItem[]> {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    return [];
  }
  const pickStr = (...vals: unknown[]): string | null => {
    for (const v of vals) {
      if (typeof v === 'string' && v.trim().length > 0) {
        return v.trim();
      }
    }
    return null;
  };
  const pickNonNeg = (...vals: unknown[]): number => {
    for (const v of vals) {
      const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : Number.NaN;
      if (Number.isFinite(n) && n >= 0) {
        return Math.round(n);
      }
    }
    return 0;
  };

  // Intentionally omit `id` and `attachmentId` so pii-projection never mistakes a product item for a receipt attachment,
  // and omit all Layer-5 cost fields (`costPriceVnd`, `WAC`, `COGS`).
  const items: NormalizedDossierLineItem[] = [];
  for (let idx = 0; idx < rawItems.length; idx += 1) {
    const rec = asRecord(rawItems[idx]);
    if (!rec) continue;
    const orderItemId =
      pickStr(rec.orderItemId, rec.order_item_id, rec.id) ??
      `${fallbackOrderCode || 'item'}-${idx + 1}`;
    const productName = pickStr(rec.productName, rec.product_name, rec.itemName, rec.name);
    if (!productName) continue;
    const productId = pickStr(rec.productId, rec.product_id);
    const productSlug = pickStr(rec.productSlug, rec.product_slug, rec.slug);
    const imageUrl = pickStr(
      rec.imageUrl,
      rec.image_url,
      rec.thumbnailUrl,
      rec.thumbnail_url,
      rec.productImageUrl,
      rec.product_image_url,
    );
    const skuCode = pickStr(rec.skuCode, rec.sku_code, rec.sku);
    const size = pickStr(rec.size, rec.sizeCode, rec.size_code);
    const color = pickStr(rec.color, rec.colorName, rec.color_name);
    const variantLabel =
      pickStr(rec.variantLabel, rec.variant_label) ??
      ([color, size].filter(Boolean).join(' / ') || null);
    const qty = pickNonNeg(rec.qty, rec.quantity);
    const cancelledQty = pickNonNeg(rec.cancelledQty, rec.cancelled_qty);
    const existingRmaQty = pickNonNeg(rec.existingRmaQty, rec.existing_rma_qty);
    const remainingReturnableQty =
      rec.remainingReturnableQty !== undefined || rec.remaining_returnable_qty !== undefined
        ? pickNonNeg(rec.remainingReturnableQty, rec.remaining_returnable_qty)
        : Math.max(0, qty - cancelledQty - existingRmaQty);
    const isReturnable = rec.isReturnable !== false && rec.is_returnable !== false;
    const unitPriceVnd = pickNonNeg(rec.unitPriceVnd, rec.unit_price_vnd, rec.priceVnd);

    items.push({
      orderItemId,
      productId,
      productName,
      productSlug,
      imageUrl,
      skuCode,
      variantLabel,
      size,
      color,
      qty,
      cancelledQty,
      existingRmaQty,
      remainingReturnableQty,
      isReturnable,
      unitPriceVnd,
    });
  }

  // Fast bounded lookup against catalog-lookbook for up to 6 distinct products missing imageUrl
  const lookupTargets = new Map<string, { productId: string | null; productSlug: string | null; color: string | null }>();
  for (const item of items) {
    if (item.imageUrl) continue;
    const key = item.productId ?? item.productSlug;
    if (key && !lookupTargets.has(key) && lookupTargets.size < 6) {
      lookupTargets.set(key, {
        productId: item.productId,
        productSlug: item.productSlug,
        color: item.color,
      });
    }
  }

  const catalogBaseUrl = ctx.config.upstreams?.catalogLookbookUrl;
  if (lookupTargets.size > 0 && catalogBaseUrl) {
    const resolvedByKey = new Map<string, { imageUrl: string | null; productSlug: string | null }>();
    await Promise.all(
      Array.from(lookupTargets.entries()).map(async ([key, meta]) => {
        const candidatePaths = [
          ...(meta.productId
            ? [`/v1/catalog/admin/products/${encodeURIComponent(meta.productId)}`]
            : []),
          `/v1/catalog/products/${encodeURIComponent(meta.productSlug ?? key)}`,
        ];
        for (const pathSuffix of candidatePaths) {
          const catRes = await Promise.resolve(
            ctx.proxy.request({
              method: 'GET',
              url: `${catalogBaseUrl}${pathSuffix}`,
              correlationId,
              timeoutMs: 2_500,
              disableRetry: true,
              extraHeaders: adminHeaders,
            }),
          ).catch(() => null);
          if (catRes?.ok) {
            const extracted = extractCatalogProductPhotoAndSlug(catRes.body, meta.color);
            if (extracted.imageUrl || extracted.productSlug) {
              resolvedByKey.set(key, extracted);
              return;
            }
          }
        }
      }),
    );

    for (const item of items) {
      if (item.imageUrl) continue;
      const key = item.productId ?? item.productSlug;
      const hit = key ? resolvedByKey.get(key) : undefined;
      if (hit?.imageUrl) {
        item.imageUrl = hit.imageUrl;
      }
      if (!item.productSlug && hit?.productSlug) {
        item.productSlug = hit.productSlug;
      }
    }
  }

  return items;
}

async function fetchAuthoritativeOrderDossierWithState(
  ctx: AdminChatbotDossierContext,
  orderCode: string,
  ocrAmountVnd: number | null,
  user: JwtAccessPayload,
  req: Request,
  correlationId: string,
): Promise<AuthoritativeOrderDossierLookupResult> {
  const adminHeaders = ctx.buildInternalAdminHeaders(user, req);
  const [orderSettled, receiptsSettled, txSettled] = await Promise.allSettled([
    ctx.proxy.request({
      method: 'GET',
      url: `${ctx.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(orderCode)}`,
      req,
      correlationId,
      timeoutMs: 3_500,
      extraHeaders: adminHeaders,
    }),
    ctx.proxy.request({
      method: 'GET',
      url: `${ctx.config.paymentPromoServiceUrl}/v1/receipts/by-order/${encodeURIComponent(orderCode)}`,
      req,
      correlationId,
      timeoutMs: 3_500,
      extraHeaders: adminHeaders,
    }),
    ctx.proxy.request({
      method: 'GET',
      url: `${ctx.config.paymentPromoServiceUrl}/v1/payments/transactions/${encodeURIComponent(orderCode)}`,
      req,
      correlationId,
      timeoutMs: 3_500,
      extraHeaders: adminHeaders,
    }),
  ]);

  const orderRes = orderSettled.status === 'fulfilled' ? orderSettled.value : null;
  const receiptsRes = receiptsSettled.status === 'fulfilled' ? receiptsSettled.value : null;
  const txRes = txSettled.status === 'fulfilled' ? txSettled.value : null;

  const rawOrderData = orderRes?.ok ? extractDataObject(orderRes.body) : null;
  const orderObj = asRecord(rawOrderData?.order) ?? rawOrderData;
  const hasMeaningfulOrder = Boolean(
    orderObj &&
      (typeof orderObj.orderCode === 'string' ||
        typeof orderObj.order_code === 'string' ||
        typeof orderObj.id === 'string' ||
        orderObj.grandTotalVnd !== undefined ||
        orderObj.customerPhone !== undefined ||
        orderObj.buyerPhone !== undefined),
  );

  // Explicit 404 from order-rma (not transient timeout/5xx/network error) means the order no longer exists in OMS DB
  const confirmedOrderMissing = Boolean(
    orderSettled.status === 'fulfilled' &&
      orderRes !== null &&
      orderRes.status === HttpStatus.NOT_FOUND &&
      !hasMeaningfulOrder,
  );

  if (confirmedOrderMissing) {
    return {
      dossier: null,
      hasMeaningfulOrder: false,
      confirmedOrderMissing: true,
    };
  }

  const extractList = (body: unknown): Record<string, unknown>[] => {
    if (Array.isArray(body)) {
      return body.filter((x): x is Record<string, unknown> => Boolean(asRecord(x)));
    }
    const root = asRecord(body);
    if (!root) return [];
    const data = root.data !== undefined ? root.data : root;
    if (Array.isArray(data)) {
      return data.filter((x): x is Record<string, unknown> => Boolean(asRecord(x)));
    }
    const dataObj = asRecord(data);
    const arr = dataObj?.items ?? dataObj?.receipts ?? dataObj?.transactions;
    return Array.isArray(arr)
      ? arr.filter((x): x is Record<string, unknown> => Boolean(asRecord(x)))
      : [];
  };

  const receiptsList = receiptsRes?.ok ? extractList(receiptsRes.body) : [];
  const txList = txRes?.ok ? extractList(txRes.body) : [];

  if (!hasMeaningfulOrder && receiptsList.length === 0 && txList.length === 0) {
    return {
      dossier: null,
      hasMeaningfulOrder: false,
      confirmedOrderMissing: false,
    };
  }

  const primaryReceipt =
    receiptsList.find((r) => {
      const rt = String(r.receiptType ?? r.receipt_type ?? '').toUpperCase();
      return rt === 'PAYMENT' || rt === 'COD_COLLECTED';
    }) ?? receiptsList[0] ?? null;
  const receiptSnap = asRecord(primaryReceipt?.snapshot);
  const primaryTx = txList[0] ?? null;

  const pickStr = (...vals: unknown[]): string | null => {
    for (const v of vals) {
      if (typeof v === 'string' && v.trim().length > 0) {
        return v.trim();
      }
    }
    return null;
  };
  const pickNum = (...vals: unknown[]): number | null => {
    for (const v of vals) {
      if (typeof v === 'number' && Number.isFinite(v)) {
        return Math.round(v);
      }
      if (typeof v === 'string' && v.trim().length > 0 && Number.isFinite(Number(v))) {
        return Math.round(Number(v));
      }
    }
    return null;
  };

  const resolvedOrderCode =
    pickStr(orderObj?.orderCode, orderObj?.order_code, primaryReceipt?.orderCode) ??
    orderCode;

  const enrichedItems = hasMeaningfulOrder
    ? await normalizeAndEnrichDossierOrderItems(
        ctx,
        orderObj?.items ?? receiptSnap?.items,
        resolvedOrderCode,
        adminHeaders,
        correlationId,
      )
    : [];

  const grandTotalVnd = pickNum(
    orderObj?.grandTotalVnd,
    orderObj?.totalAmountVnd,
    orderObj?.grand_total_vnd,
    primaryReceipt?.amountVnd,
    receiptSnap?.grandTotalVnd,
  );
  const paidAmountVnd = pickNum(
    orderObj?.paidAmountVnd,
    orderObj?.paid_amount_vnd,
    primaryReceipt?.amountVnd,
    primaryTx?.amountVnd,
    grandTotalVnd,
  );
  const reconciliationDiffVnd =
    ocrAmountVnd !== null && paidAmountVnd !== null
      ? Math.round(ocrAmountVnd - paidAmountVnd)
      : null;
  const reconciliationLabelVi =
    reconciliationDiffVnd === 0
      ? 'Khớp 0₫ (Hợp lệ)'
      : typeof reconciliationDiffVnd === 'number'
        ? reconciliationDiffVnd > 0
          ? `Chênh lệch +${reconciliationDiffVnd.toLocaleString('vi-VN')}₫`
          : `Chênh lệch ${reconciliationDiffVnd.toLocaleString('vi-VN')}₫`
        : null;

  const customerPhone = pickStr(
    orderObj?.customerPhone,
    orderObj?.customer_phone,
    orderObj?.buyerPhone,
    orderObj?.buyer_phone,
    orderObj?.recipientPhone,
    orderObj?.phone,
    receiptSnap?.buyerPhone,
  );
  const shippingAddress = pickStr(
    orderObj?.shippingAddress,
    orderObj?.shipping_address,
    orderObj?.buyerAddress,
    orderObj?.buyer_address,
    orderObj?.address,
    receiptSnap?.buyerAddress,
    receiptSnap?.shippingAddress,
  );
  const bankAccount = pickStr(
    orderObj?.bankAccount,
    orderObj?.bank_account,
    orderObj?.accountNo,
    primaryTx?.senderAccount,
    primaryTx?.accountNo,
    receiptSnap?.bankAccount,
  );
  const providerTxId = pickStr(
    primaryTx?.providerTxId,
    primaryTx?.provider_tx_id,
    orderObj?.providerTxId,
    receiptSnap?.providerTxId,
  );

  return {
    hasMeaningfulOrder,
    confirmedOrderMissing: false,
    dossier: {
      ...(hasMeaningfulOrder ? orderObj : {}),
      ...(enrichedItems.length > 0 ? { items: enrichedItems } : {}),
      orderCode: resolvedOrderCode,
      receiptNumber: pickStr(
        primaryReceipt?.receiptNumber,
        primaryReceipt?.receipt_number,
        orderObj?.receiptNumber,
      ),
      customerName: pickStr(
        orderObj?.customerName,
        orderObj?.customer_name,
        orderObj?.buyerName,
        receiptSnap?.buyerName,
      ),
      customerPhone,
      buyerPhone: customerPhone,
      customerEmail: pickStr(
        orderObj?.customerEmail,
        orderObj?.customer_email,
        orderObj?.buyerEmail,
        receiptSnap?.buyerEmail,
      ),
      shippingAddress,
      buyerAddress: shippingAddress,
      bankAccount,
      providerTxId,
      grandTotalVnd,
      paidAmountVnd,
      ocrAmountVnd,
      reconciliationDiffVnd,
      amountDiffVnd: reconciliationDiffVnd,
      amountMatched: reconciliationDiffVnd !== null ? reconciliationDiffVnd === 0 : null,
      reconciliationLabelVi,
      receipts: receiptsList,
    },
  };
}

export async function fetchAuthoritativeOrderDossier(
  ctx: AdminChatbotDossierContext,
  orderCode: string,
  ocrAmountVnd: number | null,
  user: JwtAccessPayload,
  req: Request,
  correlationId: string,
): Promise<Record<string, unknown> | null> {
  const result = await fetchAuthoritativeOrderDossierWithState(
    ctx,
    orderCode,
    ocrAmountVnd,
    user,
    req,
    correlationId,
  );
  return result.dossier;
}

function mergeDossierItemsIntoVerifiedItems(
  existingItemsRaw: unknown,
  dossierItems: readonly NormalizedDossierLineItem[],
): Array<Record<string, unknown>> {
  const existingArr = Array.isArray(existingItemsRaw)
    ? existingItemsRaw
        .map((x) => asRecord(x))
        .filter((x): x is Record<string, unknown> => Boolean(x))
    : [];
  if (existingArr.length === 0) {
    return dossierItems.map((it) => ({ ...it }));
  }
  if (dossierItems.length === 0) {
    return existingArr;
  }

  return existingArr.map((existing, idx) => {
    const exItemId =
      typeof existing.orderItemId === 'string' ? existing.orderItemId.trim() : '';
    const exSku =
      typeof existing.skuCode === 'string' ? existing.skuCode.trim().toUpperCase() : '';
    const exProdId =
      typeof existing.productId === 'string' ? existing.productId.trim() : '';

    const matched =
      (exItemId ? dossierItems.find((d) => d.orderItemId === exItemId) : undefined) ??
      (exSku ? dossierItems.find((d) => (d.skuCode ?? '').toUpperCase() === exSku) : undefined) ??
      (exProdId ? dossierItems.find((d) => d.productId === exProdId) : undefined) ??
      dossierItems[idx];

    if (!matched) {
      return existing;
    }

    const next: Record<string, unknown> = {
      ...existing,
      productName: matched.productName || existing.productName,
      productId: matched.productId ?? existing.productId ?? null,
      productSlug: matched.productSlug ?? existing.productSlug ?? null,
      imageUrl: matched.imageUrl ?? existing.imageUrl ?? null,
      skuCode: matched.skuCode ?? existing.skuCode ?? null,
      variantLabel: matched.variantLabel ?? existing.variantLabel ?? null,
      size: matched.size ?? existing.size ?? null,
      color: matched.color ?? existing.color ?? null,
      qty: matched.qty || existing.qty,
      unitPriceVnd: matched.unitPriceVnd ?? existing.unitPriceVnd,
    };
    delete next.id;
    delete next.attachmentId;
    return next;
  });
}

function buildSynthesizedVerifiedContextFromDossier(
  dossier: Record<string, unknown>,
  dossierItems: readonly NormalizedDossierLineItem[],
): Record<string, unknown> {
  const orderCode =
    typeof dossier.orderCode === 'string' && dossier.orderCode.trim()
      ? dossier.orderCode.trim()
      : null;
  const orderStatus =
    typeof dossier.status === 'string'
      ? dossier.status.trim().toUpperCase()
      : typeof dossier.orderStatus === 'string'
        ? dossier.orderStatus.trim().toUpperCase()
        : null;
  const deliveredAt =
    typeof dossier.deliveredAt === 'string' && dossier.deliveredAt.trim()
      ? dossier.deliveredAt.trim()
      : typeof dossier.delivered_at === 'string' && dossier.delivered_at.trim()
        ? dossier.delivered_at.trim()
        : null;
  const paidAt =
    typeof dossier.paidAt === 'string' && dossier.paidAt.trim()
      ? dossier.paidAt.trim()
      : typeof dossier.paid_at === 'string' && dossier.paid_at.trim()
        ? dossier.paid_at.trim()
        : null;
  const loyaltyTier =
    typeof dossier.loyaltyTier === 'string' && dossier.loyaltyTier.trim()
      ? dossier.loyaltyTier.trim().toUpperCase()
      : null;

  const eligibility = computeWhisperOrderReturnEligibility({
    status: orderStatus ?? 'UNKNOWN',
    deliveredAt,
    loyaltyTier,
  });
  const windowDays = loyaltyTier === 'GOLD' || loyaltyTier === 'PLATINUM' || loyaltyTier === 'DIAMOND' ? 14 : 7;
  const daysSinceDelivery = eligibility.daysSinceDelivery;
  const remainingReturnDays =
    daysSinceDelivery !== null ? windowDays - daysSinceDelivery : null;
  const isDelivered = orderStatus === 'DELIVERED' || orderStatus === 'COMPLETED';
  const eligible = isDelivered && remainingReturnDays !== null && remainingReturnDays >= 0;
  const totalRemainingQty = dossierItems.reduce(
    (sum, it) => sum + Math.max(0, it.remainingReturnableQty),
    0,
  );

  return {
    matched: true,
    matchedBy: 'ORDER_CODE',
    matchedReference: orderCode,
    orderCode,
    receiptNumber:
      typeof dossier.receiptNumber === 'string' ? dossier.receiptNumber : null,
    einvoiceNumber:
      typeof dossier.einvoiceNumber === 'string' ? dossier.einvoiceNumber : null,
    orderStatus,
    paymentStatus:
      typeof dossier.paymentStatus === 'string'
        ? dossier.paymentStatus
        : paidAt || isDelivered
          ? 'PAID'
          : null,
    grandTotalVnd:
      typeof dossier.grandTotalVnd === 'number' ? dossier.grandTotalVnd : null,
    paidAt,
    deliveredAt,
    loyaltyTier,
    customerName: dossier.customerName ?? null,
    customerPhone: dossier.customerPhone ?? null,
    shippingAddress: dossier.shippingAddress ?? null,
    returnPolicy: {
      windowDays,
      daysSinceDelivery,
      remainingReturnDays,
      hasFlashSaleOrRestrictedItem: dossierItems.some((i) => !i.isReturnable),
      eligible,
      reasonCode: !isDelivered
        ? 'ORDER_NOT_DELIVERED'
        : eligible
          ? 'ELIGIBLE'
          : 'RETURN_WINDOW_EXPIRED',
      eligibleItemCount: eligible ? dossierItems.filter((i) => i.isReturnable).length : 0,
      totalRemainingReturnableQty: eligible ? totalRemainingQty : 0,
      summaryVi: !isDelivered
        ? `Đơn hàng ${orderCode ?? ''} hiện ở trạng thái ${orderStatus ?? 'ĐANG XỬ LÝ'}.`
        : eligible
          ? `Đơn hàng ${orderCode ?? ''} còn ${remainingReturnDays} ngày trong hạn đổi trả ${windowDays} ngày & Bảo hành 365 ngày.`
          : `Đơn hàng ${orderCode ?? ''} đã qua hạn đổi trả ${windowDays} ngày${daysSinceDelivery !== null && daysSinceDelivery <= 365 ? ` (còn ${365 - daysSinceDelivery} ngày Bảo hành sửa chữa 365 ngày)` : ''}.`,
    },
    items: dossierItems.map((it) => ({ ...it })),
    appliedRuleIds: [],
  };
}

export async function enrichSessionDetailWithOrderDossier(
  ctx: AdminChatbotDossierContext,
  upstreamBody: unknown,
  matchedOrderCode: string,
  ocrAmountVnd: number | null,
  user: JwtAccessPayload,
  req: Request,
  correlationId: string,
): Promise<unknown> {
  const root = asRecord(upstreamBody);
  if (!root) {
    return upstreamBody;
  }
  const { dossier, hasMeaningfulOrder, confirmedOrderMissing } =
    await fetchAuthoritativeOrderDossierWithState(
      ctx,
      matchedOrderCode,
      ocrAmountVnd,
      user,
      req,
      correlationId,
    );

  // Evict stale cached order snapshots when order-rma explicitly confirmed 404 NOT_FOUND
  // (e.g. deleted legacy demo orders like #TX-202659401F Đầm Midi)
  if (confirmedOrderMissing) {
    const evictStaleSnapshot = (detail: Record<string, unknown>): Record<string, unknown> => {
      const next: Record<string, unknown> = {
        ...detail,
        verifiedOrderContext: null,
        orderDossier: null,
      };
      const sessionObj = asRecord(next.session);
      if (sessionObj) {
        const handoverObj = asRecord(sessionObj.handoverSummary);
        next.session = {
          ...sessionObj,
          verifiedOrderContext: null,
          orderDossier: null,
          attributedOrderCode: null,
          ...(handoverObj
            ? {
                handoverSummary: {
                  ...handoverObj,
                  orderCode: null,
                  verifiedOrderContext: null,
                },
              }
            : {}),
        };
      }
      return next;
    };

    const dataObj = asRecord(root.data);
    if (dataObj) {
      return {
        ...root,
        data: evictStaleSnapshot(dataObj),
      };
    }
    return evictStaleSnapshot(root);
  }

  if (!dossier) {
    return upstreamBody;
  }

  const adminHeaders = ctx.buildInternalAdminHeaders(user, req);
  const dossierItems = Array.isArray(dossier.items)
    ? (dossier.items as NormalizedDossierLineItem[])
    : [];

  const mergeIntoDetail = async (
    detail: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const next: Record<string, unknown> = {
      ...detail,
      orderDossier: dossier,
    };
    const sessionObj = asRecord(next.session);
    const handoverObj = asRecord(sessionObj?.handoverSummary);
    const existingVerified =
      asRecord(next.verifiedOrderContext) ??
      asRecord(sessionObj?.verifiedOrderContext) ??
      asRecord(handoverObj?.verifiedOrderContext);

    if (existingVerified) {
      let mergedItems = mergeDossierItemsIntoVerifiedItems(
        existingVerified.items,
        dossierItems,
      );
      if (
        mergedItems.some((it) => !it.imageUrl && (it.productId || it.productSlug)) &&
        dossierItems.length === 0
      ) {
        const enrichedFallback = await normalizeAndEnrichDossierOrderItems(
          ctx,
          mergedItems,
          matchedOrderCode,
          adminHeaders,
          correlationId,
        );
        if (enrichedFallback.length > 0) {
          mergedItems = enrichedFallback.map((it) => ({ ...it }));
        }
      }

      next.verifiedOrderContext = {
        ...existingVerified,
        ...(mergedItems.length > 0 ? { items: mergedItems } : {}),
        ...(dossier.receiptNumber && !existingVerified.receiptNumber
          ? { receiptNumber: dossier.receiptNumber }
          : {}),
        customerName: dossier.customerName ?? existingVerified.customerName ?? null,
        customerPhone: dossier.customerPhone ?? existingVerified.customerPhone ?? null,
        buyerPhone: dossier.buyerPhone ?? existingVerified.buyerPhone ?? null,
        shippingAddress: dossier.shippingAddress ?? existingVerified.shippingAddress ?? null,
        bankAccount: dossier.bankAccount ?? existingVerified.bankAccount ?? null,
        providerTxId: dossier.providerTxId ?? existingVerified.providerTxId ?? null,
        paidAmountVnd: dossier.paidAmountVnd ?? existingVerified.paidAmountVnd ?? null,
        ...(dossier.reconciliationDiffVnd !== null &&
        dossier.reconciliationDiffVnd !== undefined
          ? {
              reconciliationDiffVnd: dossier.reconciliationDiffVnd,
              amountDiffVnd: dossier.reconciliationDiffVnd,
              amountMatched: dossier.reconciliationDiffVnd === 0,
              reconciliationLabelVi: dossier.reconciliationLabelVi,
            }
          : {}),
      };
    } else if (hasMeaningfulOrder) {
      next.verifiedOrderContext = buildSynthesizedVerifiedContextFromDossier(
        dossier,
        dossierItems,
      );
    }

    if (sessionObj) {
      next.session = {
        ...sessionObj,
        orderDossier: dossier,
        ...(asRecord(next.verifiedOrderContext)
          ? { verifiedOrderContext: next.verifiedOrderContext }
          : {}),
      };
    }
    if (user.roles.includes(Role.SUPER_ADMIN) && Array.isArray(next.messages)) {
      const dossierCode =
        typeof dossier.orderCode === 'string' ? dossier.orderCode.trim().toUpperCase() : '';
      next.messages = next.messages.map((msg) => {
        const msgRec = asRecord(msg);
        if (!msgRec) return msg;
        const whisperMeta = asRecord(msgRec.whisperMetadata);
        if (!whisperMeta) return msg;
        const snap = asRecord(whisperMeta.orderSnapshotCard);
        const snapCode =
          typeof snap?.orderCode === 'string' ? snap.orderCode.trim().toUpperCase() : '';
        if (snap && dossierCode && snapCode === dossierCode) {
          return {
            ...msgRec,
            whisperMetadata: {
              ...whisperMeta,
              visibilityLevel: ChatProofViewLevel.FULL_UNREDACTED,
              orderSnapshotCard: {
                ...snap,
                ...(dossier.customerPhone ? { customerPhone: dossier.customerPhone } : {}),
                ...(dossier.shippingAddress ? { shippingAddress: dossier.shippingAddress } : {}),
                ...(dossier.customerName ? { customerName: dossier.customerName } : {}),
              },
            },
          };
        }
        return msgRec;
      });
    }
    return next;
  };

  const dataObj = asRecord(root.data);
  if (dataObj) {
    return {
      ...root,
      data: await mergeIntoDetail(dataObj),
    };
  }
  return mergeIntoDetail(root);
}

