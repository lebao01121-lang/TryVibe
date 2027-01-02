'use client';

import { useMemo, useState, type FormEvent } from 'react';
import {
  KolVideoPayoutStatus,
  KolVideoPlatform,
  type KolAffiliateDto,
  type KolVideoSubmissionDto,
  type KolViewRewardRuleDto,
  type ProductSpuDto,
} from '@atelier/contracts';
import { AdminModalShell } from '@/components/AdminModalShell';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import { formatVnd as FORMAT_VND } from '@/lib/admin-format';
import { adminFetch, isSafeExternalHttpUrl } from '@/lib/api-client';
import type { AffiliateReferralNotifyPayload } from '../AffiliateReferralTab';
import type { CampaignOptionLite } from './KolKpiContractsPanel';
import {
  KOL_VIDEO_PAYOUT_STATUS_LABEL_VI,
  KOL_VIDEO_PLATFORM_LABEL_VI,
  parseHashtagInputList,
  validateOfficialHttpsVideoUrl,
} from './kol-affiliate-helpers';

export interface KolVideoViewRewardsPanelProps {
  videos: readonly KolVideoSubmissionDto[];
  rules: readonly KolViewRewardRuleDto[];
  affiliates: readonly KolAffiliateDto[];
  products: readonly ProductSpuDto[];
  campaigns: readonly CampaignOptionLite[];
  canManage: boolean;
  canApprovePayout: boolean;
  darkMode: boolean;
  loading: boolean;
  onRefresh: () => Promise<void>;
  onNotify: (payload: AffiliateReferralNotifyPayload) => void;
}

interface ViewTierDraft {
  minViews: string;
  rewardVnd: string;
  labelVi: string;
}

const DEFAULT_VIEW_TIERS: ViewTierDraft[] = [
  { minViews: '50000', rewardVnd: '300000', labelVi: 'Đạt 50.000 lượt xem thực' },
  { minViews: '200000', rewardVnd: '1200000', labelVi: 'Đạt 200.000 lượt xem thực' },
  { minViews: '1000000', rewardVnd: '5000000', labelVi: 'Đạt 1.000.000 lượt xem thực' },
];

