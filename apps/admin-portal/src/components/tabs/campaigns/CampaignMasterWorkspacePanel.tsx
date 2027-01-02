'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CampaignStatus,
  HeroSlotStatus,
  Role,
  formatRoleLabelVi,
  normalizeHeroDisplayMode,
  type CampaignExtendResult,
  type CampaignKillSwitchResult,
  type CampaignTrueNetRoas,
  type CampaignWorkspaceDto,
  type HeroPreviewTokenResponse,
  type MarketingCampaignDto,
} from '@atelier/contracts';
import { adminFetch, normalizeAdminMediaUrl } from '@/lib/api-client';
import {
  formatDateTimeVi,
  formatVnd,
  toIsoOrNull,
  toLocalDtInput as toLocalDateTimeInput,
} from '@/lib/admin-format';
import type { AdminTabKey } from '@/lib/admin-navigation';
import { usePagination } from '@/hooks/usePagination';
import { AdminModalShell } from '@/components/AdminModalShell';
import { PaginationBar } from '@/components/PaginationBar';
import { HERO_STAGE_CAMPAIGN_FILTER_STORAGE_KEY } from '../HomepageCampaignTab';
import {
  HERO_DISPLAY_MODE_LABELS,
  clampAutoSlideIntervalMs,
  formatHeroMetricsSummary,
  resolveHeroSlotTargetDisplay,
} from '../hero/hero-merchandising-utils';

export interface CampaignMasterWorkspacePanelProps {
  campaigns: readonly MarketingCampaignDto[];
  selectedCampaignId: string;
  onSelectCampaignId: (campaignId: string) => void;
  canManage: boolean;
  isSuperAdmin: boolean;
  darkMode: boolean;
  onNavigateTab?: (tab: AdminTabKey) => void;
  onSwitchSubSection: (section: 'campaigns' | 'flash-sales' | 'banners') => void;
  onNotify: (payload: {
    kind: 'success' | 'error' | 'info';
    title?: string;
    message: string;
  }) => void;
  onReloadCampaigns: () => Promise<void>;
}

interface WorkspaceWithRemarketing extends CampaignWorkspaceDto {
  remarketingStats?: {
    totalEnrollments?: number;
    sentCount?: number;
    convertedCount?: number;
    suppressedCount?: number;
    broadcastCount?: number;
  } | null;
}

const HERO_STATUS_VI: Readonly<Record<HeroSlotStatus, string>> = {
  [HeroSlotStatus.ACTIVE]: 'Đang hiển thị',
  [HeroSlotStatus.SCHEDULED]: 'Đã lên lịch',
  [HeroSlotStatus.PAUSED]: 'Tạm dừng',
  [HeroSlotStatus.DRAFT]: 'Bản nháp',
  [HeroSlotStatus.EXPIRED]: 'Đã kết thúc',
};

const CAMPAIGN_STATUS_VI: Readonly<Record<CampaignStatus, string>> = {
  [CampaignStatus.DRAFT]: 'Bản nháp',
  [CampaignStatus.SCHEDULED]: 'Đã lên lịch',
  [CampaignStatus.ACTIVE]: 'Đang chạy',
  [CampaignStatus.PAUSED]: 'Tạm dừng',
  [CampaignStatus.ENDED]: 'Đã kết thúc',
};

const STOREFRONT_BASE_URL = (
  process.env.NEXT_PUBLIC_STOREFRONT_URL || 'http://localhost:3000'
).replace(/\/+$/, '');

const formatVnDateTime = (iso: string | null | undefined): string =>
  formatDateTimeVi(iso, { variant: 'fullVn', emptyFallback: 'Không giới hạn' });

