import {
  BRAND_IDENTITY,
  ChatAttachmentType,
  ChatCompensationActionType,
  ChatComplaintCategory,
  ChatPriorityTier,
  ChatRagStatus,
  ChatSenderType,
  ChatSessionStatus,
  ConversationalIntentCategory,
  ReceiptForensicsVerdict,
  ReceiptMissingRequiredField,
  SizeExchangeResolutionStatus,
  StockStatusSummary,
  foldVietnamese,
  type ChatCompensationResult,
  type ChatSessionDto,
  type ProductSpuDto,
  type VerifiedOrderProofContext,
} from '@atelier/contracts';
import type { BodyProfileFitPreference } from '@/components/AnatomicalFitVisualizer';
import {
  extractSizeExchangeCards,
  isEvidenceRetakeVerdict,
  normalizeStorefrontChatErrorMessage,
  type ChatReceiptAttachment,
  type ChatRecommendedProduct,
  type UiChatMessage,
} from './storefront-chat-api';

export const CANONICAL_SIZE_ORDER = ['XS', 'S', 'M', 'L', 'XL', 'XXL'] as const;
export const MAX_CHAT_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const ALLOWED_ATTACHMENT_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
]);
export const ALLOWED_ATTACHMENT_EXT_RE = /\.(jpe?g|png|webp)$/i;
export const ORDER_CODE_IN_TEXT_RE = /\b(ORD-[A-Z0-9-]{4,32})\b/i;

export const CHAT_PENDING_RESPONSE_WATCHDOG_MS = 25_000;
export const CHAT_DISCONNECTED_RECOVERY_SYNC_MS = 25_000;

export const STOREFRONT_CHAT_DEFAULT_PLACEHOLDER_VI = 'Nhắn cho TryVibe AI...';

export const STOREFRONT_CHAT_ATTACHMENT_UPLOADING_COPY_VI =
  'Đang kiểm định & tự động che thông tin nhạy cảm...';

const SMALL_TALK_INTENT_SET: ReadonlySet<string> = new Set([
  ConversationalIntentCategory.SMALL_TALK_GREETING,
  ConversationalIntentCategory.SMALL_TALK_THANKS_ACK,
  ConversationalIntentCategory.SMALL_TALK_FAREWELL,
]);

const PURE_GREETING_OR_SMALL_TALK_USER_RE =
  /^(?:xin\s+)?(?:chao|hello|hi|hey|helo|alo|chao\s+(?:ban|shop|ad|tryvibe|em|anh|chi)|chao\s+buoi\s+(?:sang|chieu|toi)|cam\s+on|thank(?:s|\s+you)?|ok(?:e|ay)?|vang|da|tam\s+biet|bye|goodbye|hen\s+gap\s+lai)(?:\s+(?:nha|nhe|a|ban|shop|ad|oi|em|anh|chi|tryvibe|nhieu|rat\s+nhieu))*[!.,?~\s]*$/;

const SMALL_TALK_REPLY_OPENING_RE =
  /(?:chao\s+(?:ban|quy\s+khach|anh|chi)|xin\s+chao|rat\s+vui\s+duoc\s+(?:don\s+tiep|ho\s+tro)|minh\s+(?:co\s+the|san\s+sang)\s+(?:giup|ho\s+tro)\s+gi|ban\s+(?:can|muon)\s+(?:minh\s+)?(?:giup|ho\s+tro|tu\s+van)\s+gi|khong\s+co\s+gi\s+a|hen\s+gap\s+lai)/;

const CONCRETE_RESOLUTION_SIGNAL_RE =
  /(?:\bord-[a-z0-9-]{3,}\b|\brma-[a-z0-9-]{3,}\b|da\s+(?:doi\s+soat|xac\s+nhan|ghi\s+nhan|tiep\s+nhan|tao\s+(?:phieu|yeu\s+cau)|khoi\s+phuc|hoan\s+tat|hoan\s+tien|cap\s+voucher)|du\s+dieu\s+kien\s+doi|chinh\s+sach\s+doi\s+tra|quy\s+trinh\s+(?:doi|tra|hoan\s+tien))/;

const CLARIFYING_REQUEST_RE =
  /(?:cho\s+(?:minh|shop|tryvibe)\s+(?:xin|biet)|vui\s+long\s+(?:cung\s+cap|gui|nhap|chup\s+lai|xac\s+thuc|chon)|gui\s+(?:giup|lai)\s+(?:minh|shop)|ban\s+hay\s+(?:cung\s+cap|gui|nhap|chup\s+lai|chon)|can\s+them\s+thong\s+tin|chup\s+lai\s+(?:anh|bien\s+lai|hoa\s+don)|nhap\s+ma\s+don|xac\s+thuc\s+otp|ban\s+dang\s+quan\s+tam\s+(?:san\s+pham|mau|size)\s+nao|ban\s+can\s+(?:minh\s+)?(?:ho\s+tro|tu\s+van)\s+(?:gi|van\s+de\s+gi))/;

