'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Socket } from 'socket.io-client';
import {
  AbuseRestrictionLevel,
  BRAND_IDENTITY,
  ChatAttachmentType,
  ChatComplaintCategory,
  ChatErpVerificationStatus,
  ChatFeedbackRating,
  ChatImageProofCategory,
  ChatSenderType,
  ChatSessionStatus,
  OrderReturnEligibilityReason,
  ReceiptForensicsVerdict,
  SizeExchangeFitDirection,
  SizeExchangeResolutionStatus,
  type AbuseStrikeSnapshot,
  type ChatSessionDto,
  type ProductSpuDto,
  type SizeExchangeSelectableItem,
} from '@atelier/contracts';
import { useScrollLock } from '@atelier/motion-kit';
import {
  BODY_PROFILE_UPDATED_EVENT,
  loadSharedBodyProfile,
  type SharedBodyProfileV1,
} from '@/components/AnatomicalFitVisualizer';
import { useStorefrontAuthGate } from '@/components/auth/StorefrontAuthGateProvider';
import { usePagination } from '@/hooks/usePagination';
import { apiFetch, getStoredSession, subscribeSession } from '@/lib/api-client';
import { FORMAT_VND } from '@/lib/catalog-data';
import {
  getExistingGuestSessionId,
  getOrCreateGuestSessionId,
} from '@/lib/guest-session';
import { createStorefrontSocket } from '@/lib/realtime';
import {
  openQuickBagDrawer,
  openVirtualTryOnModal,
} from '@/lib/storefront-actions';
import {
  ChatComplaintHandoverSheet,
  ChatMessageRecommendationsAndCsat,
} from './ChatComplaintHandoverSheet';
import {
  ChatGuestOrderOtpPanel,
  ChatSessionInboxPanel,
} from './ChatGuestOrderOtpPanel';
import {
  IconAlertTriangle,
  IconCheck,
  IconCheckDouble,
  IconClose,
  IconCopy,
  IconHeadset,
  IconHistory,
  IconImage,
  IconLock,
  IconPaperclip,
  IconPlus,
  IconRefresh,
  IconRuler,
  IconSend,
  IconShieldCheck,
  IconSparkle,
  IconTicket,
} from './ChatSvgIcons';
import { OrderConfirmationRichCard } from './OrderConfirmationRichCard';
import { PrivateChatAttachmentImage } from './PrivateChatAttachmentImage';
import { ShowroomAvailabilityCard } from './ShowroomAvailabilityCard';
import {
  SizeExchangeChatCard,
  buildItemSelectionChatPrompt,
  type QuickSizeExchangeSubmitResponseWithDispatch,
  type SizeExchangeHumanSupportRequest,
} from './SizeExchangeChatCard';
import { StorefrontChatMarkdown } from './StorefrontChatMarkdown';
import {
  ALLOWED_ATTACHMENT_EXT_RE,
  ALLOWED_ATTACHMENT_MIME_TYPES,
  CHAT_DISCONNECTED_RECOVERY_SYNC_MS,
  CHAT_PENDING_RESPONSE_WATCHDOG_MS,
  COMPLAINT_INTAKE_OPTIONS,
  FRIENDLY_STOREFRONT_SQL_RETRY_COPY_VI,
  MAX_CHAT_ATTACHMENT_BYTES,
  QUICK_COMPLAINT_SUGGESTION_LABEL,
  QUICK_SUGGESTION_CHIPS,
  STOREFRONT_CHAT_ATTACHMENT_UPLOADING_COPY_VI,
  STOREFRONT_CHAT_DEFAULT_PLACEHOLDER_VI,
  extractOrderCodeHint,
  filterDeduplicatedSizeExchangeCardsForMessage,
  formatBytesCompact,
  formatCompensationOrderSummary,
  formatEvidenceRetakeCardCopy,
  formatFitPreferenceLabel,
  formatMessageTime,
  formatSessionTimestamp,
  formatStorefrontChatClientError,
  formatVerifiedOrderStatusVi,
  getPriorityTierBadgeMeta,
  hasActiveRmaInSessionOrMessages,
  isClosedSessionStatus,
  isRawSqlOrPgliteErrorMessage,
  isWaitingForPendingChatReply,
  resolveChatFallbackSyncPlan,
  sanitizeStorefrontChatBubbleText,
  shouldRenderMessageCitations,
  shouldRunPendingResponseWatchdogTick,
  shouldShowConfirmResolvedButton,
  shouldShowSettledResolvedBadge,
  shouldShowVerifiedOrderProofCard,
  stripInternalRoleSuffix,
  type ChatFallbackSyncMode,
  type ChatFallbackSyncPlan,
  type ResolveChatFallbackSyncPlanInput,
} from './chat-resolution-guards';
import {
  CHAT_STREAM_FALLBACK_TIMEOUT_MS,
  INITIAL_CHAT_STREAM_TRACKER,
  applyChatStreamChunk,
  classifyTypingEvent,
  isStreamingPlaceholderMessage,
  markStreamFallbackSettled,
  mergeStreamingMessageIntoList,
  normalizeStageLabel,
  parseChatStreamChunk,
  reconcileStreamOnPersistedMessage,
  resetChatStreamTracker,
  resolveAiTypingStageLabel,
  type ChatStreamTracker,
} from './chat-stream-ui';
import {
  canCustomerResumeAiInSession,
  getAttachmentVerdictToneClasses,
  isDuplicateCompensationSystemMessage,
  resolveAttachmentVerdictUi,
  resolveClarificationProgressUi,
  resolveQuickOrderPickerUi,
  resolveStorefrontAbuseBannerUi,
  tokenizeSystemMessageWithInternalLinks,
} from './receipt-verdict-ui';
import {
  CHAT_SOCKET_EVENTS,
  asRecord,
  buildStorefrontChatMessagePayload,
  buildTryOnOptionsForRecommendation,
  claimGuestStorefrontChatSessions,
  clearVerifiedGuestOrderScope,
  confirmChatSessionResolved,
  createStorefrontChatSession,
  createWelcomeMessage,
  deleteStorefrontChatSession,
  extractChatAbuseError,
  extractOrderConfirmationCardFromMessage,
  extractSendMessageResult,
  extractSessionDetail,
  extractSessionList,
  extractShowroomAvailabilityFromMessage,
  extractSingleSession,
  extractSizeExchangeCards,
  extractUploadAttachmentResult,
  getStorefrontChatSession,
  isEvidenceRetakeVerdict,
  listStorefrontChatSessions,
  loadActiveChatSessionId,
  loadVerifiedGuestOrderScope,
  normalizeChatMessage,
  requestStorefrontChatHandover,
  resolveAmbientViewingProductFromPathname,
  resolveStorefrontAttachmentImageUrl,
  resumeStorefrontChatAi,
  sanitizeServerAttachmentImageUrl,
  saveActiveChatSessionId,
  saveVerifiedGuestOrderScope,
  sendGuestOrderOtp,
  sendStorefrontChatMessage,
  shouldSendAmbientViewingProduct,
  submitStorefrontChatFeedback,
  unwrapChatSocketPayload,
  uploadStorefrontChatAttachment,
  upsertChatMessage,
  verifyGuestOrderOtp,
  type ChatAbuseErrorResult,
  type ChatReceiptAttachment,
  type ChatRecommendedProduct,
  type UiChatMessage,
  type VerifiedGuestOrderScope,
} from './storefront-chat-api';

export {
  CHAT_DISCONNECTED_RECOVERY_SYNC_MS,
  CHAT_PENDING_RESPONSE_WATCHDOG_MS,
  FRIENDLY_STOREFRONT_SQL_RETRY_COPY_VI,
  STOREFRONT_CHAT_ATTACHMENT_UPLOADING_COPY_VI,
  STOREFRONT_CHAT_DEFAULT_PLACEHOLDER_VI,
  filterDeduplicatedSizeExchangeCardsForMessage,
  formatStorefrontChatClientError,
  hasActiveRmaInSessionOrMessages,
  isRawSqlOrPgliteErrorMessage,
  isWaitingForPendingChatReply,
  resolveChatFallbackSyncPlan,
  sanitizeStorefrontChatBubbleText,
  shouldRenderMessageCitations,
  shouldRunPendingResponseWatchdogTick,
  shouldShowConfirmResolvedButton,
  shouldShowSettledResolvedBadge,
  shouldShowVerifiedOrderProofCard,
  type ChatFallbackSyncMode,
  type ChatFallbackSyncPlan,
  type ResolveChatFallbackSyncPlanInput,
};

export interface StorefrontChatDrawerProps {
  open: boolean;
  onOpenChange: (nextOpen: boolean) => void;
  hidden?: boolean;
  hideTrigger?: boolean;
  products?: ProductSpuDto[];
  initialPrompt?: string | null;
  onConsumeInitialPrompt?: () => void;
}

