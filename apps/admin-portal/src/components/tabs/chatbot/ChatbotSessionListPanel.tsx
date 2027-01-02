'use client';

import { Fragment, useEffect, useMemo, useState, type CSSProperties } from 'react';
import {
  AdminChatbotSessionsSortBy,
  ChatChannel,
  ChatComplaintCategory,
  ChatFeedbackRating,
  ChatPriorityTier,
  ChatRagStatus,
  ChatRiskLevel,
  ChatSessionStatus,
  FraudClusterRiskLevel,
  OmnichannelPlatform,
  type AdminChatbotTabCounts,
  type ChatMessageDto,
  type ChatSessionDetailDto,
  type ChatSessionDto,
  type VerifiedOrderProofContext,
} from '@atelier/contracts';
import type { ChatRealtimeConnectionState } from '@/lib/chat-realtime-client';
import { PaginationBar } from '@/components/PaginationBar';
import { resolveExternalSessionLiveOriginBadge } from './OmnichannelLiveConnectModal';
import {
  ADMIN_CHATBOT_SORT_OPTIONS,
  CHAT_CHANNEL_SHORT_VI,
  CHAT_COMPLAINT_CATEGORY_LABELS_VI,
  CHAT_PRIORITY_TIER_LABELS_VI,
  CHAT_STATUS_FRIENDLY_VI,
  HANDOVER_RISK_LEVEL_LABELS_VI,
  OMNICHANNEL_FILTER_CHIPS,
  buildFilterPatchForInboxTab,
  computeReplyWindowSlaDisplay,
  countActiveAdvancedFilters,
  formatRelativeTimeVi,
  formatUnreadCountBadge,
  getAutoDispatchBadgeClasses,
  getCompactSessionCardBadgeClasses,
  getFrustrationBadgeDisplay,
  isClosedChatSessionStatus,
  isSessionSlaWarningVisible,
  matchesOmnichannelPlatformFilter,
  resolveInboxTabFromFilters,
  resolveSessionAutoDispatchBadge,
  selectCompactSessionCardBadges,
  type ChatbotInboxTabKey,
  type ChatbotPermissions,
} from './chatbot-utils';

export interface FriendlyCustomerIdentity {
  displayName: string;
  initials: string;
  avatarBg: string;
  avatarFg: string;
  channelShort: 'W' | 'Z' | 'S' | 'T' | 'M';
  channelLabel: string;
  channelDotBg: string;
}

const PASTEL_AVATAR_PAIRS: readonly (readonly [string, string])[] = [
  ['#DBEAFE', '#1D4ED8'],
  ['#FCE7F3', '#BE185D'],
  ['#DCFCE7', '#15803D'],
  ['#FEF3C7', '#B45309'],
  ['#EDE9FE', '#6D28D9'],
];

const CHANNEL_DOT_MAP: Record<
  OmnichannelPlatform,
  { short: 'W' | 'Z' | 'S' | 'T' | 'M'; label: string; bg: string }
> = {
  [OmnichannelPlatform.WEB_STOREFRONT]: {
    short: 'W',
    label: 'Website',
    bg: '#2563EB',
  },
  [OmnichannelPlatform.ZALO_OA]: {
    short: 'Z',
    label: 'Zalo OA',
    bg: '#0284C7',
  },
  [OmnichannelPlatform.SHOPEE_SHOP]: {
    short: 'S',
    label: 'Shopee',
    bg: '#EA580C',
  },
  [OmnichannelPlatform.TIKTOK_SHOP]: {
    short: 'T',
    label: 'TikTok',
    bg: '#111827',
  },
  [OmnichannelPlatform.FACEBOOK_MESSENGER]: {
    short: 'M',
    label: 'Messenger',
    bg: '#7C3AED',
  },
};

const PROMPT_LIKE_PATTERN =
  /[?!:;/#]|(?:\b(?:cho tôi|cho mình|kiểm tra|tài khoản|đơn hàng|giúp|shop|admin|tư vấn|đổi size|bảo hành|hoàn tiền|mua|xin chào|alo|check|order|voucher|mã giảm)\b)/i;

const GENERIC_CUSTOMER_NAMES = new Set([
  'khách hàng',
  'khach hang',
  'khách',
  'khach',
  'guest',
  'user',
  'customer',
  'visitor',
  'anonymous',
  'ẩn danh',
]);

function isPlausibleHumanDisplayName(candidate: unknown): candidate is string {
  if (typeof candidate !== 'string') return false;
  const cleaned = candidate.replace(/\s+/g, ' ').trim();
  if (cleaned.length < 2 || cleaned.length > 36) return false;
  if (GENERIC_CUSTOMER_NAMES.has(cleaned.toLowerCase())) return false;
  if (PROMPT_LIKE_PATTERN.test(cleaned)) return false;
  if (/\d{3,}/.test(cleaned)) return false;
  const words = cleaned.split(' ').filter(Boolean);
  if (words.length > 5) return false;
  return true;
}

function formatNameFromEmail(rawEmail: unknown): string | null {
  if (typeof rawEmail !== 'string' || !rawEmail.includes('@')) return null;
  const local = (rawEmail.split('@')[0] ?? '')
    .replace(/[._-]+/g, ' ')
    .replace(/\d+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (local.length < 2 || local.length > 28) return null;
  const formatted = local
    .split(' ')
    .filter(Boolean)
    .slice(0, 4)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(' ');
  return isPlausibleHumanDisplayName(formatted) ? formatted : null;
}

function computeTwoLetterMonogram(
  displayName: string,
  isFallbackGuest: boolean,
  channelShort: string,
): string {
  if (isFallbackGuest) {
    return `K${channelShort}`.toUpperCase();
  }
  const words = displayName
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length >= 2) {
    const first = words[0]?.charAt(0) ?? 'K';
    const last = words[words.length - 1]?.charAt(0) ?? 'H';
    return `${first}${last}`.toUpperCase();
  }
  const single = words[0] ?? 'KH';
  return single.slice(0, 2).toUpperCase().padEnd(2, 'H');
}

function hashDeterministicIndex(seed: string, modulo: number): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % modulo;
}

/**
 * Resolves a friendly human customer identity (Display Name + 2-letter monogram +
 * deterministic soft pastel avatar + channel micro-badge) without EVER leaking
 * `session.title` or raw customer chat prompts as the customer name.
 */
