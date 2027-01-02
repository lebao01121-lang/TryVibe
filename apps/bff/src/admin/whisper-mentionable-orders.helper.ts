import {
  asRecord,
  CustomerOrderMentionItemSchema,
  DEFAULT_WHISPER_QUICK_PROMPTS,
  MentionableOrdersResponseSchema,
  WhisperReturnEligibilityHint,
  type CustomerOrderMentionItem,
  type MentionableOrdersResponse,
} from '@atelier/contracts';

const MS_PER_DAY = 86_400_000;
const STANDARD_RETURN_WINDOW_DAYS = 7;
const VIP_RETURN_WINDOW_DAYS = 14;
const VIP_LOYALTY_TIERS: ReadonlySet<string> = new Set(['GOLD', 'DIAMOND']);

const CANCELLED_STATUSES: ReadonlySet<string> = new Set([
  'CANCELLED',
  'REFUNDED',
  'FAILED_OUT_OF_STOCK',
  'LATE_PAYMENT_NEEDS_REFUND',
]);

const DELIVERED_STATUSES: ReadonlySet<string> = new Set(['DELIVERED', 'COMPLETED']);

const NOT_DELIVERED_STATUSES: ReadonlySet<string> = new Set([
  'PENDING',
  'PENDING_PAYMENT',
  'PENDING_RESERVATION',
  'AWAITING_PAYMENT',
  'PAYMENT_PENDING',
  'CONFIRMED',
  'PACKING',
  'SHIPPING',
  'SHIPPED',
]);

export const DEFAULT_MENTIONABLE_ORDERS_LIMIT = 8;
export const DEFAULT_MENTIONABLE_ORDERS_CACHE_TTL_MS = 20_000;
export const DEFAULT_MENTIONABLE_ORDERS_CACHE_MAX_ENTRIES = 300;

/**
 * Matches internal AI whisper commands typed at the start of a message so they
 * can NEVER be accidentally routed to the public customer `/reply` endpoint.
 */
const INTERNAL_WHISPER_COMMAND_RE =
  /^@(?:tryvibe(?:\s*ai)?|tryvbie(?:\s*ai)?|tryvib(?:\s*ai)?|ai|troly|tro\s+ly|trợ\s*lý)\b/iu;

const ORDER_CODE_EXTRACT_RE = /#?\b(ORD-[A-Z0-9-]{3,})\b/gi;

export function isInternalWhisperCommandText(content: string): boolean {
  const trimmed = content.trim();
  if (!trimmed.startsWith('@')) {
    return false;
  }
  return INTERNAL_WHISPER_COMMAND_RE.test(trimmed);
}

export function extractMentionedOrderCodesFromPrompt(
  promptText: string,
  explicitCodes?: readonly string[] | null,
): string[] {
  const out: string[] = [];
  const pushCode = (raw: string): void => {
    const cleaned = raw.trim().replace(/^#+/, '').toUpperCase();
    if (cleaned.length >= 4 && !out.includes(cleaned) && out.length < 10) {
      out.push(cleaned);
    }
  };

  if (Array.isArray(explicitCodes)) {
    for (const code of explicitCodes) {
      if (typeof code === 'string') {
        pushCode(code);
      }
    }
  }

  if (typeof promptText === 'string' && promptText.trim().length > 0) {
    ORDER_CODE_EXTRACT_RE.lastIndex = 0;
    let match = ORDER_CODE_EXTRACT_RE.exec(promptText);
    while (match !== null) {
      if (match[1]) {
        pushCode(match[1]);
      }
      match = ORDER_CODE_EXTRACT_RE.exec(promptText);
    }
  }

  return out;
}

interface CacheEntry<T> {
  value: T;
  expiresAtMs: number;
}

/**
 * Lightweight 20-second in-memory LRU cache keyed by `sessionId + roleScope + q`.
 * Uses lazy expiration & bounded Map eviction (zero `setInterval` timers, cleanly cleared on shutdown).
 */
export class MentionableOrdersLruCache<T = MentionableOrdersResponse> {
  private readonly entries = new Map<string, CacheEntry<T>>();

  constructor(
    private readonly ttlMs: number = DEFAULT_MENTIONABLE_ORDERS_CACHE_TTL_MS,
    private readonly maxEntries: number = DEFAULT_MENTIONABLE_ORDERS_CACHE_MAX_ENTRIES,
  ) {}

  static buildKey(sessionId: string, roleScope: string, query?: string | null): string {
    const normalizedSession = sessionId.trim();
    const normalizedRole = roleScope.trim().toUpperCase();
    const normalizedQuery = (query ?? '').trim().replace(/^#+/, '').toUpperCase();
    return `${normalizedSession}::${normalizedRole}::${normalizedQuery}`;
  }

  get(key: string, nowMs: number = Date.now()): T | null {
    const entry = this.entries.get(key);
    if (!entry) {
      return null;
    }
    if (entry.expiresAtMs <= nowMs) {
      this.entries.delete(key);
      return null;
    }
    // Refresh LRU recency order
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: T, nowMs: number = Date.now()): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      // Prune expired entries first, then evict least-recently-used key
      for (const [k, entry] of this.entries.entries()) {
        if (entry.expiresAtMs <= nowMs) {
          this.entries.delete(k);
        }
      }
      while (this.entries.size >= this.maxEntries) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey === undefined) {
          break;
        }
        this.entries.delete(oldestKey);
      }
    }

    this.entries.set(key, {
      value,
      expiresAtMs: nowMs + this.ttlMs,
    });
  }

  clear(): void {
    this.entries.clear();
  }

  size(): number {
    return this.entries.size;
  }
}


