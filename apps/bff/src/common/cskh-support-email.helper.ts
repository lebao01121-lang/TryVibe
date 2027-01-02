import {
  asRecord,
  boundedMapSet,
  ChatChannel,
  ChatMessageVisibility,
} from '@atelier/contracts';
import { isInternalWhisperCommandText } from '../admin/whisper-mentionable-orders.helper';
import type { BffConfig } from '../config/env';
import type { HttpProxyService } from './http-proxy.service';
import type { BffRedisService } from './redis.service';

export type CskhSupportEmailEventType =
  | 'HANDOVER_REQUESTED'
  | 'AGENT_REPLIED'
  | 'COMPENSATION_GRANTED'
  | 'SESSION_RESOLVED';

export interface CskhSupportEmailContext {
  config: BffConfig;
  proxy: HttpProxyService;
  redis?: BffRedisService;
}

export interface DispatchCskhSupportEmailInput {
  sessionId: string;
  correlationId: string;
  eventType: CskhSupportEmailEventType;
  eventId?: string | null;
  visibility?: string | null;
  authenticatedUserEmail?: string | null;
  authenticatedUserName?: string | null;
  customerUserId?: string | null;
  orderCode?: string | null;
  orderCustomerEmail?: string | null;
  orderCustomerName?: string | null;
  guestContactEmail?: string | null;
  guestContactName?: string | null;
  sessionPayload?: unknown;
  agentName?: string | null;
  messagePreview?: string | null;
  voucherCode?: string | null;
  discountLabel?: string | null;
  loyaltyPoints?: number | null;
}

const VALID_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SANDBOX_THREAD_RE = /^(?:sbx-|sandbox-)/i;
const GUEST_CONTACT_REDIS_TTL_SEC = 7 * 24 * 60 * 60;
const GUEST_CONTACT_FALLBACK_LIMIT = 512;

// shortcut: bounded 512-entry in-memory fallback when Redis is unavailable in unit tests, upgrade if multi-node non-Redis deployment is ever used
const guestSessionContactFallback = new Map<
  string,
  { email: string; customerName: string | null }
>();

export function normalizeValidEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length < 5 || trimmed.length > 254) return null;
  if (!VALID_EMAIL_RE.test(trimmed) || trimmed.toLowerCase().endsWith('.invalid')) {
    return null;
  }
  return trimmed;
}

function cleanOptionalText(raw: unknown, maxLen = 160): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed.slice(0, maxLen) : null;
}

export function formatVndCompact(amountVnd: number): string {
  const rounded = Math.max(0, Math.round(Number(amountVnd) || 0));
  return `${rounded.toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.')}₫`;
}

export function formatPromotionDiscountLabelVi(promo: Record<string, unknown>): string {
  const rawType = String(promo.discountType ?? promo.type ?? '')
    .trim()
    .toUpperCase();
  const discountPct = Number(promo.discountPercent ?? 0);
  const discountAmt = Number(promo.discountAmountVnd ?? 0);
  const discountVal = Number(promo.discountValue ?? 0);
  const maxDiscountVnd = Math.max(
    0,
    Math.round(Number(promo.maxDiscountVnd ?? promo.max_discount_vnd ?? 0) || 0),
  );

  if (rawType === 'FREESHIP' || rawType === 'FREE_SHIPPING') {
    const cap = maxDiscountVnd > 0 ? maxDiscountVnd : discountVal > 0 ? Math.round(discountVal) : 0;
    return cap > 0
      ? `Miễn phí vận chuyển (tối đa ${formatVndCompact(cap)})`
      : 'Miễn phí vận chuyển';
  }

  const isPercent =
    rawType === 'PERCENTAGE' ||
    rawType === 'PERCENT' ||
    (discountPct > 0 && discountPct <= 100 && discountAmt <= 0);
  if (isPercent) {
    const pct = discountPct > 0 ? discountPct : discountVal;
    if (Number.isFinite(pct) && pct > 0) {
      return maxDiscountVnd > 0
        ? `Giảm ${pct}% (tối đa ${formatVndCompact(maxDiscountVnd)})`
        : `Giảm ${pct}%`;
    }
  }

  const fixedVnd = Math.round(
    (Number.isFinite(discountAmt) && discountAmt > 0 ? discountAmt : discountVal) || 0,
  );
  if (fixedVnd > 0) {
    return `Giảm ${formatVndCompact(fixedVnd)}`;
  }
  return 'Ưu đãi đặc biệt từ TryVibe';
}

