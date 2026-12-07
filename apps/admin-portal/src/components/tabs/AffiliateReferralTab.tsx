'use client';

import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  AffiliateChannelType,
  AffiliateCommissionStatus,
  AffiliateStatus,
  KOL_PIT_THRESHOLD_VND,
  KolDeliverableStatus,
  KolSettlementStatus,
  KolTierLevel,
  MediaAssetType,
  Permission,
  Role,
  calculateKolPitWithholdingVnd,
  formatRoleLabelVi,
  hasPermission,
  type AffiliateCommissionDto,
  type AttributionAnalyticsDto,
  type KolAffiliateDto,
  type KolCommissionTierRule,
  type MediaAssetDto,
  type ProductSpuDto,
} from '@atelier/contracts';
import {
  AnimatedTelemetryNumber,
  LiveDonutBreakdownChart,
  LiveStreamProgressBar,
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

export interface AffiliateReferralNotifyPayload {
  kind: 'success' | 'error' | 'info';
  title?: string;
  message: string;
}

export interface AffiliateReferralTabProps {
  roles?: readonly Role[];
  session?: AdminStoredSession | null;
  mfaVerified?: boolean;
  darkMode?: boolean;
  onNotify?: (payload: AffiliateReferralNotifyPayload) => void;
  onRefreshOverview?: () => void;
}

type AffSection = 'analytics' | 'directory' | 'seedings' | 'settlements' | 'commissions';

interface CampaignSelectItem {
  id: string;
  slug: string;
  name: string;
  status: string;
}

interface SkuOptionItem {
  skuId: string;
  skuCode: string;
  productId: string;
  productName: string;
  label: string;
}

interface CommissionTierDraft {
  minRevenueVnd: string;
  maxRevenueVnd: string;
  ratePct: string;
  kpiBonusVnd: string;
}

interface AffiliateFormState {
  id: string | null;
  code: string;
  displayName: string;
  email: string;
  phone: string;
  channelType: AffiliateChannelType;
  socialHandle: string;
  tierLevel: KolTierLevel;
  fixedCastingFeeVnd: string;
  commissionRatePct: string;
  commissionTiers: CommissionTierDraft[];
  status: AffiliateStatus;
  bankBin: string;
  bankName: string;
  bankAccountNo: string;
  bankAccountHolder: string;
  taxCodeOrCccd: string;
  pitWithholdingEnabled: boolean;
}

interface KolSeedingRowView {
  id: string;
  affiliateId: string;
  affiliateCode?: string | null;
  affiliateName?: string | null;
  campaignId?: string | null;
  campaignName?: string | null;
  orderId?: string | null;
  orderCode?: string | null;
  items?: Array<Record<string, unknown>>;
  itemsSummary?: Array<Record<string, unknown>>;
  seedingCogsVnd?: number | null;
  costRedacted?: boolean;
  recipientName?: string | null;
  recipientPhone?: string | null;
  shippingAddress?: string | null;
  contentDeliverableUrl?: string | null;
  deliverableStatus: KolDeliverableStatus;
  dueDate?: string | null;
  dueAt?: string | null;
  postedAt?: string | null;
  notes?: string | null;
  note?: string | null;
  createdAt?: string;
}

interface KolSettlementRowView {
  id: string;
  settlementCode: string;
  affiliateId: string;
  affiliateCode?: string | null;
  affiliateName?: string | null;
  campaignId?: string | null;
  periodFrom?: string | null;
  periodTo?: string | null;
  commissionIds?: string[];
  commissionApprovedVnd: number;
  castingFeeVnd: number;
  kpiBonusVnd: number;
  grossPayoutVnd: number;
  pitWithholdingApplied?: boolean;
  pitTaxWithheldVnd: number;
  netPayoutVnd: number;
  status: KolSettlementStatus;
  bankBin?: string | null;
  bankName?: string | null;
  bankAccountNo?: string | null;
  bankAccountHolder?: string | null;
  vietQrPayload?: string | null;
  vietQrImageUrl?: string | null;
  bankRefCode?: string | null;
  paymentAdviceUrl?: string | null;
  approvedAt?: string | null;
  paidAt?: string | null;
  note?: string | null;
  createdAt?: string;
}

interface AssignCampaignResultView {
  affiliateCode: string;
  affiliateName: string;
  campaignName: string;
  trackingUrl: string;
  voucherCode: string | null;
}

const VN_BANK_BINS = [
  { bin: '970436', name: 'Vietcombank' },
  { bin: '970407', name: 'Techcombank' },
  { bin: '970422', name: 'MB Bank' },
  { bin: '970416', name: 'ACB' },
  { bin: '970418', name: 'BIDV' },
  { bin: '970415', name: 'VietinBank' },
  { bin: '970432', name: 'VPBank' },
  { bin: '970423', name: 'TPBank' },
  { bin: '970403', name: 'Sacombank' },
] as const;

const TIER_LABEL: Record<KolTierLevel, string> = {
  [KolTierLevel.NANO]: 'Tầng 1 · NANO (< 10K)',
  [KolTierLevel.MICRO]: 'Tầng 2 · MICRO (10K–100K)',
  [KolTierLevel.MACRO]: 'Tầng 3 · MACRO (100K–500K)',
  [KolTierLevel.AMBASSADOR]: 'Tầng 4 · AMBASSADOR (Đại sứ)',
};

const DELIVERABLE_STATUS_LABEL: Record<KolDeliverableStatus, string> = {
  [KolDeliverableStatus.SENT_SAMPLE]: 'SENT_SAMPLE · Đã gửi mẫu',
  [KolDeliverableStatus.CONTENT_POSTED]: 'CONTENT_POSTED · Đã trả bài',
  [KolDeliverableStatus.OVERDUE]: 'OVERDUE · Quá hạn trả bài',
};

const SETTLEMENT_STATUS_LABEL: Record<KolSettlementStatus, string> = {
  [KolSettlementStatus.DRAFT]: 'DRAFT · Nháp quyết toán',
  [KolSettlementStatus.APPROVED]: 'APPROVED · Đã duyệt chi',
  [KolSettlementStatus.PAID]: 'PAID · Đã tất toán UNC',
};

function resolveMediaUrl(asset: MediaAssetDto & { url?: string }): string | null {
  if (asset.publicUrl) return asset.publicUrl;
  if (asset.url) return asset.url;
  const variants = asset.variants ?? {};
  for (const k of ['1600w', '960w', '720w', 'preview_url', '480w']) {
    const entry = variants[k];
    if (typeof entry === 'string') return entry;
    if (entry && typeof entry === 'object' && 'url' in entry) return entry.url;
  }
  return null;
}

const STOREFRONT_BASE_URL =
  process.env.NEXT_PUBLIC_STOREFRONT_URL || 'http://127.0.0.1:3000';

const FORMAT_VND = (amount: number): string =>
  `${new Intl.NumberFormat('vi-VN').format(Math.round(amount))}₫`;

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

const CHANNEL_LABEL: Record<AffiliateChannelType, string> = {
  [AffiliateChannelType.TIKTOK]: 'TikTok',
  [AffiliateChannelType.INSTAGRAM]: 'Instagram',
  [AffiliateChannelType.YOUTUBE]: 'YouTube',
  [AffiliateChannelType.FACEBOOK]: 'Facebook',
  [AffiliateChannelType.CUSTOMER_REFERRAL]: 'Khách giới thiệu',
};

const COMMISSION_STATUS_LABEL: Record<AffiliateCommissionStatus, string> = {
  [AffiliateCommissionStatus.PENDING]: 'PENDING · Chờ 14 ngày',
  [AffiliateCommissionStatus.APPROVED]: 'APPROVED · Đủ điều kiện chi trả',
  [AffiliateCommissionStatus.PAID]: 'PAID · Đã tất toán',
  [AffiliateCommissionStatus.CLAWBACK_RMA]: 'CLAWBACK_RMA · Thu hồi RMA',
  [AffiliateCommissionStatus.CANCELLED]: 'CANCELLED · Đơn hủy',
};

const EMPTY_AFF_FORM: AffiliateFormState = {
  id: null,
  code: '',
  displayName: '',
  email: '',
  phone: '',
  channelType: AffiliateChannelType.TIKTOK,
  socialHandle: '',
  tierLevel: KolTierLevel.MICRO,
  fixedCastingFeeVnd: '0',
  commissionRatePct: '8',
  commissionTiers: [
    { minRevenueVnd: '0', maxRevenueVnd: '50000000', ratePct: '8', kpiBonusVnd: '0' },
    { minRevenueVnd: '50000000', maxRevenueVnd: '', ratePct: '12', kpiBonusVnd: '2000000' },
  ],
  status: AffiliateStatus.ACTIVE,
  bankBin: '970436',
  bankName: 'Vietcombank',
  bankAccountNo: '',
  bankAccountHolder: '',
  taxCodeOrCccd: '',
  pitWithholdingEnabled: true,
};

const DONUT_PALETTE = ['#B08A4A', '#2E6B47', '#3B6EA5', '#D9822B', '#8B2E2E', '#6B4E71'];

export function AffiliateReferralTab({
  roles: rolesProp,
  session: sessionProp,
  mfaVerified = false,
  darkMode = false,
  onNotify,
  onRefreshOverview,
}: AffiliateReferralTabProps) {
  const effectiveSession = sessionProp ?? getAdminSession();
  const roles = useMemo(
    () => rolesProp ?? effectiveSession?.user.roles ?? ([] as readonly Role[]),
    [rolesProp, effectiveSession],
  );
  const canManageAffiliates = useMemo(
    () =>
      roles.includes(Role.SUPER_ADMIN) ||
      hasPermission(roles, Permission.MARKETING_CAMPAIGN_MANAGE),
    [roles],
  );
  // STRICT Gate: Affiliate Payout Settlement is EXCLUSIVELY SUPER_ADMIN + 2FA!
  const isSuperAdmin = useMemo(() => roles.includes(Role.SUPER_ADMIN), [roles]);
  const effectiveMfaVerified = Boolean(mfaVerified || effectiveSession?.mfaVerified);
  const canSettlePayouts = isSuperAdmin && effectiveMfaVerified;

  const notify = useCallback(
    (payload: AffiliateReferralNotifyPayload) => {
      if (onNotify) onNotify(payload);
      else emitPortalToast(payload);
    },
    [onNotify],
  );

  const [section, setSection] = useState<AffSection>('analytics');
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [affiliates, setAffiliates] = useState<KolAffiliateDto[]>([]);
  const [commissions, setCommissions] = useState<AffiliateCommissionDto[]>([]);
  const [analytics, setAnalytics] = useState<AttributionAnalyticsDto | null>(null);
  const [campaigns, setCampaigns] = useState<CampaignSelectItem[]>([]);
  const [skuOptions, setSkuOptions] = useState<SkuOptionItem[]>([]);
  const [seedings, setSeedings] = useState<KolSeedingRowView[]>([]);
  const [settlements, setSettlements] = useState<KolSettlementRowView[]>([]);

  // Filters
  const [commStatusFilter, setCommStatusFilter] = useState<'ALL' | AffiliateCommissionStatus>('ALL');
  const [commAffiliateFilter, setCommAffiliateFilter] = useState<string>('ALL');
  const [seedingStatusFilter, setSeedingStatusFilter] = useState<'ALL' | KolDeliverableStatus>('ALL');
  const [seedingAffiliateFilter, setSeedingAffiliateFilter] = useState<string>('ALL');
  const [settlementStatusFilter, setSettlementStatusFilter] = useState<'ALL' | KolSettlementStatus>('ALL');
  const [settlementAffiliateFilter, setSettlementAffiliateFilter] = useState<string>('ALL');

  // Tier 1: Assign Campaign + KOL Voucher Modal
  const [assignModalAff, setAssignModalAff] = useState<KolAffiliateDto | null>(null);
  const [assignCampaignId, setAssignCampaignId] = useState('');
  const [assignVoucherCode, setAssignVoucherCode] = useState('');
  const [assignDiscountType, setAssignDiscountType] = useState<'PERCENT' | 'FIXED'>('PERCENT');
  const [assignDiscountValue, setAssignDiscountValue] = useState('10');
  const [assignMaxDiscount, setAssignMaxDiscount] = useState('500000');
  const [assignMinOrder, setAssignMinOrder] = useState('500000');
  const [assignCastingFee, setAssignCastingFee] = useState('0');
  const [assignSaving, setAssignSaving] = useState(false);
  const [lastAssignResult, setLastAssignResult] = useState<AssignCampaignResultView | null>(null);
  const [vipPerkBusyId, setVipPerkBusyId] = useState<string | null>(null);

  // Tier 2: Seeding 0₫ Create & Deliverable Update Modals
  const [seedingModalOpen, setSeedingModalOpen] = useState(false);
  const [seedingAffiliateId, setSeedingAffiliateId] = useState('');
  const [seedingCampaignId, setSeedingCampaignId] = useState('');
  const [seedingSkuId, setSeedingSkuId] = useState('');
  const [seedingQty, setSeedingQty] = useState('1');
  const [seedingRecipientName, setSeedingRecipientName] = useState('');
  const [seedingRecipientPhone, setSeedingRecipientPhone] = useState('');
  const [seedingShippingAddress, setSeedingShippingAddress] = useState('');
  const [seedingDueDate, setSeedingDueDate] = useState('');
  const [seedingNotes, setSeedingNotes] = useState('');
  const [seedingGrantDiamond, setSeedingGrantDiamond] = useState(false);
  const [seedingSaving, setSeedingSaving] = useState(false);

  const [deliverableModalRow, setDeliverableModalRow] = useState<KolSeedingRowView | null>(null);
  const [deliverableUrl, setDeliverableUrl] = useState('');
  const [deliverableStatus, setDeliverableStatus] = useState<KolDeliverableStatus>(
    KolDeliverableStatus.CONTENT_POSTED,
  );
  const [deliverableNotes, setDeliverableNotes] = useState('');
  const [deliverableSaving, setDeliverableSaving] = useState(false);

  // Tier 3 & 4: KOL Payout Settlements (10% PIT + VietQR + UNC Upload)
  const [settlementModalOpen, setSettlementModalOpen] = useState(false);
  const [settleAffiliateId, setSettleAffiliateId] = useState('');
  const [settleCampaignId, setSettleCampaignId] = useState('');
  const [settlePeriodFrom, setSettlePeriodFrom] = useState('');
  const [settlePeriodTo, setSettlePeriodTo] = useState('');
  const [settleCastingFee, setSettleCastingFee] = useState('0');
  const [settleKpiBonus, setSettleKpiBonus] = useState('0');
  const [settleNote, setSettleNote] = useState('');
  const [settleSaving, setSettleSaving] = useState(false);

  const [approvingSettlementId, setApprovingSettlementId] = useState<string | null>(null);
  const [markPaidSettlement, setMarkPaidSettlement] = useState<KolSettlementRowView | null>(null);
  const [markPaidBankRef, setMarkPaidBankRef] = useState('');
  const [markPaidUncUrl, setMarkPaidUncUrl] = useState('');
  const [markPaidUncAssetId, setMarkPaidUncAssetId] = useState<string | null>(null);
  const [markPaidNote, setMarkPaidNote] = useState('');
  const [uploadingUnc, setUploadingUnc] = useState(false);
  const [markPaidSaving, setMarkPaidSaving] = useState(false);

  // Payout selection (SUPER_ADMIN + 2FA gated)
  const [selectedCommissionIds, setSelectedCommissionIds] = useState<string[]>([]);
  const [payoutModalOpen, setPayoutModalOpen] = useState(false);
  const [payoutBatchRef, setPayoutBatchRef] = useState('');
  const [payoutNote, setPayoutNote] = useState('');
  const [payoutSaving, setPayoutSaving] = useState(false);

  // KOL Create/Edit Modal
  const [affModalOpen, setAffModalOpen] = useState(false);
  const [affForm, setAffForm] = useState<AffiliateFormState>(EMPTY_AFF_FORM);
  const [affSaving, setAffSaving] = useState(false);

  // UTM Link Generator state
  const [utmKolCode, setUtmKolCode] = useState('');
  const [utmSource, setUtmSource] = useState('tiktok');
  const [utmMedium, setUtmMedium] = useState('kol');
  const [utmCampaign, setUtmCampaign] = useState('drop26');
  const [utmContent, setUtmContent] = useState('video_01');
  const [utmPath, setUtmPath] = useState('/bo-suu-tap');

  const loadAll = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    const qs = buildQueryString({
      status: commStatusFilter !== 'ALL' ? commStatusFilter : undefined,
      affiliateId: commAffiliateFilter !== 'ALL' ? commAffiliateFilter : undefined,
      limit: 200,
    });
    const [affRes, commRes, attrRes, campRes, prodRes, seedRes, settleRes] = await Promise.all([
      adminFetch<unknown>('/api/v1/admin/affiliates'),
      adminFetch<unknown>(`/api/v1/admin/affiliates/commissions${qs}`),
      adminFetch<AttributionAnalyticsDto>('/api/v1/admin/analytics/attribution'),
      adminFetch<unknown>('/api/v1/admin/campaigns?limit=100'),
      adminFetch<unknown>('/api/v1/admin/products?limit=100'),
      adminFetch<unknown>('/api/v1/admin/affiliates/seedings?limit=200'),
      adminFetch<unknown>('/api/v1/admin/affiliates/settlements?limit=200'),
    ]);

    if (affRes.ok) {
      const list = extractList<KolAffiliateDto>(affRes.data, ['items', 'affiliates', 'list']);
      setAffiliates(list);
      if (list.length > 0 && !utmKolCode) {
        setUtmKolCode(list[0]!.code);
      }
    } else {
      setErrorMsg(affRes.error?.message || 'Chưa thể tải danh bạ Affiliate KOL.');
    }

    if (commRes.ok) {
      setCommissions(
        extractList<AffiliateCommissionDto>(commRes.data, ['items', 'commissions', 'list']),
      );
    }

    if (attrRes.ok && attrRes.data) {
      setAnalytics(attrRes.data);
    }

    if (campRes.ok) {
      const rawCamps = extractList<Record<string, unknown>>(campRes.data, [
        'items',
        'campaigns',
        'list',
      ]);
      setCampaigns(
        rawCamps.map((c) => ({
          id: String(c.id ?? ''),
          slug: String(c.slug ?? ''),
          name: String(c.name ?? c.title ?? 'Chiến dịch'),
          status: String(c.status ?? 'DRAFT'),
        })),
      );
    }

    if (prodRes.ok) {
      const prods = extractList<ProductSpuDto>(prodRes.data, ['items', 'products', 'list']);
      const flattened: SkuOptionItem[] = [];
      for (const p of prods) {
        const variantSkus = (p.variants ?? []).flatMap((v) =>
          (v.skus ?? []).map((s) => ({
            skuId: s.id,
            skuCode: s.skuCode || s.id.slice(0, 8),
            productId: p.id,
            productName: p.name,
            label: `${s.skuCode || s.id.slice(0, 8)} · ${p.name} (${v.colorName} / ${s.sizeCode})`,
          })),
        );
        if (variantSkus.length > 0) {
          flattened.push(...variantSkus);
        } else {
          flattened.push({
            skuId: p.id,
            skuCode: p.slug.toUpperCase().slice(0, 24),
            productId: p.id,
            productName: p.name,
            label: `${p.slug.toUpperCase()} · ${p.name}`,
          });
        }
      }
      setSkuOptions(flattened);
    }

    if (seedRes.ok) {
      setSeedings(extractList<KolSeedingRowView>(seedRes.data, ['items', 'seedings', 'list']));
    }

    if (settleRes.ok) {
      setSettlements(
        extractList<KolSettlementRowView>(settleRes.data, ['items', 'settlements', 'list']),
      );
    }

    setLoading(false);
  }, [commAffiliateFilter, commStatusFilter, utmKolCode]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const generatedUtmUrl = useMemo(() => {
    const cleanPath = utmPath.startsWith('/') ? utmPath : `/${utmPath}`;
    const base = `${STOREFRONT_BASE_URL.replace(/\/+$/, '')}${cleanPath}`;
    const params = new URLSearchParams();
    if (utmSource.trim()) params.set('utm_source', utmSource.trim());
    if (utmMedium.trim()) params.set('utm_medium', utmMedium.trim());
    if (utmCampaign.trim()) params.set('utm_campaign', utmCampaign.trim());
    if (utmContent.trim()) params.set('utm_content', utmContent.trim());
    if (utmKolCode.trim()) params.set('ref', utmKolCode.trim().toUpperCase());
    const qs = params.toString();
    return qs ? `${base}?${qs}` : base;
  }, [utmCampaign, utmContent, utmKolCode, utmMedium, utmPath, utmSource]);

  const handleCopyUtmLink = async () => {
    try {
      await navigator.clipboard.writeText(generatedUtmUrl);
      notify({
        kind: 'success',
        title: 'ĐÃ SAO CHÉP LINK UTM',
        message: generatedUtmUrl,
      });
    } catch {
      notify({
        kind: 'info',
        title: 'LINK UTM ĐÃ TẠO',
        message: generatedUtmUrl,
      });
    }
  };

  // --- KOL CRUD ---
  const openCreateAffiliate = () => {
    setAffForm(EMPTY_AFF_FORM);
    setAffModalOpen(true);
  };

  const openEditAffiliate = (aff: KolAffiliateDto) => {
    const existingTiers = Array.isArray(aff.commissionTiersJsonb)
      ? aff.commissionTiersJsonb.map((t: KolCommissionTierRule) => ({
          minRevenueVnd: String(t.minRevenueVnd ?? 0),
          maxRevenueVnd: t.maxRevenueVnd ? String(t.maxRevenueVnd) : '',
          ratePct: String(Math.round(((t.rateBps ?? 800) / 100) * 100) / 100),
          kpiBonusVnd: String(t.kpiBonusVnd ?? 0),
        }))
      : EMPTY_AFF_FORM.commissionTiers;
    setAffForm({
      id: aff.id,
      code: aff.code,
      displayName: aff.displayName,
      email: aff.email ?? '',
      phone: aff.phone ?? '',
      channelType: aff.channelType,
      socialHandle: aff.socialHandle ?? '',
      tierLevel: aff.tierLevel ?? KolTierLevel.MICRO,
      fixedCastingFeeVnd: String(aff.fixedCastingFeeVnd ?? 0),
      commissionRatePct: String(Math.round((aff.commissionRateBps / 100) * 100) / 100),
      commissionTiers: existingTiers,
      status: aff.status,
      bankBin: aff.bankBin ?? '970436',
      bankName: aff.bankName ?? '',
      bankAccountNo: aff.bankAccountNo ?? '',
      bankAccountHolder: aff.bankAccountHolder ?? '',
      taxCodeOrCccd: aff.taxCodeOrCccd ?? '',
      pitWithholdingEnabled: aff.pitWithholdingEnabled !== false,
    });
    setAffModalOpen(true);
  };

  const handleSaveAffiliate = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canManageAffiliates) return;
    const code = affForm.code.trim().toUpperCase().replace(/\s+/g, '');
    if (code.length < 2 || affForm.displayName.trim().length < 2) {
      notify({
        kind: 'error',
        title: 'THIẾU THÔNG TIN',
        message: 'Mã KOL và Tên hiển thị cần tối thiểu 2 ký tự.',
      });
      return;
    }

    const ratePct = Math.min(50, Math.max(0, Number(affForm.commissionRatePct || 8)));
    const parsedTiers = affForm.commissionTiers
      .map((t) => ({
        minRevenueVnd: Math.max(0, Math.round(Number(t.minRevenueVnd || 0))),
        maxRevenueVnd: t.maxRevenueVnd.trim()
          ? Math.max(1, Math.round(Number(t.maxRevenueVnd)))
          : null,
        rateBps: Math.min(5000, Math.max(0, Math.round(Number(t.ratePct || 0) * 100))),
        kpiBonusVnd: Math.max(0, Math.round(Number(t.kpiBonusVnd || 0))),
      }))
      .sort((a, b) => a.minRevenueVnd - b.minRevenueVnd);

    const payload = {
      code,
      displayName: affForm.displayName.trim(),
      email: affForm.email.trim() || null,
      phone: affForm.phone.trim() || null,
      channelType: affForm.channelType,
      socialHandle: affForm.socialHandle.trim() || null,
      tierLevel: affForm.tierLevel,
      fixedCastingFeeVnd: Math.max(0, Math.round(Number(affForm.fixedCastingFeeVnd || 0))),
      commissionRateBps: Math.round(ratePct * 100),
      commissionTiersJsonb: parsedTiers,
      status: affForm.status,
      bankBin: affForm.bankBin.trim() || null,
      bankName: affForm.bankName.trim() || null,
      bankAccountNo: affForm.bankAccountNo.trim() || null,
      bankAccountHolder: affForm.bankAccountHolder.trim() || null,
      taxCodeOrCccd: affForm.taxCodeOrCccd.trim() || null,
      pitWithholdingEnabled: affForm.pitWithholdingEnabled,
    };

    setAffSaving(true);
    const isEdit = Boolean(affForm.id);
    const res = await adminFetch<unknown>(
      isEdit
        ? `/api/v1/admin/affiliates/${encodeURIComponent(affForm.id!)}`
        : '/api/v1/admin/affiliates',
      {
        method: isEdit ? 'PATCH' : 'POST',
        body: JSON.stringify(payload),
      },
    );
    setAffSaving(false);

    if (res.ok) {
      setAffModalOpen(false);
      notify({
        kind: 'success',
        title: isEdit ? 'CẬP NHẬT HỒ SƠ KOL 4 TẦNG' : 'THÊM ĐỐI TÁC KOL 4 TẦNG',
        message: `Đã lưu đối tác ${code} (${affForm.tierLevel}) — hoa hồng nền ${ratePct}%, ${parsedTiers.length} bậc lũy tiến.`,
      });
      await loadAll();
    } else {
      notify({
        kind: 'error',
        title: 'LƯU KOL THẤT BẠI',
        message: res.error?.message || 'Không thể lưu thông tin đối tác KOL.',
      });
    }
  };

  // --- Tier 1: Assign Campaign (Link + KOL Voucher) ---
  const openAssignCampaignModal = (aff: KolAffiliateDto) => {
    setAssignModalAff(aff);
    setAssignCampaignId(campaigns[0]?.id ?? '');
    setAssignVoucherCode(`${aff.code.slice(0, 10)}10`.toUpperCase());
    setAssignDiscountType('PERCENT');
    setAssignDiscountValue('10');
    setAssignMaxDiscount('500000');
    setAssignMinOrder('500000');
    setAssignCastingFee(String(aff.fixedCastingFeeVnd ?? 0));
  };

  const handleAssignCampaignSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!assignModalAff || !assignCampaignId || !canManageAffiliates) return;
    setAssignSaving(true);
    const res = await adminFetch<Record<string, unknown>>(
      `/api/v1/admin/affiliates/${encodeURIComponent(assignModalAff.id)}/assign-campaign`,
      {
        method: 'POST',
        body: JSON.stringify({
          campaignId: assignCampaignId,
          voucherCode: assignVoucherCode.trim().toUpperCase() || undefined,
          createVoucher: true,
          discountType: assignDiscountType,
          discountValue: Math.max(1, Math.round(Number(assignDiscountValue || 10))),
          maxDiscountVnd: Math.max(0, Math.round(Number(assignMaxDiscount || 500000))),
          minOrderVnd: Math.max(0, Math.round(Number(assignMinOrder || 0))),
          castingFeeVnd: Math.max(0, Math.round(Number(assignCastingFee || 0))),
        }),
      },
    );
    setAssignSaving(false);
    if (res.ok && res.data) {
      const campName =
        campaigns.find((c) => c.id === assignCampaignId)?.name ?? 'Chiến dịch';
      const trackingUrl = String(
        res.data.trackingUrl ??
          `${STOREFRONT_BASE_URL}/bo-suu-tap?ref=${assignModalAff.code}`,
      );
      const vCode =
        typeof res.data.voucherCode === 'string'
          ? res.data.voucherCode
          : assignVoucherCode.trim().toUpperCase() || null;
      setLastAssignResult({
        affiliateCode: assignModalAff.code,
        affiliateName: assignModalAff.displayName,
        campaignName: campName,
        trackingUrl,
        voucherCode: vCode,
      });
      setAssignModalAff(null);
      notify({
        kind: 'success',
        title: 'ĐÃ GÁN CHIẾN DỊCH & CẤP MÃ VOUCHER KOL',
        message: `Đã cấp Link ?ref=${assignModalAff.code} & Voucher ${vCode || '—'} cho ${assignModalAff.displayName}.`,
      });
      await loadAll();
    } else {
      notify({
        kind: 'error',
        title: 'GÁN CHIẾN DỊCH THẤT BẠI',
        message: res.error?.message || 'Không thể gán KOL vào chiến dịch.',
      });
    }
  };

  // --- Tier 2: VIP DIAMOND Perk ---
  const handleGrantDiamondVipPerk = async (aff: KolAffiliateDto) => {
    if (!canManageAffiliates) return;
    setVipPerkBusyId(aff.id);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/affiliates/${encodeURIComponent(aff.id)}/vip-perk`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    );
    setVipPerkBusyId(null);
    if (res.ok) {
      notify({
        kind: 'success',
        title: 'ĐÃ NÂNG ĐẶC QUYỀN DIAMOND + ƯU TIÊN AI TRY-ON',
        message: `KOL ${aff.displayName} (${aff.code}) đã được kích hoạt hạng DIAMOND & ưu tiên AI Try-On.`,
      });
      await loadAll();
    } else {
      notify({
        kind: 'error',
        title: 'NÂNG ĐẶC QUYỀN THẤT BẠI',
        message: res.error?.message || 'Không thể nâng đặc quyền DIAMOND cho KOL.',
      });
    }
  };

  // --- Tier 2: Seeding 0₫ Create & Update Deliverable ---
  const openCreateSeedingModal = (prefillAff?: KolAffiliateDto) => {
    const targetAff = prefillAff ?? affiliates[0] ?? null;
    setSeedingAffiliateId(targetAff?.id ?? '');
    setSeedingCampaignId(campaigns[0]?.id ?? '');
    setSeedingSkuId(skuOptions[0]?.skuId ?? '');
    setSeedingQty('1');
    setSeedingRecipientName(targetAff?.displayName ?? '');
    setSeedingRecipientPhone(targetAff?.phone ?? '');
    setSeedingShippingAddress('');
    setSeedingDueDate('');
    setSeedingNotes('');
    setSeedingGrantDiamond(false);
    setSeedingModalOpen(true);
  };

  const handleCreateSeeding = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canManageAffiliates || !seedingAffiliateId || !seedingSkuId) return;
    const pickedSku = skuOptions.find((s) => s.skuId === seedingSkuId);
    setSeedingSaving(true);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/affiliates/${encodeURIComponent(seedingAffiliateId)}/seedings`,
      {
        method: 'POST',
        body: JSON.stringify({
          affiliateId: seedingAffiliateId,
          campaignId: seedingCampaignId || null,
          items: [
            {
              skuId: seedingSkuId,
              productId: pickedSku?.productId,
              skuCode: pickedSku?.skuCode,
              productName: pickedSku?.productName,
              qty: Math.max(1, Math.round(Number(seedingQty || 1))),
            },
          ],
          recipientName: seedingRecipientName.trim(),
          recipientPhone: seedingRecipientPhone.trim(),
          shippingAddress: seedingShippingAddress.trim(),
          dueDate: seedingDueDate ? new Date(seedingDueDate).toISOString() : null,
          notes: seedingNotes.trim() || null,
          grantDiamondPerk: seedingGrantDiamond,
        }),
      },
    );
    if (res.ok && seedingGrantDiamond) {
      await adminFetch<unknown>(
        `/api/v1/admin/affiliates/${encodeURIComponent(seedingAffiliateId)}/vip-perk`,
        { method: 'POST', body: JSON.stringify({}) },
      );
    }
    setSeedingSaving(false);
    if (res.ok) {
      setSeedingModalOpen(false);
      notify({
        kind: 'success',
        title: 'ĐÃ TẠO ĐƠN TẶNG MẪU SEEDING 0₫',
        message: 'Đã khởi tạo đơn Seeding 0₫ xuất kho thực tế & ghi nhận theo dõi trả bài KOL.',
      });
      await loadAll();
    } else {
      notify({
        kind: 'error',
        title: 'TẠO ĐƠN SEEDING THẤT BẠI',
        message: res.error?.message || 'Không thể tạo đơn tặng mẫu Seeding 0₫.',
      });
    }
  };

  const handleSaveDeliverable = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!deliverableModalRow || !canManageAffiliates) return;
    setDeliverableSaving(true);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/affiliates/seedings/${encodeURIComponent(deliverableModalRow.id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          contentDeliverableUrl: deliverableUrl.trim() || null,
          deliverableStatus,
          notes: deliverableNotes.trim() || null,
        }),
      },
    );
    setDeliverableSaving(false);
    if (res.ok) {
      setDeliverableModalRow(null);
      notify({
        kind: 'success',
        title: 'CẬP NHẬT VIDEO TRẢ BÀI SEEDING',
        message: `Đã cập nhật trạng thái trả bài sang ${deliverableStatus}.`,
      });
      await loadAll();
    } else {
      notify({
        kind: 'error',
        title: 'CẬP NHẬT THẤT BẠI',
        message: res.error?.message || 'Không thể cập nhật link trả bài Seeding.',
      });
    }
  };

  // --- Tier 3 & 4: Settlements (10% PIT + VietQR + Approve + Mark Paid UNC) ---
  const selectedSettleAffiliate = useMemo(
    () => affiliates.find((a) => a.id === settleAffiliateId) ?? null,
    [affiliates, settleAffiliateId],
  );
  const unlockedCommissionsForSettleKol = useMemo(
    () =>
      commissions.filter(
        (c) =>
          c.affiliateId === settleAffiliateId &&
          c.status === AffiliateCommissionStatus.APPROVED,
      ),
    [commissions, settleAffiliateId],
  );
  const unlockedCommissionSumVnd = useMemo(
    () =>
      unlockedCommissionsForSettleKol.reduce(
        (sum, c) =>
          sum +
          (c.netPayableCommissionVnd ??
            Math.max(0, c.commissionAmountVnd - (c.clawbackAmountVnd || 0))),
        0,
      ),
    [unlockedCommissionsForSettleKol],
  );
  const settlementPreview = useMemo(() => {
    const casting = Math.max(0, Math.round(Number(settleCastingFee || 0)));
    const kpi = Math.max(0, Math.round(Number(settleKpiBonus || 0)));
    const gross = unlockedCommissionSumVnd + casting + kpi;
    const pitEnabled = selectedSettleAffiliate?.pitWithholdingEnabled !== false;
    return {
      ...calculateKolPitWithholdingVnd(gross, pitEnabled),
      pitEnabled,
      casting,
      kpi,
    };
  }, [
    unlockedCommissionSumVnd,
    settleCastingFee,
    settleKpiBonus,
    selectedSettleAffiliate,
  ]);

  const openCreateSettlementModal = () => {
    const firstAff = affiliates[0] ?? null;
    setSettleAffiliateId(firstAff?.id ?? '');
    setSettleCampaignId('');
    setSettlePeriodFrom('');
    setSettlePeriodTo('');
    setSettleCastingFee(String(firstAff?.fixedCastingFeeVnd ?? 0));
    setSettleKpiBonus('0');
    setSettleNote('');
    setSettlementModalOpen(true);
  };

  const handleCreateSettlement = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canManageAffiliates || !settleAffiliateId) return;
    setSettleSaving(true);
    const res = await adminFetch<KolSettlementRowView>(
      '/api/v1/admin/affiliates/settlements',
      {
        method: 'POST',
        body: JSON.stringify({
          affiliateId: settleAffiliateId,
          campaignId: settleCampaignId || null,
          commissionIds:
            unlockedCommissionsForSettleKol.length > 0
              ? unlockedCommissionsForSettleKol.map((c) => c.id)
              : undefined,
          periodFrom: settlePeriodFrom ? new Date(settlePeriodFrom).toISOString() : null,
          periodTo: settlePeriodTo ? new Date(settlePeriodTo).toISOString() : null,
          castingFeeVnd: Math.max(0, Math.round(Number(settleCastingFee || 0))),
          kpiBonusVnd: Math.max(0, Math.round(Number(settleKpiBonus || 0))),
          pitWithholdingEnabled: selectedSettleAffiliate?.pitWithholdingEnabled !== false,
          note: settleNote.trim() || null,
        }),
      },
    );
    setSettleSaving(false);
    if (res.ok) {
      setSettlementModalOpen(false);
      notify({
        kind: 'success',
        title: 'ĐÃ LẬP PHIẾU QUYẾT TOÁN KOL',
        message: `Đã lập phiếu quyết toán ${res.data?.settlementCode ?? ''} kèm mã VietQR động & khấu trừ TNCN 10%.`,
      });
      await loadAll();
    } else {
      notify({
        kind: 'error',
        title: 'LẬP PHIẾU THẤT BẠI',
        message: res.error?.message || 'Không thể lập phiếu quyết toán KOL.',
      });
    }
  };

  const handleApproveSettlement = async (row: KolSettlementRowView) => {
    if (!canSettlePayouts) {
      notify({
        kind: 'error',
        title: 'YÊU CẦU SUPER_ADMIN + 2FA',
        message: `Chỉ ${formatRoleLabelVi(Role.SUPER_ADMIN)} đã xác thực 2FA mới được duyệt phiếu quyết toán KOL.`,
      });
      return;
    }
    setApprovingSettlementId(row.id);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/affiliates/settlements/${encodeURIComponent(row.id)}/approve`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    setApprovingSettlementId(null);
    if (res.ok) {
      notify({
        kind: 'success',
        title: 'ĐÃ DUYỆT PHIẾU QUYẾT TOÁN (SUPER_ADMIN + 2FA)',
        message: `Phiếu ${row.settlementCode} đã chuyển sang APPROVED, sẵn sàng quét VietQR và tải lên UNC tất toán.`,
      });
      await loadAll();
    } else {
      notify({
        kind: 'error',
        title: 'DUYỆT PHIẾU THẤT BẠI',
        message: res.error?.message || 'Không thể phê duyệt phiếu quyết toán KOL.',
      });
    }
  };

  const handleUploadUncFile = async (file: File | undefined) => {
    if (!file) return;
    setUploadingUnc(true);
    const fd = new FormData();
    fd.append('file', file);
    fd.append('assetType', MediaAssetType.PAYMENT_ADVICE);
    const res = await adminFetch<MediaAssetDto & { url?: string; assetId?: string }>(
      '/api/v1/admin/media/upload',
      {
        method: 'POST',
        timeoutMs: 60_000,
        body: fd,
      },
    );
    setUploadingUnc(false);
    if (res.ok && res.data) {
      const url = resolveMediaUrl(res.data) ?? '';
      setMarkPaidUncUrl(url);
      setMarkPaidUncAssetId(res.data.id || res.data.assetId || null);
      notify({
        kind: 'success',
        title: 'ĐÃ TẢI LÊN ẢNH ỦY NHIỆM CHI (UNC)',
        message: `Đã lưu chứng từ ${file.name} (PAYMENT_ADVICE) vào MinIO.`,
      });
    } else {
      notify({
        kind: 'error',
        title: 'TẢI ẢNH UNC THẤT BẠI',
        message: res.error?.message || 'Không thể tải ảnh Ủy nhiệm chi lên MinIO.',
      });
    }
  };

  const handleConfirmMarkPaid = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!markPaidSettlement || !canSettlePayouts) return;
    if (!markPaidBankRef.trim() || !markPaidUncUrl.trim()) {
      notify({
        kind: 'error',
        title: 'THIẾU CHỨNG TỪ TẤT TOÁN',
        message: 'Cần nhập Mã giao dịch ngân hàng (bankRefCode) và tải lên ảnh Ủy nhiệm chi (UNC).',
      });
      return;
    }
    setMarkPaidSaving(true);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/affiliates/settlements/${encodeURIComponent(markPaidSettlement.id)}/mark-paid`,
      {
        method: 'POST',
        body: JSON.stringify({
          bankRefCode: markPaidBankRef.trim(),
          paymentAdviceUrl: markPaidUncUrl.trim(),
          paymentAdviceAssetId: markPaidUncAssetId || undefined,
          note: markPaidNote.trim() || undefined,
        }),
      },
    );
    setMarkPaidSaving(false);
    if (res.ok) {
      setMarkPaidSettlement(null);
      notify({
        kind: 'success',
        title: 'ĐÃ TẤT TOÁN PHIẾU KOL (PAID · AUDIT LOGGED)',
        message: `Phiếu ${markPaidSettlement.settlementCode} đã tất toán PAID với mã GD ${markPaidBankRef.trim()}.`,
      });
      await loadAll();
      onRefreshOverview?.();
    } else {
      notify({
        kind: 'error',
        title: 'TẤT TOÁN THẤT BẠI',
        message: res.error?.message || 'Không thể tất toán phiếu quyết toán KOL.',
      });
    }
  };

  // --- Payout Settlement (STRICT SUPER_ADMIN + 2FA) ---
  const approvedCommissions = useMemo(
    () => commissions.filter((c) => c.status === AffiliateCommissionStatus.APPROVED),
    [commissions],
  );

  const selectedPayoutTotalVnd = useMemo(() => {
    const selectedSet = new Set(selectedCommissionIds);
    return approvedCommissions
      .filter((c) => selectedSet.has(c.id))
      .reduce((sum, c) => sum + (c.netPayableCommissionVnd ?? Math.max(0, c.commissionAmountVnd - c.clawbackAmountVnd)), 0);
  }, [approvedCommissions, selectedCommissionIds]);

  const handleConfirmPayout = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSettlePayouts || selectedCommissionIds.length === 0) return;
    setPayoutSaving(true);
    const res = await adminFetch<unknown>('/api/v1/admin/affiliates/payouts', {
      method: 'POST',
      body: JSON.stringify({
        commissionIds: selectedCommissionIds,
        payoutBatchRef: payoutBatchRef.trim() || `PAYOUT-${Date.now().toString(36).toUpperCase()}`,
        note: payoutNote.trim() || undefined,
      }),
    });
    setPayoutSaving(false);
    if (res.ok) {
      setPayoutModalOpen(false);
      setSelectedCommissionIds([]);
      setPayoutBatchRef('');
      setPayoutNote('');
      notify({
        kind: 'success',
        title: 'TẤT TOÁN HOA HỒNG KOL (AUDIT LOGGED)',
        message: `Đã tất toán ${selectedCommissionIds.length} khoản hoa hồng (${FORMAT_VND(selectedPayoutTotalVnd)}) sang PAID.`,
      });
      await loadAll();
      onRefreshOverview?.();
    } else {
      notify({
        kind: 'error',
        title: 'TẤT TOÁN THẤT BẠI',
        message:
          res.error?.message ||
          `Không thể tất toán hoa hồng (yêu cầu ${formatRoleLabelVi(Role.SUPER_ADMIN)} + 2FA).`,
      });
    }
  };

  const sourceDonutSegments = useMemo(() => {
    const rows = analytics?.bySource ?? [];
    return rows.slice(0, 6).map((row, idx) => ({
      id: row.key,
      label: row.label || row.key,
      value: row.netRevenueVnd,
      color: DONUT_PALETTE[idx % DONUT_PALETTE.length]!,
      unitLabel: '₫',
    }));
  }, [analytics]);

  const bySourceList = useMemo(() => analytics?.bySource ?? [], [analytics]);
  const byKolList = useMemo(() => analytics?.byKol ?? [], [analytics]);
  const byCampaignList = useMemo(() => analytics?.byCampaign ?? [], [analytics]);

  const bySourcePag = usePagination(bySourceList, {
    defaultPageSize: 10,
    resetDeps: [section],
  });
  const byKolPag = usePagination(byKolList, {
    defaultPageSize: 10,
    resetDeps: [section],
  });
  const byCampaignPag = usePagination(byCampaignList, {
    defaultPageSize: 10,
    resetDeps: [section],
  });
  const filteredSeedings = useMemo(
    () =>
      seedings.filter((s) => {
        if (seedingStatusFilter !== 'ALL' && s.deliverableStatus !== seedingStatusFilter) {
          return false;
        }
        if (seedingAffiliateFilter !== 'ALL' && s.affiliateId !== seedingAffiliateFilter) {
          return false;
        }
        return true;
      }),
    [seedings, seedingStatusFilter, seedingAffiliateFilter],
  );

  const filteredSettlements = useMemo(
    () =>
      settlements.filter((s) => {
        if (settlementStatusFilter !== 'ALL' && s.status !== settlementStatusFilter) {
          return false;
        }
        if (settlementAffiliateFilter !== 'ALL' && s.affiliateId !== settlementAffiliateFilter) {
          return false;
        }
        return true;
      }),
    [settlements, settlementStatusFilter, settlementAffiliateFilter],
  );

  const affiliatesPag = usePagination(affiliates, {
    defaultPageSize: 15,
    resetDeps: [section],
  });
  const seedingsPag = usePagination(filteredSeedings, {
    defaultPageSize: 10,
    resetDeps: [seedingStatusFilter, seedingAffiliateFilter, section],
  });
  const settlementsPag = usePagination(filteredSettlements, {
    defaultPageSize: 10,
    resetDeps: [settlementStatusFilter, settlementAffiliateFilter, section],
  });
  const commissionsPag = usePagination(commissions, {
    defaultPageSize: 15,
    resetDeps: [commStatusFilter, commAffiliateFilter, section],
  });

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

  const commBadgeCls = (st: AffiliateCommissionStatus): string => {
    switch (st) {
      case AffiliateCommissionStatus.PAID:
        return 'border-emerald-500/45 bg-emerald-500/15 text-emerald-500';
      case AffiliateCommissionStatus.APPROVED:
        return 'border-sky-500/45 bg-sky-500/15 text-sky-500';
      case AffiliateCommissionStatus.PENDING:
        return 'border-[#B08A4A]/45 bg-[#B08A4A]/15 text-[#B08A4A]';
      case AffiliateCommissionStatus.CLAWBACK_RMA:
        return 'border-rose-500/45 bg-rose-500/15 text-rose-500';
      default:
        return 'border-[#7A6A5B]/45 bg-[#7A6A5B]/15 text-[#7A6A5B]';
    }
  };

  return (
    <div data-testid="affiliate-referral-tab" className="space-y-6">
      {/* Header & ROAS / Attribution KPIs */}
      <section className={`rounded-3xl border p-6 ${cardCls}`}>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <p className={`ledger-eyebrow ${goldTextCls}`}>
              KOL / Affiliate Network · UTM Attribution · 14-Day Commission &amp; RMA Clawback
            </p>
            <h2 className="font-editorial mt-1 text-3xl font-normal tracking-tight">
              Affiliate KOL, Link UTM &amp; Phân tích ROAS / CAC
            </h2>
            <p className={`mt-1 text-xs leading-relaxed ${mutedCls}`}>
              Theo dõi chuyển đổi theo từng kênh UTM và đối tác KOL (chống tự giới thiệu), mở khóa
              hoa hồng tự động sau 14 ngày giao hàng, thu hồi chính xác khi có RMA và kiểm soát chi
              trả 2FA riêng cho Quản trị cao nhất.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void loadAll()}
              disabled={loading}
              className="rounded-full border border-[#B08A4A]/45 px-4 py-2 text-xs disabled:opacity-50"
            >
              {loading ? 'Đang tải...' : 'Làm mới'}
            </button>
            {canManageAffiliates ? (
              <button
                type="button"
                data-testid="affiliate-create-btn"
                onClick={openCreateAffiliate}
                className={`rounded-full px-5 py-2 text-xs font-semibold uppercase tracking-[0.14em] ${
                  darkMode
                    ? 'bg-[#EBCF8F] text-[#1C1410]'
                    : 'bg-[#1C1410] text-[#EBCF8F]'
                }`}
              >
                + Thêm KOL / Affiliate
              </button>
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

        <div className="mt-5 grid grid-cols-1 gap-3.5 sm:grid-cols-2 xl:grid-cols-4">
          <div className={`telemetry-spotlight-card rounded-2xl border p-4 ${subCardCls}`}>
            <p className={`text-[10px] font-semibold uppercase tracking-[0.14em] ${mutedCls}`}>
              Doanh thu quy thuộc (UTM / KOL)
            </p>
            <p className={`adm-tabular mt-1.5 font-mono text-2xl font-semibold ${goldTextCls}`}>
              <AnimatedTelemetryNumber
                value={analytics?.totalAttributedRevenueVnd ?? 0}
                format="vnd"
              />
            </p>
            <p className={`mt-1 text-[11px] ${secondaryCls}`}>
              {analytics?.totalAttributedOrders ?? 0} đơn · {analytics?.totalClicks ?? 0} lượt click
            </p>
          </div>

          <div className={`telemetry-spotlight-card rounded-2xl border p-4 ${subCardCls}`}>
            <p className={`text-[10px] font-semibold uppercase tracking-[0.14em] ${mutedCls}`}>
              Tổng Hoa hồng Ghi nhận
            </p>
            <p className="adm-tabular mt-1.5 font-mono text-2xl font-semibold">
              <AnimatedTelemetryNumber
                value={analytics?.totalCommissionVnd ?? 0}
                format="vnd"
              />
            </p>
            <p className={`mt-1 text-[11px] ${secondaryCls}`}>
              {approvedCommissions.length} khoản sẵn sàng tất toán
            </p>
          </div>

          <div className={`telemetry-spotlight-card rounded-2xl border p-4 ${subCardCls}`}>
            <p className={`text-[10px] font-semibold uppercase tracking-[0.14em] ${mutedCls}`}>
              Blended ROAS
            </p>
            <p className="adm-tabular mt-1.5 font-mono text-2xl font-semibold text-emerald-500">
              {typeof analytics?.blendedRoas === 'number'
                ? `${analytics.blendedRoas.toFixed(2)}x`
                : '—'}
            </p>
            <p className={`mt-1 text-[11px] ${secondaryCls}`}>
              Doanh thu quy thuộc / Chi phí hoa hồng
            </p>
          </div>

          <div className={`telemetry-spotlight-card rounded-2xl border p-4 ${subCardCls}`}>
            <p className={`text-[10px] font-semibold uppercase tracking-[0.14em] ${mutedCls}`}>
              CAC Ước tính / Đơn quy thuộc
            </p>
            <p className="adm-tabular mt-1.5 font-mono text-2xl font-semibold">
              {typeof analytics?.estimatedCacVnd === 'number'
                ? FORMAT_VND(analytics.estimatedCacVnd)
                : '—'}
            </p>
            <p className={`mt-1 text-[11px] ${secondaryCls}`}>
              {affiliates.length} đối tác KOL / Referral
            </p>
          </div>
        </div>

        <div className="mt-5 flex flex-wrap gap-2">
          {(
            [
              ['analytics', '1. Phân tích ROAS / CAC & Kênh UTM'],
              ['directory', `2. Hồ sơ KOL 4 Tầng & Gán Chiến dịch (${affiliates.length})`],
              ['seedings', `3. Đơn Tặng Mẫu Seeding 0₫ (${seedings.length})`],
              ['settlements', `4. Phiếu Quyết Toán · TNCN 10% · VietQR (${settlements.length})`],
              ['commissions', `5. Sổ cái Hoa hồng 14 ngày (${commissions.length})`],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              data-testid={`aff-subtab-${key}`}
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

      {/* SECTION 1: ROAS / CAC & ATTRIBUTION ANALYTICS */}
      {section === 'analytics' ? (
        <div className="grid gap-6 lg:grid-cols-2">
          {/* Donut + Channel Breakdown */}
          <section className={`rounded-3xl border p-6 ${cardCls}`}>
            <p className={`ledger-eyebrow ${goldTextCls}`}>Attribution by UTM Source</p>
            <h3 className="font-editorial mt-0.5 text-2xl">
              Tỷ trọng Doanh thu theo Nguồn UTM
            </h3>

            {sourceDonutSegments.length > 0 ? (
              <div className="mt-4">
                <LiveDonutBreakdownChart
                  segments={sourceDonutSegments}
                  centerLabel="DOANH THU UTM"
                  centerUnit="₫"
                  totalOverride={analytics?.totalAttributedRevenueVnd ?? 0}
                  isDark={darkMode}
                />
              </div>
            ) : (
              <p className={`py-8 text-center text-xs ${mutedCls}`}>
                Chưa có dữ liệu đơn hàng quy thuộc UTM trong kỳ.
              </p>
            )}

            <div className="mt-4 space-y-2.5">
              {bySourcePag.paginatedItems.map((row) => {
                const share =
                  analytics && analytics.totalAttributedRevenueVnd > 0
                    ? Math.round((row.netRevenueVnd / analytics.totalAttributedRevenueVnd) * 100)
                    : 0;
                return (
                  <div key={row.key} className={`rounded-2xl border p-3 text-xs ${subCardCls}`}>
                    <div className="flex items-center justify-between gap-2">
                      <span className="max-w-[180px] truncate font-mono font-bold uppercase" title={row.label || row.key}>
                        {row.label || row.key}
                      </span>
                      <span className="adm-tabular whitespace-nowrap font-mono font-semibold tabular-nums">
                        {FORMAT_VND(row.netRevenueVnd)} · ROAS{' '}
                        {typeof row.roas === 'number' ? `${row.roas.toFixed(2)}x` : '—'}
                      </span>
                    </div>
                    <div className="mt-1.5">
                      <LiveStreamProgressBar
                        percent={share}
                        tone="gold"
                        height="xs"
                        isDark={darkMode}
                        label={`${row.clicks} clicks · ${row.orders} đơn`}
                        rightText={`${share}%`}
                      />
                    </div>
                  </div>
                );
              })}
              {bySourcePag.totalItems > 0 ? (
                <div className="overflow-hidden rounded-2xl border border-[#B08A4A]/20">
                  <PaginationBar
                    page={bySourcePag.page}
                    pageSize={bySourcePag.pageSize}
                    totalItems={bySourcePag.totalItems}
                    onPageChange={bySourcePag.setPage}
                    onPageSizeChange={bySourcePag.setPageSize}
                    pageSizeOptions={bySourcePag.pageSizeOptions}
                    itemLabel="nguồn UTM"
                    compact
                  />
                </div>
              ) : null}
            </div>
          </section>

          {/* Top Campaigns & Top KOLs */}
          <section className={`space-y-5 rounded-3xl border p-6 ${cardCls}`}>
            <div>
              <p className={`ledger-eyebrow ${goldTextCls}`}>Top KOL Performance</p>
              <h3 className="font-editorial mt-0.5 text-2xl">Hiệu suất theo Đối tác KOL</h3>
              <div className="mt-3 space-y-2">
                {byKolList.length === 0 ? (
                  <p className={`py-4 text-xs ${mutedCls}`}>
                    Chưa phát sinh đơn hàng qua mã giới thiệu KOL.
                  </p>
                ) : (
                  <>
                    {byKolPag.paginatedItems.map((kol) => (
                      <div
                        key={kol.key}
                        className={`flex flex-wrap items-center justify-between gap-2 rounded-2xl border p-3 text-xs ${subCardCls}`}
                      >
                        <div className="min-w-0">
                          <span className="block max-w-[200px] truncate font-mono font-bold" title={kol.label || kol.key}>
                            {kol.label || kol.key}
                          </span>
                          <p className={`whitespace-nowrap font-mono text-[10.5px] tabular-nums ${mutedCls}`}>
                            {kol.clicks} clicks · {kol.orders} đơn · Hoa hồng{' '}
                            {FORMAT_VND(kol.commissionVnd)}
                          </p>
                        </div>
                        <div className="shrink-0 text-right font-mono tabular-nums">
                          <p className={`whitespace-nowrap font-semibold ${goldTextCls}`}>
                            {FORMAT_VND(kol.netRevenueVnd)}
                          </p>
                          <p className="whitespace-nowrap text-[10px] text-emerald-500">
                            ROAS {typeof kol.roas === 'number' ? `${kol.roas.toFixed(2)}x` : '—'}
                          </p>
                        </div>
                      </div>
                    ))}
                    <div className="overflow-hidden rounded-2xl border border-[#B08A4A]/20">
                      <PaginationBar
                        page={byKolPag.page}
                        pageSize={byKolPag.pageSize}
                        totalItems={byKolPag.totalItems}
                        onPageChange={byKolPag.setPage}
                        onPageSizeChange={byKolPag.setPageSize}
                        pageSizeOptions={byKolPag.pageSizeOptions}
                        itemLabel="đối tác KOL"
                        compact
                      />
                    </div>
                  </>
                )}
              </div>
            </div>

            <div className="border-t border-[#B08A4A]/20 pt-4">
              <p className={`ledger-eyebrow ${goldTextCls}`}>Attribution by UTM Campaign</p>
              <h3 className="font-editorial mt-0.5 text-2xl">Chiến dịch UTM Hiệu quả nhất</h3>
              <div className="mt-3 space-y-2">
                {byCampaignList.length === 0 ? (
                  <p className={`py-4 text-xs ${mutedCls}`}>
                    Chưa có chiến dịch UTM nào ghi nhận lượt truy cập/đơn hàng.
                  </p>
                ) : (
                  <>
                    {byCampaignPag.paginatedItems.map((camp) => (
                      <div
                        key={camp.key}
                        className={`flex flex-wrap items-center justify-between gap-2 rounded-2xl border p-3 text-xs ${subCardCls}`}
                      >
                        <span className="max-w-[220px] truncate font-mono font-semibold" title={camp.label || camp.key}>
                          {camp.label || camp.key}
                        </span>
                        <span className="adm-tabular whitespace-nowrap font-mono tabular-nums">
                          {camp.orders} đơn · <strong>{FORMAT_VND(camp.netRevenueVnd)}</strong>
                        </span>
                      </div>
                    ))}
                    <div className="overflow-hidden rounded-2xl border border-[#B08A4A]/20">
                      <PaginationBar
                        page={byCampaignPag.page}
                        pageSize={byCampaignPag.pageSize}
                        totalItems={byCampaignPag.totalItems}
                        onPageChange={byCampaignPag.setPage}
                        onPageSizeChange={byCampaignPag.setPageSize}
                        pageSizeOptions={byCampaignPag.pageSizeOptions}
                        itemLabel="chiến dịch UTM"
                        compact
                      />
                    </div>
                  </>
                )}
              </div>
            </div>
          </section>
        </div>
      ) : null}

      {/* SECTION 2: KOL DIRECTORY & UTM LINK GENERATOR */}
      {section === 'directory' ? (
        <div className="space-y-6">
          {/* Interactive UTM Link Generator */}
          <section className={`rounded-3xl border p-6 ${cardCls}`}>
            <p className={`ledger-eyebrow ${goldTextCls}`}>
              Interactive UTM &amp; KOL Referral Link Generator
            </p>
            <h3 className="font-editorial mt-0.5 text-2xl">
              Trình tạo Đường dẫn Tracking UTM cho KOL
            </h3>

            <div className="mt-4 grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
              <label className="text-xs">
                <span className={mutedCls}>Mã KOL (ref)</span>
                <select
                  value={utmKolCode}
                  onChange={(e) => setUtmKolCode(e.target.value)}
                  className={`mt-1 w-full rounded-xl border px-3 py-1.5 font-mono text-xs ${inputCls}`}
                >
                  <option value="">(Không gắn KOL)</option>
                  {affiliates.map((a) => (
                    <option key={a.id} value={a.code}>
                      {a.code} · {a.displayName}
                    </option>
                  ))}
                </select>
              </label>

              <label className="text-xs">
                <span className={mutedCls}>utm_source</span>
                <input
                  type="text"
                  value={utmSource}
                  onChange={(e) => setUtmSource(e.target.value)}
                  placeholder="tiktok"
                  className={`mt-1 w-full rounded-xl border px-3 py-1.5 font-mono text-xs ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={mutedCls}>utm_medium</span>
                <input
                  type="text"
                  value={utmMedium}
                  onChange={(e) => setUtmMedium(e.target.value)}
                  placeholder="kol"
                  className={`mt-1 w-full rounded-xl border px-3 py-1.5 font-mono text-xs ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={mutedCls}>utm_campaign</span>
                <input
                  type="text"
                  value={utmCampaign}
                  onChange={(e) => setUtmCampaign(e.target.value)}
                  placeholder="drop26"
                  className={`mt-1 w-full rounded-xl border px-3 py-1.5 font-mono text-xs ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={mutedCls}>utm_content</span>
                <input
                  type="text"
                  value={utmContent}
                  onChange={(e) => setUtmContent(e.target.value)}
                  placeholder="video_01"
                  className={`mt-1 w-full rounded-xl border px-3 py-1.5 font-mono text-xs ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={mutedCls}>Trang đích</span>
                <input
                  type="text"
                  value={utmPath}
                  onChange={(e) => setUtmPath(e.target.value)}
                  placeholder="/bo-suu-tap"
                  className={`mt-1 w-full rounded-xl border px-3 py-1.5 font-mono text-xs ${inputCls}`}
                />
              </label>
            </div>

            <div className={`mt-3 flex flex-wrap items-center justify-between gap-3 rounded-2xl border px-4 py-3 ${subCardCls}`}>
              <code
                data-testid="generated-utm-url"
                className="min-w-0 flex-1 break-all font-mono text-xs"
              >
                {generatedUtmUrl}
              </code>
              <button
                type="button"
                onClick={() => void handleCopyUtmLink()}
                className={`shrink-0 rounded-full px-4 py-1.5 text-xs font-semibold ${
                  darkMode
                    ? 'bg-[#EBCF8F] text-[#1C1410]'
                    : 'bg-[#1C1410] text-[#EBCF8F]'
                }`}
              >
                Sao chép Link
              </button>
            </div>
          </section>

          {/* Tier 1 Result Banner: Tracking Link + Personal KOL Voucher */}
          {lastAssignResult ? (
            <section
              data-testid="kol-assign-campaign-result"
              className={`rounded-3xl border-2 border-emerald-500/50 p-5 ${subCardCls}`}
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <p className="font-mono text-[10px] font-bold uppercase tracking-[0.14em] text-emerald-600 dark:text-emerald-300">
                    ✓ ĐÃ GÁN CHIẾN DỊCH (TẦNG 1) · LINK ?REF= &amp; MÃ VOUCHER RIÊNG
                  </p>
                  <h4 className="font-editorial mt-0.5 text-xl">
                    {lastAssignResult.affiliateName} ({lastAssignResult.affiliateCode}) →{' '}
                    {lastAssignResult.campaignName}
                  </h4>
                </div>
                <button
                  type="button"
                  onClick={() => setLastAssignResult(null)}
                  className="rounded-full border border-[#B08A4A]/40 px-3 py-1 text-[11px]"
                >
                  Đóng
                </button>
              </div>
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                <div className="flex items-center justify-between gap-2 rounded-2xl border border-[#B08A4A]/30 p-3">
                  <div className="min-w-0">
                    <p className={`text-[10px] uppercase ${mutedCls}`}>Link Tracking ?ref=</p>
                    <code className="block truncate font-mono text-xs" title={lastAssignResult.trackingUrl}>
                      {lastAssignResult.trackingUrl}
                    </code>
                  </div>
                  <button
                    type="button"
                    onClick={async () => {
                      await navigator.clipboard.writeText(lastAssignResult.trackingUrl).catch(() => undefined);
                      notify({ kind: 'success', title: 'ĐÃ COPY LINK ?REF=', message: lastAssignResult.trackingUrl });
                    }}
                    className="shrink-0 rounded-full bg-[#1C1410] px-3 py-1 text-[11px] font-semibold text-[#EBCF8F]"
                  >
                    Copy Link
                  </button>
                </div>
                <div className="flex items-center justify-between gap-2 rounded-2xl border border-[#B08A4A]/30 p-3">
                  <div className="min-w-0">
                    <p className={`text-[10px] uppercase ${mutedCls}`}>Mã Voucher Riêng KOL</p>
                    <code className="block font-mono text-sm font-bold text-[#8A672C] dark:text-[#EBCF8F]">
                      {lastAssignResult.voucherCode || '—'}
                    </code>
                  </div>
                  {lastAssignResult.voucherCode ? (
                    <button
                      type="button"
                      onClick={async () => {
                        await navigator.clipboard.writeText(lastAssignResult.voucherCode!).catch(() => undefined);
                        notify({ kind: 'success', title: 'ĐÃ COPY MÃ VOUCHER KOL', message: lastAssignResult.voucherCode! });
                      }}
                      className="shrink-0 rounded-full bg-[#B08A4A] px-3 py-1 text-[11px] font-semibold text-[#1C1410]"
                    >
                      Copy Mã
                    </button>
                  ) : null}
                </div>
              </div>
            </section>
          ) : null}

          {/* KOL Directory Table */}
          <section className={`overflow-hidden rounded-3xl border ${cardCls}`}>
            <div className="border-b border-[#B08A4A]/20 px-6 py-4">
              <h3 className="font-editorial text-2xl">
                Danh bạ Hồ sơ KOL 4 Tầng &amp; Đặc quyền ({affiliates.length})
              </h3>
            </div>
            <div className="overflow-x-auto w-full">
              <table className="w-full text-left text-xs">
                <thead className={`text-[10px] uppercase tracking-[0.14em] ${tableHeadCls}`}>
                  <tr>
                    <th className="px-5 py-3">Mã &amp; Đối tác KOL</th>
                    <th className="whitespace-nowrap px-4 py-3">Tầng KOL &amp; Kênh</th>
                    <th className="whitespace-nowrap px-4 py-3 text-right">Hoa hồng &amp; Cát-xê</th>
                    <th className="whitespace-nowrap px-4 py-3 text-right">Đơn / Doanh thu</th>
                    <th className="whitespace-nowrap px-4 py-3">Trạng thái &amp; VIP</th>
                    <th className="whitespace-nowrap px-5 py-3 text-right">Thao tác</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#B08A4A]/15">
                  {affiliates.length === 0 ? (
                    <tr>
                      <td colSpan={6} className={`px-6 py-8 text-center text-xs ${mutedCls}`}>
                        Chưa có đối tác KOL nào. Nhấn &ldquo;+ Thêm KOL / Affiliate&rdquo; để đăng ký.
                      </td>
                    </tr>
                  ) : (
                    affiliatesPag.paginatedItems.map((aff) => (
                      <tr key={aff.id}>
                        <td className="px-5 py-3.5 align-top">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="inline-block whitespace-nowrap rounded-md bg-[#1C1410] px-2 py-0.5 font-mono text-[11px] font-bold text-[#EBCF8F]">
                              {aff.code}
                            </span>
                            {aff.linkedVoucherCode ? (
                              <span className="whitespace-nowrap rounded bg-[#B08A4A]/20 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[#8A672C] dark:text-[#EBCF8F]">
                                Voucher: {aff.linkedVoucherCode}
                              </span>
                            ) : null}
                          </div>
                          <p className="mt-1 max-w-[220px] truncate font-semibold" title={aff.displayName}>
                            {aff.displayName}
                          </p>
                          <p
                            className={`max-w-[220px] truncate font-mono text-[10.5px] ${mutedCls}`}
                            title={aff.email || aff.phone || '—'}
                          >
                            {aff.email || aff.phone || '—'}
                          </p>
                        </td>
                        <td className="whitespace-nowrap px-4 py-3.5 align-top">
                          <span className="inline-block rounded-full border border-[#B08A4A]/45 bg-[#B08A4A]/10 px-2.5 py-0.5 font-mono text-[10px] font-semibold">
                            {aff.tierLevel ?? KolTierLevel.MICRO}
                          </span>
                          <p className={`mt-1 font-mono text-[10.5px] ${mutedCls}`}>
                            {CHANNEL_LABEL[aff.channelType] ?? aff.channelType}
                            {aff.socialHandle ? ` · ${aff.socialHandle}` : ''}
                          </p>
                        </td>
                        <td className="adm-tabular whitespace-nowrap px-4 py-3.5 text-right align-top font-mono tabular-nums">
                          <p className="font-bold">{(aff.commissionRateBps / 100).toFixed(2)}%</p>
                          <p className={`text-[10.5px] ${mutedCls}`}>
                            Cát-xê: {FORMAT_VND(aff.fixedCastingFeeVnd ?? 0)}
                          </p>
                          {aff.pitWithholdingEnabled !== false ? (
                            <p className="text-[9.5px] text-amber-600 dark:text-amber-300">
                              TNCN 10% (≥2Tr)
                            </p>
                          ) : null}
                        </td>
                        <td className="adm-tabular whitespace-nowrap px-4 py-3.5 text-right align-top font-mono tabular-nums">
                          <p className="font-semibold">
                            {FORMAT_VND(aff.totalNetRevenueVnd ?? 0)}
                          </p>
                          <p className={`text-[10.5px] ${mutedCls}`}>
                            {aff.totalOrders ?? 0} đơn · {aff.totalClicks ?? 0} clicks
                          </p>
                        </td>
                        <td className="whitespace-nowrap px-4 py-3.5 align-top">
                          <span className="inline-block rounded-full border border-[#B08A4A]/35 px-2.5 py-0.5 font-mono text-[10px] font-semibold">
                            {aff.status}
                          </span>
                          {aff.diamondPerkGranted ? (
                            <p className="mt-1 font-mono text-[10px] font-bold text-sky-500">
                              💎 DIAMOND + AI Try-On
                            </p>
                          ) : null}
                        </td>
                        <td className="whitespace-nowrap px-5 py-3.5 text-right align-top">
                          <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                            {canManageAffiliates ? (
                              <>
                                <button
                                  type="button"
                                  data-testid={`kol-assign-campaign-btn-${aff.code}`}
                                  onClick={() => openAssignCampaignModal(aff)}
                                  className="whitespace-nowrap rounded-full bg-[#1C1410] px-2.5 py-1 text-[10.5px] font-semibold text-[#EBCF8F]"
                                >
                                  Gán Chiến dịch
                                </button>
                                <button
                                  type="button"
                                  onClick={() => openCreateSeedingModal(aff)}
                                  className="whitespace-nowrap rounded-full border border-[#B08A4A]/45 px-2.5 py-1 text-[10.5px]"
                                >
                                  Seeding 0₫
                                </button>
                                <button
                                  type="button"
                                  data-testid={`kol-vip-perk-btn-${aff.code}`}
                                  disabled={vipPerkBusyId === aff.id}
                                  onClick={() => void handleGrantDiamondVipPerk(aff)}
                                  className="whitespace-nowrap rounded-full border border-sky-500/45 bg-sky-500/10 px-2.5 py-1 text-[10.5px] font-medium text-sky-600 disabled:opacity-45 dark:text-sky-300"
                                >
                                  {vipPerkBusyId === aff.id ? '...' : '💎 DIAMOND'}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => openEditAffiliate(aff)}
                                  className="whitespace-nowrap rounded-full border border-[#B08A4A]/40 px-2.5 py-1 text-[10.5px]"
                                >
                                  Sửa
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setUtmKolCode(aff.code)}
                                className="whitespace-nowrap rounded-full border border-[#B08A4A]/40 px-3 py-1 text-[10.5px]"
                              >
                                Tạo link
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
            <PaginationBar
              page={affiliatesPag.page}
              pageSize={affiliatesPag.pageSize}
              totalItems={affiliatesPag.totalItems}
              onPageChange={affiliatesPag.setPage}
              onPageSizeChange={affiliatesPag.setPageSize}
              pageSizeOptions={affiliatesPag.pageSizeOptions}
              itemLabel="đối tác KOL"
              loading={loading}
            />
          </section>
        </div>
      ) : null}

      {/* SECTION 3 (TIER 2): KOL SEEDING 0₫ SHIPMENTS & DELIVERABLES */}
      {section === 'seedings' ? (
        <section
          data-testid="kol-seedings-section"
          className={`overflow-hidden rounded-3xl border ${cardCls}`}
        >
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#B08A4A]/20 px-6 py-4">
            <div>
              <p className={`ledger-eyebrow ${goldTextCls}`}>
                Tầng 2 · Đơn Tặng Mẫu Seeding 0₫ (orderChannel=KOL_SEEDING) &amp; Layer-5 Cost Redaction
              </p>
              <h3 className="font-editorial mt-0.5 text-2xl">
                Quản lý Đơn Tặng Mẫu Seeding 0₫ &amp; Trả bài ({filteredSeedings.length})
              </h3>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={seedingStatusFilter}
                onChange={(e) =>
                  setSeedingStatusFilter(e.target.value as 'ALL' | KolDeliverableStatus)
                }
                aria-label="Lọc trạng thái trả bài Seeding"
                className={`rounded-full border px-3 py-1.5 text-xs ${inputCls}`}
              >
                <option value="ALL">Mọi trạng thái</option>
                {Object.values(KolDeliverableStatus).map((st) => (
                  <option key={st} value={st}>
                    {DELIVERABLE_STATUS_LABEL[st]}
                  </option>
                ))}
              </select>
              <select
                value={seedingAffiliateFilter}
                onChange={(e) => setSeedingAffiliateFilter(e.target.value)}
                aria-label="Lọc Seeding theo KOL"
                className={`rounded-full border px-3 py-1.5 text-xs ${inputCls}`}
              >
                <option value="ALL">Tất cả KOL</option>
                {affiliates.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.code} · {a.displayName}
                  </option>
                ))}
              </select>
              {canManageAffiliates ? (
                <button
                  type="button"
                  data-testid="kol-seeding-create-btn"
                  onClick={() => openCreateSeedingModal()}
                  className={`rounded-full px-4 py-1.5 text-xs font-semibold ${
                    darkMode
                      ? 'bg-[#EBCF8F] text-[#1C1410]'
                      : 'bg-[#1C1410] text-[#EBCF8F]'
                  }`}
                >
                  + Tạo Đơn Tặng Mẫu Seeding 0₫
                </button>
              ) : null}
            </div>
          </div>

          <div className="w-full overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className={`text-[10px] uppercase tracking-[0.14em] ${tableHeadCls}`}>
                <tr>
                  <th className="px-5 py-3">Đơn Seeding &amp; KOL</th>
                  <th className="px-4 py-3">SKU Tặng mẫu &amp; Người nhận</th>
                  <th className="whitespace-nowrap px-4 py-3 text-right">Giá vốn Seeding (Layer-5)</th>
                  <th className="whitespace-nowrap px-4 py-3">Link Video Trả bài</th>
                  <th className="whitespace-nowrap px-4 py-3">Trạng thái</th>
                  <th className="whitespace-nowrap px-5 py-3 text-right">Thao tác</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#B08A4A]/15">
                {filteredSeedings.length === 0 ? (
                  <tr>
                    <td colSpan={6} className={`px-6 py-8 text-center text-xs ${mutedCls}`}>
                      Chưa có đơn tặng mẫu Seeding 0₫ nào. Nhấn &ldquo;+ Tạo Đơn Tặng Mẫu Seeding 0₫&rdquo; để gửi mẫu cho KOL.
                    </td>
                  </tr>
                ) : (
                  seedingsPag.paginatedItems.map((row) => {
                    const itemsList = row.itemsSummary ?? row.items ?? [];
                    const isCostRedacted =
                      row.costRedacted === true ||
                      !isSuperAdmin ||
                      typeof row.seedingCogsVnd !== 'number';
                    return (
                      <tr key={row.id}>
                        <td className="px-5 py-3.5 align-top">
                          <span className="whitespace-nowrap rounded bg-[#1C1410] px-2 py-0.5 font-mono text-[11px] font-bold text-[#EBCF8F]">
                            {row.orderCode || row.id.slice(0, 10)}
                          </span>
                          <p
                            className="mt-1 max-w-[200px] truncate font-semibold"
                            title={`${row.affiliateCode ?? ''} ${row.affiliateName ?? ''}`}
                          >
                            {row.affiliateCode ? `${row.affiliateCode} · ` : ''}
                            {row.affiliateName || row.affiliateId.slice(0, 10)}
                          </p>
                          {row.campaignName ? (
                            <p className={`max-w-[200px] truncate text-[10.5px] ${mutedCls}`} title={row.campaignName}>
                              {row.campaignName}
                            </p>
                          ) : null}
                        </td>
                        <td className="px-4 py-3.5 align-top">
                          <p className="max-w-[240px] truncate font-medium" title={row.recipientName || '—'}>
                            {row.recipientName || '—'} · {row.recipientPhone || '—'}
                          </p>
                          <p className={`max-w-[240px] truncate text-[10.5px] ${mutedCls}`} title={row.shippingAddress || '—'}>
                            {row.shippingAddress || '—'}
                          </p>
                          <p className={`mt-1 font-mono text-[10px] ${goldTextCls}`}>
                            {itemsList.length} dòng SKU · 0₫ Seeding
                          </p>
                        </td>
                        <td className="whitespace-nowrap px-4 py-3.5 text-right align-top font-mono tabular-nums">
                          {isCostRedacted ? (
                            <span
                              data-testid={`seeding-cost-redacted-${row.id}`}
                              className="inline-flex whitespace-nowrap rounded-full border border-[#B08A4A]/45 bg-[#B08A4A]/15 px-2.5 py-0.5 text-[10px] font-semibold text-[#8A672C] dark:text-[#EBCF8F]"
                            >
                              🔒 Đã ẩn giá vốn (Layer-5)
                            </span>
                          ) : (
                            <span className="font-semibold">
                              {FORMAT_VND(row.seedingCogsVnd!)}
                            </span>
                          )}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3.5 align-top">
                          {row.contentDeliverableUrl ? (
                            <a
                              href={row.contentDeliverableUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-block max-w-[180px] truncate font-mono text-[11px] text-sky-600 underline dark:text-sky-300"
                              title={row.contentDeliverableUrl}
                            >
                              Xem Video trả bài ↗
                            </a>
                          ) : (
                            <span className={`text-[11px] ${mutedCls}`}>Chưa nộp link</span>
                          )}
                          <p className={`mt-0.5 font-mono text-[10px] ${mutedCls}`}>
                            Hạn: {formatDateTimeVi(row.dueDate || row.dueAt)}
                          </p>
                        </td>
                        <td className="whitespace-nowrap px-4 py-3.5 align-top">
                          <span
                            className={`inline-flex whitespace-nowrap rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold ${
                              row.deliverableStatus === KolDeliverableStatus.CONTENT_POSTED
                                ? 'border-emerald-500/45 bg-emerald-500/15 text-emerald-600 dark:text-emerald-300'
                                : row.deliverableStatus === KolDeliverableStatus.OVERDUE
                                  ? 'border-rose-500/45 bg-rose-500/15 text-rose-600 dark:text-rose-300'
                                  : 'border-[#B08A4A]/45 text-[#B08A4A]'
                            }`}
                          >
                            {row.deliverableStatus}
                          </span>
                        </td>
                        <td className="whitespace-nowrap px-5 py-3.5 text-right align-top">
                          {canManageAffiliates ? (
                            <button
                              type="button"
                              onClick={() => {
                                setDeliverableModalRow(row);
                                setDeliverableUrl(row.contentDeliverableUrl ?? '');
                                setDeliverableStatus(row.deliverableStatus);
                                setDeliverableNotes(row.notes ?? row.note ?? '');
                              }}
                              className="whitespace-nowrap rounded-full border border-[#B08A4A]/45 px-3 py-1 text-[10.5px]"
                            >
                              Cập nhật trả bài
                            </button>
                          ) : null}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
          <PaginationBar
            page={seedingsPag.page}
            pageSize={seedingsPag.pageSize}
            totalItems={seedingsPag.totalItems}
            onPageChange={seedingsPag.setPage}
            onPageSizeChange={seedingsPag.setPageSize}
            pageSizeOptions={seedingsPag.pageSizeOptions}
            itemLabel="đơn Seeding 0₫"
            loading={loading}
          />
        </section>
      ) : null}

      {/* SECTION 4 (TIER 3 & 4): KOL PAYOUT SETTLEMENTS (10% PIT + VIETQR + UNC) */}
      {section === 'settlements' ? (
        <section
          data-testid="kol-settlements-section"
          className={`overflow-hidden rounded-3xl border ${cardCls}`}
        >
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#B08A4A]/20 px-6 py-4">
            <div>
              <p className={`ledger-eyebrow ${goldTextCls}`}>
                Tầng 3 &amp; 4 · Phiếu Quyết Toán KOL · Khấu trừ TNCN 10% (≥ 2.000.000₫) · VietQR &amp; UNC
              </p>
              <h3 className="font-editorial mt-0.5 text-2xl">
                Phiếu Quyết Toán Đãi Ngộ KOL ({filteredSettlements.length})
              </h3>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={settlementStatusFilter}
                onChange={(e) =>
                  setSettlementStatusFilter(e.target.value as 'ALL' | KolSettlementStatus)
                }
                aria-label="Lọc trạng thái phiếu quyết toán"
                className={`rounded-full border px-3 py-1.5 text-xs ${inputCls}`}
              >
                <option value="ALL">Mọi trạng thái</option>
                {Object.values(KolSettlementStatus).map((st) => (
                  <option key={st} value={st}>
                    {SETTLEMENT_STATUS_LABEL[st]}
                  </option>
                ))}
              </select>
              <select
                value={settlementAffiliateFilter}
                onChange={(e) => setSettlementAffiliateFilter(e.target.value)}
                aria-label="Lọc phiếu quyết toán theo KOL"
                className={`rounded-full border px-3 py-1.5 text-xs ${inputCls}`}
              >
                <option value="ALL">Tất cả KOL</option>
                {affiliates.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.code} · {a.displayName}
                  </option>
                ))}
              </select>
              {canManageAffiliates ? (
                <button
                  type="button"
                  data-testid="kol-settlement-create-btn"
                  onClick={openCreateSettlementModal}
                  className={`rounded-full px-4 py-1.5 text-xs font-semibold ${
                    darkMode
                      ? 'bg-[#EBCF8F] text-[#1C1410]'
                      : 'bg-[#1C1410] text-[#EBCF8F]'
                  }`}
                >
                  + Lập Phiếu Quyết Toán KOL
                </button>
              ) : null}
            </div>
          </div>

          {!canSettlePayouts ? (
            <div className="border-b border-amber-500/25 bg-amber-500/10 px-6 py-2.5 text-xs text-amber-700 dark:text-amber-300">
              🔒 Lưu ý phân quyền: Duyệt phiếu (<code>approve</code>) và Tất toán chi tiền (
              <code>mark-paid</code>) chỉ dành riêng cho{' '}
              <strong>{formatRoleLabelVi(Role.SUPER_ADMIN)} + 2FA</strong>.
            </div>
          ) : null}

          <div className="w-full overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className={`text-[10px] uppercase tracking-[0.14em] ${tableHeadCls}`}>
                <tr>
                  <th className="px-5 py-3">Mã Phiếu &amp; KOL</th>
                  <th className="whitespace-nowrap px-4 py-3 text-right">Cấu phần (HH + Cát-xê + KPI)</th>
                  <th className="whitespace-nowrap px-4 py-3 text-right">Thuế TNCN 10% &amp; Thực nhận</th>
                  <th className="whitespace-nowrap px-4 py-3">VietQR / UNC</th>
                  <th className="whitespace-nowrap px-4 py-3">Trạng thái</th>
                  <th className="whitespace-nowrap px-5 py-3 text-right">Thao tác (2FA)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#B08A4A]/15">
                {filteredSettlements.length === 0 ? (
                  <tr>
                    <td colSpan={6} className={`px-6 py-8 text-center text-xs ${mutedCls}`}>
                      Chưa có phiếu quyết toán KOL nào. Nhấn &ldquo;+ Lập Phiếu Quyết Toán KOL&rdquo; để tổng hợp.
                    </td>
                  </tr>
                ) : (
                  settlementsPag.paginatedItems.map((st) => (
                    <tr key={st.id}>
                      <td className="px-5 py-3.5 align-top">
                        <span className="whitespace-nowrap rounded bg-[#1C1410] px-2 py-0.5 font-mono text-[11px] font-bold text-[#EBCF8F]">
                          {st.settlementCode}
                        </span>
                        <p className="mt-1 max-w-[200px] truncate font-semibold" title={st.affiliateName || st.affiliateCode || st.affiliateId}>
                          {st.affiliateCode ? `${st.affiliateCode} · ` : ''}
                          {st.affiliateName || st.affiliateId.slice(0, 10)}
                        </p>
                        <p className={`font-mono text-[10px] ${mutedCls}`}>
                          {st.bankName || 'Chưa có NH'} · {st.bankAccountNo || '—'}
                        </p>
                      </td>
                      <td className="adm-tabular whitespace-nowrap px-4 py-3.5 text-right align-top font-mono tabular-nums">
                        <p>HH 14d: {FORMAT_VND(st.commissionApprovedVnd)}</p>
                        <p className={`text-[10.5px] ${mutedCls}`}>
                          Cát-xê: {FORMAT_VND(st.castingFeeVnd)} · KPI: {FORMAT_VND(st.kpiBonusVnd)}
                        </p>
                        <p className="font-semibold">Gross: {FORMAT_VND(st.grossPayoutVnd)}</p>
                      </td>
                      <td className="adm-tabular whitespace-nowrap px-4 py-3.5 text-right align-top font-mono tabular-nums">
                        <p className="text-rose-500">
                          TNCN 10%: -{FORMAT_VND(st.pitTaxWithheldVnd)}
                        </p>
                        <p className="mt-0.5 text-sm font-bold text-emerald-500">
                          Thực nhận: {FORMAT_VND(st.netPayoutVnd)}
                        </p>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3.5 align-top">
                        <div className="flex items-center gap-2">
                          {st.vietQrImageUrl ? (
                            <img
                              src={st.vietQrImageUrl}
                              alt={`VietQR ${st.settlementCode}`}
                              className="h-12 w-12 shrink-0 rounded-lg border border-[#B08A4A]/35 bg-white p-0.5"
                            />
                          ) : null}
                          <div className="font-mono text-[10px]">
                            {st.bankRefCode ? (
                              <p className="font-semibold text-emerald-600 dark:text-emerald-300">
                                GD: {st.bankRefCode}
                              </p>
                            ) : (
                              <p className={mutedCls}>Chưa chuyển khoản</p>
                            )}
                            {st.paymentAdviceUrl ? (
                              <a
                                href={st.paymentAdviceUrl}
                                target="_blank"
                                rel="noreferrer"
                                className="text-sky-600 underline dark:text-sky-300"
                              >
                                Xem ảnh UNC ↗
                              </a>
                            ) : null}
                          </div>
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3.5 align-top">
                        <span
                          className={`inline-flex whitespace-nowrap rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold ${
                            st.status === KolSettlementStatus.PAID
                              ? 'border-emerald-500/45 bg-emerald-500/15 text-emerald-600 dark:text-emerald-300'
                              : st.status === KolSettlementStatus.APPROVED
                                ? 'border-sky-500/45 bg-sky-500/15 text-sky-600 dark:text-sky-300'
                                : 'border-[#B08A4A]/45 text-[#B08A4A]'
                          }`}
                        >
                          {st.status}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-5 py-3.5 text-right align-top">
                        <div className="flex shrink-0 items-center justify-end gap-1.5">
                          {st.status === KolSettlementStatus.DRAFT ? (
                            <button
                              type="button"
                              data-testid={`kol-settlement-approve-${st.id}`}
                              disabled={!canSettlePayouts || approvingSettlementId === st.id}
                              title={
                                canSettlePayouts
                                  ? 'Duyệt phiếu quyết toán KOL (SUPER_ADMIN + 2FA)'
                                  : 'Chỉ SUPER_ADMIN + 2FA mới được duyệt phiếu quyết toán'
                              }
                              onClick={() => void handleApproveSettlement(st)}
                              className="whitespace-nowrap rounded-full bg-amber-600 px-3 py-1 text-[10.5px] font-semibold text-white disabled:cursor-not-allowed disabled:opacity-45"
                            >
                              {approvingSettlementId === st.id
                                ? 'Đang duyệt...'
                                : 'Duyệt phiếu (2FA)'}
                            </button>
                          ) : null}
                          {st.status === KolSettlementStatus.APPROVED ? (
                            <button
                              type="button"
                              data-testid={`kol-settlement-mark-paid-${st.id}`}
                              disabled={!canSettlePayouts}
                              title={
                                canSettlePayouts
                                  ? 'Tải lên ảnh UNC & tất toán PAID (SUPER_ADMIN + 2FA)'
                                  : 'Chỉ SUPER_ADMIN + 2FA mới được tất toán PAID'
                              }
                              onClick={() => {
                                setMarkPaidSettlement(st);
                                setMarkPaidBankRef('');
                                setMarkPaidUncUrl('');
                                setMarkPaidUncAssetId(null);
                                setMarkPaidNote('');
                              }}
                              className="whitespace-nowrap rounded-full bg-[#1E4B32] px-3 py-1 text-[10.5px] font-semibold text-white disabled:cursor-not-allowed disabled:opacity-45"
                            >
                              Tất toán PAID (UNC)
                            </button>
                          ) : null}
                          {st.status === KolSettlementStatus.PAID ? (
                            <span className="font-mono text-[10px] text-emerald-500">
                              ✓ Hoàn tất
                            </span>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          <PaginationBar
            page={settlementsPag.page}
            pageSize={settlementsPag.pageSize}
            totalItems={settlementsPag.totalItems}
            onPageChange={settlementsPag.setPage}
            onPageSizeChange={settlementsPag.setPageSize}
            pageSizeOptions={settlementsPag.pageSizeOptions}
            itemLabel="phiếu quyết toán KOL"
            loading={loading}
          />
        </section>
      ) : null}

      {/* SECTION 3: COMMISSION LEDGER & SUPER_ADMIN 2FA PAYOUT SETTLEMENT */}
      {section === 'commissions' ? (
        <section className={`overflow-hidden rounded-3xl border ${cardCls}`}>
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#B08A4A]/20 px-6 py-4">
            <div>
              <p className={`ledger-eyebrow ${goldTextCls}`}>
                Affiliate Commission Ledger · 14-Day Maturity &amp; RMA Clawback
              </p>
              <h3 className="font-editorial mt-0.5 text-2xl">
                Sổ cái Hoa hồng Đối tác ({commissions.length})
              </h3>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <select
                value={commStatusFilter}
                onChange={(e) =>
                  setCommStatusFilter(e.target.value as 'ALL' | AffiliateCommissionStatus)
                }
                aria-label="Lọc trạng thái hoa hồng"
                className={`rounded-full border px-3 py-1.5 text-xs ${inputCls}`}
              >
                <option value="ALL">Mọi trạng thái</option>
                {Object.values(AffiliateCommissionStatus).map((st) => (
                  <option key={st} value={st}>
                    {COMMISSION_STATUS_LABEL[st]}
                  </option>
                ))}
              </select>

              <select
                value={commAffiliateFilter}
                onChange={(e) => setCommAffiliateFilter(e.target.value)}
                aria-label="Lọc theo KOL"
                className={`rounded-full border px-3 py-1.5 text-xs ${inputCls}`}
              >
                <option value="ALL">Tất cả KOL</option>
                {affiliates.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.code} · {a.displayName}
                  </option>
                ))}
              </select>

              {/* STRICT SUPER_ADMIN + 2FA PAYOUT BUTTON */}
              {canSettlePayouts ? (
                <button
                  type="button"
                  data-testid="affiliate-payout-settle-btn"
                  disabled={selectedCommissionIds.length === 0}
                  onClick={() => {
                    setPayoutBatchRef(`PAYOUT-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`);
                    setPayoutModalOpen(true);
                  }}
                  className="rounded-full bg-[#1E4B32] px-4 py-1.5 text-xs font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-40"
                >
                  Tất toán {selectedCommissionIds.length} khoản ({FORMAT_VND(selectedPayoutTotalVnd)})
                </button>
              ) : (
                <span
                  data-testid="affiliate-payout-superadmin-lock"
                  className="rounded-full border border-amber-500/45 bg-amber-500/15 px-3 py-1.5 font-mono text-[10px] font-semibold text-amber-600 dark:text-amber-300"
                >
                  🔒 Tất toán Hoa hồng chỉ dành cho {formatRoleLabelVi(Role.SUPER_ADMIN)} + 2FA
                </span>
              )}
            </div>
          </div>

          <div className="overflow-x-auto w-full">
            <table className="w-full text-left text-xs">
              <thead className={`text-[10px] uppercase tracking-[0.14em] ${tableHeadCls}`}>
                <tr>
                  <th className="whitespace-nowrap px-4 py-3 text-center">Chọn</th>
                  <th className="px-4 py-3">Đơn hàng &amp; KOL</th>
                  <th className="whitespace-nowrap px-4 py-3 text-right">Cơ sở tính (Net)</th>
                  <th className="whitespace-nowrap px-4 py-3 text-right">Hoa hồng / Clawback</th>
                  <th className="whitespace-nowrap px-4 py-3">Trạng thái</th>
                  <th className="whitespace-nowrap px-5 py-3 text-right">Mở khóa / Đợt chi trả</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#B08A4A]/15">
                {commissions.length === 0 ? (
                  <tr>
                    <td colSpan={6} className={`px-6 py-8 text-center text-xs ${mutedCls}`}>
                      Chưa có bản ghi hoa hồng nào khớp bộ lọc.
                    </td>
                  </tr>
                ) : (
                  commissionsPag.paginatedItems.map((c) => {
                    const isSelectable =
                      canSettlePayouts && c.status === AffiliateCommissionStatus.APPROVED;
                    const checked = selectedCommissionIds.includes(c.id);
                    const netPayable =
                      c.netPayableCommissionVnd ??
                      Math.max(0, c.commissionAmountVnd - (c.clawbackAmountVnd || 0));
                    const kolLabel = `${c.affiliateCode || c.affiliateId.slice(0, 10)}${c.affiliateName ? ` · ${c.affiliateName}` : ''}`;
                    return (
                      <tr key={c.id}>
                        <td className="whitespace-nowrap px-4 py-3 text-center">
                          <input
                            type="checkbox"
                            disabled={!isSelectable}
                            checked={checked}
                            aria-label={`Chọn hoa hồng đơn ${c.orderCode}`}
                            onChange={() =>
                              setSelectedCommissionIds((prev) =>
                                prev.includes(c.id)
                                  ? prev.filter((id) => id !== c.id)
                                  : [...prev, c.id],
                              )
                            }
                            className="accent-[#B08A4A] disabled:opacity-30"
                          />
                        </td>
                        <td className="px-4 py-3">
                          <span className="whitespace-nowrap font-mono font-bold tabular-nums">{c.orderCode}</span>
                          <p className={`max-w-[220px] truncate font-mono text-[10.5px] ${goldTextCls}`} title={kolLabel}>
                            {kolLabel}
                          </p>
                        </td>
                        <td className="adm-tabular whitespace-nowrap px-4 py-3 text-right font-mono tabular-nums">
                          <p>{FORMAT_VND(c.netOrderBasisVnd)}</p>
                          <p className={`text-[10px] ${mutedCls}`}>
                            {(c.commissionRateBps / 100).toFixed(2)}%
                          </p>
                        </td>
                        <td className="adm-tabular whitespace-nowrap px-4 py-3 text-right font-mono tabular-nums">
                          <p className="font-semibold text-emerald-500">
                            {FORMAT_VND(netPayable)}
                          </p>
                          {c.clawbackAmountVnd > 0 ? (
                            <p className="text-[10px] text-rose-500">
                              Clawback: -{FORMAT_VND(c.clawbackAmountVnd)}
                            </p>
                          ) : null}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3">
                          <span
                            className={`inline-flex whitespace-nowrap rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold ${commBadgeCls(c.status)}`}
                          >
                            {COMMISSION_STATUS_LABEL[c.status] ?? c.status}
                          </span>
                        </td>
                        <td className={`whitespace-nowrap px-5 py-3 text-right font-mono text-[10.5px] tabular-nums ${mutedCls}`}>
                          {c.payoutBatchRef ? (
                            <p className="font-semibold text-emerald-500">{c.payoutBatchRef}</p>
                          ) : (
                            <p>Mở khóa: {formatDateTimeVi(c.unlockAfterAt)}</p>
                          )}
                          <p>{formatDateTimeVi(c.paidAt || c.approvedAt || c.createdAt)}</p>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
          <PaginationBar
            page={commissionsPag.page}
            pageSize={commissionsPag.pageSize}
            totalItems={commissionsPag.totalItems}
            onPageChange={commissionsPag.setPage}
            onPageSizeChange={commissionsPag.setPageSize}
            pageSizeOptions={commissionsPag.pageSizeOptions}
            itemLabel="khoản hoa hồng"
            loading={loading}
          />
        </section>
      ) : null}

      {/* MODAL: CREATE / EDIT KOL AFFILIATE */}
      {affModalOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Thiết lập đối tác KOL / Affiliate"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#0D0805]/65 p-4 backdrop-blur-xs"
        >
          <form
            onSubmit={handleSaveAffiliate}
            className={`max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-3xl border p-6 shadow-2xl ${cardCls}`}
          >
            <div className="flex items-start justify-between gap-3 border-b border-[#B08A4A]/20 pb-4">
              <div>
                <p className={`ledger-eyebrow ${goldTextCls}`}>KOL / Affiliate Partner Profile</p>
                <h3 className="font-editorial mt-0.5 text-2xl">
                  {affForm.id ? `Cập nhật KOL: ${affForm.code}` : 'Đăng ký Đối tác KOL Mới'}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setAffModalOpen(false)}
                className="rounded-full border border-[#B08A4A]/40 px-3 py-1 text-xs"
              >
                Đóng
              </button>
            </div>

            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <label className="text-xs">
                <span className={secondaryCls}>Mã giới thiệu (ref code) *</span>
                <input
                  type="text"
                  required
                  value={affForm.code}
                  onChange={(e) => setAffForm({ ...affForm, code: e.target.value.toUpperCase() })}
                  placeholder="VD: KOL01"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs uppercase ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Tên đối tác / KOL *</span>
                <input
                  type="text"
                  required
                  value={affForm.displayName}
                  onChange={(e) => setAffForm({ ...affForm, displayName: e.target.value })}
                  placeholder="VD: Minh Thư Fashionista"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Kênh chính</span>
                <select
                  value={affForm.channelType}
                  onChange={(e) =>
                    setAffForm({ ...affForm, channelType: e.target.value as AffiliateChannelType })
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                >
                  {Object.values(AffiliateChannelType).map((ch) => (
                    <option key={ch} value={ch}>
                      {CHANNEL_LABEL[ch]}
                    </option>
                  ))}
                </select>
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Tỷ lệ hoa hồng (% · tối đa 50%) *</span>
                <input
                  type="number"
                  step="0.25"
                  min={0}
                  max={50}
                  required
                  value={affForm.commissionRatePct}
                  onChange={(e) => setAffForm({ ...affForm, commissionRatePct: e.target.value })}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Social Handle</span>
                <input
                  type="text"
                  value={affForm.socialHandle}
                  onChange={(e) => setAffForm({ ...affForm, socialHandle: e.target.value })}
                  placeholder="@minhthu.atelier"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Trạng thái</span>
                <select
                  value={affForm.status}
                  onChange={(e) =>
                    setAffForm({ ...affForm, status: e.target.value as AffiliateStatus })
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                >
                  {Object.values(AffiliateStatus).map((st) => (
                    <option key={st} value={st}>
                      {st}
                    </option>
                  ))}
                </select>
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Email liên hệ</span>
                <input
                  type="email"
                  value={affForm.email}
                  onChange={(e) => setAffForm({ ...affForm, email: e.target.value })}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Số điện thoại</span>
                <input
                  type="text"
                  value={affForm.phone}
                  onChange={(e) => setAffForm({ ...affForm, phone: e.target.value })}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Tầng KOL (tierLevel · 4 Tầng)</span>
                <select
                  value={affForm.tierLevel}
                  onChange={(e) =>
                    setAffForm({ ...affForm, tierLevel: e.target.value as KolTierLevel })
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                >
                  {Object.values(KolTierLevel).map((tier) => (
                    <option key={tier} value={tier}>
                      {TIER_LABEL[tier]}
                    </option>
                  ))}
                </select>
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Cát-xê cố định (fixedCastingFeeVnd · ₫)</span>
                <input
                  type="number"
                  min={0}
                  value={affForm.fixedCastingFeeVnd}
                  onChange={(e) =>
                    setAffForm({ ...affForm, fixedCastingFeeVnd: e.target.value })
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Ngân hàng VietQR (bankBin)</span>
                <select
                  value={affForm.bankBin}
                  onChange={(e) => {
                    const bank = VN_BANK_BINS.find((b) => b.bin === e.target.value);
                    setAffForm({
                      ...affForm,
                      bankBin: e.target.value,
                      bankName: bank?.name ?? affForm.bankName,
                    });
                  }}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                >
                  <option value="">— Chọn ngân hàng BIN —</option>
                  {VN_BANK_BINS.map((b) => (
                    <option key={b.bin} value={b.bin}>
                      {b.name} ({b.bin})
                    </option>
                  ))}
                </select>
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Tên Ngân hàng (bankName)</span>
                <input
                  type="text"
                  value={affForm.bankName}
                  onChange={(e) => setAffForm({ ...affForm, bankName: e.target.value })}
                  placeholder="Vietcombank / Techcombank"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Số tài khoản (bankAccountNo)</span>
                <input
                  type="text"
                  value={affForm.bankAccountNo}
                  onChange={(e) => setAffForm({ ...affForm, bankAccountNo: e.target.value })}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Chủ tài khoản (bankAccountHolder)</span>
                <input
                  type="text"
                  value={affForm.bankAccountHolder}
                  onChange={(e) =>
                    setAffForm({ ...affForm, bankAccountHolder: e.target.value.toUpperCase() })
                  }
                  placeholder="NGUYEN THI LINH"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs uppercase ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>MST / Số CCCD (taxCodeOrCccd)</span>
                <input
                  type="text"
                  value={affForm.taxCodeOrCccd}
                  onChange={(e) => setAffForm({ ...affForm, taxCodeOrCccd: e.target.value })}
                  placeholder="079095xxxxxx"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>

              <label className="flex cursor-pointer items-center gap-2 pt-5 text-xs">
                <input
                  type="checkbox"
                  checked={affForm.pitWithholdingEnabled}
                  onChange={(e) =>
                    setAffForm({ ...affForm, pitWithholdingEnabled: e.target.checked })
                  }
                  className="accent-[#B08A4A]"
                />
                <span>Khấu trừ Thuế TNCN 10% khi thu nhập ≥ 2.000.000₫</span>
              </label>

              {/* Progressive Commission Tiers Editor */}
              <div className={`space-y-2.5 rounded-2xl border p-3.5 sm:col-span-2 ${subCardCls}`}>
                <div className="flex items-center justify-between gap-2">
                  <span className={`text-[11px] font-semibold uppercase tracking-[0.12em] ${goldTextCls}`}>
                    Bậc Hoa Hồng Lũy Tiến &amp; Thưởng KPI (commissionTiersJsonb)
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      setAffForm((prev) => ({
                        ...prev,
                        commissionTiers: [
                          ...prev.commissionTiers,
                          {
                            minRevenueVnd: '100000000',
                            maxRevenueVnd: '',
                            ratePct: '15',
                            kpiBonusVnd: '5000000',
                          },
                        ],
                      }))
                    }
                    className="rounded-full border border-[#B08A4A]/45 px-2.5 py-0.5 text-[10.5px]"
                  >
                    + Thêm bậc
                  </button>
                </div>
                {affForm.commissionTiers.map((tier, idx) => (
                  <div key={`ct-${idx}`} className="grid grid-cols-2 items-end gap-2 sm:grid-cols-[1fr_1fr_0.7fr_1fr_auto]">
                    <label className="text-[10.5px]">
                      <span className={mutedCls}>Doanh thu từ (₫)</span>
                      <input
                        type="number"
                        min={0}
                        value={tier.minRevenueVnd}
                        onChange={(e) =>
                          setAffForm((prev) => ({
                            ...prev,
                            commissionTiers: prev.commissionTiers.map((r, i) =>
                              i === idx ? { ...r, minRevenueVnd: e.target.value } : r,
                            ),
                          }))
                        }
                        className={`mt-0.5 w-full rounded-lg border px-2 py-1 font-mono text-xs ${inputCls}`}
                      />
                    </label>
                    <label className="text-[10.5px]">
                      <span className={mutedCls}>Đến (trống=∞)</span>
                      <input
                        type="number"
                        min={0}
                        value={tier.maxRevenueVnd}
                        onChange={(e) =>
                          setAffForm((prev) => ({
                            ...prev,
                            commissionTiers: prev.commissionTiers.map((r, i) =>
                              i === idx ? { ...r, maxRevenueVnd: e.target.value } : r,
                            ),
                          }))
                        }
                        className={`mt-0.5 w-full rounded-lg border px-2 py-1 font-mono text-xs ${inputCls}`}
                      />
                    </label>
                    <label className="text-[10.5px]">
                      <span className={mutedCls}>% HH</span>
                      <input
                        type="number"
                        step="0.25"
                        min={0}
                        max={50}
                        value={tier.ratePct}
                        onChange={(e) =>
                          setAffForm((prev) => ({
                            ...prev,
                            commissionTiers: prev.commissionTiers.map((r, i) =>
                              i === idx ? { ...r, ratePct: e.target.value } : r,
                            ),
                          }))
                        }
                        className={`mt-0.5 w-full rounded-lg border px-2 py-1 font-mono text-xs ${inputCls}`}
                      />
                    </label>
                    <label className="text-[10.5px]">
                      <span className={mutedCls}>Thưởng KPI (₫)</span>
                      <input
                        type="number"
                        min={0}
                        value={tier.kpiBonusVnd}
                        onChange={(e) =>
                          setAffForm((prev) => ({
                            ...prev,
                            commissionTiers: prev.commissionTiers.map((r, i) =>
                              i === idx ? { ...r, kpiBonusVnd: e.target.value } : r,
                            ),
                          }))
                        }
                        className={`mt-0.5 w-full rounded-lg border px-2 py-1 font-mono text-xs ${inputCls}`}
                      />
                    </label>
                    <button
                      type="button"
                      onClick={() =>
                        setAffForm((prev) => ({
                          ...prev,
                          commissionTiers: prev.commissionTiers.filter((_, i) => i !== idx),
                        }))
                      }
                      className="rounded-full border border-[#8B2E2E]/40 px-2 py-1 text-[10px] text-[#8B2E2E] dark:text-rose-300"
                    >
                      Xóa
                    </button>
                  </div>
                ))}
              </div>
            </div>

            <div className="mt-6 flex justify-end gap-2 border-t border-[#B08A4A]/20 pt-4">
              <button
                type="button"
                onClick={() => setAffModalOpen(false)}
                className="rounded-full border border-[#B08A4A]/40 px-4 py-2 text-xs"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={affSaving}
                className={`rounded-full px-6 py-2 text-xs font-semibold uppercase tracking-[0.12em] disabled:opacity-50 ${
                  darkMode
                    ? 'bg-[#EBCF8F] text-[#1C1410]'
                    : 'bg-[#1C1410] text-[#EBCF8F]'
                }`}
              >
                {affSaving ? 'Đang lưu...' : 'Lưu Đối tác KOL'}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {/* MODAL: TIER 1 ASSIGN CAMPAIGN (LINK + KOL VOUCHER) */}
      {assignModalAff ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Gán Chiến dịch và Cấp Link + Mã Voucher KOL"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#0D0805]/70 p-4 backdrop-blur-xs"
        >
          <form
            onSubmit={handleAssignCampaignSubmit}
            className={`w-full max-w-lg rounded-3xl border p-6 shadow-2xl ${cardCls}`}
          >
            <div className="flex items-start justify-between gap-3 border-b border-[#B08A4A]/20 pb-3">
              <div>
                <p className={`ledger-eyebrow ${goldTextCls}`}>Tầng 1 · Cấp Link ?ref= &amp; Mã Voucher KOL</p>
                <h3 className="font-editorial mt-0.5 text-2xl">
                  Gán Chiến dịch cho {assignModalAff.displayName} ({assignModalAff.code})
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setAssignModalAff(null)}
                className="rounded-full border border-[#B08A4A]/40 px-3 py-1 text-xs"
              >
                Đóng
              </button>
            </div>

            <div className="mt-4 grid gap-3 sm:grid-cols-2">
              <label className="text-xs sm:col-span-2">
                <span className={secondaryCls}>Chọn Chiến dịch Master *</span>
                <select
                  required
                  value={assignCampaignId}
                  onChange={(e) => setAssignCampaignId(e.target.value)}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                >
                  <option value="">— Chọn chiến dịch —</option>
                  {campaigns.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({c.status})
                    </option>
                  ))}
                </select>
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Mã Voucher riêng (VD: LINH10)</span>
                <input
                  type="text"
                  value={assignVoucherCode}
                  onChange={(e) => setAssignVoucherCode(e.target.value.toUpperCase())}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs uppercase ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Loại ưu đãi</span>
                <select
                  value={assignDiscountType}
                  onChange={(e) => setAssignDiscountType(e.target.value as 'PERCENT' | 'FIXED')}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                >
                  <option value="PERCENT">Phần trăm (%)</option>
                  <option value="FIXED">Số tiền cố định (₫)</option>
                </select>
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>
                  {assignDiscountType === 'PERCENT' ? 'Giảm (%)' : 'Giảm tiền (₫)'}
                </span>
                <input
                  type="number"
                  min={1}
                  value={assignDiscountValue}
                  onChange={(e) => setAssignDiscountValue(e.target.value)}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Giảm tối đa (₫)</span>
                <input
                  type="number"
                  min={0}
                  value={assignMaxDiscount}
                  onChange={(e) => setAssignMaxDiscount(e.target.value)}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Đơn tối thiểu (₫)</span>
                <input
                  type="number"
                  min={0}
                  value={assignMinOrder}
                  onChange={(e) => setAssignMinOrder(e.target.value)}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Cát-xê chiến dịch (₫)</span>
                <input
                  type="number"
                  min={0}
                  value={assignCastingFee}
                  onChange={(e) => setAssignCastingFee(e.target.value)}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>
            </div>

            <div className="mt-5 flex justify-end gap-2 border-t border-[#B08A4A]/20 pt-4">
              <button
                type="button"
                onClick={() => setAssignModalAff(null)}
                className="rounded-full border border-[#B08A4A]/40 px-4 py-2 text-xs"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={assignSaving}
                className={`rounded-full px-5 py-2 text-xs font-semibold disabled:opacity-50 ${
                  darkMode ? 'bg-[#EBCF8F] text-[#1C1410]' : 'bg-[#1C1410] text-[#EBCF8F]'
                }`}
              >
                {assignSaving ? 'Đang gán...' : 'Cấp Link & Voucher KOL'}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {/* MODAL: TIER 2 CREATE SEEDING 0₫ SHIPMENT */}
      {seedingModalOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Tạo Đơn Tặng Mẫu Seeding 0₫"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#0D0805]/70 p-4 backdrop-blur-xs"
        >
          <form
            onSubmit={handleCreateSeeding}
            className={`max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-3xl border p-6 shadow-2xl ${cardCls}`}
          >
            <div className="flex items-start justify-between gap-3 border-b border-[#B08A4A]/20 pb-3">
              <div>
                <p className={`ledger-eyebrow ${goldTextCls}`}>
                  Tầng 2 · Tạo Đơn Tặng Mẫu Seeding 0₫ (orderChannel=KOL_SEEDING)
                </p>
                <h3 className="font-editorial mt-0.5 text-2xl">
                  Xuất Kho Tặng Mẫu 0₫ cho KOL
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setSeedingModalOpen(false)}
                className="rounded-full border border-[#B08A4A]/40 px-3 py-1 text-xs"
              >
                Đóng
              </button>
            </div>

            <div className="mt-4 grid gap-3 sm:grid-cols-2">
              <label className="text-xs">
                <span className={secondaryCls}>Đối tác KOL *</span>
                <select
                  required
                  value={seedingAffiliateId}
                  onChange={(e) => {
                    setSeedingAffiliateId(e.target.value);
                    const found = affiliates.find((a) => a.id === e.target.value);
                    if (found) {
                      setSeedingRecipientName(found.displayName);
                      setSeedingRecipientPhone(found.phone ?? '');
                    }
                  }}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                >
                  <option value="">— Chọn KOL —</option>
                  {affiliates.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.code} · {a.displayName}
                    </option>
                  ))}
                </select>
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Chiến dịch gắn kết</span>
                <select
                  value={seedingCampaignId}
                  onChange={(e) => setSeedingCampaignId(e.target.value)}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                >
                  <option value="">— Không gắn chiến dịch —</option>
                  {campaigns.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </label>

              <label className="text-xs sm:col-span-2">
                <span className={secondaryCls}>Chọn Sản phẩm / SKU gửi mẫu *</span>
                <select
                  required
                  value={seedingSkuId}
                  onChange={(e) => setSeedingSkuId(e.target.value)}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                >
                  <option value="">— Chọn SKU —</option>
                  {skuOptions.map((s) => (
                    <option key={s.skuId} value={s.skuId}>
                      {s.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Số lượng mẫu *</span>
                <input
                  type="number"
                  min={1}
                  max={20}
                  required
                  value={seedingQty}
                  onChange={(e) => setSeedingQty(e.target.value)}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Hạn nộp Video trả bài</span>
                <input
                  type="datetime-local"
                  value={seedingDueDate}
                  onChange={(e) => setSeedingDueDate(e.target.value)}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Tên người nhận *</span>
                <input
                  type="text"
                  required
                  value={seedingRecipientName}
                  onChange={(e) => setSeedingRecipientName(e.target.value)}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>SĐT người nhận *</span>
                <input
                  type="text"
                  required
                  value={seedingRecipientPhone}
                  onChange={(e) => setSeedingRecipientPhone(e.target.value)}
                  placeholder="0901234567"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>

              <label className="text-xs sm:col-span-2">
                <span className={secondaryCls}>Địa chỉ giao hàng Seeding *</span>
                <input
                  type="text"
                  required
                  value={seedingShippingAddress}
                  onChange={(e) => setSeedingShippingAddress(e.target.value)}
                  placeholder="Số nhà, Đường, Phường/Xã, Quận/Huyện, Tỉnh/TP"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                />
              </label>

              <label className="flex cursor-pointer items-center gap-2 text-xs sm:col-span-2">
                <input
                  type="checkbox"
                  checked={seedingGrantDiamond}
                  onChange={(e) => setSeedingGrantDiamond(e.target.checked)}
                  className="accent-[#B08A4A]"
                />
                <span>
                  Đồng thời nâng đặc quyền <strong>DIAMOND + Ưu tiên AI Try-On</strong> cho KOL (
                  <code>grantDiamondPerk</code>)
                </span>
              </label>
            </div>

            <div className="mt-5 flex justify-end gap-2 border-t border-[#B08A4A]/20 pt-4">
              <button
                type="button"
                onClick={() => setSeedingModalOpen(false)}
                className="rounded-full border border-[#B08A4A]/40 px-4 py-2 text-xs"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={seedingSaving}
                className={`rounded-full px-5 py-2 text-xs font-semibold disabled:opacity-50 ${
                  darkMode ? 'bg-[#EBCF8F] text-[#1C1410]' : 'bg-[#1C1410] text-[#EBCF8F]'
                }`}
              >
                {seedingSaving ? 'Đang tạo đơn...' : 'Tạo Đơn Seeding 0₫'}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {/* MODAL: TIER 2 UPDATE SEEDING DELIVERABLE */}
      {deliverableModalRow ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Cập nhật Link Video trả bài Seeding"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#0D0805]/70 p-4 backdrop-blur-xs"
        >
          <form
            onSubmit={handleSaveDeliverable}
            className={`w-full max-w-md rounded-3xl border p-6 shadow-2xl ${cardCls}`}
          >
            <h3 className="font-editorial text-2xl">
              Cập nhật Video Trả bài ({deliverableModalRow.orderCode || deliverableModalRow.id.slice(0, 8)})
            </h3>
            <div className="mt-4 space-y-3">
              <label className="block text-xs">
                <span className={secondaryCls}>Trạng thái trả bài (deliverableStatus)</span>
                <select
                  value={deliverableStatus}
                  onChange={(e) =>
                    setDeliverableStatus(e.target.value as KolDeliverableStatus)
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                >
                  {Object.values(KolDeliverableStatus).map((st) => (
                    <option key={st} value={st}>
                      {DELIVERABLE_STATUS_LABEL[st]}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block text-xs">
                <span className={secondaryCls}>Link Video / Bài đăng trả bài (TikTok / Reels / FB)</span>
                <input
                  type="url"
                  value={deliverableUrl}
                  onChange={(e) => setDeliverableUrl(e.target.value)}
                  placeholder="https://www.tiktok.com/@kol/video/..."
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>
              <label className="block text-xs">
                <span className={secondaryCls}>Ghi chú kiểm duyệt</span>
                <textarea
                  rows={2}
                  value={deliverableNotes}
                  onChange={(e) => setDeliverableNotes(e.target.value)}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                />
              </label>
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDeliverableModalRow(null)}
                className="rounded-full border border-[#B08A4A]/40 px-4 py-2 text-xs"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={deliverableSaving}
                className="rounded-full bg-[#1E4B32] px-5 py-2 text-xs font-semibold text-white disabled:opacity-50"
              >
                {deliverableSaving ? 'Đang lưu...' : 'Lưu Trả bài'}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {/* MODAL: TIER 3 & 4 CREATE KOL SETTLEMENT (LIVE 10% PIT PREVIEW) */}
      {settlementModalOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Lập Phiếu Quyết Toán KOL"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#0D0805]/70 p-4 backdrop-blur-xs"
        >
          <form
            onSubmit={handleCreateSettlement}
            className={`max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-3xl border p-6 shadow-2xl ${cardCls}`}
          >
            <div className="flex items-start justify-between gap-3 border-b border-[#B08A4A]/20 pb-3">
              <div>
                <p className={`ledger-eyebrow ${goldTextCls}`}>
                  Tầng 3 &amp; 4 · Lập Phiếu Quyết Toán KOL (Tự tính TNCN 10% + VietQR)
                </p>
                <h3 className="font-editorial mt-0.5 text-2xl">
                  Tổng hợp Chi trả Hoa hồng, Cát-xê &amp; Thưởng KPI
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setSettlementModalOpen(false)}
                className="rounded-full border border-[#B08A4A]/40 px-3 py-1 text-xs"
              >
                Đóng
              </button>
            </div>

            <div className="mt-4 grid gap-3 sm:grid-cols-2">
              <label className="text-xs">
                <span className={secondaryCls}>Chọn Đối tác KOL *</span>
                <select
                  required
                  value={settleAffiliateId}
                  onChange={(e) => {
                    setSettleAffiliateId(e.target.value);
                    const found = affiliates.find((a) => a.id === e.target.value);
                    if (found) {
                      setSettleCastingFee(String(found.fixedCastingFeeVnd ?? 0));
                    }
                  }}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                >
                  <option value="">— Chọn KOL —</option>
                  {affiliates.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.code} · {a.displayName} ({a.tierLevel ?? 'MICRO'})
                    </option>
                  ))}
                </select>
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Chiến dịch (tùy chọn)</span>
                <select
                  value={settleCampaignId}
                  onChange={(e) => setSettleCampaignId(e.target.value)}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                >
                  <option value="">— Tổng hợp mọi chiến dịch —</option>
                  {campaigns.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Cát-xê cố định (castingFeeVnd · ₫)</span>
                <input
                  type="number"
                  min={0}
                  value={settleCastingFee}
                  onChange={(e) => setSettleCastingFee(e.target.value)}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Thưởng KPI đạt mốc (kpiBonusVnd · ₫)</span>
                <input
                  type="number"
                  min={0}
                  value={settleKpiBonus}
                  onChange={(e) => setSettleKpiBonus(e.target.value)}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Kỳ đối soát từ</span>
                <input
                  type="date"
                  value={settlePeriodFrom}
                  onChange={(e) => setSettlePeriodFrom(e.target.value)}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={secondaryCls}>Đến ngày</span>
                <input
                  type="date"
                  value={settlePeriodTo}
                  onChange={(e) => setSettlePeriodTo(e.target.value)}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>

              {/* Live 10% PIT Tax Withholding Preview */}
              <div
                data-testid="kol-settlement-pit-preview"
                className={`space-y-1.5 rounded-2xl border p-4 font-mono text-xs sm:col-span-2 ${subCardCls}`}
              >
                <p className={`text-[10.5px] font-bold uppercase tracking-[0.12em] ${goldTextCls}`}>
                  Bảng Tạm Tính Quyết Toán &amp; Thuế TNCN 10% (Ngưỡng ≥ {FORMAT_VND(KOL_PIT_THRESHOLD_VND)})
                </p>
                <div className="flex justify-between">
                  <span>Hoa hồng đã mở khóa (sau 14 ngày không RMA · {unlockedCommissionsForSettleKol.length} đơn):</span>
                  <strong>{FORMAT_VND(unlockedCommissionSumVnd)}</strong>
                </div>
                <div className="flex justify-between">
                  <span>Cát-xê cố định + Thưởng KPI:</span>
                  <strong>{FORMAT_VND(settlementPreview.casting + settlementPreview.kpi)}</strong>
                </div>
                <div className="flex justify-between border-t border-[#B08A4A]/20 pt-1.5">
                  <span>Tổng thu nhập trước thuế (Gross):</span>
                  <strong>{FORMAT_VND(settlementPreview.grossPayoutVnd)}</strong>
                </div>
                <div className="flex justify-between text-rose-500">
                  <span>
                    Khấu trừ Thuế TNCN 10% ({settlementPreview.pitEnabled ? 'Bật' : 'Tắt'}):
                  </span>
                  <strong>-{FORMAT_VND(settlementPreview.pitTaxWithheldVnd)}</strong>
                </div>
                <div className="flex justify-between border-t border-[#B08A4A]/25 pt-1.5 text-sm font-bold text-emerald-500">
                  <span>THỰC NHẬN CHUYỂN KHOẢN (netPayoutVnd):</span>
                  <span>{FORMAT_VND(settlementPreview.netPayoutVnd)}</span>
                </div>
              </div>

              <label className="text-xs sm:col-span-2">
                <span className={secondaryCls}>Ghi chú kỳ quyết toán</span>
                <input
                  type="text"
                  value={settleNote}
                  onChange={(e) => setSettleNote(e.target.value)}
                  placeholder="VD: Quyết toán chiến dịch Thu Đông 2026..."
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                />
              </label>
            </div>

            <div className="mt-5 flex justify-end gap-2 border-t border-[#B08A4A]/20 pt-4">
              <button
                type="button"
                onClick={() => setSettlementModalOpen(false)}
                className="rounded-full border border-[#B08A4A]/40 px-4 py-2 text-xs"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={settleSaving}
                className={`rounded-full px-5 py-2 text-xs font-semibold disabled:opacity-50 ${
                  darkMode ? 'bg-[#EBCF8F] text-[#1C1410]' : 'bg-[#1C1410] text-[#EBCF8F]'
                }`}
              >
                {settleSaving ? 'Đang lập phiếu...' : 'Tạo Phiếu Quyết Toán + VietQR'}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {/* MODAL: TIER 4 MARK SETTLEMENT PAID (VIETQR + DIRECT MINIO UNC UPLOAD + BANK REF) */}
      {markPaidSettlement && canSettlePayouts ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Tất toán phiếu quyết toán KOL kèm ảnh Ủy nhiệm chi"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#0D0805]/70 p-4 backdrop-blur-xs"
        >
          <form
            onSubmit={handleConfirmMarkPaid}
            className={`max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-3xl border p-6 shadow-2xl ${cardCls}`}
          >
            <div className="flex items-start justify-between gap-3 border-b border-[#B08A4A]/20 pb-3">
              <div>
                <p className={`ledger-eyebrow ${goldTextCls}`}>
                  {formatRoleLabelVi(Role.SUPER_ADMIN)} + 2FA · Tất toán PAID &amp; Lưu Chứng từ UNC
                </p>
                <h3 className="font-editorial mt-0.5 text-2xl">
                  Tất toán Phiếu {markPaidSettlement.settlementCode}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setMarkPaidSettlement(null)}
                className="rounded-full border border-[#B08A4A]/40 px-3 py-1 text-xs"
              >
                Đóng
              </button>
            </div>

            {/* Dynamic VietQR Preview */}
            <div className={`mt-4 flex flex-wrap items-center gap-4 rounded-2xl border p-4 ${subCardCls}`}>
              {markPaidSettlement.vietQrImageUrl ? (
                <img
                  src={markPaidSettlement.vietQrImageUrl}
                  alt={`VietQR ${markPaidSettlement.settlementCode}`}
                  className="h-32 w-32 shrink-0 rounded-xl border border-[#B08A4A]/40 bg-white p-1"
                />
              ) : (
                <div className="flex h-32 w-32 shrink-0 items-center justify-center rounded-xl border border-[#B08A4A]/30 text-center text-[10px]">
                  Chưa có VietQR (bổ sung Bank BIN &amp; STK)
                </div>
              )}
              <div className="min-w-0 flex-1 space-y-1 text-xs">
                <p className="font-semibold">
                  {markPaidSettlement.affiliateName || markPaidSettlement.affiliateCode}
                </p>
                <p className="font-mono text-[11px]">
                  NH: {markPaidSettlement.bankName || '—'} ({markPaidSettlement.bankBin || '—'})
                </p>
                <p className="font-mono text-[11px]">
                  STK: {markPaidSettlement.bankAccountNo || '—'} ·{' '}
                  {markPaidSettlement.bankAccountHolder || '—'}
                </p>
                <p className="font-mono text-sm font-bold text-emerald-500">
                  Số tiền chuyển: {FORMAT_VND(markPaidSettlement.netPayoutVnd)}
                </p>
                <p className="font-mono text-[10px] text-rose-500">
                  (Đã khấu trừ TNCN 10%: -{FORMAT_VND(markPaidSettlement.pitTaxWithheldVnd)})
                </p>
              </div>
            </div>

            <div className="mt-4 space-y-3">
              <label className="block text-xs">
                <span className={secondaryCls}>Mã giao dịch ngân hàng (bankRefCode) *</span>
                <input
                  type="text"
                  required
                  value={markPaidBankRef}
                  onChange={(e) => setMarkPaidBankRef(e.target.value)}
                  placeholder="VD: FT261204998877"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>

              {/* Direct MinIO Upload for PAYMENT_ADVICE (UNC) */}
              <div className={`rounded-2xl border p-3.5 text-xs ${subCardCls}`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium">
                    Ảnh Ủy nhiệm chi (UNC · PAYMENT_ADVICE → MinIO) *
                  </span>
                  <label className="cursor-pointer rounded-full bg-[#1C1410] px-3.5 py-1 text-[11px] font-semibold text-[#EBCF8F]">
                    {uploadingUnc ? 'Đang tải UNC...' : '↑ Tải ảnh UNC lên MinIO'}
                    <input
                      type="file"
                      accept="image/webp,image/png,image/jpeg"
                      disabled={uploadingUnc}
                      onChange={(e) => {
                        void handleUploadUncFile(e.target.files?.[0]);
                        e.target.value = '';
                      }}
                      className="hidden"
                    />
                  </label>
                </div>
                <input
                  type="text"
                  required
                  value={markPaidUncUrl}
                  onChange={(e) => setMarkPaidUncUrl(e.target.value)}
                  placeholder="URL ảnh Ủy nhiệm chi (tự điền sau khi tải lên MinIO)"
                  className={`mt-2 w-full rounded-xl border px-3 py-1.5 font-mono text-[11px] ${inputCls}`}
                />
                {markPaidUncUrl ? (
                  <img
                    src={markPaidUncUrl}
                    alt="Xem trước UNC"
                    className="mt-2 max-h-36 rounded-xl border border-[#B08A4A]/35 object-contain"
                  />
                ) : null}
              </div>

              <label className="block text-xs">
                <span className={secondaryCls}>Ghi chú đối soát</span>
                <input
                  type="text"
                  value={markPaidNote}
                  onChange={(e) => setMarkPaidNote(e.target.value)}
                  placeholder="Đã đối soát chứng từ chuyển khoản..."
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                />
              </label>
            </div>

            <div className="mt-5 flex justify-end gap-2 border-t border-[#B08A4A]/20 pt-4">
              <button
                type="button"
                onClick={() => setMarkPaidSettlement(null)}
                className="rounded-full border border-[#B08A4A]/40 px-4 py-2 text-xs"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={markPaidSaving || uploadingUnc}
                className="rounded-full bg-[#1E4B32] px-5 py-2 text-xs font-semibold uppercase tracking-[0.1em] text-white disabled:opacity-50"
              >
                {markPaidSaving ? 'Đang tất toán...' : 'Xác nhận Tất toán PAID'}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {/* MODAL: CONFIRM SUPER_ADMIN + 2FA PAYOUT SETTLEMENT */}
      {payoutModalOpen && canSettlePayouts ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Xác nhận tất toán hoa hồng Affiliate"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#0D0805]/70 p-4 backdrop-blur-xs"
        >
          <form
            onSubmit={handleConfirmPayout}
            className={`w-full max-w-md rounded-3xl border p-6 shadow-2xl ${cardCls}`}
          >
            <p className={`ledger-eyebrow ${goldTextCls}`}>
              {formatRoleLabelVi(Role.SUPER_ADMIN)} + 2FA · Audit Logged Payout
            </p>
            <h3 className="font-editorial mt-1 text-2xl">Xác nhận Tất toán Hoa hồng</h3>
            <p className={`mt-2 text-xs leading-relaxed ${secondaryCls}`}>
              Bạn đang tất toán <strong>{selectedCommissionIds.length} khoản hoa hồng</strong> ở
              trạng thái <code>APPROVED</code> với tổng số tiền chi trả{' '}
              <strong className="font-mono text-emerald-500">
                {FORMAT_VND(selectedPayoutTotalVnd)}
              </strong>
              . Hành động này sẽ ghi sổ <code>audit_logs</code>.
            </p>

            <div className="mt-4 space-y-3">
              <label className="block text-xs">
                <span className={secondaryCls}>Mã lô thanh toán (payoutBatchRef) *</span>
                <input
                  type="text"
                  required
                  value={payoutBatchRef}
                  onChange={(e) => setPayoutBatchRef(e.target.value)}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>
              <label className="block text-xs">
                <span className={secondaryCls}>Ghi chú chuyển khoản / Đối soát</span>
                <textarea
                  rows={2}
                  value={payoutNote}
                  onChange={(e) => setPayoutNote(e.target.value)}
                  placeholder="Số UNC / ghi chú đợt thanh toán..."
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                />
              </label>
            </div>

            <div className="mt-6 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setPayoutModalOpen(false)}
                className="rounded-full border border-[#B08A4A]/40 px-4 py-2 text-xs"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={payoutSaving}
                className="rounded-full bg-[#1E4B32] px-5 py-2 text-xs font-semibold uppercase tracking-[0.12em] text-white disabled:opacity-50"
              >
                {payoutSaving ? 'Đang tất toán...' : 'Xác nhận Tất toán'}
              </button>
            </div>
          </form>
        </div>
      ) : null}
    </div>
  );
}
