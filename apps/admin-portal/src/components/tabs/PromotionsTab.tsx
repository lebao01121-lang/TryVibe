'use client';

import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  LoyaltyTier,
  Permission,
  PromotionStackingGroup,
  Role,
  VoucherOfferKind,
  YAME_LOYALTY_TIERS,
  YAME_MIN_ONLINE_ORDER_VND,
  canApprovePromotionHitl,
  formatRoleLabelVi,
  normalizeLoyaltyTier as normalizeContractLoyaltyTier,
  type KolAffiliateDto,
  type MarginGuardResult,
  type ProductSpuDto,
  type PromotionRuleJsonb,
  type VoucherCodePoolDto,
} from '@atelier/contracts';
import {
  AnimatedTelemetryNumber,
  LiveStreamProgressBar,
} from '@atelier/motion-kit';
import {
  adminFetch,
  downloadUtf8BomCsv,
  extractList,
  getAdminSession,
  hasAnyAdminPermission,
  type AdminStoredSession,
} from '@/lib/api-client';
import {
  formatDateTimeVi as formatDateTimeViBase,
  formatVnd as FORMAT_VND,
  toIsoOrNull,
  toLocalDtInput as toLocalDateTimeInput,
} from '@/lib/admin-format';
import { usePagination } from '@/hooks/usePagination';
import { AdminModalShell } from '@/components/AdminModalShell';
import { PaginationBar } from '@/components/PaginationBar';
import { emitPortalToast } from '../PortalToastBanner';

export interface AdminTabNotifyPayload {
  kind: 'success' | 'error' | 'info';
  title?: string;
  message: string;
}

export interface PromotionsTabProps {
  roles?: readonly Role[];
  session?: AdminStoredSession | null;
  mfaVerified?: boolean;
  darkMode?: boolean;
  onNotify?: (payload: AdminTabNotifyPayload) => void;
  onRefreshOverview?: () => void;
}

type PromoFormDiscountType =
  | 'PERCENTAGE'
  | 'FIXED_AMOUNT'
  | 'FREESHIP'
  | 'CLEARANCE_ODD_SIZE'
  | 'OUTFIT_COMBO'
  | 'FLASH_SALE';

type PromoStatusFilter =
  | 'ALL'
  | 'PENDING_HITL_APPROVAL'
  | 'NHAP_AI'
  | 'ACTIVE'
  | 'INACTIVE'
  | 'PAUSED'
  | 'EXPIRED'
  | 'ARCHIVED';

interface CampaignOption {
  id: string;
  slug: string;
  name: string;
  status: string;
}

interface SpendTierDraft {
  minSubtotalVnd: string;
  discountVnd: string;
  discountPct: string;
  maxDiscountVnd: string;
}

interface AdminPromotionItem {
  id: string;
  code: string;
  name: string;
  description: string | null;
  type: string;
  status: string;
  discountValue: number;
  discountPercent: number | null;
  discountAmountVnd: number | null;
  maxDiscountVnd: number | null;
  minOrderVnd: number;
  usageLimit: number | null;
  usedCount: number;
  perUserLimit: number | null;
  applicableSkus: string[];
  applicableSpuIds: string[];
  targetCategorySlugs: string[];
  stackingGroup: PromotionStackingGroup;
  firstOrderOnly: boolean;
  minLoyaltyTier: LoyaltyTier | null;
  autoApply: boolean;
  isPrivate: boolean;
  budgetCapVnd: number | null;
  budgetSpentVnd: number;
  minMarginGuardPct: number | null;
  campaignId: string | null;
  linkedAffiliateId: string | null;
  affiliateCode: string | null;
  approvalAuditLogId: string | null;
  marginGuard: MarginGuardResult | null;
  ruleJsonb: PromotionRuleJsonb | null;
  startsAt: string | null;
  endsAt: string | null;
  createdByActorType: string;
  approvedBy: string | null;
  approvedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

interface PromoFormState {
  id: string | null;
  code: string;
  name: string;
  description: string;
  discountType: PromoFormDiscountType;
  discountValue: string;
  maxDiscountVnd: string;
  minOrderVnd: string;
  usageLimit: string;
  perUserLimit: string;
  startsAt: string;
  endsAt: string;
  applicableSkusText: string;
  applicableSpuIds: string[];
  targetCategorySlugsText: string;
  status: 'ACTIVE' | 'INACTIVE' | 'PAUSED' | 'NHAP_AI';
  // Stage 8 v2 Rule Builder fields
  stackingGroup: PromotionStackingGroup;
  firstOrderOnly: boolean;
  minLoyaltyTier: '' | LoyaltyTier;
  autoApply: boolean;
  isPrivate: boolean;
  notifyEmailAfterSave: boolean;
  budgetCapVnd: string;
  minMarginGuardPct: string;
  campaignId: string;
  linkedAffiliateId: string;
  affiliateCode: string;
  // Structured rules (ruleJsonb)
  enableBxgy: boolean;
  bxgyBuyQty: string;
  bxgyGetQty: string;
  bxgyGetDiscountPct: string;
  bxgyTargetScope: 'ALL' | 'SAME_PRODUCT' | 'CATEGORY' | 'SKU_LIST';
  enableSpendTiers: boolean;
  spendTiers: SpendTierDraft[];
  enableDynamicCombo: boolean;
  comboMinDistinctItems: string;
  comboMinDistinctSlots: string;
  comboDiscountPct: string;
  comboDiscountVnd: string;
}

const formatDateTimeVi = (iso: string | null | undefined): string =>
  formatDateTimeViBase(iso, { emptyFallback: 'Không giới hạn' });

function toStringArray(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((x) => String(x).trim()).filter(Boolean);
  }
  return [];
}

function normalizeStackingGroup(raw: unknown, rawType: string): PromotionStackingGroup {
  const upper = String(raw ?? '').toUpperCase();
  if (upper === PromotionStackingGroup.SHIPPING) return PromotionStackingGroup.SHIPPING;
  if (upper === PromotionStackingGroup.EXCLUSIVE) return PromotionStackingGroup.EXCLUSIVE;
  if (upper === PromotionStackingGroup.PRODUCT) return PromotionStackingGroup.PRODUCT;
  return rawType.toUpperCase() === 'FREESHIP'
    ? PromotionStackingGroup.SHIPPING
    : PromotionStackingGroup.PRODUCT;
}

function normalizeLoyaltyTier(raw: unknown): LoyaltyTier | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  return normalizeContractLoyaltyTier(raw);
}

function normalizeRuleJsonb(raw: unknown): PromotionRuleJsonb | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return raw as PromotionRuleJsonb;
}

function normalizePromotion(raw: Record<string, unknown>): AdminPromotionItem {
  const rawType = String(
    raw.discountType ?? raw.type ?? raw.promoType ?? 'PERCENT',
  ).toUpperCase();
  const discountPercent =
    typeof raw.discountPercent === 'number' ? raw.discountPercent : null;
  const discountAmountVnd =
    typeof raw.discountAmountVnd === 'number' ? raw.discountAmountVnd : null;
  const rawDiscountValue =
    typeof raw.discountValue === 'number'
      ? raw.discountValue
      : discountPercent ?? discountAmountVnd ?? 0;

  const usageLimitRaw = raw.usageLimit ?? raw.maxUses;
  const usageLimit =
    typeof usageLimitRaw === 'number' && usageLimitRaw > 0
      ? usageLimitRaw
      : null;

  const budgetCapRaw = raw.budgetCapVnd;
  const budgetCapVnd =
    typeof budgetCapRaw === 'number' && budgetCapRaw > 0 ? budgetCapRaw : null;
  const budgetSpentVnd =
    typeof raw.budgetSpentVnd === 'number' && Number.isFinite(raw.budgetSpentVnd)
      ? Math.max(0, raw.budgetSpentVnd)
      : 0;
  const minMarginGuardPct =
    typeof raw.minMarginGuardPct === 'number' && Number.isFinite(raw.minMarginGuardPct)
      ? raw.minMarginGuardPct
      : null;

  const rawMarginGuard =
    raw.marginGuard && typeof raw.marginGuard === 'object' && !Array.isArray(raw.marginGuard)
      ? (raw.marginGuard as Record<string, unknown>)
      : null;
  const marginGuard: MarginGuardResult | null = rawMarginGuard
    ? {
        marginGuardPassed: Boolean(rawMarginGuard.marginGuardPassed),
        code:
          rawMarginGuard.code === 'MARGIN_GUARD_BLOCKED' ||
          rawMarginGuard.code === 'MARGIN_GUARD_HITL_REQUIRED'
            ? rawMarginGuard.code
            : undefined,
        message:
          typeof rawMarginGuard.message === 'string'
            ? rawMarginGuard.message
            : undefined,
      }
    : null;

  return {
    id: String(raw.id ?? ''),
    code: String(raw.code ?? ''),
    name: String(raw.name ?? raw.title ?? raw.code ?? 'Khuyến mãi'),
    description: typeof raw.description === 'string' ? raw.description : null,
    type: rawType,
    status: String(raw.status ?? 'ACTIVE').toUpperCase(),
    discountValue: Number.isFinite(rawDiscountValue) ? rawDiscountValue : 0,
    discountPercent,
    discountAmountVnd,
    maxDiscountVnd:
      typeof raw.maxDiscountVnd === 'number' && raw.maxDiscountVnd > 0
        ? raw.maxDiscountVnd
        : null,
    minOrderVnd:
      typeof raw.minOrderVnd === 'number' && Number.isFinite(raw.minOrderVnd)
        ? raw.minOrderVnd
        : 0,
    usageLimit,
    usedCount:
      typeof raw.usedCount === 'number' && Number.isFinite(raw.usedCount)
        ? raw.usedCount
        : 0,
    perUserLimit:
      typeof raw.perUserLimit === 'number' && raw.perUserLimit > 0
        ? raw.perUserLimit
        : null,
    applicableSkus: toStringArray(raw.applicableSkus ?? raw.targetSkuCodes),
    applicableSpuIds: toStringArray(
      raw.applicableSpuIds ?? raw.targetProductIds,
    ),
    targetCategorySlugs: toStringArray(raw.targetCategorySlugs),
    stackingGroup: normalizeStackingGroup(raw.stackingGroup, rawType),
    firstOrderOnly: Boolean(raw.firstOrderOnly),
    minLoyaltyTier: normalizeLoyaltyTier(raw.minLoyaltyTier),
    autoApply: Boolean(raw.autoApply),
    isPrivate: Boolean(raw.isPrivate),
    budgetCapVnd,
    budgetSpentVnd,
    minMarginGuardPct,
    campaignId: typeof raw.campaignId === 'string' ? raw.campaignId : null,
    linkedAffiliateId:
      typeof raw.linkedAffiliateId === 'string' ? raw.linkedAffiliateId : null,
    affiliateCode: typeof raw.affiliateCode === 'string' ? raw.affiliateCode : null,
    approvalAuditLogId:
      typeof raw.approvalAuditLogId === 'string' ? raw.approvalAuditLogId : null,
    marginGuard,
    ruleJsonb: normalizeRuleJsonb(raw.ruleJsonb),
    startsAt:
      typeof raw.startsAt === 'string'
        ? raw.startsAt
        : typeof raw.startAt === 'string'
          ? raw.startAt
          : null,
    endsAt:
      typeof raw.endsAt === 'string'
        ? raw.endsAt
        : typeof raw.endAt === 'string'
          ? raw.endAt
          : null,
    createdByActorType: String(raw.createdByActorType ?? 'USER').toUpperCase(),
    approvedBy: typeof raw.approvedBy === 'string' ? raw.approvedBy : null,
    approvedAt: typeof raw.approvedAt === 'string' ? raw.approvedAt : null,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : null,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
  };
}

function mapRawTypeToFormType(rawType: string): PromoFormDiscountType {
  const upper = rawType.toUpperCase();
  if (upper === 'PERCENT' || upper === 'PERCENTAGE') return 'PERCENTAGE';
  if (upper === 'FIXED' || upper === 'FIXED_AMOUNT') return 'FIXED_AMOUNT';
  if (upper === 'FREESHIP') return 'FREESHIP';
  if (upper === 'CLEARANCE_ODD_SIZE') return 'CLEARANCE_ODD_SIZE';
  if (upper === 'OUTFIT_COMBO') return 'OUTFIT_COMBO';
  if (upper === 'FLASH_SALE') return 'FLASH_SALE';
  return 'PERCENTAGE';
}

function isPercentagePromoType(type: string): boolean {
  const upper = type.toUpperCase();
  return (
    upper === 'PERCENT' ||
    upper === 'PERCENTAGE' ||
    upper === 'CLEARANCE_ODD_SIZE' ||
    upper === 'OUTFIT_COMBO'
  );
}

function formatDiscountSummary(item: AdminPromotionItem): string {
  const upper = item.type.toUpperCase();
  if (upper === 'FREESHIP') {
    return item.maxDiscountVnd
      ? `Miễn phí ship (tối đa ${FORMAT_VND(item.maxDiscountVnd)})`
      : 'Miễn phí vận chuyển';
  }
  if (
    isPercentagePromoType(upper) ||
    (upper === 'FLASH_SALE' && item.discountValue <= 100)
  ) {
    const pct = item.discountPercent ?? item.discountValue;
    return item.maxDiscountVnd
      ? `Giảm ${pct}% · tối đa ${FORMAT_VND(item.maxDiscountVnd)}`
      : `Giảm ${pct}%`;
  }
  const vnd = item.discountAmountVnd ?? item.discountValue;
  return `Giảm ${FORMAT_VND(vnd)}`;
}

const PROMO_TYPE_LABEL: Record<string, string> = {
  PERCENT: 'Phần trăm (%)',
  PERCENTAGE: 'Phần trăm (%)',
  FIXED: 'Số tiền cố định (₫)',
  FIXED_AMOUNT: 'Số tiền cố định (₫)',
  FREESHIP: 'Miễn phí vận chuyển',
  CLEARANCE_ODD_SIZE: 'Xả kho lẻ size (AI)',
  OUTFIT_COMBO: 'Combo phối đồ',
  FLASH_SALE: 'Khuyến mãi giờ vàng',
};

const PROMO_STATUS_LABEL: Record<string, string> = {
  PENDING_HITL_APPROVAL: 'Chờ quản trị duyệt',
  NHAP_AI: 'Nháp AI đề xuất',
  ACTIVE: 'Đang chạy',
  INACTIVE: 'Tạm ngưng',
  PAUSED: 'Tạm dừng',
  EXPIRED: 'Đã kết thúc',
  ARCHIVED: 'Đã lưu trữ',
};

const STACKING_GROUP_LABEL: Record<PromotionStackingGroup, string> = {
  [PromotionStackingGroup.PRODUCT]: 'Mã sản phẩm (ghép được miễn phí giao hàng)',
  [PromotionStackingGroup.SHIPPING]: 'Mã vận chuyển (miễn phí giao hàng)',
  [PromotionStackingGroup.EXCLUSIVE]: 'Mã độc quyền (không ghép mã khác)',
};

const POOL_OFFER_KIND_LABEL: Record<string, string> = {
  PUBLIC: 'Công khai',
  BIRTHDAY: 'Ví sinh nhật',
  CASHBACK: 'Ví hoàn tiền',
  CAMPAIGN: 'Ví chiến dịch',
};

const POOL_STATUS_LABEL: Record<string, string> = {
  AVAILABLE: 'Chưa dùng',
  ACTIVE: 'Đang chạy',
  REDEEMED: 'Đã sử dụng',
  USED: 'Đã sử dụng',
  EXPIRED: 'Đã kết thúc',
  REVOKED: 'Đã thu hồi',
};