export function CampaignMasterWorkspacePanel({
  campaigns,
  selectedCampaignId,
  onSelectCampaignId,
  canManage,
  isSuperAdmin,
  darkMode,
  onNavigateTab,
  onSwitchSubSection,
  onNotify,
  onReloadCampaigns,
}: CampaignMasterWorkspacePanelProps) {
  const selectedCampaign = useMemo(
    () =>
      campaigns.find((c) => c.id === selectedCampaignId) ??
      campaigns[0] ??
      null,
    [campaigns, selectedCampaignId],
  );

  const [workspace, setWorkspace] = useState<WorkspaceWithRemarketing | null>(
    null,
  );
  const [roas, setRoas] = useState<CampaignTrueNetRoas | null>(null);
  const [loadingWorkspace, setLoadingWorkspace] = useState(false);
  const [workspaceSection, setWorkspaceSection] = useState<
    'RESOURCES' | 'REVENUE'
  >('RESOURCES');
  const [controlDrawerOpen, setControlDrawerOpen] = useState(false);

  // Orchestration Controls State (inside Slide-Over Drawer)
  const [previewAtLocal, setPreviewAtLocal] = useState('');
  const [previewBusy, setPreviewBusy] = useState(false);
  const [lastPreviewUrl, setLastPreviewUrl] = useState<string | null>(null);

  const [syncTargetStatus, setSyncTargetStatus] = useState<CampaignStatus>(
    CampaignStatus.ACTIVE,
  );
  const [syncCascade, setSyncCascade] = useState(true);
  const [syncBusy, setSyncBusy] = useState(false);

  const [extendEndsAtLocal, setExtendEndsAtLocal] = useState('');
  const [extendCascade, setExtendCascade] = useState(true);
  const [extendBusy, setExtendBusy] = useState(false);

  const [killSwitchOpen, setKillSwitchOpen] = useState(false);
  const [killSwitchTarget, setKillSwitchTarget] = useState<
    typeof CampaignStatus.PAUSED | typeof CampaignStatus.ENDED
  >(CampaignStatus.PAUSED);
  const [killSwitchReason, setKillSwitchReason] = useState('');
  const [killSwitchBusy, setKillSwitchBusy] = useState(false);

  const loadWorkspace = useCallback(
    async (campId: string, campObj: MarketingCampaignDto | null) => {
      if (!campId) return;
      setLoadingWorkspace(true);
      const [wsRes, roasRes] = await Promise.all([
        adminFetch<WorkspaceWithRemarketing>(
          `/api/v1/admin/campaigns/${encodeURIComponent(campId)}/workspace`,
        ),
        adminFetch<CampaignTrueNetRoas>(
          `/api/v1/admin/campaigns/${encodeURIComponent(campId)}/roas`,
        ),
      ]);

      if (wsRes.ok && wsRes.data) {
        setWorkspace(wsRes.data);
        const firstSlot = wsRes.data.heroSlots?.[0] ?? null;
        const effectiveCamp = wsRes.data.campaign ?? campObj;
        if (effectiveCamp) {
          setPreviewAtLocal(
            toLocalDateTimeInput(
              firstSlot?.startsAt ??
                effectiveCamp.startsAt ??
                new Date().toISOString(),
            ),
          );
          const baseEnd = effectiveCamp.endsAt
            ? new Date(effectiveCamp.endsAt)
            : new Date(Date.now() + 7 * 86_400_000);
          setExtendEndsAtLocal(
            toLocalDateTimeInput(
              new Date(baseEnd.getTime() + 3 * 86_400_000).toISOString(),
            ),
          );
        }
      } else {
        setWorkspace(null);
      }

      if (roasRes.ok && roasRes.data) {
        setRoas(roasRes.data);
      } else if (wsRes.ok && wsRes.data?.roas) {
        setRoas(wsRes.data.roas);
      } else {
        setRoas(null);
      }

      setLoadingWorkspace(false);
    },
    [],
  );

  useEffect(() => {
    if (selectedCampaign?.id) {
      void loadWorkspace(selectedCampaign.id, selectedCampaign);
    }
  }, [selectedCampaign, loadWorkspace]);

  const heroSlots = workspace?.heroSlots ?? [];
  const heroSlotsPag = usePagination(heroSlots, {
    defaultPageSize: 10,
    pageSizeOptions: [5, 10, 20, 50],
    resetDeps: [selectedCampaign?.id],
  });

  const roasByKol = roas?.byKol ?? [];
  const roasByKolPag = usePagination(roasByKol, {
    defaultPageSize: 10,
    resetDeps: [selectedCampaign?.id],
  });

  const handleOpenInHeroHub = useCallback(() => {
    if (selectedCampaign?.id && typeof window !== 'undefined') {
      try {
        window.sessionStorage.setItem(
          HERO_STAGE_CAMPAIGN_FILTER_STORAGE_KEY,
          selectedCampaign.id,
        );
      } catch {
        // Ignore storage errors
      }
    }
    onNavigateTab?.('hero-stage');
  }, [selectedCampaign?.id, onNavigateTab]);

  const handleTimeTravelPreview = async () => {
    if (!selectedCampaign) return;
    const atIso = toIsoOrNull(previewAtLocal) ?? new Date().toISOString();
    setPreviewBusy(true);
    const res = await adminFetch<HeroPreviewTokenResponse>(
      '/api/v1/admin/hero-stage-slots/preview-token',
      {
        method: 'POST',
        body: JSON.stringify({
          campaignId: selectedCampaign.id,
          slotId: heroSlots[0]?.id || null,
          at: atIso,
          ttlSeconds: 900,
        }),
      },
    );
    setPreviewBusy(false);

    if (res.ok && res.data?.token) {
      const token = res.data.token;
      const targetAt = res.data.at || atIso;
      const url = new URL(`${STOREFRONT_BASE_URL}/`);
      url.searchParams.set('preview_campaign_id', selectedCampaign.id);
      url.searchParams.set('at', targetAt);
      url.searchParams.set('token', token);
      const finalUrl = url.toString();
      setLastPreviewUrl(finalUrl);
      window.open(finalUrl, '_blank', 'noopener,noreferrer');
      onNotify({
        kind: 'success',
        title: 'ĐANG MỞ XEM THỬ GIAO DIỆN',
        message: `Đã mở xem trước trang bán hàng tại mốc ${formatVnDateTime(targetAt)} trong tab mới.`,
      });
    } else {
      onNotify({
        kind: 'error',
        title: 'KHÔNG THỂ MỞ XEM THỬ',
        message:
          res.error?.message ||
          'Không thể tạo liên kết xem thử tại mốc thời gian này.',
      });
    }
  };

  const handleSyncStatus = async () => {
    if (!canManage || !selectedCampaign) return;
    setSyncBusy(true);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/campaigns/${encodeURIComponent(selectedCampaign.id)}/sync-status`,
      {
        method: 'POST',
        body: JSON.stringify({
          status: syncTargetStatus,
          cascadeChildren: syncCascade,
        }),
      },
    );
    setSyncBusy(false);
    if (res.ok) {
      setControlDrawerOpen(false);
      onNotify({
        kind: 'success',
        title: 'ĐÃ ĐỒNG BỘ TRẠNG THÁI CHIẾN DỊCH',
        message: `Đã chuyển chiến dịch "${selectedCampaign.name}" sang trạng thái ${CAMPAIGN_STATUS_VI[syncTargetStatus]}${syncCascade ? ' (áp dụng đồng bộ cho toàn bộ chương trình con)' : ''}.`,
      });
      await onReloadCampaigns();
      await loadWorkspace(selectedCampaign.id, selectedCampaign);
    } else {
      onNotify({
        kind: 'error',
        title: 'ĐỒNG BỘ THẤT BẠI',
        message:
          res.error?.message || 'Không thể đồng bộ trạng thái chiến dịch.',
      });
    }
  };

  const handleExtendCampaign = async () => {
    if (!canManage || !selectedCampaign) return;
    const newEndsAt = toIsoOrNull(extendEndsAtLocal);
    if (!newEndsAt) {
      onNotify({
        kind: 'error',
        title: 'CHỌN THỜI ĐIỂM GIA HẠN',
        message: 'Vui lòng chọn thời điểm kết thúc mới hợp lệ.',
      });
      return;
    }
    setExtendBusy(true);
    const res = await adminFetch<CampaignExtendResult>(
      `/api/v1/admin/campaigns/${encodeURIComponent(selectedCampaign.id)}/extend`,
      {
        method: 'POST',
        body: JSON.stringify({
          newEndsAt,
          cascadeChildResources: extendCascade,
        }),
      },
    );
    setExtendBusy(false);
    if (res.ok) {
      const d = res.data;
      setControlDrawerOpen(false);
      onNotify({
        kind: 'success',
        title: 'ĐÃ GIA HẠN CHIẾN DỊCH',
        message: `Đã gia hạn đến ${formatVnDateTime(newEndsAt)} (Video trang chủ: ${d?.extendedHeroSlotIds?.length ?? 0}, Flash Sale: ${d?.extendedFlashSaleIds?.length ?? 0}, Mã ưu đãi: ${d?.extendedPromotionIds?.length ?? 0}).`,
      });
      await onReloadCampaigns();
      await loadWorkspace(selectedCampaign.id, selectedCampaign);
    } else {
      onNotify({
        kind: 'error',
        title: 'GIA HẠN THẤT BẠI',
        message: res.error?.message || 'Không thể gia hạn chiến dịch.',
      });
    }
  };

  const handleKillSwitch = async () => {
    if (!canManage || !selectedCampaign) return;
    setKillSwitchBusy(true);
    const res = await adminFetch<CampaignKillSwitchResult>(
      `/api/v1/admin/campaigns/${encodeURIComponent(selectedCampaign.id)}/kill-switch`,
      {
        method: 'POST',
        body: JSON.stringify({
          targetStatus: killSwitchTarget,
          reason:
            killSwitchReason.trim() ||
            'Tạm dừng khẩn cấp từ không gian điều phối chiến dịch',
        }),
      },
    );
    setKillSwitchBusy(false);
    setKillSwitchOpen(false);

    if (res.ok) {
      const d = res.data;
      setControlDrawerOpen(false);
      onNotify({
        kind: 'success',
        title: 'ĐÃ TẠM DỪNG KHẨN CẤP CHIẾN DỊCH',
        message: `Đã dừng khẩn cấp "${selectedCampaign.name}" (${CAMPAIGN_STATUS_VI[killSwitchTarget]}) · Video trang chủ: ${d?.affectedHeroSlotIds?.length ?? 0}, Flash Sale: ${d?.affectedFlashSaleIds?.length ?? 0}, Mã ưu đãi: ${d?.affectedPromotionIds?.length ?? 0}, Bài viết: ${d?.expiredEditorialIds?.length ?? 0}.`,
      });
      setKillSwitchReason('');
      await onReloadCampaigns();
      await loadWorkspace(selectedCampaign.id, selectedCampaign);
    } else {
      onNotify({
        kind: 'error',
        title: 'DỪNG KHẨN CẤP THẤT BẠI',
        message: res.error?.message || 'Không thể tạm dừng khẩn cấp chiến dịch.',
      });
    }
  };

  const cardCls =
    'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text)]';
  const subCardCls =
    'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]';
  const mutedCls = 'text-[var(--adm-text-muted)]';
  const goldTextCls = 'text-[var(--adm-text)]';
  const inputCls =
    'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text)] focus:border-[var(--adm-text)]';
  const tableHeadCls =
    'border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]';

  if (campaigns.length === 0) {
    return (
      <section className={`rounded-2xl border p-8 text-center ${cardCls}`}>
        <p className={`text-xs ${mutedCls}`}>
          Chưa có chiến dịch nào. Hãy tạo chiến dịch đầu tiên để điều phối lịch mở bán, video trang chủ và theo dõi hiệu quả doanh thu.
        </p>
      </section>
    );
  }

  const isCostRedacted = !isSuperAdmin || roas?.costRedacted === true;

  return (
    <div data-testid="campaign-master-workspace" className="space-y-4">
      {/* Compact Selector, Action Bar & 2-Pill Section Switcher */}
      <section className={`rounded-2xl border p-5 ${cardCls}`}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h3 className="text-base font-semibold tracking-tight">
              Không gian điều phối chiến dịch
            </h3>
            <div className="mt-2 flex flex-wrap items-center gap-2.5">
              <select
                value={selectedCampaign?.id ?? ''}
                onChange={(e) => onSelectCampaignId(e.target.value)}
                aria-label="Chọn chiến dịch điều hành"
                className={`min-w-[260px] rounded-xl border px-3.5 py-2 text-xs font-semibold outline-none ${inputCls}`}
              >
                {campaigns.map((c) => (
                  <option key={c.id} value={c.id}>
                    [{c.code}] {c.name} ({CAMPAIGN_STATUS_VI[c.status] ?? c.status})
                  </option>
                ))}
              </select>

              {selectedCampaign ? (
                <span className={`font-mono text-[11px] ${mutedCls}`}>
                  Khung thời gian:{' '}
                  <strong className="whitespace-nowrap tabular-nums">
                    {formatVnDateTime(selectedCampaign.startsAt)} →{' '}
                    {formatVnDateTime(selectedCampaign.endsAt)}
                  </strong>
                </span>
              ) : null}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={previewBusy || !selectedCampaign}
              onClick={() => void handleTimeTravelPreview()}
              className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-3.5 py-2 text-xs font-medium hover:border-[var(--adm-text)] disabled:opacity-50"
            >
              {previewBusy ? 'Đang mở xem thử...' : 'Xem thử giao diện ↗'}
            </button>

            <button
              type="button"
              data-testid="campaign-open-orchestration-drawer-btn"
              onClick={() => setControlDrawerOpen(true)}
              className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-4 py-2 text-xs font-semibold text-[var(--adm-surface)] transition hover:opacity-90"
            >
              Điều chỉnh trạng thái &amp; thời hạn chiến dịch
            </button>

            <button
              type="button"
              disabled={loadingWorkspace || !selectedCampaign}
              onClick={() => {
                if (selectedCampaign) {
                  void loadWorkspace(selectedCampaign.id, selectedCampaign);
                }
              }}
              className="shrink-0 rounded-full border border-[var(--adm-border-strong)] px-3.5 py-2 text-xs hover:bg-[var(--adm-surface-subtle)] disabled:opacity-50"
            >
              {loadingWorkspace ? 'Đang tải...' : 'Làm mới'}
            </button>
          </div>
        </div>

        {/* Clean 2-Pill Switcher: Resources vs Revenue Performance */}
        <div
          role="tablist"
          aria-label="Chuyển đổi tài nguyên và hiệu quả doanh thu chiến dịch"
          className="mt-3.5 flex flex-wrap items-center gap-2 border-t border-[var(--adm-border)] pt-3.5"
        >
          <button
            type="button"
            role="tab"
            aria-selected={workspaceSection === 'RESOURCES'}
            data-testid="campaign-workspace-pill-resources"
            onClick={() => setWorkspaceSection('RESOURCES')}
            className={`rounded-full px-4 py-1.5 text-xs font-semibold transition-colors ${
              workspaceSection === 'RESOURCES'
                ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
            }`}
          >
            1. Tài nguyên gắn chiến dịch ({heroSlots.length} video ·{' '}
            {workspace?.flashSales?.length ?? 0} Flash Sale ·{' '}
            {workspace?.promotions?.length ?? 0} mã ưu đãi)
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={workspaceSection === 'REVENUE'}
            data-testid="campaign-workspace-pill-revenue"
            onClick={() => setWorkspaceSection('REVENUE')}
            className={`rounded-full px-4 py-1.5 text-xs font-semibold transition-colors ${
              workspaceSection === 'REVENUE'
                ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
            }`}
          >
            2. Hiệu quả doanh thu chiến dịch
          </button>
        </div>
      </section>

      {workspaceSection === 'RESOURCES' ? (
        <div className="space-y-4">
          {/* Connected Sub-Branches Overview Grid */}
          <section className={`rounded-2xl border p-5 ${cardCls}`}>
            <div>
              <h3 className="text-base font-semibold">
                Tài nguyên gắn chiến dịch &ldquo;{selectedCampaign?.name}&rdquo;
              </h3>
              <p className={`mt-0.5 text-xs ${mutedCls}`}>
                Tổng hợp toàn bộ video trang chủ, khung giờ Flash Sale, mã ưu đãi, đối tác KOL và bài viết thuộc chiến dịch này.
              </p>
            </div>

            <div className="mt-4 grid gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
              {[
                {
                  key: 'hero',
                  title: '1. Video & Sân khấu Trang chủ',
                  count: workspace?.heroSlots?.length ?? 0,
                  desc: (() => {
                    const first = workspace?.heroSlots?.[0];
                    if (!first)
                      return 'Chưa gắn video hoặc ảnh nền riêng cho Trang chủ';
                    const target = resolveHeroSlotTargetDisplay(first);
                    if (target.isBrandLine && target.lineName) {
                      return `${first.headlineVi} · Đích: ${target.brandName ? `${target.brandName} — ` : ''}${target.lineName}`;
                    }
                    return first.headlineVi;
                  })(),
                  cta: 'Mở Video Trang chủ →',
                  onClick: handleOpenInHeroHub,
                },
                {
                  key: 'flash',
                  title: '2. Sự kiện Flash Sale',
                  count: workspace?.flashSales?.length ?? 0,
                  desc: workspace?.flashSales?.length
                    ? `${workspace.flashSales.reduce((s, f) => s + (f.items?.length ?? 0), 0)} biến thể SKU giới hạn suất`
                    : 'Chưa có khung giờ Flash Sale gắn chiến dịch',
                  cta: 'Mở khung giờ Flash Sale →',
                  onClick: () => onSwitchSubSection('flash-sales'),
                },
                {
                  key: 'vouchers',
                  title: '3. Mã ưu đãi & Voucher',
                  count: workspace?.promotions?.length ?? 0,
                  desc:
                    workspace?.promotions
                      ?.slice(0, 3)
                      .map((p) => p.code)
                      .join(', ') || 'Chưa gắn mã ưu đãi khuyến mãi',
                  cta: 'Mở Mã khuyến mãi →',
                  onClick: () => onNavigateTab?.('promotions'),
                },
                {
                  key: 'kol',
                  title: '4. Đối tác KOL & Tặng mẫu',
                  count: workspace?.kolAffiliates?.length ?? 0,
                  desc: `${workspace?.kolSeedings?.length ?? 0} đơn tặng mẫu 0₫ · ${workspace?.kolSettlements?.length ?? 0} phiếu quyết toán`,
                  cta: 'Mở Đối tác KOL →',
                  onClick: () => onNavigateTab?.('affiliates'),
                },
                {
                  key: 'editorial',
                  title: '5. Bài viết Gu Mặc & Tìm kiếm Google',
                  count: workspace?.editorialArticles?.length ?? 0,
                  desc: `${workspace?.editorialArticles?.length ?? 0} bài viết phối đồ & hướng dẫn chọn phom`,
                  cta: 'Mở Bài viết & SEO →',
                  onClick: () => onNavigateTab?.('campaign'),
                },
              ].map((branch) => (
                <div
                  key={branch.key}
                  className={`flex flex-col justify-between rounded-2xl border p-4 ${subCardCls}`}
                >
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <p className={`text-xs font-semibold ${goldTextCls}`}>
                        {branch.title}
                      </p>
                      <span className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-2.5 py-0.5 font-mono text-[11px] font-bold tabular-nums text-[var(--adm-surface)]">
                        {branch.count}
                      </span>
                    </div>
                    <p
                      className={`mt-1.5 line-clamp-2 text-[11.5px] ${mutedCls}`}
                      title={branch.desc}
                    >
                      {branch.desc}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={branch.onClick}
                    className="mt-3 self-start rounded-full border border-[var(--adm-border-strong)] px-3 py-1 text-[11px] font-medium hover:border-[var(--adm-text)]"
                  >
                    {branch.cta}
                  </button>
                </div>
              ))}
            </div>
          </section>

          {/* VIDEO & HERO STAGE SUMMARY CARD */}
          <section
            id="dynamic-hero-stage-editor"
            data-testid="dynamic-hero-stage-panel"
            className={`rounded-2xl border p-5 ${cardCls}`}
          >
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--adm-border)] pb-4">
              <div>
                <h3 className="text-base font-semibold">
                  Video &amp; Băng chuyền Trang chủ gắn chiến dịch ({heroSlots.length})
                </h3>
                <p className={`mt-0.5 text-xs ${mutedCls}`}>
                  Mọi thao tác tải video MP4/WebM, ảnh nền tĩnh và hẹn giờ phát sóng đều tập trung tại trang <strong>Video &amp; Băng chuyền Trang chủ</strong>.
                </p>
              </div>
              <button
                type="button"
                data-testid="campaign-open-hero-hub-btn"
                onClick={handleOpenInHeroHub}
                className="shrink-0 rounded-full bg-[var(--adm-text)] px-4 py-2 text-xs font-semibold text-[var(--adm-surface)]"
              >
                Quản lý tại Video Trang chủ →
              </button>
            </div>

            {heroSlots.length > 0 ? (
              <div className="mt-4 overflow-hidden rounded-2xl border border-[var(--adm-border)]">
                <div className="overflow-x-auto w-full">
                  <table className="w-full min-w-[720px] text-left text-xs">
                    <thead className={tableHeadCls}>
                      <tr>
                        <th className="px-4 py-2.5 font-semibold uppercase tracking-[0.12em]">
                          Xem trước &amp; Tiêu đề
                        </th>
                        <th className="px-3 py-2.5 font-semibold uppercase tracking-[0.12em]">
                          Thương hiệu &amp; Dòng thiết kế đích
                        </th>
                        <th className="whitespace-nowrap px-3 py-2.5 font-semibold uppercase tracking-[0.12em]">
                          Định dạng / Lượt xem
                        </th>
                        <th className="whitespace-nowrap px-3 py-2.5 font-semibold uppercase tracking-[0.12em]">
                          Ưu tiên
                        </th>
                        <th className="whitespace-nowrap px-3 py-2.5 font-semibold uppercase tracking-[0.12em]">
                          Khung giờ phát
                        </th>
                        <th className="whitespace-nowrap px-3 py-2.5 font-semibold uppercase tracking-[0.12em]">
                          Trạng thái
                        </th>
                        <th className="whitespace-nowrap px-4 py-2.5 text-right font-semibold uppercase tracking-[0.12em]">
                          Thao tác
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--adm-border)]">
                      {heroSlotsPag.paginatedItems.map((slot) => {
                        const hasVideo = Boolean(slot.videoDesktopUrl?.trim());
                        const target = resolveHeroSlotTargetDisplay(slot);
                        const metrics = formatHeroMetricsSummary(slot.metrics);
                        return (
                          <tr key={slot.id}>
                            <td className="px-4 py-2.5">
                              <div className="flex items-center gap-3">
                                <div className="relative h-10 w-16 shrink-0 overflow-hidden rounded-lg border border-white/15 bg-[#111214]">
                                  {slot.posterImageUrl ? (
                                    <img
                                      src={
                                        normalizeAdminMediaUrl(
                                          slot.posterImageUrl,
                                        ) || slot.posterImageUrl
                                      }
                                      alt={slot.headlineVi}
                                      className="h-full w-full object-cover"
                                    />
                                  ) : hasVideo ? (
                                    <video
                                      src={slot.videoDesktopUrl ?? undefined}
                                      muted
                                      playsInline
                                      preload="metadata"
                                      className="h-full w-full object-cover"
                                    />
                                  ) : null}
                                </div>
                                <div className="min-w-0">
                                  <p
                                    className="max-w-[200px] truncate font-semibold"
                                    title={slot.headlineVi}
                                  >
                                    {slot.headlineVi}
                                  </p>
                                  <p
                                    className={`max-w-[200px] truncate text-[10.5px] ${mutedCls}`}
                                    title={slot.eyebrowText ?? ''}
                                  >
                                    {slot.eyebrowText || '—'}
                                  </p>
                                </div>
                              </div>
                            </td>
                            <td className="px-3 py-2.5">
                              {target.isBrandLine ? (
                                <div className="min-w-0">
                                  <p
                                    className="max-w-[180px] truncate font-semibold"
                                    title={target.brandName ?? ''}
                                  >
                                    {target.brandName || 'Thương hiệu'}
                                  </p>
                                  <p
                                    className={`max-w-[180px] truncate text-[10.5px] ${goldTextCls}`}
                                    title={target.lineName ?? ''}
                                  >
                                    {target.lineName}
                                  </p>
                                  {target.canonicalUrl ? (
                                    <p
                                      className={`max-w-[180px] truncate font-mono text-[10px] ${mutedCls}`}
                                      title={target.canonicalUrl}
                                    >
                                      {target.canonicalUrl}
                                    </p>
                                  ) : null}
                                </div>
                              ) : (
                                <div className="min-w-0">
                                  <span className="inline-block whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-2 py-0.5 text-[10px]">
                                    {target.scopeLabel}
                                  </span>
                                  <p
                                    className={`mt-0.5 max-w-[170px] truncate font-mono text-[10px] ${mutedCls}`}
                                    title={target.canonicalUrl ?? '—'}
                                  >
                                    {target.canonicalUrl || '—'}
                                  </p>
                                </div>
                              )}
                            </td>
                            <td className="whitespace-nowrap px-3 py-2.5 font-mono text-[10.5px] tabular-nums">
                              <p>{hasVideo ? 'Video + Ảnh nền' : 'Chỉ ảnh nền'}</p>
                              <p className={`mt-0.5 text-[10px] ${mutedCls}`}>
                                Xem {metrics.impressions.toLocaleString('vi-VN')} · Tỷ lệ nhấp{' '}
                                {metrics.ctrLabel}
                              </p>
                            </td>
                            <td className="whitespace-nowrap px-3 py-2.5 font-mono text-[11px] tabular-nums">
                              <p>
                                Ưu tiên {slot.priority} ·{' '}
                                {Math.round(
                                  clampAutoSlideIntervalMs(
                                    slot.autoSlideIntervalMs,
                                  ) / 1000,
                                )}{' '}
                                giây
                              </p>
                              <p
                                className={`mt-0.5 font-sans text-[10px] ${mutedCls}`}
                              >
                                {
                                  HERO_DISPLAY_MODE_LABELS[
                                    normalizeHeroDisplayMode(slot.displayMode)
                                  ]
                                }
                              </p>
                            </td>
                            <td className="whitespace-nowrap px-3 py-2.5 font-mono text-[10.5px] tabular-nums">
                              {formatVnDateTime(slot.startsAt)} →{' '}
                              {formatVnDateTime(slot.endsAt)}
                            </td>
                            <td className="whitespace-nowrap px-3 py-2.5">
                              <span className="rounded-full border border-[var(--adm-border-strong)] px-2.5 py-0.5 text-[10px] font-semibold">
                                {HERO_STATUS_VI[slot.status] ?? slot.status}
                              </span>
                            </td>
                            <td className="whitespace-nowrap px-4 py-2.5 text-right">
                              <button
                                type="button"
                                onClick={handleOpenInHeroHub}
                                className="shrink-0 whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-3 py-1 text-[11px] hover:bg-[var(--adm-surface-subtle)]"
                              >
                                Sửa video →
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <PaginationBar
                  page={heroSlotsPag.page}
                  pageSize={heroSlotsPag.pageSize}
                  totalItems={heroSlotsPag.totalItems}
                  onPageChange={heroSlotsPag.setPage}
                  onPageSizeChange={heroSlotsPag.setPageSize}
                  pageSizeOptions={heroSlotsPag.pageSizeOptions}
                  itemLabel="video trang chủ"
                  compact
                />
              </div>
            ) : (
              <div
                className={`mt-4 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-dashed border-[var(--adm-border-strong)] p-4 text-xs ${subCardCls}`}
              >
                <p className={mutedCls}>
                  Chiến dịch này chưa gắn video hoặc ảnh nền riêng cho Trang chủ (khi chạy sẽ hiển thị video mặc định của thương hiệu).
                </p>
                <button
                  type="button"
                  onClick={handleOpenInHeroHub}
                  className="shrink-0 rounded-full border border-[var(--adm-border-strong)] px-3.5 py-1.5 text-[11px] font-semibold hover:bg-[var(--adm-surface-subtle)]"
                >
                  + Gắn video Trang chủ cho chiến dịch này →
                </button>
              </div>
            )}
          </section>
        </div>
      ) : (
        /* CAMPAIGN REVENUE & PROFITABILITY CARD */
        <section
          data-testid="true-net-campaign-roas-card"
          className={`rounded-2xl border p-5 ${cardCls}`}
        >
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--adm-border)] pb-4">
            <div>
              <h3 className="text-base font-semibold">
                Hiệu quả Doanh thu, Chi phí &amp; Biên lợi nhuận Chiến dịch
              </h3>
              <p className={`mt-0.5 text-xs ${mutedCls}`}>
                Tổng hợp doanh thu thực thu sau hoàn trả, chi phí ưu đãi, hoa hồng KOL và lợi nhuận ròng của chiến dịch.
              </p>
            </div>
            {isCostRedacted ? (
              <span
                data-testid="layer5-cost-redacted-badge"
                className="rounded-full border border-amber-500/45 bg-amber-500/15 px-3.5 py-1 text-[11px] font-semibold text-amber-800 dark:text-amber-300"
              >
                Đã ẩn thông tin giá vốn theo phân quyền
              </span>
            ) : (
              <span className="rounded-full border border-emerald-500/45 bg-emerald-500/15 px-3.5 py-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                {formatRoleLabelVi(Role.SUPER_ADMIN)} · Hiển thị đầy đủ lợi nhuận ròng
              </span>
            )}
          </div>

          {roas ? (
            <div className="mt-4 space-y-5">
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <div className={`rounded-2xl border p-4 ${subCardCls}`}>
                  <p
                    className={`text-[10.5px] uppercase tracking-[0.12em] ${mutedCls}`}
                  >
                    Doanh thu ròng ({roas.ordersCount} đơn)
                  </p>
                  <p className="mt-1 whitespace-nowrap font-mono text-xl font-bold tabular-nums">
                    {formatVnd(roas.netRevenueVnd)}
                  </p>
                  <p className={`mt-1 text-[11px] ${mutedCls}`}>
                    Tổng bán: {formatVnd(roas.grossRevenueVnd)} · Hoàn trả:{' '}
                    {formatVnd(roas.rmaRefundVnd)}
                  </p>
                </div>

                <div className={`rounded-2xl border p-4 ${subCardCls}`}>
                  <p
                    className={`text-[10.5px] uppercase tracking-[0.12em] ${mutedCls}`}
                  >
                    Chi phí khuyến mãi &amp; KOL
                  </p>
                  <p className="mt-1 whitespace-nowrap font-mono text-xl font-bold tabular-nums">
                    {formatVnd(roas.totalMarketingSpendVnd)}
                  </p>
                  <p className={`mt-1 text-[11px] ${mutedCls}`}>
                    Ưu đãi giảm giá:{' '}
                    {formatVnd(roas.flashSaleAndVoucherDiscountVnd)} · KOL:{' '}
                    {formatVnd(roas.kolCommissionVnd + roas.kolCastingAndKpiVnd)}
                  </p>
                </div>

                <div className={`rounded-2xl border p-4 ${subCardCls}`}>
                  <p
                    className={`text-[10.5px] uppercase tracking-[0.12em] ${mutedCls}`}
                  >
                    Tỷ suất doanh thu / chi phí
                  </p>
                  <p
                    className={`mt-1 whitespace-nowrap font-mono text-xl font-bold tabular-nums ${goldTextCls}`}
                  >
                    {typeof roas.grossRoas === 'number'
                      ? `${roas.grossRoas.toFixed(2)}x`
                      : '—'}
                  </p>
                  <p className={`mt-1 text-[11px] ${mutedCls}`}>
                    Đơn hủy / đổi trả: {roas.cancelledOrRmaOrdersCount}
                  </p>
                </div>

                {isCostRedacted ? (
                  <div
                    className={`rounded-2xl border border-amber-500/35 p-4 ${subCardCls}`}
                  >
                    <p
                      className={`text-[10.5px] uppercase tracking-[0.12em] ${mutedCls}`}
                    >
                      Giá vốn &amp; Lợi nhuận ròng
                    </p>
                    <p className="mt-2 inline-flex rounded-full border border-amber-500/40 bg-amber-500/15 px-3 py-1 text-xs font-semibold text-amber-800 dark:text-amber-300">
                      Đã ẩn thông tin giá vốn
                    </p>
                    <p className={`mt-1.5 text-[11px] ${mutedCls}`}>
                      Chỉ {formatRoleLabelVi(Role.SUPER_ADMIN)} được xem giá vốn hàng bán và lợi nhuận ròng thực tế.
                    </p>
                  </div>
                ) : (
                  <div
                    className={`rounded-2xl border border-emerald-500/35 p-4 ${subCardCls}`}
                  >
                    <p
                      className={`text-[10.5px] uppercase tracking-[0.12em] ${mutedCls}`}
                    >
                      Lợi nhuận ròng thực tế
                    </p>
                    <p className="mt-1 whitespace-nowrap font-mono text-xl font-bold tabular-nums text-emerald-600 dark:text-emerald-300">
                      {formatVnd(roas.trueNetProfitVnd)}{' '}
                      <span className="text-sm">
                        (
                        {typeof roas.trueNetRoas === 'number'
                          ? `${roas.trueNetRoas.toFixed(2)}x`
                          : '—'}
                        )
                      </span>
                    </p>
                    <p className={`mt-1 text-[11px] ${mutedCls}`}>
                      Giá vốn hàng bán: {formatVnd(roas.cogsWacVnd)} · Giá vốn tặng mẫu:{' '}
                      {formatVnd(roas.seedingCogsVnd)}
                    </p>
                  </div>
                )}
              </div>

              {/* Per-KOL Revenue Table (Paginated) */}
              {roasByKol.length > 0 ? (
                <div className="overflow-hidden rounded-2xl border border-[var(--adm-border)]">
                  <div className="overflow-x-auto w-full">
                    <table className="w-full min-w-[780px] text-left text-xs">
                      <thead className={tableHeadCls}>
                        <tr>
                          <th className="px-4 py-2.5 font-semibold uppercase tracking-[0.12em]">
                            Đối tác KOL
                          </th>
                          <th className="px-3 py-2.5 font-semibold uppercase tracking-[0.12em]">
                            Đơn hàng
                          </th>
                          <th className="px-3 py-2.5 font-semibold uppercase tracking-[0.12em]">
                            Doanh thu ròng
                          </th>
                          <th className="px-3 py-2.5 font-semibold uppercase tracking-[0.12em]">
                            Hoa hồng + Cát-xê
                          </th>
                          {!isCostRedacted ? (
                            <>
                              <th className="px-3 py-2.5 font-semibold uppercase tracking-[0.12em]">
                                Giá vốn + Tặng mẫu
                              </th>
                              <th className="px-4 py-2.5 text-right font-semibold uppercase tracking-[0.12em]">
                                Lợi nhuận ròng
                              </th>
                            </>
                          ) : (
                            <th className="px-4 py-2.5 text-right font-semibold uppercase tracking-[0.12em]">
                              Giá vốn
                            </th>
                          )}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--adm-border)]">
                        {roasByKolPag.paginatedItems.map((row) => (
                          <tr key={row.affiliateId}>
                            <td className="px-4 py-2.5">
                              <p
                                className="max-w-[200px] truncate font-semibold"
                                title={row.displayName}
                              >
                                {row.displayName}
                              </p>
                              <p className={`font-mono text-[10.5px] ${mutedCls}`}>
                                {row.affiliateCode}
                              </p>
                            </td>
                            <td className="whitespace-nowrap px-3 py-2.5 font-mono tabular-nums">
                              {row.ordersCount}
                            </td>
                            <td className="whitespace-nowrap px-3 py-2.5 font-mono tabular-nums">
                              {formatVnd(row.netRevenueVnd)}
                            </td>
                            <td className="whitespace-nowrap px-3 py-2.5 font-mono tabular-nums">
                              {formatVnd(
                                row.commissionVnd +
                                  row.castingFeeVnd +
                                  row.kpiBonusVnd,
                              )}
                            </td>
                            {!isCostRedacted && !row.costRedacted ? (
                              <>
                                <td className="whitespace-nowrap px-3 py-2.5 font-mono tabular-nums">
                                  {formatVnd(
                                    (row.cogsWacVnd ?? 0) +
                                      (row.seedingCogsVnd ?? 0),
                                  )}
                                </td>
                                <td className="whitespace-nowrap px-4 py-2.5 text-right font-mono font-semibold tabular-nums text-emerald-600 dark:text-emerald-300">
                                  {formatVnd(row.trueNetProfitVnd)} (
                                  {typeof row.trueNetRoas === 'number'
                                    ? `${row.trueNetRoas.toFixed(2)}x`
                                    : '—'}
                                  )
                                </td>
                              </>
                            ) : (
                              <td className="whitespace-nowrap px-4 py-2.5 text-right">
                                <span className="rounded-full border border-amber-500/40 bg-amber-500/15 px-2.5 py-0.5 text-[10.5px] text-amber-800 dark:text-amber-300">
                                  Đã ẩn theo phân quyền
                                </span>
                              </td>
                            )}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <PaginationBar
                    page={roasByKolPag.page}
                    pageSize={roasByKolPag.pageSize}
                    totalItems={roasByKolPag.totalItems}
                    onPageChange={roasByKolPag.setPage}
                    onPageSizeChange={roasByKolPag.setPageSize}
                    pageSizeOptions={roasByKolPag.pageSizeOptions}
                    itemLabel="đối tác KOL"
                    compact
                  />
                </div>
              ) : null}
            </div>
          ) : (
            <p className={`mt-4 text-xs ${mutedCls}`}>
              {loadingWorkspace
                ? 'Đang tổng hợp doanh thu và hiệu quả chiến dịch...'
                : 'Chưa phát sinh dữ liệu doanh thu cho chiến dịch này.'}
            </p>
          )}
        </section>
      )}

      {/* Slide-Over Drawer: Consolidate 4 Orchestration Controls */}
      <AdminModalShell
        open={controlDrawerOpen}
        darkMode={darkMode}
        layout="drawer"
        maxWidthClassName="max-w-xl"
        eyebrow=""
        ariaLabel="Điều chỉnh trạng thái và thời hạn chiến dịch"
        title={
          selectedCampaign
            ? `Điều chỉnh trạng thái & thời hạn: ${selectedCampaign.name}`
            : 'Điều chỉnh trạng thái & thời hạn chiến dịch'
        }
        onClose={() => {
          setControlDrawerOpen(false);
          setKillSwitchOpen(false);
        }}
        cancelLabel="Đóng"
      >
        <div className="flex-1 space-y-4 overflow-y-auto px-6 py-5 text-xs">
          {/* 1. Preview at Future Timestamp */}
          <div className={`rounded-2xl border p-4 ${subCardCls}`}>
            <p className="font-semibold">
              1. Xem thử giao diện theo mốc thời gian
            </p>
            <p className={`mt-1 text-[11px] ${mutedCls}`}>
              Mở trang bán hàng tại thời điểm bạn chọn để kiểm tra bố cục chiến dịch trước giờ phát sóng.
            </p>
            <input
              type="datetime-local"
              value={previewAtLocal}
              onChange={(e) => setPreviewAtLocal(e.target.value)}
              aria-label="Mốc giờ xem thử giao diện"
              className={`mt-2.5 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
            />
            <button
              type="button"
              data-testid="campaign-time-travel-preview-btn"
              disabled={previewBusy || !selectedCampaign}
              onClick={() => void handleTimeTravelPreview()}
              className="mt-2.5 w-full rounded-full bg-[var(--adm-text)] px-3.5 py-2 text-xs font-semibold text-[var(--adm-surface)] disabled:opacity-50"
            >
              {previewBusy
                ? 'Đang mở trang xem thử...'
                : 'Mở xem thử tại mốc thời gian này ↗'}
            </button>
            {lastPreviewUrl ? (
              <a
                href={lastPreviewUrl}
                target="_blank"
                rel="noopener noreferrer"
                className={`mt-1.5 block truncate font-mono text-[10.5px] underline ${goldTextCls}`}
                title={lastPreviewUrl}
              >
                Mở lại liên kết xem thử gần nhất
              </a>
            ) : null}
          </div>

          {/* 2. Sync Campaign Status */}
          <div className={`rounded-2xl border p-4 ${subCardCls}`}>
            <p className="font-semibold">2. Đổi trạng thái chiến dịch đồng bộ</p>
            <p className={`mt-1 text-[11px] ${mutedCls}`}>
              Chuyển trạng thái chiến dịch và đồng bộ cùng lúc cho video trang chủ, Flash Sale và mã ưu đãi liên quan.
            </p>
            <select
              value={syncTargetStatus}
              onChange={(e) =>
                setSyncTargetStatus(e.target.value as CampaignStatus)
              }
              aria-label="Chọn trạng thái đồng bộ"
              className={`mt-2.5 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
            >
              <option value={CampaignStatus.ACTIVE}>
                Đang chạy — Mở bán ngay
              </option>
              <option value={CampaignStatus.SCHEDULED}>
                Đã lên lịch — Chờ tới giờ mở bán
              </option>
              <option value={CampaignStatus.PAUSED}>Tạm dừng</option>
              <option value={CampaignStatus.ENDED}>Đã kết thúc</option>
            </select>
            <label className="mt-2 flex items-center gap-2 text-xs">
              <input
                type="checkbox"
                checked={syncCascade}
                onChange={(e) => setSyncCascade(e.target.checked)}
                className="accent-[var(--adm-text)]"
              />
              <span>
                Áp dụng đồng bộ cho toàn bộ chương trình con gắn chiến dịch
              </span>
            </label>
            <button
              type="button"
              data-testid="campaign-sync-status-btn"
              disabled={!canManage || syncBusy || !selectedCampaign}
              onClick={() => void handleSyncStatus()}
              className="mt-2.5 w-full rounded-full border border-[var(--adm-text)] bg-[var(--adm-surface)] px-3.5 py-2 text-xs font-semibold hover:bg-[var(--adm-surface-subtle)] disabled:opacity-45"
            >
              {syncBusy ? 'Đang đồng bộ...' : 'Áp dụng trạng thái chiến dịch'}
            </button>
          </div>

          {/* 3. Extend Campaign Duration */}
          <div className={`rounded-2xl border p-4 ${subCardCls}`}>
            <p className="font-semibold">3. Gia hạn thời hạn chiến dịch</p>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {[
                { label: '+24 giờ', hours: 24 },
                { label: '+3 ngày', hours: 72 },
                { label: '+7 ngày', hours: 168 },
              ].map((opt) => (
                <button
                  key={opt.label}
                  type="button"
                  onClick={() => {
                    const base = selectedCampaign?.endsAt
                      ? new Date(selectedCampaign.endsAt).getTime()
                      : Date.now();
                    setExtendEndsAtLocal(
                      toLocalDateTimeInput(
                        new Date(
                          Math.max(base, Date.now()) + opt.hours * 3600_000,
                        ).toISOString(),
                      ),
                    );
                  }}
                  className="rounded-full border border-[var(--adm-border-strong)] px-2.5 py-0.5 text-[11px] hover:border-[var(--adm-text)]"
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <input
              type="datetime-local"
              value={extendEndsAtLocal}
              onChange={(e) => setExtendEndsAtLocal(e.target.value)}
              aria-label="Thời điểm kết thúc mới"
              className={`mt-2 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
            />
            <label className="mt-2 flex items-center gap-2 text-xs">
              <input
                type="checkbox"
                checked={extendCascade}
                onChange={(e) => setExtendCascade(e.target.checked)}
                className="accent-[var(--adm-text)]"
              />
              <span>Gia hạn kèm video trang chủ, Flash Sale và mã ưu đãi</span>
            </label>
            <button
              type="button"
              data-testid="campaign-extend-btn"
              disabled={!canManage || extendBusy || !selectedCampaign}
              onClick={() => void handleExtendCampaign()}
              className="mt-2.5 w-full rounded-full border border-emerald-600/45 bg-emerald-600/12 px-3.5 py-2 text-xs font-semibold text-emerald-700 hover:bg-emerald-600/20 disabled:opacity-45 dark:text-emerald-300"
            >
              {extendBusy ? 'Đang gia hạn...' : 'Lưu thời hạn mới'}
            </button>
          </div>

          {/* 4. Emergency Pause / End */}
          <div
            className={`rounded-2xl border p-4 ${
              darkMode
                ? 'border-rose-500/45 bg-rose-950/35 text-rose-100'
                : 'border-[#C81E1E]/35 bg-[#C81E1E]/10 text-[#C81E1E]'
            }`}
          >
            <p className="font-semibold text-[#C81E1E] dark:text-rose-300">
              4. Dừng khẩn cấp toàn chiến dịch
            </p>
            <p className="mt-1 text-[11px] opacity-85">
              Dừng ngay video trang chủ, Flash Sale, mã ưu đãi và biểu ngữ thông báo của chiến dịch này trên trang bán hàng.
            </p>
            {killSwitchOpen ? (
              <div className="mt-2.5 space-y-2">
                <select
                  value={killSwitchTarget}
                  onChange={(e) =>
                    setKillSwitchTarget(
                      e.target.value as
                        | typeof CampaignStatus.PAUSED
                        | typeof CampaignStatus.ENDED,
                    )
                  }
                  aria-label="Trạng thái sau khi dừng khẩn cấp"
                  className={`w-full rounded-xl border px-3 py-1.5 text-xs outline-none ${inputCls}`}
                >
                  <option value={CampaignStatus.PAUSED}>
                    Tạm dừng khẩn cấp (có thể mở lại sau)
                  </option>
                  <option value={CampaignStatus.ENDED}>
                    Kết thúc hẳn chiến dịch
                  </option>
                </select>
                <input
                  type="text"
                  value={killSwitchReason}
                  onChange={(e) => setKillSwitchReason(e.target.value)}
                  placeholder="Nhập lý do dừng khẩn cấp..."
                  className={`w-full rounded-xl border px-3 py-1.5 text-xs outline-none ${inputCls}`}
                />
                <div className="flex gap-2">
                  <button
                    type="button"
                    data-testid="campaign-kill-switch-confirm-btn"
                    disabled={!canManage || killSwitchBusy}
                    onClick={() => void handleKillSwitch()}
                    className="flex-1 rounded-full bg-[#C81E1E] px-3 py-2 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50"
                  >
                    {killSwitchBusy ? 'Đang xử lý...' : 'Xác nhận dừng khẩn cấp'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setKillSwitchOpen(false)}
                    className="rounded-full border border-current/30 px-3.5 py-2 text-xs"
                  >
                    Hủy
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                data-testid="campaign-kill-switch-btn"
                disabled={!canManage || !selectedCampaign}
                onClick={() => setKillSwitchOpen(true)}
                className="mt-3 w-full rounded-full bg-[#C81E1E] px-3.5 py-2 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-45"
              >
                Dừng khẩn cấp toàn chiến dịch
              </button>
            )}
          </div>
        </div>
      </AdminModalShell>
    </div>
  );
}