function pickOptionalString(...candidates: unknown[]): string | null {
  for (const raw of candidates) {
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
  }
  return null;
}

function pickOptionalUpper(...candidates: unknown[]): string | null {
  const str = pickOptionalString(...candidates);
  return str ? str.toUpperCase() : null;
}

function pickOptionalIso(...candidates: unknown[]): string | null {
  for (const raw of candidates) {
    if (raw instanceof Date && Number.isFinite(raw.getTime())) {
      return raw.toISOString();
    }
    if (typeof raw === 'string' && raw.trim().length > 0) {
      const parsed = Date.parse(raw.trim());
      if (Number.isFinite(parsed)) {
        return new Date(parsed).toISOString();
      }
    }
  }
  return null;
}

function pickNonNegativeNumber(...candidates: unknown[]): number | null {
  for (const raw of candidates) {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
      return Math.round(raw);
    }
    if (typeof raw === 'string' && raw.trim().length > 0) {
      const parsed = Number(raw.trim());
      if (Number.isFinite(parsed) && parsed >= 0) {
        return Math.round(parsed);
      }
    }
  }
  return null;
}

export function computeWhisperOrderReturnEligibility(params: {
  status: string | null | undefined;
  deliveredAt: string | null | undefined;
  loyaltyTier?: string | null;
  nowMs?: number;
}): {
  daysSinceDelivery: number | null;
  returnEligibleHint: WhisperReturnEligibilityHint;
} {
  const normalizedStatus = (params.status ?? '').trim().toUpperCase();
  const nowMs = params.nowMs ?? Date.now();

  if (CANCELLED_STATUSES.has(normalizedStatus)) {
    return {
      daysSinceDelivery: null,
      returnEligibleHint: WhisperReturnEligibilityHint.CANCELLED,
    };
  }

  const deliveredIso = pickOptionalIso(params.deliveredAt);
  if (DELIVERED_STATUSES.has(normalizedStatus) || deliveredIso !== null) {
    if (!deliveredIso) {
      return {
        daysSinceDelivery: null,
        returnEligibleHint: WhisperReturnEligibilityHint.UNKNOWN,
      };
    }
    const deliveredMs = Date.parse(deliveredIso);
    const daysSinceDelivery = Math.max(0, Math.floor((nowMs - deliveredMs) / MS_PER_DAY));
    const normalizedTier = (params.loyaltyTier ?? '').trim().toUpperCase();
    const windowDays = VIP_LOYALTY_TIERS.has(normalizedTier)
      ? VIP_RETURN_WINDOW_DAYS
      : STANDARD_RETURN_WINDOW_DAYS;

    return {
      daysSinceDelivery,
      returnEligibleHint:
        daysSinceDelivery <= windowDays
          ? WhisperReturnEligibilityHint.IN_WINDOW
          : WhisperReturnEligibilityHint.EXPIRED,
    };
  }

  if (NOT_DELIVERED_STATUSES.has(normalizedStatus)) {
    return {
      daysSinceDelivery: null,
      returnEligibleHint: WhisperReturnEligibilityHint.NOT_DELIVERED,
    };
  }

  return {
    daysSinceDelivery: null,
    returnEligibleHint: WhisperReturnEligibilityHint.UNKNOWN,
  };
}

export interface SessionMentionContext {
  channel: string | null;
  customerUserId: string | null;
  guestSessionId: string | null;
  customerEmail: string | null;
  customerPhone: string | null;
  loyaltyTier: string | null;
  activeOrderCodes: string[];
  fallbackRecentOrders: Record<string, unknown>[];
}