const POLITE_CLOSING_QUESTION_RE =
  /(?:con\s+can\s+|can\s+(?:minh|tryvibe|shop)\s+)?(?:ho\s+tro|giup(?:\s+do)?|tu\s+van)\s+(?:them(?:\s+(?:gi|dieu\s+gi|van\s+de\s+gi|van\s+de\s+nao\s+khac))?|gi\s+them|van\s+de\s+nao\s+khac)\s+khong|con\s+(?:thac\s+mac|cau\s+hoi|van\s+de)\s+nao\s+(?:khac\s+)?khong/;

const SUPPORT_RESOLUTION_TOPIC_RE =
  /(?:\bord-[a-z0-9-]{3,}\b|\btx-[a-z0-9-]{3,}\b|\brma-[a-z0-9-]{3,}\b|don\s+hang|doi\s+tra|doi\s+size|hoan\s+tien|khieu\s+nai|bien\s+lai|hoa\s+don|van\s+chuyen|giao\s+hang|thanh\s+toan|bao\s+hanh|den\s+bu|chuyen\s+khoan)/;

const ACTIVE_RMA_CODE_IN_TEXT_RE = /\bRMA-[A-Z0-9-]{3,32}\b/i;

/**
 * Returns true whenever an RMA / size-exchange ticket (`RMA-...`) has already been
 * created or recorded in the session or any message/card in the conversation thread.
 */
