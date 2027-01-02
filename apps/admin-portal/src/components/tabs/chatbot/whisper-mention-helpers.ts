// ============================================================================
// Pure UI Helpers for In-Thread @TryVibe AI Whisper Assist & @-Autocomplete
// Deterministic, zero side effects, zero timers, 100% unit-testable.
// ============================================================================

export const WHISPER_AI_MENTION_HANDLE = '@TryVibe AI';

export interface WhisperQuickPromptOption {
  readonly id: string;
  readonly label: string;
  readonly prompt: string;
  readonly description: string;
}

export const WHISPER_QUICK_PROMPTS: readonly WhisperQuickPromptOption[] = [
  {
    id: 'check_return_eligibility',
    label: 'Kiểm tra điều kiện đổi trả đơn này',
    prompt: 'Kiểm tra điều kiện đổi trả đơn này',
    description: 'Đối chiếu ngày giao, hạn 7/14 ngày & quy định đổi trả',
  },
  {
    id: 'reconcile_receipt_payment',
    label: 'Đối soát biên lai & thanh toán đơn này',
    prompt: 'Đối soát biên lai & thanh toán đơn này',
    description: 'Kiểm tra biên lai BL, hóa đơn & chênh lệch số tiền',
  },
  {
    id: 'check_size_exchange_stock',
    label: 'Kiểm tra tồn kho đổi size cho đơn này',
    prompt: 'Kiểm tra tồn kho đổi size cho đơn này',
    description: 'Tra tồn kho khả dụng theo màu/size để tư vấn đổi hàng',
  },
] as const;

export interface ActiveAtTrigger {
  /** Inclusive index of the `@` character in the draft text */
  startIndex: number;
  /** Exclusive end index (current cursor position) */
  endIndex: number;
  /** Text typed immediately after `@` up to cursorPos (no whitespace) */
  query: string;
}

export interface DraftInsertionResult {
  nextText: string;
  nextCursorPos: number;
}

export type WhisperPopoverSelection =
  | { kind: 'ai' }
  | { kind: 'order'; orderCode: string }
  | {
      kind: 'quick_prompt';
      prompt: string;
      activeOrderCode?: string | null;
    };

export interface WhisperSelectionResult extends DraftInsertionResult {
  shouldLockWhisperMode: boolean;
}

export interface PublicReplyDraftFromWhisperResult {
  replyText: string;
  forceWhisperMode: false;
}

/**
 * Matches standalone internal AI mention commands with typo tolerance
 * (`@tryvibe`, `@tryvibe ai`, `@tryvbie`, `@tryvib`, `@tryvie`, `@tryvbe`,
 * `@ai`, `@troly`, `@trợ lý`) while NEVER matching emails like `cskh@tryvibe.vn`
 * or `lan@ai.com`.
 */