export function extractSessionMentionContext(sessionBody: unknown): SessionMentionContext {
  const root = asRecord(sessionBody);
  const dataObj = asRecord(root?.data) ?? root;
  if (!dataObj) {
    return {
      channel: null,
      customerUserId: null,
      guestSessionId: null,
      customerEmail: null,
      customerPhone: null,
      loyaltyTier: null,
      activeOrderCodes: [],
      fallbackRecentOrders: [],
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
  const orderProfile =
    asRecord(dataObj.customerOrderProfile) ??
    asRecord(sessionObj.customerOrderProfile) ??
    asRecord(handoverObj?.customerOrderProfile);
  const orderDossier =
    asRecord(dataObj.orderDossier) ?? asRecord(sessionObj.orderDossier);

  const activeOrderCodes: string[] = [];
  const addOrderCode = (candidate: unknown): void => {
    const code = pickOptionalUpper(candidate)?.replace(/^#+/, '');
    if (code && code.length >= 4 && !activeOrderCodes.includes(code)) {
      activeOrderCodes.push(code);
    }
  };

  // Priority order: verified order -> ERP cross-check -> attachments -> attributed -> handover
  addOrderCode(verifiedCtx?.orderCode);
  addOrderCode(crossCheck?.matchedOrderCode);

  const attachmentSources: unknown[] = [];
  if (Array.isArray(dataObj.attachments)) {
    attachmentSources.push(...dataObj.attachments);
  }
  if (Array.isArray(sessionObj.attachments)) {
    attachmentSources.push(...sessionObj.attachments);
  }
  if (Array.isArray(dataObj.messages)) {
    for (const msg of dataObj.messages) {
      const msgRec = asRecord(msg);
      if (msgRec && Array.isArray(msgRec.attachments)) {
        attachmentSources.push(...msgRec.attachments);
      }
    }
  }
  for (const att of attachmentSources) {
    const attRec = asRecord(att);
    if (!attRec) continue;
    const attVerified = asRecord(attRec.verifiedOrderContext);
    addOrderCode(attRec.matchedOrderCode);
    addOrderCode(attVerified?.orderCode);
    addOrderCode(attRec.orderCode);
  }

  addOrderCode(sessionObj.attributedOrderCode ?? sessionObj.attributed_order_code);
  addOrderCode(handoverObj?.orderCode);
  addOrderCode(orderDossier?.orderCode);

  const fallbackRecentOrders: Record<string, unknown>[] = [];
  if (Array.isArray(orderProfile?.recentOrders)) {
    for (const entry of orderProfile.recentOrders) {
      const rec = asRecord(entry);
      if (rec) {
        fallbackRecentOrders.push(rec);
      }
    }
  }

  return {
    channel: pickOptionalUpper(sessionObj.channel, dataObj.channel),
    customerUserId: pickOptionalString(
      sessionObj.userId,
      sessionObj.user_id,
      dataObj.userId,
      dataObj.user_id,
    ),
    guestSessionId: pickOptionalString(
      sessionObj.guestSessionId,
      sessionObj.guest_session_id,
      dataObj.guestSessionId,
      dataObj.guest_session_id,
    ),
    customerEmail: pickOptionalString(
      sessionObj.customerEmail,
      orderDossier?.customerEmail,
      verifiedCtx?.customerEmail,
    ),
    customerPhone: pickOptionalString(
      sessionObj.customerPhone,
      orderDossier?.customerPhone,
      verifiedCtx?.customerPhone,
    ),
    loyaltyTier: pickOptionalUpper(
      sessionObj.loyaltyTier,
      verifiedCtx?.loyaltyTier,
      orderProfile?.loyaltyTier,
    ),
    activeOrderCodes,
    fallbackRecentOrders,
  };
}

export function extractOrderRecordsFromProxyBody(body: unknown): Record<string, unknown>[] {
  const filterRecords = (arr: unknown[]): Record<string, unknown>[] =>
    arr.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)));

  if (Array.isArray(body)) {
    return filterRecords(body);
  }
  const root = asRecord(body);
  if (!root) {
    return [];
  }
  if (Array.isArray(root.data)) {
    return filterRecords(root.data);
  }
  const dataRec = asRecord(root.data);
  if (dataRec) {
    if (Array.isArray(dataRec.orders)) {
      return filterRecords(dataRec.orders);
    }
    if (Array.isArray(dataRec.items)) {
      return filterRecords(dataRec.items);
    }
    const singleOrder = asRecord(dataRec.order) ?? dataRec;
    if (pickOptionalUpper(singleOrder.orderCode, singleOrder.order_code)) {
      return [singleOrder];
    }
  }
  if (Array.isArray(root.orders)) {
    return filterRecords(root.orders);
  }
  if (Array.isArray(root.items)) {
    return filterRecords(root.items);
  }
  if (pickOptionalUpper(root.orderCode, root.order_code)) {
    return [root];
  }
  return [];
}