const LOYALTY_TIER_LABEL_VI: Record<LoyaltyTier, string> = {
  SLEEPING: 'Tạm nghỉ',
  MEMBER: 'Thành viên',
  SILVER: 'VIP Bạc',
  GOLD: 'VIP Vàng',
  PLATINUM: 'VIP Bạch Kim',
  DIAMOND: 'VIP Kim Cương',
};

function formatPromoTargetLoyaltyVi(tier: LoyaltyTier | '' | null): string {
  if (!tier) return 'Tất cả khách hàng đăng ký nhận tin';
  return `Thành viên từ hạng ${LOYALTY_TIER_LABEL_VI[tier] ?? tier} trở lên`;
}

function extractSavedPromoId(raw: unknown, fallbackId: string | null): string {
  if (raw && typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    if (typeof rec.id === 'string' && rec.id.trim()) return rec.id.trim();
    const inner =
      rec.data && typeof rec.data === 'object'
        ? (rec.data as Record<string, unknown>)
        : null;
    if (typeof inner?.id === 'string' && inner.id.trim()) {
      return inner.id.trim();
    }
  }
  return fallbackId?.trim() || '';
}

function parsePromoEmailBroadcastResult(raw: unknown): {
  totalTargeted: number;
  sentCount: number;
} {
  const top = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  const rec =
    top?.data && typeof top.data === 'object'
      ? (top.data as Record<string, unknown>)
      : top;
  return {
    totalTargeted: Math.max(0, Math.round(Number(rec?.totalTargeted ?? 0) || 0)),
    sentCount: Math.max(0, Math.round(Number(rec?.sentCount ?? 0) || 0)),
  };
}

const EMPTY_FORM: PromoFormState = {
  id: null,
  code: '',
  name: '',
  description: '',
  discountType: 'PERCENTAGE',
  discountValue: '20',
  maxDiscountVnd: '200000',
  minOrderVnd: String(YAME_MIN_ONLINE_ORDER_VND),
  usageLimit: '200',
  perUserLimit: '1',
  startsAt: '',
  endsAt: '',
  applicableSkusText: '',
  applicableSpuIds: [],
  targetCategorySlugsText: '',
  status: 'ACTIVE',
  stackingGroup: PromotionStackingGroup.PRODUCT,
  firstOrderOnly: false,
  minLoyaltyTier: '',
  autoApply: false,
  isPrivate: false,
  notifyEmailAfterSave: false,
  budgetCapVnd: '',
  minMarginGuardPct: '15',
  campaignId: '',
  linkedAffiliateId: '',
  affiliateCode: '',
  enableBxgy: false,
  bxgyBuyQty: '2',
  bxgyGetQty: '1',
  bxgyGetDiscountPct: '100',
  bxgyTargetScope: 'ALL',
  enableSpendTiers: false,
  spendTiers: [
    { minSubtotalVnd: '297000', discountVnd: '30000', discountPct: '', maxDiscountVnd: '' },
  ],
  enableDynamicCombo: false,
  comboMinDistinctItems: '2',
  comboMinDistinctSlots: '2',
  comboDiscountPct: '10',
  comboDiscountVnd: '',
};

