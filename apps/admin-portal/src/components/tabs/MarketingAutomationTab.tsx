'use client';

import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  AutomationChannelPriority,
  AutomationEnrollmentStatus,
  AutomationFlowCode,
  Permission,
  RfmSegment,
  Role,
  hasPermission,
  type AutomationEnrollmentDto,
  type AutomationFlowDto,
  type MarketingBroadcastDto,
  type MarketingCampaignDto,
} from '@atelier/contracts';
import {
  AnimatedTelemetryNumber,
  LiveStackedHealthBar,
} from '@atelier/motion-kit';
import {
  adminFetch,
  buildQueryString,
  extractList,
  getAdminSession,
  type AdminStoredSession,
} from '@/lib/api-client';
import { usePagination } from '@/hooks/usePagination';
import { PaginationBar } from '@/components/PaginationBar';
import { emitPortalToast } from '../PortalToastBanner';

export interface MarketingAutomationNotifyPayload {
  kind: 'success' | 'error' | 'info';
  title?: string;
  message: string;
}

export interface MarketingAutomationTabProps {
  roles?: readonly Role[];
  session?: AdminStoredSession | null;
  mfaVerified?: boolean;
  darkMode?: boolean;
  onNotify?: (payload: MarketingAutomationNotifyPayload) => void;
  onRefreshOverview?: () => void;
}

type AutoSection = 'flows' | 'enrollments' | 'broadcasts';

const FLOW_META: Record<
  AutomationFlowCode,
  { titleVi: string; triggerHint: string; defaultDelayMin: number; zeroPiiBadge?: boolean }
> = {
  [AutomationFlowCode.ABANDONED_CART]: {
    titleVi: '1. Nhắc Giỏ hàng Bỏ quên (Abandoned Cart)',
    triggerHint: 'Giỏ hàng chưa thanh toán > 60 phút (Email) / 24h (Zalo ZNS nếu opt-in)',
    defaultDelayMin: 60,
  },
  [AutomationFlowCode.TRYON_SCARCITY_2H]: {
    titleVi: '2. Phòng Thử Đồ AI Khan hiếm 2H (Try-On Scarcity)',
    triggerHint: 'Tín hiệu thử đồ ≥ 2 giờ chưa mua & tồn kho 1–3 chiếc (100% Zero-PII)',
    defaultDelayMin: 120,
    zeroPiiBadge: true,
  },
  [AutomationFlowCode.BACK_IN_STOCK]: {
    titleVi: '3. Báo Có hàng lại (Back-in-Stock Alert)',
    triggerHint: 'Tự động gửi ngay khi nhập kho GRN / hoàn trả RMA bổ sung tồn SKU',
    defaultDelayMin: 0,
  },
  [AutomationFlowCode.WISHLIST_PRICE_DROP]: {
    titleVi: '4. Giảm giá Sản phẩm Yêu thích (Wishlist Price Drop)',
    triggerHint: 'Kích hoạt khi sản phẩm trong Wishlist giảm giá hoặc vào Flash Sale',
    defaultDelayMin: 0,
  },
  [AutomationFlowCode.POST_DELIVERY_REVIEW]: {
    titleVi: '5. Mời Đánh giá Sau giao hàng (Post-Delivery Review)',
    triggerHint: 'Sau khi giao thành công 3 ngày — tặng điểm Loyalty cho đánh giá kèm ảnh',
    defaultDelayMin: 4320,
  },
  [AutomationFlowCode.VIP_WINBACK]: {
    titleVi: '6. Tái kích hoạt Khách VIP (VIP Win-back)',
    triggerHint: 'Khách phân khúc AT_RISK / HIBERNATING không phát sinh đơn 45–90 ngày',
    defaultDelayMin: 64800,
  },
};

const CHANNEL_PRIORITY_LABEL: Record<AutomationChannelPriority, string> = {
  [AutomationChannelPriority.EMAIL_THEN_ZNS]: 'Email ưu tiên → Zalo ZNS',
  [AutomationChannelPriority.EMAIL_ONLY]: 'Chỉ Email SMTP',
  [AutomationChannelPriority.ZNS_ONLY]: 'Chỉ Zalo ZNS',
};

const RFM_LABEL_VI: Record<RfmSegment, string> = {
  [RfmSegment.CHAMPIONS]: 'CHAMPIONS · Khách tinh hoa',
  [RfmSegment.LOYAL]: 'LOYAL · Khách trung thành',
  [RfmSegment.POTENTIAL]: 'POTENTIAL · Tiềm năng',
  [RfmSegment.AT_RISK]: 'AT_RISK · Có nguy cơ rời bỏ',
  [RfmSegment.HIBERNATING]: 'HIBERNATING · Ngủ đông',
  [RfmSegment.NEW_VIP]: 'NEW_VIP · VIP mới',
};

