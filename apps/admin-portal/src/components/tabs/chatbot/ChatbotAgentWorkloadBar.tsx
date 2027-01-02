'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChatAgentPresenceStatus,
  DEFAULT_AGENT_WIP_CAP,
  Role,
  formatRoleLabelVi,
  type ChatAgentRosterSummaryDto,
  type ChatAgentWorkloadDto,
} from '@atelier/contracts';
import { usePagination } from '@/hooks/usePagination';
import { PaginationBar } from '@/components/PaginationBar';
import {
  AGENT_WIP_CAP_PRESETS,
  CHAT_AGENT_CHANNEL_SCOPE_LABELS_VI,
  CHAT_AGENT_PRESENCE_DESCRIPTIONS_VI,
  CHAT_AGENT_PRESENCE_LABELS_VI,
  formatRelativeTimeVi,
  getAgentPresenceBadgeClasses,
  getAgentWipLoadTone,
} from './chatbot-utils';

type RosterSortKey = 'available_desc' | 'wip_desc' | 'assigned_recent';

export interface ChatbotAgentRosterPanelProps {
  roster: ChatAgentRosterSummaryDto | null;
  rosterLoading: boolean;
  currentAdminId: string | null;
  darkMode: boolean;
  onRefreshWorkload: () => void;
  className?: string;
}

export interface ChatbotAgentWorkloadBarProps {
  roster: ChatAgentRosterSummaryDto | null;
  rosterLoading: boolean;
  currentAdminId: string | null;
  myPresenceStatus: ChatAgentPresenceStatus;
  myWipCap: number;
  presenceUpdating: boolean;
  claimingNext: boolean;
  wipCapLockedByServer: boolean;
  rosterOpen: boolean;
  darkMode: boolean;
  compact?: boolean;
  mode?: 'full' | 'presence-only' | 'actions-only';
  pendingQueueCount?: number;
  renderRosterPanel?: boolean;
  onToggleRoster: () => void;
  onUpdatePresence: (
    status: ChatAgentPresenceStatus,
    wipCap: number,
  ) => void;
  onClaimNextPriority: () => void;
  onRefreshWorkload: () => void;
}

const PRESENCE_ORDER: readonly ChatAgentPresenceStatus[] = [
  ChatAgentPresenceStatus.ONLINE,
  ChatAgentPresenceStatus.AWAY,
  ChatAgentPresenceStatus.OFFLINE,
];

