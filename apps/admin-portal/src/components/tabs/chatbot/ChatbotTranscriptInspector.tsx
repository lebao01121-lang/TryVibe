'use client';

import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import {
  ChatAttachmentType,
  ChatCompensationActionType,
  ChatComplaintCategory,
  ChatErpVerificationStatus,
  ChatFeedbackRating,
  ChatImageProofCategory,
  ChatMessageVisibility,
  ChatQualityLabel,
  ChatSenderType,
  ChatSessionDekStatus,
  ChatSessionStatus,
  OmnichannelPlatform,
  ReceiptForensicsVerdict,
  type ChatMessageDto,
  type ChatPolicySuggestionsResponse,
  type ChatReceiptAttachment,
  type ChatSessionDetailDto,
  type ChatSessionIntegrityAuditDto,
  type CustomerOrderMentionItem,
  type ExecuteCompensationResolutionRequest,
  type WhisperAiAssistRequest,
  type WhisperQuickPrompt,
} from '@atelier/contracts';
import { usePagination } from '@/hooks/usePagination';
import { PaginationBar } from '@/components/PaginationBar';
import { normalizeAdminMediaUrl } from '@/lib/api-client';
import { AdminPrivateAttachmentImage } from './AdminPrivateAttachmentImage';
import {
  ChatbotDossierRightSidebar,
  type InspectorTab,
} from './ChatbotDossierRightSidebar';
import {
  ChatbotCompensationAndFraudModals,
  ChatbotInlineModerationForms,
} from './ChatbotInspectorModals';
import {
  cleanRedactedChatTokensVi,
  resolveFriendlyCustomerIdentity,
  stripChatMarkdownPreview,
} from './ChatbotSessionListPanel';
import { WhisperAssistMessageCard } from './WhisperAssistMessageCard';
import {
  WhisperMentionPopover,
  buildWhisperPopoverItems,
  type WhisperPopoverFlatItem,
} from './WhisperMentionPopover';
import {
  WHISPER_AI_MENTION_HANDLE,
  applyWhisperPopoverSelection,
  buildPublicReplyDraftFromWhisper,
  detectActiveAtTrigger,
  detectWhisperComposerMode,
  extractMentionedOrderCodes,
  resolveComposerEnterAction,
} from './whisper-mention-helpers';
import {
  CHAT_ATTACHMENT_TYPE_LABELS_VI,
  CHAT_COMPLAINT_CATEGORY_LABELS_VI,
  CHAT_PII_LABELS_VI,
  buildAdminReceiptReconciliationView,
  computeReplyWindowSlaDisplay,
  computeSlaBadgeInfo,
  formatDateTimeVi,
  formatMaskedAccountLast4,
  formatReceiptAmountDeltaVi,
  formatRedactedRegionLabelVi,
  formatSecurityGuardrailLabelVi,
  formatVnd,
  getAdminAttachmentVerdictBadge,
  getAdminAttachmentVerdictBadgeClasses,
  getAutoDispatchBadgeClasses,
  getFrustrationBadgeDisplay,
  getOmnichannelPlatformBadgeStyle,
  isClosedChatSessionStatus,
  isSessionSlaWarningVisible,
  isUnmaskPiiStateActive,
  resolveAdminProofRbacBadge,
  resolveAdminSizeExchangeDossier,
  resolvePrimaryHeaderAction,
  resolveSessionAutoDispatchBadge,
  type AdminProjectedAttachment,
  type ChatbotPermissions,
} from './chatbot-utils';

const INLINE_CHAT_TOKEN_RE =
  /(\*\*[^*\n]+\*\*|#[A-Z]{2,6}-[A-Z0-9-]{3,})/g;

/**
 * Pure React inline Markdown formatter for CSKH chat bubbles (NO dangerouslySetInnerHTML):
 * converts `**bold**` -> `<strong>`, `* ` / `- ` lines -> `• ` bullet rows, and
 * `#ORDER_CODE` -> subtle inline highlighted chips, stripping any stray raw `**`.
 */
export function renderCleanChatMarkdown(
  rawText: string,
  options?: { isOutgoingAgent?: boolean; darkMode?: boolean },
): ReactNode {
  const cleanedText = cleanRedactedChatTokensVi(rawText);
  if (!cleanedText) return null;
  const isOutgoing = Boolean(options?.isOutgoingAgent);
  const dark = Boolean(options?.darkMode);
  const chipCls = isOutgoing
    ? 'rounded-md bg-white/20 px-1.5 py-0.5 font-mono text-[12px] font-semibold text-white tabular-nums'
    : dark
      ? 'rounded-md bg-blue-500/20 px-1.5 py-0.5 font-mono text-[12px] font-semibold text-blue-200 tabular-nums'
      : 'rounded-md bg-blue-600/10 px-1.5 py-0.5 font-mono text-[12px] font-semibold text-[#1D4ED8] tabular-nums';

  const renderInlineTokens = (line: string, lineIdx: number): ReactNode[] =>
    line.split(INLINE_CHAT_TOKEN_RE).map((part, tokenIdx) => {
      if (!part) return null;
      if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
        return (
          <strong key={`b-${lineIdx}-${tokenIdx}`} className="font-semibold">
            {part.slice(2, -2)}
          </strong>
        );
      }
      if (/^#[A-Z]{2,6}-[A-Z0-9-]{3,}$/.test(part)) {
        return (
          <span key={`c-${lineIdx}-${tokenIdx}`} className={chipCls}>
            {part}
          </span>
        );
      }
      return (
        <Fragment key={`t-${lineIdx}-${tokenIdx}`}>
          {part.replace(/\*\*/g, '')}
        </Fragment>
      );
    });

  const lines = cleanedText.split(/\r?\n/);
  return (
    <div className="space-y-1 break-words leading-relaxed">
      {lines.map((rawLine, idx) => {
        const trimmed = rawLine.trim();
        if (!trimmed) {
          return <div key={`sp-${idx}`} className="h-1.5" />;
        }
        const bulletMatch = rawLine.match(/^\s*(?:[*-]|•)\s+(.+)$/);
        if (bulletMatch) {
          return (
            <div key={`li-${idx}`} className="flex items-start gap-2 pl-0.5">
              <span aria-hidden="true" className="select-none opacity-75">
                •
              </span>
              <span className="min-w-0 flex-1">
                {renderInlineTokens(bulletMatch[1] ?? '', idx)}
              </span>
            </div>
          );
        }
        return <p key={`p-${idx}`}>{renderInlineTokens(rawLine, idx)}</p>;
      })}
    </div>
  );
}

function formatTimeShortVi(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
}

export interface UnmaskPiiBannerState {
  auditLogId: string;
  unmaskedAt: string;
  expiresAt?: string;
  reason: string;
  byMessageId: Record<string, string>;
}

export interface ChatbotTranscriptInspectorProps {
  detail: ChatSessionDetailDto | null;
  loading: boolean;
  darkMode: boolean;
  permissions: ChatbotPermissions;
  mfaVerified: boolean;
  focusMessageId: string | null;
  typingIndicator: { senderName: string; isTyping: boolean } | null;
  unmaskState: UnmaskPiiBannerState | null;
  policySuggestions?: ChatPolicySuggestionsResponse | null;
  policySuggestionsLoading?: boolean;
  integrityAudit?: ChatSessionIntegrityAuditDto | null;
  integrityAuditLoading?: boolean;
  integrityAuditError?: string | null;
  onCheckIntegrityAudit?: (manual?: boolean) => Promise<void>;
  liveSlaWarningSessionIds?: ReadonlySet<string>;
  busyAction: string | null;
  onClaimNextPriority?: () => void;
  claimingNext?: boolean;
  onTakeover: () => Promise<void>;
  onReleaseToAi: () => Promise<void>;
  onCloseSession: () => Promise<void>;
  onSendAgentReply: (content: string) => Promise<boolean>;
  onSendWhisperAi?: (payload: WhisperAiAssistRequest) => Promise<boolean>;
  mentionableOrders?: readonly CustomerOrderMentionItem[];
  mentionableOrdersActiveCode?: string | null;
  mentionableQuickPrompts?: readonly WhisperQuickPrompt[];
  mentionableOrdersLoading?: boolean;
  onSearchMentionableOrders?: (query: string) => void;
  onAgentTyping: (isTyping: boolean) => void;
  onFlagAbuse: (reason: string, forceClose: boolean) => Promise<boolean>;
  onUnmaskPii: (reason: string) => Promise<boolean>;
  onClearUnmaskPii: () => void;
  onCryptoShredSession?: (payload: {
    reason: string;
    purgeReceiptImages: boolean;
  }) => Promise<boolean>;
  onExecuteCompensation?: (
    payload: ExecuteCompensationResolutionRequest,
    idempotencyKey: string,
  ) => Promise<boolean>;
  onRefreshPolicySuggestions?: () => Promise<void>;
  onAnnotateMessage: (
    messageId: string,
    payload: {
      qualityLabel: ChatQualityLabel;
      note?: string;
      suggestedAnswer?: string;
    },
  ) => Promise<boolean>;
  onPromoteToRag: (
    messageId: string,
    payload: {
      title: string;
      category: string;
      content: string;
      tags: string[];
      qualityLabel?: ChatQualityLabel;
      note?: string;
    },
  ) => Promise<{ promotedRagDocId: string | null }>;
  onNavigateRagKb?: () => void;
  onNavigateOrderRma?: (
    orderCode: string,
    options?: { focusRma?: boolean },
  ) => void;
  onOrderBound?: () => Promise<void> | void;
}

