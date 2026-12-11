'use client';

import { useMemo } from 'react';
import {
  ChatChannel,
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
  loading: boolean;
  darkMode: boolean;
  permissions: ChatbotPermissions;
  periodDays: number;
  onPeriodDaysChange: (days: number) => void;
  onJumpToSession: (sessionId: string, messageId?: string | null) => void;
  onQuickFilterRagMiss: () => void;
}

export function ChatbotKpiDashboard({
  analytics,
  loading,
  darkMode,
  permissions,
  periodDays,
  onPeriodDaysChange,
  onJumpToSession,
  onQuickFilterRagMiss,
}: ChatbotKpiDashboardProps) {
  const surfaceCard = darkMode
    ? 'border-[#B08A4A]/22 bg-[#1A130E] text-[#FBF7EF]'
    : 'border-[#B08A4A]/25 bg-[#FFFDF9] text-[#1C1410]';
  const subtleBox = darkMode
    ? 'border-[#B08A4A]/18 bg-[#231912] text-[#EBD9B4]'
    : 'border-[#B08A4A]/20 bg-[#FBF7EF] text-[#5C4B41]';
  const mutedText = darkMode ? 'text-[#C2B3A3]' : 'text-[#7A6A5B]';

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
        ? '#B08A4A'
        : ch.channel === ChatChannel.ADMIN_MCP
          ? '#2E6B47'
          : '#5E6AD2',
  }));

  return (
    <section
      data-testid="chatbot-kpi-dashboard"
      className="space-y-4"
      aria-label="Bảng KPI & Chuyển đổi Chatbot AI"
    >
      {/* Header + Period Selector */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="ledger-eyebrow text-[#B08A4A]">
            KPI CHUYỂN ĐỔI &amp; TRI THỨC RAG · {periodDays} NGÀY GẦN NHẤT
          </p>
          <p className={`mt-0.5 text-xs ${mutedText}`}>
            Đo lường tỷ lệ AI tự giải quyết, bàn giao nhân viên, chuyển đổi đơn
            hàng, CSAT &amp; độ trễ thực tế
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
                  ? 'border-[#B08A4A] bg-[#1C1410] text-[#EBCF8F]'
                  : darkMode
                    ? 'border-[#B08A4A]/28 bg-[#231912] text-[#EBD9B4] hover:border-[#EBCF8F]/60'
                    : 'border-[#B08A4A]/30 bg-white text-[#5C4B41] hover:border-[#8A672C]'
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
          title="Tỷ lệ AI tự xử lý (Deflection)"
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
          title="Tỷ lệ Bàn giao (Escalation)"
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
          title="Chuyển đổi Chat → Đơn (CVR)"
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
          title="Hài lòng CSAT (👍 / 👎)"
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
          title="Độ trễ P50 / P95 & RAG Hit"
          value={analytics?.p50LatencyMs ?? 0}
          unitLabel="ms P50"
          variant="sparkBars"
          sparkBars={{
            values: [
              Math.max(1, Math.round((analytics?.p50LatencyMs ?? 0) / 10)),
              Math.max(1, Math.round((analytics?.p95LatencyMs ?? 0) / 10)),
              Math.max(1, Math.round(analytics?.ragHitRatePct ?? 0)),
            ],
            tone: 'gold',
          }}
          footerLeft={`P95: ${analytics?.p95LatencyMs ?? 0}ms`}
          footerRight={`RAG Hit ${Math.round(analytics?.ragHitRatePct ?? 0)}%`}
        />
      </div>

      {/* Bottom Row: Channel Distribution + Top RAG Miss Queries */}
      <div className="grid gap-4 lg:grid-cols-[0.9fr_1.4fr]">
        {/* Channel Breakdown & Security Counter */}
        <div className={`rounded-2xl border p-4 shadow-sm ${surfaceCard}`}>
          <div className="flex items-center justify-between gap-2">
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-[0.14em] text-[#B08A4A]">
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
              Chặn Injection: {analytics?.securityBlockedCount ?? 0}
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

          {/* RAG Hit vs Miss Bar */}
          <div className="mt-4 space-y-1.5">
            <div className="flex items-center justify-between text-[11px]">
              <span className={mutedText}>
                Độ phủ Tri thức RAG (HIT: {analytics?.ragHitCount ?? 0} · MISS:{' '}
                {analytics?.ragMissCount ?? 0})
              </span>
              <span className="font-mono font-semibold text-[#B08A4A]">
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
              <h3 className="text-xs font-semibold uppercase tracking-[0.14em] text-[#B08A4A]">
                Top Câu hỏi Thiếu Tri thức RAG (NO_GROUNDED_EVIDENCE)
              </h3>
              <p className={`mt-0.5 text-[11px] ${mutedText}`}>
                Chọn nhanh câu hỏi chưa tìm thấy dẫn chứng để kiểm định QA &amp;
                đẩy 1 chạm vào Kho Tri thức RAG
              </p>
            </div>
            <button
              type="button"
              onClick={onQuickFilterRagMiss}
              className="rounded-full border border-[#B08A4A]/45 bg-[#B08A4A]/15 px-3 py-1 text-[11px] font-medium text-[#B08A4A] transition-colors hover:bg-[#B08A4A] hover:text-[#16100C]"
            >
              Lọc toàn bộ RAG MISS
            </button>
          </div>

          <div className="mt-3 overflow-hidden rounded-xl border border-[#B08A4A]/15">
            {ragMissQueries.length > 0 ? (
              <>
                <div className="overflow-x-auto w-full">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr
                        className={`border-b text-[10px] uppercase tracking-[0.12em] ${
                          darkMode
                            ? 'border-[#B08A4A]/20 text-[#C2B3A3]'
                            : 'border-[#B08A4A]/20 text-[#7A6A5B]'
                        }`}
                      >
                        <th className="px-3 py-2 font-medium">Câu hỏi khách hàng</th>
                        <th className="whitespace-nowrap px-2 py-2 text-center font-medium">Số lần</th>
                        <th className="whitespace-nowrap px-2 py-2 font-medium">Gần nhất</th>
                        <th className="whitespace-nowrap px-3 py-2 text-right font-medium">Hành động</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#B08A4A]/12">
                      {ragMissPag.paginatedItems.map((row, idx) => (
                        <tr
                          key={`${row.query}-${idx}`}
                          className={
                            darkMode
                              ? 'hover:bg-[#231912]/70'
                              : 'hover:bg-[#FBF7EF]'
                          }
                        >
                          <td className="max-w-[280px] px-3 py-2">
                            <p className="truncate font-medium" title={row.query}>{row.query}</p>
                            {row.promotedRagDocId ? (
                              <span className="mt-0.5 inline-block whitespace-nowrap rounded-full bg-emerald-500/15 px-2 py-0.5 font-mono text-[9.5px] text-emerald-600">
                                ✓ Đã bổ sung RAG ({row.promotedRagDocId.slice(0, 10)})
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
                                className="shrink-0 whitespace-nowrap rounded-full border border-[#B08A4A]/45 px-2.5 py-1 text-[10.5px] font-medium text-[#B08A4A] transition-colors hover:bg-[#1C1410] hover:text-[#EBCF8F]"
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
                Tuyệt vời! Chưa ghi nhận câu hỏi nào bị thiếu tri thức RAG (
                <code>NO_GROUNDED_EVIDENCE</code>) trong {periodDays} ngày qua.
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
