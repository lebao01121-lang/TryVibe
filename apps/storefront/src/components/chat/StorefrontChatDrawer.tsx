'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { io, type Socket } from 'socket.io-client';
import {
  ChatFeedbackRating,
  ChatSenderType,
  ChatSessionStatus,
  StockStatusSummary,
  type ChatSessionDto,
  type ProductSpuDto,
} from '@atelier/contracts';
import { useScrollLock } from '@atelier/motion-kit';
import {
  BODY_PROFILE_UPDATED_EVENT,
  loadSharedBodyProfile,
  type BodyProfileFitPreference,
  type SharedBodyProfileV1,
} from '@/components/AnatomicalFitVisualizer';
import { apiFetch, getStoredSession, subscribeSession } from '@/lib/api-client';
import {
  getCurrentReturnPath,
  requireStorefrontAuthForService,
} from '@/lib/auth-gate';
import { FORMAT_VND } from '@/lib/catalog-data';
import { getExistingGuestSessionId } from '@/lib/guest-session';
import {
  openQuickBagDrawer,
  openVirtualTryOnModal,
} from '@/lib/storefront-actions';
import { StorefrontChatMarkdown } from './StorefrontChatMarkdown';
import {
  CHAT_SOCKET_EVENTS,
  NEGATIVE_CSAT_REASONS,
  buildTryOnOptionsForRecommendation,
  claimGuestStorefrontChatSessions,
  createStorefrontChatSession,
  createWelcomeMessage,
  deleteStorefrontChatSession,
  extractSendMessageResult,
  extractSessionDetail,
  extractSessionList,
  extractSingleSession,
  getStorefrontChatSession,
  listStorefrontChatSessions,
  loadActiveChatSessionId,
  normalizeChatMessage,
  requestStorefrontChatHandover,
  resolveStorefrontRealtimeUrl,
  saveActiveChatSessionId,
  sendStorefrontChatMessage,
  submitStorefrontChatFeedback,
  unwrapChatSocketPayload,
  upsertChatMessage,
  type ChatRecommendedProduct,
  type UiChatMessage,
} from './storefront-chat-api';

export interface StorefrontChatDrawerProps {
  open: boolean;
  onOpenChange: (nextOpen: boolean) => void;
  hidden?: boolean;
  hideTrigger?: boolean;
  products?: ProductSpuDto[];
}

const CANONICAL_SIZE_ORDER = ['XS', 'S', 'M', 'L', 'XL', 'XXL'] as const;

function stripInternalRoleSuffix(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/\s*\([^)]*\)\s*$/, '').trim();
  return cleaned.length > 0 ? cleaned : null;
}

function formatFitPreferenceLabel(pref: BodyProfileFitPreference): string {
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

interface ProductStockBadgeInfo {
  state: 'in' | 'low' | 'out';
  label: string;
}

function resolveProductStockInfo(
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
    label: 'Còn hàng tại Atelier',
  };
}

// ============================================================================
// Crisp 1.5px-stroke Quiet Luxury Hairline SVG Icons (Zero OS/Unicode Emojis)
// ============================================================================

function IconSparkle({ className = 'h-3.5 w-3.5' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M12 3l1.9 5.6L19.5 10.5l-5.6 1.9L12 18l-1.9-5.6-5.6-1.9 5.6-1.9L12 3z" />
      <path d="M19 3v3M20.5 4.5h-3" />
    </svg>
  );
}

function IconClose({ className = 'h-3.5 w-3.5' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M18 6L6 18M6 6l12 12" />
    </svg>
  );
}

function IconChevronDown({
  className = 'h-3.5 w-3.5',
}: {
  className?: string;
}) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M6 9l6 6 6-6" />
    </svg>
  );
}

function IconTrash({ className = 'h-3.5 w-3.5' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M3 6h18" />
      <path d="M8 6V4a1 1 0 011-1h6a1 1 0 011 1v2" />
      <path d="M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6" />
      <path d="M10 11v6M14 11v6" />
    </svg>
  );
}

function IconThumbUp({ className = 'h-3.5 w-3.5' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M7 10v11" />
      <path d="M15 5.88L14 10h5.83a2 2 0 011.92 2.56l-2.33 8A2 2 0 0117.5 22H4a2 2 0 01-2-2v-8a2 2 0 012-2h2.76a2 2 0 001.79-1.11L12 2a3.13 3.13 0 013 3.88z" />
    </svg>
  );
}

function IconThumbDown({ className = 'h-3.5 w-3.5' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M17 14V3" />
      <path d="M9 18.12L10 14H4.17a2 2 0 01-1.92-2.56l2.33-8A2 2 0 016.5 2H20a2 2 0 012 2v8a2 2 0 01-2 2h-2.76a2 2 0 00-1.79 1.11L12 22a3.13 3.13 0 01-3-3.88z" />
    </svg>
  );
}

function IconHeadset({ className = 'h-3.5 w-3.5' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M3 14v-2a9 9 0 0118 0v2" />
      <path d="M21 15a2 2 0 01-2 2h-1a2 2 0 01-2-2v-3a2 2 0 012-2h3v5z" />
      <path d="M3 15a2 2 0 002 2h1a2 2 0 002-2v-3a2 2 0 00-2-2H3v5z" />
      <path d="M18 17v1a3 3 0 01-3 3h-2" />
    </svg>
  );
}

function IconBagPlus({ className = 'h-3.5 w-3.5' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M6 8h12l1 12a1 1 0 01-1 1H6a1 1 0 01-1-1L6 8z" />
      <path d="M9 8V6a3 3 0 016 0v2" />
      <path d="M12 12v5M9.5 14.5h5" />
    </svg>
  );
}

function IconRefresh({ className = 'h-3.5 w-3.5' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M21 12a9 9 0 10-2.64 6.36" />
      <path d="M21 3v6h-6" />
    </svg>
  );
}

function IconRuler({ className = 'h-3.5 w-3.5' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M21.3 8.7L15.3 2.7a1 1 0 00-1.4 0L2.7 13.9a1 1 0 000 1.4l6 6a1 1 0 001.4 0l11.2-11.2a1 1 0 000-1.4z" />
      <path d="M14.5 6.5l2 2M11.5 9.5l1.5 1.5M8.5 12.5l2 2M5.5 15.5l1.5 1.5" />
    </svg>
  );
}

function IconSend({ className = 'h-4 w-4' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M22 2L11 13" />
      <path d="M22 2l-7 20-4-9-9-4 20-7z" />
    </svg>
  );
}