function formatDateTimeVi(iso: string | null | undefined): string {
  if (!iso) return '—';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso.slice(0, 16);
  return new Intl.DateTimeFormat('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(dt);
}

function formatDelayLabel(minutes: number): string {
  if (minutes <= 0) return 'Tức thì (0 phút)';
  if (minutes < 60) return `${minutes} phút`;
  if (minutes < 1440) return `${Math.round((minutes / 60) * 10) / 10} giờ (${minutes}p)`;
  return `${Math.round((minutes / 1440) * 10) / 10} ngày (${minutes}p)`;
}

export function MarketingAutomationTab({
  roles: rolesProp,
  session: sessionProp,
  darkMode = false,
  onNotify,
  onRefreshOverview,
}: MarketingAutomationTabProps) {
  const effectiveSession = sessionProp ?? getAdminSession();
  const roles = useMemo(
    () => rolesProp ?? effectiveSession?.user.roles ?? ([] as readonly Role[]),
    [rolesProp, effectiveSession],
  );
  const canManage = useMemo(
    () =>
      roles.includes(Role.SUPER_ADMIN) ||
      hasPermission(roles, Permission.MARKETING_CAMPAIGN_MANAGE),
    [roles],
  );

  const notify = useCallback(
    (payload: MarketingAutomationNotifyPayload) => {
      if (onNotify) onNotify(payload);
      else emitPortalToast(payload);
    },
    [onNotify],
  );

  const [section, setSection] = useState<AutoSection>('flows');
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [flows, setFlows] = useState<AutomationFlowDto[]>([]);
  const [enrollments, setEnrollments] = useState<AutomationEnrollmentDto[]>([]);
  const [broadcasts, setBroadcasts] = useState<MarketingBroadcastDto[]>([]);
  const [campaigns, setCampaigns] = useState<MarketingCampaignDto[]>([]);

  // Filters for enrollments & broadcasts
  const [flowFilter, setFlowFilter] = useState<'ALL' | AutomationFlowCode>('ALL');
  const [statusFilter, setStatusFilter] = useState<'ALL' | AutomationEnrollmentStatus>('ALL');
  const [enrollmentCampaignFilter, setEnrollmentCampaignFilter] = useState<string>('ALL');
  const [broadcastCampaignFilter, setBroadcastCampaignFilter] = useState<string>('ALL');

  // Flow edit state
  const [editingFlow, setEditingFlow] = useState<AutomationFlowDto | null>(null);
  const [editDelayMinutes, setEditDelayMinutes] = useState('60');
  const [editChannelPriority, setEditChannelPriority] = useState<AutomationChannelPriority>(
    AutomationChannelPriority.EMAIL_THEN_ZNS,
  );
  const [busyKey, setBusyKey] = useState<string | null>(null);

  // Broadcast modal state
  const [broadcastModalOpen, setBroadcastModalOpen] = useState(false);
  const [bcCampaignId, setBcCampaignId] = useState('');
  const [bcTitle, setBcTitle] = useState('');
  const [bcSubject, setBcSubject] = useState('');
  const [bcBody, setBcBody] = useState('');
  const [bcChannel, setBcChannel] = useState<'EMAIL' | 'ZALO_ZNS' | 'EMAIL_AND_ZNS'>('EMAIL');
  const [bcSegments, setBcSegments] = useState<RfmSegment[]>([
    RfmSegment.CHAMPIONS,
    RfmSegment.LOYAL,
  ]);
  const [bcVoucherCode, setBcVoucherCode] = useState('');
  const [bcSendNow, setBcSendNow] = useState(false);
  const [bcSaving, setBcSaving] = useState(false);

  const loadFlowsAndBroadcasts = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    const qs = buildQueryString({
      flowCode: flowFilter !== 'ALL' ? flowFilter : undefined,
      status: statusFilter !== 'ALL' ? statusFilter : undefined,
      campaignId: enrollmentCampaignFilter !== 'ALL' ? enrollmentCampaignFilter : undefined,
      limit: 100,
    });
    const bcQs = buildQueryString({
      campaignId: broadcastCampaignFilter !== 'ALL' ? broadcastCampaignFilter : undefined,
      limit: 100,
    });
    const [flowsRes, enrollRes, bcRes, campRes] = await Promise.all([
      adminFetch<unknown>('/api/v1/admin/marketing/automations'),
      adminFetch<unknown>(`/api/v1/admin/marketing/automations/enrollments${qs}`),
      adminFetch<unknown>(`/api/v1/admin/marketing/broadcasts${bcQs}`),
      adminFetch<unknown>('/api/v1/admin/campaigns'),
    ]);

    if (flowsRes.ok) {
      setFlows(extractList<AutomationFlowDto>(flowsRes.data, ['items', 'flows', 'list']));
    } else {
      setErrorMsg(
        flowsRes.error?.message ||
          'Chưa thể tải cấu hình 6 luồng Remarketing từ notify-review (:4008).',
      );
    }

    if (enrollRes.ok) {
      setEnrollments(
        extractList<AutomationEnrollmentDto>(enrollRes.data, ['items', 'enrollments', 'list']),
      );
    }

    if (bcRes.ok) {
      setBroadcasts(
        extractList<MarketingBroadcastDto>(bcRes.data, ['items', 'broadcasts', 'list']),
      );
    }

    if (campRes.ok) {
      setCampaigns(
        extractList<MarketingCampaignDto>(campRes.data, ['items', 'campaigns', 'list']),
      );
    }

    setLoading(false);
  }, [flowFilter, statusFilter, enrollmentCampaignFilter, broadcastCampaignFilter]);

  useEffect(() => {
    void loadFlowsAndBroadcasts();
  }, [loadFlowsAndBroadcasts]);

  // Always present all 6 canonical flows in consistent order
  const displayFlows = useMemo<AutomationFlowDto[]>(() => {
    const byCode = new Map<AutomationFlowCode, AutomationFlowDto>();
    for (const f of flows) {
      byCode.set(f.flowCode, f);
    }
    return Object.values(AutomationFlowCode).map((code) => {
      const existing = byCode.get(code);
      if (existing) return existing;
      const meta = FLOW_META[code];
      return {
        flowCode: code,
        name: meta.titleVi,
        description: meta.triggerHint,
        isEnabled: true,
        delayMinutes: meta.defaultDelayMin,
        channelPriority: AutomationChannelPriority.EMAIL_THEN_ZNS,
        stats: { scheduled: 0, sent: 0, converted: 0, suppressed: 0, failed: 0 },
        updatedAt: new Date().toISOString(),
      };
    });
  }, [flows]);

  const totals = useMemo(() => {
    return displayFlows.reduce(
      (acc, f) => {
        const s = f.stats;
        acc.enabled += f.isEnabled ? 1 : 0;
        acc.scheduled += s?.scheduled ?? 0;
        acc.sent += s?.sent ?? 0;
        acc.converted += s?.converted ?? 0;
        acc.suppressed += s?.suppressed ?? 0;
        return acc;
      },
      { enabled: 0, scheduled: 0, sent: 0, converted: 0, suppressed: 0 },
    );
  }, [displayFlows]);

  const campaignById = useMemo(() => {
    const map = new Map<string, MarketingCampaignDto>();
    for (const c of campaigns) {
      map.set(c.id, c);
    }
    return map;
  }, [campaigns]);

  const filteredEnrollments = useMemo(() => {
    if (enrollmentCampaignFilter === 'ALL') return enrollments;
    return enrollments.filter((en) => en.campaignId === enrollmentCampaignFilter);
  }, [enrollments, enrollmentCampaignFilter]);

  const filteredBroadcasts = useMemo(() => {
    if (broadcastCampaignFilter === 'ALL') return broadcasts;
    return broadcasts.filter((bc) => bc.campaignId === broadcastCampaignFilter);
  }, [broadcasts, broadcastCampaignFilter]);

  const enrollmentsPag = usePagination(filteredEnrollments, {
    defaultPageSize: 15,
    resetDeps: [flowFilter, statusFilter, enrollmentCampaignFilter, section],
  });
  const broadcastsPag = usePagination(filteredBroadcasts, {
    defaultPageSize: 10,
    resetDeps: [broadcastCampaignFilter, section],
  });

  const handleToggleFlow = async (flow: AutomationFlowDto) => {
    if (!canManage) return;
    setBusyKey(`toggle-${flow.flowCode}`);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/marketing/automations/${encodeURIComponent(flow.flowCode)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ isEnabled: !flow.isEnabled }),
      },
    );
    setBusyKey(null);
    if (res.ok) {
      notify({
        kind: 'info',
        title: 'CẬP NHẬT LUỒNG REMARKETING',
        message: `Đã ${!flow.isEnabled ? 'bật' : 'tạm tắt'} luồng ${flow.flowCode}.`,
      });
      await loadFlowsAndBroadcasts();
    } else {
      notify({
        kind: 'error',
        title: 'CẬP NHẬT THẤT BẠI',
        message: res.error?.message || `Không thể cập nhật luồng ${flow.flowCode}.`,
      });
    }
  };

  const openEditFlow = (flow: AutomationFlowDto) => {
    setEditingFlow(flow);
    setEditDelayMinutes(String(flow.delayMinutes));
    setEditChannelPriority(flow.channelPriority);
  };

  const handleSaveFlowConfig = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!editingFlow || !canManage) return;
    setBusyKey(`save-${editingFlow.flowCode}`);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/marketing/automations/${encodeURIComponent(editingFlow.flowCode)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          delayMinutes: Math.max(0, Math.round(Number(editDelayMinutes || 0))),
          channelPriority: editChannelPriority,
        }),
      },
    );
    setBusyKey(null);
    if (res.ok) {
      setEditingFlow(null);
      notify({
        kind: 'success',
        title: 'LƯU CẤU HÌNH LUỒNG',
        message: `Đã lưu độ trễ & ưu tiên kênh cho ${editingFlow.flowCode}.`,
      });
      await loadFlowsAndBroadcasts();
    } else {
      notify({
        kind: 'error',
        title: 'LƯU THẤT BẠI',
        message: res.error?.message || 'Không thể lưu cấu hình luồng tự động.',
      });
    }
  };

  const handleRunManualTick = async () => {
    if (!canManage) return;
    setBusyKey('run-tick');
    const res = await adminFetch<Record<string, unknown>>(
      '/api/v1/admin/marketing/automations/run-tick',
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    );
    setBusyKey(null);
    if (res.ok) {
      const processed =
        typeof res.data?.processed === 'number'
          ? res.data.processed
          : typeof res.data?.sent === 'number'
            ? res.data.sent
            : null;
      notify({
        kind: 'success',
        title: 'CHẠY TICK REMARKETING THÀNH CÔNG',
        message:
          processed !== null
            ? `Đã kiểm tra & xử lý ${processed} bản ghi tuân thủ Giờ yên tĩnh (22h–08h) và giới hạn tần suất.`
            : 'Đã chạy 1 vòng kiểm tra 6 luồng Remarketing thành công.',
      });
      await loadFlowsAndBroadcasts();
      onRefreshOverview?.();
    } else {
      notify({
        kind: 'error',
        title: 'CHẠY TICK THẤT BẠI',
        message: res.error?.message || 'Không thể kích hoạt vòng kiểm tra thủ công.',
      });
    }
  };

  const handleCreateBroadcast = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canManage) return;
    if (!bcTitle.trim() || !bcSubject.trim() || !bcBody.trim()) {
      notify({
        kind: 'error',
        title: 'THIẾU NỘI DUNG',
        message: 'Vui lòng nhập đầy đủ Tiêu đề, Chủ đề và Nội dung tin nhắn Broadcast.',
      });
      return;
    }
    if (bcSegments.length === 0) {
      notify({
        kind: 'error',
        title: 'CHƯA CHỌN PHÂN KHÚC RFM',
        message: 'Vui lòng chọn ít nhất 1 phân khúc khách hàng RFM mục tiêu.',
      });
      return;
    }

    setBcSaving(true);
    const res = await adminFetch<unknown>('/api/v1/admin/marketing/broadcasts', {
      method: 'POST',
      body: JSON.stringify({
        campaignId: bcCampaignId || null,
        title: bcTitle.trim(),
        subject: bcSubject.trim(),
        body: bcBody.trim(),
        channel: bcChannel,
        targetRfmSegments: bcSegments,
        voucherCode: bcVoucherCode.trim().toUpperCase() || null,
        sendNow: bcSendNow,
      }),
    });
    setBcSaving(false);

    if (res.ok) {
      setBroadcastModalOpen(false);
      setBcCampaignId('');
      setBcTitle('');
      setBcSubject('');
      setBcBody('');
      setBcVoucherCode('');
      setBcSendNow(false);
      notify({
        kind: 'success',
        title: bcSendNow ? 'ĐÃ PHÁT SÓNG BROADCAST' : 'TẠO CHIẾN DỊCH BROADCAST',
        message: `Đã lưu chiến dịch gửi tin tới ${bcSegments.join(', ')} (áp dụng bộ lọc Opt-in & Quiet Hours).`,
      });
      await loadFlowsAndBroadcasts();
    } else {
      notify({
        kind: 'error',
        title: 'TẠO BROADCAST THẤT BẠI',
        message: res.error?.message || 'Không thể tạo chiến dịch broadcast.',
      });
    }
  };

  const handleSendBroadcastNow = async (bc: MarketingBroadcastDto) => {
    if (!canManage) return;
    setBusyKey(`send-bc-${bc.id}`);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/marketing/broadcasts/${encodeURIComponent(bc.id)}/send`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    );
    setBusyKey(null);
    if (res.ok) {
      notify({
        kind: 'success',
        title: 'GỬI BROADCAST THÀNH CÔNG',
        message: `Đã kích hoạt gửi chiến dịch "${bc.title}" qua MarketingPolicyGuard.`,
      });
      await loadFlowsAndBroadcasts();
    } else {
      notify({
        kind: 'error',
        title: 'GỬI BROADCAST THẤT BẠI',
        message: res.error?.message || 'Không thể gửi chiến dịch này.',
      });
    }
  };

  // Theme tokens
  const cardCls = darkMode
    ? 'border-[#B08A4A]/30 bg-[#1A130E] text-[#FBF7EF]'
    : 'border-[#B08A4A]/25 bg-[#FFFDF9] text-[#1C1410]';
  const subCardCls = darkMode
    ? 'border-[#B08A4A]/25 bg-[#231912] text-[#FBF7EF]'
    : 'border-[#B08A4A]/20 bg-[#FBF7EF] text-[#1C1410]';
  const mutedCls = darkMode ? 'text-[#B4A391]' : 'text-[#7A6A5B]';
  const secondaryCls = darkMode ? 'text-[#DFD2C2]' : 'text-[#5C4B41]';
  const goldTextCls = darkMode ? 'text-[#EBCF8F]' : 'text-[#8A672C]';
  const inputCls = darkMode
    ? 'border-[#B08A4A]/35 bg-[#140E0A] text-[#FBF7EF] placeholder:text-[#8E7D6B] focus:border-[#EBCF8F]'
    : 'border-[#B08A4A]/35 bg-white text-[#1C1410] placeholder:text-[#7A6A5B] focus:border-[#1C1410]';
  const tableHeadCls = darkMode
    ? 'border-b border-[#B08A4A]/25 bg-[#241A13] text-[#EBCF8F]'
    : 'border-b border-[#B08A4A]/20 bg-[#F4EBDA]/75 text-[#8A672C]';

  const enrollStatusBadge = (st: AutomationEnrollmentStatus): string => {
    switch (st) {
      case AutomationEnrollmentStatus.CONVERTED:
        return 'border-emerald-500/45 bg-emerald-500/15 text-emerald-500';
      case AutomationEnrollmentStatus.SENT:
        return 'border-sky-500/45 bg-sky-500/15 text-sky-500';
      case AutomationEnrollmentStatus.SCHEDULED:
        return 'border-[#B08A4A]/45 bg-[#B08A4A]/15 text-[#B08A4A]';
      case AutomationEnrollmentStatus.SUPPRESSED:
        return 'border-amber-500/45 bg-amber-500/15 text-amber-500';
      default:
        return 'border-rose-500/45 bg-rose-500/15 text-rose-500';
    }
  };

  return (
    <div data-testid="marketing-automation-tab" className="space-y-6">
      {/* Header & Governance Summary */}
      <section className={`rounded-3xl border p-6 ${cardCls}`}>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <p className={`ledger-eyebrow ${goldTextCls}`}>
              6-Flow Remarketing Engine · Quiet Hours 22:00–08:00 UTC+7 · Zero-PII Try-On Signal
            </p>
            <h2 className="font-editorial mt-1 text-3xl font-normal tracking-tight">
              Tự động hóa Remarketing &amp; Chiến dịch Gửi tin RFM Broadcast
            </h2>
            <p className={`mt-1 text-xs leading-relaxed ${mutedCls}`}>
              Bảo vệ trải nghiệm khách hàng cao cấp: tự động tôn trọng Opt-in Email/ZNS, trần tối đa
              2 tin/tuần, tự dời lịch ngoài khung Giờ yên tĩnh (22:00–08:00 giờ VN) và chống trùng
              lặp bằng khóa duy nhất <code>(flow_code, dedupe_key)</code>.
            </p>
            <div className="mt-2.5 flex flex-wrap gap-1.5 text-[10.5px]">
              <span className="rounded-full border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-0.5 font-mono font-semibold text-emerald-700 dark:text-emerald-300">
                PolicyGuard: Cap ≤ 2 tin/tuần
              </span>
              <span className="rounded-full border border-[#B08A4A]/45 bg-[#B08A4A]/12 px-2.5 py-0.5 font-mono font-semibold text-[#8A672C] dark:text-[#EBCF8F]">
                Giờ yên tĩnh 22:00–08:00 (VN)
              </span>
              <span className="rounded-full border border-sky-500/40 bg-sky-500/10 px-2.5 py-0.5 font-mono font-semibold text-sky-700 dark:text-sky-300">
                6 Nhóm RFM &amp; Xương sống campaign_id
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void loadFlowsAndBroadcasts()}
              disabled={loading}
              className="rounded-full border border-[#B08A4A]/45 px-4 py-2 text-xs disabled:opacity-50"
            >
              {loading ? 'Đang tải...' : 'Làm mới'}
            </button>
            {canManage ? (
              <>
                <button
                  type="button"
                  data-testid="automation-run-tick-btn"
                  disabled={busyKey === 'run-tick'}
                  onClick={() => void handleRunManualTick()}
                  className="rounded-full border border-emerald-500/50 bg-emerald-500/15 px-4 py-2 text-xs font-semibold text-emerald-600 transition-colors hover:bg-emerald-500/25 disabled:opacity-50 dark:text-emerald-300"
                >
                  {busyKey === 'run-tick' ? 'Đang chạy Tick...' : '▶ Chạy Tick Kiểm tra'}
                </button>
                <button
                  type="button"
                  data-testid="broadcast-create-btn"
                  onClick={() => setBroadcastModalOpen(true)}
                  className={`rounded-full px-5 py-2 text-xs font-semibold uppercase tracking-[0.14em] ${
                    darkMode
                      ? 'bg-[#EBCF8F] text-[#1C1410]'
                      : 'bg-[#1C1410] text-[#EBCF8F]'
                  }`}
                >
                  + Tạo Broadcast RFM
                </button>
              </>
            ) : null}
          </div>
        </div>

        {errorMsg ? (
          <div
            role="alert"
            className="mt-4 rounded-2xl border border-[#8B2E2E]/40 bg-[#FFF5F4] px-4 py-2.5 text-xs text-[#8B2E2E]"
          >
            {errorMsg}
          </div>
        ) : null}

        <div className="mt-5 grid grid-cols-2 gap-3.5 lg:grid-cols-5">
          <div className={`telemetry-spotlight-card rounded-2xl border p-4 ${subCardCls}`}>
            <p className={`text-[10px] font-semibold uppercase tracking-[0.14em] ${mutedCls}`}>
              Luồng đang bật
            </p>
            <p className="adm-tabular mt-1 font-mono text-2xl font-semibold">
              <AnimatedTelemetryNumber value={totals.enabled} /> / 6
            </p>
          </div>
          <div className={`telemetry-spotlight-card rounded-2xl border p-4 ${subCardCls}`}>
            <p className={`text-[10px] font-semibold uppercase tracking-[0.14em] ${mutedCls}`}>
              Đã lên lịch (SCHEDULED)
            </p>
            <p className={`adm-tabular mt-1 font-mono text-2xl font-semibold ${goldTextCls}`}>
              <AnimatedTelemetryNumber value={totals.scheduled} />
            </p>
          </div>
          <div className={`telemetry-spotlight-card rounded-2xl border p-4 ${subCardCls}`}>
            <p className={`text-[10px] font-semibold uppercase tracking-[0.14em] ${mutedCls}`}>
              Đã gửi (SENT)
            </p>
            <p className="adm-tabular mt-1 font-mono text-2xl font-semibold text-sky-500">
              <AnimatedTelemetryNumber value={totals.sent} />
            </p>
          </div>
          <div className={`telemetry-spotlight-card rounded-2xl border p-4 ${subCardCls}`}>
            <p className={`text-[10px] font-semibold uppercase tracking-[0.14em] ${mutedCls}`}>
              Chuyển đổi (CONVERTED)
            </p>
            <p className="adm-tabular mt-1 font-mono text-2xl font-semibold text-emerald-500">
              <AnimatedTelemetryNumber value={totals.converted} />
            </p>
          </div>
          <div className={`telemetry-spotlight-card rounded-2xl border p-4 ${subCardCls}`}>
            <p className={`text-[10px] font-semibold uppercase tracking-[0.14em] ${mutedCls}`}>
              Đã chặn chính sách (SUPPRESSED)
            </p>
            <p className="adm-tabular mt-1 font-mono text-2xl font-semibold text-amber-500">
              <AnimatedTelemetryNumber value={totals.suppressed} />
            </p>
          </div>
        </div>

        <div className="mt-5 flex flex-wrap gap-2">
          {(
            [
              ['flows', '1. 6 Luồng Remarketing Tự động'],
              ['enrollments', `2. Phễu & Lý do Chặn (${enrollments.length})`],
              ['broadcasts', `3. Chiến dịch Broadcast RFM (${broadcasts.length})`],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              data-testid={`auto-subtab-${key}`}
              onClick={() => setSection(key)}
              className={`rounded-full px-4 py-2 text-xs font-medium transition-colors ${
                section === key
                  ? darkMode
                    ? 'bg-[#EBCF8F] text-[#1C1410]'
                    : 'bg-[#1C1410] text-[#EBCF8F]'
                  : darkMode
                    ? 'border border-[#B08A4A]/35 bg-[#231912] text-[#DFD2C2]'
                    : 'border border-[#B08A4A]/35 bg-[#FBF7EF] text-[#5C4B41]'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </section>

      {/* SECTION 1: 6 REMARKETING FLOWS */}
      {section === 'flows' ? (
        <section className="grid gap-4 md:grid-cols-2">
          {displayFlows.map((flow) => {
            const meta = FLOW_META[flow.flowCode];
            const stats = flow.stats ?? {
              scheduled: 0,
              sent: 0,
              converted: 0,
              suppressed: 0,
              failed: 0,
            };
            return (
              <article
                key={flow.flowCode}
                data-testid={`automation-flow-card-${flow.flowCode}`}
                className={`flex flex-col justify-between gap-4 rounded-3xl border p-5 ${cardCls}`}
              >
                <div>
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="rounded-md bg-[#1C1410] px-2 py-0.5 font-mono text-[10px] font-bold text-[#EBCF8F]">
                          {flow.flowCode}
                        </span>
                        {meta.zeroPiiBadge ? (
                          <span className="rounded-full border border-emerald-500/45 bg-emerald-500/15 px-2 py-0.5 font-mono text-[9.5px] font-semibold text-emerald-500">
                            ZERO-PII GUARD
                          </span>
                        ) : null}
                      </div>
                      <h3 className="font-editorial mt-2 text-2xl leading-tight">
                        {meta.titleVi}
                      </h3>
                      <p className={`mt-1 text-xs leading-relaxed ${mutedCls}`}>
                        {flow.description || meta.triggerHint}
                      </p>
                    </div>

                    {canManage ? (
                      <button
                        type="button"
                        disabled={busyKey === `toggle-${flow.flowCode}`}
                        onClick={() => void handleToggleFlow(flow)}
                        className={`shrink-0 rounded-full border px-3 py-1 font-mono text-[10.5px] font-semibold transition-colors ${
                          flow.isEnabled
                            ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-500'
                            : 'border-[#7A6A5B]/45 bg-[#7A6A5B]/15 text-[#7A6A5B]'
                        }`}
                      >
                        {flow.isEnabled ? '● ĐANG BẬT' : '○ ĐANG TẮT'}
                      </button>
                    ) : null}
                  </div>

                  <div className={`mt-3 grid grid-cols-2 gap-2 rounded-2xl border p-3 text-xs ${subCardCls}`}>
                    <div>
                      <p className={`text-[10px] uppercase ${mutedCls}`}>Độ trễ kích hoạt</p>
                      <p className="mt-0.5 font-mono font-semibold">
                        {formatDelayLabel(flow.delayMinutes)}
                      </p>
                    </div>
                    <div>
                      <p className={`text-[10px] uppercase ${mutedCls}`}>Ưu tiên kênh gửi</p>
                      <p className="mt-0.5 font-medium">
                        {CHANNEL_PRIORITY_LABEL[flow.channelPriority] ?? flow.channelPriority}
                      </p>
                    </div>
                  </div>

                  {/* Funnel Metrics Bar */}
                  <div className="mt-3">
                    <LiveStackedHealthBar
                      isDark={darkMode}
                      segments={[
                        { id: 'scheduled', label: 'Lên lịch', value: stats.scheduled, tone: 'gold' },
                        { id: 'sent', label: 'Đã gửi', value: stats.sent, tone: 'slate' },
                        { id: 'converted', label: 'Chuyển đổi', value: stats.converted, tone: 'emerald' },
                        { id: 'suppressed', label: 'Bị chặn', value: stats.suppressed, tone: 'amber' },
                      ]}
                    />
                    <div className={`mt-2 flex flex-wrap gap-3 font-mono text-[10.5px] ${mutedCls}`}>
                      <span>Scheduled: <strong>{stats.scheduled}</strong></span>
                      <span>Sent: <strong className="text-sky-500">{stats.sent}</strong></span>
                      <span>Converted: <strong className="text-emerald-500">{stats.converted}</strong></span>
                      <span>Suppressed: <strong className="text-amber-500">{stats.suppressed}</strong></span>
                    </div>
                  </div>
                </div>

                {canManage ? (
                  <div className="flex items-center justify-between border-t border-[#B08A4A]/20 pt-3 text-xs">
                    <span className={`font-mono text-[10px] ${mutedCls}`}>
                      Cập nhật: {formatDateTimeVi(flow.updatedAt)}
                    </span>
                    <button
                      type="button"
                      onClick={() => openEditFlow(flow)}
                      className="rounded-full border border-[#B08A4A]/45 px-3.5 py-1 text-[11px] font-medium hover:bg-[#B08A4A]/10"
                    >
                      Chỉnh độ trễ &amp; Kênh
                    </button>
                  </div>
                ) : null}
              </article>
            );
          })}
        </section>
      ) : null}

      {/* SECTION 2: ENROLLMENTS & SUPPRESSION REASONS */}
      {section === 'enrollments' ? (
        <section className={`overflow-hidden rounded-3xl border ${cardCls}`}>
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#B08A4A]/20 px-6 py-4">
            <div>
              <p className={`ledger-eyebrow ${goldTextCls}`}>
                Automation Enrollments · MarketingPolicyGuard Audit
              </p>
              <h3 className="font-editorial mt-0.5 text-2xl">
                Lịch sử Khớp luồng &amp; Lý do Chặn chính sách ({enrollments.length})
              </h3>
            </div>
            <div className="flex flex-wrap gap-2">
              <select
                value={enrollmentCampaignFilter}
                onChange={(e) => setEnrollmentCampaignFilter(e.target.value)}
                aria-label="Lọc theo Chiến dịch Marketing"
                className={`rounded-full border px-3 py-1.5 text-xs ${inputCls}`}
              >
                <option value="ALL">Mọi chiến dịch ({campaigns.length})</option>
                {campaigns.map((c) => (
                  <option key={c.id} value={c.id}>
                    [{c.code}] {c.name}
                  </option>
                ))}
              </select>
              <select
                value={flowFilter}
                onChange={(e) => setFlowFilter(e.target.value as 'ALL' | AutomationFlowCode)}
                aria-label="Lọc theo luồng"
                className={`rounded-full border px-3 py-1.5 text-xs ${inputCls}`}
              >
                <option value="ALL">Tất cả 6 luồng</option>
                {Object.values(AutomationFlowCode).map((code) => (
                  <option key={code} value={code}>
                    {code}
                  </option>
                ))}
              </select>
              <select
                value={statusFilter}
                onChange={(e) =>
                  setStatusFilter(e.target.value as 'ALL' | AutomationEnrollmentStatus)
                }
                aria-label="Lọc trạng thái gửi"
                className={`rounded-full border px-3 py-1.5 text-xs ${inputCls}`}
              >
                <option value="ALL">Mọi trạng thái</option>
                {Object.values(AutomationEnrollmentStatus).map((st) => (
                  <option key={st} value={st}>
                    {st}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="overflow-x-auto w-full">
            <table className="w-full text-left text-xs">
              <thead className={`text-[10px] uppercase tracking-[0.14em] ${tableHeadCls}`}>
                <tr>
                  <th className="px-5 py-3">Luồng &amp; Dedupe Key</th>
                  <th className="px-4 py-3">Người nhận &amp; Kênh</th>
                  <th className="whitespace-nowrap px-4 py-3">Trạng thái</th>
                  <th className="px-4 py-3">Lý do Chặn (Suppression)</th>
                  <th className="whitespace-nowrap px-5 py-3 text-right">Lịch gửi / Hoàn tất</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#B08A4A]/15">
                {filteredEnrollments.length === 0 ? (
                  <tr>
                    <td colSpan={5} className={`px-6 py-8 text-center text-xs ${mutedCls}`}>
                      Chưa có bản ghi khớp luồng nào. Nhấn &ldquo;▶ Chạy Tick Kiểm tra&rdquo; để quét
                      sự kiện mới.
                    </td>
                  </tr>
                ) : (
                  enrollmentsPag.paginatedItems.map((en) => {
                    const recipient = en.email || en.phone || en.userId || '—';
                    const linkedCamp = en.campaignId ? campaignById.get(en.campaignId) : null;
                    return (
                    <tr key={en.id}>
                      <td className="px-5 py-3">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="whitespace-nowrap font-mono text-[11px] font-bold">{en.flowCode}</span>
                          {en.campaignId ? (
                            <span
                              className="max-w-[150px] truncate rounded-full border border-[#B08A4A]/40 bg-[#B08A4A]/15 px-2 py-0.5 font-mono text-[9.5px] font-semibold text-[#8A672C] dark:text-[#EBCF8F]"
                              title={linkedCamp ? `${linkedCamp.code} · ${linkedCamp.name}` : en.campaignId}
                            >
                              {linkedCamp ? linkedCamp.code : en.campaignId.slice(0, 8)}
                            </span>
                          ) : null}
                        </div>
                        <p className={`max-w-[240px] truncate font-mono text-[10px] ${mutedCls}`} title={en.dedupeKey}>
                          {en.dedupeKey}
                        </p>
                      </td>
                      <td className="px-4 py-3 font-mono text-[11px]">
                        <p className="max-w-[220px] truncate" title={recipient}>{recipient}</p>
                        <p className={`whitespace-nowrap text-[10px] ${mutedCls}`}>{en.channel || 'PENDING'}</p>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3">
                        <span
                          className={`inline-flex whitespace-nowrap rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold ${enrollStatusBadge(en.status)}`}
                        >
                          {en.status}
                        </span>
                      </td>
                      <td className="px-4 py-3 font-mono text-[10.5px]">
                        {en.suppressionReason ? (
                          <span
                            className="inline-block max-w-[220px] truncate rounded-md bg-amber-500/15 px-2 py-0.5 text-amber-600 dark:text-amber-300"
                            title={en.suppressionReason}
                          >
                            {en.suppressionReason}
                          </span>
                        ) : (
                          <span className={mutedCls}>—</span>
                        )}
                      </td>
                      <td className={`whitespace-nowrap px-5 py-3 text-right font-mono text-[10.5px] tabular-nums ${mutedCls}`}>
                        <p>Lịch: {formatDateTimeVi(en.scheduledFor)}</p>
                        {en.sentAt ? <p>Gửi: {formatDateTimeVi(en.sentAt)}</p> : null}
                      </td>
                    </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
          <PaginationBar
            page={enrollmentsPag.page}
            pageSize={enrollmentsPag.pageSize}
            totalItems={enrollmentsPag.totalItems}
            onPageChange={enrollmentsPag.setPage}
            onPageSizeChange={enrollmentsPag.setPageSize}
            pageSizeOptions={enrollmentsPag.pageSizeOptions}
            itemLabel="bản ghi"
            loading={loading}
          />
        </section>
      ) : null}

      {/* SECTION 3: RFM BROADCASTS */}
      {section === 'broadcasts' ? (
        <section className={`rounded-3xl border p-6 ${cardCls}`}>
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className={`ledger-eyebrow ${goldTextCls}`}>
                RFM Targeted Broadcasts · /api/v1/admin/marketing/broadcasts
              </p>
              <h3 className="font-editorial mt-0.5 text-2xl">
                Chiến dịch Gửi tin theo Phân khúc RFM ({filteredBroadcasts.length})
              </h3>
            </div>
            <select
              value={broadcastCampaignFilter}
              onChange={(e) => setBroadcastCampaignFilter(e.target.value)}
              aria-label="Lọc Broadcast theo chiến dịch"
              className={`rounded-full border px-3 py-1.5 text-xs ${inputCls}`}
            >
              <option value="ALL">Tất cả chiến dịch ({campaigns.length})</option>
              {campaigns.map((c) => (
                <option key={c.id} value={c.id}>
                  [{c.code}] {c.name}
                </option>
              ))}
            </select>
          </div>

          {filteredBroadcasts.length === 0 ? (
            <p className={`py-8 text-center text-xs ${mutedCls}`}>
              Chưa có chiến dịch Broadcast nào. Nhấn &ldquo;+ Tạo Broadcast RFM&rdquo; để gửi ưu đãi
              tới nhóm Champions / At Risk.
            </p>
          ) : (
            <>
            <div className="grid gap-4 md:grid-cols-2">
              {broadcastsPag.paginatedItems.map((bc) => (
                <article
                  key={bc.id}
                  className={`flex flex-col justify-between gap-3 rounded-2xl border p-4 ${subCardCls}`}
                >
                  <div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="rounded-full bg-[#1C1410] px-2.5 py-0.5 font-mono text-[10px] font-semibold text-[#EBCF8F]">
                        {bc.channel}
                      </span>
                      <span className="rounded-full border border-[#B08A4A]/40 px-2.5 py-0.5 font-mono text-[10px] font-semibold">
                        {bc.status}
                      </span>
                    </div>
                    <h4 className="font-editorial mt-2 text-2xl">{bc.title}</h4>
                    <p className={`mt-0.5 text-xs font-medium ${secondaryCls}`}>
                      Chủ đề: {bc.subject}
                    </p>
                    <p className={`mt-1 line-clamp-2 text-xs ${mutedCls}`}>{bc.body}</p>
                    <div className="mt-2.5 flex flex-wrap gap-1">
                      {(bc.targetRfmSegments ?? []).map((seg) => (
                        <span
                          key={seg}
                          className="rounded-full border border-[#B08A4A]/35 px-2 py-0.5 font-mono text-[10px]"
                        >
                          {seg}
                        </span>
                      ))}
                      {bc.campaignId ? (
                        <span
                          className="max-w-[200px] truncate rounded-full border border-[#B08A4A]/45 bg-[#B08A4A]/15 px-2 py-0.5 font-mono text-[10px] font-semibold text-[#8A672C] dark:text-[#EBCF8F]"
                          title={campaignById.get(bc.campaignId)?.name ?? bc.campaignId}
                        >
                          Chiến dịch: {campaignById.get(bc.campaignId)?.code ?? bc.campaignId.slice(0, 8)}
                        </span>
                      ) : null}
                      {bc.voucherCode ? (
                        <span className="rounded-full bg-[#B08A4A]/20 px-2 py-0.5 font-mono text-[10px] font-bold">
                          Voucher: {bc.voucherCode}
                        </span>
                      ) : null}
                    </div>
                    <div className={`mt-3 flex flex-wrap gap-3 font-mono text-[10.5px] ${mutedCls}`}>
                      <span>Mục tiêu: <strong>{bc.totalTargeted}</strong></span>
                      <span>Đã gửi: <strong className="text-emerald-500">{bc.totalSent}</strong></span>
                      <span>Chặn: <strong className="text-amber-500">{bc.totalSuppressed}</strong></span>
                    </div>
                  </div>

                  {canManage && (bc.status === 'DRAFT' || bc.status === 'SCHEDULED') ? (
                    <div className="flex justify-end border-t border-[#B08A4A]/20 pt-3">
                      <button
                        type="button"
                        disabled={busyKey === `send-bc-${bc.id}`}
                        onClick={() => void handleSendBroadcastNow(bc)}
                        className="rounded-full bg-[#1E4B32] px-4 py-1.5 text-[11px] font-semibold text-white disabled:opacity-50"
                      >
                        {busyKey === `send-bc-${bc.id}` ? 'Đang gửi...' : 'Gửi ngay (Broadcast)'}
                      </button>
                    </div>
                  ) : null}
                </article>
              ))}
            </div>
            <div className="mt-4 overflow-hidden rounded-2xl border border-[#B08A4A]/20">
              <PaginationBar
                page={broadcastsPag.page}
                pageSize={broadcastsPag.pageSize}
                totalItems={broadcastsPag.totalItems}
                onPageChange={broadcastsPag.setPage}
                onPageSizeChange={broadcastsPag.setPageSize}
                pageSizeOptions={broadcastsPag.pageSizeOptions}
                itemLabel="chiến dịch Broadcast"
                loading={loading}
              />
            </div>
            </>
          )}
        </section>
      ) : null}

      {/* MODAL: EDIT FLOW DELAY & CHANNEL */}
      {editingFlow ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Cấu hình Luồng Remarketing"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#0D0805]/65 p-4 backdrop-blur-xs"
        >
          <form
            onSubmit={handleSaveFlowConfig}
            className={`w-full max-w-md rounded-3xl border p-6 shadow-2xl ${cardCls}`}
          >
            <p className={`ledger-eyebrow ${goldTextCls}`}>Cấu hình Luồng Tự động</p>
            <h3 className="font-editorial mt-1 text-2xl">{editingFlow.flowCode}</h3>

            <div className="mt-4 space-y-4">
              <label className="block text-xs">
                <span className={secondaryCls}>Độ trễ kích hoạt (phút)</span>
                <input
                  type="number"
                  min={0}
                  max={525600}
                  required
                  value={editDelayMinutes}
                  onChange={(e) => setEditDelayMinutes(e.target.value)}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>

              <label className="block text-xs">
                <span className={secondaryCls}>Thứ tự ưu tiên kênh gửi</span>
                <select
                  value={editChannelPriority}
                  onChange={(e) =>
                    setEditChannelPriority(e.target.value as AutomationChannelPriority)
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                >
                  {Object.values(AutomationChannelPriority).map((ch) => (
                    <option key={ch} value={ch}>
                      {CHANNEL_PRIORITY_LABEL[ch]}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="mt-6 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditingFlow(null)}
                className="rounded-full border border-[#B08A4A]/40 px-4 py-2 text-xs"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={busyKey === `save-${editingFlow.flowCode}`}
                className={`rounded-full px-5 py-2 text-xs font-semibold uppercase tracking-[0.12em] ${
                  darkMode
                    ? 'bg-[#EBCF8F] text-[#1C1410]'
                    : 'bg-[#1C1410] text-[#EBCF8F]'
                }`}
              >
                Lưu cấu hình
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {/* MODAL: CREATE RFM BROADCAST */}
      {broadcastModalOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Tạo chiến dịch Broadcast RFM"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#0D0805]/65 p-4 backdrop-blur-xs"
        >
          <form
            onSubmit={handleCreateBroadcast}
            className={`max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-3xl border p-6 shadow-2xl ${cardCls}`}
          >
            <div className="flex items-start justify-between gap-3 border-b border-[#B08A4A]/20 pb-4">
              <div>
                <p className={`ledger-eyebrow ${goldTextCls}`}>RFM Segment Broadcast Builder</p>
                <h3 className="font-editorial mt-0.5 text-2xl">Tạo Chiến dịch Gửi tin RFM</h3>
              </div>
              <button
                type="button"
                onClick={() => setBroadcastModalOpen(false)}
                className="rounded-full border border-[#B08A4A]/40 px-3 py-1 text-xs"
              >
                Đóng
              </button>
            </div>

            <div className="mt-4 space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <label className="text-xs">
                  <span className={secondaryCls}>Tên chiến dịch nội bộ *</span>
                  <input
                    type="text"
                    required
                    value={bcTitle}
                    onChange={(e) => setBcTitle(e.target.value)}
                    placeholder="VD: Private Sale Thu Đông cho VIP"
                    className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                  />
                </label>

                <label className="text-xs">
                  <span className={secondaryCls}>Kênh phát sóng</span>
                  <select
                    value={bcChannel}
                    onChange={(e) =>
                      setBcChannel(e.target.value as 'EMAIL' | 'ZALO_ZNS' | 'EMAIL_AND_ZNS')
                    }
                    className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                  >
                    <option value="EMAIL">Email SMTP</option>
                    <option value="ZALO_ZNS">Zalo ZNS</option>
                    <option value="EMAIL_AND_ZNS">Email + Zalo ZNS</option>
                  </select>
                </label>
              </div>

              <label className="block text-xs">
                <span className={secondaryCls}>Tiêu đề Email / Tin nhắn (Subject) *</span>
                <input
                  type="text"
                  required
                  value={bcSubject}
                  onChange={(e) => setBcSubject(e.target.value)}
                  placeholder="TryVibe Atelier — Đặc quyền mở bán sớm dành riêng cho Quý khách"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                />
              </label>

              <label className="block text-xs">
                <span className={secondaryCls}>Nội dung thông điệp *</span>
                <textarea
                  rows={4}
                  required
                  value={bcBody}
                  onChange={(e) => setBcBody(e.target.value)}
                  placeholder="Kính mời Quý khách khám phá bộ sưu tập mới kèm mã ưu đãi..."
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                />
              </label>

              <label className="block text-xs">
                <span className={secondaryCls}>Gắn Chiến dịch Marketing (campaign_id · tùy chọn)</span>
                <select
                  value={bcCampaignId}
                  onChange={(e) => setBcCampaignId(e.target.value)}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                >
                  <option value="">-- Không gắn chiến dịch cụ thể --</option>
                  {campaigns.map((c) => (
                    <option key={c.id} value={c.id}>
                      [{c.code}] {c.name} ({c.status})
                    </option>
                  ))}
                </select>
              </label>

              <label className="block text-xs">
                <span className={secondaryCls}>Mã Voucher đính kèm (tùy chọn)</span>
                <input
                  type="text"
                  value={bcVoucherCode}
                  onChange={(e) => setBcVoucherCode(e.target.value.toUpperCase())}
                  placeholder="VD: VIPPRIVATE20"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs uppercase ${inputCls}`}
                />
              </label>

              <div>
                <p className={`mb-2 text-xs font-medium ${secondaryCls}`}>
                  Chọn Phân khúc RFM mục tiêu ({bcSegments.length} đã chọn) *
                </p>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                  {Object.values(RfmSegment).map((seg) => {
                    const checked = bcSegments.includes(seg);
                    return (
                      <label
                        key={seg}
                        className={`flex cursor-pointer items-center gap-2 rounded-xl border px-3 py-2 text-[11px] ${
                          checked
                            ? darkMode
                              ? 'border-[#EBCF8F]/60 bg-[#2E2116] text-[#EBCF8F]'
                              : 'border-[#1C1410] bg-[#1C1410] text-[#EBCF8F]'
                            : 'border-[#B08A4A]/30'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() =>
                            setBcSegments((prev) =>
                              prev.includes(seg) ? prev.filter((s) => s !== seg) : [...prev, seg],
                            )
                          }
                          className="accent-[#B08A4A]"
                        />
                        <span className="truncate">{RFM_LABEL_VI[seg]}</span>
                      </label>
                    );
                  })}
                </div>
              </div>

              <label className="flex cursor-pointer items-center gap-2 text-xs">
                <input
                  type="checkbox"
                  checked={bcSendNow}
                  onChange={(e) => setBcSendNow(e.target.checked)}
                  className="accent-[#B08A4A]"
                />
                <span>Phát sóng ngay sau khi tạo (vẫn tuân thủ Opt-in, Cap ≤ 2/tuần &amp; Quiet Hours)</span>
              </label>
            </div>

            <div className="mt-6 flex justify-end gap-2 border-t border-[#B08A4A]/20 pt-4">
              <button
                type="button"
                onClick={() => setBroadcastModalOpen(false)}
                className="rounded-full border border-[#B08A4A]/40 px-4 py-2 text-xs"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={bcSaving}
                className={`rounded-full px-6 py-2 text-xs font-semibold uppercase tracking-[0.12em] disabled:opacity-50 ${
                  darkMode
                    ? 'bg-[#EBCF8F] text-[#1C1410]'
                    : 'bg-[#1C1410] text-[#EBCF8F]'
                }`}
              >
                {bcSaving ? 'Đang lưu...' : bcSendNow ? 'Tạo & Phát sóng ngay' : 'Lưu Nháp Broadcast'}
              </button>
            </div>
          </form>
        </div>
      ) : null}
    </div>
  );
}