export function isWhisperOrInternalCskhMessage(
  content: string | null | undefined,
  visibility?: string | null,
): boolean {
  if (typeof visibility === 'string' && visibility.trim().length > 0) {
    if (visibility.trim().toUpperCase() !== ChatMessageVisibility.PUBLIC) {
      return true;
    }
  }
  if (typeof content === 'string' && content.trim().length > 0) {
    if (isInternalWhisperCommandText(content)) {
      return true;
    }
    if (
      /^(?:\s*)(?:@tryvibe(?:\s*ai)?|@ai|@troly|\/whisper)\b/i.test(content) ||
      /\bINTERNAL_WHISPER\b/i.test(content)
    ) {
      return true;
    }
  }
  return false;
}

export async function rememberGuestSessionContactEmail(
  redis: BffRedisService | undefined,
  sessionId: string,
  rawEmail: unknown,
  rawName?: unknown,
): Promise<void> {
  const cleanSessionId = sessionId.trim();
  const email = normalizeValidEmail(rawEmail);
  if (!cleanSessionId || !email) return;
  const customerName = cleanOptionalText(rawName, 140);
  boundedMapSet(
    guestSessionContactFallback,
    cleanSessionId,
    { email, customerName },
    GUEST_CONTACT_FALLBACK_LIMIT,
  );
  if (typeof redis?.setSafe === 'function') {
    await redis
      .setSafe(
        `cskh:session:contact:${cleanSessionId}`,
        JSON.stringify({ email, customerName }),
        GUEST_CONTACT_REDIS_TTL_SEC,
      )
      .catch(() => undefined);
  }
}

async function readRememberedGuestSessionContact(
  redis: BffRedisService | undefined,
  sessionId: string,
): Promise<{ email: string; customerName: string | null } | null> {
  if (typeof redis?.getSafe === 'function') {
    const raw = await redis.getSafe(`cskh:session:contact:${sessionId}`).catch(() => null);
    if (typeof raw === 'string' && raw.trim().length > 0) {
      try {
        const parsed = asRecord(JSON.parse(raw));
        const email = normalizeValidEmail(parsed?.email);
        if (email) {
          return {
            email,
            customerName: cleanOptionalText(parsed?.customerName, 140),
          };
        }
      } catch {
        // fall through to in-memory map
      }
    }
  }
  return guestSessionContactFallback.get(sessionId) ?? null;
}

function unwrapDataRecord(payload: unknown): Record<string, unknown> | null {
  const root = asRecord(payload);
  if (!root) return null;
  return asRecord(root.data) ?? root;
}

function extractSessionHints(payload: unknown): {
  isInternalOrSandbox: boolean;
  userId: string | null;
  orderCode: string | null;
  email: string | null;
  customerName: string | null;
} {
  const dataObj = unwrapDataRecord(payload);
  const sessionObj = asRecord(dataObj?.session) ?? dataObj;
  const handoverObj = asRecord(
    sessionObj?.handoverSummary ?? sessionObj?.handover_summary_jsonb,
  );
  const erpObj = asRecord(sessionObj?.erpContext ?? handoverObj?.erpContext);
  const profileObj = asRecord(
    sessionObj?.customerOrderProfile ?? handoverObj?.customerOrderProfile,
  );

  const channel = String(sessionObj?.channel ?? '')
    .trim()
    .toUpperCase();
  const extThread = String(
    sessionObj?.externalThreadId ?? sessionObj?.external_thread_id ?? '',
  ).trim();
  const isInternalOrSandbox =
    channel === ChatChannel.ADMIN_MCP ||
    sessionObj?.isSandboxSimulation === true ||
    sessionObj?.is_sandbox_simulation === true ||
    handoverObj?.isSandboxSimulation === true ||
    (extThread.length > 0 && SANDBOX_THREAD_RE.test(extThread));

  const userId =
    cleanOptionalText(
      sessionObj?.userId ??
        sessionObj?.user_id ??
        sessionObj?.ownerUserId ??
        handoverObj?.userId ??
        dataObj?.userId,
      128,
    ) ?? null;

  const recentOrders = Array.isArray(profileObj?.recentOrders)
    ? profileObj.recentOrders
    : [];
  const firstRecentOrderCode = asRecord(recentOrders[0])?.orderCode;

  const orderCode =
    cleanOptionalText(
      sessionObj?.orderCode ??
        sessionObj?.verifiedOrderCode ??
        sessionObj?.attributedOrderCode ??
        handoverObj?.orderCode ??
        handoverObj?.latestOrderCode ??
        erpObj?.orderCode ??
        profileObj?.latestOrderCode ??
        firstRecentOrderCode,
      64,
    ) ?? null;

  const email =
    normalizeValidEmail(handoverObj?.contactEmail) ??
    normalizeValidEmail(handoverObj?.customerEmail) ??
    normalizeValidEmail(sessionObj?.contactEmail) ??
    normalizeValidEmail(sessionObj?.customerEmail) ??
    null;

  const customerName =
    cleanOptionalText(
      handoverObj?.customerName ??
        handoverObj?.contactName ??
        sessionObj?.customerName ??
        sessionObj?.visitorName,
      140,
    ) ?? null;

  return { isInternalOrSandbox, userId, orderCode, email, customerName };
}

