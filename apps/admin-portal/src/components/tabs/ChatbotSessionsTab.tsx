'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CHAT_ADMIN_QUEUE_ROOM,
  CHAT_SOCKET_EVENTS,
  ChatChannel,
  ChatQualityLabel,
  ChatRagStatus,
  ChatSenderType,
  ChatSessionStatus,
  Role,
  formatRoleLabelVi,
  type ChatSessionDetailDto,
  type ChatSessionDto,
  type ChatbotAnalyticsSummaryDto,
} from '@atelier/contracts';
import type { AdminTabKey } from '@/lib/admin-navigation';
import {
  adminFetch,
  buildQueryString,
  extractList,
  type AdminStoredSession,
} from '@/lib/api-client';
import {
  AdminChatRealtimeClient,
  type ChatRealtimeConnectionState,
} from '@/lib/chat-realtime-client';
import { emitPortalToast } from '../PortalToastBanner';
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
  computeChatbotPermissions,
  normalizeAnalyticsSummary,
  normalizeChatMessage,
  normalizeChatSession,
  normalizeSessionDetail,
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
  onNotify?: (payload: ChatbotSessionsTabNotifyPayload) => void;
  onRefreshOverview?: () => void;
}

function makeDefaultFilters(lockedStorefront: boolean): ChatbotSessionFilters {
  return {
    channel: lockedStorefront ? ChatChannel.STOREFRONT : 'ALL',
    status: 'ALL',
    ragStatus: 'ALL',
    csat: 'ALL',
    intent: '',
    model: '',
    minLatencyMs: '',
    hasSecurityFlags: false,
    search: '',
  };
}

