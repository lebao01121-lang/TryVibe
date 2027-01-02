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
  type AffiliateCommissionDto,
  type AttributionAnalyticsDto,
  type KolAffiliateDto,
  type KolCommissionTierRule,
  type KolProductKpiContractDto,
  type KolVideoSubmissionDto,
  type KolViewRewardRuleDto,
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
  buildStorefrontLiveUrl,
  extractList,
  getAdminSession,
  hasAdminPermission,
  isSafeExternalHttpUrl,
  type AdminStoredSession,
} from '@/lib/api-client';
import { formatDateTimeVi, formatVnd as FORMAT_VND } from '@/lib/admin-format';
import { usePagination } from '@/hooks/usePagination';
import { AdminModalShell } from '@/components/AdminModalShell';
import { PaginationBar } from '@/components/PaginationBar';
import { emitPortalToast } from '../PortalToastBanner';
import { KolKpiContractsPanel } from './affiliates/KolKpiContractsPanel';
import { KolPortalTokenDrawer } from './affiliates/KolPortalTokenDrawer';
import { KolVideoViewRewardsPanel } from './affiliates/KolVideoViewRewardsPanel';
import { computeUnsettledKolBonuses } from './affiliates/kol-affiliate-helpers';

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

type AffSection =
  | 'analytics'
  | 'directory'
  | 'kpi-contracts'
  | 'video-views'
  | 'seedings'
  | 'settlements'
  | 'commissions';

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
  viewBonusVnd?: number;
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
  [KolTierLevel.NANO]: 'Tầng 1 · Nhỏ (< 10K theo dõi)',
  [KolTierLevel.MICRO]: 'Tầng 2 · Trung bình (10K–100K)',
  [KolTierLevel.MACRO]: 'Tầng 3 · Lớn (100K–500K)',
  [KolTierLevel.AMBASSADOR]: 'Tầng 4 · Đại sứ thương hiệu',
};

const DELIVERABLE_STATUS_LABEL: Record<KolDeliverableStatus, string> = {
  [KolDeliverableStatus.SENT_SAMPLE]: 'Đã gửi mẫu',
  [KolDeliverableStatus.CONTENT_POSTED]: 'Đã đăng bài',
  [KolDeliverableStatus.OVERDUE]: 'Quá hạn trả bài',
};

const SETTLEMENT_STATUS_LABEL: Record<KolSettlementStatus, string> = {
  [KolSettlementStatus.DRAFT]: 'Bản nháp',
  [KolSettlementStatus.APPROVED]: 'Đã duyệt chi',
  [KolSettlementStatus.PAID]: 'Đã chi trả',
};

