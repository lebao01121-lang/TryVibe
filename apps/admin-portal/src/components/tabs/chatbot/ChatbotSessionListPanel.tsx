'use client';

import { useMemo } from 'react';
import {
  ChatChannel,
  ChatFeedbackRating,
  ChatRagStatus,
  ChatSessionStatus,
  type ChatSessionDto,
} from '@atelier/contracts';
import type { ChatRealtimeConnectionState } from '@/lib/chat-realtime-client';
import { usePagination } from '@/hooks/usePagination';
import { PaginationBar } from '@/components/PaginationBar';
import {
  CHAT_CHANNEL_SHORT_VI,
  CHAT_STATUS_LABELS_VI,
  formatRelativeTimeVi,
  getChannelBadgeClasses,
  getStatusBadgeClasses,
  type ChatbotPermissions,
} from './chatbot-utils';

export interface ChatbotSessionFilters {
  channel: 'ALL' | ChatChannel;
  status: 'ALL' | ChatSessionStatus;
  ragStatus: 'ALL' | ChatRagStatus;
  csat: 'ALL' | ChatFeedbackRating;
  intent: string;
  model: string;
  minLatencyMs: string;
  hasSecurityFlags: boolean;
  search: string;
}

export interface ChatbotSessionListPanelProps {
  sessions: readonly ChatSessionDto[];
  escalatedQueue: readonly ChatSessionDto[];
  selectedSessionId: string | null;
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
  onFiltersChange: (next: Partial<ChatbotSessionFilters>) => void;
  onResetFilters: () => void;
  onSelectSession: (sessionId: string) => void;
  onQuickTakeover: (sessionId: string) => void;
  onRefresh: () => void;
}