export function ChatbotTranscriptInspector({
  detail,
  loading,
  darkMode,
  permissions,
  mfaVerified,
  focusMessageId,
  typingIndicator,
  unmaskState,
  policySuggestions = null,
  policySuggestionsLoading = false,
  integrityAudit = null,
  integrityAuditLoading = false,
  integrityAuditError = null,
  onCheckIntegrityAudit,
  liveSlaWarningSessionIds,
  busyAction,
  onClaimNextPriority,
  claimingNext = false,
  onTakeover,
  onReleaseToAi,
  onCloseSession,
  onSendAgentReply,
  onSendWhisperAi,
  mentionableOrders = [],
  mentionableOrdersActiveCode = null,
  mentionableQuickPrompts,
  mentionableOrdersLoading = false,
  onSearchMentionableOrders,
  onAgentTyping,
  onFlagAbuse,
  onUnmaskPii,
  onClearUnmaskPii,
  onCryptoShredSession,
  onExecuteCompensation,
  onRefreshPolicySuggestions,
  onAnnotateMessage,
  onPromoteToRag,
  onNavigateRagKb,
  onNavigateOrderRma,
  onOrderBound,
}: ChatbotTranscriptInspectorProps) {
  const [selectedMessageId, setSelectedMessageId] = useState<string | null>(
    null,
  );
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('workspace');
  const [profileOpen, setProfileOpen] = useState(true);
  const [detailsAccordionOpen, setDetailsAccordionOpen] = useState(false);
  const [replyText, setReplyText] = useState('');
  const [forceWhisperMode, setForceWhisperMode] = useState(false);
  const [popoverForcedOpen, setPopoverForcedOpen] = useState(false);
  const [popoverDismissedAtStart, setPopoverDismissedAtStart] = useState<
    number | null
  >(null);
  const [replyCursorPos, setReplyCursorPos] = useState(0);
  const [popoverHighlightIndex, setPopoverHighlightIndex] = useState(0);
  const [moreActionsOpen, setMoreActionsOpen] = useState(false);

  const [flagModalOpen, setFlagModalOpen] = useState(false);
  const [unmaskModalOpen, setUnmaskModalOpen] = useState(false);
  const [cryptoShredModalOpen, setCryptoShredModalOpen] = useState(false);

  const [compModalOpen, setCompModalOpen] = useState(false);
  const [compActionType, setCompActionType] =
    useState<ChatCompensationActionType>(
      ChatCompensationActionType.RESTORE_ORDER_AND_VOUCHER,
    );
  const [compOrderCode, setCompOrderCode] = useState('');
  const [compVoucherAmountVnd, setCompVoucherAmountVnd] = useState(50_000);
  const [compMinOrderVnd, setCompMinOrderVnd] = useState(300_000);
  const [compNote, setCompNote] = useState('');
  const [compIdempotencyKey, setCompIdempotencyKey] = useState('');
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const transcriptScrollContainerRef = useRef<HTMLDivElement | null>(null);
  const replyInputRef = useRef<HTMLTextAreaElement | null>(null);
  const composerContainerRef = useRef<HTMLDivElement | null>(null);
  const moreActionsRef = useRef<HTMLDivElement | null>(null);
  const typingTimerRef = useRef<number | null>(null);
  const autoFetchedPolicySessionRef = useRef<string | null>(null);
  const autoFetchedIntegritySessionRef = useRef<string | null>(null);

  const session = detail?.session ?? null;
  const messages = useMemo(() => detail?.messages ?? [], [detail?.messages]);
  const sessionAttachments = useMemo<ChatReceiptAttachment[]>(() => {
    const seen = new Set<string>();
    const list: ChatReceiptAttachment[] = [];
    for (const att of detail?.attachments ?? []) {
      if (!seen.has(att.id)) {
        seen.add(att.id);
        list.push(att);
      }
    }
    for (const msg of messages) {
      for (const att of msg.attachments ?? []) {
        if (!seen.has(att.id)) {
          seen.add(att.id);
          list.push(att);
        }
      }
    }
    return list;
  }, [detail?.attachments, messages]);

  useEffect(() => {
    if (!detail) {
      setSelectedMessageId(null);
      return;
    }
    if (focusMessageId && messages.some((m) => m.id === focusMessageId)) {
      setSelectedMessageId(focusMessageId);
      return;
    }
    if (
      selectedMessageId &&
      messages.some((m) => m.id === selectedMessageId)
    ) {
      return;
    }
    const lastAi = [...messages]
      .reverse()
      .find((m) => m.senderType === ChatSenderType.AI_ASSISTANT);
    setSelectedMessageId(lastAi?.id ?? messages[messages.length - 1]?.id ?? null);
  }, [detail, focusMessageId, messages, selectedMessageId]);

  useEffect(() => {
    setMoreActionsOpen(false);
    setFlagModalOpen(false);
    setUnmaskModalOpen(false);
    setCryptoShredModalOpen(false);
    setCompModalOpen(false);
    setDetailsAccordionOpen(false);
    setInspectorTab('workspace');
    setCompNote('');
    setCompIdempotencyKey('');
    setReplyText('');
    setForceWhisperMode(false);
    setPopoverForcedOpen(false);
    setPopoverDismissedAtStart(null);
    setReplyCursorPos(0);
    setPopoverHighlightIndex(0);
    autoFetchedPolicySessionRef.current = null;
    autoFetchedIntegritySessionRef.current = null;
  }, [session?.id]);

  useEffect(() => {
    if (!moreActionsOpen) return undefined;
    const handleMouseDown = (ev: MouseEvent) => {
      if (
        moreActionsRef.current &&
        ev.target instanceof Node &&
        !moreActionsRef.current.contains(ev.target)
      ) {
        setMoreActionsOpen(false);
      }
    };
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        setMoreActionsOpen(false);
      }
    };
    document.addEventListener('mousedown', handleMouseDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [moreActionsOpen]);

  useEffect(() => {
    if (!compModalOpen) return undefined;
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && busyAction !== 'compensation') {
        setCompModalOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [compModalOpen, busyAction]);

  useEffect(() => {
    if (!session?.id) return;
    if (!onRefreshPolicySuggestions || policySuggestionsLoading) return;
    if (policySuggestions?.sessionId === session.id) return;
    if (autoFetchedPolicySessionRef.current === session.id) return;
    autoFetchedPolicySessionRef.current = session.id;
    void onRefreshPolicySuggestions();
  }, [
    session?.id,
    onRefreshPolicySuggestions,
    policySuggestionsLoading,
    policySuggestions?.sessionId,
  ]);

  useEffect(() => {
    if (inspectorTab !== 'ai-tech' || !session?.id || !permissions.isSuperAdmin) {
      return;
    }
    if (!onCheckIntegrityAudit || integrityAuditLoading) return;
    if (integrityAudit?.sessionId === session.id) return;
    if (autoFetchedIntegritySessionRef.current === session.id) return;
    autoFetchedIntegritySessionRef.current = session.id;
    void onCheckIntegrityAudit(false);
  }, [
    inspectorTab,
    session?.id,
    permissions.isSuperAdmin,
    onCheckIntegrityAudit,
    integrityAuditLoading,
    integrityAudit?.sessionId,
  ]);

  useEffect(() => {
    const el = transcriptScrollContainerRef.current;
    if (el) {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    }
  }, [messages.length]);

  const selectedMessage: ChatMessageDto | null = useMemo(() => {
    if (!selectedMessageId) return null;
    return messages.find((m) => m.id === selectedMessageId) ?? null;
  }, [messages, selectedMessageId]);

  const messagesPag = usePagination(messages, {
    defaultPageSize: 20,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [session?.id],
  });

  useEffect(() => {
    return () => {
      if (typingTimerRef.current !== null) {
        window.clearTimeout(typingTimerRef.current);
      }
    };
  }, []);

  const serverEvictedOrder = Boolean(
    detail &&
      'verifiedOrderContext' in detail &&
      detail.verifiedOrderContext === null,
  );

  const verifiedOrderContext = useMemo(
    () =>
      serverEvictedOrder
        ? null
        : detail?.verifiedOrderContext ??
          session?.verifiedOrderContext ??
          session?.handoverSummary?.verifiedOrderContext ??
          sessionAttachments.find((a) => a.verifiedOrderContext?.matched)
            ?.verifiedOrderContext ??
          sessionAttachments.find((a) => a.verifiedOrderContext)
            ?.verifiedOrderContext ??
          null,
    [
      serverEvictedOrder,
      detail?.verifiedOrderContext,
      session?.verifiedOrderContext,
      session?.handoverSummary?.verifiedOrderContext,
      sessionAttachments,
    ],
  );
  const sizeExchangeContext = useMemo(
    () =>
      resolveAdminSizeExchangeDossier({
        detail,
        session,
        messages,
      }),
    [detail, session, messages],
  );
  const activePolicySuggestions =
    policySuggestions && session && policySuggestions.sessionId === session.id
      ? policySuggestions
      : null;

  const effectiveDraftReply =
    activePolicySuggestions?.draftAgentReply?.trim() ||
    session?.handoverSummary?.draftAgentReply?.trim() ||
    '';

  const reconciliationView = useMemo(
    () =>
      session
        ? buildAdminReceiptReconciliationView(session, sessionAttachments)
        : null,
    [session, sessionAttachments],
  );

  const canReplyPublicNow = Boolean(
    session &&
      permissions.canHandover &&
      session.status === ChatSessionStatus.AGENT_HANDLING,
  );
  const canWhisperNow = Boolean(
    session &&
      onSendWhisperAi &&
      permissions.canHandover &&
      session.status !== ChatSessionStatus.ARCHIVED &&
      session.status !== ChatSessionStatus.FLAGGED_ABUSE,
  );
  const isWhisperOnlySession = canWhisperNow && !canReplyPublicNow;
  const isWhisperMode =
    canWhisperNow &&
    (isWhisperOnlySession ||
      detectWhisperComposerMode(replyText, forceWhisperMode));

  const activeAtTrigger = useMemo(
    () => (canWhisperNow ? detectActiveAtTrigger(replyText, replyCursorPos) : null),
    [canWhisperNow, replyText, replyCursorPos],
  );
  const isPopoverOpen = Boolean(
    canWhisperNow &&
      (popoverForcedOpen ||
        (activeAtTrigger !== null &&
          popoverDismissedAtStart !== activeAtTrigger.startIndex)),
  );
  const popoverQuery = activeAtTrigger?.query ?? '';

  const popoverActiveOrderCode = useMemo(() => {
    const candidates = [
      mentionableOrdersActiveCode,
      sizeExchangeContext?.orderCode,
      verifiedOrderContext?.orderCode,
      session?.handoverSummary?.orderCode,
      session?.attributedOrderCode,
      session?.compensationResult?.orderCode,
      reconciliationView?.matchedOrderCode,
      sessionAttachments.find((att) => att.orderCode?.trim())?.orderCode,
    ];
    for (const code of candidates) {
      const cleaned = (code ?? '').replace(/^#+/, '').trim();
      if (cleaned.length > 0) return cleaned;
    }
    return null;
  }, [
    mentionableOrdersActiveCode,
    sizeExchangeContext?.orderCode,
    verifiedOrderContext?.orderCode,
    session?.handoverSummary?.orderCode,
    session?.attributedOrderCode,
    session?.compensationResult?.orderCode,
    reconciliationView?.matchedOrderCode,
    sessionAttachments,
  ]);

  const popoverItems = useMemo(
    () =>
      buildWhisperPopoverItems({
        query: popoverQuery,
        orders: mentionableOrders,
        quickPrompts: mentionableQuickPrompts,
        activeOrderCode: popoverActiveOrderCode,
      }),
    [
      popoverQuery,
      mentionableOrders,
      mentionableQuickPrompts,
      popoverActiveOrderCode,
    ],
  );

  useEffect(() => {
    setPopoverHighlightIndex(0);
  }, [isPopoverOpen, popoverQuery]);

  useEffect(() => {
    if (popoverHighlightIndex >= popoverItems.length && popoverItems.length > 0) {
      setPopoverHighlightIndex(popoverItems.length - 1);
    }
  }, [popoverHighlightIndex, popoverItems.length]);

  useEffect(() => {
    if (!isPopoverOpen) return undefined;
    const handleOutsideClick = (ev: MouseEvent) => {
      if (
        composerContainerRef.current &&
        ev.target instanceof Node &&
        !composerContainerRef.current.contains(ev.target)
      ) {
        setPopoverForcedOpen(false);
        if (activeAtTrigger) {
          setPopoverDismissedAtStart(activeAtTrigger.startIndex);
        }
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, [isPopoverOpen, activeAtTrigger]);

  useEffect(() => {
    if (!isPopoverOpen || !session?.id || !onSearchMentionableOrders) {
      return undefined;
    }
    const timer = window.setTimeout(() => {
      onSearchMentionableOrders(popoverQuery);
    }, 220);
    return () => window.clearTimeout(timer);
  }, [isPopoverOpen, popoverQuery, session?.id, onSearchMentionableOrders]);

  useEffect(() => {
    if (isWhisperMode) {
      onAgentTyping(false);
    }
  }, [isWhisperMode, onAgentTyping]);

  useEffect(() => {
    if (!focusMessageId) return;
    const idx = messages.findIndex((m) => m.id === focusMessageId);
    if (idx >= 0) {
      const targetPage = Math.floor(idx / messagesPag.pageSize) + 1;
      if (targetPage !== messagesPag.page) {
        messagesPag.setPage(targetPage);
      }
    }
  }, [focusMessageId, messages, messagesPag]);

  const surface = darkMode
    ? 'border-[#222631] bg-[#13161C] text-[#F9FAFB]'
    : 'border-[#EAECF0] bg-white text-[#111827]';
  const subtleCard = darkMode
    ? 'border-[#222631] bg-[#1C2029] text-[#F9FAFB]'
    : 'border-[#EAECF0] bg-[#F8F9FB] text-[#111827]';
  const inputCls = darkMode
    ? 'border-[#222631] bg-[#1C2029] text-[#F9FAFB] placeholder:text-[#6B7280] focus:border-blue-400/50'
    : 'border-[#EAECF0] bg-white text-[#111827] placeholder:text-[#9CA3AF] focus:border-blue-500';
  const mutedText = darkMode ? 'text-[#9CA3AF]' : 'text-[#6B7280]';

  if (loading && !detail) {
    return (
      <section
        className={`flex h-full min-h-[540px] items-center justify-center rounded-2xl border p-8 text-[13px] shadow-xs ${surface}`}
      >
        Đang mở cuộc trò chuyện và hồ sơ khách hàng...
      </section>
    );
  }

  if (!detail || !session) {
    return (
      <section
        data-testid="chatbot-empty-onboarding"
        className={`flex h-full min-h-[540px] flex-col items-center justify-center rounded-2xl border p-8 shadow-xs ${surface}`}
      >
        <div className="w-full max-w-md text-center">
          <div
            className={`mx-auto flex h-14 w-14 items-center justify-center rounded-full text-2xl ${
              darkMode
                ? 'bg-[#1E2433] text-[#93C5FD]'
                : 'bg-[#EEF2FF] text-[#1D4ED8]'
            }`}
          >
            💬
          </div>
          <h3 className="mt-4 text-lg font-bold">
            Sẵn sàng trò chuyện &amp; hỗ trợ khách hàng
          </h3>
          <p className={`mt-1.5 text-[13px] leading-relaxed ${mutedText}`}>
            Chọn một khách hàng ở cột danh sách bên trái hoặc bấm nhận ngay khách
            đang chờ hỗ trợ để bắt đầu.
          </p>

          {onClaimNextPriority && permissions.canHandover ? (
            <div className="mt-5 flex justify-center">
              <button
                type="button"
                data-testid="empty-state-claim-next-btn"
                disabled={claimingNext || Boolean(busyAction)}
                onClick={onClaimNextPriority}
                className={`inline-flex items-center gap-2 rounded-xl px-5 py-2.5 text-[13px] font-semibold shadow-xs transition-opacity hover:opacity-90 disabled:opacity-45 ${
                  darkMode
                    ? 'bg-[#F9FAFB] text-[#111827]'
                    : 'bg-[#18181B] text-white'
                }`}
              >
                <span>⚡</span>
                <span>
                  {claimingNext
                    ? 'Đang nhận cuộc trò chuyện...'
                    : 'Nhận khách đang chờ tiếp theo'}
                </span>
              </button>
            </div>
          ) : null}
        </div>
      </section>
    );
  }

  const identity = resolveFriendlyCustomerIdentity(session, {
    detail,
    verifiedOrderContext,
    messages,
  });

  const isHandoverLockedOneWay = Boolean(session.handoverLockedOneWay);
  const isDekShredded = session.dekStatus === ChatSessionDekStatus.SHREDDED;
  const handoverLockTooltip =
    session.handoverLockReason ||
    'Phiên giao dịch/khiếu nại nhạy cảm khóa 1 chiều — chỉ nhân viên CSKH xử lý';

  const primaryAction = resolvePrimaryHeaderAction(session, permissions);

  const canTakeoverNow =
    permissions.canHandover &&
    !isDekShredded &&
    session.status !== ChatSessionStatus.AGENT_HANDLING &&
    session.status !== ChatSessionStatus.FLAGGED_ABUSE &&
    session.status !== ChatSessionStatus.ARCHIVED;

  const canReleaseNow =
    permissions.canHandover &&
    (session.status === ChatSessionStatus.AGENT_HANDLING || session.aiMuted) &&
    session.status !== ChatSessionStatus.FLAGGED_ABUSE &&
    session.status !== ChatSessionStatus.ARCHIVED;

  const canCloseNow =
    permissions.canHandover &&
    session.status !== ChatSessionStatus.RESOLVED &&
    session.status !== ChatSessionStatus.ARCHIVED;

  const canReplyNow = canReplyPublicNow;

  const showCloseInMoreMenu = canCloseNow && primaryAction.kind !== 'close';
  const hasDispatchMoreActions = canReleaseNow || showCloseInMoreMenu;
  const showFlagAbuseAction =
    permissions.canModerate &&
    session.status !== ChatSessionStatus.FLAGGED_ABUSE;
  const hasSecurityMoreActions =
    showFlagAbuseAction ||
    permissions.canUnmaskPii ||
    (permissions.isSuperAdmin && Boolean(onCheckIntegrityAudit));

  const activePlatformBadge = getOmnichannelPlatformBadgeStyle(
    detail.sourcePlatform ??
      session.sourcePlatform ??
      OmnichannelPlatform.WEB_STOREFRONT,
    darkMode,
  );
  const activeExternalOrderSn = (
    detail.externalOrderSn ??
    session.externalOrderSn ??
    ''
  )
    .replace(/^#+/, '')
    .trim();
  const activeReplyWindowSla = !isClosedChatSessionStatus(session.status)
    ? computeReplyWindowSlaDisplay(
        detail.replyWindowExpiresAt ?? session.replyWindowExpiresAt,
        nowMs,
        activePlatformBadge.platform,
      )
    : {
        visible: false,
        expired: false,
        urgent: false,
        remainingMs: null,
        labelVi: '',
      };
  const activeFrustrationDisplay = getFrustrationBadgeDisplay(
    detail.frustrationLevel ?? session.frustrationLevel,
    detail.frustrationScore ?? session.frustrationScore,
  );

  const closeWhisperPopover = () => {
    setPopoverForcedOpen(false);
    if (activeAtTrigger) {
      setPopoverDismissedAtStart(activeAtTrigger.startIndex);
    }
  };

  const handleToggleWhisperTrigger = () => {
    if (!canWhisperNow) return;
    setForceWhisperMode(true);
    setPopoverDismissedAtStart(null);
    setPopoverForcedOpen((open) => !open);
    window.setTimeout(() => {
      const el = replyInputRef.current;
      if (!el) return;
      el.focus();
      setReplyCursorPos(el.selectionStart ?? replyText.length);
    }, 30);
  };

  const handleExitWhisperMode = () => {
    if (isWhisperOnlySession) return;
    const cleaned = buildPublicReplyDraftFromWhisper(replyText);
    setForceWhisperMode(cleaned.forceWhisperMode);
    setReplyText(cleaned.replyText);
    setPopoverForcedOpen(false);
    setPopoverDismissedAtStart(null);
    window.setTimeout(() => {
      const el = replyInputRef.current;
      if (!el) return;
      el.focus();
      const endPos = cleaned.replyText.length;
      el.setSelectionRange(endPos, endPos);
      setReplyCursorPos(endPos);
    }, 30);
  };

  const handleUseWhisperSuggestedReply = (suggestedReplyText: string) => {
    const draft = buildPublicReplyDraftFromWhisper(suggestedReplyText);
    setForceWhisperMode(draft.forceWhisperMode);
    setPopoverForcedOpen(false);
    setPopoverDismissedAtStart(null);
    setReplyText(draft.replyText);
    window.setTimeout(() => {
      const el = replyInputRef.current;
      if (!el) return;
      el.focus();
      const endPos = draft.replyText.length;
      el.setSelectionRange(endPos, endPos);
      setReplyCursorPos(endPos);
    }, 40);
  };

  const handleSelectPopoverItem = (item: WhisperPopoverFlatItem) => {
    const cursor = replyInputRef.current?.selectionStart ?? replyCursorPos;
    const result = applyWhisperPopoverSelection(
      replyText,
      cursor,
      item.selection,
    );
    setReplyText(result.nextText);
    setReplyCursorPos(result.nextCursorPos);
    if (result.shouldLockWhisperMode) {
      setForceWhisperMode(true);
    }
    setPopoverForcedOpen(false);
    setPopoverDismissedAtStart(null);
    window.setTimeout(() => {
      const el = replyInputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(result.nextCursorPos, result.nextCursorPos);
    }, 20);
  };

  const handleReplyInputChange = (val: string, selectionStart?: number) => {
    const nextCursor =
      typeof selectionStart === 'number' ? selectionStart : val.length;
    setReplyText(val);
    setReplyCursorPos(nextCursor);

    const nextTrigger = canWhisperNow
      ? detectActiveAtTrigger(val, nextCursor)
      : null;
    if (!nextTrigger) {
      setPopoverDismissedAtStart(null);
      if (popoverForcedOpen && val.trim().length > 0) {
        setPopoverForcedOpen(false);
      }
    } else if (
      popoverDismissedAtStart !== null &&
      popoverDismissedAtStart !== nextTrigger.startIndex
    ) {
      setPopoverDismissedAtStart(null);
    }

    const nextIsWhisper =
      canWhisperNow &&
      (isWhisperOnlySession ||
        detectWhisperComposerMode(val, forceWhisperMode));
    if (!canReplyNow || nextIsWhisper) {
      onAgentTyping(false);
      return;
    }
    onAgentTyping(val.trim().length > 0);
    if (typingTimerRef.current !== null) {
      window.clearTimeout(typingTimerRef.current);
    }
    typingTimerRef.current = window.setTimeout(() => {
      onAgentTyping(false);
      typingTimerRef.current = null;
    }, 2500);
  };

  const submitReplyDraft = async () => {
    const trimmed = replyText.trim();
    if (!trimmed || busyAction) return;

    const mustRouteToWhisper =
      isWhisperMode || detectWhisperComposerMode(trimmed, forceWhisperMode);

    if (mustRouteToWhisper) {
      if (!canWhisperNow || !onSendWhisperAi) return;
      onAgentTyping(false);
      closeWhisperPopover();
      const mentionedOrderCodes = extractMentionedOrderCodes(trimmed);
      const ok = await onSendWhisperAi({
        promptText: trimmed,
        ...(mentionedOrderCodes.length > 0 ? { mentionedOrderCodes } : {}),
      });
      if (ok) {
        setReplyText('');
        setReplyCursorPos(0);
        setForceWhisperMode(false);
        const nextLastPage = Math.max(
          1,
          Math.ceil((messages.length + 2) / messagesPag.pageSize),
        );
        if (nextLastPage !== messagesPag.page) {
          messagesPag.setPage(nextLastPage);
        }
      }
      return;
    }

    if (!canReplyNow) return;
    onAgentTyping(false);
    const ok = await onSendAgentReply(trimmed);
    if (ok) {
      setReplyText('');
      setReplyCursorPos(0);
    }
  };

  const handleReplyKeyDown = (
    e: ReactKeyboardEvent<HTMLTextAreaElement>,
  ) => {
    if (isPopoverOpen) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (popoverItems.length > 0) {
          setPopoverHighlightIndex((idx) => (idx + 1) % popoverItems.length);
        }
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (popoverItems.length > 0) {
          setPopoverHighlightIndex(
            (idx) => (idx - 1 + popoverItems.length) % popoverItems.length,
          );
        }
        return;
      }
      if (e.key === 'Tab') {
        if (popoverItems.length > 0) {
          e.preventDefault();
          const safeIndex = Math.max(
            0,
            Math.min(popoverHighlightIndex, popoverItems.length - 1),
          );
          const chosen = popoverItems[safeIndex];
          if (chosen) {
            handleSelectPopoverItem(chosen);
          }
        }
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        closeWhisperPopover();
        return;
      }
    }

    if (e.key === 'Enter') {
      const enterAction = resolveComposerEnterAction({
        key: e.key,
        shiftKey: e.shiftKey,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
        isComposing: e.nativeEvent.isComposing,
        keyCode: e.keyCode,
        isPopoverOpen,
        popoverItemCount: popoverItems.length,
        hasNonEmptyDraft: replyText.trim().length > 0,
        isBusy: Boolean(busyAction),
      });

      if (enterAction === 'select_popover_item') {
        e.preventDefault();
        const safeIndex = Math.max(
          0,
          Math.min(popoverHighlightIndex, popoverItems.length - 1),
        );
        const chosen = popoverItems[safeIndex];
        if (chosen) {
          handleSelectPopoverItem(chosen);
        }
        return;
      }

      if (enterAction === 'submit') {
        e.preventDefault();
        void submitReplyDraft();
        return;
      }

      if (
        enterAction === 'noop' &&
        !e.shiftKey &&
        !e.nativeEvent.isComposing &&
        e.keyCode !== 229 &&
        !isPopoverOpen &&
        !replyText.trim()
      ) {
        e.preventDefault();
      }
    }
  };

  const handleReplySubmit = async (e: FormEvent) => {
    e.preventDefault();
    await submitReplyDraft();
  };

  const handleInsertPolicyDraft = () => {
    if (!effectiveDraftReply) return;
    handleUseWhisperSuggestedReply(effectiveDraftReply);
  };

  const effectiveOrderCode =
    [
      sizeExchangeContext?.orderCode,
      verifiedOrderContext?.orderCode,
      ...(serverEvictedOrder
        ? []
        : [
            session.handoverSummary?.orderCode,
            session.attributedOrderCode,
            reconciliationView?.matchedOrderCode,
            sessionAttachments.find((att) => att.orderCode?.trim())?.orderCode,
          ]),
      session.compensationResult?.orderCode,
    ]
      .map((code) => (code ?? '').replace(/^#+/, '').trim())
      .find((code) => code.length > 0) ?? null;

  const damageProofAttachments = sessionAttachments.filter((att) => {
    if (att.imageCategory) {
      return att.imageCategory === ChatImageProofCategory.GARMENT_PHOTO;
    }
    return (
      att.attachmentType === ChatAttachmentType.DAMAGE_PROOF &&
      att.forensicsVerdict !== ReceiptForensicsVerdict.SENSITIVE_ID_REDACTED &&
      att.forensicsVerdict !== ReceiptForensicsVerdict.NON_RECEIPT_IMAGE
    );
  });
  const hasDamageProof = damageProofAttachments.length > 0;
  const verifiedDamageProofCount = damageProofAttachments.filter(
    (att) =>
      att.forensicsVerdict === ReceiptForensicsVerdict.CLEAN ||
      att.forensicsVerdict === ReceiptForensicsVerdict.UNVERIFIED_OFFLINE,
  ).length;
  const damageProofPillLabel =
    verifiedDamageProofCount > 0 &&
    verifiedDamageProofCount === damageProofAttachments.length
      ? `📷 ${verifiedDamageProofCount} ảnh lỗi đã kiểm định`
      : verifiedDamageProofCount > 0
        ? `📷 ${verifiedDamageProofCount}/${damageProofAttachments.length} ảnh lỗi đã kiểm định`
        : `📷 ${damageProofAttachments.length} ảnh lỗi (cần soát lại)`;
  const shouldFocusRmaOnJump =
    session.complaintCategory === ChatComplaintCategory.DAMAGE_RMA ||
    session.complaintCategory === ChatComplaintCategory.SIZE_EXCHANGE ||
    Boolean(sizeExchangeContext?.rmaCode) ||
    hasDamageProof;

  const effectiveOrderTotalVnd =
    session.orderTotalVnd ?? session.handoverSummary?.orderTotalVnd ?? null;

  const incidentLabel = session.complaintCategory
    ? CHAT_COMPLAINT_CATEGORY_LABELS_VI[session.complaintCategory]
    : session.handoverSummary?.issueCategory ||
      stripChatMarkdownPreview(session.title) ||
      'Hỗ trợ khách hàng trực tiếp';

  const canTriggerOneTapCompensation = Boolean(
    onExecuteCompensation &&
      permissions.canExecuteCompensation &&
      !session.compensationResult &&
      (session.status === ChatSessionStatus.ESCALATED_TO_HUMAN ||
        session.status === ChatSessionStatus.AGENT_HANDLING),
  );

  const activeSlaInfo = computeSlaBadgeInfo(session, nowMs);
  const activeSlaWarningVisible = isSessionSlaWarningVisible(
    session,
    liveSlaWarningSessionIds,
  );

  const openCompensationModal = () => {
    const rec = session.handoverSummary?.recommendedResolution;
    const defaultAction: ChatCompensationActionType =
      rec?.actionType ===
        ChatCompensationActionType.RESTORE_ORDER_AND_VOUCHER ||
      rec?.actionType ===
        ChatCompensationActionType.REFUND_LATE_PAYMENT_AND_VOUCHER ||
      rec?.actionType === ChatCompensationActionType.VOUCHER_ONLY
        ? rec.actionType
        : session.handoverSummary?.erpVerificationStatus ===
            ChatErpVerificationStatus.PAID_BUT_CANCELLED
          ? ChatCompensationActionType.RESTORE_ORDER_AND_VOUCHER
          : ChatCompensationActionType.VOUCHER_ONLY;

    const defaultVoucherAmt =
      typeof rec?.voucherAmountVnd === 'number' ? rec.voucherAmountVnd : 50_000;
    const defaultMinOrder =
      typeof rec?.minOrderVnd === 'number'
        ? rec.minOrderVnd
        : defaultVoucherAmt > 0
          ? 300_000
          : 0;

    setCompActionType(defaultAction);
    setCompOrderCode(rec?.orderCode ?? effectiveOrderCode ?? '');
    setCompVoucherAmountVnd(defaultVoucherAmt);
    setCompMinOrderVnd(defaultMinOrder);
    setCompNote('');
    setCompIdempotencyKey(`comp-${session.id}-${Date.now()}`);
    setCompModalOpen(true);
  };

  const compRequiresStepUpMfa =
    compVoucherAmountVnd > 100_000 ||
    (compActionType ===
      ChatCompensationActionType.REFUND_LATE_PAYMENT_AND_VOUCHER &&
      (effectiveOrderTotalVnd ?? 0) > 2_000_000);

  const compBlockedByStepUpMfa =
    compRequiresStepUpMfa && !(permissions.isSuperAdmin && mfaVerified);

  const compRequiresOrderCode =
    compActionType !== ChatCompensationActionType.VOUCHER_ONLY;

  const handleCompensationSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (
      !onExecuteCompensation ||
      busyAction === 'compensation' ||
      compBlockedByStepUpMfa
    ) {
      return;
    }
    const trimmedCode = compOrderCode.trim();
    if (compRequiresOrderCode && trimmedCode.length < 3) {
      return;
    }
    const key = compIdempotencyKey || `comp-${session.id}-${Date.now()}`;
    if (!compIdempotencyKey) {
      setCompIdempotencyKey(key);
    }

    const ok = await onExecuteCompensation(
      {
        actionType: compActionType,
        orderCode: trimmedCode.length >= 3 ? trimmedCode : undefined,
        voucherAmountVnd: Math.max(0, Math.round(compVoucherAmountVnd)),
        minOrderVnd:
          compVoucherAmountVnd > 0 ? Math.max(0, Math.round(compMinOrderVnd)) : 0,
        note: compNote.trim() || undefined,
      },
      key,
    );
    if (ok) {
      setCompModalOpen(false);
    }
  };

  const quickSuggestionPills: Array<{
    id: string;
    label: string;
    text: string;
    isPrimaryDraft?: boolean;
  }> = [];

  if (effectiveDraftReply) {
    const cleanDraft = stripChatMarkdownPreview(effectiveDraftReply);
    quickSuggestionPills.push({
      id: 'policy-draft',
      label:
        cleanDraft.length > 56
          ? `✨ ${cleanDraft.slice(0, 56)}…`
          : `✨ ${cleanDraft}`,
      text: effectiveDraftReply,
      isPrimaryDraft: true,
    });
  }
  if (sizeExchangeContext?.targetSize) {
    const sz = sizeExchangeContext.targetSize;
    const ordRef = effectiveOrderCode ? ` đơn #${effectiveOrderCode}` : '';
    quickSuggestionPills.push({
      id: 'size-exchange-quick',
      label: `✨ Đổi tận nhà sang Size ${sz}`,
      text: `Dạ TryVibe hỗ trợ đổi tận nhà miễn phí sang Size ${sz}${ordRef} trong 14 ngày ạ. Anh/chị xác nhận địa chỉ nhận hàng giúp em lên đơn ngay nhé!`,
    });
  }
  if (
    !effectiveDraftReply &&
    activePolicySuggestions?.suggestedPolicies &&
    activePolicySuggestions.suggestedPolicies.length > 0
  ) {
    for (const pol of activePolicySuggestions.suggestedPolicies.slice(0, 2)) {
      const excerpt = stripChatMarkdownPreview(pol.excerpt);
      if (!excerpt) continue;
      const titleClean = stripChatMarkdownPreview(pol.title) || 'Gợi ý quy chế';
      quickSuggestionPills.push({
        id: `policy-chip-${pol.docId}`,
        label:
          titleClean.length > 44
            ? `✨ ${titleClean.slice(0, 44)}…`
            : `✨ ${titleClean}`,
        text: excerpt,
      });
    }
  }

  const friendlyHeaderSubtitle = (() => {
    if (session.status === ChatSessionStatus.AGENT_HANDLING) {
      return {
        text: '● Đang hỗ trợ trực tiếp',
        cls: 'text-[#10B981] font-medium',
      };
    }
    if (isClosedChatSessionStatus(session.status)) {
      return {
        text: '✓ Đã hoàn tất',
        cls: mutedText,
      };
    }
    if (session.status === ChatSessionStatus.ESCALATED_TO_HUMAN) {
      return {
        text: '● Chờ tiếp nhận',
        cls: 'text-amber-600 dark:text-amber-400 font-medium',
      };
    }
    return {
      text: '● Trợ lý AI tự động',
      cls: 'text-blue-600 dark:text-blue-400 font-medium',
    };
  })();

  const autoBadge = resolveSessionAutoDispatchBadge(session, {
    includeClosed: true,
  });

  return (
    <section
      data-testid="chatbot-transcript-workspace"
      className={`flex h-full min-h-0 flex-col overflow-hidden rounded-2xl border shadow-xs ${surface}`}
    >
      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        {/* CENTER CONVERSATION PANE */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {/* Single 68px Friendly Conversation Header */}
          <div
            className={`flex min-h-[68px] shrink-0 items-center justify-between gap-4 border-b px-5 py-2.5 ${
              darkMode ? 'border-[#222631]' : 'border-[#EAECF0]'
            }`}
          >
            <div className="flex min-w-0 flex-1 items-center gap-3 overflow-hidden">
              <div
                aria-hidden="true"
                style={{
                  backgroundColor: identity.avatarBg,
                  color: identity.avatarFg,
                }}
                className="flex h-[42px] w-[42px] shrink-0 items-center justify-center rounded-full text-[13.5px] font-bold"
              >
                {identity.initials}
              </div>

              <div className="min-w-0 flex-1 overflow-hidden">
                <h2
                  title={identity.displayName}
                  className="truncate text-[15px] font-bold leading-snug"
                >
                  {identity.displayName}
                </h2>

                {/* Friendly 1-Line Status + Channel Subtitle */}
                <div
                  data-testid="compact-session-context-strip"
                  className="mt-0.5 flex items-center gap-1.5 overflow-hidden text-[12px]"
                >
                  <span
                    data-testid="active-session-status-badge"
                    className={`shrink-0 whitespace-nowrap ${friendlyHeaderSubtitle.cls}`}
                  >
                    {friendlyHeaderSubtitle.text}
                  </span>
                  <span aria-hidden="true" className={`shrink-0 ${mutedText}`}>
                    ·
                  </span>
                  <span
                    data-testid="transcript-source-platform-badge"
                    title={`Kênh nguồn: ${activePlatformBadge.labelVi}`}
                    className={`truncate font-medium ${mutedText}`}
                  >
                    Kênh {identity.channelLabel}
                  </span>

                  {activeReplyWindowSla.visible &&
                  (activeReplyWindowSla.expired ||
                    activeReplyWindowSla.urgent) ? (
                    <span
                      data-testid="transcript-reply-window-sla-badge"
                      className="shrink-0 whitespace-nowrap rounded-full bg-amber-500/15 px-2 py-0.5 text-[10.5px] font-semibold text-amber-700 dark:text-amber-300 tabular-nums"
                    >
                      {activeReplyWindowSla.labelVi}
                    </span>
                  ) : null}

                  {activeFrustrationDisplay.visible ? (
                    <span
                      data-testid="transcript-frustration-badge"
                      className="shrink-0 whitespace-nowrap rounded-full bg-rose-500/15 px-2 py-0.5 text-[10.5px] font-semibold text-rose-600 dark:text-rose-300 tabular-nums"
                    >
                      {activeFrustrationDisplay.labelVi}
                    </span>
                  ) : null}
                </div>
              </div>
            </div>

            {/* Right Header Controls: Primary Button + ◧ Hồ sơ + ⋯ Menu */}
            <div className="flex shrink-0 items-center gap-2">
              {primaryAction.kind === 'takeover' ? (
                <button
                  type="button"
                  data-testid="session-takeover-btn"
                  title={primaryAction.description}
                  disabled={Boolean(busyAction)}
                  onClick={() => void onTakeover()}
                  className={`shrink-0 whitespace-nowrap rounded-[10px] px-3.5 py-2 text-[12.5px] font-semibold shadow-2xs transition-opacity hover:opacity-90 disabled:opacity-45 ${
                    darkMode
                      ? 'bg-[#F9FAFB] text-[#111827]'
                      : 'bg-[#18181B] text-white'
                  }`}
                >
                  {busyAction === 'takeover'
                    ? 'Đang nhận...'
                    : isClosedChatSessionStatus(session.status)
                      ? '↺ Mở lại hỗ trợ'
                      : 'Nhận hỗ trợ'}
                </button>
              ) : primaryAction.kind === 'close' ? (
                <button
                  type="button"
                  data-testid="session-close-btn"
                  title={primaryAction.description}
                  disabled={Boolean(busyAction)}
                  onClick={() => void onCloseSession()}
                  className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-[10px] bg-[#10B981] px-3.5 py-2 text-[12.5px] font-semibold text-white shadow-2xs transition-colors hover:bg-[#059669] disabled:opacity-45"
                >
                  <span>{busyAction === 'close' ? 'Đang lưu...' : '✓ Hoàn tất'}</span>
                </button>
              ) : null}

              <button
                type="button"
                data-testid="toggle-customer-dossier-btn"
                aria-pressed={profileOpen}
                title="Ẩn hoặc hiện cột hồ sơ khách hàng & đơn hàng"
                onClick={() => setProfileOpen((open) => !open)}
                className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[10px] border px-3 py-2 text-[12.5px] font-medium transition-colors ${
                  profileOpen
                    ? darkMode
                      ? 'border-[#2E3440] bg-[#1C2029] text-[#F9FAFB]'
                      : 'border-[#EAECF0] bg-[#F8F9FB] text-[#111827]'
                    : darkMode
                      ? 'border-[#222631] bg-transparent text-[#9CA3AF] hover:bg-[#1C2029]'
                      : 'border-[#EAECF0] bg-white text-[#4B5563] hover:bg-[#F3F4F6]'
                }`}
              >
                <span aria-hidden="true">◧</span>
                <span>Hồ sơ</span>
              </button>

              <div ref={moreActionsRef} className="relative">
                <button
                  type="button"
                  data-testid="session-more-actions-btn"
                  aria-haspopup="menu"
                  aria-expanded={moreActionsOpen}
                  aria-label="Mở menu tác vụ khác"
                  title="Chuyển lại cho AI hoặc tác vụ bảo mật"
                  onClick={() => setMoreActionsOpen((open) => !open)}
                  className={`inline-flex h-[36px] w-[36px] shrink-0 items-center justify-center rounded-[10px] border text-sm font-semibold transition-colors ${
                    moreActionsOpen
                      ? darkMode
                        ? 'border-[#F9FAFB] bg-[#F9FAFB] text-[#111827]'
                        : 'border-[#18181B] bg-[#18181B] text-white'
                      : darkMode
                        ? 'border-[#222631] bg-transparent text-[#D1D5DB] hover:bg-[#1C2029]'
                        : 'border-[#EAECF0] bg-white text-[#4B5563] hover:bg-[#F3F4F6]'
                  }`}
                >
                  <span aria-hidden="true">⋯</span>
                </button>

                {moreActionsOpen ? (
                  <div
                    role="menu"
                    data-testid="session-more-actions-menu"
                    className={`absolute right-0 z-40 mt-1.5 w-72 overflow-hidden rounded-2xl border p-1.5 text-[12.5px] shadow-xl ${
                      darkMode
                        ? 'border-[#222631] bg-[#13161C] text-[#F9FAFB]'
                        : 'border-[#EAECF0] bg-white text-[#111827]'
                    }`}
                  >
                    <div
                      className={`mb-1 flex flex-wrap items-center justify-between gap-1.5 rounded-xl px-2.5 py-1.5 text-[11px] ${subtleCard}`}
                    >
                      <span className="font-mono tabular-nums">
                        {session.sessionCode}
                      </span>
                      {autoBadge ? (
                        <span
                          data-testid="transcript-auto-dispatch-badge"
                          title={autoBadge.title}
                          className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${getAutoDispatchBadgeClasses(autoBadge.mode, darkMode)}`}
                        >
                          {autoBadge.label}
                        </span>
                      ) : null}
                    </div>

                    {hasDispatchMoreActions ? (
                      <div className="p-1">
                        {canReleaseNow ? (
                          <button
                            type="button"
                            role="menuitem"
                            data-testid="session-release-ai-btn"
                            disabled={
                              isHandoverLockedOneWay || Boolean(busyAction)
                            }
                            title={
                              isHandoverLockedOneWay
                                ? handoverLockTooltip
                                : 'Chuyển cuộc trò chuyện về Trợ lý AI tự động'
                            }
                            onClick={() => {
                              setMoreActionsOpen(false);
                              void onReleaseToAi();
                            }}
                            className={`flex w-full flex-col items-start rounded-xl px-2.5 py-2 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                              darkMode
                                ? 'hover:bg-[#1C2029]'
                                : 'hover:bg-[#F3F4F6]'
                            }`}
                          >
                            <span className="font-medium">
                              {busyAction === 'release'
                                ? 'Đang chuyển lại AI...'
                                : 'Chuyển lại cho Trợ lý AI'}
                            </span>
                            {isHandoverLockedOneWay ? (
                              <span className="mt-0.5 text-[10.5px] text-amber-600 dark:text-amber-300">
                                {handoverLockTooltip}
                              </span>
                            ) : null}
                          </button>
                        ) : null}

                        {showCloseInMoreMenu ? (
                          <button
                            type="button"
                            role="menuitem"
                            data-testid="session-close-btn"
                            disabled={Boolean(busyAction)}
                            onClick={() => {
                              setMoreActionsOpen(false);
                              void onCloseSession();
                            }}
                            className="flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-left font-medium text-[#10B981] transition-colors hover:bg-emerald-500/10 disabled:opacity-45"
                          >
                            <span>
                              {busyAction === 'close'
                                ? 'Đang hoàn tất...'
                                : '✓ Hoàn tất hỗ trợ'}
                            </span>
                          </button>
                        ) : null}
                      </div>
                    ) : null}

                    {hasDispatchMoreActions && hasSecurityMoreActions ? (
                      <div
                        className={`my-1 border-t ${
                          darkMode ? 'border-[#222631]' : 'border-[#EAECF0]'
                        }`}
                      />
                    ) : null}

                    {hasSecurityMoreActions ? (
                      <div className="p-1">
                        {permissions.canUnmaskPii ? (
                          <>
                            {isUnmaskPiiStateActive(unmaskState) &&
                            !isDekShredded ? (
                              <button
                                type="button"
                                role="menuitem"
                                data-testid="session-remask-pii-btn"
                                onClick={() => {
                                  setMoreActionsOpen(false);
                                  onClearUnmaskPii();
                                }}
                                className="flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-left font-medium text-amber-700 hover:bg-amber-500/10 dark:text-amber-300"
                              >
                                <span>Ẩn lại SĐT / Địa chỉ gốc</span>
                              </button>
                            ) : (
                              <button
                                type="button"
                                role="menuitem"
                                data-testid="session-unmask-pii-btn"
                                disabled={
                                  !mfaVerified ||
                                  isDekShredded ||
                                  Boolean(busyAction)
                                }
                                onClick={() => {
                                  setMoreActionsOpen(false);
                                  setFlagModalOpen(false);
                                  setCryptoShredModalOpen(false);
                                  setUnmaskModalOpen((v) => !v);
                                }}
                                className={`flex w-full items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                                  darkMode
                                    ? 'hover:bg-[#1C2029]'
                                    : 'hover:bg-[#F3F4F6]'
                                }`}
                              >
                                <span>Mở khoá SĐT/Địa chỉ (2FA)</span>
                                <span
                                  data-testid="unmask-pii-2fa-indicator"
                                  className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-semibold text-white ${
                                    mfaVerified
                                      ? 'bg-emerald-600'
                                      : 'bg-rose-600'
                                  }`}
                                >
                                  {mfaVerified ? '2FA ✓' : 'Cần 2FA'}
                                </span>
                              </button>
                            )}
                          </>
                        ) : null}

                        {permissions.isSuperAdmin && onCheckIntegrityAudit ? (
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setMoreActionsOpen(false);
                              setProfileOpen(true);
                              setDetailsAccordionOpen(true);
                              setInspectorTab('ai-tech');
                              void onCheckIntegrityAudit(true);
                            }}
                            className={`flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-left font-medium transition-colors ${
                              darkMode
                                ? 'hover:bg-[#1C2029]'
                                : 'hover:bg-[#F3F4F6]'
                            }`}
                          >
                            <span>Kiểm định toàn vẹn phiên</span>
                          </button>
                        ) : null}

                        {showFlagAbuseAction ? (
                          <button
                            type="button"
                            role="menuitem"
                            data-testid="session-flag-abuse-btn"
                            disabled={Boolean(busyAction)}
                            onClick={() => {
                              setMoreActionsOpen(false);
                              setUnmaskModalOpen(false);
                              setCryptoShredModalOpen(false);
                              setFlagModalOpen((v) => !v);
                            }}
                            className="flex w-full items-center justify-between rounded-xl px-2.5 py-2 text-left font-medium text-rose-600 hover:bg-rose-500/10 disabled:opacity-45 dark:text-rose-300"
                          >
                            <span>Cảnh báo lạm dụng</span>
                          </button>
                        ) : null}

                        {permissions.canUnmaskPii ? (
                          isDekShredded ? (
                            <div
                              data-testid="session-dek-shredded-badge"
                              className="mt-1 rounded-xl bg-rose-500/10 px-2.5 py-2 text-[11px] font-semibold text-rose-700 dark:text-rose-300"
                            >
                              Đã huỷ mật mã GDPR
                            </div>
                          ) : onCryptoShredSession ? (
                            <button
                              type="button"
                              role="menuitem"
                              data-testid="session-crypto-shred-btn"
                              disabled={!mfaVerified || Boolean(busyAction)}
                              onClick={() => {
                                setMoreActionsOpen(false);
                                setFlagModalOpen(false);
                                setUnmaskModalOpen(false);
                                setCryptoShredModalOpen((v) => !v);
                              }}
                              className="flex w-full flex-col items-start rounded-xl px-2.5 py-2 text-left font-medium text-rose-600 hover:bg-rose-500/10 disabled:cursor-not-allowed disabled:opacity-45 dark:text-rose-300"
                            >
                              <span>Huỷ mật mã dữ liệu (GDPR)</span>
                            </button>
                          ) : null
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>
          </div>

          {/* Conditional Audit / Moderation Notices (Only rendered when active) */}
          {permissions.isReadOnly ||
          (unmaskState &&
            isUnmaskPiiStateActive(unmaskState) &&
            permissions.canUnmaskPii) ||
          flagModalOpen ||
          unmaskModalOpen ||
          cryptoShredModalOpen ? (
            <div
              className={`shrink-0 space-y-2 border-b px-5 py-2.5 ${
                darkMode ? 'border-[#222631]' : 'border-[#EAECF0]'
              }`}
            >
              {permissions.isReadOnly ? (
                <div
                  data-testid="chatbot-readonly-banner"
                  className={`rounded-xl border px-3 py-2 text-[11.5px] ${subtleCard}`}
                >
                  Chế độ <strong>Chỉ xem</strong> — Tài khoản của bạn được phép
                  theo dõi hội thoại nhưng không gửi tin nhắn trực tiếp.
                </div>
              ) : null}

              {unmaskState &&
              isUnmaskPiiStateActive(unmaskState) &&
              permissions.canUnmaskPii ? (
                <div
                  data-testid="pii-unmask-audit-banner"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/45 bg-amber-500/10 px-3.5 py-2 text-[12px] text-amber-800 dark:text-amber-200"
                >
                  <span>
                    🔓 Đang mở khoá tạm thời thông tin gốc (Mã nhật ký:{' '}
                    <strong>{unmaskState.auditLogId}</strong>)
                  </span>
                  <button
                    type="button"
                    onClick={onClearUnmaskPii}
                    className="rounded-full bg-amber-700 px-3 py-0.5 text-[11px] font-semibold text-white"
                  >
                    Ẩn lại ngay
                  </button>
                </div>
              ) : null}

              <ChatbotInlineModerationForms
                sessionId={session.id}
                permissions={permissions}
                mfaVerified={mfaVerified}
                isDekShredded={isDekShredded}
                busyAction={busyAction}
                inputCls={inputCls}
                mutedText={mutedText}
                flagModalOpen={flagModalOpen}
                setFlagModalOpen={setFlagModalOpen}
                unmaskModalOpen={unmaskModalOpen}
                setUnmaskModalOpen={setUnmaskModalOpen}
                cryptoShredModalOpen={cryptoShredModalOpen}
                setCryptoShredModalOpen={setCryptoShredModalOpen}
                onFlagAbuse={onFlagAbuse}
                onUnmaskPii={onUnmaskPii}
                onCryptoShredSession={onCryptoShredSession}
              />
            </div>
          ) : null}

          {/* Warm Spacious Message Stream */}
          <div
            ref={transcriptScrollContainerRef}
            className={`adm-sidebar-scroll min-h-[460px] max-h-[660px] lg:min-h-0 lg:max-h-none flex-1 space-y-4 overflow-y-auto overscroll-contain px-6 py-5 pb-6 ${
              darkMode ? 'bg-[#0F1117]' : 'bg-[#F8F9FB]'
            }`}
          >
            {messages.length === 0 ? (
              <div
                className={`mx-auto max-w-md rounded-2xl border p-6 text-center text-[13px] ${subtleCard}`}
              >
                Cuộc trò chuyện này chưa có tin nhắn nào.
              </div>
            ) : (
              messagesPag.paginatedItems.map((msg) => {
                const isSelected = msg.id === selectedMessage?.id;
                const isInternalWhisper =
                  msg.visibility === ChatMessageVisibility.INTERNAL_WHISPER ||
                  Boolean(msg.whisperMetadata);
                if (isInternalWhisper) {
                  const whisperAutoBadge = resolveSessionAutoDispatchBadge(
                    session,
                    { includeClosed: true },
                  );
                  return (
                    <div key={msg.id}>
                      {whisperAutoBadge?.mode === 'SLA_REASSIGNED' ? (
                        <div className="mb-1 flex flex-wrap items-center gap-2">
                          <span
                            data-testid={`whisper-auto-dispatch-badge-${msg.id}`}
                            title={whisperAutoBadge.title}
                            className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold ${getAutoDispatchBadgeClasses(whisperAutoBadge.mode, darkMode)}`}
                          >
                            {whisperAutoBadge.label}
                          </span>
                        </div>
                      ) : null}
                      <WhisperAssistMessageCard
                        message={msg}
                        isSelected={isSelected}
                        darkMode={darkMode}
                        isSuperAdmin={permissions.isSuperAdmin}
                        canReplyPublicNow={canReplyNow}
                        onSelect={setSelectedMessageId}
                        onUseSuggestedReply={handleUseWhisperSuggestedReply}
                        onNavigateOrderRma={onNavigateOrderRma}
                      />
                    </div>
                  );
                }

                const isUser = msg.senderType === ChatSenderType.USER;
                const isHumanAgent =
                  msg.senderType === ChatSenderType.HUMAN_AGENT;
                const isSystem = msg.senderType === ChatSenderType.SYSTEM;
                const unmaskedContent =
                  (isUnmaskPiiStateActive(unmaskState)
                    ? unmaskState?.byMessageId[msg.id]
                    : undefined) ??
                  msg.contentUnmasked ??
                  null;

                if (isSystem) {
                  return (
                    <div
                      key={msg.id}
                      data-testid={`transcript-system-message-${msg.id}`}
                      className="flex justify-center py-0.5"
                    >
                      <div
                        role="button"
                        tabIndex={0}
                        title={formatDateTimeVi(msg.createdAt)}
                        onClick={() => setSelectedMessageId(msg.id)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            setSelectedMessageId(msg.id);
                          }
                        }}
                        className={`inline-flex max-w-[88%] cursor-pointer items-center justify-center rounded-2xl border px-3.5 py-1.5 text-center text-[11.5px] leading-snug tabular-nums whitespace-pre-line break-words transition-colors ${subtleCard} ${mutedText}`}
                      >
                        <span className="sr-only">
                          SYSTEM · #{msg.seqNo} · {formatDateTimeVi(msg.createdAt)}
                        </span>
                        <span>
                          {stripChatMarkdownPreview(msg.contentRedacted) ||
                            cleanRedactedChatTokensVi(msg.contentRedacted)}
                        </span>
                      </div>
                    </div>
                  );
                }

                const isOutgoing = isHumanAgent;
                const timeShort = formatTimeShortVi(msg.createdAt);
                const senderCaption = isUser
                  ? `${identity.displayName}${timeShort ? ` · ${timeShort}` : ''}`
                  : isHumanAgent
                    ? `${msg.senderName || 'Chuyên viên CSKH'}${timeShort ? ` · ${timeShort}` : ''}`
                    : `✨ Trợ lý AI TryVibe${timeShort ? ` · ${timeShort}` : ''}`;

                const bubbleCls = isHumanAgent
                  ? darkMode
                    ? 'rounded-[18px] rounded-br-[5px] bg-gradient-to-br from-[#2563EB] to-[#1D4ED8] text-white shadow-sm'
                    : 'rounded-[18px] rounded-br-[5px] bg-gradient-to-br from-[#18181B] to-[#27272A] text-white shadow-sm'
                  : isUser
                    ? darkMode
                      ? 'rounded-[18px] rounded-bl-[5px] border border-[#222631] bg-[#1A1E27] text-[#F9FAFB]'
                      : 'rounded-[18px] rounded-bl-[5px] border border-[#EAECF0] bg-white text-[#111827] shadow-2xs'
                    : darkMode
                      ? 'rounded-[18px] rounded-bl-[5px] border border-[#243556] bg-[#172033] text-[#E2E8F0]'
                      : 'rounded-[18px] rounded-bl-[5px] border border-[#DBEAFE] bg-[#F0F5FF] text-[#1E293B]';

                return (
                  <div
                    key={msg.id}
                    data-testid={`transcript-message-${msg.id}`}
                    className={`group flex items-end gap-2.5 ${
                      isOutgoing ? 'justify-end' : 'justify-start'
                    }`}
                  >
                    {/* 28px Left Mini-Avatar for Customer or AI Assistant */}
                    {!isOutgoing ? (
                      isUser ? (
                        <div
                          aria-hidden="true"
                          style={{
                            backgroundColor: identity.avatarBg,
                            color: identity.avatarFg,
                          }}
                          className="mb-5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[11px] font-bold"
                        >
                          {identity.initials}
                        </div>
                      ) : (
                        <div
                          aria-hidden="true"
                          style={{
                            backgroundColor: '#DBEAFE',
                            color: '#1D4ED8',
                          }}
                          className="mb-5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[12px] font-bold"
                        >
                          ✨
                        </div>
                      )
                    ) : null}

                    <div
                      className={`flex max-w-[78%] min-w-0 flex-col ${
                        isOutgoing ? 'items-end' : 'items-start'
                      }`}
                    >
                      <div
                        role="button"
                        tabIndex={0}
                        onClick={() => setSelectedMessageId(msg.id)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            setSelectedMessageId(msg.id);
                          }
                        }}
                        className={`min-w-0 cursor-pointer px-4 py-3 text-[13.5px] transition-shadow ${bubbleCls} ${
                          isSelected ? 'ring-2 ring-blue-500/40' : ''
                        }`}
                      >
                        {/* Subtle 1-Line Collapsible Security Pill (Zero Scary Pink Wall) */}
                        {msg.securityFlags &&
                        (msg.securityFlags.promptInjectionDetected ||
                          msg.securityFlags.blocked ||
                          Boolean(msg.securityFlags.blockedLayer) ||
                          msg.securityFlags.matchedRules.length > 0) ? (
                          <details
                            data-testid={`message-security-flag-${msg.id}`}
                            onClick={(e) => e.stopPropagation()}
                            className={`mb-2 rounded-xl border px-2.5 py-1.5 text-[11.5px] ${
                              darkMode
                                ? 'border-amber-400/35 bg-amber-950/50 text-amber-200'
                                : 'border-amber-500/35 bg-amber-50 text-amber-900'
                            }`}
                          >
                            <summary className="cursor-pointer list-none font-medium select-none">
                              🛡️ {formatSecurityGuardrailLabelVi(msg.securityFlags.blockedLayer)} ·{' '}
                              <span className="underline">Xem chi tiết</span>
                            </summary>
                            <p className="mt-1 text-[11px] opacity-85">
                              Hệ thống bảo vệ tự động đã chặn yêu cầu không phù hợp
                              {msg.securityFlags.matchedRules.length > 0
                                ? ` (${Array.from(
                                    new Set(
                                      msg.securityFlags.matchedRules.map(
                                        formatSecurityGuardrailLabelVi,
                                      ),
                                    ),
                                  ).join(', ')})`
                                : ''}
                              .
                            </p>
                          </details>
                        ) : null}

                        {/* Clean Formatted Message Body (Zero raw ** asterisks) */}
                        {renderCleanChatMarkdown(msg.contentRedacted, {
                          isOutgoingAgent: isOutgoing,
                          darkMode,
                        })}

                        {/* Attachments */}
                        {msg.attachments && msg.attachments.length > 0 ? (
                          <div
                            data-testid={`message-attachments-${msg.id}`}
                            className="mt-2.5 space-y-2"
                          >
                            {msg.attachments.map((att) => {
                              const extAtt = att as AdminProjectedAttachment;
                              const effectiveAttUrl =
                                extAtt.redactedUrl ?? att.imageUrl;
                              const hasAttachmentImage =
                                typeof effectiveAttUrl === 'string' &&
                                effectiveAttUrl.trim().length > 0;
                              const verdictBadge =
                                getAdminAttachmentVerdictBadge(att);
                              const isSensitiveIdAtt =
                                att.imageCategory ===
                                  ChatImageProofCategory.SENSITIVE_ID_CARD ||
                                att.forensicsVerdict ===
                                  ReceiptForensicsVerdict.SENSITIVE_ID_REDACTED;
                              const isAttPiiRedacted = Boolean(
                                att.piiRedacted === true ||
                                  att.redactedBoxCount > 0 ||
                                  isSensitiveIdAtt,
                              );
                              const rbacProofBadge = resolveAdminProofRbacBadge(
                                extAtt,
                                permissions.isSuperAdmin,
                              );
                              const redactedRegionsVi = Array.from(
                                new Set(
                                  (
                                    extAtt.redactedFields ??
                                    att.redactedRegions ??
                                    []
                                  ).map(formatRedactedRegionLabelVi),
                                ),
                              );
                              const extractedAmount =
                                att.receiptExtraction?.extractedAmountVnd ??
                                extAtt.ocrAmountVnd ??
                                att.ocrExtracted.detectedAmountVnd;
                              const attDeltaRaw =
                                extAtt.reconciliationDiffVnd ??
                                att.erpReceiptCrossCheck?.amountDeltaVnd ??
                                att.amountDiscrepancyVnd;
                              const attDeltaDisplay =
                                attDeltaRaw != null
                                  ? formatReceiptAmountDeltaVi(
                                      attDeltaRaw,
                                      att.erpReceiptCrossCheck?.matchStatus,
                                    )
                                  : null;
                              const isPaymentProofAtt =
                                att.imageCategory ===
                                  ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF ||
                                (!att.imageCategory &&
                                  att.attachmentType ===
                                    ChatAttachmentType.BANK_RECEIPT);
                              const attMaskedAccount = isPaymentProofAtt
                                ? formatMaskedAccountLast4(
                                    att.receiptExtraction
                                      ?.receiverAccountLast4 ??
                                      att.ocrExtracted.maskedAccountHints?.[0],
                                  )
                                : null;
                              const effAttOrderCode =
                                att.orderCode || extAtt.matchedOrderCode || null;
                              const attachmentTypeLabel =
                                verdictBadge.label ||
                                CHAT_ATTACHMENT_TYPE_LABELS_VI[att.attachmentType];

                              return (
                                <div
                                  key={att.id}
                                  className={`flex max-w-full flex-wrap items-start gap-2.5 rounded-xl border p-2 text-[11.5px] ${subtleCard}`}
                                >
                                  <AdminPrivateAttachmentImage
                                    sessionId={session.id}
                                    attachmentId={att.id}
                                    imageUrl={att.imageUrl}
                                    redactedUrl={extAtt.redactedUrl}
                                    originalImageUrl={extAtt.originalImageUrl}
                                    originalPrivateObjectKey={
                                      extAtt.originalPrivateObjectKey
                                    }
                                    originalPrivateBucket={
                                      extAtt.originalPrivateBucket
                                    }
                                    hasOriginalProof={extAtt.hasOriginalProof}
                                    viewLevel={extAtt.viewLevel}
                                    isSuperAdmin={permissions.isSuperAdmin}
                                    isSensitiveIdCard={isSensitiveIdAtt}
                                    shredded={!hasAttachmentImage}
                                    alt={`${attachmentTypeLabel}${effAttOrderCode ? ` · ${effAttOrderCode}` : ''}`}
                                    caption={
                                      hasAttachmentImage &&
                                      extractedAmount != null
                                        ? `Số tiền bill: ${formatVnd(extractedAmount)}`
                                        : undefined
                                    }
                                    redactedBoxCount={att.redactedBoxCount}
                                    piiRedacted={isAttPiiRedacted}
                                    detectedRotationDeg={att.detectedRotationDeg}
                                    thumbnailClassName="h-16 w-16"
                                    darkMode={darkMode}
                                  />
                                  <div className="min-w-0 flex-1 basis-[150px] space-y-1">
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <span
                                        data-testid={`attachment-verdict-badge-${att.id}`}
                                        title={verdictBadge.title}
                                        className={`max-w-full truncate whitespace-nowrap rounded-full border px-2 py-0.5 text-[10px] font-semibold ${getAdminAttachmentVerdictBadgeClasses(verdictBadge.tone, darkMode)}`}
                                      >
                                        {verdictBadge.label}
                                      </span>
                                      <span
                                        data-testid={`attachment-pii-redacted-badge-${att.id}`}
                                        className="whitespace-nowrap rounded-full bg-black/5 px-2 py-0.5 text-[10px] font-medium dark:bg-white/10"
                                      >
                                        {rbacProofBadge.label}
                                      </span>
                                    </div>
                                    {!rbacProofBadge.isUnredacted &&
                                    redactedRegionsVi.length > 0 ? (
                                      <p className={`text-[10.5px] ${mutedText}`}>
                                        Đã che: {redactedRegionsVi.join(', ')}
                                      </p>
                                    ) : null}
                                    {effAttOrderCode ||
                                    extractedAmount != null ||
                                    attMaskedAccount ||
                                    attDeltaDisplay ? (
                                      <div
                                        className={`flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] tabular-nums ${mutedText}`}
                                      >
                                        {effAttOrderCode ? (
                                          <span>#{effAttOrderCode}</span>
                                        ) : null}
                                        {extractedAmount != null ? (
                                          <span>
                                            {formatVnd(extractedAmount)}
                                          </span>
                                        ) : null}
                                        {attMaskedAccount ? (
                                          <span>TK {attMaskedAccount}</span>
                                        ) : null}
                                        {attDeltaDisplay ? (
                                          <span
                                            className={
                                              attDeltaDisplay.tone === 'match'
                                                ? 'font-semibold text-emerald-600 dark:text-emerald-400'
                                                : 'font-semibold text-rose-600 dark:text-rose-400'
                                            }
                                          >
                                            {attDeltaDisplay.text}
                                          </span>
                                        ) : null}
                                      </div>
                                    ) : null}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        ) : null}

                        {msg.piiMaskedTypes.length > 0 ? (
                          <p className="mt-1.5 text-[11px] opacity-75">
                            🔒 Đã ẩn tự động:{' '}
                            {msg.piiMaskedTypes
                              .map((pii) => CHAT_PII_LABELS_VI[pii] ?? pii)
                              .join(', ')}
                          </p>
                        ) : null}

                        {unmaskedContent && permissions.canUnmaskPii ? (
                          <div
                            data-testid={`message-unmasked-content-${msg.id}`}
                            className="mt-2 rounded-xl border border-amber-500/45 bg-amber-500/10 p-2.5 text-[12px]"
                          >
                            <p className="text-[10.5px] font-semibold text-amber-700 dark:text-amber-300">
                              🔓 Nội dung gốc (2FA)
                            </p>
                            <p className="mt-0.5 whitespace-pre-line">
                              {unmaskedContent}
                            </p>
                          </div>
                        ) : null}

                        {/* Fashion Product Cards attached to AI turn */}
                        {msg.productCards.length > 0 ? (
                          <div className="mt-2.5 grid gap-2 sm:grid-cols-2">
                            {msg.productCards.slice(0, 4).map((prod, idx) => {
                              const rec = prod as Record<string, unknown>;
                              const name = String(
                                rec.name ??
                                  rec.title ??
                                  'Sản phẩm TryVibe Fashion Store',
                              );
                              const price = Number(
                                rec.priceVnd ?? rec.price ?? 0,
                              );
                              const rawCardImg =
                                rec.imageUrl ??
                                rec.image_url ??
                                rec.thumbnailUrl ??
                                rec.lookbookUrl ??
                                rec.rackFrontUrl;
                              const cardImgUrl = normalizeAdminMediaUrl(
                                typeof rawCardImg === 'string'
                                  ? rawCardImg
                                  : null,
                              );
                              return (
                                <div
                                  key={`${msg.id}-p-${idx}`}
                                  className={`flex items-center gap-2.5 rounded-xl border px-2.5 py-2 text-[12px] ${subtleCard}`}
                                >
                                  {cardImgUrl ? (
                                    <img
                                      src={cardImgUrl}
                                      alt={name}
                                      loading="lazy"
                                      className="h-11 w-9 shrink-0 rounded-md object-cover"
                                    />
                                  ) : null}
                                  <div className="min-w-0 flex-1">
                                    <p
                                      title={name}
                                      className="line-clamp-1 font-semibold"
                                    >
                                      {name}
                                    </p>
                                    <p
                                      className={`mt-0.5 text-[11px] font-semibold tabular-nums ${mutedText}`}
                                    >
                                      {price > 0 ? formatVnd(price) : 'Liên hệ'}
                                    </p>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        ) : null}

                        {/* HITL Action Cards */}
                        {msg.actionCards.length > 0 ? (
                          <div className="mt-2.5 space-y-1.5">
                            {msg.actionCards.map((card, idx) => (
                              <div
                                key={`${msg.id}-c-${idx}`}
                                className={`rounded-xl border px-3 py-2 text-[12px] ${subtleCard}`}
                              >
                                <p className="font-semibold">
                                  {String(card.title ?? 'Đề xuất chờ phê duyệt')}
                                </p>
                                {typeof card.summary === 'string' ? (
                                  <p className={`mt-0.5 text-[11px] ${mutedText}`}>
                                    {card.summary}
                                  </p>
                                ) : null}
                              </div>
                            ))}
                          </div>
                        ) : null}
                      </div>

                      {/* Subtle Caption + Compact Hover QA / Promote-to-RAG Trigger */}
                      <div className="mt-1 flex items-center gap-2 px-1 text-[11px]">
                        <span className={mutedText}>{senderCaption}</span>
                        {msg.feedbackRating === ChatFeedbackRating.UP ? (
                          <span title="Khách hàng hài lòng">👍</span>
                        ) : msg.feedbackRating === ChatFeedbackRating.DOWN ? (
                          <span title="Khách hàng chưa hài lòng">👎</span>
                        ) : null}
                        {!isUser && !isHumanAgent && permissions.canAnnotate ? (
                          <button
                            type="button"
                            title="Đánh giá câu trả lời AI hoặc bổ sung vào kho FAQ"
                            onClick={() => {
                              setSelectedMessageId(msg.id);
                              setProfileOpen(true);
                              setDetailsAccordionOpen(true);
                              setInspectorTab('ai-tech');
                            }}
                            className={`opacity-0 transition-opacity group-hover:opacity-100 hover:underline ${mutedText}`}
                          >
                            · Bổ sung FAQ
                          </button>
                        ) : null}
                      </div>
                    </div>
                  </div>
                );
              })
            )}

            {typingIndicator?.isTyping ? (
              <div
                data-testid="chatbot-live-typing-indicator"
                className={`flex items-center gap-2 px-2 text-[12px] italic ${mutedText}`}
              >
                <span className="inline-flex h-2 w-2 animate-pulse rounded-full bg-[#10B981]" />
                <span>{typingIndicator.senderName} đang nhập tin nhắn...</span>
              </div>
            ) : null}
          </div>

          {messagesPag.totalItems > messagesPag.pageSize ? (
            <PaginationBar
              page={messagesPag.page}
              pageSize={messagesPag.pageSize}
              totalItems={messagesPag.totalItems}
              onPageChange={messagesPag.setPage}
              onPageSizeChange={messagesPag.setPageSize}
              pageSizeOptions={messagesPag.pageSizeOptions}
              itemLabel="tin nhắn"
              compact
              className="shrink-0"
            />
          ) : null}

          {/* Pinned Modern Bottom Composer with Floating 1-Tap AI Quick-Reply Pills */}
          {permissions.canHandover ? (
            <form
              onSubmit={handleReplySubmit}
              data-testid="human-agent-reply-form"
              className={`shrink-0 border-t px-5 pt-2.5 pb-4 transition-colors ${
                isWhisperMode
                  ? darkMode
                    ? 'border-amber-400/45 bg-amber-950/20'
                    : 'border-amber-400/60 bg-amber-50/50'
                  : darkMode
                    ? 'border-[#222631] bg-[#13161C]'
                    : 'border-[#EAECF0] bg-white'
              }`}
            >
              {isClosedChatSessionStatus(session.status) &&
              session.status !== ChatSessionStatus.FLAGGED_ABUSE &&
              session.status !== ChatSessionStatus.ARCHIVED &&
              !forceWhisperMode ? (
                <div
                  data-testid="closed-session-reopen-bar"
                  className={`flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border px-4 py-2.5 text-[12.5px] ${subtleCard}`}
                >
                  <span className="inline-flex items-center gap-1.5 font-semibold text-emerald-700 dark:text-emerald-300">
                    <span>✓ Phiên hội thoại đã hoàn tất</span>
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    {canWhisperNow ? (
                      <button
                        type="button"
                        data-testid="closed-session-open-whisper-btn"
                        onClick={() => setForceWhisperMode(true)}
                        className={`inline-flex items-center gap-1 whitespace-nowrap rounded-xl border px-3 py-1.5 text-[12px] font-medium transition-colors ${
                          darkMode
                            ? 'border-[#2E3440] bg-[#13161C] text-[#D1D5DB] hover:bg-[#252A36]'
                            : 'border-[#EAECF0] bg-white text-[#4B5563] hover:bg-[#F3F4F6]'
                        }`}
                      >
                        <span>⚡ Ghi chú AI nội bộ</span>
                      </button>
                    ) : null}
                    {canTakeoverNow ? (
                      <button
                        type="button"
                        data-testid="reopen-closed-session-btn"
                        disabled={Boolean(busyAction)}
                        onClick={() => void onTakeover()}
                        className={`inline-flex items-center gap-1 whitespace-nowrap rounded-xl px-3.5 py-1.5 text-[12px] font-semibold transition-opacity hover:opacity-90 disabled:opacity-45 ${
                          darkMode
                            ? 'bg-[#F9FAFB] text-[#111827]'
                            : 'bg-[#18181B] text-white'
                        }`}
                      >
                        <span>
                          {busyAction === 'takeover'
                            ? 'Đang mở lại...'
                            : '↺ Mở lại hỗ trợ'}
                        </span>
                      </button>
                    ) : null}
                  </div>
                </div>
              ) : canReplyNow || canWhisperNow ? (
                <div ref={composerContainerRef} className="relative space-y-2">
                  <WhisperMentionPopover
                    open={isPopoverOpen}
                    query={popoverQuery}
                    items={popoverItems}
                    highlightedIndex={popoverHighlightIndex}
                    loadingOrders={mentionableOrdersLoading}
                    darkMode={darkMode}
                    onHighlightChange={setPopoverHighlightIndex}
                    onSelect={handleSelectPopoverItem}
                    onClose={closeWhisperPopover}
                  />

                  {isWhisperMode ? (
                    <div
                      data-testid="whisper-composer-banner"
                      className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed px-3 py-1.5 text-[11.5px] ${
                        darkMode
                          ? 'border-amber-400/50 bg-amber-950/60 text-amber-200'
                          : 'border-amber-500/60 bg-amber-100/80 text-amber-950'
                      }`}
                    >
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span className="font-semibold">
                          🔒 Đang hỏi nội bộ TryVibe AI — Khách không thấy
                        </span>
                        {isWhisperOnlySession && canTakeoverNow ? (
                          <span className={`text-[11px] ${mutedText}`}>
                            ·{' '}
                            {isClosedChatSessionStatus(session.status)
                              ? 'Bấm Mở lại hỗ trợ để nhắn trực tiếp cho khách'
                              : 'Bấm Nhận hỗ trợ để nhắn trực tiếp cho khách'}
                          </span>
                        ) : null}
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        {isClosedChatSessionStatus(session.status) &&
                        forceWhisperMode ? (
                          <button
                            type="button"
                            onClick={() => {
                              setForceWhisperMode(false);
                              setReplyText('');
                            }}
                            className="whitespace-nowrap rounded-full border border-amber-600/40 bg-white px-2.5 py-0.5 text-[11px] font-semibold text-amber-950 hover:bg-amber-900 hover:text-white dark:bg-[#1C2029] dark:text-amber-200"
                          >
                            × Đóng ghi chú
                          </button>
                        ) : null}
                        {canReplyNow ? (
                          <button
                            type="button"
                            data-testid="exit-whisper-mode-btn"
                            onClick={handleExitWhisperMode}
                            className="whitespace-nowrap rounded-full border border-amber-600/40 bg-white px-2.5 py-0.5 text-[11px] font-semibold text-amber-950 hover:bg-amber-900 hover:text-white dark:bg-[#1C2029] dark:text-amber-200"
                          >
                            × Nhắn cho khách
                          </button>
                        ) : canTakeoverNow ? (
                          <button
                            type="button"
                            data-testid="whisper-bar-takeover-btn"
                            disabled={Boolean(busyAction)}
                            onClick={() => void onTakeover()}
                            className="whitespace-nowrap rounded-full bg-[#18181B] px-3 py-0.5 text-[11px] font-semibold text-white disabled:opacity-45 dark:bg-[#F9FAFB] dark:text-[#111827]"
                          >
                            {isClosedChatSessionStatus(session.status)
                              ? '↺ Mở lại hỗ trợ'
                              : 'Nhận hỗ trợ'}
                          </button>
                        ) : null}
                      </div>
                    </div>
                  ) : (
                    <>
                      {/* 1-Tap Floating AI Quick-Reply Suggestion Pills */}
                      {quickSuggestionPills.length > 0 ? (
                        <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                          {quickSuggestionPills.map((pill) => (
                            <button
                              key={pill.id}
                              type="button"
                              data-testid={
                                pill.isPrimaryDraft
                                  ? 'composer-insert-draft-btn'
                                  : undefined
                              }
                              onClick={() =>
                                handleUseWhisperSuggestedReply(pill.text)
                              }
                              className={`shrink-0 whitespace-nowrap rounded-full border px-3.5 py-1.5 text-[12px] font-medium transition-colors ${
                                darkMode
                                  ? 'border-[#222631] bg-[#1C2029] text-[#D1D5DB] hover:border-blue-400 hover:text-white'
                                  : 'border-[#EAECF0] bg-white text-[#4B5563] hover:border-blue-500 hover:bg-[#EFF6FF] hover:text-[#1D4ED8]'
                              }`}
                            >
                              {pill.label}
                            </button>
                          ))}
                        </div>
                      ) : null}

                      {activeReplyWindowSla.visible &&
                      activeReplyWindowSla.expired ? (
                        <div
                          role="alert"
                          data-testid="composer-expired-24h-window-warning"
                          className={`rounded-xl border px-3 py-1.5 text-[11.5px] font-medium ${
                            darkMode
                              ? 'border-rose-400/50 bg-rose-950/65 text-rose-200'
                              : 'border-rose-500/45 bg-rose-50 text-rose-900'
                          }`}
                        >
                          ⚠ Đã quá thời hạn phản hồi 24h trên{' '}
                          <strong>{identity.channelLabel}</strong> — vui lòng gửi
                          thông báo đơn hàng ZNS hoặc bấm ⚡ để lưu ghi chú nội bộ.
                        </div>
                      ) : activePlatformBadge.forbidExternalUrls ? (
                        <div
                          data-testid="composer-marketplace-antiban-notice"
                          className={`rounded-xl border px-3 py-1.5 text-[11.5px] ${subtleCard}`}
                        >
                          🛡️ <strong>Bảo vệ gian hàng {identity.channelLabel}:</strong>{' '}
                          Hệ thống tự động ẩn link ngoài sàn &amp; SĐT trước khi gửi.
                        </div>
                      ) : null}
                    </>
                  )}

                  {/* Rounded-2xl Modern Composer Bar */}
                  <div
                    className={`flex items-center gap-2 rounded-2xl border px-3 py-1.5 shadow-2xs transition-colors ${
                      isWhisperMode
                        ? darkMode
                          ? 'border-amber-400/70 bg-[#1A1E27]'
                          : 'border-amber-500/75 bg-white'
                        : darkMode
                          ? 'border-[#222631] bg-[#1C2029] focus-within:border-blue-400/60'
                          : 'border-[#EAECF0] bg-white focus-within:border-blue-500'
                    }`}
                  >
                    {canWhisperNow ? (
                      <button
                        type="button"
                        data-testid="whisper-quick-trigger-btn"
                        title="Tra cứu nhanh đơn hàng & hỏi nội bộ @TryVibe AI"
                        onClick={handleToggleWhisperTrigger}
                        className={`inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl text-[15px] transition-colors ${
                          isPopoverOpen || isWhisperMode
                            ? 'bg-amber-500/20 text-amber-600 dark:text-amber-300'
                            : darkMode
                              ? 'text-[#9CA3AF] hover:bg-[#252A36] hover:text-[#F9FAFB]'
                              : 'text-[#6B7280] hover:bg-[#F3F4F6] hover:text-[#111827]'
                        }`}
                      >
                        ⚡
                      </button>
                    ) : null}

                    <textarea
                      ref={replyInputRef}
                      rows={1}
                      data-testid="human-agent-reply-textarea"
                      value={replyText}
                      onChange={(e) =>
                        handleReplyInputChange(
                          e.target.value,
                          e.target.selectionStart,
                        )
                      }
                      onKeyDown={handleReplyKeyDown}
                      onClick={(e) =>
                        setReplyCursorPos(e.currentTarget.selectionStart ?? 0)
                      }
                      onKeyUp={(e) =>
                        setReplyCursorPos(e.currentTarget.selectionStart ?? 0)
                      }
                      placeholder={
                        isWhisperMode
                          ? `Hỏi nội bộ ${WHISPER_AI_MENTION_HANDLE} hoặc gõ @ để chọn đơn hàng...`
                          : 'Nhắn tin phản hồi cho khách hàng...'
                      }
                      disabled={busyAction === 'reply' || busyAction === 'whisper'}
                      className="max-h-28 min-h-[36px] min-w-0 flex-1 resize-none bg-transparent py-1.5 text-[13.5px] outline-none"
                    />

                    {isWhisperMode ? (
                      <button
                        type="submit"
                        data-testid="whisper-ai-send-btn"
                        disabled={!replyText.trim() || busyAction === 'whisper'}
                        className="shrink-0 whitespace-nowrap rounded-xl bg-amber-600 px-4 py-2 text-[12.5px] font-semibold text-white transition-colors hover:bg-amber-700 disabled:opacity-45"
                      >
                        {busyAction === 'whisper'
                          ? 'Đang tra...'
                          : 'Hỏi AI ➤'}
                      </button>
                    ) : (
                      <button
                        type="submit"
                        data-testid="human-agent-reply-send-btn"
                        disabled={!replyText.trim() || busyAction === 'reply'}
                        className={`shrink-0 whitespace-nowrap rounded-xl px-4 py-2 text-[12.5px] font-semibold transition-opacity hover:opacity-90 disabled:opacity-45 ${
                          darkMode
                            ? 'bg-[#2563EB] text-white'
                            : 'bg-[#18181B] text-white'
                        }`}
                      >
                        {busyAction === 'reply' ? 'Đang gửi...' : 'Gửi tin nhắn ➤'}
                      </button>
                    )}
                  </div>

                  <div
                    data-testid="composer-keyboard-hint"
                    className={`flex items-center justify-between gap-2 px-1 text-[11px] ${mutedText}`}
                  >
                    <span className="truncate">
                      {isWhisperMode
                        ? 'Ghi chú & tra cứu nội bộ — khách hàng không nhìn thấy.'
                        : 'Bấm ⚡ hoặc gõ @ để tra cứu nhanh đơn hàng & chính sách.'}
                    </span>
                    <span className="shrink-0 whitespace-nowrap">
                      Enter gửi · Shift+Enter xuống dòng
                    </span>
                  </div>
                </div>
              ) : (
                <div
                  className={`rounded-xl border px-3.5 py-2.5 text-[12.5px] ${subtleCard}`}
                >
                  {session.status === ChatSessionStatus.FLAGGED_ABUSE
                    ? 'Cuộc trò chuyện đã tạm khóa do cảnh báo lạm dụng.'
                    : 'Cuộc trò chuyện đã lưu trữ, không thể gửi thêm tin nhắn.'}
                </div>
              )}
            </form>
          ) : null}
        </div>

        {/* RIGHT VISUAL CUSTOMER & FASHION PRODUCT DOSSIER */}
        {profileOpen ? (
          <ChatbotDossierRightSidebar
            detail={detail}
            session={session}
            messages={messages}
            sessionAttachments={sessionAttachments}
            selectedMessage={selectedMessage}
            inspectorTab={inspectorTab}
            setInspectorTab={setInspectorTab}
            detailsForceOpen={detailsAccordionOpen}
            onDetailsOpenChange={setDetailsAccordionOpen}
            darkMode={darkMode}
            permissions={permissions}
            busyAction={busyAction}
            subtleCard={subtleCard}
            inputCls={inputCls}
            mutedText={mutedText}
            canReplyNow={canReplyNow}
            activePolicySuggestions={activePolicySuggestions}
            policySuggestionsLoading={policySuggestionsLoading}
            effectiveDraftReply={effectiveDraftReply}
            onRefreshPolicySuggestions={onRefreshPolicySuggestions}
            integrityAudit={integrityAudit}
            integrityAuditLoading={integrityAuditLoading}
            integrityAuditError={integrityAuditError}
            onCheckIntegrityAudit={onCheckIntegrityAudit}
            verifiedOrderContext={verifiedOrderContext}
            sizeExchangeContext={sizeExchangeContext}
            reconciliationView={reconciliationView}
            effectiveOrderCode={effectiveOrderCode}
            activeExternalOrderSn={activeExternalOrderSn}
            effectiveOrderTotalVnd={effectiveOrderTotalVnd}
            incidentLabel={incidentLabel}
            damageProofAttachments={damageProofAttachments}
            hasDamageProof={hasDamageProof}
            verifiedDamageProofCount={verifiedDamageProofCount}
            damageProofPillLabel={damageProofPillLabel}
            shouldFocusRmaOnJump={shouldFocusRmaOnJump}
            canTriggerOneTapCompensation={canTriggerOneTapCompensation}
            activeSlaInfo={activeSlaInfo}
            activeSlaWarningVisible={activeSlaWarningVisible}
            openCompensationModal={openCompensationModal}
            handleUseWhisperSuggestedReply={handleUseWhisperSuggestedReply}
            handleInsertPolicyDraft={handleInsertPolicyDraft}
            onAnnotateMessage={onAnnotateMessage}
            onPromoteToRag={onPromoteToRag}
            onNavigateRagKb={onNavigateRagKb}
            onNavigateOrderRma={onNavigateOrderRma}
            onOrderBound={onOrderBound}
          />
        ) : null}
      </div>

      <ChatbotCompensationAndFraudModals
        session={session}
        darkMode={darkMode}
        permissions={permissions}
        busyAction={busyAction}
        inputCls={inputCls}
        mutedText={mutedText}
        effectiveOrderCode={effectiveOrderCode}
        effectiveOrderTotalVnd={effectiveOrderTotalVnd}
        canTriggerOneTapCompensation={canTriggerOneTapCompensation}
        compModalOpen={compModalOpen}
        setCompModalOpen={setCompModalOpen}
        compActionType={compActionType}
        setCompActionType={setCompActionType}
        compOrderCode={compOrderCode}
        setCompOrderCode={setCompOrderCode}
        compVoucherAmountVnd={compVoucherAmountVnd}
        setCompVoucherAmountVnd={setCompVoucherAmountVnd}
        compMinOrderVnd={compMinOrderVnd}
        setCompMinOrderVnd={setCompMinOrderVnd}
        compNote={compNote}
        setCompNote={setCompNote}
        compIdempotencyKey={compIdempotencyKey}
        compBlockedByStepUpMfa={compBlockedByStepUpMfa}
        compRequiresOrderCode={compRequiresOrderCode}
        handleCompensationSubmit={handleCompensationSubmit}
      />
    </section>
  );
}