function IconPlus({ className = 'h-3.5 w-3.5' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

function IconHistory({ className = 'h-3.5 w-3.5' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M3 12a9 9 0 109-9 9.75 9.75 0 00-6.74 2.74L3 8" />
      <path d="M3 3v5h5" />
      <path d="M12 7v5l3 2" />
    </svg>
  );
}

function IconCheckDouble({ className = 'h-3 w-3' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M18 6L7 17l-5-5" />
      <path d="M22 10l-7.5 7.5L13 16" />
    </svg>
  );
}

function IconLock({ className = 'h-3 w-3' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <rect x="5" y="11" width="14" height="10" rx="2" />
      <path d="M8 11V7a4 4 0 018 0v4" />
    </svg>
  );
}

const QUICK_SUGGESTION_CHIPS = [
  'Tư vấn size theo chiều cao cân nặng',
  'Gợi ý phối đồ đi tiệc còn size M',
  'Chính sách đổi trả 7–14 ngày',
  'Bảo mật ảnh thử đồ 15 phút',
] as const;

interface SessionStatusBadgeMeta {
  label: string;
  badgeClass: string;
}

function getSessionStatusMeta(status: ChatSessionStatus): SessionStatusBadgeMeta {
  switch (status) {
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
    case ChatSessionStatus.RESOLVED:
      return {
        label: 'Đã kết thúc',
        badgeClass: 'border-stone-300 bg-stone-100 text-stone-600',
      };
    case ChatSessionStatus.FLAGGED_ABUSE:
      return {
        label: 'Tạm khóa',
        badgeClass: 'border-[#8B2E2E]/35 bg-[#FFF5F4] text-[#8B2E2E]',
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
        badgeClass: 'border-[#B08A4A]/45 bg-[#F4EBDA] text-[#8A672C]',
      };
  }
}

function isClosedSessionStatus(status: ChatSessionStatus): boolean {
  return (
    status === ChatSessionStatus.RESOLVED ||
    status === ChatSessionStatus.FLAGGED_ABUSE ||
    status === ChatSessionStatus.ARCHIVED
  );
}

function formatMessageTime(iso: string): string {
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

function formatSessionTimestamp(iso: string | null | undefined): string {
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

export function StorefrontChatDrawer({
  open,
  onOpenChange,
  hidden = false,
  hideTrigger = false,
  products = [],
}: StorefrontChatDrawerProps) {
  useScrollLock(open);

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
  const [expandedCitationsMap, setExpandedCitationsMap] = useState<
    Record<string, boolean>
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

  // Customer identity synced via subscribeSession
  const [customerDisplayName, setCustomerDisplayName] = useState<string | null>(
    null,
  );
  const [authKey, setAuthKey] = useState<string>('guest');

  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const socketRef = useRef<Socket | null>(null);
  const openRef = useRef<boolean>(open);
  const activeSessionIdRef = useRef<string | null>(null);
  const assignedAgentNameRef = useRef<string | null>(null);
  const prevAuthTokenRef = useRef<string | null>(null);
  const claimedPairRef = useRef<string | null>(null);
  const agentTypingTimeoutRef = useRef<number | null>(null);
  const lastUserTypingEmitRef = useRef<number>(0);
  const userTypingStopTimerRef = useRef<number | null>(null);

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

  const activeStatus: ChatSessionStatus =
    activeSession?.status ?? ChatSessionStatus.ACTIVE;
  const isHumanHandling =
    activeStatus === ChatSessionStatus.AGENT_HANDLING ||
    activeSession?.aiMuted === true;
  const isEscalated = activeStatus === ChatSessionStatus.ESCALATED_TO_HUMAN;
  const isClosed = isClosedSessionStatus(activeStatus);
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
      return true;
    },
    [updateSessionInList],
  );

  const syncSessionsFromServer = useCallback(
    async (opts?: { preferredSessionId?: string | null; loadDetail?: boolean }) => {
      setLoadingSessions(true);
      const res = await listStorefrontChatSessions();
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
        const existingGuestId = getExistingGuestSessionId();
        const claimKey = `${userId ?? 'user'}:${existingGuestId ?? ''}`;
        if (existingGuestId && claimedPairRef.current !== claimKey) {
          claimedPairRef.current = claimKey;
          void (async () => {
            const claimRes =
              await claimGuestStorefrontChatSessions(existingGuestId);
            if (!claimRes.ok) {
              claimedPairRef.current = null;
              return;
            }
            await syncSessionsFromServer({
              preferredSessionId:
                activeSessionIdRef.current ?? loadActiveChatSessionId(),
              loadDetail: openRef.current,
            });
          })();
        } else if (!hadToken && openRef.current) {
          void syncSessionsFromServer({ loadDetail: true });
        }
      } else if (hadToken) {
        // Customer logged out — clear active session pointer so accounts never cross-leak
        claimedPairRef.current = null;
        setActiveSessionId(null);
        setActiveSession(null);
        setSessions([]);
        setMessages([createWelcomeMessage()]);
        setStatusNotice(null);
        saveActiveChatSessionId(null);
      }
    };

    syncIdentityAndClaim();
    return subscribeSession(syncIdentityAndClaim);
  }, [syncSessionsFromServer]);

  // Load server sessions whenever drawer opens or auth identity changes while open
  useEffect(() => {
    if (!open) return;
    if (!getStoredSession()?.accessToken) {
      onOpenChange(false);
      requireStorefrontAuthForService({
        type: 'OPEN_STYLIST_CHAT',
        returnPath: getCurrentReturnPath(),
        createdAt: Date.now(),
      });
      return;
    }
    void syncSessionsFromServer({ loadDetail: true });
  }, [open, authKey, onOpenChange, syncSessionsFromServer]);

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

  // Scroll to bottom when messages, typing, or drawer open state changes
  useEffect(() => {
    if (!open) return;
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages, open, sending, agentTyping.active]);

  useEffect(() => {
    if (open) {
      const timer = window.setTimeout(() => {
        inputRef.current?.focus();
      }, 120);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [open]);

  // Live Socket.io subscription to `/realtime` room `chat:<sessionId>` (authenticated users only)
  useEffect(() => {
    const session = getStoredSession();
    if (!open || !activeSessionId || !session?.accessToken) {
      setSocketConnected(false);
      setAgentTyping({ active: false, name: null });
      return undefined;
    }

    let cancelled = false;

    const clearTypingTimer = () => {
      if (agentTypingTimeoutRef.current !== null) {
        window.clearTimeout(agentTypingTimeoutRef.current);
        agentTypingTimeoutRef.current = null;
      }
    };

    try {
      const socket = io(resolveStorefrontRealtimeUrl(), {
        path: '/socket.io/',
        transports: ['websocket', 'polling'],
        withCredentials: true,
        auth: {
          token: session.accessToken,
        },
        reconnectionAttempts: 5,
        timeout: 5000,
      });
      socketRef.current = socket;

      const subscribeRoom = () => {
        socket.emit(CHAT_SOCKET_EVENTS.SUBSCRIBE, {
          sessionId: activeSessionId,
        });
      };

      socket.on('connect', () => {
        if (cancelled) return;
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
        const evt = unwrapChatSocketPayload(rawEvent);
        if (evt.sessionId && evt.sessionId !== activeSessionIdRef.current) {
          return;
        }

        if (evt.messageRaw) {
          const normalized = normalizeChatMessage(
            evt.messageRaw,
            catalogBySlugRef.current,
            catalogByIdRef.current,
          );
          if (normalized) {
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
              ...(evt.status ? { status: evt.status } : {}),
              ...(typeof evt.aiMuted === 'boolean'
                ? { aiMuted: evt.aiMuted }
                : {}),
            });
          }
        } else if (evt.status || typeof evt.aiMuted === 'boolean') {
          patchSessionState(activeSessionId, {
            ...(evt.status ? { status: evt.status } : {}),
            ...(typeof evt.aiMuted === 'boolean' ? { aiMuted: evt.aiMuted } : {}),
          });
        }
      });

      socket.on(CHAT_SOCKET_EVENTS.TYPING, (rawEvent: unknown) => {
        if (cancelled) return;
        const evt = unwrapChatSocketPayload(rawEvent);
        if (evt.sessionId && evt.sessionId !== activeSessionIdRef.current) {
          return;
        }
        if (evt.senderType === ChatSenderType.USER) {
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

      socket.on(CHAT_SOCKET_EVENTS.HANDOVER_REQUESTED, (rawEvent: unknown) => {
        if (cancelled) return;
        const evt = unwrapChatSocketPayload(rawEvent);
        if (evt.sessionId && evt.sessionId !== activeSessionIdRef.current) {
          return;
        }
        setStatusNotice(null);
        patchSessionState(activeSessionId, {
          status: ChatSessionStatus.ESCALATED_TO_HUMAN,
          ...(evt.reason ? { escalationReason: evt.reason } : {}),
        });
      });

      socket.on(CHAT_SOCKET_EVENTS.HANDOVER_TAKEN, (rawEvent: unknown) => {
        if (cancelled) return;
        const evt = unwrapChatSocketPayload(rawEvent);
        if (evt.sessionId && evt.sessionId !== activeSessionIdRef.current) {
          return;
        }
        setStatusNotice(null);
        patchSessionState(activeSessionId, {
          status: ChatSessionStatus.AGENT_HANDLING,
          aiMuted: true,
          ...(evt.assignedAgentName
            ? { assignedAgentName: evt.assignedAgentName }
            : {}),
        });
      });

      socket.on(CHAT_SOCKET_EVENTS.HANDOVER_RELEASED, (rawEvent: unknown) => {
        if (cancelled) return;
        const evt = unwrapChatSocketPayload(rawEvent);
        if (evt.sessionId && evt.sessionId !== activeSessionIdRef.current) {
          return;
        }
        clearTypingTimer();
        setAgentTyping({ active: false, name: null });
        patchSessionState(activeSessionId, {
          status: ChatSessionStatus.ACTIVE,
          aiMuted: false,
        });
        setStatusNotice(
          'Chuyên viên đã hoàn tất hỗ trợ trực tiếp — Cố vấn Stylist AI sẵn sàng đồng hành tiếp cùng quý khách.',
        );
      });

      socket.on(CHAT_SOCKET_EVENTS.SESSION_CLOSED, (rawEvent: unknown) => {
        if (cancelled) return;
        const evt = unwrapChatSocketPayload(rawEvent);
        if (evt.sessionId && evt.sessionId !== activeSessionIdRef.current) {
          return;
        }
        clearTypingTimer();
        setAgentTyping({ active: false, name: null });
        patchSessionState(activeSessionId, {
          status: evt.status ?? ChatSessionStatus.RESOLVED,
          aiMuted: true,
        });
      });
    } catch {
      setSocketConnected(false);
    }

    return () => {
      cancelled = true;
      clearTypingTimer();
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
    };
  }, [open, activeSessionId, authKey, patchSessionState]);

  // Lightweight fallback sync if Socket.io is offline during human handover
  useEffect(() => {
    if (
      !open ||
      !activeSessionId ||
      socketConnected ||
      (!isEscalated && !isHumanHandling)
    ) {
      return undefined;
    }

    const intervalId = window.setInterval(() => {
      void loadSessionDetail(activeSessionId, { silent: true });
    }, 4500);

    return () => {
      window.clearInterval(intervalId);
    };
  }, [
    open,
    activeSessionId,
    socketConnected,
    isEscalated,
    isHumanHandling,
    loadSessionDetail,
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
    }

    // Fallback: clear pointer so next message creates a fresh server session
    setActiveSession(null);
    setActiveSessionId(null);
    saveActiveChatSessionId(null);
    setMessages([createWelcomeMessage()]);
    setInputValue('');
    setSessionsPanelOpen(false);
  }, [creatingSession, updateSessionInList]);

  const handleSelectSession = useCallback(
    async (sessionId: string) => {
      setSessionsPanelOpen(false);
      setStatusNotice(null);
      setExpandedDislikeMsgId(null);
      setSuggestionsExpanded(false);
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
    async (titleHint?: string): Promise<string | null> => {
      if (activeSessionIdRef.current) {
        return activeSessionIdRef.current;
      }
      const createRes = await createStorefrontChatSession(
        titleHint ? { title: titleHint.slice(0, 80) } : undefined,
      );
      if (!createRes.ok || !createRes.data) {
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
    [updateSessionInList],
  );

  const handleSendMessage = useCallback(
    async (rawText: string) => {
      const trimmed = rawText.trim();
      if (!getStoredSession()?.accessToken) {
        onOpenChange(false);
        requireStorefrontAuthForService({
          type: 'OPEN_STYLIST_CHAT',
          ...(trimmed ? { initialPrompt: trimmed } : {}),
          returnPath: getCurrentReturnPath(),
          createdAt: Date.now(),
        });
        return;
      }
      if (!trimmed || sending || isClosed) return;

      if (userTypingStopTimerRef.current !== null) {
        window.clearTimeout(userTypingStopTimerRef.current);
        userTypingStopTimerRef.current = null;
      }
      emitCustomerTyping(false);

      const optimisticUserMsg: UiChatMessage = {
        id: `optimistic-usr-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        senderType: ChatSenderType.USER,
        content: trimmed,
        createdAt: new Date().toISOString(),
        isOptimistic: true,
      };

      setMessages((prev) => [...prev, optimisticUserMsg]);
      setInputValue('');
      setSuggestionsExpanded(false);
      setSending(true);
      setStatusNotice(null);

      const targetSessionId = await ensureServerSessionId(trimmed);
      if (!targetSessionId) {
        const errId = `err-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        setFailedPromptsByMsgId((prev) => ({ ...prev, [errId]: trimmed }));
        setMessages((prev) => [
          ...prev,
          {
            id: errId,
            senderType: ChatSenderType.AI_ASSISTANT,
            content:
              'Không thể khởi tạo phiên trò chuyện mới với máy chủ Atelier. Quý khách vui lòng thử lại sau giây lát.',
            createdAt: new Date().toISOString(),
            isError: true,
          },
        ]);
        setSending(false);
        return;
      }

      const currentProfile = loadSharedBodyProfile();
      setBodyProfile(currentProfile);
      const res = await sendStorefrontChatMessage(targetSessionId, {
        message: trimmed,
        ...(currentProfile
          ? {
              bodyProfile: {
                heightCm: currentProfile.heightCm,
                weightKg: currentProfile.weightKg,
                fitPreference: currentProfile.fitPreference,
                ...(currentProfile.bustCm ? { bustCm: currentProfile.bustCm } : {}),
                ...(currentProfile.waistCm ? { waistCm: currentProfile.waistCm } : {}),
                ...(currentProfile.hipCm ? { hipCm: currentProfile.hipCm } : {}),
              },
            }
          : {}),
      });

      if (res.ok && res.data) {
        const parsed = extractSendMessageResult(
          res.data,
          catalogBySlugRef.current,
          catalogByIdRef.current,
        );

        if (parsed.session) {
          setActiveSession(parsed.session);
          updateSessionInList(parsed.session);
        } else {
          patchSessionState(targetSessionId, {
            lastMessageAt: new Date().toISOString(),
            lastMessagePreview: trimmed.slice(0, 120),
            ...(parsed.status ? { status: parsed.status } : {}),
            ...(parsed.aiMuted ? { aiMuted: true } : {}),
          });
        }

        if (parsed.userMessage) {
          setMessages((prev) => upsertChatMessage(prev, parsed.userMessage!));
        }

        if (parsed.assistantMessage) {
          setMessages((prev) =>
            upsertChatMessage(prev, parsed.assistantMessage!),
          );
        }

        if (parsed.autoEscalated) {
          patchSessionState(targetSessionId, {
            status: ChatSessionStatus.ESCALATED_TO_HUMAN,
          });
        }
      } else {
        const fallbackError =
          res.status === 429
            ? 'Quý khách đang gửi tin nhắn khá nhanh. Vui lòng chờ vài giây rồi thử lại để cố vấn phục vụ chu đáo nhất.'
            : res.error?.message ||
              'Cố vấn Stylist đang tạm đồng bộ dữ liệu kho và chính sách. Quý khách vui lòng thử lại sau giây lát.';

        const errId = `err-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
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
      emitCustomerTyping,
      ensureServerSessionId,
      isClosed,
      onOpenChange,
      patchSessionState,
      sending,
      updateSessionInList,
    ],
  );

  const handleRequestHandover = useCallback(async () => {
    if (requestingHandover || isEscalated || isHumanHandling || isClosed) return;
    setRequestingHandover(true);
    setStatusNotice(null);

    const targetSessionId = await ensureServerSessionId(
      'Yêu cầu gặp nhân viên tư vấn',
    );
    if (!targetSessionId) {
      setRequestingHandover(false);
      setStatusNotice(
        'Không thể kết nối máy chủ để chuyển tiếp chuyên viên. Quý khách vui lòng thử lại.',
      );
      return;
    }

    const res = await requestStorefrontChatHandover(targetSessionId);
    setRequestingHandover(false);

    if (res.ok) {
      const updated = res.data ? extractSingleSession(res.data) : null;
      if (updated) {
        setActiveSession(updated);
        updateSessionInList(updated);
      } else {
        patchSessionState(targetSessionId, {
          status: ChatSessionStatus.ESCALATED_TO_HUMAN,
        });
      }
      setMessages((prev) =>
        upsertChatMessage(prev, {
          id: `sys-handover-${targetSessionId}-${Date.now()}`,
          senderType: ChatSenderType.SYSTEM,
          content:
            'Đã gửi yêu cầu kết nối chuyên viên tư vấn TryVibe Atelier. Chuyên viên sẽ tiếp nhận ngay trong giây lát.',
          createdAt: new Date().toISOString(),
        }),
      );
    } else {
      setStatusNotice(
        res.error?.message ||
          'Chưa thể gửi yêu cầu gặp nhân viên tư vấn lúc này. Quý khách vui lòng thử lại.',
      );
    }
  }, [
    ensureServerSessionId,
    isClosed,
    isEscalated,
    isHumanHandling,
    patchSessionState,
    requestingHandover,
    updateSessionInList,
  ]);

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

  if (hidden) {
    return null;
  }

  return (
    <>
      {/* Floating Quiet Luxury Stylist Trigger (bottom-right, hidden on Auth/Checkout/Try-On/Camera) */}
      {!open && !hideTrigger ? (
        <button
          type="button"
          data-testid="storefront-chat-trigger"
          aria-label="Mở Cố vấn Stylist AI TryVibe"
          aria-expanded={open}
          onClick={() => onOpenChange(true)}
          // Below the drawers and modals (z 85 and up), so it never covers their buttons.
          // On small screens it moves above the outfit total bar while that bar is shown.
          className="fixed right-5 bottom-5 z-[80] inline-flex cursor-pointer items-center gap-2.5 rounded-full border border-[#B08A4A]/65 bg-[#1C1410] px-4 py-3 text-xs font-medium tracking-[0.12em] text-[#FBF7EF] shadow-[0_18px_42px_-12px_rgba(28,20,16,0.55)] transition-all duration-300 hover:-translate-y-0.5 hover:border-[#EBCF8F] hover:shadow-[0_22px_50px_-12px_rgba(176,138,74,0.48)] active:scale-[0.98] sm:right-6 sm:bottom-6 max-lg:[body:has([data-testid=studio-mobile-summary-bar]:not([hidden]))_&]:bottom-20"
        >
          <span
            aria-hidden="true"
            className="flex h-7 w-7 items-center justify-center rounded-full border border-[#EBCF8F]/60 bg-[#2B2019] text-[#EBCF8F]"
          >
            <IconSparkle className="h-3.5 w-3.5" />
          </span>
          <span className="flex flex-col items-start leading-tight">
            <span className="text-[10px] tracking-[0.18em] uppercase text-[#EBCF8F]">
              Stylist AI
            </span>
            <span className="text-[12px] font-medium tracking-normal text-[#FBF7EF]">
              Tư vấn Atelier
            </span>
          </span>
        </button>
      ) : null}

      {/* Floating Messenger-Style Luxury Conversation Window */}
      {open ? (
        <div className="pointer-events-none fixed inset-0 z-[1050] flex items-end justify-end sm:p-5">
          {/* Light Ambient Backdrop (click outside to dismiss) */}
          <div
            aria-hidden="true"
            onClick={() => onOpenChange(false)}
            className="sf-chat-backdrop-in pointer-events-auto fixed inset-0 bg-[#140E0A]/22 backdrop-blur-[1.5px]"
          />

          {/* Floating Rounded Messenger Conversation Window */}
          <aside
            role="dialog"
            aria-modal="true"
            aria-label="Cố vấn Thời trang AI TryVibe Atelier"
            data-testid="storefront-chat-drawer"
            data-lenis-prevent=""
            className="sf-chat-drawer-in pointer-events-auto relative z-10 flex h-[100dvh] w-full flex-col overflow-hidden bg-[#F7F3EC] text-[#1F1713] shadow-[0_28px_80px_-14px_rgba(20,14,10,0.44),0_0_0_1px_rgba(198,164,99,0.28)] sm:h-[min(680px,calc(100dvh-40px))] sm:max-w-[408px] sm:rounded-[28px]"
          >
            {/* Compact Messenger Contact Header */}
            <header className="flex shrink-0 items-center justify-between gap-2.5 bg-[#1C1410] px-4 py-3 text-[#FBF7EF]">
              <div className="flex min-w-0 items-center gap-3">
                {/* Circular Stylist Avatar + Live Presence Dot */}
                <div className="relative shrink-0">
                  <div
                    className={`flex h-10 w-10 items-center justify-center rounded-full ring-1 ${
                      isHumanHandling
                        ? 'bg-[#165B43] text-emerald-100 ring-emerald-300/60'
                        : 'bg-gradient-to-br from-[#36271E] to-[#17100D] text-[#EBCF8F] ring-[#EBCF8F]/55'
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
                    className={`absolute right-0 bottom-0 h-2.5 w-2.5 rounded-full ring-2 ring-[#1C1410] ${
                      isEscalated
                        ? 'animate-pulse bg-amber-400'
                        : isClosed
                          ? 'bg-stone-400'
                          : 'bg-emerald-400'
                    }`}
                  />
                </div>

                {/* Contact Name & Live Status */}
                <div className="min-w-0">
                  <h2 className="truncate text-[14.5px] font-semibold tracking-tight text-[#FBF7EF]">
                    {isHumanHandling
                      ? cleanAssignedAgentName || 'Chuyên viên TryVibe'
                      : 'TryVibe Stylist'}
                  </h2>
                  <p
                    data-testid="storefront-chat-greeting"
                    className="truncate text-[11px] text-[#EBD9B4]/80"
                  >
                    {isHumanHandling
                      ? socketConnected
                        ? 'Đang trò chuyện trực tiếp'
                        : 'Đang đồng bộ trực tiếp...'
                      : isEscalated
                        ? 'Đang kết nối chuyên viên...'
                        : customerDisplayName
                          ? `Đang hoạt động · Xin chào, ${customerDisplayName}`
                          : 'Đang hoạt động · Phản hồi tức thì'}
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
                      ? 'bg-[#EBCF8F] text-[#1C1410]'
                      : 'bg-[#2B2019] text-[#EBD9B4] hover:bg-[#3A2B21] hover:text-[#FBF7EF]'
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
                  className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-[#2B2019] text-[#EBD9B4] transition-colors hover:bg-[#3A2B21] hover:text-[#FBF7EF] disabled:opacity-45"
                >
                  <IconPlus className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  data-testid="storefront-chat-close"
                  aria-label="Đóng cửa sổ tư vấn"
                  title="Đóng"
                  onClick={() => onOpenChange(false)}
                  className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-[#2B2019] text-[#FBF7EF] transition-colors hover:bg-[#EBCF8F] hover:text-[#1C1410]"
                >
                  <IconClose className="h-3.5 w-3.5" />
                </button>
              </div>
            </header>

            {/* Collapsible Multi-Session Inbox Panel */}
            {sessionsPanelOpen ? (
              <section
                aria-label="Lịch sử phiên trò chuyện"
                data-testid="storefront-chat-sessions-panel"
                data-lenis-prevent=""
                className="sf-chat-panel-reveal shrink-0 border-b border-[#E5D8C3] bg-[#F3ECE0] px-3.5 py-3 shadow-inner"
              >
                <div className="mb-2 flex items-center justify-between gap-2">
                  <p className="text-[11px] font-semibold text-[#5C4B41]">
                    Hội thoại gần đây
                  </p>
                  <button
                    type="button"
                    data-testid="storefront-chat-new-session"
                    disabled={creatingSession}
                    onClick={() => void handleCreateNewSession()}
                    className="cursor-pointer rounded-full bg-[#1C1410] px-2.5 py-1 text-[10.5px] font-medium text-[#EBCF8F] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {creatingSession ? 'Đang tạo...' : '+ Tin nhắn mới'}
                  </button>
                </div>

                {loadingSessions ? (
                  <div className="space-y-1.5 py-1">
                    <div className="sf-chat-shimmer h-10 rounded-2xl border border-[#E6DAC6]" />
                    <div className="sf-chat-shimmer h-10 rounded-2xl border border-[#E6DAC6]" />
                  </div>
                ) : sessions.length === 0 ? (
                  <p className="rounded-2xl border border-dashed border-[#D8C5A3] bg-white/75 px-3 py-2.5 text-center text-[11px] text-[#7A6A5B]">
                    Chưa có cuộc trò chuyện nào được lưu.
                  </p>
                ) : (
                  <ul className="sf-chat-scroll max-h-52 space-y-1.5 overflow-y-auto pr-1">
                    {sessions.map((item) => {
                      const isActive = item.id === activeSessionId;
                      const isConfirmingDelete =
                        confirmDeleteSessionId === item.id;
                      const badge = getSessionStatusMeta(item.status);
                      return (
                        <li
                          key={item.id}
                          data-testid="storefront-chat-session-item"
                          className={`group flex items-center gap-2 rounded-2xl border px-3 py-2 transition-colors ${
                            isActive
                              ? 'border-[#1C1410]/80 bg-white shadow-xs'
                              : 'border-transparent bg-white/70 hover:border-[#D8C5A3] hover:bg-white'
                          }`}
                        >
                          <button
                            type="button"
                            onClick={() => void handleSelectSession(item.id)}
                            className="min-w-0 flex-1 cursor-pointer text-left"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <p className="truncate text-[12px] font-medium text-[#1C1410]">
                                {item.title ||
                                  item.lastMessagePreview ||
                                  'Cuộc trò chuyện mới'}
                              </p>
                              <span className="shrink-0 font-mono text-[9.5px] text-[#8E795B]">
                                {formatSessionTimestamp(
                                  item.lastMessageAt ??
                                    item.updatedAt ??
                                    item.createdAt,
                                )}
                              </span>
                            </div>
                            <div className="mt-1 flex items-center gap-1.5">
                              <span
                                className={`inline-flex items-center rounded-full border px-1.5 py-0.5 text-[9px] font-medium ${badge.badgeClass}`}
                              >
                                {badge.label}
                              </span>
                            </div>
                          </button>

                          {isConfirmingDelete ? (
                            <div className="flex shrink-0 items-center gap-1">
                              <button
                                type="button"
                                data-testid="storefront-chat-session-delete-confirm"
                                disabled={deletingSessionId === item.id}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleDeleteSession(item.id);
                                }}
                                className="cursor-pointer rounded-full bg-[#8B2E2E] px-2.5 py-1 text-[10px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-45"
                              >
                                {deletingSessionId === item.id
                                  ? '...'
                                  : 'Xóa'}
                              </button>
                              <button
                                type="button"
                                data-testid="storefront-chat-session-delete-cancel"
                                disabled={deletingSessionId === item.id}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setConfirmDeleteSessionId(null);
                                }}
                                className="cursor-pointer rounded-full border border-[#D8C5A3] bg-[#FBF7EF] px-2 py-1 text-[10px] font-medium text-[#5C4B41] hover:border-[#1C1410]"
                              >
                                Hủy
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              data-testid="storefront-chat-session-delete"
                              aria-label="Xóa phiên trò chuyện"
                              title="Xóa cuộc trò chuyện"
                              disabled={deletingSessionId === item.id}
                              onClick={(e) => {
                                e.stopPropagation();
                                setConfirmDeleteSessionId(item.id);
                              }}
                              className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-[#8E795B] transition-colors hover:bg-[#FFF5F4] hover:text-[#8B2E2E] disabled:opacity-40"
                            >
                              <IconTrash className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            ) : null}

            {/* Live Human Handover & Session Lifecycle Status Pill Bar */}
            {isEscalated ? (
              <div
                data-testid="storefront-chat-status-banner"
                role="status"
                className="flex shrink-0 items-center gap-2 border-b border-amber-300/60 bg-amber-50/95 px-3.5 py-2 text-[11.5px] text-amber-900"
              >
                <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-amber-500" />
                <p className="truncate font-medium">
                  Đang kết nối chuyên viên tư vấn... Bạn có thể nhắn thêm bên dưới.
                </p>
              </div>
            ) : isHumanHandling ? (
              <div
                data-testid="storefront-chat-status-banner"
                role="status"
                className="flex shrink-0 items-center justify-between gap-2 border-b border-emerald-300/60 bg-emerald-50/95 px-3.5 py-2 text-[11.5px] text-emerald-900"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-600" />
                  <p className="truncate font-medium">
                    Chuyên viên đang hỗ trợ trực tiếp
                    {cleanAssignedAgentName ? ` · ${cleanAssignedAgentName}` : ''}
                  </p>
                </div>
                <span className="shrink-0 rounded-full bg-emerald-600/12 px-2 py-0.5 text-[9.5px] font-semibold text-emerald-800">
                  {socketConnected ? 'Trực tiếp' : 'Đồng bộ'}
                </span>
              </div>
            ) : isClosed ? (
              <div
                data-testid="storefront-chat-status-banner"
                role="status"
                className="flex shrink-0 items-center justify-between gap-2 border-b border-[#E5D8C3] bg-[#F3ECE0] px-3.5 py-2 text-[11.5px] text-[#2B2019]"
              >
                <p className="truncate font-medium">
                  {activeStatus === ChatSessionStatus.FLAGGED_ABUSE
                    ? 'Cuộc trò chuyện tạm khóa theo chính sách.'
                    : activeStatus === ChatSessionStatus.ARCHIVED
                      ? 'Cuộc trò chuyện đã được lưu trữ.'
                      : 'Cuộc trò chuyện này đã kết thúc.'}
                </p>
                <button
                  type="button"
                  disabled={creatingSession}
                  onClick={() => void handleCreateNewSession()}
                  className="shrink-0 cursor-pointer rounded-full bg-[#1C1410] px-2.5 py-1 text-[10px] font-medium text-[#EBCF8F]"
                >
                  + Tin mới
                </button>
              </div>
            ) : statusNotice ? (
              <div
                role="status"
                className="flex shrink-0 items-center justify-between gap-2 border-b border-[#E5D8C3] bg-[#F3ECE0] px-3.5 py-1.5 text-[11px] text-[#5C4B41]"
              >
                <span className="truncate">{statusNotice}</span>
                <button
                  type="button"
                  aria-label="Đóng thông báo"
                  onClick={() => setStatusNotice(null)}
                  className="flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-[#8A672C] hover:bg-[#E6DAC6]/70"
                >
                  <IconClose className="h-3 w-3" />
                </button>
              </div>
            ) : null}

            {/* Messenger Conversation Thread */}
            <div
              data-lenis-prevent=""
              className="sf-chat-scroll flex min-h-0 flex-1 flex-col overflow-y-auto px-3.5 pt-4 pb-3"
            >
              {/* Centered Contact Intro (Messenger/Instagram DM Style when fresh) */}
              {!hasUserMessages && !loadingDetail ? (
                <div className="mb-4 flex flex-col items-center pt-1 text-center">
                  <div className="flex h-12 w-12 items-center justify-center rounded-full bg-gradient-to-br from-[#35261D] to-[#17100D] text-[#EBCF8F] shadow-[0_8px_22px_-8px_rgba(28,20,16,0.55)] ring-2 ring-[#EBCF8F]/45">
                    <IconSparkle className="h-5 w-5" />
                  </div>
                  <p className="mt-2 text-[14px] font-semibold text-[#1C1410]">
                    TryVibe Stylist Atelier
                  </p>
                  <p className="mt-0.5 text-[11.5px] text-[#7A6A5B]">
                    Tư vấn số đo, phối đồ còn hàng &amp; đổi size 7–14 ngày
                  </p>

                  {/* Compact Body Profile Context Pill */}
                  <div className="mt-2.5">
                    {bodyProfile ? (
                      <div
                        data-testid="storefront-chat-body-profile-pill"
                        className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-[#DFCEB2] bg-white px-3 py-1 text-[11px] text-[#4E3E33] shadow-2xs"
                      >
                        <IconRuler className="h-3 w-3 shrink-0 text-[#9B773A]" />
                        <span className="truncate">
                          <strong className="font-semibold text-[#1C1410]">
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
                        disabled={sending}
                        onClick={() =>
                          void handleSendMessage(
                            'Tư vấn size theo chiều cao cân nặng',
                          )
                        }
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[#DFCEB2] bg-white px-3 py-1 text-[11px] font-medium text-[#7A5D30] transition-colors hover:border-[#B88B4A] hover:text-[#1C1410] disabled:opacity-50"
                      >
                        <IconRuler className="h-3 w-3 shrink-0 text-[#9B773A]" />
                        <span>Tư vấn theo số đo của bạn</span>
                      </button>
                    )}
                  </div>
                </div>
              ) : null}

              {/* Centered Date Divider Pill */}
              {!loadingDetail ? (
                <div className="mb-3 flex justify-center">
                  <span className="rounded-full bg-[#ECE3D5]/80 px-2.5 py-0.5 text-[10px] font-medium text-[#7A6A5B]">
                    Hôm nay
                  </span>
                </div>
              ) : null}

              {loadingDetail ? (
                <div
                  role="status"
                  aria-live="polite"
                  className="space-y-3 py-2"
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
              <div className="space-y-2.5">
                {messages.map((msg, idx) => {
                  if (msg.senderType === ChatSenderType.SYSTEM) {
                    return (
                      <div key={msg.id} className="my-2 flex justify-center">
                        <div className="max-w-[88%] rounded-full bg-[#EDE4D6] px-3 py-1 text-center text-[10.5px] text-[#6B5436]">
                          {msg.content}
                        </div>
                      </div>
                    );
                  }

                  const isUser = msg.senderType === ChatSenderType.USER;
                  const isHumanAgent =
                    msg.senderType === ChatSenderType.HUMAN_AGENT;
                  const isAiAssistant =
                    msg.senderType === ChatSenderType.AI_ASSISTANT;
                  const prevMsg = idx > 0 ? messages[idx - 1] : null;
                  const nextMsg =
                    idx < messages.length - 1 ? messages[idx + 1] : null;
                  const isFirstInGroup =
                    !prevMsg || prevMsg.senderType !== msg.senderType;
                  const isLastInGroup =
                    !nextMsg || nextMsg.senderType !== msg.senderType;

                  const cleanSenderName = stripInternalRoleSuffix(
                    msg.senderName,
                  );
                  const showCsatControls =
                    isAiAssistant &&
                    !msg.isWelcome &&
                    !msg.isError &&
                    Boolean(activeSessionId);
                  const citationsOpen = Boolean(expandedCitationsMap[msg.id]);
                  const hasProducts =
                    !isUser &&
                    Boolean(msg.recommendedProducts) &&
                    (msg.recommendedProducts?.length ?? 0) > 0;
                  const hasCitations =
                    !isUser &&
                    Boolean(msg.citations) &&
                    (msg.citations?.length ?? 0) > 0;

                  if (isUser) {
                    const isLatestUser = msg.id === lastUserMsgId;
                    return (
                      <div
                        key={msg.id}
                        className="sf-chat-msg-in flex flex-col items-end"
                      >
                        <div
                          className={`max-w-[78%] bg-gradient-to-br from-[#2B1F19] to-[#16100D] px-3.5 py-2.5 text-[13.5px] leading-[1.5] text-[#FBF7EF] shadow-[0_2px_8px_-2px_rgba(28,20,16,0.28)] ${
                            isFirstInGroup && isLastInGroup
                              ? 'rounded-[20px] rounded-br-[5px]'
                              : isFirstInGroup
                                ? 'rounded-[20px] rounded-br-[6px]'
                                : isLastInGroup
                                  ? 'rounded-[20px] rounded-tr-[6px] rounded-br-[5px]'
                                  : 'rounded-[20px] rounded-r-[6px]'
                          }`}
                        >
                          <p className="whitespace-pre-line">{msg.content}</p>
                        </div>

                        {isLastInGroup && msg.createdAt ? (
                          <div className="mt-1 flex items-center gap-1 pr-1 text-[10px] text-[#8E795B]">
                            <span>{formatMessageTime(msg.createdAt)}</span>
                            {isLatestUser ? (
                              <>
                                <span>·</span>
                                <IconCheckDouble className="h-3 w-3 text-[#9B773A]" />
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
                            <span className="font-medium text-emerald-800">
                              {cleanSenderName
                                ? `Chuyên viên ${cleanSenderName}`
                                : 'Chuyên viên TryVibe'}
                            </span>
                          ) : null}
                          {msg.blockedInjection ? (
                            <span className="rounded-full bg-[#EFE5D4] px-2 py-0.5 text-[9.5px] font-medium text-[#7A5D30]">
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
                                ? 'bg-[#165B43] text-emerald-100'
                                : 'bg-[#1C1410] text-[#EBCF8F]'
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
                          className={`min-w-0 max-w-[82%] px-3.5 py-2.5 text-[13.5px] leading-[1.52] shadow-[0_1px_2px_rgba(28,20,16,0.06)] ${
                            isFirstInGroup && isLastInGroup
                              ? 'rounded-[20px] rounded-bl-[5px]'
                              : isFirstInGroup
                                ? 'rounded-[20px] rounded-bl-[6px]'
                                : isLastInGroup
                                  ? 'rounded-[20px] rounded-tl-[6px] rounded-bl-[5px]'
                                  : 'rounded-[20px] rounded-l-[6px]'
                          } ${
                            isHumanAgent
                              ? 'bg-[#EEF8F3] text-[#143326] ring-1 ring-emerald-700/20'
                              : msg.isError
                                ? 'bg-[#FFF5F4] text-[#8B2E2E] ring-1 ring-[#8B2E2E]/25'
                                : 'bg-white text-[#1F1713] ring-1 ring-[#EAE0CF]/90'
                          }`}
                        >
                          <StorefrontChatMarkdown
                            content={msg.content}
                            tone={
                              msg.isError
                                ? 'error'
                                : isHumanAgent
                                  ? 'human'
                                  : 'assistant'
                            }
                          />

                          {/* 1-Click Retry Button on Error Bubble */}
                          {msg.isError ? (
                            <div className="mt-2 flex items-center pt-1.5 border-t border-[#8B2E2E]/12">
                              <button
                                type="button"
                                data-testid="storefront-chat-retry-btn"
                                disabled={sending}
                                onClick={() => handleRetryFailedMessage(msg.id)}
                                className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-[#8B2E2E] px-3 py-1 text-[11px] font-medium text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                              >
                                <IconRefresh className="h-3 w-3" />
                                <span>Thử lại</span>
                              </button>
                            </div>
                          ) : null}

                          {/* Compact Collapsible RAG Policy Sources Pill */}
                          {hasCitations ? (
                            <div
                              data-testid="storefront-chat-citations"
                              className="mt-2 border-t border-[#EFE7D8] pt-1.5"
                            >
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedCitationsMap((prev) => ({
                                    ...prev,
                                    [msg.id]: !prev[msg.id],
                                  }))
                                }
                                className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium text-[#8A672C] hover:text-[#1C1410]"
                              >
                                <span>
                                  Nguồn tham khảo ({msg.citations!.length})
                                </span>
                                <IconChevronDown
                                  className={`h-3 w-3 transition-transform duration-200 ${
                                    citationsOpen ? 'rotate-180' : ''
                                  }`}
                                />
                              </button>
                              {citationsOpen ? (
                                <ul className="sf-chat-panel-reveal mt-1.5 space-y-1.5">
                                  {msg.citations!.map((cit) => (
                                    <li
                                      key={cit.id}
                                      className="rounded-xl bg-[#F9F5EE] px-2.5 py-1.5 text-[11px] text-[#2B2019]"
                                    >
                                      <p className="font-medium text-[#1C1410]">
                                        {cit.title}
                                      </p>
                                      {cit.excerpt ? (
                                        <p className="mt-0.5 text-[10.5px] leading-snug text-[#5C4B41]">
                                          {cit.excerpt}
                                        </p>
                                      ) : null}
                                    </li>
                                  ))}
                                </ul>
                              ) : null}
                            </div>
                          ) : null}
                        </div>
                      </div>

                      {/* Horizontal Messenger Product Carousel (outside bubble for airy conversational flow) */}
                      {hasProducts ? (
                        <div className="mt-2 w-full pl-9">
                          <div className="sf-chat-scroll flex snap-x gap-2.5 overflow-x-auto pb-1.5 pr-1">
                            {msg.recommendedProducts!.map((item) => {
                              const matched =
                                catalogBySlug.get(item.slug) ??
                                catalogById.get(item.productId);
                              const stockInfo = resolveProductStockInfo(
                                item,
                                matched,
                              );
                              const isOutOfStock = stockInfo.state === 'out';
                              const isAddingThis =
                                addingQuickBagSlug === item.slug;

                              return (
                                <div
                                  key={`${msg.id}-${item.slug}-${item.productId}`}
                                  data-testid="storefront-chat-product-card"
                                  className="flex w-[224px] shrink-0 snap-start flex-col overflow-hidden rounded-[18px] border border-[#E5D8C3] bg-white shadow-[0_4px_14px_-8px_rgba(28,20,16,0.18)] transition-colors hover:border-[#B88B4A]"
                                >
                                  <div className="flex gap-2.5 p-2.5 pb-2">
                                    <div className="h-[74px] w-[58px] shrink-0 overflow-hidden rounded-xl bg-[#F4EBDA]">
                                      {item.thumbnailUrl ? (
                                        <img
                                          src={item.thumbnailUrl}
                                          alt={item.name}
                                          loading="lazy"
                                          className="h-full w-full object-cover"
                                        />
                                      ) : (
                                        <div className="flex h-full w-full items-center justify-center font-editorial text-xs tracking-wider text-[#8A672C]">
                                          T&amp;V
                                        </div>
                                      )}
                                    </div>
                                    <div className="flex min-w-0 flex-1 flex-col justify-between">
                                      <p className="line-clamp-2 text-[12px] font-semibold leading-snug text-[#1C1410]">
                                        {item.name}
                                      </p>
                                      <div className="mt-1 flex flex-wrap items-center gap-1">
                                        {typeof item.priceVnd === 'number' &&
                                        item.priceVnd > 0 ? (
                                          <span className="font-mono text-[11px] font-semibold text-[#8A672C]">
                                            {FORMAT_VND(item.priceVnd)}
                                          </span>
                                        ) : null}
                                        {item.recommendedSize ? (
                                          <span className="rounded-full bg-[#1C1410] px-1.5 py-0.5 font-mono text-[9px] font-medium text-[#EBCF8F]">
                                            Size {item.recommendedSize}
                                          </span>
                                        ) : null}
                                      </div>
                                    </div>
                                  </div>

                                  <div className="px-2.5 pb-2">
                                    <span
                                      data-testid="storefront-chat-product-stock"
                                      className={`inline-flex max-w-full items-center gap-1 truncate rounded-full px-2 py-0.5 text-[10px] font-medium ${
                                        stockInfo.state === 'in'
                                          ? 'bg-[#EDF6F1] text-[#2F5D46]'
                                          : stockInfo.state === 'low'
                                            ? 'bg-[#FDF6EC] text-[#B87424]'
                                            : 'bg-[#FFF5F4] text-[#8B2E2E]'
                                      }`}
                                    >
                                      <span
                                        aria-hidden="true"
                                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                          stockInfo.state === 'in'
                                            ? 'bg-[#2F5D46]'
                                            : stockInfo.state === 'low'
                                              ? 'bg-[#B87424]'
                                              : 'bg-[#8B2E2E]'
                                        }`}
                                      />
                                      <span className="truncate">
                                        {stockInfo.label}
                                      </span>
                                    </span>
                                  </div>

                                  <div className="mt-auto flex items-center gap-1 border-t border-[#F1E8D8] bg-[#FBF8F2] p-2">
                                    <button
                                      type="button"
                                      data-testid="storefront-chat-add-to-bag-btn"
                                      disabled={isOutOfStock || isAddingThis}
                                      onClick={() =>
                                        void handleOpenQuickBag(item)
                                      }
                                      className="inline-flex flex-1 cursor-pointer items-center justify-center gap-1 rounded-full border border-[#C6A463]/65 bg-white px-2 py-1.5 text-[10.5px] font-semibold text-[#1C1410] transition-colors hover:border-[#1C1410] hover:bg-[#1C1410] hover:text-[#EBCF8F] active:scale-[0.98] disabled:cursor-not-allowed disabled:border-[#E2D6C2] disabled:bg-[#EFE7D8] disabled:text-[#8E795B]"
                                    >
                                      <IconBagPlus className="h-3 w-3 shrink-0" />
                                      <span className="truncate">
                                        {isAddingThis ? '...' : '+ Giỏ'}
                                      </span>
                                    </button>
                                    <button
                                      type="button"
                                      data-testid="storefront-chat-tryon-btn"
                                      onClick={() => handleLaunchTryOn(item)}
                                      className="inline-flex flex-1 cursor-pointer items-center justify-center gap-1 rounded-full bg-[#1C1410] px-2 py-1.5 text-[10.5px] font-medium text-[#EBCF8F] transition-colors hover:bg-[#2F221A] active:scale-[0.98]"
                                    >
                                      <IconSparkle className="h-3 w-3 shrink-0" />
                                      <span className="truncate">Thử AI</span>
                                    </button>
                                    <Link
                                      href={`/san-pham/${encodeURIComponent(item.slug)}`}
                                      onClick={() => onOpenChange(false)}
                                      className="rounded-full px-2 py-1.5 text-[10.5px] font-medium text-[#6B5436] transition-colors hover:bg-[#EFE7D8] hover:text-[#1C1410]"
                                    >
                                      Xem
                                    </Link>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      ) : null}

                      {/* Timestamp + Subtle Inline Messenger Reactions (CSAT) */}
                      {isLastInGroup || showCsatControls ? (
                        <div className="mt-1 flex flex-wrap items-center gap-2 pl-9">
                          {msg.createdAt ? (
                            <span className="text-[10px] text-[#8E795B]">
                              {formatMessageTime(msg.createdAt)}
                            </span>
                          ) : null}

                          {showCsatControls ? (
                            <div className="flex items-center gap-1">
                              <button
                                type="button"
                                data-testid="storefront-chat-csat-up"
                                aria-label="Đánh giá hài lòng"
                                title="Hữu ích"
                                disabled={submittingFeedbackMsgId === msg.id}
                                onClick={() =>
                                  void handleSubmitFeedback(
                                    msg,
                                    ChatFeedbackRating.UP,
                                  )
                                }
                                className={`inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-full transition-colors disabled:opacity-50 ${
                                  msg.feedbackRating === ChatFeedbackRating.UP
                                    ? 'bg-[#EDF6F1] text-[#2F5D46]'
                                    : 'text-[#9A8568] hover:bg-[#EFE7D8] hover:text-[#1C1410]'
                                }`}
                              >
                                <IconThumbUp className="h-3 w-3" />
                              </button>
                              <button
                                type="button"
                                data-testid="storefront-chat-csat-down"
                                aria-label="Đánh giá chưa hài lòng"
                                title="Chưa hữu ích"
                                disabled={submittingFeedbackMsgId === msg.id}
                                onClick={() =>
                                  setExpandedDislikeMsgId((curr) =>
                                    curr === msg.id ? null : msg.id,
                                  )
                                }
                                className={`inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-full transition-colors disabled:opacity-50 ${
                                  msg.feedbackRating ===
                                    ChatFeedbackRating.DOWN ||
                                  expandedDislikeMsgId === msg.id
                                    ? 'bg-[#FDF6EC] text-[#B87424]'
                                    : 'text-[#9A8568] hover:bg-[#EFE7D8] hover:text-[#1C1410]'
                                }`}
                              >
                                <IconThumbDown className="h-3 w-3" />
                              </button>
                              {msg.feedbackRating === ChatFeedbackRating.UP ? (
                                <span className="text-[10px] text-[#2F5D46]">
                                  Cảm ơn bạn
                                </span>
                              ) : msg.feedbackRating ===
                                ChatFeedbackRating.DOWN ? (
                                <span className="text-[10px] text-[#B87424]">
                                  Đã ghi nhận
                                </span>
                              ) : null}
                            </div>
                          ) : null}
                        </div>
                      ) : null}

                      {showCsatControls && expandedDislikeMsgId === msg.id ? (
                        <div
                          data-testid="storefront-chat-csat-reasons"
                          className="sf-chat-panel-reveal mt-1.5 ml-9 max-w-[82%] rounded-2xl border border-[#E6DAC6] bg-white p-2.5 shadow-2xs"
                        >
                          <p className="mb-1.5 text-[10.5px] font-medium text-[#7A5D30]">
                            Điều gì chưa đúng ý bạn?
                          </p>
                          <div className="flex flex-wrap gap-1.5">
                            {NEGATIVE_CSAT_REASONS.map((reason) => (
                              <button
                                key={reason}
                                type="button"
                                disabled={submittingFeedbackMsgId === msg.id}
                                onClick={() =>
                                  void handleSubmitFeedback(
                                    msg,
                                    ChatFeedbackRating.DOWN,
                                    reason,
                                  )
                                }
                                className="cursor-pointer rounded-full border border-[#DFCEB2] bg-[#FBF7EF] px-2.5 py-1 text-[10.5px] text-[#2B2019] transition-colors hover:border-[#1C1410] hover:bg-[#1C1410] hover:text-[#EBCF8F] disabled:opacity-50"
                              >
                                {reason}
                              </button>
                            ))}
                          </div>
                        </div>
                      ) : null}
                    </div>
                  );
                })}

                {/* Live Human Agent 3-Dot Typing Bubble */}
                {agentTyping.active ? (
                  <div
                    data-testid="storefront-chat-typing-indicator"
                    role="status"
                    aria-live="polite"
                    className="sf-chat-msg-in flex items-end gap-2"
                  >
                    <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#165B43] text-emerald-100">
                      <IconHeadset className="h-3.5 w-3.5" />
                    </div>
                    <div className="inline-flex items-center gap-2 rounded-[20px] rounded-bl-[5px] bg-[#EEF8F3] px-3.5 py-2.5 ring-1 ring-emerald-700/20">
                      <span className="flex items-center gap-1">
                        <span className="sf-chat-typing-dot h-1.5 w-1.5 rounded-full bg-emerald-700" />
                        <span
                          className="sf-chat-typing-dot h-1.5 w-1.5 rounded-full bg-emerald-700"
                          style={{ animationDelay: '160ms' }}
                        />
                        <span
                          className="sf-chat-typing-dot h-1.5 w-1.5 rounded-full bg-emerald-700"
                          style={{ animationDelay: '320ms' }}
                        />
                      </span>
                      <span className="text-[11px] text-emerald-900">
                        {cleanTypingAgentName
                          ? `${cleanTypingAgentName} đang nhập`
                          : 'Đang nhập'}
                      </span>
                    </div>
                  </div>
                ) : null}

                {/* Classic Messenger 3-Dot Typing Wave Bubble (AI Responding) */}
                {sending ? (
                  <div
                    role="status"
                    aria-live="polite"
                    data-testid="storefront-chat-loading-skeleton"
                    className="sf-chat-msg-in flex items-end gap-2"
                  >
                    <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#1C1410] text-[#EBCF8F]">
                      <IconSparkle className="h-3.5 w-3.5" />
                    </div>
                    <div className="inline-flex items-center gap-2.5 rounded-[20px] rounded-bl-[5px] bg-white px-3.5 py-2.5 shadow-[0_1px_2px_rgba(28,20,16,0.06)] ring-1 ring-[#EAE0CF]">
                      <span className="flex items-center gap-1">
                        <span className="sf-chat-typing-dot h-1.5 w-1.5 rounded-full bg-[#8A672C]" />
                        <span
                          className="sf-chat-typing-dot h-1.5 w-1.5 rounded-full bg-[#8A672C]"
                          style={{ animationDelay: '160ms' }}
                        />
                        <span
                          className="sf-chat-typing-dot h-1.5 w-1.5 rounded-full bg-[#8A672C]"
                          style={{ animationDelay: '320ms' }}
                        />
                      </span>
                      <span className="text-[11px] text-[#8E795B]">
                        {isHumanHandling ? 'Đang gửi...' : 'Đang soạn tin...'}
                      </span>
                    </div>
                  </div>
                ) : null}
              </div>

              {/* Bottom-Anchored Messenger Icebreaker Replies (Welcome state only) */}
              {!hasUserMessages &&
              activeStatus === ChatSessionStatus.ACTIVE &&
              !loadingDetail ? (
                <div
                  data-testid="storefront-chat-suggestions"
                  className="sf-chat-panel-reveal mt-auto flex flex-col items-end gap-1.5 pt-5"
                >
                  {QUICK_SUGGESTION_CHIPS.map((chip) => (
                    <button
                      key={chip}
                      type="button"
                      disabled={sending}
                      onClick={() => void handleSendMessage(chip)}
                      className="max-w-[85%] cursor-pointer rounded-full border border-[#D8C5A3] bg-white px-3.5 py-1.5 text-right text-[12px] font-medium text-[#2B2019] shadow-2xs transition-all hover:-translate-y-0.5 hover:border-[#1C1410] hover:bg-[#1C1410] hover:text-[#EBCF8F] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {chip}
                    </button>
                  ))}
                </div>
              ) : null}

              <div ref={messagesEndRef} />
            </div>

            {/* Messenger Bottom Composer Bar */}
            <div className="shrink-0 border-t border-[#EAE0CF] bg-white px-3 pt-2.5 pb-[calc(0.65rem+env(safe-area-inset-bottom))]">
              {isClosed ? (
                <div className="flex flex-col items-center gap-2 py-1 text-center">
                  <p className="text-[11.5px] text-[#5C4B41]">
                    Cuộc trò chuyện này đã đóng.
                  </p>
                  <button
                    type="button"
                    data-testid="storefront-chat-start-new-after-close"
                    disabled={creatingSession}
                    onClick={() => void handleCreateNewSession()}
                    className="cursor-pointer rounded-full bg-[#1C1410] px-5 py-2 text-[11.5px] font-medium text-[#EBCF8F] transition-opacity hover:opacity-90 disabled:opacity-50"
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
                  {/* Expandable Quick-Reply Popover (active conversation) */}
                  {hasUserMessages &&
                  activeStatus === ChatSessionStatus.ACTIVE &&
                  suggestionsExpanded ? (
                    <div
                      data-testid="storefront-chat-suggestions"
                      className="sf-chat-panel-reveal mb-2 rounded-2xl border border-[#EAE0CF] bg-[#FBF7EF] p-2.5"
                    >
                      <div className="mb-1.5 flex items-center justify-between gap-2">
                        <span className="text-[10.5px] font-semibold text-[#8A672C]">
                          Gợi ý câu hỏi nhanh
                        </span>
                        <button
                          type="button"
                          aria-label="Thu gọn gợi ý"
                          onClick={() => setSuggestionsExpanded(false)}
                          className="flex h-5 w-5 cursor-pointer items-center justify-center rounded-full text-[#8A672C] hover:bg-[#EFE7D8]"
                        >
                          <IconClose className="h-3 w-3" />
                        </button>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {QUICK_SUGGESTION_CHIPS.map((chip) => (
                          <button
                            key={chip}
                            type="button"
                            disabled={sending}
                            onClick={() => void handleSendMessage(chip)}
                            className="cursor-pointer rounded-full border border-[#DFCEB2] bg-white px-2.5 py-1 text-left text-[11px] font-medium text-[#2B2019] transition-colors hover:border-[#1C1410] hover:bg-[#1C1410] hover:text-[#EBCF8F] disabled:opacity-50"
                          >
                            {chip}
                          </button>
                        ))}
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
                        onClick={() =>
                          setSuggestionsExpanded((prev) => !prev)
                        }
                        className={`flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors ${
                          suggestionsExpanded
                            ? 'bg-[#1C1410] text-[#EBCF8F]'
                            : 'bg-[#F3ECE0] text-[#8A672C] hover:bg-[#E9DEC9] hover:text-[#1C1410]'
                        }`}
                      >
                        <IconSparkle className="h-4 w-4" />
                      </button>
                    ) : null}

                    <input
                      ref={inputRef}
                      type="text"
                      data-testid="storefront-chat-input"
                      value={inputValue}
                      onChange={(e) => handleInputChange(e.target.value)}
                      onBlur={() => emitCustomerTyping(false)}
                      disabled={sending}
                      maxLength={600}
                      placeholder={
                        isHumanHandling
                          ? 'Nhắn cho chuyên viên tư vấn...'
                          : isEscalated
                            ? 'Nhắn thêm chi tiết...'
                            : 'Nhắn tin cho Stylist...'
                      }
                      className="min-w-0 flex-1 rounded-full border border-transparent bg-[#F3ECE0] px-4 py-2 text-[13.5px] text-[#1C1410] transition-all duration-200 placeholder:text-[#8E795B] focus:border-[#C6A463] focus:bg-white focus:shadow-[0_0_0_3px_rgba(214,180,133,0.2)] focus:outline-none disabled:opacity-60"
                    />

                    <button
                      type="submit"
                      data-testid="storefront-chat-send"
                      aria-label="Gửi tin nhắn"
                      title="Gửi tin nhắn"
                      disabled={sending || inputValue.trim().length === 0}
                      className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full bg-[#1C1410] text-[#EBCF8F] shadow-sm transition-all duration-200 hover:bg-[#2F221A] active:scale-95 disabled:cursor-not-allowed disabled:bg-[#EFE7D8] disabled:text-[#A38E72] disabled:shadow-none"
                    >
                      <IconSend className="h-4 w-4 -translate-x-[0.5px] translate-y-[0.5px]" />
                    </button>
                  </div>

                  {/* Minimalist 1-Line Footer Utility Strip */}
                  <div className="mt-2 flex items-center justify-between gap-2 px-1">
                    <span className="inline-flex items-center gap-1 text-[10px] text-[#9A8568]">
                      <IconLock className="h-2.5 w-2.5" />
                      <span>Riêng tư Atelier</span>
                    </span>
                    {activeStatus === ChatSessionStatus.ACTIVE ? (
                      <button
                        type="button"
                        data-testid="storefront-chat-handover-btn"
                        disabled={requestingHandover}
                        onClick={() => void handleRequestHandover()}
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-full px-2 py-0.5 text-[10.5px] font-medium text-[#6B5436] transition-colors hover:bg-[#F3ECE0] hover:text-[#1C1410] disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <span
                          aria-hidden="true"
                          className="h-1.5 w-1.5 rounded-full bg-emerald-500"
                        />
                        <IconHeadset className="h-3 w-3" />
                        <span>
                          {requestingHandover
                            ? 'Đang kết nối...'
                            : 'Gặp nhân viên'}
                        </span>
                      </button>
                    ) : isEscalated ? (
                      <span className="inline-flex items-center gap-1 text-[10px] font-medium text-amber-700">
                        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-500" />
                        Chờ chuyên viên
                      </span>
                    ) : isHumanHandling ? (
                      <span className="inline-flex items-center gap-1 text-[10px] font-medium text-emerald-700">
                        <span className="h-1.5 w-1.5 rounded-full bg-emerald-600" />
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
