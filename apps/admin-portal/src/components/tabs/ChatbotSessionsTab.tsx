'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AdminChatbotSessionsSortBy,
  CHAT_ADMIN_QUEUE_ROOM,
  CHAT_SOCKET_EVENTS,
  ChatAgentPresenceStatus,
  ChatChannel,
  ChatMessageVisibility,
  ChatQualityLabel,
  ChatRagStatus,
  ChatResolvedByRole,
  ChatSenderType,
  ChatSessionStatus,
  ClaimNextPrioritySessionReason,
  DEFAULT_AGENT_WIP_CAP,
  DEFAULT_WHISPER_QUICK_PROMPTS,
  Role,
  formatRoleLabelVi,
  type AdminChatbotTabCounts,
  type ChatAgentRosterSummaryDto,
  type ChatMessageDto,
  type ChatPolicySuggestionsResponse,
  type ChatReceiptAttachment,
  type ChatSessionDetailDto,
  type ChatSessionDto,
  type ChatSessionIntegrityAuditDto,
  type ChatbotAnalyticsSummaryDto,
  type CatalogSkuDirectoryItemDto,
  type ExecuteCompensationResolutionRequest,
  type MentionableOrdersResponse,
  type StockLevelAdminDto,
  type WarehouseDto,
  type WhisperAiAssistRequest,
} from '@atelier/contracts';
import type { AdminTabKey } from '@/lib/admin-navigation';
import {
  applyWhisperFieldsToSessionDetail,
  claimNextPriorityChatbotSession,
  executeChatbotCompensation,
  fetchAdminMentionableOrders,
  getAdminChatbotAgentWorkload,
  listAdminChatbotSessions,
  markAdminChatbotSessionRead,
  normalizeWhisperAssistMetadata,
  resolveAdminChatbotSession,
  sendAdminWhisperAiAssist,
  updateAdminChatbotAgentPresence,
} from '@/lib/admin-chatbot-api';
import {
  adminFetch,
  buildQueryString,
  extractList,
  type AdminStoredSession,
} from '@/lib/api-client';
import {
  consumeAdminNavigateIntent,
  dispatchAdminNavigate,
  type AdminNavigateIntentDetail,
} from '@/lib/admin-cross-tab-intent';
import {
  AdminChatRealtimeClient,
  type ChatRealtimeConnectionState,
} from '@/lib/chat-realtime-client';
import { emitPortalToast } from '../PortalToastBanner';
import {
  buildCatalogSkuLookupMap,
  fetchAdminCatalogSkuDirectory,
} from './procurement/procurement-utils';
import { PosOrderCreateModal } from './orders/PosOrderCreateModal';
import {
  CSKH_CREATE_ORDER_FROM_CHAT_EVENT,
  ORDER_CHANNEL_LABELS,
  type CskhCreateOrderFromChatDetail,
} from './orders/order-utils';
import {
  ChatbotAgentRosterPanel,
  ChatbotAgentWorkloadBar,
} from './chatbot/ChatbotAgentWorkloadBar';
import { ChatbotKpiDashboard } from './chatbot/ChatbotKpiDashboard';
import {
  ChatbotSessionListPanel,
  type ChatbotSessionFilters,
} from './chatbot/ChatbotSessionListPanel';
import {
  ChatbotTranscriptInspector,
  type UnmaskPiiBannerState,
} from './chatbot/ChatbotTranscriptInspector';
import {
  ADMIN_PII_UNMASK_TTL_MS,
  CHAT_AGENT_PRESENCE_DESCRIPTIONS_VI,
  CHAT_AGENT_PRESENCE_LABELS_VI,
  DEFAULT_ADMIN_CHATBOT_TAB_COUNTS,
  applySessionFilterPatchWithPageReset,
  buildAutoAssignedToastNotification,
  buildFilterPatchForInboxTab,
  computeChatbotPermissions,
  computeUnmaskPiiRemainingMs,
  extractRealtimeReceiptSessionPatch,
  formatVnd,
  inboxTabKeyToApiTab,
  isClosedChatSessionStatus,
  matchesOmnichannelPlatformFilter,
  mergeRealtimeSessionReceiptFields,
  mergeSocketTabCounts,
  normalizeAgentRosterSummary,
  normalizeAgentWorkload,
  normalizeAnalyticsSummary,
  normalizeAutoAssignedSocketEvent,
  normalizeChatMessage,
  normalizeChatSession,
  normalizeChatSessionIntegrityAudit,
  normalizePolicySuggestionsResponse,
  normalizeSessionDetail,
  normalizeTabCounts,
  resolveInboxTabFromFilters,
  upsertAutoAssignedSessionForTab,
  type ChatbotInboxTabKey,
} from './chatbot/chatbot-utils';

export interface ChatbotSessionsTabNotifyPayload {
  kind: 'success' | 'error' | 'info';
  title?: string;
  message: string;
}

export interface ChatbotSessionsTabProps {
  roles: readonly Role[];
  session?: AdminStoredSession | null;
  mfaVerified?: boolean;
  darkMode?: boolean;
  onNavigateTab?: (tab: AdminTabKey) => void;
  onNavigateOrderRma?: (
    orderCode: string,
    options?: { focusRma?: boolean },
  ) => void;
  onPendingCountChange?: (count: number) => void;
  onNotify?: (payload: ChatbotSessionsTabNotifyPayload) => void;
  onRefreshOverview?: () => void;
}

function makeDefaultFilters(_lockedStorefront?: boolean): ChatbotSessionFilters {
  return {
    inboxTab: 'needs_attention',
    channel: ChatChannel.STOREFRONT,
    sourcePlatform: 'ALL',
    status: 'ALL',
    ragStatus: 'ALL',
    csat: 'ALL',
    intent: '',
    model: '',
    minLatencyMs: '',
    hasSecurityFlags: false,
    search: '',
    unassignedOnly: false,
    myAssignedOnly: false,
    priorityTier: 'ALL',
    riskLevel: 'ALL',
    issueCategory: '',
    slaBreached: false,
    sortBy: AdminChatbotSessionsSortBy.PRIORITY_SLA_FIFO,
  };
}

function isActiveWorkingInboxTab(tab: ChatbotInboxTabKey): boolean {
  return (
    tab === 'needs_attention' || tab === 'mine' || tab === 'waiting_evidence'
  );
}

function sortSessionsActiveBeforeClosed(
  items: readonly ChatSessionDto[],
): ChatSessionDto[] {
  const active: ChatSessionDto[] = [];
  const closed: ChatSessionDto[] = [];
  for (const item of items) {
    if (isClosedChatSessionStatus(item.status)) {
      closed.push(item);
    } else {
      active.push(item);
    }
  }
  return [...active, ...closed];
}