export function ChatbotSessionsTab({
  roles,
  session: adminSession,
  mfaVerified = false,
  darkMode = false,
  onNavigateTab,
  onNotify,
  onRefreshOverview,
}: ChatbotSessionsTabProps) {
  const notify = onNotify ?? emitPortalToast;
  const permissions = useMemo(
    () => computeChatbotPermissions(roles, mfaVerified),
    [roles, mfaVerified],
  );

  const [showKpiPanel, setShowKpiPanel] = useState(true);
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
  const [realtimeState, setRealtimeState] =
    useState<ChatRealtimeConnectionState>('disconnected');
  const [typingIndicator, setTypingIndicator] = useState<{
    senderName: string;
    isTyping: boolean;
  } | null>(null);

  const socketRef = useRef<AdminChatRealtimeClient | null>(null);
  const selectedSessionIdRef = useRef<string | null>(null);
  const typingClearTimerRef = useRef<number | null>(null);

  useEffect(() => {
    selectedSessionIdRef.current = selectedSessionId;
  }, [selectedSessionId]);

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

  // Load Session List + Pinned Escalation Queue (Module 1)
  const loadSessionsAndQueue = useCallback(async () => {
    setListLoading(true);
    const effectiveChannel = permissions.lockedToStorefrontOnly
      ? ChatChannel.STOREFRONT
      : filters.channel !== 'ALL'
        ? filters.channel
        : undefined;

    const listQs = buildQueryString({
      channel: effectiveChannel,
      status: filters.status !== 'ALL' ? filters.status : undefined,
      ragStatus: filters.ragStatus !== 'ALL' ? filters.ragStatus : undefined,
      csat: filters.csat !== 'ALL' ? filters.csat : undefined,
      intent: filters.intent.trim() || undefined,
      model: filters.model.trim() || undefined,
      minLatencyMs: filters.minLatencyMs.trim() || undefined,
      hasSecurityFlags: filters.hasSecurityFlags ? 'true' : undefined,
      search: filters.search.trim() || undefined,
      limit: sessionPageSize,
      offset: (sessionPage - 1) * sessionPageSize,
    });

    const queueQs = buildQueryString({
      channel: effectiveChannel,
      status: ChatSessionStatus.ESCALATED_TO_HUMAN,
      limit: 50,
      offset: 0,
    });

    const [listRes, queueRes] = await Promise.all([
      adminFetch<unknown>(`/api/v1/admin/chatbot/sessions${listQs}`),
      adminFetch<unknown>(`/api/v1/admin/chatbot/sessions${queueQs}`),
    ]);

    if (listRes.ok && listRes.data) {
      const rawItems = extractList<unknown>(listRes.data, [
        'sessions',
        'items',
        'data',
      ]);
      const normalized = rawItems
        .map(normalizeChatSession)
        .filter((x): x is ChatSessionDto => Boolean(x))
        .filter((s) => permissions.allowedChannels.includes(s.channel));

      setSessions(normalized);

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
        .filter((s) => permissions.allowedChannels.includes(s.channel));
      setEscalatedQueue(normalizedQueue);
    }

    setListLoading(false);
  }, [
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
        const parsed = normalizeSessionDetail(res.data);
        if (parsed) {
          setDetail(parsed);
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
    const timer = window.setTimeout(() => {
      void loadSessionsAndQueue();
    }, 180);
    return () => window.clearTimeout(timer);
  }, [loadSessionsAndQueue]);

  // Reload detail & reset unmask banner whenever active session changes
  useEffect(() => {
    setUnmaskState(null);
    setTypingIndicator(null);
    if (!selectedSessionId) {
      setDetail(null);
      return;
    }
    void loadSessionDetail(selectedSessionId);
  }, [selectedSessionId, loadSessionDetail]);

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

    const offHandoverReq = client.on(
      CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED,
      (raw) => {
        const inner =
          raw.payload && typeof raw.payload === 'object'
            ? (raw.payload as Record<string, unknown>)
            : raw;
        const code = String(inner.sessionCode ?? raw.sessionId ?? '').slice(
          0,
          18,
        );
        notify({
          kind: 'info',
          title: 'YÊU CẦU BÀN GIAO NHÂN VIÊN',
          message: `Phiên ${code} vừa yêu cầu gặp nhân viên tư vấn trực tiếp.`,
        });
        void loadSessionsAndQueue();
        void loadAnalytics();
        if (
          typeof raw.sessionId === 'string' &&
          raw.sessionId === selectedSessionIdRef.current
        ) {
          void loadSessionDetail(raw.sessionId, true);
        }
      },
    );

    const offMessage = client.on(CHAT_SOCKET_EVENTS.MESSAGE, (raw) => {
      const eventSessionId = String(raw.sessionId ?? '');
      const inner =
        raw.payload && typeof raw.payload === 'object'
          ? (raw.payload as Record<string, unknown>)
          : raw;
      const incomingMsg = normalizeChatMessage(inner.message ?? inner);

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
        } else {
          void loadSessionDetail(eventSessionId, true);
        }
      }
      void loadSessionsAndQueue();
    });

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
      void loadSessionsAndQueue();
      void loadAnalytics();
      if (eventSessionId && eventSessionId === selectedSessionIdRef.current) {
        void loadSessionDetail(eventSessionId, true);
      }
    };

    const offTaken = client.on(
      CHAT_SOCKET_EVENTS.HANDOVER_TAKEN,
      handleLifecycleEvent,
    );
    const offReleased = client.on(
      CHAT_SOCKET_EVENTS.HANDOVER_RELEASED,
      handleLifecycleEvent,
    );
    const offClosed = client.on(
      CHAT_SOCKET_EVENTS.SESSION_CLOSED,
      handleLifecycleEvent,
    );

    client.connect();

    return () => {
      offHandoverReq();
      offMessage();
      offTyping();
      offTaken();
      offReleased();
      offClosed();
      if (typingClearTimerRef.current !== null) {
        window.clearTimeout(typingClearTimerRef.current);
      }
      client.disconnect();
      socketRef.current = null;
    };
  }, [
    permissions.canRead,
    notify,
    loadSessionsAndQueue,
    loadSessionDetail,
    loadAnalytics,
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
      if (typeof document !== 'undefined' && document.hidden) return;
      void loadSessionsAndQueue();
      if (selectedSessionIdRef.current) {
        void loadSessionDetail(selectedSessionIdRef.current, true);
      }
    }, 12_000);
    return () => window.clearInterval(timer);
  }, [realtimeState, loadSessionsAndQueue, loadSessionDetail]);

  // --- Governance Actions ---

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
            'Đã khóa tự động AI (ai_muted = true). Bạn có thể trao đổi trực tiếp với khách hàng.',
        });
        setSelectedSessionId(sessionId);
        await Promise.all([
          loadSessionDetail(sessionId),
          loadSessionsAndQueue(),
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
      loadSessionDetail,
      loadSessionsAndQueue,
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
        message: 'Đã mở khóa AI (ai_muted = false). AI Stylist sẽ tiếp tục hỗ trợ.',
      });
      await Promise.all([
        loadSessionDetail(selectedSessionId),
        loadSessionsAndQueue(),
        loadAnalytics(),
      ]);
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
    loadAnalytics,
  ]);

  const handleCloseSession = useCallback(async () => {
    if (!selectedSessionId || !permissions.canHandover) return;
    setBusyAction('close');
    const res = await adminFetch<unknown>(
      `/api/v1/admin/chatbot/sessions/${encodeURIComponent(selectedSessionId)}/close`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    setBusyAction(null);

    if (res.ok) {
      notify({
        kind: 'success',
        title: 'ĐÓNG PHIÊN HỘI THOẠI',
        message: 'Phiên chat đã chuyển sang trạng thái RESOLVED.',
      });
      await Promise.all([
        loadSessionDetail(selectedSessionId),
        loadSessionsAndQueue(),
        loadAnalytics(),
      ]);
    } else {
      notify({
        kind: 'error',
        title: 'KHÔNG THỂ ĐÓNG PHIÊN',
        message: res.error?.message || 'Lỗi khi đóng phiên hội thoại.',
      });
    }
  }, [
    selectedSessionId,
    permissions.canHandover,
    notify,
    loadSessionDetail,
    loadSessionsAndQueue,
    loadAnalytics,
  ]);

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

  const handleAgentTyping = useCallback(
    (isTyping: boolean) => {
      if (!selectedSessionId || !permissions.canHandover) return;
      socketRef.current?.emit(CHAT_SOCKET_EVENTS.TYPING, {
        sessionId: selectedSessionId,
        isTyping,
        senderType: ChatSenderType.HUMAN_AGENT,
        senderName: adminSession?.user.email?.split('@')[0] || 'Chuyên viên Atelier',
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
        setUnmaskState({
          auditLogId,
          unmaskedAt: new Date().toISOString(),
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
          title: 'ĐẨY 1 CHẠM LÊN KHO TRI THỨC RAG',
          message: `Đã tạo tài liệu RAG (${docId}) & cập nhật chỉ mục HNSW 768d tức thì!`,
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
        title: 'KHÔNG THỂ TẠO TÀI LIỆU RAG',
        message:
          res.error?.message ||
          'Thao tác tạo 1 chạm tài liệu bổ sung vào Kho Tri thức RAG thất bại.',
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

  const surfaceHeader = darkMode
    ? 'border-[#B08A4A]/22 bg-[#1A130E] text-[#FBF7EF]'
    : 'border-[#B08A4A]/25 bg-[#FFFDF9] text-[#1C1410]';
  const mutedText = darkMode ? 'text-[#C2B3A3]' : 'text-[#7A6A5B]';

  return (
    <div data-testid="chatbot-sessions-tab" className="space-y-5">
      {/* Luxury Atelier Module Banner */}
      <header
        className={`flex flex-wrap items-center justify-between gap-4 rounded-2xl border px-5 py-4 shadow-sm ${surfaceHeader}`}
      >
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="ledger-eyebrow text-[#B08A4A]">
              AI HUB · QUẢN TRỊ PHIÊN CHATBOT ĐA KÊNH &amp; BÀN GIAO LIVE
            </span>
            <span className="rounded-full border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold text-emerald-600">
              STAGE 9A · LIVE SOCKET.IO
            </span>
          </div>
          <h1 className="font-editorial mt-1 text-3xl font-light tracking-wide">
            Phiên Chatbot AI · Bàn giao Nhân viên &amp; Vòng lặp RAG
          </h1>
          <p className={`mt-1 text-xs ${mutedText}`}>
            Vai trò hiện tại:{' '}
            <strong className="text-[#B08A4A]">
              {roles.map(formatRoleLabelVi).join(', ')}
            </strong>{' '}
            ·{' '}
            {permissions.lockedToStorefrontOnly
              ? 'Phạm vi Storefront khách hàng (Tiếp quản & Trả lời trực tiếp)'
              : permissions.isReadOnly
                ? 'Chế độ Chỉ đọc theo dõi phiên'
                : permissions.isSuperAdmin
                  ? 'Toàn quyền đa kênh, Kiểm duyệt & Giải che PII có 2FA'
                  : 'Đa kênh, Tiếp quản, Kiểm định QA & Tạo 1 chạm Tri thức RAG'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setShowKpiPanel((v) => !v)}
            className="rounded-full border border-[#B08A4A]/40 px-3.5 py-1.5 text-[11px] font-medium text-[#B08A4A] transition-colors hover:bg-[#1C1410] hover:text-[#EBCF8F]"
          >
            {showKpiPanel ? 'Ẩn Bảng KPI' : 'Hiện Bảng KPI'}
          </button>

          {permissions.canNavigateRagKb && onNavigateTab ? (
            <button
              type="button"
              onClick={() => onNavigateTab('rag-kb')}
              className="rounded-full bg-[#1C1410] px-4 py-1.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-[#EBCF8F] transition-colors hover:bg-[#B08A4A] hover:text-[#16100C]"
            >
              Mở Kho Tri thức RAG →
            </button>
          ) : null}
        </div>
      </header>

      {/* Module 6: Animated Chatbot KPIs & Conversion Dashboard */}
      {showKpiPanel ? (
        <ChatbotKpiDashboard
          analytics={analytics}
          loading={analyticsLoading}
          darkMode={darkMode}
          permissions={permissions}
          periodDays={periodDays}
          onPeriodDaysChange={setPeriodDays}
          onJumpToSession={(sessionId, messageId) => {
            setSelectedSessionId(sessionId);
            setFocusMessageId(messageId ?? null);
          }}
          onQuickFilterRagMiss={() => {
            setFilters((prev) => ({
              ...prev,
              ragStatus: ChatRagStatus.MISS,
            }));
            setSessionPage(1);
          }}
        />
      ) : null}

      {/* Main Split Operational Grid: Left = Session List + Escalation Queue | Right = 2-Col Transcript & Inspector */}
      <div className="grid items-start gap-4 lg:grid-cols-[340px_minmax(0,1fr)] xl:grid-cols-[370px_minmax(0,1fr)]">
        <ChatbotSessionListPanel
          sessions={sessions}
          escalatedQueue={escalatedQueue}
          selectedSessionId={selectedSessionId}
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
          onFiltersChange={(patch) => {
            setFilters((prev) => ({
              ...prev,
              ...patch,
              channel: permissions.lockedToStorefrontOnly
                ? ChatChannel.STOREFRONT
                : (patch.channel ?? prev.channel),
            }));
            setSessionPage(1);
          }}
          onResetFilters={() => {
            setFilters(makeDefaultFilters(permissions.lockedToStorefrontOnly));
            setSessionPage(1);
          }}
          onSelectSession={(id) => {
            setSelectedSessionId(id);
            setFocusMessageId(null);
          }}
          onQuickTakeover={(id) => void handleTakeoverById(id)}
          onRefresh={() => {
            void loadSessionsAndQueue();
            void loadAnalytics();
            if (selectedSessionId) {
              void loadSessionDetail(selectedSessionId);
            }
          }}
        />

        <ChatbotTranscriptInspector
          detail={detail}
          loading={detailLoading}
          darkMode={darkMode}
          permissions={permissions}
          mfaVerified={mfaVerified}
          focusMessageId={focusMessageId}
          typingIndicator={typingIndicator}
          unmaskState={unmaskState}
          busyAction={busyAction}
          onTakeover={async () => {
            if (selectedSessionId) {
              await handleTakeoverById(selectedSessionId);
            }
          }}
          onReleaseToAi={handleReleaseToAi}
          onCloseSession={handleCloseSession}
          onSendAgentReply={handleSendAgentReply}
          onAgentTyping={handleAgentTyping}
          onFlagAbuse={handleFlagAbuse}
          onUnmaskPii={handleUnmaskPii}
          onClearUnmaskPii={() => setUnmaskState(null)}
          onAnnotateMessage={handleAnnotateMessage}
          onPromoteToRag={handlePromoteToRag}
          onNavigateRagKb={
            onNavigateTab ? () => onNavigateTab('rag-kb') : undefined
          }
        />
      </div>
    </div>
  );
}
