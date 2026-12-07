'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CampaignStatus,
  HeroSlotStatus,
  type CampaignExtendResult,
  type CampaignKillSwitchResult,
  type CampaignTrueNetRoas,
  type CampaignWorkspaceDto,
  type HeroPreviewTokenResponse,
  type MarketingCampaignDto,
} from '@atelier/contracts';
import { adminFetch } from '@/lib/api-client';
import type { AdminTabKey } from '@/lib/admin-navigation';
import { usePagination } from '@/hooks/usePagination';
import { PaginationBar } from '@/components/PaginationBar';
import { HERO_STAGE_CAMPAIGN_FILTER_STORAGE_KEY } from '../HomepageCampaignTab';
import {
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
  [HeroSlotStatus.ACTIVE]: 'Đang phát',
  [HeroSlotStatus.SCHEDULED]: 'Đã lên lịch',
  [HeroSlotStatus.PAUSED]: 'Tạm dừng',
  [HeroSlotStatus.DRAFT]: 'Bản nháp',
  [HeroSlotStatus.EXPIRED]: 'Đã hết hạn',
};

const STOREFRONT_BASE_URL = (
  process.env.NEXT_PUBLIC_STOREFRONT_URL || 'http://localhost:3000'
).replace(/\/+$/, '');

function formatVnd(amount: number | null | undefined): string {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return '—';
  return `${new Intl.NumberFormat('vi-VN').format(Math.round(amount))}₫`;
}

