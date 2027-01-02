'use client';

import { useMemo } from 'react';
import {
  ChatChannel,
  type ChatAgentRosterSummaryDto,
  type ChatbotAnalyticsSummaryDto,
} from '@atelier/contracts';
import {
  AnimatedTelemetryNumber,
  LiveDonutBreakdownChart,
  LiveKpiSparkCard,
  LiveStreamProgressBar,
} from '@atelier/motion-kit';
import { usePagination } from '@/hooks/usePagination';
import { PaginationBar } from '@/components/PaginationBar';
import {
  CHAT_CHANNEL_SHORT_VI,
  formatRelativeTimeVi,
  type ChatbotPermissions,
} from './chatbot-utils';

export interface ChatbotKpiDashboardProps {
  analytics: ChatbotAnalyticsSummaryDto | null;
  roster?: ChatAgentRosterSummaryDto | null;
  loading: boolean;
  darkMode: boolean;
  permissions: ChatbotPermissions;
  periodDays: number;
  onPeriodDaysChange: (days: number) => void;
  onJumpToSession: (sessionId: string, messageId?: string | null) => void;
  onQuickFilterRagMiss: () => void;
  onQuickFilterWaitingEvidence?: () => void;
  onQuickFilterAutoResolved?: () => void;
  onQuickFilterSlaBreached?: () => void;
  onQuickFilterSlaWarning?: () => void;
  onToggleTeamWorkloadPanel?: () => void;
}