export function StorefrontChatDrawer({
  open,
  onOpenChange,
  hidden = false,
  hideTrigger = false,
  products = [],
  initialPrompt = null,
  onConsumeInitialPrompt,
}: StorefrontChatDrawerProps) {
  useScrollLock(open);
  const { requireAuthForService } = useStorefrontAuthGate();

  const [sessions, setSessions] = useState<ChatSessionDto[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [activeSession, setActiveSession] = useState<ChatSessionDto | null>(null);
  const [messages, setMessages] = useState<UiChatMessage[]>(() => [
    createWelcomeMessage(),
  ]);

  const [sessionsPanelOpen, setSessionsPanelOpen] = useState(false);
  const [loadingSessions, setLoadingSessions] = useState(false);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [creatingSession, setCreatingSession] = useState(false);
  const [deletingSessionId, setDeletingSessionId] = useState<string | null>(null);
  const [confirmDeleteSessionId, setConfirmDeleteSessionId] = useState<
    string | null
  >(null);

  const [inputValue, setInputValue] = useState('');
  const [sending, setSending] = useState(false);
  const [requestingHandover, setRequestingHandover] = useState(false);
  const [resumingAi, setResumingAi] = useState(false);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [suggestionsExpanded, setSuggestionsExpanded] = useState(false);
  const [bodyProfile, setBodyProfile] = useState<SharedBodyProfileV1 | null>(
    null,
  );
  const [addingQuickBagSlug, setAddingQuickBagSlug] = useState<string | null>(
    null,
  );
  const [failedPromptsByMsgId, setFailedPromptsByMsgId] = useState<
    Record<string, string>
  >({});

  // Per-message CSAT state
  const [expandedDislikeMsgId, setExpandedDislikeMsgId] = useState<string | null>(
    null,
  );
  const [submittingFeedbackMsgId, setSubmittingFeedbackMsgId] = useState<
    string | null
  >(null);

  // Realtime Socket.io state
  const [socketConnected, setSocketConnected] = useState(false);
  const [agentTyping, setAgentTyping] = useState<{
    active: boolean;
    name: string | null;
  }>({ active: false, name: null });
  const [aiTypingActive, setAiTypingActive] = useState(false);
  const [aiStageLabel, setAiStageLabel] = useState<string | null>(null);
  const [streamTracker, setStreamTracker] = useState<ChatStreamTracker>(
    INITIAL_CHAT_STREAM_TRACKER,
  );

  // Customer identity synced via subscribeSession
  const [customerDisplayName, setCustomerDisplayName] = useState<string | null>(
    null,
  );
  const [authKey, setAuthKey] = useState<string>('guest');

  // Guest Inline Order Verification (6-digit OTP) state
  const [verifiedOrderScope, setVerifiedOrderScope] =
    useState<VerifiedGuestOrderScope | null>(null);
  const [verifiedClockMs, setVerifiedClockMs] = useState<number>(() =>
    Date.now(),
  );
  const [otpPanelOpen, setOtpPanelOpen] = useState(false);
  const [otpStep, setOtpStep] = useState<'request' | 'verify'>('request');
  const [otpOrderCode, setOtpOrderCode] = useState('');
  const [otpContact, setOtpContact] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [otpMaskedEmail, setOtpMaskedEmail] = useState<string | null>(null);
  const [otpSending, setOtpSending] = useState(false);
  const [otpVerifying, setOtpVerifying] = useState(false);
  const [otpResendCooldownSec, setOtpResendCooldownSec] = useState(0);
  const [otpError, setOtpError] = useState<string | null>(null);
  const [otpInfo, setOtpInfo] = useState<string | null>(null);
  const [otpPromptReason, setOtpPromptReason] = useState<string | null>(null);

  // Receipt / Garment Photo Attachment Tray state (AUTO by default)
  const [attachTrayOpen, setAttachTrayOpen] = useState(false);
  const [attachType, setAttachType] = useState<ChatAttachmentType>(
    ChatAttachmentType.AUTO,
  );
  const [attachOrderCode, setAttachOrderCode] = useState('');
  const [attachCaption, setAttachCaption] = useState('');
  const [attachFile, setAttachFile] = useState<File | null>(null);
  const [attachPreviewUrl, setAttachPreviewUrl] = useState<string | null>(null);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [uploadingAttachment, setUploadingAttachment] = useState(false);

  // Structured 2-Tap Complaint Intake Funnel state
  const [complaintFunnelOpen, setComplaintFunnelOpen] = useState(false);
  const [complaintCategory, setComplaintCategory] =
    useState<ChatComplaintCategory>(ChatComplaintCategory.PAID_BUT_CANCELLED);
  const [complaintOrderCode, setComplaintOrderCode] = useState('');
  const [complaintNote, setComplaintNote] = useState('');
  const [complaintError, setComplaintError] = useState<string | null>(null);

  // Branch A Self-Close (AUTO_RESOLVED) & Compensation Voucher Copy state
  const [confirmingResolved, setConfirmingResolved] = useState(false);
  const [copiedVoucherCode, setCopiedVoucherCode] = useState<string | null>(
    null,
  );

  // Progressive Abuse Guard state (synced from session metadata + HTTP 429/403 responses)
  const [ephemeralAbuseSnapshot, setEphemeralAbuseSnapshot] =
    useState<AbuseStrikeSnapshot | null>(null);
  const [abuseClockMs, setAbuseClockMs] = useState<number>(() => Date.now());
  const lastEnsureAbuseErrorRef = useRef<ChatAbuseErrorResult | null>(null);

  const messagesContainerRef = useRef<HTMLDivElement | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const sessionsListRef = useRef<HTMLUListElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const socketRef = useRef<Socket | null>(null);
  const openRef = useRef<boolean>(open);
  const activeSessionIdRef = useRef<string | null>(null);
  const assignedAgentNameRef = useRef<string | null>(null);
  const isHumanHandlingRef = useRef<boolean>(false);
  const prevAuthTokenRef = useRef<string | null>(null);
  const claimedPairRef = useRef<string | null>(null);
  const pendingClaimPromiseRef = useRef<Promise<void> | null>(null);
  const syncSeqRef = useRef<number>(0);
  const localMsgSeqRef = useRef<number>(0);
  const agentTypingTimeoutRef = useRef<number | null>(null);
  const aiTypingTimeoutRef = useRef<number | null>(null);
  const streamFallbackTimerRef = useRef<number | null>(null);
  const lastUserTypingEmitRef = useRef<number>(0);
  const userTypingStopTimerRef = useRef<number | null>(null);
  const copyResetTimerRef = useRef<number | null>(null);
  const lastConsumedPromptRef = useRef<string | null>(null);
  const lastSocketPacketAtRef = useRef<number>(0);
  const pendingWatchdogTimerRef = useRef<number | null>(null);
  const disconnectedRecoveryTimerRef = useRef<number | null>(null);
  const pendingTurnSeqRef = useRef<number>(0);
  const [pendingTurnSeq, setPendingTurnSeq] = useState<number>(0);
  const pendingTurnKeyRef = useRef<string | null>(null);
  const [watchdogConsumedTurnKey, setWatchdogConsumedTurnKey] = useState<
    string | null
  >(null);
  const [docVisibilityState, setDocVisibilityState] = useState<string>(() =>
    typeof document !== 'undefined' ? document.visibilityState : 'visible',
  );

  const clearPendingWatchdogTimer = useCallback(
    (consumeActiveTurn: boolean = false) => {
      if (pendingWatchdogTimerRef.current !== null) {
        window.clearTimeout(pendingWatchdogTimerRef.current);
        pendingWatchdogTimerRef.current = null;
      }
      if (consumeActiveTurn && pendingTurnKeyRef.current) {
        setWatchdogConsumedTurnKey(pendingTurnKeyRef.current);
      }
    },
    [],
  );

  const nextLocalMsgId = useCallback((prefix: string): string => {
    localMsgSeqRef.current += 1;
    return `${prefix}-${Date.now()}-${localMsgSeqRef.current}`;
  }, []);

  const catalogBySlug = useMemo(() => {
    const map = new Map<string, ProductSpuDto>();
    for (const p of products) {
      map.set(p.slug, p);
    }
    return map;
  }, [products]);

  const catalogById = useMemo(() => {
    const map = new Map<string, ProductSpuDto>();
    for (const p of products) {
      map.set(p.id, p);
    }
    return map;
  }, [products]);

  const catalogBySlugRef = useRef(catalogBySlug);
  const catalogByIdRef = useRef(catalogById);

  useEffect(() => {
    catalogBySlugRef.current = catalogBySlug;
    catalogByIdRef.current = catalogById;
  }, [catalogBySlug, catalogById]);

  useEffect(() => {
    openRef.current = open;
  }, [open]);

  useEffect(() => {
    activeSessionIdRef.current = activeSessionId;
  }, [activeSessionId]);

  useEffect(() => {
    assignedAgentNameRef.current = activeSession?.assignedAgentName ?? null;
  }, [activeSession?.assignedAgentName]);

  const isAuthenticated = authKey !== 'guest';
  const sessionsPagination = usePagination(sessions, {
    initialPageSize: 10,
    resetDeps: [authKey],
  });
  const activeStatus: ChatSessionStatus =
    activeSession?.status ?? ChatSessionStatus.ACTIVE;
  const isWaitingEvidence = activeStatus === ChatSessionStatus.WAITING_EVIDENCE;
  const isHumanHandling = activeStatus === ChatSessionStatus.AGENT_HANDLING;
  useEffect(() => {
    isHumanHandlingRef.current = isHumanHandling;
  }, [isHumanHandling]);
  const displayMessages = useMemo(
    () => mergeStreamingMessageIntoList(messages, streamTracker.active),
    [messages, streamTracker.active],
  );
  const hasVisibleStreamBubble = useMemo(
    () => displayMessages.some((m) => isStreamingPlaceholderMessage(m)),
    [displayMessages],
  );
  const aiTypingStatusLabel = useMemo(
    () =>
      resolveAiTypingStageLabel({
        isHumanHandling,
        aiStageLabel,
        streamStageLabel: streamTracker.active?.stageLabel ?? null,
      }),
    [isHumanHandling, aiStageLabel, streamTracker.active?.stageLabel],
  );
  const isEscalated = activeStatus === ChatSessionStatus.ESCALATED_TO_HUMAN;
  const isAutoResolved = activeStatus === ChatSessionStatus.AUTO_RESOLVED;
  const isResolvedSession = shouldShowSettledResolvedBadge(activeSession);
  const canResumeAi = canCustomerResumeAiInSession(activeSession);
  const isClosed = isClosedSessionStatus(activeStatus);
  const isAutoErpPaidButCancelled =
    activeSession?.handoverSummary?.erpVerificationStatus ===
    ChatErpVerificationStatus.PAID_BUT_CANCELLED;

  const effectiveAbuseMeta = useMemo(() => {
    const rankLevel = (level: AbuseRestrictionLevel | null | undefined): number => {
      switch (level) {
        case AbuseRestrictionLevel.SESSION_LOCKED:
          return 3;
        case AbuseRestrictionLevel.UPLOAD_COOLDOWN:
          return 2;
        case AbuseRestrictionLevel.WARN:
          return 1;
        case AbuseRestrictionLevel.NONE:
        default:
          return 0;
      }
    };
    const sessionLevel =
      activeSession?.abuseRestrictionLevel ??
      activeSession?.abuseStrikeSnapshot?.restrictionLevel ??
      activeSession?.receiptVerificationSummary?.abuseRestrictionLevel ??
      AbuseRestrictionLevel.NONE;
    const sessionCooldown =
      activeSession?.abuseCooldownUntil ??
      activeSession?.abuseStrikeSnapshot?.cooldownUntil ??
      activeSession?.receiptVerificationSummary?.cooldownUntil ??
      null;
    const sessionStrikes = activeSession?.abuseStrikeSnapshot?.strikeCount ?? 0;

    const ephLevel =
      ephemeralAbuseSnapshot?.restrictionLevel ?? AbuseRestrictionLevel.NONE;
    const ephCooldown = ephemeralAbuseSnapshot?.cooldownUntil ?? null;
    const ephStrikes = ephemeralAbuseSnapshot?.strikeCount ?? 0;

    const ephExpired =
      ephCooldown !== null &&
      Number.isFinite(Date.parse(ephCooldown)) &&
      Date.parse(ephCooldown) <= abuseClockMs;
    const effectiveEphLevel = ephExpired ? AbuseRestrictionLevel.NONE : ephLevel;

    if (rankLevel(effectiveEphLevel) > rankLevel(sessionLevel)) {
      return {
        restrictionLevel: effectiveEphLevel,
        cooldownUntil: ephCooldown ?? sessionCooldown,
        strikeCount: Math.max(sessionStrikes, ephStrikes),
      };
    }
    return {
      restrictionLevel: sessionLevel,
      cooldownUntil: sessionCooldown ?? (ephExpired ? null : ephCooldown),
      strikeCount: Math.max(sessionStrikes, ephStrikes),
    };
  }, [
    abuseClockMs,
    activeSession?.abuseCooldownUntil,
    activeSession?.abuseRestrictionLevel,
    activeSession?.abuseStrikeSnapshot?.cooldownUntil,
    activeSession?.abuseStrikeSnapshot?.restrictionLevel,
    activeSession?.abuseStrikeSnapshot?.strikeCount,
    activeSession?.receiptVerificationSummary?.abuseRestrictionLevel,
    activeSession?.receiptVerificationSummary?.cooldownUntil,
    ephemeralAbuseSnapshot,
  ]);

  const abuseBannerUi = useMemo(
    () =>
      resolveStorefrontAbuseBannerUi({
        restrictionLevel: effectiveAbuseMeta.restrictionLevel,
        cooldownUntil: effectiveAbuseMeta.cooldownUntil,
        strikeCount: effectiveAbuseMeta.strikeCount,
        sessionStatus: activeStatus,
        nowMs: abuseClockMs,
      }),
    [
      abuseClockMs,
      activeStatus,
      effectiveAbuseMeta.cooldownUntil,
      effectiveAbuseMeta.restrictionLevel,
      effectiveAbuseMeta.strikeCount,
    ],
  );
  const isUploadDisabled =
    uploadingAttachment || isClosed || abuseBannerUi.disableUpload;
  const isComposerDisabled =
    sending || isClosed || abuseBannerUi.disableComposer;
  const isHandoverDisabled =
    requestingHandover ||
    isEscalated ||
    isHumanHandling ||
    isClosed ||
    abuseBannerUi.disableHandover;
  const priorityTierMeta = getPriorityTierBadgeMeta(activeSession?.priorityTier);
  const compensationResult = activeSession?.compensationResult ?? null;
  const verifiedRemainingMinutes = useMemo(() => {
    if (!verifiedOrderScope) return 0;
    const diffMs = Date.parse(verifiedOrderScope.expiresAt) - verifiedClockMs;
    if (!Number.isFinite(diffMs) || diffMs <= 0) return 0;
    return Math.max(1, Math.ceil(diffMs / 60_000));
  }, [verifiedOrderScope, verifiedClockMs]);
  const hasUserMessages = useMemo(
    () => messages.some((m) => m.senderType === ChatSenderType.USER),
    [messages],
  );
  const lastUserMsgId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].senderType === ChatSenderType.USER) {
        return messages[i].id;
      }
    }
    return null;
  }, [messages]);
  const latestHelpfulAiMsgId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (
        m.senderType === ChatSenderType.AI_ASSISTANT &&
        !m.isWelcome &&
        !m.isError
      ) {
        return m.id;
      }
    }
    return null;
  }, [messages]);
  const latestAttachment = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const list = messages[i].attachments;
      if (list && list.length > 0) {
        return list[list.length - 1];
      }
    }
    return null;
  }, [messages]);
  const verifiedOrderContext = useMemo(() => {
    if (activeSession?.verifiedOrderContext) {
      return activeSession.verifiedOrderContext;
    }
    if (activeSession?.handoverSummary?.verifiedOrderContext) {
      return activeSession.handoverSummary.verifiedOrderContext;
    }
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const list = messages[i].attachments;
      if (!list || list.length === 0) continue;
      for (let j = list.length - 1; j >= 0; j -= 1) {
        if (list[j].verifiedOrderContext) {
          return list[j].verifiedOrderContext ?? null;
        }
      }
    }
    return null;
  }, [
    activeSession?.handoverSummary?.verifiedOrderContext,
    activeSession?.verifiedOrderContext,
    messages,
  ]);
  const customerOrderProfile = useMemo(
    () =>
      activeSession?.customerOrderProfile ??
      activeSession?.handoverSummary?.customerOrderProfile ??
      null,
    [
      activeSession?.customerOrderProfile,
      activeSession?.handoverSummary?.customerOrderProfile,
    ],
  );
  const legitimacyVerdict = useMemo(
    () =>
      activeSession?.legitimacyVerdict ??
      customerOrderProfile?.legitimacyVerdict ??
      activeSession?.handoverSummary?.legitimacyVerdict ??
      null,
    [
      activeSession?.legitimacyVerdict,
      customerOrderProfile?.legitimacyVerdict,
      activeSession?.handoverSummary?.legitimacyVerdict,
    ],
  );
  const quickOrderPickerUi = useMemo(
    () =>
      resolveQuickOrderPickerUi({
        customerOrderProfile,
        legitimacyVerdict,
        verifiedOrderContext,
        latestAttachment,
        sessionStatus: activeStatus,
        isClosed,
      }),
    [
      activeStatus,
      customerOrderProfile,
      isClosed,
      latestAttachment,
      legitimacyVerdict,
      verifiedOrderContext,
    ],
  );
  const hasActiveSessionRma = useMemo(
    () => hasActiveRmaInSessionOrMessages(activeSession, messages),
    [activeSession, messages],
  );
  const showVerifiedOrderProofCard = useMemo(
    () =>
      shouldShowVerifiedOrderProofCard({
        verifiedOrderContext,
        session: activeSession,
        messages,
        isEscalated,
        isHumanHandling,
      }),
    [
      activeSession,
      isEscalated,
      isHumanHandling,
      messages,
      verifiedOrderContext,
    ],
  );
  const hasRetakeEvidenceAttachment = isEvidenceRetakeVerdict(
    latestAttachment?.forensicsVerdict,
  );
  const clarificationProgressUi = useMemo(
    () => resolveClarificationProgressUi(activeSession, latestAttachment),
    [activeSession, latestAttachment],
  );
  const showWaitingEvidenceCard =
    !isClosed &&
    !isEscalated &&
    !isHumanHandling &&
    abuseBannerUi.effectiveLevel !== AbuseRestrictionLevel.SESSION_LOCKED &&
    (isWaitingEvidence || hasRetakeEvidenceAttachment);
  const evidenceRetakeCopy = useMemo(
    () => formatEvidenceRetakeCardCopy(latestAttachment),
    [latestAttachment],
  );

  // Keep shared Body Profile synchronized for personalized Welcome context pill
  useEffect(() => {
    const syncBodyProfile = () => {
      setBodyProfile(loadSharedBodyProfile());
    };
    syncBodyProfile();
    if (typeof window === 'undefined') return undefined;
    window.addEventListener(BODY_PROFILE_UPDATED_EVENT, syncBodyProfile);
    window.addEventListener('storage', syncBodyProfile);
    return () => {
      window.removeEventListener(BODY_PROFILE_UPDATED_EVENT, syncBodyProfile);
      window.removeEventListener('storage', syncBodyProfile);
    };
  }, [open]);

  useEffect(() => {
    if (!sessionsPanelOpen) {
      setConfirmDeleteSessionId(null);
    }
  }, [sessionsPanelOpen]);

  // Hydrate per-session verified guest order scope from sessionStorage
  useEffect(() => {
    if (isAuthenticated) {
      setVerifiedOrderScope(null);
      setOtpPanelOpen(false);
      setOtpError(null);
      setOtpInfo(null);
      setOtpPromptReason(null);
      return;
    }
    const loaded = loadVerifiedGuestOrderScope(activeSessionId);
    setVerifiedOrderScope(loaded);
    setVerifiedClockMs(Date.now());
    if (loaded) {
      setAttachOrderCode((prev) => prev.trim() || loaded.orderCode);
    }
  }, [activeSessionId, isAuthenticated]);

  // Auto-clear expired guest order scope & refresh remaining minutes display
  useEffect(() => {
    if (!verifiedOrderScope) return undefined;
    const checkExpiry = () => {
      const now = Date.now();
      setVerifiedClockMs(now);
      const expiresMs = Date.parse(verifiedOrderScope.expiresAt);
      if (!Number.isFinite(expiresMs) || expiresMs <= now) {
        clearVerifiedGuestOrderScope(activeSessionIdRef.current);
        setVerifiedOrderScope(null);
      }
    };
    checkExpiry();
    const timer = window.setInterval(checkExpiry, 15_000);
    return () => window.clearInterval(timer);
  }, [verifiedOrderScope]);

  // Coarse 15s clock refresh while an abuse cooldown/lock timestamp is active (strictly >= 15000ms)
  useEffect(() => {
    if (!open || !effectiveAbuseMeta.cooldownUntil) return undefined;
    const tick = () => {
      setAbuseClockMs(Date.now());
    };
    tick();
    const timer = window.setInterval(tick, 15_000);
    return () => window.clearInterval(timer);
  }, [open, effectiveAbuseMeta.cooldownUntil]);

  // 60-second resend cooldown ticker for Guest Order OTP (chained setTimeout — zero high-frequency setInterval)
  useEffect(() => {
    if (otpResendCooldownSec <= 0) return undefined;
    const timer = window.setTimeout(() => {
      setOtpResendCooldownSec((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [otpResendCooldownSec]);

  useEffect(() => {
    return () => {
      if (copyResetTimerRef.current !== null) {
        window.clearTimeout(copyResetTimerRef.current);
        copyResetTimerRef.current = null;
      }
    };
  }, []);

  // Local object URL preview ONLY while file is staged pre-upload (immediately revoked once upload starts or file clears)
  useEffect(() => {
    if (!attachFile || uploadingAttachment) {
      setAttachPreviewUrl(null);
      return undefined;
    }
    const url = URL.createObjectURL(attachFile);
    setAttachPreviewUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [attachFile, uploadingAttachment]);

  // Auto-prefill order code in attachment tray & complaint funnel from verified scope or active session
  useEffect(() => {
    if (!attachTrayOpen && !complaintFunnelOpen) return;
    const suggestedOrder =
      verifiedOrderScope?.orderCode ??
      activeSession?.attributedOrderCode ??
      activeSession?.handoverSummary?.orderCode ??
      '';
    if (suggestedOrder) {
      if (attachTrayOpen) {
        setAttachOrderCode((prev) => prev.trim() || suggestedOrder);
      }
      if (complaintFunnelOpen) {
        setComplaintOrderCode((prev) => prev.trim() || suggestedOrder);
      }
    }
  }, [
    attachTrayOpen,
    complaintFunnelOpen,
    verifiedOrderScope?.orderCode,
    activeSession?.attributedOrderCode,
    activeSession?.handoverSummary?.orderCode,
  ]);

  const updateSessionInList = useCallback((updated: ChatSessionDto) => {
    setSessions((prev) => {
      const idx = prev.findIndex((s) => s.id === updated.id);
      const next =
        idx >= 0
          ? prev.map((s) => (s.id === updated.id ? { ...s, ...updated } : s))
          : [updated, ...prev];
      return next.sort((a, b) => {
        const aTime =
          Date.parse(a.lastMessageAt ?? a.updatedAt ?? a.createdAt) || 0;
        const bTime =
          Date.parse(b.lastMessageAt ?? b.updatedAt ?? b.createdAt) || 0;
        return bTime - aTime;
      });
    });
  }, []);

  const patchSessionState = useCallback(
    (sessionId: string, patch: Partial<ChatSessionDto>) => {
      setSessions((prev) =>
        prev.map((s) => (s.id === sessionId ? { ...s, ...patch } : s)),
      );
      if (activeSessionIdRef.current === sessionId) {
        setActiveSession((prev) => (prev ? { ...prev, ...patch } : prev));
      }
    },
    [],
  );

  const applyAbuseError = useCallback(
    (abuseErr: ChatAbuseErrorResult, sessionId?: string | null) => {
      const snap = abuseErr.abuseStrikeSnapshot;
      setEphemeralAbuseSnapshot(snap);
      setAbuseClockMs(Date.now());
      const isLocked =
        abuseErr.code === 'CHAT_ABUSE_SESSION_LOCKED' ||
        snap.restrictionLevel === AbuseRestrictionLevel.SESSION_LOCKED;
      if (
        isLocked ||
        snap.restrictionLevel === AbuseRestrictionLevel.UPLOAD_COOLDOWN
      ) {
        setAttachTrayOpen(false);
        setComplaintFunnelOpen(false);
      }
      if (sessionId) {
        patchSessionState(sessionId, {
          abuseStrikeSnapshot: snap,
          abuseRestrictionLevel: snap.restrictionLevel,
          abuseCooldownUntil: snap.cooldownUntil,
          ...(isLocked
            ? {
                status: ChatSessionStatus.FLAGGED_ABUSE,
                aiMuted: true,
                handoverLockedOneWay: false,
              }
            : {}),
        });
      }
    },
    [patchSessionState],
  );

  const loadSessionDetail = useCallback(
    async (
      sessionId: string,
      opts?: { silent?: boolean },
    ): Promise<boolean> => {
      if (!opts?.silent) {
        setLoadingDetail(true);
      }
      const res = await getStorefrontChatSession(sessionId);
      if (!opts?.silent) {
        setLoadingDetail(false);
      }
      if (!res.ok || !res.data) {
        return false;
      }

      const { session, messages: serverMessages } = extractSessionDetail(
        res.data,
        catalogBySlugRef.current,
        catalogByIdRef.current,
      );

      if (session) {
        setActiveSession(session);
        updateSessionInList(session);
      }
      setActiveSessionId(sessionId);
      saveActiveChatSessionId(sessionId);
      setMessages(
        serverMessages.length > 0
          ? [createWelcomeMessage(), ...serverMessages]
          : [createWelcomeMessage()],
      );
      const latestServerAi = [...serverMessages]
        .reverse()
        .find((m) => m.senderType === ChatSenderType.AI_ASSISTANT);
      if (latestServerAi) {
        setStreamTracker((prev) =>
          reconcileStreamOnPersistedMessage(prev, latestServerAi),
        );
      }
      return true;
    },
    [updateSessionInList],
  );

  const startGuestClaimIfNeeded = useCallback(
    (userId: string | null): Promise<void> | null => {
      const existingGuestId = getExistingGuestSessionId();
      const claimKey = `${userId ?? 'user'}:${existingGuestId ?? 'cookie'}`;
      if (claimedPairRef.current === claimKey) {
        return pendingClaimPromiseRef.current;
      }
      claimedPairRef.current = claimKey;
      let claimTask: Promise<void> | null = null;
      claimTask = (async () => {
        try {
          const claimRes = await claimGuestStorefrontChatSessions();
          if (!claimRes.ok && (claimRes.status === 0 || claimRes.status >= 500)) {
            claimedPairRef.current = null;
          }
        } catch {
          claimedPairRef.current = null;
        } finally {
          if (pendingClaimPromiseRef.current === claimTask) {
            pendingClaimPromiseRef.current = null;
          }
        }
      })();
      pendingClaimPromiseRef.current = claimTask;
      return claimTask;
    },
    [],
  );

  const syncSessionsFromServer = useCallback(
    async (opts?: { preferredSessionId?: string | null; loadDetail?: boolean }) => {
      const reqSeq = ++syncSeqRef.current;
      setLoadingSessions(true);
      if (pendingClaimPromiseRef.current) {
        await pendingClaimPromiseRef.current;
      }
      if (syncSeqRef.current !== reqSeq) {
        return;
      }
      const res = await listStorefrontChatSessions();
      if (syncSeqRef.current !== reqSeq) {
        return;
      }
      setLoadingSessions(false);
      if (!res.ok || !res.data) {
        return;
      }

      const list = extractSessionList(res.data);
      setSessions(list);

      const shouldLoadDetail = opts?.loadDetail !== false;
      if (!shouldLoadDetail) return;

      const preferredId =
        opts?.preferredSessionId ??
        activeSessionIdRef.current ??
        loadActiveChatSessionId();

      const matched = preferredId
        ? list.find((s) => s.id === preferredId)
        : undefined;

      if (matched) {
        setActiveSession(matched);
        await loadSessionDetail(matched.id);
        return;
      }

      if (preferredId) {
        // Attempt direct hydration in case session wasn't in the first page
        const loadedDirect = await loadSessionDetail(preferredId);
        if (loadedDirect) return;
      }

      if (list.length > 0) {
        const latest = list[0];
        setActiveSession(latest);
        await loadSessionDetail(latest.id);
        return;
      }

      // No server sessions yet — clean fresh welcome screen
      setActiveSessionId(null);
      setActiveSession(null);
      saveActiveChatSessionId(null);
      setMessages([createWelcomeMessage()]);
    },
    [loadSessionDetail],
  );

  // Track customer auth changes via subscribeSession & auto-claim guest sessions on login
  useEffect(() => {
    const syncIdentityAndClaim = () => {
      const session = getStoredSession();
      const token = session?.accessToken ?? null;
      const userId = session?.user?.id ?? null;
      const cleanedFullName = stripInternalRoleSuffix(session?.user?.fullName);
      const name =
        cleanedFullName ||
        session?.user?.email?.split('@')[0]?.trim() ||
        null;

      setCustomerDisplayName(token ? name : null);
      setAuthKey(token ? `user:${userId ?? 'auth'}` : 'guest');

      const hadToken = Boolean(prevAuthTokenRef.current);
      prevAuthTokenRef.current = token;

      if (token) {
        const claimTask = startGuestClaimIfNeeded(userId);
        // When drawer is closed, prefetch session list only after guest claim settles.
        // When drawer is open, the `[open, authKey]` effect awaits the same claim promise before syncing.
        if (claimTask && !openRef.current) {
          void claimTask.then(() => {
            if (!openRef.current && prevAuthTokenRef.current) {
              return syncSessionsFromServer({
                preferredSessionId:
                  activeSessionIdRef.current ?? loadActiveChatSessionId(),
                loadDetail: false,
              });
            }
            return undefined;
          });
        }
      } else if (hadToken) {
        // Customer logged out — clear active session pointer so accounts never cross-leak
        claimedPairRef.current = null;
        pendingClaimPromiseRef.current = null;
        setActiveSessionId(null);
        setActiveSession(null);
        setEphemeralAbuseSnapshot(null);
        setSessions([]);
        setMessages([createWelcomeMessage()]);
        setStatusNotice(null);
        saveActiveChatSessionId(null);
      }
    };

    syncIdentityAndClaim();
    return subscribeSession(syncIdentityAndClaim);
  }, [startGuestClaimIfNeeded, syncSessionsFromServer]);

  // Load server sessions whenever drawer opens or auth identity changes while open,
  // serialized strictly after any in-flight guest->user claim completes.
  useEffect(() => {
    if (!open) return undefined;
    let cancelled = false;

    void (async () => {
      const currentSession = getStoredSession();
      const currentToken = currentSession?.accessToken ?? null;
      const expectedAuthKey = currentToken
        ? `user:${currentSession?.user?.id ?? 'auth'}`
        : 'guest';
      if (expectedAuthKey !== authKey) {
        return;
      }

      if (currentToken) {
        const claimTask = startGuestClaimIfNeeded(
          currentSession?.user?.id ?? null,
        );
        if (claimTask) {
          await claimTask;
        }
      } else if (pendingClaimPromiseRef.current) {
        await pendingClaimPromiseRef.current;
      }

      if (cancelled) return;
      await syncSessionsFromServer({
        preferredSessionId:
          activeSessionIdRef.current ?? loadActiveChatSessionId(),
        loadDetail: true,
      });
    })();

    return () => {
      cancelled = true;
    };
  }, [open, authKey, startGuestClaimIfNeeded, syncSessionsFromServer]);

  // Auto-close when hidden (e.g. Virtual Try-On modal or camera opens)
  useEffect(() => {
    if (hidden && open) {
      onOpenChange(false);
    }
  }, [hidden, open, onOpenChange]);

  // Close drawer on Escape
  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onOpenChange(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onOpenChange]);

  // Scroll to bottom when messages, typing, compensation card, or drawer open state changes
  useEffect(() => {
    if (!open) return undefined;
    const rafId = window.requestAnimationFrame(() => {
      const el = messagesContainerRef.current;
      el?.scrollTo({
        top: el.scrollHeight,
        behavior: 'smooth',
      });
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [
    messages,
    open,
    sending,
    uploadingAttachment,
    agentTyping.active,
    aiTypingActive,
    aiStageLabel,
    streamTracker.active?.accumulatedText,
    compensationResult,
    verifiedOrderContext,
    quickOrderPickerUi.visible,
    quickOrderPickerUi.showZeroOrderHint,
    showWaitingEvidenceCard,
  ]);

  // 8s grace timer after `chat:stream` `done === true`: if persisted `chat:message`
  // has not arrived yet, keep the streamed text visible as a settled AI bubble (setTimeout only).
  const activeStreamId = streamTracker.active?.streamId ?? null;
  const activeStreamDone = streamTracker.active?.done ?? false;
  const activeStreamSettled = streamTracker.active?.settledFallback ?? false;
  useEffect(() => {
    if (streamFallbackTimerRef.current !== null) {
      window.clearTimeout(streamFallbackTimerRef.current);
      streamFallbackTimerRef.current = null;
    }
    if (!activeStreamId || !activeStreamDone || activeStreamSettled) {
      return undefined;
    }
    const targetStreamId = activeStreamId;
    streamFallbackTimerRef.current = window.setTimeout(() => {
      streamFallbackTimerRef.current = null;
      setStreamTracker((prev) =>
        markStreamFallbackSettled(prev, targetStreamId),
      );
      setAiTypingActive(false);
      setAiStageLabel(null);
    }, CHAT_STREAM_FALLBACK_TIMEOUT_MS);
    return () => {
      if (streamFallbackTimerRef.current !== null) {
        window.clearTimeout(streamFallbackTimerRef.current);
        streamFallbackTimerRef.current = null;
      }
    };
  }, [activeStreamId, activeStreamDone, activeStreamSettled]);

  useEffect(() => {
    if (open) {
      const timer = window.setTimeout(() => {
        inputRef.current?.focus();
      }, 120);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [open]);

  // Live Socket.io subscription to `/realtime` room `chat:<sessionId>` (authenticated & guest sessions)
  useEffect(() => {
    if (!open || !activeSessionId) {
      setSocketConnected(false);
      setAgentTyping({ active: false, name: null });
      setAiTypingActive(false);
      setAiStageLabel(null);
      setStreamTracker(resetChatStreamTracker());
      return undefined;
    }

    let cancelled = false;

    const clearTypingTimer = () => {
      if (agentTypingTimeoutRef.current !== null) {
        window.clearTimeout(agentTypingTimeoutRef.current);
        agentTypingTimeoutRef.current = null;
      }
    };

    const clearAiTypingTimer = () => {
      if (aiTypingTimeoutRef.current !== null) {
        window.clearTimeout(aiTypingTimeoutRef.current);
        aiTypingTimeoutRef.current = null;
      }
    };

    try {
      const socket = createStorefrontSocket({
        reconnectionAttempts: 5,
        timeout: 5000,
      });
      socketRef.current = socket;

      const subscribeRoom = () => {
        socket.emit(CHAT_SOCKET_EVENTS.SUBSCRIBE, {
          sessionId: activeSessionId,
          guestSessionId: getOrCreateGuestSessionId(),
        });
      };

      socket.on('connect', () => {
        if (cancelled) return;
        lastSocketPacketAtRef.current = Date.now();
        setSocketConnected(true);
        subscribeRoom();
      });

      socket.on('disconnect', () => {
        if (cancelled) return;
        setSocketConnected(false);
      });

      socket.on('connect_error', () => {
        if (cancelled) return;
        setSocketConnected(false);
      });

      socket.on(CHAT_SOCKET_EVENTS.MESSAGE, (rawEvent: unknown) => {
        if (cancelled) return;
        lastSocketPacketAtRef.current = Date.now();
        const evt = unwrapChatSocketPayload(rawEvent);
        if (evt.sessionId && evt.sessionId !== activeSessionIdRef.current) {
          return;
        }
        if (evt.senderType !== ChatSenderType.USER) {
          clearPendingWatchdogTimer(true);
        }

        const extraSessionPatch: Partial<ChatSessionDto> = {
          ...(evt.status ? { status: evt.status } : {}),
          ...(typeof evt.aiMuted === 'boolean' ? { aiMuted: evt.aiMuted } : {}),
          ...(typeof evt.handoverLockedOneWay === 'boolean'
            ? { handoverLockedOneWay: evt.handoverLockedOneWay }
            : {}),
          ...(evt.handoverLockReason
            ? { handoverLockReason: evt.handoverLockReason }
            : {}),
          ...(evt.priorityTier ? { priorityTier: evt.priorityTier } : {}),
          ...(typeof evt.priorityScore === 'number'
            ? { priorityScore: evt.priorityScore }
            : {}),
          ...(evt.slaDueAt ? { slaDueAt: evt.slaDueAt } : {}),
          ...(evt.complaintCategory
            ? { complaintCategory: evt.complaintCategory }
            : {}),
          ...(evt.handoverSummary
            ? { handoverSummary: evt.handoverSummary }
            : {}),
          ...(evt.compensationResult
            ? { compensationResult: evt.compensationResult }
            : {}),
          ...(evt.erpReceiptCrossCheck
            ? { erpReceiptCrossCheck: evt.erpReceiptCrossCheck }
            : {}),
          ...(evt.abuseStrikeSnapshot
            ? { abuseStrikeSnapshot: evt.abuseStrikeSnapshot }
            : {}),
          ...(evt.receiptVerificationSummary
            ? { receiptVerificationSummary: evt.receiptVerificationSummary }
            : {}),
          ...(typeof evt.evidenceClarificationTurns === 'number'
            ? { evidenceClarificationTurns: evt.evidenceClarificationTurns }
            : {}),
          ...(evt.receiptVerificationOutcome
            ? { receiptVerificationOutcome: evt.receiptVerificationOutcome }
            : {}),
          ...(evt.abuseRestrictionLevel
            ? { abuseRestrictionLevel: evt.abuseRestrictionLevel }
            : {}),
          ...(evt.abuseCooldownUntil !== undefined &&
          evt.abuseCooldownUntil !== null
            ? { abuseCooldownUntil: evt.abuseCooldownUntil }
            : {}),
          ...(evt.verifiedOrderContext
            ? { verifiedOrderContext: evt.verifiedOrderContext }
            : {}),
          ...(evt.customerOrderProfile
            ? { customerOrderProfile: evt.customerOrderProfile }
            : {}),
          ...(evt.legitimacyVerdict
            ? { legitimacyVerdict: evt.legitimacyVerdict }
            : {}),
          ...(typeof evt.customerCanResumeAi === 'boolean'
            ? { customerCanResumeAi: evt.customerCanResumeAi }
            : {}),
          ...(evt.handoverIntentTrigger
            ? { handoverIntentTrigger: evt.handoverIntentTrigger }
            : {}),
        };

        if (evt.abuseStrikeSnapshot) {
          setEphemeralAbuseSnapshot(evt.abuseStrikeSnapshot);
          setAbuseClockMs(Date.now());
        }

        if (evt.session) {
          setActiveSession(evt.session);
          updateSessionInList(evt.session);
        }

        if (evt.messageRaw) {
          const messagePayload =
            evt.attachmentRaw && !Array.isArray(evt.messageRaw.attachments)
              ? { ...evt.messageRaw, attachments: [evt.attachmentRaw] }
              : evt.messageRaw;
          const normalized = normalizeChatMessage(
            messagePayload,
            catalogBySlugRef.current,
            catalogByIdRef.current,
          );
          if (normalized) {
            if (normalized.senderType !== ChatSenderType.USER) {
              clearPendingWatchdogTimer(true);
            }
            if (normalized.senderType === ChatSenderType.AI_ASSISTANT) {
              clearAiTypingTimer();
              setAiTypingActive(false);
              setAiStageLabel(null);
              setStreamTracker((prev) =>
                reconcileStreamOnPersistedMessage(prev, normalized),
              );
            }
            setMessages((prev) => upsertChatMessage(prev, normalized));
            if (
              normalized.senderType === ChatSenderType.HUMAN_AGENT ||
              normalized.senderType === ChatSenderType.AI_ASSISTANT
            ) {
              clearTypingTimer();
              setAgentTyping({ active: false, name: null });
            }
            patchSessionState(activeSessionId, {
              lastMessageAt: normalized.createdAt,
              lastMessagePreview: normalized.content.slice(0, 120),
              ...extraSessionPatch,
            });
            if (
              normalized.senderType === ChatSenderType.SYSTEM &&
              !evt.compensationResult &&
              !evt.session?.compensationResult &&
              /đã giải quyết|cskh|voucher|đền bù|khôi phục đơn|hoàn tiền/i.test(
                normalized.content,
              )
            ) {
              void loadSessionDetail(activeSessionId, { silent: true });
            }
          }
        } else if (Object.keys(extraSessionPatch).length > 0) {
          patchSessionState(activeSessionId, extraSessionPatch);
        }
      });

      socket.on(CHAT_SOCKET_EVENTS.TYPING, (rawEvent: unknown) => {
        if (cancelled) return;
        lastSocketPacketAtRef.current = Date.now();
        const evt = unwrapChatSocketPayload(rawEvent);
        if (evt.sessionId && evt.sessionId !== activeSessionIdRef.current) {
          return;
        }
        const target = classifyTypingEvent(evt, isHumanHandlingRef.current);
        if (target === 'ignore') {
          return;
        }
        clearPendingWatchdogTimer(true);
        if (target === 'ai') {
          clearAiTypingTimer();
          if (evt.isTyping) {
            setAiTypingActive(true);
            setAiStageLabel(normalizeStageLabel(evt.stageLabel));
            aiTypingTimeoutRef.current = window.setTimeout(() => {
              setAiTypingActive(false);
              setAiStageLabel(null);
            }, 15_000);
          } else {
            setAiTypingActive(false);
            setAiStageLabel(null);
          }
          return;
        }
        clearTypingTimer();
        if (evt.isTyping) {
          setAgentTyping({
            active: true,
            name: evt.senderName ?? assignedAgentNameRef.current ?? null,
          });
          agentTypingTimeoutRef.current = window.setTimeout(() => {
            setAgentTyping({ active: false, name: null });
          }, 6000);
        } else {
          setAgentTyping({ active: false, name: null });
        }
      });

      socket.on(CHAT_SOCKET_EVENTS.STREAM, (rawEvent: unknown) => {
        if (cancelled) return;
        lastSocketPacketAtRef.current = Date.now();
        const evt = unwrapChatSocketPayload(rawEvent);
        const chunk = parseChatStreamChunk(evt);
        if (!chunk) {
          return;
        }
        const currentSessionId = activeSessionIdRef.current;
        if (!currentSessionId || chunk.sessionId !== currentSessionId) {
          return;
        }
        clearPendingWatchdogTimer(true);
        if (chunk.stageLabel) {
          setAiStageLabel(chunk.stageLabel);
        }
        if (chunk.accumulatedText.trim().length > 0) {
          clearAiTypingTimer();
          setAiTypingActive(false);
        }
        setStreamTracker((prev) =>
          applyChatStreamChunk(prev, chunk, currentSessionId),
        );
      });

      socket.on(CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED, (rawEvent: unknown) => {
        if (cancelled) return;
        lastSocketPacketAtRef.current = Date.now();
        const evt = unwrapChatSocketPayload(rawEvent);
        if (evt.sessionId && evt.sessionId !== activeSessionIdRef.current) {
          return;
        }
        clearPendingWatchdogTimer(true);
        setStatusNotice(null);
        if (evt.session) {
          setActiveSession(evt.session);
          updateSessionInList(evt.session);
        } else {
          patchSessionState(activeSessionId, {
            status: ChatSessionStatus.ESCALATED_TO_HUMAN,
            aiMuted: evt.aiMuted ?? false,
            customerCanResumeAi: evt.customerCanResumeAi ?? true,
            ...(typeof evt.handoverLockedOneWay === 'boolean'
              ? { handoverLockedOneWay: evt.handoverLockedOneWay }
              : {}),
            ...(evt.handoverLockReason
              ? { handoverLockReason: evt.handoverLockReason }
              : {}),
            ...(evt.reason ? { escalationReason: evt.reason } : {}),
            ...(evt.priorityTier ? { priorityTier: evt.priorityTier } : {}),
            ...(typeof evt.priorityScore === 'number'
              ? { priorityScore: evt.priorityScore }
              : {}),
            ...(evt.slaDueAt ? { slaDueAt: evt.slaDueAt } : {}),
            ...(evt.complaintCategory
              ? { complaintCategory: evt.complaintCategory }
              : {}),
            ...(evt.handoverSummary
              ? { handoverSummary: evt.handoverSummary }
              : {}),
            ...(evt.verifiedOrderContext
              ? { verifiedOrderContext: evt.verifiedOrderContext }
              : {}),
            ...(evt.customerOrderProfile
              ? { customerOrderProfile: evt.customerOrderProfile }
              : {}),
            ...(evt.legitimacyVerdict
              ? { legitimacyVerdict: evt.legitimacyVerdict }
              : {}),
            ...(evt.handoverIntentTrigger
              ? { handoverIntentTrigger: evt.handoverIntentTrigger }
              : {}),
          });
        }
        if (evt.messageRaw) {
          const normalized = normalizeChatMessage(
            evt.messageRaw,
            catalogBySlugRef.current,
            catalogByIdRef.current,
          );
          if (normalized) {
            setMessages((prev) => upsertChatMessage(prev, normalized));
          }
        }
        if (!evt.handoverSummary && !evt.session?.handoverSummary) {
          void loadSessionDetail(activeSessionId, { silent: true });
        }
      });

      socket.on(CHAT_SOCKET_EVENTS.HANDOVER_TAKEN, (rawEvent: unknown) => {
        if (cancelled) return;
        lastSocketPacketAtRef.current = Date.now();
        const evt = unwrapChatSocketPayload(rawEvent);
        if (evt.sessionId && evt.sessionId !== activeSessionIdRef.current) {
          return;
        }
        clearPendingWatchdogTimer(true);
        setStatusNotice(null);
        patchSessionState(activeSessionId, {
          status: ChatSessionStatus.AGENT_HANDLING,
          aiMuted: true,
          customerCanResumeAi: false,
          ...(evt.assignedAgentName
            ? { assignedAgentName: evt.assignedAgentName }
            : {}),
        });
      });

      const handleHandoverReleasedEvent = (rawEvent: unknown) => {
        if (cancelled) return;
        lastSocketPacketAtRef.current = Date.now();
        const evt = unwrapChatSocketPayload(rawEvent);
        if (evt.sessionId && evt.sessionId !== activeSessionIdRef.current) {
          return;
        }
        clearPendingWatchdogTimer(true);
        clearTypingTimer();
        setAgentTyping({ active: false, name: null });
        if (evt.session) {
          setActiveSession(evt.session);
          updateSessionInList(evt.session);
        } else {
          patchSessionState(activeSessionId, {
            status: ChatSessionStatus.ACTIVE,
            aiMuted: false,
            customerCanResumeAi: false,
            handoverLockedOneWay: false,
          });
        }
        if (evt.messageRaw) {
          const normalized = normalizeChatMessage(
            evt.messageRaw,
            catalogBySlugRef.current,
            catalogByIdRef.current,
          );
          if (normalized) {
            setMessages((prev) => upsertChatMessage(prev, normalized));
          }
        }
        setStatusNotice(
          `Đã kết nối lại với ${BRAND_IDENTITY.aiAssistantName} — sẵn sàng đồng hành tiếp cùng quý khách.`,
        );
      };

      socket.on(
        CHAT_SOCKET_EVENTS.HANDOVER_RELEASED,
        handleHandoverReleasedEvent,
      );
      socket.on('chat:session:resumed-ai', handleHandoverReleasedEvent);

      socket.on(CHAT_SOCKET_EVENTS.SESSION_CLOSED, (rawEvent: unknown) => {
        if (cancelled) return;
        lastSocketPacketAtRef.current = Date.now();
        const evt = unwrapChatSocketPayload(rawEvent);
        if (evt.sessionId && evt.sessionId !== activeSessionIdRef.current) {
          return;
        }
        clearPendingWatchdogTimer(true);
        clearTypingTimer();
        clearAiTypingTimer();
        setAgentTyping({ active: false, name: null });
        setAiTypingActive(false);
        setAiStageLabel(null);
        setStreamTracker(resetChatStreamTracker());
        if (evt.session) {
          setActiveSession(evt.session);
          updateSessionInList(evt.session);
        } else {
          patchSessionState(activeSessionId, {
            status: evt.status ?? ChatSessionStatus.RESOLVED,
            aiMuted: true,
            ...(evt.compensationResult
              ? { compensationResult: evt.compensationResult }
              : {}),
          });
        }
        if (evt.messageRaw) {
          const normalized = normalizeChatMessage(
            evt.messageRaw,
            catalogBySlugRef.current,
            catalogByIdRef.current,
          );
          if (normalized) {
            setMessages((prev) => upsertChatMessage(prev, normalized));
          }
        }
        if (!evt.compensationResult && !evt.session?.compensationResult) {
          void loadSessionDetail(activeSessionId, { silent: true });
        }
      });
    } catch {
      setSocketConnected(false);
    }

    return () => {
      cancelled = true;
      clearPendingWatchdogTimer(false);
      clearTypingTimer();
      clearAiTypingTimer();
      if (userTypingStopTimerRef.current !== null) {
        window.clearTimeout(userTypingStopTimerRef.current);
        userTypingStopTimerRef.current = null;
      }
      if (socketRef.current) {
        socketRef.current.disconnect();
        socketRef.current = null;
      }
      setSocketConnected(false);
      setAgentTyping({ active: false, name: null });
      setAiTypingActive(false);
      setAiStageLabel(null);
      setStreamTracker(resetChatStreamTracker());
    };
  }, [
    open,
    activeSessionId,
    authKey,
    clearPendingWatchdogTimer,
    patchSessionState,
    loadSessionDetail,
    updateSessionInList,
  ]);

  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const syncVisibility = () => {
      setDocVisibilityState(document.visibilityState);
    };
    syncVisibility();
    if (!open) return undefined;
    document.addEventListener('visibilitychange', syncVisibility);
    return () => {
      document.removeEventListener('visibilitychange', syncVisibility);
    };
  }, [open]);

  // Socket-aware fallback sync:
  // - While Socket.io is LIVE (`socketConnected === true`): ZERO repeating HTTP polling!
  //   Arms at most 1 single-shot `window.setTimeout(..., CHAT_PENDING_RESPONSE_WATCHDOG_MS)` (25s)
  //   ONLY while actively waiting for a pending reply, cleared immediately on any Socket.io event
  //   or drawer close/unmount.
  // - Falls back to gentle >= 25_000 ms recovery sync ONLY when genuinely disconnected (`!socketConnected`)
  //   while the drawer is open and `document.visibilityState === 'visible'`.
  const waitingForPendingReply = useMemo(
    () =>
      isWaitingForPendingChatReply({
        sending,
        uploadingAttachment,
        aiTypingActive,
        hasActiveIncompleteStream: Boolean(
          streamTracker.active && !streamTracker.active.done,
        ),
        isClosed,
        messages,
      }),
    [
      aiTypingActive,
      isClosed,
      messages,
      sending,
      streamTracker.active,
      uploadingAttachment,
    ],
  );

  const pendingTurnKey = useMemo(() => {
    if (!activeSessionId || !waitingForPendingReply) {
      return null;
    }
    return pendingTurnSeq > 0
      ? `${activeSessionId}:op:${pendingTurnSeq}`
      : `${activeSessionId}:hydrated:${lastUserMsgId ?? 'init'}`;
  }, [activeSessionId, lastUserMsgId, pendingTurnSeq, waitingForPendingReply]);

  useEffect(() => {
    pendingTurnKeyRef.current = pendingTurnKey;
  }, [pendingTurnKey]);

  useEffect(() => {
    if (pendingWatchdogTimerRef.current !== null) {
      window.clearTimeout(pendingWatchdogTimerRef.current);
      pendingWatchdogTimerRef.current = null;
    }
    if (disconnectedRecoveryTimerRef.current !== null) {
      window.clearTimeout(disconnectedRecoveryTimerRef.current);
      disconnectedRecoveryTimerRef.current = null;
    }

    const watchdogAlreadyFiredForTurn = Boolean(
      pendingTurnKey && watchdogConsumedTurnKey === pendingTurnKey,
    );
    const nowMs = Date.now();
    const lastSocketPacketAgeMs =
      lastSocketPacketAtRef.current > 0
        ? Math.max(0, nowMs - lastSocketPacketAtRef.current)
        : 0;

    const plan = resolveChatFallbackSyncPlan({
      open,
      sessionId: activeSessionId,
      socketConnected,
      waitingForPendingReply,
      lastSocketPacketAgeMs,
      visibilityState: docVisibilityState,
      watchdogAlreadyFiredForTurn,
    });

    if (plan.mode === 'none' || !activeSessionId || plan.delayMs === null) {
      return undefined;
    }

    let cancelled = false;

    if (plan.mode === 'single_shot_watchdog') {
      const turnKeyAtArm = pendingTurnKey;
      const targetSessionId = activeSessionId;
      pendingWatchdogTimerRef.current = window.setTimeout(() => {
        pendingWatchdogTimerRef.current = null;
        if (cancelled) return;
        if (turnKeyAtArm) {
          setWatchdogConsumedTurnKey(turnKeyAtArm);
        }
        const currentVisibility =
          typeof document !== 'undefined'
            ? document.visibilityState
            : 'visible';
        if (
          !shouldRunPendingResponseWatchdogTick({
            socketConnected: true,
            isWaitingForReplyOrAgent: true,
            lastSocketPacketAtMs: lastSocketPacketAtRef.current,
            nowMs: Date.now(),
            visibilityState: currentVisibility,
          }) &&
          lastSocketPacketAtRef.current > 0 &&
          Date.now() - lastSocketPacketAtRef.current <
            CHAT_PENDING_RESPONSE_WATCHDOG_MS - 250
        ) {
          return;
        }
        if (currentVisibility !== 'visible' || !openRef.current) {
          return;
        }
        void loadSessionDetail(targetSessionId, { silent: true });
      }, plan.delayMs);

      return () => {
        cancelled = true;
        if (pendingWatchdogTimerRef.current !== null) {
          window.clearTimeout(pendingWatchdogTimerRef.current);
          pendingWatchdogTimerRef.current = null;
        }
      };
    }

    const targetSessionId = activeSessionId;
    const recoveryDelayMs = Math.max(
      CHAT_DISCONNECTED_RECOVERY_SYNC_MS,
      plan.delayMs,
    );
    const scheduleDisconnectedRecovery = () => {
      if (cancelled) return;
      disconnectedRecoveryTimerRef.current = window.setTimeout(async () => {
        disconnectedRecoveryTimerRef.current = null;
        if (cancelled) return;
        const currentVisibility =
          typeof document !== 'undefined'
            ? document.visibilityState
            : 'visible';
        if (currentVisibility === 'visible' && openRef.current) {
          await loadSessionDetail(targetSessionId, { silent: true });
        }
        if (!cancelled) {
          scheduleDisconnectedRecovery();
        }
      }, recoveryDelayMs);
    };
    scheduleDisconnectedRecovery();

    return () => {
      cancelled = true;
      if (disconnectedRecoveryTimerRef.current !== null) {
        window.clearTimeout(disconnectedRecoveryTimerRef.current);
        disconnectedRecoveryTimerRef.current = null;
      }
    };
  }, [
    activeSessionId,
    docVisibilityState,
    loadSessionDetail,
    open,
    pendingTurnKey,
    socketConnected,
    waitingForPendingReply,
    watchdogConsumedTurnKey,
  ]);

  const emitCustomerTyping = useCallback(
    (isTyping: boolean) => {
      const socket = socketRef.current;
      const sid = activeSessionIdRef.current;
      if (!socket || !socket.connected || !sid) return;
      if (!isHumanHandling && !isEscalated) return;

      socket.emit(CHAT_SOCKET_EVENTS.TYPING, {
        sessionId: sid,
        senderType: ChatSenderType.USER,
        senderName: customerDisplayName ?? 'Khách hàng',
        isTyping,
      });
    },
    [customerDisplayName, isEscalated, isHumanHandling],
  );

  const handleInputChange = useCallback(
    (nextValue: string) => {
      setInputValue(nextValue);

      if (!isHumanHandling && !isEscalated) return;
      const now = Date.now();
      if (nextValue.trim().length > 0) {
        if (now - lastUserTypingEmitRef.current > 2400) {
          lastUserTypingEmitRef.current = now;
          emitCustomerTyping(true);
        }
        if (userTypingStopTimerRef.current !== null) {
          window.clearTimeout(userTypingStopTimerRef.current);
        }
        userTypingStopTimerRef.current = window.setTimeout(() => {
          emitCustomerTyping(false);
        }, 2000);
      } else {
        if (userTypingStopTimerRef.current !== null) {
          window.clearTimeout(userTypingStopTimerRef.current);
          userTypingStopTimerRef.current = null;
        }
        emitCustomerTyping(false);
      }
    },
    [emitCustomerTyping, isEscalated, isHumanHandling],
  );

  const handleCreateNewSession = useCallback(async () => {
    if (creatingSession) return;
    setCreatingSession(true);
    setStatusNotice(null);
    setExpandedDislikeMsgId(null);
    setSuggestionsExpanded(false);
    setAttachTrayOpen(false);
    setAttachError(null);
    setComplaintFunnelOpen(false);
    setComplaintError(null);
    setComplaintNote('');
    setCopiedVoucherCode(null);
    setOtpPanelOpen(false);
    setOtpError(null);
    setConfirmDeleteSessionId(null);
    setFailedPromptsByMsgId({});

    const res = await createStorefrontChatSession();
    setCreatingSession(false);

    if (res.ok && res.data) {
      const created = extractSingleSession(res.data);
      if (created) {
        setActiveSession(created);
        setActiveSessionId(created.id);
        saveActiveChatSessionId(created.id);
        updateSessionInList(created);
        setMessages([createWelcomeMessage()]);
        setInputValue('');
        setSessionsPanelOpen(false);
        return;
      }
    } else {
      const abuseErr = extractChatAbuseError(res);
      if (abuseErr) {
        applyAbuseError(abuseErr, activeSessionIdRef.current);
        setStatusNotice(abuseErr.message);
        setSessionsPanelOpen(false);
        return;
      }
    }

    // Fallback: clear pointer so next message creates a fresh server session
    setActiveSession(null);
    setActiveSessionId(null);
    saveActiveChatSessionId(null);
    setMessages([createWelcomeMessage()]);
    setInputValue('');
    setSessionsPanelOpen(false);
  }, [applyAbuseError, creatingSession, updateSessionInList]);

  const handleSelectSession = useCallback(
    async (sessionId: string) => {
      setSessionsPanelOpen(false);
      setStatusNotice(null);
      setExpandedDislikeMsgId(null);
      setSuggestionsExpanded(false);
      setAttachTrayOpen(false);
      setAttachError(null);
      setComplaintFunnelOpen(false);
      setComplaintError(null);
      setCopiedVoucherCode(null);
      setOtpPanelOpen(false);
      setOtpError(null);
      setConfirmDeleteSessionId(null);
      setFailedPromptsByMsgId({});
      if (sessionId === activeSessionIdRef.current) return;
      await loadSessionDetail(sessionId);
    },
    [loadSessionDetail],
  );

  const handleDeleteSession = useCallback(
    async (sessionId: string) => {
      if (deletingSessionId) return;
      setDeletingSessionId(sessionId);
      setConfirmDeleteSessionId(null);
      const res = await deleteStorefrontChatSession(sessionId);
      setDeletingSessionId(null);
      if (!res.ok) return;

      const remaining = sessions.filter((s) => s.id !== sessionId);
      setSessions(remaining);

      if (activeSessionIdRef.current === sessionId) {
        setStatusNotice(null);
        setExpandedDislikeMsgId(null);
        setSuggestionsExpanded(false);
        setFailedPromptsByMsgId({});
        if (remaining.length > 0) {
          const nextSession = remaining[0];
          setActiveSession(nextSession);
          await loadSessionDetail(nextSession.id);
        } else {
          setActiveSessionId(null);
          setActiveSession(null);
          saveActiveChatSessionId(null);
          setMessages([createWelcomeMessage()]);
        }
      }
    },
    [deletingSessionId, loadSessionDetail, sessions],
  );

  const ensureServerSessionId = useCallback(
    async (
      titleHint?: string,
      orderCodeHint?: string,
    ): Promise<string | null> => {
      lastEnsureAbuseErrorRef.current = null;
      if (activeSessionIdRef.current) {
        return activeSessionIdRef.current;
      }
      const createRes = await createStorefrontChatSession(
        titleHint || orderCodeHint
          ? {
              ...(titleHint ? { title: titleHint.slice(0, 80) } : {}),
              ...(orderCodeHint ? { attributedOrderCode: orderCodeHint } : {}),
            }
          : undefined,
      );
      if (!createRes.ok || !createRes.data) {
        const abuseErr = extractChatAbuseError(createRes);
        if (abuseErr) {
          lastEnsureAbuseErrorRef.current = abuseErr;
          applyAbuseError(abuseErr, activeSessionIdRef.current);
        }
        return null;
      }
      const created = extractSingleSession(createRes.data);
      if (!created) return null;
      setActiveSession(created);
      setActiveSessionId(created.id);
      activeSessionIdRef.current = created.id;
      saveActiveChatSessionId(created.id);
      updateSessionInList(created);
      return created.id;
    },
    [applyAbuseError, updateSessionInList],
  );

  const openGuestOtpPanel = useCallback(
    (opts?: {
      prefillOrderCode?: string | null;
      reason?: string | null;
      resetToStep1?: boolean;
    }) => {
      if (isAuthenticated) return;
      setSessionsPanelOpen(false);
      setOtpPanelOpen(true);
      setOtpError(null);
      if (opts?.reason !== undefined) {
        setOtpPromptReason(opts.reason);
      }
      if (opts?.prefillOrderCode?.trim()) {
        setOtpOrderCode(opts.prefillOrderCode.trim().toUpperCase());
      }
      if (opts?.resetToStep1) {
        setOtpStep('request');
        setOtpCode('');
        setOtpInfo(null);
      }
    },
    [isAuthenticated],
  );

  const handleSendMessage = useCallback(
    async (
      rawText: string,
      opts?: {
        complaintCategory?: ChatComplaintCategory;
        orderCode?: string;
        explicitProductAction?: boolean;
      },
    ) => {
      const trimmed = rawText.trim();
      if (!trimmed || sending || isClosed || abuseBannerUi.disableComposer) {
        return;
      }

      if (userTypingStopTimerRef.current !== null) {
        window.clearTimeout(userTypingStopTimerRef.current);
        userTypingStopTimerRef.current = null;
      }
      emitCustomerTyping(false);

      const optimisticUserMsg: UiChatMessage = {
        id: nextLocalMsgId('optimistic-usr'),
        senderType: ChatSenderType.USER,
        content: trimmed,
        createdAt: new Date().toISOString(),
        isOptimistic: true,
      };

      setMessages((prev) => [...prev, optimisticUserMsg]);
      setInputValue('');
      setSuggestionsExpanded(false);
      setComplaintFunnelOpen(false);
      pendingTurnSeqRef.current += 1;
      setPendingTurnSeq(pendingTurnSeqRef.current);
      lastSocketPacketAtRef.current = Date.now();
      setSending(true);
      setAiTypingActive(false);
      setAiStageLabel(null);
      setStatusNotice(null);

      const detectedOrderHint =
        opts?.orderCode?.trim().toUpperCase() ||
        extractOrderCodeHint(trimmed) ||
        undefined;
      const targetSessionId = await ensureServerSessionId(
        trimmed,
        detectedOrderHint,
      );
      if (!targetSessionId) {
        const ensureAbuseErr = lastEnsureAbuseErrorRef.current;
        if (ensureAbuseErr) {
          setMessages((prev) =>
            prev.filter((m) => m.id !== optimisticUserMsg.id),
          );
          setStatusNotice(ensureAbuseErr.message);
          setSending(false);
          return;
        }
        const errId = nextLocalMsgId('err');
        setFailedPromptsByMsgId((prev) => ({ ...prev, [errId]: trimmed }));
        setMessages((prev) => [
          ...prev,
          {
            id: errId,
            senderType: ChatSenderType.AI_ASSISTANT,
            content:
              'Không thể khởi tạo phiên trò chuyện mới. Quý khách vui lòng thử lại sau giây lát.',
            createdAt: new Date().toISOString(),
            isError: true,
          },
        ]);
        setSending(false);
        return;
      }

      const activeGuestOrderScope = !isAuthenticated
        ? loadVerifiedGuestOrderScope(targetSessionId)
        : null;
      if (!isAuthenticated && !activeGuestOrderScope && verifiedOrderScope) {
        setVerifiedOrderScope(null);
      }

      const effectiveOrderCode =
        detectedOrderHint ?? activeGuestOrderScope?.orderCode ?? undefined;
      const currentProfile = loadSharedBodyProfile();
      setBodyProfile(currentProfile);
      const savedBodyProfileRecord = currentProfile
        ? {
            heightCm: currentProfile.heightCm,
            weightKg: currentProfile.weightKg,
            fitPreference: currentProfile.fitPreference,
            ...(currentProfile.bustCm ? { bustCm: currentProfile.bustCm } : {}),
            ...(currentProfile.waistCm
              ? { waistCm: currentProfile.waistCm }
              : {}),
            ...(currentProfile.hipCm ? { hipCm: currentProfile.hipCm } : {}),
          }
        : null;
      const allowAmbientViewingProduct = shouldSendAmbientViewingProduct(
        trimmed,
        opts?.explicitProductAction,
      );
      const ambientViewingProduct = allowAmbientViewingProduct
        ? resolveAmbientViewingProductFromPathname(
            typeof window !== 'undefined' ? window.location.pathname : null,
            catalogBySlugRef.current,
          )
        : null;
      const messagePayload = buildStorefrontChatMessagePayload({
        message: trimmed,
        savedBodyProfile: savedBodyProfileRecord,
        ambientViewingProduct,
        explicitProductAction: opts?.explicitProductAction,
        guestOrderToken: activeGuestOrderScope?.guestOrderToken ?? null,
        ...(opts?.complaintCategory
          ? { complaintCategory: opts.complaintCategory }
          : {}),
        ...(effectiveOrderCode ? { orderCode: effectiveOrderCode } : {}),
      });
      const res = await sendStorefrontChatMessage(
        targetSessionId,
        messagePayload,
      );

      if (res.ok && res.data) {
        const parsed = extractSendMessageResult(
          res.data,
          catalogBySlugRef.current,
          catalogByIdRef.current,
        );

        if (parsed.abuseStrikeSnapshot) {
          setEphemeralAbuseSnapshot(parsed.abuseStrikeSnapshot);
          setAbuseClockMs(Date.now());
        }

        if (parsed.session) {
          setActiveSession(parsed.session);
          updateSessionInList(parsed.session);
        } else {
          patchSessionState(targetSessionId, {
            lastMessageAt: new Date().toISOString(),
            lastMessagePreview: trimmed.slice(0, 120),
            ...(parsed.status ? { status: parsed.status } : {}),
            ...(parsed.aiMuted ? { aiMuted: true } : {}),
            ...(parsed.erpReceiptCrossCheck
              ? { erpReceiptCrossCheck: parsed.erpReceiptCrossCheck }
              : {}),
            ...(parsed.abuseStrikeSnapshot
              ? { abuseStrikeSnapshot: parsed.abuseStrikeSnapshot }
              : {}),
            ...(parsed.receiptVerificationSummary
              ? { receiptVerificationSummary: parsed.receiptVerificationSummary }
              : {}),
            ...(typeof parsed.evidenceClarificationTurns === 'number'
              ? {
                  evidenceClarificationTurns: parsed.evidenceClarificationTurns,
                }
              : {}),
            ...(parsed.receiptVerificationOutcome
              ? { receiptVerificationOutcome: parsed.receiptVerificationOutcome }
              : {}),
            ...(parsed.abuseRestrictionLevel
              ? { abuseRestrictionLevel: parsed.abuseRestrictionLevel }
              : {}),
            ...(parsed.abuseCooldownUntil !== undefined &&
            parsed.abuseCooldownUntil !== null
              ? { abuseCooldownUntil: parsed.abuseCooldownUntil }
              : {}),
            ...(parsed.verifiedOrderContext
              ? { verifiedOrderContext: parsed.verifiedOrderContext }
              : {}),
            ...(parsed.customerOrderProfile
              ? { customerOrderProfile: parsed.customerOrderProfile }
              : {}),
            ...(parsed.legitimacyVerdict
              ? { legitimacyVerdict: parsed.legitimacyVerdict }
              : {}),
            ...(typeof parsed.customerCanResumeAi === 'boolean'
              ? { customerCanResumeAi: parsed.customerCanResumeAi }
              : {}),
            ...(parsed.handoverIntentTrigger
              ? { handoverIntentTrigger: parsed.handoverIntentTrigger }
              : {}),
          });
        }

        if (parsed.userMessage) {
          setMessages((prev) => upsertChatMessage(prev, parsed.userMessage!));
        }

        if (parsed.assistantMessage) {
          setAiTypingActive(false);
          setAiStageLabel(null);
          setStreamTracker((prev) =>
            reconcileStreamOnPersistedMessage(prev, parsed.assistantMessage),
          );
          setMessages((prev) =>
            upsertChatMessage(prev, parsed.assistantMessage!),
          );
        } else {
          setAiTypingActive(false);
          setAiStageLabel(null);
        }

        if (parsed.autoEscalated && !parsed.session) {
          patchSessionState(targetSessionId, {
            status: ChatSessionStatus.ESCALATED_TO_HUMAN,
            aiMuted: parsed.aiMuted,
            customerCanResumeAi: parsed.customerCanResumeAi ?? !parsed.aiMuted,
          });
        }

        if (parsed.erpReceiptCrossCheck) {
          void loadSessionDetail(targetSessionId, { silent: true });
        }

        if (
          parsed.requiresOrderVerification &&
          !isAuthenticated &&
          !activeGuestOrderScope
        ) {
          const hintedOrder = extractOrderCodeHint(trimmed);
          openGuestOtpPanel({
            prefillOrderCode: hintedOrder,
            reason:
              'Xác thực OTP 6 số ngay tại khung chat để tra cứu và đối soát thanh toán đơn hàng (không cần đăng ký tài khoản).',
          });
        }
      } else {
        const abuseErr = extractChatAbuseError(res);
        setAiTypingActive(false);
        setAiStageLabel(null);
        setStreamTracker(resetChatStreamTracker());
        if (abuseErr) {
          applyAbuseError(abuseErr, targetSessionId);
          setMessages((prev) =>
            prev.filter((m) => m.id !== optimisticUserMsg.id),
          );
          setStatusNotice(abuseErr.message);
          setSending(false);
          return;
        }

        const fallbackError =
          res.status === 429
            ? 'Quý khách đang gửi tin nhắn khá nhanh. Vui lòng chờ vài giây rồi thử lại để TryVibe AI phục vụ chu đáo nhất.'
            : formatStorefrontChatClientError(res.error?.message, {
                status: res.status,
                code: res.error?.code,
                fallback: `${BRAND_IDENTITY.aiAssistantName} đang tạm đồng bộ dữ liệu cửa hàng và chính sách. Quý khách vui lòng thử lại sau giây lát.`,
              });

        const errId = nextLocalMsgId('err');
        setFailedPromptsByMsgId((prev) => ({ ...prev, [errId]: trimmed }));
        setMessages((prev) => [
          ...prev,
          {
            id: errId,
            senderType: ChatSenderType.AI_ASSISTANT,
            content: fallbackError,
            createdAt: new Date().toISOString(),
            isError: true,
          },
        ]);
      }

      setSending(false);
    },
    [
      abuseBannerUi.disableComposer,
      applyAbuseError,
      emitCustomerTyping,
      ensureServerSessionId,
      isAuthenticated,
      isClosed,
      loadSessionDetail,
      nextLocalMsgId,
      openGuestOtpPanel,
      patchSessionState,
      sending,
      updateSessionInList,
      verifiedOrderScope,
    ],
  );

  // Forward optional initialPrompt passed via OPEN_STYLIST_CHAT_EVENT
  useEffect(() => {
    const trimmedPrompt = initialPrompt?.trim() ?? '';
    if (!open || !trimmedPrompt) {
      if (!trimmedPrompt) {
        lastConsumedPromptRef.current = null;
      }
      return;
    }
    if (loadingSessions || loadingDetail || sending || isClosed) return;
    if (lastConsumedPromptRef.current === trimmedPrompt) return;

    lastConsumedPromptRef.current = trimmedPrompt;
    onConsumeInitialPrompt?.();
    const isExplicitPdpProductAction =
      typeof window !== 'undefined' &&
      /^\/san-pham\/[^/?#]+/i.test(window.location.pathname) &&
      !/\b(?:ORD|TX|RMA)-[A-Z0-9-]{3,}/i.test(trimmedPrompt);
    void handleSendMessage(trimmedPrompt, {
      explicitProductAction: isExplicitPdpProductAction,
    });
  }, [
    handleSendMessage,
    initialPrompt,
    isClosed,
    loadingDetail,
    loadingSessions,
    onConsumeInitialPrompt,
    open,
    sending,
  ]);

  const handleSendGuestOtp = useCallback(async () => {
    if (otpSending || otpResendCooldownSec > 0) return;
    const normalizedOrderCode = otpOrderCode.trim().toUpperCase();
    const trimmedContact = otpContact.trim();
    if (normalizedOrderCode.length < 4) {
      setOtpError('Vui lòng nhập mã đơn hàng hợp lệ (ví dụ: ORD-2026-000123).');
      return;
    }
    if (trimmedContact.length < 5) {
      setOtpError('Vui lòng nhập email hoặc số điện thoại đã dùng khi đặt hàng.');
      return;
    }

    setOtpSending(true);
    setOtpError(null);
    setOtpInfo(null);

    const targetSessionId = await ensureServerSessionId(
      `Xác thực đơn hàng ${normalizedOrderCode}`,
    );
    if (!targetSessionId) {
      setOtpSending(false);
      setOtpError(
        'Không thể khởi tạo phiên chat để gửi mã OTP. Vui lòng thử lại sau giây lát.',
      );
      return;
    }

    const res = await sendGuestOrderOtp({
      sessionId: targetSessionId,
      orderCode: normalizedOrderCode,
      contact: trimmedContact,
    });
    setOtpSending(false);

    if (res.ok && res.data?.sent) {
      setOtpOrderCode(res.data.orderCode || normalizedOrderCode);
      setOtpMaskedEmail(res.data.maskedEmail);
      setOtpStep('verify');
      setOtpCode('');
      setOtpResendCooldownSec(60);
      setOtpInfo(
        `Đã gửi mã OTP 6 số tới ${res.data.maskedEmail}. Mã có hiệu lực trong ${Math.max(1, Math.round((res.data.expiresInSeconds || 300) / 60))} phút.`,
      );
      return;
    }

    const retryAfterRaw = Number(res.error?.details?.retryAfterSeconds);
    if (res.status === 429 && Number.isFinite(retryAfterRaw) && retryAfterRaw > 0) {
      setOtpResendCooldownSec(Math.min(180, Math.round(retryAfterRaw)));
    }
    setOtpError(
      formatStorefrontChatClientError(res.error?.message, {
        status: res.status,
        code: res.error?.code,
        fallback:
          'Không thể gửi mã OTP cho đơn hàng này. Vui lòng kiểm tra lại thông tin.',
      }),
    );
  }, [
    ensureServerSessionId,
    otpContact,
    otpOrderCode,
    otpResendCooldownSec,
    otpSending,
  ]);

  const handleVerifyGuestOtp = useCallback(async () => {
    if (otpVerifying) return;
    const normalizedOrderCode = otpOrderCode.trim().toUpperCase();
    const cleanedOtp = otpCode.replace(/\D/g, '').slice(0, 6);
    if (!/^\d{6}$/.test(cleanedOtp)) {
      setOtpError('Vui lòng nhập đủ 6 chữ số mã OTP đã gửi về email.');
      return;
    }
    const targetSessionId = activeSessionIdRef.current;
    if (!targetSessionId) {
      setOtpError('Phiên trò chuyện chưa sẵn sàng. Vui lòng gửi lại mã OTP.');
      return;
    }

    setOtpVerifying(true);
    setOtpError(null);

    const res = await verifyGuestOrderOtp({
      sessionId: targetSessionId,
      orderCode: normalizedOrderCode,
      otp: cleanedOtp,
    });
    setOtpVerifying(false);

    if (res.ok && res.data?.verified && res.data.guestOrderToken) {
      const scope: VerifiedGuestOrderScope = {
        guestOrderToken: res.data.guestOrderToken,
        orderCode: (res.data.orderCode || normalizedOrderCode).toUpperCase(),
        maskedEmail: res.data.maskedEmail || otpMaskedEmail || '',
        expiresAt: res.data.expiresAt,
      };
      saveVerifiedGuestOrderScope(targetSessionId, scope);
      setVerifiedOrderScope(scope);
      setVerifiedClockMs(Date.now());
      setAttachOrderCode(scope.orderCode);
      setAttachError(null);
      setOtpPanelOpen(false);
      setOtpStep('request');
      setOtpCode('');
      setOtpError(null);
      setOtpInfo(null);
      setOtpPromptReason(null);
      setStatusNotice(
        `Đã xác thực đơn hàng ${scope.orderCode}. Quý khách có thể hỏi đối soát thanh toán hoặc gửi biên lai ngay.`,
      );
      return;
    }

    setOtpError(
      formatStorefrontChatClientError(res.error?.message, {
        status: res.status,
        code: res.error?.code,
        fallback:
          'Mã OTP không chính xác hoặc đã hết hạn. Vui lòng thử lại.',
      }),
    );
  }, [otpCode, otpMaskedEmail, otpOrderCode, otpVerifying]);

  const handleResetVerifiedOrder = useCallback(() => {
    clearVerifiedGuestOrderScope(activeSessionIdRef.current);
    setVerifiedOrderScope(null);
    setOtpMaskedEmail(null);
    setOtpCode('');
    setOtpInfo(null);
    setOtpError(null);
    setOtpStep('request');
    setOtpPanelOpen(true);
  }, []);

  const handleSelectAttachmentFile = useCallback((file: File | null) => {
    setAttachError(null);
    if (!file) {
      setAttachFile(null);
      return;
    }
    const validType =
      ALLOWED_ATTACHMENT_MIME_TYPES.has(file.type.toLowerCase()) ||
      (!file.type && ALLOWED_ATTACHMENT_EXT_RE.test(file.name));
    if (!validType) {
      setAttachFile(null);
      setAttachError(
        'Chỉ hỗ trợ tệp ảnh định dạng JPEG, PNG hoặc WebP.',
      );
      return;
    }
    if (file.size <= 0 || file.size > MAX_CHAT_ATTACHMENT_BYTES) {
      setAttachFile(null);
      setAttachError(
        'Ảnh đính kèm phải có dung lượng tối đa 5MB.',
      );
      return;
    }
    setAttachFile(file);
  }, []);

  const handleUploadAttachment = useCallback(async () => {
    if (uploadingAttachment || isClosed || abuseBannerUi.disableUpload) return;
    if (!attachFile) {
      setAttachError(
        'Vui lòng chọn ảnh hóa đơn, lịch sử chuyển khoản hoặc ảnh sản phẩm để tải lên.',
      );
      return;
    }

    const currentSessionId = activeSessionIdRef.current;
    const activeGuestScope = !isAuthenticated
      ? loadVerifiedGuestOrderScope(currentSessionId)
      : null;
    if (!isAuthenticated && !activeGuestScope && verifiedOrderScope) {
      setVerifiedOrderScope(null);
    }

    if (
      !isAuthenticated &&
      attachType === ChatAttachmentType.BANK_RECEIPT &&
      !activeGuestScope
    ) {
      setAttachError(
        'Khách vãng lai cần xác thực OTP đơn hàng trước khi gửi biên lai chuyển khoản.',
      );
      openGuestOtpPanel({
        prefillOrderCode: attachOrderCode.trim() || undefined,
        reason:
          'Vui lòng xác thực OTP đơn hàng để gắn biên lai chuyển khoản đúng chủ đơn.',
      });
      return;
    }

    pendingTurnSeqRef.current += 1;
    setPendingTurnSeq(pendingTurnSeqRef.current);
    lastSocketPacketAtRef.current = Date.now();
    setUploadingAttachment(true);
    setAttachError(null);
    setStatusNotice(null);

    const effectiveOrderCode =
      attachOrderCode.trim().toUpperCase() || activeGuestScope?.orderCode || '';
    const targetSessionId = await ensureServerSessionId(
      `Ảnh đính kèm${effectiveOrderCode ? ` ${effectiveOrderCode}` : ''}`,
    );
    if (!targetSessionId) {
      setUploadingAttachment(false);
      const ensureAbuseErr = lastEnsureAbuseErrorRef.current;
      if (ensureAbuseErr) {
        setAttachError(ensureAbuseErr.message);
        setStatusNotice(ensureAbuseErr.message);
        return;
      }
      setAttachError(
        'Không thể khởi tạo phiên trò chuyện để gửi ảnh đính kèm. Vui lòng thử lại.',
      );
      return;
    }

    const res = await uploadStorefrontChatAttachment(targetSessionId, {
      file: attachFile,
      attachmentType: attachType ?? ChatAttachmentType.AUTO,
      ...(effectiveOrderCode ? { orderCode: effectiveOrderCode } : {}),
      ...(attachCaption.trim() ? { caption: attachCaption.trim() } : {}),
      ...(activeGuestScope
        ? { guestOrderToken: activeGuestScope.guestOrderToken }
        : {}),
    });
    setUploadingAttachment(false);

    if (res.ok && res.data) {
      const parsed = extractUploadAttachmentResult(
        res.data,
        catalogBySlugRef.current,
        catalogByIdRef.current,
        targetSessionId,
      );

      if (parsed.abuseStrikeSnapshot) {
        setEphemeralAbuseSnapshot(parsed.abuseStrikeSnapshot);
        setAbuseClockMs(Date.now());
      }

      const verdict = parsed.attachment?.forensicsVerdict;
      const isRetakeVerdict = isEvidenceRetakeVerdict(verdict);
      const isFraudVerdict =
        verdict === ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT ||
        verdict === ReceiptForensicsVerdict.EXIF_SUSPICIOUS ||
        verdict === ReceiptForensicsVerdict.DUPLICATE_RECEIPT;
      const isNonEscalationStatus =
        parsed.status === ChatSessionStatus.ACTIVE ||
        parsed.status === ChatSessionStatus.WAITING_EVIDENCE ||
        parsed.status === ChatSessionStatus.AUTO_RESOLVED ||
        parsed.status === ChatSessionStatus.FLAGGED_ABUSE ||
        parsed.status === ChatSessionStatus.RESOLVED;
      const isEffectiveEscalation =
        !isRetakeVerdict &&
        !isFraudVerdict &&
        !isNonEscalationStatus &&
        parsed.autoEscalated;

      if (parsed.session) {
        setActiveSession(parsed.session);
        updateSessionInList(parsed.session);
      } else if (isEffectiveEscalation) {
        patchSessionState(targetSessionId, {
          status: ChatSessionStatus.ESCALATED_TO_HUMAN,
          aiMuted: false,
          customerCanResumeAi: true,
          handoverLockedOneWay: false,
          ...(parsed.erpReceiptCrossCheck
            ? { erpReceiptCrossCheck: parsed.erpReceiptCrossCheck }
            : {}),
          ...(parsed.abuseStrikeSnapshot
            ? { abuseStrikeSnapshot: parsed.abuseStrikeSnapshot }
            : {}),
          ...(parsed.verifiedOrderContext
            ? { verifiedOrderContext: parsed.verifiedOrderContext }
            : {}),
          ...(parsed.customerOrderProfile
            ? { customerOrderProfile: parsed.customerOrderProfile }
            : {}),
          ...(parsed.legitimacyVerdict
            ? { legitimacyVerdict: parsed.legitimacyVerdict }
            : {}),
        });
      } else if (parsed.status === ChatSessionStatus.FLAGGED_ABUSE) {
        patchSessionState(targetSessionId, {
          status: ChatSessionStatus.FLAGGED_ABUSE,
          aiMuted: true,
          handoverLockedOneWay: false,
          ...(parsed.abuseStrikeSnapshot
            ? { abuseStrikeSnapshot: parsed.abuseStrikeSnapshot }
            : {}),
          ...(parsed.abuseRestrictionLevel
            ? { abuseRestrictionLevel: parsed.abuseRestrictionLevel }
            : {}),
          ...(parsed.abuseCooldownUntil
            ? { abuseCooldownUntil: parsed.abuseCooldownUntil }
            : {}),
          ...(parsed.customerOrderProfile
            ? { customerOrderProfile: parsed.customerOrderProfile }
            : {}),
          ...(parsed.legitimacyVerdict
            ? { legitimacyVerdict: parsed.legitimacyVerdict }
            : {}),
        });
      } else if (parsed.status === ChatSessionStatus.AUTO_RESOLVED) {
        patchSessionState(targetSessionId, {
          status: ChatSessionStatus.AUTO_RESOLVED,
          aiMuted: true,
          handoverLockedOneWay: false,
          ...(parsed.erpReceiptCrossCheck
            ? { erpReceiptCrossCheck: parsed.erpReceiptCrossCheck }
            : {}),
          ...(parsed.verifiedOrderContext
            ? { verifiedOrderContext: parsed.verifiedOrderContext }
            : {}),
          ...(parsed.customerOrderProfile
            ? { customerOrderProfile: parsed.customerOrderProfile }
            : {}),
          ...(parsed.legitimacyVerdict
            ? { legitimacyVerdict: parsed.legitimacyVerdict }
            : {}),
        });
      } else if (parsed.status === ChatSessionStatus.WAITING_EVIDENCE) {
        patchSessionState(targetSessionId, {
          status: ChatSessionStatus.WAITING_EVIDENCE,
          aiMuted: false,
          handoverLockedOneWay: false,
          ...(parsed.abuseStrikeSnapshot
            ? { abuseStrikeSnapshot: parsed.abuseStrikeSnapshot }
            : {}),
          ...(parsed.abuseRestrictionLevel
            ? { abuseRestrictionLevel: parsed.abuseRestrictionLevel }
            : {}),
          ...(parsed.abuseCooldownUntil
            ? { abuseCooldownUntil: parsed.abuseCooldownUntil }
            : {}),
          ...(typeof parsed.evidenceClarificationTurns === 'number'
            ? { evidenceClarificationTurns: parsed.evidenceClarificationTurns }
            : {}),
          ...(parsed.verifiedOrderContext
            ? { verifiedOrderContext: parsed.verifiedOrderContext }
            : {}),
          ...(parsed.customerOrderProfile
            ? { customerOrderProfile: parsed.customerOrderProfile }
            : {}),
          ...(parsed.legitimacyVerdict
            ? { legitimacyVerdict: parsed.legitimacyVerdict }
            : {}),
        });
      } else if (
        parsed.verifiedOrderContext ||
        parsed.customerOrderProfile ||
        parsed.legitimacyVerdict
      ) {
        patchSessionState(targetSessionId, {
          ...(parsed.verifiedOrderContext
            ? { verifiedOrderContext: parsed.verifiedOrderContext }
            : {}),
          ...(parsed.customerOrderProfile
            ? { customerOrderProfile: parsed.customerOrderProfile }
            : {}),
          ...(parsed.legitimacyVerdict
            ? { legitimacyVerdict: parsed.legitimacyVerdict }
            : {}),
        });
      }

      if (parsed.message) {
        setMessages((prev) => upsertChatMessage(prev, parsed.message!));
      }

      if (parsed.systemMessage) {
        setMessages((prev) => upsertChatMessage(prev, parsed.systemMessage!));
      }

      setAttachFile(null);
      setAttachCaption('');
      setAttachError(null);
      setAttachTrayOpen(false);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
      return;
    }

    const abuseErr = extractChatAbuseError(res);
    if (abuseErr) {
      applyAbuseError(abuseErr, targetSessionId);
      setAttachError(abuseErr.message);
      setStatusNotice(abuseErr.message);
      return;
    }

    const reason =
      typeof res.error?.details?.reason === 'string'
        ? res.error.details.reason
        : '';
    if (res.status === 403 || reason === 'GUEST_ORDER_SCOPE_MISMATCH') {
      if (!isAuthenticated) {
        clearVerifiedGuestOrderScope(targetSessionId);
        setVerifiedOrderScope(null);
        openGuestOtpPanel({
          prefillOrderCode: effectiveOrderCode || undefined,
          reason:
            res.error?.message ||
            'Vui lòng xác thực OTP đúng mã đơn hàng trước khi gửi biên lai chuyển khoản.',
          resetToStep1: true,
        });
      }
    }

    setAttachError(
      formatStorefrontChatClientError(res.error?.message, {
        status: res.status,
        code: res.error?.code,
        fallback: 'Không thể tải lên ảnh minh chứng lúc này. Vui lòng thử lại.',
      }),
    );
  }, [
    abuseBannerUi.disableUpload,
    applyAbuseError,
    attachCaption,
    attachFile,
    attachOrderCode,
    attachType,
    ensureServerSessionId,
    isAuthenticated,
    isClosed,
    openGuestOtpPanel,
    patchSessionState,
    updateSessionInList,
    uploadingAttachment,
    verifiedOrderScope,
  ]);

  const openComplaintFunnel = useCallback(
    (initialCategory?: ChatComplaintCategory) => {
      if (
        isEscalated ||
        isHumanHandling ||
        isClosed ||
        abuseBannerUi.disableHandover
      ) {
        return;
      }
      setSessionsPanelOpen(false);
      setAttachTrayOpen(false);
      setSuggestionsExpanded(false);
      setComplaintError(null);
      if (initialCategory) {
        setComplaintCategory(initialCategory);
      }
      setComplaintFunnelOpen(true);
    },
    [abuseBannerUi.disableHandover, isClosed, isEscalated, isHumanHandling],
  );

  const openEvidenceAttachmentPicker = useCallback(
    (
      type: ChatAttachmentType,
      opts?: { prefillOrderCode?: string; openFileDialog?: boolean },
    ) => {
      if (isClosed || abuseBannerUi.disableUpload) return;
      setSessionsPanelOpen(false);
      setComplaintFunnelOpen(false);
      setSuggestionsExpanded(false);
      setAttachType(type);
      setAttachError(null);
      if (opts?.prefillOrderCode?.trim()) {
        setAttachOrderCode(opts.prefillOrderCode.trim().toUpperCase());
      }
      setAttachTrayOpen(true);
      if (opts?.openFileDialog) {
        fileInputRef.current?.click();
      }
    },
    [abuseBannerUi.disableUpload, isClosed],
  );

  const handleSubmitStructuredHandover = useCallback(
    async (override?: {
      complaintCategory?: ChatComplaintCategory;
      orderCode?: string;
      note?: string;
      skipOrderCode?: boolean;
    }) => {
      if (
        requestingHandover ||
        isEscalated ||
        isHumanHandling ||
        isClosed ||
        abuseBannerUi.disableHandover
      ) {
        return;
      }
      const effectiveCategory =
        override?.complaintCategory ?? complaintCategory;
      const effectiveOrderCode = override?.skipOrderCode
        ? ''
        : (override?.orderCode ?? complaintOrderCode).trim().toUpperCase();
      const effectiveNote = (override?.note ?? complaintNote).trim();
      const matchedOptionLabel =
        effectiveCategory === ChatComplaintCategory.SIZE_EXCHANGE
          ? 'Hỗ trợ Đổi Size / Phom dáng'
          : (
              COMPLAINT_INTAKE_OPTIONS.find(
                (item) => item.category === effectiveCategory,
              ) ?? COMPLAINT_INTAKE_OPTIONS[0]
            ).label;

      const structuredReason =
        override?.skipOrderCode && !effectiveNote
          ? `Khách hàng yêu cầu kết nối trực tiếp với chuyên viên tư vấn ${BRAND_IDENTITY.fullName}.`
          : `[${matchedOptionLabel}]${effectiveOrderCode ? ` Đơn ${effectiveOrderCode}` : ''}${effectiveNote ? ` — ${effectiveNote}` : ''}`;

      setRequestingHandover(true);
      setComplaintError(null);
      setStatusNotice(null);

      const targetSessionId = await ensureServerSessionId(
        `${matchedOptionLabel}${effectiveOrderCode ? ` · ${effectiveOrderCode}` : ''}`,
        effectiveOrderCode || undefined,
      );
      if (!targetSessionId) {
        setRequestingHandover(false);
        const ensureAbuseErr = lastEnsureAbuseErrorRef.current;
        if (ensureAbuseErr) {
          setComplaintError(ensureAbuseErr.message);
          setStatusNotice(ensureAbuseErr.message);
          return;
        }
        setComplaintError(
          'Không thể kết nối máy chủ để gửi thẩm định. Quý khách vui lòng thử lại.',
        );
        return;
      }

      const activeGuestOrderScope = !isAuthenticated
        ? loadVerifiedGuestOrderScope(targetSessionId)
        : null;
      const matchingGuestToken =
        activeGuestOrderScope &&
        (!effectiveOrderCode ||
          activeGuestOrderScope.orderCode === effectiveOrderCode)
          ? activeGuestOrderScope.guestOrderToken
          : null;

      const res = await requestStorefrontChatHandover(targetSessionId, {
        reason: structuredReason,
        complaintCategory: effectiveCategory,
        ...(effectiveOrderCode ? { orderCode: effectiveOrderCode } : {}),
        ...(matchingGuestToken ? { guestOrderToken: matchingGuestToken } : {}),
      });
      setRequestingHandover(false);

      if (res.ok) {
        const updated = res.data ? extractSingleSession(res.data) : null;
        if (updated) {
          setActiveSession(updated);
          updateSessionInList(updated);
        } else {
          patchSessionState(targetSessionId, {
            status: ChatSessionStatus.ESCALATED_TO_HUMAN,
            aiMuted: false,
            customerCanResumeAi: true,
            handoverLockedOneWay: false,
            complaintCategory: effectiveCategory,
            ...(effectiveOrderCode
              ? { attributedOrderCode: effectiveOrderCode }
              : {}),
          });
        }

        const dataRec = asRecord(res.data);
        const rawSystemMessage =
          dataRec?.systemMessage ??
          dataRec?.system_message ??
          dataRec?.message ??
          null;
        const serverSystemMessage = rawSystemMessage
          ? normalizeChatMessage(
              rawSystemMessage,
              catalogBySlugRef.current,
              catalogByIdRef.current,
            )
          : null;

        setMessages((prev) => {
          if (serverSystemMessage) {
            return upsertChatMessage(prev, serverSystemMessage);
          }
          const nowMs = Date.now();
          const alreadyHasHandoverSystemMsg = prev.some((m) => {
            if (m.senderType !== ChatSenderType.SYSTEM) return false;
            const createdMs = Date.parse(m.createdAt);
            const isRecent =
              Number.isFinite(createdMs) && Math.abs(nowMs - createdMs) <= 30_000;
            if (!isRecent) return false;
            if (m.id.startsWith(`sys-handover-${targetSessionId}`)) return true;
            const lower = m.content.toLowerCase();
            return (
              lower.includes('chuyên viên') ||
              lower.includes('hàng đợi') ||
              lower.includes('bàn giao') ||
              lower.includes('nhân viên')
            );
          });
          if (alreadyHasHandoverSystemMsg) {
            return prev;
          }
          return upsertChatMessage(prev, {
            id: `sys-handover-${targetSessionId}`,
            sessionId: targetSessionId,
            senderType: ChatSenderType.SYSTEM,
            content:
              `Đã gửi yêu cầu thẩm định & kết nối chuyên viên tư vấn ${BRAND_IDENTITY.fullName}. Chuyên viên sẽ tiếp nhận ngay trong giây lát.`,
            createdAt: new Date().toISOString(),
            isOptimistic: true,
          });
        });

        setComplaintFunnelOpen(false);
        setComplaintNote('');
        setComplaintError(null);

        if (!updated?.handoverSummary && effectiveOrderCode) {
          void loadSessionDetail(targetSessionId, { silent: true });
        }
      } else {
        const abuseErr = extractChatAbuseError(res);
        setAiTypingActive(false);
        setAiStageLabel(null);
        setStreamTracker(resetChatStreamTracker());
        if (abuseErr) {
          applyAbuseError(abuseErr, targetSessionId);
          setComplaintError(abuseErr.message);
          setStatusNotice(abuseErr.message);
          return;
        }
        const errMsg = formatStorefrontChatClientError(res.error?.message, {
          status: res.status,
          code: res.error?.code,
          fallback:
            'Chưa thể gửi yêu cầu gặp nhân viên tư vấn lúc này. Quý khách vui lòng thử lại.',
        });
        setComplaintError(errMsg);
        setStatusNotice(errMsg);
      }
    },
    [
      abuseBannerUi.disableHandover,
      applyAbuseError,
      complaintCategory,
      complaintNote,
      complaintOrderCode,
      ensureServerSessionId,
      isAuthenticated,
      isClosed,
      isEscalated,
      isHumanHandling,
      loadSessionDetail,
      patchSessionState,
      requestingHandover,
      updateSessionInList,
    ],
  );

  const handleSelectSizeExchangeItem = useCallback(
    (
      item: SizeExchangeSelectableItem,
      fitDirection?: SizeExchangeFitDirection | null,
    ) => {
      void handleSendMessage(buildItemSelectionChatPrompt(item, fitDirection), {
        complaintCategory: ChatComplaintCategory.SIZE_EXCHANGE,
        orderCode: item.orderCode,
      });
    },
    [handleSendMessage],
  );

  const handleSizeExchangeSubmitSuccess = useCallback(
    (result: QuickSizeExchangeSubmitResponseWithDispatch) => {
      const nextStatus: ChatSessionStatus =
        result.sessionStatus ??
        (result.autoDispatched
          ? ChatSessionStatus.AGENT_HANDLING
          : ChatSessionStatus.AGENT_HANDLING);
      const nowIso = result.createdAt || new Date().toISOString();

      setMessages((prev) =>
        prev.map((m) => {
          if (!m.sizeExchangeCards || m.sizeExchangeCards.length === 0) {
            return m;
          }
          let updatedAny = false;
          const nextCards = m.sizeExchangeCards.map((c) => {
            if (
              c.orderCode &&
              c.orderCode.replace(/^#+/, '').trim().toUpperCase() ===
                result.orderCode.replace(/^#+/, '').trim().toUpperCase()
            ) {
              updatedAny = true;
              return {
                ...c,
                submittedRmaCode: result.rmaCode,
                submittedRmaStatus: result.status,
              };
            }
            return c;
          });
          return updatedAny ? { ...m, sizeExchangeCards: nextCards } : m;
        }),
      );

      const sid = activeSessionIdRef.current;
      if (sid) {
        setActiveSession((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            status: nextStatus,
            aiMuted:
              nextStatus === ChatSessionStatus.AGENT_HANDLING
                ? true
                : prev.aiMuted,
            customerCanResumeAi:
              nextStatus === ChatSessionStatus.AGENT_HANDLING
                ? false
                : prev.customerCanResumeAi,
            ...(result.assignedAgentName
              ? { assignedAgentName: result.assignedAgentName }
              : {}),
            sizeExchangeContext: {
              orderCode: result.orderCode,
              productName: prev.sizeExchangeContext?.productName ?? null,
              colorName: prev.sizeExchangeContext?.colorName ?? null,
              currentSize:
                result.fromSize || prev.sizeExchangeContext?.currentSize || null,
              targetSize: result.targetSize,
              targetAvailableQty:
                prev.sizeExchangeContext?.targetAvailableQty ?? null,
              resolutionStatus:
                SizeExchangeResolutionStatus.ALREADY_HAS_ACTIVE_RMA,
              rmaCode: result.rmaCode,
              rmaStatus: result.status,
              remainingReturnDays:
                prev.sizeExchangeContext?.remainingReturnDays ?? null,
              daysSinceDelivery:
                prev.sizeExchangeContext?.daysSinceDelivery ?? null,
              exchangeWindowDays:
                prev.sizeExchangeContext?.exchangeWindowDays ?? 7,
              fitDirection: prev.sizeExchangeContext?.fitDirection ?? null,
              updatedAt: nowIso,
            },
          };
        });
        patchSessionState(sid, {
          status: nextStatus,
          aiMuted: nextStatus === ChatSessionStatus.AGENT_HANDLING,
          customerCanResumeAi:
            nextStatus === ChatSessionStatus.AGENT_HANDLING ? false : undefined,
          ...(result.assignedAgentName
            ? { assignedAgentName: result.assignedAgentName }
            : {}),
        });
        void loadSessionDetail(sid, { silent: true });
      }

      setStatusNotice(
        nextStatus === ChatSessionStatus.AGENT_HANDLING
          ? `Đã tạo phiếu đổi size #${result.rmaCode.replace(/^#+/, '')} cho đơn #${result.orderCode.replace(/^#+/, '')} và tự động kết nối chuyên viên CSKH phụ trách.`
          : `Đã tạo phiếu đổi size #${result.rmaCode.replace(/^#+/, '')} cho đơn #${result.orderCode.replace(/^#+/, '')} (Size ${result.fromSize} → Size ${result.targetSize}).`,
      );
    },
    [loadSessionDetail, patchSessionState],
  );

  const handleSizeExchangeRequestHumanSupport = useCallback(
    (req: SizeExchangeHumanSupportRequest) => {
      void handleSubmitStructuredHandover({
        complaintCategory: ChatComplaintCategory.SIZE_EXCHANGE,
        orderCode: req.orderCode ?? undefined,
        note: req.note,
        skipOrderCode: !req.orderCode,
      });
    },
    [handleSubmitStructuredHandover],
  );

  const handleResumeAi = useCallback(async () => {
    const sid = activeSessionIdRef.current;
    if (!sid || resumingAi || activeStatus !== ChatSessionStatus.ESCALATED_TO_HUMAN) {
      return;
    }
    setResumingAi(true);
    setStatusNotice(null);

    const res = await resumeStorefrontChatAi(sid);
    setResumingAi(false);

    if (res.ok) {
      const updated = res.data ? extractSingleSession(res.data) : null;
      if (updated) {
        setActiveSession(updated);
        updateSessionInList(updated);
      } else {
        patchSessionState(sid, {
          status: ChatSessionStatus.ACTIVE,
          aiMuted: false,
          customerCanResumeAi: false,
          handoverLockedOneWay: false,
          handoverIntentTrigger: null,
        });
      }

      const dataRec = asRecord(res.data);
      const rawSys =
        dataRec?.systemMessage ??
        dataRec?.system_message ??
        dataRec?.message ??
        null;
      const parsedSys = rawSys
        ? normalizeChatMessage(
            rawSys,
            catalogBySlugRef.current,
            catalogByIdRef.current,
          )
        : null;
      if (parsedSys) {
        setMessages((prev) => upsertChatMessage(prev, parsedSys));
      }
      setStatusNotice(
        `Đã quay lại trò chuyện cùng ${BRAND_IDENTITY.aiAssistantName}.`,
      );
      return;
    }

    if (res.status === 409) {
      await loadSessionDetail(sid, { silent: true });
      setStatusNotice(
        `Chuyên viên ${BRAND_IDENTITY.fullName} đã tiếp nhận hỗ trợ trực tiếp phiên này.`,
      );
      return;
    }

    setStatusNotice(
      formatStorefrontChatClientError(res.error?.message, {
        status: res.status,
        code: res.error?.code,
        fallback: `Chưa thể quay lại hỏi ${BRAND_IDENTITY.aiAssistantName} lúc này. Quý khách vui lòng thử lại.`,
      }),
    );
  }, [
    activeStatus,
    loadSessionDetail,
    patchSessionState,
    resumingAi,
    updateSessionInList,
  ]);

  const handleConfirmResolved = useCallback(async () => {
    const sid = activeSessionIdRef.current;
    const canConfirmCurrentStatus =
      activeStatus === ChatSessionStatus.ACTIVE ||
      activeStatus === ChatSessionStatus.WAITING_EVIDENCE ||
      activeStatus === ChatSessionStatus.ESCALATED_TO_HUMAN;
    if (!sid || confirmingResolved || !canConfirmCurrentStatus) {
      return;
    }
    setConfirmingResolved(true);
    setStatusNotice(null);

    const res = await confirmChatSessionResolved(sid, { satisfied: true });
    setConfirmingResolved(false);

    if (res.ok) {
      const updated = res.data ? extractSingleSession(res.data) : null;
      if (updated) {
        setActiveSession(updated);
        updateSessionInList(updated);
      } else {
        patchSessionState(sid, {
          status: ChatSessionStatus.AUTO_RESOLVED,
          aiMuted: true,
        });
      }

      const dataRec = asRecord(res.data);
      const rawSys =
        dataRec?.systemMessage ??
        dataRec?.system_message ??
        dataRec?.message ??
        null;
      const parsedSys = rawSys
        ? normalizeChatMessage(
            rawSys,
            catalogBySlugRef.current,
            catalogByIdRef.current,
          )
        : null;
      setMessages((prev) =>
        upsertChatMessage(
          prev,
          parsedSys ?? {
            id: nextLocalMsgId('sys-resolved'),
            sessionId: sid,
            senderType: ChatSenderType.SYSTEM,
            content:
              `Quý khách đã xác nhận vấn đề được giải quyết. Cảm ơn quý khách đã đồng hành cùng ${BRAND_IDENTITY.fullName}.`,
            createdAt: new Date().toISOString(),
          },
        ),
      );

      setComplaintFunnelOpen(false);
      setAttachTrayOpen(false);
      setSuggestionsExpanded(false);
      return;
    }

    setStatusNotice(
      formatStorefrontChatClientError(res.error?.message, {
        status: res.status,
        code: res.error?.code,
        fallback:
          'Chưa thể xác nhận đóng phiên lúc này. Quý khách vui lòng thử lại.',
      }),
    );
  }, [
    activeStatus,
    confirmingResolved,
    nextLocalMsgId,
    patchSessionState,
    updateSessionInList,
  ]);

  const handleCopyVoucherCode = useCallback(async (code: string) => {
    const trimmed = code.trim();
    if (!trimmed) return;
    let copied = false;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(trimmed);
        copied = true;
      }
    } catch {
      copied = false;
    }
    if (!copied && typeof document !== 'undefined') {
      try {
        const ta = document.createElement('textarea');
        ta.value = trimmed;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        copied = document.execCommand('copy');
        document.body.removeChild(ta);
      } catch {
        copied = false;
      }
    }
    if (copied) {
      setCopiedVoucherCode(trimmed);
      if (copyResetTimerRef.current !== null) {
        window.clearTimeout(copyResetTimerRef.current);
      }
      copyResetTimerRef.current = window.setTimeout(() => {
        setCopiedVoucherCode(null);
        copyResetTimerRef.current = null;
      }, 2500);
    }
  }, []);

  const handleSubmitFeedback = useCallback(
    async (
      msg: UiChatMessage,
      rating: ChatFeedbackRating,
      reason?: string,
    ) => {
      const sid = activeSessionIdRef.current;
      if (!sid || submittingFeedbackMsgId) return;

      setSubmittingFeedbackMsgId(msg.id);
      const res = await submitStorefrontChatFeedback(sid, {
        messageId: msg.id,
        ...(msg.traceId ? { traceId: msg.traceId } : {}),
        rating,
        ...(reason ? { reason } : {}),
      });
      setSubmittingFeedbackMsgId(null);

      if (res.ok) {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === msg.id
              ? {
                  ...m,
                  feedbackRating: rating,
                  feedbackReason: reason ?? null,
                }
              : m,
          ),
        );
        setExpandedDislikeMsgId(null);
      }
    },
    [submittingFeedbackMsgId],
  );

  const handleLaunchTryOn = useCallback(
    (item: ChatRecommendedProduct) => {
      const matched =
        catalogBySlug.get(item.slug) ?? catalogById.get(item.productId);
      onOpenChange(false);
      openVirtualTryOnModal(buildTryOnOptionsForRecommendation(item, matched));
    },
    [catalogById, catalogBySlug, onOpenChange],
  );

  const handleOpenQuickBag = useCallback(
    async (item: ChatRecommendedProduct) => {
      const matched =
        catalogBySlug.get(item.slug) ?? catalogById.get(item.productId);
      if (matched) {
        openQuickBagDrawer(matched);
        return;
      }

      if (addingQuickBagSlug) return;
      setAddingQuickBagSlug(item.slug);
      try {
        const res = await apiFetch<
          ProductSpuDto | { product?: ProductSpuDto }
        >(`/bff/v1/storefront/products/${encodeURIComponent(item.slug)}`, {
          skipAuthRefresh: true,
          timeoutMs: 5000,
        });
        const fetched =
          res.ok && res.data
            ? 'product' in res.data && res.data.product
              ? res.data.product
              : 'variants' in res.data
                ? res.data
                : null
            : null;
        openQuickBagDrawer(fetched);
      } finally {
        setAddingQuickBagSlug(null);
      }
    },
    [addingQuickBagSlug, catalogById, catalogBySlug],
  );

  const handleRetryFailedMessage = useCallback(
    (errorMsgId: string) => {
      if (sending) return;
      const recordedPrompt = failedPromptsByMsgId[errorMsgId];
      let fallbackPrompt: string | null = null;
      if (!recordedPrompt) {
        const errIdx = messages.findIndex((m) => m.id === errorMsgId);
        const searchLimit = errIdx >= 0 ? errIdx : messages.length;
        for (let i = searchLimit - 1; i >= 0; i -= 1) {
          if (messages[i].senderType === ChatSenderType.USER) {
            fallbackPrompt = messages[i].content;
            break;
          }
        }
      }
      const promptToRetry = (recordedPrompt ?? fallbackPrompt ?? '').trim();
      if (!promptToRetry) return;

      setFailedPromptsByMsgId((prev) => {
        const next = { ...prev };
        delete next[errorMsgId];
        return next;
      });
      setMessages((prev) => {
        const errIdx = prev.findIndex((m) => m.id === errorMsgId);
        if (errIdx < 0) return prev;
        const shouldRemovePrecedingOptimistic =
          errIdx > 0 &&
          prev[errIdx - 1].isOptimistic &&
          prev[errIdx - 1].senderType === ChatSenderType.USER &&
          prev[errIdx - 1].content.trim() === promptToRetry;
        return prev.filter((_, idx) => {
          if (idx === errIdx) return false;
          if (shouldRemovePrecedingOptimistic && idx === errIdx - 1) return false;
          return true;
        });
      });

      void handleSendMessage(promptToRetry);
    },
    [failedPromptsByMsgId, handleSendMessage, messages, sending],
  );

  const cleanAssignedAgentName = stripInternalRoleSuffix(
    activeSession?.assignedAgentName,
  );
  const cleanTypingAgentName = stripInternalRoleSuffix(agentTyping.name);

  const renderMessageAttachments = (
    attachments: ChatReceiptAttachment[] | undefined,
    tone: 'dark' | 'light',
  ) => {
    if (!attachments || attachments.length === 0) return null;
    const isDark = tone === 'dark';
    const canRetakeAttachment =
      !isClosed && !isEscalated && !isHumanHandling && !abuseBannerUi.disableUpload;
    return (
      <div
        data-testid="storefront-chat-message-attachments"
        className="mt-2 space-y-2"
      >
        {attachments.map((att) => {
          const isPiiRedacted = Boolean(
            att.piiRedacted === true ||
              att.redactedBoxCount > 0 ||
              att.imageCategory === ChatImageProofCategory.SENSITIVE_ID_CARD ||
              att.forensicsVerdict ===
                ReceiptForensicsVerdict.SENSITIVE_ID_REDACTED,
          );
          const verdictUi = resolveAttachmentVerdictUi({
            attachmentType: att.attachmentType,
            imageCategory: att.imageCategory,
            verdict: att.forensicsVerdict,
            piiRedacted: isPiiRedacted,
            redactedBoxCount: att.redactedBoxCount,
            redactedRegions: att.redactedRegions,
            receiptExtraction: att.receiptExtraction,
            erpReceiptCrossCheck: att.erpReceiptCrossCheck,
            verifiedOrderContext:
              att.verifiedOrderContext ?? verifiedOrderContext,
            sessionStatus: activeStatus,
            orderCode: att.orderCode ?? activeSession?.attributedOrderCode,
            ocrExtracted: att.ocrExtracted,
          });
          const toneClasses = getAttachmentVerdictToneClasses(
            verdictUi.tone,
            tone,
          );
          const imageCaption = verdictUi.orderCodeDisplay
            ? `${verdictUi.primaryPill} · #${verdictUi.orderCodeDisplay}`
            : verdictUi.primaryPill;
          const showSeparatePiiBadge = Boolean(
            verdictUi.piiRedactedBadge &&
              verdictUi.primaryPill !== verdictUi.piiRedactedBadge,
          );
          const safeRedactedUrl = sanitizeServerAttachmentImageUrl(
            att.redactedUrl,
          );
          const safeServerImageUrl = resolveStorefrontAttachmentImageUrl(att);
          return (
            <div key={att.id} className="space-y-1.5">
              <PrivateChatAttachmentImage
                redactedUrl={safeRedactedUrl || undefined}
                imageUrl={safeServerImageUrl}
                alt={imageCaption}
                caption={imageCaption}
                piiRedacted={isPiiRedacted}
                tone={tone}
              />
              <div className="flex flex-wrap items-center gap-1">
                <span
                  data-testid="storefront-chat-attachment-verdict-badge"
                  className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[9.5px] font-semibold whitespace-nowrap ${toneClasses.primary}`}
                >
                  {verdictUi.primaryPill}
                </span>
                {verdictUi.orderCodeDisplay ? (
                  <span
                    className={`inline-flex items-center rounded-full border px-2 py-0.5 font-mono text-[9.5px] font-medium whitespace-nowrap tabular-nums ${
                      isDark
                        ? 'border-white/25 bg-[#27272A] text-white/90'
                        : 'border-[#E5E5E3] bg-[#F6F6F5] text-[#666660]'
                    }`}
                  >
                    #{verdictUi.orderCodeDisplay}
                  </span>
                ) : null}
                {verdictUi.amountDisplay ? (
                  <span
                    data-testid="storefront-chat-attachment-amount-badge"
                    className={`inline-flex items-center rounded-full border px-2 py-0.5 font-mono text-[9.5px] font-semibold whitespace-nowrap tabular-nums ${
                      isDark
                        ? 'border-white/30 bg-[#27272A] text-[#FFFFFF]'
                        : 'border-[#E5E5E3] bg-[#F6F6F5] text-[#111111]'
                    }`}
                  >
                    {verdictUi.amountDisplay}
                  </span>
                ) : null}
                {verdictUi.bankLabel ? (
                  <span
                    data-testid="storefront-chat-attachment-bank-badge"
                    title={verdictUi.bankLabel}
                    className={`inline-flex max-w-[140px] items-center truncate rounded-full border px-2 py-0.5 text-[9.5px] font-medium ${
                      isDark
                        ? 'border-white/20 bg-[#27272A]/80 text-white/85'
                        : 'border-[#E5E5E3] bg-[#FFFFFF] text-[#666660]'
                    }`}
                  >
                    {verdictUi.bankLabel}
                  </span>
                ) : null}
                {showSeparatePiiBadge ? (
                  <span
                    data-testid="storefront-chat-attachment-pii-badge"
                    className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[9.5px] font-medium whitespace-nowrap ${
                      isDark
                        ? 'border-emerald-400/40 bg-emerald-950/70 text-emerald-200'
                        : 'border-emerald-500/40 bg-emerald-50 text-emerald-800'
                    }`}
                  >
                    <span>{verdictUi.piiRedactedBadge}</span>
                  </span>
                ) : null}
              </div>
              {verdictUi.secondaryPill ? (
                <div>
                  <span
                    data-testid="storefront-chat-attachment-secondary-badge"
                    className={`inline-flex max-w-full items-center rounded-lg border px-2 py-0.5 text-[10.5px] leading-snug ${toneClasses.secondary}`}
                  >
                    {verdictUi.secondaryPill}
                  </span>
                </div>
              ) : null}
              {verdictUi.guidanceText ? (
                <p
                  className={`text-[10.5px] leading-snug ${
                    isDark ? 'text-white/80' : 'text-[#666660]'
                  }`}
                >
                  {verdictUi.guidanceText}
                </p>
              ) : null}
              {verdictUi.allowRetake && canRetakeAttachment ? (
                <div className="pt-0.5">
                  <button
                    type="button"
                    data-testid="storefront-chat-attachment-retake-btn"
                    disabled={isUploadDisabled}
                    onClick={() =>
                      openEvidenceAttachmentPicker(ChatAttachmentType.AUTO, {
                        prefillOrderCode:
                          verdictUi.orderCodeDisplay ??
                          activeSession?.attributedOrderCode ??
                          undefined,
                        openFileDialog: true,
                      })
                    }
                    className={`inline-flex cursor-pointer items-center gap-1 rounded-full border px-2.5 py-1 text-[10px] font-semibold whitespace-nowrap transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                      isDark
                        ? 'border-white/60 bg-[#FFFFFF] text-[#111111] hover:bg-[#F6F6F5]'
                        : 'border-[#111111] bg-[#111111] text-[#FFFFFF] hover:bg-[#27272A]'
                    }`}
                  >
                    <IconImage className="h-3 w-3 shrink-0" />
                    <span>Chọn lại ảnh rõ nét</span>
                  </button>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    );
  };

  if (hidden) {
    return null;
  }

  return (
    <>
      {/* Floating Minimalist Retail Stylist Trigger (bottom-right, hidden on Auth/Checkout/Try-On/Camera) */}
      {!open && !hideTrigger ? (
        <button
          type="button"
          data-testid="storefront-chat-trigger"
          aria-label={`Mở ${BRAND_IDENTITY.aiAssistantName}`}
          aria-expanded={open}
          onClick={() => onOpenChange(true)}
          // Below drawers & modals (z-50..z-[120]) so it never covers checkout/modal CTAs, and lifts above mobile studio dock
          className="fixed right-3.5 bottom-[calc(70px+var(--safe-bottom,0px))] z-[45] inline-flex cursor-pointer items-center gap-2 rounded-full border border-white/15 bg-[#111111] px-3 py-2 text-xs font-medium tracking-[0.12em] text-[#FFFFFF] shadow-[0_18px_42px_-12px_rgba(17,17,17,0.45)] transition-all duration-300 hover:-translate-y-0.5 hover:bg-[#27272A] active:scale-[0.98] sm:right-5 sm:gap-2.5 sm:px-4 sm:py-3 min-[1025px]:right-6 min-[1025px]:bottom-6 max-lg:[body:has([data-testid=mobile-studio-dock]:not([hidden]))_&]:bottom-[calc(132px+var(--safe-bottom,0px))]"
        >
          <span
            aria-hidden="true"
            className="flex h-7 w-7 items-center justify-center rounded-full border border-white/20 bg-[#27272A] text-[#FFFFFF]"
          >
            <IconSparkle className="h-3.5 w-3.5" />
          </span>
          <span className="flex flex-col items-start leading-tight">
            <span className="text-[10px] tracking-[0.18em] uppercase text-white/70">
              TryVibe AI
            </span>
            <span className="text-[12px] font-medium tracking-normal text-[#FFFFFF]">
              Tư vấn Thời trang
            </span>
          </span>
        </button>
      ) : null}

      {/* Floating Messenger-Style Minimalist Conversation Window */}
      {open ? (
        <div className="pointer-events-none fixed inset-0 z-[1050] flex items-end justify-end sm:p-5">
          {/* Light Ambient Backdrop (click outside to dismiss) */}
          <div
            aria-hidden="true"
            onClick={() => onOpenChange(false)}
            className="sf-chat-backdrop-in pointer-events-auto fixed inset-0 bg-[#111111]/25 backdrop-blur-[1.5px]"
          />

          {/* Floating Rounded Messenger Conversation Window */}
          <aside
            role="dialog"
            aria-modal="true"
            aria-label={BRAND_IDENTITY.aiAssistantName}
            data-testid="storefront-chat-drawer"
            data-lenis-prevent=""
            className="sf-chat-drawer-in pointer-events-auto relative z-10 flex h-[100dvh] w-full flex-col overflow-hidden bg-[#F6F6F5] text-[#111111] shadow-[0_28px_80px_-14px_rgba(17,17,17,0.36),0_0_0_1px_rgba(229,229,227,0.9)] sm:h-[min(680px,calc(100dvh-40px))] sm:max-w-[408px] sm:rounded-[24px]"
          >
            {/* Compact Messenger Contact Header */}
            <header className="flex shrink-0 items-center justify-between gap-2.5 bg-[#111111] px-4 py-3 text-[#FFFFFF]">
              <div className="flex min-w-0 items-center gap-3">
                {/* Circular Stylist Avatar + Live Presence Dot */}
                <div className="relative shrink-0">
                  <div
                    className={`flex h-10 w-10 items-center justify-center rounded-full ring-1 ${
                      isHumanHandling
                        ? 'bg-[#15803D] text-emerald-50 ring-emerald-300/60'
                        : 'bg-[#27272A] text-[#FFFFFF] ring-white/25'
                    }`}
                  >
                    {isHumanHandling ? (
                      <IconHeadset className="h-4 w-4" />
                    ) : (
                      <IconSparkle className="h-4 w-4" />
                    )}
                  </div>
                  <span
                    aria-hidden="true"
                    className={`absolute right-0 bottom-0 h-2.5 w-2.5 rounded-full ring-2 ring-[#111111] ${
                      isEscalated || isWaitingEvidence
                        ? 'animate-pulse bg-amber-400'
                        : isAutoResolved || Boolean(compensationResult)
                          ? 'bg-emerald-400'
                          : isClosed
                            ? 'bg-stone-400'
                            : 'bg-emerald-400'
                    }`}
                  />
                </div>

                {/* Contact Name & Live Status */}
                <div className="min-w-0">
                  <h2 className="truncate text-[14.5px] font-semibold tracking-tight text-[#FFFFFF]">
                    {isHumanHandling
                      ? cleanAssignedAgentName || `Chuyên viên ${BRAND_IDENTITY.fullName}`
                      : BRAND_IDENTITY.aiAssistantName}
                  </h2>
                  <p
                    data-testid="storefront-chat-greeting"
                    className="truncate text-[11px] text-white/75"
                  >
                    {isHumanHandling
                      ? socketConnected
                        ? 'Đang trò chuyện trực tiếp'
                        : 'Đang đồng bộ trực tiếp...'
                      : isEscalated
                        ? 'Đang kết nối chuyên viên...'
                        : isWaitingEvidence
                          ? 'Đang chờ ảnh minh chứng rõ nét'
                          : compensationResult && isResolvedSession
                            ? 'Đã giải quyết & hoàn tất đền bù'
                            : isResolvedSession
                              ? isAutoResolved
                                ? 'Đã giải quyết · Cảm ơn quý khách'
                                : 'Phiên đã giải quyết · Cảm ơn quý khách'
                              : compensationResult
                                ? 'Đã hoàn tất ghi nhận đền bù'
                                : customerDisplayName
                                  ? `Đang trực tuyến · Xin chào, ${customerDisplayName}`
                                  : 'Đang trực tuyến · Tư vấn Thời trang & Phối đồ'}
                  </p>
                </div>
              </div>

              {/* Compact Messenger Header Action Icons */}
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  data-testid="storefront-chat-sessions-toggle"
                  aria-expanded={sessionsPanelOpen}
                  aria-label="Lịch sử hội thoại"
                  title="Lịch sử hội thoại"
                  onClick={() => setSessionsPanelOpen((prev) => !prev)}
                  className={`relative inline-flex h-8 cursor-pointer items-center justify-center gap-1 rounded-full px-2.5 text-[11px] font-medium transition-colors ${
                    sessionsPanelOpen
                      ? 'bg-[#FFFFFF] text-[#111111]'
                      : 'bg-[#27272A] text-white/85 hover:bg-white/20 hover:text-[#FFFFFF]'
                  }`}
                >
                  <IconHistory className="h-3.5 w-3.5" />
                  {sessions.length > 0 ? (
                    <span className="font-mono text-[10px] leading-none">
                      {sessions.length}
                    </span>
                  ) : null}
                </button>
                <button
                  type="button"
                  data-testid="storefront-chat-header-new"
                  aria-label="Cuộc trò chuyện mới"
                  title="Cuộc trò chuyện mới"
                  disabled={creatingSession}
                  onClick={() => void handleCreateNewSession()}
                  className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-[#27272A] text-white/85 transition-colors hover:bg-white/20 hover:text-[#FFFFFF] disabled:opacity-45"
                >
                  <IconPlus className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  data-testid="storefront-chat-close"
                  aria-label="Đóng cửa sổ tư vấn"
                  title="Đóng"
                  onClick={() => onOpenChange(false)}
                  className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-[#27272A] text-[#FFFFFF] transition-colors hover:bg-[#FFFFFF] hover:text-[#111111]"
                >
                  <IconClose className="h-3.5 w-3.5" />
                </button>
              </div>
            </header>

            <ChatSessionInboxPanel
              sessionsPanelOpen={sessionsPanelOpen}
              creatingSession={creatingSession}
              loadingSessions={loadingSessions}
              sessions={sessions}
              activeSessionId={activeSessionId}
              confirmDeleteSessionId={confirmDeleteSessionId}
              deletingSessionId={deletingSessionId}
              sessionsPagination={sessionsPagination}
              sessionsListRef={sessionsListRef}
              onCreateNewSession={() => void handleCreateNewSession()}
              onSelectSession={(id) => void handleSelectSession(id)}
              onDeleteSession={(id) => void handleDeleteSession(id)}
              onConfirmDeleteChange={setConfirmDeleteSessionId}
            />

            <ChatGuestOrderOtpPanel
              isAuthenticated={isAuthenticated}
              isClosed={isClosed}
              verifiedOrderScope={verifiedOrderScope}
              verifiedRemainingMinutes={verifiedRemainingMinutes}
              otpPanelOpen={otpPanelOpen}
              otpPromptReason={otpPromptReason}
              otpStep={otpStep}
              otpOrderCode={otpOrderCode}
              otpContact={otpContact}
              otpSending={otpSending}
              otpError={otpError}
              otpResendCooldownSec={otpResendCooldownSec}
              otpInfo={otpInfo}
              otpMaskedEmail={otpMaskedEmail}
              otpCode={otpCode}
              otpVerifying={otpVerifying}
              onResetVerifiedOrder={handleResetVerifiedOrder}
              onToggleOtpPanel={() => {
                if (otpPanelOpen) {
                  setOtpPanelOpen(false);
                  setOtpError(null);
                } else {
                  openGuestOtpPanel();
                }
              }}
              onCloseOtpPanel={() => {
                setOtpPanelOpen(false);
                setOtpError(null);
              }}
              onOrderCodeChange={(val) => {
                setOtpOrderCode(val);
                setOtpError(null);
              }}
              onContactChange={(val) => {
                setOtpContact(val);
                setOtpError(null);
              }}
              onCodeChange={(val) => {
                setOtpCode(val);
                setOtpError(null);
              }}
              onBackToRequestStep={() => {
                setOtpStep('request');
                setOtpError(null);
                setOtpCode('');
              }}
              onSendOtp={() => void handleSendGuestOtp()}
              onVerifyOtp={() => void handleVerifyGuestOtp()}
            />

            {/* Auto Order Reconciliation Callout Banner (PAID_BUT_CANCELLED) */}
            {isAutoErpPaidButCancelled ? (
              <div
                data-testid="storefront-chat-erp-verified-banner"
                role="status"
                className="flex shrink-0 flex-col gap-1 border-b border-amber-300 bg-amber-50 px-3.5 py-2 text-[11px] text-amber-950"
              >
                <div className="flex items-start gap-2">
                  <IconAlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700" />
                  <p className="min-w-0 flex-1 leading-snug font-semibold">
                    XÁC NHẬN SỰ CỐ TỰ ĐỘNG · Hệ thống đơn hàng phát hiện đã thanh
                    toán nhưng đơn đã hủy
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-1.5 pl-5.5 text-[10px]">
                  {activeSession?.handoverSummary?.orderCode ? (
                    <span className="rounded-full border border-[#E5E5E3] bg-[#FFFFFF] px-2 py-0.5 font-mono font-semibold whitespace-nowrap text-[#111111] tabular-nums">
                      #{activeSession.handoverSummary.orderCode}
                    </span>
                  ) : null}
                  {typeof (
                    activeSession?.handoverSummary?.orderTotalVnd ??
                    activeSession?.orderTotalVnd
                  ) === 'number' &&
                  (activeSession?.handoverSummary?.orderTotalVnd ??
                    activeSession?.orderTotalVnd ??
                    0) > 0 ? (
                    <span className="rounded-full border border-[#E5E5E3] bg-[#FFFFFF] px-2 py-0.5 font-mono font-semibold whitespace-nowrap text-[#111111] tabular-nums">
                      {FORMAT_VND(
                        activeSession?.handoverSummary?.orderTotalVnd ??
                          activeSession?.orderTotalVnd ??
                          0,
                      )}
                    </span>
                  ) : null}
                  {activeSession?.handoverSummary?.piiProtected ? (
                    <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/40 bg-emerald-50 px-2 py-0.5 font-medium whitespace-nowrap text-[#15803D]">
                      <IconShieldCheck className="h-2.5 w-2.5 shrink-0" />
                      <span>Thông tin nhạy cảm đã bảo vệ</span>
                    </span>
                  ) : null}
                </div>
              </div>
            ) : null}

            {/* Live Human Handover & Session Lifecycle Status Pill Bar */}
            {isEscalated ? (
              <div
                data-testid="storefront-chat-status-banner"
                role="status"
                className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-amber-300/80 bg-amber-50 px-3.5 py-2 text-[11.5px] text-amber-950"
              >
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-amber-500" />
                  <p className="min-w-0 leading-snug font-medium">
                    Đang kết nối chuyên viên CSKH {BRAND_IDENTITY.fullName}...
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {priorityTierMeta ? (
                    <span
                      data-testid="storefront-chat-priority-badge"
                      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[9.5px] font-semibold whitespace-nowrap ${priorityTierMeta.badgeClass}`}
                    >
                      {priorityTierMeta.label}
                    </span>
                  ) : null}
                  {canResumeAi ? (
                    <button
                      type="button"
                      data-testid="storefront-chat-resume-ai-btn"
                      disabled={resumingAi}
                      onClick={() => void handleResumeAi()}
                      className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-[#111111]/35 bg-[#FFFFFF] px-2.5 py-1 text-[10.5px] font-semibold whitespace-nowrap text-[#111111] transition-colors hover:border-[#111111] hover:bg-[#111111] hover:text-[#FFFFFF] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <IconSparkle className="h-3 w-3 shrink-0" />
                      <span>
                        {resumingAi
                          ? 'Đang chuyển lại...'
                          : `Quay lại hỏi ${BRAND_IDENTITY.aiAssistantName}`}
                      </span>
                    </button>
                  ) : null}
                </div>
              </div>
            ) : isHumanHandling ? (
              <div
                data-testid="storefront-chat-status-banner"
                role="status"
                className="flex shrink-0 flex-col gap-1 border-b border-emerald-300/60 bg-emerald-50/95 px-3.5 py-2 text-[11.5px] text-emerald-900"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="h-2 w-2 shrink-0 rounded-full bg-[#15803D]" />
                    <p className="truncate font-medium">
                      Chuyên viên {BRAND_IDENTITY.fullName} đang trực tiếp hỗ
                      trợ bạn
                      {cleanAssignedAgentName
                        ? ` · ${cleanAssignedAgentName}`
                        : ''}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {priorityTierMeta ? (
                      <span
                        data-testid="storefront-chat-priority-badge"
                        className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[9.5px] font-semibold whitespace-nowrap ${priorityTierMeta.badgeClass}`}
                      >
                        {priorityTierMeta.label}
                      </span>
                    ) : null}
                    <span className="shrink-0 rounded-full bg-emerald-600/12 px-2 py-0.5 text-[9.5px] font-semibold whitespace-nowrap text-[#15803D]">
                      {socketConnected ? 'Trực tiếp' : 'Đồng bộ'}
                    </span>
                  </div>
                </div>
              </div>
            ) : isWaitingEvidence ? (
              <div
                data-testid="storefront-chat-status-banner"
                role="status"
                className="flex shrink-0 items-center justify-between gap-2 border-b border-amber-400/60 bg-amber-50/95 px-3.5 py-2 text-[11px] text-amber-950"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-amber-500" />
                  <p
                    title={evidenceRetakeCopy.bannerText}
                    className="truncate font-medium"
                  >
                    {evidenceRetakeCopy.bannerText}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={isUploadDisabled}
                  onClick={() =>
                    openEvidenceAttachmentPicker(ChatAttachmentType.AUTO, {
                      openFileDialog: true,
                    })
                  }
                  className="shrink-0 cursor-pointer rounded-full bg-[#111111] px-2.5 py-1 text-[10px] font-semibold whitespace-nowrap text-[#FFFFFF] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
                >
                  Tải ảnh ngay
                </button>
              </div>
            ) : isClosed ? (
              <div
                data-testid="storefront-chat-status-banner"
                role="status"
                className={`flex shrink-0 items-center justify-between gap-2 border-b px-3.5 py-2 text-[11.5px] ${
                  isAutoResolved || Boolean(compensationResult)
                    ? 'border-emerald-300/70 bg-emerald-50/95 text-[#15803D]'
                    : 'border-[#E5E5E3] bg-[#F6F6F5] text-[#111111]'
                }`}
              >
                <p className="truncate font-medium">
                  {activeStatus === ChatSessionStatus.FLAGGED_ABUSE
                    ? 'Cuộc trò chuyện tạm khóa theo chính sách.'
                    : activeStatus === ChatSessionStatus.ARCHIVED
                      ? 'Cuộc trò chuyện đã được lưu trữ.'
                      : compensationResult
                        ? '✓ Khiếu nại đã được giải quyết & hoàn tất đền bù.'
                        : isAutoResolved
                          ? '✓ Vấn đề đã được giải quyết thành công.'
                          : 'Cuộc trò chuyện này đã kết thúc.'}
                </p>
                <button
                  type="button"
                  disabled={creatingSession}
                  onClick={() => void handleCreateNewSession()}
                  className="shrink-0 cursor-pointer rounded-full bg-[#111111] px-2.5 py-1 text-[10px] font-medium whitespace-nowrap text-[#FFFFFF]"
                >
                  + Tin mới
                </button>
              </div>
            ) : statusNotice ? (
              <div
                role="status"
                className="flex shrink-0 items-center justify-between gap-2 border-b border-[#E5E5E3] bg-[#F6F6F5] px-3.5 py-1.5 text-[11px] text-[#666660]"
              >
                <span className="truncate">
                  {sanitizeStorefrontChatBubbleText(statusNotice)}
                </span>
                <button
                  type="button"
                  aria-label="Đóng thông báo"
                  onClick={() => setStatusNotice(null)}
                  className="flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-[#666660] hover:bg-[#E5E5E3] hover:text-[#111111]"
                >
                  <IconClose className="h-3 w-3" />
                </button>
              </div>
            ) : null}

            {/* Progressive Abuse Guard Banner (WARN / UPLOAD_COOLDOWN / SESSION_LOCKED) */}
            {abuseBannerUi.visible && abuseBannerUi.testId ? (
              <div
                data-testid={abuseBannerUi.testId}
                role={
                  abuseBannerUi.effectiveLevel === AbuseRestrictionLevel.WARN
                    ? 'status'
                    : 'alert'
                }
                className={`flex shrink-0 items-start gap-2 border-b px-3.5 py-2.5 text-[11px] ${
                  abuseBannerUi.tone === 'rose'
                    ? 'border-[#C81E1E]/35 bg-[#FEF2F2] text-[#C81E1E]'
                    : 'border-amber-300 bg-amber-50 text-amber-950'
                }`}
              >
                {abuseBannerUi.tone === 'rose' ? (
                  <IconLock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#C81E1E]" />
                ) : (
                  <IconAlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700" />
                )}
                <div className="min-w-0 flex-1">
                  <p className="leading-snug font-semibold tabular-nums">
                    {abuseBannerUi.title}
                  </p>
                  {abuseBannerUi.description ? (
                    <p className="mt-0.5 text-[10.5px] leading-snug opacity-90">
                      {abuseBannerUi.description}
                    </p>
                  ) : null}
                </div>
              </div>
            ) : null}

            {/* Messenger Conversation Thread */}
            <div
              ref={messagesContainerRef}
              data-lenis-prevent=""
              className="sf-chat-scroll flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain px-3.5 pt-4 pb-5"
            >
              {/* Centered Contact Intro (Messenger/Instagram DM Style when fresh) */}
              {!hasUserMessages && !loadingDetail ? (
                <div className="mb-4 flex shrink-0 flex-col items-center pt-1 text-center">
                  <div className="flex h-12 w-12 items-center justify-center rounded-full bg-[#111111] text-[#FFFFFF] shadow-[0_8px_22px_-8px_rgba(17,17,17,0.4)] ring-2 ring-[#E5E5E3]">
                    <IconSparkle className="h-5 w-5" />
                  </div>
                  <p className="mt-2 text-[14px] font-semibold text-[#111111]">
                    {BRAND_IDENTITY.aiAssistantName}
                  </p>
                  <p className="mt-0.5 text-[11.5px] text-[#666660]">
                    Tư vấn số đo, phối đồ còn hàng &amp; đổi size 7–14 ngày
                  </p>

                  {/* Compact Body Profile Context Pill */}
                  <div className="mt-2.5">
                    {bodyProfile ? (
                      <div
                        data-testid="storefront-chat-body-profile-pill"
                        className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-[#E5E5E3] bg-[#FFFFFF] px-3 py-1 text-[11px] text-[#666660] shadow-2xs"
                      >
                        <IconRuler className="h-3 w-3 shrink-0 text-[#111111]" />
                        <span className="truncate">
                          <strong className="font-semibold text-[#111111]">
                            {bodyProfile.heightCm}cm · {bodyProfile.weightKg}kg
                          </strong>{' '}
                          · {formatFitPreferenceLabel(bodyProfile.fitPreference)}
                          {bodyProfile.recommendedSize
                            ? ` · Size ${bodyProfile.recommendedSize}`
                            : ''}
                        </span>
                      </div>
                    ) : (
                      <button
                        type="button"
                        data-testid="storefront-chat-body-profile-pill"
                        disabled={isComposerDisabled}
                        onClick={() =>
                          void handleSendMessage(
                            'Tư vấn size theo chiều cao cân nặng',
                          )
                        }
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[#E5E5E3] bg-[#FFFFFF] px-3 py-1 text-[11px] font-medium text-[#111111] transition-colors hover:border-[#111111] hover:bg-[#F6F6F5] disabled:opacity-50"
                      >
                        <IconRuler className="h-3 w-3 shrink-0 text-[#111111]" />
                        <span>Tư vấn theo số đo của bạn</span>
                      </button>
                    )}
                  </div>
                </div>
              ) : null}

              {/* Centered Date Divider Pill */}
              {!loadingDetail ? (
                <div className="mb-3 flex shrink-0 justify-center">
                  <span className="rounded-full bg-[#E5E5E3]/80 px-2.5 py-0.5 text-[10px] font-medium text-[#666660]">
                    Hôm nay
                  </span>
                </div>
              ) : null}

              {loadingDetail ? (
                <div
                  role="status"
                  aria-live="polite"
                  className="shrink-0 space-y-3 py-2"
                >
                  <div className="flex items-end gap-2">
                    <div className="sf-chat-shimmer h-7 w-7 shrink-0 rounded-full" />
                    <div className="sf-chat-shimmer h-14 w-3/4 rounded-[20px] rounded-bl-[5px]" />
                  </div>
                  <div className="flex justify-end">
                    <div className="sf-chat-shimmer h-10 w-1/2 rounded-[20px] rounded-br-[5px]" />
                  </div>
                </div>
              ) : null}

              {/* Message Bubbles List */}
              <div className="shrink-0 space-y-2.5">
                {displayMessages.map((msg, idx) => {
                  if (msg.senderType === ChatSenderType.SYSTEM) {
                    const safeSystemContent = sanitizeStorefrontChatBubbleText(
                      msg.content,
                    );
                    if (
                      isDuplicateCompensationSystemMessage(
                        safeSystemContent,
                        compensationResult,
                      )
                    ) {
                      return null;
                    }
                    const systemTokens = tokenizeSystemMessageWithInternalLinks(
                      safeSystemContent,
                    );
                    const hasInternalLink = systemTokens.some(
                      (tok) => tok.kind === 'link',
                    );
                    const trimmedSystemContent = safeSystemContent.trim();
                    const isCompactSingleLineSystem =
                      !hasInternalLink &&
                      !trimmedSystemContent.includes('\n') &&
                      trimmedSystemContent.length <= 52;
                    return (
                      <div key={msg.id} className="my-2 flex justify-center">
                        <div
                          data-testid="storefront-chat-system-message"
                          className={
                            isCompactSingleLineSystem
                              ? 'max-w-[90%] rounded-2xl border border-[#E5E5E3] bg-[#FFFFFF] px-3.5 py-1.5 text-center text-[11px] leading-[1.5] text-[#666660]'
                              : 'w-full max-w-[92%] rounded-2xl border border-[#E5E5E3] bg-[#FFFFFF] px-3.5 py-2.5 text-left text-[11.5px] leading-[1.55] text-[#666660] shadow-[0_1px_2px_rgba(17,17,17,0.04)] whitespace-pre-line break-words'
                          }
                        >
                          {systemTokens.map((tok, tokenIdx) =>
                            tok.kind === 'link' ? (
                              <Link
                                key={`${msg.id}-link-${tokenIdx}`}
                                href={tok.href}
                                data-testid="storefront-chat-system-inline-link"
                                onClick={() => onOpenChange(false)}
                                className="mx-1 inline-flex items-center gap-0.5 rounded-full border border-[#111111] bg-[#111111] px-2 py-0.5 text-[10.5px] font-medium whitespace-nowrap text-[#FFFFFF] align-baseline transition-colors hover:bg-[#27272A]"
                              >
                                {tok.label}
                              </Link>
                            ) : (
                              <span key={`${msg.id}-text-${tokenIdx}`}>
                                {tok.value}
                              </span>
                            ),
                          )}
                        </div>
                      </div>
                    );
                  }

                  const isUser = msg.senderType === ChatSenderType.USER;
                  const isHumanAgent =
                    msg.senderType === ChatSenderType.HUMAN_AGENT;
                  const isAiAssistant =
                    msg.senderType === ChatSenderType.AI_ASSISTANT;
                  const prevMsg = idx > 0 ? displayMessages[idx - 1] : null;
                  const nextMsg =
                    idx < displayMessages.length - 1
                      ? displayMessages[idx + 1]
                      : null;
                  const isFirstInGroup =
                    !prevMsg || prevMsg.senderType !== msg.senderType;
                  const isLastInGroup =
                    !nextMsg || nextMsg.senderType !== msg.senderType;

                  const cleanSenderName = stripInternalRoleSuffix(
                    msg.senderName,
                  );
                  const isStreamMsg = isStreamingPlaceholderMessage(msg);
                  const showCsatControls =
                    isAiAssistant &&
                    !msg.isWelcome &&
                    !msg.isError &&
                    !isStreamMsg &&
                    Boolean(activeSessionId);
                  const hasProducts =
                    !isUser &&
                    Boolean(msg.recommendedProducts) &&
                    (msg.recommendedProducts?.length ?? 0) > 0;
                  const rawSizeExchangeCards = !isUser
                    ? msg.sizeExchangeCards && msg.sizeExchangeCards.length > 0
                      ? msg.sizeExchangeCards
                      : extractSizeExchangeCards(msg.actionCards)
                    : [];
                  const sizeExchangeCards = !isUser
                    ? filterDeduplicatedSizeExchangeCardsForMessage(
                        msg.id,
                        rawSizeExchangeCards,
                        displayMessages,
                      )
                    : [];
                  const hasSizeExchangeCards = sizeExchangeCards.length > 0;
                  const showroomAvailability = !isUser
                    ? extractShowroomAvailabilityFromMessage(msg)
                    : null;
                  const orderConfirmationCard = !isUser
                    ? extractOrderConfirmationCardFromMessage(msg)
                    : null;
                  const showConfirmResolvedBtn = shouldShowConfirmResolvedButton(
                    msg,
                    activeSession,
                    displayMessages,
                  );

                  if (isUser) {
                    const isLatestUser = msg.id === lastUserMsgId;
                    return (
                      <div
                        key={msg.id}
                        className="sf-chat-msg-in flex flex-col items-end"
                      >
                        <div
                          className={`max-w-[78%] bg-[#111111] px-3.5 py-2.5 text-[13.5px] leading-[1.5] text-[#FFFFFF] shadow-[0_2px_8px_-2px_rgba(17,17,17,0.22)] ${
                            isFirstInGroup && isLastInGroup
                              ? 'rounded-[20px] rounded-br-[5px]'
                              : isFirstInGroup
                                ? 'rounded-[20px] rounded-br-[6px]'
                                : isLastInGroup
                                  ? 'rounded-[20px] rounded-tr-[6px] rounded-br-[5px]'
                                  : 'rounded-[20px] rounded-r-[6px]'
                          }`}
                        >
                          {msg.content ? (
                            <p className="whitespace-pre-line">{msg.content}</p>
                          ) : null}
                          {renderMessageAttachments(msg.attachments, 'dark')}
                        </div>

                        {isLastInGroup && msg.createdAt ? (
                          <div className="mt-1 flex items-center gap-1 pr-1 text-[10px] text-[#666660]">
                            <span>{formatMessageTime(msg.createdAt)}</span>
                            {isLatestUser ? (
                              <>
                                <span>·</span>
                                <IconCheckDouble className="h-3 w-3 text-[#111111]" />
                                <span>
                                  {sending && msg.isOptimistic
                                    ? 'Đang gửi'
                                    : 'Đã xem'}
                                </span>
                              </>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    );
                  }

                  return (
                    <div
                      key={msg.id}
                      className="sf-chat-msg-in flex flex-col items-start"
                    >
                      {/* Optional sender micro-label for Human Agent or Security Shield */}
                      {(isHumanAgent && isFirstInGroup) ||
                      msg.blockedInjection ? (
                        <div className="mb-1 flex items-center gap-1.5 pl-9 text-[10.5px]">
                          {isHumanAgent ? (
                            <span className="font-medium text-[#15803D]">
                              {cleanSenderName
                                ? `Chuyên viên ${cleanSenderName}`
                                : 'Chuyên viên TryVibe'}
                            </span>
                          ) : null}
                          {msg.blockedInjection ? (
                            <span className="rounded-full bg-[#E5E5E3] px-2 py-0.5 text-[9.5px] font-medium text-[#111111]">
                              Bảo vệ dữ liệu
                            </span>
                          ) : null}
                        </div>
                      ) : null}

                      {/* Avatar + Incoming Bubble Row */}
                      <div className="flex w-full items-end gap-2">
                        {isLastInGroup ? (
                          <div
                            aria-hidden="true"
                            className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full shadow-2xs ${
                              isHumanAgent
                                ? 'bg-[#15803D] text-emerald-50'
                                : 'bg-[#111111] text-[#FFFFFF]'
                            }`}
                          >
                            {isHumanAgent ? (
                              <IconHeadset className="h-3.5 w-3.5" />
                            ) : (
                              <IconSparkle className="h-3.5 w-3.5" />
                            )}
                          </div>
                        ) : (
                          <div className="w-7 shrink-0" aria-hidden="true" />
                        )}

                        <div
                          data-testid={
                            isStreamMsg
                              ? 'storefront-chat-stream-bubble'
                              : undefined
                          }
                          className={`min-w-0 max-w-[82%] px-3.5 py-2.5 text-[13.5px] leading-[1.52] shadow-[0_1px_2px_rgba(17,17,17,0.05)] ${
                            isFirstInGroup && isLastInGroup
                              ? 'rounded-[20px] rounded-bl-[5px]'
                              : isFirstInGroup
                                ? 'rounded-[20px] rounded-bl-[6px]'
                                : isLastInGroup
                                  ? 'rounded-[20px] rounded-tl-[6px] rounded-bl-[5px]'
                                  : 'rounded-[20px] rounded-l-[6px]'
                          } ${
                            isHumanAgent
                              ? 'bg-emerald-50 text-emerald-950 ring-1 ring-emerald-700/20'
                              : msg.isError
                                ? 'bg-[#FEF2F2] text-[#C81E1E] ring-1 ring-[#C81E1E]/25'
                                : 'bg-[#FFFFFF] text-[#111111] ring-1 ring-[#E5E5E3]'
                          }`}
                        >
                          <StorefrontChatMarkdown
                            content={sanitizeStorefrontChatBubbleText(
                              msg.content,
                            )}
                            tone={
                              msg.isError ||
                              isRawSqlOrPgliteErrorMessage(msg.content)
                                ? 'error'
                                : isHumanAgent
                                  ? 'human'
                                  : 'assistant'
                            }
                          />
                          {msg.isStreaming ? (
                            <span
                              aria-hidden="true"
                              data-testid="storefront-chat-stream-cursor"
                              className="mt-1 inline-flex items-center gap-1.5 text-[10px] text-[#666660]"
                            >
                              <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-[#111111]" />
                              <span>Đang hoàn thiện câu trả lời…</span>
                            </span>
                          ) : null}
                          {renderMessageAttachments(msg.attachments, 'light')}

                          {/* Inline OTP Trigger CTA when AI asks Guest to verify order */}
                          {msg.requiresOrderVerification &&
                          !isAuthenticated &&
                          !verifiedOrderScope &&
                          !isClosed ? (
                            <div className="mt-2 border-t border-[#E5E5E3] pt-2">
                              <button
                                type="button"
                                data-testid="storefront-chat-inline-otp-cta"
                                onClick={() =>
                                  openGuestOtpPanel({
                                    reason:
                                      'Nhập mã đơn hàng và email/SĐT đặt hàng để nhận mã OTP 6 số đối soát ngay.',
                                  })
                                }
                                className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-[#111111] px-3 py-1 text-[11px] font-medium text-[#FFFFFF] transition-opacity hover:opacity-90"
                              >
                                <IconShieldCheck className="h-3.5 w-3.5 shrink-0" />
                                <span>Xác thực mã đơn bằng OTP</span>
                              </button>
                            </div>
                          ) : null}

                          {/* 1-Click Retry Button on Error Bubble */}
                          {msg.isError ? (
                            <div className="mt-2 flex items-center pt-1.5 border-t border-[#C81E1E]/15">
                              <button
                                type="button"
                                data-testid="storefront-chat-retry-btn"
                                disabled={sending}
                                onClick={() => handleRetryFailedMessage(msg.id)}
                                className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-[#C81E1E] px-3 py-1 text-[11px] font-medium text-[#FFFFFF] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                              >
                                <IconRefresh className="h-3 w-3" />
                                <span>Thử lại</span>
                              </button>
                            </div>
                          ) : null}
                        </div>
                      </div>

                      {/* Interactive Size Exchange Action Card(s) beneath TryVibe AI message */}
                      {hasSizeExchangeCards ? (
                        <div
                          data-testid="storefront-chat-size-exchange-cards"
                          className="mt-2 w-full space-y-2 pl-9"
                        >
                          {sizeExchangeCards.map((seCard, seIdx) => (
                            <SizeExchangeChatCard
                              key={`${msg.id}-szex-${seCard.orderCode ?? 'none'}-${seCard.orderItemId ?? seIdx}-${seCard.resolutionStatus}`}
                              card={seCard}
                              sessionId={activeSessionId}
                              sessionStatus={activeStatus}
                              assignedAgentName={
                                activeSession?.assignedAgentName ?? null
                              }
                              isAuthenticated={isAuthenticated}
                              disabled={sending || isClosed || requestingHandover}
                              requireAuthForService={requireAuthForService}
                              onSelectItem={handleSelectSizeExchangeItem}
                              onSubmitSuccess={handleSizeExchangeSubmitSuccess}
                              onRequestHumanSupport={
                                handleSizeExchangeRequestHumanSupport
                              }
                              onCloseDrawer={() => onOpenChange(false)}
                            />
                          ))}
                        </div>
                      ) : null}

                      {/* O2O Showroom Availability & 0-VND Hold Card */}
                      {showroomAvailability ? (
                        <div
                          data-testid="storefront-chat-showroom-availability-card"
                          className="mt-2 w-full pl-9"
                        >
                          <ShowroomAvailabilityCard
                            result={showroomAvailability}
                            sessionId={activeSessionId}
                            disabled={sending || isClosed}
                            onCloseDrawer={() => onOpenChange(false)}
                          />
                        </div>
                      ) : null}

                      {/* O2O Order Confirmation Rich Card */}
                      {orderConfirmationCard ? (
                        <div
                          data-testid="storefront-chat-order-confirmation-card"
                          className="mt-2 w-full pl-9"
                        >
                          <OrderConfirmationRichCard
                            card={orderConfirmationCard}
                            onCloseDrawer={() => onOpenChange(false)}
                          />
                        </div>
                      ) : null}

                      <ChatMessageRecommendationsAndCsat
                        msg={msg}
                        hasProducts={hasProducts}
                        catalogBySlug={catalogBySlug}
                        catalogById={catalogById}
                        addingQuickBagSlug={addingQuickBagSlug}
                        isLastInGroup={isLastInGroup}
                        showCsatControls={showCsatControls}
                        submittingFeedbackMsgId={submittingFeedbackMsgId}
                        expandedDislikeMsgId={expandedDislikeMsgId}
                        showConfirmResolvedBtn={showConfirmResolvedBtn}
                        confirmingResolved={confirmingResolved}
                        isResolvedSession={isResolvedSession}
                        latestHelpfulAiMsgId={latestHelpfulAiMsgId}
                        onOpenQuickBag={(item) => void handleOpenQuickBag(item)}
                        onLaunchTryOn={handleLaunchTryOn}
                        onCloseDrawer={() => onOpenChange(false)}
                        onSubmitFeedback={(targetMsg, rating, reason) =>
                          void handleSubmitFeedback(targetMsg, rating, reason)
                        }
                        onToggleDislikeReasons={(msgId) =>
                          setExpandedDislikeMsgId((curr) =>
                            curr === msgId ? null : msgId,
                          )
                        }
                        onConfirmResolved={() => void handleConfirmResolved()}
                      />
                    </div>
                  );
                })}

                {/* Uploading / Server-Redaction Scanning Bubble (never displays unredacted local blob image in transcript) */}
                {uploadingAttachment ? (
                  <div
                    role="status"
                    aria-live="polite"
                    data-testid="storefront-chat-attachment-uploading"
                    className="sf-chat-msg-in flex flex-col items-end"
                  >
                    <div className="inline-flex max-w-[82%] items-center gap-2.5 rounded-[20px] rounded-br-[5px] bg-[#111111] px-3.5 py-2.5 text-[12px] leading-snug text-[#FFFFFF] shadow-[0_2px_8px_-2px_rgba(17,17,17,0.22)]">
                      <span
                        aria-hidden="true"
                        className="h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-[#FFFFFF] border-t-transparent"
                      />
                      <span className="text-[#FFFFFF]">
                        {STOREFRONT_CHAT_ATTACHMENT_UPLOADING_COPY_VI}
                      </span>
                    </div>
                  </div>
                ) : null}

                {/* Live Human Agent 3-Dot Typing Bubble */}
                {agentTyping.active ? (
                  <div
                    data-testid="storefront-chat-typing-indicator"
                    role="status"
                    aria-live="polite"
                    className="sf-chat-msg-in flex items-end gap-2"
                  >
                    <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#15803D] text-emerald-50">
                      <IconHeadset className="h-3.5 w-3.5" />
                    </div>
                    <div className="inline-flex items-center gap-2 rounded-[20px] rounded-bl-[5px] bg-emerald-50 px-3.5 py-2.5 ring-1 ring-emerald-700/20">
                      <span className="flex items-center gap-1">
                        <span className="sf-chat-typing-dot h-1.5 w-1.5 rounded-full bg-[#15803D]" />
                        <span
                          className="sf-chat-typing-dot h-1.5 w-1.5 rounded-full bg-[#15803D]"
                          style={{ animationDelay: '160ms' }}
                        />
                        <span
                          className="sf-chat-typing-dot h-1.5 w-1.5 rounded-full bg-[#15803D]"
                          style={{ animationDelay: '320ms' }}
                        />
                      </span>
                      <span className="text-[11px] text-[#15803D]">
                        {cleanTypingAgentName
                          ? `${cleanTypingAgentName} đang nhập`
                          : 'Đang nhập'}
                      </span>
                    </div>
                  </div>
                ) : null}

                {/* Classic Messenger 3-Dot Typing Wave Bubble (AI Responding / Pipeline Stage) */}
                {(sending || (aiTypingActive && !isHumanHandling)) &&
                !hasVisibleStreamBubble ? (
                  <div
                    role="status"
                    aria-live="polite"
                    data-testid="storefront-chat-loading-skeleton"
                    className="sf-chat-msg-in flex items-end gap-2"
                  >
                    <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#111111] text-[#FFFFFF]">
                      <IconSparkle className="h-3.5 w-3.5" />
                    </div>
                    <div className="inline-flex items-center gap-2.5 rounded-[20px] rounded-bl-[5px] bg-[#FFFFFF] px-3.5 py-2.5 shadow-[0_1px_2px_rgba(17,17,17,0.05)] ring-1 ring-[#E5E5E3]">
                      <span className="flex items-center gap-1">
                        <span className="sf-chat-typing-dot h-1.5 w-1.5 rounded-full bg-[#111111]" />
                        <span
                          className="sf-chat-typing-dot h-1.5 w-1.5 rounded-full bg-[#111111]"
                          style={{ animationDelay: '160ms' }}
                        />
                        <span
                          className="sf-chat-typing-dot h-1.5 w-1.5 rounded-full bg-[#111111]"
                          style={{ animationDelay: '320ms' }}
                        />
                      </span>
                      <span
                        data-testid="storefront-chat-typing-stage"
                        className="text-[11px] text-[#666660]"
                      >
                        {aiTypingStatusLabel}
                      </span>
                    </div>
                  </div>
                ) : null}
              </div>

              {/* Verified Order Proof & Return Policy Card (hidden once RMA exists or CSKH escalated/handling) */}
              {showVerifiedOrderProofCard && verifiedOrderContext ? (
                <div
                  data-testid="storefront-chat-verified-order-card"
                  role="status"
                  className="sf-chat-panel-reveal mt-3 shrink-0 overflow-hidden rounded-[20px] border border-[#E5E5E3] bg-[#FFFFFF] p-3.5 text-[#111111] shadow-[0_10px_24px_-16px_rgba(17,17,17,0.18)]"
                >
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <span className="inline-flex items-center gap-1.5 font-mono text-[9.5px] font-semibold tracking-[0.12em] uppercase text-[#111111]">
                      <IconShieldCheck className="h-3.5 w-3.5 shrink-0 text-[#111111]" />
                      <span>Đối chiếu đơn hàng</span>
                    </span>
                    <span
                      data-testid="storefront-chat-verified-order-eligibility-badge"
                      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-semibold whitespace-nowrap ${
                        verifiedOrderContext.returnPolicy.eligible
                          ? 'border-[#15803D]/35 bg-emerald-50 text-[#15803D]'
                          : 'border-[#C81E1E]/35 bg-[#FEF2F2] text-[#C81E1E]'
                      }`}
                    >
                      {verifiedOrderContext.returnPolicy.eligible
                        ? '✓ Đủ điều kiện đổi trả'
                        : verifiedOrderContext.returnPolicy.reasonCode ===
                            OrderReturnEligibilityReason.WINDOW_EXPIRED
                          ? '✕ Quá hạn đổi trả'
                          : '✕ Chưa đủ điều kiện đổi trả'}
                    </span>
                  </div>

                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    {verifiedOrderContext.orderCode ? (
                      <span className="rounded-full border border-[#E5E5E3] bg-[#FFFFFF] px-2.5 py-0.5 font-mono text-[11px] font-bold whitespace-nowrap text-[#111111] tabular-nums">
                        #{verifiedOrderContext.orderCode}
                      </span>
                    ) : null}
                    <span className="rounded-full border border-[#E5E5E3] bg-[#F6F6F5] px-2 py-0.5 text-[10.5px] font-medium whitespace-nowrap text-[#111111]">
                      {formatVerifiedOrderStatusVi(
                        verifiedOrderContext.orderStatus,
                      )}
                    </span>
                    {typeof verifiedOrderContext.grandTotalVnd === 'number' &&
                    verifiedOrderContext.grandTotalVnd > 0 ? (
                      <span className="rounded-full border border-[#E5E5E3] bg-[#FFFFFF] px-2 py-0.5 font-mono text-[10.5px] font-semibold whitespace-nowrap text-[#111111] tabular-nums">
                        {FORMAT_VND(verifiedOrderContext.grandTotalVnd)}
                      </span>
                    ) : null}
                  </div>

                  <div className="mt-2.5 grid grid-cols-2 gap-2 rounded-xl border border-[#E5E5E3] bg-[#F6F6F5] px-3 py-2 text-[10.5px]">
                    <div>
                      <span className="block text-[9.5px] text-[#666660]">
                        Hạn đổi trả áp dụng
                      </span>
                      <strong className="mt-0.5 block font-mono font-semibold whitespace-nowrap text-[#111111] tabular-nums">
                        {verifiedOrderContext.returnPolicy.windowDays} ngày
                      </strong>
                    </div>
                    <div>
                      <span className="block text-[9.5px] text-[#666660]">
                        Thời gian từ ngày nhận
                      </span>
                      <strong className="mt-0.5 block font-mono font-semibold whitespace-nowrap text-[#111111] tabular-nums">
                        {verifiedOrderContext.returnPolicy.daysSinceDelivery !=
                        null
                          ? `${verifiedOrderContext.returnPolicy.daysSinceDelivery} ngày`
                          : 'Chưa ghi nhận giao'}
                      </strong>
                    </div>
                  </div>

                  {verifiedOrderContext.returnPolicy.summaryVi ? (
                    <p className="mt-2 text-[11px] leading-snug text-[#666660]">
                      {verifiedOrderContext.returnPolicy.summaryVi}
                    </p>
                  ) : null}

                  {verifiedOrderContext.returnPolicy.eligible &&
                  !hasActiveSessionRma &&
                  !isEscalated &&
                  !isHumanHandling &&
                  !isClosed &&
                  !abuseBannerUi.disableHandover ? (
                    <div className="mt-2.5 flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        data-testid="storefront-chat-escalate-verified-return-btn"
                        disabled={requestingHandover}
                        onClick={() =>
                          void handleSubmitStructuredHandover({
                            complaintCategory: ChatComplaintCategory.DAMAGE_RMA,
                            orderCode:
                              verifiedOrderContext.orderCode ?? undefined,
                            note: `Xác nhận gửi chuyên viên CSKH duyệt hỗ trợ đổi trả cho đơn #${verifiedOrderContext.orderCode ?? ''}.`,
                          })
                        }
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-[#111111] px-3.5 py-1.5 text-[11px] font-semibold whitespace-nowrap text-[#FFFFFF] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <IconHeadset className="h-3.5 w-3.5 shrink-0" />
                        <span>
                          {requestingHandover
                            ? 'Đang gửi chuyên viên...'
                            : 'Gửi chuyên viên CSKH duyệt hỗ trợ'}
                        </span>
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {/* DB-First Quick Order Picker Chips (1-Tap Order Check without Re-uploading) */}
              {quickOrderPickerUi.visible ? (
                <div
                  data-testid="storefront-chat-quick-order-picker"
                  role="region"
                  aria-label="Chọn nhanh đơn hàng gần đây của bạn"
                  className="sf-chat-panel-reveal mt-3 shrink-0 rounded-[20px] border border-[#E5E5E3] bg-[#FFFFFF] p-3 text-[#111111] shadow-[0_6px_18px_-14px_rgba(17,17,17,0.16)]"
                >
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-[#111111]">
                      <IconSparkle className="h-3.5 w-3.5 shrink-0 text-[#111111]" />
                      <span>{quickOrderPickerUi.title}</span>
                    </span>
                    <span className="shrink-0 text-[10px] whitespace-nowrap text-[#666660]">
                      Chạm 1 lần
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {quickOrderPickerUi.items.map((item) => (
                      <button
                        key={item.orderCode}
                        type="button"
                        data-testid={`storefront-chat-quick-order-chip-${item.orderCode}`}
                        disabled={isComposerDisabled}
                        title={
                          item.primaryItemName
                            ? `${item.chipLabel} — ${item.primaryItemName}`
                            : item.chipLabel
                        }
                        onClick={() =>
                          void handleSendMessage(item.promptMessage, {
                            orderCode: item.orderCode,
                          })
                        }
                        className={`inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1.5 text-left text-[11px] font-medium transition-all active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 ${
                          item.returnEligible
                            ? 'border-[#15803D]/35 bg-[#FFFFFF] text-[#111111] hover:border-[#111111] hover:bg-[#111111] hover:text-[#FFFFFF]'
                            : 'border-[#E5E5E3] bg-[#FFFFFF] text-[#111111] hover:border-[#111111] hover:bg-[#111111] hover:text-[#FFFFFF]'
                        }`}
                      >
                        <span className="font-mono text-[10.5px] font-semibold whitespace-nowrap tabular-nums">
                          #{item.orderCode}
                        </span>
                        <span className="opacity-50">·</span>
                        <span className="truncate">{item.statusLabel}</span>
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}

              {/* Gentle Zero-Order Account Hint Strip */}
              {quickOrderPickerUi.showZeroOrderHint &&
              quickOrderPickerUi.zeroOrderHintText ? (
                <div
                  data-testid="storefront-chat-zero-order-hint"
                  role="status"
                  className="sf-chat-panel-reveal mt-2.5 flex shrink-0 items-start gap-2 rounded-2xl border border-[#E5E5E3] bg-[#FFFFFF] px-3 py-2 text-[11px] leading-snug text-[#666660]"
                >
                  <IconShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#111111]" />
                  <span>{quickOrderPickerUi.zeroOrderHintText}</span>
                </div>
              ) : null}

              {/* Branch B (WAITING_EVIDENCE / IMAGE_QUALITY_POOR / NON_RECEIPT_IMAGE / AMBIGUOUS_RECEIPT) Guided Evidence Checklist Card */}
              {showWaitingEvidenceCard ? (
                <div
                  data-testid="storefront-chat-waiting-evidence-card"
                  role="status"
                  className="sf-chat-panel-reveal mt-3 shrink-0 rounded-[20px] border border-amber-300 bg-amber-50 p-3 text-amber-950 shadow-[0_6px_20px_-14px_rgba(180,83,9,0.22)]"
                >
                  {clarificationProgressUi.visible &&
                  clarificationProgressUi.stepLabel ? (
                    <div
                      data-testid="storefront-chat-clarification-progress"
                      className="mb-2.5 rounded-xl border border-amber-300/70 bg-[#FFFFFF] px-2.5 py-2"
                    >
                      <div className="flex items-center justify-between gap-2 text-[10.5px]">
                        <span className="font-semibold text-[#111111] tabular-nums">
                          {clarificationProgressUi.stepLabel}
                        </span>
                        <span className="text-[10px] font-medium text-[#666660] tabular-nums">
                          Còn {clarificationProgressUi.maxTurns - clarificationProgressUi.turnsUsed}{' '}
                          lượt bổ sung
                        </span>
                      </div>
                      <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-[#E5E5E3]">
                        <div
                          className="h-full rounded-full bg-[#111111] transition-all duration-300"
                          style={{ width: `${clarificationProgressUi.percent}%` }}
                        />
                      </div>
                      {clarificationProgressUi.hintText ? (
                        <p className="mt-1.5 text-[10px] leading-snug text-[#666660]">
                          {clarificationProgressUi.hintText}
                        </p>
                      ) : null}
                    </div>
                  ) : null}
                  <div className="flex items-start gap-2">
                    <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-amber-100 text-amber-800">
                      <IconImage className="h-3.5 w-3.5" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="text-[12px] font-semibold text-amber-950">
                        {evidenceRetakeCopy.title}
                      </p>
                      <p className="mt-0.5 text-[11px] leading-snug text-amber-900">
                        {evidenceRetakeCopy.description}
                      </p>
                    </div>
                  </div>
                  <ul className="mt-2 space-y-1 pl-8 text-[10.5px] text-amber-900">
                    <li className="flex items-center gap-1.5">
                      <IconCheck className="h-3 w-3 shrink-0 text-amber-700" />
                      <span>
                        Chụp rõ số tiền, mã đơn hàng/biên lai hoặc chi tiết sản
                        phẩm
                      </span>
                    </li>
                    <li className="flex items-center gap-1.5">
                      <IconCheck className="h-3 w-3 shrink-0 text-amber-700" />
                      <span>
                        Đủ ánh sáng, không rung mờ hay bị cắt góc nội dung
                      </span>
                    </li>
                    <li className="flex items-center gap-1.5">
                      <IconShieldCheck className="h-3 w-3 shrink-0 text-[#15803D]" />
                      <span>
                        Tự động che thông tin nhạy cảm trước khi lưu trữ
                      </span>
                    </li>
                  </ul>
                  <div className="mt-2.5 flex flex-wrap items-center gap-1.5 pl-8">
                    <button
                      type="button"
                      data-testid="storefront-chat-waiting-evidence-upload-btn"
                      disabled={isUploadDisabled}
                      onClick={() =>
                        openEvidenceAttachmentPicker(ChatAttachmentType.AUTO, {
                          prefillOrderCode:
                            latestAttachment?.orderCode ??
                            activeSession?.attributedOrderCode ??
                            undefined,
                          openFileDialog: true,
                        })
                      }
                      className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-[#111111] px-3 py-1.5 text-[11px] font-medium whitespace-nowrap text-[#FFFFFF] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      <IconImage className="h-3.5 w-3.5 shrink-0" />
                      <span>
                        {clarificationProgressUi.visible
                          ? clarificationProgressUi.ctaLabel
                          : 'Chọn lại ảnh hóa đơn / sản phẩm rõ nét'}
                      </span>
                    </button>
                  </div>
                </div>
              ) : null}

              {/* Green ✓ ĐÃ GIẢI QUYẾT Compensation & Voucher Celebratory Card */}
              {compensationResult ? (
                <div
                  data-testid="storefront-chat-compensation-card"
                  role="status"
                  className="sf-chat-panel-reveal mt-3 shrink-0 overflow-hidden rounded-[20px] border border-[#15803D]/35 bg-emerald-50 p-3.5 text-emerald-950 shadow-[0_12px_28px_-16px_rgba(21,128,61,0.28)]"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-[#15803D] px-2.5 py-1 text-[10.5px] font-semibold tracking-[0.06em] whitespace-nowrap text-[#FFFFFF]">
                      <span>
                        {isResolvedSession
                          ? '✓ ĐÃ GIẢI QUYẾT'
                          : '✓ ĐÃ GHI NHẬN ĐỀN BÙ'}
                      </span>
                    </span>
                    <span className="font-mono text-[10px] whitespace-nowrap text-[#15803D] tabular-nums">
                      {formatSessionTimestamp(compensationResult.executedAt)}
                    </span>
                  </div>

                  <p className="mt-2.5 text-[13px] leading-snug font-semibold text-emerald-950">
                    {formatCompensationOrderSummary(compensationResult)}
                  </p>
                  <p className="mt-0.5 text-[11px] text-emerald-900">
                    Chuyên viên {BRAND_IDENTITY.fullName} đã hoàn tất xử lý và ghi nhận kết
                    quả trực tiếp vào đơn hàng của quý khách.
                  </p>

                  {compensationResult.voucherCode ? (
                    <div className="mt-3 rounded-2xl border border-[#E5E5E3] bg-[#FFFFFF] p-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1 text-[10px] font-semibold tracking-[0.08em] uppercase text-[#111111]">
                          <IconTicket className="h-3 w-3 shrink-0" />
                          <span>Voucher tri ân đền bù</span>
                        </span>
                        {compensationResult.voucherAmountVnd > 0 ? (
                          <span className="rounded-full bg-[#111111] px-2 py-0.5 font-mono text-[10.5px] font-semibold whitespace-nowrap text-[#FFFFFF] tabular-nums">
                            {FORMAT_VND(compensationResult.voucherAmountVnd)}
                          </span>
                        ) : null}
                      </div>

                      <div className="mt-2 flex items-center justify-between gap-2 rounded-xl border border-dashed border-[#D4D4D0] bg-[#F6F6F5] px-2.5 py-1.5">
                        <code
                          data-testid="storefront-chat-compensation-voucher-code"
                          className="truncate font-mono text-[12.5px] font-bold tracking-wider text-[#111111]"
                        >
                          {compensationResult.voucherCode}
                        </code>
                        <button
                          type="button"
                          data-testid="storefront-chat-copy-voucher-btn"
                          onClick={() =>
                            void handleCopyVoucherCode(
                              compensationResult.voucherCode!,
                            )
                          }
                          className={`inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full px-2.5 py-1 text-[10.5px] font-semibold whitespace-nowrap transition-colors ${
                            copiedVoucherCode === compensationResult.voucherCode
                              ? 'bg-[#15803D] text-[#FFFFFF]'
                              : 'bg-[#111111] text-[#FFFFFF] hover:bg-[#27272A]'
                          }`}
                        >
                          {copiedVoucherCode ===
                          compensationResult.voucherCode ? (
                            <>
                              <IconCheck className="h-3 w-3 shrink-0" />
                              <span>Đã sao chép</span>
                            </>
                          ) : (
                            <>
                              <IconCopy className="h-3 w-3 shrink-0" />
                              <span>Sao chép mã</span>
                            </>
                          )}
                        </button>
                      </div>

                      {compensationResult.minOrderVnd > 0 ||
                      compensationResult.voucherExpiresAt ? (
                        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1 text-[10px] text-[#666660] tabular-nums">
                          {compensationResult.minOrderVnd > 0 ? (
                            <span>
                              Áp dụng đơn từ{' '}
                              {FORMAT_VND(compensationResult.minOrderVnd)}
                            </span>
                          ) : (
                            <span />
                          )}
                          {compensationResult.voucherExpiresAt ? (
                            <span>
                              HSD:{' '}
                              {formatSessionTimestamp(
                                compensationResult.voucherExpiresAt,
                              )}
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {/* Bottom-Anchored Messenger Icebreaker Replies (Welcome state only) */}
              {!hasUserMessages &&
              activeStatus === ChatSessionStatus.ACTIVE &&
              !loadingDetail ? (
                <div
                  data-testid="storefront-chat-suggestions"
                  className="sf-chat-panel-reveal mt-auto flex shrink-0 flex-col items-end gap-1.5 pt-5"
                >
                  <button
                    type="button"
                    data-testid="storefront-chat-quick-complaint-chip"
                    disabled={isHandoverDisabled || isComposerDisabled}
                    onClick={() =>
                      openComplaintFunnel(
                        ChatComplaintCategory.PAID_BUT_CANCELLED,
                      )
                    }
                    className="inline-flex max-w-[90%] cursor-pointer items-center gap-1.5 rounded-full border border-amber-400 bg-amber-50 px-3.5 py-1.5 text-right text-[12px] font-semibold text-amber-900 shadow-2xs transition-all hover:-translate-y-0.5 hover:border-[#111111] hover:bg-[#111111] hover:text-[#FFFFFF] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <IconAlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    <span>{QUICK_COMPLAINT_SUGGESTION_LABEL}</span>
                  </button>
                  {QUICK_SUGGESTION_CHIPS.map((chip) => (
                    <button
                      key={chip}
                      type="button"
                      disabled={isComposerDisabled}
                      onClick={() => void handleSendMessage(chip)}
                      className="max-w-[85%] cursor-pointer rounded-full border border-[#E5E5E3] bg-[#FFFFFF] px-3.5 py-1.5 text-right text-[12px] font-medium text-[#111111] shadow-2xs transition-all hover:-translate-y-0.5 hover:border-[#111111] hover:bg-[#111111] hover:text-[#FFFFFF] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {chip}
                    </button>
                  ))}
                </div>
              ) : null}

              <div ref={messagesEndRef} className="h-1 shrink-0" />
            </div>

            {/* Messenger Bottom Composer Bar */}
            <div className="shrink-0 border-t border-[#E5E5E3] bg-[#FFFFFF] px-3 pt-2.5 pb-[calc(0.65rem+env(safe-area-inset-bottom))]">
              {isClosed ? (
                <div className="flex flex-col items-center gap-2 py-1 text-center">
                  <p className="text-[11.5px] text-[#666660]">
                    {compensationResult
                      ? '✓ Khiếu nại đã được giải quyết & hoàn tất đền bù.'
                      : isAutoResolved
                        ? '✓ Vấn đề đã được giải quyết. Cảm ơn quý khách.'
                        : 'Cuộc trò chuyện này đã đóng.'}
                  </p>
                  <button
                    type="button"
                    data-testid="storefront-chat-start-new-after-close"
                    disabled={creatingSession}
                    onClick={() => void handleCreateNewSession()}
                    className="cursor-pointer rounded-full bg-[#111111] px-5 py-2 text-[11.5px] font-medium text-[#FFFFFF] transition-opacity hover:opacity-90 disabled:opacity-50"
                  >
                    {creatingSession
                      ? 'Đang tạo...'
                      : '+ Bắt đầu cuộc trò chuyện mới'}
                  </button>
                </div>
              ) : (
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    void handleSendMessage(inputValue);
                  }}
                >
                  {/* Persistent Hidden File Input so 1-click upload buttons work immediately */}
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    data-testid="storefront-chat-attach-file-input"
                    onChange={(e) => {
                      const picked = e.target.files?.[0] ?? null;
                      handleSelectAttachmentFile(picked);
                      if (picked) {
                        setComplaintFunnelOpen(false);
                        setSuggestionsExpanded(false);
                        setAttachTrayOpen(true);
                      }
                    }}
                    className="sr-only"
                  />

                  {/* Expandable Quick-Reply Popover (active conversation) */}
                  {hasUserMessages &&
                  activeStatus === ChatSessionStatus.ACTIVE &&
                  suggestionsExpanded ? (
                    <div
                      data-testid="storefront-chat-suggestions"
                      className="sf-chat-panel-reveal mb-2 rounded-2xl border border-[#E5E5E3] bg-[#F6F6F5] p-2.5"
                    >
                      <div className="mb-1.5 flex items-center justify-between gap-2">
                        <span className="text-[10.5px] font-semibold text-[#111111]">
                          Gợi ý câu hỏi nhanh
                        </span>
                        <button
                          type="button"
                          aria-label="Thu gọn gợi ý"
                          onClick={() => setSuggestionsExpanded(false)}
                          className="flex h-5 w-5 cursor-pointer items-center justify-center rounded-full text-[#666660] hover:bg-[#E5E5E3] hover:text-[#111111]"
                        >
                          <IconClose className="h-3 w-3" />
                        </button>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        <button
                          type="button"
                          disabled={isHandoverDisabled || isComposerDisabled}
                          onClick={() =>
                            openComplaintFunnel(
                              ChatComplaintCategory.PAID_BUT_CANCELLED,
                            )
                          }
                          className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-amber-400 bg-amber-50 px-2.5 py-1 text-left text-[11px] font-semibold text-amber-900 transition-colors hover:border-[#111111] hover:bg-[#111111] hover:text-[#FFFFFF] disabled:opacity-50"
                        >
                          <IconAlertTriangle className="h-3 w-3 shrink-0" />
                          <span>{QUICK_COMPLAINT_SUGGESTION_LABEL}</span>
                        </button>
                        {QUICK_SUGGESTION_CHIPS.map((chip) => (
                          <button
                            key={chip}
                            type="button"
                            disabled={isComposerDisabled}
                            onClick={() => void handleSendMessage(chip)}
                            className="cursor-pointer rounded-full border border-[#E5E5E3] bg-[#FFFFFF] px-2.5 py-1 text-left text-[11px] font-medium text-[#111111] transition-colors hover:border-[#111111] hover:bg-[#111111] hover:text-[#FFFFFF] disabled:opacity-50"
                          >
                            {chip}
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : null}

                  <ChatComplaintHandoverSheet
                    open={complaintFunnelOpen}
                    isEscalated={isEscalated}
                    isHumanHandling={isHumanHandling}
                    complaintCategory={complaintCategory}
                    complaintOrderCode={complaintOrderCode}
                    complaintNote={complaintNote}
                    complaintError={complaintError}
                    requestingHandover={requestingHandover}
                    isAuthenticated={isAuthenticated}
                    verifiedOrderScope={verifiedOrderScope}
                    isUploadDisabled={isUploadDisabled}
                    isHandoverDisabled={isHandoverDisabled}
                    onClose={() => {
                      setComplaintFunnelOpen(false);
                      setComplaintError(null);
                    }}
                    onSelectCategory={(cat) => {
                      setComplaintCategory(cat);
                      setComplaintError(null);
                    }}
                    onOrderCodeChange={(val) => {
                      setComplaintOrderCode(val);
                      setComplaintError(null);
                    }}
                    onNoteChange={(val) => {
                      setComplaintNote(val);
                      setComplaintError(null);
                    }}
                    onOpenGuestOtp={(code) =>
                      openGuestOtpPanel({
                        prefillOrderCode: code,
                        reason:
                          'Xác thực OTP 6 số để hệ thống đối chiếu thanh toán đơn hàng tự động.',
                      })
                    }
                    onOpenEvidencePicker={(defaultType, prefillOrderCode) =>
                      openEvidenceAttachmentPicker(defaultType, {
                        prefillOrderCode,
                        openFileDialog: false,
                      })
                    }
                    onSubmitHandover={(opts) =>
                      void handleSubmitStructuredHandover(opts)
                    }
                  />

                  {/* Expandable Smart Auto-Detect Attachment Tray */}
                  {attachTrayOpen ? (
                    <div
                      data-testid="storefront-chat-attach-tray"
                      className="sf-chat-panel-reveal mb-2.5 rounded-2xl border border-[#E5E5E3] bg-[#F6F6F5] p-3 shadow-xs"
                    >
                      <div className="mb-2 flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-[#111111]">
                            <IconImage className="h-3.5 w-3.5 shrink-0 text-[#111111]" />
                            <span>Đính kèm ảnh hỗ trợ</span>
                          </span>
                          <p className="mt-0.5 text-[10.5px] leading-snug text-[#666660]">
                            Gửi ảnh hóa đơn, lịch sử chuyển khoản hoặc ảnh sản
                            phẩm — {BRAND_IDENTITY.aiAssistantName} tự nhận diện
                            &amp; che thông tin nhạy cảm
                          </p>
                        </div>
                        <button
                          type="button"
                          aria-label="Đóng khay tải ảnh"
                          onClick={() => {
                            setAttachTrayOpen(false);
                            setAttachError(null);
                          }}
                          className="flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-[#666660] hover:bg-[#E5E5E3] hover:text-[#111111]"
                        >
                          <IconClose className="h-3 w-3" />
                        </button>
                      </div>

                      {/* Scanning State (during upload — never shows unredacted local image) or Pre-Upload Staged Preview */}
                      {uploadingAttachment && attachFile ? (
                        <div
                          role="status"
                          data-testid="storefront-chat-attach-tray-scanning"
                          className="mb-2 flex items-center gap-2.5 rounded-xl border border-[#E5E5E3] bg-[#FFFFFF] p-2.5"
                        >
                          <span
                            aria-hidden="true"
                            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-[#E5E5E3] bg-[#F6F6F5]"
                          >
                            <span className="h-4 w-4 animate-spin rounded-full border-2 border-[#111111] border-t-transparent" />
                          </span>
                          <div className="min-w-0 flex-1">
                            <p className="text-[11px] font-semibold text-[#111111]">
                              {STOREFRONT_CHAT_ATTACHMENT_UPLOADING_COPY_VI}
                            </p>
                            <p
                              title={attachFile.name}
                              className="truncate text-[10px] text-[#666660] tabular-nums"
                            >
                              {attachFile.name} · {formatBytesCompact(attachFile.size)}
                            </p>
                          </div>
                        </div>
                      ) : attachFile && attachPreviewUrl ? (
                        <div className="mb-2 flex items-center gap-2.5 rounded-xl border border-[#E5E5E3] bg-[#FFFFFF] p-2">
                          <img
                            src={attachPreviewUrl}
                            alt={attachFile.name}
                            className="h-12 w-12 shrink-0 rounded-lg border border-[#E5E5E3] object-cover"
                          />
                          <div className="min-w-0 flex-1">
                            <p
                              title={attachFile.name}
                              className="truncate text-[11px] font-medium text-[#111111]"
                            >
                              {attachFile.name}
                            </p>
                            <p className="text-[10px] text-[#666660] tabular-nums">
                              {formatBytesCompact(attachFile.size)} · Sẵn sàng tải lên
                            </p>
                          </div>
                          <button
                            type="button"
                            disabled={uploadingAttachment}
                            onClick={() => {
                              setAttachFile(null);
                              setAttachError(null);
                              if (fileInputRef.current) {
                                fileInputRef.current.value = '';
                              }
                            }}
                            className="shrink-0 cursor-pointer rounded-full border border-[#E5E5E3] px-2 py-0.5 text-[10px] font-medium text-[#C81E1E] hover:bg-[#FEF2F2]"
                          >
                            Bỏ ảnh
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          disabled={isUploadDisabled}
                          onClick={() => fileInputRef.current?.click()}
                          className="mb-2 flex w-full cursor-pointer items-center justify-center gap-2 rounded-xl border border-dashed border-[#D4D4D0] bg-[#FFFFFF] px-3 py-2.5 text-[11px] font-medium text-[#666660] transition-colors hover:border-[#111111] hover:text-[#111111] disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          <IconImage className="h-4 w-4 text-[#111111]" />
                          <span>Chọn ảnh JPEG, PNG hoặc WebP (tối đa 5MB)</span>
                        </button>
                      )}

                      {/* Optional Order Code & Caption */}
                      <div className="mb-2 grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                        <input
                          type="text"
                          data-testid="storefront-chat-attach-order-code"
                          value={attachOrderCode}
                          onChange={(e) =>
                            setAttachOrderCode(e.target.value.toUpperCase())
                          }
                          disabled={uploadingAttachment}
                          maxLength={64}
                          placeholder="Mã đơn hàng (tùy chọn)"
                          className="w-full rounded-xl border border-[#D4D4D0] bg-[#FFFFFF] px-2.5 py-1.5 font-mono text-[11px] text-[#111111] placeholder:font-sans placeholder:text-[#666660] focus:border-[#111111] focus:outline-none disabled:opacity-60"
                        />
                        <input
                          type="text"
                          data-testid="storefront-chat-attach-caption"
                          value={attachCaption}
                          onChange={(e) => setAttachCaption(e.target.value)}
                          disabled={uploadingAttachment}
                          maxLength={300}
                          placeholder="Ghi chú ngắn (tùy chọn)"
                          className="w-full rounded-xl border border-[#D4D4D0] bg-[#FFFFFF] px-2.5 py-1.5 text-[11px] text-[#111111] placeholder:text-[#666660] focus:border-[#111111] focus:outline-none disabled:opacity-60"
                        />
                      </div>

                      {attachError ? (
                        <p
                          role="alert"
                          className="mb-2 rounded-xl border border-[#C81E1E]/25 bg-[#FEF2F2] px-2.5 py-1.5 text-[10.5px] text-[#C81E1E]"
                        >
                          {attachError}
                        </p>
                      ) : null}

                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[10px] leading-tight text-[#666660]">
                          Tự động che thông tin nhạy cảm trước khi lưu trữ
                        </span>
                        <button
                          type="button"
                          data-testid="storefront-chat-attach-submit-btn"
                          disabled={isUploadDisabled || !attachFile}
                          onClick={() => void handleUploadAttachment()}
                          className="shrink-0 cursor-pointer rounded-full bg-[#111111] px-3.5 py-1.5 text-[11px] font-medium whitespace-nowrap text-[#FFFFFF] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
                        >
                          {uploadingAttachment
                            ? 'Đang kiểm định & che thông tin...'
                            : 'Gửi ảnh đính kèm'}
                        </button>
                      </div>
                    </div>
                  ) : null}

                  {/* Single Sleek Messenger Input Row */}
                  <div className="flex items-center gap-2">
                    {hasUserMessages &&
                    activeStatus === ChatSessionStatus.ACTIVE ? (
                      <button
                        type="button"
                        data-testid="storefront-chat-suggestions-toggle"
                        aria-expanded={suggestionsExpanded}
                        aria-label="Gợi ý câu hỏi nhanh"
                        title="Gợi ý câu hỏi nhanh"
                        onClick={() => {
                          setAttachTrayOpen(false);
                          setComplaintFunnelOpen(false);
                          setSuggestionsExpanded((prev) => !prev);
                        }}
                        className={`flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors ${
                          suggestionsExpanded
                            ? 'bg-[#111111] text-[#FFFFFF]'
                            : 'bg-[#F6F6F5] text-[#666660] hover:bg-[#E5E5E3] hover:text-[#111111]'
                        }`}
                      >
                        <IconSparkle className="h-4 w-4" />
                      </button>
                    ) : null}

                    <button
                      type="button"
                      data-testid="storefront-chat-attach-btn"
                      aria-expanded={attachTrayOpen}
                      aria-label="Đính kèm ảnh hóa đơn, chuyển khoản hoặc sản phẩm"
                      title={
                        abuseBannerUi.disableUpload && abuseBannerUi.title
                          ? abuseBannerUi.title
                          : 'Đính kèm ảnh hóa đơn, chuyển khoản hoặc sản phẩm'
                      }
                      disabled={isUploadDisabled}
                      onClick={() => {
                        if (isUploadDisabled) return;
                        setSuggestionsExpanded(false);
                        setComplaintFunnelOpen(false);
                        setAttachType(ChatAttachmentType.AUTO);
                        setAttachError(null);
                        setAttachTrayOpen((prev) => !prev);
                      }}
                      className={`flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                        attachTrayOpen
                          ? 'bg-[#111111] text-[#FFFFFF]'
                          : 'bg-[#F6F6F5] text-[#666660] hover:bg-[#E5E5E3] hover:text-[#111111]'
                      }`}
                    >
                      <IconPaperclip className="h-4 w-4" />
                    </button>

                    <input
                      ref={inputRef}
                      type="text"
                      data-testid="storefront-chat-input"
                      value={inputValue}
                      onChange={(e) => handleInputChange(e.target.value)}
                      onBlur={() => emitCustomerTyping(false)}
                      disabled={isComposerDisabled}
                      maxLength={600}
                      placeholder={
                        abuseBannerUi.disableComposer
                          ? 'Phiên hỗ trợ đang tạm khóa...'
                          : abuseBannerUi.disableUpload
                            ? 'Tạm khóa tải ảnh · Bạn vẫn có thể nhắn mã đơn #ORD-...'
                            : isHumanHandling
                              ? 'Nhắn cho chuyên viên tư vấn...'
                              : isEscalated
                                ? 'Nhắn thêm chi tiết...'
                                : isWaitingEvidence
                                  ? 'Nhắn mã đơn #ORD-... hoặc tải ảnh đính kèm...'
                                  : STOREFRONT_CHAT_DEFAULT_PLACEHOLDER_VI
                      }
                      className="min-w-0 flex-1 rounded-full border border-[#E5E5E3] bg-[#F6F6F5] px-4 py-2 text-[13.5px] text-[#111111] transition-all duration-200 placeholder:text-[#666660] focus:border-[#111111] focus:bg-[#FFFFFF] focus:shadow-[0_0_0_3px_rgba(17,17,17,0.08)] focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
                    />

                    <button
                      type="submit"
                      data-testid="storefront-chat-send"
                      aria-label="Gửi tin nhắn"
                      title="Gửi tin nhắn"
                      disabled={
                        isComposerDisabled || inputValue.trim().length === 0
                      }
                      className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full bg-[#111111] text-[#FFFFFF] shadow-sm transition-all duration-200 hover:bg-[#27272A] active:scale-95 disabled:cursor-not-allowed disabled:bg-[#E5E5E3] disabled:text-[#666660] disabled:shadow-none"
                    >
                      <IconSend className="h-4 w-4 -translate-x-[0.5px] translate-y-[0.5px]" />
                    </button>
                  </div>

                  {/* Minimalist 1-Line Footer Utility Strip */}
                  <div className="mt-2 flex items-center justify-between gap-2 px-1">
                    <span className="inline-flex items-center gap-1 text-[10px] text-[#666660]">
                      <IconLock className="h-2.5 w-2.5" />
                      <span>Riêng tư {BRAND_IDENTITY.fullName}</span>
                    </span>
                    {activeStatus === ChatSessionStatus.ACTIVE ||
                    isWaitingEvidence ? (
                      <button
                        type="button"
                        data-testid="storefront-chat-handover-btn"
                        aria-expanded={complaintFunnelOpen}
                        title={
                          abuseBannerUi.disableHandover && abuseBannerUi.title
                            ? abuseBannerUi.title
                            : undefined
                        }
                        disabled={isHandoverDisabled}
                        onClick={() => {
                          if (isHandoverDisabled) return;
                          if (complaintFunnelOpen) {
                            setComplaintFunnelOpen(false);
                            setComplaintError(null);
                          } else {
                            openComplaintFunnel();
                          }
                        }}
                        className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[10.5px] font-medium whitespace-nowrap transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                          complaintFunnelOpen
                            ? 'bg-[#111111] text-[#FFFFFF]'
                            : 'text-[#666660] hover:bg-[#F6F6F5] hover:text-[#111111]'
                        }`}
                      >
                        <span
                          aria-hidden="true"
                          className={`h-1.5 w-1.5 rounded-full ${
                            complaintFunnelOpen
                              ? 'bg-[#FFFFFF]'
                              : 'bg-[#15803D]'
                          }`}
                        />
                        <IconHeadset className="h-3 w-3" />
                        <span>
                          {requestingHandover
                            ? 'Đang kết nối...'
                            : 'Nhờ chuyên viên CSKH hỗ trợ'}
                        </span>
                      </button>
                    ) : isEscalated ? (
                      <span className="inline-flex items-center gap-1 text-[10px] font-medium text-amber-700">
                        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-500" />
                        Chờ chuyên viên
                      </span>
                    ) : isHumanHandling ? (
                      <span className="inline-flex items-center gap-1 text-[10px] font-medium text-[#15803D]">
                        <span className="h-1.5 w-1.5 rounded-full bg-[#15803D]" />
                        Đang hỗ trợ trực tiếp
                      </span>
                    ) : null}
                  </div>
                </form>
              )}
            </div>
          </aside>
        </div>
      ) : null}
    </>
  );
}