const WHISPER_MENTION_COMMAND_REGEX =
  /(?:^|[\s([{])@(?:tryvibe(?:[\s_-]*ai)?|tryvbie(?:[\s_-]*ai)?|tryvib(?:[\s_-]*ai)?|tryvie(?:[\s_-]*ai)?|tryvbe(?:[\s_-]*ai)?|tryvb(?:[\s_-]*ai)?|trvyibe(?:[\s_-]*ai)?|ai|tro[\s_-]*ly(?:[\s_-]*ai)?|trợ[\s_-]*lý(?:[\s_-]*ai)?)(?=$|[\s,:;!?#)\]}]|(?:\.(?:\s|$)))/i;

/**
 * Matches leading partial `@tryv` / `@tryvi` / `@TryVibe` commands at the start
 * of the composer draft (followed by end-of-text or whitespace/punctuation),
 * while strictly ignoring email domains such as `@tryv.vn` or `cskh@tryvibe.vn`.
 */
const LEADING_PARTIAL_TRYVIBE_MENTION_REGEX =
  /^\s*@tryv(?:i(?:b(?:e)?)?)?(?:[\s_-]*ai)?(?=$|[\s,:;!?#)\]}]|(?:\.(?:\s|$)))/i;

const LEADING_WHISPER_COMMAND_STRIP_REGEX =
  /^\s*@(?:tryvibe(?:[\s_-]*ai)?|tryvbie(?:[\s_-]*ai)?|tryvib(?:[\s_-]*ai)?|tryvi(?:[\s_-]*ai)?|tryv(?:[\s_-]*ai)?|tryvie(?:[\s_-]*ai)?|tryvbe(?:[\s_-]*ai)?|tryvb(?:[\s_-]*ai)?|trvyibe(?:[\s_-]*ai)?|ai|tro[\s_-]*ly(?:[\s_-]*ai)?|trợ[\s_-]*lý(?:[\s_-]*ai)?)(?:[\s,:;-]+|$)/i;

const ORDER_CODE_MENTION_REGEX =
  /(?<![A-Za-z0-9])#?(ORD(?:-[A-Za-z0-9]+)+|ORD\d{4,}[A-Za-z0-9]*)(?![A-Za-z0-9-])/gi;

const AI_HANDLE_QUERY_KEYWORDS = [
  'tryvibe',
  'tryvibeai',
  'tryvbie',
  'tryvib',
  'ai',
  'troly',
] as const;

export function stripVietnameseAccents(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D');
}

/**
 * Checks whether the draft text contains an explicit, partial leading (`@tryv`),
 * or typo-tolerant internal `@TryVibe AI` / `@ai` / `@troly` mention token.
 */
export function isWhisperMentionText(text: string): boolean {
  if (typeof text !== 'string' || text.trim().length === 0) {
    return false;
  }
  return (
    WHISPER_MENTION_COMMAND_REGEX.test(text) ||
    LEADING_PARTIAL_TRYVIBE_MENTION_REGEX.test(text)
  );
}

/**
 * Determines whether the composer MUST lock into Amber Internal Whisper Mode
 * (calling `whisper-ai` and NEVER routing to public customer `reply`).
 */
export function detectWhisperComposerMode(
  text: string,
  forceWhisperMode = false,
): boolean {
  if (forceWhisperMode) {
    return true;
  }
  return isWhisperMentionText(text);
}

/**
 * Detects if the caret at `cursorPos` is inside an active `@...` token
 * (opening the `@`-Autocomplete popover and returning the filter query).
 * Ignores email addresses such as `user@tryvibe.vn`.
 */
export function detectActiveAtTrigger(
  text: string,
  cursorPos: number,
): ActiveAtTrigger | null {
  if (typeof text !== 'string') {
    return null;
  }
  const safeCursor = Math.max(0, Math.min(Math.trunc(cursorPos), text.length));
  const beforeCursor = text.slice(0, safeCursor);
  const atIndex = beforeCursor.lastIndexOf('@');
  if (atIndex < 0) {
    return null;
  }

  if (atIndex > 0) {
    const prevChar = beforeCursor[atIndex - 1] ?? '';
    if (!/[\s([{]/.test(prevChar)) {
      return null;
    }
  }

  const query = beforeCursor.slice(atIndex + 1);
  if (query.length > 48 || /[\s\r\n]/.test(query)) {
    return null;
  }

  return {
    startIndex: atIndex,
    endIndex: safeCursor,
    query,
  };
}

/**
 * Inserts a mention token (e.g., `@TryVibe AI` or `#ORD-2026-001`) into the draft
 * by replacing the active `@...` trigger around `cursorPos` or inserting cleanly
 * at `cursorPos` with single-space boundaries.
 */
export function insertMentionIntoDraft(
  text: string,
  cursorPos: number,
  insertion: string,
): DraftInsertionResult {
  const safeText = typeof text === 'string' ? text : '';
  const safeCursor = Math.max(
    0,
    Math.min(Math.trunc(cursorPos), safeText.length),
  );
  const cleanInsertion = insertion.trim();
  if (!cleanInsertion) {
    return { nextText: safeText, nextCursorPos: safeCursor };
  }

  const activeTrigger = detectActiveAtTrigger(safeText, safeCursor);
  const replaceStart = activeTrigger ? activeTrigger.startIndex : safeCursor;
  const replaceEnd = activeTrigger ? activeTrigger.endIndex : safeCursor;

  const prefix = safeText.slice(0, replaceStart);
  const suffix = safeText.slice(replaceEnd);

  const needsLeadingSpace = prefix.length > 0 && !/[\s([{]$/.test(prefix);
  const needsTrailingSpace = suffix.length === 0 || !/^[\s,.;:!?)\]}]/.test(suffix);

  const injected = `${needsLeadingSpace ? ' ' : ''}${cleanInsertion}${needsTrailingSpace ? ' ' : ''}`;
  const nextText = `${prefix}${injected}${suffix}`;
  const nextCursorPos =
    prefix.length +
    injected.length +
    (!needsTrailingSpace && suffix.startsWith(' ') ? 1 : 0);

  return {
    nextText,
    nextCursorPos: Math.min(nextCursorPos, nextText.length),
  };
}

/**
 * Extracts unique canonical order codes (`ORD-...` / `ORD2026...`) mentioned in
 * the draft (with or without leading `#`), preserving first-seen order.
 */
export function extractMentionedOrderCodes(text: string): string[] {
  if (typeof text !== 'string' || text.trim().length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const codes: string[] = [];
  ORDER_CODE_MENTION_REGEX.lastIndex = 0;

  let match = ORDER_CODE_MENTION_REGEX.exec(text);
  while (match !== null) {
    const raw = match[1]?.trim().toUpperCase();
    if (raw && !seen.has(raw)) {
      seen.add(raw);
      codes.push(raw);
      if (codes.length >= 10) {
        break;
      }
    }
    match = ORDER_CODE_MENTION_REGEX.exec(text);
  }

  return codes;
}

/**
 * Applies a selection from `WhisperMentionPopover` into the composer draft:
 * - Selecting `@TryVibe AI` replaces the active `@...` token cleanly without duplicating the handle.
 * - Selecting an order inserts `#ORD-...` and ensures `@TryVibe AI ` prefix is present.
 * - Selecting a 1-tap quick prompt inserts the prompt with `@TryVibe AI ` (and `#ORD-...` if active).
 */
export function applyWhisperPopoverSelection(
  text: string,
  cursorPos: number,
  selection: WhisperPopoverSelection,
): WhisperSelectionResult {
  const safeText = typeof text === 'string' ? text : '';
  const safeCursor = Math.max(
    0,
    Math.min(Math.trunc(cursorPos), safeText.length),
  );

  if (selection.kind === 'ai') {
    const trigger = detectActiveAtTrigger(safeText, safeCursor);
    if (trigger) {
      const textWithoutTrigger =
        safeText.slice(0, trigger.startIndex) + safeText.slice(trigger.endIndex);
      if (isWhisperMentionText(textWithoutTrigger)) {
        const cleaned = textWithoutTrigger.replace(/\s{2,}/g, ' ').trimStart();
        return {
          nextText: cleaned,
          nextCursorPos: cleaned.length,
          shouldLockWhisperMode: true,
        };
      }
      const res = insertMentionIntoDraft(
        safeText,
        safeCursor,
        WHISPER_AI_MENTION_HANDLE,
      );
      return { ...res, shouldLockWhisperMode: true };
    }

    if (isWhisperMentionText(safeText)) {
      return {
        nextText: safeText,
        nextCursorPos: safeCursor,
        shouldLockWhisperMode: true,
      };
    }

    const trimmed = safeText.trimStart();
    const nextText = trimmed
      ? `${WHISPER_AI_MENTION_HANDLE} ${trimmed}`
      : `${WHISPER_AI_MENTION_HANDLE} `;
    return {
      nextText,
      nextCursorPos: trimmed
        ? `${WHISPER_AI_MENTION_HANDLE} `.length
        : nextText.length,
      shouldLockWhisperMode: true,
    };
  }

  if (selection.kind === 'order') {
    const cleanCode = selection.orderCode.replace(/^#+/, '').trim().toUpperCase();
    const orderTag = `#${cleanCode}`;
    const trigger = detectActiveAtTrigger(safeText, safeCursor);
    const textWithoutTrigger = trigger
      ? safeText.slice(0, trigger.startIndex) + safeText.slice(trigger.endIndex)
      : safeText;
    const alreadyHasAiMention = isWhisperMentionText(textWithoutTrigger);
    const insertion = alreadyHasAiMention
      ? orderTag
      : `${WHISPER_AI_MENTION_HANDLE} ${orderTag}`;
    const res = insertMentionIntoDraft(safeText, safeCursor, insertion);
    return { ...res, shouldLockWhisperMode: true };
  }

  // kind === 'quick_prompt'
  const cleanPrompt = selection.prompt.trim();
  const trigger = detectActiveAtTrigger(safeText, safeCursor);
  const textWithoutTrigger = trigger
    ? safeText.slice(0, trigger.startIndex) + safeText.slice(trigger.endIndex)
    : safeText;

  const alreadyHasAiMention = isWhisperMentionText(textWithoutTrigger);
  const existingOrders = extractMentionedOrderCodes(textWithoutTrigger);
  const activeCode = selection.activeOrderCode
    ? selection.activeOrderCode.replace(/^#+/, '').trim().toUpperCase()
    : '';

  const parts: string[] = [];
  if (!alreadyHasAiMention) {
    parts.push(WHISPER_AI_MENTION_HANDLE);
  }
  if (existingOrders.length === 0 && activeCode) {
    parts.push(`#${activeCode}`);
  }
  if (cleanPrompt) {
    parts.push(cleanPrompt);
  }

  const res = insertMentionIntoDraft(safeText, safeCursor, parts.join(' '));
  return { ...res, shouldLockWhisperMode: true };
}

/**
 * Transitions cleanly from a Whisper Card suggested customer reply into the
 * public customer reply composer: exits Whisper mode (`forceWhisperMode: false`)
 * and strips any accidental leading internal `@TryVibe AI` command prefix.
 */
export function buildPublicReplyDraftFromWhisper(
  suggestedCustomerReplyVi: string,
): PublicReplyDraftFromWhisperResult {
  let cleaned = typeof suggestedCustomerReplyVi === 'string'
    ? suggestedCustomerReplyVi.trim()
    : '';
  while (LEADING_WHISPER_COMMAND_STRIP_REGEX.test(cleaned)) {
    cleaned = cleaned.replace(LEADING_WHISPER_COMMAND_STRIP_REGEX, '').trim();
  }
  return {
    replyText: cleaned,
    forceWhisperMode: false,
  };
}

/**
 * Returns true if the `@` popover query matches the `@TryVibe AI` assistant row.
 */
export function matchesAiAssistantOption(query: string): boolean {
  const normalized = stripVietnameseAccents(query)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  if (!normalized) return true;
  return (
    AI_HANDLE_QUERY_KEYWORDS.some(
      (kw) => kw.includes(normalized) || normalized.includes(kw),
    ) || 'thammuunoibo'.includes(normalized)
  );
}

/**
 * Filters mentionable customer orders as the agent types after `@`.
 * If the agent is typing the AI handle itself (e.g. `@try`), keeps the customer's
 * recent orders visible so 1-tap selection remains immediate.
 */
export function filterMentionableOrders<
  T extends {
    orderCode: string;
    receiptNumber?: string | null;
    primaryItemName?: string | null;
    status?: string | null;
    customerName?: string | null;
    customerPhone?: string | null;
    customerEmail?: string | null;
  },
>(orders: readonly T[], query: string): T[] {
  const rawQuery = query.trim();
  if (!rawQuery) {
    return [...orders];
  }
  const normalizedQuery = stripVietnameseAccents(rawQuery).toLowerCase();
  const compactQuery = normalizedQuery.replace(/[^a-z0-9]/g, '');
  const queryDigits = rawQuery.replace(/\D/g, '');

  const matched = orders.filter((order) => {
    const rec = order as unknown as Record<string, unknown>;
    const rawPhone = String(
      order.customerPhone ?? rec.phone ?? rec.recipientPhone ?? '',
    );
    const phoneDigits = rawPhone.replace(/\D/g, '');
    const haystack = stripVietnameseAccents(
      [
        order.orderCode,
        order.receiptNumber ?? '',
        order.primaryItemName ?? '',
        order.status ?? '',
        order.customerName ?? String(rec.recipientName ?? ''),
        rawPhone,
        order.customerEmail ?? String(rec.email ?? ''),
      ].join(' '),
    ).toLowerCase();
    const compactHaystack = haystack.replace(/[^a-z0-9]/g, '');

    // Also match BFF-masked phone like 090***4567 against full digit query 0901234567
    const maskedPhoneMatch =
      rawPhone.includes('*') &&
      queryDigits.length >= 7 &&
      (() => {
        const [prefix = '', suffix = ''] = rawPhone
          .split(/\*+/)
          .map((s) => s.replace(/\D/g, ''));
        return (
          (prefix.length >= 2 &&
            suffix.length >= 2 &&
            queryDigits.startsWith(prefix) &&
            queryDigits.endsWith(suffix)) ||
          (suffix.length >= 3 && queryDigits.endsWith(suffix))
        );
      })();

    return (
      haystack.includes(normalizedQuery) ||
      (compactQuery.length > 0 && compactHaystack.includes(compactQuery)) ||
      (queryDigits.length >= 4 && phoneDigits.includes(queryDigits)) ||
      maskedPhoneMatch
    );
  });

  if (matched.length > 0) {
    return matched;
  }

  // Never discard server-returned ?q= matches when searching by phone (>= 4 digits starting with 0/+84 or >= 8 digits) or email
  const isPhoneOrEmailQuery =
    rawQuery.includes('@') ||
    (queryDigits.length >= 4 &&
      (/^0[2-9]\d{2,}$/.test(queryDigits) ||
        /^\+?84\d{2,}$/.test(rawQuery.replace(/\s+/g, '')) ||
        queryDigits.length >= 8));
  if (isPhoneOrEmailQuery && orders.length > 0) {
    return [...orders];
  }

  // While typing `@try` or `@ai`, keep recent orders handy below the AI option
  if (
    compactQuery.length > 0 &&
    AI_HANDLE_QUERY_KEYWORDS.some((kw) => kw.startsWith(compactQuery))
  ) {
    return [...orders];
  }

  return [];
}

/**
 * Filters 1-tap quick prompts in the `@` popover as the agent types after `@`.
 */
export function filterWhisperQuickPrompts(
  prompts: readonly WhisperQuickPromptOption[],
  query: string,
): WhisperQuickPromptOption[] {
  const rawQuery = query.trim();
  if (!rawQuery) {
    return [...prompts];
  }
  const normalizedQuery = stripVietnameseAccents(rawQuery).toLowerCase();
  const compactQuery = normalizedQuery.replace(/[^a-z0-9]/g, '');

  const matched = prompts.filter((item) => {
    const haystack = stripVietnameseAccents(
      `${item.label} ${item.prompt} ${item.description}`,
    ).toLowerCase();
    return haystack.includes(normalizedQuery);
  });

  if (matched.length > 0) {
    return matched;
  }

  if (
    compactQuery.length > 0 &&
    (AI_HANDLE_QUERY_KEYWORDS.some((kw) => kw.startsWith(compactQuery)) ||
      compactQuery.startsWith('ord') ||
      compactQuery.startsWith('bl'))
  ) {
    return [...prompts];
  }

  return [];
}

export interface WhisperBadgeMeta {
  label: string;
  tone: 'emerald' | 'rose' | 'amber' | 'stone';
}

export function getWhisperReturnEligibilityBadgeMeta(
  hint: string | null | undefined,
): WhisperBadgeMeta {
  const upper = String(hint ?? '').trim().toUpperCase();
  switch (upper) {
    case 'IN_WINDOW':
      return { label: 'Còn hạn đổi trả', tone: 'emerald' };
    case 'EXPIRED':
      return { label: 'Quá hạn', tone: 'rose' };
    case 'NOT_DELIVERED':
      return { label: 'Chưa giao', tone: 'amber' };
    case 'CANCELLED':
      return { label: 'Đã hủy', tone: 'stone' };
    default:
      return { label: 'Cần kiểm tra', tone: 'stone' };
  }
}

export function getWhisperPolicyStatusMeta(
  status: string | null | undefined,
): WhisperBadgeMeta {
  const upper = String(status ?? '').trim().toUpperCase();
  switch (upper) {
    case 'ELIGIBLE':
      return { label: '✓ Đủ điều kiện', tone: 'emerald' };
    case 'INELIGIBLE':
      return { label: '✕ Không đủ điều kiện', tone: 'rose' };
    case 'NEEDS_MANUAL_REVIEW':
    default:
      return { label: '⚠ Cần kiểm tra thủ công', tone: 'amber' };
  }
}

export interface ComposerEnterDecisionInput {
  key: string;
  shiftKey: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  isPopoverOpen: boolean;
  popoverItemCount?: number;
  hasNonEmptyDraft: boolean;
  isBusy?: boolean;
}

export type ComposerEnterAction =
  | 'select_popover_item'
  | 'submit'
  | 'newline'
  | 'noop';

/**
 * Pure keyboard dispatcher for the CSKH / Whisper composer textarea:
 * - Ignores IME composition commits (`isComposing` or `keyCode === 229`).
 * - When `@` popover is open with options, `Enter` selects the highlighted option.
 * - When popover is closed, `Enter` submits immediately; `Shift+Enter` inserts a newline.
 */
export function resolveComposerEnterAction(
  input: ComposerEnterDecisionInput,
): ComposerEnterAction {
  if (input.key !== 'Enter') {
    return 'noop';
  }
  if (input.isComposing || input.keyCode === 229) {
    return 'noop';
  }
  if (input.isPopoverOpen) {
    return (input.popoverItemCount ?? 1) > 0 ? 'select_popover_item' : 'noop';
  }
  if (input.shiftKey) {
    return 'newline';
  }
  if (input.ctrlKey || input.metaKey || input.altKey) {
    return 'noop';
  }
  if (!input.hasNonEmptyDraft || input.isBusy) {
    return 'noop';
  }
  return 'submit';
}

export interface WhisperIntentDisplayMeta {
  headerLabel: string;
  showReturnPolicyPill: boolean;
}

/**
 * Resolves the contextual header & whether to show the return-policy status pill
 * on a Whisper Assist Card. Prevents showing a misleading return-policy
 * "Cần kiểm tra thủ công" badge on free-form order lookup, conversation summary,
 * or general policy Q&A cards.
 */
export function getWhisperIntentDisplayMeta(params: {
  intentMode?: string | null;
  hasOrderSnapshot?: boolean;
  hasPolicyCheck?: boolean;
  policyStatus?: string | null;
}): WhisperIntentDisplayMeta {
  const upper = String(params.intentMode ?? '').trim().toUpperCase();
  switch (upper) {
    case 'ORDER_LOOKUP':
      return {
        headerLabel: 'KẾT QUẢ TRA CỨU ĐƠN HÀNG KHÁCH ĐANG CHAT',
        showReturnPolicyPill: false,
      };
    case 'CONVERSATION_ASSIST':
      return {
        headerLabel: 'PHÂN TÍCH NGỮ CẢNH HỘI THOẠI',
        showReturnPolicyPill: false,
      };
    case 'GENERAL_QA':
      return {
        headerLabel: 'TRA CỨU CHÍNH SÁCH TRYVIBE',
        showReturnPolicyPill: false,
      };
    case 'POLICY_RETURN_CHECK':
      return {
        headerLabel: 'ĐỐI CHIẾU ĐƠN HÀNG & CHÍNH SÁCH TRYVIBE',
        showReturnPolicyPill: Boolean(params.hasPolicyCheck),
      };
    default: {
      const statusUpper = String(params.policyStatus ?? '').trim().toUpperCase();
      const isExplicitLegacyPolicyCheck =
        Boolean(params.hasPolicyCheck) &&
        (Boolean(params.hasOrderSnapshot) ||
          statusUpper === 'ELIGIBLE' ||
          statusUpper === 'INELIGIBLE');
      return {
        headerLabel: 'ĐỐI CHIẾU ĐƠN HÀNG & CHÍNH SÁCH TRYVIBE',
        showReturnPolicyPill: isExplicitLegacyPolicyCheck,
      };
    }
  }
}

const WHISPER_ORDER_STATUS_LABELS_VI: Record<string, string> = {
  PENDING: 'Chờ xác nhận',
  PENDING_PAYMENT: 'Chờ thanh toán',
  CONFIRMED: 'Đã xác nhận',
  PACKING: 'Đang đóng gói',
  SHIPPED: 'Đang giao',
  SHIPPING: 'Đang giao',
  IN_TRANSIT: 'Đang vận chuyển',
  DELIVERED: 'Đã giao',
  COMPLETED: 'Hoàn tất',
  CANCELLED: 'Đã hủy',
  RETURNED: 'Đã hoàn trả',
  REFUNDED: 'Đã hoàn tiền',
};

export function formatWhisperOrderStatusVi(status: string): string {
  const upper = String(status ?? '').trim().toUpperCase();
  return WHISPER_ORDER_STATUS_LABELS_VI[upper] ?? status;
}

const WHISPER_PAYMENT_STATUS_LABELS_VI: Record<string, string> = {
  PAID: 'Đã thanh toán',
  SUCCEEDED: 'Đã thanh toán',
  COMPLETED: 'Đã thanh toán',
  PENDING: 'Chờ thanh toán',
  AWAITING_PAYMENT: 'Chờ thanh toán',
  UNPAID: 'Chưa thanh toán',
  COD: 'Thu hộ COD',
  COD_PENDING: 'Chờ thu hộ COD',
  REFUNDED: 'Đã hoàn tiền',
  PARTIALLY_REFUNDED: 'Hoàn tiền một phần',
  FAILED: 'Thanh toán thất bại',
  CANCELLED: 'Đã hủy thanh toán',
  EXPIRED: 'Hết hạn thanh toán',
};

export function formatWhisperPaymentStatusVi(status: string): string {
  const trimmed = String(status ?? '').trim();
  const upper = trimmed.toUpperCase();
  return WHISPER_PAYMENT_STATUS_LABELS_VI[upper] ?? (trimmed || 'Chưa xác định');
}

const WHISPER_LOYALTY_TIER_LABELS_VI: Record<string, string> = {
  SLEEPING: 'Hạng Ngủ đông',
  MEMBER: 'Hạng Thành viên',
  BRONZE: 'Hạng Thành viên',
  SILVER: 'Hạng Bạc',
  GOLD: 'Hạng Vàng',
  PLATINUM: 'Hạng Bạch Kim',
  DIAMOND: 'Hạng Kim Cương',
};

export function formatWhisperLoyaltyTierVi(tier: string): string {
  const upper = String(tier ?? '').trim().toUpperCase();
  return WHISPER_LOYALTY_TIER_LABELS_VI[upper] ?? 'Hạng Thành viên';
}

const WHISPER_RMA_STATUS_LABELS_VI: Record<string, string> = {
  RMA_REQUESTED: 'Chờ duyệt',
  REQUESTED: 'Chờ duyệt',
  PENDING: 'Chờ duyệt',
  RMA_APPROVED: 'Đã duyệt phiếu',
  APPROVED: 'Đã duyệt phiếu',
  EXCHANGE_RESERVED: 'Đã giữ hàng đổi',
  INSTANT_2WAY_DISPATCHED: 'Đang đổi 2 chiều',
  RETURN_IN_TRANSIT: 'Hàng hoàn đang về',
  QC_INSPECTING: 'Đang kiểm định',
  QC_PASSED: 'Đạt kiểm định',
  QC_FAILED: 'Không đạt kiểm định',
  EXCHANGE_SHIPPED: 'Đã gửi hàng đổi',
  REFUND_PROCESSING: 'Đang hoàn tiền',
  RMA_COMPLETED: 'Hoàn tất đổi trả',
  COMPLETED: 'Hoàn tất đổi trả',
  RMA_REJECTED: 'Từ chối đổi trả',
  REJECTED: 'Từ chối đổi trả',
  RMA_CANCELLED: 'Đã hủy phiếu',
  CANCELLED: 'Đã hủy phiếu',
};

export function formatWhisperRmaStatusVi(status: string): string {
  const trimmed = String(status ?? '').trim();
  const upper = trimmed.toUpperCase();
  return WHISPER_RMA_STATUS_LABELS_VI[upper] ?? (trimmed || 'Đang xử lý');
}

const WHISPER_POLICY_RULE_LABELS_VI: Record<string, string> = {
  RULE_RETURN_EXCHANGE_POLICY: 'Quy định đổi trả 7–14 ngày',
  RULE_SIZE_EXCHANGE_POLICY: 'Quy định hỗ trợ đổi size',
  RULE_PROOF_VALIDATION: 'Quy tắc đối soát chứng từ',
  RULE_ORDER_MISMATCH_TROUBLESHOOTING: 'Quy trình xử lý lệch đơn & biên lai',
  RULE_HUMAN_HANDOVER_SOP: 'Quy trình bàn giao chuyên viên CSKH',
  RULE_FLASH_SALE_FINAL_SALE: 'Quy định hàng Flash Sale / Hạn chế đổi trả',
  RULE_VIP_LOYALTY_PRIVILEGE: 'Đặc quyền thành viên VIP',
};

export function formatWhisperPolicyRuleCodeVi(code: string): string {
  const trimmed = String(code ?? '').trim();
  const upper = trimmed.toUpperCase();
  if (WHISPER_POLICY_RULE_LABELS_VI[upper]) {
    return WHISPER_POLICY_RULE_LABELS_VI[upper];
  }
  if (/^RULE_[A-Z0-9_]+$/.test(upper)) {
    return 'Quy định đối chiếu nội bộ';
  }
  return trimmed || 'Quy định chính sách';
}