const AFF_STATUS_LABEL: Record<string, string> = {
  ACTIVE: 'Đang chạy',
  PENDING: 'Chờ duyệt',
  PAUSED: 'Tạm dừng',
  SUSPENDED: 'Tạm ngưng',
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

const CHANNEL_LABEL: Record<AffiliateChannelType, string> = {
  [AffiliateChannelType.TIKTOK]: 'TikTok',
  [AffiliateChannelType.INSTAGRAM]: 'Instagram',
  [AffiliateChannelType.YOUTUBE]: 'YouTube',
  [AffiliateChannelType.FACEBOOK]: 'Facebook',
  [AffiliateChannelType.CUSTOMER_REFERRAL]: 'Khách giới thiệu',
};

const COMMISSION_STATUS_LABEL: Record<AffiliateCommissionStatus, string> = {
  [AffiliateCommissionStatus.PENDING]: 'Chờ đối soát 14 ngày',
  [AffiliateCommissionStatus.APPROVED]: 'Đủ điều kiện chi trả',
  [AffiliateCommissionStatus.PAID]: 'Đã chi trả',
  [AffiliateCommissionStatus.CLAWBACK_RMA]: 'Thu hồi do hoàn trả',
  [AffiliateCommissionStatus.CANCELLED]: 'Đơn đã hủy',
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

const DONUT_PALETTE = ['#111111', '#15803D', '#2563EB', '#B45309', '#C81E1E', '#6D28D9'];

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
      hasAdminPermission(roles, Permission.MARKETING_CAMPAIGN_MANAGE),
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

  const [section, setSection] = useState<AffSection>('directory');
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [affiliates, setAffiliates] = useState<KolAffiliateDto[]>([]);
  const [commissions, setCommissions] = useState<AffiliateCommissionDto[]>([]);
  const [analytics, setAnalytics] = useState<AttributionAnalyticsDto | null>(null);
  const [campaigns, setCampaigns] = useState<CampaignSelectItem[]>([]);
  const [products, setProducts] = useState<ProductSpuDto[]>([]);
  const [skuOptions, setSkuOptions] = useState<SkuOptionItem[]>([]);
  const [seedings, setSeedings] = useState<KolSeedingRowView[]>([]);
  const [settlements, setSettlements] = useState<KolSettlementRowView[]>([]);
  const [kpiContracts, setKpiContracts] = useState<KolProductKpiContractDto[]>([]);
  const [viewRules, setViewRules] = useState<KolViewRewardRuleDto[]>([]);
  const [kolVideos, setKolVideos] = useState<KolVideoSubmissionDto[]>([]);
  const [portalTokenAffiliate, setPortalTokenAffiliate] =
    useState<KolAffiliateDto | null>(null);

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
    const [
      affRes,
      commRes,
      attrRes,
      campRes,
      prodRes,
      seedRes,
      settleRes,
      kpiRes,
      rulesRes,
      videosRes,
    ] = await Promise.all([
      adminFetch<unknown>('/api/v1/admin/affiliates'),
      adminFetch<unknown>(`/api/v1/admin/affiliates/commissions${qs}`),
      adminFetch<AttributionAnalyticsDto>('/api/v1/admin/analytics/attribution'),
      adminFetch<unknown>('/api/v1/admin/campaigns?limit=100'),
      adminFetch<unknown>('/api/v1/admin/products?limit=200&pageSize=200'),
      adminFetch<unknown>('/api/v1/admin/affiliates/seedings?limit=200'),
      adminFetch<unknown>('/api/v1/admin/affiliates/settlements?limit=200'),
      adminFetch<unknown>('/api/v1/admin/kol-kpi-contracts?limit=200'),
      adminFetch<unknown>('/api/v1/admin/kol-view-rules?limit=100'),
      adminFetch<unknown>('/api/v1/admin/kol-videos?limit=200'),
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
      setProducts(prods);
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

    if (kpiRes.ok) {
      setKpiContracts(
        extractList<KolProductKpiContractDto>(kpiRes.data, ['items', 'contracts', 'list']),
      );
    }

    if (rulesRes.ok) {
      setViewRules(
        extractList<KolViewRewardRuleDto>(rulesRes.data, ['items', 'rules', 'list']),
      );
    }

    if (videosRes.ok) {
      setKolVideos(
        extractList<KolVideoSubmissionDto>(videosRes.data, ['items', 'videos', 'list']),
      );
    }

    setLoading(false);
  }, [commAffiliateFilter, commStatusFilter, utmKolCode]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const generatedUtmUrl = useMemo(() => {
    const cleanPath = utmPath.startsWith('/') ? utmPath : `/${utmPath}`;
    const base = buildStorefrontLiveUrl(cleanPath);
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
          `${buildStorefrontLiveUrl('/bo-suu-tap')}?ref=${assignModalAff.code}`,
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
  const unsettledKolBonuses = useMemo(
    () =>
      computeUnsettledKolBonuses({
        affiliateId: settleAffiliateId,
        campaignId: settleCampaignId || null,
        kpiContracts,
        videos: kolVideos,
      }),
    [settleAffiliateId, settleCampaignId, kpiContracts, kolVideos],
  );
  const settlementPreview = useMemo(() => {
    const casting = Math.max(0, Math.round(Number(settleCastingFee || 0)));
    const hasExplicitKpiOverride = settleKpiBonus.trim() !== '';
    const kpi = hasExplicitKpiOverride
      ? Math.max(0, Math.round(Number(settleKpiBonus || 0)))
      : unsettledKolBonuses.unsettledKpiBonusVnd;
    const viewBonus = unsettledKolBonuses.unsettledViewBonusVnd;
    const gross = unlockedCommissionSumVnd + casting + kpi + viewBonus;
    const pitEnabled = selectedSettleAffiliate?.pitWithholdingEnabled !== false;
    return {
      ...calculateKolPitWithholdingVnd(gross, pitEnabled),
      pitEnabled,
      casting,
      kpi,
      viewBonus,
    };
  }, [
    unlockedCommissionSumVnd,
    settleCastingFee,
    settleKpiBonus,
    unsettledKolBonuses,
    selectedSettleAffiliate,
  ]);

  const openCreateSettlementModal = () => {
    const firstAff = affiliates[0] ?? null;
    setSettleAffiliateId(firstAff?.id ?? '');
    setSettleCampaignId('');
    setSettlePeriodFrom('');
    setSettlePeriodTo('');
    setSettleCastingFee(String(firstAff?.fixedCastingFeeVnd ?? 0));
    setSettleKpiBonus('');
    setSettleNote('');
    setSettlementModalOpen(true);
  };

  const handleCreateSettlement = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canManageAffiliates || !settleAffiliateId) return;
    setSettleSaving(true);
    const hasExplicitKpiOverride = settleKpiBonus.trim() !== '';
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
          kpiBonusVnd: hasExplicitKpiOverride
            ? Math.max(0, Math.round(Number(settleKpiBonus || 0)))
            : undefined,
          autoCalculateKpiBonus: true,
          autoIncludeViewBonus: true,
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
        title: 'ĐÃ TẢI LÊN ẢNH ỦY NHIỆM CHI',
        message: `Đã lưu chứng từ ${file.name} vào kho lưu trữ chứng từ.`,
      });
    } else {
      notify({
        kind: 'error',
        title: 'TẢI ẢNH CHỨNG TỪ THẤT BẠI',
        message: res.error?.message || 'Không thể tải ảnh Ủy nhiệm chi lên kho lưu trữ.',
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
        message: 'Cần nhập Mã giao dịch ngân hàng và tải lên ảnh Ủy nhiệm chi.',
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
        title: 'ĐÃ TẤT TOÁN PHIẾU KOL',
        message: `Phiếu ${markPaidSettlement.settlementCode} đã tất toán với mã giao dịch ${markPaidBankRef.trim()}.`,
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
        title: 'ĐÃ TẤT TOÁN HOA HỒNG KOL',
        message: `Đã tất toán ${selectedCommissionIds.length} khoản hoa hồng (${FORMAT_VND(selectedPayoutTotalVnd)}).`,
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

  const [affSearch, setAffSearch] = useState('');
  const [affStatusFilter, setAffStatusFilter] = useState<
    'ALL' | 'PENDING' | 'ACTIVE' | 'SUSPENDED'
  >('ALL');
  const [approvingAffId, setApprovingAffId] = useState<string | null>(null);

  const isAffiliatePendingReview = (status: string): boolean =>
    status === 'PENDING' || status === AffiliateStatus.PAUSED;

  const handleQuickApproveAffiliate = async (aff: KolAffiliateDto) => {
    if (!canManageAffiliates) return;
    setApprovingAffId(aff.id);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/affiliates/${encodeURIComponent(aff.id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ status: AffiliateStatus.ACTIVE }),
      },
    );
    setApprovingAffId(null);
    if (res.ok) {
      notify({
        kind: 'success',
        title: 'ĐÃ DUYỆT HỒ SƠ KOL',
        message: `Đối tác ${aff.displayName} (${aff.code}) đã chuyển sang trạng thái Đang chạy.`,
      });
      await loadAll();
      onRefreshOverview?.();
    } else {
      notify({
        kind: 'error',
        title: 'DUYỆT KOL THẤT BẠI',
        message: res.error?.message || 'Không thể phê duyệt đối tác KOL.',
      });
    }
  };

  const filteredAffiliates = useMemo(() => {
    const q = affSearch.trim().toLowerCase();
    return affiliates.filter((a) => {
      if (affStatusFilter === 'PENDING' && !isAffiliatePendingReview(a.status)) {
        return false;
      }
      if (
        affStatusFilter !== 'ALL' &&
        affStatusFilter !== 'PENDING' &&
        a.status !== affStatusFilter
      ) {
        return false;
      }
      if (!q) return true;
      const hay = [
        a.code,
        a.displayName,
        a.email ?? '',
        a.phone ?? '',
        a.socialHandle ?? '',
        a.linkedVoucherCode ?? '',
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [affiliates, affSearch, affStatusFilter]);

  const affiliatesPag = usePagination(filteredAffiliates, {
    defaultPageSize: 15,
    resetDeps: [section, affSearch, affStatusFilter],
  });
  const [utmDrawerOpen, setUtmDrawerOpen] = useState(false);

  const affiliateByIdMap = useMemo(() => {
    const map = new Map<string, { code: string; displayName: string }>();
    for (const a of affiliates) {
      map.set(a.id, { code: a.code, displayName: a.displayName });
    }
    return map;
  }, [affiliates]);

  const resolveKolFriendlyLabel = (
    affiliateId: string | null | undefined,
    affiliateCode?: string | null,
    affiliateName?: string | null,
  ): string => {
    const lookup = affiliateId ? affiliateByIdMap.get(affiliateId) : undefined;
    const code = affiliateCode || lookup?.code || '';
    const name = affiliateName || lookup?.displayName || '';
    if (code && name) return `${code} · ${name}`;
    return name || code || 'Đối tác KOL';
  };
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
  const cardCls = 'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text)]';
  const subCardCls = 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]';
  const mutedCls = 'text-[var(--adm-text-muted)]';
  const secondaryCls = 'text-[var(--adm-text-muted)]';
  const goldTextCls = 'text-[var(--adm-text)]';
  const inputCls = 'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text)] placeholder:text-[var(--adm-text-muted)] focus:border-[var(--adm-text)]';
  const tableHeadCls = 'border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]';

  const commBadgeCls = (st: AffiliateCommissionStatus): string => {
    switch (st) {
      case AffiliateCommissionStatus.PAID:
        return 'border-emerald-500/45 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300';
      case AffiliateCommissionStatus.APPROVED:
        return 'border-blue-500/45 bg-blue-500/15 text-blue-700 dark:text-blue-300';
      case AffiliateCommissionStatus.PENDING:
        return 'border-amber-500/40 bg-amber-500/15 text-amber-800 dark:text-amber-300';
      case AffiliateCommissionStatus.CLAWBACK_RMA:
        return 'border-rose-500/45 bg-rose-500/15 text-rose-700 dark:text-rose-300';
      default:
        return 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]';
    }
  };

  return (
    <div data-testid="affiliate-referral-tab" className="space-y-4">
      {/* Compact ~56px 1-Line Header + Inline KPIs + Sub-tabs */}
      <section className={`rounded-2xl border px-4 py-3 ${cardCls}`}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2.5">
            <h2 className="text-lg font-semibold tracking-tight">
              Đối tác KOL, Liên kết tiếp thị &amp; Quyết toán hoa hồng
            </h2>
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              <span className={`whitespace-nowrap rounded-full border px-2.5 py-0.5 font-medium tabular-nums ${subCardCls}`}>
                Doanh thu KOL:{' '}
                <strong>
                  <AnimatedTelemetryNumber
                    value={analytics?.totalAttributedRevenueVnd ?? 0}
                    format="vnd"
                  />
                </strong>
              </span>
              <span className={`whitespace-nowrap rounded-full border px-2.5 py-0.5 font-medium tabular-nums ${subCardCls}`}>
                Hoa hồng:{' '}
                <strong>
                  <AnimatedTelemetryNumber
                    value={analytics?.totalCommissionVnd ?? 0}
                    format="vnd"
                  />
                </strong>
              </span>
              <span className="whitespace-nowrap rounded-full border border-emerald-500/35 bg-emerald-500/12 px-2.5 py-0.5 font-medium text-emerald-700 tabular-nums dark:text-emerald-300">
                Hiệu quả:{' '}
                <strong>
                  {typeof analytics?.blendedRoas === 'number'
                    ? `${analytics.blendedRoas.toFixed(2)}x`
                    : '—'}
                </strong>
              </span>
              <span className={`whitespace-nowrap rounded-full border px-2.5 py-0.5 font-medium tabular-nums ${subCardCls}`}>
                Đối tác: <strong>{affiliates.length}</strong>
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="kol-open-utm-drawer-btn"
              onClick={() => setUtmDrawerOpen(true)}
              className="rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-1.5 text-xs font-semibold text-[var(--adm-text)] transition hover:border-[var(--adm-text)]"
            >
              Tạo đường dẫn giới thiệu
            </button>
            <button
              type="button"
              onClick={() => void loadAll()}
              disabled={loading}
              className="rounded-lg border border-[var(--adm-border-strong)] px-3 py-1.5 text-xs font-medium disabled:opacity-50"
            >
              {loading ? 'Đang tải...' : 'Làm mới'}
            </button>
            {canManageAffiliates ? (
              <button
                type="button"
                data-testid="affiliate-create-btn"
                onClick={openCreateAffiliate}
                className="rounded-lg bg-[var(--adm-text)] px-4 py-1.5 text-xs font-semibold text-[var(--adm-surface)] transition hover:opacity-90"
              >
                + Thêm đối tác KOL
              </button>
            ) : null}
          </div>
        </div>

        {errorMsg ? (
          <div
            role="alert"
            className="mt-3 rounded-xl border border-rose-500/35 bg-rose-500/15 px-3.5 py-2 text-xs text-rose-700 dark:text-rose-300"
          >
            {errorMsg}
          </div>
        ) : null}

        <div className="mt-3 flex flex-wrap gap-2 border-t border-[var(--adm-border)] pt-3">
          {(
            [
              ['directory', `Danh bạ KOL (${affiliates.length})`],
              ['kpi-contracts', `Hợp đồng KPI Sản lượng (${kpiContracts.length})`],
              ['video-views', `Video & Thưởng View (${kolVideos.length})`],
              ['seedings', `Đơn tặng mẫu 0₫ (${seedings.length})`],
              ['settlements', `Quyết toán VietQR (${settlements.length})`],
              ['commissions', `Sổ hoa hồng (${commissions.length})`],
              ['analytics', 'Phân tích hiệu quả'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              data-testid={`aff-subtab-${key}`}
              onClick={() => setSection(key)}
              className={`rounded-lg px-3.5 py-1.5 text-xs font-medium transition-colors ${
                section === key
                  ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                  : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </section>

      {/* SECTION 1: ROAS / CAC & ATTRIBUTION ANALYTICS */}
      {section === 'analytics' ? (
        <div className="grid gap-5 lg:grid-cols-2">
          {/* Donut + Channel Breakdown */}
          <section className={`rounded-2xl border p-5 ${cardCls}`}>
            <h3 className="text-base font-semibold">
              Tỷ trọng doanh thu theo nguồn tiếp thị
            </h3>

            {sourceDonutSegments.length > 0 ? (
              <div className="mt-4">
                <LiveDonutBreakdownChart
                  segments={sourceDonutSegments}
                  centerLabel="DOANH THU"
                  centerUnit="₫"
                  totalOverride={analytics?.totalAttributedRevenueVnd ?? 0}
                  isDark={darkMode}
                />
              </div>
            ) : (
              <p className={`py-8 text-center text-xs ${mutedCls}`}>
                Chưa có dữ liệu đơn hàng từ liên kết tiếp thị trong kỳ.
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
                        {FORMAT_VND(row.netRevenueVnd)} · Hiệu quả{' '}
                        {typeof row.roas === 'number' ? `${row.roas.toFixed(2)}x` : '—'}
                      </span>
                    </div>
                    <div className="mt-1.5">
                      <LiveStreamProgressBar
                        percent={share}
                        tone="gold"
                        height="xs"
                        isDark={darkMode}
                        label={`${row.clicks} lượt nhấp · ${row.orders} đơn`}
                        rightText={`${share}%`}
                      />
                    </div>
                  </div>
                );
              })}
              {bySourcePag.totalItems > 0 ? (
                <div className="overflow-hidden rounded-2xl border border-[var(--adm-border)]">
                  <PaginationBar
                    page={bySourcePag.page}
                    pageSize={bySourcePag.pageSize}
                    totalItems={bySourcePag.totalItems}
                    onPageChange={bySourcePag.setPage}
                    onPageSizeChange={bySourcePag.setPageSize}
                    pageSizeOptions={bySourcePag.pageSizeOptions}
                    itemLabel="nguồn tiếp thị"
                    compact
                  />
                </div>
              ) : null}
            </div>
          </section>

          {/* Top Campaigns & Top KOLs */}
          <section className={`space-y-5 rounded-2xl border p-5 ${cardCls}`}>
            <div>
              <h3 className="text-base font-semibold">Hiệu suất theo đối tác KOL</h3>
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
                            {kol.clicks} lượt nhấp · {kol.orders} đơn · Hoa hồng{' '}
                            {FORMAT_VND(kol.commissionVnd)}
                          </p>
                        </div>
                        <div className="shrink-0 text-right font-mono tabular-nums">
                          <p className={`whitespace-nowrap font-semibold ${goldTextCls}`}>
                            {FORMAT_VND(kol.netRevenueVnd)}
                          </p>
                          <p className="whitespace-nowrap text-[10px] text-emerald-600 dark:text-emerald-300">
                            Hiệu quả {typeof kol.roas === 'number' ? `${kol.roas.toFixed(2)}x` : '—'}
                          </p>
                        </div>
                      </div>
                    ))}
                    <div className="overflow-hidden rounded-2xl border border-[var(--adm-border)]">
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

            <div className="border-t border-[var(--adm-border)] pt-4">
              <h3 className="text-base font-semibold">Chiến dịch tiếp thị hiệu quả nhất</h3>
              <div className="mt-3 space-y-2">
                {byCampaignList.length === 0 ? (
                  <p className={`py-4 text-xs ${mutedCls}`}>
                    Chưa có chiến dịch tiếp thị nào ghi nhận lượt truy cập/đơn hàng.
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
                    <div className="overflow-hidden rounded-2xl border border-[var(--adm-border)]">
                      <PaginationBar
                        page={byCampaignPag.page}
                        pageSize={byCampaignPag.pageSize}
                        totalItems={byCampaignPag.totalItems}
                        onPageChange={byCampaignPag.setPage}
                        onPageSizeChange={byCampaignPag.setPageSize}
                        pageSizeOptions={byCampaignPag.pageSizeOptions}
                        itemLabel="chiến dịch"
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

      {/* SECTION 2 (LIST-FIRST): KOL DIRECTORY & UTM LINK GENERATOR */}
      {section === 'directory' ? (
        <div className="space-y-4">
          {/* Tier 1 Result Banner: Tracking Link + Personal KOL Voucher */}
          {lastAssignResult ? (
            <section
              data-testid="kol-assign-campaign-result"
              className={`rounded-2xl border border-emerald-500/50 p-4 ${subCardCls}`}
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <p className="text-[11px] font-bold text-emerald-700 dark:text-emerald-300">
                    ✓ Đã gán chiến dịch · Liên kết giới thiệu &amp; mã ưu đãi riêng
                  </p>
                  <h4 className="mt-0.5 text-base font-semibold">
                    {lastAssignResult.affiliateName} ({lastAssignResult.affiliateCode}) →{' '}
                    {lastAssignResult.campaignName}
                  </h4>
                </div>
                <button
                  type="button"
                  onClick={() => setLastAssignResult(null)}
                  className="rounded-lg border border-[var(--adm-border-strong)] px-3 py-1 text-[11px]"
                >
                  Đóng
                </button>
              </div>
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                <div className="flex items-center justify-between gap-2 rounded-2xl border border-[var(--adm-border)] p-3">
                  <div className="min-w-0">
                    <p className={`text-[10px] font-semibold ${mutedCls}`}>Đường dẫn giới thiệu</p>
                    <code className="block truncate font-mono text-xs" title={lastAssignResult.trackingUrl}>
                      {lastAssignResult.trackingUrl}
                    </code>
                  </div>
                  <button
                    type="button"
                    onClick={async () => {
                      await navigator.clipboard.writeText(lastAssignResult.trackingUrl).catch(() => undefined);
                      notify({ kind: 'success', title: 'ĐÃ SAO CHÉP LIÊN KẾT', message: lastAssignResult.trackingUrl });
                    }}
                    className="shrink-0 rounded-lg bg-[var(--adm-text)] px-3 py-1 text-[11px] font-semibold text-[var(--adm-surface)]"
                  >
                    Sao chép liên kết
                  </button>
                </div>
                <div className="flex items-center justify-between gap-2 rounded-2xl border border-[var(--adm-border)] p-3">
                  <div className="min-w-0">
                    <p className={`text-[10px] font-semibold ${mutedCls}`}>Mã ưu đãi riêng KOL</p>
                    <code className="block font-mono text-sm font-bold text-[var(--adm-text)]">
                      {lastAssignResult.voucherCode || '—'}
                    </code>
                  </div>
                  {lastAssignResult.voucherCode ? (
                    <button
                      type="button"
                      onClick={async () => {
                        await navigator.clipboard.writeText(lastAssignResult.voucherCode!).catch(() => undefined);
                        notify({ kind: 'success', title: 'ĐÃ SAO CHÉP MÃ ƯU ĐÃI', message: lastAssignResult.voucherCode! });
                      }}
                      className="shrink-0 rounded-lg bg-[var(--adm-text)] px-3 py-1 text-[11px] font-semibold text-[var(--adm-surface)]"
                    >
                      Sao chép mã
                    </button>
                  ) : null}
                </div>
              </div>
            </section>
          ) : null}

          {/* KOL Directory Table (FIRST!) */}
          <section className={`overflow-hidden rounded-2xl border ${cardCls}`}>
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--adm-border)] px-4 py-3">
              <h3 className="text-base font-semibold">
                Danh bạ hồ sơ KOL &amp; đặc quyền ({filteredAffiliates.length}/{affiliates.length})
              </h3>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="search"
                  data-testid="kol-directory-search-input"
                  value={affSearch}
                  onChange={(e) => setAffSearch(e.target.value)}
                  placeholder="Tìm mã KOL, tên, email, SĐT..."
                  className={`w-56 rounded-lg border px-3 py-1.5 text-xs outline-none ${inputCls}`}
                />
                <div className="inline-flex flex-wrap gap-1">
                  {(
                    [
                      ['ALL', 'Tất cả'],
                      ['PENDING', 'Chờ duyệt'],
                      ['ACTIVE', 'Đang chạy'],
                      ['SUSPENDED', 'Tạm ngưng'],
                    ] as const
                  ).map(([st, lbl]) => (
                    <button
                      key={st}
                      type="button"
                      data-testid={`kol-status-filter-${st}`}
                      onClick={() => setAffStatusFilter(st)}
                      className={`rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                        affStatusFilter === st
                          ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                          : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                      }`}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
              </div>
            </div>
            <div className="overflow-x-auto w-full">
              <table className="w-full text-left text-xs">
                <thead className={`text-[10px] uppercase tracking-[0.14em] ${tableHeadCls}`}>
                  <tr>
                    <th className="px-4 py-3">Mã &amp; Đối tác KOL</th>
                    <th className="whitespace-nowrap px-3 py-3">Cấp độ &amp; Kênh</th>
                    <th className="whitespace-nowrap px-3 py-3 text-right">Hoa hồng &amp; Cát-xê</th>
                    <th className="whitespace-nowrap px-3 py-3 text-right">Đơn / Doanh thu</th>
                    <th className="whitespace-nowrap px-3 py-3">Trạng thái &amp; VIP</th>
                    <th className="whitespace-nowrap px-4 py-3 text-right">Thao tác</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--adm-border)]">
                  {filteredAffiliates.length === 0 ? (
                    <tr>
                      <td colSpan={6} className={`px-6 py-8 text-center text-xs ${mutedCls}`}>
                        Chưa có đối tác KOL nào. Nhấn &ldquo;+ Thêm đối tác KOL&rdquo; để đăng ký.
                      </td>
                    </tr>
                  ) : (
                    affiliatesPag.paginatedItems.map((aff) => (
                      <tr key={aff.id} className="hover:bg-[var(--adm-surface-subtle)]">
                        <td className="px-4 py-3 align-top">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="inline-block whitespace-nowrap rounded-md bg-[var(--adm-text)] px-2 py-0.5 font-mono text-[11px] font-bold text-[var(--adm-surface)]">
                              {aff.code}
                            </span>
                            {aff.linkedVoucherCode ? (
                              <span className="whitespace-nowrap rounded bg-[var(--adm-surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--adm-text)]">
                                Mã: {aff.linkedVoucherCode}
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
                        <td className="whitespace-nowrap px-3 py-3 align-top">
                          <span className="inline-block rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2.5 py-0.5 text-[10.5px] font-semibold">
                            {TIER_LABEL[aff.tierLevel ?? KolTierLevel.MICRO] ?? aff.tierLevel}
                          </span>
                          <p className={`mt-1 text-[10.5px] ${mutedCls}`}>
                            {CHANNEL_LABEL[aff.channelType] ?? aff.channelType}
                            {aff.socialHandle ? ` · ${aff.socialHandle}` : ''}
                          </p>
                        </td>
                        <td className="adm-tabular whitespace-nowrap px-3 py-3 text-right align-top font-mono tabular-nums">
                          <p className="font-bold">{(aff.commissionRateBps / 100).toFixed(2)}%</p>
                          <p className={`text-[10.5px] ${mutedCls}`}>
                            Cát-xê: {FORMAT_VND(aff.fixedCastingFeeVnd ?? 0)}
                          </p>
                          {aff.pitWithholdingEnabled !== false ? (
                            <p className="text-[9.5px] text-amber-700 dark:text-amber-300">
                              Thuế TNCN 10% (≥2Tr)
                            </p>
                          ) : null}
                        </td>
                        <td className="adm-tabular whitespace-nowrap px-3 py-3 text-right align-top font-mono tabular-nums">
                          <p className="font-semibold">
                            {FORMAT_VND(aff.totalNetRevenueVnd ?? 0)}
                          </p>
                          <p className={`text-[10.5px] ${mutedCls}`}>
                            {aff.totalOrders ?? 0} đơn · {aff.totalClicks ?? 0} lượt nhấp
                          </p>
                        </td>
                        <td className="whitespace-nowrap px-3 py-3 align-top">
                          <span
                            className={`inline-block rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold ${
                              aff.status === AffiliateStatus.ACTIVE
                                ? 'border-emerald-500/40 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                                : isAffiliatePendingReview(aff.status)
                                  ? 'border-amber-500/40 bg-amber-500/15 text-amber-800 dark:text-amber-300'
                                  : 'border-rose-500/35 bg-rose-500/15 text-rose-700 dark:text-rose-300'
                            }`}
                          >
                            {AFF_STATUS_LABEL[aff.status] ?? aff.status}
                          </span>
                          {aff.diamondPerkGranted ? (
                            <p className="mt-1 text-[10px] font-bold text-blue-600 dark:text-blue-300">
                              Hạng Kim Cương + Ưu tiên thử đồ AI
                            </p>
                          ) : null}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 text-right align-top">
                          <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                            {canManageAffiliates ? (
                              <>
                                {isAffiliatePendingReview(aff.status) ? (
                                  <button
                                    type="button"
                                    data-testid={`kol-approve-btn-${aff.code}`}
                                    disabled={approvingAffId === aff.id}
                                    onClick={() =>
                                      void handleQuickApproveAffiliate(aff)
                                    }
                                    className="whitespace-nowrap rounded-lg bg-emerald-700 px-2.5 py-1 text-[10.5px] font-semibold text-white hover:opacity-90 disabled:opacity-50"
                                  >
                                    {approvingAffId === aff.id
                                      ? '...'
                                      : '✓ Duyệt KOL'}
                                  </button>
                                ) : null}
                                <button
                                  type="button"
                                  data-testid={`kol-portal-link-btn-${aff.code}`}
                                  onClick={() => setPortalTokenAffiliate(aff)}
                                  className="whitespace-nowrap rounded-lg border border-emerald-500/45 bg-emerald-500/12 px-2.5 py-1 text-[10.5px] font-semibold text-emerald-700 dark:text-emerald-300"
                                >
                                  Cấp link Cổng KOL
                                </button>
                                <button
                                  type="button"
                                  data-testid={`kol-assign-campaign-btn-${aff.code}`}
                                  onClick={() => openAssignCampaignModal(aff)}
                                  className="whitespace-nowrap rounded-lg bg-[var(--adm-text)] px-2.5 py-1 text-[10.5px] font-semibold text-[var(--adm-surface)]"
                                >
                                  Gán chiến dịch
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setUtmKolCode(aff.code);
                                    setUtmDrawerOpen(true);
                                  }}
                                  className="whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] px-2.5 py-1 text-[10.5px]"
                                >
                                  Tạo đường dẫn giới thiệu
                                </button>
                                <button
                                  type="button"
                                  onClick={() => openCreateSeedingModal(aff)}
                                  className="whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] px-2.5 py-1 text-[10.5px]"
                                >
                                  Tặng mẫu 0₫
                                </button>
                                <button
                                  type="button"
                                  data-testid={`kol-vip-perk-btn-${aff.code}`}
                                  disabled={vipPerkBusyId === aff.id}
                                  onClick={() => void handleGrantDiamondVipPerk(aff)}
                                  className="whitespace-nowrap rounded-lg border border-blue-500/40 bg-blue-500/15 px-2.5 py-1 text-[10.5px] font-medium text-blue-700 disabled:opacity-45 dark:text-blue-300"
                                >
                                  {vipPerkBusyId === aff.id ? '...' : 'Đặc quyền VIP'}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => openEditAffiliate(aff)}
                                  className="whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] px-2.5 py-1 text-[10.5px]"
                                >
                                  Sửa
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                onClick={() => {
                                  setUtmKolCode(aff.code);
                                  setUtmDrawerOpen(true);
                                }}
                                className="whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] px-3 py-1 text-[10.5px]"
                              >
                                Tạo đường dẫn giới thiệu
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

      {/* SECTION 2B: STAGE 2 — KOL PRODUCT VOLUME KPI CONTRACTS & 14-DAY ESCROW */}
      {section === 'kpi-contracts' ? (
        <KolKpiContractsPanel
          contracts={kpiContracts}
          affiliates={affiliates}
          products={products}
          campaigns={campaigns}
          canManage={canManageAffiliates}
          darkMode={darkMode}
          loading={loading}
          onRefresh={loadAll}
          onNotify={notify}
        />
      ) : null}

      {/* SECTION 2C: STAGE 3 — KOL VIDEO VIEW / HASHTAG REWARDS & ANTI-VIEW-BOT */}
      {section === 'video-views' ? (
        <KolVideoViewRewardsPanel
          videos={kolVideos}
          rules={viewRules}
          affiliates={affiliates}
          products={products}
          campaigns={campaigns}
          canManage={canManageAffiliates}
          canApprovePayout={canSettlePayouts}
          darkMode={darkMode}
          loading={loading}
          onRefresh={loadAll}
          onNotify={notify}
        />
      ) : null}

      {/* Slide-Over Drawer: KOL Magic-Link Partner Portal Tokens */}
      <KolPortalTokenDrawer
        affiliate={portalTokenAffiliate}
        darkMode={darkMode}
        canManage={canManageAffiliates}
        onClose={() => setPortalTokenAffiliate(null)}
        onNotify={notify}
      />

      {/* Slide-Over Drawer: KOL Referral / UTM Link Generator */}
      <AdminModalShell
        open={utmDrawerOpen}
        darkMode={darkMode}
        layout="drawer"
        maxWidthClassName="max-w-xl"
        eyebrow=""
        ariaLabel="Công cụ tạo đường dẫn tiếp thị cho KOL"
        title="Tạo đường dẫn giới thiệu cho KOL"
        headerExtra={
          <p className={`mt-0.5 text-xs ${mutedCls}`}>
            Chọn đối tác KOL, kênh đăng bài và trang sản phẩm đích để sao chép liên kết theo dõi doanh thu tự động.
          </p>
        }
        onClose={() => setUtmDrawerOpen(false)}
        cancelLabel="Đóng"
      >
        <div className="flex-1 space-y-4 overflow-y-auto px-6 py-5 text-xs">
          <div className="grid gap-3.5 sm:grid-cols-2">
            <label className="block sm:col-span-2">
              <span className={`mb-1 block font-semibold ${mutedCls}`}>
                Đối tác KOL nhận ghi nhận doanh thu
              </span>
              <select
                value={utmKolCode}
                onChange={(e) => setUtmKolCode(e.target.value)}
                className={`w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
              >
                <option value="">— Không gắn mã KOL riêng —</option>
                {affiliates.map((a) => (
                  <option key={a.id} value={a.code}>
                    {a.code} · {a.displayName}
                  </option>
                ))}
              </select>
            </label>

            <label className="block">
              <span className={`mb-1 block font-semibold ${mutedCls}`}>
                Nguồn kênh đăng
              </span>
              <input
                type="text"
                value={utmSource}
                onChange={(e) => setUtmSource(e.target.value)}
                placeholder="tiktok"
                className={`w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
              />
            </label>

            <label className="block">
              <span className={`mb-1 block font-semibold ${mutedCls}`}>
                Hình thức tiếp thị
              </span>
              <input
                type="text"
                value={utmMedium}
                onChange={(e) => setUtmMedium(e.target.value)}
                placeholder="kol"
                className={`w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
              />
            </label>

            <label className="block">
              <span className={`mb-1 block font-semibold ${mutedCls}`}>
                Mã chiến dịch
              </span>
              <input
                type="text"
                value={utmCampaign}
                onChange={(e) => setUtmCampaign(e.target.value)}
                placeholder="drop26"
                className={`w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
              />
            </label>

            <label className="block">
              <span className={`mb-1 block font-semibold ${mutedCls}`}>
                Mã bài đăng / video
              </span>
              <input
                type="text"
                value={utmContent}
                onChange={(e) => setUtmContent(e.target.value)}
                placeholder="video_01"
                className={`w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
              />
            </label>

            <label className="block sm:col-span-2">
              <span className={`mb-1 block font-semibold ${mutedCls}`}>
                Đường dẫn trang đích trên cửa hàng
              </span>
              <input
                type="text"
                value={utmPath}
                onChange={(e) => setUtmPath(e.target.value)}
                placeholder="/bo-suu-tap"
                className={`w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
              />
            </label>
          </div>

          <div className={`space-y-2.5 rounded-2xl border p-4 ${subCardCls}`}>
            <p className="font-semibold">Đường dẫn giới thiệu hoàn chỉnh</p>
            <code
              data-testid="generated-utm-url"
              className="block break-all rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-3 font-mono text-xs"
            >
              {generatedUtmUrl}
            </code>
            <button
              type="button"
              onClick={() => void handleCopyUtmLink()}
              className="w-full rounded-full bg-[var(--adm-text)] px-4 py-2 text-xs font-semibold text-[var(--adm-surface)]"
            >
              Sao chép đường dẫn giới thiệu
            </button>
          </div>
        </div>
      </AdminModalShell>

      {/* SECTION 3 (TIER 2): KOL SEEDING 0₫ SHIPMENTS & DELIVERABLES */}
      {section === 'seedings' ? (
        <section
          data-testid="kol-seedings-section"
          className={`overflow-hidden rounded-2xl border ${cardCls}`}
        >
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--adm-border)] px-4 py-3">
            <h3 className="text-base font-semibold">
              Đơn tặng mẫu 0₫ &amp; Theo dõi trả bài ({filteredSeedings.length})
            </h3>
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={seedingStatusFilter}
                onChange={(e) =>
                  setSeedingStatusFilter(e.target.value as 'ALL' | KolDeliverableStatus)
                }
                aria-label="Lọc trạng thái trả bài Seeding"
                className={`rounded-lg border px-3 py-1.5 text-xs ${inputCls}`}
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
                className={`rounded-lg border px-3 py-1.5 text-xs ${inputCls}`}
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
                  className="rounded-lg bg-[var(--adm-text)] px-3.5 py-1.5 text-xs font-semibold text-[var(--adm-surface)]"
                >
                  + Tạo đơn tặng mẫu 0₫
                </button>
              ) : null}
            </div>
          </div>

          <div className="overflow-x-auto w-full">
            <table className="w-full text-left text-xs">
              <thead className={`text-[10px] uppercase tracking-[0.14em] ${tableHeadCls}`}>
                <tr>
                  <th className="px-4 py-3">Mã đơn &amp; KOL</th>
                  <th className="px-3 py-3">Sản phẩm tặng &amp; Người nhận</th>
                  <th className="whitespace-nowrap px-3 py-3 text-right">Giá vốn hàng tặng</th>
                  <th className="whitespace-nowrap px-3 py-3">Liên kết bài đăng</th>
                  <th className="whitespace-nowrap px-3 py-3">Trạng thái</th>
                  <th className="whitespace-nowrap px-4 py-3 text-right">Thao tác</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--adm-border)]">
                {filteredSeedings.length === 0 ? (
                  <tr>
                    <td colSpan={6} className={`px-6 py-8 text-center text-xs ${mutedCls}`}>
                      Chưa có đơn tặng mẫu 0₫ nào. Nhấn &ldquo;+ Tạo đơn tặng mẫu 0₫&rdquo; để gửi mẫu cho KOL.
                    </td>
                  </tr>
                ) : (
                  seedingsPag.paginatedItems.map((row) => {
                    const itemsList = row.itemsSummary ?? row.items ?? [];
                    const isCostRedacted =
                      row.costRedacted === true ||
                      !isSuperAdmin ||
                      typeof row.seedingCogsVnd !== 'number';
                    const seedingKolLabel = resolveKolFriendlyLabel(
                      row.affiliateId,
                      row.affiliateCode,
                      row.affiliateName,
                    );
                    return (
                      <tr key={row.id} className="hover:bg-[var(--adm-surface-subtle)]">
                        <td className="px-4 py-3 align-top">
                          <span className="whitespace-nowrap rounded bg-[var(--adm-text)] px-2 py-0.5 font-mono text-[11px] font-bold text-[var(--adm-surface)]">
                            {row.orderCode || `Đơn tặng #${row.id.slice(0, 8).toUpperCase()}`}
                          </span>
                          <p
                            className="mt-1 max-w-[200px] truncate font-semibold"
                            title={seedingKolLabel}
                          >
                            {seedingKolLabel}
                          </p>
                          {row.campaignName ? (
                            <p className={`max-w-[200px] truncate text-[10.5px] ${mutedCls}`} title={row.campaignName}>
                              {row.campaignName}
                            </p>
                          ) : null}
                        </td>
                        <td className="px-3 py-3 align-top">
                          <p className="max-w-[240px] truncate font-medium" title={row.recipientName || '—'}>
                            {row.recipientName || '—'} · {row.recipientPhone || '—'}
                          </p>
                          <p className={`max-w-[240px] truncate text-[10.5px] ${mutedCls}`} title={row.shippingAddress || '—'}>
                            {row.shippingAddress || '—'}
                          </p>
                          <p className={`mt-1 font-mono text-[10px] ${goldTextCls}`}>
                            {itemsList.length} dòng SKU · Đơn 0₫
                          </p>
                        </td>
                        <td className="whitespace-nowrap px-3 py-3 text-right align-top font-mono tabular-nums">
                          {isCostRedacted ? (
                            <span
                              data-testid={`seeding-cost-redacted-${row.id}`}
                              className="inline-flex whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2.5 py-0.5 text-[10px] font-semibold text-[var(--adm-text)]"
                            >
                              Đã ẩn giá vốn
                            </span>
                          ) : (
                            <span className="font-semibold">
                              {FORMAT_VND(row.seedingCogsVnd!)}
                            </span>
                          )}
                        </td>
                        <td className="whitespace-nowrap px-3 py-3 align-top">
                          {isSafeExternalHttpUrl(row.contentDeliverableUrl) ? (
                            <a
                              href={row.contentDeliverableUrl.trim()}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-block max-w-[180px] truncate font-mono text-[11px] text-blue-600 underline dark:text-blue-300"
                              title={row.contentDeliverableUrl}
                            >
                              Xem video trả bài ↗
                            </a>
                          ) : (
                            <span className={`text-[11px] ${mutedCls}`}>
                              {row.contentDeliverableUrl ? 'Liên kết không hợp lệ' : 'Chưa nộp liên kết'}
                            </span>
                          )}
                          <p className={`mt-0.5 font-mono text-[10px] ${mutedCls}`}>
                            Hạn: {formatDateTimeVi(row.dueDate || row.dueAt)}
                          </p>
                        </td>
                        <td className="whitespace-nowrap px-3 py-3 align-top">
                          <span
                            className={`inline-flex whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold ${
                              row.deliverableStatus === KolDeliverableStatus.CONTENT_POSTED
                                ? 'border-emerald-500/45 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                                : row.deliverableStatus === KolDeliverableStatus.OVERDUE
                                  ? 'border-rose-500/45 bg-rose-500/15 text-rose-700 dark:text-rose-300'
                                  : 'border-amber-500/40 bg-amber-500/15 text-amber-800 dark:text-amber-300'
                            }`}
                          >
                            {DELIVERABLE_STATUS_LABEL[row.deliverableStatus] ?? row.deliverableStatus}
                          </span>
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 text-right align-top">
                          {canManageAffiliates ? (
                            <button
                              type="button"
                              onClick={() => {
                                setDeliverableModalRow(row);
                                setDeliverableUrl(row.contentDeliverableUrl ?? '');
                                setDeliverableStatus(row.deliverableStatus);
                                setDeliverableNotes(row.notes ?? row.note ?? '');
                              }}
                              className="whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] px-3 py-1 text-[10.5px]"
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
          className={`overflow-hidden rounded-2xl border ${cardCls}`}
        >
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--adm-border)] px-4 py-3">
            <h3 className="text-base font-semibold">
              Phiếu quyết toán đãi ngộ KOL ({filteredSettlements.length})
            </h3>
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={settlementStatusFilter}
                onChange={(e) =>
                  setSettlementStatusFilter(e.target.value as 'ALL' | KolSettlementStatus)
                }
                aria-label="Lọc trạng thái phiếu quyết toán"
                className={`rounded-lg border px-3 py-1.5 text-xs ${inputCls}`}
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
                className={`rounded-lg border px-3 py-1.5 text-xs ${inputCls}`}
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
                  className="rounded-lg bg-[var(--adm-text)] px-3.5 py-1.5 text-xs font-semibold text-[var(--adm-surface)]"
                >
                  + Lập phiếu quyết toán KOL
                </button>
              ) : null}
            </div>
          </div>

          {!canSettlePayouts ? (
            <div className="border-b border-amber-500/25 bg-amber-500/15 px-4 py-2 text-xs text-amber-800 dark:text-amber-300">
              Lưu ý phân quyền: Duyệt phiếu và xác nhận đã chuyển khoản chỉ dành riêng cho{' '}
              <strong>{formatRoleLabelVi(Role.SUPER_ADMIN)} (xác thực 2 bước)</strong>.
            </div>
          ) : null}

          <div className="overflow-x-auto w-full">
            <table className="w-full text-left text-xs">
              <thead className={`text-[10px] uppercase tracking-[0.14em] ${tableHeadCls}`}>
                <tr>
                  <th className="px-4 py-3">Mã Phiếu &amp; KOL</th>
                  <th className="whitespace-nowrap px-3 py-3 text-right">Cấu phần thu nhập</th>
                  <th className="whitespace-nowrap px-3 py-3 text-right">Thuế TNCN 10% &amp; Thực nhận</th>
                  <th className="whitespace-nowrap px-3 py-3">VietQR / Chứng từ</th>
                  <th className="whitespace-nowrap px-3 py-3">Trạng thái</th>
                  <th className="whitespace-nowrap px-4 py-3 text-right">Thao tác (2FA)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--adm-border)]">
                {filteredSettlements.length === 0 ? (
                  <tr>
                    <td colSpan={6} className={`px-6 py-8 text-center text-xs ${mutedCls}`}>
                      Chưa có phiếu quyết toán KOL nào. Nhấn &ldquo;+ Lập phiếu quyết toán KOL&rdquo; để tổng hợp.
                    </td>
                  </tr>
                ) : (
                  settlementsPag.paginatedItems.map((st) => (
                    <tr key={st.id} className="hover:bg-[var(--adm-surface-subtle)]">
                      <td className="px-4 py-3 align-top">
                        <span className="whitespace-nowrap rounded bg-[var(--adm-text)] px-2 py-0.5 font-mono text-[11px] font-bold text-[var(--adm-surface)]">
                          {st.settlementCode}
                        </span>
                        <p
                          className="mt-1 max-w-[200px] truncate font-semibold"
                          title={resolveKolFriendlyLabel(
                            st.affiliateId,
                            st.affiliateCode,
                            st.affiliateName,
                          )}
                        >
                          {resolveKolFriendlyLabel(
                            st.affiliateId,
                            st.affiliateCode,
                            st.affiliateName,
                          )}
                        </p>
                        <p className={`font-mono text-[10px] ${mutedCls}`}>
                          {st.bankName || 'Chưa có NH'} · {st.bankAccountNo || '—'}
                        </p>
                      </td>
                      <td className="adm-tabular whitespace-nowrap px-3 py-3 text-right align-top font-mono tabular-nums">
                        <p>Hoa hồng đơn hàng: {FORMAT_VND(st.commissionApprovedVnd)}</p>
                        <p className={`text-[10.5px] ${mutedCls}`}>
                          Thưởng đạt KPI sản lượng: {FORMAT_VND(st.kpiBonusVnd)}
                        </p>
                        <p className={`text-[10.5px] ${mutedCls}`}>
                          Thưởng Lượt xem Video/Hashtag: {FORMAT_VND(st.viewBonusVnd ?? 0)} · Cát-xê:{' '}
                          {FORMAT_VND(st.castingFeeVnd)}
                        </p>
                        <p className="font-semibold">Tổng gộp: {FORMAT_VND(st.grossPayoutVnd)}</p>
                      </td>
                      <td className="adm-tabular whitespace-nowrap px-3 py-3 text-right align-top font-mono tabular-nums">
                        <p className="text-rose-600 dark:text-rose-300">
                          Thuế TNCN khấu trừ 10%: -{FORMAT_VND(st.pitTaxWithheldVnd)}
                        </p>
                        <p className="mt-0.5 text-sm font-bold text-emerald-600 dark:text-emerald-300">
                          Thực chi VietQR: {FORMAT_VND(st.netPayoutVnd)}
                        </p>
                      </td>
                      <td className="whitespace-nowrap px-3 py-3 align-top">
                        <div className="flex items-center gap-2">
                          {st.vietQrImageUrl ? (
                            <img
                              src={st.vietQrImageUrl}
                              alt={`VietQR ${st.settlementCode}`}
                              className="h-12 w-12 shrink-0 rounded-lg border border-[var(--adm-border-strong)] bg-white p-0.5"
                            />
                          ) : null}
                          <div className="font-mono text-[10px]">
                            {st.bankRefCode ? (
                              <p className="font-semibold text-emerald-700 dark:text-emerald-300">
                                GD: {st.bankRefCode}
                              </p>
                            ) : (
                              <p className={mutedCls}>Chưa chuyển khoản</p>
                            )}
                            {isSafeExternalHttpUrl(st.paymentAdviceUrl) ? (
                              <a
                                href={st.paymentAdviceUrl.trim()}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-blue-600 underline dark:text-blue-300"
                              >
                                Xem ảnh chứng từ ↗
                              </a>
                            ) : null}
                          </div>
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-3 py-3 align-top">
                        <span
                          className={`inline-flex whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold ${
                            st.status === KolSettlementStatus.PAID
                              ? 'border-emerald-500/45 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                              : st.status === KolSettlementStatus.APPROVED
                                ? 'border-blue-500/45 bg-blue-500/15 text-blue-700 dark:text-blue-300'
                                : 'border-amber-500/40 bg-amber-500/15 text-amber-800 dark:text-amber-300'
                          }`}
                        >
                          {SETTLEMENT_STATUS_LABEL[st.status] ?? st.status}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-right align-top">
                        <div className="flex shrink-0 items-center justify-end gap-1.5">
                          {st.status === KolSettlementStatus.DRAFT ? (
                            <button
                              type="button"
                              data-testid={`kol-settlement-approve-${st.id}`}
                              disabled={!canSettlePayouts || approvingSettlementId === st.id}
                              title={
                                canSettlePayouts
                                  ? 'Duyệt phiếu quyết toán KOL (Quản trị cao nhất + 2FA)'
                                  : 'Chỉ Quản trị cao nhất + 2FA mới được duyệt phiếu quyết toán'
                              }
                              onClick={() => void handleApproveSettlement(st)}
                              className="whitespace-nowrap rounded-lg bg-amber-600 px-3 py-1 text-[10.5px] font-semibold text-white disabled:cursor-not-allowed disabled:opacity-45"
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
                                  ? 'Tải lên ảnh Ủy nhiệm chi & xác nhận đã chi trả'
                                  : 'Chỉ Quản trị cao nhất + 2FA mới được xác nhận chi trả'
                              }
                              onClick={() => {
                                setMarkPaidSettlement(st);
                                setMarkPaidBankRef('');
                                setMarkPaidUncUrl('');
                                setMarkPaidUncAssetId(null);
                                setMarkPaidNote('');
                              }}
                              className="whitespace-nowrap rounded-lg bg-emerald-700 px-3 py-1 text-[10.5px] font-semibold text-white disabled:cursor-not-allowed disabled:opacity-45"
                            >
                              Xác nhận đã chi trả
                            </button>
                          ) : null}
                          {st.status === KolSettlementStatus.PAID ? (
                            <span className="text-[10.5px] font-semibold text-emerald-600 dark:text-emerald-300">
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

      {/* SECTION 5: COMMISSION LEDGER */}
      {section === 'commissions' ? (
        <section className={`overflow-hidden rounded-2xl border ${cardCls}`}>
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--adm-border)] px-4 py-3">
            <h3 className="text-base font-semibold">
              Sổ cái hoa hồng đối tác ({commissions.length})
            </h3>

            <div className="flex flex-wrap items-center gap-2">
              <select
                value={commStatusFilter}
                onChange={(e) =>
                  setCommStatusFilter(e.target.value as 'ALL' | AffiliateCommissionStatus)
                }
                aria-label="Lọc trạng thái hoa hồng"
                className={`rounded-lg border px-3 py-1.5 text-xs ${inputCls}`}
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
                className={`rounded-lg border px-3 py-1.5 text-xs ${inputCls}`}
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
                  data-testid="affiliate-payout-settle-btn"
                  disabled={selectedCommissionIds.length === 0}
                  onClick={() => {
                    const selectedRows = commissions.filter((c) =>
                      selectedCommissionIds.includes(c.id),
                    );
                    const targetAffId =
                      selectedRows[0]?.affiliateId || affiliates[0]?.id || '';
                    const targetAff =
                      affiliates.find((a) => a.id === targetAffId) ?? null;
                    const distinctAffs = new Set(
                      selectedRows.map((r) => r.affiliateId),
                    );
                    if (distinctAffs.size > 1) {
                      notify({
                        kind: 'info',
                        title: 'GỘP THEO TỪNG ĐỐI TÁC KOL (THUẾ TNCN 10%)',
                        message: `Mỗi Phiếu Quyết Toán kê khai thuế TNCN 10% & VietQR cho 1 KOL — đã chọn sẵn hồ sơ ${targetAff?.displayName ?? targetAffId}.`,
                      });
                    }
                    setSettleAffiliateId(targetAffId);
                    setSettleCampaignId('');
                    setSettlePeriodFrom('');
                    setSettlePeriodTo('');
                    setSettleCastingFee(
                      String(targetAff?.fixedCastingFeeVnd ?? 0),
                    );
                    setSettleKpiBonus('0');
                    setSettleNote(
                      `Quyết toán ${selectedRows.filter((r) => r.affiliateId === targetAffId).length} đơn hoa hồng đã mở khóa 14 ngày`,
                    );
                    setSection('settlements');
                    setSettlementModalOpen(true);
                  }}
                  className="rounded-lg bg-emerald-700 px-3.5 py-1.5 text-xs font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-40"
                >
                  Lập phiếu quyết toán ({selectedCommissionIds.length} khoản · {FORMAT_VND(selectedPayoutTotalVnd)})
                </button>
              ) : (
                <span
                  data-testid="affiliate-payout-superadmin-lock"
                  className="rounded-full border border-amber-500/45 bg-amber-500/15 px-3 py-1 text-[10.5px] font-semibold text-amber-800 dark:text-amber-300"
                >
                  🔒 Tất toán hoa hồng chỉ dành cho {formatRoleLabelVi(Role.SUPER_ADMIN)} + 2FA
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
                  <th className="whitespace-nowrap px-4 py-3 text-right">Doanh thu tính hoa hồng</th>
                  <th className="whitespace-nowrap px-4 py-3 text-right">Hoa hồng / Thu hồi</th>
                  <th className="whitespace-nowrap px-4 py-3">Trạng thái</th>
                  <th className="whitespace-nowrap px-5 py-3 text-right">Mở khóa / Đợt chi trả</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--adm-border)]">
                {commissions.length === 0 ? (
                  <tr>
                    <td colSpan={6} className={`px-6 py-8 text-center text-xs ${mutedCls}`}>
                      Chưa có bản ghi hoa hồng nào khớp bộ lọc.
                    </td>
                  </tr>
                ) : (
                  commissionsPag.paginatedItems.map((c) => {
                    const settlementRefId = (
                      c as unknown as { settlementId?: string | null }
                    ).settlementId;
                    const hasSettlement = Boolean(settlementRefId);
                    const isSelectable =
                      canManageAffiliates &&
                      c.status === AffiliateCommissionStatus.APPROVED &&
                      !hasSettlement;
                    const checked =
                      !hasSettlement && selectedCommissionIds.includes(c.id);
                    const netPayable =
                      c.netPayableCommissionVnd ??
                      Math.max(0, c.commissionAmountVnd - (c.clawbackAmountVnd || 0));
                    const kolLabel = resolveKolFriendlyLabel(
                      c.affiliateId,
                      c.affiliateCode,
                      c.affiliateName,
                    );
                    return (
                      <tr key={c.id} className="hover:bg-[var(--adm-surface-subtle)]">
                        <td className="whitespace-nowrap px-4 py-3 text-center">
                          {hasSettlement ? (
                            <span
                              data-testid={`commission-settled-lock-${c.id}`}
                              title="Khoản hoa hồng này đã được gán vào Phiếu Quyết Toán"
                              className="inline-block rounded-full border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-800 dark:text-amber-300"
                            >
                              Đã gán Phiếu QT
                            </span>
                          ) : (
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
                              className="accent-[var(--adm-text)] disabled:opacity-30"
                            />
                          )}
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
                          <p className="font-semibold text-emerald-600 dark:text-emerald-300">
                            {FORMAT_VND(netPayable)}
                          </p>
                          {c.clawbackAmountVnd > 0 ? (
                            <p className="text-[10px] text-rose-600 dark:text-rose-300">
                              Thu hồi: -{FORMAT_VND(c.clawbackAmountVnd)}
                            </p>
                          ) : null}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3">
                          <span
                            className={`inline-flex whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold ${commBadgeCls(c.status)}`}
                          >
                            {COMMISSION_STATUS_LABEL[c.status] ?? c.status}
                          </span>
                        </td>
                        <td className={`whitespace-nowrap px-5 py-3 text-right font-mono text-[10.5px] tabular-nums ${mutedCls}`}>
                          {c.payoutBatchRef ? (
                            <p className="font-semibold text-emerald-600 dark:text-emerald-300">{c.payoutBatchRef}</p>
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

      {/* DRAWER 1: CREATE / EDIT KOL AFFILIATE */}
      <AdminModalShell
        open={affModalOpen}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Thiết lập đối tác KOL / Affiliate"
        maxWidthClassName="max-w-xl"
        eyebrow=""
        title={affForm.id ? `Cập nhật hồ sơ KOL: ${affForm.code}` : 'Đăng ký đối tác KOL mới'}
        onClose={() => setAffModalOpen(false)}
        onSubmit={handleSaveAffiliate}
        submitLabel="Lưu hồ sơ KOL"
        submittingLabel="Đang lưu..."
        submitting={affSaving}
      >
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Mã giới thiệu *</span>
            <input
              type="text"
              required
              value={affForm.code}
              onChange={(e) => setAffForm({ ...affForm, code: e.target.value.toUpperCase() })}
              placeholder="VD: KOL01"
              className={`w-full rounded-xl border px-3 py-2 font-mono text-xs uppercase ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Tên đối tác / KOL *</span>
            <input
              type="text"
              required
              value={affForm.displayName}
              onChange={(e) => setAffForm({ ...affForm, displayName: e.target.value })}
              placeholder="VD: Minh Anh"
              className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Kênh mạng xã hội chính</span>
            <select
              value={affForm.channelType}
              onChange={(e) =>
                setAffForm({ ...affForm, channelType: e.target.value as AffiliateChannelType })
              }
              className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
            >
              {Object.values(AffiliateChannelType).map((ch) => (
                <option key={ch} value={ch}>
                  {CHANNEL_LABEL[ch]}
                </option>
              ))}
            </select>
          </label>

          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Tỷ lệ hoa hồng (% · tối đa 50%) *</span>
            <input
              type="number"
              step="0.25"
              min={0}
              max={50}
              required
              value={affForm.commissionRatePct}
              onChange={(e) => setAffForm({ ...affForm, commissionRatePct: e.target.value })}
              className={`w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Tài khoản mạng xã hội</span>
            <input
              type="text"
              value={affForm.socialHandle}
              onChange={(e) => setAffForm({ ...affForm, socialHandle: e.target.value })}
              placeholder="@minhanh.style"
              className={`w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Trạng thái</span>
            <select
              value={affForm.status}
              onChange={(e) =>
                setAffForm({ ...affForm, status: e.target.value as AffiliateStatus })
              }
              className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
            >
              {Object.values(AffiliateStatus).map((st) => (
                <option key={st} value={st}>
                  {AFF_STATUS_LABEL[st] ?? st}
                </option>
              ))}
            </select>
          </label>

          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Email liên hệ</span>
            <input
              type="email"
              value={affForm.email}
              onChange={(e) => setAffForm({ ...affForm, email: e.target.value })}
              className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Số điện thoại</span>
            <input
              type="text"
              value={affForm.phone}
              onChange={(e) => setAffForm({ ...affForm, phone: e.target.value })}
              className={`w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Cấp độ đối tác KOL</span>
            <select
              value={affForm.tierLevel}
              onChange={(e) =>
                setAffForm({ ...affForm, tierLevel: e.target.value as KolTierLevel })
              }
              className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
            >
              {Object.values(KolTierLevel).map((tier) => (
                <option key={tier} value={tier}>
                  {TIER_LABEL[tier]}
                </option>
              ))}
            </select>
          </label>

          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Cát-xê cố định (₫)</span>
            <input
              type="number"
              min={0}
              value={affForm.fixedCastingFeeVnd}
              onChange={(e) =>
                setAffForm({ ...affForm, fixedCastingFeeVnd: e.target.value })
              }
              className={`w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Ngân hàng nhận chuyển khoản VietQR</span>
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
              className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
            >
              <option value="">— Chọn ngân hàng —</option>
              {VN_BANK_BINS.map((b) => (
                <option key={b.bin} value={b.bin}>
                  {b.name} ({b.bin})
                </option>
              ))}
            </select>
          </label>

          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Tên ngân hàng</span>
            <input
              type="text"
              value={affForm.bankName}
              onChange={(e) => setAffForm({ ...affForm, bankName: e.target.value })}
              placeholder="Vietcombank / Techcombank"
              className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Số tài khoản ngân hàng</span>
            <input
              type="text"
              value={affForm.bankAccountNo}
              onChange={(e) => setAffForm({ ...affForm, bankAccountNo: e.target.value })}
              className={`w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Chủ tài khoản ngân hàng</span>
            <input
              type="text"
              value={affForm.bankAccountHolder}
              onChange={(e) =>
                setAffForm({ ...affForm, bankAccountHolder: e.target.value.toUpperCase() })
              }
              placeholder="NGUYEN THI LINH"
              className={`w-full rounded-xl border px-3 py-2 font-mono text-xs uppercase ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Mã số thuế / Số CCCD</span>
            <input
              type="text"
              value={affForm.taxCodeOrCccd}
              onChange={(e) => setAffForm({ ...affForm, taxCodeOrCccd: e.target.value })}
              placeholder="079095xxxxxx"
              className={`w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
            />
          </label>

          <label className="flex cursor-pointer items-center gap-2 pt-5 text-xs">
            <input
              type="checkbox"
              checked={affForm.pitWithholdingEnabled}
              onChange={(e) =>
                setAffForm({ ...affForm, pitWithholdingEnabled: e.target.checked })
              }
              className="accent-[var(--adm-text)]"
            />
            <span>Khấu trừ thuế TNCN 10% khi thu nhập ≥ 2.000.000₫</span>
          </label>

          {/* Progressive Commission Tiers Editor */}
          <div className={`space-y-2.5 rounded-2xl border p-3.5 sm:col-span-2 ${subCardCls}`}>
            <div className="flex items-center justify-between gap-2">
              <span className={`text-xs font-semibold ${goldTextCls}`}>
                Bậc hoa hồng lũy tiến &amp; thưởng doanh số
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
                className="rounded-lg border border-[var(--adm-border-strong)] px-2.5 py-0.5 text-[10.5px]"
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
                  <span className={mutedCls}>% Hoa hồng</span>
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
                  <span className={mutedCls}>Thưởng đạt mốc (₫)</span>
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
                  className="rounded-lg border border-rose-500/35 bg-rose-500/15 px-2 py-1 text-[10px] text-rose-700 dark:text-rose-300"
                >
                  Xóa
                </button>
              </div>
            ))}
          </div>
        </div>
      </AdminModalShell>

      {/* DRAWER 2: ASSIGN CAMPAIGN (LINK + KOL VOUCHER) */}
      <AdminModalShell
        open={Boolean(assignModalAff)}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Gán chiến dịch và cấp liên kết + mã ưu đãi KOL"
        maxWidthClassName="max-w-lg"
        eyebrow=""
        title={
          assignModalAff
            ? `Gán chiến dịch cho ${assignModalAff.displayName} (${assignModalAff.code})`
            : ''
        }
        onClose={() => setAssignModalAff(null)}
        onSubmit={handleAssignCampaignSubmit}
        submitLabel="Cấp liên kết & mã ưu đãi KOL"
        submittingLabel="Đang gán..."
        submitting={assignSaving}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="text-xs sm:col-span-2">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Chọn chiến dịch khuyến mãi *</span>
            <select
              required
              value={assignCampaignId}
              onChange={(e) => setAssignCampaignId(e.target.value)}
              className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
            >
              <option value="">— Chọn chiến dịch —</option>
              {campaigns.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>

          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Mã ưu đãi riêng (VD: LINH10)</span>
            <input
              type="text"
              value={assignVoucherCode}
              onChange={(e) => setAssignVoucherCode(e.target.value.toUpperCase())}
              className={`w-full rounded-xl border px-3 py-2 font-mono text-xs uppercase ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Loại ưu đãi</span>
            <select
              value={assignDiscountType}
              onChange={(e) => setAssignDiscountType(e.target.value as 'PERCENT' | 'FIXED')}
              className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
            >
              <option value="PERCENT">Phần trăm (%)</option>
              <option value="FIXED">Số tiền cố định (₫)</option>
            </select>
          </label>

          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>
              {assignDiscountType === 'PERCENT' ? 'Mức giảm (%)' : 'Mức giảm tiền (₫)'}
            </span>
            <input
              type="number"
              min={1}
              value={assignDiscountValue}
              onChange={(e) => setAssignDiscountValue(e.target.value)}
              className={`w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Giảm tối đa (₫)</span>
            <input
              type="number"
              min={0}
              value={assignMaxDiscount}
              onChange={(e) => setAssignMaxDiscount(e.target.value)}
              className={`w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Đơn tối thiểu (₫)</span>
            <input
              type="number"
              min={0}
              value={assignMinOrder}
              onChange={(e) => setAssignMinOrder(e.target.value)}
              className={`w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Cát-xê chiến dịch (₫)</span>
            <input
              type="number"
              min={0}
              value={assignCastingFee}
              onChange={(e) => setAssignCastingFee(e.target.value)}
              className={`w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
            />
          </label>
        </div>
      </AdminModalShell>

      {/* DRAWER 3: CREATE SEEDING 0₫ SHIPMENT */}
      <AdminModalShell
        open={seedingModalOpen}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Tạo đơn tặng mẫu 0₫"
        maxWidthClassName="max-w-xl"
        eyebrow=""
        title="Xuất kho tặng mẫu 0₫ cho KOL"
        onClose={() => setSeedingModalOpen(false)}
        onSubmit={handleCreateSeeding}
        submitLabel="Tạo đơn tặng mẫu 0₫"
        submittingLabel="Đang tạo đơn..."
        submitting={seedingSaving}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Đối tác KOL *</span>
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
              className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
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
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Chiến dịch gắn kết</span>
            <select
              value={seedingCampaignId}
              onChange={(e) => setSeedingCampaignId(e.target.value)}
              className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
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
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Chọn sản phẩm / SKU gửi mẫu *</span>
            <select
              required
              value={seedingSkuId}
              onChange={(e) => setSeedingSkuId(e.target.value)}
              className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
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
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Số lượng mẫu *</span>
            <input
              type="number"
              min={1}
              max={20}
              required
              value={seedingQty}
              onChange={(e) => setSeedingQty(e.target.value)}
              className={`w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Hạn nộp video trả bài</span>
            <input
              type="datetime-local"
              value={seedingDueDate}
              onChange={(e) => setSeedingDueDate(e.target.value)}
              className={`w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Tên người nhận *</span>
            <input
              type="text"
              required
              value={seedingRecipientName}
              onChange={(e) => setSeedingRecipientName(e.target.value)}
              className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Số điện thoại người nhận *</span>
            <input
              type="text"
              required
              value={seedingRecipientPhone}
              onChange={(e) => setSeedingRecipientPhone(e.target.value)}
              placeholder="0901234567"
              className={`w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
            />
          </label>

          <label className="text-xs sm:col-span-2">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Địa chỉ giao hàng mẫu *</span>
            <input
              type="text"
              required
              value={seedingShippingAddress}
              onChange={(e) => setSeedingShippingAddress(e.target.value)}
              placeholder="Số nhà, Đường, Phường/Xã, Quận/Huyện, Tỉnh/TP"
              className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
            />
          </label>

          <label className="flex cursor-pointer items-center gap-2 text-xs sm:col-span-2">
            <input
              type="checkbox"
              checked={seedingGrantDiamond}
              onChange={(e) => setSeedingGrantDiamond(e.target.checked)}
              className="accent-[var(--adm-text)]"
            />
            <span>
              Đồng thời nâng đặc quyền <strong>Hạng Kim Cương + Ưu tiên thử đồ AI</strong> cho KOL
            </span>
          </label>
        </div>
      </AdminModalShell>

      {/* DRAWER 4: UPDATE SEEDING DELIVERABLE */}
      <AdminModalShell
        open={Boolean(deliverableModalRow)}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Cập nhật liên kết video trả bài"
        maxWidthClassName="max-w-md"
        eyebrow=""
        title={
          deliverableModalRow
            ? `Cập nhật video trả bài (${deliverableModalRow.orderCode || deliverableModalRow.id.slice(0, 8)})`
            : ''
        }
        onClose={() => setDeliverableModalRow(null)}
        onSubmit={handleSaveDeliverable}
        submitLabel="Lưu trả bài"
        submittingLabel="Đang lưu..."
        submitting={deliverableSaving}
      >
        <div className="space-y-3">
          <label className="block text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Trạng thái trả bài</span>
            <select
              value={deliverableStatus}
              onChange={(e) =>
                setDeliverableStatus(e.target.value as KolDeliverableStatus)
              }
              className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
            >
              {Object.values(KolDeliverableStatus).map((st) => (
                <option key={st} value={st}>
                  {DELIVERABLE_STATUS_LABEL[st]}
                </option>
              ))}
            </select>
          </label>
          <label className="block text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Đường dẫn video / bài đăng trả bài (TikTok / Facebook)</span>
            <input
              type="url"
              value={deliverableUrl}
              onChange={(e) => setDeliverableUrl(e.target.value)}
              placeholder="https://www.tiktok.com/@kol/video/..."
              className={`w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
            />
          </label>
          <label className="block text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Ghi chú kiểm duyệt</span>
            <textarea
              rows={2}
              value={deliverableNotes}
              onChange={(e) => setDeliverableNotes(e.target.value)}
              className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
            />
          </label>
        </div>
      </AdminModalShell>

      {/* DRAWER 5: CREATE KOL SETTLEMENT (LIVE 10% PIT PREVIEW) */}
      <AdminModalShell
        open={settlementModalOpen}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Lập phiếu quyết toán KOL"
        maxWidthClassName="max-w-xl"
        eyebrow=""
        title="Lập phiếu quyết toán hoa hồng, cát-xê & thưởng"
        onClose={() => setSettlementModalOpen(false)}
        onSubmit={handleCreateSettlement}
        submitLabel="Tạo phiếu quyết toán + VietQR"
        submittingLabel="Đang lập phiếu..."
        submitting={settleSaving}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Chọn đối tác KOL *</span>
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
              className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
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
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Chiến dịch (tùy chọn)</span>
            <select
              value={settleCampaignId}
              onChange={(e) => setSettleCampaignId(e.target.value)}
              className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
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
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Cát-xê cố định (₫)</span>
            <input
              type="number"
              min={0}
              value={settleCastingFee}
              onChange={(e) => setSettleCastingFee(e.target.value)}
              className={`w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>
              Thưởng đạt KPI sản lượng ghi đè (để trống = tự động cộng)
            </span>
            <input
              type="number"
              min={0}
              value={settleKpiBonus}
              onChange={(e) => setSettleKpiBonus(e.target.value)}
              placeholder={`Tự động: ${FORMAT_VND(unsettledKolBonuses.unsettledKpiBonusVnd)}`}
              className={`w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Kỳ đối soát từ ngày</span>
            <input
              type="date"
              value={settlePeriodFrom}
              onChange={(e) => setSettlePeriodFrom(e.target.value)}
              className={`w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
            />
          </label>

          <label className="text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Đến ngày</span>
            <input
              type="date"
              value={settlePeriodTo}
              onChange={(e) => setSettlePeriodTo(e.target.value)}
              className={`w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
            />
          </label>

          {/* Live 10% PIT Tax Withholding Preview */}
          <div
            data-testid="kol-settlement-pit-preview"
            className={`space-y-1.5 rounded-2xl border p-4 font-mono text-xs sm:col-span-2 ${subCardCls}`}
          >
            <p className={`text-[11px] font-bold ${goldTextCls}`}>
              Bảng tạm tính quyết toán &amp; thuế TNCN 10% (Ngưỡng ≥ {FORMAT_VND(KOL_PIT_THRESHOLD_VND)})
            </p>
            <div className="flex justify-between">
              <span>Hoa hồng đơn hàng đã mở khóa (sau 14 ngày · {unlockedCommissionsForSettleKol.length} đơn):</span>
              <strong>{FORMAT_VND(unlockedCommissionSumVnd)}</strong>
            </div>
            <div className="flex justify-between">
              <span>
                Thưởng đạt KPI sản lượng ({unsettledKolBonuses.eligibleContractCount} hợp đồng):
              </span>
              <strong>{FORMAT_VND(settlementPreview.kpi)}</strong>
            </div>
            <div className="flex justify-between">
              <span>
                Thưởng Lượt xem Video/Hashtag ({unsettledKolBonuses.eligibleVideoCount} video đã duyệt):
              </span>
              <strong>{FORMAT_VND(settlementPreview.viewBonus)}</strong>
            </div>
            <div className="flex justify-between">
              <span>Cát-xê cố định:</span>
              <strong>{FORMAT_VND(settlementPreview.casting)}</strong>
            </div>
            <div className="flex justify-between border-t border-[var(--adm-border)] pt-1.5">
              <span>Tổng gộp trước thuế:</span>
              <strong>{FORMAT_VND(settlementPreview.grossPayoutVnd)}</strong>
            </div>
            <div className="flex justify-between text-rose-600 dark:text-rose-300">
              <span>
                Thuế TNCN khấu trừ 10% ({settlementPreview.pitEnabled ? 'Bật' : 'Tắt'}):
              </span>
              <strong>-{FORMAT_VND(settlementPreview.pitTaxWithheldVnd)}</strong>
            </div>
            <div className="flex justify-between border-t border-[var(--adm-border)] pt-1.5 text-sm font-bold text-emerald-600 dark:text-emerald-300">
              <span>Thực chi VietQR:</span>
              <span>{FORMAT_VND(settlementPreview.netPayoutVnd)}</span>
            </div>
          </div>

          <label className="text-xs sm:col-span-2">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Ghi chú kỳ quyết toán</span>
            <input
              type="text"
              value={settleNote}
              onChange={(e) => setSettleNote(e.target.value)}
              placeholder="VD: Quyết toán chiến dịch Thu Đông 2026..."
              className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
            />
          </label>
        </div>
      </AdminModalShell>

      {/* DRAWER 6: MARK SETTLEMENT PAID (VIETQR + UNC UPLOAD + BANK REF) */}
      <AdminModalShell
        open={Boolean(markPaidSettlement && canSettlePayouts)}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Xác nhận đã chi trả phiếu quyết toán KOL kèm ảnh Ủy nhiệm chi"
        maxWidthClassName="max-w-lg"
        eyebrow=""
        title={markPaidSettlement ? `Xác nhận chi trả phiếu ${markPaidSettlement.settlementCode}` : ''}
        onClose={() => setMarkPaidSettlement(null)}
        onSubmit={handleConfirmMarkPaid}
        submitLabel="Xác nhận đã chi trả"
        submittingLabel="Đang xử lý..."
        submitting={markPaidSaving}
        submitDisabled={uploadingUnc}
      >
        {markPaidSettlement ? (
          <>
            {/* Dynamic VietQR Preview */}
            <div className={`flex flex-wrap items-center gap-4 rounded-2xl border p-4 ${subCardCls}`}>
              {markPaidSettlement.vietQrImageUrl ? (
                <img
                  src={markPaidSettlement.vietQrImageUrl}
                  alt={`VietQR ${markPaidSettlement.settlementCode}`}
                  className="h-32 w-32 shrink-0 rounded-xl border border-[var(--adm-border-strong)] bg-white p-1"
                />
              ) : (
                <div className="flex h-32 w-32 shrink-0 items-center justify-center rounded-xl border border-[var(--adm-border)] text-center text-[10px]">
                  Chưa có VietQR (cần bổ sung thông tin ngân hàng)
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
                <p className="font-mono text-[10.5px]">
                  Hoa hồng đơn hàng: {FORMAT_VND(markPaidSettlement.commissionApprovedVnd)} · Thưởng đạt KPI sản lượng:{' '}
                  {FORMAT_VND(markPaidSettlement.kpiBonusVnd)} · Thưởng Lượt xem Video/Hashtag:{' '}
                  {FORMAT_VND(markPaidSettlement.viewBonusVnd ?? 0)}
                </p>
                <p className="font-mono text-sm font-bold text-emerald-600 dark:text-emerald-300">
                  Thực chi VietQR: {FORMAT_VND(markPaidSettlement.netPayoutVnd)}
                </p>
                <p className="font-mono text-[10px] text-rose-600 dark:text-rose-300">
                  (Tổng gộp: {FORMAT_VND(markPaidSettlement.grossPayoutVnd)} · Thuế TNCN khấu trừ 10%: -
                  {FORMAT_VND(markPaidSettlement.pitTaxWithheldVnd)})
                </p>
              </div>
            </div>

            <div className="mt-4 space-y-3">
              <label className="block text-xs">
                <span className={`mb-1 block font-semibold ${secondaryCls}`}>Mã giao dịch ngân hàng *</span>
                <input
                  type="text"
                  required
                  value={markPaidBankRef}
                  onChange={(e) => setMarkPaidBankRef(e.target.value)}
                  placeholder="VD: FT261204998877"
                  className={`w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>

              {/* Upload for PAYMENT_ADVICE (UNC) */}
              <div className={`rounded-2xl border p-3.5 text-xs ${subCardCls}`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium">
                    Ảnh chứng từ Ủy nhiệm chi ngân hàng *
                  </span>
                  <label className="cursor-pointer rounded-lg bg-[var(--adm-text)] px-3.5 py-1 text-[11px] font-semibold text-[var(--adm-surface)]">
                    {uploadingUnc ? 'Đang tải ảnh...' : '↑ Tải ảnh chứng từ lên'}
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
                  aria-label="Đường dẫn ảnh chứng từ Ủy nhiệm chi"
                  value={markPaidUncUrl}
                  onChange={(e) => setMarkPaidUncUrl(e.target.value)}
                  placeholder="Đường dẫn ảnh Ủy nhiệm chi (tự điền sau khi tải lên)"
                  className={`mt-2 w-full rounded-xl border px-3 py-1.5 font-mono text-[11px] ${inputCls}`}
                />
                {markPaidUncUrl ? (
                  <img
                    src={markPaidUncUrl}
                    alt="Xem trước chứng từ Ủy nhiệm chi"
                    className="mt-2 max-h-36 rounded-xl border border-[var(--adm-border-strong)] object-contain"
                  />
                ) : null}
              </div>

              <label className="block text-xs">
                <span className={`mb-1 block font-semibold ${secondaryCls}`}>Ghi chú đối soát</span>
                <input
                  type="text"
                  value={markPaidNote}
                  onChange={(e) => setMarkPaidNote(e.target.value)}
                  placeholder="Đã đối soát chứng từ chuyển khoản..."
                  className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                />
              </label>
            </div>
          </>
        ) : null}
      </AdminModalShell>

      {/* DRAWER 7: CONFIRM PAYOUT SETTLEMENT */}
      <AdminModalShell
        open={Boolean(payoutModalOpen && canSettlePayouts)}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Xác nhận tất toán hoa hồng KOL"
        maxWidthClassName="max-w-md"
        eyebrow=""
        title="Xác nhận tất toán hoa hồng"
        onClose={() => setPayoutModalOpen(false)}
        onSubmit={handleConfirmPayout}
        submitLabel="Xác nhận tất toán"
        submittingLabel="Đang xử lý..."
        submitting={payoutSaving}
      >
        <p className={`text-xs leading-relaxed ${secondaryCls}`}>
          Bạn đang tất toán <strong>{selectedCommissionIds.length} khoản hoa hồng</strong> đủ
          điều kiện chi trả với tổng số tiền{' '}
          <strong className="font-mono text-emerald-600 dark:text-emerald-300">
            {FORMAT_VND(selectedPayoutTotalVnd)}
          </strong>
          . Hành động này sẽ được lưu vào nhật ký kiểm toán.
        </p>

        <div className="mt-4 space-y-3">
          <label className="block text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Mã đợt chi trả *</span>
            <input
              type="text"
              required
              value={payoutBatchRef}
              onChange={(e) => setPayoutBatchRef(e.target.value)}
              className={`w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
            />
          </label>
          <label className="block text-xs">
            <span className={`mb-1 block font-semibold ${secondaryCls}`}>Ghi chú chuyển khoản / Đối soát</span>
            <textarea
              rows={2}
              value={payoutNote}
              onChange={(e) => setPayoutNote(e.target.value)}
              placeholder="Số chứng từ / ghi chú đợt thanh toán..."
              className={`w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
            />
          </label>
        </div>
      </AdminModalShell>
    </div>
  );
}