export async function resolveAndDispatchCskhSupportEmailNonFatal(
  ctx: CskhSupportEmailContext,
  input: DispatchCskhSupportEmailInput,
): Promise<boolean> {
  try {
    const sessionId = input.sessionId.trim();
    if (!sessionId) return false;

    if (
      input.eventType === 'AGENT_REPLIED' &&
      isWhisperOrInternalCskhMessage(input.messagePreview, input.visibility)
    ) {
      return false;
    }

    let hints = extractSessionHints(input.sessionPayload);
    if (hints.isInternalOrSandbox) {
      return false;
    }

    let userId = cleanOptionalText(input.customerUserId, 128) ?? hints.userId;
    let orderCode = cleanOptionalText(input.orderCode, 64) ?? hints.orderCode;
    let embeddedEmail = hints.email;
    let embeddedName = hints.customerName;

    const internalHeaders: Record<string, string> = {
      'x-internal-secret': ctx.config.internalServiceSecret,
      'x-correlation-id': input.correlationId,
    };

    const hasDirectEmailCandidate =
      Boolean(normalizeValidEmail(input.authenticatedUserEmail)) ||
      Boolean(normalizeValidEmail(input.orderCustomerEmail)) ||
      Boolean(normalizeValidEmail(input.guestContactEmail)) ||
      Boolean(embeddedEmail);

    if (!hasDirectEmailCandidate && !userId && !orderCode) {
      const mcpUrl =
        ctx.config.upstreams?.mcpCopilotUrl || ctx.config.mcpCopilotUrl;
      if (mcpUrl) {
        const sessionRes = await Promise.resolve(
          ctx.proxy.request({
            method: 'GET',
            url: `${mcpUrl}/v1/chatbot/sessions/${encodeURIComponent(sessionId)}`,
            correlationId: input.correlationId,
            timeoutMs: 2_500,
            disableRetry: true,
            extraHeaders: internalHeaders,
          }),
        ).catch(() => null);
        if (sessionRes?.ok) {
          hints = extractSessionHints(sessionRes.body);
          if (hints.isInternalOrSandbox) return false;
          userId = userId ?? hints.userId;
          orderCode = orderCode ?? hints.orderCode;
          embeddedEmail = embeddedEmail ?? hints.email;
          embeddedName = embeddedName ?? hints.customerName;
        }
      }
    }

    // Priority (a): Authenticated customer account email
    let resolvedEmail = normalizeValidEmail(input.authenticatedUserEmail);
    let resolvedName = cleanOptionalText(input.authenticatedUserName, 140);

    if (!resolvedEmail && userId) {
      const authBaseUrl = ctx.config.upstreams?.authCustomerUrl;
      if (authBaseUrl) {
        const userRes = await Promise.resolve(
          ctx.proxy.request({
            method: 'GET',
            url: `${authBaseUrl}/internal/auth/users/${encodeURIComponent(userId)}/checkout-profile`,
            correlationId: input.correlationId,
            timeoutMs: 2_500,
            disableRetry: true,
            extraHeaders: internalHeaders,
          }),
        ).catch(() => null);
        if (userRes?.ok) {
          const userData = unwrapDataRecord(userRes.body);
          resolvedEmail = normalizeValidEmail(userData?.email);
          resolvedName =
            resolvedName ??
            cleanOptionalText(userData?.fullName ?? userData?.full_name, 140);
        }
      }
    }

    // Priority (b): Customer email on the order bound to the chat session
    if (!resolvedEmail) {
      resolvedEmail = normalizeValidEmail(input.orderCustomerEmail);
      resolvedName =
        resolvedName ?? cleanOptionalText(input.orderCustomerName, 140);
    }

    if (!resolvedEmail && orderCode) {
      const orderBaseUrl =
        ctx.config.orderRmaServiceUrl || ctx.config.upstreams?.orderRmaUrl;
      if (orderBaseUrl) {
        const orderRes = await Promise.resolve(
          ctx.proxy.request({
            method: 'GET',
            url: `${orderBaseUrl}/v1/orders/${encodeURIComponent(orderCode)}`,
            correlationId: input.correlationId,
            timeoutMs: 2_500,
            disableRetry: true,
            extraHeaders: internalHeaders,
          }),
        ).catch(() => null);
        if (orderRes?.ok) {
          const orderData = unwrapDataRecord(orderRes.body);
          const orderObj = asRecord(orderData?.order) ?? orderData;
          resolvedEmail =
            normalizeValidEmail(orderObj?.customerEmail) ??
            normalizeValidEmail(orderObj?.customer_email) ??
            normalizeValidEmail(orderObj?.shippingEmail) ??
            normalizeValidEmail(orderObj?.email);
          resolvedName =
            resolvedName ??
            cleanOptionalText(
              orderObj?.customerName ??
                orderObj?.customer_name ??
                orderObj?.recipientName ??
                orderObj?.shippingFullName,
              140,
            );
        }
      }
    }

    // Priority (c): Guest contactEmail supplied on handover (or cached for session)
    if (!resolvedEmail) {
      resolvedEmail =
        normalizeValidEmail(input.guestContactEmail) ?? embeddedEmail;
      resolvedName =
        resolvedName ??
        cleanOptionalText(input.guestContactName, 140) ??
        embeddedName;
    }
    if (!resolvedEmail) {
      const remembered = await readRememberedGuestSessionContact(
        ctx.redis,
        sessionId,
      );
      if (remembered) {
        resolvedEmail = remembered.email;
        resolvedName = resolvedName ?? remembered.customerName;
      }
    }

    if (!resolvedEmail) {
      return false;
    }

    const notifyBaseUrl =
      ctx.config.notifyReviewServiceUrl || ctx.config.upstreams?.notifyReviewUrl;
    if (!notifyBaseUrl) {
      return false;
    }

    const cleanPreview = cleanOptionalText(input.messagePreview, 280);
    const cleanAgentName = cleanOptionalText(input.agentName, 140);
    const cleanVoucherCode = cleanOptionalText(input.voucherCode, 64);
    const cleanDiscountLabel = cleanOptionalText(input.discountLabel, 160);
    const cleanEventId = cleanOptionalText(input.eventId, 128);
    const cleanPoints =
      typeof input.loyaltyPoints === 'number' &&
      Number.isFinite(input.loyaltyPoints) &&
      input.loyaltyPoints > 0
        ? Math.round(input.loyaltyPoints)
        : null;

    const notifyRes = await Promise.resolve(
      ctx.proxy.request({
        method: 'POST',
        url: `${notifyBaseUrl}/internal/notify/cskh-support`,
        correlationId: input.correlationId,
        timeoutMs: 5_000,
        disableRetry: true,
        extraHeaders: internalHeaders,
        body: {
          ...(cleanEventId ? { eventId: cleanEventId } : {}),
          sessionId,
          eventType: input.eventType,
          customerEmail: resolvedEmail,
          ...(resolvedName ? { customerName: resolvedName } : {}),
          ...(orderCode ? { orderCode } : {}),
          ...(cleanAgentName ? { agentName: cleanAgentName } : {}),
          ...(cleanPreview ? { messagePreview: cleanPreview } : {}),
          ...(cleanVoucherCode ? { voucherCode: cleanVoucherCode } : {}),
          ...(cleanDiscountLabel ? { discountLabel: cleanDiscountLabel } : {}),
          ...(cleanPoints !== null ? { loyaltyPoints: cleanPoints } : {}),
        },
      }),
    ).catch(() => null);

    return Boolean(notifyRes?.ok);
  } catch {
    return false;
  }
}