export function resolveFriendlyCustomerIdentity(
  session: ChatSessionDto,
  options?: {
    detail?: ChatSessionDetailDto | null;
    verifiedOrderContext?: VerifiedOrderProofContext | null;
    messages?: readonly ChatMessageDto[];
  },
): FriendlyCustomerIdentity {
  const platform =
    options?.detail?.sourcePlatform ??
    session.sourcePlatform ??
    OmnichannelPlatform.WEB_STOREFRONT;
  const channelInfo =
    CHANNEL_DOT_MAP[platform] ??
    CHANNEL_DOT_MAP[OmnichannelPlatform.WEB_STOREFRONT];

  const rawSessionRec = session as unknown as Record<string, unknown>;
  const rawDetailRec = (options?.detail ?? null) as unknown as Record<
    string,
    unknown
  > | null;
  const verifiedCtx =
    options?.verifiedOrderContext ??
    options?.detail?.verifiedOrderContext ??
    session.verifiedOrderContext ??
    session.handoverSummary?.verifiedOrderContext ??
    null;
  const verifiedRec = verifiedCtx as unknown as Record<string, unknown> | null;
  const profileRec = (options?.detail?.customerOrderProfile ??
    session.customerOrderProfile ??
    null) as unknown as Record<string, unknown> | null;

  const directNameCandidates: unknown[] = [
    rawSessionRec.customerFullName,
    rawSessionRec.customerName,
    rawSessionRec.buyerName,
    rawDetailRec?.customerFullName,
    rawDetailRec?.customerName,
    verifiedRec?.customerName,
    verifiedRec?.recipientName,
    profileRec?.customerName,
    profileRec?.fullName,
  ];

  let resolvedName: string | null = null;
  for (const cand of directNameCandidates) {
    if (isPlausibleHumanDisplayName(cand)) {
      resolvedName = cand.replace(/\s+/g, ' ').trim();
      break;
    }
  }

  if (!resolvedName && options?.messages) {
    for (const msg of options.messages) {
      if (
        msg.senderType === 'USER' &&
        isPlausibleHumanDisplayName(msg.senderName)
      ) {
        resolvedName = msg.senderName.replace(/\s+/g, ' ').trim();
        break;
      }
    }
  }

  if (!resolvedName) {
    resolvedName =
      formatNameFromEmail(rawSessionRec.customerEmail) ??
      formatNameFromEmail(rawDetailRec?.customerEmail) ??
      formatNameFromEmail(verifiedRec?.customerEmail) ??
      formatNameFromEmail(profileRec?.customerEmail);
  }

  const isFallbackGuest = !resolvedName;
  const rawTailSource = (session.sessionCode || session.id || 'KHACH01')
    .replace(/[^A-Za-z0-9]/g, '')
    .toUpperCase();
  const shortTail = rawTailSource.slice(-6) || '0001';

  const displayName =
    resolvedName ??
    (session.channel === ChatChannel.ADMIN_MCP
      ? `Nhân sự Nội bộ · ${shortTail}`
      : `Khách ${channelInfo.label} · ${shortTail}`);

  const seed =
    session.userId ||
    session.guestSessionId ||
    resolvedName ||
    session.sessionCode ||
    session.id;
  const pair =
    PASTEL_AVATAR_PAIRS[
      hashDeterministicIndex(seed, PASTEL_AVATAR_PAIRS.length)
    ] ?? PASTEL_AVATAR_PAIRS[0]!;

  return {
    displayName,
    initials: computeTwoLetterMonogram(
      displayName,
      isFallbackGuest,
      channelInfo.short,
    ),
    avatarBg: pair[0],
    avatarFg: pair[1],
    channelShort: channelInfo.short,
    channelLabel:
      session.channel === ChatChannel.ADMIN_MCP
        ? 'Nội bộ'
        : channelInfo.label,
    channelDotBg: channelInfo.bg,
  };
}

/**
 * Defense-in-depth client guard identifying sandbox simulation sessions
 * (`isSandboxSimulation === true` or `externalThreadId` starting with `sbx-` / `sandbox-`)
 * so simulated test threads never leak into the live Admin CSKH inbox.
 */
export function isSandboxSimulationSession(
  session: Pick<ChatSessionDto, 'externalThreadId'> & {
    isSandboxSimulation?: boolean | null;
  },
): boolean {
  if (
    (session as { isSandboxSimulation?: unknown }).isSandboxSimulation === true
  ) {
    return true;
  }
  const extThread = (session.externalThreadId ?? '').trim();
  return /^(?:sbx-|sandbox-)/i.test(extThread);
}

export function cleanRedactedChatTokensVi(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw
    .replace(
      /(chuyên viên(?:\s+CSKH)?|nhân viên(?:\s+CSKH)?)\s*\[REDACTED_(?:EMAIL|PHONE|NAME)\]/gi,
      '$1',
    )
    .replace(/\[REDACTED_EMAIL\]/gi, '(đã ẩn email)')
    .replace(/\[REDACTED_PHONE\]/gi, '(đã ẩn SĐT)')
    .replace(/\[REDACTED_ADDRESS\]/gi, '(đã ẩn địa chỉ)')
    .replace(/\[REDACTED_[A-Z0-9_]+\]/gi, '(đã ẩn thông tin)');
}

/**
 * Strips raw Markdown syntax (`**bold**`, `* `, `` ` ``, headings) and raw
 * `[REDACTED_*]` placeholders from 1-line thread previews.
 */
export function stripChatMarkdownPreview(raw: string | null | undefined): string {
  if (!raw) return '';
  return cleanRedactedChatTokensVi(raw)
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*\*/g, '')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s*(?:[-*•]+|#{1,6})\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface ChatbotSessionFilters {
  inboxTab: ChatbotInboxTabKey;
  channel: 'ALL' | ChatChannel;
  sourcePlatform: 'ALL' | OmnichannelPlatform;
  status: 'ALL' | ChatSessionStatus;
  ragStatus: 'ALL' | ChatRagStatus;
  csat: 'ALL' | ChatFeedbackRating;
  intent: string;
  model: string;
  minLatencyMs: string;
  hasSecurityFlags: boolean;
  search: string;
  unassignedOnly: boolean;
  myAssignedOnly: boolean;
  priorityTier: 'ALL' | ChatPriorityTier;
  riskLevel: 'ALL' | ChatRiskLevel;
  issueCategory: string;
  slaBreached: boolean;
  sortBy: AdminChatbotSessionsSortBy;
}

export interface ChatbotSessionListPanelProps {
  sessions: readonly ChatSessionDto[];
  escalatedQueue: readonly ChatSessionDto[];
  tabCounts?: AdminChatbotTabCounts | null;
  selectedSessionId: string | null;
  currentAdminId?: string | null;
  loading: boolean;
  totalCount: number;
  page: number;
  pageSize: number;
  onPageChange: (page: number) => void;
  onPageSizeChange: (pageSize: number) => void;
  filters: ChatbotSessionFilters;
  realtimeState: ChatRealtimeConnectionState;
  permissions: ChatbotPermissions;
  darkMode: boolean;
  takingOverSessionId: string | null;
  liveSlaWarningSessionIds?: ReadonlySet<string>;
  onFiltersChange: (next: Partial<ChatbotSessionFilters>) => void;
  onResetFilters: () => void;
  onSelectSession: (sessionId: string) => void;
  onQuickTakeover: (sessionId: string) => void;
  onRefresh: () => void;
}

const PRIMARY_INBOX_SEGMENTS: readonly {
  key: ChatbotInboxTabKey;
  shortLabel: string;
  label: string;
}[] = [
  { key: 'needs_attention', shortLabel: 'Cần hỗ trợ', label: 'Cần xử lý' },
  { key: 'mine', shortLabel: 'Của tôi', label: 'Của tôi' },
  { key: 'completed', shortLabel: 'Đã xong', label: 'Đã hoàn thành' },
];

const SECONDARY_INBOX_VIEWS: readonly {
  key: ChatbotInboxTabKey;
  label: string;
}[] = [
  { key: 'waiting_evidence', label: 'Chờ ảnh' },
  { key: 'all', label: 'Tất cả' },
];