export function KolVideoViewRewardsPanel({
  videos,
  rules,
  affiliates,
  products,
  campaigns,
  canManage,
  canApprovePayout,
  darkMode,
  loading,
  onRefresh,
  onNotify,
}: KolVideoViewRewardsPanelProps) {
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | KolVideoPayoutStatus>('ALL');
  const [affiliateFilter, setAffiliateFilter] = useState('ALL');
  const [busyVideoId, setBusyVideoId] = useState<string | null>(null);

  // Rule Configuration Slide-Over Drawer
  const [ruleDrawerOpen, setRuleDrawerOpen] = useState(false);
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null);
  const [ruleSaving, setRuleSaving] = useState(false);
  const [ruleTitleVi, setRuleTitleVi] = useState('');
  const [ruleCampaignId, setRuleCampaignId] = useState('');
  const [ruleHashtagsText, setRuleHashtagsText] = useState('#tryvibe');
  const [ruleMinPublicDays, setRuleMinPublicDays] = useState('7');
  const [ruleMinEngagementPct, setRuleMinEngagementPct] = useState('1');
  const [ruleMinClicks, setRuleMinClicks] = useState('5');
  const [ruleMinOrders, setRuleMinOrders] = useState('0');
  const [ruleMaxCapVnd, setRuleMaxCapVnd] = useState('5000000');
  const [ruleIsActive, setRuleIsActive] = useState(true);
  const [ruleTiers, setRuleTiers] = useState<ViewTierDraft[]>(DEFAULT_VIEW_TIERS);

  // Admin Record KOL Video Slide-Over Drawer
  const [videoDrawerOpen, setVideoDrawerOpen] = useState(false);
  const [videoSaving, setVideoSaving] = useState(false);
  const [vidAffiliateId, setVidAffiliateId] = useState('');
  const [vidPlatform, setVidPlatform] = useState<KolVideoPlatform>(KolVideoPlatform.TIKTOK);
  const [vidRuleId, setVidRuleId] = useState('');
  const [vidProductId, setVidProductId] = useState('');
  const [vidUrl, setVidUrl] = useState('');
  const [vidCaption, setVidCaption] = useState('');
  const [vidPublishedAt, setVidPublishedAt] = useState('');
  const [vidViews, setVidViews] = useState('0');
  const [vidLikes, setVidLikes] = useState('0');
  const [vidComments, setVidComments] = useState('0');
  const [vidShares, setVidShares] = useState('0');

  const affiliateById = useMemo(() => {
    const map = new Map<string, KolAffiliateDto>();
    for (const a of affiliates) map.set(a.id, a);
    return map;
  }, [affiliates]);

  const filteredVideos = useMemo(() => {
    const q = search.trim().toLowerCase();
    return videos.filter((v) => {
      if (affiliateFilter !== 'ALL' && v.affiliateId !== affiliateFilter) return false;
      if (statusFilter !== 'ALL' && v.payoutStatus !== statusFilter) return false;
      if (!q) return true;
      const aff = affiliateById.get(v.affiliateId);
      const hay = [
        v.videoUrl,
        v.captionText,
        v.affiliateCode ?? aff?.code ?? '',
        v.affiliateName ?? aff?.displayName ?? '',
        v.productName ?? '',
        ...(v.detectedHashtags ?? []),
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [videos, affiliateFilter, statusFilter, search, affiliateById]);

  const videosPag = usePagination(filteredVideos, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [search, statusFilter, affiliateFilter],
  });

  const rulesPag = usePagination(rules, {
    defaultPageSize: 5,
    pageSizeOptions: [5, 10, 20, 50],
    resetDeps: [ruleDrawerOpen],
  });

  const openNewRuleForm = () => {
    setEditingRuleId(null);
    setRuleTitleVi('Quy tắc thưởng lượt xem & hashtag #tryvibe');
    setRuleCampaignId('');
    setRuleHashtagsText('#tryvibe');
    setRuleMinPublicDays('7');
    setRuleMinEngagementPct('1');
    setRuleMinClicks('5');
    setRuleMinOrders('0');
    setRuleMaxCapVnd('5000000');
    setRuleIsActive(true);
    setRuleTiers(DEFAULT_VIEW_TIERS);
    setRuleDrawerOpen(true);
  };

  const loadRuleIntoForm = (rule: KolViewRewardRuleDto) => {
    setEditingRuleId(rule.id);
    setRuleTitleVi(rule.titleVi);
    setRuleCampaignId(rule.campaignId ?? '');
    setRuleHashtagsText((rule.requiredHashtags ?? ['#tryvibe']).join(', '));
    setRuleMinPublicDays(String(rule.minPublicDays ?? 7));
    setRuleMinEngagementPct(String(Number(((rule.minEngagementRateBps ?? 100) / 100).toFixed(2))));
    setRuleMinClicks(String(rule.minShortlinkClicks ?? 5));
    setRuleMinOrders(String(rule.minAttributedOrders ?? 0));
    setRuleMaxCapVnd(String(rule.maxRewardCapPerVideoVnd ?? 5_000_000));
    setRuleIsActive(rule.isActive !== false);
    setRuleTiers(
      (rule.viewTiers ?? []).length > 0
        ? rule.viewTiers.map((t) => ({
            minViews: String(t.minViews),
            rewardVnd: String(t.rewardVnd),
            labelVi: t.labelVi,
          }))
        : DEFAULT_VIEW_TIERS,
    );
  };

  const handleSaveRule = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canManage) return;
    if (ruleTitleVi.trim().length < 2) {
      onNotify({
        kind: 'error',
        title: 'THIẾU TÊN QUY TẮC',
        message: 'Vui lòng nhập tên quy tắc bậc thưởng lượt xem.',
      });
      return;
    }

    const parsedTiers = ruleTiers
      .map((t) => {
        const minViews = Math.max(0, Math.round(Number(t.minViews || 0)));
        const rewardVnd = Math.max(0, Math.round(Number(t.rewardVnd || 0)));
        return {
          minViews,
          rewardVnd,
          labelVi:
            t.labelVi.trim() || `Đạt ${minViews.toLocaleString('vi-VN')} lượt xem thực`,
        };
      })
      .filter((t) => t.minViews > 0)
      .sort((a, b) => a.minViews - b.minViews);

    if (parsedTiers.length === 0) {
      onNotify({
        kind: 'error',
        title: 'THIẾU BẬC THƯỞNG LƯỢT XEM',
        message: 'Cần cấu hình ít nhất 1 mốc lượt xem lớn hơn 0.',
      });
      return;
    }

    const payload = {
      titleVi: ruleTitleVi.trim(),
      campaignId: ruleCampaignId || null,
      requiredHashtags: parseHashtagInputList(ruleHashtagsText),
      minPublicDays: Math.min(90, Math.max(0, Math.round(Number(ruleMinPublicDays || 7)))),
      minEngagementRateBps: Math.min(
        10000,
        Math.max(0, Math.round(Number(ruleMinEngagementPct || 1) * 100)),
      ),
      minShortlinkClicks: Math.max(0, Math.round(Number(ruleMinClicks || 0))),
      minAttributedOrders: Math.max(0, Math.round(Number(ruleMinOrders || 0))),
      maxRewardCapPerVideoVnd: Math.max(0, Math.round(Number(ruleMaxCapVnd || 5_000_000))),
      viewTiers: parsedTiers,
      isActive: ruleIsActive,
    };

    setRuleSaving(true);
    const res = await adminFetch<unknown>(
      editingRuleId
        ? `/api/v1/admin/kol-view-rules/${encodeURIComponent(editingRuleId)}`
        : '/api/v1/admin/kol-view-rules',
      {
        method: editingRuleId ? 'PATCH' : 'POST',
        body: JSON.stringify(payload),
      },
    );
    setRuleSaving(false);

    if (res.ok) {
      setRuleDrawerOpen(false);
      onNotify({
        kind: 'success',
        title: editingRuleId ? 'ĐÃ CẬP NHẬT QUY TẮC THƯỞNG VIEW' : 'ĐÃ TẠO QUY TẮC THƯỞNG VIEW',
        message: `Đã lưu quy tắc "${payload.titleVi}" với trần thưởng ${FORMAT_VND(payload.maxRewardCapPerVideoVnd)}/video.`,
      });
      await onRefresh();
    } else {
      onNotify({
        kind: 'error',
        title: 'LƯU QUY TẮC THẤT BẠI',
        message: res.error?.message || 'Không thể lưu quy tắc thưởng lượt xem.',
      });
    }
  };

  const openRecordVideoDrawer = () => {
    setVidAffiliateId(affiliates[0]?.id ?? '');
    setVidPlatform(KolVideoPlatform.TIKTOK);
    setVidRuleId(rules.find((r) => r.isActive)?.id ?? '');
    setVidProductId('');
    setVidUrl('');
    setVidCaption('#tryvibe ');
    setVidPublishedAt('');
    setVidViews('0');
    setVidLikes('0');
    setVidComments('0');
    setVidShares('0');
    setVideoDrawerOpen(true);
  };

  const handleRecordVideo = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canManage || !vidAffiliateId) return;
    const urlCheck = validateOfficialHttpsVideoUrl(vidUrl);
    if (!urlCheck.valid) {
      onNotify({
        kind: 'error',
        title: 'ĐƯỜNG DẪN VIDEO CHƯA HỢP LỆ',
        message: urlCheck.errorVi || 'Vui lòng nhập đúng đường dẫn HTTPS chính thức.',
      });
      return;
    }

    setVideoSaving(true);
    const res = await adminFetch<KolVideoSubmissionDto>('/api/v1/admin/kol-videos', {
      method: 'POST',
      body: JSON.stringify({
        affiliateId: vidAffiliateId,
        platform: urlCheck.detectedPlatform || vidPlatform,
        videoUrl: urlCheck.normalizedUrl,
        ruleId: vidRuleId || null,
        productId: vidProductId || null,
        captionText: vidCaption.trim(),
        publishedAt: vidPublishedAt ? new Date(vidPublishedAt).toISOString() : undefined,
        viewsCount: Math.max(0, Math.round(Number(vidViews || 0))),
        likesCount: Math.max(0, Math.round(Number(vidLikes || 0))),
        commentsCount: Math.max(0, Math.round(Number(vidComments || 0))),
        sharesCount: Math.max(0, Math.round(Number(vidShares || 0))),
      }),
    });
    setVideoSaving(false);

    if (res.ok) {
      setVideoDrawerOpen(false);
      onNotify({
        kind: 'success',
        title: 'ĐÃ GHI NHẬN & ĐỐI SOÁT VIDEO KOL',
        message: res.data?.anomalyFlag
          ? 'Video đã được ghi nhận và gắn cảnh báo nghi vấn buff view để chờ quản trị duyệt tay.'
          : 'Hệ thống đã tự động kiểm tra #hashtag và 3 cổng chống buff view ảo.',
      });
      await onRefresh();
    } else {
      onNotify({
        kind: 'error',
        title: 'GHI NHẬN VIDEO THẤT BẠI',
        message: res.error?.message || 'Không thể ghi nhận video quảng bá KOL.',
      });
    }
  };

  const handleReviewVideo = async (
    video: KolVideoSubmissionDto,
    action: 'APPROVE' | 'REJECT',
  ) => {
    if (action === 'APPROVE' && !canApprovePayout) {
      onNotify({
        kind: 'error',
        title: 'YÊU CẦU QUẢN TRỊ CAO NHẤT + 2FA',
        message:
          'Chỉ Quản trị cao nhất đã xác thực 2FA mới được duyệt mở khóa chi trả video có cảnh báo.',
      });
      return;
    }
    setBusyVideoId(video.id);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/kol-videos/${encodeURIComponent(video.id)}/review`,
      {
        method: 'POST',
        body: JSON.stringify({
          payoutStatus:
            action === 'APPROVE'
              ? KolVideoPayoutStatus.APPROVED_FOR_PAYOUT
              : KolVideoPayoutStatus.REJECTED,
          anomalyFlag: action === 'APPROVE' ? false : video.anomalyFlag,
          reviewNoteVi:
            action === 'APPROVE'
              ? 'Quản trị đã đối chiếu tương tác thực và duyệt mở khóa thưởng lượt xem.'
              : 'Từ chối chi thưởng do không đạt tiêu chuẩn tương tác thực của chiến dịch.',
        }),
      },
    );
    setBusyVideoId(null);

    if (res.ok) {
      onNotify({
        kind: 'success',
        title: action === 'APPROVE' ? 'ĐÃ DUYỆT MỞ KHÓA THƯỞNG VIDEO' : 'ĐÃ TỪ CHỐI CHI THƯỞNG',
        message:
          action === 'APPROVE'
            ? 'Khoản thưởng video sẽ tự động gộp vào phiếu quyết toán VietQR tiếp theo của KOL.'
            : 'Đã cập nhật trạng thái từ chối chi trả cho video.',
      });
      await onRefresh();
    } else {
      onNotify({
        kind: 'error',
        title: 'XỬ LÝ DUYỆT VIDEO THẤT BẠI',
        message: res.error?.message || 'Không thể cập nhật trạng thái kiểm duyệt video.',
      });
    }
  };

  const handleSyncMetrics = async (video: KolVideoSubmissionDto) => {
    if (!canManage) return;
    setBusyVideoId(video.id);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/kol-videos/${encodeURIComponent(video.id)}/sync-metrics`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    setBusyVideoId(null);
    if (res.ok) {
      onNotify({
        kind: 'success',
        title: 'ĐÃ ĐỒNG BỘ LẠI CHỈ SỐ VIDEO',
        message: 'Đã cập nhật lượt bấm liên kết, số ngày công khai và tính lại bậc thưởng.',
      });
      await onRefresh();
    } else {
      onNotify({
        kind: 'error',
        title: 'ĐỒNG BỘ THẤT BẠI',
        message: res.error?.message || 'Không thể đồng bộ lại chỉ số video KOL.',
      });
    }
  };

  const cardCls =
    'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text)]';
  const subCardCls =
    'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]';
  const mutedCls = 'text-[var(--adm-text-muted)]';
  const inputCls =
    'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text)] placeholder:text-[var(--adm-text-muted)] focus:border-[var(--adm-text)]';
  const tableHeadCls =
    'border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]';

  return (
    <div data-testid="kol-video-view-rewards-panel" className="space-y-4">
      <section className={`overflow-hidden rounded-2xl border ${cardCls}`}>
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--adm-border)] px-4 py-3">
          <div>
            <h3 className="text-base font-semibold">
              Video quảng bá &amp; Thưởng lượt xem / #Hashtag ({filteredVideos.length}/{videos.length})
            </h3>
            <p className={`mt-0.5 text-xs ${mutedCls}`}>
              Tự động kiểm tra hashtag thương hiệu, kỳ công khai tối thiểu, tỷ lệ tương tác thực và trần thưởng tối đa mỗi video ({rules.filter((r) => r.isActive).length} quy tắc đang bật).
            </p>
          </div>
          {canManage ? (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-testid="kol-view-rules-open-drawer-btn"
                onClick={openNewRuleForm}
                className="whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-1.5 text-xs font-semibold transition hover:border-[var(--adm-text)]"
              >
                Cấu hình Bậc thưởng View &amp; Hashtag
              </button>
              <button
                type="button"
                data-testid="kol-video-open-record-drawer-btn"
                onClick={openRecordVideoDrawer}
                className="whitespace-nowrap rounded-lg bg-[var(--adm-text)] px-4 py-1.5 text-xs font-semibold text-[var(--adm-surface)] transition hover:opacity-90"
              >
                + Ghi nhận Video KOL
              </button>
            </div>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--adm-border)] px-4 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="search"
              data-testid="kol-videos-search-input"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Tìm tên KOL, link video, #hashtag..."
              className={`w-60 rounded-lg border px-3 py-1.5 text-xs outline-none ${inputCls}`}
            />
            <select
              aria-label="Lọc video theo đối tác KOL"
              value={affiliateFilter}
              onChange={(e) => setAffiliateFilter(e.target.value)}
              className={`rounded-lg border px-3 py-1.5 text-xs outline-none ${inputCls}`}
            >
              <option value="ALL">Tất cả đối tác KOL</option>
              {affiliates.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.code} · {a.displayName}
                </option>
              ))}
            </select>
          </div>

          <div className="inline-flex flex-wrap gap-1">
            {(
              [
                ['ALL', 'Tất cả'],
                [KolVideoPayoutStatus.ANOMALY_REVIEW, 'Cảnh báo buff view'],
                [KolVideoPayoutStatus.PENDING_HOLD, 'Đang giữ chờ đủ ngày'],
                [KolVideoPayoutStatus.APPROVED_FOR_PAYOUT, 'Đủ điều kiện thưởng'],
                [KolVideoPayoutStatus.SETTLED, 'Đã quyết toán'],
                [KolVideoPayoutStatus.REJECTED, 'Đã từ chối'],
              ] as const
            ).map(([st, label]) => (
              <button
                key={st}
                type="button"
                onClick={() => setStatusFilter(st)}
                className={`whitespace-nowrap rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                  statusFilter === st
                    ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                    : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="overflow-x-auto w-full">
          <table className="w-full text-left text-xs">
            <thead className={`text-[10px] uppercase tracking-[0.12em] ${tableHeadCls}`}>
              <tr>
                <th className="px-4 py-3">KOL &amp; Đường dẫn Video</th>
                <th className="px-3 py-3">Kiểm tra #Hashtag</th>
                <th className="whitespace-nowrap px-3 py-3 text-right">
                  Lượt xem · Thích · Bình luận
                </th>
                <th className="whitespace-nowrap px-3 py-3 text-right">
                  Tương tác &amp; Lượt bấm link
                </th>
                <th className="whitespace-nowrap px-3 py-3 text-right">
                  Mức thưởng (Có trần/video)
                </th>
                <th className="whitespace-nowrap px-4 py-3 text-right">
                  Chốt chặn Chống Buff View &amp; Thao tác
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--adm-border)]">
              {filteredVideos.length === 0 ? (
                <tr>
                  <td colSpan={6} className={`px-6 py-8 text-center text-xs ${mutedCls}`}>
                    Chưa có video quảng bá KOL nào được nộp. KOL có thể tự nộp qua Cổng đối tác hoặc quản trị nhấn &ldquo;+ Ghi nhận Video KOL&rdquo;.
                  </td>
                </tr>
              ) : (
                videosPag.paginatedItems.map((v) => {
                  const aff = affiliateById.get(v.affiliateId);
                  const kolLabel =
                    v.affiliateName || aff?.displayName || v.affiliateCode || 'Đối tác KOL';
                  const isAnomaly =
                    v.anomalyFlag || v.payoutStatus === KolVideoPayoutStatus.ANOMALY_REVIEW;
                  const isSettled = v.payoutStatus === KolVideoPayoutStatus.SETTLED;
                  const engagementPct = (Number(v.engagementRateBps ?? 0) / 100).toFixed(2);

                  return (
                    <tr
                      key={v.id}
                      className={
                        isAnomaly
                          ? 'bg-rose-500/8 hover:bg-rose-500/12'
                          : 'hover:bg-[var(--adm-surface-subtle)]'
                      }
                    >
                      {/* 1. KOL & Đường dẫn Video */}
                      <td className="px-4 py-3 align-top">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="whitespace-nowrap rounded bg-[var(--adm-text)] px-2 py-0.5 font-mono text-[10.5px] font-bold text-[var(--adm-surface)]">
                            {v.affiliateCode || aff?.code || 'KOL'}
                          </span>
                          <span className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2 py-0.5 text-[10px] font-semibold">
                            {KOL_VIDEO_PLATFORM_LABEL_VI[v.platform] ?? v.platform}
                          </span>
                        </div>
                        <p className="mt-1 max-w-[200px] truncate font-semibold" title={kolLabel}>
                          {kolLabel}
                        </p>
                        {isSafeExternalHttpUrl(v.videoUrl) ? (
                          <a
                            href={v.videoUrl.trim()}
                            target="_blank"
                            rel="noopener noreferrer"
                            title={v.videoUrl}
                            className="mt-0.5 block max-w-[210px] truncate font-mono text-[11px] text-blue-600 underline dark:text-blue-300"
                          >
                            Mở video gốc ({v.externalVideoId})
                          </a>
                        ) : (
                          <span className={`block max-w-[210px] truncate font-mono text-[11px] ${mutedCls}`}>
                            {v.externalVideoId}
                          </span>
                        )}
                      </td>

                      {/* 2. Kiểm tra #Hashtag */}
                      <td className="px-3 py-3 align-top">
                        <span
                          className={`inline-block whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold ${
                            v.hashtagMatched
                              ? 'border-emerald-500/45 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                              : 'border-rose-500/45 bg-rose-500/15 text-rose-700 dark:text-rose-300'
                          }`}
                        >
                          {v.hashtagMatched
                            ? 'Đạt chuẩn #hashtag'
                            : 'Thiếu #hashtag bắt buộc'}
                        </span>
                        <p
                          className={`mt-1 max-w-[190px] truncate font-mono text-[10.5px] ${mutedCls}`}
                          title={(v.detectedHashtags ?? []).join(' ') || v.captionText}
                        >
                          {(v.detectedHashtags ?? []).length > 0
                            ? v.detectedHashtags.join(' ')
                            : 'Chưa phát hiện #hashtag'}
                        </p>
                      </td>

                      {/* 3. Lượt xem · Thích · Bình luận */}
                      <td className="whitespace-nowrap px-3 py-3 text-right align-top font-mono tabular-nums">
                        <p className="font-bold">
                          {v.viewsCount.toLocaleString('vi-VN')} lượt xem
                        </p>
                        <p className={`mt-0.5 text-[10.5px] ${mutedCls}`}>
                          {v.likesCount.toLocaleString('vi-VN')} thích ·{' '}
                          {v.commentsCount.toLocaleString('vi-VN')} bình luận
                        </p>
                      </td>

                      {/* 4. Tương tác & Lượt bấm link */}
                      <td className="whitespace-nowrap px-3 py-3 text-right align-top font-mono tabular-nums">
                        <p className="font-semibold">Tương tác: {engagementPct}%</p>
                        <p className={`mt-0.5 text-[10.5px] ${mutedCls}`}>
                          {v.attributedClicksCount.toLocaleString('vi-VN')} lượt bấm ·{' '}
                          {v.publicDaysCount} ngày công khai
                        </p>
                      </td>

                      {/* 5. Mức thưởng (Có trần/video) */}
                      <td className="whitespace-nowrap px-3 py-3 text-right align-top font-mono tabular-nums">
                        <p className="font-bold text-emerald-600 dark:text-emerald-300">
                          {FORMAT_VND(v.cappedViewRewardVnd)}
                        </p>
                        {v.calculatedViewRewardVnd > v.cappedViewRewardVnd ? (
                          <p className={`mt-0.5 text-[10px] ${mutedCls}`}>
                            Đã áp trần (gốc {FORMAT_VND(v.calculatedViewRewardVnd)})
                          </p>
                        ) : (
                          <p className={`mt-0.5 font-sans text-[10px] ${mutedCls}`}>
                            {v.ruleTitleVi || 'Theo bậc thưởng chiến dịch'}
                          </p>
                        )}
                      </td>

                      {/* 6. Chốt chặn Chống Buff View & Thao tác */}
                      <td className="whitespace-nowrap px-4 py-3 text-right align-top">
                        <div className="flex flex-col items-end gap-1.5">
                          {isAnomaly ? (
                            <span
                              data-testid={`kol-video-anomaly-badge-${v.id}`}
                              title={
                                v.anomalyReasonVi ||
                                'Cảnh báo lượt xem tăng đột biến nhưng tương tác và lượt bấm link bằng 0 — Nghi vấn buff view ảo, chờ quản trị duyệt tay'
                              }
                              className="inline-block whitespace-nowrap rounded-full border border-rose-500/50 bg-rose-500/15 px-2.5 py-0.5 text-[10.5px] font-bold text-rose-700 dark:text-rose-300"
                            >
                              Cảnh báo nghi vấn buff view — Chờ duyệt tay
                            </span>
                          ) : (
                            <span
                              className={`inline-block whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold ${
                                v.payoutStatus === KolVideoPayoutStatus.APPROVED_FOR_PAYOUT ||
                                v.payoutStatus === KolVideoPayoutStatus.SETTLED
                                  ? 'border-emerald-500/45 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                                  : v.payoutStatus === KolVideoPayoutStatus.REJECTED
                                    ? 'border-rose-500/40 bg-rose-500/12 text-rose-700 dark:text-rose-300'
                                    : 'border-amber-500/40 bg-amber-500/15 text-amber-800 dark:text-amber-300'
                              }`}
                            >
                              {KOL_VIDEO_PAYOUT_STATUS_LABEL_VI[v.payoutStatus] ??
                                v.payoutStatus}
                            </span>
                          )}

                          {!isSettled && canManage ? (
                            <div className="flex shrink-0 items-center justify-end gap-1.5">
                              {v.payoutStatus !== KolVideoPayoutStatus.APPROVED_FOR_PAYOUT ? (
                                <button
                                  type="button"
                                  data-testid={`kol-video-approve-btn-${v.id}`}
                                  disabled={busyVideoId === v.id || !canApprovePayout}
                                  title={
                                    canApprovePayout
                                      ? 'Duyệt mở khóa chi trả thưởng lượt xem cho video này'
                                      : 'Yêu cầu Quản trị cao nhất đã xác thực 2FA để mở khóa chi trả'
                                  }
                                  onClick={() => void handleReviewVideo(v, 'APPROVE')}
                                  className="whitespace-nowrap rounded-lg bg-emerald-700 px-2.5 py-1 text-[10.5px] font-semibold text-white hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
                                >
                                  Duyệt mở khóa
                                </button>
                              ) : null}
                              {v.payoutStatus !== KolVideoPayoutStatus.REJECTED ? (
                                <button
                                  type="button"
                                  data-testid={`kol-video-reject-btn-${v.id}`}
                                  disabled={busyVideoId === v.id}
                                  onClick={() => void handleReviewVideo(v, 'REJECT')}
                                  className="whitespace-nowrap rounded-lg border border-rose-500/45 bg-rose-500/10 px-2.5 py-1 text-[10.5px] font-semibold text-rose-700 disabled:opacity-50 dark:text-rose-300"
                                >
                                  Từ chối chi
                                </button>
                              ) : null}
                              <button
                                type="button"
                                data-testid={`kol-video-sync-btn-${v.id}`}
                                disabled={busyVideoId === v.id}
                                onClick={() => void handleSyncMetrics(v)}
                                className="whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] px-2.5 py-1 text-[10.5px] disabled:opacity-50"
                              >
                                Đồng bộ lại chỉ số
                              </button>
                            </div>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        <PaginationBar
          page={videosPag.page}
          pageSize={videosPag.pageSize}
          totalItems={videosPag.totalItems}
          onPageChange={videosPag.setPage}
          onPageSizeChange={videosPag.setPageSize}
          pageSizeOptions={videosPag.pageSizeOptions}
          itemLabel="video quảng bá KOL"
          loading={loading}
        />
      </section>

      {/* Slide-Over Drawer 1: Configure View & Hashtag Reward Rules */}
      <AdminModalShell
        open={ruleDrawerOpen}
        darkMode={darkMode}
        layout="drawer"
        maxWidthClassName="max-w-2xl"
        eyebrow=""
        ariaLabel="Cấu hình bậc thưởng lượt xem và hashtag thương hiệu"
        title={
          editingRuleId
            ? 'Cập nhật quy tắc bậc thưởng lượt xem & hashtag'
            : 'Cấu hình bậc thưởng lượt xem & hashtag thương hiệu'
        }
        headerExtra={
          <p className={`mt-0.5 text-xs ${mutedCls}`}>
            Thiết lập hashtag bắt buộc, thời gian giữ video công khai tối thiểu, ngưỡng tương tác thực chống buff view ảo và trần thưởng tối đa mỗi video.
          </p>
        }
        onClose={() => setRuleDrawerOpen(false)}
        onSubmit={handleSaveRule}
        submitLabel={editingRuleId ? 'Cập nhật quy tắc' : 'Lưu quy tắc thưởng view'}
        submittingLabel="Đang lưu..."
        submitting={ruleSaving}
      >
        <div className="space-y-4">
          {rules.length > 0 ? (
            <div className={`overflow-hidden rounded-2xl border ${subCardCls}`}>
              <div className="flex items-center justify-between border-b border-[var(--adm-border)] px-3.5 py-2">
                <span className="text-xs font-semibold">
                  Quy tắc hiện có ({rules.length}) — chạm để nạp chỉnh sửa
                </span>
                {editingRuleId ? (
                  <button
                    type="button"
                    onClick={openNewRuleForm}
                    className="rounded-lg border border-[var(--adm-border-strong)] px-2.5 py-0.5 text-[11px] font-semibold"
                  >
                    + Tạo quy tắc mới
                  </button>
                ) : null}
              </div>
              <div className="overflow-x-auto w-full">
                <table className="w-full text-left text-xs">
                  <tbody className="divide-y divide-[var(--adm-border)]">
                    {rulesPag.paginatedItems.map((r) => (
                      <tr key={r.id} className="hover:bg-[var(--adm-surface)]">
                        <td className="px-3.5 py-2">
                          <p className="max-w-[240px] truncate font-semibold" title={r.titleVi}>
                            {r.titleVi}
                          </p>
                          <p className={`font-mono text-[10.5px] ${mutedCls}`}>
                            {(r.requiredHashtags ?? []).join(' ')} · Tối thiểu {r.minPublicDays} ngày · Trần{' '}
                            {FORMAT_VND(r.maxRewardCapPerVideoVnd)}/video
                          </p>
                        </td>
                        <td className="whitespace-nowrap px-3.5 py-2 text-right">
                          <button
                            type="button"
                            onClick={() => loadRuleIntoForm(r)}
                            className="whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] px-2.5 py-1 text-[11px] font-semibold"
                          >
                            Chỉnh sửa
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {rulesPag.totalItems > 5 ? (
                <PaginationBar
                  page={rulesPag.page}
                  pageSize={rulesPag.pageSize}
                  totalItems={rulesPag.totalItems}
                  onPageChange={rulesPag.setPage}
                  onPageSizeChange={rulesPag.setPageSize}
                  pageSizeOptions={rulesPag.pageSizeOptions}
                  itemLabel="quy tắc"
                  compact
                />
              ) : null}
            </div>
          ) : null}

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block text-xs sm:col-span-2">
              <span className={`mb-1 block font-semibold ${mutedCls}`}>
                Tên quy tắc thưởng lượt xem *
              </span>
              <input
                type="text"
                required
                data-testid="kol-view-rule-title-input"
                value={ruleTitleVi}
                onChange={(e) => setRuleTitleVi(e.target.value)}
                className={`w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
              />
            </label>

            <label className="block text-xs">
              <span className={`mb-1 block font-semibold ${mutedCls}`}>
                Hashtag thương hiệu bắt buộc *
              </span>
              <input
                type="text"
                required
                data-testid="kol-view-rule-hashtags-input"
                value={ruleHashtagsText}
                onChange={(e) => setRuleHashtagsText(e.target.value)}
                placeholder="#tryvibe, #thoitrangtryvibe"
                className={`w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
              />
            </label>

            <label className="block text-xs">
              <span className={`mb-1 block font-semibold ${mutedCls}`}>
                Chiến dịch gắn kèm (tùy chọn)
              </span>
              <select
                value={ruleCampaignId}
                onChange={(e) => setRuleCampaignId(e.target.value)}
                className={`w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
              >
                <option value="">— Áp dụng mặc định toàn hệ thống —</option>
                {campaigns.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>

            <label className="block text-xs">
              <span className={`mb-1 block font-semibold ${mutedCls}`}>
                Số ngày công khai tối thiểu *
              </span>
              <input
                type="number"
                min={0}
                max={90}
                required
                value={ruleMinPublicDays}
                onChange={(e) => setRuleMinPublicDays(e.target.value)}
                className={`w-full rounded-xl border px-3 py-2 font-mono text-xs tabular-nums outline-none ${inputCls}`}
              />
            </label>

            <label className="block text-xs">
              <span className={`mb-1 block font-semibold ${mutedCls}`}>
                Tỷ lệ tương tác tối thiểu (%) *
              </span>
              <input
                type="number"
                min={0}
                max={100}
                step="0.1"
                required
                value={ruleMinEngagementPct}
                onChange={(e) => setRuleMinEngagementPct(e.target.value)}
                className={`w-full rounded-xl border px-3 py-2 font-mono text-xs tabular-nums outline-none ${inputCls}`}
              />
            </label>

            <label className="block text-xs">
              <span className={`mb-1 block font-semibold ${mutedCls}`}>
                Số lượt bấm link tối thiểu
              </span>
              <input
                type="number"
                min={0}
                value={ruleMinClicks}
                onChange={(e) => setRuleMinClicks(e.target.value)}
                className={`w-full rounded-xl border px-3 py-2 font-mono text-xs tabular-nums outline-none ${inputCls}`}
              />
            </label>

            <label className="block text-xs">
              <span className={`mb-1 block font-semibold ${mutedCls}`}>
                Số đơn hàng tối thiểu
              </span>
              <input
                type="number"
                min={0}
                value={ruleMinOrders}
                onChange={(e) => setRuleMinOrders(e.target.value)}
                className={`w-full rounded-xl border px-3 py-2 font-mono text-xs tabular-nums outline-none ${inputCls}`}
              />
            </label>

            <label className="block text-xs sm:col-span-2">
              <span className={`mb-1 block font-semibold ${mutedCls}`}>
                Trần thưởng tối đa mỗi video (VND) *
              </span>
              <input
                type="number"
                min={0}
                required
                data-testid="kol-view-rule-cap-input"
                value={ruleMaxCapVnd}
                onChange={(e) => setRuleMaxCapVnd(e.target.value)}
                className={`w-full rounded-xl border px-3 py-2 font-mono text-xs tabular-nums outline-none ${inputCls}`}
              />
            </label>
          </div>

          <div className={`space-y-2 rounded-2xl border p-3.5 ${subCardCls}`}>
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold">Các bậc thưởng theo lượt xem</span>
              <button
                type="button"
                onClick={() =>
                  setRuleTiers((prev) => [
                    ...prev,
                    {
                      minViews: '2000000',
                      rewardVnd: '8000000',
                      labelVi: 'Đạt 2.000.000 lượt xem thực',
                    },
                  ])
                }
                className="whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2.5 py-1 text-[11px] font-semibold"
              >
                + Thêm bậc lượt xem
              </button>
            </div>
            {ruleTiers.map((t, idx) => (
              <div
                key={idx}
                className="grid gap-2 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-2.5 sm:grid-cols-12"
              >
                <label className="block text-[11px] sm:col-span-4">
                  <span className={`mb-1 block font-medium ${mutedCls}`}>
                    Lượt xem tối thiểu
                  </span>
                  <input
                    type="number"
                    min={1}
                    required
                    value={t.minViews}
                    onChange={(e) =>
                      setRuleTiers((prev) =>
                        prev.map((item, i) =>
                          i === idx ? { ...item, minViews: e.target.value } : item,
                        ),
                      )
                    }
                    className={`w-full rounded-lg border px-2.5 py-1.5 font-mono text-xs tabular-nums outline-none ${inputCls}`}
                  />
                </label>
                <label className="block text-[11px] sm:col-span-4">
                  <span className={`mb-1 block font-medium ${mutedCls}`}>
                    Mức thưởng (VND)
                  </span>
                  <input
                    type="number"
                    min={0}
                    required
                    value={t.rewardVnd}
                    onChange={(e) =>
                      setRuleTiers((prev) =>
                        prev.map((item, i) =>
                          i === idx ? { ...item, rewardVnd: e.target.value } : item,
                        ),
                      )
                    }
                    className={`w-full rounded-lg border px-2.5 py-1.5 font-mono text-xs tabular-nums outline-none ${inputCls}`}
                  />
                </label>
                <label className="block text-[11px] sm:col-span-3">
                  <span className={`mb-1 block font-medium ${mutedCls}`}>Nhãn bậc</span>
                  <input
                    type="text"
                    value={t.labelVi}
                    onChange={(e) =>
                      setRuleTiers((prev) =>
                        prev.map((item, i) =>
                          i === idx ? { ...item, labelVi: e.target.value } : item,
                        ),
                      )
                    }
                    className={`w-full rounded-lg border px-2.5 py-1.5 text-xs outline-none ${inputCls}`}
                  />
                </label>
                <div className="flex items-end justify-end sm:col-span-1">
                  {ruleTiers.length > 1 ? (
                    <button
                      type="button"
                      aria-label={`Xóa bậc thưởng ${idx + 1}`}
                      onClick={() =>
                        setRuleTiers((prev) => prev.filter((_, i) => i !== idx))
                      }
                      className="rounded-lg border border-rose-500/35 px-2 py-1.5 text-xs font-semibold text-rose-600 dark:text-rose-300"
                    >
                      Xóa
                    </button>
                  ) : null}
                </div>
              </div>
            ))}
          </div>

          <label className="flex items-center gap-2 text-xs font-medium">
            <input
              type="checkbox"
              checked={ruleIsActive}
              onChange={(e) => setRuleIsActive(e.target.checked)}
              className="h-4 w-4"
            />
            <span>Kích hoạt áp dụng quy tắc này cho các video nộp mới</span>
          </label>
        </div>
      </AdminModalShell>

      {/* Slide-Over Drawer 2: Record KOL Video */}
      <AdminModalShell
        open={videoDrawerOpen}
        darkMode={darkMode}
        layout="drawer"
        maxWidthClassName="max-w-xl"
        eyebrow=""
        ariaLabel="Ghi nhận video quảng bá KOL"
        title="Ghi nhận & đối soát video quảng bá KOL"
        headerExtra={
          <p className={`mt-0.5 text-xs ${mutedCls}`}>
            Dán đường dẫn HTTPS chính thức của video để hệ thống kiểm tra #hashtag và đối chiếu 3 chốt chặn chống buff view ảo.
          </p>
        }
        onClose={() => setVideoDrawerOpen(false)}
        onSubmit={handleRecordVideo}
        submitLabel="Ghi nhận & kiểm tra video"
        submittingLabel="Đang kiểm tra..."
        submitting={videoSaving}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block text-xs">
            <span className={`mb-1 block font-semibold ${mutedCls}`}>
              Đối tác KOL *
            </span>
            <select
              required
              data-testid="kol-video-form-affiliate"
              value={vidAffiliateId}
              onChange={(e) => setVidAffiliateId(e.target.value)}
              className={`w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
            >
              <option value="">— Chọn đối tác KOL —</option>
              {affiliates.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.code} · {a.displayName}
                </option>
              ))}
            </select>
          </label>

          <label className="block text-xs">
            <span className={`mb-1 block font-semibold ${mutedCls}`}>
              Nền tảng đăng tải *
            </span>
            <select
              value={vidPlatform}
              onChange={(e) => setVidPlatform(e.target.value as KolVideoPlatform)}
              className={`w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
            >
              <option value={KolVideoPlatform.TIKTOK}>TikTok</option>
              <option value={KolVideoPlatform.FACEBOOK_REELS}>Facebook Reels</option>
              <option value={KolVideoPlatform.INSTAGRAM_REELS}>Instagram Reels</option>
              <option value={KolVideoPlatform.YOUTUBE_SHORTS}>YouTube Shorts</option>
            </select>
          </label>

          <label className="block text-xs sm:col-span-2">
            <span className={`mb-1 block font-semibold ${mutedCls}`}>
              Đường dẫn video công khai (HTTPS) *
            </span>
            <input
              type="url"
              required
              data-testid="kol-video-form-url"
              value={vidUrl}
              onChange={(e) => setVidUrl(e.target.value)}
              placeholder="https://www.tiktok.com/@kol/video/7400000000000000000"
              className={`w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
            />
          </label>

          <label className="block text-xs">
            <span className={`mb-1 block font-semibold ${mutedCls}`}>
              Quy tắc thưởng áp dụng
            </span>
            <select
              value={vidRuleId}
              onChange={(e) => setVidRuleId(e.target.value)}
              className={`w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
            >
              <option value="">— Tự động chọn quy tắc đang bật —</option>
              {rules.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.titleVi}
                </option>
              ))}
            </select>
          </label>

          <label className="block text-xs">
            <span className={`mb-1 block font-semibold ${mutedCls}`}>
              Sản phẩm xuất hiện trong video
            </span>
            <select
              value={vidProductId}
              onChange={(e) => setVidProductId(e.target.value)}
              className={`w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
            >
              <option value="">— Không gắn sản phẩm lẻ —</option>
              {products.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>

          <label className="block text-xs sm:col-span-2">
            <span className={`mb-1 block font-semibold ${mutedCls}`}>
              Mô tả bài đăng &amp; #Hashtag
            </span>
            <textarea
              rows={2}
              data-testid="kol-video-form-caption"
              value={vidCaption}
              onChange={(e) => setVidCaption(e.target.value)}
              placeholder="Phối đồ đi làm thanh lịch cùng #tryvibe"
              className={`w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
            />
          </label>

          <label className="block text-xs">
            <span className={`mb-1 block font-semibold ${mutedCls}`}>
              Ngày đăng công khai
            </span>
            <input
              type="date"
              value={vidPublishedAt}
              onChange={(e) => setVidPublishedAt(e.target.value)}
              className={`w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
            />
          </label>

          <label className="block text-xs">
            <span className={`mb-1 block font-semibold ${mutedCls}`}>
              Lượt xem hiện tại
            </span>
            <input
              type="number"
              min={0}
              value={vidViews}
              onChange={(e) => setVidViews(e.target.value)}
              className={`w-full rounded-xl border px-3 py-2 font-mono text-xs tabular-nums outline-none ${inputCls}`}
            />
          </label>

          <label className="block text-xs">
            <span className={`mb-1 block font-semibold ${mutedCls}`}>Lượt thích</span>
            <input
              type="number"
              min={0}
              value={vidLikes}
              onChange={(e) => setVidLikes(e.target.value)}
              className={`w-full rounded-xl border px-3 py-2 font-mono text-xs tabular-nums outline-none ${inputCls}`}
            />
          </label>

          <label className="block text-xs">
            <span className={`mb-1 block font-semibold ${mutedCls}`}>Lượt bình luận</span>
            <input
              type="number"
              min={0}
              value={vidComments}
              onChange={(e) => setVidComments(e.target.value)}
              className={`w-full rounded-xl border px-3 py-2 font-mono text-xs tabular-nums outline-none ${inputCls}`}
            />
          </label>

          <label className="block text-xs sm:col-span-2">
            <span className={`mb-1 block font-semibold ${mutedCls}`}>Lượt chia sẻ</span>
            <input
              type="number"
              min={0}
              value={vidShares}
              onChange={(e) => setVidShares(e.target.value)}
              className={`w-full rounded-xl border px-3 py-2 font-mono text-xs tabular-nums outline-none ${inputCls}`}
            />
          </label>
        </div>
      </AdminModalShell>
    </div>
  );
}