export function extractPrimaryReceiptNumber(receiptsBody: unknown): string | null {
  const extractList = (body: unknown): Record<string, unknown>[] => {
    if (Array.isArray(body)) {
      return body.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)));
    }
    const root = asRecord(body);
    if (!root) return [];
    const data = root.data !== undefined ? root.data : root;
    if (Array.isArray(data)) {
      return data.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)));
    }
    const dataObj = asRecord(data);
    const list = dataObj?.items ?? dataObj?.receipts;
    return Array.isArray(list)
      ? list.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)))
      : [];
  };

  const receipts = extractList(receiptsBody);
  if (receipts.length === 0) {
    return null;
  }
  const primary =
    receipts.find((r) => {
      const rt = String(r.receiptType ?? r.receipt_type ?? '').trim().toUpperCase();
      return rt === 'PAYMENT' || rt === 'COD_COLLECTED';
    }) ?? receipts[0];

  return pickOptionalString(primary?.receiptNumber, primary?.receipt_number);
}

function summarizeRawOrderItems(order: Record<string, unknown>): {
  itemCount: number;
  primaryItemName: string | null;
} {
  const rawItems = Array.isArray(order.items) ? order.items : null;
  if (rawItems && rawItems.length > 0) {
    let itemCount = 0;
    let primaryItemName: string | null = null;
    for (const rawItem of rawItems) {
      const item = asRecord(rawItem);
      if (!item) continue;
      const qty = Math.max(
        1,
        pickNonNegativeNumber(item.qty, item.quantity) ?? 1,
      );
      itemCount += qty;
      if (!primaryItemName) {
        primaryItemName =
          pickOptionalString(
            item.productName,
            item.product_name,
            item.itemName,
            item.name,
            item.title,
          )?.slice(0, 200) ?? null;
      }
    }
    return { itemCount, primaryItemName };
  }

  return {
    itemCount: pickNonNegativeNumber(order.itemCount, order.itemsCount, order.item_count) ?? 0,
    primaryItemName:
      pickOptionalString(
        order.primaryItemName,
        order.primary_item_name,
        order.productName,
      )?.slice(0, 200) ?? null,
  };
}