export function hasActiveRmaInSessionOrMessages(
  session: ChatSessionDto | null | undefined,
  allMessages: readonly UiChatMessage[] = [],
): boolean {
  if (session?.sizeExchangeContext?.rmaCode?.trim()) {
    return true;
  }
  if (session?.handoverSummary?.sizeExchangeContext?.rmaCode?.trim()) {
    return true;
  }
  if (
    session?.sizeExchangeContext?.resolutionStatus ===
    SizeExchangeResolutionStatus.ALREADY_HAS_ACTIVE_RMA
  ) {
    return true;
  }

  for (const m of allMessages) {
    const cards =
      m.sizeExchangeCards && m.sizeExchangeCards.length > 0
        ? m.sizeExchangeCards
        : extractSizeExchangeCards(m.actionCards);
    for (const c of cards) {
      if (
        c.submittedRmaCode?.trim() ||
        c.existingRmaCode?.trim() ||
        c.resolutionStatus ===
          SizeExchangeResolutionStatus.ALREADY_HAS_ACTIVE_RMA
      ) {
        return true;
      }
    }
    if (
      (m.senderType === ChatSenderType.SYSTEM ||
        m.senderType === ChatSenderType.AI_ASSISTANT) &&
      typeof m.content === 'string' &&
      ACTIVE_RMA_CODE_IN_TEXT_RE.test(m.content)
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Deduplicates unified `RMA-...` progress cards across a message thread so that
 * when multiple AI turns reference the same active `RMA-...` ticket, only the
 * latest AI turn renders `storefront-chat-unified-rma-progress-card`.
 */
export function filterDeduplicatedSizeExchangeCardsForMessage(
  messageId: string,
  cards: readonly import('@atelier/contracts').SizeExchangeCandidateCard[],
  allMessages: readonly UiChatMessage[],
): import('@atelier/contracts').SizeExchangeCandidateCard[] {
  if (cards.length === 0) return [];

  const latestOwnerByRmaKey = new Map<string, string>();
  for (const msg of allMessages) {
    if (msg.senderType === ChatSenderType.USER) continue;
    const msgCards =
      msg.sizeExchangeCards && msg.sizeExchangeCards.length > 0
        ? msg.sizeExchangeCards
        : extractSizeExchangeCards(msg.actionCards);
    for (const c of msgCards) {
      const rmaCode = (
        c.submittedRmaCode ??
        (c.resolutionStatus ===
        SizeExchangeResolutionStatus.ALREADY_HAS_ACTIVE_RMA
          ? c.existingRmaCode
          : null) ??
        ''
      )
        .replace(/^#+/, '')
        .trim()
        .toUpperCase();
      if (rmaCode) {
        latestOwnerByRmaKey.set(rmaCode, msg.id);
      }
    }
  }

  if (latestOwnerByRmaKey.size === 0) {
    return [...cards];
  }

  return cards.filter((c) => {
    const rmaCode = (
      c.submittedRmaCode ??
      (c.resolutionStatus ===
      SizeExchangeResolutionStatus.ALREADY_HAS_ACTIVE_RMA
        ? c.existingRmaCode
        : null) ??
      ''
    )
      .replace(/^#+/, '')
      .trim()
      .toUpperCase();
    if (!rmaCode) {
      return true;
    }
    return latestOwnerByRmaKey.get(rmaCode) === messageId;
  });
}

/**
 * Pure gate deciding whether the separate bottom `ĐỐI CHIẾU ĐƠN HÀNG` card
 * (`storefront-chat-verified-order-card`) should be rendered.
 * Hidden whenever an active `RMA-...` ticket exists in the session or when
 * the session has already escalated / is being handled by a human CSKH specialist.
 */
export function shouldShowVerifiedOrderProofCard(params: {
  verifiedOrderContext: VerifiedOrderProofContext | null | undefined;
  session: ChatSessionDto | null | undefined;
  messages?: readonly UiChatMessage[];
  isEscalated?: boolean;
  isHumanHandling?: boolean;
}): boolean {
  if (!params.verifiedOrderContext?.matched) {
    return false;
  }
  if (
    params.isEscalated ||
    params.isHumanHandling ||
    params.session?.status === ChatSessionStatus.ESCALATED_TO_HUMAN ||
    params.session?.status === ChatSessionStatus.AGENT_HANDLING
  ) {
    return false;
  }
  if (
    hasActiveRmaInSessionOrMessages(params.session, params.messages ?? [])
  ) {
    return false;
  }
  return true;
}

/**
 * Storefront (:3000) Customer Chat NEVER renders internal RAG citations,
 * internal SOP rule cards, or raw backend schema metadata.
 * Internal RAG citations belong exclusively in Admin Portal (:3001) "Kỹ thuật AI & QA".
 */
export function shouldRenderMessageCitations(
  _msg: Pick<UiChatMessage, 'senderType' | 'citations' | 'ragStatus'> | null | undefined,
): boolean {
  void _msg;
  return false;
}

/**
 * Returns true ONLY when the session has genuinely reached a settled resolved state.
 */
export function shouldShowSettledResolvedBadge(
  session: Pick<ChatSessionDto, 'status'> | null | undefined,
): boolean {
  if (!session) return false;
  return (
    session.status === ChatSessionStatus.RESOLVED ||
    session.status === ChatSessionStatus.AUTO_RESOLVED
  );
}

/**
 * Pure gate deciding whether the customer-facing "✓ Đã giải quyết" confirm button
 * may be rendered beneath an AI reply.
 *
 * NEVER shows on:
 * - greetings / thanks / farewells / small-talk replies
 * - clarifying questions or OTP verification prompts
 * - casual open ACTIVE browsing/sizing turns (including ragStatus === 'SKIPPED'
 *   with no order/evidence/RMA/handover issue)
 * - non-latest AI turns, welcome/error/streaming bubbles, or closed/agent-handled sessions
 */
export function shouldShowConfirmResolvedButton(
  msg: UiChatMessage | null | undefined,
  session: ChatSessionDto | null | undefined,
  allMessages: readonly UiChatMessage[] = [],
): boolean {
  if (!msg || !session || !session.id) {
    return false;
  }
  if (
    msg.senderType !== ChatSenderType.AI_ASSISTANT ||
    msg.isWelcome ||
    msg.isError ||
    msg.isStreaming ||
    msg.isOptimistic
  ) {
    return false;
  }

  // NEVER show while escalated/handled by human CSKH or closed (only ACTIVE / WAITING_EVIDENCE)
  if (
    session.status === ChatSessionStatus.AGENT_HANDLING ||
    session.status === ChatSessionStatus.ESCALATED_TO_HUMAN
  ) {
    return false;
  }
  const isAllowedStatus =
    session.status === ChatSessionStatus.ACTIVE ||
    session.status === ChatSessionStatus.WAITING_EVIDENCE;
  if (!isAllowedStatus) {
    return false;
  }

  // NEVER show prematurely once an RMA / size-exchange ticket exists and awaits CSKH fulfillment
  if (hasActiveRmaInSessionOrMessages(session, allMessages)) {
    return false;
  }

  // Must be the latest helpful AI reply in the conversation thread
  if (allMessages.length > 0) {
    let latestHelpfulAiId: string | null = null;
    for (let i = allMessages.length - 1; i >= 0; i -= 1) {
      const candidate = allMessages[i];
      if (
        candidate.senderType === ChatSenderType.AI_ASSISTANT &&
        !candidate.isWelcome &&
        !candidate.isError &&
        !candidate.isStreaming
      ) {
        latestHelpfulAiId = candidate.id;
        break;
      }
    }
    if (!latestHelpfulAiId || latestHelpfulAiId !== msg.id) {
      return false;
    }
  }

  // Never show when AI is still asking customer to verify order via OTP
  if (msg.requiresOrderVerification) {
    return false;
  }

  // Reject explicit small-talk conversational intents
  const normalizedConvIntent = (msg.conversationalIntent ?? '')
    .trim()
    .toUpperCase();
  if (SMALL_TALK_INTENT_SET.has(normalizedConvIntent)) {
    return false;
  }
  const intentUpper = (msg.intentDetected ?? '').trim().toUpperCase();
  if (/^(?:SMALL_TALK|GREETING|CHITCHAT|SOCIAL|THANKS|FAREWELL)/.test(intentUpper)) {
    return false;
  }

  // Locate preceding user turn for context
  let precedingUserMsg: UiChatMessage | null = null;
  if (allMessages.length > 0) {
    const msgIdx = allMessages.findIndex((m) => m.id === msg.id);
    const searchStart = msgIdx >= 0 ? msgIdx - 1 : allMessages.length - 1;
    for (let i = searchStart; i >= 0; i -= 1) {
      if (allMessages[i].senderType === ChatSenderType.USER) {
        precedingUserMsg = allMessages[i];
        break;
      }
    }
  }

  const foldedPrevUser = foldVietnamese(precedingUserMsg?.content);
  const foldedAi = foldVietnamese(msg.content);

  // Reject pure greeting / thanks / farewell turns
  if (
    foldedPrevUser.length > 0 &&
    foldedPrevUser.length <= 48 &&
    PURE_GREETING_OR_SMALL_TALK_USER_RE.test(foldedPrevUser)
  ) {
    return false;
  }
  if (
    SMALL_TALK_REPLY_OPENING_RE.test(foldedAi) &&
    !CONCRETE_RESOLUTION_SIGNAL_RE.test(foldedAi)
  ) {
    return false;
  }

  // Reject clarifying questions asking customer for missing info
  if (
    CLARIFYING_REQUEST_RE.test(foldedAi) &&
    !CONCRETE_RESOLUTION_SIGNAL_RE.test(foldedAi)
  ) {
    return false;
  }
  if (/[?？]\s*["'”’)]*\s*$/.test(msg.content.trim())) {
    const segments = foldedAi.split(/[.!\n]+/).map((s) => s.trim()).filter(Boolean);
    const lastSegment = segments[segments.length - 1] ?? foldedAi;
    if (!POLITE_CLOSING_QUESTION_RE.test(lastSegment)) {
      return false;
    }
  }

  // Inspect verified order / receipt / evidence / RMA / support context
  let latestAttachment: ChatReceiptAttachment | null = null;
  for (let i = allMessages.length - 1; i >= 0; i -= 1) {
    const atts = allMessages[i].attachments;
    if (atts && atts.length > 0) {
      latestAttachment = atts[atts.length - 1];
      break;
    }
  }

  const hasVerifiedOrderOrReceiptContext = Boolean(
    session.verifiedOrderContext?.matched ||
      session.handoverSummary?.verifiedOrderContext?.matched ||
      session.receiptVerificationSummary ||
      session.receiptVerificationOutcome ||
      session.erpReceiptCrossCheck ||
      session.compensationResult ||
      (latestAttachment &&
        !isEvidenceRetakeVerdict(latestAttachment.forensicsVerdict)),
  );

  // For WAITING_EVIDENCE: require verified order or receipt context
  if (session.status === ChatSessionStatus.WAITING_EVIDENCE) {
    if (
      latestAttachment &&
      isEvidenceRetakeVerdict(latestAttachment.forensicsVerdict) &&
      !session.verifiedOrderContext?.matched
    ) {
      return false;
    }
    return hasVerifiedOrderOrReceiptContext;
  }

  // For ACTIVE sessions: require genuine support / order / evidence / RMA / handover context
  const hasSessionSupportOrOrderContext = Boolean(
    hasVerifiedOrderOrReceiptContext ||
      session.attributedOrderCode?.trim() ||
      session.complaintCategory ||
      session.handoverSummary?.orderCode?.trim() ||
      session.sizeExchangeContext ||
      session.handoverIntentTrigger ||
      (msg.sizeExchangeCards && msg.sizeExchangeCards.length > 0),
  );

  const isExplicitSupportIntent =
    normalizedConvIntent ===
      ConversationalIntentCategory.ORDER_OR_RMA_SUPPORT ||
    /(?:ORDER|RMA|RETURN|EXCHANGE|REFUND|PAYMENT|RECEIPT|COMPLAINT|SHIPPING|DISPUTE|HANDOVER|SUPPORT|CANCEL|WARRANTY)/.test(
      intentUpper,
    );

  // Casual open ACTIVE turns with ragStatus === 'SKIPPED' and no order/evidence/RMA/handover issue NEVER show CTA
  if (
    msg.ragStatus === ChatRagStatus.SKIPPED &&
    !hasSessionSupportOrOrderContext &&
    !isExplicitSupportIntent
  ) {
    return false;
  }

  const hasGroundedSupportRag =
    msg.ragStatus === ChatRagStatus.HIT &&
    (SUPPORT_RESOLUTION_TOPIC_RE.test(foldedAi) ||
      SUPPORT_RESOLUTION_TOPIC_RE.test(foldedPrevUser));

  return (
    hasSessionSupportOrOrderContext ||
    isExplicitSupportIntent ||
    hasGroundedSupportRag
  );
}

export const FRIENDLY_STOREFRONT_SQL_RETRY_COPY_VI =
  `${BRAND_IDENTITY.aiAssistantName} đang tạm đồng bộ lại dữ liệu cửa hàng và chính sách. Quý khách vui lòng thử gửi lại tin nhắn sau vài giây nhé.`;

const RAW_SQL_OR_PGLITE_ERROR_RE =
  /could not open file\s+"?(?:base|global|pg_tblspc|pg_wal|pg_xact)\/|\brelfilenode\b|\bpg_catalog\b|\brelation\s+"[^"\r\n]+"\s*(?:does not exist|already exists)?|\bpglite\b|\bsyntax error at or near\b|\bduplicate key value violates unique constraint\b|\bviolates foreign key constraint\b|\binvalid input syntax for type\b|\bSQLSTATE\[?[0-9A-Z]{5}\]?/i;

export function isRawSqlOrPgliteErrorMessage(
  raw: string | null | undefined,
): boolean {
  if (typeof raw !== 'string') {
    return false;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return false;
  }
  return RAW_SQL_OR_PGLITE_ERROR_RE.test(trimmed);
}

export function sanitizeStorefrontChatBubbleText(
  raw: string | null | undefined,
  fallbackVi: string = FRIENDLY_STOREFRONT_SQL_RETRY_COPY_VI,
): string {
  const text = typeof raw === 'string' ? raw : '';
  if (isRawSqlOrPgliteErrorMessage(text)) {
    return fallbackVi;
  }
  return text;
}

export function formatStorefrontChatClientError(
  rawMessage: string | null | undefined,
  options?: {
    status?: number | null;
    code?: string | null;
    fallback?: string;
  },
): string {
  const safeFallback =
    options?.fallback && !isRawSqlOrPgliteErrorMessage(options.fallback)
      ? options.fallback
      : FRIENDLY_STOREFRONT_SQL_RETRY_COPY_VI;

  if (
    isRawSqlOrPgliteErrorMessage(rawMessage) ||
    isRawSqlOrPgliteErrorMessage(options?.code)
  ) {
    return safeFallback;
  }

  const normalized = normalizeStorefrontChatErrorMessage(rawMessage, {
    ...options,
    fallback: safeFallback,
  });
  return sanitizeStorefrontChatBubbleText(normalized, safeFallback);
}

export type ChatFallbackSyncMode =
  | 'none'
  | 'single_shot_watchdog'
  | 'disconnected_recovery';

export interface ResolveChatFallbackSyncPlanInput {
  open: boolean;
  sessionId: string | null | undefined;
  socketConnected: boolean;
  waitingForPendingReply: boolean;
  lastSocketPacketAgeMs?: number | null;
  visibilityState?: string | null;
  watchdogAlreadyFiredForTurn?: boolean;
}

export interface ChatFallbackSyncPlan {
  mode: ChatFallbackSyncMode;
  delayMs: number | null;
  repeating: boolean;
  singleShot: boolean;
  shouldTriggerNow: boolean;
}

export function isWaitingForPendingChatReply(params: {
  sending: boolean;
  uploadingAttachment: boolean;
  aiTypingActive: boolean;
  hasActiveIncompleteStream?: boolean;
  isClosed?: boolean;
  messages?: readonly Pick<UiChatMessage, 'id' | 'senderType' | 'isWelcome'>[];
}): boolean {
  if (params.isClosed) {
    return false;
  }
  if (
    params.sending ||
    params.uploadingAttachment ||
    params.aiTypingActive ||
    params.hasActiveIncompleteStream
  ) {
    return true;
  }
  const list = params.messages ?? [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i];
    if (m.isWelcome) continue;
    return m.senderType === ChatSenderType.USER;
  }
  return false;
}

export function resolveChatFallbackSyncPlan(
  input: ResolveChatFallbackSyncPlanInput,
): ChatFallbackSyncPlan {
  const hasSession =
    typeof input.sessionId === 'string' && input.sessionId.trim().length > 0;
  const visibility = input.visibilityState ?? 'visible';

  if (!input.open || !hasSession || visibility !== 'visible') {
    return {
      mode: 'none',
      delayMs: null,
      repeating: false,
      singleShot: false,
      shouldTriggerNow: false,
    };
  }

  if (input.socketConnected) {
    if (!input.waitingForPendingReply || input.watchdogAlreadyFiredForTurn) {
      return {
        mode: 'none',
        delayMs: null,
        repeating: false,
        singleShot: false,
        shouldTriggerNow: false,
      };
    }

    const packetAgeMs =
      typeof input.lastSocketPacketAgeMs === 'number' &&
      Number.isFinite(input.lastSocketPacketAgeMs) &&
      input.lastSocketPacketAgeMs >= 0
        ? input.lastSocketPacketAgeMs
        : 0;
    const remainingMs = Math.max(
      0,
      CHAT_PENDING_RESPONSE_WATCHDOG_MS - packetAgeMs,
    );

    return {
      mode: 'single_shot_watchdog',
      delayMs:
        remainingMs > 0 ? remainingMs : CHAT_PENDING_RESPONSE_WATCHDOG_MS,
      repeating: false,
      singleShot: true,
      shouldTriggerNow: packetAgeMs >= CHAT_PENDING_RESPONSE_WATCHDOG_MS,
    };
  }

  return {
    mode: 'disconnected_recovery',
    delayMs: CHAT_DISCONNECTED_RECOVERY_SYNC_MS,
    repeating: true,
    singleShot: false,
    shouldTriggerNow: false,
  };
}

export function shouldRunPendingResponseWatchdogTick(params: {
  socketConnected: boolean;
  isWaitingForReplyOrAgent: boolean;
  lastSocketPacketAtMs: number;
  nowMs: number;
  visibilityState?: string;
}): boolean {
  if (!params.isWaitingForReplyOrAgent) {
    return false;
  }
  if ((params.visibilityState ?? 'visible') !== 'visible') {
    return false;
  }
  if (!params.socketConnected) {
    return true;
  }
  return (
    params.nowMs - params.lastSocketPacketAtMs >
    CHAT_PENDING_RESPONSE_WATCHDOG_MS
  );
}

export function stripInternalRoleSuffix(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/\s*\([^)]*\)\s*$/, '').trim();
  return cleaned.length > 0 ? cleaned : null;
}

export function formatFitPreferenceLabel(pref: BodyProfileFitPreference): string {
  switch (pref) {
    case 'SNUG':
      return 'Phom ôm vừa';
    case 'RELAXED':
      return 'Phom rộng thoải mái';
    case 'TRUE_TO_SIZE':
    default:
      return 'Phom vừa';
  }
}

export interface ProductStockBadgeInfo {
  state: 'in' | 'low' | 'out';
  label: string;
}

export function resolveProductStockInfo(
  item: ChatRecommendedProduct,
  matched?: ProductSpuDto,
): ProductStockBadgeInfo {
  if (matched) {
    const preferredVariant =
      (item.variantId
        ? matched.variants.find((v) => v.id === item.variantId)
        : undefined) ??
      (item.colorName
        ? matched.variants.find(
            (v) =>
              v.colorName.toLowerCase() === item.colorName?.toLowerCase(),
          )
        : undefined);

    const variantsToInspect = preferredVariant
      ? [preferredVariant]
      : matched.variants;

    const inStockSizeSet = new Set<string>();
    for (const variant of variantsToInspect) {
      for (const sku of variant.skus) {
        if (sku.inStock) {
          inStockSizeSet.add(sku.sizeCode);
        }
      }
    }

    // If preferred color variant is out of stock, check across other variants before marking totally out
    if (inStockSizeSet.size === 0 && preferredVariant) {
      for (const variant of matched.variants) {
        for (const sku of variant.skus) {
          if (sku.inStock) {
            inStockSizeSet.add(sku.sizeCode);
          }
        }
      }
    }

    const sortedSizes = Array.from(inStockSizeSet).sort((a, b) => {
      const idxA = CANONICAL_SIZE_ORDER.indexOf(
        a as (typeof CANONICAL_SIZE_ORDER)[number],
      );
      const idxB = CANONICAL_SIZE_ORDER.indexOf(
        b as (typeof CANONICAL_SIZE_ORDER)[number],
      );
      if (idxA === -1 && idxB === -1) return a.localeCompare(b);
      if (idxA === -1) return 1;
      if (idxB === -1) return -1;
      return idxA - idxB;
    });

    if (
      sortedSizes.length === 0 ||
      matched.stockStatusSummary === StockStatusSummary.OUT_OF_STOCK
    ) {
      return { state: 'out', label: 'Tạm hết hàng' };
    }

    if (
      matched.stockStatusSummary === StockStatusSummary.LOW_STOCK ||
      sortedSizes.length <= 2
    ) {
      return {
        state: 'low',
        label: `Còn ít · ${sortedSizes.join(', ')}`,
      };
    }

    return {
      state: 'in',
      label: `Còn size ${sortedSizes.join(', ')}`,
    };
  }

  if (item.recommendedSize) {
    return {
      state: 'in',
      label: `Còn size ${item.recommendedSize}`,
    };
  }

  return {
    state: 'in',
    label: `Còn hàng tại ${BRAND_IDENTITY.fullName}`,
  };
}

// ============================================================================
// Crisp 1.5px-stroke Quiet Luxury Hairline SVG Icons (Zero OS/Unicode Emojis)
// ============================================================================

export function formatBytesCompact(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function extractOrderCodeHint(text: string): string | null {
  const match = ORDER_CODE_IN_TEXT_RE.exec(text);
  return match?.[1] ? match[1].toUpperCase() : null;
}

export const QUICK_SUGGESTION_CHIPS = [
  'Tư vấn size theo chiều cao cân nặng',
  'Gợi ý phối đồ đi tiệc còn size M',
  'Chính sách đổi trả 7–14 ngày',
  'Bảo mật ảnh thử đồ 15 phút',
] as const;

export const QUICK_COMPLAINT_SUGGESTION_LABEL =
  'Báo lỗi: Đã trừ tiền nhưng hủy đơn' as const;

export interface ComplaintIntakeOption {
  category: ChatComplaintCategory;
  label: string;
  shortHint: string;
  highlighted: boolean;
  defaultAttachmentType: ChatAttachmentType;
}

export const COMPLAINT_INTAKE_OPTIONS: readonly ComplaintIntakeOption[] = [
  {
    category: ChatComplaintCategory.PAID_BUT_CANCELLED,
    label: 'Đã trừ tiền nhưng hủy đơn',
    shortHint: 'Đối chiếu đơn hàng tự động',
    highlighted: true,
    defaultAttachmentType: ChatAttachmentType.AUTO,
  },
  {
    category: ChatComplaintCategory.DAMAGE_RMA,
    label: 'Sản phẩm lỗi / Đổi trả bảo hành',
    shortHint: 'Đính kèm ảnh sản phẩm',
    highlighted: false,
    defaultAttachmentType: ChatAttachmentType.AUTO,
  },
  {
    category: ChatComplaintCategory.SHIPPING_DELAY,
    label: 'Trễ giao hàng / Vận đơn',
    shortHint: 'Kiểm tra tiến độ giao',
    highlighted: false,
    defaultAttachmentType: ChatAttachmentType.AUTO,
  },
  {
    category: ChatComplaintCategory.GENERAL,
    label: 'Vấn đề khác',
    shortHint: 'Không bắt buộc mã đơn',
    highlighted: false,
    defaultAttachmentType: ChatAttachmentType.AUTO,
  },
] as const;

export function formatVerifiedOrderStatusVi(raw: string | null | undefined): string {
  const upper = (raw ?? '').trim().toUpperCase();
  switch (upper) {
    case 'DELIVERED':
      return 'Đã giao hàng';
    case 'COMPLETED':
      return 'Hoàn tất';
    case 'SHIPPING':
    case 'IN_TRANSIT':
      return 'Đang giao hàng';
    case 'PROCESSING':
    case 'PACKING':
    case 'CONFIRMED':
      return 'Đang xử lý';
    case 'PENDING':
    case 'PENDING_PAYMENT':
      return 'Chờ xác nhận';
    case 'CANCELLED':
      return 'Đã hủy';
    case 'RETURNED':
    case 'REFUNDED':
      return 'Đã hoàn trả';
    default:
      return raw?.trim() || 'Đang cập nhật';
  }
}

export function getPriorityTierBadgeMeta(
  tier: ChatPriorityTier | null | undefined,
): { label: string; badgeClass: string } | null {
  if (tier === ChatPriorityTier.URGENT) {
    return {
      label: 'Khẩn cấp',
      badgeClass: 'border-rose-500/45 bg-rose-50 text-rose-800',
    };
  }
  if (tier === ChatPriorityTier.HIGH) {
    return {
      label: 'Ưu tiên cao',
      badgeClass: 'border-amber-500/60 bg-amber-100/90 text-amber-900',
    };
  }
  return null;
}

export function formatQualityIssueHint(
  issue: 'BLURRY' | 'TOO_DARK' | 'BLANK' | null | undefined,
): string {
  switch (issue) {
    case 'BLURRY':
      return 'Ảnh trước bị mờ hoặc mất nét — vui lòng chụp thẳng, giữ chắc tay để đọc rõ nội dung.';
    case 'TOO_DARK':
      return 'Ảnh trước thiếu sáng — vui lòng chụp nơi đủ ánh sáng, tránh lóa màn hình.';
    case 'BLANK':
      return 'Ảnh trước không hiển thị rõ thông tin — vui lòng chọn lại ảnh gốc rõ nét.';
    default:
      return 'Vui lòng bổ sung ảnh chụp rõ nét để hệ thống thẩm định và rút ngắn thời gian xử lý.';
  }
}

export function formatMissingReceiptFieldLabelVi(
  field: ReceiptMissingRequiredField,
): string {
  switch (field) {
    case ReceiptMissingRequiredField.AMOUNT:
      return 'số tiền giao dịch';
    case ReceiptMissingRequiredField.TRANSACTION_STATUS:
      return 'trạng thái giao dịch';
    case ReceiptMissingRequiredField.ORDER_OR_TX_REF:
      return 'mã đơn hàng / mã tham chiếu';
    case ReceiptMissingRequiredField.FINANCIAL_LAYOUT:
      return 'bố cục biên lai ngân hàng / ví điện tử';
    default:
      return 'thông tin giao dịch';
  }
}

export interface EvidenceRetakeCardCopy {
  title: string;
  description: string;
  bannerText: string;
}

export function formatEvidenceRetakeCardCopy(
  attachment: ChatReceiptAttachment | null | undefined,
): EvidenceRetakeCardCopy {
  if (
    attachment?.forensicsVerdict === ReceiptForensicsVerdict.NON_RECEIPT_IMAGE
  ) {
    return {
      title: 'Ảnh chưa phải biên lai chuyển khoản hợp lệ',
      description:
        'Ảnh chưa phải biên lai chuyển khoản hợp lệ — vui lòng gửi ảnh chụp màn hình biên lai từ ứng dụng ngân hàng hoặc ví điện tử hiển thị rõ trạng thái thành công và số tiền giao dịch.',
      bannerText:
        'Ảnh chưa phải biên lai chuyển khoản hợp lệ — vui lòng tải biên lai thật',
    };
  }

  if (
    attachment?.forensicsVerdict === ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT
  ) {
    const missingFields = attachment.receiptExtraction?.missingRequiredFields;
    const missingLabels =
      missingFields && missingFields.length > 0
        ? Array.from(new Set(missingFields.map(formatMissingReceiptFieldLabelVi)))
        : [];
    const description =
      missingLabels.length > 0
        ? `Biên lai còn thiếu thông tin cốt lõi như ${missingLabels.join(', ')} — vui lòng chụp lại toàn khung biên lai rõ nét, không bị cắt góc.`
        : 'Biên lai còn thiếu thông tin cốt lõi như số tiền giao dịch, trạng thái hoặc mã tham chiếu — vui lòng chụp lại toàn khung rõ nét.';
    return {
      title: 'Biên lai còn thiếu thông tin để đối soát',
      description,
      bannerText:
        'Biên lai còn thiếu thông tin cốt lõi như số tiền giao dịch — vui lòng chụp lại',
    };
  }

  return {
    title: 'Cần bổ sung ảnh minh chứng rõ nét',
    description: formatQualityIssueHint(attachment?.qualityIssue),
    bannerText: 'Cần bổ sung ảnh minh chứng rõ nét để thẩm định nhanh',
  };
}

export function formatCompensationOrderSummary(comp: ChatCompensationResult): string {
  if (comp.orderActionSummary && comp.orderActionSummary.trim().length > 0) {
    return comp.orderActionSummary.trim();
  }
  const orderSuffix = comp.orderCode ? ` #${comp.orderCode}` : '';
  switch (comp.actionType) {
    case ChatCompensationActionType.RESTORE_ORDER_AND_VOUCHER:
      return `Khôi phục đơn hàng${orderSuffix}`;
    case ChatCompensationActionType.REFUND_LATE_PAYMENT_AND_VOUCHER:
      return `Đã khởi tạo hoàn tiền thanh toán trễ${orderSuffix}`;
    case ChatCompensationActionType.VOUCHER_ONLY:
      return `Đã cấp voucher tri ân xin lỗi${orderSuffix}`;
    case ChatCompensationActionType.MANUAL_REVIEW:
    default:
      return `Chuyên viên đã hoàn tất xử lý${orderSuffix}`;
  }
}

export interface SessionStatusBadgeMeta {
  label: string;
  badgeClass: string;
}

export function getSessionStatusMeta(status: ChatSessionStatus): SessionStatusBadgeMeta {
  switch (status) {
    case ChatSessionStatus.WAITING_EVIDENCE:
      return {
        label: 'Chờ bổ sung ảnh',
        badgeClass: 'border-amber-400/70 bg-amber-50 text-amber-900',
      };
    case ChatSessionStatus.ESCALATED_TO_HUMAN:
      return {
        label: 'Đang chờ nhân viên',
        badgeClass: 'border-amber-400/60 bg-amber-50 text-amber-800',
      };
    case ChatSessionStatus.AGENT_HANDLING:
      return {
        label: 'Nhân viên hỗ trợ',
        badgeClass: 'border-emerald-500/45 bg-emerald-50 text-emerald-800',
      };
    case ChatSessionStatus.AUTO_RESOLVED:
      return {
        label: 'Đã tự giải quyết',
        badgeClass: 'border-emerald-500/45 bg-emerald-50 text-emerald-800',
      };
    case ChatSessionStatus.RESOLVED:
      return {
        label: 'Đã kết thúc',
        badgeClass: 'border-stone-300 bg-stone-100 text-stone-600',
      };
    case ChatSessionStatus.FLAGGED_ABUSE:
      return {
        label: 'Tạm khóa',
        badgeClass: 'border-[#C81E1E]/35 bg-[#FEF2F2] text-[#C81E1E]',
      };
    case ChatSessionStatus.ARCHIVED:
      return {
        label: 'Đã lưu trữ',
        badgeClass: 'border-stone-300 bg-stone-100 text-stone-500',
      };
    case ChatSessionStatus.ACTIVE:
    default:
      return {
        label: 'AI tư vấn',
        badgeClass: 'border-[#E5E5E3] bg-[#F6F6F5] text-[#111111]',
      };
  }
}

export function isClosedSessionStatus(status: ChatSessionStatus): boolean {
  return (
    status === ChatSessionStatus.AUTO_RESOLVED ||
    status === ChatSessionStatus.RESOLVED ||
    status === ChatSessionStatus.FLAGGED_ABUSE ||
    status === ChatSessionStatus.ARCHIVED
  );
}

export function formatMessageTime(iso: string): string {
  if (!iso) return '';
  try {
    return new Intl.DateTimeFormat('vi-VN', {
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return '';
  }
}

export function formatSessionTimestamp(iso: string | null | undefined): string {
  if (!iso) return '';
  try {
    const date = new Date(iso);
    const now = new Date();
    const sameDay =
      date.getDate() === now.getDate() &&
      date.getMonth() === now.getMonth() &&
      date.getFullYear() === now.getFullYear();
    if (sameDay) {
      return new Intl.DateTimeFormat('vi-VN', {
        hour: '2-digit',
        minute: '2-digit',
      }).format(date);
    }
    return new Intl.DateTimeFormat('vi-VN', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(date);
  } catch {
    return '';
  }
}