export function PromotionsTab({
  roles: rolesProp,
  session: sessionProp,
  mfaVerified = false,
  darkMode = false,
  onNotify,
  onRefreshOverview,
}: PromotionsTabProps) {
  const effectiveSession = sessionProp ?? getAdminSession();
  const roles = useMemo(
    () => rolesProp ?? effectiveSession?.user.roles ?? ([] as readonly Role[]),
    [rolesProp, effectiveSession],
  );
  const effectiveMfaVerified = Boolean(mfaVerified || effectiveSession?.mfaVerified);
  const hasSuperAdminHitlRole = useMemo(() => canApprovePromotionHitl(roles), [roles]);
  const canExecuteHitlApprove = hasSuperAdminHitlRole && effectiveMfaVerified;

  const canManagePromos = useMemo(
    () =>
      roles.includes(Role.SUPER_ADMIN) ||
      hasAnyAdminPermission(roles, [
        Permission.MARKETING_CAMPAIGN_MANAGE,
        Permission.CATALOG_PRODUCT_WRITE,
      ]),
    [roles],
  );
  const canApproveDrafts = useMemo(
    () =>
      roles.includes(Role.SUPER_ADMIN) ||
      hasAnyAdminPermission(roles, [
        Permission.MARKETING_CAMPAIGN_MANAGE,
        Permission.CATALOG_AI_APPROVE,
        Permission.CATALOG_PRODUCT_WRITE,
      ]),
    [roles],
  );

  const notify = useCallback(
    (payload: AdminTabNotifyPayload) => {
      if (onNotify) {
        onNotify(payload);
      } else {
        emitPortalToast(payload);
      }
    },
    [onNotify],
  );

  const [promotions, setPromotions] = useState<AdminPromotionItem[]>([]);
  const [products, setProducts] = useState<ProductSpuDto[]>([]);
  const [skuDirectory, setSkuDirectory] = useState<
    Array<{ skuCode: string; productName: string; colorName?: string; sizeCode?: string }>
  >([]);
  const [categoriesList, setCategoriesList] = useState<
    Array<{ slug: string; name: string }>
  >([]);
  const [skuQuickSearch, setSkuQuickSearch] = useState('');
  const [campaigns, setCampaigns] = useState<CampaignOption[]>([]);
  const [affiliates, setAffiliates] = useState<KolAffiliateDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Filters
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<PromoStatusFilter>('ALL');
  const [typeFilter, setTypeFilter] = useState<string>('ALL');

  // Action states
  const [approvingId, setApprovingId] = useState<string | null>(null);
  const [approvingHitlId, setApprovingHitlId] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [archivingId, setArchivingId] = useState<string | null>(null);
  const [confirmArchiveId, setConfirmArchiveId] = useState<string | null>(null);

  // Create / Edit Modal
  const [modalOpen, setModalOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [marginGuardWarning, setMarginGuardWarning] = useState<string | null>(null);
  const [form, setForm] = useState<PromoFormState>(EMPTY_FORM);
  const [spuSearch, setSpuSearch] = useState('');

  // Promotion Email Broadcast Confirmation Modal
  const [promoEmailTarget, setPromoEmailTarget] = useState<AdminPromotionItem | null>(null);
  const [promoEmailPreviewCount, setPromoEmailPreviewCount] = useState<number | null>(null);
  const [promoEmailPreviewLoading, setPromoEmailPreviewLoading] = useState(false);
  const [promoEmailSending, setPromoEmailSending] = useState(false);
  const [promoEmailError, setPromoEmailError] = useState<string | null>(null);

  // Single-Use Voucher Pool & Offer Wallet Modal
  const [poolPromo, setPoolPromo] = useState<AdminPromotionItem | null>(null);
  const [poolCodes, setPoolCodes] = useState<VoucherCodePoolDto[]>([]);
  const [poolLoading, setPoolLoading] = useState(false);
  const [poolGenerating, setPoolGenerating] = useState(false);
  const [poolCount, setPoolCount] = useState('25');
  const [poolPrefix, setPoolPrefix] = useState('');
  const [poolLength, setPoolLength] = useState('10');
  const [poolExpiresAt, setPoolExpiresAt] = useState('');
  const [poolOfferKind, setPoolOfferKind] = useState<VoucherOfferKind>(
    VoucherOfferKind.PUBLIC,
  );
  const [poolAssignedUserId, setPoolAssignedUserId] = useState('');
  const [poolCustomerSearch, setPoolCustomerSearch] = useState('');
  const [poolCustomerOptions, setPoolCustomerOptions] = useState<
    Array<{ id: string; label: string }>
  >([]);

  useEffect(() => {
    if (!poolPromo) return;
    let cancelled = false;
    const q = poolCustomerSearch.trim();
    const timer = window.setTimeout(() => {
      const qs = q ? `?q=${encodeURIComponent(q)}&limit=30` : '?limit=30';
      void adminFetch<unknown>(`/api/v1/admin/customers${qs}`).then((res) => {
        if (cancelled || !res.ok || !res.data) return;
        const rows = extractList<Record<string, unknown>>(res.data, [
          'items',
          'customers',
          'users',
          'list',
        ]);
        setPoolCustomerOptions(
          rows
            .map((r) => {
              const id = String(r.id ?? r.userId ?? '').trim();
              const name = String(r.fullName ?? r.name ?? '').trim();
              const email = String(r.email ?? '').trim();
              const phone = String(r.phone ?? '').trim();
              if (!id) return null;
              return {
                id,
                label: [name || 'Khách hàng', email, phone]
                  .filter(Boolean)
                  .join(' · '),
              };
            })
            .filter((x): x is { id: string; label: string } => Boolean(x)),
        );
      });
    }, 200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [poolPromo, poolCustomerSearch]);

  const loadPromotions = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    const [promoRes, prodRes, campRes, affRes, skuDirRes, catRes] =
      await Promise.all([
        adminFetch<unknown>('/api/v1/admin/promotions?limit=200'),
        adminFetch<unknown>('/api/v1/admin/products?limit=200&pageSize=200'),
        adminFetch<unknown>('/api/v1/admin/campaigns?limit=100'),
        adminFetch<unknown>('/api/v1/admin/affiliates?limit=200'),
        adminFetch<unknown>('/api/v1/admin/catalog/sku-directory'),
        adminFetch<unknown>('/api/v1/admin/categories'),
      ]);

    if (skuDirRes.ok && skuDirRes.data) {
      const rawSkus = extractList<Record<string, unknown>>(skuDirRes.data, [
        'items',
        'skus',
        'directory',
        'list',
      ]);
      setSkuDirectory(
        rawSkus
          .map((s) => ({
            skuCode: String(s.skuCode ?? '').trim(),
            productName: String(s.productName ?? '').trim(),
            colorName:
              typeof s.colorName === 'string' ? s.colorName : undefined,
            sizeCode: typeof s.sizeCode === 'string' ? s.sizeCode : undefined,
          }))
          .filter((s) => s.skuCode.length > 0),
      );
    }

    if (catRes.ok && catRes.data) {
      const rawCats = extractList<Record<string, unknown>>(catRes.data, [
        'items',
        'categories',
        'list',
      ]);
      setCategoriesList(
        rawCats
          .map((c) => ({
            slug: String(c.slug ?? '').trim(),
            name: String(c.name ?? c.slug ?? '').trim(),
          }))
          .filter((c) => c.slug.length > 0),
      );
    }

    if (promoRes.ok) {
      const rawItems = extractList<Record<string, unknown>>(promoRes.data, [
        'items',
        'promotions',
        'list',
      ]);
      setPromotions(rawItems.map(normalizePromotion));
    } else {
      setErrorMsg(
        promoRes.error?.message ||
          'Chưa thể tải danh sách khuyến mãi và mã ưu đãi.',
      );
    }

    if (prodRes.ok) {
      setProducts(
        extractList<ProductSpuDto>(prodRes.data, ['items', 'products', 'list']),
      );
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

    if (affRes.ok) {
      setAffiliates(
        extractList<KolAffiliateDto>(affRes.data, ['items', 'affiliates', 'list']),
      );
    }

    setLoading(false);
  }, []);

  useEffect(() => {
    void loadPromotions();
  }, [loadPromotions]);

  const aiDrafts = useMemo(
    () => promotions.filter((p) => p.status === 'NHAP_AI'),
    [promotions],
  );
  const pendingHitlPromos = useMemo(
    () => promotions.filter((p) => p.status === 'PENDING_HITL_APPROVAL'),
    [promotions],
  );

  const campaignNameById = useMemo(() => {
    const map = new Map<string, string>();
    campaigns.forEach((c) => map.set(c.id, c.name));
    return map;
  }, [campaigns]);

  const affiliateById = useMemo(() => {
    const map = new Map<string, KolAffiliateDto>();
    affiliates.forEach((a) => map.set(a.id, a));
    return map;
  }, [affiliates]);

  const filteredPromotions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return promotions.filter((item) => {
      if (statusFilter !== 'ALL' && item.status !== statusFilter) return false;
      if (typeFilter !== 'ALL') {
        const normalized = mapRawTypeToFormType(item.type);
        if (item.type !== typeFilter && normalized !== typeFilter) return false;
      }
      if (q) {
        const hay = `${item.code} ${item.name} ${item.description ?? ''} ${item.applicableSkus.join(' ')} ${item.targetCategorySlugs.join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [promotions, searchQuery, statusFilter, typeFilter]);

  const kpis = useMemo(() => {
    const total = promotions.length;
    const active = promotions.filter((p) => p.status === 'ACTIVE').length;
    const drafts = aiDrafts.length;
    const totalUsed = promotions.reduce((acc, p) => acc + p.usedCount, 0);
    return { total, active, drafts, totalUsed };
  }, [promotions, aiDrafts]);

  const filteredSpus = useMemo(() => {
    const q = spuSearch.trim().toLowerCase();
    if (!q) return products;
    return products.filter((p) =>
      `${p.name} ${p.slug} ${p.categorySlug}`.toLowerCase().includes(q),
    );
  }, [products, spuSearch]);

  const aiDraftsPag = usePagination(aiDrafts, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [aiDrafts.length],
  });
  const pendingHitlPag = usePagination(pendingHitlPromos, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [pendingHitlPromos.length],
  });
  const promosPag = usePagination(filteredPromotions, {
    defaultPageSize: 15,
    resetDeps: [searchQuery, statusFilter, typeFilter],
  });
  const spuPickerPag = usePagination(filteredSpus, {
    defaultPageSize: 10,
    resetDeps: [spuSearch, modalOpen],
  });
  const poolCodesPag = usePagination(poolCodes, {
    defaultPageSize: 10,
    resetDeps: [poolPromo?.id],
  });

  const poolCustomerLabelById = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of poolCustomerOptions) {
      map.set(c.id, c.label);
    }
    return map;
  }, [poolCustomerOptions]);

  const formatVoucherPoolUsageRefVi = useCallback(
    (pc: VoucherCodePoolDto): string => {
      const rawRecord = pc as unknown as Record<string, unknown>;
      const explicitOrderCode =
        typeof rawRecord.redeemedOrderCode === 'string' &&
        rawRecord.redeemedOrderCode.trim()
          ? rawRecord.redeemedOrderCode.trim()
          : typeof rawRecord.orderCode === 'string' &&
              rawRecord.orderCode.trim()
            ? rawRecord.orderCode.trim()
            : '';
      if (explicitOrderCode) {
        return `Đơn ${explicitOrderCode}`;
      }
      if (pc.redeemedOrderId) {
        const trimmedOrder = pc.redeemedOrderId.trim();
        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(trimmedOrder);
        return isUuid
          ? `Đơn #${trimmedOrder.slice(0, 8).toUpperCase()}`
          : `Đơn ${trimmedOrder}`;
      }
      const explicitCustomerName =
        typeof rawRecord.assignedCustomerName === 'string' &&
        rawRecord.assignedCustomerName.trim()
          ? rawRecord.assignedCustomerName.trim()
          : typeof rawRecord.customerName === 'string' &&
              rawRecord.customerName.trim()
            ? rawRecord.customerName.trim()
            : '';
      if (explicitCustomerName) {
        return `Khách: ${explicitCustomerName}`;
      }
      if (pc.assignedUserId) {
        const trimmedUser = pc.assignedUserId.trim();
        const matchedCustomer = poolCustomerLabelById.get(trimmedUser);
        if (matchedCustomer) {
          const shortCustomer = matchedCustomer.split(' · ')[0] || matchedCustomer;
          return `Khách: ${shortCustomer}`;
        }
        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(trimmedUser);
        return isUuid
          ? `Khách #${trimmedUser.slice(0, 8).toUpperCase()}`
          : `Khách: ${trimmedUser}`;
      }
      return 'Chưa sử dụng';
    },
    [poolCustomerLabelById],
  );

  const openCreateModal = () => {
    setForm(EMPTY_FORM);
    setFormError(null);
    setMarginGuardWarning(null);
    setSpuSearch('');
    setModalOpen(true);
  };

  const openEditModal = (item: AdminPromotionItem) => {
    const formType = mapRawTypeToFormType(item.type);
    const statusCandidate =
      item.status === 'ACTIVE' ||
      item.status === 'INACTIVE' ||
      item.status === 'PAUSED' ||
      item.status === 'NHAP_AI'
        ? item.status
        : 'INACTIVE';

    const rule = item.ruleJsonb;
    const bxgy = rule?.bxgy ?? null;
    const spendTiers = Array.isArray(rule?.spendTiers) ? rule.spendTiers : [];
    const combo = rule?.dynamicCombo ?? null;

    setForm({
      id: item.id,
      code: item.code,
      name: item.name,
      description: item.description ?? '',
      discountType: formType,
      discountValue: String(item.discountValue || 0),
      maxDiscountVnd: item.maxDiscountVnd ? String(item.maxDiscountVnd) : '',
      minOrderVnd: String(item.minOrderVnd ?? 0),
      usageLimit: item.usageLimit ? String(item.usageLimit) : '',
      perUserLimit: item.perUserLimit ? String(item.perUserLimit) : '',
      startsAt: toLocalDateTimeInput(item.startsAt),
      endsAt: toLocalDateTimeInput(item.endsAt),
      applicableSkusText: item.applicableSkus.join(', '),
      applicableSpuIds: [...item.applicableSpuIds],
      targetCategorySlugsText: item.targetCategorySlugs.join(', '),
      status: statusCandidate,
      stackingGroup: item.stackingGroup,
      firstOrderOnly: item.firstOrderOnly,
      minLoyaltyTier: item.minLoyaltyTier ?? '',
      autoApply: item.autoApply,
      isPrivate: item.isPrivate,
      notifyEmailAfterSave: false,
      budgetCapVnd: item.budgetCapVnd ? String(item.budgetCapVnd) : '',
      minMarginGuardPct:
        item.minMarginGuardPct !== null ? String(item.minMarginGuardPct) : '',
      campaignId: item.campaignId ?? '',
      linkedAffiliateId: item.linkedAffiliateId ?? '',
      affiliateCode: item.affiliateCode ?? '',
      enableBxgy: Boolean(bxgy),
      bxgyBuyQty: String(bxgy?.buyQty ?? 2),
      bxgyGetQty: String(bxgy?.getQty ?? 1),
      bxgyGetDiscountPct: String(bxgy?.getDiscountPct ?? 100),
      bxgyTargetScope: bxgy?.targetScope ?? 'ALL',
      enableSpendTiers: spendTiers.length > 0,
      spendTiers:
        spendTiers.length > 0
          ? spendTiers.map((t) => ({
              minSubtotalVnd: String(t.minSubtotalVnd),
              discountVnd: t.discountVnd !== undefined ? String(t.discountVnd) : '',
              discountPct: t.discountPct !== undefined ? String(t.discountPct) : '',
              maxDiscountVnd: t.maxDiscountVnd ? String(t.maxDiscountVnd) : '',
            }))
          : EMPTY_FORM.spendTiers,
      enableDynamicCombo: Boolean(combo),
      comboMinDistinctItems: String(combo?.minDistinctItems ?? 2),
      comboMinDistinctSlots: String(combo?.minDistinctSlots ?? 2),
      comboDiscountPct: combo?.discountPct !== undefined ? String(combo.discountPct) : '',
      comboDiscountVnd: combo?.discountVnd !== undefined ? String(combo.discountVnd) : '',
    });
    setFormError(null);
    setMarginGuardWarning(null);
    setSpuSearch('');
    setModalOpen(true);
  };

  const handleToggleSpu = (spuId: string) => {
    setForm((prev) => ({
      ...prev,
      applicableSpuIds: prev.applicableSpuIds.includes(spuId)
        ? prev.applicableSpuIds.filter((id) => id !== spuId)
        : [...prev.applicableSpuIds, spuId],
    }));
  };

  const handleSavePromotion = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canManagePromos) return;
    setFormError(null);
    setMarginGuardWarning(null);

    const code = form.code.trim().toUpperCase().replace(/\s+/g, '');
    const name = form.name.trim();
    if (code.length < 3) {
      setFormError('Mã voucher phải có ít nhất 3 ký tự (không chứa khoảng trắng).');
      return;
    }
    if (name.length < 2) {
      setFormError('Tên chiến dịch không được để trống.');
      return;
    }

    const numericDiscount = Number(form.discountValue || 0);
    const isPercent =
      form.discountType === 'PERCENTAGE' ||
      form.discountType === 'CLEARANCE_ODD_SIZE' ||
      form.discountType === 'OUTFIT_COMBO';
    if (isPercent && (numericDiscount <= 0 || numericDiscount > 100)) {
      setFormError('Phần trăm giảm giá phải nằm trong khoảng 1% – 100%.');
      return;
    }
    if (form.discountType === 'FIXED_AMOUNT' && numericDiscount <= 0) {
      setFormError('Số tiền giảm cố định phải lớn hơn 0₫.');
      return;
    }

    const startsIso = toIsoOrNull(form.startsAt);
    const endsIso = toIsoOrNull(form.endsAt);
    if (startsIso && endsIso && new Date(endsIso) <= new Date(startsIso)) {
      setFormError('Thời điểm kết thúc phải sau thời điểm bắt đầu.');
      return;
    }

    const skuList = form.applicableSkusText
      .split(/[,\n]+/)
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
    const categorySlugs = form.targetCategorySlugsText
      .split(/[,\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    const mappedPromoType =
      form.discountType === 'PERCENTAGE'
        ? 'PERCENT'
        : form.discountType === 'FIXED_AMOUNT'
          ? 'FIXED'
          : form.discountType;

    const maxDiscountNum = form.maxDiscountVnd.trim()
      ? Math.max(0, Math.round(Number(form.maxDiscountVnd)))
      : null;
    const minOrderNum = Math.max(0, Math.round(Number(form.minOrderVnd || 0)));
    const usageLimitNum = form.usageLimit.trim()
      ? Math.max(1, Math.round(Number(form.usageLimit)))
      : null;
    const perUserLimitNum = form.perUserLimit.trim()
      ? Math.max(1, Math.round(Number(form.perUserLimit)))
      : null;
    const budgetCapNum = form.budgetCapVnd.trim()
      ? Math.max(0, Math.round(Number(form.budgetCapVnd)))
      : null;
    const marginGuardNum = form.minMarginGuardPct.trim()
      ? Math.min(95, Math.max(0, Number(form.minMarginGuardPct)))
      : null;

    // Build structured ruleJsonb
    const ruleJsonb: Record<string, unknown> = {
      firstOrderOnly: form.firstOrderOnly,
      minLoyaltyTier: form.minLoyaltyTier || null,
      autoApply: form.autoApply,
      ...(categorySlugs.length > 0 ? { targetCategorySlugs: categorySlugs } : {}),
    };

    if (form.enableBxgy) {
      ruleJsonb.bxgy = {
        buyQty: Math.max(1, Math.round(Number(form.bxgyBuyQty || 2))),
        getQty: Math.max(1, Math.round(Number(form.bxgyGetQty || 1))),
        getDiscountPct: Math.min(100, Math.max(1, Number(form.bxgyGetDiscountPct || 100))),
        targetScope: form.bxgyTargetScope,
      };
    }

    if (form.enableSpendTiers) {
      const parsedTiers = form.spendTiers
        .map((t) => {
          const minSub = Math.round(Number(t.minSubtotalVnd || 0));
          const dVnd = t.discountVnd.trim() ? Math.round(Number(t.discountVnd)) : undefined;
          const dPct = t.discountPct.trim() ? Number(t.discountPct) : undefined;
          const maxD = t.maxDiscountVnd.trim() ? Math.round(Number(t.maxDiscountVnd)) : null;
          if (minSub <= 0 || (dVnd === undefined && dPct === undefined)) return null;
          return {
            minSubtotalVnd: minSub,
            ...(dVnd !== undefined ? { discountVnd: Math.max(0, dVnd) } : {}),
            ...(dPct !== undefined ? { discountPct: Math.min(100, Math.max(0, dPct)) } : {}),
            ...(maxD !== null ? { maxDiscountVnd: Math.max(0, maxD) } : {}),
          };
        })
        .filter((x): x is NonNullable<typeof x> => Boolean(x))
        .sort((a, b) => a.minSubtotalVnd - b.minSubtotalVnd);
      if (parsedTiers.length > 0) {
        ruleJsonb.spendTiers = parsedTiers;
      }
    }

    if (form.enableDynamicCombo) {
      ruleJsonb.dynamicCombo = {
        minDistinctItems: Math.max(2, Math.round(Number(form.comboMinDistinctItems || 2))),
        minDistinctSlots: Math.max(2, Math.round(Number(form.comboMinDistinctSlots || 2))),
        ...(form.comboDiscountPct.trim()
          ? { discountPct: Math.min(100, Math.max(0, Number(form.comboDiscountPct))) }
          : {}),
        ...(form.comboDiscountVnd.trim()
          ? { discountVnd: Math.max(0, Math.round(Number(form.comboDiscountVnd))) }
          : {}),
      };
    }

    const payload: Record<string, unknown> = {
      code,
      name,
      title: name,
      description: form.description.trim() || null,
      discountType: form.discountType,
      type: mappedPromoType,
      discountValue:
        form.discountType === 'FREESHIP'
          ? maxDiscountNum ?? 35000
          : Math.round(numericDiscount),
      ...(isPercent
        ? { discountPercent: Math.round(numericDiscount) }
        : form.discountType === 'FIXED_AMOUNT'
          ? { discountAmountVnd: Math.round(numericDiscount) }
          : {}),
      maxDiscountVnd: maxDiscountNum,
      minOrderVnd: minOrderNum,
      ...(usageLimitNum
        ? { usageLimit: usageLimitNum, maxUses: usageLimitNum }
        : {}),
      ...(perUserLimitNum ? { perUserLimit: perUserLimitNum } : {}),
      startsAt: startsIso,
      endsAt: endsIso,
      applicableSkus: skuList,
      targetSkuCodes: skuList,
      applicableSpuIds: form.applicableSpuIds,
      targetProductIds: form.applicableSpuIds,
      targetCategorySlugs: categorySlugs,
      stackingGroup: form.stackingGroup,
      firstOrderOnly: form.firstOrderOnly,
      minLoyaltyTier: form.minLoyaltyTier || null,
      autoApply: form.autoApply,
      isPrivate: form.isPrivate,
      budgetCapVnd: budgetCapNum,
      minMarginGuardPct: marginGuardNum,
      campaignId: form.campaignId || null,
      linkedAffiliateId: form.linkedAffiliateId || null,
      affiliateCode: form.affiliateCode.trim().toUpperCase() || null,
      ruleJsonb,
      status: form.status,
    };

    setSaving(true);
    const isEdit = Boolean(form.id);
    const endpoint = isEdit
      ? `/api/v1/admin/promotions/${encodeURIComponent(form.id!)}`
      : '/api/v1/admin/promotions';

    const res = await adminFetch<Record<string, unknown>>(endpoint, {
      method: isEdit ? 'PATCH' : 'POST',
      body: JSON.stringify(payload),
    });

    if (res.ok) {
      const savedData = res.data;
      const savedId = extractSavedPromoId(savedData, form.id);
      const savedStatus = String(savedData?.status ?? form.status).toUpperCase();
      const mg =
        savedData?.marginGuard && typeof savedData.marginGuard === 'object'
          ? (savedData.marginGuard as MarginGuardResult)
          : null;
      const shouldNotifyEmail =
        form.notifyEmailAfterSave &&
        !form.isPrivate &&
        savedStatus === 'ACTIVE' &&
        mg?.code !== 'MARGIN_GUARD_HITL_REQUIRED' &&
        Boolean(savedId);

      if (shouldNotifyEmail) {
        const mailRes = await adminFetch<Record<string, unknown>>(
          `/bff/v1/admin/promotions/${encodeURIComponent(savedId)}/notify-email`,
          {
            method: 'POST',
            body: JSON.stringify({ bypassQuietHours: true }),
            timeoutMs: 90_000,
          },
        );
        setSaving(false);
        setModalOpen(false);
        if (mailRes.ok) {
          const stats = parsePromoEmailBroadcastResult(mailRes.data);
          notify({
            kind: 'success',
            title: 'ĐÃ LƯU & GỬI EMAIL KHUYẾN MÃI',
            message: `Đã lưu mã ${code} và gửi email thông báo tới ${stats.sentCount} khách hàng.`,
          });
        } else {
          notify({
            kind: 'error',
            title: 'ĐÃ LƯU NHƯNG CHƯA GỬI ĐƯỢC EMAIL',
            message:
              mailRes.error?.message ||
              `Chương trình ${code} đã lưu nhưng chưa thể gửi email thông báo lúc này.`,
          });
        }
      } else {
        setSaving(false);
        setModalOpen(false);
        if (savedStatus === 'PENDING_HITL_APPROVAL' || mg?.code === 'MARGIN_GUARD_HITL_REQUIRED') {
          notify({
            kind: 'info',
            title: 'CHỜ QUẢN TRỊ PHÊ DUYỆT BIÊN LỢI NHUẬN',
            message:
              mg?.message ||
              `Mã ${code} chạm ngưỡng biên lợi nhuận tối thiểu và đang chờ ${formatRoleLabelVi(Role.SUPER_ADMIN)} phê duyệt trước khi kích hoạt.`,
          });
        } else {
          notify({
            kind: 'success',
            title: isEdit ? 'ĐÃ CẬP NHẬT KHUYẾN MÃI' : 'ĐÃ TẠO MÃ ƯU ĐÃI MỚI',
            message: isEdit
              ? `Đã cập nhật chương trình ${code} và đồng bộ lên trang bán hàng.`
              : `Đã tạo mã ưu đãi ${code} thành công.`,
          });
        }
      }
      await loadPromotions();
      onRefreshOverview?.();
    } else {
      setSaving(false);
      const errCode = String(res.error?.code ?? '').toUpperCase();
      const errMsg = res.error?.message ?? '';
      if (
        errCode === 'MARGIN_GUARD_BLOCKED' ||
        errCode === 'MARGIN_GUARD_HITL_REQUIRED' ||
        errMsg.toUpperCase().includes('MARGIN_GUARD')
      ) {
        setMarginGuardWarning(
          errMsg ||
            `Mức chiết khấu chạm chốt chặn bảo vệ biên lợi nhuận. Vui lòng điều chỉnh mức giảm hoặc trình ${formatRoleLabelVi(Role.SUPER_ADMIN)} phê duyệt.`,
        );
      } else {
        setFormError(
          errMsg ||
            (isEdit
              ? 'Không thể cập nhật khuyến mãi.'
              : 'Không thể tạo mã khuyến mãi mới.'),
        );
      }
    }
  };

  const handleApproveHitlMarginGuard = async (item: AdminPromotionItem) => {
    if (!canExecuteHitlApprove) {
      notify({
        kind: 'error',
        title: 'YÊU CẦU QUYỀN PHÊ DUYỆT CAO NHẤT',
        message: `Chỉ ${formatRoleLabelVi(Role.SUPER_ADMIN)} đã xác thực 2 bước mới được phê duyệt mã ưu đãi biên lãi thấp.`,
      });
      return;
    }
    setApprovingHitlId(item.id);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/promotions/${encodeURIComponent(item.id)}/approve-hitl`,
      {
        method: 'POST',
        body: JSON.stringify({
          note: `Phê duyệt vượt ngưỡng biên lợi nhuận cho mã ${item.code}`,
        }),
      },
    );
    setApprovingHitlId(null);
    if (res.ok) {
      notify({
        kind: 'success',
        title: 'ĐÃ PHÊ DUYỆT & KÍCH HOẠT MÃ ƯU ĐÃI',
        message: `Đã phê duyệt và kích hoạt mã ${item.code} trên trang bán hàng.`,
      });
      await loadPromotions();
      onRefreshOverview?.();
    } else {
      notify({
        kind: 'error',
        title: 'PHÊ DUYỆT THẤT BẠI',
        message:
          res.error?.message ||
          `Không thể phê duyệt mã ${item.code} (vui lòng kiểm tra xác thực 2 bước).`,
      });
    }
  };

  const handleApproveDraft = async (item: AdminPromotionItem) => {
    if (!canApproveDrafts) return;
    setApprovingId(item.id);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/promotions/${encodeURIComponent(item.id)}/approve-draft`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    );
    setApprovingId(null);

    if (res.ok) {
      notify({
        kind: 'success',
        title: 'ĐÃ PHÊ DUYỆT CHIẾN DỊCH AI',
        message: `Đã kích hoạt chiến dịch ${item.code} (Nháp AI đề xuất → Đang chạy) và đồng bộ ngay ngoài cửa hàng.`,
      });
      await loadPromotions();
      onRefreshOverview?.();
    } else {
      const isMarginBlocked =
        String(res.error?.code ?? '').toUpperCase() === 'MARGIN_GUARD_BLOCKED' ||
        String(res.error?.message ?? '').toUpperCase().includes('MARGIN_GUARD_BLOCKED');
      notify({
        kind: 'error',
        title: isMarginBlocked ? 'CHẠM NGƯỠNG BIÊN LỢI NHUẬN' : 'PHÊ DUYỆT THẤT BẠI',
        message:
          res.error?.message ||
          `Không thể phê duyệt chiến dịch ${item.code}.`,
      });
    }
  };

  const handleToggleActive = async (item: AdminPromotionItem) => {
    if (!canManagePromos || item.status === 'NHAP_AI') return;
    const nextStatus = item.status === 'ACTIVE' ? 'PAUSED' : 'ACTIVE';
    setTogglingId(item.id);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/promotions/${encodeURIComponent(item.id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ status: nextStatus, isActive: nextStatus === 'ACTIVE' }),
      },
    );
    setTogglingId(null);

    if (res.ok) {
      notify({
        kind: 'info',
        title: 'TRẠNG THÁI MÃ KHUYẾN MÃI',
        message: `Đã chuyển ${item.code} sang trạng thái ${PROMO_STATUS_LABEL[nextStatus] ?? nextStatus}.`,
      });
      await loadPromotions();
      onRefreshOverview?.();
    } else {
      notify({
        kind: 'error',
        title: 'LỖI CẬP NHẬT',
        message: res.error?.message || 'Không thể thay đổi trạng thái khuyến mãi.',
      });
    }
  };

  const handleArchivePromotion = async (item: AdminPromotionItem) => {
    if (!canManagePromos) return;
    setArchivingId(item.id);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/promotions/${encodeURIComponent(item.id)}`,
      {
        method: 'DELETE',
      },
    );
    setArchivingId(null);
    setConfirmArchiveId(null);

    if (res.ok) {
      notify({
        kind: 'success',
        title: 'LƯU TRỮ KHUYẾN MÃI',
        message: `Đã vô hiệu hóa / lưu trữ mã ${item.code}.`,
      });
      await loadPromotions();
      onRefreshOverview?.();
    } else {
      notify({
        kind: 'error',
        title: 'LƯU TRỮ THẤT BẠI',
        message: res.error?.message || 'Không thể lưu trữ mã khuyến mãi.',
      });
    }
  };

  const openPromoEmailModal = async (item: AdminPromotionItem) => {
    if (!canManagePromos || item.isPrivate || item.status !== 'ACTIVE') return;
    setPromoEmailTarget(item);
    setPromoEmailPreviewCount(null);
    setPromoEmailError(null);
    setPromoEmailPreviewLoading(true);
    const res = await adminFetch<Record<string, unknown>>(
      `/bff/v1/admin/promotions/${encodeURIComponent(item.id)}/notify-email`,
      {
        method: 'POST',
        body: JSON.stringify({
          bypassQuietHours: true,
          dryRunCountOnly: true,
        }),
        timeoutMs: 15_000,
      },
    );
    setPromoEmailPreviewLoading(false);
    if (res.ok) {
      const stats = parsePromoEmailBroadcastResult(res.data);
      setPromoEmailPreviewCount(stats.totalTargeted);
    } else {
      setPromoEmailError(
        res.error?.message ||
          'Chưa thể kiểm tra số lượng khách hàng đủ điều kiện nhận email.',
      );
    }
  };

  const handleConfirmSendPromoEmail = async (
    event: FormEvent<HTMLFormElement>,
  ) => {
    event.preventDefault();
    if (!canManagePromos || !promoEmailTarget) return;
    setPromoEmailSending(true);
    setPromoEmailError(null);
    const res = await adminFetch<Record<string, unknown>>(
      `/bff/v1/admin/promotions/${encodeURIComponent(promoEmailTarget.id)}/notify-email`,
      {
        method: 'POST',
        body: JSON.stringify({
          bypassQuietHours: true,
          dryRunCountOnly: false,
        }),
        timeoutMs: 90_000,
      },
    );
    setPromoEmailSending(false);
    if (res.ok) {
      const stats = parsePromoEmailBroadcastResult(res.data);
      const sentCode = promoEmailTarget.code;
      setPromoEmailTarget(null);
      notify({
        kind: 'success',
        title: 'ĐÃ GỬI EMAIL KHUYẾN MÃI',
        message: `Đã gửi email thông báo mã ưu đãi ${sentCode} tới ${stats.sentCount} khách hàng.`,
      });
    } else {
      setPromoEmailError(
        res.error?.message ||
          'Không thể gửi email thông báo chương trình khuyến mãi.',
      );
    }
  };

  // --- Single-Use Voucher Pool Handlers ---
  const loadPoolCodes = useCallback(async (promotionId: string) => {
    setPoolLoading(true);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/promotions/${encodeURIComponent(promotionId)}/codes?limit=500`,
    );
    if (res.ok) {
      setPoolCodes(extractList<VoucherCodePoolDto>(res.data, ['items', 'codes', 'list']));
    } else {
      setPoolCodes([]);
    }
    setPoolLoading(false);
  }, []);

  const openPoolModal = (item: AdminPromotionItem) => {
    setPoolPromo(item);
    setPoolPrefix(item.code.slice(0, 8).toUpperCase());
    setPoolCount('25');
    setPoolLength('10');
    setPoolOfferKind(VoucherOfferKind.PUBLIC);
    setPoolAssignedUserId('');
    setPoolExpiresAt(toLocalDateTimeInput(item.endsAt));
    void loadPoolCodes(item.id);
  };

  const handleGeneratePoolCodes = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!poolPromo || !canManagePromos) return;
    const count = Math.min(10000, Math.max(1, Math.round(Number(poolCount || 10))));
    const length = Math.min(32, Math.max(6, Math.round(Number(poolLength || 10))));
    setPoolGenerating(true);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/promotions/${encodeURIComponent(poolPromo.id)}/generate-codes`,
      {
        method: 'POST',
        body: JSON.stringify({
          count,
          prefix: poolPrefix.trim().toUpperCase() || undefined,
          length,
          offerKind: poolOfferKind,
          assignedUserId: poolAssignedUserId.trim() || undefined,
          expiresAt: toIsoOrNull(poolExpiresAt),
        }),
      },
    );
    setPoolGenerating(false);
    if (res.ok) {
      notify({
        kind: 'success',
        title: 'ĐÃ PHÁT HÀNH KHO MÃ ĐƠN',
        message: `Đã phát hành thêm ${count} mã dùng 1 lần cho chiến dịch ${poolPromo.code}.`,
      });
      await loadPoolCodes(poolPromo.id);
    } else {
      notify({
        kind: 'error',
        title: 'SINH MÃ THẤT BẠI',
        message: res.error?.message || 'Không thể sinh kho mã voucher đơn.',
      });
    }
  };

  const handleExportPoolCsv = () => {
    if (!poolPromo || poolCodes.length === 0) return;
    downloadUtf8BomCsv(
      `tryvibe-voucher-pool-${poolPromo.code.toLowerCase()}.csv`,
      ['Ma_Voucher', 'Chien_Dich', 'Trang_Thai', 'Don_Hang_Da_Dung', 'Het_Han', 'Ngay_Tao'],
      poolCodes.map((c) => [
        c.code,
        poolPromo.code,
        c.status,
        c.redeemedOrderId ?? '',
        c.expiresAt ?? '',
        c.createdAt,
      ]),
    );
    notify({
      kind: 'info',
      title: 'XUẤT CSV UTF-8 BOM',
      message: `Đã tải xuống ${poolCodes.length} mã dùng 1 lần của ${poolPromo.code}.`,
    });
  };

  // Theme tokens
  const cardCls = 'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text)]';
  const subCardCls = 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]';
  const mutedCls = 'text-[var(--adm-text-muted)]';
  const secondaryCls = 'text-[var(--adm-text-muted)]';
  const goldTextCls = 'text-[var(--adm-text)]';
  const inputCls = 'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text)] placeholder:text-[var(--adm-text-muted)] focus:border-[var(--adm-text)]';
  const tableHeadCls = 'border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]';
  const rowHoverCls = 'hover:bg-[var(--adm-surface-subtle)]';

  const getStatusBadgeCls = (status: string): string => {
    if (status === 'PENDING_HITL_APPROVAL' || status === 'NHAP_AI') {
      return 'border-amber-500/40 bg-amber-500/15 text-amber-800 dark:text-amber-300';
    }
    if (status === 'ACTIVE') {
      return 'border-emerald-500/40 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300';
    }
    if (status === 'PAUSED' || status === 'INACTIVE') {
      return 'border-amber-500/40 bg-amber-500/15 text-amber-800 dark:text-amber-300';
    }
    if (status === 'EXPIRED') {
      return 'border-rose-500/35 bg-rose-500/15 text-rose-700 dark:text-rose-300';
    }
    return 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]';
  };

  return (
    <div data-testid="promotions-tab" className="space-y-4">
      {/* Compact ~56px 1-Line Header + Inline KPIs */}
      <section className={`rounded-2xl border px-4 py-3 ${cardCls}`}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2.5">
            <h2 className="text-lg font-semibold tracking-tight">
              Mã khuyến mãi, Voucher &amp; Duyệt đề xuất AI
            </h2>
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              <span className={`whitespace-nowrap rounded-full border px-2.5 py-0.5 font-medium tabular-nums ${subCardCls}`}>
                Tổng mã: <strong><AnimatedTelemetryNumber value={kpis.total} /></strong>
              </span>
              <span className="whitespace-nowrap rounded-full border border-emerald-500/35 bg-emerald-500/12 px-2.5 py-0.5 font-medium text-emerald-700 tabular-nums dark:text-emerald-300">
                Đang chạy: <strong><AnimatedTelemetryNumber value={kpis.active} /></strong>
              </span>
              <span className="whitespace-nowrap rounded-full border border-amber-500/35 bg-amber-500/15 px-2.5 py-0.5 font-medium text-amber-800 tabular-nums dark:text-amber-300">
                Nháp AI đề xuất: <strong><AnimatedTelemetryNumber value={kpis.drafts} /></strong>
              </span>
              <span className={`whitespace-nowrap rounded-full border px-2.5 py-0.5 font-medium tabular-nums ${subCardCls}`}>
                Lượt đã dùng: <strong><AnimatedTelemetryNumber value={kpis.totalUsed} /></strong>
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void loadPromotions()}
              disabled={loading}
              className="rounded-lg border border-[var(--adm-border-strong)] px-3 py-1.5 text-xs font-medium transition-colors hover:bg-[var(--adm-surface-subtle)] disabled:opacity-50"
            >
              {loading ? 'Đang tải...' : 'Làm mới'}
            </button>
            {canManagePromos ? (
              <button
                type="button"
                data-testid="promo-create-open-btn"
                onClick={openCreateModal}
                className="rounded-lg bg-[var(--adm-text)] px-4 py-1.5 text-xs font-semibold text-[var(--adm-surface)] transition-opacity hover:opacity-90"
              >
                + Tạo mã khuyến mãi mới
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
      </section>

      {/* Highlighted Margin Guard Queue */}
      {pendingHitlPromos.length > 0 ? (
        <section
          data-testid="promo-pending-hitl-banner"
          className="rounded-2xl border border-amber-500/45 bg-amber-500/15 p-4 text-[var(--adm-text)]"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="text-[11px] font-semibold text-amber-800 dark:text-amber-300">
                Cảnh báo bảo vệ biên lợi nhuận
              </p>
              <h3 className="mt-0.5 text-base font-semibold">
                {pendingHitlPromos.length} mã khuyến mãi chạm ngưỡng lợi nhuận đang chờ quản trị duyệt
              </h3>
            </div>
            <span className="rounded-full border border-amber-500/50 bg-[var(--adm-surface)] px-3 py-1 text-[10.5px] font-semibold text-amber-800 dark:text-amber-300">
              🔒 Yêu cầu {formatRoleLabelVi(Role.SUPER_ADMIN)} + 2FA
            </span>
          </div>

          <div className="mt-3 grid gap-3 lg:grid-cols-2">
            {pendingHitlPag.paginatedItems.map((promo) => (
              <article
                key={promo.id}
                data-testid={`promo-hitl-card-${promo.code}`}
                className="flex flex-col justify-between gap-3 rounded-2xl border border-amber-500/35 bg-[var(--adm-surface)] p-4"
              >
                <div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="rounded-lg bg-[var(--adm-text)] px-2.5 py-1 font-mono text-xs font-bold text-[var(--adm-surface)]">
                        {promo.code}
                      </span>
                      <span
                        className={`rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold ${getStatusBadgeCls(promo.status)}`}
                      >
                        Chờ quản trị duyệt
                      </span>
                    </div>
                    <span className="font-mono text-[10.5px] font-semibold">
                      {formatDiscountSummary(promo)}
                    </span>
                  </div>
                  <h4 className="mt-2 text-sm font-semibold">{promo.name}</h4>
                  <p className="mt-1.5 rounded-xl border border-amber-500/35 bg-amber-500/15 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
                    {promo.marginGuard?.message ||
                      'Khuyến mãi chạm ngưỡng biên lợi nhuận tối thiểu — cần Quản trị cao nhất xác thực 2 bước để phê duyệt kích hoạt.'}
                  </p>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--adm-border)] pt-3">
                  {!canExecuteHitlApprove ? (
                    <span className="text-[11px] text-amber-800 dark:text-amber-300">
                      🔒 Yêu cầu {formatRoleLabelVi(Role.SUPER_ADMIN)} + 2FA để duyệt
                    </span>
                  ) : (
                    <span className="text-[11px] text-emerald-700 dark:text-emerald-300">
                      ✓ Đủ điều kiện phê duyệt
                    </span>
                  )}
                  <button
                    type="button"
                    data-testid={`promo-approve-hitl-${promo.id}`}
                    disabled={!canExecuteHitlApprove || approvingHitlId === promo.id}
                    title={
                      canExecuteHitlApprove
                        ? 'Phê duyệt vượt ngưỡng biên lợi nhuận và kích hoạt khuyến mãi'
                        : 'Chỉ Quản trị cao nhất đã xác thực 2FA mới được phê duyệt'
                    }
                    onClick={() => void handleApproveHitlMarginGuard(promo)}
                    className="rounded-lg bg-emerald-700 px-3.5 py-1.5 text-[11px] font-semibold text-white disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    {approvingHitlId === promo.id
                      ? 'Đang duyệt...'
                      : '✓ Duyệt kích hoạt (2FA)'}
                  </button>
                </div>
              </article>
            ))}
          </div>
          <div className="mt-3 overflow-hidden rounded-2xl border border-amber-500/30">
            <PaginationBar
              page={pendingHitlPag.page}
              pageSize={pendingHitlPag.pageSize}
              totalItems={pendingHitlPag.totalItems}
              onPageChange={pendingHitlPag.setPage}
              onPageSizeChange={pendingHitlPag.setPageSize}
              pageSizeOptions={pendingHitlPag.pageSizeOptions}
              itemLabel="mã chờ duyệt"
              compact
            />
          </div>
        </section>
      ) : null}

      {/* Highlighted AI Draft Approval Queue */}
      {aiDrafts.length > 0 ? (
        <section
          data-testid="promo-ai-drafts-banner"
          className="rounded-2xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] p-4 text-[var(--adm-text)]"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className={`text-[11px] font-semibold ${goldTextCls}`}>
                Chiến dịch xả kho lẻ size từ Trợ lý AI
              </p>
              <h3 className="mt-0.5 text-base font-semibold">
                {aiDrafts.length} bản nháp AI đề xuất đang chờ phê duyệt kích hoạt
              </h3>
            </div>
            <span className="rounded-full border border-[var(--adm-text)] bg-[var(--adm-text)] px-3 py-1 text-[10.5px] font-semibold text-[var(--adm-surface)]">
              Chờ phê duyệt thủ công
            </span>
          </div>

          <div className="mt-3 grid gap-3 lg:grid-cols-2">
            {aiDraftsPag.paginatedItems.map((draft) => (
              <article
                key={draft.id}
                data-testid={`promo-ai-draft-card-${draft.code}`}
                className="flex flex-col justify-between gap-3 rounded-2xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] p-4"
              >
                <div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="rounded-lg bg-[var(--adm-text)] px-2.5 py-1 font-mono text-xs font-bold tracking-wider text-[var(--adm-surface)]">
                        {draft.code}
                      </span>
                      <span
                        className={`rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold ${getStatusBadgeCls(draft.status)}`}
                      >
                        {PROMO_STATUS_LABEL[draft.status] ?? draft.status}
                      </span>
                    </div>
                    <span className={`text-[11px] font-medium ${goldTextCls}`}>
                      {PROMO_TYPE_LABEL[draft.type] ?? draft.type}
                    </span>
                  </div>

                  <h4 className="mt-2 text-sm font-semibold">
                    {draft.name}
                  </h4>
                  {draft.description ? (
                    <p className={`mt-1 text-xs leading-relaxed ${secondaryCls}`}>
                      {draft.description}
                    </p>
                  ) : null}

                  <div className={`mt-2.5 flex flex-wrap gap-2 font-mono text-[11px] ${mutedCls}`}>
                    <span className="rounded-md bg-[var(--adm-surface-subtle)] px-2 py-0.5 text-[var(--adm-text)]">
                      {formatDiscountSummary(draft)}
                    </span>
                    <span>Đơn tối thiểu: {FORMAT_VND(draft.minOrderVnd)}</span>
                    <span>Giới hạn: {draft.usageLimit ?? '∞'} lượt</span>
                  </div>

                  {draft.applicableSkus.length > 0 ? (
                    <div className="mt-2 flex flex-wrap gap-1">
                      {draft.applicableSkus.map((sku) => (
                        <span
                          key={sku}
                          className="rounded-md border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-2 py-0.5 font-mono text-[10px] text-[var(--adm-text-muted)]"
                        >
                          {sku}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>

                <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--adm-border)] pt-3">
                  {canApproveDrafts ? (
                    <>
                      {canManagePromos ? (
                        <button
                          type="button"
                          onClick={() => openEditModal(draft)}
                          className="rounded-lg border border-[var(--adm-border-strong)] px-3 py-1.5 text-[11px] font-medium hover:bg-[var(--adm-surface-subtle)]"
                        >
                          Điều chỉnh thông số
                        </button>
                      ) : null}
                      <button
                        type="button"
                        data-testid={`promo-approve-draft-${draft.id}`}
                        disabled={approvingId === draft.id}
                        onClick={() => void handleApproveDraft(draft)}
                        className="rounded-lg bg-emerald-700 px-3.5 py-1.5 text-[11px] font-semibold text-white shadow-sm transition-opacity hover:opacity-90 disabled:opacity-50"
                      >
                        {approvingId === draft.id
                          ? 'Đang phê duyệt...'
                          : '✓ Phê duyệt & Kích hoạt'}
                      </button>
                    </>
                  ) : (
                    <span className={`text-[11px] ${mutedCls}`}>
                      Cần quyền quản trị khuyến mãi để phê duyệt
                    </span>
                  )}
                </div>
              </article>
            ))}
          </div>
          <div className="mt-3 overflow-hidden rounded-2xl border border-[var(--adm-border)]">
            <PaginationBar
              page={aiDraftsPag.page}
              pageSize={aiDraftsPag.pageSize}
              totalItems={aiDraftsPag.totalItems}
              onPageChange={aiDraftsPag.setPage}
              onPageSizeChange={aiDraftsPag.setPageSize}
              pageSizeOptions={aiDraftsPag.pageSizeOptions}
              itemLabel="bản nháp AI"
              compact
            />
          </div>
        </section>
      ) : null}

      {/* Filter Bar + Promotions Ledger Table */}
      <section className={`overflow-hidden rounded-2xl border ${cardCls}`}>
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--adm-border)] px-4 py-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                ['ALL', `Tất cả (${promotions.length})`],
                ['PENDING_HITL_APPROVAL', `Chờ quản trị duyệt (${pendingHitlPromos.length})`],
                ['NHAP_AI', `Nháp AI đề xuất (${aiDrafts.length})`],
                ['ACTIVE', 'Đang chạy'],
                ['PAUSED', 'Tạm dừng'],
                ['INACTIVE', 'Tạm ngưng'],
                ['EXPIRED', 'Đã kết thúc'],
                ['ARCHIVED', 'Đã lưu trữ'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setStatusFilter(key)}
                className={`rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                  statusFilter === key
                    ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                    : 'border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)] hover:border-[var(--adm-text)]'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              value={typeFilter}
              onChange={(e) => setTypeFilter(e.target.value)}
              aria-label="Lọc theo loại khuyến mãi"
              className={`rounded-lg border px-3 py-1.5 text-xs outline-none ${inputCls}`}
            >
              <option value="ALL">Mọi loại ưu đãi</option>
              <option value="PERCENTAGE">Phần trăm (%)</option>
              <option value="FIXED_AMOUNT">Số tiền cố định (₫)</option>
              <option value="FREESHIP">Miễn phí vận chuyển</option>
              <option value="CLEARANCE_ODD_SIZE">Xả kho lẻ size (AI)</option>
              <option value="OUTFIT_COMBO">Combo phối đồ</option>
              <option value="FLASH_SALE">Khuyến mãi giờ vàng</option>
            </select>

            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Tìm mã voucher, tên, SKU..."
              className={`w-56 rounded-lg border px-3 py-1.5 text-xs outline-none ${inputCls}`}
            />
          </div>
        </div>

        {loading ? (
          <div className={`p-8 text-center text-xs ${mutedCls}`}>
            Đang tải danh sách mã khuyến mãi &amp; voucher...
          </div>
        ) : filteredPromotions.length === 0 ? (
          <div className={`p-10 text-center text-xs ${mutedCls}`}>
            Không tìm thấy mã khuyến mãi nào phù hợp với bộ lọc hiện tại.
          </div>
        ) : (
          <>
          <div className="overflow-x-auto w-full">
            <table className="w-full text-left text-xs">
              <thead className={`text-[10px] uppercase tracking-[0.14em] ${tableHeadCls}`}>
                <tr>
                  <th className="px-4 py-3">Mã &amp; Quy tắc áp dụng</th>
                  <th className="whitespace-nowrap px-3 py-3">Loại &amp; Mức giảm</th>
                  <th className="whitespace-nowrap px-3 py-3">Ngân sách &amp; Lượt dùng</th>
                  <th className="whitespace-nowrap px-3 py-3">Hiệu lực</th>
                  <th className="whitespace-nowrap px-3 py-3">Trạng thái</th>
                  <th className="whitespace-nowrap px-4 py-3 text-right">Thao tác</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--adm-border)]">
                {promosPag.paginatedItems.map((item) => {
                  const isAiDraft = item.status === 'NHAP_AI';
                  const usagePct =
                    item.usageLimit && item.usageLimit > 0
                      ? Math.min(100, Math.round((item.usedCount / item.usageLimit) * 100))
                      : 0;
                  const budgetPct =
                    item.budgetCapVnd && item.budgetCapVnd > 0
                      ? Math.min(100, Math.round((item.budgetSpentVnd / item.budgetCapVnd) * 100))
                      : 0;

                  return (
                    <tr
                      key={item.id}
                      className={`transition-colors ${
                        isAiDraft
                          ? 'bg-[var(--adm-surface-subtle)] hover:bg-[var(--adm-border)]/45'
                          : rowHoverCls
                      }`}
                    >
                      <td className="px-4 py-3 align-top">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="whitespace-nowrap rounded-md bg-[var(--adm-text)] px-2 py-0.5 font-mono text-[11px] font-bold tracking-wider text-[var(--adm-surface)]">
                            {item.code}
                          </span>
                          <span className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-2 py-0.5 text-[10px]">
                            {item.stackingGroup === PromotionStackingGroup.SHIPPING
                              ? 'Mã vận chuyển'
                              : item.stackingGroup === PromotionStackingGroup.EXCLUSIVE
                                ? 'Độc quyền'
                                : 'Mã sản phẩm'}
                          </span>
                          {item.autoApply ? (
                            <span className="whitespace-nowrap rounded-full border border-emerald-500/40 bg-emerald-500/12 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                              Tự động áp dụng
                            </span>
                          ) : null}
                          {item.createdByActorType === 'AI_COPILOT' || isAiDraft ? (
                            <span className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2 py-0.5 text-[10px] font-semibold text-[var(--adm-text)]">
                              Trợ lý AI
                            </span>
                          ) : null}
                        </div>
                        <p className="mt-1 max-w-[260px] truncate font-medium" title={item.name}>
                          {item.name}
                        </p>
                        {item.description ? (
                          <p
                            className={`mt-0.5 line-clamp-2 max-w-[260px] text-[11px] ${mutedCls}`}
                            title={item.description}
                          >
                            {item.description}
                          </p>
                        ) : null}
                        <div className="mt-1.5 flex flex-wrap gap-1 text-[10px]">
                          {item.firstOrderOnly ? (
                            <span className="whitespace-nowrap rounded bg-[var(--adm-surface-subtle)] px-1.5 py-0.5 text-[var(--adm-text)]">
                              Đơn đầu tiên
                            </span>
                          ) : null}
                          {item.minLoyaltyTier ? (
                            <span className="whitespace-nowrap rounded bg-blue-500/15 px-1.5 py-0.5 text-blue-700 dark:text-blue-300">
                              Hạng ≥ {LOYALTY_TIER_LABEL_VI[item.minLoyaltyTier] ?? item.minLoyaltyTier}
                            </span>
                          ) : null}
                          {item.minMarginGuardPct !== null ? (
                            <span className="whitespace-nowrap rounded bg-emerald-500/12 px-1.5 py-0.5 text-emerald-700 dark:text-emerald-300">
                              Biên LN ≥ {item.minMarginGuardPct}%
                            </span>
                          ) : null}
                          {item.campaignId ? (
                            <span
                              className="max-w-[160px] truncate rounded bg-[var(--adm-surface-subtle)] px-1.5 py-0.5 text-[var(--adm-text)]"
                              title={campaignNameById.get(item.campaignId) || item.campaignId}
                            >
                              Chiến dịch: {campaignNameById.get(item.campaignId) || item.campaignId.slice(0, 8)}
                            </span>
                          ) : null}
                          {item.affiliateCode || item.linkedAffiliateId ? (
                            <span className="whitespace-nowrap rounded bg-purple-500/15 px-1.5 py-0.5 text-purple-700 dark:text-purple-300">
                              KOL: {item.affiliateCode || affiliateById.get(item.linkedAffiliateId ?? '')?.code || 'Đã gắn'}
                            </span>
                          ) : null}
                          {item.ruleJsonb?.bxgy ? (
                            <span className="whitespace-nowrap rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-800 dark:text-amber-300">
                              Mua {item.ruleJsonb.bxgy.buyQty} tặng {item.ruleJsonb.bxgy.getQty}
                            </span>
                          ) : null}
                          {item.ruleJsonb?.spendTiers?.length ? (
                            <span className="whitespace-nowrap rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-800 dark:text-amber-300">
                              {item.ruleJsonb.spendTiers.length} bậc chi tiêu
                            </span>
                          ) : null}
                          {item.ruleJsonb?.dynamicCombo ? (
                            <span className="whitespace-nowrap rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-800 dark:text-amber-300">
                              Combo phối đồ
                            </span>
                          ) : null}
                        </div>
                        {item.applicableSkus.length > 0 || item.applicableSpuIds.length > 0 ? (
                          <p className={`mt-1 whitespace-nowrap font-mono text-[10px] tabular-nums ${goldTextCls}`}>
                            Phạm vi: {item.applicableSkus.length} SKU · {item.applicableSpuIds.length} mẫu
                          </p>
                        ) : null}
                      </td>

                      <td className="whitespace-nowrap px-3 py-3 align-top tabular-nums">
                        <span className={`block text-[10.5px] ${mutedCls}`}>
                          {PROMO_TYPE_LABEL[item.type] ?? item.type}
                        </span>
                        <p className="adm-tabular mt-0.5 font-semibold">
                          {formatDiscountSummary(item)}
                        </p>
                        <p className={`mt-1 font-mono text-[10px] ${mutedCls}`}>
                          Đơn tối thiểu: {FORMAT_VND(item.minOrderVnd)}
                        </p>
                      </td>

                      <td className="whitespace-nowrap px-3 py-3 align-top tabular-nums">
                        <div className="flex items-center gap-2 font-mono text-[10.5px]">
                          <span className="adm-tabular shrink-0">
                            Lượt: {item.usedCount} / {item.usageLimit ?? '∞'}
                          </span>
                          {item.usageLimit ? (
                            <div className="w-20 shrink-0">
                              <LiveStreamProgressBar
                                percent={usagePct}
                                tone={
                                  usagePct >= 90
                                    ? 'crimson'
                                    : usagePct >= 70
                                      ? 'amber'
                                      : 'gold'
                                }
                                height="xs"
                                isDark={darkMode}
                                ariaLabel={`Hạn mức voucher ${item.code}: ${usagePct}%`}
                              />
                            </div>
                          ) : null}
                        </div>

                        {item.budgetCapVnd ? (
                          <div className="mt-2 min-w-[145px]">
                            <LiveStreamProgressBar
                              percent={budgetPct}
                              tone={budgetPct >= 85 ? 'crimson' : budgetPct >= 60 ? 'amber' : 'emerald'}
                              height="xs"
                              isDark={darkMode}
                              label={`Quỹ ${FORMAT_VND(item.budgetSpentVnd)}`}
                              rightText={`${budgetPct}% / ${FORMAT_VND(item.budgetCapVnd)}`}
                            />
                          </div>
                        ) : (
                          <p className={`mt-1 text-[10.5px] ${mutedCls}`}>
                            Trần quỹ: Không giới hạn
                          </p>
                        )}
                      </td>

                      <td className="whitespace-nowrap px-3 py-3 align-top font-mono text-[10.5px] tabular-nums">
                        <p className={secondaryCls}>Từ: {formatDateTimeVi(item.startsAt)}</p>
                        <p className={`mt-0.5 ${mutedCls}`}>
                          Đến: {formatDateTimeVi(item.endsAt)}
                        </p>
                      </td>

                      <td className="whitespace-nowrap px-3 py-3 align-top">
                        <span
                          className={`inline-flex whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold ${getStatusBadgeCls(item.status)}`}
                        >
                          {PROMO_STATUS_LABEL[item.status] ?? item.status}
                        </span>
                      </td>

                      <td className="whitespace-nowrap px-4 py-3 text-right align-top">
                        {canManagePromos ? (
                          <div className="flex shrink-0 items-center justify-end gap-1.5">
                            {item.status === 'PENDING_HITL_APPROVAL' ? (
                              <button
                                type="button"
                                data-testid={`promo-row-approve-hitl-${item.id}`}
                                disabled={!canExecuteHitlApprove || approvingHitlId === item.id}
                                title={
                                  canExecuteHitlApprove
                                    ? 'Duyệt kích hoạt vượt ngưỡng lợi nhuận'
                                    : 'Chỉ Quản trị cao nhất + 2FA mới được duyệt'
                                }
                                onClick={() => void handleApproveHitlMarginGuard(item)}
                                className="whitespace-nowrap rounded-lg bg-amber-600 px-2.5 py-1 text-[10.5px] font-semibold text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
                              >
                                {approvingHitlId === item.id
                                  ? 'Đang duyệt...'
                                  : 'Duyệt (2FA)'}
                              </button>
                            ) : isAiDraft ? (
                              <button
                                type="button"
                                disabled={approvingId === item.id}
                                onClick={() => void handleApproveDraft(item)}
                                className="whitespace-nowrap rounded-lg bg-emerald-700 px-2.5 py-1 text-[10.5px] font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-50"
                              >
                                {approvingId === item.id
                                  ? 'Đang duyệt...'
                                  : 'Phê duyệt'}
                              </button>
                            ) : item.status !== 'ARCHIVED' ? (
                              <button
                                type="button"
                                disabled={togglingId === item.id}
                                onClick={() => void handleToggleActive(item)}
                                className="whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] px-2.5 py-1 text-[10.5px] transition-colors hover:bg-[var(--adm-surface-subtle)] disabled:opacity-50"
                              >
                                {item.status === 'ACTIVE' ? 'Tạm dừng' : 'Kích hoạt'}
                              </button>
                            ) : null}

                            {item.status === 'ACTIVE' && !item.isPrivate ? (
                              <button
                                type="button"
                                data-testid={`promo-notify-email-btn-${item.id}`}
                                onClick={() => void openPromoEmailModal(item)}
                                className="whitespace-nowrap rounded-lg border border-blue-500/40 bg-blue-500/12 px-2.5 py-1 text-[10.5px] font-semibold text-blue-700 transition-colors hover:bg-blue-500/20 dark:text-blue-300"
                              >
                                Gửi Email
                              </button>
                            ) : null}

                            <button
                              type="button"
                              data-testid={`promo-pool-btn-${item.id}`}
                              onClick={() => openPoolModal(item)}
                              className="whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] px-2.5 py-1 text-[10.5px] text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]"
                            >
                              Kho mã đơn
                            </button>

                            <button
                              type="button"
                              onClick={() => openEditModal(item)}
                              className="whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] px-2.5 py-1 text-[10.5px] text-[var(--adm-text)] hover:border-[var(--adm-text)]"
                            >
                              Sửa
                            </button>

                            {item.status !== 'ARCHIVED' ? (
                              confirmArchiveId === item.id ? (
                                <div className="flex shrink-0 items-center gap-1">
                                  <button
                                    type="button"
                                    disabled={archivingId === item.id}
                                    onClick={() => void handleArchivePromotion(item)}
                                    className="whitespace-nowrap rounded-lg bg-rose-700 px-2.5 py-1 text-[10px] font-semibold text-white"
                                  >
                                    {archivingId === item.id ? '...' : 'Xác nhận'}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setConfirmArchiveId(null)}
                                    className="whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] px-2 py-1 text-[10px]"
                                  >
                                    Hủy
                                  </button>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => setConfirmArchiveId(item.id)}
                                  className="whitespace-nowrap rounded-lg border border-rose-500/35 bg-rose-500/15 px-2.5 py-1 text-[10.5px] text-rose-700 dark:text-rose-300"
                                >
                                  Lưu trữ
                                </button>
                              )
                            ) : null}
                          </div>
                        ) : (
                          <span className={`text-[10.5px] ${mutedCls}`}>Chỉ đọc</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <PaginationBar
            page={promosPag.page}
            pageSize={promosPag.pageSize}
            totalItems={promosPag.totalItems}
            onPageChange={promosPag.setPage}
            onPageSizeChange={promosPag.setPageSize}
            pageSizeOptions={promosPag.pageSizeOptions}
            itemLabel="khuyến mãi"
            loading={loading}
          />
          </>
        )}
      </section>

      {/* Create / Edit Promotion Rule Builder Slide-Over Drawer */}
      <AdminModalShell
        open={modalOpen}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel={form.id ? 'Chỉnh sửa mã khuyến mãi' : 'Tạo mã khuyến mãi mới'}
        maxWidthClassName="max-w-3xl"
        eyebrow=""
        title={
          form.id
            ? `Chỉnh sửa mã khuyến mãi: ${form.code}`
            : 'Thiết lập mã ưu đãi & quy tắc khuyến mãi'
        }
        error={formError}
        onClose={() => setModalOpen(false)}
        onSubmit={handleSavePromotion}
        submitLabel={form.id ? 'Lưu thay đổi' : 'Tạo khuyến mãi'}
        submittingLabel="Đang lưu..."
        submitting={saving}
        submitTestId="promo-save-submit-btn"
      >
        {marginGuardWarning ? (
          <div
            role="alert"
            data-testid="promo-margin-guard-alert"
            className="mb-4 rounded-2xl border border-amber-500/60 bg-amber-500/15 px-4 py-3 text-xs text-amber-800 dark:text-amber-200"
          >
            <p className="text-[11px] font-bold">
              ⚠ Cảnh báo bảo vệ biên lợi nhuận
            </p>
            <p className="mt-1 leading-relaxed">{marginGuardWarning}</p>
          </div>
        ) : null}

            <div className={`rounded-2xl border p-3 text-xs ${subCardCls}`}>
              <p className={`text-[11px] font-semibold ${secondaryCls}`}>
                Mẫu quy tắc giá &amp; khuyến mãi nhanh (Đơn tối thiểu từ 50.000₫)
              </p>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {[
                  {
                    label: 'Mới Mở Bán -20%',
                    patch: {
                      code: 'YMLAUNCH20',
                      name: 'Mới Mở Bán 7 Ngày (-20%)',
                      discountType: 'PERCENTAGE' as const,
                      discountValue: '20',
                      minOrderVnd: '50000',
                      stackingGroup: PromotionStackingGroup.PRODUCT,
                    },
                  },
                  {
                    label: 'Flash Sale -25%',
                    patch: {
                      code: 'YMFLASH25',
                      name: 'Flash Sale Khung Giờ Vàng (-25%)',
                      discountType: 'FLASH_SALE' as const,
                      discountValue: '25',
                      minOrderVnd: '50000',
                      stackingGroup: PromotionStackingGroup.EXCLUSIVE,
                    },
                  },
                  {
                    label: 'Outlet -30%..-63%',
                    patch: {
                      code: 'YMOUTLET40',
                      name: 'Outlet Xả Kho Cuối Mùa (-40%)',
                      discountType: 'CLEARANCE_ODD_SIZE' as const,
                      discountValue: '40',
                      minOrderVnd: '50000',
                      stackingGroup: PromotionStackingGroup.EXCLUSIVE,
                    },
                  },
                  {
                    label: 'Combo 3/5 Boxer & Vớ',
                    patch: {
                      code: 'YMCOMBO15',
                      name: 'Ưu Đãi Combo 3/5 Đồ Nam (-15%)',
                      discountType: 'OUTFIT_COMBO' as const,
                      discountValue: '15',
                      minOrderVnd: '50000',
                      enableDynamicCombo: true,
                      comboMinDistinctItems: '3',
                    },
                  },
                  {
                    label: 'Freeship 100% ≥ 50.000₫',
                    patch: {
                      code: 'YMFREESHIP50K',
                      name: 'Miễn Phí Ship Toàn Quốc Đơn Từ 50.000₫',
                      discountType: 'FREESHIP' as const,
                      discountValue: '100',
                      maxDiscountVnd: '50000',
                      minOrderVnd: '50000',
                      stackingGroup: PromotionStackingGroup.SHIPPING,
                      autoApply: true,
                    },
                  },
                ].map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => setForm((prev) => ({ ...prev, ...preset.patch }))}
                    className="rounded-full border border-[var(--adm-border-strong)] px-3 py-1 text-[11px] font-medium hover:border-[var(--adm-text)]"
                  >
                    + {preset.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <label className="text-xs">
                <span className={`mb-1 block font-semibold ${secondaryCls}`}>Mã khuyến mãi *</span>
                <input
                  type="text"
                  required
                  value={form.code}
                  onChange={(e) =>
                    setForm({ ...form, code: e.target.value.toUpperCase() })
                  }
                  placeholder="VD: YMLAUNCH20"
                  className={`w-full rounded-xl border px-3 py-2 font-mono text-xs uppercase outline-none ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={`mb-1 block font-semibold ${secondaryCls}`}>Trạng thái khởi tạo</span>
                <select
                  value={form.status}
                  onChange={(e) => {
                    const nextStatus = e.target.value as PromoFormState['status'];
                    setForm({
                      ...form,
                      status: nextStatus,
                      notifyEmailAfterSave:
                        nextStatus === 'ACTIVE' && !form.isPrivate
                          ? form.notifyEmailAfterSave
                          : false,
                    });
                  }}
                  className={`w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                >
                  <option value="ACTIVE">Đang chạy (kích hoạt ngay)</option>
                  <option value="INACTIVE">Tạm ngưng (chưa kích hoạt)</option>
                  <option value="PAUSED">Tạm dừng</option>
                  <option value="NHAP_AI">Nháp AI đề xuất (chờ phê duyệt)</option>
                </select>
              </label>

              <label className="text-xs sm:col-span-2">
                <span className={`mb-1 block font-semibold ${secondaryCls}`}>Tên chương trình ưu đãi *</span>
                <input
                  type="text"
                  required
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  placeholder="VD: Ưu đãi Mở Bán Áo Thun & Quần Jeans Nam 2026"
                  className={`w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="text-xs sm:col-span-2">
                <span className={`mb-1 block font-semibold ${secondaryCls}`}>Mô tả hiển thị / Ghi chú nội bộ</span>
                <textarea
                  rows={2}
                  value={form.description}
                  onChange={(e) => setForm({ ...form, description: e.target.value })}
                  placeholder="Điều kiện áp dụng hoặc lý do chiến dịch..."
                  className={`w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={`mb-1 block font-semibold ${secondaryCls}`}>Loại ưu đãi *</span>
                <select
                  value={form.discountType}
                  onChange={(e) => {
                    const nextType = e.target.value as PromoFormDiscountType;
                    setForm({
                      ...form,
                      discountType: nextType,
                      stackingGroup:
                        nextType === 'FREESHIP'
                          ? PromotionStackingGroup.SHIPPING
                          : form.stackingGroup,
                    });
                  }}
                  className={`w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                >
                  <option value="PERCENTAGE">Giảm theo phần trăm (%)</option>
                  <option value="FIXED_AMOUNT">Giảm tiền cố định (₫)</option>
                  <option value="FREESHIP">Miễn phí vận chuyển</option>
                  <option value="CLEARANCE_ODD_SIZE">Xả kho lẻ size (%)</option>
                  <option value="OUTFIT_COMBO">Combo phối đồ (%)</option>
                  <option value="FLASH_SALE">Khuyến mãi giờ vàng</option>
                </select>
              </label>

              {form.discountType !== 'FREESHIP' ? (
                <label className="text-xs">
                  <span className={`mb-1 block font-semibold ${secondaryCls}`}>
                    {form.discountType === 'FIXED_AMOUNT'
                      ? 'Số tiền giảm (VND) *'
                      : 'Mức giảm (%) *'}
                  </span>
                  <input
                    type="number"
                    required
                    min={1}
                    max={form.discountType === 'FIXED_AMOUNT' ? undefined : 100}
                    value={form.discountValue}
                    onChange={(e) => setForm({ ...form, discountValue: e.target.value })}
                    className={`w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                  />
                </label>
              ) : (
                <div className={`flex items-end pb-2 text-[11px] ${mutedCls}`}>
                  Tự động miễn phí vận chuyển (nhập mức hỗ trợ tối đa ở ô bên dưới).
                </div>
              )}

              {/* Campaign & KOL Affiliate Binding */}
              <label className="text-xs">
                <span className={`mb-1 block font-semibold ${secondaryCls}`}>Chiến dịch gắn kết</span>
                <select
                  value={form.campaignId}
                  onChange={(e) => setForm({ ...form, campaignId: e.target.value })}
                  className={`w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                >
                  <option value="">— Không gắn chiến dịch —</option>
                  {campaigns.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </label>

              <label className="text-xs">
                <span className={`mb-1 block font-semibold ${secondaryCls}`}>Gắn đối tác KOL</span>
                <select
                  value={form.linkedAffiliateId}
                  onChange={(e) => {
                    const aff = affiliateById.get(e.target.value);
                    setForm({
                      ...form,
                      linkedAffiliateId: e.target.value,
                      affiliateCode: aff?.code ?? '',
                    });
                  }}
                  className={`w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                >
                  <option value="">— Không gắn KOL —</option>
                  {affiliates.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.code} · {a.displayName}
                    </option>
                  ))}
                </select>
              </label>

              {/* Stacking Group & Loyalty Eligibility */}
              <label className="text-xs">
                <span className={`mb-1 block font-semibold ${secondaryCls}`}>Nhóm ghép mã</span>
                <select
                  value={form.stackingGroup}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      stackingGroup: e.target.value as PromotionStackingGroup,
                    })
                  }
                  className={`w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                >
                  {Object.values(PromotionStackingGroup).map((sg) => (
                    <option key={sg} value={sg}>
                      {STACKING_GROUP_LABEL[sg]}
                    </option>
                  ))}
                </select>
              </label>

              <label className="text-xs">
                <span className={`mb-1 block font-semibold ${secondaryCls}`}>Hạng thành viên tối thiểu</span>
                <select
                  value={form.minLoyaltyTier}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      minLoyaltyTier: e.target.value as '' | LoyaltyTier,
                    })
                  }
                  className={`w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                >
                  <option value="">Tất cả khách hàng</option>
                  {YAME_LOYALTY_TIERS.map((tier) => (
                    <option key={tier} value={tier}>
                      Hạng {LOYALTY_TIER_LABEL_VI[tier] ?? tier} trở lên
                    </option>
                  ))}
                </select>
              </label>

              <div className="flex flex-wrap items-center gap-4 text-xs sm:col-span-2">
                <label className="flex cursor-pointer items-center gap-2">
                  <input
                    type="checkbox"
                    checked={form.firstOrderOnly}
                    onChange={(e) => setForm({ ...form, firstOrderOnly: e.target.checked })}
                    className="accent-[var(--adm-text)]"
                  />
                  <span>Chỉ áp dụng cho đơn đầu tiên</span>
                </label>
                <label className="flex cursor-pointer items-center gap-2">
                  <input
                    type="checkbox"
                    checked={form.autoApply}
                    onChange={(e) => setForm({ ...form, autoApply: e.target.checked })}
                    className="accent-[var(--adm-text)]"
                  />
                  <span>Tự động áp dụng tại giỏ hàng</span>
                </label>
                <label className="flex cursor-pointer items-center gap-2">
                  <input
                    type="checkbox"
                    checked={form.isPrivate}
                    onChange={(e) => {
                      const nextPrivate = e.target.checked;
                      setForm({
                        ...form,
                        isPrivate: nextPrivate,
                        notifyEmailAfterSave: nextPrivate
                          ? false
                          : form.notifyEmailAfterSave,
                      });
                    }}
                    className="accent-[var(--adm-text)]"
                  />
                  <span>Mã riêng tư (ẩn khỏi danh sách công khai)</span>
                </label>
              </div>

              <div
                data-testid="promo-notify-email-box"
                className={`rounded-2xl border p-3.5 text-xs sm:col-span-2 ${
                  !form.isPrivate &&
                  form.status === 'ACTIVE' &&
                  form.notifyEmailAfterSave
                    ? 'border-emerald-500/45 bg-emerald-500/10'
                    : subCardCls
                }`}
              >
                <label
                  className={`flex items-start gap-2.5 ${
                    !form.isPrivate && form.status === 'ACTIVE'
                      ? 'cursor-pointer'
                      : 'cursor-not-allowed opacity-85'
                  }`}
                >
                  <input
                    type="checkbox"
                    data-testid="promo-notify-email-checkbox"
                    checked={
                      !form.isPrivate &&
                      form.status === 'ACTIVE' &&
                      form.notifyEmailAfterSave
                    }
                    disabled={form.isPrivate || form.status !== 'ACTIVE'}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        notifyEmailAfterSave: e.target.checked,
                      })
                    }
                    className="mt-0.5 accent-[var(--adm-text)] disabled:opacity-50"
                  />
                  <div className="space-y-1">
                    <span className="block font-semibold text-[var(--adm-text)]">
                      Gửi email thông báo chương trình khuyến mãi &amp; mã ưu đãi tới khách hàng sau khi lưu
                    </span>
                    <span className={`block text-[11px] leading-relaxed ${mutedCls}`}>
                      {form.isPrivate
                        ? 'Đã vô hiệu hóa tự động: Mã ưu đãi riêng tư chỉ cấp cho từng khách hàng cụ thể nên không gửi phát sóng email hàng loạt.'
                        : form.status !== 'ACTIVE'
                          ? 'Đã vô hiệu hóa tự động: Chỉ có thể gửi email thông báo hàng loạt khi chương trình đang ở trạng thái Đang chạy.'
                          : `Mặc định tắt để tránh gửi nhầm. Khi tích chọn, hệ thống sẽ gửi email mã ưu đãi tới nhóm đối tượng: ${formatPromoTargetLoyaltyVi(form.minLoyaltyTier)}.`}
                    </span>
                  </div>
                </label>
              </div>

              <label className="text-xs">
                <span className={`mb-1 block font-semibold ${secondaryCls}`}>Mức giảm tối đa (VND)</span>
                <input
                  type="number"
                  min={0}
                  value={form.maxDiscountVnd}
                  onChange={(e) => setForm({ ...form, maxDiscountVnd: e.target.value })}
                  placeholder="VD: 300000"
                  className={`w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={`mb-1 block font-semibold ${secondaryCls}`}>Giá trị đơn hàng tối thiểu (VND)</span>
                <input
                  type="number"
                  min={0}
                  value={form.minOrderVnd}
                  onChange={(e) => setForm({ ...form, minOrderVnd: e.target.value })}
                  className={`w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                />
              </label>

              {/* Budget Cap & Margin Guard */}
              <label className="text-xs">
                <span className={`mb-1 block font-semibold ${secondaryCls}`}>Trần ngân sách trợ giá (VND)</span>
                <input
                  type="number"
                  min={0}
                  value={form.budgetCapVnd}
                  onChange={(e) => setForm({ ...form, budgetCapVnd: e.target.value })}
                  placeholder="VD: 50000000 (bỏ trống = không giới hạn)"
                  className={`w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={`mb-1 block font-semibold ${secondaryCls}`}>
                  Ngưỡng bảo vệ biên lợi nhuận (%)
                </span>
                <input
                  type="number"
                  min={0}
                  max={95}
                  step="0.5"
                  value={form.minMarginGuardPct}
                  onChange={(e) => setForm({ ...form, minMarginGuardPct: e.target.value })}
                  placeholder="VD: 15 (%)"
                  className={`w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={`mb-1 block font-semibold ${secondaryCls}`}>Tổng lượt sử dụng tối đa</span>
                <input
                  type="number"
                  min={1}
                  value={form.usageLimit}
                  onChange={(e) => setForm({ ...form, usageLimit: e.target.value })}
                  placeholder="Để trống = không giới hạn"
                  className={`w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={`mb-1 block font-semibold ${secondaryCls}`}>Lượt tối đa / mỗi khách hàng</span>
                <input
                  type="number"
                  min={1}
                  value={form.perUserLimit}
                  onChange={(e) => setForm({ ...form, perUserLimit: e.target.value })}
                  placeholder="VD: 1"
                  className={`w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={`mb-1 block font-semibold ${secondaryCls}`}>Thời gian bắt đầu hiệu lực</span>
                <input
                  type="datetime-local"
                  value={form.startsAt}
                  onChange={(e) => setForm({ ...form, startsAt: e.target.value })}
                  className={`w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className={`mb-1 block font-semibold ${secondaryCls}`}>Thời gian kết thúc hiệu lực</span>
                <input
                  type="datetime-local"
                  value={form.endsAt}
                  onChange={(e) => setForm({ ...form, endsAt: e.target.value })}
                  className={`w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                />
              </label>

              {/* Structured Rule Builder */}
              <div className={`space-y-3 rounded-2xl border p-4 sm:col-span-2 ${subCardCls}`}>
                <p className={`text-xs font-semibold ${goldTextCls}`}>
                  Bộ quy tắc ưu đãi nâng cao
                </p>

                {/* 1. BXGY */}
                <div className="rounded-xl border border-[var(--adm-border)] p-3">
                  <label className="flex cursor-pointer items-center gap-2 text-xs font-medium">
                    <input
                      type="checkbox"
                      checked={form.enableBxgy}
                      onChange={(e) => setForm({ ...form, enableBxgy: e.target.checked })}
                      className="accent-[var(--adm-text)]"
                    />
                    <span>Quy tắc Mua X Tặng Y</span>
                  </label>
                  {form.enableBxgy ? (
                    <div className="mt-2.5 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                      <label className="text-[11px]">
                        <span className={`mb-1 block font-medium ${mutedCls}`}>Số lượng mua</span>
                        <input
                          type="number"
                          min={1}
                          value={form.bxgyBuyQty}
                          onChange={(e) => setForm({ ...form, bxgyBuyQty: e.target.value })}
                          className={`w-full rounded-lg border px-2 py-1 font-mono text-xs ${inputCls}`}
                        />
                      </label>
                      <label className="text-[11px]">
                        <span className={`mb-1 block font-medium ${mutedCls}`}>Số lượng tặng</span>
                        <input
                          type="number"
                          min={1}
                          value={form.bxgyGetQty}
                          onChange={(e) => setForm({ ...form, bxgyGetQty: e.target.value })}
                          className={`w-full rounded-lg border px-2 py-1 font-mono text-xs ${inputCls}`}
                        />
                      </label>
                      <label className="text-[11px]">
                        <span className={`mb-1 block font-medium ${mutedCls}`}>Giảm món tặng (%)</span>
                        <input
                          type="number"
                          min={1}
                          max={100}
                          value={form.bxgyGetDiscountPct}
                          onChange={(e) =>
                            setForm({ ...form, bxgyGetDiscountPct: e.target.value })
                          }
                          className={`w-full rounded-lg border px-2 py-1 font-mono text-xs ${inputCls}`}
                        />
                      </label>
                      <label className="text-[11px]">
                        <span className={`mb-1 block font-medium ${mutedCls}`}>Phạm vi áp dụng</span>
                        <select
                          value={form.bxgyTargetScope}
                          onChange={(e) =>
                            setForm({
                              ...form,
                              bxgyTargetScope: e.target
                                .value as PromoFormState['bxgyTargetScope'],
                            })
                          }
                          className={`w-full rounded-lg border px-2 py-1 text-xs ${inputCls}`}
                        >
                          <option value="ALL">Toàn bộ giỏ hàng</option>
                          <option value="SAME_PRODUCT">Cùng mẫu sản phẩm</option>
                          <option value="CATEGORY">Theo danh mục</option>
                          <option value="SKU_LIST">Theo danh sách SKU</option>
                        </select>
                      </label>
                    </div>
                  ) : null}
                </div>

                {/* 2. Spend Tiers */}
                <div className="rounded-xl border border-[var(--adm-border)] p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="flex cursor-pointer items-center gap-2 text-xs font-medium">
                      <input
                        type="checkbox"
                        checked={form.enableSpendTiers}
                        onChange={(e) =>
                          setForm({ ...form, enableSpendTiers: e.target.checked })
                        }
                        className="accent-[var(--adm-text)]"
                      />
                      <span>Mốc chi tiêu bậc thang</span>
                    </label>
                    {form.enableSpendTiers ? (
                      <button
                        type="button"
                        onClick={() =>
                          setForm((prev) => ({
                            ...prev,
                            spendTiers: [
                              ...prev.spendTiers,
                              {
                                minSubtotalVnd: '4000000',
                                discountVnd: '500000',
                                discountPct: '',
                                maxDiscountVnd: '',
                              },
                            ],
                          }))
                        }
                        className="rounded-lg border border-[var(--adm-border-strong)] px-2.5 py-0.5 text-[10.5px]"
                      >
                        + Thêm bậc
                      </button>
                    ) : null}
                  </div>
                  {form.enableSpendTiers ? (
                    <div className="mt-2.5 space-y-2">
                      {form.spendTiers.map((tier, idx) => (
                        <div
                          key={`tier-${idx}`}
                          className="grid grid-cols-2 items-end gap-2 sm:grid-cols-[1fr_1fr_0.8fr_auto]"
                        >
                          <label className="text-[10.5px]">
                            <span className={mutedCls}>Từ giá trị giỏ (₫)</span>
                            <input
                              type="number"
                              min={0}
                              value={tier.minSubtotalVnd}
                              onChange={(e) =>
                                setForm((prev) => ({
                                  ...prev,
                                  spendTiers: prev.spendTiers.map((row, i) =>
                                    i === idx ? { ...row, minSubtotalVnd: e.target.value } : row,
                                  ),
                                }))
                              }
                              className={`mt-0.5 w-full rounded-lg border px-2 py-1 font-mono text-xs ${inputCls}`}
                            />
                          </label>
                          <label className="text-[10.5px]">
                            <span className={mutedCls}>Giảm tiền (₫)</span>
                            <input
                              type="number"
                              min={0}
                              value={tier.discountVnd}
                              onChange={(e) =>
                                setForm((prev) => ({
                                  ...prev,
                                  spendTiers: prev.spendTiers.map((row, i) =>
                                    i === idx ? { ...row, discountVnd: e.target.value } : row,
                                  ),
                                }))
                              }
                              className={`mt-0.5 w-full rounded-lg border px-2 py-1 font-mono text-xs ${inputCls}`}
                            />
                          </label>
                          <label className="text-[10.5px]">
                            <span className={mutedCls}>Hoặc giảm (%)</span>
                            <input
                              type="number"
                              min={0}
                              max={100}
                              value={tier.discountPct}
                              onChange={(e) =>
                                setForm((prev) => ({
                                  ...prev,
                                  spendTiers: prev.spendTiers.map((row, i) =>
                                    i === idx ? { ...row, discountPct: e.target.value } : row,
                                  ),
                                }))
                              }
                              className={`mt-0.5 w-full rounded-lg border px-2 py-1 font-mono text-xs ${inputCls}`}
                            />
                          </label>
                          <button
                            type="button"
                            onClick={() =>
                              setForm((prev) => ({
                                ...prev,
                                spendTiers: prev.spendTiers.filter((_, i) => i !== idx),
                              }))
                            }
                            className="rounded-lg border border-rose-500/35 bg-rose-500/15 px-2.5 py-1 text-[10px] text-rose-700 dark:text-rose-300"
                          >
                            Xóa
                          </button>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>

                {/* 3. Dynamic Combo */}
                <div className="rounded-xl border border-[var(--adm-border)] p-3">
                  <label className="flex cursor-pointer items-center gap-2 text-xs font-medium">
                    <input
                      type="checkbox"
                      checked={form.enableDynamicCombo}
                      onChange={(e) =>
                        setForm({ ...form, enableDynamicCombo: e.target.checked })
                      }
                      className="accent-[var(--adm-text)]"
                    />
                    <span>Ưu đãi theo số món hoặc nhóm phối đồ trong giỏ</span>
                  </label>
                  {form.enableDynamicCombo ? (
                    <div className="mt-2.5 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                      <label className="text-[11px]">
                        <span className={mutedCls}>Tối thiểu mẫu khác nhau</span>
                        <input
                          type="number"
                          min={2}
                          value={form.comboMinDistinctItems}
                          onChange={(e) =>
                            setForm({ ...form, comboMinDistinctItems: e.target.value })
                          }
                          className={`mt-1 w-full rounded-lg border px-2 py-1 font-mono text-xs ${inputCls}`}
                        />
                      </label>
                      <label className="text-[11px]">
                        <span className={mutedCls}>Tối thiểu vị trí phối</span>
                        <input
                          type="number"
                          min={2}
                          value={form.comboMinDistinctSlots}
                          onChange={(e) =>
                            setForm({ ...form, comboMinDistinctSlots: e.target.value })
                          }
                          className={`mt-1 w-full rounded-lg border px-2 py-1 font-mono text-xs ${inputCls}`}
                        />
                      </label>
                      <label className="text-[11px]">
                        <span className={mutedCls}>Giảm combo (%)</span>
                        <input
                          type="number"
                          min={0}
                          max={100}
                          value={form.comboDiscountPct}
                          onChange={(e) =>
                            setForm({ ...form, comboDiscountPct: e.target.value })
                          }
                          className={`mt-1 w-full rounded-lg border px-2 py-1 font-mono text-xs ${inputCls}`}
                        />
                      </label>
                      <label className="text-[11px]">
                        <span className={mutedCls}>Hoặc giảm (₫)</span>
                        <input
                          type="number"
                          min={0}
                          value={form.comboDiscountVnd}
                          onChange={(e) =>
                            setForm({ ...form, comboDiscountVnd: e.target.value })
                          }
                          className={`mt-1 w-full rounded-lg border px-2 py-1 font-mono text-xs ${inputCls}`}
                        />
                      </label>
                    </div>
                  ) : null}
                </div>
              </div>

              <div className="space-y-1.5 text-xs sm:col-span-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className={secondaryCls}>
                    Danh mục áp dụng (bỏ trống = mọi danh mục)
                  </span>
                  {categoriesList.length > 0 ? (
                    <select
                      aria-label="Chọn nhanh Danh mục áp dụng"
                      value=""
                      onChange={(e) => {
                        const slug = e.target.value;
                        if (!slug) return;
                        const cur = form.targetCategorySlugsText
                          .split(',')
                          .map((s) => s.trim())
                          .filter(Boolean);
                        if (!cur.includes(slug)) {
                          setForm({
                            ...form,
                            targetCategorySlugsText: [...cur, slug].join(', '),
                          });
                        }
                      }}
                      className={`rounded-lg border px-2.5 py-1 text-[11px] outline-none ${inputCls}`}
                    >
                      <option value="">+ Chọn nhanh Danh mục...</option>
                      {categoriesList.map((c) => (
                        <option key={c.slug} value={c.slug}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                  ) : null}
                </div>
                <input
                  type="text"
                  value={form.targetCategorySlugsText}
                  onChange={(e) =>
                    setForm({ ...form, targetCategorySlugsText: e.target.value })
                  }
                  placeholder="ao-thun, ao-so-mi, quan-jeans, giay-dep, nuoc-hoa-edp"
                  className={`w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                />
              </div>

              <div className="space-y-1.5 text-xs sm:col-span-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className={secondaryCls}>
                    Mã SKU áp dụng (bỏ trống = toàn bộ SKU)
                  </span>
                  {skuDirectory.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <input
                        type="search"
                        value={skuQuickSearch}
                        onChange={(e) => setSkuQuickSearch(e.target.value)}
                        placeholder="Lọc mã/tên SKU..."
                        className={`w-36 rounded-lg border px-2.5 py-1 text-[11px] outline-none ${inputCls}`}
                      />
                      <select
                        aria-label="Chọn nhanh SKU áp dụng"
                        value=""
                        onChange={(e) => {
                          const code = e.target.value;
                          if (!code) return;
                          const cur = form.applicableSkusText
                            .split(',')
                            .map((s) => s.trim())
                            .filter(Boolean);
                          if (!cur.includes(code)) {
                            setForm({
                              ...form,
                              applicableSkusText: [...cur, code].join(', '),
                            });
                          }
                        }}
                        className={`max-w-[260px] rounded-lg border px-2.5 py-1 text-[11px] outline-none ${inputCls}`}
                      >
                        <option value="">+ Chọn nhanh SKU...</option>
                        {skuDirectory
                          .filter((s) => {
                            const q = skuQuickSearch.trim().toLowerCase();
                            return (
                              !q ||
                              s.skuCode.toLowerCase().includes(q) ||
                              s.productName.toLowerCase().includes(q)
                            );
                          })
                          .slice(0, 80)
                          .map((s) => (
                            <option key={s.skuCode} value={s.skuCode}>
                              {s.skuCode} · {s.productName}
                              {s.colorName || s.sizeCode
                                ? ` (${[s.colorName, s.sizeCode].filter(Boolean).join('/')})`
                                : ''}
                            </option>
                          ))}
                      </select>
                    </div>
                  ) : null}
                </div>
                <input
                  type="text"
                  value={form.applicableSkusText}
                  onChange={(e) => setForm({ ...form, applicableSkusText: e.target.value })}
                  placeholder="VD: YM-TEE-77-DEN-M, YM-JEAN-31"
                  className={`w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                />
              </div>

              {/* Multi-Product Picker */}
              <div className="sm:col-span-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className={`text-xs ${secondaryCls}`}>
                    Phạm vi sản phẩm áp dụng ({form.applicableSpuIds.length} đã chọn)
                  </span>
                  <input
                    type="search"
                    value={spuSearch}
                    onChange={(e) => setSpuSearch(e.target.value)}
                    placeholder="Lọc sản phẩm..."
                    className={`w-48 rounded-full border px-3 py-1 text-[11px] outline-none ${inputCls}`}
                  />
                </div>
                <div className={`mt-2 overflow-hidden rounded-2xl border ${subCardCls}`}>
                  <div className="grid gap-1.5 p-2.5 sm:grid-cols-2">
                    {spuPickerPag.paginatedItems.map((prod) => {
                      const checked = form.applicableSpuIds.includes(prod.id);
                      return (
                        <label
                          key={prod.id}
                          className={`flex cursor-pointer items-center gap-2 rounded-xl border px-2.5 py-1.5 text-[11px] transition-colors ${
                            checked
                              ? 'border-[var(--adm-text)] bg-[var(--adm-text)] text-[var(--adm-surface)]'
                              : 'border-transparent hover:border-[var(--adm-border-strong)]'
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => handleToggleSpu(prod.id)}
                            className="accent-[var(--adm-text)]"
                          />
                          <span className="truncate" title={prod.name}>{prod.name}</span>
                        </label>
                      );
                    })}
                    {filteredSpus.length === 0 ? (
                      <p className={`col-span-2 py-2 text-center text-[11px] ${mutedCls}`}>
                        Không tìm thấy sản phẩm phù hợp.
                      </p>
                    ) : null}
                  </div>
                  <PaginationBar
                    page={spuPickerPag.page}
                    pageSize={spuPickerPag.pageSize}
                    totalItems={spuPickerPag.totalItems}
                    onPageChange={spuPickerPag.setPage}
                    onPageSizeChange={spuPickerPag.setPageSize}
                    pageSizeOptions={spuPickerPag.pageSizeOptions}
                    itemLabel="sản phẩm"
                    compact
                  />
                </div>
              </div>
            </div>
      </AdminModalShell>

      {/* Single-Use Voucher Pool Generator & UTF-8 BOM CSV Export Slide-Over Drawer */}
      <AdminModalShell
        open={Boolean(poolPromo)}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Kho mã Voucher dùng một lần"
        testId="promo-pool-modal"
        maxWidthClassName="max-w-3xl"
        eyebrow=""
        title={`Kho mã dùng một lần: ${poolPromo?.code ?? ''} (${poolCodes.length} mã)`}
        headerActions={
          <button
            type="button"
            disabled={poolCodes.length === 0}
            onClick={handleExportPoolCsv}
            className="rounded-lg border border-[var(--adm-border-strong)] px-3 py-1.5 text-xs font-medium disabled:opacity-40"
          >
            Xuất tệp CSV
          </button>
        }
        onClose={() => setPoolPromo(null)}
      >
        {canManagePromos ? (
          <form
            onSubmit={handleGeneratePoolCodes}
            className={`grid gap-3 rounded-2xl border p-4 sm:grid-cols-3 ${subCardCls}`}
          >
            <label className="text-xs">
              <span className={`mb-1 block font-semibold ${mutedCls}`}>Loại phiếu ví ưu đãi</span>
              <select
                aria-label="Loại phiếu Ví ưu đãi"
                value={poolOfferKind}
                onChange={(e) =>
                  setPoolOfferKind(e.target.value as VoucherOfferKind)
                }
                className={`w-full rounded-xl border px-3 py-1.5 text-xs ${inputCls}`}
              >
                <option value={VoucherOfferKind.PUBLIC}>Mã công khai</option>
                <option value={VoucherOfferKind.BIRTHDAY}>Ví ưu đãi sinh nhật</option>
                <option value={VoucherOfferKind.CASHBACK}>Ví ưu đãi hoàn tiền</option>
                <option value={VoucherOfferKind.CAMPAIGN}>Ví ưu đãi chiến dịch</option>
              </select>
            </label>
            <div className="space-y-1 text-xs">
              <span className={`block font-semibold ${mutedCls}`}>Gán khách hàng (tùy chọn)</span>
              <input
                type="search"
                data-testid="pool-customer-search-input"
                value={poolCustomerSearch}
                onChange={(e) => setPoolCustomerSearch(e.target.value)}
                placeholder="Tìm tên, email hoặc SĐT khách..."
                className={`w-full rounded-xl border px-3 py-1.5 text-xs ${inputCls}`}
              />
              <select
                aria-label="Chọn khách hàng Ví ưu đãi"
                data-testid="pool-assigned-customer-select"
                value={poolAssignedUserId}
                onChange={(e) => setPoolAssignedUserId(e.target.value)}
                className={`w-full rounded-xl border px-3 py-1.5 text-xs ${inputCls}`}
              >
                <option value="">— Kho chung (Tất cả khách) —</option>
                {poolCustomerOptions.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.label}
                  </option>
                ))}
              </select>
            </div>
            <label className="text-xs">
              <span className={`mb-1 block font-semibold ${mutedCls}`}>Số lượng mã (1–10.000)</span>
              <input
                type="number"
                min={1}
                max={10000}
                required
                value={poolCount}
                onChange={(e) => setPoolCount(e.target.value)}
                className={`w-full rounded-xl border px-3 py-1.5 font-mono text-xs ${inputCls}`}
              />
            </label>
            <label className="text-xs">
              <span className={`mb-1 block font-semibold ${mutedCls}`}>Ký tự mở đầu mã</span>
              <input
                type="text"
                maxLength={24}
                value={poolPrefix}
                onChange={(e) => setPoolPrefix(e.target.value.toUpperCase())}
                placeholder="YMVIP"
                className={`w-full rounded-xl border px-3 py-1.5 font-mono text-xs uppercase ${inputCls}`}
              />
            </label>
            <label className="text-xs">
              <span className={`mb-1 block font-semibold ${mutedCls}`}>Độ dài mã (6–32)</span>
              <input
                type="number"
                min={6}
                max={32}
                value={poolLength}
                onChange={(e) => setPoolLength(e.target.value)}
                className={`w-full rounded-xl border px-3 py-1.5 font-mono text-xs ${inputCls}`}
              />
            </label>
            <div className="flex items-end">
              <button
                type="submit"
                disabled={poolGenerating}
                className="w-full rounded-lg bg-[var(--adm-text)] py-2 text-xs font-semibold text-[var(--adm-surface)] disabled:opacity-50"
              >
                {poolGenerating ? 'Đang phát hành...' : '+ Phát hành ví ưu đãi / mã đơn'}
              </button>
            </div>
          </form>
        ) : null}

        <div className="mt-4 overflow-hidden rounded-2xl border border-[var(--adm-border)]">
          {poolLoading ? (
            <p className={`p-6 text-center text-xs ${mutedCls}`}>
              Đang tải danh sách mã trong kho...
            </p>
          ) : poolCodes.length === 0 ? (
            <p className={`p-6 text-center text-xs ${mutedCls}`}>
              Chưa có mã dùng 1 lần nào được phát hành cho chương trình này.
            </p>
          ) : (
            <>
              <div className="overflow-x-auto w-full">
                <table className="w-full text-left text-xs">
                  <thead className={`text-[10px] uppercase tracking-[0.14em] ${tableHeadCls}`}>
                    <tr>
                      <th className="whitespace-nowrap px-4 py-2.5">Mã Voucher Đơn</th>
                      <th className="whitespace-nowrap px-4 py-2.5">Loại Ví</th>
                      <th className="whitespace-nowrap px-4 py-2.5">Trạng thái</th>
                      <th className="whitespace-nowrap px-4 py-2.5">Đơn hàng / Khách đã dùng</th>
                      <th className="whitespace-nowrap px-4 py-2.5">Ngày tạo</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--adm-border)]">
                    {poolCodesPag.paginatedItems.map((pc) => {
                      const usageLabel = formatVoucherPoolUsageRefVi(pc);
                      return (
                        <tr key={pc.id}>
                          <td className="whitespace-nowrap px-4 py-2 font-mono font-bold tabular-nums">{pc.code}</td>
                          <td className="whitespace-nowrap px-4 py-2 text-[11px]">
                            {POOL_OFFER_KIND_LABEL[pc.offerKind ?? 'PUBLIC'] ?? pc.offerKind ?? 'Công khai'}
                          </td>
                          <td className="whitespace-nowrap px-4 py-2 text-[11px]">
                            {POOL_STATUS_LABEL[pc.status] ?? pc.status}
                          </td>
                          <td
                            title={usageLabel}
                            className={`max-w-[210px] truncate whitespace-nowrap px-4 py-2 text-[11px] tabular-nums ${
                              pc.redeemedOrderId || pc.assignedUserId
                                ? 'font-medium text-[var(--adm-text)]'
                                : mutedCls
                            }`}
                          >
                            {usageLabel}
                          </td>
                          <td className={`whitespace-nowrap px-4 py-2 font-mono text-[10.5px] tabular-nums ${mutedCls}`}>
                            {formatDateTimeVi(pc.createdAt)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <PaginationBar
                page={poolCodesPag.page}
                pageSize={poolCodesPag.pageSize}
                totalItems={poolCodesPag.totalItems}
                onPageChange={poolCodesPag.setPage}
                onPageSizeChange={poolCodesPag.setPageSize}
                pageSizeOptions={poolCodesPag.pageSizeOptions}
                itemLabel="mã voucher đơn"
                loading={poolLoading}
                compact
              />
            </>
          )}
        </div>
      </AdminModalShell>

      {/* Confirm Promotion Email Broadcast Modal */}
      <AdminModalShell
        open={Boolean(promoEmailTarget)}
        darkMode={darkMode}
        layout="modal"
        testId="promo-notify-email-modal"
        ariaLabel="Xác nhận gửi email chương trình khuyến mãi"
        maxWidthClassName="max-w-lg"
        eyebrow=""
        title="Xác nhận gửi Email chương trình khuyến mãi"
        error={promoEmailError}
        onClose={() => {
          if (!promoEmailSending) setPromoEmailTarget(null);
        }}
        onSubmit={handleConfirmSendPromoEmail}
        cancelLabel="Đóng"
        submitLabel="Xác nhận gửi Email ngay"
        submittingLabel="Đang gửi Email..."
        submitting={promoEmailSending}
        submitDisabled={
          promoEmailPreviewLoading ||
          Boolean(promoEmailError) ||
          promoEmailPreviewCount === 0
        }
        submitTestId="confirm-send-promo-email-btn"
      >
        {promoEmailTarget ? (
          <div className="mt-4 space-y-3 text-xs">
            <div className={`space-y-2 rounded-2xl border p-3.5 ${subCardCls}`}>
              <div className="flex items-start justify-between gap-2">
                <span className={mutedCls}>Mã ưu đãi</span>
                <span className="rounded-md bg-[var(--adm-text)] px-2 py-0.5 font-mono text-xs font-bold tracking-wider text-[var(--adm-surface)]">
                  {promoEmailTarget.code}
                </span>
              </div>
              <div className="flex items-start justify-between gap-2">
                <span className={mutedCls}>Chương trình</span>
                <span className="text-right font-semibold text-[var(--adm-text)]">
                  {promoEmailTarget.name}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className={mutedCls}>Mức giảm &amp; Điều kiện</span>
                <span className="font-mono font-semibold tabular-nums text-[var(--adm-text)]">
                  {formatDiscountSummary(promoEmailTarget)} · Đơn từ{' '}
                  {FORMAT_VND(promoEmailTarget.minOrderVnd)}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className={mutedCls}>Hạng thành viên áp dụng</span>
                <span className="font-medium text-[var(--adm-text)]">
                  {formatPromoTargetLoyaltyVi(promoEmailTarget.minLoyaltyTier)}
                </span>
              </div>
            </div>

            <div
              data-testid="promo-email-recipient-preview"
              className="rounded-2xl border border-emerald-500/40 bg-emerald-500/10 p-3.5"
            >
              <p className="text-sm font-semibold text-emerald-800 dark:text-emerald-300">
                {promoEmailPreviewLoading
                  ? 'Đang kiểm tra số lượng khách hàng đủ điều kiện nhận tin...'
                  : `Dự kiến gửi tới ${promoEmailPreviewCount ?? 0} khách hàng đăng ký nhận tin`}
              </p>
              <p className={`mt-1 text-[11px] leading-relaxed ${mutedCls}`}>
                Thư thông báo ưu đãi được gửi từ{' '}
                <strong>TryVibe Fashion Store</strong> tới khách hàng đang hoạt
                động thỏa mãn hạng thành viên và có bật nhận email khuyến mãi.
              </p>
            </div>
          </div>
        ) : null}
      </AdminModalShell>
    </div>
  );
}