export function buildMentionableOrdersResponse(params: {
  sessionId: string;
  rawOrders: readonly Record<string, unknown>[];
  fallbackRecentOrders?: readonly Record<string, unknown>[];
  receiptNumbersByOrderCode?: ReadonlyMap<string, string>;
  activeOrderCodes: readonly string[];
  query?: string | null;
  loyaltyTier?: string | null;
  maxItems?: number;
  nowMs?: number;
}): MentionableOrdersResponse {
  const nowMs = params.nowMs ?? Date.now();
  const maxItems = Math.max(1, Math.min(params.maxItems ?? DEFAULT_MENTIONABLE_ORDERS_LIMIT, 15));
  const primaryActiveCode = params.activeOrderCodes[0]?.toUpperCase() ?? null;
  const activeSet = new Set(params.activeOrderCodes.map((c) => c.trim().toUpperCase()));

  const mergedByCode = new Map<string, Record<string, unknown>>();
  for (const fallback of params.fallbackRecentOrders ?? []) {
    const code = pickOptionalUpper(fallback.orderCode, fallback.order_code);
    if (code) {
      mergedByCode.set(code, fallback);
    }
  }
  for (const order of params.rawOrders) {
    const code = pickOptionalUpper(order.orderCode, order.order_code);
    if (!code) continue;
    const prev = mergedByCode.get(code);
    mergedByCode.set(code, prev ? { ...prev, ...order } : order);
  }

  const normalizedQuery = (params.query ?? '').trim().replace(/^#+/, '').toLowerCase();
  const candidates: Array<{ item: CustomerOrderMentionItem; sortTimeMs: number }> = [];

  for (const [orderCode, raw] of mergedByCode.entries()) {
    const status =
      pickOptionalUpper(raw.status, raw.orderStatus, raw.order_status) ?? 'UNKNOWN';
    const createdAt = pickOptionalIso(raw.createdAt, raw.created_at, raw.paidAt, raw.paid_at);
    const deliveredAt = pickOptionalIso(raw.deliveredAt, raw.delivered_at);
    const orderLoyaltyTier =
      pickOptionalUpper(raw.loyaltyTier, raw.loyalty_tier) ?? params.loyaltyTier ?? null;
    const eligibility = computeWhisperOrderReturnEligibility({
      status,
      deliveredAt,
      loyaltyTier: orderLoyaltyTier,
      nowMs,
    });

    const totalVnd =
      pickNonNegativeNumber(
        raw.grandTotalVnd,
        raw.totalAmountVnd,
        raw.totalVnd,
        raw.grand_total_vnd,
        raw.total_amount_vnd,
        raw.finalTotalVnd,
      ) ?? 0;

    const { itemCount, primaryItemName } = summarizeRawOrderItems(raw);
    const receiptNumber =
      params.receiptNumbersByOrderCode?.get(orderCode) ??
      pickOptionalString(raw.receiptNumber, raw.receipt_number);
    const paymentStatus = pickOptionalUpper(raw.paymentStatus, raw.payment_status);
    const shippingObj = asRecord(
      raw.shippingAddress ?? raw.shipping_address ?? raw.shipping_address_jsonb,
    );
    const recipientName = pickOptionalString(
      shippingObj?.recipientName,
      shippingObj?.recipient_name,
      shippingObj?.fullName,
    );
    const customerPhone = pickOptionalString(
      raw.customerPhone,
      raw.customer_phone,
      raw.buyerPhone,
      raw.phone,
      shippingObj?.phone,
      shippingObj?.recipientPhone,
    );
    const customerEmail = pickOptionalString(
      raw.customerEmail,
      raw.customer_email,
      raw.buyerEmail,
      raw.email,
      shippingObj?.email,
    );
    const customerName = pickOptionalString(
      raw.customerName,
      raw.customer_name,
      raw.buyerName,
      recipientName,
    );

    const parsedItem = CustomerOrderMentionItemSchema.parse({
      orderCode,
      status,
      createdAt,
      deliveredAt,
      daysSinceDelivery: eligibility.daysSinceDelivery,
      totalVnd,
      itemCount,
      primaryItemName,
      receiptNumber,
      returnEligibleHint: eligibility.returnEligibleHint,
      isSessionActiveOrder: activeSet.has(orderCode),
      ...(paymentStatus ? { paymentStatus } : {}),
      ...(customerName ? { customerName } : {}),
    });

    if (normalizedQuery.length > 0) {
      const haystack = [
        parsedItem.orderCode,
        parsedItem.receiptNumber ?? '',
        parsedItem.primaryItemName ?? '',
        parsedItem.status,
        parsedItem.customerName ?? '',
        recipientName ?? '',
        customerEmail ?? '',
        customerPhone ?? '',
      ]
        .join(' ')
        .toLowerCase();
      const queryDigits = normalizedQuery.replace(/\D/g, '');
      const phoneDigits = (customerPhone ?? '').replace(/\D/g, '');
      const matchesPhoneDigits =
        queryDigits.length >= 3 && phoneDigits.includes(queryDigits);
      if (!haystack.includes(normalizedQuery) && !matchesPhoneDigits) {
        continue;
      }
    }

    const sortTimeMs =
      (createdAt ? Date.parse(createdAt) : NaN) ||
      (deliveredAt ? Date.parse(deliveredAt) : NaN) ||
      0;

    candidates.push({
      item: parsedItem,
      sortTimeMs: Number.isFinite(sortTimeMs) ? sortTimeMs : 0,
    });
  }

  candidates.sort((a, b) => {
    const aIsPrimary = primaryActiveCode !== null && a.item.orderCode === primaryActiveCode;
    const bIsPrimary = primaryActiveCode !== null && b.item.orderCode === primaryActiveCode;
    if (aIsPrimary !== bIsPrimary) {
      return aIsPrimary ? -1 : 1;
    }
    if (a.item.isSessionActiveOrder !== b.item.isSessionActiveOrder) {
      return a.item.isSessionActiveOrder ? -1 : 1;
    }
    if (a.sortTimeMs !== b.sortTimeMs) {
      return b.sortTimeMs - a.sortTimeMs;
    }
    return b.item.orderCode.localeCompare(a.item.orderCode);
  });

  const orders = candidates.slice(0, maxItems).map((c) => c.item);
  const resolvedActiveOrderCode =
    orders.find((o) => o.isSessionActiveOrder)?.orderCode ?? primaryActiveCode;

  return MentionableOrdersResponseSchema.parse({
    sessionId: params.sessionId,
    orders,
    activeOrderCode: resolvedActiveOrderCode,
    quickPrompts: [...DEFAULT_WHISPER_QUICK_PROMPTS],
  });
}