export function ChatbotSessionListPanel({
  sessions,
  escalatedQueue,
  selectedSessionId,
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
  onFiltersChange,
  onResetFilters,
  onSelectSession,
  onQuickTakeover,
  onRefresh,
}: ChatbotSessionListPanelProps) {
  const surface = darkMode
    ? 'border-[#B08A4A]/22 bg-[#1A130E] text-[#FBF7EF]'
    : 'border-[#B08A4A]/25 bg-[#FFFDF9] text-[#1C1410]';
  const inputCls = darkMode
    ? 'border-[#B08A4A]/28 bg-[#231912] text-[#FBF7EF] placeholder:text-[#C2B3A3]/60 focus:border-[#EBCF8F]'
    : 'border-[#B08A4A]/30 bg-[#FBF7EF] text-[#1C1410] placeholder:text-[#7A6A5B]/70 focus:border-[#8A672C] focus:bg-white';
  const mutedText = darkMode ? 'text-[#C2B3A3]' : 'text-[#7A6A5B]';

  const visibleSessions = useMemo(
    () =>
      sessions.filter((s) => permissions.allowedChannels.includes(s.channel)),
    [sessions, permissions.allowedChannels],
  );
  const visibleEscalated = useMemo(
    () =>
      escalatedQueue.filter((s) =>
        permissions.allowedChannels.includes(s.channel),
      ),
    [escalatedQueue, permissions.allowedChannels],
  );
  const escalatedPag = usePagination(visibleEscalated, {
    defaultPageSize: 5,
    pageSizeOptions: [5, 10, 20],
  });

  const hasActiveFilter =
    filters.status !== 'ALL' ||
    filters.ragStatus !== 'ALL' ||
    filters.csat !== 'ALL' ||
    filters.intent.trim().length > 0 ||
    filters.model.trim().length > 0 ||
    filters.minLatencyMs.trim().length > 0 ||
    filters.hasSecurityFlags ||
    filters.search.trim().length > 0 ||
    (!permissions.lockedToStorefrontOnly && filters.channel !== 'ALL');

  return (
    <aside
      data-testid="chatbot-session-list-panel"
      aria-label="Danh sách Phiên Chatbot và Hàng chờ Bàn giao"
      className={`flex flex-col rounded-2xl border shadow-sm ${surface}`}
    >
      {/* Top Bar: Realtime Queue Status + Refresh */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#B08A4A]/20 px-4 py-3">
        <div className="flex items-center gap-2">
          <span className="relative flex h-2.5 w-2.5 items-center justify-center">
            {realtimeState === 'connected' ? (
              <span
                aria-hidden="true"
                className="telemetry-anim telemetry-beacon-ring absolute inset-0 rounded-full bg-emerald-400/75"
              />
            ) : null}
            <span
              className={`relative h-2 w-2 rounded-full ${
                realtimeState === 'connected'
                  ? 'bg-emerald-500'
                  : realtimeState === 'connecting' ||
                      realtimeState === 'reconnecting'
                    ? 'bg-amber-500'
                    : 'bg-rose-500'
              }`}
            />
          </span>
          <span
            data-testid="chatbot-realtime-status"
            className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.1em]"
          >
            {realtimeState === 'connected'
              ? 'LIVE · admin:chat-queue'
              : realtimeState === 'reconnecting'
                ? 'ĐANG KẾT NỐI LẠI...'
                : realtimeState === 'connecting'
                  ? 'ĐANG KẾT NỐI SOCKET...'
                  : 'NGOẠI TUYẾN (POLLING)'}
          </span>
        </div>

        <button
          type="button"
          onClick={onRefresh}
          disabled={loading}
          className="rounded-full border border-[#B08A4A]/35 px-2.5 py-0.5 text-[10.5px] font-medium text-[#B08A4A] transition-colors hover:bg-[#B08A4A] hover:text-[#16100C] disabled:opacity-50"
        >
          {loading ? 'Đang tải...' : 'Làm mới'}
        </button>
      </div>

      {/* Pinned Realtime Escalation Queue (ESCALATED_TO_HUMAN) */}
      <div
        data-testid="chatbot-escalation-queue"
        className={`border-b border-[#B08A4A]/20 px-3.5 py-3 ${
          visibleEscalated.length > 0
            ? darkMode
              ? 'bg-rose-950/35'
              : 'bg-rose-50/85'
            : darkMode
              ? 'bg-[#211711]'
              : 'bg-[#FBF7EF]/80'
        }`}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="relative flex h-2.5 w-2.5 items-center justify-center">
              {visibleEscalated.length > 0 ? (
                <span
                  aria-hidden="true"
                  className="telemetry-anim telemetry-beacon-ring absolute inset-0 rounded-full bg-rose-500/80"
                />
              ) : null}
              <span
                className={`relative h-2 w-2 rounded-full ${
                  visibleEscalated.length > 0 ? 'bg-rose-500' : 'bg-emerald-500'
                }`}
              />
            </span>
            <h3 className="text-[11px] font-semibold uppercase tracking-[0.14em] text-rose-600 dark:text-rose-300">
              Hàng chờ Bàn giao Nhân viên
            </h3>
          </div>
          <span
            data-testid="chatbot-escalation-count"
            className={`adm-tabular rounded-full px-2 py-0.5 font-mono text-[10.5px] font-bold ${
              visibleEscalated.length > 0
                ? 'bg-rose-600 text-white'
                : 'bg-emerald-500/20 text-emerald-700'
            }`}
          >
            {visibleEscalated.length}
          </span>
        </div>

        {visibleEscalated.length > 0 ? (
          <div className="mt-2.5 space-y-2">
            <div className="max-h-56 space-y-2 overflow-y-auto pr-0.5">
              {escalatedPag.paginatedItems.map((item) => {
              const isSelected = item.id === selectedSessionId;
              const isBusy = takingOverSessionId === item.id;
              return (
                <div
                  key={item.id}
                  data-testid={`escalated-session-card-${item.id}`}
                  className={`rounded-xl border p-2.5 transition-all ${
                    isSelected
                      ? 'border-rose-500 bg-rose-500/15 shadow-sm'
                      : darkMode
                        ? 'border-rose-400/35 bg-[#1C1410] hover:border-rose-400/70'
                        : 'border-rose-300/80 bg-white hover:border-rose-500'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => onSelectSession(item.id)}
                    className="w-full text-left"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-mono text-[10.5px] font-semibold text-rose-600">
                        {item.sessionCode}
                      </span>
                      <span className={`shrink-0 text-[10px] ${mutedText}`}>
                        {formatRelativeTimeVi(item.lastMessageAt ?? item.updatedAt)}
                      </span>
                    </div>
                    <p className="mt-0.5 line-clamp-1 text-xs font-medium">
                      {item.title || 'Khách hàng yêu cầu tư vấn trực tiếp'}
                    </p>
                    {item.escalationReason ? (
                      <p className={`mt-0.5 line-clamp-1 text-[10.5px] ${mutedText}`}>
                        Lý do: {item.escalationReason}
                      </p>
                    ) : null}
                  </button>

                  {permissions.canHandover ? (
                    <div className="mt-2 flex items-center justify-end gap-1.5">
                      <button
                        type="button"
                        data-testid={`quick-takeover-btn-${item.id}`}
                        disabled={isBusy}
                        onClick={() => onQuickTakeover(item.id)}
                        className="rounded-full bg-[#1C1410] px-3 py-1 text-[10px] font-semibold uppercase tracking-[0.12em] text-[#EBCF8F] transition-colors hover:bg-[#B08A4A] hover:text-[#16100C] disabled:opacity-50"
                      >
                        {isBusy ? 'Đang tiếp quản...' : 'Tiếp quản ngay'}
                      </button>
                    </div>
                  ) : null}
                </div>
              );
            })}
            </div>
            {visibleEscalated.length > escalatedPag.pageSize ? (
              <div className="overflow-hidden rounded-xl border border-[#B08A4A]/20">
                <PaginationBar
                  page={escalatedPag.page}
                  pageSize={escalatedPag.pageSize}
                  totalItems={escalatedPag.totalItems}
                  onPageChange={escalatedPag.setPage}
                  onPageSizeChange={escalatedPag.setPageSize}
                  pageSizeOptions={escalatedPag.pageSizeOptions}
                  itemLabel="phiên chờ"
                  compact
                />
              </div>
            ) : null}
          </div>
        ) : (
          <p className={`mt-1.5 text-[11px] ${mutedText}`}>
            Không có phiên nào đang chờ bàn giao. Socket <code>admin:chat-queue</code>{' '}
            đang lắng nghe sự kiện thời gian thực.
          </p>
        )}
      </div>

      {/* Multi-Channel & Quality Filters */}
      <div className="space-y-2.5 border-b border-[#B08A4A]/20 p-3.5">
        {/* Channel Selector Pills (ORDER_STAFF auto-locked strictly to STOREFRONT) */}
        <div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-[10px] font-semibold uppercase tracking-[0.14em] text-[#B08A4A]">
              Kênh hội thoại
            </span>
            {permissions.lockedToStorefrontOnly ? (
              <span
                data-testid="channel-lock-storefront-badge"
                className="rounded-full border border-[#B08A4A]/45 bg-[#B08A4A]/15 px-2 py-0.5 font-mono text-[9.5px] font-semibold text-[#8A672C]"
              >
                🔒 Khóa STOREFRONT (RBAC)
              </span>
            ) : null}
          </div>

          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {!permissions.lockedToStorefrontOnly ? (
              <button
                type="button"
                data-testid="filter-channel-ALL"
                onClick={() => onFiltersChange({ channel: 'ALL' })}
                className={`rounded-full border px-2.5 py-1 text-[10.5px] font-medium transition-colors ${
                  filters.channel === 'ALL'
                    ? 'border-[#1C1410] bg-[#1C1410] text-[#EBCF8F]'
                    : darkMode
                      ? 'border-[#B08A4A]/28 bg-[#231912] text-[#EBD9B4]'
                      : 'border-[#B08A4A]/30 bg-[#FBF7EF] text-[#5C4B41]'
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
                className={`rounded-full border px-2.5 py-1 text-[10.5px] font-medium transition-colors ${
                  filters.channel === ch || permissions.lockedToStorefrontOnly
                    ? 'border-[#1C1410] bg-[#1C1410] text-[#EBCF8F]'
                    : darkMode
                      ? 'border-[#B08A4A]/28 bg-[#231912] text-[#EBD9B4] hover:border-[#EBCF8F]/60'
                      : 'border-[#B08A4A]/30 bg-[#FBF7EF] text-[#5C4B41] hover:border-[#8A672C]'
                }`}
              >
                {CHAT_CHANNEL_SHORT_VI[ch]}
              </button>
            ))}
          </div>
        </div>

        {/* Search Input */}
        <input
          type="search"
          data-testid="chatbot-search-input"
          value={filters.search}
          onChange={(e) => onFiltersChange({ search: e.target.value })}
          placeholder="Tìm mã phiên, tiêu đề, nội dung..."
          className={`w-full rounded-xl border px-3 py-2 text-xs outline-none transition-colors ${inputCls}`}
        />

        {/* Quick Triage Filter Chips (RAG MISS, CSAT DOWN, Security Flags) */}
        <div className="flex flex-wrap gap-1.5">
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
            className={`rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold transition-colors ${
              filters.ragStatus === ChatRagStatus.MISS
                ? 'border-amber-500 bg-amber-500 text-[#16100C]'
                : darkMode
                  ? 'border-amber-400/35 bg-amber-950/40 text-amber-200'
                  : 'border-amber-500/40 bg-amber-50 text-amber-800'
            }`}
          >
            RAG MISS
          </button>

          <button
            type="button"
            data-testid="quick-filter-rag-hit"
            onClick={() =>
              onFiltersChange({
                ragStatus:
                  filters.ragStatus === ChatRagStatus.HIT
                    ? 'ALL'
                    : ChatRagStatus.HIT,
              })
            }
            className={`rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold transition-colors ${
              filters.ragStatus === ChatRagStatus.HIT
                ? 'border-emerald-500 bg-emerald-600 text-white'
                : darkMode
                  ? 'border-emerald-400/35 bg-emerald-950/40 text-emerald-200'
                  : 'border-emerald-600/35 bg-emerald-50 text-emerald-800'
            }`}
          >
            RAG HIT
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
            className={`rounded-full border px-2.5 py-0.5 text-[10px] font-semibold transition-colors ${
              filters.csat === ChatFeedbackRating.DOWN
                ? 'border-rose-500 bg-rose-600 text-white'
                : darkMode
                  ? 'border-rose-400/35 bg-rose-950/40 text-rose-200'
                  : 'border-rose-500/40 bg-rose-50 text-rose-800'
            }`}
          >
            👎 CSAT Kém
          </button>

          <button
            type="button"
            data-testid="quick-filter-csat-up"
            onClick={() =>
              onFiltersChange({
                csat:
                  filters.csat === ChatFeedbackRating.UP
                    ? 'ALL'
                    : ChatFeedbackRating.UP,
              })
            }
            className={`rounded-full border px-2.5 py-0.5 text-[10px] font-semibold transition-colors ${
              filters.csat === ChatFeedbackRating.UP
                ? 'border-emerald-500 bg-emerald-600 text-white'
                : darkMode
                  ? 'border-emerald-400/35 bg-emerald-950/40 text-emerald-200'
                  : 'border-emerald-600/35 bg-emerald-50 text-emerald-800'
            }`}
          >
            👍 CSAT Tốt
          </button>

          <button
            type="button"
            data-testid="quick-filter-security"
            onClick={() =>
              onFiltersChange({ hasSecurityFlags: !filters.hasSecurityFlags })
            }
            className={`rounded-full border px-2.5 py-0.5 text-[10px] font-semibold transition-colors ${
              filters.hasSecurityFlags
                ? 'border-red-500 bg-red-600 text-white'
                : darkMode
                  ? 'border-red-400/35 bg-red-950/40 text-red-200'
                  : 'border-red-500/40 bg-red-50 text-red-800'
            }`}
          >
            ⚠ Cờ bảo mật
          </button>
        </div>

        {/* Advanced Compact Grid: Status, Intent, Model, Latency */}
        <div className="grid grid-cols-2 gap-2">
          <select
            aria-label="Lọc trạng thái phiên"
            data-testid="filter-status-select"
            value={filters.status}
            onChange={(e) =>
              onFiltersChange({
                status: e.target.value as 'ALL' | ChatSessionStatus,
              })
            }
            className={`rounded-xl border px-2.5 py-1.5 text-[11px] outline-none ${inputCls}`}
          >
            <option value="ALL">Mọi trạng thái</option>
            {Object.values(ChatSessionStatus).map((st) => (
              <option key={st} value={st}>
                {CHAT_STATUS_LABELS_VI[st]}
              </option>
            ))}
          </select>

          <input
            type="text"
            aria-label="Lọc ý định (Intent)"
            value={filters.intent}
            onChange={(e) => onFiltersChange({ intent: e.target.value })}
            placeholder="Intent (vd: sizing, rma...)"
            className={`rounded-xl border px-2.5 py-1.5 text-[11px] outline-none ${inputCls}`}
          />

          <input
            type="text"
            aria-label="Lọc mô hình AI"
            value={filters.model}
            onChange={(e) => onFiltersChange({ model: e.target.value })}
            placeholder="Model (vd: qwen3.5:4b)"
            className={`rounded-xl border px-2.5 py-1.5 text-[11px] outline-none ${inputCls}`}
          />

          <input
            type="number"
            min={0}
            step={100}
            aria-label="Độ trễ tối thiểu (ms)"
            value={filters.minLatencyMs}
            onChange={(e) => onFiltersChange({ minLatencyMs: e.target.value })}
            placeholder="Trễ >= ms (vd: 1500)"
            className={`rounded-xl border px-2.5 py-1.5 text-[11px] outline-none ${inputCls}`}
          />
        </div>

        {hasActiveFilter ? (
          <div className="flex items-center justify-between text-[11px]">
            <span className={mutedText}>
              Hiển thị {visibleSessions.length} / {totalCount} phiên
            </span>
            <button
              type="button"
              onClick={onResetFilters}
              className="font-medium text-[#B08A4A] hover:underline"
            >
              Xóa bộ lọc
            </button>
          </div>
        ) : (
          <p className={`text-[11px] ${mutedText}`}>
            Tổng {totalCount} phiên phù hợp quyền truy cập
          </p>
        )}
      </div>

      {/* Scrollable Session Cards */}
      <div className="adm-sidebar-scroll max-h-[620px] flex-1 divide-y divide-[#B08A4A]/15 overflow-y-auto">
        {loading && visibleSessions.length === 0 ? (
          <div className="p-6 text-center text-xs text-[#7A6A5B]">
            Đang tải danh sách phiên hội thoại...
          </div>
        ) : visibleSessions.length === 0 ? (
          <div className="p-6 text-center text-xs text-[#7A6A5B]">
            Chưa có phiên nào khớp bộ lọc hiện tại.
          </div>
        ) : (
          visibleSessions.map((session, idx) => {
            const isSelected = session.id === selectedSessionId;
            return (
              <button
                key={session.id}
                type="button"
                data-testid={`session-list-item-${session.id}`}
                onClick={() => onSelectSession(session.id)}
                style={{ '--row-idx': idx } as React.CSSProperties}
                className={`telemetry-anim telemetry-row-stagger block w-full px-3.5 py-3 text-left transition-colors ${
                  isSelected
                    ? darkMode
                      ? 'bg-[#2A1E17] ring-1 ring-inset ring-[#EBCF8F]/45'
                      : 'bg-[#F4EBDA]/80 ring-1 ring-inset ring-[#B08A4A]/45'
                    : darkMode
                      ? 'hover:bg-[#231912]'
                      : 'hover:bg-[#FBF7EF]'
                }`}
              >
                <div className="flex items-center justify-between gap-1.5">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span
                      className={`shrink-0 rounded-full border px-1.5 py-0.5 font-mono text-[9px] font-semibold ${getChannelBadgeClasses(session.channel, darkMode)}`}
                    >
                      {CHAT_CHANNEL_SHORT_VI[session.channel]}
                    </span>
                    <span className="truncate font-mono text-[10.5px] font-medium text-[#B08A4A]">
                      {session.sessionCode}
                    </span>
                  </div>
                  <span className={`shrink-0 text-[10px] ${mutedText}`}>
                    {formatRelativeTimeVi(
                      session.lastMessageAt ?? session.updatedAt,
                    )}
                  </span>
                </div>

                <p className="mt-1 line-clamp-1 text-xs font-semibold">
                  {session.title || 'Phiên trò chuyện mới'}
                </p>

                {session.lastMessagePreview ? (
                  <p className={`mt-0.5 line-clamp-1 text-[11px] ${mutedText}`}>
                    {session.lastMessagePreview}
                  </p>
                ) : null}

                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  <span
                    className={`rounded-full border px-2 py-0.5 text-[9.5px] font-medium ${getStatusBadgeClasses(session.status, darkMode)}`}
                  >
                    {CHAT_STATUS_LABELS_VI[session.status]}
                  </span>

                  {session.aiMuted ? (
                    <span className="rounded-full bg-emerald-600/20 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-emerald-600">
                      AI MUTED
                    </span>
                  ) : null}

                  {session.ragMissCount > 0 ? (
                    <span className="rounded-full bg-amber-500/20 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-amber-600">
                      MISS:{session.ragMissCount}
                    </span>
                  ) : session.ragHitCount > 0 ? (
                    <span className="rounded-full bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-emerald-600">
                      HIT:{session.ragHitCount}
                    </span>
                  ) : null}

                  {session.csatDownCount > 0 ? (
                    <span className="rounded-full bg-rose-500/20 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-rose-600">
                      👎 {session.csatDownCount}
                    </span>
                  ) : null}

                  {session.csatUpCount > 0 ? (
                    <span className="rounded-full bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-emerald-600">
                      👍 {session.csatUpCount}
                    </span>
                  ) : null}

                  {session.hasSecurityFlags ? (
                    <span className="rounded-full bg-red-600/20 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-red-600">
                      ⚠ INJ
                    </span>
                  ) : null}
                </div>
              </button>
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
        itemLabel="phiên"
        loading={loading}
        compact
        className="rounded-b-2xl"
      />
    </aside>
  );
}