const FRIENDLY_CHANNEL_LABELS: Record<string, string> = {
  ALL: 'Tất cả',
  [OmnichannelPlatform.WEB_STOREFRONT]: 'Website',
  [OmnichannelPlatform.ZALO_OA]: 'Zalo OA',
  [OmnichannelPlatform.SHOPEE_SHOP]: 'Shopee',
  [OmnichannelPlatform.TIKTOK_SHOP]: 'TikTok',
  [OmnichannelPlatform.FACEBOOK_MESSENGER]: 'Messenger',
};

export function ChatbotSessionListPanel({
  sessions,
  escalatedQueue,
  tabCounts = null,
  selectedSessionId,
  currentAdminId = null,
  loading,
  totalCount,
  page,
  pageSize,
  onPageChange,
  onPageSizeChange,
  filters,
  realtimeState,
  permissions,
  darkMode,
  takingOverSessionId,
  liveSlaWarningSessionIds,
  onFiltersChange,
  onResetFilters,
  onSelectSession,
  onQuickTakeover,
  onRefresh,
}: ChatbotSessionListPanelProps) {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [advancedFiltersOpen, setAdvancedFiltersOpen] = useState(false);

  // Refresh SLA countdown displays gently every 30s (compliant with >= 5000ms rule)
  useEffect(() => {
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const surface = darkMode
    ? 'border-[#222631] bg-[#13161C] text-[#F9FAFB]'
    : 'border-[#EAECF0] bg-white text-[#111827]';
  const inputCls = darkMode
    ? 'border-[#222631] bg-[#1C2029] text-[#F9FAFB] placeholder:text-[#6B7280] focus:border-blue-400/50'
    : 'border-transparent bg-[#F3F4F6] text-[#111827] placeholder:text-[#9CA3AF] focus:border-[#D1D5DB] focus:bg-white';
  const subtleSurface = darkMode
    ? 'border-[#222631] bg-[#1C2029]'
    : 'border-[#EAECF0] bg-[#F8F9FB]';
  const mutedText = darkMode ? 'text-[#9CA3AF]' : 'text-[#6B7280]';

  const visibleSessions = useMemo(
    () =>
      sessions.filter(
        (s) =>
          !isSandboxSimulationSession(s) &&
          permissions.allowedChannels.includes(s.channel) &&
          matchesOmnichannelPlatformFilter(s, filters.sourcePlatform),
      ),
    [sessions, permissions.allowedChannels, filters.sourcePlatform],
  );
  const visibleEscalated = useMemo(
    () =>
      escalatedQueue.filter(
        (s) =>
          !isSandboxSimulationSession(s) &&
          permissions.allowedChannels.includes(s.channel) &&
          matchesOmnichannelPlatformFilter(s, filters.sourcePlatform),
      ),
    [escalatedQueue, permissions.allowedChannels, filters.sourcePlatform],
  );

  const activeTab = useMemo(
    () => resolveInboxTabFromFilters(filters),
    [filters],
  );
  const isSecondaryViewActive =
    activeTab === 'waiting_evidence' || activeTab === 'all';

  const advancedFilterCount = useMemo(
    () => countActiveAdvancedFilters(filters, permissions.lockedToStorefrontOnly),
    [filters, permissions.lockedToStorefrontOnly],
  );

  const hasAnyActiveFilter =
    advancedFilterCount > 0 ||
    filters.sourcePlatform !== 'ALL' ||
    filters.search.trim().length > 0 ||
    activeTab !== 'needs_attention';

  const needsActionBadgeCount = tabCounts
    ? tabCounts.needsActionCount
    : visibleEscalated.length;
  const mineBadgeCount = tabCounts?.mineCount ?? 0;
  const waitingImageBadgeCount = tabCounts?.waitingImageCount ?? 0;
  const completedBadgeCount = tabCounts?.completedCount ?? 0;
  const totalUnreadMessagesCount = tabCounts?.totalUnreadMessages ?? 0;

  const displayedSessions = visibleSessions;

  const realtimeTitle =
    realtimeState === 'connected'
      ? 'Kết nối thời gian thực LIVE (admin:chat-queue)'
      : realtimeState === 'reconnecting'
        ? 'Đang kết nối lại thời gian thực...'
        : realtimeState === 'connecting'
          ? 'Đang kết nối Socket...'
          : 'Ngoại tuyến — đang tự động cập nhật định kỳ';

  const realtimeDotCls =
    realtimeState === 'connected'
      ? 'bg-emerald-500'
      : realtimeState === 'connecting' || realtimeState === 'reconnecting'
        ? 'bg-amber-500'
        : 'bg-rose-500';

  return (
    <aside
      data-testid="chatbot-session-list-panel"
      aria-label="Hộp thư CSKH và Danh sách Phiên Chatbot"
      className={`flex h-full min-h-0 min-w-0 flex-col rounded-2xl border shadow-xs ${surface}`}
    >
      {/* Top Filter Area: Soft Search + Filter Toggle + 3-Segment Switch + 1-Line Channel Chips */}
      <div
        className={`shrink-0 space-y-2.5 border-b px-3.5 pt-3.5 pb-2.5 ${
          darkMode ? 'border-[#222631]' : 'border-[#EAECF0]'
        }`}
      >
        <div className="flex items-center gap-1.5">
          <div
            className={`flex h-[38px] min-w-0 flex-1 items-center gap-2 rounded-xl border px-3 transition-colors ${inputCls}`}
          >
            <span aria-hidden="true" className={`text-xs ${mutedText}`}>
              🔍
            </span>
            <input
              type="search"
              data-testid="chatbot-search-input"
              aria-label="Tìm kiếm phiên hội thoại"
              value={filters.search}
              onChange={(e) => onFiltersChange({ search: e.target.value })}
              placeholder="Tìm khách, SĐT, mã đơn..."
              className="min-w-0 flex-1 bg-transparent text-[13px] outline-none"
            />
          </div>

          <button
            type="button"
            data-testid="toggle-advanced-filters-btn"
            aria-expanded={advancedFiltersOpen}
            title="Bộ lọc nâng cao & chế độ xem Chờ ảnh / Tất cả"
            onClick={() => setAdvancedFiltersOpen((open) => !open)}
            className={`inline-flex h-[38px] shrink-0 items-center gap-1 whitespace-nowrap rounded-xl border px-2.5 text-[12px] font-semibold transition-colors ${
              advancedFiltersOpen ||
              advancedFilterCount > 0 ||
              isSecondaryViewActive
                ? darkMode
                  ? 'border-blue-400/50 bg-[#1E2433] text-[#93C5FD]'
                  : 'border-blue-500/40 bg-[#EEF2FF] text-[#1D4ED8]'
                : darkMode
                  ? 'border-[#222631] bg-[#1C2029] text-[#D1D5DB] hover:bg-[#252A36]'
                  : 'border-[#EAECF0] bg-white text-[#4B5563] hover:bg-[#F3F4F6]'
            }`}
          >
            <span className="sr-only">Bộ lọc</span>
            <span aria-hidden="true" className="text-[12px]">
              {activeTab === 'waiting_evidence'
                ? 'Chờ ảnh'
                : activeTab === 'all'
                  ? 'Tất cả'
                  : '⚙'}
            </span>
            {advancedFilterCount > 0 ? (
              <span
                data-testid="advanced-filters-count-badge"
                className="inline-flex min-w-[16px] items-center justify-center rounded-full bg-[#EF4444] px-1 text-[10px] font-bold leading-4 text-white tabular-nums"
              >
                {advancedFilterCount}
              </span>
            ) : null}
          </button>

          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            title={`Làm mới danh sách · ${realtimeTitle}`}
            aria-label="Làm mới danh sách phiên"
            className={`relative inline-flex h-[38px] w-[38px] shrink-0 items-center justify-center rounded-xl border text-sm font-semibold transition-colors disabled:opacity-50 ${
              darkMode
                ? 'border-[#222631] bg-[#1C2029] text-[#D1D5DB] hover:bg-[#252A36]'
                : 'border-[#EAECF0] bg-white text-[#4B5563] hover:bg-[#F3F4F6]'
            }`}
          >
            <span aria-hidden="true" className={loading ? 'animate-spin' : ''}>
              ↻
            </span>
            <span
              data-testid="chatbot-realtime-status"
              title={realtimeTitle}
              className="absolute -top-0.5 -right-0.5 flex h-2.5 w-2.5 items-center justify-center"
            >
              {realtimeState === 'connected' ? (
                <span
                  aria-hidden="true"
                  className="telemetry-anim telemetry-beacon-ring absolute inset-0 rounded-full bg-emerald-400/75"
                />
              ) : null}
              <span
                aria-hidden="true"
                className={`relative h-2 w-2 rounded-full ring-2 ${
                  darkMode ? 'ring-[#13161C]' : 'ring-white'
                } ${realtimeDotCls}`}
              />
              <span className="sr-only">{realtimeTitle}</span>
            </span>
          </button>
        </div>

        {/* 3-Segment Apple / Intercom Soft Switch */}
        <div
          role="tablist"
          aria-label="Phân loại hộp thư CSKH"
          className={`grid grid-cols-3 gap-1 rounded-[11px] p-[3px] ${
            darkMode ? 'bg-[#1C2029]' : 'bg-[#F3F4F6]'
          }`}
        >
          {PRIMARY_INBOX_SEGMENTS.map((tab) => {
            const isActive = activeTab === tab.key;
            const isMineDisabled = tab.key === 'mine' && !currentAdminId;
            const needsCountText =
              tab.key === 'needs_attention'
                ? formatUnreadCountBadge(needsActionBadgeCount)
                : null;
            const mineCountText =
              tab.key === 'mine'
                ? formatUnreadCountBadge(mineBadgeCount)
                : null;

            return (
              <button
                key={tab.key}
                type="button"
                role="tab"
                aria-selected={isActive}
                title={tab.label}
                data-testid={`inbox-tab-${tab.key}`}
                disabled={isMineDisabled}
                onClick={() =>
                  onFiltersChange(buildFilterPatchForInboxTab(tab.key))
                }
                className={`inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-[9px] px-2 py-1.5 text-[12px] font-semibold transition-all disabled:cursor-not-allowed disabled:opacity-45 ${
                  isActive
                    ? darkMode
                      ? 'bg-[#13161C] text-[#F9FAFB] shadow-xs'
                      : 'bg-white text-[#111827] shadow-xs'
                    : darkMode
                      ? 'text-[#9CA3AF] hover:text-[#F9FAFB]'
                      : 'text-[#4B5563] hover:text-[#111827]'
                }`}
              >
                <span>{tab.shortLabel}</span>
                {needsCountText ? (
                  <span
                    data-testid="chatbot-escalation-count"
                    className="adm-tabular inline-flex min-w-[18px] items-center justify-center rounded-full bg-[#EF4444] bg-gradient-to-r from-orange-600 to-rose-600 px-1.5 text-[10.5px] font-bold leading-4 text-white tabular-nums"
                  >
                    {needsCountText}
                  </span>
                ) : null}
                {mineCountText ? (
                  <span
                    data-testid="inbox-tab-count-mine"
                    className={`adm-tabular inline-flex min-w-[18px] items-center justify-center rounded-full px-1.5 text-[10.5px] font-bold leading-4 tabular-nums ${
                      darkMode
                        ? 'bg-white/10 text-[#E5E7EB]'
                        : 'bg-black/5 text-[#4B5563]'
                    }`}
                  >
                    {mineCountText}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>

        {/* 1-Line Horizontal Channel Chips */}
        <div
          role="group"
          aria-label="Lọc theo nền tảng đa kênh"
          data-testid="omnichannel-platform-filter-strip"
          className="flex items-center gap-1.5 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {OMNICHANNEL_FILTER_CHIPS.map((chip) => {
            const isChipActive = filters.sourcePlatform === chip.key;
            const friendlyLabel =
              FRIENDLY_CHANNEL_LABELS[chip.key] ?? chip.labelVi;

            return (
              <button
                key={chip.key}
                type="button"
                aria-pressed={isChipActive}
                data-testid={`omnichannel-filter-chip-${chip.key}`}
                onClick={() =>
                  onFiltersChange({ sourcePlatform: chip.key })
                }
                className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border px-2.5 py-1 text-[11.5px] font-semibold transition-colors ${
                  isChipActive
                    ? darkMode
                      ? 'border-[#F9FAFB] bg-[#F9FAFB] text-[#111827]'
                      : 'border-[#18181B] bg-[#18181B] text-white'
                    : darkMode
                      ? 'border-[#222631] bg-transparent text-[#9CA3AF] hover:border-[#374151] hover:text-[#F9FAFB]'
                      : 'border-[#EAECF0] bg-transparent text-[#4B5563] hover:border-[#D1D5DB] hover:bg-[#F8F9FB]'
                }`}
              >
                <span>{friendlyLabel}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Slim 1-Line Needs-Action Priority Banner (only shown when > 0 & user is on another tab) */}
      {needsActionBadgeCount > 0 && activeTab !== 'needs_attention' ? (
        <div
          data-testid="chatbot-escalation-queue"
          className={`shrink-0 border-b px-3.5 py-2 ${
            darkMode
              ? 'border-[#222631] bg-rose-950/35'
              : 'border-[#EAECF0] bg-rose-50/80'
          }`}
        >
          <button
            type="button"
            onClick={() =>
              onFiltersChange(buildFilterPatchForInboxTab('needs_attention'))
            }
            className={`flex w-full items-center justify-between gap-2 text-left text-[11.5px] font-semibold transition-opacity hover:opacity-85 ${
              darkMode ? 'text-rose-200' : 'text-rose-700'
            }`}
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="h-2 w-2 shrink-0 rounded-full bg-[#EF4444]" />
              <span className="truncate">
                Có{' '}
                <strong className="tabular-nums">{needsActionBadgeCount}</strong>{' '}
                khách đang chờ hỗ trợ
                {totalUnreadMessagesCount > 0 ? (
                  <span className="font-normal opacity-90">
                    {' '}
                    ({formatUnreadCountBadge(totalUnreadMessagesCount)} tin mới)
                  </span>
                ) : null}
              </span>
            </span>
            <span className="shrink-0 whitespace-nowrap font-bold">
              Xem →
            </span>
          </button>
        </div>
      ) : null}

      {/* Collapsible Secondary Views & Advanced Filters Drawer */}
      {advancedFiltersOpen ? (
        <div
          data-testid="advanced-filters-drawer"
          className={`shrink-0 space-y-2.5 border-b px-3.5 py-3 ${subtleSurface}`}
        >
          {/* Secondary Views: Chờ ảnh & Tất cả */}
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <span className={`text-[11px] font-semibold ${mutedText}`}>
              Chế độ xem thêm
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              {SECONDARY_INBOX_VIEWS.map((view) => {
                const isActive = activeTab === view.key;
                const waitingCountText =
                  view.key === 'waiting_evidence'
                    ? formatUnreadCountBadge(waitingImageBadgeCount)
                    : null;
                return (
                  <button
                    key={view.key}
                    type="button"
                    data-testid={`inbox-tab-${view.key}`}
                    onClick={() =>
                      onFiltersChange(buildFilterPatchForInboxTab(view.key))
                    }
                    className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold transition-colors ${
                      isActive
                        ? darkMode
                          ? 'border-[#F9FAFB] bg-[#F9FAFB] text-[#111827]'
                          : 'border-[#18181B] bg-[#18181B] text-white'
                        : darkMode
                          ? 'border-[#222631] bg-[#13161C] text-[#D1D5DB]'
                          : 'border-[#EAECF0] bg-white text-[#4B5563]'
                    }`}
                  >
                    <span>{view.label}</span>
                    {waitingCountText ? (
                      <span
                        data-testid="inbox-tab-count-waiting_evidence"
                        className="rounded-full bg-amber-500/20 px-1.5 text-[10px] font-bold text-amber-700 dark:text-amber-200 tabular-nums"
                      >
                        {waitingCountText}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Channel Selector (RBAC-locked to STOREFRONT for ORDER_STAFF) */}
          <div>
            <div className="flex items-center justify-between gap-2">
              <span className={`text-[11px] font-semibold ${mutedText}`}>
                Phân vùng hệ thống
              </span>
              {permissions.lockedToStorefrontOnly ? (
                <span
                  data-testid="channel-lock-storefront-badge"
                  className="rounded-full border border-[#EAECF0] bg-white px-2 py-0.5 text-[10px] font-semibold text-[#6B7280] dark:border-[#222631] dark:bg-[#13161C] dark:text-[#9CA3AF]"
                >
                  🔒 Storefront
                </span>
              ) : null}
            </div>

            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {!permissions.lockedToStorefrontOnly ? (
                <button
                  type="button"
                  data-testid="filter-channel-ALL"
                  onClick={() => onFiltersChange({ channel: 'ALL' })}
                  className={`rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors ${
                    filters.channel === 'ALL'
                      ? darkMode
                        ? 'border-[#F9FAFB] bg-[#F9FAFB] text-[#111827]'
                        : 'border-[#18181B] bg-[#18181B] text-white'
                      : darkMode
                        ? 'border-[#222631] bg-[#13161C] text-[#D1D5DB]'
                        : 'border-[#EAECF0] bg-white text-[#4B5563]'
                  }`}
                >
                  Tất cả kênh
                </button>
              ) : null}

              {permissions.allowedChannels.map((ch) => (
                <button
                  key={ch}
                  type="button"
                  data-testid={`filter-channel-${ch}`}
                  disabled={permissions.lockedToStorefrontOnly}
                  onClick={() => onFiltersChange({ channel: ch })}
                  className={`rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors ${
                    filters.channel === ch || permissions.lockedToStorefrontOnly
                      ? darkMode
                        ? 'border-[#F9FAFB] bg-[#F9FAFB] text-[#111827]'
                        : 'border-[#18181B] bg-[#18181B] text-white'
                      : darkMode
                        ? 'border-[#222631] bg-[#13161C] text-[#D1D5DB]'
                        : 'border-[#EAECF0] bg-white text-[#4B5563]'
                  }`}
                >
                  {CHAT_CHANNEL_SHORT_VI[ch]}
                </button>
              ))}
            </div>
          </div>

          <label className="flex items-center justify-between gap-2 text-[11px]">
            <span className={`shrink-0 font-semibold ${mutedText}`}>
              Sắp xếp
            </span>
            <select
              aria-label="Sắp xếp hàng đợi phiên chat"
              data-testid="filter-sort-select"
              value={filters.sortBy}
              onChange={(e) =>
                onFiltersChange({
                  sortBy: e.target.value as AdminChatbotSessionsSortBy,
                })
              }
              className={`min-w-0 flex-1 rounded-xl border px-2.5 py-1.5 text-[11.5px] font-medium outline-none ${
                darkMode
                  ? 'border-[#222631] bg-[#13161C] text-[#F9FAFB]'
                  : 'border-[#EAECF0] bg-white text-[#111827]'
              }`}
            >
              {ADMIN_CHATBOT_SORT_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>

          <div className="grid grid-cols-2 gap-1.5">
            <select
              aria-label="Lọc trạng thái phiên"
              data-testid="filter-status-select"
              value={filters.status}
              onChange={(e) => {
                const nextStatus = e.target.value as 'ALL' | ChatSessionStatus;
                let nextInboxTab = activeTab;
                if (nextStatus === ChatSessionStatus.WAITING_EVIDENCE) {
                  nextInboxTab = 'waiting_evidence';
                } else if (
                  nextStatus === ChatSessionStatus.RESOLVED ||
                  nextStatus === ChatSessionStatus.AUTO_RESOLVED
                ) {
                  nextInboxTab = 'completed';
                } else if (
                  nextStatus === ChatSessionStatus.ACTIVE ||
                  nextStatus === ChatSessionStatus.FLAGGED_ABUSE ||
                  nextStatus === ChatSessionStatus.ARCHIVED
                ) {
                  nextInboxTab = 'all';
                } else if (
                  (nextStatus === ChatSessionStatus.ESCALATED_TO_HUMAN ||
                    nextStatus === ChatSessionStatus.AGENT_HANDLING) &&
                  (activeTab === 'completed' ||
                    activeTab === 'waiting_evidence')
                ) {
                  nextInboxTab = 'all';
                }
                onFiltersChange({
                  status: nextStatus,
                  inboxTab: nextInboxTab,
                });
              }}
              className={`rounded-xl border px-2 py-1.5 text-[11.5px] outline-none ${
                darkMode
                  ? 'border-[#222631] bg-[#13161C] text-[#F9FAFB]'
                  : 'border-[#EAECF0] bg-white text-[#111827]'
              }`}
            >
              <option value="ALL">Mọi trạng thái</option>
              {Object.values(ChatSessionStatus).map((st) => (
                <option key={st} value={st}>
                  {CHAT_STATUS_FRIENDLY_VI[st]}
                </option>
              ))}
            </select>

            <select
              aria-label="Lọc mức ưu tiên"
              data-testid="filter-priority-select"
              value={filters.priorityTier}
              onChange={(e) =>
                onFiltersChange({
                  priorityTier: e.target.value as 'ALL' | ChatPriorityTier,
                })
              }
              className={`rounded-xl border px-2 py-1.5 text-[11.5px] outline-none ${
                darkMode
                  ? 'border-[#222631] bg-[#13161C] text-[#F9FAFB]'
                  : 'border-[#EAECF0] bg-white text-[#111827]'
              }`}
            >
              <option value="ALL">Mọi mức ưu tiên</option>
              {Object.values(ChatPriorityTier).map((tier) => (
                <option key={tier} value={tier}>
                  Ưu tiên: {CHAT_PRIORITY_TIER_LABELS_VI[tier]}
                </option>
              ))}
            </select>

            <select
              aria-label="Lọc mức rủi ro"
              data-testid="filter-risk-select"
              value={filters.riskLevel}
              onChange={(e) =>
                onFiltersChange({
                  riskLevel: e.target.value as 'ALL' | ChatRiskLevel,
                })
              }
              className={`rounded-xl border px-2 py-1.5 text-[11.5px] outline-none ${
                darkMode
                  ? 'border-[#222631] bg-[#13161C] text-[#F9FAFB]'
                  : 'border-[#EAECF0] bg-white text-[#111827]'
              }`}
            >
              <option value="ALL">Mọi mức rủi ro</option>
              {Object.values(ChatRiskLevel).map((rl) => (
                <option key={rl} value={rl}>
                  {HANDOVER_RISK_LEVEL_LABELS_VI[rl]}
                </option>
              ))}
            </select>

            <select
              aria-label="Lọc loại sự cố"
              data-testid="filter-issue-category-select"
              value={filters.issueCategory}
              onChange={(e) =>
                onFiltersChange({ issueCategory: e.target.value })
              }
              className={`rounded-xl border px-2 py-1.5 text-[11.5px] outline-none ${
                darkMode
                  ? 'border-[#222631] bg-[#13161C] text-[#F9FAFB]'
                  : 'border-[#EAECF0] bg-white text-[#111827]'
              }`}
            >
              <option value="">Mọi chủ đề</option>
              {Object.values(ChatComplaintCategory).map((cat) => (
                <option key={cat} value={cat}>
                  {CHAT_COMPLAINT_CATEGORY_LABELS_VI[cat]}
                </option>
              ))}
            </select>
          </div>

          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              data-testid="quick-filter-unassigned"
              onClick={() =>
                onFiltersChange({
                  unassignedOnly: !filters.unassignedOnly,
                  myAssignedOnly: !filters.unassignedOnly
                    ? false
                    : filters.myAssignedOnly,
                })
              }
              className={`whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[11px] font-semibold transition-colors ${
                filters.unassignedOnly
                  ? 'border-[#18181B] bg-[#18181B] text-white dark:border-[#F9FAFB] dark:bg-[#F9FAFB] dark:text-[#111827]'
                  : darkMode
                    ? 'border-[#222631] bg-[#13161C] text-[#D1D5DB]'
                    : 'border-[#EAECF0] bg-white text-[#4B5563]'
              }`}
            >
              Chưa nhận
            </button>

            <button
              type="button"
              data-testid="quick-filter-sla-breached"
              onClick={() =>
                onFiltersChange({ slaBreached: !filters.slaBreached })
              }
              className={`whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[11px] font-semibold transition-colors ${
                filters.slaBreached
                  ? 'border-red-600 bg-red-600 text-white'
                  : darkMode
                    ? 'border-red-400/40 bg-red-950/40 text-red-200'
                    : 'border-red-500/35 bg-red-50 text-red-700'
              }`}
            >
              Quá hạn SLA
            </button>

            <button
              type="button"
              data-testid="quick-filter-auto-resolved"
              onClick={() => {
                const isTurningOn =
                  filters.status !== ChatSessionStatus.AUTO_RESOLVED;
                onFiltersChange({
                  status: isTurningOn
                    ? ChatSessionStatus.AUTO_RESOLVED
                    : 'ALL',
                  inboxTab: isTurningOn ? 'completed' : activeTab,
                });
              }}
              className={`whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[11px] font-semibold transition-colors ${
                filters.status === ChatSessionStatus.AUTO_RESOLVED
                  ? 'border-emerald-600 bg-emerald-600 text-white'
                  : darkMode
                    ? 'border-emerald-400/35 bg-emerald-950/35 text-emerald-200'
                    : 'border-emerald-600/30 bg-emerald-50 text-emerald-700'
              }`}
            >
              AI tự xử lý
            </button>

            <button
              type="button"
              data-testid="quick-filter-security"
              onClick={() =>
                onFiltersChange({ hasSecurityFlags: !filters.hasSecurityFlags })
              }
              className={`whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[11px] font-semibold transition-colors ${
                filters.hasSecurityFlags
                  ? 'border-rose-600 bg-rose-600 text-white'
                  : darkMode
                    ? 'border-rose-400/35 bg-rose-950/35 text-rose-200'
                    : 'border-rose-500/35 bg-rose-50 text-rose-700'
              }`}
            >
              Cờ bảo mật
            </button>

            <button
              type="button"
              data-testid="quick-filter-rag-miss"
              onClick={() =>
                onFiltersChange({
                  ragStatus:
                    filters.ragStatus === ChatRagStatus.MISS
                      ? 'ALL'
                      : ChatRagStatus.MISS,
                })
              }
              className={`whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[11px] font-semibold transition-colors ${
                filters.ragStatus === ChatRagStatus.MISS
                  ? 'border-amber-500 bg-amber-500 text-[#111827]'
                  : darkMode
                    ? 'border-amber-400/35 bg-amber-950/35 text-amber-200'
                    : 'border-amber-500/35 bg-amber-50 text-amber-800'
              }`}
            >
              Thiếu FAQ
            </button>

            <button
              type="button"
              data-testid="quick-filter-csat-down"
              onClick={() =>
                onFiltersChange({
                  csat:
                    filters.csat === ChatFeedbackRating.DOWN
                      ? 'ALL'
                      : ChatFeedbackRating.DOWN,
                })
              }
              className={`whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[11px] font-semibold transition-colors ${
                filters.csat === ChatFeedbackRating.DOWN
                  ? 'border-rose-600 bg-rose-600 text-white'
                  : darkMode
                    ? 'border-rose-400/35 bg-rose-950/35 text-rose-200'
                    : 'border-rose-500/35 bg-rose-50 text-rose-700'
              }`}
            >
              👎 Chưa hài lòng
            </button>
          </div>

          <div className="flex items-center justify-between pt-0.5 text-[11.5px]">
            <span className={`tabular-nums ${mutedText}`}>
              {totalCount} cuộc trò chuyện
            </span>
            <button
              type="button"
              data-testid="reset-advanced-filters-btn"
              disabled={!hasAnyActiveFilter}
              onClick={onResetFilters}
              className="font-semibold text-blue-600 hover:underline disabled:opacity-45 disabled:no-underline dark:text-blue-400"
            >
              Đặt lại mặc định
            </button>
          </div>
        </div>
      ) : null}

      {/* Scrollable Messenger / Zalo-Style Clean 2-Line Thread List */}
      <div
        data-testid={
          activeTab === 'needs_attention'
            ? 'chatbot-escalation-queue'
            : undefined
        }
        className="adm-sidebar-scroll min-h-0 flex-1 space-y-1 overflow-y-auto px-2 py-2"
      >
        {loading && displayedSessions.length === 0 ? (
          <div className={`p-6 text-center text-[12.5px] ${mutedText}`}>
            Đang tải danh sách tin nhắn...
          </div>
        ) : displayedSessions.length === 0 ? (
          activeTab === 'needs_attention' &&
          advancedFilterCount === 0 &&
          filters.sourcePlatform === 'ALL' &&
          filters.search.trim().length === 0 ? (
            <div
              data-testid="needs-attention-empty-state"
              className="space-y-3 px-4 py-8 text-center"
            >
              <div
                className={`mx-auto inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[12px] font-semibold ${
                  darkMode
                    ? 'border-emerald-400/35 bg-emerald-950/50 text-emerald-200'
                    : 'border-emerald-600/30 bg-emerald-50 text-emerald-800'
                }`}
              >
                <span>✓ Không còn khách nào đang chờ hỗ trợ</span>
              </div>
              <p className={`text-[12px] leading-relaxed ${mutedText}`}>
                Mọi cuộc trò chuyện cần chuyên viên đều đã được tiếp nhận hoặc hoàn tất.
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                <button
                  type="button"
                  data-testid="empty-jump-completed-btn"
                  onClick={() =>
                    onFiltersChange(buildFilterPatchForInboxTab('completed'))
                  }
                  className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-3 py-1.5 text-[11.5px] font-semibold transition-colors ${
                    darkMode
                      ? 'border-[#222631] bg-[#1C2029] text-[#F9FAFB] hover:bg-[#252A36]'
                      : 'border-[#EAECF0] bg-[#F8F9FB] text-[#111827] hover:bg-[#F3F4F6]'
                  }`}
                >
                  <span>
                    Xem Đã xong
                    {completedBadgeCount > 0 ? ` (${completedBadgeCount})` : ''}
                  </span>
                </button>
                <button
                  type="button"
                  data-testid="empty-jump-all-btn"
                  onClick={() =>
                    onFiltersChange(buildFilterPatchForInboxTab('all'))
                  }
                  className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-3 py-1.5 text-[11.5px] font-medium transition-colors ${
                    darkMode
                      ? 'border-[#222631] bg-transparent text-[#9CA3AF] hover:bg-[#1C2029]'
                      : 'border-[#EAECF0] bg-transparent text-[#4B5563] hover:bg-[#F8F9FB]'
                  }`}
                >
                  <span>Xem Tất cả</span>
                </button>
              </div>
            </div>
          ) : (
            <div className={`p-6 text-center text-[12.5px] ${mutedText}`}>
              {activeTab === 'needs_attention'
                ? 'Không có khách chờ nào khớp bộ lọc.'
                : activeTab === 'mine'
                  ? 'Bạn chưa có cuộc trò chuyện nào đang phụ trách.'
                  : activeTab === 'waiting_evidence'
                    ? 'Không có khách nào đang chờ gửi ảnh.'
                    : activeTab === 'completed'
                      ? 'Chưa có cuộc trò chuyện nào đã hoàn tất.'
                      : 'Không tìm thấy cuộc trò chuyện phù hợp.'}
            </div>
          )
        ) : (
          displayedSessions.map((session, idx) => {
            const isSelected = session.id === selectedSessionId;
            const isEscalatedTab = activeTab === 'needs_attention';
            const isClosed = isClosedChatSessionStatus(session.status);
            const unreadCount = isClosed
              ? 0
              : Math.max(0, session.unreadStaffCount ?? 0);
            const unreadBadgeText = formatUnreadCountBadge(unreadCount);
            const isAwaitingReplyOnly =
              !isClosed &&
              unreadCount === 0 &&
              Boolean(session.awaitingStaffReply);
            const prevSession = idx > 0 ? displayedSessions[idx - 1] : null;
            const showClosedDivider =
              activeTab === 'all' &&
              isClosed &&
              (!prevSession || !isClosedChatSessionStatus(prevSession.status));

            const identity = resolveFriendlyCustomerIdentity(session);
            const slaWarningVisible = isSessionSlaWarningVisible(
              session,
              liveSlaWarningSessionIds,
            );
            const liveOriginBadge = resolveExternalSessionLiveOriginBadge({
              sourcePlatform:
                session.sourcePlatform ?? OmnichannelPlatform.WEB_STOREFRONT,
              isSandboxSimulation: (
                session as { isSandboxSimulation?: boolean }
              ).isSandboxSimulation,
            });
            const replyWindowSla = !isClosed
              ? computeReplyWindowSlaDisplay(
                  session.replyWindowExpiresAt,
                  nowMs,
                  session.sourcePlatform,
                )
              : null;
            const showUrgentReplyWindow = Boolean(
              replyWindowSla?.visible &&
                (replyWindowSla.expired || replyWindowSla.urgent),
            );
            const frustrationDisplay = !isClosed
              ? getFrustrationBadgeDisplay(
                  session.frustrationLevel,
                  session.frustrationScore,
                )
              : null;
            const hasFraudClusterAlert =
              session.fraudClusterRisk ===
                FraudClusterRiskLevel.HIGH_CLUSTER_RISK ||
              session.fraudClusterRisk === FraudClusterRiskLevel.WATCH;
            const autoDispatchBadge = resolveSessionAutoDispatchBadge(session);
            const showSlaReassignedAlert =
              autoDispatchBadge?.mode === 'SLA_REASSIGNED';
            const urgentReceiptBadges = selectCompactSessionCardBadges(
              session,
              nowMs,
            ).filter(
              (b) =>
                b.key === 'receipt' &&
                (b.tone === 'rose' || b.tone === 'amber'),
            );

            const hasAnyUrgentMicroAlert =
              showUrgentReplyWindow ||
              Boolean(frustrationDisplay?.visible) ||
              hasFraudClusterAlert ||
              liveOriginBadge.visible ||
              showSlaReassignedAlert ||
              urgentReceiptBadges.length > 0;

            const cleanPreview = stripChatMarkdownPreview(
              session.lastMessagePreview ||
                session.escalationReason ||
                session.title,
            );
            const previewDisplay =
              cleanPreview ||
              (isClosed
                ? 'Đã hoàn tất hỗ trợ'
                : unreadBadgeText
                  ? 'Khách vừa gửi tin nhắn mới'
                  : 'Bấm để mở cuộc trò chuyện');

            const timestampIso =
              activeTab === 'completed' || isClosed
                ? (session.resolvedAt ??
                  session.closedAt ??
                  session.lastMessageAt ??
                  session.updatedAt)
                : session.status === ChatSessionStatus.ESCALATED_TO_HUMAN
                  ? (session.lastCustomerMessageAt ??
                    session.escalatedAt ??
                    session.lastMessageAt ??
                    session.updatedAt)
                  : (session.lastCustomerMessageAt ??
                    session.lastMessageAt ??
                    session.updatedAt);

            const canQuickTakeover =
              session.status === ChatSessionStatus.ESCALATED_TO_HUMAN &&
              permissions.canHandover &&
              takingOverSessionId === session.id;

            return (
              <Fragment key={session.id}>
                {showClosedDivider ? (
                  <div
                    data-testid="all-tab-closed-divider"
                    className={`flex items-center gap-2 px-2 py-1.5 text-[10.5px] font-semibold ${mutedText}`}
                  >
                    <span className="h-px flex-1 bg-current opacity-15" />
                    <span className="shrink-0 whitespace-nowrap">
                      Đã hoàn thành / Đã đóng
                    </span>
                    <span className="h-px flex-1 bg-current opacity-15" />
                  </div>
                ) : null}

                <div
                  data-testid={
                    isEscalatedTab
                      ? `escalated-session-card-${session.id}`
                      : `session-list-item-${session.id}`
                  }
                  style={{ '--row-idx': idx } as CSSProperties}
                  className={`group rounded-[14px] px-3 py-2.5 transition-colors ${
                    activeTab === 'all' && isClosed && !isSelected
                      ? 'opacity-75'
                      : ''
                  } ${
                    isSelected
                      ? darkMode
                        ? 'bg-[#1E2433]'
                        : 'bg-[#EEF2FF]'
                      : darkMode
                        ? 'hover:bg-[#1A1E26]'
                        : 'hover:bg-[#F5F7FA]'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => onSelectSession(session.id)}
                    className="flex w-full items-start gap-2.5 text-left focus:outline-none"
                  >
                    {/* 42px Soft Pastel Avatar + 18px Channel Micro-Badge */}
                    <div className="relative shrink-0">
                      <div
                        aria-hidden="true"
                        style={{
                          backgroundColor: identity.avatarBg,
                          color: identity.avatarFg,
                        }}
                        className="flex h-[42px] w-[42px] items-center justify-center rounded-full text-[13.5px] font-bold tracking-tight"
                      >
                        {identity.initials}
                      </div>
                      <span
                        data-testid={`session-platform-badge-${session.id}`}
                        title={`Kênh ${identity.channelLabel}`}
                        style={{ backgroundColor: identity.channelDotBg }}
                        className={`absolute -right-0.5 -bottom-0.5 flex h-[18px] w-[18px] items-center justify-center rounded-full border-2 text-[9px] font-bold text-white ${
                          darkMode ? 'border-[#13161C]' : 'border-white'
                        }`}
                      >
                        {identity.channelShort}
                      </span>
                    </div>

                    {/* Clean 2-Line Body */}
                    <div className="min-w-0 flex-1 pt-0.5">
                      {/* Line 1: Customer Display Name + Relative Time */}
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1.5">
                          {slaWarningVisible ? (
                            <span
                              title="Khách đang chờ phản hồi gấp"
                              className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-[#EF4444]"
                            />
                          ) : null}
                          <span
                            title={identity.displayName}
                            className={`truncate text-[13.5px] leading-snug ${
                              unreadBadgeText ? 'font-bold' : 'font-semibold'
                            }`}
                          >
                            {identity.displayName}
                          </span>
                        </div>
                        <span
                          className={`shrink-0 whitespace-nowrap text-[11.5px] tabular-nums ${
                            unreadBadgeText
                              ? 'font-semibold text-[#EF4444]'
                              : mutedText
                          }`}
                        >
                          {formatRelativeTimeVi(timestampIso)}
                        </span>
                      </div>

                      {/* Line 2: Clean 1-Line Message Preview + Unread Pill */}
                      <div className="mt-1 flex items-center justify-between gap-2">
                        <p
                          title={previewDisplay}
                          className={`min-w-0 flex-1 truncate text-[12.5px] leading-snug ${
                            unreadBadgeText
                              ? darkMode
                                ? 'font-medium text-[#F9FAFB]'
                                : 'font-medium text-[#111827]'
                              : mutedText
                          }`}
                        >
                          {previewDisplay}
                        </p>

                        {unreadBadgeText ? (
                          <span
                            data-testid={`session-unread-badge-${session.id}`}
                            title={`${unreadCount} tin nhắn chưa đọc`}
                            aria-label={`${unreadCount} tin nhắn chưa đọc`}
                            className="inline-flex h-[19px] min-w-[19px] shrink-0 items-center justify-center rounded-full bg-[#EF4444] bg-gradient-to-r from-orange-600 to-rose-600 px-1.5 text-[11px] font-bold text-white tabular-nums"
                          >
                            {unreadBadgeText}
                          </span>
                        ) : isAwaitingReplyOnly ? (
                          <span
                            data-testid={`session-awaiting-reply-badge-${session.id}`}
                            title="Khách đang chờ phản hồi"
                            className="shrink-0 whitespace-nowrap text-[10.5px] font-semibold text-amber-600 dark:text-amber-400"
                          >
                            • Chờ phản hồi
                          </span>
                        ) : canQuickTakeover ? (
                          <span
                            onClick={(e) => {
                              e.stopPropagation();
                              onQuickTakeover(session.id);
                            }}
                            className="shrink-0 whitespace-nowrap text-[10.5px] font-semibold text-blue-600"
                          >
                            Đang nhận...
                          </span>
                        ) : null}
                      </div>

                      {/* Urgent Micro-Alerts ONLY when actually triggered on this session */}
                      {hasAnyUrgentMicroAlert ? (
                        <div className="mt-1.5 flex flex-wrap items-center gap-1">
                          {showUrgentReplyWindow && replyWindowSla ? (
                            <span
                              data-testid={`session-reply-window-sla-${session.id}`}
                              className={`whitespace-nowrap rounded-full px-1.5 py-0.5 text-[10px] font-semibold tabular-nums ${
                                replyWindowSla.expired
                                  ? 'bg-rose-500/15 text-rose-600 dark:text-rose-300'
                                  : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                              }`}
                            >
                              {replyWindowSla.labelVi}
                            </span>
                          ) : null}
                          {frustrationDisplay?.visible ? (
                            <span
                              data-testid={`session-frustration-badge-${session.id}`}
                              title={frustrationDisplay.labelVi}
                              className="whitespace-nowrap rounded-full bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-rose-600 dark:text-rose-300 tabular-nums"
                            >
                              {frustrationDisplay.shortLabelVi}
                            </span>
                          ) : null}
                          {hasFraudClusterAlert ? (
                            <span
                              data-testid={`session-fraud-cluster-badge-${session.id}`}
                              className="whitespace-nowrap rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300"
                            >
                              ⚠ Lưu ý hồ sơ
                            </span>
                          ) : null}
                          {liveOriginBadge.visible ? (
                            <span
                              data-testid={`session-live-origin-badge-${session.id}`}
                              title={liveOriginBadge.titleVi}
                              className="whitespace-nowrap rounded-full bg-emerald-500/10 px-1.5 py-0.5 text-[9.5px] font-semibold text-emerald-700 dark:text-emerald-300"
                            >
                              {liveOriginBadge.label}
                            </span>
                          ) : null}
                          {showSlaReassignedAlert && autoDispatchBadge ? (
                            <span
                              data-testid={`session-auto-dispatch-badge-${session.id}`}
                              title={autoDispatchBadge.title}
                              className={`whitespace-nowrap rounded-full border px-1.5 py-0.5 text-[9.5px] font-semibold ${getAutoDispatchBadgeClasses(autoDispatchBadge.mode, darkMode)}`}
                            >
                              {autoDispatchBadge.label}
                            </span>
                          ) : null}
                          {urgentReceiptBadges.map((badge) => (
                            <span
                              key={badge.key}
                              data-testid={
                                isEscalatedTab
                                  ? `escalated-receipt-outcome-badge-${session.id}`
                                  : `session-receipt-outcome-badge-${session.id}`
                              }
                              title={badge.title}
                              className={`whitespace-nowrap rounded-full border px-1.5 py-0.5 text-[9.5px] font-medium ${getCompactSessionCardBadgeClasses(badge.tone, darkMode)}`}
                            >
                              {badge.label}
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  </button>
                </div>
              </Fragment>
            );
          })
        )}
      </div>

      <PaginationBar
        page={page}
        pageSize={pageSize}
        totalItems={totalCount}
        onPageChange={onPageChange}
        onPageSizeChange={onPageSizeChange}
        itemLabel="cuộc trò chuyện"
        loading={loading}
        compact
        className={`shrink-0 rounded-b-2xl border-t ${
          darkMode ? 'border-[#222631]' : 'border-[#EAECF0]'
        }`}
      />
    </aside>
  );
}