export function ChatbotAgentRosterPanel({
  roster,
  rosterLoading,
  currentAdminId,
  darkMode,
  onRefreshWorkload,
  className = '',
}: ChatbotAgentRosterPanelProps) {
  const [statusFilter, setStatusFilter] = useState<
    'ALL' | ChatAgentPresenceStatus
  >('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [sortBy, setSortBy] = useState<RosterSortKey>('available_desc');

  const subtleBox = darkMode
    ? 'border-white/10 bg-[#202227] text-[#F4F4F5]'
    : 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]';
  const inputCls = darkMode
    ? 'border-white/10 bg-[#17181C] text-[#F4F4F5] placeholder:text-zinc-400/60 focus:border-white/20'
    : 'border-[var(--adm-border)] bg-white text-[var(--adm-text)] placeholder:text-[var(--adm-text-muted)]/70 focus:border-[var(--adm-border-strong)]';
    const mutedText = darkMode ? 'text-[#A1A1AA]' : 'text-[var(--adm-text-muted)]';

  const agents = useMemo<readonly ChatAgentWorkloadDto[]>(
    () => roster?.agents ?? [],
    [roster?.agents],
  );

  const totalOnlineAgents = roster?.totalOnlineAgents ?? 0;
  const totalAwayAgents = roster?.totalAwayAgents ?? 0;
  const totalActiveWip = roster?.totalActiveWip ?? 0;
  const totalWipCapacity = roster?.totalWipCapacity ?? 0;
  const totalAvailableSlots = roster?.totalAvailableSlots ?? 0;

  const filteredAgents = useMemo<ChatAgentWorkloadDto[]>(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = agents.filter((agent) => {
      if (statusFilter !== 'ALL' && agent.status !== statusFilter) {
        return false;
      }
      if (!q) return true;
      const roleLabelVi = agent.role
        ? formatRoleLabelVi(agent.role as Role)
        : '';
      const haystack = [
        agent.agentName,
        agent.agentEmail ?? '',
        roleLabelVi,
        agent.role ?? '',
        agent.agentId,
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });

    const sorted = [...list];
    sorted.sort((a, b) => {
      if (sortBy === 'wip_desc') {
        if (b.activeWipCount !== a.activeWipCount) {
          return b.activeWipCount - a.activeWipCount;
        }
        return a.availableSlots - b.availableSlots;
      }
      if (sortBy === 'assigned_recent') {
        const tsA = a.lastAssignedAt ? Date.parse(a.lastAssignedAt) : 0;
        const tsB = b.lastAssignedAt ? Date.parse(b.lastAssignedAt) : 0;
        return (Number.isFinite(tsB) ? tsB : 0) - (Number.isFinite(tsA) ? tsA : 0);
      }
      const rank = (s: ChatAgentPresenceStatus) =>
        s === ChatAgentPresenceStatus.ONLINE
          ? 0
          : s === ChatAgentPresenceStatus.AWAY
            ? 1
            : 2;
      if (rank(a.status) !== rank(b.status)) {
        return rank(a.status) - rank(b.status);
      }
      if (b.availableSlots !== a.availableSlots) {
        return b.availableSlots - a.availableSlots;
      }
      return a.activeWipCount - b.activeWipCount;
    });

    return sorted;
  }, [agents, statusFilter, searchQuery, sortBy]);

  const rosterPag = usePagination(filteredAgents, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [statusFilter, searchQuery, sortBy],
  });

  return (
    <div
      data-testid="agent-team-roster-panel"
      className={`border-t border-[var(--adm-border)] px-4 py-3.5 ${className}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div>
          <h3 className="font-mono text-[11px] font-semibold uppercase tracking-[0.14em] text-[var(--adm-text-muted)]">
            Đội ngũ trực ca CSKH &amp; Phân bổ tải
          </h3>
          <p className={`mt-0.5 text-[11px] tabular-nums ${mutedText}`}>
            Trực tuyến: <strong>{totalOnlineAgents}</strong> · Tạm nghỉ:{' '}
            <strong>{totalAwayAgents}</strong> · Đang nhận:{' '}
            <strong>
              {totalActiveWip}/{totalWipCapacity}
            </strong>{' '}
            (còn <strong>{totalAvailableSlots}</strong> lượt trống)
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex flex-wrap items-center gap-1">
            {(['ALL', ...PRESENCE_ORDER] as const).map((st) => (
              <button
                key={st}
                type="button"
                onClick={() => setStatusFilter(st)}
                className={`whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10.5px] font-medium transition-colors ${
                  statusFilter === st
                    ? 'border-[var(--adm-text)] bg-[var(--adm-text)] text-[var(--adm-surface)]'
                    : darkMode
                      ? 'border-white/10 bg-[#202227] text-[#F4F4F5]'
                      : 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                }`}
              >
                {st === 'ALL' ? 'Tất cả' : CHAT_AGENT_PRESENCE_LABELS_VI[st]}
              </button>
            ))}
          </div>

          <input
            type="search"
            aria-label="Tìm chuyên viên CSKH"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Tìm tên / email chuyên viên..."
            className={`w-48 rounded-full border px-3 py-1 text-[11px] outline-none ${inputCls}`}
          />

          <select
            aria-label="Sắp xếp bảng tải đội ngũ CSKH"
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as RosterSortKey)}
            className={`rounded-full border px-2.5 py-1 text-[11px] outline-none ${inputCls}`}
          >
            <option value="available_desc">Còn trống nhiều nhất</option>
            <option value="wip_desc">Đang nhận nhiều nhất</option>
            <option value="assigned_recent">Phân bổ gần nhất</option>
          </select>

          <button
            type="button"
            disabled={rosterLoading}
            onClick={onRefreshWorkload}
            className="shrink-0 whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-2.5 py-1 text-[10.5px] font-medium text-[var(--adm-text-muted)] transition-colors hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)] disabled:opacity-50"
          >
            {rosterLoading ? 'Đang tải...' : 'Làm mới tải'}
          </button>
        </div>
      </div>

      <div className="mt-3 overflow-hidden rounded-xl border border-[var(--adm-border)]">
        {filteredAgents.length > 0 ? (
          <>
            <div className="w-full overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr
                    className={`border-b text-[10px] uppercase tracking-[0.12em] ${
                      darkMode
                        ? 'border-white/10 bg-[#202227] text-[#A1A1AA]'
                        : 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                    }`}
                  >
                    <th className="px-3 py-2 font-medium">Chuyên viên</th>
                    <th className="whitespace-nowrap px-2.5 py-2 font-medium">
                      Trạng thái
                    </th>
                    <th className="whitespace-nowrap px-2.5 py-2 font-medium">
                      Phạm vi kênh
                    </th>
                    <th className="whitespace-nowrap px-2.5 py-2 font-medium">
                      Đang nhận / Giới hạn
                    </th>
                    <th className="whitespace-nowrap px-2.5 py-2 text-center font-medium">
                      Còn trống
                    </th>
                    <th className="whitespace-nowrap px-2.5 py-2 font-medium">
                      Nhận ca gần nhất
                    </th>
                    <th className="whitespace-nowrap px-3 py-2 text-right font-medium">
                      Hoạt động cuối
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--adm-border)]">
                  {rosterPag.paginatedItems.map((agent) => {
                    const tone = getAgentWipLoadTone(
                      agent.activeWipCount,
                      agent.wipCap,
                    );
                    const pct = Math.min(
                      100,
                      Math.round(
                        (agent.activeWipCount / Math.max(1, agent.wipCap)) *
                          100,
                      ),
                    );
                    const isMe =
                      Boolean(currentAdminId) &&
                      agent.agentId === currentAdminId;
                    const displayIdentity = agent.agentEmail
                      ? `${agent.agentName} (${agent.agentEmail})`
                      : agent.agentName;
                    return (
                      <tr
                        key={agent.agentId}
                        className={
                          darkMode
                            ? 'hover:bg-[#272930]'
                            : 'hover:bg-[var(--adm-surface-subtle)]'
                        }
                      >
                        <td className="max-w-[220px] px-3 py-2">
                          <div className="flex items-center gap-1.5">
                            <span
                              title={displayIdentity}
                              className="truncate font-semibold"
                            >
                              {agent.agentName}
                            </span>
                            {isMe ? (
                              <span className="shrink-0 whitespace-nowrap rounded-full bg-[var(--adm-surface-subtle)] px-1.5 py-0.5 font-mono text-[9px] font-semibold text-[var(--adm-text-muted)]">
                                Bạn
                              </span>
                            ) : null}
                          </div>
                          {agent.agentEmail || agent.role ? (
                            <p
                              title={[
                                agent.agentEmail,
                                agent.role
                                  ? formatRoleLabelVi(agent.role as Role)
                                  : null,
                              ]
                                .filter(Boolean)
                                .join(' · ')}
                              className={`truncate text-[10.5px] ${mutedText}`}
                            >
                              {[
                                agent.agentEmail,
                                agent.role
                                  ? formatRoleLabelVi(agent.role as Role)
                                  : null,
                              ]
                                .filter(Boolean)
                                .join(' · ')}
                            </p>
                          ) : null}
                        </td>
                        <td className="whitespace-nowrap px-2.5 py-2">
                          <span
                            className={`inline-block whitespace-nowrap rounded-full border px-2 py-0.5 text-[10px] font-semibold ${getAgentPresenceBadgeClasses(agent.status, darkMode)}`}
                          >
                            {CHAT_AGENT_PRESENCE_LABELS_VI[agent.status]}
                          </span>
                        </td>
                        <td className="whitespace-nowrap px-2.5 py-2">
                          <span
                            className={`whitespace-nowrap rounded-full border px-2 py-0.5 font-mono text-[10px] ${
                              darkMode
                                ? 'border-white/10 bg-[#202227] text-[#F4F4F5]'
                                : 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                            }`}
                          >
                            {
                              CHAT_AGENT_CHANNEL_SCOPE_LABELS_VI[
                                agent.channelScope
                              ]
                            }
                          </span>
                        </td>
                        <td className="whitespace-nowrap px-2.5 py-2">
                          <div className="flex items-center gap-2">
                            <span
                              className={`adm-tabular whitespace-nowrap font-mono text-[11px] font-bold tabular-nums ${
                                tone === 'full'
                                  ? darkMode
                                    ? 'text-rose-300'
                                    : 'text-rose-600'
                                  : tone === 'warning'
                                    ? darkMode
                                      ? 'text-amber-300'
                                      : 'text-amber-600'
                                    : darkMode
                                      ? 'text-emerald-300'
                                      : 'text-emerald-600'
                              }`}
                            >
                              {agent.activeWipCount}/{agent.wipCap}
                            </span>
                            <div className="h-1.5 w-16 overflow-hidden rounded-full bg-[var(--adm-surface-subtle)]">
                              <div
                                style={{ width: `${pct}%` }}
                                className={`h-full rounded-full ${
                                  tone === 'full'
                                    ? 'bg-rose-600'
                                    : tone === 'warning'
                                      ? 'bg-amber-500'
                                      : 'bg-emerald-500'
                                }`}
                              />
                            </div>
                          </div>
                        </td>
                        <td className="adm-tabular whitespace-nowrap px-2.5 py-2 text-center font-mono text-[11px] font-semibold tabular-nums">
                          {agent.availableSlots}
                        </td>
                        <td
                          className={`whitespace-nowrap px-2.5 py-2 text-[11px] tabular-nums ${mutedText}`}
                        >
                          {formatRelativeTimeVi(agent.lastAssignedAt)}
                        </td>
                        <td
                          className={`whitespace-nowrap px-3 py-2 text-right text-[11px] tabular-nums ${mutedText}`}
                        >
                          {formatRelativeTimeVi(agent.lastHeartbeatAt)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <PaginationBar
              page={rosterPag.page}
              pageSize={rosterPag.pageSize}
              totalItems={rosterPag.totalItems}
              onPageChange={rosterPag.setPage}
              onPageSizeChange={rosterPag.setPageSize}
              pageSizeOptions={rosterPag.pageSizeOptions}
              itemLabel="chuyên viên"
              loading={rosterLoading}
              compact
            />
          </>
        ) : (
          <div className={`px-4 py-5 text-center text-xs ${subtleBox}`}>
            {rosterLoading
              ? 'Đang tải danh sách đội ngũ trực ca...'
              : 'Chưa có chuyên viên nào khớp bộ lọc hiện tại.'}
          </div>
        )}
      </div>
    </div>
  );
}

export function ChatbotAgentWorkloadBar({
  roster,
  rosterLoading,
  currentAdminId,
  myPresenceStatus,
  myWipCap,
  presenceUpdating,
  claimingNext,
  wipCapLockedByServer,
  rosterOpen,
  darkMode,
  compact = false,
  mode = 'full',
  pendingQueueCount = 0,
  renderRosterPanel = true,
  onToggleRoster,
  onUpdatePresence,
  onClaimNextPriority,
  onRefreshWorkload,
}: ChatbotAgentWorkloadBarProps) {
  const [presencePopoverOpen, setPresencePopoverOpen] = useState(false);
  const presencePopoverRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!presencePopoverOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (
        presencePopoverRef.current &&
        !presencePopoverRef.current.contains(event.target as Node)
      ) {
        setPresencePopoverOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setPresencePopoverOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [presencePopoverOpen]);

  const surface = darkMode
    ? 'border-[#222631] bg-[#13161C] text-[#F9FAFB]'
    : 'border-[#EAECF0] bg-white text-[#111827]';
  const subtleBox = darkMode
    ? 'border-[#323846] bg-[#1C2029] text-[#F9FAFB]'
    : 'border-[#EAECF0] bg-[#F3F4F6] text-[#4B5563]';
  const inputCls = darkMode
    ? 'border-[#323846] bg-[#13161C] text-[#F9FAFB] placeholder:text-zinc-400/60 focus:border-white/25'
    : 'border-[#D0D5DD] bg-white text-[#111827] placeholder:text-[#9CA3AF] focus:border-[#2563EB]';
  const mutedText = darkMode ? 'text-[#9CA3AF]' : 'text-[#4B5563]';

  const agents = useMemo<readonly ChatAgentWorkloadDto[]>(
    () => roster?.agents ?? [],
    [roster?.agents],
  );

  const myWorkload = useMemo<ChatAgentWorkloadDto | null>(() => {
    if (!currentAdminId) return null;
    return agents.find((a) => a.agentId === currentAdminId) ?? null;
  }, [agents, currentAdminId]);

  const myActiveWip = myWorkload?.activeWipCount ?? 0;
  const effectiveWipCap = Math.max(
    1,
    myWipCap || myWorkload?.wipCap || roster?.defaultWipCap || DEFAULT_AGENT_WIP_CAP,
  );
  const wipTone = getAgentWipLoadTone(myActiveWip, effectiveWipCap);
  const isAtWipCap = myActiveWip >= effectiveWipCap;
  const isClaimButtonDisabled =
    claimingNext || (wipCapLockedByServer && isAtWipCap);

  const wipCapChoices = useMemo<readonly number[]>(() => {
    const merged = new Set<number>(AGENT_WIP_CAP_PRESETS);
    merged.add(effectiveWipCap);
    return Array.from(merged).sort((a, b) => a - b);
  }, [effectiveWipCap]);

  const totalOnlineAgents = roster?.totalOnlineAgents ?? 0;
  const totalAwayAgents = roster?.totalAwayAgents ?? 0;
  const totalAvailableSlots = roster?.totalAvailableSlots ?? 0;
  const rosterBadgeCount = agents.length > 0 ? agents.length : totalOnlineAgents;

  const presencePillLabel =
    myPresenceStatus === ChatAgentPresenceStatus.ONLINE
      ? `Đang trực tuyến · ${myActiveWip}/${effectiveWipCap} cuộc trò chuyện`
      : myPresenceStatus === ChatAgentPresenceStatus.AWAY
        ? `Tạm nghỉ · ${myActiveWip}/${effectiveWipCap} cuộc trò chuyện`
        : `Ngoại tuyến · ${myActiveWip}/${effectiveWipCap} cuộc trò chuyện`;

  const presencePillToneCls =
    myPresenceStatus === ChatAgentPresenceStatus.ONLINE
      ? darkMode
        ? 'border-emerald-500/30 bg-emerald-500/16 text-[#34D399]'
        : 'border-emerald-500/25 bg-emerald-500/12 text-[#059669]'
      : myPresenceStatus === ChatAgentPresenceStatus.AWAY
        ? darkMode
          ? 'border-amber-400/35 bg-amber-500/16 text-amber-300'
          : 'border-amber-500/30 bg-amber-50 text-amber-700'
        : darkMode
          ? 'border-[#323846] bg-[#1C2029] text-[#D1D5DB]'
          : 'border-[#D0D5DD] bg-[#F3F4F6] text-[#4B5563]';

  const presenceDotCls =
    myPresenceStatus === ChatAgentPresenceStatus.ONLINE
      ? 'bg-[#10B981] shadow-[0_0_0_3px_rgba(16,185,129,0.2)]'
      : myPresenceStatus === ChatAgentPresenceStatus.AWAY
        ? 'bg-amber-500 shadow-[0_0_0_3px_rgba(245,158,11,0.2)]'
        : 'bg-zinc-400';

  const presenceSelector = (
    <div
      role="group"
      aria-label="Chọn trạng thái trực tuyến CSKH"
      data-testid="agent-presence-selector"
      className={`grid grid-cols-3 gap-1 rounded-xl border p-1 ${subtleBox}`}
    >
      {PRESENCE_ORDER.map((status) => {
        const isActive = myPresenceStatus === status;
        const dotClass =
          status === ChatAgentPresenceStatus.ONLINE
            ? 'bg-emerald-500'
            : status === ChatAgentPresenceStatus.AWAY
              ? 'bg-amber-500'
              : 'bg-zinc-400';
        const activeCls =
          status === ChatAgentPresenceStatus.ONLINE
            ? 'bg-[#10B981] text-white shadow-2xs'
            : status === ChatAgentPresenceStatus.AWAY
              ? 'bg-amber-500 text-white shadow-2xs'
              : darkMode
                ? 'bg-white text-[#111827] shadow-2xs'
                : 'bg-[#18181B] text-white shadow-2xs';
        return (
          <button
            key={status}
            type="button"
            data-testid={`agent-presence-btn-${status}`}
            title={`${CHAT_AGENT_PRESENCE_LABELS_VI[status]} — ${CHAT_AGENT_PRESENCE_DESCRIPTIONS_VI[status]}`}
            aria-pressed={isActive}
            disabled={presenceUpdating}
            onClick={() => onUpdatePresence(status, effectiveWipCap)}
            className={`inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-[11.5px] font-semibold transition-colors disabled:opacity-55 ${
              isActive
                ? activeCls
                : darkMode
                  ? 'text-[#D1D5DB] hover:bg-[#222631]'
                  : 'text-[#4B5563] hover:bg-white'
            }`}
          >
            <span
              aria-hidden="true"
              className={`h-1.5 w-1.5 rounded-full ${
                isActive && !(darkMode && status === ChatAgentPresenceStatus.OFFLINE)
                  ? 'bg-white'
                  : dotClass
              }`}
            />
            <span>{CHAT_AGENT_PRESENCE_LABELS_VI[status]}</span>
          </button>
        );
      })}
    </div>
  );

  const wipCapControl = (
    <label className="flex items-center justify-between gap-2 text-[12px]">
      <span className={`font-medium ${mutedText}`}>
        Số cuộc trò chuyện tối đa:
      </span>
      <select
        aria-label="Chọn giới hạn ca đồng thời"
        data-testid="agent-wip-cap-select"
        value={effectiveWipCap}
        disabled={presenceUpdating}
        onChange={(e) => {
          const nextCap = Number(e.target.value);
          if (Number.isFinite(nextCap) && nextCap >= 1) {
            onUpdatePresence(myPresenceStatus, nextCap);
          }
        }}
        className={`adm-tabular rounded-lg border px-2.5 py-1 font-mono text-[11.5px] font-semibold tabular-nums outline-none transition-colors disabled:opacity-55 ${inputCls}`}
      >
        {wipCapChoices.map((cap) => (
          <option key={cap} value={cap}>
            {cap} ca
          </option>
        ))}
      </select>
    </label>
  );

  const presencePopoverPill = (
    <div ref={presencePopoverRef} className="relative">
      <button
        type="button"
        data-testid="agent-my-wip-gauge"
        aria-expanded={presencePopoverOpen}
        aria-haspopup="dialog"
        title="Bấm để đổi trạng thái nhận ca & giới hạn cuộc trò chuyện đồng thời"
        onClick={() => setPresencePopoverOpen((prev) => !prev)}
        className={`adm-tabular inline-flex cursor-pointer items-center gap-2 whitespace-nowrap rounded-full border px-3 py-1 text-[12.5px] font-semibold tabular-nums transition-colors ${presencePillToneCls}`}
      >
        <span aria-hidden="true" className={`h-2 w-2 rounded-full ${presenceDotCls}`} />
        <span>{presencePillLabel}</span>
        {wipTone === 'full' ? (
          <span className="rounded-full bg-rose-500/15 px-1.5 py-0.2 text-[10.5px] font-bold text-rose-600 dark:text-rose-300">
            Đầy
          </span>
        ) : null}
        <span aria-hidden="true" className="text-[10px] opacity-75">
          ▾
        </span>
      </button>

      {presencePopoverOpen ? (
        <div
          role="dialog"
          aria-label="Trạng thái trực ca CSKH"
          data-testid="agent-presence-popover"
          className={`absolute left-0 z-40 mt-2 w-[308px] space-y-3 rounded-2xl border p-3.5 shadow-xl ${surface}`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] font-semibold">Trạng thái nhận khách</span>
            <span className={`text-[11px] tabular-nums ${mutedText}`}>
              {totalOnlineAgents} trực · còn {totalAvailableSlots} lượt trống
            </span>
          </div>
          {presenceSelector}
          {wipCapControl}
        </div>
      ) : null}
    </div>
  );

  const claimLabel = claimingNext
    ? 'Đang nhận khách...'
    : isAtWipCap && wipCapLockedByServer
      ? `⚡ Đầy (${myActiveWip}/${effectiveWipCap})`
      : pendingQueueCount > 0
        ? `⚡ Nhận khách đang chờ (${pendingQueueCount})`
        : '⚡ Nhận khách đang chờ';

  const claimButton = (
    <button
      type="button"
      data-testid="claim-next-priority-btn"
      disabled={isClaimButtonDisabled}
      title={
        isAtWipCap
          ? `Bạn đã đạt giới hạn ca (${myActiveWip}/${effectiveWipCap}). Vui lòng hoàn tất bớt cuộc trò chuyện trước khi nhận thêm.`
          : 'Tự động nhận khách đang chờ ưu tiên cao nhất trong hàng đợi'
      }
      onClick={onClaimNextPriority}
      className={`inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-[11px] px-3.5 py-1.5 text-[12.5px] font-semibold transition-opacity disabled:cursor-not-allowed disabled:opacity-55 ${
        isAtWipCap && wipCapLockedByServer
          ? darkMode
            ? 'border border-rose-400/60 bg-rose-950/80 text-rose-200'
            : 'border border-rose-500/50 bg-rose-50 text-rose-700'
          : darkMode
            ? 'bg-white text-[#111827] hover:opacity-90'
            : 'bg-[#18181B] text-white hover:opacity-90'
      }`}
    >
      <span>{claimLabel}</span>
    </button>
  );

  const rosterToggleButton = (
    <button
      type="button"
      data-testid="agent-team-roster-toggle"
      aria-expanded={rosterOpen}
      title={`${totalOnlineAgents} trực tuyến · ${totalAwayAgents} tạm nghỉ · Còn ${totalAvailableSlots} lượt trống`}
      onClick={onToggleRoster}
      className={`adm-tabular inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-[10px] border px-3 py-1.5 text-[12.5px] font-semibold tabular-nums transition-colors ${
        rosterOpen
          ? darkMode
            ? 'border-white bg-white text-[#111827]'
            : 'border-[#18181B] bg-[#18181B] text-white'
          : darkMode
            ? 'border-[#323846] bg-[#13161C] text-[#F9FAFB] hover:bg-[#1A1E26]'
            : 'border-[#D0D5DD] bg-white text-[#111827] hover:bg-[#F5F7FA]'
      }`}
    >
      <span>👥 Đội ngũ ({rosterBadgeCount})</span>
    </button>
  );

  if (mode === 'presence-only') {
    return (
      <div
        data-testid="agent-workload-control-bar"
        aria-label="Trạng thái trực tuyến CSKH"
        className="inline-flex items-center"
      >
        {presencePopoverPill}
      </div>
    );
  }

  if (mode === 'actions-only') {
    return (
      <div className="inline-flex flex-wrap items-center gap-2">
        {claimButton}
        {rosterToggleButton}
      </div>
    );
  }

  if (compact) {
    return (
      <div
        data-testid="agent-workload-control-bar"
        aria-label="Điều phối tải CSKH, trạng thái trực tuyến và nhận khách đang chờ"
        className="flex flex-wrap items-center gap-2"
      >
        {presencePopoverPill}
        {claimButton}
        {rosterToggleButton}

        {renderRosterPanel && rosterOpen ? (
          <div className="w-full">
            <ChatbotAgentRosterPanel
              roster={roster}
              rosterLoading={rosterLoading}
              currentAdminId={currentAdminId}
              darkMode={darkMode}
              onRefreshWorkload={onRefreshWorkload}
              className="mt-2 rounded-xl border border-[var(--adm-border)]"
            />
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <section
      data-testid="agent-workload-control-bar"
      aria-label="Điều phối tải CSKH, trạng thái trực tuyến và nhận khách đang chờ"
      className={`rounded-2xl border shadow-2xs ${surface}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2.5">
          {presencePopoverPill}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {claimButton}
          {rosterToggleButton}
        </div>
      </div>

      {renderRosterPanel && rosterOpen ? (
        <ChatbotAgentRosterPanel
          roster={roster}
          rosterLoading={rosterLoading}
          currentAdminId={currentAdminId}
          darkMode={darkMode}
          onRefreshWorkload={onRefreshWorkload}
        />
      ) : null}
    </section>
  );
}