export function ChatbotKpiDashboard({
  analytics,
  roster = null,
  loading,
  darkMode,
  permissions,
  periodDays,
  onPeriodDaysChange,
  onJumpToSession,
  onQuickFilterRagMiss,
  onQuickFilterWaitingEvidence,
  onQuickFilterAutoResolved,
  onQuickFilterSlaBreached,
  onQuickFilterSlaWarning,
  onToggleTeamWorkloadPanel,
}: ChatbotKpiDashboardProps) {
  const surfaceCard = darkMode
    ? 'border-white/10 bg-[#17181C] text-[#F4F4F5]'
    : 'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text)]';
  const subtleBox = darkMode
    ? 'border-white/10 bg-[#202227] text-[#F4F4F5]'
    : 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]';
    const mutedText = darkMode ? 'text-[#A1A1AA]' : 'text-[var(--adm-text-muted)]';

  const visibleChannels = (analytics?.byChannel ?? []).filter((item) =>
    permissions.allowedChannels.includes(item.channel),
  );

  const ragMissQueries = useMemo(
    () => analytics?.topRagMissQueries ?? [],
    [analytics],
  );
  const ragMissPag = usePagination(ragMissQueries, {
    defaultPageSize: 10,
    pageSizeOptions: [5, 10, 20, 50],
    resetDeps: [periodDays],
  });

  const donutSegments = visibleChannels.map((ch) => ({
    id: ch.channel,
    label: CHAT_CHANNEL_SHORT_VI[ch.channel],
    value: ch.sessions,
    color:
      ch.channel === ChatChannel.STOREFRONT
        ? '#111111'
        : ch.channel === ChatChannel.ADMIN_MCP
 ? '#15803D'
 : '#5E6AD2',
  }));

  const teamActiveWip =
    roster?.totalActiveWip ?? analytics?.totalAgentWipActive ?? 0;
  const teamWipCap =
    roster?.totalWipCapacity ?? analytics?.totalAgentWipCapacity ?? 0;
  const teamOnlineAgents =
    roster?.totalOnlineAgents ?? analytics?.totalOnlineAgents ?? 0;
  const slaWarningCount = analytics?.slaWarningSessions ?? 0;
  const autoClosedInactiveCount = analytics?.autoClosedInactiveSessions ?? 0;

  return (
    <section
      data-testid="chatbot-kpi-dashboard"
      className="space-y-4"
      aria-label="Bảng KPI & Chuyển đổi Chatbot AI"
    >
      {/* Header + Period Selector */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="ledger-eyebrow text-[var(--adm-text-muted)]">
            CHỈ SỐ HIỆU SUẤT &amp; ĐỘ PHỦ QUY CHẾ AI · {periodDays} NGÀY GẦN NHẤT
          </p>
          <p className={`mt-0.5 text-xs ${mutedText}`}>
            Đo lường tỷ lệ AI tự giải quyết, bàn giao nhân viên, chuyển đổi đơn
            hàng, mức độ hài lòng &amp; tốc độ phản hồi thực tế
          </p>
        </div>

        <div className="flex items-center gap-1.5">
          {[7, 30, 90].map((days) => (
            <button
              key={days}
              type="button"
              onClick={() => onPeriodDaysChange(days)}
              className={`rounded-full border px-3 py-1 font-mono text-[11px] font-medium transition-colors ${
                periodDays === days
                  ? 'border-[var(--adm-text)] bg-[var(--adm-text)] text-[var(--adm-surface)]'
                  : darkMode
                    ? 'border-white/10 bg-[#202227] text-[#F4F4F5] hover:border-white/20'
                    : 'border-[var(--adm-border)] bg-white text-[var(--adm-text-muted)] hover:border-[var(--adm-border-strong)]'
              }`}
            >
              {days} ngày
            </button>
          ))}
        </div>
      </div>

      {/* 5 Animated KPI Spark Cards */}
      <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-5">
        <LiveKpiSparkCard
          cardIndex={0}
          isDark={darkMode}
          title="Tỷ lệ AI tự xử lý"
          value={analytics?.deflectionRatePct ?? 0}
          valueFormat="percent"
          variant="radialGauge"
          radialGauge={{
            current: Math.round(analytics?.deflectionRatePct ?? 0),
            total: 100,
            centerText: `${Math.round(analytics?.deflectionRatePct ?? 0)}%`,
          }}
          footerLeft={`Tổng ${analytics?.totalSessions ?? 0} phiên`}
          footerRight={`${analytics?.resolvedSessions ?? 0} đã đóng`}
        />

        <LiveKpiSparkCard
          cardIndex={1}
          isDark={darkMode}
          title="Tỷ lệ chuyển nhân viên"
          value={analytics?.escalationRatePct ?? 0}
          valueFormat="percent"
          variant="sparkBars"
          sparkBars={{
            values: [
              Math.max(1, analytics?.activeSessions ?? 0),
              Math.max(1, analytics?.escalatedSessions ?? 0),
              Math.max(1, analytics?.agentHandlingSessions ?? 0),
            ],
            tone: 'gold',
          }}
          footerLeft={`${analytics?.escalatedSessions ?? 0} chờ tiếp quản`}
          footerRight={`${analytics?.agentHandlingSessions ?? 0} NV xử lý`}
        />

        <LiveKpiSparkCard
          cardIndex={2}
          isDark={darkMode}
          title="Chuyển đổi Chat → Đơn"
          value={analytics?.chatToOrderCvrPct ?? 0}
          valueFormat="percent"
          variant="laserCurve"
          laserCurve={{
            values: [
              0,
              Math.max(1, analytics?.attributedTryonJobsCount ?? 0),
              Math.max(1, analytics?.attributedOrdersCount ?? 0),
            ],
            tone: 'emerald',
          }}
          footerLeft={`${analytics?.attributedOrdersCount ?? 0} đơn gán nguồn`}
          footerRight={`${analytics?.attributedTryonJobsCount ?? 0} thử đồ AI`}
        />

        <LiveKpiSparkCard
          cardIndex={3}
          isDark={darkMode}
          title="Mức độ hài lòng (👍 / 👎)"
          value={analytics?.csatScorePct ?? 0}
          valueFormat="percent"
          variant="dualStreamBars"
          dualStreamBars={[
            {
              label: '👍 Tốt',
              value: analytics?.csatUpCount ?? 0,
              max: Math.max(
                1,
                (analytics?.csatUpCount ?? 0) + (analytics?.csatDownCount ?? 0),
              ),
              tone: 'emerald',
            },
            {
              label: '👎 Kém',
              value: analytics?.csatDownCount ?? 0,
              max: Math.max(
                1,
                (analytics?.csatUpCount ?? 0) + (analytics?.csatDownCount ?? 0),
              ),
              tone: 'crimson',
            },
          ]}
          footerLeft={`👍 ${analytics?.csatUpCount ?? 0}`}
          footerRight={`👎 ${analytics?.csatDownCount ?? 0}`}
        />

        <LiveKpiSparkCard
          cardIndex={4}
          isDark={darkMode}
          title="Tốc độ phản hồi & Khớp quy chế"
          value={analytics?.p50LatencyMs ?? 0}
          unitLabel="ms trung vị"
          variant="sparkBars"
          sparkBars={{
            values: [
              Math.max(1, Math.round((analytics?.p50LatencyMs ?? 0) / 10)),
              Math.max(1, Math.round((analytics?.p95LatencyMs ?? 0) / 10)),
              Math.max(1, Math.round(analytics?.ragHitRatePct ?? 0)),
            ],
            tone: 'gold',
          }}
          footerLeft={`95% dưới: ${analytics?.p95LatencyMs ?? 0}ms`}
          footerRight={`Khớp quy chế ${Math.round(analytics?.ragHitRatePct ?? 0)}%`}
        />
      </div>

      {/* SafeCSKH v2 + P2.7 Funnel & Ops Telemetry Strip */}
      <div
        data-testid="chatbot-funnel-counters"
        className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5"
      >
        <button
          type="button"
          data-testid="kpi-funnel-waiting-evidence"
          onClick={() => onQuickFilterWaitingEvidence?.()}
          className={`flex items-center justify-between gap-2.5 rounded-2xl border px-3.5 py-3 text-left shadow-sm transition-colors ${
            darkMode
              ? 'border-amber-400/35 bg-amber-950/30 text-[#F4F4F5] hover:border-amber-400/70'
              : 'border-amber-500/35 bg-amber-50/75 text-[var(--adm-text)] hover:border-amber-600/60'
          }`}
        >
          <div className="min-w-0">
            <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-amber-600 dark:text-amber-300">
              Chờ ảnh · Nhánh B
            </p>
            <p
              className={`mt-0.5 truncate text-[11px] ${mutedText}`}
              title="Phiên đang yêu cầu khách bổ sung ảnh biên lai / hàng lỗi rõ nét"
            >
              AI yêu cầu ảnh minh chứng rõ nét
            </p>
          </div>
          <span className="adm-tabular shrink-0 whitespace-nowrap rounded-xl border border-amber-500/40 bg-amber-500/15 px-2.5 py-1 font-mono text-base font-bold tabular-nums text-amber-700 dark:text-amber-200">
            {(analytics?.waitingEvidenceSessions ?? 0).toLocaleString('vi-VN')}
          </span>
        </button>

        <button
          type="button"
          data-testid="kpi-funnel-auto-resolved"
          onClick={() => onQuickFilterAutoResolved?.()}
          className={`flex items-center justify-between gap-2.5 rounded-2xl border px-3.5 py-3 text-left shadow-sm transition-colors ${
            darkMode
              ? 'border-teal-400/35 bg-teal-950/30 text-[#F4F4F5] hover:border-teal-400/70'
              : 'border-teal-600/30 bg-teal-50/70 text-[var(--adm-text)] hover:border-teal-600/60'
          }`}
        >
          <div className="min-w-0">
            <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-teal-700 dark:text-teal-300">
              AI tự xử lý · Nhánh A
            </p>
            <p
              className={`mt-0.5 truncate text-[11px] ${mutedText}`}
              title={
                autoClosedInactiveCount > 0
                  ? `Bao gồm ${autoClosedInactiveCount} phiên tự đóng gọn do hết hạn chờ`
                  : 'Phiên khách xác nhận đã giải quyết gọn không làm ngập hàng đợi nhân viên'
              }
            >
              {autoClosedInactiveCount > 0
                ? `Gồm ${autoClosedInactiveCount} tự đóng hết hạn`
                : 'Khách chốt gọn — giảm tải hàng đợi'}
            </p>
          </div>
          <span className="adm-tabular shrink-0 whitespace-nowrap rounded-xl border border-teal-500/40 bg-teal-500/15 px-2.5 py-1 font-mono text-base font-bold tabular-nums text-teal-700 dark:text-teal-200">
            {(analytics?.autoResolvedSessions ?? 0).toLocaleString('vi-VN')}
          </span>
        </button>

        <button
          type="button"
          data-testid="kpi-funnel-sla-warning"
          onClick={() => onQuickFilterSlaWarning?.()}
          className={`flex items-center justify-between gap-2.5 rounded-2xl border px-3.5 py-3 text-left shadow-sm transition-colors ${
            slaWarningCount > 0
              ? darkMode
                ? 'border-amber-400/65 bg-amber-950/45 text-[#F4F4F5] hover:border-amber-300'
                : 'border-amber-500/60 bg-amber-50/90 text-[var(--adm-text)] hover:border-amber-600'
              : surfaceCard
          }`}
        >
          <div className="min-w-0">
            <p
              className={`font-mono text-[10px] font-semibold uppercase tracking-[0.12em] ${
                slaWarningCount > 0
                  ? 'text-amber-600 dark:text-amber-300'
                  : 'text-emerald-600 dark:text-emerald-300'
              }`}
            >
              Sắp quá hạn SLA
            </p>
            <p
              className={`mt-0.5 truncate text-[11px] ${mutedText}`}
              title="Phiên sắp chạm ngưỡng phản hồi SLA (< 2 phút) cần tiếp nhận gấp"
            >
              {slaWarningCount > 0
                ? 'Cảnh báo trước 2p — ưu tiên tiếp nhận'
                : 'Không có phiên sắp chạm hạn 2p'}
            </p>
          </div>
          <span
            className={`adm-tabular shrink-0 whitespace-nowrap rounded-xl border px-2.5 py-1 font-mono text-base font-bold tabular-nums ${
              slaWarningCount > 0
                ? 'animate-pulse border-amber-500/70 bg-amber-500 text-[var(--adm-text)]'
                : 'border-emerald-500/35 bg-emerald-500/15 text-emerald-700 dark:text-emerald-200'
            }`}
          >
            {slaWarningCount.toLocaleString('vi-VN')}
          </span>
        </button>

        <button
          type="button"
          data-testid="kpi-funnel-sla-breached"
          onClick={() => onQuickFilterSlaBreached?.()}
          className={`flex items-center justify-between gap-2.5 rounded-2xl border px-3.5 py-3 text-left shadow-sm transition-colors ${
            (analytics?.slaBreachedSessions ?? 0) > 0
              ? darkMode
                ? 'border-rose-400/55 bg-rose-950/45 text-[#F4F4F5] hover:border-rose-400'
                : 'border-rose-500/50 bg-rose-50/90 text-[var(--adm-text)] hover:border-rose-600'
              : surfaceCard
          }`}
        >
          <div className="min-w-0">
            <p
              className={`font-mono text-[10px] font-semibold uppercase tracking-[0.12em] ${
                (analytics?.slaBreachedSessions ?? 0) > 0
                  ? 'text-rose-600 dark:text-rose-300'
                  : 'text-emerald-600 dark:text-emerald-300'
              }`}
            >
              Quá hạn SLA
            </p>
            <p
              className={`mt-0.5 truncate text-[11px] ${mutedText}`}
              title="Số phiên vượt thời hạn cam kết phản hồi SLA cần ưu tiên xử lý ngay"
            >
              {(analytics?.slaBreachedSessions ?? 0) > 0
                ? 'Ưu tiên xử lý ngay theo Priority FIFO'
                : 'Toàn bộ hàng đợi đang trong hạn SLA'}
            </p>
          </div>
          <span
            className={`adm-tabular shrink-0 whitespace-nowrap rounded-xl border px-2.5 py-1 font-mono text-base font-bold tabular-nums ${
              (analytics?.slaBreachedSessions ?? 0) > 0
                ? 'border-rose-500/60 bg-rose-600 text-white'
                : 'border-emerald-500/35 bg-emerald-500/15 text-emerald-700 dark:text-emerald-200'
            }`}
          >
            {(analytics?.slaBreachedSessions ?? 0).toLocaleString('vi-VN')}
          </span>
        </button>

        <button
          type="button"
          data-testid="kpi-funnel-team-wip"
          onClick={() => onToggleTeamWorkloadPanel?.()}
          className={`flex items-center justify-between gap-2.5 rounded-2xl border px-3.5 py-3 text-left shadow-sm transition-colors ${
            teamWipCap > 0 && teamActiveWip >= teamWipCap
              ? darkMode
                ? 'border-rose-400/55 bg-rose-950/40 text-[#F4F4F5] hover:border-rose-400'
                : 'border-rose-500/45 bg-rose-50/80 text-[var(--adm-text)] hover:border-rose-600'
              : darkMode
                ? 'border-white/20 bg-[#202227] text-[#F4F4F5] hover:border-white/20'
                : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)] hover:border-[var(--adm-border-strong)]'
          }`}
        >
          <div className="min-w-0">
            <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
              Tải đội ngũ (WIP)
            </p>
            <p
              className={`mt-0.5 truncate text-[11px] tabular-nums ${mutedText}`}
              title={`Đang có ${teamOnlineAgents} chuyên viên trực tuyến · tổng tải ${teamActiveWip}/${teamWipCap} slot`}
            >
              {teamOnlineAgents} chuyên viên trực tuyến
            </p>
          </div>
          <span
            className={`adm-tabular shrink-0 whitespace-nowrap rounded-xl border px-2.5 py-1 font-mono text-base font-bold tabular-nums ${
              teamWipCap > 0 && teamActiveWip >= teamWipCap
                ? 'border-rose-500/60 bg-rose-600 text-white'
                : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)] dark:text-[#F4F4F5]'
            }`}
          >
            {teamActiveWip}/{teamWipCap}
          </span>
        </button>
      </div>

      {/* Bottom Row: Channel Distribution + Top RAG Miss Queries */}
      <div className="grid gap-4 lg:grid-cols-[0.9fr_1.4fr]">
        {/* Channel Breakdown & Security Counter */}
        <div className={`rounded-2xl border p-4 shadow-sm ${surfaceCard}`}>
          <div className="flex items-center justify-between gap-2">
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-[0.14em] text-[var(--adm-text-muted)]">
                Phân bổ theo Kênh &amp; An toàn
              </h3>
              <p className={`mt-0.5 text-[11px] ${mutedText}`}>
                {permissions.lockedToStorefrontOnly
                  ? 'Phạm vi Nhân viên Đơn hàng: chỉ hiển thị kênh Storefront'
                  : 'Toàn cảnh hội thoại đa kênh được phân quyền'}
              </p>
            </div>
            <span
              className={`rounded-full border px-2.5 py-0.5 font-mono text-[10px] ${
                (analytics?.securityBlockedCount ?? 0) > 0
                  ? 'border-rose-500/40 bg-rose-500/15 text-rose-500'
                  : 'border-emerald-500/35 bg-emerald-500/15 text-emerald-600'
              }`}
            >
              Chốt chặn bảo mật: {analytics?.securityBlockedCount ?? 0}
            </span>
          </div>

          <div className="mt-4">
            {donutSegments.some((s) => s.value > 0) ? (
              <LiveDonutBreakdownChart
                segments={donutSegments}
                isDark={darkMode}
                totalOverride={analytics?.totalSessions ?? 0}
                centerLabel="Phiên chat"
                centerUnit="phiên"
                size={132}
              />
            ) : (
              <div
                className={`rounded-xl border px-3 py-5 text-center text-xs ${subtleBox}`}
              >
                {loading
                  ? 'Đang tổng hợp thống kê kênh...'
                  : 'Chưa có phiên hội thoại nào trong khoảng thời gian này.'}
              </div>
            )}
          </div>

          {/* Độ phủ quy chế tư vấn */}
          <div className="mt-4 space-y-1.5">
            <div className="flex items-center justify-between text-[11px]">
              <span className={mutedText}>
                Độ phủ quy chế tư vấn (Khớp quy chế: {analytics?.ragHitCount ?? 0} · Chưa có:{' '}
                {analytics?.ragMissCount ?? 0})
              </span>
              <span className="font-mono font-semibold text-[var(--adm-text-muted)]">
                <AnimatedTelemetryNumber
                  value={analytics?.ragHitRatePct ?? 0}
                  format="percent"
                />
              </span>
            </div>
            <LiveStreamProgressBar
              percent={analytics?.ragHitRatePct ?? 0}
              tone="emerald"
              isDark={darkMode}
              height="sm"
            />
          </div>
        </div>

        {/* Top RAG Miss Queries Table */}
        <div className={`rounded-2xl border p-4 shadow-sm ${surfaceCard}`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-[0.14em] text-[var(--adm-text-muted)]">
                Câu hỏi Chưa có trong Quy chế Tư vấn
              </h3>
              <p className={`mt-0.5 text-[11px] ${mutedText}`}>
                Chọn nhanh câu hỏi chưa có quy chế mẫu để bổ sung 1 chạm vào Câu hỏi thường gặp
              </p>
            </div>
            <button
              type="button"
              onClick={onQuickFilterRagMiss}
              className="rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-1 text-[11px] font-medium text-[var(--adm-text-muted)] transition-colors hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)]"
            >
              Lọc câu chưa khớp quy chế
            </button>
          </div>

          <div className="mt-3 overflow-hidden rounded-xl border border-[var(--adm-border)]">
            {ragMissQueries.length > 0 ? (
              <>
                <div className="overflow-x-auto w-full">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr
                        className={`border-b text-[10px] uppercase tracking-[0.12em] ${
                          darkMode
                            ? 'border-[var(--adm-border)] text-[#A1A1AA]'
                            : 'border-[var(--adm-border)] text-[var(--adm-text-muted)]'
                        }`}
                      >
                        <th className="px-3 py-2 font-medium">Câu hỏi khách hàng</th>
                        <th className="whitespace-nowrap px-2 py-2 text-center font-medium">Số lần</th>
                        <th className="whitespace-nowrap px-2 py-2 font-medium">Gần nhất</th>
                        <th className="whitespace-nowrap px-3 py-2 text-right font-medium">Hành động</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--adm-border)]">
                      {ragMissPag.paginatedItems.map((row, idx) => (
                        <tr
                          key={`${row.query}-${idx}`}
                          className={
                            darkMode
                              ? 'hover:bg-[#272930]'
                              : 'hover:bg-[var(--adm-surface-subtle)]'
                          }
                        >
                          <td className="max-w-[280px] px-3 py-2">
                            <p className="truncate font-medium" title={row.query}>{row.query}</p>
                            {row.promotedRagDocId ? (
                              <span className="mt-0.5 inline-block whitespace-nowrap rounded-full bg-emerald-500/15 px-2 py-0.5 font-mono text-[9.5px] text-emerald-600">
                                ✓ Đã bổ sung quy chế ({row.promotedRagDocId.slice(0, 10)})
                              </span>
                            ) : null}
                          </td>
                          <td className="adm-tabular whitespace-nowrap px-2 py-2 text-center font-mono font-semibold tabular-nums text-amber-600">
                            {row.count}
                          </td>
                          <td className={`whitespace-nowrap px-2 py-2 text-[11px] tabular-nums ${mutedText}`}>
                            {formatRelativeTimeVi(row.lastSeenAt)}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2 text-right">
                            {row.sampleSessionId ? (
                              <button
                                type="button"
                                onClick={() =>
                                  onJumpToSession(
                                    row.sampleSessionId!,
                                    row.sampleMessageId,
                                  )
                                }
                                className="shrink-0 whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-2.5 py-1 text-[10.5px] font-medium text-[var(--adm-text-muted)] transition-colors hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)]"
                              >
                                Mở phiên →
                              </button>
                            ) : (
                              <span className={`text-[10.5px] ${mutedText}`}>—</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <PaginationBar
                  page={ragMissPag.page}
                  pageSize={ragMissPag.pageSize}
                  totalItems={ragMissPag.totalItems}
                  onPageChange={ragMissPag.setPage}
                  onPageSizeChange={ragMissPag.setPageSize}
                  pageSizeOptions={ragMissPag.pageSizeOptions}
                  itemLabel="câu hỏi"
                  loading={loading}
                  compact
                />
              </>
            ) : (
              <div
                className={`rounded-xl border px-3 py-5 text-center text-xs ${subtleBox}`}
              >
                Tuyệt vời! Chưa ghi nhận câu hỏi nào thiếu quy chế tư vấn trong {periodDays} ngày qua.
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