function parseResolvedByRoleValue(raw: unknown): ChatResolvedByRole | null {
  if (typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase();
  if (upper === ChatResolvedByRole.SUPER_ADMIN) {
    return ChatResolvedByRole.SUPER_ADMIN;
  }
  if (upper === ChatResolvedByRole.ORDER_STAFF) {
    return ChatResolvedByRole.ORDER_STAFF;
  }
  if (upper === ChatResolvedByRole.SYSTEM_AI) {
    return ChatResolvedByRole.SYSTEM_AI;
  }
  return null;
}

function parseClosedSessionStatusValue(raw: unknown): ChatSessionStatus {
  const upper = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (upper === ChatSessionStatus.AUTO_RESOLVED) {
    return ChatSessionStatus.AUTO_RESOLVED;
  }
  if (upper === ChatSessionStatus.FLAGGED_ABUSE) {
    return ChatSessionStatus.FLAGGED_ABUSE;
  }
  if (upper === ChatSessionStatus.ARCHIVED) {
    return ChatSessionStatus.ARCHIVED;
  }
  return ChatSessionStatus.RESOLVED;
}

export function ChatbotSessionsTab({
  roles,
  session: adminSession,
  mfaVerified = false,
  darkMode = false,
  onNavigateTab,
  onNavigateOrderRma,
  onPendingCountChange,
  onNotify,
  onRefreshOverview,
}: ChatbotSessionsTabProps) {
  const notify = onNotify ?? emitPortalToast;
  const currentAdminId = adminSession?.user?.id ?? null;
  const permissions = useMemo(
    () => computeChatbotPermissions(roles, mfaVerified),
    [roles, mfaVerified],
  );

  const [showKpiPanel, setShowKpiPanel] = useState(false);
  const [periodDays, setPeriodDays] = useState(30);
  const [analytics, setAnalytics] = useState<ChatbotAnalyticsSummaryDto | null>(
    null,
  );
  const [analyticsLoading, setAnalyticsLoading] = useState(false);

  const [filters, setFilters] = useState<ChatbotSessionFilters>(() =>
    makeDefaultFilters(permissions.lockedToStorefrontOnly),
  );
  const [sessions, setSessions] = useState<ChatSessionDto[]>([]);
  const [escalatedQueue, setEscalatedQueue] = useState<ChatSessionDto[]>([]);
  const [tabCounts, setTabCounts] = useState<AdminChatbotTabCounts>(
    DEFAULT_ADMIN_CHATBOT_TAB_COUNTS,
  );
  const [resolvedNotice, setResolvedNotice] = useState<{
    sessionId: string;
    sessionCode: string;
  } | null>(null);
  const [autoAssignedNotice, setAutoAssignedNotice] = useState<{
    sessionId: string;
    sessionCode: string;
    orderCode: string | null;
    rmaCode: string | null;
    dispatchMode: 'AUTO_ASSIGNED' | 'SLA_REASSIGNED';
  } | null>(null);
  const [totalSessionsCount, setTotalSessionsCount] = useState(0);
  const [sessionPage, setSessionPage] = useState(1);
  const [sessionPageSize, setSessionPageSize] = useState(15);
  const [listLoading, setListLoading] = useState(false);

  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(
    null,
  );
  const [focusMessageId, setFocusMessageId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ChatSessionDetailDto | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [takingOverSessionId, setTakingOverSessionId] = useState<string | null>(
    null,
  );

  const [unmaskState, setUnmaskState] = useState<UnmaskPiiBannerState | null>(
    null,
  );
  const [policySuggestions, setPolicySuggestions] =
    useState<ChatPolicySuggestionsResponse | null>(null);
  const [policySuggestionsLoading, setPolicySuggestionsLoading] =
    useState(false);
  const [integrityAudit, setIntegrityAudit] =
    useState<ChatSessionIntegrityAuditDto | null>(null);
  const [integrityAuditLoading, setIntegrityAuditLoading] = useState(false);
  const [integrityAuditError, setIntegrityAuditError] = useState<string | null>(
    null,
  );
  const [mentionableOrdersData, setMentionableOrdersData] =
    useState<MentionableOrdersResponse | null>(null);
  const [mentionableOrdersLoading, setMentionableOrdersLoading] =
    useState(false);
  const [realtimeState, setRealtimeState] =
    useState<ChatRealtimeConnectionState>('disconnected');
  const [typingIndicator, setTypingIndicator] = useState<{
    senderName: string;
    isTyping: boolean;
  } | null>(null);

  // P2.7 Agent Workload, Presence Heartbeat, Claim-Next & Realtime SLA Warning
  const [roster, setRoster] = useState<ChatAgentRosterSummaryDto | null>(null);
  const [rosterLoading, setRosterLoading] = useState(false);
  const [rosterOpen, setRosterOpen] = useState(false);
  const [myPresenceStatus, setMyPresenceStatus] =
    useState<ChatAgentPresenceStatus>(ChatAgentPresenceStatus.ONLINE);
  const [myWipCap, setMyWipCap] = useState<number>(DEFAULT_AGENT_WIP_CAP);
  const [presenceUpdating, setPresenceUpdating] = useState(false);
  const [claimingNext, setClaimingNext] = useState(false);
  const [wipCapLockedByServer, setWipCapLockedByServer] = useState(false);
  const [cskhOrderCreateDraft, setCskhOrderCreateDraft] =
    useState<CskhCreateOrderFromChatDetail | null>(null);
  const [cskhCreatedOrderNotice, setCskhCreatedOrderNotice] = useState<{
    orderCode: string;
    channelLabel: string;
  } | null>(null);
  const [cskhWarehouses, setCskhWarehouses] = useState<WarehouseDto[]>([]);
  const [cskhStockLevels, setCskhStockLevels] = useState<StockLevelAdminDto[]>(
    [],
  );
  const [cskhCatalogSkus, setCskhCatalogSkus] = useState<
    CatalogSkuDirectoryItemDto[]
  >([]);
  const cskhOrderInventoryLoadedRef = useRef(false);
  const cskhSkuLookupMap = useMemo(
    () => buildCatalogSkuLookupMap(cskhCatalogSkus, cskhStockLevels),
    [cskhCatalogSkus, cskhStockLevels],
  );
  const [liveSlaWarningIds, setLiveSlaWarningIds] = useState<
    Record<string, string>
  >({});
  const [slaWarningAlerts, setSlaWarningAlerts] = useState<
    Array<{
      sessionId: string;
      sessionCode: string;
      remainingSeconds: number | null;
      receivedAt: string;
    }>
  >([]);

  const socketRef = useRef<AdminChatRealtimeClient | null>(null);
  const selectedSessionIdRef = useRef<string | null>(null);
  const currentAdminIdRef = useRef<string | null>(currentAdminId);
  const activeInboxTab = useMemo(
    () => resolveInboxTabFromFilters(filters),
    [filters],
  );
  const activeInboxTabRef = useRef<ChatbotInboxTabKey>(activeInboxTab);
  const filtersRef = useRef<ChatbotSessionFilters>(filters);
  const sessionsRef = useRef<ChatSessionDto[]>(sessions);
  const escalatedQueueRef = useRef<ChatSessionDto[]>(escalatedQueue);
  const markReadInFlightRef = useRef<Set<string>>(new Set());
  const resolvedNoticeTimerRef = useRef<number | null>(null);
  const autoAssignedNoticeTimerRef = useRef<number | null>(null);
  const typingClearTimerRef = useRef<number | null>(null);
  const initialPresenceSyncedRef = useRef(false);
  const mentionableOrdersCacheRef = useRef<
    Map<string, { data: MentionableOrdersResponse; fetchedAt: number }>
  >(new Map());

  const currentAgentDisplayName = useMemo(() => {
    const fullName = adminSession?.user?.fullName?.trim();
    if (fullName) return fullName;
    const emailPrefix = adminSession?.user?.email?.split('@')[0]?.trim();
    return emailPrefix || 'Chuyên viên TryVibe Fashion Store';
  }, [adminSession?.user?.fullName, adminSession?.user?.email]);

  const liveSlaWarningSessionIds = useMemo<ReadonlySet<string>>(
    () => new Set(Object.keys(liveSlaWarningIds)),
    [liveSlaWarningIds],
  );

  useEffect(() => {
    selectedSessionIdRef.current = selectedSessionId;
  }, [selectedSessionId]);

  useEffect(() => {
    currentAdminIdRef.current = currentAdminId;
  }, [currentAdminId]);

  useEffect(() => {
    activeInboxTabRef.current = activeInboxTab;
  }, [activeInboxTab]);

  useEffect(() => {
    filtersRef.current = filters;
  }, [filters]);

  useEffect(() => {
    sessionsRef.current = sessions;
  }, [sessions]);

  useEffect(() => {
    escalatedQueueRef.current = escalatedQueue;
  }, [escalatedQueue]);

  useEffect(() => {
    return () => {
      if (resolvedNoticeTimerRef.current !== null) {
        window.clearTimeout(resolvedNoticeTimerRef.current);
      }
      if (autoAssignedNoticeTimerRef.current !== null) {
        window.clearTimeout(autoAssignedNoticeTimerRef.current);
      }
    };
  }, []);

  // Consume cross-tab search intent (e.g. CRM 360° "💬 Mở hội thoại CSKH")
  useEffect(() => {
    const applyIntent = (intent: AdminNavigateIntentDetail | null) => {
      if (!intent || intent.tab !== 'chatbot-sessions') return;
      const targetQuery = (
        intent.searchQuery ??
        intent.search ??
        intent.orderCode ??
        ''
      ).trim();
      if (!targetQuery) return;
      setFilters((prev) => ({
        ...prev,
        inboxTab: 'all',
        status: 'ALL',
        myAssignedOnly: false,
        unassignedOnly: false,
        search: targetQuery,
      }));
      setSessionPage(1);
    };

    applyIntent(consumeAdminNavigateIntent('chatbot-sessions'));
    const onCustomNav = (ev: Event) => {
      const detail = (ev as CustomEvent<AdminNavigateIntentDetail>).detail;
      if (detail?.tab === 'chatbot-sessions') {
        consumeAdminNavigateIntent('chatbot-sessions');
        applyIntent(detail);
      }
    };
    window.addEventListener('atelier:admin-navigate', onCustomNav);
    return () => {
      window.removeEventListener('atelier:admin-navigate', onCustomNav);
    };
  }, []);

  const ensureCskhOrderInventoryLoaded = useCallback(async () => {
    if (cskhOrderInventoryLoadedRef.current) return;
    cskhOrderInventoryLoadedRef.current = true;
    const [whRes, stockRes, skuItems] = await Promise.all([
      adminFetch<unknown>('/api/v1/admin/inventory/warehouses'),
      adminFetch<unknown>('/api/v1/admin/inventory/stock-levels?limit=2000'),
      fetchAdminCatalogSkuDirectory(),
    ]);
    if (whRes.ok) {
      setCskhWarehouses(
        extractList<WarehouseDto>(whRes.data, ['items', 'warehouses', 'list']),
      );
    }
    if (stockRes.ok) {
      setCskhStockLevels(
        extractList<StockLevelAdminDto>(stockRes.data, [
          'items',
          'stockLevels',
          'list',
        ]),
      );
    }
    if (skuItems.length > 0) {
      setCskhCatalogSkus(skuItems);
    }
  }, []);

  useEffect(() => {
    const onOpenCreateOrder = (ev: Event) => {
      const detailPayload = (
        ev as CustomEvent<CskhCreateOrderFromChatDetail | undefined>
      ).detail;
      if (!detailPayload?.sessionId) return;
      setCskhOrderCreateDraft(detailPayload);
      void ensureCskhOrderInventoryLoaded();
    };
    window.addEventListener(
      CSKH_CREATE_ORDER_FROM_CHAT_EVENT,
      onOpenCreateOrder,
    );
    return () => {
      window.removeEventListener(
        CSKH_CREATE_ORDER_FROM_CHAT_EVENT,
        onOpenCreateOrder,
      );
    };
  }, [ensureCskhOrderInventoryLoaded]);

  const handleJumpToCreatedOrderFromChat = useCallback(
    (orderCode: string) => {
      const cleanCode = orderCode.replace(/^#+/, '').trim();
      if (!cleanCode) return;
      setCskhOrderCreateDraft(null);
      if (onNavigateOrderRma) {
        onNavigateOrderRma(cleanCode, { focusRma: false });
      } else {
        dispatchAdminNavigate({ tab: 'orders', orderCode: cleanCode });
        onNavigateTab?.('orders');
      }
    },
    [onNavigateOrderRma, onNavigateTab],
  );

  // Enforce ORDER_STAFF STOREFRONT-only filter invariant whenever roles change
  useEffect(() => {
    if (permissions.lockedToStorefrontOnly) {
      setFilters((prev) =>
        prev.channel === ChatChannel.STOREFRONT
          ? prev
          : { ...prev, channel: ChatChannel.STOREFRONT },
      );
    }
  }, [permissions.lockedToStorefrontOnly]);

  // Load Analytics Summary (Module 6)
  const loadAnalytics = useCallback(async () => {
    setAnalyticsLoading(true);
    const channelParam = permissions.lockedToStorefrontOnly
      ? ChatChannel.STOREFRONT
      : filters.channel !== 'ALL'
        ? filters.channel
        : undefined;
    const qs = buildQueryString({
      days: periodDays,
      channel: channelParam,
    });
    const res = await adminFetch<unknown>(
      `/api/v1/admin/chatbot/analytics/summary${qs}`,
    );
    if (res.ok && res.data) {
      setAnalytics(normalizeAnalyticsSummary(res.data));
    }
    setAnalyticsLoading(false);
  }, [periodDays, filters.channel, permissions.lockedToStorefrontOnly]);

  // Load CSKH Agent Workload & Team WIP Roster (P2.7)
  const loadAgentWorkload = useCallback(async (): Promise<ChatAgentRosterSummaryDto | null> => {
    if (!permissions.canRead) return null;
    setRosterLoading(true);
    const channelParam = permissions.lockedToStorefrontOnly
      ? ChatChannel.STOREFRONT
      : filters.channel !== 'ALL'
        ? filters.channel
        : undefined;
    const res = await getAdminChatbotAgentWorkload(channelParam);
    let normalized: ChatAgentRosterSummaryDto | null = null;
    if (res.ok && res.data) {
      normalized = normalizeAgentRosterSummary(res.data);
      if (normalized) {
        setRoster(normalized);
        if (currentAdminId) {
          const me = normalized.agents.find(
            (a) => a.agentId === currentAdminId,
          );
          if (me) {
            setMyPresenceStatus(me.status);
            setMyWipCap(me.wipCap);
            if (me.activeWipCount < me.wipCap) {
              setWipCapLockedByServer(false);
            }
          }
        }
      }
    }
    setRosterLoading(false);
    return normalized;
  }, [
    permissions.canRead,
    permissions.lockedToStorefrontOnly,
    filters.channel,
    currentAdminId,
  ]);

  // Load Session List + Pinned Escalation Queue (Module 1)
  const loadSessionsAndQueue = useCallback(async () => {
    setListLoading(true);
    const effectiveChannel = permissions.lockedToStorefrontOnly
      ? ChatChannel.STOREFRONT
      : filters.channel !== 'ALL'
        ? filters.channel
        : undefined;
    const resolvedTab = resolveInboxTabFromFilters(filters);
    const apiTab = inboxTabKeyToApiTab(resolvedTab);

    const [listRes, queueRes] = await Promise.all([
      listAdminChatbotSessions({
        tab: apiTab,
        channel: effectiveChannel,
        sourcePlatform:
          filters.sourcePlatform !== 'ALL'
            ? filters.sourcePlatform
            : undefined,
        status: filters.status !== 'ALL' ? filters.status : undefined,
        ragStatus: filters.ragStatus !== 'ALL' ? filters.ragStatus : undefined,
        csat: filters.csat !== 'ALL' ? filters.csat : undefined,
        intent: filters.intent.trim() || undefined,
        model: filters.model.trim() || undefined,
        minLatencyMs: filters.minLatencyMs.trim() || undefined,
        hasSecurityFlags: filters.hasSecurityFlags ? true : undefined,
        assignedAgentId:
          filters.myAssignedOnly && currentAdminId ? currentAdminId : undefined,
        search: filters.search.trim() || undefined,
        riskLevel: filters.riskLevel !== 'ALL' ? filters.riskLevel : undefined,
        priorityTier:
          filters.priorityTier !== 'ALL' ? filters.priorityTier : undefined,
        issueCategory: filters.issueCategory.trim() || undefined,
        slaBreached: filters.slaBreached ? true : undefined,
        unassignedOnly: filters.unassignedOnly ? true : undefined,
        sortBy: filters.sortBy,
        limit: sessionPageSize,
        offset: (sessionPage - 1) * sessionPageSize,
      }),
      listAdminChatbotSessions({
        channel: effectiveChannel,
        sourcePlatform:
          filters.sourcePlatform !== 'ALL'
            ? filters.sourcePlatform
            : undefined,
        status: ChatSessionStatus.ESCALATED_TO_HUMAN,
        sortBy: AdminChatbotSessionsSortBy.PRIORITY_SLA_FIFO,
        limit: 50,
        offset: 0,
      }),
    ]);

    if (listRes.tabCounts) {
      setTabCounts(listRes.tabCounts);
    } else if (queueRes.tabCounts) {
      setTabCounts(queueRes.tabCounts);
    }

    if (listRes.ok && listRes.data) {
      const rawItems = extractList<unknown>(listRes.data, [
        'sessions',
        'items',
        'data',
      ]);
      const normalized = rawItems
        .map(normalizeChatSession)
        .filter((x): x is ChatSessionDto => Boolean(x))
        .filter(
          (s) =>
            permissions.allowedChannels.includes(s.channel) &&
            matchesOmnichannelPlatformFilter(s, filters.sourcePlatform),
        );

      setSessions((prev) => {
        const prevById = new Map(prev.map((item) => [item.id, item]));
        return normalized.map((incoming) => {
          const existing = prevById.get(incoming.id);
          if (!existing || existing.updatedAt !== incoming.updatedAt) {
            return incoming;
          }
          return {
            ...incoming,
            receiptVerificationSummary:
              incoming.receiptVerificationSummary ??
              existing.receiptVerificationSummary,
            receiptVerificationOutcome:
              incoming.receiptVerificationOutcome ??
              existing.receiptVerificationOutcome,
            abuseRestrictionLevel:
              incoming.abuseRestrictionLevel ?? existing.abuseRestrictionLevel,
            abuseCooldownUntil:
              incoming.abuseCooldownUntil ?? existing.abuseCooldownUntil,
            evidenceClarificationTurns:
              incoming.evidenceClarificationTurns ??
              existing.evidenceClarificationTurns,
            erpReceiptCrossCheck:
              incoming.erpReceiptCrossCheck ?? existing.erpReceiptCrossCheck,
            abuseStrikeSnapshot:
              incoming.abuseStrikeSnapshot ?? existing.abuseStrikeSnapshot,
            verifiedOrderContext:
              incoming.verifiedOrderContext ?? existing.verifiedOrderContext,
            customerCanResumeAi:
              incoming.customerCanResumeAi ?? existing.customerCanResumeAi,
            handoverIntentTrigger:
              incoming.handoverIntentTrigger ?? existing.handoverIntentTrigger,
          };
        });
      });

      // Clear live SLA warnings for sessions that now have a first agent reply or are closed
      setLiveSlaWarningIds((prev) => {
        if (Object.keys(prev).length === 0) return prev;
        let changed = false;
        const next = { ...prev };
        for (const s of normalized) {
          if (
            next[s.id] &&
            (Boolean(s.firstAgentReplyAt) ||
              s.status === ChatSessionStatus.RESOLVED ||
              s.status === ChatSessionStatus.AUTO_RESOLVED ||
              s.status === ChatSessionStatus.ARCHIVED ||
              s.status === ChatSessionStatus.FLAGGED_ABUSE)
          ) {
            delete next[s.id];
            changed = true;
          }
        }
        return changed ? next : prev;
      });

      const rec =
        listRes.data && typeof listRes.data === 'object'
          ? (listRes.data as Record<string, unknown>)
          : null;
      const totalRaw = Number(
        rec?.total ??
          (rec?.pagination &&
          typeof rec.pagination === 'object' &&
          'total' in rec.pagination
            ? (rec.pagination as Record<string, unknown>).total
            : normalized.length),
      );
      const safeTotal = Number.isFinite(totalRaw) ? totalRaw : normalized.length;
      setTotalSessionsCount(safeTotal);
      const maxPages = Math.max(1, Math.ceil(safeTotal / sessionPageSize));
      if (sessionPage > maxPages) {
        setSessionPage(maxPages);
      }

      // Auto-select first session if none selected yet
      setSelectedSessionId((prev) => {
        if (prev) return prev;
        return normalized[0]?.id ?? null;
      });
    }

    if (queueRes.ok && queueRes.data) {
      const rawQueue = extractList<unknown>(queueRes.data, [
        'sessions',
        'items',
        'data',
      ]);
      const normalizedQueue = rawQueue
        .map(normalizeChatSession)
        .filter((x): x is ChatSessionDto => Boolean(x))
        .filter(
          (s) =>
            permissions.allowedChannels.includes(s.channel) &&
            matchesOmnichannelPlatformFilter(s, filters.sourcePlatform),
        );
      setEscalatedQueue((prev) => {
        const prevById = new Map(prev.map((item) => [item.id, item]));
        return normalizedQueue.map((incoming) => {
          const existing = prevById.get(incoming.id);
          if (!existing || existing.updatedAt !== incoming.updatedAt) {
            return incoming;
          }
          return {
            ...incoming,
            receiptVerificationSummary:
              incoming.receiptVerificationSummary ??
              existing.receiptVerificationSummary,
            receiptVerificationOutcome:
              incoming.receiptVerificationOutcome ??
              existing.receiptVerificationOutcome,
            abuseRestrictionLevel:
              incoming.abuseRestrictionLevel ?? existing.abuseRestrictionLevel,
            abuseCooldownUntil:
              incoming.abuseCooldownUntil ?? existing.abuseCooldownUntil,
            evidenceClarificationTurns:
              incoming.evidenceClarificationTurns ??
              existing.evidenceClarificationTurns,
            erpReceiptCrossCheck:
              incoming.erpReceiptCrossCheck ?? existing.erpReceiptCrossCheck,
            abuseStrikeSnapshot:
              incoming.abuseStrikeSnapshot ?? existing.abuseStrikeSnapshot,
            verifiedOrderContext:
              incoming.verifiedOrderContext ?? existing.verifiedOrderContext,
            customerCanResumeAi:
              incoming.customerCanResumeAi ?? existing.customerCanResumeAi,
            handoverIntentTrigger:
              incoming.handoverIntentTrigger ?? existing.handoverIntentTrigger,
          };
        });
      });
    }

    setListLoading(false);
  }, [
    currentAdminId,
    filters,
    permissions.allowedChannels,
    permissions.lockedToStorefrontOnly,
    sessionPage,
    sessionPageSize,
  ]);

  // Load Active Session Detail (Module 2)
  const loadSessionDetail = useCallback(
    async (sessionId: string, silent = false) => {
      if (!silent) {
        setDetailLoading(true);
      }
      const res = await adminFetch<unknown>(
        `/api/v1/admin/chatbot/sessions/${encodeURIComponent(sessionId)}`,
      );
      if (res.ok && res.data) {
        const parsedRaw = normalizeSessionDetail(res.data);
        if (parsedRaw) {
          const parsed = applyWhisperFieldsToSessionDetail(parsedRaw, res.data);
          setDetail(parsed);
          const detailPatch = {
            receiptVerificationSummary:
              parsed.session.receiptVerificationSummary,
            receiptVerificationOutcome:
              parsed.session.receiptVerificationOutcome,
            abuseRestrictionLevel: parsed.session.abuseRestrictionLevel,
            abuseCooldownUntil: parsed.session.abuseCooldownUntil,
            evidenceClarificationTurns:
              parsed.session.evidenceClarificationTurns,
            erpReceiptCrossCheck: parsed.session.erpReceiptCrossCheck,
            abuseStrikeSnapshot: parsed.session.abuseStrikeSnapshot,
            verifiedOrderContext: parsed.session.verifiedOrderContext,
            customerCanResumeAi: parsed.session.customerCanResumeAi,
            handoverIntentTrigger: parsed.session.handoverIntentTrigger,
            sourcePlatform: parsed.session.sourcePlatform,
            externalThreadId: parsed.session.externalThreadId,
            externalOrderSn: parsed.session.externalOrderSn,
            replyWindowExpiresAt: parsed.session.replyWindowExpiresAt,
            frustrationScore: parsed.session.frustrationScore,
            frustrationLevel: parsed.session.frustrationLevel,
            fraudClusterRisk: parsed.session.fraudClusterRisk,
          };
          setSessions((prev) =>
            prev.map((s) =>
              s.id === parsed.session.id
                ? mergeRealtimeSessionReceiptFields(s, detailPatch)
                : s,
            ),
          );
          setEscalatedQueue((prev) =>
            prev.map((s) =>
              s.id === parsed.session.id
                ? mergeRealtimeSessionReceiptFields(s, detailPatch)
                : s,
            ),
          );
        }
      } else if (!silent && res.status === 403) {
        notify({
          kind: 'error',
          title: 'RBAC BẢO MẬT PHIÊN CHAT',
          message:
            res.error?.message ||
            'Vai trò của bạn không được phép truy cập kênh phiên này.',
        });
        setDetail(null);
      }
      if (!silent) {
        setDetailLoading(false);
      }
    },
    [notify],
  );

  // Trigger initial & filter-driven fetches
  useEffect(() => {
    void loadAnalytics();
  }, [loadAnalytics]);

  useEffect(() => {
    let active = true;
    void loadAgentWorkload().then((loaded) => {
      if (!active || !permissions.canHandover || !currentAdminId) return;
      if (initialPresenceSyncedRef.current) return;
      initialPresenceSyncedRef.current = true;
      const alreadyListed = loaded?.agents.some(
        (a) => a.agentId === currentAdminId,
      );
      if (!alreadyListed) {
        void updateAdminChatbotAgentPresence({
          status: ChatAgentPresenceStatus.ONLINE,
          wipCap: DEFAULT_AGENT_WIP_CAP,
          agentName: currentAgentDisplayName,
          autoDrainQueue: true,
        }).then((res) => {
          if (active && res.ok) {
            void loadAgentWorkload();
            void loadSessionsAndQueue();
          }
        });
      }
    });
    return () => {
      active = false;
    };
  }, [
    loadAgentWorkload,
    loadSessionsAndQueue,
    permissions.canHandover,
    currentAdminId,
    currentAgentDisplayName,
  ]);

  // Auto-heartbeat agent presence every 60_000ms while tab is active & status is ONLINE or AWAY
  useEffect(() => {
    if (!permissions.canHandover) return undefined;
    if (
      myPresenceStatus !== ChatAgentPresenceStatus.ONLINE &&
      myPresenceStatus !== ChatAgentPresenceStatus.AWAY
    ) {
      return undefined;
    }
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void updateAdminChatbotAgentPresence({
        status: myPresenceStatus,
        wipCap: myWipCap,
        agentName: currentAgentDisplayName,
      }).then((res) => {
        if (res.ok) {
          void loadAgentWorkload();
        }
      });
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [
    permissions.canHandover,
    myPresenceStatus,
    myWipCap,
    currentAgentDisplayName,
    loadAgentWorkload,
  ]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadSessionsAndQueue();
    }, 180);
    return () => window.clearTimeout(timer);
  }, [loadSessionsAndQueue]);

  // Load & lightly cache mentionable orders for @-autocomplete in the active session
  const loadMentionableOrders = useCallback(
    async (sessionId: string, query?: string) => {
      if (!sessionId || !permissions.canHandover) return;
      const normalizedQuery = (query ?? '').trim();
      const cacheKey = `${sessionId}::${normalizedQuery.toLowerCase()}`;
      const cached = mentionableOrdersCacheRef.current.get(cacheKey);
      const now = Date.now();
      if (cached && now - cached.fetchedAt < 20_000) {
        if (selectedSessionIdRef.current === sessionId) {
          setMentionableOrdersData(cached.data);
          setMentionableOrdersLoading(false);
        }
        return;
      }

      if (selectedSessionIdRef.current === sessionId) {
        setMentionableOrdersLoading(true);
      }
      const res = await fetchAdminMentionableOrders(
        sessionId,
        normalizedQuery || undefined,
      );
      if (res.ok && res.data) {
        if (mentionableOrdersCacheRef.current.size >= 40) {
          const oldestKey = mentionableOrdersCacheRef.current.keys().next().value;
          if (typeof oldestKey === 'string') {
            mentionableOrdersCacheRef.current.delete(oldestKey);
          }
        }
        mentionableOrdersCacheRef.current.set(cacheKey, {
          data: res.data,
          fetchedAt: Date.now(),
        });
        if (selectedSessionIdRef.current === sessionId) {
          setMentionableOrdersData(res.data);
        }
      }
      if (selectedSessionIdRef.current === sessionId) {
        setMentionableOrdersLoading(false);
      }
    },
    [permissions.canHandover],
  );

  // Fetch SHA-256 hash-chain & AES-256-GCM storage integrity audit (SUPER_ADMIN ONLY)
  const loadSessionIntegrityAudit = useCallback(
    async (
      sessionId: string,
      options?: { notifyOnResult?: boolean },
    ): Promise<void> => {
      if (!sessionId || !permissions.isSuperAdmin) return;
      if (selectedSessionIdRef.current === sessionId) {
        setIntegrityAuditLoading(true);
        setIntegrityAuditError(null);
      }
      const res = await adminFetch<unknown>(
        `/api/v1/admin/chat/sessions/${encodeURIComponent(sessionId)}/integrity-audit`,
      );
      if (selectedSessionIdRef.current !== sessionId) return;

      if (res.ok && res.data) {
        const normalized = normalizeChatSessionIntegrityAudit(res.data);
        setIntegrityAudit(normalized);
        setIntegrityAuditError(null);
        if (options?.notifyOnResult && normalized) {
          if (normalized.cryptoShredded) {
            notify({
              kind: 'info',
              title: 'KIỂM ĐỊNH CHUỖI BĂM',
              message:
                'Phiên đã hủy khóa PII (Crypto-Shred) — bản mã không thể giải mã ngược.',
            });
          } else if (normalized.valid) {
            notify({
              kind: 'success',
              title: 'TOÀN VẸN CHUỖI BĂM SHA-256',
              message: `Khớp chữ ký ${normalized.verifiedMessages}/${normalized.totalMessages} tin nhắn trong phiên.`,
            });
          } else {
            notify({
              kind: 'error',
              title: 'CẢNH BÁO SAI LỆCH CHUỖI BĂM',
              message: `Phát hiện bất thường tại lượt #${normalized.brokenAtSeqNo ?? '?'} (${normalized.reason}).`,
            });
          }
        }
      } else {
        const errMsg =
          res.error?.message ||
          'Không thể kiểm định chuỗi băm toàn vẹn cho phiên này.';
        setIntegrityAuditError(errMsg);
        if (options?.notifyOnResult) {
          notify({
            kind: 'error',
            title: 'LỖI KIỂM ĐỊNH CHUỖI BĂM',
            message: errMsg,
          });
        }
      }
      setIntegrityAuditLoading(false);
    },
    [permissions.isSuperAdmin, notify],
  );

  // Reload detail & reset unmask banner / policy suggestions / integrity audit / mentionable orders whenever active session changes
  useEffect(() => {
    setUnmaskState(null);
    setPolicySuggestions(null);
    setIntegrityAudit(null);
    setIntegrityAuditError(null);
    setTypingIndicator(null);
    setMentionableOrdersData(null);
    if (!selectedSessionId) {
      setDetail(null);
      return;
    }
    void loadSessionDetail(selectedSessionId);
    if (permissions.isSuperAdmin) {
      void loadSessionIntegrityAudit(selectedSessionId);
    }
    if (permissions.canHandover) {
      void loadMentionableOrders(selectedSessionId);
    }
  }, [
    selectedSessionId,
    loadSessionDetail,
    loadSessionIntegrityAudit,
    loadMentionableOrders,
    permissions.isSuperAdmin,
    permissions.canHandover,
  ]);

  // ADM-03: Auto-remask decrypted 2FA PII after 5 minutes (300_000 ms), on tab hide, or on logout/MFA drop
  useEffect(() => {
    if (!unmaskState) return undefined;
    if (
      (adminSession !== undefined && !adminSession?.accessToken) ||
      !permissions.canUnmaskPiiNow
    ) {
      setUnmaskState(null);
      return undefined;
    }
    const remainingMs = computeUnmaskPiiRemainingMs(
      unmaskState.unmaskedAt,
      unmaskState.expiresAt,
    );
    if (remainingMs <= 0) {
      setUnmaskState(null);
      return undefined;
    }
    const ttlTimer = window.setTimeout(() => {
      setUnmaskState(null);
    }, remainingMs);
    const handleVisibilityChange = () => {
      if (
        typeof document !== 'undefined' &&
        document.visibilityState === 'hidden'
      ) {
        setUnmaskState(null);
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }
    return () => {
      window.clearTimeout(ttlTimer);
      if (typeof document !== 'undefined') {
        document.removeEventListener(
          'visibilitychange',
          handleVisibilityChange,
        );
      }
    };
  }, [unmaskState, adminSession, permissions.canUnmaskPiiNow]);

  // Deduplicated mark-read when staff selects/opens an unread active session
  const triggerMarkSessionRead = useCallback(
    async (
      sessionId: string,
      candidate?: Pick<
        ChatSessionDto,
        'id' | 'status' | 'unreadStaffCount'
      > | null,
    ) => {
      if (!sessionId || !permissions.canHandover) return;
      const target =
        candidate ??
        sessionsRef.current.find((s) => s.id === sessionId) ??
        escalatedQueueRef.current.find((s) => s.id === sessionId) ??
        null;
      if (!target || isClosedChatSessionStatus(target.status)) return;
      const prevUnread = Math.max(0, target.unreadStaffCount ?? 0);
      if (prevUnread <= 0) return;
      if (markReadInFlightRef.current.has(sessionId)) return;

      markReadInFlightRef.current.add(sessionId);
      const readAtIso = new Date().toISOString();

      // Immediate optimistic local update (keep awaitingStaffReply intact!)
      setSessions((prev) =>
        prev.map((s) =>
          s.id === sessionId
            ? { ...s, unreadStaffCount: 0, lastStaffReadAt: readAtIso }
            : s,
        ),
      );
      setEscalatedQueue((prev) =>
        prev.map((s) =>
          s.id === sessionId
            ? { ...s, unreadStaffCount: 0, lastStaffReadAt: readAtIso }
            : s,
        ),
      );
      setDetail((prev) =>
        prev && prev.session.id === sessionId
          ? {
              ...prev,
              session: {
                ...prev.session,
                unreadStaffCount: 0,
                lastStaffReadAt: readAtIso,
              },
            }
          : prev,
      );
      setTabCounts((prev) => ({
        ...prev,
        totalUnreadMessages: Math.max(0, prev.totalUnreadMessages - prevUnread),
      }));

      try {
        const res = await markAdminChatbotSessionRead(sessionId);
        if (res.ok) {
          if (res.tabCounts) {
            setTabCounts(res.tabCounts);
          }
          const updatedSession = res.session
            ? normalizeChatSession(res.session)
            : null;
          if (updatedSession) {
            setSessions((prev) =>
              prev.map((s) =>
                s.id === sessionId
                  ? {
                      ...s,
                      unreadStaffCount: updatedSession.unreadStaffCount ?? 0,
                      awaitingStaffReply:
                        updatedSession.awaitingStaffReply ??
                        s.awaitingStaffReply,
                      lastStaffReadAt:
                        updatedSession.lastStaffReadAt ?? readAtIso,
                    }
                  : s,
              ),
            );
            setEscalatedQueue((prev) =>
              prev.map((s) =>
                s.id === sessionId
                  ? {
                      ...s,
                      unreadStaffCount: updatedSession.unreadStaffCount ?? 0,
                      awaitingStaffReply:
                        updatedSession.awaitingStaffReply ??
                        s.awaitingStaffReply,
                      lastStaffReadAt:
                        updatedSession.lastStaffReadAt ?? readAtIso,
                    }
                  : s,
              ),
            );
            setDetail((prev) =>
              prev && prev.session.id === sessionId
                ? {
                    ...prev,
                    session: {
                      ...prev.session,
                      unreadStaffCount: updatedSession.unreadStaffCount ?? 0,
                      awaitingStaffReply:
                        updatedSession.awaitingStaffReply ??
                        prev.session.awaitingStaffReply,
                      lastStaffReadAt:
                        updatedSession.lastStaffReadAt ?? readAtIso,
                    },
                  }
                : prev,
            );
          }
        }
      } finally {
        markReadInFlightRef.current.delete(sessionId);
      }
    },
    [permissions.canHandover],
  );

  // Instant resolve state transition shared by REST resolve & Socket SESSION_RESOLVED
  const applySessionResolvedLocally = useCallback(
    (
      targetSessionId: string,
      opts: {
        resolvedSession?: ChatSessionDto | null;
        status?: ChatSessionStatus;
        resolvedAt?: string | null;
        closedAt?: string | null;
        resolvedByUserId?: string | null;
        resolvedByRole?: ChatResolvedByRole | null;
        serverTabCounts?: AdminChatbotTabCounts | null;
        isAuthoritativeMineCount?: boolean;
        showFeedback?: boolean;
        sessionCodeFallback?: string;
      } = {},
    ) => {
      if (!targetSessionId) return;

      const resolvedStatus =
        opts.resolvedSession?.status ??
        opts.status ??
        ChatSessionStatus.RESOLVED;
      const nowIso = new Date().toISOString();
      const resolvedAt =
        opts.resolvedSession?.resolvedAt ?? opts.resolvedAt ?? nowIso;
      const closedAt =
        opts.resolvedSession?.closedAt ?? opts.closedAt ?? resolvedAt;
      const resolvedByUserId =
        opts.resolvedSession?.resolvedByUserId ?? opts.resolvedByUserId ?? null;
      const resolvedByRole =
        opts.resolvedSession?.resolvedByRole ?? opts.resolvedByRole ?? null;

      // Clear SLA warning indicators for resolved session
      setLiveSlaWarningIds((prev) => {
        if (!prev[targetSessionId]) return prev;
        const next = { ...prev };
        delete next[targetSessionId];
        return next;
      });
      setSlaWarningAlerts((prev) =>
        prev.filter((a) => a.sessionId !== targetSessionId),
      );
      setEscalatedQueue((prev) =>
        prev.filter((s) => s.id !== targetSessionId),
      );

      const existingInList =
        sessionsRef.current.find((s) => s.id === targetSessionId) ??
        escalatedQueueRef.current.find((s) => s.id === targetSessionId) ??
        null;
      const sessionCode =
        opts.resolvedSession?.sessionCode ??
        existingInList?.sessionCode ??
        opts.sessionCodeFallback ??
        targetSessionId.slice(0, 12);

      if (opts.serverTabCounts) {
        const incomingCounts = opts.serverTabCounts;
        const wasAssignedToMe = Boolean(
          currentAdminIdRef.current &&
            existingInList &&
            existingInList.assignedAgentId === currentAdminIdRef.current &&
            !isClosedChatSessionStatus(existingInList.status),
        );
        setTabCounts((prev) =>
          mergeSocketTabCounts(prev, incomingCounts, {
            currentAdminId: currentAdminIdRef.current,
            eventActorId: resolvedByUserId,
            isAuthoritativeMineCount: opts.isAuthoritativeMineCount,
            decrementMineIfMatched: wasAssignedToMe,
          }),
        );
      }

      const currentTab = activeInboxTabRef.current;
      if (isActiveWorkingInboxTab(currentTab)) {
        const remaining = sessionsRef.current.filter(
          (s) => s.id !== targetSessionId,
        );
        const wasPresent = remaining.length !== sessionsRef.current.length;
        setSessions((prev) => prev.filter((s) => s.id !== targetSessionId));
        if (wasPresent) {
          setTotalSessionsCount((prev) => Math.max(0, prev - 1));
        }

        if (selectedSessionIdRef.current === targetSessionId) {
          const nextActiveId = remaining[0]?.id ?? null;
          setSelectedSessionId(nextActiveId);
          setFocusMessageId(null);
          if (!nextActiveId) {
            setDetail(null);
          }
        }
      } else {
        const patchSession = (s: ChatSessionDto): ChatSessionDto => ({
          ...s,
          ...(opts.resolvedSession ?? {}),
          status: resolvedStatus,
          unreadStaffCount: 0,
          awaitingStaffReply: false,
          hasPendingManualReconciliation: false,
          resolvedAt,
          closedAt,
          resolvedByUserId: resolvedByUserId ?? s.resolvedByUserId ?? null,
          resolvedByRole: resolvedByRole ?? s.resolvedByRole ?? null,
        });

        setSessions((prev) => {
          const exists = prev.some((s) => s.id === targetSessionId);
          if (exists) {
            const mapped = prev.map((s) =>
              s.id === targetSessionId ? patchSession(s) : s,
            );
            return currentTab === 'all'
              ? sortSessionsActiveBeforeClosed(mapped)
              : mapped;
          }
          if (
            currentTab === 'completed' &&
            opts.resolvedSession &&
            matchesOmnichannelPlatformFilter(
              opts.resolvedSession,
              filtersRef.current.sourcePlatform,
            )
          ) {
            return [patchSession(opts.resolvedSession), ...prev];
          }
          return prev;
        });

        if (selectedSessionIdRef.current === targetSessionId) {
          setDetail((prev) =>
            prev && prev.session.id === targetSessionId
              ? {
                  ...prev,
                  session: patchSession(prev.session),
                }
              : prev,
          );
        }
      }

      if (opts.showFeedback) {
        notify({
          kind: 'success',
          title: 'HOÀN TẤT PHIÊN',
          message: 'Đã chuyển phiên sang mục Đã hoàn thành.',
        });
        setResolvedNotice({
          sessionId: targetSessionId,
          sessionCode,
        });
        if (resolvedNoticeTimerRef.current !== null) {
          window.clearTimeout(resolvedNoticeTimerRef.current);
        }
        resolvedNoticeTimerRef.current = window.setTimeout(() => {
          setResolvedNotice(null);
          resolvedNoticeTimerRef.current = null;
        }, 8_000);
      }
    },
    [notify],
  );

  // Realtime Socket.io client (`admin:chat-queue` + active `chat:<sessionId>`)
  useEffect(() => {
    if (!permissions.canRead) return undefined;

    const client = new AdminChatRealtimeClient({
      namespace: '/realtime',
      onStateChange: setRealtimeState,
      onConnect: () => {
        client.emit(CHAT_SOCKET_EVENTS.SUBSCRIBE, {
          room: CHAT_ADMIN_QUEUE_ROOM,
          adminQueue: true,
        });
        if (selectedSessionIdRef.current) {
          client.emit(CHAT_SOCKET_EVENTS.SUBSCRIBE, {
            sessionId: selectedSessionIdRef.current,
          });
        }
      },
    });
    socketRef.current = client;

    const applyRealtimeReceiptPatch = (
      targetSessionId: string,
      raw: Record<string, unknown>,
      incomingAttachments?: readonly ChatReceiptAttachment[],
    ): boolean => {
      if (!targetSessionId) return false;
      const patch = extractRealtimeReceiptSessionPatch(raw);
      if (patch) {
        setSessions((prev) =>
          prev
            .map((s) =>
              s.id === targetSessionId
                ? mergeRealtimeSessionReceiptFields(s, patch)
                : s,
            )
            .filter((s) =>
              matchesOmnichannelPlatformFilter(
                s,
                filtersRef.current.sourcePlatform,
              ),
            ),
        );
        setEscalatedQueue((prev) =>
          prev
            .map((s) =>
              s.id === targetSessionId
                ? mergeRealtimeSessionReceiptFields(s, patch)
                : s,
            )
            .filter((s) =>
              matchesOmnichannelPlatformFilter(
                s,
                filtersRef.current.sourcePlatform,
              ),
            ),
        );
      }
      if (
        targetSessionId === selectedSessionIdRef.current &&
        (patch || (incomingAttachments && incomingAttachments.length > 0))
      ) {
        setDetail((prev) => {
          if (!prev || prev.session.id !== targetSessionId) return prev;
          const nextSession = mergeRealtimeSessionReceiptFields(
            prev.session,
            patch,
          );
          let nextAttachments = prev.attachments ?? [];
          if (incomingAttachments && incomingAttachments.length > 0) {
            const incomingById = new Map(
              incomingAttachments.map((a) => [a.id, a]),
            );
            const mergedExisting = nextAttachments.map((existing) => {
              const inc = incomingById.get(existing.id);
              return inc ? { ...existing, ...inc } : existing;
            });
            const seen = new Set(mergedExisting.map((a) => a.id));
            const added = incomingAttachments.filter((a) => !seen.has(a.id));
            nextAttachments =
              added.length > 0 ? [...mergedExisting, ...added] : mergedExisting;
          }
          return {
            ...prev,
            session: nextSession,
            ...(nextSession.verifiedOrderContext !== undefined
              ? { verifiedOrderContext: nextSession.verifiedOrderContext }
              : {}),
            ...(nextSession.customerOrderProfile !== undefined
              ? { customerOrderProfile: nextSession.customerOrderProfile }
              : {}),
            ...(nextSession.legitimacyVerdict !== undefined
              ? { legitimacyVerdict: nextSession.legitimacyVerdict }
              : {}),
            attachments: nextAttachments,
          };
        });
      }
      return Boolean(patch);
    };

    const offHandoverReq = client.on(
      CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED,
      (raw) => {
        const inner =
          raw.payload && typeof raw.payload === 'object'
            ? (raw.payload as Record<string, unknown>)
            : raw;
        const eventSessionId = String(
          inner.sessionId ?? raw.sessionId ?? '',
        ).trim();
        const code = String(inner.sessionCode ?? raw.sessionId ?? '').slice(
          0,
          18,
        );
        const incomingTabCounts = normalizeTabCounts(
          inner.tabCounts ?? inner.tab_counts ?? raw.tabCounts ?? raw.tab_counts,
        );
        if (incomingTabCounts) {
          setTabCounts((prev) =>
            mergeSocketTabCounts(prev, incomingTabCounts, {
              currentAdminId: currentAdminIdRef.current,
            }),
          );
        }
        if (eventSessionId) {
          applyRealtimeReceiptPatch(eventSessionId, raw);
        }
        notify({
          kind: 'info',
          title: 'YÊU CẦU BÀN GIAO NHÂN VIÊN',
          message: `Phiên ${code} vừa yêu cầu gặp nhân viên tư vấn trực tiếp.`,
        });
        void loadSessionsAndQueue();
        void loadAnalytics();
        if (
          eventSessionId &&
          eventSessionId === selectedSessionIdRef.current
        ) {
          void loadSessionDetail(eventSessionId, true);
        }
      },
    );

    const offMessage = client.on(CHAT_SOCKET_EVENTS.MESSAGE, (raw) => {
      const eventSessionId = String(raw.sessionId ?? '').trim();
      const inner =
        raw.payload && typeof raw.payload === 'object'
          ? (raw.payload as Record<string, unknown>)
          : raw;
      const incomingTabCounts = normalizeTabCounts(
        inner.tabCounts ?? inner.tab_counts ?? raw.tabCounts ?? raw.tab_counts,
      );
      if (incomingTabCounts) {
        setTabCounts((prev) =>
          mergeSocketTabCounts(prev, incomingTabCounts, {
            currentAdminId: currentAdminIdRef.current,
          }),
        );
      }

      const rawMessagePayload = inner.message ?? inner;
      const incomingMsg = normalizeChatMessage(rawMessagePayload);
      const hadReceiptPatch = applyRealtimeReceiptPatch(
        eventSessionId,
        raw,
        incomingMsg?.attachments,
      );

      // Apply enriched unread / preview / awaitingStaffReply fields immediately
      const rawUnread =
        inner.unreadStaffCount ??
        inner.unread_staff_count ??
        raw.unreadStaffCount ??
        raw.unread_staff_count;
      const parsedUnread =
        rawUnread !== undefined &&
        rawUnread !== null &&
        Number.isFinite(Number(rawUnread))
          ? Math.max(0, Math.round(Number(rawUnread)))
          : undefined;
      const rawAwaiting =
        inner.awaitingStaffReply ??
        inner.awaiting_staff_reply ??
        raw.awaitingStaffReply ??
        raw.awaiting_staff_reply;
      const parsedAwaiting =
        typeof rawAwaiting === 'boolean' ? rawAwaiting : undefined;
      const rawPreview =
        inner.lastMessagePreview ??
        inner.last_message_preview ??
        raw.lastMessagePreview ??
        raw.last_message_preview;
      const parsedPreview =
        typeof rawPreview === 'string' && rawPreview.trim().length > 0
          ? rawPreview.trim()
          : incomingMsg &&
              incomingMsg.visibility !== ChatMessageVisibility.INTERNAL_WHISPER &&
              incomingMsg.contentRedacted.trim().length > 0
            ? incomingMsg.contentRedacted.trim()
            : undefined;
      const rawLastCustomerAt =
        inner.lastCustomerMessageAt ??
        inner.last_customer_message_at ??
        raw.lastCustomerMessageAt ??
        raw.last_customer_message_at;
      const parsedLastCustomerAt =
        typeof rawLastCustomerAt === 'string' && rawLastCustomerAt.trim()
          ? rawLastCustomerAt.trim()
          : undefined;

      if (
        eventSessionId &&
        (parsedUnread !== undefined ||
          parsedAwaiting !== undefined ||
          parsedPreview !== undefined ||
          parsedLastCustomerAt !== undefined)
      ) {
        const shouldBumpToTop =
          (parsedUnread !== undefined && parsedUnread > 0) ||
          (incomingMsg?.senderType === ChatSenderType.USER &&
            incomingMsg.visibility !== ChatMessageVisibility.INTERNAL_WHISPER);

        const applyUnreadFields = (s: ChatSessionDto): ChatSessionDto => ({
          ...s,
          ...(parsedUnread !== undefined
            ? { unreadStaffCount: parsedUnread }
            : {}),
          ...(parsedAwaiting !== undefined
            ? { awaitingStaffReply: parsedAwaiting }
            : {}),
          ...(parsedPreview !== undefined
            ? { lastMessagePreview: parsedPreview }
            : {}),
          ...(parsedLastCustomerAt !== undefined
            ? {
                lastCustomerMessageAt: parsedLastCustomerAt,
                lastMessageAt: parsedLastCustomerAt,
              }
            : {}),
        });

        setSessions((prev) => {
          const targetIdx = prev.findIndex((s) => s.id === eventSessionId);
          if (targetIdx < 0) return prev;
          const updated = applyUnreadFields(prev[targetIdx]!);
          if (shouldBumpToTop && !isClosedChatSessionStatus(updated.status)) {
            const rest = prev.filter((s) => s.id !== eventSessionId);
            return [updated, ...rest];
          }
          return prev.map((s) => (s.id === eventSessionId ? updated : s));
        });

        setEscalatedQueue((prev) =>
          prev.map((s) =>
            s.id === eventSessionId ? applyUnreadFields(s) : s,
          ),
        );

        if (eventSessionId === selectedSessionIdRef.current) {
          setDetail((prev) =>
            prev && prev.session.id === eventSessionId
              ? {
                  ...prev,
                  session: applyUnreadFields(prev.session),
                }
              : prev,
          );
        }
      }

      if (eventSessionId && eventSessionId === selectedSessionIdRef.current) {
        if (incomingMsg) {
          setDetail((prev) => {
            if (!prev || prev.session.id !== eventSessionId) return prev;
            if (prev.messages.some((m) => m.id === incomingMsg.id)) return prev;
            return {
              ...prev,
              messages: [...prev.messages, incomingMsg].sort(
                (a, b) => a.seqNo - b.seqNo,
              ),
            };
          });
          if (
            hadReceiptPatch ||
            (incomingMsg.attachments && incomingMsg.attachments.length > 0)
          ) {
            void loadSessionDetail(eventSessionId, true);
          }
        } else {
          void loadSessionDetail(eventSessionId, true);
        }
      }
      void loadSessionsAndQueue();
    });

    const offSessionUnreadUpdated = client.on(
      CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED,
      (raw) => {
        const inner =
          raw.payload && typeof raw.payload === 'object'
            ? (raw.payload as Record<string, unknown>)
            : raw;
        const eventSessionId = String(
          inner.sessionId ?? raw.sessionId ?? '',
        ).trim();
        const incomingTabCounts = normalizeTabCounts(
          inner.tabCounts ?? inner.tab_counts ?? raw.tabCounts ?? raw.tab_counts,
        );
        const eventActorId =
          typeof (
            inner.actorId ?? inner.actor_id ?? raw.actorId ?? raw.actor_id
          ) === 'string'
            ? String(
                inner.actorId ?? inner.actor_id ?? raw.actorId ?? raw.actor_id,
              )
            : null;
        if (incomingTabCounts) {
          setTabCounts((prev) =>
            mergeSocketTabCounts(prev, incomingTabCounts, {
              currentAdminId: currentAdminIdRef.current,
              eventActorId,
            }),
          );
        }
        if (!eventSessionId) return;

        const rawUnread = Number(
          inner.unreadStaffCount ?? inner.unread_staff_count ?? 0,
        );
        const unreadStaffCount = Number.isFinite(rawUnread)
          ? Math.max(0, Math.round(rawUnread))
          : 0;
        const awaitingStaffReply = Boolean(
          inner.awaitingStaffReply ?? inner.awaiting_staff_reply ?? false,
        );
        const lastCustomerMessageAt =
          typeof (
            inner.lastCustomerMessageAt ?? inner.last_customer_message_at
          ) === 'string'
            ? String(
                inner.lastCustomerMessageAt ?? inner.last_customer_message_at,
              )
            : undefined;
        const lastStaffReadAt =
          typeof (inner.lastStaffReadAt ?? inner.last_staff_read_at) ===
          'string'
            ? String(inner.lastStaffReadAt ?? inner.last_staff_read_at)
            : undefined;
        const lastMessagePreview =
          typeof (inner.lastMessagePreview ?? inner.last_message_preview) ===
            'string' &&
          String(
            inner.lastMessagePreview ?? inner.last_message_preview,
          ).trim().length > 0
            ? String(
                inner.lastMessagePreview ?? inner.last_message_preview,
              ).trim()
            : undefined;
        const rawStatus =
          typeof inner.status === 'string'
            ? inner.status.trim().toUpperCase()
            : '';
        const nextStatus = (
          Object.values(ChatSessionStatus) as string[]
        ).includes(rawStatus)
          ? (rawStatus as ChatSessionStatus)
          : undefined;

        const patchUnread = (s: ChatSessionDto): ChatSessionDto => ({
          ...s,
          ...(nextStatus ? { status: nextStatus } : {}),
          unreadStaffCount,
          awaitingStaffReply,
          ...(lastCustomerMessageAt !== undefined
            ? {
                lastCustomerMessageAt,
                lastMessageAt: lastCustomerMessageAt,
              }
            : {}),
          ...(lastStaffReadAt !== undefined ? { lastStaffReadAt } : {}),
          ...(lastMessagePreview !== undefined ? { lastMessagePreview } : {}),
        });

        const existedInList = sessionsRef.current.some(
          (s) => s.id === eventSessionId,
        );

        setSessions((prev) => {
          const idx = prev.findIndex((s) => s.id === eventSessionId);
          if (idx < 0) return prev;
          const updated = patchUnread(prev[idx]!);
          const tab = activeInboxTabRef.current;
          if (
            unreadStaffCount > 0 &&
            !isClosedChatSessionStatus(updated.status) &&
            (tab === 'needs_attention' || tab === 'mine' || tab === 'all')
          ) {
            const rest = prev.filter((s) => s.id !== eventSessionId);
            return [updated, ...rest];
          }
          return prev.map((s) => (s.id === eventSessionId ? updated : s));
        });

        setEscalatedQueue((prev) =>
          prev.map((s) => (s.id === eventSessionId ? patchUnread(s) : s)),
        );

        if (eventSessionId === selectedSessionIdRef.current) {
          setDetail((prev) =>
            prev && prev.session.id === eventSessionId
              ? {
                  ...prev,
                  session: patchUnread(prev.session),
                }
              : prev,
          );
        }

        // If a session with new unread messages isn't yet visible in the active tab
        // (e.g. a previously resolved session reopened), refresh the list!
        const currentTab = activeInboxTabRef.current;
        if (
          !existedInList &&
          (unreadStaffCount > 0 || awaitingStaffReply) &&
          (currentTab === 'needs_attention' ||
            currentTab === 'mine' ||
            currentTab === 'all')
        ) {
          void loadSessionsAndQueue();
        }
      },
    );

    const offSessionResolved = client.on(
      CHAT_SOCKET_EVENTS.SESSION_RESOLVED,
      (raw) => {
        const inner =
          raw.payload && typeof raw.payload === 'object'
            ? (raw.payload as Record<string, unknown>)
            : raw;
        const eventSessionId = String(
          inner.sessionId ?? raw.sessionId ?? '',
        ).trim();
        const incomingTabCounts = normalizeTabCounts(
          inner.tabCounts ?? inner.tab_counts ?? raw.tabCounts ?? raw.tab_counts,
        );
        const resolvedSession = inner.session
          ? normalizeChatSession(inner.session)
          : null;
        const status = parseClosedSessionStatusValue(
          inner.status ?? raw.status,
        );
        const resolvedAt =
          typeof (inner.resolvedAt ?? inner.resolved_at) === 'string'
            ? String(inner.resolvedAt ?? inner.resolved_at)
            : null;
        const closedAt =
          typeof (inner.closedAt ?? inner.closed_at) === 'string'
            ? String(inner.closedAt ?? inner.closed_at)
            : null;
        const resolvedByUserId =
          typeof (
            inner.resolvedByUserId ?? inner.resolved_by_user_id
          ) === 'string'
            ? String(inner.resolvedByUserId ?? inner.resolved_by_user_id)
            : null;
        const resolvedByRole = parseResolvedByRoleValue(
          inner.resolvedByRole ?? inner.resolved_by_role,
        );
        const sessionCodeFallback =
          typeof (inner.sessionCode ?? inner.session_code) === 'string'
            ? String(inner.sessionCode ?? inner.session_code)
            : undefined;

        if (eventSessionId) {
          applySessionResolvedLocally(eventSessionId, {
            resolvedSession,
            status,
            resolvedAt,
            closedAt,
            resolvedByUserId,
            resolvedByRole,
            serverTabCounts: incomingTabCounts,
            showFeedback: false,
            sessionCodeFallback,
          });
        } else if (incomingTabCounts) {
          setTabCounts((prev) =>
            mergeSocketTabCounts(prev, incomingTabCounts, {
              currentAdminId: currentAdminIdRef.current,
              eventActorId: resolvedByUserId,
            }),
          );
        }

        if (activeInboxTabRef.current === 'completed') {
          void loadSessionsAndQueue();
        }
        void loadAgentWorkload();
        void loadAnalytics();
      },
    );

    const offInternalWhisper = client.on(
      CHAT_SOCKET_EVENTS.INTERNAL_WHISPER,
      (raw) => {
        const inner =
          raw.payload && typeof raw.payload === 'object'
            ? (raw.payload as Record<string, unknown>)
            : raw;
        const eventSessionId = String(
          inner.sessionId ?? raw.sessionId ?? '',
        ).trim();
        if (!eventSessionId || eventSessionId !== selectedSessionIdRef.current) {
          return;
        }

        const sharedMetadata = normalizeWhisperAssistMetadata(inner.metadata);
        const promptMsg = normalizeChatMessage(
          inner.promptMessage ?? inner.prompt_message,
        );
        const whisperMsgRaw = normalizeChatMessage(
          inner.whisperMessage ?? inner.whisper_message,
        );
        const whisperMsg: ChatMessageDto | null = whisperMsgRaw
          ? {
              ...whisperMsgRaw,
              visibility: ChatMessageVisibility.INTERNAL_WHISPER,
              whisperMetadata: whisperMsgRaw.whisperMetadata ?? sharedMetadata,
            }
          : null;

        const incomingWhispers = [
          promptMsg
            ? {
                ...promptMsg,
                visibility: ChatMessageVisibility.INTERNAL_WHISPER,
              }
            : null,
          whisperMsg,
        ].filter((m): m is ChatMessageDto => Boolean(m));

        if (incomingWhispers.length > 0) {
          setDetail((prev) => {
            if (!prev || prev.session.id !== eventSessionId) return prev;
            const existingIds = new Set(prev.messages.map((m) => m.id));
            const toAdd = incomingWhispers.filter((m) => !existingIds.has(m.id));
            if (toAdd.length === 0) return prev;
            return {
              ...prev,
              messages: [...prev.messages, ...toAdd].sort(
                (a, b) => a.seqNo - b.seqNo,
              ),
            };
          });
        } else {
          // Staff-safe notification-only event on admin:chat-queue -> reload via role-projected REST detail
          void loadSessionDetail(eventSessionId, true);
        }
      },
    );

    const offTyping = client.on(CHAT_SOCKET_EVENTS.TYPING, (raw) => {
      const eventSessionId = String(raw.sessionId ?? '');
      if (eventSessionId !== selectedSessionIdRef.current) return;
      const inner =
        raw.payload && typeof raw.payload === 'object'
          ? (raw.payload as Record<string, unknown>)
          : raw;
      const senderType = String(inner.senderType ?? '');
      // Show customer typing indicator cleanly
      if (senderType === ChatSenderType.HUMAN_AGENT) return;
      const isTyping = Boolean(inner.isTyping);
      const senderName =
        typeof inner.senderName === 'string' && inner.senderName.trim()
          ? inner.senderName.trim()
          : 'Khách hàng';
      setTypingIndicator(isTyping ? { senderName, isTyping: true } : null);
      if (typingClearTimerRef.current !== null) {
        window.clearTimeout(typingClearTimerRef.current);
      }
      if (isTyping) {
        typingClearTimerRef.current = window.setTimeout(() => {
          setTypingIndicator(null);
          typingClearTimerRef.current = null;
        }, 3500);
      }
    });

    const handleLifecycleEvent = (raw: Record<string, unknown>) => {
      const eventSessionId = String(raw.sessionId ?? '');
      if (eventSessionId) {
        applyRealtimeReceiptPatch(eventSessionId, raw);
      }
      void loadSessionsAndQueue();
      void loadAnalytics();
      void loadAgentWorkload();
      if (eventSessionId && eventSessionId === selectedSessionIdRef.current) {
        void loadSessionDetail(eventSessionId, true);
      }
    };

    const offSlaWarning = client.on(CHAT_SOCKET_EVENTS.SLA_WARNING, (raw) => {
      const inner =
        raw.payload && typeof raw.payload === 'object'
          ? (raw.payload as Record<string, unknown>)
          : raw;
      const eventSessionId = String(
        inner.sessionId ?? raw.sessionId ?? '',
      ).trim();
      const rawCode = String(
        inner.sessionCode ?? inner.session_code ?? eventSessionId,
      ).trim();
      const sessionCode = (rawCode || eventSessionId || 'CSKH').slice(0, 24);
      const remainingRaw = Number(
        inner.remainingSeconds ?? inner.remaining_seconds,
      );
      const remainingSeconds = Number.isFinite(remainingRaw)
        ? Math.max(0, Math.round(remainingRaw))
        : null;
      const sentAt =
        typeof (inner.slaWarningSentAt ?? inner.sla_warning_sent_at) ===
        'string'
          ? String(inner.slaWarningSentAt ?? inner.sla_warning_sent_at)
          : new Date().toISOString();

      if (eventSessionId) {
        const receiptPatch = extractRealtimeReceiptSessionPatch(raw);
        setLiveSlaWarningIds((prev) => ({
          ...prev,
          [eventSessionId]: sentAt,
        }));
        setSessions((prev) =>
          prev.map((s) => {
            if (s.id !== eventSessionId) return s;
            const merged = mergeRealtimeSessionReceiptFields(s, receiptPatch);
            return !merged.firstAgentReplyAt
              ? {
                  ...merged,
                  slaWarningActive: true,
                  slaWarningSentAt: merged.slaWarningSentAt ?? sentAt,
                }
              : merged;
          }),
        );
        setEscalatedQueue((prev) =>
          prev.map((s) => {
            if (s.id !== eventSessionId) return s;
            const merged = mergeRealtimeSessionReceiptFields(s, receiptPatch);
            return !merged.firstAgentReplyAt
              ? {
                  ...merged,
                  slaWarningActive: true,
                  slaWarningSentAt: merged.slaWarningSentAt ?? sentAt,
                }
              : merged;
          }),
        );
        setDetail((prev) => {
          if (!prev || prev.session.id !== eventSessionId) return prev;
          const merged = mergeRealtimeSessionReceiptFields(
            prev.session,
            receiptPatch,
          );
          return {
            ...prev,
            session: !merged.firstAgentReplyAt
              ? {
                  ...merged,
                  slaWarningActive: true,
                  slaWarningSentAt: merged.slaWarningSentAt ?? sentAt,
                }
              : merged,
          };
        });
        setSlaWarningAlerts((prev) => {
          const withoutDup = prev.filter((a) => a.sessionId !== eventSessionId);
          return [
            {
              sessionId: eventSessionId,
              sessionCode,
              remainingSeconds,
              receivedAt: sentAt,
            },
            ...withoutDup,
          ].slice(0, 5);
        });
      }

      notify({
        kind: 'error',
        title: 'CẢNH BÁO SLA SẮP QUÁ HẠN',
        message: `⚠ Phiên #${sessionCode} sắp quá hạn SLA (< 2 phút)!`,
      });
      void loadSessionsAndQueue();
      void loadAgentWorkload();
      void loadAnalytics();
    });

    const handleSessionResumedAiEvent = (raw: Record<string, unknown>) => {
      const inner =
        raw.payload && typeof raw.payload === 'object'
          ? (raw.payload as Record<string, unknown>)
          : raw;
      const eventSessionId = String(
        inner.sessionId ?? raw.sessionId ?? '',
      ).trim();
      if (eventSessionId) {
        applyRealtimeReceiptPatch(eventSessionId, raw);
        setEscalatedQueue((prev) =>
          prev.filter((s) => s.id !== eventSessionId),
        );
        setSessions((prev) =>
          prev.map((s) =>
            s.id === eventSessionId
              ? {
                  ...s,
                  status: ChatSessionStatus.ACTIVE,
                  aiMuted: false,
                  customerCanResumeAi: false,
                  handoverLockedOneWay: false,
                  handoverIntentTrigger: null,
                }
              : s,
          ),
        );
        if (eventSessionId === selectedSessionIdRef.current) {
          setDetail((prev) =>
            prev && prev.session.id === eventSessionId
              ? {
                  ...prev,
                  session: {
                    ...prev.session,
                    status: ChatSessionStatus.ACTIVE,
                    aiMuted: false,
                    customerCanResumeAi: false,
                    handoverLockedOneWay: false,
                    handoverIntentTrigger: null,
                  },
                }
              : prev,
          );
          void loadSessionDetail(eventSessionId, true);
        }
      }
      void loadSessionsAndQueue();
      void loadAnalytics();
      void loadAgentWorkload();
    };

    const offTaken = client.on(
      CHAT_SOCKET_EVENTS.HANDOVER_TAKEN,
      handleLifecycleEvent,
    );
    const offAutoAssigned = client.on(
      CHAT_SOCKET_EVENTS.SESSION_AUTO_ASSIGNED,
      (raw) => {
        const parsedAuto = normalizeAutoAssignedSocketEvent(raw);
        if (!parsedAuto) {
          handleLifecycleEvent(raw);
          return;
        }

        const currentUserId = currentAdminIdRef.current;
        const isAssignedToMe = Boolean(
          currentUserId &&
            parsedAuto.assignedAgentId &&
            currentUserId === parsedAuto.assignedAgentId,
        );
        const existingInList =
          sessionsRef.current.find((s) => s.id === parsedAuto.sessionId) ??
          escalatedQueueRef.current.find(
            (s) => s.id === parsedAuto.sessionId,
          ) ??
          null;
        const wasAlreadyMine = Boolean(
          currentUserId &&
            existingInList &&
            existingInList.assignedAgentId === currentUserId &&
            !isClosedChatSessionStatus(existingInList.status),
        );
        const wasPreviouslyMineReassignedAway =
          !isAssignedToMe &&
          Boolean(
            (currentUserId &&
              ((parsedAuto.previousAssignedAgentId &&
                parsedAuto.previousAssignedAgentId === currentUserId) ||
                (parsedAuto.previousAgentId &&
                  parsedAuto.previousAgentId === currentUserId))) ||
              wasAlreadyMine,
          );
        const hadUnreadAlready =
          Math.max(0, existingInList?.unreadStaffCount ?? 0) > 0;

        setEscalatedQueue((prev) =>
          prev.filter((s) => s.id !== parsedAuto.sessionId),
        );

        setSessions((prev) =>
          upsertAutoAssignedSessionForTab(prev, parsedAuto, {
            activeTab: activeInboxTabRef.current,
            currentAdminId: currentUserId,
            allowedChannels: permissions.allowedChannels,
            activeSourcePlatformFilter: filtersRef.current.sourcePlatform,
          }),
        );

        if (parsedAuto.tabCounts) {
          setTabCounts((prev) => {
            const merged = mergeSocketTabCounts(prev, parsedAuto.tabCounts!, {
              currentAdminId: currentUserId,
              eventActorId: parsedAuto.assignedAgentId,
              incrementMineIfMatched: isAssignedToMe && !wasAlreadyMine,
              decrementMineIfMatched: wasPreviouslyMineReassignedAway,
            });
            return {
              ...merged,
              totalUnreadMessages: Math.max(
                isAssignedToMe ? 1 : 0,
                merged.totalUnreadMessages,
              ),
            };
          });
        } else {
          setTabCounts((prev) => ({
            ...prev,
            needsActionCount: Math.max(
              1,
              prev.needsActionCount + (existingInList ? 0 : 1),
            ),
            mineCount: isAssignedToMe
              ? wasAlreadyMine
                ? Math.max(1, prev.mineCount)
                : prev.mineCount + 1
              : wasPreviouslyMineReassignedAway
                ? Math.max(0, prev.mineCount - 1)
                : prev.mineCount,
            totalUnreadMessages: Math.max(
              1,
              prev.totalUnreadMessages +
                (hadUnreadAlready ? 0 : parsedAuto.unreadStaffCount),
            ),
          }));
        }

        if (isAssignedToMe) {
          const toast = buildAutoAssignedToastNotification(parsedAuto);
          notify({
            kind: 'info',
            title: toast.title,
            message: toast.message,
          });
          setAutoAssignedNotice({
            sessionId: parsedAuto.sessionId,
            sessionCode: parsedAuto.sessionCode,
            orderCode: parsedAuto.orderCode,
            rmaCode: parsedAuto.rmaCode,
            dispatchMode: parsedAuto.dispatchMode,
          });
          if (autoAssignedNoticeTimerRef.current !== null) {
            window.clearTimeout(autoAssignedNoticeTimerRef.current);
          }
          autoAssignedNoticeTimerRef.current = window.setTimeout(() => {
            setAutoAssignedNotice(null);
            autoAssignedNoticeTimerRef.current = null;
          }, 10_000);

          if (!selectedSessionIdRef.current) {
            setSelectedSessionId(parsedAuto.sessionId);
          }
        }

        if (parsedAuto.sessionId === selectedSessionIdRef.current) {
          setDetail((prev) =>
            prev && prev.session.id === parsedAuto.sessionId
              ? {
                  ...prev,
                  session: {
                    ...prev.session,
                    status: ChatSessionStatus.AGENT_HANDLING,
                    aiMuted: true,
                    handoverLockedOneWay: true,
                    assignedAgentId:
                      parsedAuto.assignedAgentId ??
                      prev.session.assignedAgentId,
                    assignedAgentName:
                      parsedAuto.assignedAgentName ??
                      prev.session.assignedAgentName,
                    dispatchMode: parsedAuto.dispatchMode,
                    ...(parsedAuto.slaReassignCount !== undefined
                      ? { slaReassignCount: parsedAuto.slaReassignCount }
                      : {}),
                    autoAssignedAt: parsedAuto.autoAssignedAt,
                    unreadStaffCount: Math.max(
                      1,
                      parsedAuto.unreadStaffCount,
                      prev.session.unreadStaffCount ?? 0,
                    ),
                    awaitingStaffReply: true,
                  } as ChatSessionDto,
                }
              : prev,
          );
          void loadSessionDetail(parsedAuto.sessionId, true);
        }

        void loadSessionsAndQueue();
        void loadAgentWorkload();
        void loadAnalytics();
      },
    );
    const offReleased = client.on(
      CHAT_SOCKET_EVENTS.HANDOVER_RELEASED,
      handleSessionResumedAiEvent,
    );
    const offResumedAi = client.on(
      'SESSION_RESUMED_AI',
      handleSessionResumedAiEvent,
    );
    const offResumedAiSocket = client.on(
      'chat:session:resumed-ai',
      handleSessionResumedAiEvent,
    );
    const offClosed = client.on(
      CHAT_SOCKET_EVENTS.SESSION_CLOSED,
      (raw) => {
        const inner =
          raw.payload && typeof raw.payload === 'object'
            ? (raw.payload as Record<string, unknown>)
            : raw;
        const eventSessionId = String(
          inner.sessionId ?? raw.sessionId ?? '',
        ).trim();
        const incomingTabCounts = normalizeTabCounts(
          inner.tabCounts ?? inner.tab_counts ?? raw.tabCounts ?? raw.tab_counts,
        );
        if (eventSessionId) {
          applySessionResolvedLocally(eventSessionId, {
            status: parseClosedSessionStatusValue(inner.status ?? raw.status),
            resolvedAt:
              typeof (inner.resolvedAt ?? inner.resolved_at) === 'string'
                ? String(inner.resolvedAt ?? inner.resolved_at)
                : null,
            resolvedByUserId:
              typeof (
                inner.resolvedByUserId ?? inner.resolved_by_user_id
              ) === 'string'
                ? String(inner.resolvedByUserId ?? inner.resolved_by_user_id)
                : null,
            resolvedByRole: parseResolvedByRoleValue(
              inner.resolvedByRole ?? inner.resolved_by_role,
            ),
            serverTabCounts: incomingTabCounts,
            showFeedback: false,
          });
        } else if (incomingTabCounts) {
          const closedActorId =
            typeof (
              inner.resolvedByUserId ??
              inner.resolved_by_user_id ??
              inner.closedBy ??
              inner.closed_by
            ) === 'string'
              ? String(
                  inner.resolvedByUserId ??
                    inner.resolved_by_user_id ??
                    inner.closedBy ??
                    inner.closed_by,
                )
              : null;
          setTabCounts((prev) =>
            mergeSocketTabCounts(prev, incomingTabCounts, {
              currentAdminId: currentAdminIdRef.current,
              eventActorId: closedActorId,
            }),
          );
        }
        handleLifecycleEvent(raw);
      },
    );

    client.connect();

    return () => {
      offHandoverReq();
      offMessage();
      offSessionUnreadUpdated();
      offSessionResolved();
      offInternalWhisper();
      offTyping();
      offSlaWarning();
      offTaken();
      offAutoAssigned();
      offReleased();
      offResumedAi();
      offResumedAiSocket();
      offClosed();
      if (typingClearTimerRef.current !== null) {
        window.clearTimeout(typingClearTimerRef.current);
      }
      client.disconnect();
      socketRef.current = null;
    };
  }, [
    permissions.canRead,
    permissions.allowedChannels,
    notify,
    applySessionResolvedLocally,
    loadSessionsAndQueue,
    loadSessionDetail,
    loadAnalytics,
    loadAgentWorkload,
  ]);

  // Subscribe to newly selected session room `chat:<sessionId>`
  useEffect(() => {
    if (!selectedSessionId) return;
    socketRef.current?.emit(CHAT_SOCKET_EVENTS.SUBSCRIBE, {
      sessionId: selectedSessionId,
    });
  }, [selectedSessionId]);

  // Gentle fallback polling if WebSocket is offline/reconnecting
  useEffect(() => {
    if (realtimeState === 'connected') return undefined;
    const timer = window.setInterval(() => {
      if (
        typeof document !== 'undefined' &&
        document.visibilityState === 'hidden'
      ) {
        return;
      }
      void loadSessionsAndQueue();
      if (selectedSessionIdRef.current) {
        void loadSessionDetail(selectedSessionIdRef.current, true);
      }
    }, 12_000);
    return () => window.clearInterval(timer);
  }, [realtimeState, loadSessionsAndQueue, loadSessionDetail]);

  // --- Governance Actions ---

  const handleUpdatePresence = useCallback(
    async (nextStatus: ChatAgentPresenceStatus, nextWipCap: number) => {
      if (!permissions.canHandover) return;
      setPresenceUpdating(true);
      setMyPresenceStatus(nextStatus);
      setMyWipCap(nextWipCap);

      const res = await updateAdminChatbotAgentPresence({
        status: nextStatus,
        wipCap: nextWipCap,
        agentName: currentAgentDisplayName,
        autoDrainQueue: nextStatus === ChatAgentPresenceStatus.ONLINE,
      });
      setPresenceUpdating(false);

      if (res.ok && res.data) {
        const updated = normalizeAgentWorkload(res.data);
        if (updated) {
          setMyPresenceStatus(updated.status);
          setMyWipCap(updated.wipCap);
          if (updated.activeWipCount < updated.wipCap) {
            setWipCapLockedByServer(false);
          }
        }
        notify({
          kind: 'success',
          title: 'CẬP NHẬT TRẠNG THÁI CSKH',
          message: `Trạng thái: ${CHAT_AGENT_PRESENCE_LABELS_VI[nextStatus]} (${CHAT_AGENT_PRESENCE_DESCRIPTIONS_VI[nextStatus]}) · Trần WIP: ${nextWipCap} phiên.`,
        });
        await Promise.all([
          loadSessionsAndQueue(),
          loadAgentWorkload(),
          loadAnalytics(),
        ]);
      } else {
        notify({
          kind: 'error',
          title: 'KHÔNG THỂ CẬP NHẬT TRẠNG THÁI',
          message:
            res.error?.message ||
            'Không thể cập nhật trạng thái trực tuyến và trần WIP.',
        });
        void loadAgentWorkload();
      }
    },
    [
      permissions.canHandover,
      currentAgentDisplayName,
      notify,
      loadSessionsAndQueue,
      loadAgentWorkload,
      loadAnalytics,
    ],
  );

  const handleClaimNextPriority = useCallback(async () => {
    if (!permissions.canHandover || claimingNext) return;
    setClaimingNext(true);
    const effectiveChannel = permissions.lockedToStorefrontOnly
      ? ChatChannel.STOREFRONT
      : filters.channel !== 'ALL'
        ? filters.channel
        : undefined;

    const res = await claimNextPriorityChatbotSession({
      channel: effectiveChannel,
      priorityTier:
        filters.priorityTier !== 'ALL' ? filters.priorityTier : undefined,
    });
    setClaimingNext(false);

    if (res.wipCapReached || res.status === 409) {
      setWipCapLockedByServer(true);
      const myCurrent = roster?.agents.find(
        (a) => a.agentId === currentAdminId,
      );
      const activeCount =
        res.wipCapActiveCount ?? myCurrent?.activeWipCount ?? myWipCap;
      const capLimit = res.wipCapLimit ?? myCurrent?.wipCap ?? myWipCap;
      notify({
        kind: 'error',
        title: 'ĐẠT TRẦN TẢI WIP (409)',
        message: `Bạn đã đạt trần tải WIP (${activeCount}/${capLimit} phiên). Vui lòng hoàn tất bớt phiên trước khi nhận thêm.`,
      });
      void loadAgentWorkload();
      return;
    }

    if (res.ok && res.data) {
      if (res.data.claimed && res.data.session) {
        const claimedSession = normalizeChatSession(res.data.session);
        const sessionId = claimedSession?.id ?? res.data.session.id;
        const sessionCode =
          claimedSession?.sessionCode ??
          res.data.session.sessionCode ??
          sessionId.slice(0, 12);
        setWipCapLockedByServer(false);
        setSelectedSessionId(sessionId);
        setFocusMessageId(null);
        void triggerMarkSessionRead(sessionId, claimedSession);
        notify({
          kind: 'success',
          title: 'NHẬN PHIÊN ƯU TIÊN THÀNH CÔNG',
          message: `Đã nhận phiên ưu tiên #${sessionCode}. Bạn có thể hỗ trợ khách hàng ngay.`,
        });
        await Promise.all([
          loadSessionDetail(sessionId),
          loadSessionsAndQueue(),
          loadAgentWorkload(),
          loadAnalytics(),
        ]);
        return;
      }

      if (
        res.data.reason === ClaimNextPrioritySessionReason.QUEUE_EMPTY ||
        !res.data.claimed
      ) {
        notify({
          kind: 'info',
          title: 'HÀNG ĐỢI TRỐNG',
          message: 'Hiện không còn phiên chờ nào trong hàng đợi.',
        });
        await Promise.all([loadSessionsAndQueue(), loadAgentWorkload()]);
        return;
      }
    }

    notify({
      kind: 'error',
      title: 'KHÔNG THỂ NHẬN PHIÊN ƯU TIÊN',
      message:
        res.error?.message ||
        'Không thể nhận phiên ưu tiên tiếp theo. Vui lòng thử lại.',
    });
  }, [
    permissions.canHandover,
    permissions.lockedToStorefrontOnly,
    claimingNext,
    filters.channel,
    filters.priorityTier,
    roster?.agents,
    currentAdminId,
    myWipCap,
    notify,
    triggerMarkSessionRead,
    loadSessionDetail,
    loadSessionsAndQueue,
    loadAgentWorkload,
    loadAnalytics,
  ]);

  const handleTakeoverById = useCallback(
    async (sessionId: string) => {
      if (!permissions.canHandover) return;
      setBusyAction('takeover');
      setTakingOverSessionId(sessionId);
      const res = await adminFetch<unknown>(
        `/api/v1/admin/chatbot/sessions/${encodeURIComponent(sessionId)}/takeover`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      setBusyAction(null);
      setTakingOverSessionId(null);

      if (res.ok) {
        notify({
          kind: 'success',
          title: 'TIẾP QUẢN PHIÊN CHAT',
          message:
            'Đã khóa tự động AI (AI đang tạm dừng). Bạn có thể trao đổi trực tiếp với khách hàng.',
        });
        setSelectedSessionId(sessionId);
        void triggerMarkSessionRead(sessionId);
        await Promise.all([
          loadSessionDetail(sessionId),
          loadSessionsAndQueue(),
          loadAgentWorkload(),
          loadAnalytics(),
        ]);
      } else if (
        res.status === 409 ||
        String(res.error?.code ?? '') === 'SESSION_ALREADY_CLAIMED'
      ) {
        notify({
          kind: 'info',
          title: 'PHIÊN ĐÃ CÓ CHUYÊN VIÊN TIẾP NHẬN (409)',
          message:
            res.error?.message ||
            'Một chuyên viên CSKH khác vừa tiếp quản phiên này ngay trước bạn. Đang làm mới hàng đợi...',
        });
        await Promise.all([
          loadSessionsAndQueue(),
          loadSessionDetail(sessionId, true),
          loadAgentWorkload(),
          loadAnalytics(),
        ]);
      } else {
        notify({
          kind: 'error',
          title: 'KHÔNG THỂ TIẾP QUẢN',
          message:
            res.error?.message || 'Thao tác tiếp quản phiên không thành công.',
        });
      }
    },
    [
      permissions.canHandover,
      notify,
      triggerMarkSessionRead,
      loadSessionDetail,
      loadSessionsAndQueue,
      loadAgentWorkload,
      loadAnalytics,
    ],
  );

  const handleReleaseToAi = useCallback(async () => {
    if (!selectedSessionId || !permissions.canHandover) return;
    setBusyAction('release');
    const res = await adminFetch<unknown>(
      `/api/v1/admin/chatbot/sessions/${encodeURIComponent(selectedSessionId)}/release-to-ai`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    setBusyAction(null);

    if (res.ok) {
      notify({
        kind: 'success',
        title: 'TRẢ LẠI AI TỰ ĐỘNG',
        message: 'Đã mở khóa AI (AI đang hoạt động). Trợ lý TryVibe Fashion Store AI sẽ tiếp tục hỗ trợ.',
      });
      await Promise.all([
        loadSessionDetail(selectedSessionId),
        loadSessionsAndQueue(),
        loadAgentWorkload(),
        loadAnalytics(),
      ]);
    } else if (
      res.status === 409 ||
      String(res.error?.code ?? '') === 'HANDOVER_LOCKED_ONE_WAY'
    ) {
      notify({
        kind: 'error',
        title: 'KHÓA BÀN GIAO 1 CHIỀU (409)',
        message:
          res.error?.message ||
          'Phiên giao dịch/khiếu nại nhạy cảm đã khóa bàn giao 1 chiều sang Chuyên viên CSKH, không thể trả lại cho AI tự động.',
      });
      void loadSessionDetail(selectedSessionId, true);
    } else {
      notify({
        kind: 'error',
        title: 'LỖI TRẢ PHIÊN VỀ AI',
        message: res.error?.message || 'Không thể trả phiên lại cho AI.',
      });
    }
  }, [
    selectedSessionId,
    permissions.canHandover,
    notify,
    loadSessionDetail,
    loadSessionsAndQueue,
    loadAgentWorkload,
    loadAnalytics,
  ]);

  const handleCloseSession = useCallback(async () => {
    if (!selectedSessionId || !permissions.canHandover) return;
    const targetSessionId = selectedSessionId;
    const targetExisting =
      sessionsRef.current.find((s) => s.id === targetSessionId) ??
      detail?.session ??
      null;
    setBusyAction('close');
    const res = await resolveAdminChatbotSession(targetSessionId);
    setBusyAction(null);

    if (res.ok) {
      setWipCapLockedByServer(false);
      const resolvedSession = res.session
        ? normalizeChatSession(res.session)
        : null;
      const fallbackRole: ChatResolvedByRole = permissions.isSuperAdmin
        ? ChatResolvedByRole.SUPER_ADMIN
        : ChatResolvedByRole.ORDER_STAFF;

      applySessionResolvedLocally(targetSessionId, {
        resolvedSession,
        status: ChatSessionStatus.RESOLVED,
        resolvedAt: res.resolvedAt ?? new Date().toISOString(),
        resolvedByUserId: res.resolvedByUserId ?? currentAdminId ?? null,
        resolvedByRole: res.resolvedByRole ?? fallbackRole,
        serverTabCounts: res.tabCounts,
        isAuthoritativeMineCount: true,
        showFeedback: true,
        sessionCodeFallback: targetExisting?.sessionCode,
      });

      if (!res.tabCounts) {
        const wasActive = targetExisting
          ? !isClosedChatSessionStatus(targetExisting.status)
          : true;
        const wasMine =
          Boolean(currentAdminId) &&
          targetExisting?.assignedAgentId === currentAdminId;
        const prevUnread = Math.max(0, targetExisting?.unreadStaffCount ?? 0);
        setTabCounts((prev) => ({
          needsActionCount: wasActive
            ? Math.max(0, prev.needsActionCount - 1)
            : prev.needsActionCount,
          mineCount: wasMine ? Math.max(0, prev.mineCount - 1) : prev.mineCount,
          waitingImageCount:
            targetExisting?.status === ChatSessionStatus.WAITING_EVIDENCE
              ? Math.max(0, prev.waitingImageCount - 1)
              : prev.waitingImageCount,
          completedCount: prev.completedCount + 1,
          totalUnreadMessages: Math.max(
            0,
            prev.totalUnreadMessages - prevUnread,
          ),
        }));
      }

      await Promise.all([
        loadSessionsAndQueue(),
        loadAgentWorkload(),
        loadAnalytics(),
      ]);
    } else {
      notify({
        kind: 'error',
        title: 'KHÔNG THỂ HOÀN TẤT PHIÊN',
        message: res.error?.message || 'Lỗi khi hoàn tất phiên hội thoại.',
      });
    }
  }, [
    selectedSessionId,
    permissions.canHandover,
    permissions.isSuperAdmin,
    currentAdminId,
    detail?.session,
    applySessionResolvedLocally,
    notify,
    loadSessionsAndQueue,
    loadAgentWorkload,
    loadAnalytics,
  ]);

  const handleExecuteCompensation = useCallback(
    async (
      payload: ExecuteCompensationResolutionRequest,
      idempotencyKey: string,
    ): Promise<boolean> => {
      if (!selectedSessionId || !permissions.canExecuteCompensation) {
        return false;
      }
      setBusyAction('compensation');
      const res = await executeChatbotCompensation(
        selectedSessionId,
        payload,
        idempotencyKey,
      );
      setBusyAction(null);

      if (res.ok && res.data) {
        setWipCapLockedByServer(false);
        const comp = res.data.compensationResult;
        const resolvedRole: ChatResolvedByRole = permissions.isSuperAdmin
          ? ChatResolvedByRole.SUPER_ADMIN
          : ChatResolvedByRole.ORDER_STAFF;
        applySessionResolvedLocally(selectedSessionId, {
          status: ChatSessionStatus.RESOLVED,
          resolvedAt: new Date().toISOString(),
          resolvedByUserId: currentAdminId ?? null,
          resolvedByRole: resolvedRole,
          showFeedback: false,
        });
        notify({
          kind: 'success',
          title: '✓ ĐÃ XÁC NHẬN ĐỀN BÙ 1-CHẠM',
          message: comp?.voucherCode
            ? `Hoàn tất xử lý & cấp Voucher ${comp.voucherCode} (${formatVnd(comp.voucherAmountVnd)}). Đã chuyển phiên sang Đã hoàn thành.`
            : 'Hoàn tất xử lý đền bù 1-chạm và chuyển phiên sang Đã hoàn thành.',
        });
        await Promise.all([
          loadSessionsAndQueue(),
          loadAgentWorkload(),
          loadAnalytics(),
        ]);
        onRefreshOverview?.();
        return true;
      }

      if (
        res.status === 409 ||
        String(res.error?.code ?? '') === 'ALREADY_COMPENSATED'
      ) {
        notify({
          kind: 'info',
          title: 'PHIÊN ĐÃ ĐƯỢC ĐỀN BÙ TRƯỚC ĐÓ (409)',
          message:
            res.error?.message ||
            'Phiên này đã hoàn tất xác nhận đền bù trước đó. Đang tải lại trạng thái mới nhất...',
        });
        await Promise.all([
          loadSessionDetail(selectedSessionId, true),
          loadSessionsAndQueue(),
        ]);
        return false;
      }

      notify({
        kind: 'error',
        title: 'THỰC THI ĐỀN BÙ THẤT BẠI',
        message:
          res.error?.message ||
          'Không thể thực thi đền bù 1-chạm. Kiểm tra quyền hạn / mã đơn hàng / 2FA và thử lại.',
      });
      return false;
    },
    [
      selectedSessionId,
      permissions.canExecuteCompensation,
      permissions.isSuperAdmin,
      currentAdminId,
      applySessionResolvedLocally,
      notify,
      loadSessionDetail,
      loadSessionsAndQueue,
      loadAgentWorkload,
      loadAnalytics,
      onRefreshOverview,
    ],
  );

  const handleSendAgentReply = useCallback(
    async (content: string): Promise<boolean> => {
      if (!selectedSessionId || !permissions.canHandover) return false;
      setBusyAction('reply');
      const res = await adminFetch<unknown>(
        `/api/v1/admin/chatbot/sessions/${encodeURIComponent(selectedSessionId)}/reply`,
        {
          method: 'POST',
          body: JSON.stringify({ content, message: content }),
        },
      );
      setBusyAction(null);

      if (res.ok) {
        setLiveSlaWarningIds((prev) => {
          if (!prev[selectedSessionId]) return prev;
          const next = { ...prev };
          delete next[selectedSessionId];
          return next;
        });
        setSlaWarningAlerts((prev) =>
          prev.filter((a) => a.sessionId !== selectedSessionId),
        );
        const repliedAtIso = new Date().toISOString();
        setSessions((prev) =>
          prev.map((s) =>
            s.id === selectedSessionId
              ? {
                  ...s,
                  unreadStaffCount: 0,
                  awaitingStaffReply: false,
                  lastStaffReadAt: repliedAtIso,
                }
              : s,
          ),
        );
        setEscalatedQueue((prev) =>
          prev.map((s) =>
            s.id === selectedSessionId
              ? {
                  ...s,
                  unreadStaffCount: 0,
                  awaitingStaffReply: false,
                  lastStaffReadAt: repliedAtIso,
                }
              : s,
          ),
        );
        setDetail((prev) =>
          prev && prev.session.id === selectedSessionId
            ? {
                ...prev,
                session: {
                  ...prev.session,
                  unreadStaffCount: 0,
                  awaitingStaffReply: false,
                  lastStaffReadAt: repliedAtIso,
                },
              }
            : prev,
        );
        await Promise.all([
          loadSessionDetail(selectedSessionId, true),
          loadSessionsAndQueue(),
        ]);
        return true;
      }

      notify({
        kind: 'error',
        title: 'GỬI TIN NHẮN THẤT BẠI',
        message: res.error?.message || 'Không thể gửi tin nhắn nhân viên.',
      });
      return false;
    },
    [
      selectedSessionId,
      permissions.canHandover,
      loadSessionDetail,
      loadSessionsAndQueue,
      notify,
    ],
  );

  const handleSendWhisperAi = useCallback(
    async (payload: WhisperAiAssistRequest): Promise<boolean> => {
      if (!selectedSessionId || !permissions.canHandover) return false;
      setBusyAction('whisper');
      const targetSessionId = selectedSessionId;
      const res = await sendAdminWhisperAiAssist(targetSessionId, payload);
      setBusyAction(null);

      if (res.ok && res.data) {
        const { promptMessage, whisperMessage, metadata } = res.data;
        if (selectedSessionIdRef.current === targetSessionId) {
          setDetail((prev) => {
            if (!prev || prev.session.id !== targetSessionId) return prev;
            const byId = new Map(prev.messages.map((m) => [m.id, m]));
            byId.set(promptMessage.id, promptMessage);
            byId.set(whisperMessage.id, whisperMessage);
            return {
              ...prev,
              messages: Array.from(byId.values()).sort(
                (a, b) => a.seqNo - b.seqNo,
              ),
            };
          });

          if (metadata.customerOrders && metadata.customerOrders.length > 0) {
            const hydratedOrders = metadata.customerOrders;
            setMentionableOrdersData((prev) => {
              const nextData: MentionableOrdersResponse = {
                sessionId: targetSessionId,
                orders: hydratedOrders,
                activeOrderCode:
                  metadata.orderSnapshotCard?.orderCode ??
                  hydratedOrders.find((o) => o.isSessionActiveOrder)
                    ?.orderCode ??
                  prev?.activeOrderCode ??
                  null,
                quickPrompts:
                  prev?.quickPrompts && prev.quickPrompts.length > 0
                    ? prev.quickPrompts
                    : [...DEFAULT_WHISPER_QUICK_PROMPTS],
              };
              mentionableOrdersCacheRef.current.set(`${targetSessionId}::`, {
                data: nextData,
                fetchedAt: Date.now(),
              });
              return nextData;
            });
          } else {
            mentionableOrdersCacheRef.current.delete(`${targetSessionId}::`);
            void loadMentionableOrders(targetSessionId);
          }
        }
        return true;
      }

      notify({
        kind: 'error',
        title: 'KHÔNG THỂ HỎI TRYVIBE AI NỘI BỘ',
        message:
          res.error?.message ||
          'Không thể gửi yêu cầu tham mưu nội bộ tới TryVibe AI. Vui lòng thử lại.',
      });
      return false;
    },
    [selectedSessionId, permissions.canHandover, notify, loadMentionableOrders],
  );

  const handleSearchMentionableOrders = useCallback(
    (query: string) => {
      if (!selectedSessionId) return;
      void loadMentionableOrders(selectedSessionId, query);
    },
    [selectedSessionId, loadMentionableOrders],
  );

  const handleAgentTyping = useCallback(
    (isTyping: boolean) => {
      if (!selectedSessionId || !permissions.canHandover) return;
      socketRef.current?.emit(CHAT_SOCKET_EVENTS.TYPING, {
        sessionId: selectedSessionId,
        isTyping,
        senderType: ChatSenderType.HUMAN_AGENT,
        senderName:
          adminSession?.user.email?.split('@')[0] ||
          'Chuyên viên TryVibe Fashion Store',
      });
    },
    [selectedSessionId, permissions.canHandover, adminSession?.user.email],
  );

  const handleFlagAbuse = useCallback(
    async (reason: string, forceClose: boolean): Promise<boolean> => {
      if (!selectedSessionId || !permissions.canModerate) return false;
      setBusyAction('flag');
      const res = await adminFetch<unknown>(
        `/api/v1/admin/chatbot/sessions/${encodeURIComponent(selectedSessionId)}/flag-abuse`,
        {
          method: 'POST',
          body: JSON.stringify({ reason, forceClose }),
        },
      );
      setBusyAction(null);

      if (res.ok) {
        notify({
          kind: 'success',
          title: 'KIỂM DUYỆT AN TOÀN AI',
          message:
            'Đã gắn cờ FLAGGED_ABUSE, khóa tự động AI và ghi nhận Audit Log.',
        });
        await Promise.all([
          loadSessionDetail(selectedSessionId),
          loadSessionsAndQueue(),
          loadAgentWorkload(),
          loadAnalytics(),
        ]);
        return true;
      }

      notify({
        kind: 'error',
        title: 'LỖI GẮN CỜ LẠM DỤNG',
        message: res.error?.message || 'Không thể gắn cờ phiên này.',
      });
      return false;
    },
    [
      selectedSessionId,
      permissions.canModerate,
      notify,
      loadSessionDetail,
      loadSessionsAndQueue,
      loadAgentWorkload,
      loadAnalytics,
    ],
  );

  const handleUnmaskPii = useCallback(
    async (reason: string): Promise<boolean> => {
      if (!selectedSessionId || !permissions.canUnmaskPiiNow) return false;
      setBusyAction('unmask');
      const res = await adminFetch<Record<string, unknown>>(
        `/api/v1/admin/chatbot/sessions/${encodeURIComponent(selectedSessionId)}/unmask-pii`,
        {
          method: 'POST',
          body: JSON.stringify({ reason }),
        },
      );
      setBusyAction(null);

      if (res.ok && res.data) {
        const rawData = res.data;
        const auditLogId = String(
          rawData.auditLogId ?? rawData.audit_log_id ?? 'AUDIT_LOGGED',
        );
        const byMessageId: Record<string, string> = {};
        const rawMsgs = Array.isArray(rawData.messages)
          ? rawData.messages
          : Array.isArray(rawData.unmaskedMessages)
            ? rawData.unmaskedMessages
            : [];
        for (const item of rawMsgs) {
          if (item && typeof item === 'object') {
            const r = item as Record<string, unknown>;
            const id = String(r.id ?? r.messageId ?? '');
            const text = String(
              r.contentUnmasked ?? r.content_unmasked ?? r.unmaskedContent ?? '',
            );
            if (id && text) {
              byMessageId[id] = text;
            }
          }
        }
        const nowMs = Date.now();
        setUnmaskState({
          auditLogId,
          unmaskedAt: new Date(nowMs).toISOString(),
          expiresAt: new Date(nowMs + ADMIN_PII_UNMASK_TTL_MS).toISOString(),
          reason,
          byMessageId,
        });
        notify({
          kind: 'info',
          title: 'GIẢI CHE PII TẠM THỜI (2FA)',
          message: `Đã ghi nhận CHATBOT_PII_UNMASKED (${auditLogId}) vào auth_db.audit_logs.`,
        });
        return true;
      }

      notify({
        kind: 'error',
        title: 'TỪ CHỐI GIẢI CHE PII',
        message:
          res.error?.message ||
          'Yêu cầu quyền Quản trị cao nhất kèm xác thực 2FA hợp lệ.',
      });
      return false;
    },
    [selectedSessionId, permissions.canUnmaskPiiNow, notify],
  );

  const handleCryptoShredSession = useCallback(
    async (
      sessionId: string,
      payload: { reason: string; purgeReceiptImages: boolean },
    ): Promise<boolean> => {
      if (!sessionId || !permissions.canUnmaskPiiNow) return false;
      setBusyAction('crypto-shred');
      const res = await adminFetch<Record<string, unknown>>(
        `/api/v1/admin/chatbot/sessions/${encodeURIComponent(sessionId)}/crypto-shred`,
        {
          method: 'POST',
          body: JSON.stringify({
            reason: payload.reason,
            purgeReceiptImages: payload.purgeReceiptImages,
          }),
        },
      );
      setBusyAction(null);

      if (res.ok && res.data) {
        const auditLogId = String(
          res.data.auditLogId ?? res.data.audit_log_id ?? 'AUDIT_LOGGED',
        );
        const purgedCount = Number(
          res.data.purgedAttachmentCount ??
            res.data.purged_attachment_count ??
            0,
        );
        setUnmaskState(null);
        notify({
          kind: 'success',
          title: 'ĐÃ HỦY KHÓA PII (CRYPTO-SHRED)',
          message:
            purgedCount > 0
              ? `Đã hủy vĩnh viễn DEK PII (Audit: ${auditLogId}) và xóa ${purgedCount} ảnh biên lai trên MinIO private.`
              : `Đã hủy vĩnh viễn DEK PII (Audit: ${auditLogId}). Dữ liệu mã hóa không thể giải mã lại.`,
        });
        await Promise.all([
          loadSessionDetail(sessionId),
          loadSessionIntegrityAudit(sessionId),
          loadSessionsAndQueue(),
          loadAnalytics(),
        ]);
        onRefreshOverview?.();
        return true;
      }

      notify({
        kind: 'error',
        title: 'KHÔNG THỂ HỦY KHÓA PII',
        message:
          res.error?.message ||
          'Yêu cầu quyền Quản trị cao nhất kèm xác thực 2FA hợp lệ để thực hiện Crypto-Shred.',
      });
      return false;
    },
    [
      permissions.canUnmaskPiiNow,
      notify,
      loadSessionDetail,
      loadSessionIntegrityAudit,
      loadSessionsAndQueue,
      loadAnalytics,
      onRefreshOverview,
    ],
  );

  const handleFetchPolicySuggestions = useCallback(
    async (sessionId: string, silent = false): Promise<void> => {
      if (!sessionId || !permissions.canRead) return;
      setPolicySuggestionsLoading(true);
      const res = await adminFetch<unknown>(
        `/api/v1/admin/chatbot/sessions/${encodeURIComponent(sessionId)}/policy-suggestions`,
      );
      if (selectedSessionIdRef.current === sessionId) {
        if (res.ok && res.data) {
          setPolicySuggestions(normalizePolicySuggestionsResponse(res.data));
        } else if (!silent) {
          notify({
            kind: 'error',
            title: 'Không tải được gợi ý quy chế',
            message:
              res.error?.message ||
              'Không thể truy vấn gợi ý quy chế tư vấn cho phiên hiện tại.',
          });
        }
        setPolicySuggestionsLoading(false);
      }
    },
    [permissions.canRead, notify],
  );

  const handleAnnotateMessage = useCallback(
    async (
      messageId: string,
      payload: {
        qualityLabel: ChatQualityLabel;
        note?: string;
        suggestedAnswer?: string;
      },
    ): Promise<boolean> => {
      if (!permissions.canAnnotate) return false;
      setBusyAction('annotate');
      const res = await adminFetch<unknown>(
        `/api/v1/admin/chatbot/messages/${encodeURIComponent(messageId)}/annotate`,
        {
          method: 'POST',
          body: JSON.stringify(payload),
        },
      );
      setBusyAction(null);

      if (res.ok) {
        notify({
          kind: 'success',
          title: 'LƯU ĐÁNH GIÁ QA',
          message: 'Đã lưu nhãn chất lượng QA vào sổ cái đánh giá AI.',
        });
        if (selectedSessionId) {
          await loadSessionDetail(selectedSessionId, true);
        }
        return true;
      }

      notify({
        kind: 'error',
        title: 'LỖI GÁN NHÃN QA',
        message: res.error?.message || 'Không thể lưu đánh giá QA.',
      });
      return false;
    },
    [permissions.canAnnotate, notify, selectedSessionId, loadSessionDetail],
  );

  const handlePromoteToRag = useCallback(
    async (
      messageId: string,
      payload: {
        title: string;
        category: string;
        content: string;
        tags: string[];
        qualityLabel?: ChatQualityLabel;
        note?: string;
      },
    ): Promise<{ promotedRagDocId: string | null }> => {
      if (!permissions.canAnnotate) return { promotedRagDocId: null };
      setBusyAction('promote');
      const res = await adminFetch<Record<string, unknown>>(
        `/api/v1/admin/chatbot/messages/${encodeURIComponent(messageId)}/promote-to-rag`,
        {
          method: 'POST',
          body: JSON.stringify(payload),
        },
      );
      setBusyAction(null);

      if (res.ok && res.data) {
        const docId = String(
          res.data.promotedRagDocId ??
            res.data.promoted_rag_doc_id ??
            res.data.documentId ??
            res.data.ragDocId ??
            (res.data.document &&
            typeof res.data.document === 'object' &&
            'id' in res.data.document
              ? (res.data.document as Record<string, unknown>).id
              : 'RAG_CREATED'),
        );
        notify({
          kind: 'success',
          title: 'Đã bổ sung vào Câu hỏi thường gặp',
          message: `Đã lưu câu hỏi & quy chế tư vấn (${docId}) và nạp ngay cho Trợ lý AI!`,
        });
        if (selectedSessionId) {
          await loadSessionDetail(selectedSessionId, true);
        }
        void loadAnalytics();
        onRefreshOverview?.();
        return { promotedRagDocId: docId };
      }

      notify({
        kind: 'error',
        title: 'Không thể lưu câu hỏi thường gặp',
        message:
          res.error?.message ||
          'Thao tác bổ sung 1 chạm vào Câu hỏi thường gặp & Dạy AI chưa thành công.',
      });
      return { promotedRagDocId: null };
    },
    [
      permissions.canAnnotate,
      notify,
      selectedSessionId,
      loadSessionDetail,
      loadAnalytics,
      onRefreshOverview,
    ],
  );

  const roleLabelText = useMemo(
    () => roles.map(formatRoleLabelVi).join(', '),
    [roles],
  );
  const roleScopeTitle = permissions.lockedToStorefrontOnly
    ? 'Phạm vi Storefront khách hàng (Tiếp nhận & Trả lời trực tiếp)'
    : permissions.isReadOnly
      ? 'Chế độ Chỉ đọc theo dõi phiên'
      : permissions.isSuperAdmin
        ? 'Toàn quyền đa kênh, Kiểm duyệt & Giải che PII có 2FA'
        : 'Đa kênh, Tiếp nhận, Kiểm định QA & Tạo 1 chạm Tri thức RAG';

  const [channelToolsOpen, setChannelToolsOpen] = useState(false);
  const channelToolsRef = useRef<HTMLDivElement | null>(null);
  const livePendingQueueCount = Math.max(
    tabCounts.needsActionCount,
    escalatedQueue.length,
  );

  useEffect(() => {
    onPendingCountChange?.(livePendingQueueCount);
  }, [livePendingQueueCount, onPendingCountChange]);

  useEffect(() => {
    if (!channelToolsOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (
        channelToolsRef.current &&
        !channelToolsRef.current.contains(event.target as Node)
      ) {
        setChannelToolsOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setChannelToolsOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [channelToolsOpen]);

  const softBtnCls = darkMode
    ? 'border-[#323846] bg-[#13161C] text-[#F9FAFB] hover:bg-[#1A1E26]'
    : 'border-[#D0D5DD] bg-white text-[#111827] hover:bg-[#F5F7FA]';
  const activeBtnCls = darkMode
    ? 'border-white bg-white text-[#111827]'
    : 'border-[#18181B] bg-[#18181B] text-white';

  return (
    <div
      data-testid="chatbot-sessions-tab"
      className="flex flex-col gap-2.5 lg:h-full lg:min-h-0 lg:flex-1 lg:overflow-hidden"
    >
      {/* V2 Single-Row Airy Shift Bar (~46px — Strictly Single Row on lg+, Zero Stacked Box Clutter) */}
      <header
        data-testid="cskh-v2-shift-bar"
        className="flex min-h-[44px] shrink-0 flex-wrap items-center justify-between gap-2 px-0.5 lg:h-[46px] lg:flex-nowrap"
      >
        {/* Left: Friendly Human Title + Compact Tooltipped Sync Dot + Soft Emerald Presence Pill */}
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2.5 lg:flex-nowrap">
          <div className="flex shrink-0 items-center gap-1.5">
            <h2 className="whitespace-nowrap text-[16.5px] font-bold tracking-tight">
              Hộp thư Tin nhắn CSKH
            </h2>
            {realtimeState !== 'connected' ? (
              <span
                data-testid="topbar-realtime-status"
                aria-label={
                  realtimeState === 'connecting' ||
                  realtimeState === 'reconnecting'
                    ? 'Đang kết nối thời gian thực'
                    : 'Đang đồng bộ định kỳ nền'
                }
                title={
                  realtimeState === 'connecting' ||
                  realtimeState === 'reconnecting'
                    ? 'Đang tự động kết nối thời gian thực...'
                    : 'Đang đồng bộ định kỳ nền'
                }
                className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-amber-500/15"
              >
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-500" />
              </span>
            ) : null}
          </div>

          {permissions.canHandover ? (
            <ChatbotAgentWorkloadBar
              mode="presence-only"
              renderRosterPanel={false}
              roster={roster}
              rosterLoading={rosterLoading}
              currentAdminId={currentAdminId}
              myPresenceStatus={myPresenceStatus}
              myWipCap={myWipCap}
              presenceUpdating={presenceUpdating}
              claimingNext={claimingNext}
              wipCapLockedByServer={wipCapLockedByServer}
              rosterOpen={rosterOpen}
              darkMode={darkMode}
              pendingQueueCount={livePendingQueueCount}
              onToggleRoster={() => setRosterOpen((v) => !v)}
              onUpdatePresence={(status, cap) => {
                void handleUpdatePresence(status, cap);
              }}
              onClaimNextPriority={() => {
                void handleClaimNextPriority();
              }}
              onRefreshWorkload={() => {
                void loadAgentWorkload();
              }}
            />
          ) : null}
        </div>

        {/* Right: Claim Next + Team Roster + Shift Performance + Channel Tools */}
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 lg:flex-nowrap">
          {permissions.canHandover ? (
            <ChatbotAgentWorkloadBar
              mode="actions-only"
              renderRosterPanel={false}
              roster={roster}
              rosterLoading={rosterLoading}
              currentAdminId={currentAdminId}
              myPresenceStatus={myPresenceStatus}
              myWipCap={myWipCap}
              presenceUpdating={presenceUpdating}
              claimingNext={claimingNext}
              wipCapLockedByServer={wipCapLockedByServer}
              rosterOpen={rosterOpen}
              darkMode={darkMode}
              pendingQueueCount={livePendingQueueCount}
              onToggleRoster={() => setRosterOpen((v) => !v)}
              onUpdatePresence={(status, cap) => {
                void handleUpdatePresence(status, cap);
              }}
              onClaimNextPriority={() => {
                void handleClaimNextPriority();
              }}
              onRefreshWorkload={() => {
                void loadAgentWorkload();
              }}
            />
          ) : null}

          <button
            type="button"
            data-testid="toggle-kpi-panel-btn"
            aria-expanded={showKpiPanel}
            onClick={() => setShowKpiPanel((v) => !v)}
            className={`inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-[10px] border px-2.5 py-1.5 text-[12px] font-semibold transition-colors ${
              showKpiPanel ? activeBtnCls : softBtnCls
            }`}
          >
            <span>📊 Hiệu suất ca</span>
          </button>

          <div ref={channelToolsRef} className="relative shrink-0">
            <button
              type="button"
              data-testid="cskh-channel-tools-btn"
              aria-expanded={channelToolsOpen}
              aria-haspopup="menu"
              onClick={() => setChannelToolsOpen((v) => !v)}
              className={`inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-[10px] border px-2.5 py-1.5 text-[12px] font-semibold transition-colors ${
                channelToolsOpen ? activeBtnCls : softBtnCls
              }`}
            >
              <span>⋯ Công cụ kênh</span>
            </button>

            {channelToolsOpen ? (
              <div
                role="menu"
                aria-label="Công cụ kênh & Quyền bảo mật CSKH"
                data-testid="cskh-channel-tools-menu"
                className={`absolute right-0 z-40 mt-2 w-72 space-y-1.5 rounded-2xl border p-2.5 shadow-xl ${
                  darkMode
                    ? 'border-[#222631] bg-[#13161C] text-[#F9FAFB]'
                    : 'border-[#EAECF0] bg-white text-[#111827]'
                }`}
              >
                {onNavigateTab && permissions.isSuperAdmin ? (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setChannelToolsOpen(false);
                      onNavigateTab('agency-settings');
                    }}
                    className={`flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-[12.5px] font-medium transition-colors ${
                      darkMode ? 'hover:bg-[#1A1E26]' : 'hover:bg-[#F5F7FA]'
                    }`}
                  >
                    <span>🔌 Kết nối kênh Live (Zalo / Sàn)</span>
                    <span className="text-xs opacity-60">↗</span>
                  </button>
                ) : null}

                {permissions.canNavigateRagKb && onNavigateTab ? (
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="topbar-open-rag-kb-btn"
                    onClick={() => {
                      setChannelToolsOpen(false);
                      onNavigateTab('rag-kb');
                    }}
                    className={`flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-[12.5px] font-medium transition-colors ${
                      darkMode ? 'hover:bg-[#1A1E26]' : 'hover:bg-[#F5F7FA]'
                    }`}
                  >
                    <span>📚 Câu hỏi thường gặp &amp; Dạy AI</span>
                    <span className="text-xs opacity-60">↗</span>
                  </button>
                ) : null}

                <div
                  data-testid="topbar-proof-rbac-mode-badge"
                  title={`${roleLabelText} · ${roleScopeTitle}`}
                  className={`rounded-xl border px-3 py-2 text-[11px] leading-relaxed ${
                    darkMode
                      ? 'border-[#222631] bg-[#1C2029] text-[#D1D5DB]'
                      : 'border-[#EAECF0] bg-[#F8F9FB] text-[#4B5563]'
                  }`}
                >
                  <div className="font-semibold">
                    {permissions.isSuperAdmin
                      ? '👁️ Quyền Quản trị (Hỗ trợ giải che PII 2FA)'
                      : '🔒 Chế độ CSKH (Tự động bảo vệ PII khách)'}
                  </div>
                  <div className="mt-0.5 truncate text-[10.5px] opacity-80">
                    {roleLabelText} ·{' '}
                    {realtimeState === 'connected'
                      ? 'Kết nối trực tiếp'
                      : 'Đồng bộ định kỳ'}
                  </div>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      </header>

      {/* Collapsible Paginated Team Roster & Shift KPIs (Capped height on desktop so 3-column inbox never overflows) */}
      {(permissions.canHandover && rosterOpen) || showKpiPanel ? (
        <div className="adm-sidebar-scroll shrink-0 space-y-2.5 lg:max-h-[26vh] lg:overflow-y-auto lg:overscroll-contain">
          {permissions.canHandover && rosterOpen ? (
            <div
              className={`overflow-hidden rounded-2xl border shadow-2xs ${
                darkMode
                  ? 'border-[#222631] bg-[#13161C] text-[#F9FAFB]'
                  : 'border-[#EAECF0] bg-white text-[#111827]'
              }`}
            >
              <ChatbotAgentRosterPanel
                roster={roster}
                rosterLoading={rosterLoading}
                currentAdminId={currentAdminId}
                darkMode={darkMode}
                onRefreshWorkload={() => {
                  void loadAgentWorkload();
                }}
                className="border-t-0"
              />
            </div>
          ) : null}

          {showKpiPanel ? (
            <ChatbotKpiDashboard
              analytics={analytics}
              roster={roster}
              loading={analyticsLoading}
              darkMode={darkMode}
              permissions={permissions}
              periodDays={periodDays}
              onPeriodDaysChange={setPeriodDays}
              onJumpToSession={(sessionId, messageId) => {
                setSelectedSessionId(sessionId);
                setFocusMessageId(messageId ?? null);
                void triggerMarkSessionRead(sessionId);
              }}
              onQuickFilterRagMiss={() => {
                setFilters((prev) => ({
                  ...prev,
                  inboxTab: 'all',
                  ragStatus: ChatRagStatus.MISS,
                }));
                setSessionPage(1);
              }}
              onQuickFilterWaitingEvidence={() => {
                setFilters((prev) => ({
                  ...prev,
                  ...buildFilterPatchForInboxTab('waiting_evidence'),
                }));
                setSessionPage(1);
              }}
              onQuickFilterAutoResolved={() => {
                setFilters((prev) => ({
                  ...prev,
                  ...buildFilterPatchForInboxTab('completed'),
                  status: ChatSessionStatus.AUTO_RESOLVED,
                }));
                setSessionPage(1);
              }}
              onQuickFilterSlaBreached={() => {
                setFilters((prev) => ({
                  ...prev,
                  inboxTab: 'all',
                  slaBreached: true,
                  sortBy: AdminChatbotSessionsSortBy.PRIORITY_SLA_FIFO,
                }));
                setSessionPage(1);
              }}
              onQuickFilterSlaWarning={() => {
                setFilters((prev) => ({
                  ...prev,
                  ...buildFilterPatchForInboxTab('needs_attention'),
                  sortBy: AdminChatbotSessionsSortBy.PRIORITY_SLA_FIFO,
                }));
                setSessionPage(1);
              }}
              onToggleTeamWorkloadPanel={() => {
                if (permissions.canHandover) {
                  setRosterOpen((v) => !v);
                }
              }}
            />
          ) : null}
        </div>
      ) : null}

      {/* Realtime High-Visibility Non-Blocking SLA Warning Alert Banner */}
      {slaWarningAlerts.length > 0 ? (
        <div
          role="alert"
          data-testid="live-sla-warning-banner"
          className={`shrink-0 space-y-2 rounded-2xl border px-4 py-3 shadow-sm ${
            darkMode
              ? 'border-rose-400/65 bg-amber-950/65 text-amber-100'
              : 'border-rose-500/60 bg-amber-50 text-rose-900'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="inline-block h-2.5 w-2.5 animate-pulse rounded-full bg-rose-600" />
              <span className="font-mono text-[11px] font-bold uppercase tracking-[0.14em]">
                Cảnh báo Realtime SLA Sắp Quá Hạn (&lt; 2 phút) ·{' '}
                {slaWarningAlerts.length} phiên
              </span>
            </div>
            <button
              type="button"
              onClick={() => setSlaWarningAlerts([])}
              className="whitespace-nowrap rounded-full border border-rose-500/40 px-2.5 py-0.5 text-[10.5px] font-semibold transition-colors hover:bg-rose-600 hover:text-white"
            >
              Đóng tất cả
            </button>
          </div>
          <div className="flex flex-wrap gap-2">
            {slaWarningAlerts.map((alert) => (
              <div
                key={alert.sessionId}
                className={`inline-flex items-center gap-2 rounded-xl border px-3 py-1.5 text-xs ${
                  darkMode
                    ? 'border-amber-400/45 bg-black/85 text-[#F4F4F5]'
                    : 'border-rose-400/45 bg-white text-[var(--adm-text)]'
                }`}
              >
                <span className="font-semibold">
                  ⚠ Phiên #{alert.sessionCode} sắp quá hạn SLA
                  {alert.remainingSeconds !== null
                    ? ` (còn ${alert.remainingSeconds}s)`
                    : ' (< 2 phút)'}
                  !
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setSelectedSessionId(alert.sessionId);
                    setFocusMessageId(null);
                    void triggerMarkSessionRead(alert.sessionId);
                  }}
                  className="shrink-0 whitespace-nowrap rounded-full bg-[var(--adm-text)] px-2.5 py-0.5 text-[10px] font-semibold text-[var(--adm-surface)] transition-colors hover:opacity-90"
                >
                  Mở phiên →
                </button>
                <button
                  type="button"
                  aria-label={`Ẩn cảnh báo phiên ${alert.sessionCode}`}
                  onClick={() =>
                    setSlaWarningAlerts((prev) =>
                      prev.filter((a) => a.sessionId !== alert.sessionId),
                    )
                  }
                  className="shrink-0 rounded-full px-1 text-xs opacity-70 hover:opacity-100"
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {/* Subtle Kem Atelier Auto-Assigned Toast Strip when a session is Direct-Pushed to the logged-in agent */}
      {autoAssignedNotice ? (
        <div
          role="status"
          data-testid="session-auto-assigned-toast-banner"
          className={`flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-2xl border px-4 py-2.5 text-xs shadow-sm ${
            darkMode
              ? 'border-white/20 bg-[#202227] text-[#F4F4F5]'
              : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]'
          }`}
        >
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="inline-flex items-center rounded-full border border-[var(--adm-text)] bg-[var(--adm-text)] px-2 py-0.5 font-mono text-[10px] font-semibold whitespace-nowrap text-[var(--adm-surface)]">
              {autoAssignedNotice.dispatchMode === 'SLA_REASSIGNED'
                ? '⚡ Điều chuyển SLA'
                : '⚡ Tự động phân công'}
            </span>
            <span className="truncate font-medium">
              ⚡ Phiên mới được tự động phân công
              {autoAssignedNotice.orderCode ? (
                <>
                  {' '}
                  · Đơn{' '}
                  <strong className="font-mono tabular-nums">
                    #{autoAssignedNotice.orderCode}
                  </strong>
                </>
              ) : null}
              {autoAssignedNotice.rmaCode ? (
                <>
                  {' '}
                  · Phiếu{' '}
                    <strong className="font-mono tabular-nums text-[var(--adm-text-muted)] dark:text-[#F4F4F5]">
                    #{autoAssignedNotice.rmaCode}
                  </strong>
                </>
              ) : null}
              {!autoAssignedNotice.orderCode && !autoAssignedNotice.rmaCode ? (
                <>
                  {' '}
                  · Phiên{' '}
                  <strong className="font-mono tabular-nums">
                    #{autoAssignedNotice.sessionCode}
                  </strong>
                </>
              ) : null}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              data-testid="jump-to-auto-assigned-session-btn"
              onClick={() => {
                setFilters((prev) => ({
                  ...prev,
                  ...buildFilterPatchForInboxTab('mine'),
                }));
                setSessionPage(1);
                setSelectedSessionId(autoAssignedNotice.sessionId);
                setFocusMessageId(null);
                void triggerMarkSessionRead(autoAssignedNotice.sessionId);
                setAutoAssignedNotice(null);
              }}
              className="shrink-0 whitespace-nowrap rounded-full bg-[var(--adm-text)] px-3 py-1 text-[10.5px] font-semibold text-[var(--adm-surface)] transition-colors hover:opacity-90"
            >
              Mở trong Của tôi →
            </button>
            <button
              type="button"
              aria-label="Đóng thông báo tự động phân công"
              onClick={() => setAutoAssignedNotice(null)}
              className="shrink-0 rounded-full px-1.5 text-xs opacity-70 hover:opacity-100"
            >
              ×
            </button>
          </div>
        </div>
      ) : null}

      {/* Quick-Jump Banner after Instant Resolve ("Đã chuyển phiên sang mục Đã hoàn thành") */}
      {cskhCreatedOrderNotice ? (
        <div
          role="status"
          data-testid="cskh-created-order-jump-banner"
          className={`flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-2xl border px-4 py-2.5 text-xs shadow-sm ${
            darkMode
              ? 'border-emerald-400/45 bg-emerald-950/60 text-emerald-100'
              : 'border-emerald-600/35 bg-emerald-50 text-emerald-900'
          }`}
        >
          <div className="flex min-w-0 items-center gap-2">
            <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-emerald-600 text-[10px] font-bold text-white">
              ✓
            </span>
            <span className="truncate font-medium">
              Đã tạo và gắn đơn{' '}
              <strong className="font-mono">
                #{cskhCreatedOrderNotice.orderCode}
              </strong>{' '}
              ({cskhCreatedOrderNotice.channelLabel}) vào hội thoại hiện tại.
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              data-testid="cskh-jump-created-order-btn"
              onClick={() => {
                const targetCode = cskhCreatedOrderNotice.orderCode;
                setCskhCreatedOrderNotice(null);
                handleJumpToCreatedOrderFromChat(targetCode);
              }}
              className={`whitespace-nowrap rounded-full px-3 py-1 text-[11px] font-semibold transition-colors ${
                darkMode
                  ? 'bg-white text-[#111111] hover:bg-zinc-200'
                  : 'bg-[var(--adm-text)] text-[var(--adm-surface)] hover:opacity-90'
              }`}
            >
              Mở đơn trên Quản lý Đơn hàng →
            </button>
            <button
              type="button"
              aria-label="Đóng thông báo lên đơn từ hội thoại"
              onClick={() => setCskhCreatedOrderNotice(null)}
              className="rounded-full px-1.5 py-0.5 text-xs opacity-70 hover:opacity-100"
            >
              ×
            </button>
          </div>
        </div>
      ) : null}

      {resolvedNotice ? (
        <div
          role="status"
          data-testid="session-resolved-toast-banner"
          className={`flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-2xl border px-4 py-2.5 text-xs shadow-sm ${
            darkMode
              ? 'border-emerald-400/45 bg-emerald-950/60 text-emerald-100'
              : 'border-emerald-600/35 bg-emerald-50 text-emerald-900'
          }`}
        >
          <div className="flex min-w-0 items-center gap-2">
            <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-emerald-600 text-[10px] font-bold text-white">
              ✓
            </span>
            <span className="truncate font-medium">
              Đã chuyển phiên{' '}
              <strong className="font-mono">#{resolvedNotice.sessionCode}</strong>{' '}
              sang mục <strong>Đã hoàn thành</strong>.
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              data-testid="jump-to-completed-tab-btn"
              onClick={() => {
                const targetId = resolvedNotice.sessionId;
                setResolvedNotice(null);
                setFilters((prev) => ({
                  ...prev,
                  ...buildFilterPatchForInboxTab('completed'),
                }));
                setSessionPage(1);
                setSelectedSessionId(targetId);
                setFocusMessageId(null);
              }}
              className={`whitespace-nowrap rounded-full px-3 py-1 text-[11px] font-semibold transition-colors ${
                darkMode
                  ? 'bg-white text-[#111111] hover:bg-zinc-200'
                  : 'bg-[var(--adm-text)] text-[var(--adm-surface)] hover:opacity-90'
              }`}
            >
              Xem Đã hoàn thành →
            </button>
            <button
              type="button"
              aria-label="Đóng thông báo hoàn tất phiên"
              onClick={() => setResolvedNotice(null)}
              className="rounded-full px-1.5 py-0.5 text-xs opacity-70 hover:opacity-100"
            >
              ×
            </button>
          </div>
        </div>
      ) : null}

      {/* V2 Unified Floating 3-Column CSKH Card (True Flex Fit, upgraded from fixed lg:h-[calc(100vh-142px)]) */}
      <div
        data-testid="cskh-v2-floating-card"
        className={`flex min-h-[560px] flex-1 flex-col overflow-hidden rounded-[20px] border shadow-[0_8px_30px_rgba(17,24,39,0.04)] lg:h-full lg:min-h-0 lg:flex-row ${
          darkMode
            ? 'border-[#222631] bg-[#13161C]'
            : 'border-[#EAECF0] bg-white'
        }`}
      >
        <div
          className={`flex min-h-0 w-full shrink-0 flex-col border-b lg:h-full lg:w-[304px] lg:border-r lg:border-b-0 xl:w-[316px] ${
            darkMode ? 'border-[#222631]' : 'border-[#EAECF0]'
          }`}
        >
          <ChatbotSessionListPanel
            sessions={sessions}
            escalatedQueue={escalatedQueue}
            tabCounts={tabCounts}
            selectedSessionId={selectedSessionId}
            currentAdminId={currentAdminId}
            loading={listLoading}
            totalCount={totalSessionsCount}
            page={sessionPage}
            pageSize={sessionPageSize}
            onPageChange={setSessionPage}
            onPageSizeChange={(nextSize) => {
              setSessionPageSize(nextSize);
              setSessionPage(1);
            }}
            filters={filters}
            realtimeState={realtimeState}
            permissions={permissions}
            darkMode={darkMode}
            takingOverSessionId={takingOverSessionId}
            liveSlaWarningSessionIds={liveSlaWarningSessionIds}
            onFiltersChange={(patch) => {
              setFilters((prev) => {
                const { nextFilters } = applySessionFilterPatchWithPageReset(
                  prev,
                  patch,
                  {
                    lockedToStorefrontOnly: permissions.lockedToStorefrontOnly,
                  },
                );
                return nextFilters;
              });
              setSessionPage(1);
            }}
            onResetFilters={() => {
              setFilters(
                makeDefaultFilters(permissions.lockedToStorefrontOnly),
              );
              setSessionPage(1);
            }}
            onSelectSession={(id) => {
              setSelectedSessionId(id);
              setFocusMessageId(null);
              void triggerMarkSessionRead(id);
            }}
            onQuickTakeover={(id) => void handleTakeoverById(id)}
            onRefresh={() => {
              void loadSessionsAndQueue();
              void loadAgentWorkload();
              void loadAnalytics();
              if (selectedSessionId) {
                void loadSessionDetail(selectedSessionId);
                if (permissions.isSuperAdmin) {
                  void loadSessionIntegrityAudit(selectedSessionId);
                }
              }
            }}
          />
        </div>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col lg:h-full">
          <ChatbotTranscriptInspector
          detail={detail}
          loading={detailLoading}
          darkMode={darkMode}
          permissions={permissions}
          mfaVerified={mfaVerified}
          focusMessageId={focusMessageId}
          typingIndicator={typingIndicator}
          unmaskState={unmaskState}
          policySuggestions={policySuggestions}
          policySuggestionsLoading={policySuggestionsLoading}
          integrityAudit={integrityAudit}
          integrityAuditLoading={integrityAuditLoading}
          integrityAuditError={integrityAuditError}
          onCheckIntegrityAudit={
            permissions.isSuperAdmin
              ? async (manual = false) => {
                  if (selectedSessionId) {
                    await loadSessionIntegrityAudit(selectedSessionId, {
                      notifyOnResult: manual,
                    });
                  }
                }
              : undefined
          }
          liveSlaWarningSessionIds={liveSlaWarningSessionIds}
          busyAction={busyAction}
          onTakeover={async () => {
            if (selectedSessionId) {
              await handleTakeoverById(selectedSessionId);
            }
          }}
          onReleaseToAi={handleReleaseToAi}
          onCloseSession={handleCloseSession}
          onSendAgentReply={handleSendAgentReply}
          onSendWhisperAi={handleSendWhisperAi}
          mentionableOrders={mentionableOrdersData?.orders ?? []}
          mentionableOrdersActiveCode={
            mentionableOrdersData?.activeOrderCode ?? null
          }
          mentionableQuickPrompts={mentionableOrdersData?.quickPrompts}
          mentionableOrdersLoading={mentionableOrdersLoading}
          onSearchMentionableOrders={handleSearchMentionableOrders}
          onAgentTyping={handleAgentTyping}
          onFlagAbuse={handleFlagAbuse}
          onUnmaskPii={handleUnmaskPii}
          onClearUnmaskPii={() => setUnmaskState(null)}
          onCryptoShredSession={async (payload) => {
            if (!selectedSessionId) return false;
            return handleCryptoShredSession(selectedSessionId, payload);
          }}
          onExecuteCompensation={handleExecuteCompensation}
          onRefreshPolicySuggestions={async () => {
            if (selectedSessionId) {
              await handleFetchPolicySuggestions(selectedSessionId);
            }
          }}
          onAnnotateMessage={handleAnnotateMessage}
          onPromoteToRag={handlePromoteToRag}
          onNavigateRagKb={
            onNavigateTab ? () => onNavigateTab('rag-kb') : undefined
          }
          onNavigateOrderRma={onNavigateOrderRma}
          onOrderBound={async () => {
            if (selectedSessionId) {
              await loadSessionDetail(selectedSessionId);
              void loadSessionsAndQueue();
            }
          }}
          onClaimNextPriority={
            permissions.canHandover
              ? () => {
                  void handleClaimNextPriority();
                }
              : undefined
          }
          claimingNext={claimingNext}
        />
        </div>
      </div>

      <PosOrderCreateModal
        open={Boolean(cskhOrderCreateDraft)}
        warehouses={cskhWarehouses}
        stockLevels={cskhStockLevels}
        skuLookupMap={cskhSkuLookupMap}
        initialChannel={cskhOrderCreateDraft?.initialChannel}
        initialCustomerName={cskhOrderCreateDraft?.initialCustomerName}
        initialCustomerPhone={cskhOrderCreateDraft?.initialCustomerPhone}
        onClose={() => setCskhOrderCreateDraft(null)}
        onCreated={() => {
          onRefreshOverview?.();
        }}
        onOrderCreatedWithCode={(createdCode) => {
          const targetSessionId =
            cskhOrderCreateDraft?.sessionId ?? selectedSessionId;
          const cleanCode = createdCode.replace(/^#+/, '').trim();
          const channelLabel = cskhOrderCreateDraft?.initialChannel
            ? (ORDER_CHANNEL_LABELS[cskhOrderCreateDraft.initialChannel] ??
              'Đa kênh')
            : 'Đa kênh';
          if (cleanCode) {
            setCskhCreatedOrderNotice({
              orderCode: cleanCode,
              channelLabel,
            });
          }
          if (!targetSessionId || !cleanCode) return;
          void (async () => {
            const bindRes = await adminFetch<unknown>(
              `/api/v1/admin/chatbot/sessions/${encodeURIComponent(targetSessionId)}/bind-order`,
              {
                method: 'POST',
                body: JSON.stringify({ orderCode: cleanCode }),
              },
            );
            if (bindRes.ok) {
              notify({
                kind: 'success',
                title: 'ĐÃ GẮN ĐƠN VÀO HỘI THOẠI',
                message: `Đã tự động liên kết đơn #${cleanCode} (${channelLabel}) vào hồ sơ hội thoại.`,
              });
            }
            await loadSessionDetail(targetSessionId);
            void loadSessionsAndQueue();
            void loadMentionableOrders(targetSessionId);
          })();
        }}
        onJumpToOrder={handleJumpToCreatedOrderFromChat}
      />
    </div>
  );
}