function formatVnDateTime(iso: string | null | undefined): string {
  if (!iso) return 'Không giới hạn';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  return new Intl.DateTimeFormat('vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(dt);
}

function toLocalDateTimeInput(iso: string | null | undefined): string {
  if (!iso) return '';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}T${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
}

function toIsoOrNull(localDt: string): string | null {
  const trimmed = localDt.trim();
  if (!trimmed) return null;
  const dt = new Date(trimmed);
  return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
}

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
    () => campaigns.find((c) => c.id === selectedCampaignId) ?? campaigns[0] ?? null,
    [campaigns, selectedCampaignId],
  );

  const [workspace, setWorkspace] = useState<WorkspaceWithRemarketing | null>(null);
  const [roas, setRoas] = useState<CampaignTrueNetRoas | null>(null);
  const [loadingWorkspace, setLoadingWorkspace] = useState(false);

  // One-click Orchestration Controls State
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

  const loadWorkspace = useCallback(async (campId: string, campObj: MarketingCampaignDto | null) => {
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
            firstSlot?.startsAt ?? effectiveCamp.startsAt ?? new Date().toISOString(),
          ),
        );
        const baseEnd = effectiveCamp.endsAt
          ? new Date(effectiveCamp.endsAt)
          : new Date(Date.now() + 7 * 86_400_000);
        setExtendEndsAtLocal(
          toLocalDateTimeInput(new Date(baseEnd.getTime() + 3 * 86_400_000).toISOString()),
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
  }, []);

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
        title: 'TIME-TRAVEL PREVIEW',
        message: `Đã cấp HMAC preview token cho mốc ${formatVnDateTime(targetAt)} và mở Storefront trong tab mới.`,
      });
    } else {
      onNotify({
        kind: 'error',
        title: 'TẠO PREVIEW TOKEN THẤT BẠI',
        message: res.error?.message || 'Không thể tạo token xem thử mốc giờ tương lai.',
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
      onNotify({
        kind: 'success',
        title: 'ĐỒNG BỘ TRẠNG THÁI CHIẾN DỊCH',
        message: `Đã chuyển chiến dịch "${selectedCampaign.name}" sang ${syncTargetStatus}${syncCascade ? ' (đồng bộ toàn bộ nhánh con)' : ''} & làm mới Storefront.`,
      });
      await onReloadCampaigns();
      await loadWorkspace(selectedCampaign.id, selectedCampaign);
    } else {
      onNotify({
        kind: 'error',
        title: 'ĐỒNG BỘ THẤT BẠI',
        message: res.error?.message || 'Không thể đồng bộ trạng thái chiến dịch.',
      });
    }
  };

  const handleExtendCampaign = async () => {
    if (!canManage || !selectedCampaign) return;
    const newEndsAt = toIsoOrNull(extendEndsAtLocal);
    if (!newEndsAt) {
      onNotify({
        kind: 'error',
        title: 'CHỌN MỐC GIA HẠN',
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
      onNotify({
        kind: 'success',
        title: 'GIA HẠN CHIẾN DỊCH THÀNH CÔNG',
        message: `Đã gia hạn đến ${formatVnDateTime(newEndsAt)} (Hero: ${d?.extendedHeroSlotIds?.length ?? 0}, Flash Sale: ${d?.extendedFlashSaleIds?.length ?? 0}, Voucher: ${d?.extendedPromotionIds?.length ?? 0}).`,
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
          reason: killSwitchReason.trim() || 'Gỡ khẩn cấp 1 chạm từ Master Workspace',
        }),
      },
    );
    setKillSwitchBusy(false);
    setKillSwitchOpen(false);

    if (res.ok) {
      const d = res.data;
      onNotify({
        kind: 'success',
        title: 'KILL-SWITCH ĐÃ KÍCH HOẠT',
        message: `Đã gỡ khẩn cấp "${selectedCampaign.name}" (${killSwitchTarget}) · Hero: ${d?.affectedHeroSlotIds?.length ?? 0}, Flash: ${d?.affectedFlashSaleIds?.length ?? 0}, Voucher: ${d?.affectedPromotionIds?.length ?? 0}, Editorial: ${d?.expiredEditorialIds?.length ?? 0} · Đã xóa cache Trang chủ 0s.`,
      });
      setKillSwitchReason('');
      await onReloadCampaigns();
      await loadWorkspace(selectedCampaign.id, selectedCampaign);
    } else {
      onNotify({
        kind: 'error',
        title: 'KILL-SWITCH THẤT BẠI',
        message: res.error?.message || 'Không thể kích hoạt gỡ khẩn cấp chiến dịch.',
      });
    }
  };

  // Theme tokens matching Admin Portal
  const cardCls = darkMode
    ? 'border-[#B08A4A]/30 bg-[#1A130E] text-[#FBF7EF]'
    : 'border-[#B08A4A]/25 bg-[#FFFDF9] text-[#1C1410]';
  const subCardCls = darkMode
    ? 'border-[#B08A4A]/25 bg-[#231912] text-[#FBF7EF]'
    : 'border-[#B08A4A]/20 bg-[#FBF7EF] text-[#1C1410]';
  const mutedCls = darkMode ? 'text-[#B4A391]' : 'text-[#7A6A5B]';
  const goldTextCls = darkMode ? 'text-[#EBCF8F]' : 'text-[#8A672C]';
  const inputCls = darkMode
    ? 'border-[#B08A4A]/35 bg-[#140E0A] text-[#FBF7EF] focus:border-[#EBCF8F]'
    : 'border-[#B08A4A]/35 bg-white text-[#1C1410] focus:border-[#1C1410]';
  const tableHeadCls = darkMode
    ? 'border-b border-[#B08A4A]/25 bg-[#241A13] text-[#EBCF8F]'
    : 'border-b border-[#B08A4A]/20 bg-[#F4EBDA]/75 text-[#8A672C]';

  if (campaigns.length === 0) {
    return (
      <section className={`rounded-3xl border p-8 text-center ${cardCls}`}>
        <p className={`text-xs ${mutedCls}`}>
          Chưa có chiến dịch nào. Hãy tạo Chiến dịch đầu tiên để kích hoạt Master Campaign Workspace &amp; Dynamic Hero Stage.
        </p>
      </section>
    );
  }

  const isCostRedacted = !isSuperAdmin || roas?.costRedacted === true;

  return (
    <div data-testid="campaign-master-workspace" className="space-y-6">
      {/* Selector & 1-Click Orchestration Control Bar */}
      <section className={`rounded-3xl border p-6 ${cardCls}`}>
        <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#B08A4A]/20 pb-4">
          <div className="min-w-0 flex-1">
            <p className={`ledger-eyebrow ${goldTextCls}`}>
              Master Campaign Workspace · Xương sống campaign_id &amp; Điều hành 1 chạm
            </p>
            <div className="mt-2 flex flex-wrap items-center gap-3">
              <select
                value={selectedCampaign?.id ?? ''}
                onChange={(e) => onSelectCampaignId(e.target.value)}
                aria-label="Chọn chiến dịch điều hành"
                className={`min-w-[260px] rounded-2xl border px-4 py-2 text-xs font-semibold outline-none ${inputCls}`}
              >
                {campaigns.map((c) => (
                  <option key={c.id} value={c.id}>
                    [{c.code}] {c.name} ({c.status})
                  </option>
                ))}
              </select>

              {selectedCampaign ? (
                <span className={`font-mono text-[11px] ${mutedCls}`}>
                  Giờ VN (Asia/Ho_Chi_Minh):{' '}
                  <strong className="whitespace-nowrap tabular-nums">
                    {formatVnDateTime(selectedCampaign.startsAt)} →{' '}
                    {formatVnDateTime(selectedCampaign.endsAt)}
                  </strong>
                </span>
              ) : null}
            </div>
          </div>

          <button
            type="button"
            disabled={loadingWorkspace || !selectedCampaign}
            onClick={() => {
              if (selectedCampaign) void loadWorkspace(selectedCampaign.id, selectedCampaign);
            }}
            className="shrink-0 rounded-full border border-[#B08A4A]/45 px-4 py-2 text-xs hover:bg-[#B08A4A]/10 disabled:opacity-50"
          >
            {loadingWorkspace ? 'Đang tải Workspace...' : 'Tải lại Workspace'}
          </button>
        </div>

        {/* 4 One-Click Master Controls: Time-Travel Preview, Sync Status, Extend, Kill-Switch */}
        <div className="mt-5 grid gap-4 md:grid-cols-2 xl:grid-cols-4">
          {/* 1. Time-Travel Preview */}
          <div className={`rounded-2xl border p-4 ${subCardCls}`}>
            <p className={`text-[10.5px] font-semibold uppercase tracking-[0.14em] ${goldTextCls}`}>
              1. Xem thử mốc giờ tương lai
            </p>
            <p className={`mt-1 text-[11px] ${mutedCls}`}>
              Cấp token HMAC &amp; mở Storefront tại mốc giờ giả lập (bypass cache).
            </p>
            <input
              type="datetime-local"
              value={previewAtLocal}
              onChange={(e) => setPreviewAtLocal(e.target.value)}
              aria-label="Mốc giờ Time-Travel Preview"
              className={`mt-2.5 w-full rounded-xl border px-3 py-1.5 font-mono text-[11px] outline-none ${inputCls}`}
            />
            <button
              type="button"
              data-testid="campaign-time-travel-preview-btn"
              disabled={previewBusy || !selectedCampaign}
              onClick={() => void handleTimeTravelPreview()}
              className={`mt-2.5 w-full rounded-full px-3.5 py-2 text-[11px] font-semibold uppercase tracking-[0.12em] disabled:opacity-50 ${
                darkMode
                  ? 'bg-[#EBCF8F] text-[#1C1410]'
                  : 'bg-[#1C1410] text-[#EBCF8F]'
              }`}
            >
              {previewBusy ? 'Đang tạo token...' : 'Time-Travel Preview ↗'}
            </button>
            {lastPreviewUrl ? (
              <a
                href={lastPreviewUrl}
                target="_blank"
                rel="noopener noreferrer"
                className={`mt-1.5 block truncate font-mono text-[10px] underline ${goldTextCls}`}
                title={lastPreviewUrl}
              >
                Mở lại link preview gần nhất
              </a>
            ) : null}
          </div>

          {/* 2. Sync Status */}
          <div className={`rounded-2xl border p-4 ${subCardCls}`}>
            <p className={`text-[10.5px] font-semibold uppercase tracking-[0.14em] ${goldTextCls}`}>
              2. Phát động / Tạm dừng Đồng bộ
            </p>
            <p className={`mt-1 text-[11px] ${mutedCls}`}>
              Đồng bộ trạng thái Chiến dịch &amp; Hero/Flash/Voucher con (<code>sync-status</code>).
            </p>
            <select
              value={syncTargetStatus}
              onChange={(e) => setSyncTargetStatus(e.target.value as CampaignStatus)}
              aria-label="Chọn trạng thái đồng bộ"
              className={`mt-2.5 w-full rounded-xl border px-3 py-1.5 text-xs outline-none ${inputCls}`}
            >
              <option value={CampaignStatus.ACTIVE}>ACTIVE — Phát động LIVE</option>
              <option value={CampaignStatus.SCHEDULED}>SCHEDULED — Lên lịch</option>
              <option value={CampaignStatus.PAUSED}>PAUSED — Tạm dừng</option>
              <option value={CampaignStatus.ENDED}>ENDED — Kết thúc</option>
            </select>
            <label className="mt-2 flex items-center gap-1.5 text-[11px]">
              <input
                type="checkbox"
                checked={syncCascade}
                onChange={(e) => setSyncCascade(e.target.checked)}
                className="accent-[#8A672C]"
              />
              <span>Đồng bộ toàn bộ tài nguyên con</span>
            </label>
            <button
              type="button"
              data-testid="campaign-sync-status-btn"
              disabled={!canManage || syncBusy || !selectedCampaign}
              onClick={() => void handleSyncStatus()}
              className="mt-2 w-full rounded-full border border-[#B08A4A] bg-[#B08A4A]/15 px-3.5 py-2 text-[11px] font-semibold uppercase tracking-[0.12em] hover:bg-[#B08A4A]/25 disabled:opacity-45"
            >
              {syncBusy ? 'Đang đồng bộ...' : 'Đồng bộ trạng thái'}
            </button>
          </div>

          {/* 3. Quick Extend */}
          <div className={`rounded-2xl border p-4 ${subCardCls}`}>
            <p className={`text-[10.5px] font-semibold uppercase tracking-[0.14em] ${goldTextCls}`}>
              3. Gia hạn nhanh (Extend)
            </p>
            <div className="mt-1.5 flex flex-wrap gap-1">
              {[
                { label: '+24h', hours: 24 },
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
                        new Date(Math.max(base, Date.now()) + opt.hours * 3600_000).toISOString(),
                      ),
                    );
                  }}
                  className="rounded-full border border-[#B08A4A]/35 px-2 py-0.5 text-[10px] hover:border-[#B08A4A]"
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
              className={`mt-2 w-full rounded-xl border px-3 py-1.5 font-mono text-[11px] outline-none ${inputCls}`}
            />
            <label className="mt-1.5 flex items-center gap-1.5 text-[11px]">
              <input
                type="checkbox"
                checked={extendCascade}
                onChange={(e) => setExtendCascade(e.target.checked)}
                className="accent-[#8A672C]"
              />
              <span>Gia hạn kèm Hero / Flash / Voucher</span>
            </label>
            <button
              type="button"
              data-testid="campaign-extend-btn"
              disabled={!canManage || extendBusy || !selectedCampaign}
              onClick={() => void handleExtendCampaign()}
              className="mt-2 w-full rounded-full border border-emerald-600/45 bg-emerald-600/12 px-3.5 py-2 text-[11px] font-semibold uppercase tracking-[0.12em] text-emerald-700 hover:bg-emerald-600/20 disabled:opacity-45 dark:text-emerald-300"
            >
              {extendBusy ? 'Đang gia hạn...' : 'Gia hạn Chiến dịch'}
            </button>
          </div>

          {/* 4. Emergency Kill-Switch */}
          <div
            className={`rounded-2xl border p-4 ${
              darkMode
                ? 'border-rose-500/45 bg-rose-950/35 text-rose-100'
                : 'border-[#8B2E2E]/35 bg-[#FFF5F4] text-[#5B1C1C]'
            }`}
          >
            <p className="text-[10.5px] font-semibold uppercase tracking-[0.14em] text-[#8B2E2E] dark:text-rose-300">
              4. Gỡ khẩn cấp 1 chạm (Kill-Switch)
            </p>
            <p className="mt-1 text-[11px] opacity-85">
              Dừng ngay Hero Video, Flash Sale, Voucher, Banner &amp; xóa cache Storefront trong 0 giây.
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
                  aria-label="Trạng thái sau Kill-Switch"
                  className={`w-full rounded-xl border px-2.5 py-1 text-xs outline-none ${inputCls}`}
                >
                  <option value={CampaignStatus.PAUSED}>PAUSED (Tạm gỡ khẩn cấp)</option>
                  <option value={CampaignStatus.ENDED}>ENDED (Đóng hẳn chiến dịch)</option>
                </select>
                <input
                  type="text"
                  value={killSwitchReason}
                  onChange={(e) => setKillSwitchReason(e.target.value)}
                  placeholder="Lý do gỡ khẩn cấp (ghi Audit Log)..."
                  className={`w-full rounded-xl border px-2.5 py-1 text-xs outline-none ${inputCls}`}
                />
                <div className="flex gap-1.5">
                  <button
                    type="button"
                    data-testid="campaign-kill-switch-confirm-btn"
                    disabled={!canManage || killSwitchBusy}
                    onClick={() => void handleKillSwitch()}
                    className="flex-1 rounded-full bg-[#8B2E2E] px-3 py-1.5 text-[11px] font-semibold text-white hover:opacity-90 disabled:opacity-50"
                  >
                    {killSwitchBusy ? 'Đang gỡ...' : 'Xác nhận Kill-Switch'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setKillSwitchOpen(false)}
                    className="rounded-full border border-current/30 px-3 py-1.5 text-[11px]"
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
                className="mt-4 w-full rounded-full bg-[#8B2E2E] px-3.5 py-2 text-[11px] font-semibold uppercase tracking-[0.12em] text-white hover:opacity-90 disabled:opacity-45"
              >
                Gỡ khẩn cấp (Kill-Switch)
              </button>
            )}
          </div>
        </div>
      </section>

      {/* 6 Connected Sub-Branches Overview Grid */}
      <section className={`rounded-3xl border p-6 ${cardCls}`}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className={`ledger-eyebrow ${goldTextCls}`}>
              6 Nhánh con đồng bộ theo campaign_id · GET /api/v1/admin/campaigns/:id/workspace
            </p>
            <h3 className="font-editorial mt-1 text-2xl">
              Toàn cảnh tài nguyên gắn Chiến dịch &ldquo;{selectedCampaign?.name}&rdquo;
            </h3>
          </div>
        </div>

        <div className="mt-4 grid gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
          {[
            {
              key: 'hero',
              title: '1. Video & Hero Trang chủ',
              count: workspace?.heroSlots?.length ?? 0,
              desc: (() => {
                const first = workspace?.heroSlots?.[0];
                if (!first) return 'Chưa gắn Video/Poster Sân khấu Trang chủ';
                const target = resolveHeroSlotTargetDisplay(first);
                if (target.isBrandLine && target.lineName) {
                  return `${first.headlineVi} · Đích: ${target.brandName ? `${target.brandName} — ` : ''}${target.lineName}`;
                }
                return first.headlineVi;
              })(),
              cta: 'Mở Video & Hero Trang chủ →',
              onClick: handleOpenInHeroHub,
            },
            {
              key: 'flash',
              title: '2. Flash Sale SKU',
              count: workspace?.flashSales?.length ?? 0,
              desc:
                workspace?.flashSales?.length
                  ? `${workspace.flashSales.reduce((s, f) => s + (f.items?.length ?? 0), 0)} SKU khóa suất`
                  : 'Chưa có khung giờ Flash Sale gắn chiến dịch',
              cta: 'Mở tab Flash Sale →',
              onClick: () => onSwitchSubSection('flash-sales'),
            },
            {
              key: 'vouchers',
              title: '3. Voucher Chiến dịch',
              count: workspace?.promotions?.length ?? 0,
              desc:
                workspace?.promotions?.slice(0, 3).map((p) => p.code).join(', ') ||
                'Chưa gắn mã Voucher / Rule Engine v2',
              cta: 'Mở Khuyến mãi & HITL →',
              onClick: () => onNavigateTab?.('promotions'),
            },
            {
              key: 'kol',
              title: '4. KOL & Seeding / Quyết toán',
              count: workspace?.kolAffiliates?.length ?? 0,
              desc: `${workspace?.kolSeedings?.length ?? 0} đơn Seeding 0₫ · ${workspace?.kolSettlements?.length ?? 0} phiếu quyết toán`,
              cta: 'Mở Affiliate KOL 4 Tầng →',
              onClick: () => onNavigateTab?.('affiliates'),
            },
            {
              key: 'editorial',
              title: '5. Bài Lookbook & MXH',
              count:
                (workspace?.editorialArticles?.length ?? 0) +
                (workspace?.socialPosts?.length ?? 0),
              desc: `${workspace?.editorialArticles?.length ?? 0} bài Editorial · ${workspace?.socialPosts?.length ?? 0} bài đăng MXH`,
              cta: 'Mở Editorial & MXH →',
              onClick: () => onNavigateTab?.('campaign'),
            },
            {
              key: 'remarketing',
              title: '6. Broadcast & Remarketing',
              count:
                (workspace?.broadcasts?.length ?? 0) +
                (workspace?.remarketingStats?.totalEnrollments ?? 0),
              desc: `${workspace?.broadcasts?.length ?? 0} Broadcast RFM · ${workspace?.remarketingStats?.convertedCount ?? 0} chuyển đổi 6-Flow`,
              cta: 'Mở Remarketing & RFM →',
              onClick: () => onNavigateTab?.('marketing-automation'),
            },
          ].map((branch) => (
            <div
              key={branch.key}
              className={`flex flex-col justify-between rounded-2xl border p-4 ${subCardCls}`}
            >
              <div>
                <div className="flex items-center justify-between gap-2">
                  <p className={`text-xs font-semibold ${goldTextCls}`}>{branch.title}</p>
                  <span className="whitespace-nowrap rounded-full bg-[#1C1410] px-2.5 py-0.5 font-mono text-[11px] font-bold tabular-nums text-[#EBCF8F]">
                    {branch.count}
                  </span>
                </div>
                <p className={`mt-1.5 line-clamp-2 text-[11.5px] ${mutedCls}`} title={branch.desc}>
                  {branch.desc}
                </p>
              </div>
              <button
                type="button"
                onClick={branch.onClick}
                className="mt-3 self-start rounded-full border border-[#B08A4A]/40 px-3 py-1 text-[11px] font-medium hover:border-[#B08A4A]"
              >
                {branch.cta}
              </button>
            </div>
          ))}
        </div>
      </section>

      {/* VIDEO & HERO STAGE SUMMARY CARD (Single Source of Truth in Video & Hero Trang chủ) */}
      <section
        id="dynamic-hero-stage-editor"
        data-testid="dynamic-hero-stage-panel"
        className={`rounded-3xl border p-6 ${cardCls}`}
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#B08A4A]/20 pb-4">
          <div>
            <p className={`ledger-eyebrow ${goldTextCls}`}>
              Video &amp; Sân khấu Trang chủ gắn với Chiến dịch này
            </p>
            <h3 className="font-editorial mt-1 text-2xl">
              Tóm tắt Video Hero ({heroSlots.length})
            </h3>
            <p className={`mt-1 text-xs ${mutedCls}`}>
              Mọi thao tác tải video MP4/WebM, ảnh Poster, đổi màu Mood và hẹn giờ phát sóng đều
              được tập trung tại mục <strong>Video &amp; Hero Trang chủ</strong> để tránh chỉnh sửa
              trùng lặp ở nhiều nơi.
            </p>
          </div>
          <button
            type="button"
            data-testid="campaign-open-hero-hub-btn"
            onClick={handleOpenInHeroHub}
            className={`shrink-0 rounded-full px-5 py-2 text-xs font-semibold uppercase tracking-[0.12em] ${
              darkMode
                ? 'bg-[#EBCF8F] text-[#1C1410]'
                : 'bg-[#1C1410] text-[#EBCF8F]'
            }`}
          >
            Quản lý / Đổi Video tại Video &amp; Hero Trang chủ →
          </button>
        </div>

        {heroSlots.length > 0 ? (
          <div className="mt-4 overflow-hidden rounded-2xl border border-[#B08A4A]/20">
            <div className="w-full overflow-x-auto">
              <table className="w-full min-w-[720px] text-left text-xs">
                <thead className={tableHeadCls}>
                  <tr>
                    <th className="px-4 py-2.5 font-semibold uppercase tracking-[0.12em]">
                      Xem trước &amp; Tiêu đề
                    </th>
                    <th className="px-3 py-2.5 font-semibold uppercase tracking-[0.12em]">
                      Thương hiệu &amp; Dòng SP đích
                    </th>
                    <th className="whitespace-nowrap px-3 py-2.5 font-semibold uppercase tracking-[0.12em]">
                      Media / Hiệu quả
                    </th>
                    <th className="whitespace-nowrap px-3 py-2.5 font-semibold uppercase tracking-[0.12em]">
                      Ưu tiên
                    </th>
                    <th className="whitespace-nowrap px-3 py-2.5 font-semibold uppercase tracking-[0.12em]">
                      Khung giờ VN
                    </th>
                    <th className="whitespace-nowrap px-3 py-2.5 font-semibold uppercase tracking-[0.12em]">
                      Trạng thái
                    </th>
                    <th className="whitespace-nowrap px-4 py-2.5 text-right font-semibold uppercase tracking-[0.12em]">
                      Thao tác
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#B08A4A]/15">
                  {heroSlotsPag.paginatedItems.map((slot) => {
                    const hasVideo = Boolean(slot.videoDesktopUrl?.trim());
                    const target = resolveHeroSlotTargetDisplay(slot);
                    const metrics = formatHeroMetricsSummary(slot.metrics);
                    return (
                      <tr key={slot.id}>
                        <td className="px-4 py-2.5">
                          <div className="flex items-center gap-3">
                            <div className="relative h-10 w-16 shrink-0 overflow-hidden rounded-lg border border-[#B08A4A]/35 bg-[#16100C]">
                              {slot.posterImageUrl ? (
                                <img
                                  src={slot.posterImageUrl}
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
                              <span className="inline-block whitespace-nowrap rounded-full border border-[#B08A4A]/35 px-2 py-0.5 text-[10px]">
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
                          <p>{hasVideo ? '▶ Video + Poster' : '🖼 Chỉ Poster'}</p>
                          <p className={`mt-0.5 text-[10px] ${mutedCls}`}>
                            Xem {metrics.impressions.toLocaleString('vi-VN')} · CTR {metrics.ctrLabel}
                          </p>
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 font-mono text-[11px] tabular-nums">
                          P={slot.priority}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 font-mono text-[10.5px] tabular-nums">
                          {formatVnDateTime(slot.startsAt)} →{' '}
                          {formatVnDateTime(slot.endsAt)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5">
                          <span className="rounded-full border border-[#B08A4A]/35 px-2.5 py-0.5 text-[10px] font-semibold">
                            {HERO_STATUS_VI[slot.status] ?? slot.status}
                          </span>
                        </td>
                        <td className="whitespace-nowrap px-4 py-2.5 text-right">
                          <button
                            type="button"
                            onClick={handleOpenInHeroHub}
                            className="shrink-0 whitespace-nowrap rounded-full border border-[#B08A4A]/45 px-3 py-1 text-[11px] hover:bg-[#B08A4A]/15"
                          >
                            Sửa tại Trung tâm →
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
              itemLabel="video Hero"
              compact
            />
          </div>
        ) : (
          <div
            className={`mt-4 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-dashed border-[#B08A4A]/40 p-4 text-xs ${subCardCls}`}
          >
            <p className={mutedCls}>
              Chiến dịch này chưa có Video/Poster riêng cho Trang chủ (khi chạy sẽ giữ nguyên
              Video Mặc định của thương hiệu).
            </p>
            <button
              type="button"
              onClick={handleOpenInHeroHub}
              className="shrink-0 rounded-full border border-[#B08A4A]/50 px-3.5 py-1.5 text-[11px] font-semibold hover:bg-[#B08A4A]/15"
            >
              + Gắn Video Hero cho chiến dịch này →
            </button>
          </div>
        )}
      </section>

      {/* TRUE NET CAMPAIGN ROAS CARD (Layer-5 Cost Redaction Enforced) */}
      <section
        data-testid="true-net-campaign-roas-card"
        className={`rounded-3xl border p-6 ${cardCls}`}
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#B08A4A]/20 pb-4">
          <div>
            <p className={`ledger-eyebrow ${goldTextCls}`}>
              Tài chính Chiến dịch · True Net Campaign ROAS (Layer-5 RBAC)
            </p>
            <h3 className="font-editorial mt-1 text-2xl">
              Hiệu quả Doanh thu, Chi phí &amp; Biên lợi nhuận Chiến dịch
            </h3>
          </div>
          {isCostRedacted ? (
            <span
              data-testid="layer5-cost-redacted-badge"
              className="rounded-full border border-amber-500/45 bg-amber-500/15 px-3.5 py-1 text-[11px] font-semibold text-amber-800 dark:text-amber-300"
            >
              Đã ẩn giá vốn (Layer-5)
            </span>
          ) : (
            <span className="rounded-full border border-emerald-500/45 bg-emerald-500/15 px-3.5 py-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
              SUPER_ADMIN · Full True Net ROAS
            </span>
          )}
        </div>

        {roas ? (
          <div className="mt-4 space-y-5">
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className={`rounded-2xl border p-4 ${subCardCls}`}>
                <p className={`text-[10.5px] uppercase tracking-[0.12em] ${mutedCls}`}>
                  Doanh thu Ròng ({roas.ordersCount} đơn)
                </p>
                <p className="mt-1 whitespace-nowrap font-mono text-xl font-bold tabular-nums">
                  {formatVnd(roas.netRevenueVnd)}
                </p>
                <p className={`mt-1 text-[11px] ${mutedCls}`}>
                  Gộp: {formatVnd(roas.grossRevenueVnd)} · Hoàn RMA: {formatVnd(roas.rmaRefundVnd)}
                </p>
              </div>

              <div className={`rounded-2xl border p-4 ${subCardCls}`}>
                <p className={`text-[10.5px] uppercase tracking-[0.12em] ${mutedCls}`}>
                  Chi phí Khuyến mãi &amp; KOL
                </p>
                <p className="mt-1 whitespace-nowrap font-mono text-xl font-bold tabular-nums">
                  {formatVnd(roas.totalMarketingSpendVnd)}
                </p>
                <p className={`mt-1 text-[11px] ${mutedCls}`}>
                  Giảm giá: {formatVnd(roas.flashSaleAndVoucherDiscountVnd)} · KOL:{' '}
                  {formatVnd(roas.kolCommissionVnd + roas.kolCastingAndKpiVnd)}
                </p>
              </div>

              <div className={`rounded-2xl border p-4 ${subCardCls}`}>
                <p className={`text-[10.5px] uppercase tracking-[0.12em] ${mutedCls}`}>
                  Gross ROAS
                </p>
                <p className={`mt-1 whitespace-nowrap font-mono text-xl font-bold tabular-nums ${goldTextCls}`}>
                  {typeof roas.grossRoas === 'number' ? `${roas.grossRoas.toFixed(2)}x` : '—'}
                </p>
                <p className={`mt-1 text-[11px] ${mutedCls}`}>
                  Đơn hủy/RMA: {roas.cancelledOrRmaOrdersCount}
                </p>
              </div>

              {isCostRedacted ? (
                <div className={`rounded-2xl border border-amber-500/35 p-4 ${subCardCls}`}>
                  <p className={`text-[10.5px] uppercase tracking-[0.12em] ${mutedCls}`}>
                    Giá vốn WAC &amp; Lợi nhuận ròng
                  </p>
                  <p className="mt-2 inline-flex rounded-full border border-amber-500/40 bg-amber-500/15 px-3 py-1 text-xs font-semibold text-amber-800 dark:text-amber-300">
                    Đã ẩn giá vốn (Layer-5)
                  </p>
                  <p className={`mt-1.5 text-[11px] ${mutedCls}`}>
                    Chỉ SUPER_ADMIN xem WAC, Seeding COGS &amp; True Net ROAS.
                  </p>
                </div>
              ) : (
                <div className={`rounded-2xl border border-emerald-500/35 p-4 ${subCardCls}`}>
                  <p className={`text-[10.5px] uppercase tracking-[0.12em] ${mutedCls}`}>
                    True Net Profit / True Net ROAS
                  </p>
                  <p className="mt-1 whitespace-nowrap font-mono text-xl font-bold tabular-nums text-emerald-600 dark:text-emerald-300">
                    {formatVnd(roas.trueNetProfitVnd)}{' '}
                    <span className="text-sm">
                      ({typeof roas.trueNetRoas === 'number' ? `${roas.trueNetRoas.toFixed(2)}x` : '—'})
                    </span>
                  </p>
                  <p className={`mt-1 text-[11px] ${mutedCls}`}>
                    COGS WAC: {formatVnd(roas.cogsWacVnd)} · Seeding COGS:{' '}
                    {formatVnd(roas.seedingCogsVnd)}
                  </p>
                </div>
              )}
            </div>

            {/* Per-KOL ROAS Table (Paginated) */}
            {roasByKol.length > 0 ? (
              <div className="overflow-hidden rounded-2xl border border-[#B08A4A]/20">
                <div className="w-full overflow-x-auto">
                  <table className="w-full min-w-[780px] text-left text-xs">
                    <thead className={tableHeadCls}>
                      <tr>
                        <th className="px-4 py-2.5 font-semibold uppercase tracking-[0.12em]">KOL / Affiliate</th>
                        <th className="px-3 py-2.5 font-semibold uppercase tracking-[0.12em]">Đơn hàng</th>
                        <th className="px-3 py-2.5 font-semibold uppercase tracking-[0.12em]">Doanh thu ròng</th>
                        <th className="px-3 py-2.5 font-semibold uppercase tracking-[0.12em]">Hoa hồng + Cát-xê</th>
                        {!isCostRedacted ? (
                          <>
                            <th className="px-3 py-2.5 font-semibold uppercase tracking-[0.12em]">COGS + Seeding</th>
                            <th className="px-4 py-2.5 text-right font-semibold uppercase tracking-[0.12em]">True Net Profit / ROAS</th>
                          </>
                        ) : (
                          <th className="px-4 py-2.5 text-right font-semibold uppercase tracking-[0.12em]">Giá vốn (Layer-5)</th>
                        )}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#B08A4A]/15">
                      {roasByKolPag.paginatedItems.map((row) => (
                        <tr key={row.affiliateId}>
                          <td className="px-4 py-2.5">
                            <p className="max-w-[200px] truncate font-semibold" title={row.displayName}>
                              {row.displayName}
                            </p>
                            <p className={`font-mono text-[10.5px] ${mutedCls}`}>
                              {row.affiliateCode} {row.tierLevel ? `· ${row.tierLevel}` : ''}
                            </p>
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 font-mono tabular-nums">
                            {row.ordersCount}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 font-mono tabular-nums">
                            {formatVnd(row.netRevenueVnd)}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2.5 font-mono tabular-nums">
                            {formatVnd(row.commissionVnd + row.castingFeeVnd + row.kpiBonusVnd)}
                          </td>
                          {!isCostRedacted && !row.costRedacted ? (
                            <>
                              <td className="whitespace-nowrap px-3 py-2.5 font-mono tabular-nums">
                                {formatVnd((row.cogsWacVnd ?? 0) + (row.seedingCogsVnd ?? 0))}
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
                                Đã ẩn giá vốn (Layer-5)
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
                  itemLabel="KOL tham gia"
                  compact
                />
              </div>
            ) : null}
          </div>
        ) : (
          <p className={`mt-4 text-xs ${mutedCls}`}>
            {loadingWorkspace
              ? 'Đang tính toán True Net Campaign ROAS...'
              : 'Chưa có dữ liệu doanh thu/ROAS cho chiến dịch này.'}
          </p>
        )}
      </section>
    </div>
  );
}
